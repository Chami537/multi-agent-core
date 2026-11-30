import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams, Usage } from '../../dist/core/types.js';
import { capabilities, checkStart, clip, nativeArgs, nativeEnv, RpcError, Translator, type BridgeOptions, type NativeExit } from '../../dist/runners/claude-map.js';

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
