import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import type { AnalysisDeliverable, AnalysisHandoff, ProjectFinding, AnalysisReviewPolicyInput, AnalysisScopeCoverage, AnalysisCandidateMapping, AnalysisBasis } from "../contracts/analysis.js";
import type { ReviewSubject } from "../contracts/review.js";
import { atomicWriteFile, atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { assertControlPath, checkAuthority, withAuthorityCommit } from "./authority-fence.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { readProjectPolicy } from "./project-policy.js";
import { assertJointReviewPassed, reviewSubjectDigest, readAnalysisReviewEscalation, readAnalysisReviewAnchor } from "./review-rounds.js";
import { assertSourceSnapshotCurrent, verifySourceSnapshotInputs } from "./subject-snapshot.js";
import { validateSchema } from "./schema.js";
import { aggregateAnalysis, readAnalysisWorkflow, effectiveAnalysisCandidates } from "./analysis-workflow.js";

import type { AnalysisScopeCoverage as SourceCoverage } from "../contracts/analysis-workflow.js";
import { assertAnalysisScopeCoverage, resolveAnalysisReviewPolicy } from "./analysis-review-policy.js";
import { buildAnalysisSourcePacket, assertAnalysisSourcePacket, validateAnalysisCoverage } from "./analysis-packet.js";
import { assertAnalysisReadiness, assertAnalysisValidationEvidence } from "./analysis-validation.js";

export interface CaptureAnalysisDeliverableInput {
  workspace: string;
  loopId: LoopId;
  snapshotDigest: Digest;
  acceptance: readonly string[];
  authorActor: string;
  text: string;
  findings?: readonly ProjectFinding[];
  reviewPolicy?: AnalysisReviewPolicyInput;
  candidateMappings?: readonly AnalysisCandidateMapping[];
  scopeCoverage?: readonly AnalysisScopeCoverage[];
  sourceCoverage?: SourceCoverage;
}
export function analysisReviewSubject(deliverable: AnalysisDeliverable): ReviewSubject {
  return { kind: "DELIVERABLE", snapshotDigest: deliverable.snapshot_digest, authorizationDigest: deliverable.authorization_digest,
    taskScopeDigest: deliverable.task_scope_digest, deliverableDigest: deliverable.digest, acceptance: deliverable.acceptance,
    ...(deliverable.schema_version === 2 ? { analysisPolicy: deliverable.review_policy!, findingIds: deliverable.findings.map(finding => finding.id),
      scope: deliverable.analysis_basis?.kind === "COMPACT" ? deliverable.analysis_basis.scope_coverage.map(item => item.scope) : ["FULL_WORKFLOW"],
      ...(deliverable.analysis_basis?.kind === "COMPACT" ? { sourcePacket: deliverable.analysis_basis.source_packet } : {}) } : {}) };
} 
function fullBasis(workflow: import("../contracts/analysis-workflow.js").AnalysisWorkflow, mappings: readonly AnalysisCandidateMapping[] | undefined, findings: readonly ProjectFinding[]): AnalysisBasis {
  const candidates = effectiveAnalysisCandidates(workflow);
  const key = (value: { work_item_id: string; candidate_id: string }) => JSON.stringify([value.work_item_id, value.candidate_id]);
  if (!Array.isArray(mappings) || mappings.length !== candidates.length || new Set(mappings.map(key)).size !== candidates.length
      || mappings.some(mapping => !candidates.some(candidate => key(candidate) === key(mapping)))) throw new LoopError("SCHEMA_INVALID", "Every scoped candidate must have exactly one explicit report mapping; unknown and duplicate candidates are forbidden.");
  const mapped = candidates.map(candidate => ({ ...candidate, project_finding_id: mappings.find(mapping => key(mapping) === key(candidate))!.project_finding_id }));
  const findingIds = mapped.flatMap(candidate => candidate.project_finding_id === null ? [] : [candidate.project_finding_id]);
  if (mapped.some(candidate => candidate.disposition === "SUPPORTED" ? candidate.project_finding_id === null : candidate.project_finding_id !== null)
      || new Set(findingIds).size !== findings.length || findings.some(finding => !findingIds.includes(finding.id))) throw new LoopError("SCHEMA_INVALID", "Only SUPPORTED candidates may map to project findings, and every SUPPORTED candidate must map; every project finding requires a supported basis.");
  return { kind: "FULL", workflow_digest: sha256Hex(canonicalJsonBytes(workflow)), candidates: mapped };

}
export async function captureAnalysisDeliverable(input: CaptureAnalysisDeliverableInput): Promise<AnalysisDeliverable> {
  return withAuthorityCommit(input.workspace, input.loopId, {}, async () => {
    await assertAnalysisReadiness(input.workspace, input.loopId);
    const snapshot = await assertSourceSnapshotCurrent(input.workspace, input.loopId, input.snapshotDigest);
    const layout = resolveLayout(input.workspace, input.loopId);
    const ledger = await openLedger(layout);
    const state = await ledger.snapshot();
    if (state.phase !== "ANALYZING" || state.status !== "ACTIVE") throw new LoopError("INVALID_TRANSITION", "Deliverable capture requires ACTIVE ANALYZING.");
    const workflow = await readAnalysisWorkflow(input.workspace, input.loopId);
    if (workflow && workflow.protocol?.version !== 2) throw new LoopError("AUTHORIZATION_REQUIRED", "Legacy analysis workflows are read-only and cannot be upgraded by report capture.");
    const priorEntry = (await readCommittedLedger(layout)).transactions.filter(item => item.kind === "ANALYSIS_DELIVERABLE").at(-1);
    const prior = priorEntry ? await readCurrentAnalysisDeliverable(input.workspace, input.loopId) : null;
    if (prior?.schema_version === 1) throw new LoopError("AUTHORIZATION_REQUIRED", "Legacy analysis reports are read-only; start a new analysis loop.");
    const findings = [...(input.findings ?? [])];
    if (new Set(findings.map(finding => finding.id)).size !== findings.length) throw new LoopError("SCHEMA_INVALID", "Project finding IDs must be unique.");
    const project = await readProjectPolicy(layout);
    const escalation = await readAnalysisReviewEscalation(input.workspace, input.loopId);
    const reviewAnchorDigest = await readAnalysisReviewAnchor(input.workspace, input.loopId);
    let policy = resolveAnalysisReviewPolicy({ taskKind: snapshot.task_kind,
      ...(input.reviewPolicy ? { requested: input.reviewPolicy } : {}), ...(project ? { projectRisk: project.risk_class } : {}),
      ...(workflow ? { items: workflow.items } : {}), findings,
      ...(prior?.review_policy ? { prior: { policy: prior.review_policy, digest: prior.digest } } : {}), ...(escalation ? { escalation } : {}), ...(reviewAnchorDigest ? { reviewAnchorDigest } : {}) });
    let basis: AnalysisBasis;
    if (policy.depth === "FULL") {
      if (!workflow) throw new LoopError("HARNESS_REQUIRED", "FULL analysis requires a completed v2 FIND/VERIFY workflow and frozen candidate basis.");
      basis = fullBasis(await aggregateAnalysis(input.workspace, input.loopId), input.candidateMappings, findings);
      policy = resolveAnalysisReviewPolicy({ taskKind: snapshot.task_kind, requested: policy.inputs,
        ...(project ? { projectRisk: project.risk_class } : {}), items: workflow.items,
        findings: [...findings, ...(basis.kind === "FULL" ? basis.candidates.map(candidate => ({ id: candidate.candidate_id, severity: candidate.severity, status: "OPEN" as const, description: candidate.statement, coordinates: [] })) : [])],
        ...(prior?.review_policy ? { prior: { policy: prior.review_policy, digest: prior.digest } } : {}), ...(escalation ? { escalation } : {}), ...(reviewAnchorDigest ? { reviewAnchorDigest } : {}) });
    } else {
      if (workflow) throw new LoopError("AUTHORIZATION_REQUIRED", "A registered FIND/VERIFY workflow requires FULL report capture.");
      if (input.candidateMappings?.length) throw new LoopError("SCHEMA_INVALID", "COMPACT reports cannot claim FIND/VERIFY candidate mappings.");
      assertAnalysisScopeCoverage(input.scopeCoverage, snapshot.scope);
      const packet = await buildAnalysisSourcePacket(input.workspace, snapshot);
      const coverageError = validateAnalysisCoverage(packet, input.sourceCoverage);
      if (coverageError || input.sourceCoverage?.conclusion !== "COMPLETE") throw new LoopError("SCHEMA_INVALID", coverageError ?? "COMPACT report requires complete source coverage.");
      basis = { kind: "COMPACT", scope_coverage: input.scopeCoverage, source_packet: packet, source_coverage: input.sourceCoverage };
    }
    const content = { schema_version: 2 as const, loop_id: input.loopId, task_kind: snapshot.task_kind,
      snapshot_digest: snapshot.digest, authorization_digest: snapshot.authorization_digest, task_scope_digest: snapshot.task_scope_digest,
      acceptance: [...input.acceptance], author_actor: input.authorActor, text: input.text, content_digest: sha256Hex(input.text),
      findings, project_fixed: false as const, review_policy: policy, analysis_basis: basis };
    const deliverable = validateSchema<AnalysisDeliverable>("analysis-deliverable", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
    if (!input.text.trim() || !input.authorActor.trim() || input.acceptance.some(value => !value.trim())) throw new LoopError("SCHEMA_INVALID", "Analysis deliverables require report text, identified author, and acceptance criteria.");
    const committed = await ledger.transact("ANALYSIS_DELIVERABLE", await ledger.cursor(), async () => {
      await verifySourceSnapshotInputs(input.workspace, snapshot);
      const root = join(layout.loopRoot, "reports");
      const path = join(root, `${deliverable.digest}.json`);
      const markdownPath = join(root, `${deliverable.digest}.md`);
      await assertControlPath(input.workspace, input.loopId, path); await assertControlPath(input.workspace, input.loopId, markdownPath);
      await mkdir(root, { recursive: true }); await atomicWriteJson(path, deliverable);
      await atomicWriteFile(markdownPath, Buffer.from(input.text)); return deliverable;
    });
    return committed.artifact;
  });
}
export async function readCurrentAnalysisDeliverable(workspace: string, loopId: LoopId): Promise<AnalysisDeliverable> {
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const transaction = view.transactions.filter(item => item.kind === "ANALYSIS_DELIVERABLE").at(-1);
  if (!transaction) throw new LoopError("HARNESS_REQUIRED", "A committed analysis deliverable is required.");
  const deliverable = validateSchema<AnalysisDeliverable>("analysis-deliverable", transaction.artifact);
  const { digest, ...content } = deliverable;
  if (sha256Hex(canonicalJsonBytes(content)) !== digest || sha256Hex(deliverable.text) !== deliverable.content_digest || deliverable.loop_id !== loopId) throw new LoopError("HARNESS_DRIFT", "Analysis deliverable binding is invalid.");
  const root = join(resolveLayout(workspace, loopId).loopRoot, "reports");
  const jsonPath = join(root, `${digest}.json`); const textPath = join(root, `${digest}.md`);
  await assertDedicatedPath(workspace, jsonPath); await assertDedicatedPath(workspace, textPath);
  const disk = JSON.parse(await readFile(jsonPath, "utf8"));
  if (sha256Hex(canonicalJsonBytes(disk)) !== sha256Hex(canonicalJsonBytes(deliverable)) || sha256Hex(await readFile(textPath)) !== deliverable.content_digest) throw new LoopError("HARNESS_DRIFT", "Captured deliverable projection changed.");
  return deliverable;
}
export async function assertAnalysisDeliverableCurrent(workspace: string, loopId: LoopId, expectedDigest?: Digest): Promise<AnalysisDeliverable> {
  const deliverable = await readCurrentAnalysisDeliverable(workspace, loopId);
  const snapshot = await assertSourceSnapshotCurrent(workspace, loopId, deliverable.snapshot_digest);
  if ((expectedDigest && expectedDigest !== deliverable.digest) || deliverable.authorization_digest !== snapshot.authorization_digest || deliverable.task_scope_digest !== snapshot.task_scope_digest || deliverable.task_kind !== snapshot.task_kind) throw new LoopError("HARNESS_DRIFT", "Analysis deliverable is stale for the current input or authority.");
  if (deliverable.schema_version !== 2 || !deliverable.review_policy || !deliverable.analysis_basis) throw new LoopError("AUTHORIZATION_REQUIRED", "Legacy analysis reports are readable but cannot authorize new review or finalization.");
  if (deliverable.analysis_basis.kind === "FULL") {
    const workflow = await readAnalysisWorkflow(workspace, loopId);
    if (!workflow || sha256Hex(canonicalJsonBytes(workflow)) !== deliverable.analysis_basis.workflow_digest
        || sha256Hex(canonicalJsonBytes(fullBasis(workflow, deliverable.analysis_basis.candidates, deliverable.findings))) !== sha256Hex(canonicalJsonBytes(deliverable.analysis_basis))) throw new LoopError("HARNESS_DRIFT", "Analysis report basis differs from the effective completed workflow.");
  } else {
    assertAnalysisSourcePacket(deliverable.analysis_basis.source_packet);
    if (sha256Hex(canonicalJsonBytes(await buildAnalysisSourcePacket(workspace, snapshot))) !== sha256Hex(canonicalJsonBytes(deliverable.analysis_basis.source_packet))) throw new LoopError("HARNESS_DRIFT", "COMPACT source packet changed.");
  }
  const project = await readProjectPolicy(resolveLayout(workspace, loopId));
  const escalation = await readAnalysisReviewEscalation(workspace, loopId);
  const effective = resolveAnalysisReviewPolicy({ taskKind: snapshot.task_kind, requested: deliverable.review_policy.inputs, findings: deliverable.findings,
    ...(project ? { projectRisk: project.risk_class } : {}), ...(escalation ? { escalation } : {}) });
  if (deliverable.review_policy.depth === "COMPACT" && effective.depth !== "COMPACT"
      || ["LOW", "MEDIUM", "HIGH"].indexOf(effective.risk) > ["LOW", "MEDIUM", "HIGH"].indexOf(deliverable.review_policy.risk)) throw new LoopError("HARNESS_REQUIRED", "Analysis report policy must be revised to the current FULL/risk requirements.");
  return deliverable;
}
export interface FinalizeAnalysisHandoffInput {
  workspace: string;
  loopId: LoopId;
  actorRole: string;
  deliverableDigest: Digest;
  reviewGateId: string;
  residualRisks?: readonly string[];
}
/** Finalizes report quality. OPEN project findings are preserved, never treated as fixes. */
export async function finalizeAnalysisHandoff(input: FinalizeAnalysisHandoffInput): Promise<AnalysisHandoff> {
  return withAuthorityCommit(input.workspace, input.loopId, {}, async () => {
    const grant = await checkAuthority(input.workspace, input.loopId);
    if (grant.task_kind === "IMPLEMENT" || grant.capabilities.source_write) throw new LoopError("AUTHORIZATION_REQUIRED", "Analysis finalization requires PLAN/REVIEW authority without source writes.");
    const layout = resolveLayout(input.workspace, input.loopId);
    const ledger = await openLedger(layout);
    const state = await ledger.snapshot();
    if (state.handoff_digest !== null || state.phase !== "FINALIZING" || state.status !== "ACTIVE") throw new LoopError("INVALID_TRANSITION", "Analysis finalization requires ACTIVE FINALIZING without a committed Handoff.");
    await assertAnalysisValidationEvidence(input.workspace, input.loopId);
    if (await readAnalysisWorkflow(input.workspace, input.loopId)) await aggregateAnalysis(input.workspace, input.loopId);
    const deliverable = await assertAnalysisDeliverableCurrent(input.workspace, input.loopId, input.deliverableDigest);
    const review = await assertJointReviewPassed({ workspace: input.workspace, loopId: input.loopId, gateId: input.reviewGateId,
      gate: "FINAL_DELIVERABLE", subjectDigest: reviewSubjectDigest(analysisReviewSubject(deliverable)), acceptance: deliverable.acceptance,
      minimumRisk: deliverable.review_policy!.risk });
    if (deliverable.author_actor !== input.actorRole || !review.implementerActors.includes(input.actorRole) || review.requiredReviewers.some(item => item.actor === input.actorRole)) throw new LoopError("AUTHORIZATION_REQUIRED", "Final report must identify its actual author and independent reviewers.");
    const sourceSnapshot = await assertSourceSnapshotCurrent(input.workspace, input.loopId, deliverable.snapshot_digest);
    const committed = await ledger.transact("HANDOFF", await ledger.cursor(), async () => {
      await verifySourceSnapshotInputs(input.workspace, sourceSnapshot);
      const live = await ledger.snapshot();
      const content = { schema_version: 2 as const, task_kind: deliverable.task_kind, loop_id: input.loopId,
        markdown_language: state.markdown_language, snapshot_digest: deliverable.snapshot_digest,
        authorization_digest: deliverable.authorization_digest, task_scope_digest: deliverable.task_scope_digest,
        deliverable_digest: deliverable.digest, acceptance: [...deliverable.acceptance], review_round_digest: review.digest,
        review_verdict: "PASS" as const, project_fixed: false as const, findings: deliverable.findings,
        residual_risks: [...(input.residualRisks ?? [])], finalize_event_sequence: live.last_event_sequence + 2 };
      const handoff = validateSchema<AnalysisHandoff>("handoff", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
      await assertControlPath(input.workspace, input.loopId, layout.handoffJson); await atomicWriteJson(layout.handoffJson, handoff); return handoff;
    });
    await ledger.transition("HANDOFF_READY", "COMPLETE", await ledger.cursor());
    return committed.artifact;
  });
}
export async function verifyAnalysisHandoffFreshness(workspace: string, handoff: AnalysisHandoff): Promise<void> {
  try {
    const view = await readCommittedLedger(resolveLayout(workspace, handoff.loop_id));
    const { digest, ...content } = handoff;
    if (sha256Hex(canonicalJsonBytes(content)) !== digest || view.snapshot.handoff_digest !== digest || !view.transactions.some(item => item.kind === "HANDOFF" && (item.artifact as { digest?: Digest }).digest === digest)) throw new LoopError("STALE_HANDOFF", "Handoff is not the committed immutable result.");
    const path = resolveLayout(workspace, handoff.loop_id).handoffJson;
    await assertDedicatedPath(workspace, path);
    if (sha256Hex(canonicalJsonBytes(JSON.parse(await readFile(path, "utf8")))) !== sha256Hex(canonicalJsonBytes(handoff))) throw new LoopError("STALE_HANDOFF", "Handoff projection changed.");
    const { readCompletedSource } = await import("./knowledge-sources.js");
    const historical = await readCompletedSource(workspace, handoff.loop_id);
    if (historical.digest !== handoff.digest) throw new LoopError("STALE_HANDOFF", "Handoff historical review/evidence binding changed.");
    const deliverable = await assertAnalysisDeliverableCurrent(workspace, handoff.loop_id, handoff.deliverable_digest);
    if (handoff.snapshot_digest !== deliverable.snapshot_digest || handoff.authorization_digest !== deliverable.authorization_digest || handoff.task_scope_digest !== deliverable.task_scope_digest) throw new LoopError("STALE_HANDOFF", "Handoff input binding is stale.");
  } catch (error) { if (error instanceof LoopError && error.code === "STALE_HANDOFF") throw error; throw new LoopError("STALE_HANDOFF", "Analysis input or report changed after Handoff.", { cause: error instanceof Error ? error.message : String(error) }); }
}
