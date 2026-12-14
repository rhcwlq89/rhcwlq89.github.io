---
title: "Spring Boot Practical Guide Part 3: Event-Driven Architecture"
description: "Building a production-grade event pipeline with Spring Boot 4, Apache Kafka 4.0 (KRaft), Transactional Outbox (SKIP LOCKED), idempotent consumers, @RetryableTopic DLT, and AWS/Datadog alternatives"
pubDate: "2026-01-25T12:00:00+09:00"
lang: en
tags: ["Spring Boot", "Kafka", "Event-Driven", "Outbox", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide3.png"
---

## Series Navigation

| Previous | Current | Next |
|:---:|:---:|:---:|
| [Part 2: Caching Strategy](/en/blog/springboot-practical-guide-2) | **Part 3: Event-Driven** | [Part 4: Resilience Patterns](/en/blog/springboot-practical-guide-4) |

---

## Introduction

As backend systems grow, synchronous request-response chains create tight coupling, long tail latency, and cascading outages. **Event-Driven Architecture (EDA)** breaks that coupling—but dropping a broker into your architecture is only half the story.

Without solving **dual writes**, unacknowledged async publishes, duplicate deliveries, and poison-pill retry loops, an event pipeline fails silently. This guide walks through a production-ready **Spring Boot 4 + Apache Kafka 4.0 (KRaft)** event system.

**Topics covered in Part 3:**
- Why synchronous fan-out breaks down and how to design evolvable events (Schema Registry)
- Dual-write failure modes and Transactional Outbox (`FOR UPDATE SKIP LOCKED` vs. Debezium CDC)
- Race-free idempotent consumers under At-least-once delivery
- Apache Kafka 4.0 (KRaft, ZooKeeper removed) fundamentals and `@RetryableTopic` DLT handling
- Self-hosted Kafka vs. Amazon MSK, Confluent Cloud, AWS SQS/SNS, and Datadog observability

### Table of Contents

- [1. Event-Driven Architecture (EDA)](#1-event-driven-architecture-eda)
- [2. Message Brokers and Messaging Models](#2-message-brokers-and-messaging-models)
- [3. Event Design and Schema Evolution](#3-event-design-and-schema-evolution)
- [4. Reliability in Event Publishing and the Outbox Pattern](#4-reliability-in-event-publishing-and-the-outbox-pattern)
- [5. Implementing the Outbox Pattern (Polling vs. CDC)](#5-implementing-the-outbox-pattern-polling-vs-cdc)
- [6. Duplicate Delivery and Idempotent Consumers](#6-duplicate-delivery-and-idempotent-consumers)
- [7. Apache Kafka 4.0 (KRaft) Fundamentals](#7-apache-kafka-40-kraft-fundamentals)
- [8. Spring Boot 4 Kafka Setup, DLT (`@RetryableTopic`), and Poison Pill Defense](#8-spring-boot-4-kafka-setup-dlt-retryabletopic-and-poison-pill-defense)
- [9. End-to-End Flow and Cloud / Managed Alternatives](#9-end-to-end-flow-and-cloud--managed-alternatives)
- [10. FAQ (Interview Prep)](#10-faq-interview-prep)
- [Summary](#summary)

---

## 1. Event-Driven Architecture (EDA)

### 1.1 Limits of Synchronous Direct Calls

```
OrderService directly calls every downstream service:

[OrderService]
     │
     ├──▶ [InventoryService].decreaseStock()    (50ms)
     ├──▶ [PaymentService].processPayment()     (200ms)
     ├──▶ [EmailService].sendConfirmation()     (500ms)
     ├──▶ [NotificationService].sendPush()      (300ms)
     └──▶ [AnalyticsService].recordOrder()      (100ms)

Total latency: 1,150ms (an EmailService outage fails the order itself)
```

| Problem | Impact |
|---------|--------|
| **Tight coupling** | `OrderService` depends on the API and uptime of 5 downstream services |
| **High latency** | Users wait for non-critical work (email, push, analytics) |
| **Cascading failure** | A slow mail provider triggers checkout timeouts |
| **Hard to extend** | Every new side effect requires editing order creation code |

### 1.2 Event-Driven Approach

Complete the core state transition synchronously, then publish the fact **`OrderCreated`** so interested services react asynchronously:

```
[OrderService]
     │
     └──▶ Publish "OrderCreated" (DB + Outbox write ~50ms)
              │
              ├──▶ [EmailService]        Send confirmation email
              ├──▶ [NotificationService] Send push notification
              └──▶ [AnalyticsService]    Aggregate order metrics
```

---

## 2. Message Brokers and Messaging Models

### 2.1 Why Introduce a Broker?

| Benefit | Description | Example |
|---------|-------------|---------|
| **Async decoupling** | Keep core APIs fast | Respond immediately, send emails asynchronously |
| **Traffic buffering** | Absorb bursts smoothly | Smooth out flash-sale spikes |
| **Fault isolation** | Messages persist while consumers restart | Zero lost notifications during deploys |
| **Horizontal scale** | Add partitions and consumer pods | Scale email workers independently of checkout |

### 2.2 Comparing Messaging Platforms

| Platform | Strengths | Best Fit |
|----------|-----------|----------|
| **Apache Kafka 4.0 (KRaft)** | High throughput, durable log, offset replay | Event streaming, multi-consumer pipelines, audit replay |
| **RabbitMQ** | Flexible exchange routing, work-queue semantics | Complex routing, delayed/priority task queues |
| **AWS SQS + SNS** | Fully managed serverless, near-zero ops | Small-to-medium AWS EDA without replay needs |
| **Redis / Valkey Streams** | Sub-millisecond in-memory streaming | Lightweight real-time notifications |

---

## 3. Event Design and Schema Evolution

### 3.1 Four Rules of Well-Designed Events

1. **Past-tense naming**: Describe facts that happened (`OrderCreated`, `PaymentCompleted`), not commands (`CreateOrder`).
2. **Standard envelope metadata**: Include `eventId` (UUID), `schemaVersion`, and `occurredAt` (`Instant`, UTC).
3. **Immutability**: Once emitted, a fact never mutates.
4. **Right-sized self-containment**: Carry the core fields consumers need without leaking secrets (passwords, raw card numbers).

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

### 3.2 Schema Evolution and Schema Registry

- **Default to `BACKWARD` compatibility**: Add new fields as optional/nullable with defaults; never rename or delete active fields in place (use Expand & Contract).
- **Automate checks in CI**: Once multiple teams consume the same topics, enforce compatibility with **Confluent Schema Registry** or **AWS Glue Schema Registry** (Avro, Protobuf, or JSON Schema).

---

## 4. Reliability in Event Publishing and the Outbox Pattern

### 4.1 The Dual-Write Problem

Databases and message brokers do not share a transaction boundary:

```kotlin
@Transactional
fun createOrderUnsafe(request: CreateOrderRequest) {
    val order = orderRepository.save(Order.create(request))
    kafkaTemplate.send("marketplace.order.created", order.id.toString(), event)
}
```

```
Case 1: DB commits + Kafka publish fails  → Order exists, event is permanently lost
Case 2: Kafka publishes + DB rolls back   → Phantom event triggers downstream work
```

### 4.2 Transactional Outbox Pattern

Write the event into an **`outbox_events` table inside the exact same DB transaction** as the business entity, then relay pending rows to Kafka asynchronously:

```
┌─────────────────────────────────────────────────────────────────┐
│                   Single DB Transaction (Atomic)                 │
│                                                                  │
│   ┌─────────────────┐         ┌──────────────────────┐          │
│   │   orders table  │         │  outbox_events table │          │
│   │  INSERT order   │         │  INSERT OrderCreated │          │
│   └─────────────────┘         └──────────────────────┘          │
└─────────────────────────────────────────────────────────────────┘
                                           │
                           (Relay: Polling or Debezium CDC)
                                           │
                                           ▼
                                ┌─────────────────────┐
                                │    Kafka 4.0 Topic  │
                                └─────────────────────┘
```

Outbox guarantees **At-least-once** publishing. Pair it with an **idempotent consumer** (Section 6) to handle duplicates safely.

---

## 5. Implementing the Outbox Pattern (Polling vs. CDC)

### 5.1 Outbox Table DDL (Composite Index Is Mandatory)

Without a composite index on `(status, created_at)`, polling every second turns into a full table scan as the table grows.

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

### 5.2 Saving Outbox Rows Inside the Order Transaction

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

### 5.3 Production-Safe Outbox Publisher (`SKIP LOCKED` + Broker ACK)

Avoid the two most common Outbox bugs:

1. **Fire-and-forget `kafkaTemplate.send()`**: `send()` is asynchronous. Always await broker acknowledgement with `.get(5, TimeUnit.SECONDS)` before marking the row `PROCESSED`.
2. **Blocking or duplicate reads across pods**: Use **`FOR UPDATE SKIP LOCKED` + `LIMIT`** so multiple instances claim disjoint batches without blocking each other.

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

> **Avoid Double JSON Serialization**: Because `OutboxEvent.payload` is already serialized JSON text, publish it using `StringSerializer` (`KafkaTemplate<String, String>`), not a JSON serializer that would wrap and escape it twice.

### 5.4 Polling Outbox vs. Debezium CDC vs. Spring Modulith

| Approach | Mechanism | Strengths | Trade-offs |
|----------|-----------|-----------|------------|
| **Spring Modulith / `@TransactionalEventListener`** | In-process event publication registry | No external broker needed | Scoped to a single deployable modular monolith |
| **Polling Outbox (`SKIP LOCKED`)** | Scheduled batch query + Kafka send | Simple to build and operate | Polling latency (hundreds of ms–1s) + DB read load |
| **CDC (Debezium + Kafka Connect)** | Streams DB binlog / WAL directly | Sub-second latency, zero polling queries | Adds Kafka Connect cluster operations |

---

## 6. Duplicate Delivery and Idempotent Consumers

### 6.1 Why Duplicates Are Inevitable

- App crashes after Kafka ACKs the message but before `status = PROCESSED` commits to DB
- Network timeout during broker response causes producer retries
- Consumer finishes work and crashes right before committing its Kafka offset

### 6.2 Race-Free Idempotent Consumer (PK Preemptive Insert + `@Transactional`)

Checking `existsById()` before running business logic suffers from a Check-Then-Act race under concurrent redelivery. Instead, **insert into `processed_events(event_id PRIMARY KEY)` first** inside the same DB transaction:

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

---

## 7. Apache Kafka 4.0 (KRaft) Fundamentals

### 7.1 ZooKeeper Removal and KRaft Mode

**Apache Kafka 4.0 completely removes ZooKeeper support.** Metadata consensus now runs natively via **KRaft (Kafka Raft)**, drastically simplifying both local Docker setups and production clusters.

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

### 7.2 Topic, Partition, Offset, and Ordering

```
Topic: marketplace.order.created (3 partitions)

[Producer]
    ├── key=order-123 ──▶ Partition 0: [offset 0] [offset 1]
    ├── key=order-456 ──▶ Partition 1: [offset 0] [offset 1]
    └── key=order-789 ──▶ Partition 2: [offset 0] [offset 1]

[Consumer Group: email-service]     → 1 consumer per partition (parallelism)
[Consumer Group: analytics-service] → independent offsets on the same topic
```

Kafka guarantees ordering **within a single partition**, not across a whole topic. Passing `orderId` as the record key routes every lifecycle event for that order to the same partition.

### 7.3 Message Retention

Consumers advance their offset without deleting records, enabling disaster recovery and event replay:

```properties
# Topic-level override (milliseconds only)
retention.ms=604800000
retention.bytes=-1

# Broker-level default (server.properties)
log.retention.hours=168
```

---

## 8. Spring Boot 4 Kafka Setup, DLT (`@RetryableTopic`), and Poison Pill Defense

### 8.1 Producer Configuration (`KafkaConfig`)

Spring Boot 4 / Spring for Apache Kafka 4.0 moves JSON serialization to Jackson 3 (`JacksonJsonSerializer` / `JacksonJsonDeserializer`). For pre-serialized Outbox JSON strings, use `StringSerializer`.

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

### 8.2 Type-Safe Consumer with Non-Blocking Retry and DLT (`@RetryableTopic`)

Without a dead-letter strategy, a malformed payload (poison pill) or flaky downstream API blocks the entire partition forever. Combine **`ErrorHandlingDeserializer`** with **`@RetryableTopic`** so failing events shift to retry topics (`-retry-0`, `-retry-1`) and finally land in `.dlt`:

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

## 9. End-to-End Flow and Cloud / Managed Alternatives

### 9.1 End-to-End Architecture Flow

```
1. POST /api/v1/orders
         │
         ▼
2. OrderService.createOrder()  [Single DB Transaction]
   ├── INSERT orders
   └── INSERT outbox_events (event_id, status='PENDING')
         │
         ▼
3. OutboxPublisher (FOR UPDATE SKIP LOCKED) or Debezium CDC
   ├── Publish to Kafka 4.0 (KRaft) + await broker ACK
   └── Mark status = 'PROCESSED'
         │
         ▼
4. Kafka Consumers (email-service, notification-service, analytics-service)
   ├── Preemptive PK INSERT into processed_events (idempotency)
   ├── Transient error → @RetryableTopic (non-blocking exponential backoff)
   └── Exhausted retries → .dlt isolation + alert
```

### 9.2 In Production: Self-Hosted Open Source vs. Cloud & Managed Alternatives

Operating Kafka brokers involves disk I/O tuning, partition rebalancing, upgrades, and capacity planning. Match your operational model to team size:

| Area | Self-Hosted Open Source | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **Event Streaming Broker** | Self-hosted Kafka 4.0 (KRaft / Strimzi on K8s) | **Amazon MSK** (Provisioned / Serverless), **Confluent Cloud** | Without dedicated platform engineers, MSK or Confluent Cloud usually delivers a lower total cost of ownership. |
| **Lightweight Async Messaging** | Kafka / RabbitMQ | **AWS SQS + SNS Fan-out**, **AWS EventBridge** | If you do not need offset replay or massive stream throughput, SQS + SNS cuts operational overhead by an order of magnitude. |
| **Schema Governance** | Self-hosted Schema Registry | **AWS Glue Schema Registry**, **Confluent Schema Registry** | Automatically enforces `BACKWARD` schema compatibility in CI as teams grow. |
| **Pipeline Observability** | Kafka Exporter + Prometheus + Grafana | **Datadog (Kafka / MSK Integration & Data Streams Monitoring)** | Always alert on three signals: **Consumer Lag spikes**, **DLT arrivals (> 0)**, and **Outbox `PENDING` backlog age**. |

---

## 10. FAQ (Interview Prep)

### Q1. What are the trade-offs of Event-Driven Architecture?

- **Pros**: Loose coupling, faster core APIs, independent horizontal scaling, fault isolation
- **Cons**: Eventual consistency, harder distributed debugging (requires OpenTelemetry tracing in Part 6), duplicate/ordering/DLT overhead

### Q2. Why use the Outbox pattern?

Because database commits and broker publishes cannot join one atomic transaction (the dual-write problem). Writing the event into the same DB transaction eliminates lost events, while a separate relay handles delivery.

### Q3. At-most-once vs. At-least-once vs. Exactly-once?

Most production systems choose **At-least-once + idempotent consumers**. Kafka's built-in exactly-once semantics cover Kafka-to-Kafka streams only; once external databases or APIs are involved, consumer idempotency is still required.

### Q4. How do you guarantee strict ordering?

Route related events with the same partition key (`orderId`). Note that non-blocking `@RetryableTopic` can reorder messages when one fails; for strictly ordered streams, use blocking retries before routing to DLT.

### Q5. Kafka vs. AWS SQS + SNS?

Choose **Kafka / Amazon MSK** when you need replayable event logs, multiple independent consumer groups, or high-throughput streaming. Choose **AWS SQS + SNS** for straightforward async decoupling with minimal operations.

---

## Summary

### Key Patterns

| Pattern | Goal | Production Essential |
|---------|------|----------------------|
| **Transactional Outbox** | Eliminate dual writes | `(status, created_at)` index + `SKIP LOCKED` + broker ACK |
| **Idempotent Consumer** | Safe duplicate handling | Preemptive PK insert into `processed_events` inside TX |
| **Non-Blocking Retry + DLT** | Fault isolation | `@RetryableTopic` + `ErrorHandlingDeserializer` + DLT alerts |
| **Kafka 4.0 KRaft** | Simpler operations | No ZooKeeper, partition-key ordering |

### Quick Checklist

- [ ] Are business data and outbox events persisted in the same DB transaction?
- [ ] Does `outbox_events` have a `(status, created_at)` composite index and `FOR UPDATE SKIP LOCKED`?
- [ ] Does the publisher await broker ACK (`.get()`) before marking rows `PROCESSED`?
- [ ] Are pre-serialized JSON payloads published with `StringSerializer` to prevent double serialization?
- [ ] Does consumer idempotency use a preemptive PK/UNIQUE insert rather than `existsById`?
- [ ] Are `@RetryableTopic`, `.dlt`, and `ErrorHandlingDeserializer` configured against poison pills?
- [ ] Are Consumer Lag, DLT arrivals, and Outbox `PENDING` backlog monitored and alerted?

---

Next, Part 4 covers **Resilience Patterns (Resilience4j, Spring Framework 7 `@Retryable`, and AWS/Envoy boundaries)**.

[Next: Part 4 - Resilience Patterns](/en/blog/springboot-practical-guide-4)
