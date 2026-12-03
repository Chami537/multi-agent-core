import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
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
  report_sha256: string;
  artifact_sha256: string;
  profiles: string[];
  admitted_at: string;
}

export const DEFAULT_SUITE = 'mac.runner';
export const DEFAULT_SUITE_VERSION = '0.2.0';
export const DEFAULT_PROTOCOL_VERSION = '0.2';
export const CERTIFIED_LIVE_DOC_SHA256 = '7443e1ad870e15209420b7b781f414786df1591e57b03986cf0c0660509a1739';
const SHA256_RE = /^[a-f0-9]{64}$/;
const ZERO_SHA256 = '0'.repeat(64);
const SLUG_RE = /^[\w-]+$/;

// Compiled files relative to dist/ root that constitute each bridge's executable artifact closure.
export const BRIDGE_ARTIFACT_FILES: Readonly<Record<string, readonly string[]>> = {
  claude: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/claude.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  codex: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/codex-map.js',
    'runners/codex.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  copilot: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/copilot-map.js',
    'runners/copilot.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  antigravity: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/antigravity-map.js',
    'runners/antigravity.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  fake: [
    'runners/fake.js',
    'runners/scenarios.js',
    'core/types.js',
  ],
};

// Live smoke certifications recorded in docs/runner-certification.md (2026-12-02, baseline main=776b28d).
// Both report_sha256 and artifact_sha256 are pinned to the certified 2026-12-02 artifacts so modified bridges
// cannot inherit the historical certification without re-running the conformance suite (§16.6).
export const CERTIFIED_LIVE_RUNNERS_2026_12_02: readonly LiveCertificationSpec[] = [
  {
    runner: 'claude',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: 'db79d5af67a0a13d387d55add9e2ded3d08202ff893da1576b82633849600787',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'codex',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '68b119cfbb8ed5ae00be2d465bfb025212a1255a67f2f11dc36e91d534a45000',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'antigravity',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '55f43e2db8af29307edd95bde9b4242394b99aa37eaea11eca1878ed32d9683f',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'copilot',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '8a754a24a31711b0fed07980be625a96beeff79cf3cc6ef7c7e7d094224da131',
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

function isWithinDir(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// Extract static ESM import/export and dynamic import() specifiers outside comments and string/template literals.
function extractModuleSpecifiers(code: string): string[] {
  const specifiers: string[] = [];
  const n = code.length;
  let i = 0;

  const skipQuoted = (quote: string): string => {
    let val = '';
    i++; // consume opening quote
    while (i < n) {
      const ch = code[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        i++;
        return val;
      }
      val += ch;
      i++;
    }
    return val;
  };

  const skipTemplate = (): void => {
    i++; // consume opening backtick
    while (i < n) {
      const ch = code[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        return;
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = code[i]!;
          if (c === '\'' || c === '"') skipQuoted(c);
          else if (c === '`') skipTemplate();
          else if (c === '/' && code[i + 1] === '/') {
            while (i < n && code[i] !== '\n') i++;
          } else if (c === '/' && code[i + 1] === '*') {
            i += 2;
            while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
            i += 2;
          } else {
            if (c === '{') depth++;
            else if (c === '}') depth--;
            i++;
          }
        }
        continue;
      }
      i++;
    }
  };

  const skipWhitespaceAndComments = (): void => {
    while (i < n) {
      const ch = code[i]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
      } else if (ch === '/' && code[i + 1] === '/') {
        while (i < n && code[i] !== '\n') i++;
      } else if (ch === '/' && code[i + 1] === '*') {
        i += 2;
        while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
        i += 2;
      } else {
        break;
      }
    }
  };

  const isIdentChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

  while (i < n) {
    const ch = code[i]!;
    if (ch === '\'' || ch === '"') {
      skipQuoted(ch);
      continue;
    }
    if (ch === '`') {
      skipTemplate();
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    const isImport = code.startsWith('import', i) && !isIdentChar(code[i - 1]) && !isIdentChar(code[i + 6]);
    const isExport = code.startsWith('export', i) && !isIdentChar(code[i - 1]) && !isIdentChar(code[i + 6]);
    if (isImport || isExport) {
      i += 6;
      skipWhitespaceAndComments();
      if (isImport && code[i] === '(') {
        i++;
        skipWhitespaceAndComments();
        const q = code[i];
        if (q === '\'' || q === '"') {
          const spec = skipQuoted(q);
          skipWhitespaceAndComments();
          if (code[i] === ')') specifiers.push(spec);
        }
        continue;
      }
      if (isImport && (code[i] === '\'' || code[i] === '"')) {
        specifiers.push(skipQuoted(code[i]!));
        continue;
      }
      // Scan until statement end or `from '<spec>'`
      while (i < n) {
        const c = code[i]!;
        if (c === ';' || c === '\n') {
          if (c === ';') i++;
          break;
        }
        if (c === '\'' || c === '"') {
          skipQuoted(c);
          continue;
        }
        if (c === '`') {
          skipTemplate();
          continue;
        }
        if (c === '/' && code[i + 1] === '/') {
          while (i < n && code[i] !== '\n') i++;
          continue;
        }
        if (c === '/' && code[i + 1] === '*') {
          i += 2;
          while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
          i += 2;
          continue;
        }
        if (c === '{') {
          i++;
          let depth = 1;
          while (i < n && depth > 0) {
            const ic = code[i]!;
            if (ic === '\'' || ic === '"') skipQuoted(ic);
            else if (ic === '{') { depth++; i++; }
            else if (ic === '}') { depth--; i++; }
            else i++;
          }
          continue;
        }
        if (code.startsWith('from', i) && !isIdentChar(code[i - 1]) && !isIdentChar(code[i + 4])) {
          i += 4;
          skipWhitespaceAndComments();
          const q = code[i];
          if (q === '\'' || q === '"') {
            specifiers.push(skipQuoted(q));
          }
          break;
        }
        if (isExport && (c === '=' || c === '(')) break;
        i++;
      }
      continue;
    }
    i++;
  }

  return specifiers;
}

function resolveBridgeArtifactClosure(
  bridge: string,
  runnersDirOverride?: string,
): { distRoot: string; realDistRoot: string; relFiles: Set<string>; absFiles: string[] } {
  const runnersDir = runnersDirOverride ? resolveFilePath(runnersDirOverride) : dirname(bridgeScript(bridge));
  const entryScript = join(runnersDir, `${bridge}.js`);
  if (!existsSync(entryScript) || !statSync(entryScript).isFile()) {
    throw new Error(`artifact_boundary_invalid: missing bridge artifact entrypoint ${entryScript}`);
  }
  const distRoot = basename(runnersDir) === 'runners' ? dirname(runnersDir) : runnersDir;
  if (!existsSync(distRoot) || !statSync(distRoot).isDirectory()) {
    throw new Error(`artifact_boundary_invalid: artifact root missing: ${distRoot}`);
  }
  const realDistRoot = realpathSync(distRoot);

  const queue: string[] = [entryScript];
  const expected = BRIDGE_ARTIFACT_FILES[bridge];
  if (expected) {
    for (const rel of expected) {
      const full = join(distRoot, rel);
      if (!existsSync(full) || !statSync(full).isFile()) {
        throw new Error(`artifact_boundary_invalid: missing bridge artifact file ${full}`);
      }
      queue.push(full);
    }
  }

  const visited = new Set<string>();
  const relFiles = new Set<string>();
  const absFiles: string[] = [];

  while (queue.length > 0) {
    const file = queue.pop()!;
    const realFile = realpathSync(file);
    if (visited.has(realFile)) continue;
    if (!isWithinDir(realDistRoot, realFile)) {
      throw new Error(`artifact_boundary_invalid: module ${file} escapes artifact root ${distRoot}`);
    }
    visited.add(realFile);
    const rel = relative(realDistRoot, realFile).split(/[\\/]/).join(posix.sep);
    relFiles.add(rel);
    absFiles.push(realFile);

    const code = readFileSync(realFile, 'utf8');
    for (const spec of extractModuleSpecifiers(code)) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error(`artifact_boundary_invalid: non-local module specifier '${spec}' in ${rel}`);
      }
      const target = resolve(dirname(realFile), spec);
      if (!existsSync(target) || !statSync(target).isFile()) {
        throw new Error(`artifact_boundary_invalid: missing imported module '${spec}' referenced by ${rel}`);
      }
      queue.push(target);
    }
  }

  return { distRoot, realDistRoot, relFiles, absFiles };
}

