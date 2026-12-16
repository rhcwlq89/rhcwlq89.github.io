---
title: "스프링부트 실무 가이드 8편: 실무 검증 전략 (Testcontainers · 장애 주입 · ArchUnit · k6)"
description: "H2와 Mock의 한계를 넘어 Spring Boot 4 @ServiceConnection Testcontainers(MySQL 8.4·Valkey·Kafka 4.0), WireMock 장애 주입, ArchUnit 경계 검증, k6 SLO 테스트, Testcontainers Cloud·Datadog CI·AWS FIS까지 다루는 실무 검증 가이드"
pubDate: 2026-01-25T17:00:00+09:00
updatedDate: 2026-12-17T03:50:00+09:00
tags:
  - Spring Boot
  - Testcontainers
  - Testing
  - WireMock
  - ArchUnit
  - k6
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide8.png"
---

## 서론

1~7편에서 동시성 제어, 캐싱, Kafka Outbox, Resilience4j, 인덱스·커서 페이지네이션, 옵저버빌리티까지 설계했다. 그런데 이 패턴들이 <strong>실제 운영 환경에서도 그대로 동작한다는 확신</strong>은 어디서 오는가?

H2 인메모리 DB와 Mock 기반 단위 테스트만 통과한 코드는 운영 배포 직후 쉽게 무너진다. `FOR UPDATE SKIP LOCKED` 문법 오류, Redis Lua 스크립트 버그, Circuit Breaker 타임아웃 미발동, 모듈 순환 참조를 놓치기 때문이다.

