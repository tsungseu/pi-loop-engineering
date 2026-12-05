import { withAuthorityCommit, assertControlPath } from "./authority-fence.js";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, type Digest, type LoopId } from "../contracts/domain.js";
import { atomicWriteJson } from "./atomic-json.js";
import { resolveLayout, type LoopLayout } from "./paths.js";
import { routeAgent, type RoutingInput } from "./model-routing.js";
import type { ReviewSubject } from "../contracts/review.js";
import type { H1Harness } from "../contracts/harness.js";
import { readCommittedLedger } from "./ledger.js";
import { assertJointReviewPassed, evaluateReviewRound, readReviewRounds, reviewSubjectDigest } from "./review-rounds.js";
import { finalReviewSubject, observeHandoffFreshnessFacts } from "./handoff.js";
import { readProjectPolicy } from "./project-policy.js";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";
export type ReviewGate = "PLAN" | "FINAL_DIFF" | "CODE" | "SAFETY_ENVIRONMENT";
export type FindingStatus = "OPEN" | "FIXED" | "VERIFIED" | "WONT_FIX" | "REOPENED";
export type FindingSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export type ChangedDomain =
  | "LOCAL"
  | "INTERFACE"
  | "PERSISTENCE"
  | "CONCURRENCY"
  | "ROLLBACK"
  | "CONTROL"
  | "SAFETY"
  | "ACTUATOR"
  | "REAL_TIME"
  | "HIL"
  | "REAL_ROBOT"
  | "MODEL_RELEASE";

const MEDIUM_DOMAINS = new Set<ChangedDomain>([
  "INTERFACE", "PERSISTENCE", "CONCURRENCY", "ROLLBACK",
]);
const HIGH_DOMAINS = new Set<ChangedDomain>([
  "CONTROL", "SAFETY", "ACTUATOR", "REAL_TIME", "HIL", "REAL_ROBOT", "MODEL_RELEASE",
]);

export interface RequirementContract {
  objective: string;
  acceptance: readonly string[];
  outOfScope: readonly string[];
  safetyInvariants: readonly string[];
  changedDomains: readonly ChangedDomain[];
}

export interface ReviewerRequest {
  routing?: Omit<RoutingInput, "role">;
  workspace: string;
  loopId: LoopId;
  gate: ReviewGate;
  reviewerActor: string;
  implementerActors: readonly string[];
  baseSha: string;
  headSha: string;
  sourceDigest: Digest;
  diffCoordinates: readonly string[];
  subject?: ReviewSubject;
  acceptance: readonly string[];
  verificationEvidenceIds: readonly string[];
  privateOutputRoot: string;
}

export interface ReviewAssignment {
  modelRouting: ReturnType<typeof routeAgent>;
  loopId: LoopId;
  gate: ReviewGate;
  reviewerActor: string;
  implementerActors: readonly string[];
  baseSha: string;
  headSha: string;
  sourceDigest: Digest;
  diffCoordinates: readonly string[];
  subject?: ReviewSubject;
  acceptance: readonly string[];
  verificationEvidenceIds: readonly string[];
  privateOutputRoot: string;
  readOnlySource: true;
  requiresWorktreeForMutatingCommands: true;
}

export interface FindingUpdate {
  workspace: string;
  loopId: LoopId;
  findingId: string;
  actorRole: string;
  status: FindingStatus;
  sourceDigest: Digest;
  area?: string;
  severity?: FindingSeverity;
  reviewerActor?: string;
}

export interface Finding {
  findingId: string;
  status: FindingStatus;
  severity: FindingSeverity;
  area: string;
  sourceDigest: Digest;
  updatedBy: string;
  updatedAt: string;
}

export interface FindingSummary {
  findingId: string;
  status: FindingStatus;
  severity: FindingSeverity;
  area: string;
  sourceDigest: Digest;
}

export interface VerdictBudgets {
  attemptsUsed: number;
  attempts: number;
  reviewsUsed: number;
  reviews: number;
  transitionsUsed: number;
  transitions: number;
}

export interface VerdictInput {
  workspace: string;
  loopId: LoopId;
  risk: RiskLevel;
  completedGates: readonly ReviewGate[];
  findings: readonly FindingSummary[];
  evidenceFresh: boolean;
  oscillation: boolean;
  budgets: VerdictBudgets;
  repeatedSameArea?: boolean;
  newCriticalAfterFix?: boolean;
  alternatingVerification?: boolean;
}

