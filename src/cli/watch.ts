import { readActivitySnapshot, type ActivitySnapshotRequest } from "../core/activity.js";

export interface WatchIO { output: Pick<NodeJS.WriteStream, "write"> }
/** One read-only JSON snapshot on every stream, including a terminal. */
export async function watchLoops(request: ActivitySnapshotRequest, io: WatchIO = { output: process.stdout }): Promise<void> {
  io.output.write(`${JSON.stringify(await readActivitySnapshot(request))}\n`);
}
