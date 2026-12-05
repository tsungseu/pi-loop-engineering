import { ensureFixtureAuthority } from "../helpers/real-evidence.js";
import { acceptFixtureAgentResult as acceptAgentResult, completeFixtureWorker } from "../helpers/dispatch-process.js";
import { reduceLoopAuthority } from "../../src/core/activation.js";
import { sealWaveInput } from "../../src/core/manifests.js";
import { reviewedFixtureH1, reviewedFixtureIntegration } from "../helpers/real-evidence.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { AgentRequest, AgentResult, WaveInput } from "../../src/contracts/dispatch.js";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../../src/contracts/domain.js";
import type { H1Harness } from "../../src/contracts/harness.js";
import { atomicWriteJson, canonicalJsonBytes } from "../../src/core/atomic-json.js";
import {
  admitIntegration,
  canShareWave,
  reconcileDispatch,
  reserveDispatch,
  type DispatchReservation,
} from "../../src/core/dispatch.js";
import { sealH1, type H1Input } from "../../src/core/harness.js";
import { openLedger } from "../../src/core/ledger.js";
import { openRepositoryCoordinator } from "../../src/core/coordinator.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";

const execFileAsync = promisify(execFile);
const digest = (character: string): Digest => character.repeat(64) as Digest;

function gitEnv(): NodeJS.ProcessEnv {
  const separator = process.platform === "win32" ? ";" : ":";
  const extra = [dirname(process.execPath)];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    extra.push(join(systemRoot, "System32"), systemRoot);
    for (const gitDirectory of [
      process.env.LOCALAPPDATA === undefined ? "" : join(process.env.LOCALAPPDATA, "Programs", "Git", "cmd"),
      process.env.ProgramFiles === undefined ? "" : join(process.env.ProgramFiles, "Git", "cmd"),
    ]) {
      if (gitDirectory !== "") extra.push(gitDirectory);
    }
  }
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ""].join(separator), GIT_OPTIONAL_LOCKS: "0" };
}

test("parallel admission applies the symmetric read-write rule", () => {
  assert.equal(canShareWave({ reads: ["a"], writes: ["b"] }, { reads: ["c"], writes: ["d"] }), true);
  assert.equal(canShareWave({ reads: ["a"], writes: ["b"] }, { reads: ["b"], writes: ["d"] }), false);
  assert.equal(canShareWave({ reads: "UNKNOWN", writes: ["b"] }, { reads: ["c"], writes: ["d"] }), false);
});

