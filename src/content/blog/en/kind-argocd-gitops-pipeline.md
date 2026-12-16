---
title: "Kubernetes, EKS & GitOps Practical Guide Part 3: Local GitOps Pipeline with kind and ArgoCD"
description: "Install ArgoCD on a local kind cluster, structure a Helm deployment repository, configure Application CRDs with prune and selfHeal, and verify automated drift recovery."
pubDate: "2026-03-07T11:00:00+09:00"
updatedDate: "2026-12-17T04:36:00+09:00"
lang: en
tags: ["Kubernetes", "kind", "ArgoCD", "GitOps", "Helm", "DevOps"]
heroImage: "../../../assets/KindArgoCdGitops.png"
---

## Introduction

Running `kubectl apply` manually from a laptop—as in the [previous post](/en/blog/kind-local-k8s-cluster-setup)—quickly breaks down on a team: nobody knows who changed what, and ad-hoc edits create **configuration drift** between Git and the live cluster.

**GitOps** makes Git the Single Source of Truth and lets an in-cluster controller (**ArgoCD**) pull and reconcile desired state automatically. In this part, we install ArgoCD inside `kind`, wire a Helm deployment repository, and test automated rollout plus `selfHeal` drift recovery.

- Part 1 — [Kubernetes Fundamentals and Deployment Strategies](/en/blog/kubernetes-basics-guide)
- Part 2 — [Local Cluster Setup and App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup)
- <strong>Part 3 — Local GitOps Pipeline with kind and ArgoCD (this post)</strong>
- Part 4 — [Kubernetes Observability with Grafana Alloy, Loki, and Prometheus](/en/blog/kind-loki-grafana-log-monitoring)
- Part 5 — [Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)](/en/blog/eks-production-setup-guide)
- Part 6 — [Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)](/en/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>GitOps replaces Push (`kubectl apply`) with Pull reconciliation (ArgoCD)</strong> — CI runners never need cluster admin credentials.
- <strong>Separate your deployment repository (`deploy` repo) from application source code</strong> — gives clean audit trails and one-commit `git revert` rollbacks.
- <strong>Enable `prune: true` and `selfHeal: true` on automated sync</strong> — removes deleted manifests and immediately reverts manual cluster tampering.
- <strong>Reuse the exact Helm + ArgoCD pattern in production EKS (Part 6)</strong> — layer environment-specific `values-<env>.yaml` files and scale with `ApplicationSet`.

---

## 1. Push Deployments vs. Pull-Based GitOps

```mermaid
flowchart LR
    Dev["Engineer"] -->|git push values.yaml| Git["Git Deploy Repo<br/>(Desired State)"]
    Argo["ArgoCD<br/>(In-Cluster Controller)"] -->|Watch & Pull| Git
    Argo -->|Diff & Reconcile| K8s["Kubernetes Cluster<br/>(Actual State)"]
```

| Dimension | Traditional CI Push (`kubectl apply`) | GitOps Pull (ArgoCD) |
|-----------|---------------------------------------|----------------------|
| **Cluster credentials** | Stored in external CI server | Never leaves the cluster |
| **Drift handling** | Manual edits linger silently | Detected continuously and reverted by `selfHeal` |
| **Audit & rollback** | Dig through CI logs | Standard `git log` and `git revert` |

---

## 2. Installing ArgoCD on kind

```bash
helm repo add argo https://argoproj.github.io/argo-helm
helm repo update
helm install argocd argo/argo-cd \
  --namespace argocd \
  --create-namespace \
  --set server.insecure=true
```

- `--set server.insecure=true` simplifies local port-forwarding; keep TLS enabled in production EKS (Part 6).

Fetch the initial `admin` password and forward the web UI:

```bash
kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath="{.data.password}" | base64 -d && echo
kubectl port-forward svc/argocd-server -n argocd 8081:80
```

- Open `http://localhost:8081` and sign in as `admin`.

---

## 3. Structuring the Helm Deployment Repository

```text
marketplace-deploy/
└── charts/
    └── marketplace/
        ├── Chart.yaml
        ├── values.yaml
        ├── values-local.yaml
        └── templates/
            ├── deployment.yaml
            ├── service.yaml
            └── ingress.yaml
```

Override local image tags and resource bounds cleanly in `values-local.yaml`:

```yaml
replicaCount: 2

image:
  repository: marketplace
  tag: "0.1.1"
  pullPolicy: IfNotPresent

resources:
  requests:
    cpu: 100m
    memory: 256Mi
  limits:
    memory: 256Mi
```

- Sharing `templates/` across `values-local.yaml` and `values-prod.yaml` guarantees manifest parity between local labs and EKS.

---

## 4. Registering the `Application` CRD and Verifying `selfHeal`

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: marketplace-local
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/<your-org>/marketplace-deploy.git
    targetRevision: main
    path: charts/marketplace
    helm:
      valueFiles:
        - values.yaml
        - values-local.yaml
  destination:
    server: https://kubernetes.default.svc
    namespace: marketplace
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

```bash
kubectl apply -f argocd-application.yaml
```

- **`prune: true`**: deletes Kubernetes resources removed from Git.
- **`selfHeal: true`**: run `kubectl scale deployment marketplace --replicas=5 -n marketplace` and watch ArgoCD automatically restore `replicas: 2` within seconds.
- Updating `tag` to `"0.1.2"` and pushing to Git triggers an automatic rolling update (every 3 minutes by default, or immediately with Git webhooks).

---

## Recap

Practicing GitOps on `kind` builds muscle memory directly transferable to EKS:

- **Pull security (§1–§2)**: ArgoCD reconciles from inside the cluster without exposing cluster credentials to CI.
- **Environment separation (§3)**: pair one shared Helm chart with per-environment `values-*.yaml` overlays.
- **Automated drift defense (§4)**: `prune` and `selfHeal` enforce Git as the single source of truth.

Next in [Part 4](/en/blog/kind-loki-grafana-log-monitoring), we add **Grafana Alloy, Loki, Prometheus, and Grafana** to inspect live pod logs and Spring Boot metrics in one dashboard.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **GitOps** | Operational model using Git as the single source of truth reconciled automatically by an in-cluster agent |
| **Drift** | Divergence between live cluster state and Git manifests caused by out-of-band manual changes |
| **ArgoCD Application CRD** | Custom resource declaring the Git source, target cluster/namespace, and sync policy |
| **`selfHeal`** | ArgoCD setting that automatically reverts manual cluster modifications back to Git state |

### Official References

- [ArgoCD Documentation](https://argo-cd.readthedocs.io/)
- [OpenGitOps Principles](https://opengitops.dev/)
