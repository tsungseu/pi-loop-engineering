import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256Hex, type LoopId } from "../../src/contracts/domain.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { initializeLoop } from "../../src/core/initialization.js";
import { openLedger, readCommittedLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { captureSourceSnapshot, assertSourceSnapshotCurrent } from "../../src/core/subject-snapshot.js";
import { analysisReviewSubject, captureAnalysisDeliverable, finalizeAnalysisHandoff, verifyAnalysisHandoffFreshness } from "../../src/core/analysis-deliverable.js";
import { closeoutLoop } from "../../src/core/closeout.js";
import { recordReviewRound, reviewSubjectDigest } from "../../src/core/review-rounds.js";
import type { ReviewSubject, ReviewResponse } from "../../src/contracts/review.js";
import { compactReportInputs, commitSyntheticFullWorkflow } from "../helpers/analysis-report.js";

/** Explicitly simulated reviewer receipts; these test fixtures are not model evidence. */
async function review(workspace: string, loopId: LoopId, subject: ReviewSubject, verdict: "APPROVE" | "REVISE" = "APPROVE", gateId = "final-report", escalation?: ReviewResponse["escalation"]) {
  const policy = subject.kind === "DELIVERABLE" ? subject.analysisPolicy : undefined;
  const requiredReviewers = policy?.depth === "COMPACT" ? [{ actor: "fixture-combined", role: "CORRECTNESS_CONSTRAINTS" as const }] : [{ actor: "fixture-correctness", role: "CORRECTNESS_FEASIBILITY" as const }, { actor: "fixture-evidence", role: "CONSTRAINTS_EVIDENCE" as const }, ...(policy?.risk === "HIGH" ? [{ actor: "fixture-safety", role: "SAFETY_ENVIRONMENT" as const }] : [])];
  const root = join(resolveLayout(workspace, loopId).loopRoot, "receipts"); await mkdir(root, { recursive: true });
  const responses = [];
  for (const [index, reviewer] of requiredReviewers.entries()) {
    const sessionId = `simulated-${Date.now()}-${index}`;
    const compactFields = subject.kind === "DELIVERABLE" && subject.sourcePacket ? {
      findingChecks: subject.findingIds!.map(findingId => ({ findingId, outcome: "SUPPORTED" as const, reason: "Synthetic byte-bound fixture check.", evidence: ["Simulated source inspection"], sourceRefs: subject.sourcePacket!.slices.map(slice => slice.id) })),
      scopeCoverage: subject.scope!.map(scope => ({ scope, evidence: ["Simulated complete scope inspection"] })),
      sourceCoverage: { packet_digest: subject.sourcePacket.digest, inspected_ref_ids: subject.sourcePacket.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE" as const, counterexample_search: "Simulated contrary-path inspection." }
    } : {};
    const fields = { ...reviewer, ...compactFields, ...(escalation ? { escalation } : {}), subjectDigest: reviewSubjectDigest(subject), verdict, findings: verdict === "REVISE" ? ["Clarify the report."] : [], evidenceIds: [] };
    const bytes = canonicalJsonBytes({ ...fields, sessionId }); const path = join(root, `${sessionId}.json`); await writeFile(path, bytes);
    responses.push({ ...fields, receipt: { path, digest: sha256Hex(bytes), sessionId } });
  }
  return recordReviewRound({ workspace, loopId, gateId, gate: "FINAL_DELIVERABLE", subject, risk: policy?.risk ?? "LOW", implementerActors: ["report-author"], requiredReviewers, responses });
}
async function fixture(t: TestContext, taskKind: "PLAN" | "REVIEW" = "REVIEW", git = false) {
  const workspace = await mkdtemp(join(tmpdir(), "pai-analysis-")); t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, "source.txt"), "Original source\n");
  if (git) { execFileSync("git", ["init", "-q", workspace]); execFileSync("git", ["-C", workspace, "add", "source.txt"]); execFileSync("git", ["-C", workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]); }
  const loopId = parseLoopId("analysis-fixture"); const layout = resolveLayout(workspace, loopId);
  const task = taskKind === "PLAN" ? "Plan source analysis" : "Review source";
  const { ledger } = await initializeLoop({ workspace, loopId, task, request: { prompt: `Create a persistent loop to ${task}` } });
  await ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor()); await ledger.transition("CONTRACTED", "ACTIVE", await ledger.cursor());
  return { workspace, loopId, layout, ledger };
}
for (const kind of ["GIT", "FILESYSTEM", "TEXT"] as const) test(`PLAN/REVIEW ${kind} completes with an independently reviewed report, open HIGH findings, and no H1`, async t => {
  const f = await fixture(t, kind === "TEXT" ? "PLAN" : "REVIEW", kind === "GIT");
  const snapshot = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, ...(kind === "TEXT" ? { texts: [{ path: "request.txt", text: "请评审设计，不修改源代码。" }] } : { paths: ["source.txt"] }) });
  assert.equal(snapshot.kind, kind);
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const findings = [{ id: "project-1", severity: "HIGH" as const, status: "OPEN" as const, description: "仍存在危险行为，未修复。", coordinates: [snapshot.scope[0]!] }];
  const fullInputs = await commitSyntheticFullWorkflow({ workspace: f.workspace, loopId: f.loopId, snapshot, findings });
  const report = await captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["准确说明证据边界"], text: "存在 HIGH 问题，需要后续实现；本报告未修复项目。", findings, ...fullInputs });
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor());
  await review(f.workspace, f.loopId, analysisReviewSubject(report));
  await f.ledger.transition("FINALIZING", "ACTIVE", await f.ledger.cursor());
  await assert.rejects(f.ledger.transition("HANDOFF_READY", "COMPLETE", await f.ledger.cursor()), /committed Handoff/);
  const handoff = await finalizeAnalysisHandoff({ workspace: f.workspace, loopId: f.loopId, actorRole: "report-author", deliverableDigest: report.digest, reviewGateId: "final-report" });
  assert.equal(handoff.project_fixed, false); assert.equal(handoff.findings[0]?.status, "OPEN");
  assert.equal((await f.ledger.snapshot()).status, "COMPLETE"); assert.equal((await f.ledger.snapshot()).current_harness_digest, null);
  const view = await readCommittedLedger(f.layout); assert.equal(view.transactions.some(item => ["HARNESS", "WAVE_INPUT"].includes(item.kind)), false);
  assert.equal(await readFile(join(f.workspace, "source.txt"), "utf8"), "Original source\n");
  await verifyAnalysisHandoffFreshness(f.workspace, handoff);
  const recap = await closeoutLoop(f.workspace, { loop_id: f.loopId, mode: "session-only" });
  assert.equal(recap.task_kind, handoff.task_kind); assert.equal(recap.remaining.some(value => value.includes("未修复")), true);
  await assert.rejects(finalizeAnalysisHandoff({ workspace: f.workspace, loopId: f.loopId, actorRole: "report-author", deliverableDigest: report.digest, reviewGateId: "final-report" }));
  if (kind === "TEXT") {
    const reportPath = join(f.layout.loopRoot, "reports", `${report.digest}.md`);
    await writeFile(reportPath, "tampered report"); await assert.rejects(verifyAnalysisHandoffFreshness(f.workspace, handoff), /STALE_HANDOFF|changed/i);
    await writeFile(reportPath, report.text); await rm(join(f.layout.loopRoot, "review-rounds", "final-report", "round-1.json"));
    await assert.rejects(verifyAnalysisHandoffFreshness(f.workspace, handoff), /STALE_HANDOFF|changed/i);
  }
  if (kind !== "TEXT") { await writeFile(join(f.workspace, "source.txt"), "changed"); await assert.rejects(verifyAnalysisHandoffFreshness(f.workspace, handoff), /STALE_HANDOFF|changed/i); }
});
test("changed inputs invalidate report capture and finalization; exclusions do not change subject", async t => {
  const f = await fixture(t); const input = { workspace: f.workspace, loopId: f.loopId, paths: ["."] };
  const snapshot = await captureSourceSnapshot(input); await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  await mkdir(join(f.workspace, "build")); await writeFile(join(f.workspace, "build", "out.txt"), "generated"); await assertSourceSnapshotCurrent(f.workspace, f.loopId, snapshot.digest);
  const report = await captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "Original report", ...await compactReportInputs(f.workspace, snapshot) });
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor()); await review(f.workspace, f.loopId, analysisReviewSubject(report)); await f.ledger.transition("FINALIZING", "ACTIVE", await f.ledger.cursor());
  await writeFile(join(f.workspace, "source.txt"), "changed");
  await assert.rejects(captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "stale" }), /drifted/);
  await assert.rejects(finalizeAnalysisHandoff({ workspace: f.workspace, loopId: f.loopId, actorRole: "report-author", deliverableDigest: report.digest, reviewGateId: "final-report" }), /drifted/);
  assert.equal((await f.ledger.snapshot()).handoff_digest, null);
});
test("snapshots reject escape paths, symbolic links and hard links", async t => {
  const f = await fixture(t);
  for (const path of ["../source.txt", "/etc/passwd", "a/../../source.txt", ".ai-loop"]) await assert.rejects(captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: [path] }));
  await symlink(join(f.workspace, "source.txt"), join(f.workspace, "alias")); await assert.rejects(captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["alias"] }));
  await link(join(f.workspace, "source.txt"), join(f.workspace, "hardlink")); await assert.rejects(captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["hardlink"] }));
});
test("changed text snapshot cannot reuse an earlier report review or reset logical review rounds", async t => {
  const f = await fixture(t, "PLAN"); const a = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, texts: [{ path: "input.txt", text: "first" }] });
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const first = await captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: a.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "first plan", ...await compactReportInputs(f.workspace, a) });
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor()); await review(f.workspace, f.loopId, analysisReviewSubject(first), "REVISE");
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const b = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, texts: [{ path: "input.txt", text: "second" }] });
  await assert.rejects(assertSourceSnapshotCurrent(f.workspace, f.loopId, a.digest));
  const second = await captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: b.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "second plan", ...await compactReportInputs(f.workspace, b) });
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor());
  await assert.rejects(review(f.workspace, f.loopId, analysisReviewSubject(second), "APPROVE", "reset-budget"), /renaming|already has/i);
  const round = await review(f.workspace, f.loopId, analysisReviewSubject(second)); assert.equal(round.round, 2);
});

