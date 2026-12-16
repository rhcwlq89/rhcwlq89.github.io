---
title: "Authentication & SSO Practical Guide Part 3: Spring Boot SSO Integration (Keycloak, Okta & Entra ID)"
description: "Integrate Spring Boot and Spring Security with Keycloak, Okta, and Microsoft Entra ID over OAuth2/OIDC and SAML 2.0, covering role mapping, Single Logout, reverse-proxy redirects, shared sessions, and MockMvc testing."
pubDate: "2026-03-12T11:00:00+09:00"
updatedDate: "2026-12-17T04:55:00+09:00"
lang: en
tags: ["Spring Boot", "Spring Security", "SSO", "OAuth2", "OIDC", "SAML", "Keycloak"]
heroImage: "../../../assets/SpringSsoIntegrationGuide.png"
---

## Introduction

As internal tools and customer portals grow, **Single Sign-On (SSO)** becomes essential. Users sign in once across every application, and engineering teams stop duplicating password storage, MFA, and lockout flows in every service.

Spring Security provides first-class support for both **OAuth2/OIDC** and **SAML 2.0**. New web and mobile services should default to JSON/JWT-based OIDC, reserving SAML 2.0 for legacy enterprise Identity Providers.

This guide covers Spring Boot (Kotlin) multi-IdP integration with local Keycloak, Okta, and Microsoft Entra ID, Single Logout, reverse-proxy and session troubleshooting, and `MockMvc` testing.
For cloud IAM federation concepts behind OIDC and SAML, see [AWS Credential & Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive).

- Part 1 — [OAuth 2.0, OIDC & PKCE Protocol Guide](/en/blog/oauth2-oidc-pkce-guide)
- Part 2 — [SAML 2.0 Authentication Guide (Microsoft Entra ID & Spring Security)](/en/blog/saml-authentication-guide)
- **Part 3 — Spring Boot SSO Integration Guide (Keycloak, Okta & Entra ID) (This post)**

---

## TL;DR

- <strong>Default to OAuth2/OIDC Authorization Code Flow for new SSO integrations</strong> — setting `issuer-uri` lets Spring Security auto-discover authorization, token, and JWKS endpoints.
- <strong>Map IdP roles via `GrantedAuthoritiesMapper` and link local users by immutable `sub` claim in `OidcUserService`</strong> — never key local user accounts solely on mutable email addresses.
- <strong>Terminate the IdP session on logout with `OidcClientInitiatedLogoutSuccessHandler` or OIDC Back-Channel Logout</strong> — clearing only the local app session causes immediate silent re-login.
- <strong>Fix `redirect_uri_mismatch` behind ALB/Nginx by setting `server.forward-headers-strategy: framework`</strong> — ensures `{baseUrl}` resolves to `https://` instead of `http://`.
- <strong>Share `HttpSession` across replicas when using `oauth2Login()`</strong> — pair with Spring Session + Redis/Valkey so OAuth2 `state` checks never fail behind a load balancer.

---

## 1. SSO Fundamentals and Protocol Selection

SSO separates authentication (**IdP, Identity Provider**) from business functionality (**SP, Service Provider**—your Spring Boot application).

```mermaid
graph TD
    IdP["Identity Provider (Keycloak, Okta, Microsoft Entra ID)"]
    AppA["App A (SP)"]
    AppB["App B (SP)"]
    AppC["App C (SP)"]

    IdP --> AppA
    IdP --> AppB
    IdP --> AppC
```

| Criterion | OAuth2 / OIDC | SAML 2.0 |
|-----------|---------------|----------|
| **Token Format** | JWT (JSON) | XML Assertion |
| **Transport** | HTTPS REST + browser redirect | Browser Redirect / HTTP POST |
| **Mobile & SPA Support** | Strong (supports PKCE) | Limited |
| **Setup Complexity** | Low (`issuer-uri` discovery) | Medium (certificates & XML metadata) |
| **Primary Use** | Default for modern web, mobile, SaaS | Legacy enterprise IdP integrations |

**OAuth2 vs. OIDC**: OAuth2 handles *authorization* ("can this app access a resource?"), while **OpenID Connect (OIDC)** adds an *authentication* layer ("who is this user?") via a signed JWT ID Token. Adding `openid` to `scope` automatically enables OIDC inside Spring Security's `oauth2Login()`.

---

## 2. OAuth2/OIDC SSO Implementation

### 2.1 Authorization Code Flow

For server-side web apps and BFF architectures, **Authorization Code Flow** keeps Access Tokens off the browser completely.

