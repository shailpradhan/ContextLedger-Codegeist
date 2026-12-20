# ContextLedger — Project Details

## 1. Overview & Architecture

ContextLedger is an Atlassian Forge UI Kit app (`jira-issue-panel-ui-kit`, `v1.1.55-next.8`) rendered inside a Jira issue panel (`jira:issuePanel`). It detects requirement changes, retrieves related Jira issues using deterministic IDF-ranked search terms and direct issue links, runs multi-stage impact analysis asynchronously via `@forge/events` v2, and gates all Jira mutations behind an explicit human approval and state-checked undo workflow.

### Runtime & Manifest Configuration (`manifest.yml`)

- **App ID**: `ari:cloud:ecosystem::app/41096ee6-4dd1-40e1-a91c-313b18f648fb`
- **Runtime**: `nodejs24.x`, `256 MB` memory, `arm64` architecture
- **Modules**:
  - `jira:issuePanel` (`contextledger-hello-world-issue-panel`): native UI Kit panel (`render: native`, title `ContextLedger`) backed by resource `main` (`src/frontend/index.jsx`) and resolver function `resolver`.
  - `consumer` (`impact-analysis-consumer`): subscribed to queue `impact-analysis-queue`, routed to function `analysis-consumer`.
  - `function` (`resolver` -> `index.handler`; `analysis-consumer` -> `consumer.handler`).
- **Permissions / Scopes**:
  - `read:jira-work`
  - `write:jira-work`
  - `storage:app`

### Key Architectural Principles

1. **User-Scoped Jira Authorization (`api.asUser().requestJira`)**: All interactive Jira reads and writes execute inside `src/resolvers/index.js` using `api.asUser().requestJira(...)`, ensuring Jira's native issue and project permissions are enforced for the logged-in user.
2. **Pre-Queue Retrieval for Async Processing**: Background `@forge/events` v2 consumers have no interactive user session. Therefore, `startAnalysisRun` executes Jira retrieval (`findRelatedIssues`) synchronously as the logged-in user *before* enqueuing `{ body: { issueKey, runId } }` onto `impact-analysis-queue`. The consumer (`src/consumer.js`) never calls Jira directly; it reads and updates only the authorized snapshot persisted in Forge Key-Value Storage (`@forge/kvs`).
3. **Deterministic Analysis Without External LLMs**: Search term ranking (`src/services/termRanking.js`), candidate classification (`classifyRetrievedCandidates`), citation validation (`validateProposalCitations`), and action proposal generation (`buildDeterministicProposals`) are fully deterministic and backed by citations present in the retrieved snapshot.
4. **Native UI Kit Only**: Frontend views in `src/frontend/` use exclusively `@forge/react` components and `@forge/bridge` (`invoke`), styled via `xcss` tokens in `src/frontend/styles.js`.

---

## 2. Implemented Modules & File Structure

