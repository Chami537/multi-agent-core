import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams, Usage } from '../../dist/core/types.js';
import { processInfo } from '../../dist/host/process.js';
import { capabilities, checkStart, clip, nativeArgs, nativeEnv, RpcError, Translator, type BridgeOptions, type NativeExit } from '../../dist/runners/claude-map.js';
import { createProcessSession, type RunnerSession } from '../conformance/adapter.js';
import { until } from '../helpers/runtime.js';

const fixtures = resolve('tests/conformance/fixtures/claude');
const SID = '11111111-2222-4333-8444-555555555555';
const options: BridgeOptions = { claudeBin: 'claude', permissionMode: 'bypassPermissions', passEnv: [] };

function start(overrides: Partial<StartParams> = {}): StartParams {
  return { run_id: 'run-claude', segment: 1, prompt: { text: 'hello', format: 'markdown' }, model: { id: 'claude-haiku-5-5' },
    reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
    workspace: { cwd: '/work', read_only: false, artifacts_dir: '/run/artifacts', scratch_dir: '/run/scratch', readonly_paths: [] },
    limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null, raw_dir: null, conformance: null, ...overrides };
}
function nativeLines(fixture: string, vars: Record<string, string> = {}): string[] {
  const all = { '<session-id>': SID, '<cwd>': '/work', ...vars };
  return readFileSync(join(fixtures, fixture, 'native.stdout'), 'utf8').split('\n').filter(Boolean)
    .map(line => Object.entries(all).reduce((text, [k, v]) => text.split(k).join(v), line));
}
function translate(lines: string[], opts: { start?: StartParams; gateway?: boolean; exit?: Partial<NativeExit> } = {}): { events: RunnerEvent[]; fin: Finished } {
  const events: RunnerEvent[] = [];
  let clock = 1_000;
  const s = opts.start ?? start();
  const t = new Translator({ start: s, sessionId: s.resume?.token ?? SID, nativeVersion: '2.1.310 (Claude Code)', gateway: opts.gateway ?? false, now: () => (clock += 5) },
    (type, data) => events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type, data }));
  for (const line of lines) t.line(line);
  const fin = t.finish({ code: 0, signal: null, cancelled: false, spawnError: null, stderr: '', ...opts.exit }, s.interaction === 'interactive');
  events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type: 'run.finished', data: fin as unknown as Record<string, unknown> });
  return { events, fin };
}
const types = (events: RunnerEvent[]) => events.map(e => e.type);
const usages = (events: RunnerEvent[]) => events.filter(e => e.type === 'usage').map(e => e.data as unknown as Usage);
function assertMonotonic(events: RunnerEvent[], fin: Finished): void {
  const series = [...usages(events), fin.usage];
  for (let i = 1; i < series.length; i++) for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'steps'] as const) {
    if (series[i - 1]![k] !== null && series[i]![k] !== null) expect(series[i]![k]!).toBeGreaterThanOrEqual(series[i - 1]![k]!);
  }
}

