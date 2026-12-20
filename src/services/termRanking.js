import api, { route as forgeRoute } from '@forge/api';

/**
 * Deterministic IDF-based search term ranking for Jira issues and Confluence pages.
 *
 * Pipeline:
 * 1. Normalize text (strip markup, URLs, and Jira issue keys).
 * 2. Tokenize into quoted phrases and clean word tokens while detecting shape
 *    signals (acronyms, mixedCase, digits+letters, hyphens) before lowercasing.
 * 3. Extract up to CANDIDATE_CAP (10) unique candidates in priority order:
 *    changed terms (added/removed) -> quoted phrases -> summary -> description.
 * 4. Count document frequencies (DF) in the target Jira project using Jira's
 *    approximate-count endpoint, cached in Forge Key-Value Storage (KVS) for 6 hours.
 * 5. Score candidates as `IDF * product(boosts)`, detect generic high-DF words,
 *    and select top 5 terms above MIN_SCORE (falling back to top 2 if needed).
 * 6. Build OR-joined JQL and Confluence CQL query strings.
 */

// --- Scoring & retrieval tuning constants ---
export const BOOST_CHANGED = 2.0;
export const BOOST_PHRASE = 2.0;
export const BOOST_SHAPE = 1.5;
export const BOOST_SUMMARY = 1.2;
export const CANDIDATE_CAP = 10;
export const MAX_RESULTS = 5;
export const MIN_SCORE = 0.5;
export const FALLBACK_MIN_COUNT = 2;
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_PARALLEL_DF = 5;
export const DEFAULT_DF_TIMEOUT_MS = 3000;

/**
 * Tiny fixed list of pure English function words (articles, prepositions,
 * conjunctions, and copula verbs). Intentionally contains NO domain words
 * because domain specificity is measured dynamically via project IDF.
 */
export const FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'for', 'of', 'to', 'in', 'on',
  'and', 'or', 'with', 'is', 'are', 'be', 'this', 'that',
]);

/**
 * Short default delay (ms) before retrying once after a Jira 429 rate-limit response.
 */
const DEFAULT_RATE_LIMIT_DELAY_MS = 250;
const MAX_RATE_LIMIT_DELAY_MS = 1000;

/**
 * Lazily resolves Forge Key-Value Storage (`@forge/kvs`) when no custom storage
 * adapter is injected (e.g. in production Forge runtime). Returns null in local
 * unit tests or environments where `@forge/kvs` is unavailable.
 */
let cachedForgeKvsPromise = null;
async function resolveDefaultStorage() {
  if (!cachedForgeKvsPromise) {
    cachedForgeKvsPromise = import('@forge/kvs')
      .then((mod) => mod.kvs || mod.default || null)
      .catch(() => null);
  }
  return cachedForgeKvsPromise;
}

/**
 * Safely converts plain strings or Atlassian Document Format (ADF) JSON objects
 * into plain text so callers can pass either format without crashing.
 *
 * @param {unknown} value - Plain text string, ADF node, array, or null/undefined.
 * @returns {string} Plain text representation.
 */
function coercePlainText(value) {
  if (!value) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(coercePlainText).filter(Boolean).join(' ');
  }
  if (typeof value !== 'object') {
    return '';
  }
  if (value.type === 'text' && typeof value.text === 'string') {
    return value.text;
  }
  if (value.type === 'hardBreak') {
    return ' ';
  }
  if (Array.isArray(value.content)) {
    return value.content.map(coercePlainText).filter(Boolean).join(' ');
  }
  return '';
}

/**
 * Normalizes free text by removing HTML/markdown/Jira wiki markup, URLs,
 * and Jira issue keys (such as `PROJ-123`) while preserving double quotes so
 * quoted phrases can still be extracted downstream.
 *
 * @param {string} text - Raw input text.
 * @returns {string} Cleaned plain text.
 */
