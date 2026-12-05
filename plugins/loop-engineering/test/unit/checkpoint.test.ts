import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256Hex } from "../../src/contracts/domain.js";
import type { Checkpoint } from "../../src/contracts/release.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { captureAnalysisDeliverable } from "../../src/core/analysis-deliverable.js";
import { commitSyntheticFullWorkflow } from "../helpers/analysis-report.js";
import { writeCheckpoint } from "../../src/core/handoff.js";
import { initializeLoop } from "../../src/core/initialization.js";
import { checkpointFacts, readCommittedLedger, type CommittedLedgerView } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { captureSourceSnapshot } from "../../src/core/subject-snapshot.js";

async function fixture(t: TestContext, kind: "PLAN" | "REVIEW" | "IMPLEMENT" = "IMPLEMENT") {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const loopId = parseLoopId("checkpoint-test");
  const { ledger } = await initializeLoop({ workspace: root, loopId, task: "Checkpoint transaction", request: { prompt: `$loop-engineering ${kind.toLowerCase()} checkpoint transaction` } });
  const layout = resolveLayout(root, loopId);
  return { root, loopId, ledger, layout };
}
function sealed(value: Record<string, unknown>): Checkpoint {
  const { digest: _old, ...content } = value;
  return { ...content, digest: sha256Hex(canonicalJsonBytes(content)) } as unknown as Checkpoint;
}
function proposed(loopId: string): Checkpoint {
  return sealed({ schema_version: 1, loop_id: loopId, sequence: 1, phase: "NEW", status: "PAUSED", source_head_sha: "UNAVAILABLE", completed_work_item_ids: [], evidence_ids: [], blocker: "等待输入", resume_entry: "补充输入后继续。", analysis_context: null });
}

for (const kind of ["PLAN", "REVIEW"] as const) for (const status of ["PAUSED", "BLOCKED"] as const) {
  test(`${kind} ANALYZING ${status} commits Chinese checkpoint and status in one transaction`, async t => {
    const { root, loopId, ledger, layout } = await fixture(t, kind);
    for (const phase of ["ORIENTING", "CONTRACTED", "ANALYZING"] as const) await ledger.transition(phase, "ACTIVE", await ledger.cursor());
    const before = await ledger.cursor();
    const checkpoint = await writeCheckpoint({ workspace: root, loopId, sourceHeadSha: "UNAVAILABLE", blocker: "尚缺独立验证证据", resumeEntry: "保留当前输入，取得验证证据后继续。", status });
    const view = await readCommittedLedger(layout);
    assert.deepEqual([view.snapshot.phase, view.snapshot.status, view.cursor.sequence], ["ANALYZING", status, before.sequence + 2]);
    assert.deepEqual(checkpoint.analysis_context, { snapshot_digest: null, workflow_digest: null, deliverable_digest: null });
    assert.deepEqual(JSON.parse(await readFile(join(layout.checkpointsRoot, "1.json"), "utf8")), checkpoint);
    assert.equal(view.transactions.at(-1)?.kind, "CHECKPOINT");
  });
}

test("checkpoint admission failures leave events, snapshot, artifacts and publications unchanged", async t => {
  const { loopId, ledger, layout } = await fixture(t);
  const cursor = await ledger.cursor();
  const good = proposed(loopId);
  const cases: [string, Checkpoint][] = [
    ["schema", sealed({ ...good, unexpected: true })],
    ["phase", sealed({ ...good, phase: "ORIENTING" })],
    ["status", sealed({ ...good, status: "COMPLETE" })],
    ["sequence", sealed({ ...good, sequence: 2 })],
    ["digest", { ...good, digest: sha256Hex("forged") }],
    ["foreign Loop", sealed({ ...good, loop_id: "foreign" })],
    ["future evidence", sealed({ ...good, evidence_ids: ["future-evidence"] })],
    ["future work", sealed({ ...good, completed_work_item_ids: ["future-work"] })],
    ["blank resume", sealed({ ...good, resume_entry: "  " })],
    ["machine language", sealed({ ...good, completed_work_item_ids: ["未提交"] })],
    ["analysis in implementation", sealed({ ...good, analysis_context: { snapshot_digest: null, workflow_digest: null, deliverable_digest: null } })],
  ];
  const artifactRoot = join(layout.loopRoot, ".ledger", "artifacts");
  const before = { events: await readFile(layout.eventsJsonl), snapshot: await readFile(layout.loopJson), artifacts: await readdir(artifactRoot) };
  for (const [label, value] of cases) {
    await assert.rejects(ledger.commitCheckpoint(cursor, value), Error, label);
    assert.deepEqual(await readFile(layout.eventsJsonl), before.events, label);
    assert.deepEqual(await readFile(layout.loopJson), before.snapshot, label);
    assert.deepEqual(await readdir(artifactRoot), before.artifacts, label);
  }
  let invoked = false;
  await assert.rejects(ledger.transact("CHECKPOINT", cursor, async () => { invoked = true; return good; }), /commitCheckpoint/);
  assert.equal(invoked, false);
  await assert.rejects(ledger.commitCheckpoint({ ...cursor, sequence: cursor.sequence - 1 }, good), /CAS_MISMATCH/);
  assert.deepEqual(await readFile(layout.eventsJsonl), before.events);
  await assert.rejects(readFile(join(layout.checkpointsRoot, "1.json")), { code: "ENOENT" });
});

