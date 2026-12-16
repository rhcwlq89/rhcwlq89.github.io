---
title: "Google Antigravity(Neon) 실전 가이드 (2) — Rules·Skills·Hooks·MCP와 추천 플러그인"
description: "Google Antigravity 커스터마이징 5요소(Rules·Skills·Plugins·Hooks·MCP), Marketplace 핵심 플러그인(Notion·GitHub·Linear·Figma), 실제 개인 생산성 셋업 사례, Claude Code 실전 비교까지 정리합니다."
pubDate: 2026-12-17T03:10:00+09:00
tags:
  - Antigravity
  - Gemini 4
  - Neon
  - MCP
  - Plugin
  - Claude Code
  - AI
heroImage: "../../assets/AntigravityNeonGuide2.png"
---

## 서론

모델 성능이 아무리 좋아져도 팀의 코딩 컨벤션, 배포 절차, 사내 문서 도구와 끊겨 있으면 에이전트는 매번 같은 질문을 되풀이한다.
Google Antigravity는 **Rules · Skills · Plugins · Hooks · MCP** 다섯 가지 커스터마이징 축으로 범용 에이전트를 우리 팀과 내 작업 습관에 맞춘 전담 페어 프로그래머로 바꾼다.

[이전 글](/blog/antigravity-neon-guide-1)에서 Gemini 4 모델, Orchestrator, Subagent·`/run-workflow`·`/swarm` 병렬 실행 구조를 다뤘다.
이번 2편에서는 Antigravity 커스터마이징 아키텍처, Marketplace 인기 플러그인, 실제 개인 워크플로 적용 사례, 그리고 Claude Code와의 실전 비교를 정리한다.

- 1편 — [Gemini 4 모델, Orchestrator, 멀티에이전트](/blog/antigravity-neon-guide-1)
- <strong>2편 — Rules · Skills · Hooks · MCP와 추천 플러그인, Claude Code 비교 (이 글)</strong>

---

## TL;DR

- <strong>Antigravity 확장은 Rules · Skills · Plugins · Hooks · MCP 다섯 축으로 나누고 `.agents/`(팀 공유)와 `~/.gemini/config/`(개인 전역)에서 자동 탐색한다</strong> — 프로젝트 규칙은 Git으로 공유하고 개인 습관은 로컬에 격리한다.
- <strong>Skills와 조건부 Rules는 Progressive Disclosure(점진적 로딩)로 동작한다</strong> — 평소에는 이름과 설명만 주입하고 실제 호출 시점에만 본문을 읽어 컨텍스트 창 낭비를 막는다.
- <strong>Marketplace 파트너 플러그인(Notion · GitHub · Linear · Figma)은 MCP 서버와 전용 스킬을 한 번에 묶어 제공한다</strong> — 설치 직후 기획서·이슈·디자인·PR을 에이전트와 직접 연결한다.
- <strong>실전에서는 Rules(글쓰기·작업 승인 규칙) + 개인 MCP(Obsidian·노트 도구) + 맞춤 Skills(`todo-now`·`careful-fix`) 조합이 가장 큰 체감 생산성을 만든다</strong> — 아래 2.2절에서 실제 운용 구성을 확인한다.
- <strong>Claude Code 사용자는 `CLAUDE.md`, 스킬, 훅, MCP 멘탈 모델을 거의 그대로 옮겨 쓸 수 있다</strong> — 차이점은 `plugin.json` 번들링과 `/run-workflow`·`/swarm` 오케스트레이션 구조다.

---

## 1. 커스터마이징 5요소와 로딩 우선순위

### 1.1 다섯 가지 확장 축 비교

