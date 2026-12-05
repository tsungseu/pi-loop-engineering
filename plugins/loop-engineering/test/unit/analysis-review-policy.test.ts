import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "../../src/contracts/domain.js";
import type { SourceSnapshot } from "../../src/contracts/analysis.js";
import type { ReviewRoundInput, ReviewSubject } from "../../src/contracts/review.js";
import { resolveAnalysisReviewPolicy } from "../../src/core/analysis-review-policy.js";
import { buildAnalysisSourcePacket } from "../../src/core/analysis-packet.js";
import { createSessionReviewRound, evaluateReviewRound, reviewSubjectDigest } from "../../src/core/review-rounds.js";
import { parseLoopId } from "../../src/core/paths.js";

const explicit = { risk: "LOW" as const, difficulty: "ordinary" as const, cross_module: false, evidence_conflicts: false };
test("AUTO compact requires every explicit eligibility fact; IMPLEMENT and unknown remain FULL", () => {
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "REVIEW" }).depth, "FULL");
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: explicit }).depth, "COMPACT");
  for (const key of Object.keys(explicit)) {
    const request = { ...explicit }; delete request[key as keyof typeof request];
    assert.equal(resolveAnalysisReviewPolicy({ taskKind: "PLAN", requested: request }).depth, "FULL");
  }
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "IMPLEMENT", requested: explicit }).depth, "FULL");
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: { ...explicit, requested_depth: "FULL" } }).depth, "FULL");
  assert.throws(() => resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: { ...explicit, requested_depth: "COMPACT" as never } }), /Invalid/);
});
test("project, item, HIGH finding and reviewer escalation cannot downgrade risk", () => {
  for (const extra of [{ projectRisk: "HIGH" as const }, { findings: [{ id: "f", severity: "HIGH" as const, status: "OPEN" as const, description: "Danger", coordinates: ["a"] }] }, { escalation: { risk: "HIGH" as const, reason: "Conflict found." } }]) {
    const policy = resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: explicit, ...extra });
    assert.equal(policy.depth, "FULL"); assert.equal(policy.risk, "HIGH");
  }
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "PLAN", requested: explicit, items: [{ id: "item", objective: "inspect", required: true, max_attempts: 2, risk: "LOW", difficulty: "ordinary", cross_module: true }] }).depth, "FULL");
  const policy = resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: { requested_depth: "FULL" } });
  assert.equal(resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: explicit, prior: { policy, digest: sha256Hex("prior") } }).depth, "FULL");
});
async function compactInput(): Promise<ReviewRoundInput> {
  const text = "Source has an unresolved issue.";
  const d = sha256Hex("source");
  const snapshot: SourceSnapshot = { schema_version: 1, loop_id: parseLoopId("compact-test"), task_kind: "REVIEW", kind: "TEXT", authorization_digest: d, task_scope_digest: d, scope: ["a.txt"], exclusions: [], source_head_sha: null, entries: [{ path: "a.txt", digest: sha256Hex(text), bytes: Buffer.byteLength(text), text }], scope_digest: d, content_digest: d, digest: d };
  const packet = await buildAnalysisSourcePacket("/unused", snapshot);
  const subject: ReviewSubject = { kind: "DELIVERABLE", snapshotDigest: d, authorizationDigest: d, taskScopeDigest: d, deliverableDigest: sha256Hex("report"), acceptance: ["Accurate claims"], analysisPolicy: resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: explicit }), findingIds: ["f"], scope: ["a.txt"], sourcePacket: packet };
  const reviewer = { actor: "independent", role: "CORRECTNESS_CONSTRAINTS" as const };
  return { loopId: snapshot.loop_id, gateId: "final", gate: "FINAL_DELIVERABLE", subject, risk: "LOW", implementerActors: ["author"], requiredReviewers: [reviewer], responses: [{ ...reviewer, subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [], findingChecks: [{ findingId: "f", outcome: "SUPPORTED", evidence: ["Observed source"], reason: "Read exact bytes.", sourceRefs: packet.slices.map(slice => slice.id) }], scopeCoverage: [{ scope: "a.txt", evidence: ["Complete source inspection"] }], sourceCoverage: { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Checked contrary execution paths." } }] };
}
test("COMPACT requires one independent combined reviewer, exact finding checks, and source coverage", async () => {
  const input = await compactInput();
  assert.equal(evaluateReviewRound(createSessionReviewRound(input)).kind, "PASS");
  assert.throws(() => createSessionReviewRound({ ...input, implementerActors: ["independent"] }), /self approval/);
  for (const patch of [{ findingChecks: [] }, { scopeCoverage: [] }, { sourceCoverage: undefined }, { findingChecks: [{ ...input.responses[0]!.findingChecks![0]!, sourceRefs: [sha256Hex("invented")] }] }]) {
    assert.throws(() => createSessionReviewRound({ ...input, responses: [{ ...input.responses[0]!, ...patch } as typeof input.responses[number]] }));
  }
  const wrongDigest = { ...input.responses[0]!, subjectDigest: sha256Hex("different report") };
  assert.equal(evaluateReviewRound(createSessionReviewRound({ ...input, responses: [wrongDigest] })).kind, "BLOCKED");
});
test("REFUTED report requires REVISE and retains immutable first draft; corrected second draft can pass", async () => {
  const input = await compactInput();
  const response = { ...input.responses[0]!, findingChecks: [{ ...input.responses[0]!.findingChecks![0]!, outcome: "REFUTED" as const }] };
  assert.throws(() => createSessionReviewRound({ ...input, responses: [response] }), /requires REVISE/);
  const first = createSessionReviewRound({ ...input, responses: [{ ...response, verdict: "REVISE" }] });
  const original = JSON.stringify(first);
  const subject = { ...input.subject, deliverableDigest: sha256Hex("corrected report") } as ReviewSubject;
  const second = createSessionReviewRound({ ...input, subject, responses: input.responses.map(item => ({ ...item, subjectDigest: reviewSubjectDigest(subject) })) }, [first]);
  assert.equal(evaluateReviewRound(second).kind, "PASS"); assert.equal(JSON.stringify(first), original);
  assert.throws(() => createSessionReviewRound(input, [first, second]), /exhausted/);
});
test("COMPACT to FULL uses remaining round with new roster; downgrade and gate budget reset fail", async () => {
  const input = await compactInput();
  const first = createSessionReviewRound({ ...input, responses: [{ ...input.responses[0]!, verdict: "REVISE", escalation: { risk: "HIGH", evidenceConflict: true, reason: "High-risk contradiction requires FULL." } }] });
  assert.equal(evaluateReviewRound(first).kind, "BLOCKED");
  assert.equal(input.subject.kind, "DELIVERABLE"); if (input.subject.kind !== "DELIVERABLE") return;
  const oldSubject = input.subject;
  const subject = { ...oldSubject, deliverableDigest: sha256Hex("full report"), analysisPolicy: resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: explicit, prior: { policy: input.subject.analysisPolicy!, digest: input.subject.deliverableDigest }, escalation: { risk: "HIGH", reason: "Conflict" } }) };
  const requiredReviewers = [{ actor: "correctness", role: "CORRECTNESS_FEASIBILITY" as const }, { actor: "constraints", role: "CONSTRAINTS_EVIDENCE" as const }, { actor: "safety", role: "SAFETY_ENVIRONMENT" as const }];
  const full: ReviewRoundInput = { ...input, subject, risk: "HIGH", requiredReviewers, responses: requiredReviewers.map(reviewer => ({ ...reviewer, subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [] })) };
  const second = createSessionReviewRound(full, [first]); assert.equal(second.round, 2); assert.equal(evaluateReviewRound(second).kind, "PASS");
  assert.throws(() => createSessionReviewRound({ ...full, gateId: "reset" }, [first]), /does not match/);
  assert.throws(() => createSessionReviewRound(full, [first, second]), /exhausted/);
  assert.throws(() => createSessionReviewRound({ ...input, subject: { ...oldSubject, analysisPolicy: { ...oldSubject.analysisPolicy!, depth: "FULL" } } }, [first]), /independent roles/);
});
