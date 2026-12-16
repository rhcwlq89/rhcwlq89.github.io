---
title: "Spring Boot Pre-Interview Guide Part 3: Documentation & AOP — Spring Boot 4 · Kotlin 2.3 Swagger, MDC, Aspect Operations"
description: "On a Spring Boot 4 + Kotlin 2.3 stack — SpringDoc/Swagger conventions, MDC-based request tracing with sensitive-data masking, and separating cross-cutting concerns with AOP. The Documentation, Logging, and AOP areas that decide pre-interview score swings, written from an evaluator's perspective. Series Part 3."
pubDate: "2026-01-13T10:00:00+09:00"
updatedDate: "2026-12-17T02:45:00+09:00"
lang: en
tags: ["Spring Boot", "Kotlin", "Swagger", "Logging", "AOP", "Backend", "Interview", "Practical Guide"]
heroImage: "../../../assets/SpringBootPreInterviewGuide3.png"
---

## Introduction

Documentation, logging, and AOP are where pre-interview submissions visibly diverge. A working Swagger UI, request IDs in every log line, and AOP-separated cross-cutting concerns signal operational awareness. Stale Springfox dependencies, blanket-INFO logging, or AOP misused for business branching signal the opposite.

Parts 1 and 2 covered the four-layer architecture and database/testing strategy. Part 3 covers the observability and operational layer on top — the signals that tell an evaluator "this developer understands production."

Target reader: a junior backend developer who knows Spring but isn't sure how evaluators read this area.

See the [previous post](/en/blog/spring-boot-pre-interview-guide-2) for Database & Testing.

- Part 1 — [Core Application Layer](/en/blog/spring-boot-pre-interview-guide-1)
- Part 2 — [Database & Testing](/en/blog/spring-boot-pre-interview-guide-2)
- <strong>Part 3 — Documentation & AOP (this post)</strong>
- Part 4 — [Performance & Optimization](/en/blog/spring-boot-pre-interview-guide-4)
- Part 5 — [Security & Authentication](/en/blog/spring-boot-pre-interview-guide-5)
- Part 6 — [DevOps & Deployment](/en/blog/spring-boot-pre-interview-guide-6)
- Part 7 — [Advanced Patterns](/en/blog/spring-boot-pre-interview-guide-7)

---

## TL;DR

- <strong>Minimal SpringDoc is enough to score</strong> — `@Tag`, `@Operation(summary)`, and key `@ApiResponse` annotations cover the evaluator's needs. Filling every field with `@Schema` wastes task time.
- <strong>Drop the logging-performance myths</strong> — `{}` placeholders are the default. `isDebugEnabled()` guards are only needed around expensive `toString()` calls or logging inside loops.
- <strong>MDC handles single-app request tracing</strong> — drop a request ID into thread-local and Logback's `%X{key}` pattern stamps it on every log line automatically. Distributed tracing is out of scope for pre-interview tasks.
- <strong>AOP belongs on cross-cutting concerns only</strong> — logging, transactions, and retry are correct targets. Using AOP for business branching makes the code untraceable.
- <strong>Know the self-invocation trap</strong> — calling a `@Retry` method from within the same class bypasses the proxy, so the advice never fires. The fix is to move the dependency to a separate bean.

---

## 1. API Documentation — SpringDoc/Swagger

### 1.1 How SpringDoc Works and Basic Setup

<strong>SpringDoc OpenAPI scans annotations at startup, builds an OpenAPI JSON spec, and serves it so Swagger UI can render a live playground.</strong>

At runtime, SpringDoc scans `@Tag`, `@Operation`, and `@Schema`, produces the spec at `/v3/api-docs` (or a custom path), and Swagger UI at `/swagger-ui.html` consumes that JSON to render the interactive UI.

```mermaid
flowchart LR
    A["Controller annotations\n@Tag · @Operation · @Schema"] --> B["SpringDoc scanner\n(runtime)"]
    B --> C["OpenAPI spec JSON\n/v3/api-docs"]
    C --> D["Swagger UI\n/swagger-ui.html"]
    D --> E["Browser playground"]
```

> <strong>Note</strong>: Springfox has compatibility issues with Spring Boot 2.6+ and is no longer maintained. SpringDoc OpenAPI is the current standard.

> <strong>Note</strong>: Spring Boot 4 + Kotlin 2.3 project setup (kotlin-spring · kotlin-jpa plugins) is covered in Part 1 §1.1. This post focuses on the Documentation, Logging, and AOP layers that run on top of that foundation.

<strong>Versions — pick the SpringDoc line that matches your Spring Boot</strong>

SpringDoc ships separate lines per Spring Boot major. Check the Spring Boot version your task is built on first, then pick the matching SpringDoc line.

| Spring Boot | SpringDoc line | Recommended (2026) | Notes |
|-------------|----------------|--------------------|-------|
| 4.x | `3.x` | <strong>3.0.x (3.0.3+)</strong> | Java 17+, Jakarta EE 11, OpenAPI 3.1 support |
| 3.x (LTS) | `2.x` | <strong>2.8.x (2.8.17+)</strong> | BOM available since 2.8.7, still actively maintained |
| 2.x | `1.x` | 1.8.0 | Legacy — unlikely on a new task |

<strong>Dependency (Kotlin DSL)</strong>

```kotlin
// build.gradle.kts
dependencies {
    // Spring Boot 4.x
    implementation("org.springdoc:springdoc-openapi-starter-webmvc-ui:3.0.3")

    // Spring Boot 3.x (LTS) — when the codebase is pinned to LTS
    // implementation("org.springdoc:springdoc-openapi-starter-webmvc-ui:2.8.17")
}
```

