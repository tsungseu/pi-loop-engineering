import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SourceSnapshot } from "../../src/contracts/analysis.js";
import type { AnalysisAttempt, AnalysisPayload, AnalysisScopeCoverage, AnalysisWorkflow } from "../../src/contracts/analysis-workflow.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { buildAnalysisSourcePacket, assertAnalysisSourcePacket, validateAnalysisCoverage, validateAnalysisSourceRefs, ANALYSIS_PACKET_LIMITS } from "../../src/core/analysis-packet.js";
import { analysisRetryDecision, currentAnalysisProtocol, validateAnalysisOutput } from "../../src/core/analysis-protocol.js";
import { analysisCompletion, createAnalysisReceipt, effectiveAnalysisCandidates } from "../../src/core/analysis-workflow.js";
import { nativeAnalysisTokenUsage } from "../../src/cli/agentctl.js";
import { parseLoopId } from "../../src/core/paths.js";

function snapshot(text: string, path = "source.ts"): SourceSnapshot {
  const digest = sha256Hex(text);
  return { schema_version: 1, loop_id: parseLoopId("packet-test"), task_kind: "REVIEW", kind: "TEXT", authorization_digest: digest, task_scope_digest: digest,
    scope: [path], exclusions: [], source_head_sha: null, entries: [{ path, digest, bytes: Buffer.byteLength(text), text }], scope_digest: digest, content_digest: digest, digest };
}
async function fixture() {
  const subject = snapshot("export const guard = false;\n"); const packet = await buildAnalysisSourcePacket("/unused", subject);
  const coverage: AnalysisScopeCoverage = { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Inspected the full source for a guard and alternative execution paths." };
  const find: AnalysisAttempt = { loop_id: subject.loop_id, work_item_id: "guard", stage: "FIND", attempt: 1, request_id: "find", fence: 1, input_digest: subject.digest, dependency_digest: null,
    authorization_digest: subject.authorization_digest, subject_digest: subject.digest, schema_digest: subject.digest, protocol_version: 2, source_packet: packet,
    actor: "finder", model: "gpt-6-astra", status: "COMPLETED", output_root: null, slot_id: null, slot_nonce: null, result: null };
  const found: AnalysisPayload = { summary: "Candidate discovery completed.", verdict: "FINDINGS", scope_coverage: coverage,
    findings: ["supported", "refuted"].map(id => ({ id, severity: "HIGH", statement: `Candidate ${id}`, evidence: ["Inspected the source bytes."], source_refs: [packet.slices[0]!.id] })) };
  find.result = createAnalysisReceipt(find, { result: found, processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") });
  const verify: AnalysisAttempt = { ...find, stage: "VERIFY", request_id: "verify", fence: 2, actor: "independent", dependency_digest: find.result.digest, result: null };
  const checked: AnalysisPayload = { ...found, verdict: "ADJUDICATED", checks: found.findings.map((finding, index) => ({ finding_id: finding.id, outcome: index ? "REFUTED" : "SUPPORTED", evidence: ["Independent source inspection."], source_refs: [...finding.source_refs!], reason: index ? "The bytes contradict the candidate." : "The bytes support the candidate." })) };
  const state: AnalysisWorkflow = { schema_version: 1, loop_id: subject.loop_id, revision: 1, subject_digest: subject.digest, authorization_digest: subject.authorization_digest, schema_digest: subject.digest,
    protocol: await currentAnalysisProtocol(), items: [{ id: "guard", objective: "Inspect guard", required: true, max_attempts: 2, difficulty: "difficult", cross_module: false, risk: "HIGH" }], attempts: [find, verify], aggregate: null };
  return { subject, packet, coverage, find, found, verify, checked, state };
}

test("source packets preserve deterministic UTF-8 bytes and explicit scoped ranges", async () => {
  const source = snapshot("中".repeat(5000), "中文/源文件.ts");
  const packet = await buildAnalysisSourcePacket("/unused", source);
  assert.deepEqual(await buildAnalysisSourcePacket("/unused", source), packet);
  assert.equal(packet.slices.map(slice => slice.text).join(""), source.entries[0]!.text);
  assert.doesNotThrow(() => assertAnalysisSourcePacket(packet));
  const scoped = await buildAnalysisSourcePacket("/unused", source, [{ path: source.scope[0]!, start_byte: 3, end_byte: 9 }]);
  assert.equal(scoped.slices[0]!.text, "中中");
  const bom = await buildAnalysisSourcePacket("/unused", snapshot("\ufeffconst x = 1;"));
  assert.equal(bom.slices[0]!.text, "\ufeffconst x = 1;"); assert.doesNotThrow(() => assertAnalysisSourcePacket(bom));
  await assert.rejects(buildAnalysisSourcePacket("/unused", source, [{ path: source.scope[0]!, start_byte: 0, end_byte: 9 }, { path: source.scope[0]!, start_byte: 3, end_byte: 12 }]), /overlap/);
  await assert.rejects(buildAnalysisSourcePacket("/unused", source, [{ path: "other.ts" }]), /outside/);
  await assert.rejects(buildAnalysisSourcePacket("/unused", source, [{ path: source.scope[0]!, end_byte: 50000 }]), /byte range/);
  const corrupted = structuredClone(packet); corrupted.slices[0]!.text = "invented";
  assert.throws(() => assertAnalysisSourcePacket(corrupted), /digest|size/);
});

test("real filesystem bytes must match the frozen source digest", async t => {
  const root = await mkdtemp(join(tmpdir(), "analysis-packet-")); t.after(() => rm(root, { recursive: true, force: true }));
  const source = snapshot("captured"); source.kind = "FILESYSTEM"; delete source.entries[0]!.text;
  await writeFile(join(root, "source.ts"), "captured");
  assert.equal((await buildAnalysisSourcePacket(root, source)).slices[0]!.text, "captured");
  await writeFile(join(root, "source.ts"), "changed");
  await assert.rejects(buildAnalysisSourcePacket(root, source), /drifted/);
});

test("bounded or binary source remains unavailable and cannot be called inspected", async () => {
  const large = await buildAnalysisSourcePacket("/unused", snapshot("x".repeat(ANALYSIS_PACKET_LIMITS.total_bytes + 10)));
  assert.equal(large.slices.reduce((n, slice) => n + Buffer.byteLength(slice.text), 0), ANALYSIS_PACKET_LIMITS.total_bytes);
  assert.equal(large.unavailable[0]?.reason, "SIZE_LIMIT");
  const binary = await buildAnalysisSourcePacket("/unused", snapshot("x\0y"));
  assert.equal(binary.unavailable[0]?.reason, "NON_TEXT");
  const coverage: AnalysisScopeCoverage = { packet_digest: binary.digest, inspected_ref_ids: [binary.unavailable[0]!.id], missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Claimed inspection." };
  assert.match(validateAnalysisCoverage(binary, coverage)!, /Unavailable/);
  assert.match(validateAnalysisSourceRefs(binary, [binary.unavailable[0]!.id])!, /source bytes/);
});

test("mixed and all-refuted candidates complete without changing original assertions", async () => {
  const f = await fixture();
  f.verify.result = createAnalysisReceipt(f.verify, { result: f.checked, processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") }, f.find.result);
  assert.equal(f.verify.result.rejection, null); assert.equal(analysisCompletion(f.state).complete, true);
  assert.deepEqual(effectiveAnalysisCandidates(f.state).map(candidate => candidate.disposition), ["SUPPORTED", "REFUTED"]);
  const allRefuted = { ...f.checked, checks: f.checked.checks!.map(check => ({ ...check, outcome: "REFUTED" as const })) };
  assert.equal(validateAnalysisOutput(f.verify, allRefuted, f.find.result).rejection, null);
  assert.equal(validateAnalysisOutput(f.verify, { ...allRefuted, findings: [] }, f.find.result).rejection?.code, "CHECK_COVERAGE_INVALID");
});

test("insufficiency stays a business gap with no automatic retry, even when declared adjudicated", async () => {
  const f = await fixture();
  const insufficient = { ...f.checked, checks: f.checked.checks!.map(check => ({ ...check, outcome: "INSUFFICIENT" as const, source_refs: [], evidence: [] })) };
  f.verify.result = createAnalysisReceipt(f.verify, { result: insufficient, processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") }, f.find.result);
  f.verify.status = "UNVERIFIED";
  assert.equal(f.verify.result.output_valid, true); assert.equal(f.verify.result.rejection?.code, "EVIDENCE_INSUFFICIENT");
  assert.deepEqual(f.verify.result.outcomes, { process: "SUCCEEDED", contract: "VALID", evidence: "INSUFFICIENT" });
  assert.equal(analysisCompletion(f.state).complete, false); assert.equal(analysisRetryDecision(f.verify).action, "BLOCKED");
});

test("zero candidates require complete source coverage, and foreign refs cannot support claims", async () => {
  const f = await fixture(); const empty: AnalysisPayload = { ...f.found, findings: [] };
  const found = createAnalysisReceipt(f.find, { result: empty, processSucceeded: true, rawEvents: Buffer.from(""), session: Buffer.from("{}") });
  const verify = { ...f.verify, dependency_digest: found.digest };
  const adjudicated: AnalysisPayload = { ...empty, checks: [], verdict: "ADJUDICATED" };
  assert.equal(validateAnalysisOutput(verify, adjudicated, found).rejection, null);
  const withoutCoverage = { ...adjudicated }; delete withoutCoverage.scope_coverage;
  const invalid = validateAnalysisOutput(verify, withoutCoverage, found);
  assert.equal(invalid.rejection?.code, "STAGE_CONTRACT_VIOLATION"); assert.ok(invalid.rejection?.field_errors?.length);
  assert.equal(validateAnalysisOutput(verify, { ...adjudicated, scope_coverage: { ...f.coverage, inspected_ref_ids: [] } }, found).rejection?.code, "CHECK_COVERAGE_INVALID");
  assert.match(validateAnalysisSourceRefs(f.packet, [sha256Hex("foreign")], f.coverage)!, /source bytes/);
});

test("retry table never retries live work or exhausted budgets and metrics remain native", async () => {
  const { find } = await fixture();
  assert.equal(analysisRetryDecision(undefined).action, "START");
  assert.equal(analysisRetryDecision({ ...find, status: "RUNNING" }).action, "WAIT");
  assert.equal(analysisRetryDecision({ ...find, status: "FAILED", result: null }).action, "RETRY");
  assert.equal(analysisRetryDecision({ ...find, status: "FAILED", attempt: 2, result: null }).action, "BLOCKED");
  assert.equal(nativeAnalysisTokenUsage('{"type":"item.completed","usage":{"input_tokens":4,"output_tokens":3}}'), null);
  assert.equal(nativeAnalysisTokenUsage("invalid"), null);
  assert.deepEqual(nativeAnalysisTokenUsage('{"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":3,"cached_input_tokens":2}}'), { input_tokens: 4, output_tokens: 3, cached_input_tokens: 2 });
  const metrics = { started_at: "2026-11-03T00:00:00Z", ended_at: "2026-11-03T00:00:01Z", elapsed_ms: 1000, token_usage: null };
  const receipt = createAnalysisReceipt(find, { result: null, processSucceeded: false, rawEvents: Buffer.from(""), session: Buffer.from(JSON.stringify(metrics)) });
  assert.deepEqual(receipt.metrics, metrics); assert.equal(receipt.outcomes?.process, "FAILED"); assert.equal(receipt.outcomes?.evidence, "NOT_EVALUATED");
});
