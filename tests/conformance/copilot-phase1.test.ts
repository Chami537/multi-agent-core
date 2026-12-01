import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Finished, Usage } from '../../dist/core/types.js';
import type { RunnerSession } from './adapter.js';
import { CopilotRunnerAdapter } from './copilot-adapter.js';
import { assertTerminalEvents, definePhase1ConformanceSuite } from './runner-phase1.test.js';

// Phase 1 subset for the GitHub Copilot CLI bridge, offline fixture mode (Runner Protocol §16.8). The shared
// suite runs unchanged against CopilotRunnerAdapter; the cases below are skipped for a stated reason, and the
// ones that are applicable but hard-code fake-runner values are re-run by bridge-honest variants.
const SUITE = 'Runner Protocol Phase 1 Conformance (copilot-bridge, offline fixtures)';
export const excluded: Record<string, string> = {
  'RC-15 & RC-37': 'expects basis.source null, cache_in_input null and fake token values; Copilot reports a session-scoped usage-output-file receipt with cache_in_input=true, cache counters and credits',
  'RC-16, RC-17, RC-18': "expects a scenario-driven model.changed with evidence 'native_header_model' and effort_reporting per_event; Copilot uses its own evidence names and reports effort from session.usage_checkpoint",
  'RC-27, RC-28, RC-30, RC-36': 'waits for a streamed usage event before cancelling; Copilot declares usage.streaming false and writes token counts only to --usage-output-file at exit',
  'RC-38': 'not applicable: interaction.input is resume, not stdin',
  'RC-39': "expects a resumed segment to end 'completed' with null cache counters; every Copilot resume turn ends awaiting_input and reports cache counters",
  'RC-40': 'not applicable: limits.max_steps is not declared',
};
beforeEach(ctx => {
  // Importing the suite module re-registers its fake-runner suites here; they run in runner-phase1.test.ts.
  if (!ctx.task.suite?.name.startsWith(SUITE)) { ctx.skip(); return; }
  if (ctx.task.suite.name === SUITE && Object.keys(excluded).some(id => ctx.task.name.startsWith(`${id}:`))) ctx.skip();
});

definePhase1ConformanceSuite('copilot-bridge, offline fixtures', () => new CopilotRunnerAdapter());

const sessions: RunnerSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
});
function open(adapter: CopilotRunnerAdapter, env?: Record<string, string>, args?: string[]): RunnerSession {
  const s = adapter.spawn({ sessionKind: 'run', env, args }); sessions.push(s); return s;
}
async function run(adapter: CopilotRunnerAdapter, start: ReturnType<CopilotRunnerAdapter['makeStart']>, outcome: Finished['outcome'],
  env?: Record<string, string>, args?: string[]): Promise<{ s: RunnerSession; fin: Finished }> {
  const s = open(adapter, env, args);
  await s.rpc('initialize', adapter.makeInit('run'));
  expect((await s.rpc('run.start', start)).result?.accepted).toBe(true);
  await s.waitForEvent(e => e.type === 'run.finished');
  s.closeStdin();
  expect((await s.waitForExit()).code).toBe(0);
  return { s, fin: assertTerminalEvents(s.events, outcome) };
}
// ok_simple's usage.json, as segment 1 reported it in native_cumulative.
const turn1Cumulative = { input_tokens: 13361, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 13358,
  extra: { reasoning_tokens: 0, nano_aiu: 167305000, premium_requests: 1, ai_credits_status: 'complete' } };

