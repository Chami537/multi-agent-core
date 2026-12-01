import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams, Usage } from '../../dist/core/types.js';
import { loadModelPolicy, effectiveRule } from '../../dist/core/model-policy.js';
import { evaluateModelPolicy } from '../../dist/core/model-policy-admission.js';
import { checkEffective } from '../../dist/core/model-policy-effective.js';
import { binding, capabilities, checkStart, classify, nativeArgs, nativeEnv, parseCatalog, readSnapshot, readSnapshots, RpcError, snapshotDir, Translator, usagePath, writeSnapshot,
  type BridgeOptions, type Catalog, type CatalogModel, type NativeExit, type SessionError } from '../../dist/runners/copilot-map.js';
import { processInfo } from '../../dist/host/process.js';
import { createProcessSession, type RunnerSession } from '../conformance/adapter.js';
import { testPolicy } from '../helpers/model-policy.js';
import { until } from '../helpers/runtime.js';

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

function nativeLines(fixture: string, vars: Record<string, string> = {}): string[] {
  const all = { '<session-id>': SID, '<cwd>': '/work', ...vars };
  return readFileSync(join(fixtures, fixture, 'native.stdout'), 'utf8').split('\n').filter(Boolean)
    .map(line => Object.entries(all).reduce((text, [k, v]) => text.split(k).join(v), line));
}
const stderrOf = (fixture: string) => readFileSync(join(fixtures, fixture, 'native.stderr'), 'utf8');
const usageOf = (fixture: string) => readFileSync(join(fixtures, fixture, 'usage.json'), 'utf8');
function translate(lines: string[], opts: { start?: StartParams; exit?: Partial<NativeExit>; usage?: string | null; model?: CatalogModel | null } = {}): { events: RunnerEvent[]; fin: Finished } {
  const events: RunnerEvent[] = [];
  let clock = 1_000;
  const s = opts.start ?? start();
  const t = new Translator({ start: s, sessionId: SID, nativeVersion: '1.0.117', model: opts.model === undefined ? account.models[0]! : opts.model, readUsage: () => opts.usage ?? null,
    now: () => (clock += 5) }, (type, data) => events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type, data }));
  for (const line of lines) t.line(line);
  const fin = t.finish({ code: 0, signal: null, cancelled: false, spawnError: null, stderr: '', ...opts.exit }, s.interaction === 'interactive');
  events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type: 'run.finished', data: fin as unknown as Record<string, unknown> });
  return { events, fin };
}
const types = (events: RunnerEvent[]) => events.map(e => e.type);
const requested = { model: { requested: 'auto', effective: null, effective_source: 'unknown', auxiliary: [], evidence: null },
  reasoning_effort: { requested: 'default', requested_native: null, effective_native: null, effective: null, effective_source: 'unknown' } };
const routed = { requested: 'auto', effective: 'gpt-6-luna', effective_source: 'native_reported', auxiliary: [], evidence: 'session.auto_mode_resolved' };
const ranMedium = { requested: 'default', requested_native: null, effective_native: 'medium', effective: null, effective_source: 'native_reported' };
const sessionBasis = { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'usage-output-file' };
// ok_simple's usage file, as segment 1 reported it in native_cumulative.
const turn1Cumulative = { input_tokens: 13361, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 13358,
  extra: { reasoning_tokens: 0, nano_aiu: 167305000, premium_requests: 1, ai_credits_status: 'complete' } };
const resumeStart = (baseline: Record<string, unknown> | null, overrides: Partial<StartParams> = {}) => start({ segment: 2, interaction: 'interactive',
  resume: { token: SID, input: { input_id: 'm-2', text: 'Now reply PONG2' }, usage_baseline: baseline }, ...overrides });