<details>
<summary><strong>More detail — Version catalog setup</strong></summary>

```kotlin
// settings.gradle.kts (version catalog)
dependencyResolutionManagement {
    versionCatalogs {
        create("libs") {
            library("springdoc", "org.springdoc", "springdoc-openapi-starter-webmvc-ui").version("3.0.3")
        }
    }
}
```

```kotlin
// build.gradle.kts (referencing the catalog)
dependencies {
    implementation(libs.springdoc)
}
```

</details>

> <strong>Note</strong>: For WebFlux, swap in `springdoc-openapi-starter-webflux-ui`. Only the artifact name changes — same line, same version.

<strong>Core application.yml options</strong>

| Setting | Description | Default |
|---------|-------------|---------|
| `api-docs.path` | OpenAPI JSON spec path | `/v3/api-docs` |
| `swagger-ui.path` | Swagger UI path | `/swagger-ui.html` |
| `tags-sorter` | Controller sort (`alpha`, declaration order) | Declaration order |
| `operations-sorter` | API sort (`alpha`, `method`) | Declaration order |

```yaml
springdoc:
  api-docs:
    path: /api-docs
  swagger-ui:
    path: /swagger-ui.html
    tags-sorter: alpha
    operations-sorter: alpha
  default-consumes-media-type: application/json
  default-produces-media-type: application/json
```

<strong>OpenApiConfig (Kotlin)</strong>

A single bean that collects the API metadata — title, version, contact, server URL — in one place. Once registered, SpringDoc picks it up automatically and embeds it in the generated OpenAPI spec. SpringDoc works without this bean, but a Swagger UI with an empty title and version reads as "left at defaults," so it's worth wiring up this one config.

```kotlin
@Configuration
class OpenApiConfig {

    @Bean
    fun openAPI(): OpenAPI {
        return OpenAPI()
            .info(
                Info()
                    .title("Product API")
                    .description("Product Management API Documentation")
                    .version("v1.0.0")
                    .contact(Contact().name("Developer").email("dev@example.com"))
            )
            .servers(listOf(Server().url("http://localhost:8080").description("Local Server")))
    }
}
```


### 1.2 Controller and DTO Annotations — Minimal vs Excessive

<strong>Verdict: `@Tag`, `@Operation(summary)`, and key `@ApiResponse` annotations are sufficient for evaluation.</strong> Every minute spent filling out `@Schema` on every field is a minute not spent on core feature completeness.

| Area | Minimal (recommended) | Excessive (not recommended) |
|------|-----------------------|----------------------------|
| API description | `@Operation(summary = "…")` | `description`, every error case in `@ApiResponse` |
| Parameters | `@Parameter` on path variables only | Full description on every query param |
| DTO fields | Class-level `@Schema(description)` | Per-field `@Schema(example, minimum, maxLength)` |

<strong>Controller example (Kotlin)</strong>

This is the "Minimum" column from the table above, applied directly. One `@Tag` on the class, one `@Operation(summary)` per method with two or three key `@ApiResponse` entries, and a single-line `@Parameter` on each path variable. That much already gives Swagger UI clean grouping, summaries, and response codes.

```kotlin
@Tag(name = "Product", description = "Product Management API")
@RestController
@RequestMapping("/api/v1/products")
class ProductController(private val productService: ProductService) {

    @Operation(summary = "Get product details")
    @ApiResponses(
        ApiResponse(responseCode = "200", description = "Successfully retrieved"),
        ApiResponse(responseCode = "404", description = "Product not found")
    )
    @GetMapping("/{productId}")
    fun findProductDetail(
        @Parameter(description = "Product ID", example = "1")
        @PathVariable productId: Long
    ): CommonResponse<FindProductDetailResponse> {
        return CommonResponse.success(productService.findProductDetail(productId))
    }

    @Operation(summary = "Register product")
    @ApiResponses(
        ApiResponse(responseCode = "201", description = "Successfully registered"),
        ApiResponse(responseCode = "400", description = "Bad request")
    )
    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    fun registerProduct(@Valid @RequestBody request: RegisterProductRequest): CommonResponse<Long> {
        return CommonResponse.success(productService.registerProduct(request.toCommand()))
    }
}
```


<strong>Price field type tradeoffs</strong>

| Type | Pros | Cons | Use when |
|------|------|------|----------|
| `Int`/`Long` | Simple, fast | No decimals, overflow risk | Counts, IDs |
| `BigDecimal` | Precision guaranteed, decimal support | Verbose operations, serialization care | Prices, amounts, ratios |

The DTO below shows the `BigDecimal` choice from the table, with `@Schema` applied at §1.2's "Minimum" level — one annotation on the class and one short one per field. Filling in `example`, `minimum`, `maxLength` for every field was deliberately skipped.

```kotlin
@Schema(description = "Product registration request")
data class RegisterProductRequest(
    @field:NotBlank
    @field:Size(max = 100)
    @Schema(description = "Product name", example = "Fresh Apple")
    val name: String?,

    @field:NotNull
    @field:DecimalMin(value = "0", inclusive = false)
    @Schema(description = "Price", example = "10000.00")
    val price: BigDecimal?,

    @field:NotNull
    @Schema(description = "Category", example = "FOOD")
    val category: ProductCategoryType?
)
```

### 1.3 Allowing Swagger Paths in Spring Security

When `SecurityConfig` is present, `/swagger-ui/**` and `/v3/api-docs/**` return 401/403. If the evaluator cannot reach Swagger UI, the documentation work is invisible.

