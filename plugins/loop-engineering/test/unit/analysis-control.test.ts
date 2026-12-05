import assert from "node:assert/strict";
import { readFile, readdir, stat, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import type { AnalysisHandoff } from "../../src/contracts/analysis.js";
import type { AnalysisValidationBinding, AnalysisValidationPlan } from "../../src/contracts/analysis-validation.js";
import type { ReviewResponse } from "../../src/contracts/review.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { finishAnalysis, inspectAnalysisContext } from "../../src/core/analysis-control.js";
import { analysisReviewSubject, captureAnalysisDeliverable } from "../../src/core/analysis-deliverable.js";
import { buildAnalysisSourcePacket } from "../../src/core/analysis-packet.js";
import { assertAnalysisReadiness, canonicalAnalysisValidationPlan, readAnalysisValidation, registerAnalysisValidation } from "../../src/core/analysis-validation.js";
import { registerAnalysisItems } from "../../src/core/analysis-workflow.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { childSlotStatePath, prepareChildSpawn, reserveChildSlot } from "../../src/core/child-slots.js";
import { inspectCloseout } from "../../src/core/closeout.js";
import { readCommittedLedger } from "../../src/core/ledger.js";
import { recordReviewRound, reviewSubjectDigest } from "../../src/core/review-rounds.js";
import { unavailableValidationEnvironment } from "../../src/core/validation-environment.js";
import { analysisEvidenceFixture } from "../helpers/analysis-evidence.js";

async function controlTree(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }); const tree: Record<string, string> = {};
  for (const entry of entries) if (entry.isFile()) { const path = join(entry.parentPath, entry.name); tree[path] = `${(await stat(path)).mtimeMs}:${sha256Hex(await readFile(path))}`; }
  return tree;
}

const hash = (value: unknown) => sha256Hex(canonicalJsonBytes(value));
const environment: AnalysisValidationPlan["environment"] = { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++",
  requirements: { cmake_packages: [], pkg_config_packages: [], python_modules: [] }, runtime_probe: "build-only" };
const plan: AnalysisValidationPlan = { schema_version: 1, environment, recipe: { argv: ["/usr/bin/bash", "-c", "true"], cwd: "/source", timeout_ms: 5000 }, required_evidence: [{ evidence_id: "E-DYNAMIC" }] };

test("analysis inspect is read-only and blocked finish preserves one checkpoint and repairs recap Markdown", async t => {
  const { root, layout, request } = await analysisEvidenceFixture(t);
  const events = await readFile(layout.eventsJsonl); const tree = await controlTree(layout.stateRoot);
  const context = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(context.phase, "ANALYZING"); assert.equal("metrics" in context, false);
  assert.deepEqual(await readFile(layout.eventsJsonl), events); assert.deepEqual(await controlTree(layout.stateRoot), tree);
  const input = { workspace: root, loopId: request.loop_id, outcome: "BLOCKED" as const, reason: "Required runtime evidence is unavailable.", resume_entry: "Supply environment readiness before independent verification." };
  const first = await finishAnalysis(input);
  const frozen = await readFile(first.source_path); const after = await readFile(layout.eventsJsonl);
  await rm(first.recap_path);
  assert.equal((await inspectCloseout(root, request.loop_id)).state, "PENDING");
  const repeated = await finishAnalysis(input);
  assert.equal(repeated.source_digest, first.source_digest); assert.equal(repeated.recap_digest, first.recap_digest);
  assert.deepEqual(await readFile(first.source_path), frozen); assert.deepEqual(await readFile(layout.eventsJsonl), after);
  assert.equal((await inspectCloseout(root, request.loop_id)).state, "COMPLETE");
  assert.equal((await readCommittedLedger(layout)).transactions.filter(entry => entry.kind === "CHECKPOINT").length, 1);
  await assert.rejects(finishAnalysis({ ...input, reason: "Changed blocker" }), /immutable/);
});

