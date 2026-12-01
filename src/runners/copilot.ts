// GitHub Copilot CLI bridge endpoint (Runner Protocol 0.2, stdio binding). One process carries one session:
// a control session (capabilities/validate/probe) or one segment of a run, which drives one `copilot`
// prompt-mode process (`--output-format json`, prompt on stdin). Session handling lives in bridge.ts,
// translation and catalog/validation rules in copilot-map.ts.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { nativeCommand, serveBridge } from './bridge.js';
import { errorObject } from './claude-map.js';
import { binding, capabilities, checkStart, graceS, nativeArgs, nativeEnv, parseCatalog, readSnapshot, readSnapshots, tiers, Translator, usagePath, writeSnapshot,
  type BridgeOptions, type Catalog, type CatalogModel, type Tier } from './copilot-map.js';

const options: BridgeOptions = { copilotBin: 'copilot', passEnv: [], tiers: {} };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const flag = argv[i]!, value = argv[i + 1];
  const tier = flag === '--tier' && value ? /^([^=]+)=(.+)$/.exec(value) : null;
  if (flag === '--mac-runner') continue;
  if (flag === '--copilot-bin' && value) options.copilotBin = argv[++i]!;
  else if (flag === '--pass-env' && value) options.passEnv.push(argv[++i]!);
  else if (tier && (tiers as readonly string[]).includes(tier[2]!)) { options.tiers[tier[1]!] = tier[2] as Tier; i++; }
  else { process.stderr.write(`not_implemented: ${flag}${value === undefined ? '' : ` ${value}`}\n`); process.exit(64); }
}
const env = process.env;
let nativeVersion: string | null = null, catalog: Catalog | null = null;

function native(args: string[], timeout: number) {
  const command = nativeCommand(env, options.copilotBin);
  return spawnSync(command[0]!, [...command.slice(1), ...args], { cwd: '/', env: nativeEnv(env, options, null), encoding: 'utf8', timeout, killSignal: 'SIGKILL', input: '' });
}

function lookupVersion(): string | null {
  try {
    const result = native(['--version'], 5_000);
    return result.status === 0 ? /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(result.stdout)?.[0]?.replace(/\.$/, '') ?? null : null;
  } catch { return null; }
}

interface ServerReply { result?: unknown; error?: { code?: number; message?: string } }
interface ServerResult { ok: boolean; timedOut: boolean; spawnError: string | null; code: number | null; signal: string | null; replies: Record<string, ServerReply>; rawOut: string; stderr: string }

