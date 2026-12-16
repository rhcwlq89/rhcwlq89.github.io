---
title: "Kubernetes · EKS · GitOps 실전 가이드 6편: 프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)"
description: "GitHub Actions OIDC로 정적 AWS 키 없이 멀티 아키텍처 이미지를 Amazon ECR에 푸시하고, ArgoCD ApplicationSet으로 dev·staging·prod 멀티 환경 EKS 배포와 즉시 롤백을 자동화하는 가이드"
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
heroImage: "../../assets/EksArgoCdGitopsGuide.png"
---

## 서론

[이전 글](/blog/eks-production-setup-guide)에서 Terraform, Karpenter, EKS Pod Identity, AWS Load Balancer Controller로 프로덕션 EKS 인프라를 구축했다.
이제 개발자가 코드를 푸시하면 테스트, 멀티 아키텍처 컨테이너 빌드, Amazon ECR 업로드, 환경별 무중단 배포까지 자동으로 흐르는 **프로덕션 GitOps CI/CD 파이프라인**을 연결해 시리즈를 마무리한다.

3편에서 로컬 `kind`로 익힌 단일 ArgoCD `Application` 개념을, 이번 편에서는 **GitHub Actions OIDC**와 **ArgoCD `ApplicationSet`**, **External Secrets Operator**로 프로덕션 수준으로 확장한다.

- 1편 — [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide)
- 2편 — [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup)
- 3편 — [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline)
- 4편 — [Grafana Alloy · Loki · Prometheus 관측성 구축](/blog/kind-loki-grafana-log-monitoring)
- 5편 — [프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)](/blog/eks-production-setup-guide)
- <strong>6편 — 프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD) (이 글)</strong>

---

## TL;DR

- <strong>CI(GitHub Actions)와 CD(ArgoCD)의 권한 경계를 완전히 나눈다</strong> — GitHub Actions는 EKS 클러스터 접근 권한 없이 Amazon ECR 푸시와 배포 저장소의 이미지 태그 갱신만 담당한다.
- <strong>GitHub Actions에서 정적 AWS Access Key 대신 OIDC(`id-token: write`)로 임시 IAM Role을 발급받는다</strong> — 키 유출과 주기적 수동 로테이션 부담을 없앤다.
- <strong>Karpenter Graviton4(`arm64`)와 `amd64` 혼합 노드를 쓴다면 CI에서 멀티 아키텍처 이미지를 빌드하고 커밋 SHA 태그를 붙인다</strong> — `:latest` 대신 불변 태그를 써야 롤백과 감사 추적이 정확하다.
- <strong>멀티 환경(`dev` · `staging` · `prod`)은 과거 App-of-Apps YAML 복제 대신 `ApplicationSet` 하나로 선언한다</strong> — `dev`는 자동 동기화하고 `prod`는 배포 저장소 PR 승인을 거쳐 반영한다.
- <strong>`selfHeal: true` 환경에서 롤백은 `argocd app rollback`이 아니라 배포 저장소의 `git revert`로 실행한다</strong> — Git 이력과 클러스터 상태가 항상 일치한다.

---

## 1. 프로덕션 GitOps CI/CD 전체 흐름

프로덕션에서는 <strong>애플리케이션 코드 저장소(`app-repo`)</strong>와 <strong>Kubernetes 배포 저장소(`deploy-repo`)</strong>를 분리한다.
CI 파이프라인이 테스트와 이미지 빌드를 끝낸 뒤 `deploy-repo`의 이미지 태그만 바꾸면, EKS 내부의 ArgoCD가 변경을 감지해 클러스터에 동기화한다.

```mermaid
flowchart LR
    Dev["개발자<br/>(git push)"] --> GHA["GitHub Actions CI<br/>(OIDC 임시 자격 증명)"]
    GHA -->|멀티 아키텍처 Push| ECR[("Amazon ECR<br/>(불변 SHA 태그)")]
    GHA -->|values 태그 갱신 PR| DeployRepo["Deploy Git Repo<br/>(Helm 차트 · 환경별 values)"]
    Argo["ArgoCD ApplicationSet<br/>(EKS 내부 Pull 동기화)"] -->|지속 감시| DeployRepo
    Argo -->|Diff · Sync| EKS["AWS EKS<br/>(dev / staging / prod)"]
```

| 단계 | 담당 도구 | 보유 권한 |
|-----|----------|----------|
| **빌드 · 테스트 · 이미지 푸시 (CI)** | GitHub Actions | OIDC 기반 ECR Push 전용 IAM Role + `deploy-repo` 쓰기 토큰 |
| **클러스터 동기화 (CD)** | EKS 내부 ArgoCD | `deploy-repo` 읽기 전용 + EKS 네임스페이스 배포 권한 |

---

## 2. EKS에 프로덕션 ArgoCD 설치

프로덕션 EKS에서는 3편의 단일 매니페스트 대신 공식 Helm 차트로 고가용성(HA) 구성을 올리고, 5편에서 설치한 AWS Load Balancer Controller로 HTTPS 대시보드를 연결한다.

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

