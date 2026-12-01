import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams, Usage } from '../../dist/core/types.js';
import { binding, capabilities, checkStart, classify, families, nativeArgs, nativeEnv, nativeInput, parseCatalog, parseEffortReport, readSnapshot, readSnapshots, RpcError, settings, snapshotDir, Translator, writeSnapshot,
  type BridgeOptions, type Catalog, type NativeExit } from '../../dist/runners/antigravity-map.js';
import { processInfo } from '../../dist/host/process.js';
import { createProcessSession, type RunnerSession } from '../conformance/adapter.js';
import { until } from '../helpers/runtime.js';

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

  it('the snapshot written by capabilities is what validate reads; a failed refresh keeps the last good one; another native version or tier registration has none', () => {
    const home = temp();
    const env = { MAC_ACCOUNT_HOME: home }, bound = binding('1.5.20', options);
    expect(readSnapshot(env, bound)).toBeNull();
    writeSnapshot(env, account, bound);
    expect(readdirSync(snapshotDir(env))).toHaveLength(1);
    expect(readSnapshot(env, bound)).toEqual(account);
    writeSnapshot(env, { ok: false, models: [], fetched_at: null, note: 'agy models failed' }, bound);
    expect(readSnapshot(env, bound)).toEqual(account);
    expect(readSnapshot(env, binding('1.5.21', options))).toBeNull();
    expect(readSnapshot(env, binding(null, options))).toBeNull();
    expect(readSnapshot(env, binding('1.5.20', { ...options, tiers: { 'solo-model': 'low' } }))).toBeNull();
    expect(binding('1', { ...options, tiers: { b: 'low', a: 'mid' } })).toEqual(binding('1', { ...options, tiers: { a: 'mid', b: 'low' } }));
    writeFileSync(join(snapshotDir(env), readdirSync(snapshotDir(env))[0]!), '{not json');
    expect(readSnapshot(env, bound)).toBeNull();
  });

  it('every distinct catalog stays a generation of its own, newest first; the same catalog read again is one generation', () => {
    const env = { MAC_ACCOUNT_HOME: temp() }, bound = binding('1.5.20', options);
    const narrower: Catalog = { ...account, models: [], fetched_at: '2026-12-01T07:00:00.000Z' };
    writeSnapshot(env, account, bound);
    writeSnapshot(env, narrower, bound);
    expect(readSnapshots(env, bound)).toEqual([narrower, account]);
    const again = { ...account, fetched_at: '2026-12-01T08:00:00.000Z' };
    writeSnapshot(env, again, bound);
    expect(readSnapshots(env, bound)).toEqual([again, narrower]);
    expect(readdirSync(snapshotDir(env))).toHaveLength(2);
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

function nativeLines(fixture: string, vars: Record<string, string> = {}): string[] {
  const all = { '<session-id>': SID, '<cwd>': '/work', ...vars };
  return readFileSync(join(fixtures, fixture, 'native.stdout'), 'utf8').split('\n').filter(Boolean)
    .map(line => Object.entries(all).reduce((text, [k, v]) => text.split(k).join(v), line));
}
const stderrOf = (fixture: string) => readFileSync(join(fixtures, fixture, 'native.stderr'), 'utf8');
function translate(lines: string[], opts: { start?: StartParams; exit?: Partial<NativeExit> } = {}): { events: RunnerEvent[]; fin: Finished } {
  const events: RunnerEvent[] = [];
  let clock = 1_000;
  const s = opts.start ?? start();
  const t = new Translator({ start: s, nativeVersion: '1.5.20', now: () => (clock += 5) },
    (type, data) => events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type, data }));
  for (const line of lines) t.line(line);
  const fin = t.finish({ code: 0, signal: null, cancelled: false, spawnError: null, stderr: '', ...opts.exit }, s.interaction === 'interactive');
  events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type: 'run.finished', data: fin as unknown as Record<string, unknown> });
  return { events, fin };
}
const types = (events: RunnerEvent[]) => events.map(e => e.type);
const unreported = { model: { requested: 'gemini-4-hydrogen', effective: null, effective_source: 'unknown', auxiliary: [], evidence: null },
  reasoning_effort: { requested: 'low', requested_native: 'low', effective_native: null, effective: null, effective_source: 'unknown' } };
const resumeStart = (baseline: Record<string, unknown> | null) => start({ segment: 2, interaction: 'interactive',
  resume: { token: SID, input: { input_id: 'm-2', text: 'Append world' }, usage_baseline: baseline } });
const segmentBasis = { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: 'step_update.usage' };
const sessionBasis = { native_scope: 'session', aggregation: 'cumulative', cache_in_input: false, source: 'result.usage' };
// ok_tools' result.usage, as segment 1 reported it in native_cumulative.
const turn1Cumulative = { input_tokens: 19000, output_tokens: 441, cache_read_tokens: 33252, cache_write_tokens: null, extra: { thinking_tokens: 242 } };

