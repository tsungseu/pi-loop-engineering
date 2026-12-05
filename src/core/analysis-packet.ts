import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SourceSnapshot } from "../contracts/analysis.js";
import type { AnalysisScopeCoverage, AnalysisSourcePacket, AnalysisSourceRef, AnalysisSourceSelection } from "../contracts/analysis-workflow.js";
import { LoopError, sha256Hex } from "../contracts/domain.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { assertDedicatedPath } from "./paths.js";
import { assertSnapshotRelativePath } from "./subject-snapshot.js";

export const ANALYSIS_PACKET_LIMITS = { slice_bytes: 8192, total_bytes: 131072, references: 256 } as const;
const hash = (value: unknown) => sha256Hex(canonicalJsonBytes(value));
function reject(message: string): never { throw new LoopError("DISPATCH_REJECTED", message); }

/** Only controller-read bytes from the captured scope become citable source slices. */
export async function buildAnalysisSourcePacket(workspace: string, snapshot: SourceSnapshot, selections?: readonly AnalysisSourceSelection[]): Promise<AnalysisSourcePacket> {
  const selected: readonly AnalysisSourceSelection[] = selections ?? snapshot.entries.map(entry => ({ path: entry.path }));
  if (selected.length > ANALYSIS_PACKET_LIMITS.references || selected.length === 0) reject("Analysis source selection must contain one to 256 references.");
  const slices: AnalysisSourcePacket["slices"] = []; const unavailable: AnalysisSourcePacket["unavailable"] = [];
  const seen = new Set<string>(); const ranges = new Map<string, { start: number; end: number }[]>(); let total = 0;
  for (const selection of [...selected].sort((a, b) => a.path.localeCompare(b.path, "en") || (a.start_byte ?? 0) - (b.start_byte ?? 0) || (a.end_byte ?? Number.MAX_SAFE_INTEGER) - (b.end_byte ?? Number.MAX_SAFE_INTEGER))) {
    assertSnapshotRelativePath(selection.path);
    const entry = snapshot.entries.find(candidate => candidate.path === selection.path);
    if (!entry) reject("Analysis source selection is outside the captured snapshot.");
    const start = selection.start_byte ?? 0; const end = selection.end_byte ?? entry.bytes;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > entry.bytes) reject("Analysis source selection has an invalid byte range.");
    const key = `${entry.path}:${start}:${end}`;
    if (seen.has(key)) reject("Analysis source selections must be unique."); seen.add(key);
    const priorRanges = ranges.get(entry.path) ?? [];
    if (priorRanges.some(range => start < range.end && end > range.start)) reject("Analysis source selections must not overlap.");
    ranges.set(entry.path, [...priorRanges, { start, end }]);
    let bytes: Buffer;
    if (snapshot.kind === "TEXT") bytes = Buffer.from(entry.text ?? "", "utf8");
    else { const path = join(workspace, entry.path); await assertDedicatedPath(workspace, path); bytes = await readFile(path); }
    if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.digest) reject("Analysis source bytes drifted from the captured snapshot.");
    const ref = (from: number, to: number): AnalysisSourceRef => {
      const value = { path: entry.path, file_digest: entry.digest, start_byte: from, end_byte: to };
      return { id: hash({ snapshot_digest: snapshot.digest, ...value }), ...value };
    };
    let offset = start;
    do {
      if (total >= ANALYSIS_PACKET_LIMITS.total_bytes || slices.length + unavailable.length >= ANALYSIS_PACKET_LIMITS.references - 1) {
        unavailable.push({ ...ref(offset, end), reason: "SIZE_LIMIT" }); break;
      }
      let until = Math.min(end, offset + ANALYSIS_PACKET_LIMITS.slice_bytes, offset + ANALYSIS_PACKET_LIMITS.total_bytes - total);
      // Do not cut a UTF-8 code point when splitting a valid text file.
      while (until > offset && until < end && (bytes[until]! & 0xc0) === 0x80) until--;
      if (until === offset && offset !== end) { unavailable.push({ ...ref(offset, end), reason: "SIZE_LIMIT" }); break; }
      const part = bytes.subarray(offset, until);
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(part); if (text.includes("\0")) throw new Error("non-text"); }
      catch { unavailable.push({ ...ref(offset, end), reason: "NON_TEXT" }); break; }
      slices.push({ ...ref(offset, until), slice_digest: sha256Hex(part), text }); total += part.length; offset = until;
    } while (offset < end);
  }
  const content = { schema_version: 1 as const, snapshot_digest: snapshot.digest, slices, unavailable };
  return { ...content, digest: hash(content) };
}

