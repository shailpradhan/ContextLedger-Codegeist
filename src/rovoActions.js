import { createHash } from 'node:crypto';
import api, { route as forgeRoute } from '@forge/api';
import {
  appendRunEvent,
  getRunRecord,
  readKvsSafe,
  sanitizeKvsSegment,
  saveRunRecord,
  writeKvsSafe,
} from './services/runStore.js';

/**
 * Maximum serialized byte size (UTF-8) returned by `get-impact-context`
 * so Rovo receives a bounded prompt payload (~50 KB cap).
 */
export const MAX_CONTEXT_BYTES = 50 * 1024;

/**
 * Maximum character length for a single candidate's `text` snippet
 * included in `get-impact-context` and used for quote verification.
 */
export const MAX_CANDIDATE_TEXT_CHARS = 1500;

/**
 * Schema length/count caps enforced by `submit-impact-report` (§3.5).
 */
export const MAX_SUMMARY_CHARS = 500;
export const MAX_REASON_CHARS = 300;
export const MAX_QUOTE_CHARS = 200;
export const MAX_PROPOSAL_TEXT_CHARS = 1000;
export const MAX_ITEMS = 20;
export const MAX_PROPOSALS = 10;

/**
 * Default retry delay (ms) for transient 429/5xx/network failures during
 * live citation re-verification. Capped to keep Rovo action calls responsive.
 */
export const DEFAULT_RETRY_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 1000;

const ALLOWED_CLASSIFICATIONS = new Set(['affected', 'possibly_affected', 'unrelated']);
const ALLOWED_RISK_LEVELS = new Set(['low', 'high']);

/**
 * Strictly maps snake_case Rovo proposal types (§3.5) to the camelCase action
 * types expected by the existing ContextLedger executor and approval UI.
 * Returns `null` for any unknown type so callers reject it explicitly.
 *
 * @param {string} rovoType - Proposal type supplied by the Rovo agent.
 * @returns {'comment' | 'createTask' | 'addLabel' | 'updateDescription' | null}
 */
export function mapRovoProposalType(rovoType) {
  switch (rovoType) {
    case 'add_comment':
      return 'comment';
    case 'create_task':
      return 'createTask';
    case 'add_label':
      return 'addLabel';
    case 'update_description':
      return 'updateDescription';
    default:
      return null;
  }
}

/**
 * Builds the per-run isolated proposal KVS key so concurrent Rovo submissions
 * never race against `proposal:<safeIssueKey>:latest` while a user approves items.
 *
 * @param {string} issueKey - Jira issue key.
 * @param {string} runId - Analysis run ID.
 * @returns {string} KVS key (`proposal:<safeIssueKey>:<safeRunId>`).
 */
export function buildRunProposalKey(issueKey, runId) {
  return `proposal:${sanitizeKvsSegment(issueKey)}:${sanitizeKvsSegment(runId)}`;
}

/**
 * Recursively produces a canonical JSON string with sorted object keys so
 * hashing is deterministic regardless of property insertion order.
 *
 * @param {any} value - JSON-serializable value.
 * @returns {string} Canonical JSON string.
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/**
 * Computes a deterministic SHA-256 hash prefix (16 hex chars) over the
 * canonicalized normalized proposals array to guard Apply against stale state.
 *
 * @param {Array<object>} proposals - Executor-ready proposals array.
 * @returns {string} 16-character lowercase hex digest.
 */
