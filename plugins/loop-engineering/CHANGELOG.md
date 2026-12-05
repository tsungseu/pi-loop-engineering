# Changelog

[English](CHANGELOG.md) | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to Loop Engineering are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.8.1] - 2026-11-04

- Rename the public plugin ID and display name to `loop-engineering` / Loop Engineering; keep `$loop-engineering` and base version 0.8.1. Replace the local marketplace installation without an old-name alias. Preserve durable schema, ownership and child-slot identifiers.
- Remove all TUI functionality: the Codex terminal client and launcher installer, interactive workflow views, host-specific control/bootstrap/export bridges, Rust scaffold, Claude UI trial, and screenshot assets.
- Make `loopctl watch` a one-shot read-only JSON snapshot on every stream; remove keyboard input, raw mode, alternate-screen rendering, refresh timers and UI controls.
- Retain the single `$loop-engineering` Skill, bounded agent dispatch, process containment, formal review, evidence, checkpoints and project knowledge. Keep process telemetry independent of removed view contracts.
- Update both READMEs, Skill instructions, version metadata and delivery validation. Historical release entries and external verification records remain history.

## [0.8.0] - 2026-11-04

- Add `codex-loop`, a separate same-terminal client of the real installed Codex app-server over stdio. Keep the official `codex` command unchanged and current Main as the sole coordinator; preserve the original user request and existing authorization boundaries.
- Add `/loop-engineering <task>` startup and `/workflows` navigation from workflow list to phases/agents and Prompt, activity and Outcome. Add pause/resume, stop, one-operation approvals, question answers, read-only watch and explicit resume of the same durable Main.
- Reconcile streamed messages with differently identified history snapshots without duplicate output, preserve Unicode observations, and handle the real Node Escape key event. Keep Main execution state distinct from ledger approval and keep progress visible alongside notices.
- Contain owned local processes with Linux bubblewrap and pidfd identity, protect execution-control files with a read-only mount, and require verified termination before paused/stopped receipts. Pause ends those processes; resume reconstructs the durable thread. External jobs are outside these controls; unsupported remote tools are disabled.
- Export run reports with JSON, Markdown and checksums through `s` or `/save`; these are reports of actual run state, not reusable templates. Keep requested and backend model fields separate, use Astra/high for difficult work and Sol/high for ordinary work, prohibit silent fallback and display missing token telemetry as `--`.
- Keep session ended, result valid and review approved separate. TUI observations, user operation approvals and report exports cannot bypass the ledger, evidence, independent reviews or formal Handoff. Document the portable Node entry and optional local launcher; retain the unintegrated Rust native-runtime code as research only.

Codex host validation must be reported from its retained actual local runs. Existing Claude UI trial results, synthetic fixtures and historical plugin acceptance do not validate this client. No remote CI, backend identity attestation, deployment or hardware result is implied.

## [0.7.0] - 2026-11-03

- Recognize complete protected-target restrictions for plugins, global configuration and other projects as conservative source-write denials. Explicit read-only analysis can retain authorized control records; mixed unknown targets and broader disk/control prohibitions still fail closed. Preserve coordinated targets after commas and explicit proposal/adoption prohibitions without conflating the two capabilities.
- Keep the strict stage schema separate from its structural provider projection and bind both to the session. Preserve failed calls with no final-result file as failed receipts. Bind recap readiness to the current terminal boundary and settled children, including resume-then-block-again recovery.
- Separate process success, contract validity and candidate adjudication. Protocol v2 VERIFY uses ADJUDICATED; supported and refuted candidates complete, while insufficient required evidence blocks without blind retries. Preserve original claims, counterevidence and explicit supported-only report mappings.
- Add actual bounded source packets with byte/file hashes, source refs, coverage and counterexample searches. Keep one diagnosed repair within the existing two-attempt stage budget; v1 stays readable but cannot execute new attempts.
- Select AUTO review depth: explicitly low-risk local analysis uses a frozen report plus one independent combined reviewer; unknown/higher-risk work uses FULL. One-way escalation preserves original receipts and the same two-round budget. Implementation gates are unchanged.
- Add a sealed native ROS 2 Humble environment profile, dependency preflight before attempts and exact required-evidence binding. Distinguish unavailable environment (NOT_RUN/null project exit) from an executed failing project command (FAIL); no installation, arbitrary mounts or network fallback.
- Add read-only analysis-context/source-packet, immutable analysis-preflight and idempotent analysis-finish helpers. Recover committed Handoff before COMPLETE, preserve Chinese checkpoint content and repair recap projections; stale ledger projections require explicit reconciliation.
- Record actual session time and available token usage; missing telemetry stays null. Sync the single Skill, runtime/review workflow and bilingual documentation. Keep process artifacts outside the plugin.

