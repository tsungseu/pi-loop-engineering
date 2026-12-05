import { assertControlPath, hasAuthorityFence, withAuthorityCommit, checkAuthority, withProjectAuthorityFence } from "./authority-fence.js";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoopError, sha256Hex, } from "../contracts/domain.js";
import { appendJsonLine, assertEnglishMachineStrings, atomicWriteJson, atomicWriteFile, canonicalJsonBytes, } from "./atomic-json.js";
import { acquireLock } from "./lock.js";
import { assertDedicatedPath } from "./paths.js";
import { renderLoopMarkdown } from "./markdown.js";
import { validateSchema } from "./schema.js";
import { validatePlanRevisionPromotion } from "./plan-revision.js";
export const GENESIS_DIGEST = "0".repeat(64);
const TRANSACTION_SCHEMAS = {
    AUTHORIZATION: "loop-authorization",
    SOURCE_SNAPSHOT: "source-snapshot",
    ANALYSIS_DELIVERABLE: "analysis-deliverable",
    ANALYSIS_WORKFLOW: "analysis-workflow",
    ANALYSIS_VALIDATION: "analysis-validation",
    PLAN_REVISION: "plan-revision",
    BOOTSTRAP: "harness",
    HARNESS: "harness",
    WAVE_INPUT: "wave-input",
    EVIDENCE: "evidence",
    CHECKPOINT: "checkpoint",
    HANDOFF: "handoff",
    DISPATCH: "agent-request",
    AGENT_RESULT: "agent-result",
    AGENT_BUNDLE: "agent-bundle",
    INTEGRATION: "agent-bundle",
    RELEASE: "release",
    ACTION: "action-envelope",
};
const systemClock = { now: () => new Date() };
const OVERLAY_STATUSES = new Set(["PAUSED", "BLOCKED", "DEGRADED"]);
function ledgerRoot(layout) {
    return join(layout.loopRoot, ".ledger");
}
function pendingRoot(layout) {
    return join(ledgerRoot(layout), "pending");
}
function artifactRoot(layout) {
    return join(ledgerRoot(layout), "artifacts");
}
function quarantineRoot(layout) {
    return join(ledgerRoot(layout), "quarantine");
}
function artifactPath(layout, transactionId) {
    return join(artifactRoot(layout), `${transactionId}.json`);
}
function pendingPath(layout, transactionId) {
    return join(pendingRoot(layout), `${transactionId}.pending.json`);
}
function errorCode(error) {
    return error.code;
}
function stateOf(snapshot) {
    return {
        schema_version: 2,
        loop_id: snapshot.loop_id,
        parent_loop_id: snapshot.parent_loop_id,
        task_kind: snapshot.task_kind,
        phase: snapshot.phase,
        status: snapshot.status,
        markdown_language: snapshot.markdown_language,
        current_harness_revision: snapshot.current_harness_revision,
        current_harness_digest: snapshot.current_harness_digest,
        handoff_digest: snapshot.handoff_digest,
    };
}
function snapshotFromState(state, sequence, eventHash) {
    return validateSchema("loop", {
        ...state,
        last_event_sequence: sequence,
        last_event_hash: eventHash,
    });
}
function initialSnapshot(loopId) {
    return snapshotFromState({
        schema_version: 2,
        loop_id: loopId,
        parent_loop_id: null,
        task_kind: "IMPLEMENT",
        phase: "NEW",
        status: "ACTIVE",
        markdown_language: "en-US",
        current_harness_revision: null,
        current_harness_digest: null,
        handoff_digest: null,
    }, 0, GENESIS_DIGEST);
}
function snapshotDigest(snapshot) {
    return sha256Hex(canonicalJsonBytes(snapshot));
}
function cursorFor(snapshot) {
    return {
        sequence: snapshot.last_event_sequence,
        eventHash: snapshot.last_event_hash,
        snapshotDigest: snapshotDigest(snapshot),
    };
}
function cursorsEqual(left, right) {
    return left.sequence === right.sequence
        && left.eventHash === right.eventHash
        && left.snapshotDigest === right.snapshotDigest;
}
async function readSnapshot(path) {
    try {
        return validateSchema("loop", JSON.parse(await readFile(path, "utf8")));
    }
    catch (error) {
        if (errorCode(error) === "ENOENT") {
            throw new LoopError("RECONCILE_REQUIRED", "The Loop snapshot is missing.", { path });
        }
        throw error;
    }
}
function eventWithoutHash(event) {
    return event;
}
function createEvent(layout, sequence, previousHash, type, transactionId, dataDigest, timestamp) {
    const withoutHash = eventWithoutHash({
        schema_version: 1,
        sequence,
        event_id: `${transactionId}:${type.endsWith("_INTENT") ? "intent" : "commit"}`,
        loop_id: layout.loopId,
        type,
        actor_role: "ledger",
        timestamp,
        previous_hash: previousHash,
        payload: { kind: transactionId, data_digest: dataDigest },
    });
    const hash = sha256Hex(Buffer.concat([
        Buffer.from(previousHash, "utf8"),
        Buffer.from(canonicalJsonBytes(withoutHash)),
    ]));
    return validateSchema("event", { ...withoutHash, hash });
}
async function readEvents(path) {
    let text;
    try {
        text = await readFile(path, "utf8");
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return [];
        throw error;
    }
    if (text === "")
        return [];
    if (!text.endsWith("\n")) {
        throw new LoopError("RECONCILE_REQUIRED", "The event log has an incomplete final record.", { path });
    }
    const events = [];
    let previousHash = GENESIS_DIGEST;
    for (const [index, line] of text.slice(0, -1).split("\n").entries()) {
        if (line === "") {
            throw new LoopError("RECONCILE_REQUIRED", "The event log contains an empty record.", { sequence: index + 1 });
        }
        let value;
        try {
            value = JSON.parse(line);
        }
        catch {
            throw new LoopError("RECONCILE_REQUIRED", "The event log contains malformed JSON.", { sequence: index + 1 });
        }
        const event = validateSchema("event", value);
        const { hash, ...withoutHash } = event;
        const expectedHash = sha256Hex(Buffer.concat([
            Buffer.from(previousHash, "utf8"),
            Buffer.from(canonicalJsonBytes(withoutHash)),
        ]));
        if (event.sequence !== index + 1 || event.previous_hash !== previousHash || hash !== expectedHash) {
            throw new LoopError("RECONCILE_REQUIRED", "The event hash chain is invalid.", {
                sequence: event.sequence,
            });
        }
        events.push(event);
        previousHash = event.hash;
    }
    return events;
}
function eventHead(events) {
    const last = events.at(-1);
    return last === undefined ? { sequence: 0, hash: GENESIS_DIGEST } : { sequence: last.sequence, hash: last.hash };
}
function assertEventLoop(events, loopId) {
    const mismatched = events.find((event) => event.loop_id !== loopId);
    if (mismatched !== undefined) {
        throw new LoopError("RECONCILE_REQUIRED", "The event log contains an event for another Loop.", {
            sequence: mismatched.sequence,
        });
    }
}
function parseTransactions(events) {
    const transactions = new Map();
    for (const event of events) {
        const intentMatch = /^(?<kind>[A-Z][A-Z0-9_]*)_INTENT$/u.exec(event.type);
        const commitMatch = /^(?<kind>[A-Z][A-Z0-9_]*)_COMMIT$/u.exec(event.type);
        const kind = intentMatch?.groups?.kind ?? commitMatch?.groups?.kind;
        if (kind === undefined) {
            throw new LoopError("RECONCILE_REQUIRED", "The event log contains an unsupported ledger event.", {
                type: event.type,
            });
        }
        const transactionId = event.payload.kind;
        if (intentMatch !== null) {
            if (transactions.has(transactionId)) {
                throw new LoopError("RECONCILE_REQUIRED", "A transaction has duplicate Intent events.", { transaction_id: transactionId });
            }
            transactions.set(transactionId, { transactionId, kind, intent: event });
            continue;
        }
        const transaction = transactions.get(transactionId);
        if (transaction === undefined || transaction.kind !== kind || transaction.commit !== undefined) {
            throw new LoopError("RECONCILE_REQUIRED", "A Commit event has no unique matching Intent.", {
                transaction_id: transactionId,
            });
        }
        transaction.commit = event;
    }
    return [...transactions.values()];
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function schemaForKind(kind) {
    if (kind === "TRANSITION" || kind === "MARKDOWN_LANGUAGE")
        return "loop";
    const schema = TRANSACTION_SCHEMAS[kind];
    if (schema === undefined) {
        throw new LoopError("RECONCILE_REQUIRED", "The transaction kind is unsupported.", { kind });
    }
    return schema;
}
function assertArtifactLoop(artifact, loopId, code) {
    if (isRecord(artifact) && Object.hasOwn(artifact, "loop_id") && artifact.loop_id !== loopId) {
        throw new LoopError(code, "The transaction artifact belongs to another Loop.", {
            expected_loop_id: loopId,
            actual_loop_id: artifact.loop_id,
        });
    }
}
function parseEnvelope(value, transaction, loopId) {
    if (!isRecord(value)) {
        throw new LoopError("RECONCILE_REQUIRED", "The committed transaction artifact is malformed.", {
            transaction_id: transaction.transactionId,
        });
    }
    const keys = Object.keys(value).sort();
    const expectedKeys = ["artifact", "base_snapshot_digest", "envelope_version", "kind", "schema_name", "state", "transaction_id"];
    if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new LoopError("RECONCILE_REQUIRED", "The committed transaction envelope has unexpected fields.", {
            transaction_id: transaction.transactionId,
        });
    }
    const schema = schemaForKind(transaction.kind);
    if (value.envelope_version !== 1
        || value.transaction_id !== transaction.transactionId
        || value.kind !== transaction.kind
        || value.schema_name !== schema
        || typeof value.base_snapshot_digest !== "string"
        || !/^[0-9a-f]{64}$/u.test(value.base_snapshot_digest)) {
        throw new LoopError("RECONCILE_REQUIRED", "The committed transaction envelope identity is invalid.", {
            transaction_id: transaction.transactionId,
        });
    }
    validateSchema(schema, value.artifact);
    assertArtifactLoop(value.artifact, loopId, "SCHEMA_INVALID");
    if (!isRecord(value.state)) {
        throw new LoopError("RECONCILE_REQUIRED", "The committed transaction state is malformed.", {
            transaction_id: transaction.transactionId,
        });
    }
    const state = value.state;
    snapshotFromState(state, transaction.commit?.sequence ?? transaction.intent.sequence, transaction.commit?.hash ?? transaction.intent.hash);
    return value;
}
async function readEnvelope(layout, transaction) {
    const path = artifactPath(layout, transaction.transactionId);
    let value;
    try {
        value = JSON.parse(await readFile(path, "utf8"));
    }
    catch (error) {
        throw new LoopError("RECONCILE_REQUIRED", "A committed event is missing its complete artifact.", {
            transaction_id: transaction.transactionId,
            cause: error instanceof Error ? error.message : String(error),
        });
    }
    const envelope = parseEnvelope(value, transaction, layout.loopId);
    if (transaction.commit === undefined)
        return envelope;
    const digest = sha256Hex(canonicalJsonBytes(envelope));
    if (transaction.commit.payload.data_digest !== digest) {
        throw new LoopError("RECONCILE_REQUIRED", "The committed artifact digest does not match its event.", {
            transaction_id: transaction.transactionId,
        });
    }
    return envelope;
}
// A child Bootstrap commits its initial parent/language. Reconstruct these two
// genesis fields from that hash-verified envelope, then verify the Intent/base digest.
async function initialLedgerSnapshot(layout, transactions) {
    const first = transactions.find(item => item.kind === "BOOTSTRAP" && item.commit !== undefined);
    const initial = await initializationSnapshot(layout);
    if (first?.kind !== "BOOTSTRAP" || first.commit === undefined)
        return initial;
    const envelope = await readEnvelope(layout, first);
    return { ...initial, parent_loop_id: envelope.state.parent_loop_id, markdown_language: envelope.state.markdown_language, task_kind: envelope.state.task_kind };
}
async function initializationSnapshot(layout) {
    const initial = initialSnapshot(layout.loopId);
    const { readInitialization } = await import("./initialization.js");
    try {
        const genesis = await readInitialization(layout.workspaceRoot, layout.loopId);
        return { ...initial, parent_loop_id: genesis.parent_loop_id, markdown_language: genesis.markdown_language, task_kind: genesis.task_kind };
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return initial;
        throw error;
    }
}
/** Validate persisted state without creating, repairing, or acquiring write locks. */
export async function readCommittedLedger(layout, options = {}) {
    const snapshot = options.allowStaleSnapshot ? null : await readSnapshot(layout.loopJson);
    const events = await readEvents(layout.eventsJsonl);
    assertEventLoop(events, layout.loopId);
    const parsed = parseTransactions(events);
    const byId = new Map(parsed.map((transaction) => [transaction.transactionId, transaction]));
    const envelopes = new Map();
    const transactions = [];
    let rebuilt = await initialLedgerSnapshot(layout, parsed);
    for (const event of events) {
        const transaction = byId.get(event.payload.kind);
        if (event.type.endsWith("_INTENT")) {
            const expected = sha256Hex(canonicalJsonBytes({
                transaction_id: transaction.transactionId,
                kind: transaction.kind,
                expected_sequence: rebuilt.last_event_sequence,
                expected_event_hash: rebuilt.last_event_hash,
                expected_snapshot_digest: snapshotDigest(rebuilt),
            }));
            if (expected !== event.payload.data_digest)
                throw new LoopError("RECONCILE_REQUIRED", "The Intent cursor is invalid.");
            if (transaction.commit !== undefined) {
                const envelope = await readEnvelope(layout, transaction);
                if (envelope.base_snapshot_digest !== snapshotDigest(rebuilt))
                    throw new LoopError("RECONCILE_REQUIRED", "The committed artifact has a stale base.");
                envelopes.set(transaction.transactionId, envelope);
            }
            rebuilt = snapshotFromState(stateOf(rebuilt), event.sequence, event.hash);
        }
        else {
            const envelope = envelopes.get(transaction.transactionId);
            rebuilt = snapshotFromState(envelope.state, event.sequence, event.hash);
            transactions.push({ kind: transaction.kind, transactionId: transaction.transactionId, artifact: envelope.artifact });
        }
    }
    if (!options.allowStaleSnapshot && (snapshotDigest(snapshot) !== snapshotDigest(rebuilt)
        || snapshotDigest(await readSnapshot(layout.loopJson)) !== snapshotDigest(snapshot)
        || eventHead(await readEvents(layout.eventsJsonl)).hash !== snapshot.last_event_hash)) {
        throw new LoopError("RECONCILE_REQUIRED", "Persisted state differs from the verified ledger or changed during observation.");
    }
    const verified = options.allowStaleSnapshot ? rebuilt : snapshot;
    return { snapshot: verified, cursor: cursorFor(verified), transactions };
}
/** Facts visible at one committed cursor; never read mutable public sidecars. */
export function checkpointFacts(view) {
    const evidence = view.transactions.filter(entry => entry.kind === "EVIDENCE").map(entry => entry.artifact.evidence_id);
    const completed = new Set();
    const workflow = view.transactions.filter(entry => entry.kind === "ANALYSIS_WORKFLOW").at(-1)?.artifact;
    if (view.snapshot.task_kind !== "IMPLEMENT") {
        for (const item of workflow?.items ?? []) {
            const latest = workflow.attempts.filter(attempt => attempt.work_item_id === item.id && attempt.stage === "VERIFY").at(-1);
            if (latest?.status === "COMPLETED" && (latest.result?.payload?.verdict === "VERIFIED" || latest.result?.payload?.verdict === "ADJUDICATED"))
                completed.add(item.id);
        }
    }
    else {
        for (const entry of view.transactions.filter(item => item.kind === "INTEGRATION")) {
            const bundle = entry.artifact;
            const result = view.transactions.filter(item => item.kind === "AGENT_RESULT").map(item => item.artifact).find(item => item.digest === bundle.result_digest);
            const request = view.transactions.filter(item => item.kind === "DISPATCH").map(item => item.artifact).find(item => item.digest === bundle.request_digest);
            if (result?.status === "COMPLETED" && request && result.request_id === request.request_id && result.work_item_id === request.work_item_id
                && result.wave_input_digest === request.wave_input_digest && result.h1_digest === request.h1_digest)
                completed.add(result.work_item_id);
        }
    }
    const lastDigest = (kind) => view.transactions.filter(entry => entry.kind === kind).at(-1)?.artifact?.digest ?? null;
    return { completed_work_item_ids: [...completed].sort(), evidence_ids: [...new Set(evidence)].sort(),
        analysis_context: view.snapshot.task_kind === "IMPLEMENT" ? null : {
            snapshot_digest: lastDigest("SOURCE_SNAPSHOT"), workflow_digest: workflow ? sha256Hex(canonicalJsonBytes(workflow)) : null,
            deliverable_digest: lastDigest("ANALYSIS_DELIVERABLE"),
        } };
}
export function nextCommittedCheckpointSequence(view) {
    return Math.max(0, ...view.transactions.filter(entry => entry.kind === "CHECKPOINT").map(entry => entry.artifact.sequence)) + 1;
}
async function assertCheckpointPublication(layout, checkpoint) {
    const path = join(layout.checkpointsRoot, `${checkpoint.sequence}.json`);
    await assertControlPath(layout.workspaceRoot, layout.loopId, path);
    try {
        const bytes = await readFile(path);
        if (!bytes.equals(Buffer.from(canonicalJsonBytes(checkpoint))))
            throw new LoopError("RECONCILE_REQUIRED", "Checkpoint publication conflicts with committed contents; preserve and inspect the existing file.", { path });
        return true;
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return false;
        throw error;
    }
}
async function publishCommittedCheckpoint(layout, checkpoint, fault) {
    if (await assertCheckpointPublication(layout, checkpoint))
        return;
    await fault?.("before-checkpoint-publication");
    await atomicWriteJson(join(layout.checkpointsRoot, `${checkpoint.sequence}.json`), checkpoint);
    await fault?.("after-checkpoint-publication");
}
async function writeAll(handle, data) {
    let offset = 0;
    while (offset < data.byteLength) {
        const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset, null);
        if (bytesWritten === 0)
            throw new Error("Ledger artifact write made no progress.");
        offset += bytesWritten;
    }
}
async function writePendingEnvelope(layout, transactionId, envelope, fault) {
    const pending = pendingPath(layout, transactionId);
    const committed = artifactPath(layout, transactionId);
    await mkdir(dirname(pending), { recursive: true });
    await mkdir(dirname(committed), { recursive: true });
    const handle = await open(pending, "wx", 0o600);
    try {
        await writeAll(handle, canonicalJsonBytes(envelope));
        await fault?.("after-artifact-temp-write");
        await handle.sync();
        await fault?.("after-artifact-sync");
    }
    finally {
        await handle.close();
    }
    await rename(pending, committed);
    await fault?.("after-artifact-rename");
    let directoryHandle;
    try {
        directoryHandle = await open(dirname(committed), "r");
        await directoryHandle.sync();
    }
    catch (error) {
        const code = errorCode(error);
        const unsupported = code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP"
            || (process.platform === "win32" && ["EPERM", "EACCES", "EISDIR", "EBADF"].includes(code ?? ""));
        if (!unsupported)
            throw error;
    }
    finally {
        await directoryHandle?.close();
    }
    return committed;
}
function transitionError(message, snapshot, to, status) {
    return new LoopError("INVALID_TRANSITION", message, {
        from_phase: snapshot.phase,
        from_status: snapshot.status,
        to_phase: to,
        to_status: status,
    });
}
function nextTransitionState(snapshot, workflow, to, status) {
    const analysisEdges = { NEW: ["ORIENTING"], ORIENTING: ["CONTRACTED"], CONTRACTED: ["ANALYZING"], ANALYZING: ["REVIEWING"], REVIEWING: ["ANALYZING", "FINALIZING"], FINALIZING: ["HANDOFF_READY"] };
    if (to !== "CANCELLED" && to !== snapshot.phase && snapshot.task_kind !== "IMPLEMENT" && !analysisEdges[snapshot.phase]?.includes(to))
        throw transitionError("Analysis tasks require their task-specific workflow edge.", snapshot, to, status);
    if (snapshot.task_kind === "IMPLEMENT" && to === "ANALYZING")
        throw transitionError("IMPLEMENT tasks cannot enter the analysis workflow.", snapshot, to, status);
    if (snapshot.status === "NON_CONVERGENT") {
        throw new LoopError("NON_CONVERGENT", "A non-convergent Loop cannot resume; create a Child Loop.", {
            phase: snapshot.phase,
        });
    }
    if (snapshot.phase === "HANDOFF_READY" || snapshot.phase === "CANCELLED") {
        throw transitionError("The Loop is in a closed terminal phase.", snapshot, to, status);
    }
    if (to === "CANCELLED" || status === "CANCELLED") {
        if (to !== "CANCELLED" || status !== "CANCELLED" || !workflow.transitions[snapshot.phase].includes("CANCELLED")) {
            throw transitionError("Cancellation must set both phase and status to CANCELLED.", snapshot, to, status);
        }
    }
    else if (status === "NON_CONVERGENT") {
        if (to !== snapshot.phase)
            throw transitionError("NON_CONVERGENT must preserve the current phase.", snapshot, to, status);
    }
    else if (OVERLAY_STATUSES.has(status)) {
        if (to !== snapshot.phase)
            throw transitionError("Status overlays must preserve the current phase.", snapshot, to, status);
    }
    else if (status === "COMPLETE") {
        if (to !== "HANDOFF_READY" || snapshot.status !== "ACTIVE" || !workflow.transitions[snapshot.phase].includes(to)) {
            throw transitionError("COMPLETE is valid only on the HANDOFF_READY workflow edge.", snapshot, to, status);
        }
    }
    else if (status === "ACTIVE") {
        if (to === snapshot.phase) {
            if (!OVERLAY_STATUSES.has(snapshot.status)) {
                throw transitionError("An ACTIVE same-phase transition must resume an overlay status.", snapshot, to, status);
            }
        }
        else if (snapshot.status !== "ACTIVE" || to === "HANDOFF_READY" || !workflow.transitions[snapshot.phase].includes(to)) {
            throw transitionError("The requested workflow edge is not legal from the current state.", snapshot, to, status);
        }
    }
    else {
        throw transitionError("The requested phase/status combination is invalid.", snapshot, to, status);
    }
    return {
        ...stateOf(snapshot),
        phase: to,
        status,
    };
}
async function quarantineFile(layout, path) {
    await mkdir(quarantineRoot(layout), { recursive: true });
    const destination = join(quarantineRoot(layout), `${path.split(/[\\/]/u).at(-1) ?? "artifact"}.quarantine-${randomUUID()}`);
    try {
        await rename(path, destination);
        return destination;
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return undefined;
        throw error;
    }
}
async function filesIn(path) {
    try {
        return (await readdir(path, { withFileTypes: true }))
            .filter((entry) => entry.isFile())
            .map((entry) => join(path, entry.name))
            .sort();
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return [];
        throw error;
    }
}
class FileLoopLedger {
    layout;
    #workflow;
    #clock;
    #lockTtlMs;
    #fault;
    constructor(layout, workflow, options) {
        this.layout = layout;
        this.#workflow = workflow;
        this.#clock = options.clock ?? systemClock;
        this.#lockTtlMs = options.lockTtlMs ?? 30_000;
        this.#fault = options.fault;
    }
    async #lease() {
        return acquireLock({
            target: this.layout.loopRoot,
            ownerId: `ledger-${process.pid}-${randomUUID()}`,
            ttlMs: this.#lockTtlMs,
            clock: this.#clock,
        });
    }
    async snapshot() {
        return readSnapshot(this.layout.loopJson);
    }
    async cursor() {
        const snapshot = await this.snapshot();
        const head = eventHead(await readEvents(this.layout.eventsJsonl));
        if (snapshot.last_event_sequence !== head.sequence || snapshot.last_event_hash !== head.hash) {
            throw new LoopError("RECONCILE_REQUIRED", "The Loop snapshot does not match the event-log head.", {
                snapshot_sequence: snapshot.last_event_sequence,
                event_sequence: head.sequence,
            });
        }
        return cursorFor(snapshot);
    }
    async #transactLocked(kind, schema, expected, writeArtifact, nextState, beforeIntent) {
        const lease = await this.#lease();
        try {
            const snapshot = await this.snapshot();
            const events = await readEvents(this.layout.eventsJsonl);
            assertEventLoop(events, this.layout.loopId);
            const head = eventHead(events);
            const current = cursorFor(snapshot);
            if (head.sequence !== current.sequence || head.hash !== current.eventHash || !cursorsEqual(current, expected)) {
                throw new LoopError("CAS_MISMATCH", "The ledger cursor changed before the transaction.", {
                    expected_sequence: expected.sequence,
                    actual_sequence: head.sequence,
                });
            }
            const committed = parseTransactions(events).filter(item => item.commit !== undefined);
            if (kind === "BOOTSTRAP") {
                const { readInitialization } = await import("./initialization.js");
                const genesis = await readInitialization(this.layout.workspaceRoot, this.layout.loopId).catch(() => { throw new LoopError("AUTHORIZATION_REQUIRED", "A verifiable initialization genesis is required."); });
                const { resolveActivation } = await import("./activation.js");
                const activation = await resolveActivation(this.layout.workspaceRoot, genesis.original_request);
                if (!activation.persistent || activation.operation !== "START" || activation.needs_clarification || activation.task_kind !== genesis.task_kind)
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Original initialization authority is no longer valid.");
                if (committed.length || snapshot.phase !== "NEW" || snapshot.status !== "ACTIVE" || snapshot.parent_loop_id !== genesis.parent_loop_id || snapshot.markdown_language !== genesis.markdown_language || snapshot.task_kind !== genesis.task_kind)
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Bootstrap is a one-time initialization operation.");
            }
            await beforeIntent?.();
            const transactionId = randomUUID();
            const intentDigest = sha256Hex(canonicalJsonBytes({
                transaction_id: transactionId,
                kind,
                expected_sequence: expected.sequence,
                expected_event_hash: expected.eventHash,
                expected_snapshot_digest: expected.snapshotDigest,
            }));
            const timestamp = this.#clock.now().toISOString();
            const intent = createEvent(this.layout, head.sequence + 1, head.hash, `${kind}_INTENT`, transactionId, intentDigest, timestamp);
            await this.#fault?.("before-intent-append");
            await lease.runExclusive(async () => appendJsonLine(this.layout.eventsJsonl, intent));
            await this.#fault?.("after-intent");
            const artifact = await writeArtifact(transactionId);
            validateSchema(schema, artifact);
            assertArtifactLoop(artifact, this.layout.loopId, "SCHEMA_INVALID");
            if (kind === "HANDOFF" && isRecord(artifact) && (artifact.task_kind ?? "IMPLEMENT") !== snapshot.task_kind)
                throw new LoopError("SCHEMA_INVALID", "Handoff task kind differs from the Loop.");
            assertEnglishMachineStrings(artifact);
            const envelopeState = nextState ?? stateOf(snapshot);
            if (kind === "HANDOFF" && isRecord(artifact) && typeof artifact.digest === "string") {
                envelopeState.handoff_digest = artifact.digest;
            }
            if (kind === "HARNESS" && isRecord(artifact) && artifact.kind === "H1"
                && typeof artifact.revision === "number" && typeof artifact.digest === "string") {
                envelopeState.current_harness_revision = artifact.revision;
                envelopeState.current_harness_digest = artifact.digest;
            }
            const envelope = {
                envelope_version: 1,
                transaction_id: transactionId,
                kind,
                schema_name: schema,
                base_snapshot_digest: expected.snapshotDigest,
                state: envelopeState,
                artifact,
            };
            const envelopeDigest = sha256Hex(canonicalJsonBytes(envelope));
            const committedArtifactPath = await lease.runExclusive(async () => (writePendingEnvelope(this.layout, transactionId, envelope, this.#fault)));
            const commit = createEvent(this.layout, intent.sequence + 1, intent.hash, `${kind}_COMMIT`, transactionId, envelopeDigest, this.#clock.now().toISOString());
            await lease.runExclusive(async () => appendJsonLine(this.layout.eventsJsonl, commit));
            await this.#fault?.("after-commit");
            const committedSnapshot = snapshotFromState(envelope.state, commit.sequence, commit.hash);
            await this.#fault?.("before-snapshot-replace");
            await lease.runExclusive(async () => atomicWriteJson(this.layout.loopJson, committedSnapshot));
            await this.#fault?.("after-snapshot-replace");
            if (kind === "CHECKPOINT")
                await lease.runExclusive(() => publishCommittedCheckpoint(this.layout, artifact, this.#fault));
            if (kind === "TRANSITION" && committedSnapshot.phase === "CANCELLED") {
                await lease.runExclusive(() => restoreCommittedPublicProjections(this.layout, this.#fault));
            }
            return {
                transactionId,
                kind: kind,
                artifact,
                artifactPath: committedArtifactPath,
                cursor: cursorFor(committedSnapshot),
                snapshot: committedSnapshot,
            };
        }
        finally {
            await lease.release();
        }
    }
    async #transact(kind, schema, expected, writeArtifact, nextState, beforeIntent) {
        const action = () => this.#transactLocked(kind, schema, expected, writeArtifact, nextState, beforeIntent);
        if (kind === "BOOTSTRAP")
            return withProjectAuthorityFence(this.layout.workspaceRoot, action);
        if (kind === "AUTHORIZATION")
            throw new LoopError("AUTHORIZATION_REQUIRED", "Use commitAuthorization with a preconstructed authorization value.");
        const requirement = { implementation: ["HARNESS", "DISPATCH", "AGENT_RESULT", "AGENT_BUNDLE", "INTEGRATION", "PLAN_REVISION"].includes(kind) };
        if (hasAuthorityFence(this.layout.workspaceRoot)) {
            await checkAuthority(this.layout.workspaceRoot, this.layout.loopId, requirement);
            return action();
        }
        return withAuthorityCommit(this.layout.workspaceRoot, this.layout.loopId, requirement, action);
    }
    async transact(kind, expected, writeArtifact) {
        if (kind === "PLAN_REVISION")
            throw new LoopError("AUTHORIZATION_REQUIRED", "Plan revisions require the guarded promotion method.");
        if (kind === "CHECKPOINT")
            throw new LoopError("AUTHORIZATION_REQUIRED", "Use commitCheckpoint with a preconstructed checkpoint value.");
        return this.#transact(kind, TRANSACTION_SCHEMAS[kind], expected, writeArtifact);
    }
    async commitCheckpoint(expected, proposed) {
        const checkpoint = validateSchema("checkpoint", JSON.parse(Buffer.from(canonicalJsonBytes(proposed)).toString("utf8")));
        assertArtifactLoop(checkpoint, this.layout.loopId, "SCHEMA_INVALID");
        const { digest, ...content } = checkpoint;
        if (digest !== sha256Hex(canonicalJsonBytes(content)) || !checkpoint.resume_entry.trim())
            throw new LoopError("SCHEMA_INVALID", "Checkpoint digest or resume entry is invalid.");
        assertEnglishMachineStrings(checkpoint);
        const preflight = async () => {
            const view = await readCommittedLedger(this.layout);
            if (!cursorsEqual(view.cursor, expected))
                throw new LoopError("CAS_MISMATCH", "The checkpoint cursor changed.");
            if (checkpoint.phase !== view.snapshot.phase || ["COMPLETE", "CANCELLED"].includes(checkpoint.status)
                || checkpoint.status !== view.snapshot.status && !["PAUSED", "BLOCKED", "NON_CONVERGENT"].includes(checkpoint.status)
                || checkpoint.sequence !== nextCommittedCheckpointSequence(view))
                throw new LoopError("INVALID_TRANSITION", "Checkpoint must preserve the current phase and use the next committed sequence.");
            const facts = checkpointFacts(view);
            if (checkpoint.evidence_ids.some(id => !facts.evidence_ids.includes(id)) || checkpoint.completed_work_item_ids.some(id => !facts.completed_work_item_ids.includes(id)))
                throw new LoopError("SCHEMA_INVALID", "Checkpoint references facts not committed at its cursor.");
            if (view.snapshot.task_kind !== "IMPLEMENT" && (!checkpoint.analysis_context || !Buffer.from(canonicalJsonBytes(checkpoint.analysis_context)).equals(Buffer.from(canonicalJsonBytes(facts.analysis_context))))
                || view.snapshot.task_kind === "IMPLEMENT" && checkpoint.analysis_context != null)
                throw new LoopError("SCHEMA_INVALID", "Checkpoint analysis context differs from its committed boundary.");
            const next = checkpoint.status === view.snapshot.status ? stateOf(view.snapshot) : nextTransitionState(view.snapshot, this.#workflow, checkpoint.phase, checkpoint.status);
            await assertCheckpointPublication(this.layout, checkpoint);
            return next;
        };
        await preflight();
        return withAuthorityCommit(this.layout.workspaceRoot, this.layout.loopId, {}, async () => {
            const next = await preflight();
            return this.#transactLocked("CHECKPOINT", "checkpoint", expected, async () => checkpoint, next, async () => {
                await checkAuthority(this.layout.workspaceRoot, this.layout.loopId);
                await preflight();
            });
        });
    }
    async commitAuthorization(expected, proposed) {
        // Copy and validate data before entering commit; never execute a caller callback.
        const grant = validateSchema("loop-authorization", JSON.parse(JSON.stringify(proposed)));
        return withProjectAuthorityFence(this.layout.workspaceRoot, () => this.#transactLocked("AUTHORIZATION", "loop-authorization", expected, async () => grant, undefined, async () => {
            const view = await readCommittedLedger(this.layout);
            const { repositoryIdentity, verifyDigest } = await import("./activation.js");
            verifyDigest(grant);
            const identity = await repositoryIdentity(this.layout.workspaceRoot);
            if (grant.loop_id !== this.layout.loopId || grant.repository_id !== identity.repositoryId || grant.repository_root !== identity.repositoryRoot || grant.task_kind !== view.snapshot.task_kind)
                throw new LoopError("AUTHORIZATION_REQUIRED", "Authorization identity differs from this Loop.");
            const priorRecord = view.transactions.filter(item => item.kind === "AUTHORIZATION").at(-1);
            if (priorRecord) {
                const prior = verifyDigest(validateSchema("loop-authorization", priorRecord.artifact));
                if (grant.authority_revision !== prior.authority_revision + 1 || ["loop_id", "task_kind", "repository_id", "repository_root", "task_scope_digest", "source", "source_policy_digest"].some(key => grant[key] !== prior[key]) || Object.keys(grant.capabilities).some(key => grant.capabilities[key] && !prior.capabilities[key]))
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Existing authority can only be reduced with continuous revision and unchanged identity/scope.");
            }
            else {
                const { readInitialization } = await import("./initialization.js");
                const genesis = await readInitialization(this.layout.workspaceRoot, this.layout.loopId).catch(() => { throw new LoopError("AUTHORIZATION_REQUIRED", "A verifiable initialization genesis is required."); });
                const { resolveActivation } = await import("./activation.js");
                const activation = await resolveActivation(this.layout.workspaceRoot, genesis.original_request);
                if (!activation.persistent || activation.operation !== "START" || activation.needs_clarification || activation.task_kind !== genesis.task_kind)
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Original initialization authority is no longer valid.");
                if (grant.source !== activation.authorization_basis || Object.keys(grant.capabilities).some(key => grant.capabilities[key] !== activation.capabilities[key]) || grant.authority_revision !== 1 || view.snapshot.phase !== "NEW" || view.snapshot.status !== "ACTIVE" || view.transactions.length !== 1 || view.transactions[0]?.kind !== "BOOTSTRAP" || grant.task_scope_digest !== genesis.task_scope_digest || grant.request_digest !== genesis.request_digest)
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Initial authority requires its exact initialization window and original scope.");
            }
        }));
    }
    async #committedEnvelopes(kind) {
        const events = await readEvents(this.layout.eventsJsonl);
        assertEventLoop(events, this.layout.loopId);
        const matching = parseTransactions(events)
            .filter((transaction) => transaction.kind === kind && transaction.commit !== undefined);
        return Promise.all(matching.map(async (transaction) => readEnvelope(this.layout, transaction)));
    }
    async #assertLifecyclePrerequisite(snapshot, to, status) {
        if (status === "NON_CONVERGENT") {
            const checkpoints = await this.#committedEnvelopes("CHECKPOINT");
            const matching = checkpoints.some((envelope) => isRecord(envelope.artifact)
                && envelope.artifact.loop_id === this.layout.loopId
                && envelope.artifact.phase === snapshot.phase
                && envelope.artifact.status === "NON_CONVERGENT");
            if (!matching) {
                throw transitionError("NON_CONVERGENT requires a committed checkpoint for the current Loop and phase.", snapshot, to, status);
            }
        }
        if (to === "HANDOFF_READY" && status === "COMPLETE") {
            const handoffs = await this.#committedEnvelopes("HANDOFF");
            const matching = snapshot.handoff_digest !== null && handoffs.some((envelope) => isRecord(envelope.artifact)
                && envelope.artifact.loop_id === this.layout.loopId
                && envelope.artifact.digest === snapshot.handoff_digest);
            if (!matching) {
                throw transitionError("COMPLETE requires a committed Handoff matching the snapshot handoff digest.", snapshot, to, status);
            }
        }
    }
    async transition(to, status, expected) {
        const snapshot = await this.snapshot();
        if (!cursorsEqual(cursorFor(snapshot), expected)) {
            throw new LoopError("CAS_MISMATCH", "The snapshot changed before transition validation.");
        }
        const nextState = nextTransitionState(snapshot, this.#workflow, to, status);
        await this.#assertLifecyclePrerequisite(snapshot, to, status);
        const artifact = snapshotFromState(nextState, snapshot.last_event_sequence, snapshot.last_event_hash);
        const committed = await this.#transact("TRANSITION", "loop", expected, async () => artifact, nextState);
        return committed.snapshot;
    }
    async transitionPlanRevision(candidateDigest, expected) {
        const snapshot = await this.snapshot();
        if (!cursorsEqual(cursorFor(snapshot), expected))
            throw new LoopError("CAS_MISMATCH", "The revision cursor changed.");
        if (snapshot.status !== "PAUSED" || ["HANDOFF_READY", "CANCELLED"].includes(snapshot.phase) || snapshot.current_harness_digest === null)
            throw new LoopError("AUTHORIZATION_REQUIRED", "Only an open paused Loop with a sealed Harness can promote a plan revision.");
        const nextState = { ...stateOf(snapshot), phase: "PLANNED", status: "ACTIVE", current_harness_digest: null, handoff_digest: null };
        let receipt;
        return this.#transact("PLAN_REVISION", "plan-revision", expected, async () => receipt, nextState, async () => {
            receipt = await validatePlanRevisionPromotion(this.layout.workspaceRoot, this.layout.loopId, candidateDigest);
        });
    }
    async setMarkdownLanguage(language, expected) {
        const snapshot = await this.snapshot();
        if (!cursorsEqual(cursorFor(snapshot), expected)) {
            throw new LoopError("CAS_MISMATCH", "The snapshot changed before the Markdown language update.");
        }
        if (snapshot.status === "NON_CONVERGENT") {
            throw new LoopError("NON_CONVERGENT", "A non-convergent Loop cannot change its Markdown language; create a Child Loop.", {
                phase: snapshot.phase,
            });
        }
        if (snapshot.phase === "HANDOFF_READY" || snapshot.phase === "CANCELLED") {
            throw new LoopError("INVALID_TRANSITION", "A closed terminal Loop cannot change its Markdown language.", {
                phase: snapshot.phase,
            });
        }
        await checkAuthority(this.layout.workspaceRoot, this.layout.loopId);
        if (snapshot.markdown_language === language)
            return snapshot;
        const nextState = { ...stateOf(snapshot), markdown_language: language };
        const artifact = snapshotFromState(nextState, snapshot.last_event_sequence, snapshot.last_event_hash);
        const committed = await this.#transact("MARKDOWN_LANGUAGE", "loop", expected, async () => artifact, nextState);
        return committed.snapshot;
    }
    async recover() {
        const verifyRecoveryIdentity = async () => {
            const view = await readCommittedLedger(this.layout, { allowStaleSnapshot: true }).catch((error) => {
                if (error instanceof LoopError && error.code === "SCHEMA_INVALID" && error.details.schema === "loop-authorization")
                    throw new LoopError("AUTHORIZATION_REQUIRED", "Unsupported authorization cannot be reconstructed; start a fresh Loop and preserve the existing evidence.");
                throw error;
            });
            if (view.transactions.some(item => item.kind === "AUTHORIZATION")) {
                // This validates v3 identity/digests and committed facts, not live write
                // authority. Terminal or revoked grants must still permit reconstruction.
                const { readLoopAuthority } = await import("./activation.js");
                await readLoopAuthority(this.layout.workspaceRoot, this.layout.loopId, { allowStaleSnapshot: true });
            }
        };
        await verifyRecoveryIdentity();
        return withProjectAuthorityFence(this.layout.workspaceRoot, async () => {
            await verifyRecoveryIdentity();
            return this.#recoverLocked();
        });
    }
    async #recoverLocked() {
        const lease = await this.#lease();
        try {
            const events = await readEvents(this.layout.eventsJsonl);
            assertEventLoop(events, this.layout.loopId);
            const transactions = parseTransactions(events);
            const committed = transactions.filter((transaction) => transaction.commit !== undefined);
            let rebuilt = await initialLedgerSnapshot(this.layout, transactions);
            const transactionsById = new Map(transactions.map((transaction) => [transaction.transactionId, transaction]));
            const envelopes = new Map();
            for (const event of events) {
                const transaction = transactionsById.get(event.payload.kind);
                if (transaction === undefined)
                    throw new Error("Parsed transaction invariant failed.");
                if (event.type.endsWith("_INTENT")) {
                    const expectedIntentDigest = sha256Hex(canonicalJsonBytes({
                        transaction_id: transaction.transactionId,
                        kind: transaction.kind,
                        expected_sequence: rebuilt.last_event_sequence,
                        expected_event_hash: rebuilt.last_event_hash,
                        expected_snapshot_digest: snapshotDigest(rebuilt),
                    }));
                    if (event.payload.data_digest !== expectedIntentDigest) {
                        throw new LoopError("RECONCILE_REQUIRED", "An Intent does not match its expected ledger cursor.", {
                            transaction_id: transaction.transactionId,
                        });
                    }
                    if (transaction.commit !== undefined) {
                        const envelope = await readEnvelope(this.layout, transaction);
                        if (envelope.base_snapshot_digest !== snapshotDigest(rebuilt)) {
                            throw new LoopError("RECONCILE_REQUIRED", "A committed transaction has a stale base snapshot.", {
                                transaction_id: transaction.transactionId,
                            });
                        }
                        envelopes.set(transaction.transactionId, envelope);
                    }
                    rebuilt = snapshotFromState(stateOf(rebuilt), event.sequence, event.hash);
                    continue;
                }
                const envelope = envelopes.get(transaction.transactionId);
                if (envelope === undefined)
                    throw new Error("Committed transaction envelope invariant failed.");
                rebuilt = snapshotFromState(envelope.state, event.sequence, event.hash);
            }
            let existing;
            try {
                existing = await readSnapshot(this.layout.loopJson);
            }
            catch (error) {
                if (!(error instanceof LoopError) || error.code !== "RECONCILE_REQUIRED")
                    throw error;
            }
            const snapshotRebuilt = existing === undefined || snapshotDigest(existing) !== snapshotDigest(rebuilt);
            if (snapshotRebuilt) {
                await lease.runExclusive(async () => atomicWriteJson(this.layout.loopJson, rebuilt));
            }
            const committedIds = new Set(committed.map((transaction) => transaction.transactionId));
            const quarantined = [];
            for (const path of await filesIn(pendingRoot(this.layout))) {
                const destination = await lease.runExclusive(async () => quarantineFile(this.layout, path));
                if (destination !== undefined)
                    quarantined.push(destination);
            }
            for (const path of await filesIn(artifactRoot(this.layout))) {
                const transactionId = path.split(/[\\/]/u).at(-1)?.replace(/\.json$/u, "");
                if (transactionId !== undefined && !committedIds.has(transactionId)) {
                    const destination = await lease.runExclusive(async () => quarantineFile(this.layout, path));
                    if (destination !== undefined)
                        quarantined.push(destination);
                }
            }
            // Public checkpoint files are fixed projections of COMMIT-bound artifacts.
            // Replay keeps each old envelope.state verbatim; artifact.status is not a transition.
            for (const transaction of committed.filter(entry => entry.kind === "CHECKPOINT")) {
                const checkpoint = envelopes.get(transaction.transactionId).artifact;
                await lease.runExclusive(() => publishCommittedCheckpoint(this.layout, checkpoint));
            }
            await lease.runExclusive(() => restoreCommittedPublicProjections(this.layout));
            return {
                committedTransactions: committed.map((transaction) => transaction.transactionId),
                abandonedTransactions: transactions
                    .filter((transaction) => transaction.commit === undefined)
                    .map((transaction) => transaction.transactionId),
                quarantinedArtifacts: quarantined,
                snapshotRebuilt,
            };
        }
        finally {
            await lease.release();
        }
    }
}
async function loadWorkflow() {
    const moduleDirectory = fileURLToPath(new URL(".", import.meta.url));
    const candidates = [
        join(moduleDirectory, "..", "..", "assets", "loop-engineering", "workflow-spec.json"),
        join(moduleDirectory, "..", "..", "..", "assets", "loop-engineering", "workflow-spec.json"),
    ];
    for (const candidate of candidates) {
        try {
            return validateSchema("workflow-spec", JSON.parse(await readFile(candidate, "utf8")));
        }
        catch (error) {
            if (errorCode(error) !== "ENOENT")
                throw error;
        }
    }
    throw new LoopError("SCHEMA_INVALID", "Workflow specification was not found.");
}
/** Fixed projections of committed facts, never an authorization to run a writer.
 * Handoff-bound Markdown remains immutable. Recovery cannot invent a missing task.
 */
