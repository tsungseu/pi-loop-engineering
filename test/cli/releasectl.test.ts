import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { routeAgent } from "../../src/core/model-routing.js";
const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
test("release execution and roles removed; historical schemas retained", async () => {
  for (const file of ["src/core/release.ts", "src/cli/releasectl.ts", "dist/core/release.js", "dist/cli/releasectl.js", "codex-agents/pi-release-engineer.toml", "codex-agents/pi-release-engineer-difficult.toml"]) {
    await assert.rejects(access(resolve(root, file)), (e: NodeJS.ErrnoException) => e.code === "ENOENT");
  }
  for (const file of ["schemas/release.schema.json", "schemas/release-harness.schema.json", "schemas/action-envelope.schema.json"]) await access(resolve(root, file));
  assert.throws(() => routeAgent({ role: "release-engineer", risk: "LOW", difficulty: "ordinary" }), /Unknown agent role/u);
});
