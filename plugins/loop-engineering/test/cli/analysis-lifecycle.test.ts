import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sha256Hex } from "../../src/contracts/domain.js";
import { commitSyntheticFullWorkflow } from "../helpers/analysis-report.js";
import type { ProjectFinding } from "../../src/contracts/analysis.js";
import type { ReviewSubject } from "../../src/contracts/review.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { markProposalApplied, readProposal } from "../../src/core/knowledge.js";
import { readCommittedLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { reviewSubjectDigest } from "../../src/core/review-rounds.js";

const cli = process.env.PAI_TEST_CLI_ROOT ? join(process.env.PAI_TEST_CLI_ROOT, "cli", "loopctl.js") : fileURLToPath(new URL("../../src/cli/loopctl.js", import.meta.url));
async function directoryBytes(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of (await readdir(root, { recursive: true, withFileTypes: true }))) {
    if (name.isFile()) files[join(name.parentPath, name.name)] = sha256Hex(await readFile(join(name.parentPath, name.name)));
  }
  return files;
}

for (const kind of ["PLAN", "REVIEW"] as const) test(`${kind} CLI completes report and evidence-backed proposal without source writes or APPLIED authority`, async t => {
  const root = await mkdtemp(join(tmpdir(), "loop-analysis-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = "已识别的缺陷仍未修复。\n";
  await writeFile(join(root, "subject.txt"), source);
  let sequence = 0;
  function run(command: string, args: string[] = []) {
    const result = spawnSync(process.execPath, [cli, command, "--workspace", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
    return JSON.parse(result.stdout);
  }
  async function request(command: string, input: unknown) {
    const path = join(root, `request-${++sequence}.json`);
    await writeFile(path, JSON.stringify(input));
    return run(command, ["--request", path]);
  }
  const prompt = kind === "PLAN" ? "$loop-engineering plan the correction; do not modify source code" : "$loop-engineering review the source; do not modify source code";
  const activation = join(root, "activation.json"); await writeFile(activation, JSON.stringify({ prompt }));
  const started = run("start", ["--activation", activation, "--task", `${kind} source`, "--markdown-language", "zh-CN"]);
  const loopId = parseLoopId(started.loop_id); const layout = resolveLayout(root, loopId);
  run("transition", ["--loop-id", loopId, "--to", "CONTRACTED"]);
  const snapshot = await request("source-snapshot", { loop_id: loopId, ...(kind === "PLAN" ? { texts: [{ path: "subject.txt", text: source }] } : { paths: ["subject.txt"] }) });
  run("transition", ["--loop-id", loopId, "--to", "ANALYZING"]);
  const observation = await request("evidence-capture", { loop_id: loopId, evidence_id: "E-STATIC", work_item_id: "inspect", attempt: 1, actor_role: "analyst", expected_snapshot_digest: snapshot.digest, summary: "静态检查发现待修复缺陷。", source_paths: ["subject.txt"] });
  assert.equal(observation.kind, "OBSERVATION"); assert.equal("exit_code" in observation, false);
  const findings: ProjectFinding[] = [{ id: "open-defect", severity: "HIGH", status: "OPEN", description: "项目缺陷仍未修复。", coordinates: ["subject.txt"] }];
  const fullInputs = await commitSyntheticFullWorkflow({ workspace: root, loopId, snapshot, findings });
  const report = await request("analysis-report", { loop_id: loopId, snapshot_digest: snapshot.digest, author_actor: "analyst", acceptance: ["报告如实说明未修复缺陷"], text: "本报告列出缺陷和建议；没有修改或修复源代码。", findings, review_policy: fullInputs.reviewPolicy, candidate_mappings: fullInputs.candidateMappings });
  run("transition", ["--loop-id", loopId, "--to", "REVIEWING"]);
  const subject = run("review-subject", ["--loop-id", loopId, "--gate", "FINAL_DELIVERABLE"]) as ReviewSubject;
  assert.equal(subject.kind, "DELIVERABLE");
  // These explicitly synthetic receipts verify CLI admission, not model behavior.
  const requiredReviewers = [{ actor: "fixture-correctness", role: "CORRECTNESS_FEASIBILITY" }, { actor: "fixture-evidence", role: "CONSTRAINTS_EVIDENCE" }, { actor: "fixture-safety", role: "SAFETY_ENVIRONMENT" }];
  const responses = [];
  const receipts = join(root, "fixture-receipts"); await mkdir(receipts);
  for (const reviewer of requiredReviewers) {
    const sessionId = `fixture-${kind}-${reviewer.actor}`;
    const response = { ...reviewer, subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [observation.evidence_id] };
    const bytes = canonicalJsonBytes({ ...response, sessionId }); const path = join(receipts, `${reviewer.actor}.json`); await writeFile(path, bytes);
    responses.push({ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } });
  }
  await request("review-round", { loopId, gateId: "report-final", gate: "FINAL_DELIVERABLE", subject, risk: "HIGH", implementerActors: ["analyst"], requiredReviewers, responses });
  run("transition", ["--loop-id", loopId, "--to", "FINALIZING"]);
  const handoff = await request("analysis-finalize", { loop_id: loopId, actor_role: "analyst", deliverable_digest: report.digest, review_gate_id: "report-final" });
  assert.equal(handoff.task_kind, kind); assert.equal(handoff.project_fixed, false);
  const recap = await request("closeout", { loop_id: loopId, prompt, lessons: [{ lesson: "分析完成不代表源代码缺陷已修复。", context: "本次静态审查保留了未解决缺陷。", applicability: ["只读分析报告"], counterexamples: ["源码修复必须由独立实施任务验证。"], suggested_change: "后续报告继续单列未解决缺陷。", evidence_refs: [{ loop_id: loopId, kind: "HANDOFF", id: loopId, digest: handoff.digest }] }] });
  assert.equal(recap.proposal_outcome, "CREATED", recap.proposal_error ?? JSON.stringify(recap)); assert.equal(recap.proposal_ids.length, 1);
  assert.deepEqual(recap.verification.map((entry: { kind: string; result: string }) => [entry.kind, entry.result]), [["OBSERVATION", "OBSERVED"]]);
  assert.equal(recap.verification.some((entry: object) => "exit_code" in entry), false);
  const proposal = await readProposal(root, recap.proposal_ids[0]); assert.equal(proposal.status, "PROVISIONAL");
  const before = await directoryBytes(root);
  await assert.rejects(markProposalApplied({ workspace: root, proposalId: proposal.proposal_id, implementationLoopId: loopId }), (error: unknown) => (error as { code?: string }).code === "AUTHORIZATION_REQUIRED");
  const status = run("status", ["--loop-id", loopId]); run("watch", ["--loop-id", loopId]);
  assert.equal(status.handoff.freshness, "FRESH"); assert.equal(status.selected.status, "COMPLETE");
  assert.deepEqual(await directoryBytes(root), before);
  const view = await readCommittedLedger(layout);
  assert.equal(view.transactions.some(entry => entry.kind === "HARNESS" || entry.kind === "WAVE_INPUT"), false);
  assert.equal(await readFile(join(root, "subject.txt"), "utf8"), source);
});
