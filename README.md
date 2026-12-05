# Loop Engineering

[English](README.md) | [简体中文](README.zh-CN.md)

**Version: 0.8.1 · November 4, 2026.** See [CHANGELOG](CHANGELOG.md). Validation for this revision must be reported from its actual runs; historical acceptance results do not validate 0.8.1.

**From Prompt Engineering to Loop Engineering.**

A Codex plugin for general software engineering, with optional Physical AI roles: discover facts, agree a plan, obtain independent reviews, seal an execution harness, implement bounded batches, verify real outputs, review the integrated result, and leave an immutable Handoff. Reviewed project knowledge feeds later planning without granting execution authority.

## One public entry

```text
$loop-engineering Implement controller diagnostics with acceptance checks and rollback notes
$loop-engineering plan a runtime refactor without implementing it
$loop-engineering review this plan independently
$loop-engineering status
$loop-engineering watch
$loop-engineering knowledge find applicable recorder lessons
$loop-engineering resume loop-example
```

`$loop-engineering` is the single public Skill entry. `plan`, `review`, `status`, `watch`, `knowledge`, and `resume` are request modes. No task means help or clarification, not an empty Loop. Version 0.8.1 has no TUI, terminal client or host slash-command adapter.

| Request | Authority and persistence |
|---|---|
| Explicit implementation with the public entry, or an unambiguous authorized persistent implementation request | Creates a scoped persistent Loop. Proposals, independently reviewed project-memory adoption, and bounded plan revision are authorized by default unless the user limits them. |
| Ordinary semantic discovery | Session-only by default. Skill discovery alone cannot authorize `.ai-loop/` writes. |
| Explicit plan or review with the public entry | Creates persistent PLAN/REVIEW control state, snapshots, reports and scoped knowledge proposals. No source writes, source Diff, implementation WaveInput or H1. A plan is not automatically implemented. |
| No source changes / no filesystem changes | Source-only denial still permits analysis records. Denial of all disk/filesystem writes forbids all state, locks, temporary files and receipts. |
| Status or watch | Read-only. No start, resume, recovery, repair, or directory creation. |
| Knowledge query | Retrieval only. No proposal or adoption merely because a query matched. |
| Continue / 继续 / resume | Reuses a verified current-version grant for the same task. Multiple candidates or scope changes require resolution. |

Explicit restrictions are parsed by their action and target; session-only and persistence denial take precedence. Quoted commands do not grant permission. Schema-v2 policies may opt into scoped persistence and proposals; the workflow cannot enable its own authorization. See [workflow](assets/loop-engineering/workflow.md) and [runtime commands](assets/loop-engineering/runtime.md).

An explicit prohibition on changing plugins, global configuration or other projects is conservatively treated as a source-write denial, so a read-only REVIEW can still save its authorized control records. This does not create path-specific write exceptions for IMPLEMENT; unknown mixed targets and prohibitions on disk or control-state writes remain blocking.

## Review before implementation, after each batch, and before Handoff

Implementation PLAN, BATCH, FINAL_INTEGRATED and FULL analysis FINAL_DELIVERABLE gates require two independent review roles: correctness/feasibility and constraints/evidence. HIGH-risk work adds safety/environment. Reviewers and their sessions must be distinct and independent of the authors. Review the same exact subject and acceptance criteria, with raw responses copied into controlled storage and checked against their digests.

A missing, timed-out, conflicting, REVISE, or rejected response blocks the gate. At most two rounds are allowed per gate. The controller derives approval from persisted receipts; a caller's `PASSED` string or successful process exit cannot replace them. Final verdicts bind the required `review_gate_id` to the current integrated subject.

H0 supports discovery. H1 is sealed only after plan review and binds paths, capabilities, budgets, actors, verification gates, and a captured WaveInput. Dispatch uses work items, worktrees, leases, attempts, and fencing tokens. Plan revision stops new dispatch and requires all OPEN/ABANDONED reservations to be genuinely settled before publishing or promoting a locked immutable candidate. Confirm that live workers have actually completed or been explicitly stopped; reconciliation or lease expiry alone is not proof that a worker stopped. A pending bundle may remain, but old-H1 results stay fenced. After fresh joint review and promotion, a new WaveInput/H1 is required; old results cannot become current by relabeling them. Scope cannot expand through revision. See [review details](assets/loop-engineering/review.md).

## Analysis reports and bounded workflows

Explicit PLAN/REVIEW follows NEW → ORIENTING → CONTRACTED → ANALYZING → REVIEWING → FINALIZING → HANDOFF_READY. Capture explicitly scoped Git, filesystem or pure-text inputs, then select AUTO depth; FULL runs fixed FIND → VERIFY items and aggregates independently admitted structured outputs. Review the exact report with snapshot, authority, task-scope and deliverable digests. Source drift invalidates the current report. Rework stays within the same two-round gate budget. An accurate report may contain OPEN HIGH project defects: completing the review never claims the defects are fixed.

