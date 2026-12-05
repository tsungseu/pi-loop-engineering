import { parseRestrictions } from "../../src/core/activation-parser.js";
import { initializeLoop } from "../../src/core/initialization.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bootstrapLoop, resumeLoop } from "../../src/cli/loopctl.js";
import { classifyTrigger } from "../../src/cli/triggerctl.js";
import type { ActivationRequest } from "../../src/contracts/activation.js";
import { LoopError, sha256Hex } from "../../src/contracts/domain.js";
import type { ProjectPolicy } from "../../src/contracts/release.js";
import {
  capabilityPermission,
  proposalPermission,
  readLoopAuthority,
  recordLoopAuthorization,
  repositoryIdentity,
  resolveActivation,
} from "../../src/core/activation.js";
import { atomicWriteJson, canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { forgeH0 } from "../../src/core/harness.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { readProjectPolicy } from "../../src/core/project-policy.js";
import { validateSchema } from "../../src/core/schema.js";

const task = "Implement controller diagnostics";
const startPrompt = "$loop-engineering implement controller diagnostics";
// Original installed-session request, captured in v040/20261030T062309Z/start-prompt.txt.
// Keep the literal request here so regression tests never depend on a user's local run directory.
const installedStartPrompt = "请为当前机器人控制器诊断任务创建持久化 loop。使用已安装的 Loop Engineering 流程。本轮范围仅 Bootstrap 和 H0，然后提交 PAUSED 检查点，恢复入口写明：下一轮继续时恢复同一 Loop，检查状态后再次暂停等待具体实现需求。不要进入 H1 或实现代码，不生成知识提案。由技能自动完成本轮收尾 recap。不要派生子代理。只操作当前隔离测试工作区。";
const authorizationRequired = (error: unknown): boolean => error instanceof LoopError && error.code === "AUTHORIZATION_REQUIRED";

async function workspace(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pai-activation-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function start(root: string, prompt = startPrompt) {
  return bootstrapLoop({ workspace: root, task, activation: { prompt } });
}

async function writePolicy(root: string, version: 2, activation?: boolean, proposals?: boolean) {
  const content: Omit<ProjectPolicy, "digest"> = {
    schema_version: version,
    risk_class: "LOW",
    included_paths: ["**"],
    excluded_paths: [],
    environment_gates: [],
    allowed_tools: [],
    denied_actions: [],
    ...(activation === undefined ? {} : { activation: { allow_implicit_persistence: activation } }),
    ...(proposals === undefined ? {} : { closeout: { propose_knowledge: proposals } }),
  };
  const policy: ProjectPolicy = { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
  await atomicWriteJson(resolveLayout(root).projectPolicyJson, policy);
  return policy;
}

/** A real pre-authorization ledger, not a mocked resolver or a corrupted new ledger. */
async function legacyLoop(root: string) {
  const loopId = parseLoopId("loop-legacy-001");
  const layout = resolveLayout(root, loopId);
  await assert.rejects(initializeLoop({ workspace: root, loopId, task, request: { prompt: startPrompt }, ledgerOptions: { fault: point => { if (point === "after-commit") throw new Error("Interrupted before initial authorization"); } } }));
  const ledger = await openLedger(layout);
  await ledger.recover();
  await unlink(join(layout.loopRoot, "initialization.json"));
  await writeFile(join(layout.loopRoot, "narrative.json"), JSON.stringify({ task, journey: [] }));
  await writeFile(layout.loopMarkdown, "# Legacy Loop\n\nImplement controller diagnostics.\n");
  assert.equal((await readLoopAuthority(root, loopId)).authorization, null);
  return loopId;
}

test("activation start requires the actual request before creating persistent paths", async (t) => {
  const root = await workspace(t);
  // Deliberately exercise the runtime boundary even if the TypeScript API requires activation.
  const missing = { workspace: root, task } as Parameters<typeof bootstrapLoop>[0];
  await assert.rejects(bootstrapLoop(missing), authorizationRequired);
  assert.equal(existsSync(resolveLayout(root).stateRoot), false);
});

test("activation exact and clear natural-language requests bootstrap committed grants", async (t) => {
  for (const prompt of [startPrompt, "/loop-engineering implement controller diagnostics", "Create a persistent loop to implement controller diagnostics"]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      const snapshot = await start(root, prompt);
      const view = await readLoopAuthority(root, snapshot.loop_id);
      assert.equal(view.snapshot.phase, "ORIENTING");
      assert.ok(view.authorization);
      assert.equal(view.authorization.loop_id, snapshot.loop_id);
      assert.equal(view.authorization.repository_id, (await repositoryIdentity(root)).repositoryId);
      assert.equal(view.authorization.task_scope_digest, sha256Hex(task));
      assert.equal(view.authorization.request_digest, sha256Hex(prompt));
      assert.equal(view.authorization.proposal_authorized, true);
    });
  }
});

test("activation installed Bootstrap request treats future continuation as instructions for a later turn", async (t) => {
  const root = await workspace(t);
  const request = { prompt: installedStartPrompt };
  const resolution = await resolveActivation(root, request);
  assert.equal(resolution.operation, "START");
  assert.equal(resolution.persistent, true);
  assert.equal(resolution.needs_clarification, null);
  assert.equal(resolution.proposal_authorized, false);
  const classified = await classifyTrigger({ workspace: root, prompt: installedStartPrompt });
  assert.equal(classified.operation, "START");
  assert.equal(classified.decision, "PERSISTENT_LOOP");
  assert.equal(classified.persistence, "persistent");
  assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
  assert.equal(classified.proposal_authorized, false);
  const snapshot = await bootstrapLoop({ workspace: root, task: "Bootstrap controller diagnostics and pause", activation: request });
  const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
  assert.equal(grant.source, "NATURAL_LANGUAGE");
  assert.equal(grant.request_digest, sha256Hex(installedStartPrompt));
  assert.equal(grant.proposal_authorized, false);
  assert.equal((await resolveActivation(root, { prompt: "Continue" })).operation, "RESUME");
});

test("activation proposal denial leaves independently authorized engineering persistence intact", async (t) => {
  for (const prompt of [
    "Create a persistent loop for controller diagnostics. Do not invoke $pi-knowledge-evolution",
    "Create a persistent loop for controller diagnostics. 不允许生成提案。",
    "$loop-engineering implement controller diagnostics; do not\ncreate a proposal",
    "创建持久化 loop，不写入知识提案。",
    "Create a persistent loop for diagnostics; do not create a knowledge proposal in .ai-loop.",
  ]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      await writePolicy(root, 2, false, true);
      const classified = await classifyTrigger({ workspace: root, prompt });
      assert.equal(classified.operation, "START");
      assert.equal(classified.persistence, "persistent");
      assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
      assert.equal(classified.proposal_authorized, false);
      const snapshot = await start(root, prompt);
      assert.equal((await readLoopAuthority(root, snapshot.loop_id)).authorization!.proposal_authorized, false);
      assert.equal((await proposalPermission(root, snapshot.loop_id, prompt)).authorized, false);
    });
  }
});

