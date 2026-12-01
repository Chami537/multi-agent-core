import { describe, expect, it } from 'vitest';
import { checkEffective } from '../dist/core/model-policy-effective.js';
import { pendingEffective } from '../dist/core/model-policy-admission.js';
const context = () => ({decisionId:'mpd_test',placement:'primary',model:'mid',tier:'mid',effort:'medium',controlled:true,rule:{tier:{floor:'mid',ceiling:'high'},effort:{floor:'low',ceiling:'high'},uncontrolled_effort:'deny',on_effective_breach:'pause'},catalog:[{id:'low',tier:'low',aliases:[]},{id:'mid',tier:'mid',aliases:['mid-alias']},{id:'other-mid',tier:'mid',aliases:[]},{id:'high',tier:'high',aliases:[]}],modelReporting:'session',effortReporting:'session'});
const report=(model:any='mid',effort:any='medium')=>({model:{effective:model,effective_source:model?'native_reported':'unknown'},reasoning_effort:{effective:effort,effective_source:effort?'native_reported':'unknown'}});
const check=(extra:any={})=>checkEffective({context:context(),previous:pendingEffective('mpd_test'),segment:1,reported:report(),ended:false,retryWithoutReports:false,now:0,...extra});

describe('§19.7 per-segment checks',()=>{
  it.each([['mid','consistent',null],['mid-alias','consistent',null],['other-mid','divergent',null],['low','out_of_policy','below_floor'],['foreign','out_of_policy','uncatalogued']])('S-48(a,c): %s => %s', (model,result,reason)=>{
    const r=check({reported:report(model)});expect(r.model).toMatchObject({effective:model,check:result,reason});
  });
  it('S-48(d): out of range and unmapped native effort never become consistent',()=>{
    expect(check({reported:report('mid','max')}).reasoning_effort).toMatchObject({check:'out_of_policy',reason:'above_ceiling'});
    expect(check({reported:{...report(),reasoning_effort:{effective:null,effective_native:'mystery',effective_source:'native_reported'}}}).reasoning_effort).toMatchObject({check:'out_of_policy',reason:'unmapped',effective_native:'mystery'});
  });
  it('S-48(e): absent evidence is pending then unverified, never admitted value',()=>{
    expect(check({reported:report(null,null)}).model).toMatchObject({effective:null,check:'pending'});
    expect(check({reported:report(null,null),ended:true}).model).toMatchObject({effective:null,check:'unverified'});
  });
  it('S-48(f): current can recover while worst and action never regress',()=>{
    const bad=check({reported:report('low')});bad.action='alerted';
    const good=check({previous:bad,segment:2});expect(good.model).toMatchObject({effective:'mid',check:'consistent',worst:{check:'out_of_policy',segment:1}});expect(good.check).toBe('out_of_policy');expect(good.action).toBe('alerted');
    const same=check({previous:bad,reported:report('mid'),segment:1});expect(same.model.check).toBe('consistent');expect(same.model.worst.check).toBe('out_of_policy');
  });
  it('S-48(g): override expands admitted range to admitted value only',()=>{
    const c=context();c.model='low';c.tier='low';
    const r=check({context:c,reported:report('low')});expect(r.model.check).toBe('consistent');expect(r.admitted_range.tier).toEqual({min:'low',max:'high'});
  });
  it('S-45(b): uncontrolled effort is not applicable',()=>{
    const c=context();c.controlled=false;c.effort='default';
    const r=check({context:c,ended:true,reported:report('mid',null)});expect(r.reasoning_effort.check).toBe('not_applicable');expect(r.admitted_range.effort).toBeNull();
  });
  it('S-48(i): excluded T8 with no reports preserves earlier counted segment',()=>{
    const previous=check();expect(check({previous,segment:2,reported:report(null,null),ended:true,retryWithoutReports:true})).toEqual(previous);
  });
  it('Native evidence that maps uniquely to the catalog is normalized before comparison',()=>{
    const c:any=context();c.effortMapping={m:'medium',h:'high'};
    const r=check({context:c,reported:{...report(),reasoning_effort:{effective:null,effective_native:'m',effective_source:'native_reported'}}});expect(r.reasoning_effort).toMatchObject({effective:'medium',effective_native:'m',check:'consistent'});
  });
  it('A provisional second-segment pending check preserves the earliest consistent tie',()=>{
    const baseline=check(),pending=check({previous:baseline,baseline,segment:2,reported:report(null,null)});
    const recovered=check({previous:pending,baseline,segment:2});expect(recovered.model.worst).toMatchObject({check:'consistent',segment:1});expect(recovered.reasoning_effort.worst).toMatchObject({check:'consistent',segment:1});
  });

});
