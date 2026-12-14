---
title: "CloudFront CDN 실전 가이드 5편: S3 Presigned URL에서 CloudFront Signed URL로 전환하기"
description: "비공개 S3 자산을 Presigned URL로 직접 서빙하던 구조를 CloudFront Signed URL과 OAC로 무중단 전환하는 실전 가이드. 캐시 키에서 서명 제외, TTL과 서명 만료 분리, Phase 0~6 롤아웃, 앱 추상화, 검증과 현실적인 기대치까지 정리"
pubDate: 2026-12-14T19:45:00+09:00
tags:
  - CloudFront
  - CDN
  - AWS
  - S3
  - Signed URL
  - OAC
  - Spring Boot
  - Kotlin
heroImage: "../../assets/CloudfrontCdnGuide5.png"
---

## 서론

[4편](/blog/cloudfront-cdn-guide-4)까지 CloudFront의 개념, 오리진 연동, 보안·운영, 미디어 서빙을 다뤘다.
실무에서 더 자주 만나는 일은 운영 중인 <strong>비공개 S3 + Presigned URL</strong>에 접근 제어를 깨지 않고 CDN을 얹는 전환이다.

"Presigned URL이라 느리고 S3 송신 비용이 부담되는데, CDN을 붙이면 외부에 노출되지 않을까?" 이 질문에 막혀 전환을 미루는 팀이 많다. 반대로 "CloudFront 도메인으로 주소만 바꾸면 캐싱되겠지"라고 생각했다가 서명 오류나 캐시 미스 폭탄을 맞는 경우도 흔하다.

이번 5편은 비공개 S3 자산을 <strong>CloudFront Signed URL + 오리진 접근 제어</strong>로 무중단 전환하는 전 과정을 다룬다.
[3편](/blog/cloudfront-cdn-guide-3) 1절이 개념을 소개했다면, 여기서는 설계 결정값, 단계별 전환, 앱 추상화, 공수 산정, 현실적인 기대치까지 정리한다.

- 1편 — [CDN과 CloudFront 동작 원리](/blog/cloudfront-cdn-guide-1)
- 2편 — [Spring Boot + Kotlin 오리진을 CloudFront로](/blog/cloudfront-cdn-guide-2)
- 3편 — [사설 콘텐츠·엣지 로직·보안·모니터링](/blog/cloudfront-cdn-guide-3)
- 4편 — [이미지 리사이징과 영상 트랜스코딩](/blog/cloudfront-cdn-guide-4)
- <strong>5편 — S3 Presigned URL에서 CloudFront Signed URL로 전환하기 (이 글)</strong>

---

## TL;DR

- <strong>Presigned URL은 캐시가 되지 않는다</strong> — 요청마다 서명이 달라지고 트래픽이 S3로 직행한다. 도메인만 CloudFront로 바꿔도 서명 방식이 맞지 않아 해결되지 않는다.
- <strong>CloudFront Signed URL은 서명 검증과 캐시 키를 분리한다</strong> — 엣지가 서명을 먼저 검증한 뒤 쿼리스트링을 캐시 키에서 제외한다. 사용자마다 다른 서명 URL을 받아도 같은 객체는 하나의 캐시로 묶인다.
- <strong>캐시 유지 시간과 서명 만료 시간은 독립으로 잡는다</strong> — 엣지 캐시는 길게(예: 기본 30일) 두고, 발급 URL의 서명 만료는 짧게(예: 6시간) 줄여 보안과 적중률을 함께 챙긴다.
- <strong>전환의 핵심은 앱 추상화와 순서 설계다</strong> — URL 발급 인터페이스를 두고 기능 플래그로 점진 전환한다. 되돌리기 어려운 버킷 직접 접근 차단은 맨 마지막 단계에 둔다.
- <strong>적중률 90%가 아니어도 이득이 크다</strong> — 개별 비공개 미디어는 롱테일 성격이라 적중률이 40~50%대에 머물 수 있다. 그래도 S3 오리진 전송 무료와 송신 단가 절감 효과가 바로 나타난다.

---

## 1. 왜 Presigned URL은 캐시가 안 되는가

