import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:net";
import { assertValidationEnvironmentCurrent, createValidationIsolationContext, preflightValidationEnvironment, resolveValidationEnvironment, unavailableValidationEnvironment, validateValidationEnvironmentRequest, validationEnvironmentRequestDigest, type Ros2NativeEnvironmentRequest } from "../../src/core/validation-environment.js";
import { isolatedArguments, runIsolatedCommand } from "../../src/core/isolated-command.js";

const request: Ros2NativeEnvironmentRequest = { schema_version: 1, profile: "ros2-native", ros_distro: "humble", compiler: "/usr/bin/c++", requirements: { cmake_packages: ["rclcpp"], pkg_config_packages: [], python_modules: ["rclpy"] }, runtime_probe: "ros2-loopback" };
test("ros2-native accepts only the bounded profile and dependency names", () => {
  assert.doesNotThrow(() => validateValidationEnvironmentRequest(request));
  for (const bad of [{ ...request, mounts: ["/home"] }, { ...request, compiler: "/tmp/c++" }, { ...request, ros_distro: "rolling" }, { ...request, environment: { HOME: "/home" } }, { ...request, requirements: { ...request.requirements, cmake_packages: ["foo);execute_process(COMMAND evil)"] } }, { ...request, requirements: { ...request.requirements, python_modules: ["os;exit()"] } }]) {
    assert.throws(() => validateValidationEnvironmentRequest(bad as Ros2NativeEnvironmentRequest));
  }
  assert.notEqual(validationEnvironmentRequestDigest(request), validationEnvironmentRequestDigest({ ...request, runtime_probe: "build-only" }));
});
test("missing package closure is explicit NOT_READY without installing dependencies", async t => {
  const root = await mkdtemp(join(tmpdir(), "loop-missing-ros-")); t.after(() => rm(root, { recursive: true, force: true }));
  const missing = { ...request, requirements: { ...request.requirements, cmake_packages: ["loop_deliberately_absent_package_070"] } };
  let caught: unknown;
  try { await resolveValidationEnvironment(missing, { scratch_root: root }); } catch (error) { caught = error; }
  assert.ok(caught);
  const receipt = unavailableValidationEnvironment(missing, caught);
  assert.equal(receipt.status, "NOT_READY"); assert.equal(receipt.failure_stage, "DEPENDENCY_RESOLUTION"); assert.equal(receipt.probes.length, 0);
  assert.match(receipt.diagnostics.join("\n"), /missing|requires|ENOENT/iu);
});

test("sealed ROS native environment builds interfaces, isolates host resources, and invalidates changed closure", { skip: process.env.PAI_RUN_ROS2_NATIVE !== "1", timeout: 300000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "loop-ros-native-")); t.after(() => rm(root, { recursive: true, force: true }));
  const resolved = await resolveValidationEnvironment(request, { scratch_root: root });
  const receipt = await preflightValidationEnvironment(resolved, { timeout_ms: 120000 });
  assert.equal(receipt.status, "READY", JSON.stringify(receipt));
  await assertValidationEnvironmentCurrent(resolved, receipt);
  const source = join(root, "project"); await mkdir(source); await writeFile(join(source, "immutable.txt"), "unchanged");
  const context = await createValidationIsolationContext(resolved, source, join(root, "project-output"), "/usr/bin/bash");
  const argv = await isolatedArguments(context, []);
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--ro-bind") assert.ok(!["/", "/usr", "/usr/bin", "/usr/lib", "/opt", "/opt/ros/humble", "/home"].includes(argv[i + 1]!));
  assert.ok(argv.includes("--unshare-net")); assert.ok(argv.includes("--clearenv"));
  const server = createServer(); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const socket = createServer(); const socketPath = join(root, "host.sock"); await new Promise<void>(done => socket.listen(socketPath, done));
  t.after(async () => { await Promise.all([new Promise<void>(done => server.close(() => done())), new Promise<void>(done => socket.close(() => done()))]); });
  const port = (server.address() as { port: number }).port;
  await writeFile(join(source, "denied.py"), `import os,socket\nfor p in ['/source/immutable.txt','/usr/include/stdio.h']:\n try:\n  open(p,'w');raise AssertionError('write escaped')\n except OSError:pass\nassert not os.path.exists(${JSON.stringify(root)})\nassert not os.path.exists('/proc/${process.pid}/cmdline')\nfor family,address in [(socket.AF_INET,('127.0.0.1',${port})),(socket.AF_UNIX,${JSON.stringify(socketPath)})]:\n s=socket.socket(family);s.settimeout(0.3)\n try:\n  s.connect(address);raise AssertionError('host socket escaped')\n except OSError:pass\n finally:s.close()\n`);
  const denied = await runIsolatedCommand(context, ["-eu", "-c", "/usr/bin/python3 /source/denied.py"], 5000, 4096, 4096);
  assert.equal(denied.exitCode, 0, denied.stderr.toString()); assert.equal(await readFile(join(source, "immutable.txt"), "utf8"), "unchanged");
  const extra = join(resolved.root, "usr/lib/loop-injected.py"); await writeFile(extra, "bad");
  await assert.rejects(assertValidationEnvironmentCurrent(resolved, receipt), /unexpected|substituted/u); await rm(extra);
  const target = resolved.entries.find(entry => entry.kind === "file" && entry.path.endsWith("/true"))!;
  const sealed = join(resolved.root, target.path); const original = await readFile(sealed); await chmod(sealed, 0o600); await writeFile(sealed, "changed");
  await assert.rejects(assertValidationEnvironmentCurrent(resolved, receipt), /bytes|permissions/u);
  await writeFile(sealed, original); await chmod(sealed, target.mode);
  await assert.rejects(assertValidationEnvironmentCurrent(resolved, { ...receipt, status: "NOT_READY" }), /absent|failed|stale|altered/u);
  await assert.rejects(assertValidationEnvironmentCurrent({ ...resolved, metadata: { ...resolved.metadata, "/var/lib/dpkg/status": "0".repeat(64) as typeof resolved.environment_digest } }, receipt), /identity/u);
});
