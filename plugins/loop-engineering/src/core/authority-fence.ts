import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { LoopError, type Digest, type LoopId } from "../contracts/domain.js";
import type { AuthorizationCapability, LoopAuthorization } from "../contracts/activation.js";
import { acquireLock } from "./lock.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";

// One project fence precedes execution-control, repository, knowledge, proposal/review,
// and ledger locks. Nested callers reuse the held fence; they never acquire it again.
const held = new AsyncLocalStorage<{ workspace: string }>();
export function hasAuthorityFence(workspace: string): boolean { return held.getStore()?.workspace === resolve(workspace); }
export async function withProjectAuthorityFence<T>(workspace: string, action: () => Promise<T>): Promise<T> {
  const canonical = await realpath(resolve(workspace));
  if (held.getStore()) {
    if (held.getStore()!.workspace !== canonical) throw new LoopError("AUTHORIZATION_REQUIRED", "Cross-project nested authority commits are forbidden.");
    return action();
  }
  const target = join(resolveLayout(canonical).stateRoot, "authority-control", "commit");
  await assertDedicatedPath(canonical, target);
  const lease = await acquireLock({ target, ownerId: `authority-${process.pid}`, ttlMs: 120_000 });
  try { return await lease.runExclusive(() => held.run({ workspace: canonical }, action)); }
  finally { await lease.release(); }
}
export interface AuthorityRequirement {
  capability?: AuthorizationCapability;
  implementation?: boolean;
  closeout?: boolean;
  expectedDigest?: Digest;
  expectedRevision?: number;
  expectedScope?: Digest;
  beforeCommit?: () => void | Promise<void>;
}
export async function checkAuthority(workspace: string, loopId: LoopId, requirement: AuthorityRequirement = {}): Promise<LoopAuthorization> {
  const { readLoopAuthority, isOpenLoop } = await import("./activation.js");
  const view = await readLoopAuthority(workspace, loopId);
  const grant = view.authorization;
  const capability = requirement.capability ?? "control_write";
  if (!grant || !grant.capabilities.control_write || !grant.capabilities[capability]) throw new LoopError("AUTHORIZATION_REQUIRED", "Current scoped authority is required for this commit.");
  const { readProjectPolicy } = await import("./project-policy.js");
  const policy = await readProjectPolicy(resolveLayout(workspace));
  if ((grant.source === "PROJECT_POLICY" && (policy?.digest !== grant.source_policy_digest || policy.activation?.allow_implicit_persistence !== true)) || (capability === "proposal" && grant.proposal_source === "PROJECT_POLICY" && (policy?.digest !== grant.proposal_policy_digest || policy.closeout?.propose_knowledge !== true))) throw new LoopError("AUTHORIZATION_REQUIRED", "The project policy revoked this authority.");
  if (!requirement.closeout && (!isOpenLoop(view.snapshot) || ["COMPLETE", "CANCELLED"].includes(view.snapshot.status))) throw new LoopError("AUTHORIZATION_REQUIRED", "Closed Loops permit only authorized closeout and authority reduction.");
  if (requirement.implementation && (grant.task_kind !== "IMPLEMENT" || !grant.capabilities.source_write)) throw new LoopError("AUTHORIZATION_REQUIRED", "This operation requires a fresh explicitly authorized IMPLEMENT Loop.");
  if ((requirement.expectedDigest && grant.digest !== requirement.expectedDigest) || (requirement.expectedRevision && grant.authority_revision !== requirement.expectedRevision) || (requirement.expectedScope && grant.task_scope_digest !== requirement.expectedScope)) throw new LoopError("AUTHORIZATION_REQUIRED", "Authority, scope, or fence changed before the protected commit.");
  return grant;
}
export async function withAuthorityCommit<T>(workspace: string, loopId: LoopId, requirement: AuthorityRequirement, action: () => Promise<T>): Promise<T> {
  const initial = await checkAuthority(workspace, loopId, requirement);
  await requirement.beforeCommit?.();
  return withProjectAuthorityFence(workspace, async () => {
    await checkAuthority(workspace, loopId, { ...requirement, expectedDigest: requirement.expectedDigest ?? initial.digest, expectedRevision: initial.authority_revision, expectedScope: initial.task_scope_digest });
    return action();
  });
}
/** Current-Loop records only. Project policy, preferences, other Loops and arbitrary files are never control writes. */
export async function assertControlPath(workspace: string, loopId: LoopId, target: string): Promise<void> {
  const layout = resolveLayout(workspace, loopId);
  await assertDedicatedPath(workspace, target);
  const closeoutPath = relative(join(layout.stateRoot, "closeouts", loopId), resolve(target)).replaceAll("\\", "/");
  if (/^[a-f0-9]{64}\/(?:recap\.json|recap\.md|failure\.json)$/u.test(closeoutPath)) return;
  const path = relative(layout.loopRoot, resolve(target)).replaceAll("\\", "/");
  const files = new Set(["LOOP.json", "LOOP.md", "events.jsonl", "narrative.json", "handoff.json", "findings.json", "review-assignments.json", "risk.json", "verdict.json"]);
  const directories = new Set([".ledger", "harness", "evidence", "checkpoints", "activity", "closeout", "reviews", "review", "review-rounds", "plan-revisions", "execution-control", "reports", "snapshots", "work-items", "receipts"]);
  if (!files.has(path) && !(directories.has(path.split("/")[0]!) && path.includes("/") && !path.split("/").includes(".."))) throw new LoopError("AUTHORIZATION_REQUIRED", "Control authority does not cover this path.", { path: target });
}
