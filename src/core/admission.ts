import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { AccountCapability, RunnerCapability, RunnerFeatures } from '../api/types.js';
import { bridgeOf, bridgeScript, type HostConfig } from './endpoint.js';

export type AdmissionReason =
  | 'conformance_report_missing'
  | 'report_failed'
  | 'report_identity_mismatch'
  | 'protocol_version_mismatch'
  | 'suite_version_mismatch'
  | 'artifact_changed'
  | 'artifact_boundary_invalid'
  | 'report_hash_mismatch'
  | 'admission_expired'
  | 'suspended';

export interface AdmissionRecord {
  runner: string;
  bridge_version: string;
  suite: string;
  suite_version: string;
  protocol_version: string;
  report_sha256: string;
  artifact_sha256: string;
  profiles: string[];
  admitted_at: string;
  expires_at: string | null;
  status: 'admitted' | 'suspended';
  report_path?: string | null;
  artifact_path?: string | null;
  native_version?: string | null;
  source?: string | null;
}

export type AdmissionRecordInput = Omit<AdmissionRecord, 'suite' | 'protocol_version' | 'profiles' | 'status' | 'expires_at'> & {
  suite?: string;
  protocol_version?: string;
  profiles?: string[];
  status?: 'admitted' | 'suspended';
  expires_at?: string | null;
};

export type AdmissionRegistryInput =
  | readonly AdmissionRecordInput[]
  | { records: readonly AdmissionRecordInput[] }
  | Record<string, Omit<AdmissionRecordInput, 'runner'> & { runner?: string }>;

export type AdmissionCheckResult =
  | { ok: true; record: AdmissionRecord }
  | { ok: false; code: string; reason: AdmissionReason; message: string };

export interface LiveCertificationSpec {
  runner: string;
  bridge_version: string;
  suite: string;
  suite_version: string;
  protocol_version: string;
  profiles: string[];
  admitted_at: string;
}

export const DEFAULT_SUITE = 'mac.runner';
export const DEFAULT_SUITE_VERSION = '0.2.0';
export const DEFAULT_PROTOCOL_VERSION = '0.2';
const SHA256_RE = /^[a-f0-9]{64}$/;
const ZERO_SHA256 = '0'.repeat(64);
const SLUG_RE = /^[\w-]+$/;

// Compiled files in dist/runners/ that constitute each bridge's executable artifact.
export const BRIDGE_ARTIFACT_FILES: Readonly<Record<string, readonly string[]>> = {
  claude: ['bridge.js', 'claude-map.js', 'claude.js'],
  codex: ['bridge.js', 'claude-map.js', 'codex-map.js', 'codex.js'],
  copilot: ['bridge.js', 'claude-map.js', 'copilot-map.js', 'copilot.js'],
  antigravity: ['bridge.js', 'claude-map.js', 'antigravity-map.js', 'antigravity.js'],
  fake: ['fake.js', 'scenarios.js'],
};

// Live smoke certifications recorded in docs/runner-certification.md (2026-12-02, baseline main=776b28d).
export const CERTIFIED_LIVE_RUNNERS_2026_12_02: readonly LiveCertificationSpec[] = [
  {
    runner: 'claude',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'codex',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'antigravity',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'copilot',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
];

function invalid(detail: string): never {
  throw new Error(`admission_registry_invalid: ${detail}`);
}

function repoRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url));
}

function defaultCertificationDocPath(): string {
  return join(repoRoot(), 'docs/runner-certification.md');
}

