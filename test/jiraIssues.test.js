import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_TIMEOUT_MS,
  addRequirementLabel,
  applyApprovedChanges,
  cancelAnalysisRun,
  extractAdfText,
  findRelatedIssues,
  generateBasicReport,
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
} from '../src/services/jiraIssues.js';
import {
  buildProposalKey,
  buildRunProposalKey,
  buildRunRefKey,
  createRunRecord,
  saveRunRecord,
} from '../src/services/runStore.js';

/**
 * Simple route tag stub for unit tests so we can inspect the generated path string
 * without needing Forge's runtime environment.
 */
function testRoute(strings, ...values) {
  return strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), '');
}

/**
 * Creates a minimal in-memory Forge KVS mock for testing cache & trace writes.
 */
function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : undefined;
    },
    async set(key, value) {
      store.set(key, value);
    },
  };
}

describe('extractAdfText', () => {
  it('extracts plain text from nested ADF paragraphs', () => {
    const adf = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Authenticate with ' },
            { type: 'text', text: 'OAuth 2.0' },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Replace legacy JWT tokens.' }],
        },
      ],
    };

    assert.equal(
      extractAdfText(adf),
      'Authenticate with  OAuth 2.0 Replace legacy JWT tokens.'
    );
  });

  it('returns empty string for null or undefined', () => {
    assert.equal(extractAdfText(null), '');
    assert.equal(extractAdfText(undefined), '');
  });
});

