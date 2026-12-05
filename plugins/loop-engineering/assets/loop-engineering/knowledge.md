# Project knowledge protocol — 0.6.1

The `knowledge` mode of the single `$loop-engineering` Skill queries project-local advisory memory. Explicit authorized IMPLEMENT, PLAN and REVIEW tasks normally grant proposals and independently reviewed project-memory adoption unless restricted. Only IMPLEMENT can grant source writes and scoped implementation plan revision. Semantic discovery or a knowledge query alone grants none of these writes. Authorization requires v3; project policy and proposals require v2; old versions are rejected with migration guidance, not upgraded through compatibility code. Existing evidence and the baseline backup remain intact.

All commands below use `node PLUGIN/dist/cli/knowledgectl.js`. Resolve `PLUGIN` from the loaded Skill. JSON request keys are the current contract keys; do not infer camel-case aliases. Source content and receipts must be real, not illustrative placeholders copied into a passing result.

## 1. Produce a proposal from completed, verified work

Before the final response, recap completed work through `loopctl.js closeout`. Useful real lessons can generate schema-v2 proposals under the scoped grant. No lesson means no fabricated proposal. A committed PAUSED/BLOCKED checkpoint can support recap and observations but not accepted conclusions from incomplete work. Closeout failure leaves pending work without invalidating an immutable Handoff.

A checkpoint may originate in ANALYZING and retain Chinese reason/context. Its artifact and PAUSED/BLOCKED state share one ledger commit; public files are rebuildable projections. Recap reads that committed boundary, including FAIL and OBSERVATION evidence, verified completed work items and analysis context. It must not substitute later state, drop failed checks or infer missing legacy fields. Protocol v2 VERIFY adjudicates the exact original FIND candidates: SUPPORTED and REFUTED both complete a decision, while INSUFFICIENT blocks required work. OPEN HIGH defects can remain unresolved; ADJUDICATED is not an implementation or repair claim.

For a separately authorized explicit proposal:

```text
knowledgectl.js propose --workspace REPO --loop-id ID --request PROPOSAL.json
```

`PROPOSAL.json` includes the actual original `prompt` and `content`: `lesson`, `context`, `applicability`, `counterexamples`, `suggested_change`, and `evidence_refs`. References identify completed HANDOFF or registered EVIDENCE with exact Loop/ID/digest. The controller verifies source Handoff, evidence bytes and permission. Optional review/type/language fields must follow `src/core/knowledge.ts` and `schemas/knowledge-proposal.schema.json`. Unknown or NOT_ASSESSED reviews cannot be treated as completed approval. A rejected, superseded or revision-requested proposal cannot become accepted memory through an adoption shortcut.

Proposals live under `.ai-loop/knowledge/proposals/`. Authoring a proposal, reviewing it, adopting it and implementing its suggestion are separate operations.

## 2. Freeze a candidate against source and knowledge versions

```text
knowledgectl.js candidate --workspace REPO --request CANDIDATE.json
```

Request shape:

```json
{
  "authority_loop_id":"loop-example",
  "proposal_id":"proposal-example",
  "author_actors":["implementation-author"],
  "author_session_ids":["implementation-session"],
  "risk_class":"MEDIUM",
  "category":"CAUTION",
  "topic_key":"recorder.evidence-reuse",
  "scope":{
    "path_prefixes":["src/recorder"],
    "task_tags":["recording"],
    "environment_tags":["SOURCE_STATIC"]
  },
  "dependencies":[{"path":"src/recorder/config.ts","digest":"<actual file SHA-256>"}],
  "operation":"ADOPT",
  "target_entry_ids":[],
  "review_round":1
}
```

Replace all IDs, scope and digests with current facts. The controller captures repository/authorization/policy, proposal-content digest, completed source Handoffs, current knowledge-version digest and real content. It returns an immutable candidate digest. Dependencies and scope use normalized project-relative paths outside `.ai-loop`, `.git` and `.codex`; symlink escapes are rejected. `review_round` is 1 or 2 within a stable knowledge lineage. The controller preserves the lineage budget across candidate digests and reviewer sessions; neither changing a session nor generating a new candidate can reset it or turn a failed immutable receipt into approval.

Categories are FACT, PROCEDURE and CAUTION. ADOPT has no target entries; CORRECT, MERGE and REVOKE name explicit targets. MERGE requires at least two. HIGH-risk executable PROCEDURE candidates are blocked from automatic project-memory adoption. Risk cannot downgrade the project policy. Scope, task/environment tags and dependency hashes express applicability, not execution permission.

## 3. Obtain independent reviews and preserve raw receipts

Required roles are EVIDENCE_DOMAIN and CONFLICT_COUNTEREXAMPLE. HIGH risk adds SAFETY_ENVIRONMENT. Actors and review sessions must be distinct and independent of candidate author actors/sessions. A second round keeps each previously assigned reviewer actor and uses a fresh independent session; it cannot remove original author identities or reduce the review risk.