describe('Claude bridge mapping: native recordings (Claude Code 2.1.310)', () => {
  it('ok_simple: one model call maps to started, model evidence, message, usage, and an exact receipt', () => {
    const { events, fin } = translate(nativeLines('ok_simple'));
    expect(types(events)).toEqual(['session.started', 'model.changed', 'message', 'usage', 'usage', 'turn.completed', 'run.finished']);
    // init.model is not evidence of the serving model (model_unavailable shows it echoes the request).
    expect(events[0]!.data).toMatchObject({ native_session_id: SID, native_version: '2.1.310', model: { requested: 'claude-haiku-5-5', effective: null, effective_source: 'unknown' } });
    expect(events[1]!.data.model).toMatchObject({ effective: 'claude-haiku-5-5', effective_source: 'native_reported', evidence: 'assistant_message' });
    expect(events[2]!.data).toEqual({ role: 'assistant', text: 'pong', truncated: false, final: false });
    expect(usages(events)[0]).toMatchObject({ input_tokens: 2, output_tokens: 4, cache_read_tokens: 0, cache_write_tokens: 17376, completeness: 'partial', native_cost_usd: null });
    expect(fin).toMatchObject({ outcome: 'completed', error: null, work_started: true, final_message: 'pong', steps: 1, turns: 1, resume_token: null, native_session_id: SID,
      model: { requested: 'claude-haiku-5-5', effective: 'claude-haiku-5-5', effective_source: 'native_reported', auxiliary: [] },
      reasoning_effort: { requested: 'default', requested_native: null, effective: null, effective_native: null, effective_source: 'unknown' } });
    expect(fin.usage).toEqual({ input_tokens: 2, output_tokens: 4, cache_read_tokens: 0, cache_write_tokens: 17376, extra: { thinking_tokens: 0, web_search_requests: 0 },
      completeness: 'exact', native_cost_usd: 0.0034774, steps: 1, turns: 1, native_cumulative: null,
      basis: { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: 'result.model_usage_since_last_result' } });
  });

  it('ok_tools: tool calls, a failing tool with its exit code, redacted thinking, and a receipt above the streamed snapshots', () => {
    const { events, fin } = translate(nativeLines('ok_tools'));
    expect(types(events).filter(t => t !== 'usage')).toEqual(['session.started', 'model.changed', 'reasoning', 'tool.call', 'tool.result', 'tool.call', 'tool.result',
      'message', 'turn.completed', 'run.finished']);
    expect(events.find(e => e.type === 'reasoning')!.data).toEqual({ text: null, summary: false, redacted: true, truncated: false });
    const [call1, call2] = events.filter(e => e.type === 'tool.call').map(e => e.data);
    expect(call1).toMatchObject({ tool: 'Bash', kind: 'shell', summary: 'cat does-not-exist.txt', input: { command: 'cat does-not-exist.txt' } });
    expect(call2).toMatchObject({ summary: 'echo tool-ok' });
    const [res1, res2] = events.filter(e => e.type === 'tool.result').map(e => e.data);
    expect(res1).toMatchObject({ call_id: call1!.call_id, status: 'error', exit_code: 1, output_excerpt: expect.stringContaining('No such file') });
    expect(res2).toMatchObject({ call_id: call2!.call_id, status: 'ok', exit_code: null, output_excerpt: 'tool-ok' });
    // Streamed per-message output counts are provisional (39 streamed vs 340 in the result).
    expect(usages(events).at(-2)).toMatchObject({ input_tokens: 6, output_tokens: 39, cache_read_tokens: 46152, cache_write_tokens: 6870, completeness: 'partial' });
    expect(fin.usage).toMatchObject({ input_tokens: 6, output_tokens: 340, cache_read_tokens: 46152, cache_write_tokens: 6870, native_cost_usd: 0.00200612,
      extra: { thinking_tokens: 136 }, completeness: 'exact', steps: 3, turns: 1 });
    expect(fin).toMatchObject({ outcome: 'completed', work_started: true, final_message: 'done', steps: 3 });
    assertMonotonic(events, fin);
  });

  it('resume_turn2: interactive turns end awaiting_input; usage and cost cover only this process, never the restored session totals', () => {
    const s = start({ segment: 2, interaction: 'interactive', resume: { token: SID, input: { input_id: 'm-2', text: 'Now reply with exactly the word: pong2' },
      usage_baseline: null } });
    const { fin } = translate(nativeLines('resume_turn2'), { start: s });
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, final_message: 'pong2', turns: 1 });
    expect(fin.usage).toMatchObject({ input_tokens: 2, output_tokens: 5, cache_read_tokens: 10991, cache_write_tokens: 6430, native_cost_usd: 0.00139861,
      completeness: 'exact', native_cumulative: null, basis: { native_scope: 'segment' } });
    const native = JSON.parse(nativeLines('resume_turn2').at(-1)!) as { total_cost_usd: number };
    expect(native.total_cost_usd).toBeGreaterThan(fin.usage.native_cost_usd!);
    const auto = translate(nativeLines('ok_simple'), { start: start({ interaction: 'interactive' }) });
    expect(auto.fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID });
  });

  it('auth_failed: synthetic API-error message is evidence, not work; classified structurally before any work', () => {
    const { events, fin } = translate(nativeLines('auth_failed'), { exit: { code: 1 } });
    expect(types(events)).not.toContain('message');
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, steps: 0, final_message: null, native_exit: { code: 1, signal: null },
      model: { effective: null, effective_source: 'unknown' } });
    expect(fin.error).toMatchObject({ code: 'auth_failed', category: 'auth', scope: 'account', retryable: true,
      native: { code: 'authentication_failed', excerpt: 'Not logged in · Please run /login' }, evidence: { classified_by: 'structured', attribution: null } });
    expect(fin.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, completeness: 'exact', native_cost_usd: 0 });
  });

  it('model_unavailable: init echoing the requested model never becomes the effective model', () => {
    const { fin } = translate(nativeLines('model_unavailable'), { start: start({ model: { id: 'claude-nonexistent-9-9' } }), exit: { code: 1 } });
    expect(fin.model).toMatchObject({ requested: 'claude-nonexistent-9-9', effective: null, effective_source: 'unknown' });
    expect(fin.error).toMatchObject({ code: 'model_unavailable', category: 'request', scope: 'account', retryable: false, native: { code: 'model_not_found', status: 404 } });
  });

  it('max_turns: error_max_turns maps to step_limit_reached and steps count model calls, not native num_turns', () => {
    const { events, fin } = translate(nativeLines('max_turns'), { exit: { code: 1 } });
    expect(JSON.parse(nativeLines('max_turns').at(-1)!).num_turns).toBe(2);
    expect(fin).toMatchObject({ outcome: 'failed', steps: 1, error: { code: 'step_limit_reached', category: 'limit', evidence: { classified_by: 'structured' } } });
    expect(events.find(e => e.type === 'turn.completed')!.data).toEqual({ turn: 1, stop_reason: 'max_steps' });
  });

  it('background_task: several results in one process are summed and the last one decides the outcome', () => {
    const { events, fin } = translate(nativeLines('background_task'));
    expect(events.filter(e => e.type === 'session.started')).toHaveLength(1);
    expect(events.filter(e => e.type === 'turn.completed').map(e => e.data.turn)).toEqual([1, 2]);
    expect(fin).toMatchObject({ outcome: 'completed', final_message: 'finished', turns: 2, steps: 3 });
    expect(fin.usage).toMatchObject({ input_tokens: 8, output_tokens: 139, completeness: 'exact' });
    expect(fin.usage.native_cost_usd).toBeCloseTo(0.00329484, 10);
    assertMonotonic(events, fin);
  });

  it('cancel_midtool: a cancelled segment keeps the streamed usage as a partial receipt', () => {
    const { fin } = translate(nativeLines('cancel_midtool'), { exit: { code: 143, cancelled: true } });
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, native_exit: { code: 143, signal: null } });
    expect(fin.usage).toMatchObject({ completeness: 'partial', native_cost_usd: null, steps: 1, turns: 0 });
    expect(fin.usage.input_tokens).not.toBeNull();
  });
});

