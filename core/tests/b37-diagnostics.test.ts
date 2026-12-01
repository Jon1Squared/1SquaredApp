import { describe, expect, it } from 'vitest';
import {
  captureStallDiagnosticSnapshot,
  fingerprintSql,
  getNestedConnectionAcquisitions,
  TenantAuditRepository,
  TenantMatterRepository,
  TenantPostgresPoolManager,
  TenantScopedRepository,
  type TenantContext,
} from '@platform/core';
import { testDataResetContext } from '@/test/testTenantContexts';

class DiagnosticProbeRepository extends TenantScopedRepository {
  public async runAutonomousProbe(ctx: TenantContext): Promise<void> {
    await this.withAutonomousTenantTransaction(ctx, async (tx) => {
      await tx.query('SELECT 1 AS ok');
    });
  }

  public async runWriteProbe(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      await tx.query('SELECT 1 AS ok');
    });
  }

  public async runReadProbe(ctx: TenantContext): Promise<void> {
    await this.withTenantReadTransaction(ctx, async (tx) => {
      await tx.query('SELECT 1 AS ok');
    });
  }
}

async function withNestedDiagFlag<T>(
  enabled: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env.PLATFORM_DIAG_NESTED_TX;
  if (enabled) {
    process.env.PLATFORM_DIAG_NESTED_TX = '1';
  } else {
    delete process.env.PLATFORM_DIAG_NESTED_TX;
  }
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.PLATFORM_DIAG_NESTED_TX;
    } else {
      process.env.PLATFORM_DIAG_NESTED_TX = prev;
    }
  }
}

