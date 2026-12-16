---
title: "Spring Boot Practical Guide Part 6: Observability (Metrics, Traces & Health)"
description: "Production observability on Spring Boot 4 covering Micrometer @Observed, OpenTelemetry (OTLP), accurate PromQL histograms, safe Kubernetes Liveness/Readiness probes, and LGTM vs. Datadog/AWS CloudWatch & X-Ray"
pubDate: "2026-01-25T15:00:00+09:00"
updatedDate: "2026-12-17T03:40:00+09:00"
lang: en
tags: ["Spring Boot", "Observability", "OpenTelemetry", "Prometheus", "Grafana", "Datadog", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide6.png"
---

## Introduction

No matter how carefully a backend is designed, production incidents will happen. Operational maturity shows in <strong>whether root-cause analysis takes three hours or five minutes</strong>.

This guide covers <strong>Metrics, Distributed Tracing (OpenTelemetry), and Kubernetes Probes</strong> on Spring Boot 4, while [Part 7](/en/blog/springboot-practical-guide-7) dives deep into structured logging pipelines. See the [previous post](/en/blog/springboot-practical-guide-5) for database optimization and query strategies.

- Part 1 — [Concurrency Control and Inventory Management](/en/blog/springboot-practical-guide-1)
- Part 2 — [Caching Strategies and Redis / Valkey](/en/blog/springboot-practical-guide-2)
- Part 3 — [Event-Driven Architecture](/en/blog/springboot-practical-guide-3)
- Part 4 — [Resilience Patterns and Fault Isolation](/en/blog/springboot-practical-guide-4)
- Part 5 — [Database Optimization and Query Strategies](/en/blog/springboot-practical-guide-5)
- <strong>Part 6 — Observability (Metrics, Traces, Health) (this post)</strong>
- Part 7 — [Structured Logging and Pipelines](/en/blog/springboot-practical-guide-7)
- Part 8 — [Production Verification (Testcontainers, Chaos, Load Testing)](/en/blog/springboot-practical-guide-8)
- Part 9 — [Virtual Threads and Spring Boot 4 Concurrency](/en/blog/springboot-practical-guide-9)

---

## TL;DR

- <strong>Standardize instrumentation on Micrometer and OpenTelemetry</strong> — exporting via the standard OTLP protocol lets you switch between Grafana LGTM, Datadog, and AWS X-Ray without rewriting app code.
- <strong>Use `@Observed` to emit both metrics and distributed trace spans together</strong> — enable `percentiles-histogram: true` and aggregate buckets with `sum by (le)` for accurate service-wide p95 latency.
- <strong>Keep unbounded IDs out of metric tags</strong> — put `userId`, `orderId`, and `requestId` into logs and trace span attributes to avoid Prometheus OOM and Datadog custom-metric billing spikes.
- <strong>Never point Kubernetes `livenessProbe` at `/actuator/health`</strong> — isolate `startup`, `liveness`, and `readiness` probes so a transient Redis or Kafka hiccup cannot trigger pod restart storms.
- <strong>Match the observability backend to team stage</strong> — start fast with Datadog or AWS CloudWatch/X-Ray, then migrate to self-hosted Grafana LGTM later while keeping OpenTelemetry instrumentation intact.

---

## 1. Three Pillars of Observability and OpenTelemetry

| Pillar | Purpose | Question Answered | Open Source | Cloud / Commercial |
|--------|---------|-------------------|-------------|--------------------|
| **Metrics** | Time-series numbers | "Did error rate or p95 spike?" | Prometheus / Mimir | Datadog Metrics, AWS CloudWatch / AMP |
| **Traces** | End-to-end call spans | "Which service or SQL took 5s?" | Grafana Tempo / Jaeger | Datadog APM, AWS X-Ray |
| **Logs** | Structured event detail | "What exception and context happened?" | Grafana Alloy + Loki | Datadog Logs, AWS CloudWatch Logs |

Standardizing instrumentation on **Micrometer + OpenTelemetry (OTLP)** keeps your application vendor-neutral so you can switch backends (`Grafana LGTM ↔ Datadog ↔ AWS X-Ray/AMP`) without rewriting app code.

---

## 2. Micrometer, Prometheus & OTLP Setup (Spring Boot 4)

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    implementation("io.micrometer:micrometer-registry-prometheus")
    implementation("io.micrometer:micrometer-tracing-bridge-otel")
    implementation("io.opentelemetry:opentelemetry-exporter-otlp")
}
```

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health, info, metrics, prometheus
  endpoint:
    health:
      probes:
        enabled: true
      show-details: when_authorized
  metrics:
    distribution:
      percentiles-histogram:
        http.server.requests: true
  tracing:
    sampling:
      probability: 0.1
  otlp:
    tracing:
      endpoint: ${OTEL_EXPORTER_OTLP_ENDPOINT:http://otel-collector:4318/v1/traces}
```

Enable `percentiles-histogram: true` so Prometheus emits `*_bucket` series for `histogram_quantile`, and use `0.05–0.1` head sampling (or OTel Collector tail sampling) in high-volume production environments.

---

## 3. Metric Types and `@Observed` Instrumentation

With Micrometer's `@Observed`, a single annotation produces both a **Timer metric** and a **distributed trace span**:

