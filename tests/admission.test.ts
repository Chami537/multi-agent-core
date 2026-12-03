import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  admissionFromCertificationDoc,
  admissionFromConformanceReport,
  applyAdmissionRecord,
  computeArtifactManifestSha256,
  computeBridgeArtifactSha256,
  computeFeaturesSha256,
  defaultCertifiedAdmissions,
  deleteAdmission,
  getAdmission,
  listAdmissions,
  loadAdmissionRegistry,
  parseAdmissionRegistry,
  sha256File,
  Store,
  upsertAdmission,
  verifyRunnerAdmission,
  Runtime,
} from '../dist/index.js';
import { defaultFakeCapabilities } from '../dist/api/capabilities.js';
import { markerPreserver } from './helpers/runtime.js';

const temps: string[] = [];
function makeTmpDir(prefix = 'mac-adm-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Core Runner Admission Registry', () => {
  it('computes canonical §16.5 artifact manifest sha256 and detects content or permission changes', () => {
    const dir = makeTmpDir();
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'a.js'), 'console.log(1);\n');
    writeFileSync(join(dir, 'sub', 'b.js'), 'console.log(2);\n');
    const h1 = computeArtifactManifestSha256(dir);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(computeArtifactManifestSha256(dir)).toBe(h1);

    // Changing executable bit changes manifest
    chmodSync(join(dir, 'a.js'), 0o755);
    const hExec = computeArtifactManifestSha256(dir);
    expect(hExec).not.toBe(h1);

    // Changing file contents changes manifest
    writeFileSync(join(dir, 'sub', 'b.js'), 'console.log(3);\n');
    expect(computeArtifactManifestSha256(dir)).not.toBe(hExec);
  });

  it('registers all four 2026-12-02 live-certified runners from docs/runner-certification.md and bridge artifacts', () => {
    const records = defaultCertifiedAdmissions();
    expect(records.map(r => r.runner).sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot']);
    const docSha = sha256File(resolve('docs/runner-certification.md'));
    for (const rec of records) {
      expect(rec.bridge_version).toBe('0.1.0');
      expect(rec.suite).toBe('mac.runner');
      expect(rec.suite_version).toBe('0.2.0');
      expect(rec.protocol_version).toBe('0.2');
      expect(rec.report_sha256).toBe(docSha);
      expect(rec.artifact_sha256).toBe(computeBridgeArtifactSha256(rec.runner));
      expect(rec.artifact_sha256).not.toBe('0'.repeat(64));
      expect(verifyRunnerAdmission({ runner: rec.runner, record: rec })).toEqual({ ok: true, record: rec });
    }
  });

  it('persists admission entries in SQLite store without altering schema_versions', () => {
    const dir = makeTmpDir();
    const store = new Store(join(dir, 'state.sqlite'));
    try {
      const rec = admissionFromCertificationDoc('claude');
      store.transaction(() => upsertAdmission(store.db, rec));
      expect(getAdmission(store.db, 'claude')).toEqual(rec);
      expect(listAdmissions(store.db)).toEqual([rec]);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM schema_versions').get()).toEqual({ n: 1 });
      expect(deleteAdmission(store.db, 'claude')).toBe(true);
      expect(getAdmission(store.db, 'claude')).toBeNull();
    } finally {
      store.close();
    }
  });

  it('loads admission registry JSON via MAC_ADMISSION_REGISTRY and rejects malformed config', () => {
    const dir = makeTmpDir();
    const file = join(dir, 'admissions.json');
    const records = defaultCertifiedAdmissions({ runners: ['claude', 'codex'] });
    writeFileSync(file, JSON.stringify({ records }));
    const loaded = loadAdmissionRegistry({ MAC_ADMISSION_REGISTRY: file });
    expect(loaded).toEqual(records);

    // Map form keyed by runner id is also accepted
    const mapForm = parseAdmissionRegistry({
      claude: { ...records[0]!, runner: undefined },
    });
    expect(mapForm[0]?.runner).toBe('claude');

    const badFile = join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify([{ runner: 'claude', report_sha256: 'not-a-hash' }]));
    expect(() => loadAdmissionRegistry({ MAC_ADMISSION_REGISTRY: badFile })).toThrow('admission_registry_invalid');
  });

  it('builds valid record from mac.conformance-report/0.2 and hydrates capability admission hashes', () => {
    const artifactSha = computeBridgeArtifactSha256('claude');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: {
        runner_id: 'claude',
        impl_version: '0.1.0',
        native_version: '2.1.310',
        artifact_sha256: artifactSha,
        interpreter: { path: process.execPath, version: process.versions.node },
      },
      capability_classes: [],
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      review: [],
      live: null,
      trigger: null,
      result: 'pass',
      started_at: '2026-12-02T00:00:00.000Z',
      finished_at: '2026-12-02T00:05:00.000Z',
    };
    const dir = makeTmpDir('mac-report-');
    const reportPath = join(dir, 'claude-report.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    expect(() => admissionFromConformanceReport(report)).toThrow('conformance_report_missing');
    const rec = admissionFromConformanceReport(report, { reportPath });
    expect(rec.runner).toBe('claude');
    expect(rec.artifact_sha256).toBe(artifactSha);
    expect(rec.profiles).toEqual(['core', 'live']);
    expect(rec.report_path).toBe(reportPath);
    expect(verifyRunnerAdmission({ runner: 'claude', record: rec }).ok).toBe(true);

    const cap = structuredClone(defaultFakeCapabilities()[0]!);
    cap.id = 'claude';
    const hydrated = applyAdmissionRecord(cap, rec);
    expect(hydrated.admission.report_sha256).toBe(rec.report_sha256);
    expect(hydrated.admission.artifact_sha256).toBe(rec.artifact_sha256);
    expect(hydrated.accounts[0]!.admission.features_sha256).toBe(
      computeFeaturesSha256('0.2', hydrated.features, []),
    );
  });

  it('rejects missing, expired, hash-mismatched, tampered-artifact, version-mismatched, and suspended entries', () => {
    const now = Date.parse('2026-12-03T12:00:00.000Z');
    const base = admissionFromCertificationDoc('claude');

    const missing = verifyRunnerAdmission({ runner: 'claude', record: null, now });
    expect(missing).toMatchObject({ ok: false, code: 'runner_unadmitted', reason: 'conformance_report_missing' });

    const expired = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, expires_at: '2026-12-03T11:59:59.000Z' },
      now,
    });
    expect(expired).toMatchObject({ ok: false, code: 'runner_admission_expired', reason: 'admission_expired' });

    const forgedArtifactHash = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, artifact_sha256: 'f'.repeat(64) },
      now,
    });
    expect(forgedArtifactHash).toMatchObject({ ok: false, code: 'runner_admission_hash_mismatch', reason: 'artifact_changed' });

    const zeroHash = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, report_sha256: '0'.repeat(64) },
      now,
    });
    expect(zeroHash).toMatchObject({ ok: false, code: 'runner_admission_hash_mismatch' });

    const forgedReportHash = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, report_sha256: 'e'.repeat(64) },
      now,
    });
    expect(forgedReportHash).toMatchObject({ ok: false, code: 'runner_admission_hash_mismatch', reason: 'report_hash_mismatch' });

    // P33-F01: missing/null/empty report_path must NOT be accepted even with a non-zero or forged report_sha256
    for (const badPath of [null, undefined, '', '   ']) {
      expect(verifyRunnerAdmission({
        runner: 'claude',
        record: { ...base, report_path: badPath as string | null | undefined, report_sha256: 'e'.repeat(64) },
        now,
      })).toMatchObject({
        ok: false,
        code: 'runner_unadmitted',
        reason: 'conformance_report_missing',
      });
    }

    // P33-F01: report content must be validated (result=pass, schema, suite, subject.runner_id, impl_version, artifact_sha256)
    const repDir = makeTmpDir('mac-rep-content-');
    const writeReportAndCheck = (name: string, payload: unknown, overrides: Partial<typeof base> = {}) => {
      const p = join(repDir, name);
      writeFileSync(p, typeof payload === 'string' ? payload : JSON.stringify(payload));
      return verifyRunnerAdmission({
        runner: 'claude',
        record: {
          ...base,
          source: 'conformance-report',
          report_path: p,
          report_sha256: sha256File(p),
          ...overrides,
        },
        now,
      });
    };

    const validPayload = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: base.artifact_sha256 },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
    };
    expect(writeReportAndCheck('valid.json', validPayload).ok).toBe(true);

    // result=fail even with valid sha256 -> rejected
    expect(writeReportAndCheck('failed.json', { ...validPayload, result: 'fail' })).toMatchObject({
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
    });

    // wrong subject.runner_id -> rejected
    expect(writeReportAndCheck('wrong-subject.json', {
      ...validPayload,
      subject: { ...validPayload.subject, runner_id: 'other' },
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
    });

    // wrong subject.impl_version -> rejected
    expect(writeReportAndCheck('wrong-impl.json', {
      ...validPayload,
      subject: { ...validPayload.subject, impl_version: '9.9.9' },
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
    });

    // wrong subject.artifact_sha256 -> rejected
    expect(writeReportAndCheck('wrong-art.json', {
      ...validPayload,
      subject: { ...validPayload.subject, artifact_sha256: 'a'.repeat(64) },
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
    });

    // non-JSON file masquerading as conformance-report -> rejected
    expect(writeReportAndCheck('not-json.md', '# markdown report\n')).toMatchObject({
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
    });

    // failing case or failing required profile -> rejected
    expect(writeReportAndCheck('failed-case.json', {
      ...validPayload,
      cases: [{ id: 'RC-01', profile: 'core', status: 'fail' }],
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
    });

    // Copied dist artifact tampered after registration (bridge or any loaded core/host module)
    const tmpDist = makeTmpDir('mac-art-');
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const customRec = admissionFromCertificationDoc('claude', { runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record: customRec, runnersDir, now }).ok).toBe(true);
    for (const rel of ['runners/claude.js', 'core/types.js', 'host/logs.js', 'host/process.js']) {
      const target = join(tmpDist, rel);
      const original = readFileSync(target);
      writeFileSync(target, Buffer.concat([original, Buffer.from('\n// tampered\n')]));
      expect(verifyRunnerAdmission({ runner: 'claude', record: customRec, runnersDir, now })).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
      });
      writeFileSync(target, original);
    }

    // P33-F02: unrelated artifact directory, single-file artifact_path, or partial runners-only dir must be rejected
    const unrelatedDir = makeTmpDir('mac-unrelated-');
    writeFileSync(join(unrelatedDir, 'README'), 'not an executable bridge\n');
    expect(() => computeBridgeArtifactSha256('claude', unrelatedDir)).toThrow('artifact_boundary_invalid');
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, artifact_path: unrelatedDir },
      now,
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });

    const singleFile = join(unrelatedDir, 'claude.js');
    writeFileSync(singleFile, 'export const fake = true;\n');
    expect(() => computeBridgeArtifactSha256('claude', singleFile)).toThrow('artifact_boundary_invalid');
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, artifact_path: singleFile },
      now,
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });

    // runners/ subdirectory alone excludes core/types.js and host/* dependencies
    expect(() => computeBridgeArtifactSha256('claude', runnersDir, runnersDir)).toThrow('artifact_boundary_invalid');

    // P33-F03: admissionFromCertificationDoc must NOT re-bless a changed bridge with 2026-12-02 certification
    const claudeFile = join(runnersDir, 'claude.js');
    const origClaude = readFileSync(claudeFile, 'utf8');
    writeFileSync(claudeFile, `${origClaude}\n// changed bridge version without recertification\n`);
    expect(() => admissionFromCertificationDoc('claude', { runnersDir })).toThrow('artifact_changed');

    const newArtifactSha = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, artifact_sha256: newArtifactSha },
      runnersDir,
      now,
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
    });
    writeFileSync(claudeFile, origClaude);

    // Modified certification doc must also be rejected
    const fakeDoc = join(unrelatedDir, 'runner-certification.md');
    writeFileSync(fakeDoc, '# Forged certification\n');
    expect(() => admissionFromCertificationDoc('claude', { reportPath: fakeDoc })).toThrow('report_hash_mismatch');

    const wrongSuite = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, suite_version: '0.1.0' },
      now,
    });
    expect(wrongSuite).toMatchObject({ ok: false, code: 'runner_admission_version_mismatch', reason: 'suite_version_mismatch' });

    const suspended = verifyRunnerAdmission({
      runner: 'claude',
      record: { ...base, status: 'suspended' },
      now,
    });
    expect(suspended).toMatchObject({ ok: false, code: 'runner_admission_suspended', reason: 'suspended' });
  });

  it('enforces admission registry on Runtime.create, Runtime.start, and Runtime.dispatchOnce', async () => {
    const dir = makeTmpDir('mac-rt-adm-');
    const ws = join(dir, 'ws');
    const claudeHome = join(dir, 'claude-home');
    mkdirSync(ws, { recursive: true });
    mkdirSync(claudeHome, { recursive: true });

    const caps = defaultFakeCapabilities();
    const mkCap = (id: string) => {
      const c = structuredClone(caps[0]!);
      c.id = id;
      c.accounts[0]!.id = `${id}-live`;
      c.accounts[0]!.models[0]!.id = `${id}-model`;
      return c;
    };
    const allCaps = [mkCap('claude'), mkCap('codex'), mkCap('copilot'), mkCap('antigravity')];

    // 1) Without enforcement (default fake mode), Runtime.create behaves identically to baseline
    const unforced = new Runtime({ root: join(dir, 'rt-unforced'), preserve: markerPreserver });
    expect(unforced.admissionEnforced).toBe(false);
    expect(unforced.create({ workspace: ws }).runner).toBe('fake');
    unforced.close();

    // 2) With enforceAdmission=true and empty registry: all runners rejected at create, never falls back to fake
    const rt = new Runtime({
      root: join(dir, 'rt-enforced'),
      preserve: markerPreserver,
      enforceAdmission: true,
      runners: allCaps,
      hostConfig: {
        claude: { accounts: { 'claude-live': claudeHome } },
        codex: { accounts: { 'codex-live': claudeHome } },
        copilot: { accounts: { 'copilot-live': claudeHome } },
        antigravity: { accounts: { 'antigravity-live': claudeHome } },
      },
    });
    try {
      expect(() => rt.create({ runner: 'claude', account: 'claude-live', model: 'claude-model', workspace: ws }))
        .toThrow('runner_unadmitted');

      // 3) Forged hash rejected
      const claudeRec = admissionFromCertificationDoc('claude');
      rt.registerAdmission({ ...claudeRec, artifact_sha256: 'a'.repeat(64) });
      expect(() => rt.create({ runner: 'claude', account: 'claude-live', model: 'claude-model', workspace: ws }))
        .toThrow('runner_admission_hash_mismatch');

      // 4) Expired registration rejected
      rt.registerAdmission({ ...claudeRec, expires_at: '2020-01-01T00:00:00.000Z' });
      expect(() => rt.create({ runner: 'claude', account: 'claude-live', model: 'claude-model', workspace: ws }))
        .toThrow('runner_admission_expired');

      // 5) Register all 4 certified runners -> Runtime.create succeeds for all 4
      rt.registerAdmissions(defaultCertifiedAdmissions());
      for (const id of ['claude', 'codex', 'copilot', 'antigravity']) {
        const created = rt.create({ runner: id, account: `${id}-live`, model: `${id}-model`, workspace: ws });
        expect(created.runner).toBe(id);
      }

      // 6) If registration expires/invalidates after create, Runtime.start & dispatchOnce reject cleanly
      const claudeRun = rt.store.list().find(r => r.runner === 'claude')!;
      rt.registerAdmission({ ...claudeRec, expires_at: '2020-01-01T00:00:00.000Z' });
      expect(() => rt.start(claudeRun.id)).toThrow('runner_admission_expired');
      await rt.dispatchOnce();
      const failed = rt.store.get(claudeRun.id);
      expect(failed.state).toBe('failed');
      expect(failed.reason).toBe('launch_failed');
      expect(failed.reasonDetail).toMatchObject({ reason: 'runner_admission_expired' });
    } finally {
      rt.close();
    }

    // 7) Persisted admissions survive Runtime reopen
    const reopened = new Runtime({ root: join(dir, 'rt-enforced'), preserve: markerPreserver, enforceAdmission: true, runners: allCaps });
    try {
      expect(reopened.admissions().map(a => a.runner).sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot']);
      expect(() => reopened.create({ runner: 'claude', account: 'claude-live', model: 'claude-model', workspace: ws }))
        .toThrow('runner_admission_expired');
    } finally {
      reopened.close();
    }
  });

  it('tracks dynamic import() with options, template expressions, and multi-line imports, and rejects unresolvable dynamic imports (P33-F02)', () => {
    const setupIsolated = (name: string, bridgePrefix: string) => {
      const tmpDist = makeTmpDir(`mac-dyn-${name}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      const extraFile = join(runnersDir, 'closure-extra.js');
      const nestedFile = join(runnersDir, 'closure-nested.js');
      writeFileSync(extraFile, 'export const version = 1;\n');
      writeFileSync(nestedFile, 'export const nested = 1;\n');
      writeFileSync(bridgeFile, `${bridgePrefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
      const reportPath = join(tmpDist, 'report.json');
      const report = {
        schema: 'mac.conformance-report/0.2',
        suite: 'mac.runner',
        suite_version: '0.2.0',
        protocol_version: '0.2',
        subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
        profiles: [
          { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
          { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
        ],
        cases: [],
        result: 'pass',
        finished_at: '2026-12-03T00:00:00.000Z',
      };
      writeFileSync(reportPath, JSON.stringify(report));
      const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok).toBe(true);
      return { runnersDir, extraFile, nestedFile, shaBefore, record };
    };

    // 1) Control: plain literal dynamic import
    // 2) Second-argument dynamic import: import('./closure-extra.js', {}) and import attributes
    // 3) Template expression dynamic import: `${await import('./closure-extra.js')}`
    // 4) No-substitution template literal dynamic import: import(`./closure-extra.js`, {})
    // 5) Export object literal containing dynamic import & multiline named import
    for (const [label, prefix] of [
      ['literal-control', "await import('./closure-extra.js');"],
      ['import-options', "await import('./closure-extra.js', {});"],
      ['import-with-attrs', "await import('./closure-extra.js', { with: { type: 'javascript' } });"],
      ['template-expression', "const _probe = `${await import('./closure-extra.js')}`;"],
      ['template-literal-with-options', 'await import(`./closure-extra.js`, {});'],
      ['export-object-dynamic', "export const _dynObj = { load: () => import('./closure-extra.js', {}) };"],
      ['multiline-import', "import {\n  version\n}\nfrom './closure-extra.js';\nvoid version;"],
    ] as const) {
      const { runnersDir, extraFile, shaBefore, record } = setupIsolated(label, prefix);
      writeFileSync(extraFile, 'export const version = 2;\n');
      const shaAfter = computeBridgeArtifactSha256('claude', undefined, runnersDir);
      expect(shaAfter, `${label}: artifact hash must change`).not.toBe(shaBefore);
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
      });
    }

    // Nested dynamic import in second argument is also tracked
    const nestedCase = setupIsolated('nested-options', "await import('./closure-extra.js', { dep: await import('./closure-nested.js') });");
    writeFileSync(nestedCase.nestedFile, 'export const nested = 2;\n');
    expect(computeBridgeArtifactSha256('claude', undefined, nestedCase.runnersDir)).not.toBe(nestedCase.shaBefore);
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: nestedCase.record,
      runnersDir: nestedCase.runnersDir,
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
    });

    // Unresolvable/computed dynamic imports must NOT silently pass
    for (const [label, prefix] of [
      ['computed-concat', "await import('./closure-' + 'extra.js');"],
      ['template-interp-spec', "const name = 'extra'; await import(`./closure-${name}.js`);"],
      ['variable-spec', "const p = './closure-extra.js'; await import(p);"],
      ['node-module-create-require', "import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); req('./closure-extra.js');"],
      ['builtin-module-loader', "const m = process.getBuiltinModule('node:module'); void m;"],
    ] as const) {
      const tmpDist = makeTmpDir(`mac-unres-${label}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
        .toThrow('artifact_boundary_invalid');

      const base = admissionFromCertificationDoc('claude');
      expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_boundary_invalid',
      });
    }

    // String/template/comment decoys must not trigger false positives
    const decoyCase = setupIsolated(
      'decoy',
      'const a = "import(\'./nonexistent.js\')"; const b = `await import(unknownVar)`; // import(other)\n',
    );
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: decoyCase.record,
      runnersDir: decoyCase.runnersDir,
    }).ok).toBe(true);
  });

  it('tracks and rejects dynamic calls followed by a newline and standalone block (P33-F02)', () => {
    const setupIsolated = (name: string, bridgePrefix: string) => {
      const tmpDist = makeTmpDir(`mac-nlb-${name}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      const extraFile = join(runnersDir, 'closure-extra.js');
      writeFileSync(extraFile, 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${bridgePrefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
      const reportPath = join(tmpDist, 'report.json');
      const report = {
        schema: 'mac.conformance-report/0.2',
        suite: 'mac.runner',
        suite_version: '0.2.0',
        protocol_version: '0.2',
        subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
        profiles: [
          { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
          { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
        ],
        cases: [],
        result: 'pass',
        finished_at: '2026-12-03T00:00:00.000Z',
      };
      writeFileSync(reportPath, JSON.stringify(report));
      const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok).toBe(true);
      return { runnersDir, extraFile, shaBefore, record };
    };

    // Valid dynamic import with options followed by newline + standalone block must still track dependency
    for (const [label, prefix] of [
      ['options-newline-block', "await import('./closure-extra.js', {})\n{}"],
      ['literal-crlf-block', "await import('./closure-extra.js')\r\n{}"],
      ['literal-comment-nl-block', "await import('./closure-extra.js') /*\n*/ {}"],
    ] as const) {
      const { runnersDir, extraFile, shaBefore, record } = setupIsolated(label, prefix);
      writeFileSync(extraFile, 'export const version = 2;\n');
      expect(computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must change`).not.toBe(shaBefore);
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
      });
    }

    // Unresolvable dynamic calls followed by newline + standalone block must be rejected
    for (const [label, prefix] of [
      ['unres-import-nl-block', "const p = './closure-extra.js'; await import(p)\n{}"],
      ['empty-import-nl-block', "await import()\n{}"],
      ['unres-require-nl-block', "const p = './closure-extra.js'; require(p)\n{}"],
      ['loader-nl-block', "process.getBuiltinModule('node:module')\n{}"],
    ] as const) {
      const tmpDist = makeTmpDir(`mac-nlb-unres-${label}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
        .toThrow('artifact_boundary_invalid');
      const base = admissionFromCertificationDoc('claude');
      expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_boundary_invalid',
      });
    }

    // Same-line method definitions remain allowed decoys
    const methodDecoy = setupIsolated(
      'method-decoy',
      'const _m = { import(x) { return x; }, require(x) { return x; }, getBuiltinModule(x) { return x; } };',
    );
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: methodDecoy.record,
      runnersDir: methodDecoy.runnersDir,
    }).ok).toBe(true);
  });

  it.each([
    [
      'obj-newline-methods',
      "const _m = {\n  import(x)\n  {\n    return x;\n  },\n  require(x)\n  {\n    return x;\n  },\n  getBuiltinModule(x)\n  {\n    return x;\n  },\n  createRequire(x)\n  {\n    return x;\n  },\n  dlopen(x)\n  {\n    return x;\n  },\n};",
    ],
    [
      'obj-modifiers-comment-crlf-methods',
      "const _m = {\n  async import(x) /* body */\n  {\n    return x;\n  },\n  *require(x)\r\n  {\n    yield x;\n  },\n  get getBuiltinModule()\n  {\n    return 1;\n  },\n};",
    ],
    [
      'class-decl-newline-methods',
      "class _MethodHolder {\n  import(x)\n  {\n    return x;\n  }\n  static require(x)\n  {\n    return x;\n  }\n  async getBuiltinModule(x)\n  {\n    return x;\n  }\n}",
    ],
    [
      'class-expr-newline-methods',
      "const _MethodExpr = class {\n  x = 1\n  import(x)\n  {\n    return x;\n  }\n  static *require(x)\n  {\n    yield x;\n  }\n};",
    ],
    [
      'generator-fn-decl-newline',
      "function* require(x)\n{\n  yield x;\n}\nasync function* getBuiltinModule(x)\n{\n  yield x;\n}",
    ],
  ] as const)('allows legitimate newline method definitions without false rejection: %s (P33-F05)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-nlmethod-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    const reportPath = join(tmpDist, 'report.json');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    writeFileSync(reportPath, JSON.stringify(report));
    const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok, `${label}: must admit`).toBe(true);
  });

  it.each([
    ['method-default-param-dynamic', "const p = './closure-extra.js'; const _m = { import(x = import(p))\n{ return x; } };"],
    ['method-body-dynamic', "const p = './closure-extra.js'; const _m = { import(x)\n{ return import(p); } };"],
    ['fn-expr-body-nl-block', "const p = './closure-extra.js'; const _f = function() { import(p)\n{} };"],
    ['class-static-block-nl-block', "const p = './closure-extra.js'; class _C { static { require(p)\n{} } }"],
    ['obj-prop-value-dynamic', "const p = './closure-extra.js'; const _m = { a: import(p)\n};"],
  ] as const)('still rejects real dynamic calls around method/class/fn-expr contexts: %s (P33-F05)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-nlmethod-reject-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
      .toThrow('artifact_boundary_invalid');
    const base = admissionFromCertificationDoc('claude');
    expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });
  });

  it('treats / after expression } as division while preserving regex after block } (P33-F04)', () => {
    const setupIsolated = (name: string, bridgePrefix: string) => {
      const tmpDist = makeTmpDir(`mac-bdiv-${name}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      const extraFile = join(runnersDir, 'closure-extra.js');
      writeFileSync(extraFile, 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${bridgePrefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
      const reportPath = join(tmpDist, 'report.json');
      const report = {
        schema: 'mac.conformance-report/0.2',
        suite: 'mac.runner',
        suite_version: '0.2.0',
        protocol_version: '0.2',
        subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
        profiles: [
          { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
          { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
        ],
        cases: [],
        result: 'pass',
        finished_at: '2026-12-03T00:00:00.000Z',
      };
      writeFileSync(reportPath, JSON.stringify(report));
      const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok).toBe(true);
      return { runnersDir, extraFile, shaBefore, record };
    };

    // Valid dynamic import following object expression division must be tracked in closure
    const tracked = setupIsolated('obj-div-literal', "const _q = {} / (await import('./closure-extra.js'), 1) / 2;");
    writeFileSync(tracked.extraFile, 'export const version = 2;\n');
    expect(computeBridgeArtifactSha256('claude', undefined, tracked.runnersDir)).not.toBe(tracked.shaBefore);
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: tracked.record,
      runnersDir: tracked.runnersDir,
    })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
    });

    // Unresolvable dynamic imports after } / division or after block } /regex/ must all be rejected
    for (const [label, prefix] of [
      ['obj-div-computed', "const p = './closure-extra.js'; const _q = {} / (await import(p), 1) / 2;"],
      ['obj-props-div-computed', "const p = './closure-extra.js'; const _q = { a: 1 } / (await import(p), 1) / 2;"],
      ['fn-expr-div-computed', "const p = './closure-extra.js'; const _q = function() {} / (await import(p), 1) / 2;"],
      ['class-expr-div-computed', "const p = './closure-extra.js'; const _q = class {} / (await import(p), 1) / 2;"],
      ['ternary-obj-div-computed', "const p = './closure-extra.js'; const _q = true ? 1 : {} / (await import(p), 1) / 2;"],
      ['if-block-regex-quote', "if (false) {} /'/.test(\"'\"); const p = './closure-extra.js'; await import(p);"],
      ['fn-decl-regex-quote', "function _fn() {} /'/.test(\"'\"); const p = './closure-extra.js'; await import(p);"],
      ['if-stmt-regex-quote', "if (true) /'/.test(\"'\"); const p = './closure-extra.js'; await import(p);"],
      ['arrow-block-regex-quote', "const _arrow = () => {}\n/'/.test(\"'\"); const p = './closure-extra.js'; await import(p);"],
    ] as const) {
      const tmpDist = makeTmpDir(`mac-bdiv-unres-${label}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
        .toThrow('artifact_boundary_invalid');
      const base = admissionFromCertificationDoc('claude');
      expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_boundary_invalid',
      });
    }

    // Legitimate division after {} and regex after block {} remain allowed
    const decoy = setupIsolated(
      'brace-div-and-block-regex-decoy',
      "const _q = {} / 2;\nif (false) {} /import\\(p\\)/.test('x');",
    );
    expect(verifyRunnerAdmission({
      runner: 'claude',
      record: decoy.record,
      runnersDir: decoy.runnersDir,
    }).ok).toBe(true);
  });

  it('tracks literal dynamic import after {} division inside template interpolation (P33-F04)', () => {
    const tmpDist = makeTmpDir('mac-tpl-bdiv-literal-');
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    const extraFile = join(runnersDir, 'closure-extra.js');
    writeFileSync(extraFile, 'export const version = 1;\n');
    writeFileSync(
      bridgeFile,
      `const _t = \`\${ {} / (await import('./closure-extra.js'), 1) / 2 }\`;\n${readFileSync(bridgeFile, 'utf8')}`,
    );
    const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    const reportPath = join(tmpDist, 'report.json');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    writeFileSync(reportPath, JSON.stringify(report));
    const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok).toBe(true);

    writeFileSync(extraFile, 'export const version = 2;\n');
    expect(computeBridgeArtifactSha256('claude', undefined, runnersDir)).not.toBe(shaBefore);
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
    });
  });

  it.each([
    ['tpl-head-obj-div-computed', "const p = './closure-extra.js'; const _t = `${ {} / (await import(p), 1) / 2 }`;"],
    ['tpl-middle-obj-div-computed', "const p = './closure-extra.js'; const _t = `${ 1 }${ {} / (await import(p), 1) / 2 }`;"],
    ['tpl-head-obj-props-div-computed', "const p = './closure-extra.js'; const _t = `${ { a: 1 } / (await import(p), 1) / 2 }`;"],
    ['tpl-head-fn-expr-div-computed', "const p = './closure-extra.js'; const _t = `${ function() {} / (await import(p), 1) / 2 }`;"],
    ['tpl-head-class-expr-div-computed', "const p = './closure-extra.js'; const _t = `${ class {} / (await import(p), 1) / 2 }`;"],
    ['tpl-head-regex-quote', "const _t = `${ /'/ }`; const p = './closure-extra.js'; await import(p);"],
  ] as const)('rejects unresolvable dynamic import in template interpolation: %s (P33-F04)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-tpl-bdiv-unres-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
      .toThrow('artifact_boundary_invalid');
    const base = admissionFromCertificationDoc('claude');
    expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });
  });

  it('allows legitimate template interpolation with object division and regex decoy (P33-F04)', () => {
    const tmpDist = makeTmpDir('mac-tpl-bdiv-decoy-');
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(
      bridgeFile,
      `const _t = \`\${ {} / 2 }\${ 1 }\${ /import\\(p\\)/ }\`;\n${readFileSync(bridgeFile, 'utf8')}`,
    );
    const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    const reportPath = join(tmpDist, 'report.json');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    writeFileSync(reportPath, JSON.stringify(report));
    const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok).toBe(true);
  });

  it('tracks literal dynamic import inside object/class methods named class (P33-F06)', () => {
    for (const [label, prefix] of [
      ['obj-method-class', "const _o = { class() { import('./closure-extra.js')\n{} } };"],
      ['obj-async-class', "const _o = { async class() { import('./closure-extra.js')\n{} } };"],
      ['obj-gen-class', "const _o = { *class() { import('./closure-extra.js')\n{} } };"],
      ['obj-getter-class', "const _o = { get class() { import('./closure-extra.js')\n{} } };"],
      ['obj-prop-class-sibling', "const _o = { class: 1, m() { import('./closure-extra.js')\n{} } };"],
      ['class-method-class', "class _C { class() { import('./closure-extra.js')\n{} } }"],
    ] as const) {
      const tmpDist = makeTmpDir(`mac-f06-lit-${label}-`);
      cpSync(resolve('dist'), tmpDist, { recursive: true });
      const runnersDir = join(tmpDist, 'runners');
      const bridgeFile = join(runnersDir, 'claude.js');
      const extraFile = join(runnersDir, 'closure-extra.js');
      writeFileSync(extraFile, 'export const version = 1;\n');
      writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
      const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
      const reportPath = join(tmpDist, 'report.json');
      const report = {
        schema: 'mac.conformance-report/0.2',
        suite: 'mac.runner',
        suite_version: '0.2.0',
        protocol_version: '0.2',
        subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
        profiles: [
          { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
          { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
        ],
        cases: [],
        result: 'pass',
        finished_at: '2026-12-03T00:00:00.000Z',
      };
      writeFileSync(reportPath, JSON.stringify(report));
      const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok, `${label}: initial admit`).toBe(true);

      writeFileSync(extraFile, 'export const version = 2;\n');
      expect(computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must change`).not.toBe(shaBefore);
      expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }), `${label}: verify must reject`).toMatchObject({
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
      });
    }
  });

  it.each([
    ['obj-method-class', "const p = './closure-extra.js'; const _o = { class() { import(p)\n{} } };"],
    ['obj-comma-method-class', "const p = './closure-extra.js'; const _o = { a: 1, class() { import(p)\n{} } };"],
    ['obj-async-method-class', "const p = './closure-extra.js'; const _o = { async class() { import(p)\n{} } };"],
    ['obj-gen-method-class', "const p = './closure-extra.js'; const _o = { *class() { import(p)\n{} } };"],
    ['obj-getter-class', "const p = './closure-extra.js'; const _o = { get class() { import(p)\n{} } };"],
    ['obj-setter-class', "const p = './closure-extra.js'; const _o = { set class(v) { import(p)\n{} } };"],
    ['obj-prop-class-sibling', "const p = './closure-extra.js'; const _o = { class: 1, m() { import(p)\n{} } };"],
    ['obj-prop-class-arrow', "const p = './closure-extra.js'; const _o = { class: () => { import(p)\n{} } };"],
    ['class-method-class', "const p = './closure-extra.js'; class _C { class() { import(p)\n{} } }"],
    ['class-static-method-class', "const p = './closure-extra.js'; class _C { static class() { import(p)\n{} } }"],
    ['class-private-method-class', "const p = './closure-extra.js'; class _C { #class() { import(p)\n{} } }"],
    ['class-field-class-asi-sibling', "const p = './closure-extra.js'; class _C { class = 1\n m() { import(p)\n{} } }"],
    ['obj-method-class-require', "const p = './closure-extra.js'; const _o = { class() { require(p)\n{} } };"],
    ['obj-method-class-builtin', "const _o = { class() { getBuiltinModule('node:module')\n{} } };"],
  ] as const)('rejects unresolvable dynamic calls inside methods named class: %s (P33-F06)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-f06-unres-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
      .toThrow('artifact_boundary_invalid');
    const base = admissionFromCertificationDoc('claude');
    expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });
  });

  it.each([
    ['obj-prop-class-expr-method', "const _o = { a: class { import(x)\n{ return x; } } };"],
    ['obj-class-key-class-expr-method', "const _o = { class: class { import(x)\n{ return x; } } };"],
    ['class-field-class-expr-method', "class _Outer { f = class { import(x)\n{ return x; } } }"],
    ['class-extends-call-method', "class _Ext extends (function(x) { return x; })(Object) { import(x)\n{ return x; } }"],
    ['obj-method-class-benign', "const _o = { class() { return 1; } };"],
  ] as const)('preserves legitimate class expressions and benign class-named methods: %s (P33-F06)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-f06-allow-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    const reportPath = join(tmpDist, 'report.json');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    writeFileSync(reportPath, JSON.stringify(report));
    const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok, `${label}: must admit`).toBe(true);
  });

  it.each([
    ['field-val-async-nl-body', "const async = 1; class _C { x = async\n import(x)\n{ return x; } }"],
    ['field-val-async-sameline-body', "const async = 1; class _C { x = async\n import(x) { return x; } }"],
    ['field-val-get-nl-body', "const get = 1; class _C { x = get\n import(x)\n{ return x; } }"],
    ['field-val-set-nl-body', "const set = 1; class _C { x = set\n import(x)\n{ return x; } }"],
    ['field-val-member-static-nl-body', "const _o = { static: 1 }; class _C { x = _o.static\n import(x)\n{ return x; } }"],
    ['field-val-expr-async-nl-body', "const async = 1; class _C { x = 1 + async\n import(x)\n{ return x; } }"],
    ['field-val-async-static-method', "const async = 1; class _C { x = async\n static import(x)\n{ return x; } }"],
    ['field-static-async-nl-method', "class _C { x = 1\n static async\n import(x)\n{ return x; } }"],
    ['field-static-nl-method', "class _C { x = 1\n static\n import(x)\n{ return x; } }"],
    ['field-async-star-nl-method', "class _C { x = 1\n async *import(x)\n{ yield x; } }"],
    ['field-val-member-await-nl-body', "const _o = { await: 1 }; class _C { x = _o.await\n import(x)\n{ return x; } }"],
  ] as const)('allows methods after class fields ending in modifier identifiers: %s (P33-F05)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-f05-allow-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    const shaBefore = computeBridgeArtifactSha256('claude', undefined, runnersDir);
    const reportPath = join(tmpDist, 'report.json');
    const report = {
      schema: 'mac.conformance-report/0.2',
      suite: 'mac.runner',
      suite_version: '0.2.0',
      protocol_version: '0.2',
      subject: { runner_id: 'claude', impl_version: '0.1.0', artifact_sha256: shaBefore },
      profiles: [
        { features_sha256: 'a'.repeat(64), id: 'core', required: true, status: 'pass' },
        { features_sha256: 'a'.repeat(64), id: 'live', required: true, status: 'pass' },
      ],
      cases: [],
      result: 'pass',
      finished_at: '2026-12-03T00:00:00.000Z',
    };
    writeFileSync(reportPath, JSON.stringify(report));
    const record = admissionFromConformanceReport(report, { reportPath, runnersDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record, runnersDir }).ok, `${label}: must admit`).toBe(true);
  });

  it.each([
    ['field-mul-import-nl-block', "const p = './closure-extra.js', a = 1; class _C { x = a\n *import(p)\n{} }"],
    ['field-async-same-line-import', "const p = './closure-extra.js', async = 1; class _C { x = async import(p)\n{} }"],
    ['field-get-same-line-import', "const p = './closure-extra.js', get = 1; class _C { x = get import(p)\n{} }"],
    ['field-member-get-same-line-import', "const p = './closure-extra.js', _o = { get: 1 }; class _C { x = _o.get import(p)\n{} }"],
    ['field-await-import-nl-block', "const p = './closure-extra.js'; class _C { x = await import(p)\n{} }"],
    ['field-async-method-body-dynamic', "const p = './closure-extra.js', async = 1; class _C { x = async\n import(x)\n{ return import(p); } }"],
  ] as const)('still rejects real dynamic calls around class field modifier boundaries: %s (P33-F05)', (label, prefix) => {
    const tmpDist = makeTmpDir(`mac-f05-reject-${label}-`);
    cpSync(resolve('dist'), tmpDist, { recursive: true });
    const runnersDir = join(tmpDist, 'runners');
    const bridgeFile = join(runnersDir, 'claude.js');
    writeFileSync(join(runnersDir, 'closure-extra.js'), 'export const version = 1;\n');
    writeFileSync(bridgeFile, `${prefix}\n${readFileSync(bridgeFile, 'utf8')}`);
    expect(() => computeBridgeArtifactSha256('claude', undefined, runnersDir), `${label}: hash must throw`)
      .toThrow('artifact_boundary_invalid');
    const base = admissionFromCertificationDoc('claude');
    expect(verifyRunnerAdmission({ runner: 'claude', record: base, runnersDir }), `${label}: verify must reject`).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
    });
  });
});
