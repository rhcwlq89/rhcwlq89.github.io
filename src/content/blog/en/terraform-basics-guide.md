---
title: "Terraform Practical Basics Guide: Declarative IaC, S3 Native Locking, Modules, and Team Operations"
description: "A concise production reference covering IaC and OpenTofu, HCL fundamentals, for_each and lifecycle, Terraform 1.10+ S3 native state locking (use_lockfile), import and moved blocks, and multi-environment directory structure."
pubDate: 2026-03-08T14:00:00+09:00
updatedDate: 2026-12-17T05:00:00+09:00
tags:
  [
    "Terraform",
    "OpenTofu",
    "IaC",
    "DevOps",
    "AWS",
    "Infrastructure",
  ]
heroImage: "../../../assets/TerraformBasicsGuide.png"
---

## Introduction

Clicking through the AWS Console works for a single EC2 instance or test bucket.
Once VPCs, subnets, route tables, security groups, ALBs, EKS clusters, and IAM roles interact, console changes become unrepeatable and impossible to audit across `dev`, `staging`, and `prod`.

**Terraform** solves this by declaring cloud infrastructure in HCL code reviewed through Git pull requests and applied via deterministic `plan` and `apply` steps.
This guide serves as the shared Terraform reference hub behind the EKS, Private EC2, and CloudFront tutorials on this blog.

---

## TL;DR

- **Terraform declares desired state rather than imperative scripts** — it diffs your HCL against `terraform.tfstate` and applies only minimal changes.
- **Default to `for_each` over `count` for multiple resources** — removing an item from a `count` list shifts downstream indices and forces unnecessary recreations.
- **Store team state in Amazon S3 and use native S3 locking (`use_lockfile = true` in Terraform 1.10+)** — prevent concurrent `apply` corruption without provisioning a separate DynamoDB lock table.
- **Adopt existing resources with `import` blocks and refactor state paths with `moved` blocks** — keep state mutations peer-reviewed in Git instead of running ad-hoc CLI commands.
- **Separate `dev`, `staging`, and `prod` via directories rather than `terraform workspace`** — physical state isolation prevents accidental cross-environment applies.

---

## 1. IaC, Terraform, and OpenTofu

### 1.1 Comparing IaC Tools

| Tool | Language | Multi-Cloud | Best Fit |
|------|----------|-------------|----------|
| **Terraform / OpenTofu** | HCL (declarative) | Yes (AWS, GCP, Azure, K8s, GitHub) | General-purpose cloud infrastructure provisioning |
| **AWS CDK** | TypeScript, Python, Kotlin | AWS-focused | App teams expressing AWS stacks in general-purpose languages |
| **Ansible** | YAML | Yes | Post-provisioning OS configuration and package management |

- **About OpenTofu**: Forked under the Linux Foundation after HashiCorp's BSL license shift, **OpenTofu** remains HCL- and provider-compatible while offering open-source governance and client-side state encryption.

---

## 2. Core HCL Blocks and Standard Workflow

### 2.1 Six Essential Blocks

| Block | Purpose | Example |
|------|---------|---------|
| **`provider`** | Target API credentials and region | `provider "aws" { region = "ap-northeast-2" }` |
| **`resource`** | Managed infrastructure created and updated by Terraform | `aws_vpc`, `aws_s3_bucket`, `aws_eks_cluster` |
| **`data`** | Read-only lookup of existing resources | Latest Amazon Linux AMI, shared VPC |
| **`variable`** | Externalized input parameter (`*.tfvars`, CLI) | `var.environment`, `var.instance_type` |
| **`locals`** | Internal computed values and shared tags | `local.common_tags` |
| **`output`** | Exported values for operators or downstream stacks | `alb_dns_name`, `cluster_endpoint` |

### 2.2 Standard Execution Loop

```mermaid
flowchart LR
    Code["Author HCL<br/>(*.tf · *.tfvars)"] --> Init["terraform init<br/>(Providers · Backend)"]
    Init --> Plan["terraform plan<br/>(Diff vs State)"]
    Plan --> Review["PR Review & Approval"]
    Review --> Apply["terraform apply<br/>(Mutate Cloud + Update State)"]
```

```bash
terraform fmt -check -recursive
terraform init
terraform validate
terraform plan -out=tfplan
terraform apply tfplan
```

- Saving the plan to `-out=tfplan` guarantees `apply` executes the exact diff reviewed during CI approval.

---