async function seedWorkspace(t: TestContext): Promise<{ root: string; loopId: LoopId; h1: H1Harness; wave: WaveInput }> {
  const root = await mkdtemp(join(tmpdir(), "pai-dispatch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFileAsync("git", ["init", root], { env: gitEnv() });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  await writeFile(join(root, "src", "b.ts"), "export const b = 1;\n", "utf8");
  await writeFile(join(root, "src", "c.ts"), "export const c = 1;\n", "utf8");
  await execFileAsync("git", ["-C", root, "add", "."], { env: gitEnv() });
  await execFileAsync("git", [
    "-C", root, "-c", "user.name=PAI Tests", "-c", "user.email=pai@example.invalid",
    "commit", "-m", "seed",
  ], { env: gitEnv() });
  const { stdout } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"], { env: gitEnv() });
  const baseSha = stdout.trim();
  const loopId = parseLoopId("loop-dispatch-001");
  const layout = resolveLayout(root, loopId);
  await ensureFixtureAuthority(layout.workspaceRoot, layout.loopId);
  const ledger = await openLedger(layout);
  for (const phase of ["ORIENTING", "CONTRACTED", "PLANNED", "HARNESSING"] as const) {
    await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  }
  const waveContent = {
    schema_version: 1 as const,
    loop_id: loopId,
    wave_id: "wave-001",
    base_sha: baseSha,
    repository_identity_digest: digest("2"),
    source_manifest_digest: digest("3"),
    tree_manifest_digest: digest("4"),
    workspace_manifest_digest: digest("5"),
    artifact_manifest_digest: digest("6"),
    h1_policy_digest: digest("7"),
  };
  const wave: WaveInput = {
    ...waveContent,
    digest: sha256Hex(canonicalJsonBytes(waveContent)),
  };
  await atomicWriteJson(join(layout.harnessRoot, "wave-inputs", "wave-001.json"), wave);
  await ledger.transact("WAVE_INPUT", await ledger.cursor(), async () => wave);
  const h1Input: H1Input = {
    loopId,
    objective: "Implement bounded parallel work.",
    acceptance: ["Checks pass."],
    outOfScope: ["Release."],
    readablePaths: ["src/**"],
    writablePaths: ["src/**"],
    waveInputDigest: wave.digest,
    projectPolicyDigest: digest("8"),
    planDigest: digest("9"),
    environmentGates: [
      {
        gate_id: "static",
        node: "SOURCE_STATIC",
        owner: "LOOP_REQUIRED",
        depends_on: [],
        evidence_ids: ["E-1"],
        requires_new_action: false,
      },
    ],
    actors: [
      {
        actor_role: "worker",
        model_class: "coding",
        capabilities: ["source-write", "dispatch", "evidence-execution"],
      },
      {
        actor_role: "reviewer",
        model_class: "review",
        capabilities: ["dispatch"],
      },
      {
        actor_role: "delegator",
        model_class: "coding",
        capabilities: ["dispatch", "recursive-dispatch"],
      },
    ],
    capabilities: [
      { capability: "source-write", enforcement: "ORCHESTRATION_ONLY" },
      { capability: "dispatch", enforcement: "RUNTIME_ENFORCED" },
      { capability: "evidence-execution", enforcement: "RUNTIME_ENFORCED" },
      { capability: "external-write", enforcement: "HOST_ENFORCED" },
    ],
    budgets: { attempts: 2, reviews: 2, transitions: 20 },
    stopRules: ["Stop on drift."],
    resultSchemas: ["agent-result"],
  };
  const h1 = await reviewedFixtureH1(root, h1Input, ledger);
  await ledger.transition("IMPLEMENTING", "ACTIVE", await ledger.cursor());
  await atomicWriteJson(join(layout.harnessRoot, `h1-execution-r${String(h1.revision).padStart(3, "0")}.json`), h1);
  return { root, loopId, h1, wave };
}

function reservation(
  root: string,
  loopId: LoopId,
  h1: H1Harness,
  wave: WaveInput,
  overrides: Partial<DispatchReservation> = {},
): DispatchReservation {
  return {
    workspace: root,
    loopId,
    workItemId: "work-a",
    actorRole: "worker",
    objective: "Edit module A.",
    acceptance: ["Module A compiles."],
    dependencies: [],
    readSet: ["src/a.ts"],
    writeSet: ["src/a.ts"],
    worktree: root,
    waveInputDigest: wave.digest,
    h1Digest: h1.digest,
    completedWorkItemIds: [],
    mode: "persistent",
    ...overrides,
  };
}

function resultFor(request: AgentRequest, overrides: Partial<AgentResult> = {}): AgentResult {
  const content = {
    schema_version: 1 as const,
    request_id: request.request_id,
    loop_id: request.loop_id,
    work_item_id: request.work_item_id,
    attempt: request.attempt,
    actor_role: request.actor_role,
    wave_input_digest: request.wave_input_digest,
    h1_digest: request.h1_digest,
    fencing_token: request.fencing_token,
    status: "COMPLETED" as const,
    output_tree_digest: digest("a"),
    actual_read_set: Array.isArray(request.read_set) ? [...request.read_set] : [],
    actual_write_set: [...request.write_set],
    evidence_ids: [...request.required_evidence_ids],
    artifact_manifest_digest: digest("b"),
    summary: "Completed the bounded work item.",
    ...overrides,
  };
  return { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
}

async function seedLoopInRoot(
  root: string,
  loopId: LoopId,
): Promise<{ h1: H1Harness; wave: WaveInput }> {
  const layout = resolveLayout(root, loopId);
  await ensureFixtureAuthority(layout.workspaceRoot, layout.loopId);
  const ledger = await openLedger(layout);
  for (const phase of ["ORIENTING", "CONTRACTED", "PLANNED", "HARNESSING"] as const) {
    await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  }
  const { stdout } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"], { env: gitEnv() });
  const waveContent = {
    schema_version: 1 as const,
    loop_id: loopId,
    wave_id: `wave-${loopId}`,
    base_sha: stdout.trim(),
    repository_identity_digest: digest("2"),
    source_manifest_digest: digest("3"),
    tree_manifest_digest: digest("4"),
    workspace_manifest_digest: digest("5"),
    artifact_manifest_digest: digest("6"),
    h1_policy_digest: digest("7"),
  };
  const wave: WaveInput = {
    ...waveContent,
    digest: sha256Hex(canonicalJsonBytes(waveContent)),
  };
  await atomicWriteJson(join(layout.harnessRoot, "wave-inputs", `${wave.wave_id}.json`), wave);
  await ledger.transact("WAVE_INPUT", await ledger.cursor(), async () => wave);
  const h1Input: H1Input = {
    loopId,
    objective: "Implement bounded parallel work.",
    acceptance: ["Checks pass."],
    outOfScope: ["Release."],
    readablePaths: ["src/**"],
    writablePaths: ["src/**"],
    waveInputDigest: wave.digest,
    projectPolicyDigest: digest("8"),
    planDigest: digest("9"),
    environmentGates: [
      {
        gate_id: "static",
        node: "SOURCE_STATIC",
        owner: "LOOP_REQUIRED",
        depends_on: [],
        evidence_ids: ["E-1"],
        requires_new_action: false,
      },
    ],
    actors: [
      {
        actor_role: "worker",
        model_class: "coding",
        capabilities: ["source-write", "dispatch", "evidence-execution"],
      },
    ],
    capabilities: [
      { capability: "source-write", enforcement: "ORCHESTRATION_ONLY" },
      { capability: "dispatch", enforcement: "RUNTIME_ENFORCED" },
      { capability: "evidence-execution", enforcement: "RUNTIME_ENFORCED" },
      { capability: "external-write", enforcement: "HOST_ENFORCED" },
    ],
    budgets: { attempts: 2, reviews: 2, transitions: 20 },
    stopRules: ["Stop on drift."],
    resultSchemas: ["agent-result"],
  };
  const h1 = await reviewedFixtureH1(root, h1Input, ledger);
  await ledger.transition("IMPLEMENTING", "ACTIVE", await ledger.cursor());
  await atomicWriteJson(join(layout.harnessRoot, `h1-execution-r${String(h1.revision).padStart(3, "0")}.json`), h1);
  return { h1, wave };
}

test("cross-Loop path leases stay ACTIVE until accept or reconcile", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pai-dispatch-lease-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repository = join(base, "repository");
  const worktreeA = join(base, "worktree-a");
  const worktreeB = join(base, "worktree-b");
  await execFileAsync("git", ["init", repository], { env: gitEnv() });
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "src", "a.ts"), "export const a = 1;\n", "utf8");
  await execFileAsync("git", ["-C", repository, "add", "."], { env: gitEnv() });
  await execFileAsync("git", [
    "-C", repository, "-c", "user.name=PAI Tests", "-c", "user.email=pai@example.invalid",
    "commit", "-m", "seed",
  ], { env: gitEnv() });
  await execFileAsync("git", ["-C", repository, "worktree", "add", "-b", "wt-a", worktreeA], { env: gitEnv() });
  await execFileAsync("git", ["-C", repository, "worktree", "add", "-b", "wt-b", worktreeB], { env: gitEnv() });

  const loopA = parseLoopId("loop-lease-a");
  const loopB = parseLoopId("loop-lease-b");
  const seededA = await seedLoopInRoot(worktreeA, loopA);
  const seededB = await seedLoopInRoot(worktreeB, loopB);
  const coordinatorA = await openRepositoryCoordinator(worktreeA);
  const coordinatorB = await openRepositoryCoordinator(worktreeB);
  assert.equal(coordinatorA.root, coordinatorB.root);

  const first = await reserveDispatch(reservation(worktreeA, loopA, seededA.h1, seededA.wave, {
    workItemId: "work-a",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
    worktree: worktreeA,
  }));
  const activeAfterReserve = await coordinatorA.activeLeases();
  assert.ok(activeAfterReserve.some((lease) => lease.kind === "path" && lease.resources.includes("src/a.ts")));

  await assert.rejects(
    reserveDispatch(reservation(worktreeB, loopB, seededB.h1, seededB.wave, {
      workItemId: "work-b",
      writeSet: ["src/a.ts"],
      readSet: ["src/a.ts"],
      worktree: worktreeB,
    })),
    (error: unknown) => error instanceof LoopError && error.code === "DISPATCH_REJECTED",
  );

  await acceptAgentResult({
    workspace: worktreeA,
    result: resultFor(first, { status: "FAILED", summary: "Abandoned attempt.", actual_write_set: [] }),
  });
  const activeAfterAccept = await coordinatorA.activeLeases();
  assert.equal(activeAfterAccept.some((lease) =>
    lease.kind === "path" && lease.resources.includes("src/a.ts") && lease.loopId === loopA), false);

  const second = await reserveDispatch(reservation(worktreeB, loopB, seededB.h1, seededB.wave, {
    workItemId: "work-b",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
    worktree: worktreeB,
  }));
  assert.equal(second.work_item_id, "work-b");

  await assert.rejects(
    reserveDispatch(reservation(worktreeA, loopA, seededA.h1, seededA.wave, {
      workItemId: "work-a-2",
      writeSet: ["src/a.ts"],
      readSet: ["src/a.ts"],
      worktree: worktreeA,
    })),
    /DISPATCH_REJECTED/,
  );
  await completeFixtureWorker(worktreeB, second);
  await reconcileDispatch(worktreeB, loopB);
  const afterReconcile = await reserveDispatch(reservation(worktreeA, loopA, seededA.h1, seededA.wave, {
    workItemId: "work-a-2",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
    worktree: worktreeA,
  }));
  assert.equal(afterReconcile.work_item_id, "work-a-2");
});

