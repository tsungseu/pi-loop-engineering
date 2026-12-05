import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { atomicWriteFile } from "./atomic-json.js";
function parts(path) {
    const result = path.split("/");
    if (!path || isAbsolute(path) || path.includes("\\") || path.includes("\0") || result.some(p => !p || p === "." || p === ".."))
        throw new LoopError("SCHEMA_INVALID", "Only ordinary relative output paths are allowed.", { path });
    return result;
}
/** Descriptor-relative traversal prevents a replaced parent directory from redirecting a read. */
export async function readOrdinaryFile(root, path) {
    const segments = parts(path);
    // Static observations remain usable without Linux namespaces or /proc.
    // Every component is checked before and after the read; expected source hashes
    // additionally bind callers to committed bytes. Command output imports are Linux-only.
    if (process.platform !== "linux") {
        const canonicalRoot = await realpath(root);
        let candidate = canonicalRoot;
        const parents = [];
        for (const segment of segments.slice(0, -1)) {
            candidate = join(candidate, segment);
            const info = await lstat(candidate);
            if (!info.isDirectory() || info.isSymbolicLink())
                throw new LoopError("SCHEMA_INVALID", "Observation parent must be an ordinary directory.");
            parents.push({ path: candidate, ino: info.ino, dev: info.dev });
        }
        candidate = join(candidate, segments.at(-1));
        const before = await lstat(candidate);
        const canonicalFile = await realpath(candidate);
        const local = relative(canonicalRoot, canonicalFile);
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || local.startsWith("..") || isAbsolute(local) || resolve(candidate) !== canonicalFile)
            throw new LoopError("SCHEMA_INVALID", "Observation input must be an ordinary contained file.");
        const file = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const opened = await file.stat();
            if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile() || opened.nlink !== 1 || opened.size > 64 * 1024 * 1024)
                throw new LoopError("HARNESS_DRIFT", "Observation file changed before read.");
            const bytes = await file.readFile();
            const after = await lstat(candidate);
            if (after.ino !== opened.ino || after.dev !== opened.dev || after.nlink !== 1 || after.size !== bytes.length || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || after.isSymbolicLink())
                throw new LoopError("HARNESS_DRIFT", "Observation changed while reading.");
            for (const parent of parents) {
                const info = await lstat(parent.path);
                if (!info.isDirectory() || info.isSymbolicLink() || info.ino !== parent.ino || info.dev !== parent.dev)
                    throw new LoopError("HARNESS_DRIFT", "Observation parent changed while reading.");
            }
            return bytes;
        }
        finally {
            await file.close();
        }
    }
    const handles = [];
    try {
        let parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        handles.push(parent);
        for (const segment of segments.slice(0, -1)) {
            parent = await open(`/proc/self/fd/${parent.fd}/${segment}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            handles.push(parent);
        }
        const file = await open(`/proc/self/fd/${parent.fd}/${segments.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        handles.push(file);
        const before = await file.stat();
        if (!before.isFile() || before.nlink !== 1)
            throw new LoopError("SCHEMA_INVALID", "Output must be an ordinary file with exactly one link.", { path });
        if (before.size > 64 * 1024 * 1024)
            throw new LoopError("SCHEMA_INVALID", "Output exceeds the 64 MiB file limit.", { path });
        const bytes = await file.readFile();
        const after = await file.stat();
        if (after.nlink !== 1 || after.size !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
            throw new LoopError("HARNESS_DRIFT", "Output changed while importing.", { path });
        return bytes;
    }
    finally {
        await Promise.all(handles.map(handle => handle.close()));
    }
}
export async function importOrdinaryOutputs(scratch, destination, declarations) {
    const entries = [];
    const seen = new Set();
    for (const declaration of declarations) {
        parts(declaration.path);
        if (seen.has(declaration.path))
            throw new LoopError("SCHEMA_INVALID", "Output declarations must be unique.");
        seen.add(declaration.path);
        const bytes = await readOrdinaryFile(scratch, declaration.path);
        const target = join(destination, declaration.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await atomicWriteFile(target, bytes);
        entries.push({ path: declaration.path, mode: "100600", kind: "file", digest: sha256Hex(bytes), provenance: declaration.provenance });
    }
    return entries;
}
//# sourceMappingURL=safe-snapshot-output.js.map