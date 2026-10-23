# Project instructions

## External personal orchestration

- Project ID: `house-of-the-dead-recompilation`.
- The user's orchestration system lives outside this source repository. Resolve its root from `ORCHESTRATION_HOME` if set; on this computer the fallback is `C:/#Generals/orchestration-system`.
- Read that root's `AGENTS.md` and `SYSTEM/MASTER_PROMPT.md`. Select this project in `projects.json`, then read its `PROJECTS/house-of-the-dead-recompilation/PROJECT.md`, `STATE.md`, and relevant active task reports.
- **Read tasks**, resume, and take over mean restore this external context, verify actual source/Git state, and continue the next unfinished authorized step. Explicit status-only requests remain read-only. If all work is complete, report idle.
- Keep prompts, model routing, coordination state, and task/admin reports in the external system. Do not recreate ADMIN/ or TASKS/ in this repository. Small model bootstrap files remain here for discovery.
- If the external system is unavailable, preserve source work and report the missing path. Recover it from its separate backup; cloning this source repository alone does not restore current orchestration data.

## Source workflow

- Review and commit every completed source/documentation/configuration change, run appropriate checks, and push the current source branch to its authorized GitHub remote before reporting it synced.
- Save task reports separately in the personal system's local Git repository. Its data is local-only unless the user configures another backup; do not push it to this source remote.
- Preserve unrelated work, protect credentials and generated artifacts, and use normal pushes. Do not force-push, blindly reset/clean, or switch a branch used by another worker.
- Keep README.md current as game inputs, build steps, and requirements are supplied. No game implementation requirements are established by the orchestration setup alone.
