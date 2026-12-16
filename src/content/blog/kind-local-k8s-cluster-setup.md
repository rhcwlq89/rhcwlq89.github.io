---
title: "Kubernetes · EKS · GitOps 실전 가이드 2편: kind 로컬 클러스터 구축과 앱 배포"
description: "Docker 기반 kind로 1 Control Plane + 2 Worker 로컬 K8s 클러스터를 만들고, Spring Boot 멀티 스테이지 이미지를 적재·배포하며 CrashLoopBackOff까지 해결하는 실전 실습을 정리합니다."
pubDate: 2026-03-07T10:00:00+09:00
updatedDate: 2026-12-17T04:34:00+09:00
tags:
  - Kubernetes
  - kind
  - Docker
  - Spring Boot
  - DevOps
  - GitOps
heroImage: "../../assets/KindLocalK8sCluster.png"
---

## 서론

AWS EKS를 바로 띄워 실습하면 클러스터 제어 플레인 요금(월 ~$73)과 NAT 게이트웨이 비용이 매달 나간다.
반면 <strong>kind(Kubernetes IN Docker)</strong>는 Docker 컨테이너를 노드로 삼아 노트북 한 대에 멀티 노드 Kubernetes 클러스터를 1분 만에 띄우고 실험한다.

[이전 글](/blog/kubernetes-basics-guide)에서 다룬 `Deployment`, `Service`, 라우팅, 프로브 개념을 이번 편에서 직접 손으로 돌려 본다.
특히 Spring Boot 앱을 로컬 클러스터에 올릴 때 실무에서 가장 자주 만나는 `ImagePullBackOff`와 `CrashLoopBackOff`(Redis/Kafka Auto-Configuration 충돌) 트러블슈팅까지 함께 정리한다.

