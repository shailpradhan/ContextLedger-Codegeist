# ContextLedger — MVP Design Document

Atlassian Codegeist 2026 · Apps for Software Teams · Draft v1 · 11 Dec 2026

## 1. Goal

When a requirement changes in Jira, ContextLedger finds the work and documentation that the change affects, explains the impact with cited evidence, and, after a human approves, updates Jira.

**One-line pitch:** Rovo already answers "what do we know?"; ContextLedger answers "what does this change break, and what should we do about it?"

**Target user:** engineering managers and tech leads on Jira + Confluence teams of 10–50 people.

## 2. Scope

**In the MVP**

- One workflow: requirement change → related Jira work and Confluence docs → impact report with citations → human approval → Jira actions.
- Entry points: an automatic trigger that flags a changed requirement, and a manual "Analyze impact" button on the issue.
- A Rovo agent that performs the analysis through Forge actions.
- Approved actions: add comments, create follow-up tasks, update labels and description.
- A lightweight evaluation: a trace per run, citation validation, and five seeded test scenarios.

**Non-goals (roadmap only)**

- Interactive knowledge graph UI, full decision-history tracking, and a general Q&A memory feature.
- External LLMs, external hosting, vector search, Teamwork Graph, and an MCP server.
- Cross-project or cross-site analysis.

## 3. Demo scenario

A product manager changes the requirement issue PAY-12 from "Authenticate with JWT" to "Authenticate with OAuth 2.0".

1. The trigger sees the change and marks PAY-12 as "impact analysis pending".
2. The user clicks **Analyze impact** (or asks the Rovo agent).
3. The agent finds the linked and related issues and the Confluence pages that mention the old approach, including the original decision page.
4. It produces a report: affected issues, outdated docs, the conflicting prior decision, and proposed actions, each citing issue keys or page titles.
5. The user approves some or all proposed actions.
6. The app executes them and records the outcome.

## 4. Architecture

Everything runs on Forge and Rovo, with no external services.

| Component | Purpose |
| --- | --- |
| Jira issue panel (UI Kit) | "Analyze impact" button, report view, approve/reject checkboxes |
| Product event trigger (issue updated) | Detects description changes on issues labeled `requirement`; flags the issue |
| Rovo agent with Forge actions | Reasons over retrieved evidence and drafts the report |
| Read actions | Find related issues (JQL and issue links), find related docs (Confluence CQL), fetch decision pages |
| Propose action | Stores a structured proposal with its citations |
| Apply action | Executes only the items the user approved |
| Forge storage | Analysis runs, proposals, approval status, traces |

I recommend UI Kit over Custom UI because it is much faster to build, and nothing in the MVP needs a graph visualization.

## 5. Data flow and approval gate

1. **Trigger or button** passes the requirement issue key to the workflow.
2. **Retrieval (deterministic):** read actions gather candidates from issue links, JQL text searches and Confluence CQL searches using key terms from the old and new requirement text.
3. **Analysis (Rovo agent):** the agent ranks candidates, classifies each as affected, possibly affected or unrelated, and drafts proposed actions.
4. **Validation (deterministic):** the propose action rejects any citation that does not resolve to a real issue or page the user can see.
5. **Approval (human):** the panel shows each proposed action with its evidence; nothing is written until the user approves.
6. **Execution:** the apply action performs approved items and logs success or failure.

The approval gate sits between steps 4 and 6, and the agent has no direct write access.

## 6. Conventions that make this tractable

- **Requirement issues** carry the label `requirement`.
- **Decision pages** in Confluence carry the label `decision` and follow a short template: context, decision, alternatives, owner.
- Related work is found through issue links first, then text search.

These conventions replace open-ended "decision extraction", which is too large for the time available.

## 7. Rovo agent rules

- Every claim in a report must cite an issue key or page ID returned by a read action.
- The agent may only recommend, never write; writing happens in the apply action after approval.
- The report uses a fixed structure: summary, affected items (with evidence), outdated docs, conflicting decisions, proposed actions.
- If evidence is thin, the agent says so instead of guessing.

## 8. Permissions and security

- Run reads and writes on behalf of the user so the app never exposes content they can't see.
- Scopes needed (verify exact names in the Forge docs): Jira read and write, Confluence read, and app storage.
- The apply action re-checks that each approved item still matches the stored proposal.

## 9. Evaluation

- Store a trace per run: inputs, retrieved items, report, approved items, action results, duration.
- Citation validity rate: the share of citations that resolve to real, visible items.
- Five seeded scenarios with known answers (affected issues, outdated pages, one distractor each); report found, missed and false-positive counts in a table in the README.

## 10. Demo environment

Nothing is set up yet, so this is Day 1 work.

- Free Atlassian developer site with Jira and Confluence, plus Rovo access (confirm availability on a dev site first).
- Jira project "Payments Platform" with about 15 issues: 3 truly affected by the JWT→OAuth change, 2 distractors that mention authentication but aren't affected, and the rest unrelated.
- Confluence space with 5 pages: the original JWT decision, an API spec, a security guide that is now outdated, and 2 unrelated pages.
- Generate the seed data with a script so it can be reset before the demo and before judging.

## 11. Risks and cut lines

| Risk | Mitigation |
| --- | --- |
| First Forge app, nothing set up | Finish a deployed hello-world by the end of Day 2; follow Atlassian's tutorials exactly |
| Rovo agent or actions behave unexpectedly | Build and test the read actions standalone from the panel first |
| Rovo unavailable on the dev site | Resolve on Day 1; this is the biggest assumption |
| Trigger filtering or timing issues | Cut line: drop the automatic trigger and ship the manual button only |
| Field-update writes take too long | Cut line: ship comments and task creation only |
| Hallucinated references | Citation validation in the propose action |

## 12. Timeline (about 2 hours a day, 11 days)

| Day | Deliverable |
| --- | --- |
| 1 | Dev site, Forge CLI, Rovo check, seed data script started |
| 2 | Hello-world Forge app deployed and installed; issue panel renders |
| 3 | Panel reads the requirement issue; related-issue retrieval (links + JQL) |
| 4 | Confluence retrieval (CQL, decision page lookup) |
| 5 | Rovo agent skeleton with read actions wired in |
| 6 | Structured report and citation validation; **checkpoint: is the core flow working?** |
| 7 | Approval UI and the propose/apply split |
| 8 | Write actions: comments, tasks, then label and description updates |
| 9 | Automatic trigger; traces and the five-scenario evaluation |
| 10 | Polish, README, install instructions, demo video |
| 11 | Buffer and Devpost submission, with time to spare before the deadline |

If Day 6 slips, apply the cut lines in the order listed above.

## 13. To verify before building

- Final deadline and judging criteria on the Devpost page.
- Whether Rovo agents can be developed and tested on a free developer site.
- How Forge actions are declared for Rovo agents and how they receive user context.
- Trigger event names and how to filter by label.
- What judges need to install and test the app, and what the submission requires (repo access, video, description).
