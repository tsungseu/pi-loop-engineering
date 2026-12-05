import { withAuthorityCommit } from "./authority-fence.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { LoopError, sha256Hex, type Digest } from "../contracts/domain.js";
import type { KnowledgeProposal } from "../contracts/release.js";
import type { KnowledgeCandidate, KnowledgeReview, KnowledgeReviewInput, KnowledgeReviewRole, KnowledgeScope, KnowledgeQuery, PrepareKnowledgeInput, ProjectKnowledgeEntry, ProjectKnowledgeManifest } from "../contracts/project-knowledge.js";
import { capabilityPermission, repositoryIdentity, verifyDigest } from "./activation.js";
import { assertEnglishMachineStrings, atomicWriteFile, atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { readProposal, transitionProposal, type ProposalReview } from "./knowledge.js";
import { readCompletedSource, verifyEvidenceReference } from "./knowledge-sources.js";
import { acquireLock } from "./lock.js";
import { readProjectPolicy } from "./project-policy.js";
import { assertDedicatedPath, parseLoopId, resolveLayout } from "./paths.js";
import { validateSchema, type SchemaName } from "./schema.js";

function seal<T extends object>(record: T): T & { digest: Digest } { return { ...record, digest: sha256Hex(canonicalJsonBytes(record)) }; }
function fail(message: string): never { throw new LoopError("SCHEMA_INVALID", message); }
function cas(message: string): never { throw new LoopError("CAS_MISMATCH", message); }
function root(workspace: string): string { return join(resolveLayout(workspace).stateRoot, "knowledge"); }
function digest(value: string): Digest { if (!/^[0-9a-f]{64}$/u.test(value)) fail("Invalid knowledge digest."); return value as Digest; }
function candidatePath(workspace: string, id: string): string { return join(root(workspace), "candidates", `${digest(id)}.json`); }
function reviewPath(workspace: string, id: string): string { return join(root(workspace), "reviews", `${digest(id)}.json`); }
function entryPath(workspace: string, id: string, hash: string): string { return join(root(workspace), "entries", parseLoopId(id), `${digest(hash)}.json`); }
function manifestPath(workspace: string): string { return join(root(workspace), "state", "manifest.json"); }
interface KnowledgeGateSlot { schema_version: 1; lineage_digest: Digest; round: number; candidate_digest: Digest; digest: Digest }
function knowledgeLineage(candidate: KnowledgeCandidate, proposal: KnowledgeProposal): Digest {
  // The normalized lesson and verified Handoff sources are stable across renamed
  // proposals, candidates, authors, topics, scopes, sessions and knowledge versions.
  return sha256Hex(canonicalJsonBytes({ repository_id: candidate.repository_id,
    lesson: proposal.content.lesson.trim().replace(/\s+/gu, " ").toLowerCase(),
    sources: [...proposal.source_handoff_digests].sort(), operation: candidate.operation,
    targets: [...candidate.target_entry_ids].sort() }));
}
function gateSlotPath(workspace: string, lineage: Digest, round: number): string {
  return join(root(workspace), "review-gates", lineage, `round-${round}.json`);
}
async function readGateSlots(workspace: string, lineage: Digest): Promise<KnowledgeGateSlot[]> {
  const slots: KnowledgeGateSlot[] = [];
  for (const round of [1, 2]) {
    const path = gateSlotPath(workspace, lineage, round);
    await assertDedicatedPath(workspace, path);
    try {
      const slot = verifyDigest(JSON.parse(await readFile(path, "utf8"))) as KnowledgeGateSlot;
      if (slot.schema_version !== 1 || slot.lineage_digest !== lineage || slot.round !== round || slots.length !== round - 1) fail("Knowledge review lineage has an invalid round chain.");
      digest(slot.candidate_digest);
      slots.push(slot);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return slots;
}
async function assertCurrentCandidate(workspace: string, candidate: KnowledgeCandidate, proposal: KnowledgeProposal): Promise<void> {
  const slots = await readGateSlots(workspace, knowledgeLineage(candidate, proposal));
  if (slots.at(-1)?.candidate_digest !== candidate.digest || slots.at(-1)?.round !== candidate.review_round) cas("Knowledge candidate is not the current immutable review round.");
}
function relativePath(path: string): string {
  if (typeof path !== "string" || !path.trim() || isAbsolute(path) || path.includes("\\") || path.split("/").includes("..") || posix.normalize(path) !== path || path.startsWith(".ai-loop") || path.startsWith(".git") || path.startsWith(".codex")) fail("Knowledge dependencies and scope must use normalized project-relative paths outside control directories.");
  return path;
}
function validateScope(scope: KnowledgeScope): void { for (const path of scope.path_prefixes) relativePath(path); }
async function readRecord<T extends { digest: Digest }>(workspace: string, path: string, schema: SchemaName): Promise<T> {
  await assertDedicatedPath(workspace, path);
  return verifyDigest(validateSchema<T>(schema, JSON.parse(await readFile(path, "utf8"))));
}
async function immutable(workspace: string, path: string, value: { digest: Digest }): Promise<void> {
  await assertDedicatedPath(workspace, path);
  try {
    const old = JSON.parse(await readFile(path, "utf8"));
    if (sha256Hex(canonicalJsonBytes(old)) !== sha256Hex(canonicalJsonBytes(value))) cas("Immutable knowledge artifact already exists with different bytes.");
    return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  await atomicWriteJson(path, value);
}
async function locked<T>(workspace: string, action: () => Promise<T>): Promise<T> {
  const target = join(root(workspace), "state", "commit");
  await assertDedicatedPath(workspace, target);
  await mkdir(dirname(target), { recursive: true });
  const lease = await acquireLock({ target, ownerId: `knowledge-${randomUUID()}`, ttlMs: 60_000 });
  try { return await lease.runExclusive(action); } finally { await lease.release(); }
}
export async function readProjectKnowledgeManifest(workspace: string): Promise<ProjectKnowledgeManifest> {
  const identity = await repositoryIdentity(workspace);
  let manifest: ProjectKnowledgeManifest;
  try { manifest = await readRecord(workspace, manifestPath(workspace), "project-knowledge-manifest"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return seal({ schema_version: 1 as const, repository_id: identity.repositoryId, revision: 0, entries: [] });
  }
  if (manifest.repository_id !== identity.repositoryId || new Set(manifest.entries.map(x => x.entry_id)).size !== manifest.entries.length || new Set(manifest.entries.map(x => x.candidate_digest)).size !== manifest.entries.length) fail("Knowledge manifest identity or unique entry binding is invalid.");
  return manifest;
}
export function proposalContentDigest(proposal: KnowledgeProposal): Digest {
  return sha256Hex(canonicalJsonBytes({ proposal_id: proposal.proposal_id, proposal_type: proposal.proposal_type,
    source_loop_ids: proposal.source_loop_ids, source_handoff_digests: proposal.source_handoff_digests,
    content: proposal.content ?? null, explicit_user_correction: proposal.explicit_user_correction,
    correction_provenance: proposal.correction_provenance, counterexamples: proposal.counterexamples }));
}
async function dependencies(workspace: string, candidate: Pick<KnowledgeCandidate, "dependencies" | "scope">): Promise<void> {
  validateScope(candidate.scope);
  for (const dependency of candidate.dependencies) {
    const path = join(workspace, relativePath(dependency.path));
    await assertDedicatedPath(workspace, path);
    if (!(await lstat(path)).isFile() || sha256Hex(await readFile(path)) !== dependency.digest) throw new LoopError("HARNESS_DRIFT", "Project knowledge dependency changed.", { path: dependency.path });
  }
}
async function verifyCandidate(workspace: string, candidate: KnowledgeCandidate, prompt = ""): Promise<KnowledgeProposal> {
  const identity = await repositoryIdentity(workspace);
  if (candidate.repository_id !== identity.repositoryId) fail("Project knowledge belongs to another repository.");
  const permission = await capabilityPermission(workspace, candidate.authority_loop_id, "knowledge_adoption", prompt);
  if (!permission.authorized || permission.authorization_digest !== candidate.authorization_digest || permission.policy_digest !== candidate.policy_digest) throw new LoopError("AUTHORIZATION_REQUIRED", "Project knowledge authority was denied, revoked, or changed.");
  if (!candidate.source_handoffs.some(x => x.loop_id === candidate.authority_loop_id)) fail("Knowledge authority must belong to a completed source Loop.");
  const proposal = await readProposal(workspace, candidate.proposal_id);
  if (proposal.schema_version !== 2 || proposal.proposal_type !== "PROJECT_KNOWLEDGE" || !proposal.content || proposalContentDigest(proposal) !== candidate.proposal_content_digest || sha256Hex(canonicalJsonBytes(proposal.content)) !== sha256Hex(canonicalJsonBytes(candidate.content))) fail("Knowledge candidate no longer matches the source proposal.");
  if (["REJECTED", "SUPERSEDED", "REVISE"].includes(proposal.status)) throw new LoopError("INVALID_TRANSITION", "Rejected, superseded, or revision-requested proposals cannot supply accepted knowledge.");
  if (candidate.source_handoffs.length !== proposal.source_loop_ids.length) fail("Candidate source coverage differs from its proposal.");
  for (const source of candidate.source_handoffs) {
    const handoff = await readCompletedSource(workspace, source.loop_id);
    if (handoff.digest !== source.digest || !proposal.source_loop_ids.includes(source.loop_id) || !proposal.source_handoff_digests.includes(source.digest)) throw new LoopError("STALE_HANDOFF", "Knowledge source differs from its reviewed Handoff.");
  }
  for (const ref of candidate.content.evidence_refs) await verifyEvidenceReference(workspace, ref);
  await dependencies(workspace, candidate);
  const policy = await readProjectPolicy(resolveLayout(workspace));
  const riskLevels = { LOW: 0, MEDIUM: 1, HIGH: 2 };
  if (policy && riskLevels[candidate.risk_class] < riskLevels[policy.risk_class]) fail("Knowledge risk classification cannot downgrade the project policy.");
  if (candidate.risk_class === "HIGH" && candidate.category === "PROCEDURE") throw new LoopError("AUTHORIZATION_REQUIRED", "High-risk executable procedures cannot be automatically adopted as project knowledge.");
  if ((candidate.operation === "ADOPT") !== (candidate.target_entry_ids.length === 0)) fail("Adoption must have no targets; correction, merge, and revocation require explicit targets.");
  if (candidate.operation === "MERGE" && candidate.target_entry_ids.length < 2) fail("A merge requires at least two explicit entries.");
  return proposal;
}
export async function prepareKnowledgeCandidate(workspace: string, input: PrepareKnowledgeInput): Promise<KnowledgeCandidate> {
  const keys = ["authority_loop_id", "proposal_id", "author_actors", "author_session_ids", "risk_class", "category", "topic_key", "scope", "dependencies", "operation", "target_entry_ids", "review_round", "prompt"];
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key)) || (input.prompt !== undefined && typeof input.prompt !== "string")) fail("Invalid knowledge candidate request fields.");
  const { prompt, review_round, ...fields } = input;
  const permission = await capabilityPermission(workspace, parseLoopId(input.authority_loop_id), "knowledge_adoption", prompt ?? "");
  if (!permission.authorized || !permission.authorization_digest) throw new LoopError("AUTHORIZATION_REQUIRED", "Knowledge adoption requires a committed current-version scoped capability.");
  const proposal = await readProposal(workspace, input.proposal_id);
  const sources = await Promise.all(proposal.source_loop_ids.map(async loop_id => ({ loop_id, digest: (await readCompletedSource(workspace, loop_id)).digest })));
  const candidate = validateSchema<KnowledgeCandidate>("project-knowledge-candidate", seal({ ...fields, schema_version: 1,
    repository_id: (await repositoryIdentity(workspace)).repositoryId, authorization_digest: permission.authorization_digest,
    policy_digest: permission.policy_digest, proposal_content_digest: proposalContentDigest(proposal), source_handoffs: sources,
    knowledge_version: (await readProjectKnowledgeManifest(workspace)).digest, review_round: review_round ?? 1, content: proposal.content ?? null }));
  assertEnglishMachineStrings(candidate);
  await verifyCandidate(workspace, candidate, prompt);
  return withAuthorityCommit(workspace, parseLoopId(candidate.authority_loop_id), { capability: "knowledge_adoption", closeout: true, expectedDigest: candidate.authorization_digest }, () => locked(workspace, async () => {
    const currentProposal = await verifyCandidate(workspace, candidate, prompt);
    const manifest = await readProjectKnowledgeManifest(workspace);
    if (manifest.digest !== candidate.knowledge_version) cas("Knowledge changed while preparing the review candidate.");
    if (candidate.operation !== "ADOPT") await conflictCheck(workspace, candidate, manifest);
    const lineage = knowledgeLineage(candidate, currentProposal);
    const slots = await readGateSlots(workspace, lineage);
    const prior = slots[candidate.review_round - 1];
    if (prior && prior.candidate_digest !== candidate.digest) cas("Knowledge review round is already bound to another immutable candidate; changing metadata cannot reset its budget.");
    if (slots.length > candidate.review_round || (!prior && candidate.review_round !== slots.length + 1)) cas("Knowledge review rounds must be consecutive and cannot exceed two.");
    for (const item of manifest.entries) {
      const accepted = await readKnowledgeCandidate(workspace, item.candidate_digest);
      const acceptedProposal = await readProposal(workspace, accepted.proposal_id);
      if (knowledgeLineage(accepted, acceptedProposal) === lineage && accepted.digest !== candidate.digest) cas("An adopted knowledge lineage is sealed; use a reviewed correction or revocation with explicit targets.");
    }
    if (slots[0]) {
      const first = await readKnowledgeCandidate(workspace, slots[0].candidate_digest);
      const levels = { LOW: 0, MEDIUM: 1, HIGH: 2 };
      if (levels[candidate.risk_class] < levels[first.risk_class] || first.author_actors.some(actor => !candidate.author_actors.includes(actor)) || first.author_session_ids.some(session => !candidate.author_session_ids.includes(session))) fail("Knowledge revision cannot remove its original authors or lower the review risk.");
    }
    await immutable(workspace, candidatePath(workspace, candidate.digest), candidate);
    await immutable(workspace, gateSlotPath(workspace, lineage, candidate.review_round), seal({ schema_version: 1, lineage_digest: lineage, round: candidate.review_round, candidate_digest: candidate.digest }));
    return candidate;
  }));
}
export async function readKnowledgeCandidate(workspace: string, hash: string): Promise<KnowledgeCandidate> {
  const candidate = await readRecord<KnowledgeCandidate>(workspace, candidatePath(workspace, hash), "project-knowledge-candidate");
  if (candidate.digest !== hash) fail("Candidate filename does not bind its content.");
  return candidate;
}
function reviewIndependence(candidate: KnowledgeCandidate, review: KnowledgeReview): void {
  if (review.candidate_digest !== candidate.digest || review.knowledge_version !== candidate.knowledge_version) fail("Review is not bound to the candidate and knowledge version.");
  if (candidate.author_actors.includes(review.reviewer_actor) || candidate.author_session_ids.includes(review.review_session_id)) throw new LoopError("DISPATCH_REJECTED", "Knowledge authors cannot review their own candidate.");
}
export async function recordKnowledgeReview(workspace: string, candidateDigest: string, input: KnowledgeReviewInput): Promise<KnowledgeReview> {
  const candidate = await readKnowledgeCandidate(workspace, candidateDigest);
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["role", "reviewer_actor", "review_session_id", "verdict", "rationale", "attestations", "findings", "receipt"].includes(key))) fail("Invalid knowledge review request fields.");
  const { receipt, ...response } = input;
  if (!receipt || receipt.session_id !== input.review_session_id) fail("Review receipt must bind the independent session.");
  const sourceReceipt = resolve(workspace, receipt.path);
  await assertDedicatedPath(workspace, sourceReceipt);
  const receiptBytes = await readFile(sourceReceipt);
  if (sha256Hex(receiptBytes) !== receipt.digest) fail("Independent knowledge review receipt bytes changed.");
  const expectedResponse = { ...response, candidate_digest: candidate.digest, knowledge_version: candidate.knowledge_version };
  if (sha256Hex(canonicalJsonBytes(JSON.parse(receiptBytes.toString("utf8")))) !== sha256Hex(canonicalJsonBytes(expectedResponse))) fail("Independent review receipt differs from the submitted structured response or subject.");
  const storedReceipt = join(root(workspace), "review-receipts", `${digest(receipt.digest)}.json`);
  const review = validateSchema<KnowledgeReview>("project-knowledge-review", seal({ ...response, receipt: { ...receipt, path: storedReceipt }, schema_version: 1, candidate_digest: candidate.digest, knowledge_version: candidate.knowledge_version }));
  reviewIndependence(candidate, review);
  assertEnglishMachineStrings(review);
  await verifyCandidate(workspace, candidate);
  return withAuthorityCommit(workspace, parseLoopId(candidate.authority_loop_id), { capability: "knowledge_adoption", closeout: true, expectedDigest: candidate.authorization_digest }, () => locked(workspace, async () => {
    const proposal = await verifyCandidate(workspace, candidate);
    await assertCurrentCandidate(workspace, candidate, proposal);
    if ((await readProjectKnowledgeManifest(workspace)).digest !== candidate.knowledge_version) cas("Knowledge changed before the review was recorded.");
    const firstSlot = (await readGateSlots(workspace, knowledgeLineage(candidate, proposal)))[0]!;
    if (candidate.review_round === 2) {
      const firstRole = join(root(workspace), "review-slots", firstSlot.candidate_digest, `${review.role}.json`);
      try {
        const first = await readRecord<KnowledgeReview>(workspace, firstRole, "project-knowledge-review");
        if (first.reviewer_actor !== review.reviewer_actor) fail("Knowledge reviewer actors cannot be replaced within a lineage; use a fresh session for the same reviewer role.");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const rolePath = join(root(workspace), "review-slots", candidate.digest, `${review.role}.json`);
    await assertDedicatedPath(workspace, storedReceipt);
    try {
      if (sha256Hex(await readFile(storedReceipt)) !== receipt.digest) fail("Stored review receipt is damaged.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await atomicWriteFile(storedReceipt, receiptBytes);
    }
    // A failed review is immutable. A revised candidate needs a new review_round.
    await immutable(workspace, rolePath, review);
    await immutable(workspace, reviewPath(workspace, review.digest), review);
    return review;
  }));
}
async function reviews(workspace: string, candidate: KnowledgeCandidate, hashes: readonly Digest[]): Promise<KnowledgeReview[]> {
  const result: KnowledgeReview[] = [];
  for (const hash of hashes) {
    const review = await readRecord<KnowledgeReview>(workspace, reviewPath(workspace, hash), "project-knowledge-review");
    const slot = await readRecord<KnowledgeReview>(workspace, join(root(workspace), "review-slots", candidate.digest, `${review.role}.json`), "project-knowledge-review");
    if (review.digest !== hash || slot.digest !== review.digest) fail("Knowledge review does not match its immutable role slot.");
    reviewIndependence(candidate, review);
    const expectedPath = join(root(workspace), "review-receipts", `${review.receipt.digest}.json`);
    if (review.receipt.path !== expectedPath || review.receipt.session_id !== review.review_session_id) fail("Review receipt path or session differs.");
    await assertDedicatedPath(workspace, expectedPath);
    const receiptBytes = await readFile(expectedPath);
    const { digest: _digest, schema_version: _version, receipt: _receipt, ...response } = review;
    if (sha256Hex(receiptBytes) !== review.receipt.digest || sha256Hex(canonicalJsonBytes(JSON.parse(receiptBytes.toString("utf8")))) !== sha256Hex(canonicalJsonBytes(response))) fail("Stored review receipt no longer matches the structured review.");
    if (review.verdict !== "PASS" || Object.values(review.attestations).some(value => value !== true) || review.findings.some(f => f.status === "OPEN" && f.severity === "BLOCKER")) throw new LoopError("DISPATCH_REJECTED", "Knowledge review did not pass all required attestations and blockers.");
    result.push(review);
  }
  const required: KnowledgeReviewRole[] = ["EVIDENCE_DOMAIN", "CONFLICT_COUNTEREXAMPLE", ...(candidate.risk_class === "HIGH" ? ["SAFETY_ENVIRONMENT" as const] : [])];
  if (result.length !== required.length || required.some(role => !result.some(review => review.role === role)) || new Set(result.map(x => x.reviewer_actor)).size !== result.length || new Set(result.map(x => x.review_session_id)).size !== result.length) throw new LoopError("DISPATCH_REJECTED", "Knowledge requires independent reviewers and sessions for every required role.");
  return result;
}
function pathOverlap(a: string, b: string): boolean { return a === "." || b === "." || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }
function tagsOverlap(a: readonly string[], b: readonly string[]): boolean { return a.length === 0 || b.length === 0 || a.some(x => b.includes(x)); }
function scopesOverlap(a: KnowledgeScope, b: KnowledgeScope): boolean {
  return a.path_prefixes.some(x => b.path_prefixes.some(y => pathOverlap(x, y))) && tagsOverlap(a.task_tags, b.task_tags) && tagsOverlap(a.environment_tags, b.environment_tags);
}
async function conflictCheck(workspace: string, candidate: KnowledgeCandidate, manifest: ProjectKnowledgeManifest): Promise<void> {
  for (const id of candidate.target_entry_ids) {
    const target = manifest.entries.find(entry => entry.entry_id === id);
    if (!target || target.state !== "ACCEPTED") cas("Knowledge target is no longer an accepted entry.");
  }
  for (const item of manifest.entries.filter(entry => entry.state === "ACCEPTED")) {
    const current = await readKnowledgeCandidate(workspace, item.candidate_digest);
    if (candidate.target_entry_ids.includes(item.entry_id) && current.topic_key !== candidate.topic_key) fail("Correction, merge, or revocation target has a different topic.");
    if (candidate.operation !== "REVOKE" && current.topic_key === candidate.topic_key && scopesOverlap(current.scope, candidate.scope) && !candidate.target_entry_ids.includes(item.entry_id)) cas("An overlapping knowledge entry conflicts with this candidate; explicit reviewed correction or merge is required.");
  }
}
export async function adoptProjectKnowledge(workspace: string, input: { candidate_digest: string; review_digests: readonly Digest[]; prompt?: string }, options: { fault?: (point: "before-authority-commit" | "after-entry" | "after-manifest") => void | Promise<void> } = {}): Promise<ProjectKnowledgeEntry> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["candidate_digest", "review_digests", "prompt"].includes(key)) || !Array.isArray(input.review_digests) || (input.prompt !== undefined && typeof input.prompt !== "string")) fail("Invalid knowledge adoption request.");
  const candidate = await readKnowledgeCandidate(workspace, input.candidate_digest);
  await verifyCandidate(workspace, candidate, input.prompt);
  await reviews(workspace, candidate, input.review_digests);
  return withAuthorityCommit(workspace, parseLoopId(candidate.authority_loop_id), { capability: "knowledge_adoption", closeout: true, expectedDigest: candidate.authorization_digest, beforeCommit: () => options.fault?.("before-authority-commit") }, () => locked(workspace, async () => {
    let proposal = await verifyCandidate(workspace, candidate, input.prompt);
    await assertCurrentCandidate(workspace, candidate, proposal);
    const assessed = await reviews(workspace, candidate, input.review_digests);
    const manifest = await readProjectKnowledgeManifest(workspace);
    const prior = manifest.entries.find(entry => entry.candidate_digest === candidate.digest);
    if (prior) {
      const entry = await readRecord<ProjectKnowledgeEntry>(workspace, entryPath(workspace, prior.entry_id, prior.digest), "project-knowledge-entry");
      if (entry.digest !== prior.digest || entry.candidate_digest !== candidate.digest || JSON.stringify([...entry.review_digests].sort()) !== JSON.stringify([...input.review_digests].sort())) cas("Retry differs from the accepted knowledge entry.");
      return entry;
    }
    if (manifest.digest !== candidate.knowledge_version) cas("Knowledge version changed after independent review.");
    await conflictCheck(workspace, candidate, manifest);
    const review: ProposalReview = { privacy_review: "Independent reviewers verified project-local advisory scope.", expected_benefit: "Evidence-bound project guidance.", safety_impact: "No executable authority expansion.", offline_evaluation: assessed.map(x => x.digest), canary: [], rollback: ["Use a reviewed revocation candidate."], review_date: new Date().toISOString().slice(0, 10) };
    if (proposal.status === "PROVISIONAL") proposal = await transitionProposal({ workspace, proposalId: proposal.proposal_id, to: "REVIEW_PENDING", review });
    if (proposal.status === "REVIEW_PENDING") proposal = await transitionProposal({ workspace, proposalId: proposal.proposal_id, to: "APPROVED", review });
    if (!["APPROVED", "APPLIED"].includes(proposal.status)) throw new LoopError("INVALID_TRANSITION", "Knowledge proposal is not approved.");
    const entry = validateSchema<ProjectKnowledgeEntry>("project-knowledge-entry", seal({ schema_version: 1, repository_id: candidate.repository_id,
      entry_id: `knowledge-${candidate.digest.slice(0,48)}`, candidate_digest: candidate.digest, review_digests: [...input.review_digests].sort(),
      state: candidate.operation === "REVOKE" ? "REVOKED" : "ACCEPTED", supersedes: candidate.target_entry_ids }));
    await immutable(workspace, entryPath(workspace, entry.entry_id, entry.digest), entry);
    await options.fault?.("after-entry");
    // Recheck immediately before the sole visibility commit. Immutable artifacts alone never activate knowledge.
    await verifyCandidate(workspace, candidate, input.prompt);
    if ((await readProjectKnowledgeManifest(workspace)).digest !== manifest.digest) cas("Knowledge changed before manifest commit.");
    const next = validateSchema<ProjectKnowledgeManifest>("project-knowledge-manifest", seal({ schema_version: 1, repository_id: manifest.repository_id, revision: manifest.revision + 1,
      entries: [...manifest.entries.map(item => candidate.target_entry_ids.includes(item.entry_id) ? { ...item, state: candidate.operation === "REVOKE" ? "REVOKED" : "SUPERSEDED" } : item),
        { entry_id: entry.entry_id, digest: entry.digest, state: entry.state, candidate_digest: candidate.digest }] }));
    await assertDedicatedPath(workspace, manifestPath(workspace));
    await atomicWriteJson(manifestPath(workspace), next);
    await options.fault?.("after-manifest");
    return entry;
  }));
}
export async function retrieveProjectKnowledge(workspace: string, query: KnowledgeQuery = {}): Promise<{ entries: readonly { entry: ProjectKnowledgeEntry; candidate: KnowledgeCandidate }[]; skipped: readonly { entry_id: string; reason: string }[]; knowledge_version: Digest | null }> {
  if (!query || typeof query !== "object" || Array.isArray(query) || Object.keys(query).some(key => !["paths", "task_tags", "environment_tags", "limit"].includes(key))) fail("Invalid knowledge retrieval query.");
  for (const list of [query.paths, query.task_tags, query.environment_tags]) if (list !== undefined && (!Array.isArray(list) || list.some(x => typeof x !== "string" || !x.trim()))) fail("Knowledge query filters must be nonempty strings.");
  for (const path of query.paths ?? []) relativePath(path);
  if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100)) fail("Knowledge retrieval limit must be between 1 and 100.");
  const skipped: { entry_id: string; reason: string }[] = [];
  let manifest: ProjectKnowledgeManifest;
  try { manifest = await readProjectKnowledgeManifest(workspace); }
  catch (error) { return { entries: [], skipped: [{ entry_id: "manifest", reason: error instanceof Error ? error.message : String(error) }], knowledge_version: null }; }
  const entries: { entry: ProjectKnowledgeEntry; candidate: KnowledgeCandidate }[] = [];
  for (const pointer of manifest.entries) {
    if (pointer.state !== "ACCEPTED") { skipped.push({ entry_id: pointer.entry_id, reason: pointer.state }); continue; }
    try {
      const entry = await readRecord<ProjectKnowledgeEntry>(workspace, entryPath(workspace, pointer.entry_id, pointer.digest), "project-knowledge-entry");
      if (entry.digest !== pointer.digest || entry.entry_id !== pointer.entry_id || entry.candidate_digest !== pointer.candidate_digest || entry.repository_id !== manifest.repository_id || entry.state !== "ACCEPTED") fail("Knowledge entry differs from committed manifest.");
      const candidate = await readKnowledgeCandidate(workspace, entry.candidate_digest);
      const proposal = await verifyCandidate(workspace, candidate);
      await assertCurrentCandidate(workspace, candidate, proposal);
      await reviews(workspace, candidate, entry.review_digests);
      // Omitted filters are not evidence of applicability to a restricted dimension.
      if (!(query.paths?.some(path => candidate.scope.path_prefixes.some(prefix => pathOverlap(path, prefix)))) ||
        (candidate.scope.task_tags.length && !query.task_tags?.some(tag => candidate.scope.task_tags.includes(tag))) ||
        (candidate.scope.environment_tags.length && !query.environment_tags?.some(tag => candidate.scope.environment_tags.includes(tag)))) continue;
      entries.push({ entry, candidate });
    } catch (error) { skipped.push({ entry_id: pointer.entry_id, reason: error instanceof Error ? error.message : String(error) }); }
  }
  const conflicts = new Set<string>();
  for (const a of entries) for (const b of entries) if (a !== b && a.candidate.topic_key === b.candidate.topic_key && scopesOverlap(a.candidate.scope, b.candidate.scope)) { conflicts.add(a.entry.entry_id); conflicts.add(b.entry.entry_id); }
  for (const entry_id of conflicts) skipped.push({ entry_id, reason: "CONFLICTING_ACCEPTED_ENTRIES" });
  return { entries: entries.filter(x => !conflicts.has(x.entry.entry_id)).slice(0, query.limit ?? 20), skipped, knowledge_version: manifest.digest };
}
