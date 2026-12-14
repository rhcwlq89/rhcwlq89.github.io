---
title: "Spring Boot Practical Guide Part 2: Caching Strategy with Redis & Valkey"
description: "A production Spring Boot 4 caching guide covering Cache-Aside DTOs, after-commit invalidation, Stampede/Penetration/Avalanche defense, Valkey, AWS ElastiCache, CloudFront, and Datadog"
pubDate: "2026-01-25T11:00:00+09:00"
lang: en
tags: ["Spring Boot", "Cache", "Redis", "Valkey", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide2.png"
---

## Series Navigation

| Previous | Current | Next |
|:---:|:---:|:---:|
| [Part 1: Concurrency Control](/en/blog/springboot-practical-guide-1) | **Part 2: Caching Strategy** | [Part 3: Event-Driven](/en/blog/springboot-practical-guide-3) |

---

## Introduction

Caching can multiply throughput overnight, but adding it without discipline introduces stale data and memory outages that are harder to debug than slow SQL. This guide explains **when to introduce caching** and **how to implement it safely on Spring Boot 4 with Redis or Valkey**.

**What Part 2 covers:**
- Deciding when caching is actually warranted and rolling it out in stages
- Choosing caching strategies by data volatility and access pattern
- Cache-Aside with DTOs and safe `AFTER_COMMIT` invalidation
- Production-safe defenses against Stampede, Penetration, Avalanche, and Hot Keys
- Moving to Valkey after Redis's license change, plus AWS ElastiCache, CloudFront, and Datadog in production

### Table of Contents

- [1. What Is Caching?](#1-what-is-caching)
- [2. When to Introduce Caching](#2-when-to-introduce-caching)
- [3. Choosing a Strategy by Data Characteristics](#3-choosing-a-strategy-by-data-characteristics)
- [4. Cache-Aside Pattern (Lazy Loading)](#4-cache-aside-pattern-lazy-loading)
- [5. Cache Consistency Issues](#5-cache-consistency-issues)
- [6. Other Caching Patterns and Eviction Policies](#6-other-caching-patterns-and-eviction-policies)
- [7. Cache Invalidation Strategies](#7-cache-invalidation-strategies)
- [8. Classic Cache Failure Modes and Fixes](#8-classic-cache-failure-modes-and-fixes)
- [9. Local vs. Distributed Cache, Valkey, and Cloud Alternatives](#9-local-vs-distributed-cache-valkey-and-cloud-alternatives)
- [10. Real-World Spring Boot 4 Configuration](#10-real-world-spring-boot-4-configuration)
- [11. FAQ (Frequently Asked Questions)](#11-faq-frequently-asked-questions)
- [Summary](#summary)

---

## 1. What Is Caching?

Caching stores frequently accessed data in fast memory to cut latency and offload database queries.

### 1.1 Latency Comparison

```
┌─────────────────────────────────────────────────────────────┐
│  Typical Read Latency                                        │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  Database:          ~10ms   (Network + Disk / Buffer Pool)   │
│  Redis / Valkey:    ~1ms    (Network + Memory)              │
│  Local (Caffeine):  ~0.01ms (In-process JVM Heap)           │
│                                                             │
│  ※ Local cache skips network hops (~100x faster than L2)    │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 Impact Example

```
At 1,000 QPS with a 10ms DB query:

No cache:       1,000 × 10ms = 10s/sec of DB query time
90% hit ratio:    100 × 10ms =  1s/sec of DB query time (10x reduction)
```

### 1.3 What Should (and Should Not) Be Cached

| Good Candidates | Poor Candidates |
|-----------------|-----------------|
| Read-heavy data | Frequently mutated data |
| Rarely changing data | Strictly real-time data |
| Expensive aggregations | Sensitive per-user private data |
| Shared across many users | One-off responses |

```
Marketplace examples:

✅ Good fit: Product detail, category tree, top-10 popular products, app config
❌ Poor fit: Inventory stock, payment status, real-time account balance
```

---

## 2. When to Introduce Caching

> **Rule**: Never add a cache "just in case." Introduce it **after measuring a real bottleneck**.

### 2.1 Signals Worth Investigating

```
1. Sustained DB CPU utilization above 70%
2. Identical read queries dominating slow-query logs / Performance Insights
3. API latency missing SLO targets (e.g., p95 > 500ms)
4. HikariCP connection pool wait times spiking
5. Upcoming promotion or flash-sale traffic surge
```

### 2.2 SLA / SLO / SLI Quick Reference

| Term | Meaning | Example |
|------|---------|---------|
| **SLI** (Indicator) | Actual measured metric | p95 latency = 320ms |
| **SLO** (Objective) | Internal reliability target | p95 < 500ms |
| **SLA** (Agreement) | External contractual promise | p95 < 1000ms |

### 2.3 Decision Flow

```
                        Start
                          │
                          ▼
                  ┌───────────────┐
                  │ Is latency    │
                  │ too slow?     │
                  └───────────────┘
                     │         │
                   YES        NO
                     │         │
                     ▼         ▼
              ┌──────────┐   No cache needed
              │ Is DB the│   (avoid premature optimization)
              │ cause?   │
              └──────────┘
                 │    │
               YES   NO
                 │    │
                 ▼    ▼
          ┌──────────┐  Fix other bottleneck
          │ Can SQL/ │  (network, external API)
          │ index fix│
          └──────────┘
             │    │
           YES   NO
             │    │
             ▼    ▼
        Tune SQL/   ┌──────────┐
        indexes     │ Read:Write│
        first       │ > 10:1?   │
                    └──────────┘
                       │    │
                     YES   NO
                       │    │
                       ▼    ▼
                  Add cache  Scale DB / shard
```

### 2.4 Staged Rollout Strategy

```
[Stage 1] Local cache (Caffeine)
          - Zero extra infrastructure
          - Great for single-node apps or 10–30s staleness tolerance

[Stage 2] Distributed cache (Valkey / Redis)
          - Shared across multiple app instances
          - Consistent invalidation and larger memory footprint

[Stage 3] Multi-level cache (L0 CloudFront + L1 Caffeine + L2 Valkey/Redis)
          - Absorbs hot-key bursts at edge and in-process memory
          - Minimizes network hops and origin DB load at scale
```

---

## 3. Choosing a Strategy by Data Characteristics

> **Rule**: Do not force one caching pattern and one TTL across every domain entity.

### 3.1 Recommended Strategy Matrix

| Data Profile | Examples | Recommended Strategy | TTL |
|--------------|----------|---------------------|-----|
| **Almost static** | Categories, policies, settings | Read-Through + Refresh-Ahead | 1h–24h |
| **Occasionally updated** | Product details, profiles | Cache-Aside + after-commit eviction | 5–30m |
| **Frequently updated** | Inventory, payment state | Do not cache (or ≤ 10–30s if relaxed) | - |
| **Write-heavy** | View counts, likes | Write-Behind (async batch sync) | N/A |
| **Expensive to compute** | Analytics, leaderboards | Cache-Aside + longer TTL / pre-warming | 5m–1h |

---

## 4. Cache-Aside Pattern (Lazy Loading)

The most widely used pattern in backend services, where application code orchestrates both cache and database.

### 4.1 Flow

```
[Read - Cache Hit]
Client → App → Cache (HIT) → Return value

[Read - Cache Miss]
Client → App → Cache (MISS) → Query DB → Store in Cache → Return value

[Write]
Client → App → Update DB (COMMIT) → Evict Cache
```

### 4.2 Why Caching JPA Entities Is an Anti-Pattern

```kotlin
@Cacheable(value = ["products"], key = "#id")
fun getProductBadExample(id: Long): Product {
    return productRepository.findById(id).orElseThrow()
}
```

| Issue | Explanation |
|-------|-------------|
| Lazy loading failures | Detached cached entities throw `LazyInitializationException` |
| Serialization crashes | Hibernate proxy wrappers break JSON serializers |
| Accidental data leaks | Internal audit fields and nested relations get serialized |
| Memory bloat | Full entity graphs consume far more RAM than needed |
| Schema coupling | Entity refactors break deserialization of existing cache entries |

### 4.3 Correct Implementation (DTO Caching)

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

---

## 5. Cache Consistency Issues

Because the database and cache are separate systems, concurrent reads and writes can briefly diverge.

### 5.1 Case 1: Read-During-Write Race

```
[Request A: Update Price]         [Request B: Read Product]
         │                              │
         ├─ DB update (1000 → 2000)     │
         │                              ├─ Cache HIT (1000) ← stale
         ├─ Evict cache                 │
         │                              └─ Returns 1000
         └─ Done
```

### 5.2 Case 2: Concurrent Cache-Fill Race

```
[Request A: Read]                  [Request B: Read]
    │                                  │
    ├─ Cache MISS                      ├─ Cache MISS
    ├─ DB Read (1000)                  ├─ DB Read (1000)
    │                                  │
    │   ← Admin updates DB to 2000 + evicts cache →
    │                                  │
    │                                  ├─ Cache SET (1000) ← stale value written!
    ├─ Cache SET (1000)                │

Result: DB holds 2000 while cache serves 1000 until TTL expires
```

### 5.3 Mitigation and `AFTER_COMMIT` Delayed Double Delete

| Approach | How It Works | Best For |
|----------|--------------|----------|
| **Short TTL** | Cap staleness window to 30s–5m | Most workloads (first choice) |
| **After-commit eviction** | Evict via `AFTER_COMMIT` listener | Avoids evicting on rolled-back TX |
| **Delayed double delete** | Evict after commit + evict again 500ms later | Mitigates Case 2 race |
| **Distributed lock** | Serialize cache fills | Strict consistency |
| **Versioned keys** | Bump `product:1:v5` | Atomic bulk cutovers |

> **Production Caution — Never Evict Inside an Uncommitted `@Transactional` Method**
>
> Calling `redisTemplate.delete()` or scheduling a delayed delete directly inside a `@Transactional` body executes before commit—even if the transaction later rolls back. Trigger invalidation from **`@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)`** instead.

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

---

## 6. Other Caching Patterns and Eviction Policies

### 6.1 Read-Through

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

### 6.2 Write-Through (`@CachePut` Transaction Caveat)

```kotlin
@CachePut(value = ["products"], key = "#result.id")
fun createProduct(request: CreateProductRequest): ProductResponse {
    val saved = productRepository.save(Product.create(request))
    return ProductResponse.from(saved)
}
```

By default, `@CachePut` writes to the cache **before** the database transaction commits. If commit fails, the cache holds phantom data. Enable `RedisCacheManagerBuilder.transactionAware()` or prefer after-commit `@CacheEvict`.

### 6.3 Write-Behind (Write-Back) — Dirty Set / `SCAN` Instead of `KEYS`

> **Production Anti-Pattern: `redisTemplate.keys("viewCount:*")`**
>
> Redis and Valkey execute commands on a single thread. Running `KEYS *` over hundreds of thousands of keys freezes every concurrent client request. Track modified product IDs in a dedicated Set (`dirty:product:views`) and drain batches with `SPOP`, or use `SCAN` if enumeration is unavoidable.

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

### 6.5 Eviction Policies

| Policy | Behavior | Best For |
|--------|----------|----------|
| **LRU** | Evicts least recently used entry | General-purpose caching |
| **LFU** | Evicts least frequently used entry | Strong hot/cold skew |
| **FIFO** | Evicts oldest inserted entry | Uniform access patterns |
| **TTL** | Evicts expired entries | Time-sensitive data |

Caffeine uses **W-TinyLFU**, combining recency and frequency for higher hit ratios than plain LRU.

> **Check `maxmemory-policy` on Redis / Valkey**: The default is `noeviction`, which rejects writes once memory fills up. Always set `allkeys-lru` or `allkeys-lfu` on dedicated cache instances.

---

## 7. Cache Invalidation Strategies

### 7.1 TTL-Based Expiration

```kotlin
redisTemplate.opsForValue().set("products::1", dto, Duration.ofMinutes(10))
```

### 7.2 Explicit Eviction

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

> Avoid `allEntries = true` on large Redis namespaces (tens of thousands of keys), as clearing every matching key can trigger latency spikes. Reserve it for small lists like categories or rankings.

---

## 8. Classic Cache Failure Modes and Fixes

### 8.1 Cache Stampede (Thundering Herd)

When a hot key expires, hundreds of concurrent misses slam the database at once. Protect rebuilds with **Lua owner-token lock release** and a **bounded retry loop** (never unbounded recursion or blind `DEL`):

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

Repeated queries for non-existent IDs bypass the cache and hit the database every time.

**Defense 1 — Short-TTL Empty Marker:**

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

**Defense 2 — Bloom Filter:** Under randomized-ID flooding attacks, empty markers alone can still bloat Redis memory. Place a **Bloom Filter** (Guava or Valkey/Redis Bloom module) in front of the lookup to reject impossible IDs in a few megabytes of memory.

### 8.3 Cache Avalanche

When thousands of keys expire at the exact same second, origin DB load spikes. Apply **second-granularity ±20% TTL jitter** (e.g., 10 minutes spreads evenly across `480s–720s`):

```kotlin
fun cacheWithJitter(key: String, value: Any, baseTtl: Duration) {
    val baseSeconds = baseTtl.seconds
    val jitterRatio = Random.nextDouble(-0.2, 0.2)
    val jitteredSeconds = (baseSeconds * (1.0 + jitterRatio)).toLong().coerceAtLeast(1L)
    redisTemplate.opsForValue().set(key, value, Duration.ofSeconds(jitteredSeconds))
}
```

### 8.4 Hot Keys: L1 + L2 Multi-Level Cache with Pub/Sub Eviction

Absorb hot-key bursts in **L1 Caffeine** while propagating invalidations across all pods via **Redis / Valkey Pub/Sub**:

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

## 9. Local vs. Distributed Cache, Valkey, and Cloud Alternatives

### 9.1 Local vs. Distributed Cache

| Aspect | Local Cache (Caffeine) | Distributed Cache (Valkey / Redis) |
|--------|------------------------|------------------------------------|
| **Latency** | ~0.01ms | ~1ms |
| **Capacity** | Bounded by JVM heap | Tens to hundreds of GB |
| **Consistency** | Independent per pod (pair with Pub/Sub) | Shared centrally |
| **Blast Radius** | Single pod | Entire service (`CacheErrorHandler` required) |

### 9.2 Redis License Shift and Adopting Valkey

Following Redis's 2024 license shift (RSALv2/SSPL), **Valkey**—the Linux Foundation fork of Redis 7.2 backed by AWS, Google, and Oracle—has become the default open-source and cloud-managed choice.

- **Drop-in protocol compatibility**: Spring Data Redis, Lettuce, and Redisson work against Valkey without changing a line of application code.
- **Lower cloud cost**: AWS ElastiCache for Valkey is typically 20–33% cheaper than equivalent Redis nodes.

### 9.3 In Production: Self-Hosted Open Source vs. Cloud & Managed Alternatives

| Area | Self-Hosted Open Source | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **Distributed Cache** | Self-hosted Valkey / Redis Cluster | **AWS ElastiCache for Valkey** (Node / Serverless) | Without dedicated SREs for patching, failover, and resharding, ElastiCache is more cost-effective. Serverless removes idle over-provisioning on bursty traffic. |
| **Public API / Static Responses** | Application-level Redis | **Amazon CloudFront** (`Cache-Control`, `Stale-While-Revalidate`) | Offload shared catalog/notice/media responses at the CDN edge before traffic ever reaches your app servers or Redis. |
| **Cache Observability** | Micrometer + Prometheus + Grafana | **Datadog (Redis / ElastiCache Integration)** | Track hit ratio (`cache.gets`), `evicted_keys`, `mem_fragmentation_ratio`, and p99 command latency to spot cache thrashing before an outage. |

---

## 10. Real-World Spring Boot 4 Configuration

### 10.1 Spring Boot 4 Properties (`application.yml`)

Spring Boot 4 removes the legacy `spring.redis.*` prefix; always configure `spring.data.redis.*`.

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

### 10.2 Local (Caffeine) vs. Production (Redis / Valkey) `CacheConfig` + Fault Isolation

When using `@Cacheable`, a Redis outage throws exceptions straight out as HTTP 500s unless you register a **`CachingConfigurer.errorHandler()`** to log and fall through to the underlying DB call.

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

### 10.3 Category Service Example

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

With `.transactionAware()` enabled on `RedisCacheManager`, `@CacheEvict` aligns cleanly with transaction commit.

---

## 11. FAQ (Frequently Asked Questions)

### Q1. What should I do before adding a cache?

Measure the bottleneck first using APM (Datadog, Pinpoint, etc.) and slow-query logs, then check whether proper indexing or query tuning already solves it.

### Q2. Why shouldn't I cache JPA entities directly?

Detached entities trigger `LazyInitializationException`, proxy serialization errors, over-exposed fields, memory waste, and brittle deserialization across deploys. Always convert to a dedicated DTO.

### Q3. How should I choose TTL values?

Match the business staleness tolerance:
- Almost static (categories, config): 1–24 hours
- Occasionally updated (product details): 5–30 minutes
- Real-time critical (inventory, payments): do not cache

### Q4. What if cache invalidation fails?

Combine three layers of defense: short TTL as an automatic safety net, `AFTER_COMMIT` eviction (plus delayed double delete where contention is high), and `CacheErrorHandler` alerts.

### Q5. Does a Redis outage break `@Cacheable` endpoints with HTTP 500s?

By default, yes. Implementing `CachingConfigurer.errorHandler()` (Section 10.2) logs the failure and transparently falls back to executing the method against the database. Pair it with Circuit Breakers and Rate Limiters (Part 4) so fallback traffic does not overwhelm the DB.

### Q6. Should real-time inventory be cached?

No. Keep real-time stock strictly in the database and update it with conditional atomic UPDATEs as shown in Part 1.

---

## Summary

### Strategy by Data Profile

| Data Profile | Strategy | TTL | Examples |
|--------------|----------|-----|----------|
| **Almost static** | Read-Through + Refresh-Ahead | 1–24h | Categories, settings |
| **Occasionally updated** | Cache-Aside + `AFTER_COMMIT` eviction | 5–30m | Product details |
| **Frequently updated** | No cache | - | Inventory, payment state |
| **Write-heavy** | Write-Behind (Dirty Set / `SCAN`) | Batch | Views, likes |
| **Expensive to compute** | Cache-Aside + longer TTL / L1+L2 | 5m–1h | Rankings, analytics |

### Failure Modes and Defenses

| Problem | Production Fix |
|---------|----------------|
| **Cache Stampede** | Lua owner-token lock + bounded retry loop |
| **Cache Penetration** | Short-TTL empty marker + Bloom Filter |
| **Cache Avalanche** | Second-granularity ±20% TTL jitter |
| **Hot Key** | L1 Caffeine + L2 Valkey/Redis + Pub/Sub eviction / CloudFront |
| **Stale Data** | Short TTL + `AFTER_COMMIT` eviction / delayed double delete |
| **Cache Outage** | `CacheErrorHandler` DB fallback |

### Quick Checklist

- [ ] Did you measure the bottleneck and rule out index/SQL fixes first?
- [ ] Are you caching DTOs rather than JPA entities?
- [ ] Have you replaced `KEYS` with Dirty Sets or `SCAN` in Write-Behind jobs?
- [ ] Does invalidation run after commit (`transactionAware()` / `AFTER_COMMIT`)?
- [ ] Does stampede locking verify owner tokens and cap retries?
- [ ] Does TTL jitter spread evenly across ±20% in seconds?
- [ ] Is `CacheErrorHandler` configured so cache outages degrade gracefully?
- [ ] Is `maxmemory-policy` set to `allkeys-lru` / `allkeys-lfu` with hit-ratio and eviction alerts?

---

Next, Part 3 covers **Event-Driven Architecture with Kafka 4.0 (KRaft) and the Outbox Pattern**.

[Next: Part 3 - Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
