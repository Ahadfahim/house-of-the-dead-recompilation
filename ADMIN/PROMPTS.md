# Ready-to-use master prompts

Use these in a model with access to this repository. For a tool that does not automatically load repository instructions, paste the full restore prompt once. After instructions are loaded, the short command is enough.

## Normal model switch

```text
Read tasks.
```

If the previous coordinator has already stopped, follow [BACKUP.md](BACKUP.md) for the emergency takeover prompt and local/GitHub recovery steps.

## Full restore prompt for a fresh tool or chat

```text
Read AGENTS.md and ADMIN/README.md, then follow ADMIN/MASTER_PROMPT.md.
Restore context from ADMIN/STATE.md and the referenced TASKS reports.
I am switching models: take over the designated current task, preserve other
workers' work, verify actual Git/file state, and continue the next unfinished
authorized step. Update the task report and project desk, validate changes,
commit, and push progress. Do not stop at a summary if actionable work remains.
If all tasks are complete, report that and the next input needed; do not invent work.
```

## Report progress to the desk

```text
Update your task record and its Admin report with progress, decisions, changed
files, checks and results, blockers, checkpoint, and exact next action. If you
are the coordinator, refresh ADMIN/STATE.md too. Review, commit, and push.
```

## Prepare for a switch or usage limit

```text
Prepare a handoff now. Save a safe checkpoint, update your task and Admin report
with exact next steps and any local-only work, set handoff status if unfinished,
and refresh ADMIN/STATE.md if you are the coordinator. Commit and push, verify
synchronization, and report anything the next model must know.
```

## Read-only admin status

```text
Read tasks, status only. Summarize current work, owners, latest verified
checkpoint, blockers, and next steps. Do not change files or continue execution.
```
