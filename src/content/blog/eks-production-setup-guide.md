---
title: "Kubernetes · EKS · GitOps 실전 가이드 5편: 프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)"
description: "Terraform으로 멀티 AZ 프라이빗 AWS EKS 클러스터를 구축하고 EKS Auto Mode·Karpenter 노드 확장, EKS Pod Identity 권한 관리, AWS Load Balancer Controller(ALB)를 실무 기준으로 설계하는 가이드"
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
heroImage: "../../assets/EksProductionSetupGuide.png"
---

## 서론

2~4편에서 노트북 한 대에 로컬 `kind` 클러스터, ArgoCD GitOps, 관측성 스택을 완성했다.
이제 실제 고객 트래픽을 받는 프로덕션 환경인 <strong>AWS EKS(Elastic Kubernetes Service)</strong>로 무대를 옮길 차례다.

프로덕션 EKS는 "클러스터를 띄우는 것"보다 <strong>네트워크 격리(프라이빗 서브넷), 노드 비용 최적화(Karpenter · EKS Auto Mode), 파드 최소 권한(EKS Pod Identity), 안전한 외부 진입점(ALB + ACM TLS)</strong>을 처음부터 코드(IaC)로 고정하는 일이 성패를 가른다.
이번 편에서는 실무에서 바로 쓰이는 Terraform EKS 설계 핵심을 정리한다.

