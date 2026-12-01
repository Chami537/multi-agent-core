import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Finished, Usage } from '../../dist/core/types.js';
import type { RunnerSession } from './adapter.js';
import { AntigravityRunnerAdapter } from './antigravity-adapter.js';
import { assertTerminalEvents, definePhase1ConformanceSuite } from './runner-phase1.test.js';

// Phase 1 subset for the Antigravity bridge, offline fixture mode (Runner Protocol §16.8). The shared suite
// runs unchanged against AntigravityRunnerAdapter; the cases below are skipped for a stated reason, and the
// ones that are applicable but hard-code fake-runner values are re-run by bridge-honest variants.
const SUITE = 'Runner Protocol Phase 1 Conformance (antigravity-bridge, offline fixtures)';
export const excluded: Record<string, string> = {
  'RC-15 & RC-37': 'expects basis.source null, cache_in_input null, null cache counters and fake token values; agy reports cache reads and a conversation-scoped receipt',
  'RC-16, RC-17, RC-18': "expects a scenario-driven model.changed with evidence 'native_header_model'; agy print mode never reports the model it ran (model_reporting none)",
  'RC-38': 'not applicable: interaction.input is resume, not stdin',
  'RC-39': "expects a resumed segment to end 'completed' with null cache counters; every agy turn ends awaiting_input and reports cache reads",
  'RC-40': 'not applicable: limits.max_steps is not declared',
};
beforeEach(ctx => {
  // Importing the suite module re-registers its fake-runner suites here; they run in runner-phase1.test.ts.
  if (!ctx.task.suite?.name.startsWith(SUITE)) { ctx.skip(); return; }
  if (ctx.task.suite.name === SUITE && Object.keys(excluded).some(id => ctx.task.name.startsWith(`${id}:`))) ctx.skip();
});

definePhase1ConformanceSuite('antigravity-bridge, offline fixtures', () => new AntigravityRunnerAdapter());

const sessions: RunnerSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
});
function open(adapter: AntigravityRunnerAdapter): RunnerSession { const s = adapter.spawn({ sessionKind: 'run' }); sessions.push(s); return s; }
async function run(adapter: AntigravityRunnerAdapter, start: ReturnType<AntigravityRunnerAdapter['makeStart']>, outcome: Finished['outcome']): Promise<{ s: RunnerSession; fin: Finished }> {
  const s = open(adapter);
  await s.rpc('initialize', adapter.makeInit('run'));
  expect((await s.rpc('run.start', start)).result?.accepted).toBe(true);
  await s.waitForEvent(e => e.type === 'run.finished');
  s.closeStdin();
  expect((await s.waitForExit()).code).toBe(0);
  return { s, fin: assertTerminalEvents(s.events, outcome) };
}
// ok_tools' result.usage, as the first segment reported it in native_cumulative.
const turn1Cumulative = { input_tokens: 19000, output_tokens: 441, cache_read_tokens: 33252, cache_write_tokens: null, extra: { thinking_tokens: 242 } };

