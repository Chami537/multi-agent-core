// Codex CLI bridge endpoint (Runner Protocol 0.2, stdio binding). One process carries one session: a control
// session (capabilities/validate/probe) or one segment of a run, which drives exactly one `codex exec --json`
// process. Session handling lives in bridge.ts, translation in codex-map.ts.
import { spawnSync } from 'node:child_process';
import { nativeCommand, serveBridge } from './bridge.js';
import { errorObject } from './claude-map.js';
import { capabilities, checkStart, graceS, nativeArgs, nativeEnv, parseCatalog, tiers, Translator, type BridgeOptions, type Catalog, type Tier } from './codex-map.js';

const options: BridgeOptions = { codexBin: 'codex', passEnv: [], tiers: {} };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const flag = argv[i]!, value = argv[i + 1];
  const tier = flag === '--tier' && value ? /^([^=]+)=(.+)$/.exec(value) : null;
  if (flag === '--mac-runner') continue;
  if (flag === '--codex-bin' && value) options.codexBin = argv[++i]!;
  else if (flag === '--pass-env' && value) options.passEnv.push(argv[++i]!);
  else if (tier && (tiers as readonly string[]).includes(tier[2]!)) { options.tiers[tier[1]!] = tier[2] as Tier; i++; }
  else { process.stderr.write(`not_implemented: ${flag}${value === undefined ? '' : ` ${value}`}\n`); process.exit(64); }
}
const env = process.env;
let nativeVersion: string | null = null, catalog: Catalog | null = null;

// Local, non-billable queries of the native CLI, under the same account environment a run would get.
// `debug models` has no --ignore-user-config, so it runs from `/`: no project `.codex/config.toml` from the
// bridge's working directory can reach the catalog. The account's own config.toml still can (docs/codex-bridge.md).
function native(args: string[], timeout: number) {
  const command = nativeCommand(env, options.codexBin);
  return spawnSync(command[0]!, [...command.slice(1), ...args], { cwd: '/', env: nativeEnv(env, options, null), encoding: 'utf8', timeout });
}
function lookupVersion(): string | null {
  try { const result = native(['--version'], 5_000); return result.status === 0 ? /\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null : null; } catch { return null; }
}
// Queried once per session: validate and run.start judge a start against the catalog capabilities reported.
function loadCatalog(): Catalog {
  if (catalog) return catalog;
  try {
    const result = native(['debug', 'models'], 10_000);
    catalog = result.status === 0 ? parseCatalog(result.stdout, options, new Date().toISOString())
      : { ok: false, models: [], fetched_at: null, note: `codex debug models failed: ${`${result.error?.message ?? ''}${result.stderr ?? ''}`.trim() || `exit ${result.status}`}` };
  } catch (e) { catalog = { ok: false, models: [], fetched_at: null, note: `codex debug models failed: ${String(e)}` }; }
  return catalog;
}
// `codex login status` is a local check: exit 0 and "Logged in using …" on stderr, or exit 1 and "Not logged in".
function probeAuth(): Record<string, unknown> {
  const checkedAt = new Date().toISOString();
  let result: ReturnType<typeof native> | null = null, failure = '';
  try { result = native(['login', 'status'], 10_000); } catch (e) { failure = String(e); }
  const said = `${result?.stderr ?? ''}${result?.stdout ?? ''}`.trim();
  if (result?.status === 0) {
    return { level: 'auth', status: 'ok', billable: false, observed: null, checked_at: checkedAt, components: [{ id: 'auth', status: 'ok', detail: said || null, error: null }] };
  }
  if (result?.status === 1 && /not logged in/i.test(said)) {
    return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt, components: [{ id: 'auth', status: 'failed', detail: said,
      error: errorObject('auth_failed', 'not logged in', { code: null, status: null, excerpt: said }, { classified_by: 'text_pattern', resets_at_from: null }) }] };
  }
  const excerpt = `${failure}${result?.error?.message ?? ''}${said}`.trim() || `exit ${result?.status}`;
  return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
    components: [{ id: 'auth', status: 'unknown', detail: 'codex login status gave no answer', error: errorObject('runner_internal', 'codex login status gave no answer',
      { code: result?.status == null ? null : String(result.status), status: null, excerpt }, { classified_by: 'exit_code', resets_at_from: null }) }] };
}

serveBridge({
  graceS,
  initialize: () => { nativeVersion = lookupVersion(); return { ...capabilities(env, nativeVersion, { ok: true, models: [], fetched_at: null, note: null }).runner as object }; },
  capabilities: () => capabilities(env, nativeVersion, loadCatalog()),
  check: (params, partial) => checkStart(params, env, loadCatalog(), partial),
  probe: () => probeAuth(),
  prepare: (start, emit) => ({ argv: [...nativeCommand(env, options.codexBin), ...nativeArgs(start)], env: nativeEnv(env, options, start),
    stdin: start.resume ? start.resume.input.text : start.prompt.text, nativeSessionId: start.resume?.token ?? null,
    translator: new Translator({ start, nativeVersion }, emit) }),
});