test("Dispatch rejects unmet DAG dependencies", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "work-b",
      dependencies: ["work-a"],
      writeSet: ["src/b.ts"],
      readSet: ["src/b.ts"],
    })),
    (error: unknown) => error instanceof LoopError && error.code === "DISPATCH_REJECTED",
  );
});

test("Dispatch rejects UNKNOWN read sets against parallel work", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-a",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
  }));
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "work-b",
      writeSet: ["src/b.ts"],
      readSet: "UNKNOWN",
    })),
    /DISPATCH_REJECTED/,
  );
});

test("Dispatch rejects overlapping write sets in one wave", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-a",
    writeSet: ["src/shared.ts"],
    readSet: ["src/a.ts"],
  }));
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "work-b",
      writeSet: ["src/shared.ts"],
      readSet: ["src/b.ts"],
    })),
    /DISPATCH_REJECTED/,
  );
});

test("Dispatch rejects undeclared Worktree writes even when the caller omits them", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-undeclared",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
  }));
  await writeFile(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
  await writeFile(join(root, "src", "b.ts"), "export const b = 9;\n", "utf8");
  await assert.rejects(
    acceptAgentResult({
      workspace: root,
      result: resultFor(request, { actual_write_set: ["src/a.ts"] }),
      observedWriteSet: ["src/a.ts"],
    }),
    /DISPATCH_REJECTED|undeclared|independently observed/i,
  );
});

