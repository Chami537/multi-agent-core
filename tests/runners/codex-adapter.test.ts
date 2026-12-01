import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StartParams } from '../../dist/core/types.js';
import { capabilities, checkStart, nativeArgs, nativeEnv, parseCatalog, RpcError, type BridgeOptions, type Catalog } from '../../dist/runners/codex-map.js';

const fixtures = resolve('tests/conformance/fixtures/codex');
const SID = '01a22fe2-c093-7c83-b547-a6ee91a669df';
const options: BridgeOptions = { codexBin: 'codex', passEnv: [], tiers: {} };
const NOW = '2026-12-01T05:00:00.000Z';
const catalogText = (name: 'account' | 'bundled') => readFileSync(join(fixtures, `catalog.${name}.json`), 'utf8');
const account: Catalog = parseCatalog(catalogText('account'), options, NOW);

function start(overrides: Partial<StartParams> = {}): StartParams {
  return { run_id: 'run-codex', segment: 1, prompt: { text: 'hello', format: 'markdown' }, model: { id: 'gpt-6-luna' },
    reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
    workspace: { cwd: '/work', read_only: false, artifacts_dir: '/run/artifacts', scratch_dir: '/run/scratch', readonly_paths: [] },
    limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null, raw_dir: null, conformance: null, ...overrides };
}

describe('Codex bridge catalog: `codex debug models` (codex-cli 0.162.1)', () => {
  it('lists the visible models with tiers from the family rules, efforts from the native catalog, and the native default effort', () => {
    expect(account.models.map(m => [m.id, m.tier])).toEqual([['gpt-6.1-terra', 'mid'], ['gpt-6.1-sol', 'high'], ['gpt-6-astra', 'high'], ['gpt-6-sol', 'high'],
      ['gpt-6-luna', 'low'], ['gpt-5.6-sol', 'high'], ['gpt-5.6-terra', 'mid'], ['gpt-5.6-luna', 'low']]);
    const luna = account.models.find(m => m.id === 'gpt-6-luna')!;
    expect(luna).toMatchObject({ default_effort: 'medium', efforts: [{ effort: 'default', native: null }, { effort: 'low', native: 'low' }, { effort: 'medium', native: 'medium' },
      { effort: 'high', native: 'high' }, { effort: 'xhigh', native: 'xhigh' }, { effort: 'max', native: 'max' }] });
    // `ultra` is not on the normalized ladder, and mapping it onto `max` would break injectivity (§6.3 rule 2).
    expect(account.models.find(m => m.id === 'gpt-6-astra')!.efforts.map(e => e.native)).not.toContain('ultra');
    expect(account.models.find(m => m.id === 'gpt-5.6-terra')!.note).toContain('2026-12-23T20:00:00Z');
    // Hidden internal models and models without a tier rule are left out, and said so.
    expect(account.models.map(m => m.id)).not.toContain('codex-auto-review');
    expect(account.note).toContain('codex-auto-review');
    expect(account).toMatchObject({ ok: true, fetched_at: NOW });
  });

  it('follows the account: the bundled catalog differs, and an untiered model only appears once registration gives it a tier', () => {
    const bundled = parseCatalog(catalogText('bundled'), options, NOW);
    expect(bundled.models.map(m => m.id)).not.toContain('gpt-6.1-terra');
    expect(bundled.models.map(m => m.id)).not.toContain('gpt-5.5');
    expect(bundled.note).toContain('gpt-5.5');
    const tiered = parseCatalog(catalogText('bundled'), { ...options, tiers: { 'gpt-5.5': 'mid', 'gpt-6-luna': 'mid' } }, NOW);
    expect(tiered.models.find(m => m.id === 'gpt-5.5')).toMatchObject({ tier: 'mid', default_effort: 'medium' });
    expect(tiered.models.find(m => m.id === 'gpt-5.5')!.efforts.map(e => e.effort)).toEqual(['default', 'low', 'medium', 'high', 'xhigh']);
    expect(tiered.models.find(m => m.id === 'gpt-6-luna')!.tier).toBe('mid');
  });

  it('an unreadable catalog yields no models instead of an invented one', () => {
    for (const text of ['', 'not json', '{"models":"x"}']) {
      expect(parseCatalog(text, options, NOW)).toMatchObject({ ok: false, models: [], fetched_at: null });
    }
  });
});

