---
title: "인증 · SSO 실전 가이드 1편: OAuth 2.0 · OIDC + PKCE 프로토콜 완벽 가이드"
description: "OAuth 2.1 기준으로 Authorization Code + PKCE(S256) 동작 원리, state·nonce 방어, ID Token과 Access Token 차이, BFF + HttpOnly 쿠키 전략, Refresh Token Rotation, Spring Security PKCE 구현까지 정리합니다."
pubDate: 2026-03-12T09:00:00+09:00
updatedDate: 2026-12-17T04:55:00+09:00
tags:
  [
    "OAuth2",
    "OIDC",
    "PKCE",
    "SSO",
    "Spring Security",
    "Authentication",
    "Security",
  ]
heroImage: "../../assets/OAuth2OidcPkceGuide.png"
---

## 서론

소셜 로그인, 사내 SSO, 마이크로서비스 API 인가까지 현대 웹·모바일 인증의 사실상 표준은 <strong>OAuth 2.0 + OIDC(OpenID Connect)</strong>다.
하지만 실무에서는 "OAuth 2.0은 인증 프로토콜인가, 인가 프로토콜인가?", "SPA에서 `client_secret`이 없는데 어떻게 안전하게 토큰을 받는가?", "PKCE가 정확히 어떤 공격을 막는가?" 같은 질문에서 설계가 흔들리는 경우가 많다.

이 3부작 시리즈는 프로토콜 원리에서 출발해 엔터프라이즈 SAML과 Spring Boot 멀티 IdP 실무 통합까지 하나의 흐름으로 연결한다.

- <strong>1편 — OAuth 2.0 · OIDC + PKCE 프로토콜 가이드 (이 글)</strong>
- 2편 — [SAML 2.0 인증 가이드 (Microsoft Entra ID · Spring Security)](/blog/saml-authentication-guide)
- 3편 — [Spring Boot SSO 실무 통합 가이드 (Keycloak · Okta · Entra ID)](/blog/spring-sso-integration-guide)

---

## TL;DR

- <strong>OAuth 2.0은 리소스 접근 권한을 위임하는 인가(Authorization) 프레임워크이고, OIDC가 그 위에 `ID Token`(JWT)을 얹어 사용자 인증(Authentication)을 완성한다</strong> — `Access Token`으로 로그인 사용자를 판별하면 안 된다.
- <strong>OAuth 2.1 기준 브라우저·모바일·서버 앱 모두 Authorization Code + PKCE(`S256`)가 기본 표준이다</strong> — 기존 Implicit Grant와 Password Grant(ROPC)는 보안 취약점으로 폐기 대상이다.
- <strong>PKCE는 일회성 난수(`code_verifier`)와 그 SHA-256 해시(`code_challenge`)로 Authorization Code 탈취 공격을 무력화한다</strong> — 공격자가 리다이렉트된 `code`를 가로채도 원본 `code_verifier` 없이는 토큰으로 교환할 수 없다.
- <strong>`state`는 CSRF를 막고, `nonce`는 ID Token Replay를 막으며, PKCE는 Authorization Code 가로채기를 막는다</strong> — 세 파라미터는 서로 대체 불가하므로 함께 검증한다.
- <strong>웹 프론트엔드 토큰 저장은 브라우저 `localStorage` 대신 BFF(Backend for Frontend) + `HttpOnly` 쿠키를 우선 채택한다</strong> — 불가피하게 공개 클라이언트에 Refresh Token을 발급하면 Refresh Token Rotation과 재사용 감지(Reuse Detection)를 강제한다.

---

## 1. OAuth 2.0 vs OIDC와 OAuth 2.1 전환

### 1.1 역할 분리: 인가 vs 인증

| 구분 | OAuth 2.0 | OpenID Connect (OIDC) |
|-----|-----------|------------------------|
| **목적** | 제3자 앱에 API 접근 권한 위임(인가) | "이 사용자가 누구인가" 신원 확인(인증) |
| **핵심 토큰** | **Access Token** (API 호출용) | **ID Token** (서명된 JWT, `sub`·`email`·`aud`·`nonce`) |
| **필수 스코프** | 서비스별 권한 (`read:orders`) | `openid` (선택: `profile`, `email`) |
| **검증 주체** | Resource Server (백엔드 API) | Client (로그인을 요청한 앱) |

- Resource Server(API)에 `ID Token`을 `Authorization: Bearer`로 넘기거나, 반대로 클라이언트가 `Access Token` 페이로드를 파싱해 사용자 정보를 읽는 패턴은 대표적인 안티패턴이다.

### 1.2 OAuth 2.1에서 사라진 레거시 Grant

