import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256Hex } from "../../src/contracts/domain.js";
import type { H1Harness } from "../../src/contracts/harness.js";
import { readLoopAuthority } from "../../src/core/activation.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { sealH1, type H1Input } from "../../src/core/harness.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { assertPlanRevisionAllowsDispatch, assertScopedPlanRevision, beginPlanRevision, promotePlanRevision, type ScopedPlan } from "../../src/core/plan-revision.js";
import { spawnSync } from "node:child_process";
import { withPlanRevisionControl } from "../../src/core/plan-revision.js";
import { ensureFixtureAuthority, recordFixtureReview, reviewedFixtureH1 } from "../helpers/real-evidence.js";
const d = sha256Hex("fixture");
function initialInput(): H1Input {
  return { loopId: parseLoopId("revision-test"), objective: "Implement bounded task.", acceptance: ["Tests pass."], outOfScope: ["No release."], readablePaths: ["src/**"], writablePaths: ["src/**"], waveInputDigest: d, projectPolicyDigest: d, planDigest: d, environmentGates: [], actors: [{ actor_role: "worker", model_class: "premium", capabilities: ["source-write"] }], capabilities: [{ capability: "source-write", enforcement: "ORCHESTRATION_ONLY" }], budgets: { attempts: 3, reviews: 2, transitions: 30 }, stopRules: ["Stop on drift."], resultSchemas: ["agent-result"] };
}
function planFrom(h1: H1Harness): ScopedPlan {
  return { text: "Revise ordering within the same bounded task.", objective: h1.objective, acceptance: h1.acceptance, outOfScope: h1.out_of_scope, readablePaths: h1.readable_paths, writablePaths: h1.writable_paths, capabilities: h1.capabilities, actors: h1.actors, budgets: h1.budgets, stopRules: h1.stop_rules, environmentGates: h1.environment_gates, resultSchemas: h1.result_schemas };
}
test("scoped revision cannot widen paths capabilities budgets or weaken acceptance", () => {
  const input = initialInput();
  const h1: H1Harness = { schema_version: 1, kind: "H1", loop_id: input.loopId, revision: 1, objective: input.objective, acceptance: input.acceptance, out_of_scope: input.outOfScope, readable_paths: input.readablePaths, writable_paths: input.writablePaths, wave_input_digest: d, project_policy_digest: d, plan_digest: d, environment_gates: input.environmentGates, actors: input.actors, capabilities: input.capabilities, budgets: input.budgets, stop_rules: input.stopRules, result_schemas: input.resultSchemas, digest: d };
  const plan = planFrom(h1);
  assert.doesNotThrow(() => assertScopedPlanRevision(h1, plan));
  for (const changes of [{ writablePaths: ["**"] }, { readablePaths: ["**"] }, { acceptance: [] }, { outOfScope: [] }, { stopRules: [] }, { objective: "Different task" }, { budgets: { ...plan.budgets, attempts: 9 } }, { capabilities: [{ capability: "push", enforcement: "ORCHESTRATION_ONLY" as const }] }, { environmentGates: [{ gate_id: "hil", node: "HIL" as const, owner: "RELEASE_REQUIRED" as const, depends_on: [], evidence_ids: [], requires_new_action: true }] }]) assert.throws(() => assertScopedPlanRevision(h1, { ...plan, ...changes }), /AUTHORIZATION_REQUIRED/);
});
test("revision pauses, jointly reviews and atomically promotes; stale H1 stays fenced", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "plan-revision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = initialInput();
  const layout = resolveLayout(root, input.loopId);
  await ensureFixtureAuthority(root, input.loopId);
  const ledger = await openLedger(layout);
  for (const phase of ["ORIENTING", "CONTRACTED", "PLANNED", "HARNESSING"] as const) await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  const h1 = await reviewedFixtureH1(root, input, ledger);
  const plan = planFrom(h1);
  const request = { workspace: root, loopId: input.loopId, revisionId: "revision-1", gateId: "revision-plan", plan };
  await mkdir(layout.harnessRoot, { recursive: true });
  const dispatchStatePath = join(layout.harnessRoot, "dispatch-state.json");
  await writeFile(dispatchStatePath, JSON.stringify({ schema_version: 1, loop_id: input.loopId, next_fencing_token: 2, reservations: [{ requestId: "live-child", status: "OPEN" }], pending_bundles: [], integrated_write_sets: [], completed_work_item_ids: [], abandoned_transaction_ids: [] }));
  await assert.rejects(beginPlanRevision(request), /dispatch|worker|reservation|settled|outstanding/iu);
  await assert.rejects(readFile(join(layout.loopRoot, "plan-revisions", "current.json")), { code: "ENOENT" });
  await rm(dispatchStatePath);
  const candidate = await beginPlanRevision(request);
  assert.equal((await ledger.snapshot()).status, "PAUSED");
  await assert.rejects(assertPlanRevisionAllowsDispatch(root, input.loopId, h1.digest, h1.wave_input_digest), /paused/);
  await assert.rejects(promotePlanRevision(root, input.loopId, candidate.digest), /joint review/);
  await recordFixtureReview({ workspace: root, loopId: input.loopId, gateId: request.gateId, gate: "PLAN", subject: { kind: "PLAN", text: plan.text, acceptance: plan.acceptance }, implementerActors: ["worker"] });
  const receipt = await promotePlanRevision(root, input.loopId, candidate.digest);
  assert.equal(receipt.candidate_digest, candidate.digest);
  assert.equal((await ledger.snapshot()).phase, "PLANNED");
  assert.equal((await ledger.snapshot()).current_harness_digest, null);
  await assert.rejects(assertPlanRevisionAllowsDispatch(root, input.loopId, h1.digest, h1.wave_input_digest), /H1/);
  await ledger.transition("HARNESSING", "ACTIVE", await ledger.cursor());
  const nextInput = { ...input, ...plan, loopId: input.loopId, planDigest: candidate.plan_digest, reviewBinding: { workspace: root, gateId: request.gateId } };
  await assert.rejects(sealH1(nextInput, ledger), /WaveInput/);
  const waveContent = { schema_version: 1, loop_id: input.loopId, wave_id: "revision-wave", base_sha: "a".repeat(40), repository_identity_digest: d, source_manifest_digest: d, tree_manifest_digest: d, workspace_manifest_digest: d, artifact_manifest_digest: d, h1_policy_digest: d };
  const wave = { ...waveContent, digest: sha256Hex(canonicalJsonBytes(waveContent)) };
  await ledger.transact("WAVE_INPUT", await ledger.cursor(), async () => wave);
  const next = await sealH1({ ...nextInput, waveInputDigest: wave.digest }, ledger);
  await assertPlanRevisionAllowsDispatch(root, input.loopId, next.digest, wave.digest);
  await assert.rejects(assertPlanRevisionAllowsDispatch(root, input.loopId, h1.digest, h1.wave_input_digest), /stale/);
  const immutable = await readFile(join(layout.loopRoot, "plan-revisions", `${candidate.digest}.json`), "utf8");
  assert.equal(JSON.parse(immutable).digest, candidate.digest);
});

