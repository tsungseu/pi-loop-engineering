import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LoopError, sha256Hex, type Digest } from "../contracts/domain.js";
import type { SourceSnapshot } from "../contracts/analysis.js";
import { readOrdinaryFile } from "./safe-snapshot-output.js";
import type { SystemCxxEvidence } from "../contracts/harness.js";

export const ISOLATION_PROFILE = "LINUX_BWRAP_READ_ONLY" as const;
export const ISOLATED_ENVIRONMENT = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C", HOME: "/nonexistent", TMPDIR: "/tmp", LOOP_OUTPUT_DIR: "/scratch" } as const;
export interface IsolatedCapture { stdout: Buffer; stderr: Buffer; exitCode: number | null; signal: string | null; terminationPath: string; }
export interface IsolationContext { snapshotRoot: string; scratchRoot: string; executablePath: string; executableDigest: Digest; bwrapPath: string; invocationPath?: string; toolchain?: Omit<SystemCxxEvidence, "probes">; validationEnvironment?: { root: string; environment: Readonly<Record<string, string>> }; }
const runtimePaths = ["/usr/bin", "/usr/lib", "/usr/lib64"];

/** Copy exactly the committed input bytes, never mount the live project into a command. */
export async function materializeSnapshot(workspace: string, snapshot: SourceSnapshot, target: string): Promise<void> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const entry of snapshot.entries) {
    const bytes = entry.text === undefined ? await readOrdinaryFile(workspace, entry.path) : Buffer.from(entry.text);
    if (sha256Hex(bytes) !== entry.digest || bytes.length !== entry.bytes) throw new LoopError("HARNESS_DRIFT", "Snapshot bytes changed before isolation.", { path: entry.path });
    if (!entry.path || entry.path.split("/").some(p => !p || p === "." || p === "..") || entry.path.startsWith("/") || entry.path.includes("\\")) throw new LoopError("SCHEMA_INVALID", "Invalid snapshot path.");
    const path = join(target, entry.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: "wx", mode: 0o400 });
  }
}
export async function createIsolationContext(snapshotRoot: string, scratchRoot: string, executable: string, toolchain?: Omit<SystemCxxEvidence, "probes">): Promise<IsolationContext> {
  if (process.platform !== "linux") throw new LoopError("ISOLATION_UNAVAILABLE", "Read-only command execution requires Linux bubblewrap isolation; static observations remain available.", { stage: "ISOLATION_SETUP" });
  let bwrapPath: string;
  try { bwrapPath = await realpath("/usr/bin/bwrap"); } catch { throw new LoopError("ISOLATION_UNAVAILABLE", "Bubblewrap is unavailable; command execution is blocked and static observations remain available.", { stage: "ISOLATION_SETUP" }); }
  if (!executable.startsWith("/")) throw new LoopError("SCHEMA_INVALID", "An absolute executable is required.");
  const executablePath = await realpath(executable);
  if (!(await lstat(executablePath)).isFile()) throw new LoopError("SCHEMA_INVALID", "Executable must be a regular file.");
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  return { snapshotRoot: await realpath(snapshotRoot), scratchRoot: await realpath(scratchRoot), executablePath, executableDigest: sha256Hex(await readFile(executablePath)), bwrapPath, ...(toolchain ? { toolchain } : {}), ...(toolchain?.compiler_path === executablePath ? { invocationPath: executablePath } : {}) };
}
export async function isolatedArguments(context: IsolationContext, args: readonly string[]): Promise<string[]> {
  const result = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--unshare-cgroup-try", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--hostname", "loop-evidence", "--clearenv"];
  if (context.validationEnvironment) {
    // Only the sealed package-file closure is exposed. Never bind live /usr or /opt.
    for (const path of ["usr", "opt"]) if (await lstat(join(context.validationEnvironment.root, path)).catch(() => null)) result.push("--ro-bind", join(context.validationEnvironment.root, path), `/${path}`);
    for (const name of ["bin", "lib", "lib64"]) result.push("--symlink", `usr/${name}`, `/${name}`);
  } else {
  for (const path of runtimePaths) {
    if (await lstat(path).catch(() => null)) result.push("--ro-bind", path, path);
  }
  if (context.toolchain?.read_only_roots.includes("/usr/include")) result.push("--ro-bind", "/usr/include", "/usr/include");
  for (const name of ["bin", "lib", "lib64"]) {
    if (await lstat(`/${name}`).catch(() => null)) result.push("--ro-bind", `/${name}`, `/${name}`);
  }
  }
  result.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run", "--dir", "/home", "--dir", "/runtime",
    "--ro-bind", context.snapshotRoot, "/source", "--bind", context.scratchRoot, "/scratch", "--chdir", "/source");
  if (!context.validationEnvironment) result.push("--ro-bind", context.executablePath, "/runtime/tool");
  for (const [name, value] of Object.entries(context.validationEnvironment?.environment ?? ISOLATED_ENVIRONMENT)) result.push("--setenv", name, value);
  return [...result, "--", context.invocationPath ?? "/runtime/tool", ...args];
}
function groupAlive(pid: number): boolean { try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } }
/** bwrap's PID-namespace init death kills namespace descendants, including setsid descendants. */
export async function runIsolatedCommand(context: IsolationContext, args: readonly string[], timeoutMs: number, stdoutLimit: number, stderrLimit: number): Promise<IsolatedCapture> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || [stdoutLimit, stderrLimit].some(n => !Number.isSafeInteger(n) || n < 0 || n > 64 * 1024 * 1024)) throw new LoopError("SCHEMA_INVALID", "Invalid command capture bounds.");
  if (sha256Hex(await readFile(context.executablePath)) !== context.executableDigest) throw new LoopError("HARNESS_DRIFT", "Executable changed before isolated execution.");
  if (context.toolchain && sha256Hex(await readFile(context.toolchain.compiler_path)) !== context.toolchain.compiler_digest) throw new LoopError("HARNESS_DRIFT", "Compiler changed before isolated execution.");
  const argv = await isolatedArguments(context, args);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(context.bwrapPath, argv, { cwd: "/", env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] }; const lengths = { stdout: 0, stderr: 0 };
    let terminationPath = "NATURAL_EXIT";
    let spawnError: Error | undefined;
    const terminate = (reason: string): void => {
      if (terminationPath !== "NATURAL_EXIT") return;
      terminationPath = `${reason}_BWRAP_PID_NAMESPACE_KILL`;
      if (child.pid !== undefined) { try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") spawnError = e as Error; } }
    };
    const timer = setTimeout(() => terminate("TIMEOUT"), timeoutMs);
    for (const stream of ["stdout", "stderr"] as const) child[stream].on("data", (bytes: Buffer) => {
      const limit = stream === "stdout" ? stdoutLimit : stderrLimit;
      const remaining = Math.max(0, limit - lengths[stream]);
      chunks[stream].push(bytes.subarray(0, remaining)); lengths[stream] += Math.min(remaining, bytes.length);
      if (bytes.length > remaining) terminate(`${stream.toUpperCase()}_LIMIT`);
    });
    child.on("error", error => { spawnError = error; });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      void (async () => {
        if (child.pid !== undefined) {
          // Even a natural exit must leave no managed process group behind.
          if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
          const deadline = Date.now() + 3000;
          while (groupAlive(child.pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
          if (groupAlive(child.pid)) throw new LoopError("RECONCILE_REQUIRED", "Managed command process group remains alive; evidence cannot be published.");
        }
        if (spawnError) throw new LoopError("ISOLATION_UNAVAILABLE", "Bubblewrap execution could not start; static observations remain available.", { stage: "ISOLATION_SETUP", cause: spawnError.message, stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8") });
        return { stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr), exitCode, signal, terminationPath };
      })().then(resolvePromise, rejectPromise);
    });
  });
}
export async function assertIsolationAvailable(context: IsolationContext): Promise<void> {
  const executablePath = context.validationEnvironment ? join(context.validationEnvironment.root, "usr/bin/true") : "/usr/bin/true";
  const probe = { ...context, invocationPath: "/usr/bin/true", executablePath, executableDigest: sha256Hex(await readFile(executablePath)) };
  const result = await runIsolatedCommand(probe, [], 5000, 4096, 4096);
  if (result.exitCode !== 0 || result.signal !== null || result.terminationPath !== "NATURAL_EXIT") throw new LoopError("ISOLATION_UNAVAILABLE", "The strict bubblewrap profile is unavailable; commands are blocked and static observations remain available.", { stage: "ISOLATION_SETUP", diagnostic: result.stderr.toString("utf8"), probe: { argv: ["/usr/bin/true"], exit_code: result.exitCode, exit_signal: result.signal, termination_path: result.terminationPath, stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") } });
}