| Grant 방식 | OAuth 2.1 상태 | 이유 |
|-----------|---------------|------|
| **Authorization Code + PKCE** | **필수 표준** | 공개 클라이언트(SPA·모바일)와 기밀 클라이언트(서버) 모두 안전 |
| **Client Credentials** | 유지 | 사용자가 없는 서버-대-서버(M2M) API 호출 전용 |
| **Implicit Grant (`response_type=token`)** | **폐기** | Access Token이 브라우저 URL 프래그먼트·히스토리에 노출 |
| **Resource Owner Password (ROPC)** | **폐기** | 클라이언트 앱이 사용자의 원본 비밀번호를 직접 취급 |

---

## 2. Authorization Code + PKCE 동작 원리

### 2.1 왜 PKCE가 필요한가

모바일 앱의 커스텀 URL 스킴(`myapp://callback`)이나 브라우저 리다이렉트 구간에서는 악성 앱·확장 프로그램이 `code` 파라미터를 가로챌 수 있다.
기밀 클라이언트(서버)는 토큰 교환 시 `client_secret`으로 신원을 증명하지만, SPA나 모바일 앱은 코드가 사용자 기기에 내려가므로 비밀키를 숨길 수 없다.

<strong>PKCE(Proof Key for Code Exchange, RFC 7636)</strong>는 요청마다 새로운 일회성 비밀값(`code_verifier`)을 만들어 이 문제를 해결한다.

```mermaid
sequenceDiagram
    participant Client as 클라이언트 (SPA / BFF / App)
    participant AS as Authorization Server (IdP)

    Note over Client: 1. 난수 code_verifier 생성<br/>code_challenge = BASE64URL(SHA256(verifier))
    Client->>AS: 2. /authorize (code_challenge, S256, state, nonce)
    AS-->>Client: 3. 사용자 로그인 · 동의 후 302 + code, state
    Note over Client: 4. state 일치 검증
    Client->>AS: 5. POST /token (code + 원본 code_verifier)
    Note over AS: 6. SHA256(code_verifier) == 저장된 code_challenge 검증
    AS-->>Client: 7. ID Token + Access Token (+ Refresh Token)
```

### 2.2 `code_verifier` · `state` · `nonce`의 역할 분리

| 파라미터 | 생성 시점 | 방어 대상 공격 | 검증 위치 |
|---------|----------|---------------|-----------|
| **`code_verifier` / `code_challenge`** | 로그인 요청마다 43~128자 고엔트로피 난수 | 리다이렉트 `code` 가로채기(Code Interception) | Authorization Server `/token` |
| **`state`** | 로그인 요청마다 난수 생성 후 세션 저장 | 로그인 CSRF (공격자 계정 강제 연동) | Client 콜백 엔드포인트 |
| **`nonce`** | 로그인 요청마다 난수 생성 후 세션 저장 | ID Token 재전송 공격(Replay Attack) | Client ID Token 검증 단계 |

- `code_challenge_method`는 반드시 **`S256`**만 허용한다. `plain` 방식은 네트워크 로그나 브라우저 히스토리에 평문 `code_verifier`가 그대로 남으므로 보안 효과가 없다.
- OAuth 2.1은 서버 측 기밀 클라이언트(Confidential Client)에도 `client_secret`과 **함께** PKCE를 켜도록 권장한다. 토큰 엔드포인트 주입 공격(Code Injection)까지 함께 차단하기 때문이다.

---

## 3. 토큰 수명주기와 저장 전략

### 3.1 SPA 토큰 저장 vs BFF(Backend for Frontend)

프론트엔드 SPA가 브라우저에서 직접 OAuth 토큰을 받아 `localStorage`나 `sessionStorage`에 보관하면, XSS 취약점 하나만으로 공격자가 Access Token과 Refresh Token을 통째로 탈취한다.

| 아키텍처 | 토큰 보관 위치 | XSS 내성 | 추천 환경 |
|---------|---------------|---------|----------|
| **BFF + HttpOnly 세션 쿠키** | 서버 세션(Redis)에 토큰 저장, 브라우저는 `HttpOnly; Secure; SameSite=Lax` 쿠키만 보유 | **높음** (JS에서 토큰 접근 불가) | **웹 서비스 기본 권장** |
| **SPA 직접 PKCE (Public Client)** | 메모리 변수(새로고침 시 재발급) | 중간 | 백엔드 없는 정적 SPA, 모바일 네이티브 앱 |

### 3.2 Refresh Token Rotation과 재사용 감지

공개 클라이언트(모바일 앱·SPA)에 Refresh Token을 발급해야 한다면 **Refresh Token Rotation**을 반드시 켠다.

