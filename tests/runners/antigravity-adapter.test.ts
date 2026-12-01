import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StartParams } from '../../dist/core/types.js';
import { capabilities, checkStart, families, nativeArgs, nativeEnv, nativeInput, parseCatalog, parseEffortReport, readSnapshot, RpcError, settings, writeSnapshot,
  type BridgeOptions, type Catalog } from '../../dist/runners/antigravity-map.js';

const fixtures = resolve('tests/conformance/fixtures/antigravity');
const SID = '8aa90852-334b-423b-9a3e-557b69a8d105';
const options: BridgeOptions = { agyBin: 'agy', passEnv: [], tiers: {} };
const NOW = '2026-12-01T06:00:00.000Z';
const modelsText = readFileSync(join(fixtures, 'models.account.stdout'), 'utf8');
const defaultEffort = parseEffortReport(readFileSync(join(fixtures, 'effort.gemini-4-hydrogen.json'), 'utf8'));
const account: Catalog = parseCatalog(modelsText, { 'gemini-4-hydrogen': defaultEffort }, options, NOW);

function start(overrides: Partial<StartParams> = {}): StartParams {
  return { run_id: 'run-agy', segment: 1, prompt: { text: 'hello', format: 'markdown' }, model: { id: 'gemini-4-hydrogen' },
    reasoning_effort: { effort: 'low', native: 'low' }, interaction: 'autonomous',
    workspace: { cwd: '/work', read_only: false, artifacts_dir: '/run/artifacts', scratch_dir: '/run/scratch', readonly_paths: [] },
    limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null, raw_dir: null, conformance: null, ...overrides };
}
const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'mac-agy-test-')); temps.push(dir); return dir; }

describe('Antigravity bridge: model catalog (agy models, agy 1.5.20)', () => {
  it('folds effort-suffixed native ids into one family whose efforts map to --effort, with the native default from /effort', () => {
    expect(families(modelsText)).toEqual(['gemini-4-hydrogen']);
    expect(defaultEffort).toBe('high');
    expect(account).toEqual({ ok: true, fetched_at: NOW, note: null, models: [{ id: 'gemini-4-hydrogen', tier: 'high', default_effort: 'high', note: null,
      efforts: [{ effort: 'default', native: null }, { effort: 'low', native: 'low' }, { effort: 'medium', native: 'medium' }, { effort: 'high', native: 'high' },
        { effort: 'xhigh', native: 'xhigh' }] }] });
  });

  it('an unknown native default leaves default_effort at default; models without a tier are not offered unless registered with --tier', () => {
    const text = `${modelsText}gemini-5-oxygen-low\tGemini 5 Oxygen (Low)\nsolo-model\tSolo\n`;
    const catalog = parseCatalog(text, { 'gemini-4-hydrogen': null }, options, NOW);
    expect(catalog.models.map(m => [m.id, m.default_effort])).toEqual([['gemini-4-hydrogen', 'default']]);
    expect(catalog.note).toBe('not offered (no tier): gemini-5-oxygen, solo-model; native default effort unknown: gemini-4-hydrogen');
    const tiered = parseCatalog(text, {}, { ...options, tiers: { 'solo-model': 'low', 'gemini-5-oxygen': 'mid' } }, NOW);
    expect(tiered.models.find(m => m.id === 'solo-model')).toEqual({ id: 'solo-model', tier: 'low', efforts: [{ effort: 'default', native: null }], default_effort: 'default', note: null });
    expect(tiered.models.find(m => m.id === 'gemini-5-oxygen')).toMatchObject({ tier: 'mid', efforts: [{ effort: 'default', native: null }, { effort: 'low', native: 'low' }] });
  });

  it('a garbled catalog is reported as such instead of being invented', () => {
    expect(parseCatalog('Error: something\n', {}, options, NOW)).toEqual({ ok: false, models: [], fetched_at: null, note: 'agy models listed no models' });
    expect(parseEffortReport('not json')).toBeNull();
    expect(parseEffortReport('{"status":"ERROR","error":"invalid model selection"}')).toBeNull();
  });

  it('the snapshot written by capabilities is what validate reads; a missing or corrupt one is no catalog', () => {
    const home = temp();
    const env = { MAC_ACCOUNT_HOME: home };
    expect(readSnapshot(env)).toBeNull();
    writeSnapshot(env, account);
    expect(existsSync(join(home, '.mac-runner', 'antigravity-catalog.json'))).toBe(true);
    expect(readSnapshot(env)).toEqual(account);
    mkdirSync(join(home, '.mac-runner'), { recursive: true });
    writeSnapshot(env, { ok: false, models: [], fetched_at: null, note: 'agy models failed' });
    expect(readSnapshot(env)).toBeNull();
  });
});

