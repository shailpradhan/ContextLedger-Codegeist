import React, { useState } from 'react';
import {
  Box,
  Button,
  Inline,
  Link,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
} from '@forge/react';
import {
  amberCardStyle,
  cardStyle,
  formatClockTime,
  greenCardStyle,
  redCardStyle,
} from '../styles.js';

/**
 * Resolves a Jira browse link label and URL target for an applied action card.
 *
 * @param {object} action - Action result record.
 * @returns {{ href: string, label: string } | null}
 */
function getActionTargetLink(action) {
  const createdId = action?.undo?.createdId || action?.createdId;
  if (action?.type === 'createTask' && createdId) {
    return { href: `/browse/${createdId}`, label: `Open ${createdId}` };
  }
  const target = typeof action?.target === 'string' ? action.target.trim() : '';
  if (!target) {
    return null;
  }
  const firstKey = target.split(/[,\s]+/).find((part) => /^[A-Z][A-Z0-9_]+-\d+$/i.test(part));
  if (!firstKey) {
    return null;
  }
  if (action?.type === 'comment') {
    return { href: `/browse/${firstKey}`, label: 'View comments' };
  }
  return { href: `/browse/${firstKey}`, label: `Open ${firstKey}` };
}

/**
 * Renders Screen 4: Applied results, per-action Undo / Retry / Skip,
 * inline Undo-all confirmation, and expandable Audit trail (open by default).
 *
 * @param {{
 *   runRecord: object,
 *   busyActionId?: string | null,
 *   readOnly?: boolean,
 *   onUndoAction: (actionId: string) => void,
 *   onUndoAll: () => void,
 *   onRetryAction: (actionId: string) => void,
 *   onSkipAction: (actionId: string) => void,
 *   onViewInHistory: (runId: string) => void,
 *   onBackToResults: () => void
 * }} props
 */
