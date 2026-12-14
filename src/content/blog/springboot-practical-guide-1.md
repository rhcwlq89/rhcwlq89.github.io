---
title: "스프링부트 실무 가이드 1편: 동시성 제어와 재고 관리"
description: "Spring Boot 4와 Kotlin 기준으로 원자적 UPDATE, 안전한 멱등성 키, 분산 락, Virtual Threads 주의점, AWS/Datadog 실무 대안까지 정리하는 동시성 제어 가이드"
pubDate: 2026-01-25T10:00:00+09:00
tags: ["Spring Boot", "Concurrency", "Backend", "실무가이드", "동시성", "Redis", "Valkey"]
heroImage: "../../assets/SpringBootPracticalGuide1.png"
---

## 시리즈 네비게이션

| 이전 | 현재 | 다음 |
|:---:|:---:|:---:|
| - | **1편: 동시성 제어** | [2편: 캐싱 전략](/blog/springboot-practical-guide-2) |

---

## 서론

이 시리즈는 Spring Boot 4 / Kotlin / Java 21+ 기반 실무 백엔드에서 자주 부딪히는 운영 문제와 해결 패턴을 정리한 가이드다.

동시성 버그는 로컬 테스트에서는 거의 드러나지 않지만, 트래픽이 몰리는 순간 **재고 마이너스, 쿠폰 중복 사용, 중복 결제** 같은 치명적 장애로 이어진다. 중요한 점은 모든 문제를 무작정 분산 락으로 풀지 않고, **문제의 성격에 맞는 가장 단순하고 안전한 도구**를 고르는 것이다.

**1편에서 다루는 내용:**
- 동시성 문제가 발생하는 원인 (Check-Then-Act 패턴)
- 원자적 UPDATE와 `@Modifying` 영속성 컨텍스트 주의점
- 레이어 분리·소유 토큰 검증·페이로드 해시를 갖춘 실무형 멱등성 키
- 분산 락이 정말 필요한 경우와 트랜잭션 경계·Watch Dog 함정
- Java 21/25 Virtual Threads 환경의 동시성 주의점
- 오픈소스 직접 운영 vs AWS(ElastiCache for Valkey, DynamoDB) · Datadog 실무 대안

### 목차