프로필 이미지, 첨부 문서, 개인 리포트 PDF처럼 인증된 사용자만 봐야 하는 파일은 비공개 S3 버킷에 저장한다. 가장 흔한 초기 구현은 백엔드가 S3 <strong>Presigned URL(미리 서명된 URL)</strong>을 발급해 클라이언트에 내려주는 방식이다.

구현은 간단하지만 트래픽이 늘면 두 가지 병목이 생긴다.

1. <strong>모든 조회가 S3로 직행한다</strong> — 같은 이미지를 100명이 보거나 한 사용자가 10번 새로고침해도 S3가 100번 응답한다.
2. <strong>인터넷 송신 단가가 높다</strong> — 서울 리전(`ap-northeast-2`) 기준 S3 직접 송신 단가는 CloudFront 한국 엣지 송신 단가보다 높다.

```mermaid
flowchart LR
    subgraph AsIs["As-Is: S3 Presigned URL"]
        u1["사용자 A (서명 1)"] --> s3a["비공개 S3 버킷<br/>매 요청 직접 처리"]
        u2["사용자 B (서명 2)"] --> s3a
    end

    subgraph ToBe["To-Be: CloudFront Signed URL + OAC"]
        u3["사용자 A (서명 1)"] --> cf["CloudFront 엣지<br/>서명 검증 후 단일 캐시 공유"]
        u4["사용자 B (서명 2)"] --> cf
        cf -->|"Miss일 때만 OAC로 조회"| s3b["비공개 S3 버킷"]
    end
```

### 1.1 흔한 오해: "도메인만 CloudFront로 바꾸면 캐싱되지 않나?"

> <strong>주의</strong>: S3 Presigned URL의 호스트만 CloudFront 도메인으로 바꿔치기하면 동작하지 않는다.

이유는 두 가지다.

- <strong>서명 호스트 불일치</strong> — S3 SigV4 서명은 `Host` 헤더를 서명 대상에 포함한다. 도메인을 바꾸면 S3가 `SignatureDoesNotMatch`로 거부한다.
- <strong>쿼리스트링이 캐시 키를 쪼갠다</strong> — 설령 서명을 통과시키려고 쿼리스트링을 오리진에 전달하고 캐시 키에 포함하면, 사용자마다 다른 `X-Amz-Signature`와 `X-Amz-Date` 때문에 요청마다 별도 캐시 엔트리가 생긴다. 캐시 적중률이 0%에 가까워진다.

비공개 자산을 캐싱하려면 <strong>서명 주체를 S3에서 CloudFront로 옮겨야</strong> 한다.

---

## 2. 핵심 원리 — 서명은 엣지에서 검증하고 캐시 키에서 제외한다

CloudFront Signed URL이 접근 제어와 캐싱을 동시에 달성하는 비결은 <strong>처리 순서</strong>다. CloudFront 엣지는 요청을 받으면 캐시를 조회하기 <strong>전에</strong> 서명을 먼저 검증한다.

```mermaid
sequenceDiagram
    participant C as 클라이언트
    participant B as 백엔드 API
    participant CF as CloudFront 엣지
    participant S3 as 비공개 S3 (OAC)

    C->>B: 1. 리소스 조회 요청 (인증 토큰 포함)
    B->>B: 2. 권한 검사 후 개인키로 Signed URL 생성
    B-->>C: 3. Signed URL 반환 (?Expires=...&Signature=...&Key-Pair-Id=...)

    C->>CF: 4. Signed URL로 이미지 요청
    CF->>CF: 5. Key Group 공개키로 서명·만료 검증 (실패 시 즉시 403)
    CF->>CF: 6. 캐시 키 계산 (서명 쿼리스트링 제외 -> 경로만 사용)

    alt 캐시 HIT
        CF-->>C: 7a. 엣지 캐시에서 즉시 응답 (X-Cache: Hit)
    else 캐시 MISS
        CF->>S3: 7b. OAC(SigV4)로 원본 객체 조회
        S3-->>CF: 8. 객체 반환
        CF-->>C: 9. 엣지에 저장 후 응답 (X-Cache: Miss)
    end
```

### 2.1 서명 파라미터와 캐시 정책의 동작

