import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapLoop, resumeLoop } from "../../src/cli/loopctl.js";
import { readLoopAuthority, reduceLoopAuthority } from "../../src/core/activation.js";
import { assertControlPath, checkAuthority, withAuthorityCommit } from "../../src/core/authority-fence.js";
import { resolveLayout } from "../../src/core/paths.js";
import { completedSource } from "../helpers/knowledge-source.js";

test("control authority is limited to current Loop records and its closeout", async t => {
  const root = await mkdtemp(join(tmpdir(), "authority-path-")); t.after(() => rm(root, { recursive: true, force: true }));
  const { loop_id: id } = await bootstrapLoop({ workspace: root, task: "Review", activation: { prompt: "$loop-engineering review the project" } });
  const layout = resolveLayout(root, id);
  for (const path of [layout.loopJson, join(layout.loopRoot, "review-rounds", "gate", "round-1.json"), join(layout.stateRoot, "closeouts", id, "a".repeat(64), "recap.json")]) await assertControlPath(root, id, path);
  for (const path of [layout.projectPolicyJson, layout.preferencesJson, join(layout.loopsRoot, "other", "LOOP.json"), join(root, "AGENTS.md"), join(root, ".codex", "skills", "SKILL.md"), join(layout.loopRoot, "arbitrary.json"), join(layout.stateRoot, "authority-control", "arbitrary.json")]) await assert.rejects(assertControlPath(root, id, path), /Control authority/);
  const outside = await mkdtemp(join(tmpdir(), "authority-outside-")); t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(layout.loopRoot, "reports")); await symlink(outside, join(layout.loopRoot, "reports", "escape"));
  await assert.rejects(assertControlPath(root, id, join(layout.loopRoot, "reports", "escape", "file.json")));
  await assert.rejects(checkAuthority(root, id, { implementation: true }), /IMPLEMENT/);
  const grant = (await readLoopAuthority(root, id)).authorization!;
  await assert.rejects(resumeLoop({ workspace: root, loopId: id, activation: { prompt: `Resume ${id}; fix the defects`, context: { task_scope_digest: grant.task_scope_digest, authorization_digest: grant.digest } } }));
});

test("closed tasks allow monotonic reduction while preserving immutable Handoff", async t => {
  const source = await completedSource(t);
  const handoff = await readFile(source.layout.handoffJson);
  const before = (await readLoopAuthority(source.root, source.loopId)).authorization!;
  const after = await reduceLoopAuthority(source.root, source.loopId, { knowledge_adoption: false }, before.digest);
  assert.equal(after.authority_revision, before.authority_revision + 1);
  assert.equal(after.task_kind, "IMPLEMENT");
  await assert.rejects(reduceLoopAuthority(source.root, source.loopId, { knowledge_adoption: true }), /only be reduced/);
  await assert.rejects(withAuthorityCommit(source.root, source.loopId, { implementation: true }, async () => undefined), /Closed Loops/);
  await withAuthorityCommit(source.root, source.loopId, { closeout: true }, async () => undefined);
  await reduceLoopAuthority(source.root, source.loopId, { control_write: false });
  await assert.rejects(withAuthorityCommit(source.root, source.loopId, { closeout: true }, async () => undefined), /authority/);
  assert.deepEqual(await readFile(source.layout.handoffJson), handoff);
});

test("direct ledger AUTHORIZATION cannot widen or replay an existing grant", async t => {
  const root = await mkdtemp(join(tmpdir(), "authority-ledger-")); t.after(() => rm(root, { recursive: true, force: true }));
  const { loop_id: id } = await bootstrapLoop({ workspace: root, task: "Implement", activation: { prompt: "$loop-engineering implement the change" } });
  await reduceLoopAuthority(root, id, { source_write: false });
  const { openLedger } = await import("../../src/core/ledger.js");
  const { canonicalJsonBytes } = await import("../../src/core/atomic-json.js");
  const { sha256Hex } = await import("../../src/contracts/domain.js");
  const ledger = await openLedger(resolveLayout(root, id));
  const prior = (await readLoopAuthority(root, id)).authorization!;
  const before = await readFile(resolveLayout(root, id).eventsJsonl);
  const { digest: _digest, ...content } = prior;
  for (const update of [
    { ...content, authority_revision: content.authority_revision + 1, capabilities: { ...content.capabilities, source_write: true } },
    content,
    { ...content, authority_revision: content.authority_revision + 1, task_scope_digest: sha256Hex("other scope") },
  ]) {
    const proposed = { ...update, digest: sha256Hex(canonicalJsonBytes(update)) };
    await assert.rejects(ledger.commitAuthorization(await ledger.cursor(), proposed), /only be reduced/);
    assert.deepEqual(await readFile(resolveLayout(root, id).eventsJsonl), before);
  }
});
