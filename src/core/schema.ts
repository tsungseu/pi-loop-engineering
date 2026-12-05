import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOOP_PHASES, LOOP_STATUSES, LoopError } from "../contracts/domain.js";
import validators from "../generated/validators.js";

export type SchemaName =
  | "workflow-spec" | "loop" | "event" | "manifest" | "evidence" | "harness"
  | "wave-input" | "agent-request" | "agent-result" | "agent-bundle"
  | "checkpoint" | "handoff" | "release" | "release-harness" | "validation-environment"
  | "action-envelope" | "preferences" | "project-policy" | "knowledge-proposal"
  | "loop-authorization" | "recap" | "plan-revision" | "source-snapshot" | "analysis-deliverable" | "analysis-workflow" | "analysis-validation" | "analysis-output" | "analysis-find-output" | "analysis-verify-output" | "initialization"
  | "project-knowledge-candidate" | "project-knowledge-review" | "project-knowledge-entry" | "project-knowledge-manifest";

interface WorkflowContract {
  phases: readonly string[];
  statuses: readonly string[];
}

export function validateSchema<T>(name: SchemaName, value: unknown): T {
  const validate = validators[name];
  if (validate === undefined || !validate(value)) {
    throw new LoopError("SCHEMA_INVALID", "Machine contract validation failed.", {
      schema: name,
      errors: validate?.errors ?? [],
    });
  }
  return value as T;
}

function productPath(relativePath: string): string {
  const moduleDirectory = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    resolve(moduleDirectory, "../..", relativePath),
    resolve(moduleDirectory, "../../..", relativePath),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (path === undefined) {
    throw new LoopError("SCHEMA_INVALID", "Product contract was not found.", { path: relativePath });
  }
  return path;
}

function sorted(values: readonly string[]): readonly string[] {
  return [...values].sort();
}

export function assertWorkflowParity(): void {
  const workflow = validateSchema<WorkflowContract>(
    "workflow-spec",
    JSON.parse(readFileSync(productPath("assets/loop-engineering/workflow-spec.json"), "utf8")),
  );
  if (
    JSON.stringify(sorted(workflow.phases)) !== JSON.stringify(sorted(LOOP_PHASES))
    || JSON.stringify(sorted(workflow.statuses)) !== JSON.stringify(sorted(LOOP_STATUSES))
  ) {
    throw new LoopError("SCHEMA_INVALID", "Workflow and TypeScript enums differ.", {
      workflow_phases: workflow.phases,
      workflow_statuses: workflow.statuses,
      typescript_phases: LOOP_PHASES,
      typescript_statuses: LOOP_STATUSES,
    });
  }
  const checkpoint = JSON.parse(readFileSync(productPath("schemas/checkpoint.schema.json"), "utf8"));
  if (JSON.stringify(sorted(checkpoint.properties.phase.enum)) !== JSON.stringify(sorted(LOOP_PHASES))
      || JSON.stringify(sorted(checkpoint.properties.status.enum)) !== JSON.stringify(sorted(LOOP_STATUSES))) {
    throw new LoopError("SCHEMA_INVALID", "Checkpoint schema and TypeScript enums differ.");
  }
  const fixture = { schema_version: 1, loop_id: "parity-check", sequence: 1, source_head_sha: "UNAVAILABLE",
    completed_work_item_ids: [], evidence_ids: [], blocker: null, resume_entry: "Resume from committed state.", digest: "a".repeat(64) };
  for (const phase of LOOP_PHASES) for (const status of LOOP_STATUSES) {
    validateSchema("checkpoint", { ...fixture, phase, status });
  }
  for (const candidate of [{ phase: "UNKNOWN", status: "ACTIVE" }, { phase: "ANALYZING", status: "UNKNOWN" }]) {
    if (validators.checkpoint!({ ...fixture, ...candidate })) throw new LoopError("SCHEMA_INVALID", "Generated checkpoint validator accepts an unknown machine enum.");
  }
}
