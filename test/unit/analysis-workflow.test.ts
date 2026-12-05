import { supportedAnalysisPayload, bindAnalysisPayload } from "../helpers/analysis-evidence.js";
import { ANALYSIS_PROVIDER_SCHEMA_FILE, analysisProviderOutputSchema, analysisDependency, analysisDigest, analysisInputDigest, analysisOutputSchemaPath, analysisRetryDecision, analysisRetryFeedback, analysisStagePrompt, analysisTemplatePath, assertAnalysisProtocol, currentAnalysisProtocol, validateAnalysisOutput } from "../../src/core/analysis-protocol.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { spawnManagedProcess } from "../../src/core/managed-process.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { repositoryIdentity } from "../../src/core/activation.js";
import { forgeH0 } from "../../src/core/harness.js";
import { openLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { captureSourceSnapshot } from "../../src/core/subject-snapshot.js";
import { aggregateAnalysis, commitAnalysisReceipt, createAnalysisReceipt, readAnalysisWorkflow, recoverAnalysis, registerAnalysisItems, reserveNextAnalysis, startAnalysisAttempt } from "../../src/core/analysis-workflow.js";
import { childSlotStatePath, reserveChildSlot, cancelReservedChildSlot, prepareChildSpawn, startChildSlot, releaseChildSlot, readChildSlots } from "../../src/core/child-slots.js";
import type { AnalysisAttempt, AnalysisPayload } from "../../src/contracts/analysis-workflow.js";

async function cleanupTestRoot(root: string): Promise<void> {
  const pool = await childSlotStatePath(root);
  await rm(dirname(pool), { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
}
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "pi-analysis-workflow-")); t.after(() => cleanupTestRoot(root));
  const loopId = parseLoopId("analysis");
  const { initializeLoop } = await import("../../src/core/initialization.js");
  const { ledger } = await initializeLoop({ workspace: root, loopId, task: "Review source", request: { prompt: "$loop-engineering review Review source" } });
  await ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor()); await ledger.transition("CONTRACTED", "ACTIVE", await ledger.cursor());
  await captureSourceSnapshot({ workspace: root, loopId, texts: [{ path: "spec.txt", text: "固定审查输入" }, { path: "文本/说明.md", text: "用户提供的中文资料" }, { path: "defect.js", text: "function divide(a, b) { return a / b; }" }] });
  await registerAnalysisItems({ workspace: root, loopId, items: ["one", "two"].map(id => ({ id, objective: `检查条目 ${id}`, required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW" })) });
  return { root, loopId };
}
const found: AnalysisPayload = { summary: "业务问题仍然存在", findings: [{ id: "问题一", severity: "HIGH", statement: "一个真实问题", evidence: ["spec.txt：原始证据"] }], verdict: "FINDINGS" };
async function receipt(root: string, attempt: AnalysisAttempt, payload: unknown = found, success = true, beforeDeath?: () => Promise<void>) {
  if (payload && typeof payload === "object" && "findings" in payload && Array.isArray(payload.findings)) payload = bindAnalysisPayload(payload as AnalysisPayload, attempt.source_packet!);
  const output = join(root, `receipt-${attempt.request_id}`); await mkdir(output);
  const slot = await reserveChildSlot({ workspace: root, loopId: attempt.loop_id, requestId: attempt.request_id, purpose: "analysis" });
  await startAnalysisAttempt({ workspace: root, identity: attempt, outputRoot: output, slot });
  const identity = { loop_id: attempt.loop_id, work_item_id: attempt.work_item_id, stage: attempt.stage, attempt: attempt.attempt, request_id: attempt.request_id, fence: attempt.fence };
  const rawEvents = Buffer.from('{"type":"test-process-receipt"}\n');
  const session = Buffer.from(JSON.stringify({ identity, process_succeeded: success, timed_out: false, exit_code: success ? 0 : 1, signal: null, stream_error: null }));
  const state = (await readAnalysisWorkflow(root, attempt.loop_id))!;
  const proof = createAnalysisReceipt(attempt, { result: payload, processSucceeded: success, rawEvents, session }, analysisDependency(state, attempt));
  await Promise.all([writeFile(join(output, "events.jsonl"), rawEvents), writeFile(join(output, "session.json"), session), writeFile(join(output, "result.txt"), JSON.stringify(payload)), writeFile(join(output, "receipt.json"), JSON.stringify(proof))]);
  await prepareChildSpawn(root, slot);
  const managed = await spawnManagedProcess(process.execPath, ["-e", `process.stdin.resume();process.stdin.on('end',()=>setTimeout(() => {}, ${beforeDeath ? 1000 : 150}))`], { cwd: root });
  const child = managed.child;
  const namespaceProof = await managed.proof;
  await startChildSlot(root, slot, { pid: child.pid!, processGroup: true, namespaceInitPid: namespaceProof.namespaceInitPid });
  const death = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.stdin.end();
  await beforeDeath?.();
  await death;
  return output;
}
test("CAS concurrent reservations never double claim; a single FIND unlocks only its independent VERIFY", async t => {
  const { root, loopId } = await fixture(t);
  const reservations = await Promise.allSettled([reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }), reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" })]);
  const attempts = reservations.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  assert.ok(attempts.length >= 1); assert.equal(new Set(attempts.map(a => a.work_item_id)).size, attempts.length);
  const first = attempts[0]!; await receipt(root, first); await commitAnalysisReceipt({ workspace: root, identity: first });
  const verify = await reserveNextAnalysis({ workspace: root, loopId, actor: "验证者" });
  assert.equal(verify?.stage, "VERIFY"); assert.equal(verify?.work_item_id, first.work_item_id);
  assert.equal((await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))?.stage === "VERIFY", false);
  await assert.rejects(aggregateAnalysis(root, loopId), /block completion/);
});
test("invalid business envelope and forged receipt cannot self approve; late fences are rejected", async t => {
  const { root, loopId } = await fixture(t); const first = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!;
  const path = await receipt(root, first, { ...found, approval: "APPROVE", request_id: first.request_id });
  const committed = await commitAnalysisReceipt({ workspace: root, identity: first }); assert.equal(committed.status, "FAILED");
  const next = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!; assert.equal(next.attempt, 2);
  await assert.rejects(commitAnalysisReceipt({ workspace: root, identity: first }), /fence/);
  await receipt(root, next); await writeFile(join(root, `receipt-${next.request_id}`, "receipt.json"), await import("node:fs/promises").then(fs => fs.readFile(join(path, "receipt.json"))));
  await assert.rejects(commitAnalysisReceipt({ workspace: root, identity: next }), /Forged/);
});
test("recovery cancels unstarted reservation, preserves unknown running, commits receipt and ignores missing activity", async t => {
  const { root, loopId } = await fixture(t); const first = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!;
  await recoverAnalysis(root, loopId); assert.equal((await readAnalysisWorkflow(root, loopId))!.attempts[0]!.status, "CANCELLED");
  const next = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!;
  const slot = await reserveChildSlot({ workspace: root, loopId, requestId: next.request_id, purpose: "analysis" });
  await startAnalysisAttempt({ workspace: root, identity: next, outputRoot: join(root, "absent"), slot });
  await prepareChildSpawn(root, slot); await recoverAnalysis(root, loopId);
  assert.equal((await readAnalysisWorkflow(root, loopId))!.attempts[1]!.status, "RUNNING");
  const other = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!; await receipt(root, other);
  await recoverAnalysis(root, loopId); const before = await readAnalysisWorkflow(root, loopId);
  assert.equal(before!.attempts.at(-1)!.status, "COMPLETED");
  await recoverAnalysis(root, loopId); assert.deepEqual(await readAnalysisWorkflow(root, loopId), before);
});
test("shared slots reject a fifth child and refuse release for live or unknown attempts", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-slots-test-")); t.after(() => cleanupTestRoot(root));
  const slots = await Promise.all([0, 1, 2, 3].map(i => reserveChildSlot({ workspace: root, loopId: "loop", requestId: String(i), purpose: ["implementation", "analysis", "formal-review", "knowledge-review"][i] as "analysis" })));
  await assert.rejects(reserveChildSlot({ workspace: root, loopId: "loop", requestId: "fifth", purpose: "analysis" }), /four-child/);
  await assert.rejects(releaseChildSlot(root, slots[0]!), /death is not proven/);
  for (const slot of slots) await cancelReservedChildSlot(root, slot);
  const slot = await reserveChildSlot({ workspace: root, loopId: "loop", requestId: "process", purpose: "analysis" }); await prepareChildSpawn(root, slot);
  const managed = await spawnManagedProcess(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(() => {}, 150))"], { cwd: root });
  const child = managed.child; const proof = await managed.proof;
  await startChildSlot(root, slot, { pid: child.pid!, processGroup: true, namespaceInitPid: proof.namespaceInitPid });
  await assert.rejects(releaseChildSlot(root, slot), /death is not proven/);
  const closed = new Promise<void>(resolve => child.once("close", () => resolve())); child.stdin.end(); await closed;
  await releaseChildSlot(root, slot); assert.equal((await readChildSlots(root)).length, 0);
});
test("analysis adapter enforces the fixed schema, saves controller receipt and separates process success from valid output", { skip: process.platform === "win32" }, async t => {
  const { root, loopId } = await fixture(t);
  const runner = await mkdtemp(join(tmpdir(), "pi-analysis-runner-")); t.after(() => rm(runner, { recursive: true, force: true }));
  const { chmod, readFile } = await import("node:fs/promises"); const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util"); const { fileURLToPath } = await import("node:url");
  await writeFile(join(runner, "codex"), `#!${process.execPath}\nlet prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>prompt+=v);process.stdin.on('end',()=>{const brief=JSON.parse(prompt.trim().split('\\n').at(-1));const fs=require('node:fs');const a=process.argv.slice(2); if(!a.includes('--output-schema'))process.exit(12); fs.writeFileSync(a[a.indexOf('--output-last-message')+1],JSON.stringify({...${JSON.stringify(found)},findings:${JSON.stringify(found.findings)}.map(f=>({...f,source_refs:[brief.source_packet.slices[0].id]})),scope_coverage:{packet_digest:brief.source_packet.digest,inspected_ref_ids:brief.source_packet.slices.map(s=>s.id),missing_ref_ids:[],conclusion:'COMPLETE',counterexample_search:'Fixture independently inspected source bytes.'}})); process.stdout.write(JSON.stringify({argv:a})+'\\n');});`); await chmod(join(runner, "codex"), 0o700);
  const first = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!;
  const request = join(runner, "request.json"); const output = join(runner, "session");
  await writeFile(request, JSON.stringify({ workspace: root, loop_id: loopId, request_id: first.request_id, output_root: output }));
  const executed = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../src/cli/agentctl.js", import.meta.url)), "analysis", "--request", request], { env: { ...process.env, PATH: `${runner}:${process.env.PATH}` } });
  const report = JSON.parse(executed.stdout); assert.equal(report.process_succeeded, true); assert.equal(report.output_valid, true); assert.equal(report.result_committed, true); assert.equal(report.model_attestation, "UNAVAILABLE");
  assert.equal(report.contract_outcome, "VALID"); assert.equal(report.evidence_outcome, "FINDINGS"); assert.equal(report.stage_complete, true);
  assert.equal(report.token_usage, null); assert.ok(report.elapsed_ms >= 0); assert.ok(Date.parse(report.ended_at) >= Date.parse(report.started_at));
  const saved = JSON.parse(await readFile(join(output, "receipt.json"), "utf8"));
  assert.equal(saved.metrics.elapsed_ms, report.elapsed_ms); assert.equal(saved.metrics.token_usage, null);
  assert.equal(saved.identity.request_id, first.request_id); assert.equal(saved.payload.findings[0].severity, "HIGH");
  assert.equal((await readAnalysisWorkflow(root, loopId))!.attempts[0]!.status, "COMPLETED");
  const providerBytes = await readFile(join(output, ANALYSIS_PROVIDER_SCHEMA_FILE));
  assert.equal(report.provider_schema.digest, sha256Hex(providerBytes));
  assert.equal(report.provider_schema.source_schema_digest, first.schema_digest);
  assert.equal(report.result_file_present, true);
});

test("provider schema projection preserves stage shape while strict local uniqueness, bounds and references remain enforced", async t => {
  const { readFile } = await import("node:fs/promises");
  const protocol = await currentAnalysisProtocol();
  const supported = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "anyOf"]);
  const check = (schema: Record<string, unknown>) => {
    for (const key of Object.keys(schema)) assert(supported.has(key), `Unexpected provider keyword: ${key}`);
    if (schema.properties) for (const child of Object.values(schema.properties)) check(child as Record<string, unknown>);
    if (schema.items) check(schema.items as Record<string, unknown>);
    if (Array.isArray(schema.anyOf)) schema.anyOf.forEach(child => check(child as Record<string, unknown>));
  };
  for (const stage of ["FIND", "VERIFY"] as const) {
    const source = await readFile(analysisOutputSchemaPath(stage));
    const projected = await analysisProviderOutputSchema(stage, protocol.schema_digests[stage]);
    const value = JSON.parse(Buffer.from(projected.bytes).toString());
    check(value);
    assert.equal(projected.digest, sha256Hex(projected.bytes));
    assert.equal(projected.source_schema_digest, sha256Hex(source));
    assert.equal(projected.digest, (await analysisProviderOutputSchema(stage, protocol.schema_digests[stage])).digest);
    assert.equal(value.properties.verdict.type, "string");
    assert.deepEqual(value.properties.verdict.enum, stage === "FIND" ? ["FINDINGS", "UNVERIFIED"] : ["ADJUDICATED", "UNVERIFIED"]);
    assert.equal(value.required.includes("checks"), stage === "VERIFY");
    assert.equal(JSON.parse(source.toString()).properties.findings.items.properties.source_refs.uniqueItems, true);
    await assert.rejects(analysisProviderOutputSchema(stage, sha256Hex("different schema")), /bound analysis stage contract/);
  }
  assert.deepEqual(await currentAnalysisProtocol(), protocol, "Provider projection must not revise the runtime protocol");
  const { root, loopId } = await fixture(t);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const valid = bindAnalysisPayload(found, attempt.source_packet!);
  assert.equal(validateAnalysisOutput(attempt, valid, null).rejection, null);
  const ref = valid.findings[0]!.source_refs![0]!;
  for (const invalid of [
    { ...valid, summary: "" },
    { ...valid, findings: [{ ...valid.findings[0], source_refs: [ref, ref] }] },
    { ...valid, findings: [{ ...valid.findings[0], source_refs: ["not-a-byte-reference"] }] },
    { ...valid, findings: Array.from({ length: 1001 }, (_, index) => ({ ...valid.findings[0], id: String(index) })) },
  ]) assert.equal(validateAnalysisOutput(attempt, invalid, null).rejection?.code, "STAGE_CONTRACT_VIOLATION");
});

