import { initializeLoop } from "../../src/core/initialization.js";
import { randomUUID } from "node:crypto";
import { repositoryIdentity } from "../../src/core/activation.js";
import { readCommittedLedger } from "../../src/core/ledger.js";
import { recordReviewRound, readReviewRounds, reviewSubjectDigest } from "../../src/core/review-rounds.js";
import type { ReviewRoundInput } from "../../src/contracts/review.js";
import { batchReviewSubject, admitIntegration, type IntegrationRequest } from "../../src/core/dispatch.js";
import { finalReviewSubject } from "../../src/core/handoff.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex, type LoopId } from "../../src/contracts/domain.js";
import type { CommandEvidenceRecord, H1Harness } from "../../src/contracts/harness.js";
import { evidencePaths, observedWorkspaceDigest } from "../../src/core/evidence.js";
import { observeHandoffFreshnessFacts, type FinalizeInput } from "../../src/core/handoff.js";
import { openLedger, type LoopLedger } from "../../src/core/ledger.js";
import { runEvidenceCommand, sealWaveInput } from "../../src/core/manifests.js";
import { resolveLayout } from "../../src/core/paths.js";
import { sealH1, forgeH0, type H0Input, type H1Input } from "../../src/core/harness.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { readProjectPolicyDigest } from "../../src/core/project-policy.js";

/** Test-only fixtures never represent live model review evidence. */
export async function fixtureH0(input: H0Input) {
  const identity = await repositoryIdentity(input.repositoryRoot);
  return forgeH0({ ...input, repositoryId: identity.repositoryId, repositoryRoot: identity.repositoryRoot });
}
export async function ensureFixtureAuthority(root: string, loopId: LoopId) {
  const layout = resolveLayout(root, loopId);
  if (existsSync(layout.loopJson)) {
    const view = await readCommittedLedger(layout);
    if (view.transactions.some(entry => entry.kind === "AUTHORIZATION")) return;
    if (view.transactions.length || view.cursor.sequence) throw new Error("Nonempty grantless fixtures must initialize before their first transaction.");
    await rm(layout.loopRoot, { recursive: true });
  }
  await initializeLoop({ workspace: root, loopId, task: "Test fixture scope", request: { prompt: "$loop-engineering implement the test fixture scope" } });
}
export async function recordFixtureReview(input: Omit<ReviewRoundInput, "responses" | "requiredReviewers" | "risk"> & { workspace: string }) {
  await ensureFixtureAuthority(input.workspace, input.loopId);
  const existing = await readReviewRounds(input.workspace, input.loopId, input.gateId);
  if (existing.length) return existing.at(-1)!;
  const requiredReviewers = [{ actor: "fixture-correctness", role: "CORRECTNESS_FEASIBILITY" as const }, { actor: "fixture-constraints", role: "CONSTRAINTS_EVIDENCE" as const }, { actor: "fixture-safety", role: "SAFETY_ENVIRONMENT" as const }];
  const root = join(resolveLayout(input.workspace, input.loopId).loopRoot, "fixture-review-receipts");
  await mkdir(root, { recursive: true });
  const responses = [];
  for (const reviewer of requiredReviewers) {
    const sessionId = randomUUID();
    const response = { ...reviewer, subjectDigest: reviewSubjectDigest(input.subject), verdict: "APPROVE" as const, findings: [], evidenceIds: [] };
    const bytes = canonicalJsonBytes({ ...response, sessionId });
    const path = join(root, `${sessionId}.json`);
    await writeFile(path, bytes);
    responses.push({ ...response, receipt: { path, digest: sha256Hex(bytes), sessionId } });
  }
  return recordReviewRound({ ...input, risk: "HIGH", requiredReviewers, responses });
}
export async function reviewedFixtureInput(root: string, input: H1Input): Promise<H1Input> {
  const text = `Fixture plan: ${input.objective}`;
  const subject = { kind: "PLAN" as const, text, acceptance: input.acceptance };
  const gateId = `plan-${reviewSubjectDigest(subject).slice(0, 24)}`;
  await recordFixtureReview({ workspace: root, loopId: input.loopId, gateId, gate: "PLAN", subject, implementerActors: ["worker"] });
  return { ...input, planDigest: reviewSubjectDigest(subject), reviewBinding: { workspace: root, gateId } };
}
export async function reviewedFixtureH1(root: string, input: H1Input, ledger: LoopLedger): Promise<H1Harness> {
  return sealH1(await reviewedFixtureInput(root, input), ledger);
}
export async function reviewedFixtureIntegration(input: IntegrationRequest) {
  const subject = await batchReviewSubject(input.workspace, input.loopId, input.bundleDigest);
  const gateId = `batch-${input.bundleDigest.slice(0, 24)}`;
  await recordFixtureReview({ workspace: input.workspace, loopId: input.loopId, gateId, gate: "BATCH", subject, implementerActors: ["worker"] });
  return admitIntegration({ ...input, reviewGateId: gateId });
}

