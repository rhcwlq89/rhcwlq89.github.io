---
title: "인증 · SSO 실전 가이드 2편: SAML 2.0 인증 (Microsoft Entra ID · Spring Security)"
description: "SAML 2.0 프로토콜 구조와 Spring Security 용어(RP·AP) 매핑부터 Microsoft Entra ID 설정, Spring Boot(Kotlin) SAML2 구현, Single Logout, 프록시·인증서 트러블슈팅까지 실무 기준으로 정리합니다."
pubDate: 2026-03-12T10:00:00+09:00
updatedDate: 2026-12-17T04:50:00+09:00
tags:
  [
    "SAML",
    "Spring Boot",
    "Spring Security",
    "Microsoft Entra ID",
    "SSO",
    "Authentication",
  ]
heroImage: "../../assets/SamlAuthenticationGuide.png"
---

## 서론

신규 웹·모바일 앱은 JSON·JWT 기반 OAuth 2.0 / OIDC를 기본으로 선택한다.
하지만 대기업 사내 시스템, Microsoft 365, Salesforce, Okta 엔터프라이즈 테넌트와 연동할 때는 여전히 **SAML 2.0**을 요구하는 현장이 많다.

앞선 [1편 — OAuth 2.0 · OIDC + PKCE 프로토콜 가이드](/blog/oauth2-oidc-pkce-guide)에서 현대 표준을 다뤘고, 이번 2편은 SAML 2.0 프로토콜 동작 원리, Microsoft Entra ID 설정, Spring Boot(Kotlin) 연동 구현, Single Logout(SLO), 운영 트러블슈팅을 압축해 정리한다.

- 1편 — [OAuth 2.0 · OIDC + PKCE 프로토콜 가이드](/blog/oauth2-oidc-pkce-guide)
- <strong>2편 — SAML 2.0 인증 가이드 (Microsoft Entra ID · Spring Security) (이 글)</strong>
- 3편 — [Spring Boot SSO 실무 통합 가이드 (Keycloak · Okta · Entra ID)](/blog/spring-sso-integration-guide)

---

## TL;DR

- <strong>Spring Security SAML2는 IdP를 `AP(Asserting Party)`, SP(우리 앱)를 `RP(Relying Party)`로 부른다</strong> — `application.yml`의 `relyingparty`·`assertingparty` 키 구조를 이해하면 설정 절반이 끝난다.
- <strong>IdP 설정은 인증서 파일을 수동 복사하기보다 `assertingparty.metadata-uri`를 쓴다</strong> — Entra ID 서명 인증서 로테이션 시 재시작만으로 새 공개키를 자동 반영한다.
- <strong>ALB·Nginx 뒤에서 발생하는 `Invalid destination` 오류는 `server.forward-headers-strategy: framework`로 해결한다</strong> — 프록시 뒤에서 `{baseUrl}`이 `http://`로 생성해 ACS URL 검증이 깨지는 전형적인 함정이다.
- <strong>Single Logout(SLO)을 쓰려면 SP 서명 키(`signing.credentials`)가 필수다</strong> — `sp-certificate.crt` 공개키는 커밋해도 되지만 `sp-private.key` 비밀키는 반드시 Secret Manager나 환경 변수로 주입한다.
- <strong>신규 앱은 SP-Initiated SSO만 허용하고, Entra ID에서 Enterprise Application에 사용자·그룹을 반드시 할당한다</strong> — 할당 누락은 가장 흔한 `AADSTS50105` 오류 원인이다.

---

## 1. SAML 2.0 핵심 개념과 Spring Security 용어 매핑

<strong>SAML(Security Assertion Markup Language) 2.0</strong>은 인증(Authentication)과 사용자 속성 정보를 XML 서명 문서로 교환하는 엔터프라이즈 SSO 표준이다.

```mermaid
flowchart LR
    subgraph IdP["Identity Provider (AP)<br/>Microsoft Entra ID · Okta"]
        DIR["디렉터리<br/>(사용자 · 그룹)"]
        SIGN["X.509 서명<br/>(SAML Assertion)"]
        DIR --> SIGN
    end

    IdP -->|서명된 XML POST| SPA["Spring Boot 앱 A<br/>(SP / RP)"]
    IdP -->|서명된 XML POST| SPB["사내 포털 B<br/>(SP / RP)"]
```

### 1.1 핵심 용어와 Spring Security 매핑

Spring Security 공식 문서와 YAML 프로퍼티는 SAML 표준 용어 대신 자체 용어(`RP`·`AP`)를 사용한다.

