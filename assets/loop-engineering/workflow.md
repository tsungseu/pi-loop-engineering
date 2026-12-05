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

# Loop Engineering Workflow — 0.6.0

This portable protocol is loaded by the single `$loop-engineering` Skill. Project policy may strengthen gates but cannot silently weaken user limits, reviewer independence, evidence freshness or host safety rules. Use [runtime.md](runtime.md) for exact controller commands, [review.md](review.md) for joint review, and [knowledge.md](knowledge.md) for project memory.

## 1. Resolve intent and authority

An empty invocation provides help. Route implementation, plan, review, status, watch, knowledge and resume from the actual user request. These are modes, not separate Skills or guaranteed host slash commands. Classify original text via stdin before side effects; never infer authority from a quoted name.

Explicit IMPLEMENT, PLAN and REVIEW requests authorize scoped persistent control state, proposals and independently reviewed project memory unless restricted. Only IMPLEMENT grants source writes and plan revision. PLAN/REVIEW follow the analysis track below. Source-only denial does not forbid control records; denial of all filesystem writes forbids every directory, lock, temporary file and receipt. Semantic discovery alone stays session-only; status/watch/knowledge lookup only read existing state.

Persistent start requires a nonempty task and a validated current activation request. Reuse a verified v3 grant only for the same repository/task/scope; ambiguous Loop selection requires resolution. Policies and proposals require v2; authorization requires v3 with independent capabilities and task kind. Reject old commands and versions with migration guidance; preserve existing evidence and the baseline backup, without auto-conversion or compatibility execution.

## 2. Discover with H0 and retrieve relevant knowledge

Resolve local instructions and repository ownership, immutable inputs, acceptance, excluded work, environment, tools and stop conditions. Query existing CodeGraph before structural exploration when available; never create an index implicitly. Graph output is a structural hint, not runtime evidence.

H0 binds repository identity, policy and exploration constraints; exploration does not require H1. Retrieve accepted project knowledge with its candidate/source/dependency provenance. Stale, conflicting or revoked entries are not planning facts. Memory is advisory and cannot override current source, user instructions, authorizations or safety boundaries.

## 3. Jointly review the exact plan

Write the proposed objective, acceptance, paths, capabilities, actors, budgets, evidence gates, exclusions, rollback and stop rules. PLAN requires independent correctness/feasibility and constraints/evidence review; HIGH risk adds safety/environment. Pure text plans need no diff or H1.

Authors cannot review themselves. All required reviewers bind the same exact subject digest and acceptance criteria in distinct sessions. Persist raw receipts only under authorized persistent work, copy and digest-check them, and use the controller-derived joint verdict. Missing, stale, timed-out, conflicting, REVISE or rejected responses block progress. Each logical gate has at most two rounds; exhausting them means stop/checkpoint, not endless retries under renamed gates.

## 4. Seal H1 and implement bounded batches

After passing PLAN review, seal H1 with its review binding and a captured WaveInput. No H1 means no persistent implementation writes or write Sub-agents. Bind work items, worktrees, read/write sets, ownership, leases, attempt/fencing identity, budgets, evidence IDs and stop conditions. Keep at most four active children plus the coordinator and forbid recursive dispatch.

Route ordinary work to Sol/high and difficult/uncertain/HIGH-risk/cross-module/conflicting-evidence work to Astra/high; safety/environment review uses Astra/high. Preserve role authority during model escalation, block on model failure and never silently substitute. Use independent fresh read-only sessions for review; native TOMLs alone are not sandbox enforcement.

Each BATCH is reviewed against its exact sealed bundle/WaveInput/H1 subject before integration. Record actual command outputs and artifacts through evidence capture and admission. Do not promote a document, successful process exit, simulation, or historical test into a stronger proof.

## 5. Revise without widening authority

Stop new dispatch and genuinely settle every OPEN/ABANDONED reservation before publishing or promoting a locked immutable plan revision candidate bound to current authority/H1/WaveInput. Verify that live workers actually completed or were explicitly stopped. Reconciliation and lease expiry are bookkeeping, not proof that a worker stopped; do not describe them as automatic isolation. A pending bundle may remain, but old-H1 results stay fenced. Preserve objective, acceptance, exclusions, paths, capabilities, actors, budgets and stop rules within the authorized scope. Obtain fresh PLAN review, promote through the controller, then pass through planning/H1 with a new WaveInput. Reject late results from the prior H1. A terminal Loop cannot be reopened; new scope requires new authorization and a child/new Loop.

## 6. Verify, review integration, and finalize

