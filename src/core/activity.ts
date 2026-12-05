import type { ActivityArtifactRef, ActivityUsage } from "../contracts/activity.js";
import { sha256Hex } from "../contracts/domain.js";
import type { AnalysisWorkflow } from "../contracts/analysis-workflow.js";
import { withAuthorityCommit, assertControlPath } from "./authority-fence.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseLoopId, resolveLayout, assertDedicatedPath, type LoopLayout } from "./paths.js";
import { readCommittedLedger } from "./ledger.js";

export const TASK_STATES = ["queued", "running", "blocked", "completed", "failed"] as const;
export type TaskState = typeof TASK_STATES[number];
export interface ActivityInput {
  workspace: string;
  loopId: string;
  taskId: string;
  role?: string;
  model?: string;
  task?: string;
  state?: TaskState;
  kind?: "task" | "stdout" | "stderr" | "heartbeat" | "finding" | "tool" | "usage" | "artifact";
  runId?: string;
  attempt?: number;
  phase?: string;
  backendModel?: string;
  toolItemId?: string;
  toolStatus?: "started" | "completed";
  toolCounts?: { started: number; completed: number; total: number };
  usage?: ActivityUsage;
  prompt?: ActivityArtifactRef;
  outcome?: ActivityArtifactRef;
  message?: string;
  findingId?: string;
  timestamp?: string;
}
export interface ActivityEvent {
  schema_version: 1 | 2;
  authority: "observational";
  loop_id: string;
  task_id: string;
  timestamp: string;
  kind: NonNullable<ActivityInput["kind"]>;
  role?: string;
  model?: string;
  task?: string;
  state?: TaskState;
  message?: string;
  finding_id?: string;
  agent_run_id?: string;
  attempt?: number;
  phase?: string;
  backend_model?: string;
  tool_item_id?: string;
  tool_status?: "started" | "completed";
  tool_counts?: { started: number; completed: number; total: number };
  usage?: ActivityUsage;
  prompt?: ActivityArtifactRef;
  outcome?: ActivityArtifactRef;
}
export interface ActivityTask {
  id: string;
  role: string;
  model: string;
  task: string;
  state: TaskState | "UNKNOWN";
  freshness: "FRESH" | "STALE" | "UNKNOWN";
  elapsed_ms: number | null;
  last_activity: string;
  findings: string[];
  messages: string[];
  attempts?: { attempt: number; request_id: string; state: string; requested_model: string }[];
}
export interface ActivitySnapshot {
  authority: "read-only-observation";
  workspace: string;
  candidates: string[];
  selected: string | null;
  main: { task_kind?: string; grants?: string[]; gates?: string[]; closeout?: string; phase: string; status: string; freshness: "FRESH" | "STALE" | "UNKNOWN"; sequence: number | null };
  tasks: ActivityTask[];
  progress: { completed: number; failed: number; total: number };
  findings: { id: string; status: string; severity: string }[];
  warnings: string[];
  observed_at: string;
}
export interface ActivitySnapshotRequest { workspace: string; loopId?: string; now?: number; staleAfterMs?: number }

export function safeTerminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "");
}
function text(value: unknown, maximum = 2048): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}
export function validActivityEvent(value: unknown, loopId: string): value is ActivityEvent {
  if (value === null || typeof value !== "object") return false;
  const event = value as ActivityEvent;
  return (event.schema_version === 1 || event.schema_version === 2) && event.authority === "observational" && event.loop_id === loopId
    && text(event.task_id, 128) && Number.isFinite(Date.parse(event.timestamp))
    && ["task", "stdout", "stderr", "heartbeat", "finding", "tool", "usage", "artifact"].includes(event.kind)
    && (event.schema_version === 1 || (text(event.agent_run_id, 128) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(event.agent_run_id) && (event.attempt === undefined || (Number.isSafeInteger(event.attempt) && event.attempt > 0))))
    && [event.phase, event.backend_model, event.tool_item_id].every(item => item === undefined || text(item, 256))
    && (event.tool_status === undefined || ["started", "completed"].includes(event.tool_status))
    && (event.usage === undefined || validUsage(event.usage))
    && (event.tool_counts === undefined || (event.tool_counts !== null && typeof event.tool_counts === "object" && [event.tool_counts.started, event.tool_counts.completed, event.tool_counts.total].every(item => Number.isSafeInteger(item) && item >= 0)))
    && [event.prompt, event.outcome].every(item => item === undefined || validArtifactRef(item))
    && (event.state === undefined || (TASK_STATES as readonly string[]).includes(event.state))
    && [event.role, event.model, event.task, event.message, event.finding_id].every((item) => item === undefined || text(item, 4096));
}
function activityFile(layout: LoopLayout): string { return join(layout.loopRoot, "activity", "events.jsonl"); }

