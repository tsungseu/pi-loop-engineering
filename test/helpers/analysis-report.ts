import type { AnalysisCandidateMapping, AnalysisReviewPolicyInput, ProjectFinding, SourceSnapshot } from "../../src/contracts/analysis.js";
import type { AnalysisAttempt, AnalysisPayload, AnalysisReceipt, AnalysisScopeCoverage } from "../../src/contracts/analysis-workflow.js";
import type { LoopId } from "../../src/contracts/domain.js";
import type { JointReviewRisk } from "../../src/contracts/review.js";
import { buildAnalysisSourcePacket } from "../../src/core/analysis-packet.js";
import { aggregateAnalysis, createAnalysisReceipt, readAnalysisWorkflow, registerAnalysisItems, reserveNextAnalysis } from "../../src/core/analysis-workflow.js";
import { openLedger } from "../../src/core/ledger.js";
import { resolveLayout } from "../../src/core/paths.js";
import { assertSourceSnapshotCurrent } from "../../src/core/subject-snapshot.js";
import { bindAnalysisPayload, supportedAnalysisPayload } from "./analysis-evidence.js";

/** Explicitly simulated coordinator observations, never independent model or runtime evidence. */
export async function compactReportInputs(workspace: string, snapshot: SourceSnapshot) {
  const packet = await buildAnalysisSourcePacket(workspace, snapshot);
  const sourceCoverage: AnalysisScopeCoverage = { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id),
    missing_ref_ids: packet.unavailable.map(ref => ref.id), conclusion: packet.unavailable.length ? "INSUFFICIENT" : "COMPLETE",
    counterexample_search: "SIMULATED fixture inspection of the captured source slices, including omissions and counterexamples." };
  const reviewPolicy: AnalysisReviewPolicyInput = { requested_depth: "AUTO", risk: "LOW", difficulty: "ordinary", cross_module: false, evidence_conflicts: false };
  return { reviewPolicy, sourceCoverage, scopeCoverage: snapshot.scope.map(scope => ({ scope, evidence: [`SIMULATED inspection of captured scope ${scope}.`] })) };
}

/**
 * Ledger admission fixture only: these receipts are explicitly synthetic and do not
 * establish a real subprocess, model session, runtime validation or project fix.
 * Production still admits receipts exclusively through the process-death gates.
 */
export async function commitSyntheticFullWorkflow(input: { workspace: string; loopId: LoopId; snapshot: SourceSnapshot; findings: readonly ProjectFinding[]; risk?: JointReviewRisk; refutedCandidateIds?: readonly string[] }) {
  await assertSourceSnapshotCurrent(input.workspace, input.loopId, input.snapshot.digest);
  const itemId = "report-fixture";
  const risk = input.risk ?? "HIGH";
  const refuted = new Set(input.refutedCandidateIds ?? []);
  if (refuted.size !== (input.refutedCandidateIds?.length ?? 0) || [...refuted].some(id => !input.findings.some(finding => finding.id === id))) throw new Error("Synthetic refuted IDs must identify unique input candidates.");
  await registerAnalysisItems({ workspace: input.workspace, loopId: input.loopId, items: [{ id: itemId, objective: "SIMULATED FULL report fixture; not native model evidence.",
    required: true, max_attempts: 2, difficulty: "difficult", cross_module: false, risk }] });
  async function record(attempt: AnalysisAttempt, payload: AnalysisPayload, dependency: AnalysisReceipt | null = null) {
    const receipt = createAnalysisReceipt(attempt, { result: payload, processSucceeded: true,
      rawEvents: Buffer.from('{"type":"SIMULATED_TEST_RECEIPT_NO_MODEL_OR_PROCESS"}\n'),
      session: Buffer.from('{"fixture":"SIMULATED_TEST_RECEIPT_NO_MODEL_OR_PROCESS"}') }, dependency);
    if (!receipt.output_valid || receipt.rejection !== null) throw new Error(`Invalid synthetic analysis fixture: ${receipt.rejection?.reason}`);
    const state = (await readAnalysisWorkflow(input.workspace, input.loopId))!;
    const current = state.attempts.find(entry => entry.request_id === attempt.request_id)!;
    current.status = "COMPLETED"; current.result = receipt; state.revision++;
    const ledger = await openLedger(resolveLayout(input.workspace, input.loopId));
    await ledger.transact("ANALYSIS_WORKFLOW", await ledger.cursor(), async () => state);
    return receipt;
  }
  const find = (await reserveNextAnalysis({ workspace: input.workspace, loopId: input.loopId, actor: "simulated-fixture-finder" }))!;
  if (find.stage !== "FIND" || find.work_item_id !== itemId) throw new Error("Synthetic FULL fixture requires a fresh workflow.");
  const payload = bindAnalysisPayload({ summary: "SIMULATED source candidate discovery for controller tests.", verdict: "FINDINGS",
    findings: input.findings.map(finding => ({ id: finding.id, severity: finding.severity, statement: finding.description,
      evidence: [`SIMULATED source interpretation for ${finding.id}; no runtime claim.`] })) }, find.source_packet!);
  const found = await record(find, payload);
  const verify = (await reserveNextAnalysis({ workspace: input.workspace, loopId: input.loopId, actor: "simulated-fixture-independent-verifier" }))!;
  if (verify.stage !== "VERIFY" || verify.work_item_id !== itemId) throw new Error("Synthetic FULL fixture requires the exact dependent VERIFY.");
  const checked = supportedAnalysisPayload(payload);
  checked.checks = checked.checks!.map(check => refuted.has(check.finding_id) ? { ...check, outcome: "REFUTED", reason: "SIMULATED independently inspected counterevidence refutes this original candidate." } : check);
  await record(verify, checked, found);
  const workflow = await aggregateAnalysis(input.workspace, input.loopId);
  const candidateMappings: AnalysisCandidateMapping[] = input.findings.map(finding => ({ work_item_id: itemId, candidate_id: finding.id, project_finding_id: refuted.has(finding.id) ? null : finding.id }));
  const reviewPolicy: AnalysisReviewPolicyInput = { requested_depth: "FULL", risk, difficulty: "difficult", cross_module: false, evidence_conflicts: false };
  return { candidateMappings, reviewPolicy, workflow };
}
