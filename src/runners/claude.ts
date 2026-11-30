// Claude Code bridge endpoint (Runner Protocol 0.2, stdio binding). One process carries one session:
// a control session (capabilities/validate/probe) or one segment of a run, which drives exactly one
// `claude -p --output-format stream-json` process. Translation lives in claude-map.ts.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { StartParams } from '../core/types.js';
import { redact } from '../host/logs.js';
import { processInfo } from '../host/process.js';
import { capabilities, checkStart, errorObject, gatewayInUse, graceS, nativeArgs, nativeCommand, nativeEnv, permissionModes, RpcError, strict, Translator, type BridgeOptions } from './claude-map.js';

const options: BridgeOptions = { claudeBin: 'claude', permissionMode: 'bypassPermissions', passEnv: [] };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const flag = argv[i]!, value = argv[i + 1];
  if (flag === '--mac-runner') continue;
  if (flag === '--claude-bin' && value) options.claudeBin = argv[++i]!;
  else if (flag === '--permission-mode' && (permissionModes as readonly string[]).includes(value ?? '')) options.permissionMode = argv[++i]!;
  else if (flag === '--pass-env' && value) options.passEnv.push(argv[++i]!);
  else { process.stderr.write(`not_implemented: ${flag}\n`); process.exit(64); }
}
const env = process.env;
let initialized = false, started = false, finished = false, cancelling = false, exitWhenFinished = false;
let sessionKind: 'control' | 'run' = env.MAC_SESSION_KIND === 'run' ? 'run' : 'control';
let seq = 0, nativeVersion: string | null = null, params: StartParams | null = null, translator: Translator | null = null;
let child: ChildProcessWithoutNullStreams | null = null, spawnError: string | null = null, stderrTail = '';
let rawFd: number | null = env.MAC_RAW_FD === '3' ? 3 : null;
const timers: NodeJS.Timeout[] = [];
// stdout is a pipe the host may read asynchronously; exiting before it drains truncates long lines.
function exit(code: number): void { process.stdout.write('', () => process.exit(code)); setTimeout(() => process.exit(code), 2_000).unref(); }
function send(value: unknown): void { process.stdout.write(`${JSON.stringify(value)}\n`); }
function event(type: string, data: Record<string, unknown>): void { if (!finished) send({ jsonrpc: '2.0', method: 'event', params: { seq: ++seq, ts: new Date().toISOString(), type, data } }); }
function raw(chunk: Buffer): void {
  if (rawFd === null) return;
  try { writeSync(rawFd, chunk); } catch { rawFd = null; process.stderr.write('raw capture fd 3 unavailable; raw output dropped\n'); }
}

// Claude's Bash tool runs commands in their own sessions (setsid), so the native tree is followed by
// parent pid and remembered by (pid, start time); orphans left in our own group are swept as well.
const tracked = new Map<number, string>();
function processes(): Map<number, NonNullable<ReturnType<typeof processInfo>>> {
  const table = new Map<number, NonNullable<ReturnType<typeof processInfo>>>();
  for (const name of readdirSync('/proc')) if (/^\d+$/.test(name)) { const info = processInfo(Number(name)); if (info && info.state !== 'Z') table.set(Number(name), info); }
  return table;
}
function track(table = processes()): void {
  if (!child?.pid) return;
  const frontier = [child.pid];
  while (frontier.length) {
    const parent = frontier.pop()!;
    for (const [pid, info] of table) if (info.parent === parent && tracked.get(pid) !== info.start) { tracked.set(pid, info.start); frontier.push(pid); }
  }
}
function leftovers(table = processes()): number[] {
  const leader = processInfo(process.pid)?.group === process.pid;
  return [...table].filter(([pid, info]) => pid !== process.pid && (tracked.get(pid) === info.start || (leader && info.group === process.pid))).map(([pid]) => pid);
}
async function sweep(): Promise<void> {
  const table = processes(); track(table);
  for (let attempt = 0; attempt < 50; attempt++) {
    const victims = leftovers();
    if (!victims.length) return;
    for (const pid of victims) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      if (table.get(pid)?.group === pid && pid !== process.pid) try { process.kill(-pid, 'SIGKILL'); } catch { /* group already empty */ }
    }
    await delay(20);
  }
}

