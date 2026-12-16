---
title: "스프링부트 실무 가이드 5편: 데이터베이스 최적화와 쿼리 전략"
description: "복합·커버링 인덱스, 버그 없는 URL-safe 커서 페이지네이션, Read Replica 라우팅, N+1 해법, QueryDSL 7(KSP)·jOOQ, Amazon Aurora·RDS Proxy·Datadog DBM 실무 전략 가이드"
pubDate: 2026-01-25T14:00:00+09:00
updatedDate: 2026-12-17T03:35:00+09:00
tags:
  - Spring Boot
  - Database
  - Index
  - Pagination
  - QueryDSL
  - jOOQ
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide5.png"
---

## 서론

웹 애플리케이션 성능 병목의 80% 이상은 데이터베이스에서 터진다. 캐시나 서버 증설보다 <strong>인덱스 설계, 커서 기반 페이지네이션, 읽기/쓰기 분리, N+1 제거</strong>가 훨씬 근본적이고 비용 효율적이다.

이번 편에서는 <strong>MySQL 8.4 LTS / PostgreSQL 18 + Spring Boot 4</strong> 기준으로 실무에서 자주 터지는 중복 인덱스, 커서 파싱 버그, 컬렉션 Fetch Join 메모리 페이징 함정을 교정한다.

이어서 QueryDSL 7(KSP)과 jOOQ 선택 기준, 그리고 Amazon Aurora·RDS Proxy·Datadog DBM 활용법까지 정리한다.

