import api, { getAppContext, route as forgeRoute } from '@forge/api';
import { Queue } from '@forge/events';
import { findRelatedPages } from '../confluencePages.js';
import {
  buildCqlQueries,
  buildJqlQuery,
  rankSearchTerms,
} from './termRanking.js';
import {
  appendRunEvent,
  buildChangeKey,
  buildProposalKey,
  buildRunProposalKey,
  createRunRecord,
  generateRunId,
  getLatestAndActiveRun,
  getRunHistory as loadRunHistory,
  getRunRecord,
  getUndoRecord,
  readKvsSafe,
  sanitizeKvsSegment,
  saveRunRecord,
  saveUndoRecord,
  updateRunRecord,
  writeKvsSafe,
} from './runStore.js';

/**
 * Maximum number of Jira issues fetched from the project-scoped JQL search.
 */
const MAX_JQL_RESULTS = 20;

/**
 * Maximum plain-text length stored per retrieved candidate inside `retrieved.*.text`
 * for Rovo context payloads and quote verification.
 */
const MAX_CANDIDATE_TEXT_CHARS = 1500;

/**
 * Maximum time a run may stay in `awaiting_agent` before expiring with `agent_timeout`.
 */
export const AGENT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Normalizes and truncates candidate text for KVS storage and quote verification.
 *
 * @param {...string} parts - Text fragments (e.g. summary and description).
 * @returns {string} Capped plain text string (<= 1500 chars).
 */
function buildCappedCandidateText(...parts) {
  const combined = parts
    .filter((part) => typeof part === 'string' && part.trim())
    .map((part) => part.trim())
    .join('\n');
  if (combined.length <= MAX_CANDIDATE_TEXT_CHARS) {
    return combined;
  }
  return combined.slice(0, MAX_CANDIDATE_TEXT_CHARS);
}

/**
 * Recursively converts a Jira v3 Atlassian Document Format (ADF) node into plain text.
 * Jira Cloud REST API v3 returns issue descriptions as structured ADF JSON objects
 * rather than plain strings.
 *
 * @param {unknown} node - An ADF node, string, array, or null/undefined.
 * @returns {string} Extracted plain text.
 */
export function extractAdfText(node) {
  if (!node) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(extractAdfText).filter(Boolean).join(' ');
  }
  if (typeof node !== 'object') {
    return '';
  }

  // Leaf text node in ADF.
  if (node.type === 'text' && typeof node.text === 'string') {
    return node.text;
  }
  if (node.type === 'hardBreak') {
    return ' ';
  }

  // Recurse into child content nodes (paragraphs, lists, headings, etc.).
  if (Array.isArray(node.content)) {
    return node.content.map(extractAdfText).filter(Boolean).join(' ');
  }

  return '';
}

/**
 * Helper to call a Jira REST endpoint and parse its JSON response,
 * throwing a descriptive error if Jira returns a non-2xx status.
 *
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {*} pathRoute - Route object created by `@forge/api`'s `route` tag.
 * @param {RequestInit} [options] - Fetch options (method, headers, body).
 * @returns {Promise<any>} Parsed JSON body.
 */
