import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Static allow-list of the 14 known test-only nested connection acquisitions
 * across 8 distinct repository/method/reason sites (9 per-file entries) measured
 * from baseline run `52635441747` at `ed01987` (`S2-03`).
 *
 * Matched strictly on `(repositoryClass, repositoryMethod, reason, file)` —
 * never on line numbers, so unrelated edits cannot cause false positives.
 */
export const NESTED_CONNECTION_ALLOW_LIST = Object.freeze([
  Object.freeze({
    repositoryClass: 'TenantIntakeQuoteRepository',
    repositoryMethod: 'getQuoteById',
    reason: 'different_pool_manager',
    file: 'core/tests/scoped-queries-s102a.test.ts',
    maxCount: 4,
  }),
  Object.freeze({
    repositoryClass: 'TenantIntakeQuoteRepository',
    repositoryMethod: 'putQuote',
    reason: 'different_pool_manager',
    file: 'core/tests/scoped-queries-s102a.test.ts',
    maxCount: 3,
  }),
  Object.freeze({
    repositoryClass: 'TenantMatterRepository',
    repositoryMethod: 'allocateNextMatterNumberWithConfig',
    reason: 'autonomous',
    file: 'core/tests/b37-diagnostics.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'TenantMatterRepository',
    repositoryMethod: 'allocateNextMatterNumberWithConfig',
    reason: 'autonomous',
    file: 'core/tests/parties-matters-postgres.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'DiagnosticProbeRepository',
    repositoryMethod: 'withTenantReadTransaction',
    reason: 'different_pool_manager',
    file: 'core/tests/b37-diagnostics.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'DiagnosticProbeRepository',
    repositoryMethod: 'withTenantTransaction',
    reason: 'write_in_read_only_scope',
    file: 'core/tests/b37-diagnostics.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'TenantCatalogueRepository',
    repositoryMethod: 'withAutonomousTenantTransaction',
    reason: 'autonomous',
    file: 'core/tests/departments-work-types-s022.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'TenantJobRunRepository',
    repositoryMethod: 'executeControlledTenantJobRun',
    reason: 'different_pool_manager',
    file: 'core/tests/scoped-queries-s102a.test.ts',
    maxCount: 1,
  }),
  Object.freeze({
    repositoryClass: 'TenantKeyDateRepository',
    repositoryMethod: 'withAutonomousTenantTransaction',
    reason: 'autonomous',
    file: 'core/tests/departments-work-types-s022.test.ts',
    maxCount: 1,
  }),
]);

function siteKey(entry) {
  return `${entry.repositoryClass}::${entry.repositoryMethod}::${entry.reason}::${entry.file}`;
}

/**
 * Checks a merged B37 diagnostics `summary.json` against zero stalls, zero
 * overflow, and the static nested-connection allow-list (`S2-03`). Fails closed
 * on missing, empty, unreadable, or malformed summary data.
 */
export function checkB37Diagnostics({
  summaryPath,
  allowList = NESTED_CONNECTION_ALLOW_LIST,
}) {
  const errors = [];
  let summary;
  try {
    if (!summaryPath || !fs.existsSync(summaryPath)) {
      return { ok: false, errors: [`Diagnostics summary file is missing: ${String(summaryPath)}`] };
    }
    const stat = fs.statSync(summaryPath);
    if (!stat.isFile() || stat.size === 0) {
      return { ok: false, errors: [`Diagnostics summary file is empty: ${summaryPath}`] };
    }
    const raw = fs.readFileSync(summaryPath, 'utf8');
    if (!raw.trim()) {
      return { ok: false, errors: [`Diagnostics summary file is blank: ${summaryPath}`] };
    }
    summary = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `Diagnostics summary file is unreadable or invalid JSON (${summaryPath}): ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return { ok: false, errors: ['Diagnostics summary root must be a JSON object.'] };
  }
  if (typeof summary.filesRecorded !== 'number' || summary.filesRecorded <= 0) {
    errors.push(`Invalid filesRecorded value: ${String(summary.filesRecorded)} (expected > 0).`);
  }
  if (typeof summary.totalStallSnapshots !== 'number' || !Array.isArray(summary.stallSnapshots)) {
    errors.push('Summary is missing valid totalStallSnapshots or stallSnapshots.');
  } else if (summary.totalStallSnapshots > 0 || summary.stallSnapshots.length > 0) {
    errors.push(
      `Detected ${Math.max(summary.totalStallSnapshots, summary.stallSnapshots.length)} stall snapshot(s) (>10s).`,
    );
  }

  const overflowCount = Number(summary.totalNestedAcquisitionOverflowCount ?? 0);
  if (!Number.isFinite(overflowCount) || overflowCount > 0) {
    errors.push(
      `Nested connection overflow count must be 0 (found ${String(summary.totalNestedAcquisitionOverflowCount)}).`,
    );
  }

  if (
    typeof summary.totalNestedAcquisitions !== 'number' ||
    !Array.isArray(summary.nestedSitesByFile)
  ) {
    errors.push('Summary is missing valid totalNestedAcquisitions or nestedSitesByFile.');
    return { ok: false, errors };
  }

  const allowMap = new Map(allowList.map((entry) => [siteKey(entry), entry]));
  let observedSum = 0;

  for (const entry of summary.nestedSitesByFile) {
    if (
      !entry ||
      typeof entry.repositoryClass !== 'string' ||
      typeof entry.repositoryMethod !== 'string' ||
      typeof entry.reason !== 'string' ||
      typeof entry.file !== 'string' ||
      typeof entry.count !== 'number' ||
      entry.count < 0
    ) {
      errors.push(`Malformed nestedSitesByFile entry: ${JSON.stringify(entry)}`);
      continue;
    }
    const normalized = {
      repositoryClass: entry.repositoryClass,
      repositoryMethod: entry.repositoryMethod,
      reason: entry.reason,
      file: entry.file.replace(/\\/g, '/'),
      count: entry.count,
    };
    observedSum += normalized.count;
    const key = siteKey(normalized);
    const allowed = allowMap.get(key);
    if (!allowed) {
      errors.push(
        `Unexpected nested connection site: ${normalized.repositoryClass}.${normalized.repositoryMethod} (${normalized.reason}) in ${normalized.file} (count=${normalized.count}).`,
      );
    } else if (normalized.count > allowed.maxCount) {
      errors.push(
        `Nested connection site exceeded allow-list max (${normalized.count} > ${allowed.maxCount}): ${normalized.repositoryClass}.${normalized.repositoryMethod} (${normalized.reason}) in ${normalized.file}.`,
      );
    }
  }

  if (observedSum !== summary.totalNestedAcquisitions) {
    errors.push(
      `totalNestedAcquisitions (${summary.totalNestedAcquisitions}) does not match sum of nestedSitesByFile counts (${observedSum}).`,
    );
  }

  return { ok: errors.length === 0, errors };
}

function parseArgs(argv) {
  let summaryPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--summary' && argv[i + 1]) {
      summaryPath = argv[i + 1];
      i += 1;
    }
  }
  return { summaryPath };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { summaryPath } = parseArgs(process.argv.slice(2));
  const result = checkB37Diagnostics({ summaryPath });
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`[B37 Check] FAILED: ${err}`);
    }
    process.exit(1);
  }
  console.log('[B37 Check] Passed: 0 stalls, 0 overflow, all nested connections match the allow-list.');
}