export function computeBridgeArtifactSha256(
  bridge: string,
  artifactPath?: string | null,
  runnersDirOverride?: string,
): string {
  const closure = resolveBridgeArtifactClosure(bridge, runnersDirOverride);
  if (artifactPath !== undefined && artifactPath !== null) {
    if (!artifactPath.trim()) {
      throw new Error('artifact_boundary_invalid: artifact_path must be a non-empty directory path');
    }
    const resolved = resolveFilePath(artifactPath);
    if (!existsSync(resolved)) {
      throw new Error(`artifact_boundary_invalid: artifact path missing: ${artifactPath}`);
    }
    const st = statSync(resolved);
    if (!st.isDirectory()) {
      throw new Error(`artifact_boundary_invalid: artifact_path must be a directory: ${artifactPath}`);
    }
    const realArtifactRoot = realpathSync(resolved);
    for (const absFile of closure.absFiles) {
      if (!isWithinDir(realArtifactRoot, absFile)) {
        throw new Error(
          `artifact_boundary_invalid: bridge artifact ${absFile} is outside registered artifact_path ${artifactPath}`,
        );
      }
    }
    return computeArtifactManifestSha256(resolved);
  }
  return computeArtifactManifestSha256(closure.distRoot, rel => closure.relFiles.has(rel));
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
// Requires a persisted report file on disk (reportPath) whose contents match the report object.
export function admissionFromConformanceReport(
  report: unknown,
  options: {
    reportPath?: string | null;
    artifactPath?: string | null;
    runnersDir?: string;
    expiresAt?: string | null;
    status?: 'admitted' | 'suspended';
  } = {},
): AdmissionRecord {
  if (typeof options.reportPath !== 'string' || !options.reportPath.trim()) {
    invalid('conformance_report_missing: reportPath is required');
  }
  const resolvedReportPath = resolveFilePath(options.reportPath);
  if (!existsSync(resolvedReportPath) || !statSync(resolvedReportPath).isFile()) {
    invalid(`conformance_report_missing: report file missing at ${options.reportPath}`);
  }
  const rawBytes = readFileSync(resolvedReportPath);
  let fileReport: unknown;
  try {
    fileReport = JSON.parse(rawBytes.toString('utf8'));
  } catch (e) {
    invalid(`conformance report at ${options.reportPath} is not valid JSON: ${(e as Error).message}`);
  }
  if (!fileReport || typeof fileReport !== 'object' || Array.isArray(fileReport)) {
    invalid('conformance report must be an object');
  }
  if (report !== undefined && report !== null && canonicalJson(fileReport) !== canonicalJson(report)) {
    invalid(`conformance report object does not match file contents at ${options.reportPath}`);
  }
  const r = fileReport as Record<string, unknown>;
  if (r.schema !== 'mac.conformance-report/0.2') invalid(`unsupported conformance report schema: ${String(r.schema)}`);
  if (r.suite !== DEFAULT_SUITE) invalid(`conformance report suite must be ${DEFAULT_SUITE}`);
  if (r.result !== 'pass') invalid(`conformance report result is not pass: ${String(r.result)}`);
  const subject = r.subject as Record<string, unknown> | undefined;
  if (
    !subject
    || typeof subject !== 'object'
    || Array.isArray(subject)
    || typeof subject.runner_id !== 'string'
    || typeof subject.impl_version !== 'string'
  ) {
    invalid('conformance report missing subject.runner_id or subject.impl_version');
  }
  if (typeof subject.artifact_sha256 !== 'string' || !SHA256_RE.test(subject.artifact_sha256)) {
    invalid('conformance report missing valid subject.artifact_sha256');
  }
  if (options.artifactPath !== undefined && options.artifactPath !== null || options.runnersDir || Object.hasOwn(BRIDGE_ARTIFACT_FILES, subject.runner_id)) {
    const actualArtifactSha = computeBridgeArtifactSha256(subject.runner_id, options.artifactPath, options.runnersDir);
    if (actualArtifactSha !== subject.artifact_sha256) {
      invalid(`conformance report subject.artifact_sha256 (${subject.artifact_sha256}) does not match artifact (${actualArtifactSha})`);
    }
  }
  if (!Array.isArray(r.profiles)) {
    invalid('conformance report missing profiles array');
  }
  const profileEntries = r.profiles as { id?: unknown; required?: unknown; status?: unknown }[];
  if (profileEntries.some(p => p && p.required === true && p.status !== 'pass')) {
    invalid('conformance report has failing required profile');
  }
  if (Array.isArray(r.cases) && (r.cases as { status?: unknown }[]).some(c => c && c.status === 'fail')) {
    invalid('conformance report has failing case');
  }
  const reportSha = sha256Hex(rawBytes);
  const profiles = [...new Set(profileEntries.filter(p => p.status === 'pass' && typeof p.id === 'string').map(p => p.id as string))];
  if (!profiles.includes('core')) {
    invalid('conformance report must pass core profile');
  }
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
    profiles,
    admitted_at: admittedAt,
    expires_at: options.expiresAt ?? null,
    status: options.status ?? 'admitted',
    report_path: options.reportPath,
    artifact_path: options.artifactPath ?? null,
    native_version: typeof subject.native_version === 'string' ? subject.native_version : null,
    source: 'conformance-report',
  });
}

