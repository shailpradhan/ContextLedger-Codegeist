# AGENTS.md — ContextLedger

Instructions for AI coding agents (GitHub Copilot, Antigravity, others). Read this first. Full design: `document/DESIGN.md`.

## Project

ContextLedger is an Atlassian Forge app for the Codegeist 2026 hackathon (category: Apps for Software Teams). When a Jira requirement changes, it finds affected Jira issues and Confluence pages, produces an impact report with cited evidence via a Rovo agent, and, only after human approval, updates Jira.

MVP workflow: requirement change → related work and docs → cited impact report → human approval → Jira actions.

## Hard constraints

- Forge and Rovo only. No external servers, external LLM APIs, vector databases or hosting.
- Jira issue panel uses **UI Kit**, not Custom UI.
- The Rovo agent may only **read and recommend**. All Jira writes happen in a separate `apply` action, and only for items the user explicitly approved.
- Run reads and writes **as the user** so the app never exposes content they cannot see.
- Keep it small. Do not add features outside `document/DESIGN.md` section 2 (MVP scope). Non-goals include a knowledge graph UI, vector search, Teamwork Graph and MCP.

## Domain conventions

- Requirement issues carry the Jira label `requirement`.
- Decision pages in Confluence carry the label `decision` (template: context, decision, alternatives, owner).
- Related work is found via issue links first, then JQL text search; related docs via Confluence CQL.
- Every claim in an impact report must cite a real issue key or page ID returned by a read action. Citations are validated in code before the report is shown. Never fabricate keys, page IDs or URLs.
- Approved actions supported: add comment, create follow-up task, update labels and description.

## Forge guardrails (important: this is the developer's first Forge app)

- **Do not guess** `manifest.yml` syntax, module types, permission scopes, product event names or Rovo agent/action definitions. If unsure, check the official Atlassian Forge documentation or ask me.
- Prefer the simplest module that works. When using a Forge module or API for the first time, explain briefly what it is and why it is needed.
- Request the minimum scopes required. After changing scopes in the manifest, remind me that a re-deploy and `forge install --upgrade` are needed.
- Mind Forge runtime limits: long analysis steps should run asynchronously, not in one synchronous function call. Check the current limits in the docs.
- Never commit secrets, tokens or site credentials. Use Forge environment variables for configuration.

## Code style

- Vanilla, idiomatic JavaScript throughout (ES modules in `src/` and `.jsx` for `@forge/react` UI Kit, matching the Forge template scaffold and `AGENTS.md`). Add verbose comments so an intermediate JavaScript developer with limited Forge experience can follow the code.
- Keep resolvers and actions small, with one responsibility each (`findRelatedIssues`, `findRelatedDocs`, `proposeChanges`, `applyApprovedChanges`).
- Validate all model output against a schema before use; treat it as untrusted input.
- Log a trace record per analysis run (inputs, retrieved items, report, approvals, action results, duration).
- Add or update tests for retrieval, citation validation and the apply action whenever you change them.

## How to work with me

- Work in small steps: one component at a time, then stop so I can run and verify it.
- Before large changes, state the plan and the files you will touch.
- If a requirement is ambiguous or conflicts with this file or `document/DESIGN.md`, ask rather than assume.
- Flag anything you could not verify instead of presenting it as fact.

## Open questions (do not treat as settled)

- (Demo site provisioned — verify Rovo access after deploy/install) Rovo is not available on a standard free developer site, so development uses a **Forge demo site** (`forge site provision`, then `forge deploy` and `forge install --demo-site`). Confirm Rovo availability once the starter app is deployed and installed.
- Exact way Forge actions are declared for Rovo agents and receive user context.
- Trigger event names and how to filter by the `requirement` label.
- Final deadline and judging criteria (confirm on the Devpost page).

## Cut lines if time runs short (in order)

1. Drop the automatic trigger; keep the manual "Analyze impact" button.
2. Drop label and description updates; keep comments and task creation.