export function computeProposalHash(proposals = []) {
  return createHash('sha256')
    .update(stableStringify(Array.isArray(proposals) ? proposals : []))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Compact schema hint returned to the Rovo agent when JSON parsing or
 * top-level schema validation fails so the agent can correct and retry.
 */
export const REPORT_SCHEMA_HINT =
  'Expected JSON: { summary (<=500 chars), items (<=20, each { id, citationId, classification: "affected"|"possibly_affected"|"unrelated", reason (<=300), quote (<=200) }), outdatedDocs ([{ citationId, reason, quote }]), conflictingDecisions ([{ citationId, reason, quote }]), proposals (<=10, each { id, type: "add_comment"|"create_task"|"add_label"|"update_description", targets: [issueKey], text (<=1000), label?, evidenceIds: [itemId], risk: "low"|"high" }), thinEvidence (boolean) }.';

const RUN_NOT_FOUND_MESSAGE =
  'Run not found. Ask the user to start a new analysis from the panel.';
const RUN_WRONG_OWNER_MESSAGE = 'This run belongs to another user.';

// Track cold-start key logging so payload/context shapes are logged at most once per container.
let loggedGetContextKeys = false;
let loggedSubmitReportKeys = false;

/**
 * Normalizes text for case-insensitive, whitespace-collapsed substring checks.
 *
 * @param {string} value - Raw text string.
 * @returns {string} Lowercased string with collapsed single spaces.
 */
function normalizeWhitespace(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts a Jira project key prefix (e.g. `"PAY"` from `"PAY-14"`).
 *
 * @param {string} issueKey - Jira issue key.
 * @returns {string} Project key prefix or empty string.
 */
function extractProjectKey(issueKey) {
  const match = /^([A-Z][A-Z0-9_]*)-/i.exec(String(issueKey || '').trim());
  return match ? match[1].toUpperCase() : '';
}

/**
 * Returns the UTF-8 byte length of a JSON-serializable object.
 *
 * @param {any} value - Value to measure.
 * @returns {number} UTF-8 byte length after `JSON.stringify`.
 */
function measureJsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Truncates a string to at most `maxChars` characters without throwing.
 *
 * @param {string} text - Input text.
 * @param {number} maxChars - Maximum character length.
 * @returns {string} Truncated string.
 */
function truncateText(text, maxChars) {
  const str = String(text || '');
  if (maxChars <= 0) {
    return '';
  }
  return str.length > maxChars ? str.slice(0, maxChars) : str;
}

/**
 * Builds the `runref:<safeRunId>` KVS key used to resolve a `runId` back
 * to its owning `issueKey` without renaming existing `run:<issueKey>:<runId>` keys.
 *
 * @param {string} runId - Analysis run ID.
 * @returns {string} KVS key (`runref:<safeRunId>`).
 */
export function buildRunRefKey(runId) {
  return `runref:${sanitizeKvsSegment(runId)}`;
}

/**
 * Default loader that resolves `runId` via `runref:<safeRunId>`, reads
 * `run:<ref.issueKey>:<safeRunId>`, and rejects if `ref.issueKey !== runRecord.issueKey`.
 *
 * @param {string} runId - Run identifier.
 * @param {{ storage?: object | null }} [options={}] - Optional KVS adapter override.
 * @returns {Promise<object | null>} Stored run record or `null`.
 */
async function defaultLoadRunById(runId, options = {}) {
  if (!runId) {
    return null;
  }
  const ref = await readKvsSafe(buildRunRefKey(runId), options.storage);
  const refIssueKey =
    ref && typeof ref === 'object' && typeof ref.issueKey === 'string'
      ? ref.issueKey.trim()
      : '';
  if (!refIssueKey) {
    return null;
  }

  const runRecord = await getRunRecord(refIssueKey, runId, options);
  if (!runRecord || typeof runRecord !== 'object') {
    return null;
  }

  // Guard against forged or stale runref pointers referencing a different issueKey.
  if (runRecord.issueKey !== refIssueKey) {
    return null;
  }

  return runRecord;
}

/**
 * Default persistence helper for `submitImpactReport`. Saves the updated
 * run record and writes the isolated per-run proposal key
 * (`proposal:<safeIssueKey>:<safeRunId>`). Intentionally does NOT write to
 * `proposal:<safeIssueKey>:latest` so Apply cannot race with a background run.
 *
 * @param {object} updatedRun - Updated run record (`status: 'report_ready'`).
 * @param {object} proposalPayload - Per-run proposal payload.
 * @param {{ storage?: object | null }} [options={}] - Optional KVS adapter override.
 * @returns {Promise<void>}
 */
async function defaultSaveReport(updatedRun, proposalPayload, options = {}) {
  await saveRunRecord(updatedRun, options);
  await writeKvsSafe(
    buildRunProposalKey(updatedRun.issueKey, updatedRun.runId),
    proposalPayload,
    options.storage
  );
}

/**
 * Builds the canonical candidate list shared by both `getImpactContext` and
 * `submitImpactReport` so quote verification checks the exact same `text`
 * field that was sent to the Rovo agent.
 *
 * @param {object} run - Stored run record.
 * @returns {Array<object>} Normalized issue and page candidates.
 */
function buildContextCandidates(run) {
  const rawIssues = Array.isArray(run?.retrieved?.issues) && run.retrieved.issues.length > 0
    ? run.retrieved.issues
    : (Array.isArray(run?.relatedIssues) ? run.relatedIssues : []);
  const rawPages = Array.isArray(run?.retrieved?.pages) && run.retrieved.pages.length > 0
    ? run.retrieved.pages
    : (Array.isArray(run?.relatedPages) ? run.relatedPages : []);

  const candidates = [];
  const seenCitationIds = new Set();

  for (const issue of rawIssues) {
    const key = String(issue?.key || '').trim();
    const rawCitationId = String(issue?.citationId || '').trim();
    const citationId = rawCitationId.startsWith('issue:')
      ? rawCitationId
      : (key ? `issue:${key}` : '');

    if (!citationId || seenCitationIds.has(citationId)) {
      continue;
    }
    seenCitationIds.add(citationId);

    // Prefer an explicit stored `text` field, falling back to description or summary/whyMatched.
    let rawText = '';
    if (typeof issue?.text === 'string' && issue.text.trim()) {
      rawText = issue.text;
    } else if (typeof issue?.descriptionText === 'string' && issue.descriptionText.trim()) {
      rawText = [issue.summary, issue.descriptionText].filter(Boolean).join('\n');
    } else {
      rawText = [issue?.summary, issue?.whyMatched || issue?.snippet || '']
        .filter(Boolean)
        .join('\n');
    }

    candidates.push({
      citationId,
      kind: 'issue',
      title: String(issue?.summary || issue?.title || key || 'Jira issue'),
      status: String(issue?.status || 'Unknown'),
      relation: String(issue?.relation || issue?.source || ''),
      matchedTerms: Array.isArray(issue?.matchedTerms) ? issue.matchedTerms.map(String) : [],
      text: truncateText(rawText.trim(), MAX_CANDIDATE_TEXT_CHARS),
    });
  }

  for (const page of rawPages) {
    const id = String(page?.id || '').trim();
    const rawCitationId = String(page?.citationId || '').trim();
    const citationId = rawCitationId.startsWith('page:')
      ? rawCitationId
      : (id ? `page:${id}` : '');

    if (!citationId || seenCitationIds.has(citationId)) {
      continue;
    }
    seenCitationIds.add(citationId);

    const rawText =
      (typeof page?.text === 'string' && page.text.trim() ? page.text : '') ||
      (typeof page?.excerpt === 'string' && page.excerpt.trim() ? page.excerpt : '') ||
      (typeof page?.summary === 'string' && page.summary.trim() ? page.summary : '') ||
      String(page?.title || '');

    candidates.push({
      citationId,
      kind: 'page',
      title: String(page?.title || 'Confluence page'),
      space: String(page?.spaceKey || page?.space || ''),
      relation: String(page?.relation || (page?.isDecision ? 'decision' : 'page')),
      matchedTerms: Array.isArray(page?.matchedTerms) ? page.matchedTerms.map(String) : [],
      text: truncateText(rawText.trim(), MAX_CANDIDATE_TEXT_CHARS),
    });
  }

  return candidates;
}

/**
 * Truncates candidate `text` fields first (preserving as much text as possible
 * via binary search on a uniform character cap down to 0), then drops the
 * lowest-ranked candidates from the end until the serialized JSON fits within
 * `maxBytes` (default 50 KB).
 *
 * @param {object} contextPayload - `{ runId, requirement, candidates }`.
 * @param {number} [maxBytes=MAX_CONTEXT_BYTES] - Maximum UTF-8 JSON size in bytes.
 * @returns {object} New payload object guaranteed (when base metadata fits) to be `<= maxBytes`.
 */
export function truncateContextPayload(contextPayload, maxBytes = MAX_CONTEXT_BYTES) {
  const safeBase = {
    runId: String(contextPayload?.runId || ''),
    requirement:
      contextPayload?.requirement && typeof contextPayload.requirement === 'object'
        ? { ...contextPayload.requirement }
        : { key: '', summary: '', oldText: '', newText: '' },
  };
  const sourceCandidates = Array.isArray(contextPayload?.candidates)
    ? contextPayload.candidates
    : [];

  // Step 1: Cap every candidate's text at MAX_CANDIDATE_TEXT_CHARS.
  let candidates = sourceCandidates.map((candidate) => ({
    ...candidate,
    text: truncateText(candidate?.text || '', MAX_CANDIDATE_TEXT_CHARS),
  }));

  if (measureJsonBytes({ ...safeBase, candidates }) <= maxBytes) {
    return { ...safeBase, candidates };
  }

  // Step 2: Uniformly truncate candidate `text` fields first using binary search
  // so we keep the maximum possible text length before dropping any candidate.
  const longestText = candidates.reduce((max, c) => Math.max(max, c.text.length), 0);
  if (longestText > 0) {
    let low = 0;
    let high = longestText;
    let bestCap = -1;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const trialCandidates = candidates.map((c) => ({
        ...c,
        text: truncateText(c.text, mid),
      }));
      if (measureJsonBytes({ ...safeBase, candidates: trialCandidates }) <= maxBytes) {
        bestCap = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (bestCap >= 0) {
      candidates = candidates.map((c) => ({
        ...c,
        text: truncateText(c.text, bestCap),
      }));
      return { ...safeBase, candidates };
    }
  }

  // Step 3: Even with empty text fields the payload is too large — clear all text
  // and drop lowest-ranked candidates from the end until the payload fits.
  candidates = candidates.map((c) => ({ ...c, text: '' }));
  while (
    candidates.length > 0 &&
    measureJsonBytes({ ...safeBase, candidates }) > maxBytes
  ) {
    candidates.pop();
  }

  return { ...safeBase, candidates };
}

/**
 * Verifies that a quote is non-empty, at most 200 characters, and appears inside
 * the stored candidate text after lowercasing and collapsing whitespace.
 *
 * @param {string} quote - Quote supplied by the Rovo agent.
 * @param {string} candidateText - Stored plain text for the cited candidate.
 * @returns {boolean} True when the quote matches.
 */
export function verifyQuoteMatch(quote, candidateText) {
  if (typeof quote !== 'string' || typeof candidateText !== 'string') {
    return false;
  }

  const trimmedQuote = quote.trim();
  if (!trimmedQuote || trimmedQuote.length > MAX_QUOTE_CHARS) {
    return false;
  }

  const normalizedQuote = normalizeWhitespace(trimmedQuote);
  const normalizedCandidate = normalizeWhitespace(candidateText);
  if (!normalizedQuote || !normalizedCandidate) {
    return false;
  }

  return normalizedCandidate.includes(normalizedQuote);
}

/**
 * Validates the parsed JSON report returned by the Rovo agent against the
 * fixed ContextLedger report schema (§3.5).
 *
 * Note: Individual claim quote length/matching is checked during citation
 * verification so a single bad quote can be dropped and counted rather than
 * rejecting the entire report.
 *
 * @param {unknown} report - Parsed JSON value from `payload.reportJson`.
 * @returns {{ valid: boolean, errors: string[], normalized: object | null }}
 */
export function validateReportSchema(report) {
  const errors = [];

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return {
      valid: false,
      errors: ['report must be a JSON object'],
      normalized: null,
    };
  }

  // summary: required string, max 500 chars.
  if (typeof report.summary !== 'string') {
    errors.push('summary must be a string');
  } else if (report.summary.length > MAX_SUMMARY_CHARS) {
    errors.push(`summary exceeds ${MAX_SUMMARY_CHARS} characters`);
  }

  // thinEvidence: required boolean.
  if (typeof report.thinEvidence !== 'boolean') {
    errors.push('thinEvidence must be a boolean');
  }

  // items: required array, max 20 entries.
  if (!Array.isArray(report.items)) {
    errors.push('items must be an array');
  } else if (report.items.length > MAX_ITEMS) {
    errors.push(`items exceeds cap of ${MAX_ITEMS}`);
  } else {
    report.items.forEach((item, index) => {
      const label = `items[${index}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${label} must be an object`);
        return;
      }
      if (typeof item.id !== 'string' || !item.id.trim()) {
        errors.push(`${label}.id must be a non-empty string`);
      }
      if (typeof item.citationId !== 'string' || !item.citationId.trim()) {
        errors.push(`${label}.citationId must be a non-empty string`);
      }
      if (!ALLOWED_CLASSIFICATIONS.has(item.classification)) {
        errors.push(
          `${label}.classification must be one of affected, possibly_affected, unrelated`
        );
      }
      if (typeof item.reason !== 'string') {
        errors.push(`${label}.reason must be a string`);
      } else if (item.reason.length > MAX_REASON_CHARS) {
        errors.push(`${label}.reason exceeds ${MAX_REASON_CHARS} characters`);
      }
      if (typeof item.quote !== 'string') {
        errors.push(`${label}.quote must be a string`);
      }
    });
  }

  // outdatedDocs & conflictingDecisions: required arrays of { citationId, reason, quote }.
  for (const field of ['outdatedDocs', 'conflictingDecisions']) {
    if (!Array.isArray(report[field])) {
      errors.push(`${field} must be an array`);
      continue;
    }
    report[field].forEach((entry, index) => {
      const label = `${field}[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${label} must be an object`);
        return;
      }
      if (typeof entry.citationId !== 'string' || !entry.citationId.trim()) {
        errors.push(`${label}.citationId must be a non-empty string`);
      }
      if (typeof entry.reason !== 'string') {
        errors.push(`${label}.reason must be a string`);
      } else if (entry.reason.length > MAX_REASON_CHARS) {
        errors.push(`${label}.reason exceeds ${MAX_REASON_CHARS} characters`);
      }
      if (typeof entry.quote !== 'string') {
        errors.push(`${label}.quote must be a string`);
      }
    });
  }

  // proposals: required array, max 10 entries.
  if (!Array.isArray(report.proposals)) {
    errors.push('proposals must be an array');
  } else if (report.proposals.length > MAX_PROPOSALS) {
    errors.push(`proposals exceeds cap of ${MAX_PROPOSALS}`);
  } else {
    report.proposals.forEach((proposal, index) => {
      const label = `proposals[${index}]`;
      if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
        errors.push(`${label} must be an object`);
        return;
      }
      if (typeof proposal.id !== 'string' || !proposal.id.trim()) {
        errors.push(`${label}.id must be a non-empty string`);
      }
      if (typeof proposal.type !== 'string' || !proposal.type.trim()) {
        errors.push(`${label}.type must be a non-empty string`);
      }
      if (
        !Array.isArray(proposal.targets) ||
        proposal.targets.some((t) => typeof t !== 'string' || !t.trim())
      ) {
        errors.push(`${label}.targets must be an array of non-empty strings`);
      }
      if (proposal.text !== undefined) {
        if (typeof proposal.text !== 'string') {
          errors.push(`${label}.text must be a string`);
        } else if (proposal.text.length > MAX_PROPOSAL_TEXT_CHARS) {
          errors.push(`${label}.text exceeds ${MAX_PROPOSAL_TEXT_CHARS} characters`);
        }
      }
      if (proposal.label !== undefined && typeof proposal.label !== 'string') {
        errors.push(`${label}.label must be a string`);
      }
      if (
        !Array.isArray(proposal.evidenceIds) ||
        proposal.evidenceIds.some((id) => typeof id !== 'string' || !id.trim())
      ) {
        errors.push(`${label}.evidenceIds must be an array of non-empty strings`);
      }
      if (!ALLOWED_RISK_LEVELS.has(proposal.risk)) {
        errors.push(`${label}.risk must be "low" or "high"`);
      }
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      summary: report.summary.trim(),
      items: report.items.map((item) => ({
        id: item.id.trim(),
        citationId: item.citationId.trim(),
        classification: item.classification,
        reason: item.reason.trim(),
        quote: item.quote.trim(),
      })),
      outdatedDocs: report.outdatedDocs.map((doc) => ({
        ...(typeof doc.id === 'string' && doc.id.trim() ? { id: doc.id.trim() } : {}),
        citationId: doc.citationId.trim(),
        reason: doc.reason.trim(),
        quote: doc.quote.trim(),
      })),
      conflictingDecisions: report.conflictingDecisions.map((dec) => ({
        ...(typeof dec.id === 'string' && dec.id.trim() ? { id: dec.id.trim() } : {}),
        citationId: dec.citationId.trim(),
        reason: dec.reason.trim(),
        quote: dec.quote.trim(),
      })),
      proposals: report.proposals.map((proposal) => ({
        id: proposal.id.trim(),
        type: proposal.type,
        targets: proposal.targets.map((t) => t.trim()),
        ...(typeof proposal.text === 'string' ? { text: proposal.text.trim() } : {}),
        ...(typeof proposal.label === 'string' ? { label: proposal.label.trim() } : {}),
        evidenceIds: proposal.evidenceIds.map((id) => id.trim()),
        // Always force update_description / updateDescription to high risk regardless of agent input.
        risk:
          proposal.type === 'update_description' || proposal.type === 'updateDescription'
            ? 'high'
            : proposal.risk,
      })),
      thinEvidence: report.thinEvidence,
    },
  };
}

