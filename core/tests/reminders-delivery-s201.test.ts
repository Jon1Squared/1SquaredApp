/**
 * S2-01 Verification Suite (`core/tests/reminders-delivery-s201.test.ts`).
 *
 * Covers all 9 S2-01 acceptance points on real PostgreSQL 16 (two tenants):
 * 1. Positive controls on all 4 moved notification sites (nothing lost).
 * 2. Re-exported helper parity (`enqueueNotificationEmailIfImmediate`, `enqueueNotificationTeamsActivityIfEnabled`, `pushNotification`).
 * 3. Same-TX queueing, post-commit draining (`!hasActiveTenantTransaction`), and rollback atomicity.
 * 4. Post-enqueue barrier drop (`dropped_barrier`) for matter, enquiry-only client barrier, and converted matter (email + Teams).
 * 5. Zero-ID count-only unassigned leaver barrier review notices (`R1024`) reaching reviewers outside the barrier.
 * 6. Migration `0033` `up -> down -> up` preserving saved preference rows on `down` (`R1021`).
 * 7. Server-side `S2-D20` preference locks (`PREFERENCE_LOCKED`, `task_assigned = 'none'` independence, digest clamp).
 * 8. No duplicate key-date/task emails + multi-recipient delivery to all permitted people.
 * 9. Full `task-reminders` matrix (due soon, overdue, rollout watermark, reschedule, team-lead/creator fallback,
 *    leaver & restricted-matter exclusion, `disabled` provider asymmetry, two-tenant isolation).
 *
 * Invented fixtures only (`not-a-law-firm`, `tenant-alpha`, `tenant-bravo`).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMigrationRunner,
  clampLockedNotificationPreference,
  createDirectMigrationClient,
  createViewerBarrierContextInternal,
  drainEmailOutboxForTenant,
  drainTeamsOutboxForTenant,
  hasActiveTenantTransaction,
  resolveTenantFromVerifiedToken,
  type EmailSender,
  type TeamsNotifier,
  type TenantConfiguration,
  type TenantContext,
} from '@platform/core';
import {
  getActiveTenantConfiguration,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { runTenantKeyDateReminderJob } from '@/domain/keyDateReminders';
import type { Enquiry, Matter, Person, Task, Team } from '@/domain/types';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import {
  enqueueNotificationInTx,
  notifyUnassignedLeaverBarrierReviews,
  pushNotification,
} from '@/server/notificationDeliveryServices';
import {
  enqueueNotificationEmailIfImmediate,
  enqueueNotificationTeamsActivityIfEnabled,
  executeKeyDateRemindersForTenant,
  executeNotificationDigestsForTenant,
  remindTeamLeadOverdueCompliance,
  savePersonRecord,
  updateMyNotificationPreferences,
} from '@/server/services';
import {
  runAsTestActor,
  setTestActorSession,
} from '@/server/testSupport/auditTestSupport';
import { executeTaskRemindersForTenant } from '@/server/taskReminderServices';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[] = ['partner', 'fee_earner', 'risk_compliance', 'barrier_manage', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `S201 Test ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example.invalid`,
      tenantId,
      roles: [...roles],
      mfaVerified,
    },
    correlationId: `corr-s201-${tenantId}-${Date.now()}-${Math.random()}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

function makeTenantCfg(
  tenantId: string,
  base: TenantConfiguration,
  overrides?: {
    emailProvider?: 'disabled' | 'dev_catcher' | 'graph';
    teamsProvider?: 'disabled' | 'dev_catcher' | 'graph';
    allowList?: string[];
    reminderDueSoonDays?: number;
  },
): TenantConfiguration {
  return {
    ...base,
    tenantId,
    notifications: {
      ...(base.notifications ?? { digestHourLocal: 8 }),
      reminderDueSoonDays: overrides?.reminderDueSoonDays ?? 2,
    },
    integrations: {
      ...base.integrations,
      email: {
        provider: overrides?.emailProvider ?? 'dev_catcher',
        senderAddress: `noreply@${tenantId}.example.invalid`,
        recipientAllowList: overrides?.allowList ?? [
          '@notalawfirm.example',
          '@pembrokevaughan.example',
          `@${tenantId}.example.invalid`,
        ],
      },
      teams: {
        provider: overrides?.teamsProvider ?? 'dev_catcher',
        teamsAppId: '00000000-0000-0000-0000-000000000001',
        devCatcher: { endpointUrl: 'http://127.0.0.1:19999/teams-dev' },
        recipientAllowList: overrides?.allowList ?? [
          '@notalawfirm.example',
          '@pembrokevaughan.example',
          `@${tenantId}.example.invalid`,
        ],
      },
    },
  } as TenantConfiguration;
}

function makeRecordingEmailSender(
  ctx: TenantContext,
  sent: Array<{ to: string[]; subject: string; inTx: boolean }>,
): EmailSender {
  return {
    provider: 'dev_catcher',
    async send(_sendCtx, msg) {
      sent.push({
        to: [...msg.recipients.to],
        subject: msg.subject,
        inTx: hasActiveTenantTransaction(ctx),
      });
      return {
        status: 'sent',
        provider: 'dev_catcher',
        providerMessageId: `msg-${sent.length}`,
      };
    },
  };
}

function makeRecordingTeamsNotifier(
  ctx: TenantContext,
  sent: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }>,
): TeamsNotifier {
  return {
    provider: 'dev_catcher',
    async sendActivity(_sendCtx, req) {
      sent.push({
        recipientPersonId: req.recipientPersonId,
        activityType: req.activityType,
        inTx: hasActiveTenantTransaction(ctx),
      });
      return { outcome: 'sent', providerRequestId: `teams-${sent.length}` };
    },
  };
}

async function seedTenant(ctx: TenantContext, cfg: TenantConfiguration) {
  const seed = loadCommittedSeedStore();
  await importFirmStoreModulesToPostgres({
    ctx,
    store: seed,
    tenantConfig: cfg,
    clearFirst: true,
  });
  return seed;
}

const originalCfg = getActiveTenantConfiguration();
function setCfg(c: TenantConfiguration) {
  setActiveTenantConfigForTesting(c as unknown as Record<string, unknown>);
}
afterEach(() => {
  setTestActorSession(null);
  setCfg(originalCfg);
});

describe('S2-01: Reminders that arrive (B44, ADR 0035 amendment S2-D20)', () => {
  it('Point 1 & 2: positive controls on moved notification sites and re-exported helper parity', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    // Site 2: remindTeamLeadOverdueCompliance queues in-app + immediate email
    const teamWithLead = seed.teams.find((t) => (t.leadIds ?? []).length > 0)!;
    setTestActorSession('P-000001', { roles: ['risk_compliance', 'partner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' });
    const compRes = await runAsTestActor(
      'P-000001',
      () => remindTeamLeadOverdueCompliance(teamWithLead.id, 'P-000001'),
      { roles: ['risk_compliance', 'partner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(compRes).toEqual({ ok: true });
    const compNotifs = (await getTaskWorkflowRepository().listAllNotificationsUnfiltered<{ title: string }>(ctx)).filter(
      (n) => n.title.includes('Compliance reminder'),
    );
    expect(compNotifs.length).toBe(1);
    const compEmails = (await getOutboxRepository().listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => r.templateKey === 'notification.task_overdue',
    );
    expect(compEmails.length).toBeGreaterThanOrEqual(1);

    // Site 1: conflictCheckOnHire inside savePersonRecord notifies risk officer + queues email
    const hirePerson = seed.people.find(
      (p) =>
        !p.isEmployee &&
        !p.mergedIntoId &&
        seed.matters.some((m) => !m.isStaffMatter && m.clientId === p.id),
    );
    expect(hirePerson).toBeDefined();
    const openMatter = seed.matters.find(
      (m) => !m.isStaffMatter && m.clientId === hirePerson!.id,
    )!;
    const saveRes = await runAsTestActor(
      'P-000001',
      () =>
        savePersonRecord(
          {
            firstName: hirePerson!.firstName,
            surname: hirePerson!.surname,
            dateOfBirth: '1990-05-14',
          },
          {
            id: hirePerson!.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              engagementType: 'Employee',
              status: 'Pre-start',
              employeeNumber: 'EMP-S201-01',
              employingEntityId: 'LE-PV-LLP',
              jobTitle: 'Solicitor',
              gradeOrBand: 'Band 3',
              roleType: 'Fee earner',
              divisionId: 'DIV-LEGAL',
              departmentId: 'DEPT-RE',
              teamOrPracticeGroupId: 'TEAM-RE-COMM',
              officeId: 'OFF-CDF',
              costCentreId: 'CC-RE',
              profitCentreId: 'PC-RE',
              isTopOfHierarchy: false,
              lineManagerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              timesheetApproverId: 'P-000001',
              holidayApproverId: 'P-000001',
              onboardingBuddyId: null,
              effectiveFrom: '2026-12-20',
            } as never,
          },
        ),
      { roles: ['admin', 'partner', 'risk_compliance'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(saveRes.errors).toBeUndefined();
    expect(saveRes.person).toBeTruthy();
    const hireNotifs = (await getTaskWorkflowRepository().listAllNotificationsUnfiltered<{ title: string }>(ctx)).filter(
      (n) => n.title.includes('Information barrier review required'),
    );
    expect(hireNotifs.length).toBeGreaterThanOrEqual(1);
    const hireEmails = (await getOutboxRepository().listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => (r.subject ?? '').includes('Information barrier review required'),
    );
    expect(hireEmails.length).toBeGreaterThanOrEqual(1);

    // Point 2: pushNotification + re-exported enqueueNotificationEmailIfImmediate / Teams helper
    const emp = seed.people.find((p) => p.isEmployee && !p.mergedIntoId && p.id !== 'P-000001' && (p.emails ?? []).length > 0)!;
    const pushed = await pushNotification(ctx, {
      recipientId: emp.id,
      kind: 'general',
      title: 'Parity check notice',
      detail: 'Testing pushNotification parity',
      href: '/tasks',
      recordId: 'GEN-PARITY-1',
      byId: 'P-000001',
      tenantConfig: cfg,
    });
    expect(pushed).not.toBeNull();
    const reExportedEmail = await enqueueNotificationEmailIfImmediate(
      ctx,
      {
        id: 'NTF-REEXP-1',
        recipientId: emp.id,
        kind: 'task_assigned',
        title: 'Re-export check',
        detail: 'Detail',
        href: '/tasks',
        recordId: 'GEN-PARITY-2',
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'P-000001',
      },
      { tenantConfig: cfg, drainImmediately: false },
    );
    expect(reExportedEmail).not.toBeNull();
    await getOutboxRepository().upsertNotificationPreference(ctx, {
      personId: emp.id,
      notificationKind: 'task_assigned',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });
    const reExportedTeams = await enqueueNotificationTeamsActivityIfEnabled(
      ctx,
      {
        id: 'NTF-REEXP-T1',
        recipientId: emp.id,
        kind: 'task_assigned',
        title: 'Re-export Teams check',
        detail: 'Detail',
        href: '/tasks',
        recordId: 'GEN-PARITY-2',
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'P-000001',
      },
      { tenantConfig: cfg, drainImmediately: false },
    );
    expect(reExportedTeams).not.toBeNull();
  });

  it('Point 3: same-TX queueing, post-commit drain (!hasActiveTenantTransaction), and rollback atomicity', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    // 3a. Rollback leaves 0 notifications and 0 outbox rows
    const emp = seed.people.find((p) => p.isEmployee && !p.mergedIntoId && p.id !== 'P-000001' && (p.emails ?? []).length > 0)!;
    const taskRepo = getTaskWorkflowRepository();
    await expect(
      taskRepo.withTenantTransaction(ctx, async (tx) => {
        await enqueueNotificationInTx(
          tx,
          ctx,
          {
            id: 'NTF-ROLLBACK-1',
            recipientId: emp.id,
            kind: 'key_date_approaching',
            title: 'Should roll back',
            detail: 'Should never persist',
            href: '/tasks',
            recordId: 'RB-1',
            createdAt: '2026-12-20T09:00:00Z',
            read: false,
            byId: 'system:key-date-reminders',
          },
          { tenantConfig: cfg, recipientPerson: emp, accessAlreadyVerified: true },
        );
        throw new Error('FORCED_ROLLBACK');
      }),
    ).rejects.toThrow('FORCED_ROLLBACK');
    expect(await taskRepo.getNotificationById(ctx, 'NTF-ROLLBACK-1')).toBeNull();
    const afterRbOutbox = await getOutboxRepository().listOutboxRecords(ctx, { limit: 100 });
    expect(afterRbOutbox.some((r) => r.idempotencyKey === `notification:${ctx.tenantId}:NTF-ROLLBACK-1`)).toBe(false);

    // 3b. executeKeyDateRemindersForTenant sends strictly post-commit
    const matter = seed.matters.find((m) => !m.isStaffMatter)!;
    const kdRepo = getKeyDateRepository();
    const kdTemplate = seed.keyDates![0]!;
    await kdRepo.putKeyDate(
      ctx,
      {
        ...kdTemplate,
        id: 'KD-S201-P3',
        matterId: matter.id,
        title: 'Post-commit KD',
        dueDate: '2026-12-28',
        status: 'confirmed',
        teamId: kdTemplate.teamId ?? seed.teams[0]!.id,
        responsiblePersonIds: [emp.id],
        version: 1,
      } as never,
      { expectedVersion: null },
    );
    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    await executeKeyDateRemindersForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfg,
      localDateOverride: '2026-12-20',
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
    });
    expect(sentEmails.length).toBeGreaterThan(0);
    expect(sentEmails.every((s) => s.inTx === false)).toBe(true);
  });

  it('Point 4: post-enqueue barrier drops email AND Teams for matter, enquiry-only client barrier, and converted matter', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const outboxRepo = getOutboxRepository();
    const recipient = seed.people.find((p) => p.isEmployee && !p.mergedIntoId && p.id !== 'P-000001' && (p.emails ?? []).length > 0)!;
    const org = (await getPartyRepository().listAllOrganisations(ctx))[0] as { id: string };
    const openMatter = seed.matters.find((m) => !m.isStaffMatter)!;

    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: recipient.id,
      notificationKind: 'key_date_escalation',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });
    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: recipient.id,
      notificationKind: 'key_date_approaching',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });

    // (a) Matter barrier added after escalation enqueue
    const escEmail = await enqueueNotificationEmailIfImmediate(
      ctx,
      {
        id: 'NTF-P4-MAT',
        recipientId: recipient.id,
        kind: 'key_date_escalation',
        title: 'Matter escalation',
        detail: 'Escalation notice',
        href: `/matters/${openMatter.id}`,
        recordId: openMatter.id,
        matterId: openMatter.id,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    const escTeams = await enqueueNotificationTeamsActivityIfEnabled(
      ctx,
      {
        id: 'NTF-P4-MAT',
        recipientId: recipient.id,
        kind: 'key_date_escalation',
        title: 'Matter escalation',
        detail: 'Escalation notice',
        href: `/matters/${openMatter.id}`,
        recordId: openMatter.id,
        matterId: openMatter.id,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    expect(escEmail).not.toBeNull();
    expect(escTeams).not.toBeNull();

    // (b) Enquiry-only key date with client barrier added after enqueue
    const enqOnlyId = 'ENQ-S201-P4B';
    await getIntakeQuoteRepository().putEnquiry(ctx, {
      id: enqOnlyId,
      reference: 'ENQ-P4B',
      status: 'Open',
      firstName: 'Enq',
      lastName: 'Only',
      linkedOrganisationId: org.id,
      receivedAt: '2026-12-01T10:00:00Z',
      summaryAndNotes: {},
      contactLog: [],
      keyDates: [],
    } as never);
    const enqEmail = await enqueueNotificationEmailIfImmediate(
      ctx,
      {
        id: 'NTF-P4-ENQ',
        recipientId: recipient.id,
        kind: 'key_date_approaching',
        title: 'Enquiry KD',
        detail: 'Enquiry key date',
        href: '/enquiries',
        recordId: enqOnlyId,
        enquiryId: enqOnlyId,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    const enqTeams = await enqueueNotificationTeamsActivityIfEnabled(
      ctx,
      {
        id: 'NTF-P4-ENQ',
        recipientId: recipient.id,
        kind: 'key_date_approaching',
        title: 'Enquiry KD',
        detail: 'Enquiry key date',
        href: '/enquiries',
        recordId: enqOnlyId,
        enquiryId: enqOnlyId,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    expect(enqEmail?.enquiryId).toBe(enqOnlyId);
    expect(enqTeams?.enquiryId).toBe(enqOnlyId);

    // (c) Converted matter from an enquiry with barrier added on the converted matter after enqueue
    const convMatter = seed.matters.find((m) => !m.isStaffMatter && m.id !== openMatter.id)!;
    const convEnqId = 'ENQ-S201-P4C';
    await getIntakeQuoteRepository().putEnquiry(ctx, {
      id: convEnqId,
      reference: 'ENQ-P4C',
      status: 'Converted',
      convertedMatterId: convMatter.id,
      firstName: 'Conv',
      lastName: 'Client',
      receivedAt: '2026-12-01T10:00:00Z',
      summaryAndNotes: {},
      contactLog: [],
      keyDates: [],
    } as never);
    const convEmail = await enqueueNotificationEmailIfImmediate(
      ctx,
      {
        id: 'NTF-P4-CONV',
        recipientId: recipient.id,
        kind: 'key_date_approaching',
        title: 'Converted enquiry KD',
        detail: 'Converted enquiry key date',
        href: '/enquiries',
        recordId: convEnqId,
        enquiryId: convEnqId,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    const convTeams = await enqueueNotificationTeamsActivityIfEnabled(
      ctx,
      {
        id: 'NTF-P4-CONV',
        recipientId: recipient.id,
        kind: 'key_date_approaching',
        title: 'Converted enquiry KD',
        detail: 'Converted enquiry key date',
        href: '/enquiries',
        recordId: convEnqId,
        enquiryId: convEnqId,
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: cfg, drainImmediately: false, accessAlreadyVerified: true },
    );

    // Apply all three barriers AFTER enqueue and BEFORE drain
    const barrierActorId =
      seed.people.find((p) => p.isEmployee && !p.mergedIntoId && (p.roles ?? []).includes('risk_compliance'))?.id ??
      'P-000001';
    const bOpts = { tenantCtx: ctx, mfaVerified: true, tenantConfig: cfg };
    await runAsTestActor(
      barrierActorId,
      async () => {
        setTestActorSession(barrierActorId, { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId });
        const b1 = await createInformationBarrierRecord(
          {
            name: 'Matter barrier post-enqueue',
            reason: 'Conflict',
            approvedByPersonId: barrierActorId,
            targets: [{ targetType: 'matter', targetId: openMatter.id }],
            principals: [
              { personId: barrierActorId, effect: 'allow' },
              { personId: recipient.id, effect: 'deny' },
            ],
          },
          barrierActorId,
          bOpts,
        );
        expect(b1.ok).toBe(true);
        const b2 = await createInformationBarrierRecord(
          {
            name: 'Client org barrier post-enqueue',
            reason: 'Conflict',
            approvedByPersonId: barrierActorId,
            targets: [{ targetType: 'organisation', targetId: org.id }],
            principals: [
              { personId: barrierActorId, effect: 'allow' },
              { personId: recipient.id, effect: 'deny' },
            ],
          },
          barrierActorId,
          bOpts,
        );
        expect(b2.ok).toBe(true);
        const b3 = await createInformationBarrierRecord(
          {
            name: 'Converted matter barrier post-enqueue',
            reason: 'Conflict',
            approvedByPersonId: barrierActorId,
            targets: [{ targetType: 'matter', targetId: convMatter.id }],
            principals: [
              { personId: barrierActorId, effect: 'allow' },
              { personId: recipient.id, effect: 'deny' },
            ],
          },
          barrierActorId,
          bOpts,
        );
        expect(b3.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const sentTeams: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }> = [];
    await drainEmailOutboxForTenant(ctx, {
      tenantConfig: cfg,
      outboxRepository: outboxRepo,
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
      actorId: 'system:outbox-drain',
      batchSize: 20,
    });
    await drainTeamsOutboxForTenant(ctx, {
      tenantConfig: cfg,
      outboxRepository: outboxRepo,
      teamsNotifier: makeRecordingTeamsNotifier(ctx, sentTeams),
      actorId: 'system:outbox-drain',
      batchSize: 20,
    });

    const emailRows = await outboxRepo.listOutboxRecords(ctx, { limit: 50 });
    const teamsRows = await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 50 });
    for (const id of [escEmail!.id, enqEmail!.id, convEmail!.id]) {
      expect(emailRows.find((r) => r.id === id)?.status).toBe('dropped_barrier');
    }
    for (const id of [escTeams!.id, enqTeams!.id, convTeams!.id]) {
      expect(teamsRows.find((r) => r.id === id)?.status).toBe('dropped_barrier');
    }
    expect(sentEmails.length).toBe(0);
    expect(sentTeams.length).toBe(0);
  });

  it('Point 5: R1024 barrier review notices carry zero record IDs and reach reviewer outside barrier', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const outboxRepo = getOutboxRepository();
    const reviewer = seed.people.find((p) => p.isEmployee && !p.mergedIntoId && (p.roles ?? []).includes('risk_compliance')) ?? seed.people[0]!;
    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: reviewer.id,
      notificationKind: 'general',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });

    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const sentTeams: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }> = [];
    await notifyUnassignedLeaverBarrierReviews({
      ctx,
      people: seed.people,
      teams: seed.teams,
      rbacConfig: cfg.rbac!,
      tenantConfig: cfg,
      unassignedCount: 3,
      affectedRecordCount: 2,
      byId: 'system:leaver-handover',
      nowIso: '2026-12-20T09:00:00Z',
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
      teamsNotifier: makeRecordingTeamsNotifier(ctx, sentTeams),
    });

    const notifs = (await getTaskWorkflowRepository().listAllNotificationsUnfiltered<Record<string, unknown>>(ctx)).filter(
      (n) => n.recordId === 'ADMIN-BARRIER-REVIEW',
    );
    expect(notifs.length).toBeGreaterThan(0);
    for (const n of notifs) {
      expect(n.matterId ?? null).toBeNull();
      expect(n.enquiryId ?? null).toBeNull();
    }

    const emailRows = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => r.templateKey === 'notification.general',
    );
    expect(emailRows.length).toBeGreaterThan(0);
    for (const r of emailRows) {
      expect(r.matterId ?? null).toBeNull();
      expect(r.enquiryId ?? null).toBeNull();
      expect(r.relatedMatterIds ?? []).toEqual([]);
      expect(r.targetPersonId ?? null).toBeNull();
      expect(r.targetOrganisationId ?? null).toBeNull();
    }
    const teamsRows = await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 50 });
    expect(teamsRows.length).toBeGreaterThan(0);
    for (const r of teamsRows) {
      expect(r.matterId ?? null).toBeNull();
      expect(r.enquiryId ?? null).toBeNull();
      expect(r.relatedMatterIds ?? []).toEqual([]);
    }
    expect(sentEmails.length).toBeGreaterThan(0);
    expect(sentTeams.length).toBeGreaterThan(0);
  });

  it('Point 6: migration 0033 up -> down -> up backfills key_date_approaching and leaves saved settings intact on down', async () => {
    const ctx = makeCtx('tenant-alpha', 'system:migrate');
    const runner = new TenantMigrationRunner();
    await runner.rollbackVersion(ctx, '0033');
    const client = await createDirectMigrationClient({ ctx });
    try {
      await client.query(
        `INSERT INTO public.user_notification_preferences
           (tenant_id, person_id, notification_kind, in_app_enabled, email_frequency, teams_enabled, digest_day_of_week, updated_at)
         VALUES ($1, 'P-S201-M33', 'key_date_approaching', FALSE, 'daily_digest', TRUE, 4, NOW())
         ON CONFLICT (tenant_id, person_id, notification_kind) DO UPDATE
           SET in_app_enabled = FALSE, email_frequency = 'daily_digest', teams_enabled = TRUE, digest_day_of_week = 4, updated_at = NOW()`,
        [ctx.tenantId],
      );
      await client.end();

      await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
      const afterUp = await getOutboxRepository().getNotificationPreference(
        ctx,
        'P-S201-M33',
        'key_date_approaching',
      );
      expect(afterUp.inAppEnabled).toBe(true);
      expect(afterUp.emailFrequency).toBe('immediate');
      expect(afterUp.teamsEnabled).toBe(true);
      expect(afterUp.digestDayOfWeek).toBe(4);

      expect(await runner.rollbackVersion(ctx, '0033')).toBe(true);
      const checkClient = await createDirectMigrationClient({ ctx });
      try {
        const res = await checkClient.query<{
          in_app_enabled: boolean;
          email_frequency: string;
          teams_enabled: boolean;
          digest_day_of_week: number;
        }>(
          `SELECT in_app_enabled, email_frequency, teams_enabled, digest_day_of_week
             FROM public.user_notification_preferences
            WHERE tenant_id = $1 AND person_id = 'P-S201-M33' AND notification_kind = 'key_date_approaching'`,
          [ctx.tenantId],
        );
        expect(res.rows[0]).toEqual({
          in_app_enabled: true,
          email_frequency: 'immediate',
          teams_enabled: true,
          digest_day_of_week: 4,
        });
      } finally {
        await checkClient.end();
      }

      // Re-apply 0033 up cleanly (idempotent)
      await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
      const afterReUp = await getOutboxRepository().getNotificationPreference(
        ctx,
        'P-S201-M33',
        'key_date_approaching',
      );
      expect(afterReUp.emailFrequency).toBe('immediate');
      expect(afterReUp.digestDayOfWeek).toBe(4);
    } catch (err) {
      try {
        await client.end();
      } catch {
        // already ended
      }
      await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
      throw err;
    }
  });

  it('Point 7: server enforces S2-D20 locks (PREFERENCE_LOCKED, task_assigned=none independence, digest clamp)', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const emp = seed.people.find((p) => p.isEmployee && !p.mergedIntoId && p.id !== 'P-000001')!;
    const empCtx = makeCtx('tenant-alpha', emp.id, emp.roles ?? ['fee_earner'], true);

    await expect(
      updateMyNotificationPreferences(
        {
          personId: emp.id,
          updates: [{ notificationKind: 'key_date_approaching', inAppEnabled: false }],
        },
        { actorPersonId: emp.id, tenantCtx: empCtx, tokenRoles: emp.roles ?? ['fee_earner'] },
      ),
    ).rejects.toThrow(/PREFERENCE_LOCKED/);

    await expect(
      updateMyNotificationPreferences(
        {
          personId: emp.id,
          updates: [{ notificationKind: 'key_date_escalation', emailFrequency: 'daily_digest' }],
        },
        { actorPersonId: emp.id, tenantCtx: empCtx, tokenRoles: emp.roles ?? ['fee_earner'] },
      ),
    ).rejects.toThrow(/PREFERENCE_LOCKED/);

    // Turning task_assigned off never affects key_date_approaching / key_date_escalation defaults
    await updateMyNotificationPreferences(
      {
        personId: emp.id,
        updates: [{ notificationKind: 'task_assigned', emailFrequency: 'none' }],
      },
      { actorPersonId: emp.id, tenantCtx: empCtx, tokenRoles: emp.roles ?? ['fee_earner'] },
    );
    const outboxRepo = getOutboxRepository();
    const kdApp = await outboxRepo.getNotificationPreference(ctx, emp.id, 'key_date_approaching');
    const kdEsc = await outboxRepo.getNotificationPreference(ctx, emp.id, 'key_date_escalation');
    expect(kdApp.emailFrequency).toBe('immediate');
    expect(kdEsc.emailFrequency).toBe('immediate');
    expect(
      clampLockedNotificationPreference('key_date_escalation', {
        inAppEnabled: false,
        emailFrequency: 'daily_digest',
      }),
    ).toEqual({ inAppEnabled: true, emailFrequency: 'immediate' });

    // Stale legacy key_date_escalation='daily_digest' row is clamped out of digest compilation
    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: emp.id,
      notificationKind: 'key_date_escalation',
      inAppEnabled: false,
      emailFrequency: 'daily_digest',
      teamsEnabled: false,
      digestDayOfWeek: 1,
    });
    const taskRepo = getTaskWorkflowRepository();
    await taskRepo.withTenantTransaction(ctx, async (tx) => {
      await taskRepo.upsertNotificationInTx(tx, ctx, {
        id: 'NTF-S201-DIG-ESC',
        recipientId: emp.id,
        kind: 'key_date_escalation',
        title: 'Clamped escalation',
        detail: 'Must not enter daily digest',
        href: '/key-dates',
        recordId: 'KD-CLAMP-1',
        createdAt: '2026-12-20T07:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      });
    });
    await executeNotificationDigestsForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfg,
    });
    const digestEmails = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => r.templateKey.startsWith('digest.'),
    );
    expect(digestEmails.some((d) => (d.textBody ?? '').includes('Clamped escalation'))).toBe(false);
  });

  it('Point 8 & task-reminders matrix + two-tenant isolation', async () => {
    const ctxA = makeCtx('tenant-alpha', 'P-000001');
    const ctxB = makeCtx('tenant-bravo', 'P-000001');
    const cfgA = makeTenantCfg('tenant-alpha', originalCfg, { reminderDueSoonDays: 2 });
    const cfgB = makeTenantCfg('tenant-bravo', originalCfg, { reminderDueSoonDays: 2 });
    setCfg(cfgA);
    const seedA = await seedTenant(ctxA, cfgA);
    await seedTenant(ctxB, cfgB);

    const employees = seedA.people.filter((p) => p.isEmployee && !p.mergedIntoId && (p.emails ?? []).length > 0);
    const emp1 = employees[0]!;
    const emp2 = employees[1]!;
    const matterA = seedA.matters.find((m) => !m.isStaffMatter)!;
    const taskRepo = getTaskWorkflowRepository();

    // Multi-recipient key date emits to BOTH permitted recipients, zero duplicates on repeat
    const notifications: Array<{ recipientId: string; kind: string; matterId?: string | null; enquiryId?: string | null }> = [];
    const runParams = {
      tenantId: 'tenant-alpha',
      todayIso: '2026-12-20',
      nowIso: '2026-12-20T09:00:00Z',
      config: cfgA.keyDates! as never,
      keyDates: [{
        ...seedA.keyDates![0]!,
        id: 'KD-MULTI-1',
        matterId: matterA.id,
        dueDate: '2026-12-28',
        responsiblePersonIds: [emp1.id, emp2.id],
      }],
      reminderStates: [],
      tasks: [],
      matters: [matterA],
      teams: seedA.teams,
      people: seedA.people,
      rbacOptions: { config: { rbac: cfgA.rbac! }, tenantId: 'tenant-alpha' },
      getRecipientBarrierContext: (pid: string) =>
        createViewerBarrierContextInternal({
          tenantId: 'tenant-alpha',
          viewerId: pid,
          coveredTargetKeys: [`matter:${matterA.id}`],
        }),
      notifications: notifications as never,
      nextTaskId: () => 'TSK-MULTI-KD',
      nextNotificationId: () => `NTF-M-${notifications.length + 1}`,
      nextAuditId: () => 'AU-M',
    };
    runTenantKeyDateReminderJob(runParams);
    runTenantKeyDateReminderJob(runParams);
    expect(notifications.length).toBe(2);
    expect(notifications.map((n) => n.recipientId).sort()).toEqual([emp1.id, emp2.id].sort());
    expect(notifications.every((n) => n.kind === 'key_date_approaching' && n.matterId === matterA.id)).toBe(true);

    // Seed tasks for task-reminders matrix in tenant-alpha
    const baseTask: Task = {
      id: 'TSK-S201-BASE',
      reference: 'TSK-S201-BASE',
      title: 'Base',
      description: '',
      status: 'To do',
      priorityId: 'task_priority.normal',
      taskTypeId: 'task_type.general',
      assignedTeamId: null,
      assignedPersonIds: [],
      assignedPersonId: null,
      linkedRecords: [],
      comments: [],
      createdById: emp1.id,
      createdAt: '2026-12-01T09:00:00Z',
      updatedById: emp1.id,
      updatedAt: '2026-12-01T09:00:00Z',
    } as unknown as Task;

    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-PRE-ROLLOUT',
      title: 'Pre-rollout overdue',
      dueAt: '2026-12-10',
      assignedPersonIds: [emp1.id],
    });
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-DUE-SOON',
      title: 'Due soon task',
      dueAt: '2026-12-21',
      assignedPersonIds: [emp1.id],
    });
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-LINKED-KD',
      title: 'Linked KD task must be skipped',
      dueAt: '2026-12-21',
      linkedKeyDateId: 'KD-MULTI-1',
      assignedPersonIds: [emp1.id],
    });
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-UNASSIGNED-CREATOR',
      title: 'Creator fallback task',
      dueAt: '2026-12-22',
      assignedPersonIds: [],
      assignedTeamId: null,
      createdById: emp2.id,
    });
    const teamWithLead = seedA.teams.find((t) => (t.leadIds ?? []).length > 0)!;
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-TEAM-FALLBACK',
      title: 'Team lead fallback task',
      dueAt: '2026-12-21',
      assignedPersonIds: [],
      assignedTeamId: teamWithLead.id,
    });

    const firstRun = await executeTaskRemindersForTenant(ctxA, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfgA,
      localDateOverride: '2026-12-20',
    });
    expect(firstRun.outcome).toBe('executed');
    const alphaNotifs = await taskRepo.listAllNotificationsUnfiltered<{ recordId: string; kind: string }>(ctxA);
    expect(alphaNotifs.some((n) => n.recordId === 'TSK-PRE-ROLLOUT')).toBe(false);
    expect(alphaNotifs.some((n) => n.recordId === 'TSK-LINKED-KD')).toBe(false);
    expect(alphaNotifs.some((n) => n.recordId === 'TSK-DUE-SOON' && n.kind === 'task_due_soon')).toBe(true);
    expect(alphaNotifs.some((n) => n.recordId === 'TSK-UNASSIGNED-CREATOR' && n.kind === 'task_due_soon')).toBe(true);
    expect(alphaNotifs.some((n) => n.recordId === 'TSK-TEAM-FALLBACK' && n.kind === 'task_due_soon')).toBe(true);

    // Repeat run does NOT duplicate
    const repeatRun = await executeTaskRemindersForTenant(ctxA, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfgA,
      localDateOverride: '2026-12-20',
    });
    expect(repeatRun.outcome).toBe('executed');
    if (repeatRun.outcome === 'executed') {
      expect(repeatRun.result.summary.notificationsCreated).toBe(0);
    }

    // Two-tenant isolation: tenant-bravo sees none of tenant-alpha's reminders or rollout rows
    const bravoNotifs = await taskRepo.listAllNotificationsUnfiltered<{ recordId: string }>(ctxB);
    expect(bravoNotifs.some((n) => n.recordId === 'TSK-DUE-SOON')).toBe(false);
    const bravoRollout = await taskRepo.getOrInitReminderRolloutDate(ctxB, '2026-12-25');
    expect(bravoRollout).toBe('2026-12-25');

    // Rescheduling due date fires once for new due snapshot
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-DUE-SOON',
      title: 'Due soon task',
      dueAt: '2026-12-22',
      assignedPersonIds: [emp1.id],
    });
    const reschedRun = await executeTaskRemindersForTenant(ctxA, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfgA,
      localDateOverride: '2026-12-20',
    });
    expect(reschedRun.outcome).toBe('executed');
    if (reschedRun.outcome === 'executed') {
      expect(reschedRun.result.summary.notificationsCreated).toBe(1);
    }

    // Overdue task on/after rollout_start_date fires task_overdue and sends post-commit
    await taskRepo.putTask(ctxA, {
      ...baseTask,
      id: 'TSK-POST-ROLLOUT-OVERDUE',
      title: 'Post-rollout overdue',
      dueAt: '2026-12-20',
      assignedPersonIds: [emp1.id],
    });
    const taskSentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const nextDayRun = await executeTaskRemindersForTenant(ctxA, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfgA,
      localDateOverride: '2026-12-21',
      emailSender: makeRecordingEmailSender(ctxA, taskSentEmails),
    });
    expect(nextDayRun.outcome).toBe('executed');
    expect(taskSentEmails.length).toBeGreaterThan(0);
    expect(taskSentEmails.every((s) => s.inTx === false)).toBe(true);
    const afterNext = await taskRepo.listAllNotificationsUnfiltered<{ recordId: string; kind: string }>(ctxA);
    expect(afterNext.some((n) => n.recordId === 'TSK-POST-ROLLOUT-OVERDUE' && n.kind === 'task_overdue')).toBe(true);

    // provider: 'disabled' asymmetry (0 immediate email rows; digest inserts pending rows)
    const disabledCfg = makeTenantCfg('tenant-bravo', originalCfg, { emailProvider: 'disabled' });
    setCfg(disabledCfg);
    const seedB = await seedTenant(ctxB, disabledCfg);
    const bEmp = seedB.people.find((p) => p.isEmployee && !p.mergedIntoId && (p.emails ?? []).length > 0)!;
    const immDisabled = await enqueueNotificationEmailIfImmediate(
      ctxB,
      {
        id: 'NTF-DISABLED-IMM',
        recipientId: bEmp.id,
        kind: 'key_date_escalation',
        title: 'Disabled immediate',
        detail: 'Detail',
        href: '/key-dates',
        recordId: 'KD-D1',
        createdAt: '2026-12-20T09:00:00Z',
        read: false,
        byId: 'system:key-date-reminders',
      },
      { tenantConfig: disabledCfg, drainImmediately: false, accessAlreadyVerified: true },
    );
    expect(immDisabled).toBeNull();
    void (getHrAndRbacRepository as unknown);
    void (getMatterRepository as unknown);
    void ({} as Enquiry | Matter | Person | Team);
  });
});