```kotlin
@Configuration
@EnableWebSecurity
class SecurityConfig {

    @Bean
    fun securityFilterChain(http: HttpSecurity): SecurityFilterChain {
        return http
            .csrf { it.disable() }
            .authorizeHttpRequests { auth ->
                auth
                    .requestMatchers(
                        "/swagger-ui/**",
                        "/swagger-ui.html",
                        "/api-docs/**",
                        "/v3/api-docs/**"
                    ).permitAll()
                    .anyRequest().authenticated()
            }
            .build()
    }
}
```

<details>
<summary><strong>More detail — Adding bearerAuth scheme for JWT environments</strong></summary>

In a JWT-secured app, add a `bearerAuth` security scheme so the evaluator can paste a token directly in Swagger UI.

```kotlin
@Configuration
class OpenApiConfig {

    @Bean
    fun openAPI(): OpenAPI {
        val securityScheme = SecurityScheme()
            .type(SecurityScheme.Type.HTTP)
            .scheme("bearer")
            .bearerFormat("JWT")
            .`in`(SecurityScheme.In.HEADER)
            .name("Authorization")

        val securityRequirement = SecurityRequirement().addList("bearerAuth")

        return OpenAPI()
            .info(Info().title("Product API").version("v1.0.0"))
            .addSecurityItem(securityRequirement)
            .components(Components().addSecuritySchemes("bearerAuth", securityScheme))
    }
}
```

</details>

> <strong>Caution — Always disable Swagger in `prod`</strong>:
> Leaving `/swagger-ui/**` and `/v3/api-docs/**` open via `permitAll()` in production exposes your entire internal API surface.
> Disable both spec generation and the UI in `application-prod.yml` (and optionally annotate `OpenApiConfig` with `@Profile("!prod")`).

```yaml
# application-prod.yml
springdoc:
  api-docs:
    enabled: false
  swagger-ui:
    enabled: false
```

### 1.4 Aside: SpringDoc vs REST Docs — Decision Criteria

<strong>For a pre-interview task, SpringDoc is the right call.</strong> Setup is minimal and the Try it out feature lets the evaluator test APIs immediately without curl.

REST Docs generates documentation only when tests pass, enforcing code-doc synchronization. That guarantee matters in financial and public-sector APIs where accuracy is the core requirement.

| Criterion | SpringDoc (Swagger) | REST Docs |
|-----------|---------------------|-----------|
| Doc generation | Annotation-based | Test-based |
| Code-doc sync | Manual | Enforced by failing tests |
| Runtime dependency | Yes (ships in production) | No (build-time only) |
| Try it out | Built-in | Requires separate setup |
| Learning curve | Low | High |
| Production code intrusion | Annotations required | None (test code only) |

<details>
<summary><strong>More detail — REST Docs dependencies, test code, and AsciiDoc template</strong></summary>

<strong>Dependencies (build.gradle.kts)</strong>

```kotlin
plugins {
    id("org.asciidoctor.jvm.convert") version "4.0.5"
}

val asciidoctorExt: Configuration by configurations.creating
val snippetsDir by extra { file("build/generated-snippets") }

dependencies {
    asciidoctorExt("org.springframework.restdocs:spring-restdocs-asciidoctor")
    testImplementation("org.springframework.restdocs:spring-restdocs-mockmvc")
}

tasks.test { outputs.dir(snippetsDir) }

tasks.asciidoctor {
    inputs.dir(snippetsDir)
    configurations(asciidoctorExt.name)
    dependsOn(tasks.test)
}

tasks.register<Copy>("copyDocument") {
    dependsOn(tasks.asciidoctor)
    from(file("build/docs/asciidoc"))
    into(file("src/main/resources/static/docs"))
}

tasks.build { dependsOn("copyDocument") }
```

<strong>Test code (Kotlin)</strong>

```kotlin
@WebMvcTest(ProductController::class)
@AutoConfigureRestDocs
class ProductControllerDocsTest {

    @Autowired private lateinit var mockMvc: MockMvc
    @MockkBean private lateinit var productService: ProductService

    @Test
    @DisplayName("Get product detail API")
    fun findProductDetail() {
        val response = FindProductDetailResponse(1L, "Fresh Apple", 10000, ProductCategoryType.FOOD, true, LocalDateTime.now())
        every { productService.findProductDetail(1L) } returns response

        mockMvc.perform(get("/api/v1/products/{productId}", 1L).accept(MediaType.APPLICATION_JSON))
            .andExpect(status().isOk)
            .andDo(document("product-detail",
                pathParameters(parameterWithName("productId").description("Product ID")),
                responseFields(
                    fieldWithPath("code").description("Response code"),
                    fieldWithPath("message").description("Response message"),
                    fieldWithPath("data.id").description("Product ID"),
                    fieldWithPath("data.name").description("Product name"),
                    fieldWithPath("data.price").description("Price"),
                    fieldWithPath("data.category").description("Category"),
                    fieldWithPath("data.enabled").description("Enabled status"),
                    fieldWithPath("data.createdAt").description("Created at")
                )
            ))
    }
}
```

<strong>AsciiDoc template (src/docs/asciidoc/index.adoc)</strong>

```asciidoc
= Product API Documentation
:doctype: book
:icons: font
:source-highlighter: highlightjs
:toc: left
:toclevels: 2

== Product API

=== Get Product Details

operation::product-detail[snippets='path-parameters,response-fields,curl-request,http-response']
```

</details>

---

## 2. Logging Strategy — SLF4J · MDC · Masking

### 2.1 Logback Configuration and Profile Splitting

<strong>Spring Boot's default logging implementation is Logback — it ships with `spring-boot-starter`, no extra dependency needed.</strong>

