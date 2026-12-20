import React from 'react';
import { Box, Button, Inline, Stack, Text, Tooltip, xcss } from '@forge/react';
import { amberCardStyle, blueSubtleCardStyle } from '../styles.js';

const completedStepUnderlineStyle = xcss({
  borderBottomColor: 'color.border.information',
  borderBottomStyle: 'solid',
  borderBottomWidth: 'border.width',
  paddingBlock: 'space.050',
});

const currentStepUnderlineStyle = xcss({
  borderBottomColor: 'color.border.information',
  borderBottomStyle: 'solid',
  borderBottomWidth: 'border.width.selected',
  paddingBlock: 'space.050',
});

const failedStepUnderlineStyle = xcss({
  borderBottomColor: 'color.border.danger',
  borderBottomStyle: 'solid',
  borderBottomWidth: 'border.width.selected',
  paddingBlock: 'space.050',
});

const futureStepBoxStyle = xcss({
  paddingBlock: 'space.050',
});

const WORKFLOW_STEPS = [
  { num: 1, shortLabel: 'Retrieve', label: '1 Retrieve' },
  { num: 2, shortLabel: 'Analyze', label: '2 Analyze' },
  { num: 3, shortLabel: 'Review', label: '3 Review' },
  { num: 4, shortLabel: 'Apply', label: '4 Apply' },
];

/**
 * Clickable 4-step progress line (`1 Retrieve › 2 Analyze › 3 Review › 4 Apply`).
 * - Completed steps (< `reachedStep`) render as blue underlined clickable buttons with a `✓`.
 * - Current step (`reachedStep`) renders as bold dark text with a blue underline (or red if failed).
 * - Future steps (> `reachedStep`) render as grey non-clickable text.
 * - When `selectedStep` is set to a past stage, shows the read-only navigation bar and optional
 *   amber warning if the issue was edited after the run started.
 *
 * @param {{
 *   reachedStep: 1 | 2 | 3 | 4,
 *   failedStep?: number | null,
 *   selectedStep: number | null,
 *   onSelectStep: (stepNum: number | null) => void,
 *   issueChangedAfterRun?: boolean
 * }} props
 */
const ProgressSteps = ({
  reachedStep,
  failedStep = null,
  selectedStep,
  onSelectStep,
  issueChangedAfterRun = false,
}) => {
  const isViewingPast =
    typeof selectedStep === 'number' && selectedStep >= 1 && selectedStep < reachedStep;

  return (
    <Stack space="space.100">
      <Inline space="space.075" alignBlock="center" shouldWrap>
        {WORKFLOW_STEPS.map((step, index) => {
          const isCompleted = step.num < reachedStep;
          const isFailed = failedStep === step.num;
          const isCurrent = step.num === reachedStep && !isFailed;
          const isViewingThis = selectedStep === step.num;

          let stepElement = null;
          if (isCompleted) {
            stepElement = (
              <Tooltip content={`Back to ${step.shortLabel}`}>
                <Button
                  appearance="subtle"
                  spacing="compact"
                  onClick={() => onSelectStep(step.num)}
                >
                  <Box xcss={isViewingThis ? currentStepUnderlineStyle : completedStepUnderlineStyle}>
                    <Text
                      size="small"
                      color="color.text.information"
                      weight={isViewingThis ? 'bold' : 'medium'}
                    >
                      {`✓ ${step.label}`}
                    </Text>
                  </Box>
                </Button>
              </Tooltip>
            );
          } else if (isFailed) {
            stepElement = (
              <Box xcss={failedStepUnderlineStyle}>
                <Text size="small" color="color.text.danger" weight="bold">
                  {`✕ ${step.label}`}
                </Text>
              </Box>
            );
          } else if (isCurrent) {
            stepElement = (
              <Box xcss={currentStepUnderlineStyle}>
                <Text size="small" color="color.text" weight="bold">
                  {step.label}
                </Text>
              </Box>
            );
          } else {
            stepElement = (
              <Box xcss={futureStepBoxStyle}>
                <Text size="small" color="color.text.subtlest">
                  {step.label}
                </Text>
              </Box>
            );
          }

          return (
            <Inline key={step.num} space="space.075" alignBlock="center">
              {stepElement}
              {index < WORKFLOW_STEPS.length - 1 && (
                <Text size="small" color="color.text.subtlest">
                  ›
                </Text>
              )}
            </Inline>
          );
        })}
      </Inline>

      {isViewingPast && (
        <Box xcss={blueSubtleCardStyle}>
          <Inline spread="space-between" alignBlock="center" shouldWrap>
            <Text size="small" weight="medium" color="color.text.information">
              {`Viewing step ${selectedStep} of this run (read-only)`}
            </Text>
            <Button
              appearance="subtle"
              spacing="compact"
              onClick={() => onSelectStep(null)}
            >
              Back to current step
            </Button>
          </Inline>
        </Box>
      )}

      {isViewingPast && issueChangedAfterRun && (
        <Box xcss={amberCardStyle}>
          <Text size="small">
            This run used an earlier version of the requirement.
          </Text>
        </Box>
      )}
    </Stack>
  );
};

export default ProgressSteps;
