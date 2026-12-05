import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AnalysisAttempt, AnalysisPayload, AnalysisReceipt } from "../../src/contracts/analysis-workflow.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { closeoutLoop } from "../../src/core/closeout.js";
import { captureLoopEvidence, runLoopEvidence } from "../../src/core/evidence.js";
import { writeCheckpoint } from "../../src/core/handoff.js";
import { createAnalysisReceipt, commitAnalysisReceipt, readAnalysisWorkflow, registerAnalysisItems, reserveNextAnalysis, startAnalysisAttempt } from "../../src/core/analysis-workflow.js";
import { reserveChildSlot, prepareChildSpawn, startChildSlot } from "../../src/core/child-slots.js";
import { spawnManagedProcess } from "../../src/core/managed-process.js";
import { analysisEvidenceFixture, bindAnalysisPayload } from "../helpers/analysis-evidence.js";

async function completeAttempt(root: string, attempt: AnalysisAttempt, result: AnalysisPayload, dependency: AnalysisReceipt | null = null) {
  result = bindAnalysisPayload(result, attempt.source_packet!);
  const output = join(root, "model-output", attempt.request_id); await mkdir(output, { recursive: true });
  const slot = await reserveChildSlot({ workspace: root, loopId: attempt.loop_id, requestId: attempt.request_id, purpose: "analysis" });
  await startAnalysisAttempt({ workspace: root, identity: attempt, outputRoot: output, slot });
  const identity = { loop_id: attempt.loop_id, work_item_id: attempt.work_item_id, stage: attempt.stage, attempt: attempt.attempt, request_id: attempt.request_id, fence: attempt.fence };
  const rawEvents = Buffer.from('{"type":"fixture-process"}\n');
  const session = Buffer.from(JSON.stringify({ identity, process_succeeded: true, timed_out: false, exit_code: 0, signal: null, stream_error: null }));
  const proof = createAnalysisReceipt(attempt, { result, processSucceeded: true, rawEvents, session }, dependency);
  await Promise.all([writeFile(join(output, "events.jsonl"), rawEvents), writeFile(join(output, "session.json"), session),
    writeFile(join(output, "result.txt"), JSON.stringify(result)), writeFile(join(output, "receipt.json"), JSON.stringify(proof))]);
  await prepareChildSpawn(root, slot);
  const process = await spawnManagedProcess(globalThis.process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{},100))"], { cwd: root });
  const namespace = await process.proof;
  await startChildSlot(root, slot, { pid: process.child.pid!, processGroup: true, namespaceInitPid: namespace.namespaceInitPid });
  const ended = new Promise<void>(resolve => process.child.once("close", () => resolve())); process.child.stdin.end(); await ended;
  return commitAnalysisReceipt({ workspace: root, identity: attempt });
}

test("blocked analysis recap freezes failed commands, observations and unverified work at its selected checkpoint", async t => {
  const { root, layout, ledger, snapshot, request } = await analysisEvidenceFixture(t, "REVIEW");
  for (const attempt of [1, 2]) {
    const record = await runLoopEvidence(root, { ...request, evidence_id: `E-FAIL-${attempt}`, attempt, args: ["-e", "process.stderr.write('真实失败');process.exit(7)"] });
    assert.equal(record.result, "FAIL");
    await captureLoopEvidence(root, { loop_id: request.loop_id, evidence_id: `E-OBS-${attempt}`, work_item_id: "inspect", attempt,
      actor_role: "analyst", expected_snapshot_digest: snapshot.digest, summary: "仅观察源文件，未执行验证", source_paths: ["subject.txt"] });
  }
  await registerAnalysisItems({ workspace: root, loopId: request.loop_id, items: ["inspect", "find-only"].map(id => ({ id, objective: "Check source claims", required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW" })) });
  const found: AnalysisPayload = { summary: "A source claim was found.", findings: [{ id: "F-1", severity: "HIGH", statement: "An unresolved source issue exists.", evidence: ["subject.txt:1"] }], verdict: "FINDINGS" };
  const finding = await completeAttempt(root, (await reserveNextAnalysis({ workspace: root, loopId: request.loop_id, actor: "finder" }))!, found);
  const verify = (await reserveNextAnalysis({ workspace: root, loopId: request.loop_id, actor: "verifier" }))!;
  await completeAttempt(root, verify, { ...found, verdict: "UNVERIFIED", checks: [{ finding_id: "F-1", outcome: "INSUFFICIENT", reason: "Runtime evidence is unavailable.", evidence: ["subject.txt:1"] }] }, finding.result);
  const foundOnly = await completeAttempt(root, (await reserveNextAnalysis({ workspace: root, loopId: request.loop_id, actor: "finder" }))!, found);
  const workflow = (await readAnalysisWorkflow(root, request.loop_id))!;
  const checkpoint = await writeCheckpoint({ workspace: root, loopId: request.loop_id, sourceHeadSha: "UNAVAILABLE", status: "BLOCKED",
    blocker: "两次命令失败，运行证据不足。", resumeEntry: "补齐运行环境后继续独立验证。" });
  assert.deepEqual(checkpoint.completed_work_item_ids, []);
  assert.equal(checkpoint.analysis_context?.workflow_digest, sha256Hex(canonicalJsonBytes(workflow)));
  const frozen = await readFile(join(layout.checkpointsRoot, `${checkpoint.sequence}.json`));
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  await captureLoopEvidence(root, { loop_id: request.loop_id, evidence_id: "E-FUTURE", work_item_id: "inspect", attempt: 3,
    actor_role: "analyst", summary: "A later observation", source_paths: ["subject.txt"] });
  const retry = (await reserveNextAnalysis({ workspace: root, loopId: request.loop_id, actor: "verifier" }))!;
  assert.equal(retry.work_item_id, "find-only");
  await completeAttempt(root, retry, { ...found, verdict: "ADJUDICATED", checks: [{ finding_id: "F-1", outcome: "SUPPORTED", reason: "Source scope is supported.", evidence: ["subject.txt:1"] }] }, foundOnly.result);
  const recap = await closeoutLoop(root, { loop_id: request.loop_id, source_kind: "CHECKPOINT", source_digest: checkpoint.digest });
  assert.equal(recap.source_snapshot_digest, snapshot.digest);
  assert.equal(recap.source_state, "BLOCKED"); assert.equal(recap.proposal_outcome, "NOT_COMPLETED");
  assert.deepEqual(recap.proposal_ids, []); assert.deepEqual(recap.completed_work_items, []);
  assert.deepEqual(recap.verification.map(record => [record.evidence_id, record.result]), [["E-FAIL-1", "FAIL"], ["E-FAIL-2", "FAIL"], ["E-OBS-1", "OBSERVED"], ["E-OBS-2", "OBSERVED"]]);
  assert.ok(recap.remaining.some(item => item.includes("INSUFFICIENT") || item.includes("Runtime evidence")));
  assert.ok(recap.remaining.some(item => item.includes("find-only")));
  assert.ok(recap.remaining.some(item => item.includes("Completion gate")));
  assert.ok(recap.remaining.includes(checkpoint.blocker!));
  assert.deepEqual(await readFile(join(layout.checkpointsRoot, `${checkpoint.sequence}.json`)), frozen);
});
