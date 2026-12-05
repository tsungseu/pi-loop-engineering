import { tmpdir } from "node:os";
import { constants } from "node:fs";
import { checkAuthority, withAuthorityCommit, assertControlPath } from "./authority-fence.js";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { LoopError, sha256Hex, type Digest, type EnvironmentNode, type LoopId } from "../contracts/domain.js";
import type { CommandEvidenceRecord, ObservationEvidenceRecord, ContentManifest, EvidenceRecord, H1Harness, SystemCxxRequest, SystemCxxEvidence } from "../contracts/harness.js";
import type { WaveInput } from "../contracts/dispatch.js";
import { atomicWriteJson, atomicWriteFile, canonicalJsonBytes } from "./atomic-json.js";
import { evaluateGate } from "./harness.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { buildEvidenceWorkspaceManifest, runEvidenceCommand, type ArtifactBinding } from "./manifests.js";
import { assertContained, parseLoopId, resolveLayout, type LoopLayout } from "./paths.js";
import { validateSchema } from "./schema.js";
import { assertCurrentProjectPolicy } from "./project-policy.js";

import { assertSourceSnapshotCurrent, verifySourceSnapshotInputs } from "./subject-snapshot.js";
import { assertIsolationAvailable, createIsolationContext, ISOLATED_ENVIRONMENT, ISOLATION_PROFILE, materializeSnapshot, runIsolatedCommand } from "./isolated-command.js";
import { importOrdinaryOutputs, readOrdinaryFile } from "./safe-snapshot-output.js";
import type { SourceSnapshot } from "../contracts/analysis.js";
import { preflightSystemCxx, probeRecord, resolveSystemCxx, systemCxxPassed, validateSystemCxxRequest } from "./system-cxx.js";
import { assertValidationEnvironmentCurrent, createValidationIsolationContext, preflightValidationEnvironment, resolveValidationEnvironment, unavailableValidationEnvironment, validateValidationEnvironmentRequest } from "./validation-environment.js";
import type { Ros2NativeEnvironmentRequest, ResolvedValidationEnvironment, ValidationReadinessReceipt } from "../contracts/validation-environment.js";