Validation and local installation are reported from retained actual runs. Synthetic fixtures do not establish native model behavior; this revision makes no controlled efficiency or defect-discovery improvement claim.

## [0.6.1] - 2026-11-03

- Split FIND and VERIFY schemas and bundled stage prompts. FIND returns FINDINGS or UNVERIFIED; VERIFY preserves the exact FIND findings and covers each finding ID once with independent checks. VERIFIED requires every check to be SUPPORTED and never means project defects were fixed.
- Bind retries to the real preceding output and rejection, stage schema/template digests and attempt identity; keep at most two attempts per item/stage. Older workflows without the protocol remain historical and cannot start new execution; no history rewrite or budget reset is introduced.
- Support ANALYZING checkpoints and Chinese content. Commit checkpoint plus PAUSED/BLOCKED state in one ledger transaction; public checkpoint files are rebuildable projections. Checkpoint/recap includes committed FAIL and OBSERVATION evidence, verified completed items and analysis context at the selected boundary, without backfilling missing legacy fields.
- Add optional `system-cxx` for isolated PLAN/REVIEW evidence only, including read-only system headers under `/usr/include`, compiler version and C++17 compile/link/run preflight, and distinct version/preflight/command/output-import failure stages. This is not a general ROS or cross-compilation SDK profile.
- Keep entry contract version 0.6.0. Ship protocol templates as product resources; development acceptance outputs remain outside the package. Automatic FIND rewriting and a unified workflow driver are outside this revision.

Validation and installed/live acceptance must be reported from actual runs for this revision; this entry asserts no unrun gate passed.

## [0.6.0] - 2026-11-02

- Separated IMPLEMENT, PLAN and REVIEW task kinds from persistence and capabilities. Explicit planning/review creates control records without granting source writes; filesystem denial creates no state, locks or temporary files. Discussion detection respects clause boundaries and does not treat engineering topic words as read-only questions.
- Added verifiable initialization genesis, one-time Bootstrap, same-request initialization resume, authorization v3 and project-level fencing against concurrent revocation. Prior grants are rejected directly.
- Added scoped Git/filesystem/text snapshots, fixed FIND → VERIFY queues, structured receipts, shared four-child reservations, crash recovery and task/attempt progress.
- Bound managed agent termination to verified Linux bubblewrap PID namespaces and process groups; detached descendants and unknown native identities cannot free slots. Private `/dev`/devpts mounts allow Codex to create terminals inside the user namespace. Lease settlement errors retain process identity for recovery.
- Added analysis deliverables and FINAL_DELIVERABLE review without H1 or fabricated source diffs. Reports preserve unresolved project findings without claiming fixes.
- Split COMMAND from OBSERVATION evidence. Analysis commands/version probes require strict Linux bubblewrap isolation; output import rejects unsafe paths and hashes copied bytes.
- Extended closeout/proposals to completed planning/review. APPLIED requires a separate completed IMPLEMENT Handoff, committed H1 and final integrated review.
- Preserved Chinese lessons, observations and review rationale in schema-validated content fields while retaining strict status, permission and enum validation.
- Synchronized the sole Skill, runtime guides, bilingual README and changelog.

Validation is reported from actual runs. Fixture review receipts do not prove model review; local tests do not prove remote installation, deployment or hardware behavior.

## [0.5.0] - 2026-11-02

This entry describes the implemented local version. Full validation and installation acceptance must be reported from the final run; no new passing count or remote/hardware release is asserted here.

### Added