export function assertAnalysisSourcePacket(packet: AnalysisSourcePacket): void {
  const { digest, ...content } = packet;
  if (digest !== hash(content) || packet.schema_version !== 1 || packet.slices.length > ANALYSIS_PACKET_LIMITS.references || packet.unavailable.length > ANALYSIS_PACKET_LIMITS.references || packet.slices.reduce((n, slice) => n + Buffer.byteLength(slice.text), 0) > ANALYSIS_PACKET_LIMITS.total_bytes) reject("Analysis source packet digest or size is invalid.");
  const ids = new Set<string>();
  for (const ref of [...packet.slices, ...packet.unavailable]) {
    const value = { path: ref.path, file_digest: ref.file_digest, start_byte: ref.start_byte, end_byte: ref.end_byte };
    assertSnapshotRelativePath(ref.path);
    if (ids.has(ref.id) || ref.id !== hash({ snapshot_digest: packet.snapshot_digest, ...value }) || !Number.isSafeInteger(ref.start_byte) || !Number.isSafeInteger(ref.end_byte) || ref.start_byte < 0 || ref.end_byte < ref.start_byte) reject("Analysis source packet contains invalid references.");
    ids.add(ref.id);
    if ("text" in ref && (Buffer.byteLength(ref.text) !== ref.end_byte - ref.start_byte || sha256Hex(ref.text) !== ref.slice_digest || Buffer.byteLength(ref.text) > ANALYSIS_PACKET_LIMITS.slice_bytes)) reject("Analysis source slice differs from its bound bytes.");
  }
}

/** Returns a controller reason; a COMPLETE declaration alone never proves coverage. */
export function validateAnalysisCoverage(packet: AnalysisSourcePacket, coverage: AnalysisScopeCoverage | undefined): string | null {
  assertAnalysisSourcePacket(packet);
  if (!coverage || coverage.packet_digest !== packet.digest || !coverage.counterexample_search.trim()) return "Scope coverage must bind the source packet and explain independent counterexample inspection.";
  const expected = new Set([...packet.slices, ...packet.unavailable].map(ref => ref.id));
  const actual = [...coverage.inspected_ref_ids, ...coverage.missing_ref_ids];
  if (actual.length !== expected.size || new Set(actual).size !== expected.size || actual.some(id => !expected.has(id))) return "Scope coverage must classify every packet reference exactly once.";
  if (packet.unavailable.some(ref => coverage.inspected_ref_ids.includes(ref.id))) return "Unavailable source bytes cannot be declared inspected.";
  if ((coverage.missing_ref_ids.length > 0) !== (coverage.conclusion === "INSUFFICIENT")) return "Scope conclusion must preserve all missing source evidence.";
  return null;
}

export function validateAnalysisSourceRefs(packet: AnalysisSourcePacket, refs: readonly string[] | undefined, coverage?: AnalysisScopeCoverage, allowEmpty = false): string | null {
  if (!refs || (!allowEmpty && refs.length === 0) || new Set(refs).size !== refs.length) return "Claims require unique references to actual source slices.";
  if (refs.some(id => !packet.slices.some(slice => slice.id === id) || coverage && !coverage.inspected_ref_ids.includes(id))) return "Claim evidence must reference independently inspected source bytes in this packet.";
  return null;
}
