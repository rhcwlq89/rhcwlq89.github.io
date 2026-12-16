---
title: "Spring Boot Practical Guide Part 8: Production Verification (Testcontainers, Fault Injection, ArchUnit & k6)"
description: "Moving beyond H2 and mocks with Spring Boot 4 @ServiceConnection Testcontainers (MySQL 8.4, Valkey, Kafka 4.0), WireMock fault injection, ArchUnit guardrails, k6 SLO gates, and Testcontainers Cloud/Datadog CI/AWS FIS"
pubDate: "2026-01-25T17:00:00+09:00"
updatedDate: "2026-12-17T03:50:00+09:00"
lang: en
tags: ["Spring Boot", "Testcontainers", "Testing", "WireMock", "ArchUnit", "k6", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide8.png"
---

## Introduction

Parts 1 through 7 covered concurrency control, caching, Kafka Outbox, Resilience4j, database optimization, and observability. Yet unit tests built only on H2 and mocks leave massive blind spots: InnoDB `FOR UPDATE SKIP LOCKED` behavior, Redis Lua scripts, Kafka serialization, HTTP socket timeouts, and accidental module boundary leaks.

This guide builds a four-layer verification suite for <strong>Spring Boot 4</strong> using <strong>Testcontainers (`@ServiceConnection`), WireMock fault injection, ArchUnit, and k6 SLO gates</strong>. See the [previous post](/en/blog/springboot-practical-guide-7) for structured logging pipelines.

- Part 1 — [Concurrency Control and Inventory Management](/en/blog/springboot-practical-guide-1)
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- Part 4 — [Resilience Patterns and Fault Isolation](/en/blog/springboot-practical-guide-4)
- Part 5 — [Database Optimization and Query Strategies](/en/blog/springboot-practical-guide-5)
- Part 6 — [Observability (Metrics, Traces, Health)](/en/blog/springboot-practical-guide-6)
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- <strong>Part 8 — Production Verification (Testcontainers, Chaos, Load Testing) (this post)</strong>
- Part 9 — [Virtual Threads and Spring Boot 4 Concurrency](/en/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Keep pure domain logic in unit tests and test real boundaries with Testcontainers</strong> — MySQL 8.4 locking, Valkey Lua scripts, and Kafka serialization bugs only surface against real containers.
- <strong>Use singleton `@TestConfiguration` containers with `@ServiceConnection`</strong> — boot each container once per suite while letting Spring Boot 4 wire connection properties automatically.
- <strong>Replace `Thread.sleep` with `Awaitility` in async Outbox tests</strong> — poll until assertions pass to eliminate flaky CI failures.
- <strong>Automate fault injection and architectural boundaries</strong> — verify Resilience4j over real sockets with WireMock and guard module dependencies with ArchUnit.
- <strong>Enforce latency and error budgets in CI with k6 `thresholds`</strong> — catch performance regressions before release and scale out with Testcontainers Cloud or AWS FIS when needed.

---

## 1. Why H2 and Mocks Alone Miss Production Failures

| Risk Area | H2 / Mock Blind Spot | Caught By |
|-----------|----------------------|-----------|
| **MySQL 8.4 Locking & SQL** | `SKIP LOCKED`, InnoDB locks, and index behavior differ from H2 | Testcontainers MySQL 8.4 |
| **Redis / Valkey Lua** | Mocking `RedisTemplate` never executes Lua scripts | Testcontainers Valkey |
| **Kafka 4.0 + Outbox** | Mocking `KafkaTemplate` hides double JSON encoding and DLT routing | Testcontainers Kafka 4.0 KRaft |
| **Resilience4j** | Throwing exceptions skips real socket latency (`slow-call-duration`) | WireMock delays & connection resets |

Keep pure domain logic in fast unit tests, and cover real infrastructure boundaries with a focused suite of Testcontainers and WireMock integration tests.

---

## 2. Testcontainers + Spring Boot 4 `@ServiceConnection`

```kotlin
dependencies {
    testImplementation("org.springframework.boot:spring-boot-testcontainers")
    testImplementation("org.testcontainers:testcontainers-junit-jupiter")
    testImplementation("org.testcontainers:testcontainers-mysql")
    testImplementation("org.testcontainers:testcontainers-kafka")
    testImplementation("org.wiremock.integrations:wiremock-spring-boot:3.9.0")
    testImplementation("com.tngtech.archunit:archunit-junit5:1.4.0")
    testImplementation("org.awaitility:awaitility-kotlin")
}
```

Use a singleton `@TestConfiguration` with `@ServiceConnection` so Spring Boot 4 auto-wires JDBC, Redis/Valkey, and Kafka connection details while starting each container only once per test run:

```kotlin
@TestConfiguration(proxyBeanMethods = false)
class TestcontainersConfiguration {

    @Bean
    @ServiceConnection
    fun mysqlContainer(): MySQLContainer<*> =
        MySQLContainer("mysql:8.4")
            .withDatabaseName("marketplace")
            .withUsername("test")
            .withPassword("test")
            .withReuse(true)

    @Bean
    @ServiceConnection(name = "redis")
    fun valkeyContainer(): GenericContainer<*> =
        GenericContainer("valkey/valkey:8.0-alpine")
            .withExposedPorts(6379)
            .withReuse(true)

    @Bean
    @ServiceConnection
    fun kafkaContainer(): KafkaContainer =
        KafkaContainer("apache/kafka:4.0.0")
            .withReuse(true)
}
```

---

## 3. Real Concurrency & Kafka Outbox Integration Tests

Verify atomic stock deduction against real MySQL 8.4 InnoDB row locks with `CountDownLatch`:

```kotlin
class OrderConcurrencyIntegrationTest(
    private val orderService: OrderService,
    private val productRepository: ProductJpaRepository
) : IntegrationTestBase() {

    @Test
    fun `30 concurrent orders against stock 10 allow exactly 10 successes`() {
        val productId = seedProduct(stockQuantity = 10)
        val threadCount = 30
        val executor = Executors.newFixedThreadPool(threadCount)
        val readyLatch = CountDownLatch(threadCount)
        val startLatch = CountDownLatch(1)
        val doneLatch = CountDownLatch(threadCount)
        val successCount = AtomicInteger(0)
        val failCount = AtomicInteger(0)

        repeat(threadCount) { idx ->
            executor.submit {
                readyLatch.countDown()
                startLatch.await()
                try {
                    orderService.createOrder(buyerId = (idx + 1).toLong(), req = singleItemRequest(productId, 1))
                    successCount.incrementAndGet()
                } catch (ex: BusinessException) {
                    failCount.incrementAndGet()
                } finally {
                    doneLatch.countDown()
                }
            }
        }

        readyLatch.await()
        startLatch.countDown()
        doneLatch.await(15, TimeUnit.SECONDS)
        executor.shutdown()

        val updated = productRepository.findById(productId).orElseThrow()
        assertThat(successCount.get()).isEqualTo(10)
        assertThat(failCount.get()).isEqualTo(20)
        assertThat(updated.stockQuantity).isEqualTo(0)
    }
}
```

For async Outbox, Kafka, and Idempotent Consumer assertions, replace flaky `Thread.sleep` calls with <strong>Awaitility</strong>:

```kotlin
await()
    .atMost(Duration.ofSeconds(10))
    .pollInterval(Duration.ofMillis(200))
    .untilAsserted {
        val event = outboxRepository.findTopByAggregateIdOrderByIdDesc(orderId.toString())
        assertThat(event?.status).isEqualTo(OutboxStatus.PROCESSED)
        assertThat(processedEventRepository.existsById(event!!.eventId)).isTrue()
    }
```

---

## 4. WireMock Fault-Injection Testing

Verify Part 4's timeouts, retries, Circuit Breaker `OPEN` transitions, and fallbacks over real HTTP sockets using WireMock:

```kotlin
@SpringBootTest
@EnableWireMock(ConfigureWireMock(name = "pg-service", baseUrlProperties = ["clients.pg.base-url"]))
class PaymentResilienceTest(
    private val paymentClientService: PaymentClientService,
    private val circuitBreakerRegistry: CircuitBreakerRegistry
) {

    @Test
    fun `circuit breaker opens after repeated 503 responses from PG`() {
        stubFor(
            post("/v1/payments/charge")
                .willReturn(aResponse().withStatus(503).withFixedDelay(100))
        )

        repeat(5) {
            assertThrows<Exception> {
                paymentClientService.charge(orderId = it.toLong(), amount = BigDecimal("10000"))
            }
        }

        val breaker = circuitBreakerRegistry.circuitBreaker("paymentGateway")
        assertThat(breaker.state).isEqualTo(CircuitBreaker.State.OPEN)
    }
}
```

---

## 5. Automating Architecture Boundaries with ArchUnit

Enforce module and layer rules automatically in CI so conventions never silently erode:

```kotlin
class ArchitectureRuleTest {

    private val importedClasses = ClassFileImporter()
        .withImportOption(ImportOption.DoNotIncludeTests())
        .importPackages("com.example.marketplace")

    @Test
    fun `controllers must not depend directly on repositories`() {
        noClasses()
            .that().haveSimpleNameEndingWith("Controller")
            .should().dependOnClassesThat().haveSimpleNameEndingWith("Repository")
            .check(importedClasses)
    }

    @Test
    fun `domain entities must not depend on api controllers or web layer`() {
        noClasses()
            .that().resideInAPackage("..domain..")
            .should().dependOnClassesThat().resideInAnyPackage("..web..", "..controller..")
            .check(importedClasses)
    }
}
```

---

## 6. k6 SLO Regression Gates in CI

Turn k6 load tests into executable SLO gates with `thresholds`:

```javascript
import http from 'k6/http';
import { check } from 'k6';

export const options = {
    stages: [
        { duration: '15s', target: 30 },
        { duration: '30s', target: 30 },
        { duration: '10s', target: 0 },
    ],
    thresholds: {
        http_req_duration: ['p(95)<500', 'p(99)<1000'],
        http_req_failed: ['rate<0.01'],
    },
};

export default function () {
    const res = http.get('http://localhost:8080/api/v1/products?limit=20');
    check(res, { 'status is 200': (r) => r.status === 200 });
}
```

---

## 7. In Production: Local Docker CI vs. Cloud Verification Platforms

| Area | Open Source / Standard CI | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **Container Integration Tests** | GitHub Actions Docker runner | **Testcontainers Cloud** | Offloads heavy MySQL + Valkey + Kafka containers off developer laptops and locked-down CI runners without Docker-in-Docker. |
| **Flaky & Slow Test Tracking** | Gradle HTML test reports | **Datadog CI Visibility**, **Develocity** | Tracks test duration regressions and automatically flags flaky integration tests across branches. |
| **Chaos Engineering in Staging/Prod** | Local WireMock | **AWS Fault Injection Service (FIS)** | Safely injects CPU stress, AZ latency, or RDS failovers into real ECS/EKS environments to prove Resilience4j and alerts actually trigger. |

---

## 8. FAQ (Interview Prep)

### Q1. How do you keep Testcontainers fast in CI?

Share singleton containers via `@TestConfiguration`, avoid breaking Spring's test context cache with ad-hoc `@MockitoBean` declarations, and separate fast `test` from `integrationTest` Gradle tasks.

---

## Summary

### Quick Checklist

- [ ] Are MySQL 8.4, Valkey, and Kafka 4.0 verified via `@ServiceConnection` singleton containers?
- [ ] Is inventory concurrency tested under `CountDownLatch` against real MySQL InnoDB?
- [ ] Do async Outbox/Kafka tests assert with `Awaitility` rather than `Thread.sleep`?
- [ ] Does WireMock verify Circuit Breaker `OPEN` states and fallbacks over real HTTP faults?
- [ ] Does ArchUnit enforce layer and module boundaries in CI?
- [ ] Do k6 `thresholds` enforce p95 latency and error-rate SLOs?

---

Finally, Part 9 wraps up the series with **Java 21 / 25 Virtual Threads, JEP 491, HikariCP Pool Sizing, `ScopedValue`, and Spring MVC + Virtual Threads vs. WebFlux**.

[Next: Part 9 - Virtual Threads & Spring Boot 4 Runtime Tuning](/en/blog/springboot-practical-guide-9)
