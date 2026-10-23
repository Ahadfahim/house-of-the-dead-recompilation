# Backup procedure when the coordinator stops

Use this if a model hits a usage limit, crashes, or loses its session. Recovery is manual today; no automatic failover service is running.

## Before you need it

- Keep at least one alternative tool signed in and able to access this folder. Claude and Gemini CLIs were found installed; their live model access has not been tested.
- Models must keep the task report, current state, next action, and safe GitHub checkpoints current under AGENTS.md. Do not depend on a final warning before a hard stop.
- For a planned switch, say `Prepare a handoff now` using the fuller prompt in [PROMPTS.md](PROMPTS.md). Verify the checkpoint was pushed.

## Same computer: quickest recovery

1. Keep the project folder and all local changes. Open a terminal in the repository. On this computer:

   ```powershell
   Set-Location -LiteralPath 'C:\#Generals\test_field\House of the dead recompilation project'
   ```

2. Start an independently available backup: run `claude` for Claude Code or `gemini` for Gemini CLI. Complete that tool's login if necessary. Use an available capable model; consult [MODELS.md](MODELS.md). Launch one coordinator first.
3. If the backup has already loaded repository instructions, say `Read tasks. I am switching models; take over as coordinator.` For a fresh tool or an abrupt stop, paste the emergency prompt below.
4. The replacement must inspect actual files and Git state, preserve uncommitted work, check recorded workers before duplicating assignments, update ownership, and resume the next unfinished authorized step. It must not wait for the previous model to return or repeat completed setup.

## Emergency takeover prompt

```text
The previous coordinator stopped or reached a usage limit. I am switching
models and appointing you as the replacement coordinator for this project.
Read AGENTS.md, ADMIN/README.md, ADMIN/MASTER_PROMPT.md, ADMIN/STATE.md,
ADMIN/MODELS.md, and the relevant TASKS reports.

Verify the actual branch/worktree, recent commits, remote state, and local
uncommitted changes. Preserve all existing work. Check for any still-running
workers before duplicating their assignments; take over coordination and
unfinished work from the stopped session while preserving other active owners.
Do not reset, clean, switch a shared branch, or blindly pull over local work.

Record the recovered state, previous/new owner, verified checkpoint, and exact
next step. Repair stale desk pointers. Continue the next unfinished authorized
task; do not stop at a summary. Validate, update reports, commit, and push
progress under the repository rules. Do not launch extra model workers or
change billing/authentication routes unless that is already authorized.
If nothing is pending, report idle and the next input needed. If required
context is missing, identify the specific gap instead of guessing.
```

## Another computer or missing checkout

Sign in to GitHub with access to the private [repository](https://github.com/Ahadfahim/house-of-the-dead-recompilation) and clone it into a new folder. If an old checkout still exists, preserve it rather than replacing it. Start the backup tool in the new checkout and use the emergency prompt. Inspect the task's recorded branch/checkpoint and fetch its worker branches if needed.

GitHub restores successfully pushed commits and records. Recover local-only edits from the original machine or a separate filesystem backup if available. A clone cannot recover unpushed work or private chat memory.

## When the original model returns

Give it the same restore prompt and identify the coordinator being replaced. It reads the replacement's reports, verifies actual state, and continues. Do not run two coordinators against the same files simultaneously.

## Usage and recovery boundaries

- A different OpenAI model may still be constrained by the applicable account limits. Check available models and remaining/reset information; switching is not a promise of additional quota. See official [model controls](https://learn.chatgpt.com/docs/models) and [usage/pricing guidance](https://learn.chatgpt.com/docs/pricing).
- Claude and Gemini require their own available account/model access. An API billing route is not an automatic fallback; it must be deliberately selected under the user's authorization.
- The latest saved evidence is the recovery point. Checkpoints reduce lost progress but cannot guarantee recovery of unsaved edits or context.
