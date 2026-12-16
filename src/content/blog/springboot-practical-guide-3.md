---
title: "스프링부트 실무 가이드 3편: 이벤트 드리븐 아키텍처"
description: "Kafka 4.0(KRaft), Transactional Outbox, SKIP LOCKED, 멱등 Consumer, @RetryableTopic DLT, Amazon MSK·SQS/SNS·Datadog 실무 전략까지 정리하는 이벤트 드리븐 가이드"
pubDate: 2026-01-25T12:00:00+09:00
updatedDate: 2026-12-17T04:12:00+09:00
tags:
  - Spring Boot
  - Kafka
  - Event-Driven
  - Outbox
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide3.png"
---

## 서론

서비스 규모가 커질수록 동기식 직접 호출(Request-Response)은 강한 결합, 긴 응답 시간, 연쇄 장애(Cascading Failure)를 일으킨다. 이를 끊어내는 핵심 해법이 <strong>이벤트 드리븐 아키텍처(EDA)</strong>다.

하지만 메시지 브로커를 붙이기만 하면 끝이 아니다. DB와 브로커 사이의 <strong>이중 쓰기(Dual Write)</strong>, 비동기 발행 유실, 중복 소비, Poison Pill 무한 재시도를 잡지 못하면 장애 원인을 찾기 어려운 시스템으로 흐른다.

