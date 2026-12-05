import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import type { EvidenceRecord } from "../contracts/harness.js";
import type { AnalysisValidationBinding, AnalysisValidationPlan } from "../contracts/analysis-validation.js";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { assertControlPath, withAuthorityCommit } from "./authority-fence.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";
import { assertSourceSnapshotCurrent, verifySourceSnapshotInputs } from "./subject-snapshot.js";
import { readVerifiedEvidence } from "./knowledge-sources.js";
import { assertValidationEnvironmentCurrent, preflightValidationEnvironment, resolveValidationEnvironment, unavailableValidationEnvironment } from "./validation-environment.js";

const digest = (value: unknown): Digest => sha256Hex(canonicalJsonBytes(value));
function reject(message: string): never { throw new LoopError("HARNESS_REQUIRED", message); }
/** Defaults are materialized before sealing, so omission cannot alter a declared requirement. */
export function canonicalAnalysisValidationPlan(plan: AnalysisValidationPlan): AnalysisValidationPlan {
  if (!plan || typeof plan !== "object" || Object.keys(plan).some(key => !["schema_version", "environment", "recipe", "required_evidence"].includes(key)) || plan.schema_version !== 1 || !plan.environment || !plan.recipe || Object.keys(plan.recipe).some(key => !["argv", "cwd", "timeout_ms"].includes(key)) || !Array.isArray(plan.recipe.argv) || !plan.recipe.argv.length
    || plan.recipe.argv.some(arg => typeof arg !== "string" || arg.includes("\0")) || !plan.recipe.argv[0]?.trim()
    || !Number.isInteger(plan.recipe.timeout_ms) || plan.recipe.timeout_ms < 1 || plan.recipe.timeout_ms > 600_000
    || plan.recipe.cwd !== "/source"
    || !/^\/(?:usr\/bin|opt\/ros\/humble)\//u.test(plan.recipe.argv[0]!) || posix.normalize(plan.recipe.argv[0]!) !== plan.recipe.argv[0]
    || !Array.isArray(plan.required_evidence) || !plan.required_evidence.length
    || plan.required_evidence.some(item => !item || Object.keys(item).some(key => !["evidence_id", "outcome"].includes(key)) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(item.evidence_id) || ![undefined, "EXECUTED", "PASS"].includes(item.outcome))
    || new Set(plan.required_evidence.map(item => item.evidence_id)).size !== plan.required_evidence.length) reject("Validation requires cwd exactly /source, a canonical absolute executable under /usr/bin or /opt/ros/humble, and unique required evidence IDs.");
  return { schema_version: 1, environment: structuredClone(plan.environment), recipe: structuredClone(plan.recipe),
    required_evidence: plan.required_evidence.map(item => ({ evidence_id: item.evidence_id, outcome: item.outcome ?? "EXECUTED" })) };
}
export async function readAnalysisValidation(workspace: string, loopId: LoopId): Promise<AnalysisValidationBinding | null> {
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const records = view.transactions.filter(entry => entry.kind === "ANALYSIS_VALIDATION");
  if (!records.length) return null;
  if (records.length !== 1) reject("Analysis validation plan and readiness are immutable; duplicate declarations are invalid.");
  const binding = validateSchema<AnalysisValidationBinding>("analysis-validation", records[0]!.artifact);
  const { digest: sealed, ...content } = binding;
  if (binding.loop_id !== loopId || digest(content) !== sealed || digest(binding.plan) !== binding.plan_digest
    || digest(canonicalAnalysisValidationPlan(binding.plan)) !== binding.plan_digest) reject("Validation declaration binding is invalid.");
  const { digest: readinessDigest, ...readinessContent } = binding.readiness;
  if (digest(readinessContent) !== readinessDigest || digest(binding.readiness.request) !== digest(binding.plan.environment)
    || binding.resolved && digest(binding.resolved.request) !== digest(binding.plan.environment)) reject("Readiness receipt differs from the declared environment request.");
  return binding;
}
/** Resolve/preflight before workers are registered, with all persistent output in scoped control storage. */
export async function registerAnalysisValidation(input: { workspace: string; loopId: LoopId; plan: AnalysisValidationPlan; timeout_ms?: number }): Promise<AnalysisValidationBinding> {
  return withAuthorityCommit(input.workspace, input.loopId, {}, async () => {
    const plan = canonicalAnalysisValidationPlan(input.plan); const planDigest = digest(plan);
    if (input.timeout_ms !== undefined && (!Number.isSafeInteger(input.timeout_ms) || input.timeout_ms < 1 || input.timeout_ms > 600_000)) reject("Invalid validation preflight timeout.");
    const existing = await readAnalysisValidation(input.workspace, input.loopId);
    if (existing) {
      if (existing.plan_digest !== planDigest) reject("Declared validation requirements cannot be changed or downgraded.");
      return existing;
    }
    const executable = plan.recipe.argv[0]!;
    let canonicalExecutable: string;
    try { canonicalExecutable = await realpath(executable); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; reject("Validation recipe executable is unavailable; no immutable plan was committed."); }
    if (!/^\/(?:usr\/(?:bin|lib|lib64|share)|opt\/ros\/humble)\//u.test(canonicalExecutable!)) reject("Validation recipe executable target is outside supported environment prefixes.");
    const executableInfo = await lstat(canonicalExecutable!);
    if (!executableInfo.isFile() || !(executableInfo.mode & 0o111)) reject("Validation recipe must name an executable file before declaring the immutable plan.");
    const layout = resolveLayout(input.workspace, input.loopId);
    const view = await readCommittedLedger(layout);
    if (view.snapshot.status !== "ACTIVE" || !["CONTRACTED", "ANALYZING"].includes(view.snapshot.phase)
      || view.transactions.some(entry => ["ANALYSIS_WORKFLOW", "ANALYSIS_DELIVERABLE", "EVIDENCE"].includes(entry.kind))) reject("Declare validation readiness before any analysis work, report, or evidence registration.");
    const source = await assertSourceSnapshotCurrent(input.workspace, input.loopId);
    const root = join(layout.loopRoot, "execution-control", "validation", planDigest);
    await assertControlPath(input.workspace, input.loopId, join(root, "closure"));
    await mkdir(root, { recursive: true });
    let resolved: AnalysisValidationBinding["resolved"] = null;
    let readiness: AnalysisValidationBinding["readiness"];
    try { resolved = await resolveValidationEnvironment(plan.environment, { scratch_root: root }); }
    catch (error) { if (!(error instanceof LoopError) || error.code !== "ISOLATION_UNAVAILABLE") throw error;
      readiness = unavailableValidationEnvironment(plan.environment, error); }
    if (resolved && (!resolved.entries.some(entry => entry.path === executable) || !resolved.entries.some(entry => entry.path === canonicalExecutable && entry.kind === "file" && (entry.mode & 0o111)))) reject("Validation recipe executable is outside the sealed environment closure; no immutable plan was committed.");
    if (resolved) readiness = await preflightValidationEnvironment(resolved, { timeout_ms: input.timeout_ms ?? Math.min(plan.recipe.timeout_ms, 60_000) });
    const content = { schema_version: 1 as const, loop_id: input.loopId, snapshot_digest: source.digest, authorization_digest: source.authorization_digest,
      task_scope_digest: source.task_scope_digest, plan_digest: planDigest, plan, resolved, readiness: readiness! };
    const binding = validateSchema<AnalysisValidationBinding>("analysis-validation", { ...content, digest: digest(content) });
    const ledger = await openLedger(layout);
    await ledger.transact("ANALYSIS_VALIDATION", await ledger.cursor(), async () => {
      await verifySourceSnapshotInputs(input.workspace, source);
      return binding;
    });
    return binding;
  });
}
export async function assertAnalysisReadiness(workspace: string, loopId: LoopId): Promise<void> {
  const binding = await readAnalysisValidation(workspace, loopId); if (!binding) return;
  const source = await assertSourceSnapshotCurrent(workspace, loopId, binding.snapshot_digest);
  if (source.authorization_digest !== binding.authorization_digest || source.task_scope_digest !== binding.task_scope_digest) reject("Validation authority or task scope changed.");
  if (binding.readiness.status !== "READY" || !binding.resolved) reject(`Required validation environment is NOT_READY: ${binding.readiness.failure_stage ?? "UNKNOWN"}.`);
  await assertValidationEnvironmentCurrent(binding.resolved, binding.readiness);
}
export async function assertAnalysisValidationEvidence(workspace: string, loopId: LoopId): Promise<void> {
  const binding = await readAnalysisValidation(workspace, loopId); if (!binding) return;
  await assertAnalysisReadiness(workspace, loopId);
  for (const requirement of binding.plan.required_evidence) {
    const record = await readVerifiedEvidence(workspace, loopId, requirement.evidence_id);
    assertAnalysisValidationRecord(binding, requirement, record);
  }
}

/** Required dynamic evidence cannot be replaced by an observation or by a preflight-only receipt. */
export function assertAnalysisValidationRecord(binding: AnalysisValidationBinding, requirement: AnalysisValidationPlan["required_evidence"][number], record: EvidenceRecord): void {
    if (record.kind !== "COMMAND" || !["PASS", "FAIL"].includes(record.result)
      || (requirement.outcome === "PASS" && record.result !== "PASS")) reject(`Required evidence ${requirement.evidence_id} must be an actual ${requirement.outcome ?? "EXECUTED"} command result.`);
    if (record.snapshot_digest !== binding.snapshot_digest || record.authorization_digest !== binding.authorization_digest || record.task_scope_digest !== binding.task_scope_digest
      || record.validation_environment?.status !== "READY" || record.validation_environment.environment_digest !== binding.readiness.environment_digest
      || record.validation_environment.request_digest !== binding.readiness.request_digest || record.validation_environment.profile_digest !== binding.readiness.profile_digest
      || record.validation_environment.closure_manifest_digest !== binding.readiness.closure_manifest_digest
      || digest(record.argv) !== digest(binding.plan.recipe.argv) || record.cwd !== binding.plan.recipe.cwd || record.timeout_ms !== binding.plan.recipe.timeout_ms) reject(`Required evidence ${requirement.evidence_id} does not match the immutable source, authority, and command recipe.`);
}
