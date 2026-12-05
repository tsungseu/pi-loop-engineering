import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
test("one public Skill with consistent metadata and implicit discovery", async () => {
  const names = (await readdir(join(root, "skills"), { withFileTypes: true })).filter(x => x.isDirectory()).map(x => x.name);
  assert.deepEqual(names, ["loop-engineering"]);
  const skill = await readFile(join(root, "skills/loop-engineering/SKILL.md"), "utf8");
  const yaml = await readFile(join(root, "skills/loop-engineering/agents/openai.yaml"), "utf8");
  assert.match(skill, /^name: loop-engineering$/mu);
  assert.match(yaml, /display_name: "Loop Engineering"/u);
  assert.match(yaml, /allow_implicit_invocation: true/u);
  assert.match(yaml, /\$loop-engineering/u);
  assert.match(skill, /triggerctl\.js/u);
  for (const reference of ["workflow.md", "runtime.md", "review.md", "knowledge.md"]) await access(join(root, "assets/loop-engineering", reference));
});
test("only single entry is present in installed prompts and bindings", async () => {
  const manifest = JSON.parse(await readFile(join(root, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.interface.defaultPrompt.length, 1);
  assert.match(manifest.interface.defaultPrompt[0], /^\$loop-engineering /u);
  const binding = JSON.parse(await readFile(join(root, "assets/agents/skill-bindings.json"), "utf8"));
  assert.deepEqual(Object.keys(binding).sort(), ["loop-engineering", "schema_version"]);
  assert.ok(binding["loop-engineering"].length > 0);
  assert.ok(binding["loop-engineering"].every((name: string) => !name.includes("release")));
});
