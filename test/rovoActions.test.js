import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CONTEXT_BYTES,
  MAX_ITEMS,
  MAX_PROPOSALS,
  buildRunProposalKey,
  buildRunRefKey,
  computeProposalHash,
  getImpactContext,
  mapRovoProposalType,
  normalizeRovoProposalsForExecutor,
  submitImpactReport,
  truncateContextPayload,
  validateReportSchema,
  verifyCitationLive,
  verifyQuoteMatch,
} from '../src/rovoActions.js';

/**
 * In-memory Forge KVS stub for testing default `runref:` lookup and
 * `proposal:<issueKey>:<runId>` isolation without touching real storage.
 */
function makeMemoryStorage(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  return {
    store,
    get: async (key) => (store.has(key) ? store.get(key) : null),
    set: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
  };
}

/**
 * Minimal fake `@forge/api` `route` tag helper for unit tests.
 */
function fakeRoute(strings, ...values) {
  let path = '';
  for (let i = 0; i < strings.length; i += 1) {
    path += strings[i];
    if (i < values.length) {
      path += encodeURIComponent(String(values[i]));
    }
  }
  return { value: path };
}

/**
 * Builds a realistic sample run record with both Jira issue and Confluence page candidates.
 */
function makeSampleRun(overrides = {}) {
  return {
    runId: 'r-0001',
    issueKey: 'PAY-12',
    createdBy: 'acct-owner-1',
    startedAt: '2026-12-20T07:00:00.000Z',
    agentRequestedAt: '2026-12-20T07:00:05.000Z',
    issueSnapshot: {
      summary: 'Migrate auth from JWT to OAuth',
      projectKey: 'PAY',
    },
    inputs: {
      oldText: 'Use JWT tokens for checkout sessions',
      newText: 'Use OAuth 2.0 tokens for checkout sessions',
    },
    retrieved: {
      issues: [
        {
          key: 'PAY-14',
          summary: 'Checkout session middleware',
          status: 'In Progress',
          relation: 'Blocks',
          matchedTerms: ['jwt', 'session'],
          text: 'Checkout session middleware validates incoming JWT tokens on every API call.',
        },
        {
          key: 'PAY-19',
          summary: 'Billing webhook retry job',
          status: 'To Do',
          relation: 'jql',
          matchedTerms: ['token'],
          text: 'Retries webhook delivery when token refresh temporarily fails.',
        },
      ],
      pages: [
        {
          id: '12345',
          title: 'ADR-004: JWT Session Strategy',
          spaceKey: 'ARCH',
          isDecision: true,
          matchedTerms: ['jwt'],
          excerpt: 'Decision: All payment services must issue signed JWT tokens with 15m TTL.',
        },
        {
          id: '67890',
          title: 'Security Integration Guide',
          spaceKey: 'SEC',
          isDecision: false,
          matchedTerms: ['jwt', 'oauth'],
          excerpt: 'Current guide explains how clients attach JWT bearer headers.',
        },
      ],
    },
    events: [],
    ...overrides,
  };
}

/**
 * Builds a valid §3.5 report payload matching `makeSampleRun()`.
 */