- One public `$loop-engineering` entry with implementation, plan, review, status, watch, knowledge and resume modes; empty invocation returns help instead of creating a Loop. Modes are not host slash-command registration.
- Independent joint PLAN/BATCH/FINAL_INTEGRATED gates: two roles, three for HIGH risk, author/session independence, exact subject binding, copied raw receipts and digest checks, and at most two rounds. Added `review-round`, `review-subject`, `plan-revision`, and `plan-promote`; final verdicts bind `review_gate_id`.
- Locked scoped plan revision and dispatch fencing: genuinely settle all OPEN/ABANDONED reservations before candidate publication/promotion; reconciliation alone does not stop a live worker. Pending bundles may remain under old-H1 fencing. Reviewed promotion requires fresh WaveInput/H1 before further implementation.
- A foreground read-only `loopctl watch` TUI with separate committed phase and observation events, actual subprocess stdout/stderr during execution, work counts, UNKNOWN/STALE, selection, scrolling, detail, resize, reconnect and non-TTY JSON. Viewer exit does not stop tasks.
- Project-local knowledge candidates, evidence/domain and conflict/counterexample reviews (plus HIGH-risk safety/environment), copied raw receipts, privacy/risk checks, reviewed adoption, scope/dependency retrieval, explicit correction/merge/revocation and version/conflict checks. Knowledge review is limited to two rounds per stable lineage; new sessions or candidate digests cannot reset that budget.

### Changed

- Explicit scoped implementation authorizes persistence, proposals, reviewed memory adoption and plan revision by default, subject to user restrictions; semantic discovery remains session-only. APPROVED, adopted project memory and APPLIED implementation stay distinct.
- Current authorization grants, project policies and knowledge proposals require v2. Prior public commands and contract versions return migration guidance; no compatibility or automatic data-conversion path remains. Existing artifacts and the baseline backup are retained.
- Added plugin-owned native-agent reconciliation with hash ownership, collision checks and backup via `tooling/sync-native-agents.py --apply`; cache refresh uses official plugin-creator helpers and `codex plugin add`.

### Removed

- The four `pi-*` public Skills and obsolete aliases, the old migration installer, executable Release core/CLI and release agents. Historical release schema records remain data only and cannot perform actions.

### Boundaries

- Recap runs before the final response, not through a host SessionEnd hook; crashes may leave closeout/adoption pending. No global/external knowledge sync or automatic source/policy/Skill/global-memory edits.
- Ordinary tasks request Sol/high; difficult, uncertain and critical tasks request Astra/high without silent fallback. Configured aliases do not attest backend identity. Local software checks do not establish deployment, HIL or real-robot evidence.

## [0.4.0] - 2026-11-02

This date records completed local acceptance, not remote publication or hardware validation.

### Added

- Separated Skill discovery from persistence authorization. Added natural-language starts, scoped continuation, independent schema-v2 project-policy opt-ins and committed authorization records bound to repository, task, request and policy.
- Added automatic recap after a completed Handoff or committed PAUSED/BLOCKED checkpoint, stored separately under `.ai-loop/closeouts/<loop-id>/<source-digest>/`. Status reports closeout state without repairing it.
- Added schema-v2 knowledge proposals with actual lesson content, applicability, counterexamples and verified completed-source references; preserved v1 read compatibility and explicit `NOT_ASSESSED` review fields.

### Changed

- Plain continuation reuses a verified existing Loop and grant within the original scope. Ordinary semantic discovery stays session-only; independent review/status remain read-only, and knowledge proposals need separate authorization.
- Recap verifies historical source/evidence bytes without rewriting sealed Handoffs. Proposal retries deduplicate by source/lesson and lifecycle mutations share per-proposal locks.
- Synchronized the four Skills' descriptions, display names and default prompts, both README/changelog languages, runtime/workflow references and 20-schema validation.
- Retained `gpt-6.1-sol / high` for ordinary work and `gpt-6-astra / high` for difficult/uncertain/high-risk work and critical reviews. All 18 native agent configurations preserve role boundaries; silent model fallback is disallowed.

### Fixed

- Prevented future “continue” instructions from changing a new START request into RESUME, and kept session-only implementation available when persistence is denied.
- Enforced persistent-state prohibitions across verb variants, quoted/newline-separated targets, Chinese requests and `Example:` contexts; quoted knowledge invocation no longer overrides a real prohibition.
- Kept separately authorized persistence when only a knowledge proposal destination or `.ai-loop.md` file is denied; deployment terminology no longer overrides independent read-only review.
- Revalidated closeout/proposal source integrity and retry authority; preserved sealed files, repaired incomplete Markdown on authorized retries, and rejected symlink/CAS conflicts.

