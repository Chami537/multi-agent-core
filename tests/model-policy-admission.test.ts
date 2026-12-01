import { describe, expect, it } from 'vitest';
import { evaluateModelPolicy } from '../dist/core/model-policy-admission.js';
import { loadModelPolicy } from '../dist/core/model-policy.js';
const policy = loadModelPolicy({ id: 'test', version: 1, activated_at: '2026-12-01T00:00:00.000Z', classes: ['mechanical','standard','complex','expert'].map(task_class => ({ task_class, tier: { floor:'mid',ceiling:'mid' }, effort: {floor:'medium',ceiling:'high'}, uncontrolled_effort:'deny',on_effective_breach:'pause',runners:{} })) }, ['fake']);
const placement = (tiers = ['mid'], effort = 'medium', controlled = [true]) => ({ placement:'primary',runner:'fake',account:null,model:'@mid',reasoning_effort:effort,tiers,controlled,path:'runs[0]' });
const evaluate = (extra: any = {}) => evaluateModelPolicy({policy,taskClass:'complex',placements:[placement()],override:undefined,previous:null,origin:null,decide:true,by:'operator',operation:'create',now:0,...extra});

describe('§19.4–§19.6 admission and bounded overrides', () => {
  it('S-43(a,f): missing and null class have one policy violation per run', () => {
    for (const taskClass of [undefined,null]) expect(evaluate({taskClass}).violations.map(v=>v.rule)).toEqual(['MODEL_POLICY_UNCLASSIFIED']);
  });
  it('S-44(a,h): reports both directions once and includes sorted candidate tiers', () => {
    const r=evaluate({placements:[placement(['high','low','low'])]});
    expect(r.violations.map(v=>v.rule)).toEqual(['MODEL_POLICY_TIER_BELOW_FLOOR','MODEL_POLICY_TIER_ABOVE_CEILING']);
    expect(r.violations[0]).toMatchObject({path:'runs[0].model',task_class:'complex',placement:'primary',dimension:'tier',value:'low',tiers:['low','high'],bound:{floor:'mid',ceiling:'mid'},override_bound:'tier_floor',policy:{id:'test',version:1}});
    expect(r.violations[1].value).toBe('high');
  });
  it('S-44(c): collects independent tier and effort violations', () => {
    expect(evaluate({placements:[placement(['low'],'low')]}).violations.map(v=>v.rule)).toEqual(['MODEL_POLICY_TIER_BELOW_FLOOR','MODEL_POLICY_EFFORT_BELOW_FLOOR']);
  });
  it('S-43(c): mixed control default reports inherited and uncontrolled independently', () => {
    const r=evaluate({placements:[placement(['mid'],'default',[true,false])],override:{bounds:['uncontrolled_effort'],override_reason:'exception'}});
    expect(r.violations.map(v=>v.rule)).toEqual(['MODEL_POLICY_DEFAULT_INHERITED']);
  });
  it('S-44(i): no candidates skips range and redundant override checks', () => {
    const r=evaluate({placements:[placement([],'low',[])],override:{bounds:['tier_floor'],override_reason:'exception'}});
    expect(r.violations).toEqual([]);
  });
  it.each([undefined,null,'','   '])('S-46(a): invalid reason %s preserves original breach', override_reason => {
    const r=evaluate({placements:[placement(['low'])],override:{bounds:['tier_floor'],override_reason}});
    expect(r.violations.map(v=>v.rule)).toContain('MODEL_POLICY_OVERRIDE_REASON_REQUIRED');
    expect(r.violations.map(v=>v.rule)).toContain('MODEL_POLICY_TIER_BELOW_FLOOR');
  });
  it('S-46(f): independently reports reason, scope, redundant, and original breach', () => {
    const r=evaluate({placements:[placement(['low'])],decide:false,override:{bounds:['tier_floor','effort_floor'],override_reason:' '}});
    expect(r.violations.map(v=>v.rule)).toEqual(expect.arrayContaining(['MODEL_POLICY_OVERRIDE_REASON_REQUIRED','MODEL_POLICY_TIER_BELOW_FLOOR']));
    expect(r.violations.filter(v=>v.rule==='MODEL_POLICY_OVERRIDE_INVALID').map(v=>v.reason)).toEqual(['scope','redundant']);
  });
  it.each([
    ['tier_floor',['low'],'medium',[true]],['tier_ceiling',['high'],'medium',[true]],
    ['effort_floor',['mid'],'low',[true]],['effort_ceiling',['mid'],'max',[true]],
    ['uncontrolled_effort',['mid'],'default',[false]],
  ])('S-47(a): admits exactly %s with a recorded override', (b,tiers,effort,controlled) => {
    const r=evaluate({placements:[placement(tiers as string[],effort as string,controlled as boolean[])],override:{bounds:[b],override_reason:'needed'}});
    expect(r.violations).toEqual([]);
    expect(r.record.policy_decision).toMatchObject({outcome:'admitted_with_override',operation:'create',decided_by:'operator',override:{bounds:[b],override_reason:'needed',by:'operator',carried_from:null}});
    expect(r.record.requested.policy_override_source).toBe('request');
    expect(r.record.policy_decision.placements[0].overridden).toEqual([b]);
  });
  it('S-47(d,i): carries origin scope, shrinks once, and never resurrects bounds', () => {
    const first=evaluate({placements:[placement(['low'],'minimal')],override:{bounds:['tier_floor','effort_floor'],override_reason:'needed'}}).record;
    const next=evaluate({placements:[placement(['mid'],'low')],previous:first,origin:first.policy_decision,decide:false,operation:'patch'}).record;
    expect(next.policy_decision.override.bounds).toEqual(['effort_floor']);
    expect(next.requested.policy_override.bounds).toEqual(['tier_floor','effort_floor']);
    expect(next.policy_decision.override.carried_from).toBe(first.policy_decision.decision_id);
    const back=evaluate({placements:[placement(['low'],'minimal')],previous:next,origin:first.policy_decision,decide:false});
    expect(back.violations.map(v=>v.rule)).toEqual(['MODEL_POLICY_TIER_BELOW_FLOOR']);
    expect(back.violations[0]).not.toHaveProperty('override_not_carried');
  });
  it.each([['task_class_changed',{taskClass:'expert'}],['placement_changed',{placements:[{...placement(['low']),runner:'other'}]}],['beyond_approved',{placements:[placement(['low'],'minimal')]}]])('S-47(i): rejects carried override: %s', (reason,change) => {
    const first=evaluate({placements:[placement(['low'],'low')],override:{bounds:['tier_floor','effort_floor'],override_reason:'needed'}}).record;
    const r=evaluate({previous:first,origin:first.policy_decision,placements:[placement(['low'],'low')],...change});
    expect(r.violations.some(v=>v.override_not_carried===reason)).toBe(true);
  });
  it('S-47(h): explicit null removes override without decide', () => {
    const first=evaluate({placements:[placement(['low'])],override:{bounds:['tier_floor'],override_reason:'needed'}}).record;
    const r=evaluate({previous:first,origin:first.policy_decision,override:null,decide:false});
    expect(r.violations).toEqual([]);expect(r.record.requested.policy_override_source).toBe('removed');expect(r.record.policy_decision.override).toBeNull();
  });
});
