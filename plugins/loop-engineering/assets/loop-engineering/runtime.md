# Executable workflow reference — 0.7.0

Resolve `PLUGIN` from the loaded `$loop-engineering` Skill path, not a hardcoded cache version. All executable examples refer to Node ESM entrypoints in `PLUGIN/dist/cli`. `REPO`, `ID` and request filenames are placeholders. Pass argv as separate arguments with `shell: false`; send original request text to classifier stdin, never interpolate it into shell quotes or substitutions. Prepare structured request files outside source observation unless a controller requires a guarded project-local receipt path.

## Activation and read-only modes

```text
triggerctl.js classify --workspace REPO
loopctl.js start --workspace REPO --task TASK --activation ACTIVATION.json
loopctl.js resume --workspace REPO --loop-id ID --activation ACTIVATION.json
loopctl.js status --workspace REPO --loop-id ID
loopctl.js watch --workspace REPO --loop-id ID
```

Invoke each line as `node PLUGIN/dist/cli/<entry> ...`. Classification reads the original text from stdin. For context, use `--context ACTIVATION.json`. A start activation can be `{"prompt":"$loop-engineering Implement controller diagnostics with acceptance checks"}`; the task must be nonempty. A continuation can include `context.loop_id`, `task_scope_digest` and `authorization_digest` from verified current records. Never fabricate earlier user messages or scope.

Explicit IMPLEMENT/PLAN/REVIEW starts persistent control state and scoped knowledge capabilities. Source-write and plan-revision capabilities belong only to IMPLEMENT. Source-only denial permits persistent analysis; all-filesystem denial forbids every side effect, including temporary files and locks. Implicit discovery stays session-only. Queries remain read-only. An empty invocation provides help. Grants require v3; policies/proposals require v2; old commands/versions produce migration guidance, with no compatibility fallback or automatic rewrite of existing files. Keep the baseline backup.

Start commits authorization/H0 and state, not completed evidence. Resume revalidates current authority and task; completed work needs an independently authorized child/new Loop. Policy digests use `canonicalJsonBytes(contentWithoutDigest)` with SHA-256, not raw pretty-printed JSON. Never enable a policy opt-in to authorize the workflow itself. Status/watch do not start, resume, reconcile, repair or write access logs.

## Joint plan review and H1

Prepare `ReviewRoundInput` from `src/contracts/review.ts`:

```json
{
  "loopId":"loop-example",
  "gateId":"plan-initial",
  "gate":"PLAN",
  "subject":{"kind":"PLAN","text":"Exact agreed plan text","acceptance":["Measurable acceptance"]},
  "risk":"MEDIUM",
  "implementerActors":["coordinator"],
  "requiredReviewers":[
    {"actor":"review-correctness","role":"CORRECTNESS_FEASIBILITY"},
    {"actor":"review-constraints","role":"CONSTRAINTS_EVIDENCE"}
  ],
  "responses":[]
}
```

The empty `responses` in this shape is incomplete review, never approval. Populate independent structured responses and raw receipts as specified in [review.md](review.md); HIGH risk requires the third role. PLAN subject digest is SHA-256 of exact UTF-8 plan text. Do not trim or reformat after review.

```text
loopctl.js review-round --workspace REPO --request ROUND.json
loopctl.js review-round --workspace REPO --request ROUND.json --mode session-only
loopctl.js harness-seal --workspace REPO --request HARNESS.json
```

Session-only mode returns an in-memory round and creates no project files; it is not a persisted gate that authorizes H1. Persistent rounds require current Loop authority and verified copied receipts. At most two rounds per logical gate; a passed gate cannot be reopened for changed content.

Before sealing, reach ACTIVE HARNESSING through legal planning phases. `HARNESS.json` includes `loop_id`, actual `base_sha`, and `harness`: the current `H1Input` except `loopId` and `waveInputDigest`. Supply objective, acceptance, outOfScope, readablePaths, writablePaths, projectPolicyDigest, planDigest, environmentGates, actors, capabilities, budgets, stopRules and resultSchemas. Set `harness.reviewBinding.gateId` to the passed PLAN gate. The controller derives plan review, captures/commits WaveInput, and seals H1; a caller's `planReview: "PASSED"` cannot bypass receipt verification. Predeclare managed evidence IDs in their local LOOP_REQUIRED verification gates.

