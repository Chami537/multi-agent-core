import { sanitizeText, sanitizeValue } from '../core/sanitize.js';
import { reconcileStoredPolicy, journalPolicyCandidate } from './model-policy.js';
import { recordCandidate } from '../core/lifecycle.js';
import { emptyUsage, type Finished, type Run, type RunnerEvent } from '../core/types.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildModelAndEffortRecords } from '../core/model-records.js';
import type { RunMetadata } from '../api/types.js';
import { applyEvent } from '../core/reducer.js';
import { Store } from './database.js';

class ProtocolError extends Error {}

interface JsonRpcErrorPayload { code: number; message: string; data?: unknown }

function isJsonRpcError(error: unknown): error is JsonRpcErrorPayload {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return false;
  const obj = error as Record<string, unknown>;
  return typeof obj.code === 'number' && Number.isInteger(obj.code) && typeof obj.message === 'string';
}

function emitValidateGapAlert(
  store: Store,
  run: Run,
  message: string,
  detail: unknown,
  now: number,
): void {
  store.emit('alert', {
    kind: 'runner_validate_gap',
    subject: { run_id: run.id },
    message: sanitizeText(message),
    detail: detail && typeof detail === 'object' && !Array.isArray(detail) ? sanitizeValue(detail) : null,
  }, run, now);
}