// Build an admission record for one of the 2026-12-02 live-certified runners from docs/runner-certification.md.
// Refuses to re-bless modified artifacts or modified certification documents with the 2026-12-02 certification.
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
  if (reportSha !== spec.report_sha256) {
    throw new Error(
      `report_hash_mismatch: certification document at ${reportPath} (${reportSha}) does not match 2026-12-02 certification (${spec.report_sha256})`,
    );
  }
  const actualArtifactSha = computeBridgeArtifactSha256(runner, options.artifactPath, options.runnersDir);
  if (actualArtifactSha !== spec.artifact_sha256) {
    throw new Error(
      `artifact_changed: runner '${runner}' artifact (${actualArtifactSha}) changed since 2026-12-02 certification (${spec.artifact_sha256}); run conformance suite for a new report`,
    );
  }
  return parseAdmissionRecord({
    runner: spec.runner,
    bridge_version: spec.bridge_version,
    suite: spec.suite,
    suite_version: spec.suite_version,
    protocol_version: spec.protocol_version,
    report_sha256: spec.report_sha256,
    artifact_sha256: spec.artifact_sha256,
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

  if (typeof record.report_path !== 'string' || !record.report_path.trim()) {
    return {
      ok: false,
      code: 'runner_unadmitted',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' admission is missing conformance report_path`,
    };
  }
  const resolvedReport = resolveFilePath(record.report_path);
  if (!existsSync(resolvedReport) || !statSync(resolvedReport).isFile()) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' certification report missing at ${record.report_path}`,
    };
  }
  const rawReport = readFileSync(resolvedReport);
  const actualReportSha = sha256Hex(rawReport);
  if (actualReportSha !== record.report_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'report_hash_mismatch',
      message: `Runner '${runner}' report_sha256 mismatch (expected ${actualReportSha}, registered ${record.report_sha256})`,
    };
  }

  if (record.source === '2026-12-02-live') {
    const spec = CERTIFIED_LIVE_RUNNERS_2026_12_02.find(s => s.runner === runner);
    if (
      !spec
      || record.report_sha256 !== spec.report_sha256
      || record.artifact_sha256 !== spec.artifact_sha256
      || record.admitted_at !== spec.admitted_at
      || record.bridge_version !== spec.bridge_version
    ) {
      return {
        ok: false,
        code: 'runner_admission_identity_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' does not match pinned 2026-12-02 live certification`,
      };
    }
  } else {
    const contentFailure = verifyConformanceReportContent({
      runner,
      record,
      rawReport,
      runnerCap,
    });
    if (contentFailure) return contentFailure;
  }

  return { ok: true, record };
}

function verifyConformanceReportContent(params: {
  runner: string;
  record: AdmissionRecord;
  rawReport: Buffer;
  runnerCap?: RunnerCapability | undefined;
}): AdmissionCheckResult | null {
  const { runner, record, rawReport, runnerCap } = params;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawReport.toString('utf8'));
  } catch {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report at ${record.report_path} is not valid JSON`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report must be a JSON object`,
    };
  }
  const r = parsed as Record<string, unknown>;
  if (r.schema !== 'mac.conformance-report/0.2' || r.suite !== DEFAULT_SUITE) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report schema/suite mismatch (${String(r.schema)} / ${String(r.suite)})`,
    };
  }
  if (r.result !== 'pass') {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report result is '${String(r.result)}' (expected 'pass')`,
    };
  }
  if (r.protocol_version !== record.protocol_version) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'protocol_version_mismatch',
      message: `Runner '${runner}' conformance report protocol_version '${String(r.protocol_version)}' does not match '${record.protocol_version}'`,
    };
  }
  if (typeof r.suite_version !== 'string' || majorMinor(r.suite_version) !== majorMinor(record.suite_version)) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'suite_version_mismatch',
      message: `Runner '${runner}' conformance report suite_version '${String(r.suite_version)}' does not match '${record.suite_version}'`,
    };
  }
  const subject = r.subject as Record<string, unknown> | undefined;
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report missing subject`,
    };
  }
  if (subject.runner_id !== runner || subject.runner_id !== record.runner) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report subject.runner_id '${String(subject.runner_id)}' does not match`,
    };
  }
  if (subject.impl_version !== record.bridge_version) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report subject.impl_version '${String(subject.impl_version)}' does not match '${record.bridge_version}'`,
    };
  }
  if (subject.artifact_sha256 !== record.artifact_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' conformance report subject.artifact_sha256 does not match registered artifact_sha256`,
    };
  }
  if (!Array.isArray(r.profiles)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report missing profiles array`,
    };
  }
  const profileEntries = r.profiles as { id?: unknown; required?: unknown; status?: unknown }[];
  if (profileEntries.some(p => p && p.required === true && p.status !== 'pass')) {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report has failing required profile`,
    };
  }
  const passedProfiles = new Set(profileEntries.filter(p => p && p.status === 'pass' && typeof p.id === 'string').map(p => p.id as string));
  if (!passedProfiles.has('core') || record.profiles.some(p => !passedProfiles.has(p))) {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report missing passing required profiles`,
    };
  }
  if (r.cases !== undefined) {
    if (!Array.isArray(r.cases)) {
      return {
        ok: false,
        code: 'runner_admission_identity_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' conformance report cases must be an array`,
      };
    }
    if ((r.cases as { status?: unknown }[]).some(c => c && c.status === 'fail')) {
      return {
        ok: false,
        code: 'runner_admission_report_failed',
        reason: 'report_failed',
        message: `Runner '${runner}' conformance report contains failing case`,
      };
    }
  }
  if (Array.isArray(r.capability_classes) && r.capability_classes.length > 0 && runnerCap) {
    const classHashes = new Set(
      (r.capability_classes as { features_sha256?: unknown }[])
        .map(c => c?.features_sha256)
        .filter((h): h is string => typeof h === 'string'),
    );
    for (const acc of runnerCap.accounts.filter(a => a.admission.status === 'admitted')) {
      const expectedFeatSha = computeFeaturesSha256(record.protocol_version, mergeFeatures(runnerCap, acc), []);
      if (!classHashes.has(expectedFeatSha)) {
        return {
          ok: false,
          code: 'runner_admission_identity_mismatch',
          reason: 'report_identity_mismatch',
          message: `Runner '${runner}' account '${acc.id}' features_sha256 is not covered by conformance report capability_classes`,
        };
      }
    }
  }
  return null;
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
