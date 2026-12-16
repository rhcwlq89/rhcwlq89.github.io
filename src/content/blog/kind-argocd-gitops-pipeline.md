---
title: "Kubernetes · EKS · GitOps 실전 가이드 3편: kind + ArgoCD 로컬 GitOps 파이프라인"
description: "kind 로컬 클러스터에 ArgoCD를 설치하고 Helm 차트 기반 Application CRD, prune·selfHeal 자동 동기화, Drift 복구까지 GitOps Pull 배포 원리를 실습합니다."
pubDate: 2026-03-07T11:00:00+09:00
updatedDate: 2026-12-17T04:36:00+09:00
tags:
  - Kubernetes
  - kind
  - ArgoCD
  - GitOps
  - Helm
  - DevOps
heroImage: "../../assets/KindArgoCdGitops.png"
---

## 서론

[이전 글](/blog/kind-local-k8s-cluster-setup)에서는 `kind` 로컬 클러스터를 만들고 Spring Boot 이미지를 직접 적재했다.
하지만 배포할 때마다 개발자가 로컬에서 `kubectl apply`를 치는 방식은 누가 언제 어떤 버전을 반영했는지 추적이 안 되고, 수동 수정으로 클러스터 상태가 Git과 어긋나는 <strong>설정 드리프트(Drift)</strong>를 만든다.

**GitOps**는 Git 저장소를 유일한 진실의 원천(Single Source of Truth)으로 삼고, 클러스터 안의 컨트롤러(**ArgoCD**)가 Git 변경을 감지해 스스로 동기화하는 Pull 기반 배포 모델이다.
이번 편에서는 kind 클러스터에 ArgoCD를 올리고 Helm 차트와 `selfHeal`로 자동 배포·자가 복구를 직접 검증한다.

