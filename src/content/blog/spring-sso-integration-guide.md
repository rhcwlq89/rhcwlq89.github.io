---
title: "인증 · SSO 실전 가이드 3편: Spring Boot SSO 실무 통합 (Keycloak · Okta · Entra ID)"
description: "Spring Boot와 Spring Security로 Keycloak, Okta, Microsoft Entra ID와 OAuth2/OIDC·SAML 2.0 SSO를 연동하고, 역할 매핑·Single Logout·프록시 리다이렉트·테스트까지 실무 기준으로 정리합니다."
pubDate: 2026-03-12T11:00:00+09:00
updatedDate: 2026-12-17T04:55:00+09:00
tags:
  - Spring Boot
  - Spring Security
  - SSO
  - OAuth2
  - OIDC
  - SAML
  - Keycloak
heroImage: "../../assets/SpringSsoIntegrationGuide.png"
---

## 서론

사내 서비스와 고객용 포털이 늘어나면 **SSO(Single Sign-On)** 연동이 필수다.
사용자는 한 번의 로그인으로 여러 애플리케이션을 오가고, 개발팀은 각 서비스마다 비밀번호 저장·MFA·계정 잠금 로직을 중복 구현할 필요가 없다.

Spring Security는 **OAuth2/OIDC**와 **SAML 2.0** 두 프로토콜을 공식 지원한다.
신규 웹·모바일 애플리케이션은 JSON·JWT 기반 OIDC를 기본으로 선택하고, 사내 레거시 IdP가 SAML만 지원할 때 SAML 2.0을 붙인다.

이 글은 Spring Boot(Kotlin) 기준으로 Keycloak 로컬 실습, Okta·Microsoft Entra ID 연동, SAML 2.0 구성, Single Logout, 프록시 환경 트러블슈팅과 `MockMvc` 테스트까지 실무 통합 패턴을 정리한다.
AWS 환경의 OIDC·SAML 자격 증명 페더레이션 원리는 [AWS Credential & Federation 심화 가이드](/blog/aws-credential-federation-deep-dive)에서 이어서 볼 수 있다.

- 1편 — [OAuth 2.0 · OIDC + PKCE 프로토콜 가이드](/blog/oauth2-oidc-pkce-guide)
- 2편 — [SAML 2.0 인증 가이드 (Microsoft Entra ID · Spring Security)](/blog/saml-authentication-guide)
- <strong>3편 — Spring Boot SSO 실무 통합 가이드 (Keycloak · Okta · Entra ID) (이 글)</strong>

---

## TL;DR

- <strong>신규 SSO 연동은 OAuth2/OIDC Authorization Code Flow를 기본값으로 쓴다</strong> — Spring Security에서 `issuer-uri` 한 줄만 지정하면 인증·토큰·JWKS 엔드포인트를 자동 탐색한다.
- <strong>IdP 역할(Role)은 `GrantedAuthoritiesMapper`로 `ROLE_` 권한에 매핑하고, 로컬 사용자 테이블은 `OidcUserService`에서 `sub` 클레임으로 연결한다</strong> — 이메일은 바뀔 수 있으므로 불변 식별자 `sub`를 기본 키로 삼는다.
- <strong>로그아웃은 RP-Initiated Logout(`OidcClientInitiatedLogoutSuccessHandler`)이나 OIDC Back-Channel Logout으로 IdP 세션까지 함께 끊는다</strong> — 앱 세션만 지우면 다음 요청 때 자동으로 재로그인한다.
- <strong>ALB·Nginx 뒤의 `redirect_uri_mismatch` 원인은 대부분 `forward-headers-strategy` 누락이다</strong> — `server.forward-headers-strategy: framework`를 켜야 `{baseUrl}`이 `https://`로 정확히 생성한다.
- <strong>다중 Pod 환경의 `oauth2Login()`은 `HttpSession`을 공유해야 한다</strong> — Spring Session + Redis/Valkey를 붙이지 않으면 OAuth2 `state` 검증이 실패한다.

---

## 1. SSO 기본 개념과 프로토콜 선택

SSO는 인증을 전담하는 <strong>IdP(Identity Provider)</strong>와 실제 업무 기능을 제공하는 <strong>SP(Service Provider, 우리 Spring Boot 앱)</strong>로 역할을 분리한다.

