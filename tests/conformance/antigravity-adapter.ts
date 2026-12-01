import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StartParams } from '../../dist/core/types.js';
import { createProcessSession, type AdapterScenarios, type NativeStubHandle, type RunnerAdapter, type RunnerSession } from './adapter.js';

// The Antigravity bridge under the Phase 1 suite in offline fixture mode: dist/runners/antigravity.js is the real
// endpoint, the native tool is antigravity-native-stub.mjs (MAC_CONFORMANCE_NATIVE_CMD), and a scenario is a
// fixture under fixtures/antigravity that the bridge forwards to the stub untouched.
const BRIDGE = resolve('dist/runners/antigravity.js');
const STUB = [process.execPath, resolve('tests/conformance/antigravity-native-stub.mjs')];
const errorFixtures: Record<string, string> = { auth_failed: 'auth_failed', quota_exhausted: 'quota_exhausted', rate_limited: 'rate_limited',
  upstream_unavailable: 'upstream_unavailable', region_restricted: 'region_restricted', model_unavailable: 'model_unavailable' };

export class AntigravityRunnerAdapter implements RunnerAdapter {
  readonly id = 'antigravity';
  readonly supportedVersions = ['0.2'];
  // The only family of the stub's account catalog (fixtures/antigravity/models.account.stdout).
  readonly defaultModel = 'gemini-4-hydrogen';
  readonly defaultEffort = 'default';
  readonly defaultNativeEffort = null;
  readonly alternateAccounts = ['antigravity-a', 'antigravity-b'] as const;
  readonly supportsScenarios = true;
  readonly supportsNativeOverride = true;
  // One account home per adapter: capabilities leave the catalog snapshot there for later validate calls.
  readonly home = mkdtempSync(join(tmpdir(), 'mac-agy-home-'));
  constructor() { process.once('exit', () => rmSync(this.home, { recursive: true, force: true })); }

  readonly scenarios: AdapterScenarios = {
    ok: () => 'ok_simple',
    // ok_simple lines: init, user_input, agent_response ACTIVE, agent_response DONE (usage), result.
    okSlow: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 2 }, { op: 'sleep', ms: seconds * 1000 }, { op: 'replay', from: 2 }, { op: 'exit', code: 0 }] }),
    // As the fake's okSlowWithChild: a SIGTERM-ignoring grandchild lives as long as the native's sleep, so a
    // cancel must clear it; the first model call (message and usage) comes after it, then the native sleeps and completes.
    okSlowWithChild: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'spawn_orphan', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 0, to: 4 },
      { op: 'sleep', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 4 }, { op: 'exit', code: 0 }] }),
    ignoreTerm: () => 'cancel_ignored',
    cancelIgnored: () => ({ fixture: 'cancel_ignored', steps: [{ op: 'ignore_sigterm' }, { op: 'spawn_orphan' }, { op: 'replay' }, { op: 'hang' }] }),
    // Interactive turns are resume segments: each one ends awaiting_input.
    interactive: () => 'ok_simple',
    lineFlushProbe: () => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 4 }, { op: 'sleep', ms: 5000 }, { op: 'replay', from: 4 }, { op: 'exit', code: 0 }] }),
    usageStream: () => 'ok_tools',
    // agy names neither the model nor the effort it ran, so every scenario is the unreported one.
    modelAndEffort: () => 'ok_simple',
    modelChanged: () => 'ok_simple',
    preWorkFail: error => errorFixtures[String(error.code)] ?? 'auth_failed',
    // One model call and one failing tool call complete, then the native dies without a result.
    postToolFail: () => ({ fixture: 'ok_tools', steps: [{ op: 'replay', from: 0, to: 5 }, { op: 'exit', code: 1 }] }),
    maxSteps: () => 'ok_simple',
    resumeSegment: ({ nativeSessionId }) => (nativeSessionId ? { fixture: 'resume_turn2', conversation_id: nativeSessionId } : 'resume_turn2'),
  };

  spawn(options: { env?: Record<string, string>; args?: string[]; sessionKind?: 'control' | 'run'; account?: string } = {}): RunnerSession {
    // --agy-bin points nowhere: a misrouted session fails instead of reaching the real CLI.
    const args = [BRIDGE, '--mac-runner', '--agy-bin', '/nonexistent/agy', ...(options.args ?? [])];
    const env: Record<string, string> = {
      MAC_SESSION_KIND: options.sessionKind ?? 'control',
      MAC_CONFORMANCE: '1',
      MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB),
      MAC_ACCOUNT_HOME: this.home,
      ...(options.account ? { MAC_ACCOUNT_ID: options.account } : {}),
      ...options.env,
    };
    return createProcessSession(process.execPath, args, env);
  }

  makeInit(sessionKind: 'control' | 'run' = 'control', overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      protocol_versions: [...this.supportedVersions],
      host: { name: 'conformance-suite', version: '0.2.0', instance_id: 'rc-suite' },
      session_kind: sessionKind,
      conformance: true,
      ...overrides,
    };
  }

  makeStart(overrides: Partial<StartParams> = {}): StartParams {
    return {
      run_id: 'rc-test',
      segment: 1,
      prompt: { text: 'hello', format: 'markdown' },
      model: { id: this.defaultModel },
      reasoning_effort: { effort: this.defaultEffort, native: this.defaultNativeEffort },
      interaction: 'autonomous',
      workspace: { cwd: process.cwd(), read_only: false, artifacts_dir: process.cwd(), scratch_dir: process.cwd(), readonly_paths: [] },
      limits: { max_steps: null, total_s: null, idle_s: null },
      forbidden: [],
      resume: null,
      raw_dir: null,
      conformance: null,
      ...overrides,
    };
  }

  makeScenarioStart(scenario: unknown, overrides: Partial<StartParams> = {}): StartParams {
    return this.makeStart({ conformance: { scenario }, ...overrides });
  }

  createNativeCrashStub(exitCode = 42): NativeStubHandle {
    return this.launchCountingStub(['--stub-crash', String(exitCode)]);
  }

  // Like the fake's MAC_FAKE_NATIVE_STUB, the probe only counts launches: an accepted start replays its
  // scenario normally, so the run still completes.
  createZeroLaunchProbeStub(): NativeStubHandle {
    return this.launchCountingStub([]);
  }

  // Counts agent launches (stream-json print runs) only: the bridge also asks the stub for `--version` at initialize,
  // `models` and `-p /effort` for the catalog and `models` for probes, which start no conversation.
  private launchCountingStub(stubOptions: string[]): NativeStubHandle {
    const dir = mkdtempSync(join(tmpdir(), 'mac-agy-stub-'));
    const log = join(dir, 'launches.log');
    return {
      env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, '--stub-launch-log', log, ...stubOptions]) },
      scenario: 'ok_simple',
      getLaunchCount: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(l => l.includes('"argv"')).length : 0),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
}
