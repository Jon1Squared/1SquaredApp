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

import { afterEach, describe, expect, it, vi } from 'vitest';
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
  getAuditRepository,
  getIntakeQuoteRepository,
  getJobRunRepository,
  getKeyDateRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  resolveVerifiedTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { runTenantKeyDateReminderJob } from '@/domain/keyDateReminders';
import type { Enquiry, Matter, Person, Task, Team } from '@/domain/types';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { loadShellContext } from '@/server/pageLoaders';
import {
  enqueueNotificationInTx,
  notifyUnassignedLeaverBarrierReviews,
  pushNotification,
} from '@/server/notificationDeliveryServices';
import {
  createRegisterRecordService,
  enqueueNotificationEmailIfImmediate,
  enqueueNotificationTeamsActivityIfEnabled,
  executeKeyDateRemindersForTenant,
  executeNotificationDigestsForTenant,
  executeRegisterRemindersForTenant,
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
    await runner.rollbackVersion(ctx, '0038');
    await runner.rollbackVersion(ctx, '0037');
    await runner.rollbackVersion(ctx, '0036');
    await runner.rollbackVersion(ctx, '0035');
    await runner.rollbackVersion(ctx, '0034');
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

      expect(await runner.rollbackVersion(ctx, '0038')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0037')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0036')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0035')).toBe(true);
      expect(await runner.rollbackVersion(ctx, '0034')).toBe(true);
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
    void ({} as Enquiry | Matter | Person | Team);
  });

  it('R1033: remindTeamLeadOverdueCompliance returns ok:false with no audit entry when team lead is a leaver', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const partyRepo = getPartyRepository();
    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();
    const auditRepo = getAuditRepository();

    const targetTeam = seed.teams.find((t) => (t.leadIds ?? []).length > 0)!;
    const leadPerson = seed.people.find((p) => p.id === targetTeam.leadIds[0]!)!;
    await partyRepo.putPerson(ctx, {
      ...leadPerson,
      employment: {
        ...(leadPerson.employment ?? ({} as NonNullable<Person['employment']>)),
        status: 'Leaver',
        leaveDate: '2026-10-01',
      },
      recordStatusId: 'person_record_status.inactive',
    });

    const beforeAudit = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'team',
      targetTeam.id,
    );
    const beforeCount = beforeAudit.filter((a) => a.field === 'Compliance reminder').length;

    const res = await runAsTestActor(
      'P-000001',
      () => remindTeamLeadOverdueCompliance(targetTeam.id, 'P-000001'),
      { roles: ['risk_compliance', 'partner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect('code' in res).toBe(false);
    expect(res).toMatchObject({ ok: false, message: expect.any(String) });

    const notifs = (await taskRepo.listAllNotificationsUnfiltered<{ recipientId: string; title: string }>(ctx)).filter(
      (n) => n.recipientId === leadPerson.id && n.title.includes('Compliance reminder'),
    );
    expect(notifs).toHaveLength(0);
    const emails = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => r.recipientPersonId === leadPerson.id && r.templateKey === 'notification.task_overdue',
    );
    expect(emails).toHaveLength(0);

    const afterAudit = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'team',
      targetTeam.id,
    );
    const afterCount = afterAudit.filter((a) => a.field === 'Compliance reminder').length;
    expect(afterCount).toBe(beforeCount);
  });

  it('R1034 #1 & R1037: task-reminders drops leaver, outsider on restricted matter, and barred colleague while delivering to permitted colleague', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg, { reminderDueSoonDays: 2 });
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();

    const activeEmps = seed.people.filter(
      (p) =>
        p.isEmployee &&
        !p.mergedIntoId &&
        (p.emails ?? []).length > 0 &&
        p.id !== 'P-000001',
    );
    // Use plain fee_earner-style employees without partner/admin/restricted bypass
    const nonAdminEmps = activeEmps.filter(
      (p) => !(p.roles ?? []).includes('admin') && !(p.roles ?? []).includes('risk_compliance'),
    );
    const leaver = nonAdminEmps[0]!;
    const outsider = nonAdminEmps[1]!;
    const barred = nonAdminEmps[2]!;
    const permitted = nonAdminEmps[3]!;

    await partyRepo.putPerson(ctx, {
      ...leaver,
      employment: {
        ...(leaver.employment ?? ({} as NonNullable<Person['employment']>)),
        status: 'Leaver',
        leaveDate: '2026-10-01',
      },
      recordStatusId: 'person_record_status.inactive',
    });

    const restrictedMatter = seed.matters.find((m) => !m.isStaffMatter)!;
    await matterRepo.putMatter(
      ctx,
      {
        ...restrictedMatter,
        isStaffMatter: true,
        restrictedAccessUserIds: [permitted.id, barred.id, 'P-000001'],
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: permitted.id,
        teamMemberIds: [barred.id],
      },
      { expectedRowVersion: restrictedMatter.rowVersion },
    );

    const bOpts = { tenantCtx: ctx, tenantConfig: cfg };
    await runAsTestActor(
      'P-000001',
      async () => {
        const bRes = await createInformationBarrierRecord(
          {
            name: 'R1034 #1 task-reminders barrier',
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'matter', targetId: restrictedMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: permitted.id, effect: 'allow' },
              { personId: barred.id, effect: 'deny' },
            ],
          },
          'P-000001',
          bOpts,
        );
        expect(bRes.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

    for (const p of [leaver, outsider, barred, permitted]) {
      await outboxRepo.upsertNotificationPreference(ctx, {
        personId: p.id,
        notificationKind: 'task_due_soon',
        inAppEnabled: true,
        emailFrequency: 'immediate',
        teamsEnabled: true,
        digestDayOfWeek: 1,
      });
    }

    const baseTask: Task = {
      id: 'TSK-R1034-FILTER',
      reference: 'TSK-R1034-FILTER',
      title: 'Restricted barrier task',
      description: '',
      status: 'To do',
      priorityId: 'task_priority.normal',
      taskTypeId: 'task_type.general',
      assignedTeamId: null,
      assignedPersonIds: [leaver.id, outsider.id, barred.id, permitted.id],
      assignedPersonId: permitted.id,
      linkedRecords: [{ recordType: 'matter', recordId: restrictedMatter.id }],
      comments: [],
      dueAt: '2026-12-21',
      createdById: 'P-000001',
      createdAt: '2026-12-01T09:00:00Z',
      updatedById: 'P-000001',
      updatedAt: '2026-12-01T09:00:00Z',
    } as unknown as Task;
    await taskRepo.putTask(ctx, baseTask);
    // R1037 check: second task with only ineligible leaver after an already-notified run
    await taskRepo.putTask(ctx, {
      ...baseTask,
      id: 'TSK-R1037-ONLY-LEAVER',
      reference: 'TSK-R1037-ONLY-LEAVER',
      title: 'Only leaver task',
      assignedPersonIds: [leaver.id],
      assignedPersonId: leaver.id,
      createdById: leaver.id,
      linkedRecords: [],
    });

    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const sentTeams: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }> = [];
    const run1 = await executeTaskRemindersForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfg,
      localDateOverride: '2026-12-20',
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
      teamsNotifier: makeRecordingTeamsNotifier(ctx, sentTeams),
    });
    expect(run1.outcome).toBe('executed');

    const notifs = (await taskRepo.listAllNotificationsUnfiltered<{ recipientId: string; recordId: string }>(ctx)).filter(
      (n) => n.recordId === 'TSK-R1034-FILTER',
    );
    expect(notifs.map((n) => n.recipientId)).toEqual([permitted.id]);

    const emailRows = (await outboxRepo.listOutboxRecords(ctx, { limit: 100 })).filter(
      (r) => r.templateKey === 'notification.task_due_soon',
    );
    const teamsRows = await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 100 });
    for (const excluded of [leaver, outsider, barred]) {
      expect(emailRows.filter((r) => r.recipientPersonId === excluded.id)).toHaveLength(0);
      expect(teamsRows.filter((r) => r.recipientPersonId === excluded.id)).toHaveLength(0);
    }
    expect(emailRows.filter((r) => r.recipientPersonId === permitted.id && r.status === 'sent')).toHaveLength(1);
    expect(teamsRows.filter((r) => r.recipientPersonId === permitted.id && r.status === 'sent')).toHaveLength(1);
    expect(sentEmails.every((s) => s.inTx === false)).toBe(true);
    expect(sentTeams.every((s) => s.inTx === false)).toBe(true);

    // Repeat run: TSK-R1034-FILTER increments skippedAlreadyNotified, while TSK-R1037-ONLY-LEAVER MUST still increment skippedNoEligibleRecipients
    const run2 = await executeTaskRemindersForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfg,
      localDateOverride: '2026-12-20',
    });
    expect(run2.outcome).toBe('executed');
    if (run2.outcome === 'executed') {
      expect(run2.result.summary.skippedAlreadyNotified).toBeGreaterThanOrEqual(1);
      expect(run2.result.summary.skippedNoEligibleRecipients).toBeGreaterThanOrEqual(1);
    }
  });

  it('R1034 #2: task-reminders rejects forged tenant claims and isolates tampered task/person IDs across two tenants', async () => {
    const ctxA = makeCtx('tenant-alpha', 'P-000001');
    const ctxB = makeCtx('tenant-bravo', 'P-000001');
    const cfgA = makeTenantCfg('tenant-alpha', originalCfg, { reminderDueSoonDays: 2 });
    const cfgB = makeTenantCfg('tenant-bravo', originalCfg, { reminderDueSoonDays: 2 });
    await seedTenant(ctxA, cfgA);
    await seedTenant(ctxB, cfgB);

    // Forged unverified token claim rejected
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: false,
          sub: 'P-000001',
          tenantId: 'tenant-alpha',
          roles: ['admin'],
          mfaVerified: true,
        } as never,
        correlationId: 'corr-forged-r1034',
        environment: 'test',
        hostingMode: 'multi_tenant',
      }),
    ).toThrow();

    // Mismatched/forged tenantConfig tenantId rejected
    expect(() => resolveVerifiedTenantConfiguration(ctxB, cfgA)).toThrow();

    const taskRepo = getTaskWorkflowRepository();
    const alphaEmp = (await getPartyRepository().listAllPeople<Person>(ctxA)).find(
      (p) => p.isEmployee && !p.mergedIntoId && (p.emails ?? []).length > 0,
    )!;
    await taskRepo.putTask(ctxA, {
      id: 'TSK-ALPHA-R1034',
      reference: 'TSK-ALPHA-R1034',
      title: 'Alpha confidential task',
      description: '',
      status: 'To do',
      priorityId: 'task_priority.normal',
      taskTypeId: 'task_type.general',
      assignedTeamId: null,
      assignedPersonIds: [alphaEmp.id],
      assignedPersonId: alphaEmp.id,
      linkedRecords: [],
      comments: [],
      dueAt: '2026-12-21',
      createdById: alphaEmp.id,
      createdAt: '2026-12-01T09:00:00Z',
      updatedById: alphaEmp.id,
      updatedAt: '2026-12-01T09:00:00Z',
    } as unknown as Task);

    await executeTaskRemindersForTenant(ctxA, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfgA,
      localDateOverride: '2026-12-20',
    });

    // From tenant-bravo: cannot see alpha's task or overwrite alpha's rollout_start_date
    const bravoVisible = await taskRepo.listOpenTasksDueForReminders<Task>(ctxB, {
      dueSoonUpperIso: '2026-12-31',
    });
    expect(bravoVisible.some((t) => t.id === 'TSK-ALPHA-R1034')).toBe(false);
    const bravoRollout = await taskRepo.getOrInitReminderRolloutDate(ctxB, '2026-12-30');
    expect(bravoRollout).toBe('2026-12-30');
    expect(await taskRepo.getOrInitReminderRolloutDate(ctxA, '2026-12-30')).toBe('2026-12-20');

    // Tampered write in tenant-bravo using alpha task/person IDs does not alter alpha state
    const insertedInB = await taskRepo.recordTaskReminderState(ctxB, {
      taskId: 'TSK-ALPHA-R1034',
      reminderKind: 'task_overdue',
      recipientPersonId: alphaEmp.id,
      dueAtSnapshot: '2026-12-21',
      notifiedAtIso: '2026-12-22T09:00:00Z',
    });
    expect(insertedInB).toBe(true);
    const alphaStates = await taskRepo.withTenantTransaction(ctxA, async (tx) => {
      const res = await tx.query<{ reminder_kind: string; task_id: string }>(
        `SELECT task_id, reminder_kind FROM public.task_reminder_states WHERE tenant_id = $1 AND task_id = 'TSK-ALPHA-R1034'`,
        [ctxA.tenantId],
      );
      return res.rows;
    });
    expect(alphaStates).toEqual([
      { task_id: 'TSK-ALPHA-R1034', reminder_kind: 'task_due_soon' },
    ]);
  });

  it('R1034 #3: register-reminders email is SENT strictly after commit (!hasActiveTenantTransaction)', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    await seedTenant(ctx, cfg);

    const outboxRepo = getOutboxRepository();
    const twRepo = getTaskWorkflowRepository();
    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: 'P-000002',
      notificationKind: 'register_reminder',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: false,
      digestDayOfWeek: 1,
    });

    const dueTomorrowIso =
      new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10) + 'T17:00:00.000Z';
    const created = await runAsTestActor(
      'P-000002',
      () =>
        createRegisterRecordService(
          {
            registerTypeKey: 'undertaking',
            title: 'R1034 #3 Post-Commit Email Check',
            matterId: 'M-000001',
            dueAt: dueTomorrowIso,
            fieldValues: {
              recipientName: 'Post Commit Test Bank',
              undertakingTerms: 'Confirm post-commit delivery.',
              givenByPersonId: 'P-000002',
            },
          },
          'P-000002',
          { tenantConfig: cfg },
        ),
      { roles: ['fee_earner'], mfaVerified: false, tenantId: 'not-a-law-firm' },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.message);

    await getJobRunRepository().clearTenantJobRuns(ctx);
    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const sweep = await executeRegisterRemindersForTenant(ctx, {
      triggerSource: 'scheduled',
      triggeredById: 'system:register-reminders',
      defaultRunHourLocal: 0,
      tenantConfig: cfg,
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
    });
    expect(sweep.outcome).toBe('executed');

    const p2Notifs = (await twRepo.listNotificationsForUser(ctx, 'P-000002')).filter(
      (n) => n.kind === 'register_reminder' && n.recordId === created.record.id,
    );
    expect(p2Notifs).toHaveLength(1);
    const emailRow = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).find(
      (r) => r.idempotencyKey === `notification:${ctx.tenantId}:${p2Notifs[0]!.id}`,
    );
    expect(emailRow?.status).toBe('sent');
    expect(sentEmails.length).toBeGreaterThanOrEqual(1);
    expect(sentEmails.every((s) => s.inTx === false)).toBe(true);
  });

  it('R1034 #4: real active barrier excluding Risk reviewer still allows count-only barrier review notice (in-app, email, Teams)', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const outboxRepo = getOutboxRepository();
    const reviewer = seed.people.find(
      (p) => p.isEmployee && !p.mergedIntoId && (p.roles ?? []).includes('risk_compliance'),
    )!;
    const matter = seed.matters.find((m) => !m.isStaffMatter)!;

    // Create a REAL active barrier that explicitly excludes `reviewer`
    const bOpts = { tenantCtx: ctx, tenantConfig: cfg };
    await runAsTestActor(
      'P-000001',
      async () => {
        const b = await createInformationBarrierRecord(
          {
            name: 'R1034 #4 excludes reviewer',
            reason: 'Conflict wall',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'matter', targetId: matter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: reviewer.id, effect: 'deny' },
            ],
          },
          'P-000001',
          bOpts,
        );
        expect(b.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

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
      unassignedCount: 2,
      affectedRecordCount: 1,
      byId: 'system:leaver-handover',
      nowIso: '2026-12-20T09:00:00Z',
      emailSender: makeRecordingEmailSender(ctx, sentEmails),
      teamsNotifier: makeRecordingTeamsNotifier(ctx, sentTeams),
    });

    const notifs = (
      await getTaskWorkflowRepository().listAllNotificationsUnfiltered<Record<string, unknown>>(ctx)
    ).filter((n) => n.recordId === 'ADMIN-BARRIER-REVIEW' && n.recipientId === reviewer.id);
    expect(notifs).toHaveLength(1);
    expect(notifs[0]!.matterId ?? null).toBeNull();
    expect(notifs[0]!.enquiryId ?? null).toBeNull();

    const emailRow = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).find(
      (r) => r.templateKey === 'notification.general' && r.recipientPersonId === reviewer.id,
    );
    expect(emailRow?.status).toBe('sent');
    const teamsRow = (await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 50 })).find(
      (r) => r.recipientPersonId === reviewer.id,
    );
    expect(teamsRow?.status).toBe('sent');
    expect(sentEmails.some((e) => e.inTx === false)).toBe(true);
    expect(sentTeams.some((t) => t.inTx === false)).toBe(true);
  });

  it('R1034 #5: moved sites drop barred recipients while delivering to permitted recipients', async () => {
    // Note: Site 2 (remindTeamLeadOverdueCompliance) targets a team with no matter/client link
    // (leaver drop tested in R1033; permitted delivery in Point 1).
    // Site 4 (notifyUnassignedLeaverBarrierReviews) intentionally has no matter/client link per R1024
    // (excluding barrier delivery tested in R1034 #4).

    // Site 1 (conflictCheckOnHire): real active person barrier on hirePerson denying the chosen riskOfficer
    const ctx1 = makeCtx('not-a-law-firm', 'P-000001');
    const cfg1 = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg1);
    const seed1 = await seedTenant(ctx1, cfg1);

    const hirePerson = seed1.people.find(
      (p) =>
        !p.isEmployee &&
        !p.mergedIntoId &&
        seed1.matters.some((m) => !m.isStaffMatter && m.clientId === p.id),
    )!;
    const chosenRiskOfficer =
      seed1.people.find(
        (p) =>
          p.isEmployee &&
          !p.mergedIntoId &&
          ((p.roles ?? []).includes('risk_compliance') ||
            p.employeeRoleId === 'employee_role.risk_and_compliance'),
      ) ?? seed1.people.find((p) => p.id === 'P-000001')!;
    const outboxRepo = getOutboxRepository();
    await outboxRepo.upsertNotificationPreference(ctx1, {
      personId: chosenRiskOfficer.id,
      notificationKind: 'task_assigned',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });
    await runAsTestActor(
      'P-000001',
      async () => {
        const b = await createInformationBarrierRecord(
          {
            name: 'R1034 #5 Site 1 person barrier',
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'person', targetId: hirePerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: chosenRiskOfficer.id, effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx1 },
        );
        expect(b.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx1.tenantId },
    );

    const hireSave = await runAsTestActor(
      'P-000001',
      () =>
        savePersonRecord(
          {
            firstName: hirePerson.firstName,
            surname: hirePerson.surname,
            dateOfBirth: '1990-05-14',
          },
          {
            id: hirePerson.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              engagementType: 'Employee',
              status: 'Pre-start',
              employeeNumber: 'EMP-R1034-S1',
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
    expect(hireSave.errors).toBeUndefined();
    const s1Notifs = (
      await getTaskWorkflowRepository().listAllNotificationsUnfiltered<{ recipientId: string; title: string }>(ctx1)
    ).filter(
      (n) =>
        n.recipientId === chosenRiskOfficer.id &&
        n.title.includes('Information barrier review required'),
    );
    expect(s1Notifs).toHaveLength(0);
    const s1Emails = (await outboxRepo.listOutboxRecords(ctx1, { limit: 50 })).filter(
      (r) =>
        r.recipientPersonId === chosenRiskOfficer.id &&
        (r.subject ?? '').includes('Information barrier review required'),
    );
    expect(s1Emails).toHaveLength(0);
    const s1Teams = (await outboxRepo.listTeamsOutboxRecords(ctx1, { limit: 50 })).filter(
      (r) => r.recipientPersonId === chosenRiskOfficer.id,
    );
    expect(s1Teams).toHaveLength(0);

    // Site 3 (commitKeyDateDomainWritesInPostgres / executeKeyDateRemindersForTenant):
    // key date linked to matter with active barrier excluding barred, permitting allowed
    const ctx3 = makeCtx('tenant-alpha', 'P-000001');
    const cfg3 = makeTenantCfg('tenant-alpha', originalCfg);
    setCfg(cfg3);
    const seed3 = await seedTenant(ctx3, cfg3);
    const nonAdmin = seed3.people.filter(
      (p) =>
        p.isEmployee &&
        !p.mergedIntoId &&
        (p.emails ?? []).length > 0 &&
        p.id !== 'P-000001' &&
        !(p.roles ?? []).includes('admin') &&
        !(p.roles ?? []).includes('risk_compliance'),
    );
    const barred = nonAdmin[0]!;
    const permitted = nonAdmin[1]!;
    const matter =
      seed3.matters.find(
        (m) =>
          !m.isStaffMatter &&
          !(seed3.keyDates ?? []).some((kd) => kd.matterId === m.id),
      ) ?? seed3.matters.find((m) => !m.isStaffMatter)!;
    const kdRepo = getKeyDateRepository();
    await kdRepo.putKeyDate(
      ctx3,
      {
        ...(seed3.keyDates![0]!),
        id: 'KD-R1034-S3',
        matterId: matter.id,
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        responsiblePersonIds: [barred.id, permitted.id],
      },
      { expectedVersion: null },
    );
    await runAsTestActor(
      'P-000001',
      async () => {
        const b = await createInformationBarrierRecord(
          {
            name: 'R1034 #5 Site 3 matter barrier',
            reason: 'Conflict wall',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'matter', targetId: matter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: permitted.id, effect: 'allow' },
              { personId: barred.id, effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx3 },
        );
        expect(b.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx3.tenantId },
    );
    for (const p of [barred, permitted]) {
      await outboxRepo.upsertNotificationPreference(ctx3, {
        personId: p.id,
        notificationKind: 'key_date_approaching',
        inAppEnabled: true,
        emailFrequency: 'immediate',
        teamsEnabled: true,
        digestDayOfWeek: 1,
      });
    }
    const kdEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const kdTeams: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }> = [];
    const kdRes = await executeKeyDateRemindersForTenant(ctx3, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: cfg3,
      emailSender: makeRecordingEmailSender(ctx3, kdEmails),
      teamsNotifier: makeRecordingTeamsNotifier(ctx3, kdTeams),
    });
    expect(kdRes.outcome).toBe('executed');
    const s3Notifs = (
      await getTaskWorkflowRepository().listAllNotificationsUnfiltered<{ recipientId: string; kind: string; matterId?: string | null }>(ctx3)
    ).filter((n) => n.kind === 'key_date_approaching' && n.matterId === matter.id);
    expect(s3Notifs.map((n) => n.recipientId)).toEqual([permitted.id]);
    const s3Emails = (await outboxRepo.listOutboxRecords(ctx3, { limit: 100 })).filter(
      (r) => r.templateKey === 'notification.key_date_approaching' && r.matterId === matter.id,
    );
    const s3Teams = (await outboxRepo.listTeamsOutboxRecords(ctx3, { limit: 100 })).filter(
      (r) => r.matterId === matter.id,
    );
    expect(s3Emails.filter((r) => r.recipientPersonId === barred.id)).toHaveLength(0);
    expect(s3Teams.filter((r) => r.recipientPersonId === barred.id)).toHaveLength(0);
    expect(s3Emails.filter((r) => r.recipientPersonId === permitted.id && r.status === 'sent')).toHaveLength(1);
    expect(s3Teams.filter((r) => r.recipientPersonId === permitted.id && r.status === 'sent')).toHaveLength(1);
  });

  it('R1034 #6: loadShellContext ignores stored in_app_enabled=FALSE for locked key date kinds while hiding unlocked general', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    await seedTenant(ctx, cfg);

    const taskRepo = getTaskWorkflowRepository();
    const client = await createDirectMigrationClient({ ctx });
    try {
      for (const kind of ['key_date_approaching', 'key_date_escalation', 'general']) {
        await client.query(
          `INSERT INTO public.user_notification_preferences
             (tenant_id, person_id, notification_kind, in_app_enabled, email_frequency, teams_enabled, digest_day_of_week, updated_at)
           VALUES ($1, 'P-000001', $2, FALSE, 'daily_digest', FALSE, 1, NOW())
           ON CONFLICT (tenant_id, person_id, notification_kind) DO UPDATE
             SET in_app_enabled = FALSE`,
          [ctx.tenantId, kind],
        );
      }
    } finally {
      await client.end();
    }

    const nowIso = new Date().toISOString();
    await taskRepo.putNotification(ctx, {
      id: 'NTF-R1034-APP',
      recipientId: 'P-000001',
      kind: 'key_date_approaching',
      title: 'Locked approaching',
      detail: 'Must remain visible',
      href: '/key-dates',
      recordId: 'KD-R1034-APP',
      createdAt: nowIso,
      read: false,
      byId: 'system:key-date-reminders',
    });
    await taskRepo.putNotification(ctx, {
      id: 'NTF-R1034-ESC',
      recipientId: 'P-000001',
      kind: 'key_date_escalation',
      title: 'Locked escalation',
      detail: 'Must remain visible',
      href: '/key-dates',
      recordId: 'KD-R1034-ESC',
      createdAt: nowIso,
      read: false,
      byId: 'system:key-date-reminders',
    });
    await taskRepo.putNotification(ctx, {
      id: 'NTF-R1034-GEN',
      recipientId: 'P-000001',
      kind: 'general',
      title: 'Unlocked general',
      detail: 'Should be hidden',
      href: '/tasks',
      recordId: 'GEN-R1034-HIDE',
      createdAt: nowIso,
      read: false,
      byId: 'system:test',
    });

    const shell = await runAsTestActor(
      'P-000001',
      () => loadShellContext('P-000001', { tenantCtx: ctx }),
      { roles: ['partner', 'fee_earner', 'risk_compliance', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    const ids = shell.notifications.map((n) => n.id);
    expect(ids).toContain('NTF-R1034-APP');
    expect(ids).toContain('NTF-R1034-ESC');
    expect(ids).not.toContain('NTF-R1034-GEN');
  });

  it('R1034 #7: with email provider disabled, executeNotificationDigestsForTenant still queues pending digest rows', async () => {
    const ctx = makeCtx('tenant-bravo', 'P-000001');
    const disabledCfg = makeTenantCfg('tenant-bravo', originalCfg, { emailProvider: 'disabled' });
    setCfg(disabledCfg);
    const seed = await seedTenant(ctx, disabledCfg);

    const recipient = seed.people.find(
      (p) => p.isEmployee && !p.mergedIntoId && (p.emails ?? []).length > 0,
    )!;
    const outboxRepo = getOutboxRepository();
    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: recipient.id,
      notificationKind: 'general',
      inAppEnabled: true,
      emailFrequency: 'daily_digest',
      teamsEnabled: false,
      digestDayOfWeek: 1,
    });
    await getTaskWorkflowRepository().putNotification(ctx, {
      id: 'NTF-R1034-DIG-DISABLED',
      recipientId: recipient.id,
      kind: 'general',
      title: 'Digest queued when email disabled',
      detail: 'Should stay pending for S2-14 review',
      href: '/tasks',
      recordId: 'GEN-R1034-DIG',
      createdAt: '2026-12-21T07:00:00Z',
      read: false,
      byId: 'system:test',
    });

    const weekday = new Date('2026-12-21T08:05:00Z'); // Monday
    const outcome = await executeNotificationDigestsForTenant(ctx, {
      triggerSource: 'manual',
      triggeredById: 'P-000001',
      tenantConfig: disabledCfg,
      now: weekday,
    });
    expect(outcome.outcome).toBe('executed');
    if (outcome.outcome === 'executed') {
      expect(outcome.result.digestEmailsQueued).toBeGreaterThanOrEqual(1);
    }
    const digestRow = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).find(
      (r) =>
        r.recipientPersonId === recipient.id &&
        r.templateKey === 'notification-digest-daily',
    );
    expect(digestRow).toBeDefined();
    expect(digestRow?.status).toBe('pending');
  });

  it('R1038 (A): first Risk officer barred -> second Risk officer receives single alert listing only visible matters', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const matterRepo = getMatterRepository();
    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();
    const auditRepo = getAuditRepository();

    const hirePerson = seed.people.find((p) => p.id === 'P-000013')!;
    const visibleMatter = seed.matters.find(
      (m) => !m.isStaffMatter && m.clientId === hirePerson.id,
    )!;
    const hiddenMatter = seed.matters.find(
      (m) =>
        !m.isStaffMatter &&
        m.id !== visibleMatter.id &&
        m.matterStatusId === visibleMatter.matterStatusId &&
        m.clientId !== hirePerson.id,
    )!;

    // Make hirePerson an additional client on hiddenMatter so they have 2 open matters
    await matterRepo.putMatter(
      ctx,
      {
        ...hiddenMatter,
        additionalClientIds: Array.from(
          new Set([...(hiddenMatter.additionalClientIds ?? []), hirePerson.id]),
        ),
      },
      { expectedRowVersion: hiddenMatter.rowVersion },
    );

    const barrierNameA = 'R1038 Secret Person Barrier A';
    const barrierNameHidden = 'R1038 Secret Hidden Matter Barrier';
    await runAsTestActor(
      'P-000001',
      async () => {
        const bPerson = await createInformationBarrierRecord(
          {
            name: barrierNameA,
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'person', targetId: hirePerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000049', effect: 'allow' },
              { personId: 'P-000003', effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx },
        );
        expect(bPerson.ok).toBe(true);
        const bHidden = await createInformationBarrierRecord(
          {
            name: barrierNameHidden,
            reason: 'Separate matter wall',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'matter', targetId: hiddenMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000049', effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx },
        );
        expect(bHidden.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

    for (const pid of ['P-000003', 'P-000049']) {
      await outboxRepo.upsertNotificationPreference(ctx, {
        personId: pid,
        notificationKind: 'task_assigned',
        inAppEnabled: true,
        emailFrequency: 'immediate',
        teamsEnabled: false,
        digestDayOfWeek: 1,
      });
    }

    const saveRes = await runAsTestActor(
      'P-000001',
      () =>
        savePersonRecord(
          {
            firstName: hirePerson.firstName,
            surname: hirePerson.surname,
            dateOfBirth: '1990-05-14',
          },
          {
            id: hirePerson.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              engagementType: 'Employee',
              status: 'Pre-start',
              employeeNumber: 'EMP-R1038-A',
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

    const hireNotifs = (
      await taskRepo.listAllNotificationsUnfiltered<{ recipientId: string; title: string; detail: string }>(ctx)
    ).filter((n) => n.title.includes('Information barrier review required'));
    expect(hireNotifs.filter((n) => n.recipientId === 'P-000003')).toHaveLength(0);
    const p49Notifs = hireNotifs.filter((n) => n.recipientId === 'P-000049');
    expect(p49Notifs).toHaveLength(1);
    expect(hireNotifs).toHaveLength(1);
    expect(p49Notifs[0]!.detail).toContain(visibleMatter.matterNumber);
    expect(p49Notifs[0]!.detail).not.toContain(hiddenMatter.matterNumber);
    expect(p49Notifs[0]!.detail).toContain('1 restricted open matter(s)');

    const hireEmails = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => (r.subject ?? '').includes('Information barrier review required'),
    );
    expect(hireEmails.filter((r) => r.recipientPersonId === 'P-000003')).toHaveLength(0);
    expect(hireEmails.filter((r) => r.recipientPersonId === 'P-000049')).toHaveLength(1);

    expect(saveRes.person.employment?.conflictCheckOnHire?.flaggedToRisk).toBe(true);
    const riskNotes = saveRes.person.employment?.conflictCheckOnHire?.riskNotes ?? '';
    expect(riskNotes).toContain('Flagged to Risk & Compliance to consider an information barrier.');
    expect(riskNotes).not.toContain('P-000003');
    expect(riskNotes).not.toContain(barrierNameA);

    const audits = await auditRepo.listAuditEntriesForRecord(ctx, 'person', hirePerson.id);
    const flagAudit = audits.find((a) => a.field === 'Conflict check on hire (Risk flag)');
    expect(flagAudit).toBeDefined();
    expect(flagAudit!.newValue ?? '').toContain('Flagged to Risk & Compliance to consider an information barrier.');
    expect(flagAudit!.newValue ?? '').not.toContain('P-000003');
    expect(flagAudit!.newValue ?? '').not.toContain(barrierNameA);
    expect(flagAudit!.newValue ?? '').not.toContain(barrierNameHidden);
  });

  it('R1038 (B): every Risk officer barred -> falls back to saving actor with honest audit and riskNotes', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();
    const auditRepo = getAuditRepository();
    const hirePerson = seed.people.find((p) => p.id === 'P-000013')!;
    const visibleMatter = seed.matters.find(
      (m) => !m.isStaffMatter && m.clientId === hirePerson.id,
    )!;

    const barrierNameB = 'R1038 Secret Person Barrier B';
    await runAsTestActor(
      'P-000001',
      async () => {
        const b = await createInformationBarrierRecord(
          {
            name: barrierNameB,
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'person', targetId: hirePerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000003', effect: 'deny' },
              { personId: 'P-000049', effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx },
        );
        expect(b.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

    for (const pid of ['P-000001', 'P-000003', 'P-000049']) {
      await outboxRepo.upsertNotificationPreference(ctx, {
        personId: pid,
        notificationKind: 'task_assigned',
        inAppEnabled: true,
        emailFrequency: 'immediate',
        teamsEnabled: false,
        digestDayOfWeek: 1,
      });
    }

    const saveRes = await runAsTestActor(
      'P-000001',
      () =>
        savePersonRecord(
          {
            firstName: hirePerson.firstName,
            surname: hirePerson.surname,
            dateOfBirth: '1990-05-14',
          },
          {
            id: hirePerson.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              engagementType: 'Employee',
              status: 'Pre-start',
              employeeNumber: 'EMP-R1038-B',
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

    const hireNotifs = (
      await taskRepo.listAllNotificationsUnfiltered<{ recipientId: string; title: string; detail: string }>(ctx)
    ).filter((n) => n.title.includes('Information barrier review required'));
    expect(hireNotifs.filter((n) => n.recipientId === 'P-000003')).toHaveLength(0);
    expect(hireNotifs.filter((n) => n.recipientId === 'P-000049')).toHaveLength(0);
    const p1Notifs = hireNotifs.filter((n) => n.recipientId === 'P-000001');
    expect(p1Notifs).toHaveLength(1);
    expect(p1Notifs[0]!.detail).toContain(visibleMatter.matterNumber);

    const hireEmails = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
      (r) => (r.subject ?? '').includes('Information barrier review required'),
    );
    expect(hireEmails.filter((r) => r.recipientPersonId === 'P-000003')).toHaveLength(0);
    expect(hireEmails.filter((r) => r.recipientPersonId === 'P-000049')).toHaveLength(0);
    expect(hireEmails.filter((r) => r.recipientPersonId === 'P-000001')).toHaveLength(1);

    expect(saveRes.person.employment?.conflictCheckOnHire?.flaggedToRisk).toBe(false);
    const riskNotes = saveRes.person.employment?.conflictCheckOnHire?.riskNotes ?? '';
    expect(riskNotes).toContain('no Risk & Compliance colleague could be alerted');
    expect(riskNotes).not.toContain('P-000003');
    expect(riskNotes).not.toContain('P-000049');
    expect(riskNotes).not.toContain(barrierNameB);

    const audits = await auditRepo.listAuditEntriesForRecord(ctx, 'person', hirePerson.id);
    const flagAudit = audits.find((a) => a.field === 'Conflict check on hire (Risk flag)');
    expect(flagAudit).toBeDefined();
    expect(flagAudit!.newValue ?? '').toContain('no Risk & Compliance colleague could be alerted');
    expect(flagAudit!.newValue ?? '').not.toContain('P-000003');
    expect(flagAudit!.newValue ?? '').not.toContain('P-000049');
    expect(flagAudit!.newValue ?? '').not.toContain(barrierNameB);
  });

  it('R1038 (C): every candidate including saving actor ineligible -> nobody alerted and IDs-only warning emitted', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = makeTenantCfg('not-a-law-firm', originalCfg);
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const partyRepo = getPartyRepository();
    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();
    const auditRepo = getAuditRepository();
    const hirePerson = seed.people.find((p) => p.id === 'P-000013')!;

    // Allow saving actor P-000001 to load hirePerson, deny every Risk officer via barrier,
    // and mark P-000001 archived so no eligible notification recipient exists.
    const actor = seed.people.find((p) => p.id === 'P-000001')!;
    await partyRepo.putPerson(ctx, {
      ...actor,
      recordStatusId: 'record_status.archived',
    });

    const barrierNameC = 'R1038 Secret Person Barrier C';
    await runAsTestActor(
      'P-000001',
      async () => {
        const b = await createInformationBarrierRecord(
          {
            name: barrierNameC,
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'person', targetId: hirePerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000003', effect: 'deny' },
              { personId: 'P-000049', effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx },
        );
        expect(b.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const saveRes = await runAsTestActor(
        'P-000001',
        () =>
          savePersonRecord(
            {
              firstName: hirePerson.firstName,
              surname: hirePerson.surname,
              dateOfBirth: '1990-05-14',
            },
            {
              id: hirePerson.id,
              byId: 'P-000001',
              mfaVerified: true,
              worksAtFirm: true,
              employmentSubmitted: {
                engagementType: 'Employee',
                status: 'Pre-start',
                employeeNumber: 'EMP-R1038-C',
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

      const hireNotifs = (
        await taskRepo.listAllNotificationsUnfiltered<{ title: string }>(ctx)
      ).filter((n) => n.title.includes('Information barrier review required'));
      expect(hireNotifs).toHaveLength(0);
      const hireEmails = (await outboxRepo.listOutboxRecords(ctx, { limit: 50 })).filter(
        (r) => (r.subject ?? '').includes('Information barrier review required'),
      );
      expect(hireEmails).toHaveLength(0);

      expect(saveRes.person.employment?.conflictCheckOnHire?.flaggedToRisk).toBe(false);
      const riskNotes = saveRes.person.employment?.conflictCheckOnHire?.riskNotes ?? '';
      expect(riskNotes).toContain('No colleague could be alerted automatically to consider an information barrier.');
      expect(riskNotes).not.toContain('P-000003');
      expect(riskNotes).not.toContain(barrierNameC);

      const audits = await auditRepo.listAuditEntriesForRecord(ctx, 'person', hirePerson.id);
      const flagAudit = audits.find((a) => a.field === 'Conflict check on hire (Risk flag)');
      expect(flagAudit).toBeDefined();
      expect(flagAudit!.newValue ?? '').toContain('No colleague could be alerted automatically to consider an information barrier.');
      expect(flagAudit!.newValue ?? '').not.toContain('P-000003');
      expect(flagAudit!.newValue ?? '').not.toContain(barrierNameC);

      const warnEvent = warnSpy.mock.calls
        .map((args) => String(args[0] ?? ''))
        .find((line) => line.includes('conflict_check_on_hire_alert_undelivered'));
      expect(warnEvent).toBeDefined();
      const parsed = JSON.parse(warnEvent!);
      expect(parsed.personId).toBe(hirePerson.id);
      expect(parsed.actorId).toBe('P-000001');
      expect(parsed.openMatterCount).toBeGreaterThanOrEqual(1);
      expect(warnEvent).not.toContain(hirePerson.firstName);
      expect(warnEvent).not.toContain(hirePerson.surname);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('R1039: task-reminders post-enqueue barrier drops queued email and Teams rows as dropped_barrier without sending', async () => {
    const ctx = makeCtx('tenant-alpha', 'P-000001');
    const cfg = makeTenantCfg('tenant-alpha', originalCfg, { reminderDueSoonDays: 2 });
    setCfg(cfg);
    const seed = await seedTenant(ctx, cfg);

    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();

    const recipient = seed.people.find(
      (p) =>
        p.isEmployee &&
        !p.mergedIntoId &&
        p.id !== 'P-000001' &&
        (p.emails ?? []).length > 0 &&
        !(p.employment?.status === 'Leaver'),
    )!;
    const openMatter = seed.matters.find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;

    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: recipient.id,
      notificationKind: 'task_due_soon',
      inAppEnabled: true,
      emailFrequency: 'immediate',
      teamsEnabled: true,
      digestDayOfWeek: 1,
    });

    await taskRepo.putTask(ctx, {
      id: 'TSK-R1039-BARRIER',
      reference: 'TSK-R1039-BARRIER',
      title: 'R1039 matter-linked reminder task',
      description: '',
      status: 'To do',
      priorityId: 'task_priority.normal',
      taskTypeId: 'task_type.general',
      assignedTeamId: null,
      assignedPersonIds: [recipient.id],
      assignedPersonId: recipient.id,
      linkedRecords: [{ recordType: 'matter', recordId: openMatter.id }],
      comments: [],
      dueAt: '2026-12-21',
      createdById: 'P-000001',
      createdAt: '2026-12-01T09:00:00Z',
      updatedById: 'P-000001',
      updatedAt: '2026-12-01T09:00:00Z',
    } as unknown as Task);

    const sentEmails: Array<{ to: string[]; subject: string; inTx: boolean }> = [];
    const sentTeams: Array<{ recipientPersonId: string; activityType: string; inTx: boolean }> = [];

    const emailClaimSpy = vi.spyOn(outboxRepo, 'claimDueOutboxBatch').mockResolvedValueOnce([]);
    const teamsClaimSpy = vi.spyOn(outboxRepo, 'claimDueTeamsOutboxBatch').mockResolvedValueOnce([]);
    try {
      const outcome = await executeTaskRemindersForTenant(ctx, {
        triggerSource: 'manual',
        triggeredById: 'P-000001',
        tenantConfig: cfg,
        localDateOverride: '2026-12-20',
        emailSender: makeRecordingEmailSender(ctx, sentEmails),
        teamsNotifier: makeRecordingTeamsNotifier(ctx, sentTeams),
      });
      expect(outcome.outcome).toBe('executed');
      if (outcome.outcome === 'executed') {
        expect(outcome.result.summary.notificationsCreated).toBeGreaterThanOrEqual(1);
      }
    } finally {
      emailClaimSpy.mockRestore();
      teamsClaimSpy.mockRestore();
    }

    const pendingEmailRows = (await outboxRepo.listOutboxRecords(ctx, { limit: 100 })).filter(
      (r) =>
        r.recipientPersonId === recipient.id &&
        r.templateKey === 'notification.task_due_soon',
    );
    const pendingTeamsRows = (await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 100 })).filter(
      (r) => r.recipientPersonId === recipient.id,
    );
    expect(pendingEmailRows).toHaveLength(1);
    expect(pendingTeamsRows).toHaveLength(1);
    expect(pendingEmailRows[0]!.status).toBe('pending');
    expect(pendingTeamsRows[0]!.status).toBe('pending');
    expect(pendingEmailRows[0]!.matterId).toBe(openMatter.id);
    expect(pendingTeamsRows[0]!.matterId).toBe(openMatter.id);
    expect(sentEmails).toHaveLength(0);
    expect(sentTeams).toHaveLength(0);

    // Apply a real active barrier denying the recipient AFTER enqueue and BEFORE drain
    await runAsTestActor(
      'P-000001',
      async () => {
        const bRes = await createInformationBarrierRecord(
          {
            name: 'R1039 post-enqueue task-reminders barrier',
            reason: 'Conflict screening',
            approvedByPersonId: 'P-000001',
            targets: [{ targetType: 'matter', targetId: openMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: recipient.id, effect: 'deny' },
            ],
          },
          'P-000001',
          { tenantCtx: ctx, mfaVerified: true },
        );
        expect(bRes.ok).toBe(true);
      },
      { roles: ['risk_compliance', 'barrier_manage', 'partner'], mfaVerified: true, tenantId: ctx.tenantId },
    );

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

    const afterEmail = (await outboxRepo.listOutboxRecords(ctx, { limit: 100 })).find(
      (r) => r.id === pendingEmailRows[0]!.id,
    );
    const afterTeams = (await outboxRepo.listTeamsOutboxRecords(ctx, { limit: 100 })).find(
      (r) => r.id === pendingTeamsRows[0]!.id,
    );
    expect(afterEmail?.status).toBe('dropped_barrier');
    expect(afterTeams?.status).toBe('dropped_barrier');
    expect(sentEmails).toHaveLength(0);
    expect(sentTeams).toHaveLength(0);
  });
});
