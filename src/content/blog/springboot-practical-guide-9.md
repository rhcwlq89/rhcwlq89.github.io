---
title: "스프링부트 실무 가이드 9편: Virtual Threads와 Spring Boot 4 런타임 튜닝"
description: "Java 21/25 Virtual Threads, JEP 491 피닝 해소, HikariCP 커넥션 풀 사이징 역설, ScopedValue, MVC+VT vs WebFlux 판결, 컨테이너 JVM·AWS·Datadog Continuous Profiler 튜닝으로 마무리하는 실무 가이드 완결편"
pubDate: 2026-01-25T18:00:00+09:00
updatedDate: 2026-12-17T04:26:00+09:00
tags:
  - Spring Boot
  - Virtual Threads
  - Java 21
  - Java 25
  - JVM
  - Performance
  - Backend
  - 실무가이드
heroImage: "../../assets/SpringBootPracticalGuide9.png"
---

## 서론

1~8편을 거쳐 동시성, 캐시, Kafka, Resilience, DB, 옵저버빌리티, 로깅, 실무 검증까지 다뤘다. 마지막 9편에서는 이 모든 기능이 실제로 올라가는 <strong>JVM 실행 모델(Virtual Threads)과 Spring Boot 4 컨테이너 런타임 튜닝</strong>을 총정리한다.

`spring.threads.virtual.enabled: true` 한 줄을 켠다고 서비스 처리량이 마법처럼 10배 늘어나지는 않는다. 오히려 <strong>HikariCP 커넥션 풀, `synchronized` 피닝, `ThreadLocal` 메모리 사용량, Kubernetes CPU 제한</strong>을 함께 이해하지 않으면 장애를 부른다.

[이전 글](/blog/springboot-practical-guide-8)에서 Testcontainers·WireMock·ArchUnit·k6 실무 검증 전략을 다뤘다.

- 1편 — [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1)
- 2편 — [캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2)
- 3편 — [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3)
- 4편 — [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4)
- 5편 — [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5)
- 6편 — [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6)
- 7편 — [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7)
- 8편 — [실무 검증 전략 (Testcontainers · 장애 주입 · 부하 테스트)](/blog/springboot-practical-guide-8)
- <strong>9편 — Virtual Threads와 Spring Boot 4 런타임 튜닝 (이 글)</strong>

---

## TL;DR

- <strong>가상 스레드는 I/O 대기 구간에서만 처리량을 높인다</strong> — 네트워크·DB 대기 중 캐리어 스레드를 반납해 동시성을 키우지만, CPU 연산 위주 작업은 물리 코어 수가 상한이다.
- <strong>Java 21에서는 `synchronized` 안 I/O 피닝을 피하고 Java 24 이상에서는 제약이 풀린다</strong> — Java 21 LTS 팀은 `ReentrantLock`을 쓰고, 신규 구축은 Java 25 LTS를 검토한다.
- <strong>가상 스레드를 켜도 HikariCP 커넥션 풀은 작게 유지한다</strong> — DB 코어 수보다 커넥션을 과하게 늘리면 경합만 커지므로 `@ConcurrencyLimit`로 외부 호출 동시성을 별도로 제한한다.
- <strong>무거운 `ThreadLocal` 캐싱을 없애고 `ScopedValue`로 옮긴다</strong> — 가상 스레드가 수만 개로 늘면 메모리도 같이 폭발하므로 불변 싱글톤과 스코프 종료 시 자동 해제하는 `ScopedValue`를 쓴다.
- <strong>일반 비즈니스 API는 Spring MVC + 가상 스레드가 기본값이다</strong> — WebFlux는 게이트웨이·대규모 스트리밍에만 쓰고, 컨테이너 JVM은 `MaxRAMPercentage=75.0`과 연속 프로파일러로 튜닝한다.

---

## 1. Platform Thread vs Virtual Thread 동작 원리

전통적인 Tomcat 서블릿 스레드(Platform Thread)는 OS 커널 스레드와 1:1로 묶여 스택 메모리(약 1MB)와 컨텍스트 스위칭 비용이 크다. 그래서 기본 스레드 풀을 200개 정도로 제한했고, 외부 API·DB I/O 대기가 길어지면 200개가 순식간에 포화했다.