describe('Antigravity bridge mapping: native recordings (agy 1.5.20)', () => {
  it('ok_simple: init opens the session; text deltas form one message; each model call streams usage; init.model is not evidence', () => {
    const { events, fin } = translate(nativeLines('ok_simple'), { start: start({ reasoning_effort: { effort: 'low', native: 'low' } }) });
    expect(types(events)).toEqual(['session.started', 'message', 'usage', 'turn.completed', 'run.finished']);
    expect(events[0]!.data).toEqual({ native_session_id: SID, native_version: '1.5.20', ...unreported });
    expect(events[1]!.data).toEqual({ role: 'assistant', text: 'pong\n', truncated: false, final: false });
    expect(events[2]!.data).toEqual({ input_tokens: 9955, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: null, extra: { thinking_tokens: 0 }, completeness: 'partial',
      native_cost_usd: null, steps: 1, turns: 0, basis: segmentBasis, native_cumulative: null });
    expect(events[3]!.data).toEqual({ turn: 1, stop_reason: 'end_turn' });
    expect(fin).toMatchObject({ outcome: 'completed', error: null, work_started: true, final_message: 'pong\n', steps: 1, turns: 1, resume_token: null,
      native_session_id: SID, native_exit: { code: 0, signal: null }, ...unreported });
    const cumulative = { input_tokens: 9955, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: null, extra: { thinking_tokens: 0 } };
    expect(fin.usage).toEqual({ ...cumulative, completeness: 'exact', native_cost_usd: null, steps: 1, turns: 1, native_cumulative: cumulative, basis: sessionBasis });
  });

  it('ok_tools: tool steps pair into tool.call/tool.result with the exit code agy prints; the receipt equals the streamed sum', () => {
    const { events, fin } = translate(nativeLines('ok_tools'));
    expect(types(events)).toEqual(['session.started', 'usage', 'tool.call', 'tool.result', 'usage', 'tool.call', 'tool.result', 'usage', 'tool.call', 'tool.result',
      'usage', 'tool.call', 'tool.result', 'message', 'usage', 'turn.completed', 'run.finished']);
    const calls = events.filter(e => e.type === 'tool.call').map(e => e.data);
    expect(calls).toEqual([
      { call_id: 'step_2', tool: 'run_command', kind: 'shell', summary: 'cat does-not-exist.txt', input: { CommandLine: 'cat does-not-exist.txt' } },
      { call_id: 'step_4', tool: 'run_command', kind: 'shell', summary: 'echo tool-ok', input: { CommandLine: 'echo tool-ok' } },
      { call_id: 'step_6', tool: 'write_file', kind: 'write', summary: '/work/note.txt', input: { Path: '/work/note.txt' } },
      { call_id: 'step_8', tool: 'read_file', kind: 'read', summary: '/work/note.txt', input: { Path: '/work/note.txt' } }]);
    const results = events.filter(e => e.type === 'tool.result').map(e => e.data);
    expect(results[0]).toEqual({ call_id: 'step_2', status: 'error', summary: null, exit_code: 1, duration_ms: 108,
      output_excerpt: 'Created At: 2026-12-01T14:06:18+08:00\nCompleted At: 2026-12-01T14:06:18+08:00\nCommand exited with code 1.\n\nCommand output:\ncat: does-not-exist.txt: No such file or directory\r\n' });
    expect(results.slice(1).map(r => [r.status, r.exit_code, r.output_excerpt === null])).toEqual([['ok', 0, false], ['ok', null, true], ['ok', null, false]]);
    const streamed = events.filter(e => e.type === 'usage').map(e => e.data as unknown as Usage);
    expect(streamed.map(u => [u.steps, u.input_tokens])).toEqual([[1, 10031], [2, 12354], [3, 14564], [4, 16793], [5, 19000]]);
    expect(fin).toMatchObject({ outcome: 'completed', steps: 5, turns: 1, final_message: 'All four steps completed, and [note.txt](file:///work/note.txt) contains `hello`.\n' });
    expect(fin.usage).toMatchObject({ ...turn1Cumulative, completeness: 'exact', steps: 5, basis: sessionBasis });
    expect(fin.usage.input_tokens).toBe(streamed.at(-1)!.input_tokens);
  });

  it('resume_turn2: the receipt is the whole conversation; the segment is cumulative minus the baseline, never negative, never guessed', () => {
    const lines = nativeLines('resume_turn2');
    const { events, fin } = translate(lines, { start: resumeStart(turn1Cumulative) });
    expect(types(events).slice(0, 3)).toEqual(['session.started', 'usage', 'tool.call']);
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, steps: 3, turns: 1 });
    // §11.1 rule 4 to the letter: cache_write_tokens is null on both sides, so the receipt is unknown though the other three subtract.
    expect(fin.usage).toEqual({ input_tokens: 6777, output_tokens: 223, cache_read_tokens: 27007, cache_write_tokens: null, extra: { thinking_tokens: 109 }, completeness: 'unknown',
      native_cost_usd: null, steps: 3, turns: 1, basis: sessionBasis,
      native_cumulative: { input_tokens: 25777, output_tokens: 664, cache_read_tokens: 60259, cache_write_tokens: null, extra: { thinking_tokens: 351 } } });
    // The segment's own model calls add up to the same numbers.
    expect(events.filter(e => e.type === 'usage').at(-1)!.data).toMatchObject({ input_tokens: 6777, output_tokens: 223, cache_read_tokens: 27007, steps: 3 });

    const missing = translate(lines, { start: resumeStart(null) }).fin.usage;
    expect(missing).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, completeness: 'unknown' });
    expect(missing.native_cumulative).toMatchObject({ input_tokens: 25777 });
    const reset = translate(lines, { start: resumeStart({ ...turn1Cumulative, input_tokens: 999_999 }) }).fin.usage;
    expect(reset).toMatchObject({ input_tokens: null, output_tokens: 223, completeness: 'unknown', extra: { usage_reset: ['input_tokens'] } });
    const partialBaseline = translate(lines, { start: resumeStart({ input_tokens: 19000 }) }).fin.usage;
    expect(partialBaseline).toMatchObject({ input_tokens: 6777, output_tokens: null, completeness: 'unknown' });
    const other = translate(nativeLines('resume_turn2', { '<session-id>': '0f000000-0000-4000-8000-000000000000' }), { start: resumeStart(turn1Cumulative) }).fin;
    expect(other.usage).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, completeness: 'unknown' });
    expect(other).toMatchObject({ native_session_id: '0f000000-0000-4000-8000-000000000000', resume_token: '0f000000-0000-4000-8000-000000000000' });
  });

  it('auth_failed: a result with no session is classified from its text before any work; its zero usage is the native saying no call was made', () => {
    const { events, fin } = translate(nativeLines('auth_failed'), { exit: { code: 1, stderr: stderrOf('auth_failed') } });
    expect(types(events)).toEqual(['session.started', 'run.finished']);
    expect(events[0]!.data).toMatchObject({ native_session_id: null });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, final_message: null, steps: 0, turns: 0, native_session_id: null, native_exit: { code: 1, signal: null } });
    expect(fin.error).toMatchObject({ code: 'auth_failed', category: 'auth', scope: 'account', retryable: true, message: 'authentication failed or timed out',
      native: { code: null, status: null, excerpt: 'authentication failed or timed out' }, evidence: { classified_by: 'text_pattern', attribution: null } });
    expect(fin.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: null, completeness: 'exact',
      basis: { native_scope: 'segment', source: 'result.usage' }, native_cumulative: null });
  });

  it('model_unavailable: agy rejects an unknown model locally, before a session exists', () => {
    const { fin } = translate(nativeLines('model_unavailable'), { start: start({ model: { id: 'gemini-9-nonexistent' }, reasoning_effort: { effort: 'default', native: null } }), exit: { code: 1 } });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, model: { requested: 'gemini-9-nonexistent', effective: null } });
    expect(fin.error).toMatchObject({ code: 'model_unavailable', category: 'request', scope: 'account', retryable: false, evidence: { classified_by: 'text_pattern' },
      native: { excerpt: expect.stringContaining('model gemini-9-nonexistent is not recognized as a known model') } });
  });

  it('cancel_midtool: agy reports the interruption with the usage so far, which stays partial', () => {
    const { events, fin } = translate(nativeLines('cancel_midtool'), { exit: { code: 1, cancelled: true, stderr: stderrOf('cancel_midtool') } });
    expect(types(events)).toEqual(['session.started', 'usage', 'tool.call', 'turn.completed', 'run.finished']);
    expect(events[3]!.data).toEqual({ turn: 1, stop_reason: 'other' });
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, steps: 1, turns: 1, native_exit: { code: 1, signal: null } });
    expect(fin.usage).toMatchObject({ input_tokens: 9966, output_tokens: 149, cache_read_tokens: 0, completeness: 'partial', basis: sessionBasis });
  });
});