| Path | Role & Responsibilities |
| --- | --- |
| `manifest.yml` | Forge app manifest defining `jira:issuePanel`, `consumer` (`impact-analysis-queue`), `function` handlers, `resources`, `nodejs24.x` runtime, and `read:jira-work`, `write:jira-work`, `storage:app` scopes. |
| `package.json` | Package metadata, Forge/React dependencies (`@forge/api`, `@forge/bridge`, `@forge/events`, `@forge/kvs`, `@forge/react`, `@forge/resolver`, `react`), and scripts (`lint`, `test`). |
| `src/index.js` | Resolver entry point re-exporting `handler` from `./resolvers`. |
| `src/resolvers/index.js` | Defines all 14 `@forge/resolver` backend endpoints and binds `api.asUser().requestJira` for user-scoped Jira API access. |
| `src/consumer.js` | `@forge/events` v2 async queue consumer (`handler`, `processAnalysisRun`, `classifyRetrievedCandidates`, `validateProposalCitations`, `buildDeterministicProposals`, `checkCancelledRun`). |
| `src/services/termRanking.js` | Deterministic IDF search term pipeline (`normalizeText`, `tokenize`, `extractCandidates`, `countDocumentFrequencies`, `scoreCandidates`, `rankSearchTerms`, `buildJqlQuery`, `buildCqlQueries`). |
| `src/services/jiraIssues.js` | Jira REST v3 integration and run/approval/undo orchestration (`getIssueSummary`, `findRelatedIssues`, `addRequirementLabel`, `applyApprovedChanges`, `rejectProposal`, `startAnalysisRun`, `getRunStatus`, `cancelAnalysisRun`, `searchWithManualTerms`, `getIssueRunHistory`, `retryFailedAction`, `skipFailedAction`, `undoAppliedAction`, `undoAllApplied`, `extractAdfText`, `executeProposalAction`, `performSafeUndo`). |
| `src/services/runStore.js` | `@forge/kvs` persistence layer for 50-run history per issue, sequential run IDs (`r-0001`, ...), run records, change records, latest proposals, and per-action undo snapshots. |
| `src/frontend/index.jsx` | Root `App` component mounted with `ForgeReconciler.render`, managing `Impact`/`History` tabs, `getRunStatus` polling, screen transitions (Screens 1a/1b, 2, 3, 4, 5, 6), and clickable read-only progress-step state. |
| `src/frontend/styles.js` | Shared `xcss` style objects and pure UI helpers (`computeInlineDiff`, `normalizeReviewData`, `buildInitialActionSelections`, `deriveProgressState`, `normalizeSearchTerm`, `formatSearchTermChipText`, date/duration formatters). |
| `src/frontend/components/ProgressSteps.jsx` | Clickable 4-step progress line (`1 Retrieve › 2 Analyze › 3 Review › 4 Apply`) with read-only past-step banner and stale-version warning. |
| `src/frontend/components/RetrievalSection.jsx` | Step 1 retrieval UI: ranked search term chips, `fallback` lozenge, related Jira issues, Confluence page cards, hidden-results notice, and empty-state manual search editor. |
| `src/frontend/components/AnalyzeStageView.jsx` | Step 2 read-only view (`ANALYZED CANDIDATES`) displayed when clicking `✓ 2 Analyze` in the progress line. |
| `src/frontend/components/LoadingView.jsx` | Screen 3 async loading view with `ProgressBar`, 5-item stage checklist, slow-run retry prompt, `Cancel run` button, and skeleton placeholders. |
| `src/frontend/components/ReviewView.jsx` | Screen 2 approval gate: green summary card, 4 count tiles, `AFFECTED ISSUES`, `POSSIBLY AFFECTED`, `OUTDATED DOCS AND CONFLICTING DECISION`, collapsed evidence toggles, `PROPOSED ACTIONS` checklist, and Apply/Reject controls (plus `readOnly` mode). |
| `src/frontend/components/AppliedView.jsx` | Screen 4 applied results view: summary banner, per-action cards (`Undo`, `Retry`, `Skip`, Jira `Link`), expandable `Audit trail`, inline `Undo all applied` confirmation, and `Back to results`. |
| `src/frontend/components/FailureCard.jsx` | Screen 5 red failure card with friendly error copy, `Retry analysis`, `Show retrieval only`, and collapsed `View error details` (`code`, `runId`, time). |
| `src/frontend/components/HistoryTab.jsx` | Screen 6 History tab with `All`/`Applied`/`Failed` filter buttons, `Refresh`, 3 summary tiles, expandable `TRACE` cards, `Copy trace` JSON `CodeBlock`, `Re-run`, and `Open results`. |
| `test/jiraIssues.test.js` | 18 unit tests across 6 suites covering `extractAdfText`, `findRelatedIssues`, `getIssueSummary`, `applyApprovedChanges`/`rejectProposal`, async runs/manual search/retry/skip/undo, and `addRequirementLabel`. |
| `test/runStore.test.js` | 4 unit tests across 2 suites covering `runStore` 50-run cap/pruning and `processAnalysisRun` stage progression and cancellation. |
| `test/termRanking.test.js` | 14 unit tests across 7 suites covering constants, normalization/tokenization, IDF acceptance cases, 429/timeout resilience, KVS caching/TTL, determinism, and JQL/CQL builders. |

---

## 3. Retrieval & Deterministic IDF Search Term Ranking

### Step-by-Step Ranker Architecture (`src/services/termRanking.js`)

The search term ranker extracts and scores up to `MAX_RESULTS` (`5`) project-specific search terms without an external LLM or a domain stopword list. Every stage is deterministic so identical inputs and DF counts always produce identical ranked terms and queries.

#### Tuning Constants & Function Words

- `BOOST_CHANGED = 2.0`
- `BOOST_PHRASE = 2.0`
- `BOOST_SHAPE = 1.5`
- `BOOST_SUMMARY = 1.2`
- `CANDIDATE_CAP = 10`
- `MAX_RESULTS = 5`
- `MIN_SCORE = 0.5`
- `FALLBACK_MIN_COUNT = 2`
- `CACHE_TTL_MS = 6 * 60 * 60 * 1000` (6 hours)
- `MAX_PARALLEL_DF = 5`
- `DEFAULT_DF_TIMEOUT_MS = 3000` (3,000 ms)
- `DEFAULT_RATE_LIMIT_DELAY_MS = 250`, `MAX_RATE_LIMIT_DELAY_MS = 1000`
- `FUNCTION_WORDS`: fixed 16-word set of English function words (`a`, `an`, `the`, `for`, `of`, `to`, `in`, `on`, `and`, `or`, `with`, `is`, `are`, `be`, `this`, `that`). Domain words such as `create`, `new`, `update`, or `issue` are intentionally **not** in `FUNCTION_WORDS` because their specificity is measured dynamically via project IDF.

#### Step 1: Candidate Extraction (`normalizeText`, `tokenize`, `extractCandidates`)

