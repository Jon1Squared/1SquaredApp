import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_API_VERSION,
  CORE_REQUIRED_SCHEMA_VERSION,
  CORE_TENANT_MIGRATIONS,
  MATTER_HANDOVERS_MIGRATION_0035,
  TenantMatterHandoverRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  TenantPartyRepository,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  clearMigratedPostgresModulesForTenant,
  importFirmStoreModulesToPostgres,
} from '@/server/storePostgresImport';
import {
  executeMerge,
  reassignLeaverOwnedRecords,
  saveMatterRecord,
} from '@/server/services';
import {
  HANDOVER_RECIPIENT_INELIGIBLE_CODE,
  MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE,
  resolveMatterRoleFieldsForSave,
} from '@/server/matterHandoverServices';
import { getAuditRepository } from '@/platform/tenantRuntime';
import type { Matter, OrgStructureCatalogue, Person } from '@/domain/types';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: string[] = ['partner', 'admin'],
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
    correlationId: `corr-s206a-${tenantId}-${actorId}`,
  });
}

describe('S2-06a Commit 2: Migration 0035, @platform/core-api 2.11.0, outbox cancelled_handover, repo isolation, reset & merge', () => {
  afterEach(() => {
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('1. Bumps CORE_API_VERSION to 2.12.0, CORE_REQUIRED_SCHEMA_VERSION to 0036, and separates email vs Teams CHECK lists (R1115)', () => {
    expect(CORE_API_VERSION).toBe('2.13.0');
    expect(CORE_REQUIRED_SCHEMA_VERSION).toBe('0038');
    expect(CORE_TENANT_MIGRATIONS.find((m) => m.version === '0035')).toEqual(
      MATTER_HANDOVERS_MIGRATION_0035,
    );
    expect(MATTER_HANDOVERS_MIGRATION_0035.upSql).toContain('dropped_chase_stopped');
    expect(MATTER_HANDOVERS_MIGRATION_0035.upSql).toContain('dropped_unbound');
    expect(MATTER_HANDOVERS_MIGRATION_0035.upSql).not.toMatch(/\bGRANT\b/i);
  });

  it('2. Migration 0035 round-trips up -> down -> up with cancelled_handover rows in BOTH outboxes and preserves prior CHECK lists (R1115)', async () => {
    const tenantId = 's206a-mig0035-roundtrip';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeCtx(tenantId, 'system:migrate');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `DELETE FROM public.email_outbox WHERE tenant_id = $1 AND id = 'OUT-0035-EMAIL'`,
        [tenantId],
      );
      await direct.query(
        `DELETE FROM public.teams_activity_outbox WHERE tenant_id = $1 AND id = 'OUT-0035-TEAMS'`,
        [tenantId],
      );

      // Separate email vs Teams statuses work under 0035
      await direct.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id,
           recipients_json, subject, html_body, text_body, status, last_error_code
         ) VALUES (
           $1, 'OUT-0035-EMAIL', 'idem-0035-email', 'notification.task_assigned', 'corr-0035-e',
           '{"to":["test@example.test"]}'::jsonb, 'Subj', '<p>Body</p>', 'Body', 'cancelled_handover', 'cancelled_handover'
         )`,
        [tenantId],
      );
      await direct.query(
        `INSERT INTO public.teams_activity_outbox (
           tenant_id, id, idempotency_key, recipient_person_id, activity_type,
           preview_text, deep_link_path, correlation_id, status, last_error_code
         ) VALUES (
           $1, 'OUT-0035-TEAMS', 'idem-0035-teams', 'P-000001', 'taskAssigned',
           'Preview', '/tasks/TSK-1', 'corr-0035-t', 'cancelled_handover', 'cancelled_handover'
         )`,
        [tenantId],
      );

      // Email rejects Teams-only dropped_unbound; Teams rejects email-only dropped_chase_stopped
      await expect(
        direct.query(
          `INSERT INTO public.email_outbox (
             tenant_id, id, idempotency_key, template_key, correlation_id,
             recipients_json, subject, html_body, text_body, status
           ) VALUES (
             $1, 'OUT-0035-EMAIL-BAD', 'idem-0035-ebad', 'notification.task_assigned', 'corr-0035-eb',
             '{"to":["test@example.test"]}'::jsonb, 'Subj', '<p>Body</p>', 'Body', 'dropped_unbound'
           )`,
          [tenantId],
        ),
      ).rejects.toThrow(/SQLSTATE 23514|check constraint/i);

      await expect(
        direct.query(
          `INSERT INTO public.teams_activity_outbox (
             tenant_id, id, idempotency_key, recipient_person_id, activity_type,
             preview_text, deep_link_path, correlation_id, status
           ) VALUES (
             $1, 'OUT-0035-TEAMS-BAD', 'idem-0035-tbad', 'P-000001', 'taskAssigned',
             'Preview', '/tasks/TSK-1', 'corr-0035-tb', 'dropped_chase_stopped'
           )`,
          [tenantId],
        ),
      ).rejects.toThrow(/SQLSTATE 23514|check constraint/i);

      // Verify down rolls back cleanly and maps cancelled_handover -> dropped_allowlist in both tables
      expect(await runner.rollbackVersion(ctx, '0038')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0037')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0036')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0035')).toBe(true);

      const emailAfterDown = await direct.query<{ status: string }>(
        `SELECT status FROM public.email_outbox WHERE tenant_id = $1 AND id = 'OUT-0035-EMAIL'`,
        [tenantId],
      );
      const teamsAfterDown = await direct.query<{ status: string }>(
        `SELECT status FROM public.teams_activity_outbox WHERE tenant_id = $1 AND id = 'OUT-0035-TEAMS'`,
        [tenantId],
      );
      expect(emailAfterDown.rows[0]?.status).toBe('dropped_allowlist');
      expect(teamsAfterDown.rows[0]?.status).toBe('dropped_allowlist');

      // Down restores CHECK constraints rejecting cancelled_handover
      await expect(
        direct.query(
          `UPDATE public.email_outbox SET status = 'cancelled_handover' WHERE tenant_id = $1 AND id = 'OUT-0035-EMAIL'`,
          [tenantId],
        ),
      ).rejects.toThrow(/SQLSTATE 23514|check constraint/i);
      await expect(
        direct.query(
          `UPDATE public.teams_activity_outbox SET status = 'cancelled_handover' WHERE tenant_id = $1 AND id = 'OUT-0035-TEAMS'`,
          [tenantId],
        ),
      ).rejects.toThrow(/SQLSTATE 23514|check constraint/i);

      // Re-apply 0035 & 0036 cleanly
      const reapplied = await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
      expect(reapplied.map((m) => m.version)).toEqual(['0035', '0036', '0037', '0038']);
    } finally {
      await direct.end();
    }
  }, 45_000);

  it('3. Scrubs expired cancelled_handover rows in BOTH email and Teams outboxes and preserves pre-0035 leaver/outbox behaviour (R1115)', async () => {
    const tenantId = 's206a-scrub-compat';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeCtx(tenantId, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
    const seed = createSeedStore();
    await clearMigratedPostgresModulesForTenant({ ctx });
    await importFirmStoreModulesToPostgres({
      ctx,
      store: seed,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctx.tenantId },
    });

    const outboxRepo = new TenantOutboxRepository();
    const oldIso = new Date('2020-01-01T00:00:00.000Z').toISOString();
    const now = new Date('2020-03-01T00:00:00.000Z');

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id,
           recipients_json, subject, html_body, text_body, status, updated_at, created_at
         ) VALUES (
           $1, 'OUT-SCRUB-E', 'idem-scrub-e', 'notification.task_assigned', 'corr-scrub-e',
           '{"to":["old@example.test"]}'::jsonb, 'Old Subj', '<p>Old</p>', 'Old', 'cancelled_handover', $2::timestamptz, $2::timestamptz
         )`,
        [tenantId, oldIso],
      );
      await direct.query(
        `INSERT INTO public.teams_activity_outbox (
           tenant_id, id, idempotency_key, recipient_person_id, activity_type,
           preview_text, deep_link_path, correlation_id, status, updated_at, created_at
         ) VALUES (
           $1, 'OUT-SCRUB-T', 'idem-scrub-t', 'P-000001', 'taskAssigned',
           'Old preview', '/tasks/TSK-1', 'corr-scrub-t', 'cancelled_handover', $2::timestamptz, $2::timestamptz
         )`,
        [tenantId, oldIso],
      );
    } finally {
      await direct.end();
    }

    const emailScrub = await outboxRepo.scrubExpiredOutboxContent(ctx, {
      retentionDays: 30,
      now,
    });
    const teamsScrub = await outboxRepo.scrubExpiredTeamsOutboxContent(ctx, {
      retentionDays: 30,
      now,
    });
    expect(emailScrub.scrubbedCount).toBe(1);
    expect(teamsScrub.scrubbedCount).toBe(1);

    // Pre-0035 outbox sending (email + Teams) and pre-0035 scrubber SQL queries still work after 0035
    const emailEnq = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'idem-pre0035-send-email',
      templateKey: 'notification.task_assigned',
      recipients: { to: ['active@example.test'] },
      subject: 'Pre-0035 email check',
      htmlBody: '<p>OK</p>',
      textBody: 'OK',
      recipientPersonId: 'P-000001',
      correlationId: 'corr-pre0035-e',
    });
    const emailClaimed = await outboxRepo.claimDueOutboxBatch(ctx, {
      limit: 10,
      claimToken: 'tok-pre0035-e',
    });
    expect(emailClaimed.some((r) => r.id === emailEnq.record.id)).toBe(true);
    const emailSent = await outboxRepo.markOutboxSent(ctx, {
      id: emailEnq.record.id,
      claimToken: 'tok-pre0035-e',
      providerMessageId: 'msg-pre0035-e',
    });
    expect(emailSent.updated).toBe(true);
    expect(emailSent.record?.status).toBe('sent');

    const teamsEnq = await outboxRepo.enqueueTeamsActivity(ctx, {
      idempotencyKey: 'idem-pre0035-send-teams',
      recipientPersonId: 'P-000001',
      activityType: 'taskAssigned',
      previewText: 'Pre-0035 teams check',
      deepLinkPath: '/tasks/TSK-1',
      correlationId: 'corr-pre0035-t',
    });
    const teamsClaimed = await outboxRepo.claimDueTeamsOutboxBatch(ctx, {
      limit: 10,
      claimToken: 'tok-pre0035-t',
    });
    expect(teamsClaimed.some((r) => r.id === teamsEnq.record.id)).toBe(true);
    const teamsSent = await outboxRepo.markTeamsOutboxSent(ctx, {
      id: teamsEnq.record.id,
      claimToken: 'tok-pre0035-t',
      providerRequestId: 'req-pre0035-t',
    });
    expect(teamsSent.updated).toBe(true);
    expect(teamsSent.record?.status).toBe('sent');

    // Verify pre-0035 scrubber SQL filter (without cancelled_handover) executes cleanly on 0035
    const pre0035ScrubCheck = await createDirectMigrationClient({ ctx });
    try {
      const eRes = await pre0035ScrubCheck.query(
        `SELECT id FROM public.email_outbox
          WHERE tenant_id = $1 AND content_scrubbed_at IS NULL
            AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent')`,
        [tenantId],
      );
      const tRes = await pre0035ScrubCheck.query(
        `SELECT id FROM public.teams_activity_outbox
          WHERE tenant_id = $1 AND content_scrubbed_at IS NULL
            AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_unbound', 'failed_permanent')`,
        [tenantId],
      );
      expect(eRes.rows.length).toBeGreaterThanOrEqual(1);
      expect(tRes.rows.length).toBeGreaterThanOrEqual(1);
    } finally {
      await pre0035ScrubCheck.end();
    }

    // Pre-0035 leaver process still works cleanly after 0035 is applied
    const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
    const leaver = allPeople.find((p) => p.isEmployee && p.employment?.status === 'Leaver');
    const active = allPeople.find((p) => p.isEmployee && p.employment?.status === 'Active');
    if (leaver && active) {
      const res = await runAsTestActor(
        active.id,
        () => reassignLeaverOwnedRecords(leaver.id, active.id, active.id),
        ctx,
      );
      expect(res.error).toBeUndefined();
    }
  }, 45_000);

  it('4. Two-tenant isolation, forged claims, tampered IDs, demo reset with proposed + accepted handovers, single delete guards, and person merge (R1116)', async () => {
    const tenantA = 's206a-iso-alpha';
    const tenantB = 's206a-iso-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantA, environment: 'test' },
        { tenantId: tenantB, environment: 'test' },
      ],
    });
    const ctxA = makeCtx(tenantA, 'P-000001');
    const ctxB = makeCtx(tenantB, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxA, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxB, CORE_TENANT_MIGRATIONS);

    const seed = createSeedStore();
    await clearMigratedPostgresModulesForTenant({ ctx: ctxA });
    await clearMigratedPostgresModulesForTenant({ ctx: ctxB });
    const baseCfg = getActiveTenantConfiguration();
    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: seed,
      tenantConfig: { ...baseCfg, tenantId: ctxA.tenantId },
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: seed,
      tenantConfig: { ...baseCfg, tenantId: ctxB.tenantId },
    });

    const handoverRepo = new TenantMatterHandoverRepository();
    const matterRepo = new TenantMatterRepository();
    const partyRepo = new TenantPartyRepository();

    const mattersA = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA);
    const matterA1 = mattersA[0]!;
    const matterA2 = mattersA[1]!;

    // Create both a proposed and an accepted handover in tenant A
    const created = await handoverRepo.withTenantTransaction(ctxA, async (tx) => {
      const proposed = await handoverRepo.createHandoverInTx(tx, ctxA, {
        kind: 'interactive',
        matterId: matterA1.id,
        fromPersonId: 'P-000001',
        toPersonId: 'P-000002',
        rolesToTransfer: ['leadFeeEarner'],
        moveTeamMembership: false,
        handoverNote: 'Secret Alpha Note',
        status: 'proposed',
        proposedById: 'P-000001',
      });
      const accepted = await handoverRepo.createHandoverInTx(tx, ctxA, {
        kind: 'interactive',
        matterId: matterA2.id,
        fromPersonId: 'P-000001',
        toPersonId: 'P-000003',
        rolesToTransfer: ['responsiblePartner'],
        moveTeamMembership: false,
        handoverNote: 'Accepted Alpha Note',
        status: 'accepted',
        proposedById: 'P-000001',
        decidedById: 'P-000003',
        decidedAt: new Date().toISOString(),
      });
      await handoverRepo.insertHandoverItemsInTx(tx, ctxA, accepted.id, [
        {
          recordType: 'matter',
          recordId: matterA2.id,
          fieldKey: 'responsiblePartnerId',
          outcome: 'moved',
        },
      ]);
      // Unique index blocks second open proposal on same matter
      return { proposed, accepted };
    });

    await expect(
      handoverRepo.withTenantTransaction(ctxA, (tx) =>
        handoverRepo.createHandoverInTx(tx, ctxA, {
          kind: 'interactive',
          matterId: matterA1.id,
          fromPersonId: 'P-000001',
          toPersonId: 'P-000003',
          rolesToTransfer: ['responsiblePartner'],
          moveTeamMembership: false,
          status: 'proposed',
          proposedById: 'P-000001',
        }),
      ),
    ).rejects.toThrow(/SQLSTATE 23505|unique constraint/i);

    // Cross-tenant read with tampered ID returns null / empty
    expect(await handoverRepo.getHandoverById(ctxB, created.proposed.id)).toBeNull();
    expect(await handoverRepo.listHandoverItems(ctxB, created.accepted.id)).toEqual([]);

    // Forged tenant claim pattern `{ ...ctxA, tenantId: ctxB.tenantId }` must be rejected by DB role isolation
    const forgedCtx: TenantContext = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      handoverRepo.getHandoverById(forgedCtx, created.proposed.id),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED|SQLSTATE 42501/);
    await expect(
      handoverRepo.listHandoversForMatter(forgedCtx, matterA1.id),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED|SQLSTATE 42501/);

    // Single delete guards reject deleting referenced matter or person cleanly
    await expect(matterRepo.deleteMatterById(ctxA, matterA1.id)).rejects.toThrow(
      /handover records/i,
    );
    await expect(partyRepo.deletePersonById(ctxA, 'P-000002')).rejects.toThrow(
      /handover records/i,
    );

    // Person merge via real executeMerge service repoints handover columns, cancels self-proposal,
    // closes acceptance task, and writes exactly 1 matter-handover-cancelled audit entry (R1126, R1123).
    // executeMerge forbids merging employee/leaver records (services.ts:11583), so test with two non-employee contacts.
    const allPeopleA = await partyRepo.listAllPeople<Person>(ctxA);
    const nonEmpPeople = allPeopleA.filter((p) => !p.isEmployee && !p.mergedIntoId && !p.employment);
    expect(nonEmpPeople.length).toBeGreaterThanOrEqual(2);
    const extSurvivor = nonEmpPeople[0]!;
    const extMerged = nonEmpPeople[1]!;

    const mergeTask = await getTaskWorkflowRepository().allocateNextTaskId(ctxA);
    let mergeHoId = '';
    await handoverRepo.withTenantTransaction(ctxA, async (tx) => {
      await getTaskWorkflowRepository().upsertTaskInTx(tx, ctxA, {
        id: mergeTask,
        reference: mergeTask,
        title: 'Handover acceptance',
        description: '',
        taskTypeId: '',
        priorityId: '',
        dueAt: '',
        status: 'To do',
        assignedTeamId: null,
        assignedPersonId: extMerged.id,
        assignedPersonIds: [extMerged.id],
        linkedRecords: [{ recordType: 'matter', recordId: matterA1.id }],
        autoTrigger: 'handover_accept',
        createdById: 'P-000001',
        updatedById: 'P-000001',
        completedById: null,
        completedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        comments: [],
      });
      await handoverRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctxA, {
        handoverId: created.proposed.id,
        actorId: 'P-000001',
        decisionNote: 'Clearing prior proposal before merge test.',
      });
      const mergeHo = await handoverRepo.createHandoverInTx(tx, ctxA, {
        kind: 'interactive',
        matterId: matterA1.id,
        fromPersonId: extSurvivor.id,
        toPersonId: extMerged.id,
        rolesToTransfer: ['leadFeeEarner'],
        moveTeamMembership: false,
        status: 'proposed',
        proposedById: 'P-000001',
        acceptanceTaskId: mergeTask,
      });
      mergeHoId = mergeHo.id;
    });
    setActiveTenantConfigForTesting({
      ...getActiveTenantConfiguration(),
      tenantId: ctxA.tenantId,
    });
    try {
      const mergeAdminCtx = makeCtx(ctxA.tenantId, 'P-000004', ['admin'], true);
      const mergeRes = await runAsTestActor(
        'P-000004',
        () =>
          executeMerge('person', extSurvivor.id, extMerged.id, 'P-000004', {
            mfaVerified: true,
          }),
        mergeAdminCtx,
      );
      expect(mergeRes.id).toBeTruthy();
    } finally {
      setActiveTenantConfigForTesting(null);
    }
    const afterMerge = await handoverRepo.getHandoverById(ctxA, mergeHoId);
    expect(afterMerge?.toPersonId).toBe(extSurvivor.id);
    expect(afterMerge?.status).toBe('cancelled');
    const mergedTaskAfter = await getTaskWorkflowRepository().getTaskById(ctxA, mergeTask);
    expect(mergedTaskAfter?.status).toBe('Cancelled');
    const mergeAudits = await getAuditRepository().listAuditEntriesForRecord(
      ctxA,
      'matter_handover',
      mergeHoId,
    );
    expect(mergeAudits.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(1);

    // Full demo reset succeeds with proposed + accepted handovers in place (`R1116`)
    await handoverRepo.withTenantTransaction(ctxA, (tx) =>
      handoverRepo.createHandoverInTx(tx, ctxA, {
        kind: 'interactive',
        matterId: matterA1.id,
        fromPersonId: 'P-000001',
        toPersonId: 'P-000004',
        rolesToTransfer: ['leadFeeEarner'],
        moveTeamMembership: false,
        status: 'proposed',
        proposedById: 'P-000001',
      }),
    );
    await clearMigratedPostgresModulesForTenant({ ctx: ctxA });
    expect(await handoverRepo.listHandoversForMatter(ctxA, matterA1.id)).toEqual([]);
    expect(await handoverRepo.listHandoversForMatter(ctxA, matterA2.id)).toEqual([]);
  }, 60_000);
});

