---
title: "Google Antigravity(Neon) 실전 가이드 (1) — Gemini 4 모델, Orchestrator, 멀티에이전트"
description: "Google Antigravity의 실행 환경(App·agy CLI·IDE), Gemini 4 Carbon·Neon·Hydrogen과 Orchestrator 동작 원리, Subagent·run_workflow·/swarm 병렬 실행 전략과 실제 블로그 운영 적용 사례를 정리합니다."
pubDate: 2026-12-17T03:00:00+09:00
tags:
  - Antigravity
  - Gemini 4
  - Neon
  - AI
  - Coding Agent
  - Developer Tools
heroImage: "../../assets/AntigravityNeonGuide1.png"
---

## 서론

AI 코딩 도구는 코드 한 줄을 자동완성하던 단계에서 벗어나, 설계·구현·검증·배포를 자율적으로 오케스트레이션하는 **에이전트 플랫폼**으로 넘어왔다.
Google이 공개한 **Antigravity**는 터미널 CLI(`agy`), 데스크톱 App, IDE·확장 프로그램, Python SDK를 하나의 에이전트 런타임으로 묶은 AI-first 개발 플랫폼이다.

Antigravity를 제대로 쓰려면 두 가지를 먼저 잡아야 한다.
작업 난이도에 맞춰 **Gemini 4 모델(Carbon · Neon · Hydrogen)과 Orchestrator**를 고르는 기준, 그리고 단일 대화의 한계를 넘는 **병렬 실행(Subagent · `run_workflow` · `/swarm`)** 패턴이다.

이 2부작 시리즈는 실제 프로덕션·블로그 운영 워크플로에서 검증한 Antigravity 활용 기준을 정리한다.

- <strong>1편 — Gemini 4 모델, Orchestrator, 멀티에이전트 (이 글)</strong>
- 2편 — [Rules · Skills · Hooks · MCP와 추천 플러그인, Claude Code 비교](/blog/antigravity-neon-guide-2)

---

## TL;DR

- <strong>Antigravity는 `agy` CLI, 데스크톱 App, IDE 확장이 동일한 에이전트 설정(`.agents/`, `~/.gemini/config/`)을 공유한다</strong> — 터미널과 에디터를 오가도 규칙·스킬·MCP가 그대로 이어진다.
- <strong>일상 개발의 핵심 추론 모델은 Gemini 4 Neon이며, 속도와 쿼터를 함께 잡으려면 Orchestrator를 쓴다</strong> — Orchestrator는 Carbon·Neon이 계획을 세우고 빠른 Hydrogen이 코드 수정·빌드를 실행하는 동적 협업 모드다.
- <strong>복잡한 작업 전에는 `/plan`과 `/grill-me`로 설계 불확실성을 먼저 걷어낸다</strong> — 에이전트가 코드를 쓰기 전에 방향을 합의해야 되돌리는 비용이 줄어든다.
- <strong>독립된 단일 위임은 Subagent, 반복 파이프라인은 `/run-workflow`, 탐색적 팀 협업은 `/swarm`으로 나눈다</strong> — 메인 대화창에 방대한 탐색 로그가 쌓이지 않아 컨텍스트 품질이 유지한다.
- <strong>실제 멀티 파일 리뉴얼과 히어로 이미지 3종 동시 생성처럼 독립 작업을 팬아웃하면 처리 시간과 컨텍스트 소모를 크게 줄인다</strong> — 이 글의 실제 운영 사례에서 패턴을 확인한다.

---

## 1. Google Antigravity 생태계와 실행 환경

Antigravity는 단일 앱이 아니라 네 가지 실행 표면(Surface)을 제공한다.
모두 동일한 커스터마이징 경로와 도구 권한 체계를 공유하므로 작업 성격에 맞춰 골라 쓴다.

| 실행 환경 | 특징 | 권장 상황 |
|----------|------|----------|
| **Antigravity CLI (`agy`)** | 가벼운 터미널 TUI, `~/.gemini/antigravity-cli/settings.json` 설정 | 빠른 리팩토링, Git 작업, 서버·컨테이너 중심 개발 |
| **Antigravity App** | 병렬 대화를 관리하는 데스크톱 앱, 스케줄·플러그인 UI·보조 패널 제공 | 여러 리포지토리 동시 작업, 아티팩트·터미널·서브에이전트 시각 모니터링 |
| **Antigravity IDE / 공식 확장** | VS Code·JetBrains·Zed·Android Studio·Xcode 확장 및 인라인 Diff·Tab 자동완성 | 에디터 안에서 코드 심볼 기준 인라인 편집과 진단 자동 수정 |
| **Antigravity Python SDK** | 프로그래밍 방식의 에이전트 리스 및 커스텀 도구 노출 | 사내 CI 파이프라인이나 자동화 봇에 에이전트 내장 |

