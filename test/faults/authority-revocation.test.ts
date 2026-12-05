import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapLoop } from "../../src/cli/loopctl.js";
import { readLoopAuthority, reduceLoopAuthority } from "../../src/core/activation.js";
import { recordActivity } from "../../src/core/activity.js";
import { createChildLoop, writeCheckpoint } from "../../src/core/handoff.js";
import { openLedger } from "../../src/core/ledger.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";

test("actual activity writer cannot commit after revocation wins its precheck race", async t => {
  const root = await mkdtemp(join(tmpdir(), "authority-revoke-")); t.after(() => rm(root, { recursive: true, force: true }));
  const { loop_id: id } = await bootstrapLoop({ workspace: root, task: "Review", activation: { prompt: "$loop-engineering review project" } });
  let announce!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  const old = recordActivity({ workspace: root, loopId: id, taskId: "old", message: "must not publish" }, { beforeCommit: async () => { announce(); await pause; } });
  const rejected = assert.rejects(old, /authority|Authority/);
  await entered;
  await reduceLoopAuthority(root, id, { control_write: false });
  release(); await rejected;
  await assert.rejects(readFile(join(resolveLayout(root, id).loopRoot, "activity", "events.jsonl")), { code: "ENOENT" });
});


async function filesystem(root: string, omitAuthorityFence = false): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function visit(directory: string, prefix = "") {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = `${prefix}${item.name}`;
      if (omitAuthorityFence && /^\.ai-loop\/authority-control\/\.commit\.fence(?:-history(?:\/|$)|\.json$)/u.test(name)) continue;
      if (item.isDirectory()) { result[`${name}/`] = "directory"; await visit(join(directory, item.name), `${name}/`); }
      else result[name] = sha256Hex(await readFile(join(directory, item.name)));
    }
  }
  await visit(root); return result;
}

test("child final publications revalidate fresh authority after revocation wins the race", async t => {
  const root = await mkdtemp(join(tmpdir(), "authority-child-")); t.after(() => rm(root, { recursive: true, force: true }));
  const parent = await bootstrapLoop({ workspace: root, task: "Parent", activation: { prompt: "$loop-engineering review parent" } });
  let childId = parent.loop_id;
  let before: Record<string, string> = {};
  await assert.rejects(createChildLoop({ workspace: root, parentLoopId: parent.loop_id, task: "Child", reason: "Fresh review", activation: { prompt: "$loop-engineering review child" } }, {
    beforePublication: async id => {
      childId = id;
      const grant = (await readLoopAuthority(root, id)).authorization!;
      assert.equal(grant.task_kind, "REVIEW");
      await reduceLoopAuthority(root, id, { control_write: false });
      before = await filesystem(root, true);
    },
  }), /authority|Authority/);
  assert.notEqual(childId, parent.loop_id);
  assert.deepEqual(await filesystem(root, true), before);
  await assert.rejects(readFile(join(resolveLayout(root, childId).loopRoot, "narrative.json")), { code: "ENOENT" });
  await assert.rejects(readFile(resolveLayout(root, childId).loopMarkdown), { code: "ENOENT" });
  assert.equal((await readLoopAuthority(root, parent.loop_id)).authorization!.capabilities.control_write, true);
});

test("checkpoint rejects absent, ungranted and revoked authority before all filesystem mutations", async t => {
  const root = await mkdtemp(join(tmpdir(), "authority-checkpoint-")); t.after(() => rm(root, { recursive: true, force: true }));
  const revoked = await bootstrapLoop({ workspace: root, task: "Review", activation: { prompt: "$loop-engineering review project" } });
  await reduceLoopAuthority(root, revoked.loop_id, { control_write: false });
  const ungranted = parseLoopId("loop-ungranted"); await openLedger(resolveLayout(root, ungranted));
  for (const id of [revoked.loop_id, ungranted, parseLoopId("loop-absent")]) {
    const before = await filesystem(root);
    await assert.rejects(writeCheckpoint({ workspace: root, loopId: id, sourceHeadSha: "UNAVAILABLE", completedWorkItemIds: [], evidenceIds: [], blocker: null, resumeEntry: "Resume later" }));
    assert.deepEqual(await filesystem(root), before, id);
  }
});