describe('S2-06a Commit 3: S2-D10/S2-D14 ownership controls, R1109 omitted/null/empty & pms_import, R1092 clear-then-fill', () => {
  afterEach(() => {
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('5. resolveMatterRoleFieldsForSave treats undefined as no-change on existing matters and falls back to byId only on create (R1109)', () => {
    expect(
      resolveMatterRoleFieldsForSave({
        input: {},
        existing: {
          responsiblePartnerId: null,
          supervisingPartnerId: 'P-SUP',
          leadFeeEarnerId: null,
        },
        byId: 'P-ACTOR',
      }),
    ).toEqual({
      responsiblePartnerId: null,
      supervisingPartnerId: 'P-SUP',
      leadFeeEarnerId: null,
    });

    expect(
      resolveMatterRoleFieldsForSave({
        input: {
          responsiblePartnerId: '',
          supervisingPartnerId: null,
          leadFeeEarnerId: '  P-NEW  ',
        },
        existing: {
          responsiblePartnerId: 'P-OLD',
          supervisingPartnerId: 'P-SUP',
          leadFeeEarnerId: null,
        },
        byId: 'P-ACTOR',
      }),
    ).toEqual({
      responsiblePartnerId: null,
      supervisingPartnerId: null,
      leadFeeEarnerId: 'P-NEW',
    });

    expect(
      resolveMatterRoleFieldsForSave({
        input: {},
        existing: null,
        byId: 'P-ACTOR',
      }),
    ).toEqual({
      responsiblePartnerId: 'P-ACTOR',
      supervisingPartnerId: 'P-ACTOR',
      leadFeeEarnerId: 'P-ACTOR',
    });
  });

  it('6. saveMatterRecord enforces handover-only on opened matters (including pms_import & clear-then-fill R1092), keeps omitted empty roles null (R1109), allows teamMemberIds on matter:edit (R1076), and allows empty-role fill with audit', async () => {
    const tenantId = 'not-a-law-firm';
    const ctx = makeCtx(tenantId, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
    const seed = createSeedStore();
    await clearMigratedPostgresModulesForTenant({ ctx });
    await importFirmStoreModulesToPostgres({
      ctx,
      store: seed,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId },
    });

    const matterRepo = getMatterRepository();
    const partyRepo = getPartyRepository();
    const allMatters = await matterRepo.listAllMattersUnfiltered<Matter>(ctx);
    const allPeople = await partyRepo.listAllPeople<Person>(ctx);
    const openedMatter = allMatters.find(
      (m) =>
        m.matterNumber &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall &&
        m.responsiblePartnerId &&
        m.leadFeeEarnerId &&
        m.practiceAreaId,
    )!;
    expect(openedMatter).toBeDefined();

    // Find an active fee earner/partner in the same practice area as the opened matter
    const actor = allPeople.find((p) => p.id === openedMatter.responsiblePartnerId)!;
    const altColleague = allPeople.find(
      (p) =>
        p.isEmployee &&
        p.employment?.status === 'Active' &&
        p.id !== openedMatter.responsiblePartnerId &&
        p.id !== openedMatter.leadFeeEarnerId &&
        p.id !== openedMatter.supervisingPartnerId &&
        p.id !== openedMatter.clientId &&
        !(openedMatter.additionalClientIds ?? []).includes(p.id),
    )!;
    expect(actor).toBeDefined();
    expect(altColleague).toBeDefined();

    // 6a. Replacing a populated role on an opened matter is refused (MATTER_OWNERSHIP_HANDOVER_REQUIRED)
    const replaceRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            responsiblePartnerId: altColleague.id,
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(replaceRes.matter).toBeNull();
    expect(replaceRes.code).toBe(MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE);

    // 6b. Clearing a populated role with '' or null is refused (R1092 / R1109)
    const clearEmptyStrRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            leadFeeEarnerId: '',
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(clearEmptyStrRes.matter).toBeNull();
    expect(clearEmptyStrRes.code).toBe(MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE);

    const clearNullRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            supervisingPartnerId: null,
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(clearNullRes.matter).toBeNull();
    expect(clearNullRes.code).toBe(MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE);

    // 6c. pms_import caller is ALSO bound by opened-matter ownership rules (R1109)
    const pmsReplaceRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            leadFeeEarnerId: altColleague.id,
          },
          { id: openedMatter.id, byId: actor.id, source: 'pms_import' },
        ),
      ctx,
    );
    expect(pmsReplaceRes.matter).toBeNull();
    expect(pmsReplaceRes.code).toBe(MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE);

    // 6d. Editing teamMemberIds stays allowed under matter:edit (R1076)
    const nextTeam = Array.from(
      new Set([...(openedMatter.teamMemberIds ?? []), altColleague.id]),
    );
    const teamEditRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            teamMemberIds: nextTeam,
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(teamEditRes.errors).toBeUndefined();
    expect(teamEditRes.matter?.teamMemberIds).toContain(altColleague.id);

    // 6e. Clear supervisingPartnerId directly in DB to simulate an empty role on an opened matter
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters SET supervisor_id = NULL WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct.end();
    }

    // Omitting supervisingPartnerId on save leaves it NULL (never falls back to opts.byId, R1109)
    const omitRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: `${openedMatter.title} (edited)`,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(omitRes.errors).toBeUndefined();
    expect(omitRes.matter?.supervisingPartnerId).toBeNull();

    // Filling the empty role with an ineligible recipient (client/leaver) returns HANDOVER_RECIPIENT_INELIGIBLE
    const leaver = allPeople.find((p) => p.isEmployee && p.employment?.status === 'Leaver');
    if (leaver) {
      const badFillRes = await runAsTestActor(
        actor.id,
        () =>
          saveMatterRecord(
            {
              title: omitRes.matter!.title,
              clientId: openedMatter.clientId,
              practiceAreaId: openedMatter.practiceAreaId,
              workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
              supervisingPartnerId: leaver.id,
            },
            { id: openedMatter.id, byId: actor.id },
          ),
        ctx,
      );
      expect(badFillRes.matter).toBeNull();
      expect(badFillRes.code).toBe(HANDOVER_RECIPIENT_INELIGIBLE_CODE);
    }

    // Filling the empty role with an eligible active colleague by a matter:reassign_ownership holder succeeds and writes audit
    const fillRes = await runAsTestActor(
      actor.id,
      () =>
        saveMatterRecord(
          {
            title: omitRes.matter!.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            supervisingPartnerId: actor.id,
          },
          { id: openedMatter.id, byId: actor.id },
        ),
      ctx,
    );
    expect(fillRes.errors).toBeUndefined();
    expect(fillRes.matter?.supervisingPartnerId).toBe(actor.id);

    const auditEntries = await getAuditRepository().listAuditEntriesForRecord(
      ctx,
      'matter',
      openedMatter.id,
    );
    expect(
      auditEntries.some(
        (e) => e.action === 'matter-empty-role-filled' && e.field === 'supervisingPartnerId',
      ),
    ).toBe(true);
  }, 60_000);

  it('6b. Draft/prospective matters allow dept/team/role edits on matter:edit (S2-D14) and tenant RBAC override for matter:reassign_ownership is respected on opened matters (S2-D10)', async () => {
    const tenantId = 'not-a-law-firm';
    const ctx = makeCtx(tenantId, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
    const seed = createSeedStore();
    await clearMigratedPostgresModulesForTenant({ ctx });
    await importFirmStoreModulesToPostgres({
      ctx,
      store: seed,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId },
    });

    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const hrRepo = getHrAndRbacRepository();
    const catRepo = getCatalogueRepository();
    const allPeople = await partyRepo.listAllPeople<Person>(ctx);
    const allMatters = await matterRepo.listAllMattersUnfiltered<Matter>(ctx);
    const orgStructure = await catRepo.getOrgStructureConfig<OrgStructureCatalogue>(ctx);
    const activeDepts = (orgStructure?.departments ?? []).filter((d) => d.active);
    const deptA = activeDepts[0]!;
    const deptB = activeDepts[1] ?? deptA;
    const teamB = (orgStructure?.teamsOrPracticeGroups ?? []).find(
      (t) => t.active && t.parentDepartmentId === deptB.id,
    );

    const openedMatter = allMatters.find(
      (m) =>
        m.matterNumber &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall &&
        m.responsiblePartnerId &&
        m.leadFeeEarnerId &&
        m.practiceAreaId &&
        m.owningDepartmentId,
    )!;
    const secretary = allPeople.find(
      (p) =>
        p.isEmployee &&
        p.employment?.status === 'Active' &&
        (p.employment?.jobTitle ?? p.jobTitle ?? '').toLowerCase().includes('secretary'),
    );
    const altColleague = allPeople.find(
      (p) =>
        p.isEmployee &&
        p.employment?.status === 'Active' &&
        p.id !== openedMatter.responsiblePartnerId &&
        p.id !== openedMatter.clientId,
    )!;

    // S2-D14: Create a fresh draft matter and edit owningDepartmentId, owningTeamId & all 3 roles with matter:edit only
    const draftEditor = secretary ?? altColleague;
    expect(draftEditor).toBeDefined();
    const createdDraft = await runAsTestActor(
      draftEditor.id,
      () =>
        saveMatterRecord(
          {
            title: 'S2-06a draft matter for S2-D14 test',
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            owningDepartmentId: deptA.id,
            owningTeamId: null,
          },
          { byId: draftEditor.id, saveMode: 'draft' },
        ),
      ctx,
    );
    expect(createdDraft.errors).toBeUndefined();
    const draftMatter = createdDraft.matter!;
    expect(draftMatter).toBeDefined();
    const draftRes = await runAsTestActor(
      draftEditor.id,
      () =>
        saveMatterRecord(
          {
            title: draftMatter.title,
            clientId: draftMatter.clientId,
            practiceAreaId: draftMatter.practiceAreaId,
            workTypeSubcategoryId: draftMatter.workTypeSubcategoryId,
            owningDepartmentId: deptB.id,
            owningTeamId: teamB?.id ?? null,
            responsiblePartnerId: altColleague.id,
            leadFeeEarnerId: altColleague.id,
            supervisingPartnerId: altColleague.id,
          },
          { id: draftMatter.id, byId: draftEditor.id, saveMode: 'draft' },
        ),
      ctx,
    );
    expect(draftRes.errors).toBeUndefined();
    expect(draftRes.matter?.owningDepartmentId).toBe(deptB.id);
    expect(draftRes.matter?.responsiblePartnerId).toBe(altColleague.id);

    // S2-D10: Tenant RBAC override (`config: { rbac }`) granting matter:reassign_ownership is respected on opened matter
    const targetDept = activeDepts.find((d) => d.id !== openedMatter.owningDepartmentId)!;
    const nonPartnerActor = allPeople.find(
      (p) =>
        p.isEmployee &&
        p.employment?.status === 'Active' &&
        p.id !== openedMatter.responsiblePartnerId &&
        p.id !== openedMatter.supervisingPartnerId &&
        p.id !== openedMatter.clientId &&
        ((p.employment?.jobTitle ?? p.jobTitle ?? '').toLowerCase().includes('associate') ||
          (p.employment?.jobTitle ?? p.jobTitle ?? '').toLowerCase().includes('solicitor')),
    )!;
    expect(targetDept).toBeDefined();
    expect(nonPartnerActor).toBeDefined();

    // First: without override, denied
    const deniedRes = await runAsTestActor(
      nonPartnerActor.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            owningDepartmentId: targetDept.id,
            owningTeamId: null,
          },
          { id: openedMatter.id, byId: nonPartnerActor.id },
        ),
      ctx,
    );
    expect(deniedRes.matter).toBeNull();
    expect(deniedRes.errors?.owningDepartmentId).toBeDefined();

    // Now grant matter:reassign_ownership via tenant RBAC override (`config: { rbac }`)
    const actorDeptKey =
      nonPartnerActor.employment?.departmentId || nonPartnerActor.departmentId || 'DEPT-S206A-TEST';
    const currentRbacOverride = await hrRepo.getRbacConfigOverride(ctx);
    await hrRepo.putRbacConfigOverride(
      ctx,
      {
        ...(currentRbacOverride ?? {}),
        departmentGrants: {
          ...((currentRbacOverride as { departmentGrants?: Record<string, string[]> } | null)
            ?.departmentGrants ?? {}),
          [actorDeptKey]: ['matter:edit', 'matter:reassign_ownership'],
        },
      } as unknown as Record<string, unknown>,
      'P-000001',
    );
    try {
      const allowedRes = await runAsTestActor(
        nonPartnerActor.id,
        () =>
          saveMatterRecord(
            {
              title: openedMatter.title,
              clientId: openedMatter.clientId,
              practiceAreaId: openedMatter.practiceAreaId,
              workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
              owningDepartmentId: targetDept.id,
              owningTeamId: null,
            },
            { id: openedMatter.id, byId: nonPartnerActor.id },
          ),
        ctx,
      );
      expect(allowedRes.errors).toBeUndefined();
      expect(allowedRes.matter?.owningDepartmentId).toBe(targetDept.id);
    } finally {
      await hrRepo.putRbacConfigOverride(ctx, currentRbacOverride ?? null, 'P-000001');
    }
  }, 60_000);
});
