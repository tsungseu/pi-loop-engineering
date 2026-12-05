import { initializeLoop } from "../../src/core/initialization.js";
import { bootstrapLoop } from "../../src/cli/loopctl.js";
import { readLoopAuthority, reduceLoopAuthority } from "../../src/core/activation.js";
import { checkAuthority, withAuthorityCommit } from "../../src/core/authority-fence.js";
import { canonicalJsonBytes } from "../../src/core/atomic-json.js";
import { LoopError, sha256Hex } from "../../src/contracts/domain.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  openLedger,
  readCommittedLedger,
  type LedgerFaultPoint,
  type LoopLedger,
} from "../../src/core/ledger.js";
import { reconcileLock, type LockClock } from "../../src/core/lock.js";
import { parseLoopId, resolveLayout, type LoopLayout } from "../../src/core/paths.js";

class ManualClock implements LockClock {
  #milliseconds = Date.parse("2026-08-06T00:00:00.000Z");

  now(): Date {
    return new Date(this.#milliseconds);
  }

  advance(milliseconds: number): void {
    this.#milliseconds += milliseconds;
  }
}

async function initializeFixture(layout: LoopLayout) {
  return (await initializeLoop({ workspace: layout.workspaceRoot, loopId: layout.loopId, task: "Ledger recovery test", request: { prompt: "$loop-engineering implement ledger recovery tests" } })).ledger;
}

async function activeNonce(layout: LoopLayout): Promise<string> {
  const owner = JSON.parse(await readFile(`${layout.loopRoot}.lock/owner.json`, "utf8")) as { nonce: string };
  return owner.nonce;
}

async function advanceToFinalizing(ledger: LoopLedger): Promise<void> {
  for (const phase of ["ORIENTING", "CONTRACTED", "PLANNED", "HARNESSING", "IMPLEMENTING", "VERIFYING", "REVIEWING", "FINALIZING"] as const) {
    await ledger.transition(phase, "ACTIVE", await ledger.cursor());
  }
}

function handoffFor(loopId: string) {
  const digest = "a".repeat(64);
  return {
    schema_version: 1,
    loop_id: loopId,
    markdown_language: "en-US",
    source_head_sha: "a".repeat(40),
    reviewed_tree_digest: digest,
    workspace_digest: digest,
    source_manifest_digest: digest,
    runtime_manifest_digest: digest,
    project_policy_digest: digest,
    h0_digest: digest,
    h1_revision: 1,
    h1_digest: digest,
    loop_markdown_digest: digest,
    agent_bundle_digests: [],
    evidence_manifest_digest: digest,
    review_verdict: "PASS",
    residual_risks: [],
    rollback: {
      target: "source-head",
      procedure: ["Restore the reviewed source head."],
      triggers: ["Verification regression."],
      estimated_recovery_minutes: 10,
    },
    release_required_gates: [],
    recommended_release_actions: ["commit"],
    finalize_event_sequence: 1,
    digest: "e".repeat(64),
  };
}

async function finalizingLedger(
  t: TestContext,
  point: LedgerFaultPoint,
): Promise<{ ledger: LoopLedger; layout: LoopLayout }> {
  const root = await mkdtemp(join(tmpdir(), `pai-ledger-${point}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = resolveLayout(root, parseLoopId(`loop-${point}`));
  const setup = await initializeFixture(layout);
  await advanceToFinalizing(setup);
  await setup.transact("HANDOFF", await setup.cursor(), async () => handoffFor(layout.loopId));
  const ledger = await openLedger(layout, {
    fault: (current) => {
      if (current === point) throw new Error(`injected ${point}`);
    },
  });
  return { ledger, layout };
}

test("recovery consumes only artifacts with matching COMMIT events", async (t) => {
  const { ledger } = await finalizingLedger(t, "after-artifact-rename");
  await assert.rejects(
    ledger.transition("HANDOFF_READY", "COMPLETE", await ledger.cursor()),
    /injected after-artifact-rename/,
  );
  const report = await ledger.recover();
  assert.equal(report.quarantinedArtifacts.length, 1);
  assert.equal((await ledger.snapshot()).phase, "FINALIZING");
});

test("ledger exposes the deterministic pre-Intent append boundary", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pai-ledger-pre-intent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = resolveLayout(root, parseLoopId("loop-pre-intent"));
  await initializeFixture(layout);
  const ledger = await openLedger(layout, {
    fault: (point) => {
      if ((point as string) === "before-intent-append") throw new Error("injected before-intent-append");
    },
  });

  await assert.rejects(
    ledger.transition("ORIENTING", "ACTIVE", await ledger.cursor()),
    /injected before-intent-append/,
  );
});

test("expired stale writer cannot replace a successor snapshot after its Commit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pai-ledger-stale-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = resolveLayout(root, parseLoopId("loop-stale-snapshot"));
  const clock = new ManualClock();
  await initializeFixture(layout);
  let interleaved = false;
  const stale = await openLedger(layout, {
    clock,
    lockTtlMs: 10,
    fault: async (point) => {
      if (point !== "after-commit" || interleaved) return;
      interleaved = true;
      const expectedNonce = await activeNonce(layout);
      clock.advance(11);
      await reconcileLock({ target: layout.loopRoot, expectedNonce, clock });
      const successor = await openLedger(layout, { clock, lockTtlMs: 10 });
      await successor.recover();
      await successor.transition("CONTRACTED", "ACTIVE", await successor.cursor());
    },
  });

  await assert.rejects(
    stale.transition("ORIENTING", "ACTIVE", await stale.cursor()),
    (error: unknown) => String(error).includes("CAS_MISMATCH"),
  );
  const snapshot = await (await openLedger(layout, { clock, lockTtlMs: 10 })).snapshot();
  assert.deepEqual(
    [snapshot.phase, snapshot.last_event_sequence],
    ["CONTRACTED", 8],
    "a stale sequence-6 snapshot must not replace the successor sequence-8 snapshot",
  );
});

test("expiry between owner assertion and Intent append cannot corrupt the WAL chain", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pai-ledger-stale-wal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = resolveLayout(root, parseLoopId("loop-stale-wal"));
  const clock = new ManualClock();
  await initializeFixture(layout);
  let interleaved = false;
  let successor: LoopLedger | undefined;
  const stale = await openLedger(layout, {
    clock,
    lockTtlMs: 10,
    fault: async (point) => {
      if (point !== "before-intent-append" || interleaved) return;
      interleaved = true;
      const expectedNonce = await activeNonce(layout);
      clock.advance(11);
      await reconcileLock({ target: layout.loopRoot, expectedNonce, clock });
      successor = await openLedger(layout, { clock, lockTtlMs: 10 });
      await successor.transition("ORIENTING", "ACTIVE", await successor.cursor());
    },
  });

  await assert.rejects(
    stale.transition("ORIENTING", "ACTIVE", await stale.cursor()),
    (error: unknown) => String(error).includes("CAS_MISMATCH"),
  );
  assert.ok(successor !== undefined);
  const recovery = await successor.recover();
  assert.equal(recovery.quarantinedArtifacts.length, 0);
  const events = (await readFile(layout.eventsJsonl, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6]);
  assert.equal((await successor.snapshot()).phase, "ORIENTING");
});

const boundaries: readonly {
  point: LedgerFaultPoint;
  committed: boolean;
  quarantined: number;
}[] = [
  { point: "after-intent", committed: false, quarantined: 0 },
  { point: "after-artifact-temp-write", committed: false, quarantined: 1 },
  { point: "after-artifact-sync", committed: false, quarantined: 1 },
  { point: "after-artifact-rename", committed: false, quarantined: 1 },
  { point: "after-commit", committed: true, quarantined: 0 },
  { point: "before-snapshot-replace", committed: true, quarantined: 0 },
  { point: "after-snapshot-replace", committed: true, quarantined: 0 },
];

for (const boundary of boundaries) {
  test(`ledger recovery at ${boundary.point} follows committed events as truth`, async (t) => {
    const { ledger } = await finalizingLedger(t, boundary.point);
    await assert.rejects(
      ledger.transition("HANDOFF_READY", "COMPLETE", await ledger.cursor()),
      new RegExp(boundary.point),
    );

    const report = await ledger.recover();
    const snapshot = await ledger.snapshot();
    assert.equal(report.quarantinedArtifacts.length, boundary.quarantined);
    assert.deepEqual(
      [snapshot.phase, snapshot.status],
      boundary.committed ? ["HANDOFF_READY", "COMPLETE"] : ["FINALIZING", "ACTIVE"],
    );

    const second = await ledger.recover();
    assert.equal(second.quarantinedArtifacts.length, 0);
    assert.deepEqual(await ledger.snapshot(), snapshot);
  });
}


async function managedLoop(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pai-managed-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const started = await bootstrapLoop({ workspace: root, task: "Implement recovery", activation: { prompt: "$loop-engineering implement recovery" } });
  const layout = resolveLayout(root, started.loop_id);
  const grant = (await readLoopAuthority(root, started.loop_id)).authorization!;
  assert.equal(grant.schema_version, 3);
  return { root, layout, grant };
}

for (const terminal of ["CANCELLED", "COMPLETE"] as const) {
  for (const point of ["after-commit", "before-snapshot-replace", "after-snapshot-replace", ...(terminal === "CANCELLED" ? ["after-terminal-narrative", "after-terminal-markdown"] as const : [])] as const) {
    test(`real v3 ${terminal} recovery at ${point} repairs committed state without reopening writes`, async t => {
      const { root, layout } = await managedLoop(t);
      const setup = await openLedger(layout);
      if (terminal === "COMPLETE") {
        for (const phase of ["CONTRACTED", "PLANNED", "HARNESSING", "IMPLEMENTING", "VERIFYING", "REVIEWING", "FINALIZING"] as const) await setup.transition(phase, "ACTIVE", await setup.cursor());
        await setup.transact("HANDOFF", await setup.cursor(), async () => handoffFor(layout.loopId));
      }
      const markdownBefore = await readFile(layout.loopMarkdown);
      const ledger = await openLedger(layout, { fault: current => { if (current === point) throw new Error(`injected ${point}`); } });
      await assert.rejects(ledger.transition(terminal === "COMPLETE" ? "HANDOFF_READY" : "CANCELLED", terminal, await ledger.cursor()), new RegExp(`injected ${point}`));
      if (point === "after-commit" || point === "before-snapshot-replace") await assert.rejects(readCommittedLedger(layout), (error: unknown) => error instanceof LoopError && error.code === "RECONCILE_REQUIRED");
      await ledger.recover();
      const view = await readLoopAuthority(root, layout.loopId);
      assert.equal(view.snapshot.status, terminal);
      assert.equal(view.authorization!.schema_version, 3);
      if (terminal === "CANCELLED") {
        const narrative = JSON.parse(await readFile(join(layout.loopRoot, "narrative.json"), "utf8"));
        assert.equal(narrative.journey.at(-1), "Transitioned to CANCELLED (CANCELLED).");
        assert.match(await readFile(layout.loopMarkdown, "utf8"), /CANCELLED/);
      } else assert.deepEqual(await readFile(layout.loopMarkdown), markdownBefore, "Handoff-bound Markdown must remain immutable");
      let wrote = false;
      await assert.rejects(withAuthorityCommit(root, layout.loopId, {}, async () => { wrote = true; }), /Closed/);
      assert.equal(wrote, false);
      await assert.rejects(checkAuthority(root, layout.loopId, { implementation: true }), /Closed/);
      await reduceLoopAuthority(root, layout.loopId, { control_write: false });
      const events = await readFile(layout.eventsJsonl);
      const snapshot = await readFile(layout.loopJson);
      const narrative = await readFile(join(layout.loopRoot, "narrative.json"));
      const markdown = await readFile(layout.loopMarkdown);
      await ledger.recover();
      assert.deepEqual(await readFile(layout.eventsJsonl), events);
      assert.deepEqual(await readFile(layout.loopJson), snapshot);
      assert.deepEqual(await readFile(join(layout.loopRoot, "narrative.json")), narrative);
      assert.deepEqual(await readFile(layout.loopMarkdown), markdown);
      assert.equal((await readLoopAuthority(root, layout.loopId)).authorization!.capabilities.control_write, false);
    });
  }
}

for (const point of ["after-intent", "after-artifact-rename", "after-commit", "before-snapshot-replace", "after-snapshot-replace"] as const) {
  test(`real v3 reduction recovery at ${point} uses only committed authorization`, async t => {
    const { root, layout, grant } = await managedLoop(t);
    const { digest: _digest, ...previous } = grant;
    const content = { ...previous, authority_revision: grant.authority_revision + 1,
      capabilities: { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false },
      proposal_authorized: false, proposal_source: "NONE" as const, proposal_policy_digest: null };
    const reduction = { ...content, digest: sha256Hex(canonicalJsonBytes(content)) };
    let callbackCount = 0;
    const faulted = await openLedger(layout, { fault: current => { if (current === point) throw new Error(`injected ${point}`); } });
    await assert.rejects(faulted.commitAuthorization(await faulted.cursor(), reduction), new RegExp(`injected ${point}`));
    const callsBeforeRecovery = callbackCount;
    const committed = ["after-commit", "before-snapshot-replace", "after-snapshot-replace"].includes(point);
    await faulted.recover();
    assert.equal(callbackCount, callsBeforeRecovery, "recovery must not replay writer callbacks");
    const view = await readLoopAuthority(root, layout.loopId);
    assert.equal(view.authorization!.capabilities.control_write, !committed);
    assert.equal(view.authorization!.digest, committed ? reduction.digest : grant.digest);
    if (committed) {
      let wrote = false;
      await assert.rejects(withAuthorityCommit(root, layout.loopId, {}, async () => { wrote = true; }), /authority/i);
      assert.equal(wrote, false);
      await assert.rejects(checkAuthority(root, layout.loopId, { implementation: true }), /authority/i);
    }
    const before = await readFile(layout.loopJson);
    await faulted.recover();
    assert.deepEqual(await readFile(layout.loopJson), before);
  });
}


test("a committed legacy v2 grant cannot enter managed reconstruction or mutate files", async t => {
  const { root, layout, grant } = await managedLoop(t);
  const events = (await readFile(layout.eventsJsonl, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const authIndex = events.findIndex(event => event.type === "AUTHORIZATION_COMMIT");
  const authCommit = events[authIndex];
  const path = join(layout.loopRoot, ".ledger", "artifacts", `${authCommit.payload.kind}.json`);
  const envelope = JSON.parse(await readFile(path, "utf8"));
  const { digest: _digest, task_kind: _kind, authority_revision: _revision, ...fields } = grant;
  const oldContent = { ...fields, schema_version: 2, entry_contract_version: "0.5.0",
    capabilities: { proposal: true, knowledge_adoption: true, plan_revision: true } };
  envelope.artifact = { ...oldContent, digest: sha256Hex(canonicalJsonBytes(oldContent)) };
  authCommit.payload.data_digest = sha256Hex(canonicalJsonBytes(envelope));
  const { hash: _hash, ...withoutHash } = authCommit;
  authCommit.hash = sha256Hex(Buffer.concat([Buffer.from(authCommit.previous_hash, "utf8"), Buffer.from(canonicalJsonBytes(withoutHash))]));
  await writeFile(path, canonicalJsonBytes(envelope));
  await writeFile(layout.eventsJsonl, events.slice(0, authIndex + 1).map(event => JSON.stringify(event)).join("\n") + "\n");
  await writeFile(layout.loopJson, canonicalJsonBytes({ ...envelope.state, last_event_sequence: authCommit.sequence, last_event_hash: authCommit.hash }));
  async function inventory(directory: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      files[target] = entry.isDirectory() ? "directory" : sha256Hex(await readFile(target));
      if (entry.isDirectory()) Object.assign(files, await inventory(target));
    }
    return files;
  }
  const ledger = await openLedger(layout);
  const before = await inventory(root);
  await assert.rejects(ledger.recover(), (error: unknown) => error instanceof LoopError && error.code === "AUTHORIZATION_REQUIRED");
  assert.deepEqual(await inventory(root), before);
  await assert.rejects(checkAuthority(root, layout.loopId), /fresh Loop|Unsupported/);
});