<strong>Virtual Thread</strong>는 JVM이 관리하는 경량 스레드(M:N 스케줄링)다.

```mermaid
sequenceDiagram
    participant VT1 as Virtual Thread #1
    participant CT as Carrier Thread (OS)
    participant VT2 as Virtual Thread #2
    participant IO as HTTP / DB I/O

    VT1->>CT: 실행 중
    VT1->>IO: 블로킹 I/O 시작
    Note over VT1,CT: Carrier Thread에서 Unmount (경량 스택 힙 보관)
    VT2->>CT: 같은 Carrier Thread 즉시 점유·실행
    IO-->>VT1: I/O 응답 도착
    VT1->>CT: 다시 Mount해 이어서 실행
```

- **I/O 바운드(HTTP 호출, DB 조회, Redis/Kafka 통신)**: 스레드 대기 비용이 거의 0에 가까워져 처리량이 크게 개선한다.
- **CPU 바운드(암호화, 이미지 리사이징, 대량 정렬)**: 물리 CPU 코어 수를 넘길 수 없으므로 Virtual Thread로 빨라지지 않는다.

---

## 2. Spring Boot 4에서 Virtual Threads 활성화하기

```yaml
spring:
  threads:
    virtual:
      enabled: true
```

이 설정 하나로 Spring Boot 4는 아래 실행기를 자동으로 Virtual Thread 기반으로 전환한다.

- **내장 웹 서버**: Tomcat / Jetty 요청 처리 스레드
- **비동기·스케줄러**: `@Async`(`SimpleAsyncTaskExecutor`), `@Scheduled`
- **메시징**: Spring Kafka Listener, RabbitMQ Listener

> <strong>주의</strong>:
> Virtual Thread는 <strong>절대 풀링(Pooling)하지 않는다.</strong> 요청·작업마다 새로 만들고 끝내면 버리는 것이 정석이다.
> 커스텀 `ThreadPoolTaskExecutor` 빈을 직접 등록하면 Boot의 자동 구성을 덮어쓰므로, 커스텀이 필요하면 `SimpleAsyncTaskExecutor`에 `setVirtualThreads(true)`와 `setConcurrencyLimit(...)`을 적용한다.

---

## 3. Java 21 피닝(Pinning) vs Java 24/25 JEP 491

### 3.1 Java 21 LTS에서 주의할 점

Java 21에서는 Virtual Thread가 <strong>`synchronized` 블록 내부에서 블로킹 I/O</strong>를 만나면 Carrier Thread에서 Unmount하지 못하고 묶여 버린다(<strong>Pinning</strong>).

- <strong>진단 방법</strong>: 스테이징 부하 테스트 시 JFR(`jdk.VirtualThreadPinned` 이벤트)이나 JVM 옵션 `-Djdk.tracePinnedThreads=short`로 피닝 위치를 확인한다.
- <strong>해결 방법</strong>: 자체 코드의 `synchronized`는 `ReentrantLock`으로 교체하고, JDBC 드라이버(MySQL Connector/J 9.x, PostgreSQL JDBC 42.7+)·HikariCP·Redisson을 최신 버전으로 유지한다(`ReentrantLock` AQS 내부 동작과 `StampedLock` 비교는 [Java 락 내부 동작과 선택 기준](/blog/java-lock-reentrantlock-deep-dive) 참고).

### 3.2 Java 24 / 25 LTS의 결정적 변화 (JEP 491)

<strong>Java 24에서 JEP 491(*Synchronize Virtual Threads without Pinning*)이 정식 반영</strong>하면서 `synchronized` 블록 안에서 블로킹해도 Carrier Thread에서 정상적으로 Unmount한다.

신규 프로젝트가 <strong>Java 25 LTS</strong>로 올라가면 기존 라이브러리 호환성 때문에 겪던 피닝 부담이 사실상 사라진다.

---

## 4. HikariCP 커넥션 풀 사이징 역설과 동시성 가드레일

Virtual Threads 도입 후 가장 흔히 터지는 실수는 <strong>"동시 요청을 2,000개 받으니 HikariCP `maximum-pool-size`도 200으로 늘리자"</strong>는 판단이다.