## Delegation and live observations

```text
agentctl.js route --request ROUTING.json
agentctl.js review --request REVIEW.json
```

Routing example: `{"role":"reviewer","risk":"LOW","difficulty":"ordinary","crossModule":false,"evidenceConflict":false}`. Ordinary work requests `gpt-6.1-sol/high`; difficult/uncertain/HIGH-risk/cross-module/conflicting evidence and safety/environment review request `gpt-6-astra/high`. Use the returned role-preserving configuration. Fresh reviewer contexts use independent read-only Codex sessions. Native TOMLs are role/model declarations, not sandbox enforcement. Failure blocks with the real error; no silent fallback or backend identity claim.

Review request fields: routing fields plus `workspace`, exclusive `output_root` outside source, self-contained `brief`, optional `timeout_ms`, and optionally `activity: {workspace, loopId, taskId, task}`. agentctl streams stdout to `events.jsonl`, stderr to `stderr.txt` and observational events to `activity.jsonl` while running; a Loop binding additionally appends its observation log. It does not wait until exit to expose activity. The final `session.json` records execution outcome; exit zero alone is not review approval.

Controller/native tasks can call `recordActivity({workspace, loopId, taskId, role, model, task, state, kind, message})` from `dist/core/activity.js`. States are queued/running/blocked/completed/failed; kinds include task/stdout/stderr/heartbeat/finding. This log never transitions the authoritative ledger. Requested model settings are not provider identity proof. At most four active children plus the coordinator; no recursive dispatch. Writers need current H1/work-item/worktree/WaveInput/lease/attempt/fencing bindings.

## Batches and bounded plan revision

```text
loopctl.js review-subject --workspace REPO --loop-id ID --gate BATCH --bundle-digest BUNDLE_DIGEST
loopctl.js review-round --workspace REPO --request BATCH-ROUND.json
loopctl.js integrate --workspace REPO --request INTEGRATE.json
loopctl.js plan-revision --workspace REPO --request REVISION.json
loopctl.js plan-promote --workspace REPO --loop-id ID --candidate-digest CANDIDATE_DIGEST
```

BATCH rounds use the returned DIFF subject; integration requests bind `loop_id`, `bundle_digest`, and `review_gate_id`. A revision request uses snake-case `loop_id`, `revision_id`, `gate_id` and `plan` with `ScopedPlan` fields from `src/core/plan-revision.ts`. Before candidate publication and again before promotion, all OPEN/ABANDONED reservations must be genuinely settled: verify live workers have actually completed or been explicitly stopped. Reconciliation or lease expiry alone neither stops nor automatically isolates workers. Candidate publication is locked and new dispatch is fenced; pending bundles may remain, but old-H1 results stay fenced. Re-review the exact candidate plan within the gate's two-round budget. Promotion preserves existing authority and requires current review receipts, then planning/H1 resumes with a new WaveInput. No old-H1 result is relabeled fresh; no scope/path/capability/budget expansion or weakened acceptance is permitted.

## Capture real verification

```text
loopctl.js evidence-run --workspace REPO --request EVIDENCE.json
loopctl.js evidence-verify --workspace REPO --loop-id ID
```

The evidence request contains `loop_id`, unique `evidence_id`, `work_item_id` matching the predeclared verification gate ID, `attempt`, `actor_role`, `expected_h1_digest`, actual `executable`, `version_args`, `args`, `env_allowlist`, timeout/output limits and `declared_artifacts`. Use the `EvidenceRunRequest` and schema rather than inventing fields. Declare report paths/provenance before execution. Record only allowlisted environment variables, never credentials. Source-changing verification fails; generated artifacts must stay within the declared evidence/output scope. Failed, stale, duplicate, undeclared, tampered or inappropriate-environment evidence cannot pass admission.

## Final integrated review and immutable Handoff

