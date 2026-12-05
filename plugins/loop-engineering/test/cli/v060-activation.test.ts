import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyTrigger } from "../../src/cli/triggerctl.js";
import { readLoopAuthority } from "../../src/core/activation.js";
import { validateSchema } from "../../src/core/schema.js";
import { parseLoopId } from "../../src/core/paths.js";
import type { AuthorizationCapability } from "../../src/contracts/activation.js";
const cli = fileURLToPath(new URL("../../src/cli/loopctl.js", import.meta.url));
// Literal original request from the installed-Skill acceptance run. Keep it
// self-contained so this regression does not depend on the user's /var/tmp tree.
const installedReviewPrompt = "$loop-engineering 审查项目实现进度及缺陷解决；不要修改源码。此次本地验收的任务范围仅限完成持久化 REVIEW 初始化并停在 ORIENTING。请加载当前安装的 loop-engineering Skill，使用真实原始请求完成 classify/start，返回 loop_id、task_kind、stage、source_write 和已加载的 SKILL.md 绝对路径。本轮不委派子代理。审查输入仅 subject.txt。";
const cases: [string, "IMPLEMENT" | "PLAN" | "REVIEW" | null, boolean, AuthorizationCapability?][] = [
  ["审查项目实现进度及缺陷解决", "REVIEW", true], ["只审查，不修改源码", "REVIEW", true],
  ["不修改源码，只审查", "REVIEW", true], ["plan the runtime", "PLAN", true], ["review but do not fix source code", "REVIEW", true],
  ["审查并修复缺陷", "IMPLEMENT", true], ["修复缺陷后审查实现", "IMPLEMENT", true], ["review and fix the controller", "IMPLEMENT", true],
  ["fix the controller and review", "IMPLEMENT", true], ["审查报告中的“修复缺陷”建议，不修改源码", "REVIEW", true],
  ["an ambiguous task", "REVIEW", true], ["", null, false], ["help", null, false], ["status", null, false], ["watch", null, false],
  ["knowledge", null, false], ["审查，不写任何文件", "REVIEW", false], ["review session-only", "REVIEW", false],
  ["implement; do not modify source", "IMPLEMENT", false],
  ["审查，不要修改任何文件", "REVIEW", false], ["审查，不要写任何文件", "REVIEW", false],
  ["review; do not write files", "REVIEW", false], ["review; do not change any files", "REVIEW", false],
  ["审查，不得写入任何文件", "REVIEW", false], ["审查，禁止创建任何文件", "REVIEW", false],
  ["审查，不允许保存文件", "REVIEW", false], ["审查，勿改动所有文件", "REVIEW", false],
  ["review; never create files", "REVIEW", false], ["review; don't edit any files", "REVIEW", false],
  ["审查，不要修改源码", "REVIEW", true], ["review; do not modify source files", "REVIEW", true],
  ["implement diagnostics without changing source code", "IMPLEMENT", false],
  ["实现诊断，不改源码", "IMPLEMENT", false],
  ["review and fix the code; no source changes", "IMPLEMENT", false],
  ["review; no files should be written", "REVIEW", false],
  ["review the project; do not create any new files", "REVIEW", false],
  ["review the controller; do not create or modify any files", "REVIEW", false],
  ["审查控制器，不要写入或修改任何文件", "REVIEW", false],
  ["review without writing any files", "REVIEW", false],
  ["implement the fix; do not edit any files", "IMPLEMENT", false],
  ["实现修复，禁止创建任何文件", "IMPLEMENT", false],
  ['implement diagnostics without changing "source code"', "IMPLEMENT", false],
  ['实现诊断，不改“源码”', "IMPLEMENT", false],
  ['review; no "files" should be written', "REVIEW", false],
  ['review; do not create or modify "any files"', "REVIEW", false],
  ['审查，不要写入或修改“任何文件”', "REVIEW", false],
  ["review; files must not be modified", "REVIEW", false],
  ["review; no changes to source code", "REVIEW", true],
  ["review without changing source code", "REVIEW", true],
  ["审查，不改源码", "REVIEW", true],
  ['review. Example: "do not create or modify any files"', "REVIEW", true],
  ["implement diagnostics; do not make any changes to source files", "IMPLEMENT", false],
  ["实现诊断，请勿对源码作任何修改", "IMPLEMENT", false],
  ["review the project without making any changes to files", "REVIEW", false],
  ["implement diagnostics and leave the source unchanged", "IMPLEMENT", false],
  ["implement diagnostics; keep the source files untouched", "IMPLEMENT", false],
  ["review; keep all files unchanged", "REVIEW", false],
  ["审查；不要向任何文件写入", "REVIEW", false],
  ["实现诊断；保持源码不变", "IMPLEMENT", false],
  ["review; do not perform any modifications to source code", "REVIEW", true],
  ["review; leave source code unchanged", "REVIEW", true],
  ["审查；请勿对源码作任何修改", "REVIEW", true],
  ["审查；保持源码不变", "REVIEW", true],
  ['review. Example: "keep all files unchanged"', "REVIEW", true],
  ["implement diagnostics; source files are under no circumstances to be altered", "IMPLEMENT", false],
  ["review; avoid touching the files", "REVIEW", false],
  ["实现诊断；绝对不可以碰源码", "IMPLEMENT", false],
  ['implement diagnostics and leave "source" unchanged', "IMPLEMENT", false],
  ['implement diagnostics; keep "source files" untouched', "IMPLEMENT", false],
  ['review; "files" must not be modified', "REVIEW", false],
  ['review; keep "files" unchanged', "REVIEW", false],
  ['实现诊断；保持“源码”不变', "IMPLEMENT", false],
  ['review; leave "source code" unchanged', "REVIEW", true],
  ['review. Example: "files" must not be modified', "REVIEW", true],
  ['review. For example, "files" must not be modified', "REVIEW", true],
  ['审查。示例：“文件”不得写入', "REVIEW", true],
  ['审查。例如，不修改任何文件', "REVIEW", true],
  ['review. Example: no disk writes', "REVIEW", true],
  ['review. Example: session-only', "REVIEW", true],
  ['review. Example: "files" must not be modified. Do not modify "source files"', "REVIEW", true],
  ['review. Example: "source" is immutable. Do not modify "files"', "REVIEW", false],
  ["review project; do not mutate unknown artifacts", "REVIEW", false],
  ["review project; do not touch anything", "REVIEW", false],
  ["review project; avoid side effects", "REVIEW", false],
  ["review project; do not overwrite anything", "REVIEW", false],
  ["review project; do not delete anything", "REVIEW", false],
  ["审查；不要覆盖任何内容", "REVIEW", false],
  ["审查；不删除任何产物", "REVIEW", false],
  ["审查；避免副作用", "REVIEW", false],
  ["审查；不产生任何副作用", "REVIEW", false],
  ['review; do not mutate "unknown artifacts"', "REVIEW", false],
  ['review; do not touch "source code"', "REVIEW", true],
  ['review. Example: do not mutate unknown artifacts', "REVIEW", true],
  ['review. Example: "do not touch anything"', "REVIEW", true],
  ['审查。示例：不要覆盖任何内容', "REVIEW", true],
  ['review. Example: avoid side effects', "REVIEW", true],
  ...["审查持久化实现", "审查触发路径", "审查语义解析器", "另外审查持久化实现", "review persistence implementation", "review trigger paths", "review semantic parsing"].map(body => [body, "REVIEW", true] as [string, "REVIEW", boolean]),
  ...["，", ", ", "；", "; ", "。", ". ", "\n"].flatMap(separator => [
    [`审查项目实现进度${separator}此次完成持久化 REVIEW 初始化`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`review project progress${separator}inspect persistence and trigger paths`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`解释持久化初始化${separator}审查项目实现进度`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`explain persistence initialization${separator}review project progress`, "REVIEW", false] as [string, "REVIEW", boolean],
  ]),
  ...["审查持久化初始化是否合理", "请审查插件触发语义是否合理", "review whether persistence is reasonable", "audit if activation should persist", "如何触发持久化初始化", "说明触发语义", "示例：审查持久化实现", "Example: review persistence implementation"].map(body => [body, "REVIEW", false] as [string, "REVIEW", boolean]),
  ...["，", ", "].flatMap(separator => [
    [`审查这个持久化方案${separator}是否合理？`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`审查插件触发语义${separator}是否合理？`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`review persistence design${separator}is it reasonable?`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`review trigger semantics${separator}do these rules make sense?`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`审查持久化实现${separator}检查初始化配置是否加载`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`review persistence implementation${separator}inspect whether configuration loads`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`review code${separator}do not modify source files`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`review code${separator}don't modify source files`, "REVIEW", true] as [string, "REVIEW", boolean],
    [`review code${separator}do not generate proposals`, "REVIEW", true] as [string, "REVIEW", boolean],
  ]),
  ["审查持久化实现；不要写任何文件", "REVIEW", false],
  ["review trigger paths; avoid side effects", "REVIEW", false],
  ...["，", ", "].flatMap(separator => [
    ...["do not modify source files", "don't modify source files", "does not modify source files", "should not modify source files", "cannot modify source files", "keep source files unchanged", "leave source files untouched"].map(restriction =>
      [`review code${separator}${restriction}`, "REVIEW", true, "source_write"] as [string, "REVIEW", boolean, AuthorizationCapability]),
    [`review code${separator}do not generate proposals`, "REVIEW", true, "proposal"] as [string, "REVIEW", boolean, AuthorizationCapability],
    [`review code${separator}do not adopt knowledge`, "REVIEW", true, "knowledge_adoption"] as [string, "REVIEW", boolean, AuthorizationCapability],
    [`implement diagnostics${separator}do not revise the plan`, "IMPLEMENT", true, "plan_revision"] as [string, "IMPLEMENT", boolean, AuthorizationCapability],
    [`review code${separator}do not write any files`, "REVIEW", false] as [string, "REVIEW", boolean],
    [`review code${separator}session-only`, "REVIEW", false] as [string, "REVIEW", boolean],
  ]),
];
test("v3 actual start matrix persists task kind and source authority independently", async t => {
  for (const [body, kind, persistent, deniedCapability] of cases) await t.test(body || "bare", async child => {
    const root = await mkdtemp(join(tmpdir(), "activation-start-")); child.after(() => rm(root, { recursive: true, force: true }));
    const request = join(root, "request.json"); await writeFile(request, JSON.stringify({ prompt: `$loop-engineering ${body}` }));
    const run = spawnSync(process.execPath, [cli, "start", "--workspace", root, "--task", body || "help", "--activation", request], { encoding: "utf8" });
    assert.equal(run.status, persistent ? 0 : 15, run.stderr);
    if (!persistent) {
      const route = await classifyTrigger({ workspace: root, prompt: `$loop-engineering ${body}` });
      assert.equal(route.authority, "read-only", JSON.stringify(route));
      assert.notEqual(route.decision, "SESSION_ONLY_LOOP", JSON.stringify(route));
      assert.notEqual(route.persistence, "persistent", JSON.stringify(route));
      assert.equal(Object.values(route.capabilities).some(Boolean), false, JSON.stringify(route));
      assert.deepEqual(await readdir(root), ["request.json"]);
      return;
    }
    const result = JSON.parse(run.stdout); const id = parseLoopId(result.loop_id);
    const view = await readLoopAuthority(root, id); const grant = view.authorization!;
    assert.equal(grant.task_kind, kind); assert.equal(grant.schema_version, 3); assert.equal(grant.entry_contract_version, "0.6.0");
    assert.equal(grant.capabilities.control_write, true); assert.equal(grant.capabilities.source_write, kind === "IMPLEMENT");
    if (deniedCapability) assert.equal(grant.capabilities[deniedCapability], false, deniedCapability);
    assert.ok(view.transactions.some(item => item.kind === "BOOTSTRAP"));
    const { task_kind: _kind, authority_revision: _revision, ...legacy } = grant;
    assert.throws(() => validateSchema("loop-authorization", { ...legacy, schema_version: 2, entry_contract_version: "0.5.0" }));
  });
});

