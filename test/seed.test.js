import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIXTURES,
  SEED_LABEL,
  buildExpectedAnswers,
  normalizeSiteUrl,
  parseMode,
  readConfigFromEnv,
  runSeed,
} from '../scripts/seed.js';

const FAKE_ENV = {
  ATLASSIAN_SITE: 'one-atlas-opws.atlassian.net/',
  ATLASSIAN_EMAIL: 'dev@example.com',
  ATLASSIAN_API_TOKEN: 'super-secret-token-never-print',
  JIRA_PROJECT_KEY: 'PAY',
  CONFLUENCE_SPACE_KEY: 'PAY',
};

/**
 * Helper to turn a JSON body into a minimal Fetch Response-like object.
 */
function jsonResponse(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
  };
}

/**
 * In-memory mock of the Jira & Confluence REST API endpoints used by scripts/seed.js.
 */
function createMockAtlassianServer({
  projectExists = true,
  spaceExists = true,
  existingIssues = [],
  existingPages = [],
  pay12Exists = false,
} = {}) {
  const calls = [];
  const issues = new Map(existingIssues.map((i) => [i.key, structuredClone(i)]));
  const pages = new Map(existingPages.map((p) => [String(p.id), structuredClone(p)]));
  const links = [];
  let nextIssueNum = 100;
  let nextPageNum = 500;

  async function fetchFn(url, init = {}) {
    const parsed = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, pathname: parsed.pathname, search: parsed.search, body });

    // Jira project lookup
    if (method === 'GET' && parsed.pathname.startsWith('/rest/api/3/project/')) {
      if (!projectExists) {
        return jsonResponse(404, { errorMessages: ['No project'] });
      }
      const key = decodeURIComponent(parsed.pathname.split('/').pop());
      return jsonResponse(200, {
        key,
        name: 'Payments Platform',
        issueTypes: [
          { name: 'Story', subtask: false },
          { name: 'Task', subtask: false },
          { name: 'Sub-task', subtask: true },
        ],
      });
    }

    // Jira single issue lookup (PAY-12 check)
    if (method === 'GET' && parsed.pathname.startsWith('/rest/api/3/issue/')) {
      const key = decodeURIComponent(parsed.pathname.split('/').pop());
      if (issues.has(key)) {
        return jsonResponse(200, issues.get(key));
      }
      if (pay12Exists && key === 'PAY-12') {
        return jsonResponse(200, {
          key: 'PAY-12',
          fields: { summary: 'Authenticate with JWT', labels: ['requirement'] },
        });
      }
      return jsonResponse(404, { errorMessages: ['Issue not found'] });
    }

    // Jira JQL search
    if (method === 'GET' && parsed.pathname === '/rest/api/3/search/jql') {
      const jql = parsed.searchParams.get('jql') || '';
      const requireSeed = jql.includes(`labels = "${SEED_LABEL}"`);
      const matched = [...issues.values()].filter((issue) => {
        if (!requireSeed) {
          return true;
        }
        return (issue.fields?.labels || []).includes(SEED_LABEL);
      });
      return jsonResponse(200, { issues: matched, total: matched.length });
    }

    // Jira link types
    if (method === 'GET' && parsed.pathname === '/rest/api/3/issueLinkType') {
      return jsonResponse(200, { issueLinkTypes: [{ name: 'Relates' }, { name: 'Blocks' }] });
    }

    // Create Jira issue
    if (method === 'POST' && parsed.pathname === '/rest/api/3/issue') {
      const key = `${body.fields.project.key}-${nextIssueNum++}`;
      const record = {
        key,
        fields: {
          summary: body.fields.summary,
          labels: [...(body.fields.labels || [])],
          issuelinks: [],
        },
      };
      issues.set(key, record);
      return jsonResponse(201, { id: String(nextIssueNum), key });
    }

    // Create Jira issue link
    if (method === 'POST' && parsed.pathname === '/rest/api/3/issueLink') {
      links.push(body);
      const outIssue = issues.get(body.outwardIssue.key);
      if (outIssue) {
        outIssue.fields.issuelinks.push({
          inwardIssue: { key: body.inwardIssue.key },
          type: body.type,
        });
      }
      return jsonResponse(201, undefined);
    }

    // Delete Jira issue
    if (method === 'DELETE' && parsed.pathname.startsWith('/rest/api/3/issue/')) {
      const key = decodeURIComponent(parsed.pathname.split('/').pop());
      issues.delete(key);
      return jsonResponse(204, undefined);
    }

    // Confluence space lookup (v2)
    if (method === 'GET' && parsed.pathname === '/wiki/api/v2/spaces') {
      if (!spaceExists) {
        return jsonResponse(200, { results: [] });
      }
      const key = parsed.searchParams.get('keys') || 'PAY';
      return jsonResponse(200, { results: [{ id: '999', key, name: 'Payments Space' }] });
    }

    // Confluence CQL search
    if (method === 'GET' && parsed.pathname === '/wiki/rest/api/search') {
      const cql = parsed.searchParams.get('cql') || '';
      const filterSeed = cql.includes(`label = "${SEED_LABEL}"`);
      const filterDecision = cql.includes('label = "decision"');
      const matched = [...pages.values()].filter((p) => {
        if (filterSeed && !p.labels.includes(SEED_LABEL)) return false;
        if (filterDecision && !p.labels.includes('decision')) return false;
        return true;
      });
      return jsonResponse(200, {
        results: matched.map((p) => ({
          content: { id: p.id, title: p.title, space: { key: p.spaceKey } },
        })),
      });
    }

    // Confluence labels GET
    if (method === 'GET' && /^\/wiki\/rest\/api\/content\/[^/]+\/label$/.test(parsed.pathname)) {
      const id = decodeURIComponent(parsed.pathname.split('/')[5]);
      const page = pages.get(id);
      if (!page) {
        return jsonResponse(404, { message: 'Not found' });
      }
      return jsonResponse(200, {
        results: page.labels.map((name) => ({ prefix: 'global', name })),
      });
    }

    // Confluence labels POST
    if (method === 'POST' && /^\/wiki\/rest\/api\/content\/[^/]+\/label$/.test(parsed.pathname)) {
      const id = decodeURIComponent(parsed.pathname.split('/')[5]);
      const page = pages.get(id);
      if (!page) {
        return jsonResponse(404, { message: 'Not found' });
      }
      for (const item of body) {
        if (!page.labels.includes(item.name)) {
          page.labels.push(item.name);
        }
      }
      return jsonResponse(200, {
        results: page.labels.map((name) => ({ prefix: 'global', name })),
      });
    }

    // Confluence page create (v2)
    if (method === 'POST' && parsed.pathname === '/wiki/api/v2/pages') {
      const id = String(nextPageNum++);
      pages.set(id, { id, title: body.title, spaceKey: 'PAY', labels: [] });
      return jsonResponse(200, { id, title: body.title, spaceId: body.spaceId });
    }

    // Confluence page delete (v2)
    if (method === 'DELETE' && parsed.pathname.startsWith('/wiki/api/v2/pages/')) {
      const id = decodeURIComponent(parsed.pathname.split('/').pop());
      pages.delete(id);
      return jsonResponse(204, undefined);
    }

    throw new Error(`Unhandled mock request: ${method} ${parsed.pathname}${parsed.search}`);
  }

  return { fetchFn, calls, issues, pages, links };
}

