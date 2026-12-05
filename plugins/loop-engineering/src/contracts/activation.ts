import type { Digest, LoopId } from "./domain.js";

export type AuthorizationSource = "EXACT_COMMAND" | "NATURAL_LANGUAGE" | "PROJECT_POLICY";
export type TaskKind = "IMPLEMENT" | "PLAN" | "REVIEW";
export type AuthorizationCapability = keyof AuthorizationCapabilities;
export interface AuthorizationCapabilities {
  control_write: boolean;
  source_write: boolean;
  proposal: boolean;
  knowledge_adoption: boolean;
  plan_revision: boolean;
}
interface AuthorizationFields {
  loop_id: LoopId;
  repository_id: string;
  repository_root: string;
  task_scope_digest: Digest;
  request_digest: Digest;
  source: AuthorizationSource;
  source_policy_digest: Digest | null;
  proposal_authorized: boolean;
  proposal_source: "REQUEST" | "PROJECT_POLICY" | "NONE";
  proposal_policy_digest: Digest | null;
  granted_at: string;
  digest: Digest;
}

export interface LoopAuthorization extends AuthorizationFields {
  schema_version: 3;
  task_kind: TaskKind;
  authority_revision: number;
  entry_contract_version: "0.6.0";
  capabilities: AuthorizationCapabilities;
}

/** Supplied by the coordinator from actual user turns, never synthesized commands. */
export interface ActivationContext {
  loop_id?: string;
  task_scope_digest?: Digest;
  authorization_digest?: Digest;
  prior_user_request?: string;
}
export interface ActivationRequest {
  prompt: string;
  loop_id?: string;
  context?: ActivationContext;
}
export interface ActivationResolution {
  task_kind: TaskKind;
  operation: "START" | "RESUME" | "IMPLEMENT" | "REVIEW" | "STATUS" | "RECAP" | "PROPOSE" | "PLAN" | "WATCH" | "KNOWLEDGE" | "NONE";
  persistent: boolean;
  capabilities: AuthorizationCapabilities;
  loop_id: LoopId | null;
  authorization_basis: AuthorizationSource | "EXISTING_GRANT" | "NONE";
  authorization_digest: Digest | null;
  task_scope_digest: Digest | null;
  proposal_authorized: boolean;
  proposal_source: "REQUEST" | "PROJECT_POLICY" | "EXISTING_GRANT" | "NONE";
  needs_clarification: string | null;
  candidates: readonly LoopId[];
  reason: string;
}
