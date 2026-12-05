import { ensureFixtureAuthority } from "../helpers/real-evidence.js";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { watchLoops } from "../../src/cli/watch.js";
import { recordActivity } from "../../src/core/activity.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "pi-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
for (const tty of [false, true]) test(`watch returns one JSON snapshot on ${tty ? "TTY" : "pipe"} without terminal control or state creation`, async t => {
  const root = await fixture(t);
  const output = new PassThrough();
  Object.assign(output, { isTTY: tty, columns: 80, rows: 24 });
  let content = "";
  output.on("data", chunk => { content += chunk.toString(); });
  const listeners = process.stdin.eventNames().map(name => [name, process.stdin.listenerCount(name)]);
  const raw = process.stdin.isRaw;
  await watchLoops({ workspace: root }, { output });
  assert.equal(content.trim().split("\n").length, 1);
  assert.equal(JSON.parse(content).main.phase, "UNKNOWN");
  assert.ok(!content.includes("\u001b"));
  assert.equal(process.stdin.isRaw, raw);
  assert.deepEqual(process.stdin.eventNames().map(name => [name, process.stdin.listenerCount(name)]), listeners);
  assert.deepEqual(await readdir(root), []);
});

test("snapshot lists multiple Loops and reads selected agent activity without mutating ledger", async t => {
  const root = await fixture(t);
  await openLedger(resolveLayout(root, parseLoopId("one")));
  const loop = resolveLayout(root, parseLoopId("two"));
  await openLedger(loop); await ensureFixtureAuthority(root, loop.loopId);
  await recordActivity({ workspace: root, loopId: loop.loopId, taskId: "task", state: "running", message: "still running" });
  const before = await readFile(loop.loopJson, "utf8");
  const mtime = (await stat(loop.loopJson)).mtimeMs;
  let text = "";
  const output = { write(chunk: string | Uint8Array): boolean { text += chunk.toString(); return true; } };
  await watchLoops({ workspace: root }, { output });
  assert.deepEqual(JSON.parse(text).candidates, ["one", "two"]);
  assert.equal(JSON.parse(text).selected, null);
  text = "";
  await watchLoops({ workspace: root, loopId: loop.loopId }, { output });
  assert.equal(JSON.parse(text).tasks[0].state, "running");
  assert.equal(await readFile(loop.loopJson, "utf8"), before);
  assert.equal((await stat(loop.loopJson)).mtimeMs, mtime);
});