test("new reports default FULL and COMPACT rejects missing scope or byte coverage", async t => {
  const f = await fixture(t); const snapshot = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["source.txt"] });
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const base = { workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "No source edits." };
  await assert.rejects(captureAnalysisDeliverable(base), /FULL analysis requires/);
  const compact = await compactReportInputs(f.workspace, snapshot);
  await assert.rejects(captureAnalysisDeliverable({ ...base, ...compact, scopeCoverage: [] }), /every exact snapshot scope/);
  await assert.rejects(captureAnalysisDeliverable({ ...base, ...compact, sourceCoverage: { ...compact.sourceCoverage, inspected_ref_ids: [sha256Hex("unknown")] } }), /every packet reference/);
  const report = await captureAnalysisDeliverable({ ...base, ...compact });
  assert.equal(report.schema_version, 2); assert.equal(report.analysis_basis?.kind, "COMPACT");
  assert.equal(report.review_policy?.depth, "COMPACT"); assert.equal(report.project_fixed, false);
});

test("FULL report freezes refuted candidates without projecting them as defects; mappings cannot omit or invent candidates", async t => {
  const f = await fixture(t); const snapshot = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["source.txt"] });
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const supported = { id: "supported", severity: "LOW" as const, status: "OPEN" as const, description: "Confirmed issue", coordinates: ["source.txt"] };
  const refuted = { ...supported, id: "refuted", description: "Suspected issue disproved" };
  const full = await commitSyntheticFullWorkflow({ workspace: f.workspace, loopId: f.loopId, snapshot, findings: [supported, refuted], refutedCandidateIds: ["refuted"] });
  const base = { workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "One confirmed issue, one disproved candidate. Project unchanged.", findings: [supported], ...full };
  await assert.rejects(captureAnalysisDeliverable({ ...base, candidateMappings: full.candidateMappings.slice(0, 1) }), /Every scoped candidate/);
  await assert.rejects(captureAnalysisDeliverable({ ...base, candidateMappings: [full.candidateMappings[0]!, full.candidateMappings[0]!] }), /Every scoped candidate/);
  await assert.rejects(captureAnalysisDeliverable({ ...base, candidateMappings: full.candidateMappings.map((mapping, index) => index ? { ...mapping, candidate_id: "invented" } : mapping) }), /Every scoped candidate/);
  await assert.rejects(captureAnalysisDeliverable({ ...base, findings: [supported, refuted], candidateMappings: full.candidateMappings.map(mapping => ({ ...mapping, project_finding_id: mapping.candidate_id })) }), /Only SUPPORTED/);
  await assert.rejects(captureAnalysisDeliverable({ ...base, findings: [], candidateMappings: full.candidateMappings.map(mapping => ({ ...mapping, project_finding_id: null })) }), /every SUPPORTED candidate must map/);
  const report = await captureAnalysisDeliverable(base);
  assert.equal(report.analysis_basis?.kind, "FULL"); if (report.analysis_basis?.kind !== "FULL") return;
  assert.deepEqual(report.analysis_basis.candidates.map(candidate => [candidate.candidate_id, candidate.disposition, candidate.project_finding_id]), [["supported", "SUPPORTED", "supported"], ["refuted", "REFUTED", null]]);
  assert.equal(report.findings.length, 1); assert.equal(report.project_fixed, false);
});

