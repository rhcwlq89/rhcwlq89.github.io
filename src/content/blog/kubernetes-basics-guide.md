---
title: "Kubernetes · EKS · GitOps 실전 가이드 1편: Kubernetes 핵심 개념과 배포 전략"
description: "Kubernetes 컨트롤 플레인과 워커 노드 구조, Pod·Deployment·Service·Gateway API·PVC 핵심 오브젝트, 롤링 업데이트와 Helm, 실무 kubectl 명령까지 5분 만에 정리합니다."
pubDate: 2026-03-07T09:00:00+09:00
updatedDate: 2026-12-17T04:32:00+09:00
tags:
  - Kubernetes
  - K8s
  - Docker
  - DevOps
  - Infrastructure
  - GitOps
heroImage: "../../assets/KubernetesBasicsGuide.png"
---

## 서론

Docker Compose로 단일 서버에 컨테이너 몇 개를 띄우는 일은 간단하다.
하지만 서버가 여러 대로 늘어나고 무중단 배포, 장애 시 자동 복구, 트래픽 급증에 따른 자동 확장이 필요해지면 수동 운영은 한계에 부딪힌다.

<strong>Kubernetes(K8s)</strong>는 여러 서버를 하나의 클러스터로 묶어 컨테이너 배치, 자가 치유, 네트워크 라우팅, 무중단 배포를 선언적으로 자동화하는 컨테이너 오케스트레이션 플랫폼이다.

이 6부작 시리즈는 Kubernetes 기초 개념에서 출발해 로컬 `kind` 실습(배포·GitOps·관측성)을 거쳐 프로덕션 AWS EKS와 GitHub Actions · ArgoCD CI/CD 파이프라인까지 하나의 흐름으로 연결한다.

