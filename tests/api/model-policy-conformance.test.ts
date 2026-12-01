import { mkdtempSync,mkdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createApiServer,defaultFakeCapabilities } from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { markerPreserver } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('A1 S-43–S-49 and C-12 supplemental HTTP conformance',()=>{
 let root:string,rt:Runtime,api:any,url:string,cfg:any;let key=0;
 const headers=(version='0.3',token='owner')=>({Authorization:`Bearer ${token}`,'Supervisor-Protocol':version,'Content-Type':'application/json','Idempotency-Key':`c-${++key}`});
 const spec=(extra={})=>({role:'dev',title:'r',instructions:'work',runner:'fake',model:'@mid',reasoning_effort:'medium',tier_rationale:'test',task_class:'complex',...extra});
 const post=async(path:string,body:any,h=headers())=>{const r=await fetch(url+path,{method:'POST',headers:h,body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any,headers:r.headers};};
 const create=(extra={},h=headers(),level='L2')=>post('/v0/tasks',{project_id:'p',title:'t',goal:'g',level,runs:[spec(extra)]},h);
 const get=async(id:string)=>(await fetch(url+`/v0/runs/${id}`,{headers:headers()})).json() as Promise<any>;
 const patch=async(id:string,body:any,h=headers())=>{const r=await fetch(url+`/v0/runs/${id}`,{method:'PATCH',headers:{...h,'If-Match':`"${(await get(id)).version}"`},body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any};};
 const pause=(id:string)=>rt.store.transaction(()=>{const r=rt.store.get(id);r.state='paused';r.reason='supervisor_pause';rt.store.put(r);});
 beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),'mac-a1-conformance-'));mkdirSync(join(root,'repo'));
  rt=new Runtime({root:join(root,'rt'),preserve:markerPreserver});const runners=defaultFakeCapabilities();const high=runners[0]!.accounts[0]!.models[0]!;high.efforts=['minimal','low','medium','high','xhigh','max','default'];
  runners[0]!.accounts[0]!.models.push({...structuredClone(high),id:'fake-mid',tier:'mid'},{...structuredClone(high),id:'fake-low',tier:'low'});
  const policy=testPolicy();policy.classes.forEach(c=>c.tier.ceiling='mid');
  cfg={runtime:rt,modelPolicy:policy,runners,tokens:[{token:'owner',token_id:'owner',principal:'owner',scopes:['read','submit','control','decide'],projects:['p']},{token:'controller',token_id:'controller',principal:'controller',scopes:['read','submit','control'],projects:['p']},{token:'submitter',token_id:'submitter',principal:'submitter',scopes:['read','submit'],projects:['p']}],projects:[{id:'p',name:'p',default_branch:'main',workspace_path:join(root,'repo'),max_level:'L3',forbidden:[],limits:{concurrency:4},defaults:{timeouts:{total_s:600,idle_s:60},reclaim_after_s:3600}}]};
  api=createApiServer(cfg);url=(await api.listen()).url;
 });
 afterEach(async()=>{await api.close();rt.close();rmSync(root,{recursive:true,force:true});});
 it.each([
  ['tier_floor',{model:'@low'}],['tier_ceiling',{model:'@high'}],['effort_floor',{reasoning_effort:'low'}],['effort_ceiling',{reasoning_effort:'max'}],['uncontrolled_effort',{reasoning_effort:'default'}],
 ])('S-47(a): HTTP admits and records exactly %s',async(bound,extra)=>{
  if(bound==='uncontrolled_effort')cfg.runners[0].accounts[0].models.find((m:any)=>m.id==='fake-mid').efforts=['default'];
  const override={bounds:[bound],override_reason:'specific test exception'},r=await create({...extra,policy_override:override});expect(r.status).toBe(201);
  const mp=r.body.runs[0].model_policy;expect(mp.requested.policy_override).toEqual(override);expect(mp.requested.placements[0].model).toBe((extra as any).model??'@mid');expect(mp.policy_decision.override).toMatchObject({bounds:[bound],override_reason:override.override_reason,by:'owner',carried_from:null});expect(mp.policy_decision.placements[0].overridden).toEqual([bound]);expect(mp.policy_decision.decision_id).toMatch(/^mpd_[0-9A-HJKMNP-TV-Z]{26}$/);
  const journal=await (await fetch(`${url}/v0/tasks/${r.body.task.id}/journal`,{headers:headers()})).json() as any;expect(journal.items).toHaveLength(1);expect(journal.items[0].data).toEqual({stage:'decision',run_id:r.body.runs[0].id,task_class:'complex',requested:mp.requested,policy_decision:mp.policy_decision});
 });
 it('S-43(a,d): append and validate enforce classification even for 0.2',async()=>{
  const task=await create();for(const version of ['0.2','0.3']) {
   const s=spec({task_class:undefined}),r=await post(`/v0/tasks/${task.body.task.id}/runs`,{runs:[s]},headers(version));expect(r.status).toBe(422);expect(r.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_UNCLASSIFIED',path:'runs[0].task_class'});
   const v=await post('/v0/runs/validate',{project_id:'p',level:'L2',runs:[s]},headers(version));expect(v.status).toBe(200);expect(v.body.ok).toBe(false);expect(v.body.violations[0].rule).toBe('MODEL_POLICY_UNCLASSIFIED');
  }
  expect(rt.store.list()).toHaveLength(1);
 });
 it('S-44(a,h),S-47(l): concrete IDs aggregate all account tiers, and both bounds can be overridden',async()=>{
  const a=cfg.runners[0].accounts[0],b=structuredClone(a);b.id='second';a.models.push({...structuredClone(a.models[0]),id:'shared',tier:'low'});b.models.push({...structuredClone(b.models[0]),id:'shared',tier:'high'});cfg.runners[0].accounts.push(b);
  const bad=await create({model:'shared'});expect(bad.status).toBe(422);expect(bad.body.error.violations.map((v:any)=>v.rule)).toEqual(['MODEL_POLICY_TIER_BELOW_FLOOR','MODEL_POLICY_TIER_ABOVE_CEILING']);expect(bad.body.error.violations[0]).toMatchObject({value:'low',tiers:['low','high'],path:'runs[0].model',placement:'primary',dimension:'tier',bound:{floor:'mid',ceiling:'mid'},override_bound:'tier_floor',policy:{id:'test',version:1}});expect(bad.body.error.violations[1].value).toBe('high');
  const good=await create({model:'shared',policy_override:{bounds:['tier_floor','tier_ceiling'],override_reason:'both accounts approved'}});expect(good.status).toBe(201);expect(good.body.runs[0].model_policy.policy_decision.placements[0]).toMatchObject({tiers:['low','high'],result:{tier:'both'},overridden:['tier_floor','tier_ceiling']});
  a.models.find((m:any)=>m.id==='shared').availability='unavailable';b.models.find((m:any)=>m.id==='shared').availability='unavailable';const none=await create({model:'shared',policy_override:{bounds:['tier_floor'],override_reason:'test'}});expect(none.status).toBe(422);expect(none.body.error.violations.map((v:any)=>v.rule)).toEqual(['MODEL_UNAVAILABLE']);
 });
 it('S-43(c),S-45(b): mixed account control reports inherited and uncontrolled independently',async()=>{
  const a=cfg.runners[0].accounts[0],b=structuredClone(a);b.id='second';a.models.find((m:any)=>m.id==='fake-mid').efforts=['default'];b.models.find((m:any)=>m.id==='fake-mid').efforts=['default','high'];cfg.runners[0].accounts.push(b);
  const r=await create({reasoning_effort:'default'});expect(r.status).toBe(422);expect(r.body.error.violations.map((v:any)=>v.rule).sort()).toEqual(['MODEL_POLICY_DEFAULT_INHERITED','MODEL_POLICY_EFFORT_UNCONTROLLED']);
  cfg.runners[0].accounts.pop();const override=await create({reasoning_effort:'default',policy_override:{bounds:['uncontrolled_effort'],override_reason:'needed'}});expect(override.status).toBe(201);expect(override.body.runs[0].model_policy.policy_decision.placements[0].result.effort).toBe('uncontrolled');
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.uncontrolled_effort='allow');expect(api.reloadModelPolicy(p)).toBe(true);expect((await create({reasoning_effort:'default'})).status).toBe(201);
 });
 it('S-44(e): runner-specific bounds change admission for identical model tiers',async()=>{
  const other=structuredClone(cfg.runners[0]);other.id='other';cfg.runners.push(other);const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes[2].runners={fake:{tier:{floor:'high',ceiling:'high'}}};expect(api.reloadModelPolicy(p)).toBe(true);
  expect((await create()).status).toBe(422);expect((await create({runner:'other'})).status).toBe(201);
 });
 it('C-12: task_class and level stay independent; no server class inference',async()=>{
  cfg.runners[0].features.read_only.enforceable=true;
  for(const level of ['L1','L2','L3'])for(const task_class of ['mechanical','standard','complex','expert']) {const r=await create({task_class,read_only:true},headers(),level);expect(r.status).toBe(201);expect(r.body.runs[0].model_policy.task_class).toBe(task_class);}
  for(const level of ['L1','L2','L3']) {const r=await create({task_class:undefined,read_only:true},headers(),level);expect(r.status).toBe(422);expect(r.body.error.violations.some((v:any)=>v.rule==='MODEL_POLICY_UNCLASSIFIED')).toBe(true);}
 });
 it('S-43(g): inherited policy violations use resource paths; requested fields use request paths',async()=>{
  const made=await create(),id=made.body.runs[0].id;
  const direct=await patch(id,{model:'@low'},headers('0.2'));expect(direct.status).toBe(422);expect(direct.body.error.violations[0].path).toBe('model');
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.tier={floor:'high',ceiling:'high'});expect(api.reloadModelPolicy(p)).toBe(true);
  const inherited=await patch(id,{critical:true});expect(inherited.status).toBe(422);expect(inherited.body.error.violations[0].path).toBe('model.requested');pause(id);
  const continued=await post(`/v0/runs/${id}/continue`,{mode:'resume'},headers('0.2'));expect(continued.status).toBe(422);expect(continued.body.error.violations[0].path).toBe('model.requested');
 });
 it('S-46(g,h),S-47(h): explicit overrides require decide, and continue can replace/remove them',async()=>{
  const plain=await create(),plainId=plain.body.runs[0].id,override={bounds:['tier_floor'],override_reason:'specific exception'};
  const badPatch=await patch(plainId,{model:'@low',policy_override:override},headers('0.3','controller'));expect(badPatch.status).toBe(422);expect(badPatch.body.error.violations.some((v:any)=>v.reason==='scope')).toBe(true);pause(plainId);
  const badContinue=await post(`/v0/runs/${plainId}/continue`,{mode:'resume',overrides:{model:'@low',policy_override:override}},headers('0.3','submitter'));expect(badContinue.status).toBe(422);expect(badContinue.body.error.violations.some((v:any)=>v.reason==='scope')).toBe(true);
  const noOverride=await post(`/v0/runs/${plainId}/continue`,{mode:'resume',overrides:{model:'@low'}},headers('0.3','submitter'));expect(noOverride.status).toBe(422);expect(noOverride.body.error.violations).toEqual([expect.objectContaining({rule:'MODEL_POLICY_TIER_BELOW_FLOOR'})]);expect(noOverride.body.error.violations[0]).not.toHaveProperty('override_not_carried');
  for(const remove of [false,true]) {const source=await create({model:'@low',policy_override:override}),id=source.body.runs[0].id;pause(id);const overrides=remove?{model:'@mid',policy_override:null}:{policy_override:{...override,override_reason:'replacement'}};const r=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides},headers('0.3',remove?'controller':'owner'));expect(r.status).toBe(201);const mp=r.body.run.model_policy;expect(mp.requested.policy_override_source).toBe(remove?'removed':'request');if(remove)expect(mp.policy_decision.override).toBeNull();else expect(mp.policy_decision.override).toMatchObject({override_reason:'replacement',by:'owner',carried_from:null});}
 });
 it('Inherited review waivers retain authorization; an explicit waiver still requires decide',async()=>{
  const source=await create(),review=await create({role:'review',review_of:{run_id:source.body.runs[0].id},read_only:false,waivers:[{rule:'REVIEW_SAME_RUNNER',reason:'specific review exception'}]});expect(review.status).toBe(201);const id=review.body.runs[0].id;
  expect((await patch(id,{critical:true},headers('0.3','controller'))).status).toBe(200);
  const explicit=await patch(id,{waivers:[{rule:'REVIEW_SAME_RUNNER',reason:'specific review exception'}]},headers('0.3','controller'));expect(explicit.status).toBe(422);expect(explicit.body.error.violations.some((v:any)=>v.rule==='WAIVER_INVALID')).toBe(true);
  pause(id);expect((await post(`/v0/runs/${id}/continue`,{mode:'resume'},headers('0.3','controller'))).status).toBe(201);
 });
 it('A failed startup cannot activate a newer policy before token validation',()=>{
  const next=structuredClone(cfg.modelPolicy);next.version=2;
  expect(()=>createApiServer({...cfg,modelPolicy:next,tokens:[{...cfg.tokens[0],principal:'framework'}]})).toThrow('reserved_principal');
  expect(JSON.parse((rt.store.db.prepare('SELECT payload FROM api_model_policy WHERE id=1').get() as any).payload).version).toBe(1);
 });

 it.each(['mechanical','standard','complex','expert'])('S-44,S-45: parameterized policy boundaries for %s',async task_class=>{
  const before=rt.store.meta().high;
  for(const [extra,rule] of [
   [{model:'@low'},'MODEL_POLICY_TIER_BELOW_FLOOR'],[{model:'fake-low'},'MODEL_POLICY_TIER_BELOW_FLOOR'],[{model:'@high'},'MODEL_POLICY_TIER_ABOVE_CEILING'],
   [{reasoning_effort:'low'},'MODEL_POLICY_EFFORT_BELOW_FLOOR'],[{reasoning_effort:'max'},'MODEL_POLICY_EFFORT_ABOVE_CEILING'],
   [{reasoning_effort:'default'},'MODEL_POLICY_DEFAULT_INHERITED'],
  ] as const) {const r=await create({task_class,...extra});expect(r.status).toBe(422);expect(r.body.error.violations.map((v:any)=>v.rule)).toEqual([rule]);}
  expect(rt.store.list()).toHaveLength(0);expect(rt.store.meta().high).toBe(before);expect((rt.store.db.prepare('SELECT COUNT(*) n FROM api_journal').get() as any).n).toBe(0);
  expect((await create({task_class})).status).toBe(201);
 });
 it.each(['0.2','0.3'])('S-43(f,g): %s cannot reselect an unclassified legacy resource',async version=>{
  const made=await create(),id=made.body.runs[0].id;
  rt.store.transaction(()=>{const row=rt.store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(id) as any,m=JSON.parse(row.payload);delete m.model_policy;rt.store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(m),id);});
  const before=await get(id),rejected=await patch(id,{critical:true},headers(version));expect(rejected.status).toBe(422);expect(rejected.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_UNCLASSIFIED',path:'task_class'});expect(await get(id)).toEqual(before);
  pause(id);const paused=await get(id),next=await post(`/v0/runs/${id}/continue`,{mode:'resume'},headers(version));expect(next.status).toBe(422);expect(next.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_UNCLASSIFIED',path:'overrides.task_class'});expect(await get(id)).toEqual(paused);expect(rt.store.list()).toHaveLength(1);
  const classified=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides:{task_class:'complex'}});expect(classified.status).toBe(201);expect(classified.body.run.model_policy.task_class).toBe('complex');
 });
 it('S-47(i): carried effort can return to the original approved bound, but never exceed it',async()=>{
  const r=await create({reasoning_effort:'minimal',policy_override:{bounds:['effort_floor'],override_reason:'approved minimum'}}),id=r.body.runs[0].id,origin=r.body.runs[0].model_policy.policy_decision.decision_id;
  for(const reasoning_effort of ['low','minimal']) {const p=await patch(id,{reasoning_effort},headers('0.3','controller'));expect(p.status).toBe(200);expect(p.body.model_policy.policy_decision.override).toMatchObject({by:'owner',carried_from:origin});}
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.tier={floor:'high',ceiling:'high'});expect(api.reloadModelPolicy(p)).toBe(true);
  const source=await create({model:'@mid',policy_override:{bounds:['tier_floor'],override_reason:'approved middle tier'}}),sourceId=source.body.runs[0].id;
  const tooLow=await patch(sourceId,{model:'@low'},headers('0.3','controller'));expect(tooLow.status).toBe(422);expect(tooLow.body.error.violations[0].override_not_carried).toBe('beyond_approved');
  pause(sourceId);const before=await get(sourceId),change=await post(`/v0/runs/${sourceId}/continue`,{mode:'resume',overrides:{task_class:'expert'}},headers('0.3','submitter'));expect(change.status).toBe(422);expect(change.body.error.violations.some((v:any)=>v.override_not_carried==='task_class_changed')).toBe(true);expect(await get(sourceId)).toEqual(before);
 });
 it('S-49(h): current class owns dev and reworked-dev counts independently of successor class',async()=>{
  const source=await create({task_class:'mechanical'}),id=source.body.runs[0].id;expect((await patch(id,{task_class:'standard'})).status).toBe(200);
  rt.store.transaction(()=>{const r=rt.store.get(id);r.state='done';r.workspaceHead='a'.repeat(40);rt.store.put(r);});
  const next=await post(`/v0/runs/${id}/continue`,{mode:'rework',overrides:{task_class:'expert'}});expect(next.status).toBe(201);
  const usage=await (await fetch(`${url}/v0/usage?group_by=task_class&task_id=${source.body.task.id}`,{headers:headers()})).json() as any;
  expect(usage.rows).toEqual(expect.arrayContaining([expect.objectContaining({group:{task_class:'standard'},runs:1,dev_runs:1,reworked_dev_runs:1}),expect.objectContaining({group:{task_class:'expert'},runs:1,dev_runs:1,reworked_dev_runs:0})]));expect(usage.rows.reduce((n:number,r:any)=>n+r.runs,0)).toBe(2);
 });
 it.each([undefined,null,'','   '])('S-46(a): HTTP reason %j is semantic 422 with the underlying breach',async override_reason=>{
  const r=await create({model:'@low',policy_override:{bounds:['tier_floor'],override_reason}});expect(r.status).toBe(422);expect(r.body.error.violations.map((v:any)=>v.rule)).toEqual(expect.arrayContaining(['MODEL_POLICY_OVERRIDE_REASON_REQUIRED','MODEL_POLICY_TIER_BELOW_FLOOR']));expect(rt.store.list()).toHaveLength(0);
 });
 it('S-46(c): every redundant bound is reported independently',async()=>{
  const r=await create({model:'@low',policy_override:{bounds:['tier_floor','effort_floor','effort_ceiling'],override_reason:'specific exception'}});expect(r.status).toBe(422);
  expect(r.body.error.violations.filter((v:any)=>v.reason==='redundant').map((v:any)=>v.override_bound)).toEqual(['effort_floor','effort_ceiling']);expect(rt.store.list()).toHaveLength(0);
 });
 it('S-44(h): two below-floor accounts produce one violation with complete sorted tiers',async()=>{
  const a=cfg.runners[0].accounts[0],b=structuredClone(a);b.id='second';a.models.push({...structuredClone(a.models[0]),id:'shared',tier:'low'});b.models.push({...structuredClone(b.models[0]),id:'shared',tier:'mid'});cfg.runners[0].accounts.push(b);
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.tier={floor:'high',ceiling:'high'});expect(api.reloadModelPolicy(p)).toBe(true);
  const r=await create({model:'shared'});expect(r.status).toBe(422);expect(r.body.error.violations).toHaveLength(1);expect(r.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_TIER_BELOW_FLOOR',value:'low',tiers:['low','mid']});
 });
 it('S-49(b): reordered classes hash identically, rejected reload retains policy and emits a closed alert',async()=>{
  const cap=async()=>(await (await fetch(url+'/v0/capabilities',{headers:headers()})).json() as any).model_policy;
  const before=await cap(),p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.reverse();expect(api.reloadModelPolicy(p)).toBe(true);expect((await cap()).sha256).toBe(before.sha256);
  expect(rt.store.eventsSince(0,1000).events.some(e=>e.type==='capabilities.changed'&&(e.data.changed as any).fields.includes('model_policy'))).toBe(true);
  expect(api.reloadModelPolicy({...p,version:4})).toBe(false);expect((await cap()).version).toBe(2);expect(rt.store.eventsSince(0,1000).events.some(e=>e.type==='alert'&&e.data.kind==='model_policy_rejected')).toBe(true);
 });

 it('N1: every executable review fallback needs independence or an authorized waiver',async()=>{
  const reviewer=structuredClone(cfg.runners[0]);reviewer.id='reviewer';cfg.runners.push(reviewer);
  const source=await create(),review={role:'review',runner:'reviewer',read_only:false,review_of:{run_id:source.body.runs[0].id},fallbacks:[{runner:'fake',model:'@mid',reasoning_effort:'medium'}]};
  const denied=await create(review);expect(denied.status).toBe(422);expect(denied.body.error.violations).toEqual(expect.arrayContaining([expect.objectContaining({rule:'REVIEW_SAME_RUNNER',path:'runs[0].fallbacks[0].runner'})]));
  expect((await create({...review,waivers:[{rule:'REVIEW_SAME_RUNNER',reason:'independent process required'}]})).status).toBe(201);
 });
 it('N2: mixed explicit and implicit local review edges cannot form a cycle',async()=>{
  const reviewer=structuredClone(cfg.runners[0]);reviewer.id='reviewer';cfg.runners.push(reviewer);
  const r=await post('/v0/tasks',{project_id:'p',title:'cycle',goal:'g',level:'L2',runs:[
   spec({ref:'a',depends_on:['ref:b']}),spec({ref:'b',role:'review',runner:'reviewer',read_only:false,review_of:{run_id:'ref:c'}}),
   spec({ref:'c',depends_on:['ref:d']}),spec({ref:'d',role:'review',runner:'reviewer',read_only:false,review_of:{run_id:'ref:a'}}),
  ]});expect(r.status).toBe(422);expect(r.body.error.violations.some((v:any)=>v.rule==='DEP_CYCLE')).toBe(true);expect(rt.store.list()).toHaveLength(0);
 });
 it('N4: tier and class warnings are parallel, while decision warnings remain class-only',async()=>{
  const reviewer=structuredClone(cfg.runners[0]);reviewer.id='reviewer';cfg.runners.push(reviewer);
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.tier.ceiling='high');expect(api.reloadModelPolicy(p)).toBe(true);
  const source=await create({model:'@high',task_class:'expert'}),r=await create({role:'review',runner:'reviewer',read_only:false,review_of:{run_id:source.body.runs[0].id},task_class:'complex'});
  expect(r.status).toBe(201);expect(r.body.warnings.map((w:any)=>w.rule)).toEqual(expect.arrayContaining(['REVIEW_TIER_BELOW_SUBJECT','REVIEW_CLASS_BELOW_SUBJECT']));
  expect(r.body.runs[0].model_policy.policy_decision.warnings.map((w:any)=>w.rule)).toEqual(['REVIEW_CLASS_BELOW_SUBJECT']);
  const journal=await (await fetch(`${url}/v0/tasks/${r.body.task.id}/journal`,{headers:headers()})).json() as any;
  expect(journal.items.some((j:any)=>j.kind==='decision'&&j.data.warnings?.some((w:any)=>w.rule==='REVIEW_TIER_BELOW_SUBJECT'))).toBe(true);
 });
 it('N4: omitted fallback account uses its own runner candidates for the tier warning',async()=>{
  const reviewer=structuredClone(cfg.runners[0]);reviewer.id='reviewer';cfg.runners.push(reviewer);
  const backup=structuredClone(cfg.runners[0]);backup.id='backup';backup.accounts[0].id='backup-account';cfg.runners.push(backup);
  const p=structuredClone(cfg.modelPolicy);p.version=2;p.classes.forEach((c:any)=>c.tier.ceiling='high');expect(api.reloadModelPolicy(p)).toBe(true);
  const source=await create({model:'@high'});
  for(const account of [undefined,'backup-account']) {
   const r=await create({role:'review',runner:'reviewer',account:'fake',model:'@high',read_only:false,review_of:{run_id:source.body.runs[0].id},fallbacks:[{runner:'backup',account,model:'@mid',reasoning_effort:'medium'}]});expect(r.status).toBe(201);
   expect(r.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({rule:'REVIEW_TIER_BELOW_SUBJECT',path:'runs[0].fallbacks[0].model'})]));expect(r.body.runs[0].model_policy.policy_decision.warnings).toEqual([]);
  }
 });

});
