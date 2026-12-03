import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultFakeCapabilities } from '../dist/api/capabilities.js';
import { bridgeOf, launchArgs, loadHostConfig, parseHostConfig, resolveEndpoint } from '../dist/core/endpoint.js';
import { safeEnvironment } from '../dist/host/manager.js';
import type { Runtime } from '../dist/core/runtime.js';
import type { ShimRequest } from '../dist/host/shim-types.js';
import { cleanup, makeRuntime, until, workspace } from './helpers/runtime.js';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const nodePath = `${dirname(process.execPath)}:/usr/bin:/bin`;
const natives = { claude: '--claude-bin', codex: '--codex-bin', copilot: '--copilot-bin', antigravity: '--agy-bin' } as const;
type Native = keyof typeof natives;

afterEach(async () => { vi.unstubAllEnvs(); await cleanup(); });
const temp = () => mkdtempSync(join(tmpdir(), 'mac-endpoint-'));
// A capability entry for a native runner, shaped like a bridge catalog ({effort, native} pairs).
function entry(runner: string) {
  const cap = structuredClone(defaultFakeCapabilities()[0]!);
  cap.id = runner; cap.accounts[0]!.id = `${runner}-a`;
  cap.accounts[0]!.models = [{ ...cap.accounts[0]!.models[0]!, id: `${runner}-m`, efforts: [{ effort: 'default', native: null }, { effort: 'low', native: `${runner}-low` }] }];
  return cap;
}
function capture(rt: Runtime): ShimRequest[] {
  const launches: ShimRequest[] = [];
  vi.spyOn(rt.host, 'launch').mockImplementation(request => { launches.push(request); });
  return launches;
}

describe('native endpoint launch', () => {
  it.each(Object.keys(natives) as Native[])('%s: core launches dist/runners/<runner>.js with its native binary flag and account', runner => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7891'); vi.stubEnv('OPENAI_API_KEY', 'sk-secret');
    const home = temp(), account = `${runner}-a`;
    const rt = makeRuntime({ runners: [...defaultFakeCapabilities(), entry(runner)],
      hostConfig: { [runner]: { nativeBin: `/opt/native/${runner}`, accounts: { [account]: home } } } });
    const launches = capture(rt);
    const run = rt.create({ runner, account, model: `${runner}-m`, reasoningEffort: 'low', inputMode: 'resume', workspace: workspace(rt) });
    expect(run.runner).toBe(runner);
    rt.start(run.id);
    expect(launches).toHaveLength(1);
    const { command, env, start } = launches[0]!;
    // No --caps / --resume: the native bridges reject unknown flags; resume arrives in run.start.
    expect(command).toEqual([process.execPath, join(dist, 'runners', `${runner}.js`), natives[runner], `/opt/native/${runner}`]);
    const accountDir = join(rt.root, 'accounts', account), runDir = rt.store.get(run.id).runDir;
    expect(env).toEqual({ ...safeEnvironment(run.workspace, accountDir, join(runDir, 'artifacts'), join(runDir, 'scratch')),
      MAC_ACCOUNT_HOME: home, MAC_ACCOUNT_ID: account, PATH: nodePath, MAC_RUN_ID: run.id });
    expect(env.HOME).toBe(accountDir);
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7891');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(start.model).toEqual({ id: `${runner}-m` });
    expect(start.reasoning_effort).toEqual({ effort: 'low', native: `${runner}-low` });
  });

  it('fake: command and environment are byte-for-byte the pre-registry launch when unconfigured', () => {
    const rt = makeRuntime({ hostConfig: {}, globalLimit: 4 });
    const launches = capture(rt);
    for (const inputMode of ['none', 'resume'] as const) {
      const run = rt.create({ workspace: workspace(rt), inputMode });
      rt.start(run.id);
      const request = launches.at(-1)!, runDir = rt.store.get(run.id).runDir;
      expect(request.command).toEqual([process.execPath, join(dist, 'runners', 'fake.js'), ...(inputMode === 'resume' ? ['--resume'] : [])]);
      const legacy = { ...safeEnvironment(run.workspace, join(rt.root, 'accounts', 'fake'), join(runDir, 'artifacts'), join(runDir, 'scratch')), MAC_RUN_ID: run.id };
      expect(JSON.stringify(request.env)).toBe(JSON.stringify(legacy));
      expect(request.env).toMatchObject({ MAC_ACCOUNT_ID: 'fake', PATH: '/usr/bin:/bin', MAC_ACCOUNT_HOME: join(rt.root, 'accounts', 'fake') });
    }
  });

  it('fake with a configured account gets that account home and id', () => {
    const home = temp(), rt = makeRuntime({ hostConfig: { fake: { accounts: { fake: home } } } });
    const launches = capture(rt);
    const run = rt.create({ workspace: workspace(rt) });
    rt.start(run.id);
    expect(launches[0]!.env).toMatchObject({ MAC_ACCOUNT_HOME: home, MAC_ACCOUNT_ID: 'fake', PATH: '/usr/bin:/bin', HOME: join(rt.root, 'accounts', 'fake') });
  });

  it('caps and resume flags go to the fake bridge only', () => {
    const fake = resolveEndpoint('fake', 'fake', {}), codex = resolveEndpoint('codex', 'a', { codex: { accounts: { a: tmpdir() } } });
    expect(launchArgs(fake, true, '/r/caps-1.json')).toEqual(['--resume', '--caps', '/r/caps-1.json']);
    expect(launchArgs(codex, true, '/r/caps-1.json')).toEqual([]);
    // Without nativeBin the bridge finds its CLI on PATH; an explicit bridge alias runs another id on that bridge.
    expect(codex.command).toEqual([process.execPath, join(dist, 'runners', 'codex.js')]);
    expect(resolveEndpoint('sim', 'fake', { sim: { bridge: 'fake' } }).command).toEqual([process.execPath, join(dist, 'runners', 'fake.js')]);
  });

  it.each(Object.keys(natives) as Native[])('%s: the core-launched bridge answers initialize as that runner', async runner => {
    const rt = makeRuntime({ runners: [entry(runner)], hostConfig: { [runner]: { nativeBin: '/nonexistent/native', accounts: { [`${runner}-a`]: temp() } } } });
    const run = rt.create({ runner, account: `${runner}-a`, model: `${runner}-m`, workspace: workspace(rt) });
    rt.start(run.id);
    const protocol = join(rt.host.directory(run.runDir, 1), 'protocol.ndjson');
    await until(() => { try { return readFileSync(protocol, 'utf8').includes('"protocol_version":"0.2"'); } catch { return false; } }, 10_000);
    const hello = readFileSync(protocol, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { id?: number; result?: { runner?: { id?: string } } }).find(m => m.id === 1);
    expect(hello?.result?.runner?.id).toBe(runner);
    await until(async () => { await rt.tick(); return !['running', 'waiting'].includes(rt.store.get(run.id).state); }, 15_000);
  }, 30_000);
});