```mermaid
sequenceDiagram
    participant User as Browser
    participant SP as Spring Boot (SP)
    participant IdP as IdP (Keycloak / Okta)

    User->>SP: 1. Request /dashboard
    SP-->>User: 2. 302 Redirect (IdP authorize URL + state/nonce)
    User->>IdP: 3. Authenticate + MFA
    IdP-->>User: 4. 302 Redirect (/login/oauth2/code/{id}?code=...)
    User->>SP: 5. Deliver authorization code
    SP->>IdP: 6. Back-channel token exchange (code + client_secret)
    IdP-->>SP: 7. Return Access Token + ID Token (JWT)
    SP-->>User: 8. Create session and redirect to /dashboard
```

### 2.2 Dependencies and `application.yml`

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-oauth2-client")
    implementation("org.springframework.boot:spring-boot-starter-security")
}
```

Configuring `issuer-uri` triggers OIDC discovery against `/.well-known/openid-configuration`:

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          keycloak:
            client-id: my-app
            client-secret: ${KEYCLOAK_CLIENT_SECRET}
            scope: openid, profile, email
            authorization-grant-type: authorization_code
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          keycloak:
            issuer-uri: https://auth.example.com/realms/my-realm
```

### 2.3 SecurityFilterChain and Reading Claims

```kotlin
@Configuration
@EnableWebSecurity
class SecurityConfig {

    @Bean
    fun securityFilterChain(
        http: HttpSecurity,
        oidcLogoutSuccessHandler: LogoutSuccessHandler
    ): SecurityFilterChain {
        return http
            .authorizeHttpRequests { auth ->
                auth
                    .requestMatchers("/", "/public/**", "/actuator/health").permitAll()
                    .anyRequest().authenticated()
            }
            .oauth2Login { oauth2 ->
                oauth2.defaultSuccessUrl("/dashboard", true)
            }
            .logout { logout ->
                logout
                    .logoutSuccessHandler(oidcLogoutSuccessHandler)
                    .invalidateHttpSession(true)
                    .clearAuthentication(true)
            }
            .build()
    }
}
```

Inject `@AuthenticationPrincipal oidcUser: OidcUser` to access verified ID Token claims and mapped roles:

```kotlin
@RestController
@RequestMapping("/api")
class UserController {

    @GetMapping("/me")
    fun currentUser(
        @AuthenticationPrincipal oidcUser: OidcUser
    ): Map<String, Any?> {
        return mapOf(
            "sub" to oidcUser.subject,
            "name" to oidcUser.fullName,
            "email" to oidcUser.email,
            "roles" to oidcUser.authorities.map { it.authority }
        )
    }
}
```

---

## 3. Local Keycloak Setup, Role Mapping, and User Sync

### 3.1 Running Keycloak 26 with Docker

```yaml
services:
  keycloak:
    image: quay.io/keycloak/keycloak:26.1
    command: start-dev
    environment:
      KC_BOOTSTRAP_ADMIN_USERNAME: admin
      KC_BOOTSTRAP_ADMIN_PASSWORD: admin
    ports:
      - "8180:8080"
```

```bash
docker compose up -d
```

- Open `http://localhost:8180`, create realm `my-realm`, and register client `my-app` with Client authentication enabled and valid redirect URI `http://localhost:8080/login/oauth2/code/keycloak`.
- Export the generated secret to `KEYCLOAK_CLIENT_SECRET` and point `issuer-uri` to `http://localhost:8180/realms/my-realm`.

### 3.2 Mapping Keycloak Roles and Local Users

Extract `realm_access.roles` into Spring Security `ROLE_` authorities via `GrantedAuthoritiesMapper` so `@PreAuthorize("hasRole('ADMIN')")` works cleanly:

```kotlin
@Configuration
@EnableMethodSecurity
class OAuth2AuthorityConfig {

    @Bean
    fun keycloakGrantedAuthoritiesMapper(): GrantedAuthoritiesMapper {
        return GrantedAuthoritiesMapper { authorities ->
            val mapped = mutableSetOf<GrantedAuthority>()
            authorities.forEach { authority ->
                mapped.add(authority)
                if (authority is OidcUserAuthority) {
                    val realmAccess = authority.idToken.getClaim<Map<String, Any>>("realm_access")
                    val roles = realmAccess?.get("roles") as? List<*>
                    roles?.forEach { role ->
                        mapped.add(SimpleGrantedAuthority("ROLE_${role.toString().uppercase()}"))
                    }
                }
            }
            mapped
        }
    }
}
```

To synchronize with your local user table, extend `OidcUserService` and look up accounts by the immutable **`sub`** claim:

```kotlin
@Service
class ProvisioningOidcUserService(
    private val userRepository: UserRepository
) : OidcUserService() {

    override fun loadUser(userRequest: OidcUserRequest): OidcUser {
        val oidcUser = super.loadUser(userRequest)
        val user = userRepository.findByProviderSubject(oidcUser.subject)
            ?: userRepository.save(
                User(
                    providerSubject = oidcUser.subject,
                    email = oidcUser.email,
                    name = oidcUser.fullName
                )
            )
        return AuthenticatedOidcUser(oidcUser, user)
    }
}
```

