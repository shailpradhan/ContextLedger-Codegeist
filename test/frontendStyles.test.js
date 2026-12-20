import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Stub `@forge/react` xcss helper so pure frontend helpers in `styles.js` can be tested
// directly in Node without initializing the Atlassian Custom UI bridge.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@forge/react') {
      return {
        url: 'data:text/javascript,export const xcss = (styles) => styles;',
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { deriveProgressState, normalizeReviewData } = await import('../src/frontend/styles.js');

describe('normalizeReviewData', () => {
  it('normalizes canonical Rovo §3.5 reports, excludes unrelated items, and enriches docs from fallbackPages', () => {
    const rovoRun = {
      runId: 'run-rovo-1',
      proposalId: 'prop-1',
      proposalHash: 'abcdef1234567890',
      source: 'rovo',
      citations: {
        total: 5,
        valid: 4,
        snippetValid: 4,
        dropped: 1,
        unverifiable: 1,
      },
      retrieved: {
        issues: [
          { key: 'PAY-14', summary: 'Refresh token handler' },
          { key: 'PAY-18', summary: 'Legacy session middleware' },
        ],
        pages: [],
      },
      report: {
        summary: 'Switch from JWT to OAuth 2.0 impacts token handlers and docs.',
        thinEvidence: true,
        items: [
          {
            id: 'i1',
            citationId: 'issue:PAY-14',
            classification: 'affected',
            reason: 'Directly validates JWT signatures.',
            quote: 'validates JWT signature using HS256',
          },
          {
            id: 'i2',
            citationId: 'issue:PAY-18',
            classification: 'possibly_affected',
            reason: 'Mentions bearer tokens.',
            quote: 'checks bearer token expiry',
          },
          {
            id: 'i3',
            citationId: 'issue:PAY-99',
            classification: 'unrelated',
            reason: 'Unrelated billing export.',
            quote: 'exports CSV monthly',
          },
        ],
        outdatedDocs: [
          {
            citationId: 'page:201',
            reason: 'References JWT setup.',
            quote: 'Use HS256 signing key',
          },
        ],
        conflictingDecisions: [
          {
            citationId: 'page:101',
            reason: 'Mandates JWT instead of OAuth 2.0.',
            quote: 'Decision: Authenticate with JWT',
          },
        ],
      },
      proposals: [{ id: 'p1', type: 'comment', title: 'Comment on PAY-14' }],
    };

    const fallbackPages = [
      { id: '101', title: 'ADR-01 Auth Architecture', spaceKey: 'PAY', isDecision: true },
      { id: '201', title: 'Security Guide', spaceKey: 'SEC', isDecision: false },
    ];

    const normalized = normalizeReviewData(rovoRun, fallbackPages);

    assert.equal(normalized.source, 'rovo');
    assert.equal(normalized.proposalHash, 'abcdef1234567890');
    assert.equal(normalized.thinEvidence, true);
    assert.equal(normalized.verifiedCitations, 4);
    assert.equal(normalized.totalCitations, 5);
    assert.equal(normalized.snippetValid, 4);
    assert.equal(normalized.dropped, 1);
    assert.equal(normalized.unverifiable, 1);

    // Unrelated items are excluded from the view model.
    assert.equal(normalized.affectedIssues.length, 1);
    assert.equal(normalized.affectedIssues[0].key, 'PAY-14');
    assert.equal(normalized.affectedIssues[0].summary, 'Refresh token handler');
    assert.equal(normalized.affectedIssues[0].quote, 'validates JWT signature using HS256');
    assert.deepEqual(normalized.affectedIssues[0].citations, ['issue:PAY-14']);

    assert.equal(normalized.possiblyAffected.length, 1);
    assert.equal(normalized.possiblyAffected[0].key, 'PAY-18');
    assert.equal(normalized.possiblyAffected[0].quote, 'checks bearer token expiry');

    assert.equal(normalized.affectedCount, 1);
    assert.equal(normalized.possibleCount, 1);
    assert.equal(normalized.outdatedCount, 1);
    assert.equal(normalized.conflictCount, 1);
    assert.equal(normalized.candidateCount, 5);

    // Docs and conflicts enriched from fallbackPages.
    assert.equal(normalized.outdatedDocs[0].title, 'Security Guide');
    assert.equal(normalized.outdatedDocs[0].space, 'SEC');
    assert.equal(normalized.outdatedDocs[0].quote, 'Use HS256 signing key');
    assert.equal(normalized.outdatedDocs[0].isDecision, false);

    assert.equal(normalized.conflicts[0].title, 'ADR-01 Auth Architecture');
    assert.equal(normalized.conflicts[0].space, 'PAY');
    assert.equal(normalized.conflicts[0].isDecision, true);
    assert.equal(normalized.conflicts[0].quote, 'Decision: Authenticate with JWT');
  });

  it('normalizes deterministic reports without faking snippetValid, dropped, or unverifiable', () => {
    const deterministicRun = {
      runId: 'run-det-1',
      proposalId: 'prop-det-1',
      source: 'deterministic',
      citations: {
        total: 3,
        valid: 3,
      },
      report: {
        affectedIssues: [
          { key: 'PAY-14', summary: 'JWT validator', snippet: 'uses jwt', citations: ['PAY-14'] },
        ],
        possibleIssues: [
          { key: 'PAY-15', summary: 'Auth docs', snippet: 'mentions auth' },
        ],
        outdatedDocs: [],
        conflicts: [],
      },
      proposals: [],
    };

    const normalized = normalizeReviewData(deterministicRun);

    assert.equal(normalized.source, 'deterministic');
    assert.equal(normalized.thinEvidence, false);
    assert.equal(normalized.verifiedCitations, 3);
    assert.equal(normalized.totalCitations, 3);
    assert.equal(normalized.snippetValid, undefined);
    assert.equal(normalized.dropped, undefined);
    assert.equal(normalized.unverifiable, undefined);
    assert.equal(normalized.affectedIssues.length, 1);
    assert.equal(normalized.possiblyAffected.length, 1);
    assert.equal(normalized.affectedIssues[0].key, 'PAY-14');
    assert.equal(normalized.possiblyAffected[0].key, 'PAY-15');
  });

  it('returns null for nullish input', () => {
    assert.equal(normalizeReviewData(null), null);
    assert.equal(normalizeReviewData(undefined), null);
  });
});

describe('deriveProgressState', () => {
  it('maps awaiting_agent to step 2 active and report_ready to step 3', () => {
    assert.deepEqual(deriveProgressState({ status: 'awaiting_agent' }, false, false), {
      reachedStep: 2,
      failedStep: null,
    });
    assert.deepEqual(deriveProgressState({ status: 'report_ready' }, false, false), {
      reachedStep: 3,
      failedStep: null,
    });
  });

  it('preserves running, done, failed, and applied progress mapping', () => {
    assert.deepEqual(
      deriveProgressState({ status: 'running', stage: 'retrieving' }, false, false),
      { reachedStep: 1, failedStep: null }
    );
    assert.deepEqual(
      deriveProgressState({ status: 'running', stage: 'analyzing' }, false, false),
      { reachedStep: 2, failedStep: null }
    );
    assert.deepEqual(deriveProgressState({ status: 'done' }, false, false), {
      reachedStep: 3,
      failedStep: null,
    });
    assert.deepEqual(
      deriveProgressState({ status: 'failed', stage: 'analyzing' }, false, false),
      { reachedStep: 2, failedStep: 2 }
    );
    assert.deepEqual(
      deriveProgressState({ status: 'failed', stage: 'retrieving' }, false, false),
      { reachedStep: 1, failedStep: 1 }
    );
    assert.deepEqual(
      deriveProgressState({ status: 'done', actions: [{ id: 'a1', status: 'done' }] }, true, true),
      { reachedStep: 4, failedStep: null }
    );
  });
});