| SAML 표준 용어 | Spring Security 용어 | 역할 |
|--------------|---------------------|------|
| **IdP (Identity Provider)** | **AP (Asserting Party)** | 로그인 검증과 서명된 Assertion 발급 (Microsoft Entra ID) |
| **SP (Service Provider)** | **RP (Relying Party)** | Assertion을 검증하고 서비스를 제공하는 우리 Spring Boot 앱 |
| **ACS URL** | `acs.location` | SP가 IdP의 `SAMLResponse`(POST)를 수신하는 엔드포인트 |
| **Entity ID** | `entity-id` | IdP와 SP를 전역에서 고유하게 식별하는 URI |
| **NameID** | `principal.name` | 사용자를 식별하는 고유 키(이메일, UPN, 불변 Object ID) |
| **RelayState** | 인증 후 복귀 경로 | 로그인 전 사용자가 요청한 원래 URL 유지 |

### 1.2 SAML Assertion 핵심 구조

IdP가 서명해 보내는 XML Assertion은 <strong>인증 시점(`AuthnStatement`)</strong>과 <strong>사용자 속성(`AttributeStatement`)</strong>을 담는다.

```xml
<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
                ID="_abc123" Version="2.0"
                IssueInstant="2026-03-12T01:00:00Z">
  <saml:AuthnStatement AuthnInstant="2026-03-12T01:00:00Z"
                       SessionIndex="_session_abc123">
    <saml:AuthnContext>
      <saml:AuthnContextClassRef>
        urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport
      </saml:AuthnContextClassRef>
    </saml:AuthnContext>
  </saml:AuthnStatement>
  <saml:AttributeStatement>
    <saml:Attribute Name="http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress">
      <saml:AttributeValue>user@company.com</saml:AttributeValue>
    </saml:Attribute>
    <saml:Attribute Name="http://schemas.microsoft.com/ws/2008/06/identity/claims/groups">
      <saml:AttributeValue>admin-group-id</saml:AttributeValue>
    </saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>
```

---

## 2. 인증 흐름과 Binding

### 2.1 SP-Initiated SSO (프로덕션 표준)

사용자가 우리 앱에 먼저 접속하면 SP가 `AuthnRequest`를 만들어 IdP로 리다이렉트하고, IdP가 인증 후 서명된 `SAMLResponse`를 브라우저 자동 `POST` 폼으로 SP의 ACS URL에 돌려준다.

```mermaid
sequenceDiagram
    participant User as 브라우저
    participant SP as Spring Boot (RP)
    participant IdP as Entra ID (AP)

    User->>SP: 1. 보호 리소스 요청
    SP-->>User: 2. 302 Redirect + AuthnRequest
    User->>IdP: 3. 로그인 · MFA 수행
    IdP-->>User: 4. HTML Form + 서명된 SAMLResponse
    User->>SP: 5. POST /login/saml2/sso/azure (ACS)
    Note over SP: 6. X.509 서명 · 유효시간 ·<br/>InResponseTo 검증
    SP-->>User: 7. 세션 쿠키 발급 및 리다이렉트
```

### 2.2 IdP-Initiated · Passive SSO와 Binding

| 구분 | 동작 특징 | 실무 판단 |
|-----|----------|----------|
| **SP-Initiated SSO** | SP가 요청 ID를 생성하고 응답의 `InResponseTo`를 대조 | **기본 권장** (CSRF·Replay 공격 방어) |
| **IdP-Initiated SSO** | Entra ID MyApps 포털 아이콘을 클릭해 곧바로 `SAMLResponse` 전송 | `InResponseTo` 검증이 빠지므로 꼭 필요할 때만 제한 허용 |
| **Passive SSO (`IsPassive`)** | IdP 세션이 이미 있으면 무음 로그인, 없으면 로그인 창 없이 즉시 반환 | 공개 페이지에서 로그인 여부만 조용히 확인할 때 사용 |

- **HTTP-Redirect Binding**: `AuthnRequest`처럼 크기가 작은 요청을 Deflate + Base64 인코딩해 쿼리 파라미터로 넘긴다.
- **HTTP-POST Binding**: X.509 서명이 붙어 용량이 큰 `SAMLResponse`를 숨겨진 HTML `<form>`으로 자동 `POST` 전송한다.

---

## 3. Microsoft Entra ID SAML 설정

Microsoft Entra 관리 센터에서 **Enterprise Applications > New Application > Create your own application**으로 비갤러리 앱을 만든 뒤 **Single sign-on > SAML**을 연다.

