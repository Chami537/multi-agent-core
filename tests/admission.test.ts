import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
} from '../dist/index.js';
import { defaultFakeCapabilities } from '../dist/api/capabilities.js';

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
    const rec = admissionFromConformanceReport(report);
    expect(rec.runner).toBe('claude');
    expect(rec.artifact_sha256).toBe(artifactSha);
    expect(rec.profiles).toEqual(['core', 'live']);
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

    // Custom artifact dir tampered after registration
    const artDir = makeTmpDir('mac-art-');
    writeFileSync(join(artDir, 'claude.js'), 'export const v = 1;\n');
    const customRec = admissionFromCertificationDoc('claude', { artifactPath: artDir });
    expect(verifyRunnerAdmission({ runner: 'claude', record: customRec, now }).ok).toBe(true);
    writeFileSync(join(artDir, 'claude.js'), 'export const v = 2;\n');
    expect(verifyRunnerAdmission({ runner: 'claude', record: customRec, now })).toMatchObject({
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
    });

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
});