이번 편에서는 <strong>Spring Boot 4 + Apache Kafka 4.0(KRaft)</strong> 기준으로 실무에서 바로 쓰는 신뢰성 높은 이벤트 파이프라인을 정리한다. [이전 글](/blog/springboot-practical-guide-2)에서 캐싱 전략과 Redis·Valkey 운영을 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- <strong>3편 — 이벤트 드리븐 아키텍처 (이 글)</strong>
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- 5편 — [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5)
- 6편 — [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6)
- 7편 — [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7)
- 8편 — [실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트)](/blog/springboot-practical-guide-8)
- 9편 — [Virtual Threads와 Spring Boot 4 동시성 실무](/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>핵심 트랜잭션만 동기로 끝내고 부가 작업은 이벤트로 분리한다</strong> — 이메일·푸시·통계 같은 후속 처리를 메시지 브로커로 넘겨 응답 시간과 장애 전파를 끊는다.
- <strong>이중 쓰기 문제는 Outbox 패턴으로 해결한다</strong> — 업무 테이블과 같은 DB 트랜잭션에 이벤트 행을 저장하고, 별도 릴레이가 브로커 확인 응답을 받은 뒤 완료 처리한다.
- <strong>최소 1회 전달 환경에서는 멱등 소비자가 필수다</strong> — 사전 조회 대신 고유 이벤트 키 선점 `INSERT`를 업무 로직과 같은 트랜잭션으로 묶어 중복 소비를 차단한다.
- <strong>Apache Kafka 4.0은 ZooKeeper를 제거하고 KRaft만 지원한다</strong> — 파티션 키로 순서를 보장하고, 비차단 재시도(`@RetryableTopic`)와 사서함 토픽으로 장애 메시지를 격리한다.
- <strong>팀 규모에 맞춰 브로커 운영 방식을 고른다</strong> — 리플레이와 대용량 스트리밍에는 Amazon MSK·Confluent Cloud를, 단순 비동기 분리에는 AWS SQS·SNS를 우선 검토한다.

---

## 1. 이벤트 드리븐 아키텍처 (EDA)

### 1.1 전통적인 동기 방식의 한계

```mermaid
flowchart LR
    Order[OrderService<br/>총 응답 1,150ms] --> Inv["InventoryService (50ms)"]
    Order --> Pay["PaymentService (200ms)"]
    Order --> Mail["EmailService (500ms)"]
    Order --> Push["NotificationService (300ms)"]
    Order --> Stat["AnalyticsService (100ms)"]
```

| 문제 | 설명 |
|------|------|
| <strong>강한 결합</strong> | `OrderService`가 5개 하위 서비스의 API·장애 상태에 직접 의존 |
| <strong>긴 응답 시간</strong> | 부가 기능(메일·푸시·집계)이 끝날 때까지 사용자가 대기 |
| <strong>장애 전파</strong> | 이메일 서버 지연이 핵심 주문 API 타임아웃으로 번짐 |
| <strong>확장 부담</strong> | 포인트 적립 같은 새 후속 기능을 붙일 때마다 주문 코드를 수정 |

### 1.2 이벤트 드리븐 방식

핵심 트랜잭션(재고 차감·주문 저장)만 동기로 끝내고, <strong>"주문을 생성했다"는 사실을 이벤트로 발행</strong>한다. 관심 있는 소비자가 각자 비동기로 반응한다.

```mermaid
flowchart LR
    Order["OrderService<br/>(Outbox 저장 ~50ms)"] --> Event(("OrderCreated"))
    Event --> Mail[EmailService<br/>주문 확인 이메일]
    Event --> Push[NotificationService<br/>푸시 알림]
    Event --> Stat[AnalyticsService<br/>주문 통계 집계]
```

### 1.3 핵심 구성 요소

```mermaid
flowchart LR
    P["Producer (발행자)<br/>사실이 발생했다"] -->|Event| B["Broker (Kafka · SQS)<br/>저장·파티셔닝·전달"] -->|Event| C["Consumer (소비자)<br/>독립적으로 반응"]
```

---

## 2. 메시지 브로커와 메시징 모델

### 2.1 메시지 브로커의 장점

| 장점 | 설명 | 예시 |
|------|------|------|
| **비동기 처리** | 핵심 응답과 부가 작업 분리 | 주문 완료 즉시 응답, 메일은 비동기 발송 |
| **디커플링** | Producer가 Consumer를 알 필요 없음 | 신규 Consumer 추가 시 주문 코드 무수정 |
| **트래픽 버퍼링** | 급증하는 쓰기를 큐에 쌓고 안정 속도로 소비 | 프로모션 시 초당 수천 건 완충 |
| **장애 격리** | Consumer가 죽어도 브로커가 메시지 보존 | 복구 후 놓친 오프셋부터 재처리 |
| **수평 확장** | 파티션·컨슈머 인스턴스 증설로 처리량 확대 | 트래픽 증가 시 Consumer Pod 확장 |

### 2.2 주요 메시징 도구 비교

| 도구 | 특징 | 적합한 상황 |
|------|------|------------|
| **Apache Kafka 4.0 (KRaft)** | 초고처리량, 디스크 영구 저장, 오프셋 리플레이 | 대용량 이벤트 스트리밍, 다중 소비자, 감사/재처리 |
| **RabbitMQ** | 유연한 Exchange 라우팅, 작업 큐 친화적 | 복잡한 라우팅 규칙, 지연/우선순위 작업 큐 |
| **AWS SQS + SNS** | 완전 관리형 서버리스, 운영 부담 제로 | AWS 환경에서 리플레이가 불필요한 중·소규모 EDA |
| **Redis / Valkey Streams** | 초저지연 인메모리 스트림 | 가벼운 실시간 이벤트·알림 파이프라인 |

### 2.3 Point-to-Point vs Pub/Sub

```mermaid
flowchart LR
    subgraph P2P["Point-to-Point (1:1 — SQS / RabbitMQ Queue)"]
        P1[Producer] --> Q[Queue] --> C1[단일 Consumer]
    end
    subgraph PubSub["Publish/Subscribe (1:N — Kafka Topic / SNS)"]
        P2[Producer] --> T[Topic]
        T --> GA[Consumer Group A<br/>이메일]
        T --> GB[Consumer Group B<br/>푸시 알림]
        T --> GC[Consumer Group C<br/>통계 집계]
    end
```

---

## 3. 이벤트 설계와 스키마 진화

### 3.1 좋은 이벤트의 4가지 조건

1. **과거형 명명**: 이미 발생한 사실을 뜻한다. (`OrderCreated`, `PaymentCompleted` — 명령형 `CreateOrder` 금지)
2. **표준 메타데이터 포함**: 모든 이벤트에 `eventId(UUID)`, `schemaVersion`, `occurredAt(Instant, UTC)`를 담아 중복 체크·버전 분기·시간대 혼선을 막는다.
3. **불변 DTO**: 발행된 사건은 수정하지 않는다.
4. **적절한 자기 완결성**: Consumer가 매번 Producer API를 역호출하지 않도록 핵심 필드를 담되, 민감정보(비밀번호·카드번호)는 절대 싣지 않는다.

```kotlin
data class OrderCreatedEvent(
    val eventId: String = UUID.randomUUID().toString(),
    val schemaVersion: Int = 1,
    val occurredAt: Instant = Instant.now(),
    val orderId: Long,
    val orderNumber: String,
    val buyerId: Long,
    val sellerIds: List<Long>,
    val totalAmount: BigDecimal
)
```

### 3.2 스키마 진화와 Schema Registry

서비스가 늘어나면 Producer가 필드 이름을 바꾸거나 타입을 고치는 순간 Consumer 역직렬화가 깨진다. 실무에서는 아래 원칙을 지킨다.

- **하위 호환성(`BACKWARD`) 우선**: 새 필드는 항상 기본값이 있는 nullable/optional로 추가하고, 기존 필드는 바로 삭제·이름 변경하지 않는다(Expand & Contract).
- **Schema Registry 도입**: 팀이 여러 개로 나뉘면 **Confluent Schema Registry** 또는 **AWS Glue Schema Registry**(Avro / Protobuf / JSON Schema)를 붙여 CI 단계에서 호환성 깨짐을 자동 차단한다.

---

## 4. 이벤트 발행의 신뢰성 문제와 Outbox 패턴

### 4.1 이중 쓰기 문제 (Dual Write Problem)

DB와 Kafka는 서로 다른 시스템이므로 하나의 트랜잭션으로 묶이지 않는다.

```kotlin
@Transactional
fun createOrderUnsafe(request: CreateOrderRequest) {
    val order = orderRepository.save(Order.create(request))
    kafkaTemplate.send("marketplace.order.created", order.id.toString(), event)
}
```

```
Case 1: DB 커밋 성공 + Kafka 발행 실패  → 주문은 생겼는데 후속 이벤트 영구 유실
Case 2: Kafka 발행 성공 + DB 롤백      → 취소된 주문에 결제·배송 이벤트가 퍼짐
```

### 4.2 해결책: Transactional Outbox 패턴

이벤트를 브로커에 바로 쏘지 않고 <strong>업무 테이블과 같은 DB 트랜잭션 안의 `outbox_events` 테이블에 INSERT</strong>한다.

```mermaid
flowchart TB
    subgraph TX["단일 DB 트랜잭션 (원자성 보장)"]
        O["orders 테이블<br/>INSERT 주문"]
        OB["outbox_events 테이블<br/>INSERT OrderCreated"]
    end
    OB -->|별도 Relay: Polling 또는 CDC| K["Kafka 4.0 Topic"]
```

Outbox 패턴은 <strong>At-least-once(최소 1회 발행)</strong>를 보장한다. 장애가 나도 유실하지 않지만 중복 발행은 가능하므로, 반드시 6절의 <strong>멱등 Consumer</strong>와 짝을 이뤄야 한다.

---

## 5. Outbox 패턴 실무 구현 (Polling vs CDC)

### 5.1 Outbox 테이블 DDL (복합 인덱스 필수)

1초마다 `status = 'PENDING'` 행을 조회할 때 복합 인덱스가 없으면 테이블이 커지는 즉시 Full Table Scan이 터진다.

```sql
CREATE TABLE outbox_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    event_id CHAR(36) NOT NULL UNIQUE,
    aggregate_type VARCHAR(100) NOT NULL,
    aggregate_id VARCHAR(100) NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    payload JSON NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    retry_count INT NOT NULL DEFAULT 0,
    last_error VARCHAR(500),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    processed_at DATETIME(6),
    INDEX idx_outbox_status_created (status, created_at)
);
```

### 5.2 주문 트랜잭션 내 Outbox 저장

```kotlin
@Transactional
fun createOrder(buyerId: Long, req: CreateOrderRequest): OrderResponse {
    val savedOrder = orderJpaRepository.save(order)
    val event = OrderCreatedEvent(
        orderId = savedOrder.id!!,
        orderNumber = savedOrder.orderNumber,
        buyerId = buyerId,
        sellerIds = sellerIds.toList(),
        totalAmount = savedOrder.totalAmount
    )

    outboxEventService.saveEvent(
        eventId = event.eventId,
        aggregateType = "Order",
        aggregateId = savedOrder.id.toString(),
        eventType = "OrderCreated",
        payload = objectMapper.writeValueAsString(event)
    )

    return OrderResponse.from(savedOrder)
}
```

### 5.3 안전한 Outbox Publisher (`SKIP LOCKED` + 브로커 ACK 확인)

실무에서 가장 흔히 저지르는 두 가지 실수를 반드시 막아야 한다.

1. **`kafkaTemplate.send()` 비동기 호출 후 결과 미확인**: `.get(5, TimeUnit.SECONDS)`로 브로커 ACK를 확인하지 않으면 전송이 실패해도 `PROCESSED`로 바뀌어 이벤트가 유실한다.
2. **다중 인스턴스 중복 조회·블로킹**: MySQL 8.4 / PostgreSQL의 **`FOR UPDATE SKIP LOCKED` + `LIMIT 100`**을 쓰면 여러 인스턴스가 겹치지 않는 배치만 잠그고 병렬로 발행한다.

```kotlin
interface OutboxJpaRepository : JpaRepository<OutboxEvent, Long> {

    @Query(
        value = """
        SELECT * FROM outbox_events
        WHERE status = 'PENDING'
        ORDER BY created_at ASC
        LIMIT :batchSize
        FOR UPDATE SKIP LOCKED
        """,
        nativeQuery = true
    )
    fun findPendingBatchForUpdate(batchSize: Int): List<OutboxEvent>

    @Modifying
    @Query("DELETE FROM OutboxEvent e WHERE e.status = :status AND e.processedAt < :cutoff")
    fun deleteProcessedEventsBefore(status: OutboxStatus, cutoff: Instant): Int
}
```

```kotlin
@Component
@Profile("docker", "prod")
class OutboxPublisher(
    private val outboxJpaRepository: OutboxJpaRepository,
    private val stringKafkaTemplate: KafkaTemplate<String, String>
) {
    @Scheduled(fixedDelay = 1000)
    @Transactional
    fun publishPendingEvents() {
        val pendingEvents = outboxJpaRepository.findPendingBatchForUpdate(batchSize = 100)

        pendingEvents.forEach { event ->
            try {
                val topic = determineTopicForEvent(event.eventType)
                stringKafkaTemplate
                    .send(topic, event.aggregateId, event.payload)
                    .get(5, TimeUnit.SECONDS)
                event.markAsProcessed()
            } catch (ex: Exception) {
                event.markAsFailed(ex.message ?: "Kafka publish failed")
            }
        }
    }

    @Scheduled(cron = "0 0 * * * *")
    @Transactional
    fun cleanupProcessedEvents() {
        val cutoff = Instant.now().minus(7, ChronoUnit.DAYS)
        outboxJpaRepository.deleteProcessedEventsBefore(OutboxStatus.PROCESSED, cutoff)
    }

    private fun determineTopicForEvent(eventType: String): String = when (eventType) {
        "OrderCreated" -> KafkaConfig.ORDER_CREATED_TOPIC
        "OrderStatusChanged" -> KafkaConfig.ORDER_STATUS_CHANGED_TOPIC
        else -> throw IllegalArgumentException("Unknown eventType: $eventType")
    }
}
```

> <strong>주의 — 이중 직렬화(Double Serialization) 방지</strong>:
> `OutboxEvent.payload`는 이미 JSON 문자열이다. 여기에 `JacksonJsonSerializer`를 쓰면 이스케이프 문자열로 이중 직렬화한다.
> Outbox 발행용 템플릿은 반드시 <strong>`StringSerializer`</strong>(`KafkaTemplate<String, String>`)를 쓴다.

### 5.4 Polling Outbox vs Debezium CDC, 그리고 Spring Modulith

| 방식 | 동작 원리 | 장점 | 트레이드오프 |
|------|----------|------|------------|
| <strong>Spring Modulith / `@TransactionalEventListener`</strong> | 단일 DB + 인프로세스 이벤트 발행 레지스트리 | 브로커 인프라 없이 시작 가능 | 단일 배포 단위(모듈러 모놀리스) 내부에 한정 |
| <strong>Polling Outbox (`SKIP LOCKED`)</strong> | 스케줄러가 주기적으로 DB 조회 후 Kafka 발행 | 구현이 단순하고 별도 인프라 불필요 | 폴링 간격(수백 ms~1초) 지연 + DB 조회 부하 |
| <strong>CDC (Debezium + Kafka Connect)</strong> | DB Binlog / WAL 변경 로그를 실시간 스트리밍 | 밀리초 단위 저지연, DB 폴링 부하 0 | Kafka Connect 클러스터·커넥터 운영 부담 추가 |

<strong>현실적 진화 경로</strong>:

1. 초기 모놀리스는 `@TransactionalEventListener(AFTER_COMMIT)`이나 Spring Modulith로 시작한다.
2. 서비스를 분리할 때 <strong>Polling Outbox(`SKIP LOCKED`)</strong>로 넘어간다.
3. 초당 수천 건 이상의 저지연 스트리밍이 필요할 때 <strong>Debezium CDC</strong>로 전환한다.

---

## 6. 중복 발행과 멱등 Consumer

### 6.1 멱등 Consumer 개념과 중복이 불가피한 이유

<strong>멱등(Idempotent)</strong>은 같은 메시지를 1번 처리하든 10번 처리하든 결과가 똑같은 성질이다.
주문 서비스가 포인트 서비스에 *"주문 #1001 완료, 1,000포인트 적립(송장 번호 `event_id = evt-999`)"* 메시지를 보냈는데 네트워크 흔들림으로 똑같은 메시지가 2장 도착했다고 가정하자.
일반 Consumer는 2,000원을 이중 적립하지만, <strong>멱등 Consumer</strong>는 처리 장부(`processed_events`)에 `evt-999`를 기록해 두 번째 메시지를 조용히 무시하고 정확히 1,000원만 적립한다.

네트워크로 떨어진 두 시스템 사이에서는 "작업 완료"와 "완료 보고" 사이에 찰나의 틈이 무조건 생기므로 중복을 0으로 막기 어렵다.

- **Outbox에서 Kafka 사이**: Kafka 브로커에 메시지를 저장한 직후, `status = PROCESSED` DB 커밋 전에 앱이 크래시하면 재기동 후 재발행한다.
- **네트워크 타임아웃**: 브로커 저장 후 ACK 응답이 돌아오다 끊기면 Producer가 실패로 판단해 재시도한다.
- **Consumer 커밋 직전 장애**: 포인트 적립 DB 커밋은 끝냈는데 Kafka 오프셋 커밋 직전에 Pod가 죽거나 리밸런싱이 일어나면 다른 Pod가 같은 메시지를 다시 읽는다.

### 6.2 안전한 멱등 Consumer 구현 (PK 선점 INSERT + 동일 `@Transactional`)

`if (existsById)`로 조회한 뒤 비즈니스 로직을 실행하고 `save()`하는 방식은 **Check-Then-Act 경쟁 조건**에 깨진다.
동일 메시지가 동시에 2개 들어오면 두 스레드 모두 "장부에 없음"을 읽고 통과해 포인트를 이중 적립한다.

또한 장부 기록과 업무 로직을 별도 트랜잭션으로 나누면, 한쪽만 실패했을 때 영구 누락이나 이중 적립이 터진다.
반드시 **PK/UNIQUE 선점 INSERT**와 **업무 DB 변경**을 하나의 `@Transactional` 안에 묶는다.

```kotlin
interface ProcessedEventRepository : JpaRepository<ProcessedEvent, String> {

    @Modifying
    @Query(
        value = "INSERT INTO processed_events (event_id, processed_at) VALUES (:eventId, NOW()) ON CONFLICT (event_id) DO NOTHING",
        nativeQuery = true
    )
    fun tryClaim(eventId: String): Int
}
```

```kotlin
@Service
class PointEventProcessor(
    private val processedEventRepository: ProcessedEventRepository,
    private val pointLedgerRepository: PointLedgerRepository
) {
    @Transactional
    fun processOrderCreated(event: OrderCreatedEvent) {
        val claimed = processedEventRepository.tryClaim(event.eventId)
        if (claimed == 0) {
            return
        }

        pointLedgerRepository.credit(event.buyerId, event.orderId, event.rewardPoints)
    }
}
```

- MySQL에서는 `INSERT IGNORE INTO processed_events (event_id, processed_at) VALUES (:eventId, NOW())`를 쓴다.
- `@Transactional` 안에서 `saveAndFlush()` 예외를 `catch`하면 PostgreSQL이 트랜잭션을 rollback-only로 표시해 `UnexpectedRollbackException`이 터진다.
  영향 행 수(`0` 또는 `1`)를 돌려주는 선점 쿼리가 훨씬 안전하다.
- 중간에 `pointLedgerRepository.credit(...)`가 실패하면 `processed_events` INSERT도 함께 롤백하므로 재시도 시 깔끔하게 1회만 처리한다.

### 6.3 자연 키 · 외부 API · 장부 보관 주기 (실무 확장)

| 원칙 | 설명 | 실무 적용 예시 |
|------|------|---------------|
| **고유 이벤트 ID 선점** | 모든 이벤트에 UUID 부여 후 PK 선점 | `processed_events(event_id PRIMARY KEY)` |
| **자연 비즈니스 키** | 도메인 테이블 자체에 유니크 제약이 있으면 별도 장부 생략 가능 | `point_ledger`에 `UNIQUE(order_id, reason)` |
| **외부 HTTP · 결제 API** | DB 트랜잭션 밖에서 호출하고 `event_id`를 `Idempotency-Key` 헤더로 전달 | 토스페이먼츠·Stripe 결제 요청 헤더 |
| **알림 · 메일 발송** | 완벽한 외부 멱등이 불가능하면 누락 vs 중복 중 손실이 적은 쪽 선택 | 중복 허용 시 발송 후 기록, 금지 시 선점 커밋 후 발송 |
| **장부 테이블 보관 주기** | 테이블 무한 비대화 방지 | Kafka 보관 기간(예: 7일)보다 넉넉한 30일 후 배치·파티션 삭제 |

---

## 7. Apache Kafka 4.0 (KRaft) 핵심 개념

### 7.1 ZooKeeper 제거와 KRaft 시대

<strong>Apache Kafka 4.0부터 ZooKeeper 모드를 완전히 제거</strong>했고, Kafka 자체 Raft 합의 프로토콜인 <strong>KRaft(Kafka Raft)</strong>가 유일한 메타데이터 관리 방식이다. 별도 ZooKeeper 클러스터를 띄우지 않아도 되므로 로컬 개발과 운영 배포가 훨씬 단순해졌다.

```yaml
services:
  kafka:
    image: apache/kafka:4.0.0
    container_name: marketplace-kafka
    ports:
      - "127.0.0.1:9092:9092"
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://:9092,CONTROLLER://:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://localhost:9092
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
```

### 7.2 Topic · Partition · Offset · Consumer Group

```mermaid
flowchart LR
    P[Producer] -->|key=order-123| P0["Partition 0<br/>offset 0, 1"]
    P -->|key=order-456| P1["Partition 1<br/>offset 0, 1"]
    P -->|key=order-789| P2["Partition 2<br/>offset 0, 1"]
    P0 --> CG1["Consumer Group: email-service<br/>(파티션별 1 Consumer 병렬 처리)"]
    P1 --> CG1
    P2 --> CG1
    P0 --> CG2["Consumer Group: analytics-service<br/>(독립 오프셋으로 별도 소비)"]
    P1 --> CG2
    P2 --> CG2
```

- <strong>순서 보장 단위</strong> — 토픽 전체가 아니라 <strong>같은 파티션 내부</strong>에서만 순서를 보장한다. `aggregateId(orderId)`를 파티션 키로 넘기면 같은 주문의 `OrderCreated`, `OrderPaid`, `OrderCancelled` 이벤트가 순서대로 도착한다.

### 7.3 메시지 보존 정책 (Retention)

Kafka는 Consumer가 읽어도 메시지를 지우지 않고 **오프셋만 이동**한다. 이 덕분에 장애 복구와 과거 이벤트 리플레이(Replay)가 가능하다.

```properties
# 토픽 레벨 설정 (ms 단위만 유효)
retention.ms=604800000
retention.bytes=-1

# 브로커 기본값 설정 (server.properties)
log.retention.hours=168
```

---

## 8. Spring Boot 4 Kafka 설정, DLQ(`@RetryableTopic`)와 Poison Pill 방어

### 8.1 Producer / Consumer 설정 (`KafkaConfig`)

Spring Boot 4 / Spring for Apache Kafka 4.0에서는 Jackson 3 기반 직렬화기(`JacksonJsonSerializer` / `JacksonJsonDeserializer`)를 사용하며, Outbox처럼 이미 JSON 문자열인 payload를 보낼 때는 `StringSerializer`를 사용한다.

```kotlin
@Configuration
@Profile("docker", "prod")
class KafkaConfig(
    @Value("\${spring.kafka.bootstrap-servers}") private val bootstrapServers: String
) {
    companion object {
        const val ORDER_CREATED_TOPIC = "marketplace.order.created"
        const val ORDER_STATUS_CHANGED_TOPIC = "marketplace.order.status-changed"
    }

    @Bean
    fun stringProducerFactory(): ProducerFactory<String, String> =
        DefaultKafkaProducerFactory(
            mapOf(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG to bootstrapServers,
                ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG to StringSerializer::class.java,
                ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG to StringSerializer::class.java,
                ProducerConfig.ACKS_CONFIG to "all",
                ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG to true,
                ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG to 30_000
            )
        )

    @Bean
    fun stringKafkaTemplate(
        stringProducerFactory: ProducerFactory<String, String>
    ): KafkaTemplate<String, String> = KafkaTemplate(stringProducerFactory)
}
```

### 8.2 타입 안전한 Consumer와 Non-Blocking Retry + DLT (`@RetryableTopic`)

Consumer에서 잘못된 JSON(Poison Pill)이나 일시적 외부 API 장애가 났을 때 처리 전략이 없으면, 같은 오프셋에서 무한 재시도에 빠져 파티션 전체가 멈춘다.

- **`ErrorHandlingDeserializer`**: 역직렬화 단계에서 깨진 메시지가 들어와도 무한 루프에 빠지지 않고 에러 핸들러/DLT로 격리한다.
- <strong>`@RetryableTopic`</strong>: 실패 메시지를 별도 지연 토픽(`-retry-0`, `-retry-1` ...)으로 우회시켜 정상 메시지 소비를 막지 않으며, 재시도를 모두 소진하면 <strong>DLT(`.dlt`)</strong>로 보낸다.

```kotlin
@Component
class OrderEventConsumer(
    private val objectMapper: tools.jackson.databind.ObjectMapper,
    private val orderEventProcessor: OrderEventProcessor
) {
    private val log = LoggerFactory.getLogger(javaClass)

    @RetryableTopic(
        attempts = "4",
        backOff = BackOff(delay = 2_000, multiplier = 2.0, maxDelay = 30_000),
        dltTopicSuffix = ".dlt",
        exclude = [IllegalArgumentException::class]
    )
    @KafkaListener(
        topics = [KafkaConfig.ORDER_CREATED_TOPIC],
        groupId = "email-service"
    )
    fun handleOrderCreated(rawPayload: String) {
        val event = objectMapper.readValue(rawPayload, OrderCreatedEvent::class.java)
        orderEventProcessor.processOrderCreated(event)
    }

    @DltHandler
    fun handleDlt(
        rawPayload: String,
        @Header(KafkaHeaders.RECEIVED_TOPIC) topic: String,
        @Header(KafkaHeaders.EXCEPTION_MESSAGE) errorMessage: String
    ) {
        log.error("Event moved to DLT [topic={}, error={}]: {}", topic, errorMessage, rawPayload)
    }
}
```

---

## 9. 전체 흐름과 실무 클라우드·상용 대안

### 9.1 전체 아키텍처 흐름

```mermaid
flowchart TB
    API["1. POST /api/v1/orders"] --> TX["2. OrderService.createOrder()<br/>단일 DB 트랜잭션: INSERT orders + INSERT outbox_events"]
    TX --> Relay["3. OutboxPublisher (FOR UPDATE SKIP LOCKED)<br/>또는 Debezium CDC → Kafka 4.0 발행 + 브로커 ACK"]
    Relay --> Cons["4. Kafka Consumers (email / notification / analytics)<br/>processed_events PK 선점 INSERT"]
    Cons -->|일시 장애| Retry["@RetryableTopic 비차단 지수 백오프"]
    Retry -->|재시도 소진| DLT[".dlt 격리 + 알람 발송"]
```

### 9.2 실무에서는? 오픈소스 직접 운영 vs 클라우드·상용 매니지드

Kafka 브로커 클러스터는 디스크 I/O, 파티션 리밸런싱, 브로커 패치, 용량 증설까지 운영 난이도가 높다. 팀 규모와 요구사항에 따라 아래 기준으로 선택한다.

| 영역 | 오픈소스 직접 운영 | 클라우드·상용 매니지드 대안 | 실무 선택 기준 |
|------|------|------|------|
| **이벤트 스트리밍 브로커** | Self-hosted Kafka 4.0 (KRaft / Strimzi on K8s) | **Amazon MSK** (Provisioned / Serverless), **Confluent Cloud** | 전담 플랫폼/인프라 엔지니어가 없다면 MSK나 Confluent Cloud가 총소유비용(TCO) 면에서 훨씬 유리하다. |
| **경량 비동기 메시징** | Kafka / RabbitMQ | **AWS SQS + SNS Fan-out**, **AWS EventBridge** | 오프셋 리플레이나 초고처리량 스트리밍이 필요 없는 중소 규모 서비스는 Kafka 대신 SQS+SNS로 시작하는 편이 운영 부담이 1/10 수준이다. |
| **스키마 관리** | Self-hosted Schema Registry | **AWS Glue Schema Registry**, **Confluent Schema Registry** | 멀티 팀 MSA로 커지면 CI에서 이벤트 스키마 호환성(`BACKWARD`)을 자동 검사한다. |
| **이벤트 파이프라인 관측** | Kafka Exporter + Prometheus + Grafana | **Datadog (Kafka / MSK Integration & Data Streams Monitoring)** | **Consumer Lag 급증**, **DLT 유입 건수(>0)**, **Outbox `PENDING` 적체 시간** 3가지에 반드시 알람을 건다. |

---

## 10. FAQ (면접 대비)

### Q1. 이벤트 드리븐 아키텍처의 장단점은?

- **장점**: 서비스 간 느슨한 결합, 핵심 API 응답 단축, 서비스별 독립 확장, 장애 격리
- **단점**: 최종 일관성(Eventual Consistency), 분산 흐름 추적 난이도 증가(6편 OpenTelemetry 연계 필요), 순서·중복·DLQ 운영 비용

### Q2. Outbox 패턴을 쓰는 이유는?

DB 커밋과 브로커 발행을 하나의 원자적 트랜잭션으로 묶을 수 없기 때문이다(이중 쓰기 문제). 이벤트를 같은 DB 트랜잭션의 Outbox 테이블에 저장해 유실을 차단하고, 별도 Relay가 안전하게 브로커로 전달한다.

### Q3. At-most-once vs At-least-once vs Exactly-once?

| 보장 수준 | 의미 | 현실적 선택 |
|----------|------|------------|
| At-most-once | 최대 1회 (유실 가능) | 로그·메트릭 같은 유실 허용 데이터 |
| At-least-once | 최소 1회 (중복 가능) | **대부분의 실무 서비스 (Outbox + 멱등 Consumer)** |
| Exactly-once | 정확히 1회 | Kafka 내부 스트림 처리(Kafka Streams) 한정; 외부 DB/API 포함 시 결국 멱등성 필요 |

### Q4. 메시지 순서가 중요하면 어떻게 보장하는가?

같은 집계 루트 키(`orderId`)를 Kafka 메시지 키로 지정해 **같은 파티션**으로 라우팅한다. 단, `@RetryableTopic`을 쓰면 실패 메시지가 지연 토픽으로 빠지면서 순서가 역전될 수 있으므로, 엄격한 순서가 필수인 토픽은 Blocking Retry 후 DLT 전략을 선택한다.

### Q5. Kafka vs AWS SQS+SNS 선택 기준은?

- **Kafka / Amazon MSK**: 다중 Consumer의 과거 이벤트 리플레이, 이벤트 소싱/로그 스트리밍, 초당 수만 건 이상 초고처리량이 필요할 때
- **AWS SQS + SNS**: 단순 비동기 작업 분리(메일·알림·정산 트리거), 운영 인력이 적고 서버리스로 빠르게 띄워야 할 때

---

## 정리

### 핵심 패턴 요약

| 패턴 | 목적 | 실무 핵심 |
|------|------|----------|
| **Transactional Outbox** | 이중 쓰기 방지 | `(status, created_at)` 복합 인덱스 + `SKIP LOCKED` + 브로커 ACK 확인 |
| **멱등 Consumer** | 중복 소비 안전 처리 | `processed_events` PK 선점 INSERT + 비즈니스 로직 동일 트랜잭션 |
| **Non-Blocking Retry + DLT** | 장애 격리·무한 루프 차단 | `@RetryableTopic` + `ErrorHandlingDeserializer` + DLT 알람 |
| **Kafka 4.0 KRaft** | 운영 단순화 | ZooKeeper 완전 제거, 파티션 키 기반 순서 보장 |

### Quick Checklist

- [ ] 이벤트와 업무 데이터를 같은 DB 트랜잭션에 저장하는가? (Outbox 패턴)
- [ ] `outbox_events`에 `(status, created_at)` 복합 인덱스와 `FOR UPDATE SKIP LOCKED`를 적용했는가?
- [ ] `kafkaTemplate.send()`의 브로커 ACK(`.get()`)를 확인한 뒤 `PROCESSED`로 바꾸는가?
- [ ] JSON 문자열 payload에 `StringSerializer`를 써 이중 직렬화를 피했는가?
- [ ] Consumer 멱등성을 `existsById` 대신 PK/UNIQUE 선점 INSERT로 구현했는가?
- [ ] Poison Pill 및 외부 장애 대비 `@RetryableTopic` + `.dlt`와 알람이 준비되어 있는가?
- [ ] Consumer Lag, DLT 유입, Outbox `PENDING` 적체 지표를 모니터링하는가?

---

다음 편에서는 장애 전파를 막는 <strong>Resilience 패턴 (Resilience4j · Spring Framework 7 `@Retryable` · AWS/Envoy 경계)</strong>을 다룬다.

👉 [다음: 4편 - Resilience 패턴](/blog/springboot-practical-guide-4)
