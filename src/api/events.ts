import type { IncomingMessage, ServerResponse } from 'node:http';
import { sanitizeText, sanitizeValue } from '../core/sanitize.js';
import type { GlobalEvent, RunActivityEvent, Store } from '../store/database.js';
import type { AuthPrincipal } from './auth.js';
import { sendError, sendJson } from './protocol.js';

const DEFAULT_EXCLUDED_TYPES = new Set(['run.activity', 'journal.appended']);
const INSTANCE_LEVEL_EVENTS = new Set([
  'instance.started',
  'capabilities.updated',
  'runner.health_changed',
  'account.status_changed',
]);

function matchesTypes(type: string, filterTypes: string[] | null, excludeDefaults = true): boolean {
  if (!filterTypes) return !excludeDefaults || !DEFAULT_EXCLUDED_TYPES.has(type);
  for (const pat of filterTypes) {
    if (pat.endsWith('.*')) {
      const prefix = pat.slice(0, -1);
      if (type.startsWith(prefix)) return true;
    } else if (type === pat) {
      return true;
    }
  }
  return false;
}

function parseTypesFilter(url: URL): string[] | null {
  const typesParam = url.searchParams.get('types');
  return typesParam ? typesParam.split(',').map(s => s.trim()).filter(Boolean) : null;
}

function parseSinceParam(req: IncomingMessage, url: URL): { ok: true; since: number | null } | { ok: false; message: string } {
  const lastEventIdRaw = req.headers['last-event-id'];
  const lastEventId = Array.isArray(lastEventIdRaw) ? lastEventIdRaw[0] : lastEventIdRaw;
  const sinceRaw = lastEventId ?? url.searchParams.get('since');
  if (sinceRaw === null || sinceRaw === '') return { ok: true, since: null };
  const parsed = Number(sinceRaw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { ok: false, message: 'since / Last-Event-ID must be a non-negative integer' };
  }
  return { ok: true, since: parsed };
}

function parseLimitParam(url: URL): { ok: true; limit: number | null } | { ok: false; message: string } {
  const limitParam = url.searchParams.get('limit');
  if (limitParam === null) return { ok: true, limit: null };
  const limit = Number(limitParam);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    return { ok: false, message: 'limit must be an integer between 1 and 1000' };
  }
  return { ok: true, limit };
}

function sanitizeActivityData(type: string, data: Record<string, unknown>): Record<string, unknown> {
  if (type === 'run.finished' && data.error !== undefined && data.error !== null) {
    return { ...data, error: sanitizeValue(data.error) };
  }
  if (type === 'error') {
    return sanitizeValue(data) as Record<string, unknown>;
  }
  return data;
}

function sanitizeActivityEvent(ev: RunActivityEvent): RunActivityEvent {
  const data = sanitizeActivityData(ev.type, ev.data);
  return data === ev.data ? ev : { ...ev, data };
}

function sanitizeGlobalEvent(ev: GlobalEvent): GlobalEvent {
  if (ev.type === 'alert') {
    const data: Record<string, unknown> = { ...ev.data };
    if (typeof data.message === 'string') data.message = sanitizeText(data.message);
    if (typeof data.error === 'string') data.error = sanitizeText(data.error);
    if (data.detail !== undefined && data.detail !== null) data.detail = sanitizeValue(data.detail);
    return { ...ev, data };
  }
  if (ev.type === 'run.result') {
    const preservation = ev.data.preservation;
    if (preservation && typeof preservation === 'object' && !Array.isArray(preservation)) {
      const p = preservation as Record<string, unknown>;
      if (typeof p.error === 'string') {
        return { ...ev, data: { ...ev.data, preservation: { ...p, error: sanitizeText(p.error) } } };
      }
    }
    return ev;
  }
  if (ev.type === 'run.activity') {
    const inner = ev.data.event;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const evObj = inner as Record<string, unknown>;
      if (typeof evObj.type === 'string' && evObj.data && typeof evObj.data === 'object' && !Array.isArray(evObj.data)) {
        const rawData = evObj.data as Record<string, unknown>;
        const sanitized = sanitizeActivityData(evObj.type, rawData);
        if (sanitized !== rawData) {
          return { ...ev, data: { ...ev.data, event: { ...evObj, data: sanitized } } };
        }
      }
    }
  }
  return ev;
}

