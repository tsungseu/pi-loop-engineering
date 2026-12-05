import type { LoopAuthorization } from "../src/contracts/activation.js";
import type { Recap } from "../src/contracts/closeout.js";
import {
  ENVIRONMENT_NODES,
  LOOP_PHASES,
  LOOP_STATUSES,
  type Digest,
  type EnforcementClass,
  type EventRecord,
  type GateOwner,
  type LoopId,
  type LoopRecord,
  type MarkdownLanguage,
} from "../src/contracts/domain.js";
import type {
  AgentBundle,
  AgentRequest,
  AgentResult,
  WaveInput,
} from "../src/contracts/dispatch.js";
import type {
  ContentManifest,
  EvidenceRecord,
  H0Harness,
  H1Harness,
  ManifestEntry,
} from "../src/contracts/harness.js";
import {
  RELEASE_PHASES,
  type CommitActionEnvelope,
  type ExternalActionEnvelope,
  type FinalHandoff,
  type KnowledgeProposal,
  type KnowledgeProposalStatus,
  type PhysicalActionEnvelope,
  type Preferences,
  type ProjectPolicy,
  type ReleaseAction,
  type ReleaseHarness,
  type ReleaseRecord,
} from "../src/contracts/release.js";
import type { Checkpoint } from "../src/contracts/release.js";

function exactEnum<Union>() {
  return <const Values extends readonly Union[]>(
    ...values: Values & (Exclude<Union, Values[number]> extends never ? unknown : never)
  ): Values => values;
}

const gateOwners = exactEnum<GateOwner>()("LOOP_REQUIRED", "RELEASE_REQUIRED", "NOT_APPLICABLE");
const enforcementClasses = exactEnum<EnforcementClass>()("HOST_ENFORCED", "RUNTIME_ENFORCED", "ORCHESTRATION_ONLY");
const markdownLanguages = exactEnum<MarkdownLanguage>()("en-US", "zh-CN");
const releaseActions = exactEnum<ReleaseAction>()(
  "commit", "push", "pr", "tag", "publish", "deploy-sim", "run-hil", "deploy-robot", "run-real-robot",
);
const knowledgeStatuses = exactEnum<KnowledgeProposalStatus>()(
  "PROVISIONAL", "REVIEW_PENDING", "REVISE", "APPROVED", "REJECTED", "SUPERSEDED", "APPLIED",
);
const manifestKinds = exactEnum<ContentManifest["kind"]>()("source", "tree", "workspace", "runtime", "artifact");
const manifestEntryKinds = exactEnum<ManifestEntry["kind"]>()("file", "symlink", "submodule", "external");
const evidenceResults = exactEnum<EvidenceRecord["result"]>()("PASS", "FAIL", "PRE_EXISTING", "NOT_RUN", "OBSERVED");
const harnessKinds = exactEnum<H0Harness["kind"] | H1Harness["kind"]>()("H0", "H1");
const networkClasses = exactEnum<H0Harness["network_class"]>()("DISABLED", "RESTRICTED", "FULL");
const agentResultStatuses = exactEnum<AgentResult["status"]>()("COMPLETED", "FAILED", "BLOCKED");
const projectRiskClasses = exactEnum<ProjectPolicy["risk_class"]>()("LOW", "MEDIUM", "HIGH");
const proposalTypes = exactEnum<KnowledgeProposal["proposal_type"]>()("PROJECT_KNOWLEDGE", "PROJECT_POLICY", "WORKFLOW_SKILL_HARNESS");
const physicalEnvironmentNodes = exactEnum<PhysicalActionEnvelope["environment_node"]>()("HIL", "BENCH", "CLOSED_COURSE", "REAL_VEHICLE_ROBOT");

