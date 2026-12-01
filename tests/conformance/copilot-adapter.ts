import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StartParams } from '../../dist/core/types.js';
import { createProcessSession, type AdapterScenarios, type NativeStubHandle, type RunnerAdapter, type RunnerSession } from './adapter.js';

// The Copilot bridge under the Phase 1 suite in offline fixture mode: dist/runners/copilot.js is the real
// endpoint, the native tool is copilot-native-stub.mjs (MAC_CONFORMANCE_NATIVE_CMD), and a scenario is a
// fixture under fixtures/copilot that the bridge forwards to the stub untouched.
const BRIDGE = resolve('dist/runners/copilot.js');
const STUB = [process.execPath, resolve('tests/conformance/copilot-native-stub.mjs')];
const errorFixtures: Record<string, string> = { auth_failed: 'auth_failed', quota_exhausted: 'quota_exhausted', rate_limited: 'rate_limited',
  upstream_unavailable: 'upstream_unavailable', region_restricted: 'region_restricted', model_unavailable: 'model_unavailable' };

const tempDirs = new Set<string>();
process.once('exit', () => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

export class CopilotRunnerAdapter implements RunnerAdapter {
  readonly id = 'copilot';
  readonly supportedVersions = ['0.2'];
  // The virtual router of the stub's recorded free_educational_quota account (fixtures/copilot/server.account.json).
  readonly defaultModel = 'auto';
  readonly defaultEffort = 'default';
  readonly defaultNativeEffort = null;
  readonly alternateAccounts = ['copilot-a', 'copilot-b'] as const;
  readonly supportsScenarios = true;
  readonly supportsNativeOverride = true;
  // One account home and scratch root per adapter: capabilities leave catalog snapshots in home, and each
  // makeStart gets a fresh scratch directory so usage files never collide across runs or touch cwd.
  readonly home = mkdtempSync(join(tmpdir(), 'mac-copilot-home-'));
  readonly scratchRoot = mkdtempSync(join(tmpdir(), 'mac-copilot-scratch-'));
  constructor() { tempDirs.add(this.home); tempDirs.add(this.scratchRoot); }

  readonly scenarios: AdapterScenarios = {
    ok: () => 'ok_simple',
    // ok_simple lines: 0..15 emit session.started, model.changed and assistant.message before sleeping.
    okSlow: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 16 }, { op: 'sleep', ms: seconds * 1000 }, { op: 'replay', from: 16 }, { op: 'exit', code: 0 }] }),
    // A SIGTERM-ignoring grandchild lives as long as the native's sleep, so a cancel must clear it.
    okSlowWithChild: seconds => ({ fixture: 'ok_simple', steps: [{ op: 'spawn_orphan', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 0, to: 16 },
      { op: 'sleep', ms: Math.round(seconds * 1000) }, { op: 'replay', from: 16 }, { op: 'exit', code: 0 }] }),
    ignoreTerm: () => 'cancel_ignored',
    cancelIgnored: () => ({ fixture: 'cancel_ignored', steps: [{ op: 'ignore_sigterm' }, { op: 'spawn_orphan' }, { op: 'replay' }, { op: 'hang' }] }),
    // Interactive turns are resume segments: each one ends awaiting_input.
    interactive: () => 'ok_simple',
    lineFlushProbe: () => ({ fixture: 'ok_simple', steps: [{ op: 'replay', from: 0, to: 16 }, { op: 'sleep', ms: 5000 }, { op: 'replay', from: 16 }, { op: 'exit', code: 0 }] }),
    usageStream: () => 'ok_tools',
    modelAndEffort: () => 'ok_simple',
    modelChanged: () => 'ok_simple',
    preWorkFail: error => errorFixtures[String(error.code)] ?? 'auth_failed',
    // One tool call completes (lines 0..44 in ok_tools), then the native dies without a result line.
    postToolFail: () => ({ fixture: 'ok_tools', steps: [{ op: 'replay', from: 0, to: 45 }, { op: 'exit', code: 1 }], usage: false }),
    maxSteps: () => 'ok_simple',
    resumeSegment: ({ nativeSessionId }) => (nativeSessionId ? { fixture: 'resume_turn2', session_id: nativeSessionId } : 'resume_turn2'),
  };

  spawn(options: { env?: Record<string, string>; args?: string[]; sessionKind?: 'control' | 'run'; account?: string } = {}): RunnerSession {
    // --copilot-bin points nowhere: a misrouted session fails instead of reaching the real CLI.
    const args = [BRIDGE, '--mac-runner', '--copilot-bin', '/nonexistent/copilot', ...(options.args ?? [])];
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
    const scratch = mkdtempSync(join(this.scratchRoot, 's-'));
    return {
      run_id: 'rc-test',
      segment: 1,
      prompt: { text: 'hello', format: 'markdown' },
      model: { id: this.defaultModel },
      reasoning_effort: { effort: this.defaultEffort, native: this.defaultNativeEffort },
      interaction: 'autonomous',
      workspace: { cwd: process.cwd(), read_only: false, artifacts_dir: scratch, scratch_dir: scratch, readonly_paths: [] },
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

  createZeroLaunchProbeStub(): NativeStubHandle {
    return this.launchCountingStub([]);
  }

  // Counts agent launches (prompt-mode runs) only: the bridge also asks the stub for `--version` at initialize
  // and `--headless --stdio` for models.list / account.getCurrentAuth, which start no conversation.
  private launchCountingStub(stubOptions: string[]): NativeStubHandle {
    const dir = mkdtempSync(join(tmpdir(), 'mac-copilot-stub-'));
    const log = join(dir, 'launches.log');
    return {
      env: { MAC_CONFORMANCE_NATIVE_CMD: JSON.stringify([...STUB, '--stub-launch-log', log, ...stubOptions]) },
      scenario: 'ok_simple',
      getLaunchCount: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(l => l.includes('"argv"')).length : 0),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
}
