import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams } from '../../dist/core/types.js';
import { clip } from '../../dist/runners/claude-map.js';
import { capabilities, checkStart, classify, nativeArgs, nativeEnv, parseCatalog, RpcError, Translator, type BridgeOptions, type Catalog, type NativeExit } from '../../dist/runners/codex-map.js';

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
function nativeLines(fixture: string, vars: Record<string, string> = {}): string[] {
  const all = { '<session-id>': SID, '<cwd>': '/work', ...vars };
  return readFileSync(join(fixtures, fixture, 'native.stdout'), 'utf8').split('\n').filter(Boolean)
    .map(line => Object.entries(all).reduce((text, [k, v]) => text.split(k).join(v), line));
}
function translate(lines: string[], opts: { start?: StartParams; exit?: Partial<NativeExit> } = {}): { events: RunnerEvent[]; fin: Finished } {
  const events: RunnerEvent[] = [];
  let clock = 1_000;
  const s = opts.start ?? start();
  const t = new Translator({ start: s, nativeVersion: '0.162.1', now: () => (clock += 5) },
    (type, data) => events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type, data }));
  for (const line of lines) t.line(line);
  const fin = t.finish({ code: 0, signal: null, cancelled: false, spawnError: null, stderr: '', ...opts.exit }, s.interaction === 'interactive');
  events.push({ seq: events.length + 1, ts: new Date(clock).toISOString(), type: 'run.finished', data: fin as unknown as Record<string, unknown> });
  return { events, fin };
}
const types = (events: RunnerEvent[]) => events.map(e => e.type);
const unreported = { model: { requested: 'gpt-6-luna', effective: null, effective_source: 'unknown', auxiliary: [], evidence: null },
  reasoning_effort: { requested: 'default', requested_native: null, effective_native: null, effective: null, effective_source: 'unknown' } };
const resumeStart = (baseline: Record<string, unknown> | null) => start({ segment: 3, interaction: 'interactive',
  resume: { token: SID, input: { input_id: 'm-3', text: 'Use apply_patch to edit note.txt' }, usage_baseline: baseline } });
// The ok_tools thread's native cumulative after its second turn (rollout thread_token_usage), as segment 2 would have reported it.
const turn2Cumulative = { input_tokens: 84675, output_tokens: 252, cache_read_tokens: 76288, cache_write_tokens: 0, extra: { reasoning_output_tokens: 0 } };