async function reviewedFixture(t: Parameters<typeof analysisEvidenceFixture>[0], verdict: "APPROVE" | "REVISE" = "APPROVE") {
  const fixture = await analysisEvidenceFixture(t);
  const { root, snapshot, ledger, request } = fixture;
  const packet = await buildAnalysisSourcePacket(root, snapshot);
  const sourceCoverage = { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE" as const, counterexample_search: "Inspected the complete fixture source for contradictory claims." };
  const scopeCoverage = [{ scope: "subject.txt", evidence: ["subject.txt:1"] }];
  const report = await captureAnalysisDeliverable({ workspace: root, loopId: request.loop_id, snapshotDigest: snapshot.digest, authorActor: "fixture-author",
    acceptance: ["Preserve the source-only conclusion."], text: "The fixture source remains unchanged; no implementation claim is made.", findings: [],
    reviewPolicy: { requested_depth: "AUTO", risk: "LOW", difficulty: "ordinary", cross_module: false, evidence_conflicts: false }, scopeCoverage, sourceCoverage });
  await ledger.transition("REVIEWING", "ACTIVE", await ledger.cursor());
  const subject = analysisReviewSubject(report);
  const response: ReviewResponse = { actor: "fixture-reviewer", role: "CORRECTNESS_CONSTRAINTS", subjectDigest: reviewSubjectDigest(subject), verdict, findings: [], evidenceIds: [], findingChecks: [], scopeCoverage, sourceCoverage };
  const sessionId = "synthetic-controller-test-session"; const bytes = canonicalJsonBytes({ ...response, sessionId }); const path = join(root, "synthetic-review.json"); await writeFile(path, bytes);
  const review = await recordReviewRound({ workspace: root, loopId: request.loop_id, gateId: "report-final", gate: "FINAL_DELIVERABLE", subject, risk: "LOW",
    implementerActors: ["fixture-author"], requiredReviewers: [{ actor: response.actor, role: response.role }], responses: [{ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } }] });
  return { ...fixture, report, review };
}