- 1편 — [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide)
- 2편 — [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup)
- <strong>3편 — kind + ArgoCD 로컬 GitOps 파이프라인 (이 글)</strong>
- 4편 — [Grafana Alloy · Loki · Prometheus 관측성 구축](/blog/kind-loki-grafana-log-monitoring)
- 5편 — [프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)](/blog/eks-production-setup-guide)
- 6편 — [프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)](/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>GitOps는 Push(`kubectl apply`) 대신 Pull(ArgoCD 동기화) 방식을 쓴다</strong> — CI 서버가 클러스터 관리자 자격 증명을 가질 필요가 없어 보안 경계가 깔끔해진다.
- <strong>애플리케이션 코드 저장소와 배포 매니페스트 저장소(`deploy` repo)를 분리한다</strong> — 코드 커밋과 배포 이력을 독립적으로 추적하고 `git revert` 한 번으로 즉시 롤백한다.
- <strong>`automated` 동기화에서 `prune: true`와 `selfHeal: true`가 핵심이다</strong> — Git에서 지운 리소스를 정리하고, 누군가 수동으로 바꾼 클러스터 상태를 Git 기준으로 자동 되돌린다.
- <strong>로컬 kind에서 검증한 Helm 차트와 ArgoCD `Application` 구조는 6편 프로덕션 EKS GitOps의 `ApplicationSet`으로 그대로 확장한다</strong> — 환경별 `values-<env>.yaml`만 분리하면 된다.

---

## 1. Push 배포 vs Pull 기반 GitOps

```mermaid
flowchart LR
    Dev["개발자"] -->|git push values.yaml| Git["Git 배포 저장소<br/>(Desired State)"]
    Argo["ArgoCD<br/>(클러스터 내부 컨트롤러)"] -->|지속 감시 · Pull| Git
    Argo -->|Diff 계산 · Sync| K8s["Kubernetes 클러스터<br/>(Actual State)"]
```

| 비교 항목 | 전통 CI Push (`kubectl apply`) | GitOps Pull (ArgoCD) |
|----------|-------------------------------|----------------------|
| **클러스터 자격 증명** | CI 서버에 `kubeconfig` / 관리자 권한 보관 | 클러스터 외부로 배포 권한 노출 없음 |
| **드리프트(Drift) 감지** | 다음 배포 때까지 수동 변경 방치 | ArgoCD가 실시간 감지 후 `selfHeal` 자동 복구 |
| **배포 이력과 롤백** | CI 로그를 뒤져 수동 복구 | `git revert` 커밋만으로 선언적 즉시 롤백 |

---

## 2. kind 클러스터에 ArgoCD 설치

Helm으로 전용 `argocd` 네임스페이스에 설치한다.

```bash
helm repo add argo https://argoproj.github.io/argo-helm
helm repo update
helm install argocd argo/argo-cd \
  --namespace argocd \
  --create-namespace \
  --set server.insecure=true
```

- `--set server.insecure=true`: 로컬 포트 포워딩이나 Ingress 뒤에서 HTTP로 간편하게 UI에 접근할 때만 쓰고, 프로덕션 EKS(6편)에서는 TLS를 유지한다.

파드가 모두 `Running`이 되면 초기 `admin` 비밀번호를 조회하고 UI를 연다.

```bash
kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath="{.data.password}" | base64 -d && echo
kubectl port-forward svc/argocd-server -n argocd 8081:80
```

- 브라우저에서 `http://localhost:8081`에 `admin` 계정으로 로그인한다.

---

## 3. 배포 저장소(Helm Chart) 구조 설계

애플리케이션 소스 코드와 배포 YAML을 분리한 `marketplace-deploy` 저장소의 최소 구조다.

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

`values-local.yaml`에는 2편에서 `kind load`로 적재한 이미지 태그와 로컬 리소스 한도를 선언한다.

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

- 환경별 차이(레플리카 수, 이미지 태그, 메모리 한도, Ingress 호스트)만 `values-local.yaml`·`values-prod.yaml`에 분리하면 `templates/`는 전 환경에서 100% 공용한다.

---

## 4. ArgoCD `Application` 등록과 `selfHeal` 검증

ArgoCD에 어떤 Git 저장소를 어느 네임스페이스로 동기화할지 선언하는 `Application` CRD를 적용한다.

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

- **`prune: true`**: Git에서 삭제한 Kubernetes 리소스를 클러스터에서도 자동 삭제한다.
- **`selfHeal: true`**: 누군가 `kubectl scale deployment marketplace --replicas=5 -n marketplace`로 수동 변경해도 ArgoCD가 몇 초 안에 Git 선언값(`2`)으로 강제 복원한다.
- **배포 테스트**: `values-local.yaml`의 `tag`를 `"0.1.2"`로 바꿔 `git push`하면 ArgoCD가 기본 3분 주기(웹훅 연동 시 즉시)로 새 버전을 감지해 무중단 롤링 업데이트를 실행한다.

---

## 정리

ArgoCD GitOps를 로컬 kind에서 먼저 익혀 두면 프로덕션 EKS 전환 시 배포 사고를 크게 줄인다.

- **Pull 모델 (1~2절)**: CI가 클러스터에 직접 접근하지 않고 ArgoCD가 Git 상태를 끌어와 동기화한다.
- **Helm 계층 분리 (3절)**: 공통 `templates/` 위에 `values-local.yaml`·`values-prod.yaml`만 덮어써 환경 일관성을 유지한다.
- **선언적 자가 복구 (4절)**: `prune: true`와 `selfHeal: true`로 수동 조작 드리프트를 차단하고 `git revert`로 즉시 롤백한다.

다음 [4편](/blog/kind-loki-grafana-log-monitoring)에서는 이 kind 클러스터에 **Grafana Alloy · Loki · Prometheus · Grafana** 관측성 스택을 올려 파드 로그와 메트릭을 한 화면에서 추적한다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **GitOps** | Git 저장소를 인프라·배포 상태의 유일한 진실의 원천으로 삼고 컨트롤러가 자동 동기화하는 운영 방식 |
| **Drift (드리프트)** | 수동 `kubectl` 수정 때문에 클러스터 실제 상태가 Git 선언 상태와 어긋난 현상 |
| **ArgoCD Application CRD** | 소스 Git 경로, 대상 클러스터·네임스페이스, 동기화 정책을 선언하는 커스텀 리소스 |
| **`selfHeal`** | 클러스터 수동 변경을 감지하면 Git 기준으로 자동 되돌리는 ArgoCD 옵션 |

### 공식 참고 자료

- [ArgoCD 공식 문서](https://argo-cd.readthedocs.io/)
- [OpenGitOps 원칙](https://opengitops.dev/)