test("legacy report projections remain readable but cannot authorize active final review", async t => {
  const f = await fixture(t); const snapshot = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["source.txt"] });
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const content = { schema_version: 1 as const, loop_id: f.loopId, task_kind: snapshot.task_kind, snapshot_digest: snapshot.digest, authorization_digest: snapshot.authorization_digest, task_scope_digest: snapshot.task_scope_digest, acceptance: ["Legacy history"], author_actor: "report-author", text: "Legacy report", content_digest: sha256Hex("Legacy report"), findings: [], project_fixed: false as const };
  const legacy = { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
  const root = join(f.layout.loopRoot, "reports"); await mkdir(root, { recursive: true });
  await writeFile(join(root, `${legacy.digest}.json`), canonicalJsonBytes(legacy)); await writeFile(join(root, `${legacy.digest}.md`), legacy.text);
  await f.ledger.transact("ANALYSIS_DELIVERABLE", await f.ledger.cursor(), async () => legacy);
  const { readCurrentAnalysisDeliverable, assertAnalysisDeliverableCurrent } = await import("../../src/core/analysis-deliverable.js");
  assert.equal((await readCurrentAnalysisDeliverable(f.workspace, f.loopId)).digest, legacy.digest);
  await assert.rejects(assertAnalysisDeliverableCurrent(f.workspace, f.loopId), /Legacy analysis reports/);
  await assert.rejects(captureAnalysisDeliverable({ workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["new report"], text: "Cannot upgrade", ...await compactReportInputs(f.workspace, snapshot) }), /Legacy analysis reports/);
});

