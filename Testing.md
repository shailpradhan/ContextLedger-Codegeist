# Testing ContextLedger

This guide covers local checks and the Jira/Confluence judge walkthrough described in the [README](README.md).

## Judge walkthrough at a glance

Use your own Atlassian Cloud site with Jira, Confluence and Rovo enabled. No shared login, API key or external service is needed for the manual walkthrough. You must be a site or product admin to install. Use a test project because **Apply** writes to Jira. **Undo** attempts to reverse eligible actions after checking the current state.

## Prerequisites

- Node.js with support for `--env-file` and npm.
- The Forge CLI and access to an Atlassian Cloud test site with Jira and Confluence.
- Rovo Chat enabled for the Rovo walkthrough. The Basic report is available as a fallback.
- Permission to view test issues and pages, and to edit Jira issues when testing Apply and Undo.

## Local checks

Run these commands from the project root.

```powershell
pwd
npm install
npm test
npm run lint
forge lint
```

The tests use Node's test runner. Forge lint checks the manifest and module configuration.

## Install on a test site

Open the Forge installation link supplied with the submission and choose your site. Review and accept the requested permissions. Connect the app to both Jira and Confluence on the same site if prompted.

The permissions cover Jira issue reads and approved writes, Confluence search and page-summary reads, app storage for runs and undo, and Rovo chat read access for the bundled agent's actions.

For developers testing their own development deployment, use the commands below instead.

```powershell
forge deploy --non-interactive --e development
forge install --non-interactive --site <your-site-url> --product jira --environment development
```

Replace `<your-site-url>` with your test site URL. For Confluence retrieval, ensure the app is also installed or connected to Confluence on the same site. If an existing installation needs approval for changed scopes, use the README's upgrade command.

Open a Jira issue and expand the **ContextLedger** panel. Use a test project because Apply changes Jira data.

## Option A — Seed the full demo dataset

The [seed script](scripts/seed.js) creates a synthetic dataset of 15 Jira issues and 5 Confluence pages. Create an empty test Jira project and Confluence space first. This optional script requires your own API token.

1. Copy `.env.example` to `.env` if you do not already have a local `.env`.
2. Fill in the test site URL, Atlassian email, API token, Jira project key and Confluence space key. Create a token through [Atlassian account security](https://id.atlassian.com/manage-profile/security/api-tokens).
3. Keep `.env` private. It is ignored by Git. Never commit or share the token.

```powershell
Copy-Item .env.example .env  # Only if .env does not already exist
node --env-file=.env scripts/seed.js --check
```

`--check` is read-only. To create missing seeded items, run the command below, review the plan and enter `yes` when prompted.

```powershell
node --env-file=.env scripts/seed.js --apply
```

The script writes `scripts/seed-map.json` and `scripts/seed-expected.json` locally. Use the map to find the requirement issue and the expected file to compare results.

To remove the seeded items from the configured test project and space, use `--reset`. Review the deletion plan carefully before confirming.

```powershell
node --env-file=.env scripts/seed.js --reset
```

## Option B — Quick manual test data

Create four Jira issues in a test project.

1. **Authenticate with OAuth 2.0 (replacing JWT)** — add the `requirement` label and description `Replace JWT bearer-token authentication with OAuth 2.0 for all API requests`.
2. **Update JWT token verification middleware** — link to the requirement with `relates to`.
3. **Refresh JWT tokens every 15 minutes** — leave unlinked.
4. **Add CSV export for settlements** — leave unlinked as an unrelated example.

For the optional Confluence portion, create two pages in a space you can view.

1. **ADR-003: Use JWT** — add the `decision` label and describe the decision to use JWT, its context and owner.
2. **Security Guide** — describe login using a signed JWT.

## Run, review, apply and undo

1. Open the requirement issue and expand **ContextLedger**. Use **Add label** if the `requirement` label is missing.
2. Optionally select **Refresh results** to inspect ranked terms, related Jira issues and Confluence pages.
3. Select **Analyze with Rovo**. Send the prefilled prompt in Rovo Chat if needed. The panel shows the waiting state while the agent works.
4. In **Review and approve**, check the Rovo report and citation counts. Expand **View evidence** to inspect quoted sources. Jira should remain unchanged before approval.
5. Review the selected actions. Text-changing actions start unchecked. Select **Apply N actions** to execute the selected proposals, or **Reject all** to leave Jira unchanged.
6. Verify the changes in Jira. Test **Undo** or **Undo all applied** on the test data. Undo may be blocked if the current Jira state has changed.
7. Open **History** to inspect the run and copy its JSON trace.

## Expected results

For the manual example, look for the two JWT-related issues in the impact report and the unrelated CSV export issue among the unflagged candidates or excluded from the review. On the Rovo path, look for the JWT decision as a potential conflict and the Security Guide as potentially outdated. Retrieval and classification can vary with the available context and permissions.

Check the quoted evidence and citation counts before approving actions. After applying, inspect the relevant Jira issues for the selected changes and verify the outcome of Undo.

## Troubleshooting

- **Rovo unavailable or fails to open** — ContextLedger falls back to the Basic report. If the agent times out, select **Generate basic report**. Basic analysis classifies Jira issues and does not flag outdated documents or conflicting decisions.
- **Generic Rovo chat opens** — Browse agents, select **ContextLedger Impact Analyst**, and send the prompt containing the run ID.
- **Confluence results missing** — Check the app's Confluence installation or connection, the user's space permissions and whether pages match the search terms. A `confluence_unavailable` warning can appear while Jira results remain available.
- **Forge errors** — Check development logs with `forge logs -e development --since 15m`. For local debugging, use `forge tunnel` after deploying any required manifest changes.
- **Installation blocked** — Ask a site or product administrator to install the app.
- **Stop an in-progress run** — Select **Cancel run** to stop waiting and keep the retrieved results.

## Clean up

- For seeded Jira issues, search with `labels = ctx-seed`. The optional seed script's `--reset` also removes seeded Confluence pages and links in the configured test project and space after confirmation. Use the `.env` command shown in Option A and review the plan first.
- For manually created test data, remove the issues and pages you created when finished.
- To remove ContextLedger, go to **Apps → Manage apps** and uninstall it.
