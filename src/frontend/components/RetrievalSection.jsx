import React, { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Inline,
  Lozenge,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
  Textfield,
} from '@forge/react';
import {
  amberCardStyle,
  cardStyle,
  formatSearchTermChipText,
  getRelevanceTagColor,
  getSourceTagProps,
  getStatusLozengeAppearance,
  normalizeSearchTerm,
  subtleCardStyle,
} from '../styles.js';

/**
 * Displays Step 1 retrieval output:
 * - "Some results are hidden" permission notice when `hiddenCount > 0`
 * - "No related items found" empty state with editable term chips + "+ Add term" + "Search again"
 * - Ranked search terms, related Jira issue cards, related Confluence page cards, and footer.
 *
 * Used both on Screen 1a/1b and when viewing Step 1 read-only from later steps.
 *
 * @param {{
 *   retrieval: object,
 *   projectKey: string,
 *   readOnly?: boolean,
 *   searchingManual?: boolean,
 *   onSearchManualTerms?: (terms: string[]) => void
 * }} props
 */
const RetrievalSection = ({
  retrieval,
  projectKey,
  readOnly = false,
  searchingManual = false,
  onSearchManualTerms,
}) => {
  const termRanking = retrieval?.termRanking;
  const rawSearchTerms =
    Array.isArray(termRanking?.terms) && termRanking.terms.length > 0
      ? termRanking.terms
      : Array.isArray(retrieval?.searchTerms)
        ? retrieval.searchTerms
        : Array.isArray(retrieval?.inputs?.manualTerms)
          ? retrieval.inputs.manualTerms
          : Array.isArray(retrieval?.inputs?.terms)
            ? retrieval.inputs.terms
            : [];

  const displayedSearchTerms = rawSearchTerms
    .slice(0, 5)
    .map(normalizeSearchTerm)
    .filter((entry) => entry.term);

  const relatedIssues = Array.isArray(retrieval?.relatedIssues)
    ? retrieval.relatedIssues
    : [];
  const relatedPages = Array.isArray(retrieval?.relatedPages)
    ? retrieval.relatedPages
    : [];
  const warnings = Array.isArray(retrieval?.warnings) ? retrieval.warnings : [];
  const confluenceUnavailable = warnings.includes('confluence_unavailable');
  const hiddenCount =
    typeof retrieval?.hiddenCount === 'number' && retrieval.hiddenCount > 0
      ? retrieval.hiddenCount
      : 0;

  const searchedIssuesCount =
    typeof termRanking?.N === 'number' && Number.isFinite(termRanking.N)
      ? termRanking.N
      : Array.isArray(retrieval?.retrieved?.issues)
        ? retrieval.retrieved.issues.length
        : typeof retrieval?.retrieved?.issues === 'number'
          ? retrieval.retrieved.issues
          : relatedIssues.length;
  const searchedPagesCount =
    typeof retrieval?.searchedPagesCount === 'number' &&
    Number.isFinite(retrieval.searchedPagesCount)
      ? retrieval.searchedPagesCount
      : Array.isArray(retrieval?.retrieved?.pages)
        ? retrieval.retrieved.pages.length
        : typeof retrieval?.retrieved?.pages === 'number'
          ? retrieval.retrieved.pages
          : relatedPages.length;

  // Local editable term list for the Screen 5 "No related items found" card.
  const [editableTerms, setEditableTerms] = useState([]);
  const [addingTerm, setAddingTerm] = useState(false);
  const [newTermInput, setNewTermInput] = useState('');

  useEffect(() => {
    setEditableTerms(displayedSearchTerms.map((item) => item.term));
    setAddingTerm(false);
    setNewTermInput('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrieval]);

  const isEmptyResults = relatedIssues.length === 0 && relatedPages.length === 0;

  // Compact amber notice displayed whenever Confluence CQL search failed.
  const confluenceUnavailableNotice = confluenceUnavailable ? (
    <Box xcss={amberCardStyle}>
      <Text size="small">
        Confluence search is currently unavailable. Showing Jira results instead.
      </Text>
    </Box>
  ) : null;

  const handleRemoveEditableTerm = (termToRemove) => {
    setEditableTerms((prev) => prev.filter((item) => item !== termToRemove));
  };

  const handleConfirmAddTerm = () => {
    const cleaned = newTermInput.trim();
    if (!cleaned) {
      return;
    }
    setEditableTerms((prev) => (prev.includes(cleaned) ? prev : [...prev, cleaned]));
    setNewTermInput('');
    setAddingTerm(false);
  };

  const handleSearchAgain = () => {
    if (readOnly || !onSearchManualTerms || editableTerms.length === 0) {
      return;
    }
    onSearchManualTerms(editableTerms);
  };

  return (
    <Stack space="space.200">
      {/* Hidden results notice (Screen 5) */}
      {hiddenCount > 0 && (
        <Box xcss={cardStyle}>
          <Stack space="space.050">
            <Text weight="bold">Some results are hidden</Text>
            <Text size="small" color="color.text.subtle">
              {`You don't have permission to view ${hiddenCount} related ${
                hiddenCount === 1 ? 'item' : 'items'
              }, so they are not shown or cited.`}
            </Text>
          </Stack>
        </Box>
      )}

      {/* Empty state card with editable term chips (Screen 5) */}
      {isEmptyResults && (
        <Box xcss={cardStyle}>
          <Stack space="space.100">
            <Text weight="bold">No related items found</Text>
            <Text size="small" color="color.text.subtle">
              {`Searched ${searchedIssuesCount} ${
                searchedIssuesCount === 1 ? 'issue' : 'issues'
              } and ${searchedPagesCount} ${
                searchedPagesCount === 1 ? 'page' : 'pages'
              } for these terms:`}
            </Text>

            <Inline space="space.075" alignBlock="center" shouldWrap>
              {editableTerms.map((term) =>
                readOnly ? (
                  <Tag key={term} text={term} color="grey" />
                ) : (
                  <Tag
                    key={term}
                    text={term}
                    isRemovable
                    removeButtonLabel={`Remove ${term}`}
                    onAfterRemoveAction={() => handleRemoveEditableTerm(term)}
                  />
                )
              )}
              {!readOnly && !addingTerm && (
                <Button
                  appearance="default"
                  spacing="compact"
                  isDisabled={searchingManual}
                  onClick={() => setAddingTerm(true)}
                >
                  + Add term
                </Button>
              )}
            </Inline>

            {!readOnly && addingTerm && (
              <Inline space="space.075" alignBlock="center" shouldWrap>
                <Textfield
                  isCompact
                  placeholder="Enter search term..."
                  value={newTermInput}
                  isDisabled={searchingManual}
                  onChange={(event) => setNewTermInput(event?.target?.value || '')}
                />
                <Button
                  appearance="primary"
                  spacing="compact"
                  isDisabled={!newTermInput.trim() || searchingManual}
                  onClick={handleConfirmAddTerm}
                >
                  Add
                </Button>
                <Button
                  appearance="subtle"
                  spacing="compact"
                  onClick={() => {
                    setAddingTerm(false);
                    setNewTermInput('');
                  }}
                >
                  Cancel
                </Button>
              </Inline>
            )}

            {!readOnly && onSearchManualTerms && (
              <Inline space="space.100" alignBlock="center">
                <Button
                  appearance="primary"
                  isDisabled={searchingManual || editableTerms.length === 0}
                  onClick={handleSearchAgain}
                >
                  {searchingManual ? 'Searching...' : 'Search again'}
                </Button>
                {searchingManual && <Spinner size="small" />}
              </Inline>
            )}

            <Text size="small" color="color.text.subtle">
              To improve results, link related issues in Jira or add the decision label to your
              decision pages.
            </Text>
          </Stack>
        </Box>
      )}

      {/* Show Confluence outage notice even when both Jira and Confluence returned no items */}
      {isEmptyResults && confluenceUnavailable && (
        <Stack space="space.100">
          <Text size="small" weight="bold" color="color.text.subtle">
            {`RELATED CONFLUENCE PAGES (${relatedPages.length})`}
          </Text>
          {confluenceUnavailableNotice}
        </Stack>
      )}

      {/* Standard ranked search terms + issue/page cards when results exist */}
      {!isEmptyResults && (
        <Stack space="space.200">
          {displayedSearchTerms.length > 0 && (
            <Stack space="space.075">
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text size="small" weight="bold" color="color.text.subtle">
                  SEARCH TERMS
                </Text>
                {termRanking?.usedFallback && <Lozenge appearance="moved">fallback</Lozenge>}
              </Inline>
              <Inline space="space.075" shouldWrap>
                {displayedSearchTerms.map((entry, idx) => (
                  <Tag
                    key={`${entry.term}-${idx}`}
                    text={formatSearchTermChipText(entry)}
                    color={entry.generic ? 'grey' : entry.fromChange ? 'blue' : 'standard'}
                  />
                ))}
              </Inline>
              <Text size="small" color="color.text.subtle">
                Rare terms rank first. Generic terms are used only as a fallback.
              </Text>
            </Stack>
          )}

          <Stack space="space.100">
            <Text size="small" weight="bold" color="color.text.subtle">
              {`RELATED JIRA ISSUES (${relatedIssues.length})`}
            </Text>
            {relatedIssues.length > 0 ? (
              relatedIssues.map((item) => {
                const sourceTag = getSourceTagProps(item.source);
                const relationLine = [
                  item.relation,
                  item.isOtherProject ? 'other project' : '',
                ]
                  .filter(Boolean)
                  .join(' · ');

                return (
                  <Box key={item.key} xcss={cardStyle}>
                    <Stack space="space.075">
                      <Inline spread="space-between" alignBlock="center" shouldWrap>
                        <Inline space="space.075" alignBlock="center" shouldWrap>
                          <Strong>{item.key}</Strong>
                          <Lozenge appearance={getStatusLozengeAppearance(item.status)}>
                            {item.status}
                          </Lozenge>
                        </Inline>
                        {item.relevance && (
                          <Tag
                            text={`Relevance: ${item.relevance}`}
                            color={getRelevanceTagColor(item.relevance)}
                          />
                        )}
                      </Inline>
                      <Text>{item.summary}</Text>
                      {relationLine && (
                        <Text size="small" color="color.text.subtle">
                          {relationLine}
                        </Text>
                      )}
                      <Inline space="space.075" alignBlock="center" shouldWrap>
                        <Tag text={sourceTag.label} color={sourceTag.color} />
                        <Text size="small" color="color.text.subtle">
                          {`Why: ${item.whyMatched || '-'}`}
                        </Text>
                      </Inline>
                    </Stack>
                  </Box>
                );
              })
            ) : (
              <Box xcss={subtleCardStyle}>
                <Text size="small" color="color.text.subtle">
                  {`No linked issues or matching issues found in project ${projectKey}.`}
                </Text>
              </Box>
            )}
          </Stack>

          <Stack space="space.100">
            <Text size="small" weight="bold" color="color.text.subtle">
              {`RELATED CONFLUENCE PAGES (${relatedPages.length})`}
            </Text>
            {confluenceUnavailableNotice}
            {relatedPages.length > 0 ? (
              relatedPages.map((page, idx) => {
                const isDecision = Boolean(
                  page.isDecision ||
                    (Array.isArray(page.labels) && page.labels.includes('decision'))
                );
                // Support both `spaceKey` (from confluencePages.js) and legacy `space`.
                const spaceKey = page.spaceKey || page.space || '';
                const whyText =
                  Array.isArray(page.matchedTerms) && page.matchedTerms.length > 0
                    ? `Why: matched ${page.matchedTerms.join(', ')}`
                    : page.whyMatched || '';
                const pageMeta = [spaceKey ? `space ${spaceKey}` : '', whyText]
                  .filter(Boolean)
                  .join(' · ');

                return (
                  <Box key={page.id || page.title || idx} xcss={cardStyle}>
                    <Stack space="space.050">
                      <Inline space="space.075" alignBlock="center" shouldWrap>
                        <Strong>{page.title}</Strong>
                        {isDecision && <Tag text="decision" color="purple" />}
                      </Inline>
                      {pageMeta && (
                        <Text size="small" color="color.text.subtle">
                          {pageMeta}
                        </Text>
                      )}
                    </Stack>
                  </Box>
                );
              })
            ) : !confluenceUnavailable ? (
              <Box xcss={subtleCardStyle}>
                <Text size="small" color="color.text.subtle">
                  No pages matched these terms. Pages labeled decision are searched first.
                </Text>
              </Box>
            ) : null}
          </Stack>

          <Text size="small" color="color.text.subtle">
            {`Searched ${searchedIssuesCount} ${
              searchedIssuesCount === 1 ? 'issue' : 'issues'
            } and ${searchedPagesCount} ${
              searchedPagesCount === 1 ? 'page' : 'pages'
            } in project ${projectKey}`}
          </Text>
        </Stack>
      )}
    </Stack>
  );
};

export default RetrievalSection;