describe(`${SUITE}: bridge-honest variants`, () => {
  it('RC-15 & RC-37 (copilot): no streamed usage is invented; the usage-file receipt is exact, session-scoped and carries native credits', async () => {
    const adapter = new CopilotRunnerAdapter();
    const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.usageStream()), 'completed');
    expect(s.events.filter(e => e.type === 'usage')).toHaveLength(0);
    expect(fin.usage).toEqual({ input_tokens: 54002, output_tokens: 94, cache_read_tokens: 49373, cache_write_tokens: 4617, completeness: 'exact', native_cost_usd: null,
      steps: 4, turns: 1, extra: { reasoning_tokens: 0, nano_aiu: 111905500, premium_requests: 1, ai_credits_status: 'complete' },
      basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'usage-output-file' },
      native_cumulative: { input_tokens: 54002, output_tokens: 94, cache_read_tokens: 49373, cache_write_tokens: 4617,
        extra: { reasoning_tokens: 0, nano_aiu: 111905500, premium_requests: 1, ai_credits_status: 'complete' } } });
  });

  it('RC-16, RC-17, RC-18 (copilot): model and effort follow native evidence only, never copied from the request', async () => {
    const adapter = new CopilotRunnerAdapter();
    // Auto routing switches from requested 'auto' to 'gpt-6-luna'; effort is reported from session.usage_checkpoint.
    const routed = await run(adapter, adapter.makeScenarioStart('ok_simple'), 'completed');
    expect(routed.s.events[0]!.data.model).toEqual({ requested: 'auto', effective: null, effective_source: 'unknown', auxiliary: [], evidence: null });
    expect(routed.s.events.filter(e => e.type === 'model.changed').map(e => e.data)).toEqual([
      { model: { requested: 'auto', effective: 'gpt-6-luna', effective_source: 'native_reported', auxiliary: [], evidence: 'session.auto_mode_resolved' },
        reasoning_effort: null, reason: 'Copilot Fusion selected GPT-6 Luna because it was the best choice out of the models available in your plan.' },
      { model: null, reasoning_effort: { requested: 'default', requested_native: null, effective_native: 'medium', effective: null, effective_source: 'native_reported' }, reason: null },
    ]);
    // Concrete model with explicit effort maps effective_native back through the catalog (fresh adapter home so paid catalog is queried).
    const paidAdapter = new CopilotRunnerAdapter();
    const paidStub = { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([process.execPath, resolve('tests/conformance/copilot-native-stub.mjs'), '--stub-catalog', 'paid']) };
    const concrete = await run(paidAdapter, paidAdapter.makeScenarioStart({ fixture: 'ok_simple', steps: [
      { op: 'emit', line: { type: 'session.start', data: { sessionId: '<session-id>', selectedModel: 'gpt-6-luna' }, id: 's', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'user.message', data: { content: 'hi' }, id: 'u', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'model.call_start', data: { model: 'gpt-6-luna' }, id: 'm1', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'model.call_finished', data: { outcome: 'success' }, id: 'm2', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'assistant.message', data: { model: 'gpt-6-luna', content: 'OK' }, id: 'a', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'session.usage_checkpoint', data: { promptCacheBreakState: [{ conversation: 'main', models: { 'gpt-6-luna': { reasoning_effort: 'high' } } }] }, id: 'c', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'result', sessionId: '<session-id>', exitCode: 0 }, timestamp: 't' },
    ], usage: false }, { model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'high', native: 'high' } }), 'completed', paidStub);
    expect(concrete.fin.model).toMatchObject({ requested: 'gpt-6-luna', effective: 'gpt-6-luna', effective_source: 'native_reported' });
    expect(concrete.fin.reasoning_effort).toEqual({ requested: 'high', requested_native: 'high', effective_native: 'high', effective: 'high', effective_source: 'native_reported' });
    // Unreported model & effort stay unknown.
    const silent = await run(paidAdapter, paidAdapter.makeScenarioStart({ fixture: 'ok_simple', steps: [
      { op: 'emit', line: { type: 'session.start', data: { sessionId: '<session-id>' }, id: 's', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'user.message', data: { content: 'hi' }, id: 'u', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'assistant.message', data: { content: 'OK' }, id: 'a', timestamp: 't', parentId: null } },
      { op: 'emit', line: { type: 'result', sessionId: '<session-id>', exitCode: 0 }, timestamp: 't' },
    ], usage: false }, { model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'high', native: 'high' } }), 'completed', paidStub);
    expect(silent.s.events.some(e => e.type === 'model.changed')).toBe(false);
    expect(silent.fin.model).toMatchObject({ requested: 'gpt-6-luna', effective: null, effective_source: 'unknown' });
    expect(silent.fin.reasoning_effort).toMatchObject({ effective_native: null, effective: null, effective_source: 'unknown' });
  });

  it('RC-27, RC-28, RC-30, RC-36 (copilot): run.cancel, SIGTERM and stdin EOF each give one cancelled terminal inside the grace and an empty group', async () => {
    const adapter = new CopilotRunnerAdapter();
    // run.cancel against a native that ignores SIGTERM (RC-28), once its first tool call is running.
    const s1 = open(adapter);
    await s1.rpc('initialize', adapter.makeInit('run'));
    await s1.rpc('run.start', adapter.makeScenarioStart(adapter.scenarios.cancelIgnored()));
    await s1.waitForEvent(e => e.type === 'tool.call');
    const t0 = Date.now();
    expect((await s1.rpc('run.cancel', { reason: 'test', grace_s: 2 })).result?.accepted).toBe(true);
    await s1.waitForExit(2_250);
    expect(Date.now() - t0).toBeLessThanOrEqual(2_000);
    const fin1 = assertTerminalEvents(s1.events, 'cancelled');
    expect(fin1).toMatchObject({ error: null, work_started: true, native_exit: { code: null, signal: 'SIGKILL' } });
    expect(s1.isGroupAlive()).toBe(false);
    // SIGTERM to the endpoint with a live grandchild (RC-27, RC-36).
    const s2 = open(adapter);
    await s2.rpc('initialize', adapter.makeInit('run'));
    await s2.rpc('run.start', adapter.makeScenarioStart(adapter.scenarios.okSlowWithChild(10)));
    await s2.waitForEvent(e => e.type === 'message');
    s2.kill('SIGTERM');
    expect((await s2.waitForExit(4_000)).code).toBe(0);
    expect(assertTerminalEvents(s2.events, 'cancelled').error).toBeNull();
    expect(s2.isGroupAlive()).toBe(false);
    // stdin EOF (RC-30): the host is gone, which cancels like SIGTERM.
    const s3 = open(adapter);
    await s3.rpc('initialize', adapter.makeInit('run'));
    await s3.rpc('run.start', adapter.makeScenarioStart(adapter.scenarios.okSlowWithChild(10)));
    await s3.waitForEvent(e => e.type === 'message');
    s3.closeStdin();
    expect((await s3.waitForExit(4_000)).code).toBe(0);
    expect(assertTerminalEvents(s3.events, 'cancelled').error).toBeNull();
    expect(s3.isGroupAlive()).toBe(false);
  });

  it('RC-39 (copilot): interactive turns end awaiting_input with the session id; resume segments subtract the baseline or say unknown', async () => {
    const adapter = new CopilotRunnerAdapter();
    const first = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.interactive(1), { interaction: 'interactive' }), 'awaiting_input');
    expect(first.fin.resume_token).toBe(first.fin.native_session_id);
    expect(first.fin.resume_token).toMatch(/^[0-9a-f-]{36}$/);
    const cases = [
      { label: 'valid_baseline', baseline: turn1Cumulative, session: null, input: 13412, output: 17, cacheRead: 13358, cacheWrite: 51, nanoAiu: 14875500, completeness: 'exact', reset: undefined },
      { label: 'missing_baseline', baseline: null, session: null, input: null, output: null, cacheRead: null, cacheWrite: null, nanoAiu: undefined, completeness: 'unknown', reset: undefined },
      { label: 'counter_reset', baseline: { ...turn1Cumulative, input_tokens: 999_999, output_tokens: 999_999 }, session: null, input: null, output: null, cacheRead: 13358, cacheWrite: 51, nanoAiu: 14875500, completeness: 'unknown',
        reset: ['input_tokens', 'output_tokens'] },
      { label: 'credit_reset', baseline: { ...turn1Cumulative, extra: { ...turn1Cumulative.extra, nano_aiu: 999_999_999 } }, session: null, input: 13412, output: 17, cacheRead: 13358, cacheWrite: 51, nanoAiu: null, completeness: 'unknown',
        reset: ['nano_aiu'] },
      { label: 'missing_credit_baseline', baseline: { ...turn1Cumulative, extra: { reasoning_tokens: 0, premium_requests: 1, ai_credits_status: 'complete' } }, session: null, input: 13412, output: 17, cacheRead: 13358, cacheWrite: 51, nanoAiu: null, completeness: 'unknown',
        reset: undefined },
      { label: 'session_change', baseline: turn1Cumulative, session: '0f000000-0000-4000-8000-000000000000', input: null, output: null, cacheRead: null, cacheWrite: null, nanoAiu: undefined, completeness: 'unknown', reset: undefined },
    ] as const;
    for (const c of cases) {
      const scenario = adapter.scenarios.resumeSegment({ inputTokens: 0, outputTokens: 0, ...(c.session ? { nativeSessionId: c.session } : {}) });
      const { fin } = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario },
        resume: { token: first.fin.resume_token!, input: { input_id: `r-${c.label}`, text: 'continue' }, usage_baseline: c.baseline } }), 'awaiting_input');
      const u: Usage = fin.usage;
      expect(u).toMatchObject({ input_tokens: c.input, output_tokens: c.output, cache_read_tokens: c.cacheRead, cache_write_tokens: c.cacheWrite,
        completeness: c.completeness, basis: { native_scope: 'session', cache_in_input: true, source: 'usage-output-file' } });
      expect(u.native_cumulative).toMatchObject({ input_tokens: 26773, output_tokens: 23, cache_read_tokens: 13358, cache_write_tokens: 13409 });
      expect((u.extra as Record<string, unknown>).nano_aiu).toBe(c.nanoAiu);
      expect((u.extra as Record<string, unknown>).usage_reset).toEqual(c.reset);
      expect(fin.resume_token).toBe(c.session ?? first.fin.resume_token);
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const) if (u[k] !== null) expect(u[k]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe(`${SUITE}: Copilot-specific scenarios`, () => {
  it('effort_rejected and resume_unknown: CLI rejections on stderr fail as invalid_request with work_started false', async () => {
    const adapter = new CopilotRunnerAdapter();
    const effort = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario: 'effort_rejected' },
      resume: { token: '82204485-2196-431b-b154-e610de43ed09', input: { input_id: 'e-1', text: 'go' }, usage_baseline: turn1Cumulative } }), 'failed');
    expect(effort.fin).toMatchObject({ work_started: false, error: { code: 'invalid_request', evidence: { classified_by: 'text_pattern' } },
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, completeness: 'exact' } });

    const missing = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario: 'resume_unknown' },
      resume: { token: '0f000000-0000-4000-8000-0000000000aa', input: { input_id: 'r-1', text: 'go' }, usage_baseline: turn1Cumulative } }), 'failed');
    expect(missing.fin).toMatchObject({ work_started: false, native_session_id: null, resume_token: null,
      error: { code: 'invalid_request', evidence: { classified_by: 'text_pattern' } }, usage: { completeness: 'unknown' } });
  });

  it('RC-08/09: multi-generation catalog snapshots keep validate and run.start consistent across failed or narrower refreshes', async () => {
    const adapter = new CopilotRunnerAdapter();
    const paidEnv = { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([process.execPath, resolve('tests/conformance/copilot-native-stub.mjs'), '--stub-catalog', 'paid']) };
    const noneEnv = { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([process.execPath, resolve('tests/conformance/copilot-native-stub.mjs'), '--stub-catalog', 'none']) };
    const luna = adapter.makeStart({ model: { id: 'gpt-6-luna' }, reasoning_effort: { effort: 'low', native: 'low' }, conformance: { scenario: 'ok_simple' } });

    const wide = adapter.spawn({ sessionKind: 'control', env: paidEnv }); sessions.push(wide);
    await wide.rpc('initialize', adapter.makeInit('control'));
    expect(((await wide.rpc('capabilities')).result as { models: { id: string }[] }).models.map(m => m.id)).toContain('gpt-6-luna');
    expect((await wide.rpc('validate', { start: luna })).result).toMatchObject({ ok: true });

    // A failed refresh keeps prior generations; the failing session keeps its own empty catalog.
    const failing = adapter.spawn({ sessionKind: 'control', env: noneEnv }); sessions.push(failing);
    await failing.rpc('initialize', adapter.makeInit('control'));
    expect(((await failing.rpc('capabilities')).result as { models: unknown[] }).models).toEqual([]);
    expect((await failing.rpc('validate', { start: luna })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });

    // A narrower refresh drops gpt-6-luna, yet run.start still accepts what wide's validate accepted (§7).
    const narrow = adapter.spawn({ sessionKind: 'control' }); sessions.push(narrow);
    await narrow.rpc('initialize', adapter.makeInit('control'));
    expect(((await narrow.rpc('capabilities')).result as { models: { id: string }[] }).models.map(m => m.id)).toEqual(['auto']);
    expect((await narrow.rpc('validate', { start: luna })).result).toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
    expect((await wide.rpc('validate', { start: luna })).result).toMatchObject({ ok: true });
    const started = await run(adapter, luna, 'completed');
    expect(started.fin.outcome).toBe('completed');
  });

  it('SIGTERM mid-tool lets copilot write its partial usage file and exit 143 as cancelled', async () => {
    const adapter = new CopilotRunnerAdapter();
    const s = open(adapter);
    await s.rpc('initialize', adapter.makeInit('run'));
    await s.rpc('run.start', adapter.makeScenarioStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    expect((await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 })).result).toEqual({ accepted: true });
    expect((await s.waitForExit(4_000)).code).toBe(0);
    const fin = assertTerminalEvents(s.events, 'cancelled');
    expect(fin).toMatchObject({ error: null, work_started: true, native_exit: { code: 143, signal: null },
      usage: { input_tokens: 13376, output_tokens: 73, completeness: 'partial', extra: { nano_aiu: 67733500, premium_requests: 1 } } });
    expect(s.isGroupAlive()).toBe(false);
  });
});

describe(`${SUITE}: subset bookkeeping`, () => {
  it('every exclusion names a reason and matches exactly one case the shared suite defines', ctx => {
    const shared = ctx.task.file.tasks.find(t => t.name === SUITE);
    const names = shared && 'tasks' in shared ? shared.tasks.map(t => t.name) : [];
    expect(names.length).toBeGreaterThan(Object.keys(excluded).length);
    for (const [id, reason] of Object.entries(excluded)) {
      expect(names.filter(n => n.startsWith(`${id}:`))).toHaveLength(1);
      expect(reason.length).toBeGreaterThan(20);
    }
  });
});
