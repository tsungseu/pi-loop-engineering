import { reduceLoopAuthority } from "../../src/core/activation.js";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256Hex } from "../../src/contracts/domain.js";
import type { KnowledgeCandidate, KnowledgeReviewInput, KnowledgeReviewRole, PrepareKnowledgeInput } from "../../src/contracts/project-knowledge.js";
import { assertEnglishMachineStrings, canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { proposeFromRequest, readProposal } from "../../src/core/knowledge.js";
import { adoptProjectKnowledge, prepareKnowledgeCandidate, readProjectKnowledgeManifest, recordKnowledgeReview, retrieveProjectKnowledge } from "../../src/core/project-knowledge.js";
import { completedSource, lesson, snapshotDirectory } from "../helpers/knowledge-source.js";

async function prepared(t: TestContext, overrides: Partial<PrepareKnowledgeInput> = {}) {
  const source = await completedSource(t);
  const proposal = await proposeFromRequest(source.root, { loop_ids: [source.loopId], content: lesson(source) });
  const input: PrepareKnowledgeInput = { authority_loop_id: source.loopId, proposal_id: proposal.proposal_id,
    author_actors: ["implementer"], author_session_ids: ["implementation-session"], risk_class: "LOW", category: "FACT", topic_key: "verification.evidence",
    scope: { path_prefixes: ["fixture.txt"], task_tags: ["verification"], environment_tags: ["LOCAL"] },
    dependencies: [{ path: "fixture.txt", digest: sha256Hex(await readFile(join(source.root, "fixture.txt"))) }], operation: "ADOPT", target_entry_ids: [], ...overrides };
  return { ...source, proposal, input, candidate: await prepareKnowledgeCandidate(source.root, input) };
}
async function review(root: string, candidate: KnowledgeCandidate, role: KnowledgeReviewRole, overrides: Partial<Omit<KnowledgeReviewInput, "receipt">> = {}) {
  const response = { role, reviewer_actor: `reviewer-${role}`, review_session_id: `${candidate.digest}-${role}`, verdict: "PASS" as const,
    rationale: "Evidence, applicability, counterexamples and advisory boundaries were independently inspected.",
    attestations: { evidence_verified: true, scope_appropriate: true, advisory_only: true, no_authority_expansion: true, counterexamples_considered: true, privacy_verified: true, risk_assessed: true }, findings: [], ...overrides };
  const bytes = canonicalJsonBytes({ ...response, candidate_digest: candidate.digest, knowledge_version: candidate.knowledge_version });
  const path = join(root, ".ai-loop", "test-review-receipts", `${sha256Hex(bytes)}.json`);
  await mkdir(join(root, ".ai-loop", "test-review-receipts"), { recursive: true });
  await writeFile(path, bytes);
  return recordKnowledgeReview(root, candidate.digest, { ...response, receipt: { path, digest: sha256Hex(bytes), session_id: response.review_session_id } });
}
async function quorum(root: string, candidate: KnowledgeCandidate) {
  const roles: KnowledgeReviewRole[] = ["EVIDENCE_DOMAIN", "CONFLICT_COUNTEREXAMPLE", ...(candidate.risk_class === "HIGH" ? ["SAFETY_ENVIRONMENT" as const] : [])];
  const result = [];
  for (const role of roles) result.push((await review(root, candidate, role)).digest);
  return result;
}
const query = { paths: ["fixture.txt"], task_tags: ["verification"], environment_tags: ["LOCAL"] };

test("Chinese lessons and independent review rationale persist through project knowledge adoption with strict machine enums", async t => {
  const source = await completedSource(t);
  const content = { ...lesson(source), lesson: "验证结论必须绑定已保留的证据。", context: "本次只运行本地软件检查。", counterexamples: ["真机行为需要独立硬件试验。"], applicability: ["本地软件验证"], suggested_change: "在报告中列出证据与未运行门禁。" };
  const proposal = await proposeFromRequest(source.root, { loop_ids: [source.loopId], content, markdown_language: "zh-CN" });
  assert.throws(() => assertEnglishMachineStrings({ ...proposal, status: "已批准" }));
  assert.throws(() => assertEnglishMachineStrings({ ...proposal, extra: "未定义字段" }));
  const candidate = await prepareKnowledgeCandidate(source.root, { authority_loop_id: source.loopId, proposal_id: proposal.proposal_id,
    author_actors: ["作者"], author_session_ids: ["author-session"], risk_class: "LOW", category: "FACT", topic_key: "verification.evidence",
    scope: { path_prefixes: ["fixture.txt"], task_tags: ["验证"], environment_tags: ["本地"] },
    dependencies: [{ path: "fixture.txt", digest: sha256Hex(await readFile(join(source.root, "fixture.txt"))) }], operation: "ADOPT", target_entry_ids: [] });
  assert.throws(() => assertEnglishMachineStrings({ ...candidate, category: "事实" }));
  const first = await review(source.root, candidate, "EVIDENCE_DOMAIN", { rationale: "已核验证据摘要与适用范围。" });
  const second = await review(source.root, candidate, "CONFLICT_COUNTEREXAMPLE", { rationale: "已检查反例且不授予源码修改权限。" });
  assert.throws(() => assertEnglishMachineStrings({ ...first, verdict: "通过" }));
  const entry = await adoptProjectKnowledge(source.root, { candidate_digest: candidate.digest, review_digests: [first.digest, second.digest] });
  assert.equal(entry.state, "ACCEPTED");
  assert.deepEqual((await readProposal(source.root, proposal.proposal_id)).content, content);
  const found = await retrieveProjectKnowledge(source.root, { paths: ["fixture.txt"], task_tags: ["验证"], environment_tags: ["本地"] });
  assert.equal(found.entries.length, 1);
  assert.equal((await readProposal(source.root, proposal.proposal_id)).status, "APPROVED");
});

test("project knowledge requires independent receipt-bound quorum and preserves source / APPLIED boundary", async t => {
  const source = await prepared(t);
  const before = await snapshotDirectory(source.layout.loopRoot);
  await assert.rejects(review(source.root, source.candidate, "EVIDENCE_DOMAIN", { reviewer_actor: "implementer" }), /authors cannot review/);
  const first = await review(source.root, source.candidate, "EVIDENCE_DOMAIN");
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: [first.digest] }), /independent reviewers/);
  const second = await review(source.root, source.candidate, "CONFLICT_COUNTEREXAMPLE");
  const input = { candidate_digest: source.candidate.digest, review_digests: [first.digest, second.digest] };
  const accepted = await adoptProjectKnowledge(source.root, input);
  assert.equal(accepted.state, "ACCEPTED");
  assert.equal((await readProposal(source.root, source.proposal.proposal_id)).status, "APPROVED");
  assert.deepEqual(await adoptProjectKnowledge(source.root, input), accepted);
  assert.deepEqual(await snapshotDirectory(source.layout.loopRoot), before);
  const allBefore = await snapshotDirectory(source.layout.stateRoot);
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries.length, 1);
  assert.equal((await retrieveProjectKnowledge(source.root, { ...query, environment_tags: ["HIL"] })).entries.length, 0);
  assert.equal((await retrieveProjectKnowledge(source.root, {})).entries.length, 0);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), allBefore);
});

