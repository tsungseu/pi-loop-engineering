import type { Digest, LoopId, MarkdownLanguage } from "./domain.js";
import type { KnowledgeContent } from "./release.js";

export interface Recap {
  schema_version: 1;
  loop_id: LoopId;
  source_kind: "HANDOFF" | "CHECKPOINT";
  source_digest: Digest;
  source_state: "COMPLETE" | "PAUSED" | "BLOCKED";
  task_kind: "IMPLEMENT" | "PLAN" | "REVIEW";
  source_head_sha: string | null;
  source_snapshot_digest: Digest | null;
  markdown_language: MarkdownLanguage;
  completed_work_items: readonly string[];
  verification: readonly ({ evidence_id: string; record_digest: Digest } & (
    { kind: "COMMAND"; result: "PASS" | "FAIL" | "NOT_RUN" | "PRE_EXISTING"; exit_code: number | null }
    | { kind: "OBSERVATION"; result: "OBSERVED" }
  ))[];
  evidence_scope: "HISTORICAL_SOURCE";
  remaining: readonly string[];
  resume_entry: string;
  lessons: readonly KnowledgeContent[];
  proposal_outcome: "NOT_AUTHORIZED" | "NO_NEW_LESSONS" | "CREATED" | "FAILED" | "NOT_COMPLETED";
  proposal_ids: readonly string[];
  proposal_error: string | null;
  proposal_authority: { authorized: boolean; basis: string; request_digest: Digest; authorization_digest: Digest | null; policy_digest: Digest | null };
  created_at: string;
  digest: Digest;
}
export interface CloseoutRequest {
  mode?: "persistent" | "session-only";
  loop_id: LoopId;
  source_kind?: "HANDOFF" | "CHECKPOINT";
  source_digest?: Digest;
  prompt?: string;
  lessons?: readonly KnowledgeContent[];
}