1. **Text Coercion & Normalization (`normalizeText`)**:
   - Coerces plain strings or Jira Atlassian Document Format (ADF) objects/arrays into plain text via `coercePlainText`.
   - Converts markdown links/images (`[label](url)`) and Jira wiki links (`[label|https://...]`) to their readable `label`, and drops bare `[https://...]` links.
   - Strips standalone URLs (`http://`, `https://`, `www.`), HTML tags (`<...>`), Jira wiki macros (`{code:...}`, `{{...}}`), markdown syntax (fenced code markers, backticks, `#` headings, `>` blockquotes, `**`/`__`/`~~` emphasis), and Jira issue keys (`/\b[A-Z][A-Z0-9_]+-\d+\b/g`, e.g., `PAY-12`).
   - Preserves double quotes (`"..."`) so multi-word phrases remain intact for tokenization.
2. **Tokenization & Pre-Lowercase Shape Detection (`tokenize`, `detectTokenShapes`)**:
   - Extracts quoted phrases matching `/"([^"]+)"/g` first, trims leading/trailing `.` and `-`, skips entries without ASCII letters or shorter than 2 characters or in `FUNCTION_WORDS`, and lowercases them (`isPhrase: true`).
   - Extracts word/identifier tokens matching `/[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*/g` (allowing internal `-` and `.` only, never leading/trailing).
   - Drops numeric-only tokens (such as `2.0` or `123`) that contain no ASCII letters (`!/[a-zA-Z]/.test(rawToken)`).
   - Detects token shapes **before** lowercasing via `detectTokenShapes`:
     - `acronym`: `/^[A-Z]{2,6}$/` (e.g., `JWT`, `AI`, `UI`)
     - `mixedCase`: `/(?:[a-z][A-Z]|[A-Z]{2,}[a-z])/` (e.g., `OAuth`, `GraphQL`, while excluding normal capitalized words like `Migrate` or `Create`)
     - `hasDigitWithLetters`: contains both `[a-zA-Z]` and `\d` (e.g., `oauth2`, `v2-api`)
     - `hasHyphen`: contains `-` (e.g., `v2-api`, `rate-limit`)
   - Drops tokens shorter than 3 characters unless `shapes.acronym` is true (`rawToken.length < 3 && !shapes.acronym`).
   - Lowercases tokens, removes `FUNCTION_WORDS`, and deduplicates in first-seen order while OR-merging shape flags across repeated occurrences of the same term.
3. **Diffing & Priority Capping (`extractCandidates`)**:
   - When both `oldText` and `newText` are non-empty (`hasDiff`), tokenizes both and identifies `removed` tokens (in `oldText` but not `newText`) and `added` tokens (in `newText` but not `oldText`).
   - Collects up to `CANDIDATE_CAP` (`10`) unique candidates in strict priority order (enriching metadata flags if an already-added term reappears):
     1. Changed terms (`removed` tokens, then `added` tokens)
     2. Quoted phrases (summary phrases, then description phrases)
     3. Summary word tokens
     4. Description word tokens

#### Step 2: Project-Level Document Frequency Lookup (`countDocumentFrequencies`)

1. **KVS Cache Lookup & Sanitization**:
   - Resolves Forge KVS (`@forge/kvs`, unless `options.storage === null` disables caching).
   - Sanitizes keys via `buildCacheKey(projectKey, suffix)`: `` `df:${projectKey}:${suffix}`.replace(/[\s/\\]/g, '_') ``, using `__N` for total project issue count and each candidate's `term` string for per-term DF.
   - Treats an entry as a cache hit if `now - entry.ts >= 0 && now - entry.ts < CACHE_TTL_MS` (6 hours).
2. **Throttled Jira `approximate-count` Queries (`fetchApproximateCount`, `runWithConcurrency`)**:
   - For cache misses, executes `POST /rest/api/3/search/approximate-count` as the logged-in user (`api.asUser().requestJira`):
     - Total project issues `N`: JQL `project = "<safeProjectLiteral>"`
     - Candidate `df`: JQL `project = "<safeProjectLiteral>" AND text ~ "<escaped term>"` (or `text ~ "\"<escaped phrase>\""` for multi-word phrases containing whitespace, via `buildTextClause`).
   - Limits in-flight HTTP calls to `MAX_PARALLEL_DF = 5` via `runWithConcurrency`.
   - Enforces a per-call timeout of `DEFAULT_DF_TIMEOUT_MS = 3000` ms using `AbortController` + `Promise.race`.
   - On HTTP `429`, waits `getRetryDelayMs(response)` (parses `Retry-After` seconds clamped to `10`–`1000` ms, defaulting to `DEFAULT_RATE_LIMIT_DELAY_MS = 250` ms) and retries once.
   - Writes fresh `{ N, ts }` and `{ df, N, ts }` entries back to KVS best-effort.
3. **Failure Resilience**:
   - Never throws on HTTP errors, timeouts, missing `projectKey`, or KVS errors; failed terms record `df: null` and set `usedFallback: true` so downstream heuristic scoring still runs.

#### Step 3: IDF + Boost Scoring (`scoreCandidates`)

1. **Smoothed IDF Calculation**:
   - When `N` and `df` are valid non-negative numbers:
     - Normal terms: `idf = Math.max(0, Math.log((N + 1) / (df + 1)))`.
     - **Removed terms with `df === 0`**: retained rather than discarded and assigned the run's maximum observed IDF (`maxObservedIdf`, initialized to `Math.log(N + 1)`), ensuring outdated terms removed from a Jira requirement can still match older Confluence pages or comments.
   - When `N === null` or `df === null`: sets `usedFallback = true` and `effectiveIdf = null` (scoring falls back to the heuristic boost multiplier alone).
