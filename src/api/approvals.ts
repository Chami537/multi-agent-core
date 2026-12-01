import type { Store } from '../store/database.js';
import type { Run } from '../core/types.js';
import type { RunMetadata } from './types.js';
import { ulid } from './protocol.js';

export function syncPausedApproval(store: Store, run: Run, meta: RunMetadata, now: number, action='cancel', by='framework', successor: string|null=null): void {
  const row=store.db.prepare('SELECT payload FROM api_approvals WHERE run_id=?').get(run.id) as {payload:string}|undefined;
  const prior=row?JSON.parse(row.payload) as Record<string,unknown>:null;
  if(run.state==='paused' && !prior) {
    const approval={id:ulid('apr',now),object:'approval',kind:'paused_run',state:'open',task_id:run.taskId,project_id:run.projectId,subject:{run_id:run.id},reason:{code:run.reason,message:run.reason},options:[{action:'continue',method:'POST',path:`/v0/runs/${run.id}/continue`,body_hint:{mode:'resume'}},{action:'cancel',method:'POST',path:`/v0/runs/${run.id}/cancel`}],opened_at:new Date(now).toISOString(),resolved_at:null,resolution:null,version:1};
    store.db.prepare('INSERT INTO api_approvals VALUES (?,?)').run(run.id,JSON.stringify(approval));
    store.emit('approval.opened',{approval,version:1},run,now);
  } else if(run.state!=='paused' && prior?.state==='open') {
    prior.state='resolved';prior.resolved_at=new Date(now).toISOString();prior.resolution={action,by,at:prior.resolved_at,run_id:successor??meta.id};prior.version=Number(prior.version)+1;
    store.db.prepare('UPDATE api_approvals SET payload=? WHERE run_id=?').run(JSON.stringify(prior),run.id);
    store.emit('approval.resolved',{approval:prior,version:prior.version},run,now);
  }
}
