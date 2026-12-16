---
title: "Google Antigravity (Neon) Practical Guide (1) — Gemini 4 Models, Orchestrator, and Multi-Agent Execution"
description: "Practical guide to Google Antigravity surfaces (App, agy CLI, IDE), Gemini 4 Carbon/Neon/Hydrogen and Orchestrator mode, plus Subagents, /run-workflow, /swarm, and a real blog renewal case study."
pubDate: "2026-12-17T03:00:00+09:00"
lang: en
tags: ["Antigravity", "Gemini 4", "Neon", "AI", "Coding Agent", "Developer Tools"]
heroImage: "../../../assets/AntigravityNeonGuide1.png"
---

## Introduction

AI coding tools have moved beyond single-line autocomplete into full **agentic platforms** capable of planning, implementing, verifying, and shipping changes end to end.
Google's **Antigravity** unifies a terminal CLI (`agy`), desktop App, IDE extensions, and a Python SDK on top of one shared agent runtime.

Getting consistent engineering leverage from Antigravity starts with two decisions: matching each task to the right **Gemini 4 model (Carbon, Neon, Hydrogen) or Orchestrator mode**, and choosing the right **parallel execution primitive (Subagents, `/run-workflow`, or `/swarm`)** when work outgrows a single context window.

This two-part series shares practical patterns validated on real production and blog-engineering workflows.

- <strong>Part 1 — Gemini 4 Models, Orchestrator, and Multi-Agent Execution (this post)</strong>
- Part 2 — [Rules, Skills, Hooks, MCP, Top Plugins, and Claude Code Comparison](/en/blog/antigravity-neon-guide-2)

---

## TL;DR

- <strong>Antigravity shares one customization layout (`.agents/` and `~/.gemini/config/`) across CLI, desktop App, and IDE extensions</strong> — switch surfaces without reconfiguring rules, skills, or MCP servers.
- <strong>Use Gemini 4 Neon for daily deep engineering, and Orchestrator for speed plus quota efficiency</strong> — Orchestrator pairs Carbon or Neon as planner with fast Hydrogen as executor inside one conversation.
- <strong>Front-load alignment with `/plan` and `/grill-me` before editing code</strong> — resolving ambiguities upfront prevents costly rework.
- <strong>Pick Subagents for 1–3 independent delegations, `/run-workflow` for deterministic pipelines, and `/swarm` for exploratory team collaboration</strong> — keeps bulky logs out of your main context window.
- <strong>Fan out independent jobs in parallel</strong> — the real-world case study below shows how 20+ bilingual blog posts and 3:2 hero images were renewed and validated without context bloat.

---

## 1. Antigravity Surfaces and Runtime

Antigravity exposes four surfaces backed by the same customization discovery and security model:

| Surface | Strengths | Best Fit |
|---------|-----------|----------|
| **Antigravity CLI (`agy`)** | Fast terminal TUI configured via `~/.gemini/antigravity-cli/settings.json` | Refactoring, Git workflows, container/infra engineering |
| **Antigravity App** | Parallel desktop workspace with Scheduled Tasks, Plugins UI, and auxiliary panes | Managing multiple repos simultaneously, visual artifact & subagent tracking |
| **Antigravity IDE / Official Extensions** | Extensions for VS Code, JetBrains, Zed, Android Studio, Xcode with Tab & inline diffs | Symbol-level inline edits (`Cmd+I`) and diagnostic auto-fixes |
| **Antigravity Python SDK** | Programmatic agent leasing and custom tool hosting | Embedding agents into internal CI pipelines or bots |

> <strong>Note</strong>:
> Google Workspace, Team (Gemini for business), and Pay-As-You-Go accounts use the **Antigravity App**, **`agy` CLI**, or **official IDE extensions** rather than the standalone Antigravity IDE.

Launch the terminal agent with a single command:

```bash
agy
```