function resolveFilePath(p: string): string {
  if (isAbsolute(p)) return p;
  const fromCwd = resolve(p);
  if (existsSync(fromCwd)) return fromCwd;
  return join(repoRoot(), p);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function sha256File(filePath: string): string {
  return sha256Hex(readFileSync(resolveFilePath(filePath)));
}

export function computeFeaturesSha256(
  protocolVersion: string,
  features: RunnerFeatures | Record<string, unknown>,
  extensions: unknown[] = [],
): string {
  return sha256Hex(canonicalJson({
    protocol_version: protocolVersion,
    features,
    extensions,
  }));
}

function utf8Compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// Per docs/runner-protocol.md §16.5: recursive manifest sorted by UTF-8 byte order of relative path.
export function computeArtifactManifestSha256(
  rootDir: string,
  filterRelPath?: (relPath: string) => boolean,
): string {
  const absRoot = resolveFilePath(rootDir);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`artifact_boundary_invalid: artifact directory missing: ${rootDir}`);
  }
  const entries: { rel: string; line: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      const rel = relative(absRoot, full).split(/[\\/]/).join(posix.sep);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isSymbolicLink()) {
        if (filterRelPath && !filterRelPath(rel)) continue;
        entries.push({ rel, line: `l ${readlinkSync(full)} ${rel}\n` });
      } else if (st.isFile()) {
        if (filterRelPath && !filterRelPath(rel)) continue;
        const execBit = (st.mode & 0o111) !== 0 ? 'x' : '-';
        const digest = sha256Hex(readFileSync(full));
        entries.push({ rel, line: `f ${digest} ${execBit} ${rel}\n` });
      }
    }
  };
  walk(absRoot);
  if (entries.length === 0) {
    throw new Error(`artifact_boundary_invalid: no artifact files matched in ${rootDir}`);
  }
  entries.sort((a, b) => utf8Compare(a.rel, b.rel));
  return sha256Hex(entries.map(e => e.line).join(''));
}

export function computeBridgeArtifactSha256(
  bridge: string,
  artifactPath?: string | null,
  runnersDirOverride?: string,
): string {
  if (artifactPath) {
    const resolved = resolveFilePath(artifactPath);
    if (!existsSync(resolved)) {
      throw new Error(`artifact_boundary_invalid: artifact path missing: ${artifactPath}`);
    }
    const st = statSync(resolved);
    if (st.isDirectory()) return computeArtifactManifestSha256(resolved);
    const targetName = basename(resolved);
    return computeArtifactManifestSha256(dirname(resolved), rel => rel === targetName);
  }
  const runnersDir = runnersDirOverride ? resolveFilePath(runnersDirOverride) : dirname(bridgeScript(bridge));
  const files = BRIDGE_ARTIFACT_FILES[bridge] ?? [`${bridge}.js`];
  for (const file of files) {
    if (!existsSync(join(runnersDir, file))) {
      throw new Error(`artifact_boundary_invalid: missing bridge artifact file ${join(runnersDir, file)}`);
    }
  }
  const allowed = new Set(files);
  return computeArtifactManifestSha256(runnersDir, rel => allowed.has(rel));
}

function majorMinor(version: string): string | null {
  const m = /^(\d+)\.(\d+)(?:\.\d+.*)?$/.exec(version);
  return m ? `${m[1]}.${m[2]}` : null;
}

