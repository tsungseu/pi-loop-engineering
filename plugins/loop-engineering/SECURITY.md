# Security and Safety Boundaries

Loop Engineering is a project-local engineering orchestration and evidence control plane. Hard isolation remains with the host sandbox, tool approvals, filesystem permissions and external-system controls.

## Authorization and migration

- `$loop-engineering` is the single public entry. Plan, review, status, watch, knowledge and resume are modes, not separate authority surfaces or promised host slash registrations.
- Explicit scoped implementation grants persistent engineering, proposals, reviewed knowledge adoption and bounded plan revision by default; user denial or limits take precedence. Discovery alone stays session-only. Empty, quoted, explanatory and obsolete commands cannot bootstrap a Loop.
- Current authorization grants require v3. Project policies and knowledge proposals require v2. Prior versions and old commands are rejected with migration guidance; there is no compatibility adapter that upgrades authority. Existing evidence and baseline backups must be preserved.
- Plan/status/watch/knowledge queries do not acquire implementation authority. Continuing work requires the verified current task, repository, scope and grant.
- Knowledge adoption is advisory project memory, not permission to execute a procedure or change code, AGENTS, Skills, policy or global memories. No global/external knowledge synchronization is provided.

## Independent review and plan control

PLAN, each BATCH, and FINAL_INTEGRATED require distinct correctness/feasibility and constraints/evidence reviewers and sessions; HIGH risk adds safety/environment. Authors cannot approve their own subject. Review subject and raw receipts are digest-bound and copied to controlled storage. Missing, timeout, conflicting, REVISE or rejected reviews block the gate; two rounds is the maximum. Process exit success and caller-supplied PASS/PASSED are insufficient.

Plan revision uses locks, an immutable scoped candidate and a persistent dispatch fence. It accounts for outstanding work and requires fresh independent review before promotion and new WaveInput/H1. It cannot widen paths/capabilities/budgets or weaken acceptance and stop rules. Stale attempts remain stale. Final verdicts and Handoff must consume the current integrated review gate, not a historical approval.

## Host and runtime enforcement

- Runtime path containment, symlink rejection, worktree/lease identity and fencing constrain controller-mediated actions. Native role files do not enforce the sandbox.
- Independent reviewers run in separate fresh `codex exec --sandbox read-only` processes. Review output is outside source, exclusively created, streamed and bounded; timeout kills the POSIX process group. Platform-specific process-tree behavior must be validated separately.
- H1 and Dispatch Broker checks cannot intercept arbitrary out-of-band raw tool writes. The host sandbox/permissions provide that isolation; later evidence admission detects relevant drift.
- Sub-agents must not recurse, write shared authoritative ledgers directly, or claim release/physical authority. Model escalation retains the original semantic role and access limits.
- Watch is a foreground read-only observer: no mkdir, recovery, repair, access-log writing, background service or task termination. Untrusted terminal controls are removed. Observation events cannot transition the committed phase, prove acceptance or grant authority.

## Evidence, receipts and trust

`.ai-loop/**` is locally tamper-evident evidence, not a cryptographic trust root. Hash chains, manifests, source bindings and copied receipts detect drift; they do not prove that a hostile same-user coordinator is honest, that a requested alias names the actual backend model, or that locally supplied session metadata is independently attested. Use independently secured exports/signatures when that trust is required.

Separate committed ledger facts from task observations, requested model settings from provider identity, historical evidence from fresh validation, and software tests from replay/simulation/HIL/physical environments. No evidence for one environment proves another.

## Secrets and knowledge

Do not capture complete environments, credentials or secret values in transcripts, LOOP/Handoff Markdown, proposals or memory entries. Use provider/handle/version references. Independently check knowledge privacy, risk, source integrity, scope, dependencies, counterexamples and advisory-only authority. A stale knowledge version or conflicting overlapping entry blocks adoption; corrections, merges and revocations require named targets and fresh review. HIGH-risk executable procedures are not automatically adopted as project memory.

APPROVED proposal, accepted memory and APPLIED engineering change are different claims. Only a new authorized implementation Loop can support APPLIED. Rejected, unreviewed or stale knowledge must not be silently promoted.

## Removed release execution and recovery

Release execution core, its CLI and release agents are removed. Historical release schema records are data only; they grant no push, PR/MR, tag, publication, deployment, HIL, robot operation or actuation authority. Use a separately authorized external workflow for those actions.

Recap/adoption is coordinated before the final reply; no host SessionEnd hook is installed. A crash may leave pending closeout, locks or partial observations. Status/watch must not repair them. Authorized retry/reconciliation must preserve sealed Handoff and evidence; never invent successful work to clear pending state.

## Reporting / 安全问题报告

Report path traversal, symlink escape, authority expansion, receipt substitution, unsafe knowledge adoption or review-gate bypass before using the affected path in production. Include the exact version, scoped reproduction and affected evidence without secrets. 本地验证不构成发布、HIL 或真机证明；发现越权、路径逃逸或审查回执替换时，应保留证据并报告，勿用未经验证的结果继续执行。