function mapRunStartRpcError(rpc: JsonRpcErrorPayload): {
  error: NonNullable<Finished['error']> & { message: string; detail: Record<string, unknown> };
  emitValidateGap: boolean;
} {
  const dataObj = rpc.data && typeof rpc.data === 'object' && !Array.isArray(rpc.data)
    ? rpc.data as Record<string, unknown>
    : null;
  const rawViolations = dataObj && Array.isArray(dataObj.violations)
    ? dataObj.violations as { rule?: unknown; path?: unknown; message?: unknown }[]
    : [];
  const violations = rawViolations.map(v => sanitizeValue(v)) as { rule?: unknown; path?: unknown; message?: unknown }[];

  let code = 'runner_internal';
  let category = 'runner';
  let message = rpc.message;

  if (rpc.code === -32005) {
    const modelUnknownOnly = rawViolations.length > 0 && rawViolations.every(v => v && typeof v === 'object' && v.rule === 'MODEL_UNKNOWN');
    code = modelUnknownOnly ? 'model_unavailable' : 'invalid_request';
    category = 'request';
    if (violations.length > 0) {
      const summary = violations
        .map(v => [v?.rule, v?.message].filter(x => typeof x === 'string' && x.length > 0).join(': '))
        .filter(Boolean)
        .join('; ');
      if (summary) message = summary;
    }
  } else if (rpc.code === -32602 || rpc.code === -32006) {
    code = 'invalid_request';
    category = 'request';
  }

  const detail: Record<string, unknown> = { rpc_code: rpc.code, rpc_message: sanitizeText(rpc.message) };
  if (violations.length > 0) detail.violations = violations;
  else if (rpc.data !== undefined && rpc.data !== null) detail.data = sanitizeValue(rpc.data);

  return {
    error: {
      code,
      category,
      scope: code === 'model_unavailable' ? 'account' : 'run',
      message: sanitizeText(message),
      retryable: false,
      detail,
    },
    emitValidateGap: code === 'invalid_request',
  };
}
export interface Cursor { offset: number; lastSeq: number; finished: boolean; finishedOffset: number | null }
export function cursor(store: Store, runId: string, segment: number): Cursor {
  const r = store.db.prepare('SELECT * FROM cursors WHERE run_id=? AND segment=?').get(runId, segment);
  return { offset: Number(r?.byte_offset ?? 0), lastSeq: Number(r?.last_seq ?? 0), finished: !!r?.finished, finishedOffset: r?.finished_offset == null ? null : Number(r.finished_offset) };
}
export function stateEvent(store: Store, run: Run, from: string | null, now: number): void {
  store.emit('run.state_changed', { from, to: run.state, reason: run.reason, occupies_slot: run.reservation, version: run.version }, run, now);
}
// NDJSON is durably appended by the shim first. All derived facts + cursor then commit together.
export function ingest(store: Store, runId: string, path: string, now = Date.now(), reduce = applyEvent): number {
  const initial = store.get(runId);
  const bytes = readFileSync(path);
  return store.transaction(() => {
    const run = store.get(runId);
    const c = cursor(store, runId, initial.segment);
    if (bytes.length < c.offset) {
      store.diagnostic(runId, 'file_shorter_than_offset', { length: bytes.length, offset: c.offset });
      return 0; // Never rewind the committed facts after host power loss.
    }
    let offset = c.offset, count = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end < 0) break;
      const line = bytes.subarray(offset, end);
      offset = end + 1;
      const before = run.state;
      const stopBefore = run.stop;
      try {
        if (line.length > 1_048_576) throw new ProtocolError('line_too_large');
        const frame = JSON.parse(line.toString('utf8')) as { jsonrpc?: string; method?: string; params?: RunnerEvent; id?: unknown; error?: unknown; result?: { accepted?: boolean } };
        if (!frame || typeof frame !== 'object' || frame.jsonrpc !== '2.0') throw new ProtocolError('invalid_jsonrpc');
        if (frame.method === 'event') {
          const e = frame.params;
          if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1 || typeof e.type !== 'string' || typeof e.ts !== 'string' || !e.data || typeof e.data !== 'object' || Array.isArray(e.data)) throw new ProtocolError('invalid_event');
          const digest = createHash('sha256').update(line).digest('hex');
          const duplicate = store.db.prepare('SELECT digest,end_offset FROM consumed WHERE run_id=? AND segment=? AND seq=?').get(run.id, run.segment, e.seq);
          if (duplicate) { if (duplicate.digest !== digest) throw new ProtocolError('sequence_conflict'); if (Number(duplicate.end_offset) !== offset) throw new ProtocolError('duplicate_sequence'); continue; }
          if (c.finished) throw new ProtocolError('output_after_finished');
          if (e.seq !== c.lastSeq + 1 || (c.lastSeq === 0 && e.type !== 'session.started')) throw new ProtocolError('sequence_gap_or_invalid_first_event');
          // Reducer exceptions are protocol violations; injected/storage exceptions propagate and roll back.
          if (reduce === applyEvent) {
            let valid = true;
            try { applyEvent(run, e, now, true); } catch (error) { run.protocolViolation = String(error); valid = false; }
            if (valid) {
              if (['session.started', 'model.changed', 'run.finished'].includes(e.type)) reconcileStoredPolicy(store, run, now, e.type === 'run.finished', e.type === 'run.finished' ? e.data as unknown as Finished : undefined);
              if (e.type === 'run.finished') {
                const fin = e.data as unknown as Finished;
                recordCandidate(run, fin, now);
                journalPolicyCandidate(store, run, String(e.data.outcome), now);
                if (fin.outcome === 'failed' && fin.error?.code === 'invalid_request') {
                  const errMsg = typeof fin.error.message === 'string' && fin.error.message ? fin.error.message : 'invalid_request';
                  emitValidateGapAlert(store, run, errMsg, fin.error.detail ?? null, now);
                }
              }
            }
          } else reduce(run, e, now);
          if (run.stop !== stopBefore) {
            run.version++;
            store.emit('run.stop_requested', { stop_request: run.stop, version: run.version }, run, now);
          }
          store.db.prepare('INSERT INTO consumed VALUES (?,?,?,?,?)').run(run.id, run.segment, e.seq, digest, offset);
          c.lastSeq = e.seq; c.finished = e.type === 'run.finished'; if (c.finished) c.finishedOffset = offset;
          const runSeq = store.activity(run, run.segment, e.type, e.data, e.ts);
          store.emit('run.activity', { segment: run.segment, run_seq: runSeq, event: e }, run, now);
          if (e.type === 'usage' || e.type === 'run.finished') {
            run.version++; store.emit('run.usage', { usage: run.usage, version: run.version }, run, now);
          }
          if (!run.modelPolicyContext && reduce === applyEvent && (e.type === 'session.started' || e.type === 'run.finished' || e.type === 'model.changed')) {
            const hasReport = (e.data.model && typeof e.data.model === 'object') || (e.data.reasoning_effort && typeof e.data.reasoning_effort === 'object');
            if (hasReport) {
              const hasApi = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='api_runs'").get();
              const row = hasApi ? store.db.prepare('SELECT payload FROM api_runs WHERE id=?').get(run.id) as { payload: string } | undefined : undefined;
              const meta = row ? JSON.parse(row.payload) as RunMetadata : {
                model_record: { requested: run.model, resolved: run.model, effective: null, effective_source: 'unknown', mismatch: false },
                effort_record: { requested: run.reasoningEffort, resolved_native: null, effective: null, effective_source: 'unknown', mismatch: false },
              } as RunMetadata;
              const records = buildModelAndEffortRecords(run, meta);
              run.version++;
              store.emit('run.model_effective', { model: records.model_record, reasoning_effort: records.effort_record, mismatch: records.model_record.mismatch || records.effort_record.mismatch, version: run.version }, run, now);
            }
            const effModel = run.reportedModel?.effective;
            if (typeof effModel === 'string' && effModel !== run.model && !(run.modelAliases ?? []).includes(effModel) && !run.modelMismatchAlerted) {
              run.modelMismatchAlerted = true;
              run.version++;
              store.emit('alert', { kind: 'model_mismatch', resolved: run.model, effective: effModel, version: run.version }, run, now);
            }
            const effEffort = run.reportedEffort?.effective;
            if (typeof effEffort === 'string' && run.reasoningEffort !== 'default' && effEffort !== run.reasoningEffort && !run.effortMismatchAlerted) {
              run.effortMismatchAlerted = true;
              run.version++;
              store.emit('alert', { kind: 'effort_mismatch', requested: run.reasoningEffort, effective: effEffort, version: run.version }, run, now);
            }
          }
          count++;
        } else {
          // The shim's initial capabilities request is id 2; refusal keeps SIGTERM fallback.
          // run.start is id 3; a well-formed JSON-RPC error before session.started is a runner start rejection, not a protocol violation.
          // JSON-RPC 2.0 responses must carry either result or error, never both and never neither.
          const hasResult = Object.prototype.hasOwnProperty.call(frame, 'result');
          const hasError = Object.prototype.hasOwnProperty.call(frame, 'error');
          if (!('id' in frame) || 'method' in frame || hasResult === hasError || (c.finishedOffset !== null && offset > c.finishedOffset)) throw new ProtocolError('unexpected_rpc_frame');
          const capabilitiesError = hasError && frame.id === 2 && c.lastSeq === 0 && isJsonRpcError(frame.error);
          const runStartError = hasError && frame.id === 3 && c.lastSeq === 0 && !c.finished && !run.candidate && isJsonRpcError(frame.error);
          if (hasError && !capabilitiesError && !runStartError) throw new ProtocolError('unexpected_rpc_frame');
          if (runStartError) {
            const mapped = mapRunStartRpcError(frame.error as JsonRpcErrorPayload);
            recordCandidate(run, {
              outcome: 'failed',
              error: mapped.error,
              work_started: false,
              final_message: null,
              usage: run.segmentUsage[run.segment] ?? emptyUsage(),
              model: {},
              reasoning_effort: {},
              steps: null,
              turns: null,
              resume_token: null,
              native_session_id: null,
              native_exit: null,
            }, now, 'runner');
            c.finished = true;
            c.finishedOffset = offset;
            if (mapped.emitValidateGap) {
              emitValidateGapAlert(store, run, mapped.error.message, mapped.error.detail, now);
            }
          }
          if (typeof frame.id === 'string' && frame.result?.accepted) {
            const command = store.db.prepare('SELECT params,method FROM commands WHERE run_id=? AND segment=? AND command_id=?').get(run.id,run.segment,frame.id);
            if (command) {
              store.db.prepare('UPDATE commands SET delivered=1 WHERE run_id=? AND segment=? AND command_id=?').run(run.id,run.segment,frame.id);
              if (command.method === 'run.input') {
                const p = JSON.parse(command.params as string) as { input_id: string };
                const message = run.messages.find(m => m.id === p.input_id);
                if (message && message.state !== 'invalidated' && message.state !== 'delivered') {
                  message.state = 'delivered'; run.version++;
                  store.emit('run.updated', { version: run.version, changes: { delivered_input: message.id } }, run, now);
                }
              }
            }
          }
        }
      } catch (error) {
        // Test reducers and database failures must abort, never become protocol errors.
        if (reduce !== applyEvent || (!(error instanceof ProtocolError) && !(error instanceof SyntaxError))) throw error;
        run.protocolViolation = String(error);
        store.diagnostic(run.id, 'protocol_violation', { offset: offset - line.length - 1, error: String(error) });
      }
      if (run.state !== before) stateEvent(store, run, before, now);
    }
    store.put(run);
    store.db.prepare('INSERT INTO cursors VALUES (?,?,?,?,?,?) ON CONFLICT(run_id,segment) DO UPDATE SET byte_offset=excluded.byte_offset,last_seq=excluded.last_seq,finished=excluded.finished,finished_offset=excluded.finished_offset')
      .run(run.id, run.segment, offset, c.lastSeq, Number(c.finished), c.finishedOffset);
    return count;
  });
}