test("analysis finish consumes an existing review exactly once without additional attempts", async t => {
  const { root, layout, request, review, report } = await reviewedFixture(t);
  const result = await finishAnalysis({ workspace: root, loopId: request.loop_id });
  assert.equal(result.status, "COMPLETE"); assert.equal(result.source_kind, "HANDOFF");
  const before = await readFile(layout.eventsJsonl);
  await rm(result.recap_path);
  const again = await finishAnalysis({ workspace: root, loopId: request.loop_id });
  assert.equal(again.source_digest, result.source_digest); assert.equal(again.recap_digest, result.recap_digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
  const view = await readCommittedLedger(layout); const handoff = view.transactions.find(entry => entry.kind === "HANDOFF")!.artifact as AnalysisHandoff;
  assert.equal(handoff.review_round_digest, review.digest); assert.equal(handoff.deliverable_digest, report.digest);
  assert.equal(view.transactions.filter(entry => entry.kind === "HANDOFF").length, 1);
  assert.equal(view.transactions.filter(entry => entry.kind === "ANALYSIS_WORKFLOW").length, 0);
});

test("analysis finish recovers committed Handoff before COMPLETE without replacing immutable records", async t => {
  const { root, layout, ledger, snapshot, request, report, review } = await reviewedFixture(t);
  await ledger.transition("FINALIZING", "ACTIVE", await ledger.cursor());
  const preCommitSnapshot = await readFile(layout.loopJson);
  const committed = await ledger.transact("HANDOFF", await ledger.cursor(), async () => {
    const live = await ledger.snapshot();
    const content = { schema_version: 2 as const, task_kind: snapshot.task_kind, loop_id: request.loop_id, markdown_language: live.markdown_language,
      snapshot_digest: snapshot.digest, authorization_digest: snapshot.authorization_digest, task_scope_digest: snapshot.task_scope_digest,
      deliverable_digest: report.digest, acceptance: report.acceptance, review_round_digest: review.digest, review_verdict: "PASS" as const,
      project_fixed: false as const, findings: [], residual_risks: [], finalize_event_sequence: live.last_event_sequence + 2 };
    const handoff = { ...content, digest: hash(content) }; await writeFile(layout.handoffJson, canonicalJsonBytes(handoff)); return handoff;
  });
  const handoffBytes = await readFile(layout.handoffJson); const reportBytes = await readFile(join(layout.loopRoot, "reports", `${report.digest}.json`));
  const publishedSnapshot = await readFile(layout.loopJson);
  await writeFile(layout.loopJson, preCommitSnapshot);
  const staleTree = await controlTree(layout.stateRoot);
  await assert.rejects(inspectAnalysisContext(root, request.loop_id), /loopctl reconcile/);
  await assert.rejects(finishAnalysis({ workspace: root, loopId: request.loop_id }), /loopctl reconcile/);
  assert.deepEqual(await controlTree(layout.stateRoot), staleTree);
  await ledger.recover();
  assert.deepEqual(await readFile(layout.loopJson), publishedSnapshot);
  const beforeRecovery = await readFile(layout.eventsJsonl);
  const sourceBytes = await readFile(join(root, "subject.txt"));
  await writeFile(join(root, "subject.txt"), "Source changed after the committed Handoff.");
  await assert.rejects(finishAnalysis({ workspace: root, loopId: request.loop_id }));
  assert.deepEqual(await readFile(layout.eventsJsonl), beforeRecovery);
  await writeFile(join(root, "subject.txt"), sourceBytes);
  await writeFile(layout.handoffJson, "{}");
  await assert.rejects(finishAnalysis({ workspace: root, loopId: request.loop_id }), /projection changed/);
  assert.deepEqual(await readFile(layout.eventsJsonl), beforeRecovery);
  await writeFile(layout.handoffJson, handoffBytes);
  const result = await finishAnalysis({ workspace: root, loopId: request.loop_id });
  assert.equal(result.source_digest, committed.artifact.digest); assert.equal(result.status, "COMPLETE");
  assert.deepEqual(await readFile(layout.handoffJson), handoffBytes); assert.deepEqual(await readFile(join(layout.loopRoot, "reports", `${report.digest}.json`)), reportBytes);
  assert.equal((await readCommittedLedger(layout)).transactions.filter(entry => entry.kind === "HANDOFF").length, 1);
});

test("required NOT_READY is retained and prevents analysis registration without consuming attempts", async t => {
  const { root, layout, snapshot, ledger, request } = await analysisEvidenceFixture(t);
  const normalized = canonicalAnalysisValidationPlan(plan);
  assert.equal(normalized.required_evidence[0]!.outcome, "EXECUTED");
  const { digest: _unavailableDigest, ...unavailable } = unavailableValidationEnvironment(environment, new Error("Synthetic missing ROS dependency"));
  const receiptContent = { ...unavailable, failure_stage: "TOOLS" as const, probes: [{ stage: "TOOLS" as const, argv: ["/usr/bin/bash"], exit_code: 1, exit_signal: null, termination_path: "EXITED", stdout: "Synthetic raw probe stdout", stderr: "Synthetic raw probe stderr" }] };
  const readiness = { ...receiptContent, digest: hash(receiptContent) };
  const content = { schema_version: 1 as const, loop_id: request.loop_id, snapshot_digest: snapshot.digest, authorization_digest: snapshot.authorization_digest,
    task_scope_digest: snapshot.task_scope_digest, plan_digest: hash(normalized), plan: normalized, resolved: null, readiness };
  const binding: AnalysisValidationBinding = { ...content, digest: hash(content) };
  await ledger.transact("ANALYSIS_VALIDATION", await ledger.cursor(), async () => binding);
  const frozen = await readFile(layout.eventsJsonl);
  await assert.rejects(assertAnalysisReadiness(root, request.loop_id), /NOT_READY/);
  await assert.rejects(registerAnalysisItems({ workspace: root, loopId: request.loop_id, items: [{ id: "inspect", objective: "Inspect the source", required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW" }] }), /NOT_READY/);
  assert.equal((await readAnalysisValidation(root, request.loop_id))!.digest, binding.digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), frozen);
  const context = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(context.next_action.action, "CHECKPOINT_BLOCKED");
  const probe = context.validation!.readiness.probes[0]!;
  assert.deepEqual(Object.keys(probe).sort(), ["exit_code", "exit_signal", "stage", "termination_path"]);
  assert.equal("resolved" in context.validation!, false);
  assert.equal((await readAnalysisValidation(root, request.loop_id))!.readiness.probes[0]!.stdout, "Synthetic raw probe stdout");
  assert.equal((await registerAnalysisValidation({ workspace: root, loopId: request.loop_id, plan })).digest, binding.digest);
  await assert.rejects(registerAnalysisValidation({ workspace: root, loopId: request.loop_id, plan: { ...plan, required_evidence: [{ evidence_id: "E-DYNAMIC", outcome: "PASS" }] } }), /cannot be changed/);
});

test("declared dynamic evidence accepts actual failure for EXECUTED but rejects static and NOT_RUN downgrade", async () => {
  const { assertAnalysisValidationRecord } = await import("../../src/core/analysis-validation.js");
  const normalized = canonicalAnalysisValidationPlan(plan);
  // Synthetic unit contract values: these do not claim successful ROS execution.
  const readiness = { ...unavailableValidationEnvironment(environment, new Error("fixture")), status: "READY" as const };
  const binding = { snapshot_digest: sha256Hex("source"), authorization_digest: sha256Hex("authority"), task_scope_digest: sha256Hex("scope"), plan: normalized, readiness } as AnalysisValidationBinding;
  const record = { kind: "COMMAND", result: "FAIL", snapshot_digest: binding.snapshot_digest, authorization_digest: binding.authorization_digest,
    task_scope_digest: binding.task_scope_digest, argv: normalized.recipe.argv, cwd: normalized.recipe.cwd, timeout_ms: normalized.recipe.timeout_ms,
    validation_environment: readiness } as import("../../src/contracts/harness.js").CommandEvidenceRecord;
  const requirement = normalized.required_evidence[0]!;
  assert.doesNotThrow(() => assertAnalysisValidationRecord(binding, requirement, record));
  assert.throws(() => assertAnalysisValidationRecord(binding, { ...requirement, outcome: "PASS" }, record), /actual PASS/);
  assert.throws(() => assertAnalysisValidationRecord(binding, requirement, { ...record, result: "NOT_RUN" }), /actual EXECUTED/);
  assert.throws(() => assertAnalysisValidationRecord(binding, requirement, { ...record, kind: "OBSERVATION", result: "OBSERVED" } as unknown as import("../../src/contracts/harness.js").ObservationEvidenceRecord), /actual EXECUTED/);
  assert.throws(() => assertAnalysisValidationRecord(binding, requirement, { ...record, argv: ["/usr/bin/true"] }), /command recipe/);
  assert.throws(() => assertAnalysisValidationRecord(binding, requirement, { ...record, validation_environment: { ...readiness, environment_digest: sha256Hex("changed") } }), /command recipe/);
});

test("finish never reports final reply readiness for an unpersisted session-only recap", async t => {
  const { root, layout, request } = await reviewedFixture(t);
  await assert.rejects(finishAnalysis({ workspace: root, loopId: request.loop_id, prompt: "read-only recap" }), /persistent recap is pending/);
  const view = await readCommittedLedger(layout);
  assert.equal(view.snapshot.status, "COMPLETE"); assert.equal(view.transactions.filter(entry => entry.kind === "HANDOFF").length, 1);
  assert.equal((await inspectCloseout(root, request.loop_id)).state, "PENDING");
  const events = await readFile(layout.eventsJsonl);
  const finished = await finishAnalysis({ workspace: root, loopId: request.loop_id });
  assert.equal(finished.final_reply_ready, true); assert.equal((await inspectCloseout(root, request.loop_id)).state, "COMPLETE");
  assert.deepEqual(await readFile(layout.eventsJsonl), events);
});

test("unsupported validation cwd and executable spellings fail before immutable plan commitment", async t => {
  const { root, layout, request } = await analysisEvidenceFixture(t);
  const before = await readFile(layout.eventsJsonl);
  for (const recipe of [
    { ...plan.recipe, cwd: "/source/subdir" },
    { ...plan.recipe, argv: ["bash", "-c", "true"] },
    { ...plan.recipe, argv: ["/bin/bash", "-c", "true"] },
    { ...plan.recipe, argv: ["/usr/bin/../bin/bash", "-c", "true"] },
    { ...plan.recipe, argv: ["/usr/bin/loop_missing_control_executable_987654321"] },
  ]) {
    await assert.rejects(registerAnalysisValidation({ workspace: root, loopId: request.loop_id, plan: { ...plan, recipe } }), /Validation/);
    assert.deepEqual(await readFile(layout.eventsJsonl), before);
  }
  assert.equal(await readAnalysisValidation(root, request.loop_id), null);
});

test("context directs report revision after round one and blocking closeout after nonconvergent round two", async t => {
  const { root, request, review } = await reviewedFixture(t, "REVISE");
  const first = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(first.next_action.action, "REVISE_REPORT"); assert.equal(first.next_action.command, "loopctl transition");
  assert.ok(first.next_action.required_fields.includes("to=ANALYZING"));
  const { receipt: _priorReceipt, ...response } = review.responses[0]!;
  const sessionId = "synthetic-second-revision-session"; const bytes = canonicalJsonBytes({ ...response, sessionId }); const path = join(root, "synthetic-review-2.json"); await writeFile(path, bytes);
  await recordReviewRound({ workspace: root, loopId: request.loop_id, gateId: review.gateId, gate: review.gate, subject: review.subject, risk: review.risk,
    implementerActors: review.implementerActors, requiredReviewers: review.requiredReviewers, responses: [{ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } }] });
  const second = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(second.next_action.action, "CHECKPOINT_BLOCKED"); assert.equal(second.next_action.command, "loopctl analysis-finish");
});

for (const outcome of ["BLOCKED", "PAUSED"] as const) test(`context does not reuse a historical ${outcome} recap as readiness after explicit resume`, async t => {
  const { root, ledger, request } = await analysisEvidenceFixture(t);
  const finished = await finishAnalysis({ workspace: root, loopId: request.loop_id, outcome, reason: "Await an explicitly authorized continuation.", resume_entry: "Resume the existing analysis when the prerequisite is supplied." });
  const stopped = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(stopped.final_reply_ready, true); assert.equal(stopped.closeout.current_boundary, true);
  const checkpoint = await readFile(finished.source_path); const recap = await readFile(finished.recap_path); const recapMtime = (await stat(finished.recap_path)).mtimeMs;
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  const resumed = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(resumed.status, "ACTIVE"); assert.equal(resumed.final_reply_ready, false);
  assert.equal(resumed.next_action.action, "CAPTURE_REPORT"); assert.equal(resumed.closeout.state, "COMPLETE"); assert.equal(resumed.closeout.current_boundary, false);
  assert.equal(resumed.closeout.source_digest, finished.source_digest);
  assert.deepEqual(await readFile(finished.source_path), checkpoint); assert.deepEqual(await readFile(finished.recap_path), recap);
  assert.equal((await stat(finished.recap_path)).mtimeMs, recapMtime);
});

test("context never signals final reply readiness with live or unknown child slots", async t => {
  const { root, request } = await analysisEvidenceFixture(t);
  const finished = await finishAnalysis({ workspace: root, loopId: request.loop_id, outcome: "BLOCKED", reason: "Await a prerequisite.", resume_entry: "Resume after prerequisite validation." });
  const pool = await childSlotStatePath(root); t.after(() => rm(dirname(pool), { recursive: true, force: true }));
  const slot = await reserveChildSlot({ workspace: root, loopId: request.loop_id, requestId: "synthetic-readiness-blocker", purpose: "analysis" });
  const live = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(live.child_slots[0]!.process_state, "ALIVE"); assert.equal(live.final_reply_ready, false); assert.equal(live.next_action.action, "WAIT_FOR_CHILDREN");
  await prepareChildSpawn(root, slot);
  const unknown = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(unknown.child_slots[0]!.process_state, "UNKNOWN"); assert.equal(unknown.final_reply_ready, false); assert.equal(unknown.next_action.action, "WAIT_FOR_CHILDREN");
  assert.equal(unknown.closeout.source_digest, finished.source_digest); assert.equal(unknown.closeout.state, "COMPLETE");
});

for (const outcome of ["BLOCKED", "PAUSED"] as const) for (const newReport of [false, true]) test(`a resumed ${outcome} boundary needs a new checkpoint${newReport ? " covering the new report" : " even without new analysis"}`, async t => {
  const { root, layout, ledger, snapshot, request } = await analysisEvidenceFixture(t);
  const input = { workspace: root, loopId: request.loop_id, outcome, reason: "First stop.", resume_entry: "Resume when the first prerequisite is available." };
  const first = await finishAnalysis(input);
  const oldCheckpoint = await readFile(first.source_path); const oldRecap = await readFile(first.recap_path); const oldMtime = (await stat(first.recap_path)).mtimeMs;
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  let reportDigest = null;
  if (newReport) {
    const packet = await buildAnalysisSourcePacket(root, snapshot);
    const report = await captureAnalysisDeliverable({ workspace: root, loopId: request.loop_id, snapshotDigest: snapshot.digest, authorActor: "fixture-author",
      acceptance: ["Preserve the new source observation."], text: "New analysis after the first stop inspected all original source bytes.", findings: [],
      reviewPolicy: { requested_depth: "AUTO", risk: "LOW", difficulty: "ordinary", cross_module: false, evidence_conflicts: false },
      scopeCoverage: [{ scope: "subject.txt", evidence: ["subject.txt:1"] }],
      sourceCoverage: { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Checked every source byte for contradictory observations." } });
    reportDigest = report.digest;
  }
  await ledger.transition("ANALYZING", outcome, await ledger.cursor());
  const before = await readFile(layout.eventsJsonl);
  const context = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(context.final_reply_ready, false); assert.equal(context.closeout.current_boundary, false);
  assert.equal(context.closeout.source_digest, first.source_digest); assert.equal(context.next_action.action, `CHECKPOINT_${outcome}`);
  assert.ok(context.next_action.required_fields.includes("request.reason")); assert.ok(context.next_action.required_fields.includes("request.resume_entry"));
  await assert.rejects(finishAnalysis({ workspace: root, loopId: request.loop_id }), /reason and resume_entry/);
  await assert.rejects(finishAnalysis({ ...input, outcome: outcome === "BLOCKED" ? "PAUSED" : "BLOCKED" }), /explicit resume/);
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
  const secondInput = { ...input, reason: "Second stop with current analysis.", resume_entry: "Resume after the current prerequisite is supplied." };
  const second = await finishAnalysis(secondInput);
  assert.notEqual(second.source_digest, first.source_digest); assert.notEqual(second.recap_digest, first.recap_digest);
  const checkpoint = JSON.parse(await readFile(second.source_path, "utf8"));
  assert.equal(checkpoint.sequence, 2); assert.equal(checkpoint.analysis_context.deliverable_digest, reportDigest);
  assert.equal(second.status, outcome); assert.equal(second.final_reply_ready, true);
  const after = await readFile(layout.eventsJsonl);
  const repeated = await finishAnalysis(secondInput); const implicitRepeat = await finishAnalysis({ workspace: root, loopId: request.loop_id });
  assert.equal(repeated.source_digest, second.source_digest); assert.equal(repeated.recap_digest, second.recap_digest);
  assert.equal(implicitRepeat.source_digest, second.source_digest); assert.deepEqual(await readFile(layout.eventsJsonl), after);
  const stopped = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(stopped.final_reply_ready, true); assert.equal(stopped.closeout.current_boundary, true); assert.equal(stopped.next_action.action, "RESPOND");
  assert.equal((await readCommittedLedger(layout)).transactions.filter(entry => entry.kind === "CHECKPOINT").length, 2);
  assert.deepEqual(await readFile(first.source_path), oldCheckpoint); assert.deepEqual(await readFile(first.recap_path), oldRecap);
  assert.equal((await stat(first.recap_path)).mtimeMs, oldMtime);
});

for (const outcome of ["BLOCKED", "PAUSED"] as const) test(`new committed analysis invalidates ${outcome} checkpoint readiness without a status transition`, async t => {
  const { root, layout, request } = await analysisEvidenceFixture(t);
  const input = { workspace: root, loopId: request.loop_id, outcome, reason: "Analysis requires further inspection.", resume_entry: "Continue inspection after the prerequisite is supplied." };
  const first = await finishAnalysis(input);
  const workflow = await registerAnalysisItems({ workspace: root, loopId: request.loop_id,
    items: [{ id: "new-inspection", objective: "Inspect newly registered scope.", required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW" }] });
  const view = await readCommittedLedger(layout);
  assert.equal(view.transactions.at(-1)!.kind, "ANALYSIS_WORKFLOW"); assert.equal(view.snapshot.status, outcome);
  const context = await inspectAnalysisContext(root, request.loop_id);
  assert.equal(context.final_reply_ready, false); assert.equal(context.closeout.current_boundary, false); assert.equal(context.next_action.action, `CHECKPOINT_${outcome}`);
  const second = await finishAnalysis(input);
  assert.notEqual(second.source_digest, first.source_digest);
  const checkpoint = JSON.parse(await readFile(second.source_path, "utf8"));
  assert.equal(checkpoint.analysis_context.workflow_digest, hash(workflow));
  assert.equal((await inspectAnalysisContext(root, request.loop_id)).final_reply_ready, true);
});