```mermaid
graph TD
    IdP["Identity Provider<br/>(Keycloak · Okta · Microsoft Entra ID)"]
    AppA["App A (SP)"]
    AppB["App B (SP)"]
    AppC["App C (SP)"]

    IdP --> AppA
    IdP --> AppB
    IdP --> AppC
```

| 비교 항목 | OAuth2 / OIDC | SAML 2.0 |
|----------|---------------|----------|
| **토큰 형식** | JWT (JSON) | XML Assertion |
| **전송 방식** | HTTPS REST + 브라우저 리다이렉트 | 브라우저 Redirect / HTTP POST |
| **모바일 · SPA 친화성** | 높음 (PKCE 지원) | 제한적 |
| **구현 복잡도** | 낮음 (`issuer-uri` 자동 구성) | 중간 (인증서·XML 메타데이터 관리) |
| **주 사용처** | 현대 웹·모바일·SaaS 기본값 | 엔터프라이즈 레거시 IdP 연동 |

<strong>OAuth2 vs OIDC</strong>: OAuth2는 "이 앱이 리소스에 접근할 권한이 있는가"를 다루는 인가(Authorization) 프레임워크다.
<strong>OIDC(OpenID Connect)</strong>는 그 위에 "이 사용자가 누구인가"를 증명하는 ID Token(JWT)을 얹은 인증(Authentication) 계층이다.
Spring Security `oauth2Login()`에서 `scope`에 `openid`를 넣으면 자동으로 OIDC로 동작한다.

---

## 2. OAuth2/OIDC 기반 SSO 구현

### 2.1 Authorization Code Flow 동작 순서

서버 사이드 웹 앱과 BFF(Backend for Frontend) 구조에서는 Access Token을 브라우저에 직접 노출하지 않는 **Authorization Code Flow**를 쓴다.

```mermaid
sequenceDiagram
    participant User as 브라우저
    participant SP as Spring Boot (SP)
    participant IdP as IdP (Keycloak / Okta)

    User->>SP: 1. /dashboard 요청
    SP-->>User: 2. 302 Redirect (IdP 로그인 URL + state/nonce)
    User->>IdP: 3. 로그인 및 MFA 인증
    IdP-->>User: 4. 302 Redirect (/login/oauth2/code/{id}?code=...)
    User->>SP: 5. 인가 코드 전달
    SP->>IdP: 6. 백채널에서 code + client_secret으로 토큰 교환
    IdP-->>SP: 7. Access Token + ID Token (JWT) 반환
    SP-->>User: 8. 세션 생성 후 /dashboard로 이동
```

### 2.2 의존성과 기본 `application.yml`

`build.gradle.kts`에 OAuth2 Client와 Security 스타터를 추가한다.

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-oauth2-client")
    implementation("org.springframework.boot:spring-boot-starter-security")
}
```

`application.yml`에서는 `issuer-uri`만 지정하면 Spring Security가 `/.well-known/openid-configuration`에서 `authorization-uri`, `token-uri`, `jwk-set-uri`를 자동으로 불러온다.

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

### 2.3 SecurityFilterChain과 사용자 정보 조회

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

컨트롤러에서는 `@AuthenticationPrincipal oidcUser: OidcUser`로 ID Token 클레임과 Spring Security 권한을 바로 꺼낸다.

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

## 3. Keycloak 로컬 실습과 역할·사용자 매핑

### 3.1 Docker로 Keycloak 26 실행

로컬 테스트용 `compose.yaml`을 작성해 Keycloak을 띄운다.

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

- 기동 후 `http://localhost:8180` 관리 콘솔에서 `my-realm` Realm과 `my-app` Client(Client authentication 활성화, Valid redirect URIs `http://localhost:8080/login/oauth2/code/keycloak`)를 생성한다.
- 발급한 Client Secret을 환경 변수 `KEYCLOAK_CLIENT_SECRET`에 넣고 `issuer-uri`를 `http://localhost:8180/realms/my-realm`으로 맞춘다.

### 3.2 Keycloak 역할(Role) 매핑과 로컬 사용자 동기화

Keycloak의 Realm 역할은 ID Token의 `realm_access.roles` 클레임에 들어 있다.
`GrantedAuthoritiesMapper` 빈을 등록하면 `@PreAuthorize("hasRole('ADMIN')")`을 그대로 쓴다.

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

