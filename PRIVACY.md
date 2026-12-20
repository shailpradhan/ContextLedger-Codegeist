# ContextLedger Privacy Policy

Last updated: December 20, 2026

ContextLedger is an Atlassian Forge app built by Shail Pradhan for the Atlassian Codegeist 2026 hackathon. It runs entirely on Atlassian's Forge platform. Contact: shail.pradhan@icloud.com

## What the app does

When a user runs an analysis from the Jira issue panel, ContextLedger finds related Jira issues and Confluence pages, explains the likely impact with cited evidence, and, only after a user approves, updates Jira (for example by adding comments, creating follow-up tasks, adding labels, or updating an issue description). Users can also explicitly add the `requirement` label from the panel and undo applied actions.

## Data the app accesses

The app reads data only as the signed-in user who starts an analysis, so it never shows content that user cannot already see. It reads:
- Jira issue summaries, descriptions, labels, links, statuses, issue types and project keys
- Confluence page titles, labels, metadata (via the v1 content endpoint without body expansion when re-verifying citations) and text excerpts returned by search

## Data the app stores

The app stores the following in Forge hosted storage, which is provided by Atlassian:
- Analysis run records: issue keys, search terms, summaries and short text excerpts (capped at 1,500 characters per candidate) of related issues and pages, the impact report, proposed actions, approval status and a trace of the run
- Run lookup entries mapping a random run ID to its Jira issue key, and per-run proposal hashes so only the displayed proposal can be applied
- Optional change records (old and new requirement text, edit time and editor name) when present
- Undo snapshots for applied actions (including the previous issue description and applied comment, label or task details) so actions can be reversed
- Aggregate project-level search-term document-frequency counts cached for 6 hours
- The Atlassian account ID of the user who started each run, used to make sure only that user can use the run

## Logging

Operational logs generated inside Forge record identifiers (such as run IDs and issue keys), counts, HTTP status codes, timings and payload key names. The app does not log full issue or page text bodies or credentials in normal operation.

## Data sent outside Atlassian

None. The app does not send data to any external server, does not use third-party analytics or advertising, and does not sell or share data. If you use the Rovo agent, the agent's processing is done by Atlassian Rovo under Atlassian's own terms and policies.

## Changes the app makes in Jira

The app changes Jira only after a user reviews the proposed actions and clicks Apply (or explicitly clicks **Add label** to add the `requirement` label, or **Undo** to revert an applied action by deleting comments/created tasks, removing labels, restoring previous descriptions, or closing/commenting on a created task if deletion is not permitted). The Rovo agent can only read stored context and submit a report. It cannot change Jira.

## Retention and deletion

The app keeps up to the 50 most recent analysis runs per Jira issue; older runs and their run lookup entries are automatically pruned. Cached document-frequency counts have a 6-hour TTL and are re-fetched when stale. Otherwise, stored data remains in the app's Forge storage while the app is installed. Atlassian's documentation on the Forge hosted storage data lifecycle describes what happens to this data when the app is uninstalled. To ask for stored data to be deleted, contact shail.pradhan@icloud.com

## Security

The app relies on Forge's platform security and on Atlassian's permission model. It requests only the scopes it needs to read Jira and Confluence content (`read:jira-work`, `search:confluence`, `read:confluence-content.summary`), to write approved changes to Jira (`write:jira-work`), to store its own data (`storage:app`), and to expose its read/report actions to Rovo (`read:chat:rovo`).

## Children

The app is a workplace tool and is not directed at children.

## Changes to this policy

If this policy changes, the "Last updated" date above will change.

## Contact

Questions or deletion requests: shail.pradhan@icloud.com