/** Writer API only: observations never transition phases or grant execution authority. */
async function recordActivityLocked(input: ActivityInput): Promise<ActivityEvent> {
  const layout = resolveLayout(await realpath(input.workspace), parseLoopId(input.loopId));
  const event: ActivityEvent = { schema_version: input.runId === undefined ? 1 : 2, authority: "observational", loop_id: input.loopId, task_id: input.taskId,
    timestamp: input.timestamp ?? new Date().toISOString(), kind: input.kind ?? "task" };
  for (const key of ["role", "model", "task", "state", "message"] as const) {
    const value = input[key];
    if (value !== undefined) Object.assign(event, { [key]: value });
  }
  for (const [source, destination] of [["runId", "agent_run_id"], ["attempt", "attempt"], ["phase", "phase"], ["backendModel", "backend_model"], ["toolItemId", "tool_item_id"], ["toolStatus", "tool_status"], ["toolCounts", "tool_counts"], ["usage", "usage"], ["prompt", "prompt"], ["outcome", "outcome"]] as const) {
    if (input[source] !== undefined) Object.assign(event, { [destination]: input[source] });
  }
  if (input.findingId !== undefined) event.finding_id = input.findingId;
  if (!validActivityEvent(event, input.loopId)) throw new Error("Invalid observational activity event.");
  await assertDedicatedPath(layout.workspaceRoot, layout.loopJson);
  if (!(await stat(layout.loopJson)).isFile()) throw new Error("Activity requires an existing Loop; it cannot bootstrap one.");
  const path = activityFile(layout);
  await assertDedicatedPath(layout.workspaceRoot, path);
  await mkdir(join(layout.loopRoot, "activity"), { recursive: true, mode: 0o700 });
  await assertDedicatedPath(layout.workspaceRoot, path);
  const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await handle.appendFile(`${JSON.stringify(event)}\n`); } finally { await handle.close(); }
  return event;
}

async function boundedRead(path: string, maximum: number): Promise<string> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > maximum) throw new Error("Observation input is not a bounded regular file.");
  return await readFile(path, "utf8");
}
export async function guardActivityLedger(layout: LoopLayout): Promise<void> {
  for (const path of [layout.loopJson, layout.eventsJsonl, join(layout.loopRoot, ".ledger", "artifacts")]) await assertDedicatedPath(layout.workspaceRoot, path);
  // readCommittedLedger follows transaction artifact IDs. Validate every resulting path before calling it.
  const events = await boundedRead(layout.eventsJsonl, 16 * 1024 * 1024).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  for (const line of events.split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as { payload?: { kind?: unknown } };
    const id = record.payload?.kind;
    if (!text(id, 128) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id)) throw new Error("Unsafe ledger transaction identity.");
    await assertDedicatedPath(layout.workspaceRoot, join(layout.loopRoot, ".ledger", "artifacts", `${id}.json`));
  }
}

