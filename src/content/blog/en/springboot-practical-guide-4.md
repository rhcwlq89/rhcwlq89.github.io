---
title: "Spring Boot Practical Guide Part 4: Resilience Patterns and Fault Isolation"
description: "Production resilience on Spring Boot 4 covering accurate Resilience4j aspect ordering, Spring Framework 7 native @Retryable & @ConcurrencyLimit, fallback exception traps, and AWS WAF/Envoy/Datadog boundaries"
pubDate: "2026-01-25T13:00:00+09:00"
updatedDate: "2026-12-17T03:30:00+09:00"
lang: en
tags: ["Spring Boot", "Resilience4j", "Circuit Breaker", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide4.png"
---

## Introduction

Network hiccups, slow payment gateways, and transient database outages are guaranteed in distributed systems. The difference between a minor blip and a site-wide outage is <strong>fault isolation and fast failure</strong>.

This guide covers <strong>Resilience4j</strong> alongside <strong>Spring Framework 7 / Spring Boot 4 native resilience (`@Retryable`, `@ConcurrencyLimit`)</strong>, highlighting the real production traps—default aspect ordering, fallback exception swallowing, and retry storms—plus where <strong>AWS WAF, API Gateway, Envoy, and Datadog</strong> fit.

See the [previous post](/en/blog/springboot-practical-guide-3) for Event-Driven Architecture and Transactional Outbox.

- Part 1 — [Concurrency Control and Inventory Management](/en/blog/springboot-practical-guide-1)
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- <strong>Part 4 — Resilience Patterns and Fault Isolation (this post)</strong>
- Part 5 — [Database Optimization and Query Strategies](/en/blog/springboot-practical-guide-5)
- Part 6 — [Observability (Metrics, Traces, Health)](/en/blog/springboot-practical-guide-6)
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- Part 8 — [Production Verification (Testcontainers, Chaos, Load Testing)](/en/blog/springboot-practical-guide-8)
- Part 9 — [Virtual Threads and Spring Boot 4 Concurrency](/en/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Circuit breakers require tight HTTP timeouts</strong> — set `minimum-number-of-calls` and exclude domain exceptions so normal validation errors never trip the breaker.
- <strong>Resilience4j puts Retry outside CircuitBreaker by default</strong> — add `CallNotPermittedException` to Retry's ignore list or customize aspect order explicitly.
- <strong>Use Semaphore Bulkhead with Virtual Threads</strong> — bound downstream concurrency with `SemaphoreBulkhead` or `@ConcurrencyLimit` rather than separate platform thread pools.
- <strong>Never swallow domain exceptions in `Throwable` fallbacks</strong> — narrow fallback parameters to `CallNotPermittedException` or rethrow `BusinessException`.
- <strong>Split edge and application boundaries cleanly</strong> — enforce global quotas in AWS WAF or API Gateway and never stack retries in both a service mesh and application code.

---

## 1. Why Resilience Patterns Matter

When a downstream dependency slows from 50ms to 5s, worker threads and connection pools fill with waiting requests, cascading into unrelated endpoints. Resilience patterns enforce four properties: **fault isolation**, **fast fail**, **graceful degradation**, and **automatic recovery**.

---

## 2. Circuit Breaker Pattern

### 2.1 Three-State Machine

```mermaid
flowchart LR
    CLOSED["CLOSED<br/>(Normal traffic)"]
    OPEN["OPEN<br/>(Fail fast · Fallback)"]
    HALF["HALF_OPEN<br/>(Limited probe calls)"]

    CLOSED -->|failure or slow rate >= threshold| OPEN
    OPEN -->|wait-duration elapsed| HALF
    HALF -->|probes healthy| CLOSED
    HALF -->|probes failing| OPEN
```

### 2.2 Configuration (`minimum-number-of-calls` Matters)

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

Always pair Circuit Breakers with tight `RestClient` connect/read timeouts (e.g., 1s / 3s); without timeouts, hung sockets never complete and never trip the breaker.

### 2.3 Usage with Narrowed Fallback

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

---

## 3. Rate Limiter

| Algorithm | Burst Behavior | Accuracy | Notes |
|-----------|----------------|----------|-------|
| **Fixed Window** | Up to 2x at boundary | Low | Simple, boundary spike risk |
| **Sliding Window** | Prevents boundary spikes | High | Redis Lua / Sorted Set |
| **Token Bucket** | Controlled short bursts | Medium | Resilience4j default |
| **Leaky Bucket** | Constant drain rate | High | Smooths traffic, adds queue delay |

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

> **Two Production Traps**
>
> 1. **Never register unbounded dynamic user keys in `RateLimiterRegistry`**: Entries are never evicted and eventually cause JVM OOM. Use **Redis / Valkey Bucket4j** or an edge gateway for per-user / per-IP quotas.
> 2. **In-memory limits are per pod**: Across 5 pods, `limit-for-period: 10` allows 50 RPS globally. Delegate global quotas to **AWS WAF / API Gateway** or Redis.

---

## 4. Bulkhead Pattern and Virtual Threads

Bulkheads cap concurrent calls to an external dependency so one slow downstream cannot exhaust every resource in the service.

```yaml
resilience4j:
  bulkhead:
    instances:
      paymentGateway:
        max-concurrent-calls: 20
        max-wait-duration: 0s
```

| Bulkhead Type | Mechanism | Virtual Threads (Java 21/25) Guidance |
|---------------|-----------|---------------------------------------|
| **Semaphore Bulkhead** (default) | Limits in-flight concurrency on the calling thread | ✅ **Recommended** — bounds downstream concurrency without separate thread pools |
| **ThreadPool Bulkhead** | Offloads calls to a fixed platform thread pool | ⚠️ **Avoid** — defeats lightweight Virtual Threads and adds thread-pool overhead |

---

## 5. Retry Pattern and Spring Framework 7 Native Resilience

### 5.1 Exponential Backoff + Jitter

Fixed retry delays synchronize callers into a **retry storm** right as a downstream tries to recover. Enable exponential backoff and randomized jitter, and retry **only idempotent operations**:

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

### 5.2 Spring Framework 7 / Spring Boot 4 Native Resilience

Spring Framework 7 ships built-in **`@EnableResilientMethods`**, **`@Retryable`**, and **`@ConcurrencyLimit`** directly in Spring Core—no external library needed for simple retries and concurrency caps:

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

| Criterion | Spring Framework 7 Native | Resilience4j |
|-----------|---------------------------|--------------|
| Features | `@Retryable` (backoff + jitter), `@ConcurrencyLimit` | Circuit Breaker, RateLimiter, Bulkhead, TimeLimiter, Retry |
| Extra dependency | None (Spring Core) | `resilience4j-spring-boot` |
| Best fit | Straightforward retries and concurrency caps | Circuit Breaker state machine, slow-call thresholds, Actuator state endpoints |

---

## 6. Pattern Composition and Accurate Aspect Order

The official default Resilience4j Spring Boot aspect order (outermost to innermost) is:

```mermaid
flowchart LR
    R["1. Retry (outermost)"] --> CB["2. CircuitBreaker"] --> RL["3. RateLimiter"] --> TL["4. TimeLimiter"] --> BH["5. Bulkhead"] --> Target["Target Method"]
```

- Because **Retry wraps CircuitBreaker by default**, each retry attempt records a call inside the CircuitBreaker. Always add `CallNotPermittedException` to Retry's `ignore-exceptions` so an open circuit fails immediately without wasted retries.
- If you prefer **CircuitBreaker outside Retry** (fail fast before retrying, and count an entire exhausted retry sequence as one CB failure), override the aspect order explicitly (lower number = outermost):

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

## 7. Fallback Strategies and Exception Traps

Even when `BusinessException` is listed under `ignore-exceptions`, a fallback method accepting `ex: Throwable` will still intercept it and turn a normal 400/409 business error into a 503. Either narrow the parameter to `CallNotPermittedException` or rethrow business exceptions explicitly:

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

---

## 8. Monitoring and Cloud / Infrastructure Boundaries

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

| Layer | App Level (Spring / Resilience4j) | Cloud / Infrastructure Managed | Practical Boundary |
|-------|------|------|------|
| **Global Rate Limiting / DDoS** | In-memory filter (single pod only) | **AWS WAF**, **Amazon API Gateway**, **Cloudflare** | Block abusive IPs and enforce global RPS at the edge before traffic burns app CPU. |
| **Service-to-Service Retry & CB** | Resilience4j / Spring 7 `@Retryable` | **Envoy / Istio Service Mesh** | Keep business-aware fallbacks in the app, and **never stack retries in both mesh and app** (`3 × 3 = 9x` amplification). |
| **Alerting & Dashboards** | Prometheus + Grafana | **Datadog APM & Monitors** | Alert immediately on `resilience4j_circuitbreaker_state == open`, HTTP 429 spikes, and bulkhead rejections. |

---

## 9. FAQ (Interview Prep)

### Q1. Why use a Circuit Breaker?

Continuing to send requests to an unhealthy dependency piles up waiting threads and cascades failures upstream. Tripping to `OPEN` enforces fast failure and gives the struggling service breathing room to recover.

### Q2. Rate Limiter vs. Bulkhead?

A **Rate Limiter** caps requests per time unit (e.g., 100 RPS), whereas a **Bulkhead** caps in-flight concurrent executions (e.g., 20 concurrent calls) to isolate shared resources.

### Q3. What are the 4 rules of safe retries?

Idempotency (Part 1), transient-error filtering only, exponential backoff with jitter, and never stacking retries across both Envoy/mesh and application code.

---

## Summary

### Quick Checklist

- [ ] Are `RestClient` connect/read timeouts set tightly on every external call?
- [ ] Does every Circuit Breaker define `minimum-number-of-calls` and exclude `BusinessException`?
- [ ] Have you verified or customized Resilience4j's default aspect order (`Retry → CB → RateLimiter → TimeLimiter → Bulkhead`)?
- [ ] Do retries use exponential backoff + jitter, exclude `CallNotPermittedException`, and run only on idempotent calls?
- [ ] Does every fallback avoid swallowing `BusinessException`?
- [ ] Is global rate limiting delegated to AWS WAF / API Gateway or Redis, with Datadog/Grafana alerts on `OPEN` circuits?

---

Next, Part 5 covers **Database Optimization (Indexes, Cursor Pagination, Read Replicas, QueryDSL 7 & jOOQ)**.

[Next: Part 5 - Database Optimization](/en/blog/springboot-practical-guide-5)
