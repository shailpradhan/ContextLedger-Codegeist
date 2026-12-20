import { xcss } from '@forge/react';

/**
 * Shared XCSS style tokens for the ContextLedger ~440px Jira issue panel.
 * Every token here is validated against `@atlaskit/forge-react-types` (`tokens.codegen.d.ts`
 * and `BoxProps.codegen.d.ts`).
 */
export const cardStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const subtleCardStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const blueCardStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border.information',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const blueSubtleCardStyle = xcss({
  backgroundColor: 'color.background.information',
  borderColor: 'color.border.information',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.small',
  padding: 'space.100',
});

export const amberCardStyle = xcss({
  backgroundColor: 'color.background.warning',
  borderColor: 'color.border.warning',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const greenCardStyle = xcss({
  backgroundColor: 'color.background.success',
  borderColor: 'color.border.success',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const redCardStyle = xcss({
  backgroundColor: 'color.background.danger',
  borderColor: 'color.border.danger',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.150',
});

export const evidenceBoxStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.small',
  padding: 'space.100',
});

export const metricTileStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.150',
  paddingInline: 'space.100',
  minWidth: '80px',
  flexGrow: 1,
  textAlign: 'center',
});

export const skeletonLineWideStyle = xcss({
  backgroundColor: 'color.skeleton',
  borderRadius: 'radius.xsmall',
  height: '12px',
  width: '65%',
});

export const skeletonLineFullStyle = xcss({
  backgroundColor: 'color.skeleton.subtle',
  borderRadius: 'radius.xsmall',
  height: '10px',
  width: '100%',
});

export const skeletonLineMediumStyle = xcss({
  backgroundColor: 'color.skeleton.subtle',
  borderRadius: 'radius.xsmall',
  height: '10px',
  width: '80%',
});

/**
 * Maps a Jira status string to a UI Kit Lozenge appearance.
 *
 * @param {string | undefined} status - Jira issue status name.
 * @returns {'success' | 'default'}
 */
export function getStatusLozengeAppearance(status) {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (normalized === 'resolved' || normalized === 'done' || normalized === 'closed') {
    return 'success';
  }
  return 'default';
}

/**
 * Maps a candidate retrieval source ('both', 'link', 'jql') to a Tag label and color.
 *
 * @param {'both' | 'link' | 'jql' | string | undefined} source - How the issue matched.
 * @returns {{ label: string, color: 'green' | 'blue' | 'standard' }}
 */
export function getSourceTagProps(source) {
  if (source === 'both') {
    return { label: 'Link + Text', color: 'green' };
  }
  if (source === 'link') {
    return { label: 'Issue link', color: 'blue' };
  }
  return { label: 'Text match', color: 'standard' };
}

/**
 * Maps a deterministic relevance level ('High', 'Medium', 'Low') to a Tag color.
 *
 * @param {string | undefined} relevance - Candidate relevance label.
 * @returns {'blue' | 'teal' | 'grey'}
 */
export function getRelevanceTagColor(relevance) {
  const normalized = typeof relevance === 'string' ? relevance.trim().toLowerCase() : '';
  if (normalized === 'high') {
    return 'blue';
  }
  if (normalized === 'medium') {
    return 'teal';
  }
  return 'grey';
}

/**
 * Normalizes a search term entry from `termRanking.terms`, `searchTerms`, or manual input strings.
 *
 * @param {string | object} entry - Term entry from backend or state.
 * @returns {{ term: string, df: number | null, generic: boolean, fromChange: boolean, manual: boolean }}
 */
export function normalizeSearchTerm(entry) {
  if (typeof entry === 'string') {
    return { term: entry, df: null, generic: false, fromChange: false, manual: false };
  }
  if (!entry || typeof entry !== 'object') {
    return { term: '', df: null, generic: false, fromChange: false, manual: false };
  }

  const rawTerm = typeof entry.term === 'string' ? entry.term : entry.term?.term;
  const df = typeof entry.df === 'number' && Number.isFinite(entry.df) ? entry.df : null;
  const boosts = Array.isArray(entry.boosts) ? entry.boosts : [];
  const fromChange =
    boosts.includes('changed') || entry.source === 'added' || entry.source === 'removed';

  return {
    term: typeof rawTerm === 'string' ? rawTerm : '',
    df,
    generic: Boolean(entry.generic),
    fromChange,
    manual: Boolean(entry.manual || entry.source === 'manual'),
  };
}

