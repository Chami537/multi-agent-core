import { legacyTestPolicy } from '../helpers/model-policy.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer, defaultFakeCapabilities, type ApiServer } from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { markerPreserver, until } from '../helpers/runtime.js';

interface ActivityItem {
  run_seq: number;
  segment: number;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

function parseNdjson(body: string): ActivityItem[] {
  if (!body.trim()) return [];
  return body.trim().split('\n').map(line => JSON.parse(line) as ActivityItem);
}

describe('GET /v0/runs/:id/events (O-24)', () => {
  let root: string;
  let repoPath: string;
  let runtime: Runtime;
  let api: ApiServer;
  let baseUrl: string;
  const readToken = 'mact_read_site';
  const writeNoReadToken = 'mact_write_only';
  const otherProjToken = 'mact_other_proj';

  const hdrs = (token = readToken, extra: Record<string, string> = {}): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    'Supervisor-Protocol': '0.3',
    ...extra,
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mac-run-events-'));
    repoPath = join(root, 'repo');
    mkdirSync(repoPath, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoPath });
    writeFileSync(join(repoPath, 'README.md'), 'init\n');
    execFileSync('git', ['add', '.'], { cwd: repoPath });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath });

    runtime = new Runtime({ root: join(root, 'rt'), preserve: markerPreserver });
    api = createApiServer({
      modelPolicy: legacyTestPolicy(),
      runtime,
      tokens: [
        { token: readToken, token_id: 't-read', principal: 'xiaoba', scopes: ['read', 'submit', 'control', 'decide'], projects: ['site'] },
        { token: writeNoReadToken, token_id: 't-write', principal: 'writer', scopes: ['submit'], projects: ['site'] },
        { token: otherProjToken, token_id: 't-other', principal: 'other', scopes: ['read'], projects: ['other'] },
      ],
      projects: [{
        id: 'site',
        name: 'Site',
        default_branch: 'main',
        workspace_path: repoPath,
        max_level: 'L3',
        forbidden: [],
        limits: { concurrency: 2 },
        defaults: { timeouts: { total_s: 600, idle_s: 120 }, reclaim_after_s: 3600 },
      }],
      runners: defaultFakeCapabilities(),
      ssePollMs: 15,
    });
    baseUrl = (await api.listen(0, '127.0.0.1')).url;
  });

  afterEach(async () => {
    await api.close();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function createRun(instructions = 'hi'): Promise<string> {
    const res = await fetch(`${baseUrl}/v0/tasks`, {
      method: 'POST',
      headers: hdrs(readToken, { 'Content-Type': 'application/json', 'Idempotency-Key': `k-${Math.random()}` }),
      body: JSON.stringify({
        project_id: 'site',
        title: 'Run Events Task',
        goal: 'Test run events',
        level: 'L2',
        runs: [{ role: 'dev', title: 'R1', instructions, runner: 'fake', model: '@high', task_class: 'complex', reasoning_effort: 'high', tier_rationale: 't' }],
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { runs: { id: string }[] };
    return body.runs[0]!.id;
  }

  it('returns 200 with empty NDJSON body for a run with no activity', async () => {
    const runId = await createRun();
    const res = await fetch(`${baseUrl}/v0/runs/${runId}/events`, { headers: hdrs() });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    expect(Number(res.headers.get('event-seq'))).toBeGreaterThanOrEqual(1);
    expect(await res.text()).toBe('');
  });

  it('enforces auth, scope, project isolation, 404 on unknown run and deleted runDir', async () => {
    const runId = await createRun();

    // Unauthenticated -> 401
    const rUnauth = await fetch(`${baseUrl}/v0/runs/${runId}/events`);
    expect(rUnauth.status).toBe(401);

    // Missing 'read' scope -> 403
    const rScope = await fetch(`${baseUrl}/v0/runs/${runId}/events`, { headers: hdrs(writeNoReadToken) });
    expect(rScope.status).toBe(403);
    expect((await rScope.json() as { error: { code: string } }).error.code).toBe('forbidden_scope');

    // Unauthorized project -> 404 (not 403, preventing probing)
    const rOtherProj = await fetch(`${baseUrl}/v0/runs/${runId}/events`, { headers: hdrs(otherProjToken) });
    expect(rOtherProj.status).toBe(404);
    expect((await rOtherProj.json() as { error: { code: string } }).error.code).toBe('not_found');

    // Unknown run -> 404
    const rUnknown = await fetch(`${baseUrl}/v0/runs/run_does_not_exist/events`, { headers: hdrs() });
    expect(rUnknown.status).toBe(404);
    expect((await rUnknown.json() as { error: { code: string } }).error.code).toBe('not_found');

    // Deleted run directory -> 404 per §13.7
    const runDir = runtime.store.get(runId).runDir;
    rmSync(runDir, { recursive: true, force: true });
    const rDeletedDir = await fetch(`${baseUrl}/v0/runs/${runId}/events`, { headers: hdrs() });
    expect(rDeletedDir.status).toBe(404);
  });

  it('streams ordered activity from store, supports since/Last-Event-ID, types/segment filters, and pagination', async () => {
    const scenarioJson = JSON.stringify({
      schema: 'mac.fake-scenario/0.2',
      steps: [
        { op: 'message', text: 'step 1' },
        { op: 'tool', tool: 'shell', kind: 'shell', summary: 'echo 1', status: 'ok', duration_ms: 1 },
        { op: 'message', text: 'step 2' },
        { op: 'complete', final_message: 'done' },
      ],
    });
    const prompt = `\`\`\`mac-fake\n${scenarioJson}\n\`\`\``;
    const runId = await createRun(prompt);

    runtime.start(runId);
    await until(async () => {
      await runtime.tick();
      return runtime.store.get(runId).state === 'done';
    }, 5000);

    // Full stream in NDJSON order
    const rAll = await fetch(`${baseUrl}/v0/runs/${runId}/events`, { headers: hdrs() });
    expect(rAll.status).toBe(200);
    expect(rAll.headers.get('content-type')).toContain('application/x-ndjson');
    const all = parseNdjson(await rAll.text());
    expect(all.length).toBeGreaterThanOrEqual(6);
    expect(all.map(e => e.run_seq)).toEqual(all.map((_, i) => i + 1));
    expect(all[0]!.type).toBe('mac.segment_started');
    expect(all.some(e => e.type === 'session.started')).toBe(true);
    expect(all.some(e => e.type === 'tool.call')).toBe(true);
    expect(all.some(e => e.type === 'tool.result')).toBe(true);
    expect(all.some(e => e.type === 'run.finished')).toBe(true);
    for (const ev of all) {
      expect(ev.segment).toBe(1);
      expect(typeof ev.ts).toBe('string');
      expect(typeof ev.data).toBe('object');
    }

    // since=<run_seq> (exclusive)
    const rSince = await fetch(`${baseUrl}/v0/runs/${runId}/events?since=2&format=ndjson`, { headers: hdrs() });
    expect(rSince.status).toBe(200);
    const afterTwo = parseNdjson(await rSince.text());
    expect(afterTwo).toEqual(all.slice(2));

    // Last-Event-ID overrides ?since= per §13.1
    const rLastId = await fetch(`${baseUrl}/v0/runs/${runId}/events?since=0`, {
      headers: hdrs(readToken, { 'Last-Event-ID': '3' }),
    });
    expect(rLastId.status).toBe(200);
    expect(parseNdjson(await rLastId.text())).toEqual(all.slice(3));

    // types filter: wildcard and comma-separated exact
    const rTools = await fetch(`${baseUrl}/v0/runs/${runId}/events?types=tool.*`, { headers: hdrs() });
    expect(rTools.status).toBe(200);
    const tools = parseNdjson(await rTools.text());
    expect(tools.length).toBeGreaterThanOrEqual(2);
    expect(tools.every(e => e.type.startsWith('tool.'))).toBe(true);

    const rMixed = await fetch(`${baseUrl}/v0/runs/${runId}/events?types=mac.segment_started,run.finished`, { headers: hdrs() });
    const mixed = parseNdjson(await rMixed.text());
    expect(mixed.map(e => e.type)).toEqual(['mac.segment_started', 'run.finished']);

    // segment filter
    const rSeg1 = await fetch(`${baseUrl}/v0/runs/${runId}/events?segment=1`, { headers: hdrs() });
    expect(parseNdjson(await rSeg1.text())).toEqual(all);
    const rSeg2 = await fetch(`${baseUrl}/v0/runs/${runId}/events?segment=2`, { headers: hdrs() });
    expect(parseNdjson(await rSeg2.text())).toEqual([]);

    // Pagination with limit + since
    const collected: ActivityItem[] = [];
    let cursor = 0;
    while (true) {
      const pageRes = await fetch(`${baseUrl}/v0/runs/${runId}/events?since=${cursor}&limit=2`, { headers: hdrs() });
      expect(pageRes.status).toBe(200);
      const page = parseNdjson(await pageRes.text());
      expect(page.length).toBeLessThanOrEqual(2);
      if (page.length === 0) break;
      collected.push(...page);
      cursor = page[page.length - 1]!.run_seq;
    }
    expect(collected).toEqual(all);

    // Combined filter + pagination (matches before slicing limit)
    const rToolPage1 = await fetch(`${baseUrl}/v0/runs/${runId}/events?types=tool.*&since=0&limit=1`, { headers: hdrs() });
    const toolPage1 = parseNdjson(await rToolPage1.text());
    expect(toolPage1).toHaveLength(1);
    expect(toolPage1[0]).toEqual(tools[0]);
    const rToolPage2 = await fetch(`${baseUrl}/v0/runs/${runId}/events?types=tool.*&since=${toolPage1[0]!.run_seq}&limit=1`, { headers: hdrs() });
    const toolPage2 = parseNdjson(await rToolPage2.text());
    expect(toolPage2).toHaveLength(1);
    expect(toolPage2[0]).toEqual(tools[1]);
  });

  it('supports SSE format (?format=sse and Accept: text/event-stream) for replay and live events', async () => {
    const runId = await createRun();

    // Replay from since=0 while appending live activity
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/v0/runs/${runId}/events?since=0&format=sse`, {
      headers: hdrs(),
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    runtime.store.transaction(() => {
      const r = runtime.store.get(runId);
      runtime.store.activity(r, 1, 'mac.segment_started', { segment: 1 });
      runtime.store.activity(r, 1, 'message', { text: 'hello sse' });
    });

    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let collected = '';
    await until(async () => {
      const { value, done } = await reader.read();
      if (done) return true;
      collected += dec.decode(value, { stream: true });
      return collected.includes('hello sse');
    }, 2000);
    ac.abort();

    expect(collected).toContain('retry: 3000');
    expect(collected).toContain('id: 1\nevent: mac.segment_started');
    expect(collected).toContain('id: 2\nevent: message');
    expect(collected).toContain('"run_seq":2');

    // Accept: text/event-stream without since only tails new events
    const acLive = new AbortController();
    const liveRes = await fetch(`${baseUrl}/v0/runs/${runId}/events`, {
      headers: hdrs(readToken, { Accept: 'text/event-stream' }),
      signal: acLive.signal,
    });
    expect(liveRes.status).toBe(200);

    await new Promise(r => setTimeout(r, 30));
    runtime.store.transaction(() => {
      const r = runtime.store.get(runId);
      runtime.store.activity(r, 1, 'message', { text: 'after subscribe' });
    });

    const liveReader = liveRes.body!.getReader();
    let liveCollected = '';
    await until(async () => {
      const { value, done } = await liveReader.read();
      if (done) return true;
      liveCollected += dec.decode(value, { stream: true });
      return liveCollected.includes('after subscribe');
    }, 2000);
    acLive.abort();

    expect(liveCollected).not.toContain('hello sse');
    expect(liveCollected).toContain('id: 3\nevent: message');
  });

  it('rejects invalid query parameters with 400 invalid_request', async () => {
    const runId = await createRun();
    for (const qs of ['?since=-1', '?since=abc', '?limit=0', '?limit=1001', '?format=json', '?segment=0']) {
      const res = await fetch(`${baseUrl}/v0/runs/${runId}/events${qs}`, { headers: hdrs() });
      expect(res.status).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('invalid_request');
    }
  });
});
