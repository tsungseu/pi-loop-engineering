import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { readFile, readlink, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { atomicWriteJson } from "./atomic-json.js";
import { acquireLock } from "./lock.js";

export interface ChildSlot {
  slot_id: string; nonce: string; loop_id: string; request_id: string;
  purpose: "implementation" | "analysis" | "formal-review" | "knowledge-review";
  status: "RESERVED" | "SPAWNING" | "RUNNING";
  host_identity: string | null; controller_pid: number; controller_identity: string | null;
  pid: number | null; process_identity: string | null; process_group: boolean;
  namespace_proof: { init_pid: number; init_identity: string; namespace_id: string } | null;
  reserved_at: string;
}
interface SlotStore { schema_version: 1; slots: ChildSlot[] }
async function hostIdentity(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try { return `${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()}:${await readlink("/proc/self/ns/pid")}`; } catch { return null; }
}
/** Linux start time + boot ID prevent PID reuse from releasing a live reservation. */
async function processIdentity(pid: number): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    const [boot, stat] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return `${boot.trim()}:${fields[19]}`;
  } catch { return null; }
}
export async function childProcessState(slot: ChildSlot): Promise<"ALIVE" | "DEAD" | "UNKNOWN"> {
  if (slot.status === "SPAWNING" || slot.host_identity === null || slot.host_identity !== await hostIdentity()) return "UNKNOWN";
  if (slot.status === "RESERVED") {
    if (slot.controller_identity === null) return "UNKNOWN";
    try { process.kill(slot.controller_pid, 0); return "ALIVE"; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "DEAD" : "UNKNOWN"; }
  }
  if (!slot.namespace_proof || slot.pid === null || !slot.process_group) return "UNKNOWN";
  const proof = slot.namespace_proof;
  try {
    const stat = await readFile(`/proc/${proof.init_pid}/stat`, "utf8");
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const identity = `${boot}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
    if (identity === proof.init_identity) return "ALIVE";
    // PID reuse proves the original namespace init is gone, never that the new process died.
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "UNKNOWN"; }
  // Linux destroys all PID-namespace descendants when its init exits, including
  // setsid children and nested namespaces. The outside launcher must also exit.
  try { process.kill(-slot.pid, 0); return "ALIVE"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "DEAD" : "UNKNOWN"; }
}

async function slotPath(workspace: string): Promise<string> {
  const canonical = await realpath(workspace);
  let project = canonical;
  try {
    const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
    for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete environment[key];
    const result = await promisify(execFile)("git", ["-C", canonical, "rev-parse", "--path-format=absolute", "--git-common-dir"], { env: environment, encoding: "utf8", timeout: 5000 });
    project = await realpath(result.stdout.trim());
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code !== 128 || !failure.stderr?.includes("not a git repository")) throw error;
    // Only an explicit non-repository result permits the workspace identity.
  }
  // OS account identity deliberately ignores HOME, TMPDIR and per-agent output roots.
  return join(userInfo().homedir, ".local", "state", "physical-ai-loop-engineering", "child-slots", sha256Hex(Buffer.from(project)), "slots.json");
}
async function readStore(path: string): Promise<SlotStore> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as SlotStore;
    if (value.schema_version !== 1 || !Array.isArray(value.slots) || value.slots.length > 4) throw new Error("Invalid shared child-slot state.");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schema_version: 1, slots: [] };
    throw error;
  }
}
async function mutate<T>(workspace: string, action: (store: SlotStore) => Promise<T>): Promise<T> {
  const path = await slotPath(workspace);
  let lease;
  for (let attempt = 0; ; attempt++) {
    try { lease = await acquireLock({ target: path, ownerId: `child-slots-${process.pid}`, ttlMs: 30_000 }); break; }
    catch (error) { if (!(error instanceof LoopError) || error.code !== "LOCK_BUSY" || attempt >= 100) throw error; await new Promise(resolve => setTimeout(resolve, 5)); }
  }
  try { return await lease.runExclusive(async () => { const state = await readStore(path); const result = await action(state); await atomicWriteJson(path, state); return result; }); }
  finally { await lease.release(); }
}
/** Read-only location for diagnostics and isolated test cleanup; never creates the pool. */
export async function childSlotStatePath(workspace: string): Promise<string> { return slotPath(workspace); }
export async function readChildSlots(workspace: string): Promise<readonly ChildSlot[]> { return (await readStore(await slotPath(workspace))).slots; }
export async function reserveChildSlot(input: { workspace: string; loopId: string; requestId: string; purpose: ChildSlot["purpose"] }): Promise<ChildSlot> {
  return mutate(input.workspace, async state => {
    if (state.slots.some(slot => slot.request_id === input.requestId && slot.loop_id === input.loopId)) throw new Error("A child slot already exists for this immutable request.");
    if (state.slots.length >= 4) throw new Error("The shared four-child limit is full; live and unknown processes retain slots.");
    const slot: ChildSlot = { slot_id: randomUUID(), nonce: randomUUID(), loop_id: input.loopId, request_id: input.requestId, purpose: input.purpose,
      status: "RESERVED", host_identity: await hostIdentity(), controller_pid: process.pid, controller_identity: await processIdentity(process.pid), pid: null, process_identity: null, process_group: false, namespace_proof: null, reserved_at: new Date().toISOString() };
    state.slots.push(slot); return slot;
  });
}
function matched(state: SlotStore, token: Pick<ChildSlot, "slot_id" | "nonce">): ChildSlot {
  const slot = state.slots.find(slot => slot.slot_id === token.slot_id && slot.nonce === token.nonce);
  if (!slot) throw new Error("Stale or forged child-slot identity."); return slot;
}
/** Commit SPAWNING before spawn: a crash in the spawn/register gap retains an UNKNOWN slot. */
export async function prepareChildSpawn(workspace: string, token: ChildSlot): Promise<void> {
  await mutate(workspace, async state => { const slot = matched(state, token); if (slot.status !== "RESERVED") throw new Error("Child was already prepared or spawned."); slot.status = "SPAWNING"; });
}
export async function startChildSlot(workspace: string, token: ChildSlot, input: { pid: number; processGroup?: boolean; namespaceInitPid?: number }): Promise<void> {
  await mutate(workspace, async state => { const slot = matched(state, token); if (slot.status !== "SPAWNING" || !Number.isSafeInteger(input.pid) || input.pid <= 0) throw new Error("Invalid child process registration.");
    const identity = await processIdentity(input.pid);
    if (!identity) throw new Error("A live process identity is required before child registration.");
    if (input.processGroup) {
      if (process.platform !== "linux") throw new Error("Process-group registration requires a verifiable Linux process identity.");
      const stat = await readFile(`/proc/${input.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) !== input.pid || fields[0] === "Z" || fields[0] === "X") throw new Error("Registered process must be the live detached process-group leader.");
      if (identity !== await processIdentity(input.pid)) throw new Error("Process identity changed during registration.");
    }
    let proof: ChildSlot["namespace_proof"] = null;
    if (input.namespaceInitPid !== undefined) {
      if (!input.processGroup || !Number.isSafeInteger(input.namespaceInitPid) || input.namespaceInitPid <= 0) throw new Error("Invalid PID namespace init identity.");
      const launcher = await realpath("/usr/bin/bwrap");
      if (await realpath(`/proc/${input.pid}/exe`) !== launcher) throw new Error("PID namespace proof requires the trusted bubblewrap launcher.");
      const initPid = input.namespaceInitPid;
      const [stat, status, namespace, localNamespace, initIdentity] = await Promise.all([readFile(`/proc/${initPid}/stat`, "utf8"), readFile(`/proc/${initPid}/status`, "utf8"), readlink(`/proc/${initPid}/ns/pid`), readlink("/proc/self/ns/pid"), processIdentity(initPid)]);
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const namespacePids = /^NSpid:\s+(.+)$/mu.exec(status)?.[1]?.trim().split(/\s+/u);
      if (Number(fields[1]) !== input.pid || namespacePids?.at(-1) !== "1" || namespace === localNamespace || !initIdentity || fields[0] === "Z" || fields[0] === "X") throw new Error("PID namespace init is not the live direct child of the trusted launcher.");
      if (identity !== await processIdentity(input.pid) || initIdentity !== await processIdentity(initPid)) throw new Error("Managed process identities changed during namespace registration.");
      proof = { init_pid: initPid, init_identity: initIdentity, namespace_id: namespace };
    }
    slot.pid = input.pid; slot.process_identity = identity; slot.process_group = input.processGroup ?? false; slot.namespace_proof = proof; slot.status = "RUNNING"; });
}
/** Only the original controller may cancel a reservation it has not prepared for spawn. */
export async function cancelReservedChildSlot(workspace: string, token: ChildSlot): Promise<void> {
  await mutate(workspace, async state => { const slot = matched(state, token); if (slot.status !== "RESERVED" || slot.controller_pid !== process.pid || slot.controller_identity !== await processIdentity(process.pid)) throw new Error("Cannot cancel a potentially started child."); state.slots = state.slots.filter(item => item !== slot); });
}
export async function releaseChildSlot(workspace: string, token: ChildSlot): Promise<void> {
  await mutate(workspace, async state => { const slot = matched(state, token); if (await childProcessState(slot) !== "DEAD") throw new Error("Child process death is not proven; slot retained."); state.slots = state.slots.filter(item => item !== slot); });
}
/** Hold the project pool guard while a coordinator reconciles related leases. */
export async function withChildSlotGuard<T>(workspace: string, action: (slots: readonly ChildSlot[]) => Promise<T>): Promise<T> {
  return mutate(workspace, state => action(state.slots));
}

