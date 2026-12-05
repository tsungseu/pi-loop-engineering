import { LoopError } from "../contracts/domain.js";

export interface RoutingInput {
  role: string;
  risk?: "LOW" | "MEDIUM" | "HIGH";
  difficulty?: "ordinary" | "difficult" | "uncertain";
  crossModule?: boolean;
  evidenceConflict?: boolean;
}

export const ACTOR_ROLES = ["explorer", "worker", "reviewer", "safety-reviewer", "environment-reviewer", "robot-brain-engineer", "biped-cerebellum-engineer", "robot-data-algorithm", "robot-data-collector"] as const;

export function routeAgent(input: RoutingInput) {
  const role = input.role.replace(/^pi-/u, "");
  if (!(ACTOR_ROLES as readonly string[]).includes(role)) throw new LoopError("SCHEMA_INVALID", "Unknown agent role.", { role });
  if (input.risk !== undefined && !["LOW", "MEDIUM", "HIGH"].includes(input.risk)) throw new LoopError("SCHEMA_INVALID", "Invalid routing risk.");
  if (input.difficulty !== undefined && !["ordinary", "difficult", "uncertain"].includes(input.difficulty)) throw new LoopError("SCHEMA_INVALID", "Invalid task difficulty.");
  const reasons: string[] = [];
  if (input.risk === "HIGH") reasons.push("HIGH risk");
  if (["safety-reviewer", "environment-reviewer"].includes(role)) reasons.push("Safety or environment review");
  if (input.difficulty === "difficult") reasons.push("Difficult task");
  if (input.difficulty === undefined || input.difficulty === "uncertain" || input.risk === undefined) reasons.push("Uncertain difficulty or risk");
  if (input.crossModule) reasons.push("Cross-module reasoning");
  if (input.evidenceConflict) reasons.push("Conflicting evidence");
  const difficult = reasons.length > 0;
  const review = role.includes("reviewer");
  return {
    role,
    agent_type: difficult && !["safety-reviewer", "environment-reviewer"].includes(role)
      ? `pi-${role}-difficult` : `pi-${role}`,
    model: difficult ? "gpt-6-astra" as const : "gpt-6.1-sol" as const,
    model_reasoning_effort: "high" as const,
    fork_turns: "none" as const,
    sandbox: review || role === "explorer" ? "read-only" as const : "h1-write-set" as const,
    reasons: difficult ? reasons : ["Ordinary LOW or MEDIUM risk task"],
    fallback_allowed: false as const,
  };
}