export interface EvidenceRunRequest {
  loop_id: LoopId;
  evidence_id: string;
  work_item_id: string;
  attempt: number;
  actor_role: string;
  expected_h1_digest?: Digest;
  expected_snapshot_digest?: Digest;
  scope?: "SOURCE_STATIC" | "UNIT";
  executable: string;
  version_args: readonly string[];
  args: readonly string[];
  env_allowlist: readonly string[];
  timeout_ms: number;
  stdout_limit_bytes: number;
  stderr_limit_bytes: number;
  declared_artifacts: readonly Extract<ArtifactBinding, { kind: "file" }>[];
  toolchain?: SystemCxxRequest;
  validation_environment?: Ros2NativeEnvironmentRequest;
  expected_environment_digest?: Digest;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u;
const PHYSICAL_NODES = new Set(["HIL", "BENCH", "CLOSED_COURSE", "REAL_VEHICLE_ROBOT"]);

function commandScope(node: EnvironmentNode): CommandEvidenceRecord["scope"] {
  if (node === "UNIT_COMPONENT") return "UNIT";
  if (node === "SOURCE_STATIC" || node === "REPLAY" || node === "SIMULATION" || node === "SIL") return node;
  throw new LoopError("AUTHORIZATION_REQUIRED", "Managed command evidence cannot claim physical environment scope.");
}

function assertLocalGateBindings(h1: H1Harness, evidenceId: string, workItemId: string): void {
  const gates = h1.environment_gates.filter((gate) => gate.evidence_ids.includes(evidenceId));
  if (gates.length !== 1 || gates[0]!.gate_id !== workItemId || gates[0]!.owner !== "LOOP_REQUIRED" || PHYSICAL_NODES.has(gates[0]!.node)) {
    throw new LoopError("AUTHORIZATION_REQUIRED", "Managed evidence must bind exactly one local LOOP_REQUIRED gate; it cannot satisfy a physical gate.", { evidence_id: evidenceId });
  }
}

export function evidencePaths(layout: LoopLayout, id: string) {
  if (!ID.test(id)) throw new LoopError("SCHEMA_INVALID", "Invalid evidence identifier.");
  const root = join(layout.evidenceRoot, id);
  return { root, record: join(root, `${id}.json`), manifest: join(root, `${id}.manifest.json`) };
}

export async function observedWorkspaceDigest(workspace: string): Promise<Digest> {
  return (await buildEvidenceWorkspaceManifest(workspace)).digest;
}

export function currentHarness(view: Awaited<ReturnType<typeof readCommittedLedger>>): H1Harness {
  const committed = view.transactions.filter((entry) => entry.kind === "HARNESS").at(-1);
  if (committed === undefined) throw new LoopError("HARNESS_REQUIRED", "A committed H1 is required.");
  const h1 = validateSchema<H1Harness>("harness", committed.artifact);
  const { digest, ...content } = h1;
  if (h1.kind !== "H1" || digest !== view.snapshot.current_harness_digest || digest !== sha256Hex(canonicalJsonBytes(content))) {
    throw new LoopError("HARNESS_DRIFT", "The current H1 does not match its ledger binding.");
  }
  const wave = view.transactions.filter((entry) => entry.kind === "WAVE_INPUT")
    .map((entry) => validateSchema<WaveInput>("wave-input", entry.artifact))
    .find((entry) => entry.digest === h1.wave_input_digest);
  if (wave === undefined) throw new LoopError("HARNESS_DRIFT", "H1 requires its committed WaveInput.");
  const { digest: waveDigest, ...waveContent } = wave;
  if (wave.loop_id !== h1.loop_id || wave.h1_policy_digest !== h1.project_policy_digest || waveDigest !== sha256Hex(canonicalJsonBytes(waveContent))) {
    throw new LoopError("HARNESS_DRIFT", "WaveInput content does not match its H1 binding.");
  }
  return h1;
}

export async function runLoopEvidence(workspace: string, request: EvidenceRunRequest): Promise<EvidenceRecord> {
  parseLoopId(request.loop_id);
  if (!ID.test(request.evidence_id) || !ID.test(request.work_item_id) || !Number.isSafeInteger(request.attempt) || request.attempt < 1) {
    throw new LoopError("SCHEMA_INVALID", "Evidence identity and attempt are invalid.");
  }
  for (const list of [request.args, request.version_args, request.env_allowlist]) {
    if (!Array.isArray(list) || list.some((value) => typeof value !== "string")) throw new LoopError("SCHEMA_INVALID", "Evidence argv and environment allowlist must be string arrays.");
  }
  if (!Array.isArray(request.declared_artifacts) || request.declared_artifacts.some((entry) => entry.kind !== "file")) {
    throw new LoopError("SCHEMA_INVALID", "Managed evidence supports local file artifacts only.");
  }
  const authority = await checkAuthority(workspace, request.loop_id);
  if (request.toolchain !== undefined) validateSystemCxxRequest(request.toolchain);
  if (request.validation_environment !== undefined) validateValidationEnvironmentRequest(request.validation_environment);
  if (request.toolchain && request.validation_environment) throw new LoopError("SCHEMA_INVALID", "Select exactly one evidence environment profile.");
  if (request.expected_environment_digest !== undefined && (!request.validation_environment || !/^[0-9a-f]{64}$/u.test(request.expected_environment_digest))) throw new LoopError("SCHEMA_INVALID", "An expected environment digest requires ros2-native.");
  if (authority.task_kind !== "IMPLEMENT") return runAnalysisEvidence(workspace, request);
  if (request.toolchain !== undefined) throw new LoopError("SCHEMA_INVALID", "system-cxx is available only for isolated PLAN/REVIEW evidence.");
  if (request.validation_environment !== undefined) throw new LoopError("SCHEMA_INVALID", "ros2-native is available only for isolated PLAN/REVIEW evidence.");
  const grant = await checkAuthority(workspace, request.loop_id, { implementation: true });
  const layout = resolveLayout(await realpath(workspace), request.loop_id);
  const view = await readCommittedLedger(layout);
  const h1 = currentHarness(view);
  if (view.snapshot.phase !== "VERIFYING" || view.snapshot.status !== "ACTIVE") throw new LoopError("INVALID_TRANSITION", "Evidence execution requires ACTIVE VERIFYING.");
  if (h1.digest !== request.expected_h1_digest) throw new LoopError("HARNESS_DRIFT", "Evidence request uses a stale H1.");
  if (request.attempt > h1.budgets.attempts) throw new LoopError("AUTHORIZATION_REQUIRED", "Evidence attempt budget exhausted.");
  assertLocalGateBindings(h1, request.evidence_id, request.work_item_id);
  const policyDigest = await assertCurrentProjectPolicy(layout, h1.project_policy_digest);
  const gate = evaluateGate({ harness: h1, operation: "EVIDENCE_EXECUTION", actorRole: request.actor_role,
    facts: { harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, projectPolicyDigest: policyDigest, planDigest: h1.plan_digest,
      attemptsUsed: request.attempt - 1, reviewsUsed: 0, transitionsUsed: 0, activeWriteWave: false, evidence: [] } });
  if (!gate.allowed) throw new LoopError(gate.code, gate.reason);
  const prior = view.transactions.filter((entry) => entry.kind === "EVIDENCE").map((entry) => entry.artifact as EvidenceRecord);
  if (prior.some((record) => record.evidence_id === request.evidence_id)) throw new LoopError("INVALID_TRANSITION", "An evidence identifier is immutable; predeclare a new identifier for a retry.");
  for (const artifact of request.declared_artifacts) {
    const path = await assertContained(layout.workspaceRoot, artifact.path);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info !== undefined && !info.isFile()) throw new LoopError("SCHEMA_INVALID", "Declared artifacts must be regular local files.");
  }
  const digest = await observedWorkspaceDigest(layout.workspaceRoot);
  const paths = evidencePaths(layout, request.evidence_id);
  await assertContained(layout.workspaceRoot, paths.root);
  await withAuthorityCommit(workspace, request.loop_id, { implementation: true, expectedDigest: grant.digest }, async () => {
    await assertControlPath(workspace, request.loop_id, paths.record);
    await mkdir(layout.evidenceRoot, { recursive: true });
    await mkdir(paths.root); // Exclusive ID reservation; orphan attempts cannot be overwritten.
    await atomicWriteJson(join(paths.root, "attempt.json"), { schema_version: 1, loop_id: request.loop_id, evidence_id: request.evidence_id, work_item_id: request.work_item_id, attempt: request.attempt, started_at: new Date().toISOString(), state: "STARTED" });
  });
  const capture = await mkdtemp(join(tmpdir(), "loop-evidence-capture-"));
  let committed = false;