describe('Antigravity bridge mapping: stream edge cases', () => {
  const okTools = nativeLines('ok_tools');
  it('a DONE repeated for the same step is counted once; a native killed before its result keeps the streamed sum as a partial receipt', () => {
    const withRepeat = [...okTools.slice(0, 3), okTools[2]!, ...okTools.slice(3, 6)];
    const { events, fin } = translate(withRepeat, { exit: { code: null, signal: 'SIGKILL', cancelled: true } });
    expect(events.filter(e => e.type === 'usage')).toHaveLength(2);
    expect(fin).toMatchObject({ outcome: 'cancelled', steps: 2, turns: 0 });
    expect(fin.usage).toMatchObject({ input_tokens: 12354, output_tokens: 231, cache_read_tokens: 7982, completeness: 'partial', basis: segmentBasis, native_cumulative: null });
  });

  it('RC-37: from session.started the last snapshot is repeated on a timer while no model call ends; empty before the first call, nothing after finish', async () => {
    const events: RunnerEvent[] = [];
    const t = new Translator({ start: start(), nativeVersion: '1.5.20', usageEveryMs: 40 }, (type, data) => events.push({ seq: events.length + 1, ts: '', type, data }));
    const lines = nativeLines('ok_simple');
    lines.slice(0, 3).forEach(l => t.line(l));
    await until(() => events.filter(e => e.type === 'usage').length >= 2, 2_000);
    expect(events[0]!.type).toBe('session.started');
    // No model call has ended: no count is invented, the snapshot says so.
    const empty = events.filter(e => e.type === 'usage').map(e => e.data);
    for (const u of empty) expect(u).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, steps: null, turns: null, completeness: 'unknown', basis: { source: null } });
    const before = events.length;
    t.line(lines[3]!);
    await until(() => events.slice(before).filter(e => e.type === 'usage').length >= 3, 2_000);
    const usages = events.slice(before).filter(e => e.type === 'usage').map(e => e.data);
    expect(usages[0]).toMatchObject({ input_tokens: 9955, completeness: 'partial' });
    for (const u of usages) expect(u).toEqual(usages[0]);
    lines.slice(4).forEach(l => t.line(l));
    t.finish({ code: 0, signal: null, cancelled: false, spawnError: null, stderr: '' }, false);
    const count = events.length;
    await new Promise(r => setTimeout(r, 150));
    expect(events).toHaveLength(count);
  });

  it('unknown events, step types and non-JSON lines become native.unknown once each, and the run carries on', () => {
    const lines = [okTools[0]!, '{"event":"heartbeat","n":1}', 'plain text', okTools[1]!,
      '{"event":"step_update","step_update":{"conversation_id":"x","step_index":3,"state":"ACTIVE","step_type":"browser_subagent"}}',
      '{"event":"step_update","step_update":{"conversation_id":"x","step_index":3,"state":"DONE","step_type":"browser_subagent"}}', ...nativeLines('ok_simple').slice(2)];
    const { events, fin } = translate(lines);
    expect(events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['heartbeat', 'non_json', 'step/browser_subagent']);
    expect(fin.outcome).toBe('completed');
  });

  it('a native that exits without a result is a crash; one that never starts is runner_internal', () => {
    const crash = translate(okTools.slice(0, 5), { exit: { code: 2, stderr: 'panic: boom\n' } }).fin;
    expect(crash).toMatchObject({ outcome: 'failed', work_started: true, error: { code: 'runner_crash', native: { code: '2', excerpt: 'panic: boom' }, evidence: { classified_by: 'exit_code' } } });
    expect(crash.usage).toMatchObject({ input_tokens: 10031, completeness: 'partial', basis: segmentBasis });
    // §13.4: the first assistant text is work, though its step never reached DONE.
    const afterText = translate(nativeLines('ok_simple').slice(0, 3), { exit: { code: 42 } }).fin;
    expect(afterText).toMatchObject({ outcome: 'failed', work_started: true, error: { code: 'runner_crash' }, steps: 0 });
    expect(translate(nativeLines('ok_simple').slice(0, 2), { exit: { code: 42 } }).fin.work_started).toBe(false);
    const blank = nativeLines('ok_simple')[2]!.replace('"text_delta":"pong"', '"text_delta":"\\n"');
    expect(translate([...nativeLines('ok_simple').slice(0, 2), blank], { exit: { code: 42 } }).fin.work_started).toBe(false);
    const never = translate([], { exit: { code: null, spawnError: 'spawn agy ENOENT' } }).fin;
    expect(never).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal', message: 'cannot start native tool: spawn agy ENOENT' } });
    expect(never.usage).toMatchObject({ input_tokens: null, completeness: 'unknown' });
  });

  it('a successful result with a non-zero exit still completes; interactive turns await input with the conversation id', () => {
    const { fin } = translate(nativeLines('ok_simple'), { start: start({ interaction: 'interactive' }), exit: { code: 1 } });
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, error: null });
  });
});

