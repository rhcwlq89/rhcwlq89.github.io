---
title: "Authentication & SSO Practical Guide Part 1: OAuth 2.0, OIDC, and PKCE Deep Dive"
description: "Master OAuth 2.1 Authorization Code with PKCE (S256), state and nonce protection, ID Token vs Access Token boundaries, BFF with HttpOnly cookies, Refresh Token Rotation, and Spring Security PKCE configuration."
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
heroImage: "../../../assets/OAuth2OidcPkceGuide.png"
---

## Introduction

**OAuth 2.0 + OIDC (OpenID Connect)** is the default authentication and delegated authorization stack for modern web and mobile applications.
Yet teams routinely stumble on architectural boundaries: mixing up Access Tokens with ID Tokens, storing tokens in browser `localStorage`, or skipping PKCE on confidential clients.

This three-part series connects protocol fundamentals to enterprise SAML and multi-IdP Spring Boot integration:

- **Part 1 — OAuth 2.0, OIDC & PKCE Protocol Guide (This post)**
- Part 2 — [SAML 2.0 Authentication Guide (Microsoft Entra ID & Spring Security)](/en/blog/saml-authentication-guide)
- Part 3 — [Spring Boot SSO Integration Guide (Keycloak, Okta & Entra ID)](/en/blog/spring-sso-integration-guide)

---

## TL;DR

- **OAuth 2.0 handles delegated authorization while OIDC adds an authentication layer via signed `ID Token` JWTs** — never identify logged-in users by parsing opaque or API-scoped Access Tokens.
- **Under OAuth 2.1, Authorization Code + PKCE (`S256`) is the universal default for SPAs, mobile apps, and server-side apps** — Implicit Grant and Password Grant (ROPC) are deprecated.
- **PKCE binds the authorization request to the token exchange using a per-request secret (`code_verifier`) and its SHA-256 hash (`code_challenge`)** — intercepted authorization codes are useless without the original verifier.
- **`state` stops login CSRF, `nonce` stops ID Token replay, and PKCE stops authorization code interception** — enforce all three because none replaces the others.
- **Prefer the BFF (Backend for Frontend) + `HttpOnly` cookie pattern over browser `localStorage` for web apps** — when public clients must hold Refresh Tokens, enforce Refresh Token Rotation with reuse detection.

---

## 1. OAuth 2.0 vs OIDC and the Shift to OAuth 2.1

### 1.1 Clear Separation of Concerns

| Aspect | OAuth 2.0 | OpenID Connect (OIDC) |
|-------|-----------|------------------------|
| **Goal** | Delegate API access to a third-party app (authorization) | Verify who the user is (authentication) |
| **Primary Token** | **Access Token** (calls APIs) | **ID Token** (signed JWT with `sub`, `email`, `aud`, `nonce`) |
| **Required Scope** | API permissions (`read:orders`) | `openid` (optional: `profile`, `email`) |
| **Intended Consumer** | Resource Server (backend API) | Client (the app requesting login) |

- Sending an `ID Token` as a Bearer token to backend APIs, or inspecting an `Access Token` on the client to infer user identity, breaks protocol guarantees and couples clients to IdP internals.

### 1.2 Legacy Grants Removed in OAuth 2.1

| Grant Type | OAuth 2.1 Status | Rationale |
|-----------|------------------|-----------|
| **Authorization Code + PKCE** | **Required default** | Protects both public (SPA/mobile) and confidential (server) clients |
| **Client Credentials** | Retained | Machine-to-machine calls with no end user |
| **Implicit Grant (`response_type=token`)** | **Deprecated** | Leaks Access Tokens into browser URL fragments and history |
| **Resource Owner Password (ROPC)** | **Deprecated** | Forces client apps to handle raw user passwords directly |

---

## 2. How Authorization Code + PKCE Works

### 2.1 Why PKCE Matters

On mobile custom URL schemes (`myapp://callback`) or browser redirects, a malicious app or extension can intercept the `code` query parameter.
Public clients cannot safeguard a static `client_secret` because their binary or JavaScript bundle ships to untrusted devices.

**PKCE (Proof Key for Code Exchange, RFC 7636)** creates a fresh cryptographic secret (`code_verifier`) per login attempt.