describe('Codex bridge mapping: native recordings (codex-cli 0.162.1)', () => {
  it('ok_simple: thread.started opens the session; no model or effort is ever reported; the turn receipt is exact', () => {
    const { events, fin } = translate(nativeLines('ok_simple'));
    expect(types(events)).toEqual(['session.started', 'message', 'turn.completed', 'run.finished']);
    expect(events[0]!.data).toEqual({ native_session_id: SID, native_version: '0.162.1', ...unreported });
    expect(events[1]!.data).toEqual({ role: 'assistant', text: 'pong', truncated: false, final: false });
    expect(events[2]!.data).toEqual({ turn: 1, stop_reason: 'end_turn' });
    expect(fin).toMatchObject({ outcome: 'completed', error: null, work_started: true, final_message: 'pong', steps: null, turns: 1, resume_token: null,
      native_session_id: SID, native_exit: { code: 0, signal: null }, ...unreported });
    const cumulative = { input_tokens: 16822, output_tokens: 5, cache_read_tokens: 11520, cache_write_tokens: 0, extra: { reasoning_output_tokens: 0 } };
    expect(fin.usage).toEqual({ ...cumulative, completeness: 'exact', native_cost_usd: null, steps: null, turns: 1, native_cumulative: cumulative,
      basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'turn.completed.usage' } });
  });

  it('ok_tools: command items pair into tool.call/tool.result with status and exit code; usage is the sum over the turn', () => {
    const { events, fin } = translate(nativeLines('ok_tools'));
    expect(types(events)).toEqual(['session.started', 'message', 'tool.call', 'tool.result', 'tool.call', 'tool.result', 'tool.call', 'tool.result', 'message',
      'turn.completed', 'run.finished']);
    const [call1, call2] = events.filter(e => e.type === 'tool.call').map(e => e.data);
    expect(call1).toEqual({ call_id: 'item_1', tool: 'command_execution', kind: 'shell', summary: "/bin/bash -lc 'cat does-not-exist.txt'", input: { command: "/bin/bash -lc 'cat does-not-exist.txt'" } });
    expect(call2).toMatchObject({ call_id: 'item_2', summary: "/bin/bash -lc 'echo tool-ok'" });
    const [res1, res2] = events.filter(e => e.type === 'tool.result').map(e => e.data);
    expect(res1).toEqual({ call_id: 'item_1', status: 'error', summary: null, output_excerpt: 'cat: does-not-exist.txt: No such file or directory\n', exit_code: 1, duration_ms: 5 });
    expect(res2).toMatchObject({ call_id: 'item_2', status: 'ok', exit_code: 0, output_excerpt: 'tool-ok\n' });
    expect(fin).toMatchObject({ outcome: 'completed', final_message: 'done', turns: 1, steps: null });
    expect(fin.usage).toMatchObject({ input_tokens: 55964, output_tokens: 174, cache_read_tokens: 48256, cache_write_tokens: 0, completeness: 'exact' });
  });

  it('resume_turn2: native usage is the whole thread; the segment is cumulative minus the baseline, never negative, never guessed', () => {
    const lines = nativeLines('resume_turn2');
    const { events, fin } = translate(lines, { start: resumeStart(turn2Cumulative) });
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: SID, native_session_id: SID, final_message: 'pong2', turns: 1 });
    expect(fin.usage).toMatchObject({ input_tokens: 55837, output_tokens: 137, cache_read_tokens: 46464, cache_write_tokens: 0, extra: { reasoning_output_tokens: 0 },
      completeness: 'exact', basis: { native_scope: 'session' },
      native_cumulative: { input_tokens: 140512, output_tokens: 389, cache_read_tokens: 122752, cache_write_tokens: 0, extra: { reasoning_output_tokens: 0 } } });
    // apply_patch edits are file_change items: reported as edit tool calls (file_changes is not declared: shell edits are invisible).
    expect(events.find(e => e.type === 'tool.call')!.data).toEqual({ call_id: 'item_1', tool: 'file_change', kind: 'edit', summary: 'delete /work/note.txt',
      input: { changes: [{ path: '/work/note.txt', kind: 'delete' }] } });
    expect(events.filter(e => e.type === 'tool.result').map(e => e.data.status)).toEqual(['ok', 'ok']);

    const missing = translate(lines, { start: resumeStart(null) }).fin.usage;
    expect(missing).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, completeness: 'unknown' });
    expect(missing.native_cumulative).toMatchObject({ input_tokens: 140512 });
    const reset = translate(lines, { start: resumeStart({ ...turn2Cumulative, input_tokens: 999_999, output_tokens: 999 }) }).fin.usage;
    expect(reset).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: 46464, completeness: 'unknown', extra: { usage_reset: ['input_tokens', 'output_tokens'] } });
    const partialBaseline = translate(lines, { start: resumeStart({ input_tokens: 84675 }) }).fin.usage;
    expect(partialBaseline).toMatchObject({ input_tokens: 55837, output_tokens: null, completeness: 'unknown' });
    const otherThread = translate(nativeLines('resume_turn2', { '<session-id>': '01a22fe9-0000-7000-8000-000000000000' }), { start: resumeStart(turn2Cumulative) }).fin;
    expect(otherThread.usage).toMatchObject({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, completeness: 'unknown' });
    expect(otherThread.native_session_id).toBe('01a22fe9-0000-7000-8000-000000000000');
    for (const u of [fin.usage, missing, reset, partialBaseline, otherThread.usage]) for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const) {
      if (u[k] !== null) expect(u[k]).toBeGreaterThanOrEqual(0);
    }
  });

  it('auth_failed: native retries are non-fatal error events; the 401 is classified from the status before any work', () => {
    const { events, fin } = translate(nativeLines('auth_failed'), { exit: { code: 1 } });
    const retries = events.filter(e => e.type === 'error').map(e => e.data.error as Record<string, unknown>);
    expect(retries).toHaveLength(9);
    for (const r of retries) expect(r).toMatchObject({ code: 'auth_failed', retryable: true, native: { status: 401 }, evidence: { classified_by: 'http_status' } });
    expect(retries[0]!.message).toMatch(/^native retry 2\/5: /);
    expect(types(events)).not.toContain('message');
    expect(events.filter(e => e.type === 'log').map(e => e.data.level)).toEqual(['warn', 'warn']);
    expect(events.find(e => e.type === 'turn.completed')!.data).toEqual({ turn: 1, stop_reason: 'other' });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, final_message: null, native_exit: { code: 1, signal: null }, ...unreported });
    expect(fin.error).toMatchObject({ code: 'auth_failed', category: 'auth', scope: 'account', retryable: true,
      native: { code: null, status: 401, excerpt: expect.stringContaining('401 Unauthorized') }, evidence: { classified_by: 'http_status', attribution: null } });
    expect(fin.usage).toMatchObject({ input_tokens: null, output_tokens: null, completeness: 'unknown', native_cumulative: null, basis: { native_scope: 'unknown', source: null } });
  });

  it('model_unavailable: the structured model_not_found inside the error message decides, the metadata warning is only a log', () => {
    const { events, fin } = translate(nativeLines('model_unavailable'), { start: start({ model: { id: 'gpt-nonexistent-9-9' } }), exit: { code: 1 } });
    expect(types(events)).toEqual(['session.started', 'log', 'log', 'turn.completed', 'run.finished']);
    expect(events[1]!.data.message).toContain('Model metadata for `gpt-nonexistent-9-9` not found');
    expect(fin.model).toMatchObject({ requested: 'gpt-nonexistent-9-9', effective: null, effective_source: 'unknown' });
    expect(fin.error).toMatchObject({ code: 'model_unavailable', category: 'request', scope: 'account', retryable: false,
      message: "The 'gpt-nonexistent-9-9' model is not supported when using Codex with a ChatGPT account.",
      native: { code: 'model_not_found', status: 400 }, evidence: { classified_by: 'structured' } });
    expect(fin.work_started).toBe(false);
  });

  it('cancel_midtool: a cancelled segment has no receipt at all, so usage is unknown rather than zero', () => {
    const { events, fin } = translate(nativeLines('cancel_midtool'), { exit: { code: 0, cancelled: true } });
    expect(types(events)).toEqual(['session.started', 'message', 'tool.call', 'run.finished']);
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, turns: 0, native_exit: { code: 0, signal: null } });
    expect(fin.usage).toMatchObject({ input_tokens: null, completeness: 'unknown', native_cumulative: null, turns: 0 });
  });

  it('reasoning_summary: reasoning items are summaries; reasoning tokens stay a separate raw count', () => {
    const { events, fin } = translate(nativeLines('reasoning_summary'));
    expect(events.find(e => e.type === 'reasoning')!.data).toEqual({ text: '**Commands are complete**', summary: true, redacted: false, truncated: false });
    expect(fin.usage).toMatchObject({ output_tokens: 105, extra: { reasoning_output_tokens: 18 } });
  });
});

