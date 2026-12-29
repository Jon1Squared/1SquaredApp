import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_BUILTIN_ROLE_KEYS,
  ALL_JOB_ONLY_PERMISSION_KEYS,
  ALL_PERMISSION_KEYS,
  ALL_USER_PERMISSION_KEYS,
  AuthorisationError,
  DEFAULT_RBAC_ROLES,
  getPlatformTelemetryRecorder,
  loadAndValidateTenantConfig,
  PERMISSION_REGISTRY,
  resolvePermissions,
  resolveTenantLocalDateAndHour,
  TenantInformationBarrierRepository,
  TenantJobRunRepository,
  validateTenantRegistry,
  type TenantConfiguration,
  type TenantRegistryEntry,
} from '@platform/core';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import {
  getActiveTenantRawBaseConfig,
  getAuditRepository,
  getHrAndRbacRepository,
  getJobRunRepository,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import {
  getDefaultTenantRbacConfig,
  resolvePersonPermissionSet,
} from '../../src/server/rbacRuntime';
import {
  createOrProposeKeyDateRecord,
  executeUsageRetentionPurgeForTenant,
  getKeyDateRepository,
  getKeyDatesConfig,
  reassignKeyDateTeamRecord,
  recordKeyDateNotApplicableRecord,
  resetAllDemoData,
  runKeyDateReminderSchedulerRecord,
  runScheduledKeyDateRemindersJobSweep,
  saveMatterRecord,
  updatePersonPermissionOverrides,
  updateTenantRbacConfig,
  verifyProposedKeyDateRecord,
} from '../../src/server/services';
import { buildKeyDateReminderIdempotencyKey } from '../../src/domain/keyDates';
import { getDocumentRepository } from '../../src/server/documentGenerationServices';
import { guardedAction, guardedJob } from '../../src/server/authorize';
import {
  createInformationBarrierRecord,
  updateInformationBarrierRecord,
} from '../../src/server/informationBarrierServices';
import { runKeyDateReminderSchedulerAction } from '../../src/app/actions';
import { runMigrateJobSweep, executeCliJobRunner } from '../../scripts/run-job';
import {
  runAsTestActor,
  setJobRunBeforeCommitHookForTesting,
  setTestActorSession,
  testTenantCtx,
} from '../../src/server/testSupport/auditTestSupport';
import { setTestEntraSessionOverride } from '../../src/server/entraAuth';
import { isActionDenied } from '../../src/domain/actionResult';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import type { KeyDate } from '../../src/domain/keyDates.types';
import type { Matter, NotificationItem, Person, Task } from '../../src/domain/types';

async function withFakeClock<T>(
  isoTime: string,
  fn: () => Promise<T>,
): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(isoTime));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

function makeTestRegistryEntry(
  tenantId = 'not-a-law-firm',
  slug = 'not_a_law_firm',
  timeZone = 'Europe/London',
): TenantRegistryEntry {
  const host = process.env.PLATFORM_POSTGRES_HOST?.trim() || '127.0.0.1';
  return {
    tenantId,
    slug,
    environment: 'test',
    postgresHost: host,
    postgresDatabaseName: `pg_tenant_${slug}_test`,
    postgresRoleName: `role_tenant_${slug}_test`,
    keyVaultUri: `https://kv-${slug.replace(/_/g, '')}-test.vault.azure.net/`,
    packageDir: 'client-not-a-law-firm',
    timeZone,
    enabled: true,
  };
}

