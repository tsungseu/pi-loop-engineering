import { LoopError } from "../contracts/domain.js";
export const ACTOR_ROLES = ["explorer", "worker", "reviewer", "safety-reviewer", "environment-reviewer", "robot-brain-engineer", "biped-cerebellum-engineer", "robot-data-algorithm", "robot-data-collector"];
export function routeAgent(input) {
    const role = input.role.replace(/^pi-/u, "");
    if (!ACTOR_ROLES.includes(role))
        throw new LoopError("SCHEMA_INVALID", "Unknown agent role.", { role });
    if (input.risk !== undefined && !["LOW", "MEDIUM", "HIGH"].includes(input.risk))
        throw new LoopError("SCHEMA_INVALID", "Invalid routing risk.");
    if (input.difficulty !== undefined && !["ordinary", "difficult", "uncertain"].includes(input.difficulty))
        throw new LoopError("SCHEMA_INVALID", "Invalid task difficulty.");
    const reasons = [];
    if (input.risk === "HIGH")
        reasons.push("HIGH risk");
    if (["safety-reviewer", "environment-reviewer"].includes(role))
        reasons.push("Safety or environment review");
    if (input.difficulty === "difficult")
        reasons.push("Difficult task");
    if (input.difficulty === undefined || input.difficulty === "uncertain" || input.risk === undefined)
        reasons.push("Uncertain difficulty or risk");
    if (input.crossModule)
        reasons.push("Cross-module reasoning");
    if (input.evidenceConflict)
        reasons.push("Conflicting evidence");
    const difficult = reasons.length > 0;
    const review = role.includes("reviewer");
    return {
        role,
        agent_type: difficult && !["safety-reviewer", "environment-reviewer"].includes(role)
            ? `pi-${role}-difficult` : `pi-${role}`,
        model: difficult ? "gpt-6-astra" : "gpt-6.1-sol",
        model_reasoning_effort: "high",
        fork_turns: "none",
        sandbox: review || role === "explorer" ? "read-only" : "h1-write-set",
        reasons: difficult ? reasons : ["Ordinary LOW or MEDIUM risk task"],
        fallback_allowed: false,
    };
}
//# sourceMappingURL=model-routing.js.map