// Runs `copilot --headless --stdio --no-auto-update` from `/` in a short-lived helper so the synchronous
// capabilities/probe handlers enforce one total deadline, drive Content-Length JSON-RPC requests one at a time
// (copilot disconnects immediately on stdin EOF), and sweep the entire server process tree before returning.
const serverHelper = `
const { spawn } = require('node:child_process');
const { readdirSync, readFileSync } = require('node:fs');
const cfg = JSON.parse(readFileSync(0, 'utf8'));
const child = spawn(cfg.cmd[0], cfg.cmd.slice(1), { cwd: '/', env: cfg.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
let buf = Buffer.alloc(0), rawOut = '', stderr = '', timedOut = false, spawnError = null, finishing = false, done = false, closed = false;
let exitCode = null, exitSignal = null;
const replies = {}, waiters = new Map(), tracked = new Map();
const procInfo = pid => {
  try {
    const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
  } catch { return null; }
};
const processes = () => {
  const table = new Map();
  try {
    for (const name of readdirSync('/proc')) if (/^\\d+$/.test(name)) { const info = procInfo(Number(name)); if (info && info.state !== 'Z') table.set(Number(name), info); }
  } catch {}
  return table;
};
const childStart = child.pid ? procInfo(child.pid)?.start ?? null : null;
const childReused = table => {
  if (!child.pid || childStart === null) return false;
  const info = table.get(child.pid);
  return Boolean(info && info.start !== childStart);
};
const inGroup = (pid, info, reused) => !reused && child.pid && childStart !== null && info.group === child.pid && BigInt(info.start) >= BigInt(childStart);
const track = (table = processes()) => {
  if (!child.pid) return;
  const reused = childReused(table);
  const frontier = [child.pid];
  for (const [pid, start] of tracked) if (table.get(pid)?.start === start) frontier.push(pid);
  for (const [pid, info] of table) {
    if (pid !== process.pid && inGroup(pid, info, reused) && tracked.get(pid) !== info.start) {
      tracked.set(pid, info.start);
      frontier.push(pid);
    }
  }
  const seen = new Set(frontier);
  while (frontier.length) {
    const parent = frontier.pop();
    for (const [pid, info] of table) {
      if (info.parent === parent && tracked.get(pid) !== info.start) {
        tracked.set(pid, info.start);
        if (!seen.has(pid)) { seen.add(pid); frontier.push(pid); }
      }
    }
  }
};
const leftovers = (table = processes()) => {
  const reused = childReused(table);
  const out = [];
  for (const [pid, info] of table) {
    if (pid === process.pid) continue;
    const isChild = pid === child.pid && childStart !== null && info.start === childStart;
    const isTracked = tracked.get(pid) === info.start;
    if (isChild || isTracked || inGroup(pid, info, reused)) out.push(pid);
  }
  return out;
};
const sweep = async () => {
  track();
  for (let attempt = 0; attempt < 50; attempt++) {
    const table = processes();
    track(table);
    const victims = leftovers(table);
    if (!victims.length) return;
    for (const pid of victims) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      if (table.get(pid)?.group === pid && pid !== process.pid) try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    await new Promise(r => setTimeout(r, 20));
  }
};
const destroyStreams = () => {
  try { child.stdin.destroy(); } catch {}
  try { child.stdout.destroy(); } catch {}
  try { child.stderr.destroy(); } catch {}
};
const deadline = Date.now() + cfg.timeoutMs;
const poll = setInterval(() => track(), 25);
poll.unref();
track();
const finish = async (code, signal) => {
  if (finishing) return; finishing = true;
  clearTimeout(timer); clearInterval(poll);
  for (const r of waiters.values()) r(null); waiters.clear();
  if (timedOut && child.pid) {
    track();
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
  await sweep();
  destroyStreams();
  if (!done) {
    done = true;
    process.stdout.write(JSON.stringify({ ok: !timedOut && !spawnError && code === 0, timedOut, spawnError, code, signal, replies, rawOut, stderr }), () => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  }
};
const timer = setTimeout(() => { timedOut = true; void finish(null, 'SIGKILL'); }, cfg.timeoutMs);
child.on('error', e => { spawnError = String(e.message || e); if (!child.pid) void finish(null, null); });
child.stderr.on('data', c => { stderr = (stderr + c.toString('utf8')).slice(-4096); });
child.stdout.on('data', c => {
  rawOut = (rawOut + c.toString('utf8')).slice(-4096);
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const h = buf.indexOf('\\r\\n\\r\\n');
    if (h < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, h).toString('utf8'));
    if (!m) { buf = buf.subarray(h + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < h + 4 + len) return;
    let msg = null;
    try { msg = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString('utf8')); } catch {}
    buf = buf.subarray(h + 4 + len);
    if (msg && msg.id !== undefined && waiters.has(msg.id)) { track(); const r = waiters.get(msg.id); waiters.delete(msg.id); r(msg); }
  }
});
child.on('exit', (code, signal) => {
  exitCode = code; exitSignal = signal; clearInterval(poll);
  if (!closed) setTimeout(() => { if (!finishing) void finish(exitCode, exitSignal); }, 500).unref();
});
child.on('close', (code, signal) => {
  closed = true;
  void finish(code, signal);
});
const send = (id, method) => new Promise(resolve => {
  waiters.set(id, resolve);
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }));
  try { child.stdin.write('Content-Length: ' + body.length + '\\r\\n\\r\\n'); child.stdin.write(body); } catch { waiters.delete(id); resolve(null); }
});
(async () => {
  let id = 1;
  for (const method of ['connect', ...cfg.methods]) {
    const msg = await send(id++, method);
    if (!msg || timedOut) break;
    replies[method] = msg;
    track();
  }
  if (!timedOut && !finishing) {
    track();
    const settleMs = Math.min(20, Math.max(0, deadline - Date.now() - 500));
    if (settleMs > 0) {
      await new Promise(r => setTimeout(r, settleMs));
      track();
    }
  }
  try { child.stdin.end(); } catch {}
})();
`;

function serverQuery(methods: string[], timeoutMs: number): ServerResult {
  const command = nativeCommand(env, options.copilotBin);
  const payload = { cmd: [...command, '--headless', '--stdio', '--no-auto-update'], env: nativeEnv(env, options, null), methods, timeoutMs };
  const res = spawnSync(process.execPath, ['-e', serverHelper], { input: JSON.stringify(payload), encoding: 'utf8', timeout: timeoutMs + 2_000, killSignal: 'SIGKILL' });
  try { return JSON.parse(res.stdout) as ServerResult; }
  catch { return { ok: false, timedOut: res.signal === 'SIGKILL', spawnError: res.error?.message ?? null, code: res.status, signal: res.signal, replies: {}, rawOut: res.stdout ?? '', stderr: res.stderr ?? '' }; }
}

