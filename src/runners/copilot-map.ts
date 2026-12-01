// Pure half of the GitHub Copilot CLI bridge: catalog parsing, capability declaration, start validation, and the
// native argv/env of `copilot` prompt mode. Every native fact used here was checked against copilot 1.0.117
// recordings and its bundled schemas (tests/conformance/fixtures/copilot); see docs/copilot-bridge.md for the
// evidence behind each choice.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyUsage, type Finished, type StartParams, type Usage } from '../core/types.js';
import { redact } from '../host/logs.js';
import type { Emit, NativeExit, NativeTranslator } from './bridge.js';
import { clip, errorObject, RpcError, strict, type ErrorObject, type Evidence, type Violation } from './claude-map.js';

export type { NativeExit } from './bridge.js';
export { RpcError } from './claude-map.js';
export const runner = { id: 'copilot', name: 'GitHub Copilot CLI', impl_version: '0.1.0' } as const;
export const graceS = 10;
// The normalized ladder; `--reasoning-effort` also takes `none`, which has no rung here and is not offered.
const ladder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const tiers = ['low', 'mid', 'high'] as const;
export type Tier = typeof tiers[number];
// Runner-default tiers: models.list's own picker category for concrete models; for the virtual `auto` router a
// judgment (its default `balance` tier "prioritizes versatile models"). `--tier <model>=<tier>` overrides either,
// and the instance configuration can override both (tier_source). A model without a tier is not offered.
const categoryTiers: Record<string, Tier> = { lightweight: 'low', versatile: 'mid', powerful: 'high' };
const autoTier: Tier = 'mid';

export interface BridgeOptions { copilotBin: string; passEnv: string[]; tiers: Record<string, Tier> }
// auto_tier: the routing tier the bridge passes with `--model auto`, the native default when the catalog was read.
export interface CatalogModel { id: string; tier: Tier; efforts: { effort: string; native: string | null }[]; default_effort: string; auto_tier: string | null; note: string | null }
export interface Catalog { ok: boolean; models: CatalogModel[]; fetched_at: string | null; note: string | null }

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
// models.list (the SDK's listModels) answers {models, auto}: concrete models with their efforts, policy and picker
// category, and the `auto` router with its tiers. An account may have no concrete model at all (the recorded
// free_educational_quota account has only `auto`: an explicit `--model gpt-6-luna` is "not available").
export function parseCatalog(result: unknown, options: BridgeOptions, fetchedAt: string): Catalog {
  const r = obj(result);
  if (!r || !Array.isArray(r.models)) return { ok: false, models: [], fetched_at: null, note: 'models.list returned no model list' };
  const models: CatalogModel[] = [], disabled: string[] = [], untiered: string[] = [], unknownDefault: string[] = [];
  for (const raw of r.models) {
    const m = obj(raw), id = str(m?.id);
    if (!m || !id) continue;
    const policy = str(obj(m.policy)?.state);
    if (policy !== null && policy !== 'enabled') { disabled.push(id); continue; }
    const tier = options.tiers[id] ?? categoryTiers[String(m.modelPickerCategory)];
    if (!tier) { untiered.push(id); continue; }
    const native = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.filter((e): e is string => typeof e === 'string') : [];
    const supported = ladder.filter(l => native.includes(l));
    const nativeDefault = str(m.defaultReasoningEffort);
    // Every effort is passed explicitly when the native default is known, so `default` (no argument, where the
    // account's settings.json effortLevel would apply) is not offered; without it, `default` stays and is noted.
    const known = nativeDefault !== null && supported.includes(nativeDefault);
    if (supported.length && !known) unknownDefault.push(id);
    models.push({ id, tier, efforts: [...(known ? [] : [{ effort: 'default', native: null }]), ...supported.map(l => ({ effort: l, native: l }))],
      default_effort: known ? nativeDefault : 'default', auto_tier: null, note: null });
  }
  const auto = obj(r.auto), defaultTier = str(auto?.defaultTier);
  const usable = Array.isArray(auto?.tiers) && auto.tiers.some(t => obj(t)?.id === defaultTier && obj(obj(t)?.status)?.enabled === true);
  // `auto` takes no effort: copilot rejects `--reasoning-effort` with it (effort_rejected recording).
  if (defaultTier && usable) {
    models.push({ id: 'auto', tier: options.tiers.auto ?? autoTier, efforts: [{ effort: 'default', native: null }], default_effort: 'default', auto_tier: defaultTier,
      note: `Copilot routes each session to a model it chooses (auto tier ${defaultTier}); the chosen model is reported per event` });
  }
  if (!models.length) return { ok: false, models: [], fetched_at: null, note: 'models.list offered no model' };
  const notes = [disabled.length ? `disabled by policy: ${disabled.join(', ')}` : null, untiered.length ? `not offered (no tier): ${untiered.join(', ')}` : null,
    unknownDefault.length ? `native default effort unknown: ${unknownDefault.join(', ')}` : null].filter(Boolean);
  return { ok: true, models, fetched_at: fetchedAt, note: notes.length ? notes.join('; ') : null };
}

// copilot keeps its state under $HOME/.copilot and signs in with the gh CLI's $HOME/.config/gh (authInfo.type
// gh-cli), so the account home is the HOME the native runs with.
export function accountHome(env: NodeJS.ProcessEnv): string { return env.MAC_ACCOUNT_HOME ?? env.HOME ?? '/nonexistent'; }
// The catalog is a remote query (seconds, network), which validate may not make (§7). As in the Antigravity bridge,
// capabilities stores every distinct catalog it read as its own generation, bound to the native version and tier
// registration; validate and run.start judge against those (docs/copilot-bridge.md, known deviations).
export interface SnapshotBinding { native_version: string | null; tiers: Record<string, Tier> }
export const binding = (nativeVersion: string | null, options: BridgeOptions): SnapshotBinding =>
  ({ native_version: nativeVersion, tiers: Object.fromEntries(Object.entries(options.tiers).sort(([a], [b]) => a.localeCompare(b))) });
export const snapshotDir = (env: NodeJS.ProcessEnv) => join(accountHome(env), '.mac-runner', 'copilot-catalog');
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

const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
export function capabilities(env: NodeJS.ProcessEnv, nativeVersion: string | null, catalog: Catalog): Record<string, unknown> {
  const home = accountHome(env), configured = isDir(join(home, '.copilot')) || isDir(join(home, '.config', 'gh'));
  return { runner: { ...runner, native_version: nativeVersion }, account: { id: env.MAC_ACCOUNT_ID ?? 'default', status: configured ? 'configured' : 'missing_home' },
    features: { read_only: { enforceable: false, mechanism: null },
      usage: { streaming: false, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'], native_cost: false },
      cancel: { control_message: true, grace_s: graceS }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      model_reporting: 'per_event', effort_reporting: 'session', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: false, file_changes: false } },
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
    // `--resume` also matches a session name or an id prefix, and `--continue` takes the latest session; the bridge
    // only resumes the full session id it reported.
    if (typeof s.resume.token !== 'string' || !uuid.test(s.resume.token)) throw new RpcError(-32602, 'invalid resume.token');
    if (s.resume.usage_baseline !== null && (typeof s.resume.usage_baseline !== 'object' || Array.isArray(s.resume.usage_baseline))) throw new RpcError(-32602, 'invalid usage_baseline');
  }
  if (s.conformance) { strict(s.conformance, ['scenario']); if (env.MAC_CONFORMANCE !== '1') throw new RpcError(-32006, 'conformance mode disabled'); }
  const violations: Violation[] = [];
  const reject = (rule: string, path: string, message: string) => violations.push({ rule, path, message });
  if (s.workspace.read_only) reject('READ_ONLY_UNSUPPORTED', 'workspace.read_only', 'the bridge runs copilot with every permission granted; nothing enforces a read-only workspace');
  if (s.forbidden.length) reject('FORBIDDEN_UNSUPPORTED', 'forbidden', 'no forbidden action is enforced by this runner');
  if (s.limits.max_steps !== null) reject('MAX_STEPS_UNSUPPORTED', 'limits.max_steps', 'copilot prompt mode has no model-call limit');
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

// The receipt: copilot writes its usage summary here when the session ends (also on errors and SIGTERM). The
// scratch directory is private to the run, and a segment number is never reused.
export const usagePath = (s: StartParams) => join(s.workspace.scratch_dir, `.mac-copilot-usage-${s.segment}.json`);
// Prompt mode with JSONL output; the prompt arrives on stdin (a piped stdin is a prompt, and one starting with `/`
// is sent to the model, not run as a command). The model, the effort and the auto routing tier are always explicit,
// so none of them comes from the account's settings.json. A new session runs under the id the bridge chose, so the
// native session id is known at run.start; `--resume` fails when the id is gone instead of starting afresh.
// --allow-all grants tools, paths and URLs (non-interactive mode would deny what it cannot ask about);
// --no-ask-user keeps the agent from waiting on a question form; --disable-builtin-mcps removes the GitHub MCP
// server, which would give the agent the account's GitHub API (pushes and pull requests included).
export function nativeArgs(s: StartParams, sessionId: string, model: CatalogModel | null): string[] {
  return ['--output-format', 'json', '--model', s.model.id, ...(s.reasoning_effort.native === null ? [] : ['--reasoning-effort', s.reasoning_effort.native]),
    ...(model?.auto_tier ? ['--auto-tier', model.auto_tier] : []), ...(s.resume ? ['--resume', s.resume.token] : ['--session-id', sessionId]),
    '--allow-all', '--no-ask-user', '--disable-builtin-mcps', '--no-auto-update', '--usage-output-file', usagePath(s)];
}

const passNames = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
// Allowlist: host control variables (MAC_CONFORMANCE…) and variables that would switch the credential, the
// provider, the model or the home (COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, COPILOT_HOME,
// COPILOT_PROVIDER_*, COPILOT_MODEL, COPILOT_ALLOW_ALL…) never reach the native tool unless registered with --pass-env.
export function nativeEnv(env: NodeJS.ProcessEnv, options: BridgeOptions, start: StartParams | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (passNames.includes(key) || options.passEnv.includes(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_'))) out[key] = value;
  }
  if (env.MAC_ACCOUNT_HOME) out.HOME = env.MAC_ACCOUNT_HOME;
  // No self-update under a running session; no `bash -l` re-import of the account's login-shell environment into
  // the agent's commands (it would undo the allowlist); and a resumed session stays in the workspace it is given
  // instead of moving to the directory it was recorded in.
  out.COPILOT_AUTO_UPDATE = 'false'; out.COPILOT_DISABLE_LOGIN_SHELL_ENV = '1'; out.COPILOT_DISABLE_RESUME_AUTO_CD = '1';
  if (start) {
    out.TMPDIR = start.workspace.scratch_dir; out.MAC_RUN_ID = start.run_id; out.MAC_ARTIFACTS_DIR = start.workspace.artifacts_dir;
    if (start.conformance) out.MAC_CONFORMANCE_SCENARIO = JSON.stringify(start.conformance.scenario);
  }
  return out;
}

// Tool names copilot 1.0.117 advertises to the model (promptCacheBreakState tool lists in the recordings).
const toolKinds: [RegExp, string][] = [[/^(bash|read_bash|write_bash|stop_bash|list_bash|powershell|read_powershell|write_powershell|stop_powershell|list_powershell)$/, 'shell'],
  [/^(view|read_file)$/, 'read'], [/^(create|write_file)$/, 'write'], [/^(apply_patch|edit|str_replace|str_replace_editor)$/, 'edit'], [/^(rg|grep|glob|semantic_code_search)$/, 'search'],
  [/^(web_fetch|web_search|fetch_copilot_cli_documentation)$/, 'fetch'], [/^(task|read_agent|list_agents|write_agent|search_code_subagent|run_dynamic_workflow|dynamic_workflows_manage)$/, 'task']];
function toolSummary(tool: string, args: Record<string, unknown>): string {
  const first = ['command', 'path', 'file_path', 'pattern', 'url', 'query', 'prompt', 'description'].map(k => args[k]).find(v => typeof v === 'string' && v)
    ?? Object.values(args).find(v => typeof v === 'string' && v);
  return clip(typeof first === 'string' ? first : tool, 2048).text;
}

// session.error carries a category (errorType: authentication, authorization, policy, quota, rate_limit,
// context_limit, query…), an optional finer code, the HTTP status and the message. A failure before any session
// (signed out, an effort or a resume id the CLI refuses) shows only on stderr.
export interface SessionError { errorType: string | null; errorCode: string | null; statusCode: number | null; message: string | null }
const regionText = /not available in your (?:country|region)|(?:country|region|territory) (?:is )?not supported|location is not supported|unsupported[_ ]country/i;
const overflowText = /context (?:window|length|limit) (?:exceeded|reached)|prompt is too long|max_prompt_tokens_exceeded|context_length_exceeded/i;
const quotaText = /used all of your (?:ai )?credits|out of (?:ai )?credits|quota (?:exceeded|exhausted)|exhausted your|insufficient[_ ]quota|plan: 100% used/i;
const authText = /not authenticated|authentication info|please (?:authenticate|sign in)|copilot login|not logged in|bad credentials/i;
const modelText = /model "[^"]+" is not available|model \S+ is not (?:available|supported)/i;
const refusedText = /does not support reasoning effort|no session, task, or name matched/i;
function relative(text: string): number | null {
  const m = /(?:retry after|try again in|resets? in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
  if (!m) return null;
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1);
}
// A reset time that is not a real instant (2027-02-30, which Date would roll into March) stays in the message only.
function calendarDate(iso: string): boolean {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  return !Number.isNaN(Date.parse(iso)) && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
}
export function classify(error: SessionError | null, stderr: string, at: number): ErrorObject {
  const e = error ?? { errorType: null, errorCode: null, statusCode: null, message: null };
  const tail = stderr.trim().split('\n').slice(-20).join('\n');
  const text = (e.message ?? tail).trim(), status = e.statusCode;
  const native = { code: e.errorCode ?? e.errorType, status, excerpt: text || null };
  const by = (c: string, classified_by: Evidence['classified_by'], timing: Parameters<typeof errorObject>[4] = {}, resets: Evidence['resets_at_from'] = null) =>
    errorObject(c, text || c, native, { classified_by, resets_at_from: resets }, timing);
  const quota = (classified_by: Evidence['classified_by']) => {
    const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(text)?.[0];
    if (iso) return calendarDate(iso) ? by('quota_exhausted', classified_by, { resets_at: new Date(iso).toISOString() }, 'text') : by('quota_exhausted', classified_by);
    const rel = relative(text);
    return rel === null ? by('quota_exhausted', classified_by) : by('quota_exhausted', classified_by, { resets_at: new Date(at + rel * 1000).toISOString() }, 'relative');
  };
  if (regionText.test(text)) return by('region_restricted', 'text_pattern');
  if (e.errorType === 'context_limit') return by('context_overflow', 'structured');
  if (overflowText.test(text)) return by('context_overflow', 'text_pattern');
  if (e.errorType === 'quota' || e.errorCode === 'quota_exceeded') return quota('structured');
  if (e.errorType === 'rate_limit') return by('rate_limited', 'structured', { retry_after_s: relative(text) });
  if (e.errorType === 'authentication') return by('auth_failed', 'structured');
  if (e.errorCode === 'model_overloaded') return by('upstream_unavailable', 'structured');
  if (status === 401 || status === 403) return by('auth_failed', 'http_status');
  if (status === 402) return quota('http_status');
  if (status === 429) return quotaText.test(text) ? quota('text_pattern') : by('rate_limited', 'http_status', { retry_after_s: relative(text) });
  // copilot talks to the Copilot API directly, with no local gateway: a 5xx is the vendor's.
  if (status !== null && status >= 500 && status <= 504) return by('upstream_unavailable', 'http_status');
  if (status === 404 && /model/i.test(text)) return by('model_unavailable', 'http_status');
  if (status === 400 || status === 413) return by('invalid_request', 'http_status');
  if (modelText.test(text)) return by('model_unavailable', 'text_pattern');
  if (refusedText.test(text)) return by('invalid_request', 'text_pattern');
  if (quotaText.test(text)) return quota('text_pattern');
  if (authText.test(text)) return by('auth_failed', 'text_pattern');
  return by('runner_internal', status !== null ? 'http_status' : 'exit_code');
}

// The event types of copilot 1.0.117's schemas/session-events.schema.json, plus the prompt-mode `result` line. A type
// outside this list is format drift (native.unknown); one inside it that the bridge has no use for is skipped.
const nativeTypes = new Set((
  'session.sandbox_state_changed ide.connection_changed ide.selection_changed ide.add_file_reference ide.elicitation_complete session.journal_link ' +
  'session.start session.resume session.remote_steerable_changed session.error session.idle session.autopilot_stopped session.title_changed ' +
  'session.schedule_created session.schedule_cancelled session.schedule_rearmed session.autopilot_objective_changed session.info session.indexed_search ' +
  'session.warning session.model_change session.model_deselected session.auto_tier_recommendation session.auto_tier_switch_failed session.mode_changed ' +
  'session.mode_notice_delivered session.session_limits_changed session.permissions_changed session.plan_changed session.todos_changed ' +
  'session.memory_changed session.workspace_file_changed session.handoff session.truncation session.snapshot_rewind session.shutdown ' +
  'session.usage_checkpoint session.quota_observation session.sensitivity_label_observation session.usage_record session.fusion_change_checkpoint ' +
  'session.request_body_compression_disabled session.context_changed session.usage_info session.context_cleared session.compaction_start ' +
  'session.compaction_summarized session.compaction_complete session.task_complete session.completion_receipt session.fusion_route_started ' +
  'session.fusion_route_failed session.fusion_resolved session.fusion_handoff session.fusion_commit_started session.tool_outcomes_recorded ' +
  'session.fusion_completed session.permission_recovery user.message pending_messages.modified assistant.turn_start assistant.turn_retry ' +
  'agent.interrupted assistant.intent assistant.fusion_phase_started assistant.fusion_phase_activity assistant.fusion_phase_completed ' +
  'assistant.fusion_phase_failed assistant.server_tool_progress assistant.reasoning assistant.reasoning_delta assistant.tool_call_delta ' +
  'assistant.streaming_delta assistant.message assistant.message_start assistant.message_delta assistant.turn_end assistant.idle assistant.usage ' +
  'prompt_cache_break prompt_cache_prefix_change prompt_cache_tool_update session.tool_baseline session.tool_update model.call_failure ' +
  'model.call_final_result model.call_finished model.call_start abort tool.user_requested tool.execution_start program.tool_execution_start ' +
  'program.execution program.tool_execution_complete program.permission_requested tool.shell_output tool.execution_progress tool.execution_complete ' +
  'tool_search.activated skill.invoked skill.invoked_ref skill.context_delivered skill.context_delivered_ref sandbox.decision subagent.started ' +
  'subagent.configured subagent.completed subagent.failed subagent.selected subagent.deselected hook.start hook.end hook.progress session.binary_asset ' +
  'system.message instruction.update instruction.update_delivery system.notification permission.requested permission.completed ' +
  'session.permission_grants_recorded permission.carriedForward permission.messageAuthorization permission.messageAuthorizationRead ' +
  'permission.messageAuthorizationDegraded permission.assentDetected permission.contextualAuthorization user_input.requested user_input.completed ' +
  'elicitation.requested elicitation.completed sampling.requested sampling.completed mcp.oauth_required mcp.oauth_completed mcp.oauth_recovery_completed ' +
  'mcp.headers_refresh_required mcp.headers_refresh_completed session.custom_notification ui.ephemeral_query external_tool.requested ' +
  'external_tool.completed command.queued command.execute command.completed auto_mode_switch.requested auto_mode_switch.completed ' +
  'auto_mode_recovery_consent.requested auto_mode_recovery_consent.completed auto_mode_recovery.outcome session_limits_exhausted.requested ' +
  'session_limits_exhausted.completed session.auto_mode_resolved session.managed_plugin_progress session.managed_settings_resolved ' +
  'session.managed_settings_enforced commands.changed capabilities.changed exit_plan_mode.requested exit_plan_mode.completed human_response.recorded ' +
  'session.tools_updated session.background_tasks_changed workflow.run_updated workflow.run_started workflow.run_settled session.skills_loaded ' +
  'session.custom_agents_updated session.mcp_servers_loaded session.mcp_server_status_changed session.mcp_server_tools_loaded session.mcp_server_removed ' +
  'session.mcp_server_needs_reconnect mcp.tools.list_changed mcp.resources.list_changed mcp.prompts.list_changed session.extensions_loaded ' +
  'session.canvas.opened session.canvas.registry_changed session.canvas.closed session.canvas.unavailable session.canvas.recorded session.canvas.removed ' +
  'session.extensions.attachments_pushed mcp_app.tool_call_complete ' +
  'result').split(' '));

type Counter = 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens';
const counters: Counter[] = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
interface Counts extends Record<Counter, number | null> { extra: Record<string, unknown> }
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const sum = (values: (number | null)[]): number | null => values.reduce<number | null>((a, v) => (a === null || v === null ? null : a + v), 0);
// The --usage-output-file summary: per-model token totals for the whole session (resumed segments included), in
// which inputTokens already contains the cache reads and writes; credits in nano-AIU (10^9 = 1 AI credit) and
// premium requests in their native units. Every model the session used is summed, subagents and background work too.
export function usageCounts(text: string): { counts: Counts; models: string[] } | null {
  let u: Record<string, unknown> | null;
  try { u = obj(JSON.parse(text)); } catch { return null; }
  const metrics = obj(u?.modelMetrics);
  if (!u || !metrics) return null;
  const per = Object.values(metrics).map(m => obj(obj(m)?.usage) ?? {});
  const extra: Record<string, unknown> = {};
  const reasoning = sum(per.map(p => num(p.reasoningTokens)));
  if (reasoning !== null) extra.reasoning_tokens = reasoning;
  if (num(u.totalNanoAiu) !== null) extra.nano_aiu = u.totalNanoAiu;
  if (num(u.totalPremiumRequestCost) !== null) extra.premium_requests = u.totalPremiumRequestCost;
  if (typeof u.aiCreditsStatus === 'string') extra.ai_credits_status = u.aiCreditsStatus;
  return { models: Object.keys(metrics), counts: { input_tokens: sum(per.map(p => num(p.inputTokens))), output_tokens: sum(per.map(p => num(p.outputTokens))),
    cache_read_tokens: sum(per.map(p => num(p.cacheReadTokens))), cache_write_tokens: sum(per.map(p => num(p.cacheWriteTokens))), extra } };
}

export interface TranslatorOptions { start: StartParams; sessionId: string; nativeVersion: string | null; model: CatalogModel | null; readUsage: () => string | null; now?: () => number }
export class Translator implements NativeTranslator {
  started = false; workStarted = false; steps = 0; turns = 0; sessionId: string | null = null;
  private tools = new Map<string, number>(); private unknownSeen = new Set<string>(); private error: SessionError | null = null;
  private result: { exitCode: number | null; sessionId: string | null } | null = null; private lastText: string | null = null;
  private effective: string | null = null; private evidence: string | null = null; private effortNative: string | null = null;
  private readonly now: () => number;
  constructor(private readonly o: TranslatorOptions, private readonly emit: Emit) { this.now = o.now ?? Date.now; }

  private model(auxiliary: string[] = []): Record<string, unknown> {
    return { requested: this.o.start.model.id, effective: this.effective, effective_source: this.effective ? 'native_reported' : 'unknown', auxiliary, evidence: this.evidence };
  }
  // effective is the catalog's reading of the native value; `auto` maps no native effort back.
  private effort(): Record<string, unknown> {
    const back = this.effortNative === null ? null : this.o.model?.efforts.find(e => e.native === this.effortNative)?.effort ?? null;
    return { requested: this.o.start.reasoning_effort.effort, requested_native: this.o.start.reasoning_effort.native, effective_native: this.effortNative, effective: back,
      effective_source: this.effortNative === null ? 'unknown' : 'native_reported' };
  }
  // The session id is the native's once it confirms it: session.start names it, session.resume runs under the id it
  // was resumed by, and result repeats it. Before that (no stdout at all) there is none.
  private ensureStarted(sessionId?: string | null): void {
    if (this.started) return;
    this.started = true;
    if (sessionId) this.sessionId = sessionId;
    this.emit('session.started', { native_session_id: this.sessionId, model: this.model(), reasoning_effort: this.effort(), native_version: this.o.nativeVersion });
  }
  // Model evidence, in the order copilot gives it: the auto router's choice, then the model of each call and message.
  private reported(model: unknown, evidence: string, reason: string | null = null): void {
    if (typeof model !== 'string' || !model || model === this.effective) return;
    this.effective = model; this.evidence = evidence;
    this.emit('model.changed', { model: this.model(), reasoning_effort: null, reason });
  }
  private unknown(type: string, text: string): void {
    if (type !== 'non_json') { if (this.unknownSeen.has(type)) return; this.unknownSeen.add(type); }
    this.emit('native.unknown', { native_type: type, excerpt: clip(redact(text), 4096).text });
  }

  line(text: string): void {
    let o: Record<string, unknown> | null = null;
    try { o = obj(JSON.parse(text)); } catch { /* reported below */ }
    if (!o || typeof o.type !== 'string') { this.ensureStarted(); this.unknown('non_json', text); return; }
    const type = o.type, d = obj(o.data) ?? {};
    // Events of a subagent carry agentId: its tool calls are work like any other, its turns and messages are not the run's.
    const main = o.agentId === undefined;
    if (type === 'session.start') { this.ensureStarted(str(d.sessionId)); return; }
    if (type === 'session.resume') { this.ensureStarted(this.o.start.resume?.token ?? null); return; }
    this.ensureStarted();
    if (!nativeTypes.has(type)) { this.unknown(type, text); return; }
    switch (type) {
      case 'session.auto_mode_resolved': this.reported(d.chosenModel, type, str(d.selectionReason) && clip(String(d.selectionReason), 1024).text); return;
      case 'model.call_start': if (main) this.reported(d.model, type); return;
      case 'model.call_finished': if (main) this.steps++; return;
      case 'user.message': if (main) this.turns++; return;
      // §13.4: the first assistant text is work, even if its message never completes.
      case 'assistant.message_delta': if (main && typeof d.deltaContent === 'string' && d.deltaContent.trim()) this.workStarted = true; return;
      case 'assistant.message': {
        if (!main) return;
        this.reported(d.model, type);
        const body = typeof d.content === 'string' ? d.content : '';
        if (!body.trim()) return;
        this.workStarted = true; this.lastText = body;
        const { text: clipped, truncated } = clip(body, 262144);
        this.emit('message', { role: 'assistant', text: clipped, truncated, final: false });
        return;
      }
      case 'tool.execution_start': {
        const id = str(d.toolCallId), tool = str(d.toolName) ?? 'unknown';
        if (!id || this.tools.has(id)) return;
        this.tools.set(id, this.now()); this.workStarted = true;
        const args = obj(d.arguments) ?? {}, big = Buffer.byteLength(JSON.stringify(args)) > 65536;
        this.emit('tool.call', { call_id: id, tool, kind: d.mcpServerName ? 'mcp' : toolKinds.find(([re]) => re.test(tool))?.[1] ?? 'other', summary: toolSummary(tool, args),
          input: big ? null : args, ...(big ? { input_truncated: true } : {}) });
        return;
      }
      case 'tool.execution_complete': {
        const id = str(d.toolCallId), began = id ? this.tools.get(id) : undefined;
        if (!id || began === undefined || began < 0) return;
        const result = obj(d.result), failure = obj(d.error);
        // The exit code of a shell call: shellExecution, or the shell_exit block of the result (a failing command is still success: true).
        const shellExit = Array.isArray(result?.contents) ? result.contents.map(obj).find(c => c?.type === 'shell_exit')?.exitCode : undefined;
        const code = obj(d.shellExecution)?.exitCode ?? shellExit, exit = typeof code === 'number' && Number.isInteger(code) ? code : null;
        const output = str(result?.content) ?? str(failure?.message);
        this.emit('tool.result', { call_id: id, status: d.success === true && (exit === null || exit === 0) ? 'ok' : 'error', summary: null,
          output_excerpt: output === null ? null : clip(output, 16384).text, exit_code: exit, duration_ms: this.now() - began });
        this.tools.set(id, -1);
        return;
      }
      // The effort the current effective model was sent with; copilot reports it nowhere else in prompt mode.
      case 'session.usage_checkpoint': {
        const mainState = (Array.isArray(d.promptCacheBreakState) ? d.promptCacheBreakState.map(obj) : []).find(c => c?.conversation === 'main');
        const models = obj(mainState?.models);
        const target = this.effective ?? str(mainState?.lastActiveModel);
        const latest = target && models ? str(obj(models[target])?.reasoning_effort) : null;
        if (latest !== null && latest !== this.effortNative) { this.effortNative = latest; this.emit('model.changed', { model: null, reasoning_effort: this.effort(), reason: null }); }
        return;
      }
      case 'session.error':
        this.error = { errorType: str(d.errorType), errorCode: str(d.errorCode) ?? str(d.providerErrorCode), statusCode: typeof d.statusCode === 'number' ? d.statusCode : null,
          message: typeof d.message === 'string' ? d.message : null };
        return;
      case 'session.warning': {
        const message = clip(redact(String(d.message ?? '')), 2048).text;
        if (/quota|rate|limit|usage/i.test(`${String(d.warningType)} ${message}`)) this.emit('limit.notice', { kind: /rate/i.test(message) ? 'rate' : 'quota', level: 'warning', resets_at: null, message });
        else this.emit('log', { level: 'warn', message });
        return;
      }
      case 'result':
        this.result = { exitCode: typeof o.exitCode === 'number' ? o.exitCode : null, sessionId: str(o.sessionId) };
        if (this.result.sessionId) this.sessionId = this.result.sessionId;
        if (this.turns) this.emit('turn.completed', { turn: this.turns, stop_reason: this.result.exitCode === 0 ? 'end_turn' : 'other' });
        return;
      default: return;
    }
  }

  // §11.1: the usage file holds the session's cumulative counts. A new session's cumulative is the segment; a resumed
  // one's segment is cumulative − baseline, null (never 0, never negative) wherever either side is missing, the
  // counter went backwards or the session is not the one resumed. No usage file (signed out, killed): unknown.
  usage(cancelled: boolean): { usage: Usage; models: string[] } {
    const read = (() => { try { const text = this.o.readUsage(); return text === null ? null : usageCounts(text); } catch { return null; } })();
    if (!read) {
      return { models: [], usage: { ...emptyUsage(), steps: this.steps, turns: this.turns, basis: { native_scope: 'unknown', aggregation: 'cumulative', cache_in_input: true, source: null } } };
    }
    const r = read.counts;
    const usage: Usage = { ...emptyUsage(), extra: {}, steps: this.steps, turns: this.turns, completeness: cancelled ? 'partial' : 'exact',
      basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'usage-output-file' },
      native_cumulative: { ...Object.fromEntries(counters.map(k => [k, r[k]])), extra: { ...r.extra } } };
    const resume = this.o.start.resume;
    if (!resume) {
      for (const k of counters) usage[k] = r[k];
      usage.extra = { ...r.extra };
      return { usage, models: read.models };
    }
    const base = resume.usage_baseline;
    if (!base || this.sessionId !== resume.token) { usage.completeness = 'unknown'; return { usage, models: read.models }; }
    const reset: string[] = [];
    let missing = false;
    for (const k of counters) {
      const cur = r[k], prev = num(base[k]);
      if (cur === null || prev === null) { missing = true; continue; }
      if (cur < prev) { reset.push(k); continue; }
      usage[k] = cur - prev;
    }
    const baseExtra = obj(base.extra) ?? {};
    for (const k of new Set([...Object.keys(r.extra), ...Object.keys(baseExtra)])) {
      const rawCur = r.extra[k], rawPrev = baseExtra[k];
      if (typeof rawCur === 'string') { usage.extra[k] = rawCur; continue; }
      if (rawCur === undefined && typeof rawPrev !== 'number') continue;
      const cur = num(rawCur), prev = num(rawPrev);
      if (cur === null || prev === null) { usage.extra[k] = null; missing = true; continue; }
      if (cur < prev) { usage.extra[k] = null; reset.push(k); continue; }
      usage.extra[k] = cur - prev;
    }
    if (reset.length) usage.extra.usage_reset = reset;
    if (missing || reset.length) usage.completeness = 'unknown';
    return { usage, models: read.models };
  }

  finish(exit: NativeExit, interactive: boolean): Finished {
    this.ensureStarted();
    let outcome: Finished['outcome'], error: Finished['error'] = null;
    const tail = exit.stderr.trim().split('\n').slice(-20).join('\n') || null;
    const succeeded = this.result?.exitCode === 0 && this.error === null;
    if (exit.cancelled) outcome = 'cancelled';
    else if (succeeded) outcome = interactive ? 'awaiting_input' : 'completed';
    else {
      outcome = 'failed';
      if (exit.spawnError) error = errorObject('runner_internal', `cannot start native tool: ${exit.spawnError}`, { code: null, status: null, excerpt: exit.spawnError }, { classified_by: 'structured', resets_at_from: null });
      else if (this.error || this.result || (tail && classify(null, exit.stderr, 0).code !== 'runner_internal')) error = classify(this.error, exit.stderr, this.now());
      else error = errorObject('runner_crash', `native process exited without a result (code ${exit.code}, signal ${exit.signal})`,
        { code: exit.code === null ? exit.signal : String(exit.code), status: null, excerpt: tail }, { classified_by: 'exit_code', resets_at_from: null });
    }
    const { usage, models } = this.usage(exit.cancelled);
    const final = this.lastText === null ? null : clip(this.lastText, 32768);
    const sessionId = this.started && (this.result || this.sessionId) ? this.sessionId : null;
    return { outcome, error, work_started: this.workStarted, final_message: final?.text ?? null, ...(final?.truncated ? { final_message_truncated: true } : {}),
      usage, model: this.model(models.filter(m => m !== this.effective)), reasoning_effort: this.effort(), steps: this.steps, turns: this.turns,
      resume_token: outcome === 'awaiting_input' ? sessionId : null, native_session_id: sessionId, native_exit: { code: exit.code, signal: exit.signal } };
  }
}