```mermaid
flowchart TB
    VT["Virtual Threads (동시 요청 2,000개)"] --> Pool["HikariCP 커넥션 풀 (10~30개)<br/>+ Spring 7 @ConcurrencyLimit(50)"]
    Pool --> DB[("MySQL 8.4 / PostgreSQL 18<br/>CPU 4~8코어")]
```

- DB가 동시에 효율적으로 처리할 수 있는 쿼리 수는 코어 수에 비례한다. 커넥션을 수백 개로 늘리면 DB CPU 컨텍스트 스위칭과 락 경합만 폭증해 전체 TPS가 오히려 떨어진다.
- **권장 원칙**:
  - HikariCP `maximum-pool-size`는 DB 코어 수와 Pod 개수를 고려해 작게 유지한다(예: Pod당 10~20개, 전체 합산이 DB `max_connections`의 70% 이하).
  - 느린 외부 API 호출에는 4편의 **`@ConcurrencyLimit`** 또는 **`SemaphoreBulkhead`**를 걸어 동시 인플라이트 수를 명시적으로 제한한다.
  - DB 트랜잭션(`@Transactional`) 안에서 외부 HTTP 호출을 절대 하지 않는다(트랜잭션이 커넥션을 쥔 채 대기하면 Virtual Thread 장점도 사라진다).

---

## 5. `ThreadLocal` 주의점과 `ScopedValue`

Virtual Thread는 수만 개까지 동시에 생길 수 있다. 기존 플랫폼 스레드 풀(200개)에서는 `ThreadLocal`에 버퍼나 포매터 같은 무거운 객체를 캐싱해도 200개뿐이었지만, Virtual Thread 10,000개에 같은 패턴을 쓰면 <strong>메모리가 50배 폭발</strong>한다.

- <strong>무거운 객체 캐싱용 `ThreadLocal` 금지</strong>: `SimpleDateFormat` 대신 불변 `DateTimeFormatter`를 쓰고, `ObjectMapper`는 Spring 싱글톤 빈을 공유한다.
- <strong>요청 컨텍스트 전파는 `ScopedValue`로 이동 (Java 25 정식화, JEP 506)</strong>: `ScopedValue`는 <strong>불변(Immutable)</strong>이며 스코프 블록이 끝나는 즉시 자동 해제해 `ThreadLocal.remove()` 누락으로 인한 누수 자체가 불가능하다.

```java
static final ScopedValue<String> CURRENT_TENANT = ScopedValue.newInstance();

void handleRequest(String tenantId, Runnable action) {
    ScopedValue.where(CURRENT_TENANT, tenantId).run(action);
}
```

---

## 6. Spring MVC + Virtual Threads vs Spring WebFlux (2026년 판결)

| 기준 | Spring MVC + Virtual Threads | Spring WebFlux (Reactor) |
|------|------------------------------|--------------------------|
| **코드 가독성 · 디버깅** | 동기 명령형 코드 + 선명한 스택트레이스 | 리액티브 체이닝·학습 곡선·디버깅 난이도 높음 |
| **DB / 라이브러리 호환** | JPA · QueryDSL · jOOQ · JDBC 100% 호환 | R2DBC 제약(JPA 불가), 블로킹 호출 혼입 위험 |
| **일반 REST API 처리량** | I/O 바운드에서 WebFlux에 근접한 높은 처리량 | 매우 높음 |
| **여전히 WebFlux가 유리한 영역** | - | **API Gateway(Spring Cloud Gateway)**, 수십만 동시 SSE/WebSocket 스트리밍, 세밀한 Backpressure 제어 |

**2026년 실무 결론**: 일반적인 비즈니스 CRUD·주문·결제·플랫폼 API라면 **Spring MVC + Virtual Threads**가 생산성·유지보수성·성능 균형 면에서 압도적 기본값이다. WebFlux는 스트리밍·프록시·게이트웨이처럼 비동기 이벤트 루프 특성이 직접 필요할 때만 선택한다.

---

## 7. 컨테이너 JVM 튜닝과 AWS · Datadog 프로파일링

