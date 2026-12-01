import type { Store } from '../store/database.js';
import type { RunMetadata } from './types.js';
export const USAGE_GROUPS=['project','task','runner','account','tier','role','day','task_class'];
export function usageReport(store:Store,projects:string[],query:URLSearchParams):Record<string,unknown> {
  const groups=query.get('group_by')?.split(',').filter(Boolean)??[];
  if(groups.some(g=>!USAGE_GROUPS.includes(g))||new Set(groups).size!==groups.length) throw new Error('invalid_group_by');
  const rows=store.db.prepare('SELECT payload FROM api_runs ORDER BY rowid').all() as {payload:string}[];
  const metas=rows.map(r=>JSON.parse(r.payload) as RunMetadata),map=new Map<string,Record<string,unknown>>();
  for(const m of metas) {
    if(!projects.includes('*')&&!projects.includes(m.project_id))continue;
    if(query.get('project_id')&&m.project_id!==query.get('project_id')||query.get('task_id')&&m.task_id!==query.get('task_id'))continue;
    if(query.get('from')&&m.created_at<query.get('from')!||query.get('to')&&m.created_at>=query.get('to')!)continue;
    const run=store.get(m.id),values:Record<string,unknown>={project:m.project_id,task:m.task_id,runner:m.placement.runner,account:m.placement.account,tier:m.model_record.tier??null,role:m.role,day:m.created_at.slice(0,10),task_class:m.model_policy?.task_class??null};
    const group=Object.fromEntries(groups.map(g=>[g,values[g]])),key=JSON.stringify(group);
    let row=map.get(key);if(!row) {row={group,runs:0,unknown_runs:0,input_tokens:0,output_tokens:0,cache_read_tokens:0,cache_write_tokens:0,estimated_cost_usd:0,dev_runs:0,reworked_dev_runs:0};map.set(key,row);}
    row.runs=Number(row.runs)+1;
    if(run.usage.input_tokens===null||run.usage.output_tokens===null)row.unknown_runs=Number(row.unknown_runs)+1;
    for(const field of ['input_tokens','output_tokens','cache_read_tokens','cache_write_tokens'] as const) row[field]=Number(row[field])+(run.usage[field]??0);
    row.estimated_cost_usd=Number(row.estimated_cost_usd)+(run.usage.native_cost_usd??0);
    if(m.role==='dev') {row.dev_runs=Number(row.dev_runs)+1;if(metas.some(n=>n.continues?.run_id===m.id&&n.continues.mode==='rework'))row.reworked_dev_runs=Number(row.reworked_dev_runs)+1;}
  }
  return {group_by:groups,rows:[...map.values()]};
}
