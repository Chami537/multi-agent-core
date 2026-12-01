// Pure half of the Codex CLI bridge: catalog parsing, capability declaration, start validation, native
// argv/env, and the translation of `codex exec --json` lines into Runner Protocol events. Every native
// fact used here was checked against codex-cli 0.162.1 recordings (tests/conformance/fixtures/codex);
// see docs/codex-bridge.md for the evidence behind each choice.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { StartParams } from '../core/types.js';
import { RpcError, strict, type Violation } from './claude-map.js';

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
    const upgrade = m.upgrade as { model?: unknown; retirement_at?: unknown } | null | undefined;
    models.push({ id, tier, efforts: [{ effort: 'default', native: null }, ...supported.map(l => ({ effort: l, native: l }))],
      default_effort: typeof m.default_reasoning_level === 'string' && (supported as string[]).includes(m.default_reasoning_level) ? m.default_reasoning_level : 'default',
      note: upgrade && typeof upgrade === 'object' ? `retires ${String(upgrade.retirement_at)}; native upgrade target ${String(upgrade.model)}` : null });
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
