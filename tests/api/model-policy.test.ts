import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer, defaultFakeCapabilities } from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { markerPreserver } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('A1 API admission, policy snapshots and atomic journals',()=>{
  let root:string,rt:Runtime,api:any,url:string,cfg:any; let key=0;
  const headers=(version='0.3',token='full')=>({Authorization:`Bearer ${token}`,'Supervisor-Protocol':version,'Content-Type':'application/json','Idempotency-Key':`k-${++key}`});
  const spec=(extra={})=>({role:'dev',title:'r',instructions:'work',runner:'fake',account:null,model:'@high',reasoning_effort:'medium',tier_rationale:'test',task_class:'complex',...extra});
  const post=async(path:string,body:any,h=headers())=>{const r=await fetch(url+path,{method:'POST',headers:h,body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any,headers:r.headers};};
  const create=(s=spec(),h=headers())=>post('/v0/tasks',{project_id:'p',title:'t',goal:'g',level:'L2',runs:[s]},h);
  const getRun=async(id:string)=>(await fetch(url+`/v0/runs/${id}`,{headers:headers()})).json() as Promise<any>;
  const patch=async(id:string,body:any,token='full',version='0.3')=>{const current=await getRun(id);const r=await fetch(url+`/v0/runs/${id}`,{method:'PATCH',headers:{...headers(version,token),'If-Match':`"${current.version}"`},body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any};};
  beforeEach(async()=>{
    root=mkdtempSync(join(tmpdir(),'mac-a1-'));mkdirSync(join(root,'repo'));
    rt=new Runtime({root:join(root,'rt'),preserve:markerPreserver});
    cfg={runtime:rt,modelPolicy:testPolicy(),runners:defaultFakeCapabilities(),tokens:[{token:'full',token_id:'full',principal:'owner',scopes:['read','submit','control','decide'],projects:['p']},{token:'control',token_id:'control',principal:'controller',scopes:['read','submit','control'],projects:['p']}],projects:[{id:'p',name:'p',default_branch:'main',workspace_path:join(root,'repo'),max_level:'L3',forbidden:[],limits:{concurrency:4},defaults:{timeouts:{total_s:600,idle_s:60},reclaim_after_s:3600}}]};
    const model=cfg.runners[0].accounts[0].models[0];model.efforts=['minimal','low','medium','high','xhigh','max','default'];
    for(const tier of ['low','mid']) cfg.runners[0].accounts[0].models.push({...model,id:`fake-${tier}`,tier,efforts:[...model.efforts]});
    api=createApiServer(cfg);url=(await api.listen(0,'127.0.0.1')).url;
  });
  afterEach(async()=>{await api?.close();rt?.close();rmSync(root,{recursive:true,force:true});});
  it('S-49(a): refuses startup without policy and reserves framework principal',()=>{
    expect(()=>createApiServer({...cfg,modelPolicy:undefined})).toThrow('MODEL_POLICY_CONFIG_INVALID');
    expect(()=>createApiServer({...cfg,tokens:[{...cfg.tokens[0],principal:'framework'}]})).toThrow('reserved_principal');
  });
  it('S-43(a,d,f): 0.3 missing/null class and 0.2 creation are unclassified; 0.2 rejects A1 fields',async()=>{
    for(const task_class of [undefined,null]) { const r=await create(spec({task_class}));expect(r.status).toBe(422);expect(r.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_UNCLASSIFIED',path:'runs[0].task_class'}); }
    expect((await create(spec({task_class:undefined}),headers('0.2'))).body.error.violations[0].rule).toBe('MODEL_POLICY_UNCLASSIFIED');
    const old=await create(spec({task_class:null}),headers('0.2'));expect(old.status).toBe(400);expect(old.body.error.details.unknown_fields).toContain('runs[0].task_class');
    expect(rt.store.list()).toHaveLength(0);
  });
  it('S-43(b): schema wins globally, even with other run/runner errors',async()=>{
    const body={project_id:'p',title:'t',goal:'g',level:'L2',runs:[spec({model:undefined,task_class:undefined,runner:'missing'}),spec({task_class:undefined})]};
    const r=await post('/v0/tasks',body);expect(r.status).toBe(400);expect(JSON.stringify(r.body)).not.toContain('MODEL_POLICY_');
    const v=await post('/v0/runs/validate',{project_id:'p',level:'L2',runs:body.runs});
    expect(v.status).toBe(200);expect(v.body.ok).toBe(false);expect(v.body.violations.some((v:any)=>v.rule==='SCHEMA_INVALID')).toBe(true);expect(JSON.stringify(v.body.violations)).not.toContain('MODEL_POLICY_');expect(v.body.resolved).toHaveLength(2);expect(v.body.resolved.every((r:any)=>r.model_policy===null)).toBe(true);
  });
  it('S-47(a,b,f),S-49(g): decision has snapshot, one durable journal and immutable replay',async()=>{
    const h=headers();const r=await create(spec(),h);expect(r.status).toBe(201);
    const mp=r.body.runs[0].model_policy;expect(mp).toMatchObject({task_class:'complex',requested:{policy_override_source:'none'},policy_decision:{operation:'create',outcome:'admitted',override:null,decided_by:'owner'},effective:{check:'pending'}});
    const cap=await (await fetch(url+'/v0/capabilities',{headers:headers()})).json() as any;expect(mp.policy_decision.policy).toEqual({id:cap.model_policy.id,version:cap.model_policy.version,sha256:cap.model_policy.sha256});
    const replay=await create(spec(),h);expect(replay.body).toEqual(r.body);expect(replay.headers.get('idempotent-replayed')).toBe('true');
    const journal=await (await fetch(url+`/v0/tasks/${r.body.task.id}/journal`,{headers:headers()})).json() as any;
    expect(journal.items).toHaveLength(1);expect(journal.items[0]).toMatchObject({kind:'model_policy',data:{stage:'decision',policy_decision:mp.policy_decision}});
    const no=await post(`/v0/tasks/${r.body.task.id}/journal`,{kind:'model_policy',data:{}});expect(no.status).toBe(400);
  });
  it('S-43(b),S-46(b): structural 400 precedes every policy rule in writes and dry-run',async()=>{
    for(const change of [{reasoning_effort:undefined},{task_class:'unknown'},{policy_override:{bounds:['unknown']}},{policy_override:{bounds:[],override_reason:'x'}},{policy_override:{bounds:['tier_floor','tier_floor'],override_reason:'x'}},{policy_override:{bounds:['tier_floor'],override_reason:'x'.repeat(501)}}]) {
      const r=await create(spec(change));expect(r.status).toBe(400);expect(JSON.stringify(r.body)).not.toContain('MODEL_POLICY_');
      const v=await post('/v0/runs/validate',{project_id:'p',level:'L2',runs:[spec(change)]});expect(v.status).toBe(200);expect(v.body.resolved[0].model_policy).toBeNull();
    }
  });
  it('S-43(c): default cannot inherit local effort; unsupported default stays capability error',async()=>{
    let r=await create(spec({reasoning_effort:'default',policy_override:{bounds:['uncontrolled_effort'],override_reason:'x'}}));expect(r.status).toBe(422);expect(r.body.error.violations.map((v:any)=>v.rule)).toContain('MODEL_POLICY_DEFAULT_INHERITED');
    cfg.runners[0].accounts[0].models[0].efforts=['high'];
    r=await create(spec({reasoning_effort:'default'}));expect(r.body.error.violations.map((v:any)=>v.rule)).toEqual(['EFFORT_UNSUPPORTED']);
  });
  it('S-46(a,e,f): all override defects collected and deterministic refusals replay',async()=>{
    const h=headers('0.3','control'),input=spec({model:'@low',policy_override:{bounds:['tier_floor','effort_floor'],override_reason:' '}});
    const r=await create(input,h);expect(r.status).toBe(422);
    expect(r.body.error.violations.map((v:any)=>v.rule)).toContain('MODEL_POLICY_OVERRIDE_REASON_REQUIRED');
    expect(r.body.error.violations.filter((v:any)=>v.rule==='MODEL_POLICY_OVERRIDE_INVALID').map((v:any)=>v.reason)).toEqual(['scope','redundant']);
    expect(r.body.error.violations.find((v:any)=>v.rule==='MODEL_POLICY_TIER_BELOW_FLOOR')).toMatchObject({value:'low',tiers:['low'],bound:{floor:'mid',ceiling:'high'}});
    expect((await create(input,h)).headers.get('idempotent-replayed')).toBe('true');
    expect((await create(spec({...input,policy_override:{bounds:['tier_floor'],override_reason:'fixed'}}),h)).status).toBe(409);
  });
  it('S-47(d,h,i),S-43(f,g): PATCH carries, shrinks, removes and rejects widening atomically',async()=>{
    const r=await create(spec({model:'@low',reasoning_effort:'minimal',policy_override:{bounds:['tier_floor','effort_floor'],override_reason:'exception'}}));expect(r.status).toBe(201);
    const id=r.body.runs[0].id,first=r.body.runs[0].model_policy.policy_decision;
    let p=await patch(id,{critical:true},'control','0.2');expect(p.status).toBe(200);expect(p.body.model_policy).toMatchObject({requested:{policy_override_source:'carried'},policy_decision:{previous_decision_id:first.decision_id,decided_by:'controller',override:{by:'owner',carried_from:first.decision_id}}});
    p=await patch(id,{model:'@mid',reasoning_effort:'low'},'control');expect(p.status).toBe(200);expect(p.body.model_policy.policy_decision.override.bounds).toEqual(['effort_floor']);
    const before=await getRun(id);
    p=await patch(id,{model:'@low'},'control');expect(p.status).toBe(422);expect(p.body.error.violations[0]).not.toHaveProperty('override_not_carried');expect(await getRun(id)).toEqual(before);
    p=await patch(id,{task_class:null});expect(p.status).toBe(422);expect(p.body.error.violations[0].path).toBe('task_class');
    p=await patch(id,{policy_override:before.model_policy.requested.policy_override},'control');expect(p.status).toBe(422);expect(p.body.error.violations.some((v:any)=>v.reason==='scope')).toBe(true);
    p=await patch(id,{reasoning_effort:'medium',policy_override:null},'control');expect(p.status).toBe(200);expect(p.body.model_policy.requested.policy_override_source).toBe('removed');expect(p.body.model_policy.policy_decision.override).toBeNull();
    expect((await patch(id,{reasoning_effort:'low'},'control')).status).toBe(422);
    expect((await patch(id,{policy_override:null},'control','0.2')).status).toBe(400);
  });
  it('S-43(g),S-45(c),S-47(e,h): continue inherits class and origin; explicit null refuses with no mutation',async()=>{
    const r=await create(spec({model:'@low',policy_override:{bounds:['tier_floor'],override_reason:'exception'}}));const id=r.body.runs[0].id;
    rt.store.transaction(()=>{const run=rt.store.get(id);run.state='paused';run.reason='supervisor_pause';rt.store.put(run);});
    const before=await getRun(id);
    const bad=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides:{task_class:null}});expect(bad.status).toBe(422);expect(bad.body.error.violations[0].path).toBe('overrides.task_class');expect(await getRun(id)).toEqual(before);
    const high=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides:{reasoning_effort:'max'}});expect(high.status).toBe(422);expect(high.body.error.violations.some((v:any)=>v.rule==='MODEL_POLICY_EFFORT_ABOVE_CEILING')).toBe(true);
    const next=await post(`/v0/runs/${id}/continue`,{mode:'resume'},headers('0.2','control'));expect(next.status).toBe(201);expect(next.body.run.model_policy).toMatchObject({task_class:'complex',requested:{policy_override_source:'carried'},policy_decision:{operation:'continue',previous_decision_id:before.model_policy.policy_decision.decision_id,override:{carried_from:before.model_policy.policy_decision.decision_id}}});
  });
  it('S-47(j): append applies policy and records operation append',async()=>{
    const t=await create();const path=`/v0/tasks/${t.body.task.id}/runs`;
    const bad=await post(path,{runs:[spec({model:'@low'})]});expect(bad.status).toBe(422);
    const good=await post(path,{runs:[spec({model:'@low',policy_override:{bounds:['tier_floor'],override_reason:'exception'}}),spec()]});expect(good.status).toBe(201);expect(good.body.runs.map((r:any)=>r.model_policy.policy_decision.operation)).toEqual(['append','append']);
    const malformed=await post(path,{runs:[spec({model:undefined}),spec({task_class:undefined})]});expect(malformed.status).toBe(400);expect(JSON.stringify(malformed.body)).not.toContain('MODEL_POLICY_');
  });
  it('S-49(b,c,d): reload is atomic, nonretroactive, changes ETag; replay preserves old decisions',async()=>{
    const input=spec({client_ref:'r'}),h=headers();const body={project_id:'p',title:'t',goal:'g',level:'L2',client_ref:'t',runs:[input]};
    const good=await post('/v0/tasks',body,h),id=good.body.runs[0].id;
    const rejectedHeaders=headers();const rejected=await create(spec({model:'@low'}),rejectedHeaders);expect(rejected.status).toBe(422);
    const before=await getRun(id),oldCap=await fetch(url+'/v0/capabilities',{headers:headers()});
    const p=testPolicy({version:2});p.classes.forEach(c=>c.effort.floor='high');expect(api.reloadModelPolicy(p)).toBe(true);
    expect(await getRun(id)).toEqual(before);
    expect((await fetch(url+'/v0/capabilities',{headers:headers()})).headers.get('etag')).not.toBe(oldCap.headers.get('etag'));
    expect((await patch(id,{critical:true})).status).toBe(422);
    const replay=await post('/v0/tasks',body,headers());expect(replay.status).toBe(200);expect(replay.headers.get('client-ref-replayed')).toBe('true');expect(replay.body.runs[0].model_policy).toEqual(before.model_policy);
    const relaxed=testPolicy({version:3});relaxed.classes.forEach(c=>c.tier.floor='low');expect(api.reloadModelPolicy(relaxed)).toBe(true);
    expect((await create(spec({model:'@low'}),rejectedHeaders)).body).toEqual(rejected.body);
    expect(api.reloadModelPolicy({...relaxed,classes:[]})).toBe(false);
    const cap=await (await fetch(url+'/v0/capabilities',{headers:headers()})).json() as any;expect(cap.model_policy.version).toBe(3);
  });
  it('S-47(b): storage failure rolls back task/run, decision journal and idempotency completion',async()=>{
    rt.store.db.exec("CREATE TRIGGER fail_policy BEFORE INSERT ON api_journal BEGIN SELECT RAISE(ABORT,'injected_policy_failure'); END");
    const h=headers(),r=await create(spec(),h);expect(r.status).toBe(500);expect(rt.store.list()).toHaveLength(0);
    expect((rt.store.db.prepare('SELECT COUNT(*) c FROM api_journal').get() as any).c).toBe(0);
    expect((rt.store.db.prepare('SELECT COUNT(*) c FROM api_tasks').get() as any).c).toBe(0);
    rt.store.db.exec('DROP TRIGGER fail_policy');expect((await create(spec(),h)).status).toBe(201);
  });

  it('S-44(d),S-47(g,i): fallback is explicit, gated and included in the override',async()=>{
    const fallback={runner:'fake',account:null,model:'@low',reasoning_effort:'medium',degrade:[]};
    const bad=await create(spec({fallbacks:[fallback]}));expect(bad.status).toBe(422);expect(bad.body.error.violations[0]).toMatchObject({rule:'MODEL_POLICY_TIER_BELOW_FLOOR',path:'runs[0].fallbacks[0].model',placement:'fallback:0'});
    const good=await create(spec({fallbacks:[fallback],policy_override:{bounds:['tier_floor'],override_reason:'fallback needed'}}));expect(good.status).toBe(201);
    expect(good.body.runs[0].model_policy.policy_decision.placements.map((p:any)=>p.overridden)).toEqual([[],['tier_floor']]);
    expect((await create(spec({fallbacks:[{runner:'fake',reasoning_effort:'medium'}]}))).status).toBe(400);
    const id=good.body.runs[0].id;
    const widened=await patch(id,{fallbacks:[fallback,fallback]},'control');expect(widened.status).toBe(422);expect(widened.body.error.violations.some((v:any)=>v.override_not_carried==='placement_changed'&&v.placement==='fallback:1')).toBe(true);
  });

  it('S-43(h),S-45(d): batch-adjust admits each item independently, including 0.2 requests',async()=>{
    const high=await create(spec({reasoning_effort:'high'})),medium=await create(),legacy=await create();const legacyId=legacy.body.runs[0].id;
    rt.store.transaction(()=>{const m=JSON.parse((rt.store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(legacyId) as any).payload);delete m.model_policy;rt.store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(m),legacyId);});
    const body={filter:{project_id:'p',states:['queued'],include_critical:false},adjust:{effort_delta:1},tier_rationale:'batch test',dry_run:false};
    const r=await post('/v0/runs/batch-adjust',body,headers('0.2'));expect(r.status).toBe(200);expect(r.body.matched).toBe(3);
    const results=r.body.results;expect(results.find((r:any)=>r.run_id===high.body.runs[0].id)).toMatchObject({outcome:'skipped',reason:'validation_failed',violations:expect.arrayContaining([expect.objectContaining({rule:'MODEL_POLICY_EFFORT_ABOVE_CEILING'})])});
    expect(results.find((r:any)=>r.run_id===medium.body.runs[0].id).outcome).toBe('adjusted');expect(results.find((r:any)=>r.run_id===legacyId)).toMatchObject({outcome:'skipped',reason:'validation_failed',violations:expect.arrayContaining([expect.objectContaining({rule:'MODEL_POLICY_UNCLASSIFIED'})])});
    expect((await getRun(medium.body.runs[0].id)).model_policy.policy_decision.operation).toBe('batch_adjust');
  });
  it('S-47(k): batch carries, shrinks, or refuses further breach of origin bounds',async()=>{
    const p=testPolicy({version:2});p.classes[0].tier.floor='low';p.classes[1].tier.floor='low';p.classes[1].tier.ceiling='mid';p.classes[2].tier.floor='high';expect(api.reloadModelPolicy(p)).toBe(true);
    const a=await create(spec({task_class:'mechanical',reasoning_effort:'max',policy_override:{bounds:['effort_ceiling'],override_reason:'needed'}}));
    const b=await create(spec({task_class:'standard',policy_override:{bounds:['tier_ceiling'],override_reason:'needed'}}));
    const c=await create(spec({model:'@mid',policy_override:{bounds:['tier_floor'],override_reason:'needed'}}));
    const body={filter:{project_id:'p'},adjust:{tier_delta:-1},tier_rationale:'reduce',dry_run:false},h=headers();const r=await post('/v0/runs/batch-adjust',body,h);expect(r.status).toBe(200);
    expect((await getRun(a.body.runs[0].id)).model_policy.policy_decision.override.bounds).toEqual(['effort_ceiling']);expect((await getRun(b.body.runs[0].id)).model_policy.policy_decision.override).toBeNull();
    expect(r.body.results.find((r:any)=>r.run_id===c.body.runs[0].id)).toMatchObject({outcome:'skipped',reason:'validation_failed',violations:expect.arrayContaining([expect.objectContaining({override_not_carried:'beyond_approved'})])});
    expect((await post('/v0/runs/batch-adjust',body,h)).body).toEqual(r.body);
  });
  it('§10.7: durable batch progress recovers without repeating an adjusted item',async()=>{
    const a=await create(),b=await create(),aId=a.body.runs[0].id,bId=b.body.runs[0].id;
    rt.store.db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE ON api_runs WHEN NEW.id='${bId}' BEGIN SELECT RAISE(ABORT,'batch_fault'); END`);
    const body={filter:{project_id:'p'},adjust:{effort_delta:1},tier_rationale:'increase',dry_run:false},h=headers();expect((await post('/v0/runs/batch-adjust',body,h)).status).toBe(500);
    const first=await getRun(aId);expect(first.reasoning_effort.requested).toBe('high');expect((await post('/v0/runs/batch-adjust',body,h)).status).toBe(409);
    rt.store.db.exec('DROP TRIGGER fail_second');await api.close();api=createApiServer(cfg);url=(await api.listen(0,'127.0.0.1')).url;
    const replay=await post('/v0/runs/batch-adjust',body,h);expect(replay.status).toBe(200);expect(replay.headers.get('idempotent-replayed')).toBe('true');expect(await getRun(aId)).toEqual(first);expect((await getRun(bId)).reasoning_effort.requested).toBe('high');
  });

  it('§10.7: batch dry-run has no decisions, and critical/started targets are skipped',async()=>{
    const a=await create(),b=await create(spec({critical:true}));const id=a.body.runs[0].id,before=await getRun(id);
    const body={filter:{project_id:'p'},adjust:{effort_delta:1},tier_rationale:'preview',dry_run:true};const r=await post('/v0/runs/batch-adjust',body);expect(r.status).toBe(200);expect(r.body.results.find((r:any)=>r.run_id===id).outcome).toBe('adjusted');expect(r.body.results.find((r:any)=>r.run_id===b.body.runs[0].id).reason).toBe('critical');expect(await getRun(id)).toEqual(before);
    expect((rt.store.db.prepare('SELECT COUNT(*) c FROM api_journal').get() as any).c).toBe(2);
    const invalid=await post('/v0/runs/batch-adjust',{...body,policy_override:null});expect(invalid.status).toBe(400);
  });

  it('S-49(e): review class warnings have both directions, stable IDs and no subject mutation',async()=>{
    const alternate=structuredClone(cfg.runners[0]);alternate.id='reviewer';cfg.runners.push(alternate);
    const source=await create(spec({task_class:'standard'})),sourceId=source.body.runs[0].id;
    const reviewSpec=spec({role:'review',runner:'reviewer',task_class:'mechanical',review_of:{run_id:sourceId},degrade:[{capability:'read_only',mode:'advisory',reason:'fake simulation'}]});
    const validate=await post('/v0/runs/validate',{project_id:'p',level:'L2',runs:[reviewSpec]});expect(validate.status).toBe(200);expect(validate.body.warnings.find((w:any)=>w.rule==='REVIEW_CLASS_BELOW_SUBJECT')).toMatchObject({review_run_id:null,path:'runs[0].task_class'});
    const review=await post(`/v0/tasks/${source.body.task.id}/runs`,{runs:[reviewSpec]});expect(review.status).toBe(201);const reviewId=review.body.runs[0].id;
    expect(review.body.warnings.find((w:any)=>w.rule==='REVIEW_CLASS_BELOW_SUBJECT').review_run_id).toBe(reviewId);expect(review.body.runs[0].model_policy.policy_decision.warnings).toEqual(review.body.warnings.filter((w:any)=>w.rule==='REVIEW_CLASS_BELOW_SUBJECT'));
    const before=await getRun(reviewId),raised=await patch(sourceId,{task_class:'expert'});expect(raised.status).toBe(200);expect(raised.body.model_policy.policy_decision.warnings[0].review_run_id).toBe(reviewId);expect(await getRun(reviewId)).toEqual(before);
    const lowered=await patch(reviewId,{task_class:'mechanical'});expect(lowered.status).toBe(200);expect(lowered.body.model_policy.policy_decision.warnings[0].review_run_id).toBe(reviewId);
  });
  it('S-49(h): usage groups current task classes including legacy null and reworked dev counts',async()=>{
    const a=await create(spec({task_class:'mechanical'})),b=await create(spec({task_class:'expert'})),c=await create();
    rt.store.transaction(()=>{const id=c.body.runs[0].id,m=JSON.parse((rt.store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(id) as any).payload);delete m.model_policy;rt.store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(m),id);});
    const r=await fetch(url+'/v0/usage?group_by=task_class',{headers:headers()});expect(r.status).toBe(200);const body=await r.json() as any;expect(body.group_by).toEqual(['task_class']);expect(body.rows.reduce((n:number,r:any)=>n+r.runs,0)).toBe(3);expect(body.rows.map((r:any)=>r.group.task_class)).toEqual(expect.arrayContaining(['mechanical','expert',null]));expect(body.rows.reduce((n:number,r:any)=>n+r.dev_runs,0)).toBe(3);
    expect(a.status).toBe(201);expect(b.status).toBe(201);
  });

  it('§19.2: batch references bind warning IDs, and continue rehome checks the new subject class',async()=>{
    const alternate=structuredClone(cfg.runners[0]);alternate.id='reviewer';cfg.runners.push(alternate);
    const body={project_id:'p',title:'t',goal:'g',level:'L2',runs:[spec({ref:'source',task_class:'standard'}),spec({role:'review',runner:'reviewer',task_class:'standard',review_of:{run_id:'ref:source'},degrade:[{capability:'read_only',mode:'advisory',reason:'fake'}]})]};
    const made=await post('/v0/tasks',body);expect(made.status).toBe(201);const source=made.body.runs[0],review=made.body.runs[1];expect(review.review_of.run_id).toBe(source.id);expect(review.state).toBe('blocked');
    rt.store.transaction(()=>{const r=rt.store.get(source.id);r.state='paused';r.reason='supervisor_pause';rt.store.put(r);});
    const next=await post(`/v0/runs/${source.id}/continue`,{mode:'resume',overrides:{task_class:'expert'},rehome_dependents:true});expect(next.status).toBe(201);expect(next.body.rehome.rehomed[0].run_id).toBe(review.id);expect(next.body.run.model_policy.policy_decision.warnings[0].review_run_id).toBe(review.id);
    const after=await getRun(review.id);expect(after.review_of).toEqual({run_id:next.body.run.id,sha:null});expect(after.depends_on).toContain(next.body.run.id);expect(after.version).toBe(review.version+1);
  });
  it('§7.5: dependency cycles are rejected before a batch creates resources',async()=>{
    const r=await post('/v0/tasks',{project_id:'p',title:'t',goal:'g',level:'L2',runs:[spec({ref:'a',depends_on:['ref:b']}),spec({ref:'b',depends_on:['ref:a']})]});expect(r.status).toBe(422);expect(r.body.error.violations.some((v:any)=>v.rule==='DEP_CYCLE')).toBe(true);expect(rt.store.list()).toHaveLength(0);
  });

});