export const contractEnums = {
  loopPhase: LOOP_PHASES,
  loopStatus: LOOP_STATUSES,
  environmentNode: ENVIRONMENT_NODES,
  gateOwner: gateOwners,
  enforcementClass: enforcementClasses,
  markdownLanguage: markdownLanguages,
  releaseAction: releaseActions,
  releasePhase: RELEASE_PHASES,
  knowledgeProposalStatus: knowledgeStatuses,
  manifestKind: manifestKinds,
  manifestEntryKind: manifestEntryKinds,
  evidenceResult: evidenceResults,
  harnessKind: harnessKinds,
  networkClass: networkClasses,
  agentResultStatus: agentResultStatuses,
  projectRiskClass: projectRiskClasses,
  knowledgeProposalType: proposalTypes,
  physicalEnvironmentNode: physicalEnvironmentNodes,
} as const;

const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Digest;
const zeroDigest = "0000000000000000000000000000000000000000000000000000000000000000" as Digest;
const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const loopId = "loop-001" as LoopId;
const timestamp = "2026-08-06T00:00:00.000Z";

const loop = {
  schema_version: 2, task_kind: "IMPLEMENT", loop_id: loopId, parent_loop_id: null, phase: "NEW", status: "ACTIVE",
  markdown_language: "en-US", last_event_sequence: 0, last_event_hash: zeroDigest,
  current_harness_revision: null, current_harness_digest: null, handoff_digest: null,
} as const satisfies LoopRecord;

const event = {
  schema_version: 1, sequence: 1, event_id: "event-001", loop_id: loopId, type: "LOOP_CREATED",
  actor_role: "controller", timestamp, previous_hash: digest,
  payload: { kind: "loop", data_digest: digest }, hash: digest,
} as const satisfies EventRecord;

const manifest = {
  schema_version: 1, kind: "source",
  entries: [{ path: "src/index.ts", mode: "100644", digest, kind: "file" }], digest,
} as const satisfies ContentManifest;

const evidence = {
  kind: "COMMAND", scope: "UNIT",
  schema_version: 1, evidence_id: "evidence-001", loop_id: loopId, work_item_id: "work-001",
  attempt: 1, actor_role: "worker", h1_digest: digest, wave_input_digest: digest,
  output_tree_digest: digest, argv: ["npm", "\u6d4b\u8bd5"], executable_path: "C:/\u5de5\u5177/npm.exe", executable_digest: digest,
  version_argv: ["C:/\u5de5\u5177/npm.exe", "--version"], cwd: "C:/\u9879\u76ee", timeout_ms: 1000, stdout_limit_bytes: 1048576, stderr_limit_bytes: 1048576, started_at: timestamp,
  ended_at: timestamp, exit_code: 0, exit_signal: null, termination_path: "NATURAL_EXIT", environment_digest: digest, tool_versions: { "C:/\u5de5\u5177/npm.exe": "10.0.0" },
  stdout_path: "evidence/\u8f93\u51fa.bin", stdout_digest: digest, stderr_path: "evidence/\u9519\u8bef.bin",
  stderr_digest: digest, artifact_manifest_digest: digest, result: "PASS",
} as const satisfies EvidenceRecord;

const h0 = {
  schema_version: 1, kind: "H0", loop_id: loopId, revision: 0, repository_id: "repository-001",
  repository_root: "C:/workspace", readable_paths: ["src/**"], repository_rules_digest: digest,
  explore_capabilities: ["native-search"], network_class: "DISABLED", denied_actions: ["push"], digest,
} as const satisfies H0Harness;

const h1 = {
  schema_version: 1, kind: "H1", loop_id: loopId, revision: 1, objective: "Implement the bounded task.",
  acceptance: ["All checks pass."], out_of_scope: ["Release execution."], readable_paths: ["src/**"],
  writable_paths: ["src/contracts/**"], wave_input_digest: digest, project_policy_digest: digest,
  plan_digest: digest,
  environment_gates: [{ gate_id: "unit", node: "UNIT_COMPONENT", owner: "LOOP_REQUIRED", depends_on: [], evidence_ids: ["evidence-001"], requires_new_action: false }],
  actors: [{ actor_role: "worker", model_class: "coding", capabilities: ["source-write"] }],
  capabilities: [{ capability: "source-write", enforcement: "ORCHESTRATION_ONLY" }],
  budgets: { attempts: 3, reviews: 2, transitions: 20 }, stop_rules: ["Stop on scope drift."],
  result_schemas: ["agent-result"], digest,
} as const satisfies H1Harness;