Run relevant checks, retain real output/exit/artifact/source bindings, and distinguish local LOOP_REQUIRED evidence from pending external/physical gates. Resolve findings through independent verification of current facts. FINAL_INTEGRATED uses the same two/three-role policy and current integrated source, H1, WaveInput and evidence manifest. Bind the final verdict through `review_gate_id`.

Finalize only after required evidence and review gates pass. Handoff is single-write, ledger-bound and immutable. Record residual risks, rollback intent and remaining environment gates honestly. Source, policy or evidence changes after Handoff require new authorized work, not mutation of sealed history.

## 7. Observe without controlling

Give the user a copyable `loopctl.js watch --workspace REPO [--loop-id ID]` command during persistent work; it prints one read-only JSON snapshot and exits on all streams. Keep progress updates concise. The snapshot separates committed phase from task observations, work counts and UNKNOWN/STALE facts. Never invent percentages. Watch/status never create directories, repair state, install services or change the host.

## 8. Close out and review knowledge before the final reply

After Handoff or a committed PAUSED/BLOCKED checkpoint, record recap: completed work, actual verification, remaining gates, resume entry and candidate lessons. Completed authorized work can produce real proposals, independent knowledge reviews and reviewed adoption. Knowledge review has at most two rounds per stable lineage; different reviewer sessions or candidate digests cannot reset the budget, and unresolved second-round findings block adoption. Paused/blocked observations do not become promoted conclusions. No useful lesson means no fabricated proposal.

APPROVED is not accepted memory, and accepted memory is not APPLIED engineering. Adoption is project-local and advisory; changes to production code/policy/Skills require separately authorized engineering. Failed closeout/adoption remains pending without invalidating the sealed Handoff. There is no host SessionEnd hook; crashes can leave pending state requiring authorized retry/reconciliation.

Release execution, its CLI and release agents are removed. Historical release schema data remains data only. External publication, deployment, HIL, robot operation and actuation require another explicitly authorized workflow outside this plugin. No global or external knowledge synchronization occurs.

## PLAN/REVIEW branch

Explicit planning and review are persistent tasks with control-write authority and no source-write authority. From CONTRACTED enter ANALYZING, capture scoped Git/filesystem/text SourceSnapshot inputs, select AUTO review depth. Explicit low-risk, ordinary, single-module and conflict-free work freezes a COMPACT author report and source packet for one independent combined reviewer. Missing/higher-risk facts require FULL bounded FIND → VERIFY and aggregate admitted v2 receipts. Capture the report with exact acceptance, author, findings and snapshot/authorization/task-scope digests. Enter REVIEWING and run FINAL_DELIVERABLE joint review; no implementation H1, WaveInput or source Diff is required.

Rework returns REVIEWING → ANALYZING while preserving the logical two-round gate budget. FINALIZING verifies current source/report/authority and any registered required queue before committing the analysis Handoff. OPEN HIGH project findings may remain accurately documented; report completion has `project_fixed:false` and never implies implementation success.

Four child slots are shared across implementation, analysis, formal review and knowledge review. Fixed FIND → VERIFY is a bounded pipeline, not an arbitrary workflow engine. Reservations, actual process identities, structured receipt hashes and compare-and-swap commits distinguish the before-spawn, running, output-before-commit and committed recovery windows. Unknown/live groups retain slots and path leases.

Static observations are distinct from commands and cannot become PASS. Analysis commands and version probes require strict Linux bubblewrap isolation, private source/scratch and safe output import; unsupported hosts can perform static analysis only. Completed IMPLEMENT/PLAN/REVIEW can produce real knowledge proposals, but APPLIED always requires an independent completed IMPLEMENT Handoff with H1 and final integrated review.

Use `analysis-context` for an actionable read-only continuation packet. Register required native verification through `analysis-preflight` before any model attempt. Dependency readiness and project failure are distinct; required dynamic evidence never falls back to static-only completion. VERIFY `ADJUDICATED` permits SUPPORTED and REFUTED while retaining candidates/counterevidence; INSUFFICIENT stops retries. Escalation is one-way COMPACT → FULL under the same two-round review budget.

After exact report review, use `analysis-finish` for bounded Handoff/checkpoint plus recap and return its ready summary. The helper is idempotent, recovers committed Handoff before COMPLETE and repairs a missing recap projection; a stale ledger first requires the explicit existing reconcile operation. No automatic model scheduler or host SessionEnd hook is added. Report measured process costs honestly; this release does not claim net defect-finding or delivery-speed improvements.
