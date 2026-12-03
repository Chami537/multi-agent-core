import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  admissionFromCertificationDoc,
  computeBridgeArtifactSha256,
  createApiServer,
  defaultCertifiedAdmissions,
  defaultFakeCapabilities,
  sha256File,
  type ApiServer,
  type RunnerCapability,
} from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { until } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('API & Dispatch Loop Runner Admission Registry', () => {
  let root: string;
  let repo: string;
  let runtime: Runtime;
  let api: ApiServer;
  let url: string;
  let caps: RunnerCapability[];
  let key = 0;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5_000 }).trim();

  const headers = () => ({
    Authorization: 'Bearer test-token',
    'Supervisor-Protocol': '0.3',
    'Content-Type': 'application/json',
    'Idempotency-Key': `adm-${++key}`,
  });

  function buildRunnerCaps(ids: string[]): RunnerCapability[] {
    const base = defaultFakeCapabilities()[0]!;
    return ids.map(id => {
      const c = structuredClone(base);
      c.id = id;
      c.name = `${id} runner`;
      c.features.read_only.enforceable = false;
      c.accounts[0]!.id = `${id}-live`;
      c.accounts[0]!.concurrency.limit = 2;
      c.accounts[0]!.models = [
        {
          id: `${id}-low`,
          tier: 'low',
          tier_source: 'runner_default',
          preferred_for_tier: true,
          aliases: [],
          efforts: [{ effort: 'default', native: null }, { effort: 'low', native: 'low' }],
          default_effort: 'default',
          availability: 'verified',
          verified_at: '2026-12-02T00:00:00.000Z',
        },
        {
          id: `${id}-mid`,
          tier: 'mid',
          tier_source: 'runner_default',
          preferred_for_tier: true,
          aliases: [],
          efforts: [{ effort: 'default', native: null }, { effort: 'medium', native: 'medium' }],
          default_effort: 'default',
          availability: 'verified',
          verified_at: '2026-12-02T00:00:00.000Z',
        },
      ];
      return c;
    });
  }

  beforeEach(async () => {
    key = 0;
    root = mkdtempSync(join(tmpdir(), 'mac-api-adm-'));
    repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'README.md'), 'init\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');

    const acctHome = join(root, 'acct-home');
    mkdirSync(acctHome, { recursive: true });

    caps = buildRunnerCaps(['claude', 'codex', 'copilot', 'antigravity']);
    runtime = new Runtime({
      root: join(root, 'rt'),
      enforceAdmission: true,
      hostConfig: {
        claude: { accounts: { 'claude-live': acctHome } },
        codex: { accounts: { 'codex-live': acctHome } },
        copilot: { accounts: { 'copilot-live': acctHome } },
        antigravity: { accounts: { 'antigravity-live': acctHome } },
      },
      preserve: async () => ({ state: 'saved', kind: 'final', sha: git(repo, 'rev-parse', 'HEAD'), error: null }),
      timing: { exitMs: 120, graceMs: 60, killMs: 60 },
    });

    const policy = testPolicy();
    policy.classes.forEach(c => {
      c.tier.floor = 'low';
      c.effort.floor = 'low';
    });

    api = createApiServer({
      runtime,
      modelPolicy: policy,
      runners: caps,
      enforceAdmission: true,
      tokens: [{ token: 'test-token', token_id: 't1', principal: 'sup', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
      projects: [{
        id: 'p',
        name: 'P',
        default_branch: 'main',
        workspace_path: repo,
        max_level: 'L3',
        forbidden: [],
        limits: { concurrency: 4 },
        defaults: { timeouts: { total_s: 60, idle_s: 30 }, reclaim_after_s: 3600 },
      }],
      dispatchPollMs: 25,
    });
    url = (await api.listen(0, '127.0.0.1')).url;
  });

  afterEach(async () => {
    await api.close();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  const submitTask = (runner: string) =>
    fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: `Test ${runner}`,
        goal: 'Test admission gate',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: `run-${runner}`,
          runner,
          account: `${runner}-live`,
          model: `${runner}-low`,
          reasoning_effort: 'low',
          task_class: 'mechanical',
          tier_rationale: 'probe',
          instructions: 'say ok',
        }],
      }),
    });

  it('rejects unregistered, forged-hash, and expired runners on API creation & capabilities', async () => {
    // 1) No registry entry -> all 4 runners appear in unadmitted and POST /v0/tasks rejects with 422 RUNNER_UNKNOWN
    const capRes0 = await fetch(`${url}/v0/capabilities`, { headers: headers() });
    expect(capRes0.status).toBe(200);
    const capBody0 = await capRes0.json() as { runners: unknown[]; unadmitted: { runner: string; reason: string }[] };
    expect(capBody0.runners).toHaveLength(0);
    expect(capBody0.unadmitted.map(u => u.runner).sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot']);
    expect(capBody0.unadmitted.every(u => u.reason === 'conformance_report_missing')).toBe(true);

    const rMissing = await submitTask('claude');
    expect(rMissing.status).toBe(422);
    const bMissing = await rMissing.json() as { error: { code: string; violations: { rule: string; path: string; reason: string }[] } };
    expect(bMissing.error.code).toBe('validation_failed');
    expect(bMissing.error.violations[0]).toMatchObject({
      rule: 'RUNNER_UNKNOWN',
      path: 'runs[0].runner',
      reason: 'conformance_report_missing',
    });

    // POST /v0/runs/validate also rejects
    const rVal = await fetch(`${url}/v0/runs/validate`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        level: 'L2',
        runs: [{
          role: 'dev', title: 'v', runner: 'codex', account: 'codex-live',
          model: 'codex-low', reasoning_effort: 'low', task_class: 'mechanical',
          tier_rationale: 'probe', instructions: 'ok',
        }],
      }),
    });
    expect(rVal.status).toBe(200);
    const bVal = await rVal.json() as { ok: boolean; violations: { rule: string; reason: string }[] };
    expect(bVal.ok).toBe(false);
    expect(bVal.violations[0]).toMatchObject({ rule: 'RUNNER_UNKNOWN', reason: 'conformance_report_missing' });

    // 2) Forged artifact_sha256 -> rejected with artifact_changed
    const claudeCert = admissionFromCertificationDoc('claude');
    runtime.registerAdmission({ ...claudeCert, artifact_sha256: 'f'.repeat(64) });
    const rForgedArtifact = await submitTask('claude');
    expect(rForgedArtifact.status).toBe(422);
    const bForgedArtifact = await rForgedArtifact.json() as { error: { violations: { rule: string; reason: string }[] } };
    expect(bForgedArtifact.error.violations[0]).toMatchObject({ rule: 'RUNNER_UNKNOWN', reason: 'artifact_changed' });

    // Forged report_sha256 -> rejected with report_hash_mismatch
    runtime.registerAdmission({ ...claudeCert, report_sha256: 'e'.repeat(64) });
    const rForgedReport = await submitTask('claude');
    expect(rForgedReport.status).toBe(422);
    const bForgedReport = await rForgedReport.json() as { error: { violations: { rule: string; reason: string }[] } };
    expect(bForgedReport.error.violations[0]).toMatchObject({ rule: 'RUNNER_UNKNOWN', reason: 'report_hash_mismatch' });

    // 3) Expired registration -> rejected with admission_expired
    runtime.registerAdmission({ ...claudeCert, expires_at: '2025-01-01T00:00:00.000Z' });
    const rExpired = await submitTask('claude');
    expect(rExpired.status).toBe(422);
    const bExpired = await rExpired.json() as { error: { violations: { rule: string; reason: string }[] } };
    expect(bExpired.error.violations[0]).toMatchObject({ rule: 'RUNNER_UNKNOWN', reason: 'admission_expired' });
  });

  it('admits all four 2026-12-02 certified runners, exposes real hashes in capabilities, and gates append/continue', async () => {
    await api.stopDispatchLoop();
    runtime.registerAdmissions(defaultCertifiedAdmissions());

    const docSha = sha256File(resolve('docs/runner-certification.md'));
    const capRes = await fetch(`${url}/v0/capabilities`, { headers: headers() });
    expect(capRes.status).toBe(200);
    const capBody = await capRes.json() as {
      runners: { id: string; admission: { report_sha256: string; artifact_sha256: string }; accounts: { admission: { features_sha256: string } }[] }[];
      unadmitted: unknown[];
    };
    expect(capBody.unadmitted).toEqual([]);
    expect(capBody.runners.map(r => r.id).sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot']);
    for (const r of capBody.runners) {
      expect(r.admission.report_sha256).toBe(docSha);
      expect(r.admission.artifact_sha256).toBe(computeBridgeArtifactSha256(r.id));
      expect(r.admission.artifact_sha256).not.toBe('0'.repeat(64));
      expect(r.accounts[0]!.admission.features_sha256).not.toBe('0'.repeat(64));
    }

    let firstTaskId = '';
    let firstRunId = '';
    for (const id of ['claude', 'codex', 'copilot', 'antigravity']) {
      const res = await submitTask(id);
      expect(res.status).toBe(201);
      const body = await res.json() as { task: { id: string }; runs: { id: string; placement: { runner: string } }[] };
      expect(body.runs[0]!.placement.runner).toBe(id);
      if (!firstTaskId) {
        firstTaskId = body.task.id;
        firstRunId = body.runs[0]!.id;
      }
    }

    // Remove copilot admission -> POST /v0/tasks/:id/runs rejects copilot
    runtime.removeAdmission('copilot');
    const appendBad = await fetch(`${url}/v0/tasks/${firstTaskId}/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        runs: [{
          role: 'dev', title: 'appended', runner: 'copilot', account: 'copilot-live',
          model: 'copilot-low', reasoning_effort: 'low', task_class: 'mechanical',
          tier_rationale: 'probe', instructions: 'ok',
        }],
      }),
    });
    expect(appendBad.status).toBe(422);
    expect((await appendBad.json() as { error: { violations: { rule: string; reason: string }[] } }).error.violations[0]).toMatchObject({
      rule: 'RUNNER_UNKNOWN',
      reason: 'conformance_report_missing',
    });

    // Simulate failed firstRunId -> POST /v0/runs/:id/continue switching to unadmitted copilot is rejected
    const headSha = git(repo, 'rev-parse', 'HEAD');
    runtime.store.transaction(() => {
      const r = runtime.store.get(firstRunId);
      r.state = 'failed';
      r.reason = 'runner_internal';
      r.workspaceHead = headSha;
      runtime.store.put(r);
    });
    const contBad = await fetch(`${url}/v0/runs/${firstRunId}/continue`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ mode: 'rework', overrides: { runner: 'copilot', account: 'copilot-live', model: 'copilot-low' } }),
    });
    expect(contBad.status).toBe(422);
    expect((await contBad.json() as { error: { violations: { rule: string; reason: string }[] } }).error.violations[0]).toMatchObject({
      rule: 'RUNNER_UNKNOWN',
      reason: 'conformance_report_missing',
    });
  });

  it('rejects runs via dispatch loop when artifact is tampered or registration expires after queueing (MAC_ADMISSION_REGISTRY file)', async () => {
    await api.stopDispatchLoop();

    // Copy dist/ into an isolated directory so endpoint.ts resolves bridges inside tmpDist
    const tmpDist = join(root, 'dist');
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    symlinkSync(resolve('src'), join(root, 'src'));
    symlinkSync(resolve('docs'), join(root, 'docs'));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    const tmpAdmission = await import(pathToFileURL(join(tmpDist, 'core/admission.js')).href) as typeof import('../dist/core/admission.js');
    const tmpRuntimeMod = await import(pathToFileURL(join(tmpDist, 'core/runtime.js')).href) as typeof import('../dist/core/runtime.js');
    const tmpApiMod = await import(pathToFileURL(join(tmpDist, 'api/index.js')).href) as typeof import('../dist/api/index.js');

    const regFile = join(root, 'admissions.json');
    const customRec = tmpAdmission.admissionFromCertificationDoc('claude', {
      reportPath: resolve('docs/runner-certification.md'),
    });
    writeFileSync(regFile, JSON.stringify({ records: [customRec] }));

    const prevEnv = process.env.MAC_ADMISSION_REGISTRY;
    process.env.MAC_ADMISSION_REGISTRY = regFile;
    let fileRt: Runtime | null = null;
    let fileApi: ApiServer | null = null;
    try {
      const acctHome = join(root, 'acct-home');
      fileRt = new tmpRuntimeMod.Runtime({
        root: join(root, 'rt-file'),
        hostConfig: { claude: { accounts: { 'claude-live': acctHome } } },
        preserve: async () => ({ state: 'saved', kind: 'final', sha: git(repo, 'rev-parse', 'HEAD'), error: null }),
        timing: { exitMs: 120, graceMs: 60, killMs: 60 },
      });
      expect(fileRt.admissionEnforced).toBe(true);

      const policy = testPolicy();
      policy.classes.forEach(c => { c.tier.floor = 'low'; c.effort.floor = 'low'; });
      fileApi = tmpApiMod.createApiServer({
        runtime: fileRt,
        modelPolicy: policy,
        runners: buildRunnerCaps(['claude']),
        tokens: [{ token: 't2', token_id: 't2', principal: 'sup', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
        projects: [{
          id: 'p', name: 'P', default_branch: 'main', workspace_path: repo, max_level: 'L3', forbidden: [],
          limits: { concurrency: 2 }, defaults: { timeouts: { total_s: 60, idle_s: 30 }, reclaim_after_s: 3600 },
        }],
      });
      const fileUrl = (await fileApi.listen(0, '127.0.0.1')).url;

      const createRes = await fetch(`${fileUrl}/v0/tasks`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer t2',
          'Supervisor-Protocol': '0.3',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'file-adm-1',
        },
        body: JSON.stringify({
          project_id: 'p',
          title: 'Queued then tampered',
          goal: 'Dispatch loop must reject tampered artifact',
          level: 'L2',
          runs: [{
            role: 'dev', title: 'r1', runner: 'claude', account: 'claude-live',
            model: 'claude-low', reasoning_effort: 'low', task_class: 'mechanical',
            tier_rationale: 'probe', instructions: 'say ok',
          }],
        }),
      });
      expect(createRes.status).toBe(201);
      const runId = ((await createRes.json()) as { runs: { id: string }[] }).runs[0]!.id;

      // Tamper a loaded host dependency on disk before dispatch runs
      const logsPath = join(tmpDist, 'host/logs.js');
      writeFileSync(logsPath, `${readFileSync(logsPath, 'utf8')}\n// tampered\n`);
      await fileRt.dispatchOnce();

      await until(() => fileRt!.store.get(runId).state === 'failed', 5_000);
      const runRes = await fetch(`${fileUrl}/v0/runs/${runId}`, {
        headers: { Authorization: 'Bearer t2', 'Supervisor-Protocol': '0.3' },
      });
      const runBody = await runRes.json() as {
        state: string;
        segments: number;
        state_reason: { code: string; detail: { reason: string } };
      };
      expect(runBody.state).toBe('failed');
      expect(runBody.segments).toBe(0);
      expect(runBody.state_reason).toMatchObject({
        code: 'launch_failed',
        detail: { reason: 'runner_admission_hash_mismatch' },
      });
    } finally {
      if (prevEnv === undefined) delete process.env.MAC_ADMISSION_REGISTRY;
      else process.env.MAC_ADMISSION_REGISTRY = prevEnv;
      if (fileApi) await fileApi.close();
      if (fileRt) fileRt.close();
    }
  });

  it('rejects PATCH runner switch to unadmitted runner and enforces MAC_ENFORCE_ADMISSION=1 without fake fallback', async () => {
    await api.stopDispatchLoop();
    runtime.registerAdmissions(defaultCertifiedAdmissions({ runners: ['claude'] }));

    const createRes = await submitTask('claude');
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { runs: { id: string; version: number }[] };
    const run = created.runs[0]!;

    const patchRes = await fetch(`${url}/v0/runs/${run.id}`, {
      method: 'PATCH',
      headers: { ...headers(), 'If-Match': `"${run.version}"` },
      body: JSON.stringify({ runner: 'codex', account: 'codex-live', model: 'codex-low' }),
    });
    expect(patchRes.status).toBe(422);
    expect((await patchRes.json() as { error: { violations: { rule: string; reason: string }[] } }).error.violations[0]).toMatchObject({
      rule: 'RUNNER_UNKNOWN',
      reason: 'conformance_report_missing',
    });

    const prevEnforce = process.env.MAC_ENFORCE_ADMISSION;
    process.env.MAC_ENFORCE_ADMISSION = '1';
    const envRt = new Runtime({
      root: join(root, 'rt-env-enforce'),
      preserve: async () => ({ state: 'saved', kind: 'final', sha: null, error: null }),
    });
    try {
      expect(envRt.admissionEnforced).toBe(true);
      expect(() => envRt.create({ runner: 'fake', workspace: repo })).toThrow('runner_unadmitted');
    } finally {
      if (prevEnforce === undefined) delete process.env.MAC_ENFORCE_ADMISSION;
      else process.env.MAC_ENFORCE_ADMISSION = prevEnforce;
      envRt.close();
    }
  });

  async function verifyRejectionAcross11Entrypoints(params: {
    caseRoot: string;
    ws: string;
    home: string;
    tmpDist: string;
    keyPrefix: string;
    expectedReason: string;
    expectedCodeRe: RegExp;
    baseRec: import('../../dist/core/admission.js').AdmissionRecord;
    invalidateCore: (r: Runtime) => void;
    beforeSeedApi?: () => void;
    invalidateApi: (r: Runtime) => void;
  }): Promise<void> {
    const {
      caseRoot, ws, home, tmpDist, keyPrefix, expectedReason, expectedCodeRe,
      baseRec, invalidateCore, beforeSeedApi, invalidateApi,
    } = params;
    const stub = join(caseRoot, 'native');
    writeFileSync(stub, '#!/bin/sh\nif [ "$1" = --version ]; then echo 2.1.310; exit 0; fi\necho \'{"type":"result"}\'\n', { mode: 0o755 });
    const hostConfig = { claude: { nativeBin: stub, accounts: { 'claude-live': home } } };
    const preserve = async () => ({ state: 'saved' as const, kind: 'final' as const, sha: git(ws, 'rev-parse', 'HEAD'), error: null });

    const tmpRtMod = await import(pathToFileURL(join(tmpDist, 'core/runtime.js')).href) as typeof import('../../dist/core/runtime.js');
    const tmpApiMod = await import(pathToFileURL(join(tmpDist, 'api/index.js')).href) as typeof import('../../dist/api/index.js');

    const policy = testPolicy();
    policy.classes.forEach(c => {
      c.tier.floor = 'low';
      c.effort.floor = 'low';
    });

    let coreRt: Runtime | null = null;
    let apiRt: Runtime | null = null;
    let caseApi: ApiServer | null = null;
    try {
      const rtOpts = { runner: 'claude', account: 'claude-live', model: 'claude-low', reasoningEffort: 'low', workspace: ws };
      coreRt = new tmpRtMod.Runtime({
        root: join(caseRoot, 'core'),
        preserve,
        enforceAdmission: true,
        runners: buildRunnerCaps(['claude']),
        hostConfig,
      });
      coreRt.registerAdmission(baseRec);
      const pending1 = coreRt.create(rtOpts);
      const pending2 = coreRt.create(rtOpts);
      invalidateCore(coreRt);

      // 1. Runtime.create & 2. Runtime.start
      expect(() => coreRt!.create(rtOpts)).toThrow(expectedCodeRe);
      expect(() => coreRt!.start(pending1.id)).toThrow(expectedCodeRe);

      // Cancel pending1 in store so dispatchOnce targets pending2 cleanly
      coreRt.store.transaction(() => {
        const r = coreRt!.store.get(pending1.id);
        r.state = 'cancelled';
        coreRt!.store.put(r);
      });

      // 3. Runtime.dispatchOnce
      await coreRt.dispatchOnce();
      const dispatched = coreRt.store.get(pending2.id);
      expect(dispatched.state).toBe('failed');
      expect(dispatched.segment).toBe(0);
      expect(dispatched.reasonDetail?.reason).toMatch(expectedCodeRe);

      beforeSeedApi?.();
      apiRt = new tmpRtMod.Runtime({
        root: join(caseRoot, 'api'),
        preserve,
        enforceAdmission: true,
        hostConfig,
      });
      apiRt.registerAdmission(baseRec);
      caseApi = tmpApiMod.createApiServer({
        runtime: apiRt,
        modelPolicy: policy,
        runners: buildRunnerCaps(['claude']),
        enforceAdmission: true,
        tokens: [{ token: 'p', token_id: 'p', principal: 'sup', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
        projects: [{
          id: 'p', name: 'P', default_branch: 'main', workspace_path: ws, max_level: 'L3', forbidden: [],
          limits: { concurrency: 4 }, defaults: { timeouts: { total_s: 60, idle_s: 30 }, reclaim_after_s: 3600 },
        }],
      });
      const { url: caseUrl } = await caseApi.listen(0, '127.0.0.1');
      await caseApi.stopDispatchLoop();

      let seq = 0;
      const req = async (path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) => {
        const res = await fetch(`${caseUrl}/v0/${path}`, {
          method,
          headers: {
            Authorization: 'Bearer p',
            'Supervisor-Protocol': '0.3',
            'Content-Type': 'application/json',
            'Idempotency-Key': `${keyPrefix}-${++seq}`,
            ...extra,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      };

      const spec = {
        role: 'dev', title: 'run', runner: 'claude', account: 'claude-live',
        model: 'claude-low', reasoning_effort: 'low', task_class: 'mechanical',
        tier_rationale: 'probe', instructions: 'ok',
      };
      const seed = await req('tasks', 'POST', {
        project_id: 'p', title: 'probe', goal: 'probe', level: 'L2',
        runs: [spec, { ...spec, title: 'for-continue' }, { ...spec, title: 'for-dispatch' }],
      });
      expect(seed.status).toBe(201);
      const seedBody = seed.body as { task: { id: string }; runs: { id: string; version: number }[] };
      const [patchRun, continueRun, dispatchRun] = seedBody.runs;
      apiRt.store.transaction(() => {
        const r = apiRt!.store.get(continueRun!.id);
        r.state = 'failed';
        r.reason = 'runner_internal';
        r.workspaceHead = git(ws, 'rev-parse', 'HEAD');
        apiRt!.store.put(r);
      });

      invalidateApi(apiRt);

      // 4. HTTP.capabilities
      const capRes = await req('capabilities');
      expect(capRes.status).toBe(200);
      expect(capRes.body.runners).toEqual([]);
      expect((capRes.body.unadmitted as { runner: string; reason: string }[])[0]).toMatchObject({
        runner: 'claude',
        reason: expectedReason,
      });

      // 5. HTTP.validate
      const valRes = await req('runs/validate', 'POST', { project_id: 'p', level: 'L2', runs: [spec] });
      expect(valRes.status).toBe(200);
      expect(valRes.body.ok).toBe(false);
      expect((valRes.body.violations as { reason: string }[])[0]?.reason).toBe(expectedReason);

      // 6. HTTP.tasks, 7. HTTP.append, 8. HTTP.continue, 9. HTTP.PATCH
      for (const [path, method, body, extra] of [
        ['tasks', 'POST', { project_id: 'p', title: 'probe', goal: 'probe', level: 'L2', runs: [spec] }, {}],
        [`tasks/${seedBody.task.id}/runs`, 'POST', { runs: [spec] }, {}],
        [`runs/${continueRun!.id}/continue`, 'POST', { mode: 'rework', overrides: { model: 'claude-low' } }, {}],
        [`runs/${patchRun!.id}`, 'PATCH', { model: 'claude-mid' }, { 'If-Match': `"${patchRun!.version}"` }],
      ] as const) {
        const res = await req(path, method, body, extra);
        expect(res.status).toBe(422);
        const err = res.body.error as { violations: { reason: string }[] };
        expect(err.violations[0]?.reason).toBe(expectedReason);
      }

      // 10. HTTP.batch
      const batchRes = await req('runs/batch-adjust', 'POST', {
        filter: { task_id: seedBody.task.id },
        adjust: { tier_delta: 1 },
        tier_rationale: 'probe',
        dry_run: false,
      });
      expect(batchRes.status).toBe(200);
      const batchResults = batchRes.body.results as { reason: string; violations?: { reason: string }[] }[];
      expect(batchResults.some(r => r.reason === 'validation_failed' && r.violations?.[0]?.reason === expectedReason)).toBe(true);

      // 11. HTTP.dispatchLoop (dispatchOnce on the seeded run)
      await apiRt.dispatchOnce();
      const apiDispatched = apiRt.store.get(dispatchRun!.id);
      expect(apiDispatched.state).toBe('failed');
      expect(apiDispatched.segment).toBe(0);
      expect(apiDispatched.reasonDetail?.reason).toMatch(expectedCodeRe);
    } finally {
      if (caseApi) await caseApi.close();
      apiRt?.close();
      coreRt?.close();
    }
  }

  function setupIsolatedCase(prefix: string) {
    const caseRoot = join(root, prefix);
    const ws = join(caseRoot, 'repo');
    const home = join(caseRoot, 'home');
    const tmpDist = join(caseRoot, 'dist');
    mkdirSync(ws, { recursive: true });
    mkdirSync(home, { recursive: true });

    git(ws, 'init', '-q', '-b', 'main');
    git(ws, 'config', 'user.email', 'probe@example.invalid');
    git(ws, 'config', 'user.name', 'Probe');
    writeFileSync(join(ws, 'README.md'), 'x\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '-q', '-m', 'init');

    cpSync(resolve('dist'), tmpDist, { recursive: true });
    symlinkSync(resolve('src'), join(caseRoot, 'src'));
    symlinkSync(resolve('docs'), join(caseRoot, 'docs'));
    writeFileSync(join(caseRoot, 'package.json'), '{"type":"module"}');
    return { caseRoot, ws, home, tmpDist };
  }

  it.each([
    { kind: 'missing', expectedReason: 'conformance_report_missing', expectedCodeRe: /runner_unadmitted/ },
    { kind: 'forged', expectedReason: 'artifact_changed', expectedCodeRe: /runner_admission_hash_mismatch/ },
    { kind: 'expired', expectedReason: 'admission_expired', expectedCodeRe: /runner_admission_expired/ },
    { kind: 'tampered', expectedReason: 'artifact_changed', expectedCodeRe: /runner_admission_hash_mismatch/ },
    { kind: 'report-no-path', expectedReason: 'conformance_report_missing', expectedCodeRe: /runner_unadmitted/ },
    { kind: 'report-failed', expectedReason: 'report_failed', expectedCodeRe: /runner_admission_report_failed/ },
    { kind: 'report-wrong-subject', expectedReason: 'report_identity_mismatch', expectedCodeRe: /runner_admission_identity_mismatch/ },
    { kind: 'artifact-unrelated', expectedReason: 'artifact_boundary_invalid', expectedCodeRe: /runner_admission_hash_mismatch/ },
  ] as const)('rejects $kind across all 11 Runtime and HTTP entrypoints (matrix + bypass probes)', async ({ kind, expectedReason, expectedCodeRe }) => {
    const { caseRoot, ws, home, tmpDist } = setupIsolatedCase(`matrix-${kind}`);
    const unrelatedDir = join(caseRoot, 'unrelated');
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(unrelatedDir, 'README'), 'not an executable bridge\n');

    const tmpAdm = await import(pathToFileURL(join(tmpDist, 'core/admission.js')).href) as typeof import('../../dist/core/admission.js');
    const validArtifactSha = tmpAdm.computeBridgeArtifactSha256('claude');
    const validReportObj = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: validArtifactSha },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    const validReportPath = join(caseRoot, 'valid-report.json');
    writeFileSync(validReportPath, JSON.stringify(validReportObj));
    const baseRec = tmpAdm.admissionFromConformanceReport(validReportObj, { reportPath: validReportPath });

    const invalidate = (r: Runtime) => {
      if (kind === 'missing') {
        r.removeAdmission('claude');
      } else if (kind === 'forged') {
        r.registerAdmission({ ...baseRec, artifact_sha256: 'f'.repeat(64) });
      } else if (kind === 'expired') {
        r.registerAdmission({ ...baseRec, expires_at: '2000-01-01T00:00:00.000Z' });
      } else if (kind === 'tampered') {
        r.registerAdmission(baseRec);
        const typesFile = join(tmpDist, 'core/types.js');
        writeFileSync(typesFile, `${readFileSync(typesFile, 'utf8')}\n// matrix tamper\n`);
      } else if (kind === 'report-no-path') {
        r.registerAdmission({ ...baseRec, report_path: null, report_sha256: 'e'.repeat(64) });
      } else if (kind === 'report-failed') {
        const failPath = join(caseRoot, 'failed-report.json');
        writeFileSync(failPath, JSON.stringify({ ...validReportObj, result: 'fail' }));
        r.registerAdmission({ ...baseRec, report_path: failPath, report_sha256: tmpAdm.sha256File(failPath) });
      } else if (kind === 'report-wrong-subject') {
        const wrongPath = join(caseRoot, 'wrong-subject.json');
        writeFileSync(wrongPath, JSON.stringify({
          ...validReportObj,
          subject: { ...validReportObj.subject, runner_id: 'other' },
        }));
        r.registerAdmission({ ...baseRec, report_path: wrongPath, report_sha256: tmpAdm.sha256File(wrongPath) });
      } else if (kind === 'artifact-unrelated') {
        r.registerAdmission({ ...baseRec, artifact_path: unrelatedDir });
      }
    };

    await verifyRejectionAcross11Entrypoints({
      caseRoot,
      ws,
      home,
      tmpDist,
      keyPrefix: `m-${kind}`,
      expectedReason,
      expectedCodeRe,
      baseRec,
      invalidateCore: invalidate,
      beforeSeedApi: kind === 'tampered'
        ? () => cpSync(resolve('dist/core/types.js'), join(tmpDist, 'core/types.js'))
        : undefined,
      invalidateApi: invalidate,
    });
  });

  it.each([
    {
      kind: 'closure-literal-control',
      prefix: "await import('./closure-extra.js');\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-import-options',
      prefix: "await import('./closure-extra.js', {});\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-template-expr',
      prefix: "const _probe = `${await import('./closure-extra.js')}`;\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-computed-spec',
      prefix: "await import('./closure-' + 'extra.js');\n",
      computedUnresolvable: true,
      expectedReason: 'artifact_boundary_invalid',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-newline-block-literal',
      prefix: "await import('./closure-extra.js', {})\n{}\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-newline-block-computed',
      prefix: "const p = './closure-extra.js';\nawait import(p)\n{}\n",
      computedUnresolvable: true,
      expectedReason: 'artifact_boundary_invalid',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-brace-div-literal',
      prefix: "const q = {} / (await import('./closure-extra.js'), 1) / 2;\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-brace-div-computed',
      prefix: "const p = './closure-extra.js';\nconst q = {} / (await import(p), 1) / 2;\n",
      computedUnresolvable: true,
      expectedReason: 'artifact_boundary_invalid',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-template-obj-div-literal',
      prefix: "const t = `${ {} / (await import('./closure-extra.js'), 1) / 2 }`;\n",
      computedUnresolvable: false,
      expectedReason: 'artifact_changed',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
    {
      kind: 'closure-template-obj-div-computed',
      prefix: "const p = './closure-extra.js';\nconst t = `${ {} / (await import(p), 1) / 2 }`;\n",
      computedUnresolvable: true,
      expectedReason: 'artifact_boundary_invalid',
      expectedCodeRe: /runner_admission_hash_mismatch/,
    },
  ] as const)('rejects $kind across Runtime and HTTP entrypoints when dynamically imported module changes or cannot be resolved', async ({ kind, prefix, computedUnresolvable, expectedReason, expectedCodeRe }) => {
    const { caseRoot, ws, home, tmpDist } = setupIsolatedCase(`dyn-${kind}`);
    const extraPath = join(tmpDist, 'runners/closure-extra.js');
    const bridgePath = join(tmpDist, 'runners/claude.js');
    writeFileSync(extraPath, 'export const version = 1;\n');
    const originalBridge = readFileSync(bridgePath, 'utf8');

    const tmpAdm = await import(pathToFileURL(join(tmpDist, 'core/admission.js')).href) as typeof import('../../dist/core/admission.js');
    if (computedUnresolvable) {
      writeFileSync(bridgePath, `${prefix}${originalBridge}`);
      expect(() => tmpAdm.computeBridgeArtifactSha256('claude')).toThrow('artifact_boundary_invalid');
      writeFileSync(bridgePath, originalBridge);
    } else {
      writeFileSync(bridgePath, `${prefix}${originalBridge}`);
    }

    const artifactShaBefore = tmpAdm.computeBridgeArtifactSha256('claude');
    const validReportObj = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: artifactShaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    const reportPath = join(caseRoot, 'report.json');
    writeFileSync(reportPath, JSON.stringify(validReportObj));
    const baseRec = tmpAdm.admissionFromConformanceReport(validReportObj, { reportPath });

    const mutateAfterAdmission = () => {
      if (computedUnresolvable) {
        writeFileSync(bridgePath, `${prefix}${originalBridge}`);
      } else {
        writeFileSync(extraPath, 'export const version = 2;\n');
        expect(tmpAdm.computeBridgeArtifactSha256('claude')).not.toBe(artifactShaBefore);
      }
    };

    await verifyRejectionAcross11Entrypoints({
      caseRoot,
      ws,
      home,
      tmpDist,
      keyPrefix: `dyn-${kind}`,
      expectedReason,
      expectedCodeRe,
      baseRec,
      invalidateCore: () => mutateAfterAdmission(),
      beforeSeedApi: () => {
        if (computedUnresolvable) writeFileSync(bridgePath, originalBridge);
        else writeFileSync(extraPath, 'export const version = 1;\n');
      },
      invalidateApi: () => mutateAfterAdmission(),
    });
  });
});