describe('scripts/seed.js config, mode, and fixtures', () => {
  it('validates missing environment variables without leaking token values', () => {
    assert.throws(
      () =>
        readConfigFromEnv({
          ATLASSIAN_SITE: 'https://example.atlassian.net',
          ATLASSIAN_API_TOKEN: 'ultra-secret-do-not-leak',
        }),
      (err) => {
        assert.match(err.message, /ATLASSIAN_EMAIL/);
        assert.match(err.message, /JIRA_PROJECT_KEY/);
        assert.match(err.message, /CONFLUENCE_SPACE_KEY/);
        assert.ok(!err.message.includes('ultra-secret-do-not-leak'));
        return true;
      },
    );
  });

  it('normalizes ATLASSIAN_SITE and parses CLI modes cleanly', () => {
    assert.equal(normalizeSiteUrl('one-atlas-opws.atlassian.net///'), 'https://one-atlas-opws.atlassian.net');
    assert.equal(parseMode([]), 'check');
    assert.equal(parseMode(['--check']), 'check');
    assert.equal(parseMode(['--apply']), 'apply');
    assert.equal(parseMode(['--reset']), 'reset');
    assert.throws(() => parseMode(['--apply', '--reset']), /only one mode/i);
    assert.throws(() => parseMode(['--bogus']), /Unknown flag/i);
  });

  it('matches the exact DESIGN.md fixture counts and marker labels', () => {
    assert.equal(FIXTURES.issues.length, 15);
    assert.equal(FIXTURES.issues.filter((i) => i.role === 'requirement').length, 1);
    assert.equal(FIXTURES.issues.filter((i) => i.role === 'affected').length, 3);
    assert.equal(FIXTURES.issues.filter((i) => i.role === 'distractor').length, 2);
    assert.equal(FIXTURES.issues.filter((i) => i.role === 'unrelated').length, 9);

    assert.equal(FIXTURES.pages.length, 5);
    assert.equal(FIXTURES.pages.filter((p) => p.role === 'decision').length, 1);
    assert.equal(FIXTURES.pages.filter((p) => p.role === 'apiSpec').length, 1);
    assert.equal(FIXTURES.pages.filter((p) => p.role === 'outdated').length, 1);
    assert.equal(FIXTURES.pages.filter((p) => p.role === 'unrelated').length, 2);

    for (const issue of FIXTURES.issues) {
      assert.ok(issue.labels.includes(SEED_LABEL));
      assert.ok(issue.labels.includes(`ctx-seed-${issue.id}`));
    }
    assert.ok(FIXTURES.issues.find((i) => i.id === 'req-1').labels.includes('requirement'));
    assert.equal(FIXTURES.issues.filter((i) => i.linkToRequirement).length, 3);
    assert.ok(FIXTURES.issues.filter((i) => i.role === 'distractor').every((i) => !i.linkToRequirement));

    for (const page of FIXTURES.pages) {
      assert.ok(page.labels.includes(SEED_LABEL));
      assert.ok(page.labels.includes(`ctx-seed-${page.id}`));
    }
    assert.ok(FIXTURES.pages.find((p) => p.id === 'page-decision-1').labels.includes('decision'));
  });
});

