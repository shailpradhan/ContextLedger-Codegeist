import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RUNS_PER_ISSUE,
  appendRunEvent,
  buildProposalKey,
  buildRunIndexKey,
  buildRunKey,
  buildRunProposalKey,
  buildRunRefKey,
  computeProposalHash,
  createRunRecord,
  generateRunId,
  getLatestAndActiveRun,
  getRunHistory,
  getRunRecord,
  saveRunRecord,
} from '../src/services/runStore.js';
import { processAnalysisRun } from '../src/consumer.js';

/**
 * Minimal in-memory Forge KVS mock supporting get, set, and delete.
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
    async delete(key) {
      store.delete(key);
    },
  };
}

describe('runStore', () => {
  it('generates unique UUID run IDs, writes run before runref, caps at 50, and prunes run + runref keys', async () => {
    const store = new Map();
    const writeOrder = [];
    const storage = {
      store,
      async get(key) {
        return store.has(key) ? store.get(key) : undefined;
      },
      async set(key, value) {
        writeOrder.push(key);
        store.set(key, value);
      },
      async delete(key) {
        store.delete(key);
      },
    };

    const generatedIds = [];
    for (let i = 1; i <= MAX_RUNS_PER_ISSUE + 2; i += 1) {
      const runId = await generateRunId('PAY-12', { storage });
      assert.ok(runId && typeof runId === 'string');
      assert.equal(/[\s/\\]/.test(runId), false);
      assert.equal(generatedIds.includes(runId), false);
      generatedIds.push(runId);

      const record = createRunRecord({
        runId,
        issueKey: 'PAY-12',
        status: i === MAX_RUNS_PER_ISSUE + 2 ? 'awaiting_agent' : 'done',
        stage: i === MAX_RUNS_PER_ISSUE + 2 ? 'analyzing' : 'done',
        actions: i === 5 ? [{ id: 'a1', status: 'done' }] : i === 6 ? [{ id: 'a2', status: 'failed' }] : [],
      });
      const beforeIdx = writeOrder.length;
      const res = await saveRunRecord(record, { storage });
      assert.equal(res.saved, true);
      // Verify primary run record is written BEFORE its runref reverse lookup.
      const batchWrites = writeOrder.slice(beforeIdx);
      const runKeyPos = batchWrites.indexOf(buildRunKey('PAY-12', runId));
      const runRefPos = batchWrites.indexOf(buildRunRefKey(runId));
      assert.ok(runKeyPos >= 0 && runRefPos > runKeyPos);
    }

    const index = storage.store.get(buildRunIndexKey('PAY-12'));
    const newestId = generatedIds[MAX_RUNS_PER_ISSUE + 1];
    const thirdId = generatedIds[2];
    const oldestId = generatedIds[0];
    const secondOldestId = generatedIds[1];

    assert.equal(index.length, MAX_RUNS_PER_ISSUE);
    assert.equal(index[0], newestId);
    assert.equal(index[index.length - 1], thirdId);

    // Oldest two runs AND their runref lookup keys should have been pruned from KVS.
    assert.equal(storage.store.has(buildRunKey('PAY-12', oldestId)), false);
    assert.equal(storage.store.has(buildRunRefKey(oldestId)), false);
    assert.equal(storage.store.has(buildRunKey('PAY-12', secondOldestId)), false);
    assert.equal(storage.store.has(buildRunRefKey(secondOldestId)), false);
    assert.equal(storage.store.has(buildRunKey('PAY-12', thirdId)), true);
    assert.equal(storage.store.has(buildRunRefKey(thirdId)), true);

    const history = await getRunHistory('PAY-12', { storage });
    assert.equal(history.runs.length, 50);
    assert.deepEqual(history.summary, {
      total: 50,
      applied: 1,
      failed: 1,
    });

    // awaiting_agent must be treated as an active run (never stuck/ignored).
    const latestAndActive = await getLatestAndActiveRun('PAY-12', { storage });
    assert.equal(latestAndActive.activeRun?.runId, newestId);
    assert.equal(latestAndActive.latestRun?.runId, newestId);
  });

  it('returns saved=false without throwing when KVS writes fail', async () => {
    const failingStorage = {
      async get() {
        return undefined;
      },
      async set() {
        throw new Error('KVS quota exceeded');
      },
    };

    const record = createRunRecord({ runId: 'r-0001', issueKey: 'PAY-12' });
    const outcome = await saveRunRecord(record, { storage: failingStorage });
    assert.equal(outcome.saved, false);
    assert.match(outcome.error, /KVS quota exceeded/);
  });

  it('defaults and preserves warnings, source, usedFallback, duration metrics, and optional citation fields', async () => {
    const storage = createMemoryStorage();

    const defaulted = createRunRecord({ runId: 'r-0001', issueKey: 'PAY-12' });
    assert.deepEqual(defaulted.warnings, []);
    assert.equal(defaulted.source, null);
    assert.equal(defaulted.usedFallback, false);
    assert.equal(defaulted.retrievalDurationMs, null);
    assert.equal(defaulted.agentWaitDurationMs, null);
    assert.deepEqual(defaulted.citations, { total: 0, valid: 0 });
    assert.equal(defaulted.citations.snippetValid, undefined);
    assert.equal(defaulted.citations.dropped, undefined);
    assert.equal(defaulted.createdBy, null);
    assert.equal(defaulted.proposalHash, null);

    const populated = createRunRecord({
      runId: 'r-0002',
      issueKey: 'PAY-12',
      warnings: ['confluence_unavailable'],
      source: 'rovo',
      usedFallback: true,
      retrievalDurationMs: 142,
      agentWaitDurationMs: 3200,
      citations: { total: 4, valid: 3, snippetValid: 2, dropped: 1 },
    });
    await saveRunRecord(populated, { storage });
    const reloaded = await getRunRecord('PAY-12', 'r-0002', { storage });

    assert.deepEqual(reloaded.warnings, ['confluence_unavailable']);
    assert.equal(reloaded.source, 'rovo');
    assert.equal(reloaded.usedFallback, true);
    assert.equal(reloaded.retrievalDurationMs, 142);
    assert.equal(reloaded.agentWaitDurationMs, 3200);
    assert.deepEqual(reloaded.citations, { total: 4, valid: 3, snippetValid: 2, dropped: 1 });
  });
});

describe('consumer processAnalysisRun', () => {
  it('progresses stages from KVS snapshot, classifies candidates, validates citations, and saves proposal', async () => {
    const storage = createMemoryStorage();
    let tick = 1700000000000;
    const nowFn = () => {
      tick += 100;
      return tick;
    };

    const initialRun = appendRunEvent(
      createRunRecord({
        runId: 'r-0001',
        issueKey: 'PAY-12',
        startedAt: new Date(1700000000000).toISOString(),
        status: 'running',
        stage: 'retrieving',
        stageProgress: { done: 0, total: 4 },
        changeRecord: {
          oldText: 'Authenticate with JWT',
          newText: 'Authenticate with OAuth 2.0',
        },
        issueSnapshot: {
          key: 'PAY-12',
          projectKey: 'PAY',
          summary: 'Authenticate with OAuth 2.0',
          descriptionText: 'Replace legacy JWT tokens',
        },
        retrieved: {
          issues: [
            {
              key: 'PAY-15',
              summary: 'Update OAuth token validator',
              status: 'To Do',
              source: 'both',
              relation: 'PAY-12 blocks',
              relevance: 'High',
              isOtherProject: false,
              matchedTerms: ['oauth'],
              whyMatched: 'Linked (PAY-12 blocks) + Matched "oauth"',
            },
            {
              key: 'PAY-22',
              summary: 'API gateway JWT middleware',
              status: 'In Review',
              source: 'jql',
              relation: 'Keyword match',
              relevance: 'Medium',
              isOtherProject: false,
              matchedTerms: ['jwt'],
              whyMatched: 'Matched "jwt"',
            },
          ],
          pages: [],
        },
        relatedIssues: [
          {
            key: 'PAY-15',
            summary: 'Update OAuth token validator',
            status: 'To Do',
            source: 'both',
            relation: 'PAY-12 blocks',
            relevance: 'High',
            isOtherProject: false,
            matchedTerms: ['oauth'],
            whyMatched: 'Linked (PAY-12 blocks) + Matched "oauth"',
          },
          {
            key: 'PAY-22',
            summary: 'API gateway JWT middleware',
            status: 'In Review',
            source: 'jql',
            relation: 'Keyword match',
            relevance: 'Medium',
            isOtherProject: false,
            matchedTerms: ['jwt'],
            whyMatched: 'Matched "jwt"',
          },
        ],
      }),
      { actor: 'User', text: 'Started impact analysis run' }
    );

    await saveRunRecord(initialRun, { storage });

    const result = await processAnalysisRun(
      { issueKey: 'PAY-12', runId: 'r-0001' },
      { storage, nowFn }
    );

    assert.equal(result.status, 'done');
    assert.equal(result.runRecord.status, 'done');
    assert.equal(result.runRecord.stage, 'done');
    assert.deepEqual(result.runRecord.stageProgress, { done: 4, total: 4 });
    assert.equal(result.runRecord.analysisCandidates.length, 2);
    assert.equal(result.runRecord.analysisCandidates[0].classification, 'affected');
    assert.equal(result.runRecord.analysisCandidates[1].classification, 'possible');
    assert.equal(result.runRecord.citations.total, 3);
    assert.equal(result.runRecord.citations.valid, 3);
    assert.equal(result.runRecord.citations.snippetValid, undefined);
    assert.equal(result.runRecord.citations.dropped, undefined);
    assert.equal(result.runRecord.source, 'deterministic');
    assert.equal(result.runRecord.proposalHash, computeProposalHash(result.runRecord.proposals));
    assert.ok(result.runRecord.proposals.length >= 3);
    assert.ok(
      result.runRecord.proposals.some((p) => p.type === 'updateDescription' && p.risky && p.changesText)
    );

    // Proposal should be saved under BOTH proposal:PAY-12:r-0001 and proposal:PAY-12:latest.
    const savedProposal = storage.store.get(buildProposalKey('PAY-12'));
    const perRunProposal = storage.store.get(buildRunProposalKey('PAY-12', 'r-0001'));
    assert.equal(savedProposal.proposalId, 'prop-r-0001');
    assert.equal(savedProposal.runId, 'r-0001');
    assert.equal(savedProposal.source, 'deterministic');
    assert.equal(savedProposal.proposalHash, result.runRecord.proposalHash);
    assert.deepEqual(perRunProposal, savedProposal);
    assert.equal(savedProposal.status, 'pending');
    assert.equal(savedProposal.report.counts.affected, 1);
    assert.equal(savedProposal.report.counts.possible, 1);
  });

  it('stops cleanly when cancelled mid-run while keeping partial retrieval results', async () => {
    const baseStorage = createMemoryStorage();
    let stageWriteCount = 0;

    // Simulate user cancelling the run right after the consumer writes the `analyzing` stage.
    const raceStorage = {
      async get(key) {
        return baseStorage.get(key);
      },
      async set(key, value) {
        await baseStorage.set(key, value);
        if (key === buildRunKey('PAY-12', 'r-0001') && value.stage === 'analyzing') {
          stageWriteCount += 1;
          if (stageWriteCount === 1) {
            await baseStorage.set(key, {
              ...value,
              status: 'cancelled',
              stage: 'cancelled',
            });
          }
        }
      },
      async delete(key) {
        return baseStorage.delete(key);
      },
    };

    const initialRun = createRunRecord({
      runId: 'r-0001',
      issueKey: 'PAY-12',
      status: 'running',
      stage: 'retrieving',
      retrieved: {
        issues: [{ key: 'PAY-15', summary: 'Linked issue', source: 'link', relevance: 'High' }],
        pages: [],
      },
      relatedIssues: [{ key: 'PAY-15', summary: 'Linked issue', source: 'link', relevance: 'High' }],
    });
    await saveRunRecord(initialRun, { storage: baseStorage });

    const outcome = await processAnalysisRun(
      { issueKey: 'PAY-12', runId: 'r-0001' },
      { storage: raceStorage }
    );

    assert.equal(outcome.status, 'cancelled');
    const finalStored = await getRunRecord('PAY-12', 'r-0001', { storage: baseStorage });
    assert.equal(finalStored.status, 'cancelled');
    assert.equal(finalStored.relatedIssues.length, 1);
    assert.equal(baseStorage.store.has(buildProposalKey('PAY-12')), false);
  });
});