For quick setup, configure levels and pattern in `application.yml`. Add `logback-spring.xml` when you need profile branching and rolling file policies.

The design carries three intentions. <strong>(1)</strong> `<springProfile>` splits both root and package loggers per environment so prod isn't drowned in DEBUG noise. <strong>(2)</strong> The `CONSOLE` appender writes to stdout, letting the container log collector (Docker/Kubernetes) handle the rest. <strong>(3)</strong> The `FILE` appender rolls every 100 MB, keeps 30 days, and enforces a 3 GB `totalSizeCap` to prevent disk exhaustion.

```yaml
# application.yml — basic logging
logging:
  level:
    root: INFO
    com.example.app: DEBUG
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
  pattern:
    console: "%d{yyyy-MM-dd HH:mm:ss.SSS} [%thread] [%X{requestId}] %-5level %logger{36} - %msg%n"
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<configuration>
    <springProfile name="local">
        <property name="LOG_LEVEL" value="DEBUG"/>
        <logger name="com.example.app" level="DEBUG"/>
        <logger name="org.hibernate.SQL" level="DEBUG"/>
    </springProfile>
    <springProfile name="prod">
        <property name="LOG_LEVEL" value="INFO"/>
    </springProfile>

    <appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
        <encoder>
            <pattern>%d{yyyy-MM-dd HH:mm:ss.SSS} [%thread] [%X{requestId}] %-5level %logger{36} - %msg%n</pattern>
        </encoder>
    </appender>

    <appender name="FILE" class="ch.qos.logback.core.rolling.RollingFileAppender">
        <file>logs/application.log</file>
        <rollingPolicy class="ch.qos.logback.core.rolling.SizeAndTimeBasedRollingPolicy">
            <fileNamePattern>logs/application.%d{yyyy-MM-dd}.%i.log.gz</fileNamePattern>
            <maxFileSize>100MB</maxFileSize>
            <maxHistory>30</maxHistory>
            <totalSizeCap>3GB</totalSizeCap>
        </rollingPolicy>
        <encoder>
            <pattern>%d{yyyy-MM-dd HH:mm:ss.SSS} [%thread] [%X{requestId}] %-5level %logger{36} - %msg%n</pattern>
        </encoder>
    </appender>

    <root level="${LOG_LEVEL:-INFO}">
        <appender-ref ref="CONSOLE"/>
        <appender-ref ref="FILE"/>
    </root>
</configuration>
```

> <strong>Production note</strong>: Setting only `maxFileSize` and `maxHistory` without `totalSizeCap` still lets a traffic spike fill the disk before day 30. In Docker/Kubernetes production environments, drop the `FILE` appender altogether and stream structured JSON logs to stdout only.

<strong>Structured JSON logs — native support since Spring Boot 3.4</strong>

In production, anything feeding ELK/Loki/etc. wants JSON-formatted logs. Previously you wired in `logstash-logback-encoder` (or a similar encoder) inside `logback-spring.xml`. Since Spring Boot 3.4 you can flip it on with a single property — no extra dependency. Spring Boot 4.0 expanded the format options further.

```yaml
logging:
  structured:
    format:
      console: logstash   # also: ecs, gelf — pick what your collector expects
```

You don't need this for the task itself, but mentioning in the README that you considered the log-collection pipeline scores easy bonus points.

### 2.2 Log Level Selection

<strong>One-line rule: INFO for business events, DEBUG for debugging detail, ERROR only for things that need immediate action.</strong>

| Level | Purpose | Examples |
|-------|---------|---------|
| <strong>ERROR</strong> | Needs immediate response | DB connection failure, external API outage |
| <strong>WARN</strong> | Potential issue, monitor | Retry triggered, threshold approaching |
| <strong>INFO</strong> | Key business events | Order placed, payment succeeded |
| <strong>DEBUG</strong> | Development/debugging detail | Method entry, parameter values |
| <strong>TRACE</strong> | Very fine-grained detail | Per-iteration values inside loops |

Applied per method, the table fixes a natural pattern — <strong>log parameters with `debug` right after entry, log the completed business event with `info`, and use `warn` for normal-but-attention branches like not-found.</strong> The `ProductService` below follows that pattern.

```kotlin
import org.springframework.data.repository.findByIdOrNull

@Service
class ProductService(private val productRepository: ProductRepository) {
    private val log = LoggerFactory.getLogger(javaClass)

    @Transactional
    fun registerProduct(command: RegisterProductCommand): Long {
        log.debug("Register product request: name={}, price={}", command.name, command.price)

        val saved = productRepository.save(Product(command.name, command.price, command.category))
        log.info("Product registered: productId={}", saved.id)

        return saved.id!!
    }

    fun findProductDetail(productId: Long): FindProductDetailResponse {
        log.debug("Find product: productId={}", productId)

        val product = productRepository.findByIdOrNull(productId)
            ?: run {
                log.warn("Product not found: productId={}", productId)
                throw NotFoundException()
            }

        return FindProductDetailResponse.from(product)
    }
}
```

> <strong>Note</strong>: `JpaRepository.findById(id)` returns `Optional<T>`, so `?: run { … }` won't fire. Spring Data ships a Kotlin extension `findByIdOrNull(id)` that returns `T?`, which composes naturally with the elvis operator (`?:`). If you'd rather keep the `Optional`, use `.orElseThrow { … }` like the Java example.


### 2.3 MDC for Request Tracing

<strong>MDC (Mapped Diagnostic Context) = store key-value pairs in thread-local storage; Logback's `%X{key}` pattern then stamps them on every log line automatically.</strong>

Assign a unique request ID per request, and you can grep all logs for a single request in one pass.

