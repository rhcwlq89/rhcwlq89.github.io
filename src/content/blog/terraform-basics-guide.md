---
title: "Terraform 실전 기초 가이드: 선언형 IaC, S3 네이티브 Lock, 모듈과 팀 운영"
description: "IaC와 OpenTofu 비교부터 HCL 핵심 문법, for_each·lifecycle, Terraform 1.10+ S3 네이티브 State Lock(use_lockfile), import·moved 블록, 환경별 디렉토리 분리 전략까지 실무 필수 개념만 정리한 레퍼런스 가이드"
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
heroImage: "../../assets/TerraformBasicsGuide.png"
---

## 서론

AWS 콘솔 클릭 몇 번으로 EC2나 RDS를 띄우는 일은 쉽다.
하지만 VPC, 서브넷, 라우트 테이블, 보안 그룹, ALB, EKS, IAM 역할이 얽히기 시작하면 "누가 콘솔에서 무엇을 바꿨는지" 추적할 수 없고, `dev`·`staging`·`prod` 환경을 동일하게 재현하기도 어렵다.

<strong>Terraform</strong>은 클라우드 인프라를 선언형 코드(HCL)로 정의하고 Git 리뷰와 `plan`/`apply` 워크플로우로 안전하게 변경하는 IaC(Infrastructure as Code) 표준 도구다.
이 글은 이 블로그의 EKS·Private EC2·CloudFront Terraform 실습 글을 읽기 전에 꼭 알아야 할 핵심 개념과 2026년 팀 운영 표준을 한곳에 모은 레퍼런스 허브다.

---

## TL;DR

- <strong>Terraform은 "절차"가 아니라 "원하는 최종 상태(Desired State)"를 선언한다</strong> — 현재 인프라 상태(`terraform.tfstate`)와 코드를 비교해 바뀐 부분만 최소 변경한다.
- <strong>동일 리소스를 여러 개 만들 때는 `count` 대신 `for_each`를 기본으로 쓴다</strong> — `count`는 목록 중간 항목을 지우면 뒤쪽 인덱스가 밀려 멀쩡한 리소스까지 재생성하는 함정이 있다.
- <strong>팀 협업의 원격 State는 Amazon S3 Backend에 두고, Terraform 1.10 이상에서는 `use_lockfile = true`로 S3 네이티브 Lock을 사용한다</strong> — 별도 DynamoDB 테이블 없이 동시 `apply` 충돌을 차단한다.
- <strong>기존 콘솔 리소스 편입은 `import` 블록, 리소스 이름·모듈 경로 변경은 `moved` 블록으로 코드에 남긴다</strong> — 수동 CLI State 조작 대신 PR 리뷰를 거쳐 무중단 리팩토링한다.
- <strong>`dev`·`staging`·`prod` 환경 분리는 `terraform workspace`가 아니라 환경별 디렉토리 분리로 State 파일을 물리 격리한다</strong> — 환경마다 인스턴스 스펙·보안 설정이 달라지므로 분리 관리가 훨씬 안전하다.

---

## 1. IaC · Terraform · OpenTofu 비교

### 1.1 주요 IaC 도구 비교

| 도구 | 작성 언어 | 멀티 클라우드 | 적합한 상황 |
|-----|----------|-------------|------------|
| **Terraform / OpenTofu** | HCL (선언형) | 지원 (AWS·GCP·Azure·K8s·GitHub) | 범용 클라우드 인프라 프로비저닝 표준 |
| **AWS CDK** | TypeScript · Python · Kotlin | AWS 중심 | 앱 개발자가 익숙한 언어로 AWS 스택을 추상화할 때 |
| **Ansible** | YAML (절차+선언 혼합) | 지원 | 서버 생성 이후 OS 패키지·설정 자동화(Configuration Management) |

- **OpenTofu 참고**: HashiCorp의 BSL 라이선스 전환 이후 Linux Foundation 산하에서 포크한 오픈소스 구현체가 **OpenTofu**다.
- HCL 문법과 Provider 생태계가 사실상 호환하며, 오픈소스 라이선스 요건이나 State 클라이언트 암호화(`encryption` 블록)가 필요할 때 OpenTofu를 선택한다.

---

## 2. HCL 핵심 구성 요소와 워크플로우

### 2.1 여섯 가지 핵심 블록

| 블록 | 역할 | 예시 |
|-----|------|------|
| **`provider`** | 대상 클라우드 API와 리전·인증 설정 | `provider "aws" { region = "ap-northeast-2" }` |
| **`resource`** | 생성·수정·삭제를 직접 관리하는 인프라 | `aws_vpc`, `aws_s3_bucket`, `aws_eks_cluster` |
| **`data`** | 이미 존재하는 외부 리소스를 읽기 전용 조회 | 최신 Ubuntu AMI 조회, 기존 VPC 조회 |
| **`variable`** | 외부(`*.tfvars` · CLI)에서 주입받는 입력 매개변수 | `var.environment`, `var.instance_type` |
| **`locals`** | 파일 내부에서 재사용하는 계산 값·공통 태그 | `local.common_tags` |
| **`output`** | 생성 완료 후 외부나 다른 스택에 노출하는 결과값 | `alb_dns_name`, `cluster_endpoint` |

### 2.2 표준 실행 워크플로우

```mermaid
flowchart LR
    Code["HCL 코드 작성<br/>(*.tf · *.tfvars)"] --> Init["terraform init<br/>(Provider · Backend 초기화)"]
    Init --> Plan["terraform plan<br/>(State 대비 변경점 미리보기)"]
    Plan --> Review["PR 리뷰 · 승인"]
    Review --> Apply["terraform apply<br/>(실제 클라우드 반영 + State 갱신)"]
```

