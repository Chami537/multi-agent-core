import { ulid } from '../api/protocol.js';
import type { Store } from './database.js';
import type { RunMetadata } from '../api/types.js';
import { checkEffective, type PolicyExecutionContext } from '../core/model-policy-effective.js';
import { policyJournal } from '../api/model-policy.js';
import { buildModelAndEffortRecords } from '../core/model-records.js';
import { requestStop } from '../core/lifecycle.js';
import { environmentFailure, noWorkProduced } from '../core/launch.js';
import { workspaceState } from '../host/workspace.js';
import type { Finished, Run } from '../core/types.js';

export function reconcileStoredPolicy(store: Store, run: Run, now: number, ended=false, finished?: Finished): void {
  const context: PolicyExecutionContext | undefined = run.modelPolicyContext;
  if (!context) return;
  const row = store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(run.id) as {payload:string}|undefined;
  if (!row) return;
  const meta = JSON.parse(row.payload) as RunMetadata;
  const mp = meta.model_policy;
  if (!mp?.policy_decision) return;
  const previous = mp.effective;
  const evidence = (r: Run['reportedModel'] | Run['reportedEffort']) => r && ['native_reported','runner_reported'].includes(r.effective_source??'') && (typeof r.effective==='string' || ('effective_native' in r && typeof r.effective_native==='string'));
  if(evidence(run.reportedModel)||evidence(run.reportedEffort)) run.modelPolicySegmentReported=true;
  if(ended) run.modelPolicyEndedSegment=run.segment;
  let retryWithoutReports = false;
  if (finished && !run.modelPolicySegmentReported && !run.stop && !run.protocolViolation && run.launchAttempts < 3 && environmentFailure(finished)) {
    const current = workspaceState(run.workspace);
    retryWithoutReports = noWorkProduced(finished,{toolOrFileEvent:run.hadWorkEvents,headUnchanged:run.workspaceHead===null||current.head===null?null:run.workspaceHead===current.head,clean:current.clean});
  }
  const effective = checkEffective({context,baseline:run.modelPolicySegmentBaseline??null,previous:retryWithoutReports ? run.modelPolicySegmentBaseline ?? null : previous,segment:run.segment,reported:{model:run.reportedModel,reasoning_effort:run.reportedEffort},ended,retryWithoutReports,now});
  if (effective === previous) return;
  const alerts = run.modelPolicyAlerts ??= [];
  for (const dimension of ['model','reasoning_effort'] as const) {
    const result = effective[dimension];
    const once = (kind:string,detail:Record<string,unknown>) => {
      const key = `${run.segment}:${dimension}:${kind}`;
      if (alerts.includes(key)) return;
      alerts.push(key);
      store.emit('alert',{kind,subject:{run_id:run.id},detail,version:run.version},run,now);
    };
    if (result.check === 'divergent' || result.check === 'out_of_policy') once(dimension==='model'?'model_mismatch':'effort_mismatch', {policy_check:result.check,admitted:dimension==='model'?context.model:context.effort,effective:result.effective});
    if (result.check === 'out_of_policy') {
      let action: 'alerted' | 'paused' = 'alerted';
      const key = `${run.segment}:${dimension}:model_policy_breach`;
      if (!alerts.includes(key) && context.rule.on_effective_breach === 'pause' && !run.stop) {
        requestStop(run,'guard',now,true,'model_policy_breach');action='paused';
      }
      if (effective.action !== 'paused') effective.action=action;
      once('model_policy_breach',{decision_id:context.decisionId,segment:run.segment,dimension,admitted:dimension==='model'?context.model:context.effort,effective:result.effective,admitted_range:dimension==='model'?effective.admitted_range!.tier:effective.admitted_range!.effort,reason:result.reason,action});
    }
    if(result.check==='unverified' && (dimension==='model'?context.modelReporting:context.effortReporting)!=='none') once('model_policy_unverified',{decision_id:context.decisionId,segment:run.segment,dimension});
  }
  const signature = (e: typeof effective | null) => e ? JSON.stringify([e.model.check,e.reasoning_effort.check,e.model.worst,e.reasoning_effort.worst,e.check,e.action]) : null;
  const journalChanged=signature(previous)!==signature(effective);
  mp.effective=effective;
  if(run.reportedEffort && effective.reasoning_effort.effective!==null && effective.reasoning_effort.source==='runner_reported') run.reportedEffort.effective=effective.reasoning_effort.effective;
  const records=buildModelAndEffortRecords(run,meta);Object.assign(meta,records);
  run.version++;
  store.db.prepare('UPDATE api_runs SET payload=? WHERE id=?').run(JSON.stringify(meta),run.id);
  if(journalChanged) policyJournal(store,meta,'effective',{decision_id:context.decisionId,effective},now);
  store.emit('run.model_effective',{model:records.model_record,reasoning_effort:records.effort_record,model_policy:effective,mismatch:records.model_record.mismatch||records.effort_record.mismatch,version:run.version},run,now);
}

export function journalPolicyCandidate(store: Store, run: Run, outcome: string, now: number): void {
  if(!run.modelPolicyContext||!run.stop)return;
  const entry={id:ulid('jnl',now),task_id:run.taskId,kind:'anomaly',data:{stage:'outcome_candidate',run_id:run.id,segment:run.segment,outcome,stop_request:{kind:run.stop.kind,reason:run.stop.reason}},by:'framework',at:new Date(now).toISOString()};
  store.db.prepare('INSERT INTO api_journal(id,task_id,project_id,payload,created_at) VALUES (?,?,?,?,?)').run(entry.id,run.taskId,run.projectId,JSON.stringify(entry),now);
  store.emit('journal.appended',{entry},{projectId:run.projectId,taskId:run.taskId},now);
}
