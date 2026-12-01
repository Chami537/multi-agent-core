import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StartParams } from '../../dist/core/types.js';
import { binding, capabilities, checkStart, nativeArgs, nativeEnv, parseCatalog, readSnapshot, readSnapshots, RpcError, snapshotDir, usagePath, writeSnapshot,
  type BridgeOptions, type Catalog } from '../../dist/runners/copilot-map.js';

const fixtures = resolve('tests/conformance/fixtures/copilot');
const SID = '82204485-2196-431b-b154-e610de43ed09';
const options: BridgeOptions = { copilotBin: 'copilot', passEnv: [], tiers: {} };
const NOW = '2026-12-01T12:00:00.000Z';
const server = (state: string) => JSON.parse(readFileSync(join(fixtures, `server.${state}.json`), 'utf8')) as Record<string, { result?: unknown; error?: { message: string } }>;
const account: Catalog = parseCatalog(server('account')['models.list']!.result, options, NOW);
const paidList = JSON.parse(readFileSync(join(fixtures, 'models.paid.json'), 'utf8')) as Record<string, unknown>;
const paid: Catalog = parseCatalog(paidList, options, NOW);
const levels = (...names: string[]) => names.map(n => ({ effort: n, native: n }));

function start(overrides: Partial<StartParams> = {}): StartParams {
  return { run_id: 'run-copilot', segment: 1, prompt: { text: 'hello', format: 'markdown' }, model: { id: 'auto' },
    reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
    workspace: { cwd: '/work', read_only: false, artifacts_dir: '/run/artifacts', scratch_dir: '/run/scratch', readonly_paths: [] },
    limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null, raw_dir: null, conformance: null, ...overrides };
}
const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'mac-copilot-test-')); temps.push(dir); return dir; }

describe('Copilot bridge: model catalog (models.list over the SDK server mode, copilot 1.0.117)', () => {
  it('an auto-only account (the recorded free_educational_quota one) offers the virtual auto model at its native default routing tier', () => {
    expect(account).toEqual({ ok: true, fetched_at: NOW, note: null, models: [{ id: 'auto', tier: 'mid', efforts: [{ effort: 'default', native: null }],
      default_effort: 'default', auto_tier: 'balance', note: 'Copilot routes each session to a model it chooses (auto tier balance); the chosen model is reported per event' }] });
  });

  it('concrete models map their native efforts one to one, default to the native default and take their tier from the picker category', () => {
    const byId = Object.fromEntries(paid.models.map(m => [m.id, m]));
    expect(Object.keys(byId)).toEqual(['gpt-6-luna', 'claude-sonnet-5.5', 'claude-opus-5.5', 'gpt-4.1', 'auto']);
    // `none` has no rung on the normalized ladder, so it is not offered; no `default` either: the native default is explicit.
    expect(byId['gpt-6-luna']).toEqual({ id: 'gpt-6-luna', tier: 'low', efforts: levels('low', 'medium', 'high', 'xhigh', 'max'), default_effort: 'medium', auto_tier: null, note: null });
    expect(byId['claude-sonnet-5.5']).toMatchObject({ tier: 'mid', default_effort: 'high', efforts: levels('low', 'medium', 'high', 'xhigh', 'max') });
    // Without a native default the model keeps `default` (no effort argument) and the catalog says why.
    expect(byId['claude-opus-5.5']).toMatchObject({ tier: 'high', default_effort: 'default', efforts: [{ effort: 'default', native: null }, ...levels('low', 'medium', 'high', 'xhigh', 'max')] });
    expect(byId['gpt-4.1']).toMatchObject({ tier: 'mid', default_effort: 'default', efforts: [{ effort: 'default', native: null }] });
    expect(paid.note).toBe('disabled by policy: claude-fable-5.2; not offered (no tier): mai-code-2-flash; native default effort unknown: claude-opus-5.5');
  });

  it('--tier registers a tier for a model without a picker category and overrides the runner default, auto included', () => {
    const tiered = parseCatalog(paidList, { ...options, tiers: { 'mai-code-2-flash': 'low', auto: 'high', 'gpt-6-luna': 'mid' } }, NOW);
    expect(tiered.models.map(m => [m.id, m.tier])).toEqual([['gpt-6-luna', 'mid'], ['claude-sonnet-5.5', 'mid'], ['claude-opus-5.5', 'high'], ['gpt-4.1', 'mid'],
      ['mai-code-2-flash', 'low'], ['auto', 'high']]);
  });

  it('a reply without any usable model, or not shaped like models.list, is reported as such instead of being invented', () => {
    const none = { ok: false, models: [], fetched_at: null, note: 'models.list offered no model' };
    expect(parseCatalog({ models: [], auto: { defaultTier: 'balance', tiers: [{ id: 'balance', type: 'auto', status: { enabled: false } }] } }, options, NOW)).toEqual(none);
    expect(parseCatalog({ models: [] }, options, NOW)).toEqual(none);
    expect(parseCatalog('garbage', options, NOW)).toEqual({ ok: false, models: [], fetched_at: null, note: 'models.list returned no model list' });
  });

  it('the snapshot written by capabilities is what validate reads; a failed refresh keeps the last good one; another native version or tier registration has none', () => {
    const env = { MAC_ACCOUNT_HOME: temp() }, bound = binding('1.0.117', options);
    expect(readSnapshot(env, bound)).toBeNull();
    writeSnapshot(env, account, bound);
    expect(readdirSync(snapshotDir(env))).toHaveLength(1);
    expect(snapshotDir(env)).toBe(join(env.MAC_ACCOUNT_HOME, '.mac-runner', 'copilot-catalog'));
    expect(readSnapshot(env, bound)).toEqual(account);
    writeSnapshot(env, { ok: false, models: [], fetched_at: null, note: 'models.list failed' }, bound);
    expect(readSnapshot(env, bound)).toEqual(account);
    expect(readSnapshot(env, binding('1.0.118', options))).toBeNull();
    expect(readSnapshot(env, binding('1.0.117', { ...options, tiers: { auto: 'low' } }))).toBeNull();
    const narrower: Catalog = { ...paid, fetched_at: '2026-12-01T13:00:00.000Z' };
    writeSnapshot(env, narrower, bound);
    expect(readSnapshots(env, bound)).toEqual([narrower, account]);
    writeFileSync(join(snapshotDir(env), readdirSync(snapshotDir(env)).sort()[0]!), '{not json');
    expect(readSnapshots(env, bound)).toHaveLength(1);
  });
});

