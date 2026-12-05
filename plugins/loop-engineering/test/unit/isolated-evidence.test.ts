import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertIsolationAvailable, createIsolationContext, isolatedArguments, runIsolatedCommand } from "../../src/core/isolated-command.js";
import { importOrdinaryOutputs, readOrdinaryFile } from "../../src/core/safe-snapshot-output.js";
import { preflightSystemCxx, resolveSystemCxx, systemCxxPassed, validateSystemCxxRequest } from "../../src/core/system-cxx.js";
import { LoopError, sha256Hex } from "../../src/contracts/domain.js";
import type { SystemCxxRequest } from "../../src/contracts/harness.js";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "loop-isolation-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source"); await mkdir(source); await writeFile(join(source, "input.txt"), "immutable");
  const context = await createIsolationContext(source, join(root, "scratch"), process.execPath);
  return { root, source, context };
}
async function available(t: { skip(message: string): void }, context: Awaited<ReturnType<typeof createIsolationContext>>) {
  try { await assertIsolationAvailable(context); return true; }
  catch (error) { if (process.env.PAI_REQUIRE_LINUX_ISOLATION === "1") throw error; t.skip(`Strict Linux bwrap profile unavailable: ${String(error)}`); return false; }
}
test("same isolated profile denies source writes in command and version probe", async t => {
  const { context, source } = await fixture(t); if (!await available(t, context)) return;
  const script = `const fs=require('node:fs'); try{fs.writeFileSync('/source/input.txt','corrupt'); process.exit(9)}catch(e){if(e.code!=='EROFS'&&e.code!=='EACCES') throw e} console.log('denied')`;
  for (const role of ["version probe", "main command"]) {
    const result = await runIsolatedCommand(context, ["-e", script], 2000, 4096, 4096);
    assert.equal(result.exitCode, 0, `${role}: ${result.stderr}`); assert.equal(result.stdout.toString().trim(), "denied");
  }
  assert.equal(await readFile(join(source, "input.txt"), "utf8"), "immutable");
  const argv = await isolatedArguments(context, []);
  for (const flag of ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--cap-drop", "--clearenv"]) assert.ok(argv.includes(flag));
});
test("isolated command cannot reach host network, socket, home, run, or host process", async t => {
  const { context, root } = await fixture(t); if (!await available(t, context)) return;
  const socketPath = join(root, "host.sock"); const unix = createServer(); const tcp = createServer();
  await new Promise<void>(r => unix.listen(socketPath, r)); await new Promise<void>(r => tcp.listen(0, "127.0.0.1", r));
  t.after(async () => { await Promise.all([new Promise<void>(r => unix.close(() => r())), new Promise<void>(r => tcp.close(() => r()))]); });
  const port = (tcp.address() as { port: number }).port;
  const script = `const fs=require('node:fs'),net=require('node:net'); if(fs.existsSync(${JSON.stringify(root)})||fs.existsSync('/proc/${process.pid}/cmdline'))process.exit(9); const targets=[{path:${JSON.stringify(socketPath)}},{host:'127.0.0.1',port:${port}}]; Promise.all(targets.map(o=>new Promise((r,j)=>{const s=net.connect(o);s.on('connect',()=>j(Error('escaped')));s.on('error',()=>r());s.setTimeout(300,()=>{s.destroy();r()})}))).then(()=>console.log('blocked'),()=>process.exit(10));`;
  const result = await runIsolatedCommand(context, ["-e", script], 2000, 4096, 4096);
  assert.equal(result.exitCode, 0, result.stderr.toString()); assert.match(result.stdout.toString(), /blocked/u);
});
test("timeout kills detached descendants in the private PID namespace", async t => {
  const { context } = await fixture(t); if (!await available(t, context)) return;
  const script = `const cp=require('node:child_process'); cp.spawn('/usr/bin/setsid',['/bin/sh','-c','sleep 0.4; echo escaped > /scratch/escaped'],{detached:true,stdio:'ignore'}).unref(); setInterval(()=>{},1000);`;
  const result = await runIsolatedCommand(context, ["-e", script], 150, 4096, 4096);
  assert.match(result.terminationPath, /^TIMEOUT_BWRAP_PID_NAMESPACE_KILL$/u);
  await new Promise(r => setTimeout(r, 500));
  await assert.rejects(access(join(context.scratchRoot, "escaped")));
});
test("missing bwrap blocks without running the requested executable", async t => {
  const { context } = await fixture(t);
  await assert.rejects(runIsolatedCommand({ ...context, bwrapPath: "/missing-bwrap" }, ["-e", "throw Error('must never run')"], 1000, 4096, 4096), /could not start/u);
});
test("output importer rejects symlinks, parent symlinks, hardlinks, escapes and special files", async t => {
  const { root, context } = await fixture(t);
  await writeFile(join(root, "secret"), "secret");
  await symlink(join(root, "secret"), join(context.scratchRoot, "symlink"));
  await symlink(root, join(context.scratchRoot, "parent"));
  await link(join(root, "secret"), join(context.scratchRoot, "hardlink"));
  for (const path of ["symlink", "parent/secret", "hardlink", "../secret", "/etc/passwd"]) await assert.rejects(readOrdinaryFile(context.scratchRoot, path));
  const server = createServer(); const sock = join(context.scratchRoot, "special.sock"); await new Promise<void>(r => server.listen(sock, r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  await assert.rejects(readOrdinaryFile(context.scratchRoot, "special.sock"));
  await writeFile(join(context.scratchRoot, "ordinary.txt"), "copied bytes");
  const entries = await importOrdinaryOutputs(context.scratchRoot, join(root, "imported"), [{ path: "ordinary.txt", provenance: "test output" }]);
  assert.equal(entries.length, 1); assert.equal(await readFile(join(root, "imported", "ordinary.txt"), "utf8"), "copied bytes");
});

test("system-cxx accepts only explicit system compiler paths and exact profile fields", async () => {
  for (const compiler of ["g++", "/tmp/g++", "/usr/local/bin/g++", "/usr/bin/../local/bin/g++", "/usr/bin/subdir/g++"]) {
    assert.throws(() => validateSystemCxxRequest({ profile: "system-cxx", compiler }), /system-cxx/u);
  }
  assert.throws(() => validateSystemCxxRequest({ profile: "system-cxx", compiler: "/usr/bin/g++", mounts: ["/home"] } as unknown as SystemCxxRequest));
  await assert.rejects(resolveSystemCxx({ profile: "system-cxx", compiler: "/usr/bin/loop-missing-compiler" }), /does not exist/u);
});

test("system-cxx compiles links and runs C++17 with readonly headers and independent scratch", async t => {
  let profile;
  try { profile = await resolveSystemCxx({ profile: "system-cxx", compiler: "/usr/bin/c++" }); }
  catch (error) { if (process.env.PAI_REQUIRE_LINUX_ISOLATION === "1") throw error; t.skip(`System C++ compiler unavailable: ${String(error)}`); return; }
  const { context, root, source } = await fixture(t);
  context.toolchain = profile;
  if (!await available(t, context)) return;
  const evidence = await preflightSystemCxx(context, join(root, "preflight"), 30000);
  assert.ok(systemCxxPassed(evidence), JSON.stringify(evidence.probes));
  assert.deepEqual(evidence.probes.map(probe => probe.stage), ["VERSION", "COMPILE", "RUN"]);
  assert.equal(evidence.probes[2]!.stdout, "17\n");
  assert.equal(evidence.compiler_digest, sha256Hex(await readFile(evidence.compiler_path)));
  assert.match(evidence.profile_digest, /^[0-9a-f]{64}$/u);
  assert.ok(evidence.read_only_roots.includes("/usr/include"));
  await assert.rejects(access(join(context.scratchRoot, "system-cxx-smoke")));
  const denied = await runIsolatedCommand(context, ["-e", "const fs=require('node:fs');for(const p of ['/source/input.txt','/usr/include/stdio.h']){try{fs.openSync(p,'w');process.exit(9)}catch(e){if(!['EROFS','EACCES'].includes(e.code))throw e}}"], 2000, 4096, 4096);
  assert.equal(denied.exitCode, 0, denied.stderr.toString());
  assert.equal(await readFile(join(source, "input.txt"), "utf8"), "immutable");
  const drifted = { ...context, toolchain: { ...profile, compiler_digest: sha256Hex("different compiler") } };
  await assert.rejects(runIsolatedCommand(drifted, ["--version"], 2000, 4096, 4096), /Compiler changed/u);
});

test("runtime-only profile reproduces missing headers without classifying a business test", async t => {
  let profile;
  try { profile = await resolveSystemCxx({ profile: "system-cxx", compiler: "/usr/bin/c++" }); }
  catch (error) { if (process.env.PAI_REQUIRE_LINUX_ISOLATION === "1") throw error; t.skip(String(error)); return; }
  const { context, root } = await fixture(t); if (!await available(t, context)) return;
  await writeFile(join(context.scratchRoot, "missing.cpp"), "#include <chrono>\nint main() {}\n");
  const compiler = await createIsolationContext(context.snapshotRoot, context.scratchRoot, profile.compiler_path);
  compiler.invocationPath = profile.compiler_path;
  const result = await runIsolatedCommand(compiler, ["-std=c++17", "/scratch/missing.cpp", "-o", "/scratch/missing"], 30000, 4096, 4096);
  assert.notEqual(result.exitCode, 0); assert.match(result.stderr.toString(), /chrono/u);
  const failed = await preflightSystemCxx({ ...context, toolchain: await resolveSystemCxx({ profile: "system-cxx", compiler: "/usr/bin/true" }) }, join(root, "false-compiler"), 5000);
  assert.equal(systemCxxPassed(failed), false);
  assert.equal(failed.probes.at(-1)?.termination_path, "PROBE_EXECUTABLE_UNAVAILABLE");
});

test("isolation setup errors retain stage and raw diagnostics", async t => {
  const { context } = await fixture(t);
  await assert.rejects(assertIsolationAvailable({ ...context, bwrapPath: "/usr/bin/false" }), (error: unknown) => {
    assert.ok(error instanceof LoopError); assert.equal(error.code, "ISOLATION_UNAVAILABLE");
    assert.equal(error.details.stage, "ISOLATION_SETUP");
    assert.equal((error.details.probe as { exit_code: number }).exit_code, 1);
    return true;
  });
});

test("outer NETLINK_ROUTE denial fails the exact strict profile without retrying a weaker profile", async t => {
  const { context, root } = await fixture(t);
  const launcher = join(root, "denied-bwrap");
  await writeFile(launcher, "#!/bin/sh\nprintf '%s\\n' 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted (NETLINK_ROUTE)' >&2\nexit 1\n", { mode: 0o700 });
  await assert.rejects(assertIsolationAvailable({ ...context, bwrapPath: launcher }), (error: unknown) => {
    assert.ok(error instanceof LoopError); assert.equal(error.code, "ISOLATION_UNAVAILABLE");
    assert.equal(error.details.stage, "ISOLATION_SETUP");
    assert.match(String(error.details.diagnostic), /NETLINK_ROUTE/u);
    const probe = error.details.probe as { exit_code: number; stderr: string };
    assert.equal(probe.exit_code, 1); assert.match(probe.stderr, /Operation not permitted/u);
    return true;
  });
  const argv = await isolatedArguments(context, []);
  assert.ok(argv.includes("--unshare-net")); assert.ok(argv.includes("--cap-drop"));
  assert.ok(!argv.includes("--share-net"));
});
