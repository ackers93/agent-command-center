# Agent Village

Agent Village is a single-user macOS dashboard for Claude Code, Codex, and Gemini CLI. The Finder launcher is **Agent Dashboard.app**. See [README.md](README.md) for setup, provider sign-in, and smoke-test plan syntax.

## Work in the intended checkout

- Before editing, rebuilding, or landing changes, confirm the checkout and branch with `git status --short --branch` and `git worktree list`. A dashboard run may be on a detached worktree under `.local/runs/`.
- Use **New run → Run in → Local checkout** when work needs to land directly in the original checkout. Local runs use the selected checkout's current branch and existing edits. **Separate worktree** isolates changes at the selected repository's current commit. For Codex local runs, use **Allow Codex to write Git metadata** when the requested work includes commits or cherry-picks.
- When asked to bring work back from other heads, compare their commits and working diffs with the target branch. Carry over the useful changes and preserve behavior already on the target. Check for regressions before committing.

## Verify changes where they run

- Use Node.js 24 or newer. `npm run build` type-checks and writes the static app to `dist/`. `npm test` exercises the runner and provider adapters with fixtures.
- Finder starts the runner from the folder containing **Agent Dashboard.app**, or opens an existing runner on the configured port. If the browser shows an older UI, check the **Dashboard runner checkout** in **Smoke test** and the startup log in `.local/launcher.log`. Rebuild the served checkout. Restart the runner for server changes when active work allows it. Use `./macos/build-launcher.sh` when the launcher itself changes.
- For a UI change, load the running app through its normal entry point and exercise the changed control or workflow. Verify the resulting state as well as visibility. Use a smoke plan and screenshot when they help confirm the behavior. Report build, fixture, and live results accurately, including any sandbox blocker.
- Keep smoke testing reusable across local projects. Browser plans take a target URL and steps. For APIs, CLIs, and libraries, use `npm run smoke -- --command <checkout> <program> [args...]`. Dashboard examples should stay editable.

## Preserve established behavior

- Chat composers send on Enter, keep Shift+Enter for a newline, and respect IME composition. Keep Claude and Codex model selection and the provider default when changing run or chat controls. Verify model controls in the live app when changing their appearance.
- Native chat follow-ups should continue the original provider session. When Codex Desktop already owns a thread through the shared App Server, reuse that server. Keep the per-turn diff and native title sync working when editing session flows.
- Keep the runner on loopback. Use a disposable data directory with `VILLAGE_DATA_DIR` for isolated integration checks that would otherwise touch local runs or worktrees.

## Upgrade sequence

When continuing the agreed roadmap, follow the smoke-test work with GitHub review in runs, then Jira or Linear ticket intake, then side-by-side Claude and Codex run comparison. Revisit the earlier upgrade shortlist after those.