const waveInput = {
  schema_version: 1, loop_id: loopId, wave_id: "wave-001", base_sha: sha, repository_identity_digest: digest,
  source_manifest_digest: digest, tree_manifest_digest: digest, workspace_manifest_digest: digest,
  artifact_manifest_digest: digest, h1_policy_digest: digest, digest,
} as const satisfies WaveInput;

const agentRequest = {
  schema_version: 1, request_id: "request-001", loop_id: loopId, work_item_id: "work-001",
  attempt: 1, actor_role: "worker", objective: "Implement the bounded task.", acceptance: ["All checks pass."],
  dependencies: [], read_set: ["src/input.ts"], write_set: ["src/output.ts"], worktree: "C:/workspace",
  wave_input_digest: digest, h1_digest: digest, fencing_token: 1, required_evidence_ids: ["evidence-001"],
  allowed_tools: ["typescript"], stop_conditions: ["Stop on scope drift."], digest,
} as const satisfies AgentRequest;

const agentResult = {
  schema_version: 1, request_id: "request-001", loop_id: loopId, work_item_id: "work-001",
  attempt: 1, actor_role: "worker", wave_input_digest: digest, h1_digest: digest, fencing_token: 1,
  status: "COMPLETED", output_tree_digest: digest, actual_read_set: ["src/input.ts"],
  actual_write_set: ["src/output.ts"], evidence_ids: ["evidence-001"], artifact_manifest_digest: digest,
  summary: "The bounded task completed.", digest,
} as const satisfies AgentResult;

const agentBundle = {
  schema_version: 1, bundle_id: "bundle-001", request_digest: digest, result_digest: digest,
  patch_digest: digest, output_tree_digest: digest, artifact_manifest_digest: digest,
  evidence_ids: ["evidence-001"], digest,
} as const satisfies AgentBundle;

const checkpoint = {
  schema_version: 1, loop_id: loopId, sequence: 1, phase: "VERIFYING", status: "BLOCKED",
  source_head_sha: sha, completed_work_item_ids: ["work-001"], evidence_ids: ["evidence-001"],
  blocker: "Hardware is unavailable.", resume_entry: "Resume at the HIL gate.", digest,
} as const satisfies Checkpoint;

const handoff = {
  schema_version: 1, loop_id: loopId, markdown_language: "en-US", source_head_sha: sha,
  reviewed_tree_digest: digest, workspace_digest: digest, source_manifest_digest: digest,
  runtime_manifest_digest: digest, project_policy_digest: digest, h0_digest: digest, h1_revision: 1,
  h1_digest: digest, loop_markdown_digest: digest, agent_bundle_digests: [digest],
  evidence_manifest_digest: digest, review_verdict: "PASS", residual_risks: ["Authorization remains separate."],
  rollback: { target: "release-001", procedure: ["Restore the prior commit."], triggers: ["Regression."], estimated_recovery_minutes: 10 },
  release_required_gates: ["hil"], recommended_release_actions: ["commit", "run-hil"],
  finalize_event_sequence: 10, digest,
} as const satisfies FinalHandoff;

const release = {
  schema_version: 1, release_id: "release-001", loop_id: loopId, handoff_digest: digest, phase: "READY",
  action_envelope_digests: [], operation_ids: [], created_at: timestamp, updated_at: timestamp,
  release_commit_sha: null, digest,
} as const satisfies ReleaseRecord;

const releaseHarness = {
  schema_version: 1, kind: "RELEASE", release_id: "release-001", loop_id: loopId, handoff_digest: digest,
  allowed_actions: ["commit", "run-hil"], allowed_targets: ["bench-a"], allowed_tools: ["git"],
  expires_at: "2026-08-06T01:00:00.000Z", digest,
} as const satisfies ReleaseHarness;