export function parseAdmissionRecord(raw: unknown, fallbackRunner?: string): AdmissionRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('admission entry must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const runner = typeof obj.runner === 'string' ? obj.runner : fallbackRunner;
  if (typeof runner !== 'string' || !SLUG_RE.test(runner) || runner === '__proto__' || runner === 'constructor') {
    invalid(`invalid runner id: ${String(runner)}`);
  }
  if (typeof obj.bridge_version !== 'string' || !obj.bridge_version) {
    invalid(`${runner}.bridge_version must be a non-empty string`);
  }
  const suite = obj.suite === undefined ? DEFAULT_SUITE : obj.suite;
  if (typeof suite !== 'string' || !suite) {
    invalid(`${runner}.suite must be a non-empty string`);
  }
  if (typeof obj.suite_version !== 'string' || !majorMinor(obj.suite_version)) {
    invalid(`${runner}.suite_version must be a semver string`);
  }
  const protocolVersion = obj.protocol_version === undefined ? DEFAULT_PROTOCOL_VERSION : obj.protocol_version;
  if (typeof protocolVersion !== 'string' || !protocolVersion) {
    invalid(`${runner}.protocol_version must be a non-empty string`);
  }
  if (typeof obj.report_sha256 !== 'string' || !SHA256_RE.test(obj.report_sha256)) {
    invalid(`${runner}.report_sha256 must be a 64-char lowercase hex sha256`);
  }
  if (typeof obj.artifact_sha256 !== 'string' || !SHA256_RE.test(obj.artifact_sha256)) {
    invalid(`${runner}.artifact_sha256 must be a 64-char lowercase hex sha256`);
  }
  if (typeof obj.admitted_at !== 'string' || !Number.isFinite(Date.parse(obj.admitted_at))) {
    invalid(`${runner}.admitted_at must be a valid ISO timestamp`);
  }
  const expiresAt = obj.expires_at === undefined ? null : obj.expires_at;
  if (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)))) {
    invalid(`${runner}.expires_at must be null or a valid ISO timestamp`);
  }
  const status = obj.status === undefined ? 'admitted' : obj.status;
  if (status !== 'admitted' && status !== 'suspended') {
    invalid(`${runner}.status must be 'admitted' or 'suspended'`);
  }
  const profiles = obj.profiles === undefined ? ['core'] : obj.profiles;
  if (!Array.isArray(profiles) || profiles.some(p => typeof p !== 'string' || !p)) {
    invalid(`${runner}.profiles must be an array of strings`);
  }
  if (obj.report_path !== undefined && obj.report_path !== null && typeof obj.report_path !== 'string') {
    invalid(`${runner}.report_path must be string or null`);
  }
  if (obj.artifact_path !== undefined && obj.artifact_path !== null && typeof obj.artifact_path !== 'string') {
    invalid(`${runner}.artifact_path must be string or null`);
  }
  if (obj.native_version !== undefined && obj.native_version !== null && typeof obj.native_version !== 'string') {
    invalid(`${runner}.native_version must be string or null`);
  }
  if (obj.source !== undefined && obj.source !== null && typeof obj.source !== 'string') {
    invalid(`${runner}.source must be string or null`);
  }

  return {
    runner,
    bridge_version: obj.bridge_version,
    suite,
    suite_version: obj.suite_version,
    protocol_version: protocolVersion,
    report_sha256: obj.report_sha256,
    artifact_sha256: obj.artifact_sha256,
    profiles: [...profiles],
    admitted_at: obj.admitted_at,
    expires_at: expiresAt,
    status,
    ...(obj.report_path !== undefined ? { report_path: obj.report_path } : {}),
    ...(obj.artifact_path !== undefined ? { artifact_path: obj.artifact_path } : {}),
    ...(obj.native_version !== undefined ? { native_version: obj.native_version } : {}),
    ...(obj.source !== undefined ? { source: obj.source } : {}),
  };
}

export function parseAdmissionRegistry(value: unknown): AdmissionRecord[] {
  let items: AdmissionRecord[];
  if (Array.isArray(value)) {
    items = value.map(v => parseAdmissionRecord(v));
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.records)) {
      items = obj.records.map(v => parseAdmissionRecord(v));
    } else {
      items = Object.entries(obj).map(([k, v]) => parseAdmissionRecord(v, k));
    }
  } else {
    invalid('expected array, { records: [...] }, or object keyed by runner id');
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.runner)) invalid(`duplicate runner entry: ${item.runner}`);
    seen.add(item.runner);
  }
  return items;
}

export function loadAdmissionRegistry(env: NodeJS.ProcessEnv = process.env): AdmissionRecord[] | null {
  const file = env.MAC_ADMISSION_REGISTRY;
  if (!file) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolveFilePath(file), 'utf8'));
  } catch (e) {
    invalid(`MAC_ADMISSION_REGISTRY ${file}: ${(e as Error).message}`);
  }
  return parseAdmissionRegistry(parsed);
}