| 구성 요소 | 핵심 파일 / 폴더 | 동작 시점 | 적합한 용도 |
|----------|-----------------|----------|------------|
| **Rules** | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` | 항상 적용(`always_on`) 또는 상황 판단 | 코딩 스타일, 금지 패턴, 언어·문서 작성 원칙 |
| **Skills** | `skills/<name>/SKILL.md` | 온디맨드 활성화 또는 `/<skill-name>` 호출 | 다단계 런북, 반복 배포·리뷰·정리 절차 |
| **Plugins** | `plugins/<name>/plugin.json` | 번들 설치·관리 (`agy plugin`) | 관련 Skills·Rules·Hooks·MCP·커스텀 에이전트를 하나의 패키지로 배포 |
| **Hooks** | `hooks.json` | 에이전트 라이프사이클·도구 호출 전후 | 린트 강제, 위험 명령 차단, 감사 로깅 |
| **MCP Servers** | `mcp_config.json` | 외부 도구·데이터 연동 시 | GitHub·Notion·Linear·DB·사내 API 연결 |

### 1.2 탐색 스코프와 로딩 우선순위

Antigravity는 현재 작업 디렉터리에서 Git 저장소 루트까지 거슬러 올라가며 워크스페이스 설정을 찾고, 그다음 개인 전역 설정과 내장 설정을 결합한다.
이름이 겹치면 상위 우선순위가 하위 설정을 덮어쓴다.

```mermaid
flowchart TB
    P1["1. 워크스페이스 프로젝트<br/>(.agents/, AGENTS.md, GEMINI.md)"] --> P2["2. 워크스페이스 선언 설정<br/>(skills.json, plugins.json)"]
    P2 --> P3["3. 개인 전역 설정<br/>(~/.gemini/config/)"]
    P3 --> P4["4. 내장 번들 커스터마이징<br/>(Built-in)"]
```

- **Progressive Disclosure(점진적 로딩)**: 등록한 스킬이 수십 개라도 매 턴마다 전체 본문을 컨텍스트에 넣지 않는다. 평소에는 각 스킬의 `name`과 `description`만 주입하고, 에이전트가 필요하다고 판단하거나 사용자가 명시적으로 불렀을 때만 `SKILL.md` 전문을 읽는다.
- **중복 제거(Deduplication)**: 여러 경로 조건이 겹쳐도 해석한 파일 경로 기준으로 규칙을 한 번만 주입한다.

---

## 2. Antigravity Marketplace 추천 플러그인과 실전 셋업 사례

### 2.1 Marketplace 핵심 파트너 플러그인 4선

Antigravity App의 **Plugins > Marketplace** 탭이나 CLI `/plugin` 명령으로 공식·파트너 플러그인을 바로 추가한다.
단순 MCP 서버 연결에서 끝나지 않고, 각 도구에 특화한 **전용 Skills**까지 함께 묶어 주는 점이 강점이다.

| 플러그인 | 주요 연동 기능 | 실무 활용 시나리오 |
|---------|---------------|------------------|
| **Notion** | Notion MCP + 리서치·스펙 작성·회의록·위키 스킬 묶음 | 스펙 문서를 구현 계획으로 변환, 작업 완료 후 위키·주간 리포트 자동 갱신 |
| **GitHub** | 저장소 히스토리·PR·이슈·코드 검색 통합 | 과거 PR 맥락 조회, 이슈 기반 원인 분석, 사내 레포 패턴 교차 탐색 |
| **Linear** | 이슈 생성·사이클 조회·상태 업데이트 | 코드 속 `TODO`를 바로 Linear 이슈로 발행, 스프린트 진행률 연동 |
| **Figma** | Figma MCP + 컴포넌트·타이포그래피·Code Connect 검사 | 디자인 시안에서 프론트엔드 컴포넌트 초안 생성 및 디자인 시스템 매핑 |

또한 최신 MCP 서버는 **MCP Apps(`ui://` 리소스)** 규격을 통해 채팅이나 보조 패널 안에 차트·상태 보드·뷰어 같은 인터랙티브 HTML UI를 인라인으로 띄운다.
팀 내부용 커스텀 플러그인을 직접 패키징했다면 배포 전에 아래 명령으로 매니페스트와 스키마를 검증한다.

```bash
agy plugin validate --strict
```

- `--strict`: `plugin.json` 필수 필드, 스킬 frontmatter, MCP 설정 문법 오류를 배포 전에 엄격하게 잡는다.

### 2.2 실전 개인 셋업 사례: 노트·할 일·블로그 작업 자동화

공식 파트너 플러그인 외에 **개인 생산성과 품질 기준**을 Rules · Skills · MCP 조합으로 묶어 실제 매일 쓰고 있는 구성 사례다.