- Run `/usage` to inspect your plan quota or Workspace AI Credits, and `/help` to browse available slash commands.

---

## 2. Gemini 4 Model Lineup and Orchestrator

### 2.1 Carbon, Neon, and Hydrogen

Gemini 4 separates reasoning depth, latency, and token efficiency across three primary tiers:

| Model | Strength | Thinking Levels | Primary Use |
|-------|----------|-----------------|-------------|
| **Gemini 4 Carbon** | Deepest long-horizon planning and verification | Deep multi-step reasoning | System architecture, security audits, toughest debugging |
| **Gemini 4 Neon** | High-frequency frontier reasoning with leaner latency | `Low`, `Medium`, `High`, `Extra` | Daily repo-scale refactoring, code reviews, technical writing |
| **Gemini 4 Hydrogen** | Ultra-fast tool calling and execution | Lightweight high-speed | Unit tests, iterative scripts, routine edits, fast subagents |

Switch models or thinking levels mid-session using `/model`.

### 2.2 How Orchestrator Works

Burning top-tier reasoning tokens on routine edits slows you down and drains quota.
<strong>Orchestrator</strong> combines a **planner (Carbon or Neon)** and a **fast executor (Hydrogen)** inside one continuous session:

```mermaid
sequenceDiagram
    participant User as Engineer
    participant Planner as Planner (Carbon / Neon)
    participant Executor as Executor (Hydrogen)

    User->>Planner: Complex implementation request
    Planner->>Planner: Read-only codebase analysis & explicit step plan
    Planner->>Executor: Delegate file edits, builds, and tests
    Executor->>Executor: Apply patches & run test suite
    alt Test failure or unexpected constraint
        Executor-->>Planner: Report failure trace and context
        Planner->>Executor: Issue revised strategy
    end
    Executor-->>User: Return verified result
```

- Planning and recovery stay at frontier quality while repetitive file edits and build loops run at Hydrogen speed.

---

## 3. Daily CLI (`agy`) Workflow and Slash Commands

Combining structured slash commands keeps agent output predictable across complex tasks:

| Slash Command | Purpose | When to Use |
|---------------|---------|-------------|
| `/plan` | Build a step-by-step plan before editing | Any feature or refactor touching 3+ files |
| `/grill-me` | Interactive design interview | Resolving ambiguous requirements or trade-offs upfront |
| `/boost` | Deep reasoning, multi-angle review, strict verification | Root-cause analysis, critical domain logic |
| `/goal` | Persistent long-running loop until target succeeds | Overnight migrations, full test-suite green runs |
| `/schedule` | One-shot timers or recurring cron tasks | Deployment checks, periodic monitoring |
| `/compact` | Summarize and compress conversation context | Long sessions approaching context limits |
| `/learn` | Persist a solved pattern or correction into rules/skills | Preventing repeated mistakes in future sessions |

### Sandboxed Execution and Permissions

By default, terminal commands execute inside a **standard sandbox** with full workspace read/write access and zero network egress. Builds, linters, and local test suites run automatically without approval prompts, while commands requiring network access or host-level permissions (such as `git push`) prompt explicitly—and can be scoped via project-level `Command Allowlist / Denylist` rules.

---

## 4. Parallel Execution: Subagents, `/run-workflow`, and `/swarm`

Reading dozens of files, generating assets, and running long checks inside one thread quickly pollutes context. Choose the parallel primitive that fits the job:

```mermaid
flowchart TD
    Start["Parallel or Multi-Step Task"] --> Single{"1–3 independent subtasks?"}
    Single -- Yes --> Sub["Subagent delegation<br/>(research, image-generator, custom)"]
    Single -- No --> Det{"Deterministic repeatable pipeline?"}
    Det -- Yes --> WF["/run-workflow<br/>(Python parallel & pipeline script)"]
    Det -- No --> Swarm["/swarm<br/>(Shared board, workers & verifiers)"]
```