describe('S0-19: Tenant-aware background job scheduler (ADR 0030)', () => {
  beforeEach(async () => {
    setActiveTenantConfigForTesting(null);
    setTestEntraSessionOverride(undefined);
    setJobRunBeforeCommitHookForTesting(null);
    const ctx = testTenantCtx('P-000001', {
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    await getJobRunRepository().clearTenantJobRuns(ctx);
  });

  describe('1. Job-only RBAC permissions & guardedJob enforcement (ADR 0030 §3 / Lesson 4)', () => {
    it('ensures no role (admin included) holds tenant:provision, tenant:migrate, tenant:seed_demo, keydate:run_reminders, document_generation:purge_usage, or enquiry:run_retention_anonymise, and rejects attempts to grant them via overrides, RBAC config, or R477 DB rows', async () => {
      expect(ALL_JOB_ONLY_PERMISSION_KEYS).toEqual([
        'tenant:provision',
        'tenant:migrate',
        'tenant:seed_demo',
        'keydate:run_reminders',
        'document_generation:purge_usage',
        'enquiry:run_retention_anonymise',
        'register:run_reminders',
        'notification:drain_outbox',
        'notification:send_digests',
        'quote:run_expiry',
        'communication:run_chases',
        'task:run_reminders',
      ]);
      expect(ALL_PERMISSION_KEYS.length).toBe(
        ALL_USER_PERMISSION_KEYS.length + ALL_JOB_ONLY_PERMISSION_KEYS.length,
      );

      for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
        expect(PERMISSION_REGISTRY[jobPerm].jobOnly).toBe(true);
        expect(PERMISSION_REGISTRY[jobPerm].sensitivity).toBe('critical');
      }

      // 1. No built-in role (including admin) holds any jobOnly permission
      for (const roleKey of ALL_BUILTIN_ROLE_KEYS) {
        const roleDef = DEFAULT_RBAC_ROLES[roleKey];
        for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
          expect(roleDef.permissions).not.toContain(jobPerm);
        }
      }

      // 2. resolvePermissions strips jobOnly permissions even if injected via crafted config or overrides
      const baseConfig = loadAndValidateTenantConfig({
        ...(notALawFirmBaseConfig as Record<string, unknown>),
        tenantId: 'not-a-law-firm',
      });
      const craftedConfig = {
        ...baseConfig,
        rbac: {
          ...getDefaultTenantRbacConfig(),
          roles: {
            ...getDefaultTenantRbacConfig().roles,
            admin: {
              ...getDefaultTenantRbacConfig().roles.admin,
              permissions: [...ALL_PERMISSION_KEYS],
            },
          },
        },
      } as unknown as TenantConfiguration;

      const resolvedAdmin = resolvePermissions({
        context: {
          tenantId: 'not-a-law-firm',
          correlationId: 'corr-job-perm-admin',
          actorId: 'P-000001',
          actorRoles: ['admin'],
          mfaVerified: true,
        },
        actor: {
          userId: 'P-000001',
          roles: ['admin'],
          permissionOverrides: {
            grant: [...ALL_JOB_ONLY_PERMISSION_KEYS],
            revoke: [],
          },
        },
        config: craftedConfig,
      });

      for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
        expect(resolvedAdmin.has(jobPerm)).toBe(false);
      }

      // 3. updatePersonPermissionOverrides refuses granting any jobOnly permission with FORBIDDEN
      for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
        const overrideAttempt = await runAsTestActor(
          'P-000001',
          async () =>
            updatePersonPermissionOverrides(
              'P-000002',
              {
                grant: [jobPerm],
                revoke: [],
                reason: 'Attempted escalation to job-only permission',
              },
              'P-000001',
              { mfaVerified: true },
            ),
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        );
        expect(overrideAttempt.ok).toBe(false);
        expect(overrideAttempt.code).toBe('FORBIDDEN');
        expect(overrideAttempt.error).toMatch(
          /PRIVILEGE_ESCALATION_FORBIDDEN|jobOnly|cannot grant/i,
        );
      }

      // 4. updateTenantRbacConfig refuses granting any jobOnly permission in roles or departmentGrants with FORBIDDEN
      for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
        const rbacRoleAttempt = await runAsTestActor(
          'P-000001',
          async () =>
            updateTenantRbacConfig(
              {
                roles: {
                  ...getDefaultTenantRbacConfig().roles,
                  admin: {
                    ...getDefaultTenantRbacConfig().roles.admin,
                    permissions: [...ALL_USER_PERMISSION_KEYS, jobPerm],
                  },
                },
              },
              'P-000001',
              { mfaVerified: true },
            ),
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        );
        expect(rbacRoleAttempt.ok).toBe(false);
        expect(rbacRoleAttempt.code).toBe('FORBIDDEN');
        expect(rbacRoleAttempt.error).toMatch(
          /reserved for background jobs \(jobOnly\)/i,
        );

        const rbacDeptAttempt = await runAsTestActor(
          'P-000001',
          async () =>
            updateTenantRbacConfig(
              {
                departmentGrants: {
                  'DEPT-CORP': [jobPerm],
                },
              },
              'P-000001',
              { mfaVerified: true },
            ),
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        );
        expect(rbacDeptAttempt.ok).toBe(false);
        expect(rbacDeptAttempt.code).toBe('FORBIDDEN');
        expect(rbacDeptAttempt.error).toMatch(
          /reserved for background jobs \(jobOnly\)/i,
        );
      }

      // 5. R477 per-request RBAC path in buildGuardedActorContext (via guardedAction) strips jobOnly permissions even if persisted directly in PostgreSQL
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const hrRepo = getHrAndRbacRepository();
      const priorRbacOverride =
        await hrRepo.getRbacConfigOverrideWithVersion(ctx);
      try {
        await hrRepo.putRbacConfigOverride(
          ctx,
          {
            ...getDefaultTenantRbacConfig(),
            roles: {
              ...getDefaultTenantRbacConfig().roles,
              admin: {
                ...getDefaultTenantRbacConfig().roles.admin,
                permissions: [...ALL_PERMISSION_KEYS],
              },
            },
            departmentGrants: {
              'DEPT-EXEC': [...ALL_JOB_ONLY_PERMISSION_KEYS],
            },
          },
          {
            updatedById: 'P-000001',
            updatedAt: new Date().toISOString(),
            expectedRowVersion: priorRbacOverride.rowVersion,
          },
        );

        setTestActorSession('P-000001', {
          roles: ['admin', 'managing_partner'],
          mfaVerified: true,
        });
        const actorCtx = await guardedAction(
          'runKeyDateReminderSchedulerAction',
          async (guardedActor) => guardedActor,
        );
        expect(actorCtx).not.toBeNull();
        for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
          expect(actorCtx.permissions.has(jobPerm)).toBe(false);
        }

        const people = await getPartyRepository().listAllPeople<Person>(ctx);
        const adminPerson = people.find((p) => p.id === 'P-000001')!;
        const directSet = resolvePersonPermissionSet(
          {
            ...adminPerson,
            permissionOverrides: {
              grant: [...ALL_JOB_ONLY_PERMISSION_KEYS],
              revoke: [],
            },
          },
          {
            allPeople: people,
            mfaVerified: true,
          },
        );
        for (const jobPerm of ALL_JOB_ONLY_PERMISSION_KEYS) {
          expect(directSet.has(jobPerm)).toBe(false);
        }
      } finally {
        const currentRbac = await hrRepo.getRbacConfigOverrideWithVersion(ctx);
        await hrRepo.putRbacConfigOverride(ctx, priorRbacOverride.override, {
          updatedById: 'P-000001',
          updatedAt: new Date().toISOString(),
          expectedRowVersion: currentRbac.rowVersion,
        });
        setTestActorSession(null);
      }
    });

    it('runs migrate inside guardedJob requiring tenant:migrate and minting system:migrate with jobPermissions', async () => {
      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });

      const recorder = getPlatformTelemetryRecorder();
      recorder.clearForTesting();

      const sweep = await runMigrateJobSweep({ registry });
      expect(sweep.exitCode).toBe(0);
      expect(sweep.succeededTenants).toEqual(['not-a-law-firm']);

      const startedEvents = recorder
        .getRecentEntries({ tenantId: 'not-a-law-firm' })
        .filter((e) => e.eventName === 'job.tenant.started');
      const succeededEvents = recorder
        .getRecentEntries({ tenantId: 'not-a-law-firm' })
        .filter((e) => e.eventName === 'job.tenant.succeeded');

      expect(startedEvents.length).toBeGreaterThanOrEqual(1);
      expect(startedEvents[0]!.properties).toMatchObject({
        jobKey: 'migrate',
      });
      expect(succeededEvents.length).toBeGreaterThanOrEqual(1);
      expect(succeededEvents[0]!.properties).toMatchObject({
        jobKey: 'migrate',
        status: 'succeeded',
      });

      // Verify guardedJob mints system:migrate with tenant:migrate and rejects a forged jobPermissions list lacking tenant:migrate
      let capturedActorId = '';
      let capturedJobPermissions: readonly string[] = [];
      await guardedJob(
        'migrate',
        entry,
        async ({ tenantContext }) => {
          capturedActorId = tenantContext.actorId;
          capturedJobPermissions = tenantContext.jobPermissions ?? [];
          return 'ok';
        },
        { registry },
      );
      expect(capturedActorId).toBe('system:migrate');
      expect(capturedJobPermissions).toEqual(['tenant:migrate']);

      await expect(
        guardedJob('migrate', entry, async () => 'should-not-run', {
          registry,
          overrideJobPermissions: ['keydate:run_reminders'],
        }),
      ).rejects.toThrow(AuthorisationError);
    });
  });

  describe('2. Scheduled & Manual Key Date Reminders, Concurrency, Two-Process Locking, and GMT/BST', () => {
    it('records system:key-date-reminders on scheduled runs, actor.personId on manual runs, and skips subsequent scheduled ticks on the same local_date', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      const matters =
        await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
      const targetMatter = matters.find((m) => !m.isStaffMatter)!;
      const kdConfig = await getKeyDatesConfig({ ctx, userId: 'P-000001' });
      const kdType = (kdConfig.keyDateTypes ?? []).find(
        (t) => t.allowManualEntry !== false,
      )!;

      // Use dueDate > 180 days after test creation time so initial stage is 180 at creation
      const createdKd = await runAsTestActor(
        'P-000001',
        async () => {
          const created = await createOrProposeKeyDateRecord(
            {
              matterId: targetMatter.id,
              keyDateTypeId: kdType.id,
              title: 'S0-19 Scheduled vs Manual Reminder Test Date',
              dueDate: '2027-08-22',
              intent: 'propose',
            },
            'P-000001',
          );
          expect(created.ok).toBe(true);
          return created.keyDate!;
        },
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );

      if (createdKd.status === 'awaiting_verification') {
        await runAsTestActor(
          'P-000002',
          async () => {
            const verified = await verifyProposedKeyDateRecord(
              createdKd.id,
              'P-000002',
            );
            expect(verified.ok).toBe(true);
          },
          { roles: ['admin', 'partner'], mfaVerified: true },
        );
      }

      // 1. Manual run via runKeyDateReminderSchedulerRecord (at 00:15 UTC = 01:15 BST on 2027-08-20 — before 02:00 local window, manual runs immediately)
      const manualNowIso = '2027-08-20T00:15:00.000Z';
      const manualRes = await withFakeClock(manualNowIso, async () =>
        runAsTestActor(
          'P-000001',
          async () =>
            runKeyDateReminderSchedulerRecord({
              tenantCtx: ctx,
              byId: 'P-000001',
              mfaVerified: true,
            }),
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        ),
      );
      expect(manualRes.ok).toBe(true);
      expect(manualRes.jobStatus).toBe('succeeded');
      expect(manualRes.triggeredBy).toBe('P-000001');
      expect(manualRes.jobRun).toMatchObject({
        tenantId: 'not-a-law-firm',
        jobKey: 'key-date-reminders',
        localDate: '2027-08-20',
        triggerSource: 'manual',
        triggeredById: 'P-000001',
        status: 'succeeded',
      });

      const kdAuditsAfterManual =
        await getAuditRepository().listAuditEntriesForRecord(
          ctx,
          'key_date',
          createdKd.id,
        );
      expect(kdAuditsAfterManual.some((a) => a.byId === 'P-000001')).toBe(true);

      // 2. Subsequent scheduled tick on the same local_date (2027-08-20 at 02:05 BST = 01:05 UTC) skips cleanly with already_succeeded_today
      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });

      const scheduledSameDay = await withFakeClock(
        '2027-08-20T01:05:00.000Z', // 02:05 BST on 2027-08-20
        async () =>
          runScheduledKeyDateRemindersJobSweep({
            registry,
          }),
      );
      expect(scheduledSameDay.exitCode).toBe(0);
      expect(scheduledSameDay.succeededTenants).toEqual([]);
      expect(scheduledSameDay.skippedTenants).toEqual([
        {
          tenantId: 'not-a-law-firm',
          status: 'skipped',
          reason: 'already_succeeded_today',
        },
      ]);

      // 3. Scheduled tick on a subsequent local day (2027-08-22 at 02:05 BST = 01:05 UTC, when due date is today -> 1d stage) executes with system:key-date-reminders
      const scheduledNextDay = await withFakeClock(
        '2027-08-22T01:05:00.000Z', // 02:05 BST on 2027-08-22
        async () =>
          runScheduledKeyDateRemindersJobSweep({
            registry,
          }),
      );
      expect(scheduledNextDay.exitCode).toBe(0);
      expect(scheduledNextDay.succeededTenants).toEqual(['not-a-law-firm']);

      const runs = await jobRunRepo.listJobRuns(ctx, {
        jobKey: 'key-date-reminders',
      });
      const scheduledRun = runs.find(
        (r) => r.localDate === '2027-08-22' && r.triggerSource === 'scheduled',
      );
      expect(scheduledRun).toBeDefined();
      expect(scheduledRun!.triggeredById).toBe('system:key-date-reminders');
      expect(scheduledRun!.status).toBe('succeeded');

      const kdAuditsAfterScheduled =
        await getAuditRepository().listAuditEntriesForRecord(
          ctx,
          'key_date',
          createdKd.id,
        );
      expect(
        kdAuditsAfterScheduled.some(
          (a) => a.byId === 'system:key-date-reminders',
        ),
      ).toBe(true);
    });

    it('handles two runs at once (Promise.all of scheduled key-date-reminders and manual runKeyDateReminderSchedulerAction) creating each reminder, task, notification, and audit entry once', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      const matters =
        await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
      const targetMatter = matters.find((m) => !m.isStaffMatter)!;
      const kdConfig = await getKeyDatesConfig({ ctx, userId: 'P-000001' });
      const kdType = (kdConfig.keyDateTypes ?? []).find(
        (t) => t.allowManualEntry !== false,
      )!;

      const createdKd = await runAsTestActor(
        'P-000001',
        async () => {
          const created = await createOrProposeKeyDateRecord(
            {
              matterId: targetMatter.id,
              keyDateTypeId: kdType.id,
              title: 'S0-19 Promise.all Concurrent Reminder Date',
              dueDate: '2027-07-10',
              intent: 'propose',
            },
            'P-000001',
          );
          return created.keyDate!;
        },
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );

      if (createdKd.status === 'awaiting_verification') {
        await runAsTestActor(
          'P-000002',
          async () => {
            const verified = await verifyProposedKeyDateRecord(
              createdKd.id,
              'P-000002',
            );
            expect(verified.ok).toBe(true);
          },
          { roles: ['admin', 'partner'], mfaVerified: true },
        );
      }

      const expectedIdempotencyKey = buildKeyDateReminderIdempotencyKey(
        createdKd.id,
        ctx.tenantId,
      );
      const reminderBefore = await getKeyDateRepository().getReminderState(
        ctx,
        createdKd.id,
        'P-000001',
      );
      expect(reminderBefore?.currentStageDaysBefore).toBe(90);

      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });

      // Run at 02:10 BST on 2027-07-10 (01:10 UTC) so both scheduled and manual are eligible for local_date 2027-07-10
      const concurrentNowIso = '2027-07-10T01:10:00.000Z';
      setTestActorSession('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      try {
        const [scheduledSweep, manualActionRes] = await withFakeClock(
          concurrentNowIso,
          async () =>
            Promise.all([
              runScheduledKeyDateRemindersJobSweep({
                registry,
              }),
              runAsTestActor(
                'P-000001',
                () => runKeyDateReminderSchedulerAction(),
                { roles: ['admin', 'managing_partner'], mfaVerified: true },
              ),
            ]),
        );

        expect(scheduledSweep.exitCode).toBe(0);
        expect(isActionDenied(manualActionRes)).toBe(false);
      } finally {
        setTestActorSession(null);
      }

      // Verify the single reminder task and audit entry for createdKd were updated once (never duplicated)
      const tasksAfter =
        await getTaskWorkflowRepository().listAllTasksUnfiltered<Task>(ctx);
      const kdTasksAfter = tasksAfter.filter(
        (t) => t.idempotencyKey === expectedIdempotencyKey,
      );
      expect(kdTasksAfter).toHaveLength(1);

      const reminderAfter = await getKeyDateRepository().getReminderState(
        ctx,
        createdKd.id,
        'P-000001',
      );
      expect(reminderAfter?.currentStageDaysBefore).toBe(0);

      const kdAuditsAfter =
        await getAuditRepository().listAuditEntriesForRecord(
          ctx,
          'key_date',
          createdKd.id,
        );
      const stageUpdatesFor20270710 = kdAuditsAfter.filter(
        (a) => a.at === concurrentNowIso,
      );
      expect(stageUpdatesFor20270710).toHaveLength(1);
    });

    it('handles Europe/London GMT/BST spring-forward (2026-03-29) and fall-back (2026-10-25) across 24 hourly UTC ticks with exactly one scheduled run per local day', async () => {
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = new TenantJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      // Verify resolveTenantLocalDateAndHour directly around the spring-forward transition on 2026-03-29:
      // 00:30 UTC -> 00:30 GMT (hour 0)
      // 01:00 UTC -> 02:00 BST (clocks spring forward from 01:00 GMT to 02:00 BST!)
      expect(
        resolveTenantLocalDateAndHour(
          new Date('2026-03-29T00:30:00.000Z'),
          'Europe/London',
        ),
      ).toEqual({
        localDate: '2026-03-29',
        localHour: 0,
        timeZone: 'Europe/London',
      });
      expect(
        resolveTenantLocalDateAndHour(
          new Date('2026-03-29T01:00:00.000Z'),
          'Europe/London',
        ),
      ).toEqual({
        localDate: '2026-03-29',
        localHour: 2,
        timeZone: 'Europe/London',
      });

      // Simulate all 24 hourly UTC ticks on 2026-03-29 (BST spring-forward)
      const springOutcomes: string[] = [];
      for (let utcHour = 0; utcHour < 24; utcHour += 1) {
        const tickDate = new Date(
          `2026-03-29T${String(utcHour).padStart(2, '0')}:05:00.000Z`,
        );
        const res = await jobRunRepo.executeControlledTenantJobRun(ctx, {
          jobKey: 'key-date-reminders',
          triggerSource: 'scheduled',
          triggeredById: 'system:key-date-reminders',
          timeZone: 'Europe/London',
          now: tickDate,
          work: async () => ({
            result: { tickHour: utcHour },
            summary: { evaluatedCount: 5 },
          }),
        });
        springOutcomes.push(res.outcome);
      }

      expect(springOutcomes.filter((o) => o === 'executed')).toHaveLength(1);
      expect(springOutcomes[0]).toBe('before_window'); // 00:05 UTC = 00:05 GMT on 2026-03-29
      expect(springOutcomes[1]).toBe('executed'); // 01:05 UTC = 02:05 BST on 2026-03-29 (first tick >= 02:00 local)
      expect(
        springOutcomes
          .slice(2, 23)
          .every((o) => o === 'already_succeeded_today'),
      ).toBe(true); // 02:05..22:05 UTC = 03:05..23:05 BST on 2026-03-29
      expect(springOutcomes[23]).toBe('before_window'); // 23:05 UTC = 00:05 BST on 2026-03-30 (next local day, before 02:00 window)

      // Simulate all 24 hourly UTC ticks on 2026-10-25 (GMT fall-back: 00:05 UTC = 01:05 BST, 01:05 UTC = 01:05 GMT, 02:05 UTC = 02:05 GMT)
      const autumnOutcomes: string[] = [];
      for (let utcHour = 0; utcHour < 24; utcHour += 1) {
        const tickDate = new Date(
          `2026-10-25T${String(utcHour).padStart(2, '0')}:05:00.000Z`,
        );
        const res = await jobRunRepo.executeControlledTenantJobRun(ctx, {
          jobKey: 'key-date-reminders',
          triggerSource: 'scheduled',
          triggeredById: 'system:key-date-reminders',
          timeZone: 'Europe/London',
          now: tickDate,
          work: async () => ({
            result: { tickHour: utcHour },
            summary: { evaluatedCount: 5 },
          }),
        });
        autumnOutcomes.push(res.outcome);
      }

      expect(autumnOutcomes.filter((o) => o === 'executed')).toHaveLength(1);
      expect(autumnOutcomes[0]).toBe('before_window'); // 00:05 UTC = 01:05 BST
      expect(autumnOutcomes[1]).toBe('before_window'); // 01:05 UTC = 01:05 GMT
      expect(autumnOutcomes[2]).toBe('executed'); // 02:05 UTC = 02:05 GMT
      expect(
        autumnOutcomes.slice(3).every((o) => o === 'already_succeeded_today'),
      ).toBe(true);
    });

    it('rolls back all reminder, task, and audit writes when a job fails, records status = failed in job_runs, and retries cleanly on the next hourly tick', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      const matters =
        await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
      const targetMatter = matters.find((m) => !m.isStaffMatter)!;
      const kdConfig = await getKeyDatesConfig({ ctx, userId: 'P-000001' });
      const kdType = (kdConfig.keyDateTypes ?? []).find(
        (t) => t.allowManualEntry !== false,
      )!;

      const createdKd = await runAsTestActor(
        'P-000001',
        async () => {
          const created = await createOrProposeKeyDateRecord(
            {
              matterId: targetMatter.id,
              keyDateTypeId: kdType.id,
              title: 'S0-19 Rollback and Retry Reminder Date',
              dueDate: '2027-09-15',
              intent: 'propose',
            },
            'P-000001',
          );
          return created.keyDate!;
        },
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );

      if (createdKd.status === 'awaiting_verification') {
        await runAsTestActor(
          'P-000002',
          async () => {
            const verified = await verifyProposedKeyDateRecord(
              createdKd.id,
              'P-000002',
            );
            expect(verified.ok).toBe(true);
          },
          { roles: ['admin', 'partner'], mfaVerified: true },
        );
      }

      const expectedIdempotencyKey = buildKeyDateReminderIdempotencyKey(
        createdKd.id,
        ctx.tenantId,
      );

      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });

      // 1. Tick at 02:05 BST on 2027-09-15 (01:05 UTC) throws after staging reminder/task/audit writes (via test-only R450/R482 hook)
      setJobRunBeforeCommitHookForTesting(({ ctx: hookCtx }) => {
        if (hookCtx.tenantId === 'not-a-law-firm') {
          const err = new Error('Simulated mid-transaction failure');
          (err as Error & { code?: string }).code = 'SIMULATED_TX_FAILURE';
          throw err;
        }
      });
      let failedSweep;
      try {
        failedSweep = await withFakeClock(
          '2027-09-15T01:05:00.000Z',
          async () =>
            runScheduledKeyDateRemindersJobSweep({
              registry,
            }),
        );
      } finally {
        setJobRunBeforeCommitHookForTesting(null);
      }
      expect(failedSweep.exitCode).toBe(1);
      expect(failedSweep.failedTenants).toEqual([
        { tenantId: 'not-a-law-firm', errorCode: 'SIMULATED_TX_FAILURE' },
      ]);

      // Verify reminder stage advancement and audit entries were rolled back completely
      const reminderAfterFailure =
        await getKeyDateRepository().getReminderState(
          ctx,
          createdKd.id,
          'P-000001',
        );
      expect(reminderAfterFailure?.currentStageDaysBefore).toBe(90);

      const auditsAfterFailure =
        await getAuditRepository().listAuditEntriesForRecord(
          ctx,
          'key_date',
          createdKd.id,
        );
      expect(
        auditsAfterFailure.filter(
          (a) => a.byId === 'system:key-date-reminders',
        ),
      ).toHaveLength(0);

      // Verify a status = 'failed' row was recorded in job_runs
      const runsAfterFailure = await jobRunRepo.listJobRuns(ctx, {
        jobKey: 'key-date-reminders',
        localDate: '2027-09-15',
      });
      expect(runsAfterFailure).toHaveLength(1);
      expect(runsAfterFailure[0]!.status).toBe('failed');
      expect(runsAfterFailure[0]!.errorCode).toBe('SIMULATED_TX_FAILURE');

      // 2. Next hourly tick at 03:05 BST on 2027-09-15 (02:05 UTC) retries and succeeds
      const retrySweep = await withFakeClock(
        '2027-09-15T02:05:00.000Z',
        async () =>
          runScheduledKeyDateRemindersJobSweep({
            registry,
          }),
      );
      expect(retrySweep.exitCode).toBe(0);
      expect(retrySweep.succeededTenants).toEqual(['not-a-law-firm']);

      const reminderAfterRetry = await getKeyDateRepository().getReminderState(
        ctx,
        createdKd.id,
        'P-000001',
      );
      expect(reminderAfterRetry?.currentStageDaysBefore).toBe(0);

      const tasksAfterRetry =
        await getTaskWorkflowRepository().listAllTasksUnfiltered<Task>(ctx);
      expect(
        tasksAfterRetry.filter(
          (t) => t.idempotencyKey === expectedIdempotencyKey,
        ),
      ).toHaveLength(1);

      const auditsAfterRetry =
        await getAuditRepository().listAuditEntriesForRecord(
          ctx,
          'key_date',
          createdKd.id,
        );
      expect(
        auditsAfterRetry.filter((a) => a.byId === 'system:key-date-reminders'),
      ).toHaveLength(1);

      const runsAfterRetry = await jobRunRepo.listJobRuns(ctx, {
        jobKey: 'key-date-reminders',
        localDate: '2027-09-15',
      });
      expect(runsAfterRetry).toHaveLength(2);
      expect(runsAfterRetry.map((r) => r.status).sort()).toEqual([
        'failed',
        'succeeded',
      ]);
    });
  });

  describe('3. Usage retention purge job, CLI runner, timeouts, and zero-PII telemetry', () => {
    it('purges usage events older than documentGeneration.usage.retentionMonths and writes an audit entry and job_runs row in one transaction', async () => {
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const docRepo = getDocumentRepository();
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      const rawBaseCfg = getActiveTenantRawBaseConfig();
      const baseDocGen = (rawBaseCfg.documentGeneration ?? {}) as Record<
        string,
        unknown
      >;
      const baseUsage = (baseDocGen.usage ?? {}) as Record<string, unknown>;
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        documentGeneration: {
          ...baseDocGen,
          usage: {
            ...baseUsage,
            retentionMonths: 12,
          },
        },
      });

      await docRepo.putUsageEvent(ctx, {
        id: 'UE-S019-EXPIRED-18M',
        tenantId: ctx.tenantId,
        templateId: 'TPL-S019-1',
        templateVersionId: 'TPLV-S019-1',
        versionNumber: 1,
        eventType: 'generated',
        occurredAt: '2024-10-01T10:00:00.000Z',
        actorUserId: 'P-000001',
        actorRoleKey: 'partner',
        sourceEntityType: 'matter',
        outputFormat: 'docx',
        missingFieldKeys: [],
        durationMs: 20,
        correlationId: 'corr-ue-18m',
      });
      await docRepo.putUsageEvent(ctx, {
        id: 'UE-S019-RECENT-2M',
        tenantId: ctx.tenantId,
        templateId: 'TPL-S019-1',
        templateVersionId: 'TPLV-S019-1',
        versionNumber: 1,
        eventType: 'generated',
        occurredAt: '2026-04-15T10:00:00.000Z',
        actorUserId: 'P-000001',
        actorRoleKey: 'partner',
        sourceEntityType: 'matter',
        outputFormat: 'docx',
        missingFieldKeys: [],
        durationMs: 18,
        correlationId: 'corr-ue-2m',
      });

      const outcome = await withFakeClock(
        '2026-06-20T01:10:00.000Z', // 02:10 BST on 2026-06-20
        async () =>
          executeUsageRetentionPurgeForTenant(ctx, {
            triggerSource: 'scheduled',
            triggeredById: 'system:usage-retention-purge',
            timeZone: 'Europe/London',
          }),
      );
      expect(outcome.outcome).toBe('executed');
      if (outcome.outcome === 'executed') {
        expect(outcome.result.retentionMonths).toBe(12);
        expect(outcome.result.purgedEventsCount).toBeGreaterThanOrEqual(1);
        expect(outcome.jobRun.triggeredById).toBe(
          'system:usage-retention-purge',
        );
      }

      const remainingEvents = await docRepo.listUsageEvents(ctx);
      expect(remainingEvents.some((e) => e.id === 'UE-S019-EXPIRED-18M')).toBe(
        false,
      );
      expect(remainingEvents.some((e) => e.id === 'UE-S019-RECENT-2M')).toBe(
        true,
      );

      const purgeAudits = await getAuditRepository().listAuditEntriesForRecord(
        ctx,
        'matter',
        'FIRM-DOCGEN-USAGE-RETENTION',
      );
      expect(
        purgeAudits.some((a) => a.byId === 'system:usage-retention-purge'),
      ).toBe(true);
    });

    it('enforces per-tenant timeout (JOB_TENANT_TIMEOUT), emits PII-free telemetry, and exposes all three CLI jobs in executeCliJobRunner', async () => {
      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });

      const recorder = getPlatformTelemetryRecorder();
      recorder.clearForTesting();

      await expect(
        guardedJob(
          'key-date-reminders',
          entry,
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            return 'late';
          },
          {
            registry,
            timeoutMs: 25,
          },
        ),
      ).rejects.toMatchObject({
        code: 'JOB_TENANT_TIMEOUT',
      });

      const entries = recorder.getRecentEntries({
        tenantId: 'not-a-law-firm',
      });
      const failedEvent = entries.find(
        (e) => e.eventName === 'job.tenant.failed',
      );
      expect(failedEvent).toBeDefined();
      expect(failedEvent!.properties).toMatchObject({
        jobKey: 'key-date-reminders',
        errorCode: 'JOB_TENANT_TIMEOUT',
      });

      // Verify CLI runner --list and unknown job handling
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const listExit = await executeCliJobRunner(
        ['node', 'dist/jobs/run-job.mjs', '--list'],
        {
          stdout: (line) => stdoutLines.push(line),
          stderr: (line) => stderrLines.push(line),
        },
      );
      expect(listExit).toBe(0);
      const parsedList = JSON.parse(stdoutLines[0]!);
      expect(parsedList.jobs.map((j: { name: string }) => j.name)).toEqual([
        'provision',
        'migrate',
        'seed-demo',
        'key-date-reminders',
        'usage-retention-purge',
        'enquiry-retention-anonymise',
        'register-reminders',
        'task-reminders',
        'outbox-drain',
        'notification-digests',
        'quote-expiry',
        'communication-chases',
      ]);

      const unknownExit = await executeCliJobRunner(
        ['node', 'dist/jobs/run-job.mjs', 'non-existent-job'],
        {
          stdout: (line) => stdoutLines.push(line),
          stderr: (line) => stderrLines.push(line),
        },
      );
      expect(unknownExit).toBe(1);

      // R481: Verify CLI runner rejects --now and any extra flags with JOB_RUNNER_USAGE_ERROR and exit code 1
      for (const badArgs of [
        ['node', 'dist/jobs/run-job.mjs', 'key-date-reminders', '--now', '2099-01-01T00:00:00.000Z'],
        ['node', 'dist/jobs/run-job.mjs', 'usage-retention-purge', '--now', '2099-01-01T00:00:00.000Z'],
        ['node', 'dist/jobs/run-job.mjs', 'migrate', '--unknown-flag'],
      ]) {
        const flagStderr: string[] = [];
        const flagExit = await executeCliJobRunner(badArgs, {
          stdout: (line) => stdoutLines.push(line),
          stderr: (line) => flagStderr.push(line),
        });
        expect(flagExit).toBe(1);
        expect(flagStderr.join('')).toMatch(/JOB_RUNNER_USAGE_ERROR/);
      }
    });

    it('synchronises two isolated module graphs (vi.resetModules()) via PostgreSQL pg_try_advisory_xact_lock and job_runs with zero in-process lock state (Lesson 1 & Lesson 2)', async () => {
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(ctx);

      const modA = await import('../../src/server/services');
      const supportA = await import(
        '../../src/server/testSupport/auditTestSupport'
      );
      vi.resetModules();
      const modB = await import('../../src/server/services');
      expect(modA.executeKeyDateRemindersForTenant).not.toBe(
        modB.executeKeyDateRemindersForTenant,
      );

      let releaseHoldA!: () => void;
      const holdPromiseA = new Promise<void>((resolve) => {
        releaseHoldA = resolve;
      });
      let enteredWorkA!: () => void;
      const enteredPromiseA = new Promise<void>((resolve) => {
        enteredWorkA = resolve;
      });

      const tickNowIso = '2026-08-12T01:15:00.000Z'; // 02:15 BST on 2026-08-12

      await withFakeClock(tickNowIso, async () => {
        supportA.setJobRunBeforeCommitHookForTesting(async () => {
          enteredWorkA();
          await holdPromiseA;
        });
        try {
          // Start Worker A in module graph A and hold inside the transaction while holding pg_try_advisory_xact_lock
          const runAPromise = modA.executeKeyDateRemindersForTenant(ctx, {
            triggerSource: 'scheduled',
            triggeredById: 'system:key-date-reminders',
            timeZone: 'Europe/London',
          });

          await enteredPromiseA;

          // While Worker A holds the transaction advisory lock in PostgreSQL, Worker B (isolated module graph B) attempts the same tenant job
          const outcomeBWhileRunning =
            await modB.executeKeyDateRemindersForTenant(ctx, {
              triggerSource: 'scheduled',
              triggeredById: 'system:key-date-reminders',
              timeZone: 'Europe/London',
            });
          expect(outcomeBWhileRunning.outcome).toBe('already_running');

          // Release Worker A so its transaction commits the succeeded row in job_runs
          releaseHoldA();
          const outcomeA = await runAPromise;
          expect(outcomeA.outcome).toBe('executed');

          // Now Worker B runs again after Worker A committed; it sees the succeeded row in job_runs and returns already_succeeded_today
          const outcomeBAfterCommit =
            await modB.executeKeyDateRemindersForTenant(ctx, {
              triggerSource: 'scheduled',
              triggeredById: 'system:key-date-reminders',
              timeZone: 'Europe/London',
            });
          expect(outcomeBAfterCommit.outcome).toBe('already_succeeded_today');
        } finally {
          supportA.setJobRunBeforeCommitHookForTesting(null);
        }
      });

      const runs = await jobRunRepo.listJobRuns(ctx, {
        jobKey: 'key-date-reminders',
        localDate: '2026-08-12',
      });
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe('succeeded');
    });

    it('skips key dates marked not-applicable on both staff matters and ordinary matters during scheduled and non-access manual runs while processing active ordinary key dates (R483)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const adminCtx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const jobRunRepo = getJobRunRepository();
      await jobRunRepo.clearTenantJobRuns(adminCtx);

      const people = await getPartyRepository().listAllPeople<Person>(adminCtx);
      const matters =
        await getMatterRepository().listAllMattersUnfiltered<Matter>(adminCtx);
      const baseMatter = matters.find((m) => !m.isStaffMatter)!;
      const staffEmployeeClient = people.find(
        (p) =>
          p.isEmployee &&
          p.id !== 'P-000001' &&
          p.id !== 'P-000002' &&
          p.id !== 'P-000003',
      )!;

      // Grant P-000003 keydate:configure so P-000003 can trigger the manual scheduler without being on the staff matter's restrictedAccessUserIds
      const grantRes = await runAsTestActor(
        'P-000001',
        async () =>
          updatePersonPermissionOverrides(
            'P-000003',
            {
              grant: ['keydate:configure'],
              revoke: [],
              reason: 'Grant keydate:configure for R483 manual scheduler test',
            },
            'P-000001',
            { mfaVerified: true },
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      expect(grantRes.ok).toBe(true);

      // 1. Create a restricted staff matter accessible only to P-000001 and P-000002 (NOT P-000003 and NOT system:key-date-reminders)
      const { id: _omittedId, ...rawMatterTemplate } = baseMatter;
      void _omittedId;
      const matterTemplate = {
        ...rawMatterTemplate,
        engagementLetterStatus: 'Sent' as const,
        engagementLetterSignedAt: null,
        conflictCheckRecord: rawMatterTemplate.conflictCheckRecord ?? {
          status: 'Cleared' as const,
          outcomeLabel: 'Cleared by fee earner' as const,
          declarationConfirmed: true,
          reviewerMessage: '',
          lastRunAtDisplay: '19 Nov 2026',
          lastRunById: 'P-000001',
          lastRunByName: 'Rhian Morgan',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: 'P-000001',
          submittedByName: 'Rhian Morgan',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };
      const staffMatterSave = await runAsTestActor(
        'P-000001',
        async () =>
          saveMatterRecord(
            {
              ...matterTemplate,
              title: 'R483 Confidential Staff Matter',
              clientId: staffEmployeeClient.id,
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000002',
              leadFeeEarnerId: 'P-000001',
              teamMemberIds: ['P-000001', 'P-000002'],
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: 'P-000001',
                lastRunByName: 'Rhian Morgan',
                submittedAtDisplay: '19 Nov 2026',
                submittedById: 'P-000001',
                submittedByName: 'Rhian Morgan',
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            { byId: 'P-000001', saveMode: 'submit_cleared' },
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      const staffMatter = staffMatterSave.matter!;
      expect(staffMatter.isStaffMatter).toBe(true);
      expect(staffMatter.restrictedAccessUserIds).not.toContain('P-000003');
      expect(staffMatter.restrictedAccessUserIds).not.toContain(
        'system:key-date-reminders',
      );

      const kdConfig = await getKeyDatesConfig({
        ctx: adminCtx,
        userId: 'P-000001',
      });
      const manualTypes = (kdConfig.keyDateTypes ?? []).filter(
        (t) => t.allowManualEntry !== false,
      );
      const naKeyDateType = manualTypes[0]!;
      const activeKeyDateType = manualTypes[1] ?? manualTypes[0]!;
      const secondOrdinaryMatter =
        matters.find((m) => !m.isStaffMatter && m.id !== baseMatter.id) ??
        baseMatter;

      // Helper to create and verify a confirmed key date due on 2027-10-10
      const createAndConfirmKeyDate = async (
        matterId: string,
        keyDateTypeId: string,
        title: string,
      ) => {
        const kd = await runAsTestActor(
          'P-000001',
          async () => {
            const created = await createOrProposeKeyDateRecord(
              {
                matterId,
                keyDateTypeId,
                title,
                dueDate: '2027-10-10',
                intent: 'propose',
              },
              'P-000001',
            );
            expect(created.ok).toBe(true);
            return created.keyDate!;
          },
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        );
        if (kd.status === 'awaiting_verification') {
          await runAsTestActor(
            'P-000002',
            async () => {
              const verified = await verifyProposedKeyDateRecord(
                kd.id,
                'P-000002',
              );
              expect(verified.ok).toBe(true);
            },
            { roles: ['admin', 'partner'], mfaVerified: true },
          );
        }
        return kd;
      };

      // Set up:
      // (a) Staff matter key date marked not-applicable
      const kdStaffNa = await createAndConfirmKeyDate(
        staffMatter.id,
        naKeyDateType.id,
        'R483 Staff Matter Not-Applicable Key Date',
      );
      const staffNaRes = await runAsTestActor(
        'P-000001',
        async () =>
          recordKeyDateNotApplicableRecord(
            {
              matterId: staffMatter.id,
              keyDateTypeId: naKeyDateType.id,
              reason: 'Staff matter key date type is not applicable (R483)',
            },
            'P-000001',
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      expect(staffNaRes.ok).toBe(true);

      // (b) Ordinary matter key date marked not-applicable (control 1)
      const kdOrdinaryNa = await createAndConfirmKeyDate(
        baseMatter.id,
        naKeyDateType.id,
        'R483 Ordinary Matter Not-Applicable Key Date',
      );
      const ordNaRes = await runAsTestActor(
        'P-000001',
        async () =>
          recordKeyDateNotApplicableRecord(
            {
              matterId: baseMatter.id,
              keyDateTypeId: naKeyDateType.id,
              reason: 'Ordinary matter key date type is not applicable (R483)',
            },
            'P-000001',
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      expect(ordNaRes.ok).toBe(true);

      // (c) Ordinary matter active key date NOT marked not-applicable (positive control 2)
      const kdOrdinaryActive = await createAndConfirmKeyDate(
        secondOrdinaryMatter.id,
        activeKeyDateType.id,
        'R483 Ordinary Matter Active Control Key Date',
      );

      // Run 1: Manual run by P-000003 (outside staffMatter.restrictedAccessUserIds) on 2027-10-10
      const manualCtxP3 = testTenantCtx('P-000003', {
        roles: ['partner'],
        mfaVerified: true,
      });
      const manualResP3 = await withFakeClock(
        '2027-10-10T00:30:00.000Z',
        async () =>
          runAsTestActor(
            'P-000003',
            async () =>
              runKeyDateReminderSchedulerRecord({
                tenantCtx: manualCtxP3,
                byId: 'P-000003',
                mfaVerified: true,
              }),
            { roles: ['partner'], mfaVerified: true },
          ),
      );
      expect(manualResP3.ok).toBe(true);
      expect(manualResP3.jobStatus).toBe('succeeded');

      // Run 2: Scheduled job on 2027-10-11 at 02:10 BST (01:10 UTC) as system:key-date-reminders
      const entry = makeTestRegistryEntry();
      const registry = validateTenantRegistry({
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [entry],
      });
      const scheduledRes = await withFakeClock(
        '2027-10-11T01:10:00.000Z',
        async () =>
          runScheduledKeyDateRemindersJobSweep({
            registry,
          }),
      );
      expect(scheduledRes.exitCode).toBe(0);
      expect(scheduledRes.succeededTenants).toEqual(['not-a-law-firm']);

      // Verify neither manual (P-000003) nor scheduled (system:key-date-reminders) created any reminder state, task, notification, or escalation for kdStaffNa or kdOrdinaryNa
      const allReminderStates =
        await getKeyDateRepository().listAllReminderStatesUnfilteredForScheduler(
          adminCtx,
        );
      expect(
        allReminderStates.find((rs) => rs.keyDateId === kdStaffNa.id),
      ).toBeUndefined();
      expect(
        allReminderStates.find((rs) => rs.keyDateId === kdOrdinaryNa.id),
      ).toBeUndefined();

      const staffNaTaskKey = buildKeyDateReminderIdempotencyKey(
        kdStaffNa.id,
        adminCtx.tenantId,
      );
      const ordNaTaskKey = buildKeyDateReminderIdempotencyKey(
        kdOrdinaryNa.id,
        adminCtx.tenantId,
      );
      const ordActiveTaskKey = buildKeyDateReminderIdempotencyKey(
        kdOrdinaryActive.id,
        adminCtx.tenantId,
      );

      const allTasks =
        await getTaskWorkflowRepository().listAllTasksUnfiltered<Task>(
          adminCtx,
        );
      expect(
        allTasks.filter((t) => t.idempotencyKey === staffNaTaskKey),
      ).toHaveLength(0);
      expect(
        allTasks.filter((t) => t.idempotencyKey === ordNaTaskKey),
      ).toHaveLength(0);

      const allNotifications =
        await getTaskWorkflowRepository().listAllNotificationsUnfiltered<NotificationItem>(
          adminCtx,
        );
      expect(
        allNotifications.filter((n) => n.title.includes(kdStaffNa.title)),
      ).toHaveLength(0);
      expect(
        allNotifications.filter((n) => n.title.includes(kdOrdinaryNa.title)),
      ).toHaveLength(0);

      // Positive control: kdOrdinaryActive has both its reminder state (at overdue stage -1 on 2027-10-11) and its single reminder task
      const activeReminderState = allReminderStates.find(
        (rs) => rs.keyDateId === kdOrdinaryActive.id,
      );
      expect(activeReminderState).toBeDefined();
      expect(activeReminderState!.currentStageDaysBefore).toBe(-1);
      expect(
        allTasks.filter((t) => t.idempotencyKey === ordActiveTaskKey),
      ).toHaveLength(1);
    });

    it('enforces server-only clocks in src/app/actions.ts and forbids onAfterWorkBeforeCommit in production code (R480, R482)', async () => {
      const repoRoot = path.resolve(__dirname, '../..');
      const actionsPath = path.join(repoRoot, 'src/app/actions.ts');
      const sourceText = fs.readFileSync(actionsPath, 'utf8');
      const sourceFile = ts.createSourceFile(
        actionsPath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
      );

      const forbiddenClockNames = new Set([
        'now',
        'nowIso',
        'todayIso',
        'timeZone',
      ]);
      const violations: string[] = [];

      const inspectTypeNode = (fnName: string, node: ts.TypeNode | undefined) => {
        if (!node) return;
        if (ts.isTypeLiteralNode(node)) {
          for (const member of node.members) {
            if (ts.isPropertySignature(member) && member.name) {
              const memberName = member.name.getText(sourceFile);
              if (forbiddenClockNames.has(memberName)) {
                violations.push(`${fnName} parameter field "${memberName}"`);
              }
            }
          }
        } else if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
          for (const sub of node.types) {
            inspectTypeNode(fnName, sub);
          }
        }
      };

      for (const stmt of sourceFile.statements) {
        if (
          ts.isFunctionDeclaration(stmt) &&
          stmt.name &&
          stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        ) {
          const fnName = stmt.name.text;
          for (const param of stmt.parameters) {
            const paramName = param.name.getText(sourceFile);
            if (forbiddenClockNames.has(paramName)) {
              violations.push(`${fnName} parameter "${paramName}"`);
            }
            inspectTypeNode(fnName, param.type);
          }
        }
      }
      expect(violations).toEqual([]);

      // Verify extra caller-supplied arguments to runKeyDateReminderSchedulerAction are ignored
      const ctx = testTenantCtx('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      await getJobRunRepository().clearTenantJobRuns(ctx);
      setTestActorSession('P-000001', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      try {
        const res = await withFakeClock('2026-11-14T10:00:00.000Z', async () =>
          runAsTestActor(
            'P-000001',
            async () =>
              (
                runKeyDateReminderSchedulerAction as unknown as (
                  ...args: unknown[]
                ) => Promise<{ jobRun?: { localDate: string } }>
              )({
                nowIso: '2099-01-01T00:00:00.000Z',
                timeZone: 'Pacific/Kiritimati',
              }),
            { roles: ['admin', 'managing_partner'], mfaVerified: true },
          ),
        );
        expect(res.jobRun?.localDate).toBe('2026-11-14');
      } finally {
        setTestActorSession(null);
      }

      // R482: Verify onAfterWorkBeforeCommit does not appear anywhere in production code (src/, core/src/, scripts/) outside src/server/testSupport/
      const prodDirs = [
        path.join(repoRoot, 'src'),
        path.join(repoRoot, 'core/src'),
        path.join(repoRoot, 'scripts'),
      ];
      const testSupportDir = path.join(repoRoot, 'src/server/testSupport');
      const hookHits: string[] = [];

      const walkDir = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (full.startsWith(testSupportDir)) continue;
          if (entry.isDirectory()) {
            if (entry.name === '__tests__') continue;
            walkDir(full);
          } else if (
            entry.isFile() &&
            /\.(ts|tsx|mjs|js)$/.test(entry.name) &&
            !entry.name.endsWith('.test.ts')
          ) {
            const content = fs.readFileSync(full, 'utf8');
            if (content.includes('onAfterWorkBeforeCommit')) {
              hookHits.push(path.relative(repoRoot, full));
            }
          }
        }
      };
      for (const dir of prodDirs) {
        walkDir(dir);
      }
      expect(hookHits).toEqual([]);
    });

    it('R535: does not leak actor tokenRoles (admin matter:restricted:access) onto other responsible persons or manual reminder recipients on a staff matter', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const setupCtx = testTenantCtx('P-000004', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      await getJobRunRepository().clearTenantJobRuns(setupCtx);

      const people = await getPartyRepository().listAllPeople<Person>(setupCtx);
      const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(setupCtx);
      const staffClient = people.find(
        (p) => p.isEmployee && !['P-000001', 'P-000002', 'P-000004', 'P-000010'].includes(p.id),
      )!;
      const baseMatter = matters.find((m) => !m.isStaffMatter)!;
      const {
        id: _omitId,
        engagementLetterStatus: _omitEls,
        engagementLetterSignedAt: _omitElsa,
        ...matterTemplate
      } = baseMatter;
      void _omitId;
      void _omitEls;
      void _omitElsa;

      // Save staff matter restricted ONLY to P-000001, P-000004 (acting admin), and P-000010 (explicitly excluding P-000002)
      const staffMatterSave = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...matterTemplate,
              title: 'R535 Confidential Staff Matter',
              clientId: staffClient.id,
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000010',
              teamMemberIds: ['P-000001', 'P-000004', 'P-000010'],
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: 'P-000001',
                lastRunByName: 'Rhian Morgan',
                submittedAtDisplay: '19 Nov 2026',
                submittedById: 'P-000001',
                submittedByName: 'Rhian Morgan',
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            { byId: 'P-000001', saveMode: 'submit_cleared' },
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      const staffMatter = staffMatterSave.matter!;
      expect(staffMatter.isStaffMatter).toBe(true);
      await getMatterRepository().putMatter(
        setupCtx,
        {
          ...staffMatter,
          isStaffMatter: true,
          restrictedAccessUserIds: ['P-000001', 'P-000004', 'P-000010'],
        },
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-000001', 'P-000004', 'P-000010'],
        },
      );

      // P-000002 has fee_earner (no matter:restricted:access). Ensure P-000004 acts with admin tokenRoles (holding matter:restricted:access).
      // 1. Admin assigning unpermitted P-000002 on staff matter key date create MUST be refused
      await runAsTestActor(
        'P-000004',
        async () => {
          const createDenied = await createOrProposeKeyDateRecord(
            {
              matterId: staffMatter.id,
              keyDateTypeId: 'limitation',
              title: 'R535 Staff Key Date Blocked Assignee',
              dueDate: '2027-10-15',
              intent: 'propose',
              responsiblePersonIds: ['P-000002'],
            },
            'P-000004',
          );
          expect(createDenied.ok).toBe(false);
          expect(createDenied.error).toMatch(/does not have access to restricted matter/i);

          // Permitted responsible person succeeds, then reassigning to unpermitted P-000002 MUST also be refused
          const createOk = await createOrProposeKeyDateRecord(
            {
              matterId: staffMatter.id,
              keyDateTypeId: 'limitation',
              title: 'R535 Staff Key Date Permitted Assignee',
              dueDate: '2027-11-20',
              intent: 'propose',
              responsiblePersonIds: ['P-000010'],
            },
            'P-000004',
          );
          expect(createOk.ok).toBe(true);
          const reassignDenied = await reassignKeyDateTeamRecord(
            createOk.keyDate!.id,
            {
              teamId: createOk.keyDate!.teamId,
              responsiblePersonIds: ['P-000002'],
            },
            'P-000004',
          );
          expect(reassignDenied.ok).toBe(false);
          expect(reassignDenied.error).toMatch(/does not have access to restricted matter/i);
        },
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );

      // 2. Manual reminder run by admin with due staff-matter key date listing BOTH unpermitted P-000002 and permitted P-000010:
      //    P-000002 must receive ZERO tasks and ZERO notifications, while permitted P-000010 receives the reminder.
      const dueStaffKd: KeyDate = {
        id: 'KD-R535-MANUAL-DUE',
        matterId: staffMatter.id,
        keyDateTypeId: 'limitation',
        category: 'limitation',
        title: 'R535 Manual Reminder Staff Secret',
        dueDate: '2027-10-15',
        isCritical: true,
        status: 'confirmed',
        source: 'manual',
        teamId: 'TM-000001',
        responsiblePersonIds: ['P-000002', 'P-000010'],
        verification: { required: false },
        createdById: 'P-000001',
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedById: 'P-000001',
        updatedAt: '2027-01-01T00:00:00.000Z',
        version: 1,
      };
      await getKeyDateRepository().putKeyDate(setupCtx, dueStaffKd, {
        expectedVersion: null,
      });

      const adminRunCtx = testTenantCtx('P-000004', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      const manualRes = await withFakeClock('2027-10-15T10:00:00.000Z', async () =>
        runAsTestActor(
          'P-000004',
          async () =>
            runKeyDateReminderSchedulerRecord({
              tenantCtx: adminRunCtx,
              byId: 'P-000004',
              mfaVerified: true,
            }),
          { roles: ['admin', 'managing_partner'], mfaVerified: true },
        ),
      );
      expect(manualRes.ok).toBe(true);

      const expectedReminderKey = buildKeyDateReminderIdempotencyKey(
        dueStaffKd.id,
        setupCtx.tenantId,
      );
      const allTasksAfter = await getTaskWorkflowRepository().listAllTasksUnfiltered<Task>(setupCtx);
      const reminderTask = allTasksAfter.find((t) => t.idempotencyKey === expectedReminderKey);
      expect(reminderTask).toBeDefined();
      expect(reminderTask?.assignedPersonId).toBe('P-000010');
      expect(reminderTask?.assignedPersonIds ?? []).not.toContain('P-000002');
      expect(reminderTask?.assignedPersonIds ?? []).toContain('P-000010');

      const allNotifsAfter =
        await getTaskWorkflowRepository().listAllNotificationsUnfiltered<NotificationItem>(setupCtx);
      const p2SecretNotifs = allNotifsAfter.filter(
        (n) =>
          n.recipientId === 'P-000002' &&
          (n.title.includes(dueStaffKd.title) || n.recordId === dueStaffKd.id || n.recordId === reminderTask?.id),
      );
      expect(p2SecretNotifs).toHaveLength(0);

      const p10PositiveNotifs = allNotifsAfter.filter(
        (n) =>
          n.recipientId === 'P-000010' &&
          (n.title.includes(dueStaffKd.title) || n.recordId === dueStaffKd.id || n.recordId === reminderTask?.id),
      );
      expect(p10PositiveNotifs.length).toBeGreaterThanOrEqual(1);
    });

    it('R522 & R550: guardedJob fails closed with the specific registry-load error when loadActiveTenantRegistry fails instead of fabricating a fallback', async () => {
      const missingRegistryPath = path.join(
        os.tmpdir(),
        `missing-registry-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
      );
      vi.stubEnv('PLATFORM_TENANT_REGISTRY_PATH', missingRegistryPath);
      try {
        await expect(
          guardedJob('usage-retention-purge', 'not-a-law-firm', async () => 'ran'),
        ).rejects.toThrow(/ENOENT/);
        vi.stubEnv('PLATFORM_TENANT_REGISTRY_JSON', '{invalid-json');
        await expect(
          guardedJob('usage-retention-purge', 'not-a-law-firm', async () => 'ran'),
        ).rejects.toThrow(/TENANT_REGISTRY_ERROR/);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('S1-09a (ADR 0044) Cases A-D & #35: key-date reminder recipients honor active barriers over named roles, matter:restricted:access, B1 allow + B2 deny, and pure HR staff matters, and barrier create/update deletes synced Outlook events', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const setupCtx = testTenantCtx('P-000038', {
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      });
      await getJobRunRepository().clearTenantJobRuns(setupCtx);
      const matterRepo = getMatterRepository();
      const kdRepo = getKeyDateRepository();
      const twRepo = getTaskWorkflowRepository();
      const barrierRepo = new TenantInformationBarrierRepository();

      try {
        const matters = await matterRepo.listAllMattersUnfiltered<Matter>(setupCtx);
        const baseMatter = matters.find((m) => !m.isStaffMatter)!;

        const barrierMatterId = 'M-S109A-SCHED-B1';
        const staffMatterId = 'M-S109A-SCHED-S1';
        const calMatter1Id = 'M-S109A-SCHED-CAL1';
        const calMatter2Id = 'M-S109A-SCHED-CAL2';

        await matterRepo.putMatter(
          setupCtx,
          {
            ...baseMatter,
            id: barrierMatterId,
            matterNumber: 'NLF-S109A-SC-B1',
            title: 'S1-09a Scheduler Barrier Matter',
            isStaffMatter: false,
            hasEthicalWall: false,
            responsiblePartnerId: 'P-000002',
            supervisingPartnerId: 'P-000002',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000002'],
            restrictedAccessUserIds: [],
          },
          { expectedRowVersion: null },
        );
        await matterRepo.putMatter(
          setupCtx,
          {
            ...baseMatter,
            id: staffMatterId,
            matterNumber: 'NLF-S109A-SC-S1',
            title: 'S1-09a Scheduler Staff Matter',
            isStaffMatter: true,
            hasEthicalWall: false,
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
            restrictedAccessUserIds: ['P-000001'],
          },
          { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
        );
        for (const [mId, num] of [
          [calMatter1Id, 'NLF-S109A-SC-C1'],
          [calMatter2Id, 'NLF-S109A-SC-C2'],
        ] as const) {
          await matterRepo.putMatter(
            setupCtx,
            {
              ...baseMatter,
              id: mId,
              matterNumber: num,
              title: `S1-09a Calendar Sync Matter ${mId}`,
              isStaffMatter: false,
              hasEthicalWall: false,
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000001',
              teamMemberIds: ['P-000001'],
              restrictedAccessUserIds: [],
            },
            { expectedRowVersion: null },
          );
        }

        // Overlapping barriers on barrierMatterId: B1 allow P-000001 + P-000002; B2 deny P-000002
        await barrierRepo.withTenantTransaction(setupCtx, async (tx) => {
          await barrierRepo.createBarrierInTx(tx, setupCtx, {
            name: 'S1-09a Scheduler Allow B1',
            reason: 'Cases A-C allow P-000001 and P-000002',
            sourceKind: 'manual',
            createdByPersonId: 'P-000038',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: barrierMatterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
            ],
          });
          await barrierRepo.createBarrierInTx(tx, setupCtx, {
            name: 'S1-09a Scheduler Deny B2',
            reason: 'Case C deny P-000002',
            sourceKind: 'manual',
            createdByPersonId: 'P-000038',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: barrierMatterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          });
        });

        const makeDueKd = (
          id: string,
          matterId: string,
          title: string,
          responsiblePersonIds: string[],
        ): KeyDate => ({
          id,
          matterId,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title,
          dueDate: '2027-10-15',
          isCritical: true,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds,
          verification: { required: false },
          createdById: 'P-000001',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2027-01-01T00:00:00.000Z',
          version: 1,
        });

        const notifMatchesKd = (n: NotificationItem, kd: KeyDate) =>
          n.title.includes(kd.title) ||
          n.detail.includes(kd.title) ||
          n.recordId === kd.id;

        const kdBarrier = makeDueKd(
          'KD-S109A-SC-BARRIER',
          barrierMatterId,
          'S1-09a Barriered Reminder Secret',
          ['P-000006', 'P-000003', 'P-000002', 'P-000001'],
        );
        const kdStaffPre = makeDueKd(
          'KD-S109A-SC-STAFF-PRE',
          staffMatterId,
          'S1-09a Staff Pre-Barrier Reminder',
          ['P-000006', 'P-000003', 'P-000001'],
        );
        const p1Ctx = testTenantCtx('P-000001', {
          roles: ['admin', 'managing_partner'],
          mfaVerified: true,
        });
        await kdRepo.putKeyDate(p1Ctx, kdBarrier, { expectedVersion: null });
        await kdRepo.putKeyDate(p1Ctx, kdStaffPre, { expectedVersion: null });

        const registry = validateTenantRegistry({
          schemaVersion: '1.0.0',
          environment: 'test',
          hostingMode: 'multi_tenant',
          tenants: [makeTestRegistryEntry()],
        });

        // Unlisted admin/managing_partner P-000038 manual trigger skips barriered/staff matters they cannot access
        const unlistedManualRes = await withFakeClock('2027-10-15T10:00:00.000Z', async () =>
          runAsTestActor(
            'P-000038',
            () =>
              runKeyDateReminderSchedulerRecord({
                tenantCtx: setupCtx,
                byId: 'P-000038',
                mfaVerified: true,
              }),
            { roles: ['admin', 'managing_partner'], mfaVerified: true },
          ),
        );
        expect(unlistedManualRes.ok).toBe(true);
        const tasksAfterUnlistedManual = await twRepo.listAllTasksUnfiltered<Task>(setupCtx);
        expect(
          tasksAfterUnlistedManual.some(
            (t) =>
              t.idempotencyKey ===
                buildKeyDateReminderIdempotencyKey(kdBarrier.id, setupCtx.tenantId) ||
              t.idempotencyKey ===
                buildKeyDateReminderIdempotencyKey(kdStaffPre.id, setupCtx.tenantId),
          ),
        ).toBe(false);

        await getJobRunRepository().clearTenantJobRuns(setupCtx);
        const runScheduledReminders = () =>
          withFakeClock('2027-10-15T01:10:00.000Z', async () =>
            runScheduledKeyDateRemindersJobSweep({ registry }),
          );

        const schedPre = await runScheduledReminders();
        expect(schedPre.exitCode).toBe(0);
        expect(schedPre.succeededTenants).toEqual(['not-a-law-firm']);

        const allTasksPre = await twRepo.listAllTasksUnfiltered<Task>(setupCtx);
        const allNotifsPre = await twRepo.listAllNotificationsUnfiltered<NotificationItem>(setupCtx);

        // Barriered matter reminder: ONLY P-000001 gets task + notification; P-000006 (A), P-000003 (B), P-000002 (C) get zero
        const barrierTaskPre = allTasksPre.find(
          (t) => t.idempotencyKey === buildKeyDateReminderIdempotencyKey(kdBarrier.id, setupCtx.tenantId),
        );
        expect(barrierTaskPre).toBeDefined();
        expect(barrierTaskPre?.assignedPersonIds ?? []).toEqual(['P-000001']);
        for (const blockedPid of ['P-000006', 'P-000003', 'P-000002']) {
          expect(
            allNotifsPre.filter(
              (n) => n.recipientId === blockedPid && notifMatchesKd(n, kdBarrier),
            ),
          ).toHaveLength(0);
        }

        // Case D pre-barrier: pure HR staffMatter includes BOTH P-000001 AND P-000003 (matter:restricted:access), excludes P-000006
        const staffTaskPre = allTasksPre.find(
          (t) => t.idempotencyKey === buildKeyDateReminderIdempotencyKey(kdStaffPre.id, setupCtx.tenantId),
        );
        expect(staffTaskPre).toBeDefined();
        expect((staffTaskPre?.assignedPersonIds ?? []).slice().sort()).toEqual(['P-000001', 'P-000003']);
        expect(
          allNotifsPre.some(
            (n) => n.recipientId === 'P-000003' && notifMatchesKd(n, kdStaffPre),
          ),
        ).toBe(true);
        expect(
          allNotifsPre.some(
            (n) => n.recipientId === 'P-000006' && notifMatchesKd(n, kdStaffPre),
          ),
        ).toBe(false);

        // #35 Outlook Calendar sync external event deletion on barrier creation & update + Case D post-barrier reminder exclusion
        const kdCal1 = makeDueKd('KD-S109A-SC-CAL1', calMatter1Id, 'S1-09a Cal1 Key Date', ['P-000001']);
        const kdCal2 = makeDueKd('KD-S109A-SC-CAL2', calMatter2Id, 'S1-09a Cal2 Key Date', ['P-000001']);
        await kdRepo.putKeyDate(p1Ctx, kdCal1, { expectedVersion: null });
        await kdRepo.putKeyDate(p1Ctx, kdCal2, { expectedVersion: null });
        await kdRepo.putCalendarSync(p1Ctx, {
          keyDateId: kdCal1.id,
          state: 'synced',
          externalEvents: [{ target: 'person:P-000001', eventId: 'evt-s109a-cal1' }],
          attempts: 1,
          lastSyncedAt: '2027-01-02T00:00:00.000Z',
        });
        await kdRepo.putCalendarSync(p1Ctx, {
          keyDateId: kdCal2.id,
          state: 'synced',
          externalEvents: [{ target: 'person:P-000001', eventId: 'evt-s109a-cal2' }],
          attempts: 1,
          lastSyncedAt: '2027-01-02T00:00:00.000Z',
        });

        const deleteCalls: Array<{ target: string; eventId: string }> = [];
        const calendarAdapter = {
          credentialSource: 'managed_identity' as const,
          isConfigured: true,
          upsertEvent: vi.fn(async ({ target }: { target: string }) => ({ eventId: `evt-up-${target}` })),
          deleteEvent: vi.fn(async (input: { target: string; eventId: string }) => {
            deleteCalls.push(input);
          }),
        };

        // Place active barrier B3 on staffMatterId & calMatter1Id via service (with approver P-000049 Rita Risk)
        const createBarrierRes = await runAsTestActor(
          'P-000038',
          () =>
            createInformationBarrierRecord(
              {
                name: 'S1-09a Scheduler Barrier B3 + Cal1',
                reason: 'Case D and #35 Outlook calendar cleanup',
                approvedByPersonId: 'P-000049',
                targets: [
                  { targetType: 'matter', targetId: staffMatterId },
                  { targetType: 'matter', targetId: calMatter1Id },
                ],
                principals: [{ personId: 'P-000001', effect: 'allow' }],
              },
              'P-000038',
              { tenantCtx: setupCtx, calendarAdapter },
            ),
          { roles: ['managing_partner'], mfaVerified: true },
        );
        expect(createBarrierRes.ok).toBe(true);
        if (!createBarrierRes.ok) return;

        expect(deleteCalls).toContainEqual({
          target: 'person:P-000001',
          eventId: 'evt-s109a-cal1',
        });
        const cal1AfterCreate = await kdRepo.getCalendarSync(p1Ctx, kdCal1.id, 'P-000001');
        expect(cal1AfterCreate?.state).toBe('disabled');
        expect(cal1AfterCreate?.externalEvents).toEqual([]);

        // Updating barrier to add calMatter2Id also deletes synced Outlook events on calMatter2Id
        const updateBarrierRes = await runAsTestActor(
          'P-000038',
          () =>
            updateInformationBarrierRecord(
              {
                barrierId: createBarrierRes.barrier.id,
                expectedRowVersion: createBarrierRes.barrier.rowVersion,
                name: createBarrierRes.barrier.name,
                reason: createBarrierRes.barrier.reason,
                approvedByPersonId: 'P-000049',
                targets: [
                  { targetType: 'matter', targetId: staffMatterId },
                  { targetType: 'matter', targetId: calMatter1Id },
                  { targetType: 'matter', targetId: calMatter2Id },
                ],
                principals: [{ personId: 'P-000001', effect: 'allow' }],
              },
              'P-000038',
              { tenantCtx: setupCtx, calendarAdapter },
            ),
          { roles: ['managing_partner'], mfaVerified: true },
        );
        expect(updateBarrierRes.ok).toBe(true);
        expect(deleteCalls).toContainEqual({
          target: 'person:P-000001',
          eventId: 'evt-s109a-cal2',
        });
        const cal2AfterUpdate = await kdRepo.getCalendarSync(p1Ctx, kdCal2.id, 'P-000001');
        expect(cal2AfterUpdate?.state).toBe('disabled');
        expect(cal2AfterUpdate?.externalEvents).toEqual([]);

        // Now place a second due key date on staffMatterId and run reminders -> P-000003 is NOW excluded (Case D post-barrier)!
        const kdStaffPost = makeDueKd(
          'KD-S109A-SC-STAFF-POST',
          staffMatterId,
          'S1-09a Staff Post-Barrier Reminder',
          ['P-000006', 'P-000003', 'P-000001'],
        );
        await kdRepo.putKeyDate(p1Ctx, kdStaffPost, { expectedVersion: null });
        await getJobRunRepository().clearTenantJobRuns(setupCtx);
        const schedPost = await runScheduledReminders();
        expect(schedPost.exitCode).toBe(0);
        expect(schedPost.succeededTenants).toEqual(['not-a-law-firm']);

        const allTasksPost = await twRepo.listAllTasksUnfiltered<Task>(setupCtx);
        const allNotifsPost = await twRepo.listAllNotificationsUnfiltered<NotificationItem>(setupCtx);
        const staffTaskPost = allTasksPost.find(
          (t) => t.idempotencyKey === buildKeyDateReminderIdempotencyKey(kdStaffPost.id, setupCtx.tenantId),
        );
        expect(staffTaskPost).toBeDefined();
        expect(staffTaskPost?.assignedPersonIds ?? []).toEqual(['P-000001']);
        expect(
          allNotifsPost.filter(
            (n) => n.recipientId === 'P-000003' && notifMatchesKd(n, kdStaffPost),
          ),
        ).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        await barrierRepo.clearTenantData(setupCtx).catch(() => undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });
});
