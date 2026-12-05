import { withAuthorityCommit, withProjectAuthorityFence, checkAuthority } from "./authority-fence.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LoopError,
  sha256Hex,
  type Digest,
  type LoopId,
  type MarkdownLanguage,
} from "../contracts/domain.js";
import type {
  FinalHandoff,
  KnowledgeProposal,
  KnowledgeProposalStatus,
  KnowledgeContent,
  ReleasePhase,
  ReleaseRecord,
} from "../contracts/release.js";
import { assertEnglishMachineStrings, atomicWriteFile, atomicWriteJson, canonicalJsonBytes } from "./atomic-json.js";
import { readCommittedLedger } from "./ledger.js";
import { resolveMarkdownLanguage } from "./markdown.js";
import { assertContained, assertDedicatedPath, parseLoopId, resolveLayout } from "./paths.js";
import { validateSchema } from "./schema.js";
import { proposalPermission, verifyDigest } from "./activation.js";
import { readCompletedSource, verifyEvidenceReference } from "./knowledge-sources.js";
import { acquireLock } from "./lock.js";
import { readReviewRounds, evaluateReviewRound } from "./review-rounds.js";
import type { H1Harness } from "../contracts/harness.js";

/** Fault injection seam for dual-write crash-safety tests. */
export type ProposalArtifactFaultPoint = "after-markdown";

const ENDED_RELEASE_PHASES = new Set<ReleasePhase>(["RELEASED", "CANCELLED", "BLOCKED"]);

const TRANSITIONS: Readonly<Record<KnowledgeProposalStatus, readonly KnowledgeProposalStatus[]>> = {
  PROVISIONAL: ["REVIEW_PENDING", "REVISE", "REJECTED", "SUPERSEDED"],
  REVIEW_PENDING: ["REVISE", "APPROVED", "REJECTED", "SUPERSEDED"],
  REVISE: ["REVIEW_PENDING", "REJECTED", "SUPERSEDED"],
  APPROVED: ["SUPERSEDED"],
  REJECTED: ["SUPERSEDED"],
  SUPERSEDED: [],
  APPLIED: [],
};

export interface KnowledgeSourceInput {
  workspace: string;
  loopIds: readonly LoopId[];
}

export interface KnowledgeObservation {
  loop_id: LoopId;
  handoff_digest: Digest;
  release_id: string | null;
  release_phase: ReleasePhase | null;
  release_digest: Digest | null;
}

export interface ProposalInput {
  workspace: string;
  observations: readonly KnowledgeObservation[];
  proposal_type: KnowledgeProposal["proposal_type"];
  content?: KnowledgeContent;
  explicit_user_correction?: boolean;
  correction_provenance?: readonly string[];
  counterexamples?: readonly string[];
  privacy_review: string;
  expected_benefit: string;
  safety_impact: string;
  offline_evaluation: readonly string[];
  canary: readonly string[];
  rollback: readonly string[];
  review_date: string;
  markdown_language?: MarkdownLanguage;
  proposal_id?: string;
  fault?: (point: ProposalArtifactFaultPoint) => void | Promise<void>;
}

export interface ProposalReview {
  privacy_review: string;
  expected_benefit: string;
  safety_impact: string;
  offline_evaluation: readonly string[];
  canary: readonly string[];
  rollback: readonly string[];
  review_date: string;
  counterexamples?: readonly string[];
  correction_provenance?: readonly string[];
  explicit_user_correction?: boolean;
}

export interface ProposalTransition {
  workspace: string;
  proposalId: string;
  to: KnowledgeProposalStatus;
  review: ProposalReview;
  fault?: (point: ProposalArtifactFaultPoint) => void | Promise<void>;
}

export interface AppliedInput {
  workspace: string;
  proposalId: string;
  implementationLoopId: LoopId;
}

function proposalMarkdownPath(workspace: string, proposalId: string): string {
  parseLoopId(proposalId);
  return join(resolveLayout(workspace).knowledgeProposalsRoot, `${proposalId}.md`);
}

