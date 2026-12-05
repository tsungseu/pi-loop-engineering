import { spawnManagedProcess } from "../../src/core/managed-process.js";
import { once } from "node:events";
import type { AgentRequest } from "../../src/contracts/dispatch.js";
import { parseLoopId } from "../../src/core/paths.js";
import { readChildSlots } from "../../src/core/child-slots.js";
import { acceptAgentResult, registerDispatchChild, type AcceptAgentResultRequest } from "../../src/core/dispatch.js";

/** Real process lifecycle for broker tests; it is not model execution evidence. */
export async function completeFixtureWorker(workspace: string, request: Pick<AgentRequest, "request_id" | "loop_id">): Promise<void> {
  const slot = (await readChildSlots(workspace)).find(item => item.request_id === request.request_id && item.loop_id === request.loop_id);
  if (!slot || slot.status !== "SPAWNING") return;
  const managed = await spawnManagedProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: workspace });
  const child = managed.child;
  const closed = once(child, "close");
  try {
    const proof = await managed.proof;
    await registerDispatchChild({ workspace, loopId: request.loop_id, requestId: request.request_id, pid: child.pid!, processGroup: true, namespaceInitPid: proof.namespaceInitPid });
  } finally {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    await closed;
  }
}

export async function acceptFixtureAgentResult(input: AcceptAgentResultRequest) {
  const record = input.result as { loop_id?: string; request_id?: string } | null;
  if (record && typeof record.loop_id === "string" && typeof record.request_id === "string") await completeFixtureWorker(input.workspace, { loop_id: parseLoopId(record.loop_id), request_id: record.request_id });
  return acceptAgentResult(input);
}
