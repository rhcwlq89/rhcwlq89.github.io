---
title: "CloudFront CDN in Practice (5) — Migrating from S3 Presigned URLs to CloudFront Signed URLs"
description: "A practical guide to migrating private S3 assets from Presigned URLs to CloudFront Signed URLs and OAC with zero downtime: excluding signatures from the cache key, decoupling TTL from expiration, phased rollout (Phase 0–6), app abstraction, and realistic expectations"
pubDate: "2026-12-14T19:45:00+09:00"
lang: en
tags: ["CloudFront", "CDN", "AWS", "S3", "Signed URL", "OAC", "Spring Boot", "Kotlin"]
heroImage: "../../../assets/CloudfrontCdnGuide5.png"
---

## Introduction

Through [Part 4](/en/blog/cloudfront-cdn-guide-4), we covered CloudFront fundamentals, origin integration, operations, and media serving. In real production work, however, you rarely start from a blank slate. The most common task is putting a CDN in front of a live service that already serves images and files from a <strong>private S3 bucket using Presigned URLs</strong> — without breaking access control.

Many teams delay this migration because they worry a CDN will expose private files. Others try the opposite shortcut — swapping the hostname to CloudFront — and run straight into signature errors or a 0% cache hit rate.

This Part 5 walks through the end-to-end zero-downtime migration from S3 Presigned URLs to <strong>CloudFront Signed URLs with Origin Access Control</strong>. Where [Part 3](/en/blog/cloudfront-cdn-guide-3) §1 introduced the Signed URL concept, this post covers the concrete design decisions, phased rollout plan, application-level abstraction that avoids touching dozens of call sites, effort estimation, and realistic post-migration expectations.

- Part 1 — [How a CDN and CloudFront work](/en/blog/cloudfront-cdn-guide-1)
- Part 2 — [Putting a Spring Boot + Kotlin origin behind CloudFront](/en/blog/cloudfront-cdn-guide-2)
- Part 3 — [Private content, edge logic, security, monitoring](/en/blog/cloudfront-cdn-guide-3)
- Part 4 — [Image resizing and video transcoding](/en/blog/cloudfront-cdn-guide-4)
- <strong>Part 5 — Migrating from S3 Presigned URLs to CloudFront Signed URLs (this post)</strong>

---

## TL;DR

- <strong>Presigned URLs cannot be cached effectively.</strong> Every request gets a different signature and hits S3 directly. Swapping only the domain to CloudFront breaks the signature and still misses the cache.
- <strong>CloudFront Signed URLs separate signature verification from the cache key.</strong> Edge servers validate the signature first, then exclude query parameters from the cache key so different users share one cached object.
- <strong>Decouple cache duration from URL expiration.</strong> Keep edge cache duration long (for example, 30 days default) while shortening URL signature expiration (for example, 6 hours) to gain both security and cache efficiency.
- <strong>Zero-downtime migration relies on abstraction and ordering.</strong> Hide URL generation behind an interface with a feature flag, and leave irreversible S3 bucket lockdown for the very last phase.
- <strong>Even a 40–50% hit rate pays off.</strong> Long-tail private media rarely hits 90% cache efficiency, yet free S3-to-CloudFront origin fetches and lower edge egress pricing still cut origin load and transfer costs.

---

## 1. Why S3 Presigned URLs Do Not Cache

Private assets such as profile photos, document attachments, and user reports belong in a private S3 bucket. The standard initial implementation has the backend issue an S3 <strong>Presigned URL</strong> so the client can download the file directly.

This is easy to build, but two bottlenecks appear as traffic grows:

1. <strong>Every view hits S3 directly.</strong> If 100 users view the same image — or one user refreshes 10 times — S3 serves the object 100 times.
2. <strong>Direct internet egress from S3 is more expensive.</strong> In regions such as Seoul (`ap-northeast-2`), direct S3 internet egress costs noticeably more per gigabyte than CloudFront edge delivery.

