// Pure half of the Antigravity CLI bridge: catalog parsing, capability declaration, start validation and the
// native argv/env of `agy` print mode. Every native fact used here was checked against agy 1.5.20 recordings
// (tests/conformance/fixtures/antigravity); see docs/antigravity-bridge.md for the evidence behind each choice.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StartParams } from '../core/types.js';
import { RpcError, strict, type Violation } from './claude-map.js';

export { RpcError } from './claude-map.js';
export const runner = { id: 'antigravity', name: 'Antigravity CLI', impl_version: '0.1.0' } as const;
export const graceS = 10;
// The values `agy --effort` accepts; a native model id ending in one of them is that family at that effort.
const ladder = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const tiers = ['low', 'mid', 'high'] as const;
export type Tier = typeof tiers[number];
// Runner-default tiers by model family; `--tier <model>=<tier>` at registration overrides them, and the
// instance configuration can override either (tier_source). A model without a tier is not offered.
const familyTiers: [RegExp, Tier][] = [[/^gemini-\d+(?:\.\d+)?-hydrogen$/, 'high']];

export interface BridgeOptions { agyBin: string; passEnv: string[]; tiers: Record<string, Tier> }
export interface CatalogModel { id: string; tier: Tier; efforts: { effort: string; native: string | null }[]; default_effort: string; note: string | null }
export interface Catalog { ok: boolean; models: CatalogModel[]; fetched_at: string | null; note: string | null }

// `agy models` prints `<id>\t<label>` per line on stdout. The native catalog lists one id per family and effort
// (`gemini-4-hydrogen-low` …); `--model <family> --effort <e>` resolves to the same model, so the family is offered.
function listed(stdout: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const id = /^(\S+)\t/.exec(line)?.[1];
    if (!id) continue;
    const m = new RegExp(`^(.+)-(${ladder.join('|')})$`).exec(id);
    const family = m ? m[1]! : id;
    out.set(family, [...(out.get(family) ?? []), ...(m ? [m[2]!] : [])]);
  }
  return out;
}
export function families(stdout: string): string[] { return [...listed(stdout).keys()]; }
// `agy --model <family> --output-format json -p /effort` is a local command report: command.data.current is
// the effort the family runs at when no --effort is passed.
export function parseEffortReport(stdout: string): string | null {
  try {
    const o = JSON.parse(stdout) as { status?: unknown; command?: { data?: { current?: unknown } } };
    return o.status === 'SUCCESS' && typeof o.command?.data?.current === 'string' ? o.command.data.current : null;
  } catch { return null; }
}
export function parseCatalog(stdout: string, defaults: Record<string, string | null>, options: BridgeOptions, fetchedAt: string): Catalog {
  const all = listed(stdout);
  if (!all.size) return { ok: false, models: [], fetched_at: null, note: 'agy models listed no models' };
  const models: CatalogModel[] = [], untiered: string[] = [], unknownDefault: string[] = [];
  for (const [id, levels] of all) {
    const tier = options.tiers[id] ?? familyTiers.find(([re]) => re.test(id))?.[1];
    if (!tier) { untiered.push(id); continue; }
    const supported = ladder.filter(l => levels.includes(l));
    const native = defaults[id] ?? null;
    if (supported.length && native === null) unknownDefault.push(id);
    models.push({ id, tier, efforts: [{ effort: 'default', native: null }, ...supported.map(l => ({ effort: l, native: l }))],
      default_effort: native !== null && (supported as string[]).includes(native) ? native : 'default', note: null });
  }
  const notes = [untiered.length ? `not offered (no tier): ${untiered.join(', ')}` : null,
    unknownDefault.length ? `native default effort unknown: ${unknownDefault.join(', ')}` : null].filter(Boolean);
  return { ok: true, models, fetched_at: fetchedAt, note: notes.length ? notes.join('; ') : null };
}

// agy keeps its credentials and state under $HOME/.gemini/antigravity-cli and has no other way to relocate them,
// so the account home is the HOME the native runs with.
export function accountHome(env: NodeJS.ProcessEnv): string { return env.MAC_ACCOUNT_HOME ?? env.HOME ?? '/nonexistent'; }
// The catalog is a remote query (seconds, network), which validate may not make (§7). capabilities stores what
// it reported here, and validate judges a start against exactly that.
const snapshotPath = (env: NodeJS.ProcessEnv) => join(accountHome(env), '.mac-runner', 'antigravity-catalog.json');
export function writeSnapshot(env: NodeJS.ProcessEnv, catalog: Catalog): void {
  const path = snapshotPath(env);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(catalog)); renameSync(`${path}.tmp`, path);
}
export function readSnapshot(env: NodeJS.ProcessEnv): Catalog | null {
  try { const c = JSON.parse(readFileSync(snapshotPath(env), 'utf8')) as Catalog; return c.ok && Array.isArray(c.models) ? c : null; } catch { return null; }
}