describe('scripts/seed.js modes', () => {
  it('--check makes strictly GET requests and never logs the API token', async () => {
    const server = createMockAtlassianServer({
      pay12Exists: true,
      existingPages: [
        { id: '123', title: 'Existing Decision', spaceKey: 'PAY', labels: ['decision'] },
      ],
    });
    const logs = [];
    const result = await runSeed({
      argv: ['--check'],
      env: FAKE_ENV,
      fetchFn: server.fetchFn,
      log: (m) => logs.push(m),
    });

    assert.equal(result.mode, 'check');
    assert.equal(result.projectExists, true);
    assert.equal(result.spaceExists, true);
    assert.equal(result.pay12Exists, true);
    assert.equal(result.decisionPages.length, 1);
    assert.ok(server.calls.every((c) => c.method === 'GET'));
    assert.ok(!logs.join('\n').includes(FAKE_ENV.ATLASSIAN_API_TOKEN));
  });

  it('--apply aborts with zero writes when confirmation is not "yes"', async () => {
    const server = createMockAtlassianServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-seed-abort-'));
    try {
      const result = await runSeed({
        argv: ['--apply'],
        env: FAKE_ENV,
        fetchFn: server.fetchFn,
        confirm: async () => false,
        outputDir: tmpDir,
        log: () => {},
      });

      assert.equal(result.aborted, true);
      assert.ok(server.calls.every((c) => c.method === 'GET'));
      assert.equal(fs.existsSync(path.join(tmpDir, 'seed-map.json')), false);
      assert.equal(fs.existsSync(path.join(tmpDir, 'seed-expected.json')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('--apply creates all items, links only the 3 affected issues, writes output JSON, and is idempotent on re-run', async () => {
    const server = createMockAtlassianServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-seed-apply-'));
    const fixedDate = new Date('2026-12-20T00:00:00.000Z');
    try {
      const first = await runSeed({
        argv: ['--apply'],
        env: FAKE_ENV,
        fetchFn: server.fetchFn,
        confirm: async () => true,
        outputDir: tmpDir,
        nowFn: () => fixedDate,
        log: () => {},
      });

      assert.equal(first.aborted, false);
      assert.equal(first.createdIssuesCount, 15);
      assert.equal(first.skippedIssuesCount, 0);
      assert.equal(first.createdPagesCount, 5);
      assert.equal(first.skippedPagesCount, 0);
      assert.equal(first.createdLinksCount, 3);
      assert.equal(server.links.length, 3);

      const reqKey = first.seedMap.issues['req-1'];
      const distractorKeys = new Set(first.expected.distractorKeys);
      for (const link of server.links) {
        assert.equal(link.outwardIssue.key, reqKey);
        assert.ok(!distractorKeys.has(link.inwardIssue.key));
      }

      const savedMap = JSON.parse(fs.readFileSync(path.join(tmpDir, 'seed-map.json'), 'utf8'));
      const savedExpected = JSON.parse(fs.readFileSync(path.join(tmpDir, 'seed-expected.json'), 'utf8'));
      assert.equal(savedMap.generatedAt, '2026-12-20T00:00:00.000Z');
      assert.deepEqual(savedExpected, buildExpectedAnswers(savedMap.issues, savedMap.pages));

      // Re-run --apply: should skip all 15 issues, all 5 pages, and all 3 links.
      const second = await runSeed({
        argv: ['--apply'],
        env: FAKE_ENV,
        fetchFn: server.fetchFn,
        confirm: async () => true,
        outputDir: tmpDir,
        log: () => {},
      });

      assert.equal(second.createdIssuesCount, 0);
      assert.equal(second.skippedIssuesCount, 15);
      assert.equal(second.createdPagesCount, 0);
      assert.equal(second.skippedPagesCount, 5);
      assert.equal(second.createdLinksCount, 0);
      assert.equal(server.links.length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('--apply fails clearly when project or space does not exist', async () => {
    const noProject = createMockAtlassianServer({ projectExists: false });
    await assert.rejects(
      () =>
        runSeed({
          argv: ['--apply'],
          env: FAKE_ENV,
          fetchFn: noProject.fetchFn,
          confirm: async () => true,
          log: () => {},
        }),
      /does not exist/i,
    );

    const noSpace = createMockAtlassianServer({ spaceExists: false });
    await assert.rejects(
      () =>
        runSeed({
          argv: ['--apply'],
          env: FAKE_ENV,
          fetchFn: noSpace.fetchFn,
          confirm: async () => true,
          log: () => {},
        }),
      /does not exist/i,
    );
  });

  it('--reset deletes ONLY ctx-seed items and aborts cleanly if user declines', async () => {
    const server = createMockAtlassianServer({
      existingIssues: [
        { key: 'PAY-1', fields: { summary: 'Keep me', labels: ['requirement'] } },
        { key: 'PAY-2', fields: { summary: 'Seeded item', labels: ['ctx-seed', 'ctx-seed-req-1'] } },
      ],
      existingPages: [
        { id: '10', title: 'Keep Page', spaceKey: 'PAY', labels: ['decision'] },
        { id: '20', title: 'Seeded Page', spaceKey: 'PAY', labels: ['ctx-seed', 'ctx-seed-page-decision-1'] },
      ],
    });

    const aborted = await runSeed({
      argv: ['--reset'],
      env: FAKE_ENV,
      fetchFn: server.fetchFn,
      confirm: async () => false,
      log: () => {},
    });
    assert.equal(aborted.aborted, true);
    assert.equal(server.issues.size, 2);
    assert.equal(server.pages.size, 2);

    const confirmed = await runSeed({
      argv: ['--reset'],
      env: FAKE_ENV,
      fetchFn: server.fetchFn,
      confirm: async () => true,
      log: () => {},
    });
    assert.equal(confirmed.deletedIssuesCount, 1);
    assert.equal(confirmed.deletedPagesCount, 1);
    assert.equal(server.issues.has('PAY-1'), true);
    assert.equal(server.issues.has('PAY-2'), false);
    assert.equal(server.pages.has('10'), true);
    assert.equal(server.pages.has('20'), false);

    // Ensure no DELETE targeted project or space routes.
    const deleteCalls = server.calls.filter((c) => c.method === 'DELETE');
    assert.equal(deleteCalls.length, 2);
    assert.ok(deleteCalls.every((c) => c.pathname === '/rest/api/3/issue/PAY-2' || c.pathname === '/wiki/api/v2/pages/20'));
  });
});
