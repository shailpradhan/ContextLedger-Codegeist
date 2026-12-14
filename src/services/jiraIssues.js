import { route as forgeRoute } from '@forge/api';

/**
 * Common English stop words excluded when extracting JQL search keywords
 * from a requirement issue's summary and description.
 */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'has', 'have', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that',
  'the', 'this', 'to', 'use', 'using', 'was', 'were', 'will', 'with',
  'should', 'must', 'can', 'could', 'would', 'when', 'where', 'which',
  'who', 'what', 'why', 'how', 'into', 'over', 'under', 'all', 'any',
  'not', 'no', 'yes', 'than', 'then', 'but', 'if', 'so', 'we', 'our',
]);

/**
 * Generic action/domain words that add noise to JQL searches when stronger
 * technical terms are available. They are kept as a fallback only if fewer
 * than two non-generic terms can be extracted.
 */
const GENERIC_WORDS = new Set([
  'create', 'new', 'add', 'update', 'fix', 'change',
  'issue', 'system', 'service', 'request',
]);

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
 * Extracts quoted phrases (e.g., `"OAuth 2.0"`) from free text.
 *
 * @param {string} text - Input text to scan.
 * @returns {string[]} Trimmed phrase strings without outer quotes.
 */
function extractQuotedPhrases(text) {
  if (!text) {
    return [];
  }
  const phrases = [];
  const regex = /"([^"]+)"/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const phrase = match[1].trim();
    if (phrase.length >= 2) {
      phrases.push(phrase);
    }
  }
  return phrases;
}

/**
 * Extracts word and identifier tokens (preserving casing, digits, and hyphens)
 * from free text.
 *
 * @param {string} text - Input text to scan.
 * @returns {string[]} Raw token strings.
 */
