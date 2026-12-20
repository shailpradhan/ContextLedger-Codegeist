import React, { useEffect, useState } from 'react';
import {
  Box,
  Button,
  CodeBlock,
  Heading,
  Inline,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
} from '@forge/react';
import {
  cardStyle,
  formatDurationSeconds,
  formatHistoryDate,
  metricTileStyle,
  redCardStyle,
  subtleCardStyle,
} from '../styles.js';

/**
 * Summarizes the run's input text change or manual mode for the collapsed History card title.
 *
 * @param {object} run - Run trace record.
 * @returns {string}
 */
function formatRunTitleSuffix(run) {
  const oldText = run?.inputs?.oldText || run?.changeRecord?.oldText;
  const newText = run?.inputs?.newText || run?.changeRecord?.newText;
  if (oldText && newText && oldText !== newText) {
    const shortOld = oldText.length > 24 ? `${oldText.slice(0, 22)}...` : oldText;
    const shortNew = newText.length > 24 ? `${newText.slice(0, 22)}...` : newText;
    return `${shortOld} → ${shortNew}`;
  }
  return run?.trigger === 'auto' ? 'Auto' : 'Manual';
}

/**
 * Computes the outcome tag props for a run card in the History tab.
 *
 * @param {object} run - Run trace record.
 * @returns {{ text: string, color: 'green' | 'yellow' | 'red' | 'blue' | 'grey' }}
 */
function getOutcomeTagProps(run) {
  const actions = Array.isArray(run?.actions) ? run.actions : [];
  const doneCount = actions.filter((act) => act.status === 'done').length;
  const proposedCount = Array.isArray(run?.proposed)
    ? run.proposed.length
    : typeof run?.proposed === 'number' && run.proposed > 0
      ? run.proposed
      : actions.length;

  if (run?.status === 'failed') {
    return { text: 'Failed', color: 'red' };
  }
  if (run?.status === 'cancelled') {
    return { text: 'Cancelled', color: 'grey' };
  }
  if (run?.status === 'running') {
    return { text: 'Running', color: 'blue' };
  }
  if (run?.status === 'awaiting_agent') {
    return { text: 'Awaiting Rovo', color: 'blue' };
  }
  if (actions.length > 0 && doneCount > 0) {
    const color = doneCount === proposedCount ? 'green' : 'yellow';
    return { text: `Applied ${doneCount} of ${proposedCount}`, color };
  }
  return { text: 'Report only', color: 'blue' };
}

/**
 * Determines whether a run belongs to the 'Applied' or 'Failed' filter buckets.
 *
 * @param {object} run - Run trace record.
 */
function matchesFilter(run, filter) {
  if (filter === 'all') {
    return true;
  }
  const actions = Array.isArray(run?.actions) ? run.actions : [];
  const hasApplied = actions.some((act) => act.status === 'done' || act.status === 'undone');
  const hasFailedAction = actions.some((act) => act.status === 'failed');

  if (filter === 'applied') {
    const approvedCount = Array.isArray(run?.approved)
      ? run.approved.length
      : typeof run?.approved === 'number'
        ? run.approved
        : 0;
    return hasApplied || (approvedCount > 0 && actions.length > 0);
  }
  if (filter === 'failed') {
    return run?.status === 'failed' || hasFailedAction;
  }
  return true;
}

/**
 * Renders Screen 6: History tab with filter chips, summary tiles, expandable run trace cards,
 * inline JSON `CodeBlock` trace viewer ("Copy trace"), Re-run, and Open results.
 *
 * @param {{
 *   runs: Array<object>,
 *   summary?: { total?: number, applied?: number, failed?: number },
 *   loading?: boolean,
 *   error?: string | null,
 *   highlightedRunId?: string | null,
 *   onRefreshHistory: () => void,
 *   onRerun: (run: object) => void,
 *   onOpenResults: (run: object) => void
 * }} props
 */
