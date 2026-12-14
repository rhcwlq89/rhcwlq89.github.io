---
title: "스프링부트 실무 가이드 3편: 이벤트 드리븐 아키텍처"
description: "Kafka 4.0(KRaft), Transactional Outbox, SKIP LOCKED, 멱등 Consumer, @RetryableTopic DLT, Amazon MSK·SQS/SNS·Datadog 실무 전략까지 정리하는 이벤트 드리븐 가이드"
pubDate: 2026-01-25T12:00:00+09:00
tags: ["Spring Boot", "Kafka", "Event-Driven", "Outbox", "Backend", "실무가이드"]
heroImage: "../../assets/SpringBootPracticalGuide3.png"
---

## 시리즈 네비게이션

| 이전 | 현재 | 다음 |
|:---:|:---:|:---:|
| [2편: 캐싱 전략](/blog/springboot-practical-guide-2) | **3편: 이벤트 드리븐** | [4편: Resilience 패턴](/blog/springboot-practical-guide-4) |

---

## 서론

서비스 규모가 커질수록 동기식 직접 호출(Request-Response)은 강한 결합, 긴 응답 시간, 연쇄 장애(Cascading Failure)를 일으킨다. 이를 끊어내는 핵심 해법이 **이벤트 드리븐 아키텍처(EDA)**다.

하지만 메시지 브로커를 붙이기만 하면 끝나는 것이 아니다. DB와 브로커 사이의 **이중 쓰기(Dual Write)**, 비동기 발행 유실, 중복 소비, Poison Pill 무한 재시도를 잡지 못하면 오히려 장애 원인을 찾기 어려운 시스템이 된다. 이번 편에서는 **Spring Boot 4 + Apache Kafka 4.0(KRaft)** 기준으로 실무에서 바로 쓸 수 있는 신뢰성 높은 이벤트 파이프라인을 정리한다.

**3편에서 다루는 내용:**
- 동기 호출의 한계와 이벤트 설계 원칙 (버전 관리 · Schema Registry)
- 이중 쓰기 문제와 Transactional Outbox (`FOR UPDATE SKIP LOCKED`, Debezium CDC 비교)
- At-least-once 환경의 안전한 멱등 Consumer 구현
- Apache Kafka 4.0(KRaft, ZooKeeper 제거) 핵심 개념과 `@RetryableTopic` DLT 재처리
- 오픈소스 직접 운영 vs Amazon MSK · Confluent Cloud · AWS SQS/SNS · Datadog 실무 선택 기준

### 목차