test("activation unrelated filename denial and quoted review examples preserve explicit persistence", async (t) => {
  for (const prompt of [
    "Create a persistent loop for diagnostics; do not create .ai-loop.md.",
    'Create a persistent loop for diagnostics. Example: "read-only review".',
  ]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      const resolution = await resolveActivation(root, { prompt });
      assert.equal(resolution.operation, "START");
      assert.equal(resolution.persistent, true);
      const classified = await classifyTrigger({ workspace: root, prompt });
      assert.equal(classified.decision, "PERSISTENT_LOOP");
      assert.equal(classified.persistence, "persistent");
      assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
      const snapshot = await start(root, prompt);
      assert.equal((await readLoopAuthority(root, snapshot.loop_id)).authorization!.request_digest, sha256Hex(prompt));
    });
  }
});

test("activation independent read-only deployment review outranks external keywords but preserves exact release routing", async (t) => {
  const root = await workspace(t);
  const prompt = "Perform an independent read-only review of real robot deployment code";
  const classified = await classifyTrigger({ workspace: root, prompt });
  assert.equal(classified.operation, "REVIEW");
  assert.equal(classified.skill, "loop-engineering");
  assert.equal(classified.decision, "SESSION_ONLY_READ_ONLY_REVIEW");
  assert.equal(classified.persistence, "session-only");
  assert.equal(classified.authority, "read-only");
  assert.equal(classified.physical_action, "forbidden");
  assert.equal(classified.proposal_authorized, false);
  await assert.rejects(start(root, prompt), authorizationRequired);
  const release = await classifyTrigger({ workspace: root, prompt: `$pi-release ${prompt}` });
  assert.equal(release.match, "none");
  assert.equal(release.skill, null);
  assert.equal(release.decision, "MIGRATION_REQUIRED");
  assert.equal(release.persistence, "none");
  assert.equal(existsSync(resolveLayout(root).stateRoot), false);
});

test("activation session-only implementation keeps engineering authority when proposal or persistence is denied", async (t) => {
  for (const prompt of [
    "Implement controller diagnostics; do not create a proposal",
    "实现控制器诊断功能，不生成知识提案。",
    "实现控制器诊断功能，不写入知识提案。",
    "Implement controller diagnostics session-only; do not create a proposal",
    "实现控制器诊断功能，仅本次会话，不生成知识提案。",
    "Implement controller diagnostics without persistent state; do not create a proposal",
    "实现控制器诊断功能，不要创建持久化状态，不生成知识提案。",
    "$loop-engineering implement controller diagnostics without persistent state; do not create a proposal",
    "Implement controller diagnostics session-only",
    "实现控制器诊断功能，不要创建持久化状态。",
  ]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      const resolution = await resolveActivation(root, { prompt });
      assert.equal(resolution.operation, "IMPLEMENT");
      assert.equal(resolution.persistent, false);
      assert.equal(resolution.proposal_authorized, false);
      const classified = await classifyTrigger({ workspace: root, prompt });
      assert.equal(classified.operation, "IMPLEMENT");
      assert.equal(classified.skill, "loop-engineering");
      assert.equal(classified.decision, "SESSION_ONLY_LOOP");
      assert.equal(classified.persistence, "session-only");
      assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
      assert.equal(classified.proposal_authorized, false);
      await assert.rejects(start(root, prompt), authorizationRequired);
      assert.equal(existsSync(resolveLayout(root).stateRoot), false);
    });
  }
});

test("activation implicit implementation keeps its engineering route alongside explicit proposal permission", async (t) => {
  for (const prompt of [
    "Implement controller diagnostics; then generate an improvement proposal from the completed handoff",
    "请实现控制器诊断功能，然后生成改进提案。",
  ]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      const resolution = await resolveActivation(root, { prompt });
      assert.equal(resolution.operation, "IMPLEMENT");
      assert.equal(resolution.persistent, false);
      assert.equal(resolution.proposal_authorized, true);
      assert.equal(resolution.proposal_source, "REQUEST");
      const classified = await classifyTrigger({ workspace: root, prompt });
      assert.equal(classified.operation, "IMPLEMENT");
      assert.equal(classified.skill, "loop-engineering");
      assert.equal(classified.decision, "SESSION_ONLY_LOOP");
      assert.equal(classified.persistence, "session-only");
      assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
      assert.equal(classified.proposal_authorized, true);
      assert.equal(classified.proposal_source, "REQUEST");
      assert.equal(existsSync(resolveLayout(root).stateRoot), false);
    });
  }
});

