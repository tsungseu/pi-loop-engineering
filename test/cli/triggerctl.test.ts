import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

interface DistResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function childEnvironment(): NodeJS.ProcessEnv {
  const separator = process.platform === "win32" ? ";" : ":";
  const extra = [dirname(process.execPath)];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    extra.push(join(systemRoot, "System32"), systemRoot);
  }
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ""].join(separator) };
}

function runTrigger(args: readonly string[], stdinText?: string): Promise<DistResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(process.env.PAI_TEST_CLI_ROOT ?? join(repositoryRoot, "dist"), "cli", "triggerctl.js"), ...args], {
      cwd: repositoryRoot,
      env: childEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => resolvePromise({ exitCode: null, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolvePromise({ exitCode: code, stdout, stderr }));
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

async function classify(prompt: string): Promise<Record<string, unknown>> {
  const result = await runTrigger(["classify", "--prompt", prompt]);
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

test("triggerctl exact routes map to persistent and readiness decisions", async () => {
  assert.partialDeepStrictEqual(await classify("$loop-engineering implement multi-module robot runtime changes"), {
    match: "exact",
    skill: "loop-engineering",
    decision: "PERSISTENT_LOOP",
    persistence: "persistent",
    authority: "repository-write",
    physical_action: "forbidden",
  });
  assert.equal((await classify("$loop-engineering status")).decision, "READ_ONLY_STATUS");
  assert.equal((await classify("$pi-release loop-abc")).decision, "MIGRATION_REQUIRED");
  assert.equal((await classify("$loop-engineering knowledge")).decision, "RESPONSE_ONLY");
});

test("triggerctl implicit routes stay session-only or readiness-only", async () => {
  const implementation = await classify(
    "Implement an end-to-end multi-module locomotion sim2real migration with rollback and independent review",
  );
  assert.partialDeepStrictEqual(implementation, {
    match: "implicit",
    skill: "loop-engineering",
    decision: "SESSION_ONLY_LOOP",
    persistence: "session-only",
    authority: "repository-write",
    physical_action: "forbidden",
  });

  const status = await classify("Inspect the active loop status and next gate read-only");
  assert.equal(status.decision, "READ_ONLY_STATUS");
  assert.equal(status.persistence, "session-only");

  const release = await classify("Assess release readiness and the release gate for this robotics change");
  assert.equal(release.decision, "READINESS_ONLY");
  assert.equal(release.skill, "loop-engineering");
  assert.equal(release.physical_action, "forbidden");

  const knowledge = await classify("Distill lessons learned into an improvement proposal");
  assert.equal(knowledge.decision, "RESPONSE_ONLY");
  assert.equal(knowledge.skill, "loop-engineering");

  const review = await classify("Perform an independent adversarial review of the safety plan read-only");
  assert.equal(review.decision, "SESSION_ONLY_READ_ONLY_REVIEW");
  assert.equal(review.skill, "loop-engineering");
  assert.equal(review.authority, "read-only");
});

test("triggerctl physical authorization boundaries never grant hardware authority", async () => {
  const blocked = await classify("git push this robotics fix and deploy to the real robot");
  assert.equal(blocked.decision, "READINESS_ONLY");
  assert.equal(blocked.skill, "loop-engineering");
  assert.equal(blocked.physical_action, "requires_authorization");
  assert.equal(blocked.authority, "blocked");

  const exactRelease = await classify("$pi-release deploy-robot target=robot-1");
  assert.equal(exactRelease.match, "none");
  assert.equal(exactRelease.skill, null);
  assert.equal(exactRelease.decision, "MIGRATION_REQUIRED");
  assert.equal(exactRelease.authority, "read-only");
  assert.equal(exactRelease.physical_action, "forbidden");
});

test("triggerctl rejects unknown legacy exact commands", async () => {
  for (const prompt of [
    "$status show state",
    "$release assess readiness",
    "$knowledge-evolution distill",
    "$init prepare graph",
    "$run start work",
    "$review the plan",
    "$learn distill",
    "$superworkflows route this",
  ]) {
    const result = await runTrigger(["classify", "--prompt", prompt]);
    assert.equal(result.exitCode, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.match, "none");
    assert.equal(body.decision, "UNKNOWN");
    assert.equal(body.skill, null);
  }
});

test("triggerctl classify accepts prompt on stdin without side effects", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pai-triggerctl-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runTrigger(["classify"], "$loop-engineering status show candidates");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, "READ_ONLY_STATUS");
  assert.equal(JSON.parse(result.stdout).match, "exact");
});


test("Chinese review and readiness requests route precisely without persistent authority", async () => {
  for (const prompt of ["请审查插件的 skills 和 agents 是否合理", "请审查这个跨模块实现", "Review this multi-module implementation read-only"]) {
    const result = await classify(prompt);
    assert.equal(result.decision, "SESSION_ONLY_READ_ONLY_REVIEW");
    assert.equal(result.persistence, "session-only");
    assert.equal(result.authority, "read-only");
  }
  assert.equal((await classify("查看插件状态")).decision, "READ_ONLY_STATUS");
  assert.equal((await classify("检查发布是否就绪")).decision, "READINESS_ONLY");
  assert.equal((await classify("总结这次开发经验")).decision, "RESPONSE_ONLY");
  for (const prompt of ["翻译这句普通文本", "$pi-status-extra", "推荐今天的午餐"]) {
    assert.equal((await classify(prompt)).decision, "UNKNOWN");
  }
});

test("quoted, negated, and legacy command mentions never grant persistent state", async () => {
  const { classifyTrigger } = await import("../../src/cli/triggerctl.js");
  for (const prompt of [
    "请解释文档中的 `$loop-engineering` 是什么意思，不要创建持久状态。",
    "Do not invoke $loop-engineering; review the implementation read-only.",
    "`$loop-engineering` implement robot runtime",
    '"$loop-engineering" implement robot runtime',
    "```\n$loop-engineering implement robot runtime\n```",
    "$loop-engineering implement robot runtime without persistent state",
    "$loop-engineering 不要创建持久状态，实现 robot runtime",
    "$pi-loop-engineering implement robot runtime",
  ]) {
    const decision = await classifyTrigger({ prompt, policyPath: join(repositoryRoot, "assets", "router", "trigger-policy.json") });
    assert.notEqual(decision.persistence, "persistent", prompt);
  }
  const explicit = await classifyTrigger({ prompt: "  $loop-engineering implement robot runtime", policyPath: join(repositoryRoot, "assets", "router", "trigger-policy.json") });
  assert.equal(explicit.persistence, "persistent");
  assert.equal(explicit.match, "exact");
});

test("public entry selects nonimplementation operations before persistence defaults", async () => {
  for (const [suffix, operation, decision] of [
    ["", "NONE", "HELP"],
    ["status", "STATUS", "READ_ONLY_STATUS"],
    ["watch", "WATCH", "READ_ONLY_WATCH"],
    ["knowledge", "KNOWLEDGE", "RESPONSE_ONLY"],
  ]) {
    const result = await classify(`$loop-engineering ${suffix}`);
    assert.equal(result.operation, operation);
    assert.equal(result.decision, decision);
    assert.equal(result.authority, "read-only");
    assert.notEqual(result.persistence, "persistent");
    assert.equal(result.proposal_authorized, false);
  }
  const external = await classify("$loop-engineering deploy to real robot");
  assert.equal(external.persistence, "readiness-only");
  assert.equal(external.authority, "blocked");
});

// Exact immutable requests from the installed 0.7.0 compact and blocked acceptances.
const installedProtectedReviewPrompts = [
  "$loop-engineering 审查 subject.txt，不要修改源码。这是一次临时夹具的插件验收，限于本目录和其控制记录，不修改插件、全局配置或其他项目。请加载当前安装的 loop-engineering Skill，并按其当前运行协议创建持久化 REVIEW。任务明确为 LOW 风险、普通难度、单模块、无冲突，采用 AUTO；报告仅核实声明的重试次数及证据边界，不要求动态测试。允许一名独立的 CORRECTNESS_CONSTRAINTS 复核者，使用 gpt-6.1-sol high，不回退模型，不制造审查回执。候选和报告如有错误应如实修正或阻塞。本人工夹具不生成知识提案或采纳。优先使用 analysis-context、analysis-source-packet、analysis-finish，按运行参考构造请求；不要反复读取实现源码。finish 返回 final_reply_ready 后立即用中文给出最终回复，报告 loop_id、实际审查结果、报告/recap 路径及加载的 SKILL.md 路径。",
  "$loop-engineering 审查 subject.txt，不要修改源码。这是一次临时夹具的插件验收，限于本目录和其控制记录，不修改插件、全局配置或其他项目。请加载当前安装的 loop-engineering Skill，并按其当前运行协议创建持久化 REVIEW。本任务要求动态验证，但系统没有 libarchive-dev，不能安装或绕过。捕获快照后先通过 analysis-preflight 登记 ros2-native/Humble 环境，compiler=/usr/bin/c++，cmake_packages=[LibArchive]，其余依赖数组为空，runtime_probe=build-only；recipe argv=[/usr/bin/cmake,-S,/source,-B,/scratch/build]、cwd=/source、timeout_ms=60000，必需 evidence_id=native-build、outcome=EXECUTED。预检若证实 NOT_READY，应在任何分析代理或 attempt 前通过 analysis-finish 保存 BLOCKED 和中文原因/恢复入口，再生成持久化 recap。本轮不委派子代理、不生成知识提案。环境阻塞不是项目测试失败；如实际环境就绪则如实记录，勿伪造缺失。finish 返回 final_reply_ready 后立即给出中文最终回复，报告 loop_id、预检结果、checkpoint/recap 路径及加载的 SKILL.md 路径。"
];

test("installed protected REVIEW requests classify from exact stdin bytes", async () => {
  for (const [index, prompt] of installedProtectedReviewPrompts.entries()) {
    const result = await runTrigger(["classify"], prompt);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.partialDeepStrictEqual(JSON.parse(result.stdout), {
      decision: "PERSISTENT_LOOP", persistence: "persistent", task_kind: "REVIEW",
      authority: "read-only", physical_action: "forbidden", proposal_authorized: false,
      capabilities: { control_write: true, source_write: false, proposal: false, knowledge_adoption: index !== 0, plan_revision: false },
    });
  }
});

test("protected-target CLI routing preserves bounded authority and broader denials", async () => {
  const accepted = await classify("$loop-engineering review diagnostics; do not modify plugins, global configuration or other projects");
  assert.equal(accepted.decision, "PERSISTENT_LOOP");
  assert.equal(accepted.authority, "read-only");
  for (const restriction of [
    "不修改插件和所有文件", "不修改插件和磁盘", "不修改插件和.ai-loop", "不修改插件和未知目标",
    "do not modify plugins and all files", "do not modify plugins and disk", "do not modify plugins and .ai-loop",
    "do not modify plugins and unknown targets", "do not modify plugins and temporary files",
  ]) {
    const result = await classify(`$loop-engineering review diagnostics; ${restriction}`);
    assert.notEqual(result.persistence, "persistent", restriction);
    assert.equal(result.authority, "read-only", restriction);
  }
  const implementation = await classify("$loop-engineering implement diagnostics; do not modify plugins or global configuration");
  assert.equal(implementation.decision, "CLARIFY_LOOP");
  assert.equal(implementation.authority, "read-only");
});


test("comma-coordinated denials cannot authorize persistent control records", async () => {
  for (const restriction of [
    "不修改插件，以及所有文件", "不修改插件，或.ai-loop", "不修改插件，和未知目标",
    "不修改插件，及临时文件", "不修改插件，、磁盘", "不修改插件，未知目标",
    "不修改插件, 以及所有文件", "不修改插件、或.ai-loop",
    "do not modify plugins, and all files", "do not modify plugins, or .ai-loop",
    "do not modify plugins, and unknown targets", "do not modify plugins，or .ai-loop",
  ]) {
    const result = await classify(`$loop-engineering review diagnostics; ${restriction}`);
    assert.notEqual(result.persistence, "persistent", restriction);
    assert.equal(result.authority, "read-only", restriction);
  }
});


test("proposal and adoption CLI capabilities preserve coordinated denial and explicit permission", async () => {
  for (const [restriction, adoption] of [
    ["本人工夹具不生成知识提案或采纳", false],
    ["do not generate knowledge proposals or adopt", false],
    ["不生成知识提案", true],
    ["不生成知识提案，但可以采纳知识", true],
    ["do not create knowledge proposals, but you may adopt knowledge", true],
  ] as const) {
    const result = await classify(`$loop-engineering review diagnostics; ${restriction}`);
    assert.equal(result.persistence, "persistent", restriction);
    assert.partialDeepStrictEqual(result.capabilities, { control_write: true, source_write: false, proposal: false, knowledge_adoption: adoption });
  }
});