- Always key external identity links on `sub` (or `issuer + sub` for multi-IdP apps) because email addresses change over time.

---

## 4. Okta, Microsoft Entra ID, and Multi-IdP Setup

Standards-compliant SaaS IdPs work with the same Spring Security code by swapping `issuer-uri`:

| IdP | `issuer-uri` Pattern |
|-----|----------------------|
| **Keycloak** | `https://<host>/realms/<realm-name>` |
| **Okta** | `https://<okta-domain>/oauth2/default` |
| **Microsoft Entra ID** (formerly Azure AD) | `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| **Google** | `https://accounts.google.com` (built-in Spring Security provider) |

Support multiple IdPs simultaneously by listing multiple `registration` entries and linking users to `/oauth2/authorization/{registrationId}`:

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          okta:
            client-id: ${OKTA_CLIENT_ID}
            client-secret: ${OKTA_CLIENT_SECRET}
            scope: openid, profile, email
          entra:
            client-id: ${ENTRA_CLIENT_ID}
            client-secret: ${ENTRA_CLIENT_SECRET}
            scope: openid, profile, email
        provider:
          okta:
            issuer-uri: https://${OKTA_DOMAIN}/oauth2/default
          entra:
            issuer-uri: https://login.microsoftonline.com/${ENTRA_TENANT_ID}/v2.0
```

---

## 5. SAML 2.0 SSO for Legacy Enterprise IdPs

When integrating with an enterprise IdP that supports only SAML 2.0, add `spring-security-saml2-service-provider`:

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-security")
    implementation("org.springframework.security:spring-security-saml2-service-provider")
}
```

```yaml
spring:
  security:
    saml2:
      relyingparty:
        registration:
          corporate-idp:
            signing:
              credentials:
                - private-key-location: ${SAML_PRIVATE_KEY_LOCATION}
                  certificate-location: ${SAML_CERT_LOCATION}
            assertingparty:
              metadata-uri: https://idp.example.com/metadata.xml
            singlelogout:
              binding: POST
              url: "{baseUrl}/logout/saml2/slo"
```

```kotlin
@Configuration
@EnableWebSecurity
class SamlSecurityConfig {

    @Bean
    fun samlFilterChain(http: HttpSecurity): SecurityFilterChain {
        return http
            .authorizeHttpRequests { auth ->
                auth
                    .requestMatchers("/", "/public/**").permitAll()
                    .anyRequest().authenticated()
            }
            .saml2Login { saml2 ->
                saml2.defaultSuccessUrl("/dashboard", true)
            }
            .saml2Logout { }
            .build()
    }
}
```

- Mount production signing keys from AWS Secrets Manager or Kubernetes Secrets (`file:/run/secrets/saml.key`)—never commit private keys to Git.
- For a full walkthrough of SAML Assertion validation, Microsoft Entra ID setup, and Single Logout debugging, continue with the [SAML 2.0 Authentication Complete Guide](/en/blog/saml-authentication-guide).

---

## 6. Single Logout, Shared Sessions, and Token Refresh

### 6.1 Single Logout (SLO)

Invalidating only the local `HttpSession` leaves the IdP session active, silently logging the user back in on the next request. Register `OidcClientInitiatedLogoutSuccessHandler` to redirect through the IdP's `end_session_endpoint`:

```kotlin
@Configuration
class OidcLogoutConfig(
    private val clientRegistrationRepository: ClientRegistrationRepository
) {

    @Bean
    fun oidcLogoutSuccessHandler(): LogoutSuccessHandler {
        val handler = OidcClientInitiatedLogoutSuccessHandler(clientRegistrationRepository)
        handler.setPostLogoutRedirectUri("{baseUrl}/")
        return handler
    }
}
```

- When administrators must revoke sessions across all applications immediately from the IdP console, also enable **OIDC Back-Channel Logout** (`.oidcLogout { it.backChannel { } }`).

### 6.2 Multi-Replica Sessions and Automatic Token Refresh

Because `oauth2Login()` stores `state`, `nonce`, and the authenticated principal in `HttpSession`, running two or more replicas behind a load balancer causes `authorization_request_not_found` errors unless sessions are externalized with **Spring Session Data Redis/Valkey** (see [Spring Boot Practical Guide Part 2](/en/blog/springboot-practical-guide-2)).

To automatically refresh Access Tokens when calling downstream APIs, wire `refreshToken()` into `OAuth2AuthorizedClientManager`:

