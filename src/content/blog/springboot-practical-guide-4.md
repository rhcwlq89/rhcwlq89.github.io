---
title: "스프링부트 실무 가이드 4편: Resilience 패턴과 장애 격리"
description: "Resilience4j 정확한 실행 순서, Spring Framework 7 네이티브 @Retryable·@ConcurrencyLimit, Fallback 예외 함정, AWS WAF·Envoy·Datadog 경계까지 정리하는 장애 대응 가이드"
pubDate: 2026-01-25T13:00:00+09:00
tags: ["Spring Boot", "Resilience4j", "Circuit Breaker", "Backend", "실무가이드"]
heroImage: "../../assets/SpringBootPracticalGuide4.png"
---

## 시리즈 네비게이션

| 이전 | 현재 | 다음 |
|:---:|:---:|:---:|
| [3편: 이벤트 드리븐](/blog/springboot-practical-guide-3) | **4편: Resilience 패턴** | [5편: DB 최적화](/blog/springboot-practical-guide-5) |

---

## 서론

분산 시스템에서 네트워크 지연, 외부 PG 타임아웃, 일시적 DB 장애는 피할 수 없다. 중요한 점은 한 구간이 느려졌을 때 **장애가 서비스 전체로 번지지 않도록 격리하고 빠르게 실패(Fast Fail)**하는 설계다.

이번 편에서는 **Resilience4j**와 **Spring Framework 7 / Spring Boot 4 네이티브 Resilience(`@Retryable`, `@ConcurrencyLimit`)**를 중심으로, 실무에서 가장 자주 틀리는 **애노테이션 실행 순서·Fallback 예외 삼킴·Retry Storm** 함정과 **AWS WAF · API Gateway · Envoy · Datadog**의 역할 분담까지 정리한다.

**4편에서 다루는 내용:**
- Circuit Breaker 상태 머신과 `minimum-number-of-calls` · `ignore-exceptions` 함정
- Rate Limiter 알고리즘 비교와 다중 Pod / OOM 주의점
- Bulkhead(Semaphore vs ThreadPool)와 Virtual Threads 환경 선택 기준
- Retry의 Exponential Backoff + Jitter 및 Spring Framework 7 네이티브 `@Retryable`
- Resilience4j 공식 기본 실행 순서와 커스텀 Aspect Order 조정
- Fallback에서 비즈니스 예외를 삼키지 않는 패턴과 AWS · Envoy · Datadog 실무 경계

### 목차

