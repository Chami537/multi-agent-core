import { canonicalJson, sha256Hex } from '../api/protocol.js';

export const TASK_CLASSES = ['mechanical', 'standard', 'complex', 'expert'] as const;
export const TIERS = ['low', 'mid', 'high'] as const;
export const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const OVERRIDE_BOUNDS = ['tier_floor', 'tier_ceiling', 'effort_floor', 'effort_ceiling', 'uncontrolled_effort'] as const;
export type TaskClass = typeof TASK_CLASSES[number];
export type OverrideBound = typeof OVERRIDE_BOUNDS[number];
export interface Bound { floor: string; ceiling: string }
export interface Rule {
  tier: Bound; effort: Bound; uncontrolled_effort: 'allow' | 'deny'; on_effective_breach: 'alert' | 'pause';
}
export interface ClassRule extends Rule { task_class: TaskClass; runners: Record<string, Partial<Rule>> }
export interface ModelPolicy { id: string; version: number; sha256: string; activated_at: string; classes: ClassRule[] }
export type ModelPolicyInput = Omit<ModelPolicy, 'sha256'> & { sha256?: string };
export interface PolicyOverride { bounds: OverrideBound[]; override_reason: string }

function object(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function invalid(): never { throw new Error('MODEL_POLICY_CONFIG_INVALID'); }
function keys(v: Record<string, unknown>, allowed: string[]): void { if (Object.keys(v).some(k => !allowed.includes(k))) invalid(); }
function bound(v: unknown, ladder: readonly string[]): void {
  if (!object(v)) invalid();
  keys(v, ['floor', 'ceiling']);
  if (typeof v.floor !== 'string' || typeof v.ceiling !== 'string' || !ladder.includes(v.floor) || !ladder.includes(v.ceiling) || ladder.indexOf(v.floor) > ladder.indexOf(v.ceiling)) invalid();
}
function rule(v: Record<string, unknown>, partial = false): void {
  if (!partial || v.tier !== undefined) bound(v.tier, TIERS);
  if (!partial || v.effort !== undefined) bound(v.effort, EFFORT_LADDER);
  if ((!partial || v.uncontrolled_effort !== undefined) && (typeof v.uncontrolled_effort !== 'string' || !['allow', 'deny'].includes(v.uncontrolled_effort))) invalid();
  if ((!partial || v.on_effective_breach !== undefined) && (typeof v.on_effective_breach !== 'string' || !['alert', 'pause'].includes(v.on_effective_breach))) invalid();
}

/** Validated, detached snapshot; never supplies a deployment policy. */
export function loadModelPolicy(input: unknown, runnerIds: readonly string[]): ModelPolicy {
  if (!object(input)) invalid();
  keys(input, ['id', 'version', 'sha256', 'activated_at', 'classes']);
  if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.id)
    || !Number.isSafeInteger(input.version) || Number(input.version) < 1
    || typeof input.activated_at !== 'string' || !/^\d{4}-\d\d-\d\dT.*Z$/.test(input.activated_at) || !Number.isFinite(Date.parse(input.activated_at))
    || !Array.isArray(input.classes) || input.classes.length !== TASK_CLASSES.length) invalid();
  for (const c of input.classes) {
    if (!object(c)) invalid();
    keys(c, ['task_class', 'tier', 'effort', 'uncontrolled_effort', 'on_effective_breach', 'runners']);
    if (!TASK_CLASSES.includes(c.task_class as TaskClass) || !object(c.runners)) invalid();
    rule(c);
    for (const [runner, delta] of Object.entries(c.runners)) {
      if (!runnerIds.includes(runner) || !object(delta)) invalid();
      keys(delta, ['tier', 'effort', 'uncontrolled_effort', 'on_effective_breach']);
      rule(delta, true); rule({ ...c, ...delta });
    }
  }
  const inputClasses = input.classes as ClassRule[];
  const classes = TASK_CLASSES.map(tc => {
    const matches = inputClasses.filter((c: ClassRule) => c.task_class === tc);
    if (matches.length !== 1) invalid();
    return structuredClone(matches[0]) as ClassRule;
  });
  const sha256 = sha256Hex(canonicalJson({ classes }));
  if (input.sha256 !== undefined && input.sha256 !== sha256) invalid();
  return { id: input.id, version: Number(input.version), activated_at: input.activated_at, classes, sha256 };
}

export function effectiveRule(policy: ModelPolicy, taskClass: TaskClass, runner: string): Rule {
  const c = policy.classes.find(c => c.task_class === taskClass)!;
  const { tier, effort, uncontrolled_effort, on_effective_breach } = { ...c, ...c.runners[runner] };
  return structuredClone({ tier, effort, uncontrolled_effort, on_effective_breach });
}
