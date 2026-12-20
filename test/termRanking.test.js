import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOST_CHANGED,
  BOOST_PHRASE,
  BOOST_SHAPE,
  BOOST_SUMMARY,
  CACHE_TTL_MS,
  CANDIDATE_CAP,
  DEFAULT_DF_TIMEOUT_MS,
  FALLBACK_MIN_COUNT,
  FUNCTION_WORDS,
  MAX_PARALLEL_DF,
  MAX_RESULTS,
  MIN_SCORE,
  buildCqlQueries,
  buildJqlQuery,
  countDocumentFrequencies,
  extractCandidates,
  normalizeText,
  rankSearchTerms,
  scoreCandidates,
  tokenize,
} from '../src/services/termRanking.js';

/**
 * Simple route tag stub for unit tests so we can inspect path strings
 * without requiring the Forge runtime.
 */
function testRoute(strings, ...values) {
  return strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), '');
}

/**
 * Creates a mock `requestJira` function backed by a map of JQL -> count (or handler).
 */
function createMockRequestJira(countLookup, { onCall } = {}) {
  return async (path, options) => {
    const body = options?.body ? JSON.parse(options.body) : {};
    if (onCall) {
      onCall({ path, options, body });
    }
    if (path !== '/rest/api/3/search/approximate-count') {
      throw new Error(`Unexpected path: ${path}`);
    }

    const jql = body.jql || '';
    const count = typeof countLookup === 'function'
      ? await countLookup(jql)
      : countLookup[jql];

    if (count && typeof count === 'object' && count.response) {
      return count.response;
    }
    if (typeof count !== 'number') {
      return {
        ok: false,
        status: 500,
        json: async () => ({}),
      };
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({ count }),
    };
  };
}

/**
 * Creates an in-memory KVS storage mock that also records all keys written/read.
 */
function createMockStorage(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  const accessedKeys = [];
  return {
    store,
    accessedKeys,
    async get(key) {
      accessedKeys.push({ op: 'get', key });
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value) {
      accessedKeys.push({ op: 'set', key });
      store.set(key, value);
    },
  };
}