```mermaid
flowchart LR
    subgraph AsIs["As-Is: S3 Presigned URL"]
        u1["User A (Signature 1)"] --> s3a["Private S3 Bucket<br/>Serves every request"]
        u2["User B (Signature 2)"] --> s3a
    end

    subgraph ToBe["To-Be: CloudFront Signed URL + OAC"]
        u3["User A (Signature 1)"] --> cf["CloudFront Edge<br/>Verify signature, share one cache entry"]
        u4["User B (Signature 2)"] --> cf
        cf -->|"Origin fetch via OAC on Miss"| s3b["Private S3 Bucket"]
    end
```

### 1.1 Common Misconception: "Can I Just Swap the Hostname to CloudFront?"

> <strong>Caution</strong>: Replacing the S3 host in a Presigned URL with a CloudFront domain does not work.

Two mechanics block that shortcut:

- <strong>Signed host mismatch.</strong> S3 SigV4 includes the `Host` header in its signature calculation. Changing the host causes S3 to reject the request with `SignatureDoesNotMatch`.
- <strong>Query strings fragment the cache key.</strong> Even if you forwarded query parameters to satisfy S3 and included them in the cache key, every user has a unique `X-Amz-Signature` and `X-Amz-Date`, creating a separate cache entry per URL and driving the hit rate near zero.

To cache private assets, you must <strong>move signature verification from S3 to CloudFront</strong>.

---

## 2. Core Mechanism — Verify at the Edge, Exclude from the Cache Key

CloudFront Signed URLs achieve both access control and caching through <strong>evaluation order</strong>. The edge location validates the signature <strong>before</strong> looking up or returning the cached object.

```mermaid
sequenceDiagram
    participant C as Client
    participant B as Backend API
    participant CF as CloudFront Edge
    participant S3 as Private S3 (OAC)

    C->>B: 1. Request resource (authenticated)
    B->>B: 2. Authorize user and sign URL with private key
    B-->>C: 3. Return Signed URL (?Expires=...&Signature=...&Key-Pair-Id=...)

    C->>CF: 4. Fetch image with Signed URL
    CF->>CF: 5. Verify signature and expiry via Key Group public key (403 on failure)
    CF->>CF: 6. Build cache key (exclude signature query params -> path only)

    alt Cache HIT
        CF-->>C: 7a. Return immediately from edge cache (X-Cache: Hit)
    else Cache MISS
        CF->>S3: 7b. Fetch object via OAC (SigV4)
        S3-->>CF: 8. Return object
        CF-->>C: 9. Store in edge cache and respond (X-Cache: Miss)
    end
```

### 2.1 How Query-String Exclusion Works with Signed URLs

A CloudFront Signed URL appends `Expires`, `Signature`, and `Key-Pair-Id` (plus `Policy` for a custom policy) as query parameters.

What happens when your Cache Policy sets `QueryStringBehavior` to `none`?

- <strong>During authorization</strong> — CloudFront always reads the signature parameters regardless of the Cache Policy and verifies them against the Key Group's public key. Missing, tampered, or expired signatures immediately receive `403`, even when the object sits in cache.
- <strong>During cache lookup</strong> — Once verified, `QueryStringBehavior: none` strips the query parameters from the cache key. User A and User B requesting `/profiles/123.jpg` with completely different signatures and timestamps hit the <strong>exact same cache entry</strong>.

<details>
<summary><strong>More detail — Canned Policy vs Custom Policy</strong></summary>

| Dimension | Canned Policy | Custom Policy |
|------|------|------|
| URL parameters | `Expires`, `Signature`, `Key-Pair-Id` | `Policy` (Base64 JSON), `Signature`, `Key-Pair-Id` |
| Conditions | Expiration timestamp (`Expires`) only | Expiration, start time, IP CIDR, wildcard paths |
| URL length | Short | Longer |
| Best fit | Standard per-file image and document serving | IP-restricted downloads or scheduled releases |

For most private image and document workloads, <strong>Canned Policy</strong> is the right default: shorter URLs and minimal SDK setup.

</details>

---

## 3. Key Design Decisions

Agree on five baseline settings before touching Terraform or application code so infrastructure and backend stay aligned.