describe('Copilot bridge mapping: native recordings (copilot 1.0.117)', () => {
  it('ok_simple: session.start opens the session; the auto router reports the model it chose, the usage checkpoint the effort it ran; the usage file is the receipt', () => {
    const { events, fin } = translate(nativeLines('ok_simple'), { usage: usageOf('ok_simple') });
    expect(types(events)).toEqual(['session.started', 'model.changed', 'message', 'model.changed', 'turn.completed', 'run.finished']);
    expect(events[0]!.data).toEqual({ native_session_id: SID, native_version: '1.0.117', ...requested });
    expect(events[1]!.data).toEqual({ model: routed, reasoning_effort: null,
      reason: 'Copilot Fusion selected GPT-6 Luna because it was the best choice out of the models available in your plan.' });
    expect(events[2]!.data).toEqual({ role: 'assistant', text: 'PONG', truncated: false, final: false });
    expect(events[3]!.data).toEqual({ model: null, reasoning_effort: ranMedium, reason: null });
    expect(events[4]!.data).toEqual({ turn: 1, stop_reason: 'end_turn' });
    expect(fin).toMatchObject({ outcome: 'completed', error: null, work_started: true, final_message: 'PONG', steps: 1, turns: 1, resume_token: null,
      native_session_id: SID, native_exit: { code: 0, signal: null }, model: routed, reasoning_effort: ranMedium });
    // Raw counts: input includes the cache reads and writes (cache_in_input), credits stay in their native unit.
    expect(fin.usage).toEqual({ ...turn1Cumulative, completeness: 'exact', native_cost_usd: null, steps: 1, turns: 1, basis: sessionBasis, native_cumulative: turn1Cumulative });
  });

  it('ok_tools: tool executions pair into tool.call/tool.result by toolCallId, with the shell exit code; a failing command is an error result', () => {
    const { events, fin } = translate(nativeLines('ok_tools'), { usage: usageOf('ok_tools') });
    expect(types(events)).toEqual(['session.started', 'model.changed', 'tool.call', 'tool.result', 'tool.call', 'tool.result', 'tool.call', 'tool.result', 'message', 'model.changed',
      'turn.completed', 'run.finished']);
    expect(events.filter(e => e.type === 'tool.call').map(e => e.data)).toEqual([
      { call_id: 'call_c44d03a3b3784a75ba025284de02ad70', tool: 'bash', kind: 'shell', summary: 'ls missing_dir_xyz', input: { command: 'ls missing_dir_xyz', description: 'Run expected failing directory listing' } },
      { call_id: 'call_508d9fd78e074d448675162cb19ed91d', tool: 'bash', kind: 'shell', summary: "printf 'hello\\n' > note.txt", input: { command: "printf 'hello\\n' > note.txt", description: 'Create note.txt with hello' } },
      { call_id: 'call_3e0a10f3a3fd486a8279fbba18c661be', tool: 'bash', kind: 'shell', summary: 'cat note.txt', input: { command: 'cat note.txt', description: 'Read note.txt' } }]);
    const results = events.filter(e => e.type === 'tool.result').map(e => e.data);
    expect(results[0]).toEqual({ call_id: 'call_c44d03a3b3784a75ba025284de02ad70', status: 'error', summary: null, exit_code: 2, duration_ms: expect.any(Number),
      output_excerpt: "ls: cannot access 'missing_dir_xyz': No such file or directory\n<shellId: 0 completed with exit code 2>" });
    expect(results.slice(1).map(r => [r.status, r.exit_code, r.output_excerpt])).toEqual([['ok', 0, '\n<shellId: 1 completed with exit code 0>'], ['ok', 0, 'hello\n<shellId: 2 completed with exit code 0>']]);
    expect(fin).toMatchObject({ outcome: 'completed', work_started: true, steps: 4, turns: 1, final_message: 'DONE' });
    expect(fin.usage).toMatchObject({ input_tokens: 54002, output_tokens: 94, cache_read_tokens: 49373, cache_write_tokens: 4617, completeness: 'exact', steps: 4, turns: 1,
      extra: { reasoning_tokens: 0, nano_aiu: 111905500, premium_requests: 1 }, basis: sessionBasis });
  });

  it('resume_turn2: the usage file covers the whole session; the segment is cumulative minus the baseline, exact when all four counters subtract', () => {
    const lines = nativeLines('resume_turn2'), usage = usageOf('resume_turn2');
    const { events, fin } = translate(lines, { start: resumeStart(turn1Cumulative), usage });
    expect(types(events)).toEqual(['session.started', 'model.changed', 'message', 'model.changed', 'turn.completed', 'run.finished']);
    expect(events[0]!.data).toMatchObject({ native_session_id: SID });
    // No auto_mode_resolved on resume: the session's model shows in its model calls.
    expect(events[1]!.data).toMatchObject({ model: { effective: 'gpt-6-luna', evidence: 'model.call_start' } });
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, final_message: 'PONG2', steps: 1, turns: 1 });
    const cumulative = { input_tokens: 26773, output_tokens: 23, cache_read_tokens: 13358, cache_write_tokens: 13409,
      extra: { reasoning_tokens: 8, nano_aiu: 182180500, premium_requests: 2, ai_credits_status: 'complete' } };
    expect(fin.usage).toEqual({ input_tokens: 13412, output_tokens: 17, cache_read_tokens: 13358, cache_write_tokens: 51, completeness: 'exact', native_cost_usd: null, steps: 1, turns: 1,
      extra: { reasoning_tokens: 8, nano_aiu: 14875500, premium_requests: 1, ai_credits_status: 'complete' }, basis: sessionBasis, native_cumulative: cumulative });

    const missing = translate(lines, { start: resumeStart(null), usage }).fin.usage;
    expect(missing).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, completeness: 'unknown', native_cumulative: cumulative });
    const reset = translate(lines, { start: resumeStart({ ...turn1Cumulative, input_tokens: 999_999 }), usage }).fin.usage;
    expect(reset).toMatchObject({ input_tokens: null, output_tokens: 17, completeness: 'unknown', extra: { usage_reset: ['input_tokens'] } });
    const partialBaseline = translate(lines, { start: resumeStart({ input_tokens: 13361 }), usage }).fin.usage;
    expect(partialBaseline).toMatchObject({ input_tokens: 13412, output_tokens: null, completeness: 'unknown',
      extra: { reasoning_tokens: null, nano_aiu: null, premium_requests: null, ai_credits_status: 'complete' } });
    const creditReset = translate(lines, { start: resumeStart({ ...turn1Cumulative, extra: { ...turn1Cumulative.extra, nano_aiu: 999_999_999 } }), usage }).fin.usage;
    expect(creditReset).toMatchObject({ input_tokens: 13412, output_tokens: 17, cache_read_tokens: 13358, cache_write_tokens: 51, completeness: 'unknown',
      extra: { reasoning_tokens: 8, nano_aiu: null, premium_requests: 1, ai_credits_status: 'complete', usage_reset: ['nano_aiu'] } });
    const missingExtraBase = translate(lines, { start: resumeStart({ ...turn1Cumulative, extra: { reasoning_tokens: 0, premium_requests: 1 } }), usage }).fin.usage;
    expect(missingExtraBase).toMatchObject({ input_tokens: 13412, output_tokens: 17, completeness: 'unknown',
      extra: { reasoning_tokens: 8, nano_aiu: null, premium_requests: 1, ai_credits_status: 'complete' } });
    expect((missingExtraBase.extra as Record<string, unknown>).usage_reset).toBeUndefined();
    const other = '0f000000-0000-4000-8000-000000000000';
    const moved = translate(nativeLines('resume_turn2', { '<session-id>': other }), { start: resumeStart(turn1Cumulative), usage }).fin;
    expect(moved.usage).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, completeness: 'unknown' });
    expect(moved).toMatchObject({ native_session_id: other, resume_token: other });
  });

  it('auth_failed: copilot writes nothing to stdout; stderr names the missing authentication, before any work, and no usage file means no receipt', () => {
    const { events, fin } = translate([], { exit: { code: 1, stderr: stderrOf('auth_failed') } });
    expect(types(events)).toEqual(['session.started', 'run.finished']);
    expect(events[0]!.data).toMatchObject({ native_session_id: null });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, final_message: null, steps: 0, turns: 0, native_session_id: null, native_exit: { code: 1, signal: null } });
    expect(fin.error).toMatchObject({ code: 'auth_failed', category: 'auth', scope: 'account', retryable: true,
      native: { code: null, status: null, excerpt: expect.stringContaining('Session was not created with authentication info') }, evidence: { classified_by: 'text_pattern', attribution: null } });
    expect(fin.usage).toEqual({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, extra: {}, completeness: 'unknown', native_cost_usd: null,
      steps: 0, turns: 0, basis: { native_scope: 'unknown', aggregation: 'cumulative', cache_in_input: true, source: null }, native_cumulative: null });
  });

  it('model_unavailable: an explicit model the account cannot use fails in session.error before the prompt; the zero usage file is the native saying no call was made', () => {
    const luna = paid.models[0]!;
    const { events, fin } = translate(nativeLines('model_unavailable'), { start: start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'low' } }), model: luna,
      exit: { code: 1 }, usage: usageOf('model_unavailable') });
    expect(types(events)).toEqual(['session.started', 'run.finished']);
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, steps: 0, turns: 0, model: { requested: 'gpt-6-luna', effective: null } });
    expect(fin.error).toMatchObject({ code: 'model_unavailable', category: 'request', scope: 'account', retryable: false, evidence: { classified_by: 'text_pattern' },
      native: { code: 'query', status: null, excerpt: 'Execution failed: Model "gpt-6-luna" is not available.' } });
    expect(fin.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, completeness: 'exact', extra: { nano_aiu: 0, premium_requests: 0 } });
  });

  it('effort_rejected and resume_unknown: copilot refuses the arguments on stderr before any work; both are invalid_request', () => {
    const effort = translate(nativeLines('effort_rejected'), { start: resumeStart(turn1Cumulative, { reasoning_effort: { effort: 'low', native: 'low' } }),
      exit: { code: 1, stderr: stderrOf('effort_rejected') }, usage: usageOf('effort_rejected') });
    expect(types(effort.events)).toEqual(['session.started', 'run.finished']);
    expect(effort.fin).toMatchObject({ outcome: 'failed', work_started: false, turns: 0, native_session_id: SID,
      error: { code: 'invalid_request', evidence: { classified_by: 'text_pattern' }, native: { excerpt: expect.stringContaining('does not support reasoning effort configuration') } } });
    expect(effort.fin.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, completeness: 'exact' });
    const lost = translate([], { start: resumeStart(turn1Cumulative), exit: { code: 1, stderr: stderrOf('resume_unknown') } });
    expect(lost.fin).toMatchObject({ outcome: 'failed', work_started: false, native_session_id: null, resume_token: null,
      error: { code: 'invalid_request', native: { excerpt: expect.stringContaining('No session, task, or name matched') } }, usage: { completeness: 'unknown' } });
  });

  it('cancel_midtool: on SIGTERM copilot aborts the turn and still writes the usage file, which stays partial', () => {
    const { events, fin } = translate(nativeLines('cancel_midtool'), { exit: { code: 143, cancelled: true }, usage: usageOf('cancel_midtool') });
    expect(types(events)).toEqual(['session.started', 'model.changed', 'tool.call', 'model.changed', 'turn.completed', 'run.finished']);
    expect(events[4]!.data).toEqual({ turn: 1, stop_reason: 'other' });
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, steps: 1, turns: 1, native_exit: { code: 143, signal: null } });
    expect(fin.usage).toMatchObject({ input_tokens: 13376, output_tokens: 73, cache_read_tokens: 8966, cache_write_tokens: 4407, completeness: 'partial', basis: sessionBasis });
  });
});

