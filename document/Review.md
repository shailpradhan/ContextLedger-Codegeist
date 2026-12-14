# ContextLedger: Design and Screenshot Review

Review of the MVP design doc (draft v1, 11 Dec 2026) and the current panel state (DESIGN-1), 13 Dec 2026.

## Summary

The design is solid. Scope is tight, the approval gate is clear, and the cut lines are sensible. The screenshot shows retrieval is the weak point. Fixes below are ordered by impact.

## Screenshot problems

1. **Weak keywords.** Of the 5 JQL keywords, 3 are generic ("create", "new", "prototype"), so only "overwatch" is useful. Add a stop-list of generic verbs and adjectives, and rank terms by rarity. Search quoted phrases first, then single terms.
2. **Scope label contradicts the result.** The panel says "project DESIGN", but ENGS-22 is from another project, found through an issue link. Cross-project analysis is a non-goal in the doc. Either label it "linked (cross-project)" or filter it out of JQL results and keep it for explicit links only.
3. **"blocks" has no direction.** Show "blocks" or "is blocked by" relative to DESIGN-1. Right now the relation can't be acted on.
4. **The label warning appears twice.** The yellow lozenge and the blue banner say the same thing. Keep the banner and add an **Add label** button so one click fixes it.
5. **The button and the results don't connect.** Retrieval results show before "Analyze impact" is clicked. Make the button the primary action, and show what it adds (report, citations, proposals) under the retrieved list.
6. **The table is cramped.** "\[System\] Service request" wraps. Drop the Type column or abbreviate it, and add a one-line **why matched** snippet per row. That snippet becomes the citation evidence.

## Design doc problems

1. **The agent could write.** Section 4 lists the apply action next to the Rovo agent's Forge actions, which contradicts "agent has no write access". Keep apply as a UI-only function that the panel calls, not an agent-exposed action.
2. **Possible trigger loop.** If the trigger adds a label to flag the issue, that write fires another issue-updated event. Flag via storage or an issue property, or ignore events authored by the app. Also watch summary changes, not just description.
3. **Citation validation only checks existence.** A real issue key cited for a false claim passes. Require each citation to include a quoted snippet, and check that the snippet appears in the cited item's text. Report both citation validity rate and snippet-match rate.
4. **Keyword extraction is undefined.** This is the make-or-break step. Diff the old and new text. Terms that were removed (e.g. "JWT") are the best search terms for outdated content.
5. **Evaluation doesn't match seed data.** The plan has 5 scenarios, but section 10 seeds one (JWT to OAuth, 15 issues, 5 pages). Either seed 5 small scenarios or cut to 3. Report precision and recall, not just counts.
6. **No Rovo fallback.** It's called the biggest assumption but has no mitigation. Define one now, such as the panel running retrieval plus a deterministic report template.
7. **Section 13 is still unchecked.** Verify the deadline and judging criteria today, since the whole 11-day timeline depends on them. Day 5 (Rovo skeleton) is also the riskiest day. Try a minimal agent with one read action earlier.

## Next steps (in order)

1. Fix keyword filtering and add the "why matched" snippet.
2. Seed the Payments Platform data now, so testing runs against known answers instead of ad-hoc issues.
3. Add the label button and the relation direction.
4. Decide the apply-action placement before building Day 7.