describe('Antigravity bridge mapping: error classification (synthetic texts; agy wraps Google API errors as STATUS (code N): message)', () => {
  const at = Date.parse('2026-12-01T06:00:00Z');
  it('maps canonical status names and HTTP codes, then text, and never guesses a reset time', () => {
    const c = (text: string, stderr = '') => classify(text, stderr, at);
    expect(c('FAILED_PRECONDITION (code 400): User location is not supported for the API use.')).toMatchObject({ code: 'region_restricted', retryable: false,
      native: { code: 'FAILED_PRECONDITION', status: 400 }, evidence: { classified_by: 'text_pattern' } });
    expect(c('RESOURCE_EXHAUSTED (code 429): You have exhausted your quota on this model.')).toMatchObject({ code: 'quota_exhausted', resets_at: null,
      native: { code: 'RESOURCE_EXHAUSTED', status: 429 }, evidence: { classified_by: 'text_pattern', resets_at_from: null } });
    expect(c('RESOURCE_EXHAUSTED (code 429): Quota exceeded; resets at 2026-12-08T05:59:17Z')).toMatchObject({ code: 'quota_exhausted', resets_at: '2026-12-08T05:59:17.000Z',
      evidence: { resets_at_from: 'text' } });
    for (const bad of ['2026-99-99T05:59:17Z', '2026-02-30T05:59:17Z', '2026-12-08T25:59:17Z']) {
      expect(c(`RESOURCE_EXHAUSTED (code 429): Quota exceeded; resets at ${bad}`)).toMatchObject({ code: 'quota_exhausted', resets_at: null,
        message: `Quota exceeded; resets at ${bad}`, evidence: { resets_at_from: null } });
    }
    expect(c('RESOURCE_EXHAUSTED (code 429): Quota exceeded; resets at 2028-02-29T05:59:17+08:00')).toMatchObject({ resets_at: '2028-02-28T21:59:17.000Z' });
    expect(c('RESOURCE_EXHAUSTED (code 429): You have exhausted your quota on this model. Quota resets in 3h.')).toMatchObject({ resets_at: '2026-12-01T09:00:00.000Z',
      evidence: { resets_at_from: 'relative' } });
    expect(c('RESOURCE_EXHAUSTED (code 429): Too many requests, retry after 30s')).toMatchObject({ code: 'rate_limited', retry_after_s: 30, evidence: { classified_by: 'structured' } });
    expect(c('UNAVAILABLE (code 503): The model is overloaded. Please try again later.')).toMatchObject({ code: 'upstream_unavailable', category: 'upstream',
      evidence: { classified_by: 'structured', attribution: 'upstream' } });
    expect(c('INTERNAL (code 500): Internal error encountered.')).toMatchObject({ code: 'upstream_unavailable', evidence: { classified_by: 'http_status' } });
    expect(c('UNAUTHENTICATED (code 401): Request had invalid authentication credentials.')).toMatchObject({ code: 'auth_failed', evidence: { classified_by: 'structured' } });
    expect(c('PERMISSION_DENIED (code 403): The caller does not have permission')).toMatchObject({ code: 'auth_failed', evidence: { classified_by: 'http_status' } });
    expect(c('INVALID_ARGUMENT (code 400): The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).')).toMatchObject({ code: 'context_overflow' });
    expect(c('INVALID_ARGUMENT (code 400): Request contains an invalid argument.')).toMatchObject({ code: 'invalid_request', evidence: { classified_by: 'structured' } });
    expect(c('NOT_FOUND (code 404): models/gemini-x is not found')).toMatchObject({ code: 'model_unavailable', evidence: { classified_by: 'structured' } });
    expect(c('invalid model selection (--model "gemini-4-hydrogen" --effort "max"): gemini-4-hydrogen has no "max" effort (available: low, medium, high, xhigh)'))
      .toMatchObject({ code: 'invalid_request', evidence: { classified_by: 'text_pattern' } });
    expect(c("Your organization's prepaid balance is insufficient.")).toMatchObject({ code: 'quota_exhausted', evidence: { classified_by: 'text_pattern' } });
    expect(c('error', "Error: authentication required. Run 'agy' to log in, then retry.\n")).toMatchObject({ code: 'auth_failed', native: { excerpt: 'error' } });
    expect(c('something odd')).toMatchObject({ code: 'runner_internal', evidence: { classified_by: 'exit_code' } });
  });
});

const BRIDGE = resolve('dist/runners/antigravity.js');
const STUB = [process.execPath, resolve('tests/conformance/antigravity-native-stub.mjs')];
const sessions: RunnerSession[] = [];
afterEach(async () => { for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); } });
// Every bridge gets its own account home unless a test shares one: the catalog snapshot lives there.
function bridge(opts: { stub?: string[]; env?: Record<string, string>; args?: string[]; conformance?: boolean; home?: string } = {}): RunnerSession {
  const env: Record<string, string> = { MAC_SESSION_KIND: 'run', MAC_ACCOUNT_HOME: opts.home ?? temp(),
    ...(opts.conformance === false ? { MAC_CONFORMANCE: '0' } : { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, ...(opts.stub ?? [])]) }), ...opts.env };
  const s = createProcessSession(process.execPath, [BRIDGE, '--mac-runner', '--agy-bin', '/nonexistent/agy', ...(opts.args ?? [])], env);
  sessions.push(s); return s;
}
const init = { protocol_versions: ['0.2'], host: { name: 'agy-tests', version: '0', instance_id: 't' }, session_kind: 'run', conformance: true };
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
  ['resume_turn2', { segment: 2, interaction: 'interactive', resume: { token: SID, input: { input_id: 'm-2', text: 'Append world' }, usage_baseline: turn1Cumulative } }],
  ['cancel_midtool', {}],
];

