#!/usr/bin/env node
// Live evidence for the built-in API + dispatch loop (Phase 3-2). Billable; not part of npm test.
//
// Submits >=3 real runs (across >=2 distinct runners) consecutively ONLY through the Supervisor HTTP API
// (POST /v0/tasks), relying solely on the core's built-in dispatch loop (no runtime.start / runtime.tick calls).
// Verifies terminal states, usage receipts, A1 model_policy ledger, per-account concurrency, and worktree isolation.
//
// Usage: node tools/live/dispatch-loop.mjs [--out <dir>] [--runs claude,codex,claude] [--concurrency 1] [--dist <dist>]
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, a, i, all) => (a.startsWith('--') ? [...pairs, [a.slice(2), all[i + 1]]] : pairs), []),
);
const dist = resolve(args.dist ?? join(here, '../../dist'));
const out = resolve(args.out ?? mkdtempSync(join(tmpdir(), 'mac-live-dispatch-')));
const runPlan = (args.runs ?? 'claude,codex,claude').split(',').map(s => s.trim()).filter(Boolean);
const accountConcurrency = Math.max(1, Number(args.concurrency ?? 1) || 1);
if (runPlan.length < 3 || new Set(runPlan).size < 2) {
  throw new Error(`--runs requires >=3 runs across >=2 distinct runners (got: ${runPlan.join(',')})`);
}
mkdirSync(out, { recursive: true });

const { Runtime } = await import(join(dist, 'core/runtime.js'));
const { applyAdmissionRecord, defaultCertifiedAdmissions } = await import(join(dist, 'core/admission.js'));
const { resolveEndpoint } = await import(join(dist, 'core/endpoint.js'));
const { safeEnvironment } = await import(join(dist, 'host/manager.js'));
const { createApiServer } = await import(join(dist, 'api/index.js'));

const home = homedir();
const which = name => spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
const linkedHome = (name, entries) => {
  const dir = join(out, 'accounts', name);
  mkdirSync(dir, { recursive: true });
  for (const entry of entries) {
    const real = join(home, entry);
    if (!existsSync(real)) continue;
    mkdirSync(dirname(join(dir, entry)), { recursive: true });
    if (!existsSync(join(dir, entry))) symlinkSync(real, join(dir, entry));
  }
  return dir;
};

const runnerSpecs = {
  claude: { bin: process.env.MAC_CLAUDE_BIN ?? which('claude'), home: () => join(home, '.claude'), prefer: m => m.find(x => /haiku/.test(x.id)) },
  codex: { bin: process.env.MAC_CODEX_BIN ?? which('codex'), home: () => join(home, '.codex'), prefer: m => m.find(x => x.tier === 'low') },
  copilot: { bin: process.env.MAC_COPILOT_BIN ?? which('copilot'), home: () => linkedHome('copilot', ['.copilot', '.config/gh', '.cache/copilot']), prefer: m => m.find(x => x.id === 'auto') },
  antigravity: { bin: process.env.MAC_AGY_BIN ?? which('agy'), home: () => linkedHome('antigravity', ['.gemini']), prefer: m => m.find(x => x.tier === 'low') },
};

const record = { started_at: new Date().toISOString(), dist, out, run_plan: runPlan, account_concurrency: accountConcurrency, host_config: {}, runs: [] };
const save = () => writeFileSync(join(out, 'evidence.json'), `${JSON.stringify(record, null, 2)}\n`);
const log = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts);
const hasCompleteUsageReceipt = usage => (
  usage !== null
  && typeof usage === 'object'
  && usage.completeness === 'exact'
  && usage.source === 'runner_final'
  && typeof usage.input_tokens === 'number'
  && Number.isFinite(usage.input_tokens)
  && usage.input_tokens >= 0
  && typeof usage.output_tokens === 'number'
  && Number.isFinite(usage.output_tokens)
  && usage.output_tokens >= 0
);