test("checkpoint numbering uses commits and preserves conflicting or symlinked publications", async t => {
  const { root, loopId, ledger, layout } = await fixture(t);
  await mkdir(layout.checkpointsRoot, { recursive: true });
  await writeFile(join(layout.checkpointsRoot, "999.json"), "orphan");
  const first = await ledger.commitCheckpoint(await ledger.cursor(), proposed(loopId));
  assert.equal(first.artifact.sequence, 1);
  const second = sealed({ ...first.artifact, sequence: 2 });
  await writeFile(join(layout.checkpointsRoot, "2.json"), "conflicting bytes");
  const before = await readFile(layout.eventsJsonl);
  await assert.rejects(ledger.commitCheckpoint(await ledger.cursor(), second), /RECONCILE_REQUIRED/);
  assert.equal(await readFile(join(layout.checkpointsRoot, "2.json"), "utf8"), "conflicting bytes");
  await rm(join(layout.checkpointsRoot, "2.json"));
  const outside = join(root, "outside.json"); await writeFile(outside, "outside bytes");
  await symlink(outside, join(layout.checkpointsRoot, "2.json"));
  await assert.rejects(ledger.commitCheckpoint(await ledger.cursor(), second));
  assert.equal(await readFile(outside, "utf8"), "outside bytes");
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
});

test("analysis checkpoint binds the actual committed snapshot, workflow and deliverable", async t => {
  const { root, loopId, ledger, layout } = await fixture(t, "REVIEW");
  for (const phase of ["ORIENTING", "CONTRACTED"] as const) await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  const snapshot = await captureSourceSnapshot({ workspace: root, loopId, texts: [{ path: "input.txt", text: "待验证的输入" }] });
  const fullInputs = await commitSyntheticFullWorkflow({ workspace: root, loopId, snapshot, findings: [] });
  const workflow = fullInputs.workflow;
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  const deliverable = await captureAnalysisDeliverable({ workspace: root, loopId, snapshotDigest: snapshot.digest, acceptance: ["保留证据边界"], authorActor: "author", text: "候选核验已完成，报告尚未经过最终独立审阅，不能宣称任务完成。", ...fullInputs });
  const before = await readCommittedLedger(layout);
  const facts = checkpointFacts(before);
  assert.deepEqual(facts.analysis_context, { snapshot_digest: snapshot.digest, workflow_digest: sha256Hex(canonicalJsonBytes(workflow)), deliverable_digest: deliverable.digest });
  const candidate = sealed({ ...proposed(loopId), phase: "ANALYZING", analysis_context: { ...facts.analysis_context, snapshot_digest: sha256Hex("future") } });
  const events = await readFile(layout.eventsJsonl);
  await assert.rejects(ledger.commitCheckpoint(before.cursor, candidate), /SCHEMA_INVALID/);
  assert.deepEqual(await readFile(layout.eventsJsonl), events);
  const checkpoint = await writeCheckpoint({ workspace: root, loopId, sourceHeadSha: "UNAVAILABLE", blocker: "尚未验证", resumeEntry: "独立验证后继续", status: "BLOCKED" });
  assert.deepEqual(checkpoint.analysis_context, facts.analysis_context);
  assert.deepEqual(checkpoint.completed_work_item_ids, ["report-fixture"]);
});

test("checkpoint facts keep failed evidence and count only the latest successful VERIFY", () => {
  // A reducer fixture: public files and process-success flags cannot add completion.
  const view = { snapshot: { task_kind: "REVIEW" }, transactions: [
    { kind: "EVIDENCE", artifact: { evidence_id: "failed", result: "FAIL" } },
    { kind: "EVIDENCE", artifact: { evidence_id: "observed", result: "OBSERVED" } },
    { kind: "ANALYSIS_WORKFLOW", artifact: { items: [{ id: "found-only" }, { id: "verified" }, { id: "later-failed" }], attempts: [
      { work_item_id: "found-only", stage: "FIND", status: "COMPLETED", result: { payload: { verdict: "FINDINGS" } } },
      { work_item_id: "verified", stage: "VERIFY", status: "COMPLETED", result: { payload: { verdict: "VERIFIED" } } },
      { work_item_id: "later-failed", stage: "VERIFY", status: "COMPLETED", result: { payload: { verdict: "VERIFIED" } } },
      { work_item_id: "later-failed", stage: "VERIFY", status: "FAILED", result: null },
    ] } },
  ] } as unknown as CommittedLedgerView;
  assert.deepEqual(checkpointFacts(view).completed_work_item_ids, ["verified"]);
  assert.deepEqual(checkpointFacts(view).evidence_ids, ["failed", "observed"]);
});