  try {
    let record = await runEvidenceCommand({ loopId: request.loop_id, evidenceId: request.evidence_id, workItemId: request.work_item_id,
      attempt: request.attempt, actorRole: request.actor_role, scope: commandScope(h1.environment_gates.find(item => item.gate_id === request.work_item_id)!.node), h1Digest: h1.digest, waveInputDigest: h1.wave_input_digest, outputTreeDigest: digest,
      executable: request.executable, versionArgs: request.version_args, args: request.args, cwd: layout.workspaceRoot,
      envAllowlist: request.env_allowlist, timeoutMs: request.timeout_ms, maxStdoutBytes: request.stdout_limit_bytes, maxStderrBytes: request.stderr_limit_bytes,
      evidenceDirectory: paths.root, privateCaptureDirectory: capture, declaredArtifacts: request.declared_artifacts });
    let drift = false;
    try {
      drift = await observedWorkspaceDigest(layout.workspaceRoot) !== digest;
      await assertCurrentProjectPolicy(layout, h1.project_policy_digest);
    } catch {
      drift = true; // Preserve command output as FAIL when its observed inputs can no longer be verified.
    }
    if (drift) throw new LoopError("HARNESS_DRIFT", "Evidence inputs changed during execution; stale evidence cannot be published.");
    return await withAuthorityCommit(workspace, request.loop_id, { implementation: true, expectedDigest: grant.digest }, async () => {
      const fresh = await readCommittedLedger(layout);
      if (await observedWorkspaceDigest(layout.workspaceRoot) !== digest) throw new LoopError("HARNESS_DRIFT", "Evidence input bytes changed before publication.");
      await assertCurrentProjectPolicy(layout, h1.project_policy_digest);
      if (currentHarness(fresh).digest !== h1.digest) throw new LoopError("HARNESS_DRIFT", "Harness changed during evidence execution.");
      for (const suffix of ["stdout.bin", "stderr.bin", "manifest.json"]) {
        const file = `${request.evidence_id}.${suffix}`;
        const handle = await open(join(capture, file), constants.O_RDONLY | constants.O_NOFOLLOW);
        let bytes: Buffer;
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.nlink !== 1) throw new LoopError("SCHEMA_INVALID", "Private evidence capture must be an ordinary unlinked file.");
          bytes = await handle.readFile();
        } finally { await handle.close(); }
        if ((suffix === "stdout.bin" && sha256Hex(bytes) !== record.stdout_digest) || (suffix === "stderr.bin" && sha256Hex(bytes) !== record.stderr_digest)) throw new LoopError("SCHEMA_INVALID", "Captured evidence stream changed before commit.");
        if (suffix === "manifest.json") {
          const manifest = validateSchema<import("../contracts/harness.js").ContentManifest>("manifest", JSON.parse(bytes.toString("utf8")));
          const { digest: manifestDigest, ...content } = manifest;
          if (manifestDigest !== record.artifact_manifest_digest || manifestDigest !== sha256Hex(canonicalJsonBytes(content))) throw new LoopError("SCHEMA_INVALID", "Captured artifact manifest changed before commit.");
        }
        await atomicWriteFile(join(paths.root, file), bytes);
      }
      await atomicWriteJson(paths.record, record);
      await (await openLedger(layout)).transact("EVIDENCE", fresh.cursor, async () => record);
      await atomicWriteJson(join(paths.root, "attempt.json"), { schema_version: 1, evidence_id: record.evidence_id, state: "COMMITTED", result: record.result });
      committed = true;
      return record;
    });
  } catch (error) {
    // Revoked operations preserve only private execution output; they cannot publish failure sidecars.
    await withAuthorityCommit(workspace, request.loop_id, { implementation: true, expectedDigest: grant.digest }, async () => {
      await atomicWriteJson(join(paths.root, "failure.json"), { schema_version: 1, evidence_id: request.evidence_id, state: "NOT_CONSUMABLE", message: error instanceof Error ? error.message : String(error) });
    }).catch(() => undefined);
    if (error instanceof LoopError) throw new LoopError(error.code, error.message, { ...error.details, private_capture_path: capture });
    throw new LoopError("RECONCILE_REQUIRED", "Evidence execution or commit failed; private capture retained.", { private_capture_path: capture, cause: error instanceof Error ? error.message : String(error) });
  } finally { if (committed) await rm(capture, { recursive: true, force: true }); }

}

