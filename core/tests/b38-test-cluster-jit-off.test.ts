import { describe, expect, it } from 'vitest';
import {
  TenantMatterRepository,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';

function makeTestCtx(tenantId: string): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000001',
      name: 'JIT Check Actor',
      email: `jit-check@${tenantId}.example`,
      tenantId,
      roles: ['admin'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-b38-jit-check-${tenantId}`,
  });
}

describe('B38 / R1016: test cluster PostgreSQL JIT setting', () => {
  it('runs with jit = off through the tenant repository connection route (including PgBouncer in CI)', async () => {
    expect(1).toBe(2); // TEMPORARY failing-gate proof (S2-03)
    const repo = new TenantMatterRepository();
    for (const tenantId of ['not-a-law-firm', 'tenant-bravo'] as const) {
      const ctx = makeTestCtx(tenantId);
      const jit = await repo.withTenantReadTransaction(ctx, async (tx) => {
        const res = await tx.query<{ jit: string }>('SHOW jit');
        return res.rows[0]?.jit ?? null;
      });
      expect(jit, `expected jit=off for ${tenantId}`).toBe('off');
    }
  });
});
