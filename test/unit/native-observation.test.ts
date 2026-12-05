import assert from "node:assert/strict";
import test from "node:test";
import { NativeSessionEventCollector, nativeAnalysisTokenUsage } from "../../src/cli/agentctl.js";

test("native JSONL parser frames split UTF-8, counts tool identities once and keeps requested model separate", () => {
  const collector = new NativeSessionEventCollector();
  const line = JSON.stringify({ type: "item.started", item: { id: "tool-1", type: "command_execution", command: "读取文件" } }) + "\n";
  const bytes = Buffer.from(line);
  const boundary = bytes.indexOf(Buffer.from("读取")) + 1;
  assert.deepEqual(collector.push(bytes.subarray(0, boundary)), []);
  const started = collector.push(bytes.subarray(boundary));
  assert.equal(started.length, 1); assert.equal(started[0]?.message, "读取文件");
  assert.deepEqual(collector.push(line), []);
  const completed = JSON.stringify({ type: "item.completed", item: { id: "tool-1", type: "command_execution", command: "读取文件" } }) + "\n";
  assert.equal(collector.push(completed)[0]?.toolStatus, "completed");
  assert.deepEqual(collector.push(completed), []);
  assert.equal(collector.backendModel, null);
  collector.push('{"type":"turn.started","model":"actual-backend"}\n');
  assert.equal(collector.backendModel, "actual-backend");
  const separateRun = new NativeSessionEventCollector(); assert.equal(separateRun.push(line).length, 1);
});

test("native usage is real input plus output, zero is measured and missing is null", () => {
  const collector = new NativeSessionEventCollector();
  assert.equal(collector.usage, null);
  assert.equal(collector.toolCounts, null);
  collector.push('{"type":"turn.completed","turn_id":"zero","usage":{"input_tokens":0,"output_tokens":0,"cached_input_tokens":0}}\n');
  assert.deepEqual(collector.toolCounts, { started: 0, completed: 0, total: 0 });
  assert.deepEqual(collector.usage, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0 });
  collector.push('{"type":"turn.completed","turn_id":"one","usage":{"input_tokens":12,"output_tokens":3,"cached_input_tokens":5}}\n');
  collector.push('{"type":"turn.completed","turn_id":"one","usage":{"input_tokens":12,"output_tokens":3,"cached_input_tokens":5}}\n');
  assert.deepEqual(collector.usage, { input_tokens: 12, output_tokens: 3, cached_input_tokens: 5, total_tokens: 15 });
  collector.push('{"type":"turn.completed","usage":{"input_tokens":2,"output_tokens":1}}'); collector.finish();
  assert.deepEqual(collector.usage, { input_tokens: 14, output_tokens: 4, cached_input_tokens: null, total_tokens: 18 });
  assert.equal(nativeAnalysisTokenUsage('{"type":"item.completed"}\n'), null);
  assert.deepEqual(nativeAnalysisTokenUsage('{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":0}}\n'), { input_tokens: 0, output_tokens: 0 });
});