describe('Antigravity bridge: capabilities and start validation', () => {
  it('declares what agy print mode actually offers', () => {
    const home = temp();
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const caps = capabilities({ MAC_ACCOUNT_HOME: home, MAC_ACCOUNT_ID: 'agy-a' }, '1.5.20', account);
    expect(caps).toMatchObject({ runner: { id: 'antigravity', name: 'Antigravity CLI', impl_version: '0.1.0', native_version: '1.5.20' }, account: { id: 'agy-a', status: 'configured' },
      features: { read_only: { enforceable: false, mechanism: null },
        usage: { streaming: true, final_receipt: 'exact', fields: ['input_tokens', 'output_tokens', 'cache_read_tokens'], native_cost: false },
        cancel: { control_message: true, grace_s: 10 }, interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
        model_reporting: 'none', effort_reporting: 'none', limits: { max_steps: false }, forbidden_enforcement: [], raw_capture: true, events: { reasoning: false, file_changes: false } },
      catalog: { source: 'native_query', fetched_at: NOW, note: null }, probe: { levels: ['auth'], components: ['auth'] }, conformance: { native_override: true, scenarios: true }, extensions: [] });
    expect((caps.models as unknown[])[0]).toMatchObject({ id: 'gemini-4-hydrogen', tier: 'high', aliases: [], default_effort: 'high', availability: 'assumed', verified_at: null });
    expect(capabilities({ MAC_ACCOUNT_HOME: temp() }, null, account)).toMatchObject({ account: { id: 'default', status: 'missing_home' } });
  });

  it('rejects what the runner cannot honour and what the catalog does not offer', () => {
    const rules = (s: StartParams, catalog = account) => checkStart(s as unknown as Record<string, unknown>, {}, catalog).violations.map(v => v.rule);
    expect(rules(start())).toEqual([]);
    expect(rules(start({ reasoning_effort: { effort: 'default', native: null } }))).toEqual([]);
    expect(rules(start({ model: { id: 'gemini-4-hydrogen-low' } }))).toEqual(['MODEL_UNKNOWN']);
    expect(rules(start({ reasoning_effort: { effort: 'max', native: 'max' } }))).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules(start({ reasoning_effort: { effort: 'low', native: 'high' } }))).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules(start({ workspace: { ...start().workspace, read_only: true }, forbidden: ['git_push'], limits: { max_steps: 3, total_s: null, idle_s: null } })))
      .toEqual(['READ_ONLY_UNSUPPORTED', 'FORBIDDEN_UNSUPPORTED', 'MAX_STEPS_UNSUPPORTED']);
    expect(rules(start({ resume: { token: SID, input: { input_id: 'i', text: 'go on' }, usage_baseline: null } }))).toEqual(['RESUME_REQUIRES_INTERACTIVE']);
    const none = { ok: false, models: [], fetched_at: null, note: 'no catalog snapshot for this account; capabilities has not been queried' };
    expect(checkStart(start() as unknown as Record<string, unknown>, {}, none).violations).toEqual([{ rule: 'MODEL_UNKNOWN', path: 'model.id',
      message: 'model gemini-4-hydrogen is not in the catalog (no catalog snapshot for this account; capabilities has not been queried)' }]);
  });

  it('malformed commands are protocol errors, and validate may omit the run-only fields', () => {
    expect(() => checkStart({ ...start(), extra: 1 } as unknown as Record<string, unknown>, {}, account)).toThrow(RpcError);
    expect(() => checkStart(start({ resume: { token: 'not-a-uuid', input: { input_id: 'i', text: 't' }, usage_baseline: null }, interaction: 'interactive' }) as unknown as Record<string, unknown>, {}, account))
      .toThrow(/resume.token/);
    const partial = { prompt: { text: 'x', format: 'markdown' }, model: { id: 'gemini-4-hydrogen' }, reasoning_effort: { effort: 'high', native: 'high' }, interaction: 'autonomous',
      workspace: { read_only: false }, limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null };
    expect(checkStart(partial, {}, account, true).violations).toEqual([]);
  });
});

describe('Antigravity bridge: native command and environment', () => {
  it('passes model, effort and settings explicitly, so no local default is inherited, and resumes by conversation id', () => {
    const common = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands', '--settings', settings];
    expect(nativeArgs(start())).toEqual([...common, '--model', 'gemini-4-hydrogen', '--effort', 'low']);
    expect(nativeArgs(start({ reasoning_effort: { effort: 'default', native: null } }))).toEqual([...common, '--model', 'gemini-4-hydrogen']);
    expect(nativeArgs(start({ interaction: 'interactive', resume: { token: SID, input: { input_id: 'i', text: 'more' }, usage_baseline: null } })))
      .toEqual([...common, '--model', 'gemini-4-hydrogen', '--effort', 'low', '--conversation', SID]);
    expect(JSON.parse(settings)).toEqual({ toolPermission: 'always-proceed', agentMode: 'auto', artifactReviewPolicy: 'always-proceed', allowNonWorkspaceAccess: true, enableTerminalSandbox: false });
  });

  it('delivers the prompt as one stream-json user message on stdin', () => {
    const big = 'x'.repeat(900 * 1024);
    const line = nativeInput(big);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
    expect(JSON.parse(line)).toEqual({ event: 'user', message: { role: 'user', content: big } });
  });

  it('maps the account home to HOME, disables self-update and passes only an allowlist', () => {
    const env = { PATH: '/bin', HOME: '/home/u', LANG: 'C', MAC_ACCOUNT_HOME: '/accounts/agy-a', MAC_CONFORMANCE: '1', GEMINI_API_KEY: 'k', SECRET_TOKEN: 's', GIT_CONFIG_KEY_0: 'core.hooksPath' };
    const out = nativeEnv(env, options, start());
    expect(out).toEqual({ PATH: '/bin', HOME: '/accounts/agy-a', LANG: 'C', GIT_CONFIG_KEY_0: 'core.hooksPath', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      TMPDIR: '/run/scratch', MAC_RUN_ID: 'run-agy', MAC_ARTIFACTS_DIR: '/run/artifacts' });
    expect(nativeEnv(env, { ...options, passEnv: ['GEMINI_API_KEY'] }, null)).toMatchObject({ GEMINI_API_KEY: 'k', HOME: '/accounts/agy-a' });
    expect(nativeEnv({ PATH: '/bin', HOME: '/home/u' }, options, null)).toEqual({ PATH: '/bin', HOME: '/home/u', AGY_CLI_DISABLE_AUTO_UPDATE: '1' });
  });
});