```text
loopctl.js review-subject --workspace REPO --loop-id ID --gate FINAL_INTEGRATED
loopctl.js review-round --workspace REPO --request FINAL-ROUND.json
loopctl.js verdict --workspace REPO --request VERDICT.json
loopctl.js finalize --workspace REPO --request FINALIZE.json
```

Use the exact returned integrated DIFF subject: current source, H1, WaveInput, evidence manifest, base/head coordinates and acceptance. Bind `review_gate_id` in final verdict/finalize requests. Follow the current `VerdictInput`/`FinalizeInput` mapping in `src/cli/loopctl.ts`; do not substitute boolean freshness/pass flags for observed facts and receipts. Resolve findings, retain actual rollback/residual risks, and distinguish pending external/physical gates. Finalize re-observes current facts and consumes committed verified evidence. Handoff is single-write and ledger-bound; later source/policy/evidence drift requires a child/new Loop.

## Watch, closeout and knowledge

Watch prints one read-only JSON snapshot and exits, including on a TTY. Multiple Loops are listed as candidates; use --loop-id to select one. Main phase comes from validated committed ledger; task events are observations. Unknown/stale facts are labeled, and progress uses work counts rather than invented percentages. It does not read keyboard input, control tasks or write state.

```text
loopctl.js checkpoint --workspace REPO --loop-id ID --reason REASON --status PAUSED
loopctl.js closeout --workspace REPO --request CLOSEOUT.json
```

Checkpoint creation supports ANALYZING and Chinese reason/context. The ledger atomically commits the checkpoint artifact with its PAUSED/BLOCKED transition; public checkpoint JSON is a rebuildable projection, not separate authority. The checkpoint and recap retain FAIL and OBSERVATION evidence, verified completed items and analysis context as of the selected committed boundary. Never substitute newer evidence or backfill absent legacy context.

After verified Handoff or a committed PAUSED/BLOCKED checkpoint, close out before the final reply. Minimal shape: `{"loop_id":"loop-example","prompt":"<actual original request>","lessons":[]}`. Use only real lessons, source digests and actual command/evidence results. `mode: "session-only"` returns response data without persistence. Closed sources stay historical and immutable. Follow [knowledge.md](knowledge.md) for proposal, candidate, raw independent review receipts, adoption and retrieval. Knowledge review has at most two rounds per stable lineage; switching sessions or candidate digests cannot restart that budget.

Closeout/adoption may remain pending on error or crash without invalidating the Handoff. Retry only with current authority and source integrity; retain old files and account for lock expiry/reconciliation. There is no host SessionEnd hook. No global/external knowledge sync occurs. Release executable core/CLI/agents are removed; historical release schemas are data only and no command here grants publication, deployment, HIL or physical action.

## Persistent PLAN and REVIEW

Explicit plan/review invokes `start` just like implementation, but grants no source writes. The analysis state machine is NEW → ORIENTING → CONTRACTED → ANALYZING → REVIEWING → FINALIZING → HANDOFF_READY. `transition` checks task kind; analysis cannot enter implementation phases. An interrupted initialization uses the same task/activation and `start --resume-initialization ID`; an already authorized Loop uses ordinary resume.

At CONTRACTED or ANALYZING, capture exactly one input form:

```text
loopctl.js source-snapshot --workspace REPO --request SNAPSHOT.json
```

The request contains `loop_id` plus either `paths: ["src", "README.md"]` or `texts: [{"path":"plan.txt","text":"actual input"}]`, optionally additional `exclusions`. The controller rejects escapes/links/special files and excludes control/build trees. A pure text input requires no Git repository. Its returned digest binds downstream analysis and evidence.

Use `analysis-context --workspace REPO --loop-id ID` before continuing: it reads state, real attempt metrics, shared slots, readiness, reviews, closeout and the next admissible command without writing. When it returns `next_action.action: RESPOND`, send the final reply.