> <strong>참고</strong>:
> Google Workspace · Team(Gemini for business) · Pay-As-You-Go 계정은 독립형 Antigravity IDE 대신 **Antigravity App**, **`agy` CLI**, **공식 IDE 확장**을 사용한다.

터미널에서는 `agy` 명령으로 바로 시작하며, 처음 실행 시 Google 계정·Workspace·엔터프라이즈 SSO(Workforce Identity Federation)·Google Cloud 프로젝트 중 하나로 로그인한다.

```bash
agy
```

- `/usage`로 현재 플랜의 쿼터나 Workspace AI 크레딧 상태를 확인하고, `/help`로 사용 가능한 슬래시 커맨드를 조회한다.

---

## 2. Gemini 4 모델 라인업과 Orchestrator

### 2.1 Carbon · Neon · Hydrogen 역할 구분

Antigravity는 원소 이름을 붙인 Gemini 4 모델 계열로 추론 깊이, 응답 속도, 토큰 효율을 구분한다.

| 모델 | 강점 | thinking 레벨 | 주 사용처 |
|------|------|------------------------|----------|
| **Gemini 4 Carbon** | 가장 깊은 장기 계획·아키텍처·보안 감사 | 다단계 깊은 추론 | 대규모 구조 설계, 고난도 디버깅, 엄격한 검증 루프 |
| **Gemini 4 Neon** | 리포지토리 단위 리팩토링과 추론의 균형점 | `Low` · `Medium` · `High` · `Extra` | 일상적인 고난도 개발, 코드 리뷰, 기술 문서 작성 |
| **Gemini 4 Hydrogen** | 매우 빠른 응답과 높은 도구 호출 속도 | 경량·고속 실행 | 단위 테스트 작성, 스크립트 수정, 반복 도구 실행, 빠른 서브에이전트 |

유료 Google AI Pro·Ultra, Team, Workspace PAYG 플랜에서는 Neon과 Carbon을 쓸 수 있고, 무료·기본 플랜은 Hydrogen이 기본값이다.
CLI와 App에서 `/model` 명령으로 대화 도중에도 모델과 thinking 레벨을 바꾼다.

### 2.2 Orchestrator 동작 원리

매번 단순 파일 편집까지 최고 사양 추론 모델로 돌리면 응답이 느려지고 쿼터가 빠르게 닳는다.
<strong>Orchestrator</strong>는 하나의 대화 스레드 안에서 <strong>플래너(Carbon 또는 Neon)</strong>와 <strong>실행기(Hydrogen)</strong>를 동적으로 조합한다.

```mermaid
sequenceDiagram
    participant User as 개발자
    participant Planner as Planner (Carbon / Neon)
    participant Executor as Executor (Hydrogen)

    User->>Planner: 복합 기능 구현 요청
    Planner->>Planner: 읽기 전용 코드베이스 분석 · 단계별 계획 수립
    Planner->>Executor: 구체적 편집·빌드·테스트 단계 위임
    Executor->>Executor: 파일 수정 · 테스트 실행
    alt 테스트 실패 또는 예상 밖 제약 발견
        Executor-->>Planner: 오류 로그와 상황 보고
        Planner->>Executor: 수정된 전략 재지시
    end
    Executor-->>User: 검증 완료 결과 반환
```

- 계획 수립과 장애 복구처럼 판단이 중요한 구간만 Neon·Carbon이 맡고, 기계적인 파일 편집과 테스트 실행은 Hydrogen이 빠르게 처리해 성공률과 속도를 함께 챙긴다.

---

## 3. CLI(`agy`)와 슬래시 커맨드 실전 워크플로

Antigravity는 단순 자유 프롬프트보다 **작업 단계에 맞는 슬래시 커맨드**를 조합할 때 품질 편차가 크게 줄어든다.

