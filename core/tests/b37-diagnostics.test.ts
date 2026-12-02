import { describe, expect, it } from 'vitest';
import {
  captureStallDiagnosticSnapshot,
  fingerprintSql,
  getGlobalTenantPostgresPoolManager,
  getNestedConnectionAcquisitions,
  setGlobalTenantPostgresPoolManagerForTesting,
  TenantAuditRepository,
  TenantChasingRepository,
  TenantMatterRepository,
  TenantPostgresPoolManager,
  TenantRegisterRepository,
  TenantScopedRepository,
  type TenantContext,
} from '@platform/core';
import type { Matter } from '@/domain/types';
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

  it('R945: child repositories follow a swapped global pool manager with 0 nested acquisitions and atomic rollback', async () => {
    const ctx = { ...testDataResetContext(), actorId: 'P-000001' };

    // Construct singleton-style repositories BEFORE swapping the global pool manager
    const matterRepo = new TenantMatterRepository();
    const chasingRepo = new TenantChasingRepository();
    const regRepo = new TenantRegisterRepository();
    const auditRepo = new TenantAuditRepository();

    const baseMatter = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
      includeRestricted: true,
    }))!;
    const tempMatterId = await matterRepo.allocateNextMatterId(ctx);
    const nowIso = '2026-12-02T12:00:00.000Z';
    const createdMatter = await matterRepo.putMatter<Matter>(
      ctx,
      {
        ...baseMatter,
        id: tempMatterId,
        matterNumber: `B37R945-${tempMatterId}`,
        title: 'R945 Parent-Child Pool Manager Probe',
      },
      { expectedRowVersion: null },
    );

    const chaseRes = await chasingRepo.withTenantTransaction(ctx, (tx) =>
      chasingRepo.startOrReplaceChaseInTx(tx, ctx, {
        entityKind: 'engagement_letter',
        entityId: tempMatterId,
        matterId: tempMatterId,
        recipientEmail: 'client@notalawfirm.example',
        recipientName: 'R945 Client',
        sentAt: nowIso,
        nextActionAt: '2026-12-09T12:00:00.000Z',
        createdByPersonId: 'P-000001',
      }),
    );
    const chaseId = chaseRes.chase.id;

    const swappedPoolMgr = new TenantPostgresPoolManager({
      maxConnectionsPerTenant: 2,
    });
    const explicitPoolMgr = new TenantPostgresPoolManager({
      maxConnectionsPerTenant: 2,
    });
    await getGlobalTenantPostgresPoolManager().closeAllPools();
    const previousMgr = setGlobalTenantPostgresPoolManagerForTesting(swappedPoolMgr);

    try {
      await withNestedDiagFlag(true, async () => {
        // 1. deleteMatterById exercises matterRepo's internal child `this.auditRepo.appendAuditEntries`
        const startDeleteIdx = getNestedConnectionAcquisitions().length;
        await expect(
          matterRepo.withTenantTransaction(ctx, async () => {
            const deleted = await matterRepo.deleteMatterById(ctx, tempMatterId);
            expect(deleted).toBe(true);
            throw new Error('R945_FORCE_ROLLBACK_DELETE');
          }),
        ).rejects.toThrow('R945_FORCE_ROLLBACK_DELETE');
        expect(getNestedConnectionAcquisitions().slice(startDeleteIdx)).toEqual([]);

        const matterStillExists = await matterRepo.getMatterById<Matter>(
          ctx,
          tempMatterId,
          { includeRestricted: true },
        );
        expect(matterStillExists?.title).toBe('R945 Parent-Child Pool Manager Probe');
        const chaseAuditsAfterRollback = await auditRepo.listAuditEntriesForRecord(
          ctx,
          'communication_chase',
          chaseId,
        );
        expect(chaseAuditsAfterRollback).toEqual([]);

        // 2. Matter write + child Register write + Audit write inside parent matter transaction
        const tempRegId = await regRepo.allocateNextRecordId(ctx, {
          idPrefix: 'REG',
          padDigits: 6,
        });
        const startWriteIdx = getNestedConnectionAcquisitions().length;
        await expect(
          matterRepo.withTenantTransaction(ctx, async () => {
            await matterRepo.putMatter(
              ctx,
              {
                ...createdMatter,
                title: 'R945 Rolled Back Title',
              },
              { expectedRowVersion: createdMatter.rowVersion ?? 1 },
            );
            await regRepo.createRegisterRecord(
              ctx,
              {
                id: tempRegId,
                registerTypeKey: 'undertaking',
                reference: `R-${tempRegId}`,
                title: 'R945 Rolled Back Register',
                status: 'recorded',
                matterId: tempMatterId,
                fieldValues: {},
                createdById: 'P-000001',
              },
              {
                auditEntries: [
                  {
                    recordType: 'matter',
                    recordId: tempMatterId,
                    action: 'update',
                    field: 'R945 rollback audit check',
                    oldValue: 'before',
                    newValue: 'after',
                    byId: 'P-000001',
                    at: nowIso,
                  },
                ],
              },
            );
            throw new Error('R945_FORCE_ROLLBACK_WRITE');
          }),
        ).rejects.toThrow('R945_FORCE_ROLLBACK_WRITE');
        expect(getNestedConnectionAcquisitions().slice(startWriteIdx)).toEqual([]);

        const matterAfterWriteRollback = await matterRepo.getMatterById<Matter>(
          ctx,
          tempMatterId,
          { includeRestricted: true },
        );
        expect(matterAfterWriteRollback?.title).toBe(
          'R945 Parent-Child Pool Manager Probe',
        );
        expect(
          await regRepo.getRegisterRecordById(ctx, tempRegId, {
            includeRestricted: true,
          }),
        ).toBeNull();
        const matterAudits = await auditRepo.listAuditEntriesForRecord(
          ctx,
          'matter',
          tempMatterId,
        );
        expect(
          matterAudits.some((a) => a.field === 'R945 rollback audit check'),
        ).toBe(false);

        // 3. Explicit pool manager passed to parent propagates to child auditRepo even after global swap
        const explicitRegRepo = new TenantRegisterRepository({
          poolManager: explicitPoolMgr,
        });
        const explicitRegId = await explicitRegRepo.allocateNextRecordId(ctx, {
          idPrefix: 'REG',
          padDigits: 6,
        });
        const startExplicitIdx = getNestedConnectionAcquisitions().length;
        await expect(
          explicitRegRepo.withTenantTransaction(ctx, async () => {
            await explicitRegRepo.createRegisterRecord(
              ctx,
              {
                id: explicitRegId,
                registerTypeKey: 'undertaking',
                reference: `R-${explicitRegId}`,
                title: 'R945 Explicit Pool Probe',
                status: 'recorded',
                matterId: tempMatterId,
                fieldValues: {},
                createdById: 'P-000001',
              },
              {
                auditEntries: [
                  {
                    recordType: 'matter',
                    recordId: tempMatterId,
                    action: 'update',
                    field: 'R945 explicit rollback audit',
                    oldValue: 'x',
                    newValue: 'y',
                    byId: 'P-000001',
                    at: nowIso,
                  },
                ],
              },
            );
            throw new Error('R945_EXPLICIT_ROLLBACK');
          }),
        ).rejects.toThrow('R945_EXPLICIT_ROLLBACK');
        expect(getNestedConnectionAcquisitions().slice(startExplicitIdx)).toEqual([]);
      });
    } finally {
      await swappedPoolMgr.closeAllPools();
      await explicitPoolMgr.closeAllPools();
      setGlobalTenantPostgresPoolManagerForTesting(previousMgr ?? null);
      await chasingRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `DELETE FROM public.communication_chases WHERE tenant_id = $1 AND id = $2`,
          [ctx.tenantId, chaseId],
        );
      });
      await matterRepo.deleteMatterById(ctx, tempMatterId);
    }
  });
});