1. **전역 Rules (`~/.gemini/config/` 개인 규칙)**
   - **작업 전 합의 강제**: 코드를 수정하기 전에 항상 `What · How · Why` 계획을 공유하고 명시적 승인을 받은 뒤 구현에 들어간다.
   - **언어·코드 품질 가드레일**: 한국어 문서는 능동태·짧은 문장으로 쓰고, 코드에는 불필요한 인라인 주석을 달지 않고 네이밍과 구조로 의도를 드러낸다.
   - **영어 표현 학습 루프**: 한국어 프롬프트를 입력할 때마다 자연스러운 영문으로 먼저 교정해 보여 주어 일상 작업과 영어 학습을 동시에 챙긴다.
2. **개인 지식·메모 MCP (Obsidian · Novi MCP)**
   - 로컬 Obsidian 볼트와 노트 도구(Novi)를 MCP 서버로 연결해 두면, 에이전트가 별도 복붙 없이 내 글쓰기 매뉴얼을 읽고 오늘의 할 일을 직접 조회한다.
   - 실제로 이번 블로그 23편 리뉴얼 작업에서도 Novi에 저장해 둔 개인 `글쓰기 규칙` 매뉴얼과 저장소의 `CLAUDE.md`를 함께 읽어 문장 기준을 통일했다.
3. **자주 쓰는 커스텀 Skills (`SKILL.md` 패턴)**
   - `todo-now`: 오늘 할 일 목록을 읽고 지금 바로 착수할 수 있는 작업과 블록된 작업을 우선순위 표로 정리한다.
   - `todo-sync`: 작업 세션을 마칠 때 완료한 항목을 검증해 체크하고 남은 작업을 그룹별로 정리한다.
   - `careful-fix`: 리뷰 지적이나 다중 버그를 고칠 때 한 번에 몰아 수정하지 않고 항목마다 계획·사이드이펙트를 검증한다.

커스텀 스킬 하나는 아래처럼 간결한 `SKILL.md` 파일 하나로 정의한다.

```markdown
---
name: careful-fix
description: Use when fixing multiple review findings one by one with plan and side-effect checks before each edit.
---

# Careful Fix Procedure

1. List every finding and sort by blast radius.
2. Before each edit, state the target file, change summary, and potential side effects.
3. Apply one fix at a time and run verification tests before moving to the next item.
```

- `description`을 구체적으로 적어 두어야 Antigravity가 관련 요청을 만났을 때 점진적 로딩으로 정확한 타이밍에 스킬을 꺼내 읽는다.

---

## 3. Claude Code에서 Antigravity로 넘어올 때 비교 가이드

기존에 [Claude Code 200% 활용하기 1~4편](/blog/claude-code-advanced-guide-1)의 패턴에 익숙한 개발자라면 Antigravity의 핵심 개념이 거의 1:1로 대응한다.

| 영역 | Claude Code | Google Antigravity |
|------|-------------|--------------------|
| **프로젝트 지침** | `CLAUDE.md` | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` |
| **재사용 워크플로** | Skills (`SKILL.md`), Slash Commands | Skills (`SKILL.md`), 내장 슬래시 커맨드(`/plan`, `/boost`, `/learn`) |
| **패키징 · 배포** | Claude Code Plugins, Marketplace | `plugin.json` 번들(Rules·Skills·Hooks·MCP·Agents 통합), `agy plugin` |
| **외부 도구 연동** | MCP (`claude mcp add`) | `mcp_config.json` + 파트너 플러그인 + MCP Apps(`ui://`) |
| **라이프사이클 제어** | Hooks (`PreToolUse`, `PostToolUse`) | Lifecycle Hooks (`hooks.json`) |
| **병렬 · 멀티에이전트** | Subagents, Agent Teams, Ultracode | Subagents, `/run-workflow`(Python), `/swarm`(공유 보드 + 워크트리) |
| **실행 환경** | 터미널 CLI 중심 + IDE 확장 + 원격 에이전트 | `agy` CLI + 병렬 데스크톱 App + IDE/확장 + Python SDK |

기존에 써 오던 Claude Code용 규칙 파일, 스킬, MCP 서버 설정은 Antigravity의 개인 플러그인 디렉터리(`~/.gemini/config/plugins/`)로 이관해 그대로 재활용할 수 있어 전환 비용이 낮다.