### 3.1 Decoupling Cache TTL from Signature Expiration

<strong>TTL (Time To Live)</strong> controls how long CloudFront keeps an object in edge memory. <strong>Signature expiration</strong> controls how long an issued URL remains valid. Teams often assume these must match, but keeping them independent is the main advantage of CloudFront Signed URLs.

| Setting | Suggested Baseline | Rationale |
|------|------|------|
| Cache `MinTTL` | 1 day (`86,400`s) | Ensures edge retention even if origin headers are short |
| Cache `DefaultTTL` | 30 days (`2,592,000`s) | Fits immutable uploads whose content never changes at the same key |
| Cache `MaxTTL` | 1 year (`31,536,000`s) | Upper bound for long-lived media |
| Signature expiration | <strong>6 hours</strong> (or 1–6 hours) | Shrinks the leak window compared to 7-day Presigned URLs |

With Presigned URLs, teams often stretch expiration to a full week to keep client-side caches working. With CloudFront, you can cut signature expiration down to 6 hours while keeping the edge cache alive for 30 days — <strong>tighter security with no loss in cache hit rate</strong>.

> <strong>Note</strong>: If your app overwrites files at the same S3 key, a 30-day `DefaultTTL` delays updates. Include a version or UUID in every object key so objects remain immutable ([Part 1 §5](/en/blog/cloudfront-cdn-guide-1)).

### 3.2 Key Group, OAC, and Private Key Storage

- <strong>Use `TrustedKeyGroups`</strong> — Legacy `TrustedSigners` relied on root account key pairs. Always create a CloudFront <strong>Public Key + Key Group</strong> and attach it via `TrustedKeyGroups`.
- <strong>Connect S3 with OAC (Origin Access Control)</strong> — Prefer OAC over legacy OAI (Origin Access Identity) ([Part 3 §3.2](/en/blog/cloudfront-cdn-guide-3)). Restrict the S3 bucket policy with an `AWS:SourceArn` condition so only your specific distribution can call `s3:GetObject`.
- <strong>Store the RSA private key outside the codebase</strong> — Place the signing key in AWS Secrets Manager and inject it at runtime (for example, via External Secrets Operator in Kubernetes) so key rotation requires no image rebuild.

```hcl
resource "aws_cloudfront_cache_policy" "private_signed" {
  name        = "private-assets-signed-cache-policy"
  min_ttl     = 86400
  default_ttl = 2592000
  max_ttl     = 31536000

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true

    headers_config {
      header_behavior = "none"
    }
    cookies_config {
      cookie_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}
```

---

## 4. Zero-Downtime Rollout Plan (Phase 0–6)

Most CDN migration incidents come from <strong>bad sequencing</strong> rather than bad CloudFront configuration. One rule governs the entire rollout: <strong>put irreversible changes (locking direct S3 access) dead last.</strong>

```mermaid
flowchart TD
    p0["Phase 0: Finalize design & values"] --> p1["Phase 1: Align IaC (import existing resources)"]
    p1 --> p2["Phase 2: Configure signing, OAC & cache policy in dev"]
    p2 --> p3["Phase 3: Abstract URL signer + Feature Flag"]
    p3 --> p4["Phase 4: Verify in dev (display, auth, expiry, CORS, Hit)"]
    p4 --> p5["Phase 5: Configure prod + gradual Flag rollout + observe"]
    p5 -. "Instant rollback via Flag OFF up to this point" .- rb["Rollback boundary"]
    p5 --> p6["Phase 6: Remove legacy Presigned code & lock bucket (optional)"]
```

