import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Finished, Usage } from '../../dist/core/types.js';
import type { RunnerSession } from './adapter.js';
import { ClaudeRunnerAdapter } from './claude-adapter.js';
import { assertTerminalEvents, definePhase1ConformanceSuite } from './runner-phase1.test.js';

// Phase 1 subset for the Claude bridge, offline fixture mode (Runner Protocol §16.8). The shared suite
// runs unchanged against ClaudeRunnerAdapter; the cases below are skipped for a stated reason, and the
// ones that are applicable but hard-code fake-runner values are re-run by bridge-honest variants.
const SUITE = 'Runner Protocol Phase 1 Conformance (claude-bridge, offline fixtures)';
export const excluded: Record<string, string> = {
  'RC-15 & RC-37': 'expects basis.source null, cache_in_input null and fake token values; Claude reports source, cache_in_input=false and cache counters',
  'RC-16, RC-17, RC-18': "expects model.changed evidence 'native_header_model' chosen by the scenario; the bridge names its own evidence",
  'RC-38': 'not applicable: interaction.input is resume, not stdin',
  'RC-39': "expects a resumed interactive segment to end 'completed'; claude -p has no conversation-done signal, so every interactive turn ends awaiting_input",
  'RC-40': 'not applicable: limits.max_steps is not declared',
};
beforeEach(ctx => {
  // Importing the suite module re-registers its fake-runner suites here; they run in runner-phase1.test.ts.
  if (!ctx.task.suite?.name.startsWith(SUITE)) { ctx.skip(); return; }
  if (ctx.task.suite.name === SUITE && Object.keys(excluded).some(id => ctx.task.name.startsWith(`${id}:`))) ctx.skip();
});

definePhase1ConformanceSuite('claude-bridge, offline fixtures', () => new ClaudeRunnerAdapter());

const sessions: RunnerSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) { s.killGroup('SIGKILL'); await s.waitForExit().catch(() => {}); }
});
async function run(adapter: ClaudeRunnerAdapter, start: ReturnType<ClaudeRunnerAdapter['makeStart']>, outcome: Finished['outcome']): Promise<{ s: RunnerSession; fin: Finished }> {
  const s = adapter.spawn({ sessionKind: 'run' }); sessions.push(s);
  await s.rpc('initialize', adapter.makeInit('run'));
  expect((await s.rpc('run.start', start)).result?.accepted).toBe(true);
  await s.waitForEvent(e => e.type === 'run.finished');
  s.closeStdin();
  expect((await s.waitForExit()).code).toBe(0);
  return { s, fin: assertTerminalEvents(s.events, outcome) };
}

describe(`${SUITE}: bridge-honest variants`, () => {
  it('RC-15 & RC-37 (claude): streamed cumulative usage, monotonic, final exact receipt with honest basis', async () => {
    const adapter = new ClaudeRunnerAdapter();
    const { s, fin } = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.usageStream()), 'completed');
    const usages = s.events.filter(e => e.type === 'usage').map(e => e.data as unknown as Usage);
    expect(usages.length).toBeGreaterThanOrEqual(2);
    const series = [...usages, fin.usage];
    for (let i = 1; i < series.length; i++) for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'steps'] as const) {
      expect(series[i]![k]!).toBeGreaterThanOrEqual(series[i - 1]![k]!);
    }
    expect(usages.every(u => u.completeness === 'partial')).toBe(true);
    expect(fin.usage).toMatchObject({ completeness: 'exact', input_tokens: 6, output_tokens: 340, cache_read_tokens: 46152, cache_write_tokens: 6870, native_cost_usd: 0.00200612,
      steps: 3, native_cumulative: null, basis: { native_scope: 'segment', aggregation: 'cumulative', cache_in_input: false, source: 'result.model_usage_since_last_result' } });
  });

  it('RC-16, RC-17, RC-18 (claude): effective model only from native evidence, effort never invented', async () => {
    const adapter = new ClaudeRunnerAdapter();
    const unreported = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.modelAndEffort({ modelEffective: null, effortEffective: null })), 'completed');
    expect(unreported.fin.model).toMatchObject({ requested: adapter.defaultModel, effective: null, effective_source: 'unknown' });
    expect(unreported.s.events.some(e => e.type === 'model.changed')).toBe(false);
    const switched = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.modelChanged({ modelEffective: 'other-model' }),
      { reasoning_effort: { effort: 'high', native: 'high' } }), 'completed');
    const changed = switched.s.events.filter(e => e.type === 'model.changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.data.model).toMatchObject({ effective: 'other-model', effective_source: 'native_reported', evidence: 'system.model_fallback' });
    expect(switched.fin.model).toMatchObject({ requested: adapter.defaultModel, effective: 'other-model', effective_source: 'native_reported' });
    // effort_reporting is 'none': the requested value is recorded, the effective value stays unknown.
    expect(switched.fin.reasoning_effort).toEqual({ requested: 'high', requested_native: 'high', effective_native: null, effective: null, effective_source: 'unknown' });
  });

  it('RC-39 (claude): interactive turns end awaiting_input with a resume token; resume segments report per-segment usage, never negative', async () => {
    const adapter = new ClaudeRunnerAdapter();
    const first = await run(adapter, adapter.makeScenarioStart(adapter.scenarios.interactive(1), { interaction: 'interactive' }), 'awaiting_input');
    expect(first.fin.resume_token).toBe(first.fin.native_session_id);
    expect(first.fin.resume_token).toMatch(/^[0-9a-f-]{36}$/);
    for (const baseline of [null, { input_tokens: 1, output_tokens: 1 }, { input_tokens: 999_999, output_tokens: 999_999 }]) {
      const next = await run(adapter, adapter.makeStart({ segment: 2, interaction: 'interactive', conformance: { scenario: adapter.scenarios.resumeSegment({ inputTokens: 0, outputTokens: 0 }) },
        resume: { token: first.fin.resume_token!, input: { input_id: 'turn-2', text: 'continue' }, usage_baseline: baseline } }), 'awaiting_input');
      expect(next.fin).toMatchObject({ resume_token: first.fin.resume_token, native_session_id: first.fin.resume_token });
      // native_scope is 'segment' (result usage covers one process), so the baseline is not subtracted.
      expect(next.fin.usage).toMatchObject({ input_tokens: 2, output_tokens: 5, cache_read_tokens: 10991, cache_write_tokens: 6430, native_cost_usd: 0.00139861,
        native_cumulative: null, basis: { native_scope: 'segment' } });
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