CloudFront Signed URL에는 `Expires`, `Signature`, `Key-Pair-Id`(Custom Policy 사용 시 `Policy` 포함) 쿼리 파라미터가 붙는다.

캐시 정책(Cache Policy)에서 `QueryStringBehavior`를 `none`으로 설정하면 어떻게 될까?

- <strong>서명 검증 단계</strong> — CloudFront가 캐시 정책과 무관하게 쿼리스트링의 서명 파라미터를 읽어 Key Group의 공개키로 검증한다. 서명이 없거나 만료됐으면 캐시에 객체가 있어도 즉시 `403`을 반환한다.
- <strong>캐시 키 생성 단계</strong> — 검증을 통과한 뒤에는 `QueryStringBehavior: none` 규칙에 따라 서명 파라미터를 캐시 키에서 뺀다. 따라서 `/profiles/123.jpg`에 대해 사용자 A와 사용자 B가 서로 다른 서명과 만료 시각으로 요청해도 <strong>같은 캐시 엔트리</strong>를 공유한다.

<details>
<summary><strong>더 자세히 — Canned Policy와 Custom Policy 선택 기준</strong></summary>

| 구분 | Canned Policy | Custom Policy |
|------|------|------|
| URL 파라미터 | `Expires`, `Signature`, `Key-Pair-Id` | `Policy`(Base64 JSON), `Signature`, `Key-Pair-Id` |
| 지원 조건 | 만료 시각(`Expires`)만 | 만료 시각 + 시작 시각 + IP 대역 + 와일드카드 경로 |
| URL 길이 | 짧음 | 상대적으로 김 |
| 적합한 경우 | 일반적인 이미지·파일 개별 서빙 | 특정 IP 제한이나 예약 공개가 필요한 경우 |

대부분의 앱 이미지·첨부 파일 서빙은 <strong>Canned Policy</strong>로 충분하다. URL이 짧고 AWS SDK 구현도 단순하다.

</details>

---

## 3. 핵심 설계 결정값

전환을 시작하기 전에 팀 안에서 아래 다섯 가지 값을 먼저 합의해 두어야 인프라와 앱 코드가 어긋나지 않는다.

### 3.1 캐시 TTL과 서명 만료의 독립 설계

<strong>TTL(Time To Live)</strong>은 엣지가 객체를 얼마나 오래 보관할지 정하고, <strong>서명 만료</strong>는 발급한 URL이 언제까지 유효한지 정한다. 많은 팀이 둘을 같은 값으로 맞춰야 한다고 오해하지만, 둘은 완전히 독립적이다.

| 항목 | 권장 기본값 예시 | 설정 이유 |
|------|------|------|
| 캐시 `MinTTL` | 1일 (`86,400`초) | 오리진에 짧은 헤더가 있어도 최소 하루는 엣지 유지 |
| 캐시 `DefaultTTL` | 30일 (`2,592,000`초) | 업로드 후 내용이 바뀌지 않는 불변 객체 기준 |
| 캐시 `MaxTTL` | 1년 (`31,536,000`초) | 장기 보관이 필요한 정적 미디어 상한 |
| 서명 만료 시간 | <strong>6시간</strong> (또는 1~6시간) | URL이 유출돼도 피해 창을 짧게 제한 |

기존 Presigned URL은 앱 캐시 편의 때문에 만료를 1주일처럼 길게 잡는 경우가 많다. CloudFront Signed URL로 옮기면 서명 만료를 6시간으로 대폭 줄여도, 엣지 캐시는 30일 동안 살아 있으므로 <strong>보안은 강해지고 캐시 효율은 그대로 유지</strong>된다.

> <strong>참고</strong>: 파일 내용이 같은 경로로 덮어써지는 구조라면 긴 `DefaultTTL` 때문에 갱신이 늦게 반영된다. 객체 키에 버전이나 UUID를 붙여 불변(immutable)으로 관리하는 편이 가장 깔끔하다([1편 5절](/blog/cloudfront-cdn-guide-1)).

### 3.2 Key Group, OAC, 개인키 관리

