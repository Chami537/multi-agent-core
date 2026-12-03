import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer, defaultFakeCapabilities, type ApiServer } from '../../dist/api/index.js';
import { Runtime } from '../../dist/core/runtime.js';
import { prompt, until } from '../helpers/runtime.js';
import { testPolicy } from '../helpers/model-policy.js';

describe('API integrated dispatch loop', () => {
  let root: string;
  let repo: string;
  let runtime: Runtime;
  let api: ApiServer;
  let url: string;
  let caps: ReturnType<typeof defaultFakeCapabilities>;
  let key = 0;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5_000 }).trim();

  const headers = () => ({
    Authorization: 'Bearer test',
    'Supervisor-Protocol': '0.3',
    'Content-Type': 'application/json',
    'Idempotency-Key': `k-${++key}`,
  });

  const getRun = async (id: string) =>
    (await fetch(`${url}/v0/runs/${id}`, { headers: headers() })).json() as Promise<any>;

  const getResult = async (id: string) =>
    (await fetch(`${url}/v0/runs/${id}/result`, { headers: headers() })).json() as Promise<any>;

  const gitPreserver = async (run: Readonly<{ id: string; workspace: string }>, kind: 'wip' | 'final') => {
    try {
      git(run.workspace, 'add', '-A');
      if (git(run.workspace, 'status', '--porcelain')) {
        git(run.workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', `${kind}: ${run.id}`);
      }
      return { state: 'saved' as const, kind, sha: git(run.workspace, 'rev-parse', 'HEAD'), error: null };
    } catch (err) {
      return { state: 'failed' as const, kind, sha: null, error: String(err) };
    }
  };

  beforeEach(async () => {
    key = 0;
    root = mkdtempSync(join(tmpdir(), 'mac-api-loop-'));
    repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'README.md'), 'init\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');

    const claudeHome = join(root, 'claude-home');
    mkdirSync(claudeHome, { recursive: true });
    const claudeStub = join(root, 'claude-stub');
    writeFileSync(
      claudeStub,
      `#!/bin/sh
if [ "$1" = --version ]; then printf '2.1.310\\n'; exit 0; fi
printf 'ok\\n' > hello-claude.txt
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done","num_turns":1,"total_cost_usd":0.001,"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}'
`,
      { mode: 0o700 },
    );

    caps = defaultFakeCapabilities();
    const high = caps[0]!.accounts[0]!.models[0]!;
    caps[0]!.accounts[0]!.concurrency.limit = 1;
    caps[0]!.accounts[0]!.models.push(
      { ...structuredClone(high), id: 'fake-mid', tier: 'mid', preferred_for_tier: true },
      { ...structuredClone(high), id: 'fake-low', tier: 'low', preferred_for_tier: true },
    );

    const claudeCap = structuredClone(caps[0]!);
    claudeCap.id = 'claude';
    claudeCap.name = 'Claude Code';
    claudeCap.features.read_only.enforceable = false;
    claudeCap.features.model_reporting = 'per_event';
    claudeCap.features.effort_reporting = 'none';
    claudeCap.features.interaction = {
      modes: ['autonomous', 'interactive'],
      input: 'resume',
      holds_slot_while_waiting: false,
      mid_turn_input: false,
    };
    claudeCap.accounts[0]!.id = 'claude-a';
    claudeCap.accounts[0]!.concurrency.limit = 1;
    claudeCap.accounts[0]!.models = [
      {
        id: 'claude-haiku-5-5',
        tier: 'low',
        tier_source: 'runner_default',
        preferred_for_tier: true,
        aliases: [],
        efforts: [{ effort: 'default', native: null }, { effort: 'low', native: 'low' }],
        default_effort: 'default',
        availability: 'verified',
        verified_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'claude-sonnet-5-5',
        tier: 'mid',
        tier_source: 'runner_default',
        preferred_for_tier: true,
        aliases: [],
        efforts: [{ effort: 'default', native: null }, { effort: 'medium', native: 'medium' }],
        default_effort: 'default',
        availability: 'verified',
        verified_at: '2026-12-01T00:00:00.000Z',
      },
    ];
    caps.push(claudeCap);

    runtime = new Runtime({
      root: join(root, 'rt'),
      preserve: gitPreserver,
      hostConfig: {
        claude: { nativeBin: claudeStub, accounts: { 'claude-a': claudeHome } },
      },
      timing: { exitMs: 250, graceMs: 80, killMs: 80 },
    });

    const policy = testPolicy();
    policy.classes.forEach(c => {
      c.tier.floor = 'mid';
      c.effort.floor = 'low';
    });

    api = createApiServer({
      runtime,
      modelPolicy: policy,
      runners: caps,
      tokens: [{ token: 'test', token_id: 't1', principal: 'supervisor', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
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
    for (const r of runtime.store.list()) {
      if (r.segment && !['done', 'failed', 'cancelled', 'interrupted'].includes(r.state)) {
        runtime.host.signal(r.runDir, r.segment, 'SIGKILL');
      }
    }
    await api.close();
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('runs multiple queued runs across native & fake runners via API + A1 policy + per-account concurrency + worktree preservation', async () => {
    const scenario = (steps: unknown[]) => prompt({ schema: 'mac.fake-scenario/0.2', steps });

    const rTask = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: 'Multi-runner dispatch',
        goal: 'Run queued jobs automatically',
        level: 'L2',
        runs: [
          {
            ref: 'f1',
            role: 'dev',
            title: 'Fake 1',
            runner: 'fake',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            workspace: 'worktree',
            instructions: scenario([{ op: 'write_file', path: 'f1.txt', content: 'one\n' }, { op: 'sleep', ms: 120 }, { op: 'complete' }]),
          },
          {
            ref: 'f2',
            role: 'dev',
            title: 'Fake 2',
            runner: 'fake',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            workspace: 'worktree',
            instructions: scenario([{ op: 'write_file', path: 'f2.txt', content: 'two\n' }, { op: 'complete' }]),
          },
          {
            ref: 'c1',
            role: 'dev',
            title: 'Claude 1',
            runner: 'claude',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            workspace: 'worktree',
            instructions: 'say ok',
          },
          {
            ref: 'dep',
            role: 'dev',
            title: 'Dependent',
            runner: 'fake',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            depends_on: ['ref:f2'],
            workspace: 'worktree',
            instructions: scenario([{ op: 'write_file', path: 'dep.txt', content: 'dep\n' }, { op: 'complete' }]),
          },
        ],
      }),
    });
    expect(rTask.status).toBe(201);
    const created = (await rTask.json()) as { task: { id: string }; runs: { id: string; ref: string; state: string }[] };
    const byRef = Object.fromEntries(created.runs.map(r => [r.ref, r.id])) as Record<string, string>;
    expect(created.runs.find(r => r.ref === 'dep')!.state).toBe('blocked');

    let maxFakeConcurrent = 0;
    let observedBlockedWait = false;
    await until(() => {
      const fStates = [byRef.f1!, byRef.f2!, byRef.dep!].map(id => runtime.store.get(id).state);
      const fakeRunning = fStates.filter(s => s === 'running').length;
      if (fakeRunning > maxFakeConcurrent) maxFakeConcurrent = fakeRunning;
      if (runtime.store.get(byRef.dep!).state === 'blocked' && fakeRunning > 0) observedBlockedWait = true;
      return created.runs.every(r => runtime.store.get(r.id).state === 'done');
    }, 15_000);

    expect(maxFakeConcurrent).toBe(1);
    expect(observedBlockedWait).toBe(true);

    // Check A1 ledger (decision + effective) and preservation + worktree isolation
    const journals = await (await fetch(`${url}/v0/tasks/${created.task.id}/journal`, { headers: headers() })).json() as { items: any[] };
    const stages = journals.items.filter(j => j.kind === 'model_policy').map(j => `${j.data.run_id}:${j.data.stage}`);
    for (const id of Object.values(byRef)) {
      expect(stages).toContain(`${id}:decision`);
      expect(stages).toContain(`${id}:effective`);
      const res = await getResult(id);
      expect(res.preservation.state).toBe('ok');
      expect(res.head_sha).toMatch(/^[a-f0-9]{40}$/);
      expect(['exact', 'partial']).toContain(res.usage.completeness);
    }

    // Claude stub created hello-claude.txt inside isolated worktree branch, leaving repo main clean
    const c1Run = runtime.store.get(byRef.c1!);
    expect(readFileSync(join(c1Run.workspace, 'hello-claude.txt'), 'utf8')).toBe('ok\n');
    expect(existsSync(join(repo, 'hello-claude.txt'))).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'rev-parse', `mac/${byRef.c1!}`)).toBe((await getResult(byRef.c1!)).head_sha);
  });

  it('automatically resumes held runs when account recovers and handles cancel/breach via state machine', async () => {
    const scenario = (steps: unknown[], extra = {}) => prompt({ schema: 'mac.fake-scenario/0.2', steps, ...extra });

    // Submit while fake account is in cooldown -> starts as held
    caps[0]!.accounts[0]!.status = 'cooldown';
    const heldRes = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: 'Held recovery',
        goal: 'Recover from held when available',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'Held Run',
          runner: 'fake',
          model: '@mid',
          reasoning_effort: 'medium',
          task_class: 'standard',
          tier_rationale: 'test',
          instructions: scenario([{ op: 'complete' }]),
        }],
      }),
    });
    expect(heldRes.status).toBe(201);
    const heldId = ((await heldRes.json()) as { runs: { id: string; state: string }[] }).runs[0]!.id;
    expect((await getRun(heldId)).state).toBe('held');

    // Recover account -> dispatch loop moves held -> queued -> running -> done automatically
    caps[0]!.accounts[0]!.status = 'available';
    await until(() => runtime.store.get(heldId).state === 'done', 8_000);

    // Breach pauses -> continue(resume) -> loop runs continuation automatically
    const breachRes = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: 'Breach & Cancel',
        goal: 'Test guard pause and cancel',
        level: 'L2',
        runs: [
          {
            role: 'dev',
            title: 'Breach Run',
            runner: 'fake',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            instructions: scenario([{ op: 'complete', model_effective: 'fake-low' }], { model_effective: null }),
          },
          {
            role: 'dev',
            title: 'Cancel Run',
            runner: 'fake',
            model: '@mid',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'test',
            instructions: scenario([{ op: 'ignore_term' }]),
          },
        ],
      }),
    });
    expect(breachRes.status).toBe(201);
    const [breachId, cancelId] = ((await breachRes.json()) as { runs: { id: string }[] }).runs.map(r => r.id) as [string, string];

    await until(() => runtime.store.get(breachId).state === 'paused', 8_000);
    await until(() => runtime.store.get(cancelId).state === 'running', 8_000);

    const cancelResp = await fetch(`${url}/v0/runs/${cancelId}/cancel`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ reason: 'user_abort' }),
    });
    expect(cancelResp.status).toBe(202);
    await until(() => runtime.store.get(cancelId).state === 'cancelled', 8_000);
    expect((await getRun(cancelId)).state_reason.code).toBe('supervisor_cancel');

    // Resume the paused breach run via continue API -> dispatch loop runs successor to done
    const contResp = await fetch(`${url}/v0/runs/${breachId}/continue`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ mode: 'resume', overrides: { instructions_append: 'retry ok' } }),
    });
    expect(contResp.status).toBe(201);
    const contId = ((await contResp.json()) as { run: { id: string } }).run.id;
    // Note: breachId instructions still contain the fake scenario with fake-low unless overridden,
    // wait: breachId will pause again unless we check it enters running/paused automatically!
    await until(() => ['done', 'paused'].includes(runtime.store.get(contId).state), 8_000);
    expect(runtime.store.get(breachId).state).toBe('interrupted');
  });

  it('supports manual startDispatchLoop and stopDispatchLoop on ApiServer', async () => {
    await api.stopDispatchLoop();
    expect(runtime.dispatchLoopActive).toBe(false);

    const rRes = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: 'Manual toggle',
        goal: 'Toggle loop on ApiServer',
        level: 'L2',
        runs: [{
          role: 'dev',
          title: 'R1',
          runner: 'fake',
          model: '@mid',
          reasoning_effort: 'medium',
          task_class: 'standard',
          tier_rationale: 'test',
          instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'complete' }] }),
        }],
      }),
    });
    expect(rRes.status).toBe(201);
    const runId = ((await rRes.json()) as { runs: { id: string }[] }).runs[0]!.id;

    // While loop is stopped, run remains queued
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(runtime.store.get(runId).state).toBe('queued');

    api.startDispatchLoop(20);
    expect(runtime.dispatchLoopActive).toBe(true);
    await until(() => runtime.store.get(runId).state === 'done', 5_000);
    await api.stopDispatchLoop();
    expect(runtime.dispatchLoopActive).toBe(false);
  });

  it('honors explicit API globalLimit over Runtime globalLimit in built-in dispatch loop (P32-R01)', async () => {
    const localRoot = mkdtempSync(join(tmpdir(), 'mac-p32-r01-'));
    const localRepo = join(localRoot, 'repo');
    mkdirSync(localRepo, { recursive: true });
    git(localRepo, 'init', '-q', '-b', 'main');
    git(localRepo, 'config', 'user.email', 'test@example.invalid');
    git(localRepo, 'config', 'user.name', 'Test');
    writeFileSync(join(localRepo, 'README.md'), 'probe\n');
    git(localRepo, 'add', '.');
    git(localRepo, 'commit', '-q', '-m', 'base');

    const localCaps = defaultFakeCapabilities();
    localCaps[0]!.accounts[0]!.concurrency.limit = 4;

    const rt = new Runtime({
      root: join(localRoot, 'rt'),
      globalLimit: 4,
      runners: localCaps,
      preserve: gitPreserver,
      timing: { exitMs: 250, graceMs: 80, killMs: 80 },
    });

    const localApi = createApiServer({
      runtime: rt,
      runners: localCaps,
      globalLimit: 1,
      autoDispatch: true,
      dispatchPollMs: 15,
      modelPolicy: testPolicy(),
      tokens: [{ token: 'probe', token_id: 'probe', principal: 'probe', scopes: ['read', 'submit', 'control'], projects: ['p'] }],
      projects: [{
        id: 'p',
        name: 'P',
        default_branch: 'main',
        workspace_path: localRepo,
        max_level: 'L3',
        forbidden: [],
        limits: { concurrency: 4 },
        defaults: { timeouts: { total_s: 60, idle_s: 30 }, reclaim_after_s: 3600 },
      }],
    });

    try {
      const { url: localUrl } = await localApi.listen(0, '127.0.0.1');
      let seq = 0;
      const localHdrs = () => ({
        Authorization: 'Bearer probe',
        'Supervisor-Protocol': '0.3',
        'Content-Type': 'application/json',
        'Idempotency-Key': `p32-r01-${++seq}`,
      });
      const res = await fetch(`${localUrl}/v0/tasks`, {
        method: 'POST',
        headers: localHdrs(),
        body: JSON.stringify({
          project_id: 'p',
          title: 'Global limit precedence',
          goal: 'API globalLimit=1 must cap Runtime globalLimit=4',
          level: 'L2',
          runs: [1, 2, 3].map(i => ({
            role: 'dev',
            title: `r${i}`,
            runner: 'fake',
            model: '@high',
            reasoning_effort: 'medium',
            task_class: 'standard',
            tier_rationale: 'probe',
            instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'sleep', ms: 250 }, { op: 'complete' }] }),
          })),
        }),
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as { runs: { id: string }[] };
      const runIds = created.runs.map(r => r.id);

      let maxCapRunning = 0;
      let maxStoreRunning = 0;
      let observedCapLimit: number | null = null;
      await until(async () => {
        const cap = await (await fetch(`${localUrl}/v0/capabilities`, { headers: localHdrs() })).json() as {
          scheduler: { global: { limit: number; running: number } };
        };
        observedCapLimit = cap.scheduler.global.limit;
        if (cap.scheduler.global.running > maxCapRunning) maxCapRunning = cap.scheduler.global.running;
        const storeRunning = runIds.filter(id => rt.store.get(id).reservation).length;
        if (storeRunning > maxStoreRunning) maxStoreRunning = storeRunning;
        return runIds.every(id => rt.store.get(id).state === 'done');
      }, 10_000);

      expect(observedCapLimit).toBe(1);
      expect(maxCapRunning).toBeLessThanOrEqual(1);
      expect(maxStoreRunning).toBeLessThanOrEqual(1);
    } finally {
      for (const r of rt.store.list()) {
        if (r.segment && !['done', 'failed', 'cancelled', 'interrupted'].includes(r.state)) {
          rt.host.signal(r.runDir, r.segment, 'SIGKILL');
        }
      }
      await localApi.close();
      rt.close();
      rmSync(localRoot, { recursive: true, force: true });
    }
  });

  it('sets state_reason.detail.reason=dirty_repo_root when in_place start fails on dirty repo (P32-R02)', async () => {
    writeFileSync(join(repo, 'dirty-untracked.txt'), 'dirty\n');

    const res = await fetch(`${url}/v0/tasks`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        project_id: 'p',
        title: 'Dirty in_place probe',
        goal: 'Fail cleanly with dirty_repo_root detail',
        level: 'L3',
        runs: [{
          workspace: 'in_place',
          role: 'dev',
          title: 'dirty-in-place',
          runner: 'fake',
          model: '@high',
          reasoning_effort: 'medium',
          task_class: 'standard',
          tier_rationale: 'probe',
          instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'complete' }] }),
        }],
      }),
    });
    expect(res.status).toBe(201);
    const runId = ((await res.json()) as { runs: { id: string }[] }).runs[0]!.id;

    await until(() => runtime.store.get(runId).state === 'failed', 8_000);
    const runBody = await getRun(runId);
    expect(runBody.state).toBe('failed');
    expect(runBody.segments).toBe(0);
    expect(runBody.state_reason).toMatchObject({
      code: 'workspace_error',
      category: 'framework',
      source: 'framework',
      retryable: false,
      detail: { reason: 'dirty_repo_root' },
    });
    expect(git(repo, 'status', '--porcelain')).toBe('?? dirty-untracked.txt');
    expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
  });

  it('fails tools/live/dispatch-loop.mjs when offline CLI stand-ins omit usage receipts and passes when exact receipts are reported (P32-R03)', () => {
    const localRoot = mkdtempSync(join(tmpdir(), 'mac-p32-r03-'));
    try {
      const fakeHome = join(localRoot, 'home');
      mkdirSync(join(fakeHome, '.claude'), { recursive: true });
      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      const catalogPath = resolve('tests/conformance/fixtures/codex/catalog.account.json');

      const writeCliStandIn = (name, runnerKind, includeUsage) => {
        const binPath = join(localRoot, name);
        const codexTurnDone = includeUsage
          ? `{ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 8 } }`
          : `{ type: 'turn.completed' }`;
        const claudeResult = includeUsage
          ? `{ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, model_usage_since_last_result: { 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } } }`
          : `{ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 }`;
        const body = `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const a = process.argv.slice(2);
const say = x => console.log(typeof x === 'string' ? x : JSON.stringify(x));
if (a.includes('--version')) { say(${JSON.stringify(runnerKind)} === 'codex' ? 'codex-cli 0.162.1' : '2.1.310 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { say({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }); process.exit(0); }
if (a[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (a[0] === 'debug') { process.stdout.write(readFileSync(${JSON.stringify(catalogPath)})); process.exit(0); }
let p = '';
for await (const c of process.stdin) p += c;
const m = p.match(/Create a file named \`([^\`]+)\`[^]*?containing exactly \`([^\`]+)\`/);
if (!m) throw new Error('missing prompt target');
writeFileSync(m[1], m[2]);
if (${JSON.stringify(runnerKind)} === 'codex') {
  say({ type: 'thread.started', thread_id: randomUUID() });
  say({ type: 'turn.started' });
  say({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'done' } });
  say(${codexTurnDone});
} else {
  say(${claudeResult});
}
`;
        writeFileSync(binPath, body, { mode: 0o700 });
        return binPath;
      };

      const scriptPath = resolve('tools/live/dispatch-loop.mjs');
      const noUsageOut = join(localRoot, 'out-no-usage');
      const noUsageRes = spawnSync(process.execPath, [scriptPath, '--out', noUsageOut, '--runs', 'claude,codex,claude', '--concurrency', '1'], {
        encoding: 'utf8',
        timeout: 25_000,
        env: {
          ...process.env,
          HOME: fakeHome,
          MAC_CLAUDE_BIN: writeCliStandIn('offline-claude-no-usage', 'claude', false),
          MAC_CODEX_BIN: writeCliStandIn('offline-codex-no-usage', 'codex', false),
        },
      });
      expect(noUsageRes.status).toBe(2);
      const noUsageEvidence = JSON.parse(readFileSync(join(noUsageOut, 'evidence.json'), 'utf8')) as {
        runs: Array<{ state: string; usage_ok: boolean; usage: { completeness: string; input_tokens: number | null; output_tokens: number | null } }>;
      };
      expect(noUsageEvidence.runs).toHaveLength(3);
      for (const r of noUsageEvidence.runs) {
        expect(r.state).toBe('done');
        expect(r.usage_ok).toBe(false);
        expect(r.usage.completeness).not.toBe('exact');
        expect(r.usage.input_tokens).toBeNull();
        expect(r.usage.output_tokens).toBeNull();
      }

      const withUsageOut = join(localRoot, 'out-with-usage');
      const withUsageRes = spawnSync(process.execPath, [scriptPath, '--out', withUsageOut, '--runs', 'claude,codex,claude', '--concurrency', '1'], {
        encoding: 'utf8',
        timeout: 25_000,
        env: {
          ...process.env,
          HOME: fakeHome,
          MAC_CLAUDE_BIN: writeCliStandIn('offline-claude-with-usage', 'claude', true),
          MAC_CODEX_BIN: writeCliStandIn('offline-codex-with-usage', 'codex', true),
        },
      });
      expect(withUsageRes.status).toBe(0);
      const withUsageEvidence = JSON.parse(readFileSync(join(withUsageOut, 'evidence.json'), 'utf8')) as {
        runs: Array<{ state: string; usage_ok: boolean; usage: { completeness: string; source: string; input_tokens: number; output_tokens: number } }>;
      };
      expect(withUsageEvidence.runs).toHaveLength(3);
      for (const r of withUsageEvidence.runs) {
        expect(r.state).toBe('done');
        expect(r.usage_ok).toBe(true);
        expect(r.usage.completeness).toBe('exact');
        expect(r.usage.source).toBe('runner_final');
        expect(r.usage.input_tokens).toBeGreaterThan(0);
        expect(r.usage.output_tokens).toBeGreaterThan(0);
      }
    } finally {
      rmSync(localRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
