import type { Digest, LoopId } from "./domain.js";
import type { ResolvedValidationEnvironment, Ros2NativeEnvironmentRequest, ValidationReadinessReceipt } from "./validation-environment.js";

export interface AnalysisValidationPlan {
  schema_version: 1;
  environment: Ros2NativeEnvironmentRequest;
  recipe: { argv: readonly string[]; cwd: string; timeout_ms: number };
  required_evidence: readonly { evidence_id: string; outcome?: "EXECUTED" | "PASS" }[];
}
export interface AnalysisValidationBinding {
  schema_version: 1;
  loop_id: LoopId;
  snapshot_digest: Digest;
  authorization_digest: Digest;
  task_scope_digest: Digest;
  plan_digest: Digest;
  plan: AnalysisValidationPlan;
  resolved: ResolvedValidationEnvironment | null;
  readiness: ValidationReadinessReceipt;
  digest: Digest;
}