- <strong>TrustedKeyGroups 사용</strong> — 구형 `TrustedSigners`(루트 계정 키 페어)는 레거시 방식이다. 신규 구성은 반드시 CloudFront <strong>Public Key + Key Group</strong>을 만들고 배포의 `TrustedKeyGroups`에 연결한다.
- <strong>OAC(Origin Access Control)로 S3 연결</strong> — 구형 OAI 대신 OAC를 쓴다([3편 3.2절](/blog/cloudfront-cdn-guide-3)). 버킷 정책의 `AWS:SourceArn`으로 특정 배포만 `s3:GetObject`를 허용한다.
- <strong>개인키 저장소</strong> — 앱 서버가 서명에 쓰는 RSA 개인키는 코드나 이미지에 절대 넣지 않는다. AWS Secrets Manager에 보관하고, Kubernetes 환경이라면 External Secrets Operator 같은 동기화 도구로 시크릿을 주입해 키 회전을 준비한다.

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

## 4. 무중단 전환 전략 (Phase 0~6)

전환 실패의 대부분은 CloudFront 설정 자체가 아니라 <strong>순서 실수</strong>에서 나온다. 가장 중요한 원칙은 하나다. <strong>"되돌리기 어려운 작업(버킷 직접 접근 차단)은 맨 마지막에 둔다."</strong>

```mermaid
flowchart TD
    p0["Phase 0: 설계·결정값 확정"] --> p1["Phase 1: IaC 정리 (기존 리소스 import)"]
    p1 --> p2["Phase 2: 개발 환경 서명·OAC·캐시 정책 구성"]
    p2 --> p3["Phase 3: 앱 URL 발급 추상화 + Feature Flag"]
    p3 --> p4["Phase 4: 개발 환경 검증 (표시·권한·만료·CORS·Hit)"]
    p4 --> p5["Phase 5: 운영 환경 구성 + Flag 점진 활성화 + 관찰"]
    p5 -. "이 지점까지 Flag OFF로 즉시 롤백 가능" .- rb["롤백 경계선"]
    p5 --> p6["Phase 6: 기존 Presigned 제거 및 버킷 잠금 (선택)"]
```

| Phase | 핵심 작업 | 되돌리기 난이도 |
|------|------|------|
| <strong>Phase 0</strong> | 접근 모델(Signed URL), TTL·만료값, 전환 대상 버킷·경로 확정 | 즉시 가능 |
| <strong>Phase 1</strong> | 콘솔에 반쯤 만들어둔 배포·OAC·버킷 정책이 있다면 Terraform으로 `import`해 diff 0 맞추기 | 즉시 가능 |
| <strong>Phase 2</strong> | Key Group, `TrustedKeyGroups`, 개인키 시크릿, HTTPS 강제, 캐시 정책 구성 | 즉시 가능 |
| <strong>Phase 3</strong> | URL 발급 인터페이스 도입, Presigned/CloudFront 구현체 분리, 기능 플래그 연결 | 플래그 OFF로 즉시 |
| <strong>Phase 4</strong> | 개발 환경에서 플래그 ON 후 기능·보안·캐시 히트·CORS 전 항목 검증 | 플래그 OFF로 즉시 |
| <strong>Phase 5</strong> | 운영 배포·키 구성, 알람 준비 후 플래그 활성화, 수일~1주 안정성 관찰 | 플래그 OFF로 즉시 |
| <strong>Phase 6</strong> | 기존 Presigned URL 만료 기간이 지난 뒤 레거시 코드 정리 및 버킷 정책 잠금 | <strong>주의 필요</strong> |

> <strong>주의</strong>: Phase 5 직후에 S3 직접 접근을 바로 막으면 안 된다. 기존 Presigned URL이 만료(예: 1주)될 때까지 남아 있으므로, 최소한 그 기간 이상 관찰한 뒤 Phase 6을 진행한다.

### 4.1 현실적인 함정: 콘솔에 이미 반쯤 만들어진 배포

실무에서는 CloudFront 배포를 처음부터 새로 만드는 경우보다, 과거에 누군가 콘솔로 만들어 두고 쓰지 않던 배포를 발견하는 경우가 많다. 이때 무작정 새 배포를 만들면 OAC와 버킷 정책이 꼬인다.

