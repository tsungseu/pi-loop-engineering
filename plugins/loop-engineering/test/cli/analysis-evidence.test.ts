import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { analysisEvidenceFixture } from "../helpers/analysis-evidence.js";
import { evidencePaths, runLoopEvidence, verifyAnalysisEvidence } from "../../src/core/evidence.js";
import { validateSchema } from "../../src/core/schema.js";

const cli = process.env.PAI_TEST_CLI_ROOT ? join(process.env.PAI_TEST_CLI_ROOT, "cli", "loopctl.js") : fileURLToPath(new URL("../../src/cli/loopctl.js", import.meta.url));
test("evidence-capture CLI publishes source observation without fabricated execution", async t => {
  const { root, layout, request } = await analysisEvidenceFixture(t);
  const path = join(layout.loopRoot, "observation-request.json");
  await writeFile(path, JSON.stringify({ loop_id: request.loop_id, evidence_id: "E-OBSERVED", work_item_id: "inspect", attempt: 1, actor_role: "analyst", expected_snapshot_digest: request.expected_snapshot_digest, summary: "The supplied text is unchanged source.", source_paths: ["subject.txt"] }));
  const result = spawnSync(process.execPath, [cli, "evidence-capture", "--workspace", root, "--request", path], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const record = JSON.parse(result.stdout); assert.equal(record.kind, "OBSERVATION"); assert.equal(record.result, "OBSERVED"); assert.equal(record.scope, "SOURCE_STATIC");
  for (const key of ["argv", "exit_code", "tool_versions", "stdout_path", "h1_digest"]) assert.equal(key in record, false, key);
  assert.throws(() => validateSchema("evidence", { ...record, exit_code: 0, result: "PASS" }));
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
});
test("analysis commands preserve project failures and classify failed version probes as NOT_RUN", async t => {
  const { root, request } = await analysisEvidenceFixture(t, "REVIEW");
  const failed = await runLoopEvidence(root, { ...request, args: ["-e", "process.stderr.write('actual failure');process.exit(7)"] });
  assert.equal(failed.kind, "COMMAND"); if (failed.kind !== "COMMAND") return;
  assert.equal(failed.result, "FAIL"); assert.equal(failed.exit_code, 7); assert.equal(failed.scope, "SOURCE_STATIC");
  const versionFailed = await runLoopEvidence(root, { ...request, evidence_id: "E-PROBE-FAILED", version_args: ["-e", "require('node:fs').writeFileSync('/source/subject.txt','bad')"] });
  assert.equal(versionFailed.kind, "COMMAND"); if (versionFailed.kind !== "COMMAND") return;
  assert.equal(versionFailed.result, "NOT_RUN"); assert.equal(versionFailed.exit_code, null); assert.match(versionFailed.termination_path, /COMMAND_NOT_RUN/u); assert.notEqual(versionFailed.version_probe?.exit_code, 0);
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 2);
});

