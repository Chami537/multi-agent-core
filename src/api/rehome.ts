import type { Store } from '../store/database.js';
import type { Run } from '../core/types.js';
import { move } from '../core/lifecycle.js';
import { TASK_CLASSES } from '../core/model-policy.js';
import { stateEvent } from '../store/ingest.js';
import type { RunMetadata, WarningItem } from './types.js';
import { specFromRun } from './dispatch.js';
import { reviewAndDependencies } from './review-policy.js';

export function planRehome(store:Store,source:Run,next:Run,nextMeta:RunMetadata,control:boolean) {
  const changes:{run:Run;meta:RunMetadata;fields:string[];from:string}[]=[],skipped:Record<string,unknown>[]=[],warnings:WarningItem[]=[];
  const rows=store.db.prepare('SELECT payload FROM api_runs WHERE project_id=?').all(source.projectId) as {payload:string}[];
  for(const row of rows) {
    const meta=JSON.parse(row.payload) as RunMetadata,run=store.get(meta.id);
    if(run.segment>0||!['queued','blocked','held'].includes(run.state)) continue;
    const depends=meta.depends_on.includes(source.id),review=meta.review_of?.run_id===source.id;
    if(!depends&&!review)continue;
    if(review&&meta.review_of_sha_pinned) {skipped.push({run_id:run.id,reason:'sha_pinned',fields:['review_of.sha']});continue;}
    if(!control) return {forbidden:true,invalid:false,changes:[],skipped:[],warnings:[]};
    const fields:string[]=[];
    if(depends){meta.depends_on=meta.depends_on.map(id=>id===source.id?next.id:id);fields.push('depends_on');}
    if(review){meta.review_of={run_id:next.id,sha:null};meta.base.sha=null;meta.base.resolved_at=null;fields.push('review_of');}
    const check=reviewAndDependencies({store,spec:specFromRun(meta,run),projectId:meta.project_id,path:'',runId:run.id,decide:true,batchRuns:[{id:next.id,spec:specFromRun(nextMeta,next)}]});
    if(check.violations.length) return {forbidden:false,invalid:true,changes:[],skipped:[],warnings:[]};
    if(review&&meta.model_policy?.task_class&&nextMeta.model_policy?.task_class&&TASK_CLASSES.indexOf(meta.model_policy.task_class)<TASK_CLASSES.indexOf(nextMeta.model_policy.task_class))warnings.push({rule:'REVIEW_CLASS_BELOW_SUBJECT',path:'overrides.task_class',message:'Review task_class is below successor task_class',review_run_id:run.id});
    const from=run.state;
    if(run.state!=='blocked') move(run,'blocked','dependency_pending',undefined);else run.version++;
    changes.push({run,meta,fields,from});
  }
  return {forbidden:false,invalid:false,changes,skipped,warnings};
}
export function commitRehome(store:Store,plan:ReturnType<typeof planRehome>,now:number):void {
  for(const c of plan.changes) {
    store.put(c.run);store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(c.meta),c.run.id);
    store.emit('run.updated',{version:c.run.version,changes:{depends_on:c.meta.depends_on,review_of:c.meta.review_of}},c.run,now);
    if(c.from!==c.run.state)stateEvent(store,c.run,c.from,now);
  }
}
