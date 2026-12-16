---
title: "Kubernetes, EKS & GitOps Practical Guide Part 1: Kubernetes Fundamentals and Deployment Strategies"
description: "Core Kubernetes architecture (Control Plane and Worker Nodes), Pods, Deployments, Services, Gateway API, PVCs, zero-downtime rolling updates, Helm, and essential kubectl workflows."
pubDate: "2026-03-07T09:00:00+09:00"
updatedDate: "2026-12-17T04:32:00+09:00"
lang: en
tags: ["Kubernetes", "K8s", "Docker", "DevOps", "Infrastructure", "GitOps"]
heroImage: "../../../assets/KubernetesBasicsGuide.png"
---

## Introduction

Running a handful of containers on a single host with Docker Compose is straightforward. Once traffic spans multiple nodes and demands zero-downtime releases, automated self-healing, and autoscaling, manual container management breaks down.

**Kubernetes (K8s)** turns a fleet of machines into a single declarative cluster that automates scheduling, recovery, service discovery, and rolling deployments.

This six-part series builds one continuous path from Kubernetes fundamentals through local `kind` hands-on labs (deployment, GitOps, observability) to production AWS EKS and GitHub Actions + ArgoCD CI/CD pipelines.

- <strong>Part 1 — Kubernetes Fundamentals and Deployment Strategies (this post)</strong>
- Part 2 — [Local Cluster Setup and App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup)
- Part 3 — [Local GitOps Pipeline with kind and ArgoCD](/en/blog/kind-argocd-gitops-pipeline)
- Part 4 — [Kubernetes Observability with Grafana Alloy, Loki, and Prometheus](/en/blog/kind-loki-grafana-log-monitoring)
- Part 5 — [Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)](/en/blog/eks-production-setup-guide)
- Part 6 — [Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)](/en/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>Kubernetes is a declarative reconciliation loop</strong> — declare your desired state in YAML and the Control Plane continuously heals crashed pods and lost nodes back to match.
- <strong>Always deploy via `Deployment`, never bare `Pod` objects</strong> — `Deployment` manages `ReplicaSet` lifecycles for replica counts, rolling updates, and instant rollbacks.
- <strong>Separate stable network endpoints (`Service`) and L7 routing (`Ingress` / `Gateway API`) from ephemeral pod IPs</strong> — plan new clusters with the industry transition toward Gateway API in mind.
- <strong>Inject configuration (`ConfigMap`) and credentials (`Secret`) outside the container image, and provision durable storage dynamically with `PVC` + `StorageClass`</strong> — promote one immutable image across environments.
- <strong>Version manifests via `Helm` and GitOps (Parts 3 & 6) rather than ad-hoc `kubectl apply`</strong> — validate locally on `kind`, then scale directly to EKS.

---

## 1. Cluster Architecture: Control Plane vs. Worker Nodes

A Kubernetes cluster splits responsibilities between the **Control Plane** (decision-making) and **Worker Nodes** (running workloads). Managed platforms such as AWS EKS operate the Control Plane for you.

```mermaid
flowchart TB
    subgraph CP["Control Plane"]
        API["kube-apiserver<br/>(Cluster API Gateway)"]
        ETCD[("etcd<br/>(Cluster State Store)")]
        SCH["kube-scheduler<br/>(Pod Placement)"]
        CM["controller-manager<br/>(Reconciliation Loops)"]
        API --- ETCD
        API --- SCH
        API --- CM
    end

    subgraph WN["Worker Node"]
        KL["kubelet<br/>(Pod Lifecycle Agent)"]
        KP["kube-proxy<br/>(Network Rules)"]
        POD["Pods<br/>(App Containers)"]
        KL --> POD
    end

    API --> KL
    API --> KP
```

| Component | Location | Responsibility |
|-----------|----------|----------------|
| **`kube-apiserver`** | Control Plane | Sole REST entry point for `kubectl`, controllers, and node agents |
| **`etcd`** | Control Plane | Distributed key-value store persisting all cluster state |
| **`kube-scheduler`** | Control Plane | Places unscheduled pods onto nodes matching CPU/memory and affinity constraints |
| **`controller-manager`** | Control Plane | Runs control loops reconciling actual state toward desired state |
| **`kubelet`** | Worker Node | Runs containers via `containerd` and reports node/pod health |

---

## 2. Core Workload and Configuration Objects

### 2.1 Pod, ReplicaSet, and Deployment Hierarchy

In production, you declare a **`Deployment`**, which manages versioned **`ReplicaSet`** objects, which in turn maintain your desired number of **`Pod`** instances.

```mermaid
flowchart LR
    DEP["Deployment<br/>(Rollout & Rollback)"] --> RS["ReplicaSet<br/>(Replica Count)"]
    RS --> P1["Pod 1"]
    RS --> P2["Pod 2"]
    RS --> P3["Pod 3"]
```

- **Namespace**: logically partitions teams, environments (`dev`, `prod`, `monitoring`), and RBAC scopes inside one cluster.
- **Labels & Selectors**: key-value metadata (`app: marketplace`) loosely binding `Deployment`, `Service`, and network policies.

### 2.2 ConfigMap, Secret, and Container Registries

Keep environment-specific values outside container images:

| Object | Stores | Production Practice |
|--------|--------|---------------------|
| **`ConfigMap`** | Profiles, URLs, timeouts | Reuse one image across dev, staging, and prod |
| **`Secret`** | DB passwords, JWT keys, API tokens | Base64-encoded by default; combine `etcd` encryption with External Secrets Operator + AWS Secrets Manager |

Kubernetes has no built-in container registry; nodes pull images from **Amazon ECR**, **GHCR**, or **Docker Hub** (or load local images directly into `kind` in Part 2).

---

## 3. Networking: Service, Ingress, and Gateway API

Because pod IPs change on every restart, **`Service`** exposes a stable virtual IP and internal DNS name (`service.namespace.svc.cluster.local`) across matching pods.

| Resource | Exposure | Typical Use |
|----------|----------|-------------|
| **`ClusterIP`** (default) | Internal cluster only | East-west service-to-service communication |
| **`NodePort`** | Static port (`30000–32767`) on every node | Local labs and narrow debugging |
| **`LoadBalancer`** | Provisions cloud NLB/ALB | Direct external L4/L7 exposure |
| **`Ingress` / `Gateway API`** | Host/path-based L7 HTTP/HTTPS routing | Share one load balancer across services with TLS termination |

> <strong>Note (Transition to Gateway API)</strong>:
> With community `ingress-nginx` retiring in March 2026, Kubernetes teams are standardizing on **Gateway API** (`Gateway` + `HTTPRoute`), Envoy Gateway, and cloud-native controllers such as the AWS Load Balancer Controller.

---

## 4. Storage and Zero-Downtime Deployment Strategies

### 4.1 PV, PVC, and StorageClass

Container filesystems vanish when a pod terminates. Request persistent disks via **`PVC (PersistentVolumeClaim)`**, backed dynamically by a **`StorageClass`** (such as AWS EBS `gp3`). Run stateless APIs as `Deployment` and stateful clusters needing stable identities as `StatefulSet` (prefer managed RDS/Aurora for production RDBMS).

### 4.2 Rolling Updates and Health Probes

A `RollingUpdate` brings new pods up and waits for `readinessProbe` success before terminating old replicas:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: marketplace-api
  namespace: prod
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: marketplace-api
  template:
    metadata:
      labels:
        app: marketplace-api
    spec:
      containers:
        - name: app
          image: 123456789012.dkr.ecr.ap-northeast-2.amazonaws.com/marketplace:1.2.0
          ports:
            - containerPort: 8080
          resources:
            requests:
              cpu: "250m"
              memory: "512Mi"
            limits:
              memory: "512Mi"
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 10
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            periodSeconds: 20
```

- `maxUnavailable: 0` keeps full capacity online throughout every deployment.
- Setting `requests.memory == limits.memory` yields predictable memory QoS and prevents surprise OOMKills (see [Spring Boot Practical Guide Part 9](/en/blog/springboot-practical-guide-9)).
- **Helm** packages templated manifests with per-environment `values.yaml` files—used together with ArgoCD in Parts 3 and 6.

---

## 5. Everyday `kubectl` Cheat Sheet

| Goal | Command |
|------|---------|
| List pods with node & IP | `kubectl get pods -n <namespace> -o wide` |
| Inspect failure events & probes | `kubectl describe pod <pod-name> -n <namespace>` |
| Tail logs (including crashed container) | `kubectl logs -f <pod-name> -n <namespace> --previous` |
| Open interactive shell | `kubectl exec -it <pod-name> -n <namespace> -- sh` |
| Forward internal service locally | `kubectl port-forward svc/<service-name> 8080:80 -n <namespace>` |
| Apply manifest or roll back | `kubectl apply -f <file>.yaml` / `kubectl rollout undo deployment/<name>` |

---

## Recap

Kubernetes shifts operations from imperative server scripts to declarative reconciliation:

- **Architecture (§1)**: the Control Plane (`apiserver`, `etcd`, `scheduler`, `controller-manager`) drives desired state while Worker Nodes (`kubelet`) run pods.
- **Core objects (§2–§3)**: deploy via `Deployment`, stabilize internal traffic with `Service`, route L7 traffic with `Ingress`/`Gateway API`, and externalize configs via `ConfigMap` and `Secret`.
- **Safe rollouts (§4–§5)**: pair `Readiness`/`Liveness` probes with `maxUnavailable: 0` and matched memory requests/limits, diagnosing issues rapidly via `describe` and `logs --previous`.

Next in [Part 2](/en/blog/kind-local-k8s-cluster-setup), we spin up a multi-node **kind** cluster on Docker locally, deploy a Spring Boot application, and troubleshoot real startup failures.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **Desired State** | Target cluster specification declared in YAML that control loops continuously reconcile |
| **Pod** | Smallest deployable unit in Kubernetes sharing network namespace and storage volumes |
| **ReplicaSet** | Controller maintaining a stable set of identical running pods |
| **PVC (PersistentVolumeClaim)** | User request for persistent storage capacity fulfilled dynamically by a `StorageClass` |
| **Gateway API** | Official next-generation Kubernetes API for extensible L4/L7 traffic routing |
| **Helm** | Package manager templating and versioning Kubernetes manifests as Charts |

### Official References

- [Kubernetes Concepts Documentation](https://kubernetes.io/docs/concepts/)
- [Kubernetes Gateway API](https://gateway-api.sigs.k8s.io/)
- [Helm Documentation](https://helm.sh/docs/)