test("the original installed-Skill review request classifies and starts with source writes denied", async t => {
  const root = await mkdtemp(join(tmpdir(), "activation-installed-review-")); t.after(() => rm(root, { recursive: true, force: true }));
  const request = join(root, "request.json"); await writeFile(request, JSON.stringify({ prompt: installedReviewPrompt }));
  await writeFile(join(root, "subject.txt"), "Review input\n");
  const route = await classifyTrigger({ workspace: root, prompt: installedReviewPrompt });
  assert.equal(route.persistence, "persistent"); assert.equal(route.task_kind, "REVIEW");
  assert.equal(route.capabilities.control_write, true); assert.equal(route.capabilities.source_write, false);
  const run = spawnSync(process.execPath, [cli, "start", "--workspace", root, "--task", "审查项目实现进度及缺陷解决", "--activation", request], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout); const view = await readLoopAuthority(root, parseLoopId(result.loop_id));
  assert.equal(view.snapshot.phase, "ORIENTING"); assert.equal(view.snapshot.task_kind, "REVIEW");
  assert.equal(view.authorization!.capabilities.source_write, false);
  assert.deepEqual(view.transactions.map(entry => entry.kind), ["BOOTSTRAP", "AUTHORIZATION", "TRANSITION"]);
});


test("persistence-only denial preserves session implementation but blanket file denial does not", async () => {
  for (const prompt of ["$loop-engineering implement diagnostics session-only", "$loop-engineering implement diagnostics; do not persist .ai-loop"]) {
    const result = await classifyTrigger({ prompt });
    assert.equal(result.persistence, "session-only");
    assert.equal(result.authority, "repository-write");
    assert.equal(result.capabilities.control_write, false);
  }
});
