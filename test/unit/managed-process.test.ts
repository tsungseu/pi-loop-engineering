import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertManagedProcessAvailable, spawnManagedProcess } from "../../src/core/managed-process.js";

test("managed Linux sessions open a private PTY and exchange bytes in both directions", { skip: process.platform !== "linux", timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-managed-pty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assertManagedProcessAvailable();
  const hostDevpts = await stat("/dev/pts");
  const script = `
import json, os, select, sys, tty
sys.stdin.buffer.read()
master, slave = os.openpty()
try:
    tty.setraw(slave)
    assert os.isatty(master) and os.isatty(slave)
    os.write(master, b"controller-to-terminal")
    assert select.select([slave], [], [], 2)[0], "slave received no bytes"
    assert os.read(slave, 4096) == b"controller-to-terminal"
    os.write(slave, b"terminal-to-controller")
    assert select.select([master], [], [], 2)[0], "master received no bytes"
    assert os.read(master, 4096) == b"terminal-to-controller"
    print(json.dumps({"terminal": os.ttyname(slave), "devpts_device": os.stat("/dev/pts").st_dev, "duplex": True}))
finally:
    os.close(master)
    os.close(slave)
`;
  const managed = await spawnManagedProcess("/usr/bin/python3", ["-c", script], { cwd: root });
  const child = managed.child;
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await closed;
  });
  const proof = await managed.proof;
  assert.ok(proof.namespaceInitPid > 0);
  child.stdin.end();
  const result = await closed;
  assert.equal(result.signal, null, stderr);
  assert.equal(result.code, 0, stderr);
  const output = JSON.parse(stdout) as { terminal: string; devpts_device: number; duplex: boolean };
  assert.match(output.terminal, /^\/dev\/pts\/\d+$/u);
  assert.notEqual(output.devpts_device, hostDevpts.dev, "Managed sessions must not reuse the host devpts mount");
  assert.equal(output.duplex, true);
});