describe('Copilot bridge mapping: stream edge cases', () => {
  const okSimple = nativeLines('ok_simple'), okTools = nativeLines('ok_tools');
  it('event types outside the 1.0.117 schema and non-JSON lines become native.unknown once per type; schema types the bridge has no use for stay silent', () => {
    const odd = '{"type":"session.hologram","data":{},"id":"x","timestamp":"2026-12-01T12:00:00.000Z","parentId":null}';
    const { events, fin } = translate([...okSimple.slice(0, 9), odd, 'plain text', odd, '[1,2]', ...okSimple.slice(9)], { usage: usageOf('ok_simple') });
    expect(events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['session.hologram', 'non_json', 'non_json']);
    expect(types(events).filter(t => t !== 'native.unknown')).toEqual(['session.started', 'model.changed', 'message', 'model.changed', 'turn.completed', 'run.finished']);
    expect(fin.outcome).toBe('completed');
  });

  it('a native that exits without a result is a crash; one that never starts is runner_internal; without a usage file the receipt is unknown', () => {
    const crash = translate(okTools.slice(0, 30), { exit: { code: 2, stderr: 'thread main panicked: boom\n' } }).fin;
    expect(crash).toMatchObject({ outcome: 'failed', work_started: true, steps: 1, error: { code: 'runner_crash', native: { code: '2', excerpt: 'thread main panicked: boom' },
      evidence: { classified_by: 'exit_code' } }, usage: { input_tokens: null, completeness: 'unknown' } });
    // §13.4: the first assistant text is work, even if the message never completes.
    expect(translate(okSimple.slice(0, 13), { exit: { code: 42 } }).fin).toMatchObject({ work_started: true, error: { code: 'runner_crash' } });
    expect(translate(okSimple.slice(0, 11), { exit: { code: 42 } }).fin.work_started).toBe(false);
    const never = translate([], { exit: { code: null, spawnError: 'spawn copilot ENOENT' } }).fin;
    expect(never).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal', message: 'cannot start native tool: spawn copilot ENOENT' } });
    expect(translate(okSimple, { usage: '{not json' }).fin.usage).toMatchObject({ input_tokens: null, completeness: 'unknown', basis: { source: null } });
  });

  it('a successful result completes even with a non-zero exit; interactive turns await input with the session id', () => {
    expect(translate(okSimple, { exit: { code: 1 } }).fin).toMatchObject({ outcome: 'completed', error: null });
    expect(translate(okSimple, { start: start({ interaction: 'interactive' }) }).fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, error: null });
  });

  it('every change of the model copilot reports is a model.changed; other models in the usage file are auxiliary', () => {
    const lines = [...okTools];
    const third = lines.findIndex((l, i) => i > 70 && l.includes('"type":"model.call_start"'));
    lines[third] = lines[third]!.replace('"model":"gpt-6-luna"', '"model":"claude-haiku-4.5"');
    const usage = JSON.parse(usageOf('ok_tools')) as { modelMetrics: Record<string, unknown> };
    usage.modelMetrics['claude-haiku-4.5'] = { requests: { count: 1, cost: 0 }, usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } };
    const { events, fin } = translate(lines, { usage: JSON.stringify(usage) });
    expect(events.filter(e => e.type === 'model.changed' && e.data.model).map(e => [(e.data.model as { effective: string }).effective, (e.data.model as { evidence: string }).evidence]))
      .toEqual([['gpt-6-luna', 'session.auto_mode_resolved'], ['claude-haiku-4.5', 'model.call_start'], ['gpt-6-luna', 'assistant.message']]);
    expect(fin.model).toEqual({ ...routed, evidence: 'assistant.message', auxiliary: ['claude-haiku-4.5'] });
    expect(fin.usage).toMatchObject({ input_tokens: 54012, output_tokens: 96 });
  });

  it('an effort the catalog maps back is reported normalized; a usage checkpoint without one leaves the effort unknown', () => {
    const luna = paid.models[0]!;
    const asked = start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'high', native: 'high' } });
    const high = okSimple.map(l => l.replace('"reasoning_effort":"medium"', '"reasoning_effort":"high"'));
    expect(translate(high, { start: asked, model: luna }).fin.reasoning_effort).toEqual({ requested: 'high', requested_native: 'high', effective_native: 'high', effective: 'high',
      effective_source: 'native_reported' });
    const bare = okSimple.map(l => (l.includes('"session.usage_checkpoint"') ? '{"type":"session.usage_checkpoint","data":{"totalNanoAiu":1,"totalPremiumRequests":1},"id":"c","timestamp":"t","parentId":null}' : l));
    expect(translate(bare, { start: asked, model: luna }).fin.reasoning_effort).toMatchObject({ effective_native: null, effective: null, effective_source: 'unknown' });
  });

  it('RC-15 (COP-02): every main model.call_finished counts as a step regardless of outcome; subagent calls do not', () => {
    for (const outcome of ['success', 'error', 'cancelled', 'rejected'] as const) {
      const lines = okSimple.map(l => {
        const e = JSON.parse(l) as Record<string, unknown> & { data?: Record<string, unknown> };
        if (e.type === 'model.call_finished') e.data = { ...e.data, outcome };
        if (e.type === 'result') e.exitCode = outcome === 'success' ? 0 : 1;
        return JSON.stringify(e);
      });
      const subagentCall = JSON.stringify({ type: 'model.call_finished', agentId: 'sub-1', data: { turnId: '0', outcome: 'success' }, id: 'sub-call', timestamp: 't', parentId: null });
      const { fin } = translate([lines[0]!, subagentCall, ...lines.slice(1)], { usage: usageOf('ok_simple') });
      expect(fin.steps).toBe(1);
      expect(fin.usage.steps).toBe(1);
      expect(fin.usage.input_tokens).toBe(13361);
    }
  });

  it('RC-18 (COP-03): multi-model usage checkpoint attributes effort to the current effective model regardless of key order', () => {
    const luna = paid.models[0]!;
    const asked = start({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'low' } });
    const withModels = (models: Record<string, unknown>) => okSimple.map(l => {
      const e = JSON.parse(l) as Record<string, unknown> & { data?: { promptCacheBreakState?: Record<string, unknown>[] } };
      if (e.type === 'session.usage_checkpoint') {
        const mainState = e.data!.promptCacheBreakState!.find(c => c.conversation === 'main')!;
        mainState.models = models;
      }
      return JSON.stringify(e);
    });
    const baseModel = (JSON.parse(okSimple.find(l => l.includes('"session.usage_checkpoint"'))!) as {
      data: { promptCacheBreakState: { conversation: string; models: Record<string, Record<string, unknown>> }[] };
    }).data.promptCacheBreakState.find(c => c.conversation === 'main')!.models['gpt-6-luna']!;
    const low = { ...baseModel, reasoning_effort: 'low' }, high = { ...baseModel, model: 'claude-sonnet-5.5', reasoning_effort: 'high' };
    for (const pair of [{ 'gpt-6-luna': low, 'claude-sonnet-5.5': high }, { 'claude-sonnet-5.5': high, 'gpt-6-luna': low }]) {
      expect(translate(withModels(pair), { start: asked, model: luna }).fin.reasoning_effort).toEqual({
        requested: 'low', requested_native: 'low', effective_native: 'low', effective: 'low', effective_source: 'native_reported',
      });
    }
    // Missing effective model in checkpoint never borrows another model's effort.
    expect(translate(withModels({ 'claude-sonnet-5.5': high }), { start: asked, model: luna }).fin.reasoning_effort).toMatchObject({
      effective_native: null, effective: null, effective_source: 'unknown',
    });
  });
});

describe('Copilot bridge mapping: error classification (session.error fields from the 1.0.117 schema; texts synthetic unless recorded)', () => {
  const at = Date.parse('2026-12-01T12:00:00Z');
  const e = (fields: Partial<SessionError>, stderr = '') => classify({ errorType: null, errorCode: null, statusCode: null, message: null, ...fields }, stderr, at);
  it('maps errorType first, then the HTTP status, then text, and never guesses a reset time', () => {
    expect(e({ errorType: 'quota', errorCode: 'quota_exceeded', statusCode: 402, message: 'All AI credits used. Your plan resets on 2027-01-01T00:00:00Z.' })).toMatchObject({
      code: 'quota_exhausted', category: 'quota', scope: 'account', resets_at: '2027-01-01T00:00:00.000Z', native: { code: 'quota_exceeded', status: 402 },
      evidence: { classified_by: 'structured', resets_at_from: 'text' } });
    expect(e({ errorType: 'quota', message: 'Your limit resets at 6:18 PM.' })).toMatchObject({ code: 'quota_exhausted', resets_at: null, native: { excerpt: 'Your limit resets at 6:18 PM.' },
      evidence: { resets_at_from: null } });
    expect(e({ errorType: 'quota', message: 'Out of AI credits; resets in 3 hours.' })).toMatchObject({ resets_at: '2026-12-01T15:00:00.000Z', evidence: { resets_at_from: 'relative' } });
    expect(e({ errorType: 'quota', message: 'resets on 2027-02-30T00:00:00Z' })).toMatchObject({ resets_at: null });
    expect(e({ errorType: 'rate_limit', statusCode: 429, message: "You've hit the rate limit for this model. Please try again in 5 minutes." }))
      .toMatchObject({ code: 'rate_limited', retry_after_s: 300, evidence: { classified_by: 'structured' } });
    expect(e({ errorType: 'rate_limit', message: "You've hit your session rate limit." })).toMatchObject({ code: 'rate_limited', retry_after_s: null });
    expect(e({ errorType: 'authentication', message: 'Bad credentials' })).toMatchObject({ code: 'auth_failed', evidence: { classified_by: 'structured' } });
    expect(e({ errorType: 'context_limit', message: 'prompt too long' })).toMatchObject({ code: 'context_overflow', category: 'agent' });
    expect(e({ errorType: 'query', errorCode: 'model_overloaded', statusCode: 503, message: 'overloaded' })).toMatchObject({ code: 'upstream_unavailable',
      evidence: { classified_by: 'structured', attribution: 'upstream' } });
    expect(e({ statusCode: 502, message: 'Bad Gateway' })).toMatchObject({ code: 'upstream_unavailable', evidence: { classified_by: 'http_status' } });
    expect(e({ errorType: 'authorization', statusCode: 403, message: 'Copilot is not available in your country or region.' }))
      .toMatchObject({ code: 'region_restricted', category: 'access', retryable: false, evidence: { classified_by: 'text_pattern' } });
    expect(e({ statusCode: 401, message: 'Unauthorized' })).toMatchObject({ code: 'auth_failed', evidence: { classified_by: 'http_status' } });
    expect(e({ statusCode: 402, message: 'Payment Required' })).toMatchObject({ code: 'quota_exhausted', evidence: { classified_by: 'http_status' } });
    expect(e({ statusCode: 429, message: 'Too Many Requests' })).toMatchObject({ code: 'rate_limited', evidence: { classified_by: 'http_status' } });
    expect(e({ statusCode: 400, message: 'Bad Request' })).toMatchObject({ code: 'invalid_request', evidence: { classified_by: 'http_status' } });
    expect(e({ errorType: 'query', message: 'Execution failed: Model "gpt-6-luna" is not available.' })).toMatchObject({ code: 'model_unavailable', native: { code: 'query' },
      evidence: { classified_by: 'text_pattern' } });
    expect(e({}, 'Error: Model "auto" does not support reasoning effort configuration (requested: "low").\n')).toMatchObject({ code: 'invalid_request', native: { code: null } });
    expect(e({ errorType: 'query', message: 'something odd' })).toMatchObject({ code: 'runner_internal', evidence: { classified_by: 'exit_code' } });
  });
});

