# Task: Explain Claude subprocess usage

- Status: completed
- Owner: Codex (current chat)
- Updated (UTC): 2026-10-23T15:27:27Z
- Branch/worktree: main; repository root
- Starting commit: 0cc512f
- Last verified checkpoint: 0cc512f (model roster pushed)
- Files in scope: this report, ADMIN/STATE.md

## Request and acceptance criteria

Explain whether using Claude Code through a subprocess gives the user less usage than opening Claude Code directly, using current official documentation.

## Progress and decisions

- Subscription-authenticated `claude -p` draws from the plan's usage limits. A subprocess does not create an additional allowance; the reviewed official documentation does not establish a special reduced allowance or an exact headless-to-interactive consumption multiplier.
- Actual consumption depends on the selected model, context, tool iterations, repeated setup, and concurrency. Identical total consumption is not guaranteed.
- API-key authentication uses API billing/credits instead of the subscription allowance. Eligible Max/Team users can claim separate monthly API credits; their account and eligibility have not been inspected.
- No workers were launched and no credentials, authentication settings, or billing settings were changed.

## Validation and sources

- [Agent SDK and Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan): plan-authenticated scripted usage remains supported.
- [Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans): explicitly distinguishes plan-authenticated `claude -p` from API-key runs.
- [Pro/Max plan use](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan): shared limits and API-key precedence.
- [Usage guide](https://support.claude.com/en/articles/14552983-models-usage-and-limits-in-claude-code): model and context affect consumption.

## Next steps and recovery notes

- None for this question. If orchestration is implemented, verify authentication route before launching, keep task context bounded, and observe actual usage rather than claiming a guaranteed saving.

## Completion summary and Admin report

- Delivered: current official-documentation answer; no automatic savings or exact parity promised.
- Status/checkpoint: completed; prior verified commit 0cc512f. Push this report and verify synchronization.
- Next action: idle; no user input needed for this answer.
- Coordinator update: linked this completed report in ADMIN/STATE.md.