```mermaid
sequenceDiagram
    participant Client as Client (SPA / BFF / App)
    participant AS as Authorization Server (IdP)

    Note over Client: 1. Generate random code_verifier<br/>code_challenge = BASE64URL(SHA256(verifier))
    Client->>AS: 2. /authorize (code_challenge, S256, state, nonce)
    AS-->>Client: 3. User signs in -> 302 + code, state
    Note over Client: 4. Verify state matches session
    Client->>AS: 5. POST /token (code + raw code_verifier)
    Note over AS: 6. Verify SHA256(code_verifier) == stored code_challenge
    AS-->>Client: 7. ID Token + Access Token (+ Refresh Token)
```

### 2.2 Comparing `code_verifier`, `state`, and `nonce`

| Parameter | Generation | Attack Prevented | Verified By |
|----------|------------|------------------|-------------|
| **`code_verifier` / `code_challenge`** | 43–128 char high-entropy secret per login | Authorization code interception | Authorization Server `/token` |
| **`state`** | Random value bound to client session | Login CSRF (forcing attacker account login) | Client callback handler |
| **`nonce`** | Random value bound to client session | ID Token replay attack | Client ID Token verifier |

- Require `code_challenge_method=S256` exclusively; `plain` exposes the verifier in logs and browser history.
- OAuth 2.1 recommends enabling PKCE **alongside** `client_secret` on confidential server clients to close authorization code injection gaps too.

---

## 3. Token Lifecycle and Storage Strategy

### 3.1 SPA Direct Storage vs BFF (Backend for Frontend)

Storing Access or Refresh Tokens in `localStorage` or `sessionStorage` means any single XSS bug lets an attacker exfiltrate long-lived credentials.

| Architecture | Token Location | XSS Resilience | Best Fit |
|-------------|----------------|----------------|----------|
| **BFF + HttpOnly Session Cookie** | Tokens stay server-side (Redis); browser holds `HttpOnly; Secure; SameSite=Lax` cookie | **High** (inaccessible to JS) | **Default for web applications** |
| **Direct SPA with PKCE** | In-memory variables only | Medium | Pure static SPAs without a backend, native mobile apps |

### 3.2 Refresh Token Rotation and Reuse Detection

Whenever a public client uses Refresh Tokens, enable **Refresh Token Rotation**:

- Exchanging `RT1` issues a new Access Token plus `RT2` and invalidates `RT1` immediately.
- If a previously rotated token (`RT1`) is ever replayed (**Reuse Detection**), the Authorization Server treats the token family as compromised, revokes `RT2` as well, and forces re-authentication.

---

## 4. Enable PKCE in Spring Security OAuth2 Client

Spring Security 6.x / 7.x enables PKCE automatically for public clients (`client-authentication-method: none`).
To enforce PKCE on confidential BFF clients as recommended by OAuth 2.1, register `OAuth2AuthorizationRequestCustomizers.withPkce()` on `DefaultOAuth2AuthorizationRequestResolver`.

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

### 4.2 Register PKCE Customizer (Kotlin)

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

- Providing `issuer-uri` triggers OIDC discovery (`/.well-known/openid-configuration`) so Spring Security auto-configures endpoints and verifies `state`, `nonce`, and JWKS signatures out of the box.
- For Resource Server JWT validation and `@AuthenticationPrincipal` patterns, see [Spring Boot Pre-Interview Guide Part 5](/en/blog/spring-boot-pre-interview-guide-5).

---

## 5. Production Security Checklist and Next Step

- **Exact `redirect_uri` Matching**: Never register wildcard redirect URIs (`https://*.example.com/*`); exact matching blocks Open Redirect code exfiltration.
- **Short-Lived Access Tokens**: Keep Access Token lifetimes between 5 and 15 minutes and verify `iss`, `aud`, `exp`, and `scope` on every API call.
- **Reverse Proxy Headers**: Enable `server.forward-headers-strategy: framework` behind ALB or Nginx so `{baseUrl}` resolves with `https://`.
- **Cloud OIDC Federation**: For workload-to-AWS STS federation (GitHub Actions and EKS), see [AWS Credential Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive).

Continue to [Part 2 — SAML 2.0 Authentication Guide](/en/blog/saml-authentication-guide) to cover enterprise SAML assertions, Microsoft Entra ID, and Spring Security SAML2 integration.
