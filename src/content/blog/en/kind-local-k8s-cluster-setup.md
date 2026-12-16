---
title: "Kubernetes, EKS & GitOps Practical Guide Part 2: Local Cluster Setup and App Deployment with kind"
description: "Spin up a multi-node kind Kubernetes cluster (1 Control Plane + 2 Workers) on Docker, build and load a Spring Boot multi-stage image, and diagnose ImagePullBackOff and CrashLoopBackOff."
pubDate: "2026-03-07T10:00:00+09:00"
updatedDate: "2026-12-17T04:34:00+09:00"
lang: en
tags: ["Kubernetes", "kind", "Docker", "Spring Boot", "DevOps", "GitOps"]
heroImage: "../../../assets/KindLocalK8sCluster.png"
---

## Introduction

Learning Kubernetes directly on AWS EKS burns control-plane charges (~$73/month) and NAT Gateway fees before you deploy your first app.
**kind (Kubernetes IN Docker)** runs multi-node Kubernetes clusters inside local Docker containers in under a minute at zero cost.

In this lab, we put the `Deployment`, `Service`, routing, and probe concepts from the [previous post](/en/blog/kubernetes-basics-guide) into practice and troubleshoot real Spring Boot startup failures (`ImagePullBackOff` and `CrashLoopBackOff`).