const commitAuthorization = { authorization_id: "auth-commit", action: "commit", target: "main", environment_node: null, authorized_by: "owner", authorized_at: timestamp, expires_at: timestamp, digest } as const;
const externalAuthorization = { authorization_id: "auth-push", action: "push", target: "origin", environment_node: null, authorized_by: "owner", authorized_at: timestamp, expires_at: timestamp, digest } as const;
const physicalAuthorization = { authorization_id: "auth-hil", action: "run-hil", target: "bench-a", environment_node: "HIL", authorized_by: "owner", authorized_at: timestamp, expires_at: timestamp, digest } as const;
const envelopeBase = { schema_version: 1, operation_id: "operation-001", release_id: "release-001", handoff_digest: digest, source_head_sha: sha, reviewed_tree_digest: digest, metadata_digest: digest } as const;
const commitEnvelope = { ...envelopeBase, target: "main", authorization: commitAuthorization, action: "commit", expected_parent_sha: sha, branch: "main" } as const satisfies CommitActionEnvelope;
const externalEnvelope = { ...envelopeBase, target: "origin", authorization: externalAuthorization, action: "push", release_commit_sha: sha } as const satisfies ExternalActionEnvelope;
const physicalEnvelope = { ...envelopeBase, target: "bench-a", authorization: physicalAuthorization, action: "run-hil", release_commit_sha: sha, environment_node: "HIL" } as const satisfies PhysicalActionEnvelope;

const preferences = { schema_version: 1, markdown_language: "en-US" } as const satisfies Preferences;
const projectPolicy = {
  schema_version: 2, risk_class: "HIGH", included_paths: ["src/**"], excluded_paths: [".ai-loop/**"],
  environment_gates: [{ gate_id: "hil", node: "HIL", owner: "RELEASE_REQUIRED", depends_on: [], evidence_ids: [], requires_new_action: true }],
  allowed_tools: ["typescript"], denied_actions: ["run-real-robot"], digest,
} as const satisfies ProjectPolicy;
const knowledgeProposal = {
  schema_version: 1, proposal_id: "proposal-001", proposal_type: "PROJECT_KNOWLEDGE", status: "PROVISIONAL",
  markdown_language: "en-US", source_loop_ids: [loopId], source_handoff_digests: [digest], observation_count: 1,
  explicit_user_correction: false, correction_provenance: [], counterexamples: [], privacy_review: "No sensitive content.",
  expected_benefit: "Reduce repeated review work.", safety_impact: "No safety boundary changes.",
  offline_evaluation: ["Replay prior cases."], canary: ["Use in one child Loop."], rollback: ["Supersede the proposal."],
  review_date: "2026-08-06", implementation_loop_id: null, digest,
} as const;

const loopAuthorization = {
  schema_version: 3, task_kind: "IMPLEMENT", authority_revision: 1, entry_contract_version: "0.6.0", capabilities: { control_write: true, source_write: true, proposal: false, knowledge_adoption: false, plan_revision: false }, loop_id: loopId, repository_id: "repository-001", repository_root: "/workspace",
  task_scope_digest: digest, request_digest: digest, source: "NATURAL_LANGUAGE", source_policy_digest: null,
  proposal_authorized: false, proposal_source: "NONE", proposal_policy_digest: null, granted_at: timestamp, digest,
} as const satisfies LoopAuthorization;
const recap = {
  schema_version: 1, loop_id: loopId, source_kind: "HANDOFF", source_digest: digest, source_state: "COMPLETE",
  task_kind: "IMPLEMENT", source_snapshot_digest: null, source_head_sha: sha, markdown_language: "en-US", completed_work_items: ["work-001"], verification: [],
  evidence_scope: "HISTORICAL_SOURCE", remaining: [], resume_entry: "Use a Child Loop for changes.", lessons: [],
  proposal_outcome: "NOT_AUTHORIZED", proposal_ids: [], proposal_error: null,
  proposal_authority: { authorized: false, basis: "NONE", request_digest: digest, authorization_digest: digest, policy_digest: null },
  created_at: timestamp, digest,
} as const satisfies Recap;
const knowledgeV2 = { ...knowledgeProposal, schema_version: 2, content: { lesson: "Check raw output integrity before reuse.",
  context: "Historical evidence may outlive source files.", applicability: ["Evidence reuse"],
  counterexamples: ["A new source revision needs new verification."], suggested_change: "Verify recorded hashes before citing output.",
  evidence_refs: [{ loop_id: loopId, kind: "HANDOFF", id: loopId, digest }] }, deduplication_key: digest } as const satisfies KnowledgeProposal;