/** Read and verify only ledger-committed records for the selected sealed H1. */
export async function verifyRegisteredEvidence(layout: LoopLayout, h1: H1Harness): Promise<readonly CommandEvidenceRecord[]> {
  const view = await readCommittedLedger(layout);
  if (currentHarness(view).digest !== h1.digest) throw new LoopError("HARNESS_DRIFT", "Evidence uses a stale H1.");
  await assertCurrentProjectPolicy(layout, h1.project_policy_digest);
  const requiredIds = new Set(h1.environment_gates.filter((gate) => gate.owner === "LOOP_REQUIRED").flatMap((gate) => gate.evidence_ids));
  const records = view.transactions.filter((entry) => entry.kind === "EVIDENCE").map((entry) => validateSchema<EvidenceRecord>("evidence", entry.artifact));
  const selected: CommandEvidenceRecord[] = [];
  const currentDigest = await observedWorkspaceDigest(layout.workspaceRoot);
  for (const id of requiredIds) {
    const candidates = records.filter((record) => record.evidence_id === id);
    if (candidates.length !== 1) throw new LoopError("HARNESS_DRIFT", "Required evidence has no unique committed record.", { evidence_id: id });
    const record = candidates[0]!;
    assertLocalGateBindings(h1, id, record.work_item_id);
    if (record.kind !== "COMMAND") throw new LoopError("HARNESS_DRIFT", "Observation evidence cannot satisfy implementation execution gates.");
    if (record.scope !== commandScope(h1.environment_gates.find(item => item.gate_id === record.work_item_id)!.node)) throw new LoopError("HARNESS_DRIFT", "Command evidence scope does not match its bound environment gate.");
    if (record.loop_id !== layout.loopId || record.h1_digest !== h1.digest || record.wave_input_digest !== h1.wave_input_digest || record.output_tree_digest !== currentDigest
      || record.result !== "PASS" || record.exit_code !== 0 || record.exit_signal !== null) {
      throw new LoopError("HARNESS_DRIFT", "Required evidence failed or is stale.", { evidence_id: id });
    }
    const paths = evidencePaths(layout, id);
    await assertContained(layout.workspaceRoot, paths.root);
    const disk = validateSchema<EvidenceRecord>("evidence", JSON.parse(await readFile(paths.record, "utf8")));
    if (sha256Hex(canonicalJsonBytes(disk)) !== sha256Hex(canonicalJsonBytes(record))) throw new LoopError("HARNESS_DRIFT", "Evidence record differs from its ledger commitment.");
    const manifest = validateSchema<ContentManifest>("manifest", JSON.parse(await readFile(paths.manifest, "utf8")));
    const { digest, ...content } = manifest;
    if (manifest.kind !== "artifact" || digest !== record.artifact_manifest_digest || digest !== sha256Hex(canonicalJsonBytes(content))) throw new LoopError("HARNESS_DRIFT", "Artifact manifest digest mismatch.");
    if (await realpath(record.cwd) !== await realpath(layout.workspaceRoot)) throw new LoopError("HARNESS_DRIFT", "Evidence cwd differs from its workspace.");
    for (const [path, expected] of [[record.stdout_path, record.stdout_digest], [record.stderr_path, record.stderr_digest]] as const) {
      await assertContained(paths.root, path);
      if (!(await lstat(path)).isFile() || sha256Hex(await readFile(path)) !== expected) throw new LoopError("HARNESS_DRIFT", "Evidence output bytes changed.");
    }
    for (const entry of manifest.entries) {
      if (entry.kind !== "file") throw new LoopError("HARNESS_DRIFT", "Evidence contains an unverifiable non-local artifact.");
      const path = await assertContained(layout.workspaceRoot, resolve(layout.workspaceRoot, entry.path));
      if (!(await lstat(path)).isFile() || sha256Hex(await readFile(path)) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Evidence artifact bytes changed.", { path: entry.path });
    }
    selected.push(record);
  }
  return selected;
}


export interface EvidenceCaptureRequest {
  loop_id: LoopId;
  evidence_id: string;
  work_item_id: string;
  attempt: number;
  actor_role: string;
  expected_snapshot_digest?: Digest;
  summary: string;
  source_paths: readonly string[];
}
function assertEvidenceIdentity(request: Pick<EvidenceCaptureRequest, "evidence_id" | "work_item_id" | "attempt" | "actor_role">): void {
  if (!ID.test(request.evidence_id) || !ID.test(request.work_item_id) || !Number.isSafeInteger(request.attempt) || request.attempt < 1 || typeof request.actor_role !== "string" || !request.actor_role.trim()) throw new LoopError("SCHEMA_INVALID", "Invalid evidence identity.");
}
async function analysisBinding(workspace: string, request: Pick<EvidenceCaptureRequest, "loop_id" | "expected_snapshot_digest">) {
  const grant = await checkAuthority(workspace, request.loop_id);
  if (grant.task_kind === "IMPLEMENT" || grant.capabilities.source_write) throw new LoopError("AUTHORIZATION_REQUIRED", "Analysis evidence requires current PLAN or REVIEW authority.");
  const layout = resolveLayout(await realpath(workspace), request.loop_id);
  const view = await readCommittedLedger(layout);
  if (view.snapshot.status !== "ACTIVE" || view.snapshot.phase !== "ANALYZING") throw new LoopError("INVALID_TRANSITION", "Analysis evidence requires ACTIVE ANALYZING.");
  const snapshot = await assertSourceSnapshotCurrent(workspace, request.loop_id, request.expected_snapshot_digest);
  return { grant, layout, snapshot };
}
async function publishAnalysisEvidence(workspace: string, snapshot: SourceSnapshot, record: EvidenceRecord, capture: string, manifest: ContentManifest): Promise<EvidenceRecord> {
  const layout = resolveLayout(await realpath(workspace), record.loop_id);
  const paths = evidencePaths(layout, record.evidence_id);
  return withAuthorityCommit(workspace, record.loop_id, { expectedDigest: snapshot.authorization_digest, expectedScope: snapshot.task_scope_digest }, async () => {
    await assertSourceSnapshotCurrent(workspace, record.loop_id, snapshot.digest);
    const view = await readCommittedLedger(layout);
    if (view.snapshot.status !== "ACTIVE" || view.snapshot.phase !== "ANALYZING") throw new LoopError("INVALID_TRANSITION", "Analysis phase changed before evidence publication.");
    if (view.transactions.some(entry => entry.kind === "EVIDENCE" && (entry.artifact as EvidenceRecord).evidence_id === record.evidence_id)) throw new LoopError("INVALID_TRANSITION", "Evidence identifiers are immutable.");
    await assertControlPath(workspace, record.loop_id, paths.record);
    await mkdir(layout.evidenceRoot, { recursive: true });
    await mkdir(paths.root); // Exclusive reservation: partial imports are never overwritten.
    return (await openLedger(layout)).transact("EVIDENCE", view.cursor, async () => {
      for (const entry of manifest.entries) {
        const destination = resolve(layout.workspaceRoot, entry.path);
        const local = relative(paths.root, destination);
        if (local.startsWith("..") || local === "") throw new LoopError("SCHEMA_INVALID", "Evidence output escaped its dedicated directory.");
        const bytes = await readOrdinaryFile(capture, local);
        if (sha256Hex(bytes) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Private capture changed before publication.");
        await mkdir(dirname(destination), { recursive: true });
        await atomicWriteFile(destination, bytes);
      }
      await atomicWriteJson(paths.manifest, manifest);
      await atomicWriteJson(paths.record, validateSchema<EvidenceRecord>("evidence", record));
      // The ledger intent is pending here: rehash inputs without recursively reading that ledger.
      await verifySourceSnapshotInputs(workspace, snapshot);
      return record;
    }).then(() => record);
  });
}
function artifactManifest(entries: ContentManifest["entries"]): ContentManifest {
  const content = { schema_version: 1 as const, kind: "artifact" as const, entries };
  return { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
}
/** Capture source facts. OBSERVED deliberately makes no command or test-success claim. */
export async function captureLoopEvidence(workspace: string, request: EvidenceCaptureRequest): Promise<ObservationEvidenceRecord> {
  parseLoopId(request.loop_id); assertEvidenceIdentity(request);
  if (typeof request.summary !== "string" || !request.summary.trim() || !Array.isArray(request.source_paths) || request.source_paths.length === 0 || new Set(request.source_paths).size !== request.source_paths.length) throw new LoopError("SCHEMA_INVALID", "Observation needs a summary and unique source paths.");
  const { snapshot, layout } = await analysisBinding(workspace, request);
  const paths = evidencePaths(layout, request.evidence_id);
  const capture = await mkdtemp(join(tmpdir(), "loop-observation-"));
  try {
    const entries: import("../contracts/harness.js").ManifestEntry[] = [];
    for (const path of request.source_paths) {
      const entry = snapshot.entries.find(value => value.path === path);
      if (!entry) throw new LoopError("SCHEMA_INVALID", "Observation path is outside the committed source snapshot.", { path });
      const bytes = entry.text === undefined ? await readOrdinaryFile(layout.workspaceRoot, path) : Buffer.from(entry.text);
      if (sha256Hex(bytes) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Observed source bytes changed.");
      const output = join("artifacts", path);
      await mkdir(dirname(join(capture, output)), { recursive: true });
      await atomicWriteFile(join(capture, output), bytes);
      entries.push({ path: relative(layout.workspaceRoot, join(paths.root, output)), mode: "100600", digest: sha256Hex(bytes), kind: "file", provenance: "SOURCE_SNAPSHOT observation; no command executed" });
    }
    const manifest = artifactManifest(entries);
    const record: ObservationEvidenceRecord = { schema_version: 1, kind: "OBSERVATION", scope: "SOURCE_STATIC", evidence_id: request.evidence_id, loop_id: request.loop_id,
      work_item_id: request.work_item_id, attempt: request.attempt, actor_role: request.actor_role, authorization_digest: snapshot.authorization_digest, task_scope_digest: snapshot.task_scope_digest,
      snapshot_digest: snapshot.digest, output_tree_digest: snapshot.content_digest, observed_at: new Date().toISOString(), observation: { method: "SOURCE_SNAPSHOT", summary: request.summary, source_paths: request.source_paths },
      artifact_manifest_digest: manifest.digest, result: "OBSERVED" };
    return await publishAnalysisEvidence(workspace, snapshot, record, capture, manifest) as ObservationEvidenceRecord;
  } finally { await rm(capture, { recursive: true, force: true }); }
}
async function runAnalysisEvidence(workspace: string, request: EvidenceRunRequest): Promise<CommandEvidenceRecord> {
  assertEvidenceIdentity(request);
  if (request.scope !== "SOURCE_STATIC" && request.scope !== "UNIT") throw new LoopError("SCHEMA_INVALID", "Analysis command scope must explicitly be SOURCE_STATIC or UNIT.");
  if (request.expected_h1_digest !== undefined) throw new LoopError("SCHEMA_INVALID", "Analysis evidence binds a source snapshot, not an implementation H1.");
  if (request.env_allowlist.length !== 0) throw new LoopError("SCHEMA_INVALID", "Read-only commands use a fixed minimal environment; environment forwarding is forbidden.");
  if (request.version_args.length === 0) throw new LoopError("SCHEMA_INVALID", "An explicit version probe is required.");
  const { snapshot, layout } = await analysisBinding(workspace, request);
  const paths = evidencePaths(layout, request.evidence_id);
  const temporary = await mkdtemp(join(tmpdir(), "loop-isolated-evidence-"));
  const capture = join(temporary, "capture");
  try {
    await mkdir(capture);
    await materializeSnapshot(layout.workspaceRoot, snapshot, join(temporary, "source"));
    const profile = request.toolchain ? await resolveSystemCxx(request.toolchain) : undefined;
    const started = new Date().toISOString();
    let resolvedEnvironment: ResolvedValidationEnvironment | undefined;
    let readiness: ValidationReadinessReceipt | undefined;
    if (request.validation_environment) {
      try {
        resolvedEnvironment = await resolveValidationEnvironment(request.validation_environment, { scratch_root: temporary });
        if (request.expected_environment_digest && request.expected_environment_digest !== resolvedEnvironment.environment_digest) throw new LoopError("HARNESS_DRIFT", "Evidence environment differs from registered readiness.");
        readiness = await preflightValidationEnvironment(resolvedEnvironment, { timeout_ms: request.timeout_ms });
      } catch (error) {
        if (error instanceof LoopError && error.code === "HARNESS_DRIFT") throw error;
        readiness = unavailableValidationEnvironment(request.validation_environment, error);
      }
    }
    const sourceRoot = join(temporary, "source"); const scratchRoot = join(temporary, "scratch");
    let setupError: unknown;
    let context: Awaited<ReturnType<typeof createIsolationContext>>;
    try {
      context = readiness?.status === "READY" && resolvedEnvironment
        ? await createValidationIsolationContext(resolvedEnvironment, sourceRoot, scratchRoot, request.executable)
        : await createIsolationContext(sourceRoot, scratchRoot, request.executable, profile);
      if (readiness === undefined || readiness.status === "READY") await assertIsolationAvailable(context);
    } catch (error) {
      setupError = error;
      // Capture truthful NOT_RUN evidence even when the launcher cannot initialize.
      const executablePath = await realpath(request.executable);
      await mkdir(scratchRoot, { recursive: true });
      context = { snapshotRoot: sourceRoot, scratchRoot, executablePath, executableDigest: sha256Hex(await readFile(executablePath)), bwrapPath: "/usr/bin/bwrap" };
    }
    const versionContext = { ...context, scratchRoot: join(temporary, "version-scratch") };
    await mkdir(versionContext.scratchRoot, { recursive: true, mode: 0o700 });
    await assertSourceSnapshotCurrent(workspace, request.loop_id, snapshot.digest);
    const environmentPassed = setupError === undefined && (readiness === undefined || readiness.status === "READY");
    const version = environmentPassed ? await runIsolatedCommand(versionContext, request.version_args, Math.min(request.timeout_ms, 5000), 65536, 65536)
      : { stdout: Buffer.alloc(0), stderr: Buffer.from(setupError === undefined ? "Environment preflight failed; version probe was not run." : setupError instanceof LoopError ? JSON.stringify({ message: setupError.message, details: setupError.details }) : String(setupError)), exitCode: null, signal: null, terminationPath: "ENVIRONMENT_PREFLIGHT_FAILED_VERSION_NOT_RUN" };
    const versionPassed = version.exitCode === 0 && version.signal === null && version.terminationPath === "NATURAL_EXIT";
    const toolchain: SystemCxxEvidence | undefined = profile ? (versionPassed ? await preflightSystemCxx(context, join(temporary, "toolchain-scratch"), request.timeout_ms) : { ...profile, probes: [] }) : undefined;
    const toolchainPassed = toolchain === undefined || systemCxxPassed(toolchain);
    const commandStarted = environmentPassed && versionPassed && toolchainPassed;
    if (commandStarted && resolvedEnvironment && readiness) await assertValidationEnvironmentCurrent(resolvedEnvironment, readiness);
    await assertSourceSnapshotCurrent(workspace, request.loop_id, snapshot.digest);
    const execution = commandStarted ? await runIsolatedCommand(context, request.args, request.timeout_ms, request.stdout_limit_bytes, request.stderr_limit_bytes)
      : { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: null, signal: null, terminationPath: !environmentPassed ? setupError === undefined ? "ENVIRONMENT_PREFLIGHT_FAILED_COMMAND_NOT_RUN" : "ISOLATION_SETUP_FAILED_COMMAND_NOT_RUN" : versionPassed ? "TOOLCHAIN_PREFLIGHT_FAILED_COMMAND_NOT_RUN" : "VERSION_PROBE_FAILED_COMMAND_NOT_RUN" };
    let imported: readonly import("../contracts/harness.js").ManifestEntry[] = [];
    let artifactError: string | undefined;
    if (commandStarted) {
      try { imported = await importOrdinaryOutputs(context.scratchRoot, join(capture, "artifacts"), request.declared_artifacts); }
      catch (error) { artifactError = error instanceof Error ? error.message : String(error); }
    }
    const entries = imported.map(entry => ({ ...entry, path: relative(layout.workspaceRoot, join(paths.root, "artifacts", entry.path)) }));
    if (resolvedEnvironment) {
      const bytes = canonicalJsonBytes({ request: resolvedEnvironment.request, environment_digest: resolvedEnvironment.environment_digest,
        closure_manifest_digest: resolvedEnvironment.closure_manifest_digest, profile_digest: resolvedEnvironment.profile_digest,
        entries: resolvedEnvironment.entries, metadata: resolvedEnvironment.metadata, environment: resolvedEnvironment.environment });
      const name = "validation-environment.manifest.json";
      await atomicWriteFile(join(capture, name), bytes);
      entries.push({ path: relative(layout.workspaceRoot, join(paths.root, name)), mode: "100600", digest: sha256Hex(bytes), kind: "file", provenance: "Exact sealed validation dependency closure manifest" });
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const filename = `${request.evidence_id}.${stream}.bin`;
      await atomicWriteFile(join(capture, filename), execution[stream]);
      entries.push({ path: relative(layout.workspaceRoot, join(paths.root, filename)), mode: "100600", digest: sha256Hex(execution[stream]), kind: "file", provenance: `verbatim ${stream}` });
    }
    const manifest = artifactManifest(entries);
    const commandPassed = execution.exitCode === 0 && execution.signal === null && execution.terminationPath === "NATURAL_EXIT";
    const failureStage: CommandEvidenceRecord["failure_stage"] = setupError !== undefined ? "ISOLATION_SETUP" : !environmentPassed ? "ENVIRONMENT_PREFLIGHT" : !versionPassed ? "VERSION_PROBE" : !toolchainPassed ? "TOOLCHAIN_PREFLIGHT" : artifactError !== undefined ? "OUTPUT_IMPORT" : !commandPassed ? "COMMAND" : undefined;
    const record: CommandEvidenceRecord = { schema_version: 1, kind: "COMMAND", scope: request.scope, isolation: ISOLATION_PROFILE, evidence_id: request.evidence_id, loop_id: request.loop_id,
      work_item_id: request.work_item_id, attempt: request.attempt, actor_role: request.actor_role, authorization_digest: snapshot.authorization_digest, task_scope_digest: snapshot.task_scope_digest,
      snapshot_digest: snapshot.digest, output_tree_digest: snapshot.content_digest, argv: [context.invocationPath ?? "/runtime/tool", ...request.args], executable_path: context.executablePath, executable_digest: context.executableDigest,
      version_argv: [versionContext.invocationPath ?? "/runtime/tool", ...request.version_args], version_probe: probeRecord([versionContext.invocationPath ?? "/runtime/tool", ...request.version_args], version), ...(toolchain ? { toolchain } : {}), ...(readiness ? { validation_environment: readiness } : {}), ...(failureStage ? { failure_stage: failureStage } : {}),
      cwd: "/source", timeout_ms: request.timeout_ms, stdout_limit_bytes: request.stdout_limit_bytes, stderr_limit_bytes: request.stderr_limit_bytes, started_at: started, ended_at: new Date().toISOString(),
      exit_code: execution.exitCode, exit_signal: execution.signal, termination_path: artifactError === undefined ? execution.terminationPath : `${execution.terminationPath}_OUTPUT_IMPORT_REJECTED`, ...(artifactError === undefined ? {} : { artifact_import_error: artifactError }), environment_digest: readiness?.environment_digest ?? sha256Hex(canonicalJsonBytes(ISOLATED_ENVIRONMENT)),
      tool_versions: { ...(versionPassed ? { [context.executablePath]: (version.stdout.length ? version.stdout : version.stderr).toString("utf8").trim() } : {}), ...(toolchain?.probes[0]?.exit_code === 0 ? { [toolchain.compiler_path]: (toolchain.probes[0].stdout || toolchain.probes[0].stderr).trim() } : {}) },
      stdout_path: join(paths.root, `${request.evidence_id}.stdout.bin`), stdout_digest: sha256Hex(execution.stdout), stderr_path: join(paths.root, `${request.evidence_id}.stderr.bin`), stderr_digest: sha256Hex(execution.stderr),
      artifact_manifest_digest: manifest.digest, result: !commandStarted ? "NOT_RUN" : failureStage === undefined ? "PASS" : "FAIL" };
    if (sha256Hex(await readFile(context.executablePath)) !== context.executableDigest) throw new LoopError("HARNESS_DRIFT", "Executable changed during evidence execution.");
    if (toolchain && sha256Hex(await readFile(toolchain.compiler_path)) !== toolchain.compiler_digest) throw new LoopError("HARNESS_DRIFT", "Compiler changed during evidence execution.");
    if (commandStarted && resolvedEnvironment && readiness) await assertValidationEnvironmentCurrent(resolvedEnvironment, readiness);
    return await publishAnalysisEvidence(workspace, snapshot, record, capture, manifest) as CommandEvidenceRecord;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
/** Verify current analysis evidence without converting observations into passed tests. */
export async function verifyAnalysisEvidence(workspace: string, loopId: LoopId): Promise<readonly EvidenceRecord[]> {
  const layout = resolveLayout(await realpath(workspace), loopId);
  const snapshot = await assertSourceSnapshotCurrent(workspace, loopId);
  const view = await readCommittedLedger(layout);
  const records = view.transactions.filter(entry => entry.kind === "EVIDENCE").map(entry => validateSchema<EvidenceRecord>("evidence", entry.artifact));
  for (const record of records) {
    if (record.loop_id !== loopId || record.snapshot_digest !== snapshot.digest || record.authorization_digest !== snapshot.authorization_digest || record.task_scope_digest !== snapshot.task_scope_digest || record.output_tree_digest !== snapshot.content_digest) throw new LoopError("HARNESS_DRIFT", "Analysis evidence has stale source or authority bindings.");
    const paths = evidencePaths(layout, record.evidence_id);
    const disk = JSON.parse((await readOrdinaryFile(paths.root, `${record.evidence_id}.json`)).toString("utf8"));
    if (sha256Hex(canonicalJsonBytes(disk)) !== sha256Hex(canonicalJsonBytes(record))) throw new LoopError("HARNESS_DRIFT", "Analysis evidence differs from its ledger commitment.");
    const manifest = validateSchema<ContentManifest>("manifest", JSON.parse((await readOrdinaryFile(paths.root, `${record.evidence_id}.manifest.json`)).toString("utf8")));
    const { digest, ...content } = manifest;
    if (digest !== record.artifact_manifest_digest || digest !== sha256Hex(canonicalJsonBytes(content))) throw new LoopError("HARNESS_DRIFT", "Analysis artifact manifest changed.");
    if (record.kind === "COMMAND") {
      if (record.validation_environment) {
        const { digest, ...content } = record.validation_environment;
        if (sha256Hex(canonicalJsonBytes(content)) !== digest || record.environment_digest !== record.validation_environment.environment_digest) throw new LoopError("HARNESS_DRIFT", "Analysis validation environment receipt changed.");
      }
      for (const [streamPath, streamDigest] of [[record.stdout_path, record.stdout_digest], [record.stderr_path, record.stderr_digest]] as const) {
        if (sha256Hex(await readOrdinaryFile(paths.root, relative(paths.root, streamPath))) !== streamDigest) throw new LoopError("HARNESS_DRIFT", "Analysis command stream changed.");
      }
    }
    for (const entry of manifest.entries) {
      if (entry.kind !== "file") throw new LoopError("HARNESS_DRIFT", "Analysis evidence includes a nonordinary artifact.");
      const local = relative(paths.root, resolve(layout.workspaceRoot, entry.path));
      if (sha256Hex(await readOrdinaryFile(paths.root, local)) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Analysis evidence artifact changed.");
    }
  }
  return records;
}
