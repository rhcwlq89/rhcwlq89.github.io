---
title: "Kubernetes · EKS · GitOps 실전 가이드 4편: Grafana Alloy · Loki · Prometheus 관측성 구축"
description: "kind 로컬 클러스터에 Prometheus, Loki, Grafana Alloy, Grafana를 Helm으로 설치하고 Spring Boot 로그·메트릭을 수집해 LogQL·PromQL로 조회하는 실전 가이드"
pubDate: 2026-03-08T09:00:00+09:00
updatedDate: 2026-12-17T09:00:00+09:00
tags:
  [
    "Kubernetes",
    "Grafana",
    "Grafana Alloy",
    "Loki",
    "Prometheus",
    "Observability",
    "kind",
  ]
heroImage: "../../assets/KindLokiGrafanaMonitoring.png"
---

## 서론

[이전 글](/blog/kind-argocd-gitops-pipeline)에서 ArgoCD로 Git 변경을 자동 반영하는 로컬 GitOps 파이프라인을 구축했다.
하지만 배포가 자동화해도 파드가 재시작하면 이전 `kubectl logs`는 사라지고, 파드가 여러 개로 늘어나면 터미널마다 로그를 뒤지기 어렵다.

이번 편에서는 `kind` 클러스터에 **Prometheus**(메트릭), **Loki**(로그 저장소), **Grafana Alloy**(수집기), **Grafana**(시각화)를 설치해 로컬 관측성(Observability) 스택을 완성한다.
기존 Promtail은 2026년 3월 공식 지원 종료(EOL) 수순을 밟았으므로, 최신 표준인 **Grafana Alloy** DaemonSet으로 로그 수집을 구성한다.

- 1편 — [Kubernetes 핵심 개념과 배포 전략](/blog/kubernetes-basics-guide)
- 2편 — [kind 로컬 클러스터 구축과 앱 배포](/blog/kind-local-k8s-cluster-setup)
- 3편 — [kind + ArgoCD 로컬 GitOps 파이프라인](/blog/kind-argocd-gitops-pipeline)
- <strong>4편 — Grafana Alloy · Loki · Prometheus 관측성 구축 (이 글)</strong>
- 5편 — [프로덕션 AWS EKS 구축 (Terraform · Pod Identity · Karpenter)](/blog/eks-production-setup-guide)
- 6편 — [프로덕션 EKS GitOps CI/CD (GitHub Actions OIDC · ECR · ArgoCD)](/blog/eks-argocd-gitops-pipeline-guide)

---

## TL;DR

- <strong>Loki는 로그 본문 대신 `namespace`·`pod`·`app` 라벨만 인덱싱해 Elasticsearch 대비 메모리를 대폭 아낀다</strong> — 로컬 `kind`와 중소규모 EKS 클러스터에 부담 없이 올린다.
- <strong>로그 수집기는 유지보수가 종료한 Promtail 대신 Grafana Alloy를 DaemonSet으로 배포한다</strong> — Alloy 하나가 로그·메트릭·OpenTelemetry 트레이스를 통합 파이프라인으로 처리한다.
- <strong>`kube-prometheus-stack`의 Grafana에 Loki를 `additionalDataSources`로 명시하고, 다른 차트의 사이드카 자동 등록은 끈다</strong> — 두 방식이 겹치면 데이터소스 중복·누락 충돌을 일으킨다.
- <strong>Spring Boot 앱은 Actuator `/actuator/prometheus`와 `ServiceMonitor`만 연결하면 Prometheus가 자동으로 메트릭을 수집한다</strong> — 애플리케이션 쪽 OTel 계측과 Tempo 트레이싱 확장은 [스프링부트 실무 가이드 7편](/blog/springboot-practical-guide-7)에서 이어서 다룬다.

---

## 1. 관측성 스택 아키텍처

Kubernetes에서 로그와 메트릭은 수집 방식이 다르다.
Prometheus는 앱 엔드포인트를 주기적으로 긁어 가는(Pull) 방식이고, Grafana Alloy는 각 노드의 `/var/log/pods/` 파일을 읽어 Loki로 밀어 넣는(Push) 방식이다.

```mermaid
flowchart LR
    Pod["Spring Boot Pod<br/>(stdout 로그 · /actuator/prometheus)"]
    Alloy["Grafana Alloy<br/>(DaemonSet 수집기)"]
    Loki[("Loki<br/>(라벨 기반 로그 저장소)")]
    Prom[("Prometheus<br/>(시계열 메트릭 저장소)")]
    Graf["Grafana<br/>(통합 대시보드 · Explore)"]

    Pod -->|노드 로그 파일| Alloy
    Alloy -->|HTTP Push| Loki
    Prom -->|ServiceMonitor Scrape| Pod
    Loki -->|LogQL| Graf
    Prom -->|PromQL| Graf
```