test("provider exit 1 without final output commits original failure, preserves absence and admits only the bounded retry", { skip: process.platform === "win32" }, async t => {
  const { root, loopId } = await fixture(t);
  const runner = await mkdtemp(join(tmpdir(), "pi-provider-error-")); t.after(() => rm(runner, { recursive: true, force: true }));
  const { chmod, readFile } = await import("node:fs/promises"); const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util"); const { fileURLToPath } = await import("node:url");
  // Deterministic provider failure stub. No model or provider success is claimed.
  await writeFile(join(runner, "codex"), `#!${process.execPath}
const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>prompt+=v);process.stdin.on('end',()=>{
const brief=JSON.parse(prompt.trim().split('\\n').at(-1)),argv=process.argv.slice(2);
const schema=JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8'));
const allowed=new Set(['type','properties','required','additionalProperties','items','enum','anyOf']);
function check(s){for(const k of Object.keys(s))if(!allowed.has(k))throw Error('provider rejects keyword '+k);if(s.properties)Object.values(s.properties).forEach(check);if(s.items)check(s.items);if(s.anyOf)s.anyOf.forEach(check);}check(schema);
if(!brief.retry_feedback){console.log(JSON.stringify({type:'error',error:{code:'invalid_json_schema',message:'Synthetic provider request failure'}}));process.exit(1);}
if(brief.retry_feedback.rejection.code!=='PROCESS_FAILED'||brief.retry_feedback.previous_result_json!==''||!brief.retry_feedback.receipt_digest)process.exit(22);
const coverage={packet_digest:brief.source_packet.digest,inspected_ref_ids:brief.source_packet.slices.map(s=>s.id),missing_ref_ids:[],conclusion:'COMPLETE',counterexample_search:'Synthetic adapter regression inspected all supplied bytes.'};
fs.writeFileSync(argv[argv.indexOf('--output-last-message')+1],JSON.stringify({summary:'Synthetic contract-recovery fixture only.',findings:[],verdict:'FINDINGS',scope_coverage:coverage}));});`);
  await chmod(join(runner, "codex"), 0o700);
  async function execute(attempt: AnalysisAttempt, label: string) {
    const request = join(runner, `${label}.json`), output = join(runner, label);
    await writeFile(request, JSON.stringify({ workspace: root, loop_id: loopId, request_id: attempt.request_id, output_root: output }));
    let execution: { stdout: string; stderr: string; code?: number };
    try { execution = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../src/cli/agentctl.js", import.meta.url)), "analysis", "--request", request], { env: { ...process.env, PATH: `${runner}:${process.env.PATH}` } }); }
    catch (error) { execution = error as typeof execution; }
    return { ...execution, code: execution.code ?? 0, output, report: JSON.parse(execution.stdout) };
  }
  const first = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const failure = await execute(first, "failure");
  assert.equal(failure.code, 1); assert.equal(failure.report.process_succeeded, false);
  assert.equal(failure.report.result_file_present, false); assert.equal(failure.report.result_committed, true);
  assert.equal(failure.report.slot_released, true); assert.equal(failure.report.result, "");
  await assert.rejects(readFile(join(failure.output, "result.txt")), { code: "ENOENT" });
  const saved = (await readAnalysisWorkflow(root, loopId))!.attempts[0]!;
  assert.equal(saved.status, "FAILED"); assert.equal(saved.result?.rejection?.code, "PROCESS_FAILED");
  assert.equal(saved.result?.raw_result_json, ""); assert.equal(saved.result?.payload, null);
  assert.equal(saved.result?.outcomes?.contract, "INVALID"); assert.equal(saved.result?.outcomes?.evidence, "NOT_EVALUATED");
  assert.equal(analysisRetryDecision(saved).action, "RETRY");
  const originalReceipt = await readFile(join(failure.output, "receipt.json"));
  const retry = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  assert.equal(retry.attempt, 2); assert.equal(retry.retry_feedback?.rejection.code, "PROCESS_FAILED");
  assert.equal(retry.retry_feedback?.receipt_digest, saved.result?.digest);
  assert.equal(retry.retry_feedback?.previous_result_json, "");
  const repaired = await execute(retry, "retry");
  assert.equal(repaired.code, 0, repaired.stderr); assert.equal(repaired.report.stage_complete, true);
  assert.deepEqual(await readFile(join(failure.output, "receipt.json")), originalReceipt);
  await assert.rejects(readFile(join(failure.output, "result.txt")), { code: "ENOENT" });
  assert.equal(analysisRetryDecision({ ...saved, attempt: 2 }).action, "BLOCKED");
  assert.equal((await readChildSlots(root)).length, 0);
});

test("successful subprocess with no result file remains an admitted failed contract rather than an execution success", { skip: process.platform === "win32" }, async t => {
  const { root, loopId } = await fixture(t);
  const runner = await mkdtemp(join(tmpdir(), "pi-missing-success-output-")); t.after(() => rm(runner, { recursive: true, force: true }));
  const { chmod, readFile } = await import("node:fs/promises"); const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util"); const { fileURLToPath } = await import("node:url");
  await writeFile(join(runner, "codex"), `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>process.exit(0));\n`); await chmod(join(runner, "codex"), 0o700);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const request = join(runner, "request.json"), output = join(runner, "output");
  await writeFile(request, JSON.stringify({ workspace: root, loop_id: loopId, request_id: attempt.request_id, output_root: output }));
  let failed: { code: number; stdout: string } | undefined;
  try { await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../src/cli/agentctl.js", import.meta.url)), "analysis", "--request", request], { env: { ...process.env, PATH: `${runner}:${process.env.PATH}` } }); }
  catch (error) { failed = error as typeof failed; }
  assert.equal(failed?.code, 1);
  const report = JSON.parse(failed!.stdout);
  assert.equal(report.process_succeeded, true); assert.equal(report.output_valid, false);
  assert.equal(report.execution_succeeded, false); assert.equal(report.result_file_present, false);
  assert.equal(report.result_committed, true);
  const saved = (await readAnalysisWorkflow(root, loopId))!.attempts[0]!;
  assert.equal(saved.status, "FAILED"); assert.equal(saved.result?.rejection?.code, "STAGE_CONTRACT_VIOLATION");
  await assert.rejects(readFile(join(output, "result.txt")), { code: "ENOENT" });
  assert.equal((await readChildSlots(root)).length, 0);
});

test("receipt admission rejects substituted provider schema bytes even when the controller receipt was rehashed", async t => {
  const { readFile } = await import("node:fs/promises");
  const { root, loopId } = await fixture(t);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const output = await receipt(root, attempt);
  const projected = await analysisProviderOutputSchema(attempt.stage, attempt.schema_digest);
  const resultText = await readFile(join(output, "result.txt"), "utf8");
  const session = { ...JSON.parse(await readFile(join(output, "session.json"), "utf8")), result: resultText, result_file_present: true,
    provider_schema: { path: ANALYSIS_PROVIDER_SCHEMA_FILE, digest: projected.digest, source_schema_digest: projected.source_schema_digest } };
  const sessionBytes = Buffer.from(JSON.stringify(session));
  const rawEvents = await readFile(join(output, "events.jsonl"));
  const proof = createAnalysisReceipt(attempt, { result: JSON.parse(resultText), resultText, processSucceeded: true, rawEvents, session: sessionBytes });
  await writeFile(join(output, "session.json"), sessionBytes);
  await writeFile(join(output, "receipt.json"), JSON.stringify(proof));
  await writeFile(join(output, ANALYSIS_PROVIDER_SCHEMA_FILE), '{"type":"object","additionalProperties":true}');
  await assert.rejects(commitAnalysisReceipt({ workspace: root, identity: attempt }), /Provider schema differs/);
  assert.equal((await readAnalysisWorkflow(root, loopId))!.attempts[0]!.status, "RUNNING");
  await writeFile(join(output, ANALYSIS_PROVIDER_SCHEMA_FILE), projected.bytes);
  assert.equal((await commitAnalysisReceipt({ workspace: root, identity: attempt })).status, "COMPLETED");
});
test("a leader exit does not free a slot while its process group still contains descendants", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-slot-descendant-")); t.after(() => cleanupTestRoot(root));
  const slot = await reserveChildSlot({ workspace: root, loopId: "loop", requestId: "descendants", purpose: "formal-review" }); await prepareChildSpawn(root, slot);
  const child = spawn(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{stdio:'ignore'}).unref(); setTimeout(()=>process.exit(0),150)"], { detached: true, stdio: "ignore" });
  t.after(async () => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} });
  await new Promise<void>(resolve => child.once("spawn", resolve)); await startChildSlot(root, slot, { pid: child.pid!, processGroup: true });
  await new Promise<void>(resolve => child.once("close", () => resolve()));
  await assert.rejects(releaseChildSlot(root, slot), /death is not proven/);
  assert.equal((await readChildSlots(root)).length, 1);
});
test("verified required items aggregate independently of unresolved business findings", async t => {
  const { root, loopId } = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!; assert.equal(find.stage, "FIND");
    await receipt(root, find); await commitAnalysisReceipt({ workspace: root, identity: find });
    const verify = (await reserveNextAnalysis({ workspace: root, loopId, actor: "验证者" }))!;
    await receipt(root, verify, supportedAnalysisPayload(found)); await commitAnalysisReceipt({ workspace: root, identity: verify });
  }
  const completed = await aggregateAnalysis(root, loopId); assert.equal(completed.aggregate?.complete, true); assert.equal(completed.aggregate?.result_digests.length, 2);
  const { readActivitySnapshot, recordActivity } = await import("../../src/core/activity.js");
  const first = completed.attempts[0]!;
  await recordActivity({ workspace: root, loopId, taskId: `${first.work_item_id}/FIND/1`, state: "failed", model: "fabricated-provider" });
  const snapshot = await readActivitySnapshot({ workspace: root, loopId }); assert.equal(snapshot.tasks.length, 4); assert.equal(snapshot.progress.completed, 4);
  assert.equal(snapshot.tasks.find(task => task.id === `${first.work_item_id}/FIND`)?.model, "gpt-6.1-sol");
});
test("committed refutations finish required analysis while insufficient evidence stops same-stage retries", async t => {
  const { root, loopId } = await fixture(t);
  const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  await receipt(root, find); await commitAnalysisReceipt({ workspace: root, identity: find });
  const verify = (await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier" }))!;
  const supported = supportedAnalysisPayload(found);
  const refuted = { ...supported, checks: supported.checks!.map(check => ({ ...check, outcome: "REFUTED" as const, reason: "Independent source inspection contradicts the unchanged candidate." })) };
  await receipt(root, verify, refuted);
  const completed = await commitAnalysisReceipt({ workspace: root, identity: verify });
  assert.equal(completed.status, "COMPLETED"); assert.equal(completed.result?.outcomes?.evidence, "ADJUDICATED");
  const nextFind = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  assert.notEqual(nextFind.work_item_id, find.work_item_id);
  await receipt(root, nextFind); await commitAnalysisReceipt({ workspace: root, identity: nextFind });
  const nextVerify = (await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier" }))!;
  await receipt(root, nextVerify, { ...supported, checks: supported.checks!.map(check => ({ ...check, outcome: "INSUFFICIENT", evidence: [], source_refs: [], reason: "Required semantic context is unavailable." })) });
  const unverified = await commitAnalysisReceipt({ workspace: root, identity: nextVerify });
  assert.equal(unverified.status, "UNVERIFIED"); assert.equal(unverified.result?.output_valid, true);
  assert.equal(await reserveNextAnalysis({ workspace: root, loopId, actor: "another-verifier" }), null);
  await assert.rejects(aggregateAnalysis(root, loopId), /block completion/);
});
test("Git worktrees share one project-wide child capacity", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-worktree-slots-")); t.after(() => cleanupTestRoot(root));
  const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util"); const git = promisify(execFile);
  const repo = join(root, "repo"); const worktree = join(root, "worktree"); await mkdir(repo);
  await git("git", ["-C", repo, "init", "-q"]); await git("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"]);
  await git("git", ["-C", repo, "worktree", "add", "--detach", worktree]);
  const slots = [];
  for (let i = 0; i < 4; i++) slots.push(await reserveChildSlot({ workspace: i % 2 ? repo : worktree, loopId: "loop", requestId: String(i), purpose: "analysis" }));
  await assert.rejects(reserveChildSlot({ workspace: worktree, loopId: "other", requestId: "fifth", purpose: "implementation" }), /four-child/);
  const priorTemp = process.env.TMPDIR; const priorHome = process.env.HOME;
  try {
    process.env.TMPDIR = join(root, "alternate-tmp"); process.env.HOME = join(root, "alternate-home");
    assert.equal((await readChildSlots(worktree)).length, 4);
    await assert.rejects(reserveChildSlot({ workspace: repo, loopId: "other", requestId: "alternate-env-fifth", purpose: "formal-review" }), /four-child/);
  } finally {
    if (priorTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTemp;
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
  for (const slot of slots) await cancelReservedChildSlot(worktree, slot);
  await rm(dirname(await childSlotStatePath(repo)), { recursive: true, force: true });
});
test("process-group registration rejects a nonleader PID instead of treating its nonexistent group as dead", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-slot-nonleader-")); t.after(() => cleanupTestRoot(root));
  const slot = await reserveChildSlot({ workspace: root, loopId: "loop", requestId: "nonleader", purpose: "implementation" }); await prepareChildSpawn(root, slot);
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},1000)"], { detached: false, stdio: "ignore" });
  await new Promise<void>(resolve => child.once("spawn", resolve));
  await assert.rejects(startChildSlot(root, slot, { pid: child.pid!, processGroup: true }), /process-group leader/);
  await assert.rejects(releaseChildSlot(root, slot), /death is not proven/);
  child.kill(); await new Promise<void>(resolve => child.once("close", () => resolve()));
});