describe('termRanking constants', () => {
  it('exposes the exact spec tuning constants and tiny function word list', () => {
    assert.equal(BOOST_CHANGED, 2.0);
    assert.equal(BOOST_PHRASE, 2.0);
    assert.equal(BOOST_SHAPE, 1.5);
    assert.equal(BOOST_SUMMARY, 1.2);
    assert.equal(CANDIDATE_CAP, 10);
    assert.equal(MAX_RESULTS, 5);
    assert.equal(MIN_SCORE, 0.5);
    assert.equal(FALLBACK_MIN_COUNT, 2);
    assert.equal(CACHE_TTL_MS, 6 * 60 * 60 * 1000);
    assert.equal(MAX_PARALLEL_DF, 5);
    assert.equal(DEFAULT_DF_TIMEOUT_MS, 3000);

    assert.deepEqual(
      Array.from(FUNCTION_WORDS).sort(),
      ['a', 'an', 'and', 'are', 'be', 'for', 'in', 'is', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with']
    );
    // Ensure domain words like "create" or "new" are NOT in FUNCTION_WORDS.
    assert.equal(FUNCTION_WORDS.has('create'), false);
    assert.equal(FUNCTION_WORDS.has('new'), false);
  });
});

describe('normalizeText & tokenize', () => {
  it('strips HTML/markdown/wiki markup, URLs, and Jira issue keys while keeping quotes', () => {
    const raw = [
      '## Update "session timeout" for PROJ-123 and PAY-12',
      '<p>See <a href="https://example.com/auth">OAuth guide</a></p>',
      '[Security Spec|https://wiki.internal/display/SEC/Auth]',
      'Check https://api.example.com/v2/token and www.docs.example.org/help.',
      '{code:js}const v2_api = true;{code} `JWT` **critical**',
    ].join(' ');

    const normalized = normalizeText(raw);
    assert.equal(normalized.includes('PROJ-123'), false);
    assert.equal(normalized.includes('PAY-12'), false);
    assert.equal(normalized.includes('https://'), false);
    assert.equal(normalized.includes('www.'), false);
    assert.equal(normalized.includes('<p>'), false);
    assert.equal(normalized.includes('{code'), false);
    assert.equal(normalized.includes('"session timeout"'), true);
    assert.equal(normalized.includes('OAuth guide'), true);
    assert.equal(normalized.includes('Security Spec'), true);
  });

  it('handles quotes, hyphens, 2.0, acronyms, short tokens, and shape detection before lowercasing', () => {
    const input = 'Migrate "OAuth 2.0" and "session timeout" for AI UI v2-api oauth2 2.0 123 go -foo- .bar. end.';
    const { phrases, tokens } = tokenize(input);

    assert.deepEqual(
      phrases.map((p) => p.term),
      ['oauth 2.0', 'session timeout']
    );

    const byTerm = new Map(tokens.map((t) => [t.term, t]));

    // Numeric-only ('2.0', '123') and non-acronym <3 chars ('go') are dropped.
    assert.equal(byTerm.has('2.0'), false);
    assert.equal(byTerm.has('123'), false);
    assert.equal(byTerm.has('go'), false);
    assert.equal(byTerm.has('for'), false);
    assert.equal(byTerm.has('and'), false);

    // Leading/trailing '-' and '.' are stripped.
    assert.equal(byTerm.has('foo'), true);
    assert.equal(byTerm.has('bar'), true);
    assert.equal(byTerm.has('end'), true);

    // 2-char acronyms (AI, UI) are kept and marked acronym + hasShape.
    assert.equal(byTerm.get('ai').shapes.acronym, true);
    assert.equal(byTerm.get('ai').hasShape, true);
    assert.equal(byTerm.get('ui').shapes.acronym, true);

    // MixedCase (OAuth) detected before lowercasing; normal capitalized word (Migrate) is NOT mixedCase.
    assert.equal(byTerm.get('oauth').shapes.mixedCase, true);
    assert.equal(byTerm.get('oauth').hasShape, true);
    assert.equal(byTerm.get('migrate').shapes.mixedCase, false);
    assert.equal(byTerm.get('migrate').hasShape, false);

    // Digit+letters and hyphen detection.
    assert.equal(byTerm.get('v2-api').shapes.hasHyphen, true);
    assert.equal(byTerm.get('v2-api').shapes.hasDigitWithLetters, true);
    assert.equal(byTerm.get('v2-api').hasShape, true);

    assert.equal(byTerm.get('oauth2').shapes.hasDigitWithLetters, true);
    assert.equal(byTerm.get('oauth2').shapes.hasHyphen, false);
    assert.equal(byTerm.get('oauth2').hasShape, true);
  });

  it('deduplicates repeated tokens and safely handles ADF/null inputs in extractCandidates', () => {
    const adfDesc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Replace legacy token handling across microservices.' }],
        },
      ],
    };

    const candidates = extractCandidates({
      summary: 'Update "session timeout" with OAuth oauth and many extra summary words alpha beta gamma delta epsilon zeta',
      description: adfDesc,
    });

    assert.equal(candidates.length, CANDIDATE_CAP);
    // Priority order: phrase first, then summary tokens, deduplicated.
    assert.equal(candidates[0].term, 'session timeout');
    assert.equal(candidates[0].isPhrase, true);
    assert.equal(candidates.filter((c) => c.term === 'oauth').length, 1);
    assert.equal(candidates.find((c) => c.term === 'oauth').hasShape, true);

    const emptyCandidates = extractCandidates({ summary: null, description: null });
    assert.deepEqual(emptyCandidates, []);
  });
});

