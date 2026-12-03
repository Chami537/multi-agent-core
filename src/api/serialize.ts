import { sanitizeText, sanitizeValue } from '../core/sanitize.js';
import { emptyPolicyRecord } from '../core/model-policy-admission.js';
import { buildModelAndEffortRecords } from '../core/model-records.js';
import { isTerminal } from '../core/state-machine.js';
import type { Run, State } from '../core/types.js';
import type { ReleaseState, RunMetadata, TaskRecord } from './types.js';

export { buildModelAndEffortRecords } from '../core/model-records.js';

export function serializeTask(task: TaskRecord, runs: Run[]): Record<string, unknown> {
  const runCounts: Record<string, number> = {};
  for (const r of runs) {
    runCounts[r.state] = (runCounts[r.state] ?? 0) + 1;
  }
  return {
    ...task,
    run_counts: runCounts,
    usage: {
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      extra: {},
      completeness: 'unknown',
      source: 'none',
      cache_in_input: null,
      budget_tokens: null,
      budget_basis: 'unknown',
      estimated_cost: null,
    },
    budget_status: {
      tokens_used: 0,
      estimated_cost_usd: 0,
      ratio: 0,
      state: 'ok',
      unknown_runs: runs.filter(r => r.usage.input_tokens === null).length,
    },
  };
}

export function serializeUsage(run: Run): Record<string, unknown> {
  const u = run.usage;
  const cacheInInput = u.basis.cache_in_input;
  let budgetTokens: number | null = null;
  let budgetBasis: 'exact' | 'conservative' | 'unknown' = 'unknown';
  if (u.input_tokens !== null && u.output_tokens !== null) {
    if (cacheInInput === false) {
      budgetTokens = u.input_tokens + u.output_tokens;
      budgetBasis = 'exact';
    } else if (cacheInInput === true && u.cache_read_tokens !== null) {
      budgetTokens = u.input_tokens - u.cache_read_tokens + u.output_tokens;
      budgetBasis = 'exact';
    } else {
      budgetTokens = u.input_tokens + u.output_tokens;
      budgetBasis = 'conservative';
    }
  }
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_tokens,
    cache_write_tokens: u.cache_write_tokens,
    extra: u.extra,
    completeness: u.completeness,
    source: u.completeness === 'exact' ? 'runner_final' : u.completeness === 'partial' ? 'runner_stream' : 'none',
    cache_in_input: cacheInInput,
    budget_tokens: budgetTokens,
    budget_basis: budgetBasis,
    estimated_cost: u.native_cost_usd !== null ? { usd: u.native_cost_usd, basis: 'runner_native', estimate: true } : null,
  };
}

export function serializeRunResult(run: Run, meta: RunMetadata): Record<string, unknown> | null {
  if (!isTerminal(run.state) && run.state !== 'paused' && run.state !== 'waiting') return null;
  const { model_record, effort_record } = buildModelAndEffortRecords(run, meta);
  return {
    code: run.reason ?? (run.state === 'done' ? 'completed' : run.state),
    branch: meta.branch,
    base_sha: meta.base.sha,
    head_sha: run.workspaceHead,
    wip_sha: run.preservation.kind === 'wip' ? run.preservation.sha : null,
    preservation: {
      state: run.preservation.state === 'saved' ? 'ok' : run.preservation.state,
      kind: run.preservation.kind ?? 'none',
      error: run.preservation.error ? sanitizeText(run.preservation.error) : null,
      ignored_files: { count: 0, sample: [] },
    },
    commits: 0,
    diffstat: { files: 0, insertions: 0, deletions: 0 },
    final_message: run.candidate?.data.final_message ?? null,
    artifacts: [],
    verdict: null,
    policy_breaches: [],
    degraded: meta.degraded,
    usage: serializeUsage(run),
    model: model_record,
    model_policy: meta.model_policy ?? emptyPolicyRecord(),
    reasoning_effort: effort_record,
    turns: run.candidate?.data.turns ?? null,
    steps: run.usage.steps,
    duration_s: Math.floor(run.clocks.totalMs / 1000),
  };
}

const REASON_META: Record<string, { category: string; source: string; retryable: boolean }> = {
  completed: { category: 'completed', source: 'runner', retryable: false },
  awaiting_input: { category: 'completed', source: 'runner', retryable: false },
  deliverable_invalid: { category: 'agent', source: 'framework', retryable: false },
  quota_exhausted: { category: 'environment', source: 'runner', retryable: true },
  rate_limited: { category: 'environment', source: 'runner', retryable: true },
  auth_failed: { category: 'environment', source: 'runner', retryable: true },
  gateway_unavailable: { category: 'environment', source: 'runner', retryable: true },
  upstream_unavailable: { category: 'environment', source: 'runner', retryable: true },
  service_unavailable: { category: 'environment', source: 'runner', retryable: true },
  region_restricted: { category: 'environment', source: 'runner', retryable: false },
  host_restart: { category: 'environment', source: 'framework', retryable: true },
  recovery_failed: { category: 'environment', source: 'framework', retryable: true },
  launch_failed: { category: 'environment', source: 'framework', retryable: false },
  preservation_failed: { category: 'framework', source: 'framework', retryable: false },
  workspace_error: { category: 'framework', source: 'framework', retryable: false },
  precondition_stale: { category: 'supervisor', source: 'framework', retryable: false },
  timeout_total: { category: 'guard', source: 'framework', retryable: true },
  timeout_idle: { category: 'guard', source: 'framework', retryable: true },
  timeout_waiting: { category: 'guard', source: 'framework', retryable: true },
  memory_limit: { category: 'guard', source: 'framework', retryable: false },
  budget_exceeded: { category: 'guard', source: 'framework', retryable: false },
  model_policy_breach: { category: 'guard', source: 'framework', retryable: false },
  step_limit_reached: { category: 'guard', source: 'runner', retryable: false },
  model_unavailable: { category: 'capability', source: 'runner', retryable: false },
  invalid_request: { category: 'capability', source: 'runner', retryable: false },
  context_overflow: { category: 'agent', source: 'runner', retryable: false },
  permission_blocked: { category: 'agent', source: 'runner', retryable: false },
  runner_internal: { category: 'runner', source: 'runner', retryable: false },
  protocol_violation: { category: 'runner', source: 'framework', retryable: false },
  supervisor_cancel: { category: 'supervisor', source: 'supervisor', retryable: false },
  supervisor_pause: { category: 'supervisor', source: 'supervisor', retryable: false },
  superseded: { category: 'supervisor', source: 'framework', retryable: false },
};

