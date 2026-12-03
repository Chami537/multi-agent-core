import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { Runtime } from '../../dist/core/runtime.js';
import { createApiServer,defaultFakeCapabilities } from '../../dist/api/index.js';
import { prompt,until } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('S-48 real fake-runner policy reconciliation',()=>{
 let root:string,rt:Runtime,api:any,url:string,caps:any,policy:any;let key=0;
 const headers=()=>({Authorization:'Bearer test','Supervisor-Protocol':'0.3','Content-Type':'application/json','Idempotency-Key':`k-${++key}`});
 const get=async(id:string)=>(await fetch(`${url}/v0/runs/${id}`,{headers:headers()})).json() as Promise<any>;
 const create=async(script:any,extra={})=>{const r=await fetch(url+'/v0/tasks',{method:'POST',headers:headers(),body:JSON.stringify({project_id:'p',title:'t',goal:'g',level:'L2',runs:[{role:'dev',title:'r',runner:'fake',model:'@mid',reasoning_effort:'medium',task_class:'complex',tier_rationale:'test',instructions:prompt(script),...extra}]})});expect(r.status).toBe(201);return (await r.json() as any).runs[0].id;};
 const settled=async(id:string)=>{await until(async()=>{await rt.tick();return ['done','failed','paused','interrupted'].includes(rt.store.get(id).state);},8000);return get(id);};
 const alerts=(id:string)=>rt.store.eventsSince(0,1000).events.filter(e=>e.run_id===id&&e.type==='alert');
 beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),'mac-a1-run-'));const repo=join(root,'repo');mkdirSync(repo);
  execFileSync('git',['init','-b','main',repo],{stdio:'ignore'});execFileSync('git',['-C',repo,'config','user.email','test@example.invalid']);execFileSync('git',['-C',repo,'config','user.name','Test']);writeFileSync(join(repo,'base'),'base');execFileSync('git',['-C',repo,'add','.']);execFileSync('git',['-C',repo,'commit','-m','base'],{stdio:'ignore'});
  rt=new Runtime({root:join(root,'rt'),globalLimit:4,hostConfig:{reviewer:{bridge:'fake'},alternate:{bridge:'fake'}},preserve:async(run,kind)=>{try{return {state:'saved',kind,sha:(()=>{execFileSync('git',['-C',run.workspace,'add','.']);execFileSync('git',['-C',run.workspace,'commit','--allow-empty','-m',`${kind} ${run.id}`],{stdio:'ignore',timeout:5000});return execFileSync('git',['-C',run.workspace,'rev-parse','HEAD'],{encoding:'utf8',timeout:5000}).trim();})(),error:null};}catch(e){return {state:'failed',kind,sha:null,error:String(e)}}},timing:{exitMs:300,graceMs:100,killMs:100}});
  caps=defaultFakeCapabilities();const high=caps[0].accounts[0].models[0];caps[0].accounts[0].models.push({...high,id:'fake-mid',tier:'mid',aliases:['mid-alias']},{...high,id:'other-mid',tier:'mid'},{...high,id:'fake-low',tier:'low'});
  policy=testPolicy();policy.classes.forEach((c:any)=>{c.tier.ceiling='mid';});
  api=createApiServer({runtime:rt,modelPolicy:policy,runners:caps,tokens:[{token:'test',token_id:'test',principal:'test',scopes:['read','submit','control','decide'],projects:['p']}],projects:[{id:'p',name:'p',default_branch:'main',workspace_path:repo,max_level:'L3',forbidden:[],limits:{concurrency:4},defaults:{timeouts:{total_s:120,idle_s:60},reclaim_after_s:3600}}]});url=(await api.listen(0,'127.0.0.1')).url;
 });
 afterEach(async()=>{for(const r of rt.store.list()) {rt.host.signal(r.runDir,r.segment,'SIGKILL');} await api.close();rt.close();rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();});
 const scenario=(steps:any[],extra={})=>({schema:'mac.fake-scenario/0.2',steps,...extra});
 it('S-48(h): final-only breach pauses before completed candidate, saves WIP, opens approval',async()=>{
  const id=await create(scenario([{op:'write_file',path:'work.txt',content:'saved'},{op:'complete',model_effective:'fake-low'}],{model_effective:null}));rt.start(id);const r=await settled(id);
  expect(r.state).toBe('paused');expect(r.state_reason).toMatchObject({code:'model_policy_breach',category:'guard'});expect(r.result.wip_sha).toMatch(/^[a-f0-9]{40}$/);expect(r.model_policy.effective).toMatchObject({model:{check:'out_of_policy'},action:'paused'});expect(rt.store.get(id).candidate?.stopPrecedes).toBe(true);
  const journals=await (await fetch(`${url}/v0/tasks/${r.task_id}/journal`,{headers:headers()})).json() as any;expect(journals.items.some((j:any)=>j.kind==='anomaly'&&j.data.stage==='outcome_candidate'&&j.data.outcome==='completed')).toBe(true);
  const breach=alerts(id).filter(e=>e.data.kind==='model_policy_breach');expect(breach).toHaveLength(1);expect(breach[0].data.detail).toMatchObject({segment:1,dimension:'model',admitted:'fake-mid',effective:'fake-low',action:'paused'});
  const approvals=await (await fetch(url+'/v0/approvals',{headers:headers()})).json() as any;expect(approvals.items.some((a:any)=>a.kind==='paused_run'&&a.subject.run_id===id&&a.reason.code==='model_policy_breach')).toBe(true);
 });
 it('S-48(a,c): in-range divergence alerts, aliases are consistent',async()=>{
  for(const [model,check] of [['other-mid','divergent'],['mid-alias','consistent']]) {const id=await create(scenario([{op:'complete'}],{model_effective:model}));rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.model_policy.effective.model.check).toBe(check);expect(alerts(id).filter(e=>e.data.kind==='model_policy_breach')).toHaveLength(0);if(check==='divergent')expect(alerts(id).find(e=>e.data.kind==='model_mismatch')?.data.detail).toMatchObject({policy_check:'divergent'});}
 });
 it('S-48(b,f): model_switch retains worst across recovery to consistent',async()=>{
  policy.classes.forEach((c:any)=>c.on_effective_breach='alert');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);
  const id=await create(scenario([{op:'model_switch',model:'fake-low',reason:'fallback'},{op:'model_switch',model:'fake-mid'},{op:'complete'}]));rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.model_policy.effective).toMatchObject({model:{effective:'fake-mid',check:'consistent',worst:{check:'out_of_policy',segment:1}},check:'out_of_policy',action:'alerted'});expect(alerts(id).filter(e=>e.data.kind==='model_policy_breach')).toHaveLength(1);
 });
 it('S-48(e): unreported stays null, then unverified; reporting none suppresses alert',async()=>{
  for(const reporting of ['session','none']) {caps[0].features.model_reporting=reporting;const id=await create(scenario([{op:'sleep',ms:60},{op:'complete'}],{model_effective:null}));rt.start(id);const r=await settled(id);expect(r.model_policy.effective.model).toMatchObject({effective:null,check:'unverified'});expect(alerts(id).filter(e=>e.data.kind==='model_policy_unverified'&&(e.data.detail as any).dimension==='model')).toHaveLength(reporting==='none'?0:1);}
 });
 it('S-48(h): simultaneous final budget breach wins; A1 still alerts',async()=>{
  const id=await create(scenario([{op:'step'},{op:'complete',model_effective:'fake-low'}],{model_effective:null}));
  const launch=vi.spyOn(rt.host,'launch').mockImplementation(()=>{});rt.start(id);launch.mockRestore();
  const run=rt.store.get(id);rt.store.transaction(()=>{run.maxSteps=0;rt.store.put(run);});
  const { ingest }=await import('../../dist/store/ingest.js');const { emptyUsage }=await import('../../dist/core/types.js');
  const path=join(root,'receipt.ndjson');const usage={...emptyUsage(),steps:1,turns:0,completeness:'exact'};
  const frames=[{type:'session.started',data:{native_session_id:null,native_version:null,model:{effective:null,effective_source:'unknown'},reasoning_effort:{effective:'medium',effective_source:'native_reported'}}},{type:'run.finished',data:{outcome:'completed',error:null,work_started:true,final_message:'done',usage,model:{effective:'fake-low',effective_source:'native_reported'},reasoning_effort:{effective:'medium',effective_source:'native_reported'},steps:1,turns:0,resume_token:null,native_session_id:null,native_exit:null}}];
  writeFileSync(path,frames.map((e,i)=>JSON.stringify({jsonrpc:'2.0',method:'event',params:{...e,seq:i+1,ts:new Date().toISOString()}})).join('\n')+'\n');ingest(rt.store,id,path);
  const actual=rt.store.get(id);expect(actual.stop?.kind).toBe('budget');expect(actual.candidate?.stopPrecedes).toBe(true);expect((await get(id)).model_policy.effective.action).toBe('alerted');expect(alerts(id).some(e=>e.data.kind==='model_policy_breach')).toBe(true);
 });
 it('S-48(h): alert policy permits completion when the final receipt first reveals a breach',async()=>{
  policy.classes.forEach((c:any)=>c.on_effective_breach='alert');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);
  const id=await create(scenario([{op:'complete',model_effective:'fake-low'}],{model_effective:null}));rt.start(id);const r=await settled(id);
  expect(r.state).toBe('done');expect(r.model_policy.effective).toMatchObject({check:'out_of_policy',action:'alerted'});expect(alerts(id).filter(e=>e.data.kind==='model_policy_breach')).toHaveLength(1);
 });
 it('S-48(c,d,g): uncatalogued and unmapped evidence breach; admitted override stays consistent',async()=>{
  for(const extra of [{model_effective:'foreign'},{effort_effective:null,effort_effective_native:'mystery'},{effort_effective:'xhigh'}]) {const id=await create(scenario([{op:'complete'}],extra));rt.start(id);const r=await settled(id);expect(r.state).toBe('paused');expect(r.model_policy.effective.check).toBe('out_of_policy');}
  const id=await create(scenario([{op:'complete'}]),{model:'@low',policy_override:{bounds:['tier_floor'],override_reason:'needed'}});rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.model_policy.effective).toMatchObject({model:{check:'consistent'},admitted_range:{tier:{min:'low',max:'mid'}}});expect(alerts(id)).toHaveLength(0);
 });
 it('S-48(f): second segment reports current consistent and preserves first segment worst',async()=>{
  policy.classes.forEach((c:any)=>c.on_effective_breach='alert');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);
  const id=await create(scenario([{op:'model_switch',model:'fake-low'},{op:'await_input'},{op:'model_switch',model:'fake-mid'},{op:'complete'}]),{interaction:'interactive'});rt.start(id);
  await until(async()=>{await rt.tick();return rt.store.get(id).state==='waiting'&&!rt.store.get(id).finalizing;});
  expect((await get(id)).model_policy.effective.model.worst).toMatchObject({check:'out_of_policy',segment:1});
  rt.message(id,'next','go');rt.start(id);const r=await settled(id);expect(r.model_policy.effective).toMatchObject({segment:2,model:{effective:'fake-mid',check:'consistent',worst:{check:'out_of_policy',segment:1}},check:'out_of_policy'});
 });
 it('S-48(i): no-report T8 is excluded, then successful retry is consistent',async()=>{
  const id=await create('quota_before_work');rt.start(id);await until(async()=>{await rt.tick();return rt.store.get(id).state==='queued';});
  expect((await get(id)).model_policy.effective.segment).toBeNull();expect(alerts(id).filter(e=>e.data.kind==='model_policy_unverified')).toHaveLength(0);
  rt.store.transaction(()=>{const r=rt.store.get(id);r.prompt=prompt(scenario([{op:'complete'}]));rt.store.put(r);});rt.start(id);const r=await settled(id);expect(r.model_policy.effective).toMatchObject({segment:2,check:'consistent'});
 });

 it('S-47(g): frozen primary dispatches approved fallback and uses its admitted range',async()=>{
  const account=caps[0].accounts[0];caps[0].accounts.push({...structuredClone(account),id:'fallback'});
  const id=await create(scenario([{op:'complete'}]),{account:'fake',fallbacks:[{runner:'fake',account:'fallback',model:'@low',reasoning_effort:'medium',degrade:[]}],policy_override:{bounds:['tier_floor'],override_reason:'fallback needed'}});
  account.status='cooldown';rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.placement.active_fallback_index).toBe(0);expect(r.model_policy.effective).toMatchObject({placement:'fallback:0',admitted:{model:'fake-low'},admitted_range:{tier:{min:'low',max:'mid'}},model:{check:'consistent'}});
 });
 it('S-43(e),S-47(m),S-49(f): auto_continue admits with framework or records one permanent blocked attempt',async()=>{
  const failure=scenario([{op:'fail',error:{code:'quota_exhausted'},work_started:true}]);
  const id=await create(failure,{on_interrupt:'auto_continue',model:'@low',policy_override:{bounds:['tier_floor'],override_reason:'needed'}});rt.start(id);await settled(id);
  const source=await get(id);expect(source.continued_by).toHaveLength(1);const successor=await get(source.continued_by[0]);expect(successor.model_policy).toMatchObject({requested:{policy_override_source:'carried'},policy_decision:{operation:'auto_continue',decided_by:'framework',previous_decision_id:source.model_policy.policy_decision.decision_id,override:{by:'test',carried_from:source.model_policy.policy_decision.decision_id}}});
  const second=await create(scenario([{op:'sleep',ms:100},{op:'fail',error:{code:'quota_exhausted'},work_started:true}]),{on_interrupt:'auto_continue'});rt.start(second);
  policy.classes.forEach((c:any)=>c.effort.floor='high');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);const blocked=await settled(second),version=blocked.version;expect(blocked.state).toBe('interrupted');expect(blocked.continued_by).toEqual([]);
  expect(alerts(second).filter(e=>e.data.kind==='model_policy_auto_continue_blocked')).toHaveLength(1);
  policy.classes.forEach((c:any)=>c.effort.floor='medium');expect(api.reloadModelPolicy({...policy,version:3})).toBe(true);await rt.tick();expect((await get(second)).version).toBe(version);expect((await get(second)).continued_by).toEqual([]);
  const manual=await fetch(`${url}/v0/runs/${second}/continue`,{method:'POST',headers:headers(),body:JSON.stringify({mode:'takeover',overrides:{reasoning_effort:'high'}})});expect(manual.status).toBe(201);expect((await manual.json() as any).run.model_policy.policy_decision.operation).toBe('continue');
 });

 it('Review dependency resolves SHA and becomes dispatchable after its subject completes',async()=>{
  const reviewer=structuredClone(caps[0]);reviewer.id='reviewer';caps.push(reviewer);
  const source=await create(scenario([{op:'complete'}]));const taskId=rt.store.get(source).taskId;
  const response=await fetch(`${url}/v0/tasks/${taskId}/runs`,{method:'POST',headers:headers(),body:JSON.stringify({runs:[{role:'review',title:'review',instructions:prompt(scenario([{op:'complete'}])),runner:'reviewer',model:'@mid',reasoning_effort:'medium',task_class:'complex',tier_rationale:'review',review_of:{run_id:source},degrade:[{capability:'read_only',mode:'advisory',reason:'fake simulation'}]}]})});expect(response.status).toBe(201);const review=(await response.json() as any).runs[0];expect(review.state).toBe('blocked');
  rt.start(source);await settled(source);const ready=await get(review.id);expect(ready.state).toBe('queued');expect(ready.review_of.sha).toBe(rt.store.get(source).workspaceHead);rt.start(review.id);expect(rt.store.get(review.id).state).toBe('running');await settled(review.id);
 });

 it('Native-only mapped effort remains backed by reported evidence',async()=>{
  const id=await create(scenario([{op:'complete'}],{effort_effective:null,effort_effective_native:'m'}));rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.model_policy.effective.reasoning_effort).toMatchObject({effective:'medium',effective_native:'m',source:'runner_reported',check:'consistent'});expect(r.reasoning_effort.effective).toBe('medium');
 });
 it('N3: deferred pinned review SHA is rechecked on completion and before real dispatch',async()=>{
  const reviewer=structuredClone(caps[0]);reviewer.id='reviewer';caps.push(reviewer);
  const oldSha=execFileSync('git',['-C',join(root,'repo'),'rev-parse','HEAD'],{encoding:'utf8',timeout:5000}).trim();
  const source=await create(scenario([{op:'write_file',path:'new.txt',content:'new'},{op:'complete'}]));
  const response=await fetch(`${url}/v0/tasks/${rt.store.get(source).taskId}/runs`,{method:'POST',headers:headers(),body:JSON.stringify({runs:[{role:'review',title:'review',instructions:prompt(scenario([{op:'complete'}])),runner:'reviewer',model:'@mid',reasoning_effort:'medium',task_class:'complex',tier_rationale:'review',review_of:{run_id:source,sha:oldSha},read_only:false}]})});expect(response.status).toBe(201);const review=(await response.json() as any).runs[0];
  rt.start(source);await settled(source);expect(rt.store.get(source).workspaceHead).not.toBe(oldSha);expect((await get(review.id)).state).toBe('held');
  // A stale queued row after restart must still fail closed at the launch gate.
  rt.store.transaction(()=>{const r=rt.store.get(review.id);r.state='queued';r.reason=null;rt.store.put(r);});
  expect(()=>rt.start(review.id)).toThrow('capacity_or_state_unavailable');expect(rt.store.get(review.id).segment).toBe(0);expect(rt.store.get(review.id).state).toBe('held');
 });
 it('N1: dispatch compares the actual subject fallback runner without replacing its A1 decision',async()=>{
  const alternate=structuredClone(caps[0]);alternate.id='alternate';caps.push(alternate);
  const source=await create(scenario([{op:'complete'}]),{fallbacks:[{runner:'alternate',model:'@mid',reasoning_effort:'medium'}]});
  const response=await fetch(`${url}/v0/tasks/${rt.store.get(source).taskId}/runs`,{method:'POST',headers:headers(),body:JSON.stringify({runs:[{role:'review',title:'review',instructions:prompt(scenario([{op:'complete'}])),runner:'alternate',model:'@mid',reasoning_effort:'medium',task_class:'complex',tier_rationale:'review',review_of:{run_id:source},read_only:false}]})});expect(response.status).toBe(201);const review=(await response.json() as any).runs[0],decision=review.model_policy.policy_decision;
  caps[0].health.status='down';rt.start(source);await settled(source);expect((await get(source)).placement.runner).toBe('alternate');
  expect((await get(review.id)).state).toBe('held');expect(()=>rt.start(review.id)).toThrow('capacity_or_state_unavailable');expect(rt.store.get(review.id).segment).toBe(0);expect((await get(review.id)).model_policy.policy_decision).toEqual(decision);
 });
 it('S-43(e): an unclassified legacy source is blocked once on automatic continuation',async()=>{
  const id=await create(scenario([{op:'sleep',ms:100},{op:'fail',error:{code:'quota_exhausted'},work_started:true}]),{on_interrupt:'auto_continue'});rt.start(id);
  rt.store.transaction(()=>{const row=rt.store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(id) as {payload:string};const m=JSON.parse(row.payload);delete m.model_policy;rt.store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(m),id);});
  const r=await settled(id),version=r.version;expect(r.continued_by).toEqual([]);const alert=alerts(id).find(e=>e.data.kind==='model_policy_auto_continue_blocked');expect((alert?.data.detail as any).violations.some((v:any)=>v.rule==='MODEL_POLICY_UNCLASSIFIED')).toBe(true);await rt.tick();expect((await get(id)).version).toBe(version);
 });
 it('S-45(b): uncontrolled effort with explicit permission is not applicable in a real segment',async()=>{
  caps[0].accounts[0].models.find((m:any)=>m.id==='fake-mid').efforts=['default'];
  for(const allow of [false,true]) {
   if(allow) {policy.classes.forEach((c:any)=>c.uncontrolled_effort='allow');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);}
   const id=await create(scenario([{op:'complete'}]),{reasoning_effort:'default',...(allow?{}:{policy_override:{bounds:['uncontrolled_effort'],override_reason:'no controlled option'}})});rt.start(id);const r=await settled(id);
   expect(r.state).toBe('done');expect(r.model_policy.policy_decision.placements[0].result.effort).toBe('uncontrolled');expect(r.model_policy.effective.reasoning_effort.check).toBe('not_applicable');expect(r.model_policy.effective.admitted_range.effort).toBeNull();
  }
 });
 it('S-49(c): tightened policy does not re-admit an already queued run on start',async()=>{
  const id=await create(scenario([{op:'complete'}])),before=(await get(id)).model_policy.policy_decision;
  policy.classes.forEach((c:any)=>c.effort.floor='high');expect(api.reloadModelPolicy({...policy,version:2})).toBe(true);
  rt.start(id);const r=await settled(id);expect(r.state).toBe('done');expect(r.model_policy.policy_decision).toEqual(before);expect(r.model_policy.effective.check).toBe('consistent');
 });

 it('S-47(c),S-48(h): effective journal failure rolls back reports, guard, candidate, cursor and alerts',async()=>{
  const id=await create(scenario([{op:'complete'}]));const launch=vi.spyOn(rt.host,'launch').mockImplementation(()=>{});rt.start(id);launch.mockRestore();
  const {ingest,cursor}=await import('../../dist/store/ingest.js');const {emptyUsage}=await import('../../dist/core/types.js');
  const before=await get(id),seq=rt.store.meta().high,path=join(root,'rollback.ndjson'),usage={...emptyUsage(),steps:1,turns:0,completeness:'exact'};
  const frames=[{type:'session.started',data:{native_session_id:null,native_version:null,model:{effective:null,effective_source:'unknown'},reasoning_effort:{effective:'medium',effective_source:'native_reported'}}},{type:'run.finished',data:{outcome:'completed',error:null,work_started:true,final_message:'done',usage,model:{effective:'fake-low',effective_source:'native_reported'},reasoning_effort:{effective:'medium',effective_source:'native_reported'},steps:1,turns:0,resume_token:null,native_session_id:null,native_exit:null}}];
  writeFileSync(path,frames.map((e,i)=>JSON.stringify({jsonrpc:'2.0',method:'event',params:{...e,seq:i+1,ts:new Date().toISOString()}})).join('\n')+'\n');
  rt.store.db.exec("CREATE TRIGGER fail_effective BEFORE INSERT ON api_journal WHEN json_extract(NEW.payload,'$.data.stage')='effective' BEGIN SELECT RAISE(ABORT,'effective_fault'); END");
  expect(()=>ingest(rt.store,id,path)).toThrow('effective_fault');expect(await get(id)).toEqual(before);expect(rt.store.get(id).stop).toBeNull();expect(rt.store.get(id).candidate).toBeNull();expect(cursor(rt.store,id,1).offset).toBe(0);expect(rt.store.meta().high).toBe(seq);
  rt.store.db.exec('DROP TRIGGER fail_effective');expect(ingest(rt.store,id,path)).toBe(2);expect(rt.store.get(id).stop?.reason).toBe('model_policy_breach');expect(rt.store.get(id).candidate?.stopPrecedes).toBe(true);const after=await get(id),afterSeq=rt.store.meta().high;expect(ingest(rt.store,id,path)).toBe(0);expect(await get(id)).toEqual(after);expect(rt.store.meta().high).toBe(afterSeq);
 });

});