describe('findRelatedIssues', () => {
  it('ranks terms with IDF, runs OR-joined JQL ordered by updated DESC (limit 20), merges links, and stores runTrace', async () => {
    const requests = [];
    const storage = createMemoryStorage();

    const dfCountsByTerm = {
      oauth: 2,
      jwt: 1,
      authenticate: 8,
      migrate: 4,
      gateway: 3,
    };

    const mockRequestJira = async (path, options) => {
      requests.push({ path, options });

      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Authenticate with OAuth',
              description: {
                type: 'doc',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Migrate JWT gateway' }],
                  },
                ],
              },
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  outwardIssue: {
                    key: 'PAY-15',
                    fields: {
                      summary: 'Update OAuth token validator',
                      status: { name: 'To Do' },
                      issuetype: { name: 'Task' },
                    },
                  },
                },
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  inwardIssue: {
                    key: 'PAY-18',
                    fields: {
                      summary: 'Session timeout policy',
                      status: { name: 'Done' },
                      issuetype: { name: 'Task' },
                    },
                  },
                },
              ],
            },
          }),
        };
      }

      if (path === '/rest/api/3/search/approximate-count') {
        const { jql } = JSON.parse(options.body);
        if (jql === 'project = "PAY"') {
          return { ok: true, json: async () => ({ count: 14 }) };
        }
        const match = jql.match(/text ~ "([^"]+)"/);
        const term = match ? match[1] : '';
        return {
          ok: true,
          json: async () => ({ count: dfCountsByTerm[term] ?? 5 }),
        };
      }

      if (path === '/rest/api/3/search/jql') {
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                key: 'PAY-15',
                fields: {
                  summary: 'Update OAuth token validator',
                  description: null,
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
              {
                key: 'PAY-22',
                fields: {
                  summary: 'API gateway JWT middleware',
                  description: null,
                  status: { name: 'In Review' },
                  issuetype: { name: 'Bug' },
                },
              },
              {
                key: 'PAY-25',
                fields: {
                  summary: 'Legacy session cleanup',
                  description: {
                    type: 'doc',
                    content: [
                      {
                        type: 'paragraph',
                        content: [{ type: 'text', text: 'Ensure JWT tokens expire cleanly.' }],
                      },
                    ],
                  },
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          }),
        };
      }

      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await findRelatedIssues('PAY-12', mockRequestJira, testRoute, {
      storage,
      requestConfluence: null,
      nowFn: () => 1700000000000,
    });

    assert.equal(result.issue.key, 'PAY-12');
    assert.equal(result.issue.hasRequirementLabel, true);
    assert.equal(result.issue.issuelinks, undefined);

    // Verify termRanking structure and panel-compatible searchTerms alias.
    assert.equal(result.termRanking.N, 14);
    assert.equal(result.termRanking.usedFallback, false);
    assert.deepEqual(result.searchTerms, result.termRanking.terms);
    assert.ok(result.termRanking.terms.length > 0 && result.termRanking.terms.length <= 5);
    assert.equal(result.termRanking.terms[0].term, 'jwt');
    assert.equal(result.termRanking.terms[0].df, 1);
    assert.equal(typeof result.termRanking.terms[0].idf, 'number');
    assert.equal(result.termRanking.terms[0].generic, false);
    const oauthEntry = result.termRanking.terms.find((t) => t.term === 'oauth');
    assert.ok(oauthEntry);
    assert.equal(oauthEntry.df, 2);

    // Verify PAY-15 is merged as 'both' (outward), PAY-18 as 'link' (inward),
    // and PAY-22 / PAY-25 as 'jql' with projectKey, isOtherProject, relevance, matchedTerms, and whyMatched.
    assert.deepEqual(
      result.relatedIssues.map((item) => ({
        key: item.key,
        projectKey: item.projectKey,
        isOtherProject: item.isOtherProject,
        relevance: item.relevance,
        source: item.source,
        relation: item.relation,
        direction: item.direction,
        matchedTerms: item.matchedTerms,
        whyMatched: item.whyMatched,
      })),
      [
        {
          key: 'PAY-15',
          projectKey: 'PAY',
          isOtherProject: false,
          relevance: 'High',
          source: 'both',
          relation: 'PAY-12 blocks',
          direction: 'outward',
          matchedTerms: ['oauth'],
          whyMatched: 'Linked (PAY-12 blocks) + Matched "oauth" in summary: "Update OAuth token validator"',
        },
        {
          key: 'PAY-18',
          projectKey: 'PAY',
          isOtherProject: false,
          relevance: 'High',
          source: 'link',
          relation: 'PAY-12 is blocked by',
          direction: 'inward',
          matchedTerms: [],
          whyMatched: 'Linked: PAY-12 is blocked by',
        },
        {
          key: 'PAY-22',
          projectKey: 'PAY',
          isOtherProject: false,
          relevance: 'High',
          source: 'jql',
          relation: 'Keyword match',
          direction: null,
          matchedTerms: ['jwt', 'gateway'],
          whyMatched: 'Matched "jwt", "gateway" in summary: "API gateway JWT middleware"',
        },
        {
          key: 'PAY-25',
          projectKey: 'PAY',
          isOtherProject: false,
          relevance: 'Medium',
          source: 'jql',
          relation: 'Keyword match',
          direction: null,
          matchedTerms: ['jwt'],
          whyMatched: 'Matched "jwt" in description: "Ensure JWT tokens expire cleanly."',
        },
      ]
    );

    // Verify Confluence fields, warnings, retrievalDurationMs, and changeRecord are included on the response.
    assert.deepEqual(result.relatedPages, []);
    assert.equal(result.searchedPagesCount, 0);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.retrievalDurationMs, 0);
    assert.equal(result.changeRecord, null);

    // Verify JQL search uses OR clauses, ORDER BY updated DESC, maxResults: 20, and requests project + description.
    const jqlRequest = requests.find((r) => r.path === '/rest/api/3/search/jql');
    assert.ok(jqlRequest);
    const jqlBody = JSON.parse(jqlRequest.options.body);
    assert.equal(jqlBody.maxResults, 20);
    assert.match(jqlBody.jql, /^project = "PAY" AND key != "PAY-12" AND \(.+ OR .+\) ORDER BY updated DESC$/);
    assert.ok(jqlBody.fields.includes('description'));
    assert.ok(jqlBody.fields.includes('project'));

    // Verify runTrace shape, CQL queries, warnings, retrievalDurationMs, and Forge KVS persistence.
    assert.deepEqual(result.runTrace, {
      issueKey: 'PAY-12',
      projectKey: 'PAY',
      termRanking: result.termRanking,
      jql: jqlBody.jql,
      cqlQueries: result.runTrace.cqlQueries,
      candidateCount: 4,
      warnings: [],
      retrievalDurationMs: 0,
      ts: 1700000000000,
    });
    assert.match(result.runTrace.cqlQueries.decisionCql, /^label = "decision" AND \(/);
    assert.ok(result.runTrace.cqlQueries.fallbackCql.length > 0);
    assert.deepEqual(storage.store.get('trace:PAY-12:latest'), result.runTrace);
  });

  it('supports previousText / oldText / newText diffing and quoted phrases in JQL and CQL', async () => {
    const requests = [];
    const mockRequestJira = async (path, options) => {
      requests.push({ path, options });

      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Authenticate with "OAuth 2.0"',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [],
            },
          }),
        };
      }

      if (path === '/rest/api/3/search/approximate-count') {
        const { jql } = JSON.parse(options.body);
        if (jql === 'project = "PAY"') {
          return { ok: true, json: async () => ({ count: 20 }) };
        }
        return { ok: true, json: async () => ({ count: 1 }) };
      }

      if (path === '/rest/api/3/search/jql') {
        return { ok: true, json: async () => ({ issues: [] }) };
      }

      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await findRelatedIssues('PAY-12', mockRequestJira, testRoute, {
      previousText: 'Authenticate with JWT',
      storage: null,
    });

    const rankedTerms = result.termRanking.terms.map((t) => t.term);
    assert.ok(rankedTerms.includes('jwt'));
    assert.ok(rankedTerms.includes('oauth'));
    assert.ok(result.termRanking.phrases.includes('oauth 2.0'));

    const jqlRequest = requests.find((r) => r.path === '/rest/api/3/search/jql');
    const jqlBody = JSON.parse(jqlRequest.options.body);
    assert.ok(jqlBody.jql.includes('text ~ "\\"oauth 2.0\\""'));
    assert.ok(jqlBody.jql.endsWith('ORDER BY updated DESC'));
    assert.ok(result.runTrace.cqlQueries.decisionCql.includes('label = "decision" AND ('));
    assert.ok(result.runTrace.cqlQueries.decisionCql.includes('text ~ "\\"oauth 2.0\\""'));
  });

  it('never throws when DF counting or KVS storage fails and still keeps linked issues', async () => {
    const brokenStorage = {
      async get() {
        throw new Error('KVS read unavailable');
      },
      async set() {
        throw new Error('KVS write unavailable');
      },
    };

    const mockRequestJira = async (path) => {
      if (path.startsWith('/rest/api/3/issue/PAY-99')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-99',
            fields: {
              summary: 'Migrate OAuth gateway',
              description: null,
              labels: [],
              status: { name: 'To Do' },
              issuetype: { name: 'Task' },
              project: { key: 'PAY' },
              issuelinks: [
                {
                  type: { outward: 'relates to', inward: 'relates to' },
                  outwardIssue: {
                    key: 'PAY-100',
                    fields: {
                      summary: 'Linked dependency',
                      status: { name: 'Open' },
                      issuetype: { name: 'Task' },
                    },
                  },
                },
              ],
            },
          }),
        };
      }

      if (path === '/rest/api/3/search/approximate-count') {
        return { ok: false, status: 500, text: async () => 'Internal Error' };
      }

      if (path === '/rest/api/3/search/jql') {
        return { ok: true, json: async () => ({ issues: [] }) };
      }

      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await findRelatedIssues('PAY-99', mockRequestJira, testRoute, {
      storage: brokenStorage,
    });

    assert.equal(result.termRanking.usedFallback, true);
    assert.equal(result.termRanking.N, null);
    assert.ok(result.termRanking.terms.every((t) => t.df === null));
    assert.equal(result.relatedIssues.length, 1);
    assert.equal(result.relatedIssues[0].key, 'PAY-100');
    assert.equal(result.relatedIssues[0].source, 'link');
    assert.equal(result.relatedIssues[0].whyMatched, 'Linked: PAY-99 relates to');
  });

  it('keeps issue links independently and skips JQL when no search terms are extracted', async () => {
    const requests = [];
    const storage = createMemoryStorage();

    const mockRequestJira = async (path, options) => {
      requests.push({ path, options });

      if (path.startsWith('/rest/api/3/issue/PAY')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY 1/2',
            fields: {
              summary: '',
              description: null,
              labels: [],
              status: { name: 'To Do' },
              issuetype: { name: 'Task' },
              project: { key: 'PAY' },
              issuelinks: [
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  inwardIssue: {
                    key: 'PAY-7',
                    fields: {
                      summary: 'Upstream prerequisite',
                      status: { name: 'In Progress' },
                      issuetype: { name: 'Story' },
                    },
                  },
                },
              ],
            },
          }),
        };
      }

      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await findRelatedIssues('PAY 1/2', mockRequestJira, testRoute, {
      storage,
      nowFn: () => 42,
    });

    assert.equal(requests.some((r) => r.path === '/rest/api/3/search/jql'), false);
    assert.equal(result.termRanking.terms.length, 0);
    assert.equal(result.relatedIssues.length, 1);
    assert.equal(result.relatedIssues[0].key, 'PAY-7');
    assert.deepEqual(result.relatedIssues[0].matchedTerms, []);
    assert.equal(result.runTrace.jql, '');
    assert.equal(result.runTrace.candidateCount, 1);
    assert.ok(storage.store.has('trace:PAY_1_2:latest'));
  });

  it('annotates isOtherProject and Low relevance for cross-project links and stemmed JQL matches', async () => {
    const storage = createMemoryStorage();
    const changeRecord = {
      oldText: 'Authenticate with JWT',
      newText: 'Authenticate with OAuth',
      editedAt: '2026-12-15T10:00:00Z',
      editorName: 'Alice',
    };
    await storage.set('change:DESIGN-4', changeRecord);

    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/DESIGN-4')) {
        return {
          ok: true,
          json: async () => ({
            key: 'DESIGN-4',
            fields: {
              summary: 'Authenticate with OAuth',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'DESIGN' },
              issuelinks: [
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  outwardIssue: {
                    key: 'ENGS-26',
                    fields: {
                      summary: 'Update downstream mobile SDK',
                      status: { name: 'To Do' },
                      issuetype: { name: 'Task' },
                    },
                  },
                },
              ],
            },
          }),
        };
      }

      if (path === '/rest/api/3/search/approximate-count') {
        const { jql } = JSON.parse(options.body);
        return {
          ok: true,
          json: async () => ({ count: jql === 'project = "DESIGN"' ? 15 : 2 }),
        };
      }

      if (path === '/rest/api/3/search/jql') {
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                key: 'DESIGN-19',
                fields: {
                  project: { key: 'DESIGN' },
                  summary: 'Tokenization refactor',
                  description: null,
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          }),
        };
      }

      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await findRelatedIssues('DESIGN-4', mockRequestJira, testRoute, {
      storage,
    });

    assert.deepEqual(result.changeRecord, changeRecord);
    assert.deepEqual(result.relatedPages, []);
    assert.equal(result.searchedPagesCount, 0);

    const crossProjectLink = result.relatedIssues.find((item) => item.key === 'ENGS-26');
    assert.equal(crossProjectLink.projectKey, 'ENGS');
    assert.equal(crossProjectLink.isOtherProject, true);
    assert.equal(crossProjectLink.relevance, 'High');

    const lowRelevanceMatch = result.relatedIssues.find((item) => item.key === 'DESIGN-19');
    assert.equal(lowRelevanceMatch.projectKey, 'DESIGN');
    assert.equal(lowRelevanceMatch.isOtherProject, false);
    assert.equal(lowRelevanceMatch.relevance, 'Low');
    assert.deepEqual(lowRelevanceMatch.matchedTerms, []);
  });

  it('runs Jira JQL search and Confluence search in parallel and records relatedPages and retrievalDurationMs', async () => {
    const storage = createMemoryStorage();
    const events = [];
    let resolveJiraJql;
    const jiraJqlDeferred = new Promise((resolve) => {
      resolveJiraJql = resolve;
    });

    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Authenticate with OAuth',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/approximate-count') {
        const { jql } = JSON.parse(options.body);
        return { ok: true, json: async () => ({ count: jql === 'project = "PAY"' ? 12 : 2 }) };
      }
      if (path === '/rest/api/3/search/jql') {
        events.push('jql-started');
        await jiraJqlDeferred;
        events.push('jql-resolved');
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                key: 'PAY-22',
                fields: {
                  project: { key: 'PAY' },
                  summary: 'OAuth middleware',
                  description: null,
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const mockRequestConfluence = async () => {
      // Confluence must start while Jira JQL search is still awaiting resolution.
      events.push('confluence-started');
      resolveJiraJql();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          _links: { base: 'https://example.atlassian.net/wiki' },
          results: [
            {
              content: {
                id: '12345',
                title: 'OAuth Architecture Decision',
                space: { key: 'ENG' },
                _links: { webui: '/spaces/ENG/pages/12345/OAuth' },
                version: { when: '2026-12-01T10:00:00Z' },
              },
              excerpt: 'Decision to migrate to @@@hl@@@OAuth@@@endhl@@@ 2.0.',
            },
          ],
        }),
      };
    };

    let tick = 1000;
    const nowFn = () => {
      tick += 50;
      return tick;
    };

    const result = await findRelatedIssues('PAY-12', mockRequestJira, testRoute, {
      storage,
      requestConfluence: mockRequestConfluence,
      nowFn,
    });

    assert.equal(events[0], 'jql-started');
    assert.equal(events[1], 'confluence-started');
    assert.equal(events[2], 'jql-resolved');
    assert.equal(result.relatedIssues.length, 1);
    assert.equal(result.relatedIssues[0].key, 'PAY-22');
    assert.equal(result.relatedPages.length, 1);
    assert.equal(result.relatedPages[0].citationId, 'page:12345');
    assert.equal(result.searchedPagesCount, 1);
    assert.deepEqual(result.warnings, []);
    assert.ok(result.retrievalDurationMs > 0);
    assert.deepEqual(result.runTrace.warnings, []);
    assert.equal(result.runTrace.retrievalDurationMs, result.retrievalDurationMs);
  });

  it('still returns Jira results with confluence_unavailable warning when Confluence search fails', async () => {
    const storage = createMemoryStorage();
    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Authenticate with OAuth',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  outwardIssue: {
                    key: 'PAY-15',
                    fields: {
                      summary: 'OAuth validator',
                      status: { name: 'To Do' },
                      issuetype: { name: 'Task' },
                    },
                  },
                },
              ],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/approximate-count') {
        const { jql } = JSON.parse(options.body);
        return { ok: true, json: async () => ({ count: jql === 'project = "PAY"' ? 10 : 2 }) };
      }
      if (path === '/rest/api/3/search/jql') {
        return {
          ok: true,
          json: async () => ({ issues: [] }),
        };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const failingConfluence = async () => ({
      ok: false,
      status: 503,
      text: async () => 'Service Unavailable',
    });

    const result = await findRelatedIssues('PAY-12', mockRequestJira, testRoute, {
      storage,
      requestConfluence: failingConfluence,
    });

    assert.equal(result.relatedIssues.length, 1);
    assert.equal(result.relatedIssues[0].key, 'PAY-15');
    assert.deepEqual(result.relatedPages, []);
    assert.equal(result.searchedPagesCount, 0);
    assert.deepEqual(result.warnings, ['confluence_unavailable']);
    assert.deepEqual(result.runTrace.warnings, ['confluence_unavailable']);
    assert.equal(typeof result.retrievalDurationMs, 'number');
  });
});