test("Dispatch admits disjoint writers and seals an immutable Agent bundle", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const first = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-a",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
  }));
  const second = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-b",
    writeSet: ["src/b.ts"],
    readSet: ["src/b.ts"],
  }));
  assert.notEqual(first.request_id, second.request_id);
  assert.ok(first.fencing_token >= 1);
  await writeFile(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
  const accepted = await acceptAgentResult({
    workspace: root,
    result: resultFor(first),
    observedWriteSet: ["src/a.ts"],
  });
  assert.match(accepted.bundle.digest, /^[0-9a-f]{64}$/u);
  const sealedPath = join(
    resolveLayout(root, loopId).harnessRoot,
    "attempts",
    first.work_item_id,
    String(first.attempt),
    "bundle.json",
  );
  const sealed = JSON.parse(await readFile(sealedPath, "utf8"));
  assert.equal(sealed.digest, accepted.bundle.digest);
  await writeFile(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
  const again = JSON.parse(await readFile(sealedPath, "utf8"));
  assert.equal(again.digest, accepted.bundle.digest);
});

test("Dispatch rejects actor denial, recursive delegation, and exhausted budgets", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, { actorRole: "stranger" })),
    /DISPATCH_REJECTED|AUTHORIZATION_REQUIRED/,
  );
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, { actorRole: "delegator" })),
    /DISPATCH_REJECTED/,
  );

  for (const attempt of [1, 2] as const) {
    const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "work-budget",
      writeSet: [`src/budget-${attempt}.ts`],
      readSet: [`src/budget-${attempt}.ts`],
    }));
    assert.equal(request.attempt, attempt);
    const failed = resultFor(request, { status: "FAILED", summary: "Attempt failed.", actual_write_set: [] });
    await acceptAgentResult({
      workspace: root,
      result: failed,
      observedWriteSet: [],
    });
  }
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "work-budget",
      writeSet: ["src/budget-3.ts"],
      readSet: ["src/budget-3.ts"],
    })),
    /DISPATCH_REJECTED/,
  );
});