function serializeStateReason(run: Run): Record<string, unknown> | null {
  if (!run.reason) return null;
  const base = run.reason === 'runner_crash'
    ? { category: 'environment', source: run.candidate?.source === 'runner' ? 'runner' : 'framework', retryable: true }
    : (REASON_META[run.reason] ?? { category: 'framework', source: 'framework', retryable: false });
  const err = run.candidate?.data.error;
  const errMatches = err && (err.code ?? 'runner_internal') === run.reason;
  const rawMessage = errMatches && typeof err.message === 'string' && err.message ? err.message : run.reason;
  const rawDetail = (errMatches && err.detail && typeof err.detail === 'object' && !Array.isArray(err.detail) ? err.detail : null)
    ?? (run.reasonDetail && typeof run.reasonDetail === 'object' && !Array.isArray(run.reasonDetail) ? run.reasonDetail : null);
  return {
    code: run.reason,
    category: base.category,
    source: base.source,
    message: sanitizeText(rawMessage),
    retryable: base.retryable,
    retry_after_s: null,
    detail: rawDetail ? (sanitizeValue(rawDetail) as Record<string, unknown>) : null,
  };
}

export function serializeRun(run: Run, meta: RunMetadata, release: ReleaseState | null): Record<string, unknown> {
  const { model_record, effort_record } = buildModelAndEffortRecords(run, meta);

  return {
    id: run.id,
    object: 'run',
    task_id: run.taskId,
    project_id: run.projectId,
    ref: meta.ref,
    role: run.role,
    title: meta.title,
    instructions: meta.instructions,
    state: run.state,
    state_reason: serializeStateReason(run),
    state_changed_at: meta.created_at,
    occupies_slot: run.reservation,
    waiting_on: null,
    placement: meta.placement,
    model: model_record,
    model_policy: meta.model_policy ?? emptyPolicyRecord(),
    reasoning_effort: effort_record,
    tier_rationale: meta.tier_rationale,
    priority: meta.priority,
    critical: meta.critical,
    depends_on: meta.depends_on,
    interaction: meta.interaction,
    on_interrupt: meta.on_interrupt,
    timeouts: run.timeouts,
    budget: { tokens: null, estimated_cost_usd: null, max_steps: run.maxSteps },
    base: meta.base,
    workspace: {
      mode: meta.workspace_mode,
      branch: meta.branch,
      retention: {
        protected: run.protected || run.state === 'paused' || run.state === 'interrupted',
        reclaim_after: null,
        reclaimed_at: release?.state === 'completed' ? release.released_at : null,
        release,
      },
    },
    policy: meta.policy,
    degraded: meta.degraded,
    waivers: meta.waivers,
    review_of: meta.review_of ?? null,
    continues: meta.continues,
    continued_by: meta.continued_by,
    lineage: meta.lineage,
    leases: [],
    stop_request: run.stop
      ? {
          kind: run.stop.kind,
          reason: run.stop.reason,
          requested_at: new Date(run.stop.requestedAt).toISOString(),
          by: meta.created_by,
          stop_sent_at: run.stop.sentAt !== null ? new Date(run.stop.sentAt).toISOString() : null,
          escalate_at: null,
        }
      : null,
    finalizing: run.finalizing,
    launch_attempts: run.launchAttempts,
    segments: run.segment,
    usage: serializeUsage(run),
    result: serializeRunResult(run, meta),
    created_at: meta.created_at,
    created_by: meta.created_by,
    started_at: meta.started_at,
    ended_at: meta.ended_at,
    client_ref: meta.client_ref,
    version: run.version,
  };
}

export function allowedOpsForState(state: State, midTurnInput = false): string[] {
  switch (state) {
    case 'queued':
    case 'blocked':
    case 'held':
      return ['cancel', 'pause', 'patch'];
    case 'leasing':
      return ['cancel', 'pause'];
    case 'running':
      return midTurnInput ? ['cancel', 'pause', 'messages'] : ['cancel', 'pause'];
    case 'waiting':
      return ['cancel', 'pause', 'messages', 'complete'];
    case 'paused':
      return ['cancel', 'continue'];
    case 'done':
      return ['continue', 'release-worktree'];
    case 'failed':
    case 'interrupted':
      return ['continue', 'release-worktree'];
    case 'cancelled':
      return ['release-worktree'];
  }
}
