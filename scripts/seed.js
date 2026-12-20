/**
 * Idempotent demo data seed and reset script for ContextLedger.
 *
 * Uses Node.js built-ins only (fetch, node:fs, node:path, node:readline, node:url)
 * so no extra npm dependencies are required.
 *
 * Modes:
 *   node scripts/seed.js --check   (default) Read-only inspection of Jira & Confluence.
 *   node scripts/seed.js --apply   Creates missing seeded issues, links, and pages after "yes".
 *   node scripts/seed.js --reset   Deletes ONLY ctx-seed items in the configured project/space after "yes".
 *
 * Required environment variables:
 *   ATLASSIAN_SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN, JIRA_PROJECT_KEY, CONFLUENCE_SPACE_KEY
 *
 * Security:
 *   - Never prints ATLASSIAN_API_TOKEN, Authorization headers, or secrets.
 *   - Never writes credentials to disk.
 *   - Requires exact "yes" confirmation before any write or delete.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SEED_LABEL = 'ctx-seed';
export const REQUIREMENT_LABEL = 'requirement';
export const DECISION_LABEL = 'decision';
export const MARKER_PREFIX = 'ctx-seed-';
export const DEFAULT_DEMO_ISSUE_KEY = 'PAY-12';

export const REQUIRED_ENV_VARS = Object.freeze([
  'ATLASSIAN_SITE',
  'ATLASSIAN_EMAIL',
  'ATLASSIAN_API_TOKEN',
  'JIRA_PROJECT_KEY',
  'CONFLUENCE_SPACE_KEY',
]);

/**
 * Synthetic seed dataset matching document/DESIGN.md:
 * - 15 Jira issues: 1 requirement, 3 truly affected (linked), 2 distractors (unlinked), 9 unrelated (unlinked)
 * - 5 Confluence pages: 1 decision (labeled "decision"), 1 API spec, 1 outdated security guide, 2 unrelated
 */