describe('Claude bridge mapping: synthetic faults (mapping logic only, evidence: synthetic)', () => {
  const fail = (fixture: string, gateway = false) => translate(nativeLines(fixture), { gateway, exit: { code: 1 } });

  it('quota_exhausted: structured reset time from rate_limit_event, plus a limit.notice', () => {
    const { events, fin } = fail('quota_exhausted');
    expect(events.find(e => e.type === 'limit.notice')!.data).toMatchObject({ kind: 'quota', level: 'warning', resets_at: '2026-11-30T11:00:00.000Z' });
    expect(fin.error).toMatchObject({ code: 'quota_exhausted', category: 'quota', scope: 'account', retryable: true, resets_at: '2026-11-30T11:00:00.000Z',
      evidence: { classified_by: 'structured', resets_at_from: 'structured' } });
    expect(fin.work_started).toBe(false);
  });

  it('quota_local_time_only: a wall-clock time without a date never becomes resets_at', () => {
    const { fin } = fail('quota_local_time_only');
    expect(fin.error).toMatchObject({ code: 'quota_exhausted', resets_at: null, native: { excerpt: expect.stringContaining('6:18pm') },
      evidence: { classified_by: 'text_pattern', resets_at_from: null } });
  });

  it('rate_limited: native retries surface as non-fatal error events; the final error invents no wait time', () => {
    const { events, fin } = fail('rate_limited');
    const retry = events.find(e => e.type === 'error')!.data.error as Record<string, unknown>;
    expect(retry).toMatchObject({ code: 'rate_limited', retryable: true, retry_after_s: 30 });
    expect(fin.error).toMatchObject({ code: 'rate_limited', category: 'quota', retry_after_s: null, resets_at: null, native: { status: 429 } });
  });

  it('upstream_unavailable and the bare 502: attribution only when the evidence proves it', () => {
    expect(fail('upstream_unavailable').fin.error).toMatchObject({ code: 'upstream_unavailable', category: 'upstream', scope: 'runner', evidence: { attribution: 'upstream' } });
    expect(fail('service_unavailable_unattributed', true).fin.error).toMatchObject({ code: 'service_unavailable', category: 'service', evidence: { attribution: 'unknown' } });
    expect(fail('service_unavailable_unattributed', false).fin.error).toMatchObject({ code: 'upstream_unavailable', evidence: { attribution: 'upstream' } });
    for (const gateway of [true, false]) expect(fail('service_unavailable_unattributed', gateway).fin.error?.code).not.toBe('gateway_unavailable');
  });

  it('region_restricted: access category, not retryable, never auth', () => {
    expect(fail('region_restricted').fin.error).toMatchObject({ code: 'region_restricted', category: 'access', retryable: false, evidence: { classified_by: 'text_pattern' } });
  });

  it('model_unreported and model_switched: effective model only from native evidence', () => {
    const unreported = translate(nativeLines('model_unreported')).fin;
    expect(unreported.model).toMatchObject({ requested: 'claude-haiku-5-5', effective: null, effective_source: 'unknown', evidence: null });
    const { events, fin } = translate(nativeLines('model_switched', { '<switched-model>': 'claude-sonnet-5-5' }));
    const changed = events.filter(e => e.type === 'model.changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.data).toMatchObject({ model: { effective: 'claude-sonnet-5-5', effective_source: 'native_reported', evidence: 'system.model_fallback' },
      reasoning_effort: null, reason: expect.stringContaining('overloaded') });
    expect(fin.model).toMatchObject({ requested: 'claude-haiku-5-5', effective: 'claude-sonnet-5-5', effective_source: 'native_reported' });
  });

  it('unknown_event: unrecognised lines become native.unknown and the run still completes', () => {
    const { events, fin } = translate(nativeLines('unknown_event'));
    expect(events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['system/brand_new_subtype', 'non_json', 'mystery_event']);
    expect(fin.outcome).toBe('completed');
  });

  it('permission_prompt: a headless denial is a denied tool result, not a hang', () => {
    const { events, fin } = translate(nativeLines('permission_prompt'));
    expect(events.find(e => e.type === 'tool.result')!.data).toMatchObject({ status: 'denied' });
    expect(events.find(e => e.type === 'log')!.data).toMatchObject({ level: 'warn' });
    expect(fin.outcome).toBe('completed');
  });

  it('unrecognised failures are runner_internal and never claim structured evidence', () => {
    const head = nativeLines('ok_simple')[0]!;
    const result = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['something new went wrong'], ...extra });
    expect(translate([head, result()], { exit: { code: 1 } }).fin.error).toMatchObject({ code: 'runner_internal', category: 'runner',
      native: { code: 'error_during_execution', status: null, excerpt: 'something new went wrong' }, evidence: { classified_by: 'exit_code' } });
    expect(translate([head, result({ api_error_status: 418 })], { exit: { code: 1 } }).fin.error).toMatchObject({ code: 'runner_internal', native: { status: 418 },
      evidence: { classified_by: 'http_status' } });
    const retry = JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 1000, error_status: 418, error: 'unknown' });
    expect(translate([head, retry]).events.find(e => e.type === 'error')!.data.error).toMatchObject({ code: 'runner_internal', retryable: true,
      evidence: { classified_by: 'http_status' } });
  });

  it('native_crash: no result line after work maps to runner_crash with the native exit', () => {
    const { fin } = translate(nativeLines('native_crash'), { exit: { code: null, signal: 'SIGKILL', stderr: 'boom\n' } });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: true, native_exit: { code: null, signal: 'SIGKILL' },
      error: { code: 'runner_crash', category: 'runner', scope: 'run', retryable: true, native: { code: 'SIGKILL', excerpt: 'boom' }, evidence: { classified_by: 'exit_code' } } });
    expect(fin.usage.completeness).toBe('partial');
  });

  it('spawn failure still yields session.started first and a single runner_internal terminal', () => {
    const { events, fin } = translate([], { exit: { code: null, spawnError: 'spawn claude ENOENT' } });
    expect(types(events)).toEqual(['session.started', 'run.finished']);
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal' }, usage: { completeness: 'unknown', input_tokens: null } });
  });

  it('large output: message, tool input and output are truncated so every protocol line stays under 1 MiB', () => {
    const big = JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: '\u0001'.repeat(400_000) },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'y'.repeat(100_000) } }], usage: { input_tokens: 1, output_tokens: 1 } } });
    const out = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'z'.repeat(200_000) }] } });
    const { events } = translate([nativeLines('ok_simple')[0]!, big, out]);
    const message = events.find(e => e.type === 'message')!.data;
    expect(message.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(message.text))).toBeLessThanOrEqual(262_144);
    expect(events.find(e => e.type === 'tool.call')!.data).toMatchObject({ input: null, input_truncated: true });
    expect((events.find(e => e.type === 'tool.result')!.data.output_excerpt as string).length).toBeLessThanOrEqual(16_384);
    for (const e of events) expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: e }))).toBeLessThan(1_048_576);
    expect(clip('a\u{1F600}b', 6)).toEqual({ text: 'a', truncated: true });
  });
});

