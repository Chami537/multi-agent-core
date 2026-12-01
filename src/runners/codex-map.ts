// Pure half of the Codex CLI bridge: catalog parsing, capability declaration, start validation, native
// argv/env, and the translation of `codex exec --json` lines into Runner Protocol events. Every native
// fact used here was checked against codex-cli 0.162.1 recordings (tests/conformance/fixtures/codex);
// see docs/codex-bridge.md for the evidence behind each choice.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { emptyUsage, type Finished, type StartParams, type Usage } from '../core/types.js';
import { redact } from '../host/logs.js';
import type { Emit, NativeExit, NativeTranslator } from './bridge.js';
import { clip, errorObject, RpcError, strict, type ErrorObject, type Evidence, type Violation } from './claude-map.js';

export type { NativeExit } from './bridge.js';
export { RpcError } from './claude-map.js';
export const runner = { id: 'codex', name: 'Codex CLI', impl_version: '0.1.0' } as const;
export const graceS = 10;
const ladder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const tiers = ['low', 'mid', 'high'] as const;
export type Tier = typeof tiers[number];
// Runner-default tiers by model family; `--tier <model>=<tier>` at registration overrides them, and the
// instance configuration can override either (tier_source). A model without a tier is not offered.
const familyTiers: [RegExp, Tier][] = [[/-astra$/, 'high'], [/-sol$/, 'high'], [/-terra$/, 'mid'], [/-luna$/, 'low']];

export interface BridgeOptions { codexBin: string; passEnv: string[]; tiers: Record<string, Tier> }
export interface CatalogModel { id: string; tier: Tier; efforts: { effort: string; native: string | null }[]; default_effort: string; note: string | null }
export interface Catalog { ok: boolean; models: CatalogModel[]; fetched_at: string | null; note: string | null }

// `codex debug models` prints the catalog the CLI would use for this CODEX_HOME: the account's cached remote
// catalog when logged in, the bundled one otherwise. Only `visibility: list` models, or models given a tier
// at registration, are offered; efforts come from supported_reasoning_levels, the default from default_reasoning_level.
export function parseCatalog(stdout: string, options: BridgeOptions, fetchedAt: string): Catalog {
  let entries: Record<string, unknown>[];
  try {
    const parsed = JSON.parse(stdout) as { models?: unknown };
    if (!Array.isArray(parsed.models)) throw new Error('no models array');
    entries = parsed.models as Record<string, unknown>[];
  } catch (e) { return { ok: false, models: [], fetched_at: null, note: `codex debug models gave no catalog: ${String(e instanceof Error ? e.message : e)}` }; }
  const models: CatalogModel[] = [], untiered: string[] = [], dropped = new Set<string>();
  for (const m of entries) {
    if (typeof m.slug !== 'string') continue;
    const id = m.slug;
    const explicit = options.tiers[id];
    if (m.visibility !== 'list' && !explicit) { untiered.push(id); continue; }
    const tier = explicit ?? familyTiers.find(([re]) => re.test(id))?.[1];
    if (!tier) { untiered.push(id); continue; }
    const levels = Array.isArray(m.supported_reasoning_levels) ? (m.supported_reasoning_levels as { effort?: unknown }[]).map(l => l.effort).filter((e): e is string => typeof e === 'string') : [];
    for (const level of levels) if (!(ladder as readonly string[]).includes(level)) dropped.add(level);
    const supported = ladder.filter(l => levels.includes(l));
    // Only what the catalog states: many upgrade entries name a target but no retirement date.
    const upgrade = (m.upgrade && typeof m.upgrade === 'object' ? m.upgrade : {}) as { model?: unknown; retirement_at?: unknown };
    const note = [typeof upgrade.retirement_at === 'string' && upgrade.retirement_at ? `retires ${upgrade.retirement_at}` : null,
      typeof upgrade.model === 'string' && upgrade.model ? `native upgrade target ${upgrade.model}` : null].filter(Boolean).join('; ');
    models.push({ id, tier, efforts: [{ effort: 'default', native: null }, ...supported.map(l => ({ effort: l, native: l }))],
      default_effort: typeof m.default_reasoning_level === 'string' && (supported as string[]).includes(m.default_reasoning_level) ? m.default_reasoning_level : 'default',
      note: note || null });
  }
  const notes = [untiered.length ? `not offered (hidden or no tier): ${untiered.join(', ')}` : null,
    dropped.size ? `native efforts outside the ladder not offered: ${[...dropped].join(', ')}` : null].filter(Boolean);
  return { ok: true, models, fetched_at: fetchedAt, note: notes.length ? notes.join('; ') : null };
}