test("persistent broker rejects session-only calls before writes", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const before = await readFile(resolveLayout(root, loopId).eventsJsonl);
  for (const writeSet of [[], ["src/a.ts"]]) await assert.rejects(reserveDispatch(reservation(root, loopId, h1, wave, { mode: "session-only", writeSet })), /DISPATCH_REJECTED/u);
  assert.deepEqual(await readFile(resolveLayout(root, loopId).eventsJsonl), before);
});

test("external writes require HOST_ENFORCED containment and an external-root lease", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const external = await mkdtemp(join(tmpdir(), "pai-dispatch-ext-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  await assert.rejects(
    reserveDispatch(reservation(root, loopId, h1, wave, {
      workItemId: "ext-a",
      writeSet: ["src/a.ts"],
      externalWriteRoots: [external],
    })),
    /DISPATCH_REJECTED/,
  );
  const admitted = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "ext-b",
    writeSet: ["src/a.ts"],
    externalWriteRoots: [external],
    hostEnforcedExternalWrite: true,
  }));
  assert.equal(admitted.work_item_id, "ext-b");
});

test("Dispatch rejects undeclared writes under a permitted external root", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const external = await mkdtemp(join(tmpdir(), "pai-dispatch-ext-write-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "ext-undeclared",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
    externalWriteRoots: [external],
    hostEnforcedExternalWrite: true,
  }));
  await writeFile(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
  await writeFile(join(external, "sneaky.txt"), "undeclared external write\n", "utf8");
  await assert.rejects(
    acceptAgentResult({
      workspace: root,
      result: resultFor(request, { actual_write_set: ["src/a.ts"] }),
      observedWriteSet: ["src/a.ts"],
    }),
    /DISPATCH_REJECTED|undeclared|independently observed/i,
  );
});

test("Dispatch external-root baselines survive a symlink path alias", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const external = await mkdtemp(join(tmpdir(), "pai-dispatch-ext-real-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(join(external, "seed.txt"), "baseline\n", "utf8");
  const aliasParent = await mkdtemp(join(tmpdir(), "pai-dispatch-ext-alias-"));
  t.after(() => rm(aliasParent, { recursive: true, force: true }));
  const alias = join(aliasParent, "link");
  try {
    const { symlink } = await import("node:fs/promises");
    await symlink(external, alias, process.platform === "win32" ? "junction" : undefined);
  } catch {
    t.skip("Creating a directory symlink/junction requires unavailable platform privileges.");
    return;
  }
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "ext-symlink",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
    externalWriteRoots: [alias],
    hostEnforcedExternalWrite: true,
  }));
  await writeFile(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
  // Unchanged seed.txt under the real path must not look like a new write via the alias.
  const accepted = await acceptAgentResult({
    workspace: root,
    result: resultFor(request, { actual_write_set: ["src/a.ts"] }),
  });
  assert.equal(accepted.result.actual_write_set.length, 1);
  assert.equal(accepted.result.actual_write_set[0], "src/a.ts");
});