AUTO selects COMPACT only with explicit `review_policy: {requested_depth:"AUTO",risk:"LOW",difficulty:"ordinary",cross_module:false,evidence_conflicts:false}` and no higher project/candidate risk. Unknown facts select FULL; a registered workflow forces FULL. IMPLEMENT always keeps its full gates. COMPACT has one fresh combined correctness/constraints reviewer. Before authoring it, use `analysis-source-packet --workspace REPO --request PACKET.json`, with `{loop_id,source_refs?:[{path,start_byte?,end_byte?}]}`. This returns actual immutable source slices and SHA-256 references; it is read-only. COMPACT report capture uses the complete default snapshot packet, so omit `source_refs` for this track. No new Skill or arbitrary scheduler is introduced.

Before required dynamic evidence, register `analysis-preflight` as described below. At ANALYZING, FULL registers fixed work items:

```text
loopctl.js analysis-register --workspace REPO --request ITEMS.json
loopctl.js analysis-reserve --workspace REPO --request NEXT.json
agentctl.js analysis --request SESSION.json
loopctl.js analysis-receipt --workspace REPO --request RECEIPT.json
loopctl.js analysis-aggregate --workspace REPO --loop-id ID
loopctl.js analysis-status --workspace REPO --loop-id ID
```

ITEMS uses `loop_id` and `items`; each item has stable `id`, `objective`, `required`, `max_attempts` (1 or 2), `difficulty`, `cross_module`, `risk` and optional `source_refs: [{path,start_byte?,end_byte?}]`. Bound the references to the actual question. Packet limits are 8 KiB per slice, 128 KiB total and 256 refs; unavailable/non-text bytes and uninspected references must remain explicit. A slice certifies its byte range, not an unread full file. NEXT uses `loop_id` and the actual `actor`. SESSION uses `workspace`, `loop_id`, returned `request_id`, a fresh `output_root` outside source and optional `timeout_ms`. The adapter loads the committed packet, stage schema and template, verifies process termination, and commits its receipt. Explicit `analysis-receipt` with returned `identity` is idempotent recovery, not another model call.

FIND precedes VERIFY with independent actors and exact dependency hashes. Protocol v2 FIND admits `FINDINGS|UNVERIFIED`; VERIFY admits `ADJUDICATED|UNVERIFIED` and preserves the original candidates. Every candidate ID requires exactly one `check` with `outcome: SUPPORTED|REFUTED|INSUFFICIENT`, `evidence`, `reason` and `source_refs`. SUPPORTED and REFUTED both complete adjudication; required INSUFFICIENT blocks. Findings use `source_refs` and every stage supplies `scope_coverage: {packet_digest,inspected_ref_ids,missing_ref_ids,conclusion:COMPLETE|INSUFFICIENT,counterexample_search}`, even for zero findings. Human citation strings explain; hashes bind source bytes. Reviewers see FIND candidates, so actor independence does not imply blind discovery.

The adapter derives a deterministic provider schema containing only structural fields from the bound strict stage schema. It records the exact projection and digest with the session; local validation still enforces uniqueness, size and source-coverage constraints. A provider/process failure that produces no final-result file preserves that absence and a failed receipt rather than crashing receipt ingestion. Process, contract and evidence outcomes are distinct. `analysis-context` diagnoses retry eligibility. One repair for format/coverage error or a proven-ended process failure fits within the original two attempts; evidence insufficiency does not trigger identical retries. New evidence requires a separately authorized boundary, not mutation of the immutable packet. `analysis-recover` checks admitted facts without respawning a live/unknown attempt. Protocol v1 stays readable but cannot execute. Do not fabricate feedback, rewrite candidates/receipts or reset budgets. Metrics use real process start/end/elapsed and native token usage when present; unknown usage is null, and summed session durations are not wall time or model-only latency.

Capture an immutable report using `analysis-report`: request fields `loop_id`, `snapshot_digest`, `acceptance` (nonempty strings), `author_actor`, `text` and optional `findings` (`id`, `severity`, `status: OPEN|ACCEPTED`, `description`, `coordinates`). Source/report/authority drift blocks review. COMPACT additionally requires `review_policy` as above, `scope_coverage: [{scope,evidence:[...]}]` covering each exact snapshot scope once, and `source_coverage` covering the returned default packet. The frozen v2 report retains candidates and source bytes; review checks remain in the separate receipt, avoiding a report/review digest cycle. FULL requires a completed v2 workflow and `candidate_mappings: [{work_item_id,candidate_id,project_finding_id}]` for every candidate. SUPPORTED must map to an effective finding; REFUTED maps to null and retains its counterevidence. A refuted COMPACT draft requires correction and the remaining review round. Escalation is only COMPACT → FULL, preserving history and the same two-round logical-gate budget.

