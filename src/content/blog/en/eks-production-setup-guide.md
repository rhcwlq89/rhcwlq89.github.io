---
title: "Kubernetes, EKS & GitOps Practical Guide Part 5: Production AWS EKS Setup (Terraform, Pod Identity, Karpenter)"
description: "Provision a multi-AZ private AWS EKS cluster with Terraform, compare Managed Node Groups, Karpenter, and EKS Auto Mode, configure EKS Pod Identity, and expose services through AWS Load Balancer Controller."
pubDate: 2026-03-08T10:00:00+09:00
updatedDate: 2026-12-17T09:00:00+09:00
tags:
  [
    "AWS",
    "EKS",
    "Kubernetes",
    "Terraform",
    "Karpenter",
    "Pod Identity",
    "DevOps",
  ]
heroImage: "../../../assets/EksProductionSetupGuide.png"
---

## Introduction

Across Parts 2–4, we built a local `kind` cluster, ArgoCD GitOps delivery, and an observability stack on a laptop.
Now we move to production on **AWS EKS (Elastic Kubernetes Service)**.

Running production EKS well depends less on launching a cluster and more on locking down four foundations in code from day one: **multi-AZ private networking**, **cost-efficient compute scaling (Karpenter or EKS Auto Mode)**, **least-privilege pod access (EKS Pod Identity)**, and **shared HTTPS ingress (AWS Load Balancer Controller + ACM)**.

