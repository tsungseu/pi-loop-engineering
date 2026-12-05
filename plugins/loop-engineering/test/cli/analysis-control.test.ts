import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { ReviewResponse, ReviewSubject } from "../../src/contracts/review.js";
import type { AnalysisSourcePacket } from "../../src/contracts/analysis-workflow.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { readCommittedLedger } from "../../src/core/ledger.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { reviewSubjectDigest } from "../../src/core/review-rounds.js";

const cli = process.env.PAI_TEST_CLI_ROOT ? join(process.env.PAI_TEST_CLI_ROOT, "cli", "loopctl.js") : fileURLToPath(new URL("../../src/cli/loopctl.js", import.meta.url));
async function treeBytes(root: string) {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
    const path = join(entry.parentPath, entry.name); result[path] = `${(await stat(path)).mtimeMs}:${sha256Hex(await readFile(path))}`;
  }
  return result;
}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "loop-controller-cli-")); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "subject.txt"), "The original fixture source is immutable.\n");
  function run(command: string, args: string[] = [], expected = 0) {
    const execution = spawnSync(process.execPath, [cli, command, "--workspace", root, ...args], { encoding: "utf8", timeout: 60_000 });
    if (expected === 0) assert.equal(execution.status, 0, `${command}: ${execution.error?.message ?? execution.stderr ?? execution.stdout}`);
    else assert.notEqual(execution.status, 0, `${command} unexpectedly succeeded`);
    return JSON.parse(expected === 0 ? execution.stdout : execution.stderr);
  }
  let sequence = 0;
  async function request(command: string, body: unknown, expected = 0) {
    const path = join(root, `request-${++sequence}.json`); await writeFile(path, JSON.stringify(body)); return run(command, ["--request", path], expected);
  }
  const activation = join(root, "activation.json"); await writeFile(activation, JSON.stringify({ prompt: "$loop-engineering review the fixture source; do not modify source code" }));
  const start = run("start", ["--task", "Review the bounded fixture", "--activation", activation]);
  const loopId = parseLoopId(start.loop_id); const layout = resolveLayout(root, loopId);
  run("transition", ["--loop-id", loopId, "--to", "CONTRACTED"]);
  const snapshot = await request("source-snapshot", { loop_id: loopId, paths: ["subject.txt"] });
  run("transition", ["--loop-id", loopId, "--to", "ANALYZING"]);
  return { root, loopId, layout, snapshot, run, request };
}

for (const outcome of ["BLOCKED", "PAUSED"] as const) test(`CLI restopped ${outcome} loops cannot respond using an earlier checkpoint`, async t => {
  const { loopId, layout, run, request } = await fixture(t);
  const input = { loop_id: loopId, outcome, reason: "Initial prerequisite unavailable.", resume_entry: "Resume once the initial prerequisite is met." };
  const first = await request("analysis-finish", input);
  run("transition", ["--loop-id", loopId, "--to", "ANALYZING", "--status", "ACTIVE"]);
  run("transition", ["--loop-id", loopId, "--to", "ANALYZING", "--status", outcome]);
  const context = run("analysis-context", ["--loop-id", loopId]);
  assert.equal(context.final_reply_ready, false); assert.equal(context.closeout.current_boundary, false);
  assert.equal(context.next_action.action, `CHECKPOINT_${outcome}`); assert.ok(context.next_action.required_fields.includes("request.reason"));
  const events = await readFile(layout.eventsJsonl);
  const rejected = await request("analysis-finish", { loop_id: loopId }, 1);
  assert.match(rejected.error.message, /reason and resume_entry/); assert.deepEqual(await readFile(layout.eventsJsonl), events);
  const second = await request("analysis-finish", { ...input, reason: "A new prerequisite is unavailable.", resume_entry: "Resume from the new stop boundary." });
  assert.notEqual(second.source_digest, first.source_digest); assert.equal(second.final_reply_ready, true);
  const after = await readFile(layout.eventsJsonl); const repeat = await request("analysis-finish", { loop_id: loopId });
  assert.equal(repeat.source_digest, second.source_digest); assert.equal(repeat.recap_digest, second.recap_digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), after);
  assert.equal(run("analysis-context", ["--loop-id", loopId]).next_action.action, "RESPOND");
});

