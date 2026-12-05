import type {
  Digest,
  EnforcementClass,
  EnvironmentNode,
  GateOwner,
  LoopId,
} from "./domain.js";

export interface ManifestEntry {
  path: string;
  mode: string;
  digest: Digest;
  kind: "file" | "symlink" | "submodule" | "external";
  provenance?: string;
}

export interface ContentManifest {
  schema_version: 1;
  kind: "source" | "tree" | "workspace" | "runtime" | "artifact";
  entries: readonly ManifestEntry[];
  digest: Digest;
}

export interface EvidenceProbe {
  argv: readonly string[];
  exit_code: number | null;
  exit_signal: string | null;
  termination_path: string;
  stdout: string;
  stderr: string;
}

export interface SystemCxxRequest { profile: "system-cxx"; compiler: string; }
export interface SystemCxxEvidence {
  profile: "system-cxx";
  compiler_path: string;
  compiler_digest: Digest;
  /** Digest of the profile configuration, not a content hash of all system headers/libraries. */
  profile_digest: Digest;
  read_only_roots: readonly string[];
  probes: readonly (EvidenceProbe & { stage: "VERSION" | "COMPILE" | "RUN" })[];
}

export interface CommandEvidenceRecord {
  kind: "COMMAND";
  scope: "SOURCE_STATIC" | "UNIT" | "REPLAY" | "SIMULATION" | "SIL";
  authorization_digest?: Digest;
  task_scope_digest?: Digest;
  snapshot_digest?: Digest;
  isolation?: "LINUX_BWRAP_READ_ONLY";
  artifact_import_error?: string;
  version_probe?: EvidenceProbe;
  toolchain?: SystemCxxEvidence;
  validation_environment?: import("./validation-environment.js").ValidationReadinessReceipt;
  failure_stage?: "VERSION_PROBE" | "TOOLCHAIN_PREFLIGHT" | "ENVIRONMENT_PREFLIGHT" | "ISOLATION_SETUP" | "COMMAND" | "OUTPUT_IMPORT";
  schema_version: 1;
  evidence_id: string;
  loop_id: LoopId;
  work_item_id: string;
  attempt: number;
  actor_role: string;
  h1_digest?: Digest;
  wave_input_digest?: Digest;
  output_tree_digest: Digest;
  argv: readonly string[];
  executable_path: string;
  executable_digest: Digest;
  version_argv: readonly string[];
  cwd: string;
  timeout_ms: number;
  stdout_limit_bytes: number;
  stderr_limit_bytes: number;
  started_at: string;
  ended_at: string;
  exit_code: number | null;
  exit_signal: string | null;
  termination_path: string;
  environment_digest: Digest;
  tool_versions: Readonly<Record<string, string>>;
  stdout_path: string;
  stdout_digest: Digest;
  stderr_path: string;
  stderr_digest: Digest;
  artifact_manifest_digest: Digest;
  result: "PASS" | "FAIL" | "PRE_EXISTING" | "NOT_RUN";
}

export interface ObservationEvidenceRecord {
  schema_version: 1;
  kind: "OBSERVATION";
  scope: "SOURCE_STATIC";
  evidence_id: string;
  loop_id: LoopId;
  work_item_id: string;
  attempt: number;
  actor_role: string;
  authorization_digest: Digest;
  task_scope_digest: Digest;
  snapshot_digest: Digest;
  output_tree_digest: Digest;
  observed_at: string;
  observation: { method: "SOURCE_SNAPSHOT"; summary: string; source_paths: readonly string[] };
  artifact_manifest_digest: Digest;
  result: "OBSERVED";
}
export type EvidenceRecord = CommandEvidenceRecord | ObservationEvidenceRecord;

export interface GateRequirement {
  gate_id: string;
  node: EnvironmentNode;
  owner: GateOwner;
  depends_on: readonly string[];
  evidence_ids: readonly string[];
  requires_new_action: boolean;
  not_applicable_reason?: string;
}

export interface CapabilityGrant {
  capability: string;
  enforcement: EnforcementClass;
}

export interface ActorGrant {
  actor_role: string;
  model_class: string;
  capabilities: readonly string[];
}

export interface HarnessBudgets {
  attempts: number;
  reviews: number;
  transitions: number;
}

export interface H0Harness {
  schema_version: 1;
  kind: "H0";
  loop_id: LoopId;
  revision: 0;
  repository_id: string;
  repository_root: string;
  readable_paths: readonly string[];
  repository_rules_digest: Digest;
  explore_capabilities: readonly string[];
  network_class: "DISABLED" | "RESTRICTED" | "FULL";
  denied_actions: readonly string[];
  digest: Digest;
}

export interface H1Harness {
  schema_version: 1;
  kind: "H1";
  loop_id: LoopId;
  revision: number;
  objective: string;
  acceptance: readonly string[];
  out_of_scope: readonly string[];
  readable_paths: readonly string[];
  writable_paths: readonly string[];
  wave_input_digest: Digest;
  project_policy_digest: Digest;
  plan_digest: Digest;
  environment_gates: readonly GateRequirement[];
  actors: readonly ActorGrant[];
  capabilities: readonly CapabilityGrant[];
  budgets: HarnessBudgets;
  stop_rules: readonly string[];
  result_schemas: readonly string[];
  digest: Digest;
}

export type Harness = H0Harness | H1Harness;
