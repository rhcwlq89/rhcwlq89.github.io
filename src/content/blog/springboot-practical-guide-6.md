---
title: "스프링부트 실무 가이드 6편: 옵저버빌리티 (Metrics · Traces · Health)"
description: "Spring Boot 4 Micrometer @Observed, OpenTelemetry(OTLP), 정확한 PromQL 히스토그램, 안전한 K8s Liveness/Readiness Probe, LGTM vs Datadog·AWS CloudWatch/X-Ray 실무 가이드"
pubDate: 2026-01-25T15:00:00+09:00
updatedDate: 2026-12-17T03:40:00+09:00
tags:
  - Spring Boot
  - Observability
  - OpenTelemetry
  - Prometheus
  - Grafana
  - Datadog
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide6.png"
---

## 서론

아무리 튼튼하게 설계한 서비스도 운영 중에는 반드시 예기치 못한 장애를 만난다. 실무 역량의 차이는 <strong>"장애가 났을 때 몇 시간 헤매는가, 5분 만에 원인을 찍어내는가"</strong>에서 갈린다.

이번 편에서는 옵저버빌리티의 3대 축(Metrics · Traces · Logs) 중 <strong>Metrics, 분산 트레이싱(OpenTelemetry), Kubernetes Probes</strong>를 정리한다. 로그 파이프라인은 [7편: 로깅 전략](/blog/springboot-practical-guide-7)에서 이어서 다룬다.

[이전 글](/blog/springboot-practical-guide-5)에서 데이터베이스 최적화와 쿼리 전략을 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- 3편 — [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- 5편 — [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5)
- <strong>6편 — 옵저버빌리티 (Metrics · Traces · Health) (이 글)</strong>
- 7편 — [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7)
- 8편 — [실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트)](/blog/springboot-practical-guide-8)
- 9편 — [Virtual Threads와 Spring Boot 4 동시성 실무](/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>벤더 중립 표준(Micrometer + OpenTelemetry)으로 계측한다</strong> — 표준 프로토콜로 내보내면 앱 코드를 고치지 않고 Grafana LGTM, Datadog, AWS X-Ray 사이를 오간다.
- <strong>`@Observed` 하나로 메트릭과 분산 트레이스 스팬을 동시에 남긴다</strong> — `percentiles-histogram: true`를 켜고 `sum by (le)`로 버킷을 합산해야 전체 서비스 p95가 정확히 나온다.
- <strong>메트릭 태그에 사용자 ID·주문 ID 같은 무한 값을 넣지 않는다</strong> — 시계열 폭발과 과금 폭탄을 막으려면 유한한 저카디널리티 값만 메트릭에 두고 개별 ID는 로그와 트레이스에 남긴다.
- <strong>Kubernetes `livenessProbe`에 `/actuator/health`를 절대 연결하지 않는다</strong> — 외부 의존성 장애가 연쇄 재시작으로 번지므로 `startup`, `liveness`, `readiness` 세 경로를 분리한다.
- <strong>성장 단계에 맞춰 관측 백엔드를 고른다</strong> — 초기에는 Datadog이나 AWS CloudWatch·X-Ray로 속도를 사고, 트래픽이 커지면 OpenTelemetry 계측을 유지한 채 Grafana LGTM으로 옮긴다.

---

## 1. 옵저버빌리티의 3대 축과 OpenTelemetry

| 축 | 역할 | 장애 대응 질문 | 대표 오픈소스 | 대표 상용·클라우드 |
|----|------|--------------|-------------|-----------------|
| **Metrics** | 시계열 수치 집계 | "지금 에러율·p95가 튀었는가?" | Prometheus / Mimir | Datadog Metrics, AWS CloudWatch / AMP |
| **Traces** | 요청 전 구간 흐름 추적 | "어느 서비스·SQL에서 5초 걸렸는가?" | Grafana Tempo / Jaeger | Datadog APM, AWS X-Ray |
| **Logs** | 구조화된 상세 사건 기록 | "정확히 어떤 예외와 파라미터였는가?" | Grafana Alloy + Loki | Datadog Logs, AWS CloudWatch Logs |

2026년 기준 가장 중요한 원칙은 <strong>OpenTelemetry(OTel) 표준 계측</strong>이다. 애플리케이션이 벤더 전용 SDK 대신 <strong>Micrometer + OTel(OTLP)</strong>로 데이터를 내보내면, 백엔드만 Grafana LGTM, Datadog, AWS X-Ray·AMP로 코드 수정 없이 교체한다.

---

## 2. Micrometer · Prometheus · OTLP 설정 (Spring Boot 4)

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    implementation("io.micrometer:micrometer-registry-prometheus")
    implementation("io.micrometer:micrometer-tracing-bridge-otel")
    implementation("io.opentelemetry:opentelemetry-exporter-otlp")
}
```

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health, info, metrics, prometheus
  endpoint:
    health:
      probes:
        enabled: true
      show-details: when_authorized
  metrics:
    distribution:
      percentiles-histogram:
        http.server.requests: true
  tracing:
    sampling:
      probability: 0.1
  otlp:
    tracing:
      endpoint: ${OTEL_EXPORTER_OTLP_ENDPOINT:http://otel-collector:4318/v1/traces}
```

