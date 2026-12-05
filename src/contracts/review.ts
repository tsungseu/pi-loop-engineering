import type { AnalysisSourcePacket, AnalysisScopeCoverage as SourceCoverage } from "./analysis-workflow.js";
import type { AnalysisReviewPolicy, AnalysisScopeCoverage } from "./analysis.js";
import type { Digest, LoopId } from "./domain.js";

export type JointReviewGate = "PLAN" | "BATCH" | "FINAL_INTEGRATED" | "FINAL_DELIVERABLE";
export type JointReviewRole = "CORRECTNESS_FEASIBILITY" | "CONSTRAINTS_EVIDENCE" | "SAFETY_ENVIRONMENT" | "CORRECTNESS_CONSTRAINTS";
export type JointReviewRisk = "LOW" | "MEDIUM" | "HIGH";
export type ReviewSubject =
  | { kind: "PLAN"; text: string; acceptance: readonly string[] }
  | { kind: "DELIVERABLE"; snapshotDigest: Digest; authorizationDigest: Digest; taskScopeDigest: Digest; deliverableDigest: Digest; analysisPolicy?: AnalysisReviewPolicy; findingIds?: readonly string[]; scope?: readonly string[]; sourcePacket?: AnalysisSourcePacket; acceptance: readonly string[] }
  | { kind: "DIFF"; sourceDigest: Digest; harnessDigest: Digest; waveInputDigest: Digest; bundleDigest?: Digest; batchId?: string; evidenceManifestDigest?: Digest; baseSha: string; headSha: string; coordinates: readonly string[]; acceptance: readonly string[] };
export interface RequiredReviewer { actor: string; role: JointReviewRole }
export interface ReviewResponse extends RequiredReviewer {
  subjectDigest: Digest;
  verdict: "APPROVE" | "REVISE" | "REJECT" | "TIMEOUT";
  findings: readonly string[];
  evidenceIds: readonly string[];
  findingChecks?: readonly { findingId: string; outcome: "SUPPORTED" | "REFUTED" | "INSUFFICIENT"; evidence: readonly string[]; reason: string; sourceRefs?: readonly string[] }[];
  sourceCoverage?: SourceCoverage;
  scopeCoverage?: readonly AnalysisScopeCoverage[];
  escalation?: { reason: string; risk: "MEDIUM" | "HIGH"; evidenceConflict: boolean };
  receipt?: { path: string; digest: Digest; sessionId: string };
}
export interface ReviewRoundInput {
  loopId: LoopId;
  gateId: string;
  gate: JointReviewGate;
  subject: ReviewSubject;
  risk: JointReviewRisk;
  implementerActors: readonly string[];
  requiredReviewers: readonly RequiredReviewer[];
  responses: readonly ReviewResponse[];
}
export interface ReviewRound extends ReviewRoundInput {
  schema_version: 1;
  round: 1 | 2;
  subjectDigest: Digest;
  previousRoundDigest: Digest | null;
  recordedAt: string;
  digest: Digest;
}
export type JointReviewVerdict = { kind: "PASS"; roundDigest: Digest } | { kind: "BLOCKED" | "NON_CONVERGENT"; reasons: readonly string[] };