/**
 * Normalizes validated Rovo proposals (§3.5 snake_case) into the camelCase
 * action shape expected by the ContextLedger executor and Screen 2 approval UI.
 * Any proposal with an unknown type is dropped (never passed through).
 *
 * @param {Array<object>} proposals - Validated Rovo proposals.
 * @param {object} run - Stored run record (`issueKey`, `issueSnapshot`).
 * @param {Map<string, object>} [survivingItemsById] - Map of surviving item ID -> item.
 * @returns {Array<object>} Executor-ready proposals.
 */
export function normalizeRovoProposalsForExecutor(
  proposals = [],
  run = {},
  survivingItemsById = null
) {
  const itemLookup =
    survivingItemsById instanceof Map
      ? survivingItemsById
      : new Map(
          (Array.isArray(run?.report?.items) ? run.report.items : []).map((item) => [
            item.id,
            item,
          ])
        );

  const normalized = [];

  for (const proposal of Array.isArray(proposals) ? proposals : []) {
    const rovoType = proposal?.type;
    const executorType = mapRovoProposalType(rovoType);

    // Reject unknown proposal types outright so nothing unapproved can pass through.
    if (!executorType) {
      continue;
    }

    const targets = Array.isArray(proposal.targets) ? proposal.targets.filter(Boolean) : [];
    const targetIssueKey = targets[0] || run?.issueKey || '';
    const isDescriptionUpdate =
      rovoType === 'update_description' || executorType === 'updateDescription';
    const risk = isDescriptionUpdate ? 'high' : (proposal.risk === 'high' ? 'high' : 'low');
    const evidenceIds = Array.isArray(proposal.evidenceIds)
      ? proposal.evidenceIds.filter(Boolean)
      : [];

    const citations = [];
    const evidenceParts = [];
    const seenCitations = new Set();

    for (const evidenceId of evidenceIds) {
      const item = itemLookup.get(evidenceId);
      if (!item) {
        continue;
      }
      if (item.citationId && !seenCitations.has(item.citationId)) {
        seenCitations.add(item.citationId);
        citations.push(item.citationId);
      }
      if (item.quote || item.reason) {
        evidenceParts.push(item.quote || item.reason);
      }
    }

    const base = {
      id: proposal.id,
      type: executorType,
      rovoType,
      targetIssueKey,
      targets: targets.length > 0 ? targets : (targetIssueKey ? [targetIssueKey] : []),
      evidenceIds,
      risk,
      risky: risk === 'high',
      changesText: isDescriptionUpdate,
      citations,
      evidence: evidenceParts.join(' | ') || proposal.text || '',
    };

    if (rovoType === 'add_comment') {
      normalized.push({
        ...base,
        title: `Notify ${targetIssueKey} about ${run?.issueKey || targetIssueKey} impact`,
        body: proposal.text || '',
      });
      continue;
    }

    if (rovoType === 'create_task') {
      const projectKey =
        extractProjectKey(targetIssueKey) || run?.issueSnapshot?.projectKey || '';
      const text = proposal.text || '';
      normalized.push({
        ...base,
        title: `Create follow-up task${projectKey ? ` in ${projectKey}` : ''}`,
        projectKey,
        summary: text ? truncateText(text, 255) : `Review impact from ${run?.issueKey || targetIssueKey}`,
        description: text,
      });
      continue;
    }

    if (rovoType === 'add_label') {
      const label = proposal.label || 'needs-review';
      normalized.push({
        ...base,
        title: `Add ${label} label to ${targetIssueKey}`,
        label,
      });
      continue;
    }

    if (isDescriptionUpdate) {
      normalized.push({
        ...base,
        title: `Update description on ${targetIssueKey}`,
        description: proposal.text || '',
      });
    }
  }

  return normalized;
}