export const FIXTURES = Object.freeze({
  issues: Object.freeze([
    {
      id: 'req-1',
      role: 'requirement',
      issueTypePreference: ['Story', 'Task'],
      summary: 'Authenticate with JWT',
      description:
        'All Payments Platform API requests must authenticate with JWT bearer tokens signed by our internal auth service. Access tokens expire after 15 minutes and include userId, role, and tenantId claims.',
      labels: [REQUIREMENT_LABEL, SEED_LABEL, 'ctx-seed-req-1'],
      linkToRequirement: false,
    },
    {
      id: 'aff-1',
      role: 'affected',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Update JWT token verification middleware',
      description:
        'Our Express API gateway middleware decodes and verifies JWT signatures using HS256/RS256 shared secrets before routing payment requests. Changing how API tokens are issued requires updating verification and claim parsing.',
      labels: [SEED_LABEL, 'ctx-seed-aff-1'],
      linkToRequirement: true,
    },
    {
      id: 'aff-2',
      role: 'affected',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Refresh JWT tokens in mobile SDK client',
      description:
        'The mobile Payments SDK stores the JWT access token and silently refreshes expired JWT tokens on HTTP 401 responses. Any shift away from internal JWT issuance changes the SDK refresh handshake and retry interceptor.',
      labels: [SEED_LABEL, 'ctx-seed-aff-2'],
      linkToRequirement: true,
    },
    {
      id: 'aff-3',
      role: 'affected',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Migrate API gateway JWT authorizer rules',
      description:
        'Gateway authorizer rules validate JWT issuer, audience, and bearer token expiration claims for checkout and refund endpoints. Update authorizer configuration when the authentication token protocol changes.',
      labels: [SEED_LABEL, 'ctx-seed-aff-3'],
      linkToRequirement: true,
    },
    {
      id: 'dis-1',
      role: 'distractor',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Localize MFA enrollment authentication email',
      description:
        'Translate the transactional email template sent when a customer enables SMS or TOTP multi-factor authentication. Copy-only update handled by the notification service; does not touch API bearer tokens.',
      labels: [SEED_LABEL, 'ctx-seed-dis-1'],
      linkToRequirement: false,
    },
    {
      id: 'dis-2',
      role: 'distractor',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Adjust SSO login button color on authentication screen',
      description:
        'Update button contrast and spacing for the enterprise SSO button on the web authentication screen to meet accessibility guidelines. Pure CSS styling change with no backend protocol impact.',
      labels: [SEED_LABEL, 'ctx-seed-dis-2'],
      linkToRequirement: false,
    },
    {
      id: 'unr-1',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Add PDF footer totals to monthly invoices',
      description:
        'Render subtotal, tax, and net amount due lines at the bottom of generated monthly merchant invoice PDFs.',
      labels: [SEED_LABEL, 'ctx-seed-unr-1'],
      linkToRequirement: false,
    },
    {
      id: 'unr-2',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Fix UTF-8 encoding in settlement CSV export',
      description:
        'Add a byte-order mark and properly escape commas in merchant names when exporting settlement batches to CSV.',
      labels: [SEED_LABEL, 'ctx-seed-unr-2'],
      linkToRequirement: false,
    },
    {
      id: 'unr-3',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Tune exponential backoff for payout webhooks',
      description:
        'Cap webhook delivery retry intervals at 30 minutes and emit a metric when a merchant endpoint exceeds five consecutive failures.',
      labels: [SEED_LABEL, 'ctx-seed-unr-3'],
      linkToRequirement: false,
    },
    {
      id: 'unr-4',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Cache currency exchange rates for 5 minutes',
      description:
        'Reduce redundant calls to the FX rate provider by caching quote responses in Redis with a five-minute TTL.',
      labels: [SEED_LABEL, 'ctx-seed-unr-4'],
      linkToRequirement: false,
    },
    {
      id: 'unr-5',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Build merchant payout summary dashboard widget',
      description:
        'Show pending, settled, and failed payout counts for the last 30 days on the internal operations dashboard.',
      labels: [SEED_LABEL, 'ctx-seed-unr-5'],
      linkToRequirement: false,
    },
    {
      id: 'unr-6',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Include VAT breakdown in refund receipt emails',
      description:
        'Update the refund receipt generator to display itemized VAT lines for EU merchants.',
      labels: [SEED_LABEL, 'ctx-seed-unr-6'],
      linkToRequirement: false,
    },
    {
      id: 'unr-7',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Alert finance channel on high chargeback spike',
      description:
        'Send a Slack alert whenever a merchant crosses a 1.5% rolling seven-day chargeback ratio.',
      labels: [SEED_LABEL, 'ctx-seed-unr-7'],
      linkToRequirement: false,
    },
    {
      id: 'unr-8',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Archive ledger reconciliation snapshots after 90 days',
      description:
        'Move completed nightly reconciliation JSON files to cold storage to keep the primary bucket under budget.',
      labels: [SEED_LABEL, 'ctx-seed-unr-8'],
      linkToRequirement: false,
    },
    {
      id: 'unr-9',
      role: 'unrelated',
      issueTypePreference: ['Task', 'Story'],
      summary: 'Add timezone selector to scheduled billing reports',
      description:
        'Allow finance analysts to pick an IANA timezone when scheduling automated weekly billing exports.',
      labels: [SEED_LABEL, 'ctx-seed-unr-9'],
      linkToRequirement: false,
    },
  ]),
  pages: Object.freeze([
    {
      id: 'page-decision-1',
      role: 'decision',
      title: 'ADR-001: API Authentication Using JWT',
      labels: [DECISION_LABEL, SEED_LABEL, 'ctx-seed-page-decision-1'],
      bodyHtml: [
        '<h2>Context</h2>',
        '<p>The Payments Platform needs stateless API authentication across gateway services and mobile clients.</p>',
        '<h2>Decision</h2>',
        '<p><strong>Use JWT</strong> (RS256/HS256 signed bearer tokens) issued by the internal authentication service with a 15-minute access token TTL and internal refresh endpoints.</p>',
        '<h2>Alternatives</h2>',
        '<ul><li>Server-side opaque sessions stored in Redis (rejected due to cross-region latency)</li><li>Full OAuth 2.0 authorization server (deferred until third-party partner access is required)</li></ul>',
        '<h2>Owner</h2>',
        '<p>Payments Platform Tech Lead</p>',
      ].join(''),
    },
    {
      id: 'page-api-1',
      role: 'apiSpec',
      title: 'Payments Platform API Specification',
      labels: [SEED_LABEL, 'ctx-seed-page-api-1'],
      bodyHtml: [
        '<h2>Authentication Header</h2>',
        '<p>All endpoints require <code>Authorization: Bearer &lt;jwt-token&gt;</code>. Gateways validate the JWT signature and extract <code>userId</code>, <code>role</code>, and <code>tenantId</code> claims before forwarding requests.</p>',
        '<h2>Core Endpoints</h2>',
        '<ul><li><code>POST /v1/payments</code> - create payment intent</li><li><code>POST /v1/refunds</code> - issue partial or full refund</li><li><code>POST /v1/auth/refresh</code> - exchange a refresh token for a new JWT access token</li></ul>',
      ].join(''),
    },
    {
      id: 'page-sec-1',
      role: 'outdated',
      title: 'Payments Security Guide: JWT Key Rotation',
      labels: [SEED_LABEL, 'ctx-seed-page-sec-1'],
      bodyHtml: [
        '<h2>Signing Key Rotation</h2>',
        '<p>Rotate internal JWT HS256/RS256 signing keys every 90 days. During rotation, gateway middleware accepts both the active and previous JWT public keys for 24 hours so mobile SDK tokens do not fail verification.</p>',
        '<h2>Storage Requirements</h2>',
        '<p>Store private JWT signing keys in the secrets manager and restrict read access to the auth service runtime role.</p>',
      ].join(''),
    },
    {
      id: 'page-unr-1',
      role: 'unrelated',
      title: 'New Engineer Onboarding Checklist',
      labels: [SEED_LABEL, 'ctx-seed-page-unr-1'],
      bodyHtml: [
        '<h2>First Week</h2>',
        '<ul><li>Request laptop accessories and local database sample dataset.</li><li>Join the #payments-eng and #payments-releases Slack channels.</li><li>Shadow one weekly incident triage rotation.</li></ul>',
      ].join(''),
    },
    {
      id: 'page-unr-2',
      role: 'unrelated',
      title: 'Payments Platform Release Calendar',
      labels: [SEED_LABEL, 'ctx-seed-page-unr-2'],
      bodyHtml: [
        '<h2>Quarterly Schedule</h2>',
        '<p>Standard production deployments run Tuesdays and Thursdays at 10:00 UTC. Holiday change freezes begin the second week of December and end on January 3.</p>',
      ].join(''),
    },
  ]),
});

