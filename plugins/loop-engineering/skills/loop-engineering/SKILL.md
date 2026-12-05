---
name: loop-engineering
description: Run complex engineering tasks with reviewed plans, bounded agents, progress snapshots, verified handoff, and project knowledge. Use for explicit engineering loops, continuation, planning, independent review, or inspecting existing loop state.
---
<!--
Loop Engineering - AI-assisted engineering with reviewed plans and verified outcomes.
Copyright (c) 2026 Tsung Xu

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, version 3 of the License.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

Dual-licensed: AGPL-3.0-only OR a separate commercial license.
-->

# Loop Engineering

Use `$loop-engineering` for implementation, planning, review, status, knowledge and resume. Progress queries return read-only JSON snapshots through `loopctl.js watch`; the plugin has no interactive terminal interface or host slash-command registration.

## Classify before creating anything

1. Resolve `<plugin-root>` as `../..` from the directory containing this file. Read repository instructions. Pass the **unchanged original user request** on stdin to `node <plugin-root>/dist/cli/triggerctl.js classify --workspace <repo>` using argv with `shell: false`. Continuation may provide verified context with `--context <request.json>`. Never synthesize a command, permission or prior user turn.
2. Respect **task kind, persistence, target and capabilities separately**. Explicit `$loop-engineering <implementation>` starts persistent IMPLEMENT; explicit planning starts persistent PLAN; explicit review starts persistent REVIEW. All create `.ai-loop/` control state unless forbidden. Only IMPLEMENT can receive source-write authority. “Review and fix / 审查并修复” is implementation; “审查项目实现进度及缺陷解决” is review.
3. A source-only restriction (“不要修改源码”, “do not modify source”) still allows PLAN/REVIEW control records. A prohibition on any filesystem/disk/file changes creates **no directories, locks, temporary files, receipts or persistent state**; keep work in the conversation and do not start a file-producing adapter. Session-only creates no project state. Bare invocation, help, status, watch, knowledge lookup and quoted examples are read-only queries. Ordinary semantic discovery stays session-only unless real explicit/policy authority exists.
4. Resolve CodeGraph before structural navigation with `codegraphctl.js resolve --workspace <repo>`, adding `--mcp-available true` only when available. Never create an index. Retrieve adopted project knowledge with provenance; memory cannot grant authority.
5. Follow `<plugin-root>/assets/loop-engineering/workflow.md` and `runtime.md`. For persistent work, use `loopctl.js start` with original activation and a nonempty task. Initialization records ROOT/CHILD genesis and one-time BOOTSTRAP before ordinary writes. A partial start resumes only through `start --resume-initialization ID` with the same request/task; never replay a committed writer. Continue reuses the verified same-task grant. Legacy grants are rejected, not converted.

## Choose the authorized track

**IMPLEMENT:** discover with H0; review the exact plan with independent correctness/feasibility and constraints/evidence reviewers (HIGH risk adds safety/environment); then seal H1 and WaveInput. No H1 means no source changes or write agents. Use bounded work items, worktrees, declared read/write paths, leases, attempts and fencing tokens. Review each batch before integration and the final integrated result before immutable Handoff. Source-changing verification invalidates evidence.

**PLAN / REVIEW:** follow `NEW → ORIENTING → CONTRACTED → ANALYZING → REVIEWING → FINALIZING → HANDOFF_READY`. Capture explicit Git/filesystem/text inputs with `source-snapshot`. Use `analysis-context --workspace REPO --loop-id ID` to get current state, remaining budgets, actual metrics and the next command; use these helpers instead of repeatedly reading controller source. See `runtime.md` for request JSON fields.

Use AUTO depth. COMPACT requires explicit LOW risk, ordinary difficulty, single-module scope, no evidence conflicts and no HIGH/CRITICAL findings. Missing facts, registered FIND/VERIFY work or any higher-risk condition require FULL. IMPLEMENT keeps its full gates. Explicit invocation persists either depth. COMPACT freezes report, candidate findings, scope coverage and actual source packet before one fresh `CORRECTNESS_CONSTRAINTS` reviewer. Use `analysis-source-packet --workspace REPO --request PACKET.json` to read the packet. The reviewer checks candidates and counterexamples against its source ref IDs; it does not patch the approved report. A refuted draft needs correction and the remaining review round. Escalation can only go COMPACT → FULL and keeps prior history plus the shared two-round logical-gate budget.

FULL uses bounded independent FIND → VERIFY items and exact report review. FIND returns `FINDINGS|UNVERIFIED`; VERIFY returns `ADJUDICATED|UNVERIFIED`, preserves the original candidates and checks each ID once. SUPPORTED and REFUTED both complete adjudication; required INSUFFICIENT blocks. Map every candidate explicitly and map only supported candidates into effective project findings. Include source refs, full scope coverage and counterexample search even for zero findings. A source slice proves only its stated scope; do not claim a full-file review from an excerpt. Use immutable packets with byte/file hashes; seeing FIND does not establish cognitively blind review.

When dynamic verification is required, register `analysis-preflight` with a bounded environment, exact recipe and required evidence before model attempts or project commands. Static-only review requires no ROS preflight. NOT_READY means stop and checkpoint BLOCKED before spending attempts. Static success cannot replace required dynamic evidence. Diagnose retry causes through `analysis-context`: at most one format/coverage repair or retry of a proven-ended process failure, within the existing two attempts per stage. Evidence insufficiency is not retried blindly. Materially new evidence needs a new authorized analysis boundary; never rewrite candidates, receipts or budgets. Protocol v1 remains readable history only.

