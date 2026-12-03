import { afterEach, describe, expect, it } from 'vitest';
import { defaultFakeCapabilities } from '../dist/api/capabilities.js';
import { allocations, cleanup, makeRuntime, prompt, state, workspace } from './helpers/runtime.js';
import { Runtime } from '../dist/core/runtime.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markerPreserver } from './helpers/runtime.js';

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