기존 사내 사용자 테이블과 연동해야 하면 `OidcUserService`를 확장해 IdP의 불변 식별자 **`sub` 클레임**으로 사용자를 조회·생성한다.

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

- 이메일은 부서 이동이나 개명으로 바뀔 수 있으므로 반드시 `sub`(또는 `issuer + sub` 복합 키)를 외부 계정 매핑 키로 삼는다.

---

## 4. Okta · Microsoft Entra ID 및 다중 IdP 연동

OIDC 표준을 따르는 상용 SaaS IdP는 `issuer-uri`만 바꾸면 동일한 Spring Security 코드로 연동한다.

| IdP | `issuer-uri` 형식 |
|-----|-------------------|
| **Keycloak** | `https://<host>/realms/<realm-name>` |
| **Okta** | `https://<okta-domain>/oauth2/default` |
| **Microsoft Entra ID** (구 Azure AD) | `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| **Google** | `https://accounts.google.com` (Spring Security 기본 provider 내장) |

여러 IdP를 동시에 지원할 때는 `registration` 아래에 항목을 나란히 추가하고, 로그인 화면에서 `/oauth2/authorization/{registrationId}` 링크를 노출한다.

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

## 5. SAML 2.0 기반 SSO (엔터프라이즈 레거시 연동)

거래처나 사내 레거시 IdP가 SAML 2.0만 지원할 때는 `spring-security-saml2-service-provider` 모듈을 붙인다.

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

- 운영 환경의 SAML 서명 개인키는 저장소에 넣지 말고 AWS Secrets Manager나 Kubernetes Secret 마운트 경로(`file:/run/secrets/saml.key`)로 주입한다.
- SAML Assertion 검증, Microsoft Entra ID 상세 설정, Single Logout(SLO) 디버깅까지 깊게 보려면 이어지는 [SAML 2.0 인증 완벽 가이드](/blog/saml-authentication-guide)를 참고한다.

---

## 6. Single Logout, 세션 공유, 토큰 갱신

### 6.1 Single Logout (SLO)

애플리케이션 로컬 세션만 지우면 IdP 세션이 살아 있어 다음 요청 시 비밀번호 입력 없이 다시 로그인한다.
`OidcClientInitiatedLogoutSuccessHandler`를 등록해 IdP의 `end_session_endpoint`까지 함께 호출한다.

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

- IdP 관리 콘솔에서 사용자가 강제 로그아웃당했을 때 즉시 모든 SP 세션을 끊어야 하면 Spring Security의 **OIDC Back-Channel Logout**(`.oidcLogout { it.backChannel { } }`)을 함께 활성화한다.

### 6.2 다중 인스턴스 세션과 토큰 갱신

`oauth2Login()`은 인가 요청 검증용 `state`·`nonce`와 로그인 세션을 기본 `HttpSession`에 저장한다.
ALB나 Kubernetes 뒤에 서버를 2대 이상 띄우면 요청이 다른 노드로 넘어가 `authorization_request_not_found` 오류가 터지므로 <strong>Spring Session Data Redis(Valkey)</strong>로 세션을 외부 공유한다.
Redis/Valkey 운영 기준은 [스프링부트 실무 가이드 2편](/blog/springboot-practical-guide-2)을 참고한다.

외부 리소스 API를 호출할 때 Access Token을 자동 갱신하려면 `OAuth2AuthorizedClientManager`에 `refreshToken()`을 등록한다.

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

## 7. 실무 트러블슈팅과 테스트

### 7.1 운영 장애 단골 3가지

**`redirect_uri_mismatch` (ALB / Nginx 뒤에서 `http://`로 전달)**

리버스 프록시가 TLS를 종료하면 Spring Boot는 자신이 `http://`로 요청을 받았다고 착각해 `{baseUrl}`을 `http://`로 조립한다.
`application.yml`에 아래 한 줄을 추가하면 `X-Forwarded-Proto` 헤더를 읽어 `https://` Redirect URI를 정확히 만든다.

```yaml
server:
  forward-headers-strategy: framework
```

**`authorization_request_not_found`**