async function restoreCommittedPublicProjections(layout, fault) {
    const view = await readCommittedLedger(layout);
    const grant = view.transactions.filter(item => item.kind === "AUTHORIZATION").at(-1)?.artifact;
    if (!grant || view.snapshot.handoff_digest !== null)
        return;
    // Initial publication may stop between either sidecar. Both recovery paths
    // require current authority; committed terminal projections remain repairable.
    if (view.snapshot.phase !== "CANCELLED") {
        try {
            await checkAuthority(layout.workspaceRoot, layout.loopId, { closeout: true });
        }
        catch (authorityError) {
            if (authorityError instanceof LoopError && authorityError.code === "AUTHORIZATION_REQUIRED")
                return;
            throw authorityError;
        }
    }
    const narrativeFile = join(layout.loopRoot, "narrative.json");
    await assertDedicatedPath(layout.workspaceRoot, narrativeFile);
    await assertDedicatedPath(layout.workspaceRoot, layout.loopMarkdown);
    let narrative;
    let restoreInitializationNarrative = false;
    try {
        narrative = JSON.parse(await readFile(narrativeFile, "utf8"));
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
        // Only an interrupted initial publication has a fully recoverable narrative:
        // derive it from verified genesis and committed transitions, never a callback.
        if (!["NEW", "ORIENTING"].includes(view.snapshot.phase) || view.snapshot.status !== "ACTIVE"
            || view.transactions.some(item => !["BOOTSTRAP", "AUTHORIZATION", "TRANSITION"].includes(item.kind))
            || view.transactions.filter(item => item.kind === "AUTHORIZATION").length !== 1)
            return;
        const { readInitialization } = await import("./initialization.js");
        const genesis = await readInitialization(layout.workspaceRoot, layout.loopId);
        narrative = { task: genesis.task, journey: [] };
        restoreInitializationNarrative = true;
    }
    if (typeof narrative.task !== "string" || sha256Hex(narrative.task) !== grant.task_scope_digest)
        throw new LoopError("RECONCILE_REQUIRED", "Public projection task differs from the committed scope.");
    const terminal = view.snapshot.phase === "CANCELLED";
    let markdownMissing = false;
    try {
        await readFile(layout.loopMarkdown);
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
        markdownMissing = true;
    }
    if (!terminal && !markdownMissing && !restoreInitializationNarrative)
        return;
    const journey = view.transactions.filter(item => item.kind === "TRANSITION").map(item => {
        const state = item.artifact;
        return `Transitioned to ${state.phase} (${state.status}).`;
    });
    const projected = { task: narrative.task, journey };
    if (terminal || restoreInitializationNarrative) {
        const bytes = new TextEncoder().encode(JSON.stringify(projected));
        if (restoreInitializationNarrative || !Buffer.from(bytes).equals(await readFile(narrativeFile)))
            await atomicWriteFile(narrativeFile, bytes);
        await fault?.("after-terminal-narrative");
    }
    const markdown = renderLoopMarkdown({ loopId: layout.loopId, phase: view.snapshot.phase, status: view.snapshot.status,
        problemAndContract: [projected.task], designAndSafetyInvariants: [], outOfScope: [], tasks: [projected.task], report: [], verification: [], reviewAndResidualRisk: [], journeyLog: journey, evidenceDigests: [], manifests: [] }, view.snapshot.markdown_language);
    if (markdownMissing || await readFile(layout.loopMarkdown, "utf8") !== markdown)
        await atomicWriteFile(layout.loopMarkdown, new TextEncoder().encode(markdown));
    if (terminal)
        await fault?.("after-terminal-markdown");
}
export async function openLedger(layout, options = {}) {
    await mkdir(layout.loopRoot, { recursive: true });
    const ledger = new FileLoopLedger(layout, await loadWorkflow(), options);
    try {
        validateSchema("loop", JSON.parse(await readFile(layout.loopJson, "utf8")));
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
        const lease = await acquireLock({
            target: layout.loopRoot,
            ownerId: `ledger-init-${process.pid}-${randomUUID()}`,
            ttlMs: options.lockTtlMs ?? 30_000,
            clock: options.clock ?? systemClock,
        });
        let needsRecovery = false;
        try {
            await lease.runExclusive(async () => {
                await mkdir(pendingRoot(layout), { recursive: true });
                await mkdir(artifactRoot(layout), { recursive: true });
                try {
                    validateSchema("loop", JSON.parse(await readFile(layout.loopJson, "utf8")));
                    return;
                }
                catch (readError) {
                    if (errorCode(readError) !== "ENOENT")
                        throw readError;
                }
                const events = await readEvents(layout.eventsJsonl);
                if (events.length > 0) {
                    needsRecovery = true;
                    return;
                }
                await options.fault?.("before-snapshot-replace");
                await atomicWriteJson(layout.loopJson, await initializationSnapshot(layout));
                await options.fault?.("after-snapshot-replace");
            });
        }
        finally {
            await lease.release();
        }
        if (needsRecovery)
            await ledger.recover();
    }
    return ledger;
}
//# sourceMappingURL=ledger.js.map