/**
 * Redacts the API token from any string so secrets can never appear in logs or errors.
 */
export function redactSecret(value, secret) {
  const text = String(value ?? '');
  if (!secret) {
    return text;
  }
  return text.split(secret).join('[REDACTED]');
}

/**
 * Normalizes ATLASSIAN_SITE by trimming whitespace, ensuring a URL scheme,
 * and removing trailing slashes.
 */
export function normalizeSiteUrl(rawSite) {
  const trimmed = String(rawSite ?? '').trim();
  if (!trimmed) {
    return '';
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

/**
 * Reads and validates strictly the 5 required environment variables.
 * Throws an Error listing missing variable names without ever printing values.
 */
export function readConfigFromEnv(env = process.env) {
  const missing = REQUIRED_ENV_VARS.filter((name) => {
    const val = env?.[name];
    return typeof val !== 'string' || val.trim().length === 0;
  });

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return {
    site: normalizeSiteUrl(env.ATLASSIAN_SITE),
    email: env.ATLASSIAN_EMAIL.trim(),
    apiToken: env.ATLASSIAN_API_TOKEN.trim(),
    projectKey: env.JIRA_PROJECT_KEY.trim(),
    spaceKey: env.CONFLUENCE_SPACE_KEY.trim(),
  };
}

/**
 * Parses CLI mode flags. Defaults to "check" when no mode flag is passed.
 */
export function parseMode(argv = []) {
  const validFlags = new Set(['--check', '--apply', '--reset']);
  const matched = [];

  for (const arg of argv) {
    if (validFlags.has(arg)) {
      matched.push(arg.slice(2));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}". Use one of: --check, --apply, --reset.`);
    } else {
      throw new Error(`Unexpected argument "${arg}". Use one of: --check, --apply, --reset.`);
    }
  }

  if (matched.length === 0) {
    return 'check';
  }
  if (matched.length > 1) {
    throw new Error(`Specify only one mode flag (got: ${matched.map((m) => `--${m}`).join(', ')}).`);
  }
  return matched[0];
}

/**
 * Escapes double quotes and backslashes for safe Jira JQL / Confluence CQL quoted literals.
 */
export function escapeQueryLiteral(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Extracts the unique fixture marker label (ctx-seed-<id>) from a list of labels.
 */
export function extractFixtureIdFromLabels(labels = []) {
  if (!Array.isArray(labels)) {
    return null;
  }
  const knownIds = new Set([
    ...FIXTURES.issues.map((i) => i.id),
    ...FIXTURES.pages.map((p) => p.id),
  ]);
  for (const label of labels) {
    if (typeof label === 'string' && label.startsWith(MARKER_PREFIX)) {
      const candidate = label.slice(MARKER_PREFIX.length);
      if (knownIds.has(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Converts plain text into a minimal Atlassian Document Format (ADF) document
 * required by Jira Cloud REST API v3 when creating issues.
 */
export function textToAdf(text) {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: String(text ?? ''),
          },
        ],
      },
    ],
  };
}

/**
 * Computes the expected ground-truth answer key from the resolved fixture ID -> real ID maps.
 */
export function buildExpectedAnswers(issueMap, pageMap) {
  const requirementKey = issueMap['req-1'] ?? null;
  const affectedKeys = FIXTURES.issues
    .filter((i) => i.role === 'affected')
    .map((i) => issueMap[i.id])
    .filter(Boolean);
  const distractorKeys = FIXTURES.issues
    .filter((i) => i.role === 'distractor')
    .map((i) => issueMap[i.id])
    .filter(Boolean);
  const unrelatedIssueKeys = FIXTURES.issues
    .filter((i) => i.role === 'unrelated')
    .map((i) => issueMap[i.id])
    .filter(Boolean);

  const decisionPageId = pageMap['page-decision-1'] ?? null;
  const apiSpecPageId = pageMap['page-api-1'] ?? null;
  const outdatedPageIds = FIXTURES.pages
    .filter((p) => p.role === 'outdated')
    .map((p) => pageMap[p.id])
    .filter(Boolean);
  const unrelatedPageIds = FIXTURES.pages
    .filter((p) => p.role === 'unrelated')
    .map((p) => pageMap[p.id])
    .filter(Boolean);

  return {
    requirementKey,
    affectedKeys,
    distractorKeys,
    unrelatedIssueKeys,
    decisionPageId,
    apiSpecPageId,
    outdatedPageIds,
    unrelatedPageIds,
  };
}

/**
 * Creates a small Atlassian REST client wrapper using Basic auth (email + API token).
 * Never logs or exposes the Authorization header or token.
 */
export function createAtlassianClient(config, fetchFn = globalThis.fetch) {
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch is not available in this Node.js runtime.');
  }
  const encodedAuth = Buffer.from(`${config.email}:${config.apiToken}`).toString('base64');

  async function request(method, pathname, { body, allowNotFound = false } = {}) {
    const url = `${config.site}${pathname}`;
    const headers = {
      Accept: 'application/json',
      Authorization: `Basic ${encodedAuth}`,
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetchFn(url, init);
    if (allowNotFound && res.status === 404) {
      return { ok: false, status: 404, data: null };
    }

    const rawText = typeof res.text === 'function' ? await res.text() : '';
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = rawText;
      }
    }

    if (!res.ok) {
      const safeSnippet = redactSecret(
        typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data)?.slice(0, 200),
        config.apiToken,
      );
      throw new Error(`HTTP ${res.status} on ${method} ${pathname}: ${safeSnippet}`);
    }

    return { ok: true, status: res.status, data };
  }

  return { request };
}

