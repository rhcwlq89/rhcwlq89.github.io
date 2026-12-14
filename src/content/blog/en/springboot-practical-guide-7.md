---
title: "Spring Boot Practical Guide Part 7: Structured Logging and Log Pipelines"
description: "Production logging on Spring Boot 4 covering native ECS JSON structured logging, automatic OTel traceId MDC, Grafana Alloy (replacing EOL Promtail) + Loki Structured Metadata, PII masking, and Datadog Logs/AWS CloudWatch"
pubDate: "2026-01-25T16:00:00+09:00"
lang: en
tags: ["Spring Boot", "Logging", "Logback", "Grafana Alloy", "Loki", "Datadog", "Backend", "Practical Guide"]
heroImage: "../../../assets/SpringBootPracticalGuide7.png"
---

## Series Navigation

| Previous | Current | Next |
|:---:|:---:|:---:|
| [Part 6: Observability](/en/blog/springboot-practical-guide-6) | **Part 7: Logging Strategy** | [Part 8: Production Verification](/en/blog/springboot-practical-guide-8) |

---

## Introduction

Part 6 covered Metrics and Traces. Part 7 completes the observability triad with **production-grade structured logging** on Spring Boot 4—featuring built-in ECS JSON logging, migrating off EOL Promtail to **Grafana Alloy**, avoiding Loki cardinality traps, and managing log costs across **Datadog Logs, AWS CloudWatch, and S3 + Athena**.

### Table of Contents

