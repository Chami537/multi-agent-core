import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams, Usage } from '../../dist/core/types.js';
import { capabilities, checkStart, classify, families, nativeArgs, nativeEnv, nativeInput, parseCatalog, parseEffortReport, readSnapshot, RpcError, settings, Translator, writeSnapshot,
  type BridgeOptions, type Catalog, type NativeExit } from '../../dist/runners/antigravity-map.js';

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
    expect(fin.usage).toEqual({ input_tokens: 6777, output_tokens: 223, cache_read_tokens: 27007, cache_write_tokens: null, extra: { thinking_tokens: 109 }, completeness: 'exact',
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