/**
 * Fetches all Jira issues matching a JQL query using GET /rest/api/3/search/jql
 * (keeps --check strictly read-only GET requests).
 */
async function searchJiraIssues(client, jql, fields = 'summary,labels,issuelinks') {
  const issues = [];
  let nextPageToken = null;
  let startAt = 0;

  while (true) {
    const params = new URLSearchParams({
      jql,
      fields,
      maxResults: '100',
    });
    if (nextPageToken) {
      params.set('nextPageToken', nextPageToken);
    } else if (startAt > 0) {
      params.set('startAt', String(startAt));
    }

    const res = await client.request('GET', `/rest/api/3/search/jql?${params.toString()}`);
    const page = res.data || {};
    const batch = Array.isArray(page.issues) ? page.issues : [];
    issues.push(...batch);

    if (page.nextPageToken) {
      nextPageToken = page.nextPageToken;
      continue;
    }
    if (typeof page.total === 'number' && issues.length < page.total && batch.length > 0) {
      startAt += batch.length;
      continue;
    }
    break;
  }

  return issues;
}

/**
 * Fetches Confluence search results matching a CQL query via GET /wiki/rest/api/search.
 */
async function searchConfluencePages(client, cql) {
  const pages = [];
  let start = 0;
  const limit = 50;

  while (true) {
    const params = new URLSearchParams({
      cql,
      limit: String(limit),
      start: String(start),
    });
    const res = await client.request('GET', `/wiki/rest/api/search?${params.toString()}`);
    const results = Array.isArray(res.data?.results) ? res.data.results : [];

    for (const item of results) {
      const content = item?.content || item;
      const id = content?.id != null ? String(content.id) : null;
      const title = typeof content?.title === 'string' ? content.title : (typeof item?.title === 'string' ? item.title : '');
      const spaceKey =
        content?.space?.key ??
        item?.resultGlobalContainer?.displayUrl?.match(/\/spaces\/([^/]+)/)?.[1] ??
        null;
      if (id) {
        pages.push({ id, title, spaceKey });
      }
    }

    if (results.length < limit) {
      break;
    }
    start += limit;
  }

  return pages;
}

/**
 * Fetches global labels for a Confluence content item via v1 labels endpoint.
 */
async function getConfluencePageLabels(client, pageId) {
  const res = await client.request(
    'GET',
    `/wiki/rest/api/content/${encodeURIComponent(pageId)}/label`,
    { allowNotFound: true },
  );
  if (!res.ok) {
    return [];
  }
  const results = Array.isArray(res.data?.results) ? res.data.results : [];
  return results.map((entry) => entry?.name).filter((n) => typeof n === 'string');
}