- `alb.ingress.kubernetes.io/scheme: internal`: ArgoCD 대시보드는 사내 VPN·프라이빗 네트워크에서만 열리도록 내부 ALB로 제한한다.
- `server.insecure: true`: TLS 종단은 앞단 ALB(ACM)가 맡고, ALB에서 ArgoCD 파드 구간은 내부 HTTP로 통신해 리다이렉트 루프를 막는다.

```bash
helm upgrade --install argocd argo/argo-cd \
  --namespace argocd \
  --create-namespace \
  -f argocd-values.yaml
```

---

## 3. GitHub Actions OIDC + Amazon ECR + 배포 태그 자동 갱신

GitHub Secrets에 장기 AWS Access Key를 저장하는 대신 AWS IAM OIDC Provider와 신뢰 정책을 맺어 실행 시점에만 임시 토큰을 받는다(원리는 [AWS Credential Federation 심화](/blog/aws-credential-federation-deep-dive) 참고).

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

- `platforms: linux/amd64,linux/arm64`: 5편의 Karpenter `NodePool`이 Graviton4(`arm64`)와 `amd64` 중 더 저렴한 노드를 골라 띄워도 동일한 태그로 즉시 기동한다.
- `values-dev.yaml`은 자동 커밋해 `dev` 환경에 즉시 반영하고, `staging`·`prod` 승격은 `values-prod.yaml`을 수정하는 Pull Request를 거쳐 팀 리뷰 후 병합한다.

---

## 4. `ApplicationSet`으로 멀티 환경(`dev` · `staging` · `prod`) 선언

과거에는 환경이나 서비스가 늘 때마다 `Application` YAML을 하나씩 복제하는 App-of-Apps 패턴을 썼다.
프로덕션에서는 **`ApplicationSet`** 하나로 공통 Helm 차트와 환경별 `values-<env>.yaml`을 선언적으로 생성한다.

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

- `dev`와 `staging`은 `values-<env>.yaml` 커밋 즉시 자동 동기화하고, `prod`는 PR 병합 후 배포 담당자가 ArgoCD UI나 CLI로 최종 Sync를 실행해 피크 시간대 예기치 않은 배포를 막는다.

---

## 5. 프로덕션 필수 보강: 시크릿 · 점진적 배포 · 즉시 롤백

### 5.1 시크릿은 Git에 올리지 않는다 (External Secrets Operator)

DB 비밀번호나 JWT 서명 키는 `deploy-repo`에 평문으로 커밋할 수 없다.
EKS에 <strong>External Secrets Operator(ESO)</strong>를 설치하고 5편의 **EKS Pod Identity**로 AWS Secrets Manager 권한을 부여하면, Git에는 "어떤 시크릿 키를 가져올지" 선언한 `ExternalSecret` YAML만 남는다.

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

### 5.2 점진적 배포(Canary)와 즉시 롤백

- **점진적 트래픽 전환**: 일반 `Deployment` 롤링 업데이트만으로 부족한 핵심 결제·주문 API는 **Argo Rollouts**를 도입해 ALB 타깃 그룹 가중치를 10%, 50%, 100% 단계로 나누고 Prometheus 에러율이 기준을 넘으면 자동 중단한다.
- **GitOps 롤백 원칙**: 장애 발생 시 `argocd app rollback` 명령을 치면 `selfHeal: true`가 켜진 환경에서는 ArgoCD가 즉시 Git의 최신(문제 있는) 커밋으로 되돌려 버린다. 따라서 배포 저장소에서 문제 커밋을 `git revert`해 푸시하는 것이 가장 빠르고 안전한 표준 롤백 절차다.

```bash
git revert HEAD --no-edit
git push origin main
```

---

## 6. 시리즈 완결: 1~6편 전체 로드맵

여섯 편을 통해 컨테이너 기초부터 프로덕션 AWS EKS 자동 배포까지 하나의 연속된 파이프라인으로 연결했다.

| 편 | 핵심 주제 | 실무에서 가져갈 핵심 |
|----|----------|---------------------|
| **1편** | [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide) | 선언형 상태 관리, `Deployment`, `Service`, 프로브, Gateway API 전환 |
| **2편** | [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup) | 비용 0원 멀티 노드 실습, `kind load`, Spring Boot 컨테이너 최적화 |
| **3편** | [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline) | Pull 기반 배포, 코드·배포 저장소 분리, `prune` · `selfHeal` 검증 |
| **4편** | [Grafana Alloy · Loki · Prometheus 관측성](/blog/kind-loki-grafana-log-monitoring) | Promtail 대체 Alloy DaemonSet, LogQL · PromQL, `ServiceMonitor` |
| **5편** | [프로덕션 AWS EKS 구축](/blog/eks-production-setup-guide) | Terraform 멀티 AZ 프라이빗 VPC, Karpenter · Auto Mode, Pod Identity, 공유 ALB |
| **6편** | **프로덕션 EKS GitOps CI/CD (이 글)** | GitHub Actions OIDC, 멀티 아키텍처 ECR, `ApplicationSet`, ESO, `git revert` 롤백 |
