import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ActivationContext, ActivationResolution } from "../contracts/activation.js";
import { readActivationRequest, requestIntent, resolveActivation } from "../core/activation.js";

class UsageError extends Error {
  constructor(message: string, readonly details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "UsageError";
  }
}

const USAGE_EXIT_CODE = 2;
const UNKNOWN_EXIT_CODE = 1;

const PLUGIN_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const DEFAULT_POLICY_PATH = [PLUGIN_ROOT, resolve(PLUGIN_ROOT, "..")].map((root) => resolve(root, "assets", "router", "trigger-policy.json")).find(existsSync) ?? resolve(PLUGIN_ROOT, "assets", "router", "trigger-policy.json");

type SkillName = "loop-engineering";
type PhysicalAction = "forbidden" | "requires_authorization";

export interface TriggerInput {
  prompt: string;
  policyPath?: string;
  workspace?: string;
  loopId?: string;
  context?: ActivationContext;
}

export interface TriggerDecision {
  match: "exact" | "implicit" | "none";
  skill: SkillName | null;
  decision: string;
  persistence: "persistent" | "session-only" | "none" | "readiness-only" | "proposal-only" | "response-only";
  authority:
    | "read-only"
    | "repository-write"
    | "readiness-only"
    | "readiness_or_authorized"
    | "proposal-only"
    | "blocked";
  physical_action: PhysicalAction;
}

interface TriggerPolicy {
  exact: Readonly<Record<string, string>>;
  implicit: Readonly<Record<string, string>>;
  signals: Readonly<Record<string, readonly string[]>>;
  external_patterns: readonly { name: string; regex: string }[];
}

async function loadPolicy(path: string): Promise<TriggerPolicy> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new UsageError("Unable to load trigger policy.", {
      path,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError("Trigger policy must be an object.", { path });
  }
  const record = raw as Record<string, unknown>;
  if (record.exact === undefined || record.implicit === undefined) {
    throw new UsageError("Trigger policy requires exact and implicit maps.", { path });
  }
  const signals = (record.signals ?? {}) as Record<string, readonly string[]>;
  const externalPatterns = Array.isArray(record.external_patterns)
    ? record.external_patterns as { name: string; regex: string }[]
    : [];
  return {
    exact: record.exact as Readonly<Record<string, string>>,
    implicit: record.implicit as Readonly<Record<string, string>>,
    signals,
    external_patterns: externalPatterns,
  };
}

function normalize(prompt: string): string {
  return prompt.toLowerCase().replace(/\s+/gu, " ").trim();
}

function hits(text: string, phrases: readonly string[] | undefined): string[] {
  if (phrases === undefined) return [];
  return phrases.filter((phrase) => text.includes(phrase.toLowerCase())).sort();
}

function patternHits(text: string, patterns: readonly { name: string; regex: string }[]): string[] {
  const matched: string[] = [];
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern.regex, "iu").test(text)) {
        matched.push(`pattern:${pattern.name}`);
      }
    } catch {
      // Ignore invalid patterns; policy validation belongs to packaging gates.
    }
  }
  return matched.sort();
}

function hasExternal(text: string, policy: TriggerPolicy): boolean {
  const signalHits = hits(text, policy.signals.external);
  const patterns = patternHits(text, policy.external_patterns);
  return signalHits.length > 0 || patterns.length > 0;
}

export type ContextualTriggerDecision = TriggerDecision & Omit<ActivationResolution, "persistent" | "loop_id"> & { resolved_loop_id: string | null };