/**
 * Looks up a Confluence space using v2 spaces endpoint (falling back to v1 if needed).
 */
async function getConfluenceSpace(client, spaceKey) {
  const params = new URLSearchParams({ keys: spaceKey });
  try {
    const res = await client.request('GET', `/wiki/api/v2/spaces?${params.toString()}`, {
      allowNotFound: true,
    });
    if (res.ok && Array.isArray(res.data?.results)) {
      const match = res.data.results.find((s) => s.key === spaceKey) || res.data.results[0];
      return match ? { id: String(match.id), key: match.key, name: match.name || match.key } : null;
    }
  } catch (err) {
    // Only fall back to v1 when v2 route is unsupported on older instances.
    if (!/HTTP (404|405|501)\b/.test(err.message)) {
      throw err;
    }
  }

  const v1 = await client.request(
    'GET',
    `/wiki/rest/api/space/${encodeURIComponent(spaceKey)}`,
    { allowNotFound: true },
  );
  if (!v1.ok || !v1.data) {
    return null;
  }
  return {
    id: v1.data.id != null ? String(v1.data.id) : null,
    key: v1.data.key || spaceKey,
    name: v1.data.name || spaceKey,
  };
}

/**
 * Looks up a Jira project and its available issue types.
 */
async function getJiraProject(client, projectKey) {
  const res = await client.request(
    'GET',
    `/rest/api/3/project/${encodeURIComponent(projectKey)}`,
    { allowNotFound: true },
  );
  if (!res.ok || !res.data) {
    return null;
  }
  return res.data;
}

/**
 * Picks an available non-subtask issue type name for creating a Jira issue.
 */
function pickIssueTypeName(project, preferences = ['Task', 'Story']) {
  const types = Array.isArray(project?.issueTypes) ? project.issueTypes : [];
  const standardTypes = types.filter((t) => !t.subtask && typeof t.name === 'string');
  for (const preferred of preferences) {
    const exact = standardTypes.find((t) => t.name.toLowerCase() === preferred.toLowerCase());
    if (exact) {
      return exact.name;
    }
  }
  if (standardTypes.length > 0) {
    return standardTypes[0].name;
  }
  return preferences[0] || 'Task';
}

/**
 * Picks a valid Jira issue link type name (prefers "Relates", then "Blocks").
 */
async function pickLinkTypeName(client) {
  try {
    const res = await client.request('GET', '/rest/api/3/issueLinkType', { allowNotFound: true });
    const types = Array.isArray(res.data?.issueLinkTypes) ? res.data.issueLinkTypes : [];
    const relates = types.find((t) => t.name?.toLowerCase() === 'relates');
    if (relates) {
      return relates.name;
    }
    const blocks = types.find((t) => t.name?.toLowerCase() === 'blocks');
    if (blocks) {
      return blocks.name;
    }
    if (types[0]?.name) {
      return types[0].name;
    }
  } catch {
    // Fall back to standard Jira "Relates" link type.
  }
  return 'Relates';
}

/**
 * Finds all existing seed Jira issues in the configured project.
 */
async function findExistingSeedIssues(client, projectKey) {
  const jql = `project = "${escapeQueryLiteral(projectKey)}" AND labels = "${SEED_LABEL}"`;
  const issues = await searchJiraIssues(client, jql, 'summary,labels,issuelinks');
  const byFixtureId = {};
  for (const issue of issues) {
    const labels = issue?.fields?.labels || [];
    const fixtureId = extractFixtureIdFromLabels(labels);
    if (fixtureId) {
      byFixtureId[fixtureId] = issue;
    }
  }
  return { issues, byFixtureId };
}

/**
 * Finds all existing seed Confluence pages in the configured space.
 */
async function findExistingSeedPages(client, spaceKey) {
  const cql = `type = page AND space = "${escapeQueryLiteral(spaceKey)}" AND label = "${SEED_LABEL}"`;
  const pages = await searchConfluencePages(client, cql);
  const byFixtureId = {};
  const enriched = [];

  for (const page of pages) {
    const labels = await getConfluencePageLabels(client, page.id);
    const fixtureId = extractFixtureIdFromLabels(labels);
    const entry = { ...page, spaceKey: page.spaceKey || spaceKey, labels, fixtureId };
    enriched.push(entry);
    if (fixtureId) {
      byFixtureId[fixtureId] = entry;
    }
  }
  return { pages: enriched, byFixtureId };
}

/**
 * Default interactive confirmation prompt requiring exact "yes" (case-insensitive, trimmed).
 */
