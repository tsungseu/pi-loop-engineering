import { withProjectAuthorityFence } from "./authority-fence.js";
import { readFile, readdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { LoopError, sha256Hex, type Digest, type LoopId } from "../contracts/domain.js";
import type { H0Harness } from "../contracts/harness.js";
import type { ActivationRequest, ActivationResolution, LoopAuthorization, AuthorizationCapabilities, AuthorizationCapability, AuthorizationSource, TaskKind } from "../contracts/activation.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { openLedger, readCommittedLedger, type LoopSnapshot } from "./ledger.js";
import { assertContained, parseLoopId, resolveLayout } from "./paths.js";
import { readProjectPolicy } from "./project-policy.js";
import { validateSchema } from "./schema.js";

import { NEGATION, parseRestrictions, unquotedRequest } from "./activation-parser.js";
export { unquotedRequest } from "./activation-parser.js";
const DISCUSSION = /^(?:(?:can|could|would)\s+you\s+|please\s+|请)?(?:the\s+docs?\s+(?:say|says)\b|documentation\b|examples?\s*:|示例\s*[:：]?|引用\s*[:：]?|(?:explain\b|describe\b|what\b|how\b|why\b|解释|说明|如何|为什么|是否|(?:审查|审阅)[^，,]*(?:[，,]\s*)?是否|(?:review|audit)\s+(?:whether|if)\b))/iu;
const CONTINUE = /^(?:(?:please|can you|could you|would you)\s+|请你?|帮我)?(?:resume\b|continue\b|继续|恢复|接着)/iu;
const CREATE = /^(?:(?:please|can you|could you|would you)\s+)?(?:create|start|bootstrap|initialize)\s+(?:(?:a|an|the|new)\s+){0,2}(?:persistent\s+(?:engineering\s+)?loop|\.ai-loop(?:\s+(?:state|directory))?)(?=$|[,;!?，。；！？]|\.(?=\s|$)|\s+(?:for|to|with|in|under|and|then)\b)|^(?:请你?|帮我|我希望你)?(?:为[^，。;；]{1,60})?(?:创建|建立|启动|开启)\s*(?:一个|新的?|这个)?\s*(?:持久化(?:的)?\s*(?:loop|闭环|状态)|\.ai-loop(?:目录|状态)?)(?=$|[，。；！？,!?;]|\.(?=\s|$)|\s*(?:用于|来|并|以))/iu;
const PROPOSE = /(?:^|[，。;；]\s*|\b(?:and|then)\s+)(?:(?:please|can you|could you|would you)\s+)?(?:generate|create|write|save)\s+(?:(?:a|an|the|new)\s+){0,2}(?:(?:knowledge|improvement)\s+)?proposals?(?=$|[,;!?，。；！？]|\.(?=\s|$)|\s+(?:for|from|based|to|with|in|and|then)\b)|(?:^|[，。;；]\s*|并(?:且)?|然后)(?:请你?|帮我)?(?:(?:基于|从)[^，。;；]{1,80})?(?:生成|创建|写入|提出|保存)\s*(?:一个|新的?)?(?:知识|改进)?提案(?=$|[，。；！？,!?;]|\.(?=\s|$)|\s*(?:用于|来|并|以))/iu;

const IMPLEMENT = /(?:^|[，。;；]\s*|\bthen\s+|\band\s+|并(?:且)?|然后)(?:请|帮我|please\s+)?(?:implement\b|fix\b|refactor\b|实现|修复|重构)/iu;
const REVIEW = /^(?:please\s+|请)?(?:review\b|audit\b|perform\s+(?:an?\s+)?(?:independent\s+)?(?:adversarial\s+)?review\b|审查|审阅)/iu;
const STATUS = /^(?:please\s+|请)?(?:show\b|inspect\b|check\b|查看|检查|查询).{0,35}(?:status|状态|进度)|^(?:loop status|当前状态|插件状态)/iu;
const PLAN = /^(?:please\s+|请)?(?:plan\b|design\b|规划|制定计划|设计)/iu;
const WATCH = /^(?:please\s+|请)?(?:watch\b|monitor\b|观察|监控)/iu;
const KNOWLEDGE = /^(?:please\s+|请)?(?:knowledge\b|distill\b|lessons\b|知识|总结|经验)/iu;
const STATUS_COMMAND = /^(?:status\b|状态)/iu;
const ADOPTION_TARGET = /(?:knowledge|memory)[- _]adoption|adopt(?:ion)?(?:\s+project)?\s+(?:knowledge|memor(?:y|ies))|(?:write|save|store|persist|record|update|modify|change)\b.{0,30}\b(?:knowledge|memor(?:y|ies))\b|\b(?:project[- ]memory|memor(?:y|ies))\b|(?:采纳|采用|保存|记录|持久化|写入|更新|修改).{0,12}(?:知识|记忆)|(?:知识|记忆).{0,12}(?:采纳|采用|保存|记录|持久化|写入|更新|修改)|(?:项目|持久化)记忆/iu;
const REVISION_TARGET = /plan[- _]revision|(?:revis(?:e|ion|ing)|change|update|modify|rewrite).{0,16}\bplan\b|(?:修订|修改|调整|更新|改变|重写).{0,8}计划|计划.{0,8}(?:修订|修改|调整|更新|改变|重写)/iu;
const UPGRADE = /(?:authorize|enable|grant|upgrade)\s+(?:the\s+)?(?:authorization|capabilities|knowledge[- _]adoption|plan[- _]revision)|(?:授权|启用|升级).{0,12}(?:权限|能力|知识采纳|计划修订)/iu;

function isDiscussion(body: string): boolean {
  // A comma can introduce a direct question in the leading sentence, but topic
  // nouns and later task instructions do not turn an actual review into a query.
  const firstSentence = body.split(/[;；。!?！？\r\n]|\.(?=\s|$)/u, 1)[0]!;
  if (DISCUSSION.test(firstSentence)) return true;
  const question = /^(?:(?:can|could|would)\s+you\s+|please\s+)?(?:review|audit)\b[^，,]*[，,]\s*(.*)$/iu.exec(firstSentence)?.[1];
  if (!question || question.search(NEGATION) === 0) return false;
  // Require interrogative subject structure, not a bare modal/auxiliary that
  // could start a capability restriction such as "should not modify source".
  return /^(?:whether|if)\b|^(?:is|are|should|would|could|can|does|do)\s+(?:it|this|that|these|those|there|the|a|an|we|they|you|i)\b/iu.test(question);
}

export function requestIntent(prompt: string) {
  const text = unquotedRequest(prompt);
  const restrictions = parseRestrictions(prompt);
  const exact = /^\s*[$/](loop-engineering)(?![\w-])/iu.exec(text)?.[1]?.toLowerCase();
  const legacy = /^\s*[$/]pi-(?:loop-engineering|status|release|knowledge-evolution)(?![\w-])/iu.test(text);
  // Remove the public command before extracting targets: it itself contains "loop-".
  const body = text.replace(/^\s*[$/](?:loop-engineering|pi-[\w-]+)\s*/iu, "").trim();
  const discussion = isDiscussion(body);
  const help = exact !== undefined && (!body || /^(?:help|--help|帮助)(?:\s|$)/iu.test(body));
  const readonlyOperation: "PLAN" | "WATCH" | "KNOWLEDGE" | "STATUS" | null = PLAN.test(body) ? "PLAN" : WATCH.test(body) ? "WATCH" : KNOWLEDGE.test(body) ? "KNOWLEDGE" : STATUS_COMMAND.test(body) || STATUS.test(body) ? "STATUS" : null;
  const externalOperation = /^(?:release|publish|deploy|push)\b|^(?:发布|部署)/iu.test(body);
  const query = externalOperation || discussion || (readonlyOperation !== null && readonlyOperation !== "PLAN");
  const sourceDenied = restrictions.source;
  const allFilesDenied = restrictions.files;
  const actionBody = restrictions.positive.replace(/^\s*[$/]loop-engineering\s*/iu, "");
  const actionImplement = IMPLEMENT.test(actionBody) || (CREATE.test(body) && /\bto\s+(?:implement|fix|refactor)\b|(?:用于|来)\s*(?:实现|修复|重构)/iu.test(actionBody));
  const taskKind: TaskKind = actionImplement ? "IMPLEMENT" : PLAN.test(body) ? "PLAN" : "REVIEW";
  const contradictory = sourceDenied && actionImplement;
  const readOnly = query;
  const denied = allFilesDenied || restrictions.control;
  const proposalDenied = restrictions.proposal;
  const adoptionDenied = restrictions.adoption;
  const revisionDenied = restrictions.revision;
  const proposal = !legacy && !readOnly && !proposalDenied && PROPOSE.test(body);
  const selectedIds = [...new Set(body.replace(/[$/](?:loop-engineering|pi-[\w-]+)/giu, " ").match(/\bloop-[a-z0-9][a-z0-9._-]*/giu) ?? [])];
  const resumeBody = body.replace(/\bloop-[a-z0-9][a-z0-9._-]*/giu, " ").replace(/[，。!?！？,.;；:：]/gu, " ").trim();
  const pureContinuation = /^(?:(?:please\s+)?(?:resume|continue)(?:\s+(?:the|same|current|existing|loop|task|work))*|(?:请)?(?:继续|恢复|接着)(?:(?:原|当前|这个|该|已有)?(?:任务|闭环|工作|执行))?)$/iu.test(resumeBody);
  const continuation = !legacy && !readOnly && CONTINUE.test(body);
  const implementation = !legacy && !help && !readOnly && taskKind === "IMPLEMENT";
  const automatic = exact !== undefined && !help && !readOnly && !continuation && !denied;
  const upgrade = continuation && UPGRADE.test(body) && !denied;
  return { taskKind, sourceDenied, allFilesDenied, uncertainWriteRestriction: restrictions.uncertain, contradictory, text, body, exact, legacy, help, readonlyOperation, externalOperation, readOnly, denied, proposalDenied, adoptionDenied, revisionDenied, proposal, selectedIds, pureContinuation, automatic, upgrade,
    upgradeAdoption: upgrade && !adoptionDenied && (ADOPTION_TARGET.test(body) || /upgrade\s+authorization|升级.{0,8}权限/iu.test(body)),
    upgradeRevision: upgrade && !revisionDenied && (REVISION_TARGET.test(body) || /upgrade\s+authorization|升级.{0,8}权限/iu.test(body)),
    create: !legacy && !help && !readOnly && !denied && !continuation && (automatic || CREATE.test(body)),
    continuation, implementation,
    selectedId: selectedIds.length === 1 ? selectedIds[0] : undefined,
  };
}

export function grantCapabilities(grant: LoopAuthorization | null): AuthorizationCapabilities {
  return grant ? { ...grant.capabilities } : { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false };
}

export async function repositoryIdentity(workspace: string) {
  const repositoryRoot = await realpath(resolve(workspace));
  const repositoryId = sha256Hex(`pai-loop/repository/v1\0${repositoryRoot}`);
  return { repositoryRoot, repositoryId, repositoryRulesDigest: sha256Hex(canonicalJsonBytes({ repository_id: repositoryId })) };
}

export function verifyDigest<T extends { digest: Digest }>(record: T): T {
  const { digest, ...content } = record;
  if (sha256Hex(canonicalJsonBytes(content)) !== digest) throw new LoopError("SCHEMA_INVALID", "Record content does not match its digest.");
  return record;
}

export async function readLoopAuthority(workspace: string, loopId: LoopId, options: { allowStaleSnapshot?: boolean } = {}) {
  const layout = resolveLayout(workspace, loopId);
  await assertContained(workspace, layout.loopRoot);
  const view = await readCommittedLedger(layout, options).catch((error: unknown) => {
    if (error instanceof LoopError && error.code === "SCHEMA_INVALID" && error.details.schema === "loop-authorization") {
      throw new LoopError("AUTHORIZATION_REQUIRED", "Unsupported or invalid authorization. Start a fresh Loop using entry contract 0.6.0; existing evidence is preserved.");
    }
    throw error;
  });
  const h0Entry = view.transactions.find((item) => item.kind === "BOOTSTRAP");
  if (!h0Entry) throw new LoopError("RECONCILE_REQUIRED", "The Loop has no committed Bootstrap.");
  const h0 = verifyDigest(validateSchema<H0Harness>("harness", h0Entry.artifact));
  const identity = await repositoryIdentity(workspace);
  if (h0.kind !== "H0" || h0.loop_id !== loopId || h0.repository_id !== identity.repositoryId || await realpath(h0.repository_root) !== identity.repositoryRoot) {
    throw new LoopError("AUTHORIZATION_REQUIRED", "The Loop belongs to another repository.");
  }
  const item = view.transactions.filter((entry) => entry.kind === "AUTHORIZATION").at(-1);
  if (item && (item.artifact as { schema_version?: unknown }).schema_version !== 3) {
    throw new LoopError("AUTHORIZATION_REQUIRED", "Legacy authorization is unsupported by entry contract 0.6.0. Start a fresh Loop; existing evidence is preserved.");
  }
  if (item) {
    const { readInitialization } = await import("./initialization.js");
    const genesis = await readInitialization(workspace, loopId).catch(() => { throw new LoopError("AUTHORIZATION_REQUIRED", "Authorization lacks a verifiable initialization genesis."); });
    let previous: LoopAuthorization | null = null;
    for (const [index, entry] of view.transactions.entries()) {
      if (entry.kind !== "AUTHORIZATION") continue;
      const grant = verifyDigest(validateSchema<LoopAuthorization>("loop-authorization", entry.artifact));
      if (grant.loop_id !== loopId || grant.repository_id !== identity.repositoryId || grant.repository_root !== identity.repositoryRoot || grant.task_kind !== genesis.task_kind || grant.task_kind !== view.snapshot.task_kind || grant.task_scope_digest !== genesis.task_scope_digest || grant.authority_revision !== (previous?.authority_revision ?? 0) + 1) throw new LoopError("AUTHORIZATION_REQUIRED", "Authorization identity, scope, or revision continuity is invalid.");
      if (!previous && (index !== 1 || view.transactions[0]?.kind !== "BOOTSTRAP" || grant.request_digest !== genesis.request_digest)) throw new LoopError("AUTHORIZATION_REQUIRED", "The first authorization is outside its initialization window.");
      if (previous && (["source", "source_policy_digest"].some(key => grant[key as keyof LoopAuthorization] !== previous![key as keyof LoopAuthorization]) || (Object.keys(grant.capabilities) as AuthorizationCapability[]).some(key => grant.capabilities[key] && !previous!.capabilities[key]))) throw new LoopError("AUTHORIZATION_REQUIRED", "Authorization history contains a non-monotonic expansion.");
      previous = grant;
    }
  }
  const authorization = item ? verifyDigest(validateSchema<LoopAuthorization>("loop-authorization", item.artifact)) : null;
  if (authorization && (authorization.loop_id !== loopId || authorization.repository_id !== identity.repositoryId || authorization.repository_root !== identity.repositoryRoot)) {
    throw new LoopError("AUTHORIZATION_REQUIRED", "Authorization identity differs from the selected Loop.");
  }
  return { ...view, authorization, h0 };
}

export function isOpenLoop(snapshot: LoopSnapshot): boolean {
  return !["HANDOFF_READY", "CANCELLED"].includes(snapshot.phase) && snapshot.status !== "NON_CONVERGENT";
}

/** Re-read committed authority and current policy at each persistent write boundary. */
export async function assertCurrentLoopAuthority(workspace: string, loopId: LoopId) {
  const view = await readLoopAuthority(workspace, loopId);
  const grant = view.authorization;
  if (!grant || !grant.capabilities.control_write) throw new LoopError("AUTHORIZATION_REQUIRED", "A current-version grant is required. Start a fresh Loop; existing evidence is preserved.");
  if (!isOpenLoop(view.snapshot) || ["COMPLETE", "CANCELLED"].includes(view.snapshot.status)) throw new LoopError("AUTHORIZATION_REQUIRED", "Closed Loop authority cannot authorize new engineering writes.");
  if (grant.source === "PROJECT_POLICY") {
    const policy = await readProjectPolicy(resolveLayout(workspace));
    if (policy?.digest !== grant.source_policy_digest || policy?.activation?.allow_implicit_persistence !== true) throw new LoopError("AUTHORIZATION_REQUIRED", "The project policy no longer authorizes this Loop.");
  }
  return { ...view, authorization: grant };
}

function initialResolution(): ActivationResolution {
  return { task_kind: "REVIEW", operation: "NONE", persistent: false, loop_id: null, authorization_basis: "NONE", authorization_digest: null,
    capabilities: { control_write: false, source_write: false, proposal: false, knowledge_adoption: false, plan_revision: false },
    task_scope_digest: null, proposal_authorized: false, proposal_source: "NONE", needs_clarification: null, candidates: [], reason: "NO_AUTHORIZATION" };
}

export async function resolveActivation(workspace: string | undefined, request: ActivationRequest): Promise<ActivationResolution> {
  const intent = requestIntent(request.prompt);
  const result = { ...initialResolution(), task_kind: intent.taskKind };
  if (intent.allFilesDenied) return { ...result, reason: "ALL_FILE_WRITES_DENIED" };
  if (intent.uncertainWriteRestriction) return { ...result, needs_clarification: "UNPARSED_WRITE_RESTRICTION", reason: "UNPARSED_WRITE_RESTRICTION" };
  if (intent.contradictory) return { ...result, needs_clarification: "CONTRADICTORY_SOURCE_AUTHORITY", reason: "CONTRADICTORY_SOURCE_AUTHORITY" };
  if (intent.legacy) return { ...result, reason: "MIGRATION_REQUIRED_USE_LOOP_ENGINEERING" };
  if (intent.help) return { ...result, reason: "HELP" };
  if (!intent.body || (intent.exact === undefined && /^[$/]/u.test(intent.text))) return { ...result, reason: "NO_TASK_REQUEST" };
  if (intent.readOnly) return { ...result, operation: intent.readonlyOperation ?? "REVIEW", reason: "READ_ONLY_REQUEST" };
  if (intent.denied) return { ...result, operation: intent.implementation ? "IMPLEMENT" : "NONE", reason: "PERSISTENCE_DENIED" };
  const policy = workspace === undefined ? null : await readProjectPolicy(resolveLayout(workspace));
  const proposals = !intent.proposalDenied && (intent.proposal || intent.automatic || intent.create || (!intent.continuation && policy?.closeout?.propose_knowledge === true));
  result.proposal_authorized = proposals;
  result.proposal_source = proposals ? (intent.proposal || intent.automatic || intent.create ? "REQUEST" : "PROJECT_POLICY") : "NONE";
  const startCapabilities = { control_write: true, source_write: intent.implementation && !intent.sourceDenied, proposal: proposals, knowledge_adoption: !intent.adoptionDenied, plan_revision: intent.implementation && !intent.revisionDenied };
  const targets = [...new Set([request.loop_id, request.context?.loop_id, ...intent.selectedIds].filter((id): id is string => id !== undefined))];
  if (targets.length > 1) return { ...result, needs_clarification: "CONFLICTING_LOOP_IDS", reason: "CONFLICTING_LOOP_IDS" };
  const requestedId = targets[0];
  if (intent.selectedId && requestedId !== intent.selectedId) return { ...result, needs_clarification: "CONFLICTING_LOOP_IDS", reason: "CONFLICTING_LOOP_IDS" };
  if ((intent.proposal && !intent.create && !intent.continuation && !intent.implementation)) {
    return { ...result, operation: "PROPOSE", loop_id: requestedId ? parseLoopId(requestedId) : null, reason: proposals ? "PROPOSAL_REQUEST" : "RESPONSE_ONLY" };
  }
  if (intent.continuation) {
    result.operation = "RESUME";
    if (!workspace) return { ...result, needs_clarification: "WORKSPACE_REQUIRED", reason: "WORKSPACE_REQUIRED" };
    let ids: LoopId[] = [];
    if (requestedId) ids = [parseLoopId(requestedId)];
    else {
      try {
        await assertContained(workspace, resolveLayout(workspace).loopsRoot);
        const entries = await readdir(resolveLayout(workspace).loopsRoot, { withFileTypes: true });
        for (const entry of entries) if (entry.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(entry.name)) ids.push(parseLoopId(entry.name));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const candidates: Awaited<ReturnType<typeof readLoopAuthority>>[] = [];
    for (const id of ids) {
      const view = await readLoopAuthority(workspace, id);
      if (isOpenLoop(view.snapshot)) candidates.push(view);
      else if (requestedId) return { ...result, loop_id: id, reason: "LOOP_CLOSED", needs_clarification: "CHILD_LOOP_REQUIRED" };
    }
    result.candidates = candidates.map((view) => view.snapshot.loop_id).sort();
    if (candidates.length !== 1) return { ...result, needs_clarification: candidates.length ? "MULTIPLE_LOOPS" : "NO_RESUMABLE_LOOP", reason: "TARGET_REQUIRED" };
    const view = candidates[0]!;
    result.loop_id = view.snapshot.loop_id;
    const grant = view.authorization;
    if (!intent.pureContinuation && (!grant || request.context?.task_scope_digest !== grant.task_scope_digest)) return { ...result, needs_clarification: "TASK_SCOPE_REQUIRED", reason: "TASK_SCOPE_REQUIRED" };
    if (grant && request.context?.task_scope_digest && request.context.task_scope_digest !== grant.task_scope_digest) {
      return { ...result, needs_clarification: "TASK_SCOPE_MISMATCH", reason: "TASK_SCOPE_MISMATCH" };
    }
    if (grant && request.context?.authorization_digest && request.context.authorization_digest !== grant.digest) {
      return { ...result, needs_clarification: "AUTHORIZATION_CHANGED", reason: "AUTHORIZATION_CHANGED" };
    }
    if (intent.upgrade) return { ...result, needs_clarification: "NEW_LOOP_REQUIRED", reason: "AUTHORITY_CANNOT_WIDEN" };
    if (grant && intent.implementation && grant.task_kind !== "IMPLEMENT") return { ...result, needs_clarification: "NEW_IMPLEMENT_LOOP_REQUIRED", reason: "TASK_KIND_CANNOT_WIDEN" };
    if (intent.upgrade && (!grant || request.context?.task_scope_digest !== grant.task_scope_digest || request.context?.authorization_digest !== grant.digest)) {
      return { ...result, needs_clarification: "SCOPED_UPGRADE_REQUIRED", reason: "SCOPED_UPGRADE_REQUIRED" };
    }
    if (grant && (grant.source !== "PROJECT_POLICY" || (policy?.digest === grant.source_policy_digest && policy.activation?.allow_implicit_persistence))) {
      result.task_kind = grant.task_kind;
      result.persistent = grant.capabilities.control_write;
      result.authorization_basis = "EXISTING_GRANT";
      result.authorization_digest = grant.digest;
      result.task_scope_digest = grant.task_scope_digest;
      const inheritedProposal = grant.proposal_authorized && (grant.proposal_source !== "PROJECT_POLICY" || (policy?.digest === grant.proposal_policy_digest && policy.closeout?.propose_knowledge));
      if (!intent.proposalDenied && !result.proposal_authorized && inheritedProposal) { result.proposal_authorized = true; result.proposal_source = "EXISTING_GRANT"; }
      const inherited = grantCapabilities(grant);
      result.proposal_authorized = inherited.proposal && !intent.proposalDenied;
      result.capabilities = {
        control_write: inherited.control_write,
        source_write: inherited.source_write && !intent.sourceDenied,
        proposal: inherited.proposal && !intent.proposalDenied,
        knowledge_adoption: !intent.adoptionDenied && inherited.knowledge_adoption,
        plan_revision: !intent.revisionDenied && inherited.plan_revision,
      };
      return { ...result, reason: "AUTHORIZED_CONTINUATION" };
    }
    return { ...result, needs_clarification: "FRESH_LOOP_REQUIRED", reason: "NO_CURRENT_AUTHORIZATION" };
  }
  if (intent.create || (!intent.readOnly && policy?.activation?.allow_implicit_persistence === true)) {
    return { ...result, capabilities: startCapabilities, operation: "START", persistent: true,
      authorization_basis: intent.create ? (intent.exact === "loop-engineering" ? "EXACT_COMMAND" : "NATURAL_LANGUAGE") : "PROJECT_POLICY", reason: "PERSISTENT_START_AUTHORIZED" };
  }
  return { ...result, capabilities: grantCapabilities(null), operation: intent.implementation ? "IMPLEMENT" : intent.taskKind, reason: "SESSION_ONLY_DEFAULT" };
}

async function recordLoopAuthorizationLocked(input: {
  workspace: string; loopId: LoopId; task: string; request?: ActivationRequest; resolution?: ActivationResolution;
}): Promise<LoopAuthorization> {
  const layout = resolveLayout(input.workspace, input.loopId);
  const view = await readLoopAuthority(input.workspace, input.loopId);
  if (!isOpenLoop(view.snapshot)) throw new LoopError("INVALID_TRANSITION", "Closed Loop authorization cannot be rewritten.");
  const policy = await readProjectPolicy(layout);
  if (!input.request) throw new LoopError("AUTHORIZATION_REQUIRED", "The original user activation request is required.");
  const resolution = await resolveActivation(input.workspace, input.request);
  if (!resolution.persistent || resolution.needs_clarification || (resolution.operation === "RESUME" && resolution.loop_id !== input.loopId)) throw new LoopError("AUTHORIZATION_REQUIRED", "Persistent state is not authorized.");
  const prior = view.authorization;
  if (resolution.operation === "START" && (prior || view.snapshot.phase !== "NEW" || view.transactions.some((entry) => entry.kind !== "BOOTSTRAP"))) throw new LoopError("AUTHORIZATION_REQUIRED", "START authorization only belongs to its new Bootstrap. Existing Loops require scoped RESUME.");
  const expectedScope = prior?.task_scope_digest ?? resolution.task_scope_digest;
  if (expectedScope && expectedScope !== sha256Hex(input.task)) throw new LoopError("AUTHORIZATION_REQUIRED", "The selected task differs from its authorized scope.");
  const intent = requestIntent(input.request?.prompt ?? "");
  // Ordinary continuation preserves the original current-version record byte-for-byte.
  if (prior && resolution.authorization_basis === "EXISTING_GRANT" && !intent.upgrade && !intent.proposal && !intent.proposalDenied && !intent.adoptionDenied && !intent.revisionDenied && !intent.sourceDenied) return prior;
  const source = resolution.authorization_basis === "EXISTING_GRANT" ? prior!.source : resolution.authorization_basis as AuthorizationSource;
  const identity = await repositoryIdentity(input.workspace);
  const proposalAuthorized = resolution.capabilities.proposal;
  const proposalSource = proposalAuthorized ? (intent.proposal || intent.automatic || intent.create ? "REQUEST" : (resolution.proposal_source === "EXISTING_GRANT" ? prior!.proposal_source : "PROJECT_POLICY")) : "NONE";
  const fields = {
    loop_id: input.loopId, repository_id: identity.repositoryId, repository_root: identity.repositoryRoot,
    task_scope_digest: prior?.task_scope_digest ?? resolution.task_scope_digest ?? sha256Hex(input.task),
    request_digest: sha256Hex(input.request.prompt), source,
    source_policy_digest: source === "PROJECT_POLICY" ? policy?.digest ?? null : null,
    proposal_authorized: proposalAuthorized, proposal_source: proposalSource,
    proposal_policy_digest: proposalSource === "PROJECT_POLICY" ? policy?.digest ?? null : null,
    granted_at: new Date().toISOString(),
  };
  const content = { ...fields, schema_version: 3 as const, entry_contract_version: "0.6.0" as const, task_kind: prior?.task_kind ?? resolution.task_kind, authority_revision: (prior?.authority_revision ?? 0) + 1, capabilities: resolution.capabilities };
  const grant = validateSchema<LoopAuthorization>("loop-authorization", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
  const ledger = await openLedger(layout);
  await ledger.commitAuthorization(view.cursor, grant);
  return grant;
}

export async function recordLoopAuthorization(input: Parameters<typeof recordLoopAuthorizationLocked>[0]): Promise<LoopAuthorization> {
  return withProjectAuthorityFence(input.workspace, () => recordLoopAuthorizationLocked(input));
}

/** Atomic monotonic reduction remains available after completion; it never rewrites Handoff. */
export async function reduceLoopAuthority(workspace: string, loopId: LoopId, reductions: Partial<AuthorizationCapabilities>, expectedDigest?: Digest): Promise<LoopAuthorization> {
  if (Object.keys(reductions).some(key => !["control_write", "source_write", "proposal", "knowledge_adoption", "plan_revision"].includes(key)) || Object.values(reductions).some(value => typeof value !== "boolean")) throw new LoopError("SCHEMA_INVALID", "Invalid authority reduction.");
  return withProjectAuthorityFence(workspace, async () => {
    const view = await readLoopAuthority(workspace, loopId);
    const prior = view.authorization;
    if (!prior || (expectedDigest && prior.digest !== expectedDigest)) throw new LoopError("AUTHORIZATION_REQUIRED", "Current authority changed or is absent.");
    const capabilities = { ...prior.capabilities, ...reductions };
    for (const key of Object.keys(capabilities) as AuthorizationCapability[]) if (capabilities[key] && !prior.capabilities[key]) throw new LoopError("AUTHORIZATION_REQUIRED", "Authority may only be reduced; start a new Loop to expand it.");
    if (!capabilities.control_write) for (const key of Object.keys(capabilities) as AuthorizationCapability[]) capabilities[key] = false;
    const { digest: _digest, ...fields } = prior;
    const content = { ...fields, capabilities, proposal_authorized: capabilities.proposal, proposal_source: capabilities.proposal ? prior.proposal_source : "NONE" as const, proposal_policy_digest: capabilities.proposal ? prior.proposal_policy_digest : null, authority_revision: prior.authority_revision + 1, granted_at: new Date().toISOString() };
    const grant = validateSchema<LoopAuthorization>("loop-authorization", { ...content, digest: sha256Hex(canonicalJsonBytes(content)) });
    await (await openLedger(resolveLayout(workspace, loopId))).commitAuthorization(view.cursor, grant);
    return grant;
  });
}

export async function proposalPermission(workspace: string, loopId: LoopId, prompt = "") {
  const intent = requestIntent(prompt);
  const denied = intent.legacy || intent.help || intent.denied || intent.uncertainWriteRestriction || intent.proposalDenied || intent.contradictory;
  const view = await readLoopAuthority(workspace, loopId);
  const policy = await readProjectPolicy(resolveLayout(workspace));
  const grant = view.authorization;
  const inherited = grant?.proposal_authorized === true && (grant.proposal_source !== "PROJECT_POLICY" || (policy?.digest === grant.proposal_policy_digest && policy.closeout?.propose_knowledge === true));
  const revoked = grant?.source === "PROJECT_POLICY" && (policy?.digest !== grant.source_policy_digest || policy?.activation?.allow_implicit_persistence !== true);
  const allowed = !denied && !revoked && inherited && grant?.capabilities.control_write === true;
  return { authorized: allowed, basis: !allowed ? "NONE" : intent.proposal ? "REQUEST" : policy?.closeout?.propose_knowledge ? "PROJECT_POLICY" : "EXISTING_GRANT",
    request_digest: sha256Hex(prompt), authorization_digest: grant?.digest ?? null, policy_digest: policy?.digest ?? null };
}

/** Does not reopen a completed Loop; callers bind the digest and recheck before committing. */
export async function capabilityPermission(workspace: string, loopId: LoopId, capability: AuthorizationCapability, prompt = "") {
  if (capability === "proposal") return proposalPermission(workspace, loopId, prompt);
  const intent = requestIntent(prompt);
  const view = await readLoopAuthority(workspace, loopId);
  const policy = await readProjectPolicy(resolveLayout(workspace));
  const grant = view.authorization;
  const revoked = grant?.source === "PROJECT_POLICY" && (policy?.digest !== grant.source_policy_digest || policy?.activation?.allow_implicit_persistence !== true);
  const denied = intent.legacy || intent.help || intent.denied || intent.uncertainWriteRestriction || (capability === "knowledge_adoption" ? intent.adoptionDenied : capability === "plan_revision" ? intent.revisionDenied : capability === "source_write" ? intent.sourceDenied : false);
  const authorized = !denied && !revoked && grant?.schema_version === 3 && grant.capabilities.control_write && grant.capabilities[capability] === true;
  return { authorized, basis: authorized ? "EXISTING_GRANT" : "NONE", request_digest: sha256Hex(prompt), authorization_digest: grant?.digest ?? null, policy_digest: policy?.digest ?? null };
}

export async function readActivationRequest(path: string): Promise<ActivationRequest> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LoopError("SCHEMA_INVALID", "Activation request must be an object.");
  const record = value as Record<string, unknown>;
  if (typeof record.prompt !== "string" || !record.prompt.trim() || Object.keys(record).some((key) => !["prompt", "loop_id", "context"].includes(key))) throw new LoopError("SCHEMA_INVALID", "Activation request requires the original user prompt.");
  if (record.loop_id !== undefined && typeof record.loop_id !== "string") throw new LoopError("SCHEMA_INVALID", "Invalid Loop target.");
  if (record.context !== undefined) {
    if (!record.context || typeof record.context !== "object" || Array.isArray(record.context)) throw new LoopError("SCHEMA_INVALID", "Invalid activation context.");
    for (const [key, value] of Object.entries(record.context)) {
      if (!["loop_id", "task_scope_digest", "authorization_digest", "prior_user_request"].includes(key) || typeof value !== "string") throw new LoopError("SCHEMA_INVALID", "Invalid activation context field.", { key });
    }
  }
  return record as unknown as ActivationRequest;
}