- <strong>1편 — Kubernetes 핵심 개념과 배포 전략 (이 글)</strong>
- 2편 — [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup)
- 3편 — [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline)
- 4편 — [Grafana Alloy · Loki · Prometheus 관측성 구축](/blog/kind-loki-grafana-log-monitoring)
- 5편 — [프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)](/blog/eks-production-setup-guide)
- 6편 — [프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)](/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>Kubernetes는 "원하는 상태(Desired State)"를 YAML로 선언하면 컨트롤 플레인이 현재 상태를 계속 맞춰 주는 선언형 시스템이다</strong> — 파드가 죽거나 노드가 꺼져도 자동으로 새 파드를 띄운다.
- <strong>실무 배포의 기본 단위는 파드 단독이 아니라 `Deployment`다</strong> — `Deployment`가 `ReplicaSet`을 관리해 복제본 유지, 무중단 롤링 업데이트, 즉시 롤백을 처리한다.
- <strong>파드 IP는 재시작마다 바뀌므로 고정 진입점인 `Service`와 외부 라우팅 계층(`Ingress` · `Gateway API`)을 분리한다</strong> — 신규 클러스터는 차세대 표준인 Gateway API 전환 흐름을 함께 염두에 둔다.
- <strong>설정(`ConfigMap`)과 민감 정보(`Secret`)는 컨테이너 이미지 바깥에서 주입하고, 영구 데이터는 `PVC`와 `StorageClass`로 동적 프로비저닝한다</strong> — 하나의 이미지로 개발·운영 환경을 공용한다.
- <strong>운영 배포에서는 `kubectl` 명령을 직접 치기보다 `Helm` 차트와 GitOps(3·6편)로 선언적 매니페스트를 버전 관리한다</strong> — 로컬 `kind`에서 검증한 매니페스트를 EKS에 그대로 확장한다.

---

## 1. 클러스터 아키텍처: 컨트롤 플레인과 워커 노드

Kubernetes 클러스터는 지휘 본부인 <strong>컨트롤 플레인(Control Plane)</strong>과 실제 컨테이너가 돌아가는 <strong>워커 노드(Worker Node)</strong>로 역할을 나눈다.
AWS EKS 같은 관리형 서비스는 컨트롤 플레인을 클라우드가 대신 운영하므로 팀은 워커 노드와 애플리케이션에 집중한다.

```mermaid
flowchart TB
    subgraph CP["Control Plane (지휘 계층)"]
        API["kube-apiserver<br/>(모든 요청 진입점)"]
        ETCD[("etcd<br/>(클러스터 상태 저장소)")]
        SCH["kube-scheduler<br/>(파드 배치 결정)"]
        CM["controller-manager<br/>(원하는 상태 유지)"]
        API --- ETCD
        API --- SCH
        API --- CM
    end

    subgraph WN["Worker Node (실행 계층)"]
        KL["kubelet<br/>(파드 생명주기 실행)"]
        KP["kube-proxy<br/>(네트워크 규칙 관리)"]
        POD["Pods<br/>(App 컨테이너 실행)"]
        KL --> POD
    end

    API --> KL
    API --> KP
```

| 구성 요소 | 위치 | 핵심 역할 |
|----------|------|----------|
| **`kube-apiserver`** | Control Plane | `kubectl`·컨트롤러·노드의 모든 통신이 거치는 유일한 REST API 관문 |
| **`etcd`** | Control Plane | 클러스터의 모든 매니페스트와 상태를 저장하는 분산 키-값 저장소 |
| **`kube-scheduler`** | Control Plane | CPU·메모리 요청량과 친화성 규칙을 보고 새 파드를 어느 노드에 둘지 결정 |
| **`controller-manager`** | Control Plane | 현재 상태가 Desired State와 다르면 복구 루프를 지속 실행 |
| **`kubelet`** | Worker Node | 각 노드에서 컨테이너 런타임(`containerd`)을 통해 파드를 실행하고 상태 보고 |

---

## 2. 워크로드와 설정 핵심 오브젝트

### 2.1 Pod · ReplicaSet · Deployment 계층

실무에서는 `Pod`를 직접 생성하지 않고 **`Deployment`**를 선언한다.
`Deployment`가 `ReplicaSet`을 만들고, `ReplicaSet`이 지정한 수만큼 `Pod`를 유지한다.

```mermaid
flowchart LR
    DEP["Deployment<br/>(배포 전략 · 롤백)"] --> RS["ReplicaSet<br/>(복제본 개수 유지)"]
    RS --> P1["Pod 1"]
    RS --> P2["Pod 2"]
    RS --> P3["Pod 3"]
```

- **Namespace**: 하나의 클러스터 안에서 `dev`, `staging`, `prod`, `monitoring`처럼 리소스와 권한 경계를 논리적으로 분리한다.
- **Label & Selector**: `app: marketplace` 같은 키-값 라벨로 오브젝트를 느슨하게 연결한다. `Service`가 트래픽을 보낼 파드를 찾는 기준도 바로 셀렉터다.

### 2.2 ConfigMap · Secret과 컨테이너 이미지

애플리케이션 설정은 이미지에 굽지 않고 외부 리소스로 주입한다.

| 오브젝트 | 저장 대상 | 운영 주의점 |
|---------|----------|------------|
| **`ConfigMap`** | 프로필, URL, 타임아웃 같은 일반 설정 | 환경별 값만 바꿔 동일 컨테이너 이미지 재사용 |
| **`Secret`** | DB 비밀번호, JWT 시크릿, API 키 | 기본은 Base64 인코딩일 뿐이므로 `etcd` 암호화 또는 AWS Secrets Manager + External Secrets Operator 연동 필수 |

컨테이너 이미지는 Kubernetes에 내장 레지스트리가 없으므로 **Amazon ECR**, **GHCR**, **Docker Hub** 같은 외부 레지스트리에서 노드가 내려받아 실행한다.
로컬 실습(`kind`)에서는 레지스트리 없이 `kind load docker-image`로 노드에 직접 적재한다(2편 참고).

---

## 3. 네트워킹: Service · Ingress · Gateway API

파드는 재시작할 때마다 IP가 바뀐다.
따라서 <strong>고정 가상 IP와 DNS 이름(`service.namespace.svc.cluster.local`)</strong>을 제공하는 `Service`가 앞단에서 라벨이 일치하는 파드로 트래픽을 분산한다.

| 진입 계층 | 노출 범위 | 주 용도 |
|----------|----------|---------|
| **`ClusterIP`** (기본값) | 클러스터 내부 전용 | 백엔드 마이크로서비스 간 내부 통신 |
| **`NodePort`** | 모든 노드의 고정 포트(`30000~32767`) | 로컬 테스트·특수 네트워크 디버깅 |
| **`LoadBalancer`** | 클라우드 외부 로드 밸런서 연동 | AWS NLB/ALB 자동 생성 (L4/L7 외부 노출) |
| **`Ingress` / `Gateway API`** | HTTP/HTTPS 도메인·경로 기반 L7 라우팅 | 단일 로드 밸런서로 여러 서비스 라우팅 + TLS 종료 |

> <strong>참고 (Ingress에서 Gateway API로의 전환)</strong>:
> 기존 커뮤니티 `ingress-nginx` 컨트롤러는 유지보수 종료(2026년 3월 은퇴) 수순을 밟으면서, Kubernetes 공식 차세대 표준인 **Gateway API**(`Gateway` + `HTTPRoute`)와 AWS Load Balancer Controller·Envoy Gateway 채택이 빠르게 늘고 있다.
> 2~3편 로컬 실습에서는 개념 이해를 위해 표준 라우팅 흐름을 익히고, 5~6편 EKS 프로덕션에서는 AWS ALB 연동 기준으로 다룬다.

---

## 4. 스토리지와 배포 전략

### 4.1 PV · PVC · StorageClass

컨테이너 내부 파일시스템은 파드가 사라지면 함께 지워진다.
영구 데이터가 필요하면 개발자가 **`PVC(PersistentVolumeClaim)`**로 용량과 접근 모드를 요청하고, **`StorageClass`**가 AWS EBS(`gp3`) 같은 스토리지를 동적으로 생성해 연결한다.

- 상태가 없는(Stateless) API 서버는 `Deployment`를 쓰고, DB·Kafka처럼 고유 네트워크 ID와 개별 볼륨이 필요한 워크로드는 **`StatefulSet`**을 쓴다(운영 RDB는 가급적 Amazon RDS/Aurora 사용 권장).

### 4.2 무중단 롤링 업데이트와 헬스 프로브

`Deployment`의 기본 배포 전략인 **RollingUpdate**는 새 버전 파드가 `Readiness Probe`를 통과해 트래픽을 받을 준비가 끝난 뒤에야 구버전 파드를 종료한다.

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

- `maxUnavailable: 0`: 배포 도중에도 최소 3대 용량을 그대로 유지해 무중단을 보장한다.
- `requests.memory == limits.memory`: Kubernetes 메모리 QoS를 예측 가능하게 맞춰 갑작스러운 OOMKill 위험을 줄인다([스프링부트 실무 가이드 9편](/blog/springboot-practical-guide-9) 참고).
- **Helm**: 환경마다 반복되는 YAML을 템플릿과 `values.yaml`로 묶는 Kubernetes 패키지 관리자다. 3편과 6편에서 ArgoCD와 결합해 실전 배포를 구성한다.

---

## 5. 실무에서 매일 쓰는 `kubectl` 치트시트

| 목적 | 명령어 |
|------|--------|
| 파드 목록·노드·IP 확인 | `kubectl get pods -n <namespace> -o wide` |
| 장애 원인(이벤트·이미지·프로브) 상세 추적 | `kubectl describe pod <pod-name> -n <namespace>` |
| 실시간 로그 확인 (직전 크래시 로그 포함) | `kubectl logs -f <pod-name> -n <namespace> --previous` |
| 실행 중인 파드 셸 진입 | `kubectl exec -it <pod-name> -n <namespace> -- sh` |
| 로컬에서 클러스터 내부 서비스 포트 포워딩 | `kubectl port-forward svc/<service-name> 8080:80 -n <namespace>` |
| 매니페스트 적용 및 배포 롤백 | `kubectl apply -f <file>.yaml` / `kubectl rollout undo deployment/<name>` |

---

## 정리

Kubernetes의 핵심은 명령어로 서버를 고치는 대신 **원하는 상태를 선언하고 컨트롤 루프에 맡기는 사고방식**이다.

- **아키텍처 (1절)**: 컨트롤 플레인(`apiserver`·`etcd`·`scheduler`·`controller-manager`)이 상태를 유지하고 워커 노드(`kubelet`)가 컨테이너를 실행한다.
- **핵심 오브젝트 (2~3절)**: 배포는 `Deployment`, 내부 고정 진입점은 `Service`, L7 외부 라우팅은 `Ingress`/`Gateway API`, 설정 분리는 `ConfigMap`·`Secret`으로 나눈다.
- **무중단 운영 (4~5절)**: `Readiness`/`Liveness` 프로브, `maxUnavailable: 0`, 메모리 요청·제한 일치를 기본선으로 두고, 장애 시 `describe`와 `logs --previous`로 원인을 찾는다.

다음 [2편](/blog/kind-local-k8s-cluster-setup)에서는 내 노트북 Docker 위에 **kind 멀티 노드 클러스터**를 직접 띄우고 Spring Boot 애플리케이션을 배포하면서 실전 트러블슈팅을 경험한다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **Desired State** | YAML 매니페스트로 선언한 클러스터 목표 상태 (컨트롤 플레인이 현재 상태를 여기에 계속 수렴시킴) |
| **Pod** | Kubernetes에서 스케줄링·배포하는 최소 단위 (하나 이상의 컨테이너와 공유 네트워크·볼륨) |
| **ReplicaSet** | 지정한 개수만큼 동일한 파드가 항상 살아 있게 유지하는 컨트롤러 |
| **PVC (PersistentVolumeClaim)** | 파드가 필요한 영구 스토리지 용량과 접근 모드를 요청하는 리소스 |
| **Gateway API** | 기존 `Ingress`의 한계를 보완하는 Kubernetes 공식 L4/L7 라우팅 표준 API |
| **Helm** | 쿠버네티스 매니페스트를 차트(Chart) 단위로 템플릿화·버전 관리하는 패키지 매니저 |

### 공식 참고 자료

- [Kubernetes 공식 문서 — 개념](https://kubernetes.io/docs/concepts/)
- [Kubernetes Gateway API 공식 문서](https://gateway-api.sigs.k8s.io/)
- [Helm 공식 문서](https://helm.sh/docs/)
