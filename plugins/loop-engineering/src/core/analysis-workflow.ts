import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AnalysisAttempt, AnalysisIdentity, AnalysisItem, AnalysisReceipt, AnalysisWorkflow, AnalysisStage } from "../contracts/analysis-workflow.js";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { withAuthorityCommit } from "./authority-fence.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";
import { routeAgent } from "./model-routing.js";
import { assertSourceSnapshotCurrent } from "./subject-snapshot.js";
import { childProcessState, readChildSlots, releaseChildSlot, type ChildSlot } from "./child-slots.js";

import { ANALYSIS_PROVIDER_SCHEMA_FILE, analysisProviderOutputSchema, analysisDependency, analysisRetryDecision, analysisIdentity, analysisInputDigest, analysisRetryFeedback, assertAnalysisProtocol, currentAnalysisProtocol, validateAnalysisOutput } from "./analysis-protocol.js";
import { buildAnalysisSourcePacket } from "./analysis-packet.js";
import { assertAnalysisReadiness } from "./analysis-validation.js";
const digest = (value: unknown): Digest => sha256Hex(canonicalJsonBytes(value));
function reject(message: string): never { throw new LoopError("DISPATCH_REJECTED", message); }
export async function readAnalysisWorkflow(workspace: string, loopId: LoopId): Promise<AnalysisWorkflow | null> {
  const view = await readCommittedLedger(resolveLayout(workspace, loopId));
  const last = view.transactions.filter(item => item.kind === "ANALYSIS_WORKFLOW").at(-1);
  return last ? validateSchema<AnalysisWorkflow>("analysis-workflow", last.artifact) : null;
}
async function change<T>(workspace: string, loopId: LoopId, update: (state: AnalysisWorkflow | null) => Promise<{ state: AnalysisWorkflow; value: T }>): Promise<T> {
  return withAuthorityCommit(workspace, loopId, {}, async () => {
    const layout = resolveLayout(workspace, loopId);
    const ledger = await openLedger(layout);
    const expected = await ledger.cursor();
    const prior = await readAnalysisWorkflow(workspace, loopId);
    const result = await update(prior === null ? null : structuredClone(prior));
    if (prior !== null && digest(result.state) === digest(prior)) return result.value;
    result.state.revision = (prior?.revision ?? 0) + 1;
    await ledger.transact("ANALYSIS_WORKFLOW", expected, async () => result.state);
    return result.value;
  });
}
export async function registerAnalysisItems(input: { workspace: string; loopId: LoopId; items: AnalysisItem[] }): Promise<AnalysisWorkflow> {
  await assertAnalysisReadiness(input.workspace, input.loopId);
  return change(input.workspace, input.loopId, async prior => {
    if (prior) { await assertAnalysisProtocol(prior); if (digest(prior.items) !== digest(input.items)) reject("Analysis items and budgets are immutable after registration."); return { state: prior, value: prior }; }
    const subject = await assertSourceSnapshotCurrent(input.workspace, input.loopId);
    if (!input.items.length || !input.items.some(item => item.required) || input.items.length > 100 || new Set(input.items.map(item => item.id)).size !== input.items.length) reject("Register between one and 100 unique stable items including at least one required item.");
    if (input.items.some(item => !Number.isInteger(item.max_attempts) || item.max_attempts < 1 || item.max_attempts > 2)) reject("Analysis items permit at most two attempts per stage.");
    const protocol = await currentAnalysisProtocol();
    const state: AnalysisWorkflow = { schema_version: 1, loop_id: input.loopId, revision: 1, subject_digest: subject.digest,
      authorization_digest: subject.authorization_digest, schema_digest: digest(protocol.schema_digests), protocol, items: input.items, attempts: [], aggregate: null };
    validateSchema("analysis-workflow", state); return { state, value: state };
  });
}
function lastAttempt(state: AnalysisWorkflow, item: string, stage: AnalysisStage): AnalysisAttempt | undefined { return state.attempts.filter(attempt => attempt.work_item_id === item && attempt.stage === stage).at(-1); }
function matched(state: AnalysisWorkflow, identity: AnalysisIdentity): AnalysisAttempt {
  const attempt = state.attempts.find(entry => entry.request_id === identity.request_id);
  if (!attempt || ["loop_id", "work_item_id", "stage", "attempt", "request_id", "fence"].some(key => attempt[key as keyof AnalysisIdentity] !== identity[key as keyof AnalysisIdentity])) reject("Attempt identity or fencing token is stale.");
  if (lastAttempt(state, attempt.work_item_id, attempt.stage)?.request_id !== attempt.request_id) reject("Late result rejected by a newer attempt fence.");
  return attempt;
}
export async function reserveNextAnalysis(input: { workspace: string; loopId: LoopId; actor: string }): Promise<AnalysisAttempt | null> {
  await assertAnalysisReadiness(input.workspace, input.loopId);
  return change(input.workspace, input.loopId, async state => {
    if (!state) reject("Register analysis items before reservation.");
    await assertAnalysisProtocol(state);
    const subject = await assertSourceSnapshotCurrent(input.workspace, input.loopId, state.subject_digest);
    if (!input.actor.trim()) reject("An independent actor identity is required.");
    for (const stage of ["VERIFY", "FIND"] as const) for (const item of state.items) {
      const previous = lastAttempt(state, item.id, stage);
      if (!["START", "RETRY"].includes(analysisRetryDecision(previous, item.max_attempts).action)) continue;
      const found = lastAttempt(state, item.id, "FIND");
      if (stage === "VERIFY" && (found?.status !== "COMPLETED" || !found.result || found.actor === input.actor)) continue;
      const dependency = stage === "VERIFY" ? found!.result!.digest : null;
      const identity: AnalysisIdentity = { loop_id: input.loopId, work_item_id: item.id, stage, attempt: (previous?.attempt ?? 0) + 1, request_id: randomUUID(), fence: state.attempts.length + 1 };
      const route = routeAgent({ role: "explorer", difficulty: item.difficulty, risk: item.risk, crossModule: item.cross_module });
      const attempt: AnalysisAttempt = { ...identity, input_digest: "" as Digest, dependency_digest: dependency, subject_digest: state.subject_digest,
        authorization_digest: state.authorization_digest, schema_digest: state.protocol!.schema_digests[stage], protocol_version: 2, source_packet: await buildAnalysisSourcePacket(input.workspace, subject, item.source_refs),
        template_digest: state.protocol!.template_digests[stage], retry_feedback: analysisRetryFeedback(previous),
        status: "RESERVED", actor: input.actor, model: route.model, output_root: null, slot_id: null, slot_nonce: null, result: null };
      attempt.input_digest = analysisInputDigest(state, attempt);
      state.attempts.push(attempt); state.aggregate = null; return { state, value: attempt };
    }
    return { state, value: null };
  });
}
export async function startAnalysisAttempt(input: { workspace: string; identity: AnalysisIdentity; outputRoot: string; slot: ChildSlot }): Promise<AnalysisAttempt> {
  await assertAnalysisReadiness(input.workspace, input.identity.loop_id);
  return change(input.workspace, input.identity.loop_id, async state => {
    if (!state) reject("Missing analysis workflow."); const attempt = matched(state, input.identity);
    if (attempt.status !== "RESERVED") reject("Attempt has already started; recovery must never spawn it again.");
    await assertSourceSnapshotCurrent(input.workspace, input.identity.loop_id, attempt.subject_digest);
    await assertAnalysisProtocol(state, attempt);
    const registered = (await readChildSlots(input.workspace)).find(slot => slot.slot_id === input.slot.slot_id && slot.nonce === input.slot.nonce);
    if (!registered || registered.status !== "RESERVED" || registered.request_id !== attempt.request_id || registered.loop_id !== attempt.loop_id) reject("Slot does not belong to this attempt or has already started.");
    attempt.status = "RUNNING"; attempt.output_root = input.outputRoot; attempt.slot_id = input.slot.slot_id; attempt.slot_nonce = input.slot.nonce;
    return { state, value: attempt };
  });
}
function analysisSessionMetrics(bytes: Uint8Array): { metrics?: NonNullable<AnalysisReceipt["metrics"]> } {
  let session: Record<string, unknown>; try { session = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { return {}; }
  if (typeof session.started_at !== "string" || typeof session.ended_at !== "string" || typeof session.elapsed_ms !== "number" || !Number.isFinite(session.elapsed_ms) || session.elapsed_ms < 0) return {};
  const usage = session.token_usage as { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number } | null | undefined;
  const valid = usage && Number.isSafeInteger(usage.input_tokens) && usage.input_tokens! >= 0 && Number.isSafeInteger(usage.output_tokens) && usage.output_tokens! >= 0
    && (usage.cached_input_tokens === undefined || Number.isSafeInteger(usage.cached_input_tokens) && usage.cached_input_tokens >= 0);
  return { metrics: { started_at: session.started_at, ended_at: session.ended_at, elapsed_ms: session.elapsed_ms,
    token_usage: valid ? { input_tokens: usage.input_tokens!, output_tokens: usage.output_tokens!, ...(usage.cached_input_tokens === undefined ? {} : { cached_input_tokens: usage.cached_input_tokens }) } : null } };
}
export function createAnalysisReceipt(attempt: AnalysisAttempt, raw: { result: unknown; resultText?: string; processSucceeded: boolean; rawEvents: Uint8Array; session: Uint8Array }, dependency: AnalysisReceipt | null = null): AnalysisReceipt {
  const validated = validateAnalysisOutput(attempt, raw.result, dependency);
  const content = { schema_version: 1 as const, identity: analysisIdentity(attempt), input_digest: attempt.input_digest, process_succeeded: raw.processSucceeded, output_valid: validated.payload !== null,
    raw_events_digest: sha256Hex(raw.rawEvents), session_digest: sha256Hex(raw.session), payload: validated.payload, raw_result_json: raw.resultText ?? JSON.stringify(raw.result),
    outcomes: { process: raw.processSucceeded ? "SUCCEEDED" as const : "FAILED" as const,
      contract: validated.payload !== null ? "VALID" as const : "INVALID" as const,
      evidence: !raw.processSucceeded || validated.payload === null ? "NOT_EVALUATED" as const : validated.rejection !== null ? "INSUFFICIENT" as const : attempt.stage === "FIND" ? "FINDINGS" as const : "ADJUDICATED" as const },
    ...analysisSessionMetrics(raw.session),
    rejection: raw.processSucceeded ? validated.rejection : { code: "PROCESS_FAILED" as const, reason: "The previous subprocess did not complete successfully; process success is required independently of business output." } };
  return { ...content, digest: digest(content) };
}
export async function commitAnalysisReceipt(input: { workspace: string; identity: AnalysisIdentity }): Promise<AnalysisAttempt> {
  const committed = await change(input.workspace, input.identity.loop_id, async state => {
    if (!state) reject("Missing analysis workflow."); const attempt = matched(state, input.identity);
    await assertAnalysisProtocol(state, attempt);
    if (attempt.result) return { state, value: attempt };
    if (attempt.status !== "RUNNING" || !attempt.output_root) reject("No running attempt can own this result.");
    await assertSourceSnapshotCurrent(input.workspace, input.identity.loop_id, attempt.subject_digest);
    const { join } = await import("node:path");
    const receipt = JSON.parse(await readFile(join(attempt.output_root, "receipt.json"), "utf8")) as AnalysisReceipt;
    const sessionBytes = await readFile(join(attempt.output_root, "session.json"));
    const session = JSON.parse(sessionBytes.toString()) as { identity: AnalysisIdentity; process_succeeded: boolean; timed_out: boolean; exit_code: number | null; signal: string | null; stream_error: string | null;
      result?: string; result_file_present?: boolean; provider_schema?: { path: string; digest: Digest; source_schema_digest: Digest } };
    if (typeof session.process_succeeded !== "boolean" || typeof session.timed_out !== "boolean" || !(session.exit_code === null || Number.isInteger(session.exit_code))
      || !(session.signal === null || typeof session.signal === "string") || !(session.stream_error === null || typeof session.stream_error === "string")
      || session.process_succeeded !== (session.exit_code === 0 && !session.timed_out && session.signal === null && session.stream_error === null)
      || session.result_file_present !== undefined && typeof session.result_file_present !== "boolean") reject("Invalid subprocess session facts.");
    const slot = (await readChildSlots(input.workspace)).find(slot => slot.slot_id === attempt.slot_id && slot.nonce === attempt.slot_nonce && slot.request_id === attempt.request_id);
    if (!slot || slot.status !== "RUNNING" || await childProcessState(slot) !== "DEAD") reject("Result requires proven process-group death; live and unknown attempts cannot complete.");
    const rawEvents = await readFile(join(attempt.output_root, "events.jsonl"));
    if (session.provider_schema !== undefined) {
      const projected = await analysisProviderOutputSchema(attempt.stage, attempt.schema_digest);
      const binding = session.provider_schema;
      if (binding.path !== ANALYSIS_PROVIDER_SCHEMA_FILE || binding.digest !== projected.digest || binding.source_schema_digest !== projected.source_schema_digest
        || sha256Hex(await readFile(join(attempt.output_root, ANALYSIS_PROVIDER_SCHEMA_FILE))) !== projected.digest) reject("Provider schema differs from its bound stage projection.");
    }
    let resultText: string;
    try {
      resultText = await readFile(join(attempt.output_root, "result.txt"), "utf8");
      if (session.result_file_present === false) reject("A result file appeared after the session recorded its absence.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (session.result !== "" || session.result_file_present === true) reject("Missing original result conflicts with the recorded subprocess output.");
      // Preserve absence. An empty payload is always invalid; a failed provider
      // process still needs its own FAILED receipt and bounded retry feedback.
      resultText = "";
    }
    if (session.result !== undefined && session.result !== resultText) reject("Original result differs from the recorded subprocess output.");
    let output: unknown; try { output = JSON.parse(resultText); } catch { output = null; }
    const expected = createAnalysisReceipt(attempt, { result: output, resultText, processSucceeded: session.process_succeeded, rawEvents, session: sessionBytes }, analysisDependency(state, attempt));
    if (digest(session.identity) !== digest(receipt.identity) || digest(expected) !== digest(receipt)) reject("Forged or mismatched controller receipt.");
    attempt.result = receipt;
    attempt.status = session.timed_out ? "TIMEOUT" : !receipt.process_succeeded || !receipt.output_valid ? "FAILED" : receipt.rejection !== null || receipt.payload?.verdict === "UNVERIFIED" ? "UNVERIFIED" : "COMPLETED";
    return { state, value: attempt };
  });
  const slot = (await readChildSlots(input.workspace)).find(slot => slot.slot_id === committed.slot_id && slot.nonce === committed.slot_nonce);
  if (slot) await releaseChildSlot(input.workspace, slot);
  return committed;
}
export function analysisCompletion(state: AnalysisWorkflow): { complete: boolean; result_digests: Digest[] } {
  const required = state.items.filter(item => item.required);
  const results = required.map(item => lastAttempt(state, item.id, "VERIFY"));
  const admitted = (attempt: AnalysisAttempt | undefined): attempt is AnalysisAttempt => {
    if (!attempt || attempt.status !== "COMPLETED" || !attempt.result?.process_succeeded || !attempt.result.output_valid || attempt.result.payload?.verdict !== "ADJUDICATED" || attempt.result.rejection !== null) return false;
    const checked = validateAnalysisOutput(attempt, attempt.result.payload, analysisDependency(state, attempt));
    return checked.payload !== null && checked.rejection === null;
  };
  return { complete: state.protocol?.version === 2 && required.length > 0 && !state.attempts.some(attempt => ["RESERVED", "RUNNING"].includes(attempt.status)) && results.every(admitted),
    result_digests: results.flatMap(attempt => admitted(attempt) && attempt.result ? [attempt.result.digest] : []) };
}
export async function aggregateAnalysis(workspace: string, loopId: LoopId): Promise<AnalysisWorkflow> {
  return change(workspace, loopId, async state => { if (!state) reject("Missing analysis workflow."); await assertAnalysisProtocol(state); for (const attempt of state.attempts) await assertAnalysisProtocol(state, attempt); await assertSourceSnapshotCurrent(workspace, loopId, state.subject_digest); state.aggregate = analysisCompletion(state); if (!state.aggregate.complete) reject("Required failed, pending, skipped, or unverified nodes block completion."); return { state, value: state }; });
}
/** No recovery branch starts a process. Receipts commit idempotently; unknown/live slots remain held. */
export async function recoverAnalysis(workspace: string, loopId: LoopId): Promise<AnalysisWorkflow | null> {
  const initial = await readAnalysisWorkflow(workspace, loopId); if (!initial) return null;
  await assertAnalysisProtocol(initial);
  for (const attempt of initial.attempts) {
    if (attempt.status === "RUNNING" && attempt.output_root) {
      try { await readFile(`${attempt.output_root}/receipt.json`); await commitAnalysisReceipt({ workspace, identity: attempt }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  return change(workspace, loopId, async state => {
    if (!state) reject("Missing analysis workflow."); const slots = await readChildSlots(workspace);
    for (const attempt of state.attempts) {
      const slot = slots.find(slot => slot.request_id === attempt.request_id && slot.loop_id === loopId);
      if (slot && await childProcessState(slot) === "DEAD") { await releaseChildSlot(workspace, slot); if (["RESERVED", "RUNNING"].includes(attempt.status)) attempt.status = "FAILED"; }
      else if (!slot && attempt.status === "RESERVED") attempt.status = "CANCELLED";
      // RUNNING without a registered slot is an unknown spawn window, never automatically retried.
    }
    return { state, value: state };
  });
}

export interface EffectiveAnalysisCandidate {
  work_item_id: string; candidate_id: string; find_receipt_digest: Digest; verify_receipt_digest: Digest;
  disposition: "SUPPORTED" | "REFUTED"; statement: string; severity: import("../contracts/analysis-workflow.js").AnalysisFinding["severity"];
  evidence: string[]; source_refs: string[];
}
/** Project findings may map only SUPPORTED decisions; refuted candidates remain in the audit basis. */
export function effectiveAnalysisCandidates(state: AnalysisWorkflow): EffectiveAnalysisCandidate[] {
  if (!analysisCompletion(state).complete) reject("Effective candidates require a complete protocol v2 analysis.");
  return state.items.flatMap(item => {
    const find = lastAttempt(state, item.id, "FIND"); const verify = lastAttempt(state, item.id, "VERIFY");
    if (!find?.result || !verify?.result || verify.status !== "COMPLETED" || verify.result.rejection !== null || validateAnalysisOutput(verify, verify.result.payload, find.result).rejection !== null) return [];
    return (verify.result.payload?.checks ?? []).map(check => {
      const candidate = find.result!.payload!.findings.find(finding => finding.id === check.finding_id)!;
      if (check.outcome === "INSUFFICIENT") reject("Insufficient decisions cannot enter a completed analysis basis.");
      return { work_item_id: item.id, candidate_id: candidate.id, find_receipt_digest: find.result!.digest, verify_receipt_digest: verify.result!.digest,
        disposition: check.outcome, statement: candidate.statement, severity: candidate.severity, evidence: [...check.evidence], source_refs: [...(check.source_refs ?? [])] };
    });
  });
}
