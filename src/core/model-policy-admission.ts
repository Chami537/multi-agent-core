import type { Violation, WarningItem } from '../api/types.js';
import { ulid } from '../api/protocol.js';
import { effectiveRule, EFFORT_LADDER, TIERS, type ModelPolicy, type OverrideBound, type PolicyOverride, type Rule, type TaskClass } from './model-policy.js';

export interface RequestedPlacement { placement: string; runner: string; account: string | null; model: string; reasoning_effort: string }
export interface AdmissionPlacement extends RequestedPlacement { tiers: string[]; controlled: boolean[]; path: string }
export interface PlacementDecision extends Omit<RequestedPlacement, 'model'> {
  tiers: string[]; rule: Rule; result: { tier: string; effort: string }; overridden: OverrideBound[];
}
export interface PolicyDecision {
  decision_id: string; previous_decision_id: string | null; outcome: 'admitted' | 'admitted_with_override';
  operation: 'create' | 'append' | 'patch' | 'continue' | 'auto_continue' | 'batch_adjust';
  policy: Pick<ModelPolicy, 'id' | 'version' | 'sha256'>; placements: PlacementDecision[];
  override: (PolicyOverride & { by: string; at: string; carried_from: string | null }) | null;
  decided_at: string; decided_by: string; warnings: WarningItem[];
}
export interface ModelPolicyRecord {
  task_class: TaskClass | null;
  requested: { placements: RequestedPlacement[]; policy_override: PolicyOverride | null; policy_override_source: 'request' | 'carried' | 'removed' | 'none' } | null;
  policy_decision: PolicyDecision | null;
  effective: PolicyEffective | null;
}
export type Check = 'consistent' | 'divergent' | 'out_of_policy' | 'unverified' | 'pending' | 'not_applicable';
export interface Worst { check: Check; reason: string | null; segment: number | null }
export interface DimensionCheck {
  effective: string | null; source: 'runner_reported' | 'unknown'; check: Check; reason: string | null; worst: Worst;
  tier?: string | null; effective_native?: string | null;
}
export interface PolicyEffective {
  decision_id: string; segment: number | null; placement: string | null;
  admitted: { model: string; tier: string; reasoning_effort: string } | null;
  admitted_range: { tier: { min: string; max: string }; effort: { min: string; max: string } | null } | null;
  model: DimensionCheck; reasoning_effort: DimensionCheck; check: Check;
  action: 'none' | 'alerted' | 'paused'; checked_at: string | null;
}
export const emptyPolicyRecord = (): ModelPolicyRecord => ({ task_class: null, requested: null, policy_decision: null, effective: null });
export function pendingEffective(id: string): PolicyEffective {
  const dimension = (): DimensionCheck => ({ effective: null, source: 'unknown', check: 'pending', reason: null, worst: { check: 'pending', reason: null, segment: null } });
  return { decision_id: id, segment: null, placement: null, admitted: null, admitted_range: null, model: { ...dimension(), tier: null }, reasoning_effort: { ...dimension(), effective_native: null }, check: 'pending', action: 'none', checked_at: null };
}