Each `KnowledgeReviewInput` in `src/contracts/project-knowledge.ts` contains:

```text
role, reviewer_actor, review_session_id,
verdict: PASS | REVISE | REJECT, rationale,
attestations: {
  evidence_verified, scope_appropriate, advisory_only,
  no_authority_expansion, counterexamples_considered,
  privacy_verified, risk_assessed
},
findings: [{ severity: INFO | WARNING | BLOCKER,
             status: OPEN | RESOLVED, description }],
receipt: { path, digest, session_id }
```

The independent raw JSON receipt is the submitted response **without `receipt`**, plus `candidate_digest` and `knowledge_version` from the exact candidate. Its `review_session_id` must match `receipt.session_id`. The independent session must produce this content; a coordinator-authored summary cannot stand in for the original response. Preserve the raw bytes, compute SHA-256, and stage them at a dedicated guarded path inside the project for the controller to read. The independent reviewer itself remains source read-only; the authorized coordinator stages/copies output.

```text
knowledgectl.js record-review --workspace REPO --candidate-digest CANDIDATE_DIGEST --request REVIEW.json
```

The controller checks raw-byte hash, parsed response equality, candidate/knowledge-version binding and independence, then copies raw bytes into `.ai-loop/knowledge/review-receipts/`. Each recorded review is immutable and digest-addressed. REVISE/REJECT cannot be overwritten with PASS. A revised candidate needs its own current version and fresh independent responses within the same lineage's remaining round. A stable lineage permits at most two rounds in total, not two rounds per candidate or session. After an unresolved second round, keep adoption blocked and report the non-convergent result; do not mint a new candidate, session or nominal lineage to retry the same lesson as round one.

Passing requires all required roles with PASS, all seven attestations true, and no OPEN BLOCKER. A successful CLI/model process, empty findings array or prose approval alone is insufficient. Privacy and risk assessment are explicit facts, not default true values.

## 4. Adopt through a guarded project manifest

```text
knowledgectl.js adopt --workspace REPO --request ADOPT.json
```

```json
{
  "candidate_digest":"<returned candidate digest>",
  "review_digests":["<evidence-domain review digest>","<conflict-counterexample review digest>"]
}
```

HIGH risk also supplies the safety/environment review digest. Optional `prompt` can convey the actual current user instruction; it cannot invent a grant. The controller rechecks authority, repository/source/content/dependency digests, risk, every copied receipt and all review conditions under a commit lock. The knowledge version must still match; a conflicting accepted entry with overlapping topic/scope requires an explicit reviewed correction or merge, not implicit replacement.

A successful adoption writes an immutable entry and updates `.ai-loop/knowledge/state/manifest.json`. Entry state ACCEPTED is distinct from proposal APPROVED. Review digests, source provenance, candidate and version remain inspectable. Retrying an identical accepted candidate can reuse the committed entry; changed review inputs or a different knowledge version cannot silently overwrite it. Interrupted adoption remains pending and must be reconciled with current authority and intact artifacts.

CORRECT/MERGE supersede explicitly named entries; REVOKE names the entries to revoke. These operations use the same candidate/review/adopt path and preserve historical artifacts. They do not delete sealed sources or mutate production files.

## 5. Retrieve before planning

```text
knowledgectl.js retrieve --workspace REPO --request QUERY.json
```

```json
{"paths":["src/recorder/config.ts"],"task_tags":["recording"],"environment_tags":["SOURCE_STATIC"],"limit":20}
```

The request accepts only `paths`, `task_tags`, `environment_tags` and `limit` (1–100). Supply actual task filters: omitted paths/tags are not proof of applicability to restricted knowledge. Returned entries include the accepted entry and candidate with content/provenance. `skipped` explains stale, revoked, superseded, damaged or conflicting records; `knowledge_version` identifies the observed manifest. Missing or corrupt inputs do not become trusted memory. Retrieval creates no proposals or adoption records and must not expand task authority.

## 6. Keep approval, adoption and implementation distinct

- **APPROVED:** proposal review state; does not itself prove accepted project memory.
- **Accepted memory:** independent candidate reviews admitted through the manifest; advisory only.
- **APPLIED:** an engineering suggestion implemented and verified by a separate authorized completed IMPLEMENT Loop with committed H1 and a passed FINAL_INTEGRATED review. A completed PLAN/REVIEW report cannot satisfy this condition.

Use `knowledgectl.js mark-applied --workspace REPO --proposal-id ID --implementation-loop-id IMPLEMENTATION_ID` only when that new completed implementation supplies the required proof. Adoption alone never marks code changes APPLIED. Any implementation requires its own scoped planning, H1, evidence, batch reviews and final review.

Knowledge remains local to this project. No global/external knowledge-base sync occurs, and adoption never edits code, AGENTS, Skills, policies, agent configuration or global Codex memories. There is no host SessionEnd hook; recap/proposals/reviews/adoption are coordinated before the final reply and can remain pending after a crash. Report pending states, remaining gates and recovery entry honestly rather than manufacturing approval to finish a turn.
