import { withAuthorityCommit } from "./authority-fence.js";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import type { H1Harness } from "../contracts/harness.js";
import type { H1Input } from "./harness.js";
import { capabilityPermission, assertCurrentLoopAuthority } from "./activation.js";
import { atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { assertSettledDispatch } from "./dispatch.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { acquireLock } from "./lock.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { assertJointReviewPassed, evaluateReviewRound, readReviewRounds } from "./review-rounds.js";

export interface ScopedPlan {
  text: string;
  objective: string;
  acceptance: readonly string[];
  outOfScope: readonly string[];
  readablePaths: readonly string[];
  writablePaths: readonly string[];
  capabilities: H1Harness["capabilities"];
  actors: H1Harness["actors"];
  budgets: H1Harness["budgets"];
  stopRules: readonly string[];
  environmentGates: H1Harness["environment_gates"];
  resultSchemas: readonly string[];
}
export interface PlanRevisionCandidate {
  schema_version: 1;
  loop_id: LoopId;
  revision_id: string;
  gate_id: string;
  task_scope_digest: Digest;
  authorization_digest: Digest;
  old_h1_digest: Digest;
  old_wave_input_digest: Digest;
  plan_digest: Digest;
  plan: ScopedPlan;
  created_at: string;
  digest: Digest;
}
export interface PlanRevisionReceipt {
  schema_version: 1;
  loop_id: LoopId;
  candidate_digest: Digest;
  review_round_digest: Digest;
  authorization_digest: Digest;
  task_scope_digest: Digest;
  old_h1_digest: Digest;
  old_wave_input_digest: Digest;
  plan_digest: Digest;
}
interface RevisionPointer { schema_version: 1; candidate_digest: Digest }
function rootFor(workspace: string, loopId: LoopId): string { return join(resolveLayout(workspace, loopId).loopRoot, "plan-revisions"); }
function same(left: unknown, right: unknown): boolean { return Buffer.compare(Buffer.from(canonicalJsonBytes(left)), Buffer.from(canonicalJsonBytes(right))) === 0; }
function subset(values: readonly string[], allowed: readonly string[]): boolean { return values.every((value) => allowed.includes(value)); }
/** Conservative containment: unchanged scope entries or removing entries is allowed; new glob syntax is never inferred. */
export function assertScopedPlanRevision(current: H1Harness, plan: ScopedPlan): void {
  if (typeof plan.text !== "string" || plan.text.trim() === "" || plan.objective !== current.objective) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision must preserve the authorized objective.");
  if (!subset(plan.readablePaths, current.readable_paths) || !subset(plan.writablePaths, current.writable_paths)) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision cannot widen paths.");
  if (!subset(current.acceptance, plan.acceptance) || !subset(current.out_of_scope, plan.outOfScope) || !subset(current.stop_rules, plan.stopRules)) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision cannot weaken acceptance, exclusions, or stop rules.");
  if (plan.capabilities.some((capability) => !current.capabilities.some((old) => same(old, capability))) || plan.actors.some((actor) => !current.actors.some((old) => old.actor_role === actor.actor_role && old.model_class === actor.model_class && subset(actor.capabilities, old.capabilities)))) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision cannot expand actor capabilities or weaken enforcement.");
  for (const name of ["attempts", "reviews", "transitions"] as const) {
    if (!Number.isSafeInteger(plan.budgets[name]) || plan.budgets[name] < 1 || plan.budgets[name] > current.budgets[name]) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision cannot increase or invalidate budgets.");
  }
  if (!same(plan.environmentGates, current.environment_gates) || !same(plan.resultSchemas, current.result_schemas)) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision must preserve environment gates and result contracts.");
}
async function currentH1(workspace: string, loopId: LoopId): Promise<H1Harness> {
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const h1 = view.transactions.filter((entry) => entry.kind === "HARNESS").map((entry) => entry.artifact as H1Harness).find((entry) => entry.digest === view.snapshot.current_harness_digest);
  if (!h1 || h1.kind !== "H1") throw new LoopError("HARNESS_REQUIRED", "Scoped plan revision requires the current sealed H1.");
  return h1;
}
export async function readPlanRevisionCandidate(workspace: string, loopId: LoopId, digest: Digest): Promise<PlanRevisionCandidate> {
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new LoopError("SCHEMA_INVALID", "Invalid candidate digest.");
  const root = rootFor(workspace, loopId);
  await assertDedicatedPath(workspace, root);
  await assertDedicatedPath(workspace, join(root, `${digest}.json`));
  const candidate = JSON.parse(await readFile(join(root, `${digest}.json`), "utf8")) as PlanRevisionCandidate;
  const { digest: recorded, ...content } = candidate;
  if (recorded !== digest || sha256Hex(canonicalJsonBytes(content)) !== digest || candidate.loop_id !== loopId || candidate.plan_digest !== sha256Hex(candidate.plan.text)) throw new LoopError("SCHEMA_INVALID", "Plan revision candidate integrity failed.");
  return candidate;
}
async function readPointer(workspace: string, loopId: LoopId): Promise<RevisionPointer | null> {
  const path = join(rootFor(workspace, loopId), "current.json");
  await assertDedicatedPath(workspace, path);
  try {
    const pointer = JSON.parse(await readFile(path, "utf8")) as RevisionPointer;
    if (pointer.schema_version !== 1 || !/^[a-f0-9]{64}$/u.test(pointer.candidate_digest)) throw new LoopError("SCHEMA_INVALID", "Invalid plan revision pointer.");
    return pointer;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function beginPlanRevisionLocked(input: { workspace: string; loopId: LoopId; revisionId: string; gateId: string; plan: ScopedPlan }): Promise<PlanRevisionCandidate> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(input.revisionId) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(input.gateId)) throw new LoopError("SCHEMA_INVALID", "Invalid revision or gate ID.");
  const permission = await capabilityPermission(input.workspace, input.loopId, "plan_revision");
  const authority = await assertCurrentLoopAuthority(input.workspace, input.loopId);
  if (!permission.authorized || !authority.authorization || ["COMPLETE", "CANCELLED", "NON_CONVERGENT"].includes(authority.snapshot.status) || ["HANDOFF_READY", "CANCELLED"].includes(authority.snapshot.phase)) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision requires an open Loop with explicit revision capability.");
  await assertSettledDispatch(input.workspace, input.loopId, { allowPendingBundles: true });
  const current = await currentH1(input.workspace, input.loopId);
  assertScopedPlanRevision(current, input.plan);
  const root = rootFor(input.workspace, input.loopId);
  await assertDedicatedPath(input.workspace, root);
  await mkdir(root, { recursive: true });
  const lease = await acquireLock({ target: join(root, "revision"), ownerId: `revision-${process.pid}`, ttlMs: 30_000 });
  try {
    const fresh = await assertCurrentLoopAuthority(input.workspace, input.loopId);
    if (fresh.authorization.digest !== authority.authorization.digest || fresh.snapshot.current_harness_digest !== current.digest) throw new LoopError("CAS_MISMATCH", "Revision authority or Harness changed before candidate publication.");
    const pointer = await readPointer(input.workspace, input.loopId);
    if (pointer) {
      const previous = await readPlanRevisionCandidate(input.workspace, input.loopId, pointer.candidate_digest);
      if (previous.old_h1_digest === current.digest && previous.revision_id === input.revisionId && previous.gate_id === input.gateId && previous.authorization_digest === authority.authorization.digest && same(previous.plan, input.plan)) {
        const ledger = await openLedger(resolveLayout(input.workspace, input.loopId));
        const snapshot = await ledger.snapshot();
        if (snapshot.status !== "PAUSED") await ledger.transition(snapshot.phase, "PAUSED", await ledger.cursor());
        return previous;
      }
      if (previous.old_h1_digest === current.digest || previous.plan_digest !== current.plan_digest) {
        const rounds = await readReviewRounds(input.workspace, input.loopId, previous.gate_id);
        if (previous.revision_id !== input.revisionId || previous.gate_id !== input.gateId || rounds.length === 0 || rounds.length >= 2 || evaluateReviewRound(rounds.at(-1)!).kind === "PASS") throw new LoopError("AUTHORIZATION_REQUIRED", "An earlier revision still requires review and fresh Harness sealing; only a bounded second candidate may replace a REVISE round.");
      }
    }
    const content = { schema_version: 1 as const, loop_id: input.loopId, revision_id: input.revisionId, gate_id: input.gateId, task_scope_digest: authority.authorization.task_scope_digest, authorization_digest: authority.authorization.digest, old_h1_digest: current.digest, old_wave_input_digest: current.wave_input_digest, plan_digest: sha256Hex(input.plan.text), plan: structuredClone(input.plan), created_at: new Date().toISOString() };
    const candidate = { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
    await lease.runExclusive(async () => {
      const handle = await open(join(root, `${candidate.digest}.json`), "wx", 0o600);
      try { await handle.writeFile(canonicalJsonBytes(candidate)); await handle.sync(); } finally { await handle.close(); }
      await atomicWriteJson(join(root, "current.json"), { schema_version: 1, candidate_digest: candidate.digest });
    });
    // No live worker may remain. The pointer fences pending sealed bundles and old results;
    // their old H1/WaveInput cannot become fresh for the promoted plan.
    const ledger = await openLedger(resolveLayout(input.workspace, input.loopId));
    const snapshot = await ledger.snapshot();
    if (snapshot.status !== "PAUSED") await ledger.transition(snapshot.phase, "PAUSED", await ledger.cursor());
    return candidate;
  } finally { await lease.release(); }
}
/** Called by the ledger inside its CAS-protected transaction; never accepts caller pass flags. */
export async function validatePlanRevisionPromotion(workspace: string, loopId: LoopId, candidateDigest: Digest): Promise<PlanRevisionReceipt> {
  const pointer = await readPointer(workspace, loopId);
  if (pointer?.candidate_digest !== candidateDigest) throw new LoopError("CAS_MISMATCH", "The current plan revision candidate changed.");
  const candidate = await readPlanRevisionCandidate(workspace, loopId, candidateDigest);
  const permission = await capabilityPermission(workspace, loopId, "plan_revision");
  const authority = await assertCurrentLoopAuthority(workspace, loopId);
  if (!permission.authorized || authority.authorization?.digest !== candidate.authorization_digest || authority.authorization.task_scope_digest !== candidate.task_scope_digest) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision authority or task scope changed.");
  await assertSettledDispatch(workspace, loopId, { allowPendingBundles: true });
  const current = await currentH1(workspace, loopId);
  if (current.digest !== candidate.old_h1_digest) throw new LoopError("CAS_MISMATCH", "Plan revision is based on a stale Harness.");
  assertScopedPlanRevision(current, candidate.plan);
  const review = await assertJointReviewPassed({ workspace, loopId, gateId: candidate.gate_id, gate: "PLAN", subjectDigest: candidate.plan_digest, acceptance: candidate.plan.acceptance, minimumRisk: current.environment_gates.some((gate) => ["HIL", "BENCH", "CLOSED_COURSE", "REAL_VEHICLE_ROBOT"].includes(gate.node)) ? "HIGH" : "LOW" });
  return { schema_version: 1, loop_id: loopId, candidate_digest: candidate.digest, review_round_digest: review.digest, authorization_digest: candidate.authorization_digest, task_scope_digest: candidate.task_scope_digest, old_h1_digest: candidate.old_h1_digest, old_wave_input_digest: candidate.old_wave_input_digest, plan_digest: candidate.plan_digest };
}
async function promotePlanRevisionLocked(workspace: string, loopId: LoopId, candidateDigest: Digest): Promise<PlanRevisionReceipt> {
  const pointer = await readPointer(workspace, loopId);
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const committed = view.transactions.find((entry) => entry.kind === "PLAN_REVISION" && (entry.artifact as PlanRevisionReceipt).candidate_digest === candidateDigest);
  if (committed && pointer?.candidate_digest === candidateDigest) return committed.artifact as PlanRevisionReceipt;
  // Validate before writing ledger Intent; the method repeats validation under its writer lock.
  await validatePlanRevisionPromotion(workspace, loopId, candidateDigest);
  const ledger = await openLedger(resolveLayout(workspace, loopId));
  return (await ledger.transitionPlanRevision(candidateDigest, await ledger.cursor())).artifact;
}
export async function assertPlanRevisionAllowsDispatch(workspace: string, loopId: LoopId, h1Digest: Digest, waveInputDigest: Digest): Promise<void> {
  const pointer = await readPointer(workspace, loopId);
  if (!pointer) return;
  const candidate = await readPlanRevisionCandidate(workspace, loopId, pointer.candidate_digest);
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  if (!view.transactions.some((entry) => entry.kind === "PLAN_REVISION" && (entry.artifact as PlanRevisionReceipt).candidate_digest === candidate.digest)) throw new LoopError("HARNESS_DRIFT", "Dispatch is paused for joint review of the plan revision.");
  const h1 = await currentH1(workspace, loopId);
  if (h1Digest !== h1.digest || h1.digest === candidate.old_h1_digest || h1.plan_digest !== candidate.plan_digest || waveInputDigest !== h1.wave_input_digest || waveInputDigest === candidate.old_wave_input_digest) throw new LoopError("HARNESS_DRIFT", "Plan revision requires a newly sealed H1 and WaveInput; old results are stale.");
}
export async function assertPlanRevisionForSeal(workspace: string, input: H1Input): Promise<void> {
  const pointer = await readPointer(workspace, input.loopId);
  if (!pointer) return;
  const candidate = await readPlanRevisionCandidate(workspace, input.loopId, pointer.candidate_digest);
  const view = await readCommittedLedger(resolveLayout(workspace, input.loopId));
  if (!view.transactions.some((entry) => entry.kind === "PLAN_REVISION" && (entry.artifact as PlanRevisionReceipt).candidate_digest === candidate.digest)) throw new LoopError("HARNESS_REQUIRED", "Plan revision has not been jointly reviewed and promoted.");
  const promotionIndex = view.transactions.map((entry, index) => entry.kind === "PLAN_REVISION" && (entry.artifact as PlanRevisionReceipt).candidate_digest === candidate.digest ? index : -1).reduce((last, index) => Math.max(last, index), -1);
  if (!view.transactions.slice(promotionIndex + 1).some((entry) => entry.kind === "WAVE_INPUT" && (entry.artifact as { digest?: string }).digest === input.waveInputDigest)) throw new LoopError("HARNESS_REQUIRED", "Plan revision requires a new committed WaveInput after promotion.");
  const proposed = { text: candidate.plan.text, objective: input.objective, acceptance: input.acceptance, outOfScope: input.outOfScope, readablePaths: input.readablePaths, writablePaths: input.writablePaths, capabilities: input.capabilities, actors: input.actors, budgets: input.budgets, stopRules: input.stopRules, environmentGates: input.environmentGates, resultSchemas: input.resultSchemas };
  if (!same(proposed, candidate.plan) || input.planDigest !== candidate.plan_digest || input.waveInputDigest === candidate.old_wave_input_digest || input.reviewBinding?.gateId !== candidate.gate_id) throw new LoopError("HARNESS_REQUIRED", "New Harness must seal the exact promoted plan and a fresh WaveInput.");
}

/** Serialize revision, sealing and dispatch admission so a paused candidate cannot race a new attempt. */
async function withPlanRevisionControlLocked<T>(workspace: string, loopId: LoopId, action: () => Promise<T>): Promise<T> {
  const layout = resolveLayout(workspace, loopId);
  const view = await assertCurrentLoopAuthority(workspace, loopId);
  if (["HANDOFF_READY", "CANCELLED"].includes(view.snapshot.phase) || ["COMPLETE", "CANCELLED", "NON_CONVERGENT"].includes(view.snapshot.status)) throw new LoopError("AUTHORIZATION_REQUIRED", "Closed Loops cannot mutate execution control.");
  await assertDedicatedPath(workspace, layout.loopRoot);
  const controlRoot = join(layout.loopRoot, "execution-control");
  await assertDedicatedPath(workspace, controlRoot);
  // Its dedicated parent prevents nested ledger/review locks from sharing this guard.
  // Keep the OS guard for the whole operation, so expiry/reconciliation cannot fence
  // a live publisher midway through a long integration or Harness transaction.
  const lease = await acquireLock({ target: join(controlRoot, "control"), ownerId: `execution-${process.pid}`, ttlMs: 120_000 });
  try {
    return await lease.runExclusive(async () => {
      await assertCurrentLoopAuthority(workspace, loopId);
      return action();
    });
  } finally { await lease.release(); }
}
export async function withPlanRevisionControl<T>(workspace: string, loopId: LoopId, action: () => Promise<T>, implementation = true, beforeCommit?: () => void | Promise<void>): Promise<T> {
  return withAuthorityCommit(workspace, loopId, { implementation, ...(beforeCommit ? { beforeCommit } : {}) }, () => withPlanRevisionControlLocked(workspace, loopId, action));
}
export async function beginPlanRevision(input: { workspace: string; loopId: LoopId; revisionId: string; gateId: string; plan: ScopedPlan }): Promise<PlanRevisionCandidate> {
  const permission = await capabilityPermission(input.workspace, input.loopId, "plan_revision");
  if (!permission.authorized) throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revision requires an open Loop with explicit revision capability.");
  await assertCurrentLoopAuthority(input.workspace, input.loopId);
  return withPlanRevisionControl(input.workspace, input.loopId, async () => beginPlanRevisionLocked(input));
}
export async function promotePlanRevision(workspace: string, loopId: LoopId, candidateDigest: Digest): Promise<PlanRevisionReceipt> {
  await assertCurrentLoopAuthority(workspace, loopId);
  return withPlanRevisionControl(workspace, loopId, async () => promotePlanRevisionLocked(workspace, loopId, candidateDigest));
}

export async function planReviewScope(workspace: string, loopId: LoopId, planDigest: Digest): Promise<string> {
  const pointer = await readPointer(workspace, loopId);
  if (!pointer) return "initial-plan";
  const candidate = await readPlanRevisionCandidate(workspace, loopId, pointer.candidate_digest);
  if (candidate.plan_digest !== planDigest) throw new LoopError("HARNESS_DRIFT", "Plan review must bind the current revision candidate.");
  return `revision:${candidate.revision_id}`;
}