/** Never signal an unregistered or reused PID. Unknown containment retains its slot. */
export async function terminateChildSlot(workspace: string, token: ChildSlot, options: { termTimeoutMs?: number; killTimeoutMs?: number } = {}): Promise<"DEAD" | "UNKNOWN"> {
  const termMs = options.termTimeoutMs ?? 1000; const killMs = options.killTimeoutMs ?? 1000;
  if (![termMs, killMs].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 10_000)) throw new Error("Invalid bounded process termination timeout.");
  const slot = (await readChildSlots(workspace)).find(item => item.slot_id === token.slot_id && item.nonce === token.nonce);
  if (!slot) return "UNKNOWN";
  if (await childProcessState(slot) === "DEAD") return "DEAD";
  if (slot.status !== "RUNNING" || !slot.namespace_proof || slot.pid === null || slot.host_identity !== await hostIdentity()) return "UNKNOWN";
  const signal = async (name: NodeJS.Signals) => {
    // Pin each exact process before checking /proc identity. pidfd delivery cannot
    // hit a replacement process between identity verification and signal delivery.
    // Killing the verified namespace init terminates all contained descendants.
    const script = `import json, os, signal, sys
targets = json.loads(sys.argv[1])
fds = []
try:
    for pid, expected in targets:
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            continue
        fds.append(fd)
        with open('/proc/sys/kernel/random/boot_id') as f: boot = f.read().strip()
        with open('/proc/%d/stat' % pid) as f: stat = f.read()
        identity = boot + ':' + stat[stat.rfind(')') + 2:].split()[19]
        if identity != expected: raise RuntimeError('Process identity changed')
    for fd in fds:
        try: signal.pidfd_send_signal(fd, getattr(signal, sys.argv[2]))
        except ProcessLookupError: pass
finally:
    for fd in fds: os.close(fd)
`;
    try {
      await promisify(execFile)("/usr/bin/python3", ["-c", script, JSON.stringify([[slot.pid, slot.process_identity], [slot.namespace_proof!.init_pid, slot.namespace_proof!.init_identity]]), name],
        { timeout: 3000, env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" } });
      return true;
    } catch { return false; }
  };
  const wait = async (ms: number) => {
    const end = Date.now() + ms;
    do { if (await childProcessState(slot) === "DEAD") return true; if (Date.now() >= end) return false; await new Promise(resolve => setTimeout(resolve, Math.min(25, end - Date.now()))); } while (true);
  };
  if (!await signal("SIGTERM")) return await childProcessState(slot) === "DEAD" ? "DEAD" : "UNKNOWN";
  if (await wait(termMs)) return "DEAD";
  if (!await signal("SIGKILL")) return await childProcessState(slot) === "DEAD" ? "DEAD" : "UNKNOWN";
  return await wait(killMs) ? "DEAD" : "UNKNOWN";
}