| 컴포넌트 | 역할 | 핵심 특징 |
|---------|------|----------|
| **Grafana Alloy** | 노드별 로그·텔레메트리 수집기(DaemonSet) | Promtail 후속 공식 수집기, River 문법 기반 파이프라인 |
| **Loki** | 로그 저장소 | 라벨만 인덱싱하고 본문은 압축 청크로 저장해 경량 운영 |
| **Prometheus** | 메트릭 수집·저장소 | `ServiceMonitor` CRD로 타깃 자동 탐색(Service Discovery) |
| **Grafana** | 통합 시각화·알림 UI | 한 화면에서 LogQL(로그)과 PromQL(메트릭)을 교차 분석 |

---

## 2. `monitoring` 네임스페이스와 `kube-prometheus-stack` 설치

관측성 도구는 애플리케이션 네임스페이스와 분리해 `monitoring`에 모아 둔다.

```bash
kubectl create namespace monitoring
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add grafana https://grafana.github.io/helm-charts
helm repo update
```

### 2.1 로컬 경량 `prometheus-values.yaml` 작성

로컬 `kind` 환경에서 메모리 과점유를 막기 위해 보존 기간을 24시간으로 줄이고, `kube-prometheus-stack`이 띄우는 Grafana에 Loki 데이터소스를 미리 연결한다.

```yaml
grafana:
  adminPassword: <grafana-admin-password>
  additionalDataSources:
    - name: Loki
      type: loki
      url: http://loki-gateway.monitoring.svc.cluster.local
      access: proxy
      isDefault: false

prometheus:
  prometheusSpec:
    retention: 24h
    serviceMonitorSelectorNilUsesHelmValues: false
    resources:
      requests:
        cpu: 100m
        memory: 256Mi
      limits:
        memory: 512Mi

alertmanager:
  enabled: false
```

- `serviceMonitorSelectorNilUsesHelmValues: false`: Prometheus가 특정 Helm 릴리스 라벨이 없는 `ServiceMonitor`도 모든 네임스페이스에서 자동 인식하도록 풀어 준다.

```bash
helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack \
  --namespace monitoring \
  -f prometheus-values.yaml
```

---

## 3. Loki와 Grafana Alloy 설치

과거에는 `grafana/loki-stack` 차트로 Loki와 Promtail을 묶어 설치했지만, Promtail 은퇴와 함께 공식 차트도 **`grafana/loki` + `grafana/alloy`** 분리 설치로 전환했다.

### 3.1 Loki 단일 바이너리(`SingleBinary`) 설치

로컬 실습에서는 분산 컴포넌트 대신 `SingleBinary` 모드로 경량 설치한다.

```yaml
deploymentMode: SingleBinary
loki:
  auth_enabled: false
  commonConfig:
    replication_factor: 1
  storage:
    type: filesystem
  schemaConfig:
    configs:
      - from: "2024-04-01"
        store: tsdb
        object_store: filesystem
        schema: v13
        index:
          prefix: loki_index_
          period: 24h
singleBinary:
  replicas: 1
read:
  replicas: 0
write:
  replicas: 0
backend:
  replicas: 0
chunksCache:
  enabled: false
resultsCache:
  enabled: false
```

```bash
helm upgrade --install loki grafana/loki \
  --namespace monitoring \
  -f loki-values.yaml
```

### 3.2 Grafana Alloy DaemonSet 설치

Alloy는 클러스터의 모든 워커 노드에서 파드 로그를 읽어 `namespace`·`pod`·`app` 라벨을 붙인 뒤 Loki Gateway로 전송한다.

```yaml
alloy:
  configMap:
    content: |
      discovery.kubernetes "pods" {
        role = "pod"
      }

      discovery.relabel "pod_logs" {
        targets = discovery.kubernetes.pods.targets
        rule {
          source_labels = ["__meta_kubernetes_namespace"]
          target_label  = "namespace"
        }
        rule {
          source_labels = ["__meta_kubernetes_pod_name"]
          target_label  = "pod"
        }
        rule {
          source_labels = ["__meta_kubernetes_pod_label_app"]
          target_label  = "app"
        }
      }

      loki.source.kubernetes "pod_logs" {
        targets    = discovery.relabel.pod_logs.output
        forward_to = [loki.write.local.receiver]
      }

      loki.write "local" {
        endpoint {
          url = "http://loki-gateway.monitoring.svc.cluster.local/loki/api/v1/push"
        }
      }
```

```bash
helm upgrade --install alloy grafana/alloy \
  --namespace monitoring \
  -f alloy-values.yaml
kubectl get pods -n monitoring
```

### 3.3 트러블슈팅: Grafana 데이터소스 중복·충돌