test("CLI preflight persists NOT_READY, context stays read-only, and finish checkpoints idempotently", async t => {
  const { root, loopId, layout, run, request } = await fixture(t);
  const plan = { schema_version: 1, environment: { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++",
    requirements: { cmake_packages: ["loop_missing_control_fixture_987654321"], pkg_config_packages: [], python_modules: [] }, runtime_probe: "build-only" },
    recipe: { argv: ["/usr/bin/bash", "-c", "true"], cwd: "/source", timeout_ms: 5000 }, required_evidence: [{ evidence_id: "E-REQUIRED" }] };
  const preflight = await request("analysis-preflight", { loop_id: loopId, plan });
  assert.equal(preflight.readiness.status, "NOT_READY"); assert.equal(preflight.plan.required_evidence[0].outcome, "EXECUTED");
  assert.equal(preflight.resolved, null); assert.equal(preflight.readiness.failure_stage, "DEPENDENCY_RESOLUTION");
  assert.equal("entries" in preflight, false);
  const before = await treeBytes(layout.stateRoot);
  const context = run("analysis-context", ["--loop-id", loopId]);
  assert.equal(context.final_reply_ready, false); assert.equal(context.phase, "ANALYZING"); assert.equal(context.next_action.action, "CHECKPOINT_BLOCKED"); assert.equal("metrics" in context, false);
  assert.deepEqual(await treeBytes(layout.stateRoot), before);
  assert.equal("resolved" in context.validation, false);
  assert.ok(context.validation.readiness.probes.every((probe: object) => !["stdout", "stderr", "argv"].some(key => key in probe)));
  const denied = await request("analysis-register", { loop_id: loopId, items: [{ id: "inspect", objective: "Inspect source", required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW" }] }, 1);
  assert.match(denied.error.message, /NOT_READY/);
  assert.equal((await readCommittedLedger(layout)).transactions.some(entry => entry.kind === "ANALYSIS_WORKFLOW"), false);
  const duplicate = await request("analysis-preflight", { loop_id: loopId, plan }); assert.equal(duplicate.digest, preflight.digest);
  const finishRequest = { loop_id: loopId, outcome: "BLOCKED", reason: "The declared environment is unavailable.", resume_entry: "Restore declared dependencies, then start an authorized fresh validation loop." };
  const completed = await request("analysis-finish", finishRequest); assert.equal(completed.status, "BLOCKED"); assert.equal(completed.final_reply_ready, true);
  const immutableEvents = await readFile(layout.eventsJsonl); const checkpoint = await readFile(completed.source_path);
  await rm(completed.recap_path);
  const repeated = await request("analysis-finish", finishRequest);
  assert.equal(repeated.source_digest, completed.source_digest); assert.equal(repeated.recap_digest, completed.recap_digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), immutableEvents); assert.deepEqual(await readFile(completed.source_path), checkpoint);
  const finalContext = run("analysis-context", ["--loop-id", loopId]);
  assert.equal(finalContext.next_action.action, "RESPOND"); assert.equal(finalContext.final_reply_ready, true);
  assert.equal(await readFile(join(root, "subject.txt"), "utf8"), "The original fixture source is immutable.\n");
});

test("CLI compact report uses public source packet and exact review, then finish repairs recap without new work", async t => {
  const { root, loopId, layout, snapshot, run, request } = await fixture(t);
  const packet = await request("analysis-source-packet", { loop_id: loopId, source_refs: [{ path: "subject.txt" }] }) as AnalysisSourcePacket;
  const sourceCoverage = { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Checked every fixture source byte for a contradictory claim." };
  const scopeCoverage = [{ scope: "subject.txt", evidence: ["subject.txt:1"] }];
  const report = await request("analysis-report", { loop_id: loopId, snapshot_digest: snapshot.digest, author_actor: "fixture-author", acceptance: ["Report source-only observations."],
    text: "The fixture source was inspected. No source fix or runtime success is claimed.", findings: [],
    review_policy: { requested_depth: "AUTO", risk: "LOW", difficulty: "ordinary", cross_module: false, evidence_conflicts: false }, scope_coverage: scopeCoverage, source_coverage: sourceCoverage });
  assert.equal(report.review_policy.depth, "COMPACT");
  assert.equal(run("analysis-context", ["--loop-id", loopId]).next_action.action, "BEGIN_REVIEW");
  run("transition", ["--loop-id", loopId, "--to", "REVIEWING"]);
  const subject = run("review-subject", ["--loop-id", loopId, "--gate", "FINAL_DELIVERABLE"]) as ReviewSubject;
  // Synthetic independent session receipt tests controller admission only; no model is invoked.
  const response: ReviewResponse = { actor: "fixture-reviewer", role: "CORRECTNESS_CONSTRAINTS", subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [], findingChecks: [], scopeCoverage,
    sourceCoverage: { ...sourceCoverage, conclusion: "COMPLETE" } };
  const sessionId = "synthetic-control-cli-review"; const bytes = canonicalJsonBytes({ ...response, sessionId }); const path = join(root, "fixture-review.json"); await writeFile(path, bytes);
  const review = await request("review-round", { loopId, gateId: "report-final", gate: "FINAL_DELIVERABLE", subject, risk: "LOW", implementerActors: ["fixture-author"],
    requiredReviewers: [{ actor: response.actor, role: response.role }], responses: [{ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } }] });
  assert.equal(review.verdict.kind, "PASS");
  const before = await treeBytes(layout.stateRoot);
  assert.equal(run("analysis-context", ["--loop-id", loopId]).next_action.action, "FINISH");
  assert.deepEqual(await treeBytes(layout.stateRoot), before);
  const rejectedEvents = await readFile(layout.eventsJsonl);
  await request("analysis-finish", { loop_id: loopId, deliverable_digest: sha256Hex("wrong") }, 1);
  assert.deepEqual(await readFile(layout.eventsJsonl), rejectedEvents);
  const finishRequest = { loop_id: loopId, actor_role: "fixture-author", deliverable_digest: report.digest, review_gate_id: "report-final" };
  const finish = await request("analysis-finish", finishRequest); assert.equal(finish.status, "COMPLETE"); assert.equal(finish.final_reply_ready, true);
  const events = await readFile(layout.eventsJsonl); const handoff = await readFile(finish.source_path);
  await rm(finish.recap_path);
  const again = await request("analysis-finish", finishRequest);
  assert.equal(again.source_digest, finish.source_digest); assert.equal(again.recap_digest, finish.recap_digest);
  assert.deepEqual(await readFile(layout.eventsJsonl), events); assert.deepEqual(await readFile(finish.source_path), handoff);
  const history = await readCommittedLedger(layout);
  assert.equal(history.transactions.filter(entry => entry.kind === "HANDOFF").length, 1);
  assert.equal(history.transactions.some(entry => entry.kind === "ANALYSIS_WORKFLOW"), false);
});
