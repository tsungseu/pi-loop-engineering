import { spawn } from "node:child_process";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONTROL_EXCLUSIONS,
  SOURCE_INCLUSIONS,
  buildRuntimeManifest,
  buildSourceManifest,
} from "../core/manifests.js";

export const EXPECTED_SKILLS = ["loop-engineering"] as const;

export const EXPECTED_DIST_ENTRYPOINTS = [
  "dist/cli/loopctl.js",
  "dist/cli/agentctl.js",
  "dist/cli/knowledgectl.js",
  "dist/cli/codegraphctl.js",
  "dist/cli/triggerctl.js",
  "dist/cli/sync-agents.js",
  "dist/cli/validate-plugin.js",
] as const;

/** Removed terminal features must never leak into a rebuilt or installed package. */
export const REMOVED_TERMINAL_PATHS = [
  "src/cli/codex-loop.ts", "dist/cli/codex-loop.js", "dist/cli/codex-loop.js.map",
  "src/codex", "dist/codex", "src/tui", "dist/tui", "host", "docs/images",
  "tooling/install-codex-loop.mjs",
  ...["bootstrap", "control", "export", "view"].flatMap(name => [
    `src/core/native-${name}.ts`, `dist/core/native-${name}.js`, `dist/core/native-${name}.js.map`,
  ]),
  ...["control", "view"].flatMap(name => [
    `src/contracts/native-${name}.ts`, `dist/contracts/native-${name}.js`, `dist/contracts/native-${name}.js.map`,
  ]),
] as const;
export async function assertNoTerminalInterface(root: string): Promise<void> {
  for (const relativePath of REMOVED_TERMINAL_PATHS) {
    try { await access(join(root, relativePath)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    throw new Error(`Removed terminal interface artifact: ${relativePath}`);
  }
}

const OLD_SKILL_DIRS = ["init", "run", "review", "learn", "superworkflows"] as const;
const LICENSE_MARKERS = ["Copyright (c) 2026 Tsung Xu", "Dual-licensed: AGPL-3.0-only"] as const;
const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Patterns are assembled from parts so this file does not embed banned delivery tokens.
const FORBIDDEN_VOCABULARY: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "legacy run identifier field", pattern: new RegExp(String.raw`\b${"run"}_${"id"}\b`, "u") },
  { label: "legacy parent run identifier field", pattern: new RegExp(String.raw`\b${"parent"}_${"run"}_${"id"}\b`, "u") },
  { label: "legacy control-root run directory", pattern: new RegExp(String.raw`\.${"ai"}/${"runs"}\b`, "u") },
  { label: "legacy agent profile glob", pattern: new RegExp(String.raw`\b${"sw"}-\*`, "u") },
  { label: "legacy init command", pattern: new RegExp(String.raw`\$${"init"}\b`, "u") },
  { label: "legacy run command", pattern: new RegExp(String.raw`\$${"run"}\b`, "u") },
  { label: "legacy review command", pattern: new RegExp(String.raw`\$${"review"}\b`, "u") },
  { label: "legacy learn command", pattern: new RegExp(String.raw`\$${"learn"}\b`, "u") },
  { label: "legacy router command", pattern: new RegExp(String.raw`\$${"superworkflows"}\b`, "u") },
];

const SCAN_ROOTS = [
  "skills",
  "assets",
  "schemas",
  "src",
  "dist",
  ".codex-plugin",
] as const;

const DOCUMENTATION_ALLOWLIST = new Set([
  "README.md",
  "README.zh-CN.md",
  "CHANGELOG.md",
  "CHANGELOG.zh-CN.md",
  "SECURITY.md",
]);

export interface ValidationReport {
  pluginId: "loop-engineering";
  version: "0.8.1";
  skills: readonly ["loop-engineering"];
  runtimeLanguages: readonly ["JavaScript"];
  runtimeDependencies: readonly [];
  legacyRuntimeFiles: readonly [];
  schemaCount: number;
  markdownLanguages: readonly ["en-US", "zh-CN"];
  distMatchesSource: true;
}