- [1. 왜 Resilience 패턴이 필요한가?](#1-왜-resilience-패턴이-필요한가)
- [2. Circuit Breaker 패턴](#2-circuit-breaker-패턴)
- [3. Rate Limiter (처리율 제한)](#3-rate-limiter-처리율-제한)
- [4. Bulkhead 패턴 (격벽)과 Virtual Threads](#4-bulkhead-패턴-격벽과-virtual-threads)
- [5. Retry 패턴과 Spring Framework 7 네이티브 Resilience](#5-retry-패턴과-spring-framework-7-네이티브-resilience)
- [6. 패턴 조합과 정확한 실행 순서 (Aspect Order)](#6-패턴-조합과-정확한-실행-순서-aspect-order)
- [7. Fallback 전략과 예외 함정](#7-fallback-전략과-예외-함정)
- [8. 모니터링과 실무 클라우드·인프라 경계](#8-모니터링과-실무-클라우드인프라-경계)
- [9. FAQ (면접 대비)](#9-faq-면접-대비)
- [정리](#정리)

---

## 1. 왜 Resilience 패턴이 필요한가?

### 1.1 장애 전파 (Cascading Failure)

```
1. 외부 SMTP/PG API가 응답을 5초 이상 지연

2. OrderService 워커 스레드(또는 DB 커넥션)가 전부 응답 대기 상태로 고갈
   ┌─────────────────────────────────────────┐
   │ [대기] [대기] [대기] [대기] [대기] ...    │
   └─────────────────────────────────────────┘

3. 무관한 상품 조회·장바구니 요청까지 타임아웃 → 전체 서비스 마비
```

### 1.2 Resilience의 4가지 목표

| 목표 | 설명 |
|------|------|
| **장애 격리** | 외부 API나 하위 서비스 장애가 핵심 기능으로 번지지 않게 차단 |
| **빠른 실패 (Fast Fail)** | 30초 타임아웃 대기보다 즉시 503 응답이 사용자·서버 모두에게 안전 |
| **우아한 저하 (Graceful Degradation)** | 추천·리뷰가 죽어도 상품 조회·주문은 계속 동작 |
| **자동 복구** | 장애 대상이 회복하면 `HALF-OPEN` 검증을 거쳐 자동으로 정상 복귀 |

---

## 2. Circuit Breaker 패턴

### 2.1 3가지 상태 전이

```
                  실패율 < 임계값
              ┌───────────────────┐
              │                   ▼
              │              ┌─────────┐
              └──────────────┤ CLOSED  │ (정상 호출)
                             └────┬────┘
                                  │ 실패율/느린호출율 >= 임계값
                                  ▼
                             ┌─────────┐
                             │  OPEN   │ (즉시 CallNotPermittedException)
                             └────┬────┘
                                  │ wait-duration 경과
                                  ▼
                             ┌─────────┐
                             │HALF-OPEN│ (일부 요청만 시험 통과)
                             └────┬────┘
                          ┌───────┴───────┐
                       성공률 충분      실패 지속
                          ▼               ▼
                       CLOSED           OPEN
```

### 2.2 `application.yml` 설정 (`minimum-number-of-calls` 주의)

```yaml
resilience4j:
  circuitbreaker:
    instances:
      paymentGateway:
        sliding-window-type: COUNT_BASED
        sliding-window-size: 10
        minimum-number-of-calls: 5
        failure-rate-threshold: 50
        wait-duration-in-open-state: 10s
        permitted-number-of-calls-in-half-open-state: 3
        slow-call-duration-threshold: 2s
        slow-call-rate-threshold: 50
        ignore-exceptions:
          - com.example.marketplace.common.BusinessException
```

| 설정 | 의미 |
|------|------|
| `sliding-window-size: 10` | 최근 10건의 호출 결과를 집계 |
| `minimum-number-of-calls: 5` | 최소 5건 이상 쌓여야 실패율 평가를 시작 (생략 시 기본값이 커서 조기 차단 실패) |
| `failure-rate-threshold: 50` | 실패율 50% 이상이면 `OPEN` 전환 |
| `slow-call-duration-threshold: 2s` | 2초를 넘긴 느린 호출도 장애 징후로 집계 |
| `ignore-exceptions` | 재고 부족·입력 검증 실패 같은 정상 `BusinessException`은 실패율에서 제외 |

### 2.3 코드 적용

```kotlin
@Service
class PaymentClientService(
    private val restClient: RestClient
) {
    private val log = LoggerFactory.getLogger(javaClass)

    @CircuitBreaker(name = "paymentGateway", fallbackMethod = "chargeFallback")
    fun charge(orderId: Long, amount: BigDecimal): PaymentReceipt =
        restClient.post()
            .uri("/v1/payments/charge")
            .body(ChargeRequest(orderId, amount))
            .retrieve()
            .body(PaymentReceipt::class.java)!!

    private fun chargeFallback(
        orderId: Long,
        amount: BigDecimal,
        ex: CallNotPermittedException
    ): PaymentReceipt {
        log.warn("Payment circuit breaker OPEN [orderId={}]: {}", orderId, ex.message)
        throw BusinessException(ErrorCode.SERVICE_UNAVAILABLE)
    }
}
```

> **주의 — 타임아웃 계층 설계**: Circuit Breaker가 동작하려면 하위 HTTP 클라이언트(`RestClient`)의 Connect/Read Timeout이 반드시 짧게(예: 1s / 3s) 설정되어 있어야 한다. 타임아웃이 무한이면 호출 자체가 끝나지 않아 실패로 집계하지 못한다.

---

## 3. Rate Limiter (처리율 제한)

### 3.1 주요 알고리즘 비교

| 알고리즘 | 버스트 처리 | 정확도 | 특징 |
|----------|------------|--------|------|
| **고정 윈도우 (Fixed Window)** | 경계에서 최대 2배 허용 | 낮음 | 구현 단순, 경계 스파이크 취약 |
| **슬라이딩 윈도우 (Sliding Window)** | 경계 스파이크 억제 | 높음 | Redis Lua / Sorted Set으로 정교 구현 |
| **토큰 버킷 (Token Bucket)** | 짧은 버스트 허용 | 중간 | 평균 처리율 유지, Resilience4j 기본 채택 |
| **리키 버킷 (Leaky Bucket)** | 버스트 불허(일정 배출) | 높음 | 백엔드 보호에 유리하나 대기 지연 발생 |

### 3.2 Resilience4j `RateLimiter` 설정과 다중 Pod · 메모리 한계

```yaml
resilience4j:
  ratelimiter:
    instances:
      default:
        limit-for-period: 100
        limit-refresh-period: 1s
        timeout-duration: 0s
      orderCreation:
        limit-for-period: 10
        limit-refresh-period: 1s
        timeout-duration: 0s
```

```kotlin
@Component
class RateLimitingFilter(
    private val rateLimiterRegistry: RateLimiterRegistry
) : OncePerRequestFilter() {

    override fun doFilterInternal(
        request: HttpServletRequest,
        response: HttpServletResponse,
        filterChain: FilterChain
    ) {
        val name = if (request.requestURI.startsWith("/api/v1/orders") && request.method == "POST") {
            "orderCreation"
        } else {
            "default"
        }

        if (rateLimiterRegistry.rateLimiter(name).acquirePermission()) {
            filterChain.doFilter(request, response)
            return
        }

        response.status = HttpStatus.TOO_MANY_REQUESTS.value()
        response.contentType = MediaType.APPLICATION_JSON_VALUE
        response.setHeader("Retry-After", "1")
        response.writer.write("""{"success":false,"code":"RATE_LIMITED","message":"Too many requests."}""")
    }
}
```

> **실무 주의 2가지**
>
> 1. **동적 사용자 키를 `RateLimiterRegistry`에 무한 등록하면 OOM이 난다**: `rateLimiterRegistry.rateLimiter("user-$userId")`는 자동 퇴거가 없다. 사용자/IP별 제한이 필요하면 **Redis/Valkey 기반 Bucket4j**나 앞단 게이트웨이를 쓴다.
> 2. **다중 Pod 합산 제한은 인메모리로 불가능하다**: Pod가 5대면 `limit-for-period: 10`은 실제로 초당 50건을 허용한다. 전역 처리율 제한은 **AWS WAF / API Gateway** 또는 **Redis/Valkey 분산 Rate Limiter**에 맡긴다.

---

## 4. Bulkhead 패턴 (격벽)과 Virtual Threads

배의 격실처럼 특정 외부 API나 무거운 작업에 동시 실행 상한을 걸어, 한 기능의 지연이 서비스 전체 리소스를 잠식하지 못하게 막는다.

```yaml
resilience4j:
  bulkhead:
    instances:
      paymentGateway:
        max-concurrent-calls: 20
        max-wait-duration: 0s
```

### Semaphore Bulkhead vs ThreadPool Bulkhead (Virtual Threads 시대의 선택)

| 방식 | 동작 | Virtual Threads(Java 21/25) 환경 권장 여부 |
|------|------|------------------------------------------|
| **Semaphore Bulkhead** (기본) | 호출 스레드에서 동시 실행 수(`Semaphore`)만 제한 | ✅ **권장** — 스레드 풀을 따로 만들지 않고 DB/외부 API 동시성만 정확히 제어 |
| **ThreadPool Bulkhead** | 별도 고정 플랫폼 스레드 풀로 작업 위임 | ⚠️ **비권장** — Virtual Threads의 경량 모델과 충돌하며 풀 관리 비용만 증가 |

---

## 5. Retry 패턴과 Spring Framework 7 네이티브 Resilience

### 5.1 Exponential Backoff + Jitter (Retry Storm 방지)

고정 간격(`500ms`)으로 재시도하면 장애 복구 직후 모든 클라이언트가 동시에 재요청을 쏟아내는 **Retry Storm**을 일으킨다. 반드시 **지수 백오프(Exponential Backoff) + 랜덤 지터(Jitter)**를 켜고, **멱등한 작업**에만 재시도를 건다.

```yaml
resilience4j:
  retry:
    instances:
      paymentGateway:
        max-attempts: 3
        wait-duration: 500ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2
        enable-randomized-wait: true
        randomized-wait-factor: 0.5
        retry-exceptions:
          - java.io.IOException
          - java.util.concurrent.TimeoutException
        ignore-exceptions:
          - com.example.marketplace.common.BusinessException
          - io.github.resilience4j.circuitbreaker.CallNotPermittedException
```

### 5.2 Spring Framework 7 / Spring Boot 4 네이티브 Resilience

Spring Framework 7(Spring Boot 4)부터는 `spring-retry`나 Resilience4j 없이도 코어 프레임워크가 **`@EnableResilientMethods`**, **`@Retryable`**, **`@ConcurrencyLimit`**를 기본 제공한다.

```kotlin
@Configuration
@EnableResilientMethods
class ResilienceCoreConfig
```

```kotlin
@Service
class ExternalCatalogClient(
    private val restClient: RestClient
) {
    @Retryable(
        includes = [IOException::class],
        maxRetries = 3,
        delay = 500,
        multiplier = 2.0,
        jitter = 100
    )
    @ConcurrencyLimit(20)
    fun fetchExternalCatalog(vendorId: String): CatalogResponse =
        restClient.get()
            .uri("/vendors/{id}/catalog", vendorId)
            .retrieve()
            .body(CatalogResponse::class.java)!!
}
```

| 기준 | Spring Framework 7 네이티브 | Resilience4j |
|------|----------------------------|--------------|
| 제공 기능 | `@Retryable`(백오프·지터), `@ConcurrencyLimit` | Circuit Breaker, RateLimiter, Bulkhead, TimeLimiter, Retry |
| 추가 의존성 | 없음 (Spring Core 내장) | `resilience4j-spring-boot` 필요 |
| 적합한 상황 | 단순 외부 호출 재시도·동시성 제한 | **Circuit Breaker 상태 관리·슬라이딩 윈도우·Actuator 상태 노출**이 필요할 때 |

---

## 6. 패턴 조합과 정확한 실행 순서 (Aspect Order)

실무에서 가장 많이 오해하는 부분이다. Resilience4j Spring Boot의 **공식 기본 실행 순서(바깥쪽 → 안쪽)**는 아래와 같다.

```
공식 기본 Aspect Order (Ordered.LOWEST_PRECEDENCE 기준):

Retry (가장 바깥쪽)
  └── CircuitBreaker
        └── RateLimiter
              └── TimeLimiter
                    └── Bulkhead (가장 안쪽)
                          └── 실제 비즈니스 메서드
```

즉 기본 설정에서는 **Retry가 CircuitBreaker를 감싼다.**

- 호출이 실패해 Retry가 3회 시도하면, 안쪽 CircuitBreaker는 **3건의 실패**를 모두 집계한다.
- 도중에 CircuitBreaker가 `OPEN`되면 `CallNotPermittedException`이 바깥 Retry로 던져지므로, 5.1절처럼 Retry의 `ignore-exceptions`에 `CallNotPermittedException`을 반드시 넣어야 불필요한 재시도를 막는다.

반대로 **"CircuitBreaker가 OPEN이면 Retry 진입 전에 즉시 차단하고, Retry 3회 모두 실패했을 때만 CB 실패 1건으로 집계"**하고 싶다면 `application.yml`에서 Aspect 우선순위(값이 작을수록 바깥쪽)를 명시적으로 조정한다.

```yaml
resilience4j:
  circuitbreaker:
    circuit-breaker-aspect-order: 1
  bulkhead:
    bulkhead-aspect-order: 2
  retry:
    retry-aspect-order: 3
```

---

## 7. Fallback 전략과 예외 함정

### 7.1 `ex: Throwable`로 비즈니스 예외까지 삼키는 함정

Resilience4j에서 `BusinessException`을 `ignore-exceptions`에 등록했더라도, `fallbackMethod` 파라미터가 최상위 `Throwable`을 받으면 **무시된 비즈니스 예외도 Fallback으로 흘러 들어가 503으로 둔갑하는 함정**이 있다.

```kotlin
private fun createOrderFallback(
    buyerId: Long,
    req: CreateOrderRequest,
    ex: Throwable
): OrderResponse {
    if (ex is BusinessException) {
        throw ex
    }
    log.error("Order fallback triggered [buyerId={}]: {}", buyerId, ex.message)
    throw BusinessException(ErrorCode.SERVICE_UNAVAILABLE)
}
```

더 깔끔한 방법은 2.3절처럼 Fallback 파라미터 타입을 **`ex: CallNotPermittedException`**으로 좁혀 차단기 OPEN 상황에서만 동작하게 제한하는 것이다.

### 7.2 기능 유형별 Fallback 선택 기준

| 기능 유형 | Fallback 전략 | 예시 |
|----------|--------------|------|
| **핵심 쓰기 기능** | 빠른 에러 반환 (`503`) | 결제·주문 실패 시 명확한 재시도 안내 |
| **조회 기능** | L1/L2 캐시(Stale) 반환 | 상품 상세 조회 실패 시 직전 캐시 응답 |
| **부가 기능** | 기본값·대체 목록 | 개인화 추천 실패 시 인기 상품 TOP 10 반환 |

---

## 8. 모니터링과 실무 클라우드·인프라 경계

### 8.1 Actuator & Micrometer 핵심 지표

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health, metrics, prometheus, circuitbreakers, ratelimiters
  health:
    circuitbreakers:
      enabled: true
```

```text
resilience4j_circuitbreaker_state{name="paymentGateway", state="open"} 1
resilience4j_circuitbreaker_failure_rate{name="paymentGateway"} 62.5
resilience4j_bulkhead_available_concurrent_calls{name="paymentGateway"} 4
resilience4j_retry_calls_total{name="paymentGateway", kind="failed_with_retry"} 12
```

### 8.2 실무에서는? 앱 레벨(Resilience4j) vs 클라우드·인프라 계층 경계

모든 방어를 Spring Boot 앱 코드 하나에 몰아넣지 않는다. 인프라와 앱의 책임을 명확히 나눠야 **이중 재시도 폭탄(`Envoy 3회 × 앱 Retry 3회 = 9배 증폭`)**을 막는다.

| 영역 | 앱 레벨 (Spring / Resilience4j) | 클라우드·인프라 레벨 대안 | 실무 역할 분담 |
|------|------|------|------|
| **전역 Rate Limiting / DDoS** | 인메모리 Filter (단일 Pod 한정) | **AWS WAF**, **Amazon API Gateway**, **Cloudflare** | IP·봇·전역 초당 제한은 엣지(AWS WAF / API Gateway)에서 차단해 앱 CPU 자체를 보호한다. |
| **서비스 간 Retry · CB** | Resilience4j / Spring 7 `@Retryable` | **Envoy / Istio Service Mesh** | 비즈니스 예외 구분과 세밀한 Fallback이 필요하면 앱 레벨에 두고, **인프라 Retry와 중복 활성화하지 않는다.** |
| **장애 전조 알람·대시보드** | Prometheus + Grafana | **Datadog APM & Monitors** | `circuitbreaker.state == open` 전환, 429 급증, Bulkhead 거부율 상승에 즉시 Slack/PagerDuty 알람을 건다. |

---

## 9. FAQ (면접 대비)

### Q1. Circuit Breaker를 쓰는 이유는?

장애 난 외부 API에 계속 요청을 보내면 타임아웃 대기가 쌓여 호출 측 서버까지 연쇄 다운한다. 실패율·느린 호출율이 임계치를 넘을 때 `OPEN`으로 빠르게 실패시켜 호출 측 리소스를 지키고 대상 서비스에 회복 시간을 준다.

### Q2. Rate Limiter와 Bulkhead의 차이는?

- **Rate Limiter**: **시간당 허용 요청 수** 제한 (예: 초당 100건) — 트래픽 과부하·남용 차단
- **Bulkhead**: **동시 실행 수** 제한 (예: 동시 20건) — 느린 외부 의존성이 전체 스레드/커넥션을 잠식하지 못하게 격리

### Q3. Retry 적용 시 반드시 지켜야 할 4가지는?

1. **멱등성 보장** (1편 Idempotency Key 필수)
2. **일시적 오류만 선별** (`IOException`, `503` 등 — `400`, `BusinessException` 제외)
3. **Exponential Backoff + Jitter** (Retry Storm 차단)
4. **인프라/앱 중복 재시도 금지** 및 `CallNotPermittedException` 제외

### Q4. Spring Boot 4에서 Resilience4j가 여전히 필요한가?

단순 재시도와 동시성 제한만 필요하면 Spring Framework 7 네이티브 `@Retryable`과 `@ConcurrencyLimit`로 충분하다. 반면 **Circuit Breaker 상태 머신(`CLOSED`/`OPEN`/`HALF-OPEN`), 슬라이딩 윈도우 기반 느린 호출 차단, Actuator 상태 모니터링**이 필요하면 Resilience4j가 여전히 표준이다.

---

## 정리

### 패턴별 핵심 요약

| 패턴 | 목적 | 실무 주의 포인트 |
|------|------|-----------------|
| **Circuit Breaker** | 장애 전파 차단·자동 복구 | `minimum-number-of-calls` 설정, `BusinessException` 제외, HTTP 타임아웃 선행 |
| **Rate Limiter** | 과도한 트래픽 차단 | 전역 제한은 AWS WAF/API Gateway·Redis에 위임, 동적 키 OOM 주의 |
| **Bulkhead** | 리소스 격리 | Virtual Threads에서는 `SemaphoreBulkhead` 또는 `@ConcurrencyLimit` 사용 |
| **Retry** | 일시적 네트워크 오류 복구 | 멱등성 + Exponential Backoff + Jitter + `CallNotPermittedException` 제외 |

### Quick Checklist

- [ ] 외부 HTTP 클라이언트(`RestClient`)의 Connect/Read Timeout을 짧게 지정했는가?
- [ ] Circuit Breaker에 `minimum-number-of-calls`와 `ignore-exceptions(BusinessException)`을 설정했는가?
- [ ] Resilience4j 기본 Aspect Order(`Retry → CB → RateLimiter → TimeLimiter → Bulkhead`)를 이해하고 의도에 맞게 조정했는가?
- [ ] Retry에 Exponential Backoff + Jitter를 켜고 멱등한 호출에만 적용했는가?
- [ ] Fallback 메서드가 `BusinessException`을 503으로 삼키지 않도록 타입을 제한하거나 재전파하는가?
- [ ] 전역 Rate Limiting은 AWS WAF/API Gateway·Redis로 분리하고, CB `OPEN` 상태에 Datadog/Grafana 알람을 걸었는가?

---

다음 편에서는 **데이터베이스 최적화 (인덱스, 커서 페이지네이션, Read Replica, QueryDSL 7 & jOOQ)**를 다룬다.

👉 [다음: 5편 - 데이터베이스 최적화](/blog/springboot-practical-guide-5)