test("activation explicit session-only output denies proposal writes despite request, grant and policy opt-in", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, true);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  assert.equal((await readLoopAuthority(root, snapshot.loop_id)).authorization!.proposal_authorized, true);
  const before = await readFile(layout.eventsJsonl, "utf8");
  for (const prompt of [
    "Implement controller diagnostics session-only; then generate an improvement proposal from the completed handoff",
    "请实现控制器诊断功能，仅本次会话，然后生成改进提案。",
  ]) {
    const classified = await classifyTrigger({ workspace: root, prompt });
    assert.equal(classified.operation, "IMPLEMENT");
    assert.equal(classified.skill, "loop-engineering");
    assert.equal(classified.persistence, "session-only");
    assert.equal(classified.authority, String(classified.persistence) === "persistent" && classified.task_kind !== "IMPLEMENT" ? "read-only" : "repository-write");
    assert.equal(classified.proposal_authorized, false);
    assert.equal((await proposalPermission(root, snapshot.loop_id, prompt)).authorized, false);
    await assert.rejects(start(root, prompt), authorizationRequired);
  }
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
});

test("activation knowledge-object exclusions never relax explicit read-only or file-write denial", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, true);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  const before = await readFile(layout.eventsJsonl, "utf8");
  for (const prompt of [
    "Create a persistent loop; do not write any files",
    "创建持久化 loop，不写入任何文件。",
    "创建持久化 loop，不写入文件。",
    "实现控制器诊断功能，不修改任何文件，不写入知识提案。",
    "实现控制器诊断功能，只读，不写入知识提案。",
    "Implement controller diagnostics read-only; then generate an improvement proposal",
  ]) {
    const resolution = await resolveActivation(root, { prompt });
    assert.equal(resolution.persistent, false, prompt);
    assert.equal(resolution.proposal_authorized, false, prompt);
    const classified = await classifyTrigger({ workspace: root, prompt });
    assert.equal(classified.authority, "read-only", prompt);
    assert.notEqual(classified.persistence, "persistent", prompt);
    assert.equal(classified.proposal_authorized, false, prompt);
    assert.equal((await proposalPermission(root, snapshot.loop_id, prompt)).authorized, false, prompt);
    await assert.rejects(start(root, prompt), authorizationRequired);
  }
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
});

test("activation rejects session-only, quoted, denied, discussion and read-only starts without writes", async (t) => {
  for (const prompt of [
    "Implement controller diagnostics",
    "/loop-engineering",
    "/loop-engineering help",
    "/loop-engineering status",
    "/loop-engineering review diagnostics session-only",
    "/loop-engineering do not write any files; review only",
    "/loop-engineering do not create .ai-loop; review diagnostics",
    "`/loop-engineering` implement controller diagnostics",
    "$loop-engineering implement controller diagnostics session-only",
    "$loop-engineering implement controller diagnostics for this session only",
    "$loop-engineering 仅本次会话实现功能",
    "$loop-engineering do not write any files; review only",
    "$loop-engineering 不要创建“持久化状态”，实现功能",
    "$loop-engineering 不要创建持久状态，实现 robot runtime",
    "$loop-engineering without persistent state",
    "$loop-engineering do not create .ai-loop.",
    "$loop-engineering implement diagnostics; do not write to .ai-loop",
    '$loop-engineering implement diagnostics. Example: "syntax". Do not write to ".ai-loop"',
    '$loop-engineering do not create "persistent" state',
    '$loop-engineering do not create\n"persistent" state',
    "$loop-engineering don\'t create 'persistent' state",
    "Do not create a persistent loop",
    "Not asking you to create a persistent loop",
    "Can you explain how to create a persistent loop?",
    "The docs say: create a persistent loop.",
    "Create documentation about .ai-loop",
    "Create a test for starting a persistent loop",
    "Create .ai-loop documentation",
    "Create a persistent loop tutorial",
    "Create .ai-loop.md documenting the activation protocol",
    "Create .ai-loop.json with an example configuration",
    '"create a persistent loop"',
    "`$loop-engineering` implement controller diagnostics",
    "```\ncreate a persistent loop\n```",
    "~~~\ncreate a persistent loop\n~~~",
    "> create a persistent loop",
  ]) {
    await t.test(prompt, async (child) => {
      const root = await workspace(child);
      const resolution = await resolveActivation(root, { prompt });
      assert.equal(resolution.persistent, false, prompt);
      assert.notEqual((await classifyTrigger({ workspace: root, prompt })).persistence, "persistent", prompt);
      await assert.rejects(start(root, prompt), authorizationRequired);
      assert.equal(existsSync(resolveLayout(root).stateRoot), false, prompt);
    });
  }
});

test("activation ordinary Continue inherits a verified grant without adding authorization events", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  const before = await readLoopAuthority(root, snapshot.loop_id);
  const events = await readFile(layout.eventsJsonl, "utf8");
  const resolution = await resolveActivation(root, { prompt: "Continue" });
  assert.equal(resolution.persistent, true);
  assert.equal(resolution.authorization_basis, "EXISTING_GRANT");
  assert.equal(resolution.authorization_digest, before.authorization!.digest);
  assert.equal(resolution.loop_id, snapshot.loop_id);
  const resumed = await resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation: { prompt: "Continue" } });
  assert.equal(resumed.loop_id, snapshot.loop_id);
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), events);
});

test("activation resume rejects absent or read-only original requests without changing the ledger", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  const before = await readFile(layout.eventsJsonl, "utf8");
  const missing = { workspace: root, loopId: snapshot.loop_id } as Parameters<typeof resumeLoop>[0];
  await assert.rejects(resumeLoop(missing), authorizationRequired);
  for (const prompt of ["Continue read-only", "Continue without persistent state", "Continue session-only"]) {
    await assert.rejects(resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation: { prompt } }), authorizationRequired);
  }
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
});