- Part 1 — [Kubernetes Fundamentals and Deployment Strategies](/en/blog/kubernetes-basics-guide)
- Part 2 — [Local Cluster Setup and App Deployment with kind](/en/blog/kind-local-k8s-cluster-setup)
- Part 3 — [Local GitOps Pipeline with kind and ArgoCD](/en/blog/kind-argocd-gitops-pipeline)
- Part 4 — [Kubernetes Observability with Grafana Alloy, Loki, and Prometheus](/en/blog/kind-loki-grafana-log-monitoring)
- **Part 5 — Production AWS EKS Setup (Terraform, Pod Identity, Karpenter) (This post)**
- Part 6 — [Production EKS GitOps CI/CD (GitHub Actions OIDC, ECR, ArgoCD)](/en/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- **Use `eksctl` only for quick proofs of concept; provision production EKS with Terraform (`terraform-aws-modules/eks/aws`)** — PR-reviewed `terraform plan` diffs, repeatable `dev`/`staging`/`prod` environments, and EKS Access Entries keep infrastructure auditable.
- **Place worker nodes strictly in multi-AZ private subnets and keep only ALBs and NAT Gateways in public subnets** — missing subnet tags (`kubernetes.io/role/elb`, `karpenter.sh/discovery`) break ALB provisioning and node discovery.
- **Prefer Karpenter or EKS Auto Mode over Cluster Autoscaler** — provision right-sized Spot and Graviton4 instances in seconds and consolidate idle nodes automatically.
- **Adopt EKS Pod Identity over legacy IRSA for new clusters** — reuse a single IAM Role across clusters without duplicating per-cluster OIDC trust policies.
- **Share one ALB across services with AWS Load Balancer Controller (`group.name`) and terminate TLS with ACM** — use `target-type: ip` to route directly to pod IPs without an extra `NodePort` hop.

---

## 1. Production EKS Architecture and Provisioning Tooling

A resilient EKS topology spreads worker nodes across at least two or three Availability Zones inside private subnets while exposing only an Application Load Balancer in public subnets.

```mermaid
flowchart TB
    User["External Client (HTTPS)"] --> R53["Route 53 + ACM TLS"]
    R53 --> ALB["AWS ALB<br/>(Public Subnets)"]

    subgraph VPC["AWS VPC (Multi-AZ)"]
        subgraph Priv["Private Subnets (AZ-a / AZ-b / AZ-c)"]
            Nodes["EKS Worker Nodes<br/>(Karpenter / Auto Mode)"]
            Pods["Spring Boot Pods<br/>(Pod Identity IAM)"]
            Nodes --- Pods
        end
        CP["AWS Managed<br/>EKS Control Plane"]
    end

    ALB -->|target-type: ip| Pods
    CP --> Nodes
```

### 1.1 `eksctl` vs Terraform

| Dimension | `eksctl` | Terraform (`terraform-aws-modules`) |
|----------|----------|-------------------------------------|
| **Best Fit** | 15-minute PoCs and learning | Production multi-environment stacks (`dev`/`staging`/`prod`) |
| **Resource Scope** | EKS and basic VPC only | Unified VPC, EKS, RDS, ElastiCache, IAM, KMS, and Route 53 |
| **Change Review** | Immediate imperative mutation | `terraform plan` diff reviewed in pull requests |

For remote state locking and module fundamentals, see [Terraform Practical Basics Guide](/en/blog/terraform-basics-guide).

---

## 2. Provision VPC and EKS with Terraform

### 2.1 Mandatory Subnet Discovery Tags

AWS Load Balancer Controller and Karpenter rely on subnet tags to decide where to place load balancers and worker nodes.
For VPC routing fundamentals, see [AWS VPC Edge Routing Guide](/en/blog/aws-vpc-edge-routing-guide-0).

```hcl
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.19"

  name = "prod-eks-vpc"
  cidr = "10.0.0.0/16"

  azs             = ["ap-northeast-2a", "ap-northeast-2c"]
  private_subnets = ["10.0.1.0/24", "10.0.2.0/24"]
  public_subnets  = ["10.0.101.0/24", "10.0.102.0/24"]

  enable_nat_gateway   = true
  single_nat_gateway   = false
  enable_dns_hostnames = true

  public_subnet_tags = {
    "kubernetes.io/role/elb" = 1
  }

  private_subnet_tags = {
    "kubernetes.io/role/internal-elb" = 1
    "karpenter.sh/discovery"          = "prod-eks"
  }
}
```

### 2.2 Core EKS Module Configuration

New clusters use **EKS Access Entries** instead of the legacy `aws-auth` ConfigMap and install `eks-pod-identity-agent` as a managed add-on from day one.

```hcl
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 20.34"

  cluster_name    = "prod-eks"
  cluster_version = "1.32"

  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.private_subnets

  cluster_endpoint_public_access           = true
  enable_cluster_creator_admin_permissions = true

  cluster_addons = {
    coredns                = { most_recent = true }
    kube-proxy             = { most_recent = true }
    vpc-cni                = { most_recent = true }
    eks-pod-identity-agent = { most_recent = true }
  }

  eks_managed_node_groups = {
    system = {
      instance_types = ["m7g.large"]
      ami_type       = "BOTTLEROCKET_ARM_64"
      min_size       = 2
      max_size       = 4
      desired_size   = 2
    }
  }
}
```

- Dedicate the small `system` node group (two ARM64 Bottlerocket nodes) to critical add-ons like CoreDNS, Karpenter, and ArgoCD, and let Karpenter scale application workloads (§3).

```bash
terraform init
terraform plan
terraform apply
aws eks update-kubeconfig --region ap-northeast-2 --name prod-eks
kubectl get nodes
```

---

## 3. Compute Scaling: Managed Node Groups vs Karpenter vs EKS Auto Mode

Worker EC2 instances dominate EKS monthly spend.
Alongside instance selection principles in [AWS EC2 Practical Guide](/en/blog/aws-ec2-guide), choose one of three scaling models based on team size and customization needs.

| Model | How It Scales | Scale-Up Latency | Best Fit |
|------|---------------|------------------|----------|
| **Managed Node Group + Cluster Autoscaler** | Scales predefined ASG instance templates | 2–4 min | Baseline system add-ons and static capacity |
| **Karpenter** | Launches right-sized EC2 (Spot, On-Demand, Graviton) directly from pending pod specs and consolidates idle nodes | 30–60 sec | Production clusters prioritizing cost optimization and burst elasticity |
| **EKS Auto Mode** | AWS fully manages compute, storage, ALB, and OS patching (powered by Karpenter under the hood) | 30–60 sec | Lean teams wanting minimal Kubernetes infrastructure toil |

### 3.1 Karpenter `NodePool` Example

A single `NodePool` enables Graviton4 (`arm64`) plus `amd64`, Spot-first scheduling with On-Demand fallback, and automatic off-peak consolidation.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: app-workload
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: kubernetes.io/arch
          operator: In
          values: ["arm64", "amd64"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["spot", "on-demand"]
        - key: karpenter.k8s.aws/instance-category
          operator: In
          values: ["c", "m", "r"]
        - key: karpenter.k8s.aws/instance-generation
          operator: Gt
          values: ["6"]
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
```

- `WhenEmptyOrUnderutilized` packs scattered off-peak pods onto smaller nodes and terminates surplus instances, routinely cutting compute spend by 30–50%.

---

## 4. Pod AWS Permissions: EKS Pod Identity

Never place static AWS Access Keys inside Kubernetes `Secret` objects.
While **IRSA (IAM Roles for Service Accounts)** solved static keys, it requires wiring each cluster's unique OIDC provider URL into every IAM trust policy.

**EKS Pod Identity** is the cleaner default for new clusters (for underlying federation mechanics, see [AWS Credential Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive)).

| Aspect | Legacy IRSA | EKS Pod Identity |
|-------|-------------|------------------|
| **IAM Trust Principal** | Cluster-specific OIDC ARN | Single `pods.eks.amazonaws.com` service principal |
| **Multi-Cluster Reuse** | Must update trust policy per cluster | Reuse one IAM Role across clusters unchanged |
| **Binding Mechanism** | Manual ServiceAccount annotation | Centralized AWS API (`aws_eks_pod_identity_association`) |

```hcl
resource "aws_eks_pod_identity_association" "marketplace_s3" {
  cluster_name    = module.eks.cluster_name
  namespace       = "prod"
  service_account = "marketplace-sa"
  role_arn        = aws_iam_role.marketplace_app.arn
}
```

- The `eks-pod-identity-agent` DaemonSet injects short-lived credentials automatically, so application code uses the standard AWS SDK default credential chain with zero changes.

---

## 5. External Ingress: AWS Load Balancer Controller (ALB)

Creating one `LoadBalancer` service (NLB) per microservice multiplies monthly costs and security group sprawl.
Instead, deploy **AWS Load Balancer Controller** to share a single **ALB** via `group.name`, terminate TLS with **ACM**, and sync Route 53 DNS records with **ExternalDNS**.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: marketplace-ingress
  namespace: prod
  annotations:
    alb.ingress.kubernetes.io/scheme: internet-facing
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/group.name: prod-shared-alb
    alb.ingress.kubernetes.io/listen-ports: '[{"HTTP":80},{"HTTPS":443}]'
    alb.ingress.kubernetes.io/ssl-redirect: "443"
    alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:ap-northeast-2:<account-id>:certificate/<cert-id>
    alb.ingress.kubernetes.io/healthcheck-path: /actuator/health/readiness
spec:
  ingressClassName: alb
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: marketplace
                port:
                  number: 8080
```

- `target-type: ip` routes ALB traffic directly to VPC-native pod IPs, bypassing `NodePort` hops.
- `group.name: prod-shared-alb` merges multiple microservice Ingress rules onto one shared ALB to save hourly load balancer charges.

### 5.1 Do You Need AWS API Gateway in Front of ALB?

For standard backend APIs, routing **ALB → EKS pods** directly gives lower latency and lower cost.
Add AWS API Gateway only when you need managed partner API keys and usage plans, built-in Cognito request throttling, or a single domain unifying Lambda and EKS backends.

---

## 6. Operations Checklist and Next Step

- **SSH-Free Node Access**: Keep worker nodes private with zero SSH ingress and use AWS Systems Manager Session Manager when node debugging is unavoidable (see [AWS Private EC2 Access Guide](/en/blog/aws-bastion-host-guide)).
- **Planned Minor Upgrades**: Standard EKS support lasts 14 months before extended support surcharges apply; promote one minor version at a time across `dev → staging → prod` every quarter.
- **Production Observability**: Scale the Part 4 Alloy + Loki + Prometheus pattern with an S3 backend for Loki and Amazon Managed Service for Prometheus (or Grafana Mimir).

With production EKS infrastructure ready, [Part 6 — Production EKS GitOps CI/CD](/en/blog/eks-argocd-gitops-pipeline-guide) wires GitHub Actions OIDC, Amazon ECR, and ArgoCD `ApplicationSet` into an automated multi-environment delivery pipeline.