```mermaid
sequenceDiagram
    participant Client
    participant MdcFilter
    participant MDC
    participant Controller
    participant Service
    participant Logger

    Client->>MdcFilter: HTTP request (X-Request-ID: abc123)
    MdcFilter->>MDC: put("requestId", "abc123")
    MdcFilter->>Controller: filterChain.doFilter()
    Controller->>Service: business call
    Service->>Logger: log.info("Product registered: …")
    Logger-->>Client: [abc123] Product registered: … (auto-stamped)
    Note over MdcFilter: finally MDC.clear()
```

The `MdcFilter` below is the second box in that diagram. Extending `OncePerRequestFilter` guarantees one execution per request, and `@Order(HIGHEST_PRECEDENCE)` puts it ahead of every other filter so every downstream log line carries the `requestId`. The `try-finally` is the critical part: the response *must* call `MDC.clear()` — otherwise the next request reused on the same thread inherits a stale ID and writes it under the wrong correlation tag.

```kotlin
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class MdcFilter : OncePerRequestFilter() {

    companion object {
        const val REQUEST_ID = "requestId"
        private val SAFE_ID_PATTERN = Regex("^[a-zA-Z0-9._-]{1,64}$")
    }

    override fun doFilterInternal(
        request: HttpServletRequest,
        response: HttpServletResponse,
        filterChain: FilterChain
    ) {
        val incoming = request.getHeader("X-Request-ID")
        val requestId = if (incoming != null && SAFE_ID_PATTERN.matches(incoming)) {
            incoming
        } else {
            UUID.randomUUID().toString().substring(0, 8)
        }

        try {
            MDC.put(REQUEST_ID, requestId)
            response.setHeader("X-Request-ID", requestId)
            filterChain.doFilter(request, response)
        } finally {
            MDC.clear()
        }
    }
}
```

> <strong>Two production pitfalls — header sanitization and `@Async` propagation</strong>:
> - <strong>Prevent Log Injection</strong>: Accepting an untrusted `X-Request-ID` header without validating characters and length lets callers inject `\r\n` and forge log lines.
> - <strong>`@Async` and thread-pool propagation</strong>: Because MDC is `ThreadLocal`-backed, worker threads do not inherit it automatically. Copy `MDC.getCopyOfContextMap()` via a custom `TaskDecorator` (or use Micrometer Context Propagation).
> - <strong>Distributed tracing (Spring Boot 4)</strong>: Once tracing must span services, add Spring Boot 4's official `spring-boot-starter-opentelemetry` (OTLP) for automatic `traceId`/`spanId` MDC correlation. For a pre-interview task, `MdcFilter` is the right scope.

### 2.4 Sensitive Data Masking

<strong>Rule: mask only at log output time. Business logic always operates on the original data.</strong>

```kotlin
object MaskingUtils {

    fun maskEmail(email: String?): String {
        if (email.isNullOrBlank()) return "***"
        val atIndex = email.indexOf('@')
        if (atIndex <= 1) return "***"
        return email.substring(0, 2) + "***" + email.substring(atIndex)
    }

    fun maskPhone(phone: String?): String {
        if (phone.isNullOrBlank() || phone.length < 7) return "***"
        return phone.substring(0, 3) + "****" + phone.takeLast(4)
    }

    fun maskCardNumber(cardNumber: String?): String {
        if (cardNumber.isNullOrBlank() || cardNumber.length < 4) return "***"
        return "*".repeat(cardNumber.length - 4) + cardNumber.takeLast(4)
    }
}
```

At the call site, business logic still works against the raw `member` object — only the arguments going into `log.info(...)` are wrapped through `MaskingUtils`. The example below shows that shape.

```kotlin
// Usage
fun findMemberDetail(memberId: Long): MemberDetailResponse {
    val member = memberRepository.findByIdOrNull(memberId)
        ?: throw NotFoundException("Member not found")

    log.info(
        "Member lookup complete: memberId={}, email={}, phone={}",
        member.id,
        MaskingUtils.maskEmail(member.email),   // ho***@example.com
        MaskingUtils.maskPhone(member.phone)    // 010****1234
    )

    return MemberDetailResponse.from(member)
}
```

### 2.5 Aside: Logging Performance Myths

<strong>Myth 1 — String concatenation equals `{}` placeholders</strong>

```kotlin
// Anti-pattern — concatenation runs even when DEBUG is off
log.debug("User " + userId + " requested " + itemCount + " items")

// Correct — concatenation is skipped when DEBUG is disabled
log.debug("User {} requested {} items", userId, itemCount)
```

<strong>Myth 2 — `isDebugEnabled()` guards are always needed</strong>

Guards are only necessary in two situations.

```kotlin
// Case 1 — expensive toString()
if (log.isDebugEnabled) {
    log.debug("Request details: {}", expensiveJsonSerialization(request))
}

// Case 2 — logging inside a loop
items.forEach { item ->
    if (log.isDebugEnabled) {
        log.debug("Processing item: {}", item.toDetailString())
    }
}

// Unnecessary — {} defers evaluation already
if (log.isDebugEnabled) {
    log.debug("User {} logged in", userId)  // guard adds no value here
}
```

---

## 3. AOP — Separating Cross-Cutting Concerns

<strong>AOP (Aspect-Oriented Programming) is a technique for pulling non-business code — logging, transactions, retries, authorization checks — that wraps around business methods into separate objects.</strong> The "code that wraps around many methods" is called a <strong>cross-cutting concern</strong>.

The pain point is how often this code shows up. Adding entry/exit logs to a Service with 30 methods means 30 `log.info(...)` lines at each method's start and end — 60 lines of boilerplate that have nothing to do with the actual business logic. Changing the log format means editing 30 places at once.

