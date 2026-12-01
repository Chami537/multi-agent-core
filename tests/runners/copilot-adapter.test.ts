import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams } from '../../dist/core/types.js';
import { binding, capabilities, checkStart, classify, nativeArgs, nativeEnv, parseCatalog, readSnapshot, readSnapshots, RpcError, snapshotDir, Translator, usagePath, writeSnapshot,
  type BridgeOptions, type Catalog, type CatalogModel, type NativeExit, type SessionError } from '../../dist/runners/copilot-map.js';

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
    expect(partialBaseline).toMatchObject({ input_tokens: 13412, output_tokens: null, completeness: 'unknown' });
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
