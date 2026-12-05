import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { bootstrapLoop } from "../../src/cli/loopctl.js";
import { openLedger } from "../../src/core/ledger.js";
import { captureSourceSnapshot } from "../../src/core/subject-snapshot.js";
import { resolveLayout } from "../../src/core/paths.js";
import type { EvidenceRunRequest } from "../../src/core/evidence.js";

export async function analysisEvidenceFixture(t: TestContext, kind: "PLAN" | "REVIEW" = "PLAN", files: Readonly<Record<string, string>> = { "subject.txt": "unchanged source" }) {
  const root = await mkdtemp(join(tmpdir(), "loop-analysis-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); }
  const initial = await bootstrapLoop({ workspace: root, task: "Inspect the source", activation: { prompt: `$loop-engineering ${kind.toLowerCase()} inspect the source` } });
  const layout = resolveLayout(root, initial.loop_id); const ledger = await openLedger(layout);
  await ledger.transition("CONTRACTED", "ACTIVE", await ledger.cursor());
  const snapshot = await captureSourceSnapshot({ workspace: root, loopId: initial.loop_id, paths: Object.keys(files) });
  await ledger.transition("ANALYZING", "ACTIVE", await ledger.cursor());
  const request: EvidenceRunRequest = { loop_id: initial.loop_id, evidence_id: "E-READONLY-1", work_item_id: "inspect", attempt: 1, actor_role: "analyst", expected_snapshot_digest: snapshot.digest,
    scope: "SOURCE_STATIC", executable: process.execPath, version_args: ["--version"], args: ["-e", "console.log(require('node:fs').readFileSync('/source/subject.txt','utf8'))"],
    env_allowlist: [], timeout_ms: 5000, stdout_limit_bytes: 4096, stderr_limit_bytes: 4096, declared_artifacts: [] };
  return { root, layout, ledger, snapshot, request };
}

/** Explicitly synthetic verifier output for controller tests; never model-success evidence. */
export function supportedAnalysisPayload(found: import("../../src/contracts/analysis-workflow.js").AnalysisPayload): import("../../src/contracts/analysis-workflow.js").AnalysisPayload {
  return { ...found, verdict: "ADJUDICATED", checks: found.findings.map(finding => ({ finding_id: finding.id, outcome: "SUPPORTED", evidence: [...finding.evidence], ...(finding.source_refs ? { source_refs: [...finding.source_refs] } : {}), reason: "Fixture independently inspected the bound static claim; the defect remains open." })) };
}

/** Controller-bound synthetic fixtures; never native evidence. */
export function bindAnalysisPayload(payload: import("../../src/contracts/analysis-workflow.js").AnalysisPayload, packet: import("../../src/contracts/analysis-workflow.js").AnalysisSourcePacket): import("../../src/contracts/analysis-workflow.js").AnalysisPayload {
  return { ...payload, findings: payload.findings.map(finding => ({ ...finding, source_refs: finding.source_refs ?? packet.slices.slice(0, 1).map(slice => slice.id) })),
    ...(payload.checks ? { checks: payload.checks.map(check => ({ ...check, source_refs: check.source_refs ?? packet.slices.slice(0, 1).map(slice => slice.id) })) } : {}),
    scope_coverage: payload.scope_coverage ?? { packet_digest: packet.digest, inspected_ref_ids: packet.slices.map(slice => slice.id), missing_ref_ids: packet.unavailable.map(ref => ref.id),
      conclusion: packet.unavailable.length ? "INSUFFICIENT" : "COMPLETE", counterexample_search: "Synthetic fixture inspected every supplied source slice for omissions and counterexamples." } };
}
