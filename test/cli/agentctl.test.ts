import { ensureFixtureAuthority } from "../helpers/real-evidence.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { childSlotStatePath } from "../../src/core/child-slots.js";
import { runReadOnlyReview, type ReviewSessionRequest } from "../../src/cli/agentctl.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { readActivitySnapshot } from "../../src/core/activity.js";

const cli = fileURLToPath(new URL("../../src/cli/agentctl.js", import.meta.url));

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "pi-review-session-"));
  const workspace = join(root, "source");
  t.after(async () => {
    for (const path of [workspace, root]) await rm(dirname(await childSlotStatePath(path)), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(workspace);
  const request: ReviewSessionRequest = { role: "reviewer", risk: "LOW", difficulty: "ordinary", workspace,
    output_root: join(root, "session"), brief: "Review the source without modifications." };
  return { root, workspace, request };
}

async function fakeReview(root: string, request: ReviewSessionRequest, body: string, whileRunning?: () => Promise<void>) {
  const bin = join(root, "bin");
  await mkdir(bin);
  const executable = join(bin, "codex");
  await writeFile(executable, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on("end", () => {\n${body}\n});\n`);
  await chmod(executable, 0o700);
  const requestPath = join(root, "request.json");
  await writeFile(requestPath, JSON.stringify(request));
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}` };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [cli, "review", "--request", requestPath], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Review wrapper failed to terminate.")); }, 8_000);
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    const inspection = whileRunning?.().catch((error) => { child.kill("SIGKILL"); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); void Promise.resolve(inspection).then(() => resolvePromise({ code, stdout, stderr })); });
  });
}

test("review rejects source-contained output before creating directories", async (t) => {
  const { workspace, request } = await fixture(t);
  for (const name of ["review-output", "..review"]) {
    const output = join(workspace, name, "session");
    await assert.rejects(runReadOnlyReview({ ...request, output_root: output }), /outside the source workspace/u);
    await assert.rejects(readFile(join(workspace, name)), { code: "ENOENT" });
  }
});

test("review rejects symlinked source output ancestors without side effects", { skip: process.platform === "win32" }, async (t) => {
  const { root, workspace, request } = await fixture(t);
  const link = join(root, "alias");
  await symlink(workspace, link);
  await assert.rejects(runReadOnlyReview({ ...request, output_root: join(link, "..review") }), /outside the source workspace/u);
  await assert.rejects(readFile(join(workspace, "..review")), { code: "ENOENT" });
});

test("review refuses existing output so an old result cannot satisfy a new execution", async (t) => {
  const { request } = await fixture(t);
  await mkdir(request.output_root);
  await writeFile(join(request.output_root, "result.txt"), "previous review");
  await assert.rejects(runReadOnlyReview(request), { code: "EEXIST" });
  assert.equal(await readFile(join(request.output_root, "result.txt"), "utf8"), "previous review");
});

test("review validates timeout before creating output", async (t) => {
  const { request } = await fixture(t);
  await assert.rejects(runReadOnlyReview({ ...request, timeout_ms: 0 }), /Invalid review timeout/u);
  await assert.rejects(readFile(request.output_root), { code: "ENOENT" });
});

test("review launches a separate read-only model session and records only its new result", { skip: process.platform === "win32" }, async (t) => {
  const { root, request } = await fixture(t);
  const execution = await fakeReview(root, request, `
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.writeFileSync(argv[argv.indexOf("--output-last-message") + 1], "new independent findings");
process.stdout.write(JSON.stringify({ argv }) + "\\n");
`);
  assert.equal(execution.code, 0, execution.stderr);
  const report = JSON.parse(await readFile(join(request.output_root, "session.json"), "utf8")) as { execution_succeeded: boolean; result: string; forked_history: boolean; process_containment: string; managed_process: { outer_pid: number; namespace_init_pid: number; namespace_id: string } };
  assert.equal(report.execution_succeeded, true);
  assert.equal(report.forked_history, false);
  assert.equal(report.process_containment, "LINUX_PID_NAMESPACE");
  assert.ok(report.managed_process.outer_pid > 0);
  assert.ok(report.managed_process.namespace_init_pid > 0);
  assert.match(report.managed_process.namespace_id, /^pid:\[\d+\]$/u);
  assert.equal(report.result, "new independent findings");
  const event = JSON.parse((await readFile(join(request.output_root, "events.jsonl"), "utf8")).trim()) as { argv: string[] };
  assert.equal(event.argv[0], "exec");
  assert.equal(event.argv[event.argv.indexOf("--sandbox") + 1], "read-only");
  assert.equal(event.argv[event.argv.indexOf("--model") + 1], "gpt-6.1-sol");
  assert.ok(event.argv.includes('model_reasoning_effort="high"'));
});

