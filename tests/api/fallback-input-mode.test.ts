import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Runtime } from '../../dist/core/runtime.js';
import { createApiServer, defaultFakeCapabilities } from '../../dist/api/index.js';
import { prompt, until } from '../helpers/runtime.js';

// P31-F02: an interactive run admitted on a stdin primary that falls back to a resume-only runner must take input the
// fallback's way. The fallback here is the real Claude bridge over a stub CLI (no network, no account credentials).
describe('cross-runner fallback input mode', () => {
  let root: string, rt: Runtime, api: any, url: string, caps: any;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mac-fallback-input-'));
    const repo = join(root, 'repo'), home = join(root, 'claude-home'), cli = join(root, 'claude-stub');
    mkdirSync(repo); mkdirSync(home);
    writeFileSync(cli, `#!/bin/sh\nif [ "$1" = --version ]; then printf '2.1.310\\n'; exit 0; fi\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done","num_turns":1,"total_cost_usd":0,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}'\n`, { mode: 0o700 });
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore', timeout: 5000 });
    git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'base'), 'base'); git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    caps = defaultFakeCapabilities();
    caps[0].features.interaction.input = 'stdin'; caps[0].features.interaction.holds_slot_while_waiting = true;
    const claude = structuredClone(caps[0]);
    claude.id = 'claude'; claude.accounts[0].id = 'claude-a';
    claude.features.interaction.input = 'resume'; claude.features.interaction.holds_slot_while_waiting = false; claude.features.read_only.enforceable = false;
    claude.accounts[0].models[0].id = 'claude-haiku-5-5'; claude.accounts[0].models[0].efforts = [{ effort: 'default', native: null }, { effort: 'medium', native: 'medium' }];
    caps.push(claude);
    const policy = { id: 'fallback-input', version: 1, activated_at: '2026-12-01T00:00:00.000Z', classes: ['mechanical', 'standard', 'complex', 'expert'].map(task_class => (
      { task_class, tier: { floor: 'low', ceiling: 'high' }, effort: { floor: 'minimal', ceiling: 'max' }, uncontrolled_effort: 'allow', on_effective_breach: 'alert', runners: {} })) };
    rt = new Runtime({ root: join(root, 'rt'), globalLimit: 4, hostConfig: { claude: { nativeBin: cli, accounts: { 'claude-a': home } } },
      preserve: async (_run, kind) => ({ state: 'saved', kind, sha: null, error: null }), timing: { exitMs: 300, graceMs: 100, killMs: 100 } });
    api = createApiServer({ runtime: rt, modelPolicy: policy as any, runners: caps,
      tokens: [{ token: 'test', token_id: 't', principal: 't', scopes: ['read', 'submit', 'control', 'decide'], projects: ['p'] }],
      projects: [{ id: 'p', name: 'p', default_branch: 'main', workspace_path: repo, max_level: 'L3', forbidden: [], limits: { concurrency: 4 }, defaults: { timeouts: { total_s: 20, idle_s: 10 }, reclaim_after_s: 3600 } }] });
    url = (await api.listen(0, '127.0.0.1')).url;
  });
  afterEach(async () => {
    for (const r of rt.store.list()) if (r.segment) rt.host.signal(r.runDir, r.segment, 'SIGKILL');
    await api.close(); rt.close(); rmSync(root, { recursive: true, force: true });
  });

  it('a stdin primary that falls back to a resume-only runner waits on a valid awaiting_input receipt', async () => {
    const res = await fetch(url + '/v0/tasks', { method: 'POST',
      headers: { Authorization: 'Bearer test', 'Supervisor-Protocol': '0.3', 'Content-Type': 'application/json', 'Idempotency-Key': 'fallback-input' },
      body: JSON.stringify({ project_id: 'p', title: 't', goal: 'g', level: 'L2', runs: [{ role: 'dev', title: 'r', runner: 'fake', account: 'fake', model: 'fake-high',
        reasoning_effort: 'medium', task_class: 'mechanical', tier_rationale: 'test', interaction: 'interactive',
        instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'await_input' }] }),
        fallbacks: [{ runner: 'claude', account: 'claude-a', model: 'claude-haiku-5-5', reasoning_effort: 'medium', degrade: [] }] }] }) });
    expect(res.status).toBe(201);
    const id = (await res.json() as any).runs[0].id as string;
    expect(rt.store.get(id)).toMatchObject({ runner: 'fake', inputMode: 'stdin' });
    caps[0].health.status = 'down';
    rt.start(id);
    expect(rt.store.get(id)).toMatchObject({ runner: 'claude', account: 'claude-a', inputMode: 'resume' });
    await until(async () => { await rt.tick(); const r = rt.store.get(id); return ['waiting', 'done', 'failed', 'paused'].includes(r.state) && !r.finalizing; }, 12_000);
    const run = rt.store.get(id);
    expect(run).toMatchObject({ runner: 'claude', inputMode: 'resume', state: 'waiting', reason: 'awaiting_input', protocolViolation: null });
    expect(run.resumeToken).toEqual(expect.any(String));
  }, 30_000);

  // P31-D01: the input mode follows the selected account's effective features, not the runner baseline alone.
  it('a resume primary that falls back to an account whose features_delta overrides a stdin baseline to resume waits', async () => {
    caps[0].features.interaction.input = 'resume'; caps[0].features.interaction.holds_slot_while_waiting = false;
    const claude = caps[1];
    claude.features.interaction.input = 'stdin'; claude.features.interaction.holds_slot_while_waiting = true;
    claude.accounts[0].features_delta.interaction = { modes: ['autonomous', 'interactive'], input: 'resume', holds_slot_while_waiting: false, mid_turn_input: false };
    const res = await fetch(url + '/v0/tasks', { method: 'POST',
      headers: { Authorization: 'Bearer test', 'Supervisor-Protocol': '0.3', 'Content-Type': 'application/json', 'Idempotency-Key': 'fallback-account-delta' },
      body: JSON.stringify({ project_id: 'p', title: 't', goal: 'g', level: 'L2', runs: [{ role: 'dev', title: 'r', runner: 'fake', account: 'fake', model: 'fake-high',
        reasoning_effort: 'medium', task_class: 'mechanical', tier_rationale: 'test', interaction: 'interactive',
        instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'await_input' }] }),
        fallbacks: [{ runner: 'claude', account: 'claude-a', model: 'claude-haiku-5-5', reasoning_effort: 'medium', degrade: [] }] }] }) });
    expect(res.status).toBe(201);
    const id = (await res.json() as any).runs[0].id as string;
    expect(rt.store.get(id)).toMatchObject({ runner: 'fake', inputMode: 'resume' });
    caps[0].health.status = 'down';
    rt.start(id);
    expect(rt.store.get(id)).toMatchObject({ runner: 'claude', account: 'claude-a', inputMode: 'resume' });
    await until(async () => { await rt.tick(); const r = rt.store.get(id); return ['waiting', 'done', 'failed', 'paused'].includes(r.state) && !r.finalizing; }, 12_000);
    const run = rt.store.get(id);
    expect(run).toMatchObject({ runner: 'claude', inputMode: 'resume', state: 'waiting', reason: 'awaiting_input', protocolViolation: null });
    expect(run.resumeToken).toEqual(expect.any(String));
  }, 30_000);

  it('a primary whose account features_delta overrides a resume baseline to stdin is admitted as stdin', async () => {
    caps[0].features.interaction.input = 'resume'; caps[0].features.interaction.holds_slot_while_waiting = false;
    caps[0].accounts[0].features_delta.interaction = { ...caps[0].features.interaction, input: 'stdin', holds_slot_while_waiting: true };
    const res = await fetch(url + '/v0/tasks', { method: 'POST',
      headers: { Authorization: 'Bearer test', 'Supervisor-Protocol': '0.3', 'Content-Type': 'application/json', 'Idempotency-Key': 'primary-account-delta' },
      body: JSON.stringify({ project_id: 'p', title: 't', goal: 'g', level: 'L2', runs: [{ role: 'dev', title: 'r', runner: 'fake', account: 'fake', model: 'fake-high',
        reasoning_effort: 'medium', task_class: 'mechanical', tier_rationale: 'test', interaction: 'interactive',
        instructions: prompt({ schema: 'mac.fake-scenario/0.2', steps: [{ op: 'await_input' }] }) }] }) });
    expect(res.status).toBe(201);
    const id = (await res.json() as any).runs[0].id as string;
    expect(rt.store.get(id)).toMatchObject({ runner: 'fake', account: 'fake', inputMode: 'stdin' });
  });
});