test("failed reviews cannot be overwritten or bypassed using another receipt", async t => {
  const source = await prepared(t);
  const failed = await review(source.root, source.candidate, "EVIDENCE_DOMAIN", { verdict: "REJECT" });
  await assert.rejects(review(source.root, source.candidate, "EVIDENCE_DOMAIN"), /Immutable/);
  const second = await review(source.root, source.candidate, "CONFLICT_COUNTEREXAMPLE");
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: [failed.digest, second.digest] }), /did not pass/);
  const revised = await prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2 });
  assert.notEqual(revised.digest, source.candidate.digest);
  const hashes = await quorum(source.root, revised);
  assert.equal((await adoptProjectKnowledge(source.root, { candidate_digest: revised.digest, review_digests: hashes })).state, "ACCEPTED");
});

test("dependency and receipt drift fail closed without retrieval writes", async t => {
  const source = await prepared(t);
  const hashes = await quorum(source.root, source.candidate);
  await adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes });
  await writeFile(join(source.root, "fixture.txt"), "changed dependency\n");
  const before = await snapshotDirectory(source.layout.stateRoot);
  const result = await retrieveProjectKnowledge(source.root, query);
  assert.equal(result.entries.length, 0);
  assert.match(result.skipped[0]!.reason, /dependency changed/);
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes }), /dependency changed/);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("entry-before-manifest fault has no visibility and exact retry commits once", async t => {
  const source = await prepared(t);
  const hashes = await quorum(source.root, source.candidate);
  const input = { candidate_digest: source.candidate.digest, review_digests: hashes };
  await assert.rejects(adoptProjectKnowledge(source.root, input, { fault: point => { if (point === "after-entry") throw new Error("injected entry fault"); } }), /injected/);
  assert.equal((await readProjectKnowledgeManifest(source.root)).revision, 0);
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries.length, 0);
  await adoptProjectKnowledge(source.root, input);
  assert.equal((await readProjectKnowledgeManifest(source.root)).revision, 1);
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries.length, 1);
});