async function fetchJiraJson(requestJira, pathRoute, options = {}) {
  const response = await requestJira(pathRoute, {
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Jira API error (${response.status}): ${errorText}`);
  }

  return response.json();
}

/**
 * Safely checks whether the app is running in a Forge DEVELOPMENT environment.
 * Wrapped in try/catch because `getAppContext()` throws outside the Forge runtime.
 *
 * @param {Function} [getAppContextFn=getAppContext] - Optional override for unit tests.
 * @returns {boolean} True when environmentType is `'DEVELOPMENT'`.
 */
function resolveIsDevelopment(getAppContextFn = getAppContext) {
  try {
    return getAppContextFn()?.environmentType === 'DEVELOPMENT';
  } catch {
    return false;
  }
}

/**
 * Extracts a Jira project key from issue fields, falling back to the issue key
 * prefix before `'-'` (e.g. `"ENGS-26"` -> `"ENGS"`).
 *
 * @param {string} issueKey - Jira issue key.
 * @param {object} [fields] - Jira issue fields object.
 * @returns {string} Project key or empty string.
 */
function extractProjectKey(issueKey, fields) {
  if (fields?.project?.key) {
    return fields.project.key;
  }
  if (typeof issueKey === 'string' && issueKey.includes('-')) {
    return issueKey.split('-')[0];
  }
  return '';
}

/**
 * Fetches core metadata for a Jira issue (key, summary, labels, status, project)
 * along with Forge environment metadata (`isDevelopment`) and any persisted
 * `changeRecord` / `pendingReview` from Forge KVS.
 * Used when the panel first opens to display the requirement context.
 *
 * @param {string} issueKey - Jira issue key (e.g., "PAY-12").
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @param {{ storage?: object | null, getAppContextFn?: Function }} [options={}] - Optional overrides for testing.
 * @returns {Promise<object>} Normalized issue summary object.
 */
export async function getIssueSummary(issueKey, requestJira, routeFn = forgeRoute, options = {}) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const data = await fetchJiraJson(
    requestJira,
    routeFn`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,status,issuetype,issuelinks,project`
  );

  const fields = data.fields || {};
  const resolvedKey = data.key || issueKey;
  const descriptionText = extractAdfText(fields.description).trim();
  const labels = Array.isArray(fields.labels) ? fields.labels : [];

  const [changeRecord, rawProposal, runSummary] = await Promise.all([
    readKvsSafe(buildChangeKey(resolvedKey), opts.storage),
    readKvsSafe(buildProposalKey(resolvedKey), opts.storage),
    getLatestAndActiveRun(resolvedKey, { storage: opts.storage }),
  ]);

  // Only surface active proposals as pendingReview (ignore rejected or fully applied ones).
  const pendingReview =
    rawProposal &&
    typeof rawProposal === 'object' &&
    rawProposal.status !== 'rejected' &&
    rawProposal.status !== 'applied'
      ? rawProposal
      : null;

  return {
    key: resolvedKey,
    summary: fields.summary || '',
    descriptionText,
    labels,
    hasRequirementLabel: labels.includes('requirement'),
    status: fields.status?.name || 'Unknown',
    issueType: fields.issuetype?.name || 'Issue',
    projectKey: fields.project?.key || '',
    issuelinks: Array.isArray(fields.issuelinks) ? fields.issuelinks : [],
    isDevelopment: resolveIsDevelopment(opts.getAppContextFn),
    changeRecord: changeRecord && typeof changeRecord === 'object' ? changeRecord : null,
    pendingReview,
    activeRun: runSummary.activeRun,
    latestRun: runSummary.latestRun,
  };
}

/**
 * Builds a concise, single-line excerpt from `text` centered around the first
 * occurrence of `needle`, collapsing whitespace and adding ellipses when truncated.
 *
 * @param {string} text - Source text (summary or description).
 * @param {string} needle - Matched search term.
 * @param {number} [maxLength=80] - Maximum excerpt length.
 * @returns {string} Single-line excerpt.
 */
function buildExcerpt(text, needle, maxLength = 80) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) {
    return '';
  }
  if (clean.length <= maxLength) {
    return clean;
  }

  const index = clean.toLowerCase().indexOf(needle.toLowerCase());
  if (index === -1) {
    return `${clean.slice(0, maxLength - 3).trimEnd()}...`;
  }

  const halfWindow = Math.floor((maxLength - needle.length) / 2);
  const start = Math.max(0, index - halfWindow);
  const end = Math.min(clean.length, start + maxLength);
  const adjustedStart = Math.max(0, end - maxLength);

  const prefix = adjustedStart > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(adjustedStart, end).trim()}${suffix}`;
}

/**
 * Computes which ranked search terms matched a candidate issue's summary or
 * description along with a one-line human-readable `whyMatched` explanation.
 *
 * @param {object} params
 * @param {'link' | 'jql' | 'both'} params.source - Match source.
 * @param {string} params.relation - Explicit link relation or fallback label.
 * @param {string} params.summary - Candidate issue summary.
 * @param {string} params.descriptionText - Candidate issue plain-text description.
 * @param {Array<{ term: string } | string>} params.searchTerms - Ranked search terms.
 * @returns {{ matchedTerms: string[], whyMatched: string }}
 */
function computeMatchedTermsAndWhy({ source, relation, summary, descriptionText, searchTerms }) {
  if (source === 'link') {
    return {
      matchedTerms: [],
      whyMatched: `Linked: ${relation}`,
    };
  }

  const cleanSummary = (summary || '').replace(/\s+/g, ' ').trim();
  const cleanDescription = (descriptionText || '').replace(/\s+/g, ' ').trim();
  const summaryLower = cleanSummary.toLowerCase();
  const descriptionLower = cleanDescription.toLowerCase();

  const summaryMatches = [];
  const descriptionMatches = [];
  const seen = new Set();

  for (const entry of searchTerms || []) {
    const term = typeof entry === 'string' ? entry : entry?.term;
    if (!term || typeof term !== 'string') {
      continue;
    }

    const termLower = term.toLowerCase();
    if (seen.has(termLower)) {
      continue;
    }

    if (summaryLower.includes(termLower)) {
      seen.add(termLower);
      summaryMatches.push(term);
    } else if (descriptionLower.includes(termLower)) {
      seen.add(termLower);
      descriptionMatches.push(term);
    }
  }

  const matchedTerms = [...summaryMatches, ...descriptionMatches];
  let jqlSnippet = 'Matched JQL text search';

  if (matchedTerms.length > 0) {
    const quotedTerms = matchedTerms.slice(0, 3).map((term) => `"${term}"`).join(', ');
    if (summaryMatches.length > 0) {
      const excerpt = buildExcerpt(cleanSummary, summaryMatches[0]);
      jqlSnippet = `Matched ${quotedTerms} in summary: "${excerpt}"`;
    } else {
      const excerpt = buildExcerpt(cleanDescription, descriptionMatches[0]);
      jqlSnippet = `Matched ${quotedTerms} in description: "${excerpt}"`;
    }
  }

  if (source === 'both') {
    return {
      matchedTerms,
      whyMatched: `Linked (${relation}) + ${jqlSnippet}`,
    };
  }

  return {
    matchedTerms,
    whyMatched: jqlSnippet,
  };
}

/**
 * Builds a Forge KVS-safe key for storing the latest retrieval run trace
 * for an issue by replacing whitespace and slashes with underscores.
 *
 * @param {string} issueKey - Jira issue key (e.g. `"PAY-12"`).
 * @returns {string} KVS key such as `trace:PAY-12:latest`.
 */
function buildSafeTraceKey(issueKey) {
  return `trace:${sanitizeKvsSegment(issueKey)}:latest`;
}

/**
 * Computes a deterministic relevance tier (`'High'`, `'Medium'`, `'Low'`) for a
 * candidate Jira issue from link/JQL overlap and the count of matched search terms:
 * - `'High'`: Direct link + JQL match (`both`), direct issue link (`link`), or JQL match with 2+ terms
 * - `'Medium'`: JQL match with 1 matched term
 * - `'Low'`: JQL match with 0 exact term matches (e.g. Jira stemmed match)
 *
 * @param {{ source: 'both' | 'link' | 'jql', matchedTerms: string[] }} params
 * @returns {'High' | 'Medium' | 'Low'} Deterministic relevance tier.
 */
function computeRelevance({ source, matchedTerms }) {
  if (source === 'both' || source === 'link') {
    return 'High';
  }
  const matchCount = Array.isArray(matchedTerms) ? matchedTerms.length : 0;
  if (matchCount >= 2) {
    return 'High';
  }
  if (matchCount === 1) {
    return 'Medium';
  }
  return 'Low';
}

/**
 * Finds related Jira issues for a given requirement issue using two deterministic steps:
 * 1. Direct Jira issue links (`issuelinks` on the issue), always collected independently
 *    of search terms with explicit direction relative to the current issue.
 * 2. Project-scoped JQL text search (`POST /rest/api/3/search/jql`, `ORDER BY updated DESC`,
 *    `maxResults: 20`) using deterministic IDF-ranked terms and phrases from `rankSearchTerms`.
 *
 * Also builds Confluence CQL queries (`decisionCql` and `fallbackCql`) for downstream doc
 * retrieval, annotates each candidate with `projectKey`, `isOtherProject`, `relevance`,
 * `matchedTerms`, and `whyMatched`, and persists a `runTrace` best-effort in Forge KVS.
 *
 * @param {string} issueKey - Jira issue key (e.g., "PAY-12").
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @param {string | { oldText?: string, newText?: string, previousText?: string, changeRecord?: object | null, requestConfluence?: Function | null, storage?: object | null, getAppContextFn?: Function, nowFn?: Function, timeoutMs?: number, maxParallel?: number }} [options={}]
 * @returns {Promise<{
 *   issue: object,
 *   searchTerms: Array<object>,
 *   termRanking: { terms: Array<object>, phrases: string[], N: number | null, usedFallback: boolean },
 *   runTrace: { issueKey: string, projectKey: string, termRanking: object, jql: string, cqlQueries: { decisionCql: string, fallbackCql: string }, candidateCount: number, warnings: string[], retrievalDurationMs: number, ts: number },
 *   relatedIssues: Array<object>,
 *   relatedPages: Array<object>,
 *   searchedPagesCount: number,
 *   warnings: string[],
 *   retrievalDurationMs: number,
 *   changeRecord: object | null
 * }>}
 */
export async function findRelatedIssues(
  issueKey,
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  const opts =
    typeof options === 'string'
      ? { previousText: options }
      : (options && typeof options === 'object' ? options : {});
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  // Measure end-to-end retrieval latency across issue fetch, term ranking, and parallel searches.
  const retrievalStartedMs = nowFn();

  const issue = await getIssueSummary(issueKey, requestJira, routeFn, {
    storage: opts.storage,
    getAppContextFn: opts.getAppContextFn,
  });
  const changeRecord =
    opts.changeRecord !== undefined ? opts.changeRecord : issue.changeRecord;
  const candidatesByKey = new Map();

  // Step 1: Collect directly linked issues independently of search terms.
  for (const link of issue.issuelinks) {
    const isOutward = Boolean(link.outwardIssue);
    const linked = link.outwardIssue || link.inwardIssue;
    if (!linked || !linked.key || linked.key === issue.key) {
      continue;
    }

    const direction = isOutward ? 'outward' : 'inward';
    const rawRelation = isOutward
      ? (link.type?.outward || link.type?.name || 'relates to')
      : (link.type?.inward || link.type?.name || 'relates to');
    // Make relation direction explicit relative to the current issue (e.g., "PAY-12 blocks").
    const relation = `${issue.key} ${rawRelation}`;
    const candidateProjectKey = extractProjectKey(linked.key, linked.fields);

    if (!candidatesByKey.has(linked.key)) {
      candidatesByKey.set(linked.key, {
        key: linked.key,
        projectKey: candidateProjectKey,
        summary: linked.fields?.summary || '',
        descriptionText: extractAdfText(linked.fields?.description).trim(),
        status: linked.fields?.status?.name || 'Unknown',
        issueType: linked.fields?.issuetype?.name || 'Issue',
        source: 'link',
        relation,
        direction,
      });
    }
  }

  // Support oldText/newText, backwards-compatible previousText, and stored changeRecord.
  // When oldText is supplied without an explicit newText, compare against current summary + description.
  const explicitOldText =
    typeof opts.oldText === 'string' && opts.oldText
      ? opts.oldText
      : (typeof opts.previousText === 'string' ? opts.previousText : '');
  const oldText =
    explicitOldText ||
    (typeof changeRecord?.oldText === 'string' ? changeRecord.oldText : '');
  const currentCombinedText = [issue.summary, issue.descriptionText]
    .filter(Boolean)
    .join(' ')
    .trim();
  const explicitNewText = typeof opts.newText === 'string' ? opts.newText : '';
  const storedNewText = typeof changeRecord?.newText === 'string' ? changeRecord.newText : '';
  const newText =
    explicitNewText ||
    (oldText.trim() ? (storedNewText || currentCombinedText) : '');

  // Step 2: Rank search terms deterministically via project IDF + boosts,
  // or use explicit user-supplied manualTerms when re-searching from empty/manual states.
  let termRanking = {
    terms: [],
    phrases: [],
    N: null,
    usedFallback: false,
  };
  const cleanManualTerms = Array.isArray(opts.manualTerms)
    ? Array.from(
        new Set(
          opts.manualTerms
            .filter((entry) => typeof entry === 'string')
            .map((entry) => entry.trim())
            .filter(Boolean)
        )
      )
    : [];

  if (cleanManualTerms.length > 0) {
    const manualEntries = cleanManualTerms.map((term) => ({
      term,
      score: 1,
      df: null,
      idf: null,
      source: 'manual',
      boosts: {},
      generic: false,
      manual: true,
    }));
    const manualPhrases = cleanManualTerms.filter((term) => /\s/.test(term));
    termRanking = {
      terms: manualEntries,
      phrases: manualPhrases,
      N: null,
      usedFallback: false,
      manual: true,
    };
  } else {
    try {
      termRanking = await rankSearchTerms(
        {
          projectKey: issue.projectKey,
          issueKey: issue.key,
          summary: issue.summary,
          description: issue.descriptionText,
          oldText,
          newText,
        },
        {
          requestJira,
          routeFn,
          ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
          ...(opts.nowFn !== undefined ? { nowFn: opts.nowFn } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.maxParallel !== undefined ? { maxParallel: opts.maxParallel } : {}),
        }
      );
    } catch {
      termRanking = {
        terms: [],
        phrases: [],
        N: null,
        usedFallback: true,
      };
    }
  }

  // Step 3: Build OR-joined JQL (ordered by updated DESC) and Confluence CQL queries.
  const jql = buildJqlQuery({
    projectKey: issue.projectKey,
    issueKey: issue.key,
    terms: termRanking.terms,
    phrases: termRanking.phrases,
  });
  const cqlQueries = buildCqlQueries({
    terms: termRanking.terms,
    phrases: termRanking.phrases,
  });

  // Step 4: Execute Jira JQL search and Confluence page search in parallel as the logged-in user.
  // Passing requestConfluence: null explicitly disables Confluence lookup (useful in isolated tests).
  const jiraSearchPromise = jql
    ? fetchJiraJson(
        requestJira,
        routeFn`/rest/api/3/search/jql`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jql,
            maxResults: MAX_JQL_RESULTS,
            fields: ['summary', 'description', 'status', 'issuetype', 'labels', 'project'],
          }),
        }
      )
    : Promise.resolve(null);

  const requestConfluenceFn =
    opts.requestConfluence === null
      ? null
      : (typeof opts.requestConfluence === 'function'
          ? opts.requestConfluence
          : (pathRoute, reqOptions) => api.asUser().requestConfluence(pathRoute, reqOptions));

  // Catch any unexpected Confluence error so Jira retrieval always succeeds with a warning flag.
  const confluenceSearchPromise = requestConfluenceFn
    ? findRelatedPages(
        {
          terms: termRanking.terms,
          phrases: termRanking.phrases,
          issueKey: issue.key,
          projectKey: issue.projectKey,
        },
        {
          requestConfluence: requestConfluenceFn,
          routeFn,
        }
      ).catch(() => ({ pages: [], warnings: ['confluence_unavailable'] }))
    : Promise.resolve({ pages: [], warnings: [] });

  const [searchResult, confluenceResult] = await Promise.all([
    jiraSearchPromise,
    confluenceSearchPromise,
  ]);

  const relatedPages = Array.isArray(confluenceResult?.pages) ? confluenceResult.pages : [];
  const warnings = Array.isArray(confluenceResult?.warnings) ? confluenceResult.warnings : [];

  if (searchResult) {
    const jqlIssues = Array.isArray(searchResult.issues) ? searchResult.issues : [];
    for (const match of jqlIssues) {
      if (!match.key || match.key === issue.key) {
        continue;
      }

      const matchSummary = match.fields?.summary || '';
      const matchDescriptionText = extractAdfText(match.fields?.description).trim();
      const matchProjectKey = extractProjectKey(match.key, match.fields);

      const existing = candidatesByKey.get(match.key);
      if (existing) {
        existing.source = 'both';
        if (match.fields?.project?.key) {
          existing.projectKey = match.fields.project.key;
        } else if (!existing.projectKey && matchProjectKey) {
          existing.projectKey = matchProjectKey;
        }
        if (!existing.summary && matchSummary) {
          existing.summary = matchSummary;
        }
        if (!existing.descriptionText && matchDescriptionText) {
          existing.descriptionText = matchDescriptionText;
        }
      } else {
        candidatesByKey.set(match.key, {
          key: match.key,
          projectKey: matchProjectKey,
          summary: matchSummary,
          descriptionText: matchDescriptionText,
          status: match.fields?.status?.name || 'Unknown',
          issueType: match.fields?.issuetype?.name || 'Issue',
          source: 'jql',
          relation: 'Keyword match',
          direction: null,
        });
      }
    }
  }

  // Order results so linked / both items appear before JQL-only matches,
  // and record projectKey, isOtherProject, relevance, matchedTerms, and whyMatched.
  // Keep full capped plain text separately in `retrieved.issues` so `relatedIssues` stays lean.
  const sourceRank = { both: 0, link: 1, jql: 2 };
  const sortedCandidates = Array.from(candidatesByKey.values()).sort(
    (a, b) => sourceRank[a.source] - sourceRank[b.source]
  );
  const retrievedIssuesWithText = [];
  const relatedIssues = sortedCandidates.map(({ descriptionText, ...candidate }) => {
    const { matchedTerms, whyMatched } = computeMatchedTermsAndWhy({
      source: candidate.source,
      relation: candidate.relation,
      summary: candidate.summary,
      descriptionText,
      searchTerms: termRanking.terms,
    });

    const candidateProjectKey = candidate.projectKey || extractProjectKey(candidate.key);
    const isOtherProject = Boolean(
      candidateProjectKey &&
      issue.projectKey &&
      candidateProjectKey !== issue.projectKey
    );

    const mappedIssue = {
      ...candidate,
      projectKey: candidateProjectKey,
      isOtherProject,
      relevance: computeRelevance({ source: candidate.source, matchedTerms }),
      matchedTerms,
      whyMatched,
    };

    retrievedIssuesWithText.push({
      ...mappedIssue,
      text: buildCappedCandidateText(candidate.summary, descriptionText),
    });

    return mappedIssue;
  });

  const retrievedPagesWithText = relatedPages.map((page) => ({
    ...page,
    text: buildCappedCandidateText(page.title, page.excerpt),
  }));

  // Build and persist the run trace best-effort in Forge KVS.
  const ts = nowFn();
  const retrievalDurationMs = Math.max(0, ts - retrievalStartedMs);
  const runTrace = {
    issueKey: issue.key,
    projectKey: issue.projectKey,
    termRanking,
    jql,
    cqlQueries,
    candidateCount: relatedIssues.length,
    warnings,
    retrievalDurationMs,
    ts,
  };
  await writeKvsSafe(buildSafeTraceKey(issue.key), runTrace, opts.storage);

  // Omit raw issuelinks from the returned issue summary to keep the payload lean.
  // Keep `searchTerms` populated alongside `termRanking` for panel compatibility.
  const { issuelinks: _omit, ...cleanIssue } = issue;
  return {
    issue: cleanIssue,
    searchTerms: termRanking.terms,
    termRanking,
    runTrace,
    relatedIssues,
    relatedPages,
    retrieved: {
      issues: retrievedIssuesWithText,
      pages: retrievedPagesWithText,
    },
    searchedPagesCount: relatedPages.length,
    warnings,
    retrievalDurationMs,
    changeRecord: changeRecord && typeof changeRecord === 'object' ? changeRecord : null,
  };
}

