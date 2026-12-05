import { reduceLoopAuthority } from "../../src/core/activation.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { bootstrapLoop } from "../../src/cli/loopctl.js";
import { LoopError, sha256Hex, type Digest } from "../../src/contracts/domain.js";
import type { CloseoutRequest } from "../../src/contracts/closeout.js";
import type { H0Harness } from "../../src/contracts/harness.js";
import type { KnowledgeContent, ProjectPolicy } from "../../src/contracts/release.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { closeoutLoop, inspectCloseout, readCloseout } from "../../src/core/closeout.js";
import { finalizeHandoff, observeHandoffFreshnessFacts, writeCheckpoint } from "../../src/core/handoff.js";
import { proposeFromRequest, readProposal, transitionProposal, type ProposalReview } from "../../src/core/knowledge.js";
import { openLedger, readCommittedLedger } from "../../src/core/ledger.js";
import { resolveLayout } from "../../src/core/paths.js";
import { recordVerdict } from "../../src/core/review.js";
import { fixtureGit, registerFixtureEvidence, sealFixtureH1, realFinalizeInput } from "../helpers/real-evidence.js";

const PROPOSE = "Generate knowledge proposals from the verified completed Loop.";

/** Include bytes and mtimes so read-only/source-preservation assertions catch rewrites. */
async function snapshotDirectory(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const key = relative(root, path).replace(/\\/gu, "/");
      if (entry.isSymbolicLink()) result[key] = `symlink:${await readlink(path)}`;
      else if (entry.isDirectory()) { result[`${key}/`] = "directory"; await walk(path); }
      else {
        const [metadata, bytes] = await Promise.all([stat(path), readFile(path)]);
        result[key] = `${metadata.mtimeMs}:${bytes.toString("base64")}`;
      }
    }
  }
  await walk(root);
  return result;
}

async function preparedSource(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pai-closeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await fixtureGit(root);
  const started = await bootstrapLoop({
    workspace: root,
    task: "Verify a bounded local command and preserve its evidence boundary.",
    activation: { prompt: "Create a persistent loop to implement and verify a bounded local command." },
  });
  const loopId = started.loop_id;
  const layout = resolveLayout(root, loopId);
  const ledger = await openLedger(layout);
  for (const phase of ["CONTRACTED", "PLANNED", "HARNESSING"] as const) {
    await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  }
  const view = await readCommittedLedger(layout);
  const h0 = view.transactions.find((item) => item.kind === "BOOTSTRAP")!.artifact as H0Harness;
  const h1 = await sealFixtureH1(root, {
    loopId,
    objective: "Verify a bounded local command.",
    acceptance: ["The local command passes with retained output bytes."],
    outOfScope: ["Hardware validation and release actions."],
    readablePaths: ["**"], writablePaths: ["fixture.txt"],
    waveInputDigest: sha256Hex("The fixture helper seals the actual wave."),
    projectPolicyDigest: sha256Hex("The fixture helper reads the actual policy."),
    planDigest: sha256Hex("Run and retain one local Node command."),
    environmentGates: [{ gate_id: "static", node: "SOURCE_STATIC", owner: "LOOP_REQUIRED", depends_on: [], evidence_ids: ["E-STATIC-1"], requires_new_action: false }],
    actors: [{ actor_role: "worker", model_class: "premium", capabilities: ["source-write", "evidence-execution", "dispatch", "transition", "finalize"] }],
    capabilities: [{ capability: "finalize", enforcement: "ORCHESTRATION_ONLY" }],
    budgets: { attempts: 3, reviews: 2, transitions: 20 },
    stopRules: ["Stop if evidence or source bytes change."], resultSchemas: ["agent-result"],
  }, ledger);
  await ledger.transition("IMPLEMENTING", "ACTIVE", await ledger.cursor());
  const evidence = await registerFixtureEvidence(root, loopId, h1);
  return { root, layout, loopId, ledger, h0, h1, evidence };
}