function makeValidReport(overrides = {}) {
  return {
    summary: 'Migrating PAY-12 from JWT to OAuth impacts PAY-14 and invalidates ADR-004.',
    items: [
      {
        id: 'i1',
        citationId: 'issue:PAY-14',
        classification: 'affected',
        reason: 'Middleware directly validates JWT tokens.',
        quote: 'validates incoming JWT tokens',
      },
      {
        id: 'i2',
        citationId: 'issue:PAY-19',
        classification: 'possibly_affected',
        reason: 'Mentions token refresh during webhook retries.',
        quote: 'token refresh temporarily fails',
      },
    ],
    outdatedDocs: [
      {
        citationId: 'page:67890',
        reason: 'Documents JWT bearer headers.',
        quote: 'attach JWT bearer headers',
      },
    ],
    conflictingDecisions: [
      {
        citationId: 'page:12345',
        reason: 'Requires signed JWT tokens.',
        quote: 'issue signed JWT tokens with 15m TTL',
      },
    ],
    proposals: [
      {
        id: 'p1',
        type: 'add_comment',
        targets: ['PAY-14'],
        text: 'Please review JWT validation logic for OAuth migration.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
      {
        id: 'p2',
        type: 'update_description',
        targets: ['PAY-12'],
        text: 'Updated scope to note impact on PAY-14 and ADR-004.',
        evidenceIds: ['i1'],
        risk: 'low', // Intentionally low — must be overridden to high.
      },
    ],
    thinEvidence: false,
    ...overrides,
  };
}

test('validateReportSchema accepts a valid report and forces update_description risk to high', () => {
  const result = validateReportSchema(makeValidReport());
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  const descProposal = result.normalized.proposals.find((p) => p.type === 'update_description');
  assert.equal(descProposal.risk, 'high');
});

test('validateReportSchema rejects length limits, item/proposal caps, and bad field types', () => {
  const badSummary = validateReportSchema(makeValidReport({ summary: 'x'.repeat(501) }));
  assert.equal(badSummary.valid, false);
  assert.match(badSummary.errors.join(' '), /summary exceeds 500/);

  const tooManyItems = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({
    id: `i${i + 1}`,
    citationId: 'issue:PAY-14',
    classification: 'affected',
    reason: 'r',
    quote: 'q',
  }));
  const badItems = validateReportSchema(makeValidReport({ items: tooManyItems }));
  assert.equal(badItems.valid, false);
  assert.match(badItems.errors.join(' '), /items exceeds cap of 20/);

  const tooManyProposals = Array.from({ length: MAX_PROPOSALS + 1 }, (_, i) => ({
    id: `p${i + 1}`,
    type: 'add_comment',
    targets: ['PAY-14'],
    text: 'hi',
    evidenceIds: ['i1'],
    risk: 'low',
  }));
  const badProposals = validateReportSchema(makeValidReport({ proposals: tooManyProposals }));
  assert.equal(badProposals.valid, false);
  assert.match(badProposals.errors.join(' '), /proposals exceeds cap of 10/);

  const badThin = validateReportSchema(makeValidReport({ thinEvidence: 'false' }));
  assert.equal(badThin.valid, false);
  assert.match(badThin.errors.join(' '), /thinEvidence must be a boolean/);

  const badReason = validateReportSchema(
    makeValidReport({
      items: [
        {
          id: 'i1',
          citationId: 'issue:PAY-14',
          classification: 'affected',
          reason: 'r'.repeat(301),
          quote: 'validates',
        },
      ],
    })
  );
  assert.equal(badReason.valid, false);
  assert.match(badReason.errors.join(' '), /reason exceeds 300/);

  const badText = validateReportSchema(
    makeValidReport({
      proposals: [
        {
          id: 'p1',
          type: 'add_comment',
          targets: ['PAY-14'],
          text: 't'.repeat(1001),
          evidenceIds: ['i1'],
          risk: 'low',
        },
      ],
    })
  );
  assert.equal(badText.valid, false);
  assert.match(badText.errors.join(' '), /text exceeds 1000/);
});

test('verifyQuoteMatch is case-insensitive, collapses whitespace, and rejects >200 chars', () => {
  const candidate = 'Checkout   middleware\nvalidates Incoming   JWT tokens on every call.';
  assert.equal(verifyQuoteMatch('validates incoming jwt   tokens', candidate), true);
  assert.equal(verifyQuoteMatch('missing phrase', candidate), false);
  assert.equal(verifyQuoteMatch('', candidate), false);
  assert.equal(verifyQuoteMatch('a'.repeat(201), 'a'.repeat(300)), false);
  assert.equal(verifyQuoteMatch('a'.repeat(200), 'a'.repeat(200)), true);
});

test('getImpactContext and submitImpactReport return exact error for missing run', async () => {
  const deps = { loadRunById: async () => null };
  const expected = 'Run not found. Ask the user to start a new analysis from the panel.';

  const ctxMsg = await getImpactContext({ runId: 'r-missing' }, { accountId: 'acct-1' }, deps);
  assert.equal(ctxMsg, expected);

  const subMsg = await submitImpactReport(
    { runId: 'r-missing', reportJson: '{}' },
    { accountId: 'acct-1' },
    deps
  );
  assert.equal(subMsg, expected);
});

