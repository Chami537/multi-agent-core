import { legacyTestPolicy } from '../helpers/model-policy.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer, defaultFakeCapabilities, type ApiServer } from '../../dist/api/index.js';
import { isTerminal } from '../../dist/core/state-machine.js';
import { Runtime } from '../../dist/core/runtime.js';
import { markerPreserver, until } from '../helpers/runtime.js';

describe('Ingest regression: well-formed JSON-RPC error on run.start', () => {
  let root: string;
  let repoPath: string;
  let runtime: Runtime;
  let api: ApiServer;
  let baseUrl: string;
  const token = 'mact_ingest_reg';

  const hdrs = (key?: string): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    'Supervisor-Protocol': '0.3',
    'Content-Type': 'application/json',
    ...(key ? { 'Idempotency-Key': key } : {}),
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mac-ingest-reg-'));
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
      tokens: [{ token, token_id: 't1', principal: 'xiaoba', scopes: ['read', 'submit', 'control', 'decide'], projects: ['site'] }],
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
    });
    baseUrl = (await api.listen(0, '127.0.0.1')).url;
  });

  afterEach(async () => {
    await api.close();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function createRun(): Promise<string> {
    const res = await fetch(`${baseUrl}/v0/tasks`, {
      method: 'POST',
      headers: hdrs(`k-${Math.random()}`),
      body: JSON.stringify({
        project_id: 'site',
        title: 'Bootstrap Effort Rejection Regression',
        goal: 'Ensure run.start RPC error maps to bridge error, not protocol_violation',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'R1',
          instructions: 'do work',
          runner: 'fake',
          model: '@high',
          task_class: 'complex',
          reasoning_effort: 'low',
          tier_rationale: 'regression test',
        }],
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { runs: { id: string }[] }).runs[0]!.id;
  }

  async function waitTerminal(runId: string): Promise<void> {
    await until(async () => {
      await runtime.tick();
      return isTerminal(runtime.store.get(runId).state);
    }, 5000);
  }

  it('maps EFFORT_UNSUPPORTED (-32005) on run.start to invalid_request without unexpected_rpc_frame or protocol_violation', async () => {
    const runId = await createRun();

    // Reproduce the 2026-12-02 bootstrap v1 mismatch: admission passes, but the endpoint receives
    // an unsupported native effort and rejects run.start with JSON-RPC -32005 EFFORT_UNSUPPORTED.
    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({
      ...req,
      start: { ...req.start, reasoning_effort: { effort: 'low', native: 'unsupported-native' } },
    });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json() as {
      state: string;
      state_reason: { code: string; category: string; source: string; message: string; detail: Record<string, unknown> | null };
      result: { code: string };
    };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason).toMatchObject({
      code: 'invalid_request',
      category: 'capability',
      source: 'runner',
      detail: {
        rpc_code: -32005,
        violations: [{ rule: 'EFFORT_UNSUPPORTED' }],
      },
    });
    expect(runBody.state_reason.message).toContain('EFFORT_UNSUPPORTED');
    expect(runBody.result.code).toBe('invalid_request');
    expect(runBody.state_reason.code).not.toBe('protocol_violation');

    const diags = runtime.store.db.prepare('SELECT kind, payload FROM diagnostics WHERE run_id=?').all(runId) as { kind: string; payload: string }[];
    expect(diags).toHaveLength(0);

    const evRes = await fetch(`${baseUrl}/v0/events?since=0`, { headers: hdrs() });
    const evBody = await evRes.json() as { events: { type: string; run_id: string | null; data: Record<string, unknown> }[] };
    const runEvents = evBody.events.filter(e => e.run_id === runId);
    expect(runEvents.some(e => e.type === 'alert' && e.data.kind === 'runner_validate_gap')).toBe(true);
    expect(runEvents.some(e => e.type === 'run.state_changed' && e.data.to === 'failed' && e.data.reason === 'invalid_request')).toBe(true);
    expect(runEvents.some(e => e.data.reason === 'protocol_violation')).toBe(false);
  });

  it.each([
    {
      name: 'MODEL_UNKNOWN (-32005)',
      rpcError: { code: -32005, message: 'rejected', data: { violations: [{ rule: 'MODEL_UNKNOWN', path: 'model.id', message: 'model not in catalog' }] } },
      expectedCode: 'model_unavailable',
      expectedCategory: 'capability',
    },
    {
      name: 'internal_error (-32603)',
      rpcError: { code: -32603, message: 'bridge failed to prepare native launch' },
      expectedCode: 'runner_internal',
      expectedCategory: 'runner',
    },
  ])('maps endpoint run.start JSON-RPC error $name to terminal bridge error $expectedCode', async ({ rpcError, expectedCode, expectedCategory }) => {
    const runId = await createRun();
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, `stub-${expectedCode}.cjs`);
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    const runBody = await runRes.json() as {
      state: string;
      state_reason: { code: string; category: string; source: string };
      result: { code: string };
    };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason).toMatchObject({
      code: expectedCode,
      category: expectedCategory,
      source: 'runner',
    });
    expect(runBody.result.code).toBe(expectedCode);
    expect(runtime.store.get(runId).protocolViolation).toBeNull();
  });

  it('sanitizes host absolute paths and credentials from state_reason message and detail (§16.3)', async () => {
    const runId = await createRun();
    const rpcError = {
      code: -32603,
      message: 'cannot launch in /home/private-user/work/project',
      data: {
        workspace: '/home/private-user/work/project',
        nested: { worktree: 'file:///Users/alice/repo/worktree', url: 'https://api.openai.com/v1/responses' },
        token: 'mact_SYNTHETIC_only_not_a_real_secret',
        note: 'Bearer secret_header_token_123',
      },
    };
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, 'stub-sanitize.cjs');
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json() as {
      state: string;
      state_reason: {
        code: string;
        message: string;
        detail: {
          rpc_code: number;
          rpc_message: string;
          data: { workspace: string; nested: { worktree: string; url: string }; token: string; note: string };
        };
      };
    };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason.code).toBe('runner_internal');
    const serialized = JSON.stringify(runBody.state_reason);
    expect(serialized).not.toContain('/home/private-user');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('mact_SYNTHETIC');
    expect(serialized).not.toContain('secret_header_token_123');
    expect(runBody.state_reason.message).toBe('cannot launch in [REDACTED_PATH]');
    expect(runBody.state_reason.detail.rpc_message).toBe('cannot launch in [REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.workspace).toBe('[REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.nested.worktree).toBe('[REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.nested.url).toBe('https://api.openai.com/v1/responses');
    expect(runBody.state_reason.detail.data.token).toBe('[REDACTED]');
    expect(runBody.state_reason.detail.data.note).toBe('Bearer [REDACTED]');

    // Internal persisted candidate preserves original unsanitized values (P34-01-INTERNAL).
    const internalErr = runtime.store.get(runId).candidate?.data.error as {
      message?: string;
      detail?: { rpc_message?: string; data?: { workspace?: string; nested?: { worktree?: string }; token?: string; note?: string } };
    } | undefined;
    expect(internalErr?.message).toBe('cannot launch in /home/private-user/work/project');
    expect(internalErr?.detail?.rpc_message).toBe('cannot launch in /home/private-user/work/project');
    expect(internalErr?.detail?.data?.workspace).toBe('/home/private-user/work/project');
    expect(internalErr?.detail?.data?.nested?.worktree).toBe('file:///Users/alice/repo/worktree');
    expect(internalErr?.detail?.data?.token).toBe('mact_SYNTHETIC_only_not_a_real_secret');
    expect(internalErr?.detail?.data?.note).toBe('Bearer [REDACTED]');
  });

  it.each([
    {
      name: 'single-segment root (/workspace)',
      path: '/workspace',
      extra: { note: 'cwd=/workspace mode=read_only/advisory' },
      expectedNote: 'cwd=[REDACTED_PATH] mode=read_only/advisory',
    },
    {
      name: 'non-ASCII path (/home/测试/项目)',
      path: '/home/测试/项目',
      extra: { note: 'tilde ~/测试/项目 and file:///home/测试/项目' },
      expectedNote: 'tilde [REDACTED_PATH] and [REDACTED_PATH]',
    },
    {
      name: 'deep ASCII path (/home/private-user/work/project)',
      path: '/home/private-user/work/project',
      extra: { note: 'remote https://api.openai.com/v1/responses ok' },
      expectedNote: 'remote https://api.openai.com/v1/responses ok',
    },
  ])('sanitizes $name across state_reason message and detail for non-admin responses (P34-01)', async ({ path, extra, expectedNote }) => {
    const runId = await createRun();
    const rpcError = {
      code: -32603,
      message: `cannot launch in ${path}`,
      data: {
        workspace: path,
        ...extra,
      },
    };
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, `stub-path-${Math.random().toString(36).slice(2)}.cjs`);
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json() as {
      state: string;
      state_reason: {
        code: string;
        message: string;
        detail: {
          rpc_code: number;
          rpc_message: string;
          data: { workspace: string; note: string };
        };
      };
    };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason.code).toBe('runner_internal');
    expect(runBody.state_reason.message).toBe('cannot launch in [REDACTED_PATH]');
    expect(runBody.state_reason.detail.rpc_message).toBe('cannot launch in [REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.workspace).toBe('[REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.note).toBe(expectedNote);
    const serialized = JSON.stringify(runBody.state_reason);
    expect(serialized).not.toContain(path);
    expect(serialized).not.toContain('测试');

    // Internal persisted candidate retains original unsanitized path and message (P34-01-INTERNAL).
    const internalErr = runtime.store.get(runId).candidate?.data.error as {
      message?: string;
      detail?: { rpc_message?: string; data?: { workspace?: string; note?: string } };
    } | undefined;
    expect(internalErr?.message).toBe(`cannot launch in ${path}`);
    expect(internalErr?.detail?.rpc_message).toBe(`cannot launch in ${path}`);
    expect(internalErr?.detail?.data?.workspace).toBe(path);
    expect(internalErr?.detail?.data?.note).toBe(extra.note);
  });

  it('preserves raw error in internal candidate and store alert while sanitizing GET /v0/runs/:id and GET /v0/events (P34-01-INTERNAL)', async () => {
    const runId = await createRun();
    const rpcError = {
      code: -32602,
      message: 'invalid cwd /workspace and /home/测试/项目',
      data: {
        workspace: '/home/测试/项目',
        token: 'mact_SYNTHETIC_alert_secret',
      },
    };
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, 'stub-internal-alert.cjs');
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    // Internal persisted candidate & alert keep original unsanitized text.
    const internalErr = runtime.store.get(runId).candidate?.data.error as {
      message?: string;
      detail?: { rpc_message?: string; data?: { workspace?: string; token?: string } };
    } | undefined;
    expect(internalErr?.message).toBe('invalid cwd /workspace and /home/测试/项目');
    expect(internalErr?.detail?.rpc_message).toBe('invalid cwd /workspace and /home/测试/项目');
    expect(internalErr?.detail?.data?.workspace).toBe('/home/测试/项目');
    expect(internalErr?.detail?.data?.token).toBe('mact_SYNTHETIC_alert_secret');

    // External GET /v0/runs/:id and GET /v0/events must be sanitized.
    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    const runBody = await runRes.json() as { state_reason: { message: string; detail: { rpc_message: string; data: { workspace: string; token: string } } } };
    expect(runBody.state_reason.message).toBe('invalid cwd [REDACTED_PATH] and [REDACTED_PATH]');
    expect(runBody.state_reason.detail.rpc_message).toBe('invalid cwd [REDACTED_PATH] and [REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.workspace).toBe('[REDACTED_PATH]');
    expect(runBody.state_reason.detail.data.token).toBe('[REDACTED]');

    const evRes = await fetch(`${baseUrl}/v0/events?since=0&run_id=${runId}`, { headers: hdrs() });
    const evBody = await evRes.json() as { events: { type: string; data: Record<string, unknown> }[] };
    const gapAlert = evBody.events.find(e => e.type === 'alert' && e.data.kind === 'runner_validate_gap');
    expect(gapAlert).toBeDefined();
    const alertJson = JSON.stringify(gapAlert);
    expect(alertJson).not.toContain('/workspace');
    expect(alertJson).not.toContain('/home/测试/项目');
    expect(alertJson).not.toContain('mact_SYNTHETIC_alert_secret');
  });

  it('rejects id=3 JSON-RPC response containing both result and error as protocol_violation (P34-04)', async () => {
    const runId = await createRun();
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { accepted: true }, error: { code: -32603, message: 'internal error' } }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, 'stub-both-result-error.cjs');
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json() as {
      state: string;
      state_reason: { code: string; detail: unknown };
      result: { code: string };
    };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason.code).toBe('protocol_violation');
    expect(runBody.state_reason.detail).toBeNull();
    expect(runBody.result.code).toBe('protocol_violation');
    expect(runtime.store.get(runId).protocolViolation).toContain('unexpected_rpc_frame');
    expect(runtime.store.db.prepare("SELECT kind FROM diagnostics WHERE run_id=? AND kind='protocol_violation'").all(runId)).toHaveLength(1);
  });

  it.each([
    { name: 'invalid_params (-32602)', rpcError: { code: -32602, message: 'invalid params' } },
    { name: 'conformance_disabled (-32006)', rpcError: { code: -32006, message: 'conformance disabled' } },
  ])('emits runner_validate_gap alert when $name maps to invalid_request (P34-03)', async ({ rpcError }) => {
    const runId = await createRun();
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, `stub-gap-${rpcError.code}.cjs`);
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    const runBody = await runRes.json() as { state: string; state_reason: { code: string; detail: { rpc_code: number } } };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason.code).toBe('invalid_request');
    expect(runBody.state_reason.detail.rpc_code).toBe(rpcError.code);

    const evRes = await fetch(`${baseUrl}/v0/events?since=0&run_id=${runId}`, { headers: hdrs() });
    const evBody = await evRes.json() as { events: { type: string; data: Record<string, unknown> }[] };
    const gapAlerts = evBody.events.filter(e => e.type === 'alert' && e.data.kind === 'runner_validate_gap');
    expect(gapAlerts).toHaveLength(1);
    expect(gapAlerts[0]!.data.detail).toMatchObject({ rpc_code: rpcError.code });
  });

  it('marks model unavailable in capabilities catalog and emits capabilities.changed on MODEL_UNKNOWN (P34-02)', async () => {
    const capBeforeRes = await fetch(`${baseUrl}/v0/capabilities`, { headers: hdrs() });
    expect(capBeforeRes.status).toBe(200);
    const etagBefore = capBeforeRes.headers.get('etag')!;
    const capBefore = await capBeforeRes.json() as {
      runners: { id: string; accounts: { id: string; models: { id: string; availability: string }[] }[] }[];
    };
    expect(capBefore.runners[0]!.accounts[0]!.models.find(m => m.id === 'fake-high')?.availability).toBe('verified');

    const runId = await createRun();
    const rpcError = {
      code: -32005,
      message: 'rejected',
      data: { violations: [{ rule: 'MODEL_UNKNOWN', path: 'model.id', message: 'unknown model' }] },
    };
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '0.2', runner: { id: 'stub' }, extensions: [] } }) + '\\n');
        else if (msg.method === 'capabilities') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { features: { cancel: { control_message: false, grace_s: 5 } } } }) + '\\n');
        else if (msg.method === 'run.start') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: ${JSON.stringify(rpcError)} }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
    `;
    const stubPath = join(root, 'stub-model-unknown-cap.cjs');
    writeFileSync(stubPath, stubScript);

    const origLaunch = runtime.host.launch.bind(runtime.host);
    runtime.host.launch = req => origLaunch({ ...req, command: [process.execPath, stubPath] });

    runtime.start(runId);
    await waitTerminal(runId);

    const runRes = await fetch(`${baseUrl}/v0/runs/${runId}`, { headers: hdrs() });
    const runBody = await runRes.json() as { state: string; state_reason: { code: string } };
    expect(runBody.state).toBe('failed');
    expect(runBody.state_reason.code).toBe('model_unavailable');

    const capAfterRes = await fetch(`${baseUrl}/v0/capabilities`, { headers: { ...hdrs(), 'If-None-Match': etagBefore } });
    expect(capAfterRes.status).toBe(200);
    const etagAfter = capAfterRes.headers.get('etag')!;
    expect(etagAfter).not.toBe(etagBefore);
    const capAfter = await capAfterRes.json() as typeof capBefore;
    expect(capAfter.runners[0]!.accounts[0]!.models.find(m => m.id === 'fake-high')?.availability).toBe('unavailable');

    const evRes = await fetch(`${baseUrl}/v0/events?since=0&run_id=${runId}`, { headers: hdrs() });
    const evBody = await evRes.json() as { events: { type: string; data: Record<string, unknown> }[] };
    const capChanged = evBody.events.filter(e => e.type === 'capabilities.changed');
    expect(capChanged).toHaveLength(1);
    expect(capChanged[0]!.data).toMatchObject({
      changed: { runner: 'fake', account: 'fake', fields: ['models'] },
      model: 'fake-high',
      availability: 'unavailable',
    });
    expect(evBody.events.some(e => e.type === 'alert' && e.data.kind === 'runner_validate_gap')).toBe(false);

    // Subsequent submission targeting the unavailable model must be rejected at admission.
    const nextRes = await fetch(`${baseUrl}/v0/tasks`, {
      method: 'POST',
      headers: hdrs('k-after-unavailable'),
      body: JSON.stringify({
        project_id: 'site',
        title: 'After model unavailable',
        goal: 'Should fail validation',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'R2',
          instructions: 'do work',
          runner: 'fake',
          model: 'fake-high',
          task_class: 'complex',
          reasoning_effort: 'low',
          tier_rationale: 'regression test',
        }],
      }),
    });
    expect(nextRes.status).toBe(422);
    const nextBody = await nextRes.json() as { error: { violations: { rule: string }[] } };
    expect(nextBody.error.violations.some(v => v.rule === 'MODEL_UNAVAILABLE')).toBe(true);
  });
});