export async function defaultConfirm(promptText) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await new Promise((resolve) => {
      rl.question(promptText, (input) => resolve(input));
    });
    return String(answer ?? '').trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * Executes --check mode (strictly read-only GET requests).
 */
async function runCheck(client, config, log) {
  const project = await getJiraProject(client, config.projectKey);
  const space = await getConfluenceSpace(client, config.spaceKey);

  let projectIssueCount = 0;
  let existingSeedIssues = [];
  let reqSeedKey = null;
  if (project) {
    const allIssues = await searchJiraIssues(
      client,
      `project = "${escapeQueryLiteral(config.projectKey)}"`,
      'summary,labels',
    );
    projectIssueCount = allIssues.length;
    existingSeedIssues = allIssues.filter((i) => (i?.fields?.labels || []).includes(SEED_LABEL));
    const reqIssue = allIssues.find((i) => (i?.fields?.labels || []).includes('ctx-seed-req-1'));
    if (reqIssue) {
      reqSeedKey = reqIssue.key;
    }
  }

  const pay12Res = await client.request(
    'GET',
    `/rest/api/3/issue/${encodeURIComponent(DEFAULT_DEMO_ISSUE_KEY)}?fields=summary,labels`,
    { allowNotFound: true },
  );
  const pay12Exists = pay12Res.ok && Boolean(pay12Res.data?.key);

  const decisionPages = await searchConfluencePages(
    client,
    `type = page AND label = "${DECISION_LABEL}"`,
  );

  let existingSeedPages = [];
  if (space) {
    const seedPages = await searchConfluencePages(
      client,
      `type = page AND space = "${escapeQueryLiteral(config.spaceKey)}" AND label = "${SEED_LABEL}"`,
    );
    existingSeedPages = seedPages;
  }

  log('=== ContextLedger Seed Check (read-only) ===');
  log(`Site: ${config.site}`);
  log(`Jira project "${config.projectKey}": ${project ? `EXISTS (${project.name || config.projectKey})` : 'MISSING'}`);
  if (project) {
    log(`Jira issues in "${config.projectKey}": ${projectIssueCount}`);
    log(`Seeded Jira issues labeled "${SEED_LABEL}": ${existingSeedIssues.length}`);
  }
  log(`${DEFAULT_DEMO_ISSUE_KEY} exists: ${pay12Exists ? `YES (${pay12Res.data.fields?.summary || ''})` : 'NO'}`);
  log(`Requirement seed issue (ctx-seed-req-1): ${reqSeedKey || 'NOT FOUND'}`);
  log(`Confluence space "${config.spaceKey}": ${space ? `EXISTS (${space.name || config.spaceKey})` : 'MISSING'}`);
  if (space) {
    log(`Seeded Confluence pages labeled "${SEED_LABEL}": ${existingSeedPages.length}`);
  }
  log(`Confluence pages labeled "${DECISION_LABEL}" (id | title | spaceKey): ${decisionPages.length}`);
  for (const page of decisionPages) {
    log(`  - ${page.id} | ${page.title} | ${page.spaceKey || 'unknown'}`);
  }

  return {
    mode: 'check',
    projectExists: Boolean(project),
    projectIssueCount,
    pay12Exists,
    reqSeedKey,
    spaceExists: Boolean(space),
    seedIssueCount: existingSeedIssues.length,
    seedPageCount: existingSeedPages.length,
    decisionPages,
  };
}

/**
 * Checks whether an issue already has a link pointing to targetKey.
 */
function hasLinkTo(issue, targetKey) {
  const links = issue?.fields?.issuelinks;
  if (!Array.isArray(links) || !targetKey) {
    return false;
  }
  return links.some(
    (link) => link?.inwardIssue?.key === targetKey || link?.outwardIssue?.key === targetKey,
  );
}

/**
 * Executes --apply mode: verifies targets, prints plan, confirms "yes",
 * creates missing fixtures idempotently, links the 3 affected issues to req-1,
 * and writes seed-map.json and seed-expected.json.
 */