```kotlin
// Without AOP — the same pattern repeats in every method
fun registerProduct(...): Long {
    log.info("[START] registerProduct")                       // ← boilerplate
    val start = System.currentTimeMillis()                    // ← boilerplate
    try {
        val saved = repository.save(...)                      // ← actual business logic
        log.info("[END] registerProduct - {}ms", elapsed())   // ← boilerplate
        return saved.id!!
    } catch (e: Exception) {
        log.error("[ERROR] registerProduct - {}", e.message)  // ← boilerplate
        throw e
    }
}

// With AOP — only the business logic remains
@Loggable   // ← one annotation handles start/end/error logs across all 30 methods
fun registerProduct(...): Long {
    val saved = repository.save(...)
    return saved.id!!
}
```

`@Loggable` is a hypothetical annotation here, but the real Aspects we'll build in §3.2–§3.5 (`RequestLoggingAspect`, `@ExecutionTime`, `@Retry`) follow exactly this shape. Changing the log format means editing the Aspect once.

<strong>Core terms</strong>

| Term | Definition |
|------|------------|
| <strong>Aspect</strong> | A class collecting cross-cutting concerns (declared with `@Aspect`) |
| <strong>JoinPoint</strong> | A point where Advice can run. In Spring AOP, the only JoinPoint is method execution |
| <strong>Pointcut</strong> | An expression that picks which JoinPoints get Advice (`@annotation(...)`, `within(...)`, etc.) |
| <strong>Advice</strong> | The action to run at a JoinPoint: `@Before`, `@Around`, `@AfterReturning`, `@AfterThrowing` |
| <strong>Weaving</strong> | Wiring Aspects into target beans. Spring weaves at runtime by generating proxies |

<strong>Spring AOP is runtime-proxy based.</strong> When the context starts, Spring wraps each target bean in either a CGLIB subclass (for classes) or a JDK Dynamic Proxy (for interfaces), and hands those proxies — not the originals — to other beans during injection. Method calls that match a Pointcut are intercepted by the proxy, which runs the Advice and then delegates to the original method. This "must go through the proxy" rule is the root cause of the self-invocation trap in §3.4.

> <strong>Note — Spring Boot 4 AOP starter rename</strong>:
> With Spring Boot 4's modularization, `spring-boot-starter-aop` was renamed to <strong>`spring-boot-starter-aspectj`</strong>. Add `implementation("org.springframework.boot:spring-boot-starter-aspectj")` to use `@Aspect`.

### 3.1 Filter vs Interceptor vs AOP — Decision Criteria

<strong>All three handle cross-cutting logic, but their application boundaries differ.</strong> Putting logic in the wrong layer creates dependency leaks or loses access to Spring context.

```mermaid
flowchart TB
    Client([Client])

    subgraph Servlet["Servlet Container"]
        Filter["Filter Chain\n(encoding, CORS, MDC, auth)"]
    end

    subgraph Spring["Spring MVC"]
        DS["DispatcherServlet"]
        Inter["Interceptor\n(preHandle / postHandle)"]
        Ctrl["Controller\n(@RestController)"]
        AOP["AOP Advice\n(@Around, @Before, @AfterReturning)"]
        Svc["Service / Repository"]
    end

    Client --> Filter --> DS --> Inter --> Ctrl
    Ctrl --> AOP --> Svc
```

| Type | Scope | Fires when | Typical use |
|------|-------|-----------|-------------|
| <strong>Filter</strong> | Servlet | Before/after DispatcherServlet | Encoding, CORS, MDC, token parsing |
| <strong>Interceptor</strong> | Spring MVC | Before/after Controller | Auth checks, common response headers |
| <strong>AOP</strong> | Spring Bean | Before/after method | Transactions, execution timing, retry |

Decision rules in one line each:
- <strong>Filter</strong> — handles the raw HTTP request and response.
- <strong>Interceptor</strong> — runs pre- and post-processing around the Controller.
- <strong>AOP</strong> — wraps business method execution in Service and Repository beans.

### 3.2 Request/Response Logging Aspect

MDC already stamps the request ID, so `RequestLoggingAspect` only needs to capture method name, URI, and duration on a single line. `[REQUEST]`/`[RESPONSE]`/`[ERROR]` prefixes make grep straightforward.

```kotlin
import tools.jackson.databind.json.JsonMapper

@Aspect
@Component
class RequestLoggingAspect(
    private val jsonMapper: JsonMapper
) {

    private val log = LoggerFactory.getLogger(javaClass)

    @Pointcut("within(@org.springframework.web.bind.annotation.RestController *)")
    fun restController() {}

    @Around("restController()")
    fun logAround(joinPoint: ProceedingJoinPoint): Any? {
        val request = (RequestContextHolder.getRequestAttributes() as? ServletRequestAttributes)?.request
        val className = joinPoint.target.javaClass.simpleName
        val methodName = joinPoint.signature.name

        log.info("[REQUEST] {} {} - {}.{}", request?.method, request?.requestURI, className, methodName)

        if (log.isDebugEnabled) {
            val args = joinPoint.args.filterNotNull()
                .filter {
                    it !is HttpServletRequest &&
                        it !is HttpServletResponse &&
                        it !is MultipartFile &&
                        it !is InputStream &&
                        it !is BindingResult
                }
            if (args.isNotEmpty()) log.debug("[REQUEST BODY] {}", toJson(args))
        }

        val startNanos = System.nanoTime()

        return try {
            val result = joinPoint.proceed()
            val durationMs = (System.nanoTime() - startNanos) / 1_000_000
            log.info("[RESPONSE] {} {} - {}ms", request?.method, request?.requestURI, durationMs)
            if (log.isDebugEnabled && result != null) log.debug("[RESPONSE BODY] {}", toJson(result))
            result
        } catch (e: Exception) {
            val durationMs = (System.nanoTime() - startNanos) / 1_000_000
            log.error("[ERROR] {} {} - {}ms - {}", request?.method, request?.requestURI, durationMs, e.message)
            throw e
        }
    }

    private fun toJson(obj: Any): String = try {
        jsonMapper.writeValueAsString(obj).take(500)
    } catch (e: Exception) {
        obj.toString().take(500)
    }
}
```

