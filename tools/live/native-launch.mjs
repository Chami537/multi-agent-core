#!/usr/bin/env node
// Live evidence that the core launches native bridges by itself (docs/host-config.md). Billable: one minimal
// autonomous run per runner. Not part of npm test.
//
// No harness and no Host.launch substitution: the script only writes host configuration and admission registry
// entries from the 2026-12-02 live certification, registers a capability entry per runner (built from one
// non-billable control session of resolveEndpoint), and drives Runtime.create / start / tick with enforceAdmission.
//
// usage: node tools/live/native-launch.mjs [--out <dir>] [--runners claude,codex,copilot,antigravity] [--dist <dist>]
// Native binaries are looked up on PATH; MAC_<RUNNER>_BIN overrides (MAC_AGY_BIN for antigravity).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, a, i, all) => (a.startsWith('--') ? [...pairs, [a.slice(2), all[i + 1]]] : pairs), []));
const dist = resolve(args.dist ?? join(here, '../../dist'));
const out = resolve(args.out ?? mkdtempSync(join(tmpdir(), 'mac-native-launch-')));
const selected = (args.runners ?? 'claude,codex,copilot,antigravity').split(',');
mkdirSync(out, { recursive: true });

const { Runtime } = await import(join(dist, 'core/runtime.js'));
const { applyAdmissionRecord, defaultCertifiedAdmissions } = await import(join(dist, 'core/admission.js'));
const { resolveEndpoint } = await import(join(dist, 'core/endpoint.js'));
const { safeEnvironment } = await import(join(dist, 'host/manager.js'));

const home = homedir();
const which = name => spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
// An account home of its own whose entries link to the real account, so catalog snapshots stay out of the real HOME.
const linkedHome = (name, entries) => {
  const dir = join(out, 'accounts', name); mkdirSync(dir, { recursive: true });
  for (const entry of entries) {
    const real = join(home, entry);
    if (!existsSync(real)) continue;
    mkdirSync(dirname(join(dir, entry)), { recursive: true });
    if (!existsSync(join(dir, entry))) symlinkSync(real, join(dir, entry));
  }
  return dir;
};
const runners = {
  claude: { bin: process.env.MAC_CLAUDE_BIN ?? which('claude'), home: () => join(home, '.claude'), prefer: m => m.find(x => /haiku/.test(x.id)) },
  codex: { bin: process.env.MAC_CODEX_BIN ?? which('codex'), home: () => join(home, '.codex'), prefer: m => m.find(x => x.tier === 'low') },
  copilot: { bin: process.env.MAC_COPILOT_BIN ?? which('copilot'), home: () => linkedHome('copilot', ['.copilot', '.config/gh', '.cache/copilot']), prefer: m => m.find(x => x.id === 'auto') },
  antigravity: { bin: process.env.MAC_AGY_BIN ?? which('agy'), home: () => linkedHome('antigravity', ['.gemini']), prefer: m => m.find(x => x.tier === 'low') },
};

const record = { started_at: new Date().toISOString(), dist, out, host_config: {}, runs: [] };
const save = () => writeFileSync(join(out, 'evidence.json'), `${JSON.stringify(record, null, 2)}\n`);
const log = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts);

