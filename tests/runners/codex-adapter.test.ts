import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { Finished, RunnerEvent, StartParams } from '../../dist/core/types.js';
import { processInfo } from '../../dist/host/process.js';
import { clip } from '../../dist/runners/claude-map.js';
import { capabilities, checkStart, classify, nativeArgs, nativeEnv, parseCatalog, RpcError, Translator, type BridgeOptions, type Catalog, type NativeExit } from '../../dist/runners/codex-map.js';
import { createProcessSession, type RunnerSession } from '../conformance/adapter.js';
import { until } from '../helpers/runtime.js';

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
    expect(fail('region_restricted').fin.error).toMatchObject({ code: 'region_restricted', category: 'access', retryable: false,
      native: { status: 403, code: 'unsupported_country_region_territory' }, evidence: { classified_by: 'structured' } });
    // Without the structured code the text alone still says region, not auth.
    expect(classify(JSON.stringify({ status: 403, error: { message: 'Country, region, or territory not supported' } }), 0))
      .toMatchObject({ code: 'region_restricted', evidence: { classified_by: 'text_pattern' } });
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

  it('structured OpenAI error codes decide before the HTTP status, even when the message text says nothing', () => {
    const body = (status: number, error: Record<string, unknown>) => JSON.stringify({ type: 'error', status, error: { message: 'request failed', ...error } });
    const cases: [string, number, Record<string, unknown>, Record<string, unknown>][] = [
      ['context_length_exceeded', 400, { code: 'context_length_exceeded', type: 'invalid_request_error' }, { code: 'context_overflow' }],
      ['insufficient_quota', 429, { code: 'insufficient_quota', type: 'insufficient_quota' }, { code: 'quota_exhausted', resets_at: null }],
      ['usage_limit_reached (type only)', 429, { type: 'usage_limit_reached' }, { code: 'quota_exhausted' }],
      ['rate_limit_exceeded', 429, { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 20s.' }, { code: 'rate_limited', retry_after_s: 20 }],
      ['invalid_api_key', 401, { code: 'invalid_api_key' }, { code: 'auth_failed' }],
      ['unsupported_country_region_territory', 403, { code: 'unsupported_country_region_territory' }, { code: 'region_restricted' }],
      ['model_not_found', 404, { code: 'model_not_found' }, { code: 'model_unavailable' }],
    ];
    for (const [name, status, error, expected] of cases) {
      expect(classify(body(status, error), 0), name).toMatchObject({ ...expected, native: { status }, evidence: { classified_by: 'structured' } });
    }
    expect(classify(body(400, { code: 'context_length_exceeded' }), 0).native.code).toBe('context_length_exceeded');
    // A quota code still takes an explicit reset time from the text, never a guessed one.
    expect(classify(body(429, { code: 'insufficient_quota', message: 'Quota exceeded; resets at 2026-12-02T00:00:00Z' }), 0))
      .toMatchObject({ code: 'quota_exhausted', resets_at: '2026-12-02T00:00:00.000Z', evidence: { classified_by: 'structured', resets_at_from: 'text' } });
    // Codes that say no more than the status keep the status classification.
    expect(classify(body(400, { code: null, type: 'invalid_request_error' }), 0)).toMatchObject({ code: 'invalid_request', evidence: { classified_by: 'http_status' } });
    expect(classify(body(500, { code: 'server_error' }), 0)).toMatchObject({ code: 'upstream_unavailable', evidence: { classified_by: 'http_status' } });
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

  it('model notes say only what the upgrade entry states: no retirement date is ever printed as undefined', () => {
    expect(account.models.find(m => m.id === 'gpt-5.6-terra')!.note).toBe('retires 2026-12-23T20:00:00Z; native upgrade target gpt-6.1-terra');
    const bundled = parseCatalog(catalogText('bundled'), { ...options, tiers: { 'gpt-5.5': 'mid' } }, NOW);
    // The bundled catalog's upgrade entries name a target without retirement_at.
    expect(bundled.models.find(m => m.id === 'gpt-5.6-sol')!.note).toBe('native upgrade target gpt-6-sol');
    expect(bundled.models.find(m => m.id === 'gpt-5.5')!.note).toBe('native upgrade target gpt-6-sol');
    for (const m of [...account.models, ...bundled.models]) expect(m.note ?? '').not.toMatch(/undefined|null/);
    const one = (upgrade: unknown) => parseCatalog(JSON.stringify({ models: [{ slug: 'x-luna', visibility: 'list', supported_reasoning_levels: [], upgrade }] }), options, NOW).models[0]!.note;
    expect(one({ retirement_at: '2027-01-01T00:00:00Z' })).toBe('retires 2027-01-01T00:00:00Z');
    expect(one({})).toBeNull();
    expect(one(null)).toBeNull();
    expect(one(undefined)).toBeNull();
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

// Bridge process tests: the real dist/runners/codex.js, with the native tool replaced by the stub
// (MAC_CONFORMANCE_NATIVE_CMD). --codex-bin points nowhere, so nothing here can reach the real CLI.
const BRIDGE = resolve('dist/runners/codex.js');
const STUB = [process.execPath, resolve('tests/conformance/codex-native-stub.mjs')];
const sessions: RunnerSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string { const d = mkdtempSync(join(tmpdir(), 'mac-codex-')); dirs.push(d); return d; }
function bridge(opts: { stub?: string[]; env?: Record<string, string>; args?: string[]; conformance?: boolean } = {}): RunnerSession {
  const env: Record<string, string> = { MAC_SESSION_KIND: 'run', ...(opts.conformance === false ? { MAC_CONFORMANCE: '0' } : { MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, ...(opts.stub ?? [])]) }), ...opts.env };
  const s = createProcessSession(process.execPath, [BRIDGE, '--mac-runner', '--codex-bin', '/nonexistent/codex', ...(opts.args ?? [])], env);
  sessions.push(s); return s;
}
const init = { protocol_versions: ['0.2'], host: { name: 'codex-tests', version: '0', instance_id: 't' }, session_kind: 'run', conformance: true };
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
const RESUME_TOKEN = '01a22fe2-c093-7c83-b547-a6ee91a669df';
const goldens: [string, Partial<StartParams>][] = [
  ['ok_simple', {}], ['ok_tools', {}], ['auth_failed', {}], ['model_unavailable', { model: { id: 'gpt-6-luna' } }],
  ['resume_turn2', { segment: 3, interaction: 'interactive', resume: { token: RESUME_TOKEN, input: { input_id: 'm-3', text: 'Use apply_patch to edit note.txt' }, usage_baseline: turn2Cumulative } }],
  ['cancel_midtool', {}],
];

describe('Codex bridge process over the native stub', () => {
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

  // Synthetic faults (evidence: synthetic) through the real bridge process, not only the Translator: the replayed
  // native lines must reach the same terminal error, framed like any other run.
  const synthetic: [string, Record<string, unknown>][] = [
    ['quota_local_time_only', { outcome: 'failed', error: { code: 'quota_exhausted', resets_at: null } }],
    ['rate_limited', { outcome: 'failed', error: { code: 'rate_limited', retry_after_s: null } }],
    ['upstream_unavailable', { outcome: 'failed', error: { code: 'upstream_unavailable' } }],
    ['region_restricted', { outcome: 'failed', error: { code: 'region_restricted', category: 'access' } }],
    ['unknown_event', { outcome: 'completed', error: null }],
    ['reasoning_summary', { outcome: 'completed', error: null }],
  ];
  it.each(synthetic)('RC-14/19/20/23/51 replay through the bridge process (synthetic_fault): %s', async (name, expected) => {
    const s = bridge();
    await s.rpc('initialize', init);
    expect((await s.rpc('run.start', runStart(name))).result?.accepted).toBe(true);
    const fin = await finished(s);
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    frames(s);
    expect(fin).toMatchObject({ ...expected, work_started: name === 'unknown_event' || name === 'reasoning_summary' });
    const lines = nativeLines(name, { '<session-id>': fin.native_session_id! });
    const t = translate(lines, { exit: { code: expected.outcome === 'failed' ? 1 : 0 } });
    expect(s.events.map(e => e.type)).toEqual(t.events.map(e => e.type));
    if (name === 'unknown_event') expect(s.events.some(e => e.type === 'native.unknown')).toBe(true);
    if (name === 'reasoning_summary') expect(s.events.some(e => e.type === 'reasoning')).toBe(true);
  });

  it('native argv, prompt on stdin, cwd and env allowlist as seen by the native process; the thread id is learned, not invented', async () => {
    const log = join(scratch(), 'launch.log'), home = scratch();
    const s = bridge({ stub: ['--stub-launch-log', log], env: { CODEX_HOME: '/elsewhere', OPENAI_API_KEY: 'k', MAC_ACCOUNT_HOME: home } });
    await s.rpc('initialize', init);
    const params = runStart('ok_simple', { prompt: { text: 'the task prompt', format: 'markdown' }, reasoning_effort: { effort: 'xhigh', native: 'xhigh' } });
    const accepted = (await s.rpc('run.start', params)).result!;
    expect(accepted).toEqual({ accepted: true, native_session_id: null });
    const fin = await finished(s);
    const entries = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv?: string[]; catalog?: string[]; prompt: string; cwd: string; env: string[] });
    const launches = entries.filter(e => e.argv);
    expect(launches).toHaveLength(1);
    const entry = launches[0]!;
    expect(entry.argv).toEqual(['exec', '--json', '--ignore-user-config', '--skip-git-repo-check', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="xhigh"',
      '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', '-']);
    expect(entry.prompt).toBe('the task prompt');
    expect(entry.cwd).toBe(params.workspace.cwd);
    expect(entry.env).toEqual(expect.arrayContaining(['CODEX_HOME', 'MAC_RUN_ID', 'MAC_ARTIFACTS_DIR', 'TMPDIR', 'MAC_CONFORMANCE_SCENARIO', 'PATH']));
    for (const hidden of ['MAC_CONFORMANCE', 'MAC_CONFORMANCE_NATIVE_CMD', 'MAC_SESSION_KIND', 'MAC_ACCOUNT_HOME', 'OPENAI_API_KEY']) expect(entry.env).not.toContain(hidden);
    // The catalog behind validation was read with the account's CODEX_HOME, from `/`: `debug models` has no
    // --ignore-user-config, and the bridge's working directory must not lend it a project config.
    expect(entries.find(e => e.catalog)).toMatchObject({ catalog: ['debug', 'models'], cwd: '/', env: expect.arrayContaining(['CODEX_HOME']) });
    expect(fin.native_session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.events[0]!.data.native_session_id).toBe(fin.native_session_id);
    expect(fin).toMatchObject({ outcome: 'completed', reasoning_effort: { requested: 'xhigh', requested_native: 'xhigh', effective: null } });
  });

  it('resume segment: exec resume <thread id>, the input text as prompt, and awaiting_input with the same token', async () => {
    const log = join(scratch(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log] });
    await s.rpc('initialize', init);
    const accepted = await s.rpc('run.start', runStart(undefined, { segment: 3, interaction: 'interactive',
      resume: { token: RESUME_TOKEN, input: { input_id: 'msg-7', text: 'second turn' }, usage_baseline: turn2Cumulative } }));
    expect(accepted.result).toEqual({ accepted: true, native_session_id: RESUME_TOKEN });
    const fin = await finished(s);
    const entry = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv?: string[]; prompt: string }).find(e => e.argv)!;
    expect(entry.argv!.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(entry.argv!.slice(-2)).toEqual([RESUME_TOKEN, '-']);
    expect(entry.prompt).toBe('second turn');
    expect(fin).toMatchObject({ outcome: 'awaiting_input', resume_token: RESUME_TOKEN, native_session_id: RESUME_TOKEN,
      usage: { input_tokens: 55837, completeness: 'exact', basis: { native_scope: 'session' } } });
  });

  it('RC-28: run.cancel kills a native that ignores SIGTERM inside the grace period, exits 0 on its own, and leaves the group empty', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_ignored'));
    await s.waitForEvent(e => e.type === 'tool.call');
    // Input arrives as a new resume segment, never on this process's stdin.
    expect((await s.rpc('run.input', { input_id: 'x', text: 'y' })).error?.code).toBe(-32004);
    expect((await s.rpc('run.complete', {})).error?.code).toBe(-32004);
    const t0 = Date.now();
    expect((await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 })).result).toEqual({ accepted: true });
    const fin = await finished(s);
    // §9.5: after run.cancel the endpoint reports and exits 0 by itself; the host does not close stdin.
    expect((await s.waitForExit()).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fin).toMatchObject({ outcome: 'cancelled', error: null, work_started: true, native_exit: { code: null, signal: 'SIGKILL' }, usage: { completeness: 'unknown' } });
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
  });

  it('RC-27/RC-36: SIGTERM to the bridge is the same cancellation; codex exits 0 on SIGTERM and the run is still cancelled', async () => {
    const s = bridge();
    await s.rpc('initialize', init);
    await s.rpc('run.start', runStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    s.kill('SIGTERM');
    expect((await s.waitForExit()).code).toBe(0);
    expect(s.isGroupAlive()).toBe(false);
    frames(s);
    expect(s.events.at(-1)!.data).toMatchObject({ outcome: 'cancelled', error: null, native_exit: { code: 0, signal: null } });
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

  it('RC-41: with MAC_RAW_FD=3 the native stdout and stderr bytes go to fd 3 only; stdout carries protocol lines only', async () => {
    const d = scratch();
    // Native stderr is non-empty here: it must reach fd 3 as written (writeSync) and not be echoed on the bridge's stderr.
    const diagnostic = '2026-12-01T05:00:00.000000Z ERROR codex_core::exec: rc41 native diagnostic\n';
    const canary = 'sk-proj-RC41CANARY0123456789abcdefghijklmnopqrstuv';
    const child = spawn(process.execPath, [BRIDGE, '--codex-bin', '/nonexistent/codex'], { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH!, MAC_CONFORMANCE: '1', MAC_RAW_FD: '3', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB), OPENAI_API_KEY: canary } });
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
    // The two pipes interleave freely, but each write lands whole: removing the stderr write leaves the stdout bytes exactly.
    expect(raw).toContain(diagnostic);
    expect(raw.replace(diagnostic, '')).toBe(native);
    expect(raw.length).toBe(native.length + diagnostic.length);
    for (const line of out) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe('2.0');
    expect(out.join('\n')).not.toContain('rc41 native diagnostic');
    expect(stderr).toBe('');
    for (const text of [raw, out.join('\n'), stderr]) expect(text).not.toContain(canary);
  });

  it('RC-10: probe auth is answered by `codex login status`, never billable; other levels are refused', async () => {
    const ok = bridge();
    await ok.rpc('initialize', { ...init, session_kind: 'control' });
    expect((await ok.rpc('probe', { level: 'auth' })).result).toMatchObject({ level: 'auth', status: 'ok', billable: false, observed: null,
      components: [{ id: 'auth', status: 'ok', detail: 'Logged in using ChatGPT', error: null }] });
    expect((await ok.rpc('probe', { level: 'minimal' })).error).toMatchObject({ code: -32005, data: { violations: [{ rule: 'PROBE_LEVEL_UNSUPPORTED' }] } });
    const out = bridge({ stub: ['--stub-auth', 'logged_out'] });
    await out.rpc('initialize', { ...init, session_kind: 'control' });
    expect((await out.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed', billable: false,
      components: [{ id: 'auth', status: 'failed', error: { code: 'auth_failed', category: 'auth', scope: 'account', native: { excerpt: 'Not logged in' }, evidence: { classified_by: 'text_pattern' } } }] });
    const garbled = bridge({ stub: ['--stub-auth', 'garbled'] });
    await garbled.rpc('initialize', { ...init, session_kind: 'control' });
    expect((await garbled.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'failed',
      components: [{ id: 'auth', status: 'unknown', error: { code: 'runner_internal', native: { code: '139' }, evidence: { classified_by: 'exit_code' } } }] });
    expect(ok.events).toHaveLength(0);
  });

  it('capabilities follow the account catalog; with no catalog every model is unknown and nothing launches', async () => {
    const ctrl = bridge({ stub: ['--stub-catalog', 'bundled'], env: { MAC_SESSION_KIND: 'control' }, args: ['--tier', 'gpt-5.5=mid'] });
    await ctrl.rpc('initialize', { ...init, session_kind: 'control' });
    const caps = (await ctrl.rpc('capabilities')).result as Record<string, any>;
    expect(caps.models.map((m: { id: string }) => m.id)).toContain('gpt-5.5');
    expect(caps.catalog).toMatchObject({ source: 'native_query', fetched_at: expect.any(String) });
    const log = join(scratch(), 'launch.log');
    const none = bridge({ stub: ['--stub-catalog', 'none', '--stub-launch-log', log] });
    await none.rpc('initialize', init);
    expect((await none.rpc('capabilities')).result).toMatchObject({ models: [], catalog: { source: 'native_query', fetched_at: null, note: expect.stringContaining('codex debug models') } });
    expect((await none.rpc('validate', { start: runStart('ok_simple') })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect((await none.rpc('run.start', runStart('ok_simple'))).error?.code).toBe(-32005);
    expect(none.events).toHaveLength(0);
    expect(existsSync(log)).toBe(false);
  });

  it('bridge flags are strict: an unknown flag or a bad tier exits 64 before serving', async () => {
    for (const args of [['--bogus'], ['--tier', 'gpt-5.5'], ['--tier', 'gpt-5.5=huge']]) {
      const s = bridge({ args });
      expect((await s.waitForExit()).code).toBe(64);
      expect(s.getStderr()).toContain('not_implemented');
    }
  });

  it('RC-03: a control session refuses every run.* method with -32601 and never launches the native', async () => {
    const log = join(scratch(), 'launch.log');
    const s = bridge({ stub: ['--stub-launch-log', log], env: { MAC_SESSION_KIND: 'control' } });
    await s.rpc('initialize', { ...init, session_kind: 'control' });
    for (const [method, params] of [['run.start', runStart('ok_simple')], ['run.input', { input_id: 'x', text: 'y' }], ['run.complete', {}],
      ['run.cancel', { reason: 'supervisor', grace_s: 1 }]] as const) expect((await s.rpc(method, params)).error?.code).toBe(-32601);
    expect(s.events).toHaveLength(0);
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('"argv"');
  });

  it('without MAC_CONFORMANCE=1 the override is ignored: a missing native binary is a runner_internal failure before work', async () => {
    const s = bridge({ conformance: false, env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB) } });
    expect((await s.rpc('initialize', init)).result?.runner).toMatchObject({ id: 'codex', native_version: null });
    // The missing binary also has no catalog, so validation already refuses the model; nothing is launched.
    expect((await s.rpc('run.start', runStart(undefined))).error?.code).toBe(-32005);
    expect(s.events).toHaveLength(0);
  });

  it('spawn failure stops the process-tree poll before the terminal event (D2C-01)', async () => {
    // The 'close' that follows a failed spawn comes only after stdio is flushed, so the poll is counted from inside
    // the bridge at the moment run.finished is written. The catalog comes from the stub; the launch itself fails
    // because the workspace directory is gone, which spawn reports asynchronously without a pid.
    const d = scratch(), log = join(d, 'intervals.json'), hook = join(d, 'intervals.cjs');
    writeFileSync(hook, `const live = new Set(); let created = 0; const { setInterval: set, clearInterval: clear } = globalThis;
globalThis.setInterval = (...args) => { const t = set(...args); live.add(t); created++; return t; };
globalThis.clearInterval = t => { live.delete(t); clear(t); };
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (String(chunk).includes('"run.finished"')) require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ created, live: live.size }));
  return write(chunk, ...rest);
};\n`);
    const s = createProcessSession(process.execPath, ['--require', hook, BRIDGE, '--mac-runner', '--codex-bin', '/nonexistent/codex'],
      { MAC_SESSION_KIND: 'run', MAC_CONFORMANCE: '1', MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB) });
    sessions.push(s);
    await s.rpc('initialize', init);
    const gone = join(d, 'removed-workspace');
    await s.rpc('run.start', runStart(undefined, { workspace: { cwd: gone, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] } }));
    expect(await finished(s)).toMatchObject({ outcome: 'failed', work_started: false, error: { code: 'runner_internal', native: { excerpt: expect.stringContaining('ENOENT') } } });
    s.closeStdin();
    expect((await s.waitForExit()).code).toBe(0);
    expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual({ created: 1, live: 0 });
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

// Real CLI, real account, billable (a small turn on the cheapest tier). Opt in with MAC_CODEX_LIVE=1;
// MAC_CODEX_BIN, MAC_CODEX_LIVE_HOME (account CODEX_HOME) and MAC_CODEX_LIVE_MODEL are optional. The model is
// taken from the live catalog's low tier unless given, so the test never depends on the local config.toml.
const liveBin = process.env.MAC_CODEX_BIN ?? (spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim() || 'codex');
describe.skipIf(process.env.MAC_CODEX_LIVE !== '1')('Codex bridge live smoke (RC-44/45/46, manual)', () => {
  it('drives the real codex CLI through one autonomous run and one resumed interactive turn', async () => {
    const env: Record<string, string> = { MAC_CONFORMANCE: '0', ...(process.env.MAC_CODEX_LIVE_HOME ? { MAC_ACCOUNT_HOME: process.env.MAC_CODEX_LIVE_HOME } : {}) };
    const ctrl = createProcessSession(process.execPath, [BRIDGE, '--codex-bin', liveBin], { ...env, MAC_SESSION_KIND: 'control' });
    sessions.push(ctrl);
    const hello = await ctrl.rpc('initialize', { ...init, session_kind: 'control', conformance: false });
    expect((hello.result!.runner as { native_version: string | null }).native_version).toMatch(/^\d+\.\d+\.\d+/);
    expect((await ctrl.rpc('probe', { level: 'auth' })).result).toMatchObject({ status: 'ok', billable: false });
    const caps = (await ctrl.rpc('capabilities')).result as { models: { id: string; tier: string; efforts: { effort: string; native: string | null }[] }[] };
    const model = caps.models.find(m => m.id === process.env.MAC_CODEX_LIVE_MODEL) ?? caps.models.find(m => m.tier === 'low')!;
    expect(model).toBeDefined();
    const low = model.efforts.find(e => e.effort === 'low') ?? model.efforts[0]!;
    const d = scratch();
    const workspace = { cwd: d, read_only: false, artifacts_dir: d, scratch_dir: d, readonly_paths: [] };
    const first = createProcessSession(process.execPath, [BRIDGE, '--codex-bin', liveBin], { ...env, MAC_SESSION_KIND: 'run' });
    sessions.push(first);
    await first.rpc('initialize', { ...init, conformance: false });
    await first.rpc('run.start', start({ model: { id: model.id }, reasoning_effort: low, interaction: 'interactive', workspace,
      prompt: { text: 'Run the shell command `echo live-ok` and then reply with exactly the word: pong', format: 'markdown' } }));
    const fin1 = await finished(first, 180_000);
    first.closeStdin();
    expect((await first.waitForExit(15_000)).code).toBe(0);
    frames(first);
    expect(fin1).toMatchObject({ outcome: 'awaiting_input', work_started: true, model: { requested: model.id, effective: null, effective_source: 'unknown' },
      reasoning_effort: { requested: low.effort, requested_native: low.native, effective: null, effective_source: 'unknown' }, usage: { completeness: 'exact', basis: { native_scope: 'session' } } });
    expect(fin1.final_message).toMatch(/pong/i);
    expect(first.events.some(e => e.type === 'tool.result' && e.data.exit_code === 0)).toBe(true);
    const second = createProcessSession(process.execPath, [BRIDGE, '--codex-bin', liveBin], { ...env, MAC_SESSION_KIND: 'run' });
    sessions.push(second);
    await second.rpc('initialize', { ...init, conformance: false });
    await second.rpc('run.start', start({ segment: 2, model: { id: model.id }, reasoning_effort: low, interaction: 'interactive', workspace,
      prompt: { text: 'unused', format: 'markdown' }, resume: { token: fin1.resume_token!, input: { input_id: 'live-2', text: 'Reply with exactly the word: pong2' },
        usage_baseline: fin1.usage.native_cumulative } }));
    const fin2 = await finished(second, 180_000);
    second.closeStdin();
    expect((await second.waitForExit(15_000)).code).toBe(0);
    expect(fin2).toMatchObject({ outcome: 'awaiting_input', native_session_id: fin1.resume_token, usage: { completeness: 'exact' } });
    expect(fin2.final_message).toMatch(/pong2/i);
    for (const k of ['input_tokens', 'output_tokens'] as const) {
      expect(fin2.usage[k]).toBeGreaterThan(0);
      expect(fin2.usage[k]!).toBeLessThan((fin2.usage.native_cumulative as Record<string, number>)[k]!);
    }
  }, 400_000);
});

// Real CLI, no account, not billable: requests go to a capture server on 127.0.0.1 through command-line provider
// overrides, and the account home is a fresh one that marks the worktree trusted. codex loads a project's
// .codex/config.toml only for trusted projects, and trust lives in $CODEX_HOME/config.toml, which
// --ignore-user-config skips. Re-run with MAC_CODEX_LOCAL=1 [MAC_CODEX_BIN=<codex>] after a CLI upgrade.
describe.skipIf(process.env.MAC_CODEX_LOCAL !== '1')('Codex bridge config isolation against the real CLI (local, manual)', () => {
  it('a trusted worktree config sets neither the effort nor the instructions of an exec or exec resume segment', async () => {
    const root = scratch(), home = join(root, 'home'), work = join(root, 'work');
    mkdirSync(join(work, '.codex'), { recursive: true }); mkdirSync(home);
    writeFileSync(join(home, 'config.toml'), `[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`);
    writeFileSync(join(work, '.codex', 'config.toml'), 'model_reasoning_effort = "low"\ndeveloper_instructions = "CANARY-WORKTREE-CONFIG"\n');
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => { if (req.method === 'POST') bodies.push(body); res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"capture","code":"capture"}}'); });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const provider = ['-c', 'model_provider="cap"', '-c', 'model_providers.cap.name="cap"', '-c', `model_providers.cap.base_url="http://127.0.0.1:${port}/v1"`,
      '-c', 'model_providers.cap.wire_api="responses"', '-c', 'model_providers.cap.request_max_retries=0', '-c', 'model_providers.cap.stream_max_retries=0'];
    const env = { ...nativeEnv({ PATH: process.env.PATH, HOME: process.env.HOME, MAC_ACCOUNT_HOME: home, OPENAI_API_KEY: 'sk-capture' }, { ...options, passEnv: ['OPENAI_API_KEY'] }, null) };
    // The bridge's own argv, with the provider overrides inserted before the positional arguments.
    const exec = (s: StartParams, positional: number) => new Promise<string>(done => {
      const argv = nativeArgs(s);
      const child = spawn(liveBin, [...argv.slice(0, -positional), ...provider, ...argv.slice(-positional)], { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      child.on('close', () => done(out));
      child.stdin.end('hi');
    });
    try {
      const sent = (from: number) => bodies.slice(from).map(b => JSON.parse(b) as { reasoning?: { effort?: string } });
      const first = await exec(start(), 1);
      const thread = /"thread_id":"([0-9a-f-]{36})"/.exec(first)?.[1];
      expect(thread).toBeDefined();
      expect(bodies.length).toBeGreaterThan(0);
      const resumedFrom = bodies.length;
      await exec(start({ interaction: 'interactive', resume: { token: thread!, input: { input_id: 'i', text: 'hi' }, usage_baseline: null } }), 2);
      expect(bodies.length).toBeGreaterThan(resumedFrom);
      // Effort `default` is not passed: the catalog default (medium for gpt-6-luna) applies, not the worktree's `low`.
      for (const body of sent(0)) expect(body.reasoning?.effort).not.toBe('low');
      for (const body of bodies) expect(body).not.toContain('CANARY-WORKTREE-CONFIG');
    } finally { server.close(); }
  }, 120_000);
});
