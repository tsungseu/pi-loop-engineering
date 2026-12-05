import { mkdtemp, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { TestContext } from "node:test";
import { bootstrapLoop } from "../../src/cli/loopctl.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import type { H0Harness } from "../../src/contracts/harness.js";
import type { KnowledgeContent } from "../../src/contracts/release.js";
import { finalizeHandoff, observeHandoffFreshnessFacts } from "../../src/core/handoff.js";
import { openLedger, readCommittedLedger } from "../../src/core/ledger.js";
import { resolveLayout } from "../../src/core/paths.js";
import { recordVerdict } from "../../src/core/review.js";
import { fixtureGit, registerFixtureEvidence, sealFixtureH1, realFinalizeInput } from "./real-evidence.js";

/** Include bytes and mtimes so read-only/source-preservation assertions catch rewrites. */
export async function snapshotDirectory(root: string): Promise<Record<string, string>> {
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
    activation: { prompt: "$loop-engineering implement bounded local verification." },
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

export async function completedSource(t: TestContext) {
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

export function lesson(source: Pick<CompletedSource, "loopId" | "handoff">): KnowledgeContent {
  return {
    lesson: "Keep local verification claims bound to retained command evidence.",
    context: "This Loop executed a local Node command and retained its stdout; it did not execute a hardware experiment.",
    applicability: ["Completed Loops with local command verification and retained artifacts."],
    counterexamples: ["A hardware readiness claim still requires its separately authorized hardware experiment."],
    suggested_change: "Include the evidence record digest and remaining hardware boundary in future local verification summaries.",
    evidence_refs: [{ loop_id: source.loopId, kind: "HANDOFF", id: source.loopId, digest: source.handoff.digest }],
  };
}

