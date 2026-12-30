import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const isWin = process.platform === 'win32';
const pgHost =
  process.env.PLATFORM_POSTGRES_MIGRATE_HOST ||
  process.env.PLATFORM_POSTGRES_HOST ||
  '127.0.0.1';
const pgMigratePort = Number(
  process.env.PLATFORM_POSTGRES_MIGRATE_PORT || 5432,
);

function getDiagnosticsOutputDir(): string {
  return (
    process.env.PLATFORM_DIAG_OUTPUT_DIR?.trim() ||
    path.resolve(process.cwd(), 'test-results', 'b37-diagnostics')
  );
}

interface AggregatedNestedSite {
  readonly repositoryClass: string;
  readonly repositoryMethod: string;
  readonly reason: string;
  readonly topFrame: string;
  count: number;
  readonly files: Set<string>;
  readonly tenantIds: Set<string>;
  readonly testNames: Set<string>;
  readonly sampleStack: readonly string[];
}

function aggregateDiagnostics(diagOutDir: string): void {
  try {
    const runnerInfoPath = path.join(diagOutDir, 'runner-info.json');
    const runnerInfo = fs.existsSync(runnerInfoPath)
      ? (JSON.parse(fs.readFileSync(runnerInfoPath, 'utf8')) as Record<string, unknown>)
      : {};

    const filesDir = path.join(diagOutDir, 'files');
    const perFileReports: Array<{
      file: string;
      fileDurationMs: number;
      nestedAcquisitionCount: number;
      nestedAcquisitionSummary: Array<{
        repositoryClass: string;
        repositoryMethod: string;
        reason: string;
        topFrame: string;
        count: number;
        tenantIds: string[];
        testNames: string[];
        sampleStack: string[];
      }>;
      stallSnapshots: Array<Record<string, unknown>>;
      slowestTests: Array<{ testName: string; durationMs: number }>;
    }> = [];

    if (fs.existsSync(filesDir)) {
      for (const name of fs.readdirSync(filesDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          perFileReports.push(
            JSON.parse(fs.readFileSync(path.join(filesDir, name), 'utf8')),
          );
        } catch {
          // Skip malformed partial file.
        }
      }
    }

    const siteMap = new Map<string, AggregatedNestedSite>();
    let totalNestedAcquisitions = 0;
    const allTests: Array<{ file: string; testName: string; durationMs: number }> = [];

    for (const report of perFileReports) {
      totalNestedAcquisitions += report.nestedAcquisitionCount ?? 0;
      for (const site of report.nestedAcquisitionSummary ?? []) {
        const key = `${site.repositoryClass}::${site.repositoryMethod}::${site.reason}::${site.topFrame}`;
        let agg = siteMap.get(key);
        if (!agg) {
          agg = {
            repositoryClass: site.repositoryClass,
            repositoryMethod: site.repositoryMethod,
            reason: site.reason,
            topFrame: site.topFrame,
            count: 0,
            files: new Set<string>(),
            tenantIds: new Set<string>(),
            testNames: new Set<string>(),
            sampleStack: site.sampleStack ?? [],
          };
          siteMap.set(key, agg);
        }
        agg.count += site.count;
        agg.files.add(report.file);
        for (const tid of site.tenantIds ?? []) agg.tenantIds.add(tid);
        for (const tn of site.testNames ?? []) agg.testNames.add(tn);
      }
      for (const t of report.slowestTests ?? []) {
        allTests.push({
          file: report.file,
          testName: t.testName,
          durationMs: t.durationMs,
        });
      }
    }

    const nestedSites = Array.from(siteMap.values())
      .map((s) => ({
        repositoryClass: s.repositoryClass,
        repositoryMethod: s.repositoryMethod,
        reason: s.reason,
        topFrame: s.topFrame,
        count: s.count,
        files: Array.from(s.files).sort(),
        tenantIds: Array.from(s.tenantIds).sort(),
        testNames: Array.from(s.testNames).sort().slice(0, 20),
        sampleStack: s.sampleStack,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.repositoryClass.localeCompare(b.repositoryClass) ||
          a.repositoryMethod.localeCompare(b.repositoryMethod),
      );

    const stallSnapshotsMap = new Map<string, Record<string, unknown>>();
    const stallsPath = path.join(diagOutDir, 'stalls.ndjson');
    if (fs.existsSync(stallsPath)) {
      for (const line of fs.readFileSync(stallsPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const key = `${String(parsed.timestamp)}::${String(parsed.file)}::${String(parsed.testName)}`;
          stallSnapshotsMap.set(key, parsed);
        } catch {
          // Ignore malformed line.
        }
      }
    }
    for (const report of perFileReports) {
      for (const snap of report.stallSnapshots ?? []) {
        const key = `${String(snap.timestamp)}::${String(snap.file)}::${String(snap.testName)}`;
        if (!stallSnapshotsMap.has(key)) {
          stallSnapshotsMap.set(key, snap);
        }
      }
    }
    const stallSnapshots = Array.from(stallSnapshotsMap.values());

    const slowestFiles = [...perFileReports]
      .map((r) => ({
        file: r.file,
        fileDurationMs: r.fileDurationMs,
        nestedAcquisitionCount: r.nestedAcquisitionCount,
        stallCount: r.stallSnapshots?.length ?? 0,
      }))
      .sort((a, b) => b.fileDurationMs - a.fileDurationMs)
      .slice(0, 20);

    const slowestTests = [...allTests]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 25);

    const summary = {
      generatedAt: new Date().toISOString(),
      runnerInfo,
      filesRecorded: perFileReports.length,
      totalNestedAcquisitions,
      nestedSites,
      totalStallSnapshots: stallSnapshots.length,
      stallSnapshots,
      slowestFiles,
      slowestTests,
    };

    fs.writeFileSync(
      path.join(diagOutDir, 'summary.json'),
      JSON.stringify(summary, null, 2),
      'utf8',
    );

    const mdLines: string[] = [
      '# B37 Diagnostic Summary',
      '',
      `- Generated at: ${summary.generatedAt}`,
      `- CPUs: ${String(runnerInfo.cpuCount ?? 'unknown')} (${String(runnerInfo.cpuModel ?? 'unknown')})`,
      `- Memory (MB): ${String(runnerInfo.totalMemoryMb ?? 'unknown')}`,
      `- Postgres runtime port: ${String(runnerInfo.postgresPort ?? 'unknown')} (migrate port: ${String(runnerInfo.postgresMigratePort ?? 'unknown')})`,
      `- Pool max per tenant: ${String(runnerInfo.poolMax ?? 'unknown')}`,
      `- Files recorded: ${summary.filesRecorded}`,
      `- Total nested connections: ${summary.totalNestedAcquisitions}`,
      `- Total stall snapshots (>10s): ${summary.totalStallSnapshots}`,
      '',
      '## Nested Connection Acquisition Sites',
      '',
      '| Repository Class | Method | Reason | Count | Top Frame | Files |',
      '|---|---|---|---:|---|---|',
      ...nestedSites.map(
        (s) =>
          `| \`${s.repositoryClass}\` | \`${s.repositoryMethod}\` | \`${s.reason}\` | ${s.count} | \`${s.topFrame}\` | ${s.files.join(', ')} |`,
      ),
      '',
      '## Slowest Files (Top 15)',
      '',
      '| File | Duration (ms) | Nested Acquisitions | Stalls |',
      '|---|---:|---:|---:|',
      ...slowestFiles.slice(0, 15).map(
        (f) =>
          `| \`${f.file}\` | ${f.fileDurationMs} | ${f.nestedAcquisitionCount} | ${f.stallCount} |`,
      ),
      '',
      '## Stall Snapshots (>10s)',
      '',
      ...(stallSnapshots.length === 0
        ? ['None.']
        : stallSnapshots.map(
            (s) =>
              `- **${String(s.file)}** > \`${String(s.testName)}\` (${String(s.elapsedMs)}ms): pools=${JSON.stringify(s.pools)}, pgActivity=${Array.isArray(s.pgActivity) ? s.pgActivity.length : 0}, lockPairs=${JSON.stringify(s.pgLockPairs)}, pgBouncer=${JSON.stringify(s.pgBouncerPools)}`,
          )),
      '',
    ];

    fs.writeFileSync(path.join(diagOutDir, 'summary.md'), mdLines.join('\n'), 'utf8');
    console.log(
      `[B37-DIAG] Summary written to ${path.join(diagOutDir, 'summary.json')} (files=${summary.filesRecorded}, nested=${summary.totalNestedAcquisitions}, stalls=${summary.totalStallSnapshots})`,
    );
  } catch (err) {
    console.error('[B37-DIAG] Failed to write summary:', err);
  }
}

function checkTcpPort(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

export async function setup(): Promise<() => Promise<void>> {
  const diagEnabled =
    process.env.PLATFORM_DIAG_NESTED_TX === '1' ||
    process.env.PLATFORM_DIAG_STALLS === '1';
  const diagOutDir = getDiagnosticsOutputDir();
  if (diagEnabled) {
    const filesDir = path.join(diagOutDir, 'files');
    fs.rmSync(filesDir, { recursive: true, force: true });
    for (const rel of ['stalls.ndjson', 'runner-info.json', 'summary.json', 'summary.md']) {
      fs.rmSync(path.join(diagOutDir, rel), { force: true });
    }
    fs.mkdirSync(filesDir, { recursive: true });
    const cpus = os.cpus();
    fs.writeFileSync(
      path.join(diagOutDir, 'runner-info.json'),
      JSON.stringify(
        {
          startedAt: new Date().toISOString(),
          cpuCount: cpus.length,
          cpuModel: cpus[0]?.model ?? 'unknown',
          totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
          freeMemoryMbAtStart: Math.round(os.freemem() / (1024 * 1024)),
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          postgresHost: process.env.PLATFORM_POSTGRES_HOST || '127.0.0.1',
          postgresPort: Number(process.env.PLATFORM_POSTGRES_PORT || 5432),
          postgresMigratePort: pgMigratePort,
          poolMax: Number(process.env.PLATFORM_POSTGRES_POOL_MAX || 5),
          diagNestedTx: process.env.PLATFORM_DIAG_NESTED_TX === '1',
          diagStalls: process.env.PLATFORM_DIAG_STALLS === '1',
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  const skipPostgresSetup = process.env.PLATFORM_SKIP_POSTGRES_SETUP === '1';
  const reachable = await checkTcpPort(pgHost, pgMigratePort);
  if (skipPostgresSetup && !reachable) {
    throw new Error(
      `[vitest.global-setup] PLATFORM_SKIP_POSTGRES_SETUP=1 was set, but PostgreSQL is not listening on ${pgHost}:${pgMigratePort}. Start and provision the test cluster first, or unset PLATFORM_SKIP_POSTGRES_SETUP.`,
    );
  }
  const alreadyListening = skipPostgresSetup ? true : reachable;

  if (!skipPostgresSetup) {
    const setupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PLATFORM_HOSTING_MODE: process.env.PLATFORM_HOSTING_MODE || 'multi_tenant',
      PLATFORM_POSTGRES_HOST: process.env.PLATFORM_POSTGRES_HOST || '127.0.0.1',
      PLATFORM_POSTGRES_PORT: process.env.PLATFORM_POSTGRES_PORT || '5432',
      PLATFORM_POSTGRES_MIGRATE_PORT:
        process.env.PLATFORM_POSTGRES_MIGRATE_PORT || '5432',
      PLATFORM_POSTGRES_ADMIN_USER:
        process.env.PLATFORM_POSTGRES_ADMIN_USER || 'postgres',
      PLATFORM_POSTGRES_ADMIN_PASSWORD:
        process.env.PLATFORM_POSTGRES_ADMIN_PASSWORD || 'postgres',
      PLATFORM_POSTGRES_RUNTIME_PASSWORD:
        process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD || 'onesquared_local_runtime',
      PLATFORM_POSTGRES_MIGRATE_PASSWORD:
        process.env.PLATFORM_POSTGRES_MIGRATE_PASSWORD || 'onesquared_local_migrate',
    };
    const setupRes = spawnSync(
      process.execPath,
      [path.resolve(process.cwd(), 'scripts', 'setup-test-postgres.mjs')],
      {
        stdio: 'inherit',
        env: setupEnv,
        shell: false,
      },
    );
    if (setupRes.status !== 0) {
      throw new Error(
        `[vitest.global-setup] setup-test-postgres.mjs failed with exit code ${setupRes.status ?? 1}`,
      );
    }
  }

  return async () => {
    if (diagEnabled) {
      aggregateDiagnostics(diagOutDir);
    }

    if (!skipPostgresSetup && !alreadyListening && isWin && process.env.LOCALAPPDATA) {
      const localPgRoot = path.join(
        process.env.LOCALAPPDATA,
        'onesquared-pg16',
      );
      const pgCtlExe = path.join(localPgRoot, 'pgsql', 'bin', 'pg_ctl.exe');
      const pgDataDir = path.join(localPgRoot, 'pgdata');
      if (fs.existsSync(pgCtlExe) && fs.existsSync(pgDataDir)) {
        spawnSync(pgCtlExe, ['-D', pgDataDir, '-m', 'fast', 'stop'], {
          stdio: 'ignore',
          shell: false,
        });
      }
    }
  };
}