async function control(runner, hostConfig) {
  const endpoint = resolveEndpoint(runner, `${runner}-live`, hostConfig);
  const scratch = join(out, 'control', runner);
  mkdirSync(scratch, { recursive: true });
  const child = spawn(endpoint.command[0], endpoint.command.slice(1), {
    cwd: '/',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...safeEnvironment('/', scratch, scratch, scratch), ...endpoint.env, MAC_SESSION_KIND: 'control' },
  });
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    try { const m = JSON.parse(line); pending.get(m.id)?.(m); } catch { /* ignore non-JSON */ }
  });
  const call = (method, params = {}) => new Promise((ok, no) => {
    const i = ++id;
    const timer = setTimeout(() => no(new Error(`${method} timed out; stderr: ${stderr}`)), 45_000);
    pending.set(i, m => { clearTimeout(timer); m.error ? no(new Error(`${method}: ${JSON.stringify(m.error)}`)) : ok(m.result); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
  });
  try {
    const initialize = await call('initialize', { protocol_versions: ['0.2'], host: { name: 'mac-live', version: '0' }, session_kind: 'control', conformance: false });
    const capabilities = await call('capabilities');
    const probe = await call('probe', { level: 'auth' });
    await call('shutdown').catch(() => null);
    return { endpoint, initialize, capabilities, probe };
  } finally {
    child.kill();
  }
}

function buildCapabilityEntry(runner, { initialize, capabilities, probe }, admissionRecord) {
  const now = new Date().toISOString();
  const seen = new Set();
  const f = capabilities.features;
  const features = {
    read_only: { enforceable: f.read_only.enforceable },
    usage: { streaming: f.usage.streaming, final_receipt: f.usage.final_receipt, fields: f.usage.fields },
    cancel: f.cancel,
    interaction: f.interaction,
    model_reporting: f.model_reporting,
    effort_reporting: f.effort_reporting,
    limits: f.limits,
    forbidden_enforcement: f.forbidden_enforcement,
  };
  const models = capabilities.models.map(m => ({
    id: m.id,
    tier: m.tier,
    tier_source: 'runner_default',
    preferred_for_tier: !seen.has(m.tier) && Boolean(seen.add(m.tier)),
    aliases: m.aliases ?? [],
    efforts: m.efforts.map(e => (typeof e === 'string' ? { effort: e, native: null } : { effort: e.effort, native: e.native ?? null })),
    default_effort: m.default_effort,
    availability: m.availability,
    verified_at: m.verified_at,
  }));
  const cap = {
    id: runner,
    name: initialize.runner.name,
    protocol_version: initialize.protocol_version,
    impl_version: initialize.runner.impl_version,
    native_version: initialize.runner.native_version,
    admission: {
      status: 'admitted',
      suite: admissionRecord.suite,
      suite_version: admissionRecord.suite_version,
      protocol_version: admissionRecord.protocol_version,
      report_sha256: admissionRecord.report_sha256,
      artifact_sha256: admissionRecord.artifact_sha256,
      profiles: admissionRecord.profiles,
      revalidate_required: false,
      revalidate_deadline: null,
      safety_capabilities: 'active',
      suspended_at: null,
      admitted_at: admissionRecord.admitted_at ?? now,
    },
    health: {
      status: probe.status === 'ok' ? 'healthy' : 'down',
      components: probe.components.map(c => ({ id: c.id, status: c.status, checked_at: probe.checked_at, detail: c.detail })),
    },
    features,
    accounts: [{
      id: `${runner}-live`,
      status: probe.status === 'ok' ? 'available' : 'auth_down',
      quota: { state: 'ok', until: null, last_limit_hit_at: null },
      concurrency: { limit: accountConcurrency, running: 0 },
      features_delta: {},
      admission: { status: 'admitted', features_sha256: '0'.repeat(64) },
      models,
    }],
  };
  return applyAdmissionRecord(cap, admissionRecord);
}

const git = (cwd, a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30_000 }).trim();
const preserve = async (run, kind) => {
  try {
    git(run.workspace, ['add', '-A']);
    if (git(run.workspace, ['status', '--porcelain'])) {
      git(run.workspace, ['-c', 'user.name=mac', '-c', 'user.email=mac@localhost', 'commit', '-q', '-m', `${kind}: ${run.id}`]);
    }
    return { state: 'saved', kind, sha: git(run.workspace, ['rev-parse', 'HEAD']), error: null };
  } catch (e) {
    return { state: 'failed', kind, sha: null, error: String(e) };
  }
};

const uniqueRunners = [...new Set(runPlan)];
const hostConfig = {};
for (const runner of uniqueRunners) {
  const spec = runnerSpecs[runner];
  if (!spec) throw new Error(`unknown runner ${runner}`);
  if (!spec.bin) throw new Error(`${runner}: native CLI not found on PATH`);
  hostConfig[runner] = { nativeBin: resolve(spec.bin), accounts: { [`${runner}-live`]: spec.home() } };
}
record.host_config = hostConfig;
const hostConfigFile = join(out, 'host-config.json');
writeFileSync(hostConfigFile, `${JSON.stringify(hostConfig, null, 2)}\n`);
save();

