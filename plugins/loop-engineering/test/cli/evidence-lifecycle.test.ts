import { withActivation } from "../helpers/activation-fixture.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { sha256Hex, type LoopId } from "../../src/contracts/domain.js";
import type { CommandEvidenceRecord, H1Harness } from "../../src/contracts/harness.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { observeHandoffFreshnessFacts } from "../../src/core/handoff.js";
import { evidencePaths, type EvidenceRunRequest } from "../../src/core/evidence.js";
import { resolveLayout } from "../../src/core/paths.js";
import type { JointReviewGate, ReviewSubject } from "../../src/contracts/review.js";
import { reviewSubjectDigest } from "../../src/core/review-rounds.js";
import { fixtureGit } from "../helpers/real-evidence.js";

const pluginRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const cli = join(process.env.PAI_TEST_CLI_ROOT ?? join(pluginRoot, "dist"), "cli", "loopctl.js");

function command(workspace: string, args: readonly string[]) {
  const result = spawnSync(process.execPath, [cli, ...withActivation(args), "--workspace", workspace], { encoding: "utf8", timeout: 20_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function success(workspace: string, args: readonly string[]) {
  const result = command(workspace, args);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

async function reviewThroughCli(root: string, loopId: LoopId, gate: JointReviewGate, gateId: string, subject: ReviewSubject): Promise<void> {
  const directory = join(resolveLayout(root, loopId).stateRoot, "cli-review-fixtures", gateId);
  await mkdir(directory, { recursive: true });
  const requiredReviewers = [{ actor: "fixture-correctness", role: "CORRECTNESS_FEASIBILITY" as const }, { actor: "fixture-constraints", role: "CONSTRAINTS_EVIDENCE" as const }, { actor: "fixture-safety", role: "SAFETY_ENVIRONMENT" as const }];
  const responses = [];
  for (const reviewer of requiredReviewers) {
    const sessionId = `${gateId}-${reviewer.actor}`;
    const response = { ...reviewer, subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [] };
    const bytes = canonicalJsonBytes({ ...response, sessionId });
    const path = join(directory, `${reviewer.actor}.json`);
    await writeFile(path, bytes);
    responses.push({ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } });
  }
  const path = join(directory, "request.json");
  await writeFile(path, JSON.stringify({ loopId, gateId, gate, subject, risk: "HIGH", implementerActors: ["worker"], requiredReviewers, responses }));
  assert.equal(success(root, ["review-round", "--request", path]).verdict.kind, "PASS");
}

async function setup(t: TestContext, args = ["--eval", "process.stdout.write('actual execution')"], timeout = 5000,
  options: { beforeSeal?: (root: string) => Promise<void>; gates?: H1Harness["environment_gates"] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-evidence-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await fixtureGit(root);
  await options.beforeSeal?.(root);
  const started = success(root, ["start", "--task", "Verify the complete evidence lifecycle"]);
  const loopId = started.loop_id as LoopId;
  const layout = resolveLayout(root, loopId);
  for (const filename of ["LOOP.json", "LOOP.md", "events.jsonl", "harness"]) assert.ok((await readdir(layout.loopRoot)).includes(filename));
  for (const phase of ["CONTRACTED", "PLANNED", "HARNESSING"]) success(root, ["transition", "--loop-id", loopId, "--to", phase]);
  const policyContent = { schema_version: 2, risk_class: "LOW", included_paths: ["**"], excluded_paths: [], environment_gates: [], allowed_tools: [], denied_actions: [] };
  const policy = { ...policyContent, digest: sha256Hex(canonicalJsonBytes(policyContent)) };
  await writeFile(layout.projectPolicyJson, JSON.stringify(policy));
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const planSubject = { kind: "PLAN" as const, text: "test plan", acceptance: ["The command passes and its persisted evidence verifies"] };
  await reviewThroughCli(root, loopId, "PLAN", "initial-plan", planSubject);
  const harnessRequest = join(layout.stateRoot, "harness-request.json");
  await writeFile(harnessRequest, JSON.stringify({ loop_id: loopId, base_sha: head, harness: {
    objective: "Verify a bounded change", acceptance: ["The command passes and its persisted evidence verifies"], outOfScope: ["Physical actions"],
    readablePaths: ["**"], writablePaths: ["fixture.txt"], projectPolicyDigest: policy.digest, planDigest: reviewSubjectDigest(planSubject), reviewBinding: { workspace: root, gateId: "initial-plan" },
    environmentGates: options.gates ?? [{ gate_id: "verify", node: "SOURCE_STATIC", owner: "LOOP_REQUIRED", depends_on: [], evidence_ids: ["E-VERIFY-1"], requires_new_action: false }],
    actors: [{ actor_role: "worker", model_class: "gpt-6.1-sol", capabilities: ["evidence-execution", "finalize"] }],
    capabilities: [{ capability: "evidence-execution", enforcement: "ORCHESTRATION_ONLY" }, { capability: "finalize", enforcement: "ORCHESTRATION_ONLY" }],
    budgets: { attempts: 3, reviews: 3, transitions: 30 }, stopRules: ["Stop on evidence drift"], resultSchemas: ["agent-result"],
  } }));
  const h1 = success(root, ["harness-seal", "--request", harnessRequest]) as H1Harness;
  for (const phase of ["IMPLEMENTING", "VERIFYING"]) success(root, ["transition", "--loop-id", loopId, "--to", phase]);
  const requestPath = join(layout.stateRoot, "evidence-request.json");
  const request: EvidenceRunRequest = { loop_id: loopId, evidence_id: "E-VERIFY-1", work_item_id: "verify", attempt: 1, actor_role: "worker",
    expected_h1_digest: h1.digest, executable: process.execPath, version_args: ["--version"], args, env_allowlist: [], timeout_ms: timeout,
    stdout_limit_bytes: 1024, stderr_limit_bytes: 1024, declared_artifacts: [] };
  await writeFile(requestPath, JSON.stringify(request));
  return { root, layout, loopId, h1, head, requestPath, request };
}

test("public CLI creates directories, commits real evidence and finalizes an immutable fresh Handoff", async (t) => {
  const { root, layout, loopId, h1, head, requestPath } = await setup(t);
  const record = success(root, ["evidence-run", "--request", requestPath]) as CommandEvidenceRecord;
  assert.equal(record.result, "PASS");
  const paths = evidencePaths(layout, record.evidence_id);
  assert.deepEqual(JSON.parse(await readFile(paths.record, "utf8")), record);
  assert.match(await readFile(layout.eventsJsonl, "utf8"), /EVIDENCE_COMMIT/u);
  assert.equal(success(root, ["evidence-verify", "--loop-id", loopId]).evidence[0].evidence_id, record.evidence_id);
  assert.notEqual(command(root, ["evidence-run", "--request", requestPath]).code, 0);
  success(root, ["transition", "--loop-id", loopId, "--to", "REVIEWING"]);
  const reviewPath = join(layout.stateRoot, "review-request.json");
  await writeFile(reviewPath, JSON.stringify({ loop_id: loopId, gate: "FINAL_DIFF", reviewer_actor: "reviewer-session", implementer_actors: ["worker"],
    base_sha: head, head_sha: head, source_digest: record.output_tree_digest, diff_coordinates: ["fixture.txt"], acceptance: ["Tests pass"],
    verification_evidence_ids: [record.evidence_id], private_output_root: join(tmpdir(), "pi-private-review"), routing: { risk: "LOW", difficulty: "ordinary" } }));
  assert.equal(success(root, ["review-admit", "--request", reviewPath]).modelRouting.model, "gpt-6.1-sol");
  const finalSubject = success(root, ["review-subject", "--loop-id", loopId, "--gate", "FINAL_INTEGRATED"]) as ReviewSubject;
  await reviewThroughCli(root, loopId, "FINAL_INTEGRATED", "final-integrated", finalSubject);
  const verdictPath = join(layout.stateRoot, "verdict-request.json");
  await writeFile(verdictPath, JSON.stringify({ loop_id: loopId, review_gate_id: "final-integrated", risk: "LOW", completed_gates: ["FINAL_DIFF"], findings: [], evidence_fresh: true,
    budgets: { attemptsUsed: 1, attempts: 3, reviewsUsed: 1, reviews: 3, transitionsUsed: 8, transitions: 30 } }));
  assert.equal(success(root, ["verdict", "--request", verdictPath]).kind, "PASS");
  success(root, ["transition", "--loop-id", loopId, "--to", "FINALIZING"]);
  const observation = await observeHandoffFreshnessFacts(root, loopId);
  assert.equal(observation.kind, "OBSERVED");
  if (observation.kind !== "OBSERVED") return;
  const facts = observation.facts;
  const finalizePath = join(layout.stateRoot, "finalize-request.json");
  await writeFile(finalizePath, JSON.stringify({ loop_id: loopId, review_gate_id: "final-integrated", actor_role: "worker", source_head_sha: facts.sourceHeadSha,
    reviewed_tree_digest: facts.reviewedTreeDigest, workspace_digest: facts.workspaceDigest, source_manifest_digest: facts.sourceManifestDigest,
    runtime_manifest_digest: facts.runtimeManifestDigest, project_policy_digest: facts.projectPolicyDigest,
    h0: JSON.parse(await readFile(join(layout.harnessRoot, "h0-discovery.json"), "utf8")), h1, loop_markdown_digest: facts.loopMarkdownDigest,
    agent_bundle_digests: [], evidence_manifest_digest: facts.evidenceManifestDigest, evidence: [record], residual_risks: [],
    rollback: { target: head, procedure: ["Restore the reviewed source"], triggers: ["Verification regression"], estimated_recovery_minutes: 1 },
    recommended_release_actions: [], harness_facts: { harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, projectPolicyDigest: h1.project_policy_digest,
      planDigest: h1.plan_digest, attemptsUsed: 1, reviewsUsed: 1, transitionsUsed: 8, activeWriteWave: false, evidence: [record] }, dispatch_consistent: true }));
  const handoff = success(root, ["finalize", "--request", finalizePath]);
  assert.equal(handoff.review_verdict, "PASS");
  const before = await readFile(layout.handoffJson);
  assert.equal(success(root, ["status", "--loop-id", loopId]).handoff.freshness, "FRESH");
  assert.notEqual(command(root, ["finalize", "--request", finalizePath]).code, 0);
  assert.deepEqual(await readFile(layout.handoffJson), before);
});

test("unregistered evidence, changed logs, source drift, stale H1 and broken event chains are rejected", async (t) => {
  const { root, layout, loopId, requestPath, request } = await setup(t);
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
  await writeFile(requestPath, JSON.stringify({ ...request, expected_h1_digest: "0".repeat(64) }));
  assert.notEqual(command(root, ["evidence-run", "--request", requestPath]).code, 0);
  await writeFile(requestPath, JSON.stringify(request));
  const record = success(root, ["evidence-run", "--request", requestPath]) as CommandEvidenceRecord;
  const original = await readFile(record.stdout_path);
  await writeFile(record.stdout_path, "tampered");
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
  await writeFile(record.stdout_path, original);
  const source = await readFile(join(root, "fixture.txt"));
  await writeFile(join(root, "fixture.txt"), "Unstaged source drift");
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
  await writeFile(join(root, "fixture.txt"), source);
  const events = await readFile(layout.eventsJsonl, "utf8");
  const first = JSON.parse(events.split("\n")[0]!);
  first.hash = "f".repeat(64);
  await writeFile(layout.eventsJsonl, JSON.stringify(first) + "\n" + events.split("\n").slice(1).join("\n"));
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
});

for (const [name, script, timeout] of [
  ["nonzero exit", "process.exit(7)", 5000],
  ["timeout", "setInterval(() => {}, 1000)", 500],
  ["output limit", "process.stdout.write(Buffer.alloc(100000))", 5000],
] as const) {
  test(`failed execution retains evidence and cannot satisfy a gate: ${name}`, async (t) => {
    const { root, layout, loopId, requestPath } = await setup(t, ["--eval", script], timeout);
    const result = command(root, ["evidence-run", "--request", requestPath]);
    assert.equal(result.code, 1, result.stderr);
    const record = JSON.parse(result.stdout) as CommandEvidenceRecord;
    assert.equal(record.result, "FAIL");
    assert.match(await readFile(layout.eventsJsonl, "utf8"), /EVIDENCE_COMMIT/u);
    assert.ok((await readFile(record.stderr_path)).length >= 0);
    assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
  });
}


test("source mutation rejects stale evidence publication instead of committing a failure as current evidence", async t => {
  const { root, layout, loopId, requestPath } = await setup(t, ["--eval", "require('node:fs').writeFileSync('fixture.txt', 'changed')"]);
  const result = command(root, ["evidence-run", "--request", requestPath]);
  assert.equal(result.code, 11, result.stderr);
  assert.match(result.stderr, /HARNESS_DRIFT/u);
  assert.doesNotMatch(await readFile(layout.eventsJsonl, "utf8"), /EVIDENCE_COMMIT/u);
  await assert.rejects(readFile(evidencePaths(layout, "E-VERIFY-1").record));
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
});


test("ignored inputs introduced after sealing invalidate captured evidence", async (t) => {
  const { root, loopId, requestPath } = await setup(t, undefined, undefined, { beforeSeal: async (workspace) => {
    await writeFile(join(workspace, ".gitignore"), ".ai-loop/\n.codegraph/\nignored-input.bin\n");
  } });
  success(root, ["evidence-run", "--request", requestPath]);
  await writeFile(join(root, "ignored-input.bin"), "changed input");
  const verification = command(root, ["evidence-verify", "--loop-id", loopId]);
  assert.notEqual(verification.code, 0);
  assert.match(verification.stderr, /ignored input/iu);
});

test("dirty submodule bytes cannot reuse a prior successful evidence record", async (t) => {
  const origin = await mkdtemp(join(tmpdir(), "pi-evidence-submodule-"));
  t.after(() => rm(origin, { recursive: true, force: true }));
  await fixtureGit(origin);
  const { root, loopId, requestPath } = await setup(t, undefined, undefined, { beforeSeal: async (workspace) => {
    execFileSync("git", ["-C", workspace, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", origin, "modules/fixture"]);
  } });
  success(root, ["evidence-run", "--request", requestPath]);
  await writeFile(join(root, "modules/fixture/fixture.txt"), "dirty submodule");
  const verification = command(root, ["evidence-verify", "--loop-id", loopId]);
  assert.notEqual(verification.code, 0);
  assert.match(verification.stderr, /submodule/iu);
});

test("shared evidence ID cannot promote local execution into HIL evidence", async (t) => {
  const { root, requestPath } = await setup(t, undefined, undefined, { gates: [
    { gate_id: "verify", node: "SOURCE_STATIC", owner: "LOOP_REQUIRED", depends_on: [], evidence_ids: ["E-VERIFY-1"], requires_new_action: false },
    { gate_id: "hil", node: "HIL", owner: "LOOP_REQUIRED", depends_on: ["verify"], evidence_ids: ["E-VERIFY-1"], requires_new_action: false },
  ] });
  const result = command(root, ["evidence-run", "--request", requestPath]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /exactly one local/iu);
});

for (const rehash of [false, true]) {
  test(`policy changes invalidate evidence even when digest is ${rehash ? "updated" : "retained"}`, async (t) => {
    const { root, layout, loopId, requestPath } = await setup(t);
    success(root, ["evidence-run", "--request", requestPath]);
    const { digest, ...content } = JSON.parse(await readFile(layout.projectPolicyJson, "utf8"));
    content.risk_class = "HIGH";
    await writeFile(layout.projectPolicyJson, JSON.stringify({ ...content, digest: rehash ? sha256Hex(canonicalJsonBytes(content)) : digest }));
    const result = command(root, ["evidence-verify", "--loop-id", loopId]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /policy/iu);
  });
}

test("declared generated artifacts are persisted, verified and detect byte tampering", async (t) => {
  const { root, layout, loopId, request, requestPath } = await setup(t);
  const relativeArtifact = `.ai-loop/loop/${loopId}/evidence/E-VERIFY-1/report.txt`;
  await writeFile(requestPath, JSON.stringify({ ...request,
    args: ["--eval", `require('node:fs').writeFileSync(${JSON.stringify(relativeArtifact)}, 'actual result')`],
    declared_artifacts: [{ kind: "file", path: relativeArtifact, provenance: "command-generated" }],
  }));
  success(root, ["evidence-run", "--request", requestPath]);
  success(root, ["evidence-verify", "--loop-id", loopId]);
  await writeFile(join(root, relativeArtifact), "tampered result");
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
  const paths = evidencePaths(layout, "E-VERIFY-1");
  await rm(paths.manifest);
  assert.notEqual(command(root, ["evidence-verify", "--loop-id", loopId]).code, 0);
});


for (const node of ["REPLAY", "SIMULATION", "SIL"] as const) {
  test(`IMPLEMENT command retains the declared ${node} scope`, async t => {
    const { root, loopId, requestPath } = await setup(t, undefined, undefined, { gates: [{ gate_id: "verify", node, owner: "LOOP_REQUIRED", depends_on: [], evidence_ids: ["E-VERIFY-1"], requires_new_action: false }] });
    const record = success(root, ["evidence-run", "--request", requestPath]) as CommandEvidenceRecord;
    assert.equal(record.kind, "COMMAND"); assert.equal(record.scope, node);
    assert.equal(success(root, ["evidence-verify", "--loop-id", loopId]).evidence[0].scope, node);
  });
}