describe('Claude bridge declaration and command construction', () => {
  it('capabilities are self-consistent and declare nothing the bridge cannot back with native evidence', () => {
    const caps = capabilities({ MAC_ACCOUNT_ID: 'claude-a', MAC_ACCOUNT_HOME: fixtures }, '2.1.310 (Claude Code)') as Record<string, any>;
    expect(caps.runner).toEqual({ id: 'claude', name: 'Claude Code', impl_version: '0.1.0', native_version: '2.1.310 (Claude Code)' });
    expect(caps.account).toEqual({ id: 'claude-a', status: 'configured' });
    expect((capabilities({ MAC_ACCOUNT_HOME: '/nonexistent/claude-home' }, null) as Record<string, any>).account.status).toBe('missing_home');
    const f = caps.features;
    expect(f).toMatchObject({ read_only: { enforceable: false }, limits: { max_steps: false }, forbidden_enforcement: [], effort_reporting: 'none', model_reporting: 'per_event',
      interaction: { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false },
      usage: { streaming: true, final_receipt: 'exact', native_cost: true }, events: { file_changes: false } });
    for (const model of caps.models) {
      const natives = model.efforts.map((e: { native: string | null }) => e.native);
      expect(new Set(natives).size).toBe(natives.length);
      expect(model.efforts.map((e: { effort: string }) => e.effort)).toContain(model.default_effort);
      expect(model).toMatchObject({ availability: 'assumed', verified_at: null });
    }
    expect(caps.catalog.source).toBe('static');
  });

  it('validation collects standard rule ids and rejects malformed or conformance-only commands', () => {
    const env = { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: 'stub' };
    const rules = (overrides: Partial<StartParams>, e: NodeJS.ProcessEnv = env) => checkStart(start(overrides) as unknown as Record<string, unknown>, e).violations.map(v => v.rule);
    expect(rules({})).toEqual([]);
    expect(rules({ model: { id: 'claude-opus-4-1' } })).toEqual(['MODEL_UNKNOWN']);
    expect(rules({ reasoning_effort: { effort: 'minimal', native: 'minimal' } })).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules({ reasoning_effort: { effort: 'high', native: 'h' } })).toEqual(['EFFORT_UNSUPPORTED']);
    expect(rules({ reasoning_effort: { effort: 'xhigh', native: 'xhigh' } })).toEqual([]);
    expect(rules({ workspace: { ...start().workspace, read_only: true }, forbidden: ['push'], limits: { max_steps: 5, total_s: null, idle_s: null } }))
      .toEqual(['READ_ONLY_UNSUPPORTED', 'FORBIDDEN_UNSUPPORTED', 'MAX_STEPS_UNSUPPORTED']);
    expect(rules({ resume: { token: SID, input: { input_id: 'i', text: 't' }, usage_baseline: null } })).toEqual(['RESUME_REQUIRES_INTERACTIVE']);
    expect(rules({ conformance: { scenario: 'ok_simple' } }, { MAC_CONFORMANCE: '1' })).toEqual(['CONFORMANCE_NATIVE_OVERRIDE_REQUIRED']);
    const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as InstanceType<typeof RpcError>).code; } return null; };
    expect(code(() => checkStart({ ...start(), extra: 1 } as unknown as Record<string, unknown>, env))).toBe(-32602);
    expect(code(() => checkStart(start({ resume: { token: 'not-a-uuid', input: { input_id: 'i', text: 't' }, usage_baseline: null }, interaction: 'interactive' }) as unknown as Record<string, unknown>, env))).toBe(-32602);
    expect(code(() => checkStart(start({ conformance: { scenario: 'ok_simple' } }) as unknown as Record<string, unknown>, {}))).toBe(-32006);
    expect(checkStart({ prompt: { text: 'x', format: 'markdown' }, model: { id: 'claude-haiku-5-5' }, reasoning_effort: { effort: 'default', native: null }, interaction: 'autonomous',
      workspace: { read_only: false }, limits: { max_steps: null, total_s: null, idle_s: null }, forbidden: [], resume: null }, env, true).violations).toEqual([]);
  });

  it('native argv passes model and effort verbatim, resumes by token, and keeps the prompt off argv', () => {
    expect(nativeArgs(start(), SID, options)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-haiku-5-5', '--session-id', SID,
      '--permission-mode', 'bypassPermissions', '--permission-prompts', 'none', '--add-dir', '/run/artifacts', '/run/scratch']);
    const resumed = nativeArgs(start({ reasoning_effort: { effort: 'xhigh', native: 'xhigh' }, interaction: 'interactive',
      resume: { token: SID, input: { input_id: 'i', text: 'secret prompt' }, usage_baseline: null } }), 'unused', options);
    expect(resumed).toEqual(expect.arrayContaining(['--effort', 'xhigh', '--resume', SID]));
    expect(resumed).not.toContain('--session-id');
    expect(resumed.join(' ')).not.toContain('secret prompt');
  });

  it('native env is an allowlist: host control and model/effort overrides never reach the native tool', () => {
    const env = nativeEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_AUTH_TOKEN: 't', MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: 'x', MAC_RAW_FD: '3', MAC_ACCOUNT_HOME: '/acct',
      CLAUDE_EFFORT: 'max', CLAUDECODE: '1', ANTHROPIC_MODEL: 'other', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/hooks', EXTRA_SECRET: 's' },
    { ...options, passEnv: ['EXTRA_SECRET'] }, start({ conformance: { scenario: 'ok_simple' } }));
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', ANTHROPIC_AUTH_TOKEN: 't', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/hooks', EXTRA_SECRET: 's',
      CLAUDE_CONFIG_DIR: '/acct', DISABLE_AUTOUPDATER: '1', TMPDIR: '/run/scratch', MAC_RUN_ID: 'run-claude', MAC_ARTIFACTS_DIR: '/run/artifacts', MAC_CONFORMANCE_SCENARIO: '"ok_simple"' });
  });
});

