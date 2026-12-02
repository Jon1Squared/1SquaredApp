import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import '../../core/src/tenancy/pgNodePreload';
import {
  captureStallDiagnosticSnapshot,
  clearNestedConnectionAcquisitions,
  getGlobalTenantPostgresPoolManager,
  getNestedConnectionAcquisitions,
  getNestedConnectionOverflowCount,
  isNestedTxDiagnosticsEnabled,
  isStallDiagnosticsEnabled,
  setDiagnosticTestContext,
  summariseNestedConnectionAcquisitions,
  type StallDiagnosticSnapshot,
} from '@platform/core';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { testDataResetContext } from './testTenantContexts';

const STALL_THRESHOLD_MS = 10_000;

function resolveRelativeTestFile(rawPath?: string): string {
  const target = rawPath || expect.getState().testPath || 'unknown';
  return path.relative(process.cwd(), target).replace(/\\/g, '/') || target;
}

function getDiagnosticsOutputDir(): string {
  return (
    process.env.PLATFORM_DIAG_OUTPUT_DIR?.trim() ||
    path.resolve(process.cwd(), 'test-results', 'b37-diagnostics')
  );
}

const diagEnabled = isNestedTxDiagnosticsEnabled() || isStallDiagnosticsEnabled();
const fileStartMs = Date.now();
const fileStallSnapshots: StallDiagnosticSnapshot[] = [];
const fileTestDurations: Array<{ readonly testName: string; readonly durationMs: number }> = [];

let activeTestTimer: ReturnType<typeof setTimeout> | null = null;
let activeTestStartedMs = 0;
let activeTestFile = '';
let activeTestName = '';
let activeCapturePromise: Promise<void> | null = null;

function appendStallRecordCrashSafe(snapshot: StallDiagnosticSnapshot): void {
  try {
    const outDir = getDiagnosticsOutputDir();
    fs.mkdirSync(outDir, { recursive: true });
    fs.appendFileSync(
      path.join(outDir, 'stalls.ndjson'),
      `${JSON.stringify(snapshot)}\n`,
      'utf8',
    );
  } catch {
    // Best-effort diagnostics only.
  }
}

function startStallWatchdog(file: string, testName: string): void {
  if (!isStallDiagnosticsEnabled()) {
    return;
  }
  const startedMs = Date.now();
  activeTestStartedMs = startedMs;
  activeCapturePromise = null;
  activeTestTimer = setTimeout(() => {
    activeCapturePromise = (async () => {
      try {
        const snapshot = await captureStallDiagnosticSnapshot({
          file,
          testName,
          elapsedMs: Date.now() - startedMs,
        });
        fileStallSnapshots.push(snapshot);
        appendStallRecordCrashSafe(snapshot);
        console.error(
          `[B37-STALL] ${JSON.stringify({
            file: snapshot.file,
            testName: snapshot.testName,
            elapsedMs: snapshot.elapsedMs,
            poolCount: snapshot.pools.length,
            waitingPools: snapshot.pools.filter((p) => p.waitingCount > 0),
            pgActiveCount: snapshot.pgActivity.length,
            pgLockPairCount: snapshot.pgLockPairs.length,
            pgBouncerWaiting: snapshot.pgBouncerPools.filter((p) => p.clWaiting > 0),
          })}`,
        );
      } catch {
        // Never allow diagnostic errors to fail or hang a test.
      }
    })();
  }, STALL_THRESHOLD_MS);
  if (typeof activeTestTimer.unref === 'function') {
    activeTestTimer.unref();
  }
}

async function stopStallWatchdog(recordDuration: boolean): Promise<void> {
  if (activeTestTimer) {
    clearTimeout(activeTestTimer);
    activeTestTimer = null;
  }
  if (activeCapturePromise) {
    await Promise.race([
      activeCapturePromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 4_000);
        if (typeof t.unref === 'function') t.unref();
      }),
    ]);
    activeCapturePromise = null;
  }
  if (recordDuration && activeTestStartedMs > 0) {
    fileTestDurations.push({
      testName: activeTestName,
      durationMs: Date.now() - activeTestStartedMs,
    });
  }
  activeTestStartedMs = 0;
}

beforeAll(async () => {
  const file = resolveRelativeTestFile();
  if (diagEnabled) {
    setDiagnosticTestContext({ file, testName: 'beforeAll:seed' });
    startStallWatchdog(file, 'beforeAll:seed');
  }
  try {
    const seed = loadCommittedSeedStore();
    await importFirmStoreModulesToPostgres({
      ctx: testDataResetContext(),
      store: seed,
      clearFirst: true,
    });
  } finally {
    if (diagEnabled) {
      await stopStallWatchdog(false);
      setDiagnosticTestContext(null);
    }
  }
});

if (diagEnabled) {
  beforeEach((ctx) => {
    const state = expect.getState();
    activeTestFile = resolveRelativeTestFile(ctx.task?.file?.filepath ?? state.testPath);
    activeTestName = ctx.task?.name ?? state.currentTestName ?? 'unknown';
    setDiagnosticTestContext({ file: activeTestFile, testName: activeTestName });
    startStallWatchdog(activeTestFile, activeTestName);
  });

  afterEach(async () => {
    await stopStallWatchdog(true);
    setDiagnosticTestContext(null);
  });
}

afterAll(async () => {
  if (diagEnabled) {
    try {
      const file = resolveRelativeTestFile();
      const events = getNestedConnectionAcquisitions();
      const summary = summariseNestedConnectionAcquisitions(events);
      const outDir = getDiagnosticsOutputDir();
      const filesDir = path.join(outDir, 'files');
      fs.mkdirSync(filesDir, { recursive: true });
      const slug = file.replace(/[^a-zA-Z0-9._-]+/g, '__');
      const slowestTests = [...fileTestDurations]
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 15);
      fs.writeFileSync(
        path.join(filesDir, `${slug}.json`),
        JSON.stringify(
          {
            file,
            fileDurationMs: Date.now() - fileStartMs,
            nestedAcquisitionCount: events.length,
            nestedAcquisitionOverflowCount: getNestedConnectionOverflowCount(),
            nestedAcquisitionSummary: summary,
            stallSnapshots: fileStallSnapshots,
            slowestTests,
          },
          null,
          2,
        ),
        'utf8',
      );
      clearNestedConnectionAcquisitions();
    } catch {
      // Never fail test teardown on diagnostic writes.
    }
  }
  await getGlobalTenantPostgresPoolManager().closeAllPools();
});