/**
 * Sleeps for a short capped duration before retrying a transient citation fetch.
 *
 * @param {number} delayMs - Delay in milliseconds.
 * @returns {Promise<void>}
 */
function sleep(delayMs) {
  const safeMs = Math.min(Math.max(0, Number(delayMs) || 0), MAX_RETRY_DELAY_MS);
  if (safeMs === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, safeMs);
  });
}

/**
 * Returns true when an HTTP status code represents a transient failure
 * (`429 Too Many Requests` or `5xx Server Error`) eligible for a single retry.
 *
 * @param {number | null} status - HTTP status code.
 * @returns {boolean}
 */
function isTransientStatus(status) {
  return status === 429 || (typeof status === 'number' && status >= 500 && status <= 599);
}

/**
 * Re-fetches a single cited Jira issue or Confluence page as the current user
 * (`api.asUser()`) with NO body expansion to confirm it still exists and is visible.
 *
 * - `200` -> `{ outcome: 'visible', status: 200 }`
 * - `403` / `404` -> `{ outcome: 'invalid', status, reason }`
 * - `429` / `5xx` / transient thrown error -> retries ONCE after a short capped delay;
 *   if still failing transiently, returns `{ outcome: 'unverifiable', status, reason }`.
 *
 * @param {string} citationId - Citation identifier (`issue:KEY` or `page:ID`).
 * @param {object} clients - `{ requestJira, requestConfluence, routeFn, retryDelayMs }`.
 * @returns {Promise<{ outcome: 'visible' | 'invalid' | 'unverifiable', status: number | null, reason?: string }>}
 */