| Phase | Core Work | Rollback Cost |
|------|------|------|
| <strong>Phase 0</strong> | Finalize Signed URL model, TTL/expiry values, in-scope buckets and paths | Instant |
| <strong>Phase 1</strong> | If console-created distribution/OAC/policies exist, `terraform import` to zero diff | Instant |
| <strong>Phase 2</strong> | Provision Key Group, `TrustedKeyGroups`, private key secret, HTTPS redirect, cache policy | Instant |
| <strong>Phase 3</strong> | Introduce URL signer interface, Presigned/CloudFront implementations, feature flag | Instant (flag OFF) |
| <strong>Phase 4</strong> | Enable flag in dev and verify rendering, auth, expiry, CORS, and cache hits | Instant (flag OFF) |
| <strong>Phase 5</strong> | Configure prod distribution and keys, wire alerts, toggle flag, observe for days to a week | Instant (flag OFF) |
| <strong>Phase 6</strong> | After old Presigned URLs expire, deprecate legacy signer and lock bucket policy | <strong>High care</strong> |

> <strong>Caution</strong>: Do not lock down direct S3 reads immediately after Phase 5 succeeds. Mobile apps or open browser tabs may still hold previously issued Presigned URLs until their original expiration passes (for example, 7 days). Wait at least <strong>one full legacy expiration window</strong> before running Phase 6.

### 4.1 Real-World Trap: Half-Built Console Distributions

In existing accounts, you often discover a CloudFront distribution someone created in the console months ago and never wired up. Creating a second distribution blindly can conflict with existing OAC or bucket policies.

Inspect `TrustedKeyGroups` and traffic first. If an unused distribution exists with zero traffic and no signing enabled (effectively public), <strong>enable `TrustedKeyGroups` first</strong> and `terraform import` it to zero diff before directing any application traffic to it.

---

## 5. App Abstraction Without Touching Call Sites

Production backends typically call S3 Presigned URL generation across dozens of services and DTO mappers. Rewriting every call site in one pull request makes review noisy and rollback painful.

Instead, introduce a single <strong>URL signer interface</strong> and let your existing `S3Service` delegate to it. Call sites stay untouched while a single configuration flag controls rollout and rollback.

```mermaid
classDiagram
    class AssetUrlSigner {
        <<interface>>
        +createReadUrl(bucket: String, key: String): String
    }
    class S3PresignedUrlSigner {
        -s3Presigner: S3Presigner
        +createReadUrl(bucket: String, key: String): String
    }
    class CloudFrontSignedUrlSigner {
        -utilities: CloudFrontUtilities
        -bucketDomainMap: Map~String, String~
        -fallbackSigner: S3PresignedUrlSigner
        +createReadUrl(bucket: String, key: String): String
    }
    class AssetUrlProperties {
        +cloudfrontEnabled: Boolean
        +keyPairId: String
        +privateKeyPem: String
        +expirationHours: Long
    }

    AssetUrlSigner <|.. S3PresignedUrlSigner
    AssetUrlSigner <|.. CloudFrontSignedUrlSigner
    CloudFrontSignedUrlSigner --> S3PresignedUrlSigner : fallback for unmapped buckets
    CloudFrontSignedUrlSigner --> AssetUrlProperties
```

### 5.1 Core Implementation Pattern (Spring Boot + Kotlin + AWS SDK v2)

AWS SDK v2's `CloudFrontUtilities` generates Canned Policy signatures in a few lines. Two design touches make operations smooth:

1. <strong>`bucket → CloudFront domain` map</strong> — Only mapped buckets emit CloudFront Signed URLs; unmapped or external buckets automatically fall back to `S3PresignedUrlSigner`. Onboarding another bucket later becomes a configuration-only change.
2. <strong>Per-environment Feature Flag (`cdn.cloudfront.enabled`)</strong> — If anything looks wrong in production, flip the flag to `false` to revert to Presigned URLs immediately.