- 1편 — [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide)
- <strong>2편 — kind 로컬 클러스터 구축과 앱 배포 (이 글)</strong>
- 3편 — [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline)
- 4편 — [Grafana Alloy · Loki · Prometheus 관측성 구축](/blog/kind-loki-grafana-log-monitoring)
- 5편 — [프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)](/blog/eks-production-setup-guide)
- 6편 — [프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)](/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>`kind`는 Docker 컨테이너로 1 Control Plane + 2 Worker 멀티 노드 클러스터를 무료로 구성한다</strong> — `extraPortMappings`로 로컬 `80`·`443` 포트를 클러스터 진입점에 바로 연결한다.
- <strong>로컬 빌드 이미지는 `kind load docker-image`로 노드에 적재하고 `imagePullPolicy: IfNotPresent`를 지정한다</strong> — `:latest` 태그를 쓰면 Kubernetes가 원격 레지스트리에서 당기려다 `ImagePullBackOff`를 일으킨다.
- <strong>Spring Boot 컨테이너는 멀티 스테이지 Dockerfile + `-XX:MaxRAMPercentage=75.0`으로 경량화한다</strong> — 빌드 도구(Gradle)를 최종 런타임 이미지에서 분리한다.
- <strong>로컬 경량 프로필에 Redis·Kafka가 없다면 `spring.autoconfigure.exclude`로 자동 구성을 명시적으로 끈다</strong> — `CrashLoopBackOff` 원인은 항상 `kubectl logs --previous`로 첫 예외 스택을 확인한다.
- <strong>이 편에서 만든 로컬 클러스터는 3편 ArgoCD GitOps와 4편 Grafana Alloy 관측성 실습의 기반이 된다</strong> — 클러스터를 지우지 말고 그대로 이어서 사용한다.

---

## 1. 사전 준비와 kind 멀티 노드 클러스터 생성

macOS 기준으로 Docker 런타임(OrbStack 또는 Docker Desktop)과 세 가지 CLI 도구를 설치한다.

```bash
brew install kind kubectl helm
```

- **OrbStack 권장**: Docker Desktop보다 메모리 사용량이 적고 멀티 노드 kind 기동 속도가 빠르다.

### 1.1 `kind-config.yaml` 작성

외부 HTTP/HTTPS 트래픽을 로컬 호스트(`localhost:80`, `443`)로 연결하고 워커 노드 2대를 함께 띄우는 설정이다.

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: local-dev
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: InitConfiguration
        nodeRegistration:
          kubeletExtraArgs:
            node-labels: "ingress-ready=true"
    extraPortMappings:
      - containerPort: 80
        hostPort: 80
        protocol: TCP
      - containerPort: 443
        hostPort: 443
        protocol: TCP
  - role: worker
  - role: worker
```

```bash
kind create cluster --config kind-config.yaml
kubectl get nodes -o wide
```

- 세 노드(`local-dev-control-plane`, `worker`, `worker2`)가 모두 `Ready` 상태로 뜨면 클러스터 준비 완료다.

---

## 2. 로컬 진입점 라우팅(Ingress / Gateway) 구성

호스트의 `localhost:80`으로 들어온 요청을 클러스터 내부 `Service`로 전달하려면 라우팅 컨트롤러가 필요하다.
로컬 kind 실습에서는 빠른 테스트를 위해 Ingress 컨트롤러를 설치하거나, 차세대 표준인 <strong>Envoy Gateway(Gateway API)</strong>를 올려 동일하게 실습할 수 있다.

```bash
kubectl apply -f https://kind.sigs.k8s.io/examples/ingress/deploy-ingress-nginx.yaml
kubectl wait --namespace ingress-nginx \
  --for=condition=ready pod \
  --selector=app.kubernetes.io/component=controller \
  --timeout=120s
```

- `node-labels: "ingress-ready=true"`가 붙은 `control-plane` 노드에 컨트롤러가 배치해 호스트 `80`/`443` 포트를 수신한다.
- 프로덕션 EKS(5편)에서는 커뮤니티 `ingress-nginx` 대신 **AWS Load Balancer Controller(ALB)** 또는 **Gateway API**로 교체한다.

---

## 3. Spring Boot 이미지 빌드와 kind 적재

### 3.1 멀티 스테이지 Dockerfile

빌드 스테이지와 실행 스테이지를 분리해 런타임 이미지 크기를 줄이고 컨테이너 메모리 한도를 존중하게 설정한다.

```dockerfile
FROM eclipse-temurin:21-jdk-alpine AS builder
WORKDIR /app
COPY gradlew settings.gradle.kts build.gradle.kts ./
COPY gradle gradle
RUN ./gradlew dependencies --no-daemon
COPY src src
RUN ./gradlew bootJar --no-daemon -x test

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
COPY --from=builder /app/build/libs/*.jar app.jar
USER app
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "app.jar"]
```

- `USER app`: 컨테이너를 `root`가 아닌 비특권 사용자로 실행한다.
- `-XX:MaxRAMPercentage=75.0`: 파드 메모리 제한의 75%를 힙으로 쓰고 25%를 Metaspace·OS 여유분으로 남긴다.

### 3.2 로컬 이미지 빌드 및 kind 노드 적재

```bash
docker build -t marketplace:0.1.0 .
kind load docker-image marketplace:0.1.0 --name local-dev
```

- **주의**: 이미지 태그에 `:latest`를 쓰면 Kubernetes가 `imagePullPolicy` 기본값을 `Always`로 바꿔 원격 Docker Hub를 조회하다 `ImagePullBackOff`가 발생한다.
- 반드시 명시적 버전 태그(`0.1.0`)와 `imagePullPolicy: IfNotPresent`를 함께 지정한다.

---

## 4. 트러블슈팅: `CrashLoopBackOff` 잡기

로컬 kind에 Spring Boot 앱을 처음 올리면 외부 인프라(Redis·Kafka)를 아직 띄우지 않았는데 의존성 때문에 파드가 `CrashLoopBackOff`에 빠지는 일이 잦다.

```mermaid
flowchart LR
    P["Pod: CrashLoopBackOff"] --> D["kubectl describe pod<br/>(Exit Code · OOMKilled 확인)"]
    D --> L["kubectl logs --previous<br/>(직전 종료 스택 트레이스 확인)"]
    L --> F["로컬 프로필 자동 구성 제외<br/>또는 경량 의존성 연결"]
```

```bash
kubectl describe pod <pod-name> -n marketplace
kubectl logs <pod-name> -n marketplace --previous
```

- `Unable to connect to Redis`나 `Kafka broker not available` 예외가 보이면, 로컬 경량 K8s 프로필(`application-k8s-local.yml`)에서 아직 붙이지 않은 인프라 자동 구성을 제외하거나 Docker/kind 내부에 경량 인스턴스를 띄운다.

```yaml
spring:
  autoconfigure:
    exclude:
      - org.springframework.boot.autoconfigure.data.redis.RedisAutoConfiguration
      - org.springframework.boot.autoconfigure.kafka.KafkaAutoConfiguration
```

- 수정 후 새 버전 태그(`0.1.1`)로 다시 빌드·`kind load`해 롤아웃하면 이전 실패 원인을 버전별로 명확히 추적한다.

---

## 정리

`kind`를 쓰면 클라우드 과금 없이 프로덕션과 거의 동일한 멀티 노드 Kubernetes 동작을 로컬에서 검증한다.

- **클러스터 구성 (1~2절)**: `kind-config.yaml`로 1 Control Plane + 2 Worker와 `80`/`443` 포트 매핑을 묶어 로컬 진입점을 연다.
- **이미지·보안 기준 (3절)**: 멀티 스테이지 Dockerfile, 비특권 사용자, `MaxRAMPercentage=75.0`, 명시적 버전 태그 + `IfNotPresent`로 `ImagePullBackOff`를 차단한다.
- **장애 진단 순서 (4절)**: `CrashLoopBackOff`가 뜨면 `describe pod`로 종료 코드·OOM 여부를 보고 `logs --previous`로 첫 예외 스택을 확인한다.

다음 [3편](/blog/kind-argocd-gitops-pipeline)에서는 수동 `kubectl apply`를 버리고, 방금 만든 kind 클러스터 위에 **ArgoCD와 Helm 차트 기반 GitOps 자동 배포 파이프라인**을 구축한다.

---

## 부록

### 자주 쓰는 kind 명령어

| 목적 | 명령어 |
|------|--------|
| 클러스터 목록 조회 | `kind get clusters` |
| 로컬 이미지 적재 | `kind load docker-image <image>:<tag> --name <cluster>` |
| 컨텍스트 전환 | `kubectl config use-context kind-<cluster>` |
| 클러스터 삭제 | `kind delete cluster --name <cluster>` |

### 공식 참고 자료

- [kind 공식 문서](https://kind.sigs.k8s.io/)
- [Kubernetes 디버깅 가이드](https://kubernetes.io/docs/tasks/debug/debug-application/)