const BRIDGE = resolve('dist/runners/copilot.js');
const STUB = [process.execPath, resolve('tests/conformance/copilot-native-stub.mjs')];
const sessions: RunnerSession[] = [];
afterEach(async () => { for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); } });
// Every bridge gets its own account home unless a test shares one: the catalog snapshot lives there.
function bridge(opts: { stub?: string[]; env?: Record<string, string>; args?: string[]; conformance?: boolean; home?: string } = {}): RunnerSession {
  const env: Record<string, string> = { MAC_SESSION_KIND: 'run', MAC_ACCOUNT_HOME: opts.home ?? temp(),
    ...(opts.conformance === false ? { MAC_CONFORMANCE: '0' } : { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, ...(opts.stub ?? [])]) }), ...opts.env };
  const s = createProcessSession(process.execPath, [BRIDGE, '--mac-runner', '--copilot-bin', '/nonexistent/copilot', ...(opts.args ?? [])], env);
  sessions.push(s); return s;
}
const init = { protocol_versions: ['0.2'], host: { name: 'copilot-tests', version: '0', instance_id: 't' }, session_kind: 'run', conformance: true };
const control = { ...init, session_kind: 'control' };
function runStart(scenario: unknown, overrides: Partial<StartParams> = {}): StartParams {
  const d = temp();
  return start({ workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] }, conformance: scenario === undefined ? null : { scenario }, ...overrides });
}
async function finished(s: RunnerSession, ms = 5_000): Promise<Finished> { return (await s.waitForEvent(e => e.type === 'run.finished', ms)).data as unknown as Finished; }
function frames(s: RunnerSession): void {
  const seqs = s.events.map(e => e.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  expect(s.events[0]?.type).toBe('session.started');
  expect(s.events.filter(e => e.type === 'run.finished')).toHaveLength(1);
  expect(s.events.at(-1)?.type).toBe('run.finished');
  for (const line of s.rawLines) expect(Buffer.byteLength(line)).toBeLessThan(1_048_576);
}
// §16.2 golden rule: identical type sequence, every field equal, "<any>" matches anything, text trimmed.
function normalize(actual: unknown, expected: unknown): unknown {
  if (expected === '<any>') return '<any>';
  if (typeof actual === 'string') return actual.trim();
  if (Array.isArray(actual) && Array.isArray(expected)) return actual.map((v, i) => normalize(v, expected[i]));
  if (actual && typeof actual === 'object' && expected && typeof expected === 'object') return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, normalize(v, (expected as Record<string, unknown>)[k])]));
  return actual;
}
const trimmed = (v: unknown): unknown => (typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.map(trimmed) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimmed(x)])) : v);
const launches = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { argv?: string[]; query?: string[]; prompt?: string; cwd: string; env: string[]; home: string }) : []);
const goldens: [string, Partial<StartParams>][] = [
  ['ok_simple', {}], ['ok_tools', {}], ['auth_failed', {}], ['model_unavailable', {}],
  ['resume_turn2', { segment: 2, interaction: 'interactive', resume: { token: SID, input: { input_id: 'm-2', text: 'Now reply PONG2' }, usage_baseline: turn1Cumulative } }],
  ['cancel_midtool', {}],
];