/**
 * Adds the `requirement` label to a Jira issue using the Jira v3 issue update API.
 * Jira returns 204 No Content on success, so this helper checks `response.ok`
 * directly rather than parsing a JSON body.
 *
 * @param {string} issueKey - Jira issue key (e.g., "PAY-12").
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @returns {Promise<{ key: string, label: string, added: boolean }>} Confirmation payload.
 */
export async function addRequirementLabel(issueKey, requestJira, routeFn = forgeRoute) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const response = await requestJira(
    routeFn`/rest/api/3/issue/${issueKey}`,
    {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        update: {
          labels: [{ add: 'requirement' }],
        },
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Jira API error (${response.status}): ${errorText}`);
  }

  return {
    key: issueKey,
    label: 'requirement',
    added: true,
  };
}

/**
 * Converts a plain text string into a minimal Jira v3 Atlassian Document Format (ADF)
 * document. If `value` is already an ADF document object, returns it unchanged.
 *
 * @param {string | object} value - Plain text or ADF doc object.
 * @returns {object} Jira v3 ADF document.
 */
function toAdfDoc(value) {
  if (value && typeof value === 'object' && value.type === 'doc') {
    return value;
  }

  const lines = String(value ?? '').split(/\r?\n/);
  return {
    type: 'doc',
    version: 1,
    content: lines.map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  };
}

/**
 * Executes a single validated proposal action against Jira REST API v3 as the
 * logged-in user (`requestJira`) and captures an undo snapshot for safe reversal.
 *
 * @param {object} item - Stored proposal item.
 * @param {string} parentIssueKey - Root requirement issue key.
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} routeFn - Forge `route` tag helper.
 * @param {() => number} [nowFn=Date.now] - Clock helper.
 * @returns {Promise<{ id: string, title: string, type: string, target: string, status: 'applied' | 'failed', detail: string, undo: object | null }>}
 */
async function executeProposalAction(item, parentIssueKey, requestJira, routeFn, nowFn = Date.now) {
  const actionType = item.type || item.actionType;
  const targetKey = item.targetIssueKey || item.issueKey || parentIssueKey;
  const title = item.title || item.summary || actionType || 'Action';
  const appliedAt = new Date(nowFn()).toISOString();

  if (actionType === 'comment') {
    const rawBody = item.body ?? item.comment ?? item.text ?? item.summary ?? '';
    const commentBody = toAdfDoc(rawBody);
    const created = await fetchJiraJson(
      requestJira,
      routeFn`/rest/api/3/issue/${targetKey}/comment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: commentBody }),
      }
    );
    const createdId = created?.id ? String(created.id) : null;
    return {
      id: item.id,
      title,
      type: actionType,
      target: targetKey,
      status: 'applied',
      detail: createdId
        ? `Added comment ${createdId} to ${targetKey}`
        : `Added comment to ${targetKey}`,
      undo: {
        actionId: item.id,
        type: actionType,
        target: targetKey,
        createdId,
        previousValue: null,
        appliedValue: commentBody,
        appliedAt,
      },
    };
  }

  if (actionType === 'createTask') {
    const projectKey = item.projectKey || extractProjectKey(targetKey);
    if (!projectKey) {
      return {
        id: item.id,
        title,
        type: actionType,
        target: targetKey,
        status: 'failed',
        detail: 'Missing projectKey for createTask.',
        undo: null,
      };
    }

    const fields = {
      project: { key: projectKey },
      issuetype: { name: item.issueType || 'Task' },
      summary: item.summary || item.title || 'Follow-up impact task',
    };
    if (item.description !== undefined && item.description !== null && item.description !== '') {
      fields.description = toAdfDoc(item.description);
    }
    if (Array.isArray(item.labels) && item.labels.length > 0) {
      fields.labels = item.labels;
    }

    const created = await fetchJiraJson(
      requestJira,
      routeFn`/rest/api/3/issue`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields }),
      }
    );
    const createdId = created?.key || null;
    return {
      id: item.id,
      title,
      type: actionType,
      target: createdId || projectKey,
      status: 'applied',
      detail: createdId ? `Created task ${createdId}` : 'Created follow-up task',
      undo: {
        actionId: item.id,
        type: actionType,
        target: createdId || projectKey,
        createdId,
        previousValue: null,
        appliedValue: fields.summary,
        appliedAt,
      },
    };
  }

  if (actionType === 'addLabel') {
    const labelsToAdd = Array.isArray(item.labels)
      ? item.labels.filter(Boolean)
      : (item.label ? [item.label] : []);
    if (labelsToAdd.length === 0) {
      return {
        id: item.id,
        title,
        type: actionType,
        target: targetKey,
        status: 'failed',
        detail: 'No label specified for addLabel.',
        undo: null,
      };
    }

    const response = await requestJira(
      routeFn`/rest/api/3/issue/${targetKey}`,
      {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          update: {
            labels: labelsToAdd.map((label) => ({ add: label })),
          },
        }),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Jira API error (${response.status}): ${errorText}`);
    }
    return {
      id: item.id,
      title,
      type: actionType,
      target: targetKey,
      status: 'applied',
      detail: `Added label(s) ${labelsToAdd.join(', ')} to ${targetKey}`,
      undo: {
        actionId: item.id,
        type: actionType,
        target: targetKey,
        createdId: null,
        previousValue: null,
        appliedValue: labelsToAdd,
        appliedAt,
      },
    };
  }

  if (actionType === 'updateDescription') {
    // Capture the current description best-effort before writing so undo can restore it.
    let previousDescription = null;
    try {
      const currentIssue = await fetchJiraJson(
        requestJira,
        routeFn`/rest/api/3/issue/${targetKey}?fields=description`
      );
      previousDescription = currentIssue?.fields?.description ?? null;
    } catch {
      previousDescription = null;
    }

    const rawDescription = item.description ?? item.newDescription ?? item.text ?? '';
    const appliedAdf = toAdfDoc(rawDescription);
    const response = await requestJira(
      routeFn`/rest/api/3/issue/${targetKey}`,
      {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            description: appliedAdf,
          },
        }),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Jira API error (${response.status}): ${errorText}`);
    }
    return {
      id: item.id,
      title,
      type: actionType,
      target: targetKey,
      status: 'applied',
      detail: `Updated description on ${targetKey}`,
      undo: {
        actionId: item.id,
        type: actionType,
        target: targetKey,
        createdId: null,
        previousValue: previousDescription,
        appliedValue: appliedAdf,
        appliedAt,
      },
    };
  }

  return {
    id: item.id,
    title,
    type: actionType || 'unknown',
    target: targetKey,
    status: 'failed',
    detail: `Unsupported proposal action type: ${actionType || 'unknown'}`,
    undo: null,
  };
}

