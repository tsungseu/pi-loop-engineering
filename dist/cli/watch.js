import { readActivitySnapshot } from "../core/activity.js";
/** One read-only JSON snapshot on every stream, including a terminal. */
export async function watchLoops(request, io = { output: process.stdout }) {
    io.output.write(`${JSON.stringify(await readActivitySnapshot(request))}\n`);
}
//# sourceMappingURL=watch.js.map