const HistoryTab = ({
  runs = [],
  summary,
  loading = false,
  error = null,
  highlightedRunId = null,
  onRefreshHistory,
  onRerun,
  onOpenResults,
}) => {
  const [filter, setFilter] = useState('all');
  const [expandedRuns, setExpandedRuns] = useState({});
  const [visibleTraceJson, setVisibleTraceJson] = useState({});

  // Auto-expand a run when navigated from Screen 4's "View full trace in History" link.
  useEffect(() => {
    if (highlightedRunId) {
      setExpandedRuns((prev) => ({ ...prev, [highlightedRunId]: true }));
    }
  }, [highlightedRunId]);

  const totalCount =
    typeof summary?.total === 'number' ? summary.total : runs.length;
  const appliedCount =
    typeof summary?.applied === 'number'
      ? summary.applied
      : runs.filter((run) => matchesFilter(run, 'applied')).length;
  const failedCount =
    typeof summary?.failed === 'number'
      ? summary.failed
      : runs.filter((run) => matchesFilter(run, 'failed')).length;

  const filteredRuns = runs.filter((run) => matchesFilter(run, filter));

  const toggleRunExpanded = (runId) => {
    setExpandedRuns((prev) => ({ ...prev, [runId]: !prev[runId] }));
  };

  const toggleTraceJson = (runId) => {
    setVisibleTraceJson((prev) => ({ ...prev, [runId]: !prev[runId] }));
  };

  return (
    <Stack space="space.200">
      {/* Filter chips + refresh */}
      <Inline spread="space-between" alignBlock="center" shouldWrap>
        <Inline space="space.075" alignBlock="center" shouldWrap>
          <Button
            appearance={filter === 'all' ? 'primary' : 'default'}
            spacing="compact"
            onClick={() => setFilter('all')}
          >
            All
          </Button>
          <Button
            appearance={filter === 'applied' ? 'primary' : 'default'}
            spacing="compact"
            onClick={() => setFilter('applied')}
          >
            Applied
          </Button>
          <Button
            appearance={filter === 'failed' ? 'primary' : 'default'}
            spacing="compact"
            onClick={() => setFilter('failed')}
          >
            Failed
          </Button>
        </Inline>
        <Button
          appearance="subtle"
          spacing="compact"
          isDisabled={loading}
          onClick={onRefreshHistory}
        >
          Refresh
        </Button>
      </Inline>

      {/* 3 summary tiles: Runs, Applied, Failed */}
      <Inline space="space.100" shouldWrap>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{totalCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Runs
            </Text>
          </Stack>
        </Box>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{appliedCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Applied
            </Text>
          </Stack>
        </Box>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{failedCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Failed
            </Text>
          </Stack>
        </Box>
      </Inline>

      {loading && (
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text size="small">Loading run history...</Text>
        </Inline>
      )}

      {error && (
        <SectionMessage appearance="error" title="Could not load run history">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {!loading && !error && filteredRuns.length === 0 && (
        <Box xcss={subtleCardStyle}>
          <Text size="small" color="color.text.subtle">
            No runs match this filter yet.
          </Text>
        </Box>
      )}

      {/* Run trace cards */}
      <Stack space="space.100">
        {filteredRuns.map((run, idx) => {
          const runId = run?.runId || `run-${idx}`;
          const isExpanded = Boolean(expandedRuns[runId]);
          const showJson = Boolean(visibleTraceJson[runId]);
          const isFailed = run?.status === 'failed';
          const outcomeTag = getOutcomeTagProps(run);
          const triggerLabel = run?.trigger === 'auto' ? 'Auto' : 'Manual';

          const actions = Array.isArray(run?.actions) ? run.actions : [];
          const doneActionsCount = actions.filter((act) => act.status === 'done').length;
          const failedActionsCount = actions.filter((act) => act.status === 'failed').length;

          const rawTermsList = Array.isArray(run?.inputs?.terms) && run.inputs.terms.length > 0
            ? run.inputs.terms
            : Array.isArray(run?.inputs?.manualTerms)
              ? run.inputs.manualTerms
              : Array.isArray(run?.termRanking?.terms)
                ? run.termRanking.terms
                : [];
          const termsList = rawTermsList
            .map((entry) => (typeof entry === 'string' ? entry : entry?.term || ''))
            .filter(Boolean);
          const inputDescription = run?.inputs?.oldText
            ? `old and new description; terms ${termsList.join(', ') || 'auto'}`
            : `manual; terms ${termsList.join(', ') || 'summary'}`;

          const issuesCount = Array.isArray(run?.retrieved?.issues)
            ? run.retrieved.issues.length
            : typeof run?.retrieved?.issues === 'number'
              ? run.retrieved.issues
              : run?.relatedIssues?.length || 0;
          const pagesCount = Array.isArray(run?.retrieved?.pages)
            ? run.retrieved.pages.length
            : typeof run?.retrieved?.pages === 'number'
              ? run.retrieved.pages
              : run?.relatedPages?.length || 0;
          const hasCanonicalItems = Array.isArray(run?.report?.items);
          const affectedCount =
            run?.report?.affected ??
            run?.report?.counts?.affected ??
            (hasCanonicalItems
              ? run.report.items.filter((item) => item?.classification === 'affected').length
              : run?.report?.affectedIssues?.length ?? 0);
          const possibleCount =
            run?.report?.possible ??
            run?.report?.counts?.possible ??
            (hasCanonicalItems
              ? run.report.items.filter((item) => item?.classification === 'possibly_affected').length
              : run?.report?.possiblyAffected?.length ??
                run?.report?.possibleIssues?.length ??
                0);
          const docsCount =
            typeof run?.report?.outdatedDocs === 'number'
              ? run.report.outdatedDocs
              : run?.report?.counts?.outdatedDocs ??
                (Array.isArray(run?.report?.outdatedDocs) ? run.report.outdatedDocs.length : 0);
          const conflictsCount =
            typeof run?.report?.conflicts === 'number'
              ? run.report.conflicts
              : run?.report?.counts?.conflict ??
                (Array.isArray(run?.report?.conflictingDecisions)
                  ? run.report.conflictingDecisions.length
                  : Array.isArray(run?.report?.conflicts)
                    ? run.report.conflicts.length
                    : 0);

          const citationsValid =
            run?.citations?.valid ??
            run?.report?.citationsValid ??
            run?.report?.verifiedCitations ??
            0;
          const citationsTotal =
            run?.citations?.total ??
            run?.report?.citationsTotal ??
            run?.report?.totalCitations ??
            0;
          const approvedCount = Array.isArray(run?.approved)
            ? run.approved.length
            : typeof run?.approved === 'number'
              ? run.approved
              : doneActionsCount + failedActionsCount;
          const proposedCount = Array.isArray(run?.proposed)
            ? run.proposed.length
            : typeof run?.proposed === 'number'
              ? run.proposed
              : run?.proposals?.length || actions.length;

          const actorName = run?.events?.find((ev) => ev?.actor)?.actor || '';
          const metaParts = [formatHistoryDate(run?.startedAt)];
          if (isFailed && run?.error?.code) {
            metaParts.push(run.error.code);
          }
          if (actorName) {
            metaParts.push(actorName);
          }
          metaParts.push(`Run ${runId}`);

          return (
            <Box key={runId} xcss={isFailed ? redCardStyle : cardStyle}>
              <Stack space="space.100">
                {/* Collapsed header */}
                <Stack space="space.050">
                  <Inline spread="space-between" alignBlock="center" shouldWrap>
                    <Inline space="space.075" alignBlock="center" shouldWrap>
                      <Button
                        appearance="subtle"
                        spacing="compact"
                        onClick={() => toggleRunExpanded(runId)}
                      >
                        {isExpanded ? '▼' : '▶'}
                      </Button>
                      <Strong>{run?.issueKey || 'Issue'}</Strong>
                      <Text size="small">{`· ${formatRunTitleSuffix(run)}`}</Text>
                    </Inline>
                    <Inline space="space.075" alignBlock="center" shouldWrap>
                      {run?.source === 'rovo' && <Tag text="Rovo" color="purple" />}
                      {run?.source === 'deterministic' && <Tag text="Basic" color="grey" />}
                      <Tag text={triggerLabel} color="grey" />
                      <Tag text={outcomeTag.text} color={outcomeTag.color} />
                    </Inline>
                  </Inline>
                  <Text size="small" color="color.text.subtle">
                    {metaParts.join(' · ')}
                  </Text>
                </Stack>

                {/* Expanded TRACE body */}
                {isExpanded && (
                  <Stack space="space.100">
                    <Text size="small" weight="bold" color="color.text.subtle">
                      TRACE
                    </Text>
                    <Stack space="space.025">
                      <Text size="small">{`Inputs: ${inputDescription}`}</Text>
                      <Text size="small">{`Retrieved: ${issuesCount} issues, ${pagesCount} pages`}</Text>
                      <Text size="small">
                        {`Report: ${affectedCount} affected, ${possibleCount} possible, ${docsCount} docs, ${conflictsCount} conflict`}
                      </Text>
                      <Text size="small">{`Citations: ${citationsValid} of ${citationsTotal} verified`}</Text>
                      <Text size="small">{`Approved: ${approvedCount} of ${proposedCount}`}</Text>
                      <Text size="small">{`Actions: ${doneActionsCount} done, ${failedActionsCount} failed`}</Text>
                      <Text size="small">{`Duration: ${formatDurationSeconds(run?.durationMs)}`}</Text>
                    </Stack>

                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      <Button appearance="default" onClick={() => onRerun(run)}>
                        Re-run
                      </Button>
                      <Button appearance="default" onClick={() => toggleTraceJson(runId)}>
                        {showJson ? 'Hide trace JSON' : 'Copy trace'}
                      </Button>
                      <Button appearance="subtle" onClick={() => onOpenResults(run)}>
                        Open results
                      </Button>
                    </Inline>

                    {showJson && (
                      <CodeBlock
                        language="json"
                        text={JSON.stringify(run, null, 2)}
                        shouldWrapLongLines
                      />
                    )}
                  </Stack>
                )}
              </Stack>
            </Box>
          );
        })}
      </Stack>
    </Stack>
  );
};

export default HistoryTab;