먼저 현재 배포의 `TrustedKeyGroups` 활성화 여부와 트래픽을 확인한다. 트래픽이 0이고 미서명(사실상 공개) 상태로 방치돼 있었다면, <strong>서명 강제(`TrustedKeyGroups`) 활성화</strong>를 앱 연결보다 먼저 끝낸 뒤 Terraform `import`로 형상을 맞춰야 안전하다.

---

## 5. 호출부를 건드리지 않는 앱 추상화

운영 중인 백엔드에는 S3 Presigned URL을 발급하는 호출부가 서비스 전역에 수십 곳 흩어져 있다. 이걸 한 번에 고치면 PR 범위가 커지고 롤백도 어렵다.

해법은 <strong>URL 발급 인터페이스</strong>를 두고 기존 `S3Service`가 내부 위임만 바꾸는 구조다. 호출부 코드는 그대로 유지하면서 설정 플래그 하나로 전환과 롤백을 제어한다.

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
    CloudFrontSignedUrlSigner --> S3PresignedUrlSigner : 미등록 버킷 폴백
    CloudFrontSignedUrlSigner --> AssetUrlProperties
```

### 5.1 핵심 구현 패턴 (Spring Boot + Kotlin + AWS SDK v2)

AWS SDK v2의 `CloudFrontUtilities`를 쓰면 Canned Policy 서명을 몇 줄로 생성할 수 있다. 핵심 포인트는 두 가지다.

1. <strong>`bucket → CloudFront domain` 매핑 테이블</strong> — 설정에 등록된 버킷만 CloudFront Signed URL을 발급하고, 등록되지 않은 외부·연동 버킷은 자동으로 Presigned URL 구현체로 폴백한다. 나중에 새 버킷을 CDN에 편입할 때도 코드 수정 없이 설정만 추가하면 된다.
2. <strong>환경별 Feature Flag (`cdn.cloudfront.enabled`)</strong> — 장애가 감지되면 설정값만 `false`로 내리고 재배포(또는 설정 갱신)해 즉시 Presigned 방식으로 되돌린다.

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

> <strong>주의</strong>: `objectKey`에 한글이나 공백, 특수문자가 들어갈 수 있다면 URL 인코딩 규칙을 Presigned URL과 맞춰야 한다. 서명 대상 URL과 브라우저가 실제 요청하는 경로가 한 글자라도 다르면 CloudFront가 `403`을 반환한다.

---

## 6. 전환 대상 분류와 공수 산정 프레임

모든 S3 URL을 한 번에 CloudFront로 옮길 필요는 없다. 성격에 따라 전환 대상을 먼저 가르면 범위가 명확해진다.

### 6.1 포함 vs 제외 판단 기준

| 구분 | 예시 자산 | 전환 여부 | 이유 |
|------|------|------|------|
| 읽기 빈도가 높은 사내 소유 버킷 | 프로필 이미지, 게시글 사진, 공지 첨부, 리포트 PDF | <strong>포함</strong> | OAC·버킷 정책을 직접 통제할 수 있고 재조회 효과 존재 |
| 업로드용 URL (`PUT`) | 클라이언트 직접 업로드용 Presigned PUT | <strong>제외</strong> | 업로드는 캐싱 대상이 아니며 기존 Presigned PUT이 단순함 |
| 타 팀·외부 관리 버킷 | 외부 파이프라인이 소유한 분석 산출물 버킷 | <strong>보류 (폴백)</strong> | 버킷 정책 변경에 타 팀 협의가 필요하므로 1차 범위에서 제외 |
| 1회성 대용량 백업 다운로드 | 관리자 1회 추출용 ZIP | <strong>선택</strong> | 재조회 가능성이 낮다면 우선순위가 낮음 |

### 6.2 공수 산정 시 반드시 분리해야 할 것

처음 시도하는 인프라 + 앱 전환 작업의 일정이 어긋나는 이유는 <strong>순수 작업 시간(man-day)</strong>과 <strong>기다려야 하는 달력 시간(calendar)</strong>을 섞어 추정하기 때문이다.

| Phase | 순수 공수 범위 | 비고 |
|------|------|------|
| Phase 0 (설계·결정) | 0.5일 | 정책·대상·롤백 기준 합의 |
| Phase 1 (IaC 정리·import) | 2~4일 | 콘솔 리소스 유무에 따라 편차 큼 |
| Phase 2 (서명·캐시·보안 구성) | 2~3일 | Key Group, 시크릿 연동, OAC |
| Phase 3 (앱 추상화·테스트) | 3~5일 | 호출부 정리, 폴백·인코딩 단위 테스트 |
| Phase 4 (개발 환경 검증) | 2~3일 | 클라이언트(앱/웹)·CORS 포함 통합 점검 |
| Phase 5 (운영 적용·관찰) | 2~3일 | 배포 자체는 짧으나 모니터링·알람 구성 포함 |
| Phase 6 (레거시 정리·잠금) | 1~2일 | 선택 단계 |
| <strong>합계 (권장 버퍼 +20%)</strong> | <strong>약 12.5~20.5일</strong> | 순수 공수 기준 2.5~4주 |

여기에 아래 <strong>캘린더 대기 요소</strong>를 별도로 명시해 공유하면 일정 오해를 크게 줄일 수 있다.

- 운영 전환 후 안정성 관찰 기간 (수일~1주)
- 기존 Presigned URL 만료 대기 기간 (Phase 6 선행 조건)
- 앱/웹 클라이언트의 허용 도메인(CSP, 이미지 로더 화이트리스트) 배포 일정

---

## 7. 검증 체크리스트와 현실적인 기대치

### 7.1 전환 검증 5가지 항목

스테이징이나 테스트 객체를 대상으로 아래 다섯 가지를 순서대로 확인한다.

| 검증 항목 | 확인 방법 | 기대 결과 |
|------|------|------|
| <strong>서명 없는 접근 차단</strong> | 쿼리스트링 없이 `curl -sI https://cdn.example.com/test.jpg` | `403` (`Missing Key-Pair-Id`) |
| <strong>만료된 URL 차단</strong> | 짧은 만료(예: 1분)로 발급 후 만료 뒤 요청 | `403` (`Access Denied`) |
| <strong>다른 서명으로 캐시 Hit</strong> | 같은 경로에 만료 시각이 다른 Signed URL 2개 발급 후 순차 호출 | 1차 `X-Cache: Miss`, 2차 `X-Cache: Hit` + `Age` 증가 |
| <strong>CORS · 브라우저 표시</strong> | 웹 앱에서 이미지/PDF 렌더링 및 `<canvas>`·`fetch` 동작 확인 | CORS 오류 없음, Response Headers Policy 일치 |
| <strong>오류율 모니터링</strong> | CloudWatch(`us-east-1`)에서 `4xxErrorRate`, `5xxErrorRate` 확인 | 전환 직후 이상 급증 없음 |

