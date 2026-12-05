import { fixtureGit } from "../helpers/real-evidence.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONTROL_EXCLUSIONS,
  buildRuntimeManifest,
  buildSourceManifest,
} from "../../src/core/manifests.js";
import { ValidationError, checkDist, validatePlugin } from "../../src/cli/validate-plugin.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const EXPECTED_TAGLINE = "From Prompt Engineering to Loop Engineering.";

const sourceOptions = {
  root,
  include: [] as const,
  exclusions: [...CONTROL_EXCLUSIONS],
  declaredArtifacts: [] as const,
};

async function writeEarlyValidationFixture(options: {
  description?: string;
  shortDescription?: string;
  nodeMinimum?: string;
  runtimeLanguage?: string;
  runtimeDependencies?: unknown;
}): Promise<string> {
  const fixture = await mkdtemp(join(tmpdir(), "pai-plugin-validation-"));
  await writeFile(
    join(fixture, "package.json"),
    `${JSON.stringify({
      name: "loop-engineering",
      version: "0.8.1",
      engines: { node: ">=22" },
    }, null, 2)}\n`,
  );
  await mkdir(join(fixture, ".codex-plugin"), { recursive: true });
  await writeFile(
    join(fixture, ".codex-plugin", "plugin.json"),
    `${JSON.stringify({
      name: "loop-engineering",
      version: "0.8.1",
      description: options.description ?? EXPECTED_TAGLINE,
      interface: {
        displayName: "Loop Engineering",
        shortDescription: options.shortDescription ?? EXPECTED_TAGLINE,
        defaultPrompt: ["$loop-engineering implement task"],
      },
    }, null, 2)}\n`,
  );
  await writeFile(
    join(fixture, "compatibility.json"),
    `${JSON.stringify({
      plugin_version: "0.8.1",
      node: { minimum: options.nodeMinimum ?? "22" },
      runtime: {
        language: options.runtimeLanguage ?? "JavaScript",
        dependencies: options.runtimeDependencies ?? [],
      },
      agent_namespace: "pi-",
    }, null, 2)}\n`,
  );
  return fixture;
}

test("plugin delivery is a Node-only single-command clean break", async () => {
  const report = await validatePlugin(root);
  assert.equal(report.pluginId, "loop-engineering");
  assert.equal(report.version, "0.8.1");
  assert.deepEqual(report.skills, ["loop-engineering"]);
  assert.deepEqual(report.runtimeLanguages, ["JavaScript"]);
  assert.deepEqual(report.runtimeDependencies, []);
  assert.deepEqual(report.legacyRuntimeFiles, []);
  assert.ok(report.schemaCount >= 20);
  assert.deepEqual(report.markdownLanguages, ["en-US", "zh-CN"]);
  assert.equal(report.distMatchesSource, true);
});

test("Source and Runtime manifests bind deterministic reviewed code", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "pi-package-source-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await fixtureGit(fixture);
  await copyFile(join(root, "package-lock.json"), join(fixture, "package-lock.json"));
  const source = await buildSourceManifest({ ...sourceOptions, root: fixture });
  const runtime = await buildRuntimeManifest(root);
  assert.ok(source.entries.some((entry) => entry.path === "package-lock.json"));
  assert.ok(runtime.entries.every((entry) => entry.path.startsWith("dist/")));
  assert.equal(await checkDist(root), true);
});

test("validator rejects when only one tagline field matches", async () => {
  const fixture = await writeEarlyValidationFixture({
    description: "Wrong tagline",
    shortDescription: EXPECTED_TAGLINE,
  });
  try {
    await assert.rejects(
      () => validatePlugin(fixture),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.match(error.message, /Tagline must be/);
        return true;
      },
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("validator rejects incompatible compatibility.json runtime gates", async () => {
  const fixture = await writeEarlyValidationFixture({
    nodeMinimum: "20",
    runtimeLanguage: "Python",
    runtimeDependencies: ["lodash"],
  });
  try {
    await assert.rejects(
      () => validatePlugin(fixture),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.match(error.message, /node\.minimum must be "22"/);
        return true;
      },
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});


test("delivery rejects stale terminal code and host adapters", async t => {
  const { assertNoTerminalInterface, REMOVED_TERMINAL_PATHS } = await import("../../src/cli/validate-plugin.js");
  const fixture = await mkdtemp(join(tmpdir(), "loop-terminal-removal-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await assertNoTerminalInterface(fixture);
  for (const path of REMOVED_TERMINAL_PATHS) {
    const target = join(fixture, path);
    await mkdir(target, { recursive: true });
    await assert.rejects(assertNoTerminalInterface(fixture), /Removed terminal interface artifact/);
    await rm(target, { recursive: true });
  }
});
