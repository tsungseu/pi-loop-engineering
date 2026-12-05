import { StringDecoder } from "node:string_decoder";
import type { ActivityUsage } from "../contracts/activity.js";
import { sha256Hex } from "../contracts/domain.js";
import { randomUUID } from "node:crypto";
import type { AnalysisAttempt } from "../contracts/analysis-workflow.js";
import { commitAnalysisReceipt, createAnalysisReceipt, readAnalysisWorkflow, startAnalysisAttempt } from "../core/analysis-workflow.js";
import { ANALYSIS_PROVIDER_SCHEMA_FILE, analysisDependency, analysisProviderOutputSchema, analysisStagePrompt, assertAnalysisProtocol, validateAnalysisOutput } from "../core/analysis-protocol.js";
import type { AnalysisReceipt } from "../contracts/analysis-workflow.js";
import { readCurrentSourceSnapshot } from "../core/subject-snapshot.js";
import { assertAnalysisReadiness } from "../core/analysis-validation.js";
import { parseLoopId } from "../core/paths.js";
import { reserveChildSlot, prepareChildSpawn, startChildSlot, releaseChildSlot, readChildSlots, cancelReservedChildSlot } from "../core/child-slots.js";
import { assertManagedProcessAvailable, spawnManagedProcess } from "../core/managed-process.js";
import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { routeAgent, type RoutingInput } from "../core/model-routing.js";
import { recordActivity, recordActivityArtifact, readActivitySnapshot, type ActivityInput } from "../core/activity.js";

export interface ReviewSessionRequest extends RoutingInput {
  workspace: string;
  output_root: string;
  brief: string;
  timeout_ms?: number;
  slot_purpose?: "formal-review" | "knowledge-review";
  activity?: { workspace: string; loopId: string; taskId: string; task?: string; runId?: string; attempt?: number; phase?: string };
}

