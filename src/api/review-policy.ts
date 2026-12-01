import type { Store } from '../store/database.js';
import { TASK_CLASSES, TIERS } from '../core/model-policy.js';
import { isTerminal } from '../core/state-machine.js';
import type { RunMetadata, Violation, WarningItem } from './types.js';
export interface BatchRun {id:string;spec:Record<string,unknown>}
interface Subject {id:string;role:unknown;runner:unknown;taskClass:unknown;project:string;sha:string|null;depends:string[];tiers:string[];spec?:Record<string,unknown>}
export function reviewAndDependencies(params:{store:Store;spec:Record<string,unknown>;projectId:string;path:string;runId?:string|undefined;batchRuns?:BatchRun[]|undefined;decide:boolean;waiversExplicit?:boolean;operation?:string|undefined;resolveTiers?:(spec:Record<string,unknown>)=>string[]}) {
  const {store,spec}=params,violations:Violation[]=[],warnings:WarningItem[]=[];
  const field=(f:string)=>params.path?`${params.path}.${f}`:f;
  const add=(rule:string,path:string,kind:Violation['kind']='review')=>violations.push({rule,kind,path,message:rule});
  const lookup=(id:string):Subject|null=> {
    const local=params.batchRuns?.find(r=>r.id===id||(id.startsWith('ref:')&&r.spec.ref===id.slice(4)));
    if(local) return {id:local.id,role:local.spec.role,runner:local.spec.runner,taskClass:local.spec.task_class,project:params.projectId,sha:null,depends:[...((local.spec.depends_on as string[]|undefined)??[]),...((local.spec.review_of as {run_id:string}|undefined)?[(local.spec.review_of as {run_id:string}).run_id]:[])],tiers:params.resolveTiers?.(local.spec)??[],spec:local.spec};
    const row=store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(id) as {payload:string}|undefined;
    if(!row) return null;const m=JSON.parse(row.payload) as RunMetadata;
    return {id,role:m.role,runner:m.placement.runner,taskClass:m.model_policy?.task_class,project:m.project_id,sha:store.get(id).workspaceHead,depends:m.depends_on,tiers:m.model_record.tier?[m.model_record.tier]:[]};
  };
  const dependencies=[...((spec.depends_on as string[]|undefined)??[])];
  const review=spec.review_of as {run_id:string;sha?:string|null}|undefined;
  if(['review','audit'].includes(String(spec.role))) {
    if(!review) add('REVIEW_SUBJECT_REQUIRED',field('review_of'));
    else dependencies.push(review.run_id);
  }
  const waiverNames=new Set<string>();
  for(const waiver of (spec.waivers as unknown[]|undefined)??[]) {
    const w=waiver as Record<string,unknown>;
    if(!w||typeof w!=='object'||w.rule!=='REVIEW_SAME_RUNNER'||typeof w.reason!=='string'||!w.reason.trim()||w.reason.length>200||Object.keys(w).some(k=>!['rule','reason'].includes(k))||(params.waiversExplicit!==false&&!params.decide)) add('WAIVER_INVALID',field('waivers'),'policy');
    else waiverNames.add(w.rule as string);
  }
  for(const [i,id] of [...new Set(dependencies)].entries()) {
    const subject=lookup(id),path=review?.run_id===id?field('review_of.run_id'):field(`depends_on[${i}]`);
    if(!subject) {add('REF_UNKNOWN',path,'dependency');continue;}
    if(subject.project!==params.projectId) {add('DEP_CROSS_PROJECT',path,'dependency');continue;}
    const self=params.runId??(typeof spec.ref==='string'?`ref:${spec.ref}`:'current');
    const visits=new Set<string>();
    const cycle=(s:Subject):boolean=> {
      if(s.id===self||s.spec===spec) return true;
      if(visits.has(s.id)) return false;visits.add(s.id);
      return s.depends.some(id=>{const next=lookup(id);return next?cycle(next):false;});
    };
    if(cycle(subject)) add('DEP_CYCLE',path,'dependency');
  }
  const warning=(id:string|null,path:string)=>warnings.push({rule:'REVIEW_CLASS_BELOW_SUBJECT',path,message:'Review task_class is below subject task_class',review_run_id:id});
  if(review) {
    const subject=lookup(review.run_id);
    if(subject&&subject.project===params.projectId) {
      if(!['dev','design','integrate'].includes(String(subject.role))) add('REVIEW_SUBJECT_ROLE',field('review_of'));
      const placements=[spec,...((spec.fallbacks as Record<string,unknown>[]|undefined)??[])];
      placements.forEach((placement,i)=>{
        const placementField=(f:string)=>field(i===0?f:`fallbacks[${i-1}].${f}`);
        if(subject.runner===placement.runner&&!waiverNames.has('REVIEW_SAME_RUNNER')) add('REVIEW_SAME_RUNNER',placementField('runner'));
        const target={...spec,...placement,fallbacks:[],...(i>0?{account:placement.account??null,degrade:placement.degrade??[]}:{})};
        const tiers=params.resolveTiers?.(target)??[];
        if(tiers.some(t=>subject.tiers.some(s=>TIERS.indexOf(t as typeof TIERS[number])<TIERS.indexOf(s as typeof TIERS[number])))) warnings.push({rule:'REVIEW_TIER_BELOW_SUBJECT',path:placementField('model'),message:'Review tier is below subject tier'});
      });
      if(review.sha&&subject.sha&&review.sha!==subject.sha) add('REVIEW_SHA_MISMATCH',field('review_of.sha'));
      if(subject.taskClass&&spec.task_class&&TASK_CLASSES.indexOf(spec.task_class as typeof TASK_CLASSES[number])<TASK_CLASSES.indexOf(subject.taskClass as typeof TASK_CLASSES[number])) warning(params.runId??null,field('task_class'));
    }
  }
  if(params.runId&&params.operation==='patch'&&!['review','audit'].includes(String(spec.role))) {
    const rows=store.db.prepare('SELECT payload FROM api_runs WHERE project_id=?').all(params.projectId) as {payload:string}[];
    for(const row of rows) {
      const m=JSON.parse(row.payload) as RunMetadata;
      if(m.review_of?.run_id!==params.runId||isTerminal(store.get(m.id).state)||!m.model_policy?.task_class||!spec.task_class) continue;
      if(TASK_CLASSES.indexOf(m.model_policy.task_class)<TASK_CLASSES.indexOf(spec.task_class as typeof TASK_CLASSES[number])) warning(m.id,field('task_class'));
    }
  }
  return {violations,warnings};
}
