import React from 'react';
import { Box, Button, Inline, Stack, Strong, Tag, Text } from '@forge/react';
import { cardStyle, evidenceBoxStyle, extractCitations, subtleCardStyle } from '../styles.js';

/**
 * Derives Step 2 candidate classification list from `runRecord.analysisCandidates`,
 * or synthesizes it from `report` and `relatedIssues` if `analysisCandidates` is empty.
 *
 * @param {object | null} runRecord - Active or historical run record.
 * @returns {Array<object>}
 */
function resolveCandidates(runRecord) {
  if (Array.isArray(runRecord?.analysisCandidates) && runRecord.analysisCandidates.length > 0) {
    return runRecord.analysisCandidates;
  }

  const candidates = [];
  const seenKeys = new Set();
  const report = runRecord?.report || {};

  for (const item of Array.isArray(report.affectedIssues) ? report.affectedIssues : []) {
    if (item?.key && !seenKeys.has(item.key)) {
      seenKeys.add(item.key);
      candidates.push({
        ...item,
        classification: 'affected',
        confidence: item.confidence || 'High',
      });
    }
  }
  for (const item of Array.isArray(report.possiblyAffected) ? report.possiblyAffected : []) {
    if (item?.key && !seenKeys.has(item.key)) {
      seenKeys.add(item.key);
      candidates.push({
        ...item,
        classification: 'possible',
        confidence: item.confidence || 'Low',
      });
    }
  }
  for (const item of Array.isArray(runRecord?.relatedIssues) ? runRecord.relatedIssues : []) {
    if (item?.key && !seenKeys.has(item.key)) {
      seenKeys.add(item.key);
      candidates.push({
        ...item,
        classification: 'unrelated',
        confidence: item.confidence || 'Low',
      });
    }
  }
  return candidates;
}

/**
 * Renders Step 2 ("Analyze") read-only view when the user clicks `✓ 2 Analyze`
 * in the clickable progress line. Displays all analyzed candidates with their
 * classification (`affected`, `possible`, `unrelated`), confidence, and collapsed evidence.
 *
 * @param {{
 *   runRecord: object | null,
 *   expandedEvidence: Record<string, boolean>,
 *   onToggleEvidence: (key: string) => void
 * }} props
 */
const AnalyzeStageView = ({ runRecord, expandedEvidence, onToggleEvidence }) => {
  const candidates = resolveCandidates(runRecord);

  if (candidates.length === 0) {
    return (
      <Box xcss={subtleCardStyle}>
        <Text size="small" color="color.text.subtle">
          No candidate classifications recorded for this run yet.
        </Text>
      </Box>
    );
  }

  return (
    <Stack space="space.100">
      <Text size="small" weight="bold" color="color.text.subtle">
        {`ANALYZED CANDIDATES (${candidates.length})`}
      </Text>
      {candidates.map((item, idx) => {
        const key = item.key || item.title || `candidate-${idx}`;
        const evidenceKey = `analyze:${key}`;
        const isExpanded = Boolean(expandedEvidence[evidenceKey]);
        const classification = (item.classification || 'unrelated').toLowerCase();
        const citations = extractCitations(item);
        const snippet = item.evidence || item.snippet || item.whyMatched;

        let classTag = <Tag text="Unrelated" color="grey" />;
        if (classification === 'affected') {
          classTag = <Tag text="Affected" color="red" />;
        } else if (classification === 'possible') {
          classTag = <Tag text="Possible" color="yellow" />;
        }

        return (
          <Box key={evidenceKey} xcss={cardStyle}>
            <Stack space="space.075">
              <Inline spread="space-between" alignBlock="center" shouldWrap>
                <Inline space="space.075" alignBlock="center" shouldWrap>
                  <Strong>{item.key || item.title}</Strong>
                  {classTag}
                </Inline>
                {item.confidence && (
                  <Tag text={`Confidence: ${item.confidence}`} color="standard" />
                )}
              </Inline>
              {item.summary && <Text>{item.summary}</Text>}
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
                    {snippet && <Text size="small">{snippet}</Text>}
                    {item.reason && (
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
  );
};

export default AnalyzeStageView;
