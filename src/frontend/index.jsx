import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tag,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke, rovo } from '@forge/bridge';
import AnalyzeStageView from './components/AnalyzeStageView.jsx';
import AppliedView from './components/AppliedView.jsx';
import FailureCard from './components/FailureCard.jsx';
import HistoryTab from './components/HistoryTab.jsx';
import LoadingView from './components/LoadingView.jsx';
import ProgressSteps from './components/ProgressSteps.jsx';
import RetrievalSection from './components/RetrievalSection.jsx';
import ReviewView from './components/ReviewView.jsx';
import {
  amberCardStyle,
  buildInitialActionSelections,
  computeInlineDiff,
  deriveProgressState,
  formatEditedTime,
  getStatusLozengeAppearance,
  normalizeReviewData,
} from './styles.js';

const QUEUE_POLL_INTERVAL_MS = 2500;
const ROVO_POLL_INTERVAL_MS = 3000;
const ROVO_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const SLOW_POLL_THRESHOLD = 12;
const ROVO_AGENT_KEY = 'impact-analyst';
const ROVO_AGENT_NAME = 'ContextLedger Impact Analyst';

/**
 * Main ContextLedger Forge UI Kit application rendered inside the Jira issue panel.
 * Supports the shared Impact / History tabs, 3-state Ready/Review/Applied flow,
 * background queue loading screen, clickable read-only progress line, error/empty states,
 * per-action Undo/Retry/Skip, and History trace viewer.
 */