export type ReviewVerdict =
  | { kind: "PASS" }
  | { kind: "BLOCKED"; reasons: readonly string[] }
  | { kind: "NON_CONVERGENT"; reasons: readonly string[]; checkpointRequired: true };

interface FindingStore {
  schema_version: 1;
  findings: Record<string, Finding>;
}

interface AssignmentStore {
  schema_version: 1;
  assignments: readonly ReviewAssignment[];
}

function findingsPath(layout: LoopLayout): string {
  return join(layout.loopRoot, "findings.json");
}

function assignmentsPath(layout: LoopLayout): string {
  return join(layout.loopRoot, "review-assignments.json");
}

function riskPath(layout: LoopLayout): string {
  return join(layout.loopRoot, "risk.json");
}

function verdictPath(layout: LoopLayout): string {
  return join(layout.loopRoot, "verdict.json");
}

interface RiskStore {
  schema_version: 1;
  risk: RiskLevel;
  source: "verdict" | "contract";
  classified_at: string;
}

interface VerdictStore {
  schema_version: 1;
  verdict: ReviewVerdict;
  recorded_at: string;
}

async function readFindings(layout: LoopLayout): Promise<FindingStore> {
  try {
    return JSON.parse(await readFile(findingsPath(layout), "utf8")) as FindingStore;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schema_version: 1, findings: {} };
    }
    throw error;
  }
}

async function writeFindings(layout: LoopLayout, store: FindingStore): Promise<void> {
  await mkdir(layout.loopRoot, { recursive: true });
  await atomicWriteJson(findingsPath(layout), store);
}

async function readAssignments(layout: LoopLayout): Promise<AssignmentStore> {
  try {
    return JSON.parse(await readFile(assignmentsPath(layout), "utf8")) as AssignmentStore;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schema_version: 1, assignments: [] };
    }
    throw error;
  }
}

async function writeAssignments(layout: LoopLayout, store: AssignmentStore): Promise<void> {
  await mkdir(layout.loopRoot, { recursive: true });
  await atomicWriteJson(assignmentsPath(layout), store);
}

async function recordRiskLocked(
  workspace: string,
  loopId: LoopId,
  risk: RiskLevel,
  source: RiskStore["source"] = "verdict",
): Promise<RiskLevel> {
  if (risk !== "LOW" && risk !== "MEDIUM" && risk !== "HIGH") {
    throw new LoopError("SCHEMA_INVALID", "Risk must be LOW, MEDIUM, or HIGH.", { risk });
  }
  const layout = resolveLayout(workspace, loopId);
  await mkdir(layout.loopRoot, { recursive: true });
  const store: RiskStore = {
    schema_version: 1,
    risk,
    source,
    classified_at: new Date().toISOString(),
  };
  await atomicWriteJson(riskPath(layout), store);
  return risk;
}