export class ValidationError extends Error {
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "ValidationError";
    this.details = details;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function listDirectories(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

async function walkFiles(root: string, directory = root): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".test-dist") continue;
      files.push(...await walkFiles(root, absolute));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files.sort();
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function assertLicenseHeader(relativePath: string, text: string): void {
  for (const marker of LICENSE_MARKERS) {
    if (!text.includes(marker)) {
      throw new ValidationError("Missing license header.", { path: relativePath, marker });
    }
  }
}

async function assertMarkdownLinks(root: string, relativePath: string, text: string): Promise<void> {
  const linkPattern = new RegExp(String.raw`\[([^\]]*)\]\(([^)]+)\)`, "gu");
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(text)) !== null) {
    const target = match[2]!.trim();
    if (target === "" || target.startsWith("#") || /^[a-z]+:/iu.test(target)) continue;
    const [pathPart] = target.split("#");
    if (pathPart === undefined || pathPart === "") continue;
    const resolved = resolve(dirname(join(root, relativePath)), pathPart);
    if (!(await pathExists(resolved))) {
      throw new ValidationError("Broken Markdown link.", { path: relativePath, target });
    }
  }
}

async function checkDist(root: string): Promise<boolean> {
  const script = join(root, "tooling", "check-dist.mjs");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [script], { cwd: root, stdio: "inherit" });
    child.on("error", rejectPromise);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(new ValidationError("check:dist mismatch.", {
        code: signal === null ? code : signal,
      }));
    });
  });
  return true;
}

export { checkDist };

async function scanForbiddenVocabulary(root: string): Promise<void> {
  for (const scanRoot of SCAN_ROOTS) {
    const absoluteRoot = join(root, scanRoot);
    if (!(await pathExists(absoluteRoot))) continue;
    for (const file of await walkFiles(absoluteRoot)) {
      const relativePath = toPosix(relative(root, file));
      if (relativePath.endsWith(".map")) continue;
      if (!/\.(?:ts|js|json|md|toml|yaml|yml|mjs|cjs)$/iu.test(relativePath)) continue;
      const text = await readFile(file, "utf8");
      for (const rule of FORBIDDEN_VOCABULARY) {
        if (rule.pattern.test(text)) {
          throw new ValidationError(`Forbidden delivery vocabulary: ${rule.label}.`, {
            path: relativePath,
          });
        }
      }
    }
  }
}

async function assertNoLegacyControlFiles(root: string): Promise<void> {
  const candidates = [
    "scripts/pai_loop",
    "scripts/codegraphctl.py",
    "scripts/loopctl.py",
    "scripts/triggerctl.py",
    "scripts/sync_agents.py",
    "loopctl.sh",
    "scripts/loopctl.sh",
  ];
  for (const candidate of candidates) {
    if (await pathExists(join(root, candidate))) {
      throw new ValidationError("Legacy Python/Shell control file present.", { path: candidate });
    }
  }

  for (const file of await walkFiles(root)) {
    const relativePath = toPosix(relative(root, file));
    // Installation maintenance and the isolated Claude UI trial are not Loop
    // runtime entrypoints. Keep exact exceptions; legacy control files fail.
    if (["tooling/sync-native-agents.py"].includes(relativePath)) continue;
    if (relativePath.startsWith("node_modules/") || relativePath.startsWith(".test-dist/") || relativePath.startsWith("docs/")) {
      continue;
    }
    if (relativePath.endsWith(".py") || /(^|\/)[^/]+\.sh$/u.test(relativePath)) {
      throw new ValidationError("Python/Shell control file present.", { path: relativePath });
    }
  }
}

