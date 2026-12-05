import { withAuthorityCommit, assertControlPath } from "./authority-fence.js";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LoopError } from "../contracts/domain.js";
import { atomicWriteJson } from "./atomic-json.js";
import { resolveLayout } from "./paths.js";
import { routeAgent } from "./model-routing.js";
import { readCommittedLedger } from "./ledger.js";
import { assertJointReviewPassed, evaluateReviewRound, readReviewRounds, reviewSubjectDigest } from "./review-rounds.js";
import { finalReviewSubject, observeHandoffFreshnessFacts } from "./handoff.js";
import { readProjectPolicy } from "./project-policy.js";
const MEDIUM_DOMAINS = new Set([
    "INTERFACE", "PERSISTENCE", "CONCURRENCY", "ROLLBACK",
]);
const HIGH_DOMAINS = new Set([
    "CONTROL", "SAFETY", "ACTUATOR", "REAL_TIME", "HIL", "REAL_ROBOT", "MODEL_RELEASE",
]);
function findingsPath(layout) {
    return join(layout.loopRoot, "findings.json");
}
function assignmentsPath(layout) {
    return join(layout.loopRoot, "review-assignments.json");
}
function riskPath(layout) {
    return join(layout.loopRoot, "risk.json");
}
function verdictPath(layout) {
    return join(layout.loopRoot, "verdict.json");
}
async function readFindings(layout) {
    try {
        return JSON.parse(await readFile(findingsPath(layout), "utf8"));
    }
    catch (error) {
        if (error.code === "ENOENT") {
            return { schema_version: 1, findings: {} };
        }
        throw error;
    }
}
async function writeFindings(layout, store) {
    await mkdir(layout.loopRoot, { recursive: true });
    await atomicWriteJson(findingsPath(layout), store);
}
async function readAssignments(layout) {
    try {
        return JSON.parse(await readFile(assignmentsPath(layout), "utf8"));
    }
    catch (error) {
        if (error.code === "ENOENT") {
            return { schema_version: 1, assignments: [] };
        }
        throw error;
    }
}
async function writeAssignments(layout, store) {
    await mkdir(layout.loopRoot, { recursive: true });
    await atomicWriteJson(assignmentsPath(layout), store);
}
async function recordRiskLocked(workspace, loopId, risk, source = "verdict") {
    if (risk !== "LOW" && risk !== "MEDIUM" && risk !== "HIGH") {
        throw new LoopError("SCHEMA_INVALID", "Risk must be LOW, MEDIUM, or HIGH.", { risk });
    }
    const layout = resolveLayout(workspace, loopId);
    await mkdir(layout.loopRoot, { recursive: true });
    const store = {
        schema_version: 1,
        risk,
        source,
        classified_at: new Date().toISOString(),
    };
    await atomicWriteJson(riskPath(layout), store);
    return risk;
}
export async function readPersistedRisk(workspace, loopId) {
    try {
        const store = JSON.parse(await readFile(riskPath(resolveLayout(workspace, loopId)), "utf8"));
        if (store.risk === "LOW" || store.risk === "MEDIUM" || store.risk === "HIGH")
            return store.risk;
        return null;
    }
    catch (error) {
        if (error.code === "ENOENT")
            return null;
        throw error;
    }
}
async function recordVerdictLocked(workspace, loopId, verdict) {
    const layout = resolveLayout(workspace, loopId);
    await mkdir(layout.loopRoot, { recursive: true });
    const store = {
        schema_version: 1,
        verdict,
        recorded_at: new Date().toISOString(),
    };
    await atomicWriteJson(verdictPath(layout), store);
    return verdict;
}
export async function readPersistedVerdict(workspace, loopId) {
    try {
        const store = JSON.parse(await readFile(verdictPath(resolveLayout(workspace, loopId)), "utf8"));
        if (store.verdict === undefined || store.verdict === null || typeof store.verdict !== "object")
            return null;
        const kind = store.verdict.kind;
        if (kind !== "PASS" && kind !== "BLOCKED" && kind !== "NON_CONVERGENT")
            return null;
        return store.verdict;
    }
    catch (error) {
        if (error.code === "ENOENT")
            return null;
        throw error;
    }
}
export function classifyRisk(contract) {
    let level = "LOW";
    for (const domain of contract.changedDomains) {
        if (HIGH_DOMAINS.has(domain))
            return "HIGH";
        if (MEDIUM_DOMAINS.has(domain))
            level = "MEDIUM";
    }
    return level;
}
export function requiredReviewGates(risk) {
    switch (risk) {
        case "LOW":
            return ["FINAL_DIFF"];
        case "MEDIUM":
            return ["PLAN", "FINAL_DIFF"];
        case "HIGH":
            return ["PLAN", "CODE", "SAFETY_ENVIRONMENT", "FINAL_DIFF"];
    }
}
function assertIndependentReviewer(request) {
    if (request.reviewerActor.trim() === "") {
        throw new LoopError("AUTHORIZATION_REQUIRED", "An independent reviewer actor is required.");
    }
    if (request.implementerActors.includes(request.reviewerActor)) {
        throw new LoopError("AUTHORIZATION_REQUIRED", "Only a distinct independent reviewer may be admitted for Review.", { reviewer_actor: request.reviewerActor, implementer_actors: request.implementerActors });
    }
}
async function admitReviewerLocked(request) {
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
    const assignment = {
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
            ...store.assignments.filter((entry) => !(entry.gate === assignment.gate && entry.reviewerActor === assignment.reviewerActor)),
            assignment,
        ],
    });
    return assignment;
}
async function recordFindingUpdateLocked(update) {
    const layout = resolveLayout(update.workspace, update.loopId);
    const store = await readFindings(layout);
    const existing = store.findings[update.findingId];
    if (update.status === "VERIFIED") {
        if (update.actorRole === "implementer" || update.actorRole.startsWith("implementer")) {
            throw new LoopError("AUTHORIZATION_REQUIRED", "Only the current independent reviewer can mark a Finding VERIFIED.", { finding_id: update.findingId, actor_role: update.actorRole });
        }
        const assignments = await readAssignments(layout);
        const reviewerActor = update.reviewerActor ?? update.actorRole;
        const current = assignments.assignments.find((entry) => entry.reviewerActor === reviewerActor
            && entry.sourceDigest === update.sourceDigest
            && !entry.implementerActors.includes(reviewerActor));
        if (current === undefined) {
            throw new LoopError("AUTHORIZATION_REQUIRED", "Only the current independent reviewer on the source digest can mark a Finding VERIFIED.", { finding_id: update.findingId, reviewer_actor: reviewerActor, source_digest: update.sourceDigest });
        }
        if (existing === undefined) {
            throw new LoopError("SCHEMA_INVALID", "A Finding must exist before it can be verified.", {
                finding_id: update.findingId,
            });
        }
    }
    const finding = {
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
export async function listFindings(workspace, loopId) {
    const store = await readFindings(resolveLayout(workspace, loopId));
    return Object.values(store.findings).sort((left, right) => left.findingId < right.findingId ? -1 : left.findingId > right.findingId ? 1 : 0);
}
export async function listReviewAssignments(workspace, loopId) {
    return (await readAssignments(resolveLayout(workspace, loopId))).assignments;
}
function budgetsExhausted(budgets) {
    return budgets.attemptsUsed > budgets.attempts
        || budgets.reviewsUsed > budgets.reviews
        || budgets.transitionsUsed > budgets.transitions;
}
export function aggregateVerdict(input) {
    const nonConvergentReasons = [];
    if (input.oscillation)
        nonConvergentReasons.push("Verification results are oscillating.");
    if (input.repeatedSameArea)
        nonConvergentReasons.push("Repeated Findings remain in the same area.");
    if (input.newCriticalAfterFix)
        nonConvergentReasons.push("New Critical Findings appeared after fixes.");
    if (input.alternatingVerification)
        nonConvergentReasons.push("Verification is alternating without convergence.");
    if (budgetsExhausted(input.budgets))
        nonConvergentReasons.push("Attempt, review, or transition budgets are exhausted.");
    if (nonConvergentReasons.length > 0) {
        return { kind: "NON_CONVERGENT", reasons: nonConvergentReasons, checkpointRequired: true };
    }
    const blocked = [];
    const required = requiredReviewGates(input.risk);
    for (const gate of required) {
        if (!input.completedGates.includes(gate)) {
            blocked.push(`Required Review gate ${gate} is unmet.`);
        }
    }
    if (!input.evidenceFresh)
        blocked.push("Evidence is stale relative to the reviewed Source.");
    for (const finding of input.findings) {
        if ((finding.severity === "CRITICAL" || finding.severity === "HIGH")
            && finding.status !== "VERIFIED"
            && finding.status !== "WONT_FIX") {
            blocked.push(`Open ${finding.severity} Finding ${finding.findingId} blocks the verdict.`);
        }
    }
    if (blocked.length > 0)
        return { kind: "BLOCKED", reasons: blocked };
    return { kind: "PASS" };
}
/** Runtime verdict derives authority from immutable rounds and live facts, never caller completed-gate flags. */
async function aggregateJointVerdictLocked(input) {
    try {
        if (!input.reviewGateId)
            throw new LoopError("HARNESS_REQUIRED", "Final integrated joint review gate is required.");
        const layout = resolveLayout(input.workspace, input.loopId);
        const view = await readCommittedLedger(layout);
        const h1 = view.transactions.filter((entry) => entry.kind === "HARNESS").map((entry) => entry.artifact).find((entry) => entry.digest === view.snapshot.current_harness_digest);
        if (!h1)
            throw new LoopError("HARNESS_REQUIRED", "A current execution Harness is required.");
        const observed = await observeHandoffFreshnessFacts(input.workspace, input.loopId);
        if (observed.kind !== "OBSERVED")
            throw new LoopError("HARNESS_DRIFT", observed.reason);
        const policy = await readProjectPolicy(layout);
        const persistedRisk = await readPersistedRisk(input.workspace, input.loopId);
        const risks = [input.risk, policy?.risk_class, persistedRisk];
        const risk = risks.includes("HIGH") ? "HIGH" : risks.includes("MEDIUM") ? "MEDIUM" : "LOW";
        const latestRound = (await readReviewRounds(input.workspace, input.loopId, input.reviewGateId)).at(-1);
        if (latestRound?.gate === "FINAL_INTEGRATED" && latestRound.subject.kind === "DIFF" && latestRound.subject.harnessDigest === h1.digest && latestRound.subject.waveInputDigest === h1.wave_input_digest && evaluateReviewRound(latestRound).kind === "NON_CONVERGENT") {
            const evaluated = evaluateReviewRound(latestRound);
            return { kind: "NON_CONVERGENT", reasons: evaluated.kind === "NON_CONVERGENT" ? evaluated.reasons : [], checkpointRequired: true };
        }
        const subject = finalReviewSubject({ h1, ...observed.facts });
        const final = await assertJointReviewPassed({ workspace: input.workspace, loopId: input.loopId, gateId: input.reviewGateId, gate: "FINAL_INTEGRATED", subjectDigest: reviewSubjectDigest(subject), minimumRisk: risk, acceptance: h1.acceptance, sourceDigest: observed.facts.reviewedTreeDigest, harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, evidenceManifestDigest: observed.facts.evidenceManifestDigest });
        let planPassed = false;
        for (const entry of await readdir(join(layout.loopRoot, "review-rounds"), { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(entry.name))
                continue;
            const round = (await readReviewRounds(input.workspace, input.loopId, entry.name)).at(-1);
            if (round?.gate === "PLAN" && round.subjectDigest === h1.plan_digest && evaluateReviewRound(round).kind === "PASS" && JSON.stringify(round.subject.acceptance) === JSON.stringify(h1.acceptance)) {
                await assertJointReviewPassed({ workspace: input.workspace, loopId: input.loopId, gateId: entry.name, gate: "PLAN", subjectDigest: h1.plan_digest, minimumRisk: risk, acceptance: h1.acceptance });
                planPassed = true;
            }
        }
        if (!planPassed)
            throw new LoopError("HARNESS_REQUIRED", "Current plan lacks a passed joint review.");
        const completedGates = ["PLAN", "FINAL_DIFF", "CODE"];
        if (final.requiredReviewers.some((reviewer) => reviewer.role === "SAFETY_ENVIRONMENT"))
            completedGates.push("SAFETY_ENVIRONMENT");
        return aggregateVerdict({ ...input, risk, completedGates, budgets: { ...input.budgets, attempts: h1.budgets.attempts, reviews: h1.budgets.reviews, transitions: h1.budgets.transitions, reviewsUsed: Math.max(input.budgets.reviewsUsed, final.round) }, evidenceFresh: observed.facts.h1Digest === h1.digest && observed.facts.projectPolicyDigest === h1.project_policy_digest, findings: await listFindings(input.workspace, input.loopId) });
    }
    catch (error) {
        return { kind: "BLOCKED", reasons: [error instanceof Error ? error.message : "Joint review evidence could not be verified."] };
    }
}
export async function recordRisk(workspace, loopId, risk, source = "verdict") {
    return withAuthorityCommit(workspace, loopId, {}, async () => { await assertControlPath(workspace, loopId, riskPath(resolveLayout(workspace, loopId))); return recordRiskLocked(workspace, loopId, risk, source); });
}
export async function recordVerdict(workspace, loopId, verdict) {
    return withAuthorityCommit(workspace, loopId, {}, async () => { await assertControlPath(workspace, loopId, verdictPath(resolveLayout(workspace, loopId))); return recordVerdictLocked(workspace, loopId, verdict); });
}
export async function admitReviewer(request) {
    return withAuthorityCommit(request.workspace, request.loopId, {}, () => admitReviewerLocked(request));
}
export async function recordFindingUpdate(update) {
    return withAuthorityCommit(update.workspace, update.loopId, {}, () => recordFindingUpdateLocked(update));
}
export async function aggregateJointVerdict(input) {
    return withAuthorityCommit(input.workspace, input.loopId, {}, () => aggregateJointVerdictLocked(input));
}
//# sourceMappingURL=review.js.map