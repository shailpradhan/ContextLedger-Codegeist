import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addRequirementLabel,
  extractAdfText,
  extractSearchTerms,
  findRelatedIssues,
} from '../src/services/jiraIssues.js';

/**
 * Simple route tag stub for unit tests so we can inspect the generated path string
 * without needing Forge's runtime environment.
 */
function testRoute(strings, ...values) {
  return strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), '');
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

describe('extractSearchTerms', () => {
  it('prioritizes quoted phrases, technical tokens, and summary terms while capping at 5', () => {
    const terms = extractSearchTerms(
      'Authenticate with "session timeout" using JWT and OAuth2 via v2-api gateway',
      5
    );

    assert.equal(terms.length, 5);
    assert.deepEqual(terms, [
      { term: 'session timeout', reason: 'Quoted phrase' },
      { term: 'JWT', reason: 'Acronym' },
      { term: 'OAuth2', reason: 'Token with digits' },
      { term: 'v2-api', reason: 'Token with hyphen' },
      { term: 'authenticate', reason: 'Summary term' },
    ]);
  });

  it('classifies mixed-case names as technical tokens', () => {
    const terms = extractSearchTerms('Integrate GraphQL gateway', 5);
    assert.deepEqual(terms, [
      { term: 'GraphQL', reason: 'Mixed-case name' },
      { term: 'integrate', reason: 'Summary term' },
      { term: 'gateway', reason: 'Summary term' },
    ]);
  });

  it('prioritizes diff terms (added and removed) ahead of quoted phrases and other terms', () => {
    const previousText = 'Authenticate with "session timeout" using SAML tokens';
    const currentText = 'Authenticate with "session timeout" using JWT tokens';

    const terms = extractSearchTerms(currentText, 5, previousText);

    assert.deepEqual(terms, [
      { term: 'JWT', reason: 'Added in updated requirement' },
      { term: 'SAML', reason: 'Removed from previous requirement' },
      { term: 'session timeout', reason: 'Quoted phrase' },
      { term: 'authenticate', reason: 'Summary term' },
      { term: 'session', reason: 'Summary term' },
    ]);
  });

  it('down-weights generic words when at least 2 non-generic terms exist', () => {
    const terms = extractSearchTerms(
      'Create new add update fix change issue system service request for OAuth and JWT',
      5
    );

    assert.deepEqual(terms, [
      { term: 'OAuth', reason: 'Mixed-case name' },
      { term: 'JWT', reason: 'Acronym' },
    ]);
  });

  it('falls back to generic words only when fewer than 2 non-generic terms exist', () => {
    const terms = extractSearchTerms(
      'Create new update request for OAuth',
      5
    );

    assert.deepEqual(terms, [
      { term: 'OAuth', reason: 'Mixed-case name' },
      { term: 'create', reason: 'Summary term (generic fallback)' },
      { term: 'new', reason: 'Summary term (generic fallback)' },
      { term: 'update', reason: 'Summary term (generic fallback)' },
      { term: 'request', reason: 'Summary term (generic fallback)' },
    ]);
  });
});

describe('findRelatedIssues', () => {
  it('merges linked issues and JQL matches with explicit relation direction and whyMatched snippets', async () => {
    const requests = [];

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

    const result = await findRelatedIssues('PAY-12', mockRequestJira, testRoute);

    assert.equal(result.issue.key, 'PAY-12');
    assert.equal(result.issue.hasRequirementLabel, true);
    assert.deepEqual(result.searchTerms, [
      { term: 'OAuth', reason: 'Mixed-case name' },
      { term: 'JWT', reason: 'Acronym' },
      { term: 'authenticate', reason: 'Summary term' },
      { term: 'migrate', reason: 'Description term' },
      { term: 'gateway', reason: 'Description term' },
    ]);

    // Verify PAY-15 is merged as 'both' (outward), PAY-18 as 'link' (inward),
    // and PAY-22 / PAY-25 as 'jql' with whyMatched snippets.
    assert.deepEqual(
      result.relatedIssues.map((item) => ({
        key: item.key,
        source: item.source,
        relation: item.relation,
        direction: item.direction,
        whyMatched: item.whyMatched,
      })),
      [
        {
          key: 'PAY-15',
          source: 'both',
          relation: 'PAY-12 blocks',
          direction: 'outward',
          whyMatched: 'Linked (PAY-12 blocks) + Matched "OAuth" in summary: "Update OAuth token validator"',
        },
        {
          key: 'PAY-18',
          source: 'link',
          relation: 'PAY-12 is blocked by',
          direction: 'inward',
          whyMatched: 'Linked: PAY-12 is blocked by',
        },
        {
          key: 'PAY-22',
          source: 'jql',
          relation: 'Keyword match',
          direction: null,
          whyMatched: 'Matched "JWT", "gateway" in summary: "API gateway JWT middleware"',
        },
        {
          key: 'PAY-25',
          source: 'jql',
          relation: 'Keyword match',
          direction: null,
          whyMatched: 'Matched "JWT" in description: "Ensure JWT tokens expire cleanly."',
        },
      ]
    );

    // Verify JQL search is scoped to the current project and requests description.
    const jqlBody = JSON.parse(requests[1].options.body);
    assert.match(jqlBody.jql, /^project = "PAY" AND key != "PAY-12"/);
    assert.ok(jqlBody.fields.includes('description'));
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
