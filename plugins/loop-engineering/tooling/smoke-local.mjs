// Live local acceptance. Creates one new isolated Git fixture; requires real Sol/Astra sessions.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [pluginArg, evidenceArg] = process.argv.slice(2);
if (!pluginArg || !evidenceArg) throw new Error('Usage: node tooling/smoke-local.mjs PLUGIN_ROOT NEW_EVIDENCE_DIRECTORY');
const pluginRoot = resolve(pluginArg), evidenceRoot = resolve(evidenceArg), workspace = join(evidenceRoot, 'workspace');
await mkdir(evidenceRoot, { recursive: true });
if ((await readdir(evidenceRoot)).length) throw new Error('Evidence directory must be empty.');
await mkdir(workspace);
const core = name => import(pathToFileURL(join(pluginRoot, 'dist/core', `${name}.js`)));
const { sha256Hex } = await import(pathToFileURL(join(pluginRoot, 'dist/contracts/domain.js')));
const { canonicalJsonBytes } = await core('atomic-json');
const { observeHandoffFreshnessFacts } = await core('handoff');
const { reviewSubjectDigest } = await core('review-rounds');
const { resolveLayout } = await core('paths');
const { runReadOnlyReview } = await import(pathToFileURL(join(pluginRoot, 'dist/cli/agentctl.js')));
const transcript = [], reviewReports = [];
const request = async (name, value) => { const p = join(evidenceRoot, `${name}.json`); await writeFile(p, JSON.stringify(value, null, 2)); return p; };
function cli(name, args) {
  const result = spawnSync(process.execPath, [join(pluginRoot, 'dist/cli', `${name}.js`), ...args, '--workspace', workspace], { encoding: 'utf8', timeout: 30000 });
  transcript.push({ cli: name, argv: args, exit_code: result.status, stdout: result.stdout, stderr: result.stderr });
  writeFileSync(join(evidenceRoot, 'transcript.json'), JSON.stringify(transcript, null, 2));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
const loop = args => cli('loopctl', args);
function git(args) { return execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' }).trim(); }
git(['init', '-q']);
await writeFile(join(workspace, '.gitignore'), '.ai-loop/\n');
await writeFile(join(workspace, 'example.txt'), 'Verified local fixture.\n');
git(['add', '.']);
git(['-c', 'user.name=Local Plugin Validation', '-c', 'user.email=plugin-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Local fixture']);
const head = git(['rev-parse', 'HEAD']);
loop(['status']);
assert.ok(!(await readdir(workspace)).includes('.ai-loop'));
const original = '$loop-engineering implement a local verification task for example.txt, review the plan and evidence, and record a justified project lesson.';
const snapshot = loop(['start', '--activation', await request('activation', { prompt: original }), '--task', 'Verify example.txt content through machine-captured Node evidence', '--markdown-language', 'zh-CN']);
const id = snapshot.loop_id, layout = resolveLayout(workspace, id);
const policy = { schema_version: 2, risk_class: 'LOW', included_paths: ['**'], excluded_paths: [], environment_gates: [], allowed_tools: [], denied_actions: [] };
const policyDigest = sha256Hex(canonicalJsonBytes(policy));
await writeFile(layout.projectPolicyJson, JSON.stringify({ ...policy, digest: policyDigest }));
for (const phase of ['CONTRACTED', 'PLANNED']) loop(['transition', '--loop-id', id, '--to', phase]);
function parsedModelJson(raw) {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '');
  return JSON.parse(trimmed);
}
async function collectReviews(tasks) {
  const settled = await Promise.allSettled(tasks);
  const failures = settled.filter(result => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Independent review quorum did not complete.');
  return settled.map(result => result.value);
}
async function modelReceipt(label, role, subject, knowledge = false) {
  const sessionId = randomUUID(), actor = `${label}-${role.toLowerCase()}`;
  const second = role === 'CONSTRAINTS_EVIDENCE' || role === 'CONFLICT_COUNTEREXAMPLE';
  const output = join(evidenceRoot, `${label}-${role.toLowerCase()}`);
  const fields = knowledge ? { role, reviewer_actor: actor, review_session_id: sessionId, verdict: 'PASS|REVISE|REJECT', rationale: 'Your actual assessment', attestations: { evidence_verified: true, scope_appropriate: true, advisory_only: true, no_authority_expansion: true, counterexamples_considered: true, privacy_verified: true, risk_assessed: true }, findings: [], candidate_digest: subject.digest, knowledge_version: subject.knowledge_version }
    : { sessionId, actor, role, subjectDigest: reviewSubjectDigest(subject), verdict: 'APPROVE|REVISE|REJECT', findings: [], evidenceIds: [] };
  const brief = `Independent ${knowledge ? 'project knowledge' : 'engineering'} review. Read-only. Inspect the actual files and evidence as needed; do not modify anything or dispatch agents. The scope is a tiny local test fixture, not production/hardware. Author is worker and author session main. Assess ${role}.\nSubject: ${JSON.stringify(subject)}\nWorkspace: ${workspace}\nLoop evidence: ${layout.loopRoot}\n${knowledge ? 'The completed Handoff and referenced evidence must support the lesson; consider applicability, counterexamples, conflicts, privacy and advisory-only authority. Return false attestations if unsupported.' : 'For PLAN assess feasibility and acceptance without requiring already executed evidence. For DIFF inspect example.txt and recorded evidence, without requiring a nonempty code diff for a verification-only task. Do not infer higher environment validation.'}\nReturn ONLY one JSON object using exactly these keys. Replace the verdict choices with your actual verdict and supply genuine findings if needed; do not assume approval. Preserve supplied IDs/digests. ${JSON.stringify(fields)}`;
  const report = await runReadOnlyReview({ role: 'reviewer', risk: 'LOW', difficulty: second ? 'difficult' : 'ordinary', workspace, output_root: output, brief, timeout_ms: 240000,
    activity: { workspace, loopId: id, taskId: actor, task: `${label} ${role}` } });
  reviewReports.push({ label, role, output_root: output, model: report.route.model, effort: report.route.model_reasoning_effort, success: report.execution_succeeded });
  await writeFile(join(evidenceRoot, 'model-sessions.json'), JSON.stringify(reviewReports, null, 2));
  assert.ok(report.execution_succeeded, `Model session failed: ${output}`);
  assert.equal(report.route.model, second ? 'gpt-6-astra' : 'gpt-6.1-sol');
  const actual = parsedModelJson(report.result);
  const path = await request(`${label}-${role.toLowerCase()}-receipt`, actual);
  if (knowledge) {
    assert.equal(actual.candidate_digest, subject.digest); assert.equal(actual.knowledge_version, subject.knowledge_version);
    const { candidate_digest, knowledge_version, ...response } = actual;
    const bytes = await readFile(path), digest = sha256Hex(bytes);
    const staged = join(layout.stateRoot, 'knowledge', 'incoming-receipts', `${digest}.json`);
    await mkdir(dirname(staged), { recursive: true });
    await writeFile(staged, bytes, { flag: 'wx' });
    return { ...response, receipt: { path: staged, digest, session_id: sessionId } };
  }
  const { sessionId: returned, ...response } = actual;
  assert.equal(returned, sessionId);
  return { ...response, receipt: { path, digest: sha256Hex(await readFile(path)), sessionId } };
}
async function joint(gate, gateId, subject) {
  const responses = await collectReviews(['CORRECTNESS_FEASIBILITY', 'CONSTRAINTS_EVIDENCE'].map(role => modelReceipt(gateId, role, subject)));
  return loop(['review-round', '--request', await request(`${gateId}-round`, { loopId: id, gateId, gate, subject, risk: 'LOW', implementerActors: ['worker'], requiredReviewers: responses.map(({ actor, role }) => ({ actor, role })), responses })]);
}
const acceptance = ['example.txt has the expected bytes; a real successful check is captured and hash-verified.'];
const plan = { kind: 'PLAN', text: 'Read example.txt with Node, compare it to the expected fixed string, capture stdout/exit code and digests using evidence-run, verify evidence, independently review the resulting local evidence, then seal an immutable Handoff. No production source change or external action.', acceptance };
await joint('PLAN', 'initial-plan', plan);
loop(['transition', '--loop-id', id, '--to', 'HARNESSING']);
const h1 = loop(['harness-seal', '--request', await request('harness', { loop_id: id, base_sha: head, harness: {
  objective: 'Verify example.txt content through machine-captured Node evidence', acceptance, outOfScope: ['Hardware', 'Remote actions'], readablePaths: ['**'], writablePaths: ['example.txt'], projectPolicyDigest: policyDigest, planDigest: reviewSubjectDigest(plan), reviewBinding: { gateId: 'initial-plan' },
  environmentGates: [{ gate_id: 'verify', node: 'SOURCE_STATIC', owner: 'LOOP_REQUIRED', depends_on: [], evidence_ids: ['E-SMOKE-1'], requires_new_action: false }],
  actors: [{ actor_role: 'worker', model_class: 'gpt-6.1-sol', capabilities: ['evidence-execution', 'finalize'] }], capabilities: [{ capability: 'evidence-execution', enforcement: 'ORCHESTRATION_ONLY' }, { capability: 'finalize', enforcement: 'ORCHESTRATION_ONLY' }], budgets: { attempts: 2, reviews: 2, transitions: 30 }, stopRules: ['Stop on drift'], resultSchemas: ['agent-result'],
} })]);
for (const phase of ['IMPLEMENTING', 'VERIFYING']) loop(['transition', '--loop-id', id, '--to', phase]);
const evidence = loop(['evidence-run', '--request', await request('evidence', { loop_id: id, evidence_id: 'E-SMOKE-1', work_item_id: 'verify', attempt: 1, actor_role: 'worker', expected_h1_digest: h1.digest,
  executable: process.execPath, version_args: ['--version'], args: ['--eval', "const fs=require('node:fs');if(fs.readFileSync('example.txt','utf8')!=='Verified local fixture.\\n')process.exit(1);console.log('actual verification PASS')"], env_allowlist: [], timeout_ms: 5000, stdout_limit_bytes: 4096, stderr_limit_bytes: 4096, declared_artifacts: [] })]);
loop(['evidence-verify', '--loop-id', id]);
loop(['transition', '--loop-id', id, '--to', 'REVIEWING']);
const finalSubject = loop(['review-subject', '--loop-id', id, '--gate', 'FINAL_INTEGRATED']);
await joint('FINAL_INTEGRATED', 'final-integrated', finalSubject);
const verdict = loop(['verdict', '--request', await request('verdict', { loop_id: id, review_gate_id: 'final-integrated', risk: 'LOW', findings: [], budgets: { attemptsUsed: 1, attempts: 2, reviewsUsed: 1, reviews: 2, transitionsUsed: 8, transitions: 30 } })]);
assert.equal(verdict.kind, 'PASS');
loop(['transition', '--loop-id', id, '--to', 'FINALIZING']);
const observation = await observeHandoffFreshnessFacts(workspace, id); assert.equal(observation.kind, 'OBSERVED'); const f = observation.facts;
const handoff = loop(['finalize', '--request', await request('finalize', { loop_id: id, review_gate_id: 'final-integrated', actor_role: 'worker', source_head_sha: f.sourceHeadSha, reviewed_tree_digest: f.reviewedTreeDigest, workspace_digest: f.workspaceDigest, source_manifest_digest: f.sourceManifestDigest, runtime_manifest_digest: f.runtimeManifestDigest, project_policy_digest: f.projectPolicyDigest,
  h0: JSON.parse(await readFile(join(layout.harnessRoot, 'h0-discovery.json'), 'utf8')), h1, loop_markdown_digest: f.loopMarkdownDigest, agent_bundle_digests: [], evidence_manifest_digest: f.evidenceManifestDigest, evidence: [evidence], residual_risks: ['Local fixture only; no hardware or remote release validation'], rollback: { target: head, procedure: ['Discard isolated fixture'], triggers: ['Regression'], estimated_recovery_minutes: 1 }, recommended_release_actions: [], harness_facts: { harnessDigest: h1.digest, waveInputDigest: h1.wave_input_digest, projectPolicyDigest: h1.project_policy_digest, planDigest: h1.plan_digest, attemptsUsed: 1, reviewsUsed: 1, transitionsUsed: 8, activeWriteWave: false, evidence: [evidence] }, dispatch_consistent: true })]);
const lesson = { lesson: 'The example.txt fixture can be checked with Node and the resulting captured output can be verified against its stored hash.', context: 'This isolated fixture completed a successful local check recorded as E-SMOKE-1.', applicability: ['Rechecking this exact fixture with unchanged example.txt bytes'], counterexamples: ['Changed example.txt bytes or a different project require fresh verification.'], suggested_change: 'Use the registered evidence and its integrity check when citing this local fixture result; do not infer hardware correctness.', evidence_refs: [{ loop_id: id, kind: 'HANDOFF', id, digest: handoff.digest }] };
const recap = loop(['closeout', '--request', await request('closeout', { loop_id: id, prompt: original, lessons: [lesson] })]);
assert.equal(recap.proposal_outcome, 'CREATED');
const candidate = cli('knowledgectl', ['candidate', '--request', await request('candidate', { authority_loop_id: id, proposal_id: recap.proposal_ids[0], author_actors: ['worker'], author_session_ids: ['main'], risk_class: 'LOW', category: 'FACT', topic_key: 'fixture-byte-verification', scope: { path_prefixes: ['example.txt'], task_tags: ['verification'], environment_tags: ['local'] }, dependencies: [{ path: 'example.txt', digest: sha256Hex(await readFile(join(workspace, 'example.txt'))) }], operation: 'ADOPT', target_entry_ids: [] })]);
const knowledgeResponses = await collectReviews(['EVIDENCE_DOMAIN', 'CONFLICT_COUNTEREXAMPLE'].map(role => modelReceipt('knowledge', role, candidate, true)));
const reviews = [];
for (const response of knowledgeResponses) reviews.push(cli('knowledgectl', ['record-review', '--candidate-digest', candidate.digest, '--request', await request(`knowledge-${response.role}`, response)]));
const adopted = cli('knowledgectl', ['adopt', '--request', await request('adopt', { candidate_digest: candidate.digest, review_digests: reviews.map(x => x.digest) })]);
const retrieved = cli('knowledgectl', ['retrieve', '--request', await request('query', { paths: ['example.txt'], task_tags: ['verification'], environment_tags: ['local'] })]);
assert.equal(retrieved.entries.length, 1); assert.equal(retrieved.entries[0].entry.digest, adopted.digest);
const status = loop(['status', '--loop-id', id]); assert.equal(status.handoff.freshness, 'FRESH');
const report = { result: 'PASS', plugin_root: pluginRoot, workspace, loop_id: id, handoff_digest: handoff.digest, proposal_ids: recap.proposal_ids, adopted_entry: adopted.entry_id, freshness: status.handoff.freshness, sessions: reviewReports, scope: 'Real local controller, evidence, review sessions and knowledge adoption; requested model aliases verified, backend identity not attested; no hardware or remote release.', transcript };
await writeFile(join(evidenceRoot, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, transcript: `${transcript.length} commands` }, null, 2));