test("overlap requires reviewed correction and explicit revocation retires accepted entry", async t => {
  const source = await prepared(t);
  const hashes = await quorum(source.root, source.candidate);
  const first = await adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes });
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2 }), /adopted knowledge lineage/);
  const corrected = await prepareKnowledgeCandidate(source.root, { ...source.input, operation: "CORRECT", target_entry_ids: [first.entry_id] });
  const correctionReviews = await quorum(source.root, corrected);
  const second = await adoptProjectKnowledge(source.root, { candidate_digest: corrected.digest, review_digests: correctionReviews });
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries[0]!.entry.entry_id, second.entry_id);
  const revoke = await prepareKnowledgeCandidate(source.root, { ...source.input, operation: "REVOKE", target_entry_ids: [second.entry_id] });
  const revokeReviews = await quorum(source.root, revoke);
  await adoptProjectKnowledge(source.root, { candidate_digest: revoke.digest, review_digests: revokeReviews });
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries.length, 0);
  assert.equal((await readProjectKnowledgeManifest(source.root)).entries.find(x => x.entry_id === second.entry_id)!.state, "REVOKED");
});

test("high-risk facts require third review while high-risk procedures cannot expand execution authority", async t => {
  const source = await prepared(t, { risk_class: "HIGH" });
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...source.input, risk_class: "HIGH", category: "PROCEDURE" }), /High-risk executable/);
  const candidate = source.candidate;
  const a = await review(source.root, candidate, "EVIDENCE_DOMAIN");
  const b = await review(source.root, candidate, "CONFLICT_COUNTEREXAMPLE");
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: candidate.digest, review_digests: [a.digest, b.digest] }), /independent reviewers/);
  const c = await review(source.root, candidate, "SAFETY_ENVIRONMENT");
  await adoptProjectKnowledge(source.root, { candidate_digest: candidate.digest, review_digests: [a.digest, b.digest, c.digest] });
});

test("knowledge version staleness, current request denial and source tampering forbid adoption", async t => {
  const source = await prepared(t);
  const content = { ...lesson(source), lesson: "A separate lesson needs its own evidence and applicability review." };
  const another = await proposeFromRequest(source.root, { loop_ids: [source.loopId], content });
  const stale = await prepareKnowledgeCandidate(source.root, { ...source.input, proposal_id: another.proposal_id, topic_key: "another.topic" });
  const staleReviews = await quorum(source.root, stale);
  const hashes = await quorum(source.root, source.candidate);
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes, prompt: "Do not adopt project knowledge." }), /authority/);
  await adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes });
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: stale.digest, review_digests: staleReviews }), /version changed/);
  await writeFile(source.layout.handoffJson, "{}\n");
  assert.equal((await retrieveProjectKnowledge(source.root, query)).entries.length, 0);
});

test("review receipts cannot be forged or replayed across candidate subjects and tampering disables retrieval", async t => {
  const source = await prepared(t);
  const first = await review(source.root, source.candidate, "EVIDENCE_DOMAIN");
  const secondCandidate = await prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2 });
  const { digest: _digest, schema_version: _version, candidate_digest: _candidate, knowledge_version: _knowledge, ...input } = first;
  await assert.rejects(recordKnowledgeReview(source.root, secondCandidate.digest, input), /receipt differs/);
  const second = await review(source.root, secondCandidate, "EVIDENCE_DOMAIN");
  const third = await review(source.root, secondCandidate, "CONFLICT_COUNTEREXAMPLE");
  await adoptProjectKnowledge(source.root, { candidate_digest: secondCandidate.digest, review_digests: [second.digest, third.digest] });
  await writeFile(second.receipt.path, "{}\n");
  const before = await snapshotDirectory(source.layout.stateRoot);
  const result = await retrieveProjectKnowledge(source.root, query);
  assert.equal(result.entries.length, 0);
  assert.match(result.skipped[0]!.reason, /receipt/);
  assert.deepEqual(await snapshotDirectory(source.layout.stateRoot), before);
});

