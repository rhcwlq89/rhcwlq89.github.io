---
title: "Spring Boot Practical Guide Part 9: Virtual Threads and Spring Boot 4 Runtime Tuning"
description: "Concluding the series with Java 21/25 Virtual Threads, JEP 491 pinning resolution, HikariCP pool sizing, ScopedValue, Spring MVC + VT vs. WebFlux, container JVM tuning, and AWS/Datadog Continuous Profiler"
pubDate: "2026-01-25T18:00:00+09:00"
updatedDate: "2026-12-17T04:26:00+09:00"
lang: en
tags: ["Spring Boot", "Virtual Threads", "Java 21", "Java 25", "JVM", "Performance", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide9.png"
---

## Introduction

Parts 1 through 8 covered concurrency, caching, Kafka Outbox, Resilience4j, database optimization, observability, structured logging, and production verification. This final installment tackles the runtime beneath it all: <strong>Java 21/25 Virtual Threads and Spring Boot 4 container tuning</strong>.

Flipping `spring.threads.virtual.enabled: true` is not a magic 10x button. Without understanding <strong>HikariCP sizing, pinning, `ThreadLocal` memory growth, and container CPU/memory limits</strong>, turning on Virtual Threads can trigger new outages.

See the [previous post](/en/blog/springboot-practical-guide-8) for Testcontainers, WireMock, ArchUnit, and k6 verification.

- Part 1 — [Concurrency Control and Inventory Management](/en/blog/springboot-practical-guide-1)
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- Part 4 — [Resilience Patterns and Fault Isolation](/en/blog/springboot-practical-guide-4)
- Part 5 — [Database Optimization and Query Strategies](/en/blog/springboot-practical-guide-5)
- Part 6 — [Observability (Metrics, Traces, Health)](/en/blog/springboot-practical-guide-6)
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- Part 8 — [Production Verification (Testcontainers, Chaos, Load Testing)](/en/blog/springboot-practical-guide-8)
- <strong>Part 9 — Virtual Threads and Spring Boot 4 Concurrency (this post)</strong>

---

## TL;DR

- <strong>Virtual Threads accelerate I/O-bound concurrency, not CPU-bound compute</strong> — unmounting from carrier threads during network or DB waits unlocks throughput, while CPU math stays bound by physical cores.
- <strong>Avoid blocking I/O inside `synchronized` on Java 21; Java 24+ removes pinning</strong> — use `ReentrantLock` on Java 21 LTS and consider Java 25 LTS for new services.
- <strong>Keep HikariCP pools small even under Virtual Threads</strong> — size pools around database CPU cores and bound slow external calls separately with `@ConcurrencyLimit`.
- <strong>Drop heavy `ThreadLocal` caches and adopt `ScopedValue`</strong> — thousands of Virtual Threads multiply `ThreadLocal` memory, whereas Java 25 `ScopedValue` is immutable and auto-released.
- <strong>Default to Spring MVC + Virtual Threads for standard business APIs</strong> — reserve WebFlux for gateways and streaming, and tune container JVMs with `MaxRAMPercentage=75.0` plus continuous profiling.

---

## 1. Platform Threads vs. Virtual Threads

Traditional platform threads map 1:1 to OS threads (~1MB stack each), forcing servlet containers to cap pools around ~200 threads. **Virtual Threads** use JVM-managed M:N scheduling: whenever a Virtual Thread blocks on network or DB I/O, it unmounts from its carrier thread so another Virtual Thread runs immediately.

- **I/O-bound workloads** (HTTP calls, JDBC, Redis/Kafka): massive scalability improvement with simple synchronous code.
- **CPU-bound workloads** (crypto, image processing, heavy sorting): still bounded by physical CPU cores.

---

## 2. Enabling Virtual Threads in Spring Boot 4

```yaml
spring:
  threads:
    virtual:
      enabled: true
```

Spring Boot 4 automatically switches Tomcat/Jetty request handling, `@Async`, `@Scheduled`, and Kafka/RabbitMQ listeners to Virtual Threads. **Never pool Virtual Threads**—create one per task and let it exit.

---

## 3. Java 21 Pinning vs. Java 24/25 JEP 491

- **Java 21 LTS**: Blocking I/O inside a `synchronized` block pins the carrier thread. Detect pinning via JFR (`jdk.VirtualThreadPinned`) or `-Djdk.tracePinnedThreads=short`, replace I/O-wrapping `synchronized` blocks with `ReentrantLock` (see [Java Locks Under the Hood](/en/blog/java-lock-reentrantlock-deep-dive)), and keep JDBC/HikariCP/Redisson updated.
- **Java 24 / 25 LTS (JEP 491)**: *Synchronize Virtual Threads without Pinning* eliminates monitor pinning completely, removing the main migration friction for legacy libraries.

---

## 4. The HikariCP Pool Sizing Paradox & Concurrency Guardrails

With Virtual Threads, thousands of requests can enter simultaneously—but your database still has finite CPU cores. Raising HikariCP `maximum-pool-size` to 200 causes DB context-switch thrashing and lowers total throughput.

- Keep HikariCP small (e.g., 10–20 connections per pod, total across all pods ≤ 70% of DB `max_connections`).
- Guard slow external HTTP dependencies with Spring 7 **`@ConcurrencyLimit`** or Resilience4j **`SemaphoreBulkhead`**.
- Never call external HTTP APIs inside `@Transactional` blocks.

---

## 5. `ThreadLocal` Pitfalls and `ScopedValue`

Caching heavy objects in `ThreadLocal` multiplies memory across thousands of Virtual Threads. Use immutable singletons (`DateTimeFormatter`, Spring's `ObjectMapper`), and migrate request context propagation toward **`ScopedValue`** (finalized in Java 25, JEP 506)—immutable and automatically unbound when its scope exits.

```java
static final ScopedValue<String> CURRENT_TENANT = ScopedValue.newInstance();

void handleRequest(String tenantId, Runnable action) {
    ScopedValue.where(CURRENT_TENANT, tenantId).run(action);
}
```

---

## 6. Spring MVC + Virtual Threads vs. Spring WebFlux (2026 Verdict)

| Criterion | Spring MVC + Virtual Threads | Spring WebFlux (Reactor) |
|-----------|------------------------------|--------------------------|
| **Readability & Debugging** | Imperative code, clean stack traces | Reactive chains, steeper learning curve |
| **DB / ORM Compatibility** | Full JPA, QueryDSL, jOOQ, JDBC support | R2DBC required; accidental blocking breaks event loop |
| **Standard REST Throughput** | High on I/O-bound workloads | Very high |
| **Where WebFlux Still Wins** | - | API Gateways (Spring Cloud Gateway), massive SSE/WebSocket fan-out, fine-grained backpressure |

**2026 Verdict**: Default to **Spring MVC + Virtual Threads** for business APIs; reserve WebFlux for gateways and high-connection streaming workloads.

---

## 7. Container JVM Tuning & AWS / Datadog Profiling

```dockerfile
ENTRYPOINT ["java", \
  "-XX:MaxRAMPercentage=75.0", \
  "-XX:+UseG1GC", \
  "-XX:MaxGCPauseMillis=200", \
  "-XX:+HeapDumpOnOutOfMemoryError", \
  "-XX:HeapDumpPath=/tmp/heapdump.hprof", \
  "-jar", "app.jar"]
```

- Use `-XX:MaxRAMPercentage=75.0` instead of hardcoded `-Xmx`, keeping 25% headroom for Metaspace, CodeCache, Direct Buffers, and OS overhead.
- Stick to **G1GC** by default; evaluate **Generational ZGC** (`-XX:+UseZGC`) for multi-GB heaps needing sub-millisecond GC pauses.
- Use **Spring Boot 4 AOT / AppCDS** to cut autoscaling cold-start time by 30–50%.

| Area | Open Source | Cloud / Commercial Managed | Practical Guidance |
|------|------|------|------|
| **Production Profiling** | JFR, async-profiler | **Datadog Continuous Profiler**, **AWS CodeGuru Profiler** | Always-on (<2% overhead) detection of Virtual Thread pinning, lock contention, GC spikes, and hot allocations in live traffic. |
| **Container Sizing** | Docker / Kubernetes | **AWS EKS / ECS (Fargate)** | Set `requests.memory == limits.memory` for predictable QoS and avoid overly tight CPU limits that trigger CFS throttling on p99 latency. |
| **DB Connection Protection** | HikariCP + `@ConcurrencyLimit` | **AWS RDS Proxy** | Multiplexes connections safely when Virtual Threads and pod autoscaling meet a shared RDS/Aurora cluster. |

---

## 8. FAQ (Interview Prep)

### Q1. Why don't Virtual Threads speed up CPU-bound work?

Virtual Threads eliminate idle OS thread overhead during blocking I/O. Pure CPU computation remains capped by physical CPU cores.

### Q2. Should a new Spring Boot 4 backend pick MVC + Virtual Threads or WebFlux?

Pick **Spring MVC + Virtual Threads** for standard business services to keep JPA/QueryDSL/jOOQ productivity with high I/O concurrency; pick WebFlux for streaming or gateway layers.

### Q3. Should every DB-backed CRUD API enable Virtual Threads?

Early Java 21 warnings against DB APIs stemmed from `synchronized` socket pinning inside older JDBC drivers—now resolved by modern drivers and Java 24/25 (JEP 491).
Still, pure DB CRUD endpoints rarely speed up because the downstream HikariCP pool (10–20 connections) remains the bottleneck. Virtual Threads shine when endpoints mix in slow external HTTP or microservice calls outside `@Transactional`; low-traffic CRUD services already comfortable on Tomcat's 200 platform threads do not need a rushed migration.

---

## Series Wrap-Up (Parts 1–9)

| Part | Topic | Core Production Takeaways |
|:---:|------|------|
| **Part 1** | [Concurrency Control](/en/blog/springboot-practical-guide-1) | Atomic UPDATE, `@Modifying`, Lua-safe idempotency keys, lock-TX boundary, Valkey/DynamoDB |
| **Part 2** | [Caching Strategy](/en/blog/springboot-practical-guide-2) | Cache-Aside DTOs, `AFTER_COMMIT` eviction, Stampede/Penetration/Avalanche, `CacheErrorHandler`, ElastiCache/CloudFront |
| **Part 3** | [Event-Driven Architecture](/en/blog/springboot-practical-guide-3) | Kafka 4.0 (KRaft), Transactional Outbox (`SKIP LOCKED`), idempotent consumers, `@RetryableTopic` DLT, MSK/SQS |
| **Part 4** | [Resilience Patterns](/en/blog/springboot-practical-guide-4) | Accurate Resilience4j aspect order, Spring 7 `@Retryable`/`@ConcurrencyLimit`, fallback traps, AWS WAF/Envoy |
| **Part 5** | [Database Optimization](/en/blog/springboot-practical-guide-5) | Composite/covering/Skip Scan indexes, URL-safe cursors, Read Replicas, N+1, QueryDSL 7/jOOQ, Aurora/RDS Proxy/Datadog DBM |
| **Part 6** | [Observability](/en/blog/springboot-practical-guide-6) | Micrometer `@Observed`, OpenTelemetry (OTLP), accurate PromQL, separated K8s Probes, LGTM vs. Datadog/AWS X-Ray |
| **Part 7** | [Logging Strategy](/en/blog/springboot-practical-guide-7) | Spring Boot 4 ECS JSON, OTel `traceId`, Grafana Alloy (replacing Promtail) + Loki Structured Metadata, Datadog Logs/S3+Athena |
| **Part 8** | [Production Verification](/en/blog/springboot-practical-guide-8) | Testcontainers `@ServiceConnection`, WireMock fault injection, ArchUnit, k6 SLO gates, Testcontainers Cloud/Datadog CI/AWS FIS |
| **Part 9** | **Virtual Threads & Runtime Tuning** | Java 21/25 Virtual Threads, JEP 491, HikariCP sizing, `ScopedValue`, MVC+VT vs. WebFlux, Datadog Continuous Profiler |

In an era where AI drafts boilerplate in seconds, backend engineering value comes from understanding **trade-offs, failure boundaries, and verification under real load**. We hope this 9-part series serves as a lasting reference for your production systems and engineering interviews.