/**
 * Converts an action execution outcome into a normalized `runRecord.actions` entry.
 *
 * @param {object} outcome - Result from `executeProposalAction` or failure fallback.
 * @returns {object} Action status entry for the run trace.
 */
function toRunActionEntry(outcome) {
  const succeeded = outcome.status === 'applied';
  return {
    id: outcome.id,
    title: outcome.title || outcome.id,
    type: outcome.type || 'unknown',
    target: outcome.target || '',
    status: succeeded ? 'done' : 'failed',
    detail: outcome.detail || '',
    error: succeeded ? null : (outcome.detail || 'Action failed.'),
    undo: outcome.undo || null,
    undoBlocked: false,
    undoBlockedReason: null,
  };
}

/**
 * Merges updated action entries into an existing `runRecord.actions` array by `id`.
 *
 * @param {Array<object>} existingActions
 * @param {Array<object>} nextEntries
 * @returns {Array<object>}
 */
function mergeRunActions(existingActions = [], nextEntries = []) {
  const merged = new Map();
  for (const action of Array.isArray(existingActions) ? existingActions : []) {
    if (action?.id) {
      merged.set(action.id, action);
    }
  }
  for (const entry of nextEntries) {
    if (entry?.id) {
      merged.set(entry.id, entry);
    }
  }
  return Array.from(merged.values());
}

/**
 * Applies user-approved proposal actions from the panel's approval gate.
 * Re-reads the stored proposal from Forge KVS (`proposal:<safeIssueKey>:latest`),
 * validates `proposalId` (if provided) and every `approvedId` before performing any
 * Jira writes, executes each approved action as the logged-in user via `requestJira`,
 * saves per-action undo snapshots, updates both `proposal` and `runRecord` in KVS,
 * and appends audit events.
 *
 * @param {{ issueKey: string, runId?: string, proposalId?: string, approvedIds?: string[] }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, runId: string | null, appliedCount: number, failedCount: number, results: Array<object>, runRecord: object | null }>}
 */
export async function applyApprovedChanges(
  { issueKey, runId, proposalId, proposalHash, proposalVersion, approvedIds = [] } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const proposalKey = buildProposalKey(issueKey);
  const runProposalKey = runId ? buildRunProposalKey(issueKey, runId) : null;

  // Prefer the run-scoped proposal record when runId is supplied so concurrent runs cannot race.
  // Fall back to proposal:<issueKey>:latest only if no run-scoped entry exists (legacy runs).
  let storedProposal = runProposalKey
    ? await readKvsSafe(runProposalKey, opts.storage)
    : null;
  const usedPerRunProposal = Boolean(storedProposal && typeof storedProposal === 'object');
  if (!usedPerRunProposal) {
    storedProposal = await readKvsSafe(proposalKey, opts.storage);
  }

  if (!storedProposal || typeof storedProposal !== 'object') {
    throw new Error(`No stored proposal found for ${issueKey}.`);
  }
  if (storedProposal.status === 'rejected') {
    throw new Error(`Stored proposal for ${issueKey} has already been rejected.`);
  }
  if (
    proposalId !== undefined &&
    proposalId !== null &&
    proposalId !== '' &&
    storedProposal.proposalId &&
    storedProposal.proposalId !== proposalId
  ) {
    throw new Error(
      `Proposal ID mismatch for ${issueKey}: expected ${storedProposal.proposalId}, got ${proposalId}.`
    );
  }
  const expectedHash = proposalHash ?? proposalVersion;
  if (
    expectedHash !== undefined &&
    expectedHash !== null &&
    expectedHash !== '' &&
    storedProposal.proposalHash &&
    storedProposal.proposalHash !== expectedHash
  ) {
    throw new Error(
      `Proposal hash mismatch for ${issueKey}: expected ${storedProposal.proposalHash}, got ${expectedHash}.`
    );
  }

  const effectiveRunId = runId || storedProposal.runId || null;
  const storedItems = Array.isArray(storedProposal.proposals) ? storedProposal.proposals : [];
  const itemsById = new Map(storedItems.map((item) => [item.id, item]));

  // Deduplicate and verify all approved IDs against the stored proposal before writing to Jira.
  const uniqueApprovedIds = [];
  const seenIds = new Set();
  for (const id of Array.isArray(approvedIds) ? approvedIds : []) {
    if (seenIds.has(id)) {
      continue;
    }
    if (!itemsById.has(id)) {
      throw new Error(`Unknown proposal item ID: ${id}`);
    }
    seenIds.add(id);
    uniqueApprovedIds.push(id);
  }

  if (uniqueApprovedIds.length === 0) {
    const existingRun = effectiveRunId
      ? await getRunRecord(issueKey, effectiveRunId, opts)
      : null;
    return {
      issueKey,
      runId: effectiveRunId,
      appliedCount: 0,
      failedCount: 0,
      results: [],
      runRecord: existingRun,
    };
  }

  const results = [];
  const actionEntries = [];

  for (const id of uniqueApprovedIds) {
    const item = itemsById.get(id);
    const actionType = item.type || item.actionType || 'unknown';
    const targetKey = item.targetIssueKey || item.issueKey || issueKey;
    const title = item.title || item.summary || actionType;

    try {
      const outcome = await executeProposalAction(item, issueKey, requestJira, routeFn, nowFn);
      if (outcome.status === 'applied' && outcome.undo && effectiveRunId) {
        await saveUndoRecord(issueKey, effectiveRunId, id, outcome.undo, opts);
      }
      results.push({
        id: outcome.id,
        status: outcome.status,
        detail: outcome.detail,
      });
      actionEntries.push(toRunActionEntry(outcome));
    } catch (err) {
      const detail = err?.message || 'Action execution failed.';
      results.push({
        id,
        status: 'failed',
        detail,
      });
      actionEntries.push(
        toRunActionEntry({
          id,
          title,
          type: actionType,
          target: targetKey,
          status: 'failed',
          detail,
          undo: null,
        })
      );
    }
  }

  const appliedCount = results.filter((entry) => entry.status === 'applied').length;
  const failedCount = results.filter((entry) => entry.status === 'failed').length;
  const nowIso = new Date(nowFn()).toISOString();

  const updatedProposal = {
    ...storedProposal,
    status: failedCount === 0 ? 'applied' : 'partially_applied',
    appliedAt: nowFn(),
    lastAppliedIds: uniqueApprovedIds,
    lastResults: results,
    actions: mergeRunActions(storedProposal.actions, actionEntries),
    events: [
      ...(Array.isArray(storedProposal.events) ? storedProposal.events : []),
      {
        at: nowIso,
        actor: 'User',
        text: `Applied ${appliedCount} of ${uniqueApprovedIds.length} approved action(s)${failedCount > 0 ? ` (${failedCount} failed)` : ''}`,
      },
    ],
  };
  if (usedPerRunProposal && runProposalKey) {
    await writeKvsSafe(runProposalKey, updatedProposal, opts.storage);
  }
  // Keep proposal:<issueKey>:latest in sync only when it belongs to this run (or is missing).
  const latestProposal = usedPerRunProposal
    ? await readKvsSafe(proposalKey, opts.storage)
    : null;
  if (
    !usedPerRunProposal ||
    !latestProposal ||
    !effectiveRunId ||
    !latestProposal.runId ||
    latestProposal.runId === effectiveRunId
  ) {
    await writeKvsSafe(proposalKey, updatedProposal, opts.storage);
  }

  let updatedRunRecord = null;
  if (effectiveRunId) {
    updatedRunRecord = await updateRunRecord(
      issueKey,
      effectiveRunId,
      (current) => {
        let next = {
          ...current,
          approved: uniqueApprovedIds,
          actions: mergeRunActions(current.actions, actionEntries),
          stage: 'done',
          stageProgress: { done: 4, total: 4 },
        };
        next = appendRunEvent(next, {
          actor: 'User',
          text: `Applied ${appliedCount} of ${uniqueApprovedIds.length} approved action(s)${failedCount > 0 ? ` (${failedCount} failed)` : ''}`,
          at: nowIso,
        });
        return next;
      },
      opts
    );
  }

  return {
    issueKey,
    runId: effectiveRunId,
    appliedCount,
    failedCount,
    results,
    runRecord: updatedRunRecord,
  };
}

/**
 * Marks the stored proposal (`proposal:<safeIssueKey>:latest`) for an issue as
 * rejected in Forge KVS so the panel exits review mode without writing to Jira.
 * Also records the rejection event on the associated run record if available.
 *
 * @param {{ issueKey: string, runId?: string }} params
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, rejected: boolean, runRecord: object | null }>}
 */