// One control session on the endpoint the core would launch, with the account environment it would get.
async function control(runner, hostConfig) {
  const endpoint = resolveEndpoint(runner, `${runner}-live`, hostConfig);
  const scratch = join(out, 'control', runner); mkdirSync(scratch, { recursive: true });
  const child = spawn(endpoint.command[0], endpoint.command.slice(1), { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'],
    // The same scrubbed environment (proxy/TLS pass-through included) and overrides the core gives a run.
    env: { ...safeEnvironment('/', scratch, scratch, scratch), ...endpoint.env, MAC_SESSION_KIND: 'control' } });
  let stderr = ''; child.stderr.on('data', c => { stderr += c; });
  const pending = new Map(); let id = 0;
  createInterface({ input: child.stdout }).on('line', line => { try { const m = JSON.parse(line); pending.get(m.id)?.(m); } catch { /* not a reply */ } });
  const call = (method, params = {}) => new Promise((ok, no) => {
    const i = ++id, timer = setTimeout(() => no(new Error(`${method} timed out; stderr: ${stderr}`)), 45_000);
    pending.set(i, m => { clearTimeout(timer); m.error ? no(new Error(`${method}: ${JSON.stringify(m.error)}`)) : ok(m.result); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
  });
  try {
    const initialize = await call('initialize', { protocol_versions: ['0.2'], host: { name: 'mac-live', version: '0' }, session_kind: 'control', conformance: false });
    const capabilities = await call('capabilities');
    const probe = await call('probe', { level: 'auth' });
    await call('shutdown').catch(() => null);
    return { endpoint, initialize, capabilities, probe };
  } finally { child.kill(); }
}
function entry(runner, { initialize, capabilities, probe }, admissionRecord) {
  const now = new Date().toISOString(), seen = new Set();
  const f = capabilities.features;
  const features = { read_only: { enforceable: f.read_only.enforceable }, usage: { streaming: f.usage.streaming, final_receipt: f.usage.final_receipt, fields: f.usage.fields },
    cancel: f.cancel, interaction: f.interaction, model_reporting: f.model_reporting, effort_reporting: f.effort_reporting, limits: f.limits, forbidden_enforcement: f.forbidden_enforcement };
  const models = capabilities.models.map(m => ({ id: m.id, tier: m.tier, tier_source: 'runner_default', preferred_for_tier: !seen.has(m.tier) && Boolean(seen.add(m.tier)), aliases: m.aliases ?? [],
    efforts: m.efforts.map(e => (typeof e === 'string' ? { effort: e, native: null } : { effort: e.effort, native: e.native ?? null })), default_effort: m.default_effort, availability: m.availability, verified_at: m.verified_at }));
  const cap = { id: runner, name: initialize.runner.name, protocol_version: initialize.protocol_version, impl_version: initialize.runner.impl_version, native_version: initialize.runner.native_version,
    admission: { status: 'admitted', suite: admissionRecord.suite, suite_version: admissionRecord.suite_version, protocol_version: admissionRecord.protocol_version, report_sha256: admissionRecord.report_sha256, artifact_sha256: admissionRecord.artifact_sha256, profiles: admissionRecord.profiles,
      revalidate_required: false, revalidate_deadline: null, safety_capabilities: 'active', suspended_at: null, admitted_at: admissionRecord.admitted_at ?? now },
    health: { status: probe.status === 'ok' ? 'healthy' : 'down', components: probe.components.map(c => ({ id: c.id, status: c.status, checked_at: probe.checked_at, detail: c.detail })) },
    features, accounts: [{ id: `${runner}-live`, status: probe.status === 'ok' ? 'available' : 'auth_down', quota: { state: 'ok', until: null, last_limit_hit_at: null },
      concurrency: { limit: 1, running: 0 }, features_delta: {}, admission: { status: 'admitted', features_sha256: '0'.repeat(64) }, models }] };
  return applyAdmissionRecord(cap, admissionRecord);
}
const git = (cwd, a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30_000 }).trim();
const preserve = async (run, kind) => {
  try {
    git(run.workspace, ['add', '-A']);
    if (git(run.workspace, ['status', '--porcelain'])) git(run.workspace, ['-c', 'user.name=mac', '-c', 'user.email=mac@localhost', 'commit', '-q', '-m', `${kind}: ${run.id}`]);
    return { state: 'saved', kind, sha: git(run.workspace, ['rev-parse', 'HEAD']), error: null };
  } catch (e) { return { state: 'failed', kind, sha: null, error: String(e) }; }
};

const hostConfig = {};
for (const runner of selected) {
  const spec = runners[runner];
  if (!spec) throw new Error(`unknown runner ${runner}`);
  if (!spec.bin) throw new Error(`${runner}: native CLI not found on PATH`);
  hostConfig[runner] = { nativeBin: resolve(spec.bin), accounts: { [`${runner}-live`]: spec.home() } };
}
record.host_config = hostConfig;
const hostConfigFile = join(out, 'host-config.json');
writeFileSync(hostConfigFile, `${JSON.stringify(hostConfig, null, 2)}\n`);
save();

const admissions = defaultCertifiedAdmissions({ runners: selected });
const admissionFile = join(out, 'admissions.json');
writeFileSync(admissionFile, `${JSON.stringify({ records: admissions }, null, 2)}\n`);

const registered = [];
// The runtime reads its host configuration and admission registry from MAC_HOST_CONFIG / MAC_ADMISSION_REGISTRY.
process.env.MAC_HOST_CONFIG = hostConfigFile;
process.env.MAC_ADMISSION_REGISTRY = admissionFile;
const rt = new Runtime({ root: join(out, 'runtime'), preserve, globalLimit: 1, runners: registered, enforceAdmission: true });
let failures = 0;
for (const runner of selected) {
  const item = { runner };
  record.runs.push(item);
  try {
    log(runner, 'control session');
    const ctl = await control(runner, hostConfig);
    item.endpoint = ctl.endpoint.command; item.probe = ctl.probe.status; item.native_version = ctl.initialize.runner.native_version;
    if (ctl.probe.status !== 'ok') throw new Error(`auth probe ${JSON.stringify(ctl.probe)}`);
    const cap = entry(runner, ctl, admissions.find(a => a.runner === runner)); registered.push(cap);
    const models = cap.accounts[0].models;
    const model = runners[runner].prefer(models) ?? models[0];
    const effort = model.efforts.find(e => e.effort === 'low')?.effort ?? 'default';
    const ws = join(out, 'workspaces', runner); mkdirSync(ws, { recursive: true });
    git(ws, ['init', '-q', '-b', 'main']); writeFileSync(join(ws, 'README.md'), '# live\n');
    git(ws, ['add', '.']); git(ws, ['-c', 'user.name=mac', '-c', 'user.email=mac@localhost', 'commit', '-q', '-m', 'base']);
    const run = rt.create({ runner, account: `${runner}-live`, model: model.id, reasoningEffort: effort, workspace: ws, timeouts: { total_s: 600, idle_s: 300 },
      prompt: 'Create a file named `hello.txt` in the current directory containing exactly the line `ok`, then reply with the single word: done' });
    Object.assign(item, { run_id: run.id, model: model.id, effort, resolved_native: run.resolvedNativeEffort });
    log(runner, 'run', run.id, model.id, effort);
    rt.start(run.id);
    const launch = JSON.parse(readFileSync(join(run.runDir, 'launches', readdirSync(join(run.runDir, 'launches'))[0]), 'utf8'));
    item.launched = { command: launch.command, MAC_ACCOUNT_HOME: launch.env.MAC_ACCOUNT_HOME, MAC_ACCOUNT_ID: launch.env.MAC_ACCOUNT_ID, PATH: launch.env.PATH, HOME: launch.env.HOME };
    const deadline = Date.now() + 660_000;
    for (;;) {
      await rt.tick();
      const r = rt.store.get(run.id);
      if (['done', 'failed', 'cancelled', 'interrupted', 'paused'].includes(r.state) && !r.finalizing) break;
      if (Date.now() > deadline) { rt.stop(run.id); }
      await delay(500);
    }
    const r = rt.store.get(run.id);
    const finished = rt.store.db.prepare("SELECT payload FROM activity WHERE run_id=? ORDER BY run_seq").all(run.id).map(x => JSON.parse(x.payload)).filter(e => e.type === 'run.finished').at(-1);
    Object.assign(item, { state: r.state, reason: r.reason, segment: r.segment, usage: r.usage, reported_model: r.reportedModel ?? null, reported_effort: r.reportedEffort ?? null,
      finished: finished ? { outcome: finished.data.outcome, error: finished.data.error, final_message: finished.data.final_message, usage: finished.data.usage } : null,
      hello_txt: existsSync(join(ws, 'hello.txt')) ? readFileSync(join(ws, 'hello.txt'), 'utf8') : null, preservation: r.preservation });
    log(runner, '→', r.state, r.reason ?? '', 'usage', JSON.stringify({ in: r.usage.input_tokens, out: r.usage.output_tokens, completeness: r.usage.completeness }));
    if (r.state !== 'done') failures++;
  } catch (e) { item.error = String(e?.stack ?? e); failures++; log(runner, 'ERROR', e); }
  save();
}
rt.close();
record.ended_at = new Date().toISOString(); save();
console.log(JSON.stringify(record.runs.map(r => ({ runner: r.runner, run_id: r.run_id, state: r.state, completeness: r.usage?.completeness, error: r.error })), null, 2));
console.log('evidence:', join(out, 'evidence.json'));
process.exit(failures ? 2 : 0);