export function normalizeText(text) {
  const raw = coercePlainText(text);
  if (!raw) {
    return '';
  }

  let cleaned = raw;

  // 1. Replace markdown images/links `[label](url)` with their readable label.
  cleaned = cleaned.replace(/!?\[([^\]]*)\]\((?:https?:\/\/|mailto:|\/)[^)]*\)/gi, ' $1 ');

  // 2. Replace Jira wiki links `[label|https://...]` with `label`, and drop bare `[https://...]`.
  cleaned = cleaned.replace(/\[([^|\]]+)\|(?:https?:\/\/|mailto:)[^\]]+\]/gi, ' $1 ');
  cleaned = cleaned.replace(/\[(?:https?:\/\/|mailto:)[^\]]+\]/gi, ' ');

  // 3. Strip standalone URLs (http/https and bare www. domains).
  cleaned = cleaned.replace(/\bhttps?:\/\/[^\s"'<>()[\]]+/gi, ' ');
  cleaned = cleaned.replace(/\bwww\.[^\s"'<>()[\]]+/gi, ' ');

  // 4. Strip HTML tags (e.g. `<p>`, `<a href="...">`, `</code>`).
  cleaned = cleaned.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');

  // 5. Strip Jira wiki macros and inline monospace delimiters (`{code:java}`, `{noformat}`, `{{mono}}`).
  cleaned = cleaned.replace(/\{[a-zA-Z]+(?::[^}]*)?\}/g, ' ');
  cleaned = cleaned.replace(/\{\{|\}\}/g, ' ');

  // 6. Strip markdown fenced code markers, inline backticks, headings, and emphasis tokens.
  cleaned = cleaned.replace(/```[a-zA-Z0-9_-]*/g, ' ');
  cleaned = cleaned.replace(/`/g, ' ');
  cleaned = cleaned.replace(/(^|\n)\s*(?:h[1-6]|bq)\.\s+/gim, ' ');
  cleaned = cleaned.replace(/(^|\s)#{1,6}\s+/gm, ' ');
  cleaned = cleaned.replace(/(^|\s)>\s+/gm, ' ');
  cleaned = cleaned.replace(/\*\*|__|~~/g, ' ');
  cleaned = cleaned.replace(/(^|\s)[*+~^]+|[*+~^]+(?=\s|$)/g, ' ');

  // 7. Strip Jira issue keys (e.g., `PROJ-123`, `PAY-12`, `DESIGN-1`).
  cleaned = cleaned.replace(/\b[A-Z][A-Z0-9_]+-\d+\b/g, ' ');

  // Collapse repeated whitespace while keeping single spaces for phrase parsing.
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Detects technical token shape signals BEFORE lowercasing:
 * - `acronym`: 2 to 6 uppercase letters (e.g., `JWT`, `AI`, `OAuth` is false)
 * - `mixedCase`: internal uppercase/lowercase transition (e.g., `OAuth`, `GraphQL`),
 *   excluding normal sentence-initial capitalization like `Create`
 * - `hasDigitWithLetters`: contains both ASCII letters and digits (e.g., `oauth2`, `v2-api`)
 * - `hasHyphen`: contains `-` inside the token (e.g., `v2-api`, `rate-limit`)
 *
 * @param {string} rawToken - Original-case token.
 * @returns {{ acronym: boolean, mixedCase: boolean, hasDigitWithLetters: boolean, hasHyphen: boolean }}
 */
function detectTokenShapes(rawToken) {
  const acronym = /^[A-Z]{2,6}$/.test(rawToken);
  const mixedCase = /(?:[a-z][A-Z]|[A-Z]{2,}[a-z])/.test(rawToken);
  const hasDigitWithLetters = /[a-zA-Z]/.test(rawToken) && /\d/.test(rawToken);
  const hasHyphen = rawToken.includes('-');

  return {
    acronym,
    mixedCase,
    hasDigitWithLetters,
    hasHyphen,
  };
}

/**
 * Extracts quoted phrases (text inside double quotes) and normalized word tokens
 * from text.
 *
 * Tokenization rules:
 * - Allows letters, digits, `-`, and `.` inside a token (never leading/trailing `.` or `-`).
 * - Drops numeric-only tokens (e.g. `2.0`, `123`) and tokens shorter than 3 chars
 *   unless they are 2-6 capital acronyms (`AI`, `UI`, `JWT`).
 * - Detects token shapes before lowercasing, then lowercases, removes FUNCTION_WORDS,
 *   and deduplicates while preserving first-seen order.
 *
 * @param {string} text - Input text (raw or already normalized).
 * @returns {{
 *   phrases: Array<{ term: string, isPhrase: true, hasShape: boolean, shapes: object }>,
 *   tokens: Array<{ term: string, isPhrase: false, hasShape: boolean, shapes: object }>
 * }}
 */
export function tokenize(text) {
  const normalized = normalizeText(text);
  if (!normalized) {
    return { phrases: [], tokens: [] };
  }

  // Extract quoted phrases first (text inside double quotes).
  const phrasesByTerm = new Map();
  const quoteRegex = /"([^"]+)"/g;
  let quoteMatch;
  while ((quoteMatch = quoteRegex.exec(normalized)) !== null) {
    const rawPhrase = quoteMatch[1].replace(/\s+/g, ' ').trim();
    // Strip leading/trailing punctuation other than internal letters/digits.
    const cleanPhrase = rawPhrase.replace(/^[.-]+|[.-]+$/g, '').trim();
    if (!cleanPhrase || !/[a-zA-Z]/.test(cleanPhrase)) {
      continue;
    }

    const lowerPhrase = cleanPhrase.toLowerCase();
    if (lowerPhrase.length < 2 || FUNCTION_WORDS.has(lowerPhrase)) {
      continue;
    }

    if (!phrasesByTerm.has(lowerPhrase)) {
      phrasesByTerm.set(lowerPhrase, {
        term: lowerPhrase,
        isPhrase: true,
        hasShape: false,
        shapes: {
          acronym: false,
          mixedCase: false,
          hasDigitWithLetters: false,
          hasHyphen: cleanPhrase.includes('-'),
        },
      });
    }
  }

  // Extract word/identifier tokens allowing internal '-' and '.' only.
  const tokensByTerm = new Map();
  const rawTokens = normalized.match(/[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*/g) || [];

  for (const rawToken of rawTokens) {
    // Drop numeric/punctuation-only tokens (e.g. "2.0", "123", "1.2.3").
    if (!/[a-zA-Z]/.test(rawToken)) {
      continue;
    }

    // Detect shapes BEFORE lowercasing so acronyms and mixedCase are preserved.
    const shapes = detectTokenShapes(rawToken);
    if (rawToken.length < 3 && !shapes.acronym) {
      continue;
    }

    const term = rawToken.toLowerCase();
    if (FUNCTION_WORDS.has(term)) {
      continue;
    }

    const hasShape =
      shapes.acronym ||
      shapes.mixedCase ||
      shapes.hasDigitWithLetters ||
      shapes.hasHyphen;

    const existing = tokensByTerm.get(term);
    if (existing) {
      // Merge shape flags if the same word appeared with different casing later.
      existing.hasShape = existing.hasShape || hasShape;
      existing.shapes.acronym = existing.shapes.acronym || shapes.acronym;
      existing.shapes.mixedCase = existing.shapes.mixedCase || shapes.mixedCase;
      existing.shapes.hasDigitWithLetters =
        existing.shapes.hasDigitWithLetters || shapes.hasDigitWithLetters;
      existing.shapes.hasHyphen = existing.shapes.hasHyphen || shapes.hasHyphen;
    } else {
      tokensByTerm.set(term, {
        term,
        isPhrase: false,
        hasShape,
        shapes,
      });
    }
  }

  return {
    phrases: Array.from(phrasesByTerm.values()),
    tokens: Array.from(tokensByTerm.values()),
  };
}

/**
 * Extracts and deduplicates up to CANDIDATE_CAP (10) search candidates from
 * an issue's summary, description, and optional oldText/newText diff.
 *
 * Priority order:
 * 1. Changed terms (added or removed between `oldText` and `newText`).
 * 2. Quoted phrases from summary and description (plus newText/oldText if any).
 * 3. Summary tokens.
 * 4. Description tokens.
 *
 * @param {{ summary?: string, description?: unknown, oldText?: string, newText?: string }} [input={}]
 * @returns {Array<{
 *   term: string,
 *   source: 'added' | 'removed' | 'phrase' | 'summary' | 'description',
 *   changed: 'added' | 'removed' | null,
 *   isPhrase: boolean,
 *   hasShape: boolean,
 *   inSummary: boolean,
 *   shapes: object
 * }>}
 */
export function extractCandidates({
  summary = '',
  description = '',
  oldText = '',
  newText = '',
} = {}) {
  const summaryParsed = tokenize(summary);
  const descParsed = tokenize(description);

  const summaryTermSet = new Set(summaryParsed.tokens.map((t) => t.term));
  const summaryPhraseSet = new Set(summaryParsed.phrases.map((p) => p.term));

  const oldClean = coercePlainText(oldText).trim();
  const newClean = coercePlainText(newText).trim();
  const hasDiff = Boolean(oldClean && newClean);

  const candidatesByTerm = new Map();

  /**
   * Registers or enriches a candidate in priority order. Once CANDIDATE_CAP is
   * reached, new distinct terms are ignored (while metadata flags on already-added
   * terms can still be enriched).
   */
  const addCandidate = (entry, { source, changed = null, isPhrase = false, inSummary = false }) => {
    const existing = candidatesByTerm.get(entry.term);
    if (existing) {
      existing.hasShape = existing.hasShape || Boolean(entry.hasShape);
      existing.isPhrase = existing.isPhrase || isPhrase;
      existing.inSummary = existing.inSummary || inSummary;
      if (!existing.changed && changed) {
        existing.changed = changed;
        existing.source = changed;
      }
      return;
    }

    if (candidatesByTerm.size >= CANDIDATE_CAP) {
      return;
    }

    candidatesByTerm.set(entry.term, {
      term: entry.term,
      source,
      changed,
      isPhrase,
      hasShape: Boolean(entry.hasShape),
      inSummary,
      shapes: entry.shapes || {
        acronym: false,
        mixedCase: false,
        hasDigitWithLetters: false,
        hasHyphen: false,
      },
    });
  };

  // 1. Changed terms (added or removed when both oldText and newText are non-empty).
  if (hasDiff) {
    const oldParsed = tokenize(oldClean);
    const newParsed = tokenize(newClean);

    const oldMap = new Map(oldParsed.tokens.map((t) => [t.term, t]));
    const newMap = new Map(newParsed.tokens.map((t) => [t.term, t]));

    // Removed terms (in oldText, not in newText) and added terms (in newText, not in oldText).
    for (const token of oldParsed.tokens) {
      if (!newMap.has(token.term)) {
        addCandidate(token, {
          source: 'removed',
          changed: 'removed',
          inSummary: summaryTermSet.has(token.term),
        });
      }
    }
    for (const token of newParsed.tokens) {
      if (!oldMap.has(token.term)) {
        addCandidate(token, {
          source: 'added',
          changed: 'added',
          inSummary: summaryTermSet.has(token.term),
        });
      }
    }
  }

  // 2. Quoted phrases (summary phrases first, then description phrases).
  for (const phrase of summaryParsed.phrases) {
    addCandidate(phrase, {
      source: 'phrase',
      isPhrase: true,
      inSummary: true,
    });
  }
  for (const phrase of descParsed.phrases) {
    addCandidate(phrase, {
      source: 'phrase',
      isPhrase: true,
      inSummary: summaryPhraseSet.has(phrase.term),
    });
  }

  // 3. Summary word tokens.
  for (const token of summaryParsed.tokens) {
    addCandidate(token, {
      source: 'summary',
      inSummary: true,
    });
  }

  // 4. Description word tokens.
  for (const token of descParsed.tokens) {
    addCandidate(token, {
      source: 'description',
      inSummary: summaryTermSet.has(token.term),
    });
  }

  return Array.from(candidatesByTerm.values());
}

/**
 * Escapes backslashes and double quotes for safe inclusion inside JQL/CQL double-quoted strings.
 * Backslashes MUST be escaped before quotes so inserted backslashes are not double-escaped.
 *
 * @param {string} value - Raw string value.
 * @returns {string} JQL-escaped string.
 */
function escapeJqlLiteral(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Builds a single `text ~ ...` JQL/CQL clause for a term or multi-word phrase.
 * Multi-word phrases are wrapped in escaped inner quotes so Jira/Confluence match
 * the exact phrase rather than independent tokens.
 *
 * @param {string} term - Search term or phrase.
 * @returns {string} JQL/CQL `text ~ ...` predicate.
 */
function buildTextClause(term) {
  const escaped = escapeJqlLiteral(term);
  if (/\s/.test(term)) {
    return `text ~ "\\"${escaped}\\""`;
  }
  return `text ~ "${escaped}"`;
}

/**
 * Sanitizes a Forge KVS cache key by replacing all whitespace, '/', and '\'
 * characters with '_'.
 *
 * @param {string} projectKey - Jira project key.
 * @param {string} suffix - Term string or `__N`.
 * @returns {string} Safe KVS key.
 */
function buildCacheKey(projectKey, suffix) {
  return `df:${projectKey}:${suffix}`.replace(/[\s/\\]/g, '_');
}

/**
 * Sleeps for `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses a capped backoff delay (in ms) from an HTTP 429 response's `Retry-After`
 * header, falling back to `DEFAULT_RATE_LIMIT_DELAY_MS` (250ms).
 *
 * @param {Response | object} response - Fetch-like response object.
 * @returns {number} Delay in milliseconds.
 */
function getRetryDelayMs(response) {
  const headerValue = response?.headers?.get?.('retry-after') ?? response?.headers?.get?.('Retry-After');
  if (headerValue !== null && headerValue !== undefined && headerValue !== '') {
    const seconds = Number(headerValue);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.max(seconds * 1000, 10), MAX_RATE_LIMIT_DELAY_MS);
    }
  }
  return DEFAULT_RATE_LIMIT_DELAY_MS;
}

/**
 * Executes a single `POST /rest/api/3/search/approximate-count` request with a
 * hard per-call timeout and a single backoff+retry on HTTP 429. Never throws;
 * returns a non-negative integer count on success or `null` on any failure/timeout.
 *
 * @param {string} jql - JQL query string to count.
 * @param {object} deps
 * @returns {Promise<number | null>}
 */
async function fetchApproximateCount(jql, { requestJira, routeFn, timeoutMs }) {
  const attemptRequest = async () => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timerId = null;

    try {
      const fetchPromise = requestJira(
        routeFn`/rest/api/3/search/approximate-count`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jql }),
          ...(controller ? { signal: controller.signal } : {}),
        }
      );

      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          if (controller) {
            controller.abort();
          }
          reject(new Error(`approximate-count timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      return await Promise.race([fetchPromise, timeoutPromise]);
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  };

  try {
    let response = await attemptRequest();

    // If Jira rate-limits us (429), back off briefly once and retry once.
    if (response && response.status === 429) {
      const waitMs = getRetryDelayMs(response);
      await delay(waitMs);
      response = await attemptRequest();
    }

    if (!response || !response.ok) {
      return null;
    }

    const data = await response.json();
    if (typeof data?.count === 'number' && Number.isFinite(data.count) && data.count >= 0) {
      return data.count;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Runs an array of async task factories with at most `concurrency` running at once.
 *
 * @param {Array<() => Promise<void>>} tasks
 * @param {number} concurrency
 * @returns {Promise<void>}
 */
async function runWithConcurrency(tasks, concurrency) {
  const limit = Math.max(1, concurrency);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const current = nextIndex;
      nextIndex += 1;
      await tasks[current]();
    }
  });

  await Promise.all(workers);
}

/**
 * Counts project-scoped document frequencies (`df`) for each candidate term and
 * the total issue count (`N`) in the project using Jira's `approximate-count` API
 * and Forge KVS caching (6-hour TTL).
 *
 * Never throws: any API failure or timeout sets `df: null` for the failed term
 * and sets `usedFallback: true` so deterministic heuristic scoring still works.
 *
 * @param {Array<{ term: string }>} candidates - Candidate term objects.
 * @param {object} [options={}]
 * @param {string} [options.projectKey] - Jira project key (e.g. `"PAY"`).
 * @param {Function} [options.requestJira] - Forge `requestJira` function (defaults to `api.asUser().requestJira`).
 * @param {Function} [options.routeFn=forgeRoute] - Forge `route` tag helper.
 * @param {{ get: Function, set: Function } | null} [options.storage] - KVS adapter (pass `null` to disable).
 * @param {() => number} [options.nowFn=Date.now] - Clock function for TTL checks.
 * @param {number} [options.timeoutMs=DEFAULT_DF_TIMEOUT_MS] - Per-call timeout in ms.
 * @param {number} [options.maxParallel=MAX_PARALLEL_DF] - Max concurrent DF requests.
 * @returns {Promise<{ N: number | null, dfMap: Map<string, number | null>, usedFallback: boolean }>}
 */
export async function countDocumentFrequencies(candidates = [], options = {}) {
  const {
    projectKey = '',
    requestJira = (pathRoute, fetchOpts) => api.asUser().requestJira(pathRoute, fetchOpts),
    routeFn = forgeRoute,
    storage: providedStorage,
    nowFn = Date.now,
    timeoutMs = DEFAULT_DF_TIMEOUT_MS,
    maxParallel = MAX_PARALLEL_DF,
  } = options;

  const dfMap = new Map();
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { N: null, dfMap, usedFallback: false };
  }

  if (!projectKey) {
    for (const candidate of candidates) {
      dfMap.set(candidate.term, null);
    }
    return { N: null, dfMap, usedFallback: true };
  }

  // Resolve storage: explicit `null` disables caching; `undefined` uses Forge KVS if available.
  const storage = providedStorage === undefined
    ? await resolveDefaultStorage()
    : providedStorage;

  const now = nowFn();
  const isFresh = (entry) =>
    Boolean(
      entry &&
      typeof entry.ts === 'number' &&
      now - entry.ts >= 0 &&
      now - entry.ts < CACHE_TTL_MS
    );

  const safeGet = async (key) => {
    if (!storage || typeof storage.get !== 'function') {
      return null;
    }
    try {
      return await storage.get(key);
    } catch {
      return null;
    }
  };

  const safeSet = async (key, value) => {
    if (!storage || typeof storage.set !== 'function') {
      return;
    }
    try {
      await storage.set(key, value);
    } catch {
      // Cache writes are best-effort; never fail ranking on storage errors.
    }
  };

  const safeProjectLiteral = escapeJqlLiteral(projectKey);
  const nCacheKey = buildCacheKey(projectKey, '__N');

  let N = null;
  let usedFallback = false;
  const uncachedTerms = [];

  // Check KVS cache for total project issue count N and each candidate term in parallel.
  const cachedN = await safeGet(nCacheKey);
  if (isFresh(cachedN) && typeof cachedN.N === 'number' && cachedN.N >= 0) {
    N = cachedN.N;
  }

  await Promise.all(
    candidates.map(async (candidate) => {
      const termKey = buildCacheKey(projectKey, candidate.term);
      const cachedTerm = await safeGet(termKey);
      if (isFresh(cachedTerm) && typeof cachedTerm.df === 'number' && cachedTerm.df >= 0) {
        dfMap.set(candidate.term, cachedTerm.df);
      } else {
        uncachedTerms.push(candidate.term);
      }
    })
  );

  // Build throttled Jira approximate-count tasks for any cache misses.
  const tasks = [];

  if (N === null) {
    tasks.push(async () => {
      const count = await fetchApproximateCount(
        `project = "${safeProjectLiteral}"`,
        { requestJira, routeFn, timeoutMs }
      );
      if (count !== null) {
        N = count;
        await safeSet(nCacheKey, { N: count, ts: nowFn() });
      } else {
        usedFallback = true;
      }
    });
  }

  const fetchedCounts = new Map();
  for (const term of uncachedTerms) {
    tasks.push(async () => {
      const jql = `project = "${safeProjectLiteral}" AND ${buildTextClause(term)}`;
      const count = await fetchApproximateCount(jql, { requestJira, routeFn, timeoutMs });
      fetchedCounts.set(term, count);
      if (count === null) {
        dfMap.set(term, null);
        usedFallback = true;
      } else {
        dfMap.set(term, count);
      }
    });
  }

  if (tasks.length > 0) {
    await runWithConcurrency(tasks, maxParallel);

    // Persist newly fetched term counts alongside the final resolved N.
    await Promise.all(
      Array.from(fetchedCounts.entries()).map(async ([term, count]) => {
        if (count !== null) {
          await safeSet(buildCacheKey(projectKey, term), {
            df: count,
            N,
            ts: nowFn(),
          });
        }
      })
    );
  }

  return { N, dfMap, usedFallback };
}

/**
 * Scores candidate search terms using smoothed Inverse Document Frequency (IDF)
 * combined with deterministic structural boosts:
 * - `idf = ln((N + 1) / (df + 1))` (clamped at 0)
 * - Removed terms with `df === 0` are retained and assigned the run's maximum IDF
 *   (`ln(N + 1)` when `N > 0`, or max observed IDF).
 * - Multiplies applicable boosts: changed (2.0), phrase (2.0), shape (1.5), summary (1.2).
 * - When `df === null` or `N === null`, falls back to heuristic-only scoring (`product(boosts)`).
 * - Flags `generic: true` when `N >= 10` and `df / N > 0.5`.
 *
 * @param {Array<object>} candidates - Candidate objects from `extractCandidates`.
 * @param {Map<string, number | null> | Record<string, number | null>} dfMap - Document frequencies by term.
 * @param {number | null} N - Total issue count in the project.
 * @returns {{ scored: Array<object>, usedFallback: boolean }}
 */
export function scoreCandidates(candidates = [], dfMap = new Map(), N = null) {
  const hasValidN = typeof N === 'number' && Number.isFinite(N) && N >= 0;
  let usedFallback = !hasValidN;

  const readDf = (term) => {
    if (dfMap instanceof Map) {
      return dfMap.has(term) ? dfMap.get(term) : null;
    }
    if (dfMap && typeof dfMap === 'object' && Object.prototype.hasOwnProperty.call(dfMap, term)) {
      return dfMap[term];
    }
    return null;
  };

  // First pass: compute raw numeric IDFs for normal terms so we know the run's max IDF.
  let maxObservedIdf = hasValidN ? Math.log(N + 1) : 0;
  const rawEntries = candidates.map((candidate, priorityIndex) => {
    const df = readDf(candidate.term);
    const hasValidDf = typeof df === 'number' && Number.isFinite(df) && df >= 0;

    let rawIdf = null;
    if (hasValidN && hasValidDf) {
      if (candidate.changed === 'removed' && df === 0) {
        // Assign after pass 1 using the run's maximum IDF.
        rawIdf = null;
      } else {
        rawIdf = Math.max(0, Math.log((N + 1) / (df + 1)));
        if (rawIdf > maxObservedIdf) {
          maxObservedIdf = rawIdf;
        }
      }
    } else {
      usedFallback = true;
    }

    return { candidate, priorityIndex, df: hasValidDf ? df : null, hasValidDf, rawIdf };
  });

  const scored = rawEntries.map(({ candidate, priorityIndex, df, hasValidDf, rawIdf }) => {
    let effectiveIdf = rawIdf;
    if (hasValidN && hasValidDf && candidate.changed === 'removed' && df === 0) {
      effectiveIdf = maxObservedIdf;
    }

    const isChanged = candidate.changed === 'added' || candidate.changed === 'removed';
    const isPhrase = Boolean(candidate.isPhrase);
    const hasShape = Boolean(candidate.hasShape);
    const inSummary = Boolean(candidate.inSummary);

    const changedFactor = isChanged ? BOOST_CHANGED : 1;
    const phraseFactor = isPhrase ? BOOST_PHRASE : 1;
    const shapeFactor = hasShape ? BOOST_SHAPE : 1;
    const summaryFactor = inSummary ? BOOST_SUMMARY : 1;
    const multiplier = changedFactor * phraseFactor * shapeFactor * summaryFactor;

    const rawScore = effectiveIdf !== null ? effectiveIdf * multiplier : multiplier;
    const generic = Boolean(hasValidN && N >= 10 && hasValidDf && (df / N) > 0.5);

    return {
      term: candidate.term,
      score: Number(rawScore.toFixed(2)),
      df,
      idf: effectiveIdf !== null ? Number(effectiveIdf.toFixed(4)) : null,
      source: candidate.source,
      boosts: {
        changed: changedFactor,
        phrase: phraseFactor,
        shape: shapeFactor,
        summary: summaryFactor,
        multiplier: Number(multiplier.toFixed(4)),
      },
      generic,
      _isPhrase: isPhrase,
      _rawScore: rawScore,
      _priorityIndex: priorityIndex,
    };
  });

  // Sort deterministically: higher raw score -> non-generic -> candidate priority -> alphabetical.
  scored.sort((a, b) => {
    if (b._rawScore !== a._rawScore) {
      return b._rawScore - a._rawScore;
    }
    if (a.generic !== b.generic) {
      return Number(a.generic) - Number(b.generic);
    }
    if (a._priorityIndex !== b._priorityIndex) {
      return a._priorityIndex - b._priorityIndex;
    }
    return a.term.localeCompare(b.term);
  });

  const cleanScored = scored.map(({ _rawScore, _priorityIndex, ...rest }) => rest);
  return { scored: cleanScored, usedFallback };
}

/**
 * Full IDF ranking entry point used by `jiraIssues.js`.
 *
 * Extracts candidates from the issue summary, description, and optional old/new
 * change text, counts project document frequencies with Forge KVS caching,
 * scores terms with IDF + boosts, and selects the top 5 terms with `score >= 0.5`
 * (falling back to top 2 terms when fewer than 2 clear `MIN_SCORE`).
 *
 * @param {object} input
 * @param {string} [input.projectKey]
 * @param {string} [input.issueKey]
 * @param {string} [input.summary]
 * @param {unknown} [input.description]
 * @param {string} [input.oldText]
 * @param {string} [input.newText]
 * @param {object} [deps={}] - Optional overrides for testing (`requestJira`, `routeFn`, `storage`, `nowFn`, `timeoutMs`, `maxParallel`).
 * @returns {Promise<{
 *   terms: Array<{ term: string, score: number, df: number | null, idf: number | null, source: string, boosts: object, generic: boolean }>,
 *   phrases: string[],
 *   N: number | null,
 *   usedFallback: boolean
 * }>}
 */
export async function rankSearchTerms(input = {}, deps = {}) {
  const {
    projectKey = '',
    summary = '',
    description = '',
    oldText = '',
    newText = '',
  } = input;

  const candidates = extractCandidates({ summary, description, oldText, newText });
  if (candidates.length === 0) {
    return {
      terms: [],
      phrases: [],
      N: null,
      usedFallback: false,
    };
  }

  const { N, dfMap, usedFallback: dfFallback } = await countDocumentFrequencies(candidates, {
    projectKey,
    ...deps,
  });

  const { scored, usedFallback: scoreFallback } = scoreCandidates(candidates, dfMap, N);

  const passing = scored.filter((item) => item.score >= MIN_SCORE);
  let selected;
  let selectionFallback = false;

  if (passing.length >= FALLBACK_MIN_COUNT) {
    selected = passing.slice(0, MAX_RESULTS);
  } else {
    selected = scored.slice(0, FALLBACK_MIN_COUNT);
    selectionFallback = true;
  }

  const phrases = selected
    .filter((item) => item._isPhrase || item.source === 'phrase')
    .map((item) => item.term);

  const terms = selected.map(({ _isPhrase, ...publicTerm }) => publicTerm);

  return {
    terms,
    phrases,
    N,
    usedFallback: Boolean(dfFallback || scoreFallback || selectionFallback),
  };
}

/**
 * Normalizes and deduplicates an array of terms/phrases into JQL/CQL `text ~ ...` clauses,
 * placing phrases first followed by single terms.
 *
 * @param {Array<string | { term: string }>} terms
 * @param {Array<string | { term: string }>} phrases
 * @returns {string[]}
 */
function buildUniqueTextClauses(terms = [], phrases = []) {
  const seen = new Set();
  const clauses = [];

  const pushTerm = (entry) => {
    const rawTerm = typeof entry === 'string' ? entry : entry?.term;
    if (!rawTerm || typeof rawTerm !== 'string') {
      return;
    }
    const trimmed = rawTerm.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    clauses.push(buildTextClause(trimmed));
  };

  for (const phrase of phrases) {
    pushTerm(phrase);
  }
  for (const term of terms) {
    pushTerm(term);
  }

  return clauses;
}

/**
 * Builds a project-scoped JQL search query joining ranked phrases and terms with `OR`
 * and ordering by most recently updated issues first.
 *
 * @param {{ projectKey?: string, issueKey?: string, terms?: Array<string | object>, phrases?: Array<string | object> }} params
 * @returns {string} JQL query string, or `''` if `projectKey` or search terms are empty.
 */
export function buildJqlQuery({ projectKey = '', issueKey = '', terms = [], phrases = [] } = {}) {
  if (!projectKey) {
    return '';
  }

  const clauses = buildUniqueTextClauses(terms, phrases);
  if (clauses.length === 0) {
    return '';
  }

  const safeProject = escapeJqlLiteral(projectKey);
  const issueExclusion = issueKey ? ` AND key != "${escapeJqlLiteral(issueKey)}"` : '';
  return `project = "${safeProject}"${issueExclusion} AND (${clauses.join(' OR ')}) ORDER BY updated DESC`;
}

/**
 * Builds Confluence CQL queries using the ranked terms/phrases:
 * - `decisionCql`: searches decision-labeled pages first (`label = "decision" AND (...)`)
 * - `fallbackCql`: searches all accessible pages without the label filter
 *
 * @param {{ terms?: Array<string | object>, phrases?: Array<string | object> }} params
 * @returns {{ decisionCql: string, fallbackCql: string }}
 */
export function buildCqlQueries({ terms = [], phrases = [] } = {}) {
  const clauses = buildUniqueTextClauses(terms, phrases);
  if (clauses.length === 0) {
    return {
      decisionCql: '',
      fallbackCql: '',
    };
  }

  const joined = clauses.join(' OR ');
  return {
    decisionCql: `label = "decision" AND (${joined})`,
    fallbackCql: joined,
  };
}