async function runApply(client, config, { confirm, log, outputDir, nowFn }) {
  const project = await getJiraProject(client, config.projectKey);
  if (!project) {
    throw new Error(
      `Jira project "${config.projectKey}" does not exist. Create it manually in Jira before running --apply.`,
    );
  }
  const space = await getConfluenceSpace(client, config.spaceKey);
  if (!space) {
    throw new Error(
      `Confluence space "${config.spaceKey}" does not exist. Create it manually in Confluence before running --apply.`,
    );
  }
  if (!space.id) {
    throw new Error(
      `Confluence space "${config.spaceKey}" did not return a space ID required for page creation.`,
    );
  }

  const { byFixtureId: existingIssues } = await findExistingSeedIssues(client, config.projectKey);
  const { byFixtureId: existingPages } = await findExistingSeedPages(client, config.spaceKey);

  const issuesToCreate = FIXTURES.issues.filter((f) => !existingIssues[f.id]);
  const issuesToSkip = FIXTURES.issues.filter((f) => Boolean(existingIssues[f.id]));
  const pagesToCreate = FIXTURES.pages.filter((f) => !existingPages[f.id]);
  const pagesToSkip = FIXTURES.pages.filter((f) => Boolean(existingPages[f.id]));

  const reqExisting = existingIssues['req-1'];
  const linksToCreate = FIXTURES.issues
    .filter((f) => f.linkToRequirement)
    .filter((f) => !(reqExisting && existingIssues[f.id] && hasLinkTo(reqExisting, existingIssues[f.id].key)));

  log('=== ContextLedger Seed Apply Plan ===');
  log(`Jira project: ${config.projectKey} | Confluence space: ${config.spaceKey}`);
  log(`Jira issues to create: ${issuesToCreate.length} | skip (already seeded): ${issuesToSkip.length}`);
  for (const item of issuesToCreate) {
    log(`  + [issue] ${item.id} (${item.role}): ${item.summary}`);
  }
  for (const item of issuesToSkip) {
    log(`  = [issue] ${item.id} -> ${existingIssues[item.id].key} (skip)`);
  }
  log(`Issue links to create (affected -> req-1): ${linksToCreate.length}`);
  log(`Confluence pages to create: ${pagesToCreate.length} | skip (already seeded): ${pagesToSkip.length}`);
  for (const page of pagesToCreate) {
    log(`  + [page] ${page.id} (${page.role}): ${page.title}`);
  }
  for (const page of pagesToSkip) {
    log(`  = [page] ${page.id} -> ${existingPages[page.id].id} (skip)`);
  }

  const confirmed = await confirm('Type "yes" to apply this seed plan: ');
  if (!confirmed) {
    log('Aborted by user. No changes were made.');
    return { mode: 'apply', aborted: true };
  }

  const issueMap = {};
  for (const item of issuesToSkip) {
    issueMap[item.id] = existingIssues[item.id].key;
  }

  for (const item of issuesToCreate) {
    const issueTypeName = pickIssueTypeName(project, item.issueTypePreference);
    const created = await client.request('POST', '/rest/api/3/issue', {
      body: {
        fields: {
          project: { key: config.projectKey },
          issuetype: { name: issueTypeName },
          summary: item.summary,
          description: textToAdf(item.description),
          labels: [...item.labels],
        },
      },
    });
    const realKey = created.data?.key;
    if (!realKey) {
      throw new Error(`Jira did not return an issue key when creating fixture ${item.id}.`);
    }
    issueMap[item.id] = realKey;
    log(`Created issue ${item.id} -> ${realKey}`);
  }

  const linkTypeName = linksToCreate.length > 0 ? await pickLinkTypeName(client) : null;
  const reqKey = issueMap['req-1'];
  for (const item of linksToCreate) {
    const affectedKey = issueMap[item.id];
    await client.request('POST', '/rest/api/3/issueLink', {
      body: {
        type: { name: linkTypeName },
        inwardIssue: { key: affectedKey },
        outwardIssue: { key: reqKey },
      },
    });
    log(`Linked ${affectedKey} -> ${reqKey} (${linkTypeName})`);
  }

  const pageMap = {};
  for (const page of pagesToSkip) {
    pageMap[page.id] = existingPages[page.id].id;
  }

  for (const page of pagesToCreate) {
    const created = await client.request('POST', '/wiki/api/v2/pages', {
      body: {
        spaceId: space.id,
        status: 'current',
        title: page.title,
        body: {
          representation: 'storage',
          value: page.bodyHtml,
        },
      },
    });
    const realPageId = created.data?.id != null ? String(created.data.id) : null;
    if (!realPageId) {
      throw new Error(`Confluence did not return a page ID when creating fixture ${page.id}.`);
    }
    await client.request(
      'POST',
      `/wiki/rest/api/content/${encodeURIComponent(realPageId)}/label`,
      {
        body: page.labels.map((name) => ({ prefix: 'global', name })),
      },
    );
    pageMap[page.id] = realPageId;
    log(`Created page ${page.id} -> ${realPageId} (${page.title})`);
  }

  const seedMap = {
    projectKey: config.projectKey,
    spaceKey: config.spaceKey,
    generatedAt: nowFn().toISOString(),
    issues: issueMap,
    pages: pageMap,
  };
  const expected = buildExpectedAnswers(issueMap, pageMap);

  fs.mkdirSync(outputDir, { recursive: true });
  const seedMapPath = path.join(outputDir, 'seed-map.json');
  const seedExpectedPath = path.join(outputDir, 'seed-expected.json');
  fs.writeFileSync(seedMapPath, `${JSON.stringify(seedMap, null, 2)}\n`, 'utf8');
  fs.writeFileSync(seedExpectedPath, `${JSON.stringify(expected, null, 2)}\n`, 'utf8');

  log('=== Seed Complete ===');
  log(`Wrote ${seedMapPath}`);
  log(`Wrote ${seedExpectedPath}`);
  log(`Requirement issue: ${expected.requirementKey}`);
  log(`Affected issues: ${expected.affectedKeys.join(', ')}`);
  log(`Distractor issues (unlinked): ${expected.distractorKeys.join(', ')}`);
  log(`Decision page ID: ${expected.decisionPageId}`);
  log(`API spec page ID: ${expected.apiSpecPageId}`);
  log(`Outdated page IDs: ${expected.outdatedPageIds.join(', ')}`);
  log(`Unrelated page IDs: ${expected.unrelatedPageIds.join(', ')}`);

  return {
    mode: 'apply',
    aborted: false,
    seedMap,
    expected,
    createdIssuesCount: issuesToCreate.length,
    skippedIssuesCount: issuesToSkip.length,
    createdPagesCount: pagesToCreate.length,
    skippedPagesCount: pagesToSkip.length,
    createdLinksCount: linksToCreate.length,
  };
}