- [1. 문제 정의: 왜 동시성 제어가 필요한가?](#1-문제-정의-왜-동시성-제어가-필요한가)
- [2. 해결책 1: 원자적 재고 업데이트](#2-해결책-1-원자적-재고-업데이트)
- [3. 해결책 2: 멱등성 키](#3-해결책-2-멱등성-키)
- [4. 분산 락이 필요한 경우](#4-분산-락이-필요한-경우)
- [5. 분산 락 심화와 실무 함정](#5-분산-락-심화와-실무-함정)
- [6. 실습 및 테스트](#6-실습-및-테스트)
- [7. FAQ (자주 묻는 질문)](#7-faq-자주-묻는-질문)
- [정리](#정리)

---

## 1. 문제 정의: 왜 동시성 제어가 필요한가?

### 1.1 문제 1: 재고 과잉 판매 (Overselling)

재고가 1개 남은 상품에 2명이 동시에 주문하는 상황이다.

```
시간    사용자 A              사용자 B              재고(DB)
─────────────────────────────────────────────────────────────
T1      재고 조회 → 1개        -                    1
T2      -                    재고 조회 → 1개        1
T3      1 >= 1 → 주문 가능!   -                    1
T4      -                    1 >= 1 → 주문 가능!   1
T5      재고 감소 (1→0)       -                    0
T6      -                    재고 감소 (0→-1)      -1 ❌
```

재고는 1개인데 2개가 팔려 **과잉 판매(Overselling)**가 발생한다. 원인은 조회(Check)와 갱신(Act) 사이에 다른 트랜잭션이 끼어드는 **Check-Then-Act 패턴**이다.

```kotlin
fun createOrderUnsafe(productId: Long, quantity: Int) {
    val product = productRepository.findById(productId).orElseThrow()
    if (product.stockQuantity >= quantity) {
        product.stockQuantity -= quantity
        productRepository.save(product)
    }
}
```

### 1.2 문제 2: 중복 주문 / 쿠폰 중복 사용

같은 사용자가 네트워크 지연 때문에 주문 버튼을 연타하거나, 같은 쿠폰으로 동시 요청을 보내는 상황이다.

```
시간    사용자 A (요청 1)         사용자 A (요청 2)         문제
─────────────────────────────────────────────────────────────────
T1      쿠폰 조회 → 사용 가능      -
T2      -                        쿠폰 조회 → 사용 가능
T3      쿠폰 사용 처리             -
T4      -                        쿠폰 사용 처리             ⚠️ 중복 사용
T5      주문 생성 #1              -
T6      -                        주문 생성 #2              ⚠️ 중복 주문
```

### 1.3 문제별 해결책 요약

| 문제 | 원인 | 권장 해결책 | 비고 |
|------|------|------------|------|
| **재고 과잉 판매** | Check-Then-Act | **원자적 UPDATE** | 필수 |
| **쿠폰 중복 사용** | Check-Then-Act | **원자적 UPDATE** | 필수 |
| **중복 주문 (따닥)** | 버튼 연타·재시도 | **멱등성 키** | 권장 |
| **캐시 스탬피드** | 인기 키 동시 만료 | **분산 락** | 선택 |
| **배치 중복 실행** | 다중 인스턴스 스케줄링 | **ShedLock / 분산 락** | 선택 |

---

## 2. 해결책 1: 원자적 재고 업데이트

### 2.1 원자적(Atomic) 연산이란?

중간에 끊기지 않고 **한 번의 문장으로 조건 검증과 상태 변경을 끝내는 연산**이다. 다른 트랜잭션이 조회와 갱신 사이에 끼어들 수 없다.

```
┌─────────────────────────────────────────────────────────────┐
│  일반 방식 (3단계)                 원자적 방식 (1단계)         │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  1. SELECT stock     ← 끼어들 수 있음                        │
│  2. 애플리케이션 계산  ← 끼어들 수 있음      vs    1. UPDATE   │
│  3. UPDATE stock     ← 끼어들 수 있음            WHERE 조건  │
│                                                             │
│  ❌ Race Condition 발생              ✅ DB가 원자성 보장      │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 비교: 기존 방식 vs 원자적 방식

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

### 2.3 원자적 재고 감소 쿼리와 `@Modifying` 주의점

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

> **실무 주의 — `@Modifying` 옵션 누락 함정**
>
> Spring Data JPA에서 `@Modifying`만 붙이면 JPQL 벌크 UPDATE가 1차 캐시(영속성 컨텍스트)를 건너뛰고 DB를 직접 수정한다.
> - `flushAutomatically = true`: UPDATE 실행 직전에 영속성 컨텍스트의 대기 중인 쓰기를 먼저 DB에 반영한다.
> - `clearAutomatically = true`: UPDATE 실행 직후 1차 캐시를 비워, 같은 트랜잭션 안에서 `findById(productId)`를 다시 호출해도 감소 전의 오래된 재고를 읽지 않게 막는다.
> - `p.status = 'ON_SALE'`처럼 문자열을 하드코딩하기보다 `:status` enum 파라미터를 넘기면 리팩터링 시 컴파일 단계에서 오타를 잡는다.

여러 상품을 한 번에 주문할 때는 **상품 ID 오름차순으로 정렬**해 UPDATE해야 교차 주문 데드락을 막는다.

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

### 2.4 동시 요청 시 동작

```
시간    사용자 A                           사용자 B
────────────────────────────────────────────────────────────
        재고: 1개

T1      UPDATE WHERE stock >= 1           UPDATE WHERE stock >= 1
        ↓                                 ↓
        DB Row Lock 획득                   DB Row Lock 대기...

T2      stock = 0으로 변경                 (대기중)
        COMMIT

T3      updateCount = 1 ✅                 DB Row Lock 획득
                                          stock(0) >= 1? → FALSE

T4                                        updateCount = 0 ❌
                                          → INSUFFICIENT_STOCK
```

### 2.5 왜 동작하는가? (DB Row Lock)

```
┌─────────────────────────────────────────────────────────────┐
│  InnoDB (MySQL 8.4) / PostgreSQL Row-Level Lock             │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  UPDATE 문 실행 시:                                          │
│  1. 해당 Row에 Exclusive Lock (X-Lock) 획득                  │
│  2. 다른 트랜잭션은 같은 Row 수정 불가 (대기)                   │
│  3. COMMIT 후 Lock 해제 → 다음 트랜잭션 진행                  │
│                                                             │
│  ※ WHERE 조건은 Lock 획득 후 최신 커밋 값 기준으로 재평가       │
│  → 이미 재고가 0이면 조건 불충족 → updateCount = 0           │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

> **핵심**: DB 자체의 Row Lock이 동시성을 처리하므로, 단순 재고·쿠폰 차감에는 별도의 분산 락이 필요 없다.

---

## 3. 해결책 2: 멱등성 키

### 3.1 멱등성 키 (Idempotency Key)란?

같은 요청을 여러 번 보내도 **한 번만 처리하고 동일한 결과를 돌려주도록 보장하는 고유 키**다. 네트워크 타임아웃 후 클라이언트가 안전하게 재시도하려면 필수다.

**클라이언트 측:**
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

### 3.2 실무형 멱등성 구현 (계층 분리 + 소유 토큰 삭제 + 페이로드 검증)

실무에서는 Controller가 직접 Redis를 건드리지 않고, 전용 `IdempotencyOrderFacade`에서 아래 세 가지를 반드시 지킨다.

1. **사용자별 키 격리**: `idempotency:{userId}:{key}`로 네임스페이스를 나눠 다른 사용자가 키를 추측·재사용하지 못하게 막는다.
2. **요청 페이로드 해시 검증**: 같은 키로 다른 상품이나 금액을 보내는 클라이언트 버그를 `422 Unprocessable Entity` / `409 Conflict`로 차단한다.
3. **소유 토큰 기반 안전한 해제**: 처리 시간이 `processing` TTL(30초)을 넘겨 만료된 뒤 `finally`가 실행되더라도, **다른 요청이 새로 잡은 락을 지우지 않도록** Lua 스크립트로 토큰 일치 여부를 확인한 뒤 삭제한다.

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

Controller는 헤더와 인증 사용자 ID를 그대로 위임하기만 한다.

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

> **결제·정산처럼 유실이 절대 안 되는 도메인이라면?**
>
> Redis가 장애나 재시작으로 날아가도 멱등성을 유지해야 한다면, Redis 대신 **RDB `idempotency_keys(user_id, idempotency_key)` UNIQUE 제약조건**이나 **AWS DynamoDB Conditional Write**를 저장소로 둔다. 주문 INSERT와 멱등성 키 INSERT를 같은 DB 트랜잭션으로 묶으면 유실 가능성을 0으로 줄인다.

### 3.3 멱등성 키 vs 분산 락

| 구분 | 멱등성 키 | 분산 락 |
|------|----------|--------|
| **목적** | 동일 요청의 중복 처리 방지 | 서로 다른 요청의 동시 실행 직렬화 |
| **방식** | 요청 키 + 결과 저장 | 락 획득/해제 |
| **복잡도** | 낮음 | 중간 |
| **적합한 상황** | 주문 생성, 결제 재시도 | 캐시 스탬피드, 배치 중복 방지, 외부 PG 직렬화 |

---

## 4. 분산 락이 필요한 경우

### 4.1 언제 분산 락이 필요한가?

대부분의 일반 주문·재고 시나리오에서 분산 락은 **오버엔지니어링**이다.

| 문제 | 분산 락 필요? | 더 나은 대안 |
|------|:------------:|-------------|
| 재고 과잉 판매 | ❌ | 원자적 UPDATE |
| 쿠폰 중복 사용 | ❌ | 원자적 UPDATE |
| 중복 주문 (따닥) | ❌ | 멱등성 키 |
| **캐시 스탬피드** | ✅ | Singleflight / 분산 락 |
| **배치 중복 실행** | ✅ | ShedLock / K8s CronJob / 분산 락 |
| **외부 API 직렬화** | ✅ | 분산 락 |

### 4.2 캐시 스탬피드 방지 (DTO 캐싱 + 안전한 락 해제)

인기 상품 캐시가 만료되는 순간 수백~수천 요청이 동시에 DB로 쏟아지는 현상(Cache Stampede)을 막는다. 이때 아래 세 가지를 반드시 지킨다.

- JPA 엔티티(`Product`)가 아니라 직렬화 안전한 **DTO(`ProductResponse`)**를 캐싱한다.
- `lock.unlock()` 전에 `lock.isHeldByCurrentThread`를 확인해 만료 후 `IllegalMonitorStateException`을 방지한다.
- 락을 못 잡은 요청은 `!!`로 NPE를 내지 않고, 짧은 대기 루프 뒤에도 캐시가 비어 있으면 안전하게 fallback한다.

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

### 4.3 배치 중복 실행 방지 (Watch Dog 활용 vs ShedLock)

여러 서버 인스턴스가 동시에 `@Scheduled`를 실행하는 문제다. Redisson의 **Watch Dog 자동 연장**을 쓰려면 `leaseTime`을 명시하지 않는 오버로드(`tryLock(waitTime, unit)`)를 호출해야 한다. (`leaseTime`을 직접 넘기면 Watch Dog가 꺼진다.)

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

> **실무 팁 — 단순 `@Scheduled` 중복 방지는 ShedLock이 더 가볍다**
>
> 스케줄러 중복 실행만 막는 목적이라면 Redisson 대신 **ShedLock**(`@SchedulerLock`)을 붙이거나, 인프라 레벨에서 **Kubernetes CronJob(`concurrencyPolicy: Forbid`)** / **AWS EventBridge Scheduler**로 실행 주체를 하나로 고정하는 편이 훨씬 단순하다.

### 4.4 외부 API 직렬화 제약

```kotlin
@DistributedLock(key = "'payment:' + #userId")
fun processPayment(userId: Long, amount: Long) {
    paymentGateway.charge(userId, amount)
}
```

---

## 5. 분산 락 심화와 실무 함정

### 5.1 Redis / Valkey에서의 분산 락 동작 원리

#### Redisson의 Lua 스크립트 (락 획득)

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

#### Watch Dog 자동 연장

```
┌─────────────────────────────────────────────────────────┐
│  Redisson Watch Dog (백그라운드 타이머)                    │
│                                                         │
│  leaseTime을 생략(또는 -1)하면 자동 활성화 (기본 30초)      │
│  락 보유 중 lockWatchdogTimeout/3 (10초)마다 TTL 갱신     │
│                                                         │
│  [비즈니스 로직 10초 경과] → TTL 30초로 갱신                │
│  [비즈니스 로직 20초 경과] → TTL 30초로 갱신                │
│  [비즈니스 로직 완료] → 락 해제                            │
└─────────────────────────────────────────────────────────┘
```

### 5.2 실무 최다 사고: 트랜잭션과 분산 락의 경계 역전

`@Transactional` 메서드 안에서 분산 락을 잡고 해제하면 **치명적인 정합성 버그**가 생긴다.

```
❌ 잘못된 순서 (@Transactional 내부에서 락 획득·해제)

스레드 A: [TX 시작] → [락 획득] → [재고 10→9 UPDATE] → [락 해제] ──(커밋 직전!)──▶ [TX COMMIT]
스레드 B:                                              [락 획득] → [재고 10 조회!] ❌

✅ 올바른 순서 (락 범위가 트랜잭션을 감싼다)

스레드 A: [락 획득] → [TX 시작] → [재고 10→9 UPDATE] → [TX COMMIT] → [락 해제]
스레드 B:                                                           [락 획득] → [재고 9 조회] ✅
```

반드시 **락 획득 → 트랜잭션 시작 → 커밋 → 락 해제** 순서가 되도록 `Facade`와 `Service`를 분리하거나 `TransactionTemplate`을 사용한다.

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

### 5.3 Java 21 / 25 Virtual Threads 시대의 동시성 주의점

Spring Boot 4에서 `spring.threads.virtual.enabled=true`를 켜면 요청마다 경량 Virtual Thread가 붙는다. 이때 기존 습관대로 동시성 코드를 짜면 의외의 병목이 생긴다.

- **Java 21의 `synchronized` 피닝(Pinning) 문제**: `synchronized` 블록 안에서 DB 쿼리, Redis I/O, `Thread.sleep()`을 호출하면 Virtual Thread가 OS Carrier Thread를 점유한 채 풀지 못한다(피닝). 동시 요청이 몰리면 전체 처리량이 급락하므로 로컬 락이 필요하면 `ReentrantLock`을 사용한다.
- **Java 24 / 25 LTS의 변화 (JEP 491)**: Java 24에서 JEP 491(*Synchronize Virtual Threads without Pinning*)이 정식 반영해 `synchronized` 블록 내부 블로킹 시 피닝 문제가 해소했다. 다만 팀 런타임이 Java 21 LTS라면 여전히 `ReentrantLock` 원칙을 지켜야 한다.
- **Redisson과 DB 커넥션 풀**: Virtual Threads로 수천 요청을 동시에 받더라도 HikariCP 커넥션 풀(예: 10~30개)이 한계선이다. 락 대기 시간(`waitTime`)을 길게 잡으면 스레드 대신 **응답 지연과 타임아웃**이 누적하므로, 락 대기 상한을 짧게 두고 빠르게 실패(`409` / `429`)시키는 설계가 중요하다.

### 5.4 락 전략 선택 가이드

| 구분 | 낙관적 락 | 비관적 락 | 분산 락 |
|------|----------|----------|---------|
| **방식** | 버전 체크 후 충돌 시 실패 | `SELECT FOR UPDATE` | Redis / Valkey / DynamoDB |
| **충돌 처리** | 애플리케이션 재시도 | DB 대기열 관리 | 외부 저장소 관리 |
| **구현** | `@Version` | `@Lock(PESSIMISTIC_WRITE)` | Redisson / ShedLock |

#### 의사결정 플로우

```
                        시작
                          │
                          ▼
                  ┌───────────────┐
                  │ 충돌이 자주    │
                  │ 발생하는가?    │
                  └───────────────┘
                     │         │
                  아니오        예
                     │         │
                     ▼         ▼
              ┌──────────┐  ┌───────────────┐
              │ 낙관적 락 │  │ 락 보유 시간이  │
              │   사용    │  │ 긴가? (>100ms) │
              └──────────┘  └───────────────┘
                               │         │
                            아니오        예
                               │         │
                               ▼         ▼
                        ┌──────────┐  ┌──────────┐
                        │ 비관적 락 │  │ 분산 락  │
                        │   사용   │  │   사용   │
                        └──────────┘  └──────────┘
```

#### 서비스별 실무 권장

| 서비스 | 권장 방식 | 이유 |
|--------|----------|------|
| 게시글 수정 | 낙관적 락 | 동시 수정이 드묾 |
| 좋아요 카운트 | 원자적 UPDATE / Redis 증가 | 정확도보다 처리량 우선 |
| **재고 차감** | **원자적 UPDATE** | 단일 쿼리 + DB Row Lock으로 해결 |
| **중복 주문 방지** | **멱등성 키** | 가볍고 재시도에 안전 |
| **캐시 갱신** | **분산 락** | 스탬피드 방지 |
| **배치 작업** | **ShedLock / K8s CronJob** | 다중 인스턴스 중복 실행 차단 |

### 5.5 실무에서는? 오픈소스 직접 운영 vs 클라우드·상용 매니지드

로컬과 초기 단계에서는 Docker Compose + 오픈소스로 충분하지만, 실제 프로덕션에서는 운영 인력 대비 비용을 따져 클라우드 매니지드나 상용 도구를 조합한다.

| 영역 | 오픈소스 직접 운영 | 클라우드·상용 매니지드 대안 | 실무 선택 기준 |
|------|------|------|------|
| **분산 락·캐시 스토어** | Self-hosted Redis / Valkey Sentinel | **AWS ElastiCache for Valkey** (Serverless 포함) | Redis 라이선스 변경 이후 신규 구축은 Valkey 비중이 높다. 패치·페일오버를 직접 감당할 SRE가 없다면 ElastiCache가 훨씬 저렴하다. |
| **초고트래픽 멱등성 키** | Redis / RDB UNIQUE 테이블 | **AWS DynamoDB Conditional Writes** (`attribute_not_exists(pk)`) + TTL | 초당 수만 건 이상 쓰기가 몰리거나 영속성·자동 TTL 만료가 동시에 필요할 때 클러스터 관리 없이 쓴다. |
| **배치 중복 실행** | Redisson 분산 락 / ShedLock | **AWS EventBridge Scheduler**, **K8s CronJob(`Forbid`)** | 앱 코드에서 락 관리 자체를 덜어내고 실행 오케스트레이션을 인프라에 위임한다. |
| **동시성 병목 관측** | Micrometer + Prometheus | **Datadog APM / Custom Metrics** | `lock.wait.time`, `lock.acquire.failed`, `idempotency.hit` 메트릭을 Datadog/Grafana 대시보드에 올려야 장애 전조(락 대기 급증)를 잡는다. |

---

## 6. 실습 및 테스트

### 6.1 k6 동시성 및 멱등성 테스트

주문 생성은 `201 Created`(재고 소진 시 `409 Conflict`)를 반환한다. 요청마다 새 UUID를 넣으면 **동시 재고 경합**을, 같은 `Idempotency-Key`를 재사용하면 **중복 주문 차단**을 검증한다.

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

실행: `k6 run k6/concurrency-test.js`

### 6.2 Redis / Valkey 락 키 확인

프로덕션 Redis/Valkey에서는 싱글 스레드를 블로킹하는 `KEYS *` 명령을 절대 쓰지 않는다. 로컬 디버깅에서도 습관적으로 `SCAN`을 쓴다.

```bash
docker exec -it marketplace-redis redis-cli
> SCAN 0 MATCH lock:* COUNT 100
> HGETALL "lock:order:user:1"
> PTTL "lock:order:user:1"
```

---

## 7. FAQ (자주 묻는 질문)

### Q1. 분산 락 없이 재고 보호가 정말 가능한가?

**A**: 가능하다. 원자적 UPDATE 한 문장만으로 충분하다.

```sql
UPDATE products SET stock = stock - 1 WHERE id = 1 AND stock >= 1
```

DB의 Row Lock이 같은 행에 대한 동시 수정을 직렬화한다.

### Q2. 원자적 UPDATE가 실패하면 어떻게 처리하는가?

**A**: 영향받은 행 수(`affected rows = 0`)를 확인해 도메인 예외를 던진다.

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

### Q3. 여러 상품을 동시에 주문할 때 데드락이 발생하는가?

**A**: 주문 항목을 `productId` 오름차순으로 정렬해 UPDATE(또는 비관적 락 획득)하면 교차 주문 데드락을 방지한다.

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

### Q4. 멱등성 키는 누가 생성하는가?

**A**: 일반적으로 **클라이언트**가 생성한다. 사용자가 결제/주문 버튼을 누르는 시점에 UUID를 만들고, 네트워크 오류로 재시도할 때 동일한 키를 헤더에 다시 실어 보낸다.

### Q5. 언제 분산 락을 써야 하는가?

**A**: 아래 기준으로 판단한다.

| 분산 락 사용 | 분산 락 불필요 |
|-------------|--------------|
| 캐시 스탬피드 방지 | 재고 차감 (원자적 UPDATE) |
| 다중 인스턴스 배치 중복 방지 (또는 ShedLock) | 쿠폰 사용 (원자적 UPDATE) |
| 외부 PG·제휴 API 직렬화 | 중복 주문 방지 (멱등성 키) |

**판단 기준**: "원자적 UPDATE나 멱등성 키로 해결할 수 있는가?" → 해결할 수 있다면 분산 락은 쓰지 않는다.

---

## 정리

### 핵심 요약

| 문제 | 해결책 | 핵심 포인트 |
|-----|--------|------|
| **재고 과잉 판매** | **Atomic Update** | `UPDATE WHERE stock >= qty` + `@Modifying(clearAutomatically, flushAutomatically)` |
| **쿠폰 중복 사용** | **Atomic Update** | `UPDATE WHERE used = false` 조건부 갱신 |
| **중복 주문 (따닥)** | **멱등성 키** | `userId` 스코프 + 페이로드 해시 + Lua 소유 토큰 해제 |
| **캐시 스탬피드** | **분산 락** | DTO 캐싱 + `isHeldByCurrentThread` 안전 해제 |
| **배치 중복 실행** | **ShedLock / CronJob / 분산 락** | `leaseTime` 생략 시 Watch Dog 자동 연장 |

### Quick Checklist

- [ ] 재고·쿠폰 차감에 원자적 UPDATE와 `@Modifying(clearAutomatically = true, flushAutomatically = true)`를 적용했는가?
- [ ] 여러 상품 주문 시 `productId` 오름차순 정렬로 데드락을 방지했는가?
- [ ] 멱등성 키에 사용자 스코프, 페이로드 해시 검증, 소유 토큰 기반 락 해제를 구현했는가?
- [ ] 분산 락이 `@Transactional` 바깥에서 획득하고 커밋 완료 뒤 해제하는가?
- [ ] `lock.unlock()` 전에 `lock.isHeldByCurrentThread`를 확인하는가?
- [ ] Redis/Valkey 디버깅 시 `KEYS` 대신 `SCAN`을 사용하는가?

---

다음 편에서는 **캐싱 전략과 Redis / Valkey 활용**을 다룬다.

👉 [다음: 2편 - 캐싱 전략](/blog/springboot-practical-guide-2)
