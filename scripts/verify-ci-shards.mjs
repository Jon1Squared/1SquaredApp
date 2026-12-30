import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function toPosixRelative(repoRoot, filePath) {
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(repoRoot, filePath);
  return path.relative(repoRoot, resolved).replace(/\\/g, '/');
}

function collectTestFilesOnDisk(repoRoot) {
  const roots = ['src', 'core/tests'];
  const found = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        found.push(toPosixRelative(repoRoot, fullPath));
      }
    }
  }

  for (const rel of roots) {
    walk(path.join(repoRoot, rel));
  }
  return Array.from(new Set(found)).sort();
}

/**
 * Verifies that Vitest JSON reports across `unit` and all `postgres` shards
 * cover every `.test.ts` file on disk exactly once, with zero empty shards,
 * zero missing files (including deliberately skipped files), zero duplicates,
 * and zero failed tests (`S2-03`). Fails closed on any missing/empty/unreadable report.
 * @param {{ repoRoot?: string, reportPaths?: string[] }} options
 */
export function verifyCiShards({ repoRoot = process.cwd(), reportPaths = [] }) {
  const errors = [];
  if (!Array.isArray(reportPaths) || reportPaths.length === 0) {
    return {
      ok: false,
      errors: ['No Vitest JSON report paths were supplied.'],
      diskFilesCount: 0,
      reportedFilesCount: 0,
      missingFiles: [],
      duplicateFiles: [],
      phantomFiles: [],
      reportSummaries: [],
    };
  }

  const diskFiles = collectTestFilesOnDisk(repoRoot);
  const diskSet = new Set(diskFiles);
  const seenCounts = new Map();
  const reportSummaries = [];

  for (const reportPath of reportPaths) {
    let raw;
    try {
      if (!fs.existsSync(reportPath)) {
        errors.push(`Report file is missing: ${reportPath}`);
        continue;
      }
      const stat = fs.statSync(reportPath);
      if (!stat.isFile() || stat.size === 0) {
        errors.push(`Report file is empty or not a regular file: ${reportPath}`);
        continue;
      }
      raw = fs.readFileSync(reportPath, 'utf8');
    } catch (err) {
      errors.push(
        `Report file is unreadable (${reportPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    if (!raw.trim()) {
      errors.push(`Report file is blank: ${reportPath}`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push(
        `Report file contains invalid JSON (${reportPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.testResults)) {
      errors.push(`Report file is missing a valid testResults array: ${reportPath}`);
      continue;
    }

    const totalTests = Number(parsed.numTotalTests ?? 0);
    const failedTests = Number(parsed.numFailedTests ?? 0);
    const fileCount = parsed.testResults.length;

    if (fileCount === 0 || !Number.isFinite(totalTests) || totalTests <= 0) {
      errors.push(
        `Report file represents an empty shard (files=${fileCount}, numTotalTests=${String(parsed.numTotalTests)}): ${reportPath}`,
      );
    }
    if (parsed.success !== true || !Number.isFinite(failedTests) || failedTests > 0) {
      errors.push(
        `Report file did not succeed (success=${String(parsed.success)}, numFailedTests=${String(parsed.numFailedTests)}): ${reportPath}`,
      );
    }

    let fileTestsSum = 0;
    for (const tr of parsed.testResults) {
      if (!tr || typeof tr.name !== 'string' || !tr.name.trim()) {
        errors.push(`Report file contains a testResults entry with no file name: ${reportPath}`);
        continue;
      }
      const rel = toPosixRelative(repoRoot, tr.name);
      seenCounts.set(rel, (seenCounts.get(rel) ?? 0) + 1);

      const assertions = Array.isArray(tr.assertionResults)
        ? tr.assertionResults
        : [];
      fileTestsSum += assertions.length;
      if (tr.status === 'failed' || assertions.some((a) => a?.status === 'failed')) {
        errors.push(`Test file failed in ${reportPath}: ${rel}`);
      }
    }

    reportSummaries.push({
      reportPath,
      fileCount,
      numTotalTests: totalTests,
      fileTestsSum,
      numFailedTests: failedTests,
      success: parsed.success === true,
    });
  }

  const missingFiles = diskFiles.filter((f) => !seenCounts.has(f));
  const duplicateFiles = Array.from(seenCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => a.file.localeCompare(b.file));
  const phantomFiles = Array.from(seenCounts.keys())
    .filter((f) => !diskSet.has(f))
    .sort();

  for (const f of missingFiles) {
    errors.push(`Test file on disk is missing from all reports: ${f}`);
  }
  for (const dup of duplicateFiles) {
    errors.push(`Test file appears in ${dup.count} reports (expected 1): ${dup.file}`);
  }
  for (const p of phantomFiles) {
    errors.push(`Report references a test file not present on disk: ${p}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    diskFilesCount: diskFiles.length,
    reportedFilesCount: seenCounts.size,
    missingFiles,
    duplicateFiles,
    phantomFiles,
    reportSummaries,
  };
}

function parseArgs(argv) {
  let repoRoot = process.cwd();
  const reportPaths = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--report' && argv[i + 1]) {
      reportPaths.push(argv[i + 1]);
      i += 1;
    }
  }
  return { repoRoot, reportPaths };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { repoRoot, reportPaths } = parseArgs(process.argv.slice(2));
  const result = verifyCiShards({ repoRoot, reportPaths });
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`[Shard Verify] FAILED: ${err}`);
    }
    process.exit(1);
  }
  const totalTests = result.reportSummaries.reduce(
    (sum, s) => sum + s.numTotalTests,
    0,
  );
  console.log(
    `[Shard Verify] Passed: ${result.reportedFilesCount}/${result.diskFilesCount} test files covered exactly once across ${result.reportSummaries.length} reports (${totalTests} tests, 0 missing, 0 duplicates, 0 empty shards).`,
  );
  for (const s of result.reportSummaries) {
    console.log(
      `  - ${path.basename(s.reportPath)}: ${s.fileCount} files, ${s.numTotalTests} tests`,
    );
  }
}
