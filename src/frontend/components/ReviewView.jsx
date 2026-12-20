import React from 'react';
import {
  Box,
  Button,
  Checkbox,
  Heading,
  Inline,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
} from '@forge/react';
import {
  amberCardStyle,
  cardStyle,
  evidenceBoxStyle,
  extractCitations,
  greenCardStyle,
  metricTileStyle,
} from '../styles.js';

/**
 * Renders Screen 2: Review and approve impact report, collapsed-by-default evidence toggles,
 * outdated docs / conflicting decisions, proposed actions checklist, and green Apply bar.
 * Supports `readOnly` mode when viewed from a completed run or past progress step.
 *
 * @param {{
 *   reviewData: object,
 *   expandedEvidence: Record<string, boolean>,
 *   onToggleEvidence: (key: string) => void,
 *   selectedActions: Record<string, boolean>,
 *   onToggleAction: (actionId: string) => void,
 *   applying?: boolean,
 *   rejecting?: boolean,
 *   readOnly?: boolean,
 *   appliedActions?: Array<object>,
 *   onApplySelected: () => void,
 *   onRejectAll: () => void
 * }} props
 */
const ReviewView = ({
  reviewData,
  expandedEvidence,
  onToggleEvidence,
  selectedActions,
  onToggleAction,
  applying = false,
  rejecting = false,
  readOnly = false,
  appliedActions = [],
  onApplySelected,
  onRejectAll,
}) => {
  const selectedCount = reviewData.proposals.filter((action, index) => {
    const id = action?.id || `action-${index}`;
    return Boolean(selectedActions[id]);
  }).length;

  // Map final applied action statuses by id so Step 3 read-only view after Apply
  // shows each proposal's final outcome (`Done`, `Failed`, `Undone`, `Skipped`).
  const actionOutcomeById = {};
  for (const act of appliedActions) {
    if (act?.id) {
      actionOutcomeById[act.id] = act.status;
    }
  }

  const isRovoSource = reviewData.source === 'rovo';
  const hasSnippetCount = typeof reviewData.snippetValid === 'number';
  const hasUnverifiableCount =
    typeof reviewData.unverifiable === 'number' && reviewData.unverifiable > 0;

  return (
    <Stack space="space.200">
      {/* Green Impact report summary card */}
      <Box xcss={greenCardStyle}>
        <Stack space="space.050">
          <Inline space="space.075" alignBlock="center" shouldWrap>
            <Text weight="bold">Impact report</Text>
            <Tag
              text={isRovoSource ? 'Rovo' : 'Basic'}
              color={isRovoSource ? 'purple' : 'grey'}
            />
          </Inline>
          <Inline space="space.075" alignBlock="center" shouldWrap>
            <Text size="small" color="color.text.subtle">
              {`Analyzed ${reviewData.candidateCount} ${
                reviewData.candidateCount === 1 ? 'candidate' : 'candidates'
              } ·`}
            </Text>
            <Text size="small" color="color.text.success" weight="medium">
              {`${reviewData.verifiedCitations} of ${reviewData.totalCitations} citations verified`}
            </Text>
            {hasSnippetCount && (
              <Text size="small" color="color.text.subtle">
                {`· ${reviewData.snippetValid} ${
                  reviewData.snippetValid === 1 ? 'snippet' : 'snippets'
                } verified`}
              </Text>
            )}
            {hasUnverifiableCount && (
              <Text size="small" color="color.text.warning">
                {`· ${reviewData.unverifiable} unverifiable`}
              </Text>
            )}
          </Inline>
        </Stack>
      </Box>

      {/* Thin evidence notice when the agent reports limited matching context */}
      {reviewData.thinEvidence && (
        <Box xcss={amberCardStyle}>
          <Text size="small">
            Thin evidence: limited matching context was found for this change.
          </Text>
        </Box>
      )}

      {/* 4 metric count tiles */}
      <Inline space="space.100" shouldWrap>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{reviewData.affectedCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Affected
            </Text>
          </Stack>
        </Box>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{reviewData.possibleCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Possible
            </Text>
          </Stack>
        </Box>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{reviewData.outdatedCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Outdated docs
            </Text>
          </Stack>
        </Box>
        <Box xcss={metricTileStyle}>
          <Stack space="space.025" alignInline="center">
            <Heading as="h3">{reviewData.conflictCount}</Heading>
            <Text size="small" color="color.text.subtle">
              Conflict
            </Text>
          </Stack>
        </Box>
      </Inline>

      {/* AFFECTED ISSUES */}
      {reviewData.affectedIssues.length > 0 && (
        <Stack space="space.100">
          <Text size="small" weight="bold" color="color.text.subtle">
            AFFECTED ISSUES
          </Text>
          {reviewData.affectedIssues.map((item, idx) => {
            const evidenceKey = `affected:${item.key || idx}`;
            const isExpanded = Boolean(expandedEvidence[evidenceKey]);
            const citations = extractCitations(item);
            const snippet = item.evidence || item.snippet || item.whyMatched;

            return (
              <Box key={evidenceKey} xcss={cardStyle}>
                <Stack space="space.075">
                  <Inline space="space.075" alignBlock="center" shouldWrap>
                    <Strong>{item.key}</Strong>
                    <Tag text="Affected" color="red" />
                    <Text>{item.summary}</Text>
                  </Inline>
                  <Inline>
                    <Button
                      appearance="subtle"
                      spacing="compact"
                      onClick={() => onToggleEvidence(evidenceKey)}
                    >
                      {isExpanded ? '▼ Hide evidence' : '▶ View evidence'}
                    </Button>
                  </Inline>
                  {isExpanded && (
                    <Box xcss={evidenceBoxStyle}>
                      <Stack space="space.075">
                        {item.quote && (
                          <Text size="small">{`“${item.quote}”`}</Text>
                        )}
                        {snippet && snippet !== item.quote && (
                          <Text size="small" color="color.text.subtle">
                            {snippet}
                          </Text>
                        )}
                        {item.reason && item.reason !== snippet && item.reason !== item.quote && (
                          <Text size="small" color="color.text.subtle">
                            {item.reason}
                          </Text>
                        )}
                        {citations.length > 0 && (
                          <Inline space="space.050" shouldWrap>
                            {citations.map((citation) => (
                              <Tag key={citation} text={citation} color="grey" />
                            ))}
                          </Inline>
                        )}
                      </Stack>
                    </Box>
                  )}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}

      {/* POSSIBLY AFFECTED */}
      {reviewData.possiblyAffected.length > 0 && (
        <Stack space="space.100">
          <Text size="small" weight="bold" color="color.text.subtle">
            POSSIBLY AFFECTED
          </Text>
          {reviewData.possiblyAffected.map((item, idx) => {
            const evidenceKey = `possible:${item.key || idx}`;
            const isExpanded = Boolean(expandedEvidence[evidenceKey]);
            const citations = extractCitations(item);
            const snippet = item.evidence || item.snippet || item.whyMatched;
            const lowConfidenceReason = item.reason || item.confidenceNote;

            return (
              <Box key={evidenceKey} xcss={cardStyle}>
                <Stack space="space.075">
                  <Inline space="space.075" alignBlock="center" shouldWrap>
                    <Strong>{item.key}</Strong>
                    <Tag text="Possible" color="yellow" />
                    <Text>{item.summary}</Text>
                  </Inline>
                  <Inline>
                    <Button
                      appearance="subtle"
                      spacing="compact"
                      onClick={() => onToggleEvidence(evidenceKey)}
                    >
                      {isExpanded ? '▼ Hide evidence' : '▶ View evidence'}
                    </Button>
                  </Inline>
                  {isExpanded && (
                    <Box xcss={evidenceBoxStyle}>
                      <Stack space="space.075">
                        {item.quote && (
                          <Text size="small">{`“${item.quote}”`}</Text>
                        )}
                        {snippet && snippet !== item.quote && (
                          <Text size="small">{snippet}</Text>
                        )}
                        {lowConfidenceReason &&
                          lowConfidenceReason !== snippet &&
                          lowConfidenceReason !== item.quote && (
                            <Text size="small" color="color.text.subtle">
                              {lowConfidenceReason}
                            </Text>
                          )}
                        {citations.length > 0 && (
                          <Inline space="space.050" shouldWrap>
                            {citations.map((citation) => (
                              <Tag key={citation} text={citation} color="grey" />
                            ))}
                          </Inline>
                        )}
                      </Stack>
                    </Box>
                  )}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}

      {/* OUTDATED DOCS AND CONFLICTING DECISION */}
      {(reviewData.outdatedDocs.length > 0 || reviewData.conflicts.length > 0) && (
        <Stack space="space.100">
          <Text size="small" weight="bold" color="color.text.subtle">
            OUTDATED DOCS AND CONFLICTING DECISION
          </Text>
          {reviewData.outdatedDocs.map((doc, idx) => {
            const evidenceKey = `outdated:${doc.id || doc.citationId || doc.title || idx}`;
            const isExpanded = Boolean(expandedEvidence[evidenceKey]);
            const citations = extractCitations(doc);
            const hasEvidence = Boolean(doc.quote || doc.reason || citations.length > 0);
            const isDecision = Boolean(
              doc.isDecision || (Array.isArray(doc.labels) && doc.labels.includes('decision'))
            );
            const subtitle = [doc.summary || doc.reason, doc.space ? `space ${doc.space}` : '']
              .filter(Boolean)
              .join(' · ');

            return (
              <Box key={evidenceKey} xcss={cardStyle}>
                <Stack space="space.075">
                  <Inline space="space.075" alignBlock="center" shouldWrap>
                    <Strong>{doc.title}</Strong>
                    <Tag text="Outdated" color="yellow" />
                    {isDecision && <Tag text="decision" color="grey" />}
                  </Inline>
                  {subtitle && (
                    <Text size="small" color="color.text.subtle">
                      {subtitle}
                    </Text>
                  )}
                  {hasEvidence && (
                    <Stack space="space.050">
                      <Inline>
                        <Button
                          appearance="subtle"
                          spacing="compact"
                          onClick={() => onToggleEvidence(evidenceKey)}
                        >
                          {isExpanded ? '▼ Hide evidence' : '▶ View evidence'}
                        </Button>
                      </Inline>
                      {isExpanded && (
                        <Box xcss={evidenceBoxStyle}>
                          <Stack space="space.075">
                            {doc.quote && <Text size="small">{`“${doc.quote}”`}</Text>}
                            {doc.reason && doc.reason !== doc.quote && (
                              <Text size="small" color="color.text.subtle">
                                {doc.reason}
                              </Text>
                            )}
                            {citations.length > 0 && (
                              <Inline space="space.050" shouldWrap>
                                {citations.map((citation) => (
                                  <Tag key={citation} text={citation} color="grey" />
                                ))}
                              </Inline>
                            )}
                          </Stack>
                        </Box>
                      )}
                    </Stack>
                  )}
                </Stack>
              </Box>
            );
          })}
          {reviewData.conflicts.map((doc, idx) => {
            const evidenceKey = `conflict:${doc.id || doc.citationId || doc.title || idx}`;
            const isExpanded = Boolean(expandedEvidence[evidenceKey]);
            const citations = extractCitations(doc);
            const hasEvidence = Boolean(doc.quote || doc.reason || citations.length > 0);
            const isDecision = Boolean(
              doc.isDecision ||
                doc.type === 'decision' ||
                (Array.isArray(doc.labels) && doc.labels.includes('decision'))
            );
            const subtitleParts = [];
            if (doc.owner) {
              subtitleParts.push(`Decision owner: ${doc.owner}.`);
            }
            if (doc.summary || doc.reason) {
              subtitleParts.push(doc.summary || doc.reason);
            }
            if (doc.space) {
              subtitleParts.push(`space ${doc.space}`);
            }

            return (
              <Box key={evidenceKey} xcss={cardStyle}>
                <Stack space="space.075">
                  <Inline space="space.075" alignBlock="center" shouldWrap>
                    <Strong>{doc.title}</Strong>
                    <Tag text="Conflicts" color="red" />
                    {isDecision && <Tag text="decision" color="grey" />}
                  </Inline>
                  {subtitleParts.length > 0 && (
                    <Text size="small" color="color.text.subtle">
                      {subtitleParts.join(' ')}
                    </Text>
                  )}
                  {hasEvidence && (
                    <Stack space="space.050">
                      <Inline>
                        <Button
                          appearance="subtle"
                          spacing="compact"
                          onClick={() => onToggleEvidence(evidenceKey)}
                        >
                          {isExpanded ? '▼ Hide evidence' : '▶ View evidence'}
                        </Button>
                      </Inline>
                      {isExpanded && (
                        <Box xcss={evidenceBoxStyle}>
                          <Stack space="space.075">
                            {doc.quote && <Text size="small">{`“${doc.quote}”`}</Text>}
                            {doc.reason && doc.reason !== doc.quote && (
                              <Text size="small" color="color.text.subtle">
                                {doc.reason}
                              </Text>
                            )}
                            {citations.length > 0 && (
                              <Inline space="space.050" shouldWrap>
                                {citations.map((citation) => (
                                  <Tag key={citation} text={citation} color="grey" />
                                ))}
                              </Inline>
                            )}
                          </Stack>
                        </Box>
                      )}
                    </Stack>
                  )}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}

      {/* PROPOSED ACTIONS */}
      <Stack space="space.100">
        <Text size="small" weight="bold" color="color.text.subtle">
          PROPOSED ACTIONS
        </Text>
        {reviewData.proposals.map((action, idx) => {
          const actionId = action?.id || `action-${idx}`;
          const isRisky = Boolean(action?.changesText || action?.risky);
          const isChecked = Boolean(selectedActions[actionId]);
          const evidenceKey = `proposal:${actionId}`;
          const isExpanded = Boolean(expandedEvidence[evidenceKey]);
          const citations = extractCitations(action);
          const hasEvidence = Boolean(action?.evidence || citations.length > 0);
          const finalStatus = actionOutcomeById[actionId] || action?.status;

          return (
            <Stack key={actionId} space="space.050">
              <Inline space="space.075" alignBlock="center" shouldWrap>
                <Checkbox
                  isChecked={isChecked}
                  isDisabled={readOnly || applying || rejecting}
                  label={action?.label || action?.title || action?.description || actionId}
                  onChange={() => onToggleAction(actionId)}
                />
                {isRisky && <Tag text="changes text" color="yellow" />}
                {readOnly && finalStatus === 'done' && <Tag text="Done" color="green" />}
                {readOnly && finalStatus === 'failed' && <Tag text="Failed" color="red" />}
                {readOnly && finalStatus === 'undone' && <Tag text="Undone" color="grey" />}
                {readOnly && finalStatus === 'skipped' && <Tag text="Skipped" color="grey" />}
              </Inline>
              {hasEvidence && (
                <Stack space="space.050">
                  <Inline>
                    <Button
                      appearance="subtle"
                      spacing="compact"
                      onClick={() => onToggleEvidence(evidenceKey)}
                    >
                      {isExpanded ? '▼ Hide evidence' : '▶ View evidence'}
                    </Button>
                  </Inline>
                  {isExpanded && (
                    <Box xcss={evidenceBoxStyle}>
                      <Stack space="space.050">
                        {action.evidence && <Text size="small">{action.evidence}</Text>}
                        {citations.length > 0 && (
                          <Inline space="space.050" alignBlock="center" shouldWrap>
                            {citations.map((citation) => (
                              <Tag key={citation} text={citation} color="grey" />
                            ))}
                            <Text size="small" color="color.text.success">
                              (verified)
                            </Text>
                          </Inline>
                        )}
                      </Stack>
                    </Box>
                  )}
                </Stack>
              )}
            </Stack>
          );
        })}
      </Stack>

      {/* Green Apply bar (hidden in read-only past-step mode) */}
      {!readOnly && (
        <Box xcss={greenCardStyle}>
          <Stack space="space.100">
            <Text size="small" color="color.text.success">
              {`${selectedCount} of ${reviewData.proposals.length} selected. Nothing is written until you apply.`}
            </Text>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Button
                appearance="primary"
                isDisabled={applying || rejecting || selectedCount === 0}
                onClick={onApplySelected}
              >
                {applying
                  ? 'Applying...'
                  : `Apply ${selectedCount} ${selectedCount === 1 ? 'action' : 'actions'}`}
              </Button>
              <Button
                appearance="default"
                isDisabled={applying || rejecting}
                onClick={onRejectAll}
              >
                {rejecting ? 'Rejecting...' : 'Reject all'}
              </Button>
              {(applying || rejecting) && <Spinner size="small" />}
            </Inline>
          </Stack>
        </Box>
      )}
    </Stack>
  );
};

export default ReviewView;