### 7.1 컨테이너(Docker / K8s) 기본 JVM 옵션

```dockerfile
ENTRYPOINT ["java", \
  "-XX:MaxRAMPercentage=75.0", \
  "-XX:+UseG1GC", \
  "-XX:MaxGCPauseMillis=200", \
  "-XX:+HeapDumpOnOutOfMemoryError", \
  "-XX:HeapDumpPath=/tmp/heapdump.hprof", \
  "-jar", "app.jar"]
```

- **`-XX:MaxRAMPercentage=75.0`**: 고정 `-Xmx` 대신 컨테이너 메모리 한도의 75%를 힙에 할당하고 나머지 25%를 Metaspace·CodeCache·Direct Buffer·OS 여유분으로 남긴다.
- **GC 선택**: 기본 **G1GC**가 대부분 최적이며, 힙이 수십 GB 이상이고 p99 GC 정지(Pause)를 1ms 미만으로 낮춰야 하면 **Generational ZGC**(`-XX:+UseZGC`)를 검토한다.
- **기동 시간 단축 (Spring Boot 4 + AOT / CDS)**: 오토스케일링이 잦은 서비스는 AppCDS(`-XX:ArchiveClassesAtExit` / Spring Boot `unpack` + CDS)로 기동 시간을 30~50% 단축할 수 있다.

### 7.2 실무에서는? 클라우드 인프라와 상용 프로파일링 활용

| 영역 | 오픈소스 도구 | 클라우드·상용 매니지드 대안 | 실무 팁 |
|------|------|------|------|
| **운영 프로파일링 (CPU · 락 · 피닝)** | JFR (Java Flight Recorder), async-profiler | **Datadog Continuous Profiler**, **AWS CodeGuru Profiler** | 운영 트래픽에서 오버헤드 1~2% 미만으로 **Virtual Thread 피닝, 핫 메서드, 락 경합, 메모리 할당 폭주**를 상시 추적한다. |
| **컨테이너 CPU / 메모리 설정** | Docker / Kubernetes `resources` | **AWS EKS / AWS ECS (Fargate)** | Kubernetes에서 `resources.limits.cpu`를 너무 빡빡하게 잡으면 CFS Throttling으로 p99 지연이 급증한다. `requests.cpu`는 정확히 잡고 `limits.memory == requests.memory`(Guaranteed QoS)로 OOMKill을 예측 가능하게 관리한다. |
| **DB 커넥션 보호** | HikariCP + `@ConcurrencyLimit` | **AWS RDS Proxy** | Virtual Threads + 다중 Pod 오토스케일링 환경에서 RDS 앞단에 RDS Proxy를 두면 DB 커넥션 고갈 없이 안전하게 확장한다. |

---

## 8. FAQ (면접 대비)

### Q1. Virtual Threads를 켜면 왜 CPU 바운드 작업은 빨라지지 않는가?

Virtual Thread는 I/O 대기 중에 Carrier Thread를 양보해 효율을 높이는 기술이다. CPU 연산을 계속 점유하는 작업은 물리 코어 개수가 상한이므로 오히려 스케줄링 오버헤드만 생길 수 있다.

### Q2. Virtual Threads를 켜면 `synchronized`를 절대 쓰면 안 되는가?

Java 21 LTS에서는 `synchronized` 내부 I/O가 Carrier Thread를 피닝하므로 `ReentrantLock`으로 바꿔야 한다. 다만 메모리 연산만 나노초 단위로 끝나는 짧은 `synchronized`는 문제없고, <strong>Java 24/25 LTS(JEP 491)</strong>에서는 I/O 피닝 문제 자체를 해소했다.

### Q3. 지금 새로 Spring Boot 4 프로젝트를 시작한다면 MVC + Virtual Threads와 WebFlux 중 무엇을 고를 것인가?

일반적인 도메인 API·커머스·핀테크 백엔드라면 JPA/QueryDSL/jOOQ 생태계를 그대로 쓰면서 높은 동시성을 얻는 **Spring MVC + Virtual Threads**를 선택한다. WebFlux는 대용량 스트리밍이나 API Gateway 계층에 한정해 도입한다.