- [1. 이벤트 드리븐 아키텍처 (EDA)](#1-이벤트-드리븐-아키텍처-eda)
- [2. 메시지 브로커와 메시징 모델](#2-메시지-브로커와-메시징-모델)
- [3. 이벤트 설계와 스키마 진화](#3-이벤트-설계와-스키마-진화)
- [4. 이벤트 발행의 신뢰성 문제와 Outbox 패턴](#4-이벤트-발행의-신뢰성-문제와-outbox-패턴)
- [5. Outbox 패턴 실무 구현 (Polling vs CDC)](#5-outbox-패턴-실무-구현-polling-vs-cdc)
- [6. 중복 발행과 멱등 Consumer](#6-중복-발행과-멱등-consumer)
- [7. Apache Kafka 4.0 (KRaft) 핵심 개념](#7-apache-kafka-40-kraft-핵심-개념)
- [8. Spring Boot 4 Kafka 설정, DLQ(@RetryableTopic)와 Poison Pill 방어](#8-spring-boot-4-kafka-설정-dlqretryabletopic와-poison-pill-방어)
- [9. 전체 흐름과 실무 클라우드·상용 대안](#9-전체-흐름과-실무-클라우드상용-대안)
- [10. FAQ (면접 대비)](#10-faq-면접-대비)
- [정리](#정리)

---

## 1. 이벤트 드리븐 아키텍처 (EDA)

### 1.1 전통적인 동기 방식의 한계

```
주문 서비스가 모든 후속 작업을 직접 호출:

[OrderService]
     │
     ├──▶ [InventoryService].decreaseStock()    (50ms)
     ├──▶ [PaymentService].processPayment()     (200ms)
     ├──▶ [EmailService].sendConfirmation()     (500ms)
     ├──▶ [NotificationService].sendPush()      (300ms)
     └──▶ [AnalyticsService].recordOrder()      (100ms)

총 응답 시간: 1,150ms (EmailService 장애 시 주문 전체 실패)
```

| 문제 | 설명 |
|------|------|
| **강한 결합** | `OrderService`가 5개 하위 서비스의 API·장애 상태에 직접 의존 |
| **긴 응답 시간** | 부가 기능(메일·푸시·집계)이 끝날 때까지 사용자가 대기 |
| **장애 전파** | 이메일 서버 지연이 핵심 주문 API 타임아웃으로 번짐 |
| **확장 부담** | 새 후속 기능(포인트 적립 등)을 붙일 때마다 주문 코드를 수정 |

### 1.2 이벤트 드리븐 방식

핵심 트랜잭션(재고 차감·주문 저장)만 동기로 끝내고, **"주문이 생성되었다"는 사실을 이벤트로 발행**한다. 관심 있는 소비자가 각자 비동기로 반응한다.

```
[OrderService]
     │
     └──▶ "OrderCreated" 이벤트 발행 (Outbox 저장 포함 ~50ms)
              │
              ├──▶ [EmailService]        주문 확인 이메일 발송
              ├──▶ [NotificationService] 푸시 알림 발송
              └──▶ [AnalyticsService]    주문 통계 집계
```

### 1.3 핵심 구성 요소

```
┌─────────────────────────────────────────────────────────────────┐
│                    이벤트 드리븐 아키텍처                         │
│                                                                  │
│   ┌───────────┐         ┌───────────┐         ┌───────────┐    │
│   │ Producer  │ ──────▶ │  Broker   │ ──────▶ │ Consumer  │    │
│   │ (발행자)   │  Event  │ (Kafka 등) │  Event  │ (소비자)   │    │
│   └───────────┘         └───────────┘         └───────────┘    │
│        │                      │                      │          │
│   "사실이 발생했다"       저장·파티셔닝·전달       "독립적으로 반응" │
└─────────────────────────────────────────────────────────────────┘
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

**Point-to-Point (1:1 — SQS / RabbitMQ Queue)**
```
Producer ──▶ [Queue] ──▶ Consumer (단 하나의 Consumer만 소비)
```

**Publish/Subscribe (1:N — Kafka Topic / SNS Fan-out)**
```
Producer ──▶ [Topic] ──┬──▶ Consumer Group A (이메일)
                       ├──▶ Consumer Group B (푸시 알림)
                       └──▶ Consumer Group C (통계 집계)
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

이벤트를 브로커에 바로 쏘지 않고 **업무 테이블과 같은 DB 트랜잭션 안의 `outbox_events` 테이블에 INSERT**한다.

```
┌─────────────────────────────────────────────────────────────────┐
│                   단일 DB 트랜잭션 (원자성 보장)                   │
│                                                                  │
│   ┌─────────────────┐         ┌──────────────────────┐          │
│   │   orders 테이블  │         │  outbox_events 테이블 │          │
│   │  INSERT 주문     │         │  INSERT OrderCreated │          │
│   └─────────────────┘         └──────────────────────┘          │
└─────────────────────────────────────────────────────────────────┘
                                           │
                          (별도 Relay: Polling 또는 CDC)
                                           │
                                           ▼
                                ┌─────────────────────┐
                                │    Kafka 4.0 Topic  │
                                └─────────────────────┘
```

Outbox 패턴은 **At-least-once(최소 1회 발행)**를 보장한다. 장애가 나도 유실하지 않지만 중복 발행은 가능하므로, 반드시 6절의 **멱등 Consumer**와 짝을 이뤄야 한다.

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

> **주의 — 이중 직렬화(Double Serialization) 방지**
>
> `OutboxEvent.payload`는 이미 JSON 문자열이다. 여기에 `JacksonJsonSerializer`를 쓰면 `"\"{\\\"orderId\\\":1}\""`처럼 이스케이프된 문자열로 이중 직렬화한다. Outbox 발행용 템플릿은 반드시 **`StringSerializer`**(`KafkaTemplate<String, String>`)를 사용한다.

### 5.4 Polling Outbox vs Debezium CDC, 그리고 Spring Modulith

| 방식 | 동작 원리 | 장점 | 트레이드오프 |
|------|----------|------|------------|
| **Spring Modulith / `@TransactionalEventListener`** | 단일 DB + 인프로세스 이벤트 발행 레지스트리 | 브로커 인프라 없이 시작 가능 | 단일 배포 단위(모듈러 모놀리스) 내부에 한정 |
| **Polling Outbox (`SKIP LOCKED`)** | 스케줄러가 주기적으로 DB 조회 후 Kafka 발행 | 구현이 단순하고 별도 인프라 불필요 | 폴링 간격(수백 ms~1초) 지연 + DB 조회 부하 |
| **CDC (Debezium + Kafka Connect)** | DB Binlog / WAL 변경 로그를 실시간 스트리밍 | 밀리초 단위 저지연, DB 폴링 부하 0 | Kafka Connect 클러스터·커넥터 운영 부담 추가 |

**현실적 진화 경로**: 초기 모놀리스는 `@TransactionalEventListener(AFTER_COMMIT)`(또는 Spring Modulith)로 시작하고, 서비스 분리 시 **Polling Outbox (`SKIP LOCKED`)**로 넘어가며, 초당 수천 건 이상 저지연이 필요할 때 **Debezium CDC**로 전환한다.

---

## 6. 중복 발행과 멱등 Consumer

### 6.1 중복 발행이 불가피한 이유

- Kafka 브로커에 메시지가 저장된 직후, `status = PROCESSED` DB 커밋 전에 앱이 크래시
- 브로커 저장 후 응답 반환 중 네트워크 타임아웃 → Producer 재시도
- Consumer가 로직을 끝낸 뒤 오프셋 커밋 직전에 리밸런싱 또는 Pod 종료

### 6.2 안전한 멱등 Consumer 구현 (PK 선점 INSERT + `@Transactional`)

`if (existsById)` 후 비즈니스 로직을 실행하고 `save()`하는 방식은 **Check-Then-Act 경쟁 조건**에 취약하다. 반드시 **`processed_events(event_id PRIMARY KEY)` 선점 INSERT**를 비즈니스 로직과 같은 DB 트랜잭션으로 묶는다.

```kotlin
@Entity
@Table(name = "processed_events")
class ProcessedEvent(
    @Id
    @Column(name = "event_id", length = 36)
    val eventId: String,
    val processedAt: Instant = Instant.now()
)
```

```kotlin
@Service
class OrderEventProcessor(
    private val processedEventRepository: ProcessedEventRepository,
    private val emailService: EmailService
) {
    @Transactional
    fun processOrderCreated(event: OrderCreatedEvent) {
        try {
            processedEventRepository.saveAndFlush(ProcessedEvent(eventId = event.eventId))
        } catch (ex: DataIntegrityViolationException) {
            return
        }

        emailService.sendOrderConfirmation(event.orderId, event.buyerId)
    }
}
```

### 6.3 멱등성 설계 원칙 요약

| 원칙 | 설명 | 예시 |
|------|------|------|
| **고유 이벤트 ID** | 모든 이벤트에 UUID 부여 | `eventId` PK 선점 INSERT |
| **자연 비즈니스 키** | 도메인 유니크 제약 병행 | `UNIQUE(order_id, email_type)` |
| **상태 전이 멱등화** | N번 실행해도 최종 상태 동일 | `UPDATE ... SET status = 'SENT' WHERE id = ?` |
| **증감 연산 주의** | 단순 `+100` 대신 이벤트 ID 이력 테이블과 결합 | `point_ledger(event_id UNIQUE)` |

---

## 7. Apache Kafka 4.0 (KRaft) 핵심 개념

### 7.1 ZooKeeper 제거와 KRaft 시대

**Apache Kafka 4.0부터 ZooKeeper 모드가 완전히 제거**되었고, Kafka 자체 Raft 합의 프로토콜인 **KRaft(Kafka Raft)**가 유일한 메타데이터 관리 방식이다. 별도 ZooKeeper 클러스터를 띄우지 않아도 되므로 로컬 개발과 운영 배포가 훨씬 단순해졌다.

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

```
Topic: marketplace.order.created (3 partitions)

[Producer]
    ├── key=order-123 ──▶ Partition 0: [offset 0] [offset 1]
    ├── key=order-456 ──▶ Partition 1: [offset 0] [offset 1]
    └── key=order-789 ──▶ Partition 2: [offset 0] [offset 1]

[Consumer Group: email-service]       → 각 파티션을 1개 Consumer가 전담 (병렬 처리)
[Consumer Group: analytics-service]   → 동일 토픽을 독립된 오프셋으로 별도 소비
```

- **순서 보장 단위**: 토픽 전체가 아니라 **같은 파티션 내부**에서만 순서를 보장한다. `aggregateId(orderId)`를 파티션 키로 넘기면 같은 주문의 `OrderCreated` → `OrderPaid` → `OrderCancelled` 순서가 깨지지 않는다.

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
- **`@RetryableTopic`**: 실패 메시지를 별도 지연 토픽(`-retry-0`, `-retry-1` ...)으로 우회시켜 정상 메시지 소비를 막지 않으며, 재시도 소진 시 **DLT(`.dlt`)**로 보낸다.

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

```
1. POST /api/v1/orders
         │
         ▼
2. OrderService.createOrder()  [단일 DB 트랜잭션]
   ├── INSERT orders
   └── INSERT outbox_events (event_id, status='PENDING')
         │
         ▼
3. OutboxPublisher (FOR UPDATE SKIP LOCKED) 또는 Debezium CDC
   ├── Kafka 4.0 (KRaft) 발행 + 브로커 ACK 확인
   └── status = 'PROCESSED'
         │
         ▼
4. Kafka Consumers (email-service, notification-service, analytics-service)
   ├── processed_events PK 선점 INSERT (멱등성)
   ├── 일시 장애 → @RetryableTopic (비차단 지수 백오프)
   └── 재시도 소진 → .dlt 격리 + 알람 발송
```

### 9.2 실무에서는? 오픈소스 직접 운영 vs 클라우드·상용 매니지드

Kafka 브로커 클러스터는 디스크 I/O, 파티션 리밸런싱, 브로커 패치, 용량 증설 등 운영 난이도가 높다. 팀 규모와 요구사항에 따라 아래 기준으로 선택한다.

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
| At-most-once | 최대 1회 (유실 가능) | 로그·메트릭 등 유실 허용 데이터 |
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

다음 편에서는 장애 전파를 막는 **Resilience 패턴 (Resilience4j · Spring Framework 7 `@Retryable` · AWS/Envoy 경계)**을 다룬다.

👉 [다음: 4편 - Resilience 패턴](/blog/springboot-practical-guide-4)
