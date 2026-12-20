import Resolver from '@forge/resolver';
import api from '@forge/api';
import {
  addRequirementLabel,
  applyApprovedChanges,
  cancelAnalysisRun,
  findRelatedIssues,
  generateBasicReport,
  getIssueRunHistory,
  getIssueSummary,
  getRun,
  getRunStatus,
  rejectProposal,
  retryFailedAction,
  searchWithManualTerms,
  skipFailedAction,
  startAnalysisRun,
  startRun,
  undoAllApplied,
  undoAppliedAction,
} from '../services/jiraIssues.js';

const resolver = new Resolver();

/**
 * Helper to extract the target Jira issue key from either the explicit
 * frontend payload or Forge's product extension context.
 *
 * @param {object} req - Forge resolver request object.
 * @returns {string} Jira issue key.
 */
function resolveIssueKey(req) {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Could not determine Jira issue key from request context.');
  }
  return issueKey;
}

function resolveAccountId(req) {
  const raw = req.context?.accountId || req.context?.principal?.accountId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Reads the current Jira issue's summary, status, labels, environment metadata,
 * changeRecord, pendingReview, activeRun, and latestRun as the logged-in user.
 */
resolver.define('getIssueSummary', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const { issuelinks: _omit, ...issue } = await getIssueSummary(issueKey, requestJira);
  return issue;
});

/**
 * Finds related Jira issues for the current requirement issue using:
 * 1. Direct Jira issue links.
 * 2. Project-scoped JQL text search.
 * Runs as the logged-in user so Jira permissions are always enforced.
 */
resolver.define('findRelatedIssues', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const requestConfluence = (pathRoute, options) =>
    api.asUser().requestConfluence(pathRoute, options);

  // Forward optional requirement diff texts so termRanking can boost added/removed terms.
  // Support both oldText/newText and backwards-compatible previousText.
  const oldText = typeof req.payload?.oldText === 'string' ? req.payload.oldText : '';
  const newText = typeof req.payload?.newText === 'string' ? req.payload.newText : '';
  const previousText = typeof req.payload?.previousText === 'string' ? req.payload.previousText : '';
  const manualTerms = Array.isArray(req.payload?.manualTerms) ? req.payload.manualTerms : undefined;

  return findRelatedIssues(issueKey, requestJira, undefined, {
    oldText,
    newText,
    previousText,
    manualTerms,
    requestConfluence,
  });
});

/**
 * Starts a background impact analysis run: executes Jira + Confluence retrieval as the
 * logged-in user BEFORE queueing, saves the initial run record in KVS,
 * and pushes `{ issueKey, runId }` onto `impact-analysis-queue`.
 */
resolver.define('startAnalysisRun', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const requestConfluence = (pathRoute, options) =>
    api.asUser().requestConfluence(pathRoute, options);

  const oldText = typeof req.payload?.oldText === 'string' ? req.payload.oldText : '';
  const newText = typeof req.payload?.newText === 'string' ? req.payload.newText : '';
  const previousText = typeof req.payload?.previousText === 'string' ? req.payload.previousText : '';
  const manualTerms = Array.isArray(req.payload?.manualTerms) ? req.payload.manualTerms : undefined;
  const trigger = req.payload?.trigger === 'auto' ? 'auto' : 'manual';
  const accountId = resolveAccountId(req);

  return startAnalysisRun(
    { issueKey, oldText, newText, previousText, manualTerms, trigger, accountId },
    requestJira,
    undefined,
    { requestConfluence }
  );
});

/**
 * Starts a Rovo-backed analysis run: executes Jira + Confluence retrieval in parallel
 * as the logged-in user, stores capped candidate text in KVS with `status: 'awaiting_agent'`,
 * and writes `runref:<runId>` so the agent actions can authorize and look up the run.
 */
resolver.define('startRun', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const requestConfluence = (pathRoute, options) =>
    api.asUser().requestConfluence(pathRoute, options);

  const oldText = typeof req.payload?.oldText === 'string' ? req.payload.oldText : '';
  const newText = typeof req.payload?.newText === 'string' ? req.payload.newText : '';
  const previousText = typeof req.payload?.previousText === 'string' ? req.payload.previousText : '';
  const manualTerms = Array.isArray(req.payload?.manualTerms) ? req.payload.manualTerms : undefined;
  const trigger = req.payload?.trigger === 'auto' ? 'auto' : 'manual';
  const accountId = resolveAccountId(req);

  return startRun(
    { issueKey, oldText, newText, previousText, manualTerms, trigger, accountId },
    requestJira,
    undefined,
    { requestConfluence }
  );
});

/**
 * Polls a run record in Forge KVS (expiring `awaiting_agent` after 5 minutes).
 * When `promoteLatest` is true, promotes the run-scoped proposal to `:latest`.
 */
resolver.define('getRun', async (req) => {
  const issueKey = resolveIssueKey(req);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  const promoteLatest = Boolean(req.payload?.promoteLatest);
  return getRun({ issueKey, runId, promoteLatest });
});