test("missing ROS dependencies are NOT_RUN without invoking project command or installing packages", async t => {
  const { root, request } = await analysisEvidenceFixture(t);
  const record = await runLoopEvidence(root, { ...request, validation_environment: { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++",
    requirements: { cmake_packages: ["loop_missing_dependency_070"], pkg_config_packages: [], python_modules: [] }, runtime_probe: "build-only" },
    args: ["-e", "process.stdout.write('PROJECT_EXECUTED');process.exit(9)"] });
  assert.equal(record.kind, "COMMAND"); if (record.kind !== "COMMAND") return;
  assert.equal(record.result, "NOT_RUN"); assert.equal(record.exit_code, null);
  assert.equal(record.failure_stage, "ENVIRONMENT_PREFLIGHT");
  assert.equal(record.validation_environment?.status, "NOT_READY");
  assert.equal(record.validation_environment?.failure_stage, "DEPENDENCY_RESOLUTION");
  assert.equal(await readFile(record.stdout_path, "utf8"), "");
  assert.throws(() => validateSchema("evidence", { ...record, result: "PASS" }));
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
});
test("analysis outputs are copied from scratch and malicious links are failure evidence", async t => {
  const { root, request } = await analysisEvidenceFixture(t);
  const ordinary = await runLoopEvidence(root, { ...request, args: ["-e", "require('node:fs').writeFileSync('/scratch/result.txt','actual output')"], declared_artifacts: [{ kind: "file", path: "result.txt", provenance: "command output" }] });
  assert.equal(ordinary.result, "PASS");
  const escaped = await runLoopEvidence(root, { ...request, evidence_id: "E-LINK", args: ["-e", "require('node:fs').symlinkSync('/source/subject.txt','/scratch/result.txt')"], declared_artifacts: [{ kind: "file", path: "result.txt", provenance: "malicious link" }] });
  assert.equal(escaped.result, "FAIL"); assert.equal(escaped.kind, "COMMAND"); if (escaped.kind === "COMMAND") assert.match(escaped.termination_path, /OUTPUT_IMPORT_REJECTED/u);
});


test("PLAN and REVIEW cannot claim replay or simulation command scope", async t => {
  const { root, request } = await analysisEvidenceFixture(t);
  for (const scope of ["REPLAY", "SIMULATION", "SIL"]) {
    await assert.rejects(runLoopEvidence(root, { ...request, scope } as unknown as typeof request), /SOURCE_STATIC or UNIT/u);
  }
});

test("system-cxx evidence records compiler probes and separates command failures", async t => {
  const { root, request } = await analysisEvidenceFixture(t, "REVIEW");
  const record = await runLoopEvidence(root, { ...request, evidence_id: "E-CXX-FAIL", toolchain: { profile: "system-cxx", compiler: "/usr/bin/c++" }, timeout_ms: 30000, args: ["-e", "process.stderr.write('actual command failed');process.exit(7)"] });
  assert.equal(record.kind, "COMMAND"); if (record.kind !== "COMMAND") return;
  assert.equal(record.failure_stage, "COMMAND"); assert.equal(record.result, "FAIL"); assert.equal(record.exit_code, 7);
  assert.deepEqual(record.toolchain?.probes.map(probe => [probe.stage, probe.exit_code]), [["VERSION", 0], ["COMPILE", 0], ["RUN", 0]]);
  assert.match(record.toolchain!.compiler_path, /^\/usr\/bin\//u);
  assert.ok(record.tool_versions[record.toolchain!.compiler_path]);
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
});

test("failed compiler preflight is NOT_RUN and preserves raw output without running requested command", async t => {
  const { root, request } = await analysisEvidenceFixture(t);
  const record = await runLoopEvidence(root, { ...request, toolchain: { profile: "system-cxx", compiler: "/usr/bin/false" }, args: ["-e", "console.log('must not execute');process.exit(9)"] });
  assert.equal(record.kind, "COMMAND"); if (record.kind !== "COMMAND") return;
  assert.equal(record.result, "NOT_RUN"); assert.equal(record.failure_stage, "TOOLCHAIN_PREFLIGHT"); assert.equal(record.exit_code, null);
  assert.equal(record.toolchain?.probes.length, 1); assert.equal(record.toolchain?.probes[0]?.exit_code, 1);
  assert.match(record.termination_path, /TOOLCHAIN_PREFLIGHT_FAILED_COMMAND_NOT_RUN/u);
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
  assert.throws(() => validateSchema("evidence", { ...record, result: "PASS" }));
});

test("system-cxx builds multiple immutable source files and imports actual runtime artifacts", async t => {
  const files = {
    "model/value.h": "#pragma once\nint value();\n",
    "value.cpp": "#include <chrono>\n#include <thread>\n#include \"model/value.h\"\nint value() { int n = 0; std::thread worker([&] { n = 42; }); worker.join(); auto now = std::chrono::steady_clock::now(); (void)now; return n; }\n",
    "main.cpp": "#include <iostream>\n#include \"model/value.h\"\nint main() { const int n = value(); std::cout << n << '\\n'; return n == 42 ? 0 : 1; }\n",
  };
  const { root, layout, request } = await analysisEvidenceFixture(t, "REVIEW", files);
  const record = await runLoopEvidence(root, { ...request, evidence_id: "E-CXX-MULTIFILE", scope: "UNIT", executable: "/bin/bash", toolchain: { profile: "system-cxx", compiler: "/usr/bin/c++" }, timeout_ms: 30000,
    args: ["-c", "set -eu\n/usr/bin/g++ -std=c++17 -pthread -I/source /source/value.cpp /source/main.cpp -o /scratch/multifile\n/scratch/multifile > /scratch/result.txt\ncat /scratch/result.txt\nif printf changed > /source/model/value.h; then exit 90; fi"],
    declared_artifacts: [{ kind: "file", path: "multifile", provenance: "Actual C++ linked executable" }, { kind: "file", path: "result.txt", provenance: "Actual executable stdout" }] });
  assert.equal(record.kind, "COMMAND"); if (record.kind !== "COMMAND") return;
  assert.equal(record.result, "PASS", JSON.stringify({ failure_stage: record.failure_stage, termination_path: record.termination_path,
    exit_code: record.exit_code, version_probe: record.version_probe, toolchain_probes: record.toolchain?.probes,
    artifact_import_error: record.artifact_import_error, stderr: await readFile(record.stderr_path, "utf8") }, null, 2));
  assert.equal(record.failure_stage, undefined); assert.equal(record.exit_code, 0);
  assert.equal(await readFile(record.stdout_path, "utf8"), "42\n");
  const paths = evidencePaths(layout, record.evidence_id);
  assert.equal(await readFile(join(paths.root, "artifacts/result.txt"), "utf8"), "42\n");
  assert.ok((await readFile(join(paths.root, "artifacts/multifile"))).length > 0);
  for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(root, path), "utf8"), text);
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
  const wrongOrder = { ...record, toolchain: { ...record.toolchain!, probes: [...record.toolchain!.probes].reverse() } };
  assert.throws(() => validateSchema("evidence", wrongOrder));
});