export async function verifyCitationLive(
  citationId,
  { requestJira, requestConfluence, routeFn, retryDelayMs = DEFAULT_RETRY_DELAY_MS }
) {
  let requestFn;
  let routeTarget;

  if (citationId.startsWith('issue:')) {
    const key = citationId.slice('issue:'.length).trim();
    if (!key) {
      return { outcome: 'invalid', status: null, reason: 'invalid issue citationId' };
    }
    requestFn = requestJira;
    routeTarget = routeFn`/rest/api/3/issue/${key}?fields=summary`;
  } else if (citationId.startsWith('page:')) {
    const pageId = citationId.slice('page:'.length).trim();
    if (!pageId) {
      return { outcome: 'invalid', status: null, reason: 'invalid page citationId' };
    }
    requestFn = requestConfluence;
    // Confluence REST v1 without ?expand= so no page body is fetched.
    routeTarget = routeFn`/wiki/rest/api/content/${pageId}`;
  } else {
    return { outcome: 'invalid', status: null, reason: 'unsupported citationId prefix' };
  }

  // Attempt at most 2 times (initial request + 1 retry on transient 429/5xx/error).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await requestFn(routeTarget);
      const status = typeof response?.status === 'number' ? response.status : null;

      if (status === 200) {
        return { outcome: 'visible', status: 200 };
      }

      if (status === 403 || status === 404) {
        return {
          outcome: 'invalid',
          status,
          reason: `live fetch returned ${status}`,
        };
      }

      if (isTransientStatus(status)) {
        if (attempt === 0) {
          await sleep(retryDelayMs);
          continue;
        }
        return {
          outcome: 'unverifiable',
          status,
          reason: `live fetch unavailable (${status}) after retry`,
        };
      }

      return {
        outcome: 'invalid',
        status,
        reason: `live fetch returned ${status ?? 'no status'}`,
      };
    } catch (err) {
      if (attempt === 0) {
        await sleep(retryDelayMs);
        continue;
      }
      return {
        outcome: 'unverifiable',
        status: null,
        reason: `live fetch error (${err?.name || 'Error'}) after retry`,
      };
    }
  }

  return {
    outcome: 'unverifiable',
    status: null,
    reason: 'live fetch unavailable after retry',
  };
}

/**
 * Extracts the caller's Atlassian `accountId` from all documented Forge Rovo
 * action locations (`context.principal.accountId`, `context.accountId`, and
 * `payload.context.accountId`), returning the first non-empty trimmed string.
 *
 * @param {object} payload - Rovo action input payload.
 * @param {object} context - Forge invocation context.
 * @returns {string} Caller accountId or empty string.
 */
