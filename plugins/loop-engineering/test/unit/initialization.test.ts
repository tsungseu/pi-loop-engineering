import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapLoop, resumeLoop } from "../../src/cli/loopctl.js";
import { createChildLoop } from "../../src/core/handoff.js";
import { initializeLoop } from "../../src/core/initialization.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { readCommittedLedger, openLedger } from "../../src/core/ledger.js";
import { reduceLoopAuthority, resolveActivation } from "../../src/core/activation.js";
import { withAuthorityCommit } from "../../src/core/authority-fence.js";

const prompt = "$loop-engineering review project implementation progress and defect resolution";
async function workspace(t: { after(fn: () => Promise<unknown>): void }) { const root = await mkdtemp(join(tmpdir(), "loop-initialization-")); t.after(() => rm(root, { recursive: true, force: true })); return root; }
test("all disk restrictions deny actual start without creating a single filesystem entry", async t => {
  for (const restriction of ["do not write any files", "no filesystem changes", "no disk writes", "不要落盘", "禁止修改任何文件", 'do not modify "files"', "不得更改磁盘", "do not mutate unknown storage", "do not change mysterious artifacts", "do not mutate unknown artifacts", "do not touch anything", "avoid side effects", "do not overwrite anything", "do not delete anything", "不要覆盖任何内容", "不删除任何产物", "避免副作用", "不产生任何副作用"]) {
    const root = await workspace(t);
    const request = { prompt: `${prompt}; ${restriction}` };
    const resolution = await resolveActivation(root, request);
    assert.equal(resolution.persistent, false, restriction);
    assert.ok(Object.values(resolution.capabilities).every(v => !v), restriction);
    await assert.rejects(bootstrapLoop({ workspace: root, task: "Review", activation: request }));
    assert.deepEqual(await readdir(root), [], restriction);
  }
});
test("task actions and scoped quoted restrictions share one grammar", async () => {
  for (const action of ["review the implementation", "审查项目实现进度及缺陷解决", "plan implementation"]) {
    const value = await resolveActivation(undefined, { prompt: `$loop-engineering ${action}; do not modify "source files"` });
    assert.equal(value.persistent, true, action); assert.equal(value.capabilities.source_write, false);
  }
  assert.equal((await resolveActivation(undefined, { prompt: "$loop-engineering 审查并修复缺陷" })).task_kind, "IMPLEMENT");
  for (const restriction of ["do not write project memory", 'do not adopt "knowledge"', "不要采纳记忆"]) assert.equal((await resolveActivation(undefined, { prompt: `$loop-engineering review project; ${restriction}` })).capabilities.knowledge_adoption, false);
  assert.equal((await resolveActivation(undefined, { prompt: '$loop-engineering review project; Example: "fix everything"' })).task_kind, "REVIEW");
});
test("Bootstrap replay never invokes writer after authorization, revocation or cancellation", async t => {
  for (const state of ["ACTIVE", "REVOKED", "CANCELLED"] as const) {
    const root = await workspace(t); const loopId = parseLoopId(`loop-${state.toLowerCase()}`);
    const { ledger, h0 } = await initializeLoop({ workspace: root, loopId, task: "Review", request: { prompt } });
    if (state === "REVOKED") await reduceLoopAuthority(root, loopId, { control_write: false });
    if (state === "CANCELLED") await ledger.transition("CANCELLED", "CANCELLED", await ledger.cursor());
    const before = await readFile(resolveLayout(root, loopId).eventsJsonl); let writes = 0;
    await assert.rejects(ledger.transact("BOOTSTRAP", await ledger.cursor(), async () => { writes++; return h0; }));
    assert.equal(writes, 0); assert.deepEqual(await readFile(resolveLayout(root, loopId).eventsJsonl), before);
  }
});
test("authorization callback and stale CAS are rejected before any callback or event", async t => {
  const root = await workspace(t); const loopId = parseLoopId("loop-auth-cas");
  const { ledger, authorization } = await initializeLoop({ workspace: root, loopId, task: "Review", request: { prompt } });
  const before = await readFile(resolveLayout(root, loopId).eventsJsonl); let calls = 0;
  await assert.rejects(ledger.transact("AUTHORIZATION", await ledger.cursor(), async () => { calls++; return authorization; }));
  await assert.rejects(ledger.commitAuthorization({ ...(await ledger.cursor()), sequence: 0 }, authorization));
  assert.equal(calls, 0); assert.deepEqual(await readFile(resolveLayout(root, loopId).eventsJsonl), before);
});
test("concurrent initialization has at most one successful claimant", async t => {
  const root = await workspace(t); const loopId = parseLoopId("loop-concurrent");
  const input = { workspace: root, loopId, task: "Review", request: { prompt } };
  const results = await Promise.allSettled([initializeLoop(input), initializeLoop(input)]);
  assert.equal(results.filter(v => v.status === "fulfilled").length, 1);
  assert.equal((await readCommittedLedger(resolveLayout(root, loopId))).transactions.filter(v => v.kind === "BOOTSTRAP").length, 1);
});
test("root and child initialization resume binds genesis and does not replay committed H0", async t => {
  for (const child of [false, true]) for (const point of ["after-intent", "after-commit"] as const) {
    const root = await workspace(t); const loopId = parseLoopId(`loop-crash-${child}-${point}`);
    const input = { workspace: root, loopId, task: "Review", request: { prompt }, markdownLanguage: "en-US" as const, ...(child ? { parentLoopId: parseLoopId("loop-parent") } : {}) };
    let injected = false;
    await assert.rejects(initializeLoop({ ...input, ledgerOptions: { fault: p => { if (!injected && p === point) { injected = true; throw new Error("crash"); } } } }));
    await assert.rejects(initializeLoop({ ...input, task: "Changed", resumeInitialization: true }));
    const recovered = await initializeLoop({ ...input, resumeInitialization: true });
    assert.equal(recovered.authorization.authority_revision, 1);
    const view = await readCommittedLedger(resolveLayout(root, loopId));
    assert.equal(view.transactions.filter(v => v.kind === "BOOTSTRAP").length, 1);
    assert.equal(view.snapshot.parent_loop_id, child ? "loop-parent" : null);
    await recovered.ledger.transition("ORIENTING", "ACTIVE", await recovered.ledger.cursor());
    await assert.rejects(initializeLoop({ ...input, resumeInitialization: true }));
  }
});
test("grantless ordinary transitions and language changes cannot write", async t => {
  const root = await workspace(t); const loopId = parseLoopId("loop-grantless"); const ledger = await openLedger(resolveLayout(root, loopId));
  const before = await readFile(resolveLayout(root, loopId).loopJson);
  await assert.rejects(ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor()));
  await assert.rejects(ledger.setMarkdownLanguage("zh-CN", await ledger.cursor()));
  assert.deepEqual(await readFile(resolveLayout(root, loopId).loopJson), before);
});