test("ROS environment readiness does not hide actual project compilation failures", { skip: process.env.PAI_RUN_ROS2_NATIVE !== "1", timeout: 300000 }, async t => {
  const { root, request } = await analysisEvidenceFixture(t, "REVIEW", { "broken.cpp": "int main() { this is not valid C++; }\n" });
  const record = await runLoopEvidence(root, { ...request, scope: "UNIT", executable: "/usr/bin/bash", version_args: ["--version"], timeout_ms: 120000,
    validation_environment: { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++", requirements: { cmake_packages: [], pkg_config_packages: [], python_modules: [] }, runtime_probe: "build-only" },
    args: ["-eu", "-c", "/usr/bin/c++ -std=c++17 /source/broken.cpp -o /scratch/project"] });
  assert.equal(record.kind, "COMMAND"); if (record.kind !== "COMMAND") return;
  assert.equal(record.validation_environment?.status, "READY", JSON.stringify(record.validation_environment));
  assert.equal(record.result, "FAIL"); assert.equal(record.failure_stage, "COMMAND"); assert.notEqual(record.exit_code, null); assert.notEqual(record.exit_code, 0);
  assert.match(await readFile(record.stderr_path, "utf8"), /error:/u);
  assert.throws(() => validateSchema("evidence", { ...record, validation_environment: { ...record.validation_environment, probes: [...record.validation_environment!.probes].reverse() } }));
  assert.throws(() => validateSchema("evidence", { ...record, validation_environment: { ...record.validation_environment, status: "NOT_READY", failure_stage: "CMAKE_BUILD" } }));
  assert.equal((await verifyAnalysisEvidence(root, request.loop_id)).length, 1);
});
