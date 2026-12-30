import { fileURLToPath } from 'node:url';

export const DEFAULT_REQUIRED_JOBS = Object.freeze([
  'checks',
  'test-db',
  'build-and-containers',
  'e2e',
]);

/**
 * Fail-closed gate check for upstream GitHub Actions job results (`S2-03`).
 * Every required job must be present and strictly equal `'success'`.
 */
export function checkUpstreamJobResults(
  results,
  requiredJobs = DEFAULT_REQUIRED_JOBS,
) {
  const errors = [];
  if (!results || typeof results !== 'object' || Array.isArray(results)) {
    return {
      ok: false,
      errors: ['Upstream job results object is missing or invalid.'],
    };
  }

  for (const jobName of requiredJobs) {
    const raw = results[jobName];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value !== 'success') {
      errors.push(
        `Required job "${jobName}" result was "${value || '(missing)'}" (expected "success").`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

function parseArgs(argv) {
  const results = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        results[key] = '';
      } else {
        results[key] = value;
        i += 1;
      }
    }
  }
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  const check = checkUpstreamJobResults(args);
  if (!check.ok) {
    for (const err of check.errors) {
      console.error(`[CI Gate] FAILED: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[CI Gate] Passed: all required upstream jobs succeeded (${DEFAULT_REQUIRED_JOBS.join(', ')}).`,
  );
}
