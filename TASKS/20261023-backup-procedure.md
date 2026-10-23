# Task: Document backup procedure when the coordinator reaches a limit

- Status: completed
- Owner: Codex (current chat; coordinator)
- Updated (UTC): 2026-10-23T15:30:43Z
- Branch/worktree: main; repository root
- Starting commit: 912f04a
- Last verified checkpoint: ab36e93 (initial backup procedure record pushed)
- Files in scope: ADMIN/BACKUP.md, ADMIN/README.md, ADMIN/PROMPTS.md, ADMIN/STATE.md, this record

## Request and acceptance criteria

Explain a practical backup procedure if the current model's usage ends. Save actionable steps and an emergency takeover prompt at the project desk, covering both same-computer recovery and loss of the local checkout without assuming a final handoff or an active automatic orchestrator.

## Progress and decisions

- Reviewed the saved prompts, current project state, task recovery instructions, and official Codex model/usage documentation.
- Recommended fallback: open an independently available Claude/Gemini session in the same checkout, then restore from the desk and actual Git/file state.
- Distinguish planned handoff from abrupt interruption, preserve uncommitted work, and check for still-running workers before duplicating tasks.
- Added ADMIN/BACKUP.md with exact local terminal entry, alternative CLI choices, short/full takeover prompts, missing-checkout recovery, and original-model return steps.
- Linked the procedure from the desk and prompt catalog. Documented manual failover and recovery limits without claiming automatic quota or authentication availability.

## Validation

- Local Markdown link check passed across all 18 Markdown files.
- `git diff --check` passed; staged whitespace check required before final commit.
- Manual procedure review covers planned switch, abrupt stop with dirty files, concurrent workers, lost checkout, no pending tasks, and return to the original model. No live backup model calls were made.
- Task registration pushed at ab36e93. Completion commit and remote hash are verified after pushing.

## Next steps

1. User can use ADMIN/BACKUP.md immediately if the coordinator stops. On a future project task, verify a backup tool/account before relying on it.

## Blockers and recovery notes

- No documentation blockers. Backup CLI model access remains untested; automatic failover is not implemented.

## Admin report

- Status and owner: completed; Codex
- Delivered: discoverable backup runbook and emergency prompt.
- Checkpoint and sync: prior verified ab36e93; completion commit subject is `Document manual coordinator backup and emergency takeover`.
- Next action: idle; use the saved procedure when needed.
- User input needed: none.
- Coordinator update: STATE.md returned to idle with the completed procedure linked.

## Completion summary

The user has a manual recovery procedure independent of the stopped model: start an available alternative CLI in the checkout, restore shared context, preserve actual local work, and continue with recorded ownership. Pushed GitHub checkpoints support checkout recovery. Automatic failover remains unimplemented.