test("review timeout kills descendants in the isolated process group", { skip: process.platform === "win32" }, async (t) => {
  const { root, request } = await fixture(t);
  const marker = join(root, "descendant-survived.txt");
  const execution = await fakeReview(root, { ...request, timeout_ms: 400 }, `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 900);`)}], { stdio: "inherit" });
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(path.dirname(argv[argv.indexOf("--output-last-message") + 1]), "descendant.pid"), String(child.pid));
setInterval(() => {}, 1000);
`);
  assert.equal(execution.code, 1, execution.stderr);
  const report = JSON.parse(await readFile(join(request.output_root, "session.json"), "utf8")) as { timed_out: boolean; execution_succeeded: boolean };
  assert.equal(report.timed_out, true);
  assert.equal(report.execution_succeeded, false);
  assert.match(await readFile(join(request.output_root, "descendant.pid"), "utf8"), /^\d+$/u);
  await delay(1_000);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});


test("review persists real subprocess output and observational activity before exit", { skip: process.platform === "win32" }, async (t) => {
  const { root, request } = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("live-review"));
  await openLedger(loop);
  await ensureFixtureAuthority(root, loop.loopId);
  const ledgerBefore = await readFile(loop.loopJson, "utf8");
  const liveRequest = { ...request, activity: { workspace: root, loopId: loop.loopId, taskId: "review-live", task: "Inspect streaming" } };
  const execution = await fakeReview(root, liveRequest, `
const fs = require("node:fs");
const argv = process.argv.slice(2);
process.stdout.write('live stdout\\n');
process.stderr.write('live stderr\\n');
setTimeout(() => {
  fs.writeFileSync(argv[argv.indexOf("--output-last-message") + 1], "streamed findings");
}, 650);
`, async () => {
    let observed = false;
    for (let count = 0; count < 100; count++) {
      const raw = await readFile(join(request.output_root, "events.jsonl"), "utf8").catch(() => "");
      const stderr = await readFile(join(request.output_root, "stderr.txt"), "utf8").catch(() => "");
      const snapshot = await readActivitySnapshot({ workspace: root, loopId: loop.loopId });
      if (raw.includes("live stdout") && stderr.includes("live stderr") && snapshot.tasks[0]?.state === "running") {
        assert.ok(snapshot.tasks[0].messages.some((message) => message.includes("live stdout")));
        await assert.rejects(readFile(join(request.output_root, "session.json")), { code: "ENOENT" });
        observed = true;
        break;
      }
      await delay(10);
    }
    assert.ok(observed, "Output must be visible while the subprocess is still running.");
  });
  assert.equal(execution.code, 0, execution.stderr);
  const snapshot = await readActivitySnapshot({ workspace: root, loopId: loop.loopId });
  assert.equal(snapshot.tasks[0]!.state, "completed");
  assert.equal(snapshot.tasks[0]!.model, "gpt-6.1-sol");
  assert.equal(await readFile(loop.loopJson, "utf8"), ledgerBefore);
});

test("review observes complete split native events and stores measured zero usage with bounded artifacts", { skip: process.platform === "win32" }, async t => {
  const { root, request } = await fixture(t);
  const loop = resolveLayout(root, parseLoopId("native-telemetry"));
  await openLedger(loop); await ensureFixtureAuthority(root, loop.loopId);
  const execution = await fakeReview(root, { ...request, activity: { workspace: root, loopId: loop.loopId, taskId: "native-review" } }, `
const fs = require("node:fs");
const args = process.argv.slice(2);
const started = JSON.stringify({ type: "item.started", item: { id: "tool", type: "command_execution", command: "read source" } }) + "\\n";
process.stdout.write(started.slice(0, 20));
setTimeout(() => {
  process.stdout.write(started.slice(20)); process.stdout.write(started);
  const completed = JSON.stringify({ type: "item.completed", item: { id: "tool", type: "command_execution", command: "read source" } }) + "\\n";
  process.stdout.write(completed); process.stdout.write(completed);
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 } }) + "\\n");
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], "review outcome");
}, 25);
`);
  assert.equal(execution.code, 0, execution.stderr);
  const report = JSON.parse(execution.stdout) as { agent_run_id: string; backend_model: string | null; token_usage: unknown };
  assert.equal(report.backend_model, null);
  assert.deepEqual(report.token_usage, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 });
  const { readActivityEvents } = await import("../../src/core/activity.js");
  const { events } = await readActivityEvents(root, loop.loopId, Date.now());
  const observed = events.filter(event => event.agent_run_id === report.agent_run_id);
  assert.equal(observed.filter(event => event.tool_status === "started").length, 1);
  assert.equal(observed.filter(event => event.tool_status === "completed").length, 1);
  assert.equal(observed.find(event => event.usage)?.usage?.total_tokens, 0);
  const prompt = observed.find(event => event.prompt)?.prompt;
  const outcome = observed.find(event => event.outcome)?.outcome;
  assert.ok(prompt); assert.ok(outcome);
  assert.ok((await readFile(join(loop.loopRoot, prompt.path), "utf8")).includes(request.brief));
  assert.equal(await readFile(join(loop.loopRoot, outcome.path), "utf8"), "review outcome");
});