### 3.1 Basic SAML Configuration

| Entra ID 항목 | 예시 값 | Spring Security 대응 |
|--------------|---------|---------------------|
| **Identifier (Entity ID)** | `https://myapp.example.com/saml2/service-provider-metadata/azure` | `relyingparty.registration.azure.entity-id` |
| **Reply URL (ACS URL)** | `https://myapp.example.com/login/saml2/sso/azure` | `acs.location` |
| **Sign on URL** | `https://myapp.example.com/` | SP-Initiated 진입점 |
| **Logout URL** | `https://myapp.example.com/logout/saml2/slo` | `singlelogout.response-url` |

### 3.2 Attributes & Claims · 사용자 할당

- **Attributes & Claims**: 기본 이메일(`emailaddress`), 이름(`givenname`, `surname`) 외에 권한 매핑이 필요하면 **Add a group claim**으로 보안 그룹 Object ID를 포함한다.
- **SAML Certificates**: **App Federation Metadata Url**을 복사해 4.2절의 `metadata-uri`에 넣는다.
- **Users and groups**: 접근할 사용자나 보안 그룹을 반드시 할당한다. 할당을 빠뜨리면 로그인 단계에서 `AADSTS50105` 오류가 발생한다.

---

## 4. Spring Boot + Spring Security SAML2 구현

### 4.1 의존성과 OpenSAML 버전 주의

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-web")
    implementation("org.springframework.boot:spring-boot-starter-security")
    implementation("org.springframework.security:spring-security-saml2-service-provider")
}
```

- Spring Security 6.x(Spring Boot 3.x)는 OpenSAML 4(`OpenSaml4AuthenticationProvider`)를 기본으로 사용한다.
- Spring Security 6.4 이상과 Spring Security 7(Spring Boot 4)에서는 OpenSAML 5(`OpenSaml5AuthenticationProvider`)로 전환하므로 사용 버전에 맞춰 클래스명을 선택한다.

### 4.2 `application.yml` 설정

```yaml
server:
  forward-headers-strategy: framework

spring:
  security:
    saml2:
      relyingparty:
        registration:
          azure:
            entity-id: "{baseUrl}/saml2/service-provider-metadata/{registrationId}"
            acs:
              location: "{baseUrl}/login/saml2/sso/{registrationId}"
            signing:
              credentials:
                - private-key-location: ${SAML_SP_PRIVATE_KEY_LOCATION}
                  certificate-location: classpath:credentials/sp-certificate.crt
            singlelogout:
              url: https://login.microsoftonline.com/<tenant-id>/saml2
              binding: POST
              response-url: "{baseUrl}/logout/saml2/slo"
            assertingparty:
              metadata-uri: https://login.microsoftonline.com/<tenant-id>/federationmetadata/2007-06/federationmetadata.xml?appid=<app-id>