/**
 * Formats a term's chip label concisely for a ~440px Jira issue panel.
 *
 * @param {{ term: string, df: number | null, generic: boolean, fromChange: boolean, manual: boolean }} entry
 * @returns {string}
 */
export function formatSearchTermChipText(entry) {
  const countText =
    typeof entry.df === 'number' && Number.isFinite(entry.df)
      ? `${entry.df} ${entry.df === 1 ? 'issue' : 'issues'}`
      : 'n/a';

  const parts = [entry.term, countText];
  if (entry.manual) {
    parts.push('manual');
  } else if (entry.fromChange && !entry.generic) {
    parts.push('from change');
  }
  if (entry.generic) {
    parts.push('generic');
  }
  return parts.join(' · ');
}

/**
 * Formats an ISO timestamp into a short relative string (e.g. "2 hours ago").
 *
 * @param {string | number | undefined} timestamp - ISO date string or epoch ms.
 * @returns {string}
 */
export function formatEditedTime(timestamp) {
  if (!timestamp) {
    return 'recently';
  }
  const parsedMs = new Date(timestamp).getTime();
  if (Number.isNaN(parsedMs)) {
    return String(timestamp);
  }
  const diffMinutes = Math.max(0, Math.round((Date.now() - parsedMs) / 60000));
  if (diffMinutes < 1) {
    return 'just now';
  }
  if (diffMinutes < 60) {
    return `${diffMinutes} ${diffMinutes === 1 ? 'minute' : 'minutes'} ago`;
  }
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours} ${diffHours === 1 ? 'hour' : 'hours'} ago`;
  }
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays} ${diffDays === 1 ? 'day' : 'days'} ago`;
}

/**
 * Formats an ISO timestamp into a concise HH:MM time string for audit logs and cards.
 *
 * @param {string | number | undefined} timestamp - ISO date string or epoch ms.
 * @returns {string}
 */