- 1편 — [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide)
- 2편 — [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup)
- 3편 — [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline)
- 4편 — [Grafana Alloy · Loki · Prometheus 관측성 구축](/blog/kind-loki-grafana-log-monitoring)
- <strong>5편 — 프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter) (이 글)</strong>
- 6편 — [프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)](/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>PoC는 `eksctl`이 빠르지만 프로덕션은 반드시 Terraform(`terraform-aws-modules/eks/aws`)으로 관리한다</strong> — `dev`·`staging`·`prod` 환경 재현, PR 코드 리뷰, EKS Access Entries 권한 관리를 코드로 일원화한다.
- <strong>워커 노드는 멀티 AZ 프라이빗 서브넷에 배치하고, 퍼블릭 서브넷에는 ALB와 NAT 게이트웨이만 둔다</strong> — 서브넷 태그(`kubernetes.io/role/elb`, `karpenter.sh/discovery`)가 빠지면 ALB 생성과 노드 탐색이 막힌다.
- <strong>노드 확장은 2026년 기준 Managed Node Group 대신 Karpenter 또는 EKS Auto Mode를 우선 검토한다</strong> — 부하에 맞춰 초 단위로 최적 인스턴스(Spot · Graviton4)를 프로비저닝하고 유휴 노드를 자동 통합한다.
- <strong>파드 AWS 권한은 레거시 IRSA보다 EKS Pod Identity를 기본 선택한다</strong> — 클러스터별 OIDC 신뢰 정책을 반복 수정할 필요 없이 IAM Role 하나를 여러 클러스터에서 재사용한다.
- <strong>외부 라우팅은 AWS Load Balancer Controller로 ALB 하나를 여러 서비스가 공유(`group.name`)하고 ACM 인증서로 HTTPS를 종단한다</strong> — `target-type: ip`를 쓰면 kube-proxy 홉 없이 파드 IP로 직행한다.

---

## 1. 프로덕션 EKS 아키텍처와 도구 선택

프로덕션 EKS 클러스터는 최소 2~3개 가용 영역(AZ)에 걸쳐 프라이빗 워커 노드를 분산 배치하고, 외부 요청은 퍼블릭 서브넷의 ALB만 받도록 경계를 긋는다.

```mermaid
flowchart TB
    User["외부 사용자 (HTTPS)"] --> R53["Route 53 + ACM TLS"]
    R53 --> ALB["AWS ALB<br/>(Public Subnets)"]

    subgraph VPC["AWS VPC (Multi-AZ)"]
        subgraph Priv["Private Subnets (AZ-a / AZ-b / AZ-c)"]
            Nodes["EKS Worker Nodes<br/>(Karpenter / Auto Mode)"]
            Pods["Spring Boot Pods<br/>(Pod Identity 권한)"]
            Nodes --- Pods
        end
        CP["AWS 관리형<br/>EKS Control Plane"]
    end

    ALB -->|target-type: ip| Pods
    CP --> Nodes
```

### 1.1 `eksctl` vs Terraform

| 기준 | `eksctl` | Terraform (`terraform-aws-modules`) |
|-----|----------|-------------------------------------|
| **적합 용도** | 15분 내 단발성 PoC·학습 | 프로덕션 멀티 환경(`dev`/`staging`/`prod`) |
| **연계 리소스** | EKS·VPC 중심 | VPC, RDS, ElastiCache, IAM, KMS, Route 53 통합 관리 |
| **변경 검증** | 즉시 반영(사전 diff 약함) | `terraform plan`으로 PR 단계 변경 사전 검증 |

Terraform 상태 관리(S3 Backend + 원격 Lock)와 모듈 기초는 [Terraform 실전 기초 가이드](/blog/terraform-basics-guide)를 참고한다.

---

## 2. Terraform으로 VPC와 EKS 클러스터 구성

### 2.1 필수 서브넷 태그

AWS Load Balancer Controller와 Karpenter는 서브넷 태그를 보고 ALB 배치 위치와 워커 노드 생성 서브넷을 찾는다.
VPC 설계 원칙은 [AWS VPC 엣지 라우팅 시리즈](/blog/aws-vpc-edge-routing-guide-0)에서 상세히 다룬다.

```hcl
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.19"

  name = "prod-eks-vpc"
  cidr = "10.0.0.0/16"

  azs             = ["ap-northeast-2a", "ap-northeast-2c"]
  private_subnets = ["10.0.1.0/24", "10.0.2.0/24"]
  public_subnets  = ["10.0.101.0/24", "10.0.102.0/24"]

  enable_nat_gateway     = true
  single_nat_gateway     = false
  enable_dns_hostnames   = true

  public_subnet_tags = {
    "kubernetes.io/role/elb" = 1
  }

  private_subnet_tags = {
    "kubernetes.io/role/internal-elb" = 1
    "karpenter.sh/discovery"          = "prod-eks"
  }
}
```

### 2.2 EKS 모듈 핵심 설정

2026년 신규 클러스터는 레거시 `aws-auth` ConfigMap 대신 **EKS Access Entries**(`authentication_mode = "API"`)와 **EKS Pod Identity Agent** 애드온을 기본 활성화한다.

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

- `system` 노드 그룹(2대, ARM64 Bottlerocket)에는 CoreDNS, Karpenter, ArgoCD 같은 핵심 시스템 애드온만 안정적으로 올리고, 애플리케이션 워크로드는 Karpenter(3절)에 맡긴다.

```bash
terraform init
terraform plan
terraform apply
aws eks update-kubeconfig --region ap-northeast-2 --name prod-eks
kubectl get nodes
```

---

## 3. 노드 프로비저닝: Managed Node Group vs Karpenter vs EKS Auto Mode

클러스터 운영 비용의 대부분은 워커 노드 EC2에서 나온다.
인스턴스 패밀리·Graviton4·Spot 선택 기준은 [AWS EC2 실무 가이드](/blog/aws-ec2-guide)와 맞물리며, EKS 노드 확장은 세 가지 방식 중 팀 규모에 맞춰 고른다.

| 방식 | 동작 원리 | 스케일 속도 | 추천 상황 |
|-----|----------|-----------|----------|
| **Managed Node Group + Cluster Autoscaler** | 사전 정의한 ASG 노드 그룹 단위 증감 | 2~4분 | 고정 워크로드, 시스템 애드온 전용 노드 |
| **Karpenter** | 파드 스펙을 보고 최적 EC2(Spot·On-Demand·Graviton) 직접 생성 및 자동 통합 | 30~60초 | 비용 최적화·트래픽 변동이 큰 프로덕션 표준 |
| **EKS Auto Mode** | AWS가 컴퓨팅·스토리지·ALB·보안 패치까지 완전 관리(내부적으로 Karpenter 기반) | 30~60초 | 인프라 전담 인력이 적어 운영 부담을 최소화하고 싶은 팀 |

### 3.1 Karpenter `NodePool` 예시

Karpenter를 직접 운영한다면 `NodePool` 하나로 Graviton4(`arm64`)·AMD64와 Spot 우선 배치를 선언한다.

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

- `WhenEmptyOrUnderutilized` 정책은 트래픽이 빠진 밤 시간대에 흩어진 파드를 더 작은 노드로 모으고 남는 EC2를 자동 반납해 월 비용을 30~50% 줄인다.

---

## 4. 파드 AWS 권한: EKS Pod Identity

파드가 Amazon S3, SQS, Secrets Manager에 접근할 때 정적 Access Key를 `Secret`에 넣는 방식은 절대 금물이다.
과거 표준이던 <strong>IRSA(IAM Roles for Service Accounts)</strong>는 클러스터마다 OIDC Provider를 만들고 IAM Role 신뢰 정책에 클러스터 OIDC URL을 일일이 적어야 해서 멀티 클러스터 운영이 번거로웠다.

2026년 신규 구축에서는 **EKS Pod Identity**를 기본 채택한다(자격 증명 연합 원리는 [AWS Credential Federation 심화](/blog/aws-credential-federation-deep-dive) 참고).

| 항목 | 레거시 IRSA | EKS Pod Identity |
|-----|------------|------------------|
| **IAM 신뢰 정책 주체** | 클러스터별 고유 OIDC ARN | `pods.eks.amazonaws.com` 단일 서비스 주체 |
| **멀티 클러스터 재사용** | 클러스터 추가마다 신뢰 정책 수정 필요 | IAM Role 하나를 여러 클러스터에 그대로 연결 |
| **매핑 방식** | ServiceAccount Annotation 수동 기입 | AWS API(`aws_eks_pod_identity_association`)로 중앙 관리 |

```hcl
resource "aws_eks_pod_identity_association" "marketplace_s3" {
  cluster_name    = module.eks.cluster_name
  namespace       = "prod"
  service_account = "marketplace-sa"
  role_arn        = aws_iam_role.marketplace_app.arn
}
```

- `eks-pod-identity-agent` 애드온이 각 노드에서 임시 자격 증명을 주입하므로 앱 코드는 AWS SDK 기본 자격 증명 체인을 그대로 호출한다.

---

## 5. 외부 트래픽 라우팅: AWS Load Balancer Controller (ALB)

프로덕션 EKS에서는 서비스마다 `LoadBalancer` 타입(NLB)을 따로 띄우면 비용과 보안 그룹 관리가 폭증한다.
**AWS Load Balancer Controller**를 설치해 Ingress(또는 Gateway API)를 하나의 공유 **ALB**로 묶고, **ACM** 인증서로 HTTPS를 종단하며, **ExternalDNS**로 Route 53 레코드를 자동 갱신한다.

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

- `target-type: ip`: ALB가 워커 노드 `NodePort`를 거치지 않고 VPC CNI가 할당한 파드 IP로 트래픽을 직접 보낸다.
- `group.name: prod-shared-alb`: 여러 마이크로서비스의 Ingress가 동일한 그룹 이름을 공유하면 ALB 1대만 생성해 시간당 요금을 절감한다.

### 5.1 ALB 앞단에 AWS API Gateway가 필요한가

일반적인 백엔드 API라면 ALB에서 EKS 파드로 직결하는 구조가 지연 시간과 비용 면에서 가장 깔끔하다.
외부 파트너에게 API Key 기반 사용량 제한(Usage Plan)을 강제하거나, Lambda와 EKS 백엔드를 단일 도메인 뒤에 섞어 노출할 때만 AWS API Gateway를 추가한다.

---

## 6. 프로덕션 운영 체크리스트와 다음 단계

- **SSH 없는 노드 접근**: 워커 노드에 퍼블릭 IP나 SSH 포트를 열지 않고 AWS Systems Manager Session Manager로 접속한다([AWS Private EC2 접속 가이드](/blog/aws-bastion-host-guide)).
- **클러스터 업그레이드**: EKS 마이너 버전은 표준 지원 기간(14개월)이 지나면 연장 지원 추가 요금이 붙으므로 분기마다 `dev`, `staging`, `prod` 순으로 한 마이너 버전씩 올린다.
- **관측성 확장**: 4편에서 익힌 Grafana Alloy · Loki · Prometheus 구조를 EKS에서는 S3 백엔드 Loki와 Amazon Managed Service for Prometheus(또는 Mimir)로 확장한다.

이제 프로덕션 EKS 인프라가 준비됐다.
마지막 편인 [6편 — 프로덕션 EKS GitOps CI/CD](/blog/eks-argocd-gitops-pipeline-guide)에서는 GitHub Actions OIDC, Amazon ECR, ArgoCD `ApplicationSet`으로 코드 푸시부터 멀티 환경 무중단 배포까지 전체 파이프라인을 자동화한다.