// Bridge process tests: the real dist/runners/claude.js, with the native tool replaced by the stub
// (MAC_CONFORMANCE_NATIVE_CMD). --claude-bin points nowhere, so nothing here can reach the real CLI.
const BRIDGE = resolve('dist/runners/claude.js');
const STUB = [process.execPath, resolve('tests/conformance/claude-native-stub.mjs')];
const sessions: RunnerSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string { const d = mkdtempSync(join(tmpdir(), 'mac-claude-')); dirs.push(d); return d; }
function bridge(opts: { stub?: string[]; env?: Record<string, string>; conformance?: boolean } = {}): RunnerSession {
  const env: Record<string, string> = { MAC_SESSION_KIND: 'run', ...(opts.conformance === false ? { MAC_CONFORMANCE: '0' } : { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, ...(opts.stub ?? [])]) }), ...opts.env };
  const s = createProcessSession(process.execPath, [BRIDGE, '--mac-runner', '--claude-bin', '/nonexistent/claude'], env);
  sessions.push(s); return s;
}
const init = { protocol_versions: ['0.2'], host: { name: 'claude-tests', version: '0', instance_id: 't' }, session_kind: 'run', conformance: true };
function runStart(scenario: unknown, overrides: Partial<StartParams> = {}): StartParams {
  const d = scratch();
  return start({ workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] }, conformance: scenario === undefined ? null : { scenario }, ...overrides });
}
async function finished(s: RunnerSession, ms = 5_000): Promise<Finished> {
  return (await s.waitForEvent(e => e.type === 'run.finished', ms)).data as unknown as Finished;
}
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
const goldens: [string, Partial<StartParams>][] = [
  ['ok_simple', {}], ['ok_tools', {}], ['auth_failed', {}], ['model_unavailable', {}], ['background_task', {}],
  ['resume_turn2', { segment: 2, interaction: 'interactive', resume: { token: 'a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d', input: { input_id: 'm-2', text: 'Now reply with exactly the word: pong2' }, usage_baseline: null } }],
  ['cancel_midtool', {}],
];

