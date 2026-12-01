import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Finished, Usage } from '../../dist/core/types.js';
import type { RunnerSession } from './adapter.js';
import { CodexRunnerAdapter } from './codex-adapter.js';
import { assertTerminalEvents, definePhase1ConformanceSuite } from './runner-phase1.test.js';

// Phase 1 subset for the Codex bridge, offline fixture mode (Runner Protocol §16.8). The shared suite
// runs unchanged against CodexRunnerAdapter; the cases below are skipped for a stated reason, and the
// ones that are applicable but hard-code fake-runner values are re-run by bridge-honest variants.
const SUITE = 'Runner Protocol Phase 1 Conformance (codex-bridge, offline fixtures)';
export const excluded: Record<string, string> = {
  'RC-15 & RC-37': 'expects basis.source null, cache_in_input null and fake token values; Codex reports a session-scoped receipt with cache counters, and only at turn end',
  'RC-16, RC-17, RC-18': "expects a scenario-driven model.changed with evidence 'native_header_model'; codex exec --json never reports the model (model_reporting none)",
  'RC-27, RC-28, RC-30, RC-36': 'waits for a streamed usage event before cancelling; Codex declares usage.streaming false and has no usage before turn.completed',
  'RC-38': 'not applicable: interaction.input is resume, not stdin',
  'RC-39': "expects a resumed segment to end 'completed' with null cache counters; every exec turn ends awaiting_input and reports cache counters",
  'RC-40': 'not applicable: limits.max_steps is not declared',
};
beforeEach(ctx => {
  // Importing the suite module re-registers its fake-runner suites here; they run in runner-phase1.test.ts.
  if (!ctx.task.suite?.name.startsWith(SUITE)) { ctx.skip(); return; }
  if (ctx.task.suite.name === SUITE && Object.keys(excluded).some(id => ctx.task.name.startsWith(`${id}:`))) ctx.skip();
});

definePhase1ConformanceSuite('codex-bridge, offline fixtures', () => new CodexRunnerAdapter());

const sessions: RunnerSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
});
function open(adapter: CodexRunnerAdapter): RunnerSession { const s = adapter.spawn({ sessionKind: 'run' }); sessions.push(s); return s; }
async function run(adapter: CodexRunnerAdapter, start: ReturnType<CodexRunnerAdapter['makeStart']>, outcome: Finished['outcome']): Promise<{ s: RunnerSession; fin: Finished }> {
  const s = open(adapter);
  await s.rpc('initialize', adapter.makeInit('run'));
  expect((await s.rpc('run.start', start)).result?.accepted).toBe(true);
  await s.waitForEvent(e => e.type === 'run.finished');
  s.closeStdin();
  expect((await s.waitForExit()).code).toBe(0);
  return { s, fin: assertTerminalEvents(s.events, outcome) };
}
const turn2Cumulative = { input_tokens: 84675, output_tokens: 252, cache_read_tokens: 76288, cache_write_tokens: 0, extra: { reasoning_output_tokens: 0 } };

describe(`${SUITE}: bridge-honest variants`, () => {
  it('RC-15 & RC-37 (codex): no streamed usage is invented; the turn receipt is exact, cumulative and honest about its basis', async () => {
    const adapter = new CodexRunnerAdapter();
    const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.usageStream()), 'completed');
    expect(s.events.filter(e => e.type === 'usage')).toHaveLength(0);
    expect(fin.usage).toMatchObject({ completeness: 'exact', input_tokens: 55964, output_tokens: 174, cache_read_tokens: 48256, cache_write_tokens: 0, native_cost_usd: null,
      steps: null, turns: 1, basis: { native_scope: 'session', aggregation: 'cumulative', cache_in_input: true, source: 'turn.completed.usage' } });
    expect(fin.usage.native_cumulative).toMatchObject({ input_tokens: 55964, output_tokens: 174 });
  });

  it('RC-16, RC-17, RC-18 (codex): model and effort stay unknown, never copied from the request, and no model.changed is fabricated', async () => {
    const adapter = new CodexRunnerAdapter();
    for (const reasoning_effort of [{ effort: 'default', native: null }, { effort: 'high', native: 'high' }]) {
      const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.modelChanged({ modelEffective: 'other-model' }), { reasoning_effort }), 'completed');
      expect(s.events.some(e => e.type === 'model.changed')).toBe(false);
      expect(fin.model).toEqual({ requested: adapter.defaultModel, effective: null, effective_source: 'unknown', auxiliary: [], evidence: null });
      expect(fin.reasoning_effort).toEqual({ requested: reasoning_effort.effort, requested_native: reasoning_effort.native, effective_native: null, effective: null, effective_source: 'unknown' });
    }
  });

  it('RC-27, RC-28, RC-30, RC-36 (codex): run.cancel, SIGTERM and stdin EOF each give one cancelled terminal inside the grace and an empty group', async () => {
    const adapter = new CodexRunnerAdapter();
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

  it('RC-39 (codex): interactive turns end awaiting_input with the thread id; resume segments subtract the baseline or say unknown', async () => {
    const adapter = new CodexRunnerAdapter();
    const first = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.interactive(1), { interaction: 'interactive' }), 'awaiting_input');
    expect(first.fin.resume_token).toBe(first.fin.native_session_id);
    expect(first.fin.resume_token).toMatch(/^[0-9a-f-]{36}$/);
    const cases = [
      { label: 'valid_baseline', baseline: turn2Cumulative, session: null, input: 55837, output: 137, completeness: 'exact', reset: undefined },
      { label: 'missing_baseline', baseline: null, session: null, input: null, output: null, completeness: 'unknown', reset: undefined },
      { label: 'counter_reset', baseline: { ...turn2Cumulative, input_tokens: 999_999, output_tokens: 999_999 }, session: null, input: null, output: null, completeness: 'unknown',
        reset: ['input_tokens', 'output_tokens'] },
      { label: 'session_change', baseline: turn2Cumulative, session: '01a22fe9-0000-7000-8000-000000000000', input: null, output: null, completeness: 'unknown', reset: undefined },
    ] as const;
    for (const c of cases) {
      const scenario = adapter.scenarios.resumeSegment({ inputTokens: 0, outputTokens: 0, ...(c.session ? { nativeSessionId: c.session } : {}) });
      const { fin } = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario },
        resume: { token: first.fin.resume_token!, input: { input_id: `r-${c.label}`, text: 'continue' }, usage_baseline: c.baseline } }), 'awaiting_input');
      const u: Usage = fin.usage;
      expect(u).toMatchObject({ input_tokens: c.input, output_tokens: c.output, completeness: c.completeness, basis: { native_scope: 'session' } });
      expect(u.native_cumulative).toMatchObject({ input_tokens: 140512, output_tokens: 389 });
      expect((u.extra as Record<string, unknown>).usage_reset).toEqual(c.reset);
      expect(fin.resume_token).toBe(c.session ?? first.fin.resume_token);
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const) if (u[k] !== null) expect(u[k]).toBeGreaterThanOrEqual(0);
    }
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