```bash
terraform fmt -check -recursive
terraform init
terraform validate
terraform plan -out=tfplan
terraform apply tfplan
```

- 프로덕션 CI/CD에서는 `plan` 결과를 `-out=tfplan` 파일로 고정해 리뷰하고, 승인 후 정확히 그 계획만 `apply`해야 계획 시점과 반영 시점 사이의 드리프트를 막는다.

---

## 3. 다중 리소스(`for_each`)와 의존성 · `lifecycle`

### 3.1 `count`의 인덱스 함정과 `for_each`

`count`는 리소스를 배열 인덱스(`[0]`, `[1]`, `[2]`)로 식별한다.
서브넷 목록 `["a", "b", "c"]`에서 `"a"`를 지우면 `"b"`가 `[0]`으로, `"c"`가 `[1]`로 밀리면서 기존 `"b"`와 `"c"`까지 삭제 후 재생성한다.
반면 `for_each`는 Map이나 Set의 **키 문자열**로 식별하므로 지운 항목만 정확히 제거한다.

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

### 3.2 의존성 그래프와 `lifecycle`

Terraform은 `aws_subnet`이 `aws_vpc.main.id`를 참조하는 표현식을 보고 자동으로 의존성 그래프(DAG)를 만들어 생성 순서를 결정한다.
IAM 정책 전파처럼 코드 참조로는 드러나지 않는 순서만 `depends_on`으로 명시한다.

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

- `create_before_destroy`: 교체 시 새 리소스를 먼저 띄우고 기존 리소스를 내려 다운타임을 줄인다.
- `prevent_destroy`: 실수로 프로덕션 DB나 S3 버킷이 삭제 대상에 오르면 `plan`/`apply`를 즉시 중단한다.

---

## 4. 팀 협업을 위한 State 관리

### 4.1 S3 원격 Backend와 S3 네이티브 Lock

로컬 `terraform.tfstate` 파일을 Git에 올리면 시크릿 평문 노출과 팀원 간 덮어쓰기 사고가 난다.
원격 State는 Amazon S3(버전 관리 + KMS 암호화)에 저장한다.
과거에는 동시 실행 잠금을 위해 별도 DynamoDB 테이블을 만들었지만, **Terraform 1.10 이상**에서는 S3 조건부 쓰기를 활용한 **`use_lockfile = true`** 옵션만으로 네이티브 Lock이 동작한다.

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

### 4.2 코드로 다루는 State: `import`와 `moved` 블록

CLI 명령(`terraform state mv`, `terraform import`)을 개발자 로컬에서 직접 치면 감사 기록이 남지 않는다.
선언형 블록을 코드에 넣어 PR 리뷰를 거쳐 반영한다.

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

- `moved` 블록을 써 두면 리소스 이름 변경이나 모듈 리팩토링 때 Terraform이 기존 리소스를 파괴하지 않고 State 주소만 안전하게 옮긴다.

---

## 5. 모듈과 환경 분리 실무 원칙

### 5.1 환경별 디렉토리 분리 (Workspace 비권장)

`terraform workspace`는 여러 환경이 같은 코드와 같은 Backend 경로 구조를 공유하므로, `dev` 작업 중 실수로 `prod` 워크스페이스에 `apply`하는 휴먼 에러가 잦다.
프로덕션에서는 공통 인프라를 `modules/`로 추상화하고, `envs/dev`와 `envs/prod` 디렉토리를 물리적으로 나눠 State 키와 버전 승격을 독립 관리한다.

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

- 직접 모든 리소스를 바닥부터 짜기보다 검증된 공식 레지스트리 모듈(`terraform-aws-modules/vpc/aws`, `terraform-aws-modules/eks/aws`)을 버전 고정(`version = "~> 5.19"`)해 조합하는 편이 유지보수 비용이 훨씬 적다.

### 5.2 Git 관리와 보안 체크리스트

- **커밋해야 할 파일**: `*.tf`, `.terraform.lock.hcl`(팀원·CI 간 Provider 바이너리 해시 일치 보장), 민감 정보가 없는 `*.tfvars`.
- **`.gitignore` 필수 제외**: `.terraform/`, `*.tfstate`, `*.tfstate.backup`, `tfplan`, 시크릿이 담긴 `*.auto.tfvars`.
- **시크릿 주입**: DB 비밀번호나 API 키는 `tfvars`에 적지 않고 AWS Secrets Manager(`data "aws_secretsmanager_secret_version"`)나 CI OIDC 환경 변수로 주입한다.

---

## 6. 실전 Terraform 적용 글 모음

이 글에서 정리한 문법과 State·모듈 원칙을 실제 AWS 아키텍처에 적용한 시리즈 글들이다.

- [AWS Private EC2 운영 가이드 2편](/blog/aws-private-ec2-guide-2) — VPC · 서브넷 · 라우트 테이블 · ALB · Private EC2를 단일 `main.tf`로 구축
- [Kubernetes · EKS · GitOps 실전 가이드 5편](/blog/eks-production-setup-guide) — `terraform-aws-modules`로 멀티 AZ 프로덕션 AWS EKS · Pod Identity · Karpenter 구성
- [CloudFront CDN 실전 가이드 2편](/blog/cloudfront-cdn-guide-2) — Spring Boot 오리진 앞단에 CloudFront + OAC를 Terraform으로 프로비저닝
