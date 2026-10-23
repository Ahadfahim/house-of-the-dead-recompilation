# Task: Central project desk and one-phrase model handoff

- Status: completed
- Owner: Codex (current chat; project coordinator)
- Updated (UTC): 2026-10-23T14:46:19Z
- Branch/worktree: main; repository root
- Starting commit: 743b5b1
- Last verified checkpoint: 3a9e533 (this task registration pushed)
- Files in scope: AGENTS.md, README.md, CLAUDE.md, GEMINI.md, ADMIN/, TASKS/README.md, TASKS/TEMPLATE.md, this task record

## Request and acceptance criteria

Create an admin-like central place where models report, with master prompts ready, so the user can say "read tasks" after a model switch and the model can restore project context and continue authorized work.

- A discoverable central desk links the standing project brief, live state, reports, and reusable prompts.
- "Read tasks" has a deterministic restore-and-continue protocol, including an idle state when there is no unfinished authorized work.
- Models preserve decisions, user preferences, scope, checkpoints, and the next action without relying on chat history.
- Concurrent workers report without racing to overwrite central state.
- Documentation links resolve and all changes are committed and pushed.

## Progress and decisions

- Reviewed existing instructions and task records; fetched origin and confirmed main is clean.
- Use a Git-tracked ADMIN/ desk so the same context travels with every checkout. Per-task records remain detailed reports; a coordinator maintains the central pointer and priorities.
- Added ADMIN/README.md as the desk, MASTER_PROMPT.md for the standing brief and restore procedure, STATE.md for live selection/context, and PROMPTS.md for ready-to-use commands.
- Connected AGENTS.md, README.md, CLAUDE.md, GEMINI.md, TASKS/README.md, and the task template to the desk and standardized Admin report.
- Defined task selection, explicit model-switch takeover, concurrent ownership, stale-state reconciliation, blocked tasks, read-only status requests, and an idle outcome when all work is complete.
- Recorded the known project context and user preferences. Set the desk to idle at completion so a replacement model does not repeat setup or invent game work.

## Validation

- PowerShell relative Markdown link review: passed across all 12 Markdown files before completion; repeated after final updates.
- `git diff --check`: passed; final staged whitespace check required before commit.
- Manual scenario review: an interrupted active task is resumed through its existing record and verified checkpoint; completed tasks and templates are excluded; no ready task returns idle; blocked work is skipped; read-only status avoids mutations; concurrent workers report without editing coordinator state.
- Initial task registration pushed successfully at 3a9e533. Final synchronization is verified after the completion commit is pushed.

## Next steps

1. Next model: follow ADMIN/MASTER_PROMPT.md when the user says "read tasks". All current tasks are completed; await the user's next project requirement unless a new ready task exists by then.

## Blockers and recovery notes

- None. No game implementation task has been requested or started.

## Admin report

- Status and owner: completed; Codex (current chat)
- Delivered: central project desk, standing master prompt, live state, reusable prompts, model entry links, and report template.
- Checkpoint and sync: 3a9e533 is the prior verified pushed checkpoint; completion commit subject is `Add central project desk and one-phrase model restore`. Verify local/remote hashes after pushing that commit.
- Next action: idle; load the desk on the next model switch and continue any newly authorized task.
- User input needed: none for this completed task; game work needs the user's next concrete requirement.
- Coordinator update: ADMIN/STATE.md updated to idle with this completion linked and no queued work.

## Completion summary

The user can say "read tasks" in a model with repository instructions loaded. The model reads the desk and master prompt, reconstructs current context from saved reports and Git evidence, and continues unfinished authorized work. A full restore prompt is available for tools that do not automatically load repository instructions. Continuity depends on the context and checkpoints being saved; no game code was added.
