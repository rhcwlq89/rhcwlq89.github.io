---
title: "Spring Boot Practical Guide Part 1: Concurrency Control and Inventory Management"
description: "A practical Spring Boot 4 & Kotlin guide covering atomic UPDATEs, production-safe idempotency keys, distributed locks, Virtual Threads pitfalls, and AWS/Datadog alternatives"
pubDate: "2026-01-25T10:00:00+09:00"
updatedDate: "2026-12-17T03:15:00+09:00"
lang: en
tags: ["Spring Boot", "Concurrency", "Backend", "Practical Guide", "Redis", "Valkey"]
heroImage: "../../../assets/SpringBootPracticalGuide1.png"
---

## Introduction

This 9-part series documents real-world backend engineering problems and proven patterns for Spring Boot 4, Kotlin, and Java 21+ services.

Concurrency bugs rarely surface in local testing, yet under production traffic bursts they immediately cause <strong>negative inventory, duplicate coupon redemptions, and double charges</strong>. The real craft is not slapping a distributed lock onto every endpoint, but choosing <strong>the simplest, safest mechanism that matches the problem</strong>.

- <strong>Part 1 — Concurrency Control and Inventory Management (this post)</strong>
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- Part 4 — [Resilience Patterns and Fault Isolation](/en/blog/springboot-practical-guide-4)
- Part 5 — [Database Optimization and Query Strategies](/en/blog/springboot-practical-guide-5)
- Part 6 — [Observability (Metrics, Traces, Health)](/en/blog/springboot-practical-guide-6)
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- Part 8 — [Production Verification (Testcontainers, Chaos, Load Testing)](/en/blog/springboot-practical-guide-8)
- Part 9 — [Virtual Threads and Spring Boot 4 Concurrency](/en/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Skip distributed locks for simple inventory and coupon deductions</strong> — a single conditional `UPDATE` delegates mutual exclusion to the database's native row lock and prevents overselling cleanly.
- <strong>Stop duplicate requests with idempotency keys</strong> — enforce per-user key scoping, request payload hashing, and owner-token lock release inside a dedicated facade layer.
- <strong>Reserve distributed locks for real cross-node contention</strong> — cache stampedes, multi-instance scheduled jobs, and external payment serialization. Always acquire the lock outside the transaction and release it after commit.
- <strong>Avoid blocking I/O inside `synchronized` on Java 21 Virtual Threads</strong> — use `ReentrantLock` (or upgrade to Java 24+) and keep lock wait times short relative to your database connection pool.
- <strong>Weigh managed services in production</strong> — AWS ElastiCache for Valkey, DynamoDB Conditional Writes, and EventBridge Scheduler remove lock-infrastructure overhead when you lack dedicated operators.

---

## 1. Problem Definition: Why Is Concurrency Control Needed?

### 1.1 Problem 1: Inventory Overselling

Two users simultaneously order a product with only 1 unit remaining in stock:

```mermaid
sequenceDiagram
    participant A as User A
    participant B as User B
    participant DB as DB (Initial Stock: 1)

    A->>DB: SELECT stock (returns 1)
    B->>DB: SELECT stock (returns 1)
    Note over A: 1 >= 1 passes
    Note over B: 1 >= 1 passes
    A->>DB: UPDATE stock = 0
    B->>DB: UPDATE stock = -1 (Overselling)
```

Two units sell out of a stock of one, causing **overselling**. The root cause is the **Check-Then-Act pattern**, where another transaction interleaves between reading and updating.

```kotlin
fun createOrderUnsafe(productId: Long, quantity: Int) {
    val product = productRepository.findById(productId).orElseThrow()
    if (product.stockQuantity >= quantity) {
        product.stockQuantity -= quantity
        productRepository.save(product)
    }
}
```

### 1.2 Problem 2: Duplicate Orders / Duplicate Coupon Usage

The same user clicks the order button twice due to latency or submits concurrent requests using the same coupon:

```mermaid
sequenceDiagram
    participant R1 as Request 1 (User A)
    participant R2 as Request 2 (User A)
    participant DB as DB (Coupon Unused)

    R1->>DB: Check coupon (available)
    R2->>DB: Check coupon (available)
    R1->>DB: Mark used + create order #1
    R2->>DB: Mark used + create order #2 (Duplicate)
```

### 1.3 Summary of Problems and Solutions

| Problem | Cause | Recommended Solution | Note |
|---------|-------|---------------------|------|
| **Inventory Overselling** | Check-Then-Act | **Atomic UPDATE** | Essential |
| **Duplicate Coupon Usage** | Check-Then-Act | **Atomic UPDATE** | Essential |
| **Duplicate Orders (rapid clicks)** | Double clicks & retries | **Idempotency Key** | Recommended |
| **Cache Stampede** | Hot key expiry | **Distributed Lock** | Optional |
| **Duplicate Batch Execution** | Multiple instances | **ShedLock / Distributed Lock** | Optional |

---

## 2. Solution 1: Atomic Inventory Updates

### 2.1 What Is an Atomic Operation?

An operation that evaluates the condition and applies the state transition in **one indivisible statement**, leaving no window for another transaction to interleave.

```mermaid
flowchart LR
    subgraph Normal["Normal Approach (3 steps — Race Condition)"]
        N1["1. SELECT stock"] --> N2["2. App calculates"] --> N3["3. UPDATE stock"]
    end
    subgraph Atomic["Atomic Approach (1 step — DB guarantees atomicity)"]
        A1["UPDATE ... WHERE stock >= qty"]
    end
```

### 2.2 Comparison: Traditional vs. Atomic Approach

```kotlin
fun decreaseStockAtomically(productId: Long, quantity: Int) {
    val updatedRows = productRepository.decreaseStockAtomically(
        productId = productId,
        quantity = quantity,
        status = ProductStatus.ON_SALE
    )
    if (updatedRows == 0) {
        throw BusinessException(ErrorCode.INSUFFICIENT_STOCK)
    }
}
```

### 2.3 Atomic Stock Decrease Query and `@Modifying` Pitfalls

```kotlin
interface ProductJpaRepository : JpaRepository<Product, Long> {

    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query(
        """
        UPDATE Product p
        SET p.stockQuantity = p.stockQuantity - :quantity,
            p.salesCount = p.salesCount + :quantity
        WHERE p.id = :productId
          AND p.stockQuantity >= :quantity
          AND p.status = :status
        """
    )
    fun decreaseStockAtomically(
        productId: Long,
        quantity: Int,
        status: ProductStatus
    ): Int
}
```

> **Production Caution — Missing `@Modifying` Options**
>
> In Spring Data JPA, a bare `@Modifying` JPQL bulk UPDATE bypasses the first-level cache (persistence context) and modifies the database directly:
> - `flushAutomatically = true`: Flushes pending persistence-context writes before executing the bulk UPDATE.
> - `clearAutomatically = true`: Clears the first-level cache immediately afterward so a subsequent `findById(productId)` in the same transaction does not return stale pre-deduction stock.
> - Passing `:status` as an enum parameter instead of a raw `'ON_SALE'` string catches refactoring mistakes at compile time.

When an order contains multiple products, **sort items by `productId` ascending** before updating to prevent cross-order deadlocks.

```kotlin
fun decreaseStocksForOrder(orderItems: List<OrderItemRequest>) {
    orderItems
        .sortedBy { it.productId }
        .forEach { item ->
            val updatedRows = productRepository.decreaseStockAtomically(
                productId = item.productId,
                quantity = item.quantity,
                status = ProductStatus.ON_SALE
            )
            if (updatedRows == 0) {
                throw BusinessException(ErrorCode.INSUFFICIENT_STOCK)
            }
        }
}
```

### 2.4 Behavior Under Concurrent Requests

```mermaid
sequenceDiagram
    participant A as User A
    participant B as User B
    participant DB as DB (Initial Stock: 1)

    A->>DB: UPDATE WHERE stock >= 1 (Acquires Row Lock)
    B->>DB: UPDATE WHERE stock >= 1 (Waits for Row Lock)
    A->>DB: stock = 0, COMMIT (affected = 1)
    DB-->>B: Acquires Row Lock, re-evaluates stock(0) >= 1 (false)
    DB-->>B: affected = 0 (INSUFFICIENT_STOCK)
```

### 2.5 Why Does This Work? (DB Row Lock)

InnoDB (MySQL 8.4) and PostgreSQL serialize concurrent `UPDATE` statements on the same row using row-level locks:

1. The first transaction acquires an Exclusive Lock (X-Lock) on the target row.
2. Concurrent transactions block until that lock is released.
3. After `COMMIT`, the next transaction re-evaluates the `WHERE` predicate against the latest committed row. Because stock is now `0`, `updateCount` returns `0`.

> <strong>Key Insight</strong>: The database's native row lock already serializes updates to the same row, so simple inventory and coupon deductions do not need a distributed lock.

---

## 3. Solution 2: Idempotency Keys

### 3.1 What Is an Idempotency Key?

A unique client-generated token that guarantees **identical retries execute once and return the same response**. It is essential whenever clients retry after network timeouts.

**Client side:**
```javascript
const idempotencyKey = crypto.randomUUID();

const response = await fetch('/api/v1/orders', {
    method: 'POST',
    headers: {
        'Idempotency-Key': idempotencyKey,
        'Content-Type': 'application/json'
    },
    body: JSON.stringify(orderData)
});
```

### 3.2 Production-Safe Implementation (Layer Separation + Owner-Token Release + Payload Fingerprint)

In production, keep Redis logic out of the controller and enforce three safeguards inside a dedicated `IdempotencyOrderFacade`:

1. **Per-user key scoping**: Namespace keys as `idempotency:{userId}:{key}` so another user cannot guess or replay someone else's key.
2. **Request payload hashing**: Reject reuse of the same key with a different body (`422 Unprocessable Entity` / `409 Conflict`).
3. **Owner-token lock release**: If processing exceeds the 30-second `processing` TTL, a blind `DEL` in `finally` would delete a lock held by a newer request. Compare the request's UUID token inside a Lua script before deleting.

```kotlin
data class CachedIdempotencyRecord(
    val payloadHash: String,
    val response: OrderResponse
)

@Service
class IdempotencyOrderFacade(
    private val orderService: OrderService,
    private val redisTemplate: RedisTemplate<String, Any>,
    private val stringRedisTemplate: StringRedisTemplate,
    private val objectMapper: tools.jackson.databind.ObjectMapper
) {

    companion object {
        private val RELEASE_LOCK_SCRIPT = DefaultRedisScript(
            """
            if redis.call('get', KEYS[1]) == ARGV[1] then
                return redis.call('del', KEYS[1])
            else
                return 0
            end
            """.trimIndent(),
            Long::class.java
        )
    }

    fun createOrder(
        userId: Long,
        idempotencyKey: String,
        request: OrderCreateRequest
    ): OrderResponse {
        val cacheKey = "idempotency:$userId:$idempotencyKey"
        val processingKey = "$cacheKey:processing"
        val payloadHash = sha256(objectMapper.writeValueAsString(request))

        findCachedRecord(cacheKey)?.let { record ->
            if (record.payloadHash != payloadHash) {
                throw BusinessException(ErrorCode.IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD)
            }
            return record.response
        }

        val lockToken = UUID.randomUUID().toString()
        val acquired = stringRedisTemplate.opsForValue()
            .setIfAbsent(processingKey, lockToken, Duration.ofSeconds(30))
        if (acquired != true) {
            throw BusinessException(ErrorCode.REQUEST_IN_PROGRESS)
        }

        try {
            val response = orderService.createOrder(userId, request)
            redisTemplate.opsForValue().set(
                cacheKey,
                CachedIdempotencyRecord(payloadHash, response),
                Duration.ofHours(24)
            )
            return response
        } finally {
            stringRedisTemplate.execute(RELEASE_LOCK_SCRIPT, listOf(processingKey), lockToken)
        }
    }

    private fun findCachedRecord(cacheKey: String): CachedIdempotencyRecord? =
        redisTemplate.opsForValue().get(cacheKey) as? CachedIdempotencyRecord

    private fun sha256(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray())
            .joinToString("") { "%02x".format(it) }
}
```

The controller stays thin and delegates straight to the facade:

```kotlin
@PostMapping("/api/v1/orders")
fun createOrder(
    @AuthenticationPrincipal jwt: Jwt,
    @RequestHeader("Idempotency-Key") idempotencyKey: String,
    @Valid @RequestBody request: OrderCreateRequest
): ResponseEntity<ApiResponse<OrderResponse>> {
    val userId = jwt.subject.toLong()
    val result = idempotencyOrderFacade.createOrder(userId, idempotencyKey, request)
    return ResponseEntity.status(HttpStatus.CREATED).body(ApiResponse.success(result))
}
```

> **What about zero-loss domains like payments or settlements?**
>
> If idempotency must survive a Redis restart or eviction, back it with an **RDB `idempotency_keys(user_id, idempotency_key)` UNIQUE constraint** inside the same DB transaction as the order insert, or use **AWS DynamoDB Conditional Writes**.

### 3.3 Idempotency Key vs. Distributed Lock

| Aspect | Idempotency Key | Distributed Lock |
|--------|----------------|-----------------|
| **Purpose** | Deduplicate repeated identical requests | Serialize concurrent distinct executions |
| **Mechanism** | Store request key + response | Acquire/release mutual exclusion |
| **Complexity** | Low | Medium |
| **Best For** | Order creation, payment retries | Cache stampede, batch deduplication, external PG calls |

---

## 4. When Distributed Locks Are Needed

### 4.1 When Do You Actually Need a Distributed Lock?

In most order and inventory flows, a distributed lock is **over-engineering**.

| Problem | Need Distributed Lock? | Better Alternative |
|---------|:---------------------:|-------------------|
| Inventory Overselling | ❌ | Atomic UPDATE |
| Duplicate Coupon Usage | ❌ | Atomic UPDATE |
| Duplicate Orders (rapid clicks) | ❌ | Idempotency Key |
| **Cache Stampede** | ✅ | Singleflight / Distributed Lock |
| **Duplicate Batch Execution** | ✅ | ShedLock / K8s CronJob / Distributed Lock |
| **External API Serialization** | ✅ | Distributed Lock |

### 4.2 Preventing Cache Stampede (DTO Caching + Safe Unlock)

When a hot product key expires and hundreds of requests rush the database simultaneously, guard cache rebuilds while obeying three rules:

- Cache a serialization-safe **DTO (`ProductResponse`)**, never a raw JPA entity (`Product`).
- Check `lock.isHeldByCurrentThread` before calling `lock.unlock()` to avoid `IllegalMonitorStateException` after expiry.
- Never force-unwrap `!!` after a fixed sleep in the non-lock branch; poll briefly and fall back cleanly.

```kotlin
fun getProduct(productId: Long): ProductResponse {
    val cacheKey = "product:$productId"
    findCachedProduct(cacheKey)?.let { return it }

    val lock = redissonClient.getLock("lock:cache:product:$productId")
    val acquired = lock.tryLock(1, 5, TimeUnit.SECONDS)

    if (acquired) {
        try {
            findCachedProduct(cacheKey)?.let { return it }

            val product = productRepository.findById(productId)
                .orElseThrow { BusinessException(ErrorCode.PRODUCT_NOT_FOUND) }
            val response = ProductResponse.from(product)
            redisTemplate.opsForValue().set(cacheKey, response, Duration.ofHours(1))
            return response
        } finally {
            if (lock.isHeldByCurrentThread) {
                lock.unlock()
            }
        }
    }

    repeat(3) {
        Thread.sleep(50)
        findCachedProduct(cacheKey)?.let { return it }
    }

    val product = productRepository.findById(productId)
        .orElseThrow { BusinessException(ErrorCode.PRODUCT_NOT_FOUND) }
    return ProductResponse.from(product)
}

private fun findCachedProduct(cacheKey: String): ProductResponse? =
    redisTemplate.opsForValue().get(cacheKey) as? ProductResponse
```

### 4.3 Preventing Duplicate Batch Execution (Watch Dog vs. ShedLock)

To let Redisson's **Watch Dog** automatically renew the lock TTL while a long job runs, call the overload that omits `leaseTime` (`tryLock(waitTime, unit)`). Passing an explicit `leaseTime` disables Watch Dog.

```kotlin
@Scheduled(cron = "0 0 0 * * *")
fun dailySettlement() {
    val lock = redissonClient.getLock("batch:daily-settlement")

    if (lock.tryLock(0, TimeUnit.SECONDS)) {
        try {
            settlementService.process()
        } finally {
            if (lock.isHeldByCurrentThread) {
                lock.unlock()
            }
        }
    }
}
```

> **Practical Tip — ShedLock Is Lighter for `@Scheduled` Jobs**
>
> If you only need to prevent duplicate `@Scheduled` runs across instances, **ShedLock** (`@SchedulerLock`) or delegating scheduling to **Kubernetes CronJob (`concurrencyPolicy: Forbid`)** / **AWS EventBridge Scheduler** removes lock lifecycle management from your application code altogether.

### 4.4 External API Serialization Constraints

```kotlin
@DistributedLock(key = "'payment:' + #userId")
fun processPayment(userId: Long, amount: Long) {
    paymentGateway.charge(userId, amount)
}
```

---

## 5. Distributed Locks Deep Dive and Production Pitfalls

### 5.1 How Distributed Locks Work in Redis / Valkey

<strong>Redisson's Lua Script (Lock Acquisition)</strong>

```lua
if redis.call('exists', KEYS[1]) == 0 then
    redis.call('hset', KEYS[1], ARGV[2], 1)
    redis.call('pexpire', KEYS[1], ARGV[1])
    return nil
end

if redis.call('hexists', KEYS[1], ARGV[2]) == 1 then
    redis.call('hincrby', KEYS[1], ARGV[2], 1)
    redis.call('pexpire', KEYS[1], ARGV[1])
    return nil
end

return redis.call('pttl', KEYS[1])
```

<strong>Watch Dog Auto-Renewal</strong>

When `leaseTime` is omitted (or `-1`), Redisson's Watch Dog background timer sets a 30-second TTL and renews it every `lockWatchdogTimeout / 3` (10 seconds) until `unlock()` runs.

```mermaid
sequenceDiagram
    participant App as App Thread
    participant WD as Redisson Watch Dog
    participant R as Redis / Valkey

    App->>R: tryLock(waitTime, unit) (TTL 30s)
    Note over App: Business logic (10s elapsed)
    WD->>R: PEXPIRE 30s
    Note over App: Business logic (20s elapsed)
    WD->>R: PEXPIRE 30s
    App->>R: unlock()
```

### 5.2 The #1 Production Pitfall: Lock Inside `@Transactional`

Acquiring and releasing a distributed lock inside a `@Transactional` method causes a <strong>classic consistency bug</strong>:

```mermaid
sequenceDiagram
    participant A as Thread A (Wrong Order)
    participant DB as DB (Initial Stock: 10)
    participant B as Thread B

    A->>DB: 1. Start TX
    Note over A: 2. Acquire lock
    A->>DB: 3. UPDATE stock 10 → 9 (uncommitted)
    Note over A: 4. Unlock (before commit!)
    Note over B: 5. Acquire lock
    B->>DB: 6. SELECT stock → reads 10 (Stale!)
    A->>DB: 7. COMMIT TX
```

Always acquire the lock first, run and commit the transaction inside it, and release the lock last:

```mermaid
sequenceDiagram
    participant A as Thread A (Correct Order)
    participant DB as DB (Initial Stock: 10)
    participant B as Thread B

    Note over A: 1. Acquire lock
    A->>DB: 2. Start TX + UPDATE stock 10 → 9
    A->>DB: 3. COMMIT TX
    Note over A: 4. Unlock
    Note over B: 5. Acquire lock
    B->>DB: 6. SELECT stock → reads 9 (Consistent)
```

Enforce this ordering by separating a non-transactional `Facade` from the `@Transactional` `Service` (or using `TransactionTemplate`).

```kotlin
@Service
class OrderLockFacade(
    private val redissonClient: RedissonClient,
    private val orderService: OrderService
) {
    fun createOrderWithLock(userId: Long, request: OrderCreateRequest): OrderResponse {
        val lock = redissonClient.getLock("lock:order:user:$userId")
        val acquired = lock.tryLock(3, TimeUnit.SECONDS)
        if (!acquired) {
            throw BusinessException(ErrorCode.LOCK_ACQUISITION_FAILED)
        }

        return try {
            orderService.createOrder(userId, request)
        } finally {
            if (lock.isHeldByCurrentThread) {
                lock.unlock()
            }
        }
    }
}
```

### 5.3 Concurrency Pitfalls Under Java 21 / 25 Virtual Threads

When `spring.threads.virtual.enabled=true` is enabled in Spring Boot 4, every HTTP request runs on a lightweight Virtual Thread, introducing new nuances:

- **Java 21 `synchronized` pinning**: Performing DB queries, Redis I/O, or `Thread.sleep()` inside a `synchronized` block pins the underlying OS carrier thread on Java 21, collapsing throughput under burst traffic. Prefer `ReentrantLock` for local mutual exclusion on Java 21 (see [Java Locks Under the Hood](/en/blog/java-lock-reentrantlock-deep-dive) for AQS and pinning internals).
- **Java 24 / 25 LTS update (JEP 491)**: JEP 491 (*Synchronize Virtual Threads without Pinning*) eliminates `synchronized` pinning when blocking inside monitors. Even so, teams still running Java 21 LTS must keep avoiding I/O inside `synchronized`.
- **Bounded HikariCP pools**: Virtual Threads let thousands of requests enter concurrently, while your DB connection pool remains fixed (e.g., 10–30 connections). Long lock `waitTime` settings pile up latency rather than protecting the database—keep wait timeouts short and fail fast (`409` / `429`).

### 5.4 Lock Strategy Selection Guide

| Aspect | Optimistic Lock | Pessimistic Lock | Distributed Lock |
|--------|----------------|-----------------|-----------------|
| **Mechanism** | Version check, fail on conflict | `SELECT FOR UPDATE` | Redis / Valkey / DynamoDB |
| **Conflict Handling** | Application retry | DB wait queue | External store |
| **Implementation** | `@Version` | `@Lock(PESSIMISTIC_WRITE)` | Redisson / ShedLock |

<strong>Decision Flow</strong>

```mermaid
flowchart TD
    Start([Start]) --> Q1{Are conflicts frequent?}
    Q1 -->|No| Opt[Use Optimistic Lock]
    Q1 -->|Yes| Q2{"Is lock hold time long? (>100ms)"}
    Q2 -->|No| Pess[Use Pessimistic Lock]
    Q2 -->|Yes| Dist[Use Distributed Lock]
```

<strong>Practical Recommendations</strong>

| Use Case | Recommended Approach | Reason |
|----------|---------------------|--------|
| Post editing | Optimistic Lock | Concurrent edits are rare |
| Like counter | Atomic UPDATE / Redis INCR | Throughput over strict serialization |
| **Inventory deduction** | **Atomic UPDATE** | Single SQL statement + DB row lock |
| **Duplicate order prevention** | **Idempotency Key** | Lightweight and retry-safe |
| **Cache refresh** | **Distributed Lock** | Prevents stampede |
| **Scheduled batch jobs** | **ShedLock / K8s CronJob** | Prevents multi-instance overlap |

### 5.5 In Production: Self-Hosted Open Source vs. Cloud & Managed Alternatives

Docker Compose + open source works well for local development, but production teams weigh SRE headcount against managed service costs.

| Area | Self-Hosted Open Source | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **Lock & Cache Store** | Self-hosted Redis / Valkey Sentinel | **AWS ElastiCache for Valkey** (incl. Serverless) | Since Redis's license shift, new builds increasingly choose Valkey. Without dedicated SREs for patching and failover, ElastiCache is usually cheaper end-to-end. |
| **High-Volume Idempotency** | Redis / RDB UNIQUE table | **AWS DynamoDB Conditional Writes** (`attribute_not_exists(pk)`) + TTL | Ideal when you need durable writes, automatic TTL cleanup, and tens of thousands of writes/sec without cluster tuning. |
| **Batch Deduplication** | Redisson / ShedLock | **AWS EventBridge Scheduler**, **K8s CronJob (`Forbid`)** | Moves scheduling mutual exclusion out of app code into infrastructure. |
| **Lock Observability** | Micrometer + Prometheus | **Datadog APM / Custom Metrics** | Export `lock.wait.time`, `lock.acquire.failed`, and `idempotency.hit` to Datadog or Grafana to spot contention before outages occur. |

---

## 6. Hands-On and Testing

### 6.1 k6 Concurrency and Idempotency Test

Order creation returns `201 Created` (or `409 Conflict` once stock runs out). Sending a fresh UUID tests **concurrent stock contention**, while reusing the same `Idempotency-Key` verifies **duplicate order suppression**.

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

export const options = {
    vus: 10,
    duration: '5s',
};

export function setup() {
    const loginRes = http.post(
        'http://localhost:8080/api/v1/auth/login',
        JSON.stringify({
            email: 'buyer@example.com',
            password: 'buyer123!',
        }),
        { headers: { 'Content-Type': 'application/json' } }
    );
    return { token: JSON.parse(loginRes.body).data.accessToken };
}

export default function (data) {
    const orderRes = http.post(
        'http://localhost:8080/api/v1/orders',
        JSON.stringify({
            orderItems: [{ productId: 2, quantity: 1 }],
            shippingAddress: {
                zipCode: '12345',
                address: 'Test',
                addressDetail: 'Apt',
                receiverName: 'Test',
                receiverPhone: '010-1234-5678',
            },
        }),
        {
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${data.token}`,
                'Idempotency-Key': uuidv4(),
            },
        }
    );

    check(orderRes, {
        'status is 201 or 409': (r) => r.status === 201 || r.status === 409,
    });
}
```

Run: `k6 run k6/concurrency-test.js`

### 6.2 Inspecting Redis / Valkey Lock Keys Safely

Never run `KEYS *` against production Redis or Valkey—it blocks the single-threaded event loop. Use `SCAN` even during local debugging.

```bash
docker exec -it marketplace-redis redis-cli
> SCAN 0 MATCH lock:* COUNT 100
> HGETALL "lock:order:user:1"
> PTTL "lock:order:user:1"
```

---

## 7. FAQ (Frequently Asked Questions)

### Q1. Can inventory really be protected without a distributed lock?

**A**: Yes. A single conditional UPDATE is sufficient.

```sql
UPDATE products SET stock = stock - 1 WHERE id = 1 AND stock >= 1
```

The database's row lock serializes concurrent updates to the same row.

### Q2. What happens when an atomic UPDATE fails?

**A**: Check for `affected rows = 0` and throw a domain exception.

```kotlin
val updatedRows = productRepository.decreaseStockAtomically(
    productId = productId,
    quantity = quantity,
    status = ProductStatus.ON_SALE
)
if (updatedRows == 0) {
    throw BusinessException(ErrorCode.INSUFFICIENT_STOCK)
}
```

### Q3. Can deadlocks occur when ordering multiple products at once?

**A**: Sort order items by `productId` ascending before running UPDATEs (or acquiring pessimistic locks) to prevent cross-order deadlocks.

```kotlin
orderItems
    .sortedBy { it.productId }
    .forEach { item ->
        productRepository.decreaseStockAtomically(
            item.productId,
            item.quantity,
            ProductStatus.ON_SALE
        )
    }
```

### Q4. Who generates the idempotency key?

**A**: Typically the **client** generates a UUID when the user initiates checkout or submits an order, then reuses that exact key on network retries.

### Q5. When should I actually use a distributed lock?

**A**: Follow this boundary:

| Use Distributed Lock | Do Not Use Distributed Lock |
|----------------------|-----------------------------|
| Cache stampede prevention | Inventory deduction (Atomic UPDATE) |
| Multi-instance batch deduplication (or ShedLock) | Coupon redemption (Atomic UPDATE) |
| External PG / partner API serialization | Duplicate order prevention (Idempotency Key) |

**Rule of thumb**: "Can an atomic UPDATE or an idempotency key solve this?" — If yes, skip the distributed lock.

---

## Summary

### Key Takeaways

| Problem | Solution | Key Point |
|---------|----------|-----------|
| **Inventory Overselling** | **Atomic Update** | `UPDATE WHERE stock >= qty` + `@Modifying(clearAutomatically, flushAutomatically)` |
| **Duplicate Coupon Usage** | **Atomic Update** | Conditional update with `UPDATE WHERE used = false` |
| **Duplicate Orders (rapid clicks)** | **Idempotency Key** | `userId` scoping + payload hash + Lua owner-token release |
| **Cache Stampede** | **Distributed Lock** | DTO caching + `isHeldByCurrentThread` safe unlock |
| **Duplicate Batch Execution** | **ShedLock / CronJob / Distributed Lock** | Omit `leaseTime` to keep Watch Dog active |

### Quick Checklist

- [ ] Does inventory/coupon deduction use atomic UPDATE with `@Modifying(clearAutomatically = true, flushAutomatically = true)`?
- [ ] Are multi-item orders sorted by `productId` ascending to prevent deadlocks?
- [ ] Does idempotency enforce user scoping, payload hash verification, and owner-token lock release?
- [ ] Is the distributed lock acquired outside `@Transactional` and released after commit?
- [ ] Does every `lock.unlock()` check `lock.isHeldByCurrentThread` first?
- [ ] Do you use `SCAN` instead of `KEYS` when inspecting Redis/Valkey?

---

Next, Part 2 covers **Caching Strategies and Redis / Valkey Usage**.

[Next: Part 2 - Caching Strategy](/en/blog/springboot-practical-guide-2)
