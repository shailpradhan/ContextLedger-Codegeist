import {
  appendRunEvent,
  buildProposalKey,
  buildRunProposalKey,
  computeProposalHash,
  getRunRecord,
  saveRunRecord,
  writeKvsSafe,
} from './services/runStore.js';

/**
 * Deterministically classifies retrieved Jira candidates into `'affected'`,
 * `'possible'`, or `'unrelated'` without relying on an external LLM.
 *
 * @param {Array<object>} relatedIssues - Candidates retrieved as the user.
 * @param {Array<object>} relatedPages - Retrieved Confluence pages (if any).
 * @returns {Array<object>} Classified candidate records with citations.
 */
export function classifyRetrievedCandidates(relatedIssues = [], relatedPages = []) {
  const candidates = [];

  for (const issue of Array.isArray(relatedIssues) ? relatedIssues : []) {
    const matchedCount = Array.isArray(issue.matchedTerms) ? issue.matchedTerms.length : 0;
    const relationText = String(issue.relation || '').toLowerCase();
    const isBlockingLink =
      issue.source === 'link' &&
      (relationText.includes('block') || relationText.includes('depend'));

    let classification = 'unrelated';
    let confidence = 'Low';

    if (
      issue.source === 'both' ||
      isBlockingLink ||
      (issue.source === 'link' && issue.relevance === 'High') ||
      (issue.relevance === 'High' && matchedCount >= 2)
    ) {
      classification = 'affected';
      confidence = 'High';
    } else if (issue.relevance === 'High' || issue.relevance === 'Medium' || matchedCount >= 1) {
      classification = 'possible';
      confidence = 'Medium';
    }

    candidates.push({
      key: issue.key,
      type: 'issue',
      title: issue.summary || issue.key,
      summary: issue.summary || '',
      status: issue.status || 'Unknown',
      source: issue.source || 'jql',
      relation: issue.relation || '',
      isOtherProject: Boolean(issue.isOtherProject),
      classification,
      confidence,
      reason: issue.whyMatched || issue.relation || 'Matched requirement search terms',
      snippet: issue.whyMatched || issue.summary || '',
      citations: issue.key ? [issue.key] : [],
    });
  }

  for (const page of Array.isArray(relatedPages) ? relatedPages : []) {
    candidates.push({
      key: page.id || page.title || 'page',
      type: 'page',
      title: page.title || 'Confluence page',
      summary: page.excerpt || page.title || '',
      status: page.isDecision ? 'decision' : 'page',
      source: 'cql',
      relation: page.spaceKey ? `Space ${page.spaceKey}` : 'Confluence page',
      isOtherProject: false,
      classification: page.isDecision ? 'possible' : 'unrelated',
      confidence: page.isDecision ? 'Medium' : 'Low',
      reason: page.whyMatched || 'Matched Confluence search terms',
      snippet: page.excerpt || page.title || '',
      citations: page.id ? [String(page.id)] : [],
    });
  }

  return candidates;
}

/**
 * Validates citations referenced across classified candidates and proposed actions
 * against the authorized snapshot of retrieved issues and pages.
 *
 * @param {object} runRecord - Run record with retrieved issues/pages.
 * @param {Array<object>} candidates - Classified candidates.
 * @param {Array<object>} proposals - Generated action proposals.
 * @returns {{ total: number, valid: number }}
 */
export function validateProposalCitations(runRecord, candidates = [], proposals = []) {
  const validIds = new Set();
  if (runRecord?.issueKey) {
    validIds.add(runRecord.issueKey);
  }
  for (const issue of runRecord?.retrieved?.issues || runRecord?.relatedIssues || []) {
    if (issue?.key) {
      validIds.add(issue.key);
    }
  }
  for (const page of runRecord?.retrieved?.pages || runRecord?.relatedPages || []) {
    if (page?.id) {
      validIds.add(String(page.id));
    }
  }

  const referenced = new Set();
  for (const candidate of candidates) {
    if (candidate.classification === 'affected' || candidate.classification === 'possible') {
      for (const citation of candidate.citations || []) {
        referenced.add(String(citation));
      }
    }
  }
  for (const proposal of proposals) {
    for (const citation of proposal.citations || []) {
      referenced.add(String(citation));
    }
  }

  let valid = 0;
  for (const ref of referenced) {
    if (validIds.has(ref)) {
      valid += 1;
    }
  }

  return {
    total: referenced.size,
    valid,
  };
}

