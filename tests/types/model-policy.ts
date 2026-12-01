import type { RunSpec, RunPatch, ContinueRequest, ModelPolicy, ClassRule, TaskClass, PolicyOverride, ModelPolicyRecord } from '../../dist/api/index.js';
const taskClass:TaskClass='complex';
const override:PolicyOverride={bounds:['tier_floor'],override_reason:'specific exception'};
const spec:RunSpec={role:'dev',title:'t',instructions:'work',runner:'fake',model:'@mid',reasoning_effort:'medium',tier_rationale:'reason',task_class:taskClass,policy_override:override};
const patch:RunPatch={task_class:null,policy_override:null,model:'@high'};
const continuation:ContinueRequest={mode:'resume',overrides:{task_class:'expert',policy_override:override,instructions_append:'additional work'}};
const rule:ClassRule={task_class:'complex',tier:{floor:'mid',ceiling:'high'},effort:{floor:'medium',ceiling:'high'},uncontrolled_effort:'deny',on_effective_breach:'pause',runners:{}};
const policy:ModelPolicy={id:'instance',version:1,sha256:'hash',activated_at:'2026-12-01T00:00:00.000Z',classes:[rule]};
const record:ModelPolicyRecord={task_class:null,requested:null,policy_decision:null,effective:null};
// @ts-expect-error A1 RunSpec never infers task_class from role or level.
const missingClass:RunSpec={role:'dev',title:'t',instructions:'work',runner:'fake',model:'@mid',reasoning_effort:'medium',tier_rationale:'reason'};
// @ts-expect-error Closed task_class vocabulary.
const invalidClass:RunPatch={task_class:'simple'};
// @ts-expect-error Overrides authorize individual bounds, not arbitrary keys.
const invalidOverride:PolicyOverride={bounds:['all'],override_reason:'reason'};
void [spec,patch,continuation,policy,record,missingClass,invalidClass,invalidOverride];
