import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { readCommittedLedger } from "../../src/core/ledger.js";

const cli = process.env.PAI_TEST_CLI_ROOT ? join(process.env.PAI_TEST_CLI_ROOT, "cli", "loopctl.js") : fileURLToPath(new URL("../../src/cli/loopctl.js", import.meta.url));
for (const kind of ["PLAN", "REVIEW"] as const) for (const status of ["PAUSED", "BLOCKED"] as const) {
  test(`${kind} Chinese CLI checkpoint, status and closeout agree on ${status} ANALYZING`, async t => {
    const root = await mkdtemp(join(tmpdir(), "checkpoint-cli-")); t.after(() => rm(root, { recursive: true, force: true }));
    function run(command: string, args: string[]) {
      const result = spawnSync(process.execPath, [cli, command, "--workspace", root, ...args], { encoding: "utf8" });
      assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
      return JSON.parse(result.stdout);
    }
    const activation = join(root, "activation.json");
    await writeFile(activation, JSON.stringify({ prompt: `$loop-engineering ${kind.toLowerCase()} the current source` }));
    const started = run("start", ["--activation", activation, "--task", "分析检查点", "--markdown-language", "zh-CN"]);
    const loopId = parseLoopId(started.loop_id), layout = resolveLayout(root, loopId);
    for (const phase of ["CONTRACTED", "ANALYZING"]) run("transition", ["--loop-id", loopId, "--to", phase]);
    const before = await readCommittedLedger(layout);
    const reason = "保留分析结果，等待独立验证。";
    const checkpointed = run("checkpoint", ["--loop-id", loopId, "--status", status, "--reason", reason]);
    assert.deepEqual([checkpointed.phase, checkpointed.status, checkpointed.last_event_sequence], ["ANALYZING", status, before.cursor.sequence + 2]);
    const selected = run("status", ["--loop-id", loopId]).selected;
    assert.deepEqual([selected.phase, selected.status], ["ANALYZING", status]);
    const checkpoint = JSON.parse(await readFile(join(layout.checkpointsRoot, "1.json"), "utf8"));
    assert.equal(checkpoint.resume_entry, reason);
    assert.equal(checkpoint.blocker, status === "BLOCKED" ? reason : null);
    const request = join(root, "closeout.json"); await writeFile(request, JSON.stringify({ loop_id: loopId, source_kind: "CHECKPOINT", source_digest: checkpoint.digest }));
    const recap = run("closeout", ["--request", request]);
    assert.equal(recap.source_state, status); assert.equal(recap.source_snapshot_digest, null);
    assert.equal(recap.resume_entry, reason); assert.deepEqual(recap.completed_work_items, []);
    assert.equal(recap.proposal_outcome, "NOT_COMPLETED");
  });
}
