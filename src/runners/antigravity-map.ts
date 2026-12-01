// Pure half of the Antigravity CLI bridge: catalog parsing, capability declaration, start validation, the
// native argv/env of `agy` print mode, and the translation of its stream-json lines into Runner Protocol
// events. Every native fact used here was checked against agy 1.5.20 recordings
// (tests/conformance/fixtures/antigravity); see docs/antigravity-bridge.md for the evidence behind each choice.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyUsage, type Finished, type StartParams, type Usage } from '../core/types.js';
import { redact } from '../host/logs.js';
import type { Emit, NativeExit, NativeTranslator } from './bridge.js';
import { clip, errorObject, RpcError, strict, type ErrorObject, type Evidence, type Violation } from './claude-map.js';

export type { NativeExit } from './bridge.js';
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
// it reported here, and validate and run.start both judge a start against it (§7: what validate accepts, run.start
// accepts). Only a catalog that was read is stored: a failed refresh leaves the earlier ones in place. It holds
// for the native version and tier registration it was parsed under; for any other, there is no snapshot.
// Every distinct catalog is kept as its own generation (one file per content, never replaced by another), so a
// refresh that drops a model cannot take back what a control session validated against an earlier generation.
export interface SnapshotBinding { native_version: string | null; tiers: Record<string, Tier> }
export const binding = (nativeVersion: string | null, options: BridgeOptions): SnapshotBinding =>
  ({ native_version: nativeVersion, tiers: Object.fromEntries(Object.entries(options.tiers).sort(([a], [b]) => a.localeCompare(b))) });