test("persistent COMPACT escalation invalidates old report and consumes the same final gate second round", async t => {
  const f = await fixture(t); const snapshot = await captureSourceSnapshot({ workspace: f.workspace, loopId: f.loopId, paths: ["source.txt"] });
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const base = { workspace: f.workspace, loopId: f.loopId, snapshotDigest: snapshot.digest, authorActor: "report-author", acceptance: ["Accurate report"], text: "Coordinator draft reports no issue." };
  const first = await captureAnalysisDeliverable({ ...base, ...await compactReportInputs(f.workspace, snapshot) });
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor());
  const round1 = await review(f.workspace, f.loopId, analysisReviewSubject(first), "REVISE", "final-report", { risk: "HIGH", evidenceConflict: true, reason: "Independent inspection found high-risk contrary evidence." });
  const { assertAnalysisDeliverableCurrent } = await import("../../src/core/analysis-deliverable.js");
  await assert.rejects(assertAnalysisDeliverableCurrent(f.workspace, f.loopId, first.digest), /must be revised/);
  await f.ledger.transition("ANALYZING", "ACTIVE", await f.ledger.cursor());
  const findings = [{ id: "new-high", severity: "HIGH" as const, status: "OPEN" as const, description: "Newly verified issue", coordinates: ["source.txt"] }];
  const full = await commitSyntheticFullWorkflow({ workspace: f.workspace, loopId: f.loopId, snapshot, findings });
  const firstFullDraft = await captureAnalysisDeliverable({ ...base, ...full, findings, text: "FULL analysis retains the verified high-risk issue." });
  const second = await captureAnalysisDeliverable({ ...base, ...full, findings, text: "Corrected FULL analysis wording retains the verified high-risk issue." });
  assert.notEqual(second.digest, firstFullDraft.digest);
  assert.equal(firstFullDraft.review_policy?.supersedes_digest, first.digest);
  assert.equal(second.review_policy?.depth, "FULL"); assert.equal(second.review_policy?.revision, 2);
  assert.equal(second.review_policy?.supersedes_digest, first.digest);
  await f.ledger.transition("REVIEWING", "ACTIVE", await f.ledger.cursor());
  await assert.rejects(review(f.workspace, f.loopId, analysisReviewSubject(second), "APPROVE", "renamed-gate"), /renaming/);
  const round2 = await review(f.workspace, f.loopId, analysisReviewSubject(second));
  assert.equal(round2.round, 2); assert.equal(round2.previousRoundDigest, round1.digest);
  await f.ledger.transition("FINALIZING", "ACTIVE", await f.ledger.cursor());
  await assert.rejects(finalizeAnalysisHandoff({ workspace: f.workspace, loopId: f.loopId, actorRole: "report-author", deliverableDigest: first.digest, reviewGateId: "final-report" }), /stale/);
  const handoff = await finalizeAnalysisHandoff({ workspace: f.workspace, loopId: f.loopId, actorRole: "report-author", deliverableDigest: second.digest, reviewGateId: "final-report" });
  assert.equal(handoff.review_round_digest, round2.digest); assert.equal(handoff.findings[0]?.id, "new-high");
  assert.equal(await readFile(join(f.layout.loopRoot, "reports", `${first.digest}.md`), "utf8"), first.text);
});