async function completedSource(t: TestContext) {
  const source = await preparedSource(t);
  const { root, layout, loopId, ledger, h0, h1, evidence } = source;
  for (const phase of ["VERIFYING", "REVIEWING", "FINALIZING"] as const) {
    await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  }
  await recordVerdict(root, loopId, { kind: "PASS" });
  const observed = await observeHandoffFreshnessFacts(root, loopId);
  if (observed.kind !== "OBSERVED") throw new Error(observed.reason);
  const handoff = await finalizeHandoff(await realFinalizeInput({
    workspace: root, loopId, actorRole: "worker", ...observed.facts,
    h0, h1, agentBundleDigests: [], evidence: [evidence],
    residualRisks: ["Local command evidence does not establish hardware readiness."],
    rollback: { target: "source-head", procedure: ["Restore the reviewed source head."], triggers: ["Local verification regresses."], estimated_recovery_minutes: 5 },
    recommendedReleaseActions: [], dispatchConsistent: true,
    harnessFacts: { harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, projectPolicyDigest: h1.project_policy_digest,
      planDigest: h1.plan_digest, attemptsUsed: 1, reviewsUsed: 1, transitionsUsed: 8, activeWriteWave: false, evidence: [evidence] },
  }));
  return { ...source, handoff, closeoutRoot: join(layout.stateRoot, "closeouts", loopId, handoff.digest) };
}

type CompletedSource = Awaited<ReturnType<typeof completedSource>>;

function lesson(source: Pick<CompletedSource, "loopId" | "handoff">): KnowledgeContent {
  return {
    lesson: "Keep local verification claims bound to retained command evidence.",
    context: "This Loop executed a local Node command and retained its stdout; it did not execute a hardware experiment.",
    applicability: ["Completed Loops with local command verification and retained artifacts."],
    counterexamples: ["A hardware readiness claim still requires its separately authorized hardware experiment."],
    suggested_change: "Include the evidence record digest and remaining hardware boundary in future local verification summaries.",
    evidence_refs: [{ loop_id: source.loopId, kind: "HANDOFF", id: source.loopId, digest: source.handoff.digest }],
  };
}

async function setProposalPolicy(root: string, allowed: boolean): Promise<Digest> {
  const path = resolveLayout(root).projectPolicyJson;
  const previous = JSON.parse(await readFile(path, "utf8")) as ProjectPolicy;
  const { digest: _digest, ...content } = previous;
  const updated = { ...content, schema_version: 2, closeout: { propose_knowledge: allowed } };
  const digest = sha256Hex(canonicalJsonBytes(updated));
  await writeFile(path, canonicalJsonBytes({ ...updated, digest }));
  return digest;
}

async function proposalFiles(root: string): Promise<string[]> {
  try { return (await readdir(resolveLayout(root).knowledgeProposalsRoot)).filter((name) => /^proposal-.*\.json$/u.test(name)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

function codeIs(code: string) { return (error: unknown) => error instanceof LoopError && error.code === code; }

test("default completed closeout preserves authority and does not invent lessons", async (t) => {
  const source = await completedSource(t);
  const before = await snapshotDirectory(source.layout.loopRoot);
  const recap = await closeoutLoop(source.root, { loop_id: source.loopId });
  assert.equal(recap.proposal_outcome, "NO_NEW_LESSONS");
  assert.equal(recap.proposal_authority.authorized, true);
  assert.deepEqual(recap.proposal_ids, []);
  assert.equal(recap.source_digest, source.handoff.digest);
  assert.equal(recap.evidence_scope, "HISTORICAL_SOURCE");
  assert.deepEqual(recap.verification.map((item) => [item.evidence_id, item.result]), [[source.evidence.evidence_id, "PASS"]]);
  assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), before);
  assert.deepEqual(await proposalFiles(source.root), []);
  const repeated = await closeoutLoop(source.root, { loop_id: source.loopId });
  assert.deepEqual(repeated, recap);
  const stateBeforeRead = await snapshotDirectory(source.layout.stateRoot);
  assert.equal((await inspectCloseout(source.root, source.loopId)).state, "COMPLETE");
  assert.deepEqual(await readCloseout(source.root, source.loopId, source.handoff.digest), recap);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), stateBeforeRead);
});