export function capabilities(env: NodeJS.ProcessEnv, nativeVersion: string | null, catalog: Catalog): Record<string, unknown> {
  const dir = join(accountHome(env), '.gemini', 'antigravity-cli');
  const configured = existsSync(dir) && statSync(dir).isDirectory();
  return { runner: { ...runner, native_version: nativeVersion }, account: { id: env.MAC_ACCOUNT_ID ?? 'default', status: configured ? 'configured' : 'missing_home' },
    features: { read_only: { enforceable: false, mechanism: null },
      usage: { streaming: true, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens'], native_cost: false },
      cancel: { control_message: true, grace_s: graceS }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      model_reporting: 'none', effort_reporting: 'none', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: false, file_changes: false } },
    models: catalog.models.map(m => ({ id: m.id, tier: m.tier, aliases: [], efforts: m.efforts, default_effort: m.default_effort, availability: 'assumed', verified_at: null, note: m.note })),
    catalog: { source: 'native_query', fetched_at: catalog.fetched_at, note: catalog.note },
    probe: { levels: ['auth'], components: ['auth'] }, conformance: { native_override: true, scenarios: true }, extensions: [] };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Throws RpcError for malformed commands; returns capability violations for -32005 / validate.
export function checkStart(input: Record<string, unknown>, env: NodeJS.ProcessEnv, catalog: Catalog, partial = false): { start: StartParams; violations: Violation[] } {
  strict(input, ['run_id', 'segment', 'prompt', 'model', 'reasoning_effort', 'interaction', 'workspace', 'limits', 'forbidden', 'resume', 'raw_dir', 'conformance']);
  let p = input;
  if (partial) {
    p = { run_id: 'validation', segment: 1, raw_dir: null, conformance: null, ...p,
      workspace: { cwd: '/unused', artifacts_dir: '/unused', scratch_dir: '/unused', readonly_paths: [], ...(p.workspace as object) } };
    if (p.resume && typeof p.resume === 'object') p.resume = { token: '00000000-0000-4000-8000-000000000000', ...(p.resume as object) };
  }
  const s = p as unknown as StartParams;
  if (typeof s.run_id !== 'string' || !Number.isSafeInteger(s.segment) || s.segment < 1 || !s.prompt || !s.workspace || !s.model || !s.reasoning_effort || !s.limits || !Array.isArray(s.forbidden)) throw new RpcError(-32602, 'invalid start');
  strict(s.prompt, ['text', 'format']); strict(s.model, ['id']); strict(s.reasoning_effort, ['effort', 'native']);
  strict(s.workspace, ['cwd', 'read_only', 'artifacts_dir', 'scratch_dir', 'readonly_paths']); strict(s.limits, ['max_steps', 'total_s', 'idle_s']);
  if (s.prompt.format !== 'markdown' || typeof s.prompt.text !== 'string' || Buffer.byteLength(s.prompt.text) > 900 * 1024 || s.raw_dir !== null) throw new RpcError(-32602, 'invalid start fields');
  if (typeof s.model.id !== 'string' || typeof s.reasoning_effort.effort !== 'string' || (s.reasoning_effort.native !== null && typeof s.reasoning_effort.native !== 'string')) throw new RpcError(-32602, 'invalid model or effort');
  if (!['autonomous', 'interactive'].includes(s.interaction)) throw new RpcError(-32602, 'invalid interaction');
  for (const key of ['cwd', 'artifacts_dir', 'scratch_dir'] as const) if (typeof s.workspace[key] !== 'string') throw new RpcError(-32602, `invalid workspace.${key}`);
  if (s.limits.max_steps !== null && (!Number.isSafeInteger(s.limits.max_steps) || s.limits.max_steps < 0)) throw new RpcError(-32602, 'invalid max_steps');
  if (s.resume) {
    strict(s.resume, ['token', 'input', 'usage_baseline']); if (!s.resume.input || typeof s.resume.input !== 'object') throw new RpcError(-32602, 'invalid resume.input');
    strict(s.resume.input, ['input_id', 'text']);
    if (typeof s.resume.input.input_id !== 'string' || typeof s.resume.input.text !== 'string' || Buffer.byteLength(s.resume.input.text) > 900 * 1024) throw new RpcError(-32602, 'invalid resume.input');
    // `agy --continue` resumes the latest conversation; the bridge only resumes the conversation ID it reported.
    if (typeof s.resume.token !== 'string' || !uuid.test(s.resume.token)) throw new RpcError(-32602, 'invalid resume.token');
    if (s.resume.usage_baseline !== null && (typeof s.resume.usage_baseline !== 'object' || Array.isArray(s.resume.usage_baseline))) throw new RpcError(-32602, 'invalid usage_baseline');
  }
  if (s.conformance) { strict(s.conformance, ['scenario']); if (env.MAC_CONFORMANCE !== '1') throw new RpcError(-32006, 'conformance mode disabled'); }
  const violations: Violation[] = [];
  const reject = (rule: string, path: string, message: string) => violations.push({ rule, path, message });
  if (s.workspace.read_only) reject('READ_ONLY_UNSUPPORTED', 'workspace.read_only', 'the bridge runs agy with every tool permission granted; nothing enforces a read-only workspace');
  if (s.forbidden.length) reject('FORBIDDEN_UNSUPPORTED', 'forbidden', 'no forbidden action is enforced by this runner');
  if (s.limits.max_steps !== null) reject('MAX_STEPS_UNSUPPORTED', 'limits.max_steps', 'agy print mode has no model-call limit');
  const model = catalog.models.find(m => m.id === s.model.id);
  if (!model) reject('MODEL_UNKNOWN', 'model.id', `model ${s.model.id} is not in the catalog${catalog.ok ? '' : ` (${catalog.note})`}`);
  else {
    const entry = model.efforts.find(e => e.effort === s.reasoning_effort.effort);
    if (!entry) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.effort', `effort ${s.reasoning_effort.effort} is not supported by ${model.id}`);
    else if (entry.native !== s.reasoning_effort.native) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.native', `effort ${entry.effort} maps to native ${entry.native}`);
  }
  if (s.resume && s.interaction !== 'interactive') reject('RESUME_REQUIRES_INTERACTIVE', 'resume', 'resume segments only exist for interactive runs');
  if (s.conformance && !env.MAC_CONFORMANCE_NATIVE_CMD) reject('CONFORMANCE_NATIVE_OVERRIDE_REQUIRED', 'conformance', 'scenarios are replayed by MAC_CONFORMANCE_NATIVE_CMD');
  return { start: s, violations };
}

// Session-only overrides of the account's settings.json (`--settings` never saves): the permission and mode
// settings that would otherwise make a run block on review or behave per local preference.
export const settings = JSON.stringify({ toolPermission: 'always-proceed', agentMode: 'auto', artifactReviewPolicy: 'always-proceed', allowNonWorkspaceAccess: true, enableTerminalSandbox: false });
// The model and effort are always explicit: a bare family with no --effort runs at the family's native default
// (`high` for gemini-4-hydrogen), never at the effort of the account's settings.json `model`.
// --disable-slash-commands keeps a prompt that starts with `/` from being run as a local command.
export function nativeArgs(s: StartParams): string[] {
  return ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands', '--settings', settings,
    '--model', s.model.id, ...(s.reasoning_effort.native === null ? [] : ['--effort', s.reasoning_effort.native]), ...(s.resume ? ['--conversation', s.resume.token] : [])];
}
// One stream-json user message per line; agy runs a turn for it and exits at stdin EOF. A 900 KiB line is read whole.
export function nativeInput(text: string): string { return `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`; }

const passNames = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
// Allowlist: host control variables (MAC_CONFORMANCE…) and API keys or gateway URLs that would switch the
// credential or route (GEMINI_API_KEY, AGY_LLM_GATEWAY_URL…) never reach the native tool unless registered with --pass-env.
export function nativeEnv(env: NodeJS.ProcessEnv, options: BridgeOptions, start: StartParams | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (passNames.includes(key) || options.passEnv.includes(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_'))) out[key] = value;
  }
  if (env.MAC_ACCOUNT_HOME) out.HOME = env.MAC_ACCOUNT_HOME;
  // A self-update would change the native under a running session (the variable is read by agy 1.5.20).
  out.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  if (start) {
    out.TMPDIR = start.workspace.scratch_dir; out.MAC_RUN_ID = start.run_id; out.MAC_ARTIFACTS_DIR = start.workspace.artifacts_dir;
    if (start.conformance) out.MAC_CONFORMANCE_SCENARIO = JSON.stringify(start.conformance.scenario);
  }
  return out;
}