export async function rejectProposal({ issueKey, runId } = {}, options = {}) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();
  const proposalKey = buildProposalKey(issueKey);
  const existing = await readKvsSafe(proposalKey, opts.storage);
  const effectiveRunId = runId || existing?.runId || null;

  const rejectedPayload = {
    ...(existing && typeof existing === 'object' ? existing : {}),
    issueKey,
    status: 'rejected',
    rejectedAt: nowFn(),
    events: [
      ...(Array.isArray(existing?.events) ? existing.events : []),
      {
        at: nowIso,
        actor: 'User',
        text: 'Rejected all proposed actions',
      },
    ],
  };
  await writeKvsSafe(proposalKey, rejectedPayload, opts.storage);

  let updatedRunRecord = null;
  if (effectiveRunId) {
    updatedRunRecord = await updateRunRecord(
      issueKey,
      effectiveRunId,
      (current) => appendRunEvent(current, {
        actor: 'User',
        text: 'Rejected proposed actions without writing to Jira',
        at: nowIso,
      }),
      opts
    );
  }

  return {
    issueKey,
    rejected: true,
    runRecord: updatedRunRecord,
  };
}

/**
 * Helper to enqueue `{ issueKey, runId }` onto `impact-analysis-queue` with an
 * injectable override for unit tests.
 *
 * @param {string} issueKey
 * @param {string} runId
 * @param {Function | undefined} queuePushFn
 * @returns {Promise<any>}
 */
async function enqueueImpactAnalysisJob(issueKey, runId, queuePushFn) {
  const pushToQueue =
    typeof queuePushFn === 'function'
      ? queuePushFn
      : async (eventPayload) => {
          const queue = new Queue({ key: 'impact-analysis-queue' });
          return queue.push(eventPayload);
        };
  return pushToQueue({
    body: {
      issueKey,
      runId,
    },
  });
}

/**
 * Checks whether an `awaiting_agent` run has exceeded the 5-minute timeout.
 * If expired, marks the run as `failed` with `error.code = 'agent_timeout'`,
 * appends an audit event, saves it to KVS, and returns the updated record.
 *
 * @param {object | null} runRecord
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<object | null>}
 */
async function checkAndExpireAwaitingAgentRun(runRecord, options = {}) {
  if (!runRecord || runRecord.status !== 'awaiting_agent') {
    return runRecord;
  }

  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const nowMs = nowFn();
  const startedMs = Date.parse(runRecord.startedAt);
  if (!Number.isFinite(startedMs) || nowMs - startedMs < AGENT_TIMEOUT_MS) {
    return runRecord;
  }

  const failedAt = new Date(nowMs).toISOString();
  const expiredRecord = appendRunEvent(
    {
      ...runRecord,
      status: 'failed',
      stage: 'failed',
      finishedAt: failedAt,
      durationMs: Math.max(0, nowMs - startedMs),
      error: {
        code: 'agent_timeout',
        message: 'The Rovo agent did not respond within 5 minutes.',
        at: failedAt,
      },
    },
    {
      actor: 'System',
      text: 'Rovo agent timed out after 5 minutes',
      at: failedAt,
    }
  );
  await saveRunRecord(expiredRecord, { storage: options.storage });
  return expiredRecord;
}

/**
 * Starts a new impact analysis run: executes Jira + Confluence retrieval (`findRelatedIssues`)
 * immediately as the logged-in user BEFORE queueing, persists the initial run record
 * in Forge KVS, and enqueues `{ issueKey, runId }` onto `impact-analysis-queue`.
 *
 * @param {{ issueKey: string, oldText?: string, newText?: string, previousText?: string, manualTerms?: string[], trigger?: 'auto' | 'manual', accountId?: string, existingRunId?: string, source?: string, usedFallback?: boolean }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ requestConfluence?: Function | null, storage?: object | null, queuePushFn?: Function, getAppContextFn?: Function, nowFn?: Function, timeoutMs?: number, maxParallel?: number }} [options={}]
 * @returns {Promise<{ runId: string, runRecord: object, storageWarning: boolean }>}
 */
export async function startAnalysisRun(
  {
    issueKey,
    oldText,
    newText,
    previousText,
    manualTerms,
    trigger = 'manual',
    accountId,
    existingRunId,
    source = 'deterministic',
    usedFallback = false,
  } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const startedAt = new Date(nowFn()).toISOString();

  // Execute Jira + Confluence retrieval synchronously as the logged-in user before pushing to the async queue.
  const retrieval = await findRelatedIssues(issueKey, requestJira, routeFn, {
    oldText,
    newText,
    previousText,
    manualTerms,
    requestConfluence: opts.requestConfluence,
    storage: opts.storage,
    getAppContextFn: opts.getAppContextFn,
    nowFn,
    timeoutMs: opts.timeoutMs,
    maxParallel: opts.maxParallel,
  });

  const resolvedKey = retrieval.issue?.key || issueKey;
  const runId = existingRunId || (await generateRunId(resolvedKey, { storage: opts.storage }));
  const cleanManualTerms = Array.isArray(manualTerms)
    ? manualTerms.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : [];
  const retrievalWarnings = Array.isArray(retrieval.warnings) ? retrieval.warnings : [];

  let runRecord = createRunRecord({
    runId,
    issueKey: resolvedKey,
    createdBy: accountId || null,
    trigger: trigger === 'auto' ? 'auto' : 'manual',
    startedAt,
    status: 'running',
    stage: 'retrieving',
    stageProgress: { done: 0, total: 4 },
    source: source || 'deterministic',
    usedFallback: Boolean(usedFallback),
    inputs: {
      oldText: oldText || previousText || retrieval.changeRecord?.oldText || '',
      newText:
        newText ||
        retrieval.changeRecord?.newText ||
        [retrieval.issue?.summary, retrieval.issue?.descriptionText].filter(Boolean).join(' ').trim(),
      terms: retrieval.searchTerms || [],
      manualTerms: cleanManualTerms,
    },
    termRanking: retrieval.termRanking,
    retrieved: retrieval.retrieved || {
      issues: retrieval.relatedIssues || [],
      pages: retrieval.relatedPages || [],
    },
    relatedIssues: retrieval.relatedIssues || [],
    relatedPages: retrieval.relatedPages || [],
    searchedPagesCount: retrieval.searchedPagesCount || 0,
    hiddenCount: 0,
    warnings: retrievalWarnings,
    retrievalDurationMs:
      typeof retrieval.retrievalDurationMs === 'number' ? retrieval.retrievalDurationMs : null,
    changeRecord: retrieval.changeRecord || null,
    issueSnapshot: retrieval.issue || null,
  });

  const pagesNote = retrievalWarnings.includes('confluence_unavailable')
    ? 'Confluence unavailable'
    : `${(retrieval.relatedPages || []).length} Confluence page(s)`;

  runRecord = appendRunEvent(runRecord, {
    actor: 'User',
    text: 'Started impact analysis run',
    at: startedAt,
  });
  runRecord = appendRunEvent(runRecord, {
    actor: 'System',
    text: `Retrieved ${retrieval.relatedIssues.length} Jira candidate(s) and ${pagesNote}`,
    at: startedAt,
  });

  const saveOutcome = await saveRunRecord(runRecord, { storage: opts.storage });
  const storageWarning = !saveOutcome.saved;

  try {
    await enqueueImpactAnalysisJob(resolvedKey, runId, opts.queuePushFn);
  } catch (err) {
    const failedAt = new Date(nowFn()).toISOString();
    runRecord = appendRunEvent(
      {
        ...runRecord,
        status: 'failed',
        stage: 'failed',
        finishedAt: failedAt,
        durationMs: Math.max(0, Date.parse(failedAt) - Date.parse(startedAt)),
        error: {
          code: 'QUEUE_PUSH_FAILED',
          message: err?.message || 'Could not enqueue background analysis job.',
          at: failedAt,
        },
      },
      {
        actor: 'System',
        text: `Failed to enqueue analysis job: ${err?.message || 'Queue error'}`,
        at: failedAt,
      }
    );
    await saveRunRecord(runRecord, { storage: opts.storage });
  }

  return {
    runId,
    runRecord,
    storageWarning,
  };
}

/**
 * Starts a Rovo-backed impact analysis run: executes Jira + Confluence retrieval
 * in parallel as the logged-in user, stores the capped candidate text snapshot in KVS
 * with `status: 'awaiting_agent'` and `source: 'rovo'`, writes `runref:<runId>`, and
 * returns `{ runId, runRecord, storageWarning }` so the frontend can open Rovo Chat.
 *
 * @param {{ issueKey: string, oldText?: string, newText?: string, previousText?: string, manualTerms?: string[], trigger?: 'auto' | 'manual', accountId?: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ requestConfluence?: Function | null, storage?: object | null, getAppContextFn?: Function, nowFn?: Function, timeoutMs?: number, maxParallel?: number }} [options={}]
 * @returns {Promise<{ runId: string, runRecord: object, storageWarning: boolean }>}
 */