export function evaluateModelPolicy(params: {
  policy: ModelPolicy; taskClass: unknown; placements: AdmissionPlacement[];
  override: unknown; previous: ModelPolicyRecord | null; origin: PolicyDecision | null;
  decide: boolean; by: string; operation: PolicyDecision['operation']; now: number;
  classPath?: string; overridePath?: string; decisionId?: string; warnings?: WarningItem[];
}): { violations: Violation[]; record: ModelPolicyRecord } {
  const { policy, placements, previous, origin, now, by } = params;
  const taskClass = params.taskClass as TaskClass | null;
  const policyRef = { id: policy.id, version: policy.version };
  const violations: Violation[] = [];
  const add = (rule: string, path: string, fields: Record<string, unknown> = {}): Violation => {
    const v: Violation = { rule, path, kind: 'policy', message: rule, task_class: taskClass ?? null, policy: policyRef, ...fields };
    violations.push(v); return v;
  };
  const basePath = placements[0]?.path ?? '';
  const path = (field: string) => basePath ? `${basePath}.${field}` : field;
  if (!taskClass) add('MODEL_POLICY_UNCLASSIFIED', params.classPath ?? path('task_class'));
  const explicit = params.override !== undefined;
  const priorOverride = previous?.policy_decision?.override ?? null;
  const override = (explicit ? params.override : priorOverride) as PolicyOverride | null;
  const overridePath = params.overridePath ?? path('policy_override');
  const decisions: PlacementDecision[] = [];
  const breaches: { violation: Violation; bound: OverrideBound; placement: PlacementDecision }[] = [];
  if (taskClass) for (const p of placements) {
    const tiers = TIERS.filter(t => p.tiers.includes(t));
    const rule = effectiveRule(policy, taskClass, p.runner);
    const d: PlacementDecision = { placement: p.placement, runner: p.runner, account: p.account, tiers, reasoning_effort: p.reasoning_effort, rule, result: { tier: 'within', effort: 'within' }, overridden: [] };
    decisions.push(d);
    if (!tiers.length) continue;
    const propPath = (f: string) => p.path ? `${p.path}.${f}` : f;
    const breach = (name: string, b: OverrideBound, dimension: string, value: string, bound: unknown) => {
      const v: Violation = { rule: `MODEL_POLICY_${name}`, kind: 'policy', path: propPath(dimension === 'tier' ? 'model' : 'reasoning_effort'), message: `MODEL_POLICY_${name}`, task_class: taskClass, policy: policyRef, placement: p.placement, dimension, value, bound, override_bound: b, ...(dimension === 'tier' ? { tiers } : {}) };
      breaches.push({ violation: v, bound: b, placement: d });
    };
    const below = TIERS.indexOf(tiers[0]!) < TIERS.indexOf(rule.tier.floor as typeof TIERS[number]);
    const above = TIERS.indexOf(tiers.at(-1)!) > TIERS.indexOf(rule.tier.ceiling as typeof TIERS[number]);
    d.result.tier = below && above ? 'both' : below ? 'below_floor' : above ? 'above_ceiling' : 'within';
    if (below) breach('TIER_BELOW_FLOOR','tier_floor','tier',tiers[0]!,rule.tier);
    if (above) breach('TIER_ABOVE_CEILING','tier_ceiling','tier',tiers.at(-1)!,rule.tier);
    const effort = p.reasoning_effort;
    if (effort === 'default') {
      if (p.controlled.includes(true)) add('MODEL_POLICY_DEFAULT_INHERITED', propPath('reasoning_effort'), { placement: p.placement });
      if (p.controlled.includes(false)) {
        d.result.effort = 'uncontrolled';
        if (rule.uncontrolled_effort === 'deny') breach('EFFORT_UNCONTROLLED','uncontrolled_effort','effort','default',null);
      }
    } else {
      const n = EFFORT_LADDER.indexOf(effort as typeof EFFORT_LADDER[number]);
      if (n < EFFORT_LADDER.indexOf(rule.effort.floor as typeof EFFORT_LADDER[number])) {
        d.result.effort = 'below_floor'; breach('EFFORT_BELOW_FLOOR','effort_floor','effort',effort,rule.effort);
      } else if (n > EFFORT_LADDER.indexOf(rule.effort.ceiling as typeof EFFORT_LADDER[number])) {
        d.result.effort = 'above_ceiling'; breach('EFFORT_ABOVE_CEILING','effort_ceiling','effort',effort,rule.effort);
      }
    }
  }
  let validOverride = !!override;
  if (explicit && override) {
    if (typeof override.override_reason !== 'string' || !override.override_reason.trim()) {
      add('MODEL_POLICY_OVERRIDE_REASON_REQUIRED', `${overridePath}.override_reason`); validOverride = false;
    }
    if (!params.decide) { add('MODEL_POLICY_OVERRIDE_INVALID', overridePath, { reason: 'scope' }); validOverride = false; }
    if (taskClass && placements.every(p => p.tiers.length > 0)) for (const b of override.bounds) {
      if (!breaches.some(v => v.bound === b)) {
        add('MODEL_POLICY_OVERRIDE_INVALID', `${overridePath}.bounds`, { reason: 'redundant', override_bound: b }); validOverride = false;
      }
    }
  }
  for (const b of breaches) {
    let carriedFailure: string | null = null;
    if (validOverride && override!.bounds.includes(b.bound) && !explicit) {
      const op = origin?.placements.find(p => p.placement === b.placement.placement);
      if (previous?.task_class !== taskClass || !origin) carriedFailure = 'task_class_changed';
      else if (!op || op.runner !== b.placement.runner || op.account !== b.placement.account) carriedFailure = 'placement_changed';
      else {
        const p = b.placement;
        const tierBelow = TIERS.indexOf(p.tiers[0]! as typeof TIERS[number]) < TIERS.indexOf(op.tiers[0]! as typeof TIERS[number]);
        const tierAbove = TIERS.indexOf(p.tiers.at(-1)! as typeof TIERS[number]) > TIERS.indexOf(op.tiers.at(-1)! as typeof TIERS[number]);
        const effort = EFFORT_LADDER.indexOf(p.reasoning_effort as typeof EFFORT_LADDER[number]);
        const oldEffort = EFFORT_LADDER.indexOf(op.reasoning_effort as typeof EFFORT_LADDER[number]);
        if ((b.bound === 'tier_floor' && tierBelow) || (b.bound === 'tier_ceiling' && tierAbove)
          || (b.bound === 'effort_floor' && (oldEffort < 0 || effort < oldEffort)) || (b.bound === 'effort_ceiling' && (oldEffort < 0 || effort > oldEffort))) carriedFailure = 'beyond_approved';
      }
    }
    if (validOverride && override!.bounds.includes(b.bound) && !carriedFailure) b.placement.overridden.push(b.bound);
    else { if (carriedFailure) b.violation.override_not_carried = carriedFailure; violations.push(b.violation); }
  }
  const used = override?.bounds.filter(b => decisions.some(d => d.overridden.includes(b))) ?? [];
  const id = params.decisionId ?? ulid('mpd', now);
  const at = new Date(now).toISOString();
  const decision: PolicyDecision = {
    decision_id: id, previous_decision_id: previous?.policy_decision?.decision_id ?? null,
    outcome: used.length ? 'admitted_with_override' : 'admitted', operation: params.operation,
    policy: { ...policyRef, sha256: policy.sha256 }, placements: decisions,
    override: used.length ? { bounds: used, override_reason: override!.override_reason, by: explicit ? by : priorOverride!.by, at: explicit ? at : priorOverride!.at, carried_from: explicit ? null : priorOverride!.carried_from ?? previous!.policy_decision!.decision_id } : null,
    decided_at: at, decided_by: by, warnings: params.warnings ?? [],
  };
  return { violations, record: { task_class: taskClass ?? null, requested: {
    placements: placements.map(({ placement, runner, account, model, reasoning_effort }) => ({ placement, runner, account, model, reasoning_effort })),
    policy_override: override ? { bounds: [...override.bounds], override_reason: override.override_reason } : null,
    policy_override_source: explicit ? override ? 'request' : 'removed' : priorOverride ? 'carried' : 'none',
  }, policy_decision: decision, effective: pendingEffective(id) } };
}