> <strong>주의</strong>:
> `http.server.requests`에 `percentiles-histogram: true`를 켜야 Prometheus가 `*_bucket` 시계열을 생성해 `histogram_quantile(0.95, ...)`를 계산한다.
> 운영 트래픽이 크면 트레이스 `sampling.probability`를 `0.05~0.1`로 낮추거나, OTel Collector Tail Sampling으로 에러·느린 요청만 100% 수집한다.

---

## 3. 메트릭 유형과 `@Observed` 커스텀 계측

### 3.1 4가지 기본 메트릭 타입

| 타입 | 특징 | 예시 |
|------|------|------|
| **Counter** | 단조 증가 (`rate()`로 초당 비율 계산) | 주문 생성 수, 5xx 에러 수 |
| **Gauge** | 증감하는 현재 스냅샷 | HikariCP 활성 커넥션, 로컬 큐 길이 |
| **Timer** | 횟수 + 총 소요 시간 + 최대/분포 | API 지연 시간, 주문 처리 시간 |
| **Histogram** | 버킷별 분포 (`p95`, `p99` 산출) | HTTP 응답 시간 분포 |

> **Gauge 주의점**: `AtomicInteger`에 비즈니스 활성 주문 수를 담으면 Pod 재시작·다중 Pod 환경에서 값이 틀어진다. Gauge는 **JVM 힙, 스레드 수, 커넥션 풀, 로컬 큐 크기**처럼 프로세스 자체의 현재 상태에만 쓴다.

### 3.2 `@Observed`로 메트릭 + 트레이스 Span 동시 계측

Micrometer `Observation` API(`@Observed`)를 쓰면 메서드 하나에 **Timer 메트릭**과 **분산 트레이싱 Span**을 중복 코드 없이 동시에 기록한다.

```kotlin
@Service
class OrderService(
    private val orderRepository: OrderJpaRepository,
    private val meterRegistry: MeterRegistry
) {
    private val orderFailureCounter = Counter.builder("marketplace.orders.failed")
        .description("Total number of failed order attempts")
        .register(meterRegistry)

    @Observed(
        name = "marketplace.order.create",
        contextualName = "create-order",
        lowCardinalityKeyValues = ["channel", "web"]
    )
    @Transactional
    fun createOrder(buyerId: Long, request: CreateOrderRequest): OrderResponse {
        return try {
            val saved = orderRepository.save(Order.create(buyerId, request))
            OrderResponse.from(saved)
        } catch (ex: Exception) {
            orderFailureCounter.increment()
            throw ex
        }
    }
}
```

---

## 4. 태그 카디널리티와 정확한 PromQL (RED · USE)

### 4.1 High Cardinality 금지

`userId`, `orderId`, `requestId`처럼 무한히 늘어나는 값을 메트릭 태그에 넣으면 시계열 수가 폭발해 Prometheus OOM과 Datadog 과금 폭탄을 맞는다.

메트릭 태그에는 `status`, `payment_type`, `region`처럼 <strong>값이 유한한 저카디널리티(Low Cardinality) 속성만</strong> 넣고, 개별 `orderId`와 `userId`는 <strong>로그와 트레이스 속성(Span Attribute)</strong>에 기록한다.

### 4.2 실무 필수 PromQL (RED & USE)