describe(`${SUITE}: bridge-honest variants`, () => {
  it('RC-15 & RC-37 (antigravity): usage streams once per model call, monotonic and segment-scoped; the receipt is exact and no smaller', async () => {
    const adapter = new AntigravityRunnerAdapter();
    // Replayed with a delay per line, so the stream spans real time as a live turn would.
    const { s, fin } = await run(adapter, adapter.makeScenarioStart({ fixture: 'ok_tools', steps: [{ op: 'replay', delay_ms: 40 }, { op: 'exit', code: 0 }] }), 'completed');
    const usageEvents = s.events.filter(e => e.type === 'usage'), usages = usageEvents.map(e => e.data as unknown as Usage);
    expect(usages.map(u => u.steps)).toEqual([1, 2, 3, 4, 5]);
    for (const u of usages) expect(u).toMatchObject({ completeness: 'partial', cache_write_tokens: null, native_cost_usd: null,
      basis: { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: 'step_update.usage' }, native_cumulative: null });
    for (let i = 1; i < usages.length; i++) for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens'] as const) expect(usages[i]![k]!).toBeGreaterThanOrEqual(usages[i - 1]![k]!);
    const finishedAt = s.eventTimes[s.events.findIndex(e => e.type === 'run.finished')]!;
    expect(finishedAt - s.eventTimes[s.events.indexOf(usageEvents[0]!)]!).toBeGreaterThanOrEqual(200);
    expect(fin.usage).toMatchObject({ completeness: 'exact', input_tokens: 19000, output_tokens: 441, cache_read_tokens: 33252, cache_write_tokens: null, native_cost_usd: null,
      steps: 5, turns: 1, basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: false, source: 'result.usage' } });
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens'] as const) expect(fin.usage[k]!).toBeGreaterThanOrEqual(usages.at(-1)![k]!);
  });

  it('RC-16, RC-17, RC-18 (antigravity): model and effort stay unknown, never copied from the request or init.model, and no model.changed is fabricated', async () => {
    const adapter = new AntigravityRunnerAdapter();
    for (const reasoning_effort of [{ effort: 'default', native: null }, { effort: 'high', native: 'high' }]) {
      const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.modelChanged({ modelEffective: 'other-model' }), { reasoning_effort }), 'completed');
      expect(s.events.some(e => e.type === 'model.changed')).toBe(false);
      expect(s.events[0]!.data).toMatchObject({ model: { effective: null, effective_source: 'unknown' } });
      expect(fin.model).toEqual({ requested: adapter.defaultModel, effective: null, effective_source: 'unknown', auxiliary: [], evidence: null });
      expect(fin.reasoning_effort).toEqual({ requested: reasoning_effort.effort, requested_native: reasoning_effort.native, effective_native: null, effective: null, effective_source: 'unknown' });
    }
  });

  it('RC-39 (antigravity): interactive turns end awaiting_input with the conversation id; resume segments subtract the baseline or say unknown', async () => {
    const adapter = new AntigravityRunnerAdapter();
    const first = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.interactive(1), { interaction: 'interactive' }), 'awaiting_input');
    expect(first.fin.resume_token).toBe(first.fin.native_session_id);
    expect(first.fin.resume_token).toMatch(/^[0-9a-f-]{36}$/);
    const cases = [
      // The three reported counters subtract; cache_write_tokens is null on both sides, so §11.1 rule 4 makes it unknown.
      { label: 'valid_baseline', baseline: turn1Cumulative, session: null, input: 6777, output: 223, completeness: 'unknown', reset: undefined },
      { label: 'missing_baseline', baseline: null, session: null, input: null, output: null, completeness: 'unknown', reset: undefined },
      { label: 'counter_reset', baseline: { ...turn1Cumulative, input_tokens: 999_999, output_tokens: 999_999 }, session: null, input: null, output: null, completeness: 'unknown',
        reset: ['input_tokens', 'output_tokens'] },
      { label: 'session_change', baseline: turn1Cumulative, session: '0f000000-0000-4000-8000-000000000000', input: null, output: null, completeness: 'unknown', reset: undefined },
    ] as const;
    for (const c of cases) {
      const scenario = adapter.scenarios.resumeSegment({ inputTokens: 0, outputTokens: 0, ...(c.session ? { nativeSessionId: c.session } : {}) });
      const { fin } = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario },
        resume: { token: first.fin.resume_token!, input: { input_id: `r-${c.label}`, text: 'continue' }, usage_baseline: c.baseline } }), 'awaiting_input');
      const u: Usage = fin.usage;
      expect(u).toMatchObject({ input_tokens: c.input, output_tokens: c.output, completeness: c.completeness, basis: { native_scope: 'session' } });
      expect(u.native_cumulative).toMatchObject({ input_tokens: 25777, output_tokens: 664 });
      expect((u.extra as Record<string, unknown>).usage_reset).toEqual(c.reset);
      expect(fin.resume_token).toBe(c.session ?? first.fin.resume_token);
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const) if (u[k] !== null) expect(u[k]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe(`${SUITE}: Antigravity-specific scenarios`, () => {
  it('a native SIGTERM is answered by agy with an interrupted result: the run is cancelled, not failed, and keeps its usage as partial', async () => {
    const adapter = new AntigravityRunnerAdapter();
    const s = open(adapter);
    await s.rpc('initialize', adapter.makeInit('run'));
    await s.rpc('run.start', adapter.makeScenarioStart('cancel_midtool'));
    await s.waitForEvent(e => e.type === 'tool.call');
    expect((await s.rpc('run.cancel', { reason: 'supervisor', grace_s: 2 })).result).toEqual({ accepted: true });
    expect((await s.waitForExit(4_000)).code).toBe(0);
    const fin = assertTerminalEvents(s.events, 'cancelled');
    expect(fin).toMatchObject({ error: null, work_started: true, native_exit: { code: 1, signal: null }, usage: { input_tokens: 9966, completeness: 'partial' } });
    expect(s.isGroupAlive()).toBe(false);
  });

  it('validate judges against the catalog capabilities reported for this account, and refuses an effort the family does not offer', async () => {
    const adapter = new AntigravityRunnerAdapter();
    const ctrl = adapter.spawn({ sessionKind: 'control' }); sessions.push(ctrl);
    await ctrl.rpc('initialize', adapter.makeInit('control'));
    const caps = (await ctrl.rpc('capabilities')).result as { models: { id: string; efforts: { effort: string; native: string | null }[]; default_effort: string }[] };
    expect(caps.models).toEqual([expect.objectContaining({ id: 'gemini-4-hydrogen', default_effort: 'high',
      efforts: ['default', 'low', 'medium', 'high', 'xhigh'].map(e => ({ effort: e, native: e === 'default' ? null : e })) })]);
    const other = adapter.spawn({ sessionKind: 'run' }); sessions.push(other);
    await other.rpc('initialize', adapter.makeInit('run'));
    expect((await other.rpc('validate', { start: adapter.makeStart({ reasoning_effort: { effort: 'max', native: 'max' } }) })).result)
      .toMatchObject({ ok: false, violations: [{ rule: 'EFFORT_UNSUPPORTED', path: 'reasoning_effort.effort' }] });
    expect((await other.rpc('validate', { start: adapter.makeStart({ model: { id: 'gemini-4-hydrogen-xhigh' } }) })).result)
      .toMatchObject({ ok: false, violations: [{ rule: 'MODEL_UNKNOWN' }] });
  });

  it('a pre-work failure before any conversation exists still opens with session.started and reports zero native usage as exact', async () => {
    const adapter = new AntigravityRunnerAdapter();
    const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.preWorkFail({ code: 'model_unavailable' })), 'failed');
    expect(s.events.map(e => e.type)).toEqual(['session.started', 'run.finished']);
    expect(fin).toMatchObject({ work_started: false, native_session_id: null, error: { code: 'model_unavailable' },
      usage: { input_tokens: 0, completeness: 'exact', basis: { native_scope: 'segment' }, native_cumulative: null } });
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