export async function sealFixtureH1(root: string, input: H1Input, ledger: LoopLedger): Promise<H1Harness> {
  await fixtureGit(root);
  const layout = resolveLayout(root, input.loopId);
  if (!existsSync(layout.projectPolicyJson)) {
    const content = { schema_version: 2, risk_class: "LOW", included_paths: ["**"], excluded_paths: [], environment_gates: [], allowed_tools: [], denied_actions: [] };
    await writeFile(layout.projectPolicyJson, JSON.stringify({ ...content, digest: sha256Hex(canonicalJsonBytes(content)) }));
  }
  const policy = (await readProjectPolicyDigest(layout))!;
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const wave = await sealWaveInput({ root, loopId: input.loopId, waveId: "wave-fixture", repositoryId: "repository-001", baseSha: head, h1PolicyDigest: policy });
  await ledger.transact("WAVE_INPUT", await ledger.cursor(), async () => wave);
  return reviewedFixtureH1(root, { ...input, projectPolicyDigest: policy, waveInputDigest: wave.digest }, ledger);
}

export async function fixtureGit(root: string): Promise<void> {
  if (existsSync(join(root, ".git"))) return;
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, ".gitignore"), ".ai-loop/\n.codegraph/\n");
  await writeFile(join(root, "fixture.txt"), "Real execution fixture.\n");
  execFileSync("git", ["-C", root, "add", ".gitignore", "fixture.txt"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Plugin Test", "-c", "user.email=plugin-test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Fixture"]);
}

export async function registerFixtureEvidence(root: string, loopId: LoopId, h1: H1Harness, id = "E-STATIC-1"): Promise<CommandEvidenceRecord> {
  await fixtureGit(root);
  const layout = resolveLayout(root, loopId);
  const paths = evidencePaths(layout, id);
  if (existsSync(paths.record)) return JSON.parse(await readFile(paths.record, "utf8")) as CommandEvidenceRecord;
  await mkdir(paths.root, { recursive: true });
  const record = await runEvidenceCommand({ loopId, evidenceId: id, workItemId: "static", attempt: 1, actorRole: "worker",
    h1Digest: h1.digest, waveInputDigest: h1.wave_input_digest, outputTreeDigest: await observedWorkspaceDigest(root), executable: process.execPath,
    versionArgs: ["--version"], args: ["--eval", "process.stdout.write('verified fixture')"], cwd: root, envAllowlist: [], timeoutMs: 5000,
    maxStdoutBytes: 1024, maxStderrBytes: 1024, evidenceDirectory: paths.root, declaredArtifacts: [] });
  const ledger = await openLedger(layout);
  await ledger.transact("EVIDENCE", await ledger.cursor(), async () => record);
  return record;
}

export async function realFinalizeInput(input: FinalizeInput): Promise<FinalizeInput> {
  const layout = resolveLayout(input.workspace, input.loopId);
  if (!existsSync(layout.loopMarkdown)) await writeFile(layout.loopMarkdown, "# Fixture Loop\n");
  const record = await registerFixtureEvidence(input.workspace, input.loopId, input.h1);
  const observed = await observeHandoffFreshnessFacts(input.workspace, input.loopId);
  if (observed.kind !== "OBSERVED") throw new Error(observed.reason);
  const subject = finalReviewSubject({ ...input, ...observed.facts });
  const gateId = `final-${reviewSubjectDigest(subject).slice(0, 24)}`;
  await recordFixtureReview({ workspace: input.workspace, loopId: input.loopId, gateId, gate: "FINAL_INTEGRATED", subject, implementerActors: [input.actorRole] });
  return { ...input, ...observed.facts, reviewGateId: gateId, evidence: [record], harnessFacts: { ...input.harnessFacts, evidence: [record] } };
}