```promql
# RED - Rate: 초당 요청 수
sum(rate(http_server_requests_seconds_count[5m]))

# RED - Errors: 5xx 에러율 (%)
sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m]))
  / sum(rate(http_server_requests_seconds_count[5m])) * 100

# RED - Duration: 전체 인스턴스 기준 정확한 p95 응답 시간 (반드시 sum by (le)!)
histogram_quantile(
  0.95,
  sum by (le) (rate(http_server_requests_seconds_bucket[5m]))
)

# USE - JVM 힙 사용률 & HikariCP 대기 스레드
sum(jvm_memory_used_bytes{area="heap"}) / sum(jvm_memory_max_bytes{area="heap"}) * 100
hikaricp_connections_pending
```

---

## 5. 분산 트레이싱 (W3C `traceparent` · Tempo · Exemplars)

MSA나 이벤트 기반(3편 Kafka) 구조에서는 HTTP 요청 하나가 여러 서비스와 비동기 Consumer를 거친다.

- **W3C `traceparent` 전파**: Spring Boot 4 + Micrometer Tracing은 `RestClient` HTTP 헤더와 Spring Kafka 메시지 헤더에 `traceparent`를 자동으로 싣고 복원한다.
- <strong>Exemplars(메트릭에서 트레이스로 원클릭 점프)</strong> — Prometheus가 히스토그램 버킷에 대표 `trace_id`를 함께 저장하면, Grafana p95 그래프의 스파이크 지점을 클릭해 <strong>그 순간 느렸던 Trace와 해당 요청의 JSON 로그로 바로 이동</strong>한다.

---

## 6. Kubernetes Probes와 안전한 헬스체크

### 6.1 절대 하면 안 되는 실수: `livenessProbe`에 `/actuator/health` 지정

> <strong>치명적 장애 패턴</strong>:
> `/actuator/health`는 DB·Redis·Kafka·디스크 상태를 모두 합산한다.
> 이를 `livenessProbe`에 걸어두면 <strong>Redis나 Kafka가 10초만 흔들려도 Kubernetes가 멀쩡한 앱 Pod 전부를 연쇄 재시작(CrashLoopBackOff)</strong>해 장애를 키운다.

반드시 `management.endpoint.health.probes.enabled: true`를 켜고 세 가지 Probe를 분리한다.

```yaml
spec:
  terminationGracePeriodSeconds: 40
  containers:
    - name: marketplace-api
      startupProbe:
        httpGet:
          path: /actuator/health/liveness
          port: 8080
        failureThreshold: 30
        periodSeconds: 5

      livenessProbe:
        httpGet:
          path: /actuator/health/liveness
          port: 8080
        periodSeconds: 10
        failureThreshold: 3

      readinessProbe:
        httpGet:
          path: /actuator/health/readiness
          port: 8080
        periodSeconds: 5
        failureThreshold: 3
```

| Probe | 엔드포인트 | 포함 대상 | 실패 시 동작 |
|-------|-----------|----------|-------------|
| **Startup** | `/actuator/health/liveness` | 초기 기동 완료 여부 | 기동 완료 전까지 Liveness·Readiness 대기 |
| **Liveness** | `/actuator/health/liveness` | 프로세스 생존(`livenessState`)만! 외부 의존성 절대 제외 | 컨테이너 재시작 |
| <strong>Readiness</strong> | `/actuator/health/readiness` | 트래픽 수신 가능(`readinessState`, 필수 DB 포함 가능) + Graceful Shutdown 시 즉시 `OUT_OF_SERVICE` | 서비스 엔드포인트에서 제외 (재시작 안 함) |

### 6.2 커스텀 HealthIndicator 작성 시 자원 누수·가짜 체크 주의

```kotlin
@Component
@Profile("docker", "prod")
class KafkaBrokerHealthIndicator(
    private val kafkaAdmin: KafkaAdmin
) : HealthIndicator {

    override fun health(): Health = try {
        AdminClient.create(kafkaAdmin.configurationProperties).use { admin ->
            val clusterId = admin.describeCluster().clusterId().get(2, TimeUnit.SECONDS)
            Health.up().withDetail("clusterId", clusterId).build()
        }
    } catch (ex: Exception) {
        Health.down(ex).build()
    }
}
```

