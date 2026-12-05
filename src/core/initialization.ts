import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActivationRequest } from "../contracts/activation.js";
import type { InitializationGenesis } from "../contracts/initialization.js";
import { LoopError, sha256Hex, type LoopId, type MarkdownLanguage } from "../contracts/domain.js";
import { atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { repositoryIdentity, resolveActivation, recordLoopAuthorization, verifyDigest, readLoopAuthority } from "./activation.js";
import { withProjectAuthorityFence, checkAuthority } from "./authority-fence.js";
import { forgeH0 } from "./harness.js";
import type { H0Harness } from "../contracts/harness.js";
import { openLedger, readCommittedLedger, type LedgerOptions } from "./ledger.js";
import { assertDedicatedPath, resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";

export async function readInitialization(workspace: string, loopId: LoopId): Promise<InitializationGenesis> {
  const path = join(resolveLayout(workspace, loopId).loopRoot, "initialization.json");
  await assertDedicatedPath(workspace, path);
  const value = verifyDigest(validateSchema<InitializationGenesis>("initialization", JSON.parse(await readFile(path, "utf8"))));
  const identity = await repositoryIdentity(workspace);
  if (value.loop_id !== loopId || value.repository_id !== identity.repositoryId || value.repository_root !== identity.repositoryRoot || value.task_scope_digest !== sha256Hex(value.task) || value.request_digest !== sha256Hex(value.original_request.prompt)) throw new LoopError("AUTHORIZATION_REQUIRED", "Initialization identity or original request is invalid.");
  return value;
}

export interface InitializationInput {
  workspace: string;
  loopId: LoopId;
  task: string;
  request: ActivationRequest;
  markdownLanguage?: MarkdownLanguage;
  parentLoopId?: LoopId;
  resumeInitialization?: boolean;
  ledgerOptions?: LedgerOptions;
}

/** Original user authority is checked before any directories/locks, and again under
 * the project fence. Genesis is immutable; recovery never reruns a committed H0 writer. */
export async function initializeLoop(input: InitializationInput) {
  const authorize = async () => {
    const resolution = await resolveActivation(input.workspace, input.request);
    if (!input.task.trim() || !resolution.persistent || resolution.operation !== "START" || resolution.needs_clarification) throw new LoopError("AUTHORIZATION_REQUIRED", "The original request does not authorize persistent initialization.", { activation: resolution });
    return resolution;
  };
  const resolution = await authorize();
  const identity = await repositoryIdentity(input.workspace);
  const content = { schema_version: 1 as const, loop_id: input.loopId, repository_id: identity.repositoryId, repository_root: identity.repositoryRoot,
    parent_loop_id: input.parentLoopId ?? null, markdown_language: input.markdownLanguage ?? "en-US", task_kind: resolution.task_kind,
    task: input.task, task_scope_digest: sha256Hex(input.task), original_request: input.request, request_digest: sha256Hex(input.request.prompt) };
  const genesis = validateSchema<InitializationGenesis>("initialization", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
  const layout = resolveLayout(input.workspace, input.loopId);
  // Reject known replay and mismatched resumes before even acquiring a write fence.
  let existing: InitializationGenesis | null = null;
  try { existing = await readInitialization(input.workspace, input.loopId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existing && (!input.resumeInitialization || existing.digest !== genesis.digest)) throw new LoopError("AUTHORIZATION_REQUIRED", "Initialization already exists; resume requires the exact original request, task, and identity.");
  if (!existing && input.resumeInitialization) throw new LoopError("AUTHORIZATION_REQUIRED", "No verifiable initialization genesis exists to resume.");
  return withProjectAuthorityFence(input.workspace, async () => {
    await authorize();
    let current: InitializationGenesis | null = null;
    try { current = await readInitialization(input.workspace, input.loopId); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (current && (!input.resumeInitialization || current.digest !== genesis.digest)) throw new LoopError("AUTHORIZATION_REQUIRED", "Initialization identity changed or has already been claimed.");
    if (!current) {
      // Never upgrade a legacy/grantless ledger by attaching a new genesis.
      for (const path of [layout.loopJson, layout.eventsJsonl]) {
        try { await readFile(path); throw new LoopError("AUTHORIZATION_REQUIRED", "Existing ledgers cannot be upgraded through initialization."); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      await atomicWriteJson(join(layout.loopRoot, "initialization.json"), genesis);
    }
    const ledger = await openLedger(layout, input.ledgerOptions);
    if (input.resumeInitialization) {
      const before = await readCommittedLedger(layout, { allowStaleSnapshot: true });
      if (before.snapshot.phase !== "NEW" || before.snapshot.status !== "ACTIVE" || before.transactions.some(entry => !["BOOTSTRAP", "AUTHORIZATION"].includes(entry.kind)) || before.transactions.filter(entry => entry.kind === "AUTHORIZATION").length > 1) throw new LoopError("AUTHORIZATION_REQUIRED", "Initialization is already published, changed, or terminal; use ordinary resume.");
      const authorized = before.transactions.some(entry => entry.kind === "AUTHORIZATION");
      if (authorized) {
        const prior = await readLoopAuthority(input.workspace, input.loopId, { allowStaleSnapshot: true });
        if (!prior.authorization?.capabilities.control_write) throw new LoopError("AUTHORIZATION_REQUIRED", "Revoked initialization cannot publish sidecars.");
      }
      await ledger.recover();
      if (authorized) {
        const authorization = await checkAuthority(input.workspace, input.loopId);
        const prior = await readLoopAuthority(input.workspace, input.loopId);
        return { ledger, h0: prior.h0, authorization };
      }
    }
    const view = await readCommittedLedger(layout);
    const bootstrap = view.transactions.find(entry => entry.kind === "BOOTSTRAP");
    let h0: H0Harness;
    if (bootstrap) h0 = verifyDigest(validateSchema<H0Harness>("harness", bootstrap.artifact));
    else {
      const committed = await ledger.transact("BOOTSTRAP", await ledger.cursor(), async () => {
        const value = await forgeH0({ loopId: input.loopId, repositoryId: identity.repositoryId, repositoryRoot: identity.repositoryRoot,
          readablePaths: ["**"], repositoryRulesDigest: identity.repositoryRulesDigest, exploreCapabilities: ["native-search"], networkClass: "DISABLED" });
        await atomicWriteJson(join(layout.harnessRoot, "h0-discovery.json"), value);
        return value;
      });
      h0 = committed.artifact;
    }
    const authorization = await recordLoopAuthorization({ workspace: input.workspace, loopId: input.loopId, task: input.task, request: input.request });
    return { ledger, h0, authorization };
  });
}