describe('DESIGN-1 IDF ranking acceptance test', () => {
  it('ranks overwatch, video, prototype ahead of generic create and new (N=14)', async () => {
    const summary = 'Create prototype for new video for overwatch';
    const candidates = extractCandidates({ summary });

    assert.deepEqual(
      candidates.map((c) => c.term),
      ['create', 'prototype', 'new', 'video', 'overwatch']
    );

    const dfMap = new Map([
      ['create', 12],
      ['new', 13],
      ['overwatch', 1],
      ['video', 2],
      ['prototype', 3],
    ]);

    const { scored, usedFallback } = scoreCandidates(candidates, dfMap, 14);
    assert.equal(usedFallback, false);
    assert.deepEqual(
      scored.map((s) => ({ term: s.term, score: s.score, generic: s.generic })),
      [
        { term: 'overwatch', score: 2.42, generic: false },
        { term: 'video', score: 1.93, generic: false },
        { term: 'prototype', score: 1.59, generic: false },
        { term: 'create', score: 0.17, generic: true },
        { term: 'new', score: 0.08, generic: true },
      ]
    );
    assert.ok(Math.abs(scored[0].idf - 2.0149) < 0.001);

    // Full rankSearchTerms integration: top 3 selected, no generic terms, usedFallback=false.
    const requestJira = createMockRequestJira({
      'project = "DESIGN"': 14,
      'project = "DESIGN" AND text ~ "create"': 12,
      'project = "DESIGN" AND text ~ "new"': 13,
      'project = "DESIGN" AND text ~ "overwatch"': 1,
      'project = "DESIGN" AND text ~ "video"': 2,
      'project = "DESIGN" AND text ~ "prototype"': 3,
    });

    const ranked = await rankSearchTerms(
      { projectKey: 'DESIGN', issueKey: 'DESIGN-1', summary },
      { requestJira, routeFn: testRoute, storage: null }
    );

    assert.equal(ranked.N, 14);
    assert.equal(ranked.usedFallback, false);
    assert.deepEqual(
      ranked.terms.map((t) => t.term),
      ['overwatch', 'video', 'prototype']
    );
    assert.equal(ranked.terms.some((t) => t.generic), false);
  });
});

describe('PAY-12 requirement change acceptance test', () => {
  it('ranks removed jwt and added oauth first with changed (2.0) and shape (1.5) boosts', async () => {
    const oldText = 'Authenticate with JWT';
    const newText = 'Authenticate with OAuth 2.0';

    const requestJira = createMockRequestJira({
      'project = "PAY"': 15,
      'project = "PAY" AND text ~ "jwt"': 3,
      'project = "PAY" AND text ~ "oauth"': 2,
      'project = "PAY" AND text ~ "authenticate"': 5,
    });

    const ranked = await rankSearchTerms(
      {
        projectKey: 'PAY',
        issueKey: 'PAY-12',
        summary: newText,
        oldText,
        newText,
      },
      { requestJira, routeFn: testRoute, storage: null }
    );

    assert.equal(ranked.usedFallback, false);
    assert.equal(ranked.terms[0].term, 'oauth');
    assert.equal(ranked.terms[1].term, 'jwt');
    assert.equal(ranked.terms[0].source, 'added');
    assert.equal(ranked.terms[1].source, 'removed');

    assert.equal(ranked.terms[0].boosts.changed, BOOST_CHANGED);
    assert.equal(ranked.terms[0].boosts.shape, BOOST_SHAPE);
    assert.equal(ranked.terms[1].boosts.changed, BOOST_CHANGED);
    assert.equal(ranked.terms[1].boosts.shape, BOOST_SHAPE);

    // Ensure 2.0 was dropped as numeric-only.
    assert.equal(ranked.terms.some((t) => t.term === '2.0'), false);
  });

  it('keeps removed term when df === 0 and assigns maximum IDF for that run', async () => {
    const oldText = 'Authenticate with JWT';
    const newText = 'Authenticate with OAuth 2.0';

    const requestJira = createMockRequestJira({
      'project = "PAY"': 15,
      'project = "PAY" AND text ~ "jwt"': 0,
      'project = "PAY" AND text ~ "oauth"': 2,
      'project = "PAY" AND text ~ "authenticate"': 5,
    });

    const ranked = await rankSearchTerms(
      {
        projectKey: 'PAY',
        issueKey: 'PAY-12',
        summary: newText,
        oldText,
        newText,
      },
      { requestJira, routeFn: testRoute, storage: null }
    );

    const jwt = ranked.terms.find((t) => t.term === 'jwt');
    assert.ok(jwt);
    assert.equal(jwt.df, 0);
    // Max IDF for N=15 is ln(16) ~= 2.7726
    assert.ok(Math.abs(jwt.idf - Math.log(16)) < 0.001);
    assert.equal(ranked.terms[0].term, 'jwt');
  });
});