```kotlin
@Service
class OrderService(
    private val orderRepository: OrderJpaRepository,
    private val meterRegistry: MeterRegistry
) {
    private val orderFailureCounter = Counter.builder("marketplace.orders.failed")
        .description("Total number of failed order attempts")
        .register(meterRegistry)

    @Observed(
        name = "marketplace.order.create",
        contextualName = "create-order",
        lowCardinalityKeyValues = ["channel", "web"]
    )
    @Transactional
    fun createOrder(buyerId: Long, request: CreateOrderRequest): OrderResponse {
        return try {
            val saved = orderRepository.save(Order.create(buyerId, request))
            OrderResponse.from(saved)
        } catch (ex: Exception) {
            orderFailureCounter.increment()
            throw ex
        }
    }
}
```

Reserve `Gauge` strictly for process-local state (JVM heap, HikariCP active connections, local queue depth)—never store global business totals in an in-memory `AtomicInteger`.

---

## 4. Tag Cardinality and Accurate PromQL (RED & USE)

Never attach unbounded values (`userId`, `orderId`, `requestId`) as metric tags—they cause Prometheus OOM and Datadog custom-metric billing explosions. Put unbounded IDs on logs and trace span attributes instead.

```promql
# RED - Rate
sum(rate(http_server_requests_seconds_count[5m]))

# RED - 5xx Error Rate (%)
sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m]))
  / sum(rate(http_server_requests_seconds_count[5m])) * 100

# RED - Accurate global p95 latency (always sum by (le)!)
histogram_quantile(
  0.95,
  sum by (le) (rate(http_server_requests_seconds_bucket[5m]))
)

# USE - Heap utilization & HikariCP pending threads
sum(jvm_memory_used_bytes{area="heap"}) / sum(jvm_memory_max_bytes{area="heap"}) * 100
hikaricp_connections_pending
```

---

## 5. Distributed Tracing (W3C `traceparent`, Tempo & Exemplars)

Spring Boot 4 + Micrometer Tracing propagates W3C `traceparent` headers automatically across `RestClient` HTTP calls and Spring Kafka records. Enabling **Prometheus Exemplars** lets engineers click a latency spike on a Grafana graph and jump directly into the exact Tempo trace and correlated JSON logs.

---

## 6. Safe Kubernetes Probes and Health Indicators

> **Critical Outage Anti-Pattern**: Pointing `livenessProbe` at `/actuator/health` causes Kubernetes to restart every healthy app pod whenever Redis or Kafka blips.

Always enable `management.endpoint.health.probes.enabled: true` and separate all three probes:

```yaml
spec:
  terminationGracePeriodSeconds: 40
  containers:
    - name: marketplace-api
      startupProbe:
        httpGet:
          path: /actuator/health/liveness
          port: 8080
        failureThreshold: 30
        periodSeconds: 5

      livenessProbe:
        httpGet:
          path: /actuator/health/liveness
          port: 8080
        periodSeconds: 10
        failureThreshold: 3

      readinessProbe:
        httpGet:
          path: /actuator/health/readiness
          port: 8080
        periodSeconds: 5
        failureThreshold: 3
```

When writing custom `HealthIndicator` beans, always close connections via `.use {}`, verify real reachability with short timeouts (`AdminClient.describeCluster().clusterId().get(2, TimeUnit.SECONDS)`), and **never add external dependencies to the `liveness` health group**.

---

## 7. In Production: Open-Source LGTM vs. Datadog & AWS Managed

| Stack | Components | Strengths | Trade-offs |
|-------|------------|-----------|------------|
| **Grafana LGTM + OTel** | Prometheus/Mimir + Grafana + Tempo + Loki/Alloy | Lowest cost at large traffic scale | Requires platform engineers to run storage and retention |
| **Datadog APM & Monitors** | Datadog Agent / OTLP → Datadog SaaS | Instant correlation across metrics, traces, logs, and DBM; saves engineering headcount | Costs escalate quickly with high-cardinality metrics or unfiltered logs |
| **AWS Native** | CloudWatch + X-Ray / Managed Prometheus (AMP) & Grafana (AMG) | Seamless IAM, ALB, RDS, and EKS integration | Less unified APM drill-down UX than Datadog |

Many teams start on **Datadog** or **AWS CloudWatch/X-Ray** to move fast, then migrate backends to **Grafana LGTM** later without changing a line of **OpenTelemetry** app code.

---

## 8. FAQ (Interview Prep)

### Q1. Why is `/actuator/health` dangerous as a `livenessProbe`?

Because a transient Redis or Kafka hiccup flips the aggregate health to `DOWN`, causing Kubernetes to mass-restart healthy pods into `CrashLoopBackOff`. Isolate liveness to `/actuator/health/liveness`.

### Q2. Why is `sum by (le)` required in `histogram_quantile`?

Without aggregating buckets across instances and URIs by `le`, PromQL computes separate quantiles per series instead of an overall service p95.

---

## Summary

### Quick Checklist

- [ ] Are `startupProbe`, `livenessProbe` (`/liveness`), and `readinessProbe` (`/readiness`) separated?
- [ ] Is `percentiles-histogram.http.server.requests: true` enabled and queried with `sum by (le)`?
- [ ] Are high-cardinality IDs kept out of metric tags?
- [ ] Are metrics and traces emitted via `@Observed` + OpenTelemetry (OTLP)?
- [ ] Do alert rules use `for` durations and severity tiers to prevent alert fatigue?

---

Next, Part 7 covers **Spring Boot 4 Native Structured Logging, OTel Trace IDs, Grafana Alloy (replacing Promtail), and Datadog Logs**.

[Next: Part 7 - Logging Strategy & Pipeline](/en/blog/springboot-practical-guide-7)