describe('B37: Connection starvation and stall diagnostics', () => {
  it('stays off by default when PLATFORM_DIAG_NESTED_TX is unset', async () => {
    const ctx = testDataResetContext();
    const probeRepo = new DiagnosticProbeRepository();

    await withNestedDiagFlag(false, async () => {
      const startIndex = getNestedConnectionAcquisitions().length;
      await probeRepo.withTenantTransaction(ctx, async () => {
        await probeRepo.runAutonomousProbe(ctx);
      });
      const added = getNestedConnectionAcquisitions().slice(startIndex);
      expect(added).toHaveLength(0);
    });
  });

  it('records 0 nested acquisitions when inner calls join the open transaction', async () => {
    const ctx = testDataResetContext();
    const probeRepo = new DiagnosticProbeRepository();
    const auditRepo = new TenantAuditRepository();

    await withNestedDiagFlag(true, async () => {
      const startIndex = getNestedConnectionAcquisitions().length;
      await probeRepo.withTenantTransaction(ctx, async () => {
        await probeRepo.runReadProbe(ctx);
        await probeRepo.runWriteProbe(ctx);
        await auditRepo.withTenantReadTransaction(ctx, async (tx) => {
          await tx.query('SELECT 1 AS ok');
        });
      });
      const added = getNestedConnectionAcquisitions().slice(startIndex);
      expect(added).toHaveLength(0);
    });
  });

  it('records 1 nested acquisition on autonomous call and nothing on a joining call inside the same outer tx', async () => {
    const ctx = testDataResetContext();
    const probeRepo = new DiagnosticProbeRepository();
    const matterRepo = new TenantMatterRepository();

    await withNestedDiagFlag(true, async () => {
      const startIndex = getNestedConnectionAcquisitions().length;
      await probeRepo.withTenantTransaction(ctx, async () => {
        await probeRepo.runReadProbe(ctx);
        await matterRepo.allocateNextMatterNumber(ctx, 'B37DIAG');
      });
      const added = getNestedConnectionAcquisitions().slice(startIndex);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        tenantId: ctx.tenantId,
        repositoryClass: 'TenantMatterRepository',
        repositoryMethod: 'allocateNextMatterNumberWithConfig',
        reason: 'autonomous',
        outerReadOnly: false,
        innerReadOnly: false,
      });
      expect(added[0]!.stack.length).toBeGreaterThanOrEqual(1);
      expect(
        added[0]!.stack.every((f) => f.includes('src/') || f.includes('core/src/')),
      ).toBe(true);
    });
  });

  it('records write_in_read_only_scope and different_pool_manager reasons', async () => {
    const ctx = testDataResetContext();
    const outerRepo = new DiagnosticProbeRepository();
    const altPoolMgr = new TenantPostgresPoolManager({ maxConnectionsPerTenant: 2 });
    const altRepo = new DiagnosticProbeRepository({ poolManager: altPoolMgr });
    const matterRepo = new TenantMatterRepository();

    try {
      await withNestedDiagFlag(true, async () => {
        const startWriteInRo = getNestedConnectionAcquisitions().length;
        await matterRepo.withTenantReadTransaction(ctx, async () => {
          await outerRepo.runWriteProbe(ctx);
        });
        const writeInRoAdded =
          getNestedConnectionAcquisitions().slice(startWriteInRo);
        expect(writeInRoAdded).toHaveLength(1);
        expect(writeInRoAdded[0]).toMatchObject({
          tenantId: ctx.tenantId,
          repositoryClass: 'DiagnosticProbeRepository',
          reason: 'write_in_read_only_scope',
          outerReadOnly: true,
          innerReadOnly: false,
        });

        const startDiffPool = getNestedConnectionAcquisitions().length;
        await outerRepo.withTenantTransaction(ctx, async () => {
          await altRepo.runReadProbe(ctx);
        });
        const diffPoolAdded =
          getNestedConnectionAcquisitions().slice(startDiffPool);
        expect(diffPoolAdded).toHaveLength(1);
        expect(diffPoolAdded[0]).toMatchObject({
          tenantId: ctx.tenantId,
          repositoryClass: 'DiagnosticProbeRepository',
          reason: 'different_pool_manager',
          outerReadOnly: false,
          innerReadOnly: true,
        });
      });
    } finally {
      await altPoolMgr.closeAllPools();
    }
  });

  it('fingerprints SQL by stripping literals and capping length at 80 chars', () => {
    const sampleSql = `
      SELECT id, title FROM public.matters
      WHERE tenant_id = 'not-a-law-firm'
        AND id = '123e4567-e89b-12d3-a456-426614174000'
        AND seq > 42
        AND body = $tag$Secret Client Note Here$tag$
        AND amount = 123.45
    `;
    const fp = fingerprintSql(sampleSql);
    expect(fp.length).toBeLessThanOrEqual(80);
    expect(fp).not.toContain('not-a-law-firm');
    expect(fp).not.toContain('123e4567');
    expect(fp).not.toContain('42');
    expect(fp).not.toContain('Secret Client Note Here');
    expect(fp).not.toContain('123.45');
    expect(fp).toContain('WHERE tenant_id = ?');
  });

  it('captures pool and fingerprinted Postgres activity snapshots without throwing', async () => {
    const ctx = testDataResetContext();
    const probeRepo = new DiagnosticProbeRepository();

    await probeRepo.withTenantTransaction(ctx, async () => {
      const snap = await captureStallDiagnosticSnapshot({
        file: 'core/tests/b37-diagnostics.test.ts',
        testName: 'stall-snapshot-probe',
        elapsedMs: 10_005,
      });
      expect(snap.pools.length).toBeGreaterThanOrEqual(1);
      expect(snap.pools.some((p) => p.totalCount >= 1)).toBe(true);
      expect(snap.pgError).toBeUndefined();
      expect(snap.pgActivity.length).toBeGreaterThanOrEqual(1);
      for (const row of snap.pgActivity) {
        expect(row.queryFingerprint.length).toBeLessThanOrEqual(80);
      }
      expect(Array.isArray(snap.pgLockPairs)).toBe(true);
    });
  });
});
