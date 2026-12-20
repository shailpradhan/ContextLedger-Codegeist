import { createHash, randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';

/**
 * Maximum number of analysis run records retained per Jira issue in Forge KVS.
 * Older runs beyond this limit are pruned from the index and deleted best-effort.
 */
export const MAX_RUNS_PER_ISSUE = 50;

/**
 * Sanitizes a Jira key or identifier for safe use inside Forge KVS keys
 * by replacing whitespace and slashes with underscores.
 *
 * @param {string} value - Raw key or ID segment.
 * @returns {string} Sanitized KVS segment.
 */
export function sanitizeKvsSegment(value) {
  return String(value || 'unknown').replace(/[\s/\\]/g, '_');
}

/**
 * Builds the Forge KVS key for a single analysis run record.
 *
 * @param {string} issueKey - Jira issue key (e.g. `"PAY-12"`).
 * @param {string} runId - Run identifier (e.g. `"r-0001"`).
 * @returns {string} KVS key (`run:<safeIssueKey>:<safeRunId>`).
 */
export function buildRunKey(issueKey, runId) {
  return `run:${sanitizeKvsSegment(issueKey)}:${sanitizeKvsSegment(runId)}`;
}

/**
 * Builds the Forge KVS key for the per-issue list of run IDs (newest first).
 *
 * @param {string} issueKey - Jira issue key.
 * @returns {string} KVS key (`runs:<safeIssueKey>`).
 */
export function buildRunIndexKey(issueKey) {
  return `runs:${sanitizeKvsSegment(issueKey)}`;
}

/**
 * Builds the Forge KVS key for an issue's latest proposal payload.
 *
 * @param {string} issueKey - Jira issue key.
 * @returns {string} KVS key (`proposal:<safeIssueKey>:latest`).
 */
export function buildProposalKey(issueKey) {
  return `proposal:${sanitizeKvsSegment(issueKey)}:latest`;
}

/**
 * Builds the Forge KVS key for a run-scoped proposal payload so background
 * report submissions never race against an active Apply screen for another run.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Analysis run ID.
 * @returns {string} KVS key (`proposal:<safeIssueKey>:<safeRunId>`).
 */
export function buildRunProposalKey(issueKey, runId) {
  return `proposal:${sanitizeKvsSegment(issueKey)}:${sanitizeKvsSegment(runId)}`;
}

/**
 * Builds the Forge KVS reverse-lookup key mapping a random run ID back to its Jira issue key.
 *
 * @param {string} runId - Analysis run ID.
 * @returns {string} KVS key (`runref:<safeRunId>`).
 */
export function buildRunRefKey(runId) {
  return `runref:${sanitizeKvsSegment(runId)}`;
}

/**
 * Recursively sorts object keys so JSON serialization is deterministic for hashing.
 *
 * @param {any} value
 * @returns {any}
 */
function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeJson(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic 16-char SHA-256 hex digest over canonicalized proposal JSON.
 * Used by both Rovo and deterministic paths to verify Apply matches the reviewed proposal.
 *
 * @param {Array<object>} proposals
 * @returns {string} First 16 hex characters of the SHA-256 hash.
 */
export function computeProposalHash(proposals = []) {
  const canonical = JSON.stringify(canonicalizeJson(Array.isArray(proposals) ? proposals : []));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Builds the Forge KVS key for an issue's latest change record.
 *
 * @param {string} issueKey - Jira issue key.
 * @returns {string} KVS key (`change:<safeIssueKey>`).
 */
export function buildChangeKey(issueKey) {
  return `change:${sanitizeKvsSegment(issueKey)}`;
}

/**
 * Builds the Forge KVS key for an applied action's undo snapshot.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Run identifier.
 * @param {string} actionId - Proposal action identifier.
 * @returns {string} KVS key (`undo:<safeIssueKey>:<safeRunId>:<safeActionId>`).
 */
export function buildUndoKey(issueKey, runId, actionId) {
  return `undo:${sanitizeKvsSegment(issueKey)}:${sanitizeKvsSegment(runId)}:${sanitizeKvsSegment(actionId)}`;
}

/**
 * Resolves the KVS storage adapter (`options.storage`), returning `null`
 * when persistence is explicitly disabled (`storage === null`).
 *
 * @param {object | null | undefined} storage - Optional KVS adapter override.
 * @returns {object | null} KVS adapter or `null`.
 */
export function resolveStorage(storage) {
  if (storage === null) {
    return null;
  }
  return storage === undefined ? kvs : storage;
}

/**
 * Reads a key from Forge KVS on a best-effort basis, returning `null` if missing
 * or if Forge storage is unavailable.
 *
 * @param {string} key - KVS key.
 * @param {object | null | undefined} [storage] - Optional KVS adapter override.
 * @returns {Promise<any>} Stored value or `null`.
 */
export async function readKvsSafe(key, storage) {
  const targetStorage = resolveStorage(storage);
  if (!targetStorage || typeof targetStorage.get !== 'function') {
    return null;
  }

  try {
    const value = await targetStorage.get(key);
    return value ?? null;
  } catch {
    return null;
  }
}

/**
 * Writes a value to Forge KVS and returns whether persistence succeeded.
 * Never throws so retrieval results can still be shown if storage is unavailable.
 *
 * @param {string} key - KVS key.
 * @param {any} value - JSON-serializable payload.
 * @param {object | null | undefined} [storage] - Optional KVS adapter override.
 * @returns {Promise<{ saved: boolean, skipped: boolean, error?: string }>}
 */
export async function writeKvsWithStatus(key, value, storage) {
  if (storage === null) {
    return { saved: true, skipped: true };
  }

  const targetStorage = resolveStorage(storage);
  if (!targetStorage || typeof targetStorage.set !== 'function') {
    return { saved: false, skipped: false, error: 'Storage adapter unavailable' };
  }

  try {
    await targetStorage.set(key, value);
    return { saved: true, skipped: false };
  } catch (err) {
    return {
      saved: false,
      skipped: false,
      error: err?.message || 'KVS write failed',
    };
  }
}

/**
 * Writes a value to Forge KVS on a best-effort basis without throwing.
 *
 * @param {string} key - KVS key.
 * @param {any} value - JSON-serializable payload.
 * @param {object | null | undefined} [storage] - Optional KVS adapter override.
 * @returns {Promise<boolean>} True if saved or intentionally skipped.
 */
export async function writeKvsSafe(key, value, storage) {
  const outcome = await writeKvsWithStatus(key, value, storage);
  return outcome.saved;
}

/**
 * Deletes a key from Forge KVS on a best-effort basis (if `delete` exists).
 *
 * @param {string} key - KVS key.
 * @param {object | null | undefined} [storage] - Optional KVS adapter override.
 * @returns {Promise<void>}
 */
export async function deleteKvsSafe(key, storage) {
  const targetStorage = resolveStorage(storage);
  if (!targetStorage || typeof targetStorage.delete !== 'function') {
    return;
  }
  try {
    await targetStorage.delete(key);
  } catch {
    // Best-effort cleanup only.
  }
}

/**
 * Appends an audit trail event entry to a run record immutably.
 *
 * @param {object} runRecord - Existing run record.
 * @param {{ actor?: string, text: string, at?: string }} event - Event details.
 * @returns {object} Updated run record with appended event.
 */
export function appendRunEvent(runRecord, { actor = 'System', text, at } = {}) {
  const events = Array.isArray(runRecord?.events) ? runRecord.events : [];
  return {
    ...runRecord,
    events: [
      ...events,
      {
        at: at || new Date().toISOString(),
        actor,
        text,
      },
    ],
  };
}

/**
 * Generates an unguessable, KVS-safe random UUID run identifier.
 * Kept async for backwards compatibility with existing callers.
 *
 * @returns {Promise<string>} Sanitized UUID run identifier.
 */
export async function generateRunId() {
  return sanitizeKvsSegment(randomUUID());
}

/**
 * Creates a normalized run record matching the ContextLedger run/trace schema.
 *
 * @param {object} [fields={}] - Initial run fields.
 * @returns {object} Complete run record.
 */
export function createRunRecord(fields = {}) {
  const nowIso = fields.startedAt || new Date().toISOString();
  return {
    runId: fields.runId || 'r-0001',
    issueKey: fields.issueKey || '',
    createdBy: fields.createdBy ?? null,
    trigger: fields.trigger === 'auto' ? 'auto' : 'manual',
    startedAt: nowIso,
    finishedAt: fields.finishedAt ?? null,
    durationMs: fields.durationMs ?? null,
    status: fields.status || 'running',
    stage: fields.stage || 'retrieving',
    stageProgress: fields.stageProgress || { done: 0, total: 4 },
    inputs: {
      oldText: fields.inputs?.oldText || '',
      newText: fields.inputs?.newText || '',
      terms: Array.isArray(fields.inputs?.terms) ? fields.inputs.terms : [],
      manualTerms: Array.isArray(fields.inputs?.manualTerms) ? fields.inputs.manualTerms : [],
    },
    termRanking: fields.termRanking ?? null,
    retrieved: {
      issues: Array.isArray(fields.retrieved?.issues) ? fields.retrieved.issues : [],
      pages: Array.isArray(fields.retrieved?.pages) ? fields.retrieved.pages : [],
    },
    relatedIssues: Array.isArray(fields.relatedIssues) ? fields.relatedIssues : [],
    relatedPages: Array.isArray(fields.relatedPages) ? fields.relatedPages : [],
    searchedPagesCount: typeof fields.searchedPagesCount === 'number' ? fields.searchedPagesCount : 0,
    hiddenCount: typeof fields.hiddenCount === 'number' ? fields.hiddenCount : 0,
    warnings: Array.isArray(fields.warnings) ? fields.warnings : [],
    source: fields.source ?? null,
    usedFallback: typeof fields.usedFallback === 'boolean' ? fields.usedFallback : false,
    retrievalDurationMs:
      typeof fields.retrievalDurationMs === 'number' ? fields.retrievalDurationMs : null,
    agentWaitDurationMs:
      typeof fields.agentWaitDurationMs === 'number' ? fields.agentWaitDurationMs : null,
    changeRecord: fields.changeRecord ?? null,
    issueSnapshot: fields.issueSnapshot ?? null,
    analysisCandidates: Array.isArray(fields.analysisCandidates) ? fields.analysisCandidates : [],
    report: fields.report ?? null,
    // Keep default { total: 0, valid: 0 } while preserving optional citation metrics such as snippetValid/dropped.
    citations:
      fields.citations && typeof fields.citations === 'object'
        ? {
            ...fields.citations,
            total: typeof fields.citations.total === 'number' ? fields.citations.total : 0,
            valid: typeof fields.citations.valid === 'number' ? fields.citations.valid : 0,
          }
        : { total: 0, valid: 0 },
    proposals: Array.isArray(fields.proposals) ? fields.proposals : [],
    proposalId: fields.proposalId ?? null,
    proposalHash: fields.proposalHash ?? null,
    approved: Array.isArray(fields.approved) ? fields.approved : [],
    proposed: Array.isArray(fields.proposed) ? fields.proposed : [],
    actions: Array.isArray(fields.actions) ? fields.actions : [],
    events: Array.isArray(fields.events) ? fields.events : [],
    error: fields.error ?? null,
  };
}

/**
 * Reads the list of run IDs (newest first) for an issue from Forge KVS.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<string[]>} Array of run IDs.
 */
export async function listRunIds(issueKey, options = {}) {
  if (!issueKey) {
    return [];
  }
  const index = await readKvsSafe(buildRunIndexKey(issueKey), options.storage);
  return Array.isArray(index) ? index.filter((id) => typeof id === 'string' && id) : [];
}

/**
 * Persists a run record to `run:<safeIssueKey>:<runId>` and updates the
 * `runs:<safeIssueKey>` index (capping at `MAX_RUNS_PER_ISSUE` = 50 and pruning
 * older run keys best-effort).
 *
 * @param {object} runRecord - Run record to save.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<{ saved: boolean, runRecord: object, error?: string }>}
 */
export async function saveRunRecord(runRecord, options = {}) {
  if (!runRecord?.issueKey || !runRecord?.runId) {
    throw new Error('saveRunRecord requires issueKey and runId.');
  }

  const runKey = buildRunKey(runRecord.issueKey, runRecord.runId);
  // Write the primary run record FIRST so runref:<runId> never points to a missing record.
  const writeOutcome = await writeKvsWithStatus(runKey, runRecord, options.storage);
  if (!writeOutcome.saved) {
    return {
      saved: false,
      runRecord,
      error: writeOutcome.error,
    };
  }

  // Write the reverse lookup entry so Rovo actions can resolve runId -> issueKey safely.
  await writeKvsSafe(
    buildRunRefKey(runRecord.runId),
    { issueKey: runRecord.issueKey },
    options.storage
  );

  const existingIds = await listRunIds(runRecord.issueKey, options);
  const deduped = [
    runRecord.runId,
    ...existingIds.filter((id) => id !== runRecord.runId),
  ];

  const keptIds = deduped.slice(0, MAX_RUNS_PER_ISSUE);
  const evictedIds = deduped.slice(MAX_RUNS_PER_ISSUE);

  const indexOutcome = await writeKvsWithStatus(
    buildRunIndexKey(runRecord.issueKey),
    keptIds,
    options.storage
  );

  // Best-effort cleanup of pruned run records AND their runref lookup keys beyond the 50-run cap.
  if (evictedIds.length > 0) {
    await Promise.all(
      evictedIds.flatMap((oldRunId) => [
        deleteKvsSafe(buildRunKey(runRecord.issueKey, oldRunId), options.storage),
        deleteKvsSafe(buildRunRefKey(oldRunId), options.storage),
      ])
    );
  }

  return {
    saved: indexOutcome.saved,
    runRecord,
    ...(indexOutcome.error ? { error: indexOutcome.error } : {}),
  };
}

/**
 * Loads a single run record from Forge KVS.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Run identifier.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<object | null>} Stored run record or `null`.
 */
export async function getRunRecord(issueKey, runId, options = {}) {
  if (!issueKey || !runId) {
    return null;
  }
  const record = await readKvsSafe(buildRunKey(issueKey, runId), options.storage);
  return record && typeof record === 'object' ? record : null;
}

/**
 * Reads an existing run record, passes it to `updaterFn`, and saves the result.
 * Returns `null` if the run record does not exist.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Run identifier.
 * @param {(current: object) => object} updaterFn - Pure transformation function.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<object | null>} Updated run record or `null`.
 */
export async function updateRunRecord(issueKey, runId, updaterFn, options = {}) {
  const current = await getRunRecord(issueKey, runId, options);
  if (!current) {
    return null;
  }
  const next = updaterFn(current);
  if (!next || typeof next !== 'object') {
    return null;
  }
  await saveRunRecord(next, options);
  return next;
}

/**
 * Loads up to 50 run records for an issue (newest first) and computes summary counts.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<{ runs: Array<object>, summary: { total: number, applied: number, failed: number } }>}
 */
export async function getRunHistory(issueKey, options = {}) {
  const runIds = await listRunIds(issueKey, options);
  const loaded = await Promise.all(
    runIds.slice(0, MAX_RUNS_PER_ISSUE).map((runId) => getRunRecord(issueKey, runId, options))
  );
  const runs = loaded.filter(Boolean);

  let applied = 0;
  let failed = 0;

  for (const run of runs) {
    const actions = Array.isArray(run.actions) ? run.actions : [];
    if (actions.some((action) => action.status === 'done')) {
      applied += 1;
    }
    if (run.status === 'failed' || actions.some((action) => action.status === 'failed')) {
      failed += 1;
    }
  }

  return {
    runs,
    summary: {
      total: runs.length,
      applied,
      failed,
    },
  };
}

/**
 * Returns the latest active (running) run and the most recent run overall for an issue.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<{ activeRun: object | null, latestRun: object | null }>}
 */
export async function getLatestAndActiveRun(issueKey, options = {}) {
  const runIds = await listRunIds(issueKey, options);
  if (runIds.length === 0) {
    return { activeRun: null, latestRun: null };
  }

  // Read the latest run first, and check recent runs for any active running job.
  const runs = await Promise.all(
    runIds.slice(0, 10).map((runId) => getRunRecord(issueKey, runId, options))
  );
  const validRuns = runs.filter(Boolean);
  const latestRun = validRuns[0] || null;
  // Treat both queued runs (`running`) and Rovo agent waits (`awaiting_agent`) as active.
  const activeRun =
    validRuns.find((run) => run.status === 'running' || run.status === 'awaiting_agent') || null;

  return { activeRun, latestRun };
}

/**
 * Stores an undo snapshot for an applied proposal action in Forge KVS.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Run identifier.
 * @param {string} actionId - Proposal action ID.
 * @param {object} undoRecord - Snapshot containing previous/applied values and created ID.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<boolean>}
 */
export async function saveUndoRecord(issueKey, runId, actionId, undoRecord, options = {}) {
  return writeKvsSafe(buildUndoKey(issueKey, runId, actionId), undoRecord, options.storage);
}

/**
 * Reads an undo snapshot for an applied proposal action from Forge KVS.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Run identifier.
 * @param {string} actionId - Proposal action ID.
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<object | null>}
 */
export async function getUndoRecord(issueKey, runId, actionId, options = {}) {
  const record = await readKvsSafe(buildUndoKey(issueKey, runId, actionId), options.storage);
  return record && typeof record === 'object' ? record : null;
}