function matchesEvent(
  ev: GlobalEvent,
  principal: AuthPrincipal,
  projects: string[],
  tasks: string[],
  runs: string[],
  filterTypes: string[] | null,
): boolean {
  if (ev.project_id === null) {
    if (!INSTANCE_LEVEL_EVENTS.has(ev.type)) return false;
  } else if (!principal.projects.includes('*') && !principal.projects.includes(ev.project_id)) {
    return false;
  }
  if (projects.length > 0 && (ev.project_id === null || !projects.includes(ev.project_id))) return false;
  if (tasks.length > 0 && (ev.task_id === null || !tasks.includes(ev.task_id))) return false;
  if (runs.length > 0 && (ev.run_id === null || !runs.includes(ev.run_id))) return false;
  return matchesTypes(ev.type, filterTypes);
}

export function handleEventsEndpoint(params: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  store: Store;
  principal: AuthPrincipal;
  effectiveVersion: string;
  requestId: string;
  extraHeaders: Record<string, string>;
  keepaliveMs?: number;
  pollMs?: number;
}): void {
  const { req, res, url, store, principal, effectiveVersion, requestId, extraHeaders } = params;
  const accept = String(req.headers.accept ?? 'application/json');
  const isSse = accept.includes('text/event-stream');

  const sinceParsed = parseSinceParam(req, url);
  if (!sinceParsed.ok) {
    sendError(res, {
      status: 400,
      code: 'invalid_request',
      message: sinceParsed.message,
      requestId,
      headers: { 'Supervisor-Protocol': effectiveVersion, ...extraHeaders },
    });
    return;
  }
  const since = sinceParsed.since;

  const projects = url.searchParams.getAll('project_id');
  const tasks = url.searchParams.getAll('task_id');
  const runs = url.searchParams.getAll('run_id');
  const filterTypes = parseTypesFilter(url);

  if (!isSse) {
    const limitParsed = parseLimitParam(url);
    if (!limitParsed.ok) {
      sendError(res, {
        status: 400,
        code: 'invalid_request',
        message: limitParsed.message,
        requestId,
        headers: { 'Supervisor-Protocol': effectiveVersion, ...extraHeaders },
      });
      return;
    }
    const limit = limitParsed.limit ?? 100;
    const effectiveSince = since ?? 0;
    const page = store.eventsSince(effectiveSince, limit);
    if (page.reset) {
      sendJson(
        res,
        200,
        {
          events: [],
          next_since: effectiveSince,
          complete_from_seq: page.complete_from_seq,
          reset: true,
        },
        {
          'Supervisor-Protocol': effectiveVersion,
          'Event-Seq': String(page.event_seq),
          'Request-Id': requestId,
          ...extraHeaders,
        },
      );
      return;
    }
    const filtered = page.events
      .filter(e => matchesEvent(e, principal, projects, tasks, runs, filterTypes))
      .map(sanitizeGlobalEvent);
    const nextSince = page.events.length > 0 ? page.events[page.events.length - 1]!.seq : effectiveSince;
    sendJson(
      res,
      200,
      {
        events: filtered,
        next_since: nextSince,
        complete_from_seq: page.complete_from_seq,
        reset: false,
      },
      {
        'Supervisor-Protocol': effectiveVersion,
        'Event-Seq': String(page.event_seq),
        'Request-Id': requestId,
        ...extraHeaders,
      },
    );
    return;
  }

  // SSE stream
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Supervisor-Protocol': effectiveVersion,
    'Request-Id': requestId,
    ...extraHeaders,
  });
  res.write('retry: 3000\n\n');

  const meta = store.meta();
  if (since !== null && since + 1 < meta.complete) {
    const resetFrame = {
      type: 'stream.reset',
      ts: new Date().toISOString(),
      data: {
        complete_from_seq: meta.complete,
        requested_since: since,
        reason: 'retention',
      },
    };
    res.write(`event: stream.reset\ndata: ${JSON.stringify(resetFrame)}\n\n`);
    res.end();
    return;
  }

  let cursorSeq = since !== null ? since : meta.high;
  let closed = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let keepaliveTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (closed) return;
    closed = true;
  };

  const flushNewEvents = () => {
    if (closed) return;
    try {
      while (true) {
        const batch = store.eventsSince(cursorSeq, 200);
        if (batch.reset) {
          const resetFrame = {
            type: 'stream.reset',
            ts: new Date().toISOString(),
            data: {
              complete_from_seq: batch.complete_from_seq,
              requested_since: cursorSeq,
              reason: 'retention',
            },
          };
          res.write(`event: stream.reset\ndata: ${JSON.stringify(resetFrame)}\n\n`);
          cleanup();
          res.end();
          return;
        }
        if (batch.events.length === 0) break;
        for (const ev of batch.events) {
          cursorSeq = ev.seq;
          if (matchesEvent(ev, principal, projects, tasks, runs, filterTypes)) {
            res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(sanitizeGlobalEvent(ev))}\n\n`);
          }
        }
        if (batch.events.length < 200) break;
      }
    } catch {
      // Ignore if store closed during shutdown
    }
  };

  flushNewEvents();
  if (closed) return;

  pollTimer = setInterval(flushNewEvents, params.pollMs ?? 30);
  keepaliveTimer = setInterval(() => {
    if (!closed) res.write(': keepalive\n\n');
  }, params.keepaliveMs ?? 15_000);

  req.on('close', cleanup);
  res.on('close', cleanup);
}

function matchesActivity(
  ev: RunActivityEvent,
  filterTypes: string[] | null,
  segment: number | null,
): boolean {
  if (segment !== null && ev.segment !== segment) return false;
  return matchesTypes(ev.type, filterTypes, false);
}

/** Handles O-24 GET /v0/runs/{run_id}/events (NDJSON or SSE from the store activity table). */
export function handleRunEventsEndpoint(params: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  runId: string;
  store: Store;
  effectiveVersion: string;
  requestId: string;
  extraHeaders: Record<string, string>;
  keepaliveMs?: number;
  pollMs?: number;
}): void {
  const { req, res, url, runId, store, effectiveVersion, requestId, extraHeaders } = params;
  const headers = { 'Supervisor-Protocol': effectiveVersion, ...extraHeaders };

  const formatParam = url.searchParams.get('format');
  if (formatParam !== null && formatParam !== 'ndjson' && formatParam !== 'sse') {
    sendError(res, { status: 400, code: 'invalid_request', message: 'format must be ndjson or sse', requestId, headers });
    return;
  }
  const accept = String(req.headers.accept ?? '');
  const isSse = formatParam === 'sse' || (formatParam === null && accept.includes('text/event-stream'));

  const sinceParsed = parseSinceParam(req, url);
  if (!sinceParsed.ok) {
    sendError(res, { status: 400, code: 'invalid_request', message: sinceParsed.message, requestId, headers });
    return;
  }
  const since = sinceParsed.since;

  const limitParsed = parseLimitParam(url);
  if (!limitParsed.ok) {
    sendError(res, { status: 400, code: 'invalid_request', message: limitParsed.message, requestId, headers });
    return;
  }

  const segmentParam = url.searchParams.get('segment');
  let segment: number | null = null;
  if (segmentParam !== null) {
    const parsedSeg = Number(segmentParam);
    if (!Number.isSafeInteger(parsedSeg) || parsedSeg < 1) {
      sendError(res, { status: 400, code: 'invalid_request', message: 'segment must be a positive integer', requestId, headers });
      return;
    }
    segment = parsedSeg;
  }

  const filterTypes = parseTypesFilter(url);

  if (!isSse) {
    const page = store.runActivitySince(runId, since ?? 0);
    let filtered = page.events.filter(ev => matchesActivity(ev, filterTypes, segment));
    if (limitParsed.limit !== null) filtered = filtered.slice(0, limitParsed.limit);
    const body = filtered.map(ev => `${JSON.stringify(sanitizeActivityEvent(ev))}\n`).join('');
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Event-Seq': String(page.event_seq),
      'Request-Id': requestId,
      ...headers,
    });
    res.end(body);
    return;
  }

  const initial = since === null ? store.runActivityMaxSeq(runId) : { max_seq: since, event_seq: store.meta().high };
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Event-Seq': String(initial.event_seq),
    'Request-Id': requestId,
    ...headers,
  });
  res.write('retry: 3000\n\n');

  let cursorSeq = initial.max_seq;
  let closed = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let keepaliveTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
    closed = true;
  };

  const flushNewEvents = () => {
    if (closed) return;
    try {
      while (true) {
        const batch = store.runActivitySince(runId, cursorSeq, 200);
        if (batch.events.length === 0) break;
        for (const ev of batch.events) {
          cursorSeq = ev.run_seq;
          if (matchesActivity(ev, filterTypes, segment)) {
            res.write(`id: ${ev.run_seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(sanitizeActivityEvent(ev))}\n\n`);
          }
        }
        if (batch.events.length < 200) break;
      }
    } catch {
      // Ignore if store closed during shutdown
    }
  };

  flushNewEvents();
  if (closed) return;

  pollTimer = setInterval(flushNewEvents, params.pollMs ?? 30);
  keepaliveTimer = setInterval(() => {
    if (!closed) res.write(': keepalive\n\n');
  }, params.keepaliveMs ?? 15_000);

  req.on('close', cleanup);
  res.on('close', cleanup);
}