[이전 글](/blog/springboot-practical-guide-4)에서 Resilience 패턴과 장애 격리를 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- 3편 — [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- <strong>5편 — 데이터베이스 최적화와 쿼리 전략 (이 글)</strong>
- 6편 — [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6)
- 7편 — [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7)
- 8편 — [실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트)](/blog/springboot-practical-guide-8)
- 9편 — [Virtual Threads와 Spring Boot 4 동시성 실무](/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>복합 인덱스는 선행 중복을 제거하고 `EXPLAIN ANALYZE`로 검증한다</strong> — 등호 조건을 앞에, 범위·정렬 컬럼을 뒤에 두고 커버링 인덱스로 테이블 랜덤 I/O를 없앤다.
- <strong>깊은 페이지 조회는 URL-safe 커서 페이지네이션으로 바꾼다</strong> — `epochMilli|id`와 패딩 없는 URL-safe Base64를 써야 콜론 충돌과 쿼리 파라미터 깨짐을 막는다.
- <strong>Read Replica 라우팅은 `LazyConnectionDataSourceProxy`가 필수다</strong> — 트랜잭션 `readOnly` 판정 뒤 커넥션을 잡도록 감싸고, 쓰기 직후 조회는 Primary로 고정한다.
- <strong>컬렉션 `JOIN FETCH`와 `Pageable`을 함께 쓰지 않는다</strong> — 메모리 페이징 OOM을 피하려면 `default_batch_fetch_size: 100`이나 2단계 ID 조회 패턴을 쓴다.
- <strong>팀 SQL 복잡도에 맞춰 쿼리 도구와 매니지드 DB를 고른다</strong> — 동적 검색은 OpenFeign QueryDSL 7(KSP), 복잡한 집계·정산 SQL은 jOOQ, 대규모 커넥션 폭증은 Amazon Aurora와 AWS RDS Proxy로 푼다.

---

## 1. 왜 데이터베이스 최적화가 최우선인가?

일반적인 웹 요청 1건(총 230ms)의 시간 분포를 쪼개 보면 DB 쿼리가 대부분을 차지한다.

| 구간 | 소요 시간 | 비중 |
|------|----------|------|
| <strong>네트워크</strong> | 10ms | 4% |
| <strong>애플리케이션 로직</strong> | 20ms | 9% |
| <strong>데이터베이스 쿼리</strong> | 200ms | 87% |

데이터가 100만 건을 넘기면 인덱스 없는 `WHERE status = 'ON_SALE'` 쿼리는 수 초로 치솟지만, 복합 인덱스 하나로 수 ms 수준까지 떨어뜨릴 수 있다.

---

## 2. 인덱스 설계 (복합 · 커버링 · Skip Scan)

### 2.1 중복 인덱스를 피하는 실무 DDL

복합 인덱스 `(status, created_at DESC, id DESC)`가 이미 있으면, 선행 컬럼만 따로 잡은 `idx_products_status (status)`는 **불필요한 중복 인덱스**다. 쓰기 성능과 디스크만 갉아먹으므로 제거한다.

```sql
-- 커서 페이지네이션(WHERE status = ? ORDER BY created_at DESC, id DESC) 최적화
CREATE INDEX idx_products_status_created_id ON products(status, created_at DESC, id DESC);
CREATE INDEX idx_products_status_sales_id ON products(status, sales_count DESC, id DESC);
CREATE INDEX idx_products_category_status ON products(category_id, status);
CREATE INDEX idx_products_seller_id ON products(seller_id);

-- 주문 조회: buyer_id 단독 인덱스 대신 복합 인덱스로 통합
CREATE INDEX idx_orders_buyer_created_id ON orders(buyer_id, created_at DESC, id DESC);
CREATE INDEX idx_orders_status ON orders(status);
```

### 2.2 복합 인덱스 순서 원칙과 최신 Skip Scan 예외

1. **등호(`=`) 조건 컬럼을 앞쪽에** 배치한다.
2. **범위(`>`, `<`, `BETWEEN`) 또는 `ORDER BY` 정렬 컬럼을 뒤쪽에** 배치한다.
3. 동등 조건 간에는 **카디널리티(선택도)가 높은 컬럼**을 앞에 둔다.

> <strong>최신 옵티마이저 변화 — Index Skip Scan (MySQL 8.0/8.4 · PostgreSQL 18)</strong>:
> 흔히 복합 인덱스 `(status, created_at)`에서 선행 컬럼 `status` 조건이 없으면 무조건 Full Table Scan이라고 외운다.
> 하지만 `status`처럼 고유값 수가 적은 선행 컬럼은 <strong>MySQL 8.0+/8.4</strong>와 <strong>PostgreSQL 18 B-tree Skip Scan</strong>이 값을 건너뛰며 인덱스를 탈 수 있다.
> 그래도 항상 `EXPLAIN ANALYZE`로 실제 실행 계획을 확인하는 습관이 중요하다.

### 2.3 커버링 인덱스 (Covering Index)

`SELECT` 절과 `WHERE`/`ORDER BY`에 쓰이는 모든 컬럼이 인덱스에 들어 있으면, 테이블 데이터 페이지를 랜덤 I/O로 다시 읽지 않고(Bookmark Lookup 제거) 인덱스만으로 결과를 끝낸다(`EXPLAIN`의 `Extra: Using index`).

### 2.4 실행 계획(`EXPLAIN ANALYZE`) 핵심 점검

```sql
EXPLAIN ANALYZE
SELECT id, name, price, created_at
FROM products
WHERE status = 'ON_SALE'
ORDER BY created_at DESC, id DESC
LIMIT 21;
```

- `type`: `const` / `eq_ref` / `ref` / `range` 양호, **`ALL`(Full Table Scan) 경계**
- `Extra`: `Using index`(커버링) 최적, **`Using filesort` / `Using temporary`가 대량 행에서 뜨면 인덱스 재설계**

---

## 3. 페이지네이션 최적화 (URL-safe 커서 기반)

### 3.1 Offset 방식의 한계

`LIMIT 20 OFFSET 19980`은 앞의 19,980건을 실제로 읽고 버린 뒤 20건을 돌려준다. 페이지가 깊어질수록 응답 시간이 선형으로 나빠지고, 조회 도중 새 글이 삽입되면 다음 페이지에서 중복·누락이 생긴다.

### 3.2 커서 기반 페이지네이션 (Keyset Pagination)

```sql
SELECT *
FROM products
WHERE status = 'ON_SALE'
  AND (created_at, id) < ('2026-01-15 10:30:00.000000', 12345)
ORDER BY created_at DESC, id DESC
LIMIT 21;
```

복합 인덱스 `(status, created_at DESC, id DESC)`를 타므로 1페이지든 1,000페이지든 항상 21행만 읽고 끝낸다.

### 3.3 버그 없는 URL-safe Base64 커서 인코딩·디코딩

> **흔한 치명 버그 주의**: `"${localDateTime}:$id"`처럼 구분자로 콜론(`:`)을 쓰면 `LocalDateTime.toString()` 자체에 콜론(`10:30:00`)이 들어 있어 `split(":")`가 즉시 깨진다. 또한 일반 Base64의 `+`, `/`, `=` 문자는 URL 쿼리 파라미터에서 깨진다.

안전하게 **epoch millisecond + `|` 구분자 + `Base64.getUrlEncoder().withoutPadding()`**을 사용한다.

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

### 3.4 QueryDSL 7 커서 조회 구현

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

| 항목 | Offset | Cursor (Keyset) |
|------|--------|-----------------|
| **깊은 페이지 성능** | 선형 저하 | 항상 일정 (`O(log N)`) |
| **실시간 데이터 정합성** | 삽입·삭제 시 중복/누락 | 일관성 유지 |
| **임의 페이지 점프(`page=5`)** | 가능 | 불가 |
| **적합한 화면** | 백오피스·관리자 테이블 | 상품 피드, 무한 스크롤, 모바일 목록 |

---

## 4. Read Replica (읽기/쓰기 분리와 복제 지연)

### 4.1 `LazyConnectionDataSourceProxy`가 필수인 이유

Spring `@Transactional`은 기본 `DataSource`를 쓰면 메서드 진입 시점에 <strong>`readOnly` 속성이 확정하기 전에 커넥션을 미리 획득</strong>해 모든 요청이 Primary로만 빠진다.

반드시 `LazyConnectionDataSourceProxy`로 감싸 실제 SQL 실행 직전에 `TransactionSynchronizationManager.isCurrentTransactionReadOnly()`를 평가하게 만든다.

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

### 4.2 Replication Lag (복제 지연) 실무 대응 (Read-Your-Writes)

Primary에 주문을 INSERT한 직후 10ms 뒤에 사용자가 "내 주문 상세"를 조회하면, 아직 비동기 복제가 끝나지 않은 Replica에서 `404 Not Found`가 날 수 있다.

- **쓰기 직후 반환**: 생성 API 응답에 결과를 직접 담아 불필요한 재조회를 없앤다.
- **중요 직후 조회는 Primary 명시**: 결제 완료 확인·주문 직후 조회 API는 `@Transactional(readOnly = false)`로 Primary에 라우팅한다.
- **복제 지연 모니터링**: `Seconds_Behind_Source`(MySQL 8.4) / `AuroraReplicaLag`가 임계치를 넘으면 경보를 울린다.

---

## 5. N+1 문제와 컬렉션 페이징 함정

### 5.1 N+1 해결 전략 3종

- **Fetch Join (`JOIN FETCH`)**: `@ManyToOne` / `@OneToOne` 연관이나 페이징 없는 단일 컬렉션 조회를 쿼리 1번으로 끝낸다.
- **`@EntityGraph`**: Spring Data JPA 메서드 위에 선언적으로 연관 경로를 지정한다.
- **`default_batch_fetch_size: 100`**: 전역 기본 설정으로 두면 컬렉션 지연 로딩이 `IN (?, ?, ...)` 배치 쿼리로 묶여 N+1이 `1 + 1`로 줄어든다.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        default_batch_fetch_size: 100
```

### 5.2 컬렉션 `JOIN FETCH` + `Pageable` 메모리 페이징 경고

`@OneToMany` 컬렉션을 `JOIN FETCH`하면서 `Pageable`을 넘기면 Hibernate가 DB에 `LIMIT`을 걸지 못하고 <strong>전체 행을 JVM 메모리에 올려 페이징(`HHH90003004`)</strong>하다가 OOM을 일으킨다.

- **해법 1**: `@ManyToOne`만 `JOIN FETCH`하고, `@OneToMany` 컬렉션은 `default_batch_fetch_size: 100`으로 `IN` 배치 조회한다.
- **해법 2**: 1차 쿼리로 커버링 인덱스를 타서 페이징된 `order.id` 20개만 뽑고, 2차 쿼리에서 `WHERE o.id IN (:ids)` + `JOIN FETCH`로 본문을 채운다.

---

## 6. 쿼리 도구 선택 (QueryDSL 7 KSP vs jOOQ vs Kotlin JDSL)

2026년 Spring Boot 4 + Kotlin 2.x 생태계에서는 레거시 `com.querydsl:5.0.0` + `kapt` 대신 아래 세 가지 중 팀 성향에 맞춰 고른다.

| 도구 | 코드 생성 | 강점 | 적합한 상황 |
|------|----------|------|------------|
| **OpenFeign QueryDSL 7 + KSP** | KSP (`Q` 클래스) | JPA 엔티티 기반 동적 `WHERE`·정렬에 가장 친숙, `kapt` 제거 | 기존 JPA/QueryDSL 팀, CRUD + 동적 검색 중심 |
| <strong>jOOQ</strong> | DB 스키마 기반 코드 생성 | CTE, 윈도우 함수, `SKIP LOCKED`, Upsert까지 SQL 100% 제어 + 컴파일 타임 검증 | 복잡한 통계·정산·대용량 리포트 쿼리가 많은 팀 |
| **Kotlin JDSL** | 없음 (런타임 Kotlin DSL) | KSP/코드 생성 없이 순수 Kotlin 문법으로 JPA 쿼리 작성 | 빌드 단순성을 중시하는 Kotlin 팀 |

---

## 7. 실무에서는? 오픈소스 vs 클라우드·상용 매니지드

| 영역 | 오픈소스 직접 운영 | 클라우드·상용 매니지드 대안 | 실무 선택 기준 |
|------|------|------|------|
| **RDB & Read Replica** | Self-hosted MySQL 8.4 / PG 18 | **Amazon Aurora** (MySQL / PostgreSQL) | Aurora는 스토리지 계층을 공유해 복제 지연이 보통 10~20ms 수준으로 매우 낮고, **Reader Endpoint**가 여러 Replica 부하를 자동 분산한다. |
| **커넥션 풀링 · Failover** | 앱 HikariCP 단독 | **AWS RDS Proxy** | Pod가 수십 개로 오토스케일링하거나 Virtual Threads·Lambda를 쓸 때 DB 커넥션 폭증을 흡수하고 Failover 중단 시간을 크게 줄인다. |
| **슬로우 쿼리 · 락 분석** | `slow_query_log`, `EXPLAIN ANALYZE` | **AWS Performance Insights**, **Datadog DBM** | 락 대기 이벤트, 쿼리별 DB Load, 실행 계획 변화, 애플리케이션 트레이스 연결까지 한 화면에서 원인 추적할 수 있다. |

---

## 8. FAQ (면접 대비)

### Q1. 인덱스는 많을수록 좋은가?

아니다. 테이블 쓰기(`INSERT`/`UPDATE`/`DELETE`)마다 모든 인덱스를 갱신해야 하므로 쓰기 성능과 저장 공간이 나빠진다. 실행 계획에 실제로 쓰이는 최소한의 복합 인덱스만 유지하고 중복·미사용 인덱스는 정리한다.

### Q2. 복합 인덱스 컬럼 순서 원칙은?

등호(`=`) 조건을 앞에, 범위(`>`, `<`)·정렬(`ORDER BY`) 컬럼을 뒤에 두며, 동등 조건끼리는 선택도(카디널리티)가 높은 컬럼을 앞에 배치한다.

### Q3. 컬렉션 Fetch Join에 페이징을 걸면 왜 위험한가?

1:N 조인으로 행 수가 늘어나므로 DB `LIMIT`이 엔티티 개수를 보장하지 못한다. Hibernate가 전체 결과를 메모리에 올린 뒤 잘라내어 OOM 위험이 크므로, `default_batch_fetch_size` 또는 2-step ID 페이징으로 분리한다.

---

## 정리

### Quick Checklist

- [ ] 선행 컬럼 중복 인덱스를 제거하고 커서 정렬에 맞는 복합 인덱스(`status, created_at DESC, id DESC`)를 설계했는가?
- [ ] `EXPLAIN ANALYZE`로 `ALL`(Full Table Scan)과 대량 `Using filesort`가 없는지 확인했는가?
- [ ] 커서 인코딩이 콜론(`:`) 충돌과 URL 특수문자 깨짐을 피하는 URL-safe Base64 형식인가?
- [ ] Read Replica 라우팅에 `LazyConnectionDataSourceProxy`를 감싸고 `Read-Your-Writes` 구간을 분리했는가?
- [ ] `default_batch_fetch_size`를 설정하고 컬렉션 `JOIN FETCH` + `Pageable` 조합을 피했는가?
- [ ] 슬로우 쿼리와 복제 지연을 Performance Insights / Datadog DBM으로 모니터링하는가?

---

다음 편에서는 **옵저버빌리티: OpenTelemetry · Prometheus · Grafana · Kubernetes Probes**를 다룬다.

👉 [다음: 6편 - 모니터링과 옵저버빌리티](/blog/springboot-practical-guide-6)