describe('getIssueSummary', () => {
  it('exposes isDevelopment, changeRecord, and active pendingReview while ignoring rejected proposals', async () => {
    const storage = createMemoryStorage();
    const changeRecord = {
      oldText: 'Use JWT tokens',
      newText: 'Use OAuth 2.0',
      editedAt: '2026-12-15T12:00:00Z',
      editorName: 'Alex',
    };
    const pendingReview = {
      proposalId: 'prop-1',
      report: { summary: '2 issues affected' },
      proposals: [{ id: 'a1', type: 'comment', targetIssueKey: 'PAY-15', body: 'Check OAuth' }],
    };

    await storage.set('change:PAY-12', changeRecord);
    await storage.set('proposal:PAY-12:latest', pendingReview);

    const mockRequestJira = async () => ({
      ok: true,
      json: async () => ({
        key: 'PAY-12',
        fields: {
          summary: 'Use OAuth 2.0',
          description: null,
          labels: ['requirement'],
          status: { name: 'In Progress' },
          issuetype: { name: 'Story' },
          project: { key: 'PAY' },
          issuelinks: [],
        },
      }),
    });

    const devSummary = await getIssueSummary('PAY-12', mockRequestJira, testRoute, {
      storage,
      getAppContextFn: () => ({ environmentType: 'DEVELOPMENT' }),
    });

    assert.equal(devSummary.isDevelopment, true);
    assert.deepEqual(devSummary.changeRecord, changeRecord);
    assert.deepEqual(devSummary.pendingReview, pendingReview);

    // Rejected proposals should not be surfaced as pendingReview, and non-dev env sets isDevelopment=false.
    await rejectProposal({ issueKey: 'PAY-12' }, { storage, nowFn: () => 999 });
    const prodSummary = await getIssueSummary('PAY-12', mockRequestJira, testRoute, {
      storage,
      getAppContextFn: () => ({ environmentType: 'PRODUCTION' }),
    });
    assert.equal(prodSummary.isDevelopment, false);
    assert.equal(prodSummary.pendingReview, null);
  });
});