| Primitive | Control Model | Context Isolation | Best Fit |
|-----------|---------------|-------------------|----------|
| **Subagents** | Parent invokes on demand | Isolated sub-conversation returning summary only | Broad repo research (`research`), parallel asset creation (`image-generator`) |
| **`/run-workflow`** | Scripted Python `parallel()` / `pipeline()` | Each step returns structured JSON schema output | Mass file audits, per-package security checks, repeatable CI-like flows |
| **`/swarm`** | Orchestrator coordinates named workers on shared board | Optional isolated git worktrees (`share` / `branch`) | Multi-module feature builds, adversarial code review and verification |

### Real-World Case Study: Renewing 23 Bilingual Blog Posts

While renewing this Astro KO/EN engineering blog, Antigravity's sandbox and parallel subagents worked together in three layers:

1. **Automated writing-rule verification (sandboxed)**: a Python validator checked 20+ posts for H4 headings, ASCII diagrams, bold-parser bugs, long sentences, passive voice, and broken internal links (`npm run check:links`) without approval friction.
2. **Parallel hero-image fan-out (Subagents)**: when three posts (Bastion, Database Selection, Spring Boot SSO) needed 3:2 tech-infographic covers simultaneously, three `image-generator` subagents ran in parallel in a single turn, cutting turnaround by ~3x.
3. **Visual QA + minimal unsandboxed commits**: every generated cover was inspected visually via `read_file` for spelling accuracy before committing and pushing each post individually.

---

## Recap

Mastering Antigravity (Neon) comes down to choosing the right surface, model tier, and parallel boundary:

- **Surfaces (§1)**: combine `agy` CLI for terminal workflows, Antigravity App for multi-repo supervision, and official IDE extensions for inline editing.
- **Models & Orchestrator (§2)**: rely on Gemini 4 Neon for daily deep work, Carbon for heavy architecture, and Orchestrator (planner + Hydrogen) for optimal speed and quota usage.
- **Workflow discipline (§3)**: align early with `/plan` and `/grill-me`, and capture recurring conventions with `/learn`.
- **Scaling execution (§4)**: delegate focused jobs to Subagents, repeatable fan-outs to `/run-workflow`, and collaborative multi-module builds to `/swarm`.

Continue to [Part 2](/en/blog/antigravity-neon-guide-2) for Antigravity's five customization pillars (**Rules, Skills, Plugins, Hooks, MCP**), popular Marketplace plugins, real personal setup examples, and a direct comparison with Claude Code.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **Antigravity (`agy`)** | Google's AI-first agent platform spanning CLI, desktop App, IDE extensions, and Python SDK |
| **Gemini 4 Neon** | Frontier reasoning model balanced for repo-scale engineering with `Low`–`Extra` thinking levels |
| **Orchestrator** | Dynamic two-model execution mode pairing a planner (Carbon/Neon) with a fast executor (Hydrogen) |
| **Subagent** | Isolated child agent executing a scoped task and returning concise findings to the parent session |
| **`/run-workflow`** | Programmatic Python orchestration tool running `parallel` and `pipeline` agent stages |
| **`/swarm`** | Multi-agent mode where named workers and verifiers coordinate on a shared message board |

### Related Guides and Official References

- [Google Antigravity (Neon) Practical Guide (2) — Rules, Skills, Hooks, MCP, and Top Plugins](/en/blog/antigravity-neon-guide-2)
- [Getting 200% Out of Claude Code (3) — Subagents and Agent Teams](/en/blog/claude-code-advanced-guide-3)
- [Getting 200% Out of Claude Code (4) — Workflows, Ultrareview, and Remote Agents](/en/blog/claude-code-advanced-guide-4)
- [Google Antigravity Documentation](https://antigravity.google/docs/)
- [Antigravity Models & Thinking Levels](https://antigravity.google/docs/models.md)
- [Antigravity CLI Reference](https://antigravity.google/docs/cli/reference.md)
