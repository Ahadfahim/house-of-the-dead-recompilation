# Repository instructions

## Start here: project desk and resume command

- Read [ADMIN/README.md](ADMIN/README.md), [ADMIN/MASTER_PROMPT.md](ADMIN/MASTER_PROMPT.md), and [ADMIN/STATE.md](ADMIN/STATE.md) at the start of every session. They hold the shared brief, current-task pointer, priorities, and restore procedure.
- Treat **"read tasks"**, **"resume"**, **"continue project"**, and **"take over"** as restore-and-continue commands under the master prompt. Resume the next unfinished authorized step after loading context and verifying repository state. Respect explicit read-only requests; if no work remains, report the idle state without inventing a task.
- Every model reports in its task file's `Admin report` section. The coordinator updates ADMIN/STATE.md on task selection, ownership/status changes, blockers, handoff, and completion. A lone model is coordinator by default; concurrent workers write their own reports and leave the shared desk to the designated coordinator.
- Preserve durable user requirements in ADMIN/MASTER_PROMPT.md and decisions/current priorities in ADMIN/STATE.md. Keep detailed evidence and exact next actions in task records. See [ready-to-use prompts](ADMIN/PROMPTS.md).

## Required task reporting for every model

These instructions apply to every AI model, assistant, coding agent, and delegated worker operating in this repository. The tracked records in TASKS/ are the shared source of project progress; chat history alone is not a handoff.

### Before starting any task

1. Read this file and [TASKS/README.md](TASKS/README.md), then review all non-completed task records and any completed records relevant to the request.
2. Inspect the current branch, working tree, recent commits, and remote state. Fetch when network access is available. Do not discard local changes or automatically pull into a dirty working tree.
3. Create a unique `TASKS/YYYYMMDD-short-description.md` record from [TASKS/TEMPLATE.md](TASKS/TEMPLATE.md), or explicitly take over an existing record. Include the request, acceptance criteria, owner/model and session identifier if available, UTC timestamp, branch, starting commit, files in scope, and concrete next steps.
4. Commit and push the initial record before implementation. Record substantive investigation tasks too; their findings belong in the task record. Explicit read-only status requests do not require file changes or reporting commits. If GitHub is unavailable, keep the local record current and document that it has not been pushed.

### During work

- Update the task record after each meaningful step, decision, test result, failure, or change in scope. During extended work, checkpoint at least every 10 minutes, breaking long operations into resumable steps when practical.
- Record what changed, affected paths, exact checks and results, unresolved problems, and the next executable step. Keep enough detail for a model without the current chat to continue.
- Commit and push each completed change together with its task update. For unfinished work, make clearly labeled checkpoint commits when safe, recording incomplete behavior and checks not yet run. Never describe a checkpoint as verified unless the recorded checks passed.
- Keep the last verified checkpoint commit in the record. Use the prior commit hash or a descriptive commit subject for the current checkpoint; do not try to embed a commit's own hash inside itself.
- Before a planned model switch, context reset, usage limit, or pause, update and push the record with status `handoff`, exact next steps, and any local-only work. A sudden crash may skip this step, so regular checkpoints are required.
- Do not record credentials, tokens, private chat transcripts, or sensitive data in task logs.

### Recovery and concurrent work

- On takeover, compare the task record with actual files, Git history, uncommitted changes, and the remote branch. Treat an `in_progress` record as potentially interrupted and verify its state before continuing; a timestamp alone does not prove the owner stopped.
- When continuing the same task, update its owner, timestamp, and takeover notes instead of creating duplicate work. Record the previous owner and the checkpoint being resumed.
- Every concurrently active task must have its own task record and clear ownership. Review the files claimed by other active records before editing. Coordinate overlapping changes and avoid overwriting another worker's progress.
- Use separate branches/worktrees when multiple workers need to modify overlapping files. Never switch branches in a shared working directory while another worker is using it.
- If a push is rejected, fetch and inspect the divergence, preserve all workers' changes, and integrate deliberately. Do not force-push or blindly reset, rebase, or overwrite shared work.
- Record blockers and what is needed to resolve them. Use `blocked` when progress requires missing input or an external dependency; use `handoff` when another worker can continue.

### Finishing a task

- Use statuses `planned`, `in_progress`, `blocked`, `handoff`, or `completed` consistently. Update the UTC timestamp whenever the record changes.
- Before marking `completed`, check the acceptance criteria, record the final changes and validation results, and identify any remaining limitations or follow-up work. Preserve the task record as project history.
- Commit and push the final task update with the finished work. Verify the remote branch matches the local commit before reporting synchronization successful. In the final response, link the task record and summarize the outcome and outstanding issues.

## GitHub synchronization

- After every completed action that changes project files, review the diff, run checks appropriate to the change, commit the changes with a descriptive message, and push the current branch to GitHub before reporting the action complete.
- Apply this workflow to code, documentation, configuration, and repository instruction changes. Read-only actions do not require an empty commit.
- Keep changes in focused commits. Include only files relevant to the completed action; preserve unrelated user work.
- Never commit credentials, secrets, local environment files, or generated build artifacts.
- Use normal pushes. Do not force-push, rewrite shared history, or overwrite remote changes without explicit user authorization.
- If a push fails, preserve local work and report the failure clearly. Do not claim the project is synced until the push succeeds.

## Project documentation

- Keep README.md current as source code, build steps, and project requirements are added.