const projectPolicyV2 = { ...projectPolicy, schema_version: 2 } as const satisfies ProjectPolicy;

const knowledgeCandidate = {
  schema_version: 1, repository_id: digest, authority_loop_id: loopId, authorization_digest: digest, policy_digest: null,
  proposal_id: "proposal-001", proposal_content_digest: digest, source_handoffs: [{ loop_id: loopId, digest }],
  author_actors: ["worker"], author_session_ids: ["author-session"], risk_class: "LOW", category: "FACT", topic_key: "evidence-reuse",
  scope: { path_prefixes: ["src"], task_tags: ["test"], environment_tags: [] }, dependencies: [{ path: "src/input.ts", digest }], operation: "ADOPT", target_entry_ids: [],
  knowledge_version: digest, review_round: 1, content: knowledgeV2.content, digest,
} as const;
const knowledgeReview = {
  schema_version: 1, candidate_digest: digest, knowledge_version: digest, role: "EVIDENCE_DOMAIN", reviewer_actor: "reviewer-a", review_session_id: "review-session-a", verdict: "PASS", rationale: "Evidence supports the scoped conclusion.",
  attestations: { privacy_verified: true, risk_assessed: true, evidence_verified: true, scope_appropriate: true, advisory_only: true, no_authority_expansion: true, counterexamples_considered: true }, findings: [],
  receipt: { path: "receipt.json", digest, session_id: "review-session-a" }, digest,
} as const;
const knowledgeEntry = { schema_version: 1, repository_id: digest, entry_id: "knowledge-001", candidate_digest: digest, review_digests: [digest, "b".repeat(64)], state: "ACCEPTED", supersedes: [], digest } as const;
const knowledgeManifest = { schema_version: 1, repository_id: digest, revision: 1, entries: [{ entry_id: knowledgeEntry.entry_id, digest, state: "ACCEPTED", candidate_digest: digest }], digest } as const;
const planRevision = { schema_version: 1, loop_id: loopId, candidate_digest: digest, review_round_digest: digest, authorization_digest: digest, task_scope_digest: digest, old_h1_digest: digest, old_wave_input_digest: digest, plan_digest: digest } as const;

const sourceSnapshot = {
  schema_version: 1, loop_id: loopId, task_kind: "REVIEW", kind: "TEXT", authorization_digest: digest,
  task_scope_digest: digest, scope: ["plan.txt"], exclusions: [".ai-loop"], source_head_sha: null,
  entries: [{path: "plan.txt", digest, bytes: 4, text: "plan"}], scope_digest: digest, content_digest: digest, digest,
} as const satisfies import("../src/contracts/analysis.js").SourceSnapshot;
const analysisDeliverable = {
  schema_version: 1, loop_id: loopId, task_kind: "REVIEW", snapshot_digest: digest, authorization_digest: digest,
  task_scope_digest: digest, acceptance: ["Identify limitations."], author_actor: "author", text: "A bounded report.",
  content_digest: digest, findings: [], project_fixed: false, digest,
} as const satisfies import("../src/contracts/analysis.js").AnalysisDeliverable;
const analysisHandoff = {
  schema_version: 2, task_kind: "REVIEW", loop_id: loopId, markdown_language: "en-US", snapshot_digest: digest,
  authorization_digest: digest, task_scope_digest: digest, deliverable_digest: digest, acceptance: ["Identify limitations."],
  review_round_digest: digest, review_verdict: "PASS", project_fixed: false, findings: [], residual_risks: [], finalize_event_sequence: 10, digest,
} as const satisfies import("../src/contracts/analysis.js").AnalysisHandoff;
const analysisOutput = { summary: "Source facts collected.", findings: [], verdict: "FINDINGS" } as const;
const sourceCoverage = { packet_digest: digest, inspected_ref_ids: [digest], missing_ref_ids: [], conclusion: "COMPLETE", counterexample_search: "Inspected the full bounded input including the opposite claim." } as const;
const analysisFindOutput = { ...analysisOutput, scope_coverage: sourceCoverage } as const;
const analysisVerifyOutput = { summary: "All candidates adjudicated in scope.", findings: [], verdict: "ADJUDICATED", checks: [], scope_coverage: sourceCoverage } as const;
const validationEnvironment = { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++",
  requirements: { cmake_packages: [], pkg_config_packages: [], python_modules: [] }, runtime_probe: "build-only" } as const satisfies import("../src/contracts/validation-environment.js").Ros2NativeEnvironmentRequest;
