import { execFileSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createApiServer,defaultFakeCapabilities } from '../../dist/api/index.js';
import { loadModelPolicy } from '../../dist/core/model-policy.js';
import { Runtime } from '../../dist/core/runtime.js';
import { markerPreserver,prompt,until } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('Independent A1 review regression controls R1–R7',()=>{
 let root:string,rt:Runtime,api:any,url:string;let key=0;
 const headers=()=>({Authorization:'Bearer test','Supervisor-Protocol':'0.3','Content-Type':'application/json','Idempotency-Key':`k-${++key}`});
 const spec=(extra={})=>({role:'dev',title:'r',instructions:'work',runner:'fake',model:'@high',task_class:'complex',reasoning_effort:'medium',tier_rationale:'test',...extra});
 const post=async(path:string,body:any)=>{const r=await fetch(url+path,{method:'POST',headers:headers(),body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any};};
 const create=async(extra={})=>{const r=await post('/v0/tasks',{project_id:'p',title:'t',goal:'g',level:'L2',runs:[spec(extra)]});expect(r.status).toBe(201);return r.body.runs[0].id;};
 const get=async(id:string)=>(await fetch(url+`/v0/runs/${id}`,{headers:headers()})).json() as Promise<any>;
 const patch=async(id:string,body:any)=>{const run=await get(id);const r=await fetch(url+`/v0/runs/${id}`,{method:'PATCH',headers:{...headers(),'If-Match':`"${run.version}"`},body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any};};
 const scenario=(steps:any[],extra={})=>({schema:'mac.fake-scenario/0.2',steps,...extra});
 beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),'mac-a1-audit-'));const repo=join(root,'repo');mkdirSync(repo);
  for(const args of [['init','-b','main',repo],['-C',repo,'config','user.email','test@example.invalid'],['-C',repo,'config','user.name','Test']])execFileSync('git',args,{stdio:'ignore',timeout:5000});writeFileSync(join(repo,'base'),'base');execFileSync('git',['-C',repo,'add','.'],{timeout:5000});execFileSync('git',['-C',repo,'commit','-m','base'],{stdio:'ignore',timeout:5000});
  rt=new Runtime({root:join(root,'rt'),globalLimit:4,preserve:markerPreserver,timing:{exitMs:100,graceMs:100,killMs:100}});
  api=createApiServer({runtime:rt,modelPolicy:testPolicy(),runners:defaultFakeCapabilities(),tokens:[{token:'test',token_id:'test',principal:'test',scopes:['read','submit','control','decide'],projects:['p']}],projects:[{id:'p',name:'p',default_branch:'main',workspace_path:repo,max_level:'L3',forbidden:[],limits:{concurrency:4},defaults:{timeouts:{total_s:120,idle_s:60},reclaim_after_s:3600}}]});url=(await api.listen()).url;
 });
 afterEach(async()=>{for(const r of rt.store.list())rt.host.signal(r.runDir,r.segment,'SIGKILL');await api.close();rt.close();rmSync(root,{recursive:true,force:true});});
 it.each(['tier','effort','uncontrolled_effort','on_effective_breach'])('R2: rejects enum-array coercion for %s',field=>{
  const p:any=testPolicy();for(const c of p.classes)if(field==='tier'||field==='effort')c[field].floor=[c[field].floor];else c[field]=[c[field]];
  expect(()=>loadModelPolicy(p,['fake'])).toThrow('MODEL_POLICY_CONFIG_INVALID');
 });
 it.each([42,{},[null],[42],[[]]])('R4: malformed fallback %j yields schema dry-run result',async fallbacks=>{
  const r=await post('/v0/runs/validate',{project_id:'p',level:'L2',runs:[spec({fallbacks})]});expect(r.status).toBe(200);expect(r.body.ok).toBe(false);expect(r.body.violations.some((v:any)=>v.rule==='SCHEMA_INVALID')).toBe(true);expect(JSON.stringify(r.body.violations)).not.toContain('MODEL_POLICY_');expect(r.body.resolved[0].model_policy).toBeNull();
 });
 it('R5,R6: PATCH/continue reject incomplete and unknown fallback fields without mutation',async()=>{
  const id=await create(),before=await get(id),bad={fallbacks:[{runner:'fake',reasoning_effort:'medium'}]};
  const r=await patch(id,bad);expect(r.status).toBe(400);expect(r.body.error.code).toBe('invalid_request');expect(r.body.error).not.toHaveProperty('violations');expect(await get(id)).toEqual(before);
  const unknown=await patch(id,{fallbacks:[{runner:'fake',model:'@high',reasoning_effort:'medium',secret_unknown:true}]});expect(unknown.status).toBe(400);expect(unknown.body.error.details.unknown_fields).toContain('fallbacks[0].secret_unknown');expect(await get(id)).toEqual(before);
  rt.store.transaction(()=>{const r=rt.store.get(id);r.state='paused';r.reason='supervisor_pause';rt.store.put(r);});
  const next=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides:bad});expect(next.status).toBe(400);expect(next.body.error).not.toHaveProperty('violations');
  const nextUnknown=await post(`/v0/runs/${id}/continue`,{mode:'resume',overrides:{fallbacks:[{runner:'fake',model:'@high',reasoning_effort:'medium',secret_unknown:true}]}});expect(nextUnknown.status).toBe(400);expect(nextUnknown.body.error.details.unknown_fields).toContain('overrides.fallbacks[0].secret_unknown');
 });
 it('R1: a reporting T8 retains its segment breach and strongest action',async()=>{
  const p=testPolicy({version:2});p.classes.forEach((c:any)=>c.on_effective_breach='alert');expect(api.reloadModelPolicy(p)).toBe(true);
  const id=await create({instructions:prompt(scenario([{op:'model_switch',model:'foreign'},{op:'model_switch',model:'fake-high'},{op:'fail',error:{code:'quota_exhausted'},work_started:false}]))});rt.start(id);await until(async()=>{await rt.tick();return rt.store.get(id).state==='queued';});
  expect((await get(id)).model_policy.effective).toMatchObject({segment:1,model:{effective:'fake-high',check:'consistent',worst:{check:'out_of_policy',segment:1}},check:'out_of_policy',action:'alerted'});
 });
 it('R3: a stopped, drained endpoint without receipt becomes unverified',async()=>{
  const id=await create({instructions:prompt(scenario([{op:'hang'}],{model_effective:null,effort_effective:null}))});rt.start(id);
  await until(async()=>{await rt.tick();return rt.store.get(id).reportedModel?.effective_source==='unknown';});const running=rt.store.get(id);rt.stop(id,'pause');rt.host.signal(running.runDir,running.segment,'SIGKILL');
  await until(async()=>{await rt.tick();return rt.store.get(id).state==='paused';});const r=await get(id);expect(r.model_policy.effective.model.check).toBe('unverified');expect(r.model_policy.effective.reasoning_effort.check).toBe('unverified');
  expect(rt.store.eventsSince(0,1000).events.filter(e=>e.run_id===id&&e.type==='alert'&&e.data.kind==='model_policy_unverified')).toHaveLength(2);
 });
 it('R7: nonretryable region restriction never auto-continues',async()=>{
  const id=await create({on_interrupt:'auto_continue',instructions:prompt(scenario([{op:'fail',error:{code:'region_restricted'},work_started:true}]))});rt.start(id);await until(async()=>{await rt.tick();return rt.store.get(id).state==='interrupted';});expect((await get(id)).continued_by).toEqual([]);expect(rt.store.list()).toHaveLength(1);
 });
});