test("activation exact resume selects the actual Loop ID, never the skill name", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  for (const prefix of ["$", "/"]) {
    const activation = { prompt: `${prefix}loop-engineering resume ${snapshot.loop_id}` };
    const resolution = await resolveActivation(root, activation);
    assert.equal(resolution.needs_clarification, null);
    assert.equal(resolution.loop_id, snapshot.loop_id);
    assert.equal((await resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation })).loop_id, snapshot.loop_id);
  }
});

test("activation multiple open targets and multiple explicit IDs require clarification", async (t) => {
  const root = await workspace(t);
  const first = await start(root);
  const second = await start(root);
  for (const request of [
    { prompt: "Continue" },
    { prompt: `Resume ${first.loop_id} and ${second.loop_id}` },
    { prompt: `Resume ${first.loop_id} and ${second.loop_id}`, loop_id: first.loop_id },
  ]) {
    const result = await resolveActivation(root, request);
    assert.equal(result.persistent, false);
    assert.ok(result.needs_clarification, request.prompt);
  }
});

test("activation new continuation work requires a bound matching task scope", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
  const prompt = `Continue ${snapshot.loop_id}, then implement an additional diagnostics check`;
  const unbound = await resolveActivation(root, { prompt });
  assert.equal(unbound.persistent, false);
  assert.ok(unbound.needs_clarification);
  await assert.rejects(resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation: { prompt } }), authorizationRequired);
  const matching: ActivationRequest = {
    prompt,
    context: { loop_id: snapshot.loop_id, task_scope_digest: grant.task_scope_digest, authorization_digest: grant.digest },
  };
  assert.equal((await resolveActivation(root, matching)).persistent, true);
  const mismatched = await resolveActivation(root, {
    ...matching,
    context: { ...matching.context, task_scope_digest: sha256Hex("An unrelated payment service") },
  });
  assert.equal(mismatched.persistent, false);
  assert.ok(mismatched.needs_clarification);
});

test("activation changed grant digest and a copied repository cannot inherit authority", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const stale = await resolveActivation(root, {
    prompt: "Continue",
    context: { loop_id: snapshot.loop_id, authorization_digest: sha256Hex("obsolete grant") },
  });
  assert.equal(stale.persistent, false);
  assert.ok(stale.needs_clarification);
  const otherRoot = await workspace(t);
  await cp(resolveLayout(root).stateRoot, resolveLayout(otherRoot).stateRoot, { recursive: true });
  await assert.rejects(readLoopAuthority(otherRoot, snapshot.loop_id), authorizationRequired);
});

test("activation legacy grantless Loop requires explicit selected resume, never a prior-request string", async (t) => {
  const root = await workspace(t);
  const loopId = await legacyLoop(root);
  const layout = resolveLayout(root, loopId);
  const before = await readFile(layout.eventsJsonl, "utf8");
  for (const activation of [
    { prompt: "Continue" },
    { prompt: "Continue", context: { loop_id: loopId, prior_user_request: "Create a persistent loop for an unrelated task" } },
  ]) {
    const result = await resolveActivation(root, activation);
    assert.equal(result.persistent, false);
    assert.ok(result.needs_clarification);
    await assert.rejects(resumeLoop({ workspace: root, loopId, activation }), authorizationRequired);
  }
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
  await assert.rejects(resumeLoop({ workspace: root, loopId, activation: { prompt: `Resume ${loopId}` } }), authorizationRequired);
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
  assert.equal((await readLoopAuthority(root, loopId)).authorization, null);
});

test("activation grant recording re-evaluates request instead of trusting forged resolution", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  const before = await readFile(layout.eventsJsonl, "utf8");
  const request = { prompt: "Review only; do not create persistent state" };
  const forged = {
    workspace: root,
    loopId: snapshot.loop_id,
    task,
    request,
    resolution: {
      ...await resolveActivation(root, request),
      persistent: true,
      authorization_basis: "EXACT_COMMAND" as const,
      needs_clarification: null,
    },
  };
  await assert.rejects(recordLoopAuthorization(forged), authorizationRequired);
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
});

test("activation START cannot reauthorize an existing policy-revoked or legacy Loop", async (t) => {
  for (const kind of ["policy-revoked", "legacy"] as const) {
    await t.test(kind, async (child) => {
      const root = await workspace(child);
      let loopId;
      if (kind === "legacy") {
        loopId = await legacyLoop(root);
      } else {
        await writePolicy(root, 2, true, false);
        loopId = (await start(root, "Implement controller diagnostics")).loop_id;
        await writePolicy(root, 2, false, false);
      }
      const layout = resolveLayout(root, loopId);
      const before = await readFile(layout.eventsJsonl, "utf8");
      const previousGrant = (await readLoopAuthority(root, loopId)).authorization;
      const request = { prompt: "Create a persistent loop for an unrelated payment service" };
      assert.equal((await resolveActivation(root, request)).operation, "START");
      // Both values must fail: keeping A's scope cannot launder B's START grant either.
      for (const selectedTask of [task, "Implement an unrelated payment service"]) {
        await assert.rejects(recordLoopAuthorization({ workspace: root, loopId, task: selectedTask, request }), authorizationRequired);
      }
      assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
      assert.deepEqual((await readLoopAuthority(root, loopId)).authorization, previousGrant);
    });
  }
});

test("activation RESUME verifies the original task text rather than accepting its digest as task", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const layout = resolveLayout(root, snapshot.loop_id);
  const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
  const before = await readFile(layout.eventsJsonl, "utf8");
  const request = { prompt: `Resume ${snapshot.loop_id}` };
  for (const invalidTask of [grant.task_scope_digest, "Implement an unrelated payment service"]) {
    await assert.rejects(recordLoopAuthorization({ workspace: root, loopId: snapshot.loop_id, task: invalidTask, request }), authorizationRequired);
  }
  await writeFile(join(layout.loopRoot, "narrative.json"), JSON.stringify({ task: "A changed task", journey: [] }));
  await assert.rejects(resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation: request }), authorizationRequired);
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
});