const validationReadiness = { schema_version: 1, profile: "ros2-native", request: validationEnvironment, request_digest: digest, profile_digest: digest,
  environment_digest: digest, closure_manifest_digest: digest, status: "NOT_READY", probes: [], failure_stage: "DEPENDENCY_RESOLUTION",
  diagnostics: ["A required dependency is unavailable."], digest } as const satisfies import("../src/contracts/validation-environment.js").ValidationReadinessReceipt;
const analysisValidation = { schema_version: 1, loop_id: loopId, snapshot_digest: digest, authorization_digest: digest, task_scope_digest: digest,
  plan_digest: digest, plan: { schema_version: 1, environment: validationEnvironment, recipe: { argv: ["/usr/bin/cmake", "-S", "/source", "-B", "/scratch/build"], cwd: "/source", timeout_ms: 60000 },
  required_evidence: [{ evidence_id: "native-build", outcome: "EXECUTED" }] }, resolved: null, readiness: validationReadiness, digest } as const satisfies import("../src/contracts/analysis-validation.js").AnalysisValidationBinding;
// Synthetic schema fixtures only; these are never execution/readiness evidence.
const passingValidationProbe = { argv: ["/usr/bin/bash", "--version"], exit_code: 0, exit_signal: null, termination_path: "NATURAL_EXIT", stdout: "Fixture probe output.", stderr: "" } as const;
const validationReady = { ...validationReadiness, status: "READY", failure_stage: null, diagnostics: [],
  probes: (["TOOLS", "DEPENDENCIES", "CMAKE_BUILD"] as const).map(stage => ({ ...passingValidationProbe, stage })) } as const satisfies import("../src/contracts/validation-environment.js").ValidationReadinessReceipt;
const validationLoopbackEnvironment = { ...validationEnvironment, runtime_probe: "ros2-loopback" } as const;
const validationLoopbackReady = { ...validationReady, request: validationLoopbackEnvironment,
  probes: [...validationReady.probes, { ...passingValidationProbe, stage: "ROS_RUNTIME" }] } as const satisfies import("../src/contracts/validation-environment.js").ValidationReadinessReceipt;
const validationResolved = { request: validationEnvironment, request_digest: digest, profile_digest: digest, environment_digest: digest,
  closure_manifest_digest: digest, root: "/private/fixture/environment", entries: [], metadata: {}, environment: {} } as const satisfies import("../src/contracts/validation-environment.js").ResolvedValidationEnvironment;
const analysisValidationReady = { ...analysisValidation, resolved: validationResolved, readiness: validationReady } as const satisfies import("../src/contracts/analysis-validation.js").AnalysisValidationBinding;
const analysisValidationLoopbackReady = { ...analysisValidationReady, plan: { ...analysisValidationReady.plan, environment: validationLoopbackEnvironment },
  resolved: { ...validationResolved, request: validationLoopbackEnvironment }, readiness: validationLoopbackReady } as const satisfies import("../src/contracts/analysis-validation.js").AnalysisValidationBinding;