여러 Helm 차트를 함께 설치할 때 가장 흔한 함정은 **Grafana 사이드카 ConfigMap 충돌**이다.
`kube-prometheus-stack`의 Grafana는 `grafana_datasource: "1"` 라벨이 붙은 ConfigMap을 감지해 데이터소스를 자동 등록한다.
만약 다른 차트가 기본값으로 사이드카용 Loki ConfigMap을 함께 만들면, 2.1절에서 선언한 `additionalDataSources`와 겹쳐 Loki 데이터소스가 중복하거나 조회가 깨진다.

- 해결 원칙은 명확하다: 데이터소스 등록 권한은 **`kube-prometheus-stack`의 `additionalDataSources` 한 곳**으로 일원화하고, 다른 차트의 `grafana.sidecar.datasources.enabled` 옵션은 반드시 `false`로 끈다.
- 설치 전 `helm show values <chart> | grep -A 5 sidecar`로 기본값을 확인하면 충돌을 사전에 막는다.

---

## 4. Grafana 접속과 LogQL · PromQL 조회

포트 포워딩으로 로컬 브라우저에서 Grafana 대시보드를 연다.

```bash
kubectl port-forward svc/kube-prometheus-stack-grafana -n monitoring 3000:80
```

`http://localhost:3000`에 `admin`과 2.1절에서 설정한 비밀번호로 로그인한 뒤 좌측 **Explore** 메뉴를 연다.

### 4.1 실무에서 가장 자주 쓰는 LogQL 패턴

```logql
{namespace="default", app="marketplace"}
```

```logql
{namespace="default", app="marketplace"} |= "ERROR" != "health"
```

```logql
sum by (pod) (rate({namespace="default", app="marketplace"} |= "ERROR" [5m]))
```

- `{...}` 라벨 셀렉터로 먼저 대상을 좁힌 뒤 `|=`(포함)·`!=`(제외) 필터를 거는 순서가 스캔 비용을 최소화한다.
- 우측 상단 **Live** 버튼을 누르면 `kubectl logs -f`처럼 여러 파드의 실시간 로그 스트림을 한 화면에서 본다.

---

## 5. Spring Boot `ServiceMonitor` 메트릭 연동

로그만으로는 "CPU가 튀어서 느린지, DB 커넥션 풀이 말랐는지" 알기 어렵다.
Spring Boot 앱에 `spring-boot-starter-actuator`와 `micrometer-registry-prometheus`를 추가하고 `/actuator/prometheus`를 노출해 두면(상세 계측 규칙은 [스프링부트 실무 가이드 6편](/blog/springboot-practical-guide-6) 참고), `ServiceMonitor` YAML 하나로 Prometheus 수집이 끝난다.

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: marketplace-metrics
  namespace: monitoring
spec:
  namespaceSelector:
    matchNames:
      - default
  selector:
    matchLabels:
      app: marketplace
  endpoints:
    - port: http
      path: /actuator/prometheus
      interval: 15s
```

```bash
kubectl apply -f marketplace-servicemonitor.yaml
```

- `Service` 매니페스트의 `ports[].name`이 `ServiceMonitor`의 `port: http`와 정확히 일치해야 Prometheus가 타깃을 인식한다.
- Grafana Explore에서 Prometheus 데이터소스를 고르고 `rate(http_server_requests_seconds_count[5m])`나 `jvm_memory_used_bytes`를 조회하면 실시간 트래픽과 JVM 힙 추이를 확인한다.

---

## 6. 정리: 로컬 `kind`에서 프로덕션 EKS로

2~4편을 거치며 노트북 한 대에 멀티 노드 클러스터, ArgoCD GitOps, Grafana Alloy · Loki · Prometheus 관측성 스택을 모두 띄웠다.

| 영역 | 로컬 `kind` (2~4편) | 프로덕션 AWS EKS (5~6편) |
|-----|--------------------|-------------------------|
| **클러스터 · 노드** | Docker 컨테이너 노드 | Terraform EKS + EKS Auto Mode 또는 Karpenter |
| **외부 라우팅** | Ingress 컨트롤러 / localhost | AWS Load Balancer Controller(ALB) + ACM TLS |
| **이미지 · 배포** | `kind load` + 단일 `Application` | GitHub Actions OIDC + Amazon ECR + `ApplicationSet` |
| **관측성 저장소** | Loki `SingleBinary` + 로컬 디스크 | Loki S3 백엔드 + Prometheus 장기 저장(Mimir/AMP) + Grafana Tempo |

다음 편인 [5편 — 프로덕션 AWS EKS 구축](/blog/eks-production-setup-guide)에서는 이 구조를 실제 AWS 클라우드 위에 Terraform, EKS Pod Identity, Karpenter로 안전하게 올리는 방법을 다룬다.