const catalogBudgetMs = 25_000;
function queryCatalog(): Catalog {
  if (catalog) return catalog;
  const res = serverQuery(['models.list'], catalogBudgetMs);
  const reply = res.replies['models.list'];
  if (res.timedOut) catalog = { ok: false, models: [], fetched_at: null, note: 'models.list failed: timed out' };
  else if (reply?.error) catalog = { ok: false, models: [], fetched_at: null, note: `models.list failed: ${reply.error.message ?? JSON.stringify(reply.error)}` };
  else if (reply && 'result' in reply) catalog = parseCatalog(reply.result, options, new Date().toISOString());
  else {
    const detail = [res.spawnError, res.stderr, res.rawOut].filter(Boolean).join('\n').trim() || `exit ${res.code ?? res.signal}`;
    catalog = { ok: false, models: [], fetched_at: null, note: `models.list failed: ${detail}` };
  }
  try { writeSnapshot(env, catalog, binding(nativeVersion, options)); } catch (e) { process.stderr.write(`catalog snapshot not written: ${String(e)}\n`); }
  return catalog;
}

function validate(params: Record<string, unknown>): ReturnType<typeof checkStart> {
  return checkStart(params, env, catalog ?? readSnapshot(env, binding(nativeVersion, options)) ?? { ok: false, models: [], fetched_at: null,
    note: 'no catalog snapshot for this account and native version; capabilities has not been queried' }, true);
}

function checkRun(params: Record<string, unknown>): ReturnType<typeof checkStart> {
  const generations = readSnapshots(env, binding(nativeVersion, options));
  if (!generations.length) return checkStart(params, env, queryCatalog());
  const checked = generations.map(g => checkStart(params, env, g));
  return checked.find(c => !c.violations.length) ?? checked[0]!;
}

function resolveModel(start: ReturnType<typeof checkStart>['start']): CatalogModel | null {
  const gens = catalog?.ok ? [catalog, ...readSnapshots(env, binding(nativeVersion, options))] : readSnapshots(env, binding(nativeVersion, options));
  for (const g of gens) {
    if (!checkStart(start as unknown as Record<string, unknown>, env, g).violations.length) {
      const m = g.models.find(entry => entry.id === start.model.id);
      if (m) return m;
    }
  }
  return gens[0]?.models.find(entry => entry.id === start.model.id) ?? null;
}

function probeAuth(): Record<string, unknown> {
  const checkedAt = new Date().toISOString();
  const res = serverQuery(['account.getCurrentAuth'], 12_000);
  if (res.timedOut) {
    return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
      components: [{ id: 'auth', status: 'unknown', detail: 'account.getCurrentAuth timed out',
        error: errorObject('runner_internal', 'account.getCurrentAuth timed out', { code: null, status: null, excerpt: 'account.getCurrentAuth timed out' }, { classified_by: 'exit_code', resets_at_from: null }) }] };
  }
  const reply = res.replies['account.getCurrentAuth'];
  if (reply && 'result' in reply && reply.result && typeof reply.result === 'object') {
    const authInfo = (reply.result as Record<string, unknown>).authInfo;
    if (authInfo && typeof authInfo === 'object') {
      const type = typeof (authInfo as Record<string, unknown>).type === 'string' ? (authInfo as Record<string, unknown>).type : 'configured';
      return { level: 'auth', status: 'ok', billable: false, observed: null, checked_at: checkedAt,
        components: [{ id: 'auth', status: 'ok', detail: `signed in (${type})`, error: null }] };
    }
    return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
      components: [{ id: 'auth', status: 'failed', detail: 'not signed in',
        error: errorObject('auth_failed', 'not signed in', { code: null, status: null, excerpt: JSON.stringify(reply.result) }, { classified_by: 'structured', resets_at_from: null }) }] };
  }
  const excerpt = [reply?.error?.message, res.spawnError, res.stderr, res.rawOut].filter(Boolean).join('\n').trim() || `exit ${res.code ?? res.signal}`;
  return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
    components: [{ id: 'auth', status: 'unknown', detail: 'copilot server gave no answer',
      error: errorObject('runner_internal', 'copilot server gave no answer', { code: res.code === null ? res.signal : String(res.code), status: null, excerpt }, { classified_by: 'exit_code', resets_at_from: null }) }] };
}

serveBridge({
  graceS,
  initialize: () => { nativeVersion = lookupVersion(); return { ...capabilities(env, nativeVersion, { ok: true, models: [], fetched_at: null, note: null }).runner as object }; },
  capabilities: () => capabilities(env, nativeVersion, queryCatalog()),
  check: (params, partial) => (partial ? validate(params) : checkRun(params)),
  probe: () => probeAuth(),
  prepare: (start, emit) => {
    const sessionId = start.resume?.token ?? randomUUID();
    const model = resolveModel(start);
    return {
      argv: [...nativeCommand(env, options.copilotBin), ...nativeArgs(start, sessionId, model)],
      env: nativeEnv(env, options, start),
      stdin: start.resume ? start.resume.input.text : start.prompt.text,
      nativeSessionId: sessionId,
      translator: new Translator({ start, sessionId, nativeVersion, model,
        readUsage: () => { const p = usagePath(start); return existsSync(p) ? readFileSync(p, 'utf8') : null; } }, emit),
    };
  },
});
