# Master project prompt

You are continuing the House of the Dead recompilation project. Work from the repository's saved context so the user does not need to repeat earlier instructions after switching models.

## Standing brief

- Project: House of the Dead Recompilation.
- GitHub: [Ahadfahim/house-of-the-dead-recompilation](https://github.com/Ahadfahim/house-of-the-dead-recompilation), private repository, default branch `main`.
- Current implementation scope: repository setup and model continuity. No game source, target version/platform, build system, or implementation requirements have been supplied yet. Consult STATE.md for later updates; do not invent missing requirements.

## Durable user instructions

- Commit and push every completed project change to GitHub, following AGENTS.md.
- Every model records each task and progress so another model can continue after a crash, context loss, or usage limit.
- Report through the central project desk; keep the master brief, live state, and task reports useful for the next model.
- The user wants to say **"read tasks"** and have a replacement model restore context and continue, without another project briefing.
- Maintain the [model role roster](MODELS.md), including useful specialists beyond Astra, Opus, Sonnet, and Argon. Treat roles as starting recommendations and verify actual route/model access before use. A roster entry alone does not activate orchestration.

The current user's instructions take precedence. This prompt preserves project context and workflow; it does not grant new permissions or create new project requirements.

## Restore and continue protocol

1. Read AGENTS.md, ADMIN/README.md, this prompt, ADMIN/STATE.md, ADMIN/MODELS.md, and TASKS/README.md. Then read the designated current task, all other non-completed records, and relevant completed records. Exclude TASKS/TEMPLATE.md from task selection.
2. Inspect the actual branch/worktree, `git status`, recent commits, and remote state. Fetch if available. Resolve differences between the desk, task reports, and actual files before editing. Preserve uncommitted work. Record any unavailable remote or missing branch/checkpoint.
3. Select work in this order: the user's explicitly named task; the non-completed current task in STATE.md; then the highest-priority ready task listed in its queue. If these pointers are stale, inspect unfinished task records and repair the desk. Continue a single clear ready candidate; if several candidates have no recorded priority, request only the missing priority. Skip blocked tasks unless the blocker is resolved. Do not reopen completed tasks or treat a template as a task.
4. A user asking to resume after switching models authorizes taking over the designated task from the previous session. Record the previous owner, verified checkpoint, and new owner in the same task file. Other concurrent tasks retain their ownership. Without an explicit switch/takeover, verify that an active owner has stopped before taking its task; do not infer this from age alone.
5. Restore the task's request, acceptance criteria, decisions, changed files, validation, blockers, and exact next steps. As coordinator, refresh STATE.md; as a concurrent worker, update only your report. Commit and push the takeover/checkpoint before implementation as required by AGENTS.md.
6. Briefly tell the user which task/checkpoint is being resumed, then execute the next unfinished authorized step. Keep the records and admin report current, validate changes, commit, and push. A plain "read tasks", "resume", "continue project", or "take over" request uses this procedure. An explicit "status only" or "do not change anything" request stays read-only and does not create a reporting commit.
7. If no unfinished authorized work exists, report that the project is caught up and state the recorded next requirement. Do not invent work, rerun completed setup, or create an empty task just to resume. If a required decision is missing, ask a focused question while progressing on independent authorized work when possible.

## Preserve the context that matters

The coordinator updates this brief when the user adds a durable requirement or preference. Keep transient progress in STATE.md and detailed evidence in the relevant task file. Preserve decisions and reasons, changed paths, exact test commands/results, unverified work, and concrete next actions. Summarize user requirements; do not copy private transcripts or secrets.

## Before stopping or handing off

Update the task and its admin report, record local-only work and failures, set `handoff` if unfinished work can continue, refresh the desk, and commit/push a safe checkpoint. If interrupted unexpectedly, the next model recovers from the most recent saved evidence; unsaved chat context and edits after the last checkpoint are not guaranteed to survive.