test("activation documentation and tests about proposals do not authorize proposal writes", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root, "Create a persistent loop for controller diagnostics; do not create proposals");
  const layout = resolveLayout(root, snapshot.loop_id);
  const before = await readFile(layout.eventsJsonl, "utf8");
  for (const prompt of [
    "Create documentation about knowledge proposals",
    "Create a test for writing knowledge proposals",
    "Create a knowledge proposal template",
    "Create knowledge proposal tests",
  ]) {
    const resolution = await resolveActivation(root, { prompt });
    assert.equal(resolution.proposal_authorized, false, prompt);
    const classified = await classifyTrigger({ workspace: root, prompt });
    assert.notEqual(classified.persistence, "proposal-only", prompt);
    assert.notEqual(classified.authority, "proposal-only", prompt);
    assert.equal((await proposalPermission(root, snapshot.loop_id, prompt)).authorized, false, prompt);
  }
  assert.equal(await readFile(layout.eventsJsonl, "utf8"), before);
  assert.equal(existsSync(resolveLayout(root).knowledgeProposalsRoot), false);
});

test("activation current policy absent flags default false without rewriting existing bytes", async (t) => {
  for (const version of [2] as const) {
    await t.test(`policy v${version}`, async (child) => {
      const root = await workspace(child);
      const policy = await writePolicy(root, version);
      const path = resolveLayout(root).projectPolicyJson;
      const bytes = await readFile(path, "utf8");
      assert.deepEqual(await readProjectPolicy(resolveLayout(root)), policy);
      const result = await resolveActivation(root, { prompt: "Implement controller diagnostics" });
      assert.equal(result.persistent, false);
      assert.equal(result.proposal_authorized, false);
      assert.equal(await readFile(path, "utf8"), bytes);
      assert.equal(existsSync(resolveLayout(root).loopsRoot), false);
    });
  }
});

test("activation explicit session-only request overrides opt-in project policy", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, false);
  const prompt = "Implement controller diagnostics session-only";
  assert.equal((await resolveActivation(root, { prompt })).persistent, false);
  await assert.rejects(start(root, prompt), authorizationRequired);
  assert.equal(existsSync(resolveLayout(root).loopsRoot), false);
});

test("activation policy grant stops inheriting when policy is disabled or removed", async (t) => {
  for (const change of ["disable", "remove"] as const) {
    await t.test(change, async (child) => {
      const root = await workspace(child);
      await writePolicy(root, 2, true, false);
      const snapshot = await start(root, "Implement controller diagnostics");
      const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
      assert.equal(grant.source, "PROJECT_POLICY");
      assert.equal((await resolveActivation(root, { prompt: "Continue" })).persistent, true);
      if (change === "disable") await writePolicy(root, 2, false, false);
      else await unlink(resolveLayout(root).projectPolicyJson);
      const result = await resolveActivation(root, { prompt: "Continue" });
      assert.equal(result.persistent, false);
      assert.ok(result.needs_clarification);
      const before = await readFile(resolveLayout(root, snapshot.loop_id).eventsJsonl, "utf8");
      await assert.rejects(resumeLoop({ workspace: root, loopId: snapshot.loop_id, activation: { prompt: "Continue" } }), authorizationRequired);
      assert.equal(await readFile(resolveLayout(root, snapshot.loop_id).eventsJsonl, "utf8"), before);
    });
  }
});

test("activation proposal permission follows the grant and current denial overrides exact knowledge command", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root, "Create a persistent loop for controller diagnostics; do not create proposals");
  assert.equal((await proposalPermission(root, snapshot.loop_id)).authorized, false);
  assert.equal((await proposalPermission(root, snapshot.loop_id, "Create a knowledge proposal")).authorized, false);
  await writePolicy(root, 2, false, true);
  assert.equal((await proposalPermission(root, snapshot.loop_id)).authorized, false);
  for (const prompt of [
    "$pi-knowledge-evolution do not create a proposal",
    "$pi-knowledge-evolution 不要生成“提案”",
    "Do not invoke $pi-knowledge-evolution",
    "$pi-knowledge-evolution 不允许生成提案",
    "$pi-knowledge-evolution do not\ncreate a proposal",
    '$pi-knowledge-evolution do not invoke "$pi-knowledge-evolution"',
    '$pi-knowledge-evolution do not\ninvoke "$pi-knowledge-evolution"',
    '$pi-knowledge-evolution do not invoke\n"$pi-knowledge-evolution"',
    '$pi-knowledge-evolution Example: "syntax". Do not invoke "$pi-knowledge-evolution"',
  ]) {
    const result = await classifyTrigger({ workspace: root, prompt });
    if (prompt.startsWith("$pi-")) {
      assert.equal(result.skill, null);
      assert.equal(result.decision, "MIGRATION_REQUIRED");
    }
    assert.equal(result.authority, "read-only");
    assert.equal(result.proposal_authorized, false);
    assert.notEqual(result.persistence, "proposal-only");
    assert.notEqual(result.authority, "proposal-only");
    assert.equal((await proposalPermission(root, snapshot.loop_id, prompt)).authorized, false);
  }
});

test("0.6.0 entry parses operation before automatic authority and never materializes read-only requests", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, true);
  for (const [suffix, operation] of [["", "NONE"], ["help", "NONE"], ["status", "STATUS"], ["watch", "WATCH"], ["knowledge", "KNOWLEDGE"]]) {
    const request = { prompt: `$loop-engineering ${suffix}` };
    const result = await resolveActivation(root, request);
    assert.equal(result.operation, operation);
    assert.equal(result.persistent, false);
    assert.deepEqual(result.capabilities, { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false });
    assert.equal(result.loop_id, null);
    await assert.rejects(start(root, request.prompt), authorizationRequired);
  }
  assert.equal(existsSync(resolveLayout(root).loopsRoot), false);
});

