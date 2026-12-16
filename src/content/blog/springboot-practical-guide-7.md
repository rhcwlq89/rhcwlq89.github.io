---
title: "스프링부트 실무 가이드 7편: 구조화된 로깅과 파이프라인"
description: "Spring Boot 4 내장 Structured Logging(ECS JSON), OTel traceId 자동 주입, Grafana Alloy(Promtail 대체) + Loki Structured Metadata, PII 마스킹, Datadog Logs·AWS CloudWatch 실무 가이드"
pubDate: 2026-01-25T16:00:00+09:00
updatedDate: 2026-12-17T03:45:00+09:00
tags:
  - Spring Boot
  - Logging
  - Logback
  - Grafana Alloy
  - Loki
  - Datadog
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide7.png"
---

## 서론

6편에서 옵저버빌리티의 Metrics와 Traces를 다뤘다면, 이번 편에서는 마지막 축인 <strong>Logs</strong>를 실무 기준으로 정리한다. 잘 설계한 구조화 로그 파이프라인은 장애 원인 추적 시간을 수 시간에서 수 분으로 줄인다.

2026년 기준으로 <strong>Spring Boot 내장 Structured Logging</strong>과 <strong>Promtail 지원 종료 이후 Grafana Alloy 전환</strong>을 다룬다.

이어서 <strong>Loki 고카디널리티 라벨 함정 회피</strong>와 <strong>Datadog Logs · AWS CloudWatch · S3 + Athena</strong> 비용 관리 전략까지 정리한다.