function assertOutsideWorkspace(workspace: string, output: string): void {
  const inside = relative(workspace, output);
  if (inside === "" || (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`))) {
    throw new Error("Reviewer output must be outside the source workspace.");
  }
}

/** Resolve existing ancestors without creating anything, including symlink targets. */
async function prospectiveRealpath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await prospectiveRealpath(parent), basename(path));
  }
}

async function createReviewOutput(workspace: string, requested: string): Promise<string> {
  const output = await prospectiveRealpath(resolve(requested));
  assertOutsideWorkspace(workspace, output);
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(output));
  const canonicalOutput = join(parent, basename(output));
  assertOutsideWorkspace(workspace, canonicalOutput);
  // A fresh exclusive directory binds all result files to this execution.
  await mkdir(canonicalOutput, { mode: 0o700 });
  const created = await realpath(canonicalOutput);
  assertOutsideWorkspace(workspace, created);
  return created;
}

async function readSessionResult(path: string): Promise<{ text: string; present: boolean }> {
  try { return { text: await readFile(path, "utf8"), present: true }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return { text: "", present: false }; }
}

export interface NativeSessionObservation {
  kind: "stdout" | "tool" | "usage";
  message?: string;
  backendModel?: string;
  toolItemId?: string;
  toolStatus?: "started" | "completed";
  usage?: ActivityUsage;
}
/** JSONL framing is independent of OS stdout chunks and split UTF-8 characters. */
export class NativeSessionEventCollector {
  private readonly decoder = new StringDecoder("utf8");
  private tail = "";
  private readonly tools = new Set<string>();
  private readonly turns = new Set<string>();
  private sawNative = false;
  private input = 0; private output = 0; private cached = 0; private usageCount = 0; private allCached = true;
  backendModel: string | null = null;
  push(chunk: Buffer | string): NativeSessionObservation[] {
    this.tail += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (this.tail.length > 8 * 1024 * 1024) throw new Error("Native event line exceeds session limit.");
    const lines = this.tail.split("\n"); this.tail = lines.pop()!;
    return lines.flatMap(line => this.parse(line));
  }
  finish(): NativeSessionObservation[] {
    this.tail += this.decoder.end(); const remaining = this.tail; this.tail = "";
    return remaining.trim() ? this.parse(remaining) : [];
  }
  get toolCounts(): { started: number; completed: number; total: number } | null {
    if (!this.sawNative) return null;
    const entries = [...this.tools];
    return { started: entries.filter(key => key.endsWith("/started")).length, completed: entries.filter(key => key.endsWith("/completed")).length,
      total: new Set(entries.map(key => key.slice(0, key.lastIndexOf("/")))).size };
  }
  get usage(): ActivityUsage | null {
    if (!this.usageCount || !Number.isSafeInteger(this.input) || !Number.isSafeInteger(this.output)) return null;
    return { input_tokens: this.input, output_tokens: this.output, cached_input_tokens: this.allCached && Number.isSafeInteger(this.cached) ? this.cached : null,
      total_tokens: Number.isSafeInteger(this.input + this.output) ? this.input + this.output : null };
  }
  private parse(line: string): NativeSessionObservation[] {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { return line.trim() ? [{ kind: "stdout", message: line.slice(0, 4096) }] : []; }
    if (!event || typeof event !== "object") return [];
    if (typeof event.type === "string") this.sawNative = true;
    const model = typeof event.model === "string" ? event.model : null;
    if (model) this.backendModel = model;
    const observations: NativeSessionObservation[] = model ? [{ kind: "stdout", backendModel: model, message: `Backend reported model: ${model}` }] : [];
    if (event.type === "turn.completed") {
      const turnId = typeof event.turn_id === "string" ? event.turn_id : typeof event.id === "string" ? event.id : null;
      if (turnId && this.turns.has(turnId)) return observations;
      const usage = event.usage as Record<string, unknown> | undefined;
      const number = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      if (usage && number(usage.input_tokens) && number(usage.output_tokens)) {
        if (turnId) this.turns.add(turnId);
        this.input += usage.input_tokens; this.output += usage.output_tokens; this.usageCount++;
        if (number(usage.cached_input_tokens)) this.cached += usage.cached_input_tokens; else this.allCached = false;
        const total = usage.input_tokens + usage.output_tokens;
        observations.push({ kind: "usage", usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
          cached_input_tokens: number(usage.cached_input_tokens) ? usage.cached_input_tokens : null, total_tokens: Number.isSafeInteger(total) ? total : null } });
      }
    }
    const item = event.item as Record<string, unknown> | undefined;
    if (item && typeof item.id === "string" && ["command_execution", "mcp_tool_call", "web_search", "file_change", "dynamic_tool_call", "tool_call"].includes(String(item.type)) && ["item.started", "item.completed"].includes(String(event.type))) {
      const status = event.type === "item.started" ? "started" : "completed";
      const key = `${item.id}/${status}`;
      if (!this.tools.has(key)) {
        this.tools.add(key);
        const message = typeof item.command === "string" ? item.command : typeof item.tool === "string" ? item.tool : String(item.type);
        observations.push({ kind: "tool", toolItemId: item.id, toolStatus: status, message: message.slice(0, 4096) });
      }
    } else if (item && event.type === "item.completed" && typeof item.text === "string") observations.push({ kind: "stdout", message: item.text.slice(0, 4096) });
    return observations;
  }
}
/** Existing receipt API retains its shape; missing cached telemetry stays absent. */
export function nativeAnalysisTokenUsage(events: string): { input_tokens: number; output_tokens: number; cached_input_tokens?: number } | null {
  const collector = new NativeSessionEventCollector(); collector.push(events); collector.finish(); const usage = collector.usage;
  return usage === null ? null : { input_tokens: usage.input_tokens!, output_tokens: usage.output_tokens!, ...(usage.cached_input_tokens === null ? {} : { cached_input_tokens: usage.cached_input_tokens }) };
}

async function runIndependentSession(request: ReviewSessionRequest, analysis?: AnalysisAttempt, dependency: AnalysisReceipt | null = null) {
  const route = routeAgent(request);
  if (!route.role.includes("reviewer") && analysis === undefined) throw new Error("Only reviewer roles may start an independent review session.");
  if (typeof request.brief !== "string" || request.brief.trim() === "") throw new Error("A self-contained review brief is required.");
  const workspace = await realpath(request.workspace);
  const timeout = request.timeout_ms ?? 180_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1_800_000) throw new Error("Invalid review timeout.");
  if (analysis || request.activity) await assertAnalysisReadiness(request.activity?.workspace ?? workspace, parseLoopId(analysis?.loop_id ?? request.activity!.loopId));
  const canonicalOutput = await createReviewOutput(workspace, request.output_root);
  await assertManagedProcessAvailable();
  const resultPath = join(canonicalOutput, "result.txt");
  const projected = analysis === undefined ? undefined : await analysisProviderOutputSchema(analysis.stage, analysis.schema_digest);
  const providerSchema = projected === undefined ? undefined : { path: ANALYSIS_PROVIDER_SCHEMA_FILE, digest: projected.digest, source_schema_digest: projected.source_schema_digest };
  if (projected) await writeFile(join(canonicalOutput, ANALYSIS_PROVIDER_SCHEMA_FILE), projected.bytes, { flag: "wx", mode: 0o600 });
  const argv = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-rules", "-C", workspace,
    "--model", route.model, "-c", 'model_reasoning_effort="high"', "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
    "--json", "--output-last-message", resultPath, "-"];
  if (analysis !== undefined) argv.splice(argv.length - 1, 0, "--output-schema", join(canonicalOutput, ANALYSIS_PROVIDER_SCHEMA_FILE));
  const prompt = analysis === undefined ? ["You are the independent reviewer assigned by the coordinator. Keep source read-only. Do not invoke other agents or agentctl review. Do not modify the ledger or claim release authority.",
    `Assigned role: ${route.role}. Selected model: ${route.model}; reasoning: high. Never downgrade or substitute a model.`, "Return your independent review.", request.brief].join("\n\n")
    : [await analysisStagePrompt(analysis.stage), request.brief].join("\n\n");
  await writeFile(join(canonicalOutput, "prompt.txt"), prompt, { flag: "wx", mode: 0o600 });
  const stdoutFile = await open(join(canonicalOutput, "events.jsonl"), "wx", 0o600);
  const stderrFile = await open(join(canonicalOutput, "stderr.txt"), "wx", 0o600);
  const observations = await open(join(canonicalOutput, "activity.jsonl"), "wx", 0o600);
  const runId = analysis?.request_id ?? request.activity?.runId ?? randomUUID();
  const observedPhase = analysis?.stage ?? request.activity?.phase ?? (request.activity ? (await readActivitySnapshot({ workspace: request.activity.workspace, loopId: request.activity.loopId })).main.phase : undefined);
  const collector = new NativeSessionEventCollector();
  const observe = async (kind: ActivityInput["kind"], message?: string, state?: ActivityInput["state"], extra: Partial<ActivityInput> = {}) => {
    const timestamp = new Date().toISOString();
    const attempt = analysis?.attempt ?? request.activity?.attempt;
    const fields = { runId, ...(attempt === undefined ? {} : { attempt }), ...(observedPhase === undefined || observedPhase === "UNKNOWN" ? {} : { phase: observedPhase }), ...extra, role: route.role, model: route.model, task: request.activity?.task ?? "Independent review",
      ...(message === undefined ? {} : { message: message.slice(0, 4096) }), ...(state === undefined ? {} : { state }) };
    await observations.appendFile(`${JSON.stringify({ schema_version: 2, authority: "observational", agent_run_id: runId, timestamp, kind, ...fields })}\n`);
    if (request.activity !== undefined) await recordActivity({ ...request.activity, ...fields, timestamp, ...(kind === undefined ? {} : { kind }) });
  };
  const slotWorkspace = request.activity?.workspace ?? workspace;
  const slot = await reserveChildSlot({ workspace: slotWorkspace, loopId: analysis?.loop_id ?? request.activity?.loopId ?? "session-only", requestId: analysis?.request_id ?? randomUUID(), purpose: analysis === undefined ? request.slot_purpose ?? "formal-review" : "analysis" });
  if (analysis !== undefined) {
    try { await startAnalysisAttempt({ workspace: slotWorkspace, identity: analysis, outputRoot: canonicalOutput, slot }); }
    catch (error) { await cancelReservedChildSlot(slotWorkspace, slot); throw error; }
  }
  const startedAt = new Date().toISOString(); const startedMonotonic = performance.now();
  let managedIdentity: { outer_pid: number; namespace_init_pid: number; namespace_id: string; init_identity: string } | null = null;
  let execution: { code: number | null; signal: string | null; timedOut: boolean; streamError: string | null };
  let resultFile: { text: string; present: boolean };
  try {
    if (request.activity) {
      const promptArtifact = await recordActivityArtifact(request.activity.workspace, request.activity.loopId, runId, "prompt", prompt);
      await observe("artifact", undefined, undefined, { prompt: promptArtifact });
    }
    await observe("task", undefined, "queued");
    await prepareChildSpawn(slotWorkspace, slot);
    const managed = await spawnManagedProcess("codex", argv, { cwd: workspace });
    execution = await new Promise((resolvePromise, rejectPromise) => {
      const child = managed.child;
      let bytes = 0;
      let timedOut = false;
      let streamError: string | null = null;
      let pending = Promise.resolve();
      const killGroup = () => {
        if (process.platform !== "win32" && child.pid !== undefined) {
          try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
          }
        } else child.kill("SIGKILL");
      };
      const enqueue = (write: () => Promise<void>) => {
        pending = pending.then(write).catch((error) => { streamError = String(error); killGroup(); });
      };
      const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
      const collect = (kind: "stdout" | "stderr", chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) { timedOut = true; killGroup(); return; }
        enqueue(async () => {
          await (kind === "stdout" ? stdoutFile : stderrFile).appendFile(chunk);
          if (kind === "stderr") await observe("stderr", chunk.toString("utf8"));
          else for (const event of collector.push(chunk)) await observe(event.kind, event.message, undefined, event);
        });
      };
      child.on("spawn", () => enqueue(async () => {
        const proof = await managed.proof;
        await startChildSlot(slotWorkspace, slot, { pid: child.pid!, processGroup: true, namespaceInitPid: proof.namespaceInitPid });
        const registered = (await readChildSlots(slotWorkspace)).find(entry => entry.slot_id === slot.slot_id);
        if (!registered?.namespace_proof) throw new Error("Managed process containment proof was not persisted.");
        managedIdentity = { outer_pid: child.pid!, namespace_init_pid: proof.namespaceInitPid, namespace_id: registered.namespace_proof.namespace_id, init_identity: registered.namespace_proof.init_identity };
        await observe("task", undefined, "running");
        child.stdin.end(prompt);
      }));
      child.stdout.on("data", (chunk: Buffer) => collect("stdout", chunk));
      child.stderr.on("data", (chunk: Buffer) => collect("stderr", chunk));
      child.on("error", (error) => { clearTimeout(timer); enqueue(() => observe("task", String(error), "failed")); void pending.then(() => rejectPromise(error)); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        void pending.then(() => resolvePromise({ code, signal, timedOut, streamError }));
      });
      child.stdin.on("error", () => {});
    });
    for (const event of collector.finish()) await observe(event.kind, event.message, undefined, event);
    if (collector.toolCounts) await observe("tool", undefined, undefined, { toolCounts: collector.toolCounts });
    resultFile = await readSessionResult(resultPath);
    if (request.activity && resultFile.present) {
      const outcomeArtifact = await recordActivityArtifact(request.activity.workspace, request.activity.loopId, runId, "outcome", resultFile.text);
      await observe("artifact", undefined, undefined, { outcome: outcomeArtifact });
    }
    await observe("task", execution.streamError ?? undefined,
      execution.code === 0 && !execution.timedOut && execution.streamError === null && resultFile.text.trim() !== "" ? "completed" : "failed");
  } finally {
    await Promise.all([stdoutFile.close(), stderrFile.close(), observations.close()]);
  }
  const result = resultFile.text;
  const processSucceeded = execution.code === 0 && execution.signal === null && !execution.timedOut && execution.streamError === null;
  const endedAt = new Date().toISOString(); const elapsedMs = Math.max(0, performance.now() - startedMonotonic);
  const events = await readFile(join(canonicalOutput, "events.jsonl"));
  let business: ReturnType<typeof validateAnalysisOutput> | null = null;
  if (analysis) { let parsed: unknown; try { parsed = JSON.parse(result); } catch { parsed = null; } business = validateAnalysisOutput(analysis, parsed, dependency); }
  const contractOutcome = business ? business.payload !== null ? "VALID" : "INVALID" : "NOT_EVALUATED";
  const evidenceOutcome = !business || !processSucceeded || business.payload === null ? "NOT_EVALUATED" : business.rejection !== null ? "INSUFFICIENT" : analysis?.stage === "FIND" ? "FINDINGS" : "ADJUDICATED";
  const identity = analysis === undefined ? undefined : { loop_id: analysis.loop_id, work_item_id: analysis.work_item_id, stage: analysis.stage, attempt: analysis.attempt, request_id: analysis.request_id, fence: analysis.fence };
  const report = { agent_run_id: runId, tool_usage: collector.toolCounts, prompt_digest: sha256Hex(prompt), result_digest: sha256Hex(result), backend_model: collector.backendModel, ...(identity === undefined ? {} : { identity }), process_containment: "LINUX_PID_NAMESPACE", managed_process: managedIdentity, process_succeeded: processSucceeded, stream_error: execution.streamError, requested_model: route.model, model_attestation: "UNAVAILABLE", route, sandbox: "read-only", forked_history: false, exit_code: execution.code, signal: execution.signal,
    started_at: startedAt, ended_at: endedAt, elapsed_ms: elapsedMs, token_usage: nativeAnalysisTokenUsage(events.toString("utf8")),
    contract_outcome: contractOutcome, evidence_outcome: evidenceOutcome, stage_complete: !!business && processSucceeded && business.payload !== null && business.rejection === null,
    timed_out: execution.timedOut, execution_succeeded: processSucceeded && result.trim() !== "", result, result_file_present: resultFile.present,
    ...(providerSchema === undefined ? {} : { provider_schema: providerSchema }), output_root: canonicalOutput };
  await writeFile(join(canonicalOutput, "session.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  let outputValid = result.trim() !== "";
  let committed = false;
  if (analysis !== undefined) {
    let payload: unknown; try { payload = JSON.parse(result); } catch { payload = null; }
    const receipt = createAnalysisReceipt(analysis, { result: payload, resultText: result, processSucceeded, rawEvents: await readFile(join(canonicalOutput, "events.jsonl")), session: await readFile(join(canonicalOutput, "session.json")) }, dependency);
    outputValid = receipt.output_valid;
    await writeFile(join(canonicalOutput, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await commitAnalysisReceipt({ workspace: slotWorkspace, identity: analysis });
    committed = true;
  }
  // No release on timeout/close alone: the shared broker independently checks the whole process group.
  let slotReleased = false;
  try { if ((await readChildSlots(slotWorkspace)).some(entry => entry.slot_id === slot.slot_id)) await releaseChildSlot(slotWorkspace, slot); slotReleased = true; } catch { /* Live or unknown descendants retain their slot. */ }
  return { ...report, execution_succeeded: report.execution_succeeded && outputValid, output_valid: outputValid, result_committed: committed, slot_released: slotReleased };
}

export async function runReadOnlyReview(request: ReviewSessionRequest) { return runIndependentSession(request); }
export interface AnalysisSessionRequest { workspace: string; loop_id: string; request_id: string; output_root: string; timeout_ms?: number }
export async function runReadOnlyAnalysis(request: AnalysisSessionRequest) {
  const loopId = parseLoopId(request.loop_id);
  const state = await readAnalysisWorkflow(request.workspace, loopId);
  const attempt = state?.attempts.find(entry => entry.request_id === request.request_id);
  if (!state || !attempt || attempt.status !== "RESERVED") throw new Error("Analysis runner requires an unstarted committed reservation.");
  await assertAnalysisProtocol(state, attempt);
  const subject = await readCurrentSourceSnapshot(request.workspace, loopId);
  const item = state.items.find(item => item.id === attempt.work_item_id)!;
  const dependency = analysisDependency(state, attempt);
  return runIndependentSession({ workspace: request.workspace, output_root: request.output_root, ...(request.timeout_ms === undefined ? {} : { timeout_ms: request.timeout_ms }),
    role: "explorer", difficulty: item.difficulty, risk: item.risk, crossModule: item.cross_module,
    brief: JSON.stringify({ objective: item.objective, stage: attempt.stage, subject_digest: attempt.subject_digest, subject_kind: subject.kind, inputs: subject.entries.map(({ text: _text, ...entry }) => entry), source_packet: attempt.source_packet, dependency, retry_feedback: attempt.retry_feedback }),
    activity: { workspace: request.workspace, loopId, taskId: `${item.id}/${attempt.stage}/${attempt.attempt}`, task: `${item.id} ${attempt.stage}` } }, attempt, dependency);
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    if (argv.length !== 3 || !["route", "review", "analysis"].includes(argv[0] ?? "") || argv[1] !== "--request") throw new Error("Usage: agentctl route|review|analysis --request <json-file>");
    const request = JSON.parse(await readFile(argv[2]!, "utf8")) as ReviewSessionRequest;
    const report = argv[0] === "route" ? routeAgent(request) : argv[0] === "analysis" ? await runReadOnlyAnalysis(request as unknown as AnalysisSessionRequest) : await runReadOnlyReview(request);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return "execution_succeeded" in report && !report.execution_succeeded ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
