---
title: "Google Antigravity (Neon) Practical Guide (2) — Rules, Skills, Hooks, MCP, and Top Plugins"
description: "Master Antigravity's five customization pillars (Rules, Skills, Plugins, Hooks, MCP), Marketplace partner plugins (Notion, GitHub, Linear, Figma), real personal automation examples, and a direct Claude Code comparison."
pubDate: "2026-12-17T03:10:00+09:00"
lang: en
tags: ["Antigravity", "Gemini 4", "Neon", "MCP", "Plugin", "Claude Code", "AI"]
heroImage: "../../../assets/AntigravityNeonGuide2.png"
---

## Introduction

Even frontier models repeat the same mistakes if they stay disconnected from your coding conventions, release runbooks, and team tools.
Google Antigravity solves this with five composable customization pillars—**Rules, Skills, Plugins, Hooks, and MCP Servers**—turning a general-purpose model into a pair programmer tailored to your team and personal workflow.

In the [previous post](/en/blog/antigravity-neon-guide-1), we covered Gemini 4 models, Orchestrator mode, and parallel execution via Subagents, `/run-workflow`, and `/swarm`.
This second installment dives into Antigravity's customization architecture, popular Marketplace plugins, real personal setup examples, and a side-by-side comparison for engineers coming from Claude Code.

- Part 1 — [Gemini 4 Models, Orchestrator, and Multi-Agent Execution](/en/blog/antigravity-neon-guide-1)
- <strong>Part 2 — Rules, Skills, Hooks, MCP, Top Plugins, and Claude Code Comparison (this post)</strong>

---

## TL;DR

- <strong>Antigravity organizes extensions into Rules, Skills, Plugins, Hooks, and MCP discovered automatically from `.agents/` (team-shared) and `~/.gemini/config/` (personal)</strong> — commit team standards to Git while keeping personal habits local.
- <strong>Skills and conditional Rules use Progressive Disclosure</strong> — only names and descriptions load upfront, keeping full procedures out of the context window until needed.
- <strong>Marketplace partner plugins (Notion, GitHub, Linear, Figma) bundle MCP servers with purpose-built Skills</strong> — connect specs, PRs, issues, and designs to your coding session in one click.
- <strong>Combining personal Rules + note/todo MCP servers + custom Skills (`todo-now`, `careful-fix`) delivers the highest everyday leverage</strong> — see §2.2 for a real daily configuration.
- <strong>Claude Code users can carry over almost their entire mental model</strong> — `CLAUDE.md`, skills, hooks, and MCP map cleanly onto Antigravity plugins and workspaces.

---

## 1. The Five Customization Pillars and Loading Precedence

### 1.1 Quick Reference

| Pillar | Config File / Folder | Activation | Best For |
|--------|----------------------|------------|----------|
| **Rules** | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` | Always-on or model-decided | Coding conventions, banned patterns, writing style |
| **Skills** | `skills/<name>/SKILL.md` | On-demand or `/<skill-name>` | Multi-step runbooks, release checks, review procedures |
| **Plugins** | `plugins/<name>/plugin.json` | Bundled via Marketplace or `agy plugin` | Distributing related Skills, Rules, Hooks, MCP, and custom agents together |
| **Hooks** | `hooks.json` | Lifecycle / pre- and post-tool events | Lint enforcement, command guards, audit logging |
| **MCP Servers** | `mcp_config.json` | Tool & external context calls | GitHub, Notion, Linear, databases, internal APIs |

### 1.2 Discovery Scopes and Precedence

Antigravity walks upward from the current working directory to the repository root to load workspace configurations, then layers personal global and built-in configurations underneath. When names collide, higher-priority layers win:

```mermaid
flowchart TB
    P1["1. Workspace Project (.agents/, AGENTS.md, GEMINI.md)"] --> P2["2. Declared Workspace Configs (skills.json, plugins.json)"]
    P2 --> P3["3. Personal Global Config (~/.gemini/config/)"]
    P3 --> P4["4. Built-in Customizations"]
```

- **Progressive Disclosure**: even with dozens of installed skills, Antigravity injects only each skill's `name` and `description` by default, loading the full `SKILL.md` only when relevant or explicitly triggered.
- **Deduplication**: identical resolved rule paths are never injected twice in a single turn.

---

## 2. Marketplace Plugins and Real Personal Setup Examples

### 2.1 Four High-Impact Marketplace Partner Plugins

Install partner plugins via **Plugins > Marketplace** in the Antigravity App or `/plugin` in the CLI. Unlike standalone MCP configs, Marketplace plugins pair the MCP server with curated domain Skills:

| Plugin | Capabilities | Everyday Engineering Workflow |
|--------|--------------|-------------------------------|
| **Notion** | Notion MCP + spec-to-implementation, wiki, and meeting-prep skills | Convert product specs into implementation plans and publish weekly digests |
| **GitHub** | Repository history, pull requests, issues, and org code search | Cross-check past PRs, trace regressions, and inspect issue context in-session |
| **Linear** | Issue creation, cycle inspection, and roadmap status updates | Turn code `TODO`s directly into tracked Linear issues without leaving the terminal |
| **Figma** | Figma MCP + layout inspection, design tokens, and Code Connect | Translate Figma frames into component code aligned with your design system |

Modern MCP integrations also support **MCP Apps (`ui://` resources)**, rendering interactive charts, boards, and viewers directly inline inside Antigravity. When building internal team plugins, validate manifests before distribution:

```bash
agy plugin validate --strict
```

- `--strict` catches missing `plugin.json` fields, malformed skill frontmatter, and broken MCP entries early.

### 2.2 Real-World Personal Setup: Notes, Todos, and Writing Automation

