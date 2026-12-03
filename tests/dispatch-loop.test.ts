import { afterEach, describe, expect, it } from 'vitest';
import { defaultFakeCapabilities } from '../dist/api/capabilities.js';
import { allocations, cleanup, makeRuntime, markerPreserver, prompt, state, until, workspace } from './helpers/runtime.js';
import { Runtime } from '../dist/core/runtime.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

afterEach(cleanup);

describe('per-account concurrency and capability snapshot limits', () => {
  it('enforces per-account concurrency from registered runner capabilities while allowing other accounts', async () => {
    const caps = defaultFakeCapabilities();
    const accA = structuredClone(caps[0]!.accounts[0]!);
    accA.id = 'acc-a';
    accA.concurrency.limit = 1;
    const accB = structuredClone(caps[0]!.accounts[0]!);
    accB.id = 'acc-b';
    accB.concurrency.limit = 2;
    caps[0]!.accounts = [accA, accB];

    const root = mkdtempSync(join(tmpdir(), 'mac-acct-conc-'));
    const rt = new Runtime({
      root,
      preserve: markerPreserver,
      globalLimit: 6,
      runners: caps,
      timing: { exitMs: 120, killMs: 70, graceMs: 70 },
    });
    allocations.push({ root, runtime: rt });

    const ws = workspace(rt);
    const a1 = rt.create({ account: 'acc-a', workspace: ws, prompt: prompt('ok_slow:0.2') });
    const a2 = rt.create({ account: 'acc-a', workspace: ws, prompt: prompt('ok') });
    const b1 = rt.create({ account: 'acc-b', workspace: ws, prompt: prompt('ok_slow:0.2') });

    rt.start(a1.id);
    // Account acc-a has limit 1 -> second run on acc-a is blocked by capacity, stays queued
    expect(() => rt.start(a2.id)).toThrow('capacity_or_state_unavailable');
    expect(rt.store.get(a2.id).state).toBe('queued');

    // Different account acc-b can still run concurrently within globalLimit
    rt.start(b1.id);
    expect(rt.store.get(b1.id).state).toBe('running');

    await state(rt, a1.id, 'done');
    await state(rt, b1.id, 'done');

    // Once acc-a slot frees up, a2 can start and finish
    rt.start(a2.id);
    await state(rt, a2.id, 'done');
  });

  it('keys per-account concurrency by runner x account so same account id on different runners does not collide', async () => {
    const caps = defaultFakeCapabilities();
    caps[0]!.accounts[0]!.id = 'shared';
    caps[0]!.accounts[0]!.concurrency.limit = 1;
    const second = structuredClone(caps[0]!);
    second.id = 'fake-b';
    second.accounts[0]!.id = 'shared';
    second.accounts[0]!.concurrency.limit = 1;
    caps.push(second);

    const rt = makeRuntime({
      globalLimit: 4,
      runners: caps,
      hostConfig: { 'fake-b': { bridge: 'fake' } },
    });
    const ws = workspace(rt);
    const r1 = rt.create({ runner: 'fake', account: 'shared', workspace: ws, prompt: prompt('ok_slow:0.2') });
    const r2 = rt.create({ runner: 'fake-b', account: 'shared', model: 'fake-high', workspace: ws, prompt: prompt('ok_slow:0.2') });
    const r3 = rt.create({ runner: 'fake', account: 'shared', workspace: ws, prompt: prompt('ok') });

    rt.start(r1.id);
    rt.start(r2.id);
    expect(() => rt.start(r3.id)).toThrow('capacity_or_state_unavailable');

    await state(rt, r1.id, 'done');
    await state(rt, r2.id, 'done');
    rt.start(r3.id);
    await state(rt, r3.id, 'done');
  });
});

