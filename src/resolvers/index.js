import Resolver from '@forge/resolver';
import api from '@forge/api';
import {
  addRequirementLabel,
  findRelatedIssues,
  getIssueSummary,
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

/**
 * Reads the current Jira issue's summary, status, and labels as the logged-in user.
 * Called automatically when the ContextLedger issue panel opens.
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
  const previousText = typeof req.payload?.previousText === 'string' ? req.payload.previousText : '';
  return findRelatedIssues(issueKey, requestJira, undefined, { previousText });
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

export const handler = resolver.getDefinitions();