test('getImpactContext and submitImpactReport enforce run ownership', async () => {
  const run = makeSampleRun({ createdBy: 'acct-owner-1' });
  const deps = { loadRunById: async () => run };

  assert.equal(
    await getImpactContext({ runId: 'r-0001' }, { accountId: 'acct-other' }, deps),
    'This run belongs to another user.'
  );
  assert.equal(
    await submitImpactReport(
      { runId: 'r-0001', reportJson: JSON.stringify(makeValidReport()) },
      { accountId: 'acct-other' },
      deps
    ),
    'This run belongs to another user.'
  );
  assert.equal(
    await getImpactContext({ runId: 'r-0001' }, {}, deps),
    'This run belongs to another user.'
  );

  // Accept caller accountId from Forge Rovo context.principal.accountId.
  const viaPrincipal = await getImpactContext(
    { runId: 'r-0001' },
    { principal: { accountId: 'acct-owner-1' } },
    deps
  );
  assert.equal(JSON.parse(viaPrincipal).runId, 'r-0001');

  // Reject mismatch from context.principal.accountId.
  assert.equal(
    await getImpactContext(
      { runId: 'r-0001' },
      { principal: { accountId: 'acct-other' } },
      deps
    ),
    'This run belongs to another user.'
  );

  // Accept caller accountId from payload.context.accountId.
  const viaPayloadContext = await getImpactContext(
    { runId: 'r-0001', context: { accountId: 'acct-owner-1' } },
    {},
    deps
  );
  assert.equal(JSON.parse(viaPayloadContext).runId, 'r-0001');

  // Reject mismatch from payload.context.accountId.
  assert.equal(
    await submitImpactReport(
      {
        runId: 'r-0001',
        context: { accountId: 'acct-other' },
        reportJson: JSON.stringify(makeValidReport()),
      },
      {},
      deps
    ),
    'This run belongs to another user.'
  );
});

test('submitImpactReport rejects cancelled runs without saving or overwriting', async () => {
  const run = makeSampleRun({ status: 'cancelled' });
  let saveCalled = false;

  const message = await submitImpactReport(
    { runId: 'r-0001', reportJson: JSON.stringify(makeValidReport()) },
    { accountId: 'acct-owner-1' },
    {
      loadRunById: async () => run,
      saveReport: async () => {
        saveCalled = true;
      },
    }
  );

  assert.equal(message, 'This run was cancelled by the user.');
  assert.equal(saveCalled, false);
});

test('submitImpactReport returns parse error and schema hint for invalid JSON', async () => {
  const run = makeSampleRun();
  const message = await submitImpactReport(
    { runId: 'r-0001', reportJson: '{not valid json' },
    { accountId: 'acct-owner-1' },
    { loadRunById: async () => run }
  );
  assert.match(message, /Invalid JSON:/);
  assert.match(message, /Expected JSON:/);
});

