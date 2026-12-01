import { describe, expect, it } from 'vitest';
import { loadModelPolicy, effectiveRule } from '../dist/core/model-policy.js';

export const policyInput = () => ({
  id: 'test-policy', version: 1, activated_at: '2026-12-01T00:00:00.000Z',
  classes: ['mechanical', 'standard', 'complex', 'expert'].map(task_class => ({
    task_class, tier: { floor: 'mid', ceiling: 'high' }, effort: { floor: 'medium', ceiling: 'high' },
    uncontrolled_effort: 'deny', on_effective_breach: 'pause', runners: {},
  })),
});

describe('§19.3 policy configuration', () => {
  it('S-49(a): orders classes before JCS hashing, independent of input key/order', () => {
    const input = policyInput();
    const a = loadModelPolicy(input, ['fake']);
    const b = loadModelPolicy({ ...input, classes: [...input.classes].reverse() }, ['fake']);
    expect(a.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(a).toEqual(b);
    expect(a.classes.map(c => c.task_class)).toEqual(['mechanical', 'standard', 'complex', 'expert']);
    input.classes[0].tier.floor = 'low';
    expect(a.classes[0].tier.floor).toBe('mid');
  });
  it.each([
    (p: any) => p.classes.pop(),
    (p: any) => p.classes.push(p.classes[0]),
    (p: any) => { p.classes[0].tier.floor = 'high'; p.classes[0].tier.ceiling = 'low'; },
    (p: any) => p.classes[0].effort.floor = 'default',
    (p: any) => p.classes[0].unexpected = true,
    (p: any) => p.classes[0].runners.other = {},
    (p: any) => p.classes[0].runners.fake = { effort: { floor: 'max', ceiling: 'high' } },
    (p: any) => p.classes[0].runners.fake = { typo: true },
    (p: any) => p.version = 0,
    (p: any) => p.id = 'Bad Slug',
    (p: any) => p.activated_at = 'yesterday',
    (p: any) => p.classes[0].on_effective_breach = 'ignore',
    (p: any) => p.extra = true,
  ])('S-49(a): refuses invalid configuration %#', mutate => {
    const p = policyInput(); mutate(p);
    expect(() => loadModelPolicy(p, ['fake'])).toThrow('MODEL_POLICY_CONFIG_INVALID');
  });
  it('S-44(e): merges a runner delta by field', () => {
    const p: any = policyInput();
    p.classes[0].runners.fake = { tier: { floor: 'low', ceiling: 'mid' }, on_effective_breach: 'alert' };
    const loaded = loadModelPolicy(p, ['fake']);
    expect(effectiveRule(loaded, 'mechanical', 'fake')).toEqual({
      tier: { floor: 'low', ceiling: 'mid' }, effort: { floor: 'medium', ceiling: 'high' },
      uncontrolled_effort: 'deny', on_effective_breach: 'alert',
    });
    expect(effectiveRule(loaded, 'mechanical', 'other').tier.floor).toBe('mid');
  });
});