describe('native endpoint errors', () => {
  it('an unknown runner is refused at create, never run as fake', () => {
    const rt = makeRuntime();
    expect(() => rt.create({ runner: 'nope', workspace: workspace(rt) })).toThrow(/^runner_unknown: no bridge for runner nope/);
    expect(rt.store.list()).toHaveLength(0);
  });

  it('a runner without a registered capability entry is refused at create and at start', () => {
    const rt = makeRuntime({ hostConfig: { codex: { accounts: { 'codex-a': temp() } } } });
    expect(() => rt.create({ runner: 'codex', model: 'codex-m', workspace: workspace(rt) })).toThrow(/^runner_unregistered: runner codex/);
    const runners = [entry('codex')];
    rt.registerRunners(runners);
    const launches = capture(rt);
    const run = rt.create({ runner: 'codex', account: 'codex-a', model: 'codex-m', workspace: workspace(rt) });
    runners.pop();
    expect(() => rt.start(run.id)).toThrow(/^runner_unregistered/);
    expect(launches).toHaveLength(0);
    expect(rt.store.get(run.id)).toMatchObject({ state: 'queued', segment: 0, version: run.version });
  });

  it('a native bridge without a configured account home fails before launch, not inside the bridge', () => {
    const rt = makeRuntime({ runners: [entry('claude')], hostConfig: { claude: { nativeBin: '/opt/claude' } } });
    const launches = capture(rt);
    const run = rt.create({ runner: 'claude', account: 'claude-a', model: 'claude-m', workspace: workspace(rt) });
    expect(() => rt.start(run.id)).toThrow(/^account_unconfigured: claude account claude-a has no account home/);
    expect(launches).toHaveLength(0);
    expect(rt.store.get(run.id)).toMatchObject({ state: 'queued', segment: 0, intent: null });
    const gone = makeRuntime({ runners: [entry('claude')], hostConfig: { claude: { accounts: { 'claude-a': '/nonexistent/claude-home' } } } });
    const other = gone.create({ runner: 'claude', account: 'claude-a', model: 'claude-m', workspace: workspace(gone) });
    expect(() => gone.start(other.id)).toThrow(/^account_home_missing/);
  });

  it('an account the runner did not register is refused at create and at start, even with an account home configured', () => {
    const cap = entry('claude');
    // A second registered account with its own catalog: an unregistered id must not borrow either one.
    cap.accounts.push({ ...structuredClone(cap.accounts[0]!), id: 'claude-b' });
    const rt = makeRuntime({ runners: [...defaultFakeCapabilities(), cap], hostConfig: { claude: { accounts: { 'claude-a': temp(), 'claude-b': temp(), unregistered: temp() } } } });
    const launches = capture(rt);
    expect(() => rt.create({ runner: 'claude', account: 'unregistered', model: 'claude-m', workspace: workspace(rt) }))
      .toThrow(/^ACCOUNT_UNKNOWN: runner claude has no registered account unregistered/);
    expect(() => rt.create({ account: 'unregistered', workspace: workspace(rt) })).toThrow(/^ACCOUNT_UNKNOWN: runner fake/);
    expect(rt.store.list()).toHaveLength(0);
    const run = rt.create({ runner: 'claude', account: 'claude-b', model: 'claude-m', reasoningEffort: 'low', workspace: workspace(rt) });
    cap.accounts.pop();
    expect(() => rt.start(run.id)).toThrow(/^ACCOUNT_UNKNOWN: runner claude has no registered account claude-b/);
    expect(launches).toHaveLength(0);
    expect(rt.store.get(run.id)).toMatchObject({ state: 'queued', segment: 0, intent: null, version: run.version });
  });

  it('rejects malformed host configuration and loads MAC_HOST_CONFIG', () => {
    for (const bad of [null, [], { nope: {} }, { codex: { home: '/x' } }, { codex: { nativeBin: 'codex' } }, { codex: { accounts: { a: 'rel' } } },
      { fake: { nativeBin: '/bin/fake' } }, { sim: { bridge: 'nope' } }]) expect(() => parseHostConfig(bad)).toThrow(/^host_config_invalid/);
    const dir = temp(), file = join(dir, 'host.json');
    mkdirSync(join(dir, 'codex-home'));
    writeFileSync(file, JSON.stringify({ codex: { nativeBin: '/opt/codex', accounts: { 'codex-a': join(dir, 'codex-home') } } }));
    expect(loadHostConfig({ MAC_HOST_CONFIG: file })).toEqual({ codex: { nativeBin: '/opt/codex', accounts: { 'codex-a': join(dir, 'codex-home') } } });
    expect(loadHostConfig({})).toEqual({});
    writeFileSync(file, '{');
    expect(() => loadHostConfig({ MAC_HOST_CONFIG: file })).toThrow(/^host_config_invalid: MAC_HOST_CONFIG/);
    vi.stubEnv('MAC_HOST_CONFIG', join(dir, 'missing.json'));
    expect(() => makeRuntime()).toThrow(/^host_config_invalid/);
  });

  it('rejects a PATH with an empty or relative entry at load, so the workspace cannot supply the native CLI', () => {
    for (const path of ['', '.', '.:/usr/bin:/bin', './bin:/usr/bin:/bin', 'bin:/usr/bin', ':/usr/bin:/bin', '/usr/bin::/bin', '/usr/bin:/bin:']) {
      expect(() => parseHostConfig({ claude: { path } }), JSON.stringify(path)).toThrow(/^host_config_invalid: claude\.path must list absolute directories only/);
    }
    const dir = temp(), file = join(dir, 'host.json');
    writeFileSync(file, JSON.stringify({ claude: { path: '.:/usr/bin:/bin', accounts: { 'claude-a': dir } } }));
    vi.stubEnv('MAC_HOST_CONFIG', file);
    expect(() => makeRuntime({ runners: [entry('claude')] })).toThrow(/^host_config_invalid: claude\.path/);
    expect(parseHostConfig({ claude: { path: '/opt/node/bin:/usr/bin:/bin' } })).toEqual({ claude: { path: '/opt/node/bin:/usr/bin:/bin' } });
  });

  it('only registered bridge names count: Object.prototype members are refused at load and at create', () => {
    const names = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'];
    for (const name of names) {
      expect(() => parseHostConfig({ sim: { bridge: name } }), name).toThrow(/^host_config_invalid: sim\.bridge must be one of/);
      // JSON.parse keeps "__proto__" as an own key, exactly as a MAC_HOST_CONFIG file would.
      expect(() => parseHostConfig(JSON.parse(`{"${name}": {}}`)), name).toThrow(/^host_config_invalid: unknown runner/);
      expect(() => bridgeOf(name, {}), name).toThrow(/^runner_unknown/);
      const rt = makeRuntime();
      expect(() => rt.create({ runner: name, workspace: workspace(rt) }), name).toThrow(/^runner_unknown/);
      expect(rt.store.list()).toHaveLength(0);
    }
    // A "__proto__" runner or account entry is an own entry, never the config's prototype.
    const config = parseHostConfig(JSON.parse('{"__proto__": {"bridge": "fake"}, "codex": {"accounts": {"__proto__": "/srv/a"}}}'));
    expect(Object.getPrototypeOf(config)).toBe(Object.prototype);
    expect(Object.keys(config)).toEqual(['__proto__', 'codex']);
    expect(bridgeOf('claude', config)).toBe('claude');
    expect(Object.keys(config.codex!.accounts!)).toEqual(['__proto__']);
    expect(() => resolveEndpoint('codex', 'constructor', config)).toThrow(/^account_unconfigured: codex account constructor/);
  });
});
