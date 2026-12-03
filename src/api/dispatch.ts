import type { Run } from '../core/types.js';
import type { Store } from '../store/database.js';
import { effectiveFeatures } from './capabilities.js';
import { reviewAndDependencies } from './review-policy.js';
import { validateRunSpec, type ResolvedRunTarget, type RunnerAdmissionVerifier } from './validation.js';
import type { Level, ProjectConfig, RunMetadata, RunnerCapability } from './types.js';

export function specFromRun(meta: RunMetadata, run: Run): Record<string, unknown> {
  const primary=meta.model_policy?.requested?.placements.find(p=>p.placement==='primary');
  return {role:meta.role,title:meta.title,instructions:meta.instructions,runner:primary?.runner??meta.placement.runner,account:primary?primary.account:meta.placement.account_requested,
    model:primary?.model??meta.model_record.requested,reasoning_effort:primary?.reasoning_effort??meta.effort_record.requested,tier_rationale:meta.tier_rationale,
    task_class:meta.model_policy?.task_class,interaction:meta.interaction,workspace:meta.workspace_mode,read_only:meta.policy.read_only,toolchain_write:meta.policy.toolchain_write,
    degrade:meta.placement.degrade,...(meta.review_of?{review_of:meta.review_of}:{}),fallbacks:meta.placement.fallbacks,priority:meta.priority,critical:meta.critical,depends_on:meta.depends_on,timeouts:run.timeouts,on_interrupt:meta.on_interrupt,waivers:meta.waivers};
}
export function fallbackSpec(spec: Record<string,unknown>, f: Record<string,unknown>): Record<string,unknown> {
  return {...spec,runner:f.runner,account:f.account??null,model:f.model,reasoning_effort:f.reasoning_effort,degrade:f.degrade??[],fallbacks:[],policy_override:undefined};
}
/** Select only preauthorized placements. A new deployment policy never retroactively re-admits a queued run. */
export function chooseDispatchTarget(run: Run, meta: RunMetadata, project: ProjectConfig, taskLevel: Level, runners: RunnerCapability[], store:Store, admissionCheck?: RunnerAdmissionVerifier): boolean {
  const spec=specFromRun(meta,run);
  const placements=[spec,...meta.placement.fallbacks.map(f=>fallbackSpec(spec,f as Record<string,unknown>))];
  for(let i=0;i<placements.length;i++) {
    const selected=placements[i]!;
    const check=validateRunSpec({spec:selected,pathPrefix:'run',taskLevel,project,runners,admissionCheck});
    // Frozen review constraints follow the actual placement; A1 admission stays immutable.
    const review=reviewAndDependencies({store,spec:{...selected,fallbacks:[]},projectId:project.id,path:'run',runId:run.id,decide:false,waiversExplicit:false});
    if(check.violations.length||review.violations.length) continue;
    const resolved=check.resolved;
    if(!resolved || resolved.runner.health.status==='down' || resolved.runner.admission.status!=='admitted') continue;
    const candidate=resolved.candidates.find(c=>{
      const a=resolved.runner.accounts.find(a=>a.id===c.account)!;
      return a.status==='available' && a.quota.state!=='exhausted';
    });
    if(!candidate) continue;
    setTarget(run,meta,resolved,candidate,i===0?null:i-1);return true;
  }
  return false;
}
/** How an interactive run takes input follows the account it is placed on (runner baseline + features_delta), never the primary's. */
export function inputModeFor(resolved: ResolvedRunTarget, accountId: string): Run['inputMode'] {
  if(resolved.interaction!=='interactive') return 'none';
  const account=resolved.runner.accounts.find(a=>a.id===accountId)!;
  return effectiveFeatures(resolved.runner,account).interaction.input==='stdin'?'stdin':'resume';
}
function setTarget(run: Run, meta: RunMetadata, resolved: ResolvedRunTarget, c: ResolvedRunTarget['candidates'][number], fallbackIndex: number|null): void {
  run.runner=c.runner;run.inputMode=inputModeFor(resolved,c.account);run.account=c.account;run.model=c.model;run.reasoningEffort=c.reasoning_effort;run.resolvedNativeEffort=c.resolved_native;run.modelAliases=[...c.aliases];
  run.readOnly=resolved.read_only&&!c.degraded.some(d=>d.capability==='read_only');run.forbidden=Object.entries(c.forbidden_guarantee).filter(([,v])=>v.includes('enforced')).map(([k])=>k);
  meta.placement.runner=c.runner;meta.placement.account=c.account;meta.placement.active_fallback_index=fallbackIndex;
  meta.model_record.resolved=c.model;meta.model_record.tier=c.tier;meta.effort_record.resolved_native=c.resolved_native;
  meta.degraded=c.degraded;meta.policy.forbidden_guarantee=c.forbidden_guarantee;
}