const AppliedView = ({
  runRecord,
  busyActionId = null,
  readOnly = false,
  onUndoAction,
  onUndoAll,
  onRetryAction,
  onSkipAction,
  onViewInHistory,
  onBackToResults,
}) => {
  const [auditOpen, setAuditOpen] = useState(true);
  const [confirmUndoAll, setConfirmUndoAll] = useState(false);

  const actions = Array.isArray(runRecord?.actions) ? runRecord.actions : [];
  const events = Array.isArray(runRecord?.events) ? runRecord.events : [];

  const doneCount = actions.filter((act) => act.status === 'done').length;
  const failedCount = actions.filter((act) => act.status === 'failed').length;
  const totalAttempted = actions.length;
  const undoableCount = actions.filter(
    (act) => act.status === 'done' && !act.undoBlocked
  ).length;

  let bannerStyle = greenCardStyle;
  if (failedCount > 0 && doneCount > 0) {
    bannerStyle = amberCardStyle;
  } else if (failedCount > 0 && doneCount === 0) {
    bannerStyle = redCardStyle;
  }

  const actorName =
    events.find((ev) => ev?.actor)?.actor || runRecord?.actor || 'User';
  const finishedAt = runRecord?.finishedAt || runRecord?.startedAt;

  return (
    <Stack space="space.200">
      {/* Result summary banner */}
      <Box xcss={bannerStyle}>
        <Stack space="space.050">
          <Text weight="bold">
            {failedCount > 0
              ? `${doneCount} of ${totalAttempted} actions applied · ${failedCount} failed`
              : `${doneCount} of ${totalAttempted} actions applied`}
          </Text>
          <Text size="small" color="color.text.subtle">
            {`Finished ${formatClockTime(finishedAt)} by ${actorName} · Run ${
              runRecord?.runId || ''
            }`}
          </Text>
        </Stack>
      </Box>

      {/* Per-action result cards */}
      <Stack space="space.100">
        <Text size="small" weight="bold" color="color.text.subtle">
          RESULTS
        </Text>
        {actions.map((action, idx) => {
          const actionId = action?.id || `action-${idx}`;
          const isBusy = busyActionId === actionId;
          const isFailed = action?.status === 'failed';
          const isDone = action?.status === 'done';
          const isUndone = action?.status === 'undone';
          const targetLink = getActionTargetLink(action);

          let statusTag = <Tag text="Done" color="green" />;
          if (isFailed) {
            statusTag = <Tag text="Failed" color="red" />;
          } else if (isUndone) {
            statusTag = <Tag text="Undone" color="grey" />;
          } else if (action?.status === 'skipped') {
            statusTag = <Tag text="Skipped" color="grey" />;
          }

          return (
            <Box key={actionId} xcss={isFailed ? redCardStyle : cardStyle}>
              <Stack space="space.075">
                <Inline spread="space-between" alignBlock="center" shouldWrap>
                  <Strong>{action?.title || actionId}</Strong>
                  {statusTag}
                </Inline>

                {(action?.error || action?.detail) && (
                  <Text size="small" color="color.text.subtle">
                    {action.error || action.detail}
                  </Text>
                )}

                {isDone && (
                  <Stack space="space.050">
                    <Inline space="space.150" alignBlock="center" shouldWrap>
                      {!readOnly && (
                        <Button
                          appearance="default"
                          isDisabled={Boolean(action.undoBlocked) || busyActionId !== null}
                          onClick={() => onUndoAction(actionId)}
                        >
                          {isBusy ? 'Undoing...' : 'Undo'}
                        </Button>
                      )}
                      {targetLink && (
                        <Link href={targetLink.href} openNewTab>
                          {targetLink.label}
                        </Link>
                      )}
                      {isBusy && <Spinner size="small" />}
                    </Inline>
                    {action.undoBlocked && (
                      <Text size="small" color="color.text.warning">
                        {action.undoBlockedReason ||
                          'Undo is blocked because someone modified this item after apply.'}
                      </Text>
                    )}
                  </Stack>
                )}

                {isFailed && !readOnly && (
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Button
                      appearance="primary"
                      isDisabled={busyActionId !== null}
                      onClick={() => onRetryAction(actionId)}
                    >
                      {isBusy ? 'Retrying...' : 'Retry'}
                    </Button>
                    <Button
                      appearance="default"
                      isDisabled={busyActionId !== null}
                      onClick={() => onSkipAction(actionId)}
                    >
                      Skip
                    </Button>
                    {isBusy && <Spinner size="small" />}
                  </Inline>
                )}
              </Stack>
            </Box>
          );
        })}
      </Stack>

      <Text size="small" color="color.text.subtle">
        Undo reverses only what this app did. It is blocked if someone changed the item since.
      </Text>

      {/* Expandable Audit trail (open by default on Screen 4) */}
      <Box xcss={cardStyle}>
        <Stack space="space.075">
          <Inline>
            <Button
              appearance="subtle"
              spacing="compact"
              onClick={() => setAuditOpen((prev) => !prev)}
            >
              {auditOpen ? '▼ Audit trail' : '▶ Audit trail'}
            </Button>
          </Inline>
          {auditOpen && (
            <Stack space="space.050">
              {events.length > 0 ? (
                events.map((ev, idx) => (
                  <Text key={`${ev.at || idx}-${idx}`} size="small" color="color.text.subtle">
                    {`${formatClockTime(ev.at)} ${ev.actor ? `${ev.actor} ` : ''}${ev.text || ''}`}
                  </Text>
                ))
              ) : (
                <Text size="small" color="color.text.subtle">
                  No audit events recorded for this run yet.
                </Text>
              )}
              {runRecord?.runId && (
                <Inline>
                  <Button
                    appearance="subtle"
                    spacing="compact"
                    onClick={() => onViewInHistory(runRecord.runId)}
                  >
                    View full trace in History
                  </Button>
                </Inline>
              )}
            </Stack>
          )}
        </Stack>
      </Box>

      {/* Inline Undo-all confirmation box (no browser dialogs) */}
      {!readOnly && confirmUndoAll && (
        <Box xcss={amberCardStyle}>
          <Stack space="space.100">
            <Text size="small">
              {`Undo all ${undoableCount} applied ${
                undoableCount === 1 ? 'action' : 'actions'
              }? Items changed by someone else will be skipped.`}
            </Text>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Button
                appearance="warning"
                isDisabled={busyActionId !== null}
                onClick={() => {
                  setConfirmUndoAll(false);
                  onUndoAll();
                }}
              >
                {busyActionId === '__all__' ? 'Undoing all...' : 'Confirm undo all'}
              </Button>
              <Button
                appearance="default"
                isDisabled={busyActionId !== null}
                onClick={() => setConfirmUndoAll(false)}
              >
                Cancel
              </Button>
              {busyActionId === '__all__' && <Spinner size="small" />}
            </Inline>
          </Stack>
        </Box>
      )}

      {/* Footer actions */}
      {!readOnly && (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button
            appearance="default"
            isDisabled={undoableCount === 0 || busyActionId !== null}
            onClick={() => setConfirmUndoAll(true)}
          >
            Undo all applied
          </Button>
          <Button
            appearance="primary"
            isDisabled={busyActionId !== null}
            onClick={onBackToResults}
          >
            Back to results
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

export default AppliedView;