describe('Copilot bridge process over the native stub', () => {
  it.each(goldens)('RC-13 golden replay (native_recording): %s', async (name, overrides) => {
    // model_unavailable asks for a model the recorded account cannot use; the stub's paid catalog offers it, so run.start lets the native refuse it.
    const target = bridge(name === 'model_unavailable' ? { stub: ['--stub-catalog', 'paid'] } : {});
    await target.rpc('initialize', init);
    const params = runStart(name, { ...overrides, ...(name === 'model_unavailable' ? { model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'low' } } : {}) });
    expect((await target.rpc('run.start', params)).result?.accepted).toBe(true);
    if (name === 'cancel_midtool') { await target.waitForEvent(e => e.type === 'tool.call'); await target.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 }); }
    await finished(target);
    target.closeStdin();
    expect((await target.waitForExit()).code).toBe(0);
    frames(target);
    const expected = readFileSync(join(fixtures, name, 'expected.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as RunnerEvent);
    expect(target.events.map(e => e.type)).toEqual(expected.map(e => e.type));
    expect(target.events.map((e, i) => normalize(e, expected[i]))).toEqual(trimmed(expected));
  });

  // Synthetic faults (evidence: synthetic) through the real bridge process: the replayed native lines must reach
  // the same terminal error as the Translator gives them, framed like any other run.
  const synthetic: [string, Record<string, unknown>][] = [
    ['quota_exhausted', { outcome: 'failed', work_started: false, error: { code: 'quota_exhausted', resets_at: '2027-01-01T00:00:00.000Z', evidence: { classified_by: 'structured', resets_at_from: 'text' } } }],
    ['quota_local_time_only', { outcome: 'failed', work_started: false, error: { code: 'quota_exhausted', resets_at: null, native: { excerpt: expect.stringContaining('6:18 PM') } } }],
    ['rate_limited', { outcome: 'failed', work_started: false, error: { code: 'rate_limited', retry_after_s: 300 } }],
    ['upstream_unavailable', { outcome: 'failed', work_started: false, error: { code: 'upstream_unavailable', evidence: { attribution: 'upstream' } } }],
    ['region_restricted', { outcome: 'failed', work_started: false, error: { code: 'region_restricted', category: 'access' } }],
    ['unknown_event', { outcome: 'completed', work_started: true, error: null }],
    ['native_crash', { outcome: 'failed', work_started: true, error: { code: 'runner_crash', native: { code: '2' } }, native_exit: { code: 2, signal: null } }],
  ];
  it.each(synthetic)('RC-14/19/20/23/25/51 replay through the bridge process (synthetic_fault): %s', async (name, expected) => {
    const s = bridge();
    await s.rpc('initialize', init);
    expect((await s.rpc('run.start', runStart(name))).result?.accepted).toBe(true);
    const fin = await finished(s);
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    frames(s);
    expect(fin).toMatchObject(expected);
    const t = translate(nativeLines(name, { '<session-id>': fin.native_session_id ?? SID }), { exit: { code: (fin.native_exit as { code: number }).code, stderr: stderrOf(name) },
      usage: name === 'unknown_event' ? usageOf('ok_simple') : null });
    expect(s.events.map(e => e.type)).toEqual(t.events.map(e => e.type));
    if (name === 'unknown_event') expect(s.events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['session.hologram', 'non_json']);
  });

  it('native argv, the prompt on stdin, cwd and env as seen by the native; the session id is the one the bridge chose and reported', async () => {
    const log = join(temp(), 'launch.log'), home = temp();
    const s = bridge({ stub: ['--stub-launch-log', log], home, env: { GH_TOKEN: 'gho_canary', COPILOT_HOME: '/elsewhere', COPILOT_MODEL: 'claude-opus-5.5' } });
    await s.rpc('initialize', init);
    const params = runStart('ok_simple', { prompt: { text: '/usage is not a command here', format: 'markdown' } });
    const accepted = (await s.rpc('run.start', params)).result as { accepted: boolean; native_session_id: string };
    expect(accepted.native_session_id).toMatch(/^[0-9a-f-]{36}$/);
    const fin = await finished(s);
    const entries = launches(log), runs = entries.filter(e => e.argv);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.argv).toEqual(nativeArgs(params, accepted.native_session_id, account.models[0]!));
    expect(runs[0]!.prompt).toBe('/usage is not a command here');
    expect(runs[0]!.cwd).toBe(params.workspace.cwd);
    expect(runs[0]!.home).toBe(home);
    expect(runs[0]!.env).toEqual(expect.arrayContaining(['HOME', 'MAC_RUN_ID', 'MAC_ARTIFACTS_DIR', 'TMPDIR', 'MAC_CONFORMANCE_SCENARIO', 'PATH', 'COPILOT_AUTO_UPDATE',
      'COPILOT_DISABLE_LOGIN_SHELL_ENV', 'COPILOT_DISABLE_RESUME_AUTO_CD']));
    for (const hidden of ['MAC_CONFORMANCE', 'MAC_CONFORMANCE_NATIVE_CMD', 'MAC_SESSION_KIND', 'MAC_ACCOUNT_HOME', 'GH_TOKEN', 'COPILOT_HOME', 'COPILOT_MODEL']) expect(runs[0]!.env).not.toContain(hidden);
    // With no snapshot yet, run.start asked the native for the catalog itself, from `/`, as the account, in SDK server mode.
    expect(entries.filter(e => e.query).map(e => [e.query, e.cwd, e.home])).toEqual([[['--headless', '--stdio', '--no-auto-update'], '/', home]]);
    expect(fin).toMatchObject({ outcome: 'completed', native_session_id: accepted.native_session_id, usage: { input_tokens: 13361, completeness: 'exact' } });
    expect(s.events[0]!.data.native_session_id).toBe(accepted.native_session_id);
  });

  it('resume segment: --resume <id>, the input text on stdin, and awaiting_input with the same token', async () => {
    const log = join(temp(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log] });
    await s.rpc('initialize', init);
    const accepted = await s.rpc('run.start', runStart(undefined, { segment: 2, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'msg-7', text: 'second turn' }, usage_baseline: turn1Cumulative } }));
    expect(accepted.result).toEqual({ accepted: true, native_session_id: SID });
    const fin = await finished(s);
    const run = launches(log).find(e => e.argv)!;
    expect(run.argv!.slice(run.argv!.indexOf('--resume'), run.argv!.indexOf('--resume') + 2)).toEqual(['--resume', SID]);
    expect(run.argv).not.toContain('--session-id');
    expect(run.prompt).toBe('second turn');
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, usage: { input_tokens: 13412, completeness: 'exact', basis: { native_scope: 'session' } } });
  });

  it('capabilities query the catalog once and leave a snapshot; validate reads only the snapshot and never queries the native', async () => {
    const log = join(temp(), 'launch.log'), home = temp();
    const ctrl = bridge({ stub: ['--stub-launch-log', log, '--stub-catalog', 'paid'], home, env: { MAC_SESSION_KIND: 'control' } });
    expect((await ctrl.rpc('initialize', control)).result?.runner).toMatchObject({ id: 'copilot', native_version: '1.0.117' });
    const caps = (await ctrl.rpc('capabilities')).result as { models: { id: string }[]; catalog: Record<string, unknown> };
    expect(caps.models.map(m => m.id)).toEqual(['gpt-6-luna', 'claude-sonnet-5.5', 'claude-opus-5.5', 'gpt-4.1', 'auto']);
    expect(caps.catalog).toMatchObject({ source: 'native_query', fetched_at: expect.any(String) });
    expect((await ctrl.rpc('capabilities')).result).toEqual(caps);
    const queries = launches(log).filter(e => e.query).length;
    expect(queries).toBe(1);
    const other = bridge({ stub: ['--stub-launch-log', log], home, env: { MAC_SESSION_KIND: 'control' } });
    await other.rpc('initialize', control);
    const valid = start({ model: { id: 'claude-sonnet-5.5' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } });
    expect((await other.rpc('validate', { start: valid })).result).toEqual({ ok: true, violations: [], warnings: [] });
    expect((await other.rpc('validate', { start: start({ model: { id: 'claude-fable-5.2' } }) })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect(launches(log).filter(e => e.query)).toHaveLength(queries);
    expect(readdirSync(join(home, '.mac-runner', 'copilot-catalog'))).toHaveLength(1);
  });

  it('with no catalog every model is unknown and nothing launches; a signed-out account has no catalog', async () => {
    const log = join(temp(), 'launch.log');
    const ctrl = bridge({ stub: ['--stub-launch-log', log, '--stub-auth', 'logged_out'], env: { MAC_SESSION_KIND: 'control' } });
    await ctrl.rpc('initialize', control);
    const caps = (await ctrl.rpc('capabilities')).result as { models: unknown[]; catalog: { note: string } };
    expect(caps.models).toEqual([]);
    expect(caps.catalog.note).toBe('models.list failed: Request models.list failed with message: Not authenticated. Please authenticate first.');
    const run = bridge({ stub: ['--stub-launch-log', log, '--stub-catalog', 'none'] });
    await run.rpc('initialize', init);
    expect((await run.rpc('run.start', runStart('ok_simple'))).error).toMatchObject({ code: -32005, data: { violations: [{ rule: 'MODEL_UNKNOWN' }] } });
    expect(launches(log).filter(e => e.argv)).toHaveLength(0);
    expect(run.events).toHaveLength(0);
  });

  it('RC-34: a server query that does not answer is cut at its budget, inside the method limit, sweeping its descendant tree', async () => {
    const orphanLog = join(temp(), 'probe-orphans.log');
    const ctrl = bridge({ stub: ['--stub-server-delay', '60000', '--stub-server-orphan', orphanLog], env: { MAC_SESSION_KIND: 'control' } });
    await ctrl.rpc('initialize', control);
    const t0 = Date.now();
    ctrl.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'probe', params: { level: 'auth' } })}\n`);
    await until(() => ctrl.rawLines.some(l => l.startsWith('{"jsonrpc":"2.0","id":77')), 15_000);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const probe = (JSON.parse(ctrl.rawLines.find(l => l.startsWith('{"jsonrpc":"2.0","id":77'))!) as { result: Record<string, unknown> }).result;
    expect(probe).toMatchObject({ status: 'failed', billable: false, components: [{ id: 'auth', status: 'unknown', error: { code: 'runner_internal', native: { excerpt: expect.stringContaining('timed out') } } }] });
    const orphans = readFileSync(orphanLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { pid: number; parent: number; detached: boolean });
    expect(orphans.map(o => o.detached)).toEqual([false, true]);
    for (const pid of [...new Set(orphans.flatMap(o => [o.parent, o.pid]))]) {
      const info = processInfo(pid);
      expect(!info || info.state === 'Z').toBe(true);
    }
    await until(() => !readdirSync('/proc').some(p => /^\d+$/.test(p) && (processInfo(Number(p))?.parent === ctrl.child.pid)), 3_000);
    ctrl.closeStdin();
    expect((await ctrl.waitForExit()).code).toBe(0);
    expect(ctrl.isGroupAlive()).toBe(false);
  }, 20_000);

  it('RC-10: probe auth asks the SDK server for the signed-in account, never billable; other levels are refused', async () => {
    const ok = bridge({ env: { MAC_SESSION_KIND: 'control' } });
    await ok.rpc('initialize', control);
    expect((await ok.rpc('probe', { level: 'auth' })).result).toMatchObject({ level: 'auth', status: 'ok', billable: false, observed: null,
      components: [{ id: 'auth', status: 'ok', detail: 'signed in (gh-cli)', error: null }] });
    expect((await ok.rpc('probe', { level: 'minimal' })).error).toMatchObject({ code: -32005, data: { violations: [{ rule: 'PROBE_LEVEL_UNSUPPORTED' }] } });
    const out = bridge({ stub: ['--stub-auth', 'logged_out'], env: { MAC_SESSION_KIND: 'control' } });
    await out.rpc('initialize', control);
    expect((await out.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed', billable: false,
      components: [{ id: 'auth', status: 'failed', error: { code: 'auth_failed', category: 'auth', scope: 'account', evidence: { classified_by: 'structured' } } }] });
    const garbled = bridge({ stub: ['--stub-auth', 'garbled'], env: { MAC_SESSION_KIND: 'control' } });
    await garbled.rpc('initialize', control);
    expect((await garbled.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed',
      components: [{ id: 'auth', status: 'unknown', error: { code: 'runner_internal', evidence: { classified_by: 'exit_code' } } }] });
    expect(ok.events).toHaveLength(0);
  });

  it('RC-28: run.cancel kills a native that ignores SIGTERM inside the grace period, exits 0 on its own, and leaves the group empty', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_ignored'));
    await s.waitForEvent(e => e.type === 'tool.call');
    expect((await s.rpc('run.input', { input_id: 'x', text: 'y' })).error?.code).toBe(-32004);
    const t0 = Date.now();
    expect((await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 })).result).toEqual({ accepted: true });
    const fin = await finished(s);
    expect((await s.waitForExit()).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // Killed before it wrote its usage file: the receipt is unknown, not zero.
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, native_exit: { code: null, signal: 'SIGKILL' }, usage: { input_tokens: null, completeness: 'unknown' } });
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
  });

  it('RC-27/RC-36: SIGTERM to the bridge is the same cancellation; copilot aborts, writes its usage file and exits 143, the run is cancelled', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    s.kill('SIGTERM');
    expect((await s.waitForExit()).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled', error: null, native_exit: { code: 143, signal: null }, usage: { input_tokens: 13376, completeness: 'partial' } });
  });

  it('RC-30: stdin EOF mid-run cancels the native and exits within the grace period', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_ignored'));
    await s.waitForEvent(e => e.type === 'tool.call');
    s.closeStdin();
    expect((await s.waitForExit(12_000)).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled' });
  }, 20_000);

  it('RC-29: grandchildren the native leaves behind, in-group or setsid-detached, are gone when the bridge exits', async () => {
    const log = join(temp(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log] });
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('orphan_attempt'));
    expect((await finished(s)).outcome).toBe('completed');
    s.closeStdin();
    await s.waitForExit();
    const orphans = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { orphan?: number; detached?: boolean }).filter(e => e.orphan);
    expect(orphans.map(o => o.detached)).toEqual([false, true]);
    await until(() => orphans.every(o => { const p = processInfo(o.orphan!); return !p || p.state === 'Z'; }), 2_000);
    expect(s.isGroupAlive()).toBe(false);
  });

  it('RC-41: with MAC_RAW_FD=3 the native stdout and stderr bytes go to fd 3 only; stdout carries protocol lines only', async () => {
    const d = temp(), home = temp();
    const diagnostic = 'warning: rc41 diagnostic\n';
    const canary = 'gho_RC41CANARY0123456789abcdefghijklmnopq';
    const child = spawn(process.execPath, [BRIDGE, '--copilot-bin', '/nonexistent/copilot'], { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH!, MAC_CONFORMANCE: '1', MAC_RAW_FD: '3', MAC_ACCOUNT_HOME: home, MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB), GH_TOKEN: canary } });
    const rawBytes: Buffer[] = [], out: string[] = [];
    let stderr = '';
    (child.stdio[3] as NodeJS.ReadableStream).on('data', (c: Buffer) => rawBytes.push(c));
    child.stderr!.on('data', (c: Buffer) => { stderr += c.toString(); });
    createInterface({ input: child.stdout! }).on('line', l => out.push(l));
    const exit = new Promise<number | null>(r => child.once('exit', code => r(code)));
    const scenario = { fixture: 'ok_tools', steps: [{ op: 'stderr', text: diagnostic }, { op: 'replay' }] };
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init })}\n`);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'run.start', params: runStart(scenario, { workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } }) })}\n`);
    await until(() => out.some(l => l.includes('"run.finished"')));
    child.stdin!.end();
    expect(await exit).toBe(0);
    const fin = (JSON.parse(out.find(l => l.includes('"run.finished"'))!) as { params: { data: Finished } }).params.data;
    const native = readFileSync(join(fixtures, 'ok_tools', 'native.stdout'), 'utf8').split('<session-id>').join(fin.native_session_id!).split('<cwd>').join(d)
      .split('<copilot-home>').join(join(home, '.copilot')).split('<cache>').join(join(home, '.cache', 'copilot')).split('<home>').join(home);
    const raw = Buffer.concat(rawBytes).toString('utf8');
    expect(raw).toContain(diagnostic);
    expect(raw.replace(diagnostic, '')).toBe(native);
    for (const line of out) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe('2.0');
    expect(out.join('\n')).not.toContain('rc41');
    expect(stderr).toBe('');
    for (const text of [raw, out.join('\n'), stderr]) expect(text).not.toContain(canary);
  });

  it('bridge flags are strict: an unknown flag or a bad tier exits 64 before serving', async () => {
    for (const args of [['--bogus'], ['--tier', 'auto'], ['--tier', 'auto=huge']]) {
      const s = bridge({ args });
      expect((await s.waitForExit()).code).toBe(64);
      expect(s.getStderr()).toContain('not_implemented');
    }
  });

  it('RC-03: a control session refuses every run.* method with -32601 and never launches the native', async () => {
    const log = join(temp(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' } });
    await s.rpc('initialize', control);
    for (const [method, params] of [['run.start', runStart('ok_simple')], ['run.input', { input_id: 'x', text: 'y' }], ['run.complete', {}],
      ['run.cancel', { reason: 'supervisor', grace_s: 1 }]] as const) expect((await s.rpc(method, params)).error?.code).toBe(-32601);
    expect(s.events).toHaveLength(0);
    expect(launches(log).filter(e => e.argv)).toHaveLength(0);
  });

  it('without MAC_CONFORMANCE=1 the override is ignored: a missing native binary has no version and no catalog', async () => {
    const s = bridge({ conformance: false, env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB) } });
    expect((await s.rpc('initialize', init)).result?.runner).toMatchObject({ id: 'copilot', native_version: null });
    expect((await s.rpc('run.start', runStart(undefined))).error?.code).toBe(-32005);
    expect(s.events).toHaveLength(0);
  });

  it('spawn failure is a runner_internal failure before work; crash before output is runner_crash; oversized output is truncated', async () => {
    const d = temp();
    const gone = bridge();
    await gone.rpc('initialize', init);
    await gone.rpc('run.start', runStart(undefined, { workspace: { cwd: join(d, 'removed'), read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } }));
    expect(await finished(gone)).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal', native: { excerpt: expect.stringContaining('ENOENT') } } });
    frames(gone);
    const crash = bridge({ stub: ['--stub-crash', '42'] });
    await crash.rpc('initialize', init);
    await crash.rpc('run.start', runStart('ok_simple'));
    expect(await finished(crash)).toMatchObject({ outcome: 'failed', error: { code: 'runner_crash' }, native_exit: { code: 42, signal: null }, work_started: false });
    frames(crash);
    const large = bridge();
    await large.rpc('initialize', init);
    await large.rpc('run.start', runStart('large_output'));
    expect((await finished(large)).outcome).toBe('completed');
    frames(large);
    expect(large.events.find(e => e.type === 'message' && e.data.truncated)).toBeDefined();
    expect(large.events.find(e => e.type === 'tool.call')!.data).toMatchObject({ input: null, input_truncated: true });
    expect(String(large.events.find(e => e.type === 'tool.result')!.data.output_excerpt).length).toBeLessThanOrEqual(16_384);
  });

  it('RC-08/09: validate before capabilities refuses all models; native version or tier change invalidates old snapshots', async () => {
    const home = temp();
    const fresh = bridge({ home, env: { MAC_SESSION_KIND: 'control' } });
    await fresh.rpc('initialize', control);
    expect((await fresh.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({
      ok: false, violations: [{ rule: 'MODEL_UNKNOWN', message: expect.stringContaining('capabilities has not been queried') }] });

    const ctrl = bridge({ home, env: { MAC_SESSION_KIND: 'control' } });
    await ctrl.rpc('initialize', control);
    await ctrl.rpc('capabilities');
    expect((await ctrl.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: true });

    const upgraded = bridge({ home, stub: ['--stub-version', '1.0.118'], env: { MAC_SESSION_KIND: 'control' } });
    await upgraded.rpc('initialize', control);
    expect((await upgraded.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });

    const retiered = bridge({ home, args: ['--tier', 'auto=low'], env: { MAC_SESSION_KIND: 'control' } });
    await retiered.rpc('initialize', control);
    expect((await retiered.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
  });

  it('RC-34: slow capabilities query is cut at its 25 s budget inside the 30 s method limit with its descendant tree swept', async () => {
    const orphanLog = join(temp(), 'caps-orphans.log');
    const ctrl = bridge({ stub: ['--stub-server-delay', '60000', '--stub-server-orphan', orphanLog], env: { MAC_SESSION_KIND: 'control' } });
    await ctrl.rpc('initialize', control);
    const t0 = Date.now();
    ctrl.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 88, method: 'capabilities', params: {} })}\n`);
    await until(() => ctrl.rawLines.some(l => l.startsWith('{"jsonrpc":"2.0","id":88')), 30_000);
    expect(Date.now() - t0).toBeLessThan(29_000);
    const caps = (JSON.parse(ctrl.rawLines.find(l => l.startsWith('{"jsonrpc":"2.0","id":88'))!) as { result: Record<string, any> }).result;
    expect(caps.models).toEqual([]);
    expect(caps.catalog.note).toContain('timed out');
    const orphans = readFileSync(orphanLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { pid: number; parent: number; detached: boolean });
    expect(orphans.map(o => o.detached)).toEqual([false, true]);
    for (const pid of [...new Set(orphans.flatMap(o => [o.parent, o.pid]))]) {
      const info = processInfo(pid);
      expect(!info || info.state === 'Z').toBe(true);
    }
    await until(() => !readdirSync('/proc').some(p => /^\d+$/.test(p) && (processInfo(Number(p))?.parent === ctrl.child.pid)), 3_000);
    ctrl.closeStdin();
    expect((await ctrl.waitForExit()).code).toBe(0);
    expect(ctrl.isGroupAlive()).toBe(false);
  }, 35_000);

  it('A1 model policy integration: catalog tiers and uncontrolled auto effort enforce admission bounds and check effective divergence', () => {
    const base = testPolicy();
    base.classes[0] = { ...base.classes[0]!, task_class: 'mechanical', tier: { floor: 'low', ceiling: 'mid' }, effort: { floor: 'low', ceiling: 'medium' },
      runners: { copilot: { uncontrolled_effort: 'allow' } } };
    const policy = loadModelPolicy(base, ['copilot']);
    const paidCaps = capabilities({}, '1.0.117', paid) as { models: { id: string; tier: string; aliases: string[]; efforts: { effort: string }[] }[] };
    const modelById = Object.fromEntries(paidCaps.models.map(m => [m.id, m]));
    const place = (id: string, effort: string) => ({
      placement: 'primary', runner: 'copilot', account: 'copilot-a', model: id, reasoning_effort: effort,
      tiers: [modelById[id]!.tier], controlled: [modelById[id]!.efforts.some(e => e.effort !== 'default')], path: 'model',
    });

    // High-tier opus is rejected for mechanical (floor: low, ceiling: mid).
    const opusDenied = evaluateModelPolicy({ policy, taskClass: 'mechanical', placements: [place('claude-opus-5.5', 'high')],
      override: undefined, previous: null, origin: null, decide: false, by: 'u', operation: 'create', now: 1_000 });
    expect(opusDenied.violations.map(v => v.rule)).toContain('MODEL_POLICY_TIER_ABOVE_CEILING');

    // Controlled low-tier gpt-6-luna at low effort is admitted; uncontrolled auto is allowed via runner override.
    const lunaAdmitted = evaluateModelPolicy({ policy, taskClass: 'mechanical', placements: [place('gpt-6-luna', 'low')],
      override: undefined, previous: null, origin: null, decide: false, by: 'u', operation: 'create', now: 1_000 });
    expect(lunaAdmitted.violations).toEqual([]);
    const autoAdmitted = evaluateModelPolicy({ policy, taskClass: 'mechanical', placements: [place('auto', 'default')],
      override: undefined, previous: null, origin: null, decide: false, by: 'u', operation: 'create', now: 1_000 });
    expect(autoAdmitted.violations).toEqual([]);

    // Runtime checkEffective: auto (mid) routing to gpt-6-luna (low) in paid catalog is within low..mid -> divergent; in auto-only catalog -> out_of_policy (uncatalogued).
    const rule = effectiveRule(policy, 'mechanical', 'copilot');
    const fin = translate(nativeLines('ok_simple'), { usage: usageOf('ok_simple') }).fin;
    const paidEff = checkEffective({ context: { decisionId: 'd1', placement: 'primary', model: 'auto', tier: 'mid', effort: 'default', controlled: false, rule,
      catalog: paidCaps.models.map(m => ({ id: m.id, tier: m.tier, aliases: m.aliases })), modelReporting: 'per_event', effortReporting: 'session' },
      previous: null, segment: 1, reported: { model: fin.model, reasoning_effort: fin.reasoning_effort }, ended: true, retryWithoutReports: false, now: 2_000 });
    expect(paidEff.model).toMatchObject({ effective: 'gpt-6-luna', tier: 'low', check: 'divergent' });

    const autoOnlyCaps = capabilities({}, '1.0.117', account) as { models: { id: string; tier: string; aliases: string[] }[] };
    const autoEff = checkEffective({ context: { decisionId: 'd2', placement: 'primary', model: 'auto', tier: 'mid', effort: 'default', controlled: false, rule,
      catalog: autoOnlyCaps.models.map(m => ({ id: m.id, tier: m.tier, aliases: m.aliases })), modelReporting: 'per_event', effortReporting: 'session' },
      previous: null, segment: 1, reported: { model: fin.model, reasoning_effort: fin.reasoning_effort }, ended: true, retryWithoutReports: false, now: 2_000 });
    expect(autoEff.model).toMatchObject({ effective: 'gpt-6-luna', tier: null, check: 'out_of_policy', reason: 'uncatalogued' });
  });

  it('COP-01 probe: fast normal-exit probe and capabilities queries sweep both in-group and setsid descendants across 10 runs', async () => {
    const leaked: { method: string; run: number; pid: number; detached: boolean }[] = [];
    const spawnPids: number[] = [];
    try {
      for (let run = 0; run < 5; run++) {
        for (const method of ['probe', 'capabilities'] as const) {
          const orphanLog = join(temp(), `${method}-${run}-orphans.log`);
          const ctrl = bridge({ stub: ['--stub-server-delay', '0', '--stub-server-orphan', orphanLog], env: { MAC_SESSION_KIND: 'control' } });
          await ctrl.rpc('initialize', control);
          const reply = await ctrl.rpc(method, method === 'probe' ? { level: 'auth' } : {});
          if (method === 'probe') expect(reply.result).toMatchObject({ status: 'ok', billable: false });
          else expect((reply.result as { models: unknown[] }).models.length).toBeGreaterThan(0);
          const orphans = readFileSync(orphanLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { pid: number; parent: number; detached: boolean });
          expect(orphans.map(o => o.detached)).toEqual([false, true]);
          for (const o of orphans) {
            spawnPids.push(o.parent, o.pid);
            const info = processInfo(o.pid);
            if (info && info.state !== 'Z') leaked.push({ method, run, pid: o.pid, detached: o.detached });
          }
          ctrl.closeStdin();
          expect((await ctrl.waitForExit()).code).toBe(0);
          expect(ctrl.isGroupAlive()).toBe(false);
        }
      }
      expect(leaked).toEqual([]);
    } finally {
      for (const pid of new Set(spawnPids)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  }, 30_000);

  it('COP-02 probe: bridge process counts error, cancelled and rejected model calls in steps', async () => {
    for (const outcome of ['success', 'error', 'cancelled', 'rejected'] as const) {
      const lines = nativeLines('ok_simple').map(l => {
        const e = JSON.parse(l) as Record<string, unknown> & { data?: Record<string, unknown> };
        if (e.type === 'model.call_finished') e.data = { ...e.data, outcome };
        if (e.type === 'result') e.exitCode = outcome === 'success' ? 0 : 1;
        return JSON.stringify(e);
      });
      const s = bridge();
      await s.rpc('initialize', init);
      expect((await s.rpc('run.start', runStart({ fixture: 'ok_simple', steps: lines.map(line => ({ op: 'emit', line })) }))).result?.accepted).toBe(true);
      const fin = await finished(s);
      s.closeStdin();
      expect((await s.waitForExit()).code).toBe(0);
      expect(fin.steps).toBe(1);
      expect(fin.usage.steps).toBe(1);
      expect(fin.usage.input_tokens).toBe(13361);
    }
  });

  it('COP-03 probe: bridge process resolves checkpoint effort by effective model regardless of JSON key order', async () => {
    for (const order of ['A,B', 'B,A'] as const) {
      const lines = nativeLines('ok_simple').map(l => {
        const e = JSON.parse(l) as { type: string; data?: { promptCacheBreakState?: { conversation: string; models: Record<string, Record<string, unknown>> }[] } };
        if (e.type === 'session.usage_checkpoint') {
          const mainState = e.data!.promptCacheBreakState!.find(c => c.conversation === 'main')!;
          const base = mainState.models['gpt-6-luna']!;
          const a = { ...base, reasoning_effort: 'low' }, b = { ...base, reasoning_effort: 'high' };
          mainState.models = order === 'A,B' ? { 'gpt-6-luna': a, 'claude-sonnet-5.5': b } : { 'claude-sonnet-5.5': b, 'gpt-6-luna': a };
        }
        return JSON.stringify(e);
      });
      const s = bridge({ stub: ['--stub-catalog', 'paid'] });
      await s.rpc('initialize', init);
      const p = runStart({ fixture: 'ok_simple', steps: lines.map(line => ({ op: 'emit', line })) },
        { model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'low' } });
      expect((await s.rpc('run.start', p)).result?.accepted).toBe(true);
      const fin = await finished(s);
      s.closeStdin();
      expect((await s.waitForExit()).code).toBe(0);
      expect(fin.model).toMatchObject({ effective: 'gpt-6-luna', effective_source: 'native_reported' });
      expect(fin.reasoning_effort).toEqual({
        requested: 'low', requested_native: 'low', effective_native: 'low', effective: 'low', effective_source: 'native_reported',
      });
    }
  });

  it('COP-04 probe: bridge process marks resume completeness unknown when credits reset or lack baseline', async () => {
    const base = { input_tokens: 13361, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 13358,
      extra: { reasoning_tokens: 0, nano_aiu: 999_999_999, premium_requests: 1, ai_credits_status: 'complete' } };
    const s1 = bridge();
    await s1.rpc('initialize', init);
    expect((await s1.rpc('run.start', runStart('resume_turn2', { segment: 2, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'r2', text: 'continue' }, usage_baseline: base } }))).result?.accepted).toBe(true);
    const fin1 = await finished(s1);
    s1.closeStdin();
    expect((await s1.waitForExit()).code).toBe(0);
    expect(fin1.usage).toMatchObject({ input_tokens: 13412, output_tokens: 17, cache_read_tokens: 13358, cache_write_tokens: 51, completeness: 'unknown',
      extra: { reasoning_tokens: 8, nano_aiu: null, premium_requests: 1, ai_credits_status: 'complete', usage_reset: ['nano_aiu'] } });

    const s2 = bridge();
    await s2.rpc('initialize', init);
    const missingBase = { input_tokens: 13361, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 13358,
      extra: { reasoning_tokens: 0, premium_requests: 1, ai_credits_status: 'complete' } };
    expect((await s2.rpc('run.start', runStart('resume_turn2', { segment: 2, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'r2', text: 'continue' }, usage_baseline: missingBase } }))).result?.accepted).toBe(true);
    const fin2 = await finished(s2);
    s2.closeStdin();
    expect((await s2.waitForExit()).code).toBe(0);
    expect(fin2.usage).toMatchObject({ input_tokens: 13412, output_tokens: 17, completeness: 'unknown',
      extra: { reasoning_tokens: 8, nano_aiu: null, premium_requests: 1, ai_credits_status: 'complete' } });
    expect((fin2.usage.extra as Record<string, unknown>).usage_reset).toBeUndefined();
  });
});

