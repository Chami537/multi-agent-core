import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, defaultFakeCapabilities, type ApiServer, type RunnerCapability } from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { prompt, until } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('Catalog-driven native effort resolution and validation', () => {
  let root: string;
  let repo: string;
  let rt: Runtime;
  let api: ApiServer | null = null;
  let url = '';
  let key = 0;

  const headers = () => ({
    Authorization: 'Bearer test',
    'Supervisor-Protocol': '0.3',
    'Content-Type': 'application/json',
    'Idempotency-Key': `ne-${++key}`,
  });

  const scenario = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
    schema: 'mac.fake-scenario/0.2',
    steps,
    ...extra,
  });

  const startServer = async (runners: RunnerCapability[]) => {
    const policy = testPolicy();
    policy.classes.forEach(c => {
      c.tier.floor = 'low';
      c.tier.ceiling = 'high';
      c.effort.floor = 'low';
      c.effort.ceiling = 'high';
    });
    api = createApiServer({
      runtime: rt,
      modelPolicy: policy,
      runners,
      tokens: [{ token: 'test', token_id: 'test', principal: 'test', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
      projects: [{
        id: 'p',
        name: 'p',
        default_branch: 'main',
        workspace_path: repo,
        max_level: 'L3',
        forbidden: [],
        limits: { concurrency: 4 },
        defaults: { timeouts: { total_s: 120, idle_s: 60 }, reclaim_after_s: 3600 },
      }],
    });
    url = (await api.listen(0, '127.0.0.1')).url;
  };

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${url}${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };

  const get = async (path: string) => {
    const res = await fetch(`${url}${path}`, { headers: headers() });
    return { status: res.status, body: await res.json() as any };
  };

  const patchRun = async (id: string, body: unknown) => {
    const current = (await get(`/v0/runs/${id}`)).body;
    const res = await fetch(`${url}/v0/runs/${id}`, {
      method: 'PATCH',
      headers: { ...headers(), 'If-Match': `"${current.version}"` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };

  const settled = async (id: string) => {
    await until(async () => {
      await rt.tick();
      return ['done', 'failed', 'paused', 'interrupted'].includes(rt.store.get(id).state);
    }, 8000);
    return (await get(`/v0/runs/${id}`)).body;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mac-native-effort-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'base'), 'base');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'base'], { stdio: 'ignore' });
    rt = new Runtime({
      root: join(root, 'rt'),
      globalLimit: 4,
      // Catalog shapes of other runners, executed by the fake bridge: declared, never a silent fallback.
      hostConfig: { codex: { bridge: 'fake' }, alt: { bridge: 'fake' } },
      preserve: async (run, kind) => {
        try {
          execFileSync('git', ['-C', run.workspace, 'add', '.']);
          execFileSync('git', ['-C', run.workspace, 'commit', '--allow-empty', '-m', `${kind} ${run.id}`], { stdio: 'ignore', timeout: 5000 });
          const sha = execFileSync('git', ['-C', run.workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
          return { state: 'saved', kind, sha, error: null };
        } catch (e) {
          return { state: 'failed', kind, sha: null, error: String(e) };
        }
      },
      timing: { exitMs: 300, graceMs: 100, killMs: 100 },
    });
  });

  afterEach(async () => {
    for (const r of rt.store.list()) rt.host.signal(r.runDir, r.segment, 'SIGKILL');
    await api?.close();
    api = null;
    rt.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('bridge-style {effort, native} catalog preserves full-word native in run.start, capabilities view, validation, and ledger', async () => {
    const bridgeRunner = structuredClone(defaultFakeCapabilities()[0]!);
    bridgeRunner.id = 'codex';
    bridgeRunner.accounts[0]!.id = 'codex-a';
    bridgeRunner.accounts[0]!.models = [{
      id: 'gpt-5.3-codex',
      tier: 'high',
      tier_source: 'runner_default',
      preferred_for_tier: true,
      aliases: [],
      efforts: [
        { effort: 'default', native: null },
        { effort: 'low', native: 'low' },
        { effort: 'medium', native: 'medium' },
        { effort: 'high', native: 'high' },
        { effort: 'xhigh', native: 'xhigh' },
      ],
      default_effort: 'medium',
      availability: 'assumed',
      verified_at: null,
    }];
    await startServer([bridgeRunner]);

    // GET /v0/capabilities keeps Supervisor Protocol §6.2 string enum[] shape
    const cap = await get('/v0/capabilities');
    expect(cap.status).toBe(200);
    expect(cap.body.runners[0].accounts[0].models[0].efforts).toEqual(['default', 'low', 'medium', 'high', 'xhigh']);

    // Unsupported effort rejects cleanly without stringifying objects to [object Object]
    const badSpec = {
      role: 'dev',
      title: 'bad effort',
      instructions: prompt(scenario([{ op: 'complete' }])),
      runner: 'codex',
      account: 'codex-a',
      model: 'gpt-5.3-codex',
      reasoning_effort: 'minimal',
      task_class: 'complex',
      tier_rationale: 'test',
    };
    const badValidate = await post('/v0/runs/validate', { project_id: 'p', level: 'L2', runs: [badSpec] });
    expect(badValidate.status).toBe(200);
    expect(badValidate.body.ok).toBe(false);
    expect(badValidate.body.violations[0]).toMatchObject({ rule: 'EFFORT_UNSUPPORTED', path: 'runs[0].reasoning_effort' });
    expect(badValidate.body.violations[0].message).toContain('default, low, medium, high, xhigh');
    expect(badValidate.body.violations[0].message).not.toContain('[object Object]');

    const badCreate = await post('/v0/tasks', { project_id: 'p', title: 't', goal: 'g', level: 'L2', runs: [badSpec] });
    expect(badCreate.status).toBe(422);
    expect(badCreate.body.error.violations[0].rule).toBe('EFFORT_UNSUPPORTED');
    expect(badCreate.body.error.violations[0].message).not.toContain('[object Object]');

    // Supported effort passes validate + POST /v0/tasks and dispatches exact catalog native ('low')
    const okSpec = {
      ...badSpec,
      title: 'bridge effort',
      reasoning_effort: 'low',
      instructions: prompt(scenario([{ op: 'complete' }], { effort_effective: null, effort_effective_native: 'low' })),
    };
    const okValidate = await post('/v0/runs/validate', { project_id: 'p', level: 'L2', runs: [okSpec] });
    expect(okValidate.status).toBe(200);
    expect(okValidate.body.ok).toBe(true);

    const created = await post('/v0/tasks', { project_id: 'p', title: 't', goal: 'g', level: 'L2', runs: [okSpec] });
    expect(created.status).toBe(201);
    const runId = created.body.runs[0].id as string;
    const taskId = created.body.task.id as string;
    expect(created.body.runs[0].reasoning_effort).toMatchObject({ requested: 'low', resolved_native: null, effective: null });

    const launchSpy = vi.spyOn(rt.host, 'launch');
    rt.start(runId);
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy.mock.calls[0]![0].start.reasoning_effort).toEqual({ effort: 'low', native: 'low' });

    const capsFile = join(rt.store.get(runId).runDir, 'caps-1.json');
    expect(existsSync(capsFile)).toBe(true);
    expect(JSON.parse(readFileSync(capsFile, 'utf8')).models[0].efforts).toEqual([
      { effort: 'default', native: null },
      { effort: 'low', native: 'low' },
      { effort: 'medium', native: 'medium' },
      { effort: 'high', native: 'high' },
      { effort: 'xhigh', native: 'xhigh' },
    ]);

    const running = (await get(`/v0/runs/${runId}`)).body;
    expect(running.reasoning_effort).toMatchObject({ requested: 'low', resolved_native: 'low', effective: null });

    const done = await settled(runId);
    expect(done.state).toBe('done');
    expect(done.reasoning_effort).toEqual({
      requested: 'low',
      resolved_native: 'low',
      effective: 'low',
      effective_native: 'low',
      effective_source: 'runner_reported',
      mismatch: false,
    });
    expect(done.model_policy.requested.placements[0].reasoning_effort).toBe('low');
    expect(done.model_policy.policy_decision.placements[0].reasoning_effort).toBe('low');
    expect(done.model_policy.effective.reasoning_effort).toMatchObject({
      effective: 'low',
      effective_native: 'low',
      source: 'runner_reported',
      check: 'consistent',
    });

    const journal = await get(`/v0/tasks/${taskId}/journal`);
    expect(journal.status).toBe(200);
    const effEntry = journal.body.items.find((j: any) => j.kind === 'model_policy' && j.data.stage === 'effective');
    expect(effEntry.data.effective.reasoning_effort).toMatchObject({
      effective: 'low',
      effective_native: 'low',
      source: 'runner_reported',
      check: 'consistent',
    });
  });

  it('catalog without native mapping sends null in run.start and records resolved_native=null', async () => {
    const runners = defaultFakeCapabilities();
    runners[0]!.accounts[0]!.models[0]!.efforts = [
      { effort: 'default', native: null },
      { effort: 'low', native: null },
      { effort: 'high', native: null },
    ];
    runners[0]!.accounts[0]!.models.push({
      ...structuredClone(runners[0]!.accounts[0]!.models[0]!),
      id: 'string-only-model',
      tier: 'mid',
      efforts: ['default', 'low', 'medium'],
    });
    await startServer(runners);

    for (const [model, effort] of [['fake-high', 'low'], ['string-only-model', 'low']] as const) {
      const created = await post('/v0/tasks', {
        project_id: 'p',
        title: `null native ${model}`,
        goal: 'g',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'r',
          instructions: prompt(scenario([{ op: 'complete' }], { effort_effective: effort, effort_effective_native: 'low' })),
          runner: 'fake',
          model,
          reasoning_effort: effort,
          task_class: 'complex',
          tier_rationale: 'test',
        }],
      });
      expect(created.status).toBe(201);
      const runId = created.body.runs[0].id as string;

      const launchSpy = vi.spyOn(rt.host, 'launch');
      rt.start(runId);
      expect(launchSpy.mock.calls[0]![0].start.reasoning_effort).toEqual({ effort: 'low', native: null });
      launchSpy.mockRestore();

      const done = await settled(runId);
      expect(done.state).toBe('done');
      expect(done.reasoning_effort).toMatchObject({
        requested: 'low',
        resolved_native: null,
        effective: 'low',
        effective_native: 'low',
        effective_source: 'runner_reported',
        mismatch: false,
      });
    }
  });

  it('defaultFakeCapabilities preserves fake runner abbreviation mapping (low->l, medium->m, high->h, default->null)', async () => {
    await startServer(defaultFakeCapabilities());

    const cap = await get('/v0/capabilities');
    expect(cap.body.runners[0].accounts[0].models[0].efforts).toEqual(['default', 'low', 'medium', 'high']);

    const launchSpy = vi.spyOn(rt.host, 'launch');
    for (const [effort, expectedNative, extra] of [
      ['low', 'l', {}],
      ['medium', 'm', {}],
      ['high', 'h', {}],
      ['default', null, { policy_override: { bounds: ['uncontrolled_effort'], override_reason: 'default check' } }],
    ] as const) {
      // Re-use a single-effort uncontrolled test only for default when efforts=['default']; here test controlled efforts
      if (effort === 'default') continue;
      const created = await post('/v0/tasks', {
        project_id: 'p',
        title: `fake ${effort}`,
        goal: 'g',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'r',
          instructions: prompt(scenario([{ op: 'complete' }], { effort_effective: null, effort_effective_native: expectedNative })),
          runner: 'fake',
          model: '@high',
          reasoning_effort: effort,
          task_class: 'complex',
          tier_rationale: 'test',
          ...extra,
        }],
      });
      expect(created.status).toBe(201);
      const runId = created.body.runs[0].id as string;
      rt.start(runId);
      expect(launchSpy.mock.calls.at(-1)![0].start.reasoning_effort).toEqual({ effort, native: expectedNative });
      const done = await settled(runId);
      expect(done.state).toBe('done');
      expect(done.reasoning_effort).toMatchObject({
        requested: effort,
        resolved_native: expectedNative,
        effective: effort,
        effective_native: expectedNative,
        mismatch: false,
      });
    }

    // Also verify default effort on an uncontrolled fake model sends native: null
    const runners2 = defaultFakeCapabilities();
    runners2[0]!.accounts[0]!.models[0]!.efforts = [{ effort: 'default', native: null }];
    await api!.close();
    await startServer(runners2);
    const createdDefault = await post('/v0/tasks', {
      project_id: 'p',
      title: 'fake default',
      goal: 'g',
      level: 'L2',
      runs: [{
        role: 'dev',
        title: 'r',
        instructions: prompt(scenario([{ op: 'complete' }])),
        runner: 'fake',
        model: '@high',
        reasoning_effort: 'default',
        task_class: 'complex',
        tier_rationale: 'test',
        policy_override: { bounds: ['uncontrolled_effort'], override_reason: 'uncontrolled' },
      }],
    });
    expect(createdDefault.status).toBe(201);
    const defaultRunId = createdDefault.body.runs[0].id as string;
    rt.start(defaultRunId);
    expect(launchSpy.mock.calls.at(-1)![0].start.reasoning_effort).toEqual({ effort: 'default', native: null });
    const doneDefault = await settled(defaultRunId);
    expect(doneDefault.reasoning_effort.resolved_native).toBeNull();
  });

  it('fallback dispatch, PATCH, and batch-adjust honor per-catalog {effort, native} pairs', async () => {
    const runners = defaultFakeCapabilities();
    const alternate = structuredClone(runners[0]!);
    alternate.id = 'alt';
    alternate.accounts[0]!.id = 'alt-a';
    alternate.accounts[0]!.models[0]!.efforts = [
      { effort: 'default', native: null },
      { effort: 'low', native: 'alt-low' },
      { effort: 'medium', native: 'alt-medium' },
      { effort: 'high', native: 'alt-high' },
    ];
    runners.push(alternate);
    await startServer(runners);

    // Fallback dispatch picks alt's native effort
    const fbCreated = await post('/v0/tasks', {
      project_id: 'p',
      title: 'fallback',
      goal: 'g',
      level: 'L2',
      runs: [{
        role: 'dev',
        title: 'r',
        instructions: prompt(scenario([{ op: 'complete' }], { effort_effective: null, effort_effective_native: 'alt-low' })),
        runner: 'fake',
        account: 'fake',
        model: '@high',
        reasoning_effort: 'low',
        task_class: 'complex',
        tier_rationale: 'test',
        fallbacks: [{ runner: 'alt', account: 'alt-a', model: 'fake-high', reasoning_effort: 'low', degrade: [] }],
      }],
    });
    expect(fbCreated.status).toBe(201);
    const fbId = fbCreated.body.runs[0].id as string;
    runners[0]!.accounts[0]!.status = 'cooldown';
    const launchSpy = vi.spyOn(rt.host, 'launch');
    rt.start(fbId);
    expect(launchSpy.mock.calls[0]![0].start.reasoning_effort).toEqual({ effort: 'low', native: 'alt-low' });
    const fbDone = await settled(fbId);
    expect(fbDone.state).toBe('done');
    expect(fbDone.reasoning_effort).toMatchObject({ requested: 'low', resolved_native: 'alt-low', effective: 'low', effective_native: 'alt-low' });

    // PATCH + batch-adjust on alt runner
    const patchCreated = await post('/v0/tasks', {
      project_id: 'p',
      title: 'patch+batch',
      goal: 'g',
      level: 'L2',
      runs: [{
        role: 'dev',
        title: 'r',
        instructions: prompt(scenario([{ op: 'complete' }], { effort_effective: null, effort_effective_native: 'alt-medium' })),
        runner: 'alt',
        account: 'alt-a',
        model: 'fake-high',
        reasoning_effort: 'high',
        task_class: 'complex',
        tier_rationale: 'test',
      }],
    });
    expect(patchCreated.status).toBe(201);
    const patchId = patchCreated.body.runs[0].id as string;
    const patched = await patchRun(patchId, { reasoning_effort: 'low' });
    expect(patched.status).toBe(200);
    const adjusted = await post('/v0/runs/batch-adjust', {
      filter: { task_id: patchCreated.body.task.id },
      adjust: { effort_delta: 1 },
      tier_rationale: 'step up',
      dry_run: false,
    });
    expect(adjusted.status).toBe(200);
    expect(adjusted.body.results[0]).toMatchObject({ run_id: patchId, outcome: 'adjusted', from: { reasoning_effort: 'low' }, to: { reasoning_effort: 'medium' } });

    rt.start(patchId);
    expect(launchSpy.mock.calls.at(-1)![0].start.reasoning_effort).toEqual({ effort: 'medium', native: 'alt-medium' });
    const patchDone = await settled(patchId);
    expect(patchDone.state).toBe('done');
    expect(patchDone.reasoning_effort).toMatchObject({ requested: 'medium', resolved_native: 'alt-medium', effective: 'medium', effective_native: 'alt-medium' });
  });
});