[이전 글](/blog/springboot-practical-guide-6)에서 Metrics·Traces·Kubernetes Probes를 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- 3편 — [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- 5편 — [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5)
- 6편 — [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6)
- <strong>7편 — 구조화된 로깅과 파이프라인 (이 글)</strong>
- 8편 — [실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트)](/blog/springboot-practical-guide-8)
- 9편 — [Virtual Threads와 Spring Boot 4 동시성 실무](/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Spring Boot 4 내장 Structured Logging으로 한 줄 JSON 로그를 찍는다</strong> — 외부 인코더 XML 없이 `logging.structured.format.console: ecs` 설정 하나로 표준 출력(`stdout`)에 구조화 로그를 내보낸다.
- <strong>OpenTelemetry가 `traceId`를 자동 주입하고 외부 요청 ID는 검증한다</strong> — `X-Request-ID` 허용 문자 정규식으로 로그 위조를 막고 `finally`에서 MDC를 비운다.
- <strong>Promtail 대신 Grafana Alloy를 쓰고 `traceId`를 Loki 라벨에 넣지 않는다</strong> — 고카디널리티 값은 `structured_metadata`에 담아야 스트림 폭발을 막는다.
- <strong>민감정보 마스킹과 지연 로깅을 기본 원칙으로 삼는다</strong> — AOP에서 인자를 통째로 덤프하지 않고 `kotlin-logging-jvm` 람다로 불필요한 문자열 생성을 건너뛴다.
- <strong>실시간 검색과 장기 감사 보관을 분리해 로그 비용을 통제한다</strong> — 헬스체크·반복 `INFO` 로그는 인덱싱에서 제외하고 장기 보관은 S3 + Athena로 넘긴다.

---

## 1. 로깅 기술 스택과 레벨 정책

### 1.1 SLF4J · Logback · Log4j2

- **SLF4J**: 로깅 파사드(인터페이스). 애플리케이션 코드는 항상 SLF4J(또는 `io.github.oshai:kotlin-logging-jvm`)만 의존한다.
- **Logback**: Spring Boot 기본 구현체. 대부분의 서비스에서 충분한 성능과 설정 단순성을 제공한다.
- **Log4j2**: LMAX Disruptor 기반 비동기 로깅 처리량이 극단적으로 필요할 때 선택한다.

### 1.2 운영 로그 레벨 기준

| 레벨 | 기준 | 예시 |
|------|------|------|
| **ERROR** | 즉시 알람·대응이 필요한 시스템 장애 | DB 커넥션 고갈, 외부 PG 5xx, 미처리 예외 |
| **WARN** | 당장 장애는 아니나 추적할 이상 징후·비즈니스 예외 | 재고 부족, Rate Limit 초과, 캐시 fallback |
| **INFO** | 핵심 비즈니스 이벤트·상태 전이 | 주문 생성 완료, 결제 승인, 배치 시작/종료 |
| **DEBUG** | 개발·로컬 진단용 (운영 OFF) | 요청 파라미터 요약, 상세 분기 흐름 |

```yaml
logging:
  level:
    root: WARN
    com.example.marketplace: INFO
    org.springframework: WARN
    org.hibernate: WARN
    org.apache.kafka: WARN
```

---

## 2. Spring Boot 4 내장 Structured Logging (JSON · ECS)

예전에는 JSON 로그를 찍으려면 `logstash-logback-encoder` 의존성과 긴 `logback-spring.xml`을 직접 관리해야 했다.

<strong>Spring Boot 3.4+/4부터는 코어에 내장한 Structured Logging</strong>으로 YAML 한 줄이면 ECS(Elastic Common Schema), Logstash, GELF JSON을 바로 출력한다.

```yaml
logging:
  structured:
    format:
      console: ecs
    ecs:
      service:
        name: marketplace-api
        environment: ${SPRING_PROFILES_ACTIVE:prod}
```

컨테이너(Docker / Kubernetes) 환경에서는 로컬 디스크 파일 롤링 대신 **표준 출력(`stdout`)으로 ECS JSON 한 줄씩 출력**하고, 수집 에이전트(Grafana Alloy / Datadog Agent / Fluent Bit)가 노드 레벨에서 수집하는 12-Factor 방식이 표준이다.

```json
{
  "@timestamp": "2026-01-25T07:00:12.341Z",
  "log.level": "INFO",
  "service.name": "marketplace-api",
  "trace.id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "span.id": "00f067aa0ba902b7",
  "message": "Order created successfully",
  "orderId": "1042"
}
```

---

## 3. MDC · OpenTelemetry `traceId` 전파와 Log Injection 방어

### 3.1 OpenTelemetry 자동 `traceId` / `spanId` 주입

6편의 `micrometer-tracing-bridge-otel`이 붙어 있으면 Spring Boot가 자동으로 `traceId`와 `spanId`를 MDC에 채워 준다. 더 이상 단종된 Spring Cloud Sleuth를 쓰거나 수동으로 HTTP/Kafka 헤더마다 UUID를 복사할 필요가 없다.

### 3.2 `X-Request-ID` 검증 (Log Injection 방어) + MDC 정리

외부 클라이언트가 `X-Request-ID` 헤더에 개행 문자(`\r\n`)나 위조 JSON을 실어 보내면 로그가 오염한다(Log Injection). 반드시 허용 문자 정규식으로 검증한 뒤 MDC에 넣고 `finally`에서 `MDC.clear()`로 비운다.

```kotlin
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class RequestLoggingFilter : OncePerRequestFilter() {

    companion object {
        private val SAFE_REQUEST_ID = Regex("^[a-zA-Z0-9._-]{1,64}$")
    }

    override fun doFilterInternal(
        request: HttpServletRequest,
        response: HttpServletResponse,
        filterChain: FilterChain
    ) {
        val rawHeader = request.getHeader("X-Request-ID")
        val requestId = rawHeader?.takeIf { SAFE_REQUEST_ID.matches(it) }
            ?: UUID.randomUUID().toString()

        MDC.put("requestId", requestId)
        response.setHeader("X-Request-ID", requestId)
        try {
            filterChain.doFilter(request, response)
        } finally {
            MDC.clear()
        }
    }
}
```

### 3.3 비동기(`@Async`) 및 Virtual Threads 컨텍스트 전파

스레드 풀(`@Async`)을 쓰면 워커 스레드가 달라 MDC가 유실한다. `TaskDecorator`로 부모 스레드의 MDC 맵을 복사하고 실행 후 복원한다. (Java 21/25 Virtual Threads에서 `ThreadLocal` 기반 MDC 남용 주의와 `ScopedValue` 전환은 9편에서 깊게 다룬다.)

```kotlin
class MdcTaskDecorator : TaskDecorator {
    override fun decorate(runnable: Runnable): Runnable {
        val callerContext = MDC.getCopyOfContextMap()
        return Runnable {
            val previous = MDC.getCopyOfContextMap()
            try {
                if (callerContext != null) MDC.setContextMap(callerContext) else MDC.clear()
                runnable.run()
            } finally {
                if (previous != null) MDC.setContextMap(previous) else MDC.clear()
            }
        }
    }
}
```

---

## 4. 중앙 집중식 로그 파이프라인 (Grafana Alloy + Loki)

### 4.1 Promtail 공식 EOL(2026.03) 이후 Grafana Alloy 전환

Grafana Labs의 기존 로그 수집기 <strong>Promtail은 2026년 3월 공식 EOL</strong>에 도달했다. 신규 구축과 기존 업그레이드 모두 OpenTelemetry·Prometheus·Loki 파이프라인을 하나로 통합한 <strong>Grafana Alloy</strong>가 표준이다.

> <strong>Loki 치명적 실수 주의 — `traceId`를 Loki `labels`에 넣지 않는다</strong>:
> `traceId`는 요청마다 달라지는 초고카디널리티 값이다. 이를 Loki의 인덱스 라벨(`stage.labels`)로 승격하면 스트림 수가 수백만 개로 폭발해 Loki가 OOM으로 죽는다.
> Loki 라벨에는 `service`, `env`, `level`처럼 값이 적은 속성만 두고, <strong>`traceId`와 `requestId`는 `stage.structured_metadata`</strong>로 넘겨야 안전하고 빠르게 검색한다.

```river
local.file_match "app_logs" {
  path_targets = [{ "__path__" = "/var/log/app/*.json", "service" = "marketplace-api" }]
}

loki.source.file "app_scrape" {
  targets    = local.file_match.app_logs.targets
  forward_to = [loki.process.parse_ecs.receiver]
}

loki.process "parse_ecs" {
  stage.json {
    expressions = {
      level    = "\"log.level\"",
      trace_id = "\"trace.id\"",
      span_id  = "\"span.id\"",
    }
  }

  stage.labels {
    values = {
      level = "",
    }
  }

  stage.structured_metadata {
    values = {
      trace_id = "",
      span_id  = "",
    }
  }

  forward_to = [loki.write.loki_endpoint.receiver]
}

loki.write "loki_endpoint" {
  endpoint {
    url = "http://loki:3100/loki/api/v1/push"
  }
}
```

---

## 5. 실무 유의사항 (PII 마스킹 · 성능 · 예외 로깅)

### 5.1 민감정보(PII) 마스킹과 AOP 인자 덤프 금지

- 비밀번호, 액세스/리프레시 토큰, 카드번호, 주민등록번호, 이메일 원문은 로그에 절대 남기지 않는다.
- AOP 로깅(`LoggingAspect`)에서 `joinPoint.args.contentToString()`으로 컨트롤러 인자를 통째로 찍으면 로그인 비밀번호가 평문으로 유출한다. 메서드 시그니처와 경과 시간만 기록하고, 필요한 ID만 명시적으로 남긴다.

### 5.2 Kotlin 지연 로깅 (`oshai/kotlin-logging-jvm`)

레거시 `io.github.microutils:kotlin-logging`은 `io.github.oshai:kotlin-logging-jvm`으로 이전했다. 람다 방식은 해당 레벨이 꺼져 있으면 문자열 보간 자체를 건너뛴다.

```kotlin
import io.github.oshai.kotlinlogging.KotlinLogging

private val log = KotlinLogging.logger {}

log.debug { "Computed recommendation score for productId=$productId: ${computeDebugSummary()}" }
```

### 5.3 예외 로깅 원칙

- **시스템 예외 (`ERROR`)**: 스택트레이스 전체가 남도록 예외 객체를 마지막 인자로 넘긴다(`log.error("Payment failed [orderId={}]", orderId, ex)`).
- **비즈니스 예외 (`WARN`)**: 재고 부족·권한 오류는 스택트레이스를 찍지 않고 코드와 메시지만 간결히 남긴다(`log.warn("Business rule rejected [code={}]: {}", ex.errorCode, ex.message)`).

---

## 6. 실무에서는? 오픈소스(Loki/OpenSearch) vs Datadog Logs · AWS

로그는 트래픽이 늘수록 **스토리지·인덱싱 비용이 가장 빠르게 폭증하는 영역**이다. 보관 목적(실시간 검색 vs 장기 감사 보관)을 분리해야 비용을 통제한다.

| 스택 | 장점 | 비용·운영 주의점 |
|------|------|----------------|
| **Grafana Alloy + Loki** | 라벨 + Structured Metadata 기반이라 OpenSearch 대비 스토리지·메모리 비용이 매우 낮음 | 고카디널리티 라벨 금지, 대규모 전문 검색(Full-text) 쿼리는 OpenSearch보다 느릴 수 있음 |
| **OpenSearch / ELK** | 강력한 전문 검색·복잡한 집계 대시보드 | 클러스터 RAM·디스크 비용과 샤드 운영 부담이 큼 |
| <strong>Datadog Logs</strong> | ECS JSON 자동 파싱 + `trace.id`로 APM 트레이스와 원클릭 연결 | 인덱싱 건수당 과금이 크므로 <strong>Exclusion Filter로 `/actuator/health`·반복 `INFO` 로그 인덱싱 제외(아카이브만 S3 전송)</strong>가 필수 절감 팁 |
| <strong>AWS CloudWatch Logs + S3/Athena</strong> | ECS/EKS/Lambda와 즉시 통합, 장기 감사 로그는 S3 보관 후 감사·조사 시 Athena로 SQL 조회 | CloudWatch Logs 수집/스캔 단가가 의외로 높으므로 보존 기간(Retention)을 14~30일로 제한하고 장기는 S3로 넘김 |

---

## 7. FAQ (면접 대비)

### Q1. 왜 컨테이너 앱은 파일 대신 `stdout` JSON으로 로그를 찍는가?

컨테이너는 언제든 새로 만들고 지우므로 로컬 디스크에 쌓인 파일은 유실 위험과 디스크 풀 장애를 부른다. `stdout`으로 구조화 JSON을 내보내고 노드 데몬(Grafana Alloy, Fluent Bit, Datadog Agent)이 수집하면 앱과 로그 인프라의 책임을 깔끔히 분리한다.

### Q2. Loki에서 `traceId`를 라벨로 쓰면 안 되는 이유는?

Loki는 고유 라벨 조합마다 별도 스트림 인덱스를 만든다. 요청마다 달라지는 `traceId`를 라벨로 넣으면 카디널리티가 무한대로 폭발해 Loki가 마비한다. 대신 `Structured Metadata`나 JSON 본문 필터로 조회한다.

### Q3. Datadog Logs나 CloudWatch 비용이 급증할 때 가장 먼저 할 일은?

1. `/actuator/health`·정적 리소스·불필요한 프레임워크 `INFO`/`DEBUG` 로그를 수집/인덱싱 필터에서 제외한다.
2. 실시간 검색 보관 기간(Hot Retention)을 7~15일로 줄이고, 1년 이상 법적·감사 보관은 **S3 + Athena**로 이관한다.

---

## 정리

### Quick Checklist

- [ ] Spring Boot 4 내장 Structured Logging(`logging.structured.format.console: ecs`)으로 JSON 로그를 출력하는가?
- [ ] `X-Request-ID` 정규식 검증으로 Log Injection을 막고 `finally { MDC.clear() }`를 지키는가?
- [ ] EOL된 Promtail 대신 **Grafana Alloy**를 쓰고, `traceId`를 Loki 라벨이 아닌 `structured_metadata`에 넣는가?
- [ ] AOP·예외 로그에 비밀번호·토큰·카드번호 같은 PII를 남기지 않는가?
- [ ] 실시간 검색 로그와 장기 감사 보관(S3 + Athena)을 분리해 로그 비용 폭증을 통제하는가?

---

다음 편에서는 1~7편에서 설계한 동시성·캐시·Kafka·Resilience·DB를 H2/Mock이 아닌 **실물 인프라로 검증하는 Testcontainers · WireMock 장애 주입 · ArchUnit · k6 실무 테스트 전략**을 다룬다.

👉 [다음: 8편 - 실무 검증 전략 (Testcontainers · 장애 주입 · ArchUnit)](/blog/springboot-practical-guide-8)
