import api, { route as forgeRoute } from '@forge/api';

/**
 * Maximum number of ranked terms (excluding separate phrases) included in each
 * Confluence CQL query.
 */
const MAX_QUERY_TERMS = 5;

/**
 * Maximum number of Confluence pages returned per search request and overall.
 */
const MAX_CONFLUENCE_PAGES = 10;

/**
 * Maximum plain-text length of a mapped Confluence page excerpt.
 */
const MAX_EXCERPT_LENGTH = 300;

/**
 * Warning code returned whenever Confluence search fails or is unavailable.
 */
export const CONFLUENCE_UNAVAILABLE_WARNING = 'confluence_unavailable';

/**
 * Lookup table for common HTML entities found in Confluence search excerpts.
 * Decoded in a single regex pass so entities like `&amp;lt;` are never double-decoded.
 */
const HTML_ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/**
 * Tracks whether the one-time response shape diagnostic log has already fired
 * during this runtime container lifecycle (only used when `options.debugShape` is true).
 */
let hasLoggedResponseShape = false;

/**
 * Escapes backslashes and double quotes for safe inclusion inside a Confluence
 * CQL double-quoted string literal.
 *
 * IMPORTANT: Backslashes MUST be escaped BEFORE double quotes. If you escaped
 * quotes first, the backslash added before `"` would be escaped a second time.
 *
 * @param {string} value - Raw term or phrase text.
 * @returns {string} Escaped CQL string content (without surrounding quotes).
 */