2. **Boost Multiplication & Generic Flagging**:
   - Computes `multiplier = changedFactor * phraseFactor * shapeFactor * summaryFactor`:
     - `changedFactor = BOOST_CHANGED` (`2.0`) if `changed` is `'added'` or `'removed'`, else `1`
     - `phraseFactor = BOOST_PHRASE` (`2.0`) if `isPhrase`, else `1`
     - `shapeFactor = BOOST_SHAPE` (`1.5`) if `hasShape`, else `1`
     - `summaryFactor = BOOST_SUMMARY` (`1.2`) if `inSummary`, else `1`
   - Computes `rawScore = effectiveIdf !== null ? effectiveIdf * multiplier : multiplier`, rounded to 2 decimal places (`score`).
   - Flags `generic: true` when `N >= 10 && df / N > 0.5`.
   - Sorts deterministically by `_rawScore` descending, then non-generic (`generic: false`) before `generic: true`, then `priorityIndex` ascending, then `term.localeCompare`.

#### Step 4: Selection & Query Building (`rankSearchTerms`, `buildJqlQuery`, `buildCqlQueries`)

1. **Term Selection (`rankSearchTerms`)**:
   - Filters `scored` for terms with `score >= MIN_SCORE` (`0.5`).
   - If at least `FALLBACK_MIN_COUNT` (`2`) terms clear `MIN_SCORE`, selects up to `MAX_RESULTS` (`5`) passing terms.
   - If fewer than 2 terms clear `MIN_SCORE` (e.g., an issue whose words are all high-DF generic verbs/nouns), falls back to the top `FALLBACK_MIN_COUNT` (`2`) scored terms and sets `usedFallback: true`.
2. **Worked Numeric Examples (verified against `test/termRanking.test.js`)**:
   - **Example A — `DESIGN-1` (`N = 14`, no diff)**:
     - Input summary: `"Create prototype for new video for overwatch"`.
     - `extractCandidates` drops `for` (`FUNCTION_WORDS`) and keeps `['create', 'prototype', 'new', 'video', 'overwatch']` (all in summary, no shapes/phrases/diff -> `multiplier = BOOST_SUMMARY = 1.2`).
     - With project DFs `{ create: 12, new: 13, overwatch: 1, video: 2, prototype: 3 }`:
       - `overwatch`: `df = 1`, `idf = ln(15 / 2) ≈ 2.0149`, `score = 2.0149 * 1.2 = 2.42` (`generic: false`)
       - `video`: `df = 2`, `idf = ln(15 / 3) ≈ 1.6094`, `score = 1.6094 * 1.2 = 1.93` (`generic: false`)
       - `prototype`: `df = 3`, `idf = ln(15 / 4) ≈ 1.3218`, `score = 1.3218 * 1.2 = 1.59` (`generic: false`)
       - `create`: `df = 12`, `idf = ln(15 / 13) ≈ 0.1431`, `score = 0.1431 * 1.2 = 0.17` (`generic: true`, `12/14 = 0.857 > 0.5`)
       - `new`: `df = 13`, `idf = ln(15 / 14) ≈ 0.0690`, `score = 0.0690 * 1.2 = 0.08` (`generic: true`, `13/14 = 0.929 > 0.5`)
     - Only `overwatch`, `video`, and `prototype` clear `MIN_SCORE = 0.5`, so `rankSearchTerms` selects `['overwatch', 'video', 'prototype']` (`usedFallback: false`), automatically filtering out `create` and `new`.
   - **Example B — `PAY-12` Requirement Diff (`N = 15`, `df('jwt') = 0`)**:
     - `oldText = "Authenticate with JWT"`, `newText = "Authenticate with OAuth 2.0"`, `summary = newText`.
     - `2.0` is dropped as numeric-only; `oauth` (`added`, `mixedCase`, `inSummary`) gets `multiplier = 2.0 * 1.5 * 1.2 = 3.6`; `jwt` (`removed`, `acronym`, not in new summary) gets `multiplier = 2.0 * 1.5 = 3.0`.
     - Because `jwt` is `removed` with `df === 0`, it receives `maxObservedIdf = ln(15 + 1) = ln(16) ≈ 2.7726`, ranking `jwt` and `oauth` at the top so legacy references are still searched.