test("Integration rejects WaveInput drift outside broker-tracked writes as stale", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-wave-drift",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
  }));
  await writeFile(join(root, "src", "a.ts"), "export const a = 7;\n", "utf8");
  const accepted = await acceptAgentResult({
    workspace: root,
    result: resultFor(request, { actual_write_set: ["src/a.ts"] }),
  });
  // Mutate a path outside the sealed write set / integrated writes so WaveInput freshness fails.
  await writeFile(join(root, "src", "c.ts"), "export const c = 99;\n", "utf8");
  const decision = await reviewedFixtureIntegration({
    workspace: root,
    loopId,
    bundleDigest: accepted.bundle.digest,
  });
  assert.equal(decision.admitted, false);
  if (!decision.admitted) assert.equal(decision.code, "STALE_AGENT_RESULT");
  assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "export const a = 7;\n");
});

test("Integration applies the sealed bundle exactly once into the live tree", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-apply",
    writeSet: ["src/a.ts"],
    readSet: ["src/a.ts"],
  }));
  await writeFile(join(root, "src", "a.ts"), "export const a = 42;\n", "utf8");
  const accepted = await acceptAgentResult({
    workspace: root,
    result: resultFor(request, { actual_write_set: ["src/a.ts"] }),
  });
  await writeFile(join(root, "src", "a.ts"), "export const a = 0;\n", "utf8");
  const first = await reviewedFixtureIntegration({
    workspace: root,
    loopId,
    bundleDigest: accepted.bundle.digest,
  });
  assert.equal(first.admitted, true);
  assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "export const a = 42;\n");
  const second = await reviewedFixtureIntegration({
    workspace: root,
    loopId,
    bundleDigest: accepted.bundle.digest,
  });
  assert.equal(second.admitted, false);
  if (!second.admitted) assert.equal(second.code, "DISPATCH_REJECTED");
  assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "export const a = 42;\n");
});

test("stale Agent results are ineligible after a conflicting integration", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const first = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-a",
    writeSet: ["src/shared.ts"],
    readSet: ["src/a.ts"],
  }));
  await writeFile(join(root, "src", "shared.ts"), "export const shared = 1;\n", "utf8");
  const acceptedA = await acceptAgentResult({
    workspace: root,
    result: resultFor(first, { actual_write_set: ["src/shared.ts"], actual_read_set: ["src/a.ts"] }),
    observedWriteSet: ["src/shared.ts"],
  });
  const second = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-b",
    writeSet: ["src/b.ts"],
    readSet: ["src/shared.ts"],
  }));
  await writeFile(join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
  const acceptedB = await acceptAgentResult({
    workspace: root,
    result: resultFor(second, { actual_write_set: ["src/b.ts"], actual_read_set: ["src/shared.ts"] }),
    observedWriteSet: ["src/b.ts"],
  });
  const integrated = await reviewedFixtureIntegration({
    workspace: root,
    loopId,
    bundleDigest: acceptedA.bundle.digest,
  });
  assert.equal(integrated.admitted, true);
  const stale = await reviewedFixtureIntegration({
    workspace: root,
    loopId,
    bundleDigest: acceptedB.bundle.digest,
  });
  assert.equal(stale.admitted, false);
  if (!stale.admitted) assert.equal(stale.code, "STALE_AGENT_RESULT");
});

test("Dispatch recovery completes Intent/Commit boundaries without duplicate dispatch", async (t) => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-recover",
    writeSet: ["src/c.ts"],
  }));
  await completeFixtureWorker(root, request);
  const recovery = await reconcileDispatch(root, loopId);
  assert.ok(recovery.openRequestIds.includes(request.request_id));
  const again = await reserveDispatch(reservation(root, loopId, h1, wave, {
    workItemId: "work-recover",
    writeSet: ["src/c.ts"],
  }));
  assert.equal(again.attempt, request.attempt + 1);
  assert.notEqual(again.request_id, request.request_id);
});

