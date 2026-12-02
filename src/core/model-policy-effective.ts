import type { CatalogEffort } from './launch.js';
import { EFFORT_LADDER, TIERS, type Rule } from './model-policy.js';
import { pendingEffective, type Check, type DimensionCheck, type PolicyEffective, type Worst } from './model-policy-admission.js';

export interface PolicyExecutionContext {
  decisionId: string; placement: string; model: string; tier: string; effort: string; controlled: boolean; rule: Rule;
  catalog: { id: string; tier: string; aliases: string[]; efforts?: CatalogEffort[] }[];
  effortMapping?: Record<string,string>;
  modelReporting: string; effortReporting: string;
}
export const severity: Record<Check, number> = { not_applicable:0,consistent:1,pending:2,unverified:3,divergent:4,out_of_policy:5 };
function worst(old: Worst | undefined, check: Check, reason: string | null, segment: number): Worst {
  // Pending is provisional. It must not permanently taint a later positive report.
  if (!old || old.segment === null || (old.segment === segment && old.check === 'pending') || severity[check] > severity[old.check]) return {check,reason,segment};
  return old;
}
function range(ladder: readonly string[], floor: string, ceiling: string, admitted: string) {
  return { min: ladder[Math.min(ladder.indexOf(floor),ladder.indexOf(admitted))]!, max: ladder[Math.max(ladder.indexOf(ceiling),ladder.indexOf(admitted))]! };
}
export function checkEffective(params: {
  context: PolicyExecutionContext; previous: PolicyEffective | null; segment: number;
  reported: { model?: Record<string, unknown> | undefined; reasoning_effort?: Record<string, unknown> | undefined };
  baseline?: PolicyEffective | null;
  ended: boolean; retryWithoutReports: boolean; now: number;
}): PolicyEffective {
  const { context:c, segment, reported, ended } = params;
  const previous = params.previous ?? pendingEffective(c.decisionId);
  const known = (r: Record<string, unknown> | undefined) => r && (r.effective_source === 'native_reported' || r.effective_source === 'runner_reported');
  const rm = reported.model, re = reported.reasoning_effort;
  const model = known(rm) && typeof rm?.effective === 'string' ? rm.effective : null;
  const native = known(re) && typeof re?.effective_native === 'string' ? re.effective_native : null;
  const effort = known(re) && typeof re?.effective === 'string' ? re.effective : native===null?null:c.effortMapping?.[native]??null;
  if (params.retryWithoutReports && model === null && effort === null && native === null) return previous;
  const tierRange = range(TIERS, c.rule.tier.floor, c.rule.tier.ceiling, c.tier);
  const effortRange = c.controlled ? range(EFFORT_LADDER,c.rule.effort.floor,c.rule.effort.ceiling,c.effort) : null;
  const modelEntry = model === null ? undefined : c.catalog.find(m => m.id === model || m.aliases.includes(model));
  const admittedModel = c.catalog.find(m => m.id === c.model);
  let modelCheck: Check = ended ? 'unverified' : 'pending', modelReason: string | null = null;
  if (model !== null) {
    if (!modelEntry) {modelCheck='out_of_policy';modelReason='uncatalogued';}
    else if (TIERS.indexOf(modelEntry.tier as typeof TIERS[number]) < TIERS.indexOf(tierRange.min as typeof TIERS[number])) {modelCheck='out_of_policy';modelReason='below_floor';}
    else if (TIERS.indexOf(modelEntry.tier as typeof TIERS[number]) > TIERS.indexOf(tierRange.max as typeof TIERS[number])) {modelCheck='out_of_policy';modelReason='above_ceiling';}
    else modelCheck = modelEntry.id === (admittedModel?.id ?? c.model) ? 'consistent' : 'divergent';
  }
  let effortCheck: Check = c.controlled ? ended ? 'unverified' : 'pending' : 'not_applicable', effortReason: string | null = null;
  if (c.controlled && (effort !== null || native !== null)) {
    const n = EFFORT_LADDER.indexOf(effort as typeof EFFORT_LADDER[number]);
    if (n < 0) {effortCheck='out_of_policy';effortReason='unmapped';}
    else if (n < EFFORT_LADDER.indexOf(effortRange!.min as typeof EFFORT_LADDER[number])) {effortCheck='out_of_policy';effortReason='below_floor';}
    else if (n > EFFORT_LADDER.indexOf(effortRange!.max as typeof EFFORT_LADDER[number])) {effortCheck='out_of_policy';effortReason='above_ceiling';}
    else effortCheck = effort === c.effort ? 'consistent' : 'divergent';
  }
  const dimension = (effective: string|null, check: Check, reason: string|null, old: Worst, baseline?: Worst): DimensionCheck => ({effective,source:effective===null?'unknown':'runner_reported',check,reason,worst:worst(old.check==='pending'&&old.segment===segment&&check!=='pending'&&baseline?baseline:old,check,reason,segment)});
  const m = {...dimension(model,modelCheck,modelReason,previous.model.worst,params.baseline?.model.worst),tier:modelEntry?.tier??null};
  const e = {...dimension(effort,effortCheck,effortReason,previous.reasoning_effort.worst,params.baseline?.reasoning_effort.worst),effective_native:native};
  return {decision_id:c.decisionId,segment,placement:c.placement,admitted:{model:c.model,tier:c.tier,reasoning_effort:c.effort},admitted_range:{tier:tierRange,effort:effortRange},model:m,reasoning_effort:e,
    check:severity[m.worst.check]>=severity[e.worst.check]?m.worst.check:e.worst.check,action:previous.action,checked_at:new Date(params.now).toISOString()};
}