test("authorized closeout creates a real provisional proposal and retries reuse its identity", async (t) => {
  const source = await completedSource(t);
  const content = lesson(source);
  const before = await snapshotDirectory(source.layout.loopRoot);
  const request = { loop_id: source.loopId, prompt: PROPOSE, lessons: [content] };
  const recap = await closeoutLoop(source.root, request);
  assert.equal(recap.proposal_outcome, "CREATED");
  assert.equal(recap.proposal_ids.length, 1);
  const proposal = await readProposal(source.root, recap.proposal_ids[0]!);
  assert.equal(proposal.schema_version, 2);
  assert.equal(proposal.status, "PROVISIONAL");
  assert.deepEqual(proposal.content, content);
  assert.deepEqual(proposal.source_handoff_digests, [source.handoff.digest]);
  assert.equal(proposal.implementation_loop_id, null);
  assert.deepEqual(await closeoutLoop(source.root, request), recap);
  const normalized = await proposeFromRequest(source.root, { loop_ids: [source.loopId], prompt: PROPOSE,
    content: { ...content, lesson: `  ${content.lesson.toUpperCase().replace(/ /gu, "  ")}  ` } });
  assert.equal(normalized.proposal_id, proposal.proposal_id);
  assert.equal((await proposalFiles(source.root)).length, 1);
  assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), before);
});

test("session-only and read-only recap requests leave all state untouched even with policy permission", async (t) => {
  const source = await completedSource(t);
  await setProposalPolicy(source.root, true);
  const before = await snapshotDirectory(source.layout.stateRoot);
  const requests: CloseoutRequest[] = [
    { loop_id: source.loopId, mode: "session-only", prompt: PROPOSE, lessons: [lesson(source)] },
    { loop_id: source.loopId, mode: "persistent", prompt: "Read-only recap; generate no proposals.", lessons: [lesson(source)] },
    { loop_id: source.loopId, mode: "persistent", prompt: "do not change mysterious artifacts", lessons: [lesson(source)] },
  ];
  for (const request of requests) {
    const recap = await closeoutLoop(source.root, request);
    assert.deepEqual(recap.proposal_ids, []);
    assert.equal(recap.proposal_outcome, "NOT_AUTHORIZED");
    assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
  }
});

test("handoff content tampering is rejected without repairing or overwriting the source", async (t) => {
  const source = await completedSource(t);
  await writeFile(source.layout.handoffJson, canonicalJsonBytes({ ...source.handoff, residual_risks: ["Tampered risk statement."] }));
  const before = await snapshotDirectory(source.layout.stateRoot);
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, prompt: PROPOSE, lessons: [lesson(source)] }), /digest|commit|drift/iu);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("tampered evidence output is rejected before closeout directories or proposals are created", async (t) => {
  const source = await completedSource(t);
  await writeFile(source.evidence.stdout_path, "Changed command output.");
  const before = await snapshotDirectory(source.layout.stateRoot);
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId }), /evidence|output|digest|changed/iu);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("invalid source and whitespace-only lesson inputs do not create persistence artifacts", async (t) => {
  const source = await completedSource(t);
  const before = await snapshotDirectory(source.layout.stateRoot);
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, source_digest: sha256Hex("not the source") }), codeIs("SCHEMA_INVALID"));
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, mode: ["session-only"] } as unknown as CloseoutRequest), codeIs("SCHEMA_INVALID"));
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, source_kind: ["CHECKPOINT"] } as unknown as CloseoutRequest), codeIs("SCHEMA_INVALID"));
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, prompt: PROPOSE, lessons: [{ ...lesson(source), lesson: " \n\t " }] }), codeIs("SCHEMA_INVALID"));
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("a changed lesson request cannot be silently swallowed by the original empty recap", async (t) => {
  const source = await completedSource(t);
  const original = await closeoutLoop(source.root, { loop_id: source.loopId });
  const originalBytes = await readFile(join(source.closeoutRoot, "recap.json"));
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, prompt: PROPOSE, lessons: [lesson(source)] }),
    (error: unknown) => codeIs("CAS_MISMATCH")(error) && /knowledgectl\s+propose/iu.test((error as Error).message));
  assert.deepEqual(await readFile(join(source.closeoutRoot, "recap.json")), originalBytes);
  assert.deepEqual(await readCloseout(source.root, source.loopId, source.handoff.digest), original);
  assert.deepEqual(await proposalFiles(source.root), []);
});

