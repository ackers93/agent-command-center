# Agent Village

A single-user dashboard for Claude Code, Codex, and Gemini CLI. The dashboard and
agent clients run on your Mac. The providers run the models.

## Open from Finder

Double-click **Agent Dashboard.app** in this project folder. It starts the local
runner in the background and opens the dashboard in your default browser. A
second launch opens the dashboard already running. You can drag the app into
the Dock for easy access.

Keep the app bundle in this project folder. If you need to recreate it on a
Mac, run `npm ci`, `npm run build`, and `./macos/build-launcher.sh`.
The launcher writes startup messages to `.local/launcher.log`.

## Run locally

Install Node.js 24 or newer and Git, then run:

```sh
npm ci
npm run build
npm start
```

Open http://127.0.0.1:4317. Keep the runner process open while agents work.
Closing the browser or switching views does not stop an active run.

The runner uses the native CLI accounts for model access. Install the three
CLIs on your PATH, then use their normal sign-in flow:

- Claude Code: `claude auth login`
- Codex: `codex login`
- Gemini CLI: `gemini`, then choose **Sign in with Google**

A project-local Gemini install is also supported with
`npm install --prefix .local/providers @google/gemini-cli`. For that install,
use `npm run gemini:login` to sign in. After signing in,
use **Refresh status**. Gemini’s card checks that Google sign-in was selected in the CLI. A run
confirms the credentials work.

## First run

1. Click **New run** and pick a Git repository from `~/Desktop/code/`. Use **Other folder…** for a repository somewhere else.
2. Select the agent and choose where to run. Describe the task and choose any MCP connections. The repository appears in **Projects** after starting its first run.
3. Open the run to follow activity, send a follow-up, or review the diff.

**Separate worktree** starts from the repository’s current commit with a detached HEAD.
**Local checkout** uses the selected repository’s current branch and its existing files, including uncommitted changes and ignored files. Agent edits apply directly to the shared checkout.
For Codex, select **Allow Codex to write Git metadata** when the task needs to commit or cherry-pick in the original checkout. This option uses a repository-scoped Codex permission profile.
**Queue follow-up** runs your instruction on the same provider session after the
active turn. **Interrupt and steer** interrupts the active turn and resumes that
session with your new prompt. **Mark reviewed** clears an inbox item. Apply any
changes you want to keep from a separate worktree.

The inbox includes completed runs, failures, stopped runs, and questions.
CLI turns run without an interactive approval dialog. Reported permission blocks
surface in the activity log, where you can ask for a different approach.

## Session history

Use **New chat** to start a Claude, Codex, or Gemini conversation without a
repository. Continue it from **Sessions → Standalone chats**. Each chat uses
its own local folder. You can select MCP connections when starting it.
When the chat is idle, choose **Attach repo** to continue that same conversation
with a repository. The chat moves under the project's history, and future
repository edits go into a separate Git worktree for diff review.

In a Codex chat, ask Codex to generate an image using its built-in tool, or
use **Attach reference images** to include local PNG, JPEG, or WebP files.
Generated images appear in the conversation. Choose **Use as reference** on a
result to ask for a specific edit in the same chat. This uses the installed
Codex agent and your existing sign-in, including in standalone chats.

Expand a repository or working folder under **Projects** to view its sessions.
Chats from scratch folders and old checkout paths are grouped under **Other
chat history**. Chats started directly in `~/Desktop/code` stay under **code**.
Search by project name, path, or chat title. Sort by name, recent activity,
or chat count and filter by folder type or agent.
Use the trash icon beside a project or chat to remove it from the dashboard.
Projects and chats can be restored from **Trash**. This keeps local files and
the agent's original conversation on your Mac.
Search by project name or chat title, then select a Claude Code or Codex chat
marked **Native** to read its saved prompts and replies. **Load older messages**
pages back through the conversation. **Session details** contains the working
folder and a command to resume the chat in its original agent.

Use **Send** to continue an open native chat in its original working folder.
The dashboard uses the installed agent and its existing sign-in, and the reply
streams into the chat while the agent works. The chat also shows tool activity
as it happens. The reply is saved in the same conversation. Wait for any turn already running in the
original app to finish before sending a follow-up here.

### Keep a Codex chat open in both apps

For native Codex chats already open on the local Codex App Server, the
dashboard sends follow-ups through that same server. It uses the chat's
existing settings and streams replies and generated images as before.

Double-click **Codex Shared.app** in Finder to start the local shared server
and open Codex Desktop. If Codex Desktop is already open from a normal
launch, finish any work and quit it before switching. Then open the same
chat in Codex and the dashboard. Use **Codex Shared.app** whenever you
want to launch Codex in shared mode. It can also be added to the Dock.
The shared launch uses Codex Desktop's experimental App Server override.

Open the change card beneath the conversation or select **Diff** on a native
chat. A follow-up with captured changes appears in **Inbox**. Select its item
to open that turn's patch and **Mark reviewed** to clear it from the inbox.
The dashboard keeps the latest 20 captures per chat and any older unreviewed
diffs. **Edits saved by the agent** shows available patches from earlier Codex
turns and text replacements recorded in Claude Code. The worktree capture
includes edits made by other apps during the same follow-up.

Use the pencil beside a session to rename it. For linked Claude Code and Codex sessions, the
dashboard also saves the name in the agent's native session. Renames made in
either agent appear in the dashboard while it is open. Gemini can send title
updates while its session is connected.

