---
title: "스프링부트 실무 가이드 2편: 캐싱 전략과 Redis · Valkey 활용"
description: "Spring Boot 4 기준으로 Cache-Aside DTO 캐싱, 커밋 후 무효화, Stampede·Penetration·Avalanche 방어, Valkey/ElastiCache·CloudFront·Datadog 실무 전략까지 정리하는 캐싱 완벽 가이드"
pubDate: 2026-01-25T11:00:00+09:00
tags: ["Spring Boot", "Cache", "Redis", "Valkey", "Backend", "실무가이드", "캐싱"]
heroImage: "../../assets/SpringBootPracticalGuide2.png"
---

## 시리즈 네비게이션

| 이전 | 현재 | 다음 |
|:---:|:---:|:---:|
| [1편: 동시성 제어](/blog/springboot-practical-guide-1) | **2편: 캐싱 전략** | [3편: 이벤트 드리븐](/blog/springboot-practical-guide-3) |

---

## 서론

캐시는 성능을 극적으로 끌어올리는 강력한 도구지만, 설계 없이 붙이면 데이터 불일치와 메모리 장애라는 더 큰 복잡성을 끌어안게 된다. 이번 편에서는 **언제 캐시를 도입해야 하는지**, 그리고 **Spring Boot 4 + Redis / Valkey 환경에서 장애 없이 구현하는 방법**을 정리한다.

**2편에서 다루는 내용:**
- 캐시 도입 시점 판단 기준과 단계별 도입 전략
- 데이터 특성별 캐싱 전략 선택
- Cache-Aside 패턴과 DTO 캐싱, 커밋 이후(`AFTER_COMMIT`) 안전한 무효화
- 캐시 장애 패턴(Stampede, Penetration, Avalanche, Hot Key)과 버그 없는 방어 코드
- Redis 라이선스 변화 이후 Valkey 전환과 AWS ElastiCache · CloudFront · Datadog 실무 운영

### 목차

