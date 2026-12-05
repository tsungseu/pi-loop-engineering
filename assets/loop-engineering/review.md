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

# Independent review protocol — 0.7.0

Internal capability of the single `$loop-engineering` entry. Review mode is not another public Skill or host slash command. Follow [runtime.md](runtime.md) for executable commands and [knowledge.md](knowledge.md) for the separate knowledge-review schema and its maximum of two rounds per stable lineage. Changing review sessions or candidate digests cannot reset that knowledge-review budget.

## Scope and isolation

Explicit `$loop-engineering` review creates a persistent REVIEW task with control-write authority and no source-write authority. Semantic discovery alone remains session-only. A denial of all filesystem changes forbids even temporary outputs. Text plan review requires no source diff, Git HEAD or H1. A reviewer assigned to a persistent Loop returns findings to its coordinator; it never creates its own Loop or writes the shared ledger. Reviewer output stays in an exclusive private directory outside source. The coordinator records authorized state through the controller.

Resolve existing CodeGraph read-only before structural navigation where available; never initialize/sync an index from review. Graph output is STRUCTURAL_HINT only. Establish objective, acceptance, actual subject bytes/digests, boundaries and independent actor/session identity. Read contracts/source/evidence directly instead of adopting implementer conclusions.

`agentctl.js route --request ROUTING.json` selects the role/model; `agentctl.js review --request REVIEW.json` launches a separate fresh `codex exec --sandbox read-only` process. Ordinary reviewers use Sol/high; difficult, uncertain, HIGH-risk, safety/environment review uses Astra/high. No fallback. Native agent configuration alone cannot enforce a sandbox. A requested alias or session metadata is not backend identity attestation.

## Joint gates

| Gate | Review subject | Required roles |
|---|---|---|
| PLAN | Exact UTF-8 plan text and acceptance | CORRECTNESS_FEASIBILITY + CONSTRAINTS_EVIDENCE |
| BATCH | Captured bundle/source/H1/WaveInput DIFF subject | Same two roles |
| FINAL_INTEGRATED | Current integrated source/H1/WaveInput/evidence DIFF subject | Same two roles |
| FINAL_DELIVERABLE, FULL | Immutable v2 report and completed FIND/VERIFY basis | Same two roles; HIGH adds safety/environment |
| FINAL_DELIVERABLE, COMPACT | Frozen low-risk report, candidates, source packet and scope coverage | One CORRECTNESS_CONSTRAINTS reviewer |

HIGH risk requires FULL and adds SAFETY_ENVIRONMENT. COMPACT is eligible only when all AUTO facts are explicitly low risk, ordinary, single-module and conflict-free. Required actors and sessions must be distinct and independent of implementers. Roles, risk and reviewer roster cannot be quietly changed between rounds. The sole exception is an explicitly bound COMPACT-to-FULL escalation; it preserves the original gate and total two-round budget. Challenge correctness, feasibility, scope, evidence, counterexamples, environment honesty, rollback and acceptance. Report concrete findings with path/line, severity, impact and closure criteria. A source change invalidates approvals of different bytes.

## Raw response and receipt binding

Persistent engineering review uses `ReviewRoundInput` from `src/contracts/review.ts`. Each response contains:

```text
actor, role, subjectDigest, verdict, findings[], evidenceIds[],
receipt: { path, digest, sessionId }
```

Verdicts are APPROVE, REVISE, REJECT or TIMEOUT. The raw independent JSON response must match the structured response without its `receipt` field, **plus `sessionId` equal to `receipt.sessionId`**, including the exact subject digest. `receipt.digest` is SHA-256 of raw file bytes; the controller copies the original bytes into gate storage and verifies correspondence and hashes again when consuming them. Do not manufacture a new approval from a prose summary or substitute the coordinator's response for the independent session's artifact.

For PLAN, `reviewSubjectDigest` hashes exact plan text; DIFF hashes the canonical typed subject. Obtain BATCH and FINAL_INTEGRATED subjects from `loopctl.js review-subject`, not a hand-written approximation. Submit through `review-round`. Session-only rounds remain in memory and cannot satisfy a persistent H1 gate.

## Two rounds and convergence

All required responses must APPROVE the same subject with no unresolved findings for PASS. Missing, duplicate/conflicting, timed-out, stale, REVISE or rejected responses block round one. At most one correction/review round remains. An unresolved second round returns NON_CONVERGENT; stop and checkpoint rather than rename the same logical gate to reset its budget. Passed gates are immutable; a changed subject needs a properly authorized new subject/gate, with plan revisions following their guarded lifecycle.

Plan revision stops/fences new dispatch and requires all OPEN/ABANDONED reservations to be genuinely settled before candidate publication and again before promotion. Confirm live workers actually completed or were explicitly stopped; reconciliation and lease expiry do not prove termination or automatically isolate them. Pending bundles may remain, but old-H1 results stay fenced. Publish the locked immutable scoped candidate, obtain fresh PLAN review, and promote before new WaveInput/H1. It cannot widen authority or accept late results as current. Final integrated verdicts require `review_gate_id`; process exit zero, an empty findings array or a caller's PASSED string cannot replace the receipt-backed gate.

## Findings, boundaries and closeout

Implementers can report FIXED. Only an independent reviewer verifies current source/evidence and reports VERIFIED. Preserve residual risks and unrun gates. Do not execute deployment, HIL, real-robot work or actuation to obtain review evidence: release execution was removed from this plugin, and those actions need an outside explicitly authorized workflow.

The coordinator, not the reviewer, performs authorized recap/proposal/adoption before its final response. Independent review/status/watch never repair pending closeout. No SessionEnd hook or global knowledge synchronization is installed. Local evidence and digests detect drift but do not constitute external trust or backend model attestation.

## Analysis deliverable review

PLAN/REVIEW tasks use persistent FINAL_DELIVERABLE with a typed DELIVERABLE subject: `snapshotDigest`, `authorizationDigest`, `taskScopeDigest`, `deliverableDigest`, and exact `acceptance`. The source snapshot and report must still match their committed bytes and current authorization at review and finalization. H1 and source Diff are not applicable to this branch.

Judge report accuracy/completeness and acceptance, not whether the reviewed project has no defects. An accurate report may preserve OPEN HIGH project findings. Unresolved defects in the report itself block its approval. Author independence, all required reviewers, copied raw receipts, exact subject binding and the same logical two-round budget still apply. Renaming the gate or changing output/snapshot digests cannot reset that budget. Status/watch remain read-only even when the report or closeout is stale.

## Analysis-specific checks

FIND/VERIFY protocol v2 separates adjudication from project health. SUPPORTED and REFUTED are completed decisions; INSUFFICIENT blocks required work. Final FULL reports bind every original candidate and both receipt digests. Only SUPPORTED candidates may map to effective findings; REFUTED remains in the basis with counterevidence. Verified defects may stay OPEN without blocking an accurate review report.

COMPACT review responses add `findingChecks: [{findingId,outcome,evidence,reason,sourceRefs}]`, `scopeCoverage: [{scope,evidence}]`, and `sourceCoverage: {packet_digest,inspected_ref_ids,missing_ref_ids,conclusion,counterexample_search}`. Check every frozen candidate exactly once and every exact scope. Source refs must resolve to the bound packet. APPROVE requires supported draft claims and complete coverage; a refuted draft needs REVISE, author correction and the remaining round. The reviewer does not edit the report it is approving. The receipt binds the exact report; Handoff binds both digests without a cycle. No cognitively blind-review claim follows from separate sessions.