export async function classifyTrigger(input: TriggerInput): Promise<ContextualTriggerDecision> {
  if (!input.prompt.trim()) throw new UsageError("Prompt must not be empty.");
  const policy = await loadPolicy(input.policyPath ?? DEFAULT_POLICY_PATH);
  const activation = await resolveActivation(input.workspace, {
    prompt: input.prompt, ...(input.loopId === undefined ? {} : { loop_id: input.loopId }),
    ...(input.context === undefined ? {} : { context: input.context }),
  });
  const intent = requestIntent(input.prompt);
  const text = normalize(intent.text);
  const external = hasExternal(text, policy);
  let base: TriggerDecision = { match: "none", skill: null, decision: "UNKNOWN", persistence: "none", authority: "read-only", physical_action: "forbidden" };
  const route = (decision: string, persistence: TriggerDecision["persistence"], authority: TriggerDecision["authority"], physical_action: PhysicalAction = "forbidden"): TriggerDecision => ({
    match: intent.exact ? "exact" : "implicit", skill: "loop-engineering", decision, persistence, authority, physical_action,
  });
  if (intent.legacy) {
    base = { ...base, decision: "MIGRATION_REQUIRED" };
  } else if (intent.help) {
    base = route("HELP", "none", "read-only");
  } else if (intent.allFilesDenied) {
    base = route("SESSION_ONLY_READ_ONLY_REVIEW", "session-only", "read-only");
  } else if (activation.needs_clarification) {
    base = route("CLARIFY_LOOP", "none", "read-only");
  } else if (intent.externalOperation) {
    base = route("READINESS_ONLY", "readiness-only", external ? "blocked" : "readiness-only", external ? "requires_authorization" : "forbidden");
  } else if (intent.readOnly) {
    const decision = activation.operation === "STATUS" ? "READ_ONLY_STATUS" : activation.operation === "PLAN" ? "SESSION_ONLY_PLAN" : activation.operation === "WATCH" ? "READ_ONLY_WATCH" : activation.operation === "KNOWLEDGE" ? "RESPONSE_ONLY" : "SESSION_ONLY_READ_ONLY_REVIEW";
    base = route(decision, "session-only", "read-only");
  } else if (activation.persistent) {
    base = route("PERSISTENT_LOOP", "persistent", activation.capabilities.source_write ? "repository-write" : "read-only", external ? "requires_authorization" : "forbidden");
  } else if (activation.operation === "IMPLEMENT") {
    base = route("SESSION_ONLY_LOOP", "session-only", "repository-write", external ? "requires_authorization" : "forbidden");
  } else if (intent.denied) {
    base = route("SESSION_ONLY_READ_ONLY_REVIEW", "session-only", "read-only");
  } else if (activation.operation === "PROPOSE" && activation.proposal_authorized) {
    base = route("PROPOSAL_ONLY_EVOLUTION", "proposal-only", "proposal-only");
  } else if (activation.task_kind === "REVIEW" && (intent.exact || !/^\s*\$/u.test(intent.text)) && !intent.externalOperation && /review|audit|审查|审阅/iu.test(intent.body)) {
    base = route("SESSION_ONLY_READ_ONLY_REVIEW", "session-only", "read-only");
  } else if (activation.task_kind === "PLAN" && (intent.exact || !/^\s*\$/u.test(intent.text)) && !intent.externalOperation) {
    base = route("SESSION_ONLY_PLAN", "session-only", "read-only");
  } else if (/^\s*\$/u.test(intent.text)) {
    // Unknown command names never become implicit authorization aliases.
  } else if (external) {
    base = route("READINESS_ONLY", "readiness-only", "blocked", "requires_authorization");
  } else if (hits(text, policy.signals.status).length) {
    base = route("READ_ONLY_STATUS", "session-only", "read-only");
  } else if (hits(text, policy.signals.knowledge).length) {
    base = route("RESPONSE_ONLY", "response-only", "read-only");
  } else if (hits(text, policy.signals.release).length) {
    base = route("READINESS_ONLY", "readiness-only", "readiness-only");
  } else if (hits(text, policy.signals.review).length) {
    base = route("SESSION_ONLY_READ_ONLY_REVIEW", "session-only", "read-only");
  } else if (hits(text, policy.signals.complex_implementation).length) {
    base = route("SESSION_ONLY_LOOP", "session-only", "repository-write");
  }
  const { persistent: _persistent, loop_id, ...context } = activation;
  return { ...base, ...context, resolved_loop_id: loop_id };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseArguments(argv: readonly string[]): { command: string; options: Record<string, string> } {
  if (argv.length === 0) throw new UsageError("A subcommand is required.");
  const [command, ...rest] = argv;
  if (command !== "classify") {
    throw new UsageError("Unknown subcommand.", { command });
  }
  const options: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (!token.startsWith("--")) {
      throw new UsageError("Positional arguments are not supported.", { token });
    }
    const key = token.slice(2);
    if (!["prompt", "policy", "workspace", "loop-id", "context"].includes(key)) {
      throw new UsageError("Unknown option.", { command, option: key });
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError("Option requires a value.", { option: key });
    }
    options[key] = value;
    index += 1;
  }
  return { command, options };
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseArguments(argv);
    let prompt = parsed.options.prompt;
    if (prompt === undefined) {
      prompt = await readStdin();
    }
    const input: TriggerInput = { prompt };
    if (parsed.options.policy !== undefined) {
      input.policyPath = parsed.options.policy;
    }
    if (parsed.options.workspace !== undefined) input.workspace = parsed.options.workspace;
    if (parsed.options["loop-id"] !== undefined) input.loopId = parsed.options["loop-id"];
    if (parsed.options.context !== undefined) {
      const contextual = await readActivationRequest(parsed.options.context);
      if (contextual.prompt !== prompt) throw new UsageError("Context request must preserve the original prompt.");
      if (contextual.context !== undefined) input.context = contextual.context;
      if (contextual.loop_id !== undefined && input.loopId === undefined) input.loopId = contextual.loop_id;
    }
    const output = await classifyTrigger(input);
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${JSON.stringify({
        error: { code: "USAGE", message: error.message, details: error.details },
      })}\n`);
      return USAGE_EXIT_CODE;
    }
    process.stderr.write(`${JSON.stringify({
      error: {
        code: "UNEXPECTED",
        message: error instanceof Error ? error.message : String(error),
        details: {},
      },
    })}\n`);
    return UNKNOWN_EXIT_CODE;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
