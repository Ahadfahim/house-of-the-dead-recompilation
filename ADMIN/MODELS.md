# Model roster and suggested roles

Reviewed: 2026-10-23. This is a proposed routing roster, not an active orchestrator. Roles below are project-specific starting recommendations, not measured rankings. Use checks and observed task results to adjust assignments.

## Core team

| Model | Suggested role | Example assignment | Route / selector |
| --- | --- | --- | --- |
| GPT-6.1 Sol | Coordinator, implementation, and integration | Split a requirement into tasks, implement a coherent change, review worker diffs, run checks, integrate and maintain the desk | Codex; `gpt-6.1-sol` |
| GPT-6 Astra | Architecture and difficult analysis | Investigate conflicting behavior, reason about a supplied decompiled function, propose a subsystem design with evidence and uncertainties | Native Codex worker or Codex CLI where available; `gpt-6-astra` |
| Claude Opus | Independent correctness review | Review a C/C++ diff for memory ownership, undefined behavior, state transitions, and differences from supplied reference traces | Claude CLI; `opus` |
| Claude Sonnet | Bounded implementation and test work | Implement a well-specified parser, build change, or regression test with explicit file ownership and acceptance criteria | Claude CLI; `sonnet` |
| Gemini 4 Argon | Alternative analysis and behavior comparison | Compare supplied decompiled code, traces, and reference descriptions; identify unsupported assumptions and propose checks | Gemini CLI if supported by account/provider; `gemini-4-argon` |

## Additional specialists

| Model | Suggested role | Example assignment | Route / selector |
| --- | --- | --- | --- |
| GPT-6 Luna | Focused utility changes and test cases | Make a small mechanical change, draft fixtures for a documented format, or propose edge cases for a defined function | Codex; `gpt-6-luna` |
| Claude Haiku | Initial triage and report preparation | Group compiler errors, locate likely relevant files, extract TODOs, or draft a concise task handoff from recorded evidence | Claude CLI; `haiku` |
| Gemini 3.8 Flash | Evidence indexing and summaries | Index supplied logs/documentation; summarize supplied screenshots or recordings when the execution route supports those inputs | Gemini CLI if supported by account/provider; `gemini-3.8-flash` |

Luna and Haiku overlap deliberately: select one for a small task based on verified access and observed results. Flash is an option for evidence preparation; use Argon or another core worker when analysis remains difficult. Avoid sending every task to every model.

## Availability and selection

- Local inspection found Codex, Claude, and Gemini CLIs installed. Native agent tooling lists GPT-6.1 Sol, Astra, and Luna as selectable models. No live worker call or provider entitlement check has been performed for this roster.
- An API model existing does not establish its availability through a subscription-backed CLI. Verify the exact route and account before dispatch; especially verify Argon and Flash through Gemini CLI.
- Claude aliases can resolve to different versions by provider or over time. Record the resolved model/version from runtime metadata, not just the requested alias. Pin a verified version when reproduction requires it.
- No new service, model installation, paid plan, or worker process is activated by this document. The current task authorizes adding the roster; it does not activate the previously proposed orchestration system.
- Recheck official documentation and route availability when these choices become stale. Add another provider only for a demonstrated need and an authorized access path.

## Routing and integration rules

1. Use the current model directly for simple work when delegation would add overhead. If delegation is authorized, choose one primary worker and give it a bounded task, input evidence, owned paths, acceptance criteria, and relevant repository instructions.
2. Use independent review for changes where it adds value, especially memory handling, binary formats, or behavior matching. Ask the reviewer for concrete defects and evidence; model agreement alone does not establish correctness.
3. For concurrent edits, use isolated branches/worktrees and separate task records. Only the coordinator maintains central state and integrates into the shared branch. Workers push their own branch checkpoints when available, following AGENTS.md.
4. Use compiler output, appropriate tests, and reference comparisons as acceptance evidence. Record uncertain behavior explicitly. No model is designated a final authority on game behavior.
5. For an unavailable model, failed process, or usage limit, save the task/checkpoint and failure details before any reroute. Choose a verified capable replacement under the user's current scope and configured limits. Record substitutions; do not silently change the requested model or retry indefinitely.
6. Keep the current task, next step, and outcomes in the project desk. A new coordinator reading tasks must see which worker produced each result and what still needs verification.

## Required worker report fields

Use the task template and its `Admin report`, plus:

- Requested model, actual resolved model/version if exposed, provider/CLI route, and worker/session ID if available. Mark unavailable metadata as unknown.
- Assigned role, input evidence, owned paths, branch/worktree, and starting commit.
- Delivered changes/findings, commands and validation results, unsupported assumptions, and unresolved questions.
- Exit/failure status, last saved checkpoint, push status, exact next step, and any replacement model used.

## Official references and basis

- [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) and [GPT-6 family guidance](https://developers.openai.com/api/docs/guides/latest-model): model and workload guidance; the coordinator/integration assignment is our project routing choice.
- [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna): documented for focused, high-volume tasks; proposed here for small utilities and fixtures.
- [Claude model configuration](https://code.claude.com/docs/en/model-config): selectors, provider-dependent alias resolution, and model settings. The review, implementation, and triage split is our starting choice.
- [Gemini 4 Argon](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon): documented for complex reasoning and software engineering; proposed for alternative behavioral analysis.
- [Gemini 3.8 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash): documented software/agent workflows and multimodal input support. Actual CLI input handling must be verified before assigning media work.
