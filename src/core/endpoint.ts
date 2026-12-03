// Endpoint resolution: which bridge the core launches for a run's runner, with which arguments and which native
// account. The bridge is dist/runners/<runner>.js; each bridge's own argv parsing is the source of truth for the
// table below. Account homes and native binaries are host configuration, never protocol fields (docs/host-config.md).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

interface BridgeContract {
  // Flag that names the native CLI binary; without one the bridge looks the CLI up on PATH.
  nativeBinFlag: string | null;
  // Only the fake runner reads the core's catalog file and takes the resume mode as a flag. The native bridges
  // reject unknown flags (exit 64), query their catalog from the native CLI and learn a resume from run.start.
  caps: boolean; resumeFlag: boolean;
  // A native bridge never guesses its account: a run without a configured account home does not start.
  needsAccount: boolean;
}
const bridges: Readonly<Record<string, BridgeContract>> = {
  fake: { nativeBinFlag: null, caps: true, resumeFlag: true, needsAccount: false },
  claude: { nativeBinFlag: '--claude-bin', caps: false, resumeFlag: false, needsAccount: true },
  codex: { nativeBinFlag: '--codex-bin', caps: false, resumeFlag: false, needsAccount: true },
  copilot: { nativeBinFlag: '--copilot-bin', caps: false, resumeFlag: false, needsAccount: true },
  antigravity: { nativeBinFlag: '--agy-bin', caps: false, resumeFlag: false, needsAccount: true },
};
export const launchableRunners: readonly string[] = Object.keys(bridges);
// Own properties only: a runner, bridge or account id such as `constructor` or `__proto__` must not reach Object.prototype.
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
function define<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

export interface RunnerHostConfig {
  // Launch this runner id on another runner's bridge (e.g. a simulated runner on `fake`). Explicit, never implied.
  bridge?: string;
  // Absolute path of the native CLI, passed with the bridge's own binary flag.
  nativeBin?: string;
  // PATH of the bridge and its native; a native bridge defaults to `<this node's directory>:/usr/bin:/bin`.
  path?: string;
  // Native account home (MAC_ACCOUNT_HOME) by account id.
  accounts?: Record<string, string>;
}
export type HostConfig = Record<string, RunnerHostConfig>;

function invalid(detail: string): never { throw new Error(`host_config_invalid: ${detail}`); }
export function parseHostConfig(value: unknown): HostConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('expected an object keyed by runner id');
  const config: HostConfig = {};
  for (const [runner, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid(`${runner} must be an object`);
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) if (!['bridge', 'nativeBin', 'path', 'accounts'].includes(key)) invalid(`${runner}.${key} is not a host setting`);
    const out: RunnerHostConfig = {};
    if (e.bridge !== undefined && (typeof e.bridge !== 'string' || !own(bridges, e.bridge))) invalid(`${runner}.bridge must be one of ${launchableRunners.join(', ')}`);
    if (e.bridge !== undefined) out.bridge = e.bridge as string;
    else if (!own(bridges, runner)) invalid(`unknown runner ${runner} (no bridge; set ${runner}.bridge)`);
    const contract = own(bridges, out.bridge ?? runner)!;
    if (e.nativeBin !== undefined) {
      if (typeof e.nativeBin !== 'string' || !isAbsolute(e.nativeBin)) invalid(`${runner}.nativeBin must be an absolute path`);
      if (!contract.nativeBinFlag) invalid(`${runner} has no native binary`);
      out.nativeBin = e.nativeBin;
    }
    if (e.path !== undefined) {
      // An empty or relative entry resolves against the bridge's cwd, the workspace: its content could replace the native CLI.
      if (typeof e.path !== 'string' || !e.path.split(':').every(isAbsolute)) invalid(`${runner}.path must list absolute directories only`);
      out.path = e.path;
    }
    if (e.accounts !== undefined) {
      if (!e.accounts || typeof e.accounts !== 'object' || Array.isArray(e.accounts)) invalid(`${runner}.accounts must be an object`);
      out.accounts = {};
      for (const [account, home] of Object.entries(e.accounts)) {
        if (!/^[\w-]+$/.test(account)) invalid(`${runner}.accounts has an invalid account id ${account}`);
        if (typeof home !== 'string' || !isAbsolute(home)) invalid(`${runner}.accounts.${account} must be an absolute path`);
        define(out.accounts, account, home);
      }
    }
    define(config, runner, out);
  }
  return config;
}
// MAC_HOST_CONFIG names a JSON file holding a HostConfig; unset means no host configuration.
export function loadHostConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const file = env.MAC_HOST_CONFIG;
  if (!file) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { invalid(`MAC_HOST_CONFIG ${file}: ${(e as Error).message}`); }
  return parseHostConfig(parsed);
}

export interface Endpoint {
  // Bridge command without the per-segment flags (see launchArgs).
  command: string[];
  // Overrides applied on top of safeEnvironment(); empty for an unconfigured fake run.
  env: Record<string, string>;
  caps: boolean; resumeFlag: boolean;
}
export function bridgeScript(runner: string): string { return fileURLToPath(new URL(`../runners/${runner}.js`, import.meta.url)); }

// The bridge a runner id launches: its own, or the one host configuration names for it.
export function bridgeOf(runner: string, config: HostConfig): string {
  const bridge = own(config, runner)?.bridge ?? runner;
  if (!own(bridges, bridge)) throw new Error(`runner_unknown: no bridge for runner ${runner} (launchable: ${launchableRunners.join(', ')})`);
  return bridge;
}
export function resolveEndpoint(runner: string, account: string, config: HostConfig): Endpoint {
  const bridge = bridgeOf(runner, config), contract = own(bridges, bridge)!;
  const script = bridgeScript(bridge);
  if (!existsSync(script)) throw new Error(`runner_unknown: bridge ${script} is missing (build dist first)`);
  const host = own(config, runner) ?? {}, home = own(host.accounts, account);
  const env: Record<string, string> = {};
  if (home !== undefined) {
    if (!existsSync(home) || !statSync(home).isDirectory()) throw new Error(`account_home_missing: ${runner} account ${account} home ${home} is not a directory`);
    env.MAC_ACCOUNT_HOME = home; env.MAC_ACCOUNT_ID = account;
  } else if (contract.needsAccount) {
    throw new Error(`account_unconfigured: ${runner} account ${account} has no account home (host config ${runner}.accounts.${account}, see docs/host-config.md)`);
  }
  const path = host.path ?? (contract.needsAccount ? `${dirname(process.execPath)}:/usr/bin:/bin` : undefined);
  if (path !== undefined) env.PATH = path;
  const command = [process.execPath, script, ...(host.nativeBin && contract.nativeBinFlag ? [contract.nativeBinFlag, host.nativeBin] : [])];
  return { command, env, caps: contract.caps, resumeFlag: contract.resumeFlag };
}
// Per-segment flags, in the order the fake runner has always received them.
export function launchArgs(endpoint: Endpoint, resume: boolean, capsPath: string | null): string[] {
  return [...(resume && endpoint.resumeFlag ? ['--resume'] : []), ...(capsPath && endpoint.caps ? ['--caps', capsPath] : [])];
}
