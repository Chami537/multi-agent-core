import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StartParams } from '../../dist/core/types.js';
import { createProcessSession, type AdapterScenarios, type NativeStubHandle, type RunnerAdapter, type RunnerSession } from './adapter.js';

// The Claude bridge under the Phase 1 suite in offline fixture mode: dist/runners/claude.js is the real
// endpoint, the native tool is claude-native-stub.mjs (MAC_CONFORMANCE_NATIVE_CMD), and a scenario is a
// fixture under fixtures/claude that the bridge forwards to the stub untouched.
const BRIDGE = resolve('dist/runners/claude.js');
const STUB = [process.execPath, resolve('tests/conformance/claude-native-stub.mjs')];
const errorFixtures: Record<string, string> = { auth_failed: 'auth_failed', quota_exhausted: 'quota_exhausted', rate_limited: 'rate_limited',
  upstream_unavailable: 'upstream_unavailable', region_restricted: 'region_restricted', model_unavailable: 'model_unavailable' };

export class ClaudeRunnerAdapter implements RunnerAdapter {
  readonly id = 'claude';
  readonly supportedVersions = ['0.2'];
  readonly defaultModel = 'claude-haiku-5-5';
  readonly defaultEffort = 'default';
  readonly defaultNativeEffort = null;
  readonly alternateAccounts = ['claude-a', 'claude-b'] as const;
  readonly supportsScenarios = true;
  readonly supportsNativeOverride = true;

  readonly scenarios: AdapterScenarios = {
    ok: () => 'ok_simple',
    okSlow: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 1 }, { op: 'sleep', ms: seconds * 1000 }, { op: 'replay', from: 1 }, { op: 'exit', code: 0 }] }),
    // As the fake's okSlowWithChild: a SIGTERM-ignoring grandchild lives as long as the native's sleep, so a
    // cancel must clear it; the first model call (usage) comes after it, then the native sleeps and completes.
    okSlowWithChild: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'spawn_orphan', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 0, to: 2 },
      { op: 'sleep', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 2 }, { op: 'exit', code: 0 }] }),
    ignoreTerm: () => 'cancel_ignored',
    // As the fake's cancel_ignored: the native ignores SIGTERM, keeps a SIGTERM-ignoring grandchild, and hangs after its first model call.
    cancelIgnored: () => ({ fixture: 'cancel_ignored', steps: [{ op: 'ignore_sigterm' }, { op: 'spawn_orphan' }, { op: 'replay' }, { op: 'hang' }] }),
    // Interactive turns are resume segments: each one ends awaiting_input.
    interactive: () => 'ok_simple',
    lineFlushProbe: () => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 2 }, { op: 'sleep', ms: 5000 }, { op: 'replay', from: 2 }, { op: 'exit', code: 0 }] }),
    usageStream: () => 'ok_tools',
    modelAndEffort: ({ modelEffective }) => (modelEffective === null ? 'model_unreported'
      : modelEffective === this.defaultModel ? 'ok_simple' : { fixture: 'model_switched', vars: { '<switched-model>': modelEffective } }),
    modelChanged: ({ modelEffective }) => ({ fixture: 'model_switched', vars: { '<switched-model>': modelEffective } }),
    preWorkFail: error => errorFixtures[String(error.code)] ?? 'auth_failed',
    // One tool call completes, then the native dies without a result line.
    postToolFail: () => ({ fixture: 'ok_tools', steps: [{ op: 'replay', from: 0, to: 6 }, { op: 'exit', code: 1 }] }),
    maxSteps: () => 'max_turns',
    resumeSegment: () => 'resume_turn2',
  };

  spawn(options: { env?: Record<string, string>; args?: string[]; sessionKind?: 'control' | 'run'; account?: string } = {}): RunnerSession {
    // --claude-bin points nowhere: a misrouted session fails instead of reaching the real CLI.
    const args = [BRIDGE, '--mac-runner', '--claude-bin', '/nonexistent/claude', ...(options.args ?? [])];
    const env: Record<string, string> = {
      MAC_SESSION_KIND: options.sessionKind ?? 'control',
      MAC_CONFORMANCE: '1',
      MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify(STUB),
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

  // Counts agent launches (`claude -p`) only: the bridge also asks the stub for `--version` at
  // initialize and `auth status` for probes, which are local, non-billable queries.
  private launchCountingStub(stubOptions: string[]): NativeStubHandle {
    const dir = mkdtempSync(join(tmpdir(), 'mac-claude-stub-'));
    const log = join(dir, 'launches.log');
    return {
      env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, '--stub-launch-log', log, ...stubOptions]) },
      scenario: 'ok_simple',
      getLaunchCount: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(l => l.includes('"argv"')).length : 0),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
}