const App = () => {
  const context = useProductContext();
  const issueKey = context?.extension?.issue?.key;

  const [activeTab, setActiveTab] = useState(0);

  const [issue, setIssue] = useState(null);
  const [loadingIssue, setLoadingIssue] = useState(false);
  const [issueError, setIssueError] = useState(null);

  const [addingLabel, setAddingLabel] = useState(false);
  const [addLabelError, setAddLabelError] = useState(null);

  // Retrieval / run state
  const [retrievalResult, setRetrievalResult] = useState(null);
  const [activeRun, setActiveRun] = useState(null);
  const [startingRun, setStartingRun] = useState(false);
  const [generatingBasic, setGeneratingBasic] = useState(false);
  const [refreshingRetrieval, setRefreshingRetrieval] = useState(false);
  const [searchingManual, setSearchingManual] = useState(false);
  const [cancellingRun, setCancellingRun] = useState(false);
  const [pollSlow, setPollSlow] = useState(false);
  const [showRetrievalOnly, setShowRetrievalOnly] = useState(false);
  const [storageWarning, setStorageWarning] = useState(false);
  const [runErrorMessage, setRunErrorMessage] = useState(null);

  // Screen 2 (Review & Approve) state — checkbox selections live here so navigating
  // to an earlier step via the progress line never loses user selections.
  const [reviewData, setReviewData] = useState(null);
  const [expandedEvidence, setExpandedEvidence] = useState({});
  const [selectedActions, setSelectedActions] = useState({});

  // Screen 4 (Applied & Undo) state
  const [appliedViewActive, setAppliedViewActive] = useState(false);
  const [applying, setApplying] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [busyActionId, setBusyActionId] = useState(null);
  const [actionFeedback, setActionFeedback] = useState(null);
  const [actionError, setActionError] = useState(null);

  // Clickable progress line read-only selection (component state only, never persisted to runRecord)
  const [selectedStep, setSelectedStep] = useState(null);

  // Screen 6 (History tab) state
  const [historyRuns, setHistoryRuns] = useState([]);
  const [historySummary, setHistorySummary] = useState(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const [highlightedRunId, setHighlightedRunId] = useState(null);

  // Load current issue summary, environment flag, changeRecord, pendingReview, and activeRun.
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
        if (cancelled) {
          return;
        }
        setIssue(data);

        if (
          data?.activeRun &&
          (data.activeRun.status === 'running' || data.activeRun.status === 'awaiting_agent')
        ) {
          setActiveRun(data.activeRun);
          setRetrievalResult(data.activeRun);
          setReviewData(null);
          setAppliedViewActive(false);
        } else if (data?.pendingReview) {
          const fallbackPages =
            data?.latestRun?.retrieved?.pages || data?.latestRun?.relatedPages || [];
          const normalized = normalizeReviewData(data.pendingReview, fallbackPages);
          setReviewData(normalized);
          setSelectedActions(buildInitialActionSelections(normalized?.proposals || []));
          setExpandedEvidence({});
          if (data?.latestRun) {
            setActiveRun(data.latestRun);
            setRetrievalResult(data.latestRun);
          }
        } else {
          setReviewData(null);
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

  // Poll `getRun` every 3s while awaiting the Rovo agent (capped at 5 minutes),
  // or `getRunStatus` every 2.5s while the deterministic queue fallback is running.
  const activeRunId = activeRun?.runId;
  const activeRunStatus = activeRun?.status;

  useEffect(() => {
    const isAwaitingAgent = activeRunStatus === 'awaiting_agent';
    const isQueueRunning = activeRunStatus === 'running';
    if (!issueKey || !activeRunId || (!isAwaitingAgent && !isQueueRunning)) {
      return;
    }

    let cancelled = false;
    let pollCount = 0;
    const startedPollingAt = Date.now();
    const pollIntervalMs = isAwaitingAgent ? ROVO_POLL_INTERVAL_MS : QUEUE_POLL_INTERVAL_MS;

    const handlePollResult = (updated) => {
      if (cancelled || !updated) {
        return;
      }
      setActiveRun(updated);
      setRetrievalResult(updated);

      if (updated.status === 'report_ready' || updated.status === 'done') {
        setPollSlow(false);
        const fallbackPages = updated?.retrieved?.pages || updated?.relatedPages || [];
        const normalized = normalizeReviewData(updated, fallbackPages);
        setReviewData(normalized);
        setSelectedActions(buildInitialActionSelections(normalized?.proposals || []));
        setExpandedEvidence({});
        setSelectedStep(null);
      } else if (updated.status === 'failed' || updated.status === 'cancelled') {
        setPollSlow(false);
      }
    };

    const intervalId = setInterval(() => {
      pollCount += 1;
      if (pollCount >= SLOW_POLL_THRESHOLD) {
        setPollSlow(true);
      }

      const elapsedMs = Date.now() - startedPollingAt;
      if (isAwaitingAgent && elapsedMs >= ROVO_POLL_TIMEOUT_MS) {
        clearInterval(intervalId);
        // Perform one final getRun call so the backend persists `agent_timeout`,
        // falling back to a local timeout error state if the call fails.
        invoke('getRun', { issueKey, runId: activeRunId, promoteLatest: true })
          .then((res) => {
            if (cancelled) {
              return;
            }
            if (res?.runRecord && res.runRecord.status !== 'awaiting_agent') {
              handlePollResult(res.runRecord);
            } else {
              setPollSlow(false);
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      status: 'failed',
                      stage: 'failed',
                      error: {
                        code: 'agent_timeout',
                        message: 'The Rovo agent did not respond within 5 minutes.',
                        at: new Date().toISOString(),
                      },
                    }
                  : prev
              );
            }
          })
          .catch(() => {
            if (!cancelled) {
              setPollSlow(false);
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      status: 'failed',
                      stage: 'failed',
                      error: {
                        code: 'agent_timeout',
                        message: 'The Rovo agent did not respond within 5 minutes.',
                        at: new Date().toISOString(),
                      },
                    }
                  : prev
              );
            }
          });
        return;
      }

      const pollPromise = isAwaitingAgent
        ? invoke('getRun', { issueKey, runId: activeRunId, promoteLatest: true })
        : invoke('getRunStatus', { issueKey, runId: activeRunId });

      pollPromise
        .then((res) => {
          if (res?.runRecord) {
            handlePollResult(res.runRecord);
          }
        })
        .catch(() => {
          // Ignore transient poll errors so the next interval can recover.
        });
    }, pollIntervalMs);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [issueKey, activeRunId, activeRunStatus]);

  /**
   * Loads run history for the current issue when the History tab is opened or refreshed.
   */
  const loadRunHistory = async () => {
    if (!issueKey) {
      return;
    }
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const result = await invoke('getRunHistory', { issueKey });
      setHistoryRuns(Array.isArray(result?.runs) ? result.runs : []);
      setHistorySummary(result?.summary || null);
    } catch (err) {
      setHistoryError(err?.message || 'Failed to load run history.');
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleTabChange = (nextIndex) => {
    setActiveTab(nextIndex);
    if (nextIndex === 1) {
      loadRunHistory();
    }
  };

  /**
   * Adds the `requirement` label as the current user and transitions Screen 1b -> Screen 1a.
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
   * Triggers the deterministic queue fallback (`generateBasicReport`) for an existing run
   * when Rovo is unavailable, fails to open, or times out.
   */
  const runBasicReportFallback = async (targetIssueKey, targetRunId, extraPayload = {}) => {
    const fallbackResult = await invoke('generateBasicReport', {
      issueKey: targetIssueKey,
      ...(targetRunId ? { runId: targetRunId } : {}),
      ...extraPayload,
    });
    const fallbackRecord = fallbackResult?.runRecord || null;
    if (fallbackRecord) {
      setActiveRun(fallbackRecord);
      setRetrievalResult(fallbackRecord);
      if (fallbackRecord.status === 'report_ready' || fallbackRecord.status === 'done') {
        const fallbackPages =
          fallbackRecord?.retrieved?.pages || fallbackRecord?.relatedPages || [];
        const normalized = normalizeReviewData(fallbackRecord, fallbackPages);
        setReviewData(normalized);
        setSelectedActions(buildInitialActionSelections(normalized?.proposals || []));
        setExpandedEvidence({});
      } else {
        setReviewData(null);
      }
    }
    setShowRetrievalOnly(false);
    setPollSlow(false);
    setSelectedStep(null);
    setAppliedViewActive(false);
    return fallbackRecord;
  };

  /**
   * Handles the FailureCard secondary button "Generate basic report".
   */
  const handleGenerateBasicReport = async () => {
    if (!issueKey || generatingBasic || startingRun) {
      return;
    }

    setGeneratingBasic(true);
    setRunErrorMessage(null);
    setActionError(null);
    try {
      await runBasicReportFallback(issueKey, activeRun?.runId);
    } catch (err) {
      setRunErrorMessage(err?.message || 'Failed to generate basic report.');
    } finally {
      setGeneratingBasic(false);
    }
  };

  /**
   * Starts a new impact analysis run (`startRun`), opens the Rovo agent when enabled,
   * and falls back automatically to `generateBasicReport` if Rovo is disabled or fails to open.
   *
   * @param {object} [overrideInputs] - Optional inputs when re-running from History.
   */
  const handleStartAnalysis = async (overrideInputs = null) => {
    if (!issueKey || startingRun) {
      return;
    }

    setStartingRun(true);
    setRunErrorMessage(null);
    setActionError(null);
    setActionFeedback(null);
    setShowRetrievalOnly(false);
    setPollSlow(false);
    setSelectedStep(null);
    setAppliedViewActive(false);

    const activeChange = retrievalResult?.changeRecord || issue?.changeRecord || null;
    const payload = {
      issueKey,
      trigger:
        overrideInputs?.trigger ||
        (issue?.hasRequirementLabel ? 'auto' : 'manual'),
    };
    if (overrideInputs?.oldText || activeChange?.oldText) {
      payload.oldText = overrideInputs?.oldText || activeChange.oldText;
    }
    if (overrideInputs?.newText || activeChange?.newText) {
      payload.newText = overrideInputs?.newText || activeChange.newText;
    }
    if (Array.isArray(overrideInputs?.manualTerms) && overrideInputs.manualTerms.length > 0) {
      payload.manualTerms = overrideInputs.manualTerms;
    }

    try {
      const result = await invoke('startRun', payload);
      const record = result?.runRecord || null;
      const newRunId = result?.runId || record?.runId;

      setStorageWarning(Boolean(result?.storageWarning || record?.storageWarning));
      setActiveRun(record);
      setRetrievalResult(record || result);

      if (record?.status === 'report_ready' || record?.status === 'done') {
        const fallbackPages = record?.retrieved?.pages || retrievalResult?.relatedPages || [];
        const normalized = normalizeReviewData(record, fallbackPages);
        setReviewData(normalized);
        setSelectedActions(buildInitialActionSelections(normalized?.proposals || []));
        setExpandedEvidence({});
        return;
      }

      setReviewData(null);

      // Check whether Rovo is available on this site before attempting to open chat.
      let isRovoEnabled = false;
      try {
        isRovoEnabled = Boolean(await rovo.isEnabled());
      } catch {
        isRovoEnabled = false;
      }

      if (!isRovoEnabled) {
        await runBasicReportFallback(issueKey, newRunId, payload);
        return;
      }

      try {
        await rovo.open({
          type: 'forge',
          agentKey: ROVO_AGENT_KEY,
          agentName: ROVO_AGENT_NAME,
          prompt: `Use your get-impact-context action with runId "${newRunId}" to load the ContextLedger candidates for ${issueKey} (do not search Jira or Confluence for the run ID). Classify each candidate and submit the JSON report using submit-impact-report with runId "${newRunId}".`,
        });
      } catch {
        // Fall back seamlessly to the deterministic queue report if opening Rovo fails.
        await runBasicReportFallback(issueKey, newRunId, payload);
      }
    } catch (err) {
      setRunErrorMessage(err?.message || 'Could not start impact analysis.');
    } finally {
      setStartingRun(false);
    }
  };

  /**
   * Refreshes Step 1 retrieval only (`findRelatedIssues`) without starting background analysis.
   */
  const handleRefreshResults = async () => {
    if (!issueKey || refreshingRetrieval) {
      return;
    }

    setRefreshingRetrieval(true);
    setRunErrorMessage(null);
    setActionError(null);

    const activeChange = retrievalResult?.changeRecord || issue?.changeRecord || null;
    const payload = { issueKey };
    if (activeChange?.oldText) {
      payload.oldText = activeChange.oldText;
    }
    if (activeChange?.newText) {
      payload.newText = activeChange.newText;
    }

    try {
      const result = await invoke('findRelatedIssues', payload);
      setRetrievalResult(result);
    } catch (err) {
      setRunErrorMessage(err?.message || 'Failed to refresh related issues.');
    } finally {
      setRefreshingRetrieval(false);
    }
  };

  /**
   * Re-runs Step 1 retrieval using user-edited manual terms (`searchWithManualTerms`).
   *
   * @param {string[]} manualTerms - Terms entered or edited in the Screen 5 empty state.
   */
  const handleSearchManualTerms = async (manualTerms) => {
    if (!issueKey || searchingManual || !Array.isArray(manualTerms) || manualTerms.length === 0) {
      return;
    }

    setSearchingManual(true);
    setRunErrorMessage(null);

    try {
      const result = await invoke('searchWithManualTerms', {
        issueKey,
        manualTerms,
        runId: activeRun?.runId,
      });
      const updated = result?.runRecord || result;
      setRetrievalResult(updated);
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
      }
    } catch (err) {
      setRunErrorMessage(err?.message || 'Failed to search with manual terms.');
    } finally {
      setSearchingManual(false);
    }
  };

  /**
   * Cancels the currently running async analysis while keeping partial retrieval results.
   */
  const handleCancelRun = async () => {
    if (!issueKey || !activeRun?.runId || cancellingRun) {
      return;
    }

    setCancellingRun(true);
    try {
      const result = await invoke('cancelAnalysisRun', {
        issueKey,
        runId: activeRun.runId,
      });
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
        setRetrievalResult(result.runRecord);
      } else {
        setActiveRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev));
      }
      setSelectedStep(null);
      setActionFeedback('Analysis run cancelled. Retrieval results were kept.');
    } catch (err) {
      setRunErrorMessage(err?.message || 'Failed to cancel the analysis run.');
    } finally {
      setCancellingRun(false);
    }
  };

  const toggleEvidence = (key) => {
    setExpandedEvidence((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const toggleActionSelection = (actionId) => {
    setSelectedActions((prev) => ({
      ...prev,
      [actionId]: !prev[actionId],
    }));
  };

  /**
   * Executes approved proposal actions via `applyApprovedChanges` and transitions to Screen 4.
   */
  const handleApplySelected = async () => {
    if (!issueKey || !reviewData || applying || rejecting) {
      return;
    }

    const approvedIds = reviewData.proposals
      .map((action, index) => action?.id || `action-${index}`)
      .filter((id) => Boolean(selectedActions[id]));

    if (approvedIds.length === 0) {
      return;
    }

    setApplying(true);
    setActionError(null);
    setActionFeedback(null);

    try {
      const result = await invoke('applyApprovedChanges', {
        issueKey,
        runId: activeRun?.runId || reviewData.runId,
        proposalId: reviewData.proposalId,
        ...(reviewData.proposalHash ? { proposalHash: reviewData.proposalHash } : {}),
        approvedIds,
      });

      const nextRunRecord = result?.runRecord || {
        ...(activeRun || {}),
        runId: result?.runId || activeRun?.runId || reviewData.runId || 'latest',
        finishedAt: new Date().toISOString(),
        actions: Array.isArray(result?.results) ? result.results : [],
        events: activeRun?.events || [],
      };

      setActiveRun(nextRunRecord);
      setAppliedViewActive(true);
      setSelectedStep(null);
      setIssue((prev) => (prev ? { ...prev, pendingReview: null } : prev));
    } catch (err) {
      setActionError(err?.message || 'Failed to apply approved changes.');
    } finally {
      setApplying(false);
    }
  };

  /**
   * Rejects the pending proposal in KVS without writing to Jira and returns to Ready.
   */
  const handleRejectAll = async () => {
    if (!issueKey || !reviewData || applying || rejecting) {
      return;
    }

    setRejecting(true);
    setActionError(null);
    setActionFeedback(null);

    try {
      await invoke('rejectProposal', {
        issueKey,
        runId: activeRun?.runId || reviewData?.runId,
      });
      setReviewData(null);
      setAppliedViewActive(false);
      setSelectedStep(null);
      setIssue((prev) => (prev ? { ...prev, pendingReview: null } : prev));
      setActionFeedback('All proposed actions rejected. Nothing was written to Jira.');
    } catch (err) {
      setActionError(err?.message || 'Failed to reject pending proposal.');
    } finally {
      setRejecting(false);
    }
  };

  /**
   * Undoes a single applied action via `undoAppliedAction`.
   */
  const handleUndoAction = async (actionId) => {
    if (!issueKey || !activeRun?.runId || busyActionId !== null) {
      return;
    }

    setBusyActionId(actionId);
    setActionError(null);

    try {
      const result = await invoke('undoAppliedAction', {
        issueKey,
        runId: activeRun.runId,
        actionId,
      });
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
      }
    } catch (err) {
      setActionError(err?.message || 'Failed to undo action.');
    } finally {
      setBusyActionId(null);
    }
  };

  /**
   * Undoes all applied actions in the current run (`undoAllApplied`) after inline confirmation.
   */
  const handleUndoAll = async () => {
    if (!issueKey || !activeRun?.runId || busyActionId !== null) {
      return;
    }

    setBusyActionId('__all__');
    setActionError(null);

    try {
      const result = await invoke('undoAllApplied', {
        issueKey,
        runId: activeRun.runId,
      });
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
      }
    } catch (err) {
      setActionError(err?.message || 'Failed to undo applied actions.');
    } finally {
      setBusyActionId(null);
    }
  };

  /**
   * Retries a single failed action via `retryFailedAction` (backend re-checks stored proposal).
   */
  const handleRetryAction = async (actionId) => {
    if (!issueKey || !activeRun?.runId || busyActionId !== null) {
      return;
    }

    setBusyActionId(actionId);
    setActionError(null);

    try {
      const result = await invoke('retryFailedAction', {
        issueKey,
        runId: activeRun.runId,
        actionId,
      });
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
      }
    } catch (err) {
      setActionError(err?.message || 'Failed to retry action.');
    } finally {
      setBusyActionId(null);
    }
  };

  /**
   * Marks a failed action as skipped via `skipFailedAction`.
   */
  const handleSkipAction = async (actionId) => {
    if (!issueKey || !activeRun?.runId || busyActionId !== null) {
      return;
    }

    setBusyActionId(actionId);
    setActionError(null);

    try {
      const result = await invoke('skipFailedAction', {
        issueKey,
        runId: activeRun.runId,
        actionId,
      });
      if (result?.runRecord) {
        setActiveRun(result.runRecord);
      }
    } catch (err) {
      setActionError(err?.message || 'Failed to skip action.');
    } finally {
      setBusyActionId(null);
    }
  };

  /**
   * Navigates from Screen 4's "View full trace in History" directly to that run in History.
   */
  const handleViewInHistory = (runId) => {
    setHighlightedRunId(runId);
    setActiveTab(1);
    loadRunHistory();
  };

  /**
   * Re-runs a historical trace from Screen 6 without overwriting the original trace.
   */
  const handleRerunFromHistory = (run) => {
    setActiveTab(0);
    handleStartAnalysis({
      oldText: run?.inputs?.oldText,
      newText: run?.inputs?.newText,
      manualTerms: run?.inputs?.manualTerms,
      trigger: run?.trigger,
    });
  };

  /**
   * Opens a historical run's saved results inside the Impact tab.
   */
  const handleOpenResultsFromHistory = (run) => {
    setActiveRun(run);
    setRetrievalResult(run);
    setSelectedStep(null);
    setShowRetrievalOnly(false);

    const fallbackPages = run?.retrieved?.pages || run?.relatedPages || [];
    const normalized = run?.report ? normalizeReviewData(run, fallbackPages) : null;
    setReviewData(normalized);
    if (normalized) {
      setSelectedActions(buildInitialActionSelections(normalized.proposals || []));
    }

    const hasActions = Array.isArray(run?.actions) && run.actions.length > 0;
    setAppliedViewActive(hasActions);
    setActiveTab(0);
  };

  if (!context) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="small" />
        <Text>Loading Jira context...</Text>
      </Inline>
    );
  }

  const isDevelopment = Boolean(
    issue?.isDevelopment || context?.environmentType === 'DEVELOPMENT'
  );
  const activeChangeRecord =
    retrievalResult?.changeRecord || activeRun?.changeRecord || issue?.changeRecord || null;
  const isReadyWithLabel = Boolean(issue?.hasRequirementLabel);
  const projectKey =
    retrievalResult?.issue?.projectKey || activeRun?.issueKey?.split('-')[0] || issue?.projectKey || '';

  const isRunning =
    activeRun?.status === 'running' || activeRun?.status === 'awaiting_agent';
  const isFailedRun = activeRun?.status === 'failed' && !showRetrievalOnly;
  const isRovoFailure = Boolean(
    activeRun?.source === 'rovo' ||
      activeRun?.error?.code === 'agent_timeout' ||
      activeRun?.error?.code === 'AGENT_UNAVAILABLE' ||
      activeRun?.error?.code === 'AGENT_NOT_ENABLED'
  );
  const hasAppliedActions = Boolean(
    appliedViewActive && Array.isArray(activeRun?.actions) && activeRun.actions.length > 0
  );
  const isReviewMode = Boolean(!isRunning && !isFailedRun && !hasAppliedActions && reviewData);

  const { reachedStep, failedStep } = deriveProgressState(
    activeRun,
    hasAppliedActions,
    Boolean(reviewData)
  );
  const isViewingPastStep =
    typeof selectedStep === 'number' && selectedStep >= 1 && selectedStep < reachedStep;

  // Check if the issue was edited after the displayed run started.
  const editedAtMs = issue?.changeRecord?.editedAt
    ? new Date(issue.changeRecord.editedAt).getTime()
    : 0;
  const runStartedMs = activeRun?.startedAt ? new Date(activeRun.startedAt).getTime() : 0;
  const issueChangedAfterRun = Boolean(
    activeRun?.issueChangedAfterRun ||
      (editedAtMs > 0 && runStartedMs > 0 && editedAtMs > runStartedMs)
  );

  // Show inline word diff in Screen 2 / 3 / 4 header if a changeRecord diff is present.
  const headerDiff =
    (isRunning || isReviewMode || hasAppliedActions) && activeChangeRecord
      ? computeInlineDiff(activeChangeRecord.oldText, activeChangeRecord.newText)
      : null;

  return (
    <Box paddingBlock="space.100">
      <Stack space="space.150">
        {/* Top brand bar: ContextLedger + DEV tag (development environment only) */}
        {/* <Inline space="space.100" alignBlock="center" shouldWrap>
          <Strong>ContextLedger</Strong>
          {isDevelopment && <Tag text="DEV" color="grey" />}
        </Inline> */}

        {/* Shared 2-tab bar under header on every screen */}
        <Tabs id="contextledger-tabs" selected={activeTab} onChange={handleTabChange}>
          <TabList>
            <Tab>Impact</Tab>
            <Tab>History</Tab>
          </TabList>

          {/* ==================== IMPACT TAB ==================== */}
          <TabPanel>
            <Box paddingBlockStart="space.150">
              <Stack space="space.200">
                {loadingIssue && (
                  <Inline space="space.100" alignBlock="center">
                    <Spinner size="small" />
                    <Text>{`Reading ${issueKey}...`}</Text>
                  </Inline>
                )}

                {issueError && (
                  <SectionMessage appearance="error" title="Could not load issue">
                    <Text>{issueError}</Text>
                  </SectionMessage>
                )}

                {storageWarning && (
                  <SectionMessage appearance="warning" title="History storage unavailable">
                    <Text>
                      Couldn&apos;t save this run. Results are shown but won&apos;t appear in
                      History.
                    </Text>
                  </SectionMessage>
                )}

                {/* Issue header row + summary (or inline diff in Screens 2, 3, 4) */}
                {issue && (
                  <Stack space="space.100">
                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      <Heading as="h3">{issue.key}</Heading>
                      <Lozenge appearance={getStatusLozengeAppearance(issue.status)}>
                        {issue.status}
                      </Lozenge>
                      {isReadyWithLabel && <Tag text="requirement" color="green" />}
                    </Inline>

                    {headerDiff ? (
                      <Inline space="space.050" alignBlock="center" shouldWrap>
                        {headerDiff.prefix && <Text>{headerDiff.prefix}</Text>}
                        {headerDiff.added && (
                          <Text color="color.text.success">{headerDiff.added}</Text>
                        )}
                        {headerDiff.removed && (
                          <Text as="strike" color="color.text.danger">
                            {headerDiff.removed}
                          </Text>
                        )}
                        {headerDiff.suffix && <Text>{headerDiff.suffix}</Text>}
                      </Inline>
                    ) : (
                      <Text>{issue.summary}</Text>
                    )}
                  </Stack>
                )}

                {actionFeedback && (
                  <SectionMessage appearance="success" title="Status update">
                    <Text>{actionFeedback}</Text>
                  </SectionMessage>
                )}

                {actionError && (
                  <SectionMessage appearance="error" title="Action error">
                    <Text>{actionError}</Text>
                  </SectionMessage>
                )}

                {runErrorMessage && (
                  <SectionMessage appearance="error" title="Impact analysis error">
                    <Text>{runErrorMessage}</Text>
                  </SectionMessage>
                )}

                {/* Clickable 4-step Progress Line (shown across all Impact states once issue loads) */}
                {issue && (
                  <ProgressSteps
                    reachedStep={reachedStep}
                    failedStep={failedStep}
                    selectedStep={selectedStep}
                    onSelectStep={setSelectedStep}
                    issueChangedAfterRun={issueChangedAfterRun}
                  />
                )}

                {/* ========== PAST STEP READ-ONLY VIEW (when user clicks a completed step) ========== */}
                {issue && isViewingPastStep && (
                  <Stack space="space.200">
                    {selectedStep === 1 && retrievalResult && (
                      <RetrievalSection
                        retrieval={retrievalResult}
                        projectKey={projectKey}
                        readOnly
                      />
                    )}
                    {selectedStep === 2 && (
                      <AnalyzeStageView
                        runRecord={activeRun}
                        expandedEvidence={expandedEvidence}
                        onToggleEvidence={toggleEvidence}
                      />
                    )}
                    {selectedStep === 3 && reviewData && (
                      <ReviewView
                        reviewData={reviewData}
                        expandedEvidence={expandedEvidence}
                        onToggleEvidence={toggleEvidence}
                        selectedActions={selectedActions}
                        onToggleAction={toggleActionSelection}
                        readOnly
                        appliedActions={activeRun?.actions || []}
                        onApplySelected={handleApplySelected}
                        onRejectAll={handleRejectAll}
                      />
                    )}
                    {selectedStep === 4 && activeRun && (
                      <AppliedView
                        runRecord={activeRun}
                        readOnly
                        onUndoAction={handleUndoAction}
                        onUndoAll={handleUndoAll}
                        onRetryAction={handleRetryAction}
                        onSkipAction={handleSkipAction}
                        onViewInHistory={handleViewInHistory}
                        onBackToResults={() => setSelectedStep(null)}
                      />
                    )}
                  </Stack>
                )}

                {/* ========== CURRENT STEP VIEWS (when NOT viewing a past step) ========== */}
                {issue && !isViewingPastStep && (
                  <Stack space="space.200">
                    {/* SCREEN 3: LOADING (analysis running) */}
                    {isRunning && (
                      <LoadingView
                        runRecord={activeRun}
                        cancelling={cancellingRun}
                        isTakingLong={pollSlow}
                        onCancelRun={handleCancelRun}
                        onRetryRun={() => handleStartAnalysis()}
                      />
                    )}

                    {/* SCREEN 5: ANALYSIS FAILED (keeps retrieval results visible below) */}
                    {!isRunning && isFailedRun && (
                      <Stack space="space.200">
                        <FailureCard
                          error={activeRun?.error}
                          runId={activeRun?.runId}
                          retrying={startingRun}
                          generatingBasic={generatingBasic}
                          isRovoFailure={isRovoFailure}
                          onRetry={() => handleStartAnalysis()}
                          onGenerateBasicReport={handleGenerateBasicReport}
                          onShowRetrievalOnly={() => setShowRetrievalOnly(true)}
                        />
                        {retrievalResult && (
                          <RetrievalSection
                            retrieval={retrievalResult}
                            projectKey={projectKey}
                            searchingManual={searchingManual}
                            onSearchManualTerms={handleSearchManualTerms}
                          />
                        )}
                      </Stack>
                    )}

                    {/* SCREEN 4: APPLIED RESULTS, UNDO & AUDIT TRAIL */}
                    {!isRunning && !isFailedRun && hasAppliedActions && activeRun && (
                      <AppliedView
                        runRecord={activeRun}
                        busyActionId={busyActionId}
                        onUndoAction={handleUndoAction}
                        onUndoAll={handleUndoAll}
                        onRetryAction={handleRetryAction}
                        onSkipAction={handleSkipAction}
                        onViewInHistory={handleViewInHistory}
                        onBackToResults={() => {
                          setAppliedViewActive(false);
                          setSelectedStep(null);
                        }}
                      />
                    )}

                    {/* SCREEN 2: REVIEW AND APPROVE */}
                    {!isRunning && !isFailedRun && !hasAppliedActions && isReviewMode && (
                      <ReviewView
                        reviewData={reviewData}
                        expandedEvidence={expandedEvidence}
                        onToggleEvidence={toggleEvidence}
                        selectedActions={selectedActions}
                        onToggleAction={toggleActionSelection}
                        applying={applying}
                        rejecting={rejecting}
                        onApplySelected={handleApplySelected}
                        onRejectAll={handleRejectAll}
                      />
                    )}

                    {/* SCREENS 1a & 1b: READY / MANUAL */}
                    {!isRunning &&
                      !isFailedRun &&
                      !hasAppliedActions &&
                      !isReviewMode && (
                        <Stack space="space.200">
                          {/* Screen 1a: Amber Requirement changed card (only when changeRecord exists) */}
                          {isReadyWithLabel && activeChangeRecord && (
                            <Box xcss={amberCardStyle}>
                              <Stack space="space.075">
                                <Inline spread="space-between" alignBlock="center" shouldWrap>
                                  <Text weight="bold">Requirement changed</Text>
                                  <Tag text="Analysis pending" color="yellow" />
                                </Inline>
                                <Text size="small" color="color.text.subtle">
                                  {`Description edited ${formatEditedTime(
                                    activeChangeRecord.editedAt
                                  )} by ${activeChangeRecord.editorName || 'Unknown editor'}`}
                                </Text>
                                <Stack space="space.025">
                                  {activeChangeRecord.oldText && (
                                    <Text as="strike" color="color.text.danger">
                                      {activeChangeRecord.oldText}
                                    </Text>
                                  )}
                                  {activeChangeRecord.newText && (
                                    <Text color="color.text.success">
                                      {activeChangeRecord.newText}
                                    </Text>
                                  )}
                                </Stack>
                              </Stack>
                            </Box>
                          )}

                          {/* Screen 1b: Blue SectionMessage when requirement label is missing */}
                          {!isReadyWithLabel && (
                            <SectionMessage
                              appearance="information"
                              title="Not labeled as a requirement"
                            >
                              <Stack space="space.100">
                                <Text>
                                  Add the requirement label to track changes to this issue
                                  automatically. You can still run a manual analysis.
                                </Text>
                                <Inline space="space.100" alignBlock="center">
                                  <Button
                                    appearance="primary"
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
                            <SectionMessage
                              appearance="error"
                              title="Could not add requirement label"
                            >
                              <Text>{addLabelError}</Text>
                            </SectionMessage>
                          )}

                          {/* Action triggers: 1a vs 1b */}
                          {isReadyWithLabel ? (
                            <Stack space="space.075">
                              <Inline space="space.100" alignBlock="center" shouldWrap>
                                <Button
                                  appearance="primary"
                                  isDisabled={!issueKey || startingRun || refreshingRetrieval}
                                  onClick={() => handleStartAnalysis()}
                                >
                                  {startingRun ? 'Starting analysis...' : 'Analyze with Rovo'}
                                </Button>
                                <Button
                                  appearance="default"
                                  isDisabled={!issueKey || startingRun || refreshingRetrieval}
                                  onClick={handleRefreshResults}
                                >
                                  {refreshingRetrieval ? 'Refreshing...' : 'Refresh results'}
                                </Button>
                                {(startingRun || refreshingRetrieval) && <Spinner size="small" />}
                              </Inline>
                              <Text size="small" color="color.text.subtle">
                                Nothing is written to Jira until you approve it.
                              </Text>
                            </Stack>
                          ) : (
                            <Stack space="space.075">
                              <Inline space="space.100" alignBlock="center" shouldWrap>
                                <Button
                                  appearance="default"
                                  isDisabled={!issueKey || startingRun}
                                  onClick={() => handleStartAnalysis()}
                                >
                                  {startingRun ? 'Starting analysis...' : 'Analyze with Rovo'}
                                </Button>
                                <Tag text="Manual mode" color="grey" />
                                {startingRun && <Spinner size="small" />}
                              </Inline>
                              <Text size="small" color="color.text.subtle">
                                Manual mode has no change comparison, so terms come from the
                                summary. Nothing is written to Jira until you approve it.
                              </Text>
                            </Stack>
                          )}

                          {retrievalResult && (
                            <RetrievalSection
                              retrieval={retrievalResult}
                              projectKey={projectKey}
                              searchingManual={searchingManual}
                              onSearchManualTerms={handleSearchManualTerms}
                            />
                          )}
                        </Stack>
                      )}
                  </Stack>
                )}
              </Stack>
            </Box>
          </TabPanel>

          {/* ==================== HISTORY TAB ==================== */}
          <TabPanel>
            <Box paddingBlockStart="space.150">
              <HistoryTab
                runs={historyRuns}
                summary={historySummary}
                loading={loadingHistory}
                error={historyError}
                highlightedRunId={highlightedRunId}
                onRefreshHistory={loadRunHistory}
                onRerun={handleRerunFromHistory}
                onOpenResults={handleOpenResultsFromHistory}
              />
            </Box>
          </TabPanel>
        </Tabs>
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