COMMAND evidence records real execution. OBSERVATION records are labelled OBSERVED and have no command, exit code or PASS. Analysis commands and version probes run with a private read-only source copy, private scratch, isolated network/PID namespaces and no host home/runtime sockets. Missing isolation blocks command execution. Output import rejects links, special files and path escapes, then hashes the copied bytes.

Implementation, analysis, formal review and knowledge review share four child slots plus main. Managed sessions use Linux bubblewrap PID namespaces and a private `/dev`/devpts mount so Codex can create terminals; the namespace init process is verified before dispatch. Namespace termination and process-group termination are both required before release, including detached descendants. Unknown spawn windows or unverified native sessions retain reservations; heartbeat expiry cannot release them. Progress snapshots separate committed state, attempts and observational activity; requested models do not attest the backend.

The workflow design uses bounded pipeline/progress/recovery ideas from TokenRollAI/claude-code-workflow-research at commit `711518bb6922e7085fa2c460b5eb0fdd213ad6ac`. That repository records observed workflow contracts/output; it is not official Claude scheduler source. This plugin neither runs arbitrary workflow JavaScript nor replicates a host `/workflows` UI.

Version 0.8.1 uses AUTO review depth. Explicit LOW risk, ordinary difficulty, single-module scope, no evidence conflicts and no HIGH/CRITICAL findings permit a frozen coordinator report plus one independent combined reviewer (COMPACT). Missing or higher-risk facts and registered FIND/VERIFY work require FULL. Explicit invocation still persists `.ai-loop/`. Escalation is one-way COMPACT → FULL and preserves the same two-round review budget.

Protocol v2 FIND returns `FINDINGS|UNVERIFIED`; VERIFY returns `ADJUDICATED|UNVERIFIED`. SUPPORTED and REFUTED both complete candidate adjudication; required INSUFFICIENT blocks. Original candidates and counterevidence stay immutable, while only supported candidates map to effective findings. Actual source packets bind file/slice hashes, inspected refs, coverage and counterexample search, including zero-finding results. Separate reviewers see the candidates, so this is not a claim of blind discovery.

`analysis-context` provides the next admissible action, remaining budgets and actual process metrics. It diagnoses a bounded format/coverage repair or proven-ended process retry; evidence insufficiency does not cause blind repeat calls. `analysis-preflight` checks the sealed `ros2-native` Humble dependency closure before spending attempts. Missing compiler headers/packages block early. Generated smoke validates dependencies separately from actual project commands: environment failure is NOT_RUN with null project exit, while an executed project failure is FAIL. Required dynamic evidence cannot be replaced by static success. No packages are installed and no arbitrary mount, custom SDK or network fallback is added.

The adapter sends a deterministic structural projection of the bound stage schema to the provider; local validation still enforces the complete contract, including uniqueness, bounds and source coverage. Both schema digests are retained. A failed call without a result file records a failed receipt and preserves the missing output.

`analysis-finish` combines exact reviewed finalization or BLOCKED/PAUSED checkpoint with recap. It reuses committed results on retry, recovers a committed Handoff before COMPLETE and repairs missing recap Markdown. `final_reply_ready:true` requires a persisted recap for the current terminal boundary and no live or unknown children. Resuming work makes the old recap historical; stopping again requires a current checkpoint. A stale ledger projection still requires the explicit reconcile operation. When ready, the coordinator sends its final reply instead of continuing controller inspection. See [runtime request examples](assets/loop-engineering/runtime.md).

Measured token usage is null when unavailable; summed session durations are not wall time or model-only latency. The MDAS feedback demonstrates governance value, not a controlled efficiency comparison. This revision claims no increase in defect-discovery rate or delivery speed. Protocol v1 is historical/read-only; no automatic candidate rewriting or general workflow engine is introduced.

## Read-only progress snapshots

Resolve `PLUGIN` to the loaded plugin directory, then run:

```text
node PLUGIN/dist/cli/loopctl.js status --workspace REPO --loop-id loop-example
node PLUGIN/dist/cli/loopctl.js watch --workspace REPO --loop-id loop-example
```

`watch` prints one JSON snapshot and exits on both terminal and redirected streams. Omit `--loop-id` to list candidates when several Loops exist. It reports committed Main state, agent tasks, requested models, activity and work counts. Missing or old facts remain UNKNOWN/STALE. Queries never create state, resume work or change tasks. There is no keyboard navigation, alternate screen, continuous refresh, or TUI control layer.

## Reviewed project knowledge

Completed authorized work produces proposals from real lessons and verified Handoff/evidence sources; no useful lesson means no fabricated proposal. Knowledge follows candidate → independent review receipts → adoption into the local project manifest. Evidence/domain and conflict/counterexample reviewers are required; HIGH risk adds safety/environment. Privacy, risk, applicability, counterexamples, dependencies, and advisory-only authority are checked. Candidate and knowledge-version digests must still match at adoption. Knowledge review has at most two rounds per stable lineage; changing reviewer sessions or candidate digests cannot reset the budget. Unresolved second-round review blocks adoption.

