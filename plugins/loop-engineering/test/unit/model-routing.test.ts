import assert from "node:assert/strict";
import test from "node:test";
import { routeAgent } from "../../src/core/model-routing.js";

test("ordinary roles use Sol high without inheriting the parent model", () => {
  for (const role of ["worker", "reviewer", "explorer", "robot-data-algorithm"]) {
    const route = routeAgent({ role, risk: "MEDIUM", difficulty: "ordinary" });
    assert.equal(route.model, "gpt-6.1-sol");
    assert.equal(route.model_reasoning_effort, "high");
    assert.equal(route.fork_turns, "none");
    assert.equal(route.fallback_allowed, false);
  }
});

test("difficulty, uncertainty, safety and conflicting evidence elevate to Astra", () => {
  for (const input of [
    { role: "reviewer", risk: "HIGH", difficulty: "ordinary" },
    { role: "worker", risk: "LOW", difficulty: "difficult" },
    { role: "reviewer" },
    { role: "safety-reviewer", risk: "LOW", difficulty: "ordinary" },
    { role: "environment-reviewer", risk: "LOW", difficulty: "ordinary" },
    { role: "reviewer", risk: "LOW", difficulty: "ordinary", evidenceConflict: true },
    { role: "worker", risk: "MEDIUM", difficulty: "ordinary", crossModule: true },
  ] as const) {
    const route = routeAgent(input);
    assert.equal(route.model, "gpt-6-astra");
    assert.equal(route.model_reasoning_effort, "high");
    assert.ok(route.reasons.length > 0);
  }
  assert.equal(routeAgent({ role: "reviewer", risk: "HIGH", difficulty: "difficult" }).agent_type, "pi-reviewer-difficult");
  assert.throws(() => routeAgent({ role: "unknown" }), /Unknown agent role/u);
});

test("model elevation preserves every semantic role and its source authority", () => {
  for (const role of ["explorer", "worker", "reviewer", "robot-brain-engineer", "biped-cerebellum-engineer", "robot-data-algorithm", "robot-data-collector"]) {
    const ordinary = routeAgent({ role, risk: "LOW", difficulty: "ordinary" });
    const difficult = routeAgent({ role, risk: "HIGH", difficulty: "difficult" });
    const unknown = routeAgent({ role });
    assert.equal(difficult.agent_type, `pi-${role}-difficult`);
    assert.equal(difficult.role, ordinary.role);
    assert.equal(difficult.sandbox, ordinary.sandbox);
    assert.equal(unknown.agent_type, difficult.agent_type);
    assert.equal(unknown.model, "gpt-6-astra");
    assert.equal(unknown.fallback_allowed, false);
  }
});