> <strong>Three production caveats</strong>:
> - <strong>Inject Jackson 3 `JsonMapper`</strong>: Spring Boot 4 defaults to immutable Jackson 3 `JsonMapper` (with `JavaTimeModule` built in). Inject the Spring-managed bean instead of calling `ObjectMapper()`.
> - <strong>PII leaks and huge payloads</strong>: Dumping raw `joinPoint.args` and `result` writes passwords, emails, and phone numbers straight to DEBUG logs. Exclude auth/payment endpoints from body logging and cap serialized output with `.take(500)`.
> - <strong>Duplicate error logs with `GlobalExceptionHandler`</strong>: If `GlobalExceptionHandler` (Part 1) already logs exceptions, catching and logging `ERROR` here logs every failure twice. Keep error-logging ownership in one place.


### 3.3 Execution Time Aspect

Mark any method with `@ExecutionTime` to log its runtime. <strong>When duration exceeds 1000ms, a WARN fires so slow methods surface immediately.</strong>

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class ExecutionTime
```

```kotlin
@Aspect
@Component
class ExecutionTimeAspect {

    private val log = LoggerFactory.getLogger(javaClass)

    @Around("@annotation(com.example.app.common.annotation.ExecutionTime)")
    fun measureExecutionTime(joinPoint: ProceedingJoinPoint): Any? {
        val className = joinPoint.target.javaClass.simpleName
        val methodName = joinPoint.signature.name
        val startNanos = System.nanoTime()

        return try {
            joinPoint.proceed()
        } finally {
            val durationMs = (System.nanoTime() - startNanos) / 1_000_000
            log.info("[EXECUTION TIME] {}.{} - {}ms", className, methodName, durationMs)
            if (durationMs > 1000) {
                log.warn("[SLOW EXECUTION] {}.{} took {}ms", className, methodName, durationMs)
            }
        }
    }
}
```

> <strong>Note</strong>: Measure elapsed time with a monotonic clock (`System.nanoTime()` or Kotlin `TimeSource.Monotonic`) rather than `System.currentTimeMillis()`. Wall-clock time can jump backward during NTP sync and report negative durations.

```kotlin
// Usage
@Service
class ProductService(private val productRepository: ProductRepository) {

    @ExecutionTime
    fun findAllProducts(): List<FindProductResponse> {
        return productRepository.findAll().map { FindProductResponse.from(it) }
    }
}
```

### 3.4 Retry Aspect and the Self-Invocation Trap

External API calls and transient network failures are the classic "fails once, succeeds the second time" scenario. Embedding the retry logic inside business methods as try-catch blocks repeats the same pattern across every callsite and buries the real logic. Pulling it out behind an annotation is one of AOP's most natural fits.

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class Retry(
    val maxAttempts: Int = 3,
    val delay: Long = 1000
)
```

```kotlin
@Aspect
@Component
class RetryAspect {

    private val log = LoggerFactory.getLogger(javaClass)

    @Around("@annotation(retry)")
    fun retry(joinPoint: ProceedingJoinPoint, retry: Retry): Any? {
        val methodName = joinPoint.signature.name
        var lastException: Exception? = null

        repeat(retry.maxAttempts) { attempt ->
            try {
                if (attempt > 0) {
                    log.info("[RETRY] {} - attempt {}/{}", methodName, attempt + 1, retry.maxAttempts)
                }
                return joinPoint.proceed()
            } catch (e: Exception) {
                lastException = e
                log.warn("[RETRY FAILED] {} - attempt {}/{} - {}",
                    methodName, attempt + 1, retry.maxAttempts, e.message)
                if (attempt < retry.maxAttempts - 1) Thread.sleep(retry.delay)
            }
        }

        log.error("[RETRY EXHAUSTED] {} after {} attempts", methodName, retry.maxAttempts)
        throw lastException!!
    }
}
```

<strong>The self-invocation trap — this is a common interview question</strong>

<strong>Spring AOP is proxy-based.</strong> When a method calls another method on the same class, it bypasses the proxy, so the advice never fires.

```kotlin
@Service
class ExternalApiService {

    fun callWithFallback() {
        callApi()  // AOP NOT applied — direct call, no proxy
    }

    @Retry(maxAttempts = 3)
    fun callApi() {
        // external API call
    }
}
```

Three workarounds:

| Approach | Example | Recommended |
|----------|---------|-------------|
| Extract to a separate bean | Create an `ApiCaller` bean and inject it | Yes — cleanest |
| `AopContext.currentProxy()` | `(AopContext.currentProxy() as ExternalApiService).callApi()` | No — pollutes code |
| Self-injection | `@Autowired private lateinit var self: ExternalApiService` | Use with care (same pattern as `@Transactional`) |

In production, prefer built-in framework support or battle-tested resilience libraries over a hand-rolled `RetryAspect`:

