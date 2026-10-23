# Task: Central project desk and one-phrase model handoff

- Status: in_progress
- Owner: Codex (current chat; project coordinator)
- Updated (UTC): 2026-10-23T14:43:27Z
- Branch/worktree: main; repository root
- Starting commit: 743b5b1
- Last verified checkpoint: 743b5b1 (previous task workflow pushed and working tree clean)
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

## Validation

- Pending: documentation review, local Markdown links, whitespace, and GitHub synchronization.

## Next steps

1. Create the central desk, master prompt, current state, and copyable prompts.
2. Connect model entry files and task reporting to the restore protocol.
3. Check active-task and idle scenarios, complete the report, commit, push, and verify.

## Blockers and recovery notes

- None. No game implementation task has been requested or started.

## Admin report

- Outcome: preparing the central desk.
- Next action: create ADMIN/ and the restore instructions.
- User input needed: none for this task.