function extractRawTokens(text) {
  if (!text) {
    return [];
  }
  return text.match(/[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*/g) || [];
}

/**
 * Classifies a token as a high-signal technical identifier (acronym, mixed-case
 * name, or token containing digits or hyphens) and returns a human-readable reason.
 * Returns null for ordinary words.
 *
 * @param {string} token - Single word or identifier token.
 * @returns {string | null} Selection reason, or null if not a special identifier.
 */
function classifyTechnicalToken(token) {
  if (/[a-zA-Z0-9]+-[a-zA-Z0-9]+/.test(token)) {
    return 'Token with hyphen';
  }
  if (/(?=.*[a-zA-Z])(?=.*\d)/.test(token)) {
    return 'Token with digits';
  }
  if (/^[A-Z]{2,}$/.test(token)) {
    return 'Acronym';
  }
  if (/(?:[a-z][A-Z]|[A-Z]{2,}[a-z])/.test(token)) {
    return 'Mixed-case name';
  }
  return null;
}

/**
 * Collects unique normalized tokens from text for diff comparison between
 * old and new requirement versions.
 *
 * @param {string} text - Requirement text.
 * @returns {Map<string, string>} Map of lowercase key to original token/phrase.
 */
function buildDiffTokenMap(text) {
  const map = new Map();
  for (const phrase of extractQuotedPhrases(text)) {
    const key = phrase.toLowerCase();
    if (!STOP_WORDS.has(key) && !/^\d+$/.test(phrase) && !map.has(key)) {
      map.set(key, phrase);
    }
  }
  for (const token of extractRawTokens(text)) {
    const key = token.toLowerCase();
    if (token.length < 2 || STOP_WORDS.has(key) || /^\d+$/.test(token)) {
      continue;
    }
    if (!map.has(key)) {
      map.set(key, token);
    }
  }
  return map;
}

/**
 * Extracts a prioritized, deduplicated list of meaningful search terms from free text,
 * returning each term alongside the reason it was selected.
 *
 * Priority order:
 * 1. Terms added or removed between `previousText` and `text` (when `previousText` is provided).
 * 2. Quoted phrases (e.g., `"OAuth 2.0"`).
 * 3. Acronyms, mixed-case names, and tokens with digits or hyphens (e.g., `JWT`, `OAuth`, `OAuth2`, `v2-api`).
 * 4. Other summary terms (and remaining description terms if provided).
 *
 * Generic action/domain words (create, new, add, update, fix, change, issue,
 * system, service, request) are down-weighted and used only if fewer than 2
 * non-generic terms exist.
 *
 * @param {string} text - Primary text (summary or combined summary/description).
 * @param {number | { maxTerms?: number, previousText?: string, descriptionText?: string }} [maxTerms=5]
 *   Maximum number of keywords to return, or an options object.
 * @param {string | { previousText?: string, descriptionText?: string }} [previousTextOrOptions='']
 *   Optional previous requirement text for diff-based prioritization, or options object.
 * @returns {Array<{ term: string, reason: string }>} Top search terms with selection reasons.
 */
export function extractSearchTerms(text, maxTerms = 5, previousTextOrOptions = '') {
  let limit = 5;
  let options = {};

  if (typeof maxTerms === 'object' && maxTerms !== null) {
    options = maxTerms;
    limit = typeof options.maxTerms === 'number' ? options.maxTerms : 5;
  } else {
    limit = typeof maxTerms === 'number' ? maxTerms : 5;
    if (typeof previousTextOrOptions === 'object' && previousTextOrOptions !== null) {
      options = previousTextOrOptions;
    } else if (typeof previousTextOrOptions === 'string') {
      options = { previousText: previousTextOrOptions };
    }
  }

  const summaryText = typeof text === 'string' ? text : '';
  const descriptionText = typeof options.descriptionText === 'string' ? options.descriptionText : '';
  const previousText = typeof options.previousText === 'string' ? options.previousText : '';

  if ((!summaryText && !descriptionText) || limit <= 0) {
    return [];
  }

  const seen = new Set();
  const preferred = [];
  const genericFallback = [];

  const addCandidate = (rawTerm, reason) => {
    const cleanTerm = rawTerm.trim();
    if (cleanTerm.length < 2) {
      return;
    }
    const key = cleanTerm.toLowerCase();
    if (seen.has(key) || STOP_WORDS.has(key) || /^\d+$/.test(cleanTerm)) {
      return;
    }
    seen.add(key);

    if (GENERIC_WORDS.has(key)) {
      genericFallback.push({ term: cleanTerm, reason: `${reason} (generic fallback)` });
    } else {
      preferred.push({ term: cleanTerm, reason });
    }
  };

  const combinedNewText = descriptionText
    ? `${summaryText} ${descriptionText}`.trim()
    : summaryText;

  // Priority (1): Terms added or removed when comparing against previous requirement text.
  if (previousText.trim()) {
    const prevMap = buildDiffTokenMap(previousText);
    const currMap = buildDiffTokenMap(combinedNewText);

    for (const [key, token] of currMap.entries()) {
      if (!prevMap.has(key)) {
        addCandidate(token, 'Added in updated requirement');
      }
    }
    for (const [key, token] of prevMap.entries()) {
      if (!currMap.has(key)) {
        addCandidate(token, 'Removed from previous requirement');
      }
    }
  }

  // Priority (2): Quoted phrases (e.g., "OAuth 2.0").
  for (const phrase of extractQuotedPhrases(summaryText)) {
    addCandidate(phrase, 'Quoted phrase');
  }
  if (descriptionText) {
    for (const phrase of extractQuotedPhrases(descriptionText)) {
      addCandidate(phrase, 'Quoted phrase');
    }
  }

  // Priority (3): Acronyms, mixed-case names, and tokens with digits or hyphens.
  for (const token of extractRawTokens(summaryText)) {
    const techReason = classifyTechnicalToken(token);
    if (techReason) {
      addCandidate(token, techReason);
    }
  }
  if (descriptionText) {
    for (const token of extractRawTokens(descriptionText)) {
      const techReason = classifyTechnicalToken(token);
      if (techReason) {
        addCandidate(token, techReason);
      }
    }
  }

  // Priority (4): Other summary terms, followed by remaining description terms.
  for (const token of extractRawTokens(summaryText)) {
    addCandidate(token.toLowerCase(), 'Summary term');
  }
  if (descriptionText) {
    for (const token of extractRawTokens(descriptionText)) {
      addCandidate(token.toLowerCase(), 'Description term');
    }
  }

  const result = preferred.slice(0, limit);
  // Only fall back to generic words when fewer than 2 stronger terms exist.
  if (preferred.length < 2) {
    for (const fallback of genericFallback) {
      if (result.length >= limit) {
        break;
      }
      result.push(fallback);
    }
  }

  return result;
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
 * Fetches core metadata for a Jira issue (key, summary, labels, status, project).
 * Used when the panel first opens to display the requirement context.
 *
 * @param {string} issueKey - Jira issue key (e.g., "PAY-12").
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @returns {Promise<object>} Normalized issue summary object.
 */
export async function getIssueSummary(issueKey, requestJira, routeFn = forgeRoute) {
  if (!issueKey) {
    throw new Error('Missing issueKey.');
  }

  const data = await fetchJiraJson(
    requestJira,
    routeFn`/rest/api/3/issue/${issueKey}?fields=summary,description,labels,status,issuetype,issuelinks,project`
  );

  const fields = data.fields || {};
  const descriptionText = extractAdfText(fields.description).trim();
  const labels = Array.isArray(fields.labels) ? fields.labels : [];

  return {
    key: data.key || issueKey,
    summary: fields.summary || '',
    descriptionText,
    labels,
    hasRequirementLabel: labels.includes('requirement'),
    status: fields.status?.name || 'Unknown',
    issueType: fields.issuetype?.name || 'Issue',
    projectKey: fields.project?.key || '',
    issuelinks: Array.isArray(fields.issuelinks) ? fields.issuelinks : [],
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
 * Computes a one-line human-readable explanation of why a candidate issue matched
 * the current requirement issue.
 *
 * @param {object} params
 * @param {'link' | 'jql' | 'both'} params.source - Match source.
 * @param {string} params.relation - Explicit link relation or fallback label.
 * @param {string} params.summary - Candidate issue summary.
 * @param {string} params.descriptionText - Candidate issue plain-text description.
 * @param {Array<{ term: string, reason: string }>} params.searchTerms - Extracted search terms.
 * @returns {string} One-line `whyMatched` snippet.
 */
function buildWhyMatched({ source, relation, summary, descriptionText, searchTerms }) {
  if (source === 'link') {
    return `Linked: ${relation}`;
  }

  const cleanSummary = (summary || '').replace(/\s+/g, ' ').trim();
  const cleanDescription = (descriptionText || '').replace(/\s+/g, ' ').trim();

  const summaryMatches = [];
  const descriptionMatches = [];

  for (const entry of searchTerms) {
    const termLower = entry.term.toLowerCase();
    if (cleanSummary.toLowerCase().includes(termLower)) {
      summaryMatches.push(entry.term);
    } else if (cleanDescription.toLowerCase().includes(termLower)) {
      descriptionMatches.push(entry.term);
    }
  }

  const allMatched = [...summaryMatches, ...descriptionMatches];
  let jqlSnippet = 'Matched JQL text search';

  if (allMatched.length > 0) {
    const quotedTerms = allMatched.slice(0, 3).map((term) => `"${term}"`).join(', ');
    if (summaryMatches.length > 0) {
      const excerpt = buildExcerpt(cleanSummary, summaryMatches[0]);
      jqlSnippet = `Matched ${quotedTerms} in summary: "${excerpt}"`;
    } else {
      const excerpt = buildExcerpt(cleanDescription, descriptionMatches[0]);
      jqlSnippet = `Matched ${quotedTerms} in description: "${excerpt}"`;
    }
  }

  if (source === 'both') {
    return `Linked (${relation}) + ${jqlSnippet}`;
  }

  return jqlSnippet;
}

/**
 * Finds related Jira issues for a given requirement issue using two deterministic steps:
 * 1. Direct Jira issue links (`issuelinks` on the issue), with explicit direction relative
 *    to the current issue (`${issue.key} ${relation}`).
 * 2. Project-scoped JQL text search (`POST /rest/api/3/search/jql`) using prioritized keywords.
 *
 * Candidates are deduplicated by issue key and tagged with their match source
 * (`'link'`, `'jql'`, or `'both'`) and a one-line `whyMatched` snippet.
 *
 * @param {string} issueKey - Jira issue key (e.g., "PAY-12").
 * @param {Function} requestJira - Forge `api.asUser().requestJira` function.
 * @param {Function} [routeFn=forgeRoute] - Optional `route` tag override for unit testing.
 * @param {string | { previousText?: string }} [previousTextOrOptions=''] - Optional previous requirement text.
 * @returns {Promise<{ issue: object, searchTerms: Array<{ term: string, reason: string }>, relatedIssues: Array<object> }>}
 */
export async function findRelatedIssues(
  issueKey,
  requestJira,
  routeFn = forgeRoute,
  previousTextOrOptions = ''
) {
  const previousText =
    typeof previousTextOrOptions === 'object' && previousTextOrOptions !== null
      ? (previousTextOrOptions.previousText || '')
      : (typeof previousTextOrOptions === 'string' ? previousTextOrOptions : '');

  const issue = await getIssueSummary(issueKey, requestJira, routeFn);
  const candidatesByKey = new Map();

  // Step 1: Collect directly linked issues first (highest-signal relationship).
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

    if (!candidatesByKey.has(linked.key)) {
      candidatesByKey.set(linked.key, {
        key: linked.key,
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

  // Step 2: Run a project-scoped JQL text search using prioritized keywords.
  const searchTerms = extractSearchTerms(issue.summary, 5, {
    previousText,
    descriptionText: issue.descriptionText,
  });

  if (searchTerms.length > 0 && issue.projectKey) {
    // Strip characters that could break JQL quoted literals.
    const safeProject = issue.projectKey.replace(/["\\]/g, '');
    const safeKey = issue.key.replace(/["\\]/g, '');
    const textClauses = searchTerms
      .map(({ term }) => {
        const safeTerm = term.replace(/["\\]/g, '');
        // Multi-word phrases need escaped inner quotes so JQL treats them as an exact phrase.
        const jqlValue = /\s/.test(safeTerm) ? `\\"${safeTerm}\\"` : safeTerm;
        return `text ~ "${jqlValue}"`;
      })
      .join(' OR ');
    const jql = `project = "${safeProject}" AND key != "${safeKey}" AND (${textClauses})`;

    const searchResult = await fetchJiraJson(
      requestJira,
      routeFn`/rest/api/3/search/jql`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jql,
          maxResults: 15,
          fields: ['summary', 'description', 'status', 'issuetype', 'labels'],
        }),
      }
    );

    const jqlIssues = Array.isArray(searchResult.issues) ? searchResult.issues : [];
    for (const match of jqlIssues) {
      if (!match.key || match.key === issue.key) {
        continue;
      }

      const matchSummary = match.fields?.summary || '';
      const matchDescriptionText = extractAdfText(match.fields?.description).trim();

      const existing = candidatesByKey.get(match.key);
      if (existing) {
        existing.source = 'both';
        if (!existing.summary && matchSummary) {
          existing.summary = matchSummary;
        }
        if (!existing.descriptionText && matchDescriptionText) {
          existing.descriptionText = matchDescriptionText;
        }
      } else {
        candidatesByKey.set(match.key, {
          key: match.key,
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
  // and compute the one-line whyMatched snippet for each candidate.
  const sourceRank = { both: 0, link: 1, jql: 2 };
  const relatedIssues = Array.from(candidatesByKey.values())
    .sort((a, b) => sourceRank[a.source] - sourceRank[b.source])
    .map(({ descriptionText, ...candidate }) => ({
      ...candidate,
      whyMatched: buildWhyMatched({
        source: candidate.source,
        relation: candidate.relation,
        summary: candidate.summary,
        descriptionText,
        searchTerms,
      }),
    }));

  // Omit raw issuelinks from the returned issue summary to keep the payload lean.
  const { issuelinks: _omit, ...cleanIssue } = issue;
  return {
    issue: cleanIssue,
    searchTerms,
    relatedIssues,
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