- [1. 캐시란 무엇인가?](#1-캐시란-무엇인가)
- [2. 캐시 도입 시점](#2-캐시-도입-시점)
- [3. 데이터 특성별 전략 선택](#3-데이터-특성별-전략-선택)
- [4. Cache-Aside 패턴 (Lazy Loading)](#4-cache-aside-패턴-lazy-loading)
- [5. 캐시 데이터 불일치 문제](#5-캐시-데이터-불일치-문제)
- [6. 기타 캐싱 패턴과 퇴거 정책](#6-기타-캐싱-패턴과-퇴거-정책)
- [7. 캐시 무효화 전략](#7-캐시-무효화-전략)
- [8. 캐시 문제와 해결책](#8-캐시-문제와-해결책)
- [9. 로컬 캐시 vs 분산 캐시, 그리고 Valkey · 클라우드 대안](#9-로컬-캐시-vs-분산-캐시-그리고-valkey--클라우드-대안)
- [10. 실제 프로젝트 적용 사례 (Spring Boot 4)](#10-실제-프로젝트-적용-사례-spring-boot-4)
- [11. FAQ (자주 묻는 질문)](#11-faq-자주-묻는-질문)
- [정리](#정리)

---

## 1. 캐시란 무엇인가?

자주 조회하는 데이터를 빠른 메모리 저장소에 보관해 응답 시간을 단축하고 DB 부하를 줄이는 기술이다.

### 1.1 응답 시간 비교

```
┌─────────────────────────────────────────────────────────────┐
│  저장소별 응답 시간                                           │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  DB 조회:          ~10ms   (네트워크 + 디스크 I/O)           │
│  Redis/Valkey 조회: ~1ms    (네트워크 + 메모리)              │
│  로컬 캐시(Caffeine): ~0.01ms (JVM 힙 메모리)               │
│                                                             │
│  ※ 로컬 캐시는 네트워크를 타지 않아 분산 캐시보다 약 100배 빠름 │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 캐시 효과 계산

```
QPS 1,000, DB 조회 10ms 가정:

캐시 없음:     1,000 × 10ms = 10초/초의 DB 부하
캐시 90% 히트:   100 × 10ms =  1초/초의 DB 부하 (10배 감소)
```

### 1.3 캐시 적합성 판단

| 적합한 데이터 | 부적합한 데이터 |
|--------------|----------------|
| 자주 읽히는 데이터 | 자주 변경되는 데이터 |
| 변경이 드문 데이터 | 실시간 정확성 필수 데이터 |
| 계산·집계 비용이 높은 데이터 | 사용자별 민감 데이터 |
| 다수 사용자가 공유하는 데이터 | 일회성 데이터 |

```
마켓플레이스 예시:

✅ 적합: 상품 상세, 카테고리 목록, 인기 상품 TOP 10, 서비스 설정값
❌ 부적합: 재고 수량, 결제 상태, 실시간 잔액
```

---

## 2. 캐시 도입 시점

> **핵심**: 캐시는 "있으면 좋다"가 아니라 **병목을 측정한 뒤 근거가 있을 때** 도입한다.

### 2.1 도입 신호 (이런 상황이면 검토)

```
1. DB CPU 사용률 지속 70% 이상
2. 동일 조회 쿼리가 반복 실행 (슬로우 쿼리 로그·Performance Insights 확인)
3. API 응답 시간 SLO 미달 (예: p95 > 500ms)
4. DB 커넥션 풀(HikariCP) 대기 시간 급증
5. 대규모 프로모션·이벤트 트래픽 급증 예정
```

### 2.2 SLA / SLO / SLI 용어 정리

| 용어 | 의미 | 예시 |
|------|------|------|
| **SLI** (Indicator) | 실제 측정값 | p95 응답시간 = 320ms |
| **SLO** (Objective) | 내부 목표 | p95 < 500ms |
| **SLA** (Agreement) | 외부 계약 약속 (위반 시 보상) | p95 < 1000ms |

```
목표 예시:

[응답 시간]
- p50:  100ms 이하  (요청의 50%가 100ms 이내 응답)
- p95:  500ms 이하  (요청의 95%가 500ms 이내 응답)
- p99: 1000ms 이하  (요청의 99%가 1초 이내 응답)

[가용성]
- 99.9%  → 한 달 약 43분 다운타임 허용
- 99.99% → 한 달 약 4분 다운타임 허용
```

### 2.3 도입 판단 플로우

```
                        시작
                          │
                          ▼
                  ┌───────────────┐
                  │ 응답 시간이    │
                  │ 느린가?       │
                  └───────────────┘
                     │         │
                   YES        NO
                     │         │
                     ▼         ▼
              ┌──────────┐   캐시 불필요
              │ 원인이   │   (섣부른 최적화 금지)
              │ DB인가?  │
              └──────────┘
                 │    │
               YES   NO
                 │    │
                 ▼    ▼
          ┌──────────┐  다른 병목 해결
          │ 쿼리 최적화│  (네트워크, 외부 API)
          │ 가능한가?  │
          └──────────┘
             │    │
           YES   NO
             │    │
             ▼    ▼
       인덱스/쿼리  ┌──────────┐
       튜닝 먼저    │ 읽기:쓰기 │
                   │ > 10:1?  │
                   └──────────┘
                      │    │
                    YES   NO
                      │    │
                      ▼    ▼
                 캐시 도입  DB 스케일업/샤딩 검토
```

### 2.4 도입 전 체크리스트

```
□ 현재 병목 지점을 측정했는가? (APM, 슬로우 쿼리 로그)
□ 인덱스·쿼리 최적화로 먼저 해결할 수 있는지 검토했는가?
□ 캐시 대상 데이터의 읽기/쓰기 비율을 파악했는가?
□ 데이터 불일치 허용 시간(Staleness)을 정의했는가?
□ 캐시 장애 시 DB fallback 전략(`CacheErrorHandler`)이 있는가?
□ 캐시 히트율과 퇴거 수 모니터링 계획이 있는가?
```

### 2.5 단계별 도입 전략

```
[1단계] 로컬 캐시로 시작 (Caffeine)
        - 별도 인프라 없이 즉시 적용
        - 단일 서버 또는 짧은 불일치(10~30초) 허용 시

[2단계] 분산 캐시 전환 (Valkey / Redis)
        - 다중 서버 환경
        - 서버 간 일관된 캐시 상태와 대용량 메모리 필요 시

[3단계] 다단계 캐시 구성 (L1 Caffeine + L2 Valkey/Redis + L0 CloudFront)
        - Hot Key 트래픽을 로컬과 엣지에서 흡수
        - 대규모 트래픽에서 네트워크 비용과 지연 최소화
```

---

## 3. 데이터 특성별 전략 선택

> **핵심**: 모든 데이터를 단일 전략과 단일 TTL로 묶지 말고, 변경 주기와 일관성 요구에 따라 나눈다.

### 3.1 특성별 권장 전략

| 데이터 특성 | 예시 | 권장 전략 | TTL |
|------------|------|----------|-----|
| **거의 안 변함** | 카테고리, 약관, 설정 | Read-Through + Refresh-Ahead | 1시간~1일 |
| **가끔 변함** | 상품 정보, 프로필 | Cache-Aside + 커밋 후 명시적 무효화 | 5~30분 |
| **자주 변함** | 재고, 결제 상태 | 캐시 안 함 (필요 시 10~30초 이하) | - |
| **쓰기가 많음** | 조회수, 좋아요 | Write-Behind (비동기 배치 반영) | N/A |
| **계산 비용 높음** | 통계, 랭킹, 집계 | Cache-Aside + 긴 TTL / 배치 워밍 | 5분~1시간 |

### 3.2 판단 기준

```
1. 읽기:쓰기 비율
   - 100:1 이상 → 적극 캐싱
   - 10:1 수준  → 선택적 캐싱
   - 1:1 이하   → 캐싱 효과 미미

2. 불일치 허용 범위
   - 허용 불가 (재고, 결제) → 캐시 안 함
   - 수 초 허용 → 짧은 TTL (10~30초)
   - 수 분 허용 → 일반 TTL + 명시적 무효화

3. 접근 패턴
   - Hot Data (인기 상품) → L1 로컬 캐시 + L2 분산 캐시
   - Cold Data (오래된 상품) → L2만 사용 또는 캐시 안 함

4. 계산 비용
   - PK 단건 조회 → 캐시 효과 제한적
   - 집계·정렬·다중 조인 → 캐시 효과 매우 큼
```

---

## 4. Cache-Aside 패턴 (Lazy Loading)

실무에서 가장 널리 쓰는 패턴이다. 애플리케이션이 캐시와 DB를 직접 제어한다.

### 4.1 동작 방식

```
[읽기 - Cache Hit]
Client → App → Cache (HIT) → 데이터 반환

[읽기 - Cache Miss]
Client → App → Cache (MISS) → DB 조회 → Cache 저장 → 데이터 반환

[쓰기]
Client → App → DB 저장 (COMMIT) → Cache 무효화
```

### 4.2 Entity 캐싱은 안티패턴

```kotlin
@Cacheable(value = ["products"], key = "#id")
fun getProductBadExample(id: Long): Product {
    return productRepository.findById(id).orElseThrow()
}
```

JPA Entity를 캐시에 직접 넣으면 아래 문제가 터진다.

| 문제 | 설명 |
|------|------|
| Lazy Loading 오류 | 캐시에서 꺼낸 Entity는 영속성 컨텍스트 밖이라 `LazyInitializationException` 발생 |
| 직렬화 실패 | Hibernate Proxy 객체가 JSON 직렬화 과정에서 오류 유발 |
| 불필요한 데이터 노출 | 내부 감사 필드나 연관 Entity 전체가 의도치 않게 직렬화 |
| 메모리 낭비 | 필요한 응답 필드보다 훨씬 큰 객체 그래프 저장 |
| 스키마 결합 | Entity 필드 변경 시 기존 캐시 역직렬화 실패 |

### 4.3 올바른 구현 (DTO 캐싱)

```kotlin
data class ProductCacheDto(
    val id: Long,
    val name: String,
    val price: BigDecimal,
    val status: ProductStatus,
    val categoryId: Long,
    val categoryName: String
) {
    companion object {
        fun from(product: Product): ProductCacheDto = ProductCacheDto(
            id = product.id!!,
            name = product.name,
            price = product.price,
            status = product.status,
            categoryId = product.category.id!!,
            categoryName = product.category.name
        )
    }
}
```

```kotlin
@Service
class ProductQueryService(
    private val productRepository: ProductJpaRepository
) {
    @Transactional(readOnly = true)
    @Cacheable(value = ["products"], key = "#id")
    fun getProduct(id: Long): ProductCacheDto {
        val product = productRepository.findById(id)
            .orElseThrow { BusinessException(ErrorCode.PRODUCT_NOT_FOUND) }
        return ProductCacheDto.from(product)
    }
}
```

### 4.4 DTO vs Entity 캐싱 비교

| 항목 | Entity 캐싱 | DTO 캐싱 |
|------|------------|---------|
| Lazy Loading | 오류 위험 | 안전 |
| Jackson 3 직렬화 | Proxy 문제 | 안정적 |
| 캐시 크기 | 큼 (전체 필드) | 작음 (필요한 필드만) |
| API 응답 변환 | 추가 변환 필요 | 바로 반환 가능 |
| 연관 관계 | N+1 위험 | 조회 시점에 평탄화 |

---

## 5. 캐시 데이터 불일치 문제

Cache-Aside 구조에서는 DB와 캐시가 별도 저장소이므로 경쟁 조건에 따른 불일치가 생길 수 있다.

### 5.1 케이스 1: 쓰기 후 읽기 경쟁

```
[요청 A: 상품 가격 수정]          [요청 B: 상품 조회]
         │                              │
         ├─ DB 업데이트 (1000 → 2000)   │
         │                              ├─ 캐시 조회 (HIT: 1000) ← 오래된 값
         ├─ 캐시 삭제                   │
         │                              └─ 응답: 1000원
         └─ 완료
```

DB 업데이트와 캐시 삭제 사이의 짧은 구간에 들어온 요청이 옛날 값을 읽는다.

### 5.2 케이스 2: 캐시 갱신 경쟁 조건

두 읽기 요청이 동시에 Cache Miss를 겪고, 그 사이에 쓰기 요청이 DB 수정과 캐시 삭제를 끝내는 상황이다.

```
[요청 A: 조회]                      [요청 B: 조회]
    │                                  │
    ├─ 캐시 MISS                       ├─ 캐시 MISS
    ├─ DB 조회 (1000원)                ├─ DB 조회 (1000원)
    │                                  │
    │   ← 관리자: 가격 2000원으로 수정 + 캐시 삭제 →
    │                                  │
    │                                  ├─ 캐시에 1000원 저장 ← 삭제된 캐시에 옛날 값 기록!
    ├─ 캐시에 1000원 저장               │

결과: DB는 2000원인데 TTL 만료 전까지 캐시는 1000원 유지
```

### 5.3 해결 방법과 `AFTER_COMMIT` 지연 삭제

| 방법 | 설명 | 적합한 상황 |
|------|------|------------|
| **짧은 TTL** | 불일치 창을 30초~5분으로 제한 | 대부분의 경우 (1순위 권장) |
| **커밋 후 무효화** | `AFTER_COMMIT` 이벤트로 삭제 | 트랜잭션 롤백 시 오삭제 방지 |
| **지연 이중 삭제** | 커밋 후 삭제 + 500ms 뒤 재삭제 | 케이스 2 경쟁 조건 완화 |
| **분산 락** | 캐시 갱신 시 락 획득 | 강한 일관성 필요 시 |
| **버전 키** | `product:1:v5` 형태로 키 교체 | 무중단 일괄 전환 필요 시 |

> **실무 주의 — `@Transactional` 내부에서 바로 캐시를 삭제하면 안 된다**
>
> 트랜잭션 메서드 본문에서 직접 `redisTemplate.delete()`나 지연 삭제 타이머를 걸면, DB 커밋이 아직 끝나지 않았거나 예외로 롤백된 경우에도 캐시가 삭제한다. 반드시 **`@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)`**에서 커밋 확정 후 무효화를 실행한다.

```kotlin
data class ProductUpdatedEvent(val productId: Long)

@Service
class ProductCommandService(
    private val productRepository: ProductJpaRepository,
    private val eventPublisher: ApplicationEventPublisher
) {
    @Transactional
    fun updateProduct(id: Long, request: UpdateProductRequest): ProductResponse {
        val product = productRepository.findById(id)
            .orElseThrow { BusinessException(ErrorCode.PRODUCT_NOT_FOUND) }
        product.update(request.name, request.price, request.description)
        eventPublisher.publishEvent(ProductUpdatedEvent(id))
        return ProductResponse.from(product)
    }
}

@Component
class ProductCacheInvalidationListener(
    private val stringRedisTemplate: StringRedisTemplate
) {
    private val delayedExecutor = CompletableFuture.delayedExecutor(500, TimeUnit.MILLISECONDS)

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    fun onProductUpdated(event: ProductUpdatedEvent) {
        val cacheKey = "products::${event.productId}"
        stringRedisTemplate.delete(cacheKey)
        delayedExecutor.execute {
            stringRedisTemplate.delete(cacheKey)
        }
    }
}
```

> **실무 권장**: 대부분의 조회 데이터는 **짧은 TTL + 커밋 후 1회 삭제**만으로 충분하다. 지연 이중 삭제는 실제로 읽기-쓰기 경합이 빈번한 인기 상품 등에만 선별 적용한다.

---

## 6. 기타 캐싱 패턴과 퇴거 정책

### 6.1 Read-Through

캐시 라이브러리가 Miss 시 DB 조회를 대행한다. 애플리케이션 코드는 캐시 API만 바라본다.

```kotlin
@Bean
fun categoryCache(categoryRepository: CategoryJpaRepository): LoadingCache<String, List<CategoryResponse>> =
    Caffeine.newBuilder()
        .maximumSize(100)
        .expireAfterWrite(Duration.ofHours(1))
        .build {
            categoryRepository.findAll()
                .sortedBy { it.displayOrder }
                .map { CategoryResponse.from(it) }
        }
```

### 6.2 Write-Through (`@CachePut` 주의점)

```kotlin
@CachePut(value = ["products"], key = "#result.id")
fun createProduct(request: CreateProductRequest): ProductResponse {
    val saved = productRepository.save(Product.create(request))
    return ProductResponse.from(saved)
}
```

`@CachePut`은 기본 AOP 순서상 **트랜잭션 커밋 전**에 캐시를 갱신한다. 커밋 단계에서 제약조건 위반 등으로 롤백이 나면 DB에는 없고 캐시에만 데이터가 남는다. 그래서 운영에서는 `RedisCacheManagerBuilder.transactionAware()`를 켜거나, 수정 시 `@CachePut`보다 **커밋 후 `@CacheEvict`**를 더 자주 선택한다.

| 방식 | 동작 | DB 롤백 시 |
|------|------|-----------|
| 커밋 후 무효화 (`AFTER_COMMIT` / `transactionAware`) | 캐시 삭제 → 다음 조회 시 DB 재적재 | ✅ 안전 |
| 일반 `@CachePut` | 메서드 반환 시 즉시 캐시 갱신 | ⚠️ 롤백 불일치 위험 |

### 6.3 Write-Behind (Write-Back) — `KEYS` 대신 Dirty Set / `SCAN` 사용

조회수·좋아요처럼 쓰기 빈도가 매우 높고 일시적 유실을 허용할 수 있는 데이터에 쓴다.

> **프로덕션 금지 패턴: `redisTemplate.keys("viewCount:*")`**
>
> Redis/Valkey는 싱글 스레드로 명령을 처리한다. 수십만 키가 쌓인 운영 인스턴스에서 `KEYS *`를 호출하면 수백 ms~수 초 동안 전체 요청이 멈춘다. 변경된 상품 ID만 별도 Set(`dirty:viewCount`)에 모아 `SPOP`으로 꺼내거나, 불가피하게 키를 훑어야 하면 `SCAN`을 쓴다.

```kotlin
@Service
class ProductViewService(
    private val stringRedisTemplate: StringRedisTemplate,
    private val productRepository: ProductJpaRepository
) {
    companion object {
        private const val DIRTY_SET_KEY = "dirty:product:views"
    }

    fun incrementViewCount(productId: Long) {
        stringRedisTemplate.opsForValue().increment("viewCount:$productId")
        stringRedisTemplate.opsForSet().add(DIRTY_SET_KEY, productId.toString())
    }

    @Scheduled(fixedRate = 60_000)
    fun syncViewCountsToDb() {
        while (true) {
            val dirtyIds = stringRedisTemplate.opsForSet().pop(DIRTY_SET_KEY, 100)
            if (dirtyIds.isNullOrEmpty()) break

            val updates = dirtyIds.mapNotNull { rawId ->
                val productId = rawId.toLongOrNull() ?: return@mapNotNull null
                val delta = stringRedisTemplate.opsForValue()
                    .getAndDelete("viewCount:$productId")
                    ?.toLongOrNull()
                    ?: 0L
                if (delta > 0) productId to delta else null
            }

            if (updates.isNotEmpty()) {
                productRepository.bulkUpdateViewCounts(updates)
            }
        }
    }
}
```

### 6.4 Refresh-Ahead

TTL이 만료되기 전에 백그라운드에서 미리 갱신해 사용자가 Miss 지연을 겪지 않게 한다.

```kotlin
@Bean
fun popularProductsCache(
    productRepository: ProductJpaRepository
): LoadingCache<String, List<ProductResponse>> =
    Caffeine.newBuilder()
        .maximumSize(10)
        .expireAfterWrite(Duration.ofMinutes(10))
        .refreshAfterWrite(Duration.ofMinutes(8))
        .build {
            productRepository.findByStatusOrderBySalesCountDesc(
                ProductStatus.ON_SALE,
                PageRequest.of(0, 10)
            ).map { ProductResponse.from(it) }
        }
```

### 6.5 퇴거 정책 (Eviction Policy)

| 정책 | 동작 | 적합한 상황 |
|------|------|-----------|
| **LRU** (Least Recently Used) | 가장 오래 전에 쓴 항목 제거 | 범용 캐시 |
| **LFU** (Least Frequently Used) | 사용 빈도가 가장 낮은 항목 제거 | 인기·비인기 편차가 클 때 |
| **FIFO** (First In First Out) | 먼저 들어온 항목 제거 | 접근 패턴이 균일할 때 |
| **TTL 기반** | 만료 시간이 지난 항목 제거 | 세션, 토큰, 시간 민감 데이터 |

Caffeine은 LRU와 LFU의 장점을 결합한 **W-TinyLFU** 알고리즘을 사용해 단순 LRU보다 적중률이 높다.

```kotlin
Caffeine.newBuilder()
    .maximumSize(1_000)
    .expireAfterWrite(Duration.ofMinutes(10))
    .expireAfterAccess(Duration.ofMinutes(5))
    .recordStats()
    .build<String, ProductCacheDto>()
```

> **Redis / Valkey `maxmemory-policy` 필수 확인**: 기본값은 `noeviction`(메모리가 차면 쓰기 명령마다 에러 반환)이다. 캐시 전용 인스턴스라면 반드시 `allkeys-lru` 또는 `allkeys-lfu`로 설정한다.

---

## 7. 캐시 무효화 전략

### 7.1 TTL 기반

```kotlin
redisTemplate.opsForValue().set("products::1", dto, Duration.ofMinutes(10))
```

### 7.2 명시적 무효화

```kotlin
@CacheEvict(value = ["products"], key = "#id")
fun evictProduct(id: Long) {}

@CacheEvict(value = ["products"], allEntries = true)
fun evictAllProducts() {}

@Caching(
    evict = [
        CacheEvict(value = ["products"], key = "#id"),
        CacheEvict(value = ["popularProducts"], allEntries = true)
    ]
)
fun evictProductAndRanking(id: Long) {}
```

| 방식 | 동작 | 주의점 |
|------|------|--------|
| `key = "#id"` | 특정 키 1개만 삭제 | 개별 상품·프로필에 적합 |
| `allEntries = true` | 캐시 네임스페이스 전체 삭제 | Redis에서 키가 수만 개면 `KEYS`/`DEL` 스파이크 유발 → 소규모 목록/집계 캐시에만 사용 |

---

## 8. 캐시 문제와 해결책

### 8.1 Cache Stampede (Thundering Herd)

**문제**: 인기 키의 TTL이 만료하는 순간 수많은 요청이 동시에 DB를 두드린다.

```
TTL 만료 시점
     │
     ├── Request 1 → Cache Miss → DB 조회
     ├── Request 2 → Cache Miss → DB 조회  ← DB 부하 급증
     ├── Request 3 → Cache Miss → DB 조회
     └── ...
```

**해결책: 소유 토큰 검증 + 최대 재시도 제한을 둔 분산 락**

단순 `delete(lockKey)`는 락 TTL 만료 뒤 남의 락을 지울 수 있고, 무한 재귀 호출은 `StackOverflowError` 위험이 있다. 아래처럼 **Lua 소유 토큰 해제**와 **유한 재시도 루프**로 안전하게 구현한다.

```kotlin
@Service
class StampedeSafeProductCacheService(
    private val productRepository: ProductJpaRepository,
    private val redisTemplate: RedisTemplate<String, Any>,
    private val stringRedisTemplate: StringRedisTemplate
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

    fun getProduct(id: Long): ProductCacheDto {
        val cacheKey = "products::$id"
        findCached(cacheKey)?.let { return it }

        val lockKey = "lock:products:$id"
        val lockToken = UUID.randomUUID().toString()
        val acquired = stringRedisTemplate.opsForValue()
            .setIfAbsent(lockKey, lockToken, Duration.ofSeconds(5))

        if (acquired == true) {
            return try {
                findCached(cacheKey)?.let { return it }
                loadAndCache(id, cacheKey)
            } finally {
                stringRedisTemplate.execute(RELEASE_LOCK_SCRIPT, listOf(lockKey), lockToken)
            }
        }

        repeat(3) {
            Thread.sleep(50)
            findCached(cacheKey)?.let { return it }
        }

        return loadFromDb(id)
    }

    private fun findCached(cacheKey: String): ProductCacheDto? =
        redisTemplate.opsForValue().get(cacheKey) as? ProductCacheDto

    private fun loadAndCache(id: Long, cacheKey: String): ProductCacheDto {
        val dto = loadFromDb(id)
        redisTemplate.opsForValue().set(cacheKey, dto, Duration.ofMinutes(10))
        return dto
    }

    private fun loadFromDb(id: Long): ProductCacheDto {
        val product = productRepository.findById(id)
            .orElseThrow { BusinessException(ErrorCode.PRODUCT_NOT_FOUND) }
        return ProductCacheDto.from(product)
    }
}
```

### 8.2 Cache Penetration

**문제**: 존재하지 않는 ID(`id = -1`, 무작위 UUID 등)로 반복 조회하면 매번 Cache Miss가 나 DB로 직행한다.

**해결책 1 — 짧은 TTL의 Null(Empty) 캐싱:**

```kotlin
fun getProductSafe(id: Long): ProductCacheDto? {
    val cacheKey = "products::$id"
    val emptyKey = "$cacheKey:empty"

    if (stringRedisTemplate.hasKey(emptyKey) == true) {
        return null
    }

    (redisTemplate.opsForValue().get(cacheKey) as? ProductCacheDto)?.let { return it }

    val product = productRepository.findById(id).orElse(null)
    if (product == null) {
        stringRedisTemplate.opsForValue().set(emptyKey, "1", Duration.ofMinutes(1))
        return null
    }

    val dto = ProductCacheDto.from(product)
    redisTemplate.opsForValue().set(cacheKey, dto, Duration.ofMinutes(10))
    return dto
}
```

**해결책 2 — Bloom Filter 조합 (랜덤 ID 대량 공격 방어):**

공격자가 매번 다른 없는 ID를 수십만 건씩 보내면 Empty 마커만으로도 Redis 메모리가 차오른다. ID 집합이 예측 가능하고 규모가 크다면, DB 조회 앞단에 **Bloom Filter**(Guava 또는 Valkey/Redis Bloom 모듈)를 두어 "존재할 수 없는 키"를 메모리 수 MB 수준에서 즉시 걸러낸다.

### 8.3 Cache Avalanche

**문제**: 같은 시점에 적재한 대량의 캐시 키가 동시에 만료하면서 DB 부하가 한꺼번에 쏠린다.

**해결책: 초 단위 ±20% TTL Jitter**

분(minute) 단위로 버림(`toLong()`)하면 분산 폭이 뭉개지고, `Random.nextDouble()`만 쓰면 양수 방향만 추가한다. **초(seconds) 단위로 `Random.nextDouble(-0.2, 0.2)`를 곱해** 정확히 ±20%(예: 10분 기준 `480초 ~ 720초`)로 흩뿌린다.

```kotlin
fun cacheWithJitter(key: String, value: Any, baseTtl: Duration) {
    val baseSeconds = baseTtl.seconds
    val jitterRatio = Random.nextDouble(-0.2, 0.2)
    val jitteredSeconds = (baseSeconds * (1.0 + jitterRatio)).toLong().coerceAtLeast(1L)
    redisTemplate.opsForValue().set(key, value, Duration.ofSeconds(jitteredSeconds))
}
```

### 8.4 Hot Key 문제와 L1 + L2 다단계 캐시

**문제**: 특정 인기 상품이나 메인 배너 키 하나에 초당 수만 요청이 몰리면 Redis/Valkey 단일 샤드 CPU가 포화한다.

**해결책: L1(Caffeine) + L2(Valkey/Redis) + Pub/Sub 무효화 전파**

L1 로컬 캐시가 트래픽 대부분을 흡수하고, 상품이 수정되면 Redis/Valkey Pub/Sub 채널로 모든 Pod의 L1을 즉시 비운다.

```kotlin
@Service
class MultiLevelPopularProductCache(
    private val redisTemplate: RedisTemplate<String, Any>,
    private val stringRedisTemplate: StringRedisTemplate,
    private val productRepository: ProductJpaRepository
) {
    companion object {
        const val INVALIDATION_CHANNEL = "cache:evict:l1"
        private const val CACHE_KEY = "popularProducts::top10"
    }

    private val localCache: Cache<String, List<ProductResponse>> = Caffeine.newBuilder()
        .maximumSize(100)
        .expireAfterWrite(Duration.ofSeconds(30))
        .recordStats()
        .build()

    fun getPopularProducts(): List<ProductResponse> {
        localCache.getIfPresent(CACHE_KEY)?.let { return it }

        val fromL2 = redisTemplate.opsForValue().get(CACHE_KEY) as? List<ProductResponse>
        if (fromL2 != null) {
            localCache.put(CACHE_KEY, fromL2)
            return fromL2
        }

        val loaded = productRepository.findByStatusOrderBySalesCountDesc(
            ProductStatus.ON_SALE,
            PageRequest.of(0, 10)
        ).map { ProductResponse.from(it) }

        redisTemplate.opsForValue().set(CACHE_KEY, loaded, Duration.ofMinutes(10))
        localCache.put(CACHE_KEY, loaded)
        return loaded
    }

    fun evictAcrossAllPods() {
        redisTemplate.delete(CACHE_KEY)
        stringRedisTemplate.convertAndSend(INVALIDATION_CHANNEL, CACHE_KEY)
    }

    fun onInvalidationMessage(evictedKey: String) {
        localCache.invalidate(evictedKey)
    }
}
```

---

## 9. 로컬 캐시 vs 분산 캐시, 그리고 Valkey · 클라우드 대안

### 9.1 로컬 캐시 vs 분산 캐시 비교

| 항목 | 로컬 캐시 (Caffeine) | 분산 캐시 (Valkey / Redis) |
|------|---------------------|--------------------------|
| **속도** | ~0.01ms | ~1ms |
| **용량** | JVM 힙 크기 제한 | 수십~수백 GB (클러스터 확장) |
| **일관성** | Pod별 독립 (Pub/Sub 보완 필요) | 중앙 공유로 일관성 높음 |
| **장애 영향** | 해당 Pod만 영향 | 전체 서비스 영향 (`CacheErrorHandler` 필수) |

### 9.2 Redis 라이선스 변화와 Valkey 전환

2024년 Redis가 오픈소스 BSD 라이선스를 소스 공개 라이선스(RSALv2/SSPL)로 변경한 이후, Linux Foundation 주도로 Redis 7.2에서 포크한 **Valkey**가 오픈소스 및 클라우드 생태계의 새 주류로 자리 잡았다.

- **코드 호환성 100%**: RESP 프로토콜이 호환하므로 Spring Data Redis, Lettuce, Redisson 코드를 한 줄도 고치지 않고 서버만 Valkey로 교체한다.
- **클라우드 비용 우위**: AWS ElastiCache for Valkey는 동일 사양 Redis 엔진 대비 약 20~33% 저렴한 가격으로 제공한다.

### 9.3 실무에서는? 오픈소스 직접 운영 vs 클라우드·상용 매니지드

| 영역 | 오픈소스 직접 운영 | 클라우드·상용 매니지드 대안 | 실무 선택 기준 |
|------|------|------|------|
| **분산 캐시 엔진** | Self-hosted Valkey / Redis Cluster | **AWS ElastiCache for Valkey** (노드형 / Serverless) | 패치·페일오버·샤딩 리밸런싱을 감당할 인프라 전담 인력이 없다면 ElastiCache가 운영 비용 면에서 유리하다. 트래픽 변동이 크면 Serverless 옵션으로 유휴 비용을 줄인다. |
| **API·정적 응답 캐싱** | 앱 레벨 Redis 캐싱 | **Amazon CloudFront** (`Cache-Control`, `Stale-While-Revalidate`) | 모든 사용자가 같은 결과를 보는 상품 카탈로그·공지·이미지 응답은 앱 Redis까지 오기 전에 **엣지(CDN)에서 차단**하는 편이 훨씬 싸고 빠르다. |
| **캐시 관측성** | Micrometer + Prometheus + Grafana | **Datadog (Redis / ElastiCache Integration)** | 히트율(`cache.gets`), 메모리 퇴거(`evicted_keys`), 단편화(`mem_fragmentation_ratio`), 커맨드 지연(p99)을 모니터링해 캐시 효율 저하나 OOM 직전 상태를 조기 탐지한다. |

---

## 10. 실제 프로젝트 적용 사례 (Spring Boot 4)

### 10.1 Spring Boot 4 설정 (`application.yml`)

Spring Boot 4에서는 `spring.redis.*`가 제거되었으므로 반드시 `spring.data.redis.*`를 사용한다.

```yaml
spring:
  data:
    redis:
      host: ${REDIS_HOST:localhost}
      port: ${REDIS_PORT:6379}
      timeout: 2s
      lettuce:
        shutdown-timeout: 100ms
```

### 10.2 로컬(Caffeine) vs 운영(Redis/Valkey) `CacheConfig` + 장애 격리

`@Cacheable`을 쓰는 서비스에서 Redis/Valkey가 순간 끊어졌을 때 500 에러가 퍼지지 않게 하려면, **`CachingConfigurer.errorHandler()`**를 반드시 등록한다.

```kotlin
@Configuration
@EnableCaching
@Profile("local")
class LocalCacheConfig {

    @Bean
    fun cacheManager(): CacheManager =
        CaffeineCacheManager("popularProducts", "categories", "products").apply {
            setCaffeine(
                Caffeine.newBuilder()
                    .expireAfterWrite(10, TimeUnit.MINUTES)
                    .maximumSize(1_000)
                    .recordStats()
            )
        }
}
```

```kotlin
@Configuration
@EnableCaching
@Profile("!local")
class RedisCacheConfig : CachingConfigurer {

    private val log = LoggerFactory.getLogger(javaClass)

    @Bean
    fun cacheManager(connectionFactory: RedisConnectionFactory): RedisCacheManager {
        val serializer = RedisSerializationContext.SerializationPair.fromSerializer(
            GenericJacksonJsonRedisSerializer.builder().build()
        )
        val defaultConfig = RedisCacheConfiguration.defaultCacheConfig()
            .entryTtl(Duration.ofMinutes(10))
            .serializeValuesWith(serializer)
            .disableCachingNullValues()

        val perCacheConfig = mapOf(
            "categories" to defaultConfig.entryTtl(Duration.ofHours(1)),
            "popularProducts" to defaultConfig.entryTtl(Duration.ofMinutes(5)),
            "products" to defaultConfig.entryTtl(Duration.ofMinutes(10))
        )

        return RedisCacheManager.builder(connectionFactory)
            .cacheDefaults(defaultConfig)
            .withInitialCacheConfigurations(perCacheConfig)
            .transactionAware()
            .build()
    }

    override fun errorHandler(): CacheErrorHandler = object : CacheErrorHandler {
        override fun handleCacheGetError(ex: RuntimeException, cache: Cache, key: Any) {
            log.warn("Cache GET failed [cache={}, key={}]: {}", cache.name, key, ex.message)
        }

        override fun handleCachePutError(ex: RuntimeException, cache: Cache, key: Any, value: Any?) {
            log.warn("Cache PUT failed [cache={}, key={}]: {}", cache.name, key, ex.message)
        }

        override fun handleCacheEvictError(ex: RuntimeException, cache: Cache, key: Any) {
            log.warn("Cache EVICT failed [cache={}, key={}]: {}", cache.name, key, ex.message)
        }

        override fun handleCacheClearError(ex: RuntimeException, cache: Cache) {
            log.warn("Cache CLEAR failed [cache={}]: {}", cache.name, ex.message)
        }
    }
}
```

### 10.3 카테고리 및 인기 상품 적용

```kotlin
@Service
class CategoryService(
    private val categoryJpaRepository: CategoryJpaRepository
) {
    @Transactional(readOnly = true)
    @Cacheable(value = ["categories"], key = "'all'")
    fun getAllCategories(): List<CategoryResponse> =
        categoryJpaRepository.findAll()
            .sortedBy { it.displayOrder }
            .map { CategoryResponse.from(it) }

    @Transactional
    @CacheEvict(value = ["categories"], allEntries = true)
    fun createCategory(req: CreateCategoryRequest): CategoryResponse {
        val saved = categoryJpaRepository.save(Category(name = req.name, displayOrder = req.displayOrder))
        return CategoryResponse.from(saved)
    }
}
```

`RedisCacheManager`에 `.transactionAware()`를 켜 두면, `@Transactional` 메서드의 `@CacheEvict`가 커밋 시점에 맞춰 안전하게 동작한다.

---

## 11. FAQ (자주 묻는 질문)

### Q1. 캐시 도입 전 무엇을 먼저 해야 하는가?

현재 병목을 측정한다. APM(Datadog, Pinpoint 등)이나 슬로우 쿼리 로그로 원인을 파악한 뒤, 인덱스·쿼리 튜닝으로 해결할 수 있는지 먼저 검토한다.

### Q2. Entity를 캐싱하면 왜 안 되는가?

`LazyInitializationException`, Hibernate Proxy 직렬화 실패, 불필요한 연관 데이터 노출, 메모리 낭비, 스키마 변경 시 역직렬화 깨짐이 발생한다. 반드시 전용 DTO로 변환해 캐싱한다.

### Q3. TTL은 어떻게 설정하는가?

비즈니스가 허용하는 최대 지연(Staleness)을 기준으로 잡는다.
- 거의 안 변함(카테고리·설정): 1시간 ~ 1일
- 가끔 변함(상품 상세·프로필): 5분 ~ 30분
- 자주 변함(재고·결제 상태): 캐싱하지 않음

### Q4. 캐시 무효화가 실패하면 어떻게 대응하는가?

세 겹의 안전망을 둔다.
1. 짧은 TTL(최종 자동 복구 안전망)
2. 커밋 후(`AFTER_COMMIT`) 삭제 + 필요 시 지연 이중 삭제
3. `CacheErrorHandler` 로깅 + 알람으로 무효화 실패 조기 감지

### Q5. `@Cacheable`을 쓸 때 Redis가 죽으면 서비스 전체가 500 에러를 뱉는가?

기본 설정에서는 예외가 그대로 전파해 500 에러가 난다. 10.2절처럼 **`CachingConfigurer.errorHandler()`**를 구현해 예외를 삼키고 경고 로그만 남기면, 자동으로 원본 메서드(DB 조회)로 fallback한다. (단, DB로 트래픽이 몰릴 수 있으므로 4편의 Circuit Breaker / Rate Limiter와 함께 조합한다.)

### Q6. 재고 같은 실시간 데이터도 캐싱해야 하는가?

아니다. 실시간 정확성이 필수인 데이터는 캐싱하지 않고 1편에서 다룬 **원자적 UPDATE**로 DB에서 직접 처리한다.

---

## 정리

### 데이터 특성별 전략

| 데이터 특성 | 권장 전략 | TTL | 예시 |
|------------|----------|-----|------|
| **거의 안 변함** | Read-Through + Refresh-Ahead | 1시간~1일 | 카테고리, 설정 |
| **가끔 변함** | Cache-Aside + `AFTER_COMMIT` 무효화 | 5~30분 | 상품 상세 |
| **자주 변함** | 캐시 안 함 | - | 재고, 결제 상태 |
| **쓰기 많음** | Write-Behind (Dirty Set / `SCAN`) | 배치 | 조회수, 좋아요 |
| **계산 비용 높음** | Cache-Aside + 긴 TTL / L1+L2 | 5분~1시간 | 랭킹, 통계 |

### 문제별 해결책

| 문제 | 핵심 해결책 |
|------|--------|
| **Cache Stampede** | Lua 소유 토큰 분산 락 + 유한 재시도 루프 |
| **Cache Penetration** | 짧은 Null 캐싱 + Bloom Filter |
| **Cache Avalanche** | 초 단위 ±20% TTL Jitter |
| **Hot Key** | L1(Caffeine) + L2(Valkey/Redis) + Pub/Sub 무효화 / CloudFront |
| **데이터 불일치** | 짧은 TTL + `AFTER_COMMIT` 무효화 / 지연 이중 삭제 |
| **캐시 서버 장애** | `CacheErrorHandler`로 DB fallback |

### Quick Checklist

- [ ] 인덱스·쿼리 최적화로 해결할 수 없는 병목인지 먼저 측정했는가?
- [ ] JPA Entity가 아니라 DTO로 캐싱하는가?
- [ ] 운영 Redis/Valkey에서 `KEYS` 대신 `SCAN` 또는 Dirty Set을 쓰는가?
- [ ] 캐시 무효화가 트랜잭션 커밋 이후(`transactionAware()` / `AFTER_COMMIT`) 실행하는가?
- [ ] Stampede 방어 락에 소유 토큰 검증과 최대 재시도 상한이 있는가?
- [ ] TTL Jitter가 초 단위 ±비율로 고르게 분산하는가?
- [ ] `CacheErrorHandler`로 Redis/Valkey 장애 시 DB fallback을 보장하는가?
- [ ] `maxmemory-policy`를 `allkeys-lru` / `allkeys-lfu`로 설정하고 히트율·퇴거 수를 모니터링하는가?

---

다음 편에서는 **이벤트 드리븐 아키텍처와 Kafka 4.0(KRaft) · Outbox 패턴**을 다룬다.

👉 [다음: 3편 - 이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
