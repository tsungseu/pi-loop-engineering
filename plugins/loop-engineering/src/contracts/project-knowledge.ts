import type { Digest, LoopId } from "./domain.js";
import type { KnowledgeContent } from "./release.js";

export type KnowledgeReviewRole = "EVIDENCE_DOMAIN" | "CONFLICT_COUNTEREXAMPLE" | "SAFETY_ENVIRONMENT";
export interface KnowledgeScope {
  path_prefixes: readonly string[];
  task_tags: readonly string[];
  environment_tags: readonly string[];
}
export interface KnowledgeCandidate {
  schema_version: 1;
  repository_id: Digest;
  authority_loop_id: LoopId;
  authorization_digest: Digest;
  policy_digest: Digest | null;
  proposal_id: string;
  proposal_content_digest: Digest;
  source_handoffs: readonly { loop_id: LoopId; digest: Digest }[];
  author_actors: readonly string[];
  author_session_ids: readonly string[];
  risk_class: "LOW" | "MEDIUM" | "HIGH";
  category: "FACT" | "PROCEDURE" | "CAUTION";
  topic_key: string;
  scope: KnowledgeScope;
  dependencies: readonly { path: string; digest: Digest }[];
  operation: "ADOPT" | "CORRECT" | "MERGE" | "REVOKE";
  target_entry_ids: readonly string[];
  knowledge_version: Digest;
  review_round: number;
  content: KnowledgeContent;
  digest: Digest;
}
export interface KnowledgeReview {
  schema_version: 1;
  candidate_digest: Digest;
  knowledge_version: Digest;
  role: KnowledgeReviewRole;
  reviewer_actor: string;
  review_session_id: string;
  verdict: "PASS" | "REVISE" | "REJECT";
  rationale: string;
  receipt: { path: string; digest: Digest; session_id: string };
  attestations: { evidence_verified: boolean; scope_appropriate: boolean; advisory_only: boolean; no_authority_expansion: boolean; counterexamples_considered: boolean; privacy_verified: boolean; risk_assessed: boolean };
  findings: readonly { severity: "INFO" | "WARNING" | "BLOCKER"; status: "OPEN" | "RESOLVED"; description: string }[];
  digest: Digest;
}
export interface ProjectKnowledgeEntry {
  schema_version: 1;
  repository_id: Digest;
  entry_id: string;
  candidate_digest: Digest;
  review_digests: readonly Digest[];
  state: "ACCEPTED" | "REVOKED";
  supersedes: readonly string[];
  digest: Digest;
}
export interface ProjectKnowledgeManifest {
  schema_version: 1;
  repository_id: Digest;
  revision: number;
  entries: readonly { entry_id: string; digest: Digest; state: "ACCEPTED" | "REVOKED" | "SUPERSEDED"; candidate_digest: Digest }[];
  digest: Digest;
}
export type PrepareKnowledgeInput = Pick<KnowledgeCandidate, "authority_loop_id" | "proposal_id" | "author_actors" | "author_session_ids" | "risk_class" | "category" | "topic_key" | "scope" | "dependencies" | "operation" | "target_entry_ids"> & { review_round?: number; prompt?: string };
export type KnowledgeReviewInput = Omit<KnowledgeReview, "schema_version" | "candidate_digest" | "knowledge_version" | "digest">;
export interface KnowledgeQuery { paths?: readonly string[]; task_tags?: readonly string[]; environment_tags?: readonly string[]; limit?: number }