describe('Copilot bridge: capabilities and start validation', () => {
  it('declares what prompt mode actually offers: resume turns, per-event model reports, an exact receipt and no usage stream', () => {
    const home = temp();
    mkdirSync(join(home, '.config', 'gh'), { recursive: true });
    const caps = capabilities({ MAC_ACCOUNT_HOME: home, MAC_ACCOUNT_ID: 'copilot-a' }, '1.0.117', account);
    expect(caps).toMatchObject({ runner: { id: 'copilot', name: 'GitHub Copilot CLI', impl_version: '0.1.0', native_version: '1.0.117' }, account: { id: 'copilot-a', status: 'configured' },
      features: { read_only: { enforceable: false, mechanism: null },
        usage: { streaming: false, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'], native_cost: false },
        cancel: { control_message: true, grace_s: 10 }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
        model_reporting: 'per_event', effort_reporting: 'session', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: false, file_changes: false } },
      catalog: { source: 'native_query', fetched_at: NOW, note: null }, probe: { levels: ['auth'], components: ['auth'] }, conformance: { native_override: true, scenarios: true }, extensions: [] });
    expect(caps.models).toEqual([{ id: 'auto', tier: 'mid', aliases: [], efforts: [{ effort: 'default', native: null }], default_effort: 'default', availability: 'assumed', verified_at: null,
      note: account.models[0]!.note }]);
    // The account's own Copilot home counts as well as the gh CLI configuration it signs in with.
    const copilotHome = temp();
    mkdirSync(join(copilotHome, '.copilot'));
    expect(capabilities({ MAC_ACCOUNT_HOME: copilotHome }, null, account)).toMatchObject({ account: { id: 'default', status: 'configured' } });
    expect(capabilities({ MAC_ACCOUNT_HOME: temp() }, null, account)).toMatchObject({ account: { status: 'missing_home' } });
  });

  it('rejects what the runner cannot honour and what the catalog does not offer', () => {
    const rules = (s: StartParams, catalog = account) => checkStart(s as unknown as Record<string, unknown>, {}, catalog).violations.map(v => v.rule);
    expect(rules(start())).toEqual([]);
    expect(rules(start({ model: { id: 'gpt-6-luna' } }))).toEqual(['MODEL_UNKNOWN']);
    expect(rules(start({ reasoning_effort: { effort: 'low', native: 'low' } }))).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules(start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } }), paid)).toEqual([]);
    expect(rules(start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'default', native: null } }), paid)).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules(start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'none' } }), paid)).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules(start({ model: { id: 'claude-fable-5.2' }, reasoning_effort: { effort: 'high', native: 'high' } }), paid)).toEqual(['MODEL_UNKNOWN']);
    expect(rules(start({ workspace: { ...start().workspace, read_only: true }, forbidden: ['git_push'], limits: { max_steps: 3, total_s: null, idle_s: null } })))
      .toEqual(['READ_ONLY_UNSUPPORTED', 'FORBIDDEN_UNSUPPORTED', 'MAX_STEPS_UNSUPPORTED']);
    expect(rules(start({ resume: { token: SID, input: { input_id: 'i', text: 'go on' }, usage_baseline: null } }))).toEqual(['RESUME_REQUIRES_INTERACTIVE']);
    const none = { ok: false, models: [], fetched_at: null, note: 'no catalog snapshot for this account and native version; capabilities has not been queried' };
    expect(checkStart(start() as unknown as Record<string, unknown>, {}, none).violations).toEqual([{ rule: 'MODEL_UNKNOWN', path: 'model.id',
      message: 'model auto is not in the catalog (no catalog snapshot for this account and native version; capabilities has not been queried)' }]);
  });

  it('malformed commands are protocol errors, and validate may omit the run-only fields', () => {
    expect(() => checkStart({ ...start(), extra: 1 } as unknown as Record<string, unknown>, {}, account)).toThrow(RpcError);
    // --resume also matches session names and id prefixes; only the full session id the bridge reported is accepted.
    for (const token of ['not-a-uuid', '8220448', 'my session']) {
      expect(() => checkStart(start({ resume: { token, input: { input_id: 'i', text: 't' }, usage_baseline: null }, interaction: 'interactive' }) as unknown as Record<string, unknown>, {}, account))
        .toThrow(/resume.token/);
    }
    expect(() => checkStart(start({ conformance: { scenario: 'ok_simple' } }) as unknown as Record<string, unknown>, {}, account)).toThrow(expect.objectContaining({ code: -32006 }));
    const partial = { prompt: { text: 'x', format: 'markdown' }, model: { id: 'auto' }, reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
      workspace: { read_only: false }, limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null };
    expect(checkStart(partial, {}, account, true).violations).toEqual([]);
  });
});

