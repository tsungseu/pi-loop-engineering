import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { analysisReviewSubject, assertAnalysisDeliverableCurrent, finalizeAnalysisHandoff } from "./analysis-deliverable.js";
import { analysisRetryDecision } from "./analysis-protocol.js";
import { analysisCompletion, readAnalysisWorkflow } from "./analysis-workflow.js";
import { assertAnalysisValidationEvidence, assertAnalysisValidationRecord, readAnalysisValidation } from "./analysis-validation.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { checkAuthority, withAuthorityCommit } from "./authority-fence.js";
import { childProcessState, readChildSlots } from "./child-slots.js";
import { closeoutLoop, inspectCloseout, readCloseout } from "./closeout.js";
import { writeCheckpoint } from "./handoff.js";
import { readInitialization } from "./initialization.js";
import { readCompletedSource } from "./knowledge-sources.js";
import { openLedger, readCommittedLedger } from "./ledger.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { readProjectPolicy } from "./project-policy.js";
import { assertJointReviewPassed, evaluateReviewRound, readReviewRounds, reviewSubjectDigest } from "./review-rounds.js";
import { validateSchema } from "./schema.js";
const digest = (value) => sha256Hex(canonicalJsonBytes(value));
function reject(message) { throw new LoopError("INVALID_TRANSITION", message); }
async function readAnalysisControlView(workspace, loopId) {
    try {
        return await readCommittedLedger(resolveLayout(workspace, loopId));
    }
    catch (error) {
        if (!(error instanceof LoopError) || error.code !== "RECONCILE_REQUIRED")
            throw error;
        throw new LoopError("RECONCILE_REQUIRED", "Analysis control requires a reconciled ledger. Run loopctl reconcile with the same workspace and loop-id, then retry analysis-context or analysis-finish. This operation did not repair persisted state.", { next_action: { command: "loopctl reconcile", arguments: { workspace, "loop-id": loopId } }, cause: error.message });
    }
}
async function reviewRounds(workspace, loopId) {
    const root = join(resolveLayout(workspace, loopId).loopRoot, "review-rounds");
    await assertDedicatedPath(workspace, root);
    let names;
    try {
        names = await readdir(root, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
    const result = [];
    for (const name of names.sort((a, b) => a.name.localeCompare(b.name)))
        if (name.isDirectory())
            result.push(...await readReviewRounds(workspace, loopId, name.name));
    return result;
}
async function childBlockers(workspace, loopId) {
    const slots = await readChildSlots(workspace);
    return Promise.all(slots.filter(slot => slot.loop_id === loopId).map(async (slot) => ({ slot_id: slot.slot_id, request_id: slot.request_id, status: slot.status, process_state: await childProcessState(slot) })));
}
/** A checkpoint seals one committed cursor, not every later occurrence of its status. */
function currentStopCheckpoint(view) {
    const latest = view.transactions.at(-1);
    if (latest?.kind !== "CHECKPOINT" || !["BLOCKED", "PAUSED"].includes(view.snapshot.status))
        return undefined;
    const checkpoint = latest.artifact;
    return checkpoint.status === view.snapshot.status && checkpoint.phase === view.snapshot.phase ? checkpoint : undefined;
}
/** A read-only recovery packet: inspecting never opens a writable ledger or repairs projections. */
export async function inspectAnalysisContext(workspace, loopId) {
    const view = await readAnalysisControlView(workspace, loopId);
    if (view.snapshot.task_kind === "IMPLEMENT")
        reject("Analysis context requires a PLAN or REVIEW Loop.");
    const workflow = await readAnalysisWorkflow(workspace, loopId);
    const source = view.transactions.filter(entry => entry.kind === "SOURCE_SNAPSHOT").at(-1)?.artifact;
    const report = view.transactions.filter(entry => entry.kind === "ANALYSIS_DELIVERABLE").at(-1)?.artifact;
    const readiness = await readAnalysisValidation(workspace, loopId);
    const completion = workflow ? analysisCompletion(workflow) : null;
    const evidenceRequirements = readiness?.plan.required_evidence.map(requirement => {
        const record = view.transactions.filter(entry => entry.kind === "EVIDENCE").map(entry => entry.artifact).find(entry => entry.evidence_id === requirement.evidence_id);
        if (!record)
            return { ...requirement, status: "MISSING", reason: "Required command evidence has not been committed." };
        try {
            assertAnalysisValidationRecord(readiness, requirement, record);
            return { ...requirement, status: "SATISFIED", reason: null };
        }
        catch (error) {
            if (!(error instanceof LoopError))
                throw error;
            return { ...requirement, status: "UNSATISFIED", reason: error.message };
        }
    }) ?? [];
    const rounds = await reviewRounds(workspace, loopId);
    const finalReview = rounds.filter(round => round.gate === "FINAL_DELIVERABLE" && round.subject.kind === "DELIVERABLE" && round.subject.taskScopeDigest === source?.task_scope_digest)
        .sort((left, right) => left.round - right.round || left.recordedAt.localeCompare(right.recordedAt)).at(-1);
    const finalVerdict = finalReview ? evaluateReviewRound(finalReview) : null;
    const children = await childBlockers(workspace, loopId);
    const sharedSlots = await readChildSlots(workspace);
    const closeout = await inspectCloseout(workspace, loopId);
    const currentCheckpoint = currentStopCheckpoint(view);
    const closeoutMatchesCurrent = view.snapshot.phase === "HANDOFF_READY" && view.snapshot.status === "COMPLETE"
        ? view.snapshot.handoff_digest !== null && view.snapshot.handoff_digest === closeout.source_digest
        : currentCheckpoint !== undefined && currentCheckpoint.digest === closeout.source_digest;
    const finalReplyReady = closeoutMatchesCurrent && closeout.state === "COMPLETE" && children.every(child => child.process_state === "DEAD");
    const items = workflow?.items.map(item => ({ id: item.id, required: item.required, max_attempts_per_stage: item.max_attempts,
        stages: ["FIND", "VERIFY"].map(stage => {
            const attempts = workflow.attempts.filter(attempt => attempt.work_item_id === item.id && attempt.stage === stage);
            const latest = attempts.at(-1);
            return { stage, used: attempts.length, remaining: Math.max(0, item.max_attempts - attempts.length), decision: analysisRetryDecision(latest, item.max_attempts) };
        }) })) ?? [];
    const attempts = workflow?.attempts.map(attempt => ({ work_item_id: attempt.work_item_id, stage: attempt.stage, attempt: attempt.attempt, request_id: attempt.request_id,
        status: attempt.status, actor: attempt.actor, model: attempt.model, source_packet_digest: attempt.source_packet?.digest ?? null,
        result_digest: attempt.result?.digest ?? null, rejection: attempt.result?.rejection ?? null,
        ...(attempt.result?.metrics ? { metrics: attempt.result.metrics } : {}), output_root: attempt.output_root })) ?? [];
    const observed = workflow?.attempts.flatMap(attempt => attempt.result?.metrics ? [attempt.result.metrics] : []) ?? [];
    const measuredTokens = observed.flatMap(metric => metric.token_usage ? [metric.token_usage] : []);
    const cli = { workspace, "loop-id": loopId, request_loop_id: loopId };
    let next;
    if (children.some(child => child.process_state !== "DEAD"))
        next = { action: "WAIT_FOR_CHILDREN", command: "loopctl analysis-context", required_fields: ["workspace", "loop-id"], reason: "Live or unknown child processes block completion; inspect or recover their admitted receipts." };
    else if (finalReplyReady)
        next = { action: "RESPOND", command: "NONE", required_fields: [], reason: "Committed source and recap are complete; return the final summary without another controller or model call." };
    else if (["BLOCKED", "PAUSED"].includes(view.snapshot.status) && !currentCheckpoint)
        next = { action: `CHECKPOINT_${view.snapshot.status}`, command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id", `request.outcome=${view.snapshot.status}`, "request.reason", "request.resume_entry"], reason: "The current stopped boundary has no matching checkpoint; seal its current evidence and resume entry before closeout." };
    else if (view.snapshot.handoff_digest || ["BLOCKED", "PAUSED"].includes(view.snapshot.status))
        next = { action: "FINISH_CLOSEOUT", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id"], reason: "Finish the existing committed source and repair pending recap projections idempotently." };
    else if (readiness?.readiness.status === "NOT_READY")
        next = { action: "CHECKPOINT_BLOCKED", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id", "request.outcome=BLOCKED", "request.reason", "request.resume_entry"], reason: "Required dynamic validation is unavailable; static findings cannot replace it." };
    else if (["NEW", "ORIENTING"].includes(view.snapshot.phase))
        next = { action: "CONTRACT_ANALYSIS", command: "loopctl transition", required_fields: ["workspace", "loop-id", view.snapshot.phase === "NEW" ? "to=ORIENTING" : "to=CONTRACTED"], reason: "Enter the authorized analysis phase before source capture." };
    else if (!source)
        next = { action: "CAPTURE_SOURCE", command: "loopctl source-snapshot", required_fields: ["workspace", "request.loop_id", "request.paths|texts"], reason: "Capture the exact authorized source before analysis." };
    else if (view.snapshot.phase === "CONTRACTED")
        next = { action: "BEGIN_ANALYSIS", command: "loopctl transition", required_fields: ["workspace", "loop-id", "to=ANALYZING"], reason: "The captured source is available; enter ANALYZING before reserving work or capturing a report." };
    else if (workflow && workflow.protocol?.version !== 2)
        next = { action: "CHECKPOINT_BLOCKED", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id", "request.outcome=BLOCKED", "request.reason", "request.resume_entry"], reason: "Historical analysis protocol is readable but cannot authorize new execution; preserve it before starting a separately authorized current Loop." };
    else if (workflow?.attempts.some(attempt => ["RESERVED", "RUNNING"].includes(attempt.status)))
        next = { action: "RECOVER_ATTEMPT", command: "loopctl analysis-recover", required_fields: ["workspace", "loop-id"], reason: "An unsettled reservation or running attempt must be recovered or explicitly investigated before more work." };
    else if (items.some(item => item.required && item.stages.some(stage => stage.decision.action === "BLOCKED")))
        next = { action: "CHECKPOINT_BLOCKED", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id", "request.outcome=BLOCKED", "request.reason", "request.resume_entry"], reason: "Required analysis exhausted its bounded retry budget or needs new evidence; another identical model call is not admitted." };
    else if (finalVerdict?.kind === "NON_CONVERGENT")
        next = { action: "CHECKPOINT_BLOCKED", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id", "request.outcome=BLOCKED", "request.reason", "request.resume_entry"], reason: "The final review exhausted its shared two-round budget; preserve the non-convergent findings instead of requesting another review." };
    else if (report && finalReview?.subjectDigest === reviewSubjectDigest(analysisReviewSubject(report)) && finalVerdict?.kind === "BLOCKED")
        next = { action: "REVISE_REPORT", command: view.snapshot.phase === "ANALYZING" ? "loopctl analysis-report" : "loopctl transition", required_fields: view.snapshot.phase === "ANALYZING" ? ["workspace", "request.loop_id", "request.text", "request.source_coverage|candidate_mappings"] : ["workspace", "loop-id", "to=ANALYZING"], reason: "The existing review requires report correction; revise the immutable report as a new capture before spending the remaining review round." };
    else if (evidenceRequirements.some(requirement => requirement.status !== "SATISFIED"))
        next = { action: "EXECUTE_VALIDATION", command: "loopctl evidence-run", required_fields: ["workspace", "request.loop_id", "request.evidence_id", "request.validation_environment", "request.expected_environment_digest", "request.executable", "request.args"], reason: "Execute the immutable validation recipe and retain every required command result before report completion." };
    else if (!report && completion?.complete)
        next = { action: "CAPTURE_REPORT", command: "loopctl analysis-report", required_fields: ["workspace", "request.loop_id", "request.snapshot_digest", "request.candidate_mappings", "request.text", "request.acceptance", "request.author_actor"], reason: "Required FIND/VERIFY work is adjudicated; capture the report with every candidate explicitly mapped." };
    else if (!report)
        next = { action: workflow ? "CONTINUE_ANALYSIS" : "CAPTURE_REPORT", command: workflow ? "loopctl analysis-reserve" : "loopctl analysis-report", required_fields: workflow ? ["workspace", "request.loop_id", "request.actor"] : ["workspace", "request.loop_id"], reason: workflow ? "Use bounded FIND/VERIFY decisions; required nonterminal items block finalization." : "Select AUTO compact only for proven low-risk scope; complex work requires FULL analysis." };
    else if (view.snapshot.phase === "ANALYZING")
        next = { action: "BEGIN_REVIEW", command: "loopctl transition", required_fields: ["workspace", "loop-id", "to=REVIEWING"], reason: "The captured report is ready for an independent review on its exact immutable subject." };
    else if (rounds.some(round => round.subjectDigest === reviewSubjectDigest(analysisReviewSubject(report)) && evaluateReviewRound(round).kind === "PASS"))
        next = { action: "FINISH", command: "loopctl analysis-finish", required_fields: ["workspace", "request.loop_id"], reason: "An existing exact-subject passed review can be finalized without another model call." };
    else
        next = { action: "REVIEW_REPORT", command: "loopctl review-round", required_fields: ["workspace", "request"], reason: "Record independent FINAL_DELIVERABLE review on the captured report and exact acceptance criteria." };
    return { schema_version: 1, loop_id: loopId, task_kind: view.snapshot.task_kind, phase: view.snapshot.phase, status: view.snapshot.status,
        source: source ? { digest: source.digest, kind: source.kind, scope: source.scope, authorization_digest: source.authorization_digest, task_scope_digest: source.task_scope_digest } : null,
        workflow: workflow ? { digest: digest(workflow), revision: workflow.revision, protocol_version: workflow.protocol?.version ?? null, aggregate: workflow.aggregate } : null,
        report: report ? { digest: report.digest, path: join(resolveLayout(workspace, loopId).loopRoot, "reports", `${report.digest}.md`), review_policy: report.review_policy ?? null, analysis_basis: report.analysis_basis?.kind ?? null } : null,
        validation: readiness ? { plan_digest: readiness.plan_digest, readiness: { ...readiness.readiness,
                probes: readiness.readiness.probes.map(probe => ({ stage: probe.stage, exit_code: probe.exit_code, exit_signal: probe.exit_signal, termination_path: probe.termination_path })) }, recipe: readiness.plan.recipe, required_evidence: evidenceRequirements } : null,
        items, attempts, reviews: rounds.map(round => ({ gate_id: round.gateId, round: round.round, subject_digest: round.subjectDigest, digest: round.digest, verdict: evaluateReviewRound(round) })),
        budgets: { attempts: items, review_rounds_per_gate: 2, child_slots: 4 },
        ...(observed.length ? { metrics: { observed_sessions: observed.length, elapsed_scope: "SUM_OF_OBSERVED_SESSIONS", elapsed_ms: observed.reduce((sum, item) => sum + item.elapsed_ms, 0),
                ...(measuredTokens.length ? { token_usage: { observed_sessions: measuredTokens.length, input_tokens: measuredTokens.reduce((sum, item) => sum + item.input_tokens, 0), output_tokens: measuredTokens.reduce((sum, item) => sum + item.output_tokens, 0) } } : {}) } } : {}),
        final_reply_ready: finalReplyReady, child_slots: children, shared_child_pool: { capacity: 4, occupied: sharedSlots.length, available: Math.max(0, 4 - sharedSlots.length), slots: sharedSlots.map(slot => ({ slot_id: slot.slot_id, loop_id: slot.loop_id, request_id: slot.request_id, status: slot.status })) }, closeout: { ...closeout, current_boundary: closeoutMatchesCurrent }, next_action: { ...next, arguments: cli },
        schema_hints: { report: "analysis-report request: loop_id, snapshot_digest, acceptance[], author_actor, text, findings[], review_policy, scope_coverage + source_coverage (COMPACT), candidate_mappings (FULL)",
            finish: "FinishAnalysisRequest: outcome COMPLETE|BLOCKED|PAUSED, optional deliverable_digest/review_gate_id/actor_role; BLOCKED|PAUSED require reason and resume_entry; no implicit resume",
            validation: "AnalysisValidationPlan: schema_version=1, environment ros2-native/humble, recipe {argv,cwd:/source,timeout_ms}, required_evidence [{evidence_id,outcome:EXECUTED|PASS}]",
            source_packet: "loopctl analysis-source-packet: workspace and request {loop_id, source_refs?: [{path,start_byte?,end_byte?}]}; use packet digest and inspected source IDs as coverage evidence" } };
}
/** Bounded controller completion only. Never creates review/model work, source edits, or authority. */
export async function finishAnalysis(request) {
    const { workspace, loopId } = request;
    if (request.outcome !== undefined && !["COMPLETE", "BLOCKED", "PAUSED"].includes(request.outcome))
        reject("Finish outcome must be COMPLETE, BLOCKED, or PAUSED.");
    await readAnalysisControlView(workspace, loopId);
    return withAuthorityCommit(workspace, loopId, { closeout: true }, async () => {
        const layout = resolveLayout(workspace, loopId);
        let view = await readCommittedLedger(layout);
        if (view.snapshot.task_kind === "IMPLEMENT")
            reject("Analysis finish requires PLAN or REVIEW authority.");
        const blockers = await childBlockers(workspace, loopId);
        if (blockers.some(slot => slot.process_state !== "DEAD"))
            reject("Live or unknown child slots block analysis finish.");
        const workflow = await readAnalysisWorkflow(workspace, loopId);
        if (workflow?.attempts.some(attempt => ["RUNNING", "RESERVED"].includes(attempt.status)))
            reject("Unsettled analysis attempts require explicit recovery before finish.");
        const outcome = request.outcome ?? (["BLOCKED", "PAUSED"].includes(view.snapshot.status) ? view.snapshot.status : "COMPLETE");
        const prompt = request.prompt ?? (await readInitialization(workspace, loopId)).original_request.prompt;
        let source;
        if (outcome !== "COMPLETE") {
            if (view.snapshot.handoff_digest || ["COMPLETE", "CANCELLED", "NON_CONVERGENT"].includes(view.snapshot.status))
                reject("A terminal Loop cannot be replaced with a checkpoint.");
            const existing = currentStopCheckpoint(view);
            if (existing && existing.status === outcome) {
                if (request.reason !== undefined && request.reason !== existing.blocker || request.resume_entry !== undefined && request.resume_entry !== existing.resume_entry)
                    reject("Existing terminal checkpoint is immutable; resume explicitly before changing it.");
                source = existing;
            }
            else {
                if (!request.reason?.trim() || !request.resume_entry?.trim())
                    reject("BLOCKED or PAUSED finish requires a concrete reason and resume_entry.");
                if (view.snapshot.status !== "ACTIVE" && view.snapshot.status !== outcome)
                    reject("Changing stopped state requires an explicit resume; finish cannot grant it.");
                const snapshot = view.transactions.filter(entry => entry.kind === "SOURCE_SNAPSHOT").at(-1)?.artifact;
                source = await writeCheckpoint({ workspace, loopId, sourceHeadSha: snapshot?.source_head_sha ?? "UNAVAILABLE", status: outcome, blocker: request.reason, resumeEntry: request.resume_entry, expectedCursor: view.cursor });
            }
        }
        else if (view.snapshot.phase === "HANDOFF_READY" && view.snapshot.status === "COMPLETE") {
            const historical = await readCompletedSource(workspace, loopId);
            if (historical.schema_version !== 2)
                reject("Analysis finish cannot consume an implementation Handoff.");
            source = historical;
            if (request.deliverableDigest && request.deliverableDigest !== source.deliverable_digest)
                reject("Requested report differs from the completed immutable Handoff.");
            if (request.residual_risks && digest(request.residual_risks) !== digest(source.residual_risks))
                reject("Completed Handoff residual risks are immutable.");
            if (request.reviewGateId || request.actorRole) {
                const boundReview = (await reviewRounds(workspace, loopId)).find(round => round.digest === source.review_round_digest);
                const boundReport = view.transactions.filter(entry => entry.kind === "ANALYSIS_DELIVERABLE").at(-1)?.artifact;
                if (request.reviewGateId && boundReview?.gateId !== request.reviewGateId || request.actorRole && boundReport?.author_actor !== request.actorRole)
                    reject("Requested review or author differs from the completed immutable Handoff.");
            }
        }
        else {
            if (view.snapshot.status !== "ACTIVE" || !["REVIEWING", "FINALIZING"].includes(view.snapshot.phase))
                reject("Completion requires ACTIVE REVIEWING or FINALIZING with an existing passed review.");
            const report = await assertAnalysisDeliverableCurrent(workspace, loopId, request.deliverableDigest);
            const handoffRecords = view.transactions.filter(entry => entry.kind === "HANDOFF");
            if (handoffRecords.length > 1)
                reject("Analysis requires one immutable Handoff.");
            const committed = handoffRecords[0] ? validateSchema("handoff", handoffRecords[0].artifact) : null;
            const rounds = await reviewRounds(workspace, loopId);
            const matching = rounds.filter(round => round.gate === "FINAL_DELIVERABLE" && round.subjectDigest === reviewSubjectDigest(analysisReviewSubject(report))
                && evaluateReviewRound(round).kind === "PASS" && (!request.reviewGateId || round.gateId === request.reviewGateId) && (!committed || round.digest === committed.review_round_digest));
            if (matching.length !== 1)
                reject("Finish requires one exact-subject passed review; supply reviewGateId when ambiguous.");
            const review = await assertJointReviewPassed({ workspace, loopId, gateId: matching[0].gateId, gate: "FINAL_DELIVERABLE", subjectDigest: reviewSubjectDigest(analysisReviewSubject(report)),
                acceptance: report.acceptance, minimumRisk: report.review_policy?.risk ?? (await readProjectPolicy(layout))?.risk_class ?? "LOW" });
            const actor = request.actorRole ?? report.author_actor;
            if (actor !== report.author_actor || !review.implementerActors.includes(actor) || review.requiredReviewers.some(reviewer => reviewer.actor === actor))
                reject("Finish must preserve the report author and independent reviewers.");
            await assertAnalysisValidationEvidence(workspace, loopId);
            const ledger = await openLedger(layout);
            if (committed) {
                const { digest: sealed, ...content } = committed;
                const authority = await checkAuthority(workspace, loopId);
                const commit = (await readFile(layout.eventsJsonl, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
                    .find(event => event.type === "HANDOFF_COMMIT" && event.payload.kind === handoffRecords[0].transactionId);
                if (digest(content) !== sealed || view.snapshot.handoff_digest !== sealed || committed.schema_version !== 2 || committed.loop_id !== loopId
                    || committed.deliverable_digest !== report.digest || committed.snapshot_digest !== report.snapshot_digest || committed.authorization_digest !== authority.digest
                    || committed.authorization_digest !== report.authorization_digest || committed.task_scope_digest !== report.task_scope_digest || committed.review_round_digest !== review.digest
                    || committed.finalize_event_sequence !== commit?.sequence
                    || committed.task_kind !== report.task_kind || digest(committed.acceptance) !== digest(report.acceptance) || digest(committed.findings) !== digest(report.findings))
                    reject("Committed Handoff does not match the exact report, source, review, and authority.");
                await assertDedicatedPath(workspace, layout.handoffJson);
                if (digest(JSON.parse(await readFile(layout.handoffJson, "utf8"))) !== digest(committed))
                    reject("Committed Handoff projection changed; recovery cannot rewrite history.");
                if (request.residual_risks && digest(request.residual_risks) !== digest(committed.residual_risks))
                    reject("Committed Handoff residual risks are immutable.");
                await ledger.transition("HANDOFF_READY", "COMPLETE", await ledger.cursor());
                source = committed;
            }
            else {
                if (view.snapshot.phase === "REVIEWING")
                    await ledger.transition("FINALIZING", "ACTIVE", await ledger.cursor());
                source = await finalizeAnalysisHandoff({ workspace, loopId, actorRole: actor, deliverableDigest: report.digest, reviewGateId: review.gateId, ...(request.residual_risks ? { residualRisks: request.residual_risks } : {}) });
            }
        }
        const kind = "status" in source ? "CHECKPOINT" : "HANDOFF";
        const existingRecap = await readCloseout(workspace, loopId, source.digest);
        const lessons = request.lessons ?? existingRecap?.lessons;
        const recap = await closeoutLoop(workspace, { loop_id: loopId, source_kind: kind, source_digest: source.digest, prompt, ...(lessons ? { lessons } : {}) });
        if (recap.proposal_outcome === "FAILED")
            throw new LoopError("HARNESS_REQUIRED", "Analysis source is committed but closeout knowledge proposals failed; retry finish with the same lessons.");
        const persistedCloseout = await inspectCloseout(workspace, loopId);
        const persistedRecap = await readCloseout(workspace, loopId, source.digest);
        if (persistedCloseout.state !== "COMPLETE" || persistedCloseout.source_digest !== source.digest || persistedRecap?.digest !== recap.digest) {
            throw new LoopError("HARNESS_REQUIRED", "Analysis source is committed but persistent recap is pending. A session-only or read-only recap cannot provide persisted closeout paths; complete an authorized persistent closeout before retrying analysis-finish.", { source_digest: source.digest, closeout_state: persistedCloseout.state, final_reply_ready: false });
        }
        view = await readCommittedLedger(layout);
        const recapRoot = join(layout.stateRoot, "closeouts", loopId, source.digest);
        return { schema_version: 1, final_reply_ready: true, loop_id: loopId, phase: view.snapshot.phase, status: view.snapshot.status, source_kind: kind, source_digest: source.digest,
            source_path: kind === "HANDOFF" ? layout.handoffJson : join(layout.checkpointsRoot, `${source.sequence}.json`),
            recap_path: join(recapRoot, "recap.md"), recap_digest: recap.digest, proposal_outcome: recap.proposal_outcome,
            completed_work_items: recap.completed_work_items, verification: recap.verification, remaining: recap.remaining, resume_entry: recap.resume_entry,
            summary: kind === "HANDOFF" ? "Analysis report complete; findings remain observations, not implemented fixes." : `Analysis ${outcome.toLowerCase()}; checkpoint and recap are committed.` };
    });
}
//# sourceMappingURL=analysis-control.js.map