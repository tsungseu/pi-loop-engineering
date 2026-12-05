import type { Digest, LoopId } from "./domain.js";
export type AnalysisStage = "FIND" | "VERIFY";
export interface AnalysisSourceSelection { path: string; start_byte?: number; end_byte?: number }
export interface AnalysisSourceRef { id: string; path: string; file_digest: Digest; start_byte: number; end_byte: number }
export interface AnalysisSourceSlice extends AnalysisSourceRef { slice_digest: Digest; text: string }
export interface AnalysisSourcePacket {
  schema_version: 1; snapshot_digest: Digest; slices: AnalysisSourceSlice[];
  unavailable: (AnalysisSourceRef & { reason: "SIZE_LIMIT" | "NON_TEXT" })[]; digest: Digest;
}
export interface AnalysisScopeCoverage {
  packet_digest: Digest; inspected_ref_ids: string[]; missing_ref_ids: string[];
  conclusion: "COMPLETE" | "INSUFFICIENT"; counterexample_search: string;
}
export interface AnalysisFinding { id: string; severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"; statement: string; evidence: string[]; source_refs?: string[] }
export interface AnalysisCheck { finding_id: string; outcome: "SUPPORTED" | "REFUTED" | "INSUFFICIENT"; evidence: string[]; reason: string; source_refs?: string[] }
/** Legacy receipts remain readable; new output is validated against its stage schema. */
export interface AnalysisPayload { summary: string; findings: AnalysisFinding[]; verdict: "FINDINGS" | "VERIFIED" | "ADJUDICATED" | "UNVERIFIED"; checks?: AnalysisCheck[]; scope_coverage?: AnalysisScopeCoverage }
export interface AnalysisItem { id: string; objective: string; required: boolean; max_attempts: number; difficulty: "ordinary" | "difficult"; cross_module: boolean; risk: "LOW" | "MEDIUM" | "HIGH"; source_refs?: AnalysisSourceSelection[] }
export interface AnalysisIdentity { loop_id: LoopId; work_item_id: string; stage: AnalysisStage; attempt: number; request_id: string; fence: number }
export interface AnalysisProtocol { version: 1 | 2; schema_digests: Record<AnalysisStage, Digest>; template_digests: Record<AnalysisStage, Digest> }
export interface AnalysisRejection { code: "PROCESS_FAILED" | "STAGE_CONTRACT_VIOLATION" | "CHECK_COVERAGE_INVALID" | "EVIDENCE_REFUTED" | "EVIDENCE_INSUFFICIENT" | "DECLARED_UNVERIFIED" | "ATTEMPT_INTERRUPTED"; reason: string; field_errors?: { path: string; keyword: string; message: string }[] }
export interface AnalysisRetryFeedback { identity: AnalysisIdentity; status: AnalysisAttempt["status"]; receipt_digest: Digest | null; previous_result_json: string | null; rejection: AnalysisRejection; digest: Digest }
export interface AnalysisAttempt extends AnalysisIdentity {
  input_digest: Digest; dependency_digest: Digest | null; authorization_digest: Digest; subject_digest: Digest; schema_digest: Digest;
  protocol_version?: 1 | 2; source_packet?: AnalysisSourcePacket; template_digest?: Digest; retry_feedback?: AnalysisRetryFeedback | null;
  status: "RESERVED" | "RUNNING" | "COMPLETED" | "FAILED" | "TIMEOUT" | "CANCELLED" | "SKIPPED" | "UNVERIFIED";
  actor: string; model: "gpt-6-astra" | "gpt-6.1-sol"; output_root: string | null; slot_id: string | null; slot_nonce: string | null;
  result: AnalysisReceipt | null;
}
export interface AnalysisReceipt {
  schema_version: 1; identity: AnalysisIdentity; input_digest: Digest; process_succeeded: boolean; output_valid: boolean;
  raw_events_digest: Digest; session_digest: Digest; payload: AnalysisPayload | null; digest: Digest;
  raw_result_json?: string; rejection?: AnalysisRejection | null;
  outcomes?: { process: "SUCCEEDED" | "FAILED"; contract: "VALID" | "INVALID"; evidence: "ADJUDICATED" | "FINDINGS" | "INSUFFICIENT" | "NOT_EVALUATED" };
  metrics?: { started_at: string; ended_at: string; elapsed_ms: number; token_usage: { input_tokens: number; output_tokens: number; cached_input_tokens?: number } | null };
}
export interface AnalysisWorkflow {
  schema_version: 1; loop_id: LoopId; revision: number; subject_digest: Digest; authorization_digest: Digest; schema_digest: Digest;
  protocol?: AnalysisProtocol;
  items: AnalysisItem[]; attempts: AnalysisAttempt[]; aggregate: { complete: boolean; result_digests: Digest[] } | null;
}