```bash
# 1차 호출 (서명 A) -> X-Cache: Miss from cloudfront
curl -sI "https://cdn.example.com/samples/sample.jpg?Expires=...&Signature=AAA...&Key-Pair-Id=K..." \
  | grep -iE "^HTTP/|x-cache|age|cache-control"

# 2차 호출 (만료 시각이 다른 서명 B, 같은 경로) -> X-Cache: Hit from cloudfront
curl -sI "https://cdn.example.com/samples/sample.jpg?Expires=...&Signature=BBB...&Key-Pair-Id=K..." \
  | grep -iE "^HTTP/|x-cache|age|cache-control"
```

> <strong>참고</strong>: CloudFront 메트릭은 오리진이 서울(`ap-northeast-2`)이어도 항상 <strong>`us-east-1`</strong>에 쌓인다. 요청 기준 적중률은 Additional Metrics나 콘솔 <strong>Cache statistics</strong>(최근 60일 무료)에서 본다.

### 7.2 현실적인 기대치 — 적중률이 90%가 아니어도 성공이다

흔히 CDN을 붙이면 캐시 적중률이 80~90%는 나올 거라고 기대한다. 하지만 정적 공용 자산(로고, JS/CSS)과 <strong>사용자별 비공개 미디어</strong>는 트래픽 패턴이 다르다.