export async function startRun(
  { issueKey, oldText, newText, previousText, manualTerms, trigger = 'manual', accountId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const startedAt = new Date(nowFn()).toISOString();

  // Execute Jira + Confluence retrieval in parallel as the logged-in user.
  const retrieval = await findRelatedIssues(issueKey, requestJira, routeFn, {
    oldText,
    newText,
    previousText,
    manualTerms,
    requestConfluence: opts.requestConfluence,
    storage: opts.storage,
    getAppContextFn: opts.getAppContextFn,
    nowFn,
    timeoutMs: opts.timeoutMs,
    maxParallel: opts.maxParallel,
  });

  const resolvedKey = retrieval.issue?.key || issueKey;
  const runId = await generateRunId(resolvedKey, { storage: opts.storage });
  const cleanManualTerms = Array.isArray(manualTerms)
    ? manualTerms.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : [];
  const retrievalWarnings = Array.isArray(retrieval.warnings) ? retrieval.warnings : [];

  let runRecord = createRunRecord({
    runId,
    issueKey: resolvedKey,
    createdBy: accountId || null,
    trigger: trigger === 'auto' ? 'auto' : 'manual',
    startedAt,
    status: 'awaiting_agent',
    stage: 'analyzing',
    stageProgress: { done: 1, total: 4 },
    source: 'rovo',
    usedFallback: false,
    inputs: {
      oldText: oldText || previousText || retrieval.changeRecord?.oldText || '',
      newText:
        newText ||
        retrieval.changeRecord?.newText ||
        [retrieval.issue?.summary, retrieval.issue?.descriptionText].filter(Boolean).join(' ').trim(),
      terms: retrieval.searchTerms || [],
      manualTerms: cleanManualTerms,
    },
    termRanking: retrieval.termRanking,
    retrieved: retrieval.retrieved || {
      issues: retrieval.relatedIssues || [],
      pages: retrieval.relatedPages || [],
    },
    relatedIssues: retrieval.relatedIssues || [],
    relatedPages: retrieval.relatedPages || [],
    searchedPagesCount: retrieval.searchedPagesCount || 0,
    hiddenCount: 0,
    warnings: retrievalWarnings,
    retrievalDurationMs:
      typeof retrieval.retrievalDurationMs === 'number' ? retrieval.retrievalDurationMs : null,
    changeRecord: retrieval.changeRecord || null,
    issueSnapshot: retrieval.issue || null,
  });

  const pagesNote = retrievalWarnings.includes('confluence_unavailable')
    ? 'Confluence unavailable'
    : `${(retrieval.relatedPages || []).length} Confluence page(s)`;

  runRecord = appendRunEvent(runRecord, {
    actor: 'User',
    text: 'Started Rovo impact analysis run',
    at: startedAt,
  });
  runRecord = appendRunEvent(runRecord, {
    actor: 'System',
    text: `Retrieved ${retrieval.relatedIssues.length} Jira candidate(s) and ${pagesNote}`,
    at: startedAt,
  });

  const saveOutcome = await saveRunRecord(runRecord, { storage: opts.storage });
  console.log(
    '[startRun] saved',
    JSON.stringify({
      runId,
      issueKey: resolvedKey,
      saved: saveOutcome.saved,
      candidateCount: retrieval.relatedIssues.length + retrieval.relatedPages.length,
      hasCreatedBy: Boolean(accountId),
    })
  );
  return {
    runId,
    runRecord,
    storageWarning: !saveOutcome.saved,
  };
}

/**
 * Fetches the current status of an analysis run (for frontend polling),
 * automatically expiring stale `awaiting_agent` runs after 5 minutes.
 *
 * @param {{ issueKey: string, runId?: string }} params
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ runRecord: object | null }>}
 */
export async function getRunStatus({ issueKey, runId } = {}, options = {}) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  let runRecord = null;
  if (runId) {
    runRecord = await getRunRecord(issueKey, runId, opts);
  } else {
    const { latestRun } = await getLatestAndActiveRun(issueKey, opts);
    runRecord = latestRun;
  }

  runRecord = await checkAndExpireAwaitingAgentRun(runRecord, opts);
  return { runRecord };
}

/**
 * Polls a run record via `getRunStatus` (including 5-minute `awaiting_agent` expiry).
 * When `promoteLatest` is true and the run has reached `report_ready` or `done`,
 * promotes its run-scoped `proposal:<issueKey>:<runId>` record to `proposal:<issueKey>:latest`
 * so Apply reads the exact reviewed proposal for that run.
 *
 * @param {{ issueKey: string, runId?: string, promoteLatest?: boolean }} params
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ runRecord: object | null }>}
 */
export async function getRun({ issueKey, runId, promoteLatest = false } = {}, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { runRecord } = await getRunStatus({ issueKey, runId }, opts);

  if (
    promoteLatest &&
    runRecord &&
    (runRecord.status === 'report_ready' || runRecord.status === 'done')
  ) {
    const resolvedKey = runRecord.issueKey || issueKey;
    const perRunProposal = await readKvsSafe(
      buildRunProposalKey(resolvedKey, runRecord.runId),
      opts.storage
    );
    if (perRunProposal && typeof perRunProposal === 'object') {
      await writeKvsSafe(buildProposalKey(resolvedKey), perRunProposal, opts.storage);
    }
  }

  return { runRecord };
}

/**
 * Generates a deterministic basic report using the existing `impact-analysis-queue` path.
 * When `runId` points to an existing `awaiting_agent` or `failed` run that already holds
 * a `retrieved` snapshot, reuses that snapshot directly without re-fetching Jira/Confluence.
 *
 * @param {{ issueKey: string, runId?: string, oldText?: string, newText?: string, previousText?: string, manualTerms?: string[], trigger?: 'auto' | 'manual', accountId?: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ requestConfluence?: Function | null, storage?: object | null, queuePushFn?: Function, getAppContextFn?: Function, nowFn?: Function, timeoutMs?: number, maxParallel?: number }} [options={}]
 * @returns {Promise<{ runId: string, runRecord: object, storageWarning: boolean }>}
 */