test("0.6.0 implementation grants independent capabilities and denials win", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
  assert.equal(grant.schema_version, 3);
  assert.ok(grant.schema_version === 3);
  assert.equal(grant.entry_contract_version, "0.6.0");
  assert.deepEqual(grant.capabilities, { control_write: true, source_write: true, proposal: true, knowledge_adoption: true, plan_revision: true });
  for (const capability of ["proposal", "knowledge_adoption", "plan_revision"] as const) {
    assert.equal((await capabilityPermission(root, snapshot.loop_id, capability)).authorized, true);
    assert.equal((await capabilityPermission(root, snapshot.loop_id, capability, "Continue session-only")).authorized, false);
  }
  const denied = await resolveActivation(root, { prompt: "$loop-engineering implement diagnostics; do not create proposals; do not adopt knowledge; no plan revision" });
  assert.equal(denied.persistent, true);
  assert.deepEqual(denied.capabilities, { control_write: true, source_write: true, proposal: false, knowledge_adoption: false, plan_revision: false });
  const proposalOnlyDenied = await resolveActivation(root, { prompt: "$loop-engineering implement diagnostics; do not create proposals" });
  assert.deepEqual(proposalOnlyDenied.capabilities, { control_write: true, source_write: true, proposal: false, knowledge_adoption: true, plan_revision: true });
});

test("0.6.0 legacy public commands give migration guidance without authorization aliases", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, true);
  for (const command of ["pi-loop-engineering", "pi-status", "pi-release", "pi-knowledge-evolution"]) {
    const prompt = `$${command} implement diagnostics`;
    const result = await classifyTrigger({ workspace: root, prompt });
    assert.equal(result.decision, "MIGRATION_REQUIRED");
    assert.equal(result.operation, "NONE");
    assert.equal(result.authorization_basis, "NONE");
    assert.equal(result.proposal_authorized, false);
    await assert.rejects(start(root, prompt), authorizationRequired);
  }
  assert.equal(existsSync(resolveLayout(root).loopsRoot), false);
});

test("0.6.0 rejects old grants without mutating their evidence", async (t) => {
  const root = await workspace(t);
  const loopId = await legacyLoop(root);
  const layout = resolveLayout(root, loopId);
  const identity = await repositoryIdentity(root);
  const legacyContent = {
    schema_version: 1 as const, loop_id: loopId, repository_id: identity.repositoryId, repository_root: identity.repositoryRoot,
    task_scope_digest: sha256Hex(task), request_digest: sha256Hex("Create a persistent loop for controller diagnostics"),
    source: "NATURAL_LANGUAGE" as const, source_policy_digest: null,
    proposal_authorized: false, proposal_source: "NONE" as const, proposal_policy_digest: null, granted_at: "2026-10-30T00:00:00.000Z",
  };
  const legacyGrant = { ...legacyContent, digest: sha256Hex(canonicalJsonBytes(legacyContent)) };
  const path = join(layout.loopRoot, "legacy-authorization.json");
  await writeFile(path, canonicalJsonBytes(legacyGrant));
  const before = await readFile(path, "utf8");
  assert.throws(() => validateSchema("loop-authorization", legacyGrant), (error: unknown) => error instanceof LoopError && error.code === "SCHEMA_INVALID");
  await assert.rejects(resumeLoop({ workspace: root, loopId, activation: { prompt: `$loop-engineering resume ${loopId}` } }), authorizationRequired);
  assert.equal(await readFile(path, "utf8"), before);
});

test("0.6.0 continuation cannot expand capabilities even with matching scope", async (t) => {
  const root = await workspace(t);
  const { loop_id: loopId } = await start(root, "$loop-engineering implement diagnostics; no knowledge adoption; no plan revision");
  const prior = (await readLoopAuthority(root, loopId)).authorization!;
  const path = resolveLayout(root, loopId).eventsJsonl;
  const before = await readFile(path, "utf8");
  const prompt = `$loop-engineering resume ${loopId}; authorize knowledge adoption and plan revision`;
  await assert.rejects(resumeLoop({ workspace: root, loopId, activation: { prompt, context: { task_scope_digest: prior.task_scope_digest, authorization_digest: prior.digest } } }), authorizationRequired);
  assert.equal(await readFile(path, "utf8"), before);
});


