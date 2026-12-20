import React from 'react';
import {
  Box,
  Button,
  Inline,
  ProgressBar,
  Spinner,
  Stack,
  Tag,
  Text,
} from '@forge/react';
import {
  blueCardStyle,
  cardStyle,
  skeletonLineFullStyle,
  skeletonLineMediumStyle,
  skeletonLineWideStyle,
} from '../styles.js';

const STAGE_ORDER = {
  retrieving: 0,
  analyzing: 1,
  validating: 2,
  preparing: 3,
  done: 4,
};

/**
 * Computes a deterministic ProgressBar fraction (0..1) from the run stage and progress counters.
 *
 * @param {object | null} runRecord - Active run record.
 * @returns {number}
 */
function computeProgressFraction(runRecord) {
  const stage = runRecord?.stage || 'analyzing';
  if (stage === 'retrieving') {
    return 0.2;
  }
  if (stage === 'analyzing') {
    const done = runRecord?.stageProgress?.done || 0;
    const total = runRecord?.stageProgress?.total || 0;
    if (total > 0) {
      return Math.min(0.7, 0.35 + (done / total) * 0.35);
    }
    return 0.5;
  }
  if (stage === 'validating') {
    return 0.8;
  }
  if (stage === 'preparing') {
    return 0.92;
  }
  return 0.5;
}

/**
 * Renders Screen 3: Loading state while background analysis runs via Forge async queue.
 *
 * @param {{
 *   runRecord: object | null,
 *   cancelling?: boolean,
 *   isTakingLong?: boolean,
 *   onCancelRun: () => void,
 *   onRetryRun?: () => void
 * }} props
 */
const LoadingView = ({
  runRecord,
  cancelling = false,
  isTakingLong = false,
  onCancelRun,
  onRetryRun,
}) => {
  const stage = runRecord?.stage || 'analyzing';
  const stageRank = STAGE_ORDER[stage] ?? 1;
  const isAwaitingAgent = runRecord?.status === 'awaiting_agent';

  const issueCount = Array.isArray(runRecord?.retrieved?.issues)
    ? runRecord.retrieved.issues.length
    : typeof runRecord?.retrieved?.issues === 'number'
      ? runRecord.retrieved.issues
      : Array.isArray(runRecord?.relatedIssues)
        ? runRecord.relatedIssues.length
        : 0;
  const pageCount = Array.isArray(runRecord?.retrieved?.pages)
    ? runRecord.retrieved.pages.length
    : typeof runRecord?.retrieved?.pages === 'number'
      ? runRecord.retrieved.pages
      : Array.isArray(runRecord?.relatedPages)
        ? runRecord.relatedPages.length
        : 0;
  const candidateCount = issueCount + pageCount;

  const doneCount = runRecord?.stageProgress?.done || 0;
  const totalCount = runRecord?.stageProgress?.total || candidateCount;
  const analyzeLabel =
    totalCount > 0
      ? `Analyzing candidates: ${doneCount} of ${totalCount}`
      : 'Analyzing candidates';

  const checklist = [
    {
      key: 'retrieved',
      status: stageRank > 0 ? 'done' : 'current',
      text: `Retrieved ${candidateCount} ${candidateCount === 1 ? 'candidate' : 'candidates'} (${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}, ${pageCount} ${pageCount === 1 ? 'page' : 'pages'})`,
    },
    {
      key: 'ranked',
      status: stageRank > 0 ? 'done' : 'pending',
      text: 'Ranked search terms',
    },
    {
      key: 'analyzing',
      status: stageRank > 1 ? 'done' : stageRank === 1 ? 'current' : 'pending',
      text: analyzeLabel,
    },
    {
      key: 'validating',
      status: stageRank > 2 ? 'done' : stageRank === 2 ? 'current' : 'pending',
      text: 'Validating citations',
    },
    {
      key: 'preparing',
      status: stageRank > 3 ? 'done' : stageRank === 3 ? 'current' : 'pending',
      text: 'Preparing proposals',
    },
  ];

  return (
    <Stack space="space.200">
      <Box xcss={blueCardStyle}>
        <Stack space="space.150">
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Text weight="bold">
              {isAwaitingAgent ? 'Waiting for Rovo agent' : 'Analyzing impact'}
            </Text>
            <Tag text="Step 2 of 4" color="blue" />
          </Inline>

          {isAwaitingAgent ? (
            <ProgressBar
              ariaLabel="Waiting for Rovo agent"
              isIndeterminate
            />
          ) : (
            <ProgressBar
              ariaLabel="Impact analysis progress"
              value={computeProgressFraction(runRecord)}
            />
          )}

          {isAwaitingAgent ? (
            <Stack space="space.075">
              <Text size="small">
                Rovo Chat opened with your run ID. Analyzing citations...
              </Text>
              <Text size="small" color="color.text.subtle">
                {`Retrieved ${candidateCount} ${
                  candidateCount === 1 ? 'candidate' : 'candidates'
                } (${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}, ${pageCount} ${
                  pageCount === 1 ? 'page' : 'pages'
                }).`}
              </Text>
            </Stack>
          ) : (
            <Stack space="space.075">
              {checklist.map((item) => {
                const prefix =
                  item.status === 'done' ? '✓' : item.status === 'current' ? '●' : '○';
                return (
                  <Text
                    key={item.key}
                    size="small"
                    weight={item.status === 'current' ? 'bold' : 'regular'}
                    color={item.status === 'pending' ? 'color.text.subtlest' : 'color.text'}
                  >
                    {`${prefix} ${item.text}`}
                  </Text>
                );
              })}
            </Stack>
          )}

          <Text size="small" color="color.text.subtle">
            You can leave this panel. The run continues and is saved to History.
          </Text>

          {isTakingLong && onRetryRun && (
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text size="small" color="color.text.warning">
                This run is taking longer than usual.
              </Text>
              <Button appearance="subtle" spacing="compact" onClick={onRetryRun}>
                Retry
              </Button>
            </Inline>
          )}

          <Inline space="space.100" alignBlock="center">
            <Button appearance="default" isDisabled={cancelling} onClick={onCancelRun}>
              {cancelling ? 'Cancelling...' : 'Cancel run'}
            </Button>
            {cancelling && <Spinner size="small" />}
          </Inline>
        </Stack>
      </Box>

      <Text size="small" weight="bold" color="color.text.subtle">
        RESULTS WILL APPEAR HERE
      </Text>

      <Stack space="space.100">
        {[0, 1, 2].map((idx) => (
          <Box key={idx} xcss={cardStyle}>
            <Stack space="space.100">
              <Box xcss={skeletonLineWideStyle} />
              <Box xcss={skeletonLineFullStyle} />
              <Box xcss={skeletonLineMediumStyle} />
            </Stack>
          </Box>
        ))}
      </Stack>
    </Stack>
  );
};

export default LoadingView;