export async function readPersistedRisk(workspace: string, loopId: LoopId): Promise<RiskLevel | null> {
  try {
    const store = JSON.parse(await readFile(riskPath(resolveLayout(workspace, loopId)), "utf8")) as Partial<RiskStore>;
    if (store.risk === "LOW" || store.risk === "MEDIUM" || store.risk === "HIGH") return store.risk;
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function recordVerdictLocked(
  workspace: string,
  loopId: LoopId,
  verdict: ReviewVerdict,
): Promise<ReviewVerdict> {
  const layout = resolveLayout(workspace, loopId);
  await mkdir(layout.loopRoot, { recursive: true });
  const store: VerdictStore = {
    schema_version: 1,
    verdict,
    recorded_at: new Date().toISOString(),
  };
  await atomicWriteJson(verdictPath(layout), store);
  return verdict;
}

export async function readPersistedVerdict(
  workspace: string,
  loopId: LoopId,
): Promise<ReviewVerdict | null> {
  try {
    const store = JSON.parse(await readFile(verdictPath(resolveLayout(workspace, loopId)), "utf8")) as Partial<VerdictStore>;
    if (store.verdict === undefined || store.verdict === null || typeof store.verdict !== "object") return null;
    const kind = (store.verdict as { kind?: string }).kind;
    if (kind !== "PASS" && kind !== "BLOCKED" && kind !== "NON_CONVERGENT") return null;
    return store.verdict as ReviewVerdict;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function classifyRisk(contract: RequirementContract): RiskLevel {
  let level: RiskLevel = "LOW";
  for (const domain of contract.changedDomains) {
    if (HIGH_DOMAINS.has(domain)) return "HIGH";
    if (MEDIUM_DOMAINS.has(domain)) level = "MEDIUM";
  }
  return level;
}

export function requiredReviewGates(risk: RiskLevel): readonly ReviewGate[] {
  switch (risk) {
    case "LOW":
      return ["FINAL_DIFF"];
    case "MEDIUM":
      return ["PLAN", "FINAL_DIFF"];
    case "HIGH":
      return ["PLAN", "CODE", "SAFETY_ENVIRONMENT", "FINAL_DIFF"];
  }
}

function assertIndependentReviewer(request: ReviewerRequest): void {
  if (request.reviewerActor.trim() === "") {
    throw new LoopError("AUTHORIZATION_REQUIRED", "An independent reviewer actor is required.");
  }
  if (request.implementerActors.includes(request.reviewerActor)) {
    throw new LoopError(
      "AUTHORIZATION_REQUIRED",
      "Only a distinct independent reviewer may be admitted for Review.",
      { reviewer_actor: request.reviewerActor, implementer_actors: request.implementerActors },
    );
  }
}

async function admitReviewerLocked(request: ReviewerRequest): Promise<ReviewAssignment> {
  assertIndependentReviewer(request);
  if (request.acceptance.length === 0) {
    throw new LoopError("SCHEMA_INVALID", "Reviewer input must include acceptance criteria.");
  }
  if (request.gate === "PLAN" && (request.subject?.kind !== "PLAN" || request.subject.text.trim() === "" || reviewSubjectDigest(request.subject) !== request.sourceDigest)) {
    throw new LoopError("SCHEMA_INVALID", "PLAN admission requires typed immutable plan text bound to its digest.");
  }
  if (request.gate !== "PLAN" && request.diffCoordinates.length === 0) {
    throw new LoopError("SCHEMA_INVALID", "Reviewer input must include Diff coordinates.");
  }
  if (request.privateOutputRoot.trim() === "") {
    throw new LoopError("SCHEMA_INVALID", "Reviewer private output root is required.");
  }
  const assignment: ReviewAssignment = {
    modelRouting: routeAgent({ ...request.routing, role: request.gate === "SAFETY_ENVIRONMENT" ? "safety-reviewer" : "reviewer" }),
    loopId: request.loopId,
    gate: request.gate,
    reviewerActor: request.reviewerActor,
    implementerActors: [...request.implementerActors],
    baseSha: request.baseSha,
    headSha: request.headSha,
    sourceDigest: request.sourceDigest,
    diffCoordinates: [...request.diffCoordinates],
    ...(request.subject ? { subject: request.subject } : {}),
    acceptance: [...request.acceptance],
    verificationEvidenceIds: [...request.verificationEvidenceIds],
    privateOutputRoot: request.privateOutputRoot,
    readOnlySource: true,
    requiresWorktreeForMutatingCommands: true,
  };
  const layout = resolveLayout(request.workspace, request.loopId);
  const store = await readAssignments(layout);
  await writeAssignments(layout, {
    schema_version: 1,
    assignments: [
      ...store.assignments.filter((entry) => !(
        entry.gate === assignment.gate && entry.reviewerActor === assignment.reviewerActor
      )),
      assignment,
    ],
  });
  return assignment;
}

async function recordFindingUpdateLocked(update: FindingUpdate): Promise<Finding> {
  const layout = resolveLayout(update.workspace, update.loopId);
  const store = await readFindings(layout);
  const existing = store.findings[update.findingId];

  if (update.status === "VERIFIED") {
    if (update.actorRole === "implementer" || update.actorRole.startsWith("implementer")) {
      throw new LoopError(
        "AUTHORIZATION_REQUIRED",
        "Only the current independent reviewer can mark a Finding VERIFIED.",
        { finding_id: update.findingId, actor_role: update.actorRole },
      );
    }
    const assignments = await readAssignments(layout);
    const reviewerActor = update.reviewerActor ?? update.actorRole;
    const current = assignments.assignments.find((entry) =>
      entry.reviewerActor === reviewerActor
      && entry.sourceDigest === update.sourceDigest
      && !entry.implementerActors.includes(reviewerActor));
    if (current === undefined) {
      throw new LoopError(
        "AUTHORIZATION_REQUIRED",
        "Only the current independent reviewer on the source digest can mark a Finding VERIFIED.",
        { finding_id: update.findingId, reviewer_actor: reviewerActor, source_digest: update.sourceDigest },
      );
    }
    if (existing === undefined) {
      throw new LoopError("SCHEMA_INVALID", "A Finding must exist before it can be verified.", {
        finding_id: update.findingId,
      });
    }
  }

  const finding: Finding = {
    findingId: update.findingId,
    status: update.status,
    severity: update.severity ?? existing?.severity ?? "MEDIUM",
    area: update.area ?? existing?.area ?? "unspecified",
    sourceDigest: update.sourceDigest,
    updatedBy: update.actorRole,
    updatedAt: new Date().toISOString(),
  };
  store.findings[update.findingId] = finding;
  await writeFindings(layout, store);
  return finding;
}

export async function listFindings(workspace: string, loopId: LoopId): Promise<readonly Finding[]> {
  const store = await readFindings(resolveLayout(workspace, loopId));
  return Object.values(store.findings).sort((left, right) =>
    left.findingId < right.findingId ? -1 : left.findingId > right.findingId ? 1 : 0);
}

export async function listReviewAssignments(
  workspace: string,
  loopId: LoopId,
): Promise<readonly ReviewAssignment[]> {
  return (await readAssignments(resolveLayout(workspace, loopId))).assignments;
}

function budgetsExhausted(budgets: VerdictBudgets): boolean {
  return budgets.attemptsUsed > budgets.attempts
    || budgets.reviewsUsed > budgets.reviews
    || budgets.transitionsUsed > budgets.transitions;
}

export function aggregateVerdict(input: VerdictInput): ReviewVerdict {
  const nonConvergentReasons: string[] = [];
  if (input.oscillation) nonConvergentReasons.push("Verification results are oscillating.");
  if (input.repeatedSameArea) nonConvergentReasons.push("Repeated Findings remain in the same area.");
  if (input.newCriticalAfterFix) nonConvergentReasons.push("New Critical Findings appeared after fixes.");
  if (input.alternatingVerification) nonConvergentReasons.push("Verification is alternating without convergence.");
  if (budgetsExhausted(input.budgets)) nonConvergentReasons.push("Attempt, review, or transition budgets are exhausted.");
  if (nonConvergentReasons.length > 0) {
    return { kind: "NON_CONVERGENT", reasons: nonConvergentReasons, checkpointRequired: true };
  }

  const blocked: string[] = [];
  const required = requiredReviewGates(input.risk);
  for (const gate of required) {
    if (!input.completedGates.includes(gate)) {
      blocked.push(`Required Review gate ${gate} is unmet.`);
    }
  }
  if (!input.evidenceFresh) blocked.push("Evidence is stale relative to the reviewed Source.");
  for (const finding of input.findings) {
    if (
      (finding.severity === "CRITICAL" || finding.severity === "HIGH")
      && finding.status !== "VERIFIED"
      && finding.status !== "WONT_FIX"
    ) {
      blocked.push(`Open ${finding.severity} Finding ${finding.findingId} blocks the verdict.`);
    }
  }
  if (blocked.length > 0) return { kind: "BLOCKED", reasons: blocked };
  return { kind: "PASS" };
}

/** Runtime verdict derives authority from immutable rounds and live facts, never caller completed-gate flags. */
async function aggregateJointVerdictLocked(input: VerdictInput & { reviewGateId?: string }): Promise<ReviewVerdict> {
  try {
    if (!input.reviewGateId) throw new LoopError("HARNESS_REQUIRED", "Final integrated joint review gate is required.");
    const layout = resolveLayout(input.workspace, input.loopId);
    const view = await readCommittedLedger(layout);
    const h1 = view.transactions.filter((entry) => entry.kind === "HARNESS").map((entry) => entry.artifact as H1Harness).find((entry) => entry.digest === view.snapshot.current_harness_digest);
    if (!h1) throw new LoopError("HARNESS_REQUIRED", "A current execution Harness is required.");
    const observed = await observeHandoffFreshnessFacts(input.workspace, input.loopId);
    if (observed.kind !== "OBSERVED") throw new LoopError("HARNESS_DRIFT", observed.reason);
    const policy = await readProjectPolicy(layout);
    const persistedRisk = await readPersistedRisk(input.workspace, input.loopId);
    const risks = [input.risk, policy?.risk_class, persistedRisk];
    const risk: RiskLevel = risks.includes("HIGH") ? "HIGH" : risks.includes("MEDIUM") ? "MEDIUM" : "LOW";
    const latestRound = (await readReviewRounds(input.workspace, input.loopId, input.reviewGateId)).at(-1);
    if (latestRound?.gate === "FINAL_INTEGRATED" && latestRound.subject.kind === "DIFF" && latestRound.subject.harnessDigest === h1.digest && latestRound.subject.waveInputDigest === h1.wave_input_digest && evaluateReviewRound(latestRound).kind === "NON_CONVERGENT") {
      const evaluated = evaluateReviewRound(latestRound);
      return { kind: "NON_CONVERGENT", reasons: evaluated.kind === "NON_CONVERGENT" ? evaluated.reasons : [], checkpointRequired: true };
    }
    const subject = finalReviewSubject({ h1, ...observed.facts });
    const final = await assertJointReviewPassed({ workspace: input.workspace, loopId: input.loopId, gateId: input.reviewGateId, gate: "FINAL_INTEGRATED", subjectDigest: reviewSubjectDigest(subject), minimumRisk: risk, acceptance: h1.acceptance, sourceDigest: observed.facts.reviewedTreeDigest, harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, evidenceManifestDigest: observed.facts.evidenceManifestDigest });
    let planPassed = false;
    for (const entry of await readdir(join(layout.loopRoot, "review-rounds"), { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(entry.name)) continue;
      const round = (await readReviewRounds(input.workspace, input.loopId, entry.name)).at(-1);
      if (round?.gate === "PLAN" && round.subjectDigest === h1.plan_digest && evaluateReviewRound(round).kind === "PASS" && JSON.stringify(round.subject.acceptance) === JSON.stringify(h1.acceptance)) {
        await assertJointReviewPassed({ workspace: input.workspace, loopId: input.loopId, gateId: entry.name, gate: "PLAN", subjectDigest: h1.plan_digest, minimumRisk: risk, acceptance: h1.acceptance });
        planPassed = true;
      }
    }
    if (!planPassed) throw new LoopError("HARNESS_REQUIRED", "Current plan lacks a passed joint review.");
    const completedGates: ReviewGate[] = ["PLAN", "FINAL_DIFF", "CODE"];
    if (final.requiredReviewers.some((reviewer) => reviewer.role === "SAFETY_ENVIRONMENT")) completedGates.push("SAFETY_ENVIRONMENT");
    return aggregateVerdict({ ...input, risk, completedGates, budgets: { ...input.budgets, attempts: h1.budgets.attempts, reviews: h1.budgets.reviews, transitions: h1.budgets.transitions, reviewsUsed: Math.max(input.budgets.reviewsUsed, final.round) }, evidenceFresh: observed.facts.h1Digest === h1.digest && observed.facts.projectPolicyDigest === h1.project_policy_digest, findings: await listFindings(input.workspace, input.loopId) });
  } catch (error) {
    return { kind: "BLOCKED", reasons: [error instanceof Error ? error.message : "Joint review evidence could not be verified."] };
  }
}

export async function recordRisk(workspace: string, loopId: LoopId, risk: RiskLevel, source: RiskStore["source"] = "verdict"): Promise<RiskLevel> {
  return withAuthorityCommit(workspace, loopId, {}, async () => { await assertControlPath(workspace, loopId, riskPath(resolveLayout(workspace, loopId))); return recordRiskLocked(workspace, loopId, risk, source); });
}
export async function recordVerdict(workspace: string, loopId: LoopId, verdict: ReviewVerdict): Promise<ReviewVerdict> {
  return withAuthorityCommit(workspace, loopId, {}, async () => { await assertControlPath(workspace, loopId, verdictPath(resolveLayout(workspace, loopId))); return recordVerdictLocked(workspace, loopId, verdict); });
}
export async function admitReviewer(request: ReviewerRequest): Promise<ReviewAssignment> {
  return withAuthorityCommit(request.workspace, request.loopId, {}, () => admitReviewerLocked(request));
}
export async function recordFindingUpdate(update: FindingUpdate): Promise<Finding> {
  return withAuthorityCommit(update.workspace, update.loopId, {}, () => recordFindingUpdateLocked(update));
}
export async function aggregateJointVerdict(input: VerdictInput & { reviewGateId?: string }): Promise<ReviewVerdict> {
  return withAuthorityCommit(input.workspace, input.loopId, {}, () => aggregateJointVerdictLocked(input));
}
