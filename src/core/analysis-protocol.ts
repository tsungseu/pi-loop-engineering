import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AnalysisAttempt, AnalysisIdentity, AnalysisPayload, AnalysisProtocol, AnalysisReceipt, AnalysisRejection, AnalysisRetryFeedback, AnalysisStage, AnalysisWorkflow } from "../contracts/analysis-workflow.js";
import { LoopError, sha256Hex, type Digest } from "../contracts/domain.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { validateSchema } from "./schema.js";
import { assertAnalysisSourcePacket, validateAnalysisCoverage, validateAnalysisSourceRefs } from "./analysis-packet.js";

export const analysisDigest = (value: unknown): Digest => sha256Hex(canonicalJsonBytes(value));
function resourcePath(path: string): string {
  const found = [`../../${path}`, `../../../${path}`].map(candidate => fileURLToPath(new URL(candidate, import.meta.url))).find(existsSync);
  if (!found) throw new LoopError("DISPATCH_REJECTED", `Analysis protocol resource is missing: ${path}`);
  return found;
}
export function analysisOutputSchemaPath(stage: AnalysisStage): string { return resourcePath(`schemas/analysis-${stage.toLowerCase()}-output.schema.json`); }
export const ANALYSIS_PROVIDER_SCHEMA_FILE = "provider-output-schema.json";
/** Provider formatting is deliberately weaker than the immutable local contract.
 * Keep the basic JSON shape/enum subset; all bounds, patterns and uniqueness are
 * still enforced by validateAnalysisOutput against the original stage schema.
 * Unknown structural keywords fail closed rather than silently losing shape. */
export async function analysisProviderOutputSchema(stage: AnalysisStage, expectedSchemaDigest: Digest): Promise<{ bytes: Uint8Array; digest: Digest; source_schema_digest: Digest }> {
  const source = await readFile(analysisOutputSchemaPath(stage));
  if (sha256Hex(source) !== expectedSchemaDigest) throw new LoopError("DISPATCH_REJECTED", "Provider schema source differs from the bound analysis stage contract.");
  const omitted = new Set(["$schema", "$id", "title", "description", "minLength", "maxLength", "pattern", "format", "minItems", "maxItems", "uniqueItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
  const supported = new Set(["type", "enum", "properties", "required", "additionalProperties", "items", "anyOf"]);
  const project = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new LoopError("DISPATCH_REJECTED", "Provider projection requires an object schema.");
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (omitted.has(key)) continue;
      if (!supported.has(key)) throw new LoopError("DISPATCH_REJECTED", `Unsupported structural analysis schema keyword: ${key}`);
      if (key === "properties") {
        if (!child || typeof child !== "object" || Array.isArray(child)) throw new LoopError("DISPATCH_REJECTED", "Invalid analysis schema properties.");
        result[key] = Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, project(schema)]));
      } else if (key === "items") result[key] = project(child);
      else if (key === "anyOf") {
        if (!Array.isArray(child)) throw new LoopError("DISPATCH_REJECTED", "Invalid analysis schema alternatives.");
        result[key] = child.map(project);
      } else result[key] = structuredClone(child);
    }
    // Current verdict/severity schemas use string enums without an explicit type.
    if (result.type === undefined && Array.isArray(result.enum) && result.enum.every(item => typeof item === "string")) result.type = "string";
    if (result.type === "object") {
      const names = Object.keys((result.properties ?? {}) as Record<string, unknown>);
      if (result.additionalProperties !== false || !Array.isArray(result.required) || result.required.length !== names.length || names.some(name => !(result.required as unknown[]).includes(name))) throw new LoopError("DISPATCH_REJECTED", "Provider object fields must all be required and closed.");
    }
    return result;
  };
  const schema = project(JSON.parse(source.toString("utf8")));
  if (schema.type !== "object" || schema.anyOf !== undefined) throw new LoopError("DISPATCH_REJECTED", "Provider analysis schema requires a root object.");
  const bytes = canonicalJsonBytes(schema);
  return { bytes, digest: sha256Hex(bytes), source_schema_digest: expectedSchemaDigest };
}
export function analysisTemplatePath(stage: AnalysisStage): string { return resourcePath(`assets/loop-engineering/analysis-${stage.toLowerCase()}-prompt.txt`); }
export async function analysisStagePrompt(stage: AnalysisStage): Promise<string> { return readFile(analysisTemplatePath(stage), "utf8"); }
export async function currentAnalysisProtocol(): Promise<AnalysisProtocol> {
  const records = await Promise.all((["FIND", "VERIFY"] as const).map(async stage => {
    const schema = await readFile(analysisOutputSchemaPath(stage));
    const containsReference = (value: unknown): boolean => value !== null && typeof value === "object" && Object.entries(value).some(([key, child]) => key === "$ref" || key === "$dynamicRef" || containsReference(child));
    if (containsReference(JSON.parse(schema.toString("utf8")))) throw new LoopError("DISPATCH_REJECTED", "Analysis stage schemas must be self-contained so their digest binds the entire contract.");
    return { stage, schema: sha256Hex(schema), template: sha256Hex(await readFile(analysisTemplatePath(stage))) };
  }));
  return { version: 2, schema_digests: { FIND: records[0]!.schema, VERIFY: records[1]!.schema }, template_digests: { FIND: records[0]!.template, VERIFY: records[1]!.template } };
}
export function analysisIdentity(attempt: AnalysisIdentity): AnalysisIdentity {
  return { loop_id: attempt.loop_id, work_item_id: attempt.work_item_id, stage: attempt.stage, attempt: attempt.attempt, request_id: attempt.request_id, fence: attempt.fence };
}
export function analysisRetryFeedback(previous: AnalysisAttempt | undefined): AnalysisRetryFeedback | null {
  if (!previous) return null;
  const rejection = previous.result?.rejection ?? { code: "ATTEMPT_INTERRUPTED" as const, reason: `Previous attempt ended as ${previous.status} without an admitted result.` };
  const content = { identity: analysisIdentity(previous), status: previous.status, receipt_digest: previous.result?.digest ?? null,
    previous_result_json: previous.result?.raw_result_json ?? null, rejection };
  return { ...content, digest: analysisDigest(content) };
}
export function analysisInputDigest(state: AnalysisWorkflow, attempt: AnalysisAttempt): Digest {
  const item = state.items.find(entry => entry.id === attempt.work_item_id);
  return analysisDigest({ identity: analysisIdentity(attempt), subject_digest: attempt.subject_digest, authorization_digest: attempt.authorization_digest,
    schema_digest: attempt.schema_digest, template_digest: attempt.template_digest, protocol_version: attempt.protocol_version,
    source_packet_digest: attempt.source_packet?.digest ?? null, dependency_digest: attempt.dependency_digest, retry_feedback_digest: attempt.retry_feedback?.digest ?? null,
    objective: item?.objective, actor: attempt.actor, requested_model: attempt.model });
}
export function analysisDependency(state: AnalysisWorkflow, attempt: AnalysisAttempt): AnalysisReceipt | null {
  if (attempt.stage === "FIND") return null;
  return state.attempts.filter(entry => entry.work_item_id === attempt.work_item_id && entry.stage === "FIND").at(-1)?.result ?? null;
}
/** Legacy contracts remain readable, but never acquire a new protocol or execution authority. */
export async function assertAnalysisProtocol(state: AnalysisWorkflow, attempt?: AnalysisAttempt): Promise<void> {
  const reject = (message: string): never => { throw new LoopError("DISPATCH_REJECTED", message); };
  const current = await currentAnalysisProtocol();
  if (!state.protocol || analysisDigest(state.protocol) !== analysisDigest(current) || state.schema_digest !== analysisDigest(current.schema_digests)) reject("Analysis schema or template protocol changed; legacy or changed reservations cannot execute.");
  if (!attempt) return;
  if (!attempt.source_packet || attempt.source_packet.snapshot_digest !== state.subject_digest) reject("Attempt must bind a source packet for this snapshot.");
  assertAnalysisSourcePacket(attempt.source_packet!);
  if (attempt.protocol_version !== current.version || attempt.schema_digest !== current.schema_digests[attempt.stage] || attempt.template_digest !== current.template_digests[attempt.stage]
    || attempt.subject_digest !== state.subject_digest || attempt.authorization_digest !== state.authorization_digest) reject("Attempt schema, template or source binding changed since reservation.");
  const predecessor = state.attempts.filter(entry => entry.work_item_id === attempt.work_item_id && entry.stage === attempt.stage && entry.attempt < attempt.attempt).at(-1);
  if (attempt.retry_feedback === undefined || analysisDigest(attempt.retry_feedback) !== analysisDigest(analysisRetryFeedback(predecessor))) reject("Retry feedback does not match the real previous attempt and rejection.");
  if (attempt.stage === "VERIFY") {
    const found = state.attempts.filter(entry => entry.work_item_id === attempt.work_item_id && entry.stage === "FIND").at(-1);
    if (found?.status !== "COMPLETED" || !found.result || found.result.digest !== attempt.dependency_digest || found.actor === attempt.actor) reject("VERIFY dependency or independent actor binding changed.");
  } else if (attempt.dependency_digest !== null) reject("FIND cannot carry a VERIFY dependency.");
  if (attempt.input_digest !== analysisInputDigest(state, attempt)) reject("Attempt input digest does not match its protocol, dependency or retry feedback.");
}
export interface AnalysisRetryDecision { action: "START" | "RETRY" | "WAIT" | "DONE" | "BLOCKED"; reason: string }
/** Fixed bounded transitions; evidence gaps are not repaired by repeating the same prompt. */
export function analysisRetryDecision(previous: AnalysisAttempt | undefined, maxAttempts = 2): AnalysisRetryDecision {
  if (!previous) return { action: "START", reason: "No previous attempt." };
  if (["RESERVED", "RUNNING"].includes(previous.status)) return { action: "WAIT", reason: "An attempt is pending; process death is not established." };
  if (previous.status === "COMPLETED") return { action: "DONE", reason: "The stage already has an admitted result." };
  if (previous.attempt >= Math.min(2, maxAttempts)) return { action: "BLOCKED", reason: "The two-attempt stage budget is exhausted." };
  const code = previous.result?.rejection?.code;
  if (["EVIDENCE_INSUFFICIENT", "DECLARED_UNVERIFIED", "EVIDENCE_REFUTED"].includes(code ?? "") || previous.status === "UNVERIFIED") return { action: "BLOCKED", reason: "Evidence disposition cannot be repaired without new authorized evidence; no blind retry." };
  if (["FAILED", "TIMEOUT", "CANCELLED"].includes(previous.status)) return { action: "RETRY", reason: "One bounded process, contract or coverage repair remains; dispatch still requires proven prior process death." };
  return { action: "BLOCKED", reason: "This terminal state has no automatic retry transition." };
}
export function validateAnalysisOutput(attempt: AnalysisAttempt, raw: unknown, dependency: AnalysisReceipt | null): { payload: AnalysisPayload | null; rejection: AnalysisRejection | null } {
  let payload: AnalysisPayload;
  const fail = (code: AnalysisRejection["code"], reason: string, field_errors?: AnalysisRejection["field_errors"]) => ({ payload: null, rejection: { code, reason, ...(field_errors ? { field_errors } : {}) } });
  if (attempt.protocol_version !== 2 || !attempt.source_packet) return fail("STAGE_CONTRACT_VIOLATION", "Only bound protocol v2 attempts admit new results.");
  try { payload = validateSchema<AnalysisPayload>(attempt.stage === "FIND" ? "analysis-find-output" : "analysis-verify-output", raw); }
  catch (error) {
    const details = error instanceof LoopError ? error.details : undefined;
    const errors = (details as { errors?: { instancePath?: string; keyword?: string; message?: string }[] } | undefined)?.errors ?? [];
    return fail("STAGE_CONTRACT_VIOLATION", `Output does not match the ${attempt.stage} stage schema and allowed verdicts.`, errors.slice(0, 8).map(item => ({ path: (item.instancePath ?? "").slice(0, 160), keyword: (item.keyword ?? "schema").slice(0, 48), message: (item.message ?? "Invalid field").slice(0, 160) })));
  }
  if (new Set(payload.findings.map(finding => finding.id)).size !== payload.findings.length) return fail("CHECK_COVERAGE_INVALID", "Finding IDs must be unique.");
  const coverageError = validateAnalysisCoverage(attempt.source_packet, payload.scope_coverage);
  if (coverageError) return fail("CHECK_COVERAGE_INVALID", coverageError);
  for (const finding of payload.findings) {
    const reason = validateAnalysisSourceRefs(attempt.source_packet, finding.source_refs, attempt.stage === "FIND" ? payload.scope_coverage : undefined);
    if (reason) return fail("CHECK_COVERAGE_INVALID", reason);
  }
  let insufficient = payload.scope_coverage?.conclusion === "INSUFFICIENT";
  if (attempt.stage === "VERIFY") {
    if (!dependency || dependency.digest !== attempt.dependency_digest || dependency.identity.stage !== "FIND" || dependency.payload?.verdict !== "FINDINGS") return fail("CHECK_COVERAGE_INVALID", "The exact successful FIND receipt is required for verification.");
    if (analysisDigest(payload.findings) !== analysisDigest(dependency.payload.findings)) return fail("CHECK_COVERAGE_INVALID", "VERIFY must preserve the bound FIND candidates; it may support or refute them but must not rewrite them.");
    const ids = new Set(dependency.payload.findings.map(finding => finding.id)); const checks = payload.checks!;
    if (checks.length !== ids.size || new Set(checks.map(check => check.finding_id)).size !== ids.size || checks.some(check => !ids.has(check.finding_id))) return fail("CHECK_COVERAGE_INVALID", "Checks must cover each bound FIND ID exactly once with no missing, duplicate or unknown IDs.");
    for (const check of checks) {
      const reason = validateAnalysisSourceRefs(attempt.source_packet, check.source_refs, payload.scope_coverage, check.outcome === "INSUFFICIENT");
      if (reason) return fail("CHECK_COVERAGE_INVALID", reason);
      if (check.outcome !== "INSUFFICIENT" && (check.evidence.length === 0 || check.evidence.some(evidence => !evidence.trim()))) return fail("CHECK_COVERAGE_INVALID", "SUPPORTED and REFUTED checks require independently inspected source references and explanations.");
    }
    insufficient ||= checks.some(check => check.outcome === "INSUFFICIENT");
  }
  if (insufficient) return { payload, rejection: { code: "EVIDENCE_INSUFFICIENT", reason: "Required source coverage or a candidate decision is insufficient. Preserve missing evidence; do not retry without new authorized evidence." } };
  return { payload, rejection: payload.verdict === "UNVERIFIED" ? { code: "DECLARED_UNVERIFIED", reason: payload.summary } : null };
}