export const snapshotDir = (env: NodeJS.ProcessEnv) => join(accountHome(env), '.mac-runner', 'antigravity-catalog');
export function writeSnapshot(env: NodeJS.ProcessEnv, catalog: Catalog, bound: SnapshotBinding): void {
  if (!catalog.ok) return;
  const dir = snapshotDir(env), generation = createHash('sha256').update(JSON.stringify([bound, catalog.models, catalog.note])).digest('hex').slice(0, 32);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${generation}.json`), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...catalog, binding: bound })); renameSync(tmp, path);
}
// The generations stored for this binding, newest first.
export function readSnapshots(env: NodeJS.ProcessEnv, bound: SnapshotBinding): Catalog[] {
  let names: string[];
  try { names = readdirSync(snapshotDir(env)).filter(n => n.endsWith('.json')); } catch { return []; }
  const out: Catalog[] = [];
  for (const name of names) {
    try {
      const { binding: stored, ...c } = JSON.parse(readFileSync(join(snapshotDir(env), name), 'utf8')) as Catalog & { binding?: unknown };
      if (c.ok && Array.isArray(c.models) && JSON.stringify(stored) === JSON.stringify(bound)) out.push(c);
    } catch { /* a torn or foreign file is no generation */ }
  }
  return out.sort((a, b) => String(b.fetched_at).localeCompare(String(a.fetched_at)));
}
export function readSnapshot(env: NodeJS.ProcessEnv, bound: SnapshotBinding): Catalog | null { return readSnapshots(env, bound)[0] ?? null; }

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

// Tool names as agy 1.5.20 advertises them in init.tools (plus the write_file/read_file names its steps use).
const toolKinds: [RegExp, string][] = [[/^(run_command|send_command_input|command_status)$/, 'shell'], [/^(read_file|view_file|view_file_outline|list_dir|read_resource)$/, 'read'],
  [/^(write_file|write_to_file)$/, 'write'], [/^(replace_file_content|multi_replace_file_content|sed_file|notebook_edit)$/, 'edit'], [/^(grep_search|find_by_name|search_web)$/, 'search'],
  [/^(read_url_content|read_browser_page|open_browser_url)$/, 'fetch'], [/^call_mcp_tool$/, 'mcp'], [/^(invoke_subagent|browser_subagent|define_subagent|manage_subagents)$/, 'task']];
function toolSummary(tool: string, params: Record<string, unknown>): string {
  const first = ['CommandLine', 'Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'Url', 'Query', 'SearchPath'].map(k => params[k]).find(v => typeof v === 'string' && v)
    ?? Object.values(params).find(v => typeof v === 'string' && v);
  return clip(typeof first === 'string' ? first : tool, 2048).text;
}

const statusLine = /^([A-Z][A-Z_]+) \(code (\d{3})\):\s*([\s\S]*)$/;
const quotaText = /exhausted your quota|quota (?:exceeded|exhausted)|out of quota|prepaid balance is insufficient|insufficient[_ ]quota/i;
const regionText = /location is not supported|not available in your (?:country|region)|(?:country|region|territory) (?:is )?not supported|unsupported[_ ]country/i;
const overflowText = /exceeds the maximum number of tokens|context (?:window|length) (?:exceeded|limit)|context_length_exceeded|prompt is too long/i;
const authText = /authentication (?:failed|required)|please sign in|run 'agy' to log in|not logged in|invalid authentication credentials/i;
function relative(text: string): number | null {
  const m = /(?:retry after|try again in|resets? in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
  if (!m) return null;
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1);
}
// A reset time that is not a real instant (2026-99-99…, or 2026-02-30, which Date would roll into March) stays in
// the message only: no reset time is better than a guessed one, and toISOString would throw on it.
function calendarDate(iso: string): boolean {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  return !Number.isNaN(Date.parse(iso)) && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
}
// Canonical Google API status names with an unambiguous class; the others fall through to the HTTP code.
const structuredCodes: Record<string, string> = { UNAUTHENTICATED: 'auth_failed', UNAVAILABLE: 'upstream_unavailable', INVALID_ARGUMENT: 'invalid_request' };
// result.error is the only failure report. Remote errors keep the Google API form `STATUS (code NNN): message`
// (historical region sample); local failures are plain text (auth_failed and model_unavailable recordings). The
// status name decides first, then the HTTP code, text patterns only as a fallback; stderr only if the error says nothing.
export function classify(message: string | null, stderr: string, at: number): ErrorObject {
  const raw = message ?? '';
  const m = statusLine.exec(raw.trim());
  const code = m ? m[1]! : null, status = m ? Number(m[2]) : null, text = m ? m[3]!.trim() : raw.trim();
  const native = { code, status, excerpt: message };
  const by = (c: string, classified_by: Evidence['classified_by'], timing: Parameters<typeof errorObject>[4] = {}, resets: Evidence['resets_at_from'] = null) =>
    errorObject(c, text || raw || c, native, { classified_by, resets_at_from: resets }, timing);
  const quota = (classified_by: Evidence['classified_by']) => {
    const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(text)?.[0];
    if (iso) return calendarDate(iso) ? by('quota_exhausted', classified_by, { resets_at: new Date(iso).toISOString() }, 'text') : by('quota_exhausted', classified_by);
    const rel = relative(text);
    return rel === null ? by('quota_exhausted', classified_by) : by('quota_exhausted', classified_by, { resets_at: new Date(at + rel * 1000).toISOString() }, 'relative');
  };
  if (regionText.test(text)) return by('region_restricted', 'text_pattern');
  if (overflowText.test(text)) return by('context_overflow', 'text_pattern');
  if (code === 'RESOURCE_EXHAUSTED') return quotaText.test(text) ? quota('text_pattern') : by('rate_limited', 'structured', { retry_after_s: relative(text) });
  if (code === 'NOT_FOUND' && /model/i.test(text)) return by('model_unavailable', 'structured');
  if (code !== null && structuredCodes[code]) return by(structuredCodes[code]!, 'structured');
  if (status === 401 || status === 403) return by('auth_failed', 'http_status');
  if (status === 429) return quotaText.test(text) ? quota('text_pattern') : by('rate_limited', 'http_status', { retry_after_s: relative(text) });
  if (status !== null && status >= 500 && status <= 504) return by('upstream_unavailable', 'http_status');
  if (status === 404 && /model/i.test(text)) return by('model_unavailable', 'http_status');
  if (status === 400 || status === 413) return by('invalid_request', 'http_status');
  // agy's own model selection: an unknown model, or an effort the family does not have.
  if (/invalid model selection/.test(text)) return by(/not recognized as a known model/.test(text) ? 'model_unavailable' : 'invalid_request', 'text_pattern');
  if (quotaText.test(text)) return quota('text_pattern');
  if (authText.test(text) || (status === null && authText.test(stderr))) return by('auth_failed', 'text_pattern');
  return by('runner_internal', status !== null ? 'http_status' : 'exit_code');
}

type Counter = 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens';
const counters: Counter[] = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
// agy never reports cache writes; the streamed sums cover the other three.
const reported: Counter[] = ['input_tokens', 'output_tokens', 'cache_read_tokens'];
interface Counts extends Record<Counter, number | null> { extra: Record<string, number> }
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const add = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);
// input_tokens excludes cache hits (they are cache_read_tokens) and output_tokens includes thinking_tokens:
// total_tokens = input + output in every recording.
function counts(u: Record<string, unknown>): Counts {
  const thinking = num(u.thinking_tokens);
  return { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_tokens: num(u.cache_read_tokens), cache_write_tokens: null,
    extra: thinking === null ? {} : { thinking_tokens: thinking } };
}
interface NativeResult { status: string; error: string | null; response: string | null; conversationId: string | null; usage: Counts | null }

// Under RC-37's 30 s, with room for event delivery.
const usageEveryMs = 25_000;
export interface TranslatorOptions { start: StartParams; nativeVersion: string | null; now?: () => number; usageEveryMs?: number }
export class Translator implements NativeTranslator {
  started = false; workStarted = false; turns = 0; sessionId: string | null;
  private steps = new Map<number, Counts>(); private texts = new Map<number, string>(); private tools = new Map<number, number>(); private unknownSeen = new Set<string>();
  private turnBegan = false; private result: NativeResult | null = null; private lastText: string | null = null; private last: string | null = null;
  private repeat: NodeJS.Timeout | null = null; private done = false;
  private readonly now: () => number;
  constructor(private readonly o: TranslatorOptions, private readonly emit: Emit) { this.sessionId = o.start.resume?.token ?? null; this.now = o.now ?? Date.now; }

  // init.model echoes the --model argument verbatim (`gemini-4-hydrogen` for --effort low), and no later line
  // names a model or an effort: neither is evidence of what ran.
  private model(): Record<string, unknown> { return { requested: this.o.start.model.id, effective: null, effective_source: 'unknown', auxiliary: [], evidence: null }; }
  private effort(): Record<string, unknown> {
    return { requested: this.o.start.reasoning_effort.effort, requested_native: this.o.start.reasoning_effort.native, effective_native: null, effective: null, effective_source: 'unknown' };
  }
  private ensureStarted(conversationId?: unknown): void {
    if (this.started) return;
    this.started = true;
    if (typeof conversationId === 'string' && conversationId) this.sessionId = conversationId;
    this.emit('session.started', { native_session_id: this.sessionId, model: this.model(), reasoning_effort: this.effort(), native_version: this.o.nativeVersion });
    if (!this.done) this.repeatUsage();
  }
  // Reported every time, except the further updates of a step already reported (deltas would repeat it per token).
  private unknown(type: string, text: string, step?: number): void {
    if (step !== undefined) { if (this.unknownSeen.has(`${type}#${step}`)) return; this.unknownSeen.add(`${type}#${step}`); }
    this.emit('native.unknown', { native_type: type, excerpt: clip(redact(text), 4096).text });
  }

  line(text: string): void {
    let o: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object'); o = parsed as Record<string, unknown>; }
    catch { this.ensureStarted(); this.unknown('non_json', text); return; }
    const type = String(o.event);
    if (type === 'init') {
      if (this.started && typeof o.conversation_id === 'string' && o.conversation_id) this.sessionId = o.conversation_id;
      this.ensureStarted(o.conversation_id); return;
    }
    this.ensureStarted();
    if (type === 'step_update' && o.step_update && typeof o.step_update === 'object') return this.step(o.step_update as Record<string, unknown>, text);
    if (type === 'result' && o.result && typeof o.result === 'object') return this.finished(o.result as Record<string, unknown>);
    this.unknown(type, text);
  }
  private step(u: Record<string, unknown>, text: string): void {
    const index = typeof u.step_index === 'number' ? u.step_index : -1, kind = String(u.step_type), done = u.state === 'DONE';
    if (typeof u.conversation_id === 'string' && u.conversation_id && !this.sessionId) this.sessionId = u.conversation_id;
    if (kind === 'user_input') { this.turnBegan = true; return; }
    if (kind === 'agent_response' || kind === 'system_message') {
      // §13.4: the first assistant text is work, even if the native dies before the step's DONE.
      if (typeof u.text_delta === 'string') {
        this.texts.set(index, (this.texts.get(index) ?? '') + u.text_delta);
        if (kind === 'agent_response' && u.text_delta.trim()) this.workStarted = true;
      }
      if (!done || this.texts.get(index) === undefined && !(u.usage && typeof u.usage === 'object')) return;
      const body = this.texts.get(index);
      this.texts.delete(index);
      if (body?.trim()) {
        if (kind === 'agent_response') this.lastText = body;
        const { text: clipped, truncated } = clip(body, 262144);
        this.emit('message', { role: kind === 'agent_response' ? 'assistant' : 'system', text: clipped, truncated, final: false });
      }
      // A step's DONE can be printed again (seen on resume); its usage is that step's single model call.
      if (kind === 'agent_response' && u.usage && typeof u.usage === 'object') { this.steps.set(index, counts(u.usage as Record<string, unknown>)); this.streamUsage(); }
      return;
    }
    if (kind !== 'tool') { this.unknown(`step/${kind}`, text, index); return; }
    const info = (u.tool_info && typeof u.tool_info === 'object' ? u.tool_info : {}) as { name?: unknown; parameters?: unknown; output?: unknown };
    const tool = typeof u.tool_name === 'string' ? u.tool_name : String(info.name);
    const params = (info.parameters && typeof info.parameters === 'object' ? info.parameters : {}) as Record<string, unknown>;
    const id = `step_${index}`;
    if (!this.tools.has(index)) {
      this.tools.set(index, this.now()); this.workStarted = true;
      const big = Buffer.byteLength(JSON.stringify(params)) > 65536;
      this.emit('tool.call', { call_id: id, tool, kind: toolKinds.find(([re]) => re.test(tool))?.[1] ?? 'other', summary: toolSummary(tool, params),
        input: big ? null : params, ...(big ? { input_truncated: true } : {}) });
    }
    if (u.state === 'ACTIVE') return;
    if (this.tools.get(index) === -1) return;
    const output = typeof info.output === 'string' && info.output ? info.output : null;
    const exit = output ? /Command exited with code (-?\d+)\./.exec(output) : null;
    const exitCode = exit ? Number(exit[1]) : null;
    this.emit('tool.result', { call_id: id, status: done && (exitCode === null || exitCode === 0) ? 'ok' : 'error', summary: null, output_excerpt: output === null ? null : clip(output, 16384).text,
      exit_code: exitCode, duration_ms: typeof u.duration_seconds === 'number' ? Math.round(u.duration_seconds * 1000) : this.now() - this.tools.get(index)! });
    this.tools.set(index, -1);
  }
  private finished(r: Record<string, unknown>): void {
    this.result = { status: String(r.status), error: typeof r.error === 'string' ? r.error : null, response: typeof r.response === 'string' ? r.response : null,
      conversationId: typeof r.conversation_id === 'string' && r.conversation_id ? r.conversation_id : null,
      usage: r.usage && typeof r.usage === 'object' ? counts(r.usage as Record<string, unknown>) : null };
    if (this.result.conversationId) this.sessionId = this.result.conversationId;
    if (!this.turnBegan) return;
    this.turns++;
    this.emit('turn.completed', { turn: this.turns, stop_reason: this.result.status === 'SUCCESS' ? 'end_turn' : 'other' });
  }

  // The segment's own model calls, summed as they finish: the streamed snapshot, and the receipt of a native
  // that died before its result line.
  private streamed(): Usage {
    const all = [...this.steps.values()];
    const usage: Usage = { ...emptyUsage(), extra: {}, steps: all.length ? this.steps.size : null, turns: all.length ? this.turns : null, completeness: all.length ? 'partial' : 'unknown',
      basis: { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: all.length ? 'step_update.usage' : null } };
    if (!all.length) return usage;
    for (const k of reported) usage[k] = all.reduce<number | null>((a, c) => add(a, c[k]), 0);
    if (all.every(c => c.extra.thinking_tokens !== undefined)) usage.extra.thinking_tokens = all.reduce((a, c) => a + c.extra.thinking_tokens!, 0);
    return usage;
  }
  private streamUsage(): void {
    const next = this.streamed(), key = JSON.stringify([...reported.map(k => next[k]), next.steps]);
    if (key === this.last) return;
    this.last = key; this.sendUsage(next);
  }
  // RC-37: a snapshot at least every 30 s while running, counted from session.started. A long step (a slow tool, a
  // long generation) gives no count until it ends, so the last snapshot is repeated; before the first model call ends
  // that is the empty one (counts null, completeness unknown). Unchanged values are not activity (§10.2).
  private sendUsage(usage: Usage): void {
    this.emit('usage', { ...usage });
    this.repeatUsage();
  }
  private repeatUsage(): void {
    if (this.repeat) clearTimeout(this.repeat);
    this.repeat = setTimeout(() => this.sendUsage(this.streamed()), this.o.usageEveryMs ?? usageEveryMs);
    this.repeat.unref();
  }
  // §11.1 rule 4: result.usage is the conversation's cumulative count. A new conversation's cumulative is the
  // segment; a resumed one's segment is cumulative − baseline, null (never 0, never negative) wherever either side
  // is missing or the counter went backwards. A result without a conversation (agy failed before creating one) counts only itself.
  usage(cancelled: boolean): Usage {
    const r = this.result?.usage;
    if (!r) return this.streamed();
    const usage: Usage = { ...emptyUsage(), extra: {}, steps: this.steps.size, turns: this.turns, completeness: cancelled ? 'partial' : 'exact',
      basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: false, source: 'result.usage' },
      native_cumulative: { ...Object.fromEntries(counters.map(k => [k, r[k]])), extra: { ...r.extra } } };
    const resume = this.o.start.resume;
    if (!this.result!.conversationId || !resume) {
      for (const k of counters) usage[k] = r[k];
      usage.extra = { ...r.extra };
      if (!this.result!.conversationId) { usage.basis.native_scope = 'segment'; usage.native_cumulative = null; }
      return usage;
    }
    const base = resume.usage_baseline;
    if (!base || this.sessionId !== resume.token) { usage.completeness = 'unknown'; return usage; }
    const reset: string[] = [];
    let missing = false;
    // All four counters, as rule 4 says: cache_write_tokens is always null here, so a resumed receipt is unknown
    // even when the three reported counters subtract cleanly (docs/antigravity-bridge.md, known deviations).
    for (const k of counters) {
      const cur = r[k], prev = num(base[k]);
      if (cur === null || prev === null) { missing = true; continue; }
      if (cur < prev) { reset.push(k); continue; }
      usage[k] = cur - prev;
    }
    const baseExtra = (base.extra && typeof base.extra === 'object' ? base.extra : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(r.extra)) if (num(baseExtra[k]) !== null && v >= num(baseExtra[k])!) usage.extra[k] = v - num(baseExtra[k])!;
    if (reset.length) usage.extra.usage_reset = reset;
    if (missing || reset.length) usage.completeness = 'unknown';
    return usage;
  }

  finish(exit: NativeExit, interactive: boolean): Finished {
    this.done = true;
    if (this.repeat) { clearTimeout(this.repeat); this.repeat = null; }
    this.ensureStarted();
    let outcome: Finished['outcome'], error: Finished['error'] = null;
    const tail = exit.stderr.trim().split('\n').slice(-20).join('\n') || null;
    if (exit.cancelled) outcome = 'cancelled';
    else if (this.result?.status === 'SUCCESS') outcome = interactive ? 'awaiting_input' : 'completed';
    else {
      outcome = 'failed';
      if (exit.spawnError) error = errorObject('runner_internal', `cannot start native tool: ${exit.spawnError}`, { code: null, status: null, excerpt: exit.spawnError }, { classified_by: 'structured', resets_at_from: null });
      else if (this.result) error = classify(this.result.error ?? tail, exit.stderr, this.now());
      else error = errorObject('runner_crash', `native process exited without a result (code ${exit.code}, signal ${exit.signal})`,
        { code: exit.code === null ? exit.signal : String(exit.code), status: null, excerpt: tail }, { classified_by: 'exit_code', resets_at_from: null });
    }
    const text = this.result?.status === 'SUCCESS' && this.result.response ? this.result.response : this.lastText;
    const final = text === null ? null : clip(text, 32768);
    return { outcome, error, work_started: this.workStarted, final_message: final?.text ?? null, ...(final?.truncated ? { final_message_truncated: true } : {}),
      usage: this.usage(exit.cancelled), model: this.model(), reasoning_effort: this.effort(), steps: this.steps.size, turns: this.turns,
      resume_token: outcome === 'awaiting_input' ? this.sessionId : null, native_session_id: this.sessionId, native_exit: { code: exit.code, signal: exit.signal } };
  }
}
