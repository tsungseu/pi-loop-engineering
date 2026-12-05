import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analysisEvidenceFixture } from "../helpers/analysis-evidence.js";
import { captureLoopEvidence, runLoopEvidence } from "../../src/core/evidence.js";
import { readCommittedLedger } from "../../src/core/ledger.js";
import { reduceLoopAuthority } from "../../src/core/activation.js";

test("source changes during command execution reject stale publication", async t => {
  const { root, request, layout } = await analysisEvidenceFixture(t);
  const running = runLoopEvidence(root, { ...request, args: ["-e", "setTimeout(()=>console.log('complete'),1500)"] });
  const timer = setTimeout(() => { void writeFile(join(root, "subject.txt"), "changed source"); }, 600);
  try { await assert.rejects(running, /changed|drift/iu); } finally { clearTimeout(timer); }
  assert.equal((await readCommittedLedger(layout)).transactions.filter(item => item.kind === "EVIDENCE").length, 0);
});
test("authority reduction during command execution rejects stale publication", async t => {
  const { root, request, layout } = await analysisEvidenceFixture(t);
  const running = runLoopEvidence(root, { ...request, args: ["-e", "setTimeout(()=>console.log('complete'),1500)"] });
  await new Promise(r => setTimeout(r, 600));
  await reduceLoopAuthority(root, request.loop_id, { control_write: false });
  await assert.rejects(running, /authority|Authority|Snapshot/u);
  assert.equal((await readCommittedLedger(layout)).transactions.filter(item => item.kind === "EVIDENCE").length, 0);
});
test("static observations reject stale or undeclared source inputs", async t => {
  const { root, request, layout } = await analysisEvidenceFixture(t);
  const observation = { loop_id: request.loop_id, evidence_id: "E-OBS", work_item_id: "inspect", attempt: 1, actor_role: "analyst", summary: "Observed input", source_paths: ["missing.txt"] };
  await assert.rejects(captureLoopEvidence(root, observation), /outside/u);
  await writeFile(join(root, "subject.txt"), "changed input");
  await assert.rejects(captureLoopEvidence(root, { ...observation, source_paths: ["subject.txt"] }), /drift/iu);
  assert.equal((await readCommittedLedger(layout)).transactions.filter(item => item.kind === "EVIDENCE").length, 0);
});