- Part 1 — [Kubernetes Fundamentals and Deployment Strategies](/en/blog/kubernetes-basics-guide)
- <strong>Part 2 — Local Cluster Setup and App Deployment with kind (this post)</strong>
- Part 3 — [Local GitOps Pipeline with kind and ArgoCD](/en/blog/kind-argocd-gitops-pipeline)
- Part 4 — [Kubernetes Observability with Grafana Alloy, Loki, and Prometheus](/en/blog/kind-loki-grafana-log-monitoring)
- Part 5 — [Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)](/en/blog/eks-production-setup-guide)
- Part 6 — [Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)](/en/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>`kind` spins up a 1 Control Plane + 2 Worker cluster on local Docker for free</strong> — `extraPortMappings` binds host ports `80` and `443` straight to cluster ingress.
- <strong>Load locally built images via `kind load docker-image` with explicit version tags and `imagePullPolicy: IfNotPresent`</strong> — `:latest` defaults to `Always` and triggers `ImagePullBackOff`.
- <strong>Package Spring Boot with a multi-stage Dockerfile, non-root user, and `-XX:MaxRAMPercentage=75.0`</strong> — keeps runtime images small and memory behavior predictable.
- <strong>Exclude unused Redis/Kafka auto-configurations in lightweight local profiles</strong> — diagnose `CrashLoopBackOff` immediately with `kubectl describe pod` and `kubectl logs --previous`.
- <strong>Keep this cluster running</strong> — Parts 3 (ArgoCD GitOps) and 4 (Grafana Alloy observability) build directly on top of it.

---

## 1. Prerequisites and Multi-Node Cluster Creation

Install Docker (OrbStack or Docker Desktop) plus the three core CLIs:

```bash
brew install kind kubectl helm
```

- **OrbStack** uses noticeably less RAM than Docker Desktop when running multi-node kind clusters on macOS.

### 1.1 Cluster Configuration (`kind-config.yaml`)

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: local-dev
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: InitConfiguration
        nodeRegistration:
          kubeletExtraArgs:
            node-labels: "ingress-ready=true"
    extraPortMappings:
      - containerPort: 80
        hostPort: 80
        protocol: TCP
      - containerPort: 443
        hostPort: 443
        protocol: TCP
  - role: worker
  - role: worker
```

```bash
kind create cluster --config kind-config.yaml
kubectl get nodes -o wide
```

- Confirm all three nodes (`control-plane`, `worker`, `worker2`) report `Ready`.

---

## 2. Local Ingress Routing Setup

Route host requests on `localhost:80` and `443` to internal cluster services:

```bash
kubectl apply -f https://kind.sigs.k8s.io/examples/ingress/deploy-ingress-nginx.yaml
kubectl wait --namespace ingress-nginx \
  --for=condition=ready pod \
  --selector=app.kubernetes.io/component=controller \
  --timeout=120s
```

- The `ingress-ready=true` node label schedules the controller onto the control-plane node mapped to host ports `80`/`443`.
- In production EKS (Part 5), replace local ingress with the **AWS Load Balancer Controller (ALB)** or **Gateway API**.

---

## 3. Building and Loading the Spring Boot Image

### 3.1 Multi-Stage Dockerfile

```dockerfile
FROM eclipse-temurin:21-jdk-alpine AS builder
WORKDIR /app
COPY gradlew settings.gradle.kts build.gradle.kts ./
COPY gradle gradle
RUN ./gradlew dependencies --no-daemon
COPY src src
RUN ./gradlew bootJar --no-daemon -x test

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY --from=builder /app/build/libs/*.jar app.jar
USER app
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "app.jar"]
```

- Running as a non-root `app` user satisfies baseline pod security standards.
- `-XX:MaxRAMPercentage=75.0` reserves 25% of the pod memory limit for Metaspace, direct buffers, and OS overhead.

### 3.2 Building and Loading into kind

```bash
docker build -t marketplace:0.1.0 .
kind load docker-image marketplace:0.1.0 --name local-dev
```

- Avoid `:latest` tags in kind; Kubernetes sets `imagePullPolicy: Always` for `:latest` and fails trying to reach Docker Hub (`ImagePullBackOff`). Always pair explicit tags (`0.1.0`) with `imagePullPolicy: IfNotPresent`.

---

## 4. Troubleshooting `CrashLoopBackOff`

When deploying a Spring Boot app locally without backing Redis or Kafka pods yet, Spring Boot auto-configuration can crash startup immediately.

```mermaid
flowchart LR
    P["Pod: CrashLoopBackOff"] --> D["kubectl describe pod<br/>(Exit Code & OOMKilled)"]
    D --> L["kubectl logs --previous<br/>(First Crash Stack Trace)"]
    L --> F["Exclude Unused Auto-Config<br/>or Start Backing Service"]
```

```bash
kubectl describe pod <pod-name> -n marketplace
kubectl logs <pod-name> -n marketplace --previous
```

- If logs show `Unable to connect to Redis` or `Kafka broker not available`, exclude unused starters in a dedicated local K8s profile (`application-k8s-local.yml`):

```yaml
spring:
  autoconfigure:
    exclude:
      - org.springframework.boot.autoconfigure.data.redis.RedisAutoConfiguration
      - org.springframework.boot.autoconfigure.kafka.KafkaAutoConfiguration
```

- Rebuild with an incremented tag (`0.1.1`) and re-load via `kind load docker-image` to keep rollouts cleanly traceable.

---

## Recap

Running a multi-node `kind` cluster lets you test real Kubernetes behavior locally without AWS charges:

- **Cluster setup (§1–§2)**: 1 Control Plane + 2 Workers with host `80`/`443` port mappings and a local ingress controller.
- **Image hygiene (§3)**: multi-stage JRE image, non-root user, `MaxRAMPercentage=75.0`, explicit version tags, and `imagePullPolicy: IfNotPresent`.
- **Diagnostics (§4)**: pair `kubectl describe pod` and `kubectl logs --previous` to isolate `CrashLoopBackOff` root causes rapidly.

Next in [Part 3](/en/blog/kind-argocd-gitops-pipeline), we replace manual `kubectl apply` commands with an **ArgoCD + Helm GitOps pipeline** running inside this cluster.

---

## Appendix

### Quick kind Command Reference

| Goal | Command |
|------|---------|
| List clusters | `kind get clusters` |
| Load local image | `kind load docker-image <image>:<tag> --name <cluster>` |
| Switch context | `kubectl config use-context kind-<cluster>` |
| Delete cluster | `kind delete cluster --name <cluster>` |

### Official References

- [kind Documentation](https://kind.sigs.k8s.io/)
- [Kubernetes Application Debugging](https://kubernetes.io/docs/tasks/debug/debug-application/)