**Archive finished** clears completed, failed, and stopped sessions from that
project's open list. Individual sessions can also be archived from their
activity panel. Expand **Archived** to review or restore a session, including
its worktree and diff.

## Start a run from Jira

Use **Browse Jira tickets** in **New run** or in an existing session's
composer. Browse assigned or recently updated tickets, or paste a Jira Cloud
ticket URL. **Add** fills the editable draft with the ticket link, description,
and available acceptance criteria. Review the draft before starting the run or
sending the follow-up. New runs keep the ticket link and can be found under
**Projects** by ticket key.

Install the [Atlassian CLI](https://developer.atlassian.com/cloud/acli/guides/install-macos/)
and run `acli jira auth login --web` once to sign in through your browser.
The dashboard uses the CLI's active Jira account. If acceptance criteria live
in a custom field, specify its ID as `"acceptanceField": "customfield_12345"`
in `.local/jira.json`. Criteria in the ticket description are included with it.

To use an API token instead of CLI sign-in, create `.local/jira.json` in this checkout, or place
`jira.json` in the directory set by `VILLAGE_DATA_DIR`:

```json
{
  "site": "your-site.atlassian.net",
  "email": "you@example.com"
}
```

Store the API token in macOS Keychain. Run the following with your Jira
hostname and Atlassian email, then enter the token when prompted:

```sh
security add-generic-password -U -s 'Agent Village Jira your-site.atlassian.net' -a 'you@example.com' -w
```

For an API token with scopes, add `cloudId` to `jira.json` with your site's
Atlassian Cloud ID. The token and account must have Jira issue read access.
The importer includes acceptance criteria from the description and looks for a
custom field named **Acceptance Criteria**. If your site uses a different
name, add its ID as `"acceptanceField": "customfield_12345"` in `jira.json`.

If importing or browsing tickets gives **Not Found**, the browser may be
serving the new build through an older runner. Stop the existing
runner and reopen **Agent Dashboard.app**. Closing the browser leaves the runner
running. If the error says Jira could not find the ticket, check that the
configured Atlassian account can open that exact ticket.

For terminal launches, the runner also accepts `VILLAGE_JIRA_SITE`,
`VILLAGE_JIRA_EMAIL`, `VILLAGE_JIRA_TOKEN`, and optional
`VILLAGE_JIRA_CLOUD_ID` environment variables.

## Review a GitHub pull request

In a repository run, open **GitHub** beside **Activity** and **Diff** and link
the pull request URL. The link is saved with that run, including for runs in
detached worktrees. **Refresh** loads the PR state, check results, and
unresolved inline review threads using your local GitHub CLI sign-in.

Select **Draft follow-up** beside a failing check or a review comment to put
its details in the same run's composer. Edit the draft and select **Send** to
continue the session. An active run queues the follow-up.

Install a recent `gh` version and sign in with `gh auth login` if setup is
needed. The account needs access to the linked repository.

## MCP

Add a Streamable HTTP endpoint under **MCP connections** and select it when
starting a run. Public endpoints work directly. For a bearer-protected endpoint,
set the secret in the shell starting the runner and save only the environment
variable name in the dashboard. Local HTTP endpoints can use localhost. A server
that requires an interactive OAuth setup may need provider-specific authorization.

Connection selections are captured with each run for its follow-ups. Removing
a connection removes it from the list for new runs.

## Smoke-test local projects

Open **Smoke test**, enter the running project's local URL, and define the
browser steps. The dashboard and Background slider examples are editable.
The run reports each completed step and shows a screenshot of the final page.
The **Dashboard runner checkout** field identifies the checkout hosting the
panel. For other projects, use the URL and port of the intended checkout.

Browser plans work in the panel and from the command line. In the panel, paste
the steps array into **Test steps** and enter the URL separately. For the
command line, save the full plan as JSON and pass its path:

```json
{
  "url": "http://localhost:3000/",
  "steps": [
    { "action": "enabled", "selector": "#search" },
    { "action": "fill", "selector": "#search", "text": "example" },
    { "action": "press", "selector": "#search", "key": "Enter" },
    { "action": "text", "selector": "#results", "contains": "example" }
  ]
}
```

```sh
npm run smoke -- /path/to/project/smoke.json
npm run smoke -- --command /path/to/project npm test
npm run smoke -- --command /path/to/project curl --fail http://localhost:3000/health
```

Each browser step uses a CSS selector. Use `visible`, `hidden`, `enabled`,
and `click` with a selector alone. Use `fill` with `text`, `press` with
`key`, `text` with `contains`, `value` with `equals`, and `attribute`
with `name` and `equals`. The browser uses a temporary profile and starts
with fresh cookies and storage. Steps interact with the running app, so use
test data for workflows that write to it.

With no arguments, `npm run smoke` runs the dashboard example against the
runner on port 4317, or `VILLAGE_PORT` if set. Browser screenshots from the CLI
are saved under `.local/smoke/`. Browser checks use Google Chrome from
Applications by default. Set `VILLAGE_CHROME` to use another Chromium
executable. Command checks run the given program from the supplied checkout,
stream its output, and report its exit status. Both modes return a nonzero
exit code when a check fails.

## Data and development

By default, SQLite and run worktrees live under the ignored `.local/` directory.
Use `VILLAGE_DATA_DIR` and `VILLAGE_PORT` to change the storage path and port.
The server binds to loopback for local use.

Run `npm start` in one terminal and `npm run dev` in another for hot reload.
Run `npm test` to exercise the API, worktrees, and the three CLI adapters with
fixture agents.
