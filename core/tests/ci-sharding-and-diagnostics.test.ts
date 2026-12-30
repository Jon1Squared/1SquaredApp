import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkUpstreamJobResults } from '../../scripts/check-ci-gate.mjs';
import { verifyCiShards } from '../../scripts/verify-ci-shards.mjs';
import { mergeB37Diagnostics } from '../../scripts/merge-b37-diagnostics.mjs';
import {
  checkB37Diagnostics,
  NESTED_CONNECTION_ALLOW_LIST,
} from '../../scripts/check-b37-diagnostics.mjs';
import { UNIT_TEST_FILES } from '../../scripts/vitest-unit-files.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S2-03: fail-closed CI gate, shard coverage, and B37 diagnostics checks', () => {
  describe('checkUpstreamJobResults', () => {
    it('passes only when every required upstream job succeeded', () => {
      expect(
        checkUpstreamJobResults({
          checks: 'success',
          'test-db': 'success',
          'build-and-containers': 'success',
          e2e: 'success',
        }),
      ).toEqual({ ok: true, errors: [] });
    });

    it('fails closed on failure, cancelled, skipped, empty, missing, or unknown states', () => {
      for (const bad of ['failure', 'cancelled', 'skipped', '', 'neutral']) {
        const res = checkUpstreamJobResults({
          checks: 'success',
          'test-db': bad,
          'build-and-containers': 'success',
          e2e: 'success',
        });
        expect(res.ok).toBe(false);
        expect(res.errors[0]).toContain('test-db');

        const e2eRes = checkUpstreamJobResults({
          checks: 'success',
          'test-db': 'success',
          'build-and-containers': 'success',
          e2e: bad,
        });
        expect(e2eRes.ok).toBe(false);
        expect(e2eRes.errors[0]).toContain('e2e');
      }
      expect(
        checkUpstreamJobResults({
          checks: 'success',
          'test-db': 'success',
          'build-and-containers': 'success',
        }).ok,
      ).toBe(false);
      expect(
        checkUpstreamJobResults({ checks: 'success', 'test-db': 'success', e2e: 'success' }).ok,
      ).toBe(false);
    });
  });

  describe('verifyCiShards', () => {
    function makeRepoWithFiles() {
      const root = makeTempDir('s203-repo-');
      writeFile(path.join(root, 'src/a.test.ts'), '');
      writeFile(path.join(root, 'core/tests/b.test.ts'), '');
      writeFile(path.join(root, 'core/tests/sharepoint-live.integration.test.ts'), '');
      return root;
    }

    function writeReport(dir: string, name: string, payload: unknown) {
      return writeFile(path.join(dir, name), JSON.stringify(payload));
    }

    it('passes when every disk file (including deliberately skipped file) appears exactly once', () => {
      const root = makeRepoWithFiles();
      const reportsDir = makeTempDir('s203-reports-');
      const r1 = writeReport(reportsDir, 'unit.json', {
        success: true,
        numTotalTests: 1,
        numFailedTests: 0,
        testResults: [
          {
            name: path.join(root, 'src/a.test.ts'),
            status: 'passed',
            assertionResults: [{ status: 'passed' }],
          },
        ],
      });
      const r2 = writeReport(reportsDir, 'shard-1.json', {
        success: true,
        numTotalTests: 2,
        numFailedTests: 0,
        testResults: [
          {
            name: path.join(root, 'core/tests/b.test.ts'),
            status: 'passed',
            assertionResults: [{ status: 'passed' }],
          },
          {
            name: path.join(root, 'core/tests/sharepoint-live.integration.test.ts'),
            status: 'passed',
            assertionResults: [{ status: 'skipped' }],
          },
        ],
      });
      const res = verifyCiShards({ repoRoot: root, reportPaths: [r1, r2] });
      expect(res.ok).toBe(true);
      expect(res.missingFiles).toEqual([]);
      expect(res.duplicateFiles).toEqual([]);
      expect(res.phantomFiles).toEqual([]);
    });

    it('fails closed on missing, empty, unreadable, or corrupt report files', () => {
      const root = makeRepoWithFiles();
      const reportsDir = makeTempDir('s203-reports-bad-');
      const missingPath = path.join(reportsDir, 'does-not-exist.json');
      const emptyPath = writeFile(path.join(reportsDir, 'empty.json'), '');
      const corruptPath = writeFile(path.join(reportsDir, 'corrupt.json'), '{not-json');
      const dirAsPath = makeTempDir('s203-dir-report-');

      for (const p of [missingPath, emptyPath, corruptPath, dirAsPath]) {
        expect(verifyCiShards({ repoRoot: root, reportPaths: [p] }).ok).toBe(false);
      }
      expect(verifyCiShards({ repoRoot: root, reportPaths: [] }).ok).toBe(false);
    });

    it('fails on missing disk file, missing skipped file, duplicate file, zero-test shard, and failed test', () => {
      const root = makeRepoWithFiles();
      const reportsDir = makeTempDir('s203-reports-cases-');

      // Missing deliberately skipped file
      const missingSkipped = writeReport(reportsDir, 'missing-skip.json', {
        success: true,
        numTotalTests: 2,
        numFailedTests: 0,
        testResults: [
          { name: path.join(root, 'src/a.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/b.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
        ],
      });
      const resMissing = verifyCiShards({ repoRoot: root, reportPaths: [missingSkipped] });
      expect(resMissing.ok).toBe(false);
      expect(resMissing.missingFiles).toEqual(['core/tests/sharepoint-live.integration.test.ts']);

      // Duplicate file across reports
      const dup1 = writeReport(reportsDir, 'dup1.json', {
        success: true,
        numTotalTests: 2,
        numFailedTests: 0,
        testResults: [
          { name: path.join(root, 'src/a.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/b.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
        ],
      });
      const dup2 = writeReport(reportsDir, 'dup2.json', {
        success: true,
        numTotalTests: 2,
        numFailedTests: 0,
        testResults: [
          { name: path.join(root, 'core/tests/b.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/sharepoint-live.integration.test.ts'), status: 'passed', assertionResults: [{ status: 'skipped' }] },
        ],
      });
      const resDup = verifyCiShards({ repoRoot: root, reportPaths: [dup1, dup2] });
      expect(resDup.ok).toBe(false);
      expect(resDup.duplicateFiles).toEqual([{ file: 'core/tests/b.test.ts', count: 2 }]);

      // Empty/zero-test shard
      const emptyShard = writeReport(reportsDir, 'empty-shard.json', {
        success: true,
        numTotalTests: 0,
        numFailedTests: 0,
        testResults: [],
      });
      const allValid = writeReport(reportsDir, 'all-valid.json', {
        success: true,
        numTotalTests: 3,
        numFailedTests: 0,
        testResults: [
          { name: path.join(root, 'src/a.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/b.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/sharepoint-live.integration.test.ts'), status: 'passed', assertionResults: [{ status: 'skipped' }] },
        ],
      });
      expect(verifyCiShards({ repoRoot: root, reportPaths: [allValid, emptyShard] }).ok).toBe(false);

      // Failed test
      const failedReport = writeReport(reportsDir, 'failed.json', {
        success: false,
        numTotalTests: 3,
        numFailedTests: 1,
        testResults: [
          { name: path.join(root, 'src/a.test.ts'), status: 'failed', assertionResults: [{ status: 'failed' }] },
          { name: path.join(root, 'core/tests/b.test.ts'), status: 'passed', assertionResults: [{ status: 'passed' }] },
          { name: path.join(root, 'core/tests/sharepoint-live.integration.test.ts'), status: 'passed', assertionResults: [{ status: 'skipped' }] },
        ],
      });
      expect(verifyCiShards({ repoRoot: root, reportPaths: [failedReport] }).ok).toBe(false);
    });
  });

  describe('mergeB37Diagnostics and checkB37Diagnostics', () => {
    function writeShard(
      base: string,
      name: string,
      fileReports: Array<{
        file: string;
        nested: Array<{ repositoryClass: string; repositoryMethod: string; reason: string; count: number; topFrame?: string }>;
        overflow?: number;
        stalls?: Array<Record<string, unknown>>;
      }>,
    ) {
      const dir = path.join(base, name);
      let totalNested = 0;
      for (const fr of fileReports) {
        const count = fr.nested.reduce((s, n) => s + n.count, 0);
        totalNested += count;
        writeFile(
          path.join(dir, 'files', `${fr.file.replace(/[^a-zA-Z0-9._-]+/g, '__')}.json`),
          JSON.stringify({
            file: fr.file,
            fileDurationMs: 100,
            nestedAcquisitionCount: count,
            nestedAcquisitionOverflowCount: fr.overflow ?? 0,
            nestedAcquisitionSummary: fr.nested.map((n) => ({
              repositoryClass: n.repositoryClass,
              repositoryMethod: n.repositoryMethod,
              reason: n.reason,
              topFrame: n.topFrame ?? 'Repo.method (core/src/tenancy/repo.ts:999:1)',
              count: n.count,
              tenantIds: ['tenant-a'],
              testNames: ['test'],
              sampleStack: [],
            })),
            stallSnapshots: fr.stalls ?? [],
            slowestTests: [],
          }),
        );
      }
      writeFile(
        path.join(dir, 'summary.json'),
        JSON.stringify({
          filesRecorded: fileReports.length,
          totalNestedAcquisitions: totalNested,
          totalStallSnapshots: 0,
          stallSnapshots: [],
          runnerInfo: { cpuCount: 4 },
        }),
      );
      return dir;
    }

    it('merges 3 shards and passes on the exact 14-count / 9-entry allow-list regardless of line numbers', () => {
      const base = makeTempDir('s203-b37-ok-');
      const byFile = new Map<string, Array<{ repositoryClass: string; repositoryMethod: string; reason: string; count: number }>>();
      for (const entry of NESTED_CONNECTION_ALLOW_LIST) {
        const list = byFile.get(entry.file) ?? [];
        list.push({
          repositoryClass: entry.repositoryClass,
          repositoryMethod: entry.repositoryMethod,
          reason: entry.reason,
          count: entry.maxCount,
        });
        byFile.set(entry.file, list);
      }
      const files = Array.from(byFile.entries()).map(([file, nested]) => ({ file, nested }));
      const s1 = writeShard(base, 'shard-1', [files[0]!]);
      const s2 = writeShard(base, 'shard-2', [files[1]!]);
      const s3 = writeShard(base, 'shard-3', files.slice(2));
      const outDir = path.join(base, 'merged');

      const merged = mergeB37Diagnostics({ shardDirs: [s1, s2, s3], outputDir: outDir });
      expect(merged.ok).toBe(true);
      expect(merged.summary!.totalNestedAcquisitions).toBe(14);
      expect(merged.summary!.totalStallSnapshots).toBe(0);

      const check = checkB37Diagnostics({ summaryPath: path.join(outDir, 'summary.json') });
      expect(check).toEqual({ ok: true, errors: [] });
    });

    it('fails closed on missing/empty/corrupt shard dirs, corrupt stalls.ndjson, and duplicate files', () => {
      const base = makeTempDir('s203-b37-bad-');
      const emptyDir = path.join(base, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      const missingDir = path.join(base, 'missing');
      const outDir = path.join(base, 'merged');

      expect(mergeB37Diagnostics({ shardDirs: [missingDir], outputDir: outDir }).ok).toBe(false);
      expect(mergeB37Diagnostics({ shardDirs: [emptyDir], outputDir: outDir }).ok).toBe(false);

      const badStall = writeShard(base, 'bad-stall', [{ file: 'core/tests/x.test.ts', nested: [] }]);
      writeFile(path.join(badStall, 'stalls.ndjson'), '{bad json\n');
      expect(mergeB37Diagnostics({ shardDirs: [badStall], outputDir: outDir }).ok).toBe(false);

      const dupA = writeShard(base, 'dup-a', [{ file: 'core/tests/x.test.ts', nested: [] }]);
      const dupB = writeShard(base, 'dup-b', [{ file: 'core/tests/x.test.ts', nested: [] }]);
      expect(mergeB37Diagnostics({ shardDirs: [dupA, dupB], outputDir: outDir }).ok).toBe(false);
    });

    it('fails checkB37Diagnostics on stalls, overflow, new site, exceeded count, mismatched total, or missing/empty summary', () => {
      const base = makeTempDir('s203-b37-check-');
      expect(checkB37Diagnostics({ summaryPath: path.join(base, 'missing.json') }).ok).toBe(false);
      const emptyPath = writeFile(path.join(base, 'empty.json'), '');
      expect(checkB37Diagnostics({ summaryPath: emptyPath }).ok).toBe(false);

      const writeSum = (name: string, obj: Record<string, unknown>) =>
        writeFile(path.join(base, name), JSON.stringify(obj));

      // Stall > 0
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('stall.json', {
            filesRecorded: 1,
            totalStallSnapshots: 1,
            stallSnapshots: [{ file: 'a', testName: 'b' }],
            totalNestedAcquisitions: 0,
            totalNestedAcquisitionOverflowCount: 0,
            nestedSitesByFile: [],
          }),
        }).ok,
      ).toBe(false);

      // Overflow > 0
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('overflow.json', {
            filesRecorded: 1,
            totalStallSnapshots: 0,
            stallSnapshots: [],
            totalNestedAcquisitions: 0,
            totalNestedAcquisitionOverflowCount: 2,
            nestedSitesByFile: [],
          }),
        }).ok,
      ).toBe(false);

      // Unlisted site
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('new-site.json', {
            filesRecorded: 1,
            totalStallSnapshots: 0,
            stallSnapshots: [],
            totalNestedAcquisitions: 1,
            totalNestedAcquisitionOverflowCount: 0,
            nestedSitesByFile: [
              {
                repositoryClass: 'TenantMatterRepository',
                repositoryMethod: 'getMatterById',
                reason: 'autonomous',
                file: 'core/tests/new.test.ts',
                count: 1,
              },
            ],
          }),
        }).ok,
      ).toBe(false);

      // Allowed site exceeding maxCount
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('exceeded.json', {
            filesRecorded: 1,
            totalStallSnapshots: 0,
            stallSnapshots: [],
            totalNestedAcquisitions: 5,
            totalNestedAcquisitionOverflowCount: 0,
            nestedSitesByFile: [
              {
                repositoryClass: 'TenantIntakeQuoteRepository',
                repositoryMethod: 'getQuoteById',
                reason: 'different_pool_manager',
                file: 'core/tests/scoped-queries-s102a.test.ts',
                count: 5,
              },
            ],
          }),
        }).ok,
      ).toBe(false);

      // Mismatched total
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('mismatch.json', {
            filesRecorded: 1,
            totalStallSnapshots: 0,
            stallSnapshots: [],
            totalNestedAcquisitions: 99,
            totalNestedAcquisitionOverflowCount: 0,
            nestedSitesByFile: [],
          }),
        }).ok,
      ).toBe(false);

      // Zero files recorded
      expect(
        checkB37Diagnostics({
          summaryPath: writeSum('zero-files.json', {
            filesRecorded: 0,
            totalStallSnapshots: 0,
            stallSnapshots: [],
            totalNestedAcquisitions: 0,
            totalNestedAcquisitionOverflowCount: 0,
            nestedSitesByFile: [],
          }),
        }).ok,
      ).toBe(false);
    });
  });

  describe('UNIT_TEST_FILES allow-list integrity', () => {
    it('contains only existing unique .test.ts paths', () => {
      const repoRoot = process.cwd();
      expect(UNIT_TEST_FILES.length).toBeGreaterThan(0);
      expect(new Set(UNIT_TEST_FILES).size).toBe(UNIT_TEST_FILES.length);
      for (const rel of UNIT_TEST_FILES) {
        expect(rel.endsWith('.test.ts'), rel).toBe(true);
        expect(fs.existsSync(path.join(repoRoot, rel)), rel).toBe(true);
      }
    });
  });
});