export async function generateBasicReport(
  { issueKey, runId, oldText, newText, previousText, manualTerms, trigger = 'manual', accountId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;

  if (runId) {
    const existing = await getRunRecord(issueKey, runId, { storage: opts.storage });
    const hasRetrievedSnapshot =
      existing &&
      existing.retrieved &&
      (Array.isArray(existing.retrieved.issues) || Array.isArray(existing.retrieved.pages));
    const canReuse =
      hasRetrievedSnapshot &&
      (existing.status === 'awaiting_agent' || existing.status === 'failed');

    if (canReuse) {
      const resumedAt = new Date(nowFn()).toISOString();
      let runRecord = appendRunEvent(
        {
          ...existing,
          status: 'running',
          stage: 'analyzing',
          stageProgress: { done: 1, total: 4 },
          source: 'deterministic',
          usedFallback: true,
          error: null,
          finishedAt: null,
          durationMs: null,
        },
        {
          actor: 'User',
          text: 'Switched to basic report fallback using retrieved results',
          at: resumedAt,
        }
      );

      const saveOutcome = await saveRunRecord(runRecord, { storage: opts.storage });
      const storageWarning = !saveOutcome.saved;

      try {
        await enqueueImpactAnalysisJob(existing.issueKey, existing.runId, opts.queuePushFn);
      } catch (err) {
        const failedAt = new Date(nowFn()).toISOString();
        runRecord = appendRunEvent(
          {
            ...runRecord,
            status: 'failed',
            stage: 'failed',
            finishedAt: failedAt,
            durationMs: Math.max(0, Date.parse(failedAt) - Date.parse(runRecord.startedAt)),
            error: {
              code: 'QUEUE_PUSH_FAILED',
              message: err?.message || 'Could not enqueue background analysis job.',
              at: failedAt,
            },
          },
          {
            actor: 'System',
            text: `Failed to enqueue fallback analysis job: ${err?.message || 'Queue error'}`,
            at: failedAt,
          }
        );
        await saveRunRecord(runRecord, { storage: opts.storage });
      }

      return {
        runId: existing.runId,
        runRecord,
        storageWarning,
      };
    }
  }

  return startAnalysisRun(
    {
      issueKey,
      oldText,
      newText,
      previousText,
      manualTerms,
      trigger,
      accountId,
      source: 'deterministic',
      usedFallback: true,
    },
    requestJira,
    routeFn,
    opts
  );
}

/**
 * Marks a running analysis run as `'cancelled'` in Forge KVS while keeping any
 * partial retrieval results already collected.
 *
 * @param {{ issueKey: string, runId: string }} params
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ runRecord: object }>}
 */
export async function cancelAnalysisRun({ issueKey, runId } = {}, options = {}) {
  if (!issueKey || !runId) {
    throw new Error('Missing issueKey or runId.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();

  const current = await getRunRecord(issueKey, runId, opts);
  if (!current) {
    throw new Error(`Run ${runId} not found for ${issueKey}.`);
  }

  if (current.status !== 'running' && current.status !== 'awaiting_agent') {
    return { runRecord: current };
  }

  const startedMs = Date.parse(current.startedAt);
  const finishedMs = Date.parse(nowIso);
  const updated = appendRunEvent(
    {
      ...current,
      status: 'cancelled',
      stage: 'cancelled',
      finishedAt: nowIso,
      durationMs:
        Number.isFinite(startedMs) && Number.isFinite(finishedMs)
          ? Math.max(0, finishedMs - startedMs)
          : 0,
    },
    {
      actor: 'User',
      text: 'Cancelled impact analysis run',
      at: nowIso,
    }
  );

  await saveRunRecord(updated, opts);
  return { runRecord: updated };
}

/**
 * Re-runs Jira retrieval ONLY (as the logged-in user) using user-edited manual
 * search terms, marking those terms as `manual` in the trace and updating KVS.
 *
 * @param {{ issueKey: string, manualTerms: string[], runId?: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ requestConfluence?: Function | null, storage?: object | null, getAppContextFn?: Function, nowFn?: Function }} [options={}]
 * @returns {Promise<object>} Retrieval payload plus updated `runRecord`.
 */
export async function searchWithManualTerms(
  { issueKey, manualTerms = [], runId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const cleanManualTerms = Array.isArray(manualTerms)
    ? Array.from(
        new Set(
          manualTerms
            .filter((term) => typeof term === 'string')
            .map((term) => term.trim())
            .filter(Boolean)
        )
      )
    : [];

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();

  const retrieval = await findRelatedIssues(issueKey, requestJira, routeFn, {
    manualTerms: cleanManualTerms,
    requestConfluence: opts.requestConfluence,
    storage: opts.storage,
    getAppContextFn: opts.getAppContextFn,
    nowFn,
  });
  const retrievalWarnings = Array.isArray(retrieval.warnings) ? retrieval.warnings : [];
  const retrievalDurationMs =
    typeof retrieval.retrievalDurationMs === 'number' ? retrieval.retrievalDurationMs : null;

  const resolvedKey = retrieval.issue?.key || issueKey;
  let targetRunId = runId;
  if (!targetRunId) {
    const { latestRun } = await getLatestAndActiveRun(resolvedKey, { storage: opts.storage });
    targetRunId = latestRun?.runId || null;
  }

  let updatedRunRecord = null;
  if (targetRunId) {
    updatedRunRecord = await updateRunRecord(
      resolvedKey,
      targetRunId,
      (current) => appendRunEvent(
        {
          ...current,
          inputs: {
            ...current.inputs,
            terms: retrieval.searchTerms,
            manualTerms: cleanManualTerms,
          },
          termRanking: retrieval.termRanking,
          retrieved: retrieval.retrieved || {
            issues: retrieval.relatedIssues,
            pages: retrieval.relatedPages,
          },
          relatedIssues: retrieval.relatedIssues,
          relatedPages: retrieval.relatedPages,
          searchedPagesCount: retrieval.searchedPagesCount,
          warnings: retrievalWarnings,
          retrievalDurationMs,
        },
        {
          actor: 'User',
          text: `Searched manually with terms: ${cleanManualTerms.join(', ') || '(none)'}`,
          at: nowIso,
        }
      ),
      { storage: opts.storage }
    );
  }

  if (!updatedRunRecord) {
    const newRunId = await generateRunId(resolvedKey, { storage: opts.storage });
    const created = appendRunEvent(
      createRunRecord({
        runId: newRunId,
        issueKey: resolvedKey,
        trigger: 'manual',
        startedAt: nowIso,
        finishedAt: nowIso,
        durationMs: 0,
        status: 'done',
        stage: 'done',
        stageProgress: { done: 1, total: 4 },
        inputs: {
          oldText: '',
          newText: '',
          terms: retrieval.searchTerms,
          manualTerms: cleanManualTerms,
        },
        termRanking: retrieval.termRanking,
        retrieved: retrieval.retrieved || {
          issues: retrieval.relatedIssues,
          pages: retrieval.relatedPages,
        },
        relatedIssues: retrieval.relatedIssues,
        relatedPages: retrieval.relatedPages,
        searchedPagesCount: retrieval.searchedPagesCount,
        warnings: retrievalWarnings,
        retrievalDurationMs,
        changeRecord: retrieval.changeRecord || null,
        issueSnapshot: retrieval.issue || null,
      }),
      {
        actor: 'User',
        text: `Searched manually with terms: ${cleanManualTerms.join(', ') || '(none)'}`,
        at: nowIso,
      }
    );
    await saveRunRecord(created, { storage: opts.storage });
    updatedRunRecord = created;
  }

  return {
    ...retrieval,
    runRecord: updatedRunRecord,
  };
}

/**
 * Returns run history and summary counts (`total`, `applied`, `failed`) for an issue.
 *
 * @param {{ issueKey: string }} params
 * @param {{ storage?: object | null }} [options={}]
 * @returns {Promise<{ runs: Array<object>, summary: { total: number, applied: number, failed: number } }>}
 */
export async function getIssueRunHistory({ issueKey } = {}, options = {}) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }
  return loadRunHistory(issueKey, options);
}

/**
 * Retries a single failed proposal action after re-validating it against the
 * stored proposal in Forge KVS (`proposal:<safeIssueKey>:latest`).
 *
 * @param {{ issueKey: string, runId?: string, actionId: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, runId: string | null, result: object, runRecord: object | null }>}
 */
export async function retryFailedAction(
  { issueKey, runId, actionId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey || !actionId) {
    throw new Error('Missing issueKey or actionId.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();

  const proposalKey = buildProposalKey(issueKey);
  const storedProposal = await readKvsSafe(proposalKey, opts.storage);
  if (!storedProposal || typeof storedProposal !== 'object') {
    throw new Error(`No stored proposal found for ${issueKey}.`);
  }
  if (storedProposal.status === 'rejected') {
    throw new Error(`Stored proposal for ${issueKey} has already been rejected.`);
  }

  const storedItems = Array.isArray(storedProposal.proposals) ? storedProposal.proposals : [];
  const item = storedItems.find((entry) => entry.id === actionId);
  if (!item) {
    throw new Error(`Unknown proposal item ID: ${actionId}`);
  }

  const effectiveRunId = runId || storedProposal.runId || null;
  let outcomeEntry;

  try {
    const outcome = await executeProposalAction(item, issueKey, requestJira, routeFn, nowFn);
    if (outcome.status === 'applied' && outcome.undo && effectiveRunId) {
      await saveUndoRecord(issueKey, effectiveRunId, actionId, outcome.undo, opts);
    }
    outcomeEntry = toRunActionEntry(outcome);
  } catch (err) {
    outcomeEntry = toRunActionEntry({
      id: actionId,
      title: item.title || item.summary || item.type,
      type: item.type || item.actionType || 'unknown',
      target: item.targetIssueKey || item.issueKey || issueKey,
      status: 'failed',
      detail: err?.message || 'Retry failed.',
      undo: null,
    });
  }

  const updatedProposalActions = mergeRunActions(storedProposal.actions, [outcomeEntry]);
  await writeKvsSafe(
    proposalKey,
    {
      ...storedProposal,
      status: updatedProposalActions.every((a) => a.status === 'done' || a.status === 'skipped')
        ? 'applied'
        : 'partially_applied',
      actions: updatedProposalActions,
    },
    opts.storage
  );

  let updatedRunRecord = null;
  if (effectiveRunId) {
    updatedRunRecord = await updateRunRecord(
      issueKey,
      effectiveRunId,
      (current) => appendRunEvent(
        {
          ...current,
          actions: mergeRunActions(current.actions, [outcomeEntry]),
        },
        {
          actor: 'User',
          text:
            outcomeEntry.status === 'done'
              ? `Retried "${outcomeEntry.title}": succeeded`
              : `Retried "${outcomeEntry.title}": failed (${outcomeEntry.error})`,
          at: nowIso,
        }
      ),
      opts
    );
  }

  return {
    issueKey,
    runId: effectiveRunId,
    result: outcomeEntry,
    runRecord: updatedRunRecord,
  };
}

/**
 * Marks a failed proposal action as `'skipped'` on the run record and appends
 * an audit trail event.
 *
 * @param {{ issueKey: string, runId: string, actionId: string }} params
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, runId: string, result: object | null, runRecord: object }>}
 */
export async function skipFailedAction({ issueKey, runId, actionId } = {}, options = {}) {
  if (!issueKey || !runId || !actionId) {
    throw new Error('Missing issueKey, runId, or actionId.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();

  const current = await getRunRecord(issueKey, runId, opts);
  if (!current) {
    throw new Error(`Run ${runId} not found for ${issueKey}.`);
  }

  const existingAction = (current.actions || []).find((a) => a.id === actionId);
  if (!existingAction) {
    throw new Error(`Action ${actionId} not found in run ${runId}.`);
  }

  const skippedEntry = {
    ...existingAction,
    status: 'skipped',
    detail: 'Skipped by user',
    error: null,
  };

  const updatedRunRecord = appendRunEvent(
    {
      ...current,
      actions: mergeRunActions(current.actions, [skippedEntry]),
    },
    {
      actor: 'User',
      text: `Skipped failed action "${existingAction.title || actionId}"`,
      at: nowIso,
    }
  );
  await saveRunRecord(updatedRunRecord, opts);

  return {
    issueKey,
    runId,
    result: skippedEntry,
    runRecord: updatedRunRecord,
  };
}

/**
 * Attempts to verify current Jira state against the stored undo snapshot and
 * reverse a single applied action (`comment`, `createTask`, `addLabel`, `updateDescription`).
 * Blocks undo without mutating Jira if someone modified the target since it was applied.
 *
 * @param {object} action - Action entry from `runRecord.actions`.
 * @param {object} undoRecord - Stored undo snapshot.
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} routeFn - Forge `route` tag helper.
 * @returns {Promise<{ undone: boolean, blocked: boolean, detail: string }>}
 */
async function performSafeUndo(action, undoRecord, requestJira, routeFn) {
  const type = undoRecord.type || action.type;
  const target = undoRecord.target || action.target;
  const createdId = undoRecord.createdId;

  if (type === 'comment') {
    if (!createdId) {
      return {
        undone: false,
        blocked: true,
        detail: 'Missing created comment ID in undo snapshot.',
      };
    }
    const getRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}/comment/${createdId}`,
      { headers: { Accept: 'application/json' } }
    );
    if (!getRes.ok) {
      return {
        undone: false,
        blocked: true,
        detail: 'Comment no longer exists on the issue.',
      };
    }
    const currentComment = await getRes.json();
    const currentText = extractAdfText(currentComment?.body).trim();
    const appliedText = extractAdfText(undoRecord.appliedValue).trim();
    if (currentText !== appliedText) {
      return {
        undone: false,
        blocked: true,
        detail: 'Comment was edited after ContextLedger posted it.',
      };
    }

    const delRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}/comment/${createdId}`,
      { method: 'DELETE', headers: { Accept: 'application/json' } }
    );
    if (!delRes.ok) {
      const errorText = await delRes.text();
      throw new Error(`Jira API error (${delRes.status}): ${errorText}`);
    }
    return {
      undone: true,
      blocked: false,
      detail: `Deleted comment ${createdId} on ${target}`,
    };
  }

  if (type === 'createTask') {
    if (!createdId) {
      return {
        undone: false,
        blocked: true,
        detail: 'Missing created task key in undo snapshot.',
      };
    }
    const getRes = await requestJira(
      routeFn`/rest/api/3/issue/${createdId}?fields=summary,status`,
      { headers: { Accept: 'application/json' } }
    );
    if (!getRes.ok) {
      return {
        undone: false,
        blocked: true,
        detail: `Created task ${createdId} no longer exists.`,
      };
    }
    const currentIssue = await getRes.json();
    if (
      undoRecord.appliedValue &&
      currentIssue?.fields?.summary !== undoRecord.appliedValue
    ) {
      return {
        undone: false,
        blocked: true,
        detail: `Task ${createdId} was modified after ContextLedger created it.`,
      };
    }

    // Try DELETE first; if Jira returns 403 (lack of Delete Issues permission),
    // fall back to closing via transitions or adding an undo comment.
    const delRes = await requestJira(
      routeFn`/rest/api/3/issue/${createdId}`,
      { method: 'DELETE', headers: { Accept: 'application/json' } }
    );
    if (delRes.ok) {
      return {
        undone: true,
        blocked: false,
        detail: `Deleted created task ${createdId}`,
      };
    }

    if (delRes.status === 403) {
      const transRes = await requestJira(
        routeFn`/rest/api/3/issue/${createdId}/transitions`,
        { headers: { Accept: 'application/json' } }
      );
      if (transRes.ok) {
        const transData = await transRes.json();
        const transitions = Array.isArray(transData?.transitions) ? transData.transitions : [];
        const closeTransition = transitions.find(
          (t) =>
            t.to?.statusCategory?.key === 'done' ||
            /^(done|close|closed|cancel|cancelled|resolve|resolved|won't do)/i.test(
              t.name || t.to?.name || ''
            )
        );
        if (closeTransition) {
          const applyTrans = await requestJira(
            routeFn`/rest/api/3/issue/${createdId}/transitions`,
            {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ transition: { id: closeTransition.id } }),
            }
          );
          if (!applyTrans.ok) {
            const errorText = await applyTrans.text();
            throw new Error(`Jira API error (${applyTrans.status}): ${errorText}`);
          }
          return {
            undone: true,
            blocked: false,
            detail: `Closed created task ${createdId} via transition "${closeTransition.name}" (delete returned 403)`,
          };
        }
      }

      // No close transition available: record an undo notice comment on the task.
      const commentRes = await requestJira(
        routeFn`/rest/api/3/issue/${createdId}/comment`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            body: toAdfDoc(
              'Undo requested in ContextLedger: this task could not be deleted (403) or transitioned automatically.'
            ),
          }),
        }
      );
      if (!commentRes.ok) {
        const errorText = await commentRes.text();
        throw new Error(`Jira API error (${commentRes.status}): ${errorText}`);
      }
      return {
        undone: true,
        blocked: false,
        detail: `Added undo notice comment on ${createdId} (delete returned 403; no close transition)`,
      };
    }

    const errorText = await delRes.text();
    throw new Error(`Jira API error (${delRes.status}): ${errorText}`);
  }

  if (type === 'addLabel') {
    const getRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}?fields=labels`,
      { headers: { Accept: 'application/json' } }
    );
    if (!getRes.ok) {
      return {
        undone: false,
        blocked: true,
        detail: `Target issue ${target} could not be read.`,
      };
    }
    const currentIssue = await getRes.json();
    const currentLabels = Array.isArray(currentIssue?.fields?.labels)
      ? currentIssue.fields.labels
      : [];
    const appliedLabels = Array.isArray(undoRecord.appliedValue)
      ? undoRecord.appliedValue
      : [undoRecord.appliedValue].filter(Boolean);
    const presentLabels = appliedLabels.filter((label) => currentLabels.includes(label));

    if (presentLabels.length === 0) {
      return {
        undone: false,
        blocked: true,
        detail: 'Label was already removed or changed since it was added.',
      };
    }

    const putRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}`,
      {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          update: {
            labels: presentLabels.map((label) => ({ remove: label })),
          },
        }),
      }
    );
    if (!putRes.ok) {
      const errorText = await putRes.text();
      throw new Error(`Jira API error (${putRes.status}): ${errorText}`);
    }
    return {
      undone: true,
      blocked: false,
      detail: `Removed label(s) ${presentLabels.join(', ')} from ${target}`,
    };
  }

  if (type === 'updateDescription') {
    const getRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}?fields=description`,
      { headers: { Accept: 'application/json' } }
    );
    if (!getRes.ok) {
      return {
        undone: false,
        blocked: true,
        detail: `Target issue ${target} could not be read.`,
      };
    }
    const currentIssue = await getRes.json();
    const currentDescText = extractAdfText(currentIssue?.fields?.description).trim();
    const appliedDescText = extractAdfText(undoRecord.appliedValue).trim();
    if (currentDescText !== appliedDescText) {
      return {
        undone: false,
        blocked: true,
        detail: 'Description was modified by someone else since ContextLedger updated it.',
      };
    }

    const putRes = await requestJira(
      routeFn`/rest/api/3/issue/${target}`,
      {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            description: undoRecord.previousValue ?? null,
          },
        }),
      }
    );
    if (!putRes.ok) {
      const errorText = await putRes.text();
      throw new Error(`Jira API error (${putRes.status}): ${errorText}`);
    }
    return {
      undone: true,
      blocked: false,
      detail: `Restored previous description on ${target}`,
    };
  }

  return {
    undone: false,
    blocked: true,
    detail: `Undo is not supported for action type: ${type}`,
  };
}

/**
 * Undoes a single applied action after checking current Jira target state against
 * the stored undo snapshot. Blocks undo cleanly without writing if the item changed.
 *
 * @param {{ issueKey: string, runId?: string, actionId: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, runId: string, result: object, runRecord: object }>}
 */
export async function undoAppliedAction(
  { issueKey, runId, actionId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey || !actionId) {
    throw new Error('Missing issueKey or actionId.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const nowIso = new Date(nowFn()).toISOString();

  let effectiveRunId = runId;
  if (!effectiveRunId) {
    const { latestRun } = await getLatestAndActiveRun(issueKey, opts);
    effectiveRunId = latestRun?.runId || null;
  }
  if (!effectiveRunId) {
    throw new Error(`No run found for ${issueKey}.`);
  }

  const current = await getRunRecord(issueKey, effectiveRunId, opts);
  if (!current) {
    throw new Error(`Run ${effectiveRunId} not found for ${issueKey}.`);
  }

  const action = (current.actions || []).find((entry) => entry.id === actionId);
  if (!action) {
    throw new Error(`Action ${actionId} not found in run ${effectiveRunId}.`);
  }

  if (action.status === 'undone') {
    return {
      issueKey,
      runId: effectiveRunId,
      result: action,
      runRecord: current,
    };
  }

  const storedUndo =
    (await getUndoRecord(issueKey, effectiveRunId, actionId, opts)) || action.undo || null;

  let nextAction;
  let eventText;

  if (!storedUndo) {
    const reason = 'No undo snapshot recorded for this action.';
    nextAction = {
      ...action,
      undoBlocked: true,
      undoBlockedReason: reason,
    };
    eventText = `Undo blocked for "${action.title || actionId}": ${reason}`;
  } else {
    const outcome = await performSafeUndo(action, storedUndo, requestJira, routeFn);
    if (outcome.undone) {
      nextAction = {
        ...action,
        status: 'undone',
        detail: outcome.detail,
        undoBlocked: false,
        undoBlockedReason: null,
      };
      eventText = `Undid "${action.title || actionId}": ${outcome.detail}`;
    } else {
      nextAction = {
        ...action,
        undoBlocked: true,
        undoBlockedReason: outcome.detail,
      };
      eventText = `Undo blocked for "${action.title || actionId}": ${outcome.detail}`;
    }
  }

  const updatedRunRecord = appendRunEvent(
    {
      ...current,
      actions: mergeRunActions(current.actions, [nextAction]),
    },
    {
      actor: nextAction.undoBlocked ? 'System' : 'User',
      text: eventText,
      at: nowIso,
    }
  );
  await saveRunRecord(updatedRunRecord, opts);

  return {
    issueKey,
    runId: effectiveRunId,
    result: nextAction,
    runRecord: updatedRunRecord,
  };
}

/**
 * Attempts to undo all currently applied (`status === 'done'`) actions in a run
 * sequentially, collecting per-action outcomes and updating the run record.
 *
 * @param {{ issueKey: string, runId?: string }} params
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override.
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ issueKey: string, runId: string, undoneCount: number, blockedCount: number, results: Array<object>, runRecord: object }>}
 */
export async function undoAllApplied(
  { issueKey, runId } = {},
  requestJira,
  routeFn = forgeRoute,
  options = {}
) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const opts = options && typeof options === 'object' ? options : {};
  let effectiveRunId = runId;
  if (!effectiveRunId) {
    const { latestRun } = await getLatestAndActiveRun(issueKey, opts);
    effectiveRunId = latestRun?.runId || null;
  }
  if (!effectiveRunId) {
    throw new Error(`No run found for ${issueKey}.`);
  }

  const current = await getRunRecord(issueKey, effectiveRunId, opts);
  if (!current) {
    throw new Error(`Run ${effectiveRunId} not found for ${issueKey}.`);
  }

  const appliedActions = (current.actions || []).filter((action) => action.status === 'done');
  const results = [];
  let latestRunRecord = current;

  for (const action of appliedActions) {
    const step = await undoAppliedAction(
      { issueKey, runId: effectiveRunId, actionId: action.id },
      requestJira,
      routeFn,
      opts
    );
    results.push(step.result);
    latestRunRecord = step.runRecord;
  }

  const undoneCount = results.filter((entry) => entry.status === 'undone').length;
  const blockedCount = results.filter((entry) => entry.undoBlocked).length;

  return {
    issueKey,
    runId: effectiveRunId,
    undoneCount,
    blockedCount,
    results,
    runRecord: latestRunRecord,
  };
}