/**
 * Switches to the deterministic queue fallback (`source: 'deterministic'`, `usedFallback: true`).
 * Reuses an existing run's retrieved snapshot when `runId` is provided.
 */
resolver.define('generateBasicReport', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const requestConfluence = (pathRoute, options) =>
    api.asUser().requestConfluence(pathRoute, options);

  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  const oldText = typeof req.payload?.oldText === 'string' ? req.payload.oldText : '';
  const newText = typeof req.payload?.newText === 'string' ? req.payload.newText : '';
  const previousText = typeof req.payload?.previousText === 'string' ? req.payload.previousText : '';
  const manualTerms = Array.isArray(req.payload?.manualTerms) ? req.payload.manualTerms : undefined;
  const trigger = req.payload?.trigger === 'auto' ? 'auto' : 'manual';
  const accountId = resolveAccountId(req);

  return generateBasicReport(
    { issueKey, runId, oldText, newText, previousText, manualTerms, trigger, accountId },
    requestJira,
    undefined,
    { requestConfluence }
  );
});

/**
 * Polls the current state of an analysis run in Forge KVS.
 */
resolver.define('getRunStatus', async (req) => {
  const issueKey = resolveIssueKey(req);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  return getRunStatus({ issueKey, runId });
});

/**
 * Cancels an in-progress analysis run in Forge KVS while keeping partial
 * retrieval results already stored on the run record.
 */
resolver.define('cancelAnalysisRun', async (req) => {
  const issueKey = resolveIssueKey(req);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : '';
  return cancelAnalysisRun({ issueKey, runId });
});

/**
 * Re-runs Jira and Confluence retrieval ONLY (as the logged-in user) using user-edited manual
 * search terms and updates the run trace in Forge KVS.
 */
resolver.define('searchWithManualTerms', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const requestConfluence = (pathRoute, options) =>
    api.asUser().requestConfluence(pathRoute, options);
  const manualTerms = Array.isArray(req.payload?.manualTerms) ? req.payload.manualTerms : [];
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  return searchWithManualTerms(
    { issueKey, manualTerms, runId },
    requestJira,
    undefined,
    { requestConfluence }
  );
});

/**
 * Returns the run trace history (up to 50 runs) and summary counts for the issue.
 */
resolver.define('getRunHistory', async (req) => {
  const issueKey = resolveIssueKey(req);
  return getIssueRunHistory({ issueKey });
});

/**
 * Adds the `requirement` label to the current Jira issue as the logged-in user.
 * Requires the `write:jira-work` scope in manifest.yml.
 */
resolver.define('addRequirementLabel', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  return addRequirementLabel(issueKey, requestJira);
});

/**
 * Applies user-approved proposal actions from the panel approval gate.
 * Runs only as a panel resolver using the logged-in user's Jira permissions.
 */
resolver.define('applyApprovedChanges', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  const proposalId = typeof req.payload?.proposalId === 'string' ? req.payload.proposalId : undefined;
  const proposalHash = typeof req.payload?.proposalHash === 'string' ? req.payload.proposalHash : undefined;
  const proposalVersion =
    typeof req.payload?.proposalVersion === 'string' ? req.payload.proposalVersion : undefined;
  const approvedIds = Array.isArray(req.payload?.approvedIds) ? req.payload.approvedIds : [];
  return applyApprovedChanges(
    { issueKey, runId, proposalId, proposalHash, proposalVersion, approvedIds },
    requestJira
  );
});

/**
 * Rejects the stored pending proposal for the current Jira issue in Forge KVS
 * without making any changes in Jira.
 */
resolver.define('rejectProposal', async (req) => {
  const issueKey = resolveIssueKey(req);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  return rejectProposal({ issueKey, runId });
});

/**
 * Retries a single failed proposal action as the logged-in user after
 * re-checking the stored proposal in Forge KVS.
 */
resolver.define('retryFailedAction', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  const actionId = typeof req.payload?.actionId === 'string' ? req.payload.actionId : '';
  return retryFailedAction({ issueKey, runId, actionId }, requestJira);
});

/**
 * Marks a failed proposal action as skipped and records an audit trail event.
 */
resolver.define('skipFailedAction', async (req) => {
  const issueKey = resolveIssueKey(req);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : '';
  const actionId = typeof req.payload?.actionId === 'string' ? req.payload.actionId : '';
  return skipFailedAction({ issueKey, runId, actionId });
});

/**
 * Undoes a single applied action after verifying current Jira state matches
 * the stored undo snapshot.
 */
resolver.define('undoAppliedAction', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  const actionId = typeof req.payload?.actionId === 'string' ? req.payload.actionId : '';
  return undoAppliedAction({ issueKey, runId, actionId }, requestJira);
});

/**
 * Sequentially attempts to undo all applied actions in a run.
 */
resolver.define('undoAllApplied', async (req) => {
  const issueKey = resolveIssueKey(req);
  const requestJira = (pathRoute, options) => api.asUser().requestJira(pathRoute, options);
  const runId = typeof req.payload?.runId === 'string' ? req.payload.runId : undefined;
  return undoAllApplied({ issueKey, runId }, requestJira);
});

export const handler = resolver.getDefinitions();