export function escapeCqlLiteral(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

/**
 * Extracts a trimmed string term from either a plain string or a term-ranking
 * object (`{ term: '...' }`). Returns an empty string for invalid inputs.
 *
 * @param {string | { term?: string } | null | undefined} entry
 * @returns {string}
 */
function extractTermText(entry) {
  if (typeof entry === 'string') {
    return entry.trim();
  }
  if (entry && typeof entry.term === 'string') {
    return entry.term.trim();
  }
  return '';
}

/**
 * Builds the two OR-joined Confluence CQL queries for page retrieval:
 * - `decisionCql`: searches pages labeled `"decision"` first
 * - `generalCql`: searches all accessible Confluence pages
 *
 * Uses the top 5 ranked `terms` plus all quoted `phrases` (formatted as
 * `text ~ "\"phrase\""`). Clauses are always joined with `OR`, never `AND`,
 * so a single matching term can still surface a relevant decision page.
 *
 * @param {{ terms?: Array<string | { term: string }>, phrases?: Array<string | { term: string }> }} [params={}]
 * @returns {{ decisionCql: string, generalCql: string }}
 */
export function buildConfluenceCqlQueries({ terms = [], phrases = [] } = {}) {
  const seen = new Set();
  const clauses = [];

  // Add quoted phrases first so exact-phrase quoting wins if a phrase also
  // appears inside the top 5 ranked terms array.
  const phraseList = Array.isArray(phrases) ? phrases : [];
  for (const rawPhrase of phraseList) {
    const phrase = extractTermText(rawPhrase);
    if (!phrase) {
      continue;
    }
    const dedupeKey = phrase.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const escaped = escapeCqlLiteral(phrase);
    clauses.push(`text ~ "\\"${escaped}\\""`);
  }

  // Add up to the top 5 ranked terms. Multi-word terms get inner escaped quotes
  // so Confluence treats them as a phrase rather than unrelated words.
  const topTerms = (Array.isArray(terms) ? terms : []).slice(0, MAX_QUERY_TERMS);
  for (const rawTerm of topTerms) {
    const term = extractTermText(rawTerm);
    if (!term) {
      continue;
    }
    const dedupeKey = term.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const escaped = escapeCqlLiteral(term);
    if (/\s/.test(term)) {
      clauses.push(`text ~ "\\"${escaped}\\""`);
    } else {
      clauses.push(`text ~ "${escaped}"`);
    }
  }

  if (clauses.length === 0) {
    return {
      decisionCql: '',
      generalCql: '',
    };
  }

  const joined = clauses.join(' OR ');
  return {
    decisionCql: `type = page AND label = "decision" AND (${joined})`,
    generalCql: `type = page AND (${joined})`,
  };
}

/**
 * Cleans a Confluence search excerpt by stripping highlight markers
 * (`@@@hl@@@` / `@@@endhl@@@`), removing HTML tags, decoding common HTML
 * entities, collapsing repeated whitespace, and truncating to `maxLength`.
 *
 * @param {string} raw - Raw excerpt string from Confluence search API.
 * @param {number} [maxLength=300] - Maximum length of returned plain text.
 * @returns {string} Cleaned plain-text excerpt.
 */
export function stripHtmlAndHighlights(raw, maxLength = MAX_EXCERPT_LENGTH) {
  if (!raw || typeof raw !== 'string') {
    return '';
  }

  // Remove Confluence highlight markers without adding spaces inside words.
  let cleaned = raw.replace(/@@@hl@@@|@@@endhl@@@/g, '');

  // Replace common block-level tags/breaks with spaces so adjacent words do
  // not run together, then strip any remaining HTML tags cleanly.
  cleaned = cleaned.replace(/<\s*(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/td|\/th)\s*\/?>/gi, ' ');
  cleaned = cleaned.replace(/<[^>]*>/g, '');

  // Decode basic HTML entities in a single pass.
  cleaned = cleaned.replace(
    /&(?:amp|lt|gt|quot|#39|nbsp);/gi,
    (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity
  );

  // Collapse runs of whitespace into single spaces and trim edges.
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  if (cleaned.length > maxLength) {
    return cleaned.slice(0, maxLength);
  }
  return cleaned;
}

/**
 * Attempts to extract a Confluence space key from a relative or absolute
 * Confluence URL path (such as `/spaces/ENG/pages/123` or `/display/ENG/...`).
 *
 * @param {string} urlOrPath - Relative webui path or display URL.
 * @returns {string} Extracted space key, or `''` if none is present.
 */
function parseSpaceKeyFromUrl(urlOrPath) {
  if (!urlOrPath || typeof urlOrPath !== 'string') {
    return '';
  }

  const spacesMatch = /\/spaces\/([^/?#]+)/i.exec(urlOrPath);
  if (spacesMatch && spacesMatch[1]) {
    return decodeURIComponent(spacesMatch[1]).trim();
  }

  const displayMatch = /\/display\/([^/?#]+)/i.exec(urlOrPath);
  if (displayMatch && displayMatch[1]) {
    return decodeURIComponent(displayMatch[1]).trim();
  }

  return '';
}

/**
 * Builds an absolute Confluence URL from a base URL and a webui/result path.
 * Returns `null` when an absolute URL cannot be constructed safely.
 *
 * @param {string} rawUrl - Relative `webui` path or already-absolute URL.
 * @param {string} baseUrl - Confluence base URL (typically `_links.base`).
 * @returns {string | null} Absolute URL or `null`.
 */
function buildAbsolutePageUrl(rawUrl, baseUrl) {
  const path = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!path) {
    return null;
  }

  if (/^https?:\/\//i.test(path)) {
    return path;
  }

  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!base || !/^https?:\/\//i.test(base)) {
    return null;
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  let normalizedBase = base.replace(/\/+$/, '');

  // Avoid duplicating `/wiki` when `_links.base` ends in `/wiki` and `webui`
  // already starts with `/wiki/`.
  if (normalizedBase.endsWith('/wiki') && normalizedPath.startsWith('/wiki/')) {
    normalizedBase = normalizedBase.slice(0, -'/wiki'.length);
  }

  return `${normalizedBase}${normalizedPath}`;
}

/**
 * Returns the ranked terms (from strings or `{ term }` objects) that appear
 * case-insensitively inside either the page title or cleaned excerpt.
 *
 * @param {Array<string | { term?: string }>} terms - Ranked search terms.
 * @param {string} title - Page title.
 * @param {string} excerpt - Cleaned plain-text page excerpt.
 * @returns {string[]} Deduplicated matched terms in input order.
 */
function findMatchedTerms(terms, title, excerpt) {
  const haystack = `${title} ${excerpt}`.toLowerCase();
  if (!haystack.trim() || !Array.isArray(terms)) {
    return [];
  }

  const seen = new Set();
  const matched = [];
  for (const rawTerm of terms) {
    const term = extractTermText(rawTerm);
    if (!term) {
      continue;
    }
    const lower = term.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    if (haystack.includes(lower)) {
      seen.add(lower);
      matched.push(term);
    }
  }

  return matched;
}

/**
 * Maps a single raw item from Confluence `/wiki/rest/api/search` into the
 * normalized ContextLedger page shape. Returns `null` if the item lacks a
 * non-empty `id` or `title`.
 *
 * Uses optional chaining throughout because Confluence search payloads vary
 * slightly depending on whether fields are nested under `result.content` or
 * returned at the top level of the search result.
 *
 * @param {object} result - Single entry from `json.results`.
 * @param {{ isDecision?: boolean, terms?: Array<string | { term?: string }>, baseUrl?: string }} [context={}]
 * @returns {{
 *   citationId: string,
 *   id: string,
 *   title: string,
 *   spaceKey: string,
 *   url: string | null,
 *   excerpt: string,
 *   isDecision: boolean,
 *   matchedTerms: string[],
 *   lastModified: string | null
 * } | null}
 */
export function mapConfluenceResult(result, context = {}) {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const rawId = result.content?.id ?? result.id;
  const id = rawId !== null && rawId !== undefined ? String(rawId).trim() : '';

  const rawTitle = result.content?.title ?? result.title;
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';

  // Skip any result that cannot be uniquely identified and titled.
  if (!id || !title) {
    return null;
  }

  const webui =
    result.content?._links?.webui ||
    result._links?.webui ||
    result.url ||
    '';

  const baseUrl =
    context.baseUrl ||
    result.content?._links?.base ||
    result._links?.base ||
    '';

  const spaceKey = String(
    result.content?.space?.key ||
      result.space?.key ||
      parseSpaceKeyFromUrl(result.resultGlobalContainer?.displayUrl) ||
      parseSpaceKeyFromUrl(webui) ||
      ''
  ).trim();

  const excerpt = stripHtmlAndHighlights(result.excerpt || '', MAX_EXCERPT_LENGTH);
  const url = buildAbsolutePageUrl(webui, baseUrl);
  const matchedTerms = findMatchedTerms(context.terms, title, excerpt);

  const rawModified = result.content?.version?.when ?? result.lastModified ?? null;
  const lastModified =
    typeof rawModified === 'string' && rawModified.trim() ? rawModified.trim() : null;

  // Prefer the explicit `context.isDecision` flag set by the caller (true for
  // decisionCql results, false for generalCql results). If omitted (e.g. direct
  // unit test calls), inspect labels metadata when present.
  let isDecision = false;
  if (typeof context.isDecision === 'boolean') {
    isDecision = context.isDecision;
  } else if (Array.isArray(result.content?.metadata?.labels?.results)) {
    isDecision = result.content.metadata.labels.results.some(
      (label) => String(label?.name || '').toLowerCase() === 'decision'
    );
  }

  return {
    citationId: `page:${id}`,
    id,
    title,
    spaceKey,
    url,
    excerpt,
    isDecision,
    matchedTerms,
    lastModified,
  };
}

/**
 * Logs only safe structural metadata (top-level keys, first result keys, and
 * first result `id`/`title`) for debugging Confluence response shapes in dev.
 * Never logs excerpts, bodies, or full result objects.
 *
 * @param {object} json - Parsed JSON response from Confluence search API.
 */
function logSafeResponseShape(json) {
  if (hasLoggedResponseShape || !json || typeof json !== 'object') {
    return;
  }
  hasLoggedResponseShape = true;

  const first = Array.isArray(json.results) ? json.results[0] : null;
  console.log('[confluencePages] response shape', {
    topLevelKeys: Object.keys(json),
    resultCount: Array.isArray(json.results) ? json.results.length : 0,
    firstResultKeys: first && typeof first === 'object' ? Object.keys(first) : [],
    firstId: first?.content?.id ?? first?.id ?? null,
    firstTitle: first?.content?.title ?? first?.title ?? null,
  });
}

/**
 * Searches Confluence pages related to the given ranked terms and phrases
 * using the logged-in user's permissions (`api.asUser().requestConfluence`).
 *
 * Execution order:
 * 1. Runs `decisionCql` (`type = page AND label = "decision" AND (...)`) first.
 * 2. Runs `generalCql` (`type = page AND (...)`) second.
 * 3. Merges results, deduplicates by page ID, keeps decision pages first,
 *    and caps the final list at 10 pages.
 *
 * Never throws: if either Confluence request fails or returns non-2xx, logs
 * only the HTTP status code (or error code/name) and returns
 * `{ pages: [], warnings: ['confluence_unavailable'] }`.
 *
 * @param {{
 *   terms?: Array<string | { term: string }>,
 *   phrases?: Array<string | { term: string }>,
 *   issueKey?: string,
 *   projectKey?: string
 * }} [params={}]
 * @param {{
 *   requestConfluence?: Function | null,
 *   routeFn?: Function,
 *   debugShape?: boolean,
 *   baseUrl?: string
 * }} [options={}]
 * @returns {Promise<{ pages: Array<object>, warnings: string[] }>}
 */
export async function findRelatedPages(
  { terms = [], phrases = [], issueKey = '', projectKey = '' } = {},
  options = {}
) {
  const opts = options && typeof options === 'object' ? options : {};

  // Allow callers/legacy tests to explicitly pass `null` to skip Confluence calls.
  if (opts.requestConfluence === null) {
    return { pages: [], warnings: [] };
  }

  const { decisionCql, generalCql } = buildConfluenceCqlQueries({ terms, phrases });
  if (!decisionCql && !generalCql) {
    return { pages: [], warnings: [] };
  }

  const routeFn = typeof opts.routeFn === 'function' ? opts.routeFn : forgeRoute;
  const requestConfluence =
    typeof opts.requestConfluence === 'function'
      ? opts.requestConfluence
      : (pathRoute, reqOpts) => api.asUser().requestConfluence(pathRoute, reqOpts);

  // Build one combined list of ranked terms/phrases for `matchedTerms` checks.
  const matchTermCandidates = [
    ...(Array.isArray(phrases) ? phrases : []),
    ...(Array.isArray(terms) ? terms : []),
  ];

  /**
   * Executes one CQL search call using Forge's `route` tag so the CQL string
   * is properly URL-encoded before being sent.
   */
  const runSearch = async (cql, isDecision) => {
    const startMs = Date.now();
    const response = await requestConfluence(
      routeFn`/wiki/rest/api/search?cql=${cql}&limit=${MAX_CONFLUENCE_PAGES}`
    );

    const status = response?.status;
    if (!response || !response.ok) {
      console.error('[confluencePages] search failed', {
        status: typeof status === 'number' ? status : 'unknown',
        issueKey: issueKey || null,
        projectKey: projectKey || null,
        isDecision,
        durationMs: Date.now() - startMs,
      });
      return { ok: false, pages: [] };
    }

    const json = await response.json();
    if (opts.debugShape) {
      logSafeResponseShape(json);
    }

    const baseUrl = opts.baseUrl || json?._links?.base || '';
    const rawResults = Array.isArray(json?.results) ? json.results : [];
    const mapped = rawResults
      .map((item) =>
        mapConfluenceResult(item, {
          isDecision,
          terms: matchTermCandidates,
          baseUrl,
        })
      )
      .filter(Boolean);

    console.log('[confluencePages] search ok', {
      status: typeof status === 'number' ? status : 200,
      issueKey: issueKey || null,
      projectKey: projectKey || null,
      isDecision,
      count: mapped.length,
      durationMs: Date.now() - startMs,
    });

    return { ok: true, pages: mapped };
  };

  try {
    // Run decision pages first so they always precede general matches after dedup.
    const decisionOutcome = await runSearch(decisionCql, true);
    if (!decisionOutcome.ok) {
      return { pages: [], warnings: [CONFLUENCE_UNAVAILABLE_WARNING] };
    }

    const generalOutcome = await runSearch(generalCql, false);
    if (!generalOutcome.ok) {
      return { pages: [], warnings: [CONFLUENCE_UNAVAILABLE_WARNING] };
    }

    // Merge, deduplicate by page ID (keeping decision pages first), and cap at 10.
    const seenIds = new Set();
    const pages = [];

    for (const page of [...decisionOutcome.pages, ...generalOutcome.pages]) {
      if (seenIds.has(page.id)) {
        continue;
      }
      seenIds.add(page.id);
      pages.push(page);
      if (pages.length >= MAX_CONFLUENCE_PAGES) {
        break;
      }
    }

    return { pages, warnings: [] };
  } catch (err) {
    // Log only error code/name — never log error messages that may echo query/page text.
    console.error('[confluencePages] search error', {
      code: err?.code || err?.name || 'UNKNOWN_ERROR',
      issueKey: issueKey || null,
      projectKey: projectKey || null,
    });
    return { pages: [], warnings: [CONFLUENCE_UNAVAILABLE_WARNING] };
  }
}