export function ensureAdmissionSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_admissions (
      runner TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

export function upsertAdmission(db: DatabaseSync, input: AdmissionRecordInput, now = Date.now()): AdmissionRecord {
  ensureAdmissionSchema(db);
  const record = parseAdmissionRecord(input);
  db.prepare('INSERT INTO runner_admissions(runner, payload, updated_at) VALUES (?,?,?) ON CONFLICT(runner) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at')
    .run(record.runner, JSON.stringify(record), now);
  return record;
}

export function getAdmission(db: DatabaseSync, runner: string): AdmissionRecord | null {
  ensureAdmissionSchema(db);
  const row = db.prepare('SELECT payload FROM runner_admissions WHERE runner=?').get(runner) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as AdmissionRecord) : null;
}

export function listAdmissions(db: DatabaseSync): AdmissionRecord[] {
  ensureAdmissionSchema(db);
  const rows = db.prepare('SELECT payload FROM runner_admissions ORDER BY runner ASC').all() as { payload: string }[];
  return rows.map(r => JSON.parse(r.payload) as AdmissionRecord);
}

export function deleteAdmission(db: DatabaseSync, runner: string): boolean {
  ensureAdmissionSchema(db);
  const result = db.prepare('DELETE FROM runner_admissions WHERE runner=?').run(runner);
  return Number(result.changes) > 0;
}

// Build an admission record from a mac.conformance-report/0.2 JSON object (§16.5).
export function admissionFromConformanceReport(
  report: unknown,
  options: {
    reportPath?: string | null;
    artifactPath?: string | null;
    expiresAt?: string | null;
    status?: 'admitted' | 'suspended';
  } = {},
): AdmissionRecord {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    invalid('conformance report must be an object');
  }
  const r = report as Record<string, unknown>;
  if (r.schema !== 'mac.conformance-report/0.2') invalid(`unsupported conformance report schema: ${String(r.schema)}`);
  if (r.suite !== DEFAULT_SUITE) invalid(`conformance report suite must be ${DEFAULT_SUITE}`);
  if (r.result !== 'pass') invalid(`conformance report result is not pass: ${String(r.result)}`);
  const subject = r.subject as Record<string, unknown> | undefined;
  if (!subject || typeof subject !== 'object' || typeof subject.runner_id !== 'string' || typeof subject.impl_version !== 'string') {
    invalid('conformance report missing subject.runner_id or subject.impl_version');
  }
  const reportSha = options.reportPath ? sha256File(options.reportPath) : sha256Hex(canonicalJson(report));
  const profiles = Array.isArray(r.profiles)
    ? [...new Set((r.profiles as { id?: unknown; status?: unknown }[]).filter(p => p.status === 'pass' && typeof p.id === 'string').map(p => p.id as string))]
    : ['core'];
  const admittedAt = typeof r.finished_at === 'string' && Number.isFinite(Date.parse(r.finished_at))
    ? r.finished_at
    : new Date().toISOString();

  return parseAdmissionRecord({
    runner: subject.runner_id,
    bridge_version: subject.impl_version,
    suite: r.suite,
    suite_version: r.suite_version,
    protocol_version: r.protocol_version,
    report_sha256: reportSha,
    artifact_sha256: subject.artifact_sha256,
    profiles: profiles.length ? profiles : ['core'],
    admitted_at: admittedAt,
    expires_at: options.expiresAt ?? null,
    status: options.status ?? 'admitted',
    report_path: options.reportPath ?? null,
    artifact_path: options.artifactPath ?? null,
    native_version: typeof subject.native_version === 'string' ? subject.native_version : null,
    source: 'conformance-report',
  });
}