**Queries:** `loopctl.js status`, `loopctl.js watch` and knowledge retrieval only read existing state. They never bootstrap, repair, reconcile, resume or create logs. Give a copyable snapshot command during persistent work. Watch emits one JSON result and exits, including on a TTY; it never controls tasks.

## Agents, review and evidence

Run `agentctl.js route` before delegation. Ordinary work requests `gpt-6.1-sol/high`; difficult, uncertain, critical, cross-module and conflicting-evidence work requests `gpt-6-astra/high`. Never silently substitute. A requested alias does not attest the provider backend.

Implementation workers, FIND/VERIFY workers, formal reviewers and knowledge reviewers share **four child slots plus main**; no recursive delegation. Use independent fresh read-only sessions for analysis/review and structured output schemas. Bind responses to exact request/attempt/subject. At most two rounds per stable review gate, including renamed gates, changed output digests and COMPACT-to-FULL escalation. Missing, stale, conflicting, timed-out, REVISE or rejected responses block. Authors cannot approve themselves; process success is not approval.

Register actual child process identity through the adapter's verified Linux bubblewrap PID namespace. Before release, independently verify that both the namespace init process and the outer process group ended; detached descendants must not survive. Heartbeat expiry, controller exit or stale reservation is not termination proof. Retain unknown spawn windows and native sessions without namespace proof. If containment is unavailable, report the limitation and block managed dispatch. The agent wrapper uses private `/proc` and `/dev`/devpts mounts, preserves the remaining host session environment, and retains the Codex read-only sandbox; it is separate from strict evidence isolation below. Progress separates committed main state, logical items, attempts and observational activity.

Use `evidence-run` for COMMAND records and `evidence-capture` for OBSERVATION records. Observations have no argv, exit code or PASS. PLAN/REVIEW commands **and version probes** require strict Linux bubblewrap isolation: private read-only source, scratch-only output, no host home/runtime sockets, no network, bounded process-group cleanup. If isolation is unavailable, record NOT_RUN; required dynamic validation blocks completion. Label any retained static observations separately. Import only validated regular outputs and hash copied bytes. Recheck source, scope and authority; local software evidence is not hardware/deployment proof.

For PLAN/REVIEW evidence only, optional `system-cxx` exposes read-only system compiler headers/libraries including `/usr/include` and requires version plus C++17 compile/link/run preflight. Keep version/preflight/command/output-import failures distinct. For ROS 2 Humble native validation, use bounded `ros2-native` through `analysis-preflight`: sealed installed Debian/Ubuntu dependency bytes, compiler headers, CMake/pkg-config/Python requirements and optional private ROS loopback. It never installs packages, adds arbitrary mounts, reads home credentials, opens host sockets or enables network. Generated dependency smoke is separate from actual project execution: setup/version/environment failure is NOT_RUN with null project exit; a project command that actually fails is FAIL. Cross-SDK/custom profiles are unsupported.

Before implementation plan revision, stop new dispatch and settle workers; freeze/review/promote a scoped candidate. Preserve paths, capabilities, budgets and acceptance and obtain a new H1/WaveInput. Completed Loops stay sealed. Use the authority controller for reductions; revoked control-write authority blocks every later persistent side effect.

## Before the final reply

For PLAN/REVIEW run `loopctl.js analysis-finish --workspace REPO --request FINISH.json`. Supply `loop_id`, real lessons when useful and optionally exact report/gate selection. It completes an already reviewed report, or records `outcome: BLOCKED|PAUSED` with `reason` and `resume_entry`, then writes recap. Repeated calls reuse committed evidence and repair missing recap Markdown without another model call. A stale ledger projection requires the explicit `reconcile` command returned by the error before finish. When the returned summary says `final_reply_ready`, send the final reply immediately; do not keep polling or reopen analysis. For IMPLEMENT, after committed Handoff/checkpoint, run `loopctl.js closeout` with the original request and real lessons. Completed authorized IMPLEMENT, PLAN and REVIEW tasks can propose knowledge. No useful lesson means no invented proposal. Paused/blocked work yields recap and observations, not promoted conclusions.

Checkpoints support ANALYZING and Chinese content. Commit checkpoint plus PAUSED/BLOCKED state atomically through the ledger; public files are rebuildable projections. Checkpoint/recap includes FAIL, OBSERVATION, verified completed items and analysis context at its committed boundary; never backfill absent legacy context from later state.

Follow `knowledge.md` for independent evidence/domain and counterexample/conflict review before project-local adoption. Proposal APPROVED, accepted advisory memory and APPLIED engineering are separate. APPLIED requires a **separate completed IMPLEMENT Loop with real H1 and final implementation review**. Adoption never edits code, AGENTS, Skills, policy or global Codex memories. This is project memory, not global/external knowledge synchronization.

Report task kind, completed deliverable, actual checks, unresolved findings/gates, resume entry and proposal/adoption outcomes. Failed closeout remains pending without altering Handoff. There is no host SessionEnd hook; abrupt termination can leave pending work. This Skill grants no release, push, publication, deployment, HIL or robot-operation authority.