test("a syntactically valid success receipt cannot commit while its registered process remains alive", async t => {
  const { root, loopId } = await fixture(t);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "查找者" }))!;
  await receipt(root, attempt, found, true, async () => {
    await assert.rejects(commitAnalysisReceipt({ workspace: root, identity: attempt }), /process-group death/);
    assert.equal((await readAnalysisWorkflow(root, loopId))!.attempts[0]!.status, "RUNNING");
  });
  assert.equal((await commitAnalysisReceipt({ workspace: root, identity: attempt })).status, "COMPLETED");
});

test("Chinese source observations publish and verify without becoming command success evidence", async t => {
  const { root, loopId } = await fixture(t);
  const ledger = await openLedger(resolveLayout(root, loopId));
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  const { captureLoopEvidence, verifyAnalysisEvidence } = await import("../../src/core/evidence.js");
  const observation = await captureLoopEvidence(root, { loop_id: loopId, evidence_id: "E-CHINESE", work_item_id: "one", attempt: 1, actor_role: "analyst", summary: "静态阅读说明后记录原始观察。", source_paths: ["文本/说明.md"] });
  assert.equal(observation.result, "OBSERVED");
  assert.equal(observation.observation.summary, "静态阅读说明后记录原始观察。");
  assert.deepEqual((await verifyAnalysisEvidence(root, loopId)).map(record => record.kind), ["OBSERVATION"]);
});
test("a native group without containment proof remains UNKNOWN after escaped descendants detach", { skip: process.platform !== "linux" }, async t => {
  const { readFile } = await import("node:fs/promises"); const { childProcessState } = await import("../../src/core/child-slots.js");
  const root = await mkdtemp(join(tmpdir(), "pi-native-escape-")); t.after(() => cleanupTestRoot(root));
  const slot = await reserveChildSlot({ workspace: root, loopId: "loop", requestId: "escaped", purpose: "implementation" }); await prepareChildSpawn(root, slot);
  const path = join(root, "descendant.pid");
  const script = `const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{detached:true,stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(path)},String(child.pid));child.unref();setTimeout(()=>process.exit(0),200);`;
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" }); await new Promise<void>(resolve => child.once("spawn", resolve));
  await startChildSlot(root, slot, { pid: child.pid!, processGroup: true }); await new Promise<void>(resolve => child.once("close", () => resolve()));
  const pid = Number(await readFile(path, "utf8")); t.after(async () => { try { process.kill(-pid, "SIGKILL"); } catch {} });
  assert.doesNotThrow(() => process.kill(pid, 0)); assert.equal(await childProcessState((await readChildSlots(root))[0]!), "UNKNOWN"); await assert.rejects(releaseChildSlot(root, slot), /death is not proven/);
});
test("managed PID namespace kills detached descendants before its slot is released", { skip: process.platform !== "linux" }, async t => {
  const { access } = await import("node:fs/promises"); const { childProcessState } = await import("../../src/core/child-slots.js");
  const root = await mkdtemp(join(tmpdir(), "pi-namespace-escape-")); t.after(() => cleanupTestRoot(root));
  const marker = join(root, "escaped"); const slot = await reserveChildSlot({ workspace: root, loopId: "loop", requestId: "managed", purpose: "analysis" }); await prepareChildSpawn(root, slot);
  const escaped = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'alive'),500)`;
  const script = `process.stdin.resume();process.stdin.on('end',()=>{require('node:child_process').spawn('/usr/bin/setsid',[process.execPath,'-e',${JSON.stringify(escaped)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>process.exit(0),100);});`;
  const managed = await spawnManagedProcess(process.execPath, ["-e", script], { cwd: root }); const proof = await managed.proof;
  await startChildSlot(root, slot, { pid: managed.child.pid!, processGroup: true, namespaceInitPid: proof.namespaceInitPid });
  const closed = new Promise<void>(resolve => managed.child.once("close", () => resolve())); managed.child.stdin.end(); await closed;
  assert.equal(await childProcessState((await readChildSlots(root))[0]!), "DEAD"); await releaseChildSlot(root, slot);
  await new Promise(resolve => setTimeout(resolve, 550)); await assert.rejects(access(marker));
});

test("VERIFY checks preserve exact FIND candidates and admit evidence-backed refutation", async t => {
  const { root, loopId } = await fixture(t);
  const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const dependency = createAnalysisReceipt(find, { result: bindAnalysisPayload(found, find.source_packet!), processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") });
  const verify: AnalysisAttempt = { ...find, stage: "VERIFY", dependency_digest: dependency.digest };
  const supported = supportedAnalysisPayload(dependency.payload!);
  assert.equal(validateAnalysisOutput(verify, supported, dependency).payload?.verdict, "ADJUDICATED");
  for (const checks of [[], [...supported.checks!, ...supported.checks!], [{ ...supported.checks![0]!, finding_id: "unknown" }], [{ ...supported.checks![0]!, evidence: [] }]]) {
    assert.equal(validateAnalysisOutput(verify, { ...supported, checks }, dependency).payload, null);
  }
  assert.equal(validateAnalysisOutput(verify, found, dependency).rejection?.code, "STAGE_CONTRACT_VIOLATION");
  assert.equal(validateAnalysisOutput(find, supported, null).rejection?.code, "STAGE_CONTRACT_VIOLATION");
  assert.equal(validateAnalysisOutput(verify, supported, null).payload, null);
  assert.equal(validateAnalysisOutput(verify, { ...supported, findings: [] }, dependency).payload, null);
  const refuted = { ...supported, verdict: "UNVERIFIED", checks: [{ ...supported.checks![0]!, outcome: "REFUTED", reason: "Part of the bound statement is false." }] };
  assert.equal(validateAnalysisOutput(verify, refuted, dependency).payload?.verdict, "UNVERIFIED");
  assert.equal(validateAnalysisOutput(verify, { ...refuted, verdict: "ADJUDICATED" }, dependency).rejection, null);
});

test("a partly false original candidate already corrected by FIND is verified against that correction", async t => {
  const { root, loopId } = await fixture(t);
  const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const corrected: AnalysisPayload = { summary: "Original candidate partly false; corrected by static inspection.", verdict: "FINDINGS", findings: [{ id: "camera", severity: "HIGH", statement: "Camera sequence is an instance counter; the separate timestamp defect remains open.", evidence: ["camera.cpp:8 instance sequence increment", "camera.cpp:9 missing timestamp"] }] };
  const dependency = createAnalysisReceipt(find, { result: bindAnalysisPayload(corrected, find.source_packet!), processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") });
  const verify: AnalysisAttempt = { ...find, stage: "VERIFY", dependency_digest: dependency.digest };
  assert.equal(validateAnalysisOutput(verify, supportedAnalysisPayload(dependency.payload!), dependency).payload?.verdict, "ADJUDICATED");
  const actualRefutation = { ...supportedAnalysisPayload(dependency.payload!), verdict: "UNVERIFIED", checks: [{ finding_id: "camera", outcome: "REFUTED", evidence: ["camera.cpp:9 timestamp is assigned"], reason: "The timestamp part of FIND is false; FIND needs correction." }] };
  assert.equal(validateAnalysisOutput(verify, bindAnalysisPayload({ ...actualRefutation, verdict: "ADJUDICATED" } as AnalysisPayload, verify.source_packet!), dependency).rejection, null);
  const prompt = await analysisStagePrompt("VERIFY");
  assert.match(prompt, /not the original uncorrected candidates/); assert.match(prompt, /any false part is REFUTED/);
  assert.match(prompt, /Static inspection can verify static claims/); assert.match(prompt, /Never infer runtime/);
});

test("invalid VERIFY retries bind real prior output, receipt identity and reason and stop at two attempts", async t => {
  const { root, loopId } = await fixture(t);
  const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  await receipt(root, find); await commitAnalysisReceipt({ workspace: root, identity: find });
  const verify = (await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier" }))!;
  await receipt(root, verify, found);
  const failed = await commitAnalysisReceipt({ workspace: root, identity: verify });
  assert.equal(failed.status, "FAILED"); assert.equal(failed.result?.rejection?.code, "STAGE_CONTRACT_VIOLATION");
  const retry = (await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier-retry" }))!;
  assert.equal(retry.attempt, 2); assert.deepEqual(retry.retry_feedback, analysisRetryFeedback(failed));
  assert.equal(retry.retry_feedback?.identity.request_id, verify.request_id);
  assert.equal(retry.retry_feedback?.receipt_digest, failed.result?.digest);
  assert.deepEqual(JSON.parse(retry.retry_feedback!.previous_result_json!), bindAnalysisPayload(found, retry.source_packet!));
  const state = (await readAnalysisWorkflow(root, loopId))!;
  await assertAnalysisProtocol(state, retry);
  const tampered = structuredClone(retry); tampered.retry_feedback!.rejection.reason = "Forced success";
  tampered.retry_feedback!.digest = analysisDigest({ ...tampered.retry_feedback, digest: null });
  tampered.input_digest = analysisInputDigest(state, tampered);
  await assert.rejects(assertAnalysisProtocol(state, tampered), /real previous attempt/);
  await receipt(root, retry, found); await commitAnalysisReceipt({ workspace: root, identity: retry });
  const next = await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier-third" });
  assert.notEqual(next?.work_item_id, find.work_item_id);
  await assert.rejects(aggregateAnalysis(root, loopId), /block completion/);
});

test("legacy workflow remains readable but cannot execute or silently replace protocol bindings", async t => {
  const { root, loopId } = await fixture(t);
  const state = (await readAnalysisWorkflow(root, loopId))!;
  delete state.protocol;
  const ledger = await openLedger(resolveLayout(root, loopId)); await ledger.transact("ANALYSIS_WORKFLOW", await ledger.cursor(), async () => state);
  assert.equal((await readAnalysisWorkflow(root, loopId))?.protocol, undefined);
  await assert.rejects(reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }), /legacy or changed/);
  await assert.rejects(aggregateAnalysis(root, loopId), /legacy or changed/);
  await assert.rejects(recoverAnalysis(root, loopId), /legacy or changed/);
  assert.equal((await readAnalysisWorkflow(root, loopId))?.protocol, undefined);
});

test("both stage schema and template bindings reject drift before dispatch and commit", async t => {
  const { root, loopId } = await fixture(t);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const state = (await readAnalysisWorkflow(root, loopId))!;
  assert.deepEqual(state.protocol, await currentAnalysisProtocol());
  for (const stage of ["FIND", "VERIFY"] as const) for (const key of ["schema_digests", "template_digests"] as const) {
    // Alter the committed binding, never the shared checked-out protocol files.
    const changed = structuredClone(state); changed.protocol![key][stage] = sha256Hex("changed protocol");
    const ledger = await openLedger(resolveLayout(root, loopId)); await ledger.transact("ANALYSIS_WORKFLOW", await ledger.cursor(), async () => changed);
    const slot = await reserveChildSlot({ workspace: root, loopId, requestId: attempt.request_id, purpose: "analysis" });
    await assert.rejects(startAnalysisAttempt({ workspace: root, identity: attempt, outputRoot: join(root, "never-created"), slot }), /protocol changed/);
    await cancelReservedChildSlot(root, slot);
    await assert.rejects(commitAnalysisReceipt({ workspace: root, identity: attempt }), /protocol changed/);
  }
  assert.match(analysisOutputSchemaPath("FIND"), /analysis-find-output.schema.json$/);
  assert.match(analysisTemplatePath("VERIFY"), /analysis-verify-prompt.txt$/);
});

test("malformed JSON is retained verbatim for diagnostic retry instead of becoming invented feedback", async t => {
  const { root, loopId } = await fixture(t);
  const attempt = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  const raw = '{"错误": "not closed"';
  const result = createAnalysisReceipt(attempt, { result: null, resultText: raw, processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") });
  assert.equal(result.output_valid, false); assert.equal(result.raw_result_json, raw);
  const feedback = analysisRetryFeedback({ ...attempt, status: "FAILED", result });
  assert.equal(feedback?.previous_result_json, raw); assert.equal(feedback?.receipt_digest, result.digest);
  assert.equal(feedback?.rejection.code, "STAGE_CONTRACT_VIOLATION");
});

test("adapter sends stage schemas and real retry feedback while supported OPEN HIGH source defects remain open", { skip: process.platform === "win32" }, async t => {
  const { root, loopId } = await fixture(t);
  const runner = await mkdtemp(join(tmpdir(), "pi-stage-adapter-")); t.after(() => rm(runner, { recursive: true, force: true }));
  const { chmod, readFile } = await import("node:fs/promises"); const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util"); const { fileURLToPath } = await import("node:url");
  // Explicit deterministic test stub, not a claim about model reliability. It reads the actual supplied source and contract.
  await writeFile(join(runner, "codex"), `#!${process.execPath}
const fs=require('node:fs'), path=require('node:path');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>prompt+=v);process.stdin.on('end',()=>{
const argv=process.argv.slice(2), output=argv[argv.indexOf('--output-last-message')+1], schema=JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema')+1],'utf8'));
const brief=JSON.parse(prompt.trim().split('\\n').at(-1)); const source=brief.source_packet.slices.find(entry=>entry.path==='defect.js');
if(!source || !source.text.includes('return a / b;') || source.text.includes('if'))process.exit(21);
const coverage={packet_digest:brief.source_packet.digest,inspected_ref_ids:brief.source_packet.slices.map(s=>s.id),missing_ref_ids:[],conclusion:'COMPLETE',counterexample_search:'Inspected all slices for omissions and counterexamples.'};
const finding={source_refs:[source.id],id:'zero-guard',severity:'HIGH',statement:'OPEN: division has no zero-denominator guard.',evidence:['defect.js:1 return a / b without a guard']};
let result={scope_coverage:coverage,summary:'Static source defect remains open; no runtime tests executed.',findings:[finding],verdict:'FINDINGS'};
if(brief.stage==='FIND' && JSON.stringify(schema.properties.verdict.enum)!==JSON.stringify(['FINDINGS','UNVERIFIED']))process.exit(22);
if(brief.stage==='VERIFY'){
if(JSON.stringify(schema.properties.verdict.enum)!==JSON.stringify(['ADJUDICATED','UNVERIFIED']) || !schema.required.includes('checks'))process.exit(23);
if(!prompt.includes('not the original uncorrected candidates') || !prompt.includes('real OPEN HIGH defects can remain'))process.exit(24);
if(brief.retry_feedback){
if(brief.retry_feedback.rejection.code!=='STAGE_CONTRACT_VIOLATION' || JSON.parse(brief.retry_feedback.previous_result_json).verdict!=='FINDINGS' || !brief.retry_feedback.receipt_digest)process.exit(25);
result={scope_coverage:coverage,summary:'Independently supported within static scope; defect remains OPEN HIGH.',findings:brief.dependency.payload.findings,verdict:'ADJUDICATED',checks:[{source_refs:[source.id],finding_id:'zero-guard',outcome:'SUPPORTED',evidence:['defect.js:1 independently inspected division without zero guard'],reason:'Static source supports the bound claim; no repair or runtime proof.'}]};
}}
fs.writeFileSync(path.join(path.dirname(output),'received-stdin.txt'),prompt);fs.writeFileSync(output,JSON.stringify(result));console.log(JSON.stringify({stage:brief.stage,schema:schema.$id}));});`);
  await chmod(join(runner, "codex"), 0o700);
  async function execute(attempt: AnalysisAttempt, name: string, expectedCode = 0) {
    const request = join(runner, `${name}.json`); const output = join(runner, name);
    await writeFile(request, JSON.stringify({ workspace: root, loop_id: loopId, request_id: attempt.request_id, output_root: output }));
    let report: { stdout: string; code?: number };
    try { report = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../src/cli/agentctl.js", import.meta.url)), "analysis", "--request", request], { env: { ...process.env, PATH: `${runner}:${process.env.PATH}` } }); }
    catch (error) { report = error as { stdout: string; code: number }; }
    assert.equal(report.code ?? 0, expectedCode);
    assert.equal(await readFile(join(output, "prompt.txt"), "utf8"), await readFile(join(output, "received-stdin.txt"), "utf8"));
    return JSON.parse(report.stdout);
  }
  const find = (await reserveNextAnalysis({ workspace: root, loopId, actor: "finder" }))!;
  assert.equal((await execute(find, "find")).output_valid, true);
  const verify = (await reserveNextAnalysis({ workspace: root, loopId, actor: "verifier" }))!;
  assert.equal((await execute(verify, "verify-invalid", 1)).output_valid, false);
  const retry = (await reserveNextAnalysis({ workspace: root, loopId, actor: "independent-retry" }))!;
  assert.equal((await execute(retry, "verify-retry")).output_valid, true);
  const state = (await readAnalysisWorkflow(root, loopId))!; const complete = state.attempts.at(-1)!;
  assert.equal(complete.status, "COMPLETED"); assert.equal(complete.result?.payload?.verdict, "ADJUDICATED");
  assert.equal(complete.result?.payload?.findings[0]?.severity, "HIGH"); assert.match(complete.result!.payload!.findings[0]!.statement, /^OPEN:/);
  assert.equal(retry.retry_feedback?.identity.request_id, verify.request_id); assert.equal(retry.attempt, 2);
  await assert.rejects(aggregateAnalysis(root, loopId), /block completion/); // The second required item remains pending.
});
