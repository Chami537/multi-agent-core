import { effortName } from '../core/launch.js';
import { reviewAndDependencies, type BatchRun } from './review-policy.js';
import { fallbackSpec } from './dispatch.js';
import type { Store } from '../store/database.js';
import { ulid } from './protocol.js';
import type { ModelPolicy } from '../core/model-policy.js';
import { evaluateModelPolicy, type AdmissionPlacement, type ModelPolicyRecord, type PolicyDecision } from '../core/model-policy-admission.js';
import { validateRunSpec } from './validation.js';
import type { JournalRecord, RunMetadata, WarningItem } from './types.js';

export function originDecision(store: Store, previous?: ModelPolicyRecord | null): PolicyDecision | null {
  const decision = previous?.policy_decision;
  const id = decision?.override?.carried_from;
  if (!id) return decision ?? null;
  const row = store.db.prepare("SELECT payload FROM api_journal WHERE json_extract(payload,'$.data.policy_decision.decision_id')=? AND json_extract(payload,'$.data.stage')='decision'").get(id) as {payload:string}|undefined;
  return row ? (JSON.parse(row.payload) as JournalRecord).data.policy_decision as PolicyDecision : null;
}

export function validateSelection(params: Parameters<typeof validateRunSpec>[0] & {
  policy: ModelPolicy; store: Store; by: string; decide: boolean; previous?: ModelPolicyRecord | null | undefined;
  inputFields?: Record<string,unknown> | undefined; waiversExplicit?: boolean | undefined;
  runId?: string | undefined; batchRuns?: BatchRun[] | undefined;
  operation?: PolicyDecision['operation'] | undefined; overrideInput?: unknown; classPath?: string; overridePath?: string;
}) {
  const check = validateRunSpec(params);
  if(check.violations.some(v=>v.rule==='SCHEMA_INVALID')) return {...check, modelPolicy:null};
  const specs: Record<string, unknown>[] = [params.spec, ...((params.spec.fallbacks as Record<string, unknown>[] | undefined) ?? []).map(f => fallbackSpec(params.spec,f))];
  const placements: AdmissionPlacement[] = [];
  specs.forEach((spec,i) => {
    const path = i === 0 ? params.pathPrefix : `${params.pathPrefix}.fallbacks[${i-1}]`;
    const validation = i === 0 ? check : validateRunSpec({...params,spec,pathPrefix:path});
    if (i > 0) {check.violations.push(...validation.violations);check.warnings.push(...validation.warnings);}
    placements.push({placement:i===0?'primary':`fallback:${i-1}`,runner:String(spec.runner),account:spec.account as string|null ?? null,model:String(spec.model),reasoning_effort:String(spec.reasoning_effort),path,
      tiers:validation.resolved?.candidates.map(c=>c.tier) ?? [],controlled:validation.resolved?.candidates.map(c => {
        const runner = params.runners.find(r=>r.id===c.runner)!;
        return runner.accounts.find(a=>a.id===c.account)!.models.find(m=>m.id===c.model)!.efforts.some(e=>effortName(e)!=='default');
      }) ?? []});
  });
  if(check.violations.some(v=>v.rule==='SCHEMA_INVALID')) return {...check, modelPolicy:null};
  const review=reviewAndDependencies({store:params.store,spec:params.spec,projectId:params.project.id,path:params.operation==='patch'?'':params.pathPrefix,runId:params.runId,batchRuns:params.batchRuns,decide:params.decide,waiversExplicit:params.waiversExplicit??!params.previous,operation:params.operation,resolveTiers:spec=>validateRunSpec({...params,spec}).resolved?.candidates.map(c=>c.tier)??[]});
  check.violations.push(...review.violations);check.warnings.push(...review.warnings);
  const evaluation = evaluateModelPolicy({policy:params.policy,taskClass:params.spec.task_class,placements,
    override:params.overrideInput !== undefined ? params.overrideInput : params.spec.policy_override,
    previous:params.previous ?? null,origin:originDecision(params.store,params.previous),decide:params.decide,by:params.by,
    operation:params.operation??'create',now:Date.now(),warnings:review.warnings.filter(w=>w.rule==='REVIEW_CLASS_BELOW_SUBJECT'),...(params.classPath ? {classPath:params.classPath} : {}),...(params.overridePath ? {overridePath:params.overridePath} : {})});
  check.violations.push(...evaluation.violations);
  if(params.operation==='patch'||params.operation==='continue') for(const v of check.violations) {
    if(!v.rule.startsWith('MODEL_POLICY_'))continue;
    const base=params.pathPrefix?`${params.pathPrefix}.`:'';
    const field=v.path.startsWith(base)?v.path.slice(base.length):v.path;
    if(field==='model'||field==='reasoning_effort') v.path=params.inputFields&&field in params.inputFields?(params.operation==='continue'?`overrides.${field}`:field):`${field}.requested`;
    else if(/^fallbacks\[\d+\]\.(model|reasoning_effort)$/.test(field))v.path=params.inputFields&&'fallbacks' in params.inputFields?(params.operation==='continue'?`overrides.${field}`:field):`placement.${field}`;
  }

  return {...check,modelPolicy:evaluation.record};
}

export function policyJournal(store: Store, meta: RunMetadata, stage: 'decision' | 'effective' | 'auto_continue_blocked', data: Record<string, unknown>, now=Date.now()): void {
  const entry: JournalRecord = {id:ulid('jnl',now),task_id:meta.task_id,kind:'model_policy',data:{stage,run_id:meta.id,...data},by:stage==='decision'?meta.model_policy!.policy_decision!.decided_by:'framework',at:new Date(now).toISOString()};
  store.db.prepare('INSERT INTO api_journal(id,task_id,project_id,payload,created_at) VALUES (?,?,?,?,?)').run(entry.id,meta.task_id,meta.project_id,JSON.stringify(entry),now);
  store.emit('journal.appended',{entry},{projectId:meta.project_id,taskId:meta.task_id},now);
}
export function decisionJournal(store: Store, meta: RunMetadata, now=Date.now(), warnings:WarningItem[]=[]): void {
  const mp = meta.model_policy!;
  policyJournal(store,meta,'decision',{task_class:mp.task_class,requested:mp.requested,policy_decision:mp.policy_decision},now);
  const frozenWarnings=warnings.filter(w=>w.rule!=='REVIEW_CLASS_BELOW_SUBJECT');
  if(frozenWarnings.length) {
    const entry:JournalRecord={id:ulid('jnl',now),task_id:meta.task_id,kind:'decision',data:{stage:'validation_warnings',run_id:meta.id,warnings:frozenWarnings},by:mp.policy_decision!.decided_by,at:new Date(now).toISOString()};
    store.db.prepare('INSERT INTO api_journal(id,task_id,project_id,payload,created_at) VALUES (?,?,?,?,?)').run(entry.id,meta.task_id,meta.project_id,JSON.stringify(entry),now);
    store.emit('journal.appended',{entry},{projectId:meta.project_id,taskId:meta.task_id},now);
  }
}