describe('Codex bridge declaration and command construction', () => {
  it('capabilities are self-consistent and declare nothing the bridge cannot back with native evidence', () => {
    const caps = capabilities({ MAC_ACCOUNT_ID: 'codex-a', MAC_ACCOUNT_HOME: fixtures }, '0.162.1', account) as Record<string, any>;
    expect(caps.runner).toEqual({ id: 'codex', name: 'Codex CLI', impl_version: '0.1.0', native_version: '0.162.1' });
    expect(caps.account).toEqual({ id: 'codex-a', status: 'configured' });
    expect((capabilities({ MAC_ACCOUNT_HOME: '/nonexistent/codex-home' }, null, account) as Record<string, any>).account.status).toBe('missing_home');
    expect(caps.features).toEqual({ read_only: { enforceable: false, mechanism: null },
      usage: { streaming: false, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'], native_cost: false },
      cancel: { control_message: true, grace_s: 10 }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      model_reporting: 'none', effort_reporting: 'none', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: true, file_changes: false } });
    for (const model of caps.models) {
      const natives = model.efforts.map((e: { native: string | null }) => e.native);
      expect(new Set(natives).size).toBe(natives.length);
      expect(model.efforts.map((e: { effort: string }) => e.effort)).toContain(model.default_effort);
      expect(model).toMatchObject({ aliases: [], availability: 'assumed', verified_at: null });
    }
    expect(caps.catalog).toMatchObject({ source: 'native_query', fetched_at: NOW });
    expect(caps.probe).toEqual({ levels: ['auth'], components: ['auth'] });
    expect(caps.conformance).toEqual({ native_override: true, scenarios: true });
  });

  it('validation collects standard rule ids against the account catalog and rejects malformed or conformance-only commands', () => {
    const env = { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: 'stub' };
    const rules = (overrides: Partial<StartParams>, e: NodeJS.ProcessEnv = env) => checkStart(start(overrides) as unknown as Record<string, unknown>, e, account).violations.map(v => v.rule);
    expect(rules({})).toEqual([]);
    expect(rules({ model: { id: 'gpt-5.5' } })).toEqual(['MODEL_UNKNOWN']);
    expect(rules({ model: { id: 'codex-auto-review' } })).toEqual(['MODEL_UNKNOWN']);
    expect(rules({ reasoning_effort: { effort: 'minimal', native: 'minimal' } })).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules({ reasoning_effort: { effort: 'max', native: 'ultra' } })).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules({ reasoning_effort: { effort: 'xhigh', native: 'xhigh' } })).toEqual([]);
    expect(rules({ workspace: { ...start().workspace, read_only: true }, forbidden: ['push'], limits: { max_steps: 5, total_s: null, idle_s: null } }))
      .toEqual(['READ_ONLY_UNSUPPORTED', 'FORBIDDEN_UNSUPPORTED', 'MAX_STEPS_UNSUPPORTED']);
    expect(rules({ resume: { token: SID, input: { input_id: 'i', text: 't' }, usage_baseline: null } })).toEqual(['RESUME_REQUIRES_INTERACTIVE']);
    expect(rules({ conformance: { scenario: 'ok_simple' } }, { MAC_CONFORMANCE: '1' })).toEqual(['CONFORMANCE_NATIVE_OVERRIDE_REQUIRED']);
    const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as InstanceType<typeof RpcError>).code; } return null; };
    expect(code(() => checkStart({ ...start(), extra: 1 } as unknown as Record<string, unknown>, env, account))).toBe(-32602);
    expect(code(() => checkStart(start({ resume: { token: 'last', input: { input_id: 'i', text: 't' }, usage_baseline: null }, interaction: 'interactive' }) as unknown as Record<string, unknown>, env, account))).toBe(-32602);
    expect(code(() => checkStart(start({ conformance: { scenario: 'ok_simple' } }) as unknown as Record<string, unknown>, {}, account))).toBe(-32006);
    expect(checkStart({ prompt: { text: 'x', format: 'markdown' }, model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
      workspace: { read_only: false }, limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null }, env, account, true).violations).toEqual([]);
  });

  it('native argv never inherits the local config: model and effort verbatim, config ignored, prompt on stdin, resume by thread id', () => {
    expect(nativeArgs(start())).toEqual(['exec', '--json', '--ignore-user-config', '--skip-git-repo-check', '-m', 'gpt-6-luna',
      '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', '-']);
    const resumed = nativeArgs(start({ reasoning_effort: { effort: 'xhigh', native: 'xhigh' }, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'i', text: 'secret prompt' }, usage_baseline: null } }));
    expect(resumed).toEqual(['exec', 'resume', '--json', '--ignore-user-config', '--skip-git-repo-check', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="xhigh"',
      '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', SID, '-']);
    expect(resumed.join(' ')).not.toContain('secret prompt');
  });

  it('native env is an allowlist: host control and model/effort overrides never reach the native tool', () => {
    const env = nativeEnv({ PATH: '/bin', HOME: '/h', MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: 'x', MAC_RAW_FD: '3', MAC_ACCOUNT_HOME: '/acct', CODEX_HOME: '/elsewhere',
      OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://gw', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/hooks', EXTRA_SECRET: 's' },
    { ...options, passEnv: ['EXTRA_SECRET'] }, start({ conformance: { scenario: 'ok_simple' } }));
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/hooks', EXTRA_SECRET: 's',
      CODEX_HOME: '/acct', TMPDIR: '/run/scratch', MAC_RUN_ID: 'run-codex', MAC_ARTIFACTS_DIR: '/run/artifacts', MAC_CONFORMANCE_SCENARIO: '"ok_simple"' });
    expect(nativeEnv({ PATH: '/bin', CODEX_HOME: '/elsewhere' }, options, null)).toEqual({ PATH: '/bin' });
  });
});
