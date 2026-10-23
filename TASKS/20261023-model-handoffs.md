# Task: Shared progress reporting and model handoffs

- Status: in_progress
- Owner: Codex (current chat)
- Updated (UTC): 2026-10-23
- Branch: main
- Starting commit: cb333a7
- Last verified checkpoint: cb333a7 (initial repository setup)
- Files in scope: AGENTS.md, README.md, CLAUDE.md, GEMINI.md, TASKS/

## Request and acceptance criteria

Add instructions for every model to record each task and enough progress for another model to continue after a crash, usage limit, or model switch. Keep the records in GitHub with the project.

## Progress and decisions

- Confirmed the repository is clean and synced with GitHub.
- Chosen approach: one tracked Markdown record per task, with shared handoff rules in AGENTS.md and discovery instructions for other model tools.

## Validation

- Pending: review instructions, links, template fields, and Git synchronization.

## Next steps

1. Add task lifecycle, checkpoint, recovery, and concurrent work instructions.
2. Add the task template and entry points for other models.
3. Review, commit, push, and verify the remote commit.

## Blockers and recovery notes

- None. No implementation has started yet.