export function formatClockTime(timestamp) {
  if (!timestamp) {
    return '--:--';
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return String(timestamp);
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Formats a timestamp for the History tab (e.g., "Today 10:40", "Yesterday 16:05", or short date).
 *
 * @param {string | number | undefined} timestamp - ISO date string or epoch ms.
 * @returns {string}
 */
export function formatHistoryDate(timestamp) {
  if (!timestamp) {
    return 'Unknown date';
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return String(timestamp);
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / 86400000);
  const clock = formatClockTime(timestamp);

  if (dayDiff === 0) {
    return `Today ${clock}`;
  }
  if (dayDiff === 1) {
    return `Yesterday ${clock}`;
  }
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${clock}`;
}

/**
 * Formats milliseconds into seconds (e.g., `12.4 s`).
 *
 * @param {number | undefined} durationMs - Elapsed milliseconds.
 * @returns {string}
 */
export function formatDurationSeconds(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '0.0 s';
  }
  return `${(durationMs / 1000).toFixed(1)} s`;
}

/**
 * Computes a simple word-boundary prefix/suffix diff between `oldText` and `newText`
 * for inline display in the issue summary header.
 *
 * @param {string} oldText - Previous requirement text.
 * @param {string} newText - Updated requirement text.
 * @returns {{ prefix: string, added: string, removed: string, suffix: string } | null}
 */
export function computeInlineDiff(oldText, newText) {
  if (typeof oldText !== 'string' || typeof newText !== 'string') {
    return null;
  }
  const oldWords = oldText.trim().split(/\s+/).filter(Boolean);
  const newWords = newText.trim().split(/\s+/).filter(Boolean);

  let prefixCount = 0;
  while (
    prefixCount < oldWords.length &&
    prefixCount < newWords.length &&
    oldWords[prefixCount] === newWords[prefixCount]
  ) {
    prefixCount += 1;
  }

  let suffixCount = 0;
  while (
    suffixCount < oldWords.length - prefixCount &&
    suffixCount < newWords.length - prefixCount &&
    oldWords[oldWords.length - 1 - suffixCount] === newWords[newWords.length - 1 - suffixCount]
  ) {
    suffixCount += 1;
  }

  return {
    prefix: oldWords.slice(0, prefixCount).join(' '),
    added: newWords.slice(prefixCount, newWords.length - suffixCount).join(' '),
    removed: oldWords.slice(prefixCount, oldWords.length - suffixCount).join(' '),
    suffix: oldWords.slice(oldWords.length - suffixCount).join(' '),
  };
}

/**
 * Parses a canonical citation ID (`issue:PAY-14` or `page:12345`) into its kind and raw ID.
 *
 * @param {string | undefined} citationId - Citation identifier from Rovo or storage.
 * @returns {{ kind: 'issue' | 'page', id: string } | null}
 */
function parseCitationId(citationId) {
  if (typeof citationId !== 'string') {
    return null;
  }
  const match = citationId.trim().match(/^(issue|page):(.+)$/);
  if (!match) {
    return null;
  }
  return { kind: match[1], id: match[2].trim() };
}

/**
 * Computes the UI view model ON READ from either a deterministic report or a canonical
 * Rovo §3.5 report (`{ summary, items, outdatedDocs, conflictingDecisions, thinEvidence }`).
 * Never requires duplicated derived arrays in KVS.
 *
 * @param {object | null} sourceData - Pending review, runRecord, or analysis report.
 * @param {Array<object>} [fallbackPages=[]] - Optional retrieved Confluence pages used to enrich doc cards.
 */
export function normalizeReviewData(sourceData, fallbackPages = []) {
  if (!sourceData || typeof sourceData !== 'object') {
    return null;
  }

  const report =
    sourceData.report && typeof sourceData.report === 'object' ? sourceData.report : sourceData;
  const rawSource = sourceData.source || report.source;
  const source = rawSource === 'rovo' ? 'rovo' : 'deterministic';

  // Build lookup maps so canonical Rovo citations (`issue:KEY`, `page:ID`) can be enriched
  // with summary/title/space from stored retrieved snapshots or fallback pages.
  const issueByKey = new Map();
  const issueSources = [
    ...(Array.isArray(sourceData.relatedIssues) ? sourceData.relatedIssues : []),
    ...(Array.isArray(sourceData.retrieved?.issues) ? sourceData.retrieved.issues : []),
  ];
  for (const issue of issueSources) {
    if (issue && issue.key) {
      issueByKey.set(String(issue.key), issue);
    }
  }

  const pageById = new Map();
  const pageSources = [
    ...(Array.isArray(fallbackPages) ? fallbackPages : []),
    ...(Array.isArray(sourceData.relatedPages) ? sourceData.relatedPages : []),
    ...(Array.isArray(sourceData.retrieved?.pages) ? sourceData.retrieved.pages : []),
  ];
  for (const page of pageSources) {
    if (page && page.id != null) {
      const id = String(page.id);
      const existing = pageById.get(id) || {};
      pageById.set(id, { ...existing, ...page });
    }
  }

  const enrichIssueItem = (item) => {
    if (!item || typeof item !== 'object') {
      return null;
    }
    const parsed = parseCitationId(item.citationId);
    const key = item.key || (parsed?.kind === 'issue' ? parsed.id : '');
    const candidate = key ? issueByKey.get(String(key)) : null;
    const citations = Array.isArray(item.citations)
      ? item.citations
      : item.citationId
        ? [item.citationId]
        : key
          ? [key]
          : [];

    return {
      ...item,
      key,
      summary: item.summary || candidate?.summary || candidate?.title || '',
      quote: typeof item.quote === 'string' ? item.quote : '',
      citations,
    };
  };

  const enrichDocItem = (doc) => {
    if (!doc || typeof doc !== 'object') {
      return null;
    }
    const parsed = parseCitationId(doc.citationId);
    const id = doc.id != null ? String(doc.id) : parsed?.kind === 'page' ? parsed.id : '';
    const candidate = id ? pageById.get(id) : null;
    const isDecision = Boolean(
      doc.isDecision ||
        candidate?.isDecision ||
        (Array.isArray(doc.labels) && doc.labels.includes('decision')) ||
        (Array.isArray(candidate?.labels) && candidate.labels.includes('decision'))
    );
    const citations = Array.isArray(doc.citations)
      ? doc.citations
      : doc.citationId
        ? [doc.citationId]
        : id
          ? [`page:${id}`]
          : [];

    return {
      ...doc,
      id,
      title:
        doc.title ||
        candidate?.title ||
        doc.citationId ||
        (id ? `Page ${id}` : 'Confluence page'),
      space: doc.space || doc.spaceKey || candidate?.spaceKey || candidate?.space || '',
      isDecision,
      summary: doc.summary || doc.reason || candidate?.excerpt || '',
      quote: typeof doc.quote === 'string' ? doc.quote : '',
      citations,
    };
  };

  // Canonical Rovo §3.5 reports supply `items[]`; unrelated items are excluded from the view.
  const hasCanonicalItems = Array.isArray(report.items);
  const affectedIssues = hasCanonicalItems
    ? report.items
        .filter((item) => item && item.classification === 'affected')
        .map(enrichIssueItem)
        .filter(Boolean)
    : (Array.isArray(report.affectedIssues) ? report.affectedIssues : [])
        .map(enrichIssueItem)
        .filter(Boolean);

  const possiblyAffected = hasCanonicalItems
    ? report.items
        .filter((item) => item && item.classification === 'possibly_affected')
        .map(enrichIssueItem)
        .filter(Boolean)
    : (Array.isArray(report.possiblyAffected)
        ? report.possiblyAffected
        : Array.isArray(report.possibleIssues)
          ? report.possibleIssues
          : []
      )
        .map(enrichIssueItem)
        .filter(Boolean);

  const outdatedDocs = (Array.isArray(report.outdatedDocs) ? report.outdatedDocs : [])
    .map(enrichDocItem)
    .filter(Boolean);
  const conflicts = (Array.isArray(report.conflicts)
    ? report.conflicts
    : Array.isArray(report.conflictingDecisions)
      ? report.conflictingDecisions
      : []
  )
    .map(enrichDocItem)
    .filter(Boolean);

  const proposals = Array.isArray(sourceData.proposals)
    ? sourceData.proposals
    : Array.isArray(report.proposals)
      ? report.proposals
      : [];

  const rawCitations = sourceData.citations || report.citations || null;
  const citationsValid =
    typeof rawCitations?.valid === 'number'
      ? rawCitations.valid
      : typeof report.citationsValid === 'number'
        ? report.citationsValid
        : typeof report.verifiedCitations === 'number'
          ? report.verifiedCitations
          : 0;
  const citationsTotal =
    typeof rawCitations?.total === 'number'
      ? rawCitations.total
      : typeof report.citationsTotal === 'number'
        ? report.citationsTotal
        : typeof report.totalCitations === 'number'
          ? report.totalCitations
          : 0;

  // Preserve optional Rovo citation verification counters only when actually present.
  const snippetValid =
    typeof rawCitations?.snippetValid === 'number' ? rawCitations.snippetValid : undefined;
  const dropped = typeof rawCitations?.dropped === 'number' ? rawCitations.dropped : undefined;
  const unverifiable =
    typeof rawCitations?.unverifiable === 'number' ? rawCitations.unverifiable : undefined;

  const proposalHash =
    typeof sourceData.proposalHash === 'string'
      ? sourceData.proposalHash
      : typeof report.proposalHash === 'string'
        ? report.proposalHash
        : '';

  return {
    runId: sourceData.runId || report.runId || '',
    proposalId: sourceData.proposalId || report.proposalId || '',
    proposalHash,
    source,
    summary: typeof report.summary === 'string' ? report.summary : '',
    thinEvidence: Boolean(report.thinEvidence ?? sourceData.thinEvidence),
    candidateCount:
      typeof report.candidateCount === 'number'
        ? report.candidateCount
        : hasCanonicalItems
          ? report.items.length + outdatedDocs.length + conflicts.length
          : affectedIssues.length + possiblyAffected.length + outdatedDocs.length + conflicts.length,
    verifiedCitations: citationsValid,
    totalCitations: citationsTotal,
    snippetValid,
    dropped,
    unverifiable,
    affectedCount:
      typeof report.affected === 'number'
        ? report.affected
        : typeof report.counts?.affected === 'number'
          ? report.counts.affected
          : affectedIssues.length,
    possibleCount:
      typeof report.possible === 'number'
        ? report.possible
        : typeof report.counts?.possible === 'number'
          ? report.counts.possible
          : possiblyAffected.length,
    outdatedCount:
      typeof report.outdatedDocs === 'number'
        ? report.outdatedDocs
        : typeof report.counts?.outdatedDocs === 'number'
          ? report.counts.outdatedDocs
          : outdatedDocs.length,
    conflictCount:
      typeof report.conflicts === 'number'
        ? report.conflicts
        : typeof report.counts?.conflict === 'number'
          ? report.counts.conflict
          : conflicts.length,
    affectedIssues,
    possiblyAffected,
    outdatedDocs,
    conflicts,
    proposals,
  };
}

/**
 * Builds the initial checkbox selection map for Screen 2 proposed actions.
 * Safe actions default to checked; risky text-changing actions default to unchecked.
 *
 * @param {Array<object>} proposals - Proposed actions.
 * @returns {Record<string, boolean>}
 */
export function buildInitialActionSelections(proposals) {
  const initial = {};
  for (let i = 0; i < proposals.length; i += 1) {
    const action = proposals[i];
    const actionId = action?.id || `action-${i}`;
    const isRisky = Boolean(action?.changesText || action?.risky);
    initial[actionId] = !isRisky;
  }
  return initial;
}

/**
 * Extracts deduplicated citation strings from an affected item or proposed action.
 *
 * @param {object} item - Report entry or proposed action.
 * @returns {string[]}
 */
export function extractCitations(item) {
  const list = Array.isArray(item?.citations)
    ? item.citations
    : item?.citation
      ? [item.citation]
      : item?.key
        ? [item.key]
        : [];
  const seen = new Set();
  const result = [];
  for (const raw of list) {
    const label = typeof raw === 'string' ? raw : raw?.label || raw?.key || raw?.title || '';
    if (label && !seen.has(label)) {
      seen.add(label);
      result.push(label);
    }
  }
  return result;
}

/**
 * Determines the highest step reached (1..4) and optional failed step (1..4) for a run/UI state.
 *
 * @param {object | null} runRecord - Current active run record.
 * @param {boolean} hasAppliedActions - Whether actions have been applied (Screen 4).
 * @param {boolean} hasReviewReport - Whether a review report is available (Screen 2).
 * @returns {{ reachedStep: 1 | 2 | 3 | 4, failedStep: number | null }}
 */
export function deriveProgressState(runRecord, hasAppliedActions, hasReviewReport) {
  if (hasAppliedActions || (Array.isArray(runRecord?.actions) && runRecord.actions.length > 0)) {
    return { reachedStep: 4, failedStep: null };
  }
  if (runRecord?.status === 'failed') {
    const stage = runRecord.stage;
    const failedStep = stage === 'retrieving' ? 1 : stage === 'preparing' ? 3 : 2;
    return { reachedStep: failedStep, failedStep };
  }
  if (hasReviewReport || runRecord?.status === 'done' || runRecord?.status === 'report_ready') {
    return { reachedStep: 3, failedStep: null };
  }
  if (runRecord?.status === 'awaiting_agent') {
    return { reachedStep: 2, failedStep: null };
  }
  if (runRecord?.status === 'running') {
    const reachedStep = runRecord.stage === 'retrieving' ? 1 : 2;
    return { reachedStep, failedStep: null };
  }
  return { reachedStep: 1, failedStep: null };
}