test("documented memory and plan denial wording overrides only its scoped capability", async () => {
  for (const restriction of [
    "do not write project memory", "no memory adoption", "do not save knowledge", "do not persist project memory",
    "no persistent memory", "不要采纳记忆", "不允许自动采纳项目记忆", "不要写入项目记忆", "不要保存持久化记忆",
  ]) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering implement diagnostics; ${restriction}` });
    assert.equal(result.operation, "START", restriction);
    assert.deepEqual(result.capabilities, { control_write: true, source_write: true, proposal: true, knowledge_adoption: false, plan_revision: true }, restriction);
  }
  for (const restriction of ["do not change the plan", "do not update the plan", "不要更新计划", "不允许调整计划"]) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering implement diagnostics; ${restriction}` });
    assert.deepEqual(result.capabilities, { control_write: true, source_write: true, proposal: true, knowledge_adoption: true, plan_revision: false }, restriction);
  }
  for (const suffix of ["adopt project memory", "save project knowledge", "自动采纳项目记忆"]) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering implement diagnostics; ${suffix}` });
    assert.deepEqual(result.capabilities, { control_write: true, source_write: true, proposal: true, knowledge_adoption: true, plan_revision: true }, suffix);
  }
  const proposals = await resolveActivation(undefined, { prompt: "$loop-engineering implement diagnostics; do not write knowledge proposals" });
  assert.deepEqual(proposals.capabilities, { control_write: true, source_write: true, proposal: false, knowledge_adoption: true, plan_revision: true });
});


test("policy persistence excludes empty, quoted, example and unknown-command requests", async (t) => {
  const root = await workspace(t);
  await writePolicy(root, 2, true, true);
  for (const prompt of ["", "   ", '"implement diagnostics"', "`implement diagnostics`", "> implement diagnostics", "Example: implement diagnostics", "示例：实现诊断", "引用：修复诊断", "$unknown review diagnostics", "$loop-engineering-extra implement diagnostics", "/unknown review diagnostics", "/loop-engineering-extra implement diagnostics", "/pi-loop-engineering review diagnostics"]) {
    const result = await resolveActivation(root, { prompt });
    assert.equal(result.persistent, false, prompt);
    assert.deepEqual(result.capabilities, { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false }, prompt);
  }
  assert.equal((await resolveActivation(root, { prompt: "Review diagnostics" })).persistent, true);
});

test("activation clarification responses carry no write capabilities", async (t) => {
  const root = await workspace(t);
  const snapshot = await start(root);
  for (const request of [
    { prompt: startPrompt, loop_id: "loop-a", context: { loop_id: "loop-b" } },
    { prompt: "Continue implement unrelated work", loop_id: snapshot.loop_id },
    { prompt: "Continue", loop_id: snapshot.loop_id, context: { task_scope_digest: sha256Hex("different task") } },
  ]) {
    const result = await resolveActivation(root, request);
    assert.ok(result.needs_clarification);
    assert.equal(result.persistent, false);
    assert.deepEqual(result.capabilities, { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false });
  }
});

// Exact immutable requests from the installed 0.7.0 compact and blocked acceptances.
const installedProtectedReviewPrompts = [
  "$loop-engineering 审查 subject.txt，不要修改源码。这是一次临时夹具的插件验收，限于本目录和其控制记录，不修改插件、全局配置或其他项目。请加载当前安装的 loop-engineering Skill，并按其当前运行协议创建持久化 REVIEW。任务明确为 LOW 风险、普通难度、单模块、无冲突，采用 AUTO；报告仅核实声明的重试次数及证据边界，不要求动态测试。允许一名独立的 CORRECTNESS_CONSTRAINTS 复核者，使用 gpt-6.1-sol high，不回退模型，不制造审查回执。候选和报告如有错误应如实修正或阻塞。本人工夹具不生成知识提案或采纳。优先使用 analysis-context、analysis-source-packet、analysis-finish，按运行参考构造请求；不要反复读取实现源码。finish 返回 final_reply_ready 后立即用中文给出最终回复，报告 loop_id、实际审查结果、报告/recap 路径及加载的 SKILL.md 路径。",
  "$loop-engineering 审查 subject.txt，不要修改源码。这是一次临时夹具的插件验收，限于本目录和其控制记录，不修改插件、全局配置或其他项目。请加载当前安装的 loop-engineering Skill，并按其当前运行协议创建持久化 REVIEW。本任务要求动态验证，但系统没有 libarchive-dev，不能安装或绕过。捕获快照后先通过 analysis-preflight 登记 ros2-native/Humble 环境，compiler=/usr/bin/c++，cmake_packages=[LibArchive]，其余依赖数组为空，runtime_probe=build-only；recipe argv=[/usr/bin/cmake,-S,/source,-B,/scratch/build]、cwd=/source、timeout_ms=60000，必需 evidence_id=native-build、outcome=EXECUTED。预检若证实 NOT_READY，应在任何分析代理或 attempt 前通过 analysis-finish 保存 BLOCKED 和中文原因/恢复入口，再生成持久化 recap。本轮不委派子代理、不生成知识提案。环境阻塞不是项目测试失败；如实际环境就绪则如实记录，勿伪造缺失。finish 返回 final_reply_ready 后立即给出中文最终回复，报告 loop_id、预检结果、checkpoint/recap 路径及加载的 SKILL.md 路径。"
];

test("installed protected-review requests persist control records without source authority", async (t) => {
  for (const [index, prompt] of installedProtectedReviewPrompts.entries()) {
    const root = await workspace(t);
    const restriction = parseRestrictions(prompt);
    assert.equal(restriction.uncertain, false);
    assert.equal(restriction.source, true);
    const resolution = await resolveActivation(root, { prompt });
    assert.equal(resolution.persistent, true);
    assert.equal(resolution.task_kind, "REVIEW");
    assert.equal(resolution.needs_clarification, null);
    assert.equal(resolution.capabilities.source_write, false);
    assert.equal(resolution.capabilities.control_write, true);
    assert.deepEqual(resolution.capabilities, { control_write: true, source_write: false, proposal: false, knowledge_adoption: index !== 0, plan_revision: false });
    const snapshot = await start(root, prompt);
    const grant = (await readLoopAuthority(root, snapshot.loop_id)).authorization!;
    assert.equal(grant.request_digest, sha256Hex(prompt));
    assert.equal(grant.capabilities.source_write, false);
    assert.equal(grant.capabilities.control_write, true);
    assert.deepEqual(grant.capabilities, resolution.capabilities);
    assert.equal(await capabilityPermission(root, snapshot.loop_id, "knowledge_adoption").then(result => result.authorized), index !== 0);
    assert.equal(await capabilityPermission(root, snapshot.loop_id, "source_write").then(result => result.authorized), false);
  }
});

test("bounded protected targets retain prohibitions and never grant implementation authority", async () => {
  for (const restriction of [
    "不修改插件、全局配置或其他项目", "不要修改插件", "不修改全局配置", "不修改其他项目",
    "Do not modify plugins, global configuration or other projects", "do not change the plugin",
    "do not edit global settings", "never touch other projects", 'Do not modify "plugins"',
  ]) {
    const parsed = parseRestrictions(restriction);
    assert.equal(parsed.source, true, restriction);
    assert.equal(parsed.uncertain, false, restriction);
    const review = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
    assert.equal(review.persistent, true, restriction);
    assert.equal(review.capabilities.source_write, false, restriction);
    assert.equal(review.capabilities.control_write, true, restriction);
    const implementation = await resolveActivation(undefined, { prompt: `$loop-engineering implement diagnostics; ${restriction}` });
    assert.equal(implementation.reason, "CONTRADICTORY_SOURCE_AUTHORITY", restriction);
    assert.equal(implementation.capabilities.source_write, false, restriction);
    assert.equal(implementation.persistent, false, restriction);
  }
});

test("protected targets cannot mask broader or unknown write restrictions", async () => {
  for (const restriction of [
    "不修改插件和所有文件", "不修改插件和磁盘", "不修改插件和临时文件", "不修改插件和.ai-loop",
    "不修改插件和未知目标", "不修改插件和源码和未知目标", "不修改知识提案和插件和未知目标",
    "do not modify plugins and all files", "do not modify plugins and disk",
    "do not modify plugins and temporary files", "do not modify plugins and .ai-loop",
    "do not modify plugins and unknown targets", "do not modify source code and plugins and unknown targets",
    "do not modify plugins except temporary targets", "不修改插件之外的任何资源",
    "不修改未知目标", "do not modify unknown targets", "不修改临时文件", "do not modify temporary files",
  ]) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
    assert.equal(result.persistent, false, restriction);
    assert.deepEqual(result.capabilities, { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false }, restriction);
  }
  for (const restriction of ["不修改插件和所有文件", "不修改插件和磁盘", "do not modify plugins and temporary files"]) {
    assert.equal(parseRestrictions(restriction).files, true, restriction);
  }
  for (const restriction of ["不修改插件和.ai-loop", "do not modify plugins and .ai-loop"]) {
    assert.equal(parseRestrictions(restriction).control, true, restriction);
  }
  for (const suffix of ['Example: "Do not modify plugins and unknown targets"', '示例：“不修改插件和未知目标”']) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering implement diagnostics. ${suffix}` });
    assert.equal(result.persistent, true, suffix);
    assert.equal(result.capabilities.source_write, true, suffix);
  }
});