---

## 4. 팀 도입 체크리스트와 운영 주의점

커스터마이징을 많이 붙일수록 관리 위생을 지키지 않으면 오히려 에이전트 성능이 떨어진다.

- **지침 파일 위생 유지**: `AGENTS.md`나 `CLAUDE.md`에 "오늘 바꾼 작업 이력"이나 변경 로그를 쌓지 않는다. 변경 이력은 Git 커밋 로그에 맡기고, 지침 파일에는 프로젝트 구조·설계 원칙·금지 규칙처럼 오래 남는 정보만 적는다.
- **상시 로딩 최소화**: 모든 절차를 `always_on` 규칙에 넣으면 토큰과 주의력이 분산한다. 자주 쓰지 않는 절차는 반드시 `SKILL.md`로 분리해 Progressive Disclosure 이점을 살린다.
- **시크릿과 권한 분리**: `mcp_config.json`을 Git에 올릴 때 API 토큰이나 비밀번호를 평문으로 넣지 말고 OAuth 로그인이나 환경 변수 바인딩을 사용한다.
- **Hook 실행 시간 통제**: 라이프사이클 Hook은 동기 실행이므로 무거운 전체 빌드 대신 빠른 포매터·경로 검사·위험 명령 필터처럼 수백 밀리초 안에 끝나는 작업만 건다.

---

## 정리

Antigravity의 진짜 생산성은 모델 자체보다 **팀과 개인의 일하는 방식을 구조화해 심어 두는 커스터마이징 레이어**에서 나온다.

- **확장 구조 (1절)**: Rules · Skills · Plugins · Hooks · MCP 다섯 축을 `.agents/`(팀)와 `~/.gemini/config/`(개인)로 나누고 Progressive Disclosure로 컨텍스트를 깨끗하게 유지한다.
- **플러그인과 실전 사례 (2절)**: Notion·GitHub·Linear·Figma 같은 공식 파트너 플러그인으로 협업 도구를 연결하고, 개인 노트 MCP·할 일 스킬·글쓰기 규칙을 결합해 반복 작업을 자동화한다.
- **전환과 운영 위생 (3~4절)**: Claude Code 자산과 멘탈 모델이 자연스럽게 이어지며, 지침 파일 위생·시크릿 분리·가벼운 Hook 원칙만 지켜도 팀 단위 도입이 매끄럽다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **Progressive Disclosure** | 스킬·조건부 규칙의 이름과 설명만 평소 컨텍스트에 두고, 실제로 호출할 때만 본문을 읽는 컨텍스트 최적화 방식 |
| **Plugin (`plugin.json`)** | Rules, Skills, Hooks, MCP 서버, 커스텀 에이전트를 하나의 설치 단위로 묶는 Antigravity 패키지 |
| **MCP (Model Context Protocol)** | AI 에이전트와 외부 데이터 소스·도구를 표준 인터페이스로 연결하는 개방형 프로토콜 |
| **MCP Apps (`ui://`)** | MCP 도구가 인터랙티브 HTML UI 리소스를 반환해 에이전트 화면에 인라인 위젯을 렌더링하는 규격 |
| **Lifecycle Hook (`hooks.json`)** | 도구 호출 전후 같은 에이전트 이벤트 시점에 자동 실행해 검사·차단·로깅을 수행하는 스크립트 |

### 관련 글과 공식 참고 자료

- [Google Antigravity(Neon) 실전 가이드 (1) — Gemini 4 모델, Orchestrator, 멀티에이전트](/blog/antigravity-neon-guide-1)
- [Claude Code 200% 활용하기 (1) — 메모리, 스킬, 훅](/blog/claude-code-advanced-guide-1)
- [Claude Code 200% 활용하기 (2) — 플러그인, MCP, IDE 연동](/blog/claude-code-advanced-guide-2)
- [Google Antigravity 공식 문서](https://antigravity.google/docs/)
- [Antigravity 커스터마이징 및 플러그인 문서](https://antigravity.google/docs/plugins)
- [Model Context Protocol 공식 사양](https://modelcontextprotocol.io/)