3. **JQL & CQL Query Construction (`buildJqlQuery`, `buildCqlQueries`)**:
   - `buildUniqueTextClauses` places multi-word phrases first, then single terms, escaping `\` before `"` (`escapeJqlLiteral`) and wrapping whitespace phrases in inner escaped quotes (`text ~ "\"<phrase>\""`).
   - `buildJqlQuery` returns `project = "<projectKey>" AND key != "<issueKey>" AND (<OR-joined clauses>) ORDER BY updated DESC` (executed by `findRelatedIssues` with `maxResults: 20`).
   - `buildCqlQueries` returns `{ decisionCql: 'label = "decision" AND (<OR-joined clauses>)', fallbackCql: '<OR-joined clauses>' }` so Confluence decision-labeled pages can be queried first before falling back to unfiltered CQL.

### Jira Candidate Retrieval (`findRelatedIssues` in `src/services/jiraIssues.js`)

- Reads the source issue (`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,status,issuetype,issuelinks,project`).
- **Direct Links**: Collects `issuelinks` (`outwardIssue` / `inwardIssue`) independently of search terms, recording `direction` and explicit `relation` (`${issue.key} ${rawRelation}`).
- **JQL Search**: Runs `POST /rest/api/3/search/jql` (`MAX_JQL_RESULTS = 20`, requesting `summary`, `description`, `status`, `issuetype`, `labels`, `project`) when `jql` is non-empty. Overlapping keys are upgraded to `source: 'both'`.
- **Annotation**: Orders `both` -> `link` -> `jql`, sets `isOtherProject`, assigns `relevance` (`High` for `both`/`link`/2+ matched terms; `Medium` for 1 matched term; `Low` for 0 exact matches), computes `matchedTerms` and `whyMatched` (with 80-char `buildExcerpt`), and persists `trace:<safeIssueKey>:latest` in KVS. Confluence retrieval fields (`relatedPages: []`, `searchedPagesCount: 0`) are currently returned as placeholders alongside generated `cqlQueries`.

---

## 4. Async Run Lifecycle, History & Approval/Undo Gate

### 1. Starting a Run (`startAnalysisRun` in `src/services/jiraIssues.js`)

1. Calls `findRelatedIssues` synchronously as the logged-in user **before** queueing.
2. Generates a sequential run ID (`r-0001`, `r-0002`, ...) via `generateRunId`.
3. Builds an initial `runRecord` (`status: 'running'`, `stage: 'retrieving'`, `stageProgress: { done: 0, total: 4 }`) containing `inputs`, `termRanking`, `retrieved`, `relatedIssues`, `relatedPages`, `changeRecord`, `issueSnapshot`, and initial `User`/`System` events.
4. Persists the run record via `saveRunRecord` (recording `storageWarning: !saveOutcome.saved` if KVS fails).
5. Pushes `{ body: { issueKey: resolvedKey, runId } }` onto `new Queue({ key: 'impact-analysis-queue' })`. If queueing fails, updates the run to `status: 'failed'`, `stage: 'failed'`, `error.code: 'QUEUE_PUSH_FAILED'`.

### 2. Async Consumer Stages & Cancellation (`src/consumer.js`)

`handler(event)` delegates to `processAnalysisRun({ issueKey, runId })`. Before each stage transition (and inside `catch`), `checkCancelledRun` checks if `status === 'cancelled'` in KVS, halting cleanly while preserving already-stored retrieval results and skipping proposal persistence.

1. **`analyzing` (`stageProgress: { done: 1, total: 4 }`)**: Runs `classifyRetrievedCandidates`, classifying candidates into `'affected'`, `'possible'`, or `'unrelated'` based on `source` (`both`, blocking/depending `link`, `High` relevance) and matched term count.
2. **`validating` (`stageProgress: { done: 2, total: 4 }`)**: Runs `buildDeterministicProposals` (up to 3 `comment` actions for affected issues, 1 `createTask` in `projectKey`, 1 `addLabel` with `'impact-review'` on `possible[0] || affected[0]`, and 1 risky `updateDescription` with `risky: true, changesText: true` on `issueKey` when `changeRecord || affected.length > 0`) and `validateProposalCitations` against the authorized retrieved snapshot.
3. **`preparing` (`stageProgress: { done: 3, total: 4 }`)**: Constructs `report` and `proposalId = "prop-" + runId`, and writes `proposal:<safeIssueKey>:latest` (`status: 'pending'`).
4. **`done` (`stageProgress: { done: 4, total: 4 }`)**: Computes `durationMs`, sets `finishedAt`, and saves the final run record.

### 3. KVS Storage Schema (`src/services/runStore.js`)

All key segments are sanitized via `sanitizeKvsSegment` (replacing `[\s/\\]` with `_`). `MAX_RUNS_PER_ISSUE = 50`.

| KVS Key Pattern | Module | Contents & Lifecycle |
| --- | --- | --- |
| `run:<safeIssueKey>:<safeRunId>` | `runStore.js` | Full `createRunRecord` object (`inputs`, `termRanking`, `retrieved`, `analysisCandidates`, `report`, `citations`, `proposals`, `approved`, `proposed`, `actions`, `events`, `error`). |
| `runs:<safeIssueKey>` | `runStore.js` | Ordered array of up to 50 run IDs (newest first). Older runs beyond 50 are evicted from the index and deleted best-effort via `deleteKvsSafe`. |
| `proposal:<safeIssueKey>:latest` | `runStore.js` / `consumer.js` / `jiraIssues.js` | Latest proposal payload (`proposalId`, `runId`, `issueKey`, `status`: `'pending'` \| `'applied'` \| `'partially_applied'` \| `'rejected'`, `report`, `proposals`, `citations`, `actions`, `events`). |
| `change:<safeIssueKey>` | `runStore.js` / `jiraIssues.js` | Stored requirement diff (`oldText`, `newText`, `editedAt`, `editorName`). |
| `undo:<safeIssueKey>:<safeRunId>:<safeActionId>` | `runStore.js` / `jiraIssues.js` | Per-action undo snapshot (`actionId`, `type`, `target`, `createdId`, `previousValue`, `appliedValue`, `appliedAt`). |
| `trace:<safeIssueKey>:latest` | `jiraIssues.js` | Latest retrieval `runTrace` (`issueKey`, `projectKey`, `termRanking`, `jql`, `cqlQueries`, `candidateCount`, `ts`). |
| `df:<projectKey>:<suffix>` | `termRanking.js` | Cached approximate document frequency (`{ df, N, ts }` or `{ N, ts }` for `__N`) with 6-hour TTL. |

### 4. Approval Gate, Retry/Skip, Rejection & State-Checked Undo (`src/services/jiraIssues.js`)

- **Re-Verification (`applyApprovedChanges`)**: Re-reads `proposal:<safeIssueKey>:latest` from KVS, rejects if missing or `status === 'rejected'`, validates `proposalId` (if supplied), and verifies every ID in `approvedIds` exists in `storedProposal.proposals` **before** executing any Jira write. Executes each action via `executeProposalAction` as the logged-in user, stores undo snapshots (`saveUndoRecord`), and updates both `proposal:<safeIssueKey>:latest` (`applied` or `partially_applied`) and `runRecord`.
- **Rejection (`rejectProposal`)**: Marks `proposal:<safeIssueKey>:latest` as `status: 'rejected'` without writing to Jira and appends an audit event to the associated `runRecord`.
- **Retry / Skip (`retryFailedAction`, `skipFailedAction`)**:
  - `retryFailedAction`: Re-validates `actionId` against `proposal:<safeIssueKey>:latest`, re-executes `executeProposalAction`, saves an undo snapshot on success, and recalculates proposal status (`applied` when all actions are `done` or `skipped`, otherwise `partially_applied`).
  - `skipFailedAction`: Marks the action `status: 'skipped'` (`detail: 'Skipped by user'`, `error: null`) on `runRecord` and logs an audit event.
- **State-Checked Undo (`undoAppliedAction`, `undoAllApplied`, `performSafeUndo`)**:
  - Reads the stored undo snapshot (`getUndoRecord` or `action.undo`) and inspects live Jira state before mutating; if the item is missing or externally modified, blocks undo cleanly (`undoBlocked: true`, `undoBlockedReason`, `status` stays `'done'`).
  - **`comment`**: `GET /rest/api/3/issue/{target}/comment/{createdId}`, compares plain text against `appliedValue`; if unchanged, `DELETE`s the comment.
  - **`createTask`**: `GET /rest/api/3/issue/{createdId}?fields=summary,status`, verifies `summary === appliedValue`, and tries `DELETE /rest/api/3/issue/{createdId}`. If Jira returns **HTTP 403** (missing Delete Issues permission), falls back to `GET /rest/api/3/issue/{createdId}/transitions` to find a done/close/cancel/resolve transition and apply it via `POST .../transitions`; if no closing transition is available, posts an undo notice comment via `POST /rest/api/3/issue/{createdId}/comment`.
  - **`addLabel`**: `GET /rest/api/3/issue/{target}?fields=labels`, confirms applied labels are still present, and removes them via `PUT /rest/api/3/issue/{target}` (`update.labels: [{ remove }]`).
  - **`updateDescription`**: `GET /rest/api/3/issue/{target}?fields=description`, compares plain text to `appliedValue`, and restores `previousValue ?? null` via `PUT`.
  - **`undoAllApplied`**: Iterates sequentially over all `status === 'done'` actions in the run via `undoAppliedAction` and returns `undoneCount`, `blockedCount`, `results`, and `runRecord`.

---

## 5. UI Kit Panel Views (`src/frontend/`)

All frontend UI is built strictly with `@forge/react` components (`Box`, `Button`, `Checkbox`, `CodeBlock`, `Heading`, `Inline`, `Link`, `Lozenge`, `ProgressBar`, `SectionMessage`, `Spinner`, `Stack`, `Strong`, `Tab`, `TabList`, `TabPanel`, `Tabs`, `Tag`, `Text`, `Textfield`, `Tooltip`) and `xcss` styles from `src/frontend/styles.js`.

### Shared Panel Shell & Progress Line (`src/frontend/index.jsx`, `ProgressSteps.jsx`)

- **Top Brand Bar**: `Strong` ("ContextLedger") + grey `Tag` ("DEV") when `isDevelopment` is true.
- **Shared 2-Tab Bar (`Tabs` `id="contextledger-tabs"`)**: `Impact` (index `0`) and `History` (index `1`).
- **Issue Header**: `Heading as="h3"` (`issue.key`), `Lozenge` (`issue.status`), green `Tag` ("requirement") when labeled, and `issue.summary` (or inline word diff via `computeInlineDiff` during Screens 2, 3, and 4 when `activeChangeRecord` exists).
- **Clickable Progress Line (`ProgressSteps.jsx`)**: Renders `1 Retrieve › 2 Analyze › 3 Review › 4 Apply` using `deriveProgressState`. Completed steps render as clickable `Button`s (`✓ 1 Retrieve`, etc.) that set local `selectedStep` state to view read-only past steps:
  - Step 1: `RetrievalSection` (`readOnly`)
  - Step 2: `AnalyzeStageView` (`ANALYZED CANDIDATES` with `Affected`/`Possible`/`Unrelated` `Tag`s and collapsed evidence)
  - Step 3: `ReviewView` (`readOnly` with outcome `Tag`s `Done`/`Failed`/`Undone`/`Skipped`)
  - Step 4: `AppliedView` (`readOnly`)
  - When viewing a past step, renders a blue info bar with `Back to current step`, plus an amber notice (`"This run used an earlier version of the requirement."`) if `issueChangedAfterRun` is true.

### Panel Screens

| Screen | Component(s) | Key UI Elements & Behavior |
| --- | --- | --- |
| **Screen 1a** (Ready, labeled `requirement`) | `index.jsx`, `RetrievalSection.jsx` | Optional amber `Requirement changed` `Box` (`oldText` strikethrough, `newText` success text, editor & `formatEditedTime`), primary `Analyze impact` `Button`, `Refresh results` `Button`, and `RetrievalSection` (search term `Tag`s with optional `fallback` `Lozenge`, Jira issue cards, Confluence page cards). |
| **Screen 1b** (Missing `requirement` label) | `index.jsx`, `RetrievalSection.jsx` | Blue `SectionMessage` (`appearance="information"`, `"Not labeled as a requirement"`) with `Add label` `Button` (`addRequirementLabel`), default `Analyze impact` `Button` + grey `Manual mode` `Tag`, and `RetrievalSection`. |
| **Screen 2** (Review & Approve) | `ReviewView.jsx` | Green `Impact report` summary `Box` with verified citation count; 4 `metricTileStyle` `Box`es (`Affected`, `Possible`, `Outdated docs`, `Conflict`); `AFFECTED ISSUES` & `POSSIBLY AFFECTED` cards with collapsed `▶ View evidence` toggles; `OUTDATED DOCS AND CONFLICTING DECISION`; `PROPOSED ACTIONS` `Checkbox` list (safe actions pre-checked, `risky`/`changesText` actions unchecked with yellow `changes text` `Tag`); green Apply bar (`Apply N actions` + `Reject all`). |
| **Screen 3** (Async Loading) | `LoadingView.jsx` | Polls `getRunStatus` every `2500` ms (`POLL_INTERVAL_MS`). Blue `Analyzing impact` `Box` (`Step 2 of 4`), `ProgressBar`, 5-step checklist, slow-run warning + `Retry` after `SLOW_POLL_THRESHOLD = 12` polls, `Cancel run` `Button`, and 3 skeleton cards. |
| **Screen 4** (Applied & Undo) | `AppliedView.jsx` | Green/amber/red summary banner; per-action `RESULTS` cards with `Done`/`Failed`/`Undone`/`Skipped` `Tag`s, `Undo` + Jira `Link` for `done` actions, `Retry` + `Skip` for `failed` actions; expandable `Audit trail` (open by default) with `View full trace in History`; inline amber `Undo all applied` confirmation `Box`; and `Back to results`. |
| **Screen 5** (Failure, Hidden & Empty States) | `FailureCard.jsx`, `RetrievalSection.jsx` | Red `FailureCard` (`"Analysis couldn't finish"`) with special messaging for `AGENT_UNAVAILABLE`/`AGENT_NOT_ENABLED` and `RATE_LIMIT`/`RATE_LIMITED`, `Retry analysis` & `Show retrieval only` buttons, collapsed `▶ View error details` (`code`, `runId`, clock time), keeping `RetrievalSection` below. `RetrievalSection` also displays `"Some results are hidden"` when `hiddenCount > 0`, and `"No related items found"` with removable `Tag` chips, `+ Add term` `Textfield`, and `Search again`. |
| **Screen 6** (History Tab) | `HistoryTab.jsx` | `All` / `Applied` / `Failed` filter `Button`s + `Refresh`; 3 `metricTileStyle` tiles (`Runs`, `Applied`, `Failed`); expandable run trace cards (`TRACE` summary, `Re-run`, `Copy trace` toggling a JSON `CodeBlock`, `Open results`). Auto-expands `highlightedRunId` when navigated from Screen 4. |

---

## 6. Resolvers API Reference (`src/resolvers/index.js`)

All **14** resolvers extract `issueKey` from `req.payload?.issueKey || req.context?.extension?.issue?.key` via `resolveIssueKey(req)` and, where Jira REST calls are required, invoke `api.asUser().requestJira(...)`.

| Resolver | Payload Inputs | Behavior & Return Shape |
| --- | --- | --- |
| `getIssueSummary` | `{ issueKey? }` | Fetches Jira issue fields (`summary`, `description`, `labels`, `status`, `issuetype`, `issuelinks`, `project`), reads KVS (`change`, `proposal`, `activeRun`, `latestRun`), omits raw `issuelinks`, and returns `{ key, summary, descriptionText, labels, hasRequirementLabel, status, issueType, projectKey, isDevelopment, changeRecord, pendingReview, activeRun, latestRun }`. |
| `findRelatedIssues` | `{ issueKey?, oldText?, newText?, previousText?, manualTerms? }` | Runs `rankSearchTerms` (or uses `manualTerms`), queries `POST /rest/api/3/search/jql`, merges `issuelinks`, stores `trace:<safeIssueKey>:latest`, and returns `{ issue, searchTerms, termRanking, runTrace, relatedIssues, relatedPages, searchedPagesCount, changeRecord }`. |
| `startAnalysisRun` | `{ issueKey?, oldText?, newText?, previousText?, manualTerms?, trigger? }` | Executes `findRelatedIssues` as the logged-in user before queueing, saves initial `runRecord` (`r-XXXX`), pushes `{ body: { issueKey, runId } }` onto `impact-analysis-queue`, and returns `{ runId, runRecord, storageWarning }`. |
| `getRunStatus` | `{ issueKey?, runId? }` | Reads `run:<safeIssueKey>:<runId>` (or `latestRun` if `runId` is omitted) from KVS and returns `{ runRecord }`. |
| `cancelAnalysisRun` | `{ issueKey?, runId }` | Marks a `'running'` run as `status: 'cancelled'`, `stage: 'cancelled'` in KVS while preserving retrieval results, and returns `{ runRecord }`. |
| `searchWithManualTerms` | `{ issueKey?, manualTerms, runId? }` | Re-runs `findRelatedIssues` as the user with deduplicated `manualTerms`, updates the target (or creates a new) `runRecord` in KVS, and returns the retrieval payload plus `{ runRecord }`. |
| `getRunHistory` | `{ issueKey? }` | Loads up to 50 run records from `runs:<safeIssueKey>` and returns `{ runs, summary: { total, applied, failed } }`. |
| `addRequirementLabel` | `{ issueKey? }` | Executes `PUT /rest/api/3/issue/${issueKey}` adding label `'requirement'` and returns `{ key, label: 'requirement', added: true }`. |
| `applyApprovedChanges` | `{ issueKey?, runId?, proposalId?, approvedIds }` | Re-validates `proposal:<safeIssueKey>:latest`, `proposalId`, and `approvedIds`, executes approved Jira actions as the user, saves undo snapshots, updates proposal & run records, and returns `{ issueKey, runId, appliedCount, failedCount, results, runRecord }`. |
| `rejectProposal` | `{ issueKey?, runId? }` | Marks `proposal:<safeIssueKey>:latest` as `status: 'rejected'` without writing to Jira, logs an event on `runRecord` if present, and returns `{ issueKey, rejected: true, runRecord }`. |
| `retryFailedAction` | `{ issueKey?, runId?, actionId }` | Re-validates `actionId` against `proposal:<safeIssueKey>:latest`, retries `executeProposalAction` as the user, saves undo snapshot on success, updates proposal & `runRecord`, and returns `{ issueKey, runId, result, runRecord }`. |
| `skipFailedAction` | `{ issueKey?, runId, actionId }` | Marks the failed action `status: 'skipped'` on `runRecord`, appends an audit event, and returns `{ issueKey, runId, result, runRecord }`. |
| `undoAppliedAction` | `{ issueKey?, runId?, actionId }` | Verifies current Jira state against the stored undo snapshot, reverses the action (or marks `undoBlocked: true` without mutating), updates `runRecord`, and returns `{ issueKey, runId, result, runRecord }`. |
| `undoAllApplied` | `{ issueKey?, runId? }` | Sequentially invokes `undoAppliedAction` for all `status === 'done'` actions in the run and returns `{ issueKey, runId, undoneCount, blockedCount, results, runRecord }`. |

---

## 7. Testing, Linting & Deployment Notes

### Verified Local Checks

- **Unit Tests (`npm test` -> `node --test`)**:
  - **36 tests across 15 suites — 36 passed, 0 failed, 0 skipped**:
    - `test/jiraIssues.test.js`: 18 tests across 6 suites
    - `test/runStore.test.js`: 4 tests across 2 suites
    - `test/termRanking.test.js`: 14 tests across 7 suites
- **Linting (`npm run lint` -> `eslint src/**/*`)**:
  - Passed with exit code `0` (0 errors/warnings).

### Forge CLI Validation & Deployment Reminders

Run all Forge CLI commands from the repository root directory (where `manifest.yml` resides):

```powershell
# 1. Validate manifest.yml, scopes, and module wiring
forge lint

# 2. Deploy code and manifest changes (non-interactive)
forge deploy --non-interactive -e development

# 3. Upgrade installation if scopes or egress permissions in manifest.yml changed
forge install --non-interactive --upgrade --site <site-url> --product jira --environment development
```