```

| 파일 · 값 | Git 커밋 가능 여부 | 이유 |
|----------|-------------------|------|
| `metadata-uri`, `<tenant-id>`, `<app-id>` | 가능 | IdP 공개 메타데이터 식별 정보 |
| `sp-certificate.crt`, `azure-idp.cer` | 가능 | 서명 검증용 X.509 공개키 |
| **`sp-private.key`** | **절대 불가** | 유출 시 공격자가 `AuthnRequest`·`LogoutRequest` 위조 가능 |

### 4.3 SecurityFilterChain과 그룹 권한 매핑 · JIT 프로비저닝

Entra ID가 보낸 `groups` 클레임을 Spring Security의 `ROLE_` 권한으로 변환하고, 최초 로그인 사용자는 로컬 DB에 자동 생성(JIT Provisioning)한다.

```kotlin
@Configuration
@EnableWebSecurity
class SamlSecurityConfig(
    private val userProvisioningService: SamlUserProvisioningService,
) {

    @Bean
    fun securityFilterChain(http: HttpSecurity): SecurityFilterChain {
        val provider = OpenSaml4AuthenticationProvider().apply {
            setResponseAuthenticationConverter(groupsAndJitConverter())
        }

        http
            .authorizeHttpRequests { auth ->
                auth
                    .requestMatchers("/", "/actuator/health", "/error").permitAll()
                    .requestMatchers("/admin/**").hasRole("ADMIN")
                    .anyRequest().authenticated()
            }
            .saml2Login { saml2 ->
                saml2.authenticationManager(ProviderManager(provider))
                saml2.defaultSuccessUrl("/dashboard", true)
            }
            .saml2Logout { logout ->
                logout.logoutSuccessUrl("/?logout=true")
            }
            .saml2Metadata { }

        return http.build()
    }

    private fun groupsAndJitConverter(): Converter<OpenSaml4AuthenticationProvider.ResponseToken, Saml2Authentication> {
        val defaultConverter = OpenSaml4AuthenticationProvider.createDefaultResponseAuthenticationConverter()
        return Converter { responseToken ->
            val authentication = defaultConverter.convert(responseToken)!!
            val principal = authentication.principal as Saml2AuthenticatedPrincipal
            val email = principal.getFirstAttribute<String>(
                "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"
            ) ?: principal.name
            val groups = principal.getAttribute<String>(
                "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups"
            ).orEmpty()

            userProvisioningService.upsertByExternalId(principal.name, email)

            val authorities = buildSet {
                add(SimpleGrantedAuthority("ROLE_USER"))
                if ("<entra-admin-group-id>" in groups) {
                    add(SimpleGrantedAuthority("ROLE_ADMIN"))
                }
            }
            Saml2Authentication(principal, authentication.saml2Response, authorities)
        }
    }
}
```

- **세션 vs JWT 선택**: 서버 렌더링 웹 앱이나 BFF 구조는 기본 `HttpSession`(멀티 Pod 환경은 Spring Session + Redis)이 가장 단순하고 SLO와도 매끄럽게 맞물린다. SPA 분리 구조에서만 `AuthenticationSuccessHandler`로 단기 JWT를 발급하고 HttpOnly 쿠키로 전달한다.

---

## 5. Single Logout (SLO)과 실무 트러블슈팅

### 5.1 Single Logout 동작과 주의점

사용자가 `/logout`을 호출하면 SP가 서명된 `LogoutRequest`를 Entra ID로 보내고, Entra ID는 동일 브라우저 세션에 묶인 다른 SP에도 로그아웃을 전파한 뒤 `LogoutResponse`를 돌려준다.

- `LogoutRequest`는 XML 서명이 필수이므로 4.2절의 `signing.credentials`가 빠지면 SLO가 즉시 실패한다.
- SP가 먼저 로컬 세션을 정리해야 하므로 `saml2Logout` 필터가 IdP 호출과 로컬 세션 무효화를 함께 처리하도록 둔다.

### 5.2 자주 만나는 오류와 해결

| 증상 · 에러 코드 | 주요 원인 | 해결 방법 |
|-----------------|----------|----------|
| **`AADSTS50105`** | 사용자가 Entra ID Enterprise Application에 미할당 | Entra ID **Users and groups**에 대상 사용자·그룹 추가 |
| **`AADSTS700016`** | `entity-id`와 Entra ID **Identifier** 불일치 | `/saml2/service-provider-metadata/azure` 경로까지 정확히 일치 |
| **`Invalid destination`** | ALB·Nginx 뒤에서 `{baseUrl}`이 `http://`로 생성 | `server.forward-headers-strategy: framework` 활성화 |
| **`Signature validation failed`** | Entra ID 서명 인증서 만료 또는 오등록 | `metadata-uri` 사용 시 앱 재시작으로 최신 공개키 로드 |
| **Clock skew 오류** | IdP와 SP 서버 시각 차이(기본 60초 초과) | 코드로 허용 폭을 늘리지 말고 서버 NTP 동기화 점검 |

- **디버깅 팁**: 브라우저 DevTools Network 탭에서 **Preserve log**를 켜고 ACS URL로 날아가는 `POST` 요청의 Form Data `SAMLResponse` 값을 복사해 Base64 디코딩하면 실제 클레임 이름과 `Destination` URL을 즉시 확인한다.

### 5.3 프로덕션 보안 체크리스트와 로컬 테스트

- **HTTPS 강제**: ACS URL과 메타데이터 엔드포인트는 반드시 TLS 종단 뒤에서 노출한다.
- **인증서 만료 모니터링**: Entra ID 기본 SAML 서명 인증서는 3년 주기로 만료한다. 만료 30일 전 알림을 걸고, `metadata-uri`를 연동해 두면 새 인증서 활성화 후 롤링 재시작만으로 무중단 교체한다.
- **로컬 테스트**: Entra ID 테넌트 없이 로컬에서 흐름을 검증할 때는 Docker로 띄운 Keycloak(앞선 [Spring Boot SSO 연동 가이드](/blog/spring-sso-integration-guide) 참고)에 SAML 2.0 클라이언트를 하나 만들어 `metadata-uri`를 연결하면 동일한 코드로 전체 로그인·SLO를 검증할 수 있다.