Beyond team plugins, pairing personal Rules, local MCP servers, and lightweight Skills produces huge day-to-day gains. Here is an actual working setup:

1. **Global Personal Rules (`~/.gemini/config/`)**
   - **Plan-before-edit gate**: require a concise `What · How · Why` plan and explicit approval before editing code.
   - **Code & prose standards**: enforce self-documenting code without inline comments and clear active-voice technical writing.
   - **Built-in English coaching**: automatically rewrite every non-English prompt into natural English before executing, blending daily engineering with continuous language practice.
2. **Personal Knowledge MCP Servers (Obsidian & Novi)**
   - Exposing a local Obsidian vault and note system (Novi) over MCP lets the agent read personal writing manuals and daily todo lists directly without manual copy-paste.
   - During the renewal of 20+ posts on this blog, the agent combined the repo's `CLAUDE.md` with the personal writing-style manual stored in Novi to enforce one consistent bar across every article.
3. **Custom Workflow Skills (`SKILL.md`)**
   - `todo-now`: reads today's todos, verifies cheap-to-check items, and outputs prioritized actionable vs. blocked tables.
   - `todo-sync`: verifies completed session work, checks off finished items, and regroups remaining tasks at wrap-up.
   - `careful-fix`: enforces one-by-one review fixes with plan and side-effect verification before each change.

Defining a custom skill takes just one clean `SKILL.md`:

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

- Writing a crisp `description` ensures Progressive Disclosure activates the skill at the exact moment a matching request arrives.

---

## 3. Coming from Claude Code: Side-by-Side Comparison

Engineers familiar with [Getting 200% Out of Claude Code (Parts 1–4)](/en/blog/claude-code-advanced-guide-1) will find nearly 1:1 equivalents in Antigravity:

| Dimension | Claude Code | Google Antigravity |
|-----------|-------------|--------------------|
| **Project Instructions** | `CLAUDE.md` | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` |
| **Reusable Workflows** | Skills (`SKILL.md`), Slash Commands | Skills (`SKILL.md`), built-in commands (`/plan`, `/boost`, `/learn`) |
| **Packaging & Distribution** | Claude Code Plugins, Marketplace | `plugin.json` bundles (Rules + Skills + Hooks + MCP + Agents), `agy plugin` |
| **External Integrations** | MCP (`claude mcp add`) | `mcp_config.json`, Marketplace partner plugins, MCP Apps (`ui://`) |
| **Lifecycle Automation** | Hooks (`PreToolUse`, `PostToolUse`) | Lifecycle Hooks (`hooks.json`) |
| **Parallelism & Teams** | Subagents, Agent Teams, Ultracode | Subagents, `/run-workflow` (Python), `/swarm` (shared board + worktrees) |
| **Surfaces** | Terminal CLI + IDE extensions + remote agents | `agy` CLI + parallel desktop App + IDE/extensions + Python SDK |

Existing Claude Code rules, skills, and MCP servers migrate cleanly into a personal Antigravity plugin under `~/.gemini/config/plugins/`, making adoption incremental rather than all-or-nothing.

---

## 4. Team Rollout Checklist and Operational Guardrails

- **Keep instruction files durable**: never log daily changelogs or session history inside `AGENTS.md` or `CLAUDE.md`—leave history to Git commits and reserve rule files for architecture, file maps, and durable constraints.
- **Protect the context window**: move infrequent procedures out of `always_on` rules into `SKILL.md` files so Progressive Disclosure keeps baseline context lean.
- **Externalize secrets**: never commit plaintext API tokens inside `.agents/mcp_config.json`; use OAuth flows or environment variable bindings.
- **Keep Hooks fast**: because lifecycle Hooks execute synchronously, restrict them to sub-second checks (formatters, path guards, command filters) rather than full builds.

---

## Recap

Antigravity's real multiplier is encoding how you and your team work into a clean customization layer:

- **Five pillars (§1)**: separate team standards (`.agents/`) from personal habits (`~/.gemini/config/`) and rely on Progressive Disclosure to prevent context bloat.
- **Plugins & personal workflow (§2)**: adopt Marketplace plugins (Notion, GitHub, Linear, Figma) for team tools and combine personal Rules, note MCPs, and lightweight Skills for daily leverage.
- **Migration & hygiene (§3–§4)**: reuse Claude Code mental models and assets smoothly while maintaining durable rule files, externalized secrets, and fast synchronous Hooks.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **Progressive Disclosure** | Loading only skill/rule names and descriptions upfront and reading full instructions only when activated |
| **Plugin (`plugin.json`)** | Self-contained Antigravity bundle packaging Rules, Skills, Hooks, MCP servers, and custom agents |
| **MCP (Model Context Protocol)** | Open standard connecting AI agents to external tools, databases, and APIs |
| **MCP Apps (`ui://`)** | Specification allowing MCP tools to render interactive HTML UI widgets inline inside the agent interface |
| **Lifecycle Hook (`hooks.json`)** | Synchronous script triggered around agent lifecycle events and tool calls for validation, guarding, or logging |

### Related Guides and Official References

- [Google Antigravity (Neon) Practical Guide (1) — Gemini 4 Models, Orchestrator, and Multi-Agent Execution](/en/blog/antigravity-neon-guide-1)
- [Getting 200% Out of Claude Code (1) — Memory, Skills, and Hooks](/en/blog/claude-code-advanced-guide-1)
- [Getting 200% Out of Claude Code (2) — Plugins, MCP, and IDE Integration](/en/blog/claude-code-advanced-guide-2)
- [Google Antigravity Documentation](https://antigravity.google/docs/)
- [Antigravity Plugins & Customizations](https://antigravity.google/docs/plugins)
- [Model Context Protocol Specification](https://modelcontextprotocol.io/)