```kotlin
interface AssetUrlSigner {
    fun createReadUrl(bucket: String, objectKey: String): String
}

class CloudFrontSignedUrlSigner(
    private val properties: CdnProperties,
    private val privateKey: PrivateKey,
    private val fallbackSigner: S3PresignedUrlSigner,
) : AssetUrlSigner {

    private val utilities = CloudFrontUtilities.create()

    override fun createReadUrl(bucket: String, objectKey: String): String {
        if (!properties.enabled) {
            return fallbackSigner.createReadUrl(bucket, objectKey)
        }
        val domain = properties.bucketDomains[bucket]
            ?: return fallbackSigner.createReadUrl(bucket, objectKey)

        val normalizedKey = objectKey.trimStart('/')
        val resourceUrl = "https://$domain/$normalizedKey"
        val expiration = Instant.now().plus(properties.expiration)

        val request = CannedSignerRequest.builder()
            .resourceUrl(resourceUrl)
            .privateKey(privateKey)
            .keyPairId(properties.keyPairId)
            .expirationDate(expiration)
            .build()

        return utilities.getSignedUrlWithCannedPolicy(request).url()
    }
}
```

> <strong>Caution</strong>: If `objectKey` can contain non-ASCII characters, spaces, or special symbols, match URL encoding carefully between signing and client requests. A single character mismatch between the signed URL and the requested path causes CloudFront to return `403`.

---

## 6. Scoping Assets and Estimating Effort

You do not need to migrate every S3 URL at once. Classifying assets upfront keeps the first rollout tight and low-risk.

### 6.1 Include vs Exclude Criteria

| Category | Examples | Migrate? | Why |
|------|------|------|------|
| Read-heavy buckets you own | Profile photos, post images, attachments, report PDFs | <strong>Include</strong> | You control OAC/bucket policy and benefit from repeat reads |
| Upload URLs (`PUT`) | Direct client-to-S3 Presigned PUTs | <strong>Exclude</strong> | Uploads are not cacheable; Presigned PUT remains simpler |
| External / other-team buckets | Analytics or ML pipeline output buckets | <strong>Defer (fallback)</strong> | Requires cross-team bucket policy coordination |
| One-off bulk exports | Admin single-download ZIP archives | <strong>Optional</strong> | Low reuse makes it lower priority |

### 6.2 Separating Engineering Effort from Calendar Time

Estimates for a first-time infrastructure + backend migration slip when teams mix <strong>pure engineering effort (man-days)</strong> with <strong>calendar waiting time</strong>.

| Phase | Effort Range | Notes |
|------|------|------|
| Phase 0 (Design & decisions) | 0.5 day | Agree on policy, scope, and rollback boundary |
| Phase 1 (IaC cleanup & import) | 2–4 days | Varies widely if console drift exists |
| Phase 2 (Signing, cache, OAC) | 2–3 days | Key Group, secret wiring, HTTPS/cache setup |
| Phase 3 (App abstraction & tests) | 3–5 days | Interface, fallback, encoding unit tests |
| Phase 4 (Dev verification) | 2–3 days | End-to-end client, auth, and CORS checks |
| Phase 5 (Prod rollout & alerts) | 2–3 days | Setup and alarms (observation time separate) |
| Phase 6 (Cleanup & lockdown) | 1–2 days | Optional final hardening |
| <strong>Total (recommended +20% buffer)</strong> | <strong>~12.5–20.5 days</strong> | Roughly 2.5–4 engineering weeks |

Call out these <strong>calendar-only dependencies</strong> explicitly when sharing the schedule:

- Post-rollout stability observation window (several days to a week)
- Waiting for legacy Presigned URLs to expire before Phase 6
- Client-side domain allowlist releases (CSP headers, mobile image loaders)

---

## 7. Verification Checklist and Realistic Expectations

### 7.1 Five Verification Checks

Run these checks against a staging environment or test object before enabling production traffic:

| Check | How to Test | Expected Result |
|------|------|------|
| <strong>Unsigned request blocked</strong> | `curl -sI https://cdn.example.com/test.jpg` with no query string | `403` (`Missing Key-Pair-Id`) |
| <strong>Expired URL blocked</strong> | Issue a short-lived URL (e.g., 1 min) and request after expiry | `403` (`Access Denied`) |
| <strong>Cache hit across different signatures</strong> | Issue two Signed URLs with different expiry timestamps for the same path | 1st `X-Cache: Miss`, 2nd `X-Cache: Hit` with `Age > 0` |
| <strong>CORS & rendering</strong> | Verify web images, PDFs, `<canvas>`, and `fetch` calls | Zero CORS errors; Response Headers Policy applied |
| <strong>Error rate stability</strong> | Check CloudWatch (`us-east-1`) `4xxErrorRate` and `5xxErrorRate` | No post-cutover spike |

