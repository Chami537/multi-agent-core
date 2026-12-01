// Pure half of the GitHub Copilot CLI bridge: catalog parsing, capability declaration, start validation, and the
// native argv/env of `copilot` prompt mode. Every native fact used here was checked against copilot 1.0.117
// recordings and its bundled schemas (tests/conformance/fixtures/copilot); see docs/copilot-bridge.md for the
// evidence behind each choice.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StartParams } from '../core/types.js';
import { RpcError, strict, type Violation } from './claude-map.js';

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