test('submitImpactReport drops invalid citations and tracks exact total/valid/snippetValid/dropped counts', async () => {
  const run = makeSampleRun();
  let savedRun = null;
  let savedProposal = null;

  const report = makeValidReport({
    items: [
      {
        id: 'i1',
        citationId: 'issue:PAY-14',
        classification: 'affected',
        reason: 'Valid live citation and matching quote.',
        quote: 'validates   incoming jwt tokens',
      },
      {
        id: 'i2',
        citationId: 'issue:PAY-999',
        classification: 'affected',
        reason: 'Unknown citation ID not in run candidates.',
        quote: 'anything',
      },
      {
        id: 'i3',
        citationId: 'issue:PAY-19',
        classification: 'possibly_affected',
        reason: 'Live fetch returns 404.',
        quote: 'token refresh temporarily fails',
      },
    ],
    outdatedDocs: [
      {
        id: 'd1',
        citationId: 'page:67890',
        reason: 'Quote does not match candidate text.',
        quote: 'nonexistent sentence from nowhere',
      },
    ],
    conflictingDecisions: [
      {
        id: 'c1',
        citationId: 'page:12345',
        reason: 'Quote exceeds 200 chars.',
        quote: 'x'.repeat(201),
      },
    ],
    proposals: [
      {
        id: 'p1',
        type: 'add_comment',
        targets: ['PAY-14'],
        text: 'Valid comment referencing surviving i1.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
      {
        id: 'p2',
        type: 'add_comment',
        targets: ['PAY-14'],
        text: 'Dropped because evidence i2 did not survive.',
        evidenceIds: ['i2'],
        risk: 'low',
      },
      {
        id: 'p3',
        type: 'add_label',
        targets: ['OTHER-77'],
        text: 'Dropped because target OTHER-77 is not in candidates or issueKey.',
        label: 'needs-review',
        evidenceIds: ['i1'],
        risk: 'low',
      },
      {
        id: 'p4',
        type: 'update_description',
        targets: ['PAY-12'],
        text: 'Force high risk and changesText.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
    ],
  });

  const summary = await submitImpactReport(
    { runId: 'r-0001', reportJson: JSON.stringify(report) },
    { accountId: 'acct-owner-1' },
    {
      loadRunById: async () => run,
      routeFn: fakeRoute,
      requestJira: async (req) => {
        if (req.value.includes('PAY-14')) {
          return { status: 200 };
        }
        return { status: 404 };
      },
      requestConfluence: async () => ({ status: 200 }),
      saveReport: async (updatedRun, proposalPayload) => {
        savedRun = updatedRun;
        savedProposal = proposalPayload;
      },
      nowFn: () => Date.parse('2026-12-20T07:00:20.000Z'),
    }
  );

  // 5 claims checked: i1 (pass), i2 (unknown), i3 (404), d1 (quote mismatch), c1 (quote > 200).
  assert.ok(savedRun, 'Expected updated run to be saved');
  assert.deepEqual(savedRun.citations, {
    total: 5,
    valid: 3, // i1, d1, c1 passed live HTTP 200 fetch
    snippetValid: 1, // only i1 passed quote verification
    dropped: 4, // i2, i3, d1, c1 dropped
    unverifiable: 0,
  });
  assert.equal(savedRun.status, 'report_ready');
  assert.equal(savedRun.stage, 'done');
  assert.equal(savedRun.source, 'rovo');
  assert.equal(savedRun.usedFallback, false);
  assert.equal(savedRun.agentWaitDurationMs, 15000);
  // Canonical report stores §3.5 fields only — no duplicated derived arrays.
  assert.deepEqual(Object.keys(savedRun.report).sort(), [
    'conflictingDecisions',
    'items',
    'outdatedDocs',
    'summary',
    'thinEvidence',
  ]);
  assert.equal('affectedIssues' in savedRun.report, false);
  assert.equal('possibleIssues' in savedRun.report, false);
  assert.equal(savedRun.report.items.length, 1);
  assert.equal(savedRun.report.outdatedDocs.length, 0);
  assert.equal(savedRun.report.conflictingDecisions.length, 0);

  // Only p1 and p4 survive; p4 must be forced to high risk + changesText: true.
  assert.equal(savedRun.proposals.length, 2);
  assert.deepEqual(
    savedRun.proposals.map((p) => p.id),
    ['p1', 'p4']
  );
  assert.equal(savedRun.proposals[0].type, 'comment');
  assert.equal(savedRun.proposals[0].rovoType, 'add_comment');
  assert.deepEqual(savedRun.proposals[0].citations, ['issue:PAY-14']);
  assert.equal(savedRun.proposals[1].type, 'updateDescription');
  assert.equal(savedRun.proposals[1].rovoType, 'update_description');
  assert.equal(savedRun.proposals[1].risk, 'high');
  assert.equal(savedRun.proposals[1].risky, true);
  assert.equal(savedRun.proposals[1].changesText, true);

  assert.equal(savedProposal.proposalId, 'prop-r-0001');
  assert.equal(savedProposal.source, 'rovo');
  assert.match(savedProposal.proposalHash, /^[a-f0-9]{16}$/);
  assert.equal(savedRun.proposalHash, savedProposal.proposalHash);

  assert.match(summary, /^Accepted 1 claims, rejected 4\./);
  assert.match(summary, /i2: unknown citationId issue:PAY-999/);
  assert.match(summary, /i3: live fetch returned 404/);
  assert.match(summary, /d1: quote not found in candidate text/);
  assert.match(summary, /c1: quote exceeds 200 characters/);
  assert.match(summary, /p2: no surviving evidenceIds/);
  assert.match(summary, /p3: invalid target\(s\) OTHER-77/);
});

test('mapRovoProposalType strictly maps allowed types and rejects unknown types', () => {
  assert.equal(mapRovoProposalType('add_comment'), 'comment');
  assert.equal(mapRovoProposalType('create_task'), 'createTask');
  assert.equal(mapRovoProposalType('add_label'), 'addLabel');
  assert.equal(mapRovoProposalType('update_description'), 'updateDescription');
  assert.equal(mapRovoProposalType('delete_issue'), null);
  assert.equal(mapRovoProposalType('comment'), null);
  assert.equal(mapRovoProposalType(''), null);
});

test('submitImpactReport drops unknown proposal types instead of passing them through', async () => {
  const run = makeSampleRun();
  let savedRun = null;

  const report = makeValidReport({
    proposals: [
      {
        id: 'p-bad',
        type: 'delete_issue',
        targets: ['PAY-14'],
        text: 'Should never pass through.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
      {
        id: 'p-good',
        type: 'update_description',
        targets: ['PAY-12'],
        text: 'Allowed update with forced high risk.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
    ],
  });

  const message = await submitImpactReport(
    { runId: 'r-0001', reportJson: JSON.stringify(report) },
    { accountId: 'acct-owner-1' },
    {
      loadRunById: async () => run,
      routeFn: fakeRoute,
      requestJira: async () => ({ status: 200 }),
      requestConfluence: async () => ({ status: 200 }),
      saveReport: async (updatedRun) => {
        savedRun = updatedRun;
      },
      retryDelayMs: 0,
    }
  );

  assert.equal(savedRun.proposals.length, 1);
  assert.equal(savedRun.proposals[0].id, 'p-good');
  assert.equal(savedRun.proposals[0].type, 'updateDescription');
  assert.equal(savedRun.proposals[0].risk, 'high');
  assert.equal(savedRun.proposals[0].risky, true);
  assert.equal(savedRun.proposals[0].changesText, true);
  assert.match(message, /p-bad: unsupported proposal type "delete_issue"/);
});

test('normalizeRovoProposalsForExecutor maps all snake_case types, drops unknown types, and preserves rovoType', () => {
  const run = makeSampleRun();
  const itemsById = new Map([
    ['i1', { id: 'i1', citationId: 'issue:PAY-14', quote: 'validates JWT', reason: 'r1' }],
    ['i2', { id: 'i2', citationId: 'page:12345', quote: 'signed JWT', reason: 'r2' }],
  ]);

  const normalized = normalizeRovoProposalsForExecutor(
    [
      { id: 'p1', type: 'add_comment', targets: ['PAY-14'], text: 'Check this', evidenceIds: ['i1'], risk: 'low' },
      { id: 'p2', type: 'create_task', targets: ['PAY-14'], text: 'Migrate middleware', evidenceIds: ['i1', 'i2'], risk: 'low' },
      { id: 'p3', type: 'add_label', targets: ['PAY-14'], label: 'oauth-migration', evidenceIds: ['i1'], risk: 'low' },
      { id: 'p4', type: 'update_description', targets: ['PAY-12'], text: 'Updated text', evidenceIds: ['i1'], risk: 'low' },
      { id: 'p5', type: 'unknown_action', targets: ['PAY-12'], text: 'Drop me', evidenceIds: ['i1'], risk: 'low' },
    ],
    run,
    itemsById
  );

  assert.deepEqual(
    normalized.map((p) => p.type),
    ['comment', 'createTask', 'addLabel', 'updateDescription']
  );
  assert.deepEqual(
    normalized.map((p) => p.rovoType),
    ['add_comment', 'create_task', 'add_label', 'update_description']
  );
  assert.deepEqual(normalized[1].citations, ['issue:PAY-14', 'page:12345']);
  assert.equal(normalized[1].projectKey, 'PAY');
  assert.equal(normalized[2].label, 'oauth-migration');
  assert.equal(normalized[3].risky, true);
  assert.equal(normalized[3].changesText, true);
  assert.equal(normalized[3].risk, 'high');
});

test('runref integrity rejects missing runref and issueKey mismatch', async () => {
  const expected = 'Run not found. Ask the user to start a new analysis from the panel.';
  const run = makeSampleRun({ issueKey: 'PAY-12', runId: 'r-0001' });

  // Wrapper mismatch via loadRunById.
  const mismatchViaDep = await getImpactContext(
    { runId: 'r-0001' },
    { accountId: 'acct-owner-1' },
    { loadRunById: async () => ({ runRecord: run, refIssueKey: 'OTHER-9' }) }
  );
  assert.equal(mismatchViaDep, expected);

  // Missing runref in default KVS storage.
  const emptyStorage = makeMemoryStorage();
  assert.equal(
    await getImpactContext({ runId: 'r-0001' }, { accountId: 'acct-owner-1' }, { storage: emptyStorage }),
    expected
  );

  // Mismatched runref pointer in default KVS storage.
  const badRefStorage = makeMemoryStorage({
    [buildRunRefKey('r-0001')]: { issueKey: 'PAY-99' },
    'run:PAY-99:r-0001': run, // record actually belongs to PAY-12
  });
  assert.equal(
    await submitImpactReport(
      { runId: 'r-0001', reportJson: JSON.stringify(makeValidReport()) },
      { accountId: 'acct-owner-1' },
      { storage: badRefStorage }
    ),
    expected
  );
});

test('verifyCitationLive handles 403/404 as invalid, retries 429/5xx once, and avoids body expansion', async () => {
  const requestedPaths = [];

  // 403 & 404 do NOT retry and return outcome: 'invalid'.
  let calls403 = 0;
  const res403 = await verifyCitationLive('issue:PAY-14', {
    routeFn: fakeRoute,
    retryDelayMs: 0,
    requestJira: async (req) => {
      calls403 += 1;
      requestedPaths.push(req.value);
      return { status: 403 };
    },
    requestConfluence: async () => ({ status: 200 }),
  });
  assert.equal(res403.outcome, 'invalid');
  assert.equal(calls403, 1);
  assert.equal(requestedPaths[0], '/rest/api/3/issue/PAY-14?fields=summary');

  // 429 retries once and succeeds on 2nd attempt.
  let calls429 = 0;
  const res429Pass = await verifyCitationLive('page:12345', {
    routeFn: fakeRoute,
    retryDelayMs: 0,
    requestJira: async () => ({ status: 200 }),
    requestConfluence: async (req) => {
      calls429 += 1;
      requestedPaths.push(req.value);
      return calls429 === 1 ? { status: 429 } : { status: 200 };
    },
  });
  assert.equal(res429Pass.outcome, 'visible');
  assert.equal(calls429, 2);
  assert.equal(requestedPaths[1], '/wiki/rest/api/content/12345');
  assert.equal(requestedPaths[1].includes('expand='), false);

  // 503 failing both attempts returns outcome: 'unverifiable'.
  let calls503 = 0;
  const res503Fail = await verifyCitationLive('issue:PAY-19', {
    routeFn: fakeRoute,
    retryDelayMs: 0,
    requestJira: async () => {
      calls503 += 1;
      return { status: 503 };
    },
    requestConfluence: async () => ({ status: 200 }),
  });
  assert.equal(res503Fail.outcome, 'unverifiable');
  assert.equal(calls503, 2);

  // Thrown network error retries once and returns outcome: 'unverifiable'.
  let callsErr = 0;
  const resErr = await verifyCitationLive('page:67890', {
    routeFn: fakeRoute,
    retryDelayMs: 0,
    requestJira: async () => ({ status: 200 }),
    requestConfluence: async () => {
      callsErr += 1;
      throw new Error('timeout');
    },
  });
  assert.equal(resErr.outcome, 'unverifiable');
  assert.equal(callsErr, 2);
});

test('submitImpactReport counts unverifiable claims separately from invalid dropped claims', async () => {
  const run = makeSampleRun();
  let savedRun = null;

  const report = makeValidReport({
    items: [
      {
        id: 'i1',
        citationId: 'issue:PAY-14',
        classification: 'affected',
        reason: 'Passes after single 429 retry.',
        quote: 'validates incoming JWT tokens',
      },
      {
        id: 'i2',
        citationId: 'issue:PAY-19',
        classification: 'possibly_affected',
        reason: '403 forbidden — invalid citation.',
        quote: 'token refresh temporarily fails',
      },
    ],
    outdatedDocs: [
      {
        id: 'd1',
        citationId: 'page:67890',
        reason: '502 twice — unverifiable, not invalid.',
        quote: 'attach JWT bearer headers',
      },
    ],
    conflictingDecisions: [],
    proposals: [
      {
        id: 'p1',
        type: 'add_comment',
        targets: ['PAY-14'],
        text: 'Comment referencing surviving i1.',
        evidenceIds: ['i1'],
        risk: 'low',
      },
    ],
  });

  let jiraPay14Calls = 0;
  const message = await submitImpactReport(
    { runId: 'r-0001', reportJson: JSON.stringify(report) },
    { accountId: 'acct-owner-1' },
    {
      loadRunById: async () => run,
      routeFn: fakeRoute,
      retryDelayMs: 0,
      requestJira: async (req) => {
        if (req.value.includes('PAY-14')) {
          jiraPay14Calls += 1;
          return jiraPay14Calls === 1 ? { status: 429 } : { status: 200 };
        }
        return { status: 403 };
      },
      requestConfluence: async () => ({ status: 502 }),
      saveReport: async (updatedRun) => {
        savedRun = updatedRun;
      },
    }
  );

  assert.deepEqual(savedRun.citations, {
    total: 3,
    valid: 1, // only i1 returned 200 (on retry)
    snippetValid: 1,
    dropped: 1, // i2 (403)
    unverifiable: 1, // d1 (502 after retry)
  });
  assert.match(message, /^Accepted 1 claims, rejected 1, unverifiable 1\./);
  assert.match(message, /i2: live fetch returned 403/);
  assert.match(message, /d1: live fetch unavailable \(502\) after retry/);
});

test('submitImpactReport saves proposals to per-run key with deterministic hash and never overwrites :latest', async () => {
  const run = makeSampleRun();
  const existingLatest = { proposalId: 'prop-old', status: 'pending', sentinel: true };
  const storage = makeMemoryStorage({
    [buildRunRefKey('r-0001')]: { issueKey: 'PAY-12' },
    'run:PAY-12:r-0001': run,
    'proposal:PAY-12:latest': existingLatest,
  });

  await submitImpactReport(
    { runId: 'r-0001', reportJson: JSON.stringify(makeValidReport()) },
    { accountId: 'acct-owner-1' },
    {
      storage,
      routeFn: fakeRoute,
      retryDelayMs: 0,
      requestJira: async () => ({ status: 200 }),
      requestConfluence: async () => ({ status: 200 }),
    }
  );

  // :latest MUST remain untouched.
  assert.deepEqual(storage.store.get('proposal:PAY-12:latest'), existingLatest);

  // Per-run isolated proposal key MUST contain deterministic proposalHash + canonical report.
  const perRunKey = buildRunProposalKey('PAY-12', 'r-0001');
  const storedProposal = storage.store.get(perRunKey);
  assert.ok(storedProposal, 'Expected per-run proposal payload to be saved');
  assert.equal(storedProposal.source, 'rovo');
  assert.equal(
    storedProposal.proposalHash,
    computeProposalHash(storedProposal.proposals)
  );
  // Hash must be invariant to object key insertion order.
  assert.equal(
    computeProposalHash([{ a: 1, b: 2 }]),
    computeProposalHash([{ b: 2, a: 1 }])
  );
  assert.equal('affectedIssues' in storedProposal.report, false);
  assert.equal('possibleIssues' in storedProposal.report, false);
  assert.equal(storage.store.get('run:PAY-12:r-0001').proposalHash, storedProposal.proposalHash);
});

test('truncateContextPayload truncates text fields first before dropping lowest-ranked candidates', () => {
  // Phase 1: Text truncation alone brings payload under budget — all 10 candidates retained.
  const manyWithLongText = {
    runId: 'r-0002',
    requirement: { key: 'PAY-12', summary: 'Auth migration', oldText: 'old', newText: 'new' },
    candidates: Array.from({ length: 10 }, (_, idx) => ({
      citationId: `issue:PAY-${idx + 1}`,
      kind: 'issue',
      title: `Issue ${idx + 1}`,
      status: 'Open',
      relation: 'jql',
      matchedTerms: ['jwt'],
      text: 'A'.repeat(1500),
    })),
  };

  const textTruncated = truncateContextPayload(manyWithLongText, 4000);
  assert.ok(Buffer.byteLength(JSON.stringify(textTruncated), 'utf8') <= 4000);
  assert.equal(textTruncated.candidates.length, 10);
  assert.ok(textTruncated.candidates[0].text.length < 1500);
  assert.ok(textTruncated.candidates[0].text.length > 0);

  // Phase 2: Even with empty text, too many candidates exceed budget — drop from end.
  const hugeMetadata = {
    runId: 'r-0003',
    requirement: { key: 'PAY-12', summary: 'Auth migration', oldText: 'old', newText: 'new' },
    candidates: Array.from({ length: 40 }, (_, idx) => ({
      citationId: `issue:PAY-${idx + 1}`,
      kind: 'issue',
      title: `Very long title for candidate number ${idx + 1} `.repeat(3),
      status: 'Open',
      relation: 'jql',
      matchedTerms: ['jwt', 'oauth'],
      text: 'B'.repeat(100),
    })),
  };

  const dropped = truncateContextPayload(hugeMetadata, 2000);
  assert.ok(Buffer.byteLength(JSON.stringify(dropped), 'utf8') <= 2000);
  assert.ok(dropped.candidates.length < 40);
  assert.ok(dropped.candidates.length > 0);
  assert.equal(dropped.candidates[0].citationId, 'issue:PAY-1');
  assert.equal(dropped.candidates[0].text, '');
});

test('getImpactContext caps serialized output at 50 KB and formats expected fields', async () => {
  const issues = Array.from({ length: 60 }, (_, idx) => ({
    key: `PAY-${idx + 10}`,
    summary: `Candidate issue ${idx + 10} for auth migration`,
    status: 'Open',
    relation: 'jql',
    matchedTerms: ['jwt', 'oauth'],
    text: 'Long detailed requirement text about JWT and OAuth. '.repeat(40), // >1500 chars each
  }));

  const run = makeSampleRun({
    retrieved: {
      issues,
      pages: [
        {
          id: '9001',
          title: 'ADR-009',
          spaceKey: 'ENG',
          isDecision: true,
          matchedTerms: ['oauth'],
          excerpt: 'Decision page excerpt.',
        },
      ],
    },
  });

  const rawJson = await getImpactContext(
    { runId: 'r-0001' },
    { accountId: 'acct-owner-1' },
    { loadRunById: async () => run }
  );

  assert.ok(Buffer.byteLength(rawJson, 'utf8') <= MAX_CONTEXT_BYTES);
  const parsed = JSON.parse(rawJson);
  assert.equal(parsed.runId, 'r-0001');
  assert.equal(parsed.requirement.key, 'PAY-12');
  assert.equal(parsed.candidates[0].citationId, 'issue:PAY-10');
  assert.equal(parsed.candidates[0].kind, 'issue');
  assert.ok(parsed.candidates[0].text.length <= 1500);
});