async function assertSourceMapsRelative(root: string): Promise<void> {
  const distRoot = join(root, "dist");
  if (!(await pathExists(distRoot))) {
    throw new ValidationError("Missing dist directory.");
  }
  for (const file of await walkFiles(distRoot)) {
    if (!file.endsWith(".js.map")) continue;
    const relativePath = toPosix(relative(root, file));
    const sourceMap = JSON.parse(await readFile(file, "utf8")) as {
      sourceRoot?: unknown;
      sources?: unknown;
    };
    const candidates = [
      sourceMap.sourceRoot,
      ...(Array.isArray(sourceMap.sources) ? sourceMap.sources : []),
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      if (
        isAbsolute(candidate)
        || /^[A-Za-z]:[\\/]/u.test(candidate)
        || /^\\\\/u.test(candidate)
        || /^file:\/\//iu.test(candidate)
      ) {
        throw new ValidationError("Source map contains absolute path.", {
          path: relativePath,
          candidate,
        });
      }
    }
  }
}

async function assertSchemaFixturesEnglish(root: string): Promise<void> {
  const schemaRoot = join(root, "schemas");
  for (const file of await walkFiles(schemaRoot)) {
    if (!file.endsWith(".json")) continue;
    const text = await readFile(file, "utf8");
    if (CJK_PATTERN.test(text)) {
      throw new ValidationError("Non-English plugin-generated Schema fixture.", {
        path: toPosix(relative(root, file)),
      });
    }
  }
}

