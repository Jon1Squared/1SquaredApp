import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import { executeCommunicationChasesForTenant } from '../src/server/services';

/**
 * Test-only hook invoked by `e2e/stage1-journey.spec.ts` to execute the real
 * scheduled `communication-chases` job entry point at a caller-supplied
 * simulated clock (`--now <ISO>`), avoiding fixed sleeps and any new
 * production route.
 */
async function main(): Promise<void> {
  process.env.PLATFORM_HOSTING_MODE ??= 'multi_tenant';
  process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
  process.env.PLATFORM_ENVIRONMENT ??= 'test';
  process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
  process.env.PLATFORM_POSTGRES_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_MIGRATE_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??=
    'onesquared_local_runtime';
  process.env.PLATFORM_POSTGRES_MIGRATE_PASSWORD ??=
    'onesquared_local_migrate';

  const nowFlagIdx = process.argv.indexOf('--now');
  const rawNow =
    nowFlagIdx >= 0 && process.argv[nowFlagIdx + 1]
      ? process.argv[nowFlagIdx + 1]!
      : new Date().toISOString();
  const parsedNow = new Date(rawNow);
  if (Number.isNaN(parsedNow.getTime())) {
    throw new Error(`Invalid --now ISO timestamp: ${rawNow}`);
  }

  const ctx = resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'system:communication-chases',
      tenantId: 'not-a-law-firm',
      email: 'system-communication-chases@notalawfirm.example',
      name: 'Communication Chases Job',
      roles: [],
      mfaVerified: false,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `e2e-chase-hook-${Date.now()}`,
    jobPermissions: ['communication:run_chases'],
  });

  try {
    const result = await executeCommunicationChasesForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      now: parsedNow,
    });
    process.stdout.write(`__CHASE_HOOK_RESULT__:${JSON.stringify(result)}\n`);
  } finally {
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