function proposalJsonPath(workspace: string, proposalId: string): string {
  parseLoopId(proposalId);
  return join(resolveLayout(workspace).knowledgeProposalsRoot, `${proposalId}.json`);
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function list(values: readonly string[], language: MarkdownLanguage): string {
  if (values.length === 0) return language === "zh-CN" ? "- 无。" : "- None.";
  return values.map((value) => `- ${value.replace(/\n/gu, "\n  ")}`).join("\n");
}

function templatePath(language: MarkdownLanguage): string {
  const moduleDirectory = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    resolve(moduleDirectory, "../../assets/knowledge", `proposal.${language}.md`),
    resolve(moduleDirectory, "../../../assets/knowledge", `proposal.${language}.md`),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (path === undefined) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge proposal Markdown template was not found.", { language });
  }
  return path;
}

function renderProposalMarkdown(proposal: KnowledgeProposal): string {
  const template = readFileSync(templatePath(proposal.markdown_language), "utf8");
  const language = proposal.markdown_language;
  const replacements: Readonly<Record<string, string>> = {
    proposal_id: proposal.proposal_id,
    status: proposal.status,
    proposal_type: proposal.proposal_type,
    observation_count: String(proposal.observation_count),
    review_date: proposal.review_date,
    source_loop_ids: list(proposal.source_loop_ids, language),
    source_handoff_digests: list(proposal.source_handoff_digests, language),
    correction_provenance: list(proposal.correction_provenance, language),
    counterexamples: list(proposal.counterexamples, language),
    privacy_review: proposal.privacy_review,
    expected_benefit: proposal.expected_benefit,
    safety_impact: proposal.safety_impact,
    offline_evaluation: list(proposal.offline_evaluation, language),
    canary: list(proposal.canary, language),
    rollback: list(proposal.rollback, language),
    implementation_loop_id: proposal.implementation_loop_id ?? (language === "zh-CN" ? "无" : "None"),
  };
  const rendered = template.replace(/\{\{([a-z_]+)\}\}/gu, (placeholder, key: string) => {
    const replacement = replacements[key];
    if (replacement === undefined) {
      throw new LoopError("SCHEMA_INVALID", "Knowledge proposal template contains an unknown placeholder.", {
        placeholder,
      });
    }
    return replacement;
  });
  const detail = proposal.content;
  const appendix = detail ? (language === "zh-CN"
    ? `\n## 经验与适用范围\n\n${detail.lesson}\n\n${detail.context}\n\n${list(detail.applicability, language)}\n\n## 建议变更\n\n${detail.suggested_change}\n\n## 证据引用\n\n${list(detail.evidence_refs.map((ref) => `${ref.kind} ${ref.loop_id}/${ref.id}: ${ref.digest}`), language)}\n`
    : `\n## Lesson and applicability\n\n${detail.lesson}\n\n${detail.context}\n\n${list(detail.applicability, language)}\n\n## Suggested change\n\n${detail.suggested_change}\n\n## Evidence references\n\n${list(detail.evidence_refs.map((ref) => `${ref.kind} ${ref.loop_id}/${ref.id}: ${ref.digest}`), language)}\n`) : "";
  return `${rendered.replace(/\n*$/u, "")}\n${appendix}`;
}

function formatFrontMatterValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (/^[A-Za-z0-9._:@/+-]+$/u.test(value) && !value.includes("\n")) return value;
    return JSON.stringify(value);
  }
  return Buffer.from(canonicalJsonBytes(value)).toString("utf8").trim();
}

function serializeFrontMatter(proposal: KnowledgeProposal): string {
  const order: readonly (keyof KnowledgeProposal)[] = [
    "schema_version",
    "proposal_id",
    "proposal_type",
    "status",
    "markdown_language",
    "source_loop_ids",
    "source_handoff_digests",
    "observation_count",
    "explicit_user_correction",
    "correction_provenance",
    "counterexamples",
    "privacy_review",
    "expected_benefit",
    "safety_impact",
    "offline_evaluation",
    "canary",
    "rollback",
    "review_date",
    "implementation_loop_id",
    "digest",
  ];
  const fields = [...order, "content", "deduplication_key"] as const;
  const lines = fields.map((key) => `${key}: ${formatFrontMatterValue(proposal[key])}`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

function parseFrontMatterValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/u.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith("\"")) {
    return JSON.parse(trimmed);
  }
  return trimmed;
}

