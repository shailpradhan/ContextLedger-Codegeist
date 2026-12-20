# Forge Hello World

This project contains a Forge app written in Javascript that displays `Hello World!` in a Jira issue panel. 

See [developer.atlassian.com/platform/forge/](https://developer.atlassian.com/platform/forge) for documentation and tutorials explaining Forge.

## Requirements

See [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/) for instructions to get set up.

## Quick start

- Modify your app frontend by editing the `src/frontend/index.jsx` file.

- Modify your app backend by editing the `src/resolvers/index.js` file to define resolver functions. See [Forge resolvers](https://developer.atlassian.com/platform/forge/runtime-reference/custom-ui-resolver/) for documentation on resolver functions.

- Build and deploy your app by running:
```
forge deploy
```

- Install your app in an Atlassian site by running:
```
forge install
```

- Develop your app by running `forge tunnel` to proxy invocations locally:
```
forge tunnel
```

### Notes
- Use the `forge deploy` command when you want to persist code changes.
- Use the `forge install` command when you want to install the app on a new site.
- Once the app is installed on a site, the site picks up the new app changes you deploy without needing to rerun the install command.

## Demo Data Seed & Reset Script

`scripts/seed.js` inspects, seeds, and resets synthetic demo data (15 Jira issues and 5 Confluence pages matching `document/DESIGN.md`) using Node.js built-ins only.

### Required Environment Variables

- `ATLASSIAN_SITE` (e.g. `https://one-atlas-opws.atlassian.net` or bare hostname)
- `ATLASSIAN_EMAIL`
- `ATLASSIAN_API_TOKEN` (never logged, saved, or committed)
- `JIRA_PROJECT_KEY` (must already exist before `--apply`)
- `CONFLUENCE_SPACE_KEY` (must already exist before `--apply`)

### Commands

PowerShell:
```powershell
$env:ATLASSIAN_SITE="https://one-atlas-opws.atlassian.net"
$env:ATLASSIAN_EMAIL="you@example.com"
$env:ATLASSIAN_API_TOKEN="<token>"
$env:JIRA_PROJECT_KEY="PAY"
$env:CONFLUENCE_SPACE_KEY="PAY"

node scripts/seed.js --check   # Read-only inspection (default)
node scripts/seed.js --apply   # Prints plan, prompts for "yes", creates missing ctx-seed items
node scripts/seed.js --reset   # Prints plan, prompts for "yes", deletes ONLY ctx-seed items
```

Bash:
```bash
export ATLASSIAN_SITE="https://one-atlas-opws.atlassian.net"
export ATLASSIAN_EMAIL="you@example.com"
export ATLASSIAN_API_TOKEN="<token>"
export JIRA_PROJECT_KEY="PAY"
export CONFLUENCE_SPACE_KEY="PAY"

node scripts/seed.js --check   # Read-only inspection (default)
node scripts/seed.js --apply   # Prints plan, prompts for "yes", creates missing ctx-seed items
node scripts/seed.js --reset   # Prints plan, prompts for "yes", deletes ONLY ctx-seed items
```

### Generated Files (Ignored by Git)

Running `--apply` writes:
- `scripts/seed-map.json` — maps fixture IDs (`req-1`, `aff-1`, `page-decision-1`, etc.) to real Jira issue keys and Confluence page IDs.
- `scripts/seed-expected.json` — ground-truth expected keys/IDs for evaluation runs.

## Support

See [Get help](https://developer.atlassian.com/platform/forge/get-help/) for how to get help and provide feedback.
