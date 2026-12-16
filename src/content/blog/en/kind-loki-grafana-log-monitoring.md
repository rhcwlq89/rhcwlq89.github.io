---
title: "Kubernetes, EKS & GitOps Practical Guide Part 4: Observability with Grafana Alloy, Loki, and Prometheus"
description: "Install Prometheus, Loki, Grafana Alloy, and Grafana on a local kind cluster with Helm, collect Spring Boot logs and metrics, and query them with LogQL and PromQL."
pubDate: 2026-03-08T09:00:00+09:00
updatedDate: 2026-12-17T09:00:00+09:00
tags:
  [
    "Kubernetes",
    "Grafana",
    "Grafana Alloy",
    "Loki",
    "Prometheus",
    "Observability",
    "kind",
  ]
heroImage: "../../../assets/KindLokiGrafanaMonitoring.png"
---

## Introduction

In [Part 3](/en/blog/kind-argocd-gitops-pipeline), we set up a local GitOps pipeline with ArgoCD so Git changes sync automatically.
However, `kubectl logs` vanishes when a pod restarts and becomes impractical once multiple replicas serve traffic.

In this guide, we build a complete local observability stack on `kind` using **Prometheus** (metrics), **Loki** (log storage), **Grafana Alloy** (collector), and **Grafana** (visualization).
Because Promtail reached end-of-life in March 2026, we deploy **Grafana Alloy** as a DaemonSet to follow the current telemetry standard.

