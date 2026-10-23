# Task: Expand the model role roster

- Status: in_progress
- Owner: Codex (current chat; coordinator)
- Updated (UTC): 2026-10-23T15:23:39Z
- Branch/worktree: main; repository root
- Starting commit: 63b2493
- Last verified checkpoint: 63b2493 (subprocess feasibility report pushed)
- Files in scope: ADMIN/MODELS.md, ADMIN/README.md, ADMIN/MASTER_PROMPT.md, ADMIN/STATE.md, this record

## Request and acceptance criteria

Add other models that would suit specific roles to the proposed project model roster. Preserve Astra, Opus, Sonnet, and Argon, add a selective set of useful specialists, make the roster discoverable on restore, distinguish proposed roles from measured capability/account access, and push the result.

## Progress and decisions

- Read the project desk and repository instructions; fetched origin; confirmed a clean main branch.
- Consulted official model and CLI documentation. Plan to add GPT-6.1 Sol for integration, GPT-6 Luna for focused tasks, Claude Haiku for triage, and Gemini 3.8 Flash for evidence summaries.
- No worker launch, paid inference, new provider installation, or orchestration implementation is part of this task.

## Validation

- Pending: role/source review, relative Markdown links, whitespace, and remote synchronization.

## Next steps

1. Write ADMIN/MODELS.md and link it from the desk and restore context.
2. Review the roster and reporting rules; complete this record and the desk; commit and push.

## Blockers and recovery notes

- None for documentation. Account/model access remains unverified.

## Admin report

- Status and owner: in_progress; Codex
- Delivered: initial role selection research.
- Checkpoint and sync: prior verified 63b2493.
- Next action: publish the proposed roster in ADMIN/MODELS.md.
- User input needed: none.
- Coordinator update: STATE.md will reflect the active task with the initial registration commit.