function parseProposalMarkdown(text: string): KnowledgeProposal {
  if (!text.startsWith("---\n")) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge proposal Markdown is missing English front-matter.");
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge proposal Markdown front-matter is not closed.");
  }
  const body = text.slice(4, end);
  const record: Record<string, unknown> = {};
  for (const line of body.split("\n")) {
    if (line.trim() === "") continue;
    const separator = line.indexOf(": ");
    if (separator < 0) {
      throw new LoopError("SCHEMA_INVALID", "Knowledge proposal front-matter line is malformed.", { line });
    }
    const key = line.slice(0, separator);
    record[key] = parseFrontMatterValue(line.slice(separator + 2));
  }
  return validateSchema<KnowledgeProposal>("knowledge-proposal", record);
}

function withDigest(content: Omit<KnowledgeProposal, "digest">): KnowledgeProposal {
  return validateSchema<KnowledgeProposal>("knowledge-proposal", {
    ...content,
    digest: sha256Hex(canonicalJsonBytes(content)),
  });
}

async function quarantineProposalArtifact(path: string): Promise<void> {
  try {
    await rename(path, `${path}.quarantine-${randomUUID()}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Crash-safe dual-write: Markdown first (primary), then JSON companion.
 * On JSON failure after Markdown lands, restore the previous Markdown (update)
 * or quarantine the new Markdown (create) so preferred JSON reads cannot surface
 * an advanced status without a matching Markdown artifact.
 */
async function writeProposalArtifacts(
  workspace: string,
  proposal: KnowledgeProposal,
  fault?: (point: ProposalArtifactFaultPoint) => void | Promise<void>,
): Promise<void> {
  const root = resolveLayout(workspace).knowledgeProposalsRoot;
  await assertContained(workspace, root);
  await mkdir(root, { recursive: true });
  const mdPath = proposalMarkdownPath(workspace, proposal.proposal_id);
  const jsonPath = proposalJsonPath(workspace, proposal.proposal_id);
  const markdown = `${serializeFrontMatter(proposal)}${renderProposalMarkdown(proposal)}`;
  const markdownBytes = new TextEncoder().encode(markdown);

  let previousMarkdown: Uint8Array | null = null;
  try {
    previousMarkdown = await readFile(mdPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await atomicWriteFile(mdPath, markdownBytes);
  try {
    await fault?.("after-markdown");
    await atomicWriteJson(jsonPath, proposal);
  } catch (error) {
    if (previousMarkdown !== null) {
      await atomicWriteFile(mdPath, previousMarkdown);
    } else {
      await quarantineProposalArtifact(mdPath);
    }
    throw error;
  }
}

export async function readProposal(workspace: string, proposalId: string): Promise<KnowledgeProposal> {
  const jsonPath = proposalJsonPath(workspace, proposalId);
  const mdPath = proposalMarkdownPath(workspace, proposalId);
  let jsonRaw: string | undefined;
  let mdRaw: string | undefined;
  try {
    jsonRaw = await readFile(jsonPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    mdRaw = await readFile(mdPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (jsonRaw === undefined && mdRaw === undefined) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge proposal was not found.", { proposal_id: proposalId });
  }
  if (jsonRaw === undefined || mdRaw === undefined) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge proposal artifacts are incomplete.", {
      proposal_id: proposalId,
      json_present: jsonRaw !== undefined,
      markdown_present: mdRaw !== undefined,
    });
  }
  const markdown = verifyDigest(parseProposalMarkdown(mdRaw));
  const record = verifyDigest(validateSchema<KnowledgeProposal>("knowledge-proposal", JSON.parse(jsonRaw)));
  if (record.proposal_id !== proposalId || sha256Hex(canonicalJsonBytes(markdown)) !== sha256Hex(canonicalJsonBytes(record))) {
    throw new LoopError("SCHEMA_INVALID", "Knowledge JSON and Markdown commitments differ.");
  }
  if (mdRaw !== `${serializeFrontMatter(record)}${renderProposalMarkdown(record)}`) throw new LoopError("SCHEMA_INVALID", "Knowledge Markdown content differs from committed data.");
  return record;
}

async function readEndedReleaseForLoop(
  workspace: string,
  loopId: LoopId,
  handoffDigest: Digest,
): Promise<{ release_id: string; release_phase: ReleasePhase; release_digest: Digest } | null> {
  const releasesRoot = resolveLayout(workspace).releasesRoot;
  let entries: string[];
  try {
    entries = await readdir(releasesRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  let match: { release_id: string; release_phase: ReleasePhase; release_digest: Digest } | null = null;
  for (const entry of entries) {
    const path = join(releasesRoot, entry, "release.json");
    let release: ReleaseRecord;
    try {
      release = validateSchema<ReleaseRecord>("release", JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (release.loop_id !== loopId) continue;
    if (release.handoff_digest !== handoffDigest) continue;
    if (!ENDED_RELEASE_PHASES.has(release.phase)) continue;
    if (match === null || release.release_id.localeCompare(match.release_id) < 0) {
      match = {
        release_id: release.release_id,
        release_phase: release.phase,
        release_digest: release.digest,
      };
    }
  }
  return match;
}

export async function collectKnowledgeSources(input: KnowledgeSourceInput): Promise<KnowledgeObservation[]> {
  if (input.loopIds.length === 0) {
    throw new LoopError("SCHEMA_INVALID", "At least one completed Loop ID is required for Knowledge Evolution.");
  }
  const observations: KnowledgeObservation[] = [];
  for (const rawId of input.loopIds) {
    const loopId = parseLoopId(rawId);
    const layout = resolveLayout(input.workspace, loopId);
    const { snapshot } = await readCommittedLedger(layout);
    if (snapshot.phase !== "HANDOFF_READY" || snapshot.status !== "COMPLETE") {
      throw new LoopError(
        "INVALID_TRANSITION",
        "Knowledge Evolution sources must be a completed Loop (HANDOFF_READY + COMPLETE).",
        { loop_id: loopId, phase: snapshot.phase, status: snapshot.status },
      );
    }
    const handoff = await readCompletedSource(input.workspace, loopId);
    if (handoff === null || snapshot.handoff_digest === null) {
      throw new LoopError(
        "INVALID_TRANSITION",
        "Knowledge Evolution sources must bind an immutable completed Loop Handoff.",
        { loop_id: loopId },
      );
    }
    if (handoff.digest !== snapshot.handoff_digest) {
      throw new LoopError("STALE_HANDOFF", "Loop Handoff digest drifted from the completed snapshot.", {
        loop_id: loopId,
      });
    }
    const ended = await readEndedReleaseForLoop(input.workspace, loopId, handoff.digest);
    observations.push({
      loop_id: loopId,
      handoff_digest: handoff.digest,
      release_id: ended?.release_id ?? null,
      release_phase: ended?.release_phase ?? null,
      release_digest: ended?.release_digest ?? null,
    });
  }
  return observations;
}

function initialStatus(input: ProposalInput): KnowledgeProposalStatus {
  // Status keys off unique source Loops, not raw observation rows (duplicate Loop IDs stay PROVISIONAL).
  const uniqueLoopCount = uniqueSorted(input.observations.map((observation) => observation.loop_id)).length;
  if (uniqueLoopCount > 1) return "REVIEW_PENDING";
  if (input.explicit_user_correction === true) return "REVIEW_PENDING";
  return "PROVISIONAL";
}

async function buildProposalLocked(input: ProposalInput): Promise<KnowledgeProposal> {
  if (input.observations.length === 0) {
    throw new LoopError("SCHEMA_INVALID", "A Knowledge proposal requires at least one observation.");
  }
  // Rebind digests/ids from verified completed Handoffs so callers cannot persist fabricated digests.
  const observations = await collectKnowledgeSources({
    workspace: input.workspace,
    loopIds: input.observations.map((observation) => observation.loop_id),
  });
  const rebound: ProposalInput = { ...input, observations };

  if (!input.content) throw new LoopError("SCHEMA_INVALID", "A v2 Knowledge proposal requires real lesson content and evidence references; placeholder proposals are no longer created.");
  if (input.content.evidence_refs.length === 0) throw new LoopError("SCHEMA_INVALID", "A Knowledge lesson needs source evidence references.");
  for (const ref of input.content.evidence_refs) {
    if (!observations.some((source) => source.loop_id === ref.loop_id)) throw new LoopError("SCHEMA_INVALID", "Knowledge evidence is outside its declared source Loops.");
    await verifyEvidenceReference(input.workspace, ref);
  }

  const language = await resolveMarkdownLanguage({
    workspace: input.workspace,
    ...(input.markdown_language === undefined ? {} : { explicit: input.markdown_language }),
  });
  const normalized = (value: string) => value.trim().replace(/\s+/gu, " ").toLowerCase();
  const deduplicationKey = sha256Hex(canonicalJsonBytes({ sources: uniqueSorted(observations.map((item) => item.handoff_digest)),
    lesson: normalized(input.content.lesson) }));
  const content: Omit<KnowledgeProposal, "digest"> = {
    schema_version: 2,
    proposal_id: input.proposal_id ?? `proposal-${deduplicationKey.slice(0, 48)}`,
    proposal_type: input.proposal_type,
    status: initialStatus(rebound),
    markdown_language: language,
    source_loop_ids: uniqueSorted(observations.map((observation) => observation.loop_id)) as LoopId[],
    source_handoff_digests: uniqueSorted(
      observations.map((observation) => observation.handoff_digest),
    ) as Digest[],
    // Same unique-Loop keying as initialStatus (duplicate loop-id rows count once).
    observation_count: uniqueSorted(observations.map((observation) => observation.loop_id)).length,
    explicit_user_correction: input.explicit_user_correction === true,
    correction_provenance: uniqueSorted(input.correction_provenance ?? []),
    counterexamples: uniqueSorted(input.counterexamples ?? input.content.counterexamples),
    privacy_review: input.privacy_review,
    expected_benefit: input.expected_benefit,
    safety_impact: input.safety_impact,
    offline_evaluation: uniqueSorted(input.offline_evaluation),
    canary: uniqueSorted(input.canary),
    rollback: uniqueSorted(input.rollback),
    review_date: input.review_date,
    implementation_loop_id: null,
    content: input.content,
    deduplication_key: deduplicationKey,
  };
  const proposal = withDigest(content);
  assertEnglishMachineStrings(proposal);
  const root = resolveLayout(input.workspace).knowledgeProposalsRoot;
  await assertDedicatedPath(input.workspace, root);
  await assertDedicatedPath(input.workspace, proposalJsonPath(input.workspace, proposal.proposal_id));
  await assertDedicatedPath(input.workspace, proposalMarkdownPath(input.workspace, proposal.proposal_id));
  await mkdir(root, { recursive: true });
  const lock = await acquireLock({ target: join(root, proposal.proposal_id), ownerId: "knowledge-proposal", ttlMs: 60_000 });
  try {
    return await lock.runExclusive(async () => {
      const path = proposalJsonPath(input.workspace, proposal.proposal_id);
      try {
        const existing = verifyDigest(validateSchema<KnowledgeProposal>("knowledge-proposal", JSON.parse(await readFile(path, "utf8"))));
        if (existing.deduplication_key !== deduplicationKey) throw new LoopError("CAS_MISMATCH", "Proposal ID is already bound to another lesson.");
        // JSON is the commit point; rebuilding Markdown repairs a process death between writes.
        await atomicWriteFile(proposalMarkdownPath(input.workspace, existing.proposal_id), new TextEncoder().encode(`${serializeFrontMatter(existing)}${renderProposalMarkdown(existing)}`));
        return existing;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      await writeProposalArtifacts(input.workspace, proposal, input.fault);
      return proposal;
    });
  } finally { await lock.release(); }
}

export async function buildProposal(input: ProposalInput): Promise<KnowledgeProposal> {
  if (!input.observations.length) throw new LoopError("SCHEMA_INVALID", "A Knowledge proposal requires at least one observation.");
  const ids = [...new Set(input.observations.map(item => item.loop_id))].sort();
  const grants = await Promise.all(ids.map(id => checkAuthority(input.workspace, id, { capability: "proposal", closeout: true })));
  return withProjectAuthorityFence(input.workspace, async () => {
    for (let i = 0; i < ids.length; i++) await checkAuthority(input.workspace, ids[i]!, { capability: "proposal", closeout: true, expectedDigest: grants[i]!.digest });
    return buildProposalLocked(input);
  });
}

export async function proposeFromRequest(workspace: string, input: {
  prompt?: string; loop_ids: readonly string[]; content: KnowledgeContent; review?: ProposalReview;
  proposal_type?: KnowledgeProposal["proposal_type"]; markdown_language?: MarkdownLanguage;
}): Promise<KnowledgeProposal> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["prompt", "loop_ids", "content", "review", "proposal_type", "markdown_language"].includes(key)) || (input.prompt !== undefined && typeof input.prompt !== "string")) throw new LoopError("SCHEMA_INVALID", "Invalid knowledge request fields.");
  if (!Array.isArray(input.loop_ids) || input.loop_ids.length === 0) throw new LoopError("SCHEMA_INVALID", "Knowledge request requires completed source Loop IDs.");
  const ids = input.loop_ids.map(parseLoopId);
  const observations = await collectKnowledgeSources({ workspace, loopIds: ids });
  for (const id of ids) if (!(await proposalPermission(workspace, id, input.prompt ?? "")).authorized) throw new LoopError("AUTHORIZATION_REQUIRED", "Knowledge proposal writing requires a user request or an existing scoped grant.");
  const review = input.review ?? defaultProposalReview();
  return buildProposal({ workspace, observations, proposal_type: input.proposal_type ?? "PROJECT_KNOWLEDGE", content: input.content,
    ...review, counterexamples: input.content.counterexamples, ...(input.markdown_language === undefined ? {} : { markdown_language: input.markdown_language }) });
}

async function transitionProposalLocked(input: ProposalTransition): Promise<KnowledgeProposal> {
  if (input.to === "APPLIED") {
    throw new LoopError(
      "INVALID_TRANSITION",
      "APPLIED requires markProposalApplied with a completed implementation Loop.",
      { proposal_id: input.proposalId },
    );
  }
  const current = await readProposal(input.workspace, input.proposalId);
  if (input.to === "APPROVED" && [input.review.privacy_review, input.review.safety_impact, input.review.expected_benefit].some((value) => /NOT_ASSESSED|pending|unknown|unreviewed/iu.test(value))) {
    throw new LoopError("INVALID_TRANSITION", "Unassessed v2 proposals cannot be approved.");
  }
  const allowed = TRANSITIONS[current.status];
  if (!allowed.includes(input.to)) {
    throw new LoopError("INVALID_TRANSITION", "Knowledge proposal transition is not allowed.", {
      proposal_id: input.proposalId,
      from: current.status,
      to: input.to,
    });
  }

  const content: Omit<KnowledgeProposal, "digest"> = {
    schema_version: current.schema_version,
    proposal_id: current.proposal_id,
    proposal_type: current.proposal_type,
    status: input.to,
    markdown_language: current.markdown_language,
    source_loop_ids: current.source_loop_ids,
    source_handoff_digests: current.source_handoff_digests,
    observation_count: current.observation_count,
    explicit_user_correction: input.review.explicit_user_correction ?? current.explicit_user_correction,
    correction_provenance: uniqueSorted(input.review.correction_provenance ?? current.correction_provenance),
    counterexamples: uniqueSorted(input.review.counterexamples ?? current.counterexamples),
    privacy_review: input.review.privacy_review,
    expected_benefit: input.review.expected_benefit,
    safety_impact: input.review.safety_impact,
    offline_evaluation: uniqueSorted(input.review.offline_evaluation),
    canary: uniqueSorted(input.review.canary),
    rollback: uniqueSorted(input.review.rollback),
    review_date: input.review.review_date,
    implementation_loop_id: current.implementation_loop_id,
    content: current.content, deduplication_key: current.deduplication_key,
  };
  const proposal = withDigest(content);
  await writeProposalArtifacts(input.workspace, proposal, input.fault);
  return proposal;
}

/**
 * Citation check (substring, not a structured field): the proposal_id must appear in the
 * implementation Loop Handoff residual_risks or in loop.md. Absence rejects APPLIED.
 * Caller must already bind handoff.digest to the completed ledger snapshot.
 */
async function assertCitesProposal(
  workspace: string,
  loopId: LoopId,
  proposalId: string,
  handoff: FinalHandoff,
): Promise<void> {
  const layout = resolveLayout(workspace, loopId);
  const residual = handoff.residual_risks.join("\n");
  let markdown = "";
  try {
    markdown = await readFile(layout.loopMarkdown, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!residual.includes(proposalId) && !markdown.includes(proposalId)) {
    throw new LoopError(
      "INVALID_TRANSITION",
      "APPLIED requires a completed implementation Loop whose contract cites the proposal.",
      { loop_id: loopId, proposal_id: proposalId },
    );
  }
}

async function markProposalAppliedLocked(input: AppliedInput): Promise<KnowledgeProposal> {
  const proposal = await readProposal(input.workspace, input.proposalId);
  const implementationLoopId = parseLoopId(input.implementationLoopId);
  const layout = resolveLayout(input.workspace, implementationLoopId);
  const { snapshot, transactions } = await readCommittedLedger(layout);
  if (snapshot.task_kind !== "IMPLEMENT" || snapshot.phase !== "HANDOFF_READY" || snapshot.status !== "COMPLETE") {
    throw new LoopError(
      "INVALID_TRANSITION",
      "APPLIED requires a completed implementation Loop (HANDOFF_READY + COMPLETE).",
      { implementation_loop_id: implementationLoopId, phase: snapshot.phase, status: snapshot.status },
    );
  }
  // Mirror collectKnowledgeSources: bind immutable Handoff to the completed ledger digest first.
  const handoff = await readCompletedSource(input.workspace, implementationLoopId);
  if (handoff.schema_version !== 1 || snapshot.handoff_digest === null) {
    throw new LoopError(
      "INVALID_TRANSITION",
      "APPLIED requires a completed implementation Loop Handoff that cites the proposal.",
      { loop_id: implementationLoopId, proposal_id: proposal.proposal_id },
    );
  }
  if (handoff.digest !== snapshot.handoff_digest) {
    throw new LoopError("STALE_HANDOFF", "Loop Handoff digest drifted from the completed snapshot.", {
      loop_id: implementationLoopId,
    });
  }
  const h1 = transactions.filter(item => item.kind === "HARNESS").map(item => item.artifact as H1Harness)
    .find(item => item.kind === "H1" && item.digest === handoff.h1_digest);
  if (!h1 || verifyDigest(validateSchema<H1Harness>("harness", h1)).digest !== handoff.h1_digest) throw new LoopError("HARNESS_REQUIRED", "APPLIED requires the implementation's committed H1.");
  let finalReview = false;
  for (const gate of await readdir(join(layout.loopRoot, "review-rounds"), { withFileTypes: true })) {
    if (!gate.isDirectory()) continue;
    for (const round of await readReviewRounds(input.workspace, implementationLoopId, gate.name)) {
      if (round.gate === "FINAL_INTEGRATED" && round.subject.kind === "DIFF" && evaluateReviewRound(round).kind === "PASS"
          && round.subject.harnessDigest === h1.digest && round.subject.waveInputDigest === h1.wave_input_digest
          && round.subject.sourceDigest === handoff.reviewed_tree_digest && round.subject.evidenceManifestDigest === handoff.evidence_manifest_digest) finalReview = true;
    }
  }
  if (!finalReview) throw new LoopError("HARNESS_REQUIRED", "APPLIED requires a passed final integrated review for the implementation Handoff.");
  if (proposal.status !== "APPROVED") {
    throw new LoopError(
      "INVALID_TRANSITION",
      "Only an APPROVED Knowledge proposal can be marked APPLIED after a separate implementation Loop.",
      { proposal_id: input.proposalId, status: proposal.status },
    );
  }
  if (proposal.source_loop_ids.includes(implementationLoopId)) {
    throw new LoopError(
      "INVALID_TRANSITION",
      "APPLIED requires a separate completed implementation Loop that cites the proposal.",
      { proposal_id: input.proposalId, implementation_loop_id: implementationLoopId },
    );
  }
  await assertCitesProposal(input.workspace, implementationLoopId, proposal.proposal_id, handoff);

  const content: Omit<KnowledgeProposal, "digest"> = {
    schema_version: proposal.schema_version,
    proposal_id: proposal.proposal_id,
    proposal_type: proposal.proposal_type,
    status: "APPLIED",
    markdown_language: proposal.markdown_language,
    source_loop_ids: proposal.source_loop_ids,
    source_handoff_digests: proposal.source_handoff_digests,
    observation_count: proposal.observation_count,
    explicit_user_correction: proposal.explicit_user_correction,
    correction_provenance: proposal.correction_provenance,
    counterexamples: proposal.counterexamples,
    privacy_review: proposal.privacy_review,
    expected_benefit: proposal.expected_benefit,
    safety_impact: proposal.safety_impact,
    offline_evaluation: proposal.offline_evaluation,
    canary: proposal.canary,
    rollback: proposal.rollback,
    review_date: proposal.review_date,
    implementation_loop_id: implementationLoopId,
    content: proposal.content, deduplication_key: proposal.deduplication_key,
  };
  const applied = withDigest(content);
  await writeProposalArtifacts(input.workspace, applied);
  return applied;
}

/** Default English review fields for CLI propose (machine contract stays English-only). */
export function defaultProposalReview(): ProposalReview {
  return {
    privacy_review: "NOT_ASSESSED",
    expected_benefit: "NOT_ASSESSED",
    safety_impact: "NOT_ASSESSED",
    offline_evaluation: [],
    canary: [],
    rollback: [],
    review_date: new Date().toISOString().slice(0, 10),
    counterexamples: [],
  };
}

async function mutateProposal<T>(workspace: string, id: string, operation: () => Promise<T>): Promise<T> {
  parseLoopId(id);
  // Validate existence before lock acquisition: a missing read must not create a store.
  await assertDedicatedPath(workspace, proposalJsonPath(workspace, id));
  await assertDedicatedPath(workspace, proposalMarkdownPath(workspace, id));
  await readFile(proposalJsonPath(workspace, id));
  const lock = await acquireLock({ target: join(resolveLayout(workspace).knowledgeProposalsRoot, id), ownerId: "knowledge-proposal", ttlMs: 60_000 });
  try { return await lock.runExclusive(operation); } finally { await lock.release(); }
}
export async function transitionProposal(input: ProposalTransition): Promise<KnowledgeProposal> {
  // Acquire before reading the JSON/Markdown pair: another writer may be between its two writes.
  return withProjectAuthorityFence(input.workspace, async () => {
    const proposal = await readProposal(input.workspace, input.proposalId);
    const id = proposal.source_loop_ids[0];
    if (!id) throw new LoopError("AUTHORIZATION_REQUIRED", "Proposal must bind authority to a source Loop.");
    await checkAuthority(input.workspace, id, { capability: "proposal", closeout: true });
    return mutateProposal(input.workspace, input.proposalId, () => transitionProposalLocked(input));
  });
}
export async function markProposalApplied(input: AppliedInput): Promise<KnowledgeProposal> {
  return withAuthorityCommit(input.workspace, parseLoopId(input.implementationLoopId), { capability: "proposal", implementation: true, closeout: true }, () => mutateProposal(input.workspace, input.proposalId, () => markProposalAppliedLocked(input)));
}