for (const point of ["after-proposal", "after-recap-json"] as const) {
  test(`closeout fault ${point} retries without duplicate proposals or source mutations`, async (t) => {
    const source = await completedSource(t);
    const before = await snapshotDirectory(source.layout.loopRoot);
    const request = { loop_id: source.loopId, prompt: PROPOSE, lessons: [lesson(source)] };
    await assert.rejects(closeoutLoop(source.root, request, (actual) => {
      if (actual === point) throw new Error(`Injected ${point}`);
    }), new RegExp(`Injected ${point}`, "u"));
    assert.equal((await proposalFiles(source.root)).length, 1);
    const committed = await readCloseout(source.root, source.loopId, source.handoff.digest);
    assert.equal(committed === null, point === "after-proposal");
    const beforeStatus = await snapshotDirectory(source.layout.stateRoot);
    assert.equal((await inspectCloseout(source.root, source.loopId)).state, "PENDING");
    assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), beforeStatus);
    const recovered = await closeoutLoop(source.root, request);
    assert.equal(recovered.proposal_outcome, "CREATED");
    assert.equal((await proposalFiles(source.root)).length, 1);
    if (committed) assert.deepEqual(recovered, committed);
    assert.equal((await inspectCloseout(source.root, source.loopId)).state, "COMPLETE");
    assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), before);
  });
}

async function failedPolicyProposal(t: TestContext) {
  const source = await completedSource(t);
  const policyDigest = await setProposalPolicy(source.root, true);
  const proposalsRoot = source.layout.knowledgeProposalsRoot;
  await mkdir(dirname(proposalsRoot), { recursive: true });
  await writeFile(proposalsRoot, "Temporary filesystem obstruction for failure recovery.");
  const request = { loop_id: source.loopId, lessons: [lesson(source)] };
  const failed = await closeoutLoop(source.root, request);
  assert.equal(failed.proposal_outcome, "FAILED");
  assert.equal(failed.proposal_authority.policy_digest, policyDigest);
  await rm(proposalsRoot);
  return { ...source, request, failed };
}

test("FAILED retry records the new explicit authority after the old policy grant is revoked", async (t) => {
  const source = await failedPolicyProposal(t);
  const newPolicyDigest = await setProposalPolicy(source.root, false);
  const before = await snapshotDirectory(source.layout.loopRoot);
  const recovered = await closeoutLoop(source.root, { ...source.request, prompt: PROPOSE });
  assert.equal(recovered.proposal_outcome, "CREATED");
  assert.equal(recovered.proposal_authority.authorized, true);
  assert.equal(recovered.proposal_authority.basis, "REQUEST");
  assert.equal(recovered.proposal_authority.request_digest, sha256Hex(PROPOSE));
  assert.equal(recovered.proposal_authority.policy_digest, newPolicyDigest);
  assert.notEqual(recovered.proposal_authority.policy_digest, source.failed.proposal_authority.policy_digest);
  assert.equal((await proposalFiles(source.root)).length, 1);
  assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), before);
});

test("FAILED retry cannot reuse revoked policy permission without a new user grant", async (t) => {
  const source = await failedPolicyProposal(t);
  const revoked = await setProposalPolicy(source.root, false);
  await reduceLoopAuthority(source.root, source.loopId, { proposal: false });
  const recovered = await closeoutLoop(source.root, source.request);
  assert.equal(recovered.proposal_authority.authorized, false);
  assert.equal(recovered.proposal_authority.policy_digest, revoked);
  assert.deepEqual(recovered.proposal_ids, []);
  assert.deepEqual(await proposalFiles(source.root), []);
});