describe('Claude bridge process over the native stub', () => {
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

  it('native argv, prompt on stdin, cwd and env allowlist as seen by the native process', async () => {
    const log = join(scratch(), 'launch.log'), home = scratch();
    const s = bridge({ stub: ['--stub-launch-log', log], env: { CLAUDE_EFFORT: 'max', ANTHROPIC_MODEL: 'other', MAC_ACCOUNT_HOME: home } });
    await s.rpc('initialize', init);
    const params = runStart('ok_simple', { prompt: { text: 'the task prompt', format: 'markdown' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } });
    const accepted = (await s.rpc('run.start', params)).result!;
    const fin = await finished(s);
    const [entry, ...more] = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv: string[]; prompt: string; cwd: string; env: string[] });
    expect(more).toHaveLength(0);
    expect(entry!.argv).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-haiku-5-5', '--effort', 'xhigh', '--session-id', accepted.native_session_id,
      '--permission-mode', 'bypassPermissions', '--permission-prompts', 'none', '--add-dir', params.workspace.artifacts_dir, params.workspace.scratch_dir]);
    expect(entry!.prompt).toBe('the task prompt');
    expect(entry!.cwd).toBe(params.workspace.cwd);
    expect(entry!.env).toEqual(expect.arrayContaining(['CLAUDE_CONFIG_DIR', 'MAC_RUN_ID', 'MAC_ARTIFACTS_DIR', 'TMPDIR', 'DISABLE_AUTOUPDATER', 'MAC_CONFORMANCE_SCENARIO', 'PATH']));
    for (const hidden of ['MAC_CONFORMANCE', 'MAC_CONFORMANCE_NATIVE_CMD', 'MAC_SESSION_KIND', 'MAC_ACCOUNT_HOME', 'CLAUDE_EFFORT', 'ANTHROPIC_MODEL']) expect(entry!.env).not.toContain(hidden);
    expect(fin).toMatchObject({ outcome: 'completed', native_session_id: accepted.native_session_id, reasoning_effort: { requested: 'xhigh', requested_native: 'xhigh', effective: null } });
  });

  it('resume segment: --resume <token>, the input text as prompt, and awaiting_input with the same token', async () => {
    const log = join(scratch(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log] });
    await s.rpc('initialize', init);
    const token = '0f0e0d0c-0b0a-4908-8706-050403020100';
    await s.rpc('run.start', runStart(undefined, { segment: 3, interaction: 'interactive', resume: { token, input: { input_id: 'msg-7', text: 'second turn' }, usage_baseline: { input_tokens: 9 } } }));
    const fin = await finished(s);
    const entry = JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[]; prompt: string };
    expect(entry.argv.slice(entry.argv.indexOf('--resume'), entry.argv.indexOf('--resume') + 2)).toEqual(['--resume', token]);
    expect(entry.argv).not.toContain('--session-id');
    expect(entry.prompt).toBe('second turn');
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: token, native_session_id: token, usage: { native_cumulative: null, basis: { native_scope: 'segment' } } });
  });

  it('RC-28: run.cancel kills a native that ignores SIGTERM inside the grace period, exits 0 on its own, and leaves the group empty', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_ignored'));
    await s.waitForEvent(e => e.type === 'usage');
    // Input arrives as a new resume segment, never on this process's stdin.
    expect((await s.rpc('run.input', { input_id: 'x', text: 'y' })).error?.code).toBe(-32004);
    expect((await s.rpc('run.complete', {})).error?.code).toBe(-32004);
    const t0 = Date.now();
    expect((await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 })).result).toEqual({ accepted: true });
    const fin = await finished(s);
    // §9.5: after run.cancel the endpoint reports and exits 0 by itself; the host does not close stdin.
    expect((await s.waitForExit()).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, native_exit: { code: null, signal: 'SIGKILL' }, usage: { completeness: 'partial', input_tokens: 2 } });
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
  });

  it('RC-27/RC-36: SIGTERM to the bridge is the same cancellation; it reports, then exits 0', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    s.kill('SIGTERM');
    expect((await s.waitForExit()).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-2)).toMatchObject({ type: 'tool.result', data: { exit_code: 137 } });
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled', native_exit: { code: 143 } });
  });

  it('RC-30: stdin EOF mid-run cancels the native and exits within the grace period', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_ignored'));
    await s.waitForEvent(e => e.type === 'usage');
    s.closeStdin();
    expect((await s.waitForExit(12_000)).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled' });
  }, 20_000);

  it('RC-29: grandchildren the native leaves behind, in-group or setsid-detached, are gone when the bridge exits', async () => {
    const log = join(scratch(), 'launch.log');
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

  it('RC-41: with MAC_RAW_FD=3 the native bytes go to fd 3 only; stdout carries protocol lines only', async () => {
    const d = scratch();
    const child = spawn(process.execPath, [BRIDGE, '--claude-bin', '/nonexistent/claude'], { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH!, MAC_CONFORMANCE: '1', MAC_RAW_FD: '3', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB) } });
    const rawBytes: Buffer[] = [], out: string[] = [];
    let stderr = '';
    (child.stdio[3] as NodeJS.ReadableStream).on('data', (c: Buffer) => rawBytes.push(c));
    child.stderr!.on('data', (c: Buffer) => { stderr += c.toString(); });
    createInterface({ input: child.stdout! }).on('line', l => out.push(l));
    const exit = new Promise<number | null>(r => child.once('exit', code => r(code)));
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init })}\n`);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'run.start', params: runStart('ok_tools', { workspace: { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } }) })}\n`);
    await until(() => out.some(l => l.includes('"run.finished"')));
    child.stdin!.end();
    expect(await exit).toBe(0);
    const sid = (JSON.parse(out.find(l => l.includes('"id":2'))!) as { result: { native_session_id: string } }).result.native_session_id;
    const native = readFileSync(join(fixtures, 'ok_tools', 'native.stdout'), 'utf8').split('<session-id>').join(sid).split('<cwd>').join(d);
    expect(Buffer.concat(rawBytes).toString('utf8')).toBe(native);
    for (const line of out) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe('2.0');
    expect(stderr).toBe('');
  });

  it('RC-10: probe auth is answered by `claude auth status`, never billable; other levels are refused', async () => {
    const ok = bridge();
    await ok.rpc('initialize', { ...init, session_kind: 'control' });
    expect((await ok.rpc('probe', { level: 'auth' })).result).toMatchObject({ level: 'auth', status: 'ok', billable: false, observed: null,
      components: [{ id: 'auth', status: 'ok', error: null }] });
    expect((await ok.rpc('probe', { level: 'minimal' })).error).toMatchObject({ code: -32005, data: { violations: [{ rule: 'PROBE_LEVEL_UNSUPPORTED' }] } });
    const out = bridge({ stub: ['--stub-auth', 'logged_out'] });
    await out.rpc('initialize', { ...init, session_kind: 'control' });
    expect((await out.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed', billable: false,
      components: [{ id: 'auth', status: 'failed', error: { code: 'auth_failed', category: 'auth', scope: 'account', evidence: { classified_by: 'structured' } } }] });
    expect(ok.events).toHaveLength(0);
  });

  it('RC-03: a control session refuses every run.* method with -32601 and never launches the native', async () => {
    const log = join(scratch(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' } });
    await s.rpc('initialize', { ...init, session_kind: 'control' });
    for (const [method, params] of [['run.start', runStart('ok_simple')], ['run.input', { input_id: 'x', text: 'y' }], ['run.complete', {}],
      ['run.cancel', { reason: 'supervisor', grace_s: 1 }]] as const) expect((await s.rpc(method, params)).error?.code).toBe(-32601);
    expect(s.events).toHaveLength(0);
    expect(existsSync(log)).toBe(false);
  });

  it('without MAC_CONFORMANCE=1 the override is ignored: a missing native binary is a runner_internal failure before work', async () => {
    const s = bridge({ conformance: false, env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB) } });
    expect((await s.rpc('initialize', init)).result?.runner).toMatchObject({ id: 'claude', native_version: null });
    await s.rpc('run.start', runStart(undefined));
    const fin = await finished(s);
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal', category: 'runner', native: { excerpt: expect.stringContaining('ENOENT') } } });
    frames(s);
  });

  it('spawn failure stops the process-tree poll before the terminal event', async () => {
    // The 'close' that follows a failed spawn comes only after stdio is flushed, so the poll is counted from inside
    // the bridge at the moment run.finished is written.
    const d = scratch(), log = join(d, 'intervals.json'), hook = join(d, 'intervals.cjs');
    writeFileSync(hook, `const live = new Set(); let created = 0; const { setInterval: set, clearInterval: clear } = globalThis;
globalThis.setInterval = (...args) => { const t = set(...args); live.add(t); created++; return t; };
globalThis.clearInterval = t => { live.delete(t); clear(t); };
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (String(chunk).includes('"run.finished"')) require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ created, live: live.size }));
  return write(chunk, ...rest);
};\n`);
    const s = createProcessSession(process.execPath, ['--require', hook, BRIDGE, '--mac-runner', '--claude-bin', '/nonexistent/claude'], { MAC_SESSION_KIND: 'run', MAC_CONFORMANCE: '0' });
    sessions.push(s);
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart(undefined));
    expect(await finished(s)).toMatchObject({ outcome: 'failed', error: { code: 'runner_internal', native: { excerpt: expect.stringContaining('ENOENT') } } });
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual({ created: 1, live: 0 });
  });

  it('on the shared bridge.ts, a launch that cannot be prepared is refused at run.start, before accepted and before any event', async () => {
    // A zero-length override passes validation but fails nativeCommand inside the driver's prepare.
    const s = bridge({ env: { MAC_CONFORMANCE_NATIVE_CMD: '[]' } });
    await s.rpc('initialize', init);
    const reply = await s.rpc('run.start', runStart('ok_simple'));
    expect(reply.error).toMatchObject({ code: -32603, message: expect.stringContaining('MAC_CONFORMANCE_NATIVE_CMD') });
    expect(reply.result).toBeUndefined();
    expect(s.events).toHaveLength(0);
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
  });

  it('crash before any output and oversized native lines', async () => {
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
    expect(large.events.find(e => e.type === 'message')!.data.truncated).toBe(true);
  });
});