- <strong>Spring Boot 4 (Spring Framework 7) native `@Retryable`</strong>: Core Spring now includes built-in resilience with no external `spring-retry` dependency. Enable `@EnableResilientMethods` and annotate methods with `org.springframework.resilience.annotation.Retryable(includes = [IOException::class], maxRetries = 3, delay = 1000)`.
- <strong>Resilience4j</strong>: Choose Resilience4j when external calls also need Circuit Breaker, Rate Limiter, or Bulkhead composition.

> <strong>Three production retry rules</strong>:
> - <strong>Retry transient failures only</strong>: Catching blanket `Exception` retries non-recoverable `400 Bad Request` or domain validation errors. Restrict retries to timeouts and transient `5xx` failures.
> - <strong>Verify idempotency</strong>: Only retry read calls or writes backed by an idempotency key — blindly retrying a payment creation call causes double charges.
> - <strong>Watch Aspect `@Order` with `@Transactional`</strong>: When combining retry and transactions, place the retry Aspect *outside* the transaction boundary so each retry opens a fresh transaction after rollback.

### 3.5 Aside: Transaction Logging Aspect and `@Transactional` Limits

<strong>`@Transactional` opens, commits, and rolls back transactions, but it doesn't record any of that in the log.</strong> In production, when you need to confirm "did this request open a transaction, did it commit, did it roll back?", you have to add the logs yourself. An Aspect that wraps `@Transactional` methods with START/COMMIT/ROLLBACK markers gives you that visibility.

Combining `@Before`, `@AfterReturning`, and `@AfterThrowing` lets you trace each transaction boundary:

```kotlin
@Aspect
@Component
class TransactionLoggingAspect {

    private val log = LoggerFactory.getLogger(javaClass)

    @Before("@annotation(transactional)")
    fun logTransactionStart(joinPoint: JoinPoint, transactional: Transactional) {
        val readOnly = if (transactional.readOnly) "(readOnly)" else ""
        log.debug("[TX START{}] {}", readOnly, joinPoint.signature.name)
    }

    @AfterReturning("@annotation(org.springframework.transaction.annotation.Transactional)")
    fun logTransactionCommit(joinPoint: JoinPoint) {
        log.debug("[TX COMMIT] {}", joinPoint.signature.name)
    }

    @AfterThrowing(
        pointcut = "@annotation(org.springframework.transaction.annotation.Transactional)",
        throwing = "ex"
    )
    fun logTransactionRollback(joinPoint: JoinPoint, ex: Exception) {
        log.warn("[TX ROLLBACK] {} - {}", joinPoint.signature.name, ex.message)
    }
}
```

> <strong>Note</strong>: This Aspect wraps the annotated method, not the actual DB transaction boundary. Spring's `TransactionInterceptor` decides the real commit/rollback, so these log lines don't always align exactly with the DB transaction. For precise TX event hooks, use `TransactionSynchronizationManager`.

---

## Recap

- <strong>Minimal Swagger is the goal</strong> — `@Tag`, `@Operation(summary)`, and Security path allowance so the evaluator can test immediately. Nothing more is needed to score well.
- <strong>Profile-split Logback is the baseline</strong> — local runs DEBUG, prod runs INFO. `<springProfile>` in `logback-spring.xml` handles the switch without code changes.
- <strong>MDC completes single-app request tracing</strong> — `MdcFilter` sets the request ID; `%X{requestId}` stamps it on every line. Distributed tracing is out of scope.
- <strong>AOP for cross-cutting only</strong> — logging, execution timing, and retry are the right targets. Business branching in AOP produces code that cannot be traced or debugged.
- <strong>Self-invocation is a proxy question</strong> — the answer is always "the call bypasses the proxy." The fix is to extract the behavior into a separate Spring bean.

Part 4 moves into Performance & Optimization — N+1 queries, pagination, caching, and connection pools. The observability baseline built here lets you prove every optimization with numbers rather than guesses.

---

## Appendix

### Pre-Submission Quick Checklist

- [ ] Is Swagger UI reachable at `/swagger-ui.html`?
- [ ] If using Spring Security, are `/swagger-ui/**` and `/v3/api-docs/**` permitted, and is Swagger disabled in `prod`?
- [ ] Do logs include a request ID for tracing?
- [ ] Are sensitive fields (passwords, card numbers, etc.) masked before logging?
- [ ] Are log levels used correctly across ERROR / WARN / INFO / DEBUG?
- [ ] If AOP is used, is it explained in the README?
- [ ] Are there any self-invocation cases? If so, is the dependency extracted to a separate bean?

### What Scores Points vs What to Skip

| Item | Effect | Worth doing |
|------|--------|:-----------:|
| Swagger UI accessible | Evaluator can test immediately | Yes |
| Request ID logging (MDC) | Traceable logs | Yes |
| Execution time logging AOP | Demonstrates performance awareness | Yes |
| API versioning (`/v1/`) | Shows scalability thinking | Yes |
| Detailed `@Schema` on every field | Low ROI for time spent | No |
| REST Docs setup | Overkill for task scope | No |
| Distributed tracing (Zipkin, etc.) | Infrastructure required, out of scope | No |
| 100% test coverage | Core feature completeness matters more | No |

### File Structure Example

```text
src/main/kotlin/com/example/app/
├── common/
│   ├── annotation/
│   │   ├── ExecutionTime.kt
│   │   └── Retry.kt
│   ├── aop/
│   │   ├── RequestLoggingAspect.kt
│   │   ├── ExecutionTimeAspect.kt
│   │   ├── RetryAspect.kt
│   │   └── TransactionLoggingAspect.kt
│   ├── filter/
│   │   └── MdcFilter.kt
│   └── util/
│       └── MaskingUtils.kt
├── config/
│   ├── OpenApiConfig.kt
│   └── SecurityConfig.kt
└── ...
```