describe('fallback behavior & resilience', () => {
  it('returns top 2 terms with usedFallback=true when summary contains only generic high-DF words', async () => {
    const requestJira = createMockRequestJira({
      'project = "GEN"': 14,
      'project = "GEN" AND text ~ "create"': 12,
      'project = "GEN" AND text ~ "new"': 13,
      'project = "GEN" AND text ~ "update"': 12,
      'project = "GEN" AND text ~ "issue"': 13,
    });

    const ranked = await rankSearchTerms(
      {
        projectKey: 'GEN',
        issueKey: 'GEN-1',
        summary: 'Create new update issue',
      },
      { requestJira, routeFn: testRoute, storage: null }
    );

    assert.equal(ranked.usedFallback, true);
    assert.equal(ranked.terms.length, FALLBACK_MIN_COUNT);
    assert.equal(ranked.terms.every((t) => t.score < MIN_SCORE), true);
  });

  it('retries once on 429 and falls back cleanly without throwing when count API fails or times out', async () => {
    let jwtAttempts = 0;
    const requestJira = async (path, options) => {
      const { jql } = JSON.parse(options.body);
      if (jql === 'project = "PAY"') {
        return { ok: true, status: 200, json: async () => ({ count: 14 }) };
      }
      if (jql === 'project = "PAY" AND text ~ "jwt"') {
        jwtAttempts += 1;
        if (jwtAttempts === 1) {
          return {
            ok: false,
            status: 429,
            headers: { get: () => '0.02' },
          };
        }
        return { ok: true, status: 200, json: async () => ({ count: 2 }) };
      }
      if (jql === 'project = "PAY" AND text ~ "oauth"') {
        // Return 500 error.
        return { ok: false, status: 500, json: async () => ({}) };
      }
      if (jql === 'project = "PAY" AND text ~ "slowterm"') {
        // Hang longer than timeoutMs to trigger timeout.
        return new Promise(() => {});
      }
      throw new Error(`Unexpected JQL: ${jql}`);
    };

    const ranked = await rankSearchTerms(
      {
        projectKey: 'PAY',
        issueKey: 'PAY-12',
        summary: 'JWT OAuth slowterm',
      },
      {
        requestJira,
        routeFn: testRoute,
        storage: null,
        timeoutMs: 40,
      }
    );

    assert.equal(jwtAttempts, 2);
    assert.equal(ranked.usedFallback, true);

    const byTerm = new Map(ranked.terms.map((t) => [t.term, t]));
    assert.equal(byTerm.get('jwt').df, 2);
    assert.equal(byTerm.get('oauth').df, null);
    assert.equal(byTerm.get('oauth').idf, null);
    assert.equal(byTerm.get('slowterm').df, null);
  });

  it('caps parallel approximate-count calls to maxParallel (5)', async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const requestJira = async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return { ok: true, status: 200, json: async () => ({ count: 3 }) };
    };

    const candidates = Array.from({ length: 10 }, (_, idx) => ({ term: `term${idx}` }));
    const { N, dfMap, usedFallback } = await countDocumentFrequencies(candidates, {
      projectKey: 'PAY',
      requestJira,
      routeFn: testRoute,
      storage: null,
      maxParallel: MAX_PARALLEL_DF,
    });

    assert.equal(usedFallback, false);
    assert.equal(N, 3);
    assert.equal(dfMap.size, 10);
    assert.ok(peakInFlight <= MAX_PARALLEL_DF, `peakInFlight ${peakInFlight} exceeded ${MAX_PARALLEL_DF}`);
    assert.ok(peakInFlight >= 2);
  });
});