| 슬래시 커맨드 | 역할 | 실무 활용 시점 |
|--------------|------|--------------|
| `/plan` | 코드 수정 전 단계별 구현 계획 수립 | 파일 3개 이상 건드리는 기능 추가·리팩토링 전 |
| `/grill-me` | 인터랙티브 질문으로 숨은 설계 결정 합의 | 요구사항이 모호하거나 트레이드오프가 큰 설계 전 |
| `/boost` | 다각도 검토·깊은 추론·엄격한 검증 모드 | 장애 원인 추적, 핵심 도메인 로직, 아키텍처 리서치 |
| `/goal` | 목표 달성까지 끈질기게 반복 검증하는 장기 실행 | 야간 대규모 마이그레이션, 전체 테스트 통과 목표 |
| `/schedule` | 일회성 타이머 또는 주기적 cron 예약 | 배포 상태 감시, 정기 체크 자동화 |
| `/compact` | 길어진 대화 컨텍스트 요약·압축 | 장시간 작업으로 컨텍스트 창이 무거워졌을 때 |
| `/learn` | 방금 해결한 패턴·교정 사항을 규칙/스킬로 영구 저장 | 에이전트에게 같은 실수를 두 번 설명하기 싫을 때 |

### 터미널 샌드박스와 권한 제어

Antigravity는 기본적으로 터미널 명령을 **표준 샌드박스** 안에서 실행한다.
샌드박스 내부에서는 워크스페이스 파일 읽기·쓰기, 빌드, 단위 테스트를 승인 프롬프트 없이 빠르게 수행하고, 네트워크 접근이나 워크스페이스 외부 경로(`.git` 푸시, 외부 API 호출)가 필요한 단일 명령만 명시적으로 권한을 요청한다.

App과 CLI 설정에서 프로젝트 단위로 `File Access Policy`, `Internet Access Policy`, `Command Allowlist / Denylist`를 덮어쓸 수 있어 민감한 운영 리포지토리에서도 안전 경계를 유지한다.

---

## 4. 병렬 실행 전략: Subagent · `run_workflow` · `/swarm`

하나의 대화창에서 파일 수십 개를 읽고, 이미지 여러 장을 만들고, 테스트까지 돌리면 컨텍스트 창이 금세 지저분해진다.
Antigravity는 병렬 처리 성격에 따라 세 가지 실행 모델을 구분한다.

```mermaid
flowchart TD
    Start["병렬·복합 작업 발생"] --> Single{"독립된 작업 1~3건인가?"}
    Single -- 예 --> Sub["Subagent 위임<br/>(research · image-generator · 커스텀)"]
    Single -- 아니오 --> Det{"단계가 정해진 반복 파이프라인인가?"}
    Det -- 예 --> WF["/run-workflow<br/>(Python parallel · pipeline 스크립트)"]
    Det -- 아니오 --> Swarm["/swarm<br/>(공유 보드 · 워커·검증자 협업)"]
```

| 방식 | 제어 구조 | 컨텍스트 격리 | 적합한 작업 |
|------|----------|--------------|------------|
| **Subagent** | 부모 에이전트가 필요한 시점에 호출 | 서브에이전트별 독립 대화, 결과 요약만 반환 | 코드베이스 광역 조사(`research`), 이미지 병렬 생성(`image-generator`), 단일 독립 분석 |
| **`/run-workflow`** | Python 스크립트로 `parallel()`·`pipeline()` 명시 | 단계별 에이전트가 JSON 스키마로 구조화 결과 반환 | 파일 수십 개 일괄 리뷰, 패키지별 보안 감사, 정형화된 다단계 검증 |
| **`/swarm`** | Orchestrator가 워커·검증자 팀을 공유 보드에서 조율 | 워커별 독립 작업트리(`share`/`branch`) 지원 | 대규모 기능 동시 구현, 탐색적 버그 수정, 구현자·검증자 교차 점검 |

### 실전 적용 사례: 기술 블로그 23편 정비와 히어로 이미지 병렬 제작

실제 이 기술 블로그(Astro 기반 한·영 이중 언어 저장소)를 리뉴얼할 때 Antigravity의 병렬 실행과 샌드박스 패턴을 다음처럼 적용했다.

