# Shared task history and handoffs

Every model records its tasks here. Read [the repository instructions](../AGENTS.md) first. These files travel with the Git repository, so progress is available to models working in other sessions or checkouts after it is pushed.

**Saying "read tasks" means restore and continue**, following the [project desk](../ADMIN/README.md) and [master prompt](../ADMIN/MASTER_PROMPT.md). The coordinator records the selected task and priorities in [ADMIN/STATE.md](../ADMIN/STATE.md). Each model reports progress in its task file's `Admin report` section.

## Find or start work

1. Read records whose status is `planned`, `in_progress`, `blocked`, or `handoff`, plus completed records relevant to your task. Each record lists its owner and files in scope.
2. To resume a task, verify its actual Git/file state and update that record's owner and recovery notes. Avoid duplicating or taking over work that is still active.
3. For a new task, copy [TEMPLATE.md](TEMPLATE.md) to `YYYYMMDD-short-description.md`. Add a suffix if that filename already exists. Replace all placeholders and push the initial record before implementation.
4. Update and push progress following AGENTS.md. Keep completed records for future reference.

Each task has its own file to reduce conflicts between workers. This directory holds detailed reports; the coordinator's central overview in ADMIN/STATE.md links the current task and ready queue. Update both at lifecycle changes, without duplicating detailed progress in the overview. Exclude TEMPLATE.md and README.md when finding actual tasks.

## Recovery checklist

- Compare the recorded branch and checkpoint with the checkout, recent commits, remote branch, and uncommitted files.
- Read the latest progress, validation, next steps, and recovery notes. Record any difference between the log and actual state.
- Resume the first unfinished step, preserving other workers' changes. Update ownership and the UTC timestamp.

Only committed work survives loss of a working directory, and only successfully pushed work is available from GitHub. Checkpoints reduce lost progress; they cannot capture edits made after the most recent checkpoint. Repository instructions depend on each tool loading and following them; when using another model or tool, direct it to read AGENTS.md first.