const { h1_digest: _nativeH1, wave_input_digest: _nativeWave, ...nativeEvidenceBase } = evidence;
const nativeBuildEvidence = { ...nativeEvidenceBase, executable_path: "/private/fixture/environment/usr/bin/bash", argv: ["/usr/bin/bash", "-c", "true"],
  version_argv: ["/usr/bin/bash", "--version"], cwd: "/source", authorization_digest: digest, task_scope_digest: digest, snapshot_digest: digest,
  isolation: "LINUX_BWRAP_READ_ONLY", version_probe: passingValidationProbe, validation_environment: validationReady } as const;
const nativeLoopbackEvidence = { ...nativeBuildEvidence, validation_environment: validationLoopbackReady } as const;
const analysisWorkflow = {
  schema_version: 1, loop_id: loopId, revision: 1, subject_digest: digest, authorization_digest: digest, schema_digest: digest,
  items: [{id: "item-1", objective: "Inspect source.", required: true, max_attempts: 2, difficulty: "ordinary", cross_module: false, risk: "LOW"}], attempts: [], aggregate: null,
};
const observation = {
  schema_version: 1, kind: "OBSERVATION", scope: "SOURCE_STATIC", evidence_id: "observation-1", loop_id: loopId,
  work_item_id: "item-1", attempt: 1, actor_role: "explorer", authorization_digest: digest, task_scope_digest: digest,
  snapshot_digest: digest, output_tree_digest: digest, observed_at: timestamp,
  observation: {method: "SOURCE_SNAPSHOT", summary: "Recorded source bytes.", source_paths: ["plan.txt"]}, artifact_manifest_digest: digest, result: "OBSERVED",
} as const satisfies EvidenceRecord;

const initialization = {
  schema_version: 1, loop_id: loopId, repository_id: "repository-001", repository_root: "/workspace", parent_loop_id: null,
  markdown_language: "en-US", task_kind: "IMPLEMENT", task: "Implement scoped task", task_scope_digest: digest,
  original_request: {prompt: "$loop-engineering implement scoped task"}, request_digest: digest, digest,
} as const satisfies import("../src/contracts/initialization.js").InitializationGenesis;

export const typedSchemaFixtures = {
  loop: [loop], event: [event], manifest: [manifest], evidence: [evidence, observation], harness: [h0, h1],
  "wave-input": [waveInput], "agent-request": [agentRequest], "agent-result": [agentResult],
  "agent-bundle": [agentBundle], checkpoint: [checkpoint], handoff: [handoff, analysisHandoff], release: [release],
  "release-harness": [releaseHarness], "action-envelope": [commitEnvelope, externalEnvelope, physicalEnvelope],
  preferences: [preferences], "project-policy": [projectPolicyV2], "knowledge-proposal": [knowledgeV2],
  initialization: [initialization], "source-snapshot": [sourceSnapshot], "analysis-deliverable": [analysisDeliverable], "analysis-output": [analysisOutput],
  "analysis-find-output": [analysisFindOutput], "analysis-verify-output": [analysisVerifyOutput], "analysis-workflow": [analysisWorkflow],
  "analysis-validation": [analysisValidation, analysisValidationReady, analysisValidationLoopbackReady], "validation-environment": [validationEnvironment, validationLoopbackEnvironment],
  "loop-authorization": [loopAuthorization], recap: [recap], "plan-revision": [planRevision],
  "project-knowledge-candidate": [knowledgeCandidate], "project-knowledge-review": [knowledgeReview], "project-knowledge-entry": [knowledgeEntry], "project-knowledge-manifest": [knowledgeManifest],
} as const;

/** Optional-field branches are validated without declaring optional fields required. */
export const typedOptionalFieldFixtures = { evidence: [nativeBuildEvidence, nativeLoopbackEvidence] } as const satisfies { evidence: readonly EvidenceRecord[] };