## 3. Multiple Resources (`for_each`), Dependencies, and `lifecycle`

### 3.1 Avoiding the `count` Index Trap

`count` identifies instances by array index (`[0]`, `[1]`, `[2]`). Removing the first element shifts every remaining index and destroys healthy resources.
`for_each` keys instances by stable map or set strings so deleting one key affects only that resource.

```hcl
variable "app_buckets" {
  type    = set(string)
  default = ["logs", "assets", "backups"]
}

resource "aws_s3_bucket" "this" {
  for_each = var.app_buckets
  bucket   = "prod-marketplace-${each.key}"
}
```

### 3.2 Dependency Graph and `lifecycle`

Terraform automatically builds a DAG from attribute references (such as referencing `aws_vpc.main.id` inside `aws_subnet`). Reserve `depends_on` for hidden dependencies like IAM policy propagation.

```hcl
resource "aws_launch_template" "app" {
  name_prefix   = "app-"
  image_id      = data.aws_ami.al2023.id
  instance_type = "t4g.small"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "primary" {
  identifier     = "prod-db"
  engine         = "postgres"
  instance_class = "db.t4g.medium"

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [engine_version]
  }
}
```

- `create_before_destroy` stands up the replacement before destroying the old resource to minimize downtime.
- `prevent_destroy` aborts plans that would accidentally drop production databases or buckets.

---

## 4. Team State Management

### 4.1 S3 Remote Backend with Native Locking

Never commit local `terraform.tfstate` files to Git—they leak sensitive values and invite overwrite races.
With **Terraform 1.10+**, Amazon S3 supports native conditional-write locking via **`use_lockfile = true`**, eliminating the legacy DynamoDB lock table.

```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.90"
    }
  }

  backend "s3" {
    bucket       = "prod-terraform-state-bucket"
    key          = "eks/prod/terraform.tfstate"
    region       = "ap-northeast-2"
    encrypt      = true
    use_lockfile = true
  }
}
```

### 4.2 Declarative State Operations: `import` and `moved`

Replace ad-hoc local CLI state edits with declarative blocks reviewed in pull requests.

```hcl
import {
  to = aws_s3_bucket.legacy_uploads
  id = "existing-console-bucket-name"
}

moved {
  from = aws_security_group.api
  to   = module.network.aws_security_group.api
}
```

- `moved` lets you rename resources or extract them into modules without destroying live cloud infrastructure.

---

## 5. Modules and Multi-Environment Isolation

### 5.1 Directory Separation Over Workspaces

Because `terraform workspace` shares code and backend layouts across environments, accidental applies to the wrong workspace are common.
Isolate environments into separate directories (`envs/dev`, `envs/prod`) consuming versioned shared `modules/`.

```text
infra/
  modules/
    vpc/
    eks/
  envs/
    dev/
      backend.tf
      main.tf
      terraform.tfvars
    prod/
      backend.tf
      main.tf
      terraform.tfvars
```

- Favor battle-tested registry modules (`terraform-aws-modules/vpc/aws`, `terraform-aws-modules/eks/aws`) with pinned minor ranges (`version = "~> 5.19"`) over writing low-level boilerplate from scratch.

### 5.2 Git and Secrets Hygiene

- **Commit**: `*.tf`, `.terraform.lock.hcl` (guarantees identical provider hashes across workstations and CI), and non-sensitive `*.tfvars`.
- **Ignore in `.gitignore`**: `.terraform/`, `*.tfstate`, `*.tfstate.backup`, `tfplan`, and secret `*.auto.tfvars`.
- **Secrets**: Fetch database passwords or API keys via AWS Secrets Manager data sources or CI OIDC environment variables rather than hardcoding them in `.tfvars`.

---

## 6. Hands-On Terraform Guides on This Blog

Put these fundamentals to work in the production architecture walkthroughs below:

- [AWS Private EC2 Operations Guide Part 2](/en/blog/aws-private-ec2-guide-2) — Provision VPC, subnets, route tables, ALB, and Private EC2 in a single `main.tf`
- [Kubernetes, EKS & GitOps Practical Guide Part 5](/en/blog/eks-production-setup-guide) — Multi-AZ production AWS EKS with `terraform-aws-modules`, Pod Identity, and Karpenter
- [CloudFront CDN Practical Guide Part 2](/en/blog/cloudfront-cdn-guide-2) — Provision CloudFront + OAC in front of a Spring Boot origin with Terraform