### Q4. DB가 붙은 일반 CRUD API에도 Virtual Threads를 꼭 켜야 하는가?

과거 Java 21 초기에는 JDBC 드라이버 내부 `synchronized` 소켓 I/O 피닝 때문에 "DB API에는 가상 스레드를 쓰지 마라"는 경고가 있었지만, 최신 JDBC 드라이버와 Java 24/25(JEP 491)에서 그 제약은 사라졌다.
다만 <strong>단순 DB CRUD만 처리하는 API</strong>는 가상 스레드를 켜도 뒤쪽 HikariCP 풀(10~20개)이 병목이라 처리량이 크게 늘지 않는다.
반면 결제 PG·LLM·사내 MSA처럼 느린 외부 HTTP 대기가 섞인 API(`@Transactional` 밖에서 호출)에서 큰 효과를 내며, 기본 Tomcat 200 스레드로 여유가 충분한 단순 CRUD 서버는 무리해 전환할 필요가 없다.

---

## 시리즈를 마치며 (1~9편 전체 맵)

지금까지 **9편에 걸쳐 Spring Boot 4 / Kotlin / Java 21+ 기반의 백엔드 실무 전 영역**을 정리했다.

| 편수 | 주제 | 핵심 패턴 & 실무 포인트 |
|:---:|------|------|
| **1편** | [동시성 제어와 재고 관리](/blog/springboot-practical-guide-1) | Atomic UPDATE, `@Modifying`, 멱등성 키(Lua 해제), 분산 락 경계, Valkey·DynamoDB |
| **2편** | [캐싱 전략과 Redis · Valkey](/blog/springboot-practical-guide-2) | Cache-Aside DTO, `AFTER_COMMIT` 무효화, Stampede/Penetration/Avalanche, `CacheErrorHandler`, ElastiCache·CloudFront |
| **3편** | [이벤트 드리븐 아키텍처](/blog/springboot-practical-guide-3) | Kafka 4.0(KRaft), Transactional Outbox(`SKIP LOCKED`), 멱등 Consumer, `@RetryableTopic` DLT, MSK·SQS/SNS |
| **4편** | [Resilience 패턴과 장애 격리](/blog/springboot-practical-guide-4) | Resilience4j 정확한 Aspect Order, Spring 7 `@Retryable`·`@ConcurrencyLimit`, Fallback 예외 함정, AWS WAF·Envoy |
| **5편** | [데이터베이스 최적화와 쿼리 전략](/blog/springboot-practical-guide-5) | 복합·커버링·Skip Scan, URL-safe 커서 페이지네이션, Read Replica, N+1, QueryDSL 7(KSP)·jOOQ, Aurora·RDS Proxy·Datadog DBM |
| **6편** | [옵저버빌리티 (Metrics · Traces · Health)](/blog/springboot-practical-guide-6) | Micrometer `@Observed`, OpenTelemetry(OTLP), 정확한 PromQL, K8s Probes 분리, LGTM vs Datadog·AWS X-Ray |
| **7편** | [구조화된 로깅과 파이프라인](/blog/springboot-practical-guide-7) | Spring Boot 4 내장 ECS JSON, OTel `traceId`, Grafana Alloy(Promtail 대체) + Loki Structured Metadata, Datadog Logs·S3/Athena |
| **8편** | [실무 검증 전략](/blog/springboot-practical-guide-8) | Testcontainers `@ServiceConnection`, WireMock 장애 주입, ArchUnit, k6 SLO 게이트, Testcontainers Cloud·Datadog CI·AWS FIS |
| **9편** | **Virtual Threads와 런타임 튜닝** | Java 21/25 Virtual Threads, JEP 491, HikariCP 사이징, `ScopedValue`, MVC+VT vs WebFlux, Datadog Continuous Profiler |

AI가 코드 초안을 빠르게 만들어 주는 시대일수록 백엔드 엔지니어의 가치는 <strong>"왜 이 도구를 선택했고, 어떤 장애 경계와 비용 트레이드오프를 감수했는가"</strong>를 설명하고 검증하는 능력에서 갈린다. 이 9편이 실무 설계와 기술 면접, 그리고 운영 장애 대응에서 든든한 기준점이 되길 바란다.
