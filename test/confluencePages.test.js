import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConfluenceCqlQueries,
  escapeCqlLiteral,
  findRelatedPages,
  mapConfluenceResult,
  stripHtmlAndHighlights,
} from '../src/confluencePages.js';

/**
 * Simple fake `@forge/api` `route` tag helper for unit tests.
 * Captures the interpolated CQL parameter so tests can assert proper encoding
 * usage instead of raw string concatenation.
 */
function fakeRoute(strings, ...values) {
  let raw = '';
  for (let i = 0; i < strings.length; i += 1) {
    raw += strings[i];
    if (i < values.length) {
      raw += encodeURIComponent(String(values[i]));
    }
  }
  return { value: raw, values };
}

/**
 * Creates a minimal Response-like stub for `requestConfluence`.
 */
function makeResponse({ ok = true, status = 200, body = {} } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

test('escapeCqlLiteral escapes backslashes before double quotes', () => {
  assert.equal(escapeCqlLiteral('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(escapeCqlLiteral('\\"'), '\\\\\\"');
});

test('buildConfluenceCqlQueries uses top 5 terms plus quoted phrases joined with OR', () => {
  const { decisionCql, generalCql } = buildConfluenceCqlQueries({
    terms: [
      { term: 'jwt' },
      { term: 'oauth' },
      { term: 'a"b\\c' },
      { term: 'token' },
      { term: 'session' },
      { term: 'ignored-sixth-term' },
    ],
    phrases: ['refresh token'],
  });

  assert.equal(
    decisionCql,
    'type = page AND label = "decision" AND (text ~ "\\"refresh token\\"" OR text ~ "jwt" OR text ~ "oauth" OR text ~ "a\\"b\\\\c" OR text ~ "token" OR text ~ "session")'
  );
  assert.equal(
    generalCql,
    'type = page AND (text ~ "\\"refresh token\\"" OR text ~ "jwt" OR text ~ "oauth" OR text ~ "a\\"b\\\\c" OR text ~ "token" OR text ~ "session")'
  );
  assert.equal(decisionCql.includes('ignored-sixth-term'), false);
});

test('stripHtmlAndHighlights removes markers, tags, entities, collapses whitespace, and truncates to 300 chars', () => {
  const raw =
    '<p>Using @@@hl@@@JWT@@@endhl@@@ &amp; &lt;OAuth&gt; &quot;v2&quot; &#39;tokens&#39;&nbsp;&nbsp;for <b>auth</b>.</p><div>Next line.</div>';
  assert.equal(
    stripHtmlAndHighlights(raw),
    'Using JWT & <OAuth> "v2" \'tokens\' for auth. Next line.'
  );

  const longText = `@@@hl@@@${'x'.repeat(350)}@@@endhl@@@`;
  assert.equal(stripHtmlAndHighlights(longText).length, 300);
});

test('mapConfluenceResult maps a realistic /wiki/rest/api/search response item', () => {
  const sampleItem = {
    content: {
      id: '12345',
      title: 'Decision: Use JWT for API authentication',
      space: { key: 'PAY' },
      version: { when: '2026-02-10T12:34:56.000Z' },
      _links: {
        webui: '/spaces/PAY/pages/12345/Decision+JWT',
      },
    },
    resultGlobalContainer: {
      displayUrl: '/spaces/PAY',
    },
    excerpt:
      'We decided to issue @@@hl@@@JWT@@@endhl@@@ tokens &amp; rotate keys for <strong>OAuth</strong> migration.',
    lastModified: '2026-02-01T00:00:00.000Z',
  };

  const mapped = mapConfluenceResult(sampleItem, {
    isDecision: true,
    terms: [{ term: 'jwt' }, { term: 'oauth' }, { term: 'billing' }],
    baseUrl: 'https://one-atlas-opws.atlassian.net/wiki',
  });

  assert.deepEqual(mapped, {
    citationId: 'page:12345',
    id: '12345',
    title: 'Decision: Use JWT for API authentication',
    spaceKey: 'PAY',
    url: 'https://one-atlas-opws.atlassian.net/wiki/spaces/PAY/pages/12345/Decision+JWT',
    excerpt: 'We decided to issue JWT tokens & rotate keys for OAuth migration.',
    isDecision: true,
    matchedTerms: ['jwt', 'oauth'],
    lastModified: '2026-02-10T12:34:56.000Z',
  });

  // Items without non-empty id and title are skipped (return null).
  assert.equal(mapConfluenceResult({ content: { id: '', title: 'No ID' } }), null);
  assert.equal(mapConfluenceResult({ content: { id: '99', title: '   ' } }), null);
});

test('findRelatedPages keeps decision pages first, deduplicates by id, and caps at 10 pages', async () => {
  const calls = [];
  const makeItem = (id, title) => ({
    content: {
      id: String(id),
      title,
      space: { key: 'PAY' },
      _links: { webui: `/spaces/PAY/pages/${id}` },
    },
    excerpt: `Page ${id} covers @@@hl@@@jwt@@@endhl@@@`,
  });

  const requestConfluence = async (routeObj) => {
    calls.push(routeObj.values[0]);
    if (calls.length === 1) {
      // decisionCql returns 2 decision pages
      return makeResponse({
        body: {
          _links: { base: 'https://example.atlassian.net/wiki' },
          results: [
            makeItem(101, 'Decision 101'),
            makeItem(102, 'Decision 102'),
          ],
        },
      });
    }
    // generalCql includes duplicate id 101 plus 11 more pages (total unique = 13)
    const generalResults = [makeItem(101, 'Decision 101 duplicate')];
    for (let id = 201; id <= 211; id += 1) {
      generalResults.push(makeItem(id, `General ${id}`));
    }
    return makeResponse({
      body: {
        _links: { base: 'https://example.atlassian.net/wiki' },
        results: generalResults,
      },
    });
  };

  const result = await findRelatedPages(
    { terms: [{ term: 'jwt' }], phrases: [], issueKey: 'PAY-12', projectKey: 'PAY' },
    { requestConfluence, routeFn: fakeRoute }
  );

  assert.equal(calls.length, 2);
  assert.match(calls[0], /^type = page AND label = "decision" AND /);
  assert.match(calls[1], /^type = page AND \(/);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.pages.length, 10);
  assert.equal(result.pages[0].id, '101');
  assert.equal(result.pages[0].isDecision, true);
  assert.equal(result.pages[1].id, '102');
  assert.equal(result.pages[1].isDecision, true);
  assert.equal(result.pages[2].id, '201');
  assert.equal(result.pages[2].isDecision, false);
  // Ensure IDs are unique across the capped list.
  assert.equal(new Set(result.pages.map((p) => p.id)).size, 10);
});

test('findRelatedPages returns confluence_unavailable without throwing on HTTP error or exception', async () => {
  const httpFailResult = await findRelatedPages(
    { terms: ['jwt'], phrases: [] },
    {
      requestConfluence: async () => makeResponse({ ok: false, status: 403 }),
      routeFn: fakeRoute,
    }
  );
  assert.deepEqual(httpFailResult, { pages: [], warnings: ['confluence_unavailable'] });

  const thrownErrorResult = await findRelatedPages(
    { terms: ['jwt'], phrases: [] },
    {
      requestConfluence: async () => {
        const err = new Error('network boom with sensitive text');
        err.code = 'ETIMEDOUT';
        throw err;
      },
      routeFn: fakeRoute,
    }
  );
  assert.deepEqual(thrownErrorResult, { pages: [], warnings: ['confluence_unavailable'] });
});

test('findRelatedPages returns empty pages and warnings without calling Confluence when terms/phrases are empty', async () => {
  let called = false;
  const result = await findRelatedPages(
    { terms: [], phrases: [], issueKey: 'PAY-12', projectKey: 'PAY' },
    {
      requestConfluence: async () => {
        called = true;
        return makeResponse();
      },
      routeFn: fakeRoute,
    }
  );

  assert.equal(called, false);
  assert.deepEqual(result, { pages: [], warnings: [] });
});