export async function validatePlugin(root: string): Promise<ValidationReport> {
  const canonicalRoot = await realpath(resolve(root));
  const packageJson = JSON.parse(await readFile(join(canonicalRoot, "package.json"), "utf8")) as {
    name?: unknown;
    version?: unknown;
    engines?: { node?: unknown };
    dependencies?: unknown;
    scripts?: Record<string, unknown>;
  };
  const pluginJson = JSON.parse(
    await readFile(join(canonicalRoot, ".codex-plugin", "plugin.json"), "utf8"),
  ) as {
    name?: unknown;
    version?: unknown;
    description?: unknown;
    interface?: {
      displayName?: unknown;
      shortDescription?: unknown;
      defaultPrompt?: unknown;
    };
  };
  const compatibility = JSON.parse(
    await readFile(join(canonicalRoot, "compatibility.json"), "utf8"),
  ) as {
    plugin_version?: unknown;
    agent_namespace?: unknown;
    python?: unknown;
    runtime?: { language?: unknown; dependencies?: unknown };
    node?: { minimum?: unknown };
  };

  if (packageJson.name !== "loop-engineering" || pluginJson.name !== "loop-engineering") {
    throw new ValidationError("Plugin id must be loop-engineering.", {
      packageName: packageJson.name,
      pluginName: pluginJson.name,
    });
  }
  if (
    packageJson.version !== "0.8.1"
    || typeof pluginJson.version !== "string"
    || !/^0\.8\.1(?:\+codex\.[A-Za-z0-9.-]+)?$/u.test(pluginJson.version)
    || compatibility.plugin_version !== "0.8.1"
  ) {
    throw new ValidationError("Inconsistent versions.", {
      packageVersion: packageJson.version,
      pluginVersion: pluginJson.version,
      compatibilityVersion: compatibility.plugin_version,
    });
  }
  await assertNoTerminalInterface(root);
  if ("bin" in packageJson || "codex_terminal" in compatibility) {
    throw new ValidationError("Removed terminal entrypoint or capability remains.");
  }
  if (packageJson.engines?.node !== ">=22") {
    throw new ValidationError("Node engine must be >=22.", { engines: packageJson.engines });
  }
  if (compatibility.python !== undefined) {
    throw new ValidationError("compatibility.json must not declare a Python runtime.");
  }
  if (compatibility.agent_namespace !== "pi-") {
    throw new ValidationError("Agent namespace must be pi-.", {
      agent_namespace: compatibility.agent_namespace,
    });
  }
  if (compatibility.node?.minimum !== "22") {
    throw new ValidationError("compatibility.json node.minimum must be \"22\".", {
      node: compatibility.node,
    });
  }
  if (compatibility.runtime?.language !== "JavaScript") {
    throw new ValidationError("compatibility.json runtime.language must be JavaScript.", {
      runtime: compatibility.runtime,
    });
  }
  const runtimeDependencies = compatibility.runtime?.dependencies;
  if (!Array.isArray(runtimeDependencies) || runtimeDependencies.length !== 0) {
    throw new ValidationError("compatibility.json runtime.dependencies must be an empty array.", {
      dependencies: runtimeDependencies,
    });
  }
  if (pluginJson.interface?.displayName !== "Loop Engineering") {
    throw new ValidationError("Display name must be Loop Engineering.");
  }
  const expectedTagline = "From Prompt Engineering to Loop Engineering.";
  if (
    pluginJson.description !== expectedTagline
    || pluginJson.interface?.shortDescription !== expectedTagline
  ) {
    throw new ValidationError("Tagline must be From Prompt Engineering to Loop Engineering.", {
      description: pluginJson.description,
      shortDescription: pluginJson.interface?.shortDescription,
    });
  }
  const prompts = pluginJson.interface?.defaultPrompt;
  if (!Array.isArray(prompts) || prompts.length !== 1) {
    throw new ValidationError("plugin.json must declare exactly one command prompt.");
  }
  const promptText = prompts.map(String).join("\n");
  for (const skill of EXPECTED_SKILLS) {
    if (!promptText.includes(`$${skill}`)) {
      throw new ValidationError("plugin.json prompts must cover every public command.", { skill });
    }
  }

  if (packageJson.dependencies !== undefined && Object.keys(packageJson.dependencies as object).length > 0) {
    throw new ValidationError("npm runtime dependencies must be empty.", {
      dependencies: packageJson.dependencies,
    });
  }

  const skills = await listDirectories(join(canonicalRoot, "skills"));
  if (JSON.stringify(skills) !== JSON.stringify([...EXPECTED_SKILLS])) {
    throw new ValidationError("Exactly one public Skill is required.", { skills });
  }
  for (const old of OLD_SKILL_DIRS) {
    if (skills.includes(old)) {
      throw new ValidationError("Legacy Skill directory present.", { skill: old });
    }
  }
  if (skills.includes("superworkflows") || skills.includes("router")) {
    throw new ValidationError("Router Skill is not allowed.");
  }

  for (const skill of EXPECTED_SKILLS) {
    const skillMarkdown = await readFile(join(canonicalRoot, "skills", skill, "SKILL.md"), "utf8");
    const yaml = await readFile(join(canonicalRoot, "skills", skill, "agents", "openai.yaml"), "utf8");
    assertLicenseHeader(`skills/${skill}/SKILL.md`, skillMarkdown);
    assertLicenseHeader(`skills/${skill}/agents/openai.yaml`, yaml);
  }

  const agentRoot = join(canonicalRoot, "assets", "agents");
  const agentFiles = (await readdir(agentRoot)).filter((name) => name.endsWith(".toml")).sort();
  if (agentFiles.length === 0) {
    throw new ValidationError("No Agent profiles found.");
  }
  for (const file of agentFiles) {
    if (!file.startsWith("pi-")) {
      throw new ValidationError("Legacy or non-namespaced Agent profile present.", { file });
    }
    assertLicenseHeader(`assets/agents/${file}`, await readFile(join(agentRoot, file), "utf8"));
  }

  for (const relativePath of [
    "assets/loop-engineering/workflow.md",
    "assets/loop-engineering/review.md",
  ]) {
    assertLicenseHeader(relativePath, await readFile(join(canonicalRoot, relativePath), "utf8"));
  }

  const templates = (await readdir(join(canonicalRoot, "assets", "loop-engineering", "templates")))
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (JSON.stringify(templates) !== JSON.stringify(["LOOP.en-US.md", "LOOP.zh-CN.md"])) {
    throw new ValidationError("Only two LOOP Markdown templates are allowed.", { templates });
  }
  const knowledgeTemplates = (await readdir(join(canonicalRoot, "assets", "knowledge")))
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (JSON.stringify(knowledgeTemplates) !== JSON.stringify(["proposal.en-US.md", "proposal.zh-CN.md"])) {
    throw new ValidationError("Only two Knowledge Proposal templates are allowed.", {
      knowledgeTemplates,
    });
  }
  if (await pathExists(join(canonicalRoot, "assets", "loop-engineering", "project-profile.json"))) {
    throw new ValidationError("Legacy project-profile.json must be deleted.");
  }

  const schemas = (await readdir(join(canonicalRoot, "schemas")))
    .filter((name) => name.endsWith(".schema.json"))
    .sort();
  for (const required of ["loop-authorization", "harness", "handoff", "release", "knowledge-proposal", "analysis-find-output", "analysis-verify-output"]) {
    if (!schemas.includes(`${required}.schema.json`)) throw new ValidationError("Missing compatibility contract.", { required });
  }
  for (const stage of ["find", "verify"]) {
    const path = join(canonicalRoot, "assets", "loop-engineering", `analysis-${stage}-prompt.txt`);
    if (!(await stat(path).catch(() => null))?.isFile() || !(await readFile(path, "utf8")).trim()) {
      throw new ValidationError("Missing analysis protocol prompt.", { stage });
    }
  }
  for (const removed of ["src/cli/releasectl.ts", "src/core/release.ts", "dist/cli/releasectl.js", "dist/core/release.js", "assets/agents/pi-release-engineer.toml", "codex-agents/pi-release-engineer.toml", "codex-agents/pi-release-engineer-difficult.toml"]) {
    if (await pathExists(join(canonicalRoot, removed))) throw new ValidationError("Removed release execution artifact remains.", { removed });
  }
  await assertSchemaFixturesEnglish(canonicalRoot);

  await assertNoLegacyControlFiles(canonicalRoot);
  await scanForbiddenVocabulary(canonicalRoot);

  for (const entrypoint of EXPECTED_DIST_ENTRYPOINTS) {
    const info = await stat(join(canonicalRoot, entrypoint)).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new ValidationError("Missing dist entrypoint.", { entrypoint });
    }
  }
  await assertSourceMapsRelative(canonicalRoot);

  for (const doc of DOCUMENTATION_ALLOWLIST) {
    const text = await readFile(join(canonicalRoot, doc), "utf8");
    await assertMarkdownLinks(canonicalRoot, doc, text);
  }

  await stat(join(canonicalRoot, "package-lock.json"));
  const runtime = await buildRuntimeManifest(canonicalRoot);
  if (!runtime.entries.every((entry) => entry.path.startsWith("dist/"))) {
    throw new ValidationError("Runtime manifest must contain only dist/ entries.");
  }

  const distMatchesSource = await checkDist(canonicalRoot);
  if (distMatchesSource !== true) {
    throw new ValidationError("distMatchesSource must be true.");
  }

  return {
    pluginId: "loop-engineering",
    version: "0.8.1",
    skills: EXPECTED_SKILLS,
    runtimeLanguages: ["JavaScript"],
    runtimeDependencies: [],
    legacyRuntimeFiles: [],
    schemaCount: schemas.length,
    markdownLanguages: ["en-US", "zh-CN"],
    distMatchesSource: true,
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const root = argv[0] === undefined ? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..") : resolve(argv[0]);
    const report = await validatePlugin(root);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const details = error instanceof ValidationError ? error.details : {};
    process.stderr.write(`${JSON.stringify({ error: { code: "VALIDATION_FAILED", message, details } })}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
