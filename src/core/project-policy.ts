import { readFile } from "node:fs/promises";
import { LoopError, sha256Hex, type Digest } from "../contracts/domain.js";
import type { ProjectPolicy } from "../contracts/release.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import type { WorkspaceLayout } from "./paths.js";
import { validateSchema } from "./schema.js";

/** Observe policy bytes, rather than trusting a caller or the stored digest. */
export async function readProjectPolicy(layout: WorkspaceLayout): Promise<ProjectPolicy | null> {
  let bytes: string;
  try {
    bytes = await readFile(layout.projectPolicyJson, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const policy = validateSchema<ProjectPolicy>("project-policy", JSON.parse(bytes));
  const { digest, ...content } = policy;
  const actual = sha256Hex(canonicalJsonBytes(content));
  if (digest !== actual) throw new LoopError("HARNESS_DRIFT", "Project policy content does not match its digest.");
  return policy;
}

export async function readProjectPolicyDigest(layout: WorkspaceLayout): Promise<Digest | null> {
  return (await readProjectPolicy(layout))?.digest ?? null;
}

export async function assertCurrentProjectPolicy(layout: WorkspaceLayout, expected: Digest): Promise<Digest> {
  const actual = await readProjectPolicyDigest(layout);
  if (actual !== expected) throw new LoopError("HARNESS_DRIFT", "Current project policy differs from the sealed H1.");
  return actual;
}