APPROVED proposal, accepted project memory, and APPLIED engineering change are distinct. Adoption never edits source, AGENTS, Skills, policy, or global Codex memories. APPLIED requires a separate completed IMPLEMENT Loop, its committed H1 and passed final integrated review. PLAN/REVIEW completion and project-memory adoption cannot mark an engineering change APPLIED. Retrieval filters scope/dependencies and reports provenance or staleness. Correction, merge, and revocation name explicit targets and require fresh review. There is no global or external knowledge-base synchronization. See [knowledge protocol and CLI](assets/loop-engineering/knowledge.md).

## Closeout and evidence boundaries

Before the final reply, the coordinator records recap after verified Handoff or a committed PAUSED/BLOCKED checkpoint. It reports work, actual validation, remaining gates, resume entry, and proposal/adoption outcomes. An interrupted closeout or adoption can remain pending without reopening or invalidating the immutable Handoff. There is no host SessionEnd hook; sudden termination may require an authorized retry and lease/reconciliation checks.

Local tests prove only their stated software scope. Replay, simulation, HIL, and physical operation are separate evidence environments. Hashes detect local drift; they do not attest a remote model backend or make a hostile same-user process trustworthy. Read [SECURITY](SECURITY.md).

Checkpoints support ANALYZING and Chinese content. One ledger transaction commits the checkpoint with PAUSED/BLOCKED state; public checkpoint files are rebuildable projections. Checkpoint/recap uses the selected committed boundary, retaining FAIL and OBSERVATION records, verified completed items and analysis context. Missing legacy information is not backfilled from newer state.

## Models and isolation

| Work | Requested model | Reasoning |
|---|---|---|
| Ordinary LOW/MEDIUM-risk work | `gpt-6.1-sol` | `high` |
| Difficult, uncertain, HIGH-risk, cross-module or conflicting-evidence work; safety/environment review | `gpt-6-astra` | `high` |

Model escalation preserves the semantic role and its access limits. Independent reviews run in fresh `codex exec --sandbox read-only` sessions. Native agent TOMLs declare roles and requested model settings; they do not enforce a sandbox. An unavailable model blocks with its actual error. No silent fallback to GPT-5.6, fast models, or another alias is allowed. Requested configuration is not backend identity attestation.

For isolated PLAN/REVIEW evidence, optional `toolchain: {profile: "system-cxx", compiler: "/usr/bin/g++"}` adds read-only system compiler/header/library access, including `/usr/include`. The same isolation runs compiler-version and C++17 compile/link/run preflight. Evidence distinguishes version probe, toolchain preflight, command and output-import failures. This profile does not provide a general ROS or cross-compilation SDK and grants no implementation or source-write authority.

## Local installation and updates

The plugin ID is `loop-engineering` and its display name is Loop Engineering. From the source checkout, `python3 tooling/sync-native-agents.py --apply` reconciles plugin-owned native profiles using ownership hashes, collision checks, and a backup; unrelated profiles must be preserved. Use the official plugin-creator `read_marketplace_name.py` and `update_plugin_cachebuster.py` helpers, then `codex plugin add loop-engineering@personal` for the personal marketplace. Resolve helper locations from the installed plugin-creator Skill rather than hardcoding cache versions. The manifest may carry a `+codex.<timestamp>` cache suffix over base version 0.8.1. Start a new Codex thread after updating. The old `install-local.py` migration flow is removed.

## Requirements and validation

Node.js `>=22`, Git for Git-backed work, and host sandbox/filesystem permissions are required. Managed agent process containment and PLAN/REVIEW command execution require Linux bubblewrap. Agent containment preserves the host session's filesystem/network environment except for private `/proc` and `/dev` mounts while Codex enforces its read-only sandbox; evidence commands use the stricter private-source/scratch profile described above. Missing containment blocks managed sessions; missing command isolation still permits labelled static observations. The Node ESM runtime has no production npm dependencies.

```text
npm ci --ignore-scripts
npm run build
npm test
```

`npm test` runs type checking, schema validation, unit, CLI, and fault tests, source/dist matching, and plugin validation. Test groups share `.test-dist` and must run sequentially. Full lifecycle CI runs on Linux with bubblewrap; Windows/macOS CI checks portable types, schemas and package consistency. Record the actual command, exit code, output, source revision, and unrun gates. Configured CI jobs do not imply that remote CI, backend attestation, deployment, or hardware validation has run.

## License

Copyright (c) 2026 Tsung Xu. **Dual-licensed — choose one:**

- **GNU AGPL-3.0-only** — the open-source license in [`LICENSE`](LICENSE). You may use, modify, and distribute the software, including commercially, **provided that any software you build from it and expose over a network is also released under AGPL-3.0** (strong copyleft).
- **Commercial license** — for use that cannot comply with AGPL-3.0, for example embedding in a closed-source or proprietary product without open-sourcing your own code, a separate commercial license is available.