1. **문서 검수 자동화 (샌드박스 파이프라인)**: 20편이 넘는 마크다운 글의 H4 헤딩, ASCII 다이어그램, 볼드 파싱 오류, 200자 초과 문장, 수동태 표현, 내부 링크 깨짐(`npm run check:links`)을 Python 검증 스크립트로 샌드박스 안에서 무승인 일괄 점검했다.
2. **히어로 이미지 병렬 생성 (Subagent 팬아웃)**: Bastion, AWS DB 선택, Spring Boot SSO 3편의 히어로 이미지가 동시에 필요할 때 `image-generator` 서브에이전트 3개를 한 턴에 병렬 호출해 대기 시간을 1/3로 줄였다.
3. **시각 검수 후 개별 커밋·푸시**: 생성한 이미지를 `read_file`로 직접 열어 오탈자와 3:2 비율을 확인한 뒤, 파일 편집·검증은 샌드박스에서 끝내고 최종 `git commit`과 `git push`만 최소 범위로 실행했다.

이 흐름 덕분에 메인 컨텍스트를 깔끔하게 유지하면서도 하루 만에 20편 이상의 글을 일관된 품질로 정비할 수 있었다.

---

## 정리

Antigravity(Neon) 활용의 출발점은 <strong>"더 똑똑한 프롬프트 한 줄"</strong>이 아니라 <strong>모델·실행 환경·병렬 단위 선택</strong>에 있다.

- **실행 환경 (1절)**: 터미널 중심이면 `agy` CLI, 멀티 프로젝트와 시각 모니터링이 필요하면 Antigravity App, 인라인 편집은 공식 IDE 확장을 조합한다.
- **모델·오케스트레이션 (2절)**: 일상 추론은 Gemini 4 Neon, 초고난도 설계는 Carbon, 속도와 쿼터 균형은 Orchestrator(플래너 + Hydrogen)를 기본값으로 둔다.
- **작업 흐름 (3절)**: `/plan`과 `/grill-me`로 먼저 합의하고, 반복 교정 사항은 `/learn`으로 자산화한다.
- **병렬 확장 (4절)**: 1~3건 독립 위임은 Subagent, 반복 팬아웃 파이프라인은 `/run-workflow`, 팀 단위 동시 구현과 교차 검증은 `/swarm`으로 분리한다.

다음 [2편](/blog/antigravity-neon-guide-2)에서는 이 런타임 위에 팀과 개인의 개발 습관을 이식하는 **Rules · Skills · Plugins · Hooks · MCP** 5요소와 추천 플러그인, 그리고 Claude Code와의 실전 비교를 다룬다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **Antigravity (`agy`)** | CLI, 데스크톱 App, IDE 확장, Python SDK를 통합한 Google의 AI-first 에이전트 개발 플랫폼 |
| **Gemini 4 Neon** | 리포지토리 단위 추론·리팩토링에 최적화한 Gemini 4 모델 (`Low`~`Extra` thinking 레벨 지원) |
| **Orchestrator** | 한 대화 안에서 플래너(Carbon/Neon)와 고속 실행기(Hydrogen)를 동적으로 전환하는 협업 실행 모드 |
| **Subagent** | 메인 대화와 격리한 컨텍스트에서 특정 역할(조사·이미지 생성·검증)을 수행하고 요약만 돌려주는 하위 에이전트 |
| **`/run-workflow`** | Python 코드(`parallel`, `pipeline`)로 다수의 에이전트 호출과 집계를 결정적으로 실행하는 워크플로 기능 |
| **`/swarm`** | Orchestrator와 여러 워커·검증자가 공유 메시지 보드와 독립 워크트리에서 병렬 협업하는 멀티에이전트 모드 |

### 관련 글과 공식 참고 자료

- [Google Antigravity(Neon) 실전 가이드 (2) — Rules · Skills · Hooks · MCP와 추천 플러그인](/blog/antigravity-neon-guide-2)
- [Claude Code 200% 활용하기 (3) — 서브에이전트, 에이전트 팀](/blog/claude-code-advanced-guide-3)
- [Claude Code 200% 활용하기 (4) — 워크플로, Ultrareview, 원격 에이전트](/blog/claude-code-advanced-guide-4)
- [Google Antigravity 공식 문서](https://antigravity.google/docs/)
- [Antigravity 모델 및 Thinking 레벨 문서](https://antigravity.google/docs/models.md)
- [Antigravity CLI 레퍼런스](https://antigravity.google/docs/cli/reference.md)