export function accountHome(env: NodeJS.ProcessEnv): string { return env.MAC_ACCOUNT_HOME ?? join(env.HOME ?? '/nonexistent', '.codex'); }
export function capabilities(env: NodeJS.ProcessEnv, nativeVersion: string | null, catalog: Catalog): Record<string, unknown> {
  const home = accountHome(env);
  const configured = existsSync(home) && statSync(home).isDirectory();
  return { runner: { ...runner, native_version: nativeVersion }, account: { id: env.MAC_ACCOUNT_ID ?? 'default', status: configured ? 'configured' : 'missing_home' },
    features: { read_only: { enforceable: false, mechanism: null },
      usage: { streaming: false, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'], native_cost: false },
      cancel: { control_message: true, grace_s: graceS }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      model_reporting: 'none', effort_reporting: 'none', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: true, file_changes: false } },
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
    // `codex exec resume` also accepts thread names and --last; the bridge only resumes the thread ID it reported.
    if (typeof s.resume.token !== 'string' || !uuid.test(s.resume.token)) throw new RpcError(-32602, 'invalid resume.token');
    if (s.resume.usage_baseline !== null && (typeof s.resume.usage_baseline !== 'object' || Array.isArray(s.resume.usage_baseline))) throw new RpcError(-32602, 'invalid usage_baseline');
  }
  if (s.conformance) { strict(s.conformance, ['scenario']); if (env.MAC_CONFORMANCE !== '1') throw new RpcError(-32006, 'conformance mode disabled'); }
  const violations: Violation[] = [];
  const reject = (rule: string, path: string, message: string) => violations.push({ rule, path, message });
  if (s.workspace.read_only) reject('READ_ONLY_UNSUPPORTED', 'workspace.read_only', 'the bridge runs codex with sandbox_mode danger-full-access; its sandbox is not offered as enforced read-only');
  if (s.forbidden.length) reject('FORBIDDEN_UNSUPPORTED', 'forbidden', 'no forbidden action is enforced by this runner');
  if (s.limits.max_steps !== null) reject('MAX_STEPS_UNSUPPORTED', 'limits.max_steps', 'codex exec has no model-call limit');
  const model = catalog.models.find(m => m.id === s.model.id);
  if (!model) reject('MODEL_UNKNOWN', 'model.id', `model ${s.model.id} is not in the catalog`);
  else {
    const entry = model.efforts.find(e => e.effort === s.reasoning_effort.effort);
    if (!entry) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.effort', `effort ${s.reasoning_effort.effort} is not supported by ${model.id}`);
    else if (entry.native !== s.reasoning_effort.native) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.native', `effort ${entry.effort} maps to native ${entry.native}`);
  }
  if (s.resume && s.interaction !== 'interactive') reject('RESUME_REQUIRES_INTERACTIVE', 'resume', 'resume segments only exist for interactive runs');
  if (s.conformance && !env.MAC_CONFORMANCE_NATIVE_CMD) reject('CONFORMANCE_NATIVE_OVERRIDE_REQUIRED', 'conformance', 'scenarios are replayed by MAC_CONFORMANCE_NATIVE_CMD');
  return { start: s, violations };
}