describe('Antigravity bridge process over the native stub', () => {
  it.each(goldens)('RC-13 golden replay (native_recording): %s', async (name, overrides) => {
    const s = bridge();
    await s.rpc('initialize', init);
    expect((await s.rpc('run.start', runStart(name, overrides))).result?.accepted).toBe(true);
    if (name === 'cancel_midtool') { await s.waitForEvent(e => e.type === 'tool.call'); await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 }); }
    await finished(s);
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    frames(s);
    const expected = readFileSync(join(fixtures, name, 'expected.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as RunnerEvent);
    expect(s.events.map(e => e.type)).toEqual(expected.map(e => e.type));
    expect(s.events.map((e, i) => normalize(e, expected[i]))).toEqual(trimmed(expected));
  });

  // Synthetic faults (evidence: synthetic) through the real bridge process: the replayed native lines must reach
  // the same terminal error as the Translator gives them, framed like any other run.
  const synthetic: [string, Record<string, unknown>][] = [
    ['quota_exhausted', { outcome: 'failed', work_started: false, error: { code: 'quota_exhausted', resets_at: null } }],
    ['rate_limited', { outcome: 'failed', work_started: false, error: { code: 'rate_limited', retry_after_s: null } }],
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
    const t = translate(nativeLines(name, { '<session-id>': fin.native_session_id ?? SID }), { exit: { code: (fin.native_exit as { code: number }).code } });
    expect(s.events.map(e => e.type)).toEqual(t.events.map(e => e.type));
    if (name === 'unknown_event') expect(s.events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['heartbeat', 'step/planner_response', 'non_json']);
  });

  // RC-37 (review probe usage_30s_cadence): one model call, then 31.5 s with no native output before the result.
  it('RC-37: a native silent for over 30 s after a model call still gets a usage snapshot inside every 30 s', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 4 }, { op: 'sleep', ms: 31_500 }, { op: 'replay', from: 4 }, { op: 'exit', code: 0 }] }));
    expect(await finished(s, 40_000)).toMatchObject({ outcome: 'completed' });
    frames(s);
    const at = s.events.map((e, i) => [e.type, s.eventTimes[i]!] as const).filter(([type]) => type === 'usage' || type === 'run.finished').map(([, t]) => t);
    expect(at.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeLessThan(30_000);
    const usages = s.events.filter(e => e.type === 'usage').map(e => e.data);
    for (const u of usages) expect(u).toEqual(usages[0]);
  }, 45_000);

  // RC-37 (residual probe AGY-F03_before_first_call_DONE): session.started, then 31.5 s with no native output before
  // the first model call ends; the first usage used to come 31.7 s after session.started.
  it('RC-37: a native silent for over 30 s before its first model call ends still gets a usage snapshot inside every 30 s from session.started', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 3 }, { op: 'sleep', ms: 31_500 }, { op: 'replay', from: 3 }, { op: 'exit', code: 0 }] }));
    expect(await finished(s, 40_000)).toMatchObject({ outcome: 'completed' });
    frames(s);
    const at = s.events.map((e, i) => [e.type, s.eventTimes[i]!] as const).filter(([type]) => ['session.started', 'usage', 'run.finished'].includes(type)).map(([, t]) => t);
    expect(s.events[0]!.type).toBe('session.started');
    expect(at.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeLessThan(30_000);
    const usages = s.events.filter(e => e.type === 'usage').map(e => e.data as unknown as Usage);
    expect(usages[0]).toMatchObject({ input_tokens: null, completeness: 'unknown' });
    expect(usages.at(-1)).toMatchObject({ input_tokens: 9955, completeness: 'partial' });
  }, 45_000);

  it('a quota error whose reset date is not a real date still ends the run, keeping the text and no reset time (review probe invalid_reset_timestamp)', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    const error = 'RESOURCE_EXHAUSTED (code 429): Quota exceeded; resets at 2026-99-99T05:59:17Z';
    await s.rpc('run.start', runStart({ fixture: 'quota_exhausted', steps: [{ op: 'emit', line: { event: 'result', result: { status: 'ERROR', conversation_id: '', error } } }, { op: 'exit', code: 1 }] }));
    expect(await finished(s)).toMatchObject({ outcome: 'failed', error: { code: 'quota_exhausted', resets_at: null, native: { excerpt: error } } });
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    frames(s);
    expect(s.getStderr()).not.toContain('RangeError');
  });

  it('native argv, stream-json prompt on stdin, cwd and env as seen by the native; the conversation id is learned, not invented', async () => {
    const log = join(temp(), 'launch.log'), home = temp();
    const s = bridge({ stub: ['--stub-launch-log', log], home, env: { GEMINI_API_KEY: 'k', AGY_LLM_GATEWAY_URL: 'http://gw' } });
    await s.rpc('initialize', init);
    const params = runStart('ok_simple', { prompt: { text: '/model is not a command here', format: 'markdown' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } });
    expect((await s.rpc('run.start', params)).result).toEqual({ accepted: true, native_session_id: null });
    const fin = await finished(s);
    const entries = launches(log), runs = entries.filter(e => e.argv);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.argv).toEqual(nativeArgs({ ...params, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } }));
    expect(runs[0]!.prompt).toBe('/model is not a command here');
    expect(runs[0]!.cwd).toBe(params.workspace.cwd);
    expect(runs[0]!.home).toBe(home);
    expect(runs[0]!.env).toEqual(expect.arrayContaining(['HOME', 'MAC_RUN_ID', 'MAC_ARTIFACTS_DIR', 'TMPDIR', 'MAC_CONFORMANCE_SCENARIO', 'PATH', 'AGY_CLI_DISABLE_AUTO_UPDATE']));
    for (const hidden of ['MAC_CONFORMANCE', 'MAC_CONFORMANCE_NATIVE_CMD', 'MAC_SESSION_KIND', 'MAC_ACCOUNT_HOME', 'GEMINI_API_KEY', 'AGY_LLM_GATEWAY_URL']) expect(runs[0]!.env).not.toContain(hidden);
    // With no snapshot yet, run.start asked the native for the catalog itself, from `/`, as the account.
    expect(entries.filter(e => e.query).map(e => [e.query, e.cwd, e.home])).toEqual([[['models'], '/', home], [['--model', 'gemini-4-hydrogen', '--output-format', 'json', '-p', '/effort'], '/', home]]);
    expect(fin.native_session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.events[0]!.data.native_session_id).toBe(fin.native_session_id);
    expect(fin).toMatchObject({ outcome: 'completed', reasoning_effort: { requested: 'xhigh', requested_native: 'xhigh', effective: null } });
  });

  it('resume segment: --conversation <id>, the input text as the message, and awaiting_input with the same token', async () => {
    const log = join(temp(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log] });
    await s.rpc('initialize', init);
    const accepted = await s.rpc('run.start', runStart(undefined, { segment: 2, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'msg-7', text: 'second turn' }, usage_baseline: turn1Cumulative } }));
    expect(accepted.result).toEqual({ accepted: true, native_session_id: SID });
    const fin = await finished(s);
    const run = launches(log).find(e => e.argv)!;
    expect(run.argv!.slice(-2)).toEqual(['--conversation', SID]);
    expect(run.prompt).toBe('second turn');
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, usage: { input_tokens: 6777, cache_write_tokens: null, completeness: 'unknown', basis: { native_scope: 'session' } } });
  });

  it('capabilities query the catalog once and leave a snapshot; validate reads only the snapshot and never queries the native', async () => {
    const home = temp(), log = join(temp(), 'launch.log');
    const ctrl = bridge({ home, stub: ['--stub-launch-log', log, '--stub-catalog', 'extra'], env: { MAC_SESSION_KIND: 'control' }, args: ['--tier', 'gemini-5-oxygen=mid'] });
    await ctrl.rpc('initialize', control);
    const caps = (await ctrl.rpc('capabilities')).result as Record<string, any>;
    expect(caps.models.map((m: { id: string; default_effort: string }) => [m.id, m.default_effort])).toEqual([['gemini-4-hydrogen', 'high'], ['gemini-5-oxygen', 'default']]);
    expect(caps.catalog).toMatchObject({ source: 'native_query', fetched_at: expect.any(String), note: 'native default effort unknown: gemini-5-oxygen' });
    expect((await ctrl.rpc('capabilities')).result).toEqual(caps);
    expect(launches(log).filter(e => e.query?.[0] === 'models')).toHaveLength(1);
    const before = launches(log).length;
    const other = bridge({ home, stub: ['--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' }, args: ['--tier', 'gemini-5-oxygen=mid'] });
    await other.rpc('initialize', control);
    const t0 = Date.now();
    expect((await other.rpc('validate', { start: runStart('ok_simple', { model: { id: 'gemini-5-oxygen' }, reasoning_effort: { effort: 'low', native: 'low' } }) })).result)
      .toEqual({ ok: true, violations: [], warnings: [] });
    expect((await other.rpc('validate', { start: runStart('ok_simple', { model: { id: 'gemini-9' } }) })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(launches(log)).toHaveLength(before);
    // A home that never saw capabilities: validate refuses every model, saying why, and still queries nothing.
    const fresh = bridge({ stub: ['--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' } });
    await fresh.rpc('initialize', control);
    expect((await fresh.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: false,
      violations: [{ rule: 'MODEL_UNKNOWN', message: expect.stringContaining('capabilities has not been queried') }] });
    expect(launches(log)).toHaveLength(before);
  });

  // RC-08/09 (review probe snapshot_refresh_failure): another session's failed refresh used to overwrite the snapshot,
  // so a control session still validated what a new run session then refused with -32005.
  it('RC-08/09: validate and run.start judge against the same snapshot; a failed refresh does not replace it', async () => {
    const home = temp(), d = temp();
    const s = runStart('ok_simple', { workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } });
    const open = async (kind: 'control' | 'run', stub: string[] = [], args: string[] = []) => {
      const b = bridge({ home, stub, args, env: { MAC_SESSION_KIND: kind } });
      await b.rpc('initialize', kind === 'control' ? control : init);
      return b;
    };
    const ctrl = await open('control');
    await ctrl.rpc('capabilities');
    expect((await ctrl.rpc('validate', { start: s })).result).toMatchObject({ ok: true });
    const failing = await open('control', ['--stub-catalog', 'none']);
    expect((await failing.rpc('capabilities')).result).toMatchObject({ models: [] });
    // The failing session keeps to what it declared (nothing); the others still see the good snapshot.
    expect((await failing.rpc('validate', { start: s })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN', message: expect.stringContaining('timed out') }] });
    expect((await ctrl.rpc('validate', { start: s })).result).toMatchObject({ ok: true });
    const run = await open('run', ['--stub-catalog', 'none']);
    expect((await run.rpc('run.start', s)).result).toMatchObject({ accepted: true });
    expect(await finished(run)).toMatchObject({ outcome: 'completed' });

    // A model the snapshot gained is still refused by a session that never declared it.
    const oxygen = runStart('ok_simple', { model: { id: 'gemini-5-oxygen' }, reasoning_effort: { effort: 'low', native: 'low' } });
    const wide = await open('control', ['--stub-catalog', 'extra'], ['--tier', 'gemini-5-oxygen=mid']);
    await wide.rpc('capabilities');
    expect((await ctrl.rpc('validate', { start: oxygen })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });

    // Another native version has no snapshot: validate refuses everything rather than trust a catalog of a different binary.
    const upgraded = await open('control', ['--stub-version', '1.5.21']);
    expect((await upgraded.rpc('validate', { start: s })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN', message: expect.stringContaining('native version') }] });
  });

  // RC-08/09 (residual probe AGY-F02_successful_refresh_between_validate_start): a successful refresh that drops a
  // model used to replace the snapshot, so run.start refused with -32005 what a control session had just validated.
  it('RC-08/09: a successful refresh that drops a model does not take back what validate accepted, in run.start or a repeated validate', async () => {
    const home = temp(), d = temp(), tier = ['--tier', 'gemini-5-oxygen=mid'];
    const open = async (kind: 'control' | 'run', stub: string[] = []) => {
      const b = bridge({ home, stub, args: tier, env: { MAC_SESSION_KIND: kind } });
      await b.rpc('initialize', kind === 'control' ? control : init);
      return b;
    };
    const oxygen = runStart('ok_simple', { model: { id: 'gemini-5-oxygen' }, reasoning_effort: { effort: 'low', native: 'low' },
      workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } });
    const a = await open('control', ['--stub-catalog', 'extra']);
    await a.rpc('capabilities');
    expect((await a.rpc('validate', { start: oxygen })).result).toEqual({ ok: true, violations: [], warnings: [] });
    const b = await open('control');
    expect(((await b.rpc('capabilities')).result as { models: { id: string }[] }).models.map(m => m.id)).toEqual(['gemini-4-hydrogen']);
    // B declared the narrower catalog and judges by it; A keeps the generation it declared.
    expect((await b.rpc('validate', { start: oxygen })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect((await a.rpc('validate', { start: oxygen })).result).toEqual({ ok: true, violations: [], warnings: [] });
    const c = await open('run', ['--stub-catalog', 'extra']);
    expect((await c.rpc('run.start', oxygen)).result).toMatchObject({ accepted: true });
    expect(await finished(c)).toMatchObject({ outcome: 'completed' });
    // A model no generation ever listed is still refused, citing the newest.
    expect((await (await open('run')).rpc('run.start', runStart('ok_simple', { model: { id: 'gemini-9' } }))).error).toMatchObject({ code: -32005,
      data: { violations: [{ rule: 'MODEL_UNKNOWN' }] } });
  });

  it('RC-08/09: validate before any capabilities judges by the newest generation', async () => {
    const home = temp();
    const caps = bridge({ home, stub: ['--stub-catalog', 'extra'], args: ['--tier', 'gemini-5-oxygen=mid'], env: { MAC_SESSION_KIND: 'control' } });
    await caps.rpc('initialize', control);
    await caps.rpc('capabilities');
    const fresh = bridge({ home, args: ['--tier', 'gemini-5-oxygen=mid'], env: { MAC_SESSION_KIND: 'control' } });
    await fresh.rpc('initialize', control);
    expect((await fresh.rpc('validate', { start: runStart('ok_simple', { model: { id: 'gemini-5-oxygen' }, reasoning_effort: { effort: 'low', native: 'low' } }) })).result)
      .toMatchObject({ ok: true });
  });

  it('with no catalog every model is unknown and nothing launches; a signed-out account skips the effort queries', async () => {
    const log = join(temp(), 'launch.log');
    const none = bridge({ stub: ['--stub-catalog', 'none', '--stub-launch-log', log] });
    await none.rpc('initialize', init);
    expect((await none.rpc('capabilities')).result).toMatchObject({ models: [], catalog: { source: 'native_query', fetched_at: null, note: expect.stringContaining('timed out waiting for available models') } });
    expect((await none.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect((await none.rpc('run.start', runStart('ok_simple'))).error?.code).toBe(-32005);
    expect(none.events).toHaveLength(0);
    expect(launches(log).filter(e => e.argv)).toHaveLength(0);
    const out = bridge({ stub: ['--stub-auth', 'logged_out', '--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' } });
    await out.rpc('initialize', control);
    expect((await out.rpc('capabilities')).result).toMatchObject({ models: [], catalog: { note: expect.stringContaining('Please sign in') } });
    expect(launches(log).filter(e => e.query?.includes('/effort'))).toHaveLength(0);
  });

  // RC-34 (review probe slow-catalog): models 14 s and each /effort 9 s used to answer capabilities after 32 s.
  it('RC-34: a slow catalog is cut at one budget for the whole method; a family whose /effort report does not fit keeps an unknown default', async () => {
    const ctrl = bridge({ stub: ['--stub-catalog', 'extra', '--stub-models-delay', '14000', '--stub-effort-delay', '9000'], env: { MAC_SESSION_KIND: 'control' },
      args: ['--tier', 'gemini-5-oxygen=mid'] });
    await ctrl.rpc('initialize', control);
    const t0 = Date.now();
    ctrl.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'capabilities', params: {} })}\n`);
    await until(() => ctrl.rawLines.some(l => l.startsWith('{"jsonrpc":"2.0","id":99')), 35_000);
    expect(Date.now() - t0).toBeLessThan(27_000);
    const caps = (JSON.parse(ctrl.rawLines.find(l => l.startsWith('{"jsonrpc":"2.0","id":99'))!) as { result: Record<string, any> }).result;
    expect(caps.models.map((m: { id: string; default_effort: string }) => [m.id, m.default_effort])).toEqual([['gemini-4-hydrogen', 'high'], ['gemini-5-oxygen', 'default']]);
    expect(caps.catalog.note).toBe('native default effort unknown: gemini-5-oxygen');
  }, 40_000);

  it('RC-10: probe auth is answered by `agy models`, never billable; other levels are refused', async () => {
    const ok = bridge({ env: { MAC_SESSION_KIND: 'control' } });
    await ok.rpc('initialize', control);
    expect((await ok.rpc('probe', { level: 'auth' })).result).toMatchObject({ level: 'auth', status: 'ok', billable: false, observed: null,
      components: [{ id: 'auth', status: 'ok', detail: 'agy models listed 4 models', error: null }] });
    expect((await ok.rpc('probe', { level: 'minimal' })).error).toMatchObject({ code: -32005, data: { violations: [{ rule: 'PROBE_LEVEL_UNSUPPORTED' }] } });
    const out = bridge({ stub: ['--stub-auth', 'logged_out'], env: { MAC_SESSION_KIND: 'control' } });
    await out.rpc('initialize', control);
    expect((await out.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed', billable: false,
      components: [{ id: 'auth', status: 'failed', error: { code: 'auth_failed', category: 'auth', scope: 'account', native: { excerpt: expect.stringContaining('Please sign in') }, evidence: { classified_by: 'text_pattern' } } }] });
    const garbled = bridge({ stub: ['--stub-auth', 'garbled'], env: { MAC_SESSION_KIND: 'control' } });
    await garbled.rpc('initialize', control);
    expect((await garbled.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed',
      components: [{ id: 'auth', status: 'unknown', error: { code: 'runner_internal', native: { code: '2' }, evidence: { classified_by: 'exit_code' } } }] });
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
    // Killed before its result line: the streamed sum of the finished model call is the partial receipt.
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, native_exit: { code: null, signal: 'SIGKILL' },
      usage: { input_tokens: 10031, completeness: 'partial', basis: { native_scope: 'segment' } } });
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
  });

  it('RC-27/RC-36: SIGTERM to the bridge is the same cancellation; agy reports the interruption and exits 1, the run is still cancelled', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    s.kill('SIGTERM');
    expect((await s.waitForExit()).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled', error: null, native_exit: { code: 1, signal: null }, usage: { input_tokens: 9966, completeness: 'partial' } });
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
    const diagnostic = 'warning: ignoring unsupported stream input message event "rc41"\n';
    const canary = 'AIzaSyRC41CANARY0123456789abcdefghijklmn';
    const child = spawn(process.execPath, [BRIDGE, '--agy-bin', '/nonexistent/agy'], { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH!, MAC_CONFORMANCE: '1', MAC_RAW_FD: '3', MAC_ACCOUNT_HOME: home, MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB), GEMINI_API_KEY: canary } });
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
    const native = readFileSync(join(fixtures, 'ok_tools', 'native.stdout'), 'utf8').split('<session-id>').join(fin.native_session_id!).split('<cwd>').join(d);
    const raw = Buffer.concat(rawBytes).toString('utf8');
    expect(raw).toContain(diagnostic);
    expect(raw.replace(diagnostic, '')).toBe(native);
    for (const line of out) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe('2.0');
    expect(out.join('\n')).not.toContain('rc41');
    expect(stderr).toBe('');
    for (const text of [raw, out.join('\n'), stderr]) expect(text).not.toContain(canary);
  });

  it('bridge flags are strict: an unknown flag or a bad tier exits 64 before serving', async () => {
    for (const args of [['--bogus'], ['--tier', 'gemini-4-hydrogen'], ['--tier', 'gemini-4-hydrogen=huge']]) {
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
    expect((await s.rpc('initialize', init)).result?.runner).toMatchObject({ id: 'antigravity', native_version: null });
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
    // RC-24/25 (review probe ACTIVE_text_then_crash): assistant text, then a crash before its step's DONE.
    const midText = bridge();
    await midText.rpc('initialize', init);
    await midText.rpc('run.start', runStart({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 3 }, { op: 'exit', code: 42 }] }));
    expect(await finished(midText)).toMatchObject({ outcome: 'failed', error: { code: 'runner_crash' }, native_exit: { code: 42, signal: null }, work_started: true });
    frames(midText);
    const large = bridge();
    await large.rpc('initialize', init);
    await large.rpc('run.start', runStart('large_output'));
    expect((await finished(large)).outcome).toBe('completed');
    frames(large);
    expect(large.events.find(e => e.type === 'message')!.data.truncated).toBe(true);
    expect(large.events.find(e => e.type === 'tool.call')!.data).toMatchObject({ input: null, input_truncated: true });
    expect(String(large.events.find(e => e.type === 'tool.result')!.data.output_excerpt).length).toBeLessThanOrEqual(16_384);
  });
});

// Real CLI, real account, billable (two small turns at the lowest effort). Opt in with MAC_AGY_LIVE=1; MAC_AGY_BIN and
// MAC_AGY_LIVE_GEMINI (the account's .gemini directory, default ~/.gemini) are optional. The account home is a temporary
// directory whose .gemini links to the real one, so the catalog snapshot never lands in the real home.
const liveBin = process.env.MAC_AGY_BIN ?? (spawnSync('sh', ['-c', 'command -v agy'], { encoding: 'utf8' }).stdout.trim() || 'agy');
describe.skipIf(process.env.MAC_AGY_LIVE !== '1')('Antigravity bridge live smoke (RC-44/45/46/48, manual)', () => {
  it('drives the real agy CLI through an interactive turn with a tool call into MAC_ARTIFACTS_DIR and one resumed turn', async () => {
    const home = temp(), work = temp(), artifacts = temp();
    symlinkSync(process.env.MAC_AGY_LIVE_GEMINI ?? join(homedir(), '.gemini'), join(home, '.gemini'));
    const env = { MAC_CONFORMANCE: '0', MAC_ACCOUNT_HOME: home };
    const ctrl = createProcessSession(process.execPath, [BRIDGE, '--agy-bin', liveBin], { ...env, MAC_SESSION_KIND: 'control' });
    sessions.push(ctrl);
    const hello = await ctrl.rpc('initialize', { ...control, conformance: false });
    expect((hello.result!.runner as { native_version: string | null }).native_version).toMatch(/^\d+\.\d+\.\d+/);
    expect((await ctrl.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'ok', billable: false });
    // The real catalog is two remote queries (about 9 s): inside the 30 s capabilities limit, beyond the helper's 5 s rpc wait.
    ctrl.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'capabilities', params: {} })}\n`);
    await until(() => ctrl.rawLines.some(l => l.startsWith('{"jsonrpc":"2.0","id":99')), 30_000);
    const caps = (JSON.parse(ctrl.rawLines.find(l => l.startsWith('{"jsonrpc":"2.0","id":99'))!) as { result: { models: { id: string; efforts: { effort: string; native: string | null }[] }[] } }).result;
    const model = caps.models[0]!;
    const effort = model.efforts.find(e => e.effort === 'low') ?? model.efforts[0]!;
    const base = start({ model: { id: model.id }, reasoning_effort: effort, interaction: 'interactive',
      workspace: { cwd: work, read_only: false, artifacts_dir: artifacts, scratch_dir: work, readonly_paths: [] } });
    const turn = async (s: StartParams) => {
      const r = createProcessSession(process.execPath, [BRIDGE, '--agy-bin', liveBin], { ...env, MAC_SESSION_KIND: 'run' });
      sessions.push(r);
      await r.rpc('initialize', { ...init, conformance: false });
      expect((await r.rpc('run.start', s)).result?.accepted).toBe(true);
      const fin = await finished(r, 180_000);
      r.closeStdin();
      expect((await r.waitForExit(15_000)).code).toBe(0);
      frames(r);
      return { r, fin };
    };
    const first = await turn({ ...base, prompt: { text: 'Use your shell tool to run exactly: echo smoke > "$MAC_ARTIFACTS_DIR/smoke.txt" — then reply with the single word: done', format: 'markdown' } });
    expect(first.fin).toMatchObject({ outcome: 'awaiting_input', error: null, work_started: true, model: { effective: null } });
    expect(first.r.events.some(e => e.type === 'tool.call' && e.data.kind === 'shell')).toBe(true);
    expect(readFileSync(join(artifacts, 'smoke.txt'), 'utf8').trim()).toBe('smoke');
    expect(first.fin.usage).toMatchObject({ completeness: 'exact', basis: { native_scope: 'session', source: 'result.usage' } });
    const streamed = first.r.events.filter(e => e.type === 'usage').at(-1)!.data as unknown as Usage;
    expect(first.fin.usage.input_tokens).toBe(streamed.input_tokens);
    const second = await turn({ ...base, segment: 2, prompt: { text: 'unused', format: 'markdown' },
      resume: { token: first.fin.resume_token!, input: { input_id: 'live-2', text: 'Reply with the single word: resumed' }, usage_baseline: first.fin.usage.native_cumulative } });
    expect(second.fin).toMatchObject({ outcome: 'awaiting_input', resume_token: first.fin.resume_token, usage: { cache_write_tokens: null, completeness: 'unknown' } });
    expect(String(second.fin.final_message).toLowerCase()).toContain('resumed');
    const cum1 = first.fin.usage.native_cumulative as Record<string, number>, cum2 = second.fin.usage.native_cumulative as Record<string, number>;
    expect(second.fin.usage.input_tokens).toBe(cum2.input_tokens! - cum1.input_tokens!);
    expect(second.fin.usage.input_tokens).toBe((second.r.events.filter(e => e.type === 'usage').at(-1)!.data as unknown as Usage).input_tokens);
  }, 400_000);
});
