// Claude Code bridge endpoint (Runner Protocol 0.2, stdio binding). One process carries one session:
// a control session (capabilities/validate/probe) or one segment of a run, which drives exactly one
// `claude -p --output-format stream-json` process. Session handling lives in bridge.ts, translation in claude-map.ts.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { nativeCommand, serveBridge } from './bridge.js';
import { capabilities, checkStart, errorObject, gatewayInUse, graceS, nativeArgs, nativeEnv, permissionModes, Translator, type BridgeOptions } from './claude-map.js';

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
let nativeVersion: string | null = null;

function probeAuth(): Record<string, unknown> {
  const checkedAt = new Date().toISOString();
  const command = nativeCommand(env, options.claudeBin);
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
    const command = nativeCommand(env, options.claudeBin);
    const result = spawnSync(command[0]!, [...command.slice(1), '--version'], { env: nativeEnv(env, options, null), encoding: 'utf8', timeout: 5_000 });
    return result.status === 0 ? /\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null : null;
  } catch { return null; }
}

serveBridge({
  graceS,
  initialize: () => { nativeVersion = lookupVersion(); return { ...capabilities(env, nativeVersion).runner as object }; },
  capabilities: () => capabilities(env, nativeVersion),
  check: (params, partial) => checkStart(params, env, partial),
  probe: () => probeAuth(),
  // claude takes the session ID it is given (--session-id), so run.start reports it before the native starts.
  prepare: (start, emit) => {
    const command = nativeCommand(env, options.claudeBin);
    const sessionId = start.resume?.token ?? randomUUID();
    const nativeEnvironment = nativeEnv(env, options, start);
    return { argv: [...command, ...nativeArgs(start, sessionId, options)], env: nativeEnvironment, stdin: start.resume ? start.resume.input.text : start.prompt.text,
      nativeSessionId: sessionId, translator: new Translator({ start, sessionId, nativeVersion, gateway: gatewayInUse(nativeEnvironment) }, emit) };
  },
});