test("same reviewer session cannot fill two roles and policy changes revoke reviewed adoption", async t => {
  const source = await prepared(t);
  const first = await review(source.root, source.candidate, "EVIDENCE_DOMAIN");
  const second = await review(source.root, source.candidate, "CONFLICT_COUNTEREXAMPLE", { review_session_id: first.review_session_id });
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: [first.digest, second.digest] }), /independent reviewers and sessions/);
  const candidate = await prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2 });
  const hashes = await quorum(source.root, candidate);
  const { digest: _digest, ...policy } = JSON.parse(await readFile(source.layout.projectPolicyJson, "utf8"));
  const changed = { ...policy, closeout: { propose_knowledge: false } };
  await writeFile(source.layout.projectPolicyJson, canonicalJsonBytes({ ...changed, digest: sha256Hex(canonicalJsonBytes(changed)) }));
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: candidate.digest, review_digests: hashes }), /authority/);
});

test("knowledge review budget survives candidate metadata and session changes", async t => {
  const source = await prepared(t);
  assert.deepEqual(await prepareKnowledgeCandidate(source.root, source.input), source.candidate);
  const failed = await review(source.root, source.candidate, "EVIDENCE_DOMAIN", { verdict: "REJECT" });
  const firstPeer = await review(source.root, source.candidate, "CONFLICT_COUNTEREXAMPLE");
  for (const changes of [{ topic_key: "renamed" }, { author_actors: ["another-author"] }, { author_session_ids: ["fresh-session"] },
    { scope: { ...source.input.scope, task_tags: ["renamed-task"] } }]) {
    await assert.rejects(prepareKnowledgeCandidate(source.root, { ...source.input, ...changes }), /already bound/);
  }
  const second = await prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2 });
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: [failed.digest, firstPeer.digest] }), /did not pass|current immutable/);
  await assert.rejects(review(source.root, second, "EVIDENCE_DOMAIN", { reviewer_actor: "replacement-reviewer" }), /cannot be replaced/);
  const a = await review(source.root, second, "EVIDENCE_DOMAIN", { verdict: "REJECT" });
  const b = await review(source.root, second, "CONFLICT_COUNTEREXAMPLE");
  await assert.rejects(adoptProjectKnowledge(source.root, { candidate_digest: second.digest, review_digests: [a.digest, b.digest] }), /did not pass/);
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 3 }), /schema|maximum/i);
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...source.input, review_round: 2, topic_key: "new-budget" }), /already bound/);
});

test("knowledge review cannot skip its first round or create a target branch without an accepted entry", async t => {
  const source = await completedSource(t);
  const proposal = await proposeFromRequest(source.root, { loop_ids: [source.loopId], content: lesson(source) });
  const input: PrepareKnowledgeInput = { authority_loop_id: source.loopId, proposal_id: proposal.proposal_id, author_actors: ["implementer"], author_session_ids: ["main"], risk_class: "LOW", category: "FACT", topic_key: "verification",
    scope: { path_prefixes: ["fixture.txt"], task_tags: [], environment_tags: [] }, dependencies: [{ path: "fixture.txt", digest: sha256Hex(await readFile(join(source.root, "fixture.txt"))) }], operation: "ADOPT", target_entry_ids: [] };
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...input, review_round: 2 }), /consecutive/);
  await assert.rejects(prepareKnowledgeCandidate(source.root, { ...input, operation: "CORRECT", target_entry_ids: ["knowledge-nonexistent"] }), /no longer an accepted/);
});

test("revocation after adoption precheck prevents knowledge manifest visibility", async t => {
  const source = await prepared(t); const hashes = await quorum(source.root, source.candidate);
  const manifest = await readProjectKnowledgeManifest(source.root);
  let announce!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; }); const pause = new Promise<void>(resolve => { release = resolve; });
  const operation = adoptProjectKnowledge(source.root, { candidate_digest: source.candidate.digest, review_digests: hashes }, { fault: async point => { if (point === "before-authority-commit") { announce(); await pause; } } });
  const denied = assert.rejects(operation, /authority|Authority/);
  await entered; await reduceLoopAuthority(source.root, source.loopId, { knowledge_adoption: false }); release(); await denied;
  assert.deepEqual(await readProjectKnowledgeManifest(source.root), manifest);
  assert.equal((await readProposal(source.root, source.proposal.proposal_id)).status, "PROVISIONAL");
});
