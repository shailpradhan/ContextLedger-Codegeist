# ContextLedger

**Trace requirement changes across Jira & Confluence with Rovo. Citation-verified impact reports, human-approved updates, full undo, and zero external servers.**

> Built for **Atlassian Codegeist 2026** — *Apps for Software Teams* (targeting the *Best Rovo / Assignable Agents* bonus prize)

> - **Privacy policy:** [PRIVACY.md](PRIVACY.md)
> - **Detailed technical design:** [PROJECT_DETAILS.md](PROJECT_DETAILS.md) (incl. [IDF term ranking](PROJECT_DETAILS.md#3-retrieval--deterministic-idf-search-term-ranking))
> - **Original MVP design doc:** [DESIGN.md](DESIGN.md)

---

## Why ContextLedger?

When a requirement changes in Jira — for example, switching API authentication from **JWT** to **OAuth 2.0** — downstream middleware tasks, SDK tickets, API docs, and architecture decision pages silently drift out of sync.

Teams need two things at once:
1. **Accurate cross-product context** without hand-tuned keyword stop-lists or leaking hidden content.
2. **Trustworthy AI recommendations** where every claim is backed by a verified quote and **nothing is written to Jira until a human clicks Apply**.

ContextLedger runs **100% on Atlassian Forge** (`Runs on Atlassian` architecture) — no external servers, no vector databases, no third-party LLM APIs.

---

## Key Features

- **Deterministic IDF Search-Term Ranking ([`src/services/termRanking.js`](src/services/termRanking.js)):** Counts project-wide document frequency via `POST /rest/api/3/search/approximate-count` (cached for 6 hours in Forge KVS), boosts changed terms, quoted phrases, acronyms/mixed-case/digits/hyphens, and summary hits, and flags generic high-DF terms without a domain stop-list.
- **Parallel Jira & Confluence Retrieval (`asUser()`):** Fetches Jira issue links + OR-joined JQL (`POST /rest/api/3/search/jql`) in parallel with Confluence CQL (`GET /wiki/rest/api/search`, prioritizing `decision`-labeled pages), stripping highlight markers and gracefully showing a `confluence_unavailable` warning if Confluence fails.
- **Read/Report-Only Rovo Agent ([`prompts/impact-analyst.txt`](prompts/impact-analyst.txt), [`src/rovoActions.js`](src/rovoActions.js)):** Launched from the issue panel via `@forge/bridge` (`rovo.isEnabled()` / `rovo.open()`). The agent only has two non-Jira-writing actions:
  - `get-impact-context` (`GET`) — reads the stored candidate snapshot (bounded to 50 KB, scoped to the run owner).
  - `submit-impact-report` (`CREATE`) — validates the structured JSON report against strict schema and citation checks.
- **Live Citation & Quote Verification:** Every cited Jira issue (`GET /rest/api/3/issue/{key}?fields=summary`) and Confluence page (`GET /wiki/rest/api/content/{id}`, no body expansion) is re-checked as the signed-in user:
  - `200` → visible; `403`/`404` → dropped as invalid; `429`/`5xx` → retried once, then dropped as `unverifiable` (counted separately).
  - Quotes must be `<= 200` chars and match the stored candidate text (case-insensitive, collapsed whitespace).
  - `unrelated` items are excluded from the review screen; `thinEvidence` triggers an explicit warning.
- **Human-in-the-Loop Approval Gate & Proposal Isolation:**
  - Rovo proposals are stored per run (`proposal:<issueKey>:<runId>`) with a deterministic SHA-256 `proposalHash` — never overwriting `:latest` while a user ticks checkboxes.
  - Strict proposal type mapping rejects unknown action types. Risky text changes (`updateDescription`) default to **unchecked** and are tagged `changes text`.
  - Jira writes (`comment`, `createTask`, `addLabel`, `updateDescription`) happen **exclusively** inside the panel's `applyApprovedChanges` resolver after verifying the displayed `runId` and `proposalHash`.
- **Automatic Fallback & Cancellation:** If Rovo is disabled or fails to open, ContextLedger automatically runs the deterministic Jira fallback on a `@forge/events` async queue (`src/consumer.js`, tagged **Basic**). If Rovo doesn't respond within 5 minutes (`agent_timeout`), users can click **Retry** or **Generate basic report**. Cancelling stops both `running` and `awaiting_agent` runs while preserving retrieved candidates.
- **Audit Trail, Run History & Undo:** Stores up to 50 runs per issue (automatically pruning older runs and their `runref` lookup entries), exposes copyable JSON traces via UI Kit `CodeBlock`, and supports per-action **Undo** and **Undo all applied** (with delete → close/comment fallback if deleting a created task is restricted).

---

## Architecture

```mermaid
flowchart LR
  User["Jira User"] --> Panel["Jira Issue Panel\n(@forge/react UI Kit)"]
  Panel --> Resolver["Panel Resolvers\n(api.asUser)"]
  Resolver --> Jira["Jira Cloud REST v3\n(links, IDF counts, JQL)"]
  Resolver --> Conf["Confluence Cloud REST\n(decision-first CQL)"]
  Resolver --> KVS["Forge KVS\n(runs, runref, DF cache,\nper-run proposals, undo)"]
  Panel -- "rovo.open()" --> Rovo["Rovo Agent\nimpact-analyst"]
  Rovo -- "get-impact-context (GET)" --> Actions["src/rovoActions.js\n(live citation & quote checks)"]
  Rovo -- "submit-impact-report (CREATE)" --> Actions
  Actions --> KVS
  Actions -- "asUser HTTP 200 check" --> Jira
  Actions -- "asUser metadata check" --> Conf
  Resolver -- "Fallback queue" --> Consumer["@forge/events Consumer\nsrc/consumer.js (Basic)"]
  Consumer --> KVS
  Panel -- "Apply N actions\n(runId + proposalHash)" --> Jira
```

---

## Atlassian Products, Modules & Scopes

| Product / Capability | Role in ContextLedger |
| --- | --- |
| **Atlassian Forge** | Runtime (`nodejs24.x`, `arm64`, `256 MB`), `@forge/react` UI Kit, `@forge/resolver`, `@forge/kvs`, `@forge/events`. Zero external servers. |
| **Jira Cloud** | Issue panel host, requirement & candidate reads, IDF counts, JQL retrieval, live citation checks, and approved-only writes/undo. |
| **Confluence Cloud** | Parallel CQL retrieval (`decision` pages first) and v1 content metadata verification (`GET /wiki/rest/api/content/{id}`). |
| **Atlassian Rovo** | `impact-analyst` agent performing candidate classification, outdated doc/conflicting decision flagging, and evidence-backed action proposals. |

### Manifest Modules ([`manifest.yml`](manifest.yml))
- `jira:issuePanel` (`contextledger-hello-world-issue-panel`, `render: native`, UI Kit)
- `rovo:agent` (`impact-analyst`, prompt resource `resource:agent-prompts;impact-analyst.txt`)
- `action` — **only** `get-impact-context` (`GET`) and `submit-impact-report` (`CREATE`) *(no Jira-write actions)*
- `consumer` (`impact-analysis-consumer`, queue `impact-analysis-queue`)
- `function` (`resolver`, `analysis-consumer`, `rovo-get-context`, `rovo-submit-report`)
- `resources` (`main` → `src/frontend/index.jsx`, `agent-prompts` → `prompts`)

### Permissions Scopes
| Scope | Why it's needed |
| --- | --- |
| `read:jira-work` | Read issue metadata, links, IDF counts, JQL results, and re-verify cited issues as the user. |
| `write:jira-work` | Execute approved Apply actions, Add label (`requirement`), and Undo — panel resolvers only. |
| `storage:app` | Store run records, `runref` lookups, DF cache (6h TTL), proposals, and undo snapshots in Forge KVS. |
| `search:confluence` | Search Confluence pages via CQL (`GET /wiki/rest/api/search`) as the user. |
| `read:confluence-content.summary` | Re-verify cited Confluence pages (`GET /wiki/rest/api/content/{id}`, no body expansion) as the user. |
| `read:chat:rovo` | Allow the bundled Rovo agent to discover and invoke its two read/report actions. |

---

## Judge Testing Instructions

**Credentials:** None needed — install on your own Atlassian Cloud test site with Jira Cloud, Confluence Cloud, and Rovo Chat enabled. Use a test project since **Apply** writes to Jira (**Undo** reverses it).

### 1. Install
1. Open `[INSTALL LINK]` and choose your site (select Jira and Confluence if prompted).
2. Accept the 6 permissions listed above.
3. Open any Jira issue and expand the **ContextLedger** panel.

### 2. Create Test Data

#### Option A — Automated demo dataset

For the full 15-issue / 5-page scenario, create an empty test Jira project and Confluence space, then configure your own `.env` using [`.env.example`](.env.example). This optional seed script requires an Atlassian API token.

```powershell
Copy-Item .env.example .env  # Only if .env does not already exist
# Fill in .env before running these commands.
node --env-file=.env scripts/seed.js --check
node --env-file=.env scripts/seed.js --apply
```

Review the plan and type `yes` to create the seeded items. See [Demo Data Seed & Reset Script](#demo-data-seed--reset-script) for setup and cleanup details.

#### Option B — Quick manual test data (~2 min)
- **Jira (4 issues in a test project):**
  1. `"Authenticate with OAuth 2.0 (replacing JWT)"` — add label `requirement`, description `"Replace JWT bearer-token authentication with OAuth 2.0 for all API requests"`.
  2. `"Update JWT token verification middleware"` — link to (1) with `relates to`.
  3. `"Refresh JWT tokens every 15 minutes"` — unlinked.
  4. `"Add CSV export for settlements"` — unrelated.
- **Confluence (optional, 2 pages):**
  1. `"ADR-003: Use JWT"` — add label `decision` (include context, decision `"Use JWT"`, and owner).
  2. `"Security Guide"` — describe login using a signed JWT.

### 3. Run, Review, Apply & Undo
1. Open the requirement issue and expand **ContextLedger** (if missing the `requirement` label, click **Add label**).
2. *(Optional)* Click **Refresh results** first to inspect ranked search terms, related Jira issues, and Confluence pages up front.
3. Click **Analyze with Rovo**. Retrieval runs right away, the panel shows **Waiting for Rovo agent** (click **1 Retrieve** in the progress line to inspect candidates anytime), and Rovo Chat opens **ContextLedger Impact Analyst** with a prefilled prompt. Send it if it isn't sent automatically.
4. When the panel switches to **Review and approve** (tagged **Rovo** with citation verification counts), confirm nothing changed in Jira yet.
5. Expand **View evidence** on any issue, outdated doc, conflicting decision, or proposed action to inspect the quoted snippet and citation tag.
6. Safe actions start checked; risky text-changing actions (`changes text`) start unchecked. Click **Apply N actions** (or **Reject all** to write nothing).
7. Verify the changes in Jira, then test **Undo** (or **Undo all applied**) and open the **History** tab to inspect saved runs and copy a JSON trace.

### 4. Fallbacks & Troubleshooting
- **Rovo disabled / failed to open:** ContextLedger automatically falls back to the **Basic** (deterministic Jira-only) report. If Rovo doesn't respond within 5 minutes, click **Generate basic report**.
- **Rovo opens generic chat:** Open **Browse agents**, pick **ContextLedger Impact Analyst**, and send the prefilled prompt (or use **Generate basic report**).
- **Confluence unavailable / empty:** Jira results still display alongside a `confluence_unavailable` notice. Verify Confluence is enabled on your site and you have permission to view the space.

---

## Demo Data Seed & Reset Script

[`scripts/seed.js`](scripts/seed.js) inspects, seeds, and resets a synthetic demo dataset (15 Jira issues and 5 Confluence pages matching [`DESIGN.md`](DESIGN.md)) using **Node.js built-ins only** (no extra npm packages). Every created item carries the `ctx-seed` label (plus a unique `ctx-seed-<id>` marker for idempotency).

### Required Environment Variables
Create the Jira project and Confluence space first, then generate an Atlassian API token at `https://id.atlassian.com/manage-profile/security/api-tokens`. Set:
- `ATLASSIAN_SITE` (e.g. `https://one-atlas-opws.atlassian.net`)
- `ATLASSIAN_EMAIL`
- `ATLASSIAN_API_TOKEN` *(never logged, written to disk, or committed)*
- `JIRA_PROJECT_KEY` (must already exist before `--apply`)
- `CONFLUENCE_SPACE_KEY` (must already exist before `--apply`)

### Commands

**PowerShell:**
```powershell
$env:ATLASSIAN_SITE="https://one-atlas-opws.atlassian.net"
$env:ATLASSIAN_EMAIL="you@example.com"
$env:ATLASSIAN_API_TOKEN="<token>"
$env:JIRA_PROJECT_KEY="PAY"
$env:CONFLUENCE_SPACE_KEY="PAY"

node scripts/seed.js --check   # Read-only inspection (default)
node scripts/seed.js --apply   # Prints plan, waits for "yes", creates missing ctx-seed items
node scripts/seed.js --reset   # Prints plan, waits for "yes", deletes ONLY ctx-seed items
```

**Bash:**
```bash
export ATLASSIAN_SITE="https://one-atlas-opws.atlassian.net"
export ATLASSIAN_EMAIL="you@example.com"
export ATLASSIAN_API_TOKEN="<token>"
export JIRA_PROJECT_KEY="PAY"
export CONFLUENCE_SPACE_KEY="PAY"

node scripts/seed.js --check   # Read-only inspection (default)
node scripts/seed.js --apply   # Prints plan, waits for "yes", creates missing ctx-seed items
node scripts/seed.js --reset   # Prints plan, waits for "yes", deletes ONLY ctx-seed items
```

*(If you store those variables in a local `.env` file, pass Node's built-in flag: `node --env-file=.env scripts/seed.js --check` — and make sure `.env` is ignored by git.)*

### Generated Files (Ignored by Git)
Running `--apply` writes:
- `scripts/seed-map.json` — maps fixture IDs (`req-1`, `aff-1`, `page-decision-1`, etc.) to real Jira issue keys and Confluence page IDs.
- `scripts/seed-expected.json` — ground-truth expected keys/IDs for evaluation runs.

---

## Local Development, Testing & Deployment

```powershell
npm install
npm test          # Runs Node test runner (79/79 unit tests across 19 suites)
npm run lint      # ESLint across src/
forge lint        # Validates manifest.yml, modules, and scopes

# Deploy & upgrade (required whenever manifest.yml scopes change)
forge deploy --non-interactive -e development --approve MAJOR_VERSION_RULE
forge install --non-interactive --upgrade --site <your-site-url> --product jira --environment development

# Live backend/frontend hot-reload (redeploy first if manifest.yml or prompts/ changed)
forge tunnel
forge logs -e development --since 15m
```

---

## Project Structure

```text
├── manifest.yml                 # Forge modules, scopes, runtime, prompt resource
├── PRIVACY.md                   # Privacy policy matching codebase behavior
├── prompts/
│   └── impact-analyst.txt       # Rovo agent system prompt
├── scripts/
│   └── seed.js                  # Zero-dependency idempotent seed / reset script
├── src/
│   ├── index.js                 # Resolver entry point
│   ├── consumer.js              # @forge/events deterministic fallback consumer
│   ├── confluencePages.js       # Confluence CQL retrieval & mapping
│   ├── rovoActions.js           # Rovo action handlers & citation validation
│   ├── resolvers/
│   │   └── index.js             # Panel resolvers (17 endpoints, asUser)
│   ├── services/
│   │   ├── termRanking.js       # Deterministic IDF term ranking & DF cache
│   │   ├── jiraIssues.js        # Retrieval, runs, Apply/Undo, timeouts
│   │   └── runStore.js          # KVS persistence, UUID runId, runref, pruning
│   └── frontend/
│       ├── index.jsx            # Main panel, Rovo bridge launch, polling
│       ├── styles.js            # Shared xcss styles & on-read report normalizer
│       └── components/          # UI Kit views (Ready, Loading, Review, Applied, History, Error)
└── test/                        # Unit tests (node:test + node:assert)
```

---

## Security & Privacy

- **Zero external egress:** No `fetch()` calls to third-party servers, no analytics, no external LLM keys.
- **Permission-safe reads:** Every Jira and Confluence read uses `api.asUser()` — zero `asApp()` calls.
- **Strict run ownership:** Rovo actions verify both `runref:<runId>` issue-key integrity and caller `accountId` equality.
- **Read-only agent boundary:** No Jira write, label, comment, apply, or undo action is exposed to Rovo.
- **Safe logging:** Operational logs record IDs, counts, HTTP status codes, timings, and payload key names — never full issue/page bodies or credentials.

See [PRIVACY.md](PRIVACY.md) for full details. Contact: `shail.pradhan@icloud.com`.

---

## Known Limits & Next Steps

- **Outdated docs & conflicting decisions** are flagged on the **Rovo** path; the deterministic **Basic** fallback currently performs Jira-only classification (`outdatedDocs` and `conflictingDecisions` are empty on Basic runs).
- **Manual run trigger:** Analyses are currently started from the Jira issue panel (`product:trigger` auto-analysis on Jira edits is planned next, reading `change:<issueKey>` records already supported by the UI).
- **Confluence metadata endpoint:** Live citation re-checks use Confluence REST API v1 `GET /wiki/rest/api/content/{id}` (without body expansion) to stay within the `read:confluence-content.summary` scope.