let finishing = false, nativeExit: { code: number | null; signal: string | null } | null = null;
async function nativeDone(code: number | null, signal: string | null): Promise<void> {
  if (finishing || !translator || !params) return;
  finishing = true;
  for (const timer of timers) clearTimeout(timer);
  await sweep();
  const fin = translator.finish({ code, signal, cancelled: cancelling, spawnError, stderr: stderrTail }, params.interaction === 'interactive');
  event('run.finished', fin as unknown as Record<string, unknown>);
  finished = true;
  if (exitWhenFinished) exit(0);
}
function launch(s: StartParams, sessionId: string): void {
  const nativeEnvironment = nativeEnv(env, options, s);
  translator = new Translator({ start: s, sessionId, nativeVersion, gateway: gatewayInUse(nativeEnvironment) }, event);
  const command = nativeCommand(env, options);
  const proc = spawn(command[0]!, [...command.slice(1), ...nativeArgs(s, sessionId, options)], { cwd: s.workspace.cwd, env: nativeEnvironment, stdio: ['pipe', 'pipe', 'pipe'] });
  child = proc;
  let closed = false;
  const poll = setInterval(() => track(), 200);
  const done = () => { if (nativeExit) void nativeDone(nativeExit.code, nativeExit.signal); };
  // A failed spawn emits no 'exit', and its 'close' trails the terminal event; stop the poll here.
  proc.on('error', error => { spawnError = String(error.message); if (!proc.pid) { clearInterval(poll); nativeExit = { code: null, signal: null }; done(); } });
  proc.stdin.on('error', () => { /* native exited before reading its prompt; its exit is reported instead */ });
  proc.stdin.end(s.resume ? s.resume.input.text : s.prompt.text);
  proc.stdout.on('data', raw);
  proc.stderr.on('data', (chunk: Buffer) => {
    raw(chunk); stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192);
    if (rawFd === null) process.stderr.write(redact(chunk.toString('utf8')));
  });
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', line => { if (!finished) translator!.line(line); });
  // Wait for stdout to drain, but a grandchild holding the pipe must not delay the terminal event.
  proc.on('close', () => { closed = true; clearInterval(poll); done(); });
  proc.on('exit', (code, signal) => {
    nativeExit = { code, signal }; clearInterval(poll);
    if (!closed) timers.push(setTimeout(() => { proc.stdout.destroy(); proc.stderr.destroy(); done(); }, 1_000));
  });
}
// SIGTERM, run.cancel and stdin EOF are the same cancellation (§9.5): TERM the native, KILL its tree
// before the declared grace ends, then report cancelled with the usage collected so far and exit 0.
function cancel(graceMs: number): void {
  if (!started || finished || cancelling) return;
  cancelling = true;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* exited meanwhile */ }
  const deadline = Math.max(200, graceMs - 700);
  timers.push(setTimeout(() => { track(); for (const pid of [child!.pid!, ...leftovers()]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, deadline));
  timers.push(setTimeout(() => void nativeDone(nativeExit?.code ?? null, nativeExit?.signal ?? 'SIGKILL'), deadline + 500));
}

function probeAuth(): Record<string, unknown> {
  const checkedAt = new Date().toISOString();
  const command = nativeCommand(env, options);
  const result = spawnSync(command[0]!, [...command.slice(1), 'auth', 'status'], { env: nativeEnv(env, options, null), encoding: 'utf8', timeout: 10_000 });
  type AuthStatus = { loggedIn?: unknown; authMethod?: unknown } | null;
  let status: AuthStatus;
  try { status = JSON.parse(result.stdout) as AuthStatus; } catch { status = null; }
  if (status && typeof status.loggedIn === 'boolean') {
    const error = status.loggedIn ? null : errorObject('auth_failed', 'not logged in', { code: 'loggedIn:false', status: null, excerpt: result.stdout.trim() }, { classified_by: 'structured', resets_at_from: null });
    return { level: 'auth', status: status.loggedIn ? 'ok' : 'failed', billable: false, observed: null, checked_at: checkedAt,
      components: [{ id: 'auth', status: status.loggedIn ? 'ok' : 'failed', detail: `authMethod: ${String(status.authMethod)}`, error }] };
  }
  const excerpt = `${result.error?.message ?? ''}${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || `exit ${result.status}`;
  return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
    components: [{ id: 'auth', status: 'unknown', detail: 'claude auth status gave no answer', error: errorObject('runner_internal', 'claude auth status gave no answer',
      { code: result.status === null ? null : String(result.status), status: null, excerpt }, { classified_by: 'exit_code', resets_at_from: null }) }] };
}
function lookupVersion(): string | null {
  try {
    const command = nativeCommand(env, options);
    const result = spawnSync(command[0]!, [...command.slice(1), '--version'], { env: nativeEnv(env, options, null), encoding: 'utf8', timeout: 5_000 });
    return result.status === 0 ? /\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null : null;
  } catch { return null; }
}

const runMethods = ['run.start', 'run.input', 'run.complete', 'run.cancel'];
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  if (finished) return; // run.finished is the final protocol message.
  let id: unknown = null;
  try {
    if (Buffer.byteLength(line) > 1_048_576) throw new RpcError(-32600, 'line too large');
    const request = JSON.parse(line) as { jsonrpc: string; id: unknown; method: string; params?: Record<string, unknown> };
    id = request.id;
    if (request.jsonrpc !== '2.0' || id === undefined) throw new RpcError(-32600, 'invalid request');
    const p = request.params ?? {};
    let result: unknown = {};
    if (request.method === 'initialize') {
      if (initialized) throw new RpcError(-32003, 'already initialized');
      strict(p, ['protocol_versions', 'host', 'session_kind', 'conformance']);
      if (!Array.isArray(p.protocol_versions) || !p.protocol_versions.includes('0.2')) {
        send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'version unsupported', data: { supported: ['0.2'] } } }); process.exitCode = 64; lines.close(); process.stdin.destroy(); return;
      }
      if (p.session_kind === 'control' || p.session_kind === 'run') sessionKind = p.session_kind;
      nativeVersion = lookupVersion();
      initialized = true; result = { protocol_version: '0.2', runner: { ...capabilities(env, nativeVersion).runner as object }, extensions: [] };
    } else {
      if (!initialized) throw new RpcError(-32002, 'not initialized');
      // One process carries one session (§3.1): the run.* methods exist only on a run session.
      if (sessionKind === 'control' && runMethods.includes(request.method)) throw new RpcError(-32601, `${request.method} not allowed on control session`);
      switch (request.method) {
        case 'capabilities': strict(p, []); result = capabilities(env, nativeVersion); break;
        case 'validate': {
          strict(p, ['start']);
          if (!p.start || typeof p.start !== 'object') throw new RpcError(-32602, 'missing start');
          const { violations } = checkStart(p.start as Record<string, unknown>, env, true);
          result = { ok: violations.length === 0, violations, warnings: [] }; break;
        }
        case 'probe':
          strict(p, ['level', 'model', 'reasoning_effort']);
          if (p.level !== 'auth') throw new RpcError(-32005, 'rejected', { violations: [{ rule: 'PROBE_LEVEL_UNSUPPORTED', path: 'level', message: 'only the auth probe is declared' }] });
          result = probeAuth(); break;
        case 'run.start': {
          if (started) throw new RpcError(-32003, 'already_started');
          const { start, violations } = checkStart(p, env);
          if (violations.length) throw new RpcError(-32005, 'rejected', { violations });
          nativeCommand(env, options);
          const sessionId = start.resume?.token ?? randomUUID();
          params = start; started = true;
          send({ jsonrpc: '2.0', id, result: { accepted: true, native_session_id: sessionId } });
          launch(start, sessionId); return;
        }
        case 'run.input': strict(p, ['input_id', 'text']); throw new RpcError(-32004, 'input arrives as a resume segment; this session never waits on stdin');
        case 'run.complete': strict(p, []); throw new RpcError(-32004, 'not waiting');
        case 'run.cancel': {
          strict(p, ['reason', 'grace_s']);
          if (!started) throw new RpcError(-32004, 'no run');
          const requested = typeof p.grace_s === 'number' && p.grace_s > 0 ? Math.min(p.grace_s, graceS) : graceS;
          send({ jsonrpc: '2.0', id, result: { accepted: true } }); exitWhenFinished = true; cancel(requested * 1000); return;
        }
        case 'shutdown': strict(p, []); send({ jsonrpc: '2.0', id, result: {} }); exit(0); return;
        default: throw new RpcError(-32601, 'method not found');
      }
    }
    send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    const error = e instanceof RpcError ? e : new RpcError(e instanceof SyntaxError ? -32700 : -32603, String(e));
    send({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message, data: error.data } });
  }
});
// stdin EOF means the shim is gone (§14): cancel like SIGTERM, report if stdout still works, exit.
lines.on('close', () => {
  if (!started) { if (process.exitCode !== 64) exit(0); return; }
  if (finished) { void sweep().then(() => exit(0)); return; }
  exitWhenFinished = true; cancel(graceS * 1000);
});
process.on('SIGTERM', () => {
  if (!started) { exit(0); return; }
  if (finished) { void sweep().then(() => exit(0)); return; }
  exitWhenFinished = true; cancel(graceS * 1000);
});
process.stdout.on('error', () => { exitWhenFinished = true; cancel(graceS * 1000); });
