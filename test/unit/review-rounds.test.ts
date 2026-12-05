import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ReviewRoundInput } from "../../src/contracts/review.js";
import { sha256Hex } from "../../src/contracts/domain.js";
import { parseLoopId, resolveLayout } from "../../src/core/paths.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { assertJointReviewPassed, createSessionReviewRound, evaluateReviewRound, readReviewRounds, recordReviewRound, reviewSubjectDigest } from "../../src/core/review-rounds.js";
import { ensureFixtureAuthority, recordFixtureReview } from "../helpers/real-evidence.js";

function input(): ReviewRoundInput {
  const subject = { kind: "PLAN" as const, text: "Implement bounded task and run tests.", acceptance: ["Tests pass."] };
  const requiredReviewers = [{ actor: "correctness", role: "CORRECTNESS_FEASIBILITY" as const }, { actor: "constraints", role: "CONSTRAINTS_EVIDENCE" as const }];
  return { loopId: parseLoopId("joint-review"), gateId: "plan", gate: "PLAN", subject, risk: "LOW", implementerActors: ["author"], requiredReviewers, responses: requiredReviewers.map((reviewer) => ({ ...reviewer, subjectDigest: reviewSubjectDigest(subject), verdict: "APPROVE", findings: [], evidenceIds: [] })) };
}
test("PLAN text review passes without fabricated Diff coordinates", () => {
  const round = createSessionReviewRound(input());
  assert.equal(evaluateReviewRound(round).kind, "PASS");
  assert.equal(round.subjectDigest, sha256Hex(input().subject.kind === "PLAN" ? "Implement bounded task and run tests." : ""));
});
test("two independent roles are universal and high risk additionally requires safety", () => {
  const value = input();
  assert.throws(() => createSessionReviewRound({ ...value, requiredReviewers: [value.requiredReviewers[0]!] }), /independent roles/);
  assert.throws(() => createSessionReviewRound({ ...value, risk: "HIGH" }), /independent roles/);
  assert.throws(() => createSessionReviewRound({ ...value, implementerActors: ["correctness"] }), /self approval/);
  assert.throws(() => createSessionReviewRound({ ...value, requiredReviewers: value.requiredReviewers.map((reviewer) => ({ ...reviewer, actor: "same-session" })) }), /distinct independent/);
});
test("missing conflicting timeout revise and stale reviews all fail closed", () => {
  const value = input();
  for (const responses of [value.responses.slice(0, 1), [...value.responses, value.responses[0]!], value.responses.map((response) => ({ ...response, verdict: "TIMEOUT" as const })), value.responses.map((response) => ({ ...response, verdict: "REVISE" as const })), value.responses.map((response) => ({ ...response, subjectDigest: sha256Hex("stale") }))]) {
    assert.equal(evaluateReviewRound(createSessionReviewRound({ ...value, responses })).kind, "BLOCKED");
  }
});
test("two rounds maximum per gate with immutable passed receipts", () => {
  const value = { ...input(), responses: [] };
  const first = createSessionReviewRound(value);
  const second = createSessionReviewRound(value, [first]);
  assert.equal(evaluateReviewRound(second).kind, "NON_CONVERGENT");
  assert.throws(() => createSessionReviewRound(value, [first, second]), /exhausted/);
  assert.throws(() => createSessionReviewRound(input(), [createSessionReviewRound(input())]), /immutable/);
  assert.throws(() => createSessionReviewRound({ ...value, risk: "MEDIUM" }, [first]), /cannot change/);
});
test("session review produces no persistent directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "joint-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  createSessionReviewRound(input());
  assert.deepEqual(await readdir(root), []);
});
test("persistent review requires authority and raw independently bound receipts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "joint-persistent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const value = input();
  await assert.rejects(recordReviewRound({ ...value, workspace: root }));
  assert.deepEqual(await readdir(root), []);
  await ensureFixtureAuthority(root, value.loopId);
  await assert.rejects(recordReviewRound({ ...value, workspace: root }), /raw independent session receipt/);
  const round = await recordFixtureReview({ ...value, workspace: root });
  await rm(join(resolveLayout(root, value.loopId).loopRoot, "fixture-review-receipts"), { recursive: true });
  assert.equal((await readReviewRounds(root, value.loopId, value.gateId))[0]?.digest, round.digest);
  await assertJointReviewPassed({ workspace: root, loopId: value.loopId, gateId: value.gateId, gate: "PLAN", subjectDigest: round.subjectDigest });
  await assert.rejects(assertJointReviewPassed({ workspace: root, loopId: value.loopId, gateId: value.gateId, gate: "PLAN", subjectDigest: sha256Hex("stale") }), /exact current subject/);
  const path = join(resolveLayout(root, value.loopId).loopRoot, "review-rounds", value.gateId, "round-1.json");
  const bytes = await readFile(path, "utf8");
  await writeFile(path, bytes.replace('"APPROVE"', '"REJECT"'));
  await assert.rejects(readReviewRounds(root, value.loopId, value.gateId), /digest/);
});

test("corrected batch subjects share the same two-round lineage and cannot rename the gate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "joint-batch-lineage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = input();
  await ensureFixtureAuthority(root, base.loopId);
  const subject = { kind: "DIFF" as const, sourceDigest: sha256Hex("output-1"), harnessDigest: sha256Hex("h1"), waveInputDigest: sha256Hex("wave"), bundleDigest: sha256Hex("bundle-1"), batchId: "stable-work-item", baseSha: "a".repeat(40), headSha: "b".repeat(40), coordinates: ["src/a.ts"], acceptance: ["Tests pass."] };
  let serial = 0;
  async function persist(value: ReviewRoundInput) {
    const responses = [];
    for (const response of value.responses) {
      const sessionId = `batch-session-${serial++}`;
      const raw = canonicalJsonBytes({ ...response, sessionId });
      const path = join(root, `${sessionId}.json`);
      await writeFile(path, raw);
      responses.push({ ...response, receipt: { path, digest: sha256Hex(raw), sessionId } });
    }
    return recordReviewRound({ ...value, workspace: root, responses });
  }
  const firstInput: ReviewRoundInput = { ...base, gate: "BATCH", gateId: "batch", subject, responses: base.responses.map((response) => ({ ...response, verdict: "REVISE", subjectDigest: reviewSubjectDigest(subject) })) };
  const first = await persist(firstInput);
  assert.equal(evaluateReviewRound(first).kind, "BLOCKED");
  const corrected = { ...subject, sourceDigest: sha256Hex("output-2"), bundleDigest: sha256Hex("bundle-2") };
  const secondInput: ReviewRoundInput = { ...firstInput, subject: corrected, responses: base.responses.map((response) => ({ ...response, subjectDigest: reviewSubjectDigest(corrected) })) };
  await assert.rejects(persist({ ...secondInput, gateId: "renamed-batch" }), /renaming cannot reset/);
  const second = await persist(secondInput);
  assert.equal(second.round, 2);
  assert.equal(evaluateReviewRound(second).kind, "PASS");
});