- 클라이언트가 `RT1`으로 새 Access Token을 갱신할 때마다 Authorization Server는 `RT1`을 즉시 폐기하고 새 `RT2`를 발급한다.
- 만약 이미 폐기한 `RT1`으로 누군가 다시 토큰 갱신을 시도하면(**Reuse Detection**), 토큰 탈취로 간주해 해당 로그인 패밀리의 모든 Refresh Token(`RT2` 포함)을 일괄 무효화하고 재로그인을 강제한다.

---

## 4. Spring Security OAuth2 Client에서 PKCE 활성화

Spring Security 6.x / 7.x의 `oauth2Login()`은 공개 클라이언트(`client-authentication-method: none`)에 PKCE를 자동 적용한다.
기밀 클라이언트(서버 BFF)에서도 OAuth 2.1 권장에 맞춰 PKCE를 함께 켜려면 `DefaultOAuth2AuthorizationRequestResolver`에 `OAuth2AuthorizationRequestCustomizers.withPkce()`를 등록한다.

### 4.1 `application.yml`

```yaml
server:
  forward-headers-strategy: framework

spring:
  security:
    oauth2:
      client:
        registration:
          oidc-idp:
            client-id: ${OAUTH_CLIENT_ID}
            client-secret: ${OAUTH_CLIENT_SECRET}
            authorization-grant-type: authorization_code
            scope:
              - openid
              - profile
              - email
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          oidc-idp:
            issuer-uri: https://idp.example.com/realms/prod
```

### 4.2 PKCE 커스터마이저 등록 (Kotlin)

```kotlin
@Configuration
@EnableWebSecurity
class OAuth2PkceSecurityConfig(
    private val clientRegistrationRepository: ClientRegistrationRepository,
) {

    @Bean
    fun securityFilterChain(http: HttpSecurity): SecurityFilterChain {
        val authorizationRequestResolver = DefaultOAuth2AuthorizationRequestResolver(
            clientRegistrationRepository,
            OAuth2AuthorizationRequestRedirectFilter.DEFAULT_AUTHORIZATION_REQUEST_BASE_URI,
        ).apply {
            setAuthorizationRequestCustomizer(OAuth2AuthorizationRequestCustomizers.withPkce())
        }

        http
            .authorizeHttpRequests { auth ->
                auth
                    .requestMatchers("/", "/actuator/health", "/error").permitAll()
                    .anyRequest().authenticated()
            }
            .oauth2Login { oauth2 ->
                oauth2.authorizationEndpoint { endpoint ->
                    endpoint.authorizationRequestResolver(authorizationRequestResolver)
                }
            }

        return http.build()
    }
}
```

- `issuer-uri` 한 줄만 지정하면 Spring Security가 `/.well-known/openid-configuration`에서 Authorization·Token·JWKS 엔드포인트를 자동 탐색하고 `state`, `nonce`, ID Token 서명(JWKS)까지 자동 검증한다.
- Resource Server(API 서버) 쪽 JWT 검증과 `@AuthenticationPrincipal` 처리 패턴은 [스프링 사전과제 가이드 5편](/blog/spring-boot-pre-interview-guide-5)에서 자세히 다룬다.

---

## 5. 실무 보안 체크리스트와 다음 단계

- **`redirect_uri` 정확 일치 강제**: 와일드카드(`https://*.example.com/*`)를 허용하면 Open Redirect를 통해 `code`가 외부 도메인으로 유출한다. IdP에 정확한 콜백 URL만 등록한다.
- **`Access Token` 수명 최소화**: Access Token은 5~15분으로 짧게 유지하고, 백엔드 API는 매 요청마다 `iss`, `aud`, `exp`, `scope`를 검증한다.
- **프록시 헤더 설정**: ALB·Nginx 뒤에서 `{baseUrl}`이 `http://`로 생성해 `redirect_uri_mismatch`가 뜨지 않도록 `server.forward-headers-strategy: framework`를 반드시 켠다.
- **클라우드 OIDC 페더레이션**: 사용자 로그인이 아니라 GitHub Actions나 EKS 파드가 AWS STS 임시 자격 증명을 받는 OIDC 원리는 [AWS 자격증명 페더레이션 심화](/blog/aws-credential-federation-deep-dive)에서 이어서 볼 수 있다.

다음 편인 [2편 — SAML 2.0 인증 가이드](/blog/saml-authentication-guide)에서는 대기업·Microsoft Entra ID 환경에서 마주치는 SAML 2.0 프로토콜과 Spring Security SAML2 연동을 다룬다.
