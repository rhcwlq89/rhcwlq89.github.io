---
title: "Spring Boot Practical Guide Part 5: Database Optimization and Query Strategy"
description: "Production DB optimization on Spring Boot 4 covering composite/covering indexes, bug-free URL-safe cursor pagination, Read Replica routing, N+1 fixes, QueryDSL 7 (KSP) vs. jOOQ, and Amazon Aurora/RDS Proxy/Datadog DBM"
pubDate: "2026-01-25T14:00:00+09:00"
updatedDate: "2026-12-17T03:35:00+09:00"
lang: en
tags: ["Spring Boot", "Database", "Index", "Pagination", "QueryDSL", "jOOQ", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide5.png"
---

## Introduction

Over 80% of web backend latency bottlenecks live in the database. Before adding cache clusters or bigger app nodes, getting <strong>index design, cursor pagination, read/write splitting, and N+1 elimination</strong> right yields far bigger gains.

This guide covers <strong>MySQL 8.4 LTS / PostgreSQL 18 + Spring Boot 4</strong>, fixes common bugs (redundant indexes, colon-broken cursor parsing, collection fetch-join memory pagination), compares <strong>QueryDSL 7 (KSP) vs. jOOQ vs. Kotlin JDSL</strong>, and maps out <strong>Amazon Aurora, RDS Proxy, and Datadog DBM</strong>.

See the [previous post](/en/blog/springboot-practical-guide-4) for Resilience patterns and fault isolation.

- Part 1 — [Concurrency Control and Inventory Management](/en/blog/springboot-practical-guide-1)
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- Part 4 — [Resilience Patterns and Fault Isolation](/en/blog/springboot-practical-guide-4)
- <strong>Part 5 — Database Optimization and Query Strategies (this post)</strong>
- Part 6 — [Observability (Metrics, Traces, Health)](/en/blog/springboot-practical-guide-6)
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- Part 8 — [Production Verification (Testcontainers, Chaos, Load Testing)](/en/blog/springboot-practical-guide-8)
- Part 9 — [Virtual Threads and Spring Boot 4 Concurrency](/en/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Prune redundant indexes and verify plans with `EXPLAIN ANALYZE`</strong> — lead composite indexes with equality columns, follow with range or sort columns, and use covering indexes to skip table lookups.
- <strong>Replace deep `OFFSET` queries with URL-safe cursor pagination</strong> — encode `epochMilli|id` using unpadded URL-safe Base64 to avoid colon collisions and broken query parameters.
- <strong>Wrap Read Replica routing in `LazyConnectionDataSourceProxy`</strong> — defer connection acquisition until `@Transactional(readOnly = true)` is evaluated, and pin critical post-write reads to Primary.
- <strong>Never pair collection `JOIN FETCH` with `Pageable`</strong> — avoid in-memory pagination OOM (`HHH90003004`) by using `default_batch_fetch_size: 100` or two-step ID pagination.
- <strong>Match query tools and managed DBs to team scale</strong> — OpenFeign QueryDSL 7 (KSP) for dynamic JPA filters, jOOQ for heavy analytical SQL, and Amazon Aurora + AWS RDS Proxy for autoscaled connection pools.

---

## 1. Why Database Optimization Comes First

In typical API requests, network and app CPU take tens of milliseconds while unindexed SQL easily dominates 80%+ of response time. Proper indexing turns multi-second table scans into single-digit millisecond lookups.

---

## 2. Index Design (Composite, Covering, and Skip Scan)

### 2.1 Avoiding Redundant Indexes

If `(status, created_at DESC, id DESC)` already exists, a standalone index on `(status)` is completely redundant and only slows down writes:

```sql
CREATE INDEX idx_products_status_created_id ON products(status, created_at DESC, id DESC);
CREATE INDEX idx_products_status_sales_id ON products(status, sales_count DESC, id DESC);
CREATE INDEX idx_products_category_status ON products(category_id, status);
CREATE INDEX idx_products_seller_id ON products(seller_id);

CREATE INDEX idx_orders_buyer_created_id ON orders(buyer_id, created_at DESC, id DESC);
CREATE INDEX idx_orders_status ON orders(status);
```

### 2.2 Composite Order Rules & Modern Skip Scan

1. Put equality (`=`) predicates first.
2. Place range (`>`, `<`, `BETWEEN`) or `ORDER BY` columns afterward.
3. Among equalities, place higher-cardinality columns earlier.

> **Modern Optimizer Note — Index Skip Scan (MySQL 8.0/8.4 & PostgreSQL 18)**: When the leading column has low cardinality (e.g., 3 `status` values), both MySQL 8.0+/8.4 and PostgreSQL 18 B-tree Skip Scan can still leverage the composite index even without a leading predicate. Always verify with `EXPLAIN ANALYZE`.

When every selected, filtered, and ordered column lives inside the index (**Covering Index**), the engine skips random table lookups entirely (`Using index`).

---

## 3. Pagination Optimization (URL-Safe Cursor Pagination)

### 3.1 Why `OFFSET` Degrades

`LIMIT 20 OFFSET 19980` scans and discards 19,980 rows before returning 20. Deep pages slow down linearly, and concurrent inserts cause duplicates or skipped items.

### 3.2 Keyset Query + Bug-Free URL-Safe Base64 Cursor

> **Classic Parsing Bug**: Joining `LocalDateTime` and `id` with `:` breaks `split(":")` immediately because ISO timestamps already contain colons (`10:30:00`), and standard Base64 outputs `+`, `/`, and `=` which corrupt URL query strings.

Encode `epochMilli|id` using `Base64.getUrlEncoder().withoutPadding()`:

```kotlin
data class CursorPageResponse<T>(
    val content: List<T>,
    val nextCursor: String?,
    val hasNext: Boolean,
    val size: Int
) {
    companion object {
        fun <T> of(
            fetched: List<T>,
            limit: Int,
            cursorExtractor: (T) -> Pair<Instant, Long>
        ): CursorPageResponse<T> {
            val hasNext = fetched.size > limit
            val items = if (hasNext) fetched.dropLast(1) else fetched
            val nextCursor = if (hasNext && items.isNotEmpty()) {
                val (timestamp, id) = cursorExtractor(items.last())
                encodeCursor(timestamp, id)
            } else {
                null
            }
            return CursorPageResponse(items, nextCursor, hasNext, items.size)
        }

        fun encodeCursor(timestamp: Instant, id: Long): String {
            val raw = "${timestamp.toEpochMilli()}|$id"
            return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(raw.toByteArray(StandardCharsets.UTF_8))
        }

        fun decodeCursor(cursor: String): Pair<Instant, Long>? = runCatching {
            val decoded = String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8)
            val parts = decoded.split("|")
            require(parts.size == 2)
            Instant.ofEpochMilli(parts[0].toLong()) to parts[1].toLong()
        }.getOrNull()
    }
}
```

```kotlin
override fun searchWithCursor(
    keyword: String?,
    categoryId: Long?,
    status: ProductStatus?,
    cursorTime: Instant?,
    cursorId: Long?,
    limit: Int
): List<Product> =
    queryFactory
        .selectFrom(product)
        .where(
            keywordContains(keyword),
            categoryIdEq(categoryId),
            statusEq(status),
            cursorCondition(cursorTime, cursorId)
        )
        .orderBy(product.createdAt.desc(), product.id.desc())
        .limit(limit.toLong() + 1)
        .fetch()

private fun cursorCondition(cursorTime: Instant?, cursorId: Long?): BooleanExpression? {
    if (cursorTime == null || cursorId == null) return null
    return product.createdAt.lt(cursorTime)
        .or(product.createdAt.eq(cursorTime).and(product.id.lt(cursorId)))
}
```

---

## 4. Read Replicas and Replication Lag

Wrap `AbstractRoutingDataSource` in **`LazyConnectionDataSourceProxy`** so Spring defers acquiring the JDBC connection until after `@Transactional(readOnly = true)` sets transaction metadata—otherwise every query silently routes to Primary.

```kotlin
enum class DataSourceType { PRIMARY, REPLICA }

class ReplicationRoutingDataSource : AbstractRoutingDataSource() {
    override fun determineCurrentLookupKey(): Any =
        if (TransactionSynchronizationManager.isCurrentTransactionReadOnly()) {
            DataSourceType.REPLICA
        } else {
            DataSourceType.PRIMARY
        }
}

@Configuration
@Profile("prod")
@ConditionalOnProperty(name = ["spring.datasource.replica.enabled"], havingValue = "true")
class DataSourceConfig {

    @Bean
    @ConfigurationProperties(prefix = "spring.datasource.primary")
    fun primaryDataSource(): DataSource =
        DataSourceBuilder.create().type(HikariDataSource::class.java).build()

    @Bean
    @ConfigurationProperties(prefix = "spring.datasource.replica")
    fun replicaDataSource(): DataSource =
        DataSourceBuilder.create().type(HikariDataSource::class.java).build()

    @Bean
    fun routingDataSource(
        @Qualifier("primaryDataSource") primaryDataSource: DataSource,
        @Qualifier("replicaDataSource") replicaDataSource: DataSource
    ): DataSource = ReplicationRoutingDataSource().apply {
        setTargetDataSources(
            mapOf(
                DataSourceType.PRIMARY to primaryDataSource,
                DataSourceType.REPLICA to replicaDataSource
            )
        )
        setDefaultTargetDataSource(primaryDataSource)
        afterPropertiesSet()
    }

    @Primary
    @Bean
    fun dataSource(@Qualifier("routingDataSource") routingDataSource: DataSource): DataSource =
        LazyConnectionDataSourceProxy(routingDataSource)
}
```

For **Read-Your-Writes** consistency after mutations (e.g., loading an order immediately after checkout), return the created payload directly or route critical post-write reads to Primary via `@Transactional(readOnly = false)`.

---

## 5. N+1 Queries and Collection Pagination Traps

- Set `spring.jpa.properties.hibernate.default_batch_fetch_size: 100` as a global safety net so lazy collections load via `IN (...)` batches.
- **Never combine `@OneToMany` `JOIN FETCH` with `Pageable`**: Hibernate loads every row into JVM memory (`HHH90003004`), risking OOM. Use `default_batch_fetch_size` or a 2-step ID-then-fetch query instead.

---

## 6. Choosing a Query Tool (QueryDSL 7 KSP vs. jOOQ vs. Kotlin JDSL)

| Tool | Codegen | Strengths | Best Fit |
|------|---------|-----------|----------|
| **OpenFeign QueryDSL 7 + KSP** | KSP (`Q` classes) | Familiar JPA entity dynamic filters without legacy `kapt` | JPA/CRUD teams with dynamic search |
| **jOOQ** | DB schema codegen | Full SQL power (CTEs, window functions, `SKIP LOCKED`, upserts) + compile-time type safety | Complex analytics, settlements, heavy SQL tuning |
| **Kotlin JDSL** | None (runtime Kotlin DSL) | Zero codegen build step, idiomatic Kotlin | Teams prioritizing minimal build complexity |

---

## 7. In Production: Self-Hosted vs. Cloud & Managed Alternatives

| Area | Self-Hosted Open Source | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **RDB & Read Replicas** | Self-hosted MySQL 8.4 / PG 18 | **Amazon Aurora** (MySQL / PostgreSQL) | Shared storage keeps replica lag around 10–20ms, and the **Reader Endpoint** automatically balances read traffic across replicas. |
| **Connection Pooling & Failover** | App HikariCP only | **AWS RDS Proxy** | Absorbs connection bursts across autoscaled pods, Virtual Threads, or Lambda, and cuts failover downtime sharply. |
| **Slow Query & Lock Analysis** | `slow_query_log`, `EXPLAIN ANALYZE` | **AWS Performance Insights**, **Datadog DBM** | Visualizes wait events, plan regressions, and links slow SQL directly back to distributed app traces. |

---

## 8. FAQ (Interview Prep)

### Q1. Are more indexes always better?

No. Every write must update every index on the table. Keep only the minimal composite indexes verified by `EXPLAIN ANALYZE` and prune duplicates.

### Q2. Why is `JOIN FETCH` on a `@OneToMany` collection dangerous with `Pageable`?

Because 1:N row multiplication prevents SQL `LIMIT` from matching entity count, forcing Hibernate to paginate in JVM memory (`HHH90003004`).

---

## Summary

### Quick Checklist

- [ ] Have you removed redundant leading-column indexes and aligned composite indexes with cursor ordering?
- [ ] Have you verified key queries with `EXPLAIN ANALYZE` for `ALL` scans and large filesorts?
- [ ] Does cursor pagination use URL-safe Base64 with a non-colon delimiter (`epochMilli|id`)?
- [ ] Is `ReplicationRoutingDataSource` wrapped in `LazyConnectionDataSourceProxy`?
- [ ] Is `default_batch_fetch_size` configured and collection `JOIN FETCH` + `Pageable` avoided?
- [ ] Are slow queries and replication lag tracked via Performance Insights or Datadog DBM?

---

Next, Part 6 covers **Observability: OpenTelemetry, Prometheus, Grafana, and Kubernetes Probes**.

[Next: Part 6 - Observability & Monitoring](/en/blog/springboot-practical-guide-6)