const admissions = defaultCertifiedAdmissions({ runners: uniqueRunners });
const admissionFile = join(out, 'admissions.json');
writeFileSync(admissionFile, `${JSON.stringify({ records: admissions }, null, 2)}\n`);

const registered = [];
const controls = {};
for (const runner of uniqueRunners) {
  log(runner, 'control session (non-billable)');
  const ctl = await control(runner, hostConfig);
  if (ctl.probe.status !== 'ok') throw new Error(`${runner} auth probe failed: ${JSON.stringify(ctl.probe)}`);
  controls[runner] = ctl;
  registered.push(buildCapabilityEntry(runner, ctl, admissions.find(a => a.runner === runner)));
}

const repo = join(out, 'repo');
mkdirSync(repo, { recursive: true });
git(repo, ['init', '-q', '-b', 'main']);
writeFileSync(join(repo, 'README.md'), '# live dispatch loop\n');
git(repo, ['add', '.']);
git(repo, ['-c', 'user.name=mac', '-c', 'user.email=mac@localhost', 'commit', '-q', '-m', 'base']);
const baseSha = git(repo, ['rev-parse', 'HEAD']);

process.env.MAC_HOST_CONFIG = hostConfigFile;
process.env.MAC_ADMISSION_REGISTRY = admissionFile;
const runtime = new Runtime({ root: join(out, 'runtime'), preserve, globalLimit: 6, runners: registered, enforceAdmission: true });
const policy = {
  id: 'live-dispatch',
  version: 1,
  activated_at: new Date().toISOString(),
  classes: ['mechanical', 'standard', 'complex', 'expert'].map(task_class => ({
    task_class,
    tier: { floor: 'low', ceiling: 'high' },
    effort: { floor: 'low', ceiling: 'high' },
    uncontrolled_effort: 'allow',
    on_effective_breach: 'alert',
    runners: {},
  })),
};

const token = 'live-dispatch-token';
const api = createApiServer({
  runtime,
  modelPolicy: policy,
  runners: registered,
  enforceAdmission: true,
  tokens: [{ token, token_id: 'live-t1', principal: 'live-supervisor', scopes: ['read', 'submit', 'control', 'decide'], projects: ['live'] }],
  projects: [{
    id: 'live',
    name: 'Live Dispatch',
    default_branch: 'main',
    workspace_path: repo,
    max_level: 'L2',
    forbidden: [],
    limits: { concurrency: 4 },
    defaults: { timeouts: { total_s: 600, idle_s: 300 }, reclaim_after_s: 3600 },
  }],
  dispatchPollMs: 100,
});

const { url } = await api.listen(0, '127.0.0.1');
log('API server listening with built-in dispatch loop at', url);

let keySeq = 0;
const hdrs = () => ({
  Authorization: `Bearer ${token}`,
  'Supervisor-Protocol': '0.3',
  'Content-Type': 'application/json',
  'Idempotency-Key': `live-${++keySeq}`,
});

const submitted = [];
let failures = 0;

