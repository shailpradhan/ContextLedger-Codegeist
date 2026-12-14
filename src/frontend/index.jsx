import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

/**
 * Maps a retrieval source ('both', 'link', 'jql') to a UI Kit Lozenge appearance and label.
 *
 * @param {'both' | 'link' | 'jql'} source - How the related issue was discovered.
 * @returns {{ appearance: string, label: string }}
 */
function getSourceBadge(source) {
  if (source === 'both') {
    return { appearance: 'success', label: 'Link + JQL' };
  }
  if (source === 'link') {
    return { appearance: 'inprogress', label: 'Issue Link' };
  }
  return { appearance: 'default', label: 'JQL Match' };
}

/**
 * Column definitions for the UI Kit DynamicTable displaying related Jira issues.
 * We omit the Type column so the table has room for the explicit Relation direction
 * and the one-line "Why matched" snippet without cramping on narrow issue panels.
 */
const RELATED_ISSUES_HEAD = {
  cells: [
    { key: 'key', content: 'Key', isSortable: true },
    { key: 'summary', content: 'Summary', isSortable: true },
    { key: 'status', content: 'Status', isSortable: true },
    { key: 'source', content: 'Match Source', isSortable: true },
    { key: 'relation', content: 'Relation' },
    { key: 'whyMatched', content: 'Why matched' },
  ],
};

/**
 * Normalizes a search term entry returned by `findRelatedIssues`.
 * The backend returns `{ term, reason }` objects, but we also guard against
 * plain strings so the UI remains resilient.
 *
 * @param {string | { term?: string, reason?: string }} entry - Search term item.
 * @returns {{ term: string, reason: string }}
 */
function normalizeSearchTerm(entry) {
  if (typeof entry === 'string') {
    return { term: entry, reason: '' };
  }
  if (!entry || typeof entry !== 'object') {
    return { term: '', reason: '' };
  }
  const rawTerm = typeof entry.term === 'string' ? entry.term : entry.term?.term;
  const rawReason = typeof entry.reason === 'string' ? entry.reason : '';
  return {
    term: typeof rawTerm === 'string' ? rawTerm : '',
    reason: rawReason,
  };
}

/**
 * Main UI Kit component rendered inside the Jira issue panel.
 * Auto-loads the current issue summary on open, lets the user add the `requirement`
 * label if missing, and runs `findRelatedIssues` when the user clicks "Analyze impact".
 */