// Real CLI, real account, billable (a few thousand tokens on the cheapest model). Opt in with
// MAC_CLAUDE_LIVE=1; MAC_CLAUDE_BIN and MAC_CLAUDE_LIVE_HOME (account config dir) are optional.
const liveBin = process.env.MAC_CLAUDE_BIN ?? (spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim() || 'claude');
describe.skipIf(process.env.MAC_CLAUDE_LIVE !== '1')('Claude bridge live smoke (RC-44/45/46, manual)', () => {
  it('drives the real claude CLI through one minimal run', async () => {
    const env: Record<string, string> = { MAC_SESSION_KIND: 'run', MAC_CONFORMANCE: '0', ...(process.env.MAC_CLAUDE_LIVE_HOME ? { MAC_ACCOUNT_HOME: process.env.MAC_CLAUDE_LIVE_HOME } : {}) };
    const s = createProcessSession(process.execPath, [BRIDGE, '--claude-bin', liveBin], env);
    sessions.push(s);
    const hello = await s.rpc('initialize', { ...init, conformance: false });
    expect((hello.result!.runner as { native_version: string | null }).native_version).toMatch(/^\d+\.\d+\.\d+/);
    expect((await s.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'ok', billable: false });
    await s.rpc('run.start', runStart(undefined, { prompt: { text: 'Reply with exactly the word: pong', format: 'markdown' }, reasoning_effort: { effort: 'low', native: 'low' } }));
    const fin = await finished(s, 120_000);
    s.closeStdin();
    expect((await s.waitForExit(15_000)).code).toBe(0);
    frames(s);
    expect(fin).toMatchObject({ outcome: 'completed', work_started: true, model: { effective: 'claude-haiku-5-5', effective_source: 'native_reported' },
      reasoning_effort: { requested: 'low', requested_native: 'low', effective: null, effective_source: 'unknown' }, usage: { completeness: 'exact' } });
    expect(fin.final_message).toMatch(/pong/i);
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const) expect(fin.usage[k]).toEqual(expect.any(Number));
    expect(fin.usage.native_cost_usd).toEqual(expect.any(Number));
    expect(existsSync(BRIDGE)).toBe(true);
  }, 180_000);
});
