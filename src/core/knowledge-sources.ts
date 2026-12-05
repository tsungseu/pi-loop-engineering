import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import type { ContentManifest, EvidenceRecord } from "../contracts/harness.js";
import type { Checkpoint, FinalHandoff } from "../contracts/release.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { verifyDigest } from "./activation.js";
import { evidencePaths } from "./evidence.js";
import { digestEvidenceIndex } from "./handoff.js";
import { readCommittedLedger } from "./ledger.js";
import { assertContained, resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";
import { readCurrentSourceSnapshot } from "./subject-snapshot.js";
import { readCurrentAnalysisDeliverable, analysisReviewSubject } from "./analysis-deliverable.js";
import { evaluateReviewRound, readReviewRounds, reviewSubjectDigest } from "./review-rounds.js";

export interface EvidenceReference { loop_id: LoopId; kind: "HANDOFF" | "CHECKPOINT" | "EVIDENCE"; id: string; digest: Digest }

/** Historical byte integrity, not a claim that the current source tree passed. */
export async function readVerifiedEvidence(workspace: string, loopId: LoopId, id: string): Promise<EvidenceRecord> {
  const layout = resolveLayout(workspace, loopId);
  const paths = evidencePaths(layout, id);
  await assertContained(workspace, paths.root);
  const view = await readCommittedLedger(layout);
  const records = view.transactions.filter((entry) => entry.kind === "EVIDENCE").map((entry) => validateSchema<EvidenceRecord>("evidence", entry.artifact)).filter((record) => record.evidence_id === id);
  if (records.length !== 1) throw new LoopError("SCHEMA_INVALID", "Evidence must have one committed source record.", { evidence_id: id });
  const record = records[0]!;
  const disk = validateSchema<EvidenceRecord>("evidence", JSON.parse(await readFile(paths.record, "utf8")));
  if (record.loop_id !== loopId || sha256Hex(canonicalJsonBytes(record)) !== sha256Hex(canonicalJsonBytes(disk))) throw new LoopError("HARNESS_DRIFT", "Historical evidence differs from its commitment.");
  const manifest = verifyDigest(validateSchema<ContentManifest>("manifest", JSON.parse(await readFile(paths.manifest, "utf8"))));
  if (manifest.kind !== "artifact" || manifest.digest !== record.artifact_manifest_digest) throw new LoopError("HARNESS_DRIFT", "Historical artifact manifest changed.");
  for (const [path, digest] of record.kind === "COMMAND" ? [[record.stdout_path, record.stdout_digest], [record.stderr_path, record.stderr_digest]] as const : []) {
    await assertContained(paths.root, path);
    if (!(await lstat(path)).isFile() || sha256Hex(await readFile(path)) !== digest) throw new LoopError("HARNESS_DRIFT", "Historical command output changed.");
  }
  for (const entry of manifest.entries) {
    const path = await assertContained(workspace, resolve(workspace, entry.path));
    if (entry.kind !== "file" || !(await lstat(path)).isFile() || sha256Hex(await readFile(path)) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Historical artifact changed.");
  }
  return record;
}

export async function readCompletedSource(workspace: string, loopId: LoopId): Promise<FinalHandoff> {
  const layout = resolveLayout(workspace, loopId);
  await assertContained(workspace, layout.loopRoot);
  const view = await readCommittedLedger(layout);
  if (view.snapshot.phase !== "HANDOFF_READY" || view.snapshot.status !== "COMPLETE") throw new LoopError("INVALID_TRANSITION", "Knowledge sources require a completed Loop (HANDOFF_READY + COMPLETE).");
  const entries = view.transactions.filter((entry) => entry.kind === "HANDOFF");
  if (entries.length !== 1) throw new LoopError("STALE_HANDOFF", "A completed source needs one committed Handoff.");
  const handoff = verifyDigest(validateSchema<FinalHandoff>("handoff", entries[0]!.artifact));
  const disk = verifyDigest(validateSchema<FinalHandoff>("handoff", JSON.parse(await readFile(layout.handoffJson, "utf8"))));
  if (handoff.loop_id !== loopId || handoff.digest !== view.snapshot.handoff_digest || sha256Hex(canonicalJsonBytes(handoff)) !== sha256Hex(canonicalJsonBytes(disk))) throw new LoopError("STALE_HANDOFF", "Handoff content drifted from the completed ledger.");
  if (handoff.schema_version === 1) {
    if (await digestEvidenceIndex(layout.evidenceRoot) !== handoff.evidence_manifest_digest) throw new LoopError("HARNESS_DRIFT", "Handoff evidence index changed.");
  } else {
    // Historical analysis integrity is independent of whether today's source has changed.
    const snapshot = await readCurrentSourceSnapshot(workspace, loopId);
    const deliverable = await readCurrentAnalysisDeliverable(workspace, loopId);
    if (snapshot.digest !== handoff.snapshot_digest || deliverable.digest !== handoff.deliverable_digest
        || deliverable.snapshot_digest !== snapshot.digest || handoff.authorization_digest !== snapshot.authorization_digest
        || deliverable.authorization_digest !== handoff.authorization_digest || handoff.task_scope_digest !== snapshot.task_scope_digest
        || deliverable.task_scope_digest !== handoff.task_scope_digest || deliverable.task_kind !== handoff.task_kind
        || snapshot.task_kind !== handoff.task_kind) throw new LoopError("HARNESS_DRIFT", "Analysis Handoff source binding changed.");
    for (const [path, content] of [[join(layout.loopRoot, "snapshots", `${snapshot.digest}.json`), snapshot],
      [join(layout.loopRoot, "reports", `${deliverable.digest}.json`), deliverable]] as const) {
      await assertContained(workspace, path);
      if (sha256Hex(canonicalJsonBytes(JSON.parse(await readFile(path, "utf8")))) !== sha256Hex(canonicalJsonBytes(content))) throw new LoopError("HARNESS_DRIFT", "Historical analysis artifact changed.");
    }
    if (sha256Hex(await readFile(join(layout.loopRoot, "reports", `${deliverable.digest}.md`))) !== deliverable.content_digest) throw new LoopError("HARNESS_DRIFT", "Historical report changed.");
    let reviewFound = false;
    for (const gate of await readdir(join(layout.loopRoot, "review-rounds"), { withFileTypes: true })) {
      if (!gate.isDirectory()) continue;
      for (const round of await readReviewRounds(workspace, loopId, gate.name)) {
        if (round.digest === handoff.review_round_digest && round.gate === "FINAL_DELIVERABLE"
            && round.subjectDigest === reviewSubjectDigest(analysisReviewSubject(deliverable)) && evaluateReviewRound(round).kind === "PASS") reviewFound = true;
      }
    }
    if (!reviewFound) throw new LoopError("HARNESS_DRIFT", "Historical analysis review receipt is missing or invalid.");
  }
  for (const entry of view.transactions.filter((entry) => entry.kind === "EVIDENCE")) {
    const evidence = validateSchema<EvidenceRecord>("evidence", entry.artifact);
    await readVerifiedEvidence(workspace, loopId, evidence.evidence_id);
  }
  return handoff;
}

export async function readCheckpointSource(workspace: string, loopId: LoopId, digest?: Digest): Promise<Checkpoint> {
  const layout = resolveLayout(workspace, loopId);
  await assertContained(workspace, layout.loopRoot);
  const view = await readCommittedLedger(layout);
  const records = view.transactions.filter((entry) => entry.kind === "CHECKPOINT").map((entry) => verifyDigest(validateSchema<Checkpoint>("checkpoint", entry.artifact)));
  const checkpoint = digest ? records.find((item) => item.digest === digest) : records.at(-1);
  if (!checkpoint || checkpoint.loop_id !== loopId || !["PAUSED", "BLOCKED"].includes(checkpoint.status)) throw new LoopError("INVALID_TRANSITION", "Recap requires a committed PAUSED or BLOCKED checkpoint.");
  const disk = verifyDigest(validateSchema<Checkpoint>("checkpoint", JSON.parse(await readFile(join(layout.checkpointsRoot, `${checkpoint.sequence}.json`), "utf8"))));
  if (sha256Hex(canonicalJsonBytes(disk)) !== sha256Hex(canonicalJsonBytes(checkpoint))) throw new LoopError("SCHEMA_INVALID", "Checkpoint bytes differ from their commitment.");
  for (const id of checkpoint.evidence_ids) await readVerifiedEvidence(workspace, loopId, id);
  return checkpoint;
}

export async function verifyEvidenceReference(workspace: string, ref: EvidenceReference): Promise<void> {
  let digest: Digest;
  if (ref.kind === "HANDOFF") {
    if (ref.id !== ref.loop_id) throw new LoopError("SCHEMA_INVALID", "Handoff reference id must equal its Loop id.");
    digest = (await readCompletedSource(workspace, ref.loop_id)).digest;
  } else if (ref.kind === "CHECKPOINT") {
    const record = await readCheckpointSource(workspace, ref.loop_id, ref.digest);
    if (ref.id !== String(record.sequence)) throw new LoopError("SCHEMA_INVALID", "Checkpoint reference sequence differs.");
    digest = record.digest;
  } else digest = sha256Hex(canonicalJsonBytes(await readVerifiedEvidence(workspace, ref.loop_id, ref.id)));
  if (digest !== ref.digest) throw new LoopError("SCHEMA_INVALID", "Evidence reference does not match verified bytes.");
}