describe('Copilot bridge: native command and environment', () => {
  const common = ['--allow-all', '--no-ask-user', '--disable-builtin-mcps', '--no-auto-update'];
  it('passes the model, effort and auto tier explicitly, so no local default is inherited; a new session gets the id the bridge chose', () => {
    const auto = account.models[0]!, luna = paid.models[0]!;
    expect(usagePath(start())).toBe('/run/scratch/.mac-copilot-usage-1.json');
    expect(nativeArgs(start(), SID, auto)).toEqual(['--output-format', 'json', '--model', 'auto', '--auto-tier', 'balance', '--session-id', SID, ...common,
      '--usage-output-file', '/run/scratch/.mac-copilot-usage-1.json']);
    expect(nativeArgs(start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } }), SID, luna))
      .toEqual(['--output-format', 'json', '--model', 'gpt-6-luna', '--reasoning-effort', 'xhigh', '--session-id', SID, ...common, '--usage-output-file', '/run/scratch/.mac-copilot-usage-1.json']);
  });

  it('a resume segment names its session with --resume, which fails instead of starting a new session when the id is gone', () => {
    const s = start({ segment: 3, interaction: 'interactive', resume: { token: SID, input: { input_id: 'i', text: 'more' }, usage_baseline: null } });
    expect(nativeArgs(s, SID, account.models[0]!)).toEqual(['--output-format', 'json', '--model', 'auto', '--auto-tier', 'balance', '--resume', SID, ...common,
      '--usage-output-file', '/run/scratch/.mac-copilot-usage-3.json']);
  });

  it('maps the account home to HOME, turns off self-update, login-shell import and resume cd, and passes only an allowlist', () => {
    const env = { PATH: '/bin', HOME: '/home/u', LANG: 'C', MAC_ACCOUNT_HOME: '/accounts/copilot-a', MAC_CONFORMANCE: '1', GH_TOKEN: 'gho_x', COPILOT_GITHUB_TOKEN: 'gho_y',
      GITHUB_TOKEN: 'ghp_z', COPILOT_HOME: '/elsewhere', GH_CONFIG_DIR: '/elsewhere/gh', COPILOT_MODEL: 'claude-opus-5.5', COPILOT_PROVIDER_BASE_URL: 'http://byok', COPILOT_ALLOW_ALL: 'true',
      SECRET_TOKEN: 's', GIT_CONFIG_KEY_0: 'core.hooksPath', HTTPS_PROXY: 'http://127.0.0.1:7897' };
    const fixed = { COPILOT_AUTO_UPDATE: 'false', COPILOT_DISABLE_LOGIN_SHELL_ENV: '1', COPILOT_DISABLE_RESUME_AUTO_CD: '1' };
    expect(nativeEnv(env, options, start())).toEqual({ PATH: '/bin', HOME: '/accounts/copilot-a', LANG: 'C', GIT_CONFIG_KEY_0: 'core.hooksPath', HTTPS_PROXY: 'http://127.0.0.1:7897', ...fixed,
      TMPDIR: '/run/scratch', MAC_RUN_ID: 'run-copilot', MAC_ARTIFACTS_DIR: '/run/artifacts' });
    expect(nativeEnv(env, { ...options, passEnv: ['COPILOT_GITHUB_TOKEN'] }, null)).toMatchObject({ COPILOT_GITHUB_TOKEN: 'gho_y', HOME: '/accounts/copilot-a' });
    expect(nativeEnv({ PATH: '/bin', HOME: '/home/u' }, options, null)).toEqual({ PATH: '/bin', HOME: '/home/u', ...fixed });
    expect(nativeEnv(env, options, start({ conformance: { scenario: { fixture: 'ok_simple' } } }))).toMatchObject({ MAC_CONFORMANCE_SCENARIO: '{"fixture":"ok_simple"}' });
  });
});