```text
loopctl.js analysis-report --workspace REPO --request REPORT.json
loopctl.js review-subject --workspace REPO --loop-id ID --gate FINAL_DELIVERABLE
loopctl.js review-round --workspace REPO --request FINAL-REPORT-REVIEW.json
loopctl.js analysis-finish --workspace REPO --request FINISH.json
```

Transition to REVIEWING before recording FINAL_DELIVERABLE review. Then use `analysis-finish` with `loop_id`, optional `actor_role`, `deliverable_digest`, `review_gate_id`, `residual_risks` and real `lessons`. It resolves the existing exact-subject passed review, transitions/finalizes and closes out with the immutable original request. No new model session runs. To stop, use `{loop_id,outcome:"BLOCKED"|"PAUSED",reason,resume_entry}` with Chinese content allowed. Repeated finish reuses committed Handoff/checkpoint and recap, repairs missing recap Markdown and preserves lessons. Checkpoint reuse requires the current committed stopping boundary; after a later transition or analysis commit, supply the current reason and resume entry to create a new checkpoint. An old recap or a live/unknown child cannot make the current work ready to finish. A Handoff committed before its COMPLETE transition is recovered only after exact binding checks. A stale ledger projection returns `RECONCILE_REQUIRED` with explicit `loopctl reconcile` arguments; run that existing authority-checked operation before retrying finish. The successful result includes `final_reply_ready:true`, actual verification, remaining issues, paths and resume entry. Return the final reply immediately; do not keep polling. No SessionEnd hook is installed.

Rework returns REVIEWING → ANALYZING within the same logical two-round ceiling. Final Handoff preserves OPEN project defects and `project_fixed:false`; report completion is separate from implementation success. `analysis-finalize` and `closeout` remain lower-level commands; ordinary analysis uses the bounded finish helper.

## Observation capture and isolated analysis commands

```text
loopctl.js evidence-capture --workspace REPO --request OBSERVATION.json
```

OBSERVATION contains `loop_id`, `evidence_id`, `work_item_id`, `attempt`, `actor_role`, optional `expected_snapshot_digest`, `summary` and `source_paths` chosen from the captured snapshot. It records OBSERVED and copies/hashes selected inputs; it has no argv, exit code or PASS.

PLAN/REVIEW `evidence-run` uses the normal command fields plus required `scope: SOURCE_STATIC|UNIT`, optional `expected_snapshot_digest`, and empty `env_allowlist`; it omits H1. Commands execute against private read-only `/source`, with private writable `/scratch` exposed as `LOOP_OUTPUT_DIR`. Declared artifact paths are relative to scratch. The command and its version probe both require strict Linux bubblewrap isolation with no network or host home/runtime sockets. Missing isolation fails closed; static observations remain usable. `evidence-verify` selects the analysis verifier automatically.

Optional `toolchain: {"profile":"system-cxx","compiler":"/usr/bin/g++"}` applies only to isolated PLAN/REVIEW evidence requests. The system compiler resolves to a regular file directly under `/usr/bin`; custom toolchains are not supported. Read-only roots include system executables, libraries and `/usr/include`. Compiler identity/profile digests bind the record. Preflight runs compiler `--version`, a C++17 `-pthread` compile/link smoke check, then the resulting executable, all under the same source/network/home isolation and with private scratch. A failed preflight does not start the task command or become a project test failure. Inspect `failure_stage: VERSION_PROBE|TOOLCHAIN_PREFLIGHT|COMMAND|OUTPUT_IMPORT` and retained probe output to distinguish the failing layer. This is not a general ROS, cross-compilation or vendor SDK profile; missing dependencies never authorize wider mounts or host execution fallback.

## Required native validation preflight

Call before registering analysis work, capturing a report or consuming evidence attempts:

```text
loopctl.js analysis-preflight --workspace REPO --request PREFLIGHT.json
```

The request is `{loop_id,plan,timeout_ms?}`. The immutable plan is:

```json
{
  "schema_version": 1,
  "environment": {
    "schema_version": 1,
    "profile": "ros2-native",
    "ros_distro": "humble",
    "compiler": "/usr/bin/c++",
    "requirements": {"cmake_packages": ["rclcpp"], "pkg_config_packages": [], "python_modules": []},
    "runtime_probe": "build-only"
  },
  "recipe": {"argv": ["/usr/bin/cmake", "-S", "/source", "-B", "/scratch/build"], "cwd": "/source", "timeout_ms": 60000},
  "required_evidence": [{"evidence_id": "native-build", "outcome": "EXECUTED"}]
}
```

Only installed Ubuntu/Debian native dependencies and ROS 2 Humble are supported. The resolver copies/seals the selected dependency closure and safe internal links, hashes actual bytes and metadata, and checks compiler headers, build tools, declared CMake/pkg-config/Python dependencies plus generated C/C++ smoke. `runtime_probe:"ros2-loopback"` adds a private ROS loopback probe. Generated smoke does not configure the actual project. Missing installed packages produce NOT_READY without installation or arbitrary host mounts, shell profiles, home/socket access or network widening.

The readiness binding includes snapshot, authority, task scope, plan, recipe and environment digests. CLI/context output is a compact summary; the committed ANALYSIS_VALIDATION artifact retains complete dependency entries and raw probe output. NOT_READY blocks registration/reservation/spawn without consuming attempts. Complete with BLOCKED checkpoint/recap. After dependency changes, start a fresh authorized Loop with a new immutable validation plan; do not silently replace an old result.

Execute the exact recipe through `evidence-run` with `validation_environment` equal to the plan's environment and `expected_environment_digest` from readiness; this is mutually exclusive with `toolchain`. `executable` plus `args` and timeout must match the recipe; cwd is fixed to `/source`. The executable is a normalized absolute `/usr/bin/` or `/opt/ros/humble/` path in the sealed closure; conventional supported compiler/Python symlinks are allowed. Required evidence IDs are fixed. `outcome:"EXECUTED"` (default) accepts an actual command PASS or FAIL, allowing a review to finish with a reproduced defect; `"PASS"` requires success. Neither admits NOT_RUN. Environment/version/isolation failures retain project `exit_code:null` and NOT_RUN; actual project failures are FAIL. Static observations cannot replace required dynamic evidence. Custom SDKs and arbitrary profiles remain outside this revision.

## Shared implementation process registration

All implementation, analysis, formal-review and knowledge-review children share four slots. Formal/knowledge `agentctl review` selects `slot_purpose: "formal-review"|"knowledge-review"`. A controller must not assume a native host exposes a verifiable PID.

```text
loopctl.js dispatch-process --workspace REPO --request PROCESS.json
loopctl.js dispatch-settle --workspace REPO --request STOPPED.json
```

After reserve, launch through `spawnManagedProcess` from `dist/core/managed-process.js`. Its verified Linux bubblewrap wrapper supplies the outer `child.pid` and a proof promise containing `namespaceInitPid`. PROCESS binds `loop_id`, `request_id`, actual `pid`, `process_group:true` and `namespace_init_pid`. Registration independently checks the trusted wrapper, init ancestry, namespace identity and process start time before work begins. Both the namespace init process and outer process group must terminate before results can be accepted or slots released. A bare native PID without namespace proof remains UNKNOWN after exit. STOPPED uses `loop_id` and `request_id` to settle an abandoned attempt without claiming success; leases are settled and terminal state persisted before the slot is removed. Unknown spawn windows remain held. Heartbeat/lease expiry and controller exit do not free active workers.

Managed agent sessions preserve host mounts, network and configuration, with private `/proc` and `/dev`/devpts mounts for process isolation and functional Codex terminals. Codex retains its read-only sandbox. They are not the strict private-source evidence-command profile. Missing trusted Linux bubblewrap containment blocks managed dispatch; do not silently fall back to process-group-only execution.
