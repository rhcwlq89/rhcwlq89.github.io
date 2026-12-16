---
title: "Authentication & SSO Practical Guide Part 2: SAML 2.0 (Microsoft Entra ID & Spring Security)"
description: "A practical guide to SAML 2.0 protocol mechanics, Spring Security RP/AP terminology, Microsoft Entra ID setup, Spring Boot (Kotlin) integration, Single Logout, and production troubleshooting."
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
heroImage: "../../../assets/SamlAuthenticationGuide.png"
---

## Introduction

New web and mobile applications default to JSON/JWT-based OAuth 2.0 and OIDC.
Still, enterprise integrations with Microsoft 365, Salesforce, and corporate Okta or Entra ID tenants frequently require **SAML 2.0**.

After covering modern OAuth 2.0 and PKCE in [Part 1](/en/blog/oauth2-oidc-pkce-guide), this guide focuses on SAML 2.0 protocol concepts, Microsoft Entra ID configuration, Spring Boot (Kotlin) integration, Single Logout (SLO), and production troubleshooting.

- Part 1 — [OAuth 2.0, OIDC & PKCE Protocol Guide](/en/blog/oauth2-oidc-pkce-guide)
- **Part 2 — SAML 2.0 Authentication Guide (Microsoft Entra ID & Spring Security) (This post)**
- Part 3 — [Spring Boot SSO Integration Guide (Keycloak, Okta & Entra ID)](/en/blog/spring-sso-integration-guide)

---

## TL;DR

- **Spring Security maps SAML's IdP to `AP (Asserting Party)` and SP to `RP (Relying Party)`** — once you map `relyingparty` and `assertingparty` in `application.yml`, the configuration becomes straightforward.
- **Point `assertingparty.metadata-uri` to Entra ID's Federation Metadata URL instead of pinning static `.cer` files** — certificate rotation becomes a simple rolling restart.
- **Fix `Invalid destination` behind an ALB or Nginx proxy with `server.forward-headers-strategy: framework`** — otherwise `{baseUrl}` resolves as `http://` and breaks ACS URL validation.
- **Single Logout (SLO) requires SP signing credentials (`signing.credentials`)** — committing the public `.crt` is safe, while `sp-private.key` must come from a secret manager or environment variable.
- **Prefer SP-Initiated SSO and assign users or groups in Entra ID Enterprise Applications** — missing assignments trigger the most common `AADSTS50105` login error.

---

## 1. SAML 2.0 Fundamentals and Spring Security Terminology

**SAML (Security Assertion Markup Language) 2.0** exchanges authentication state and user attributes between an identity provider and service providers using XML-signed assertions.

```mermaid
flowchart LR
    subgraph IdP["Identity Provider (AP)<br/>Microsoft Entra ID · Okta"]
        DIR["Directory<br/>(Users · Groups)"]
        SIGN["X.509 Signature<br/>(SAML Assertion)"]
        DIR --> SIGN
    end

    IdP -->|Signed XML POST| SPA["Spring Boot App A<br/>(SP / RP)"]
    IdP -->|Signed XML POST| SPB["Internal Portal B<br/>(SP / RP)"]
```

### 1.1 Standard SAML vs Spring Security Terms

| SAML Standard Term | Spring Security Term | Role |
|-------------------|----------------------|------|
| **IdP (Identity Provider)** | **AP (Asserting Party)** | Authenticates users and signs Assertions (Microsoft Entra ID) |
| **SP (Service Provider)** | **RP (Relying Party)** | Verifies Assertions and serves the application (our Spring Boot app) |
| **ACS URL** | `acs.location` | Endpoint receiving the `SAMLResponse` HTTP POST |
| **Entity ID** | `entity-id` | Globally unique URI identifying the IdP or SP |
| **NameID** | `principal.name` | Stable user identifier (email, UPN, or immutable Object ID) |
| **RelayState** | Post-login redirect target | Preserves the original URL requested before login |

### 1.2 SAML Assertion Structure

Each signed XML Assertion carries an authentication timestamp (`AuthnStatement`) and user claims (`AttributeStatement`).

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

## 2. Authentication Flows and Bindings

### 2.1 SP-Initiated SSO (Recommended Default)

The browser hits our Spring Boot app first; the SP generates an `AuthnRequest`, redirects to Entra ID, and receives a signed `SAMLResponse` via an auto-submitted HTML POST form to the ACS URL.

```mermaid
sequenceDiagram
    participant User as Browser
    participant SP as Spring Boot (RP)
    participant IdP as Entra ID (AP)

    User->>SP: 1. Request protected URL
    SP-->>User: 2. 302 Redirect + AuthnRequest
    User->>IdP: 3. Authenticate + MFA
    IdP-->>User: 4. HTML Form + Signed SAMLResponse
    User->>SP: 5. POST /login/saml2/sso/azure (ACS)
    Note over SP: 6. Verify X.509 signature,<br/>expiry & InResponseTo
    SP-->>User: 7. Issue session cookie & redirect
```

### 2.2 IdP-Initiated, Passive SSO, and Bindings

| Flow | Behavior | Practical Guidance |
|------|----------|--------------------|
| **SP-Initiated SSO** | SP creates a request ID and verifies `InResponseTo` | **Default choice** (protects against CSRF and unsolicited replay) |
| **IdP-Initiated SSO** | User clicks an icon in Entra MyApps to send an unsolicited `SAMLResponse` | Skips `InResponseTo` matching; enable only if portal-launch is mandatory |
| **Passive SSO (`IsPassive`)** | Silently signs in if an IdP session exists, otherwise returns without UI | Useful on public pages checking existing corporate sessions |