/**
 * Executes --reset mode: finds ONLY items labeled "ctx-seed" in the configured
 * project and space, confirms "yes", and deletes only those items.
 */
async function runReset(client, config, { confirm, log }) {
  const { issues } = await findExistingSeedIssues(client, config.projectKey);
  const { pages } = await findExistingSeedPages(client, config.spaceKey);

  // Defensive filter: double-check the ctx-seed label before ever adding an item to the delete plan.
  const issuesToDelete = issues.filter((i) => (i?.fields?.labels || []).includes(SEED_LABEL));
  const pagesToDelete = pages.filter((p) => (p?.labels || []).includes(SEED_LABEL));

  log('=== ContextLedger Seed Reset Plan ===');
  log(`Jira issues to DELETE in "${config.projectKey}" (label "${SEED_LABEL}" only): ${issuesToDelete.length}`);
  for (const issue of issuesToDelete) {
    log(`  - [issue] ${issue.key}: ${issue.fields?.summary || ''}`);
  }
  log(`Confluence pages to DELETE in "${config.spaceKey}" (label "${SEED_LABEL}" only): ${pagesToDelete.length}`);
  for (const page of pagesToDelete) {
    log(`  - [page] ${page.id}: ${page.title}`);
  }

  if (issuesToDelete.length === 0 && pagesToDelete.length === 0) {
    log('Nothing to delete.');
    return { mode: 'reset', aborted: false, deletedIssuesCount: 0, deletedPagesCount: 0 };
  }

  const confirmed = await confirm('Type "yes" to permanently delete ONLY the items listed above: ');
  if (!confirmed) {
    log('Aborted by user. No items were deleted.');
    return { mode: 'reset', aborted: true, deletedIssuesCount: 0, deletedPagesCount: 0 };
  }

  for (const issue of issuesToDelete) {
    await client.request('DELETE', `/rest/api/3/issue/${encodeURIComponent(issue.key)}`);
    log(`Deleted issue ${issue.key}`);
  }

  for (const page of pagesToDelete) {
    await client.request('DELETE', `/wiki/api/v2/pages/${encodeURIComponent(page.id)}`);
    log(`Deleted page ${page.id}`);
  }

  log('=== Reset Complete ===');
  return {
    mode: 'reset',
    aborted: false,
    deletedIssuesCount: issuesToDelete.length,
    deletedPagesCount: pagesToDelete.length,
  };
}

/**
 * Main entry point exported for testing with injectable env, fetch, confirm, log, and outputDir.
 */
export async function runSeed({
  argv = process.argv.slice(2),
  env = process.env,
  fetchFn = globalThis.fetch,
  confirm = defaultConfirm,
  log = (msg) => console.log(msg),
  outputDir = path.dirname(fileURLToPath(import.meta.url)),
  nowFn = () => new Date(),
} = {}) {
  const mode = parseMode(argv);
  const config = readConfigFromEnv(env);
  const client = createAtlassianClient(config, fetchFn);

  try {
    if (mode === 'check') {
      return await runCheck(client, config, log);
    }
    if (mode === 'apply') {
      return await runApply(client, config, { confirm, log, outputDir, nowFn });
    }
    return await runReset(client, config, { confirm, log });
  } catch (err) {
    throw new Error(redactSecret(err?.message || String(err), config.apiToken));
  }
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  runSeed().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  });
}