- <strong>롱테일(long-tail) 특성</strong> — 새로 올라오는 개인 사진이나 리포트는 소수의 권한 있는 사용자만 1~2번 조회하고 끝나는 경우가 많다. 첫 조회는 구조적으로 반드시 `Miss`가 난다.
- <strong>현실적인 적중률 구간</strong> — 이런 워크로드에서는 바이트 기준 캐시 적중률이 <strong>40~50%대</strong>에 형성되는 경우가 흔하다. 재조회·다중 기기 조회·가족이나 팀 내 공유 조회 구간을 엣지가 흡수한 결과다.
- <strong>오리진 페치 무료와 송신 단가 절감</strong> — S3에서 CloudFront로의 오리진 전송은 무료다. 한국(AP) 엣지 송신 단가도 S3 서울 직접 송신보다 약 25% 저렴하다(표준 단가 기준).
- <strong>적중률 40%대에서도 확실한 이득</strong> — S3 `GET` 요청 감소, 오리진 전송 무료, 낮은 송신 단가가 합쳐져 비용과 지연 시간을 함께 줄인다.

---

## 정리 — 시리즈를 마치며

5편에 걸쳐 CloudFront의 원리부터 실습, 운영, 미디어, 그리고 비공개 자산 무중단 전환까지 다뤘다.

| Part | 주제 | 핵심 |
|------|------|------|
| <strong>1편</strong> | 개념 | 엣지 캐시·캐시 키·`Cache-Control`/TTL·무효화 vs 버저닝 |
| <strong>2편</strong> | 실습 | Spring Boot + Kotlin 오리진 + Behavior 분리 + Terraform + `X-Cache` 검증 |
| <strong>3편</strong> | 운영 | 사설 콘텐츠·엣지 로직·보안(도메인·OAC·WAF)·모니터링 |
| <strong>4편</strong> | 미디어 | 이미지 리사이징(온디맨드 + 캐싱)·영상 트랜스코딩(MediaConvert)·HLS/DASH 서빙 |
| <strong>5편</strong> | 전환기 | Presigned URL → Signed URL + OAC, 캐시 키 분리, Feature Flag 무중단 롤아웃 |

- <strong>서명 주체를 옮겨야 캐싱이 열린다</strong> — S3 Presigned URL은 도메인만 바꿔도 캐싱되지 않는다. CloudFront Signed URL로 옮겨 엣지 검증과 캐시 키를 분리해야 한다.
- <strong>짧은 서명 만료 + 긴 캐시 TTL</strong> — 두 값을 독립으로 두면 보안 위험을 줄이면서 캐시 효율을 챙길 수 있다.
- <strong>순서와 추상화가 무중단을 만든다</strong> — `AssetUrlSigner` 인터페이스와 기능 플래그로 즉시 롤백 경로를 확보하고, 버킷 잠금은 기존 Presigned 만료 뒤에 수행한다.
- <strong>현실적인 지표로 성과를 판단한다</strong> — 비공개 롱테일 미디어는 40~50%대 적중률만 나와도 S3 부하 감소와 송신 단가 절감 효과가 뚜렷하다.

---

## 부록

### A. 접근 방식 3종 비교

| 기준 | S3 Presigned URL | CloudFront Signed URL + OAC | 퍼블릭 CDN |
|------|------|------|------|
| 접근 제어 | 요청마다 S3가 SigV4 검증 | 엣지가 Key Group 공개키로 검증 | 없음 (URL 알면 누구나) |
| 엣지 캐싱 | 불가 (S3 직행) | <strong>가능</strong> (서명 쿼리 캐시 키 제외) | 가능 |
| URL 만료 관리 | 만료 길게 잡으면 유출 위험 큼 | 짧은 만료(수 시간) + 긴 캐시 TTL 독립 | 만료 없음 |
| S3 직접 접근 | 허용 필요 | <strong>차단 가능</strong> (OAC 전용 정책) | 차단 가능 (OAC) |
| 송신 단가 (서울 기준) | S3 인터넷 송신 (높음) | CloudFront AP 송신 (약 25% 저렴 + 오리진 페치 무료) | CloudFront 송신 |
| 적합한 자산 | 업로드(`PUT`), 1회성 백업 | 프로필·첨부 파일·비공개 리포트 | 로고, 정적 JS/CSS, 공개 이미지 |

