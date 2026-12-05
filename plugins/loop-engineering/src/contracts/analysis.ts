import type { AnalysisSourcePacket, AnalysisScopeCoverage as SourceCoverage } from "./analysis-workflow.js";
import type { Digest, LoopId, MarkdownLanguage } from "./domain.js";

export type AnalysisTaskKind = "PLAN" | "REVIEW";
export interface SourceSnapshot {
  schema_version: 1;
  loop_id: LoopId;
  task_kind: AnalysisTaskKind;
  kind: "GIT" | "FILESYSTEM" | "TEXT";
  authorization_digest: Digest;
  task_scope_digest: Digest;
  /** Explicit workspace-relative files/directories, or logical names for text inputs. */
  scope: readonly string[];
  exclusions: readonly string[];
  source_head_sha: string | null;
  entries: readonly { path: string; digest: Digest; bytes: number; text?: string }[];
  scope_digest: Digest;
  content_digest: Digest;
  digest: Digest;
}
export interface ProjectFinding {
  id: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  status: "OPEN" | "ACCEPTED";
  description: string;
  coordinates: readonly string[];
}
export interface AnalysisReviewPolicyInput {
  requested_depth?: "AUTO" | "FULL";
  risk?: "LOW" | "MEDIUM" | "HIGH";
  difficulty?: "ordinary" | "difficult" | "uncertain";
  cross_module?: boolean;
  evidence_conflicts?: boolean;
}
export interface AnalysisReviewPolicy {
  schema_version: 1;
  requested_depth: "AUTO" | "FULL";
  depth: "COMPACT" | "FULL";
  risk: "LOW" | "MEDIUM" | "HIGH";
  inputs: AnalysisReviewPolicyInput;
  reasons: readonly string[];
  revision: number;
  supersedes_digest: Digest | null;
}
export interface AnalysisScopeCoverage { scope: string; evidence: readonly string[] }
export interface AnalysisCandidateMapping { work_item_id: string; candidate_id: string; project_finding_id: string | null }
export interface AnalysisBasisCandidate extends AnalysisCandidateMapping {
  find_receipt_digest: Digest;
  verify_receipt_digest: Digest;
  disposition: "SUPPORTED" | "REFUTED";
  statement: string;
  severity: ProjectFinding["severity"];
  evidence: readonly string[];
  source_refs: readonly string[];
}
export type AnalysisBasis =
  | { kind: "COMPACT"; scope_coverage: readonly AnalysisScopeCoverage[]; source_packet: AnalysisSourcePacket; source_coverage: SourceCoverage }
  | { kind: "FULL"; workflow_digest: Digest; candidates: readonly AnalysisBasisCandidate[] };
export interface AnalysisDeliverable {
  schema_version: 1 | 2;
  loop_id: LoopId;
  task_kind: AnalysisTaskKind;
  snapshot_digest: Digest;
  authorization_digest: Digest;
  task_scope_digest: Digest;
  acceptance: readonly string[];
  author_actor: string;
  text: string;
  content_digest: Digest;
  findings: readonly ProjectFinding[];
  project_fixed: false;
  review_policy?: AnalysisReviewPolicy;
  analysis_basis?: AnalysisBasis;
  digest: Digest;
}
export interface AnalysisHandoff {
  schema_version: 2;
  task_kind: AnalysisTaskKind;
  loop_id: LoopId;
  markdown_language: MarkdownLanguage;
  snapshot_digest: Digest;
  authorization_digest: Digest;
  task_scope_digest: Digest;
  deliverable_digest: Digest;
  acceptance: readonly string[];
  review_round_digest: Digest;
  review_verdict: "PASS";
  project_fixed: false;
  findings: readonly ProjectFinding[];
  residual_risks: readonly string[];
  finalize_event_sequence: number;
  digest: Digest;
}