test("post-authorization root publication recovers from genesis without replay or regrant", async t => {
  const root = await workspace(t); const loopId = parseLoopId("loop-after-authorization");
  const request = { prompt }; const task = "Review original task";
  const initial = await initializeLoop({ workspace: root, loopId, task, request });
  const layout = resolveLayout(root, loopId); const events = await readFile(layout.eventsJsonl);
  await assert.rejects(readFile(join(layout.loopRoot, "narrative.json")), { code: "ENOENT" });
  await assert.rejects(bootstrapLoop({ workspace: root, task: "Changed", activation: request, resumeInitialization: loopId }));
  const restored = await initializeLoop({ workspace: root, loopId, task, request, resumeInitialization: true });
  assert.equal(restored.authorization.digest, initial.authorization.digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), events);
  assert.equal(JSON.parse(await readFile(join(layout.loopRoot, "narrative.json"), "utf8")).task, task);
  assert.match(await readFile(layout.loopMarkdown, "utf8"), /Review original task/);
  const started = await bootstrapLoop({ workspace: root, task, activation: request, resumeInitialization: loopId });
  assert.equal(started.phase, "ORIENTING");
  const view = await readCommittedLedger(layout);
  assert.equal(view.transactions.filter(item => item.kind === "BOOTSTRAP").length, 1);
  assert.equal(view.transactions.filter(item => item.kind === "AUTHORIZATION").length, 1);
});