export async function readActivitySnapshot(request: ActivitySnapshotRequest): Promise<ActivitySnapshot> {
  const workspace = await realpath(request.workspace);
  const now = request.now ?? Date.now();
  const staleAfter = request.staleAfterMs ?? 30_000;
  const layout = resolveLayout(workspace);
  const snapshot: ActivitySnapshot = { authority: "read-only-observation", workspace, candidates: [], selected: null,
    main: { phase: "UNKNOWN", status: "UNKNOWN", freshness: "UNKNOWN", sequence: null }, tasks: [],
    progress: { completed: 0, failed: 0, total: 0 }, findings: [], warnings: [], observed_at: new Date(now).toISOString() };
  try {
    await assertDedicatedPath(workspace, layout.loopsRoot);
    const entries = await readdir(layout.loopsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try { snapshot.candidates.push(parseLoopId(entry.name)); } catch { /* invalid directories are not Loops */ }
    }
    snapshot.candidates.sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") snapshot.warnings.push(`Loop discovery unavailable: ${String(error)}`);
    return snapshot;
  }
  const selected = request.loopId ?? (snapshot.candidates.length === 1 ? snapshot.candidates[0] : undefined);
  if (selected === undefined) return snapshot;
  parseLoopId(selected);
  if (!snapshot.candidates.includes(selected)) { snapshot.warnings.push("Requested Loop is absent; no Loop was resumed."); return snapshot; }
  snapshot.selected = selected;
  const loop = resolveLayout(workspace, parseLoopId(selected));
  const committedTerminal = new Set<string>();
  const analysisObservationIds = new Map<string, string>();
  try {
    await guardActivityLedger(loop);
    const view = await readCommittedLedger(loop);
    const metadata = await stat(loop.eventsJsonl).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return stat(loop.loopJson);
      throw error;
    });
    snapshot.main = { phase: view.snapshot.phase, status: view.snapshot.status,
      freshness: now - metadata.mtimeMs > staleAfter ? "STALE" : "FRESH", sequence: view.cursor.sequence };
    const authorization = view.transactions.filter(item => item.kind === "AUTHORIZATION").at(-1)?.artifact as { task_kind?: string; capabilities?: Record<string, boolean> } | undefined;
    snapshot.main.task_kind = authorization?.task_kind ?? "UNKNOWN";
    snapshot.main.grants = Object.entries(authorization?.capabilities ?? {}).filter(([, enabled]) => enabled).map(([key]) => key);
    snapshot.main.gates = view.transactions.filter(item => item.kind === "CHECKPOINT").map(() => "CHECKPOINT committed");
    snapshot.main.closeout = view.transactions.some(item => item.kind === "HANDOFF") ? "HANDOFF committed" : "Pending";
    const analysis = view.transactions.filter(item => item.kind === "ANALYSIS_WORKFLOW").at(-1)?.artifact as AnalysisWorkflow | undefined;
    if (analysis) for (const item of analysis.items) for (const stage of ["FIND", "VERIFY"] as const) {
      const attempts = analysis.attempts.filter(attempt => attempt.work_item_id === item.id && attempt.stage === stage);
      const latest = attempts.at(-1);
      const id = `${item.id}/${stage}`;
      for (const attempt of attempts) analysisObservationIds.set(`${item.id}/${stage}/${attempt.attempt}`, id);
      const state = latest?.status === "COMPLETED" ? "completed" : latest?.status === "RUNNING" ? "running" : latest?.status === "RESERVED" || !latest ? "queued" : "failed";
      snapshot.tasks.push({ id, role: stage === "FIND" ? "explorer" : "independent verifier", model: latest?.model ?? "UNKNOWN", task: `${item.objective} [${stage}]`, state,
        freshness: snapshot.main.freshness, elapsed_ms: null, last_activity: "UNKNOWN", findings: latest?.result?.payload?.findings.map(finding => finding.id) ?? [], messages: [],
        attempts: attempts.map(attempt => ({ attempt: attempt.attempt, request_id: attempt.request_id, state: attempt.status, requested_model: attempt.model })) });
      committedTerminal.add(id); // Observations cannot mark uncommitted analysis results successful.
    }
    // Ledger dispatch/result rows remain authoritative facts; observation rows only add live details.
    for (const transaction of view.transactions) {
      if (!["DISPATCH", "AGENT_RESULT"].includes(transaction.kind) || transaction.artifact === null || typeof transaction.artifact !== "object") continue;
      const artifact = transaction.artifact as Record<string, unknown>;
      if (!text(artifact.work_item_id, 128)) continue;
      let task = snapshot.tasks.find((row) => row.id === artifact.work_item_id);
      if (task === undefined) {
        task = { id: artifact.work_item_id, role: text(artifact.actor_role) ? artifact.actor_role : "UNKNOWN", model: "UNKNOWN", task: text(artifact.objective) ? artifact.objective : artifact.work_item_id,
          state: "UNKNOWN", freshness: "UNKNOWN", elapsed_ms: null, last_activity: "UNKNOWN", findings: [], messages: [] };
        snapshot.tasks.push(task);
      }
      if (transaction.kind === "DISPATCH") task.state = "queued";
      if (transaction.kind === "AGENT_RESULT") {
        task.state = artifact.status === "COMPLETED" ? "completed" : artifact.status === "BLOCKED" ? "blocked" : "failed";
        task.freshness = snapshot.main.freshness;
        if (["completed", "failed", "blocked"].includes(task.state)) committedTerminal.add(task.id);
      }
    }
  } catch (error) { snapshot.warnings.push(`Committed ledger unavailable (no repair attempted): ${String(error)}`); }
  const observation = await readActivityEvents(workspace, selected, now);
  const events = observation.events;
  snapshot.warnings.push(...observation.warnings);
  const starts = new Map<string, number>();
  const finishes = new Map<string, number>();
  for (const event of events) {
    const observedId = analysisObservationIds.get(event.task_id) ?? event.task_id;
    let task = snapshot.tasks.find((row) => row.id === observedId);
    if (task === undefined) {
      task = { id: event.task_id, role: "UNKNOWN", model: "UNKNOWN", task: event.task_id, state: "UNKNOWN", freshness: "UNKNOWN", elapsed_ms: null, last_activity: "UNKNOWN", findings: [], messages: [] };
      snapshot.tasks.push(task);
    }
    if (task.last_activity !== "UNKNOWN" && Date.parse(task.last_activity) > Date.parse(event.timestamp)) continue;
    if (event.role !== undefined) task.role = event.role;
    if (event.model !== undefined && !analysisObservationIds.has(event.task_id)) task.model = event.model;
    if (event.task !== undefined) task.task = event.task;
    // A committed terminal result cannot be downgraded by a stale observational event.
    if (event.state !== undefined && !committedTerminal.has(task.id)) task.state = event.state;
    const at = Date.parse(event.timestamp);
    if (event.state === "running" && !starts.has(task.id)) starts.set(task.id, at);
    if (["completed", "failed", "blocked"].includes(event.state ?? "")) finishes.set(task.id, at);
    task.last_activity = event.timestamp;
    task.freshness = now - at > staleAfter ? "STALE" : "FRESH";
    if (event.finding_id !== undefined && !task.findings.includes(event.finding_id)) task.findings.push(event.finding_id);
    if (event.message !== undefined) { task.messages.push(event.message); task.messages = task.messages.slice(-40); }
  }
  for (const task of snapshot.tasks) {
    const start = starts.get(task.id);
    task.elapsed_ms = start === undefined ? null : Math.max(0, (finishes.get(task.id) ?? now) - start);
  }
  try {
    const path = join(loop.loopRoot, "findings.json");
    await assertDedicatedPath(workspace, path);
    const store = JSON.parse(await boundedRead(path, 1024 * 1024)) as { findings?: Record<string, { findingId?: unknown; status?: unknown; severity?: unknown }> };
    for (const finding of Object.values(store.findings ?? {})) if (text(finding.findingId) && text(finding.status) && text(finding.severity)) {
      snapshot.findings.push({ id: finding.findingId, status: finding.status, severity: finding.severity });
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") snapshot.warnings.push("Findings unavailable."); }
  snapshot.progress = { completed: snapshot.tasks.filter((task) => task.state === "completed").length,
    failed: snapshot.tasks.filter((task) => task.state === "failed").length, total: snapshot.tasks.length };
  snapshot.warnings = [...new Set(snapshot.warnings)].slice(0, 20);
  return snapshot;
}

export async function recordActivity(input: ActivityInput, options: { beforeCommit?: () => void | Promise<void> } = {}): Promise<ActivityEvent> {
  return withAuthorityCommit(input.workspace, parseLoopId(input.loopId), { closeout: true, ...options }, async () => {
    await assertControlPath(input.workspace, parseLoopId(input.loopId), activityFile(resolveLayout(input.workspace, parseLoopId(input.loopId))));
    return recordActivityLocked(input);
  });
}

function validUsage(value: ActivityUsage): boolean {
  return value !== null && typeof value === "object" && [value.input_tokens, value.output_tokens, value.cached_input_tokens, value.total_tokens]
    .every(item => item === null || (Number.isSafeInteger(item) && item >= 0));
}
function validArtifactRef(value: ActivityArtifactRef): boolean {
  return value !== null && typeof value === "object" && text(value.path, 1024) && /^[a-f0-9]{64}$/u.test(value.digest)
    && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= 65536;
}
interface ActivityCache { checked: number; device: number; inode: number; offset: number; modified: number; tail: string; events: ActivityEvent[]; warnings: string[] }
const activityCaches = new Map<string, ActivityCache>();
/** Incremental bounded JSONL reader; never creates or repairs files. The incomplete tail is retained until a newline arrives. */
export async function readActivityEvents(workspace: string, loopId: string, now = Date.now()): Promise<{ events: ActivityEvent[]; warnings: string[] }> {
  const layout = resolveLayout(workspace, parseLoopId(loopId));
  const path = activityFile(layout);
  try {
    await assertDedicatedPath(workspace, path);
    const metadata = await lstat(path);
    if (!metadata.isFile()) throw new Error("Observation input is not a regular file.");
    let cache = activityCaches.get(path);
    if (cache && metadata.dev === cache.device && metadata.ino === cache.inode && metadata.size === cache.offset && metadata.mtimeMs === cache.modified && Date.now() - cache.checked < 750) {
      return { events: cache.events.filter(event => Date.parse(event.timestamp) <= now + 5000), warnings: [...cache.warnings, ...(cache.tail ? ["Incomplete activity tail ignored."] : [])] };
    }
    if (!cache || metadata.dev !== cache.device || metadata.ino !== cache.inode || metadata.size < cache.offset || (metadata.size === cache.offset && metadata.mtimeMs !== cache.modified)) {
      cache = { checked: 0, device: metadata.dev, inode: metadata.ino, offset: 0, modified: metadata.mtimeMs, tail: "", events: [], warnings: [] };
      if (activityCaches.size >= 64) activityCaches.delete(activityCaches.keys().next().value!);
      activityCaches.set(path, cache);
    }
    if (metadata.size - cache.offset > 64 * 1024 * 1024) throw new Error("Observation increment exceeds 64 MiB.");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const verified = await handle.stat();
      if (verified.ino !== metadata.ino || verified.dev !== metadata.dev) throw new Error("Observation file changed during open.");
      // Decode only complete UTF-8 lines; byte offsets permit safe appends even across codepoint boundaries.
      const bytes = Buffer.alloc(metadata.size - cache.offset);
      let read = 0;
      while (read < bytes.length) { const part = await handle.read(bytes, read, bytes.length - read, cache.offset + read); if (!part.bytesRead) break; read += part.bytesRead; }
      const buffer = Buffer.concat([Buffer.from(cache.tail, "base64"), bytes.subarray(0, read)]);
      const lastNewline = buffer.lastIndexOf(10);
      const complete = lastNewline < 0 ? "" : buffer.subarray(0, lastNewline).toString("utf8");
      cache.tail = buffer.subarray(lastNewline + 1).toString("base64"); cache.offset += read;
      if (Buffer.from(cache.tail, "base64").length > 1024 * 1024) throw new Error("Observation line exceeds 1 MiB.");
      for (const line of complete.split("\n").filter(Boolean)) {
        try { const value: unknown = JSON.parse(line); if (validActivityEvent(value, loopId)) cache.events.push(value); else cache.warnings.push("Invalid activity record ignored."); }
        catch { cache.warnings.push("Malformed activity record ignored."); }
      }
      cache.warnings = [...new Set(cache.warnings)].slice(0, 10); cache.checked = Date.now(); cache.modified = metadata.mtimeMs;
    } finally { await handle.close(); }
    return { events: cache.events.filter(event => Date.parse(event.timestamp) <= now + 5000), warnings: [...cache.warnings, ...(cache.tail ? ["Incomplete activity tail ignored."] : [])] };
  } catch (error) { return { events: [], warnings: (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [`Activity unavailable: ${String(error)}`] }; }
}
/** Writer-owned bounded copies allow the read-only projection to avoid arbitrary external paths. */
export async function recordActivityArtifact(workspace: string, loopId: string, runId: string, kind: "prompt" | "outcome", source: string): Promise<ActivityArtifactRef> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runId)) throw new Error("Invalid activity run identity.");
  return withAuthorityCommit(workspace, parseLoopId(loopId), { closeout: true }, async () => {
    const layout = resolveLayout(await realpath(workspace), parseLoopId(loopId));
    const directory = join(layout.loopRoot, "activity", "artifacts");
    const path = join(directory, `${runId}.${kind}.txt`);
    await assertDedicatedPath(layout.workspaceRoot, path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await assertDedicatedPath(layout.workspaceRoot, path);
    const original = Buffer.from(source); const bytes = original.subarray(0, 65536);
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
    return { path: `activity/artifacts/${runId}.${kind}.txt`, digest: sha256Hex(bytes), bytes: bytes.length, source_digest: sha256Hex(original), truncated: original.length > bytes.length };
  });
}
