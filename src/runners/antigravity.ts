// Antigravity CLI bridge endpoint (Runner Protocol 0.2, stdio binding). One process carries one session: a control
// session (capabilities/validate/probe) or one segment of a run, which drives exactly one `agy` print-mode process
// with stream-json input and output. Session handling lives in bridge.ts, translation in antigravity-map.ts.
import { spawnSync } from 'node:child_process';
import { nativeCommand, serveBridge } from './bridge.js';
import { errorObject } from './claude-map.js';
import { binding, capabilities, checkStart, families, graceS, nativeArgs, nativeEnv, nativeInput, parseCatalog, parseEffortReport, readSnapshot, readSnapshots, tiers, Translator, writeSnapshot,
  type BridgeOptions, type Catalog, type Tier } from './antigravity-map.js';

const options: BridgeOptions = { agyBin: 'agy', passEnv: [], tiers: {} };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const flag = argv[i]!, value = argv[i + 1];
  const tier = flag === '--tier' && value ? /^([^=]+)=(.+)$/.exec(value) : null;
  if (flag === '--mac-runner') continue;
  if (flag === '--agy-bin' && value) options.agyBin = argv[++i]!;
  else if (flag === '--pass-env' && value) options.passEnv.push(argv[++i]!);
  else if (tier && (tiers as readonly string[]).includes(tier[2]!)) { options.tiers[tier[1]!] = tier[2] as Tier; i++; }
  else { process.stderr.write(`not_implemented: ${flag}${value === undefined ? '' : ` ${value}`}\n`); process.exit(64); }
}
const env = process.env;
let nativeVersion: string | null = null, catalog: Catalog | null = null;

// Local invocations of the native CLI under the account's HOME, from `/` so that no workspace is involved. Stdin is
// an empty pipe: signed out, agy then fails at once instead of waiting for an OAuth code. A query past its time is
// killed outright, so that a native ignoring SIGTERM cannot hold the method past its limit.
function native(args: string[], timeout: number) {
  const command = nativeCommand(env, options.agyBin);
  return spawnSync(command[0]!, [...command.slice(1), ...args], { cwd: '/', env: nativeEnv(env, options, null), encoding: 'utf8', timeout, killSignal: 'SIGKILL', input: '' });
}
// capabilities and run.start answer within 30 s (§4.2); the whole catalog query, every native call included, gets 25.
const catalogBudgetMs = 25_000;
const said = (r: ReturnType<typeof native> | null, failure = '') => `${failure}${r?.error?.message ?? ''}${r?.stderr ?? ''}`.replace(/^Fetching available models\.\.\.\n?/m, '').trim();
function lookupVersion(): string | null {
  try { const result = native(['--version'], 5_000); return result.status === 0 ? /\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null : null; } catch { return null; }
}
// `agy models` and the per-family `/effort` report are remote queries (seconds each), so they run for capabilities
// (or a run.start that finds no snapshot), once per session, and a result that lists models is stored for validate.
function queryCatalog(): Catalog {
  if (catalog) return catalog;
  const deadline = Date.now() + catalogBudgetMs, left = (cap: number) => Math.min(cap, deadline - Date.now());
  let result: ReturnType<typeof native> | null = null, failure = '';
  try { result = native(['models'], left(15_000)); } catch (e) { failure = String(e); }
  if (result?.status !== 0) catalog = { ok: false, models: [], fetched_at: null, note: `agy models failed: ${said(result, failure) || `exit ${result?.status}`}` };
  else {
    const fetchedAt = new Date().toISOString(), defaults: Record<string, string | null> = {};
    // A family whose /effort report does not fit in what is left keeps an unknown native default (catalog note).
    for (const family of families(result.stdout)) {
      const timeout = left(10_000);
      if (timeout < 1_000) { defaults[family] = null; continue; }
      try { defaults[family] = parseEffortReport(native(['--model', family, '--output-format', 'json', '-p', '/effort'], timeout).stdout ?? ''); } catch { defaults[family] = null; }
    }
    catalog = parseCatalog(result.stdout, defaults, options, fetchedAt);
  }
  try { writeSnapshot(env, catalog, binding(nativeVersion, options)); } catch (e) { process.stderr.write(`catalog snapshot not written: ${String(e)}\n`); }
  return catalog;
}
// validate may not reach the native's network services (§7). It judges against the generation this session's
// capabilities declared (stored, and so kept, when it listed models), or, before capabilities, the newest stored one.
function validate(params: Record<string, unknown>): ReturnType<typeof checkStart> {
  return checkStart(params, env, catalog ?? readSnapshot(env, binding(nativeVersion, options)) ?? { ok: false, models: [], fetched_at: null,
    note: 'no catalog snapshot for this account and native version; capabilities has not been queried' }, true);
}
// run.start accepts what some stored generation accepts, so whichever generation a validate judged against, its
// yes holds here too (§7); a removed model then fails at the native as model_unavailable. Refusals cite the newest.
function checkRun(params: Record<string, unknown>): ReturnType<typeof checkStart> {
  const generations = readSnapshots(env, binding(nativeVersion, options));
  if (!generations.length) return checkStart(params, env, queryCatalog());
  const checked = generations.map(g => checkStart(params, env, g));
  return checked.find(c => !c.violations.length) ?? checked[0]!;
}
// `agy models` needs the account's credentials and answers without starting a conversation: exit 0 with the list,
// or exit 1 and "Please sign in" when signed out.
function probeAuth(): Record<string, unknown> {
  const checkedAt = new Date().toISOString();
  let result: ReturnType<typeof native> | null = null, failure = '';
  try { result = native(['models'], 12_000); } catch (e) { failure = String(e); }
  const text = said(result, failure);
  if (result?.status === 0) {
    return { level: 'auth', status: 'ok', billable: false, observed: null, checked_at: checkedAt,
      components: [{ id: 'auth', status: 'ok', detail: `agy models listed ${result.stdout.split('\n').filter(l => l.includes('\t')).length} models`, error: null }] };
  }
  if (result?.status === 1 && /sign in|authentication (?:failed|required)/i.test(text)) {
    return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt, components: [{ id: 'auth', status: 'failed', detail: text,
      error: errorObject('auth_failed', 'not signed in', { code: null, status: null, excerpt: text }, { classified_by: 'text_pattern', resets_at_from: null }) }] };
  }
  const excerpt = text || `exit ${result?.status}`;
  return { level: 'auth', status: 'failed', billable: false, observed: null, checked_at: checkedAt,
    components: [{ id: 'auth', status: 'unknown', detail: 'agy models gave no answer', error: errorObject('runner_internal', 'agy models gave no answer',
      { code: result?.status == null ? null : String(result.status), status: null, excerpt }, { classified_by: 'exit_code', resets_at_from: null }) }] };
}

serveBridge({
  graceS,
  initialize: () => { nativeVersion = lookupVersion(); return { ...capabilities(env, nativeVersion, { ok: true, models: [], fetched_at: null, note: null }).runner as object }; },
  capabilities: () => capabilities(env, nativeVersion, queryCatalog()),
  check: (params, partial) => (partial ? validate(params) : checkRun(params)),
  probe: () => probeAuth(),
  prepare: (start, emit) => ({ argv: [...nativeCommand(env, options.agyBin), ...nativeArgs(start)], env: nativeEnv(env, options, start),
    stdin: nativeInput(start.resume ? start.resume.input.text : start.prompt.text), nativeSessionId: start.resume?.token ?? null,
    translator: new Translator({ start, nativeVersion }, emit) }),
});