const App = () => {
  const context = useProductContext();
  const issueKey = context?.extension?.issue?.key;

  const [issue, setIssue] = useState(null);
  const [loadingIssue, setLoadingIssue] = useState(false);
  const [issueError, setIssueError] = useState(null);

  // Track loading and error states separately for the "Add label" action
  // so it never blocks or hides the rest of the issue panel.
  const [addingLabel, setAddingLabel] = useState(false);
  const [addLabelError, setAddLabelError] = useState(null);

  const [analysis, setAnalysis] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState(null);

  // Auto-load the current issue's summary and labels as soon as Jira context is ready.
  useEffect(() => {
    if (!issueKey) {
      return;
    }

    let cancelled = false;
    setLoadingIssue(true);
    setIssueError(null);
    setAddLabelError(null);

    invoke('getIssueSummary', { issueKey })
      .then((data) => {
        if (!cancelled) {
          setIssue(data);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setIssueError(err?.message || 'Failed to load issue details.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingIssue(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [issueKey]);

  /**
   * Calls the backend `addRequirementLabel` resolver to add the `requirement` label
   * to the current Jira issue, then updates local `issue` state so the banner
   * immediately disappears and the green `requirement` Lozenge appears.
   */
  const handleAddRequirementLabel = async () => {
    if (!issueKey || addingLabel) {
      return;
    }

    setAddingLabel(true);
    setAddLabelError(null);

    try {
      const result = await invoke('addRequirementLabel', { issueKey });
      const addedLabel = result?.label || 'requirement';

      // Update local issue state immutably without needing an extra round-trip fetch.
      setIssue((prev) => {
        if (!prev) {
          return prev;
        }
        const existingLabels = Array.isArray(prev.labels) ? prev.labels : [];
        const nextLabels = existingLabels.includes(addedLabel)
          ? existingLabels
          : [...existingLabels, addedLabel];
        return {
          ...prev,
          labels: nextLabels,
          hasRequirementLabel: true,
        };
      });
    } catch (err) {
      setAddLabelError(err?.message || 'Failed to add requirement label.');
    } finally {
      setAddingLabel(false);
    }
  };

  /**
   * Triggers impact analysis by invoking `findRelatedIssues` for the current issue.
   */
  const handleAnalyzeImpact = async () => {
    if (!issueKey) {
      return;
    }
    setAnalyzing(true);
    setAnalysisError(null);

    try {
      const result = await invoke('findRelatedIssues', { issueKey });
      setAnalysis(result);
    } catch (err) {
      setAnalysisError(err?.message || 'Failed to retrieve related issues.');
    } finally {
      setAnalyzing(false);
    }
  };

  if (!context) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="small" />
        <Text>Loading Jira context...</Text>
      </Inline>
    );
  }

  // Transform each related issue into a DynamicTable row.
  // `item.relation` already includes the explicit direction (e.g. "DESIGN-1 blocks"
  // or "DESIGN-1 is blocked by"), and `item.whyMatched` holds the one-line snippet.
  const rows = (analysis?.relatedIssues || []).map((item) => {
    const sourceBadge = getSourceBadge(item.source);
    return {
      key: item.key,
      cells: [
        { key: 'key', content: <Strong>{item.key}</Strong> },
        { key: 'summary', content: item.summary },
        {
          key: 'status',
          content: <Lozenge>{item.status}</Lozenge>,
        },
        {
          key: 'source',
          content: (
            <Lozenge appearance={sourceBadge.appearance}>{sourceBadge.label}</Lozenge>
          ),
        },
        { key: 'relation', content: item.relation || '-' },
        { key: 'whyMatched', content: item.whyMatched || '-' },
      ],
    };
  });

  // Cap displayed search terms to the top 5 and normalize `{ term, reason }` entries.
  const displayedSearchTerms = (analysis?.searchTerms || [])
    .slice(0, 5)
    .map(normalizeSearchTerm)
    .filter((entry) => entry.term);

  return (
    <Box paddingBlock="space.100">
      <Stack space="space.200">
        {/* Current issue header */}
        {loadingIssue && (
          <Inline space="space.100" alignBlock="center">
            <Spinner size="small" />
            <Text>Reading {issueKey}...</Text>
          </Inline>
        )}

        {issueError && (
          <SectionMessage appearance="error" title="Could not load issue">
            <Text>{issueError}</Text>
          </SectionMessage>
        )}

        {issue && (
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Heading as="h3">{issue.key}</Heading>
              <Lozenge>{issue.status}</Lozenge>
              {issue.hasRequirementLabel && (
                <Lozenge appearance="success">requirement</Lozenge>
              )}
            </Inline>
            <Text>{issue.summary}</Text>

            {!issue.hasRequirementLabel && (
              <SectionMessage appearance="information" title="Not labeled as a requirement">
                <Stack space="space.100">
                  <Text>
                    Add the <Strong>requirement</Strong> label to mark this issue for automatic
                    impact tracking. You can still run manual retrieval below.
                  </Text>
                  <Inline space="space.100" alignBlock="center">
                    <Button
                      appearance="default"
                      isDisabled={addingLabel}
                      onClick={handleAddRequirementLabel}
                    >
                      {addingLabel ? 'Adding label...' : 'Add label'}
                    </Button>
                    {addingLabel && <Spinner size="small" />}
                  </Inline>
                </Stack>
              </SectionMessage>
            )}

            {addLabelError && (
              <SectionMessage appearance="error" title="Could not add requirement label">
                <Text>{addLabelError}</Text>
              </SectionMessage>
            )}
          </Stack>
        )}

        {/* Manual trigger button */}
        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            isDisabled={!issueKey || analyzing}
            onClick={handleAnalyzeImpact}
          >
            {analyzing ? 'Finding related issues...' : 'Analyze impact'}
          </Button>
          {analyzing && <Spinner size="small" />}
        </Inline>

        {analysisError && (
          <SectionMessage appearance="error" title="Related issue search failed">
            <Text>{analysisError}</Text>
          </SectionMessage>
        )}

        {/* Retrieval results */}
        {analysis && (
          <Stack space="space.150">
            {displayedSearchTerms.length > 0 && (
              <Stack space="space.075">
                <Text>
                  <Strong>Top search terms used (project {analysis.issue?.projectKey}):</Strong>
                </Text>
                <Stack space="space.050">
                  {displayedSearchTerms.map((entry, index) => (
                    <Inline
                      key={`${entry.term}-${index}`}
                      space="space.100"
                      alignBlock="center"
                      shouldWrap
                    >
                      <Tag text={entry.term} />
                      {entry.reason ? <Text>{entry.reason}</Text> : null}
                    </Inline>
                  ))}
                </Stack>
              </Stack>
            )}

            <Heading as="h4">
              Related Jira issues ({analysis.relatedIssues?.length || 0})
            </Heading>

            {rows.length > 0 ? (
              <DynamicTable
                head={RELATED_ISSUES_HEAD}
                rows={rows}
                rowsPerPage={10}
                isFixedSize
              />
            ) : (
              <SectionMessage appearance="information" title="No related issues found">
                <Text>
                  No linked issues or project JQL matches were found for {issueKey}.
                </Text>
              </SectionMessage>
            )}
          </Stack>
        )}
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
