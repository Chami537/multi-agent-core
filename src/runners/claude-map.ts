// Pure half of the Claude Code bridge: capability declaration, start validation, native argv/env,
// and the translation of `claude -p --output-format stream-json --verbose` lines into Runner
// Protocol events. Every native fact used here was checked against Claude Code 2.1.310 recordings
// (tests/conformance/fixtures/claude); see docs/claude-bridge.md for the evidence behind each choice.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { emptyUsage, type Finished, type StartParams, type Usage } from '../core/types.js';
import { redact } from '../host/logs.js';

export const runner = { id: 'claude', name: 'Claude Code', impl_version: '0.1.0' } as const;
export const graceS = 10;
export const permissionModes = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'] as const;
const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// Static copy of the built-in model table of Claude Code 2.1.310: each entry carries the
// effort/max_effort/xhigh_effort capabilities, and default_effort is the native default.
export const models = [
  { id: 'claude-fable-5-1', tier: 'high', default_effort: 'high' },
  { id: 'claude-opus-5-5', tier: 'high', default_effort: 'medium' },
  { id: 'claude-sonnet-5-5', tier: 'mid', default_effort: 'medium' },
  { id: 'claude-haiku-5-5', tier: 'low', default_effort: 'medium' },
] as const;
export const efforts: { effort: string; native: string | null }[] = [{ effort: 'default', native: null }, ...levels.map(l => ({ effort: l, native: l }))];

export class RpcError extends Error { constructor(readonly code: number, message: string, readonly data: unknown = null) { super(message); } }
export function strict(value: Record<string, unknown>, keys: string[]): void {
  const unknown = Object.keys(value).filter(k => !keys.includes(k));
  if (unknown.length) throw new RpcError(-32602, 'unknown field', { unknown_fields: unknown });
}

export function accountHome(env: NodeJS.ProcessEnv): string { return env.MAC_ACCOUNT_HOME ?? join(env.HOME ?? '/nonexistent', '.claude'); }
export function capabilities(env: NodeJS.ProcessEnv, nativeVersion: string | null): Record<string, unknown> {
  const home = accountHome(env);
  const configured = existsSync(home) && statSync(home).isDirectory();
  return { runner: { ...runner, native_version: nativeVersion }, account: { id: env.MAC_ACCOUNT_ID ?? 'default', status: configured ? 'configured' : 'missing_home' },
    features: { read_only: { enforceable: false, mechanism: null },
      usage: { streaming: true, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'], native_cost: true },
      cancel: { control_message: true, grace_s: graceS }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      model_reporting: 'per_event', effort_reporting: 'none', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: true, file_changes: false } },
    models: models.map(m => ({ ...m, aliases: [], efforts, availability: 'assumed', verified_at: null, note: null })),
    catalog: { source: 'static', fetched_at: null, note: 'built-in model table of Claude Code 2.1.310; per-model effort support from its capabilities' },
    probe: { levels: ['auth'], components: ['auth'] }, conformance: { native_override: true, scenarios: true }, extensions: [] };
}

