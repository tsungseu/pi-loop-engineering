import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import type { SourceSnapshot } from "../contracts/analysis.js";
import { atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { assertControlPath, checkAuthority, withAuthorityCommit } from "./authority-fence.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";

export const SOURCE_SNAPSHOT_EXCLUSIONS = [".ai-loop", ".git", "build", "dist", "node_modules", ".test-dist", "coverage", ".next", "target", "__pycache__"] as const;
export interface CaptureSourceSnapshotInput {
  workspace: string;
  loopId: LoopId;
  paths?: readonly string[];
  texts?: readonly { path: string; text: string }[];
  exclusions?: readonly string[];
}
const exec = promisify(execFile);
export function assertSnapshotRelativePath(path: string): void {
  if (!path || path.trim() !== path || isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.split("/").some(part => part === ".." || part === "" || (part === "." && path !== ".")) || /^[A-Za-z]:/u.test(path)) throw new LoopError("SCHEMA_INVALID", "Snapshot paths must be explicit contained relative paths.", { path });
}
function excluded(path: string, exclusions: readonly string[]): boolean {
  return exclusions.some(item => path === item || path.startsWith(`${item}/`) || (!item.includes("/") && path.split("/").includes(item)));
}
function assertDigest(record: { digest: Digest }): void {
  const { digest, ...content } = record;
  if (sha256Hex(canonicalJsonBytes(content)) !== digest) throw new LoopError("HARNESS_DRIFT", "Snapshot content digest is invalid.");
}
async function inspectFiles(workspace: string, scope: readonly string[], exclusions: readonly string[]): Promise<SourceSnapshot["entries"]> {
  const entries = new Map<string, SourceSnapshot["entries"][number]>();
  const root = await realpath(resolve(workspace));
  async function walk(path: string): Promise<void> {
    if (excluded(path, exclusions)) return;
    const absolute = path === "." ? root : join(root, path);
    await assertDedicatedPath(root, absolute);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) throw new LoopError("SCHEMA_INVALID", "Snapshot links are forbidden.", { path });
    if (stat.isDirectory()) {
      for (const entry of (await readdir(absolute)).sort()) await walk(path === "." ? entry : `${path}/${entry}`);
    } else if (stat.isFile()) {
      if (stat.nlink !== 1) throw new LoopError("SCHEMA_INVALID", "Snapshot hard links are forbidden.", { path });
      const data = await readFile(absolute);
      const after = await lstat(absolute);
      if (after.ino !== stat.ino || after.size !== data.length || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1) throw new LoopError("HARNESS_DRIFT", "Source changed while capturing snapshot.", { path });
      entries.set(path, { path, digest: sha256Hex(data), bytes: data.length });
    } else throw new LoopError("SCHEMA_INVALID", "Snapshot supports regular files and directories only.", { path });
  }
  for (const path of scope) { if (excluded(path, exclusions)) throw new LoopError("SCHEMA_INVALID", "Snapshot scope selects excluded control/build material.", { path }); await walk(path); }
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path, "en"));
}
async function sourceHead(workspace: string): Promise<string | null> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  try { const result = await exec("git", ["-C", workspace, "rev-parse", "--verify", "HEAD"], { env: { ...env, GIT_OPTIONAL_LOCKS: "0" } }); return result.stdout.trim(); }
  catch (error) { const stderr = (error as { stderr?: string }).stderr ?? ""; if (/not a git repository|Needed a single revision|unknown revision/iu.test(stderr)) return null; throw error; }
}
async function buildSnapshot(input: CaptureSourceSnapshotInput, binding: Pick<SourceSnapshot, "task_kind" | "authorization_digest" | "task_scope_digest">): Promise<SourceSnapshot> {
  if ((input.texts === undefined) === (input.paths === undefined)) throw new LoopError("SCHEMA_INVALID", "Provide exactly one explicit paths or texts input.");
  const scope = [...(input.texts?.map(item => item.path) ?? input.paths!)].sort();
  if (scope.length === 0 || new Set(scope).size !== scope.length) throw new LoopError("SCHEMA_INVALID", "Snapshot requires unique explicit input paths.");
  for (const path of scope) assertSnapshotRelativePath(path);
  const exclusions = [...new Set([...SOURCE_SNAPSHOT_EXCLUSIONS, ...(input.exclusions ?? [])])].sort();
  for (const path of exclusions) assertSnapshotRelativePath(path);
  const head = input.texts ? null : await sourceHead(input.workspace);
  const entries = input.texts ? input.texts.map(item => {
    if (excluded(item.path, exclusions) || item.path === "." || typeof item.text !== "string") throw new LoopError("SCHEMA_INVALID", "Text inputs require named nonexcluded relative paths and text.");
    return { path: item.path, text: item.text, digest: sha256Hex(item.text), bytes: Buffer.byteLength(item.text) };
  }).sort((a, b) => a.path.localeCompare(b.path, "en")) : await inspectFiles(input.workspace, scope, exclusions);
  const content = { schema_version: 1 as const, loop_id: input.loopId, task_kind: binding.task_kind, authorization_digest: binding.authorization_digest, task_scope_digest: binding.task_scope_digest, kind: input.texts ? "TEXT" as const : head ? "GIT" as const : "FILESYSTEM" as const,
    scope, exclusions, source_head_sha: head, entries, scope_digest: sha256Hex(canonicalJsonBytes({ scope, exclusions })), content_digest: sha256Hex(canonicalJsonBytes(entries)) };
  return validateSchema<SourceSnapshot>("source-snapshot", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
}
export async function captureSourceSnapshot(input: CaptureSourceSnapshotInput): Promise<SourceSnapshot> {
  return withAuthorityCommit(input.workspace, input.loopId, {}, async () => {
    const grant = await checkAuthority(input.workspace, input.loopId);
    if (grant.task_kind === "IMPLEMENT" || grant.capabilities.source_write) throw new LoopError("AUTHORIZATION_REQUIRED", "Analysis snapshots require PLAN/REVIEW authority without source writes.");
    const layout = resolveLayout(input.workspace, input.loopId);
    const ledger = await openLedger(layout);
    const state = await ledger.snapshot();
    if (!["CONTRACTED", "ANALYZING"].includes(state.phase) || state.status !== "ACTIVE") throw new LoopError("INVALID_TRANSITION", "Capture source inputs in ACTIVE CONTRACTED or ANALYZING phase.");
    const snapshot = await buildSnapshot(input, { task_kind: grant.task_kind, authorization_digest: grant.digest, task_scope_digest: grant.task_scope_digest });
    const committed = await ledger.transact("SOURCE_SNAPSHOT", await ledger.cursor(), async () => {
      const verify = await buildSnapshot(input, snapshot);
      if (verify.digest !== snapshot.digest) throw new LoopError("HARNESS_DRIFT", "Source changed during snapshot capture.");
      const path = join(layout.loopRoot, "snapshots", `${snapshot.digest}.json`);
      await assertControlPath(input.workspace, input.loopId, path); await mkdir(join(layout.loopRoot, "snapshots"), { recursive: true });
      await atomicWriteJson(path, snapshot); return snapshot;
    });
    return committed.artifact;
  });
}
export async function readCurrentSourceSnapshot(workspace: string, loopId: LoopId): Promise<SourceSnapshot> {
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const record = view.transactions.filter(item => item.kind === "SOURCE_SNAPSHOT").at(-1);
  if (!record) throw new LoopError("HARNESS_REQUIRED", "A committed analysis SourceSnapshot is required.");
  const snapshot = validateSchema<SourceSnapshot>("source-snapshot", record.artifact); assertDigest(snapshot);
  const path = join(resolveLayout(workspace, loopId).loopRoot, "snapshots", `${snapshot.digest}.json`);
  await assertDedicatedPath(workspace, path);
  const disk = validateSchema<SourceSnapshot>("source-snapshot", JSON.parse(await readFile(path, "utf8")));
  if (sha256Hex(canonicalJsonBytes(disk)) !== sha256Hex(canonicalJsonBytes(snapshot))) throw new LoopError("HARNESS_DRIFT", "Source snapshot projection changed after capture.");
  return snapshot;
}
/** Recheck the current committed capture against live files (or immutable text input) and authority. */
export async function assertSourceSnapshotCurrent(workspace: string, loopId: LoopId, expectedDigest?: Digest): Promise<SourceSnapshot> {
  const snapshot = await readCurrentSourceSnapshot(workspace, loopId);
  const grant = await checkAuthority(workspace, loopId, { closeout: true });
  if (snapshot.loop_id !== loopId || snapshot.authorization_digest !== grant.digest || snapshot.task_scope_digest !== grant.task_scope_digest || snapshot.task_kind !== grant.task_kind || grant.capabilities.source_write || (expectedDigest && snapshot.digest !== expectedDigest)) throw new LoopError("HARNESS_DRIFT", "Snapshot authority, scope, or selected input changed.");
  await verifySourceSnapshotInputs(workspace, snapshot);
  return snapshot;
}
export async function verifySourceSnapshotInputs(workspace: string, snapshot: SourceSnapshot): Promise<void> {
  const observed = await buildSnapshot({ workspace, loopId: snapshot.loop_id, exclusions: snapshot.exclusions, ...(snapshot.kind === "TEXT" ? { texts: snapshot.entries.map(item => ({ path: item.path, text: item.text! })) } : { paths: snapshot.scope }) }, snapshot);
  if (observed.digest !== snapshot.digest) throw new LoopError("HARNESS_DRIFT", "Snapshot inputs drifted; recapture and review the changed input.");
}