- **HTTP-Redirect Binding**: Compresses (Deflate + Base64) small `AuthnRequest` payloads into query parameters.
- **HTTP-POST Binding**: Submits larger XML-signed `SAMLResponse` documents inside a hidden HTML form.

---

## 3. Configure Microsoft Entra ID

In the Microsoft Entra admin center, navigate to **Enterprise Applications > New Application > Create your own application** (non-gallery), then open **Single sign-on > SAML**.

### 3.1 Basic SAML Configuration

| Entra ID Field | Example Value | Spring Security Mapping |
|---------------|---------------|-------------------------|
| **Identifier (Entity ID)** | `https://myapp.example.com/saml2/service-provider-metadata/azure` | `relyingparty.registration.azure.entity-id` |
| **Reply URL (ACS URL)** | `https://myapp.example.com/login/saml2/sso/azure` | `acs.location` |
| **Sign on URL** | `https://myapp.example.com/` | SP-Initiated entry point |
| **Logout URL** | `https://myapp.example.com/logout/saml2/slo` | `singlelogout.response-url` |

### 3.2 Attributes, Metadata, and User Assignment

- **Attributes & Claims**: Keep standard email and name claims, and add a **Group claim** if your Spring Boot app maps Entra security group Object IDs to roles.
- **SAML Certificates**: Copy the **App Federation Metadata Url** into `metadata-uri` (§4.2).
- **Users and groups**: Assign allowed users or groups explicitly; skipping this step causes `AADSTS50105` on sign-in.

---

## 4. Spring Boot + Spring Security SAML2 Implementation

### 4.1 Dependencies and OpenSAML Version Note

```kotlin
dependencies {
    implementation("org.springframework.boot:spring-boot-starter-web")
    implementation("org.springframework.boot:spring-boot-starter-security")
    implementation("org.springframework.security:spring-security-saml2-service-provider")
}
```

- Spring Security 6.x (Spring Boot 3.x) uses OpenSAML 4 (`OpenSaml4AuthenticationProvider`), while Spring Security 6.4+ and Spring Security 7 (Spring Boot 4) transition to OpenSAML 5 (`OpenSaml5AuthenticationProvider`). Match the provider class to your Spring Security version when customizing converters.

### 4.2 `application.yml`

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

| Artifact | Safe to Commit? | Reason |
|----------|-----------------|--------|
| `metadata-uri`, `<tenant-id>`, `<app-id>` | Yes | Public IdP discovery metadata |
| `sp-certificate.crt`, `azure-idp.cer` | Yes | Public X.509 certificates for signature verification |
| **`sp-private.key`** | **Never** | Leakage lets attackers forge `AuthnRequest` and `LogoutRequest` messages |

### 4.3 SecurityFilterChain, Role Mapping, and JIT Provisioning

Convert Entra ID group claims into `ROLE_` authorities and upsert first-time users into your local database (JIT Provisioning).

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

- **Session vs JWT**: Server-rendered apps and BFF architectures work cleanly with `HttpSession` (backed by Spring Session + Redis across multiple pods) and integrate naturally with SLO. Only issue a short-lived JWT inside an HttpOnly cookie when a decoupled SPA requires stateless API calls.

---

## 5. Single Logout (SLO) and Production Troubleshooting

### 5.1 Single Logout Requirements

When a user triggers `/logout`, the SP sends a signed `LogoutRequest` to Entra ID, which propagates logout to sibling SPs in the same browser session and returns a `LogoutResponse`.

- XML signing is mandatory on `LogoutRequest`; omitting `signing.credentials` (§4.2) causes immediate SLO failures.
- Let `saml2Logout` coordinate local session invalidation and IdP sign-out together.

### 5.2 Common Errors and Fixes

| Error / Symptom | Root Cause | Resolution |
|----------------|------------|------------|
| **`AADSTS50105`** | User is not assigned to the Entra ID Enterprise Application | Add the user or security group under **Users and groups** |
| **`AADSTS700016`** | Mismatch between `entity-id` and Entra ID **Identifier** | Match `/saml2/service-provider-metadata/azure` verbatim |
| **`Invalid destination`** | `{baseUrl}` resolves to `http://` behind ALB or Nginx | Enable `server.forward-headers-strategy: framework` |
| **`Signature validation failed`** | Expired or stale IdP certificate | Rely on `metadata-uri` and rolling-restart after IdP cert rotation |
| **Clock skew error** | Server clock drift exceeds default 60-second tolerance | Fix NTP synchronization rather than widening skew limits in code |

- **Quick Debugging**: In browser DevTools Network tab, enable **Preserve log**, capture the `POST` to `/login/saml2/sso/azure`, and Base64-decode the `SAMLResponse` form field to inspect exact claim URIs and `Destination`.

### 5.3 Production Security Checklist and Local Testing

- **Enforce HTTPS**: Always terminate TLS in front of the ACS URL and SP metadata endpoint.
- **Certificate Rotation**: Entra ID signing certificates expire every 3 years by default. Alert 30 days ahead; with `metadata-uri`, activating the new certificate and performing a rolling restart rotates trust with zero downtime.
- **Local Development**: Run Keycloak locally in Docker (see [Spring Boot SSO Integration Guide](/en/blog/spring-sso-integration-guide)), create a SAML 2.0 client, and point `metadata-uri` to Keycloak to test full login and SLO without touching a corporate Entra tenant.
