# Project desk

Start here after a model switch, crash, or context reset. This is the project's shared admin desk, stored alongside the code and synced to GitHub.

**User shortcut: `read tasks`**

That means: restore the context below, check actual repository state, and continue the next unfinished authorized step. Do not stop at summarizing the logs when actionable work remains.

| Resource | Purpose |
| --- | --- |
| [Master prompt](MASTER_PROMPT.md) | Standing project brief, user preferences, and restore procedure |
| [Current state](STATE.md) | Coordinator, current task, priorities, decisions, and next action |
| [Task reports](../TASKS/README.md) | Detailed progress, ownership, checks, and recovery notes |
| [Ready-to-use prompts](PROMPTS.md) | Copyable resume, report, handoff, and status prompts |
| [Model roster](MODELS.md) | Suggested worker roles, selectors, access checks, and routing rules |
| [Backup procedure](BACKUP.md) | Exact recovery steps and emergency prompt if the coordinator stops |
| [Repository rules](../AGENTS.md) | Required reporting, checkpoints, and GitHub synchronization |

## Reporting to the desk

Each model writes to its own task record and maintains its `Admin report` section. The report says what was delivered, current status/checkpoint, the next executable step, and any user input needed. Update it at task start, meaningful checkpoints, blockers, handoff, and completion.

The current coordinator updates STATE.md when the active task, priority, ownership, blocker, or next action changes. A lone model is the coordinator by default. With concurrent models, only the designated coordinator edits STATE.md and the standing master prompt; workers report in their task files. A reporting requirement does not authorize spawning workers or sending messages to other chats.

Keep shared state concise and link to detailed reports. Reconcile it with task records and actual files during recovery. Do not delete history or start a duplicate task merely because the model changed.