test("revocation after integration precheck prevents the actual sealed patch apply", async t => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const request = await reserveDispatch(reservation(root, loopId, h1, wave, { workItemId: "revoke-patch", writeSet: ["src/a.ts"], readSet: ["src/a.ts"] }));
  await writeFile(join(root, "src/a.ts"), "export const a = 42;\n");
  const accepted = await acceptAgentResult({ workspace: root, result: resultFor(request, { actual_write_set: ["src/a.ts"] }) });
  await writeFile(join(root, "src/a.ts"), "export const a = 1;\n");
  let announce!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  const operation = reviewedFixtureIntegration({ workspace: root, loopId, bundleDigest: accepted.bundle.digest, fault: async point => { if (point === "before-authority-commit") { announce(); await pause; } } });
  const denied = assert.rejects(operation, /authority|Authority|IMPLEMENT/);
  await entered; await reduceLoopAuthority(root, loopId, { source_write: false }); release(); await denied;
  assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), "export const a = 1;\n");
  await assert.rejects(readFile(join(resolveLayout(root, loopId).harnessRoot, "attempts", "revoke-patch", "1", "applied.json")), { code: "ENOENT" });
});

test("new committed WaveInput permits a later reviewed batch on the same source path", async t => {
  const { root, loopId, h1, wave } = await seedWorkspace(t);
  const run = async (item: string, harness: H1Harness, input: WaveInput, value: number) => {
    const request = await reserveDispatch(reservation(root, loopId, harness, input, { workItemId: item, writeSet: ["src/a.ts"], readSet: ["src/a.ts"] }));
    await writeFile(join(root, "src/a.ts"), `export const a = ${value};\n`);
    const accepted = await acceptAgentResult({ workspace: root, result: resultFor(request, { actual_write_set: ["src/a.ts"] }) });
    assert.equal((await reviewedFixtureIntegration({ workspace: root, loopId, bundleDigest: accepted.bundle.digest })).admitted, true);
  };
  await run("wave-one", h1, wave, 2);
  await execFileAsync("git", ["-C", root, "add", "src/a.ts"], { env: gitEnv() });
  await execFileAsync("git", ["-C", root, "-c", "user.name=PAI Tests", "-c", "user.email=pai@example.invalid", "commit", "-m", "first reviewed batch"], { env: gitEnv() });
  const head = (await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"], { env: gitEnv() })).stdout.trim();
  await assert.rejects(sealWaveInput({ root, loopId, waveId: "stale", repositoryId: "repository-001", baseSha: wave.base_sha, h1PolicyDigest: h1.project_policy_digest }), /current committed HEAD/);
  const next = await sealWaveInput({ root, loopId, waveId: "wave-two", repositoryId: "repository-001", baseSha: head, h1PolicyDigest: h1.project_policy_digest });
  const ledger = await openLedger(resolveLayout(root, loopId));
  for (const phase of ["VERIFYING", "REMEDIATING", "HARNESSING"] as const) await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  await ledger.transact("WAVE_INPUT", await ledger.cursor(), async () => next);
  const current = await reviewedFixtureH1(root, { loopId, objective: h1.objective, acceptance: h1.acceptance, outOfScope: h1.out_of_scope, readablePaths: h1.readable_paths, writablePaths: h1.writable_paths,
    waveInputDigest: next.digest, projectPolicyDigest: h1.project_policy_digest, planDigest: h1.plan_digest, environmentGates: h1.environment_gates, actors: h1.actors, capabilities: h1.capabilities, budgets: h1.budgets, stopRules: h1.stop_rules, resultSchemas: h1.result_schemas }, ledger);
  await ledger.transition("IMPLEMENTING", "ACTIVE", await ledger.cursor());
  // Remove all optional legacy projections: dispatch must use committed ledger truth.
  await rm(join(resolveLayout(root, loopId).harnessRoot, "wave-inputs"), { recursive: true, force: true });
  await rm(join(resolveLayout(root, loopId).harnessRoot, "h1-execution-r001.json"), { force: true });
  await run("wave-two", current, next, 3);
  assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), "export const a = 3;\n");
});