### Validation and boundaries

- Completed local regression: **395 passed** (275 unit, 80 CLI, 40 fault), plus type checking, 20-schema checks, source/dist matching and plugin validation.
- Verified real Codex sessions for persistent start, same-thread continuation and read-only review; independently approved authorization/closeout changes and the final Astra/high authorization corrections.
- Verified a real provisional knowledge proposal, deterministic retry, unchanged JSON/Markdown and preservation of 63 sealed files. An 18-command controller fixture captured real evidence and finalized a fresh Handoff/recap; its review verdict was synthetic and is separate from model-review evidence.
- Documented Skill-driven recap before the final reply, not a host SessionEnd hook; original-message provenance remains `ORCHESTRATION_ONLY`, and abrupt process termination may require lease expiry/reconciliation. Requested aliases do not independently attest backend model identity. No automatic knowledge application or remote/hardware release is implied.

## [0.3.5] - 2026-10-30

- Renamed the plugin to `physical-ai-loop-engineering` and exposed only four `pi-*` skills; added reversible local migration and collision checks.
- Added role-preserving Sol/high and Astra/high routing, supported native agent configurations, and separate read-only review sessions.
- Prevented quoted/negated command mentions from authorizing persistent state; classifier input uses stdin safely.
- Connected H1/WaveInput, real command capture, local artifacts, hash-linked ledger and immutable Handoff; reject failed, stale, tampered, unregistered, duplicate or physical-gate evidence.
- Recompute policy hashes and reject ignored-input/submodule drift; added end-to-end and fault regression coverage.

## [0.3.0] - 2026-08-08

### Added

- Renamed the plugin to **PAI Loop Engineering** (`pai-loop-engineering`) with the tagline **From Prompt Engineering to Loop Engineering for Physical AI.**
- Delivered a strict TypeScript control plane and committed deterministic JavaScript ESM runtime under `dist/` for Node.js `>=22`.
- Exposed exactly four public commands: `$loop-engineering`, `$status`, `$release`, and `$knowledge-evolution`.
- Added H0/H1 harnesses, Runtime Gate, WaveInput, Repository Coordinator, Dispatch Broker, immutable Final Handoff, independent Release Action Envelopes, and proposal-only Knowledge Evolution.
- Added Source/Runtime manifests, `check:dist`, and `validate:plugin` delivery gates.
- Added cross-platform CI for Windows, Linux, and macOS on Node.js 22 and 24.
- Added English-default and explicit Simplified Chinese LOOP/Knowledge Markdown templates.

### Changed

- Replaced the Superworkflows router-plus-six-stage model with an internal closed loop and four discoverable Skills.
- Moved shared trigger classification to `assets/router/trigger-policy.json` outside Skills.
- Renamed Agent profiles to the `pai-loop-` namespace with explicit actor capability contracts.

### Removed

- Removed `$superworkflows`, `$init`, `$run`, `$review`, `$learn`, and all command aliases/tombstones.
- Removed the Python control plane, Shell wrappers, dual-runtime bridges, and npm production dependencies.
- Removed legacy numbered LOOP stage templates, `learning-proposal.md`, and `project-profile.json`.
- Removed support for reading or migrating old Superworkflows run state. Archive legacy evidence and Bootstrap a new Loop.

### Security

- Documented orchestration limits versus host enforcement, evidence/hash-chain limits, secret handles, physical-action JIT authorization, and rollback expectations.
- Kept Reviewer actors read-only and blocked write-capable Reviewer contracts.
- Kept Release authority separate from Loop Handoff completion.

## [0.2.5] - 2026-07-16

Historical Superworkflows release retained for audit only. Not supported by the v0.3 runtime.

## [0.2.0] - 2026-07-15

Historical Superworkflows release retained for audit only. Not supported by the v0.3 runtime.

## [0.1.0]

Historical Superworkflows release retained for audit only. Not supported by the v0.3 runtime.