/**
 * Builds deterministic action proposals backed by validated citations so the
 * Screen 2 approval gate works end-to-end without an external LLM.
 *
 * @param {object} runRecord - Run record containing issueSnapshot & changeRecord.
 * @param {Array<object>} candidates - Classified candidates.
 * @returns {Array<object>} Proposal action objects.
 */
export function buildDeterministicProposals(runRecord, candidates = []) {
  const issueKey = runRecord.issueKey;
  const projectKey = runRecord.issueSnapshot?.projectKey || '';
  const affected = candidates.filter((c) => c.type === 'issue' && c.classification === 'affected');
  const possible = candidates.filter((c) => c.type === 'issue' && c.classification === 'possible');

  if (affected.length === 0 && possible.length === 0) {
    return [];
  }

  const proposals = [];

  for (const item of affected.slice(0, 3)) {
    proposals.push({
      id: `act-comment-${item.key}`,
      type: 'comment',
      title: `Notify ${item.key} about ${issueKey} impact`,
      targetIssueKey: item.key,
      body: `Requirement ${issueKey} changed and may affect ${item.key}. Evidence: ${item.snippet || item.reason}`,
      risky: false,
      changesText: false,
      citations: [item.key],
      evidence: item.snippet || item.reason,
    });
  }

  const followUpCitations = [
    issueKey,
    ...affected.slice(0, 2).map((item) => item.key),
  ];
  proposals.push({
    id: `act-task-${issueKey}`,
    type: 'createTask',
    title: `Create follow-up review task in ${projectKey || 'project'}`,
    projectKey,
    summary: `Review implementation impact from ${issueKey}`,
    description: `Follow-up task generated for ${issueKey}. Affected/possible items: ${[...affected, ...possible].map((i) => i.key).join(', ')}.`,
    risky: false,
    changesText: false,
    citations: followUpCitations,
    evidence: `${affected.length} affected and ${possible.length} possibly affected issues identified.`,
  });

  const labelTarget = possible[0] || affected[0];
  if (labelTarget) {
    proposals.push({
      id: `act-label-${labelTarget.key}`,
      type: 'addLabel',
      title: `Add impact-review label to ${labelTarget.key}`,
      targetIssueKey: labelTarget.key,
      label: 'impact-review',
      risky: false,
      changesText: false,
      citations: [labelTarget.key],
      evidence: labelTarget.snippet || labelTarget.reason,
    });
  }

  if (runRecord.changeRecord || affected.length > 0) {
    const baseDesc = runRecord.issueSnapshot?.descriptionText || runRecord.issueSnapshot?.summary || '';
    const citedKeys = (affected.length > 0 ? affected : possible).slice(0, 3).map((i) => i.key);
    const impactSummary = citedKeys.length > 0 ? citedKeys.join(', ') : issueKey;
    proposals.push({
      id: `act-desc-${issueKey}`,
      type: 'updateDescription',
      title: `Append impact summary note to ${issueKey}`,
      targetIssueKey: issueKey,
      description: `${baseDesc ? `${baseDesc}\n\n` : ''}Impact note (${runRecord.runId}): Reviewed ${impactSummary}.`,
      risky: true,
      changesText: true,
      citations: citedKeys.length > 0 ? citedKeys : [issueKey],
      evidence: `Updates ${issueKey} description with impact summary for ${impactSummary}.`,
    });
  }

  return proposals;
}

