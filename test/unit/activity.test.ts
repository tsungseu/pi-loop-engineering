import { ensureFixtureAuthority } from "../helpers/real-evidence.js";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { recordActivity, readActivitySnapshot } from "../../src/core/activity.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "pi-activity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function manifest(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const candidate = join(path, entry.name);
      if (entry.isDirectory()) await walk(candidate);
      else if (entry.isFile()) {
        const metadata = await stat(candidate);
        files[relative(root, candidate)] = `${metadata.mtimeMs}:${(await readFile(candidate)).toString("base64")}`;
      }
    }
  }
  await walk(root);
  return files;
}

test("activity snapshot of a missing workspace state is UNKNOWN and creates nothing", async (t) => {
  const root = await fixture(t);
  const before = await readdir(root);
  const snapshot = await readActivitySnapshot({ workspace: root });
  assert.equal(snapshot.main.phase, "UNKNOWN");
  assert.equal(snapshot.main.freshness, "UNKNOWN");
  assert.equal(snapshot.selected, null);
  assert.deepEqual(await readdir(root), before);
  await assert.rejects(recordActivity({ workspace: root, loopId: "absent", taskId: "task", state: "running" }));
  assert.deepEqual(await readdir(root), before);
});

test("activity uses committed phase separately from live and stale task observations", async (t) => {
  const root = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("activity-loop"));
  const ledger = await openLedger(loop);
  await ensureFixtureAuthority(root, loop.loopId);
  await ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor());
  const now = Date.now();
  await recordActivity({ workspace: root, loopId: loop.loopId, taskId: "review-1", role: "reviewer", model: "gpt-6.1-sol", task: "Review", state: "running", timestamp: new Date(now - 60_000).toISOString() });
  await recordActivity({ workspace: root, loopId: loop.loopId, taskId: "review-1", kind: "stdout", message: "HANDOFF_READY 99% is just subprocess output", timestamp: new Date(now - 50_000).toISOString() });
  const before = await manifest(root);
  const snapshot = await readActivitySnapshot({ workspace: root, loopId: loop.loopId, now });
  assert.equal(snapshot.main.phase, "ORIENTING");
  assert.equal(snapshot.tasks[0]!.state, "running");
  assert.equal(snapshot.tasks[0]!.freshness, "STALE");
  assert.equal(snapshot.tasks[0]!.elapsed_ms, 60_000);
  assert.equal(snapshot.tasks[0]!.model, "gpt-6.1-sol");
  assert.deepEqual(snapshot.progress, { completed: 0, failed: 0, total: 1 });
  assert.deepEqual(await manifest(root), before);
  await recordActivity({ workspace: root, loopId: loop.loopId, taskId: "review-1", state: "failed", timestamp: new Date(now).toISOString() });
  assert.deepEqual((await readActivitySnapshot({ workspace: root, now })).progress, { completed: 0, failed: 1, total: 1 });
});

test("multiple Loops require viewer selection without resuming or creating state", async (t) => {
  const root = await fixture(t);
  await openLedger(resolveLayout(root, parseLoopId("one")));
  await openLedger(resolveLayout(root, parseLoopId("two")));
  const before = await manifest(root);
  const snapshot = await readActivitySnapshot({ workspace: root });
  assert.deepEqual(snapshot.candidates, ["one", "two"]);
  assert.equal(snapshot.selected, null);
  assert.equal((await readActivitySnapshot({ workspace: root, loopId: "one" })).main.phase, "NEW");
  assert.deepEqual(await manifest(root), before);
});

test("uncommitted ledger mutation is UNKNOWN and watcher never repairs it", async (t) => {
  const root = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("tampered"));
  await openLedger(loop);
  const value = JSON.parse(await readFile(loop.loopJson, "utf8")) as { phase: string };
  value.phase = "IMPLEMENTING";
  await writeFile(loop.loopJson, JSON.stringify(value));
  const before = await manifest(root);
  const snapshot = await readActivitySnapshot({ workspace: root });
  assert.equal(snapshot.main.phase, "UNKNOWN");
  assert.ok(snapshot.warnings.some((warning) => warning.includes("no repair attempted")));
  assert.deepEqual(await manifest(root), before);
});

test("activity tolerates malformed and incomplete tails without inventing task state", async (t) => {
  const root = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("partial"));
  await openLedger(loop);
  await ensureFixtureAuthority(root, loop.loopId);
  await recordActivity({ workspace: root, loopId: loop.loopId, taskId: "only-output", kind: "stdout", message: "hello" });
  const path = join(loop.loopRoot, "activity", "events.jsonl");
  await appendFile(path, 'not-json\n{"task_id":"partial"');
  const snapshot = await readActivitySnapshot({ workspace: root });
  assert.equal(snapshot.tasks[0]!.state, "UNKNOWN");
  assert.equal(snapshot.tasks.length, 1);
  assert.ok(snapshot.warnings.includes("Incomplete activity tail ignored."));
  assert.ok(snapshot.warnings.includes("Malformed activity record ignored."));
});

test("activity watcher and writer reject symlink escapes", { skip: process.platform === "win32" }, async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("symlink"));
  await openLedger(loop);
  await mkdir(join(loop.loopRoot, "activity"));
  await writeFile(join(outside, "events.jsonl"), 'not-authorized-to-read\n');
  await symlink(join(outside, "events.jsonl"), join(loop.loopRoot, "activity", "events.jsonl"));
  const before = await readFile(join(outside, "events.jsonl"), "utf8");
  const snapshot = await readActivitySnapshot({ workspace: root });
  assert.equal(snapshot.tasks.length, 0);
  assert.ok(snapshot.warnings.some((warning) => warning.startsWith("Activity unavailable")));
  await assert.rejects(recordActivity({ workspace: root, loopId: loop.loopId, taskId: "x", state: "running" }));
  assert.equal(await readFile(join(outside, "events.jsonl"), "utf8"), before);
});