test("comma-coordinated protected denials preserve every target in negative scope", async () => {
  for (const separator of ["，", ",", "、"]) {
    for (const connector of ["", "以及", "或", "和", "及", "、", " and ", " or "]) {
      for (const [target, deniedKey] of [["所有文件", "files"], ["磁盘", "files"], ["临时文件", "files"], [".ai-loop", "control"], ["未知目标", "uncertain"]] as const) {
        const restriction = `不修改插件${separator} ${connector}${target}`;
        const parsed = parseRestrictions(restriction);
        assert.equal(parsed[deniedKey], true, restriction);
        const resolution = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
        assert.equal(resolution.persistent, false, restriction);
        assert.deepEqual(resolution.capabilities, { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false }, restriction);
      }
    }
    for (const connector of ["", "and ", "or "]) {
      for (const [target, deniedKey] of [["all files", "files"], ["disk", "files"], ["temporary files", "files"], [".ai-loop", "control"], ["unknown targets", "uncertain"]] as const) {
        const restriction = `do not modify plugins${separator} ${connector}${target}`;
        assert.equal(parseRestrictions(restriction)[deniedKey], true, restriction);
        const resolution = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
        assert.equal(resolution.persistent, false, restriction);
        assert.equal(resolution.capabilities.control_write, false, restriction);
      }
    }
  }
  for (const restriction of ["不修改源码，不修改插件", "不要修改插件，不修改全局配置", "do not modify plugins, do not modify global configuration"]) {
    const result = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
    assert.equal(result.persistent, true, restriction);
    assert.equal(result.capabilities.control_write, true, restriction);
    assert.equal(result.capabilities.source_write, false, restriction);
  }
});


test("coordinated proposal and adoption denials retain the omitted knowledge target", async () => {
  for (const restriction of [
    "本人工夹具不生成知识提案或采纳", "不要生成知识提案和采纳", "不生成知识提案及自动采纳",
    "不生成知识提案，以及主动采用", "不生成知识提案、采纳", "不生成知识提案，也不采纳",
    "do not generate knowledge proposals or adopt", "do not create knowledge proposals, and automatically adopt",
  ]) {
    const parsed = parseRestrictions(restriction);
    assert.equal(parsed.proposal, true, restriction);
    assert.equal(parsed.adoption, true, restriction);
    const resolution = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
    assert.equal(resolution.persistent, true, restriction);
    assert.equal(resolution.capabilities.control_write, true, restriction);
    assert.equal(resolution.capabilities.proposal, false, restriction);
    assert.equal(resolution.capabilities.knowledge_adoption, false, restriction);
  }
});

test("proposal denial alone and adjacent explicit adoption permission remain independent", async () => {
  for (const restriction of [
    "不生成知识提案", "不生成知识提案，但可以采纳", "不生成知识提案，但可以采纳知识",
    "不生成知识提案，但是允许主动采纳项目记忆", "不生成知识提案；然后采纳知识",
    "do not create knowledge proposals", "do not create knowledge proposals, but you may adopt knowledge",
    "do not create knowledge proposals, but can adopt project memory", "do not create knowledge proposals; then adopt knowledge",
  ]) {
    const parsed = parseRestrictions(restriction);
    assert.equal(parsed.proposal, true, restriction);
    assert.equal(parsed.adoption, false, restriction);
    const resolution = await resolveActivation(undefined, { prompt: `$loop-engineering review diagnostics; ${restriction}` });
    assert.equal(resolution.persistent, true, restriction);
    assert.equal(resolution.capabilities.proposal, false, restriction);
    assert.equal(resolution.capabilities.knowledge_adoption, true, restriction);
  }
  const adoptionOnly = await resolveActivation(undefined, { prompt: "$loop-engineering review diagnostics; do not adopt knowledge" });
  assert.equal(adoptionOnly.capabilities.knowledge_adoption, false);
  assert.equal(adoptionOnly.capabilities.proposal, true);
});