describe('Codex bridge mapping: synthetic faults (mapping logic only, evidence: synthetic)', () => {
  const fail = (fixture: string) => translate(nativeLines(fixture), { exit: { code: 1 } });

  it('quota_local_time_only: usage-limit text is quota_exhausted, and a bare local time never becomes resets_at', () => {
    expect(fail('quota_local_time_only').fin.error).toMatchObject({ code: 'quota_exhausted', category: 'quota', scope: 'account', retryable: true, resets_at: null,
      native: { excerpt: expect.stringContaining('6:18 PM') }, evidence: { classified_by: 'text_pattern', resets_at_from: null } });
  });

  it('rate_limited and upstream_unavailable: classified from the native status; no wait time is invented', () => {
    const rate = fail('rate_limited');
    expect(rate.events.find(e => e.type === 'error')!.data.error).toMatchObject({ code: 'rate_limited', retryable: true });
    expect(rate.fin.error).toMatchObject({ code: 'rate_limited', category: 'quota', retry_after_s: null, resets_at: null, native: { status: 429 }, evidence: { classified_by: 'http_status' } });
    expect(fail('upstream_unavailable').fin.error).toMatchObject({ code: 'upstream_unavailable', category: 'upstream', scope: 'runner', native: { status: 503 },
      evidence: { attribution: 'upstream' } });
  });

  it('region_restricted: access category, never auth, even with a 403', () => {
    expect(fail('region_restricted').fin.error).toMatchObject({ code: 'region_restricted', category: 'access', retryable: false, native: { status: 403 },
      evidence: { classified_by: 'text_pattern' } });
  });

  it('unknown_event: unrecognised lines and item types become native.unknown and the run still completes', () => {
    const { events, fin } = translate(nativeLines('unknown_event'));
    expect(events.filter(e => e.type === 'native.unknown').map(e => e.data.native_type)).toEqual(['brand.new_event', 'non_json', 'item/mystery_item']);
    expect(fin.outcome).toBe('completed');
  });

  it('native_crash: no turn end after work maps to runner_crash with the native exit and stderr tail', () => {
    const { fin } = translate(nativeLines('native_crash'), { exit: { code: null, signal: 'SIGKILL', stderr: 'boom\n' } });
    expect(fin).toMatchObject({ outcome: 'failed', work_started: true, native_exit: { code: null, signal: 'SIGKILL' },
      error: { code: 'runner_crash', category: 'runner', scope: 'run', retryable: true, native: { code: 'SIGKILL', excerpt: 'boom' }, evidence: { classified_by: 'exit_code' } } });
    expect(fin.usage.completeness).toBe('unknown');
  });

  it('a turn.completed with a failing exit is still the receipt; a failing exit without one is a crash', () => {
    expect(translate(nativeLines('ok_simple'), { exit: { code: 1 } }).fin.outcome).toBe('completed');
    expect(translate(nativeLines('ok_simple').slice(0, 3), { exit: { code: 0 } }).fin.error).toMatchObject({ code: 'runner_crash' });
  });

  it('spawn failure still yields session.started first and a single runner_internal terminal', () => {
    const { events, fin } = translate([], { exit: { code: null, spawnError: 'spawn codex ENOENT' } });
    expect(types(events)).toEqual(['session.started', 'run.finished']);
    expect(fin).toMatchObject({ outcome: 'failed', work_started: false, native_session_id: null, error: { code: 'runner_internal', native: { excerpt: 'spawn codex ENOENT' } },
      usage: { completeness: 'unknown', input_tokens: null } });
  });

  it('unrecognised failures are runner_internal and never claim structured evidence', () => {
    expect(classify('something new went wrong', 0)).toMatchObject({ code: 'runner_internal', native: { code: null, status: null }, evidence: { classified_by: 'exit_code' } });
    expect(classify(JSON.stringify({ type: 'error', status: 418, error: { message: 'teapot', code: 'brewing' } }), 0)).toMatchObject({ code: 'runner_internal',
      native: { code: 'brewing', status: 418 }, evidence: { classified_by: 'http_status' } });
    expect(classify(null, 0)).toMatchObject({ code: 'runner_internal' });
  });

  it('large output: message, tool input and output are truncated so every protocol line stays under 1 MiB', () => {
    const head = nativeLines('ok_simple').slice(0, 2);
    const command = `echo ${'y'.repeat(100_000)}`;
    const { events } = translate([...head, JSON.stringify({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: '\u0001'.repeat(400_000) } }),
      JSON.stringify({ type: 'item.completed', item: { id: 't', type: 'command_execution', command, aggregated_output: 'z'.repeat(200_000), exit_code: 0, status: 'completed' } })]);
    const message = events.find(e => e.type === 'message')!.data;
    expect(message.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(message.text))).toBeLessThanOrEqual(262_144);
    // A completed item without a started line still opens its call first.
    expect(types(events).slice(-3)).toEqual(['tool.call', 'tool.result', 'run.finished']);
    expect(events.find(e => e.type === 'tool.call')!.data).toMatchObject({ input: null, input_truncated: true });
    expect((events.find(e => e.type === 'tool.call')!.data.summary as string)).toBe(clip(command, 2048).text);
    expect((events.find(e => e.type === 'tool.result')!.data.output_excerpt as string).length).toBeLessThanOrEqual(16_384);
    for (const e of events) expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: e }))).toBeLessThan(1_048_576);
  });
});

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