// --ignore-user-config keeps $CODEX_HOME/config.toml (model, model_reasoning_effort, provider, MCP servers) out
// of the run while auth still comes from CODEX_HOME, so effort `default` means the catalog's native default.
// `exec resume` has no --sandbox flag and resumes read-only unless sandbox_mode is set, so both use -c.
// The prompt travels on stdin (`-`): a 900 KiB prompt does not fit one argv string (MAX_ARG_STRLEN).
export function nativeArgs(s: StartParams): string[] {
  const common = ['--json', '--ignore-user-config', '--skip-git-repo-check', '-m', s.model.id,
    ...(s.reasoning_effort.native === null ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(s.reasoning_effort.native)}`]),
    '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"'];
  return s.resume ? ['exec', 'resume', ...common, s.resume.token, '-'] : ['exec', ...common, '-'];
}
const passNames = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
// Allowlist: host control variables (MAC_CONFORMANCE…), a CODEX_HOME other than the account's, and API keys or
// base URLs that would switch the credential or route never reach the native tool unless registered with --pass-env.
export function nativeEnv(env: NodeJS.ProcessEnv, options: BridgeOptions, start: StartParams | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (passNames.includes(key) || options.passEnv.includes(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_'))) out[key] = value;
  }
  if (env.MAC_ACCOUNT_HOME) out.CODEX_HOME = env.MAC_ACCOUNT_HOME;
  if (start) {
    out.TMPDIR = start.workspace.scratch_dir; out.MAC_RUN_ID = start.run_id; out.MAC_ARTIFACTS_DIR = start.workspace.artifacts_dir;
    if (start.conformance) out.MAC_CONFORMANCE_SCENARIO = JSON.stringify(start.conformance.scenario);
  }
  return out;
}

const commandKind = (item: Record<string, unknown>) => (item.type === 'command_execution' ? 'shell' : 'edit');
function toolSummary(item: Record<string, unknown>): string {
  if (item.type === 'command_execution') return clip(String(item.command ?? ''), 2048).text;
  const changes = Array.isArray(item.changes) ? item.changes as { path?: unknown; kind?: unknown }[] : [];
  return clip(changes.map(c => `${String(c.kind)} ${String(c.path)}`).join(', '), 2048).text;
}

const quotaText = /\[usageLimitExceeded\]|hit your (?:[\w ]+ )?limit|usage limit reached|out of (?:extra )?usage|insufficient[_ ]quota/i;
const regionText = /not available in your (?:country|region)|(?:country|region|territory|location) (?:is )?not supported|unsupported[_ ]country/i;
const overflowText = /context (?:window|length) (?:exceeded|limit)|exceeds? the (?:maximum )?context|context_length_exceeded/i;
const authText = /not logged in|please (?:log ?in|run codex login)|invalid api key|token (?:has )?expired|refresh token/i;
function relative(text: string): number | null {
  const m = /(?:retry after|try again in|resets? in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
  if (!m) return null;
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1);
}
// OpenAI API error codes (error.code, or error.type when the body has no code) with an unambiguous class.
// Codes outside this table fall through to the HTTP status: `server_error` or `invalid_request_error` say no more than it.
const structuredCodes: Record<string, string> = {
  model_not_found: 'model_unavailable', context_length_exceeded: 'context_overflow', insufficient_quota: 'quota_exhausted', usage_limit_reached: 'quota_exhausted', rate_limit_exceeded: 'rate_limited',
  invalid_api_key: 'auth_failed', unsupported_country_region_territory: 'region_restricted',
};
// codex exec reports a fatal error only as text: either an API error body serialized as JSON (model_unavailable
// recording: {status, error: {code, type, message}}) or `unexpected status NNN <reason>: ...` (auth_failed
// recording). Structured code first, then the HTTP status, text patterns only as a fallback.
export function classify(message: string | null, at: number): ErrorObject {
  let text = message ?? '', code: string | null = null, status: number | null = null;
  try {
    const body = JSON.parse(text) as { status?: unknown; error?: { code?: unknown; type?: unknown; message?: unknown } };
    if (body && typeof body === 'object') {
      if (typeof body.status === 'number') status = body.status;
      if (typeof body.error?.code === 'string') code = body.error.code;
      else if (typeof body.error?.type === 'string') code = body.error.type;
      if (typeof body.error?.message === 'string') text = body.error.message;
    }
  } catch { const m = /\bunexpected status (\d{3})\b/.exec(text); if (m) status = Number(m[1]); }
  const native = { code, status, excerpt: message };
  const by = (c: string, classified_by: Evidence['classified_by'], timing: Parameters<typeof errorObject>[4] = {}, resets: Evidence['resets_at_from'] = null) =>
    errorObject(c, text || c, native, { classified_by, resets_at_from: resets }, timing);
  const quota = (classified_by: Evidence['classified_by']) => {
    const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(text)?.[0];
    if (iso) return by('quota_exhausted', classified_by, { resets_at: new Date(iso).toISOString() }, 'text');
    const rel = relative(text);
    return rel === null ? by('quota_exhausted', classified_by) : by('quota_exhausted', classified_by, { resets_at: new Date(at + rel * 1000).toISOString() }, 'relative');
  };
  const structured = code === null ? undefined : structuredCodes[code];
  if (structured === 'quota_exhausted') return quota('structured');
  if (structured === 'rate_limited') return by('rate_limited', 'structured', { retry_after_s: relative(text) });
  if (structured) return by(structured, 'structured');
  if (regionText.test(text)) return by('region_restricted', 'text_pattern');
  if (overflowText.test(text)) return by('context_overflow', 'text_pattern');
  if (quotaText.test(text)) return quota('text_pattern');
  if (status === 401 || status === 403) return by('auth_failed', 'http_status');
  if (status === 429) return by('rate_limited', 'http_status', { retry_after_s: relative(text) });
  if (status !== null && status >= 500 && status <= 504) return by('upstream_unavailable', 'http_status');
  if (status === 404 && /model/i.test(text)) return by('model_unavailable', 'http_status');
  if (status === 400 || status === 413) return by('invalid_request', 'http_status');
  if (authText.test(text)) return by('auth_failed', 'text_pattern');
  return by('runner_internal', status !== null ? 'http_status' : 'exit_code');
}

type Counter = 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens';
const counters: Counter[] = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
interface Cumulative extends Record<Counter, number | null> { extra: Record<string, number> }
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
// turn.completed.usage counts every model call of the thread so far: inside one exec it is the sum over the turn
// (ok_tools), and a resumed exec restores the thread total (resume_turn2). Input includes cached input.
function cumulative(u: Record<string, unknown>): Cumulative {
  const reasoning = num(u.reasoning_output_tokens);
  return { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_tokens: num(u.cached_input_tokens),
    cache_write_tokens: num(u.cache_write_input_tokens), extra: reasoning === null ? {} : { reasoning_output_tokens: reasoning } };
}

const knownItems = new Set(['agent_message', 'reasoning', 'command_execution', 'file_change', 'error']);
export interface TranslatorOptions { start: StartParams; nativeVersion: string | null; now?: () => number }
export class Translator implements NativeTranslator {
  started = false; workStarted = false; turns = 0; sessionId: string | null;
  private calls = new Map<string, number>(); private receipt: Cumulative | null = null;
  private lastTurn: 'completed' | 'failed' | null = null; private failure: string | null = null; private lastText: string | null = null;
  private readonly now: () => number;
  constructor(private readonly o: TranslatorOptions, private readonly emit: Emit) { this.sessionId = o.start.resume?.token ?? null; this.now = o.now ?? Date.now; }

  // codex exec --json names neither the model nor the effort; turn_context in the rollout file only echoes the request.
  private model(): Record<string, unknown> { return { requested: this.o.start.model.id, effective: null, effective_source: 'unknown', auxiliary: [], evidence: null }; }
  private effort(): Record<string, unknown> {
    return { requested: this.o.start.reasoning_effort.effort, requested_native: this.o.start.reasoning_effort.native, effective_native: null, effective: null, effective_source: 'unknown' };
  }
  private ensureStarted(threadId?: unknown): void {
    if (this.started) return;
    this.started = true;
    if (typeof threadId === 'string') this.sessionId = threadId;
    this.emit('session.started', { native_session_id: this.sessionId, model: this.model(), reasoning_effort: this.effort(), native_version: this.o.nativeVersion });
  }
  private unknown(type: string, text: string): void { this.emit('native.unknown', { native_type: type, excerpt: clip(redact(text), 4096).text }); }

  line(text: string): void {
    let o: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object'); o = parsed as Record<string, unknown>; }
    catch { this.ensureStarted(); this.unknown('non_json', text); return; }
    const type = String(o.type);
    if (type === 'thread.started') {
      if (this.started && typeof o.thread_id === 'string') this.sessionId = o.thread_id;
      this.ensureStarted(o.thread_id); return;
    }
    this.ensureStarted();
    if (type === 'turn.started') return;
    if (type === 'item.started' || type === 'item.completed' || type === 'item.updated') return this.item(type, (o.item ?? {}) as Record<string, unknown>, text);
    if (type === 'turn.completed') {
      this.turns++; this.lastTurn = 'completed';
      if (o.usage && typeof o.usage === 'object') this.receipt = cumulative(o.usage as Record<string, unknown>);
      this.emit('turn.completed', { turn: this.turns, stop_reason: 'end_turn' }); return;
    }
    if (type === 'turn.failed') {
      this.turns++; this.lastTurn = 'failed';
      const error = (o.error ?? {}) as { message?: unknown };
      this.failure = typeof error.message === 'string' ? error.message : null;
      this.emit('turn.completed', { turn: this.turns, stop_reason: 'other' }); return;
    }
    if (type === 'error') return this.error(typeof o.message === 'string' ? o.message : '');
    this.unknown(type, text);
  }
  // `Reconnecting... n/m (<cause>)` is a retry the native performs itself: a non-fatal error event.
  // Any other top-level error repeats the coming turn.failed, so it is only logged.
  private error(message: string): void {
    const retry = /^Reconnecting\.\.\. (\d+\/\d+) \((.*)\)$/s.exec(message);
    if (!retry) { this.emit('log', { level: 'warn', message: clip(redact(message), 4096).text }); return; }
    const error = classify(retry[2]!, this.now());
    this.emit('error', { error: { ...error, retryable: true, message: clip(`native retry ${retry[1]}: ${error.message}`, 2048).text } });
  }
  private item(event: string, item: Record<string, unknown>, text: string): void {
    const kind = String(item.type);
    if (!knownItems.has(kind)) { this.unknown(`item/${kind}`, text); return; }
    if (kind === 'error') { if (event === 'item.completed') this.emit('log', { level: 'warn', message: clip(redact(String(item.message ?? '')), 4096).text }); return; }
    if (event !== 'item.completed' && !(event === 'item.started' && (kind === 'command_execution' || kind === 'file_change'))) return;
    const id = String(item.id);
    this.workStarted = true;
    if (kind === 'agent_message') {
      const raw = String(item.text ?? ''); this.lastText = raw;
      const { text: body, truncated } = clip(raw, 262144);
      this.emit('message', { role: 'assistant', text: body, truncated, final: false }); return;
    }
    if (kind === 'reasoning') {
      const { text: body, truncated } = clip(String(item.text ?? ''), 262144);
      this.emit('reasoning', { text: body, summary: true, redacted: false, truncated }); return;
    }
    if (!this.calls.has(id)) {
      this.calls.set(id, this.now());
      const input = kind === 'command_execution' ? { command: item.command } : { changes: item.changes };
      const big = Buffer.byteLength(JSON.stringify(input)) > 65536;
      this.emit('tool.call', { call_id: id, tool: kind, kind: commandKind(item), summary: toolSummary(item), input: big ? null : input, ...(big ? { input_truncated: true } : {}) });
    }
    if (event !== 'item.completed') return;
    const output = typeof item.aggregated_output === 'string' && item.aggregated_output ? clip(item.aggregated_output, 16384).text : null;
    this.emit('tool.result', { call_id: id, status: item.status === 'completed' ? 'ok' : 'error', summary: null, output_excerpt: output,
      exit_code: num(item.exit_code), duration_ms: this.now() - this.calls.get(id)! });
  }

  // §11.1 rule 4: a new thread's cumulative is the segment; a resumed thread's segment is cumulative − baseline,
  // with null (never 0, never negative) wherever either side is missing or the counter went backwards.
  usage(cancelled: boolean): Usage {
    const r = this.receipt;
    if (!r) return { ...emptyUsage(), turns: this.turns };
    const resume = this.o.start.resume;
    const usage: Usage = { ...emptyUsage(), extra: {}, turns: this.turns, completeness: cancelled ? 'partial' : 'exact',
      basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'turn.completed.usage' },
      native_cumulative: { ...Object.fromEntries(counters.map(k => [k, r[k]])), extra: { ...r.extra } } };
    if (!resume) { for (const k of counters) usage[k] = r[k]; usage.extra = { ...r.extra }; return usage; }
    const base = resume.usage_baseline;
    if (!base || this.sessionId !== resume.token) { usage.completeness = 'unknown'; return usage; }
    const reset: string[] = [];
    let missing = false;
    const minus = (cur: number | null, prev: unknown, name: string): number | null => {
      const b = num(prev);
      if (cur === null || b === null) { missing = true; return null; }
      if (cur < b) { reset.push(name); return null; }
      return cur - b;
    };
    for (const k of counters) usage[k] = minus(r[k], base[k], k);
    const baseExtra = (base.extra && typeof base.extra === 'object' ? base.extra : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(r.extra)) if (num(baseExtra[k]) !== null && v >= num(baseExtra[k])!) usage.extra[k] = v - num(baseExtra[k])!;
    if (reset.length) usage.extra.usage_reset = reset;
    if (missing || reset.length) usage.completeness = 'unknown';
    return usage;
  }

  finish(exit: NativeExit, interactive: boolean): Finished {
    this.ensureStarted();
    let outcome: Finished['outcome'], error: Finished['error'] = null;
    if (exit.cancelled) outcome = 'cancelled';
    else if (this.lastTurn === 'completed') outcome = interactive ? 'awaiting_input' : 'completed';
    else {
      outcome = 'failed';
      const tail = exit.stderr.trim().split('\n').slice(-20).join('\n') || null;
      if (exit.spawnError) error = errorObject('runner_internal', `cannot start native tool: ${exit.spawnError}`, { code: null, status: null, excerpt: exit.spawnError }, { classified_by: 'structured', resets_at_from: null });
      else if (this.lastTurn === 'failed') error = classify(this.failure, this.now());
      else error = errorObject('runner_crash', `native process exited without a turn result (code ${exit.code}, signal ${exit.signal})`,
        { code: exit.code === null ? exit.signal : String(exit.code), status: null, excerpt: tail }, { classified_by: 'exit_code', resets_at_from: null });
    }
    const final = this.lastText === null ? null : clip(this.lastText, 32768);
    return { outcome, error, work_started: this.workStarted, final_message: final?.text ?? null, ...(final?.truncated ? { final_message_truncated: true } : {}),
      usage: this.usage(exit.cancelled), model: this.model(), reasoning_effort: this.effort(), steps: null, turns: this.turns,
      resume_token: outcome === 'awaiting_input' ? this.sessionId : null, native_session_id: this.sessionId, native_exit: { code: exit.code, signal: exit.signal } };
  }
}