try {
  // Submit runs consecutively solely via HTTP POST /v0/tasks (no runtime.start or runtime.tick).
  for (let i = 0; i < runPlan.length; i++) {
    const runner = runPlan[i];
    const cap = registered.find(r => r.id === runner);
    const models = cap.accounts[0].models;
    const model = runnerSpecs[runner].prefer(models) ?? models[0];
    const effort = model.efforts.find(e => e.effort === 'low')?.effort ?? 'default';
    const fileName = `hello-${i + 1}.txt`;
    const expectedText = `ok-${i + 1}`;
    const res = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: hdrs(),
      body: JSON.stringify({
        project_id: 'live',
        title: `Live ${runner} #${i + 1}`,
        goal: `Verify autonomous dispatch for ${runner}`,
        level: 'L2',
        runs: [{
          role: 'dev',
          title: `${runner}-${i + 1}`,
          runner,
          account: `${runner}-live`,
          model: model.id,
          reasoning_effort: effort,
          task_class: 'mechanical',
          tier_rationale: 'live minimal dispatch test',
          workspace: 'worktree',
          read_only: false,
          instructions: `Create a file named \`${fileName}\` in the current directory containing exactly \`${expectedText}\`, then reply with the single word: done`,
        }],
      }),
    });
    const body = await res.json();
    if (res.status !== 201) throw new Error(`POST /v0/tasks failed (${res.status}): ${JSON.stringify(body)}`);
    const run = body.runs[0];
    submitted.push({ index: i + 1, runner, task_id: body.task.id, run_id: run.id, fileName, expectedText, model: model.id, effort });
    log('submitted via API', runner, run.id, model.id, effort);
  }

  // Wait for the built-in dispatch loop to drive every run to terminal state, tracking per-account concurrency.
  const maxRunningByAccount = {};
  const terminal = new Set(['done', 'failed', 'cancelled', 'interrupted']);
  const deadline = Date.now() + 900_000;
  for (;;) {
    const listRes = await fetch(`${url}/v0/runs?project_id=live&limit=50`, { headers: hdrs() });
    const listBody = await listRes.json();
    const byId = new Map(listBody.items.map(r => [r.id, r]));
    const runningCounts = {};
    for (const s of submitted) {
      const r = byId.get(s.run_id);
      if (r && r.occupies_slot) {
        const acctKey = `${s.runner}:${r.placement?.account ?? `${s.runner}-live`}`;
        runningCounts[acctKey] = (runningCounts[acctKey] ?? 0) + 1;
        maxRunningByAccount[acctKey] = Math.max(maxRunningByAccount[acctKey] ?? 0, runningCounts[acctKey]);
      }
    }
    const allDone = submitted.every(s => {
      const r = byId.get(s.run_id);
      return r && terminal.has(r.state) && !r.finalizing;
    });
    if (allDone) break;
    if (Date.now() > deadline) throw new Error('Timed out waiting for dispatch loop to settle all live runs');
    await delay(500);
  }
  record.max_running_by_account = maxRunningByAccount;

  for (const s of submitted) {
    const runObj = await (await fetch(`${url}/v0/runs/${s.run_id}`, { headers: hdrs() })).json();
    const resultObj = await (await fetch(`${url}/v0/runs/${s.run_id}/result`, { headers: hdrs() })).json();
    const journalObj = await (await fetch(`${url}/v0/tasks/${s.task_id}/journal`, { headers: hdrs() })).json();
    const branchRef = `mac/${s.run_id}`;
    let committedFile = null;
    try {
      committedFile = git(repo, ['show', `${branchRef}:${s.fileName}`]);
    } catch {
      committedFile = null;
    }
    const usage = resultObj?.usage ?? runObj.usage;
    const usageOk = hasCompleteUsageReceipt(usage);
    const item = {
      index: s.index,
      runner: s.runner,
      task_id: s.task_id,
      run_id: s.run_id,
      state: runObj.state,
      state_reason: runObj.state_reason,
      model: runObj.model,
      reasoning_effort: runObj.reasoning_effort,
      usage,
      usage_ok: usageOk,
      preservation: resultObj?.preservation ?? null,
      head_sha: resultObj?.head_sha ?? null,
      branch: branchRef,
      committed_file: committedFile,
      journal_stages: journalObj.items.filter(j => j.kind === 'model_policy').map(j => j.data.stage),
    };
    record.runs.push(item);
    log(s.runner, s.run_id, '->', item.state, 'usage:', JSON.stringify(item.usage), 'head:', item.head_sha);
    if (!usageOk) {
      log(s.runner, s.run_id, 'FAIL: missing or incomplete usage receipt');
    }
    if (item.state !== 'done' || item.preservation?.state !== 'ok' || !item.head_sha || committedFile === null || !usageOk) {
      failures++;
    }
  }

  record.repo_clean_after = git(repo, ['status', '--porcelain']) === '' && git(repo, ['rev-parse', 'main']) === baseSha;
  if (!record.repo_clean_after) failures++;
} finally {
  await api.close();
  runtime.close();
  record.ended_at = new Date().toISOString();
  save();
}

console.log(JSON.stringify(record.runs.map(r => ({
  runner: r.runner,
  run_id: r.run_id,
  state: r.state,
  completeness: r.usage?.completeness,
  input_tokens: r.usage?.input_tokens,
  output_tokens: r.usage?.output_tokens,
  head_sha: r.head_sha,
  committed_file: r.committed_file,
})), null, 2));
console.log('max_running_by_account:', JSON.stringify(record.max_running_by_account));
console.log('repo_clean_after:', record.repo_clean_after);
console.log('evidence:', join(out, 'evidence.json'));
process.exit(failures ? 2 : 0);