- Redis 헬스체크는 Spring Boot 기본 `RedisHealthIndicator`를 그대로 쓰고, 직접 구현할 때도 반드시 `.use {}`로 커넥션을 닫아 누수를 막는다.
- `kafkaTemplate.producerFactory` 객체만 읽는 코드는 브로커가 죽어 있어도 항상 `UP`이 뜨므로, 실제 클러스터 도달성을 `AdminClient`로 짧게(2초 타임아웃) 확인하되 **Liveness 그룹에는 절대 넣지 않는다.**

---

## 7. 실무에서는? 오픈소스 LGTM vs Datadog · AWS 매니지드

실무 팀의 성장 단계에 따라 옵저버빌리티 스택 선택이 달라진다.

| 스택 | 구성 | 장점 | 트레이드오프 |
|------|------|------|------------|
| **Grafana LGTM + OTel** | Prometheus/Mimir + Grafana + Tempo + Loki/Alloy | SaaS 과금 없이 대규모 트래픽에서 비용 효율 극대화 | 스토리지·컴팩션·알람 인프라를 팀이 직접 운영 |
| **Datadog APM & Infrastructure** | Datadog Agent / OTLP → Datadog SaaS | 설치 즉시 메트릭·트레이스·로그·DBM 자동 상관관계, 인프라 인건비 대폭 절감 | 호스트 수·커스텀 메트릭·인덱싱 로그 증가 시 월 비용 급증 (카디널리티 관리 필수) |
| **AWS 네이티브** | CloudWatch + X-Ray / Managed Prometheus(AMP) & Grafana(AMG) | IAM·ALB·RDS·ECS/EKS와 기본 연동 | 복잡한 APM 드릴다운 UX는 Datadog 대비 아쉬울 수 있음 |

**실무 성장 곡선**: 초기·성장기 팀은 **Datadog**이나 **AWS CloudWatch/X-Ray**로 엔지니어 시간을 사고, 트래픽이 커져 월 관측 비용이 억 단위로 늘어나면 **OpenTelemetry 계측은 그대로 둔 채** 백엔드만 **Grafana LGTM**으로 점진 이전하는 전략이 가장 흔하다.

---

## 8. FAQ (면접 대비)

### Q1. 왜 `livenessProbe`에 `/actuator/health`를 쓰면 안 되는가?

외부 의존성(Redis, Kafka, 외부 API)의 일시 장애가 앱 컨테이너 재시작으로 번져 정상 트래픽까지 마비시키기 때문이다. Liveness는 프로세스 생존만 보는 `/actuator/health/liveness`로 격리한다.

### Q2. PromQL에서 `histogram_quantile(0.95, rate(..._bucket[5m]))`만 쓰면 틀리는 이유는?

인스턴스나 URI 라벨이 여러 개일 때 `sum by (le)` 없이 `histogram_quantile`을 돌리면 라벨 조합마다 별개 곡선이 쪼개져 전체 서비스 p95가 나오지 않는다. 반드시 `sum by (le)`로 버킷을 먼저 합산한다.

### Q3. 왜 OpenTelemetry(OTel) 표준으로 계측해야 하는가?

벤더 전용 에이전트와 SDK에 묶이지 않기 위해서다. OTLP 표준으로 내보내면 초기에는 Datadog이나 AWS X-Ray로 보내다가, 규모가 커졌을 때 코드 변경 없이 OTel Collector 설정만 바꿔 Grafana Tempo·Mimir로 전환한다.

---

## 정리

### Quick Checklist

- [ ] `management.endpoint.health.probes.enabled: true`를 켜고 `liveness` / `readiness` / `startup` Probe를 분리했는가?
- [ ] `percentiles-histogram.http.server.requests: true`를 켜고 `sum by (le)`로 p95/p99를 집계하는가?
- [ ] 메트릭 태그에서 `userId`·`orderId` 같은 고카디널리티 값을 제거했는가?
- [ ] `@Observed` + OpenTelemetry(OTLP)로 메트릭과 분산 트레이스를 벤더 중립적으로 수집하는가?
- [ ] 알람 규칙에 `for` 지속 시간과 `severity`를 두어 일시 스파이크 오탐을 막았는가?

---

다음 편에서는 **Spring Boot 4 내장 Structured Logging, OTel Trace ID 연동, Grafana Alloy(Promtail 대체)와 Datadog Logs**를 다룬다.

👉 [다음: 7편 - 로깅 전략과 파이프라인](/blog/springboot-practical-guide-7)
