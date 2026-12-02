import type { Finished } from './types.js';
export interface WorkProof { toolOrFileEvent: boolean; headUnchanged: boolean | null; clean: boolean | null }
// R 13.4 is deliberately conservative: an unknown fact never authorizes a retry.
export function noWorkProduced(finished: Finished, proof: WorkProof): boolean {
  return !finished.work_started && !proof.toolOrFileEvent && proof.headUnchanged === true && proof.clean === true;
}
export function environmentFailure(finished: Finished): boolean {
  return finished.outcome === 'failed' && ['auth_failed','gateway_unavailable','quota_exhausted','upstream_unavailable','region_restricted','rate_limited','service_unavailable'].includes(finished.error?.code ?? '');
}

export interface EffortEntry { effort: string; native?: string | null }
export type CatalogEffort = string | EffortEntry;

export function effortName(entry: CatalogEffort): string {
  return typeof entry === 'string' ? entry : entry.effort;
}

export function effortNames(entries: readonly CatalogEffort[] | undefined): string[] {
  return (entries ?? []).map(effortName);
}

export function resolveNativeEffort(entries: readonly CatalogEffort[] | undefined, effort: string): string | null {
  if (effort === 'default') return null;
  const match = (entries ?? []).find(e => effortName(e) === effort);
  if (!match || typeof match === 'string') return null;
  return typeof match.native === 'string' ? match.native : null;
}

export function normalizeEffortEntries(entries: readonly CatalogEffort[] | undefined): { effort: string; native: string | null }[] {
  return (entries ?? []).map(e => ({
    effort: effortName(e),
    native: typeof e === 'string' ? null : (typeof e.native === 'string' ? e.native : null),
  }));
}
