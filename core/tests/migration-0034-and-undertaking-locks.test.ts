import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_API_VERSION,
  CORE_REQUIRED_SCHEMA_VERSION,
  CORE_TENANT_MIGRATIONS,
  DEFAULT_REGISTERS_CONFIG,
  EVIDENCE_PURPOSES,
  TenantCatalogueRepository,
  TenantEvidenceArtifactRepository,
  TenantMigrationRunner,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  createDirectMigrationClient,
  resolveEffectiveRegisterTypes,
  resolveTenantFromVerifiedToken,
  type RegistersConfiguration,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  executeRegisterRemindersForTenant,
  saveRegistersConfigRecord,
} from '@/server/services';
import { executeTaskRemindersForTenant } from '@/server/taskReminderServices';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import { resetAllDemoData } from '@/server/services';

function makeIsolatedCtx(
  tenantId: string,
  actorId = 'system:migrate',
  roles: readonly string[] = ['admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test ${actorId}`,
      email: `${actorId.replace(/[^a-z0-9]/gi, '_')}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-m0034-${tenantId}-${actorId}`,
  });
}

describe('Migration 0034, @platform/core-api 2.10.0, and undertaking core locks (S2-05)', () => {
  const tenantA = 'not-a-law-firm';
  const tenantB = 'pembroke-vaughan';

  afterEach(() => {
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('bumps CORE_API_VERSION to 2.10.0, CORE_REQUIRED_SCHEMA_VERSION to 0034, and adds undertaking_discharge', () => {
    expect(CORE_API_VERSION).toBe('2.13.0');
    expect(CORE_REQUIRED_SCHEMA_VERSION).toBe('0038');
    expect(EVIDENCE_PURPOSES).toContain('undertaking_discharge');
  });

  it('applies 0034 up, refuses down when undertaking_discharge rows exist, and rolls back/re-applies cleanly once removed', async () => {
    const tenantId = 's205-mig0034-roundtrip';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeIsolatedCtx(tenantId, 'system:migrate');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);

    // Ensure undertaking_reminder_rollout exists and tenant_reminder_rollout is untouched
    const client = await createDirectMigrationClient({ ctx });
    try {
      const tables = await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
          WHERE schemaname = 'public'
            AND tablename IN ('tenant_reminder_rollout', 'undertaking_reminder_rollout')
          ORDER BY tablename ASC`,
      );
      expect(tables.rows.map((r) => r.tablename)).toEqual([
        'tenant_reminder_rollout',
        'undertaking_reminder_rollout',
      ]);

      // Clean up any leftover rows from prior runs before inserting synthetic artifact
      await client.query(
        `DELETE FROM public.evidence_artifacts WHERE tenant_id = $1 AND id IN ('EVI-M0034-1', 'EVI-M0034-2')`,
        [tenantId],
      );

      // Insert a synthetic undertaking_discharge artifact directly
      await client.query(
        `INSERT INTO public.evidence_artifacts (
           tenant_id, id, blob_key, subject_type, subject_id, purpose,
           file_name, content_type, byte_size, sha256, scan_status, uploaded_by_person_id, uploaded_at
         ) VALUES (
           $1, 'EVI-M0034-1', 'tenants/s205-mig0034-roundtrip/evidence/test.pdf',
           'register', 'UND-000001', 'undertaking_discharge',
           'discharge.pdf', 'application/pdf', 128, repeat('a', 64), 'clean', 'P-000005', NOW()
         )`,
        [tenantId],
      );
    } finally {
      await client.end();
    }

    // Rollback MUST refuse while undertaking_discharge evidence exists (sanitized SQLSTATE P0001)
    await runner.rollbackVersion(ctx, '0038');
    await runner.rollbackVersion(ctx, '0037');
    await runner.rollbackVersion(ctx, '0036');
    await runner.rollbackVersion(ctx, '0035');
    await expect(runner.rollbackVersion(ctx, '0034')).rejects.toThrow(
      /SQLSTATE P0001/,
    );

    // Remove the synthetic evidence row, then down -> up cleanly
    const cleanupClient = await createDirectMigrationClient({ ctx });
    try {
      await cleanupClient.query(
        `DELETE FROM public.evidence_artifacts WHERE tenant_id = $1 AND id = 'EVI-M0034-1'`,
        [tenantId],
      );
    } finally {
      await cleanupClient.end();
    }

    expect(await runner.rollbackVersion(ctx, '0034')).toBe(true);
    const reapplied = await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
    expect(reapplied.map((m) => m.version)).toEqual(['0034', '0035', '0036', '0037', '0038']);

    // Verify EvidenceArtifactRepository can insert undertaking_discharge after re-apply
    const evRepo = new TenantEvidenceArtifactRepository();
    const created = await evRepo.createArtifact(ctx, {
      id: 'EVI-M0034-2',
      blobKey: `tenants/${tenantId}/evidence/reapplied.pdf`,
      subjectType: 'register',
      subjectId: 'UND-000002',
      purpose: 'undertaking_discharge',
      fileName: 'reapplied.pdf',
      contentType: 'application/pdf',
      byteSize: 256,
      sha256: 'b'.repeat(64),
      scanStatus: 'clean',
      uploadedByPersonId: 'P-000005',
      uploadedAt: new Date().toISOString(),
    });
    expect(created.purpose).toBe('undertaking_discharge');
  });

  it('0034 home_pages rollout handles no layout, saved without panel, and saved already containing panel without duplicating or altering other settings', async () => {
    const tNone = 's205-hp-none';
    const tWithout = 's205-hp-without';
    const tWith = 's205-hp-with';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tNone, environment: 'test' },
        { tenantId: tWithout, environment: 'test' },
        { tenantId: tWith, environment: 'test' },
      ],
    });
    const runner = new TenantMigrationRunner();
    const catRepo = new TenantCatalogueRepository();

    // (a) No saved home_pages config
    const ctxNone = makeIsolatedCtx(tNone);
    await runner.applyUp(ctxNone, CORE_TENANT_MIGRATIONS);
    expect(await catRepo.getModuleConfig(ctxNone, 'home_pages')).toBeNull();

    // (b) Saved layout without panel
    const ctxWithout = makeIsolatedCtx(tWithout);
    await runner.applyUp(ctxWithout, CORE_TENANT_MIGRATIONS);
    await runner.rollbackVersion(ctxWithout, '0038');
    await runner.rollbackVersion(ctxWithout, '0037');
    await runner.rollbackVersion(ctxWithout, '0036');
    await runner.rollbackVersion(ctxWithout, '0035');
    await runner.rollbackVersion(ctxWithout, '0034');
    const seedWithoutClient = await createDirectMigrationClient({ ctx: ctxWithout });
    try {
      await seedWithoutClient.query(
        `INSERT INTO public.tenant_module_configs (tenant_id, config_key, config_json, updated_by_id, updated_at)
         VALUES ($1, 'home_pages', $2::jsonb, 'P-ADMIN', NOW())
         ON CONFLICT (tenant_id, config_key) DO UPDATE SET config_json = EXCLUDED.config_json`,
        [
          tWithout,
          JSON.stringify({
            roles: [
              {
                key: 'fee_earner',
                label: 'Fee Earner Custom',
                primaryPanels: ['my_matters'],
                summaryPanels: ['my_time_and_wip'],
              },
              {
                key: 'partner',
                label: 'Partner Custom',
                primaryPanels: ['my_matters'],
                summaryPanels: ['to_do'],
              },
              {
                key: 'supervisor',
                label: 'Supervisor Custom',
                primaryPanels: ['my_matters'],
                summaryPanels: ['to_do'],
              },
              {
                key: 'finance',
                label: 'Finance Custom',
                primaryPanels: ['wip_and_debt'],
                summaryPanels: [],
              },
            ],
            firmSettings: { workingDayPaceHours: 6.5 },
            lastViewingRoleByUserId: { 'P-1': 'partner' },
            updatedAt: '2026-12-01T09:00:00.000Z',
            updatedById: 'P-ADMIN',
          }),
        ],
      );
    } finally {
      await seedWithoutClient.end();
    }
    await runner.applyUp(ctxWithout, CORE_TENANT_MIGRATIONS);
    const savedWithout = await catRepo.getModuleConfig<{
      roles: Array<{ key: string; label: string; primaryPanels: string[]; summaryPanels: string[] }>;
      firmSettings: { workingDayPaceHours: number };
      lastViewingRoleByUserId: Record<string, string>;
      defaultPanelRollouts?: Record<string, string>;
    }>(ctxWithout, 'home_pages');
    expect(savedWithout?.firmSettings).toEqual({ workingDayPaceHours: 6.5 });
    expect(savedWithout?.lastViewingRoleByUserId).toEqual({ 'P-1': 'partner' });
    expect(savedWithout?.defaultPanelRollouts?.s2_05_undertakings_panel).toBeTruthy();
    expect(savedWithout?.roles.find((r) => r.key === 'fee_earner')?.summaryPanels).toEqual([
      'my_time_and_wip',
      'undertakings_and_file_reviews',
    ]);
    expect(savedWithout?.roles.find((r) => r.key === 'partner')?.summaryPanels).toEqual([
      'to_do',
      'undertakings_and_file_reviews',
    ]);
    expect(savedWithout?.roles.find((r) => r.key === 'supervisor')?.summaryPanels).toEqual([
      'to_do',
      'undertakings_and_file_reviews',
    ]);
    expect(savedWithout?.roles.find((r) => r.key === 'finance')?.summaryPanels).toEqual([]);
    expect(savedWithout?.roles.find((r) => r.key === 'fee_earner')?.label).toBe('Fee Earner Custom');

    // (c) Saved layout already containing panel (primaryPanels on partner, summaryPanels on fee_earner)
    const ctxWith = makeIsolatedCtx(tWith);
    await runner.applyUp(ctxWith, CORE_TENANT_MIGRATIONS);
    await runner.rollbackVersion(ctxWith, '0038');
    await runner.rollbackVersion(ctxWith, '0037');
    await runner.rollbackVersion(ctxWith, '0036');
    await runner.rollbackVersion(ctxWith, '0035');
    await runner.rollbackVersion(ctxWith, '0034');
    const seedWithClient = await createDirectMigrationClient({ ctx: ctxWith });
    try {
      await seedWithClient.query(
        `INSERT INTO public.tenant_module_configs (tenant_id, config_key, config_json, updated_by_id, updated_at)
         VALUES ($1, 'home_pages', $2::jsonb, 'P-ADMIN', NOW())
         ON CONFLICT (tenant_id, config_key) DO UPDATE SET config_json = EXCLUDED.config_json`,
        [
          tWith,
          JSON.stringify({
            roles: [
              {
                key: 'fee_earner',
                primaryPanels: ['my_matters'],
                summaryPanels: ['my_time_and_wip', 'undertakings_and_file_reviews'],
              },
              {
                key: 'partner',
                primaryPanels: ['undertakings_and_file_reviews'],
                summaryPanels: ['to_do'],
              },
            ],
            firmSettings: { workingDayPaceHours: 7.0 },
          }),
        ],
      );
    } finally {
      await seedWithClient.end();
    }
    await runner.applyUp(ctxWith, CORE_TENANT_MIGRATIONS);
    const savedWith = await catRepo.getModuleConfig<{
      roles: Array<{ key: string; primaryPanels: string[]; summaryPanels: string[] }>;
      firmSettings: { workingDayPaceHours: number };
      defaultPanelRollouts?: Record<string, string>;
    }>(ctxWith, 'home_pages');
    expect(savedWith?.firmSettings).toEqual({ workingDayPaceHours: 7.0 });
    expect(
      savedWith?.roles
        .find((r) => r.key === 'fee_earner')
        ?.summaryPanels.filter((p) => p === 'undertakings_and_file_reviews'),
    ).toHaveLength(1);
    expect(
      savedWith?.roles
        .find((r) => r.key === 'partner')
        ?.primaryPanels.filter((p) => p === 'undertakings_and_file_reviews'),
    ).toHaveLength(1);
    expect(
      savedWith?.roles
        .find((r) => r.key === 'partner')
        ?.summaryPanels.filter((p) => p === 'undertakings_and_file_reviews'),
    ).toHaveLength(0);
  });

  it('task-reminders (tenant_reminder_rollout) and register-reminders still work after 0034, with two-tenant isolation and forged claim rejection', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctxATask = makeIsolatedCtx(tenantA, 'system:task-reminders', ['task:run_reminders']);
    const ctxAReg = makeIsolatedCtx(tenantA, 'system:register-reminders', ['register:run_reminders']);

    const taskOutcome = await executeTaskRemindersForTenant(ctxATask, {
      triggerSource: 'manual',
      triggeredById: 'system:task-reminders',
      defaultRunHourLocal: 8,
    });
    expect(taskOutcome.outcome).toBe('executed');
    const taskLocalDate = taskOutcome.localDate;

    const regOutcome = await executeRegisterRemindersForTenant(ctxAReg, {
      triggerSource: 'manual',
      triggeredById: 'system:register-reminders',
      defaultRunHourLocal: 8,
    });
    expect(regOutcome.outcome).toBe('executed');
    const regLocalDate = regOutcome.localDate;

    // Separate rollout tables (independent dates) and forged-claim rejection
    const regRepo = new TenantRegisterRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    // Passing a different date later must not replace the stored rollout date initialized by each job run.
    expect(await regRepo.getOrInitUndertakingReminderRolloutDate(ctxAReg, '2020-01-01')).toBe(regLocalDate);
    const taskDate = await taskRepo.getOrInitReminderRolloutDate(ctxATask, '2020-01-02');
    expect(taskDate).toBe(taskLocalDate);

    // Forged-claim rejection
    const forgedCtxB: TenantContext = { ...ctxAReg, tenantId: tenantB };
    await expect(
      regRepo.getOrInitUndertakingReminderRolloutDate(forgedCtxB, regLocalDate),
    ).rejects.toThrow();

    // clearTenantData removes undertaking_reminder_rollout without affecting tenant_reminder_rollout
    await regRepo.clearTenantData(ctxAReg);
    const reInitDate = await regRepo.getOrInitUndertakingReminderRolloutDate(ctxAReg, '2020-02-05');
    expect(reInitDate).toBe('2020-02-05');
    expect(await taskRepo.getOrInitReminderRolloutDate(ctxATask, '2020-02-05')).toBe(taskLocalDate);
  });

  it('R1070: clamps weakened undertaking overrides on read (logs warning, never throws) and refuses them on save', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const warnLogs: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warnLogs.push(String(msg));
    });

    const weakenedOverride: RegistersConfiguration = {
      ...DEFAULT_REGISTERS_CONFIG,
      typeOverrides: {
        undertaking: {
          enabled: false,
          reminderSchedule: {
            enabled: false,
            recipientMode: 'owner_only',
          },
        },
      },
    };

    const resolved = resolveEffectiveRegisterTypes(DEFAULT_REGISTERS_CONFIG, weakenedOverride);
    const undertaking = resolved.find((t) => t.key === 'undertaking');
    expect(undertaking).toBeDefined();
    expect(undertaking?.enabled).toBe(true);
    expect(undertaking?.reminderSchedule.enabled).toBe(true);
    expect(undertaking?.reminderSchedule.recipientMode).toBe('matter_team_and_owner');
    expect(warnLogs.some((l) => l.includes('registers.undertaking_override_clamped'))).toBe(true);

    // Saving a weakened override MUST be refused
    setTestActorSession('P-000001', { tenantId: tenantA, roles: ['admin'], mfaVerified: true });
    const saveResult = await runAsTestActor(
      'P-000001',
      () =>
        saveRegistersConfigRecord(weakenedOverride, 'Attempt weakened undertaking config', 'P-000001', {
          mfaVerified: true,
        }),
      { tenantId: tenantA, roles: ['admin'], mfaVerified: true },
    );
    expect(saveResult.ok).toBe(false);
    if (!saveResult.ok) {
      expect(saveResult.code).toBe('VALIDATION_ERROR');
    }

    warnSpy.mockRestore();
  });
});