```bash
# 1st call (Signature A) -> X-Cache: Miss from cloudfront
curl -sI "https://cdn.example.com/samples/sample.jpg?Expires=...&Signature=AAA...&Key-Pair-Id=K..." \
  | grep -iE "^HTTP/|x-cache|age|cache-control"

# 2nd call (Signature B with different expiry, same path) -> X-Cache: Hit from cloudfront
curl -sI "https://cdn.example.com/samples/sample.jpg?Expires=...&Signature=BBB...&Key-Pair-Id=K..." \
  | grep -iE "^HTTP/|x-cache|age|cache-control"
```

> <strong>Note</strong>: Because CloudFront is a global AWS service, its CloudWatch metrics are always stored in <strong>`us-east-1` (N. Virginia)</strong> even when your S3 bucket lives in `ap-northeast-2` (Seoul). For request-level cache hit ratios, either enable CloudWatch Additional Metrics (paid) or check the CloudFront console under <strong>Reports → Cache statistics</strong> (free, last 60 days).

### 7.2 Realistic Expectations — You Do Not Need a 90% Hit Rate to Win

Teams often expect 80–90% cache hit rates from any CDN. Static public assets (logos, JS/CSS bundles) behave that way, but <strong>private user media</strong> follows a different distribution:

- <strong>Long-tail access pattern.</strong> Newly uploaded photos or personal reports are often viewed once or twice by a small set of authorized users. The first view is always a cache `Miss`.
- <strong>Realistic hit-rate band.</strong> For this workload, a byte-level cache hit ratio around <strong>40–50%</strong> is completely normal — the edge absorbs repeat views, multi-device loads, and shared group views.
- <strong>Built-in transfer economics.</strong> Under AWS standard pricing, origin fetches from S3 to CloudFront are <strong>free</strong>, and CloudFront edge egress in Korea/AP is roughly <strong>25% cheaper per GB</strong> than direct S3 internet egress from Seoul (on top of CloudFront's 1 TB monthly free tier). Even at a 40–50% cache hit rate, fewer S3 `GET` requests, free origin fetches, and lower per-GB egress rates deliver immediate cost and latency wins.

---

## Recap — Wrapping Up the Series

Across five parts, we covered CloudFront from fundamentals to zero-downtime private asset migration.

| Part | Topic | Core |
|------|------|------|
| <strong>Part 1</strong> | Concepts | Edge cache, cache key, `Cache-Control`/TTL, invalidation vs versioning |
| <strong>Part 2</strong> | Hands-on | Spring Boot + Kotlin origin + behavior split + Terraform + `X-Cache` verification |
| <strong>Part 3</strong> | Operations | Private content, edge logic, security (domain/OAC/WAF), monitoring |
| <strong>Part 4</strong> | Media | Image resizing (on-demand + cache), video transcoding (MediaConvert), HLS/DASH serving |
| <strong>Part 5</strong> | Migration | Presigned URL → Signed URL + OAC, cache-key isolation, feature-flag zero-downtime rollout |

- <strong>Move signing to the edge to unlock caching.</strong> Swapping only the domain on an S3 Presigned URL fails; CloudFront Signed URLs verify at the edge and exclude signatures from the cache key.
- <strong>Short signature expiry + long cache TTL.</strong> Decoupling the two improves security without hurting cache efficiency.
- <strong>Abstraction and ordering enable zero downtime.</strong> An `AssetUrlSigner` interface plus a feature flag preserves instant rollback, while bucket lockdown waits until legacy Presigned URLs expire.
- <strong>Judge results with realistic metrics.</strong> For long-tail private media, a 40–50% hit rate combined with free origin fetches and lower edge egress pricing already cuts both S3 load and transfer spend.

---

## Appendix

### A. Three Access Approaches Compared

| Dimension | S3 Presigned URL | CloudFront Signed URL + OAC | Public CDN |
|------|------|------|------|
| Access control | S3 verifies SigV4 on every request | Edge verifies against Key Group public key | None (anyone with URL) |
| Edge caching | None (hits S3 directly) | <strong>Yes</strong> (signature params excluded from cache key) | Yes |
| Expiration trade-off | Long expiry widens leak window | Short expiry (hours) + long cache TTL decoupled | No expiry |
| Direct S3 access | Must remain open | <strong>Can be blocked</strong> (OAC-only bucket policy) | Can be blocked (OAC) |
| Egress pricing (Seoul) | S3 internet egress (higher) | CloudFront AP egress (~25% lower + free origin fetch) | CloudFront egress |
| Best fit | Uploads (`PUT`), one-off exports | Profile photos, attachments, private reports | Logos, static JS/CSS, public media |

### B. Glossary

| Term | Description |
|------|------|
| Presigned URL | A time-limited S3 URL signed with AWS credentials that routes directly to S3 |
| Signed URL | A CloudFront URL signed with a Key Group private key and verified at the edge |
| OAC (Origin Access Control) | Modern SigV4-based mechanism that restricts an S3 bucket to a specific CloudFront distribution |
| OAI (Origin Access Identity) | Legacy CloudFront-to-S3 authentication method superseded by OAC |
| Key Group / TrustedKeyGroups | Collection of CloudFront public keys attached to a distribution to verify Signed URLs |
| Canned Policy | Simple CloudFront Signed URL policy supporting only an expiration timestamp (`Expires`) |
| Custom Policy | JSON-based Signed URL policy adding start time, IP CIDR, and wildcard path restrictions |
| SigV4 (Signature Version 4) | AWS standard request-signing protocol for authenticating API calls |
| TTL (Time To Live) | Duration an edge location retains a cached object before revalidating with the origin |
| CORS (Cross-Origin Resource Sharing) | Browser security mechanism controlling cross-domain resource access |
| CSP (Content Security Policy) | Browser header restricting which domains may serve images, scripts, and other assets |
| IaC (Infrastructure as Code) | Defining and versioning cloud infrastructure in code such as Terraform |
| Feature Flag | Configuration toggle that enables gradual rollout and instant rollback without code changes |
| WAF (Web Application Firewall) | Security layer in front of CloudFront that filters malicious traffic patterns |
| UUID | Universally unique identifier appended to object keys to keep uploaded files immutable |
| DTO (Data Transfer Object) | Plain data structure used to serialize API request and response payloads |
| CIDR (Classless Inter-Domain Routing) | IP address block notation (e.g., `203.0.113.0/24`) used in IP allowlists |
| CDN (Content Delivery Network) | Distributed edge network that caches content close to users to reduce latency and origin load |
| SDK (Software Development Kit) | Language-specific AWS library collection used to call services and generate signatures |
| PEM | Standard text encoding format for storing RSA public and private keys |
| RSA | Asymmetric public-key cryptographic algorithm used by CloudFront Key Groups for signing |
| ZIP | Archive format that bundles and compresses multiple files into one download |
| PDF | Portable document format used for fixed-layout reports and documents |
| JS / CSS | Frontend static assets for JavaScript and Cascading Style Sheets |
| HLS / DASH | Adaptive-bitrate video streaming formats split into small chunks (see Part 4) |
| ML (Machine Learning) | Automated model training and inference workloads that generate analytical artifacts |
| Long-tail | Access distribution where many individual objects are requested only once or twice rather than repeatedly |

### C. References

- [Serve private content with signed URLs and signed cookies (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html)
- [Restrict access to an Amazon S3 origin with OAC (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)
- [Control the cache key with cache policies (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/controlling-the-cache-key.html)
- [CloudFrontUtilities in AWS SDK for Java 2.x (AWS Docs)](https://docs.aws.amazon.com/sdk-for-java/latest/developer-guide/examples-cloudfront.html)
- [Amazon CloudFront Pricing (AWS)](https://aws.amazon.com/cloudfront/pricing/)