describe('Runtime managed dispatch loop', () => {
  it('drains queued runs autonomously respecting per-account concurrency without manual start or tick', async () => {
    const caps = defaultFakeCapabilities();
    const accA = structuredClone(caps[0]!.accounts[0]!);
    accA.id = 'acc-a';
    accA.concurrency.limit = 1;
    const accB = structuredClone(caps[0]!.accounts[0]!);
    accB.id = 'acc-b';
    accB.concurrency.limit = 2;
    caps[0]!.accounts = [accA, accB];

    const rt = makeRuntime({ globalLimit: 4, runners: caps });
    const ws = workspace(rt);
    const a1 = rt.create({ account: 'acc-a', workspace: ws, prompt: prompt('ok_slow:0.15') });
    const a2 = rt.create({ account: 'acc-a', workspace: ws, prompt: prompt('ok_slow:0.15') });
    const a3 = rt.create({ account: 'acc-a', workspace: ws, prompt: prompt('ok') });
    const b1 = rt.create({ account: 'acc-b', workspace: ws, prompt: prompt('ok_slow:0.15') });

    let maxConcurrentA = 0;
    let sawQueuedWhileRunning = false;
    rt.startDispatchLoop(20);
    expect(rt.dispatchLoopActive).toBe(true);

    await until(() => {
      const statesA = [a1.id, a2.id, a3.id].map(id => rt.store.get(id).state);
      const runningA = statesA.filter(s => s === 'running').length;
      if (runningA > maxConcurrentA) maxConcurrentA = runningA;
      if (runningA === 1 && statesA.includes('queued')) sawQueuedWhileRunning = true;
      return [a1.id, a2.id, a3.id, b1.id].every(id => rt.store.get(id).state === 'done');
    }, 10_000);

    await rt.stopDispatchLoop();
    expect(rt.dispatchLoopActive).toBe(false);
    expect(maxConcurrentA).toBe(1);
    expect(sawQueuedWhileRunning).toBe(true);
  });

  it('handles failure, cancellation, and interactive message delivery in the dispatch loop', async () => {
    const caps = defaultFakeCapabilities();
    caps[0]!.accounts[0]!.concurrency.limit = 1;
    const rt = makeRuntime({ globalLimit: 4, runners: caps });
    const ws = workspace(rt);

    const slow = rt.create({ workspace: ws, prompt: prompt('ignore_term') });
    const interactive = rt.create({ workspace: ws, inputMode: 'resume', prompt: prompt('interactive:1') });
    const failRun = rt.create({ workspace: ws, prompt: prompt('fail') });
    const cancelQueued = rt.create({ workspace: ws, prompt: prompt('ok') });

    rt.stop(cancelQueued.id, 'cancel');
    expect(rt.store.get(cancelQueued.id).state).toBe('cancelled');

    rt.startDispatchLoop(20);
    await until(() => rt.store.get(slow.id).state === 'running', 5_000);
    // Overflow runs stay queued while slow holds the single account slot
    expect(rt.store.get(interactive.id).state).toBe('queued');
    expect(rt.store.get(failRun.id).state).toBe('queued');

    rt.stop(slow.id, 'cancel');
    await until(() => rt.store.get(slow.id).state === 'cancelled', 5_000);
    await until(() => rt.store.get(interactive.id).state === 'waiting', 5_000);
    await until(() => rt.store.get(failRun.id).state === 'failed', 5_000);
    expect(rt.store.get(failRun.id).reason).toBe('task_failed');

    rt.message(interactive.id, 'm-1', 'go');
    await until(() => rt.store.get(interactive.id).state === 'done', 5_000);

    await rt.stopDispatchLoop();
  });

  it('transitions deterministic pre-launch errors to failed (T13) without blocking subsequent queued runs', async () => {
    const caps = defaultFakeCapabilities();
    const claude = structuredClone(caps[0]!);
    claude.id = 'claude';
    claude.accounts[0]!.id = 'claude-missing';
    claude.accounts[0]!.models[0]!.id = 'claude-m';
    caps.push(claude);

    const rt = makeRuntime({ globalLimit: 4, runners: caps, hostConfig: {} });
    const ws = workspace(rt);
    const bad = rt.create({ runner: 'claude', account: 'claude-missing', model: 'claude-m', workspace: ws, prompt: 'hi' });
    const good = rt.create({ runner: 'fake', workspace: ws, prompt: prompt('ok') });

    rt.startDispatchLoop(20);
    await until(() => rt.store.get(bad.id).state === 'failed' && rt.store.get(good.id).state === 'done', 5_000);
    await rt.stopDispatchLoop();

    expect(rt.store.get(bad.id).reason).toBe('launch_failed');
    expect(rt.store.get(good.id).state).toBe('done');
  });
});