### B. 용어집

| 용어 | 설명 |
|------|------|
| Presigned URL | AWS 자격증명으로 S3 객체에 한시적 접근 권한을 부여해 발급하는 S3 직행 URL |
| Signed URL | CloudFront Key Group 개인키로 서명해 엣지에서 접근 권한과 만료를 검증하는 URL |
| OAC (Origin Access Control) | S3 버킷이 특정 CloudFront 배포의 요청만 허용하도록 SigV4로 인증하는 최신 방식 |
| OAI (Origin Access Identity) | OAC 이전에 쓰이던 구형 CloudFront-S3 인증 방식 (신규 구성 비권장) |
| Key Group / TrustedKeyGroups | CloudFront에 등록한 공개키 묶음으로, 배포가 Signed URL 서명을 검증할 때 참조하는 설정 |
| Canned Policy | 만료 시각(`Expires`)만 지정하는 단순한 CloudFront Signed URL 정책 형식 |
| Custom Policy | 만료·시작 시각, IP 대역, 와일드카드 경로까지 지정할 수 있는 JSON 기반 서명 정책 |
| SigV4 (Signature Version 4) | AWS API 요청의 무결성과 발신자를 검증하는 표준 서명 프로토콜 |
| TTL (Time To Live) | CloudFront 엣지가 캐시된 객체를 오리진 재확인 없이 유지하는 시간 |
| CORS (Cross-Origin Resource Sharing) | 브라우저가 다른 출처(도메인)의 리소스를 읽을 때 허용 여부를 검증하는 보안 규칙 |
| CSP (Content Security Policy) | 웹 페이지가 이미지·스크립트 등을 불러올 수 있는 허용 도메인을 제한하는 브라우저 보안 헤더 |
| IaC (Infrastructure as Code) | Terraform처럼 인프라 구성을 코드로 정의하고 버전 관리하는 방식 |
| Feature Flag | 코드 재작성 없이 설정값 토글로 기능 활성화와 롤백을 제어하는 기법 |
| WAF (Web Application Firewall) | CloudFront 앞단에서 비정상 요청이나 공격 패턴을 차단하는 웹 방화벽 |
| UUID | 파일 경로 충돌과 덮어쓰기를 피하기 위해 객체 키에 붙이는 범용 고유 식별자 |
| CDN (Content Delivery Network) | 사용자와 가까운 엣지 서버에 콘텐츠를 캐싱해 지연 시간과 오리진 부하를 줄이는 분산 네트워크 |
| SDK (Software Development Kit) | AWS 서비스 연동과 서명 생성 등을 쉽게 호출하도록 제공하는 언어별 라이브러리 모음 |
| PEM | RSA 공개키·개인키를 텍스트 형태로 인코딩해 저장하는 표준 키 포맷 |
| ZIP | 여러 파일을 하나로 묶어 압축하는 아카이브 파일 형식 |
| PDF | 문서 레이아웃을 유지해 배포하는 표준 문서 파일 형식 |
| JS / CSS | 웹 프론트엔드의 스크립트(JavaScript)와 스타일시트(Cascading Style Sheets) 정적 파일 |
| HLS / DASH | 영상을 작은 조각으로 나눠 적응형 화질로 전송하는 스트리밍 포맷 (4편 참조) |
| 롱테일 (Long-tail) | 소수 인기 항목보다 수많은 개별 항목이 1~2회씩 드물게 조회되는 트래픽 분포 |

### C. 참고 자료

- [Serve private content with signed URLs and signed cookies (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html)
- [Restrict access to an Amazon S3 origin with OAC (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)
- [Control the cache key with cache policies (AWS Docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/controlling-the-cache-key.html)
- [CloudFrontUtilities in AWS SDK for Java 2.x (AWS Docs)](https://docs.aws.amazon.com/sdk-for-java/latest/developer-guide/examples-cloudfront.html)
- [Amazon CloudFront Pricing (AWS)](https://aws.amazon.com/cloudfront/pricing/)