test("post-authorization child publication recovers existing identity and ordinary resume", async t => {
  const root = await workspace(t); const parent = await bootstrapLoop({ workspace: root, task: "Review parent", activation: { prompt } });
  let childId: ReturnType<typeof parseLoopId> | undefined;
  await assert.rejects(createChildLoop({ workspace: root, parentLoopId: parent.loop_id, task: "Review child original task", reason: "Continue scoped review", activation: { prompt: "$loop-engineering review child" } }, { beforePublication: id => { childId = id; throw new Error("crash before child publication"); } }), /crash/);
  assert.ok(childId);
  const layout = resolveLayout(root, childId); const ledger = await openLedger(layout);
  const before = await readFile(layout.eventsJsonl);
  await assert.rejects(readFile(join(layout.loopRoot, "narrative.json")), { code: "ENOENT" });
  await ledger.recover();
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
  assert.equal(JSON.parse(await readFile(join(layout.loopRoot, "narrative.json"), "utf8")).task, "Review child original task");
  const resumed = await resumeLoop({ workspace: root, loopId: childId, activation: { prompt: `Continue ${childId}` } });
  assert.equal(resumed.parent_loop_id, parent.loop_id); assert.equal(resumed.phase, "ORIENTING");
  assert.deepEqual(await readFile(layout.eventsJsonl), before);
});

test("revoked post-authorization initialization cannot reconstruct unpublished sidecars", async t => {
  const root = await workspace(t); const loopId = parseLoopId("loop-revoked-before-publication");
  const { ledger } = await initializeLoop({ workspace: root, loopId, task: "Review", request: { prompt } });
  await reduceLoopAuthority(root, loopId, { control_write: false });
  await ledger.recover();
  await assert.rejects(readFile(join(resolveLayout(root, loopId).loopRoot, "narrative.json")), { code: "ENOENT" });
  await assert.rejects(initializeLoop({ workspace: root, loopId, task: "Review", request: { prompt }, resumeInitialization: true }));
});

for (const publishedSidecar of ["narrative", "markdown"] as const) {
  test(`revoked partial initialization with only ${publishedSidecar} cannot publish the other sidecar`, async t => {
    const root = await workspace(t); const loopId = parseLoopId(`loop-partial-${publishedSidecar}`);
    const { ledger } = await initializeLoop({ workspace: root, loopId, task: "Review", request: { prompt } });
    const layout = resolveLayout(root, loopId); const narrativePath = join(layout.loopRoot, "narrative.json");
    const publishedPath = publishedSidecar === "narrative" ? narrativePath : layout.loopMarkdown;
    const missingPath = publishedSidecar === "narrative" ? layout.loopMarkdown : narrativePath;
    await withAuthorityCommit(root, loopId, {}, () => writeFile(publishedPath,
      publishedSidecar === "narrative" ? JSON.stringify({ task: "Review", journey: [] }) : "# Review\n"));
    await reduceLoopAuthority(root, loopId, { control_write: false });
    const published = await readFile(publishedPath); const events = await readFile(layout.eventsJsonl);
    await ledger.recover();
    await assert.rejects(readFile(missingPath), { code: "ENOENT" });
    assert.deepEqual(await readFile(publishedPath), published);
    assert.deepEqual(await readFile(layout.eventsJsonl), events);
  });
}
