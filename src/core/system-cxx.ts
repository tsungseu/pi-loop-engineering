import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import type { EvidenceProbe, SystemCxxEvidence, SystemCxxRequest } from "../contracts/harness.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { createIsolationContext, runIsolatedCommand, type IsolationContext, type IsolatedCapture } from "./isolated-command.js";

export const SYSTEM_CXX_ROOTS = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64", "/usr/include"] as const;
const SMOKE = "#include <chrono>\n#include <iostream>\n#include <thread>\nint main() { int value = 0; std::thread worker([&] { value = 17; }); worker.join(); auto now = std::chrono::steady_clock::now(); (void)now; std::cout << value << '\\n'; return value == 17 ? 0 : 1; }\n";

export function validateSystemCxxRequest(request: SystemCxxRequest): void {
  if (!request || typeof request !== "object" || Array.isArray(request) || Object.keys(request).some(key => !["profile", "compiler"].includes(key)) || request.profile !== "system-cxx"
    || typeof request.compiler !== "string" || request.compiler.includes("\0") || !["/usr/bin", "/bin"].includes(dirname(request.compiler)) || request.compiler.split("/").some(part => part === "." || part === "..")) {
    throw new LoopError("SCHEMA_INVALID", "system-cxx requires a compiler directly in /usr/bin or /bin; custom toolchains are not supported.");
  }
}

export async function resolveSystemCxx(request: SystemCxxRequest): Promise<Omit<SystemCxxEvidence, "probes">> {
  validateSystemCxxRequest(request);
  const compiler = await realpath(request.compiler).catch(() => { throw new LoopError("SCHEMA_INVALID", "The requested system compiler does not exist."); });
  if (dirname(compiler) !== "/usr/bin" || !(await lstat(compiler)).isFile()) throw new LoopError("SCHEMA_INVALID", "Resolved compiler must remain a regular file directly in /usr/bin.");
  const roots: string[] = [];
  for (const path of SYSTEM_CXX_ROOTS) if (await lstat(path).catch(() => null)) roots.push(path);
  const compilerDigest = sha256Hex(await readFile(compiler));
  const configuration = { profile: "system-cxx" as const, revision: 1, compiler_path: compiler, compiler_digest: compilerDigest, read_only_roots: roots, smoke_digest: sha256Hex(SMOKE), flags: ["-std=c++17", "-pthread"] };
  return { profile: "system-cxx", compiler_path: compiler, compiler_digest: compilerDigest, read_only_roots: roots, profile_digest: sha256Hex(canonicalJsonBytes(configuration)) };
}

export function probeRecord(argv: readonly string[], capture: IsolatedCapture): EvidenceProbe {
  return { argv, exit_code: capture.exitCode, exit_signal: capture.signal, termination_path: capture.terminationPath, stdout: capture.stdout.toString("utf8"), stderr: capture.stderr.toString("utf8") };
}
export function probePassed(probe: EvidenceProbe): boolean { return probe.exit_code === 0 && probe.exit_signal === null && probe.termination_path === "NATURAL_EXIT"; }

/** Every probe uses the same mounts/namespaces as the command, with a separate private scratch. */
export async function preflightSystemCxx(context: IsolationContext, scratchRoot: string, timeoutMs: number): Promise<SystemCxxEvidence> {
  const toolchain = context.toolchain;
  if (!toolchain) throw new LoopError("SCHEMA_INVALID", "A resolved system-cxx profile is required.");
  const compiler = await createIsolationContext(context.snapshotRoot, scratchRoot, toolchain.compiler_path, toolchain);
  // Invoke the compiler at its original system location so GCC/Clang can locate their resources.
  compiler.invocationPath = toolchain.compiler_path;
  const probes: SystemCxxEvidence["probes"][number][] = [];
  const run = async (stage: "VERSION" | "COMPILE" | "RUN", current: IsolationContext, args: readonly string[], bound: number) => {
    const probe = { stage, ...probeRecord([current.invocationPath ?? "/runtime/tool", ...args], await runIsolatedCommand(current, args, bound, 65536, 65536)) };
    probes.push(probe);
    return probePassed(probe);
  };
  if (!await run("VERSION", compiler, ["--version"], Math.min(timeoutMs, 5000))) return { ...toolchain, probes };
  await writeFile(join(compiler.scratchRoot, "system-cxx-smoke.cpp"), SMOKE, { flag: "wx", mode: 0o600 });
  if (!await run("COMPILE", compiler, ["-std=c++17", "-pthread", "/scratch/system-cxx-smoke.cpp", "-o", "/scratch/system-cxx-smoke"], Math.min(timeoutMs, 30000))) return { ...toolchain, probes };
  const binary = join(compiler.scratchRoot, "system-cxx-smoke");
  const info = await lstat(binary).catch(() => null);
  if (!info?.isFile() || info.nlink !== 1) {
    probes.push({ stage: "RUN", argv: ["/scratch/system-cxx-smoke"], exit_code: null, exit_signal: null, termination_path: "PROBE_EXECUTABLE_UNAVAILABLE", stdout: "", stderr: "" });
    return { ...toolchain, probes };
  }
  const executable = await createIsolationContext(context.snapshotRoot, compiler.scratchRoot, binary, toolchain);
  executable.invocationPath = "/scratch/system-cxx-smoke";
  await run("RUN", executable, [], Math.min(timeoutMs, 5000));
  if (sha256Hex(await readFile(toolchain.compiler_path)) !== toolchain.compiler_digest) throw new LoopError("HARNESS_DRIFT", "Compiler changed during toolchain preflight.");
  return { ...toolchain, probes };
}

export function systemCxxPassed(evidence: SystemCxxEvidence): boolean {
  return evidence.probes.length === 3 && evidence.probes.every(probePassed);
}
