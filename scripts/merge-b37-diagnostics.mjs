import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readJsonStrict(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} is missing: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`${label} is empty or not a regular file: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    throw new Error(`${label} is blank: ${filePath}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${label} contains invalid JSON (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Merges B37 diagnostics directories uploaded by each `test-db` shard into a
 * single combined `summary.json` and `summary.md` (`S2-03`).
 * Fails closed if any shard directory or required diagnostics file is missing,
 * empty, unreadable, or corrupt, or if duplicate test files appear across shards.
 * @param {{ shardDirs?: string[], outputDir: string }} options
 */
export function mergeB37Diagnostics({ shardDirs = [], outputDir }) {
  const errors = [];
  if (!Array.isArray(shardDirs) || shardDirs.length === 0) {
    return { ok: false, errors: ['No shard diagnostic directories were supplied.'], summary: null };
  }
  if (!outputDir || typeof outputDir !== 'string') {
    return { ok: false, errors: ['Output directory is required.'], summary: null };
  }

  const seenFiles = new Set();
  const perFileReports = [];
  const shardSummaries = [];
  const siteByFileMap = new Map();
  const siteAggMap = new Map();
  const stallMap = new Map();
  const allTests = [];
  let totalNestedAcquisitions = 0;
  let totalNestedAcquisitionOverflowCount = 0;

  for (const shardDir of shardDirs) {
    try {
      if (!fs.existsSync(shardDir) || !fs.statSync(shardDir).isDirectory()) {
        errors.push(`Shard diagnostics directory is missing: ${shardDir}`);
        continue;
      }
      const entries = fs.readdirSync(shardDir);
      if (entries.length === 0) {
        errors.push(`Shard diagnostics directory is empty: ${shardDir}`);
        continue;
      }

      const summaryPath = path.join(shardDir, 'summary.json');
      const shardSummary = readJsonStrict(summaryPath, 'Shard summary.json');
      if (
        !shardSummary ||
        typeof shardSummary !== 'object' ||
        typeof shardSummary.filesRecorded !== 'number' ||
        shardSummary.filesRecorded <= 0
      ) {
        errors.push(`Shard summary.json recorded zero files: ${summaryPath}`);
        continue;
      }
      shardSummaries.push({
        shardDir,
        filesRecorded: shardSummary.filesRecorded,
        runnerInfo: shardSummary.runnerInfo ?? {},
      });

      const filesDir = path.join(shardDir, 'files');
      if (!fs.existsSync(filesDir) || !fs.statSync(filesDir).isDirectory()) {
        errors.push(`Shard files directory is missing: ${filesDir}`);
        continue;
      }
      const jsonNames = fs
        .readdirSync(filesDir)
        .filter((name) => name.endsWith('.json'))
        .sort();
      if (jsonNames.length === 0) {
        errors.push(`Shard files directory contains no JSON files: ${filesDir}`);
        continue;
      }

      for (const name of jsonNames) {
        const fileReportPath = path.join(filesDir, name);
        const report = readJsonStrict(fileReportPath, `Per-file report ${name}`);
        if (!report || typeof report.file !== 'string' || !report.file.trim()) {
          errors.push(`Per-file report is missing a valid "file" field: ${fileReportPath}`);
          continue;
        }
        const relFile = report.file.replace(/\\/g, '/');
        if (seenFiles.has(relFile)) {
          errors.push(`Duplicate diagnostics report for test file across shards: ${relFile}`);
          continue;
        }
        seenFiles.add(relFile);
        perFileReports.push({ ...report, file: relFile });
        totalNestedAcquisitions += Number(report.nestedAcquisitionCount ?? 0);
        totalNestedAcquisitionOverflowCount += Number(
          report.nestedAcquisitionOverflowCount ?? 0,
        );

        for (const site of report.nestedAcquisitionSummary ?? []) {
          const repositoryClass = String(site.repositoryClass ?? 'unknown');
          const repositoryMethod = String(site.repositoryMethod ?? 'unknown');
          const reason = String(site.reason ?? 'unknown');
          const count = Number(site.count ?? 0);

          const byFileKey = `${repositoryClass}::${repositoryMethod}::${reason}::${relFile}`;
          const prevByFile = siteByFileMap.get(byFileKey);
          if (prevByFile) {
            prevByFile.count += count;
          } else {
            siteByFileMap.set(byFileKey, {
              repositoryClass,
              repositoryMethod,
              reason,
              file: relFile,
              count,
            });
          }

          const aggKey = `${repositoryClass}::${repositoryMethod}::${reason}::${String(site.topFrame ?? 'unknown')}`;
          let agg = siteAggMap.get(aggKey);
          if (!agg) {
            agg = {
              repositoryClass,
              repositoryMethod,
              reason,
              topFrame: String(site.topFrame ?? 'unknown'),
              count: 0,
              files: new Set(),
              tenantIds: new Set(),
              testNames: new Set(),
              sampleStack: Array.isArray(site.sampleStack) ? site.sampleStack : [],
            };
            siteAggMap.set(aggKey, agg);
          }
          agg.count += count;
          agg.files.add(relFile);
          for (const tid of site.tenantIds ?? []) agg.tenantIds.add(String(tid));
          for (const tn of site.testNames ?? []) agg.testNames.add(String(tn));
        }

        for (const snap of report.stallSnapshots ?? []) {
          const key = `${String(snap.timestamp)}::${String(snap.file)}::${String(snap.testName)}`;
          if (!stallMap.has(key)) stallMap.set(key, snap);
        }
        for (const t of report.slowestTests ?? []) {
          allTests.push({
            file: relFile,
            testName: t.testName,
            durationMs: Number(t.durationMs ?? 0),
          });
        }
      }

      const stallsPath = path.join(shardDir, 'stalls.ndjson');
      if (fs.existsSync(stallsPath)) {
        const rawStalls = fs.readFileSync(stallsPath, 'utf8');
        for (const [idx, line] of rawStalls.split(/\r?\n/).entries()) {
          if (!line.trim()) continue;
          try {
            const snap = JSON.parse(line);
            const key = `${String(snap.timestamp)}::${String(snap.file)}::${String(snap.testName)}`;
            stallMap.set(key, snap);
          } catch (err) {
            errors.push(
              `Corrupt JSON on line ${idx + 1} of ${stallsPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      for (const snap of shardSummary.stallSnapshots ?? []) {
        const key = `${String(snap.timestamp)}::${String(snap.file)}::${String(snap.testName)}`;
        if (!stallMap.has(key)) stallMap.set(key, snap);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, summary: null };
  }

  const nestedSitesByFile = Array.from(siteByFileMap.values()).sort(
    (a, b) =>
      b.count - a.count ||
      a.repositoryClass.localeCompare(b.repositoryClass) ||
      a.repositoryMethod.localeCompare(b.repositoryMethod) ||
      a.reason.localeCompare(b.reason) ||
      a.file.localeCompare(b.file),
  );
  const nestedSites = Array.from(siteAggMap.values())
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
  const stallSnapshots = Array.from(stallMap.values());
  const slowestFiles = [...perFileReports]
    .map((r) => ({
      file: r.file,
      fileDurationMs: Number(r.fileDurationMs ?? 0),
      nestedAcquisitionCount: Number(r.nestedAcquisitionCount ?? 0),
      stallCount: Array.isArray(r.stallSnapshots) ? r.stallSnapshots.length : 0,
    }))
    .sort((a, b) => b.fileDurationMs - a.fileDurationMs)
    .slice(0, 20);
  const slowestTests = [...allTests]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 25);

  const summary = {
    generatedAt: new Date().toISOString(),
    shardsMerged: shardSummaries.length,
    runnerInfo: shardSummaries[0]?.runnerInfo ?? {},
    filesRecorded: perFileReports.length,
    totalNestedAcquisitions,
    totalNestedAcquisitionOverflowCount,
    nestedSites,
    nestedSitesByFile,
    totalStallSnapshots: stallSnapshots.length,
    stallSnapshots,
    slowestFiles,
    slowestTests,
  };

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(
    path.join(outputDir, 'summary.json'),
    JSON.stringify(summary, null, 2),
    'utf8',
  );

  const mdLines = [
    '# B37 Combined Diagnostic Summary',
    '',
    `- Generated at: ${summary.generatedAt}`,
    `- Shards merged: ${summary.shardsMerged}`,
    `- Files recorded: ${summary.filesRecorded}`,
    `- Total nested connections: ${summary.totalNestedAcquisitions}`,
    `- Total nested overflow count: ${summary.totalNestedAcquisitionOverflowCount}`,
    `- Total stall snapshots (>10s): ${summary.totalStallSnapshots}`,
    '',
    '## Nested Connection Acquisition Sites (By File)',
    '',
    '| Repository Class | Method | Reason | File | Count |',
    '|---|---|---|---|---:|',
    ...nestedSitesByFile.map(
      (s) =>
        `| \`${s.repositoryClass}\` | \`${s.repositoryMethod}\` | \`${s.reason}\` | \`${s.file}\` | ${s.count} |`,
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
          (s) => `- **${String(s.file)}** > \`${String(s.testName)}\` (${String(s.elapsedMs)}ms)`,
        )),
    '',
  ];
  fs.writeFileSync(path.join(outputDir, 'summary.md'), mdLines.join('\n'), 'utf8');

  return { ok: true, errors: [], summary };
}

function parseArgs(argv) {
  const shardDirs = [];
  let outputDir = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--shard-dir' && argv[i + 1]) {
      shardDirs.push(argv[i + 1]);
      i += 1;
    } else if (arg === '--output-dir' && argv[i + 1]) {
      outputDir = argv[i + 1];
      i += 1;
    }
  }
  return { shardDirs, outputDir };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { shardDirs, outputDir } = parseArgs(process.argv.slice(2));
  const result = mergeB37Diagnostics({ shardDirs, outputDir });
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`[B37 Merge] FAILED: ${err}`);
    }
    process.exit(1);
  }
  const s = result.summary;
  console.log(
    `[B37 Merge] Merged ${s.shardsMerged} shards (${s.filesRecorded} files, nested=${s.totalNestedAcquisitions}, overflow=${s.totalNestedAcquisitionOverflowCount}, stalls=${s.totalStallSnapshots}).`,
  );
}