test("a closeout directory symlink cannot redirect recap writes into sealed evidence", async (t) => {
  const source = await completedSource(t);
  await mkdir(dirname(source.closeoutRoot), { recursive: true });
  try { await symlink(source.layout.evidenceRoot, source.closeoutRoot, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("Directory symlinks are unavailable."); return; } throw error; }
  const before = await snapshotDirectory(source.layout.stateRoot);
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId }), /symlink|symbolic|alias|closeout|contain/iu);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("checkpoint recap rejects future evidence and cannot create a formal proposal", async (t) => {
  const source = await preparedSource(t);
  const observed = await observeHandoffFreshnessFacts(source.root, source.loopId);
  if (observed.kind !== "OBSERVED") throw new Error(observed.reason);
  const checkpoint = await writeCheckpoint({
    workspace: source.root, loopId: source.loopId, sourceHeadSha: observed.facts.sourceHeadSha,
    completedWorkItemIds: [], evidenceIds: [source.evidence.evidence_id],
    blocker: "Hardware access is unavailable.", resumeEntry: "Resume after hardware access is provided.", status: "PAUSED",
  });
  const future = await registerFixtureEvidence(source.root, source.loopId, source.h1, "E-LATER");
  const checkpointLesson: KnowledgeContent = {
    lesson: "Retain local results while hardware access is unavailable.",
    context: "The checkpoint records a passing local command and an unresolved hardware-access blocker.",
    applicability: ["Explicitly paused hardware-dependent work."],
    counterexamples: ["Local results cannot replace the unavailable hardware experiment."],
    suggested_change: "Carry the blocker and verified local evidence into the resume entry.",
    evidence_refs: [{ loop_id: source.loopId, kind: "EVIDENCE", id: future.evidence_id, digest: sha256Hex(canonicalJsonBytes(future)) }],
  };
  const before = await snapshotDirectory(source.layout.stateRoot);
  await assert.rejects(closeoutLoop(source.root, { loop_id: source.loopId, source_kind: "CHECKPOINT", source_digest: checkpoint.digest,
    prompt: PROPOSE, lessons: [checkpointLesson] }), codeIs("SCHEMA_INVALID"));
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
  const valid = { ...checkpointLesson, evidence_refs: [{ loop_id: source.loopId, kind: "EVIDENCE" as const, id: source.evidence.evidence_id, digest: sha256Hex(canonicalJsonBytes(source.evidence)) }] };
  const loopBefore = await snapshotDirectory(source.layout.loopRoot);
  const recap = await closeoutLoop(source.root, { loop_id: source.loopId, source_kind: "CHECKPOINT", source_digest: checkpoint.digest, prompt: PROPOSE, lessons: [valid] });
  assert.equal(recap.proposal_outcome, "NOT_COMPLETED");
  assert.equal(recap.source_state, "PAUSED");
  assert.equal(recap.resume_entry, checkpoint.resume_entry);
  assert.deepEqual(recap.proposal_ids, []);
  assert.deepEqual(await proposalFiles(source.root), []);
  assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), loopBefore);
});

test("an in-flight proposal approval excludes a competing rejection and preserves a readable pair", async (t) => {
  const source = await completedSource(t);
  const recap = await closeoutLoop(source.root, { loop_id: source.loopId, prompt: PROPOSE, lessons: [lesson(source)] });
  const proposalId = recap.proposal_ids[0]!;
  const review: ProposalReview = {
    privacy_review: "The candidate contains only the local command evidence boundary.",
    expected_benefit: "Future summaries retain the command record digest.",
    safety_impact: "The hardware verification gate remains required.",
    offline_evaluation: ["Check this candidate against the retained command record."],
    canary: ["Evaluate in one separately authorized implementation Loop."],
    rollback: ["Supersede if the claim exceeds the retained evidence."], review_date: "2026-10-30",
    counterexamples: ["Hardware readiness still requires hardware evidence."],
  };
  await transitionProposal({ workspace: source.root, proposalId, to: "REVIEW_PENDING", review });
  let announce: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { announce = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const approval = transitionProposal({ workspace: source.root, proposalId, to: "APPROVED", review,
    fault: async () => { announce(); await gate; } });
  try {
    await Promise.race([entered, approval.then(() => { throw new Error("Approval completed without its write fault seam."); })]);
    await assert.rejects(transitionProposal({ workspace: source.root, proposalId, to: "REJECTED", review }), codeIs("LOCK_BUSY"));
  } finally { release(); }
  await approval;
  assert.equal((await readProposal(source.root, proposalId)).status, "APPROVED");
});