// Real CLI, real account, billable (two minimal turns on `auto` to keep credits minimal). Opt in with
// MAC_COPILOT_LIVE=1; MAC_COPILOT_BIN is optional. The account home is a temporary directory whose
// .copilot / .config/gh / .cache/copilot symlink to the real ones so catalog snapshots never land in real HOME.
const liveBin = process.env.MAC_COPILOT_BIN ?? (spawnSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).stdout.trim() || 'copilot');
describe.skipIf(process.env.MAC_COPILOT_LIVE !== '1')('Copilot bridge live smoke (RC-44/45/46/48, manual)', () => {
  it('drives the real copilot CLI through an interactive tool turn into MAC_ARTIFACTS_DIR and one resumed turn', async () => {
    const home = temp(), work = temp(), artifacts = temp(), scratch = temp();
    const realHome = process.env.HOME ?? homedir();
    if (existsSync(join(realHome, '.copilot'))) symlinkSync(join(realHome, '.copilot'), join(home, '.copilot'));
    if (existsSync(join(realHome, '.config', 'gh'))) {
      mkdirSync(join(home, '.config'), { recursive: true });
      symlinkSync(join(realHome, '.config', 'gh'), join(home, '.config', 'gh'));
    }
    if (existsSync(join(realHome, '.cache', 'copilot'))) {
      mkdirSync(join(home, '.cache'), { recursive: true });
      symlinkSync(join(realHome, '.cache', 'copilot'), join(home, '.cache', 'copilot'));
    }
    const env = { MAC_CONFORMANCE: '0', MAC_ACCOUNT_HOME: home };
    const ctrl = createProcessSession(process.execPath, [BRIDGE, '--copilot-bin', liveBin], { ...env, MAC_SESSION_KIND: 'control' });
    sessions.push(ctrl);
    const hello = await ctrl.rpc('initialize', { ...control, conformance: false });
    expect((hello.result!.runner as { native_version: string | null }).native_version).toMatch(/^\d+\.\d+\.\d+/);
    expect((await ctrl.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'ok', billable: false });
    ctrl.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'capabilities', params: {} })}\n`);
    await until(() => ctrl.rawLines.some(l => l.startsWith('{"jsonrpc":"2.0","id":99')), 30_000);
    const caps = (JSON.parse(ctrl.rawLines.find(l => l.startsWith('{"jsonrpc":"2.0","id":99'))!) as { result: { models: { id: string; efforts: { effort: string; native: string | null }[] }[] } }).result;
    const model = caps.models.find(m => m.id === 'auto') ?? caps.models[0]!;
    const effort = model.efforts.find(e => e.effort === 'low') ?? model.efforts[0]!;
    const base = start({ model: { id: model.id }, reasoning_effort: effort, interaction: 'interactive',
      workspace: { cwd: work, read_only: false, artifacts_dir: artifacts, scratch_dir: scratch, readonly_paths: [] } });
    const turn = async (s: StartParams) => {
      const r = createProcessSession(process.execPath, [BRIDGE, '--copilot-bin', liveBin], { ...env, MAC_SESSION_KIND: 'run' });
      sessions.push(r);
      await r.rpc('initialize', { ...init, conformance: false });
      expect((await r.rpc('run.start', s)).result?.accepted).toBe(true);
      const fin = await finished(r, 180_000);
      r.closeStdin();
      expect((await r.waitForExit(15_000)).code).toBe(0);
      frames(r);
      return { r, fin };
    };
    const first = await turn({ ...base, prompt: { text: 'Use bash to run: echo smoke > "$MAC_ARTIFACTS_DIR/smoke.txt" — then reply with the single word: done', format: 'markdown' } });
    expect(first.fin).toMatchObject({ outcome: 'awaiting_input', error: null, work_started: true });
    expect(first.r.events.some(e => e.type === 'tool.call' && e.data.kind === 'shell')).toBe(true);
    expect(readFileSync(join(artifacts, 'smoke.txt'), 'utf8').trim()).toBe('smoke');
    expect(first.fin.usage).toMatchObject({ completeness: 'exact', basis: { native_scope: 'session', cache_in_input: true, source: 'usage-output-file' } });
    expect(typeof (first.fin.usage.extra as Record<string, unknown>).nano_aiu).toBe('number');
    const second = await turn({ ...base, segment: 2, prompt: { text: 'unused', format: 'markdown' },
      resume: { token: first.fin.resume_token!, input: { input_id: 'live-2', text: 'Reply with the single word: resumed' }, usage_baseline: first.fin.usage.native_cumulative } });
    expect(second.fin).toMatchObject({ outcome: 'awaiting_input', resume_token: first.fin.resume_token, usage: { completeness: 'exact' } });
    expect(String(second.fin.final_message).toLowerCase()).toContain('resumed');
    const cum1 = first.fin.usage.native_cumulative as Record<string, number>, cum2 = second.fin.usage.native_cumulative as Record<string, number>;
    expect(second.fin.usage.input_tokens).toBe(cum2.input_tokens! - cum1.input_tokens!);
    console.log('COPILOT_LIVE_SMOKE_USAGE', JSON.stringify({ turn1_extra: first.fin.usage.extra, turn2_extra: second.fin.usage.extra,
      turn1_model: first.fin.model.effective, turn2_model: second.fin.model.effective }));
  }, 400_000);
});
