---
name: blog-renew
description: Use when renewing, archiving, or authoring KO/EN tech blog posts in rhcwlq89 to enforce writing rules, hero image visual QA, Mermaid/CLI formatting, link validation, and per-post commit discipline.
---

# Blog Renewal & Authoring Workflow

Follow this procedure for every post renewal, deprecation, or new post in this repository. Always consult `CLAUDE.md` as the source of truth for skeleton and hero image style details.

## 1. Triage & Plan (Before Editing)

1. Read both KO (`src/content/blog/<slug>.md`) and EN (`src/content/blog/en/<slug>.md`) versions if renewing.
2. Visually inspect the current `heroImage` via `read_file` before deciding whether to keep or regenerate it.
3. Decide **Renew vs. Archive**:
   - Durable backend/infra guides (AWS, Spring, DB, K8s, Docker, Terraform): renew in place and set `updatedDate`.
   - Fast-churning snapshots (older AI agent/plugin roundups): keep URL intact, add `Archived` to `tags` (triggers the automatic `ARCHIVED` badge via `HeroImage.astro`), add a top `> <strong>아카이브 안내 (Deprecated)</strong>:` / `> <strong>Archive Notice (Deprecated)</strong>:` banner linking to the newer replacement, and write a fresh post.
4. Share a concise **What / How / Why** plan and get explicit user approval before editing files.

## 2. Draft & Polish Rules (KO + EN Parity)

- **Skeleton**: `Frontmatter` (`pubDate` with timezone and strictly in the past so `check:links` publishes it; KO YAML list `tags:`; EN `lang: en` + inline `tags: [...]`) -> `## 서론 / Introduction` (3–5 short paragraphs; series nav + Part 2+ link to previous post) -> `## TL;DR` (3–5 short bullets, no undefined descriptive acronyms) -> numbered `## 1.`, `## 2.`, ... (max depth H3 `###`, zero H4 `####`) -> `## 정리 / Recap` -> `## 부록 / Appendix`.
- **Target density**: Aim for ~250–500 lines (5–7 min read). Fold long CLI/config recipes into `<details>` and cross-link existing deep-dive posts instead of duplicating them.
- **Korean prose**:
  - Active voice by default (`되다 -> 하다`, `되지 않는다 -> 하지 않는다`, `포함된다 -> 포함한다`; preserve verb stem).
  - Cap lines at ~200 chars; split long sentences cleanly.
  - Eliminate vague filler words (`등`, `관련`, `적절히`, `필요 시`).
  - No `→` step chains in prose (use numbered lists; tables and Mermaid only).
  - Use `<strong>...</strong>` before Korean particles after `)`, `"`, `'`, `]` to prevent Astro/remark bold-parser leaks.
  - Use `N.M절` in KO and `§N.M` in EN for plain-text section references.
  - Callouts use `> <strong>참고</strong>:` (never GFM `[!NOTE]`), one sentence per line.
- **Diagrams & Code**:
  - Every diagram uses `mermaid` (never ASCII box art in `text` blocks).
  - Avoid cyclic `stateDiagram-v2` with self-loops and long edge labels (labels overlap in Mermaid); use `flowchart LR` with short edge labels (≤ 18 chars) and add explicit `<br/>` breaks in Korean node labels longer than ~20 characters.
  - Self-documenting code with zero inline comments (`//`, `#`, `/* */`).
  - Copy-pasteable `bash` blocks with zero `#` comments (shebang allowed); put explanations in bullets below and use `<placeholder>` format.
- **Links**: KO links `/blog/<slug>`, EN links `/en/blog/<slug>` (never `/blog/en/<slug>`).

## 3. Hero Image Refresh & Visual QA

1. Keep the unified dark-navy **Tech-Infographic Poster** style (`3:2`, `1536x1024` prompt / `1248x832` output) unless the user requests an alternative.
2. Invoke `image-generator` with an explicit uppercase title (one highlighted keyword), recognizable official brand logo, and 4–6 short labeled tiles pulled straight from section headings.
3. Visually inspect every generated image via `read_file` to verify zero spelling errors and clean layout before accepting.
4. Convert `.jpg` to `.png` at `src/assets/...` using `sips -s format png` and verify `heroImage` relative paths (`../../assets/...` in KO, `../../../assets/...` in EN).

## 4. Automated Validation & Per-Post Commit

Run these checks before committing each post:

1. Writing-rule Python check (H4, bold parser bug, GFM alerts, ASCII diagrams, bash `#` comments, KO >200 chars, KO prose `→`, KO passive voice, vague fillers, missing image paths).
2. `npm run check:links` (verifies all KO/EN internal links and checks no unpublished future `pubDate`).
3. When layout/component files change, run `npm run build` as well.
4. Commit and push **each post individually** (KO + EN + hero image together).