// Build an admission record for one of the 2026-12-02 live-certified runners from docs/runner-certification.md.
export function admissionFromCertificationDoc(
  runner: string,
  options: {
    reportPath?: string;
    runnersDir?: string;
    artifactPath?: string | null;
    expiresAt?: string | null;
  } = {},
): AdmissionRecord {
  const spec = CERTIFIED_LIVE_RUNNERS_2026_12_02.find(s => s.runner === runner);
  if (!spec) {
    throw new Error(`runner_unadmitted: runner '${runner}' is not listed in 2026-12-02 live certification`);
  }
  const reportPath = options.reportPath ?? defaultCertificationDocPath();
  if (!existsSync(resolveFilePath(reportPath))) {
    throw new Error(`conformance_report_missing: certification document missing at ${reportPath}`);
  }
  const reportSha = sha256File(reportPath);
  const artifactSha = computeBridgeArtifactSha256(runner, options.artifactPath, options.runnersDir);
  return parseAdmissionRecord({
    runner: spec.runner,
    bridge_version: spec.bridge_version,
    suite: spec.suite,
    suite_version: spec.suite_version,
    protocol_version: spec.protocol_version,
    report_sha256: reportSha,
    artifact_sha256: artifactSha,
    profiles: spec.profiles,
    admitted_at: spec.admitted_at,
    expires_at: options.expiresAt ?? null,
    status: 'admitted',
    report_path: reportPath,
    artifact_path: options.artifactPath ?? null,
    source: '2026-12-02-live',
  });
}

export function defaultCertifiedAdmissions(options: {
  runners?: readonly string[];
  reportPath?: string;
  runnersDir?: string;
  expiresAt?: string | null;
} = {}): AdmissionRecord[] {
  const selected = options.runners ?? CERTIFIED_LIVE_RUNNERS_2026_12_02.map(s => s.runner);
  return selected.map(r => admissionFromCertificationDoc(r, {
    ...(options.reportPath ? { reportPath: options.reportPath } : {}),
    ...(options.runnersDir ? { runnersDir: options.runnersDir } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  }));
}

export function verifyRunnerAdmission(params: {
  runner: string;
  record: AdmissionRecord | null;
  runnerCap?: RunnerCapability | undefined;
  hostConfig?: HostConfig | undefined;
  expectedSuiteVersion?: string;
  expectedProtocolVersion?: string;
  now?: number;
  runnersDir?: string;
}): AdmissionCheckResult {
  const {
    runner,
    record,
    runnerCap,
    hostConfig,
    expectedSuiteVersion = DEFAULT_SUITE_VERSION,
    expectedProtocolVersion = runnerCap?.protocol_version ?? DEFAULT_PROTOCOL_VERSION,
    now = Date.now(),
    runnersDir,
  } = params;

  if (!record) {
    return {
      ok: false,
      code: 'runner_unadmitted',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' has no admission registry entry`,
    };
  }
  if (record.runner !== runner) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' admission entry identity '${record.runner}' does not match`,
    };
  }
  if (record.status === 'suspended') {
    return {
      ok: false,
      code: 'runner_admission_suspended',
      reason: 'suspended',
      message: `Runner '${runner}' admission is suspended`,
    };
  }
  if (record.expires_at !== null) {
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= now) {
      return {
        ok: false,
        code: 'runner_admission_expired',
        reason: 'admission_expired',
        message: `Runner '${runner}' admission expired at ${record.expires_at}`,
      };
    }
  }
  if (record.suite !== DEFAULT_SUITE) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' suite '${record.suite}' does not match expected '${DEFAULT_SUITE}'`,
    };
  }
  if (majorMinor(record.suite_version) !== majorMinor(expectedSuiteVersion)) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'suite_version_mismatch',
      message: `Runner '${runner}' suite_version '${record.suite_version}' does not match '${expectedSuiteVersion}'`,
    };
  }
  if (record.protocol_version !== expectedProtocolVersion) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'protocol_version_mismatch',
      message: `Runner '${runner}' protocol_version '${record.protocol_version}' does not match '${expectedProtocolVersion}'`,
    };
  }
  if (runnerCap) {
    if (runnerCap.admission.status !== 'admitted') {
      return {
        ok: false,
        code: 'runner_admission_suspended',
        reason: 'suspended',
        message: `Runner '${runner}' capability admission status is '${runnerCap.admission.status}'`,
      };
    }
    if (runnerCap.impl_version !== record.bridge_version) {
      return {
        ok: false,
        code: 'runner_admission_version_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' bridge_version '${record.bridge_version}' does not match capability impl_version '${runnerCap.impl_version}'`,
      };
    }
    if (runnerCap.admission.report_sha256 !== ZERO_SHA256 && runnerCap.admission.report_sha256 !== record.report_sha256) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'report_hash_mismatch',
        message: `Runner '${runner}' capability report_sha256 does not match registered report_sha256`,
      };
    }
    if (runnerCap.admission.artifact_sha256 !== ZERO_SHA256 && runnerCap.admission.artifact_sha256 !== record.artifact_sha256) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
        message: `Runner '${runner}' capability artifact_sha256 does not match registered artifact_sha256`,
      };
    }
  }
  if (record.report_sha256 === ZERO_SHA256 || record.artifact_sha256 === ZERO_SHA256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' admission contains placeholder zero sha256`,
    };
  }

  let bridge = runner;
  if (hostConfig) {
    try {
      bridge = bridgeOf(runner, hostConfig);
    } catch {
      if (!record.artifact_path) {
        return {
          ok: false,
          code: 'runner_unknown',
          reason: 'artifact_boundary_invalid',
          message: `Runner '${runner}' has no launchable bridge`,
        };
      }
    }
  }
  let actualArtifactSha: string;
  try {
    actualArtifactSha = computeBridgeArtifactSha256(bridge, record.artifact_path, runnersDir);
  } catch (err) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
      message: `Runner '${runner}' artifact verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (actualArtifactSha !== record.artifact_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' artifact_sha256 mismatch (expected ${actualArtifactSha}, registered ${record.artifact_sha256})`,
    };
  }

  if (record.report_path) {
    const resolvedReport = resolveFilePath(record.report_path);
    if (!existsSync(resolvedReport)) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'conformance_report_missing',
        message: `Runner '${runner}' certification report missing at ${record.report_path}`,
      };
    }
    const actualReportSha = sha256File(resolvedReport);
    if (actualReportSha !== record.report_sha256) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'report_hash_mismatch',
        message: `Runner '${runner}' report_sha256 mismatch (expected ${actualReportSha}, registered ${record.report_sha256})`,
      };
    }
  }

  return { ok: true, record };
}