다중 인스턴스에서 세션 공유 없이 로그인 리다이렉트가 다른 서버로 떨어졌거나, 쿠키 `SameSite=Strict` 설정 때문에 IdP 콜백 시 세션 쿠키가 빠진 경우다.
Spring Session(Redis/Valkey)을 붙이고 세션 쿠키 `SameSite`를 `Lax`로 유지한다.

**`invalid_token` (JWT 만료·시계 오차)**

서버 시스템 시계가 IdP보다 어긋나면 ID Token의 `nbf`/`exp` 검증이 실패한다.
호스트 NTP(`chrony`) 동기화를 우선 확인하고, 부득이하게 오차를 허용해야 하면 `JwtTimestampValidator`에 허용 오차(기본 60초)를 명시적으로 설정한다.

### 7.2 `MockMvc` OIDC 테스트

`spring-security-test`가 기본 제공하는 `SecurityMockMvcRequestPostProcessors.oidcLogin()`을 쓰면 외부 IdP 없이도 OIDC 클레임과 역할을 정확히 검증한다.

```kotlin
@WebMvcTest(UserController::class)
class UserControllerTest {

    @Autowired
    private lateinit var mockMvc: MockMvc

    @Test
    fun `OIDC 로그인 사용자는 내 정보를 조회한다`() {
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
    fun `미인증 요청은 로그인으로 리다이렉트한다`() {
        mockMvc.get("/api/me")
            .andExpect { status { is3xxRedirection() } }
    }
}
```

- 테스트 의존성은 `testImplementation("org.springframework.security:spring-security-test")` 하나면 충분하다.
- 로컬 개발 시 IdP 없이 빠르게 화면을 확인해야 하면 `local` 프로필 전용 `SecurityFilterChain`이나 WireMock IdP 모킹을 분리한다.

---

## 정리

Spring Boot SSO 연동은 설정 자체보다 **프록시·세션·로그아웃·식별자 매핑** 네 가지 운영 경계를 챙기는 일이 핵심이다.

- **프로토콜·연동 (1~5절)**: 신규 연동은 OAuth2/OIDC(`issuer-uri`)를 기본으로 쓰고, 레거시 엔터프라이즈 IdP에만 SAML 2.0을 적용한다.
- **권한·사용자 매핑 (3절)**: IdP 역할은 `GrantedAuthoritiesMapper`로 `ROLE_` 권한에 연결하고, 로컬 DB 매핑 키는 이메일이 아닌 불변 `sub` 클레임을 쓴다.
- **세션·로그아웃·트러블슈팅 (6~7절)**: 다중 인스턴스에서는 Redis/Valkey 세션 공유와 `forward-headers-strategy: framework`를 켜고, Single Logout으로 IdP 세션까지 정리하며 `oidcLogin()`으로 검증한다.

---

## 부록

### Access Token vs ID Token 비교

| 구분 | Access Token | ID Token |
|------|-------------|----------|
| **목적** | 리소스 서버 API 접근 인가 | 클라이언트에서 사용자 신원 확인 |
| **수신 대상** | Resource Server (외부·내부 API) | Client Application (우리 SP) |
| **주요 내용** | `scope`, 만료 시각, 권한 | `sub`, `email`, `name`, `iss`, `aud` |

### 관련 글과 공식 참고 자료

- [SAML 2.0 인증 완벽 가이드: 개념부터 Microsoft Entra ID 연동까지](/blog/saml-authentication-guide) — SAML 2.0 프로토콜 상세와 Entra ID 실무 연동
- [AWS Credential & Federation 심화 가이드](/blog/aws-credential-federation-deep-dive) — OIDC·SAML 페더레이션과 임시 자격 증명 아키텍처
- [스프링부트 실무 가이드 2편: 캐싱 전략과 Redis · Valkey 활용](/blog/springboot-practical-guide-2) — 다중 인스턴스 세션 저장소로 쓰는 Redis/Valkey 운영 기준
- [스프링부트 실무 가이드 8편: 실무 검증 전략](/blog/springboot-practical-guide-8) — Testcontainers와 WireMock 기반 통합 테스트 패턴
- [Spring Security OAuth2 Login 공식 문서](https://docs.spring.io/spring-security/reference/servlet/oauth2/login/index.html)
- [Spring Security SAML 2.0 공식 문서](https://docs.spring.io/spring-security/reference/servlet/saml2/index.html)
- [Keycloak 공식 문서](https://www.keycloak.org/documentation)