이번 편에서는 <strong>Spring Boot 4 기준 실물 인프라·장애 주입·아키텍처·부하 테스트 4단계 검증 전략</strong>을 정리한다. [이전 글](/blog/springboot-practical-guide-7)에서 구조화 로깅과 파이프라인을 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- 3편 — [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- 5편 — [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5)
- 6편 — [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6)
- 7편 — [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7)
- <strong>8편 — 실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트) (이 글)</strong>
- 9편 — [Virtual Threads와 Spring Boot 4 동시성 실무](/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>도메인 규칙은 빠른 단위 테스트로, 인프라 경계는 Testcontainers로 검증한다</strong> — MySQL 8.4 잠금, Valkey Lua 스크립트, Kafka 직렬화는 실제 컨테이너 위에서만 정확히 잡는다.
- <strong>`@TestConfiguration` 싱글톤 컨테이너와 `@ServiceConnection`으로 통합 테스트를 빠르게 유지한다</strong> — 스위트 전체에서 컨테이너를 한 번만 띄워 빌드 시간을 아낀다.
- <strong>비동기 Outbox 검증에는 `Thread.sleep` 대신 `Awaitility`를 쓴다</strong> — 조건 충족 즉시 통과해 불안정한 실패를 없앤다.
- <strong>WireMock 장애 주입과 ArchUnit으로 Resilience·아키텍처 규칙을 자동화한다</strong> — 지연·503·연결 리셋을 실제 소켓으로 재현하고 계층 역전을 빌드 단계에서 차단한다.
- <strong>k6 `thresholds`로 응답 시간·에러율 목표를 파이프라인 게이트로 고정한다</strong> — 성능 회귀가 배포 전에 걸리도록 자동화하고, 팀 규모가 커지면 Testcontainers Cloud와 AWS FIS로 확장한다.

---

## 1. 왜 H2와 Mock만으로는 부족한가?

| 검증 대상 | H2 / Mock 테스트의 맹점 | Testcontainers / WireMock으로 잡는 버그 |
|----------|------------------------|----------------------------------------|
| **MySQL 8.4 락 · 방언** | `FOR UPDATE SKIP LOCKED`, InnoDB 갭 락, JSON/인덱스 동작이 H2와 다름 | 실제 InnoDB 동시 차감, 교차 주문 데드락 방지 검증 |
| **Redis / Valkey Lua** | `mockk<RedisTemplate>()`는 Lua 문법 오류·소유 토큰 비교를 실행하지 않음 | 실제 Valkey 컨테이너에서 멱등성·Stampede 락 검증 |
| **Kafka 4.0 + Outbox** | `KafkaTemplate` Mock은 직렬화 이중 인코딩·DLT 라우팅을 못 잡음 | 실제 KRaft 브로커에서 발행·소비·DLT 전 구간 검증 |
| **Resilience4j** | 예외만 던지는 Mock은 HTTP 소켓 지연(`slow-call-duration`)을 재현 불가 | WireMock `fixedDelay` · `Fault.CONNECTION_RESET_BY_PEER`로 실전 검증 |

**현실적인 테스트 피라미드**: 도메인 규칙은 빠른 순수 단위 테스트(Kotest)로, DB·Valkey·Kafka·외부 HTTP 경계는 **소수의 고가치 Testcontainers / WireMock 통합 테스트**로 검증한다.

---

## 2. Testcontainers + Spring Boot 4 `@ServiceConnection`

### 2.1 의존성 설정 (`build.gradle.kts`)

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

### 2.2 Singleton Container + `@ServiceConnection` (CI 속도 최적화)

테스트 클래스마다 컨테이너를 새로 띄우면 CI 시간이 수 분씩 늘어난다.

<strong>`@TestConfiguration` + Singleton 컨테이너 + `@ServiceConnection`</strong>으로 묶으면 Spring Boot 4가 JDBC URL, Redis/Valkey 호스트, Kafka `bootstrap-servers`를 자동 주입하며 전체 테스트 스위트 동안 컨테이너를 한 번만 띄운다.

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

```kotlin
@SpringBootTest
@Import(TestcontainersConfiguration::class)
@ActiveProfiles("integration")
abstract class IntegrationTestBase
```

> **팁**: 로컬 개발 PC의 `~/.testcontainers.properties`에 `testcontainers.reuse.enable=true`를 켜 두면 컨테이너를 매 실행마다 내리지 않고 재사용해 통합 테스트 피드백 시간이 수 초대로 줄어든다.

---

## 3. 동시성 · Kafka Outbox 실물 통합 테스트

### 3.1 실제 MySQL 8.4 재고 경합 검증 (1편 패턴 실증)

재고 10개 상품에 30개 스레드가 동시에 1개씩 주문할 때, 정확히 **10건만 성공하고 20건은 `INSUFFICIENT_STOCK`으로 실패하며 최종 재고가 0**인지 실제 MySQL 8.4 InnoDB에서 검증한다.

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

### 3.2 Outbox 발행과 Kafka 4.0 멱등 Consumer 검증 (`Awaitility`)

비동기 파이프라인 테스트에서 `Thread.sleep(3000)`은 CI를 느리고 불안정(Flaky)하게 만든다. **`Awaitility`**로 조건이 충족되는 즉시 통과시킨다.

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

## 4. WireMock 기반 장애 주입(Fault Injection) 테스트

4편에서 설정한 `RestClient` 타임아웃, `CircuitBreaker OPEN`, `Retry`, Fallback이 실제로 의도대로 발동하는지 WireMock으로 외부 PG 장애를 정밀 재현한다.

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

## 5. ArchUnit으로 아키텍처 경계 자동 검증

멀티모듈과 계층 규칙은 문서에만 적어 두면 6개월 안에 깨진다. **ArchUnit**을 JUnit 테스트로 넣어 두면 PR마다 아키텍처 위반을 CI에서 즉시 차단한다.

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

## 6. k6 SLO 회귀 테스트와 CI 게이트

성능 테스트를 "출시 전 한 번 돌려보는 행사"로 두지 말고, `thresholds`를 걸어 p95 응답 시간이나 에러율이 SLO를 깨면 종료 코드 `99`로 파이프라인을 실패시킨다.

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

## 7. 실무에서는? 로컬 CI vs 클라우드·상용 검증 플랫폼

| 영역 | 오픈소스 · 기본 CI | 클라우드·상용 매니지드 대안 | 실무 선택 기준 |
|------|------|------|------|
| **컨테이너 통합 테스트** | GitHub Actions 기본 Docker Runner | **Testcontainers Cloud** | 로컬 Mac/CI 러너에 무거운 MySQL+Valkey+Kafka 컨테이너를 모두 띄우기 버겁거나 보안상 Docker-in-Docker를 금지한 조직에서 원격 경량 실행한다. |
| **테스트 속도 · Flaky 추적** | Gradle Test Report | **Datadog CI Visibility**, **Develocity (Gradle Enterprise)** | 수백 개 테스트 중 어떤 케이스가 간헐적으로 실패(Flaky)하고 빌드를 느리게 만드는지 추세를 자동 추적한다. |
| **스테이징·운영 장애 훈련** | 로컬 WireMock | **AWS Fault Injection Service (FIS)** | 실제 EKS/ECS/RDS 환경에 CPU 포화, AZ 네트워크 지연, DB Failover를 안전하게 주입해 4편 Resilience·6편 알람이 진짜 울리는지 정기 검증한다. |

---

## 8. FAQ (면접 대비)

### Q1. 모든 테스트를 Testcontainers로 짜야 하는가?

아니다. 도메인 계산과 분기 로직은 스프링 컨텍스트 없이 밀리초 단위로 끝나는 단위 테스트로 검증하고, **DB 방언·락·인덱스, Valkey Lua, Kafka 직렬화, 외부 HTTP 장애 경계**만 Testcontainers + WireMock으로 집중 검증한다.

### Q2. Testcontainers가 CI를 너무 느리게 만들 때는 어떻게 최적화하는가?

1. `@TestConfiguration` Singleton 컨테이너로 클래스 간 컨테이너를 공유한다.
2. Spring `@SpringBootTest` 컨텍스트 캐시가 깨지지 않게 `@MockitoBean` 남용을 피한다.
3. 단위 테스트(`test`)와 통합 테스트(`integrationTest`) Gradle 태스크를 분리해 PR 단계와 머지 단계의 피드백 속도를 조절한다.

---

## 정리

### 4단계 실무 검증 매트릭스

| 검증 계층 | 도구 | 잡아내는 장애 |
|----------|------|-------------|
| **인프라 실물 검증** | Testcontainers + `@ServiceConnection` | InnoDB 락, SQL 방언, Valkey Lua, Kafka 직렬화·DLT |
| **외부 장애 주입** | WireMock / AWS FIS | 타임아웃 누락, Circuit Breaker 미발동, 잘못된 Fallback |
| **아키텍처 경계** | ArchUnit | 계층 역전, 모듈 순환 의존, 컨벤션 이탈 |
| **성능 · SLO 회귀** | k6 `thresholds` | N+1 재유입, 인덱스 누락으로 인한 p95 지연 급증 |

### Quick Checklist

- [ ] `@ServiceConnection` + Singleton 컨테이너로 MySQL 8.4 · Valkey · Kafka 4.0을 테스트하는가?
- [ ] 동시성 테스트를 `CountDownLatch`로 실제 MySQL InnoDB 위에서 검증했는가?
- [ ] 비동기 Outbox/Kafka 테스트에서 `Thread.sleep` 대신 `Awaitility`를 쓰는가?
- [ ] WireMock 지연·503 응답으로 Circuit Breaker `OPEN`과 Fallback을 검증했는가?
- [ ] ArchUnit으로 멀티모듈·레이어 규칙을 CI에서 자동 강제하는가?
- [ ] k6 `thresholds`로 p95/에러율 SLO 기준을 코드로 관리하는가?

---

마지막 9편에서는 **Java 21 / 25 Virtual Threads, JEP 491 피닝 해소, HikariCP 커넥션 풀 사이징 역설, `ScopedValue`, 그리고 MVC + Virtual Threads vs WebFlux 실무 판결**로 시리즈를 완결한다.

👉 [다음: 9편 - Virtual Threads와 Spring Boot 4 런타임 튜닝](/blog/springboot-practical-guide-9)