describe('KVS caching & TTL', () => {
  it('uses fresh cache entries without calling Jira, re-counts expired entries, and sanitizes keys', async () => {
    let now = 1_000_000_000;
    let apiCalls = 0;

    const storage = createMockStorage();
    const requestJira = createMockRequestJira(
      {
        'project = "PAY DEV/1"': 20,
        'project = "PAY DEV/1" AND text ~ "\\"session timeout\\""': 2,
        'project = "PAY DEV/1" AND text ~ "session"': 4,
        'project = "PAY DEV/1" AND text ~ "timeout"': 5,
      },
      {
        onCall: () => {
          apiCalls += 1;
        },
      }
    );

    const candidates = extractCandidates({
      summary: '"session timeout"',
    });

    // Run 1: cold cache -> fetches N + 3 candidates ('session timeout', 'session', 'timeout').
    const first = await countDocumentFrequencies(candidates, {
      projectKey: 'PAY DEV/1',
      requestJira,
      routeFn: testRoute,
      storage,
      nowFn: () => now,
    });

    assert.equal(apiCalls, 4);
    assert.equal(first.N, 20);
    assert.equal(first.dfMap.get('session timeout'), 2);

    // Verify no whitespace or '/' or '\' in stored KVS keys.
    for (const key of storage.store.keys()) {
      assert.equal(/[\s/\\]/.test(key), false, `Unsafe cache key found: ${key}`);
    }
    assert.equal(storage.store.has('df:PAY_DEV_1:__N'), true);
    assert.equal(storage.store.has('df:PAY_DEV_1:session_timeout'), true);

    // Run 2: 1 hour later -> fresh cache hit -> 0 new API calls.
    now += 60 * 60 * 1000;
    const second = await countDocumentFrequencies(candidates, {
      projectKey: 'PAY DEV/1',
      requestJira,
      routeFn: testRoute,
      storage,
      nowFn: () => now,
    });

    assert.equal(apiCalls, 4);
    assert.equal(second.N, 20);
    assert.equal(second.dfMap.get('session timeout'), 2);

    // Run 3: past 6-hour TTL -> expires and re-counts all 4 entries.
    now += CACHE_TTL_MS;
    await countDocumentFrequencies(candidates, {
      projectKey: 'PAY DEV/1',
      requestJira,
      routeFn: testRoute,
      storage,
      nowFn: () => now,
    });

    assert.equal(apiCalls, 8);
  });

  it('gracefully ignores storage errors without failing ranking', async () => {
    const brokenStorage = {
      async get() {
        throw new Error('KVS down');
      },
      async set() {
        throw new Error('KVS read-only');
      },
    };

    const requestJira = createMockRequestJira({
      'project = "PAY"': 14,
      'project = "PAY" AND text ~ "overwatch"': 1,
      'project = "PAY" AND text ~ "video"': 2,
    });

    const ranked = await rankSearchTerms(
      { projectKey: 'PAY', issueKey: 'PAY-1', summary: 'overwatch video' },
      { requestJira, routeFn: testRoute, storage: brokenStorage }
    );

    assert.equal(ranked.usedFallback, false);
    assert.deepEqual(
      ranked.terms.map((t) => t.term),
      ['overwatch', 'video']
    );
  });
});

describe('determinism & query builders', () => {
  it('produces identical output for repeated identical inputs', async () => {
    const counts = {
      'project = "PAY"': 14,
      'project = "PAY" AND text ~ "\\"session timeout\\""': 2,
      'project = "PAY" AND text ~ "oauth"': 2,
      'project = "PAY" AND text ~ "jwt"': 3,
      'project = "PAY" AND text ~ "session"': 4,
      'project = "PAY" AND text ~ "timeout"': 4,
    };

    const input = {
      projectKey: 'PAY',
      issueKey: 'PAY-12',
      summary: 'Implement "session timeout" with OAuth',
      oldText: 'Authenticate with JWT',
      newText: 'Authenticate with OAuth',
    };

    const run1 = await rankSearchTerms(input, {
      requestJira: createMockRequestJira(counts),
      routeFn: testRoute,
      storage: null,
    });
    const run2 = await rankSearchTerms(input, {
      requestJira: createMockRequestJira(counts),
      routeFn: testRoute,
      storage: null,
    });

    assert.deepEqual(run1, run2);
  });

  it('builds OR-joined JQL with ORDER BY updated DESC and Confluence decision/fallback CQL', () => {
    const jql = buildJqlQuery({
      projectKey: 'PAY',
      issueKey: 'PAY-12',
      phrases: ['session timeout'],
      terms: [
        { term: 'session timeout' },
        { term: 'oauth' },
        { term: 'a"b\\c' },
      ],
    });

    assert.equal(
      jql,
      'project = "PAY" AND key != "PAY-12" AND (text ~ "\\"session timeout\\"" OR text ~ "oauth" OR text ~ "a\\"b\\\\c") ORDER BY updated DESC'
    );

    const cql = buildCqlQueries({
      phrases: ['session timeout'],
      terms: [{ term: 'session timeout' }, { term: 'oauth' }],
    });

    assert.deepEqual(cql, {
      decisionCql: 'label = "decision" AND (text ~ "\\"session timeout\\"" OR text ~ "oauth")',
      fallbackCql: 'text ~ "\\"session timeout\\"" OR text ~ "oauth"',
    });
  });
});
