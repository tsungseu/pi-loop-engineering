import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openRepositoryCoordinator } from "../../src/core/coordinator.js";
import { reserveChildSlot, prepareChildSpawn, startChildSlot, releaseChildSlot, cancelReservedChildSlot } from "../../src/core/child-slots.js";
import { parseLoopId } from "../../src/core/paths.js";
import { spawnManagedProcess } from "../../src/core/managed-process.js";

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pai-worker-lease-")); t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  let time = Date.now(); const clock = { now: () => new Date(time) }; return { root, clock, expire: () => { time += 10_000; } };
}
async function running(t: TestContext, root: string, requestId: string) {
  const loopId = parseLoopId("workers"); const slot = await reserveChildSlot({ workspace: root, loopId, requestId, purpose: "implementation" });
  await prepareChildSpawn(root, slot);
  const managed = await spawnManagedProcess(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))"], { cwd: root });
  const child = managed.child; const closed = once(child, "close");
  const proof = await managed.proof;
  await startChildSlot(root, slot, { pid: child.pid!, processGroup: true, namespaceInitPid: proof.namespaceInitPid });
  let stopped = false;
  const stop = async () => { if (!stopped) { child.stdin.end(); await closed; stopped = true; } };
  t.after(async () => { await stop(); await releaseChildSlot(root, slot).catch(() => {}); });
  return { loopId, slot, stop };
}
test("expired path and external-root leases retain a live process group across Git worktrees", { skip: process.platform !== "linux" }, async t => {
  const f = await workspace(t); execFileSync("git", ["init", "-q", f.root]); execFileSync("git", ["-C", f.root, "-c", "user.name=Fixture", "-c", "user.email=f@example.test", "commit", "--allow-empty", "-qm", "initial"]);
  const peer = `${f.root}-peer`; t.after(() => rm(peer, { recursive: true, force: true })); execFileSync("git", ["-C", f.root, "worktree", "add", "-qb", "peer", peer]);
  const coordinator = await openRepositoryCoordinator(f.root, { clock: f.clock }); await coordinator.reconcile(); const worker = await running(t, f.root, "worker-a"); const second = await openRepositoryCoordinator(peer, { clock: f.clock });
  const leases = [await coordinator.reserve({ loopId: worker.loopId, requestId: "worker-a", kind: "path", resources: ["src/**"], ttlMs: 1_000 }), await coordinator.reserve({ loopId: worker.loopId, requestId: "worker-a", kind: "external-root", resources: [join(f.root, "external")], ttlMs: 1_000 })];
  f.expire(); assert.deepEqual((await second.reconcile()).releasedLeaseIds, []); assert.equal((await second.activeLeases()).length, 2);
  await assert.rejects(second.reserve({ loopId: parseLoopId("other"), kind: "path", resources: ["src/a.ts"], ttlMs: 1000 }), /conflicts/);
  await assert.rejects(coordinator.release(leases[0]!.leaseId), /Live or unknown/);
  await worker.stop(); assert.equal((await coordinator.reconcile()).releasedLeaseIds.length, 2);
  await releaseChildSlot(f.root, worker.slot);
});
test("unknown spawn windows prevent lease expiry and missing/malformed state rebuild", async t => {
  const f = await workspace(t); const loopId = parseLoopId("unknown-worker"); const coordinator = await openRepositoryCoordinator(f.root, { clock: f.clock }); await coordinator.reconcile(); const slot = await reserveChildSlot({ workspace: f.root, loopId, requestId: "unknown", purpose: "implementation" });
  // Create the lease while RESERVED, then simulate the controller crash window after prepare.
  const lease = await coordinator.reserve({ loopId, requestId: "unknown", kind: "path", resources: ["src/**"], ttlMs: 1_000 }); await prepareChildSpawn(f.root, slot); f.expire();
  assert.equal((await coordinator.reconcile()).releasedLeaseIds.length, 0); assert.equal((await coordinator.activeLeases()).length, 1); await assert.rejects(coordinator.release(lease.leaseId), /Live or unknown/);
  const path = join(coordinator.root, "repository.json"); const original = await readFile(path); await writeFile(path, "{bad");
  await assert.rejects(coordinator.reconcile(), /cannot be rebuilt/); assert.equal(await readFile(path, "utf8"), "{bad");
  await rm(path); await assert.rejects(coordinator.reconcile(), /cannot be rebuilt/); await assert.rejects(coordinator.reserve({ loopId, kind: "path", resources: ["src/a"], ttlMs: 1000 }), /cannot be rebuilt/); await writeFile(path, original);
});
test("dead worker leases can release while a sibling worker in the same Loop remains alive", { skip: process.platform !== "linux" }, async t => {
  const f = await workspace(t); const coordinator = await openRepositoryCoordinator(f.root, { clock: f.clock }); await coordinator.reconcile(); const first = await running(t, f.root, "first"); const second = await running(t, f.root, "second");
  const a = await coordinator.reserve({ loopId: first.loopId, requestId: "first", kind: "path", resources: ["a"], ttlMs: 1000 });
  const b = await coordinator.reserve({ loopId: second.loopId, requestId: "second", kind: "path", resources: ["b"], ttlMs: 1000 }); await first.stop();
  await coordinator.release(a.leaseId); await assert.rejects(coordinator.release(b.leaseId), /Live or unknown/); await releaseChildSlot(f.root, first.slot);
});
test("original controller may release unspawned RESERVED work before cancelling its slot", async t => {
  const f = await workspace(t); const loopId = parseLoopId("unspawned"); const coordinator = await openRepositoryCoordinator(f.root); await coordinator.reconcile();
  const slot = await reserveChildSlot({ workspace: f.root, loopId, requestId: "reserved", purpose: "implementation" });
  const lease = await coordinator.reserve({ loopId, requestId: "reserved", kind: "path", resources: ["a"], ttlMs: 1000 }); await coordinator.release(lease.leaseId); await cancelReservedChildSlot(f.root, slot);
  await coordinator.release(lease.leaseId);
  await assert.rejects(coordinator.release("unknown-lease"), /Unknown repository lease/);
});
