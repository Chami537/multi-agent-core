import { effortNames } from '../core/launch.js';
import type { Store } from '../store/database.js';
import { move } from '../core/lifecycle.js';
import { stateEvent } from '../store/ingest.js';
import { EFFORT_LADDER, TIERS, type ModelPolicy } from '../core/model-policy.js';
import type { IdempotencyManager, IdempotencyScope } from './idempotency.js';
import { chooseDispatchTarget, specFromRun } from './dispatch.js';
import { validateSelection, decisionJournal } from './model-policy.js';
import { validateRunSpec, type RunnerAdmissionVerifier } from './validation.js';
import type { ProjectConfig, RunMetadata, RunnerCapability, TaskRecord } from './types.js';

export interface BatchRequest {
  filter: {project_id?: string|null;task_id?: string|null;runner?: string|null;states?: string[];include_critical?: boolean};
  adjust: {tier_delta?:number;effort_delta?:number}; tier_rationale:string; dry_run:boolean;
}
interface Plan {
  scope:IdempotencyScope;request:BatchRequest;by:string;projects:string[];targets:{id:string;version:number}[];results:Record<string,unknown>[];
}
export interface BatchContext {store:Store;runners:RunnerCapability[];projectMap:Map<string,ProjectConfig>;policy:()=>ModelPolicy;idempotency:IdempotencyManager;admissionCheck?:RunnerAdmissionVerifier|undefined}
const eligibleStates=['queued','blocked','held','paused'];
export function batchRequestValid(body:Record<string,unknown>): body is unknown & BatchRequest & Record<string,unknown> {
  const f=body.filter,a=body.adjust;
  if (!f||typeof f!=='object'||Array.isArray(f)||!a||typeof a!=='object'||Array.isArray(a)) return false;
  const filter=f as Record<string,unknown>,adjust=a as Record<string,unknown>;
  if(Object.keys(body).some(k=>!['filter','adjust','tier_rationale','dry_run'].includes(k))||Object.keys(filter).some(k=>!['project_id','task_id','runner','states','include_critical'].includes(k))||Object.keys(adjust).some(k=>!['tier_delta','effort_delta'].includes(k))) return false;
  if(['project_id','task_id','runner'].some(k=>filter[k]!==undefined&&filter[k]!==null&&typeof filter[k]!=='string')) return false;
  if(filter.states!==undefined&&(!Array.isArray(filter.states)||!filter.states.length||filter.states.some(s=>typeof s!=='string'||!eligibleStates.includes(s)))) return false;
  if(filter.include_critical!==undefined&&typeof filter.include_critical!=='boolean') return false;
  if(typeof body.tier_rationale!=='string'||!body.tier_rationale.trim()||body.tier_rationale.length>200||typeof body.dry_run!=='boolean') return false;
  if(Object.values(adjust).some(v=>!Number.isSafeInteger(v))||(!adjust.tier_delta&&!adjust.effort_delta)) return false;
  return true;
}
function metadata(store:Store,id:string):RunMetadata {
  return JSON.parse((store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(id) as {payload:string}).payload) as RunMetadata;
}
function savePlan(ctx:BatchContext,plan:Plan):void {
  const s=plan.scope;
  ctx.store.db.prepare('INSERT INTO api_batch_plans(principal,method,path,idempotency_key,payload) VALUES (?,?,?,?,?) ON CONFLICT(principal,method,path,idempotency_key) DO UPDATE SET payload=excluded.payload').run(s.principal,s.method,s.path,s.key,JSON.stringify(plan));
}
function item(ctx:BatchContext,plan:Plan,target:Plan['targets'][number],commit:boolean):Record<string,unknown> {
  const {store}=ctx,run=store.get(target.id),meta=metadata(store,target.id),body=plan.request;
  const skip=(reason:string,extra={})=>({run_id:run.id,outcome:'skipped',reason,...extra});
  if(run.version!==target.version||!eligibleStates.includes(run.state)||run.segment>0) return skip('state_changed');
  if(meta.critical&&!body.filter.include_critical) return skip('critical');
  const task=JSON.parse((store.db.prepare('SELECT payload FROM api_tasks WHERE id=?').get(run.taskId) as {payload:string}).payload) as TaskRecord;
  const project=ctx.projectMap.get(run.projectId)!;
  const spec=specFromRun(meta,run);
  const from={model:String(spec.model),reasoning_effort:String(spec.reasoning_effort)};
  // Unclassified targets must report the policy error even if adjustment cannot be computed.
  if(!meta.model_policy?.task_class) {
    const validation=validateSelection({spec,pathPrefix:'',policy:ctx.policy(),store,by:plan.by,decide:false,previous:meta.model_policy,operation:'batch_adjust',waiversExplicit:false,taskLevel:task.level,project,runners:ctx.runners,admissionCheck:ctx.admissionCheck});
    return skip('validation_failed',{violations:validation.violations});
  }
  if(spec.reasoning_effort==='default') return skip('not_adjustable');
  const before=validateRunSpec({spec,pathPrefix:'',taskLevel:task.level,project,runners:ctx.runners,admissionCheck:ctx.admissionCheck});
  if(!before.resolved) return skip('validation_failed',{violations:before.violations});
  let model=from.model,effort=from.reasoning_effort;
  const account=before.resolved.runner.accounts.find(a=>a.id===meta.placement.account) ?? before.resolved.runner.accounts.find(a=>a.id===before.resolved!.candidates[0]!.account)!;
  const current=before.resolved.candidates.find(c=>c.account===account.id) ?? before.resolved.candidates[0]!;
  const tierIndex=TIERS.indexOf((model.startsWith('@')?model.slice(1):current.tier) as typeof TIERS[number]);
  const tierDelta=body.adjust.tier_delta??0;
  const targetTier=TIERS[tierIndex+tierDelta];
  if(!targetTier) return skip(tierDelta<0?'at_floor':'at_ceiling');
  let modelEntry=account.models.find(m=>m.id===current.model)!;
  if(tierDelta) {
    const targetModel=account.models.find(m=>m.tier===targetTier&&m.preferred_for_tier&&m.availability!=='unavailable');
    if(!targetModel) return skip('validation_failed',{violations:[{rule:'TIER_UNRESOLVABLE',kind:'capability',path:'model.requested',message:'No preferred model in target tier'}]});
    model=model.startsWith('@')?`@${targetTier}`:targetModel.id;modelEntry=targetModel;
  }
  if(body.adjust.effort_delta) {
    const supported=effortNames(modelEntry.efforts);
    const ladder=EFFORT_LADDER.filter(e=>supported.includes(e));
    const index=ladder.indexOf(effort as typeof EFFORT_LADDER[number]);
    if(index<0) return skip('not_adjustable');
    const next=ladder[index+body.adjust.effort_delta];
    if(!next) return skip(body.adjust.effort_delta<0?'at_floor':'at_ceiling');effort=next;
  }
  Object.assign(spec,{model,reasoning_effort:effort,tier_rationale:body.tier_rationale});
  const check=validateSelection({spec,pathPrefix:'',policy:ctx.policy(),store,by:plan.by,decide:false,previous:meta.model_policy,operation:'batch_adjust',waiversExplicit:false,taskLevel:task.level,project,runners:ctx.runners,admissionCheck:ctx.admissionCheck});
  for(const v of check.violations) if(v.path==='model'||v.path==='reasoning_effort') v.path=`${v.path}.requested`;
  if(check.violations.length) return skip('validation_failed',{violations:check.violations});
  if(commit) {
    meta.model_policy=check.modelPolicy!;meta.model_record.requested=model;meta.effort_record.requested=effort;meta.tier_rationale=body.tier_rationale;
    const fromState=run.state;
    const available=chooseDispatchTarget(run,meta,project,task.level,ctx.runners,store,ctx.admissionCheck);
    if(run.state!=='paused') {
      const to=meta.depends_on.some(id=>store.get(id).state!=='done')?'blocked':available?'queued':'held';
      if(to!==run.state) move(run,to,to==='blocked'?'dependency_pending':to==='held'?'no_legal_target':null,undefined);
    }
    run.version++;store.put(run);store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(meta),run.id);decisionJournal(store,meta,Date.now(),check.warnings);
    store.emit('run.updated',{version:run.version,changes:{model,reasoning_effort:effort,model_policy:meta.model_policy}},run);
    if(fromState!==run.state) stateEvent(store,run,fromState,Date.now());
  }
  return {run_id:run.id,outcome:'adjusted',from,to:{model,reasoning_effort:effort}};
}
export function beginBatch(ctx:BatchContext,scope:IdempotencyScope,request:BatchRequest,by:string,projects:string[]):string {
  const plan:Plan={scope,request:structuredClone(request),by,projects:[...projects],targets:[],results:[]};
  ctx.store.transaction(()=> {
    for(const run of ctx.store.list()) {
      const meta=metadata(ctx.store,run.id),f=request.filter;
      if(!projects.includes('*')&&!projects.includes(run.projectId)) continue;
      if(f.project_id&&run.projectId!==f.project_id||f.task_id&&run.taskId!==f.task_id||f.runner&&meta.placement.runner!==f.runner) continue;
      if(!(f.states??eligibleStates).includes(run.state)) continue;
      plan.targets.push({id:run.id,version:run.version});
    }
    if(request.dry_run) {
      plan.results=plan.targets.map(t=>item(ctx,plan,t,false));
      ctx.idempotency.completeInTransaction(scope,200,response(plan),Date.now(),request.filter.project_id??null);
    } else savePlan(ctx,plan);
  });
  if(request.dry_run) return response(plan);
  return finishBatch(ctx,plan);
}
function response(plan:Plan):string {return JSON.stringify({dry_run:plan.request.dry_run,matched:plan.targets.length,results:plan.results});}
function finishBatch(ctx:BatchContext,plan:Plan):string {
  for(let i=plan.results.length;i<plan.targets.length;i++) ctx.store.transaction(()=>{plan.results.push(item(ctx,plan,plan.targets[i]!,true));savePlan(ctx,plan);});
  const body=response(plan);
  ctx.store.transaction(()=>ctx.idempotency.completeInTransaction(plan.scope,200,body,Date.now(),plan.request.filter.project_id??null));
  return body;
}
export function recoverBatches(ctx:BatchContext):void {
  const rows=ctx.store.db.prepare("SELECT p.payload FROM api_batch_plans p JOIN api_idempotency i USING(principal,method,path,idempotency_key) WHERE i.status='in_progress' ORDER BY p.rowid").all() as {payload:string}[];
  for(const row of rows) finishBatch(ctx,JSON.parse(row.payload) as Plan);
}
