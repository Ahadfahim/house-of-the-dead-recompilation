# Task: Extract personal orchestration system

- Status: in_progress
- Owner: Codex (current chat; coordinator)
- Updated (UTC): 2026-10-23T15:33:30Z
- Branch/worktree: main; game repository root
- Starting commit: 7fd55de
- Last verified checkpoint: 7fd55de (backup procedure pushed)
- Files in scope: ADMIN/, TASKS/, AGENTS.md, CLAUDE.md, GEMINI.md, README.md, .gitignore; new external personal orchestration folder

## Request and acceptance criteria

Move the orchestration pipeline outside the game GitHub repository as the user's personal reusable system. Suggest practical improvements before game development starts. Preserve existing records, retain a small model entry point in the game checkout, and distinguish installed documentation/recovery tooling from an unbuilt autonomous worker runner.

## Progress and decisions

- Confirmed the game checkout is clean and fetched origin.
- Destination selected: C:/#Generals/orchestration-system, outside the game repository. Do not create another GitHub repository without a request; keep personal orchestration versioned locally with an explicit local-only backup boundary.
- Plan: verify an exact archive copy before removing tracked pipeline files, generalize shared instructions, preserve game-specific state/reports under a project registry, and add a compact read-tasks command.
- Retain game change commit/push rules and a small pointer to the external system. Existing GitHub commit history is preserved.

## Validation

- Pending: archive hashes, external path checks, context loader checks, links, Git diff checks, and game remote synchronization.

## Next steps

1. Create and verify an external archive of the current orchestration files.
2. Build the reusable external desk, project registry, and read-tasks entry point; record recommended runner improvements.
3. Remove duplicated pipeline files from the game checkout, update model pointers, verify, commit, and push the game cleanup.
4. Complete the migrated task record and commit the external system locally.

## Blockers and recovery notes

- None. External orchestration will have no GitHub remote; game pushes do not back it up. A local recovery archive and local Git history preserve this migration on this computer.

## Admin report

- Status and owner: in_progress; Codex
- Delivered: migration plan.
- Checkpoint and sync: prior verified 7fd55de.
- Next action: archive with file hash verification before cleanup.
- User input needed: none for the authorized move.
- Coordinator update: migration will become the current task in the external project desk.