test("execution control retains its OS fence through expiry and supports nested ledger writes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "plan-control-fence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const loopId = parseLoopId("control-fence");
  await ensureFixtureAuthority(root, loopId);
  const layout = resolveLayout(root, loopId);
  await withPlanRevisionControl(root, loopId, async () => {
    const target = join(layout.loopRoot, "execution-control", "control");
    const ownerPath = `${target}.lock/owner.json`;
    const owner = JSON.parse(await readFile(ownerPath, "utf8"));
    owner.acquiredAt = "2020-01-01T00:00:00.000Z";
    owner.expiresAt = "2020-01-01T00:01:00.000Z";
    await writeFile(ownerPath, JSON.stringify(owner));
    const script = `import { reconcileLock } from ${JSON.stringify(new URL("../../src/core/lock.js", import.meta.url).href)}; try { await reconcileLock({target:process.argv[1],expectedNonce:process.argv[2]}); process.exitCode=2; } catch(error) { if(error.code!=="LOCK_BUSY") throw error; }`;
    const competing = spawnSync(process.execPath, ["--input-type=module", "--eval", script, target, owner.nonce], { encoding: "utf8", timeout: 10_000 });
    assert.equal(competing.status, 0, competing.stderr || String(competing.error ?? "Competing reconcile did not fail closed."));
    const ledger = await openLedger(layout);
    await ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor());
  });
  assert.equal((await (await openLedger(layout)).snapshot()).phase, "ORIENTING");
});