export interface Violation { rule: string; path: string; message: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Throws RpcError for malformed commands; returns capability violations for -32005 / validate.
export function checkStart(input: Record<string, unknown>, env: NodeJS.ProcessEnv, partial = false): { start: StartParams; violations: Violation[] } {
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
    if (typeof s.resume.token !== 'string' || !uuid.test(s.resume.token)) throw new RpcError(-32602, 'invalid resume.token');
    if (s.resume.usage_baseline !== null && (typeof s.resume.usage_baseline !== 'object' || Array.isArray(s.resume.usage_baseline))) throw new RpcError(-32602, 'invalid usage_baseline');
  }
  if (s.conformance) { strict(s.conformance, ['scenario']); if (env.MAC_CONFORMANCE !== '1') throw new RpcError(-32006, 'conformance mode disabled'); }
  const violations: Violation[] = [];
  const reject = (rule: string, path: string, message: string) => violations.push({ rule, path, message });
  if (s.workspace.read_only) reject('READ_ONLY_UNSUPPORTED', 'workspace.read_only', 'Claude Code permission modes are not an enforced read-only sandbox');
  if (s.forbidden.length) reject('FORBIDDEN_UNSUPPORTED', 'forbidden', 'no forbidden action is enforced by this runner');
  if (s.limits.max_steps !== null) reject('MAX_STEPS_UNSUPPORTED', 'limits.max_steps', '--max-turns bounds only the main loop; subagents and nested CLI calls escape it');
  const model = models.find(m => m.id === s.model.id);
  if (!model) reject('MODEL_UNKNOWN', 'model.id', `model ${s.model.id} is not in the catalog`);
  else {
    const entry = efforts.find(e => e.effort === s.reasoning_effort.effort);
    if (!entry) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.effort', `effort ${s.reasoning_effort.effort} is not supported by ${model.id}`);
    else if (entry.native !== s.reasoning_effort.native) reject('EFFORT_UNSUPPORTED', 'reasoning_effort.native', `effort ${entry.effort} maps to native ${entry.native}`);
  }
  if (s.resume && s.interaction !== 'interactive') reject('RESUME_REQUIRES_INTERACTIVE', 'resume', 'resume segments only exist for interactive runs');
  if (s.conformance && !env.MAC_CONFORMANCE_NATIVE_CMD) reject('CONFORMANCE_NATIVE_OVERRIDE_REQUIRED', 'conformance', 'scenarios are replayed by MAC_CONFORMANCE_NATIVE_CMD');
  return { start: s, violations };
}

export interface BridgeOptions { claudeBin: string; permissionMode: string; passEnv: string[] }
// Only the conformance suite may replace the native binary (§16.2); the JSON form carries stub options.
export function nativeCommand(env: NodeJS.ProcessEnv, options: BridgeOptions): string[] {
  const override = env.MAC_CONFORMANCE === '1' ? env.MAC_CONFORMANCE_NATIVE_CMD : undefined;
  if (!override) return [options.claudeBin];
  const parsed: unknown = override.trimStart().startsWith('[') ? JSON.parse(override) : [override];
  if (!Array.isArray(parsed) || !parsed.length || parsed.some(a => typeof a !== 'string')) throw new Error('invalid MAC_CONFORMANCE_NATIVE_CMD');
  return parsed as string[];
}
// The prompt travels on stdin: a 900 KiB prompt does not fit one argv string (MAX_ARG_STRLEN).
export function nativeArgs(s: StartParams, sessionId: string, options: BridgeOptions): string[] {
  return ['-p', '--output-format', 'stream-json', '--verbose', '--model', s.model.id,
    ...(s.reasoning_effort.native === null ? [] : ['--effort', s.reasoning_effort.native]),
    ...(s.resume ? ['--resume', s.resume.token] : ['--session-id', sessionId]),
    '--permission-mode', options.permissionMode, '--permission-prompts', 'none', '--add-dir', s.workspace.artifacts_dir, s.workspace.scratch_dir];
}
const passNames = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
// Allowlist: host control variables (MAC_CONFORMANCE…) and model/effort overrides such as CLAUDE_EFFORT never reach the native tool.
export function nativeEnv(env: NodeJS.ProcessEnv, options: BridgeOptions, start: StartParams | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (passNames.includes(key) || options.passEnv.includes(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_'))) out[key] = value;
  }
  if (env.MAC_ACCOUNT_HOME) out.CLAUDE_CONFIG_DIR = env.MAC_ACCOUNT_HOME;
  out.DISABLE_AUTOUPDATER = '1';
  if (start) {
    out.TMPDIR = start.workspace.scratch_dir; out.MAC_RUN_ID = start.run_id; out.MAC_ARTIFACTS_DIR = start.workspace.artifacts_dir;
    if (start.conformance) out.MAC_CONFORMANCE_SCENARIO = JSON.stringify(start.conformance.scenario);
  }
  return out;
}
export function gatewayInUse(env: Record<string, string>): boolean {
  const base = env.ANTHROPIC_BASE_URL;
  try { return !!base && new URL(base).hostname !== 'api.anthropic.com'; } catch { return !!base; }
}

// Truncate so that the JSON-escaped form fits the byte budget (control characters escape to 6 bytes).
export function clip(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(text)) <= maxBytes) return { text, truncated: false };
  let lo = 0, hi = text.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (Buffer.byteLength(JSON.stringify(text.slice(0, mid))) <= maxBytes) lo = mid; else hi = mid - 1; }
  let end = lo; const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return { text: text.slice(0, end), truncated: true };
}
const kinds: Record<string, string> = { Bash: 'shell', BashOutput: 'shell', KillShell: 'shell', PowerShell: 'shell', Read: 'read', NotebookRead: 'read', Write: 'write',
  Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Grep: 'search', Glob: 'search', LS: 'search', ToolSearch: 'search', WebFetch: 'fetch', WebSearch: 'fetch', Task: 'task', Agent: 'task' };
export function toolKind(name: string): string { return kinds[name] ?? (name.startsWith('mcp__') ? 'mcp' : 'other'); }
function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick = ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'description', 'path'].map(k => input[k]).find(v => typeof v === 'string');
  return clip(typeof pick === 'string' ? pick : `${name} ${JSON.stringify(input)}`, 2048).text;
}

type Category = 'quota' | 'auth' | 'gateway' | 'upstream' | 'service' | 'access' | 'request' | 'limit' | 'agent' | 'runner';
// The codes this bridge can emit. No gateway component is declared, so never gateway_unavailable; and
// `--permission-prompts none` turns every prompt into a denied tool result, so the native never blocks on one
// and permission_blocked cannot occur.
const codes: Record<string, [Category, 'account' | 'runner' | 'run', boolean]> = {
  quota_exhausted: ['quota', 'account', true], rate_limited: ['quota', 'account', true], auth_failed: ['auth', 'account', true],
  upstream_unavailable: ['upstream', 'runner', true], service_unavailable: ['service', 'runner', true], region_restricted: ['access', 'runner', false],
  invalid_request: ['request', 'run', false], model_unavailable: ['request', 'account', false], step_limit_reached: ['limit', 'run', false],
  context_overflow: ['agent', 'run', false], runner_crash: ['runner', 'run', true], runner_internal: ['runner', 'run', false] };
export type ErrorObject = Finished['error'] & {};
export interface Evidence { classified_by: 'structured' | 'http_status' | 'text_pattern' | 'exit_code'; resets_at_from: 'structured' | 'text' | 'relative' | null }
export function errorObject(code: string, message: string, native: { code: string | null; status: number | null; excerpt: string | null }, evidence: Evidence,
  timing: { retry_after_s?: number | null; resets_at?: string | null } = {}): ErrorObject {
  const [category, scope, retryable] = codes[code]!;
  const attribution = code === 'upstream_unavailable' ? 'upstream' : code === 'service_unavailable' ? 'unknown' : null;
  return { category, code, scope, message: clip(redact(message), 2048).text, retryable, retry_after_s: timing.retry_after_s ?? null, resets_at: timing.resets_at ?? null,
    native: { ...native, excerpt: native.excerpt === null ? null : clip(redact(native.excerpt), 2048).text }, evidence: { ...evidence, attribution } };
}
export interface RateLimitInfo { status?: string; resetsAt?: number | string | null; rateLimitType?: string | null }
export interface NativeFailure { subtype: string | null; code: string | null; status: number | null; text: string | null; rateLimit: RateLimitInfo | null; gateway: boolean; at: number }
function resetsAt(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value < 1e11 ? value * 1000 : value).toISOString();
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}
const quotaText = /hit your (?:[\w ]+ )?limit|usage limit reached|out of (?:extra )?usage|credit balance is too low/i;
const regionText = /not available in your (?:country|region)|(?:country|region|location) (?:is )?not supported|unsupported[_ ]country/i;
const overflowText = /prompt is too long|context (?:window|length) (?:exceeded|limit)|exceeds? the maximum context/i;
const authText = /not logged in|please run \/login|invalid api key|oauth token (?:has )?expired|authentication[_ ]failed/i;
// Structured fields first (assistant.error enum, result subtype, api_error_status), text only as a fallback.
export function classify(f: NativeFailure): ErrorObject {
  const text = f.text ?? '';
  const native = { code: f.code ?? f.subtype, status: f.status, excerpt: f.text };
  const by = (code: string, classified_by: Evidence['classified_by'], timing: Parameters<typeof errorObject>[4] = {}, resets: Evidence['resets_at_from'] = null) =>
    errorObject(code, text || f.code || code, native, { classified_by, resets_at_from: resets }, timing);
  const quota = (classified_by: Evidence['classified_by']) => {
    const structured = resetsAt(f.rateLimit?.resetsAt);
    if (structured) return by('quota_exhausted', classified_by, { resets_at: structured }, 'structured');
    const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(text)?.[0];
    if (iso) return by('quota_exhausted', classified_by, { resets_at: new Date(iso).toISOString() }, 'text');
    const rel = relative(text);
    return rel === null ? by('quota_exhausted', classified_by) : by('quota_exhausted', classified_by, { resets_at: new Date(f.at + rel * 1000).toISOString() }, 'relative');
  };
  const unavailable = (classified_by: Evidence['classified_by']) => by(f.gateway ? 'service_unavailable' : 'upstream_unavailable', classified_by);
  if (f.subtype === 'error_max_turns') return by('step_limit_reached', 'structured');
  if (regionText.test(text)) return by('region_restricted', 'text_pattern');
  if (overflowText.test(text)) return by('context_overflow', 'text_pattern');
  switch (f.code) {
    case 'authentication_failed': case 'oauth_org_not_allowed': case 'account_on_hold': case 'verification_required': case 'cloud_credential_error': return by('auth_failed', 'structured');
    case 'billing_error': return quota('structured');
    case 'rate_limit':
      if (f.rateLimit?.status === 'rejected') return quota('structured');
      if (quotaText.test(text)) return quota('text_pattern');
      return by('rate_limited', 'structured', { retry_after_s: relative(text) });
    case 'overloaded': return by('upstream_unavailable', 'structured');
    case 'server_error': return unavailable('structured');
    case 'model_not_found': return by('model_unavailable', 'structured');
    case 'invalid_request': return by('invalid_request', 'structured');
    case 'max_output_tokens': return by('runner_internal', 'structured');
  }
  if (f.status === 401 || f.status === 403) return by('auth_failed', 'http_status');
  if (f.status === 429) return quotaText.test(text) ? quota('text_pattern') : by('rate_limited', 'http_status', { retry_after_s: relative(text) });
  if (f.status === 529) return by('upstream_unavailable', 'http_status');
  if (f.status !== null && f.status >= 500 && f.status <= 504) return unavailable('http_status');
  if (f.status === 404 && /model/i.test(text)) return by('model_unavailable', 'http_status');
  if (f.status === 400 || f.status === 413) return by('invalid_request', 'http_status');
  if (quotaText.test(text)) return quota('text_pattern');
  if (authText.test(text)) return by('auth_failed', 'text_pattern');
  if (/overloaded/i.test(text)) return by('upstream_unavailable', 'text_pattern');
  if (/\b(?:API Error: )?5\d\d\b.*(?:status|error)/i.test(text)) return unavailable('text_pattern');
  // Nothing recognised the failure: runner_internal rests only on the native having failed, so the evidence names
  // the HTTP status it gave, or else its failing exit, never a structured code.
  return by('runner_internal', f.status !== null ? 'http_status' : 'exit_code');
}
function relative(text: string): number | null {
  const m = /(?:retry after|try again in|resets? in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
  if (!m) return null;
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1);
}

type Counter = 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens';
const counters: Counter[] = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
type Counts = Record<Counter, number | null>;
interface Receipt { counts: Counts; cost: number | null; extra: Record<string, number>; exact: boolean; source: string }
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const add = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);
function messageCounts(u: Record<string, unknown> | undefined): Counts {
  return { input_tokens: num(u?.input_tokens), output_tokens: num(u?.output_tokens), cache_read_tokens: num(u?.cache_read_input_tokens), cache_write_tokens: num(u?.cache_creation_input_tokens) };
}
// result.usage is the main agent loop only; model_usage_since_last_result covers every model call
// (subagents, auxiliary models) since the previous result of this process, so it is the exact receipt.
function receipt(result: Record<string, unknown>): Receipt {
  const since = result.model_usage_since_last_result as Record<string, Record<string, unknown>> | undefined;
  const entries = since && typeof since === 'object' ? Object.values(since) : null;
  if (entries && entries.length) {
    const sum = (key: string) => entries.reduce<number | null>((acc, e) => add(acc, num(e[key])), 0);
    const extra: Record<string, number> = {};
    for (const [key, name] of [['thinkingTokens', 'thinking_tokens'], ['webSearchRequests', 'web_search_requests']] as const) { const v = sum(key); if (v !== null) extra[name] = v; }
    return { counts: { input_tokens: sum('inputTokens'), output_tokens: sum('outputTokens'), cache_read_tokens: sum('cacheReadInputTokens'), cache_write_tokens: sum('cacheCreationInputTokens') },
      cost: sum('costUSD'), extra, exact: true, source: 'result.model_usage_since_last_result' };
  }
  const usage = result.usage as Record<string, unknown> | undefined;
  // An empty per-invocation table means the native made no model call: its explicit zeros are exact.
  if (usage) return { counts: messageCounts(usage), cost: entries ? 0 : null, extra: {}, exact: !!entries, source: 'result.usage' };
  return { counts: { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null }, cost: null, extra: {}, exact: false, source: 'result' };
}

const ignoredSystem = new Set(['thinking_tokens', 'status', 'session_state_changed', 'session_title_changed', 'session_metadata', 'turn_duration', 'turn_starting',
  'turn_began_before_init', 'turn_handoff_available', 'background_tasks_changed', 'vcs_state_changed', 'control_request_progress', 'dev_intent', 'worker_shutting_down',
  'ui_invalidate', 'ui_toast', 'ui_status', 'ui_scroll', 'ui_panes', 'ui_log', 'ui_focus', 'hook_started', 'hook_progress', 'hook_response']);
const loggedSystem = new Set(['informational', 'notification', 'local_command', 'task_started', 'task_progress', 'task_notification', 'task_updated', 'task_summary',
  'turn_preempted', 'model_refusal_no_fallback', 'stop_hook_summary', 'scheduled_task_fire', 'tool_host_result', 'permission_denied']);
const ignoredTypes = new Set(['stream_event', 'keep_alive', 'tool_progress', 'tool_use_summary', 'prompt_suggestion', 'control_request', 'control_response']);
const fallbacks = new Set(['model_fallback', 'model_refusal_fallback', 'model_consent_fallback']);

export interface TranslatorOptions { start: StartParams; sessionId: string; nativeVersion: string | null; gateway: boolean; now?: () => number }
export interface NativeExit { code: number | null; signal: string | null; cancelled: boolean; spawnError: string | null; stderr: string }
type Emit = (type: string, data: Record<string, unknown>) => void;
export class Translator {
  started = false; workStarted = false; steps = 0; turns = 0; sessionId: string;
  private effective: string | null = null; private evidence: string | null = null; private auxiliary = new Set<string>();
  private pending = new Map<string, Counts>(); private settled: Receipt[] = []; private seen = new Set<string>();
  private calls = new Map<string, number>(); private denied = new Set<string>();
  private results: Record<string, unknown>[] = []; private apiError: Omit<NativeFailure, 'subtype' | 'rateLimit' | 'gateway' | 'at'> | null = null;
  private rateLimit: RateLimitInfo | null = null; private lastText: string | null = null; private last: Usage | null = null;
  private readonly now: () => number;
  constructor(private readonly o: TranslatorOptions, private readonly emit: Emit) { this.sessionId = o.sessionId; this.now = o.now ?? Date.now; }

  private model(): Record<string, unknown> {
    return { requested: this.o.start.model.id, effective: this.effective, effective_source: this.effective === null ? 'unknown' : 'native_reported',
      auxiliary: [...this.auxiliary].filter(m => m !== this.effective), evidence: this.evidence };
  }
  // Claude Code downgrades effort per model silently and never prints the applied level in stream-json.
  private effort(): Record<string, unknown> {
    return { requested: this.o.start.reasoning_effort.effort, requested_native: this.o.start.reasoning_effort.native, effective_native: null, effective: null, effective_source: 'unknown' };
  }
  private ensureStarted(init?: Record<string, unknown>): void {
    if (this.started) return;
    this.started = true;
    if (typeof init?.session_id === 'string') this.sessionId = init.session_id;
    const version = typeof init?.claude_code_version === 'string' ? init.claude_code_version : this.o.nativeVersion;
    this.emit('session.started', { native_session_id: this.sessionId, model: this.model(), reasoning_effort: this.effort(), native_version: version });
  }
  private observeModel(model: unknown, evidence: string, reason: string | null): void {
    if (typeof model !== 'string' || !model || model === '<synthetic>' || model === this.effective) return;
    const first = this.effective === null;
    this.effective = model; this.evidence = evidence;
    this.emit('model.changed', { model: this.model(), reasoning_effort: null, reason: reason ?? (first ? 'first_reported' : 'native_reported_change') });
  }
  usage(final: boolean, cancelled = false): Usage {
    const counts = Object.fromEntries(counters.map(k => [k, [...this.settled.map(r => r.counts), ...this.pending.values()].reduce<number | null>((a, c) => add(a, c[k]), 0)])) as Counts;
    const any = this.settled.length > 0 || this.pending.size > 0;
    const extra: Record<string, unknown> = {};
    for (const r of this.settled) for (const [k, v] of Object.entries(r.extra)) extra[k] = ((extra[k] as number | undefined) ?? 0) + v;
    const sources = [...new Set(this.settled.map(r => r.source)), ...(this.pending.size ? ['assistant.message.usage'] : [])];
    const exact = final && !cancelled && this.settled.length > 0 && this.pending.size === 0 && this.settled.every(r => r.exact);
    const cost = this.settled.length && this.pending.size === 0 ? this.settled.reduce<number | null>((a, r) => add(a, r.cost), 0) : null;
    const usage: Usage = { ...emptyUsage(), ...(any ? counts : {}), extra, completeness: any ? (exact ? 'exact' : 'partial') : 'unknown', native_cost_usd: cost,
      steps: this.steps, turns: this.turns, basis: { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: sources.length ? sources.join('+') : null }, native_cumulative: null };
    // Streamed per-message output counts are provisional; never report a counter below an earlier event (§11.1 rule 5).
    if (this.last) {
      const clamped = counters.filter(k => usage[k] !== null && this.last![k] !== null && usage[k]! < this.last![k]!);
      for (const k of clamped) usage[k] = this.last[k];
      if (clamped.length) { usage.extra.usage_clamped = clamped; usage.completeness = 'partial'; }
    }
    return usage;
  }
  private emitUsage(): void {
    const next = this.usage(false);
    const key = (u: Usage) => JSON.stringify([...counters.map(k => u[k]), u.steps, u.turns, u.native_cost_usd]);
    if (this.last && key(this.last) === key(next)) return;
    this.last = next; this.emit('usage', { ...next });
  }

  line(text: string): void {
    let o: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object'); o = parsed as Record<string, unknown>; }
    catch { this.ensureStarted(); this.emit('native.unknown', { native_type: 'non_json', excerpt: clip(redact(text), 4096).text }); return; }
    const type = String(o.type), subtype = typeof o.subtype === 'string' ? o.subtype : null;
    this.ensureStarted(type === 'system' && subtype === 'init' ? o : undefined);
    if (type === 'system') return this.system(subtype, o, text);
    if (type === 'assistant') return this.assistant(o);
    if (type === 'user') return this.user(o);
    if (type === 'result') return this.result(o);
    if (type === 'rate_limit_event') return this.limit(o);
    if (!ignoredTypes.has(type)) this.emit('native.unknown', { native_type: type, excerpt: clip(redact(text), 4096).text });
  }
  private system(subtype: string | null, o: Record<string, unknown>, text: string): void {
    if (subtype === 'init' || (subtype && ignoredSystem.has(subtype))) return;
    if (subtype === 'compact_boundary') { this.emit('message', { role: 'system', text: clip(`context compacted: ${JSON.stringify(o.compact_metadata ?? null)}`, 262144).text, truncated: false, final: false }); return; }
    if (subtype === 'api_retry') {
      const error = classify({ subtype: null, code: typeof o.error === 'string' ? o.error : null, status: num(o.error_status), text: null, rateLimit: null, gateway: this.o.gateway, at: this.now() });
      const delay = num(o.retry_delay_ms);
      this.emit('error', { error: { ...error, retryable: true, retry_after_s: delay === null ? null : Math.ceil(delay / 1000), message: `native retry ${String(o.attempt)}/${String(o.max_retries)}: ${error.message}` } });
      return;
    }
    if (subtype && fallbacks.has(subtype)) { this.observeModel(o.fallbackModel, `system.${subtype}`, typeof o.content === 'string' ? clip(o.content, 2048).text : subtype); return; }
    if (subtype && loggedSystem.has(subtype)) {
      if (subtype === 'permission_denied' && typeof o.tool_use_id === 'string') this.denied.add(o.tool_use_id);
      const detail = ['message', 'content', 'summary', 'description'].map(k => o[k]).find(v => typeof v === 'string');
      this.emit('log', { level: subtype === 'permission_denied' ? 'warn' : 'info', message: clip(redact(`${subtype}${typeof detail === 'string' ? `: ${detail}` : ''}`), 4096).text });
      return;
    }
    this.emit('native.unknown', { native_type: `system/${subtype ?? ''}`, excerpt: clip(redact(text), 4096).text });
  }
  private assistant(o: Record<string, unknown>): void {
    const message = (o.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(message.content) ? message.content as Record<string, unknown>[] : [];
    // API failures arrive as synthetic assistant messages; they are evidence for run.finished, not agent work.
    if (o.is_api_error_message === true || typeof o.error === 'string' || message.model === '<synthetic>') {
      this.apiError = { code: typeof o.error === 'string' ? o.error : null, status: num(o.api_error_status),
        text: content.map(c => (typeof c.text === 'string' ? c.text : '')).join('\n') || null };
      return;
    }
    const id = typeof message.id === 'string' ? message.id : `anon-${this.seen.size}`;
    if (!this.seen.has(id)) { this.seen.add(id); this.steps++; }
    this.observeModel(message.model, 'assistant_message', null);
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const { text, truncated } = clip(block.text, 262144);
        this.workStarted = true; this.lastText = block.text;
        this.emit('message', { role: 'assistant', text, truncated, final: message.stop_reason === 'end_turn' });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        const raw = typeof block.thinking === 'string' && block.thinking ? block.thinking : null;
        const { text, truncated } = raw === null ? { text: null, truncated: false } : clip(raw, 262144);
        this.workStarted = true;
        this.emit('reasoning', { text, summary: raw !== null, redacted: raw === null, truncated });
      } else if (block.type === 'tool_use') {
        const callId = String(block.id), name = String(block.name), input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
        const big = Buffer.byteLength(JSON.stringify(input)) > 65536;
        this.workStarted = true; this.calls.set(callId, this.now());
        this.emit('tool.call', { call_id: callId, tool: name, kind: toolKind(name), summary: toolSummary(name, input), input: big ? null : input, ...(big ? { input_truncated: true } : {}) });
      }
    }
    if (message.usage && typeof message.usage === 'object') { this.pending.set(id, messageCounts(message.usage as Record<string, unknown>)); this.emitUsage(); }
  }
  private user(o: Record<string, unknown>): void {
    const message = (o.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(message.content) ? message.content as Record<string, unknown>[] : [];
    const meta = Array.isArray(o.tool_result_meta) ? o.tool_result_meta as Record<string, unknown>[] : [];
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const callId = String(block.tool_use_id);
      const body = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? (block.content as Record<string, unknown>[]).map(c => (typeof c.text === 'string' ? c.text : `[${String(c.type)}]`)).join('\n') : '';
      const decision = (meta.find(m => m.id === callId)?.permission_decision as Record<string, unknown> | undefined)?.decision;
      const denied = this.denied.has(callId) || decision === 'deny' || decision === 'reject';
      const exit = block.is_error === true ? /^Exit code (\d+)/.exec(body)?.[1] : undefined;
      const started = this.calls.get(callId);
      this.workStarted = true;
      this.emit('tool.result', { call_id: callId, status: denied ? 'denied' : block.is_error === true ? 'error' : 'ok', summary: null,
        output_excerpt: body ? clip(body, 16384).text : null, exit_code: exit === undefined ? null : Number(exit), duration_ms: started === undefined ? null : this.now() - started });
    }
  }
  private result(o: Record<string, unknown>): void {
    this.results.push(o); this.turns++;
    this.settled.push(receipt(o)); this.pending.clear();
    const since = o.model_usage_since_last_result;
    if (since && typeof since === 'object') for (const m of Object.keys(since)) if (m !== '<synthetic>') this.auxiliary.add(m);
    this.emitUsage();
    this.emit('turn.completed', { turn: this.turns, stop_reason: o.subtype === 'error_max_turns' ? 'max_steps' : o.stop_reason === 'end_turn' && o.is_error !== true ? 'end_turn' : 'other' });
  }
  private limit(o: Record<string, unknown>): void {
    const info = (o.rate_limit_info ?? {}) as RateLimitInfo;
    if (info.status === 'rejected') this.rateLimit = info;
    if (info.status !== 'allowed_warning' && info.status !== 'rejected') return;
    this.emit('limit.notice', { kind: 'quota', level: 'warning', resets_at: resetsAt(info.resetsAt), message: `rate limit ${info.status}${info.rateLimitType ? ` (${info.rateLimitType})` : ''}` });
  }

  finish(exit: NativeExit, interactive: boolean): Finished {
    this.ensureStarted();
    const last = this.results.at(-1);
    const ok = !!last && last.is_error !== true && last.subtype === 'success';
    const failure = (): NativeFailure => ({ subtype: typeof last?.subtype === 'string' ? last.subtype : null, code: this.apiError?.code ?? null,
      status: num(last?.api_error_status) ?? this.apiError?.status ?? null, rateLimit: this.rateLimit, gateway: this.o.gateway, at: this.now(),
      text: (typeof last?.result === 'string' && last.result) || (Array.isArray(last?.errors) ? (last.errors as unknown[]).map(String).join('\n') : '') || this.apiError?.text || null });
    let outcome: Finished['outcome'], error: Finished['error'] = null;
    if (exit.cancelled) outcome = 'cancelled';
    else if (ok) outcome = interactive ? 'awaiting_input' : 'completed';
    else {
      outcome = 'failed';
      const tail = exit.stderr.trim().split('\n').slice(-20).join('\n') || null;
      if (exit.spawnError) error = errorObject('runner_internal', `cannot start native tool: ${exit.spawnError}`, { code: null, status: null, excerpt: exit.spawnError }, { classified_by: 'structured', resets_at_from: null });
      else if (last || this.apiError) error = classify(failure());
      else error = errorObject('runner_crash', `native process exited without a result (code ${exit.code}, signal ${exit.signal})`,
        { code: exit.code === null ? exit.signal : String(exit.code), status: null, excerpt: tail }, { classified_by: 'exit_code', resets_at_from: null });
    }
    const finalText = ok && typeof last?.result === 'string' ? last.result : this.lastText;
    const final = finalText === null ? null : clip(finalText, 32768);
    return { outcome, error, work_started: this.workStarted, final_message: final?.text ?? null, ...(final?.truncated ? { final_message_truncated: true } : {}),
      usage: this.usage(true, exit.cancelled), model: this.model(), reasoning_effort: this.effort(), steps: this.steps, turns: this.turns,
      resume_token: outcome === 'awaiting_input' ? this.sessionId : null, native_session_id: this.sessionId, native_exit: { code: exit.code, signal: exit.signal } };
  }
}
