import { withAuthorityCommit, assertControlPath } from "./authority-fence.js";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { assertEnglishMachineStrings, atomicWriteFile, atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { proposalPermission, requestIntent, readLoopAuthority, verifyDigest } from "./activation.js";
import { readCompletedSource, readCheckpointSource, readVerifiedEvidence, verifyEvidenceReference } from "./knowledge-sources.js";
import { proposeFromRequest } from "./knowledge.js";
import { acquireLock } from "./lock.js";
import { checkpointFacts, readCommittedLedger } from "./ledger.js";
import { assertContained, assertDedicatedPath, parseLoopId, resolveLayout } from "./paths.js";
import { readProjectPolicy } from "./project-policy.js";
import { validateSchema } from "./schema.js";
function closeoutPaths(workspace, loopId, digest) {
    parseLoopId(loopId);
    if (!/^[0-9a-f]{64}$/u.test(digest))
        throw new LoopError("SCHEMA_INVALID", "Invalid recap source digest.");
    const root = join(resolveLayout(workspace).stateRoot, "closeouts", loopId, digest);
    return { root, json: join(root, "recap.json"), markdown: join(root, "recap.md"), failure: join(root, "failure.json") };
}
function renderRecap(recap) {
    const zh = recap.markdown_language === "zh-CN";
    const list = (items) => items.length ? items.map((item) => `- ${item}`).join("\n") : (zh ? "- 无" : "- None");
    return `# ${zh ? "工程闭环回顾" : "Engineering Loop recap"}\n\n` +
        `- Loop: ${recap.loop_id}\n- ${zh ? "来源状态" : "Source state"}: ${recap.source_state}\n- ${zh ? "来源摘要" : "Source digest"}: ${recap.source_digest}\n\n` +
        `## ${zh ? "已完成工作" : "Completed work"}\n\n${list(recap.completed_work_items)}\n\n` +
        `## ${zh ? "验证结果" : "Verification"}\n\n${zh ? "以下为来源时点的历史验证记录，不代表当前工作区重新通过验证。" : "These are verified historical records at the source boundary, not a new run against the current workspace."}\n\n` +
        `${list(recap.verification.map((item) => `${item.evidence_id}: ${item.result}; ${item.kind === "COMMAND" ? `exit_code=${item.exit_code}; ` : ""}digest=${item.record_digest}`))}\n\n` +
        `## ${zh ? "未完成项与后续门禁" : "Remaining work and gates"}\n\n${list(recap.remaining)}\n\n` +
        `## ${zh ? "恢复入口" : "Resume entry"}\n\n${recap.resume_entry}\n\n` +
        `## ${zh ? "经验候选" : "Candidate lessons"}\n\n${list(recap.lessons.map((item) => item.lesson))}\n\n` +
        `## ${zh ? "知识提案" : "Knowledge proposals"}\n\n${recap.proposal_outcome}\n\n${list(recap.proposal_ids)}\n${recap.proposal_error ? `\n${recap.proposal_error}\n` : ""}`;
}
/** Resolve only digests explicitly frozen in this checkpoint, never today's latest workflow. */
function checkpointRemaining(source, view, evidence) {
    const remaining = source.blocker ? [source.blocker] : [];
    for (const record of evidence)
        if (record.kind === "COMMAND" && record.result !== "PASS") {
            remaining.push(`Command evidence ${record.evidence_id}: ${record.result}; exit_code=${record.exit_code}${record.failure_stage ? `; failure_stage=${record.failure_stage}` : ""}.`);
        }
    if (view.snapshot.task_kind === "IMPLEMENT")
        return remaining;
    const context = source.analysis_context;
    if (!context) {
        remaining.push("Analysis context was not recorded in this historical checkpoint; later state is not backfilled.");
        return remaining;
    }
    for (const [kind, digest] of [["SOURCE_SNAPSHOT", context.snapshot_digest], ["ANALYSIS_WORKFLOW", context.workflow_digest], ["ANALYSIS_DELIVERABLE", context.deliverable_digest]]) {
        if (digest !== null && !view.transactions.some(entry => entry.kind === kind && (kind === "ANALYSIS_WORKFLOW"
            ? sha256Hex(canonicalJsonBytes(entry.artifact)) === digest : entry.artifact.digest === digest))) {
            throw new LoopError("SCHEMA_INVALID", "Checkpoint analysis context must reference its committed history.", { kind, digest });
        }
    }
    const workflowEntry = context.workflow_digest === null ? undefined : view.transactions.find(entry => entry.kind === "ANALYSIS_WORKFLOW" && sha256Hex(canonicalJsonBytes(entry.artifact)) === context.workflow_digest);
    if (workflowEntry) {
        const workflow = validateSchema("analysis-workflow", workflowEntry.artifact);
        for (const attempt of workflow.attempts)
            if (["FAILED", "TIMEOUT", "CANCELLED", "SKIPPED", "UNVERIFIED"].includes(attempt.status)) {
                remaining.push(`Analysis attempt ${attempt.work_item_id}/${attempt.stage} #${attempt.attempt}: ${attempt.status}${attempt.result?.rejection ? `; ${attempt.result.rejection.code}: ${attempt.result.rejection.reason}` : ""}.`);
            }
        for (const item of workflow.items)
            if (item.required && !source.completed_work_item_ids.includes(item.id)) {
                remaining.push(`Required analysis item ${item.id}: an independent ${workflow.protocol?.version === 2 ? "ADJUDICATED" : "VERIFIED"} result is still required.`);
            }
    }
    else
        remaining.push("Analysis workflow was not recorded at this checkpoint.");
    if (context.snapshot_digest === null)
        remaining.push("Source snapshot was not recorded at this checkpoint.");
    if (context.deliverable_digest === null)
        remaining.push("Analysis deliverable was not recorded at this checkpoint.");
    remaining.push("Completion gate: a verified analysis Handoff remains required; findings do not establish implemented fixes.");
    return remaining;
}
export async function readCloseout(workspace, loopId, digest) {
    const paths = closeoutPaths(workspace, loopId, digest);
    await assertDedicatedPath(workspace, paths.root);
    await assertDedicatedPath(workspace, paths.json);
    await assertDedicatedPath(workspace, paths.markdown);
    await assertDedicatedPath(workspace, paths.failure);
    try {
        const recap = verifyDigest(validateSchema("recap", JSON.parse(await readFile(paths.json, "utf8"))));
        if (recap.loop_id !== loopId || recap.source_digest !== digest)
            throw new LoopError("SCHEMA_INVALID", "Recap identity differs from its path.");
        return recap;
    }
    catch (error) {
        if (error.code === "ENOENT")
            return null;
        throw error;
    }
}
/** Read-only status: missing Markdown/pending knowledge is observable, never repaired here. */
export async function inspectCloseout(workspace, loopId) {
    const view = await readCommittedLedger(resolveLayout(workspace, loopId));
    const checkpoint = view.transactions.filter((item) => item.kind === "CHECKPOINT").at(-1)?.artifact;
    const digest = view.snapshot.handoff_digest ?? (checkpoint && ["PAUSED", "BLOCKED"].includes(checkpoint.status) ? checkpoint.digest : null);
    if (!digest)
        return { state: "NOT_DUE", source_digest: null, proposal_outcome: null };
    const recap = await readCloseout(workspace, loopId, digest);
    if (!recap)
        return { state: "PENDING", source_digest: digest, proposal_outcome: null };
    let markdown = null;
    try {
        markdown = await readFile(closeoutPaths(workspace, loopId, digest).markdown, "utf8");
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    return { state: markdown === renderRecap(recap) && recap.proposal_outcome !== "FAILED" ? "COMPLETE" : "PENDING", source_digest: digest, proposal_outcome: recap.proposal_outcome };
}
export async function closeoutLoop(workspace, request, fault) {
    request = validateCloseoutRequest(request);
    const loopId = parseLoopId(request.loop_id);
    const layout = resolveLayout(workspace, loopId);
    await assertContained(workspace, layout.loopRoot);
    const view = await readCommittedLedger(layout);
    const kind = request.source_kind ?? (view.snapshot.phase === "HANDOFF_READY" ? "HANDOFF" : "CHECKPOINT");
    const source = kind === "HANDOFF" ? await readCompletedSource(workspace, loopId) : await readCheckpointSource(workspace, loopId, request.source_digest);
    if (request.source_digest !== undefined && request.source_digest !== source.digest)
        throw new LoopError("SCHEMA_INVALID", "Recap source digest differs from the committed source.");
    const sourceIndex = view.transactions.findIndex(entry => entry.kind === kind && entry.artifact.digest === source.digest);
    if (sourceIndex < 0)
        throw new LoopError("CAS_MISMATCH", "Recap source changed during observation; retry from a single committed boundary.");
    const sourceView = { ...view, transactions: view.transactions.slice(0, sourceIndex) };
    const sourceState = "status" in source ? source.status : "COMPLETE";
    const records = sourceView.transactions.filter((item) => item.kind === "EVIDENCE").map((item) => validateSchema("evidence", item.artifact));
    const evidenceIds = "evidence_ids" in source ? source.evidence_ids : records.map((item) => item.evidence_id);
    if (evidenceIds.some(id => !records.some(record => record.evidence_id === id)))
        throw new LoopError("SCHEMA_INVALID", "Recap evidence must precede the selected source boundary.");
    const evidence = await Promise.all(evidenceIds.map((id) => readVerifiedEvidence(workspace, loopId, id)));
    const permission = await proposalPermission(workspace, loopId, request.prompt ?? "");
    const lessons = request.lessons ?? [];
    for (const lesson of lessons)
        for (const ref of lesson.evidence_refs) {
            if (ref.loop_id !== loopId || (ref.kind === "EVIDENCE" && !evidenceIds.includes(ref.id)) || (ref.kind === "HANDOFF" && (kind !== "HANDOFF" || ref.digest !== source.digest)))
                throw new LoopError("SCHEMA_INVALID", "Recap lesson must cite the selected source boundary.");
            await verifyEvidenceReference(workspace, ref);
        }
    const input = {
        schema_version: 1, loop_id: loopId, source_kind: kind, source_digest: source.digest, source_state: sourceState,
        task_kind: view.snapshot.task_kind,
        source_head_sha: "source_head_sha" in source ? source.source_head_sha : null,
        source_snapshot_digest: "snapshot_digest" in source ? source.snapshot_digest : "analysis_context" in source ? source.analysis_context?.snapshot_digest ?? null : null,
        markdown_language: view.snapshot.markdown_language,
        completed_work_items: "completed_work_item_ids" in source ? source.completed_work_item_ids : checkpointFacts(sourceView).completed_work_item_ids,
        verification: evidence.map((record) => ({ evidence_id: record.evidence_id, record_digest: sha256Hex(canonicalJsonBytes(record)),
            ...(record.kind === "OBSERVATION" ? { kind: "OBSERVATION", result: record.result } : { kind: "COMMAND", result: record.result, exit_code: record.exit_code }) })),
        evidence_scope: "HISTORICAL_SOURCE", remaining: "residual_risks" in source ? [...source.residual_risks,
            ...("release_required_gates" in source ? source.release_required_gates.map((gate) => `Release gate: ${gate}`) : source.findings.filter(finding => finding.status === "OPEN").map(finding => `${finding.severity}: ${finding.description}`))] : checkpointRemaining(source, sourceView, evidence),
        resume_entry: "resume_entry" in source ? source.resume_entry : view.snapshot.task_kind === "IMPLEMENT"
            ? "Engineering complete. Use a child Loop for new changes; release actions require separate authorization."
            : "Analysis report complete. Findings are observations, not implemented fixes. Implementation requires a separately authorized IMPLEMENT Loop.",
        lessons, proposal_outcome: sourceState !== "COMPLETE" ? "NOT_COMPLETED" : !permission.authorized ? "NOT_AUTHORIZED" : lessons.length === 0 ? "NO_NEW_LESSONS" : "CREATED",
        proposal_ids: [], proposal_error: null, proposal_authority: permission, created_at: new Date().toISOString(),
    };
    const seal = (record) => validateSchema("recap", { ...record, digest: sha256Hex(canonicalJsonBytes(record)) });
    assertEnglishMachineStrings(seal(input));
    const intent = requestIntent(request.prompt ?? "");
    if (request.mode === "session-only" || intent.readOnly || intent.denied || intent.uncertainWriteRestriction || /read[- ]only recap|只读回顾/iu.test(request.prompt ?? ""))
        return seal({ ...input, proposal_outcome: "NOT_AUTHORIZED", proposal_authority: { ...permission, authorized: false, basis: "NONE" } });
    const { authorization } = await readLoopAuthority(workspace, loopId);
    const policy = await readProjectPolicy(layout);
    if (!authorization || (authorization.source === "PROJECT_POLICY" && (policy?.digest !== authorization.source_policy_digest || !policy?.activation?.allow_implicit_persistence)))
        throw new LoopError("AUTHORIZATION_REQUIRED", "Persistent recap requires the selected Loop authorization. Use session-only for response output.");
    const paths = closeoutPaths(workspace, loopId, source.digest);
    await assertControlPath(workspace, loopId, paths.json);
    return withAuthorityCommit(workspace, loopId, { closeout: true, expectedDigest: authorization.digest }, async () => {
        await assertDedicatedPath(workspace, paths.root);
        await assertDedicatedPath(workspace, paths.json);
        await assertDedicatedPath(workspace, paths.markdown);
        await assertDedicatedPath(workspace, paths.failure);
        await mkdir(paths.root, { recursive: true });
        const lock = await acquireLock({ target: join(paths.root, "write"), ownerId: "loop-closeout", ttlMs: 60_000 });
        try {
            return await lock.runExclusive(async () => {
                const existing = await readCloseout(workspace, loopId, source.digest);
                if (existing && sha256Hex(canonicalJsonBytes(existing.lessons)) !== sha256Hex(canonicalJsonBytes(lessons)))
                    throw new LoopError("CAS_MISMATCH", "Recap lessons are immutable for this source. Use knowledgectl propose for new lessons.");
                if (existing && existing.proposal_outcome !== "FAILED") {
                    await atomicWriteFile(paths.markdown, new TextEncoder().encode(renderRecap(existing)));
                    return existing;
                }
                const current = existing ? { ...existing, proposal_authority: permission, proposal_outcome: input.proposal_outcome, proposal_error: null } : { ...input };
                if (existing && sha256Hex(canonicalJsonBytes(existing.lessons)) !== sha256Hex(canonicalJsonBytes(lessons)))
                    throw new LoopError("CAS_MISMATCH", "Retry must preserve the original recap lessons.");
                const proposalIds = [];
                if (sourceState === "COMPLETE" && permission.authorized && lessons.length > 0) {
                    try {
                        for (const content of lessons) {
                            const proposal = await proposeFromRequest(workspace, { loop_ids: [loopId], content, prompt: request.prompt ?? "", markdown_language: view.snapshot.markdown_language });
                            proposalIds.push(proposal.proposal_id);
                        }
                        current.proposal_ids = proposalIds;
                        current.proposal_outcome = "CREATED";
                        current.proposal_error = null;
                    }
                    catch (error) {
                        current.proposal_ids = proposalIds;
                        current.proposal_outcome = "FAILED";
                        current.proposal_error = error instanceof LoopError ? error.code : "KNOWLEDGE_WRITE_FAILED";
                    }
                }
                await fault?.("after-proposal");
                const { digest: _discard, ...content } = current;
                const recap = seal(content);
                await atomicWriteJson(paths.json, recap);
                await fault?.("after-recap-json");
                await atomicWriteFile(paths.markdown, new TextEncoder().encode(renderRecap(recap)));
                return recap;
            });
        }
        catch (error) {
            await atomicWriteJson(paths.failure, { schema_version: 1, loop_id: loopId, source_digest: source.digest,
                state: "PENDING", error: error instanceof LoopError ? error.code : "CLOSEOUT_WRITE_FAILED" });
            throw error;
        }
        finally {
            await lock.release();
        }
    });
}
export function validateCloseoutRequest(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new LoopError("SCHEMA_INVALID", "Closeout request must be an object.");
    const record = value;
    if (Object.keys(record).some((key) => !["loop_id", "mode", "source_kind", "source_digest", "prompt", "lessons"].includes(key)) || typeof record.loop_id !== "string"
        || (record.mode !== undefined && (typeof record.mode !== "string" || !["persistent", "session-only"].includes(record.mode)))
        || (record.source_kind !== undefined && (typeof record.source_kind !== "string" || !["HANDOFF", "CHECKPOINT"].includes(record.source_kind)))
        || (record.source_digest !== undefined && (typeof record.source_digest !== "string" || !/^[0-9a-f]{64}$/u.test(record.source_digest)))
        || (record.prompt !== undefined && typeof record.prompt !== "string")
        || (record.lessons !== undefined && !Array.isArray(record.lessons)))
        throw new LoopError("SCHEMA_INVALID", "Invalid closeout request fields.");
    return record;
}
//# sourceMappingURL=closeout.js.map