import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directories: string[] = [];
process.on("exit", () => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });
export function fixtureFile(value: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-request-fixture-")); directories.push(directory);
  const path = join(directory, "request.json"); writeFileSync(path, JSON.stringify(value)); return path;
}
export function withActivation(args: readonly string[]): readonly string[] {
  if (!["start", "resume", "child-loop"].includes(args[0] ?? "") || args.includes("--activation")) return args;
  const taskIndex = args.indexOf("--task");
  const task = taskIndex < 0 ? "the existing task" : args[taskIndex + 1];
  const prompt = args[0] === "resume" ? "Continue" : `$loop-engineering implement ${task}`;
  return [...args, "--activation", fixtureFile({ prompt })];
}
