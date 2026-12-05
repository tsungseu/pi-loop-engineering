import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { acquireLock } from "./lock.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { withPlanRevisionControl, planReviewScope } from "./plan-revision.js";
import { assertCurrentLoopAuthority } from "./activation.js";
import { validateAnalysisCoverage, validateAnalysisSourceRefs } from "./analysis-packet.js";
import { assertAnalysisScopeCoverage, resolveAnalysisReviewPolicy } from "./analysis-review-policy.js";
export function reviewSubjectDigest(subject) {
    return subject.kind === "PLAN" ? sha256Hex(Buffer.from(subject.text, "utf8")) : sha256Hex(canonicalJsonBytes(subject));
}
export function requiredJointReviewRoles(risk) {
    return risk === "HIGH" ? ["CORRECTNESS_FEASIBILITY", "CONSTRAINTS_EVIDENCE", "SAFETY_ENVIRONMENT"] : ["CORRECTNESS_FEASIBILITY", "CONSTRAINTS_EVIDENCE"];
}
function compact(input) {
    return input.gate === "FINAL_DELIVERABLE" && input.subject.kind === "DELIVERABLE" && input.subject.analysisPolicy?.depth === "COMPACT";
}
function rolesFor(input) {
    return compact(input) ? ["CORRECTNESS_CONSTRAINTS"] : requiredJointReviewRoles(input.risk);
}
function permitsEscalation(previous, input) {
    return compact(previous) && input.subject.kind === "DELIVERABLE" && input.subject.analysisPolicy?.depth === "FULL"
        && previous.subject.kind === "DELIVERABLE" && input.subject.analysisPolicy.revision === previous.subject.analysisPolicy.revision + 1
        && input.subject.analysisPolicy.supersedes_digest === previous.subject.deliverableDigest
        && ["LOW", "MEDIUM", "HIGH"].indexOf(input.risk) >= ["LOW", "MEDIUM", "HIGH"].indexOf(previous.risk)
        && JSON.stringify(previous.implementerActors) === JSON.stringify(input.implementerActors);
}
function invalid(message) { throw new LoopError("SCHEMA_INVALID", message); }
function validateInput(input) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(input.loopId))
        invalid("Review Loop ID is invalid.");
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(input.gateId))
        invalid("Review gate ID is invalid.");
    if (!["PLAN", "BATCH", "FINAL_INTEGRATED", "FINAL_DELIVERABLE"].includes(input.gate))
        invalid("Review gate is invalid.");
    if (!["LOW", "MEDIUM", "HIGH"].includes(input.risk))
        invalid("Review risk is invalid.");
    if (!input.subject || !["PLAN", "DIFF", "DELIVERABLE"].includes(input.subject.kind))
        invalid("A typed PLAN, DIFF or DELIVERABLE subject is required.");
    if ((input.gate === "PLAN") !== (input.subject.kind === "PLAN"))
        invalid("Review gate and subject kind disagree.");
    if ((input.gate === "FINAL_DELIVERABLE") !== (input.subject.kind === "DELIVERABLE"))
        invalid("Review gate and subject kind disagree.");
    if (!Array.isArray(input.subject.acceptance) || input.subject.acceptance.length === 0 || input.subject.acceptance.some((value) => typeof value !== "string" || value.trim() === ""))
        invalid("Review subject acceptance criteria are required.");
    if (input.subject.kind === "PLAN" && (typeof input.subject.text !== "string" || input.subject.text.trim() === ""))
        invalid("PLAN review requires immutable plan text.");
    if (input.subject.kind === "DELIVERABLE" && [input.subject.snapshotDigest, input.subject.authorizationDigest, input.subject.taskScopeDigest, input.subject.deliverableDigest].some(value => !/^[a-f0-9]{64}$/u.test(value)))
        invalid("DELIVERABLE review requires snapshot, authorization, task scope and captured output digests.");
    if (input.subject.kind === "DIFF" && (!/^[a-f0-9]{64}$/u.test(input.subject.sourceDigest) || !/^[a-f0-9]{64}$/u.test(input.subject.harnessDigest) || !/^[a-f0-9]{64}$/u.test(input.subject.waveInputDigest) || !input.subject.baseSha || !input.subject.headSha || !Array.isArray(input.subject.coordinates) || input.subject.coordinates.length === 0))
        invalid("DIFF review requires source digest and Diff coordinates.");
    if (input.gate === "BATCH" && (input.subject.kind !== "DIFF" || !/^[a-f0-9]{64}$/u.test(input.subject.bundleDigest ?? "") || typeof input.subject.batchId !== "string" || input.subject.batchId.trim() === "" || input.subject.batchId !== input.subject.batchId.trim()))
        invalid("BATCH review requires immutable bundle digest and stable batchId.");
    if (!Array.isArray(input.implementerActors) || input.implementerActors.length === 0 || input.implementerActors.some((actor) => typeof actor !== "string" || actor.trim() === "" || actor !== actor.trim()))
        invalid("Review authors/implementers must be identified.");
    if (!Array.isArray(input.requiredReviewers) || !Array.isArray(input.responses))
        invalid("Required reviewers and responses must be arrays.");
    if (input.subject.kind === "DELIVERABLE" && input.subject.analysisPolicy) {
        const policy = input.subject.analysisPolicy;
        if (policy.depth === "COMPACT" && resolveAnalysisReviewPolicy({ taskKind: "REVIEW", requested: policy.inputs, projectRisk: policy.risk }).depth !== "COMPACT")
            invalid("COMPACT review policy lacks explicit eligibility facts.");
        if (!["COMPACT", "FULL"].includes(policy.depth) || !Number.isInteger(policy.revision) || policy.revision < 1
            || ["LOW", "MEDIUM", "HIGH"].indexOf(input.risk) < ["LOW", "MEDIUM", "HIGH"].indexOf(policy.risk)
            || compact(input) && input.risk !== "LOW"
            || !Array.isArray(input.subject.findingIds) || new Set(input.subject.findingIds).size !== input.subject.findingIds.length
            || !Array.isArray(input.subject.scope) || input.subject.scope.length === 0)
            invalid("Malformed analysis review policy or finding/scope binding.");
    }
    const actors = new Set();
    const roles = new Set();
    for (const reviewer of input.requiredReviewers) {
        if (typeof reviewer.actor !== "string" || reviewer.actor.trim() === "" || reviewer.actor !== reviewer.actor.trim() || actors.has(reviewer.actor) || input.implementerActors.includes(reviewer.actor))
            invalid("Joint review requires distinct independent reviewer actors; self approval is forbidden.");
        if (![...requiredJointReviewRoles("HIGH"), "CORRECTNESS_CONSTRAINTS"].includes(reviewer.role) || roles.has(reviewer.role))
            invalid("Joint review roles must be distinct and recognized.");
        actors.add(reviewer.actor);
        roles.add(reviewer.role);
    }
    if (rolesFor(input).some((role) => !roles.has(role)) || roles.has("CORRECTNESS_CONSTRAINTS") && (!compact(input) || roles.size !== 1))
        invalid("Joint review requires all independent roles for the risk level.");
    for (const response of input.responses) {
        if (!input.requiredReviewers.some((reviewer) => reviewer.actor === response.actor && reviewer.role === response.role))
            invalid("Response actor and role must match a required reviewer.");
        if (!["APPROVE", "REVISE", "REJECT", "TIMEOUT"].includes(response.verdict) || !Array.isArray(response.findings) || !Array.isArray(response.evidenceIds))
            invalid("Malformed reviewer response.");
        if (compact(input) && input.subject.kind === "DELIVERABLE" && response.verdict !== "TIMEOUT") {
            const subject = input.subject;
            const checks = response.findingChecks;
            if (!Array.isArray(checks) || checks.length !== input.subject.findingIds.length || new Set(checks.map(check => check.findingId)).size !== checks.length
                || checks.some(check => !subject.findingIds.includes(check.findingId) || !["SUPPORTED", "REFUTED", "INSUFFICIENT"].includes(check.outcome)
                    || typeof check.reason !== "string" || !check.reason.trim() || !Array.isArray(check.evidence) || !check.evidence.length || check.evidence.some((value) => typeof value !== "string" || !value.trim())))
                invalid("COMPACT review requires one structured check per report finding.");
            assertAnalysisScopeCoverage(response.scopeCoverage, input.subject.scope);
            if (!input.subject.sourcePacket || validateAnalysisCoverage(input.subject.sourcePacket, response.sourceCoverage)
                || response.sourceCoverage?.conclusion !== "COMPLETE"
                || checks.some(check => validateAnalysisSourceRefs(subject.sourcePacket, check.sourceRefs, response.sourceCoverage)))
                invalid("COMPACT review requires complete byte-bound source coverage and finding references.");
            if (checks.some(check => check.outcome === "REFUTED") && response.verdict !== "REVISE")
                invalid("A refuted report claim requires REVISE; adjudication cannot silently rewrite the report.");
            if (response.escalation && (response.verdict !== "REVISE" || !response.escalation.reason.trim() || !["MEDIUM", "HIGH"].includes(response.escalation.risk) || typeof response.escalation.evidenceConflict !== "boolean"))
                invalid("A COMPACT escalation requires REVISE and an explicit risk reason.");
        }
    }
}
export function evaluateReviewRound(round) {
    validateInput(round);
    const { digest, ...content } = round;
    if (sha256Hex(canonicalJsonBytes(content)) !== digest || reviewSubjectDigest(round.subject) !== round.subjectDigest || ![1, 2].includes(round.round))
        invalid("Review receipt digest is invalid.");
    const reasons = [];
    for (const reviewer of round.requiredReviewers) {
        const responses = round.responses.filter((response) => response.actor === reviewer.actor && response.role === reviewer.role);
        if (responses.length !== 1) {
            reasons.push(`Reviewer ${reviewer.actor} has missing or conflicting responses.`);
            continue;
        }
        const response = responses[0];
        if (response.subjectDigest !== round.subjectDigest)
            reasons.push(`Reviewer ${reviewer.actor} reviewed a stale subject.`);
        if (response.verdict !== "APPROVE")
            reasons.push(`Reviewer ${reviewer.actor} returned ${response.verdict}.`);
        if (response.findingChecks?.some(check => check.outcome !== "SUPPORTED"))
            reasons.push(`Reviewer ${reviewer.actor} did not support every report claim.`);
        if (response.escalation)
            reasons.push(`Reviewer ${reviewer.actor} requires FULL analysis: ${response.escalation.reason}`);
        if (response.findings.length > 0)
            reasons.push(`Reviewer ${reviewer.actor} has unresolved findings.`);
    }
    return reasons.length === 0 ? { kind: "PASS", roundDigest: round.digest } : { kind: round.round === 2 ? "NON_CONVERGENT" : "BLOCKED", reasons };
}
/** Pure session-only review: no workspace, filesystem, or ledger access. */
export function createSessionReviewRound(input, previous = []) {
    validateInput(input);
    if (previous.length >= 2)
        throw new LoopError("AUTHORIZATION_REQUIRED", "The review gate exhausted its two rounds.");
    for (const [index, round] of previous.entries()) {
        evaluateReviewRound(round);
        if (round.round !== index + 1 || round.loopId !== input.loopId || round.gateId !== input.gateId || round.gate !== input.gate || round.previousRoundDigest !== (previous[index - 1]?.digest ?? null))
            invalid("Review round chain does not match this gate.");
        if (!permitsEscalation(round, input) && (round.risk !== input.risk || JSON.stringify(round.requiredReviewers) !== JSON.stringify(input.requiredReviewers) || JSON.stringify(round.implementerActors) !== JSON.stringify(input.implementerActors)))
            invalid("Review roster and risk cannot change within a gate.");
        if (evaluateReviewRound(round).kind === "PASS")
            throw new LoopError("AUTHORIZATION_REQUIRED", "A passed review gate is immutable; a changed subject requires a new gate.");
    }
    const content = { ...structuredClone(input), schema_version: 1, round: (previous.length + 1), subjectDigest: reviewSubjectDigest(input.subject), previousRoundDigest: previous.at(-1)?.digest ?? null, recordedAt: new Date().toISOString() };
    return { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
}
function gateRoot(workspace, loopId, gateId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(gateId))
        invalid("Review gate ID is invalid.");
    return join(resolveLayout(workspace, loopId).loopRoot, "review-rounds", gateId);
}
export async function readReviewRounds(workspace, loopId, gateId) {
    const root = gateRoot(workspace, loopId, gateId);
    await assertDedicatedPath(workspace, root);
    let names;
    try {
        names = (await readdir(root)).filter((name) => /^round-.*\.json$/u.test(name)).sort();
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
    if (names.length > 2)
        invalid("Review gate exceeds its round budget.");
    const rounds = [];
    for (const [index, name] of names.entries()) {
        if (name !== `round-${index + 1}.json`)
            invalid("Review receipt chain has missing or unexpected rounds.");
        await assertDedicatedPath(workspace, join(root, name));
        const round = JSON.parse(await readFile(join(root, name), "utf8"));
        evaluateReviewRound(round);
        await verifyPersistentResponses(round, root);
        if (round.loopId !== loopId || round.gateId !== gateId || round.round !== index + 1 || round.previousRoundDigest !== (rounds.at(-1)?.digest ?? null))
            invalid("Review receipt chain identity is invalid.");
        if (rounds[0] && (round.gate !== rounds[0].gate || !permitsEscalation(rounds[0], round) && (round.risk !== rounds[0].risk || JSON.stringify(round.requiredReviewers) !== JSON.stringify(rounds[0].requiredReviewers) || JSON.stringify(round.implementerActors) !== JSON.stringify(rounds[0].implementerActors)) || evaluateReviewRound(rounds[0]).kind === "PASS"))
            invalid("Review receipt policy changed or a passed gate was reopened.");
        rounds.push(round);
    }
    return rounds;
}
async function recordReviewRoundLocked(input) {
    const { workspace, ...review } = input;
    validateInput(review);
    const root = gateRoot(workspace, input.loopId, input.gateId);
    const view = await assertCurrentLoopAuthority(workspace, input.loopId);
    if (!view.authorization)
        throw new LoopError("AUTHORIZATION_REQUIRED", "Persistent review requires existing Loop authority.");
    if (["HANDOFF_READY", "CANCELLED"].includes(view.snapshot.phase) || ["COMPLETE", "CANCELLED", "NON_CONVERGENT"].includes(view.snapshot.status))
        throw new LoopError("AUTHORIZATION_REQUIRED", "Closed Loops cannot receive new reviews.");
    if ((input.gate === "BATCH" || input.gate === "FINAL_INTEGRATED") && view.authorization.task_kind !== "IMPLEMENT")
        throw new LoopError("AUTHORIZATION_REQUIRED", "Implementation review requires an IMPLEMENT task.");
    if (input.subject.kind === "DELIVERABLE" && (view.authorization.task_kind === "IMPLEMENT" || view.snapshot.phase !== "REVIEWING" || input.subject.authorizationDigest !== view.authorization.digest || input.subject.taskScopeDigest !== view.authorization.task_scope_digest))
        throw new LoopError("AUTHORIZATION_REQUIRED", "Deliverable review requires the current PLAN/REVIEW task and authorization in REVIEWING.");
    if (input.subject.kind === "DELIVERABLE") {
        const { assertAnalysisDeliverableCurrent, analysisReviewSubject } = await import("./analysis-deliverable.js");
        const deliverable = await assertAnalysisDeliverableCurrent(workspace, input.loopId, input.subject.deliverableDigest);
        if (reviewSubjectDigest(analysisReviewSubject(deliverable)) !== reviewSubjectDigest(input.subject))
            throw new LoopError("HARNESS_DRIFT", "Deliverable review subject differs from the current captured output.");
    }
    await assertDedicatedPath(workspace, root);
    await mkdir(root, { recursive: true });
    const lease = await acquireLock({ target: join(root, "review"), ownerId: `review-${process.pid}`, ttlMs: 30_000 });
    try {
        return await lease.runExclusive(async () => {
            await assertCurrentLoopAuthority(workspace, input.loopId);
            const previous = await readReviewRounds(workspace, input.loopId, input.gateId);
            createSessionReviewRound(review, previous);
            const sessions = new Set();
            const raws = [];
            for (const response of review.responses) {
                const raw = await readResponseReceipt(response);
                if (sessions.has(response.receipt.sessionId))
                    invalid("Independent reviewers must use distinct sessions.");
                sessions.add(response.receipt.sessionId);
                raws.push(raw);
            }
            await bindLogicalGate(workspace, review);
            const copied = [];
            for (const [index, response] of review.responses.entries()) {
                const raw = raws[index];
                const name = `receipt-${previous.length + 1}-${index}-${response.receipt.digest}.json`;
                const path = join(root, name);
                await assertDedicatedPath(workspace, path);
                try {
                    const handle = await open(path, "wx", 0o600);
                    try {
                        await handle.writeFile(raw);
                        await handle.sync();
                    }
                    finally {
                        await handle.close();
                    }
                }
                catch (error) {
                    if (error.code !== "EEXIST" || !raw.equals(await readFile(path)))
                        throw error;
                }
                copied.push({ ...response, receipt: { ...response.receipt, path: name } });
            }
            const round = createSessionReviewRound({ ...review, responses: copied }, previous);
            const handle = await open(join(root, `round-${round.round}.json`), "wx", 0o600);
            try {
                await handle.writeFile(canonicalJsonBytes(round));
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            return round;
        });
    }
    finally {
        await lease.release();
    }
}
export async function assertJointReviewPassed(input) {
    const rounds = await readReviewRounds(input.workspace, input.loopId, input.gateId);
    const round = rounds.at(-1);
    if (round === undefined || round.gate !== input.gate || round.subjectDigest !== input.subjectDigest || evaluateReviewRound(round).kind !== "PASS")
        throw new LoopError("HARNESS_REQUIRED", "A passed joint review on the exact current subject is required.");
    if (input.acceptance && JSON.stringify(input.acceptance) !== JSON.stringify(round.subject.acceptance))
        throw new LoopError("HARNESS_REQUIRED", "Reviewed acceptance criteria do not match the current contract.");
    if (input.minimumRisk && !(compact(round) && input.minimumRisk === "LOW") && requiredJointReviewRoles(input.minimumRisk).some((role) => !round.requiredReviewers.some((reviewer) => reviewer.role === role)))
        throw new LoopError("HARNESS_REQUIRED", "Joint review lacks the required risk roles.");
    if (input.sourceDigest && (round.subject.kind !== "DIFF" || round.subject.sourceDigest !== input.sourceDigest))
        throw new LoopError("HARNESS_REQUIRED", "Joint review Source digest is stale.");
    for (const key of ["harnessDigest", "waveInputDigest", "bundleDigest", "batchId", "evidenceManifestDigest"]) {
        if (input[key] !== undefined && (round.subject.kind !== "DIFF" || round.subject[key] !== input[key]))
            throw new LoopError("HARNESS_REQUIRED", `Joint review ${key} binding is stale.`);
    }
    for (const key of ["snapshotDigest", "authorizationDigest", "taskScopeDigest", "deliverableDigest"]) {
        if (input[key] !== undefined && (round.subject.kind !== "DELIVERABLE" || round.subject[key] !== input[key]))
            throw new LoopError("HARNESS_REQUIRED", `Joint review ${key} binding is stale.`);
    }
    return round;
}
async function readResponseReceipt(response, root) {
    const receipt = response.receipt;
    if (!receipt || typeof receipt.sessionId !== "string" || receipt.sessionId.trim() === "" || receipt.sessionId !== receipt.sessionId.trim() || !/^[a-f0-9]{64}$/u.test(receipt.digest))
        invalid("Persistent review requires a raw independent session receipt.");
    if (root && !/^receipt-[12]-[0-9]+-[a-f0-9]{64}\.json$/u.test(receipt.path))
        invalid("Persistent receipt path is invalid.");
    if (root)
        await assertDedicatedPath(root, join(root, receipt.path));
    const raw = await readFile(root ? join(root, receipt.path) : receipt.path);
    if (sha256Hex(raw) !== receipt.digest)
        invalid("Raw review receipt digest mismatch.");
    const actual = JSON.parse(raw.toString("utf8"));
    const { receipt: _receipt, ...fields } = response;
    if (Buffer.compare(Buffer.from(canonicalJsonBytes(actual)), Buffer.from(canonicalJsonBytes({ ...fields, sessionId: receipt.sessionId }))) !== 0)
        invalid("Submitted review differs from the independent session receipt.");
    return raw;
}
async function verifyPersistentResponses(round, root) {
    const sessions = new Set();
    for (const response of round.responses) {
        await readResponseReceipt(response, root);
        if (sessions.has(response.receipt.sessionId))
            invalid("Joint reviewers cannot share one session.");
        sessions.add(response.receipt.sessionId);
    }
}
export async function recordReviewRound(input) {
    await assertCurrentLoopAuthority(input.workspace, input.loopId);
    return withPlanRevisionControl(input.workspace, input.loopId, async () => recordReviewRoundLocked(input), false);
}
async function bindLogicalGate(workspace, input) {
    let identity;
    if (input.subject.kind === "PLAN")
        identity = `PLAN:${await planReviewScope(workspace, input.loopId, reviewSubjectDigest(input.subject))}`;
    else if (input.subject.kind === "DELIVERABLE")
        identity = `FINAL_DELIVERABLE:${input.subject.taskScopeDigest}`;
    else if (input.gate === "BATCH") {
        if (!input.subject.bundleDigest || !input.subject.batchId || input.subject.batchId.trim() === "")
            invalid("Batch review must bind its immutable bundle and stable batch identity.");
        identity = `BATCH:${input.subject.harnessDigest}:${input.subject.waveInputDigest}:${input.subject.batchId}`;
    }
    else
        identity = `FINAL_INTEGRATED:${input.subject.harnessDigest}:${input.subject.waveInputDigest}`;
    const root = join(resolveLayout(workspace, input.loopId).loopRoot, "review-gates");
    const path = join(root, `${sha256Hex(identity)}.json`);
    await assertDedicatedPath(workspace, path);
    const content = canonicalJsonBytes({ schema_version: 1, identity, gate_id: input.gateId });
    try {
        const actual = await readFile(path);
        if (!actual.equals(Buffer.from(content)))
            throw new LoopError("AUTHORIZATION_REQUIRED", "The logical review gate already has a gate ID; renaming cannot reset its two-round budget.");
        return;
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    await mkdir(root, { recursive: true });
    const handle = await open(path, "wx", 0o600);
    try {
        await handle.writeFile(content);
        await handle.sync();
    }
    finally {
        await handle.close();
    }
}
/** Preserve reviewer escalation when the coordinator captures a corrected report. */
export async function readAnalysisReviewEscalation(workspace, loopId) {
    const root = join(resolveLayout(workspace, loopId).loopRoot, "review-rounds");
    await assertDedicatedPath(workspace, root);
    let gates;
    try {
        gates = await readdir(root, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    }
    const escalations = [];
    for (const gate of gates)
        if (gate.isDirectory())
            for (const round of await readReviewRounds(workspace, loopId, gate.name)) {
                if (round.gate === "FINAL_DELIVERABLE")
                    for (const response of round.responses)
                        if (response.escalation)
                            escalations.push(response.escalation);
            }
    return escalations.length ? { risk: escalations.some(item => item.risk === "HIGH") ? "HIGH" : "MEDIUM", reason: escalations.map(item => item.reason).join("; ") } : undefined;
}
/** The reviewed COMPACT report anchors escalation, independently of unreviewed draft captures. */
export async function readAnalysisReviewAnchor(workspace, loopId) {
    const root = join(resolveLayout(workspace, loopId).loopRoot, "review-rounds");
    await assertDedicatedPath(workspace, root);
    let gates;
    try {
        gates = await readdir(root, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    }
    for (const gate of gates)
        if (gate.isDirectory()) {
            const first = (await readReviewRounds(workspace, loopId, gate.name))[0];
            if (first && compact(first) && first.subject.kind === "DELIVERABLE")
                return first.subject.deliverableDigest;
        }
    return undefined;
}
//# sourceMappingURL=review-rounds.js.map