---
title: "Kubernetes, EKS & GitOps Practical Guide Part 6: Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)"
description: "Build an end-to-end EKS GitOps pipeline with GitHub Actions OIDC, multi-arch Amazon ECR images, ArgoCD ApplicationSet multi-environment delivery, External Secrets Operator, and Git revert rollbacks."
pubDate: 2026-03-08T11:00:00+09:00
updatedDate: 2026-12-17T09:00:00+09:00
tags:
  [
    "AWS",
    "EKS",
    "ArgoCD",
    "GitOps",
    "GitHub Actions",
    "ECR",
    "CI/CD",
    "Kubernetes",
  ]
heroImage: "../../../assets/EksArgoCdGitopsGuide.png"
---

## Introduction

In [Part 5](/en/blog/eks-production-setup-guide), we provisioned a production AWS EKS cluster using Terraform, Karpenter, EKS Pod Identity, and AWS Load Balancer Controller.
Now we close the series by connecting code pushes to automated multi-environment deployments with **GitHub Actions OIDC**, **Amazon ECR**, and **ArgoCD `ApplicationSet`**.

Every pattern we validated locally in Part 3 scales cleanly here with strict security boundaries and zero static cloud keys.

- Part 1 — [Kubernetes Fundamentals and Deployment Strategies](/en/blog/kubernetes-basics-guide)
- Part 2 — [Local Cluster Setup and App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup)
- Part 3 — [Local GitOps Pipeline with kind and ArgoCD](/en/blog/kind-argocd-gitops-pipeline)
- Part 4 — [Kubernetes Observability with Grafana Alloy, Loki, and Prometheus](/en/blog/kind-loki-grafana-log-monitoring)
- Part 5 — [Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)](/en/blog/eks-production-setup-guide)
- **Part 6 — Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD) (This post)**

---

## TL;DR

- **Split CI (GitHub Actions) and CD (ArgoCD) security boundaries completely** — GitHub Actions never holds EKS cluster credentials; it only pushes to Amazon ECR and updates the image tag in the deploy repository.
- **Authenticate GitHub Actions via AWS OIDC (`id-token: write`) instead of static AWS access keys** — eliminate key leaks and manual credential rotation.
- **Build multi-arch (`linux/amd64,linux/arm64`) images tagged with immutable commit SHAs** — workloads land seamlessly on Karpenter Graviton4 or x86 nodes with auditable history.
- **Replace repetitive App-of-Apps YAML with a single `ApplicationSet`** — auto-sync `dev`/`staging` while gating `prod` behind pull request reviews.
- **Roll back via `git revert` in the deploy repository rather than `argocd app rollback`** — with `selfHeal: true` enabled, Git must always remain the source of truth.

---

## 1. Production GitOps CI/CD Architecture

Keep the **application repository (`app-repo`)** separate from the **Kubernetes deployment repository (`deploy-repo`)**.
CI tests code, pushes an immutable image to ECR, and updates the tag in `deploy-repo`; ArgoCD inside EKS detects the commit and reconciles the cluster.

```mermaid
flowchart LR
    Dev["Developer<br/>(git push)"] --> GHA["GitHub Actions CI<br/>(OIDC Short-Lived Role)"]
    GHA -->|Multi-Arch Push| ECR[("Amazon ECR<br/>(Immutable SHA Tag)")]
    GHA -->|Bump Tag in Values| DeployRepo["Deploy Git Repo<br/>(Helm Chart · Env Values)"]
    Argo["ArgoCD ApplicationSet<br/>(In-Cluster Pull Sync)"] -->|Watch Repo| DeployRepo
    Argo -->|Diff · Sync| EKS["AWS EKS<br/>(dev / staging / prod)"]
```

| Stage | Tool | Scoped Permissions |
|------|------|--------------------|
| **Test, Build, Push (CI)** | GitHub Actions | OIDC IAM Role limited to ECR push + write access to `deploy-repo` |
| **Cluster Sync (CD)** | In-cluster ArgoCD | Read-only access to `deploy-repo` + namespace-scoped EKS RBAC |

---

## 2. Install Production ArgoCD on EKS

Deploy ArgoCD in High Availability mode using the official Helm chart and expose its UI through an internal ALB managed by AWS Load Balancer Controller.

```bash
helm repo add argo https://argoproj.github.io/argo-helm
helm repo update
```

```yaml
configs:
  params:
    server.insecure: true

controller:
  replicas: 1
server:
  replicas: 2
  ingress:
    enabled: true
    ingressClassName: alb
    hostname: argocd.example.com
    annotations:
      alb.ingress.kubernetes.io/scheme: internal
      alb.ingress.kubernetes.io/target-type: ip
      alb.ingress.kubernetes.io/group.name: internal-ops-alb
      alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
      alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:ap-northeast-2:<account-id>:certificate/<cert-id>
repoServer:
  replicas: 2
applicationSet:
  replicas: 2
```

- `alb.ingress.kubernetes.io/scheme: internal` restricts the ArgoCD dashboard to VPN and private corporate networks.
- `server.insecure: true` avoids HTTPS redirect loops when the ALB terminates TLS using ACM.

```bash
helm upgrade --install argocd argo/argo-cd \
  --namespace argocd \
  --create-namespace \
  -f argocd-values.yaml
```

---

## 3. GitHub Actions OIDC, Amazon ECR, and Automated Tag Bump

Instead of storing long-lived AWS keys in GitHub Secrets, configure an AWS IAM OIDC Provider so GitHub Actions assumes a short-lived role per workflow run (see [AWS Credential Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive)).

```yaml
name: Build and Promote to GitOps

on:
  push:
    branches: ["main"]

permissions:
  id-token: write
  contents: read

env:
  AWS_REGION: ap-northeast-2
  ECR_REPOSITORY: marketplace

jobs:
  build-and-update-manifest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "21"

      - name: Run tests
        run: ./gradlew test --no-daemon

      - name: Assume AWS Role via OIDC
        uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::<account-id>:role/github-actions-ecr-push
          aws-region: ${{ env.AWS_REGION }}

      - name: Login to Amazon ECR
        id: login-ecr
        uses: aws-actions/amazon-ecr-login@v2

      - name: Setup QEMU and Buildx
        uses: docker/setup-qemu-action@v3
      - uses: docker/setup-buildx-action@v3

      - name: Build and push multi-arch image
        uses: docker/build-push-action@v6
        with:
          context: .
          platforms: linux/amd64,linux/arm64
          push: true
          tags: ${{ steps.login-ecr.outputs.registry }}/${{ env.ECR_REPOSITORY }}:${{ github.sha }}

      - name: Checkout deploy repository
        uses: actions/checkout@v4
        with:
          repository: <org>/marketplace-deploy
          token: ${{ secrets.DEPLOY_REPO_PAT }}
          path: deploy

      - name: Update dev image tag
        working-directory: deploy
        run: |
          yq -i '.image.tag = strenv(IMAGE_TAG)' charts/marketplace/values-dev.yaml
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git commit -am "chore(dev): bump marketplace to ${IMAGE_TAG}"
          git push origin main
        env:
          IMAGE_TAG: ${{ github.sha }}
```

- `platforms: linux/amd64,linux/arm64` lets Karpenter schedule the same image tag onto whichever Graviton4 or x86 node gives the best price-performance.
- Promote `dev` automatically on merge, and gate `staging` and `prod` promotions behind pull requests modifying `values-prod.yaml`.

---

## 4. Multi-Environment Delivery with `ApplicationSet`

Rather than duplicating `Application` manifests per environment under an App-of-Apps folder, declare all environments once with an **`ApplicationSet`**.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: marketplace-envs
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - env: dev
            namespace: dev
            autoSync: "true"
          - env: staging
            namespace: staging
            autoSync: "true"
          - env: prod
            namespace: prod
            autoSync: "false"
  template:
    metadata:
      name: "marketplace-{{.env}}"
    spec:
      project: default
      source:
        repoURL: https://github.com/<org>/marketplace-deploy.git
        targetRevision: main
        path: charts/marketplace
        helm:
          valueFiles:
            - values.yaml
            - "values-{{.env}}.yaml"
      destination:
        server: https://kubernetes.default.svc
        namespace: "{{.namespace}}"
      syncPolicy:
        syncOptions:
          - CreateNamespace=true
  templatePatch: |
    {{- if eq .autoSync "true" }}
    spec:
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
    {{- end }}
```

- `dev` and `staging` sync immediately on commit, while `prod` waits for an explicit Sync action after PR review to avoid unintended releases during peak traffic.

---

## 5. Production Hardening: Secrets, Progressive Delivery, and Rollback

### 5.1 Keep Secrets Out of Git with External Secrets Operator

Never commit database passwords or signing keys to `deploy-repo`.
Deploy **External Secrets Operator (ESO)** bound to AWS Secrets Manager via **EKS Pod Identity** (Part 5) so Git stores only an `ExternalSecret` reference.

```yaml
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: marketplace-db-secret
  namespace: prod
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: aws-secrets-manager
    kind: ClusterSecretStore
  target:
    name: marketplace-secret
  dataFrom:
    - extract:
        key: prod/marketplace/db
```

### 5.2 Progressive Delivery (Canary) and Instant Rollback

- **Canary Releases**: For high-stakes payment or checkout APIs, pair EKS with **Argo Rollouts** to shift ALB target group weights (`10% -> 50% -> 100%`) and halt automatically if Prometheus error rates spike.
- **GitOps Rollback Discipline**: Running `argocd app rollback` while `selfHeal: true` is active causes ArgoCD to immediately revert your rollback back to Git's HEAD. Always roll back by reverting the commit in `deploy-repo`.

```bash
git revert HEAD --no-edit
git push origin main
```

---

## 6. Series Wrap-Up: Full 6-Part Roadmap

Across six guides, we connected Kubernetes fundamentals to a production-grade AWS EKS GitOps pipeline.

| Part | Topic | Key Takeaway |
|------|-------|--------------|
| **Part 1** | [Kubernetes Fundamentals & Deployment Strategies](/en/blog/kubernetes-basics-guide) | Declarative control loop, `Deployment`, `Service`, probes, Gateway API transition |
| **Part 2** | [Local Cluster Setup & App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup) | Zero-cost multi-node lab, `kind load`, Spring Boot container tuning |
| **Part 3** | [Local GitOps Pipeline with kind & ArgoCD](/en/blog/kind-argocd-gitops-pipeline) | Pull-based delivery, app vs deploy repo split, `prune` & `selfHeal` |
| **Part 4** | [Observability with Grafana Alloy, Loki & Prometheus](/en/blog/kind-loki-grafana-log-monitoring) | Grafana Alloy DaemonSet replacing Promtail, LogQL/PromQL, `ServiceMonitor` |
| **Part 5** | [Production AWS EKS Setup](/en/blog/eks-production-setup-guide) | Multi-AZ private VPC via Terraform, Karpenter/Auto Mode, Pod Identity, shared ALB |
| **Part 6** | **Production EKS GitOps CI/CD (This post)** | GitHub Actions OIDC, multi-arch ECR, `ApplicationSet`, ESO, `git revert` rollback |
