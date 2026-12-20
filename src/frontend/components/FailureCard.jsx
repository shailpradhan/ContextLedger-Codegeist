import React, { useState } from 'react';
import { Box, Button, Inline, Stack, Text } from '@forge/react';
import { formatClockTime, redCardStyle } from '../styles.js';

/**
 * Renders Screen 5's "Analysis failed" red card with plain-language message,
 * Retry / optional Generate basic report / Show retrieval only buttons, and a collapsed
 * "View error details" toggle that reveals only the error code, run ID, and time.
 *
 * @param {{
 *   error: { code?: string, message?: string, at?: string } | null,
 *   runId?: string,
 *   retrying?: boolean,
 *   generatingBasic?: boolean,
 *   isRovoFailure?: boolean,
 *   onRetry: () => void,
 *   onGenerateBasicReport?: () => void,
 *   onShowRetrievalOnly: () => void
 * }} props
 */
const FailureCard = ({
  error,
  runId = '',
  retrying = false,
  generatingBasic = false,
  isRovoFailure = false,
  onRetry,
  onGenerateBasicReport,
  onShowRetrievalOnly,
}) => {
  const [showDetails, setShowDetails] = useState(false);

  const code = error?.code || 'ANALYSIS_ERROR';
  const isAgentTimeout = code === 'agent_timeout';
  const isAgentUnavailable =
    code === 'AGENT_UNAVAILABLE' || code === 'AGENT_NOT_ENABLED';
  const isRateLimit = code === 'RATE_LIMIT' || code === 'RATE_LIMITED';
  const showBasicFallback = Boolean(
    onGenerateBasicReport &&
      (isRovoFailure || isAgentTimeout || isAgentUnavailable)
  );

  let friendlyMessage =
    error?.message ||
    "The Rovo agent didn't respond. Your retrieval results are still available.";
  if (isAgentTimeout) {
    friendlyMessage =
      "The Rovo agent didn't respond within 5 minutes. You can retry or generate a basic report from the retrieved results.";
  } else if (isAgentUnavailable) {
    friendlyMessage =
      'The Rovo agent is not enabled on this site. Your retrieval results are still available.';
  } else if (isRateLimit) {
    friendlyMessage = 'Rate limit reached. Wait a short moment and retry analysis.';
  }

  return (
    <Box xcss={redCardStyle}>
      <Stack space="space.100">
        <Text weight="bold">Analysis couldn&apos;t finish</Text>
        <Text size="small">{friendlyMessage}</Text>

        {/* Approved button hierarchy: Retry (primary), Generate basic report (secondary, Rovo only), Show retrieval only (text link) */}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button
            appearance="primary"
            isDisabled={retrying || generatingBasic}
            onClick={onRetry}
          >
            {retrying ? 'Retrying...' : 'Retry'}
          </Button>
          {showBasicFallback && (
            <Button
              appearance="default"
              isDisabled={retrying || generatingBasic}
              onClick={onGenerateBasicReport}
            >
              {generatingBasic ? 'Generating...' : 'Generate basic report'}
            </Button>
          )}
          <Button
            appearance="subtle"
            spacing="compact"
            onClick={onShowRetrievalOnly}
          >
            Show retrieval only
          </Button>
        </Inline>

        <Inline>
          <Button
            appearance="subtle"
            spacing="compact"
            onClick={() => setShowDetails((prev) => !prev)}
          >
            {showDetails ? '▼ Hide error details' : '▶ View error details'}
          </Button>
        </Inline>

        {showDetails && (
          <Text size="small" color="color.text.subtle">
            {`Code ${code}${runId ? ` · Run ${runId}` : ''}${
              error?.at ? ` · ${formatClockTime(error.at)}` : ''
            }`}
          </Text>
        )}
      </Stack>
    </Box>
  );
};

export default FailureCard;