- [1. Logging Stack and Level Policy](#1-logging-stack-and-level-policy)
- [2. Spring Boot 4 Native Structured Logging (ECS JSON)](#2-spring-boot-4-native-structured-logging-ecs-json)
- [3. MDC, OTel `traceId` Propagation & Log Injection Defense](#3-mdc-otel-traceid-propagation--log-injection-defense)
- [4. Centralized Log Pipeline (Grafana Alloy + Loki)](#4-centralized-log-pipeline-grafana-alloy--loki)
- [5. Production Guardrails (PII Masking, Performance, Exceptions)](#5-production-guardrails-pii-masking-performance-exceptions)
- [6. In Production: Loki/OpenSearch vs. Datadog Logs & AWS](#6-in-production-lokiopensearch-vs-datadog-logs--aws)
- [7. FAQ (Interview Prep)](#7-faq-interview-prep)
- [Summary](#summary)

---

## 1. Logging Stack and Level Policy

Code against **SLF4J** (or `io.github.oshai:kotlin-logging-jvm`) and run Spring Boot's default **Logback** (switch to Log4j2 only if extreme async throughput demands LMAX Disruptor).

```yaml
logging:
  level:
    root: WARN
    com.example.marketplace: INFO
    org.springframework: WARN
    org.hibernate: WARN
    org.apache.kafka: WARN
```

- **ERROR**: Actionable outages requiring alerts (DB exhaustion, downstream 5xx, unhandled exceptions)
- **WARN**: Expected business rejections or degraded fallback paths (out of stock, rate limit, cache fallback)
- **INFO**: Key business milestones (order created, payment settled, batch start/end)
- **DEBUG**: Local/dev diagnostics only (disabled in production)

---

## 2. Spring Boot 4 Native Structured Logging (ECS JSON)

Spring Boot 3.4+/4 ships native structured logging—no bulky `logstash-logback-encoder` XML needed. One YAML property emits single-line **Elastic Common Schema (ECS)** JSON to `stdout` for container log collectors:

```yaml
logging:
  structured:
    format:
      console: ecs
    ecs:
      service:
        name: marketplace-api
        environment: ${SPRING_PROFILES_ACTIVE:prod}
```

---

## 3. MDC, OTel `traceId` Propagation & Log Injection Defense

With `micrometer-tracing-bridge-otel` from Part 6, Spring Boot injects `traceId` and `spanId` into MDC automatically—Spring Cloud Sleuth is retired and manual header copying is no longer needed.

For client-supplied `X-Request-ID`, validate against an allowlist regex to block **Log Injection** (`\r\n` / forged JSON) and always clear MDC in `finally`:

```kotlin
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class RequestLoggingFilter : OncePerRequestFilter() {

    companion object {
        private val SAFE_REQUEST_ID = Regex("^[a-zA-Z0-9._-]{1,64}$")
    }

    override fun doFilterInternal(
        request: HttpServletRequest,
        response: HttpServletResponse,
        filterChain: FilterChain
    ) {
        val rawHeader = request.getHeader("X-Request-ID")
        val requestId = rawHeader?.takeIf { SAFE_REQUEST_ID.matches(it) }
            ?: UUID.randomUUID().toString()

        MDC.put("requestId", requestId)
        response.setHeader("X-Request-ID", requestId)
        try {
            filterChain.doFilter(request, response)
        } finally {
            MDC.clear()
        }
    }
}
```

Propagate MDC across `@Async` worker pools with a `TaskDecorator` that snapshots and restores `MDC.getCopyOfContextMap()`.

---

## 4. Centralized Log Pipeline (Grafana Alloy + Loki)

**Promtail reached official EOL in March 2026.** Standardize new and upgraded pipelines on **Grafana Alloy**.

> **Critical Loki Mistake**: Never promote `traceId` into `stage.labels`—unbounded cardinality explodes Loki streams and triggers OOM. Keep labels low-cardinality (`service`, `level`) and store `trace_id` / `span_id` in **`stage.structured_metadata`**.

```river
local.file_match "app_logs" {
  path_targets = [{ "__path__" = "/var/log/app/*.json", "service" = "marketplace-api" }]
}

loki.source.file "app_scrape" {
  targets    = local.file_match.app_logs.targets
  forward_to = [loki.process.parse_ecs.receiver]
}

loki.process "parse_ecs" {
  stage.json {
    expressions = {
      level    = "\"log.level\"",
      trace_id = "\"trace.id\"",
      span_id  = "\"span.id\"",
    }
  }

  stage.labels {
    values = { level = "" }
  }

  stage.structured_metadata {
    values = { trace_id = "", span_id = "" }
  }

  forward_to = [loki.write.loki_endpoint.receiver]
}

loki.write "loki_endpoint" {
  endpoint {
    url = "http://loki:3100/loki/api/v1/push"
  }
}
```

---

## 5. Production Guardrails (PII Masking, Performance, Exceptions)

- Never dump raw `joinPoint.args` in AOP aspects (leaks passwords and JWTs).
- Use `io.github.oshai:kotlin-logging-jvm` (`log.debug { "..." }`) so disabled debug calls skip string formatting entirely.
- Pass throwables as the final argument on `ERROR` logs for full stack traces, and log expected `BusinessException` at `WARN` without stack traces.

---

## 6. In Production: Loki/OpenSearch vs. Datadog Logs & AWS

| Stack | Strengths | Cost & Ops Notes |
|-------|-----------|------------------|
| **Grafana Alloy + Loki** | Low RAM/storage cost via labels + Structured Metadata | Keep labels low-cardinality; slower than OpenSearch for ad-hoc full-text analytics |
| **OpenSearch / ELK** | Rich full-text search and aggregations | High cluster RAM/disk and shard management cost |
| **Datadog Logs** | Auto-parses ECS JSON and links `trace.id` straight to APM traces | Use **Exclusion Filters** to drop `/actuator/health` and noisy `INFO` logs from indexing (archive to S3 instead) to cut monthly bills 50%+ |
| **AWS CloudWatch Logs + S3/Athena** | Native ECS/EKS/Lambda integration; cheap long-term audit queries via S3 + Athena | Cap hot CloudWatch retention to 14–30 days and export compliance archives to S3 |

---

## 7. FAQ (Interview Prep)

### Q1. Why log JSON to `stdout` instead of local rotating files in containers?

Containers are ephemeral; writing structured JSON to `stdout` decouples applications from disk rotation and lets node-level collectors (Grafana Alloy, Fluent Bit, Datadog Agent) ship logs reliably.

### Q2. Why must `traceId` stay out of Loki labels?

Every unique label set creates a new Loki stream. Storing `traceId` as a label causes unbounded stream explosion—use `structured_metadata` instead.

---

## Summary

### Quick Checklist

- [ ] Is Spring Boot 4 native ECS JSON logging (`logging.structured.format.console: ecs`) enabled?
- [ ] Is `X-Request-ID` validated against Log Injection and cleared in `finally`?
- [ ] Have you migrated from EOL Promtail to **Grafana Alloy**, storing `trace_id` in `structured_metadata`?
- [ ] Are passwords, tokens, and PII guaranteed excluded from AOP and error logs?
- [ ] Are hot log retention and cold audit archives (S3 + Athena) separated to control cost?

---

Next, Part 8 covers **Production Verification with Testcontainers (`@ServiceConnection`), WireMock Fault Injection, ArchUnit, and k6 Load Testing**.

[Next: Part 8 - Production Verification](/en/blog/springboot-practical-guide-8)
