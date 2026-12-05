import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256Hex, type LoopId } from "../../src/contracts/domain.js";
import type { Checkpoint } from "../../src/contracts/release.js";
import { reduceLoopAuthority } from "../../src/core/activation.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { closeoutLoop } from "../../src/core/closeout.js";
import { initializeLoop } from "../../src/core/initialization.js";
import { openLedger, readCommittedLedger, type LedgerFaultPoint } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const loopId = parseLoopId("checkpoint-fault");
  const { ledger } = await initializeLoop({ workspace: root, loopId, task: "Checkpoint fault", request: { prompt: "$loop-engineering review checkpoint fault" } });
  const layout = resolveLayout(root, loopId);
  for (const phase of ["ORIENTING", "CONTRACTED", "ANALYZING"] as const) await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  return { root, loopId, ledger, layout };
}
function checkpoint(loopId: LoopId, status: "PAUSED" | "BLOCKED" = "BLOCKED"): Checkpoint {
  const content = { schema_version: 1 as const, loop_id: loopId, sequence: 1, phase: "ANALYZING" as const, status, source_head_sha: "UNAVAILABLE", completed_work_item_ids: [], evidence_ids: [], blocker: "等待独立验证", resume_entry: "取得证据后继续。", analysis_context: { snapshot_digest: null, workflow_digest: null, deliverable_digest: null } };
  return { ...content, digest: sha256Hex(canonicalJsonBytes(content)) } as Checkpoint;
}
const beforeCommit: LedgerFaultPoint[] = ["before-intent-append", "after-intent", "after-artifact-temp-write", "after-artifact-sync", "after-artifact-rename"];
const afterCommit: LedgerFaultPoint[] = ["after-commit", "before-snapshot-replace", "after-snapshot-replace", "before-checkpoint-publication", "after-checkpoint-publication"];

for (const point of [...beforeCommit, ...afterCommit]) {
  test(`checkpoint recovery at ${point} publishes only COMMIT and restores atomic status`, async t => {
    const { ledger: setup, layout } = await fixture(t);
    const before = await setup.cursor();
    const proposed = checkpoint(layout.loopId, point.includes("snapshot") ? "PAUSED" : "BLOCKED");
    const faulty = await openLedger(layout, { fault: current => { if (current === point) throw new Error(`injected ${point}`); } });
    await assert.rejects(faulty.commitCheckpoint(before, proposed), new RegExp(`injected ${point}`));
    const publication = join(layout.checkpointsRoot, "1.json");
    if (point !== "after-checkpoint-publication") await assert.rejects(readFile(publication), { code: "ENOENT" });
    const recovering = await openLedger(layout);
    await recovering.recover();
    const view = await readCommittedLedger(layout);
    const committed = afterCommit.includes(point);
    assert.deepEqual([view.snapshot.phase, view.snapshot.status], ["ANALYZING", committed ? proposed.status : "ACTIVE"]);
    assert.equal(view.transactions.filter(entry => entry.kind === "CHECKPOINT").length, committed ? 1 : 0);
    if (committed) assert.deepEqual(JSON.parse(await readFile(publication, "utf8")), proposed);
    else await assert.rejects(readFile(publication), { code: "ENOENT" });
    const stable = { events: await readFile(layout.eventsJsonl), snapshot: await readFile(layout.loopJson) };
    await recovering.recover();
    assert.deepEqual(await readFile(layout.eventsJsonl), stable.events);
    assert.deepEqual(await readFile(layout.loopJson), stable.snapshot);
    if (!committed) {
      const retry = await recovering.commitCheckpoint(await recovering.cursor(), proposed);
      assert.equal(retry.artifact.sequence, 1);
    }
  });
}

test("recovery restores a committed projection after authority revocation without permitting a new checkpoint", async t => {
  const { root, loopId, ledger, layout } = await fixture(t);
  const value = checkpoint(loopId);
  await ledger.commitCheckpoint(await ledger.cursor(), value);
  await rm(join(layout.checkpointsRoot, "1.json"));
  await reduceLoopAuthority(root, loopId, { control_write: false });
  await (await openLedger(layout)).recover();
  assert.deepEqual(JSON.parse(await readFile(join(layout.checkpointsRoot, "1.json"), "utf8")), value);
  const { digest: _digest, ...content } = { ...value, sequence: 2 };
  const second = { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
  const before = await readFile(layout.eventsJsonl);
  await assert.rejects(ledger.commitCheckpoint(await ledger.cursor(), second), /AUTHORIZATION_REQUIRED/);
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
});

test("recovery preserves a conflicting public checkpoint and does not overwrite user bytes", async t => {
  const { loopId, ledger, layout } = await fixture(t);
  await ledger.commitCheckpoint(await ledger.cursor(), checkpoint(loopId));
  const path = join(layout.checkpointsRoot, "1.json");
  await writeFile(path, "preserve conflict");
  await assert.rejects(ledger.recover(), /RECONCILE_REQUIRED/);
  assert.equal(await readFile(path, "utf8"), "preserve conflict");
});

test("legacy checkpoint replay obeys envelope state even when artifact status differs", async t => {
  const { root, loopId, ledger, layout } = await fixture(t);
  const committed = await ledger.commitCheckpoint(await ledger.cursor(), checkpoint(loopId));
  // Reconstruct a valid historical envelope in this disposable fixture only.
  const envelope = JSON.parse(await readFile(committed.artifactPath, "utf8"));
  envelope.state.status = "ACTIVE";
  const { analysis_context: _context, digest: _digest, ...legacyContent } = envelope.artifact;
  envelope.artifact = { ...legacyContent, digest: sha256Hex(canonicalJsonBytes(legacyContent)) };
  await writeFile(committed.artifactPath, canonicalJsonBytes(envelope));
  const events = (await readFile(layout.eventsJsonl, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const last = events.at(-1)!;
  last.payload.data_digest = sha256Hex(canonicalJsonBytes(envelope));
  const { hash: _old, ...withoutHash } = last;
  last.hash = sha256Hex(Buffer.concat([Buffer.from(last.previous_hash), Buffer.from(canonicalJsonBytes(withoutHash))]));
  await writeFile(layout.eventsJsonl, Buffer.concat(events.map(event => Buffer.from(canonicalJsonBytes(event)))));
  await rm(join(layout.checkpointsRoot, "1.json"));
  await ledger.recover();
  assert.equal((await readCommittedLedger(layout)).snapshot.status, "ACTIVE");
  assert.equal(JSON.parse(await readFile(join(layout.checkpointsRoot, "1.json"), "utf8")).status, "BLOCKED");
  const recap = await closeoutLoop(root, { loop_id: loopId, source_kind: "CHECKPOINT", source_digest: envelope.artifact.digest });
  assert.equal(recap.source_snapshot_digest, null);
  assert.ok(recap.remaining.some(item => item.includes("not recorded")));
});