describe('applyApprovedChanges & rejectProposal', () => {
  it('re-checks stored proposal items, executes approved actions as user, and updates KVS status', async () => {
    const storage = createMemoryStorage();
    await storage.set('proposal:PAY-12:latest', {
      proposalId: 'prop-42',
      report: { summary: 'Impact report' },
      proposals: [
        { id: 'act-1', type: 'comment', targetIssueKey: 'PAY-15', body: 'Update auth flow' },
        { id: 'act-2', type: 'createTask', projectKey: 'PAY', summary: 'Migrate SDK to OAuth' },
        { id: 'act-3', type: 'addLabel', targetIssueKey: 'PAY-18', label: 'impact-review' },
        { id: 'act-4', type: 'updateDescription', targetIssueKey: 'PAY-12', description: 'Updated spec' },
      ],
    });

    const requests = [];
    const mockRequestJira = async (path, options) => {
      requests.push({ path, options });
      if (path === '/rest/api/3/issue/PAY-15/comment') {
        return { ok: true, status: 201, json: async () => ({ id: '1001' }) };
      }
      if (path === '/rest/api/3/issue') {
        return { ok: true, status: 201, json: async () => ({ key: 'PAY-30' }) };
      }
      if (path === '/rest/api/3/issue/PAY-18') {
        return { ok: true, status: 204 };
      }
      if (path === '/rest/api/3/issue/PAY-12?fields=description') {
        return { ok: true, json: async () => ({ fields: { description: null } }) };
      }
      if (path === '/rest/api/3/issue/PAY-12') {
        return { ok: true, status: 204 };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const result = await applyApprovedChanges(
      {
        issueKey: 'PAY-12',
        proposalId: 'prop-42',
        approvedIds: ['act-1', 'act-2', 'act-3', 'act-4'],
      },
      mockRequestJira,
      testRoute,
      { storage, nowFn: () => 5000 }
    );

    assert.equal(result.issueKey, 'PAY-12');
    assert.equal(result.appliedCount, 4);
    assert.deepEqual(
      result.results.map((r) => ({ id: r.id, status: r.status })),
      [
        { id: 'act-1', status: 'applied' },
        { id: 'act-2', status: 'applied' },
        { id: 'act-3', status: 'applied' },
        { id: 'act-4', status: 'applied' },
      ]
    );

    assert.equal(requests.length, 5);
    assert.equal(JSON.parse(requests[1].options.body).fields.project.key, 'PAY');
    assert.deepEqual(JSON.parse(requests[2].options.body), {
      update: { labels: [{ add: 'impact-review' }] },
    });
    assert.equal(requests[3].path, '/rest/api/3/issue/PAY-12?fields=description');
    assert.equal(JSON.parse(requests[4].options.body).fields.description.type, 'doc');

    const storedAfter = storage.store.get('proposal:PAY-12:latest');
    assert.equal(storedAfter.status, 'applied');
    assert.equal(storedAfter.appliedAt, 5000);
  });

  it('rejects unknown approved IDs and mismatched proposalId before executing any Jira writes', async () => {
    const storage = createMemoryStorage();
    await storage.set('proposal:PAY-12:latest', {
      proposalId: 'prop-42',
      proposals: [{ id: 'act-1', type: 'comment', body: 'Hello' }],
    });

    let jiraCalled = false;
    const mockRequestJira = async () => {
      jiraCalled = true;
      return { ok: true, status: 204 };
    };

    await assert.rejects(
      () => applyApprovedChanges(
        { issueKey: 'PAY-12', proposalId: 'wrong-id', approvedIds: ['act-1'] },
        mockRequestJira,
        testRoute,
        { storage }
      ),
      /Proposal ID mismatch/
    );

    await assert.rejects(
      () => applyApprovedChanges(
        { issueKey: 'PAY-12', proposalId: 'prop-42', approvedIds: ['act-1', 'unknown-act'] },
        mockRequestJira,
        testRoute,
        { storage }
      ),
      /Unknown proposal item ID: unknown-act/
    );

    assert.equal(jiraCalled, false);
  });

  it('rejectProposal marks stored proposal as rejected and prevents subsequent apply', async () => {
    const storage = createMemoryStorage();
    await storage.set('proposal:PAY-12:latest', {
      proposalId: 'prop-99',
      proposals: [{ id: 'act-1', type: 'comment', body: 'Hello' }],
    });

    const rejectResult = await rejectProposal(
      { issueKey: 'PAY-12' },
      { storage, nowFn: () => 8888 }
    );
    assert.deepEqual(rejectResult, { issueKey: 'PAY-12', rejected: true, runRecord: null });
    assert.equal(storage.store.get('proposal:PAY-12:latest').status, 'rejected');

    await assert.rejects(
      () => applyApprovedChanges(
        { issueKey: 'PAY-12', approvedIds: ['act-1'] },
        async () => ({ ok: true }),
        testRoute,
        { storage }
      ),
      /already been rejected/
    );
  });
});

describe('async runs, manual search, retry/skip, and undo state checks', () => {
  it('startAnalysisRun retrieves as user before pushing to queue, supports getRunStatus & cancelAnalysisRun', async () => {
    const storage = createMemoryStorage();
    const eventsOrder = [];

    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        eventsOrder.push('jira-issue');
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Migrate OAuth gateway',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [
                {
                  type: { outward: 'blocks', inward: 'is blocked by' },
                  outwardIssue: {
                    key: 'PAY-15',
                    fields: { summary: 'Auth client', status: { name: 'To Do' }, issuetype: { name: 'Task' } },
                  },
                },
              ],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/approximate-count') {
        return { ok: true, json: async () => ({ count: 10 }) };
      }
      if (path === '/rest/api/3/search/jql') {
        eventsOrder.push('jira-jql');
        return { ok: true, json: async () => ({ issues: [] }) };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const queued = [];
    const queuePushFn = async (payload) => {
      eventsOrder.push('queue-push');
      queued.push(payload);
      return { jobId: 'job-1' };
    };

    const started = await startAnalysisRun(
      { issueKey: 'PAY-12', trigger: 'manual' },
      mockRequestJira,
      testRoute,
      {
        storage,
        queuePushFn,
        requestConfluence: async () => ({
          ok: false,
          status: 500,
          text: async () => 'Boom',
        }),
        nowFn: () => 1700000001000,
      }
    );

    assert.ok(started.runId && typeof started.runId === 'string');
    assert.equal(/^[0-9a-f-]{36}$/i.test(started.runId), true);
    assert.equal(started.storageWarning, false);
    assert.equal(started.runRecord.status, 'running');
    assert.equal(started.runRecord.stage, 'retrieving');
    assert.equal(started.runRecord.relatedIssues.length, 1);
    assert.equal(started.runRecord.retrieved.issues[0].text, 'Auth client');
    assert.deepEqual(started.runRecord.warnings, ['confluence_unavailable']);
    assert.equal(started.runRecord.retrievalDurationMs, 0);
    assert.deepEqual(eventsOrder, ['jira-issue', 'jira-jql', 'queue-push']);
    assert.deepEqual(queued, [{ body: { issueKey: 'PAY-12', runId: started.runId } }]);

    // getIssueSummary should surface activeRun and latestRun.
    const summary = await getIssueSummary('PAY-12', mockRequestJira, testRoute, { storage });
    assert.equal(summary.activeRun?.runId, started.runId);
    assert.equal(summary.latestRun?.runId, started.runId);

    // getRunStatus returns the runRecord for polling.
    const polled = await getRunStatus({ issueKey: 'PAY-12', runId: started.runId }, { storage });
    assert.equal(polled.runRecord.runId, started.runId);

    // cancelAnalysisRun stops the run and keeps partial retrieval results.
    const cancelled = await cancelAnalysisRun(
      { issueKey: 'PAY-12', runId: started.runId },
      { storage, nowFn: () => 1700000005000 }
    );
    assert.equal(cancelled.runRecord.status, 'cancelled');
    assert.equal(cancelled.runRecord.stage, 'cancelled');
    assert.equal(cancelled.runRecord.relatedIssues.length, 1);
    assert.ok(cancelled.runRecord.events.some((e) => /Cancelled/.test(e.text)));
  });

  it('startAnalysisRun sets storageWarning=true when KVS fails and handles queuePushFn failure cleanly', async () => {
    const brokenStorage = {
      async get() {
        return undefined;
      },
      async set() {
        throw new Error('KVS down');
      },
    };

    const mockRequestJira = async (path) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'OAuth rollout',
              description: null,
              labels: ['requirement'],
              status: { name: 'To Do' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/approximate-count') {
        return { ok: true, json: async () => ({ count: 5 }) };
      }
      if (path === '/rest/api/3/search/jql') {
        return { ok: true, json: async () => ({ issues: [] }) };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const res = await startAnalysisRun(
      { issueKey: 'PAY-12' },
      mockRequestJira,
      testRoute,
      {
        storage: brokenStorage,
        queuePushFn: async () => {
          throw new Error('Queue unavailable');
        },
      }
    );

    assert.equal(res.storageWarning, true);
    assert.equal(res.runRecord.status, 'failed');
    assert.equal(res.runRecord.error.code, 'QUEUE_PUSH_FAILED');
  });

  it('searchWithManualTerms re-runs retrieval as user and marks manual terms in trace', async () => {
    const storage = createMemoryStorage();
    await saveRunRecord(
      createRunRecord({ runId: 'r-0001', issueKey: 'PAY-12', status: 'done', stage: 'done' }),
      { storage }
    );

    let capturedJql = '';
    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Auth change',
              description: null,
              labels: ['requirement'],
              status: { name: 'To Do' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/jql') {
        capturedJql = JSON.parse(options.body).jql;
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                key: 'PAY-88',
                fields: {
                  project: { key: 'PAY' },
                  summary: 'OIDC token service',
                  description: null,
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const res = await searchWithManualTerms(
      { issueKey: 'PAY-12', runId: 'r-0001', manualTerms: ['OIDC', 'token service'] },
      mockRequestJira,
      testRoute,
      { storage }
    );

    assert.match(capturedJql, /text ~ "\\"token service\\"" OR text ~ "OIDC"/);
    assert.equal(res.searchTerms.every((t) => t.manual === true && t.source === 'manual'), true);
    assert.equal(res.relatedIssues.length, 1);
    assert.deepEqual(res.runRecord.inputs.manualTerms, ['OIDC', 'token service']);
    assert.ok(res.runRecord.events.some((e) => /Searched manually/.test(e.text)));
  });

  it('retryFailedAction and skipFailedAction update runRecord and re-check stored proposal', async () => {
    const storage = createMemoryStorage();
    await saveRunRecord(
      createRunRecord({
        runId: 'r-0001',
        issueKey: 'PAY-12',
        status: 'done',
        stage: 'done',
        actions: [
          {
            id: 'act-1',
            title: 'Notify PAY-15',
            type: 'comment',
            target: 'PAY-15',
            status: 'failed',
            detail: 'Jira API error (503)',
            error: 'Jira API error (503)',
            undo: null,
            undoBlocked: false,
            undoBlockedReason: null,
          },
          {
            id: 'act-2',
            title: 'Label PAY-18',
            type: 'addLabel',
            target: 'PAY-18',
            status: 'failed',
            detail: 'Jira API error (403)',
            error: 'Jira API error (403)',
            undo: null,
            undoBlocked: false,
            undoBlockedReason: null,
          },
        ],
      }),
      { storage }
    );
    await storage.set(buildProposalKey('PAY-12'), {
      proposalId: 'prop-r-0001',
      runId: 'r-0001',
      status: 'partially_applied',
      proposals: [
        { id: 'act-1', type: 'comment', targetIssueKey: 'PAY-15', body: 'Retry comment' },
        { id: 'act-2', type: 'addLabel', targetIssueKey: 'PAY-18', label: 'impact-review' },
      ],
    });

    const mockRequestJira = async (path) => {
      if (path === '/rest/api/3/issue/PAY-15/comment') {
        return { ok: true, status: 201, json: async () => ({ id: '9001' }) };
      }
      throw new Error(`Unexpected Jira path: ${path}`);
    };

    const retried = await retryFailedAction(
      { issueKey: 'PAY-12', runId: 'r-0001', actionId: 'act-1' },
      mockRequestJira,
      testRoute,
      { storage }
    );
    assert.equal(retried.result.status, 'done');
    assert.equal(retried.result.undo.createdId, '9001');
    assert.ok(retried.runRecord.events.some((e) => /Retried.*succeeded/.test(e.text)));

    const skipped = await skipFailedAction(
      { issueKey: 'PAY-12', runId: 'r-0001', actionId: 'act-2' },
      { storage }
    );
    assert.equal(skipped.result.status, 'skipped');
    assert.ok(skipped.runRecord.events.some((e) => /Skipped failed action/.test(e.text)));
  });

  it('undoAppliedAction enforces Jira state checks and handles createTask DELETE and 403 fallback', async () => {
    const storage = createMemoryStorage();
    await saveRunRecord(
      createRunRecord({ runId: 'r-0001', issueKey: 'PAY-12', status: 'done', stage: 'done' }),
      { storage }
    );
    await storage.set(buildProposalKey('PAY-12'), {
      proposalId: 'prop-r-0001',
      runId: 'r-0001',
      status: 'pending',
      proposals: [
        { id: 'act-comment', type: 'comment', targetIssueKey: 'PAY-15', body: 'Check OAuth' },
        { id: 'act-task-del', type: 'createTask', projectKey: 'PAY', summary: 'Follow-up A' },
        { id: 'act-task-403', type: 'createTask', projectKey: 'PAY', summary: 'Follow-up B' },
        { id: 'act-label', type: 'addLabel', targetIssueKey: 'PAY-18', label: 'impact-review' },
        { id: 'act-desc', type: 'updateDescription', targetIssueKey: 'PAY-12', description: 'New desc' },
      ],
    });

    const jiraState = {
      commentBody: 'Check OAuth',
      taskASummary: 'Follow-up A',
      taskBSummary: 'Follow-up B',
      labels18: ['impact-review'],
      desc12: 'New desc',
      taskBClosedViaTransition: false,
    };
    const mutations = [];

    const mockRequestJira = async (path, options = {}) => {
      const method = options.method || 'GET';

      // Apply-time endpoints
      if (path === '/rest/api/3/issue/PAY-15/comment' && method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ id: 'c-1' }) };
      }
      if (path === '/rest/api/3/issue' && method === 'POST') {
        const summary = JSON.parse(options.body).fields.summary;
        return { ok: true, status: 201, json: async () => ({ key: summary === 'Follow-up A' ? 'PAY-31' : 'PAY-32' }) };
      }
      if (path === '/rest/api/3/issue/PAY-18' && method === 'PUT') {
        const body = JSON.parse(options.body);
        if (body.update?.labels?.[0]?.remove) {
          mutations.push(`remove-label:${body.update.labels[0].remove}`);
          jiraState.labels18 = [];
        }
        return { ok: true, status: 204 };
      }
      if (path === '/rest/api/3/issue/PAY-12?fields=description' && method === 'GET') {
        return {
          ok: true,
          json: async () => ({
            fields: {
              description: {
                type: 'doc',
                version: 1,
                content: [{ type: 'paragraph', content: [{ type: 'text', text: jiraState.desc12 === 'New desc' ? 'New desc' : 'Original desc' }] }],
              },
            },
          }),
        };
      }
      if (path === '/rest/api/3/issue/PAY-12' && method === 'PUT') {
        mutations.push('put-desc');
        return { ok: true, status: 204 };
      }

      // Undo-time state checks and reversals
      if (path === '/rest/api/3/issue/PAY-15/comment/c-1' && method === 'GET') {
        return {
          ok: true,
          json: async () => ({
            body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: jiraState.commentBody }] }] },
          }),
        };
      }
      if (path === '/rest/api/3/issue/PAY-15/comment/c-1' && method === 'DELETE') {
        mutations.push('delete-comment:c-1');
        return { ok: true, status: 204 };
      }
      if (path === '/rest/api/3/issue/PAY-31?fields=summary,status' && method === 'GET') {
        return { ok: true, json: async () => ({ fields: { summary: jiraState.taskASummary } }) };
      }
      if (path === '/rest/api/3/issue/PAY-31' && method === 'DELETE') {
        mutations.push('delete-issue:PAY-31');
        return { ok: true, status: 204 };
      }
      if (path === '/rest/api/3/issue/PAY-32?fields=summary,status' && method === 'GET') {
        return { ok: true, json: async () => ({ fields: { summary: jiraState.taskBSummary } }) };
      }
      if (path === '/rest/api/3/issue/PAY-32' && method === 'DELETE') {
        return { ok: false, status: 403, text: async () => 'Forbidden' };
      }
      if (path === '/rest/api/3/issue/PAY-32/transitions' && method === 'GET') {
        return {
          ok: true,
          json: async () => ({
            transitions: [{ id: 't-done', name: 'Done', to: { statusCategory: { key: 'done' } } }],
          }),
        };
      }
      if (path === '/rest/api/3/issue/PAY-32/transitions' && method === 'POST') {
        jiraState.taskBClosedViaTransition = true;
        mutations.push('transition-close:PAY-32');
        return { ok: true, status: 204 };
      }
      if (path === '/rest/api/3/issue/PAY-18?fields=labels' && method === 'GET') {
        return { ok: true, json: async () => ({ fields: { labels: jiraState.labels18 } }) };
      }

      throw new Error(`Unexpected Jira path: ${method} ${path}`);
    };

    // Apply all 5 actions first (note: desc12 is 'Original desc' prior to apply).
    jiraState.desc12 = 'Original desc';
    const applied = await applyApprovedChanges(
      {
        issueKey: 'PAY-12',
        runId: 'r-0001',
        proposalId: 'prop-r-0001',
        approvedIds: ['act-comment', 'act-task-del', 'act-task-403', 'act-label', 'act-desc'],
      },
      mockRequestJira,
      testRoute,
      { storage }
    );
    assert.equal(applied.appliedCount, 5);
    assert.equal(applied.failedCount, 0);

    // Simulate someone editing the comment AND editing the description in Jira after apply!
    jiraState.commentBody = 'Edited by teammate';
    jiraState.desc12 = 'Edited by PM';
    mutations.length = 0;

    // Comment undo should be blocked (no DELETE called).
    const blockedComment = await undoAppliedAction(
      { issueKey: 'PAY-12', runId: 'r-0001', actionId: 'act-comment' },
      mockRequestJira,
      testRoute,
      { storage }
    );
    assert.equal(blockedComment.result.undoBlocked, true);
    assert.match(blockedComment.result.undoBlockedReason, /modified|edited/i);
    assert.equal(blockedComment.result.status, 'done');
    assert.equal(mutations.includes('delete-comment:c-1'), false);

    // Undo all remaining applied actions:
    // - act-task-del -> deleted via DELETE
    // - act-task-403 -> DELETE returned 403, closed via transition
    // - act-label -> removed via PUT
    // - act-desc -> blocked because description was modified since apply
    const undoAll = await undoAllApplied(
      { issueKey: 'PAY-12', runId: 'r-0001' },
      mockRequestJira,
      testRoute,
      { storage }
    );

    assert.equal(undoAll.undoneCount, 3);
    assert.equal(undoAll.blockedCount, 2); // act-comment (still status 'done') + act-desc
    assert.ok(mutations.includes('delete-issue:PAY-31'));
    assert.ok(mutations.includes('transition-close:PAY-32'));
    assert.ok(mutations.includes('remove-label:impact-review'));
    assert.equal(mutations.includes('put-desc'), false);
    assert.equal(jiraState.taskBClosedViaTransition, true);
    assert.ok(undoAll.runRecord.events.some((e) => /Undid/.test(e.text)));
    assert.ok(undoAll.runRecord.events.some((e) => /Undo blocked/.test(e.text)));
  });

  it('startRun stores awaiting_agent + createdBy + capped text, getRun expires after 5m and promotes per-run proposal', async () => {
    const storage = createMemoryStorage();
    const baseTime = 1700000000000;

    const mockRequestJira = async (path, options) => {
      if (path.startsWith('/rest/api/3/issue/PAY-12')) {
        return {
          ok: true,
          json: async () => ({
            key: 'PAY-12',
            fields: {
              summary: 'Migrate OAuth',
              description: null,
              labels: ['requirement'],
              status: { name: 'In Progress' },
              issuetype: { name: 'Story' },
              project: { key: 'PAY' },
              issuelinks: [],
            },
          }),
        };
      }
      if (path === '/rest/api/3/search/approximate-count') {
        return { ok: true, json: async () => ({ count: 10 }) };
      }
      if (path === '/rest/api/3/search/jql') {
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                key: 'PAY-14',
                fields: {
                  project: { key: 'PAY' },
                  summary: 'OAuth token service',
                  description: {
                    type: 'doc',
                    content: [
                      { type: 'paragraph', content: [{ type: 'text', text: 'A'.repeat(2000) }] },
                    ],
                  },
                  status: { name: 'To Do' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected Jira path: ${path} ${options?.method || 'GET'}`);
    };

    const mockRequestConfluence = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        _links: { base: 'https://example.atlassian.net/wiki' },
        results: [
          {
            content: {
              id: '555',
              title: 'Auth Decision',
              space: { key: 'ENG' },
              _links: { webui: '/spaces/ENG/pages/555' },
              version: { when: '2026-12-01T10:00:00Z' },
            },
            excerpt: 'Use OAuth 2.0 everywhere.',
          },
        ],
      }),
    });

    const started = await startRun(
      { issueKey: 'PAY-12', accountId: 'acct-user-1' },
      mockRequestJira,
      testRoute,
      { storage, requestConfluence: mockRequestConfluence, nowFn: () => baseTime }
    );

    assert.equal(started.storageWarning, false);
    assert.equal(started.runRecord.status, 'awaiting_agent');
    assert.equal(started.runRecord.stage, 'analyzing');
    assert.equal(started.runRecord.source, 'rovo');
    assert.equal(started.runRecord.createdBy, 'acct-user-1');
    assert.deepEqual(storage.store.get(buildRunRefKey(started.runId)), { issueKey: 'PAY-12' });
    // Retrieved candidate text must be populated and capped at 1500 chars.
    assert.equal(started.runRecord.retrieved.issues[0].text.length, 1500);
    assert.match(started.runRecord.retrieved.pages[0].text, /Auth Decision/);

    // Before 5 minutes, run remains awaiting_agent.
    const stillWaiting = await getRun(
      { issueKey: 'PAY-12', runId: started.runId },
      { storage, nowFn: () => baseTime + AGENT_TIMEOUT_MS - 1000 }
    );
    assert.equal(stillWaiting.runRecord.status, 'awaiting_agent');

    // At 5 minutes, getRun marks the run failed with error.code = 'agent_timeout'.
    const timedOut = await getRun(
      { issueKey: 'PAY-12', runId: started.runId },
      { storage, nowFn: () => baseTime + AGENT_TIMEOUT_MS }
    );
    assert.equal(timedOut.runRecord.status, 'failed');
    assert.equal(timedOut.runRecord.error?.code, 'agent_timeout');

    // generateBasicReport should reuse the existing snapshot without calling Jira/Confluence!
    const queued = [];
    const fallback = await generateBasicReport(
      { issueKey: 'PAY-12', runId: started.runId },
      async () => {
        throw new Error('Should not re-fetch Jira when reusing retrieved snapshot');
      },
      testRoute,
      {
        storage,
        requestConfluence: async () => {
          throw new Error('Should not re-fetch Confluence when reusing retrieved snapshot');
        },
        queuePushFn: async (payload) => {
          queued.push(payload);
        },
        nowFn: () => baseTime + AGENT_TIMEOUT_MS + 1000,
      }
    );
    assert.equal(fallback.runId, started.runId);
    assert.equal(fallback.runRecord.status, 'running');
    assert.equal(fallback.runRecord.source, 'deterministic');
    assert.equal(fallback.runRecord.usedFallback, true);
    assert.equal(fallback.runRecord.error, null);
    assert.deepEqual(queued, [{ body: { issueKey: 'PAY-12', runId: started.runId } }]);

    // promoteLatest promotes proposal:<issueKey>:<runId> to proposal:<issueKey>:latest only for report_ready/done runs.
    const readyRunId = 'run-ready-1';
    await saveRunRecord(
      createRunRecord({
        runId: readyRunId,
        issueKey: 'PAY-12',
        status: 'report_ready',
        stage: 'done',
        source: 'rovo',
      }),
      { storage }
    );
    const perRunProposal = {
      proposalId: 'prop-ready-1',
      proposalHash: 'abc123def4567890',
      runId: readyRunId,
      issueKey: 'PAY-12',
      status: 'pending',
      proposals: [],
    };
    await storage.set(buildRunProposalKey('PAY-12', readyRunId), perRunProposal);
    await storage.set(buildProposalKey('PAY-12'), { proposalId: 'old-latest', runId: 'other-run' });

    await getRun({ issueKey: 'PAY-12', runId: readyRunId, promoteLatest: true }, { storage });
    assert.deepEqual(storage.store.get(buildProposalKey('PAY-12')), perRunProposal);
  });

  it('applyApprovedChanges reads per-run proposal first, rejects mismatched proposalHash, and preserves other latest proposal', async () => {
    const storage = createMemoryStorage();
    const runProposal = {
      proposalId: 'prop-r-a',
      proposalHash: 'hash-expected-01',
      runId: 'run-a',
      issueKey: 'PAY-12',
      status: 'pending',
      proposals: [{ id: 'act-1', type: 'comment', targetIssueKey: 'PAY-15', body: 'Hello' }],
    };
    const newerLatestProposal = {
      proposalId: 'prop-r-b',
      proposalHash: 'hash-other-02',
      runId: 'run-b',
      issueKey: 'PAY-12',
      status: 'pending',
      proposals: [],
    };
    await storage.set(buildRunProposalKey('PAY-12', 'run-a'), runProposal);
    await storage.set(buildProposalKey('PAY-12'), newerLatestProposal);

    let jiraCalled = false;
    const mockRequestJira = async () => {
      jiraCalled = true;
      return { ok: true, status: 201, json: async () => ({ id: '501' }) };
    };

    await assert.rejects(
      () =>
        applyApprovedChanges(
          {
            issueKey: 'PAY-12',
            runId: 'run-a',
            proposalId: 'prop-r-a',
            proposalHash: 'hash-stale-9999',
            approvedIds: ['act-1'],
          },
          mockRequestJira,
          testRoute,
          { storage }
        ),
      /Proposal hash mismatch/
    );
    assert.equal(jiraCalled, false);

    const applied = await applyApprovedChanges(
      {
        issueKey: 'PAY-12',
        runId: 'run-a',
        proposalId: 'prop-r-a',
        proposalHash: 'hash-expected-01',
        approvedIds: ['act-1'],
      },
      mockRequestJira,
      testRoute,
      { storage }
    );
    assert.equal(applied.appliedCount, 1);
    assert.equal(storage.store.get(buildRunProposalKey('PAY-12', 'run-a')).status, 'applied');
    // Newer run-b latest proposal must remain untouched!
    assert.deepEqual(storage.store.get(buildProposalKey('PAY-12')), newerLatestProposal);
  });

  it('cancelAnalysisRun cancels awaiting_agent runs and leaves terminal runs unchanged', async () => {
    const storage = createMemoryStorage();
    const awaitingRun = createRunRecord({
      runId: 'run-awaiting-1',
      issueKey: 'PAY-12',
      startedAt: new Date(1700000000000).toISOString(),
      status: 'awaiting_agent',
      stage: 'analyzing',
      source: 'rovo',
      relatedIssues: [{ key: 'PAY-15', summary: 'Auth client', source: 'link', relevance: 'High' }],
    });
    await saveRunRecord(awaitingRun, { storage });

    const cancelled = await cancelAnalysisRun(
      { issueKey: 'PAY-12', runId: 'run-awaiting-1' },
      { storage, nowFn: () => 1700000010000 }
    );
    assert.equal(cancelled.runRecord.status, 'cancelled');
    assert.equal(cancelled.runRecord.stage, 'cancelled');
    assert.equal(cancelled.runRecord.finishedAt, new Date(1700000010000).toISOString());
    assert.equal(cancelled.runRecord.durationMs, 10000);
    assert.equal(cancelled.runRecord.relatedIssues.length, 1);
    assert.ok(cancelled.runRecord.events.some((e) => /Cancelled/.test(e.text)));

    for (const terminalStatus of ['done', 'report_ready', 'failed', 'cancelled']) {
      const terminalId = `run-terminal-${terminalStatus}`;
      await saveRunRecord(
        createRunRecord({
          runId: terminalId,
          issueKey: 'PAY-12',
          status: terminalStatus,
          stage: terminalStatus === 'cancelled' ? 'cancelled' : 'done',
        }),
        { storage }
      );
      const outcome = await cancelAnalysisRun(
        { issueKey: 'PAY-12', runId: terminalId },
        { storage, nowFn: () => 1700000020000 }
      );
      assert.equal(outcome.runRecord.status, terminalStatus);
      assert.equal(outcome.runRecord.events.length, 0);
    }
  });
});

describe('addRequirementLabel', () => {
  it('calls PUT /rest/api/3/issue/{issueKey} with the requirement label update payload', async () => {
    const requests = [];
    const mockRequestJira = async (path, options) => {
      requests.push({ path, options });
      return { ok: true, status: 204 };
    };

    const result = await addRequirementLabel('PAY-12', mockRequestJira, testRoute);

    assert.deepEqual(result, {
      key: 'PAY-12',
      label: 'requirement',
      added: true,
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/rest/api/3/issue/PAY-12');
    assert.equal(requests[0].options.method, 'PUT');
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      update: {
        labels: [{ add: 'requirement' }],
      },
    });
  });

  it('throws a descriptive error when Jira returns a non-ok status', async () => {
    const mockRequestJira = async () => ({
      ok: false,
      status: 403,
      text: async () => 'Forbidden',
    });

    await assert.rejects(
      () => addRequirementLabel('PAY-12', mockRequestJira, testRoute),
      /Jira API error \(403\): Forbidden/
    );
  });
});