/**
 * Checks whether the run was cancelled in KVS while background stages were running.
 *
 * @param {string} issueKey
 * @param {string} runId
 * @param {object} options
 * @returns {Promise<object | null>} Returns the cancelled runRecord if cancelled, else null.
 */
async function checkCancelledRun(issueKey, runId, options) {
  const latest = await getRunRecord(issueKey, runId, options);
  if (latest && latest.status === 'cancelled') {
    return latest;
  }
  return null;
}

/**
 * Processes a queued impact analysis run by reading the already-authorized
 * retrieval snapshot from Forge KVS and advancing through background stages:
 * `analyzing` -> `validating` -> `preparing` -> `done`.
 *
 * Never calls Jira directly (background consumers have no interactive user session)
 * and checks for cancellation before every stage transition.
 *
 * @param {{ issueKey: string, runId: string }} payload - Queued job body.
 * @param {{ storage?: object | null, nowFn?: Function }} [options={}]
 * @returns {Promise<{ status: string, runRecord: object | null }>}
 */
export async function processAnalysisRun(payload = {}, options = {}) {
  const { issueKey, runId } = payload;
  if (!issueKey || !runId) {
    return { status: 'invalid', runRecord: null };
  }

  const nowMs = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const nowIso = () => new Date(nowMs()).toISOString();

  let runRecord = await getRunRecord(issueKey, runId, options);
  if (!runRecord) {
    return { status: 'missing', runRecord: null };
  }
  if (runRecord.status === 'cancelled') {
    return { status: 'cancelled', runRecord };
  }

  try {
    // Stage 2: Analyzing retrieved candidates (using KVS snapshot only).
    runRecord = appendRunEvent(
      {
        ...runRecord,
        stage: 'analyzing',
        stageProgress: { done: 1, total: 4 },
      },
      { actor: 'Consumer', text: 'Analyzing retrieved candidates', at: nowIso() }
    );
    await saveRunRecord(runRecord, options);

    const cancelledAtAnalyzing = await checkCancelledRun(issueKey, runId, options);
    if (cancelledAtAnalyzing) {
      return { status: 'cancelled', runRecord: cancelledAtAnalyzing };
    }

    const analysisCandidates = classifyRetrievedCandidates(
      runRecord.retrieved?.issues || runRecord.relatedIssues || [],
      runRecord.retrieved?.pages || runRecord.relatedPages || []
    );

    // Stage 3: Validating citations against the retrieved snapshot.
    const proposals = buildDeterministicProposals(runRecord, analysisCandidates);
    const citations = validateProposalCitations(runRecord, analysisCandidates, proposals);

    runRecord = appendRunEvent(
      {
        ...runRecord,
        stage: 'validating',
        stageProgress: { done: 2, total: 4 },
        analysisCandidates,
        citations,
      },
      {
        actor: 'Consumer',
        text: `Validated ${citations.valid} of ${citations.total} citations`,
        at: nowIso(),
      }
    );
    await saveRunRecord(runRecord, options);

    const cancelledAtValidating = await checkCancelledRun(issueKey, runId, options);
    if (cancelledAtValidating) {
      return { status: 'cancelled', runRecord: cancelledAtValidating };
    }

    // Stage 4: Preparing structured report and saving proposal:<issueKey>:latest.
    const affectedIssues = analysisCandidates.filter((c) => c.classification === 'affected');
    const possibleIssues = analysisCandidates.filter((c) => c.classification === 'possible');
    const outdatedDocs = [];
    const conflictingDecisions = [];
    const projectKey = runRecord.issueSnapshot?.projectKey || '';

    const report = {
      summary: `Analyzed ${analysisCandidates.length} candidates${projectKey ? ` in project ${projectKey}` : ''}.`,
      candidateCount: analysisCandidates.length,
      citationsTotal: citations.total,
      citationsValid: citations.valid,
      counts: {
        affected: affectedIssues.length,
        possible: possibleIssues.length,
        outdatedDocs: outdatedDocs.length,
        conflict: conflictingDecisions.length,
      },
      affectedIssues,
      possibleIssues,
      outdatedDocs,
      conflictingDecisions,
      changeSummary: runRecord.changeRecord
        ? {
            oldText: runRecord.changeRecord.oldText || '',
            newText: runRecord.changeRecord.newText || '',
          }
        : null,
    };

    const proposalId = `prop-${runId}`;
    const proposalHash = computeProposalHash(proposals);

    runRecord = appendRunEvent(
      {
        ...runRecord,
        stage: 'preparing',
        stageProgress: { done: 3, total: 4 },
        source: 'deterministic',
        report,
        proposals,
        proposalId,
        proposalHash,
        proposed: proposals.map((p) => p.id),
      },
      {
        actor: 'Consumer',
        text: `Prepared ${proposals.length} proposed action(s)`,
        at: nowIso(),
      }
    );
    await saveRunRecord(runRecord, options);

    const cancelledAtPreparing = await checkCancelledRun(issueKey, runId, options);
    if (cancelledAtPreparing) {
      return { status: 'cancelled', runRecord: cancelledAtPreparing };
    }

    // Persist both run-scoped proposal:<issueKey>:<runId> and proposal:<issueKey>:latest
    // so deterministic fallback runs remain compatible with both read paths.
    const proposalPayload = {
      proposalId,
      proposalHash,
      runId,
      issueKey,
      source: 'deterministic',
      status: 'pending',
      report,
      proposals,
      citations,
      createdAt: nowIso(),
    };
    await writeKvsSafe(buildRunProposalKey(issueKey, runId), proposalPayload, options.storage);
    await writeKvsSafe(buildProposalKey(issueKey), proposalPayload, options.storage);

    // Finalize run as done.
    const finishedAt = nowIso();
    const startedMs = Date.parse(runRecord.startedAt);
    const finishedMs = Date.parse(finishedAt);
    const durationMs =
      Number.isFinite(startedMs) && Number.isFinite(finishedMs)
        ? Math.max(0, finishedMs - startedMs)
        : 0;

    runRecord = appendRunEvent(
      {
        ...runRecord,
        status: 'done',
        stage: 'done',
        stageProgress: { done: 4, total: 4 },
        source: 'deterministic',
        proposalHash,
        finishedAt,
        durationMs,
      },
      { actor: 'Consumer', text: 'Impact analysis ready for review', at: finishedAt }
    );
    await saveRunRecord(runRecord, options);

    return { status: 'done', runRecord };
  } catch (err) {
    const latest = await getRunRecord(issueKey, runId, options);
    if (latest && latest.status === 'cancelled') {
      return { status: 'cancelled', runRecord: latest };
    }

    const failedAt = nowIso();
    const startedMs = Date.parse(runRecord.startedAt);
    const failedMs = Date.parse(failedAt);
    const failedRecord = appendRunEvent(
      {
        ...runRecord,
        status: 'failed',
        stage: 'failed',
        finishedAt: failedAt,
        durationMs:
          Number.isFinite(startedMs) && Number.isFinite(failedMs)
            ? Math.max(0, failedMs - startedMs)
            : 0,
        error: {
          code: err?.code || 'ANALYSIS_ERROR',
          message: err?.message || 'Impact analysis failed.',
          at: failedAt,
        },
      },
      {
        actor: 'Consumer',
        text: `Analysis failed: ${err?.message || 'Unknown error'}`,
        at: failedAt,
      }
    );
    await saveRunRecord(failedRecord, options);
    return { status: 'failed', runRecord: failedRecord };
  }
}

/**
 * Forge `@forge/events` v2 async queue consumer entry point (`consumer.handler` in manifest.yml).
 *
 * @param {{ body?: { issueKey?: string, runId?: string }, payload?: { issueKey?: string, runId?: string } }} event
 * @returns {Promise<{ status: string, runRecord: object | null }>}
 */
export async function handler(event) {
  const body = event?.body || event?.payload || {};
  return processAnalysisRun({
    issueKey: body.issueKey,
    runId: body.runId,
  });
}