- Part 1 — [Kubernetes Fundamentals and Deployment Strategies](/en/blog/kubernetes-basics-guide)
- Part 2 — [Local Cluster Setup and App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup)
- Part 3 — [Local GitOps Pipeline with kind and ArgoCD](/en/blog/kind-argocd-gitops-pipeline)
- **Part 4 — Kubernetes Observability with Grafana Alloy, Loki, and Prometheus (This post)**
- Part 5 — [Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)](/en/blog/eks-production-setup-guide)
- Part 6 — [Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)](/en/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- **Loki indexes only labels (`namespace`, `pod`, `app`) rather than full log bodies**, cutting memory footprint drastically compared to Elasticsearch for local `kind` and lean EKS clusters.
- **Deploy Grafana Alloy as a DaemonSet instead of retired Promtail** — Alloy handles logs, metrics, and OpenTelemetry traces through a single unified collector.
- **Register Loki once in `kube-prometheus-stack` via `additionalDataSources` and disable sidecar datasource auto-provisioning in other charts** — overlapping mechanisms cause duplicate or missing datasources.
- **Connect Spring Boot Actuator `/actuator/prometheus` through a `ServiceMonitor` CRD** — for application-side OTel instrumentation and Grafana Tempo tracing, see [Spring Boot Practical Guide Part 7](/en/blog/springboot-practical-guide-7).

---

## 1. Observability Stack Architecture

Metrics and logs follow opposite collection directions in Kubernetes.
Prometheus pulls metrics from application endpoints on an interval, while Grafana Alloy runs on every node to read `/var/log/pods/` files and push labeled streams into Loki.

```mermaid
flowchart LR
    Pod["Spring Boot Pod<br/>(stdout logs · /actuator/prometheus)"]
    Alloy["Grafana Alloy<br/>(DaemonSet Collector)"]
    Loki[("Loki<br/>(Label-Indexed Logs)")]
    Prom[("Prometheus<br/>(Time-Series Metrics)")]
    Graf["Grafana<br/>(Unified Dashboards · Explore)"]

    Pod -->|Node log files| Alloy
    Alloy -->|HTTP Push| Loki
    Prom -->|ServiceMonitor Scrape| Pod
    Loki -->|LogQL| Graf
    Prom -->|PromQL| Graf
```

| Component | Role | Key Advantage |
|----------|------|---------------|
| **Grafana Alloy** | Per-node log and telemetry DaemonSet | Official successor to Promtail with unified pipelines |
| **Loki** | Log aggregation store | Label-only indexing keeps storage and RAM usage low |
| **Prometheus** | Metrics scraper and TSDB | Automatic target discovery via `ServiceMonitor` CRDs |
| **Grafana** | Unified UI and alerting | Correlate LogQL logs and PromQL metrics in one workspace |

---

## 2. Create `monitoring` Namespace and Install `kube-prometheus-stack`

Keep observability components isolated inside a dedicated `monitoring` namespace.

```bash
kubectl create namespace monitoring
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add grafana https://grafana.github.io/helm-charts
helm repo update
```

### 2.1 Lightweight `prometheus-values.yaml`

Reduce metric retention to 24 hours for laptop hardware and pre-wire the Loki datasource inside the Grafana instance bundled with `kube-prometheus-stack`.

```yaml
grafana:
  adminPassword: <grafana-admin-password>
  additionalDataSources:
    - name: Loki
      type: loki
      url: http://loki-gateway.monitoring.svc.cluster.local
      access: proxy
      isDefault: false

prometheus:
  prometheusSpec:
    retention: 24h
    serviceMonitorSelectorNilUsesHelmValues: false
    resources:
      requests:
        cpu: 100m
        memory: 256Mi
      limits:
        memory: 512Mi

alertmanager:
  enabled: false
```

- `serviceMonitorSelectorNilUsesHelmValues: false` tells Prometheus Operator to discover `ServiceMonitor` objects across all namespaces without requiring a matching Helm release label.

```bash
helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack \
  --namespace monitoring \
  -f prometheus-values.yaml
```

---

## 3. Install Loki and Grafana Alloy

Rather than using the legacy `grafana/loki-stack` bundle that shipped Promtail, install **`grafana/loki`** and **`grafana/alloy`** separately.

### 3.1 Install Loki in `SingleBinary` Mode

For local development, `SingleBinary` mode avoids multi-service overhead while keeping the standard Loki Gateway API.

```yaml
deploymentMode: SingleBinary
loki:
  auth_enabled: false
  commonConfig:
    replication_factor: 1
  storage:
    type: filesystem
  schemaConfig:
    configs:
      - from: "2024-04-01"
        store: tsdb
        object_store: filesystem
        schema: v13
        index:
          prefix: loki_index_
          period: 24h
singleBinary:
  replicas: 1
read:
  replicas: 0
write:
  replicas: 0
backend:
  replicas: 0
chunksCache:
  enabled: false
resultsCache:
  enabled: false
```

```bash
helm upgrade --install loki grafana/loki \
  --namespace monitoring \
  -f loki-values.yaml
```

### 3.2 Deploy Grafana Alloy as a DaemonSet

Alloy discovers pods on every node, attaches `namespace`, `pod`, and `app` labels, and ships log streams to the Loki Gateway.

```yaml
alloy:
  configMap:
    content: |
      discovery.kubernetes "pods" {
        role = "pod"
      }

      discovery.relabel "pod_logs" {
        targets = discovery.kubernetes.pods.targets
        rule {
          source_labels = ["__meta_kubernetes_namespace"]
          target_label  = "namespace"
        }
        rule {
          source_labels = ["__meta_kubernetes_pod_name"]
          target_label  = "pod"
        }
        rule {
          source_labels = ["__meta_kubernetes_pod_label_app"]
          target_label  = "app"
        }
      }

      loki.source.kubernetes "pod_logs" {
        targets    = discovery.relabel.pod_logs.output
        forward_to = [loki.write.local.receiver]
      }

      loki.write "local" {
        endpoint {
          url = "http://loki-gateway.monitoring.svc.cluster.local/loki/api/v1/push"
        }
      }
```

```bash
helm upgrade --install alloy grafana/alloy \
  --namespace monitoring \
  -f alloy-values.yaml
kubectl get pods -n monitoring
```

### 3.3 Troubleshooting: Grafana Datasource Sidecar Conflicts

A classic multi-chart pitfall occurs when two Helm releases try to register Loki in Grafana at the same time.
Grafana's sidecar watches for any ConfigMap labeled `grafana_datasource: "1"`.
If another chart generates that ConfigMap alongside `additionalDataSources` from §2.1, Loki shows up duplicated or fails to load.

- Assign datasource ownership to a single place (`additionalDataSources` in `kube-prometheus-stack`) and explicitly set `grafana.sidecar.datasources.enabled: false` on secondary charts.
- Inspect chart defaults ahead of time with `helm show values <chart> | grep -A 5 sidecar`.

---

## 4. Access Grafana and Query with LogQL

Forward Grafana's service port to your workstation.

```bash
kubectl port-forward svc/kube-prometheus-stack-grafana -n monitoring 3000:80
```

Open `http://localhost:3000`, log in with `admin` and your password from §2.1, and open **Explore**.

### 4.1 Essential LogQL Queries

```logql
{namespace="default", app="marketplace"}
```

```logql
{namespace="default", app="marketplace"} |= "ERROR" != "health"
```

```logql
sum by (pod) (rate({namespace="default", app="marketplace"} |= "ERROR" [5m]))
```

- Always narrow the stream with `{...}` label matchers before applying `|=` (contains) or `!=` (excludes) line filters to minimize scan cost.
- Toggle **Live** in the upper-right corner to tail logs across all replicas in real time.

---

## 5. Scrape Spring Boot Metrics with `ServiceMonitor`

Logs explain *what* failed, while metrics show *when* latency, CPU, or connection pools started degrading.
Once your Spring Boot service exposes `/actuator/prometheus` using `spring-boot-starter-actuator` and `micrometer-registry-prometheus` (see [Spring Boot Practical Guide Part 6](/en/blog/springboot-practical-guide-6)), bind it to Prometheus with a `ServiceMonitor`.

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: marketplace-metrics
  namespace: monitoring
spec:
  namespaceSelector:
    matchNames:
      - default
  selector:
    matchLabels:
      app: marketplace
  endpoints:
    - port: http
      path: /actuator/prometheus
      interval: 15s
```

```bash
kubectl apply -f marketplace-servicemonitor.yaml
```

- The `port: http` field must match `ports[].name` in your Kubernetes `Service` manifest exactly; otherwise Prometheus ignores the target.
- Switch to the Prometheus datasource in Grafana Explore and run `rate(http_server_requests_seconds_count[5m])` or `jvm_memory_used_bytes` to verify live scraping.

---

## 6. Summary: From Local `kind` to Production EKS

Across Parts 2–4, we built a full multi-node cluster, ArgoCD GitOps workflow, and Alloy + Loki + Prometheus observability stack locally at zero cloud cost.

| Layer | Local `kind` (Parts 2–4) | Production AWS EKS (Parts 5–6) |
|------|--------------------------|--------------------------------|
| **Cluster & Compute** | Docker container nodes | Terraform EKS + EKS Auto Mode or Karpenter |
| **Ingress & TLS** | Local Ingress / localhost | AWS Load Balancer Controller (ALB) + ACM TLS |
| **Images & Delivery** | `kind load` + single `Application` | GitHub Actions OIDC + Amazon ECR + `ApplicationSet` |
| **Observability Storage** | Loki `SingleBinary` + local disk | Loki with S3 backend + Mimir/AMP + Grafana Tempo |

In [Part 5 — Production AWS EKS Setup](/en/blog/eks-production-setup-guide), we move this architecture onto AWS with Terraform, EKS Pod Identity, and Karpenter.
