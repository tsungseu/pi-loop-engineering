import type { AnalysisReviewPolicy, AnalysisReviewPolicyInput, AnalysisScopeCoverage, ProjectFinding } from "../contracts/analysis.js";
import type { AnalysisItem } from "../contracts/analysis-workflow.js";
import type { JointReviewRisk } from "../contracts/review.js";
import { LoopError, type Digest } from "../contracts/domain.js";

const levels = { LOW: 0, MEDIUM: 1, HIGH: 2 };
export function maximumAnalysisRisk(...risks: (JointReviewRisk | undefined)[]): JointReviewRisk {
  return risks.reduce<JointReviewRisk>((value, risk) => risk && levels[risk] > levels[value] ? risk : value, "LOW");
}
/** AUTO is fail-closed: every compact eligibility fact must be explicit. */
export function resolveAnalysisReviewPolicy(input: {
  taskKind: "PLAN" | "REVIEW" | "IMPLEMENT";
  requested?: AnalysisReviewPolicyInput;
  projectRisk?: JointReviewRisk;
  items?: readonly AnalysisItem[];
  findings?: readonly ProjectFinding[];
  prior?: { policy: AnalysisReviewPolicy; digest: Digest };
  reviewAnchorDigest?: Digest;
  escalation?: { risk: JointReviewRisk; reason: string };
}): AnalysisReviewPolicy {
  const requested = input.requested ?? {};
  const allowed = ["requested_depth", "risk", "difficulty", "cross_module", "evidence_conflicts"];
  if (Object.keys(requested).some(key => !allowed.includes(key))
      || requested.requested_depth !== undefined && !["AUTO", "FULL"].includes(requested.requested_depth)
      || requested.risk !== undefined && !["LOW", "MEDIUM", "HIGH"].includes(requested.risk)
      || requested.difficulty !== undefined && !["ordinary", "difficult", "uncertain"].includes(requested.difficulty)
      || requested.cross_module !== undefined && typeof requested.cross_module !== "boolean"
      || requested.evidence_conflicts !== undefined && typeof requested.evidence_conflicts !== "boolean") throw new LoopError("SCHEMA_INVALID", "Invalid analysis review policy inputs.");
  const risk = maximumAnalysisRisk(requested.risk, input.projectRisk, input.escalation?.risk, input.prior?.policy.risk,
    ...(input.items ?? []).map(item => item.risk), ...(input.findings ?? []).map(finding => ["HIGH", "CRITICAL"].includes(finding.severity) ? "HIGH" as const : undefined));
  const reasons: string[] = [];
  if (input.taskKind === "IMPLEMENT") reasons.push("IMPLEMENT requires FULL review.");
  if (requested.requested_depth === "FULL") reasons.push("FULL review was explicitly requested.");
  if (requested.risk !== "LOW" || risk !== "LOW") reasons.push("Explicit LOW risk is required for COMPACT review.");
  if (requested.difficulty !== "ordinary") reasons.push("Explicit ordinary difficulty is required for COMPACT review.");
  if (requested.cross_module !== false) reasons.push("Explicit single-module scope is required for COMPACT review.");
  if (requested.evidence_conflicts !== false) reasons.push("Explicit absence of evidence conflicts is required for COMPACT review.");
  if (input.items !== undefined) reasons.push("Registered FIND/VERIFY workflow requires FULL review.");
  if ((input.items ?? []).some(item => item.difficulty !== "ordinary" || item.cross_module || item.risk !== "LOW")) reasons.push("Analysis items require FULL review.");
  if (input.prior?.policy.depth === "FULL") reasons.push("FULL review cannot be downgraded.");
  if (input.escalation) reasons.push(input.escalation.reason);
  const depth = reasons.length ? "FULL" : "COMPACT";
  return { schema_version: 1, requested_depth: requested.requested_depth ?? "AUTO", depth, risk, inputs: structuredClone(requested), reasons,
    revision: input.prior ? input.prior.policy.revision + (input.prior.policy.depth !== depth ? 1 : 0) : 1,
    supersedes_digest: input.reviewAnchorDigest ?? (input.prior?.policy.depth === "FULL" && input.prior.policy.revision > 1 ? input.prior.policy.supersedes_digest : input.prior?.digest ?? null) };
}
export function assertAnalysisScopeCoverage(coverage: readonly AnalysisScopeCoverage[] | undefined, scopes: readonly string[]): asserts coverage is readonly AnalysisScopeCoverage[] {
  if (!Array.isArray(coverage) || coverage.length !== scopes.length || new Set(coverage.map(item => item.scope)).size !== scopes.length
      || coverage.some(item => !scopes.includes(item.scope) || !Array.isArray(item.evidence) || !item.evidence.length || item.evidence.some((value: unknown) => typeof value !== "string" || !value.trim()))) {
    throw new LoopError("SCHEMA_INVALID", "Analysis scope coverage requires every exact snapshot scope once with evidence.");
  }
}