function mergeFeatures(runner: RunnerCapability, account: AccountCapability): RunnerFeatures {
  return {
    read_only: { ...runner.features.read_only, ...(account.features_delta.read_only ?? {}) },
    usage: { ...runner.features.usage, ...(account.features_delta.usage ?? {}) },
    cancel: { ...runner.features.cancel, ...(account.features_delta.cancel ?? {}) },
    interaction: { ...runner.features.interaction, ...(account.features_delta.interaction ?? {}) },
    model_reporting: account.features_delta.model_reporting ?? runner.features.model_reporting,
    effort_reporting: account.features_delta.effort_reporting ?? runner.features.effort_reporting,
    limits: { ...runner.features.limits, ...(account.features_delta.limits ?? {}) },
    forbidden_enforcement: account.features_delta.forbidden_enforcement ?? runner.features.forbidden_enforcement,
  };
}

// Hydrate a RunnerCapability entry with verified hashes and metadata from an AdmissionRecord.
export function applyAdmissionRecord(cap: RunnerCapability, record: AdmissionRecord): RunnerCapability {
  const next = structuredClone(cap);
  next.impl_version = record.bridge_version;
  next.protocol_version = record.protocol_version;
  next.admission = {
    ...next.admission,
    status: record.status,
    suite: record.suite,
    suite_version: record.suite_version,
    protocol_version: record.protocol_version,
    report_sha256: record.report_sha256,
    artifact_sha256: record.artifact_sha256,
    profiles: [...record.profiles],
    admitted_at: record.admitted_at,
  };
  next.accounts = next.accounts.map(a => ({
    ...a,
    admission: {
      ...a.admission,
      status: record.status,
      features_sha256: a.admission.features_sha256 === ZERO_SHA256
        ? computeFeaturesSha256(record.protocol_version, mergeFeatures(next, a), [])
        : a.admission.features_sha256,
    },
  }));
  return next;
}