```kotlin
@Configuration
class OAuth2ClientManagerConfig {

    @Bean
    fun authorizedClientManager(
        registrations: ClientRegistrationRepository,
        authorizedClients: OAuth2AuthorizedClientRepository
    ): OAuth2AuthorizedClientManager {
        val provider = OAuth2AuthorizedClientProviderBuilder.builder()
            .authorizationCode()
            .refreshToken()
            .build()
        return DefaultOAuth2AuthorizedClientManager(registrations, authorizedClients).apply {
            setAuthorizedClientProvider(provider)
        }
    }
}
```

---

## 7. Production Troubleshooting and Testing

### 7.1 Three Recurring Production Pitfalls

**`redirect_uri_mismatch` behind ALB or Nginx**

When a reverse proxy terminates TLS, Spring Boot sees incoming `http://` requests and expands `{baseUrl}` with `http://`. Enable forwarded header processing so `X-Forwarded-Proto` restores `https://`:

```yaml
server:
  forward-headers-strategy: framework
```

**`authorization_request_not_found`**

Occurs when OAuth2 callbacks hit a different replica without shared sessions, or when `SameSite=Strict` drops the session cookie across the IdP redirect. Use Redis/Valkey session storage and keep cookie `SameSite=Lax`.

**`invalid_token` due to clock skew**

Verify host NTP (`chrony`) synchronization first; only if upstream clock drift is unavoidable, configure an explicit tolerance on `JwtTimestampValidator` (default is 60 seconds).

### 7.2 Testing OIDC Endpoints with `MockMvc`

Use `SecurityMockMvcRequestPostProcessors.oidcLogin()` from `spring-security-test` to verify OIDC claims and authorities without spinning up an IdP:

```kotlin
@WebMvcTest(UserController::class)
class UserControllerTest {

    @Autowired
    private lateinit var mockMvc: MockMvc

    @Test
    fun `authenticated OIDC user fetches profile`() {
        mockMvc.get("/api/me") {
            with(
                oidcLogin()
                    .authorities(SimpleGrantedAuthority("ROLE_ADMIN"))
                    .idToken { token ->
                        token.subject("user-123")
                        token.claim("email", "test@example.com")
                        token.claim("name", "Hojong")
                    }
            )
        }.andExpect {
            status { isOk() }
            jsonPath("$.sub") { value("user-123") }
            jsonPath("$.email") { value("test@example.com") }
        }
    }

    @Test
    fun `unauthenticated request redirects to login`() {
        mockMvc.get("/api/me")
            .andExpect { status { is3xxRedirection() } }
    }
}
```

- Only `testImplementation("org.springframework.security:spring-security-test")` is required.
- For local UI iteration without an IdP, isolate a `@Profile("local")` security config or mock the OIDC provider with WireMock.

---

## Recap

Production SSO integration with Spring Boot succeeds when you handle the four operational boundaries cleanly:

- **Protocols (§1–§5)**: default to OAuth2/OIDC with `issuer-uri` auto-discovery; reserve SAML 2.0 for legacy enterprise IdPs.
- **Roles & user sync (§3)**: map IdP roles with `GrantedAuthoritiesMapper` and link local accounts by immutable `sub` claims.
- **Sessions, logout & testing (§6–§7)**: enable `server.forward-headers-strategy: framework`, share sessions with Redis/Valkey across replicas, close IdP sessions with Single Logout, and verify endpoints via `oidcLogin()`.

---

## Appendix

### Access Token vs. ID Token

| Dimension | Access Token | ID Token |
|-----------|--------------|----------|
| **Purpose** | Authorize API access | Authenticate user identity in client |
| **Audience** | Resource Server (APIs) | Client Application (your SP) |
| **Claims** | `scope`, expiry, permissions | `sub`, `email`, `name`, `iss`, `aud` |

### Related Guides and Official References

- [SAML 2.0 Authentication Complete Guide](/en/blog/saml-authentication-guide) — deep dive into SAML 2.0 and Microsoft Entra ID integration
- [AWS Credential & Federation Deep Dive](/en/blog/aws-credential-federation-deep-dive) — OIDC/SAML federation and temporary credentials
- [Spring Boot Practical Guide Part 2: Caching & Redis/Valkey](/en/blog/springboot-practical-guide-2) — operating Redis/Valkey for shared Spring Sessions
- [Spring Boot Practical Guide Part 8: Production Verification](/en/blog/springboot-practical-guide-8) — Testcontainers and WireMock integration testing
- [Spring Security OAuth2 Login Reference](https://docs.spring.io/spring-security/reference/servlet/oauth2/login/index.html)
- [Spring Security SAML 2.0 Reference](https://docs.spring.io/spring-security/reference/servlet/saml2/index.html)
- [Keycloak Documentation](https://www.keycloak.org/documentation)
