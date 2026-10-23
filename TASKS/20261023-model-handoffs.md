# Task: Shared progress reporting and model handoffs

- Status: completed
- Owner: Codex (current chat)
- Updated (UTC): 2026-10-23T14:42:30Z
- Branch: main
- Starting commit: cb333a7
- Last verified checkpoint: 0551941 (initial task record committed and pushed)
- Files in scope: AGENTS.md, README.md, CLAUDE.md, GEMINI.md, TASKS/

## Request and acceptance criteria

Add instructions for every model to record each task and enough progress for another model to continue after a crash, usage limit, or model switch. Keep the records in GitHub with the project.

## Progress and decisions

- Confirmed the repository is clean and synced with GitHub.
- Chosen approach: one tracked Markdown record per task, with shared handoff rules in AGENTS.md and discovery instructions for other model tools.
- Added mandatory task registration, meaningful-step updates, checkpoints at least every 10 minutes during extended work, and explicit recovery/ownership rules to AGENTS.md.
- Added TASKS/README.md and TASKS/TEMPLATE.md with status, owner, scope, checkpoints, validation, next steps, blockers, and completion fields.
- Added CLAUDE.md and GEMINI.md entry points and linked the shared workflow from README.md.
- Documented coordination for concurrent workers and the limits of recovering edits made after the latest checkpoint.

## Validation

- PowerShell local Markdown link check across all seven documentation files: passed; every relative link resolves.
- `git diff --check`: passed.
- Reviewed the template and instructions against the request: covers every task, model switches, interruptions, usage limits, concurrent ownership, and GitHub persistence.
- Initial task record push: succeeded at 0551941. Final remote synchronization is checked after the completion commit is pushed.

## Next steps

1. Future models: read AGENTS.md and TASKS/README.md, then create or resume the record for the next user task.

## Blockers and recovery notes

- None. Models/tools must load and follow AGENTS.md. Uncommitted or unpushed edits after a checkpoint cannot be recovered from GitHub.

## Completion summary

Delivered a repository-based task history and handoff workflow for every model, including a reusable template and entry points for Codex, Claude, and Gemini. No application code exists yet; validation was documentation and Git focused.