function extractCallerAccountId(payload, context) {
  const candidates = [
    context?.principal?.accountId,
    context?.accountId,
    payload?.context?.accountId,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * Loads a run by `runId`, checks `runref:<runId>` issueKey integrity, and
 * enforces ownership (`run.createdBy === callerAccountId`).
 * Returns either `{ run }` or `{ errorMessage }`.
 *
 * @param {object} payload - Action payload containing `runId`.
 * @param {object} context - Forge action context containing `principal.accountId` / `accountId`.
 * @param {object} deps - Dependency overrides for tests.
 * @returns {Promise<{ run?: object, errorMessage?: string }>}
 */
async function loadAndAuthorizeRun(payload, context, deps = {}) {
  const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : '';
  const logAuth = ({ outcome, refFound, refMatches, hasOwner, hasCaller }) => {
    console.log(
      '[rovo:auth]',
      JSON.stringify({ runId, outcome, refFound, refMatches, hasOwner, hasCaller })
    );
  };

  if (!runId) {
    logAuth({
      outcome: 'missing_run_id',
      refFound: false,
      refMatches: false,
      hasOwner: false,
      hasCaller: Boolean(extractCallerAccountId(payload, context)),
    });
    return { errorMessage: RUN_NOT_FOUND_MESSAGE };
  }

  let loaded;
  if (typeof deps.loadRunById === 'function') {
    loaded = await deps.loadRunById(runId);
  } else {
    loaded = await defaultLoadRunById(runId, {
      ...(deps.storage !== undefined ? { storage: deps.storage } : {}),
    });
  }

  const callerAccountId = extractCallerAccountId(payload, context);

  if (!loaded || typeof loaded !== 'object') {
    logAuth({
      outcome: 'not_found',
      refFound: false,
      refMatches: false,
      hasOwner: false,
      hasCaller: Boolean(callerAccountId),
    });
    return { errorMessage: RUN_NOT_FOUND_MESSAGE };
  }

  // Support injectable loaders returning either `runRecord` or `{ runRecord, refIssueKey }`.
  const hasWrapper = Object.prototype.hasOwnProperty.call(loaded, 'runRecord');
  const run = hasWrapper ? loaded.runRecord : loaded;
  const refIssueKey = hasWrapper && typeof loaded.refIssueKey === 'string'
    ? loaded.refIssueKey.trim()
    : null;

  if (!run || typeof run !== 'object') {
    logAuth({
      outcome: 'not_found',
      refFound: refIssueKey !== null,
      refMatches: false,
      hasOwner: false,
      hasCaller: Boolean(callerAccountId),
    });
    return { errorMessage: RUN_NOT_FOUND_MESSAGE };
  }

  const refMatches = refIssueKey === null || refIssueKey === run.issueKey;
  if (!refMatches) {
    logAuth({
      outcome: 'ref_mismatch',
      refFound: true,
      refMatches: false,
      hasOwner: Boolean(typeof run?.createdBy === 'string' && run.createdBy.trim()),
      hasCaller: Boolean(callerAccountId),
    });
    return { errorMessage: RUN_NOT_FOUND_MESSAGE };
  }

  const ownerAccountId =
    typeof run?.createdBy === 'string' ? run.createdBy.trim() : '';

  if (!ownerAccountId || !callerAccountId || ownerAccountId !== callerAccountId) {
    logAuth({
      outcome: 'owner_mismatch',
      refFound: true,
      refMatches: true,
      hasOwner: Boolean(ownerAccountId),
      hasCaller: Boolean(callerAccountId),
    });
    return { errorMessage: RUN_WRONG_OWNER_MESSAGE };
  }

  logAuth({
    outcome: 'ok',
    refFound: true,
    refMatches: true,
    hasOwner: true,
    hasCaller: true,
  });
  return { run };
}

/**
 * Core implementation of the `get-impact-context` Rovo action (§3.4).
 * Never throws; returns a JSON string of bounded context (<= 50 KB) or a
 * plain error string if the run is missing or owned by another user.
 *
 * @param {{ runId?: string }} payload - Rovo action inputs.
 * @param {{ accountId?: string }} context - Forge invocation context.
 * @param {object} [deps={}] - Injectable dependencies for unit tests.
 * @returns {Promise<string>} JSON string or plain error message.
 */
export async function getImpactContext(payload = {}, context = {}, deps = {}) {
  try {
    const auth = await loadAndAuthorizeRun(payload, context, deps);
    if (auth.errorMessage) {
      return auth.errorMessage;
    }

    const { run } = auth;
    const candidates = buildContextCandidates(run);
    const requirement = {
      key: String(run.issueKey || ''),
      summary: String(run.issueSnapshot?.summary || run.requirement?.summary || ''),
      oldText: String(
        run.inputs?.oldText || run.changeRecord?.oldText || run.requirement?.oldText || ''
      ),
      newText: String(
        run.inputs?.newText || run.changeRecord?.newText || run.requirement?.newText || ''
      ),
    };

    const bounded = truncateContextPayload(
      {
        runId: String(run.runId || payload.runId || ''),
        requirement,
        candidates,
      },
      MAX_CONTEXT_BYTES
    );

    const serialized = JSON.stringify(bounded);
    console.log(
      '[rovo:get-impact-context]',
      JSON.stringify({
        runId: bounded.runId,
        candidateCount: bounded.candidates.length,
        bytes: Buffer.byteLength(serialized, 'utf8'),
      })
    );

    return serialized;
  } catch (err) {
    console.error(
      '[rovo:get-impact-context] error',
      JSON.stringify({ name: err?.name || 'Error' })
    );
    return RUN_NOT_FOUND_MESSAGE;
  }
}

/**
 * Core implementation of the `submit-impact-report` Rovo action (§3.4 & §3.5).
 * Parses JSON, validates schema, re-fetches every cited issue/page via `asUser`,
 * verifies quote substrings, drops invalid claims without fabricating fixes,
 * enforces proposal target & risk rules, saves the report + proposal snapshot,
 * and returns a short summary string with no Jira write instructions.
 *
 * @param {{ runId?: string, reportJson?: string }} payload - Rovo action inputs.
 * @param {{ accountId?: string }} context - Forge invocation context.
 * @param {object} [deps={}] - Injectable dependencies for unit tests.
 * @returns {Promise<string>} Plain-text acceptance/rejection summary.
 */
export async function submitImpactReport(payload = {}, context = {}, deps = {}) {
  const startedAtMs = (typeof deps.nowFn === 'function' ? deps.nowFn : Date.now)();

  try {
    const auth = await loadAndAuthorizeRun(payload, context, deps);
    if (auth.errorMessage) {
      return auth.errorMessage;
    }

    const { run } = auth;
    if (run.status === 'cancelled') {
      return 'This run was cancelled by the user.';
    }

    const rawReportJson = payload?.reportJson;
    if (typeof rawReportJson !== 'string' || !rawReportJson.trim()) {
      return `Invalid JSON: reportJson must be a non-empty JSON string. ${REPORT_SCHEMA_HINT}`;
    }

    // Step 1: Parse JSON.
    let parsed;
    try {
      parsed = JSON.parse(rawReportJson);
    } catch (err) {
      return `Invalid JSON: ${err?.message || 'parse error'}. ${REPORT_SCHEMA_HINT}`;
    }

    // Step 2: Validate fixed report schema (§3.5).
    const schemaCheck = validateReportSchema(parsed);
    if (!schemaCheck.valid) {
      return `Schema validation failed: ${schemaCheck.errors.join('; ')}. ${REPORT_SCHEMA_HINT}`;
    }
    const reportInput = schemaCheck.normalized;

    // Step 3: Build canonical candidates and live `asUser` clients.
    const candidates = buildContextCandidates(run);
    const candidateById = new Map(candidates.map((c) => [c.citationId, c]));
    const allowedTargetKeys = new Set(
      candidates
        .filter((c) => c.kind === 'issue')
        .map((c) => c.citationId.slice('issue:'.length))
    );
    if (run.issueKey) {
      allowedTargetKeys.add(String(run.issueKey));
    }

    const routeFn = typeof deps.routeFn === 'function' ? deps.routeFn : forgeRoute;
    const requestJira =
      typeof deps.requestJira === 'function'
        ? deps.requestJira
        : (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
    const requestConfluence =
      typeof deps.requestConfluence === 'function'
        ? deps.requestConfluence
        : (pathRoute, options) => api.asUser().requestConfluence(pathRoute, options);

    // Cache live re-fetches per citationId for this submission so shared citations are fetched once.
    const liveCheckCache = new Map();
    const retryDelayMs =
      typeof deps.retryDelayMs === 'number' ? deps.retryDelayMs : DEFAULT_RETRY_DELAY_MS;
    async function checkLive(citationId) {
      if (liveCheckCache.has(citationId)) {
        return liveCheckCache.get(citationId);
      }
      const outcome = await verifyCitationLive(citationId, {
        requestJira,
        requestConfluence,
        routeFn,
        retryDelayMs,
      });
      liveCheckCache.set(citationId, outcome);
      return outcome;
    }

    const counts = {
      total: 0,
      valid: 0,
      snippetValid: 0,
      dropped: 0,
      unverifiable: 0,
    };
    const rejectedReasons = [];

    /**
     * Validates a single claim (`item`, `outdatedDoc`, or `conflictingDecision`).
     * Never mutates or repairs invalid claims — returns `true` only if all checks pass.
     * Transient 429/5xx failures after retry increment `unverifiable` separately
     * from invalid citation `dropped` counts.
     */
    async function validateClaim(claim, claimId) {
      counts.total += 1;

      const candidate = candidateById.get(claim.citationId);
      if (!candidate) {
        counts.dropped += 1;
        rejectedReasons.push(`${claimId}: unknown citationId ${claim.citationId}`);
        return false;
      }

      const live = await checkLive(claim.citationId);
      if (live.outcome === 'unverifiable') {
        counts.unverifiable += 1;
        rejectedReasons.push(
          `${claimId}: ${live.reason || 'live citation unverifiable'}`
        );
        return false;
      }
      if (live.outcome !== 'visible') {
        counts.dropped += 1;
        rejectedReasons.push(`${claimId}: ${live.reason || 'live citation check failed'}`);
        return false;
      }
      counts.valid += 1;

      if (typeof claim.quote !== 'string' || claim.quote.trim().length > MAX_QUOTE_CHARS) {
        counts.dropped += 1;
        rejectedReasons.push(`${claimId}: quote exceeds ${MAX_QUOTE_CHARS} characters`);
        return false;
      }

      if (!verifyQuoteMatch(claim.quote, candidate.text)) {
        counts.dropped += 1;
        rejectedReasons.push(`${claimId}: quote not found in candidate text`);
        return false;
      }

      counts.snippetValid += 1;
      return true;
    }

    // Validate all claims in order: items, outdatedDocs, conflictingDecisions.
    const survivingItems = [];
    for (const item of reportInput.items) {
      const ok = await validateClaim(item, item.id);
      if (ok) {
        survivingItems.push(item);
      }
    }

    const survivingOutdatedDocs = [];
    for (let i = 0; i < reportInput.outdatedDocs.length; i += 1) {
      const doc = reportInput.outdatedDocs[i];
      const docId = doc.id || `outdatedDoc-${i + 1}`;
      const ok = await validateClaim(doc, docId);
      if (ok) {
        survivingOutdatedDocs.push(doc);
      }
    }

    const survivingConflictingDecisions = [];
    for (let i = 0; i < reportInput.conflictingDecisions.length; i += 1) {
      const dec = reportInput.conflictingDecisions[i];
      const decId = dec.id || `conflictingDecision-${i + 1}`;
      const ok = await validateClaim(dec, decId);
      if (ok) {
        survivingConflictingDecisions.push(dec);
      }
    }

    // Step 4: Validate proposals against strict type map, surviving items, and allowed target issue keys.
    const survivingItemById = new Map(survivingItems.map((item) => [item.id, item]));
    const validRovoProposals = [];
    const rejectedProposals = [];

    for (const proposal of reportInput.proposals.slice(0, MAX_PROPOSALS)) {
      const mappedType = mapRovoProposalType(proposal.type);
      if (!mappedType) {
        rejectedProposals.push(`${proposal.id}: unsupported proposal type "${proposal.type}"`);
        continue;
      }

      const survivingEvidenceIds = proposal.evidenceIds.filter((id) =>
        survivingItemById.has(id)
      );
      if (survivingEvidenceIds.length === 0) {
        rejectedProposals.push(`${proposal.id}: no surviving evidenceIds`);
        continue;
      }

      if (proposal.targets.length === 0) {
        rejectedProposals.push(`${proposal.id}: empty targets`);
        continue;
      }

      const invalidTargets = proposal.targets.filter((key) => !allowedTargetKeys.has(key));
      if (invalidTargets.length > 0) {
        rejectedProposals.push(
          `${proposal.id}: invalid target(s) ${invalidTargets.join(', ')}`
        );
        continue;
      }

      validRovoProposals.push({
        ...proposal,
        evidenceIds: survivingEvidenceIds,
        // Force update_description to high risk (override any agent-provided value).
        risk: proposal.type === 'update_description' ? 'high' : proposal.risk,
      });
    }

    const normalizedProposals = normalizeRovoProposalsForExecutor(
      validRovoProposals,
      run,
      survivingItemById
    );
    const proposalHash = computeProposalHash(normalizedProposals);

    // Step 5: Store the canonical §3.5 report ONLY (no duplicated derived view arrays in KVS).
    const nowMs = (typeof deps.nowFn === 'function' ? deps.nowFn : Date.now)();
    const finishedAt = new Date(nowMs).toISOString();
    const waitBaseMs = Date.parse(run.agentRequestedAt || run.startedAt || '');
    const agentWaitDurationMs = Number.isFinite(waitBaseMs)
      ? Math.max(0, nowMs - waitBaseMs)
      : null;

    const report = {
      summary: reportInput.summary,
      items: survivingItems,
      outdatedDocs: survivingOutdatedDocs,
      conflictingDecisions: survivingConflictingDecisions,
      thinEvidence: reportInput.thinEvidence,
    };

    const proposalId = `prop-${run.runId}`;
    const updatedRun = appendRunEvent(
      {
        ...run,
        status: 'report_ready',
        stage: 'done',
        stageProgress: { done: 4, total: 4 },
        source: 'rovo',
        usedFallback: false,
        citations: counts,
        report,
        proposals: normalizedProposals,
        proposalId,
        proposalHash,
        proposed: normalizedProposals.map((p) => p.id),
        finishedAt,
        agentWaitDurationMs,
      },
      {
        actor: 'Rovo',
        text: `Validated ${counts.snippetValid} of ${counts.total} citations (${counts.dropped} dropped, ${counts.unverifiable} unverifiable)`,
        at: finishedAt,
      }
    );

    const proposalPayload = {
      proposalId,
      proposalHash,
      runId: run.runId,
      issueKey: run.issueKey,
      status: 'pending',
      report,
      proposals: normalizedProposals,
      citations: counts,
      source: 'rovo',
      createdAt: finishedAt,
    };

    if (typeof deps.saveReport === 'function') {
      await deps.saveReport(updatedRun, proposalPayload);
    } else {
      await defaultSaveReport(updatedRun, proposalPayload, {
        ...(deps.storage !== undefined ? { storage: deps.storage } : {}),
      });
    }

    console.log(
      '[rovo:submit-impact-report]',
      JSON.stringify({
        runId: run.runId,
        ...counts,
        proposalHash,
        acceptedProposals: normalizedProposals.length,
        rejectedProposals: rejectedProposals.length,
        durationMs: Math.max(0, nowMs - startedAtMs),
      })
    );

    const allRejected = [...rejectedReasons, ...rejectedProposals];
    let message = `Accepted ${counts.snippetValid} claims, rejected ${counts.dropped}`;
    if (counts.unverifiable > 0) {
      message += `, unverifiable ${counts.unverifiable}`;
    }
    message += '.';
    if (allRejected.length > 0) {
      message += ` Rejected: ${allRejected.join('; ')}.`;
    }
    return message;
  } catch (err) {
    console.error(
      '[rovo:submit-impact-report] error',
      JSON.stringify({ name: err?.name || 'Error' })
    );
    return 'Unable to process the impact report right now. Please try again.';
  }
}

/**
 * Forge Rovo action handler entry point for `get-impact-context`.
 * Logs payload and context key names (never values) once per cold start.
 *
 * @param {object} payload - Action input payload from Rovo.
 * @param {object} context - Forge invocation context.
 * @returns {Promise<string>}
 */
export async function getImpactContextHandler(payload, context) {
  if (!loggedGetContextKeys) {
    loggedGetContextKeys = true;
    console.log(
      '[rovo:get-impact-context] keys',
      JSON.stringify({
        payloadKeys: Object.keys(payload || {}),
        contextKeys: Object.keys(context || {}),
        principalKeys: Object.keys(context?.principal || {}),
        payloadContextKeys: Object.keys(payload?.context || {}),
      })
    );
  }
  return getImpactContext(payload, context);
}

/**
 * Forge Rovo action handler entry point for `submit-impact-report`.
 * Logs payload and context key names (never values) once per cold start.
 *
 * @param {object} payload - Action input payload from Rovo.
 * @param {object} context - Forge invocation context.
 * @returns {Promise<string>}
 */
export async function submitImpactReportHandler(payload, context) {
  if (!loggedSubmitReportKeys) {
    loggedSubmitReportKeys = true;
    console.log(
      '[rovo:submit-impact-report] keys',
      JSON.stringify({
        payloadKeys: Object.keys(payload || {}),
        contextKeys: Object.keys(context || {}),
        principalKeys: Object.keys(context?.principal || {}),
        payloadContextKeys: Object.keys(payload?.context || {}),
      })
    );
  }
  return submitImpactReport(payload, context);
}
