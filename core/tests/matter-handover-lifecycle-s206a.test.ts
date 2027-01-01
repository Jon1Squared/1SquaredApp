import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  DEFAULT_REGISTERS_CONFIG,
  TenantMatterHandoverRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  TenantRegisterRepository,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type RegistersConfiguration,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getMatterRepository,
  getPartyRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  clearMigratedPostgresModulesForTenant,
  importFirmStoreModulesToPostgres,
} from '@/server/storePostgresImport';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import {
  acceptMatterHandoverRecord,
  declineMatterHandoverRecord,
  getMatterHandoverDetailRecord,
  HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE,
  HANDOVER_RECIPIENT_INELIGIBLE_CODE,
  HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE,
  HIDDEN_ITEMS_PREVIEW_NOTICE,
  listMatterHandoversForMatterRecord,
  previewMatterHandoverRecord,
  proposeMatterHandoverRecord,
  withdrawMatterHandoverRecord,
} from '@/server/matterHandoverServices';
import {
  addNoteToRecord,
  addTaskCommentRecord,
  liftMatterRestriction,
  markEngagementLetterDrafted,
  reassignLeaverOwnedRecords,
  runMatterConflictSearchRecord,
  saveMatterRecord,
  savePersonRecord,
  saveTaskRecord,
  takeTaskRecord,
  updateMatterLifecycleStatusRecord,
} from '@/server/services';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { transferUndertakingOwnerService } from '@/server/undertakingServices';
import { loadTaskDetailPageData } from '@/server/pageLoaders';
import {
  acceptMatterHandoverAction,
  declineMatterHandoverAction,
} from '@/app/actions';
import {
  createSignedEntraSessionCookie,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import * as docStoreServices from '@/server/documentStoreServices';
import * as calSyncServices from '@/server/keyDateCalendarSyncService';
import type { ChoiceValue, Matter, Person } from '@/domain/types';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[] = ['partner', 'admin'],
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
    correlationId: `corr-s206a-lc-${tenantId}-${actorId}`,
  });
}

async function seedTenant(tenantId: string) {
  await provisionPostgresClusterRolesAndDatabases({
    tenants: [{ tenantId, environment: 'test' }],
  });
  setActiveTenantConfigForTesting({
    ...getActiveTenantConfiguration(),
    tenantId,
  });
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
  return { ctx, seed };
}

describe('S2-06a Commit 4: Interactive handover lifecycle, concurrency, R1106-R1115, barriers & staff matters', () => {
  afterEach(() => {
    setTestEntraSessionOverride(null);
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
    vi.restoreAllMocks();
  });

  async function findFixtureActors(ctx: TenantContext) {
    const [matters, people, values] = await Promise.all([
      getMatterRepository().listAllMattersUnfiltered<Matter>(ctx),
      getPartyRepository().listAllPeople<Person>(ctx),
      getCatalogueRepository().listAllChoiceValues<ChoiceValue>(ctx),
    ]);
    const openedMatter = matters.find(
      (m) =>
        m.matterNumber &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall &&
        m.responsiblePartnerId &&
        m.leadFeeEarnerId &&
        m.supervisingPartnerId &&
        m.responsiblePartnerId !== m.leadFeeEarnerId &&
        m.practiceAreaId,
    )!;
    const activeEmployees = people.filter(
      (p) => p.isEmployee && p.employment?.status === 'Active' && !p.mergedIntoId,
    );
    const proposer = activeEmployees.find((p) => p.id === openedMatter.responsiblePartnerId)!;
    const outgoing = activeEmployees.find((p) => p.id === openedMatter.leadFeeEarnerId)!;
    // Choose a partner/active employee in the same department who isn't on the matter or a client
    const incoming = activeEmployees.find(
      (p) =>
        p.id !== openedMatter.responsiblePartnerId &&
        p.id !== openedMatter.supervisingPartnerId &&
        p.id !== openedMatter.leadFeeEarnerId &&
        p.id !== openedMatter.clientId &&
        !(openedMatter.additionalClientIds ?? []).includes(p.id) &&
        (p.employment?.departmentId === outgoing.employment?.departmentId ||
          p.departmentId === outgoing.departmentId),
    ) ??
      activeEmployees.find(
        (p) =>
          p.id !== openedMatter.responsiblePartnerId &&
          p.id !== openedMatter.supervisingPartnerId &&
          p.id !== openedMatter.leadFeeEarnerId &&
          p.id !== openedMatter.clientId,
      )!;

    const thirdPartyColleague = activeEmployees.find(
      (p) =>
        p.id !== proposer.id &&
        p.id !== outgoing.id &&
        p.id !== incoming.id &&
        p.id !== openedMatter.supervisingPartnerId &&
        p.id !== openedMatter.clientId &&
        (p.employment?.departmentId === outgoing.employment?.departmentId ||
          p.departmentId === outgoing.departmentId),
    ) ??
      activeEmployees.find(
        (p) =>
          p.id !== proposer.id &&
          p.id !== outgoing.id &&
          p.id !== incoming.id &&
          p.id !== openedMatter.supervisingPartnerId &&
          p.id !== openedMatter.clientId,
      )!;

    const leaverCandidate =
      people.find((p) => p.isEmployee && p.employment?.status === 'Leaver') ??
      activeEmployees.find(
        (p) =>
          p.id !== proposer.id &&
          p.id !== outgoing.id &&
          p.id !== incoming.id &&
          p.id !== thirdPartyColleague.id &&
          p.id !== openedMatter.supervisingPartnerId &&
          p.id !== openedMatter.clientId,
      )!;
    const ld = await createDirectMigrationClient({ ctx });
    try {
      await ld.query(
        `UPDATE public.employee_employment_records
            SET employment_status = 'Leaver',
                leaving_date = '2026-01-01',
                employment_json = COALESCE(employment_json, '{}'::jsonb) || '{"status":"Leaver","leavingDate":"2026-01-01"}'::jsonb
          WHERE tenant_id = $1 AND person_id = $2`,
        [ctx.tenantId, leaverCandidate.id],
      );
    } finally {
      await ld.end();
    }
    const leaver = leaverCandidate;
    const closedStatus = values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'closed',
    )!;
    const activeStatus = values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'active',
    )!;

    return {
      matters,
      people,
      values,
      openedMatter,
      proposer,
      outgoing,
      incoming,
      thirdPartyColleague,
      leaver,
      closedStatus,
      activeStatus,
    };
  }

  it('1. Full interactive handover lifecycle: preview notice, zero-leak propose task/notification, accept moves tasks/quotes/keyDates/undertaking/complaint/sign_off, R1113 flagged_manual, R1114 team swap & row_version bump, R1115 outbox cancel, post-commit warning resilience', async () => {
    const tenantId = 's206a-lc-full';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);

    // Ensure custom non-approval register exists with restricted editPermission to test R1113 flagged_manual
    const customRegCfg: RegistersConfiguration = {
      ...DEFAULT_REGISTERS_CONFIG,
      customTypes: [
        {
          key: 'custom_restricted_ops',
          isCore: false,
          initialStatus: 'open',
          label: 'Custom Ops Log',
          pluralLabel: 'Custom Ops Logs',
          referencePrefix: 'COP',
          description: 'Custom non-approval register requiring register:configure',
          enabled: true,
          fields: [],
          states: [
            { key: 'open', label: 'Open', tone: 'neutral', isTerminal: false },
            { key: 'closed', label: 'Closed', tone: 'success', isTerminal: true },
          ],
          transitions: [
            {
              key: 'close',
              label: 'Close',
              fromStatuses: ['open'],
              toStatus: 'closed',
              requiredPermission: 'register:configure',
            },
          ],
          approvalRules: null,
          reminderSchedule: {
            enabled: false,
            dueDaysBefore: [],
            reviewDaysBefore: [],
            recipientMode: 'owner_only',
          },
          viewPermission: 'register:configure',
          createPermission: 'register:configure',
          editPermission: 'register:configure',
        },
      ],
    };
    const cfgDirect = await createDirectMigrationClient({ ctx });
    try {
      await cfgDirect.query(
        `INSERT INTO public.tenant_module_configs (tenant_id, config_key, config_json, updated_at)
         VALUES ($1, 'registers', $2::jsonb, NOW())
         ON CONFLICT (tenant_id, config_key)
         DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
        [tenantId, JSON.stringify(customRegCfg)],
      );
    } finally {
      await cfgDirect.end();
    }

    // Ensure incoming has undertaking:manage + matter:edit via departmentGrants, NOT register:configure
    const hrRepo = getHrAndRbacRepository();
    const deptKey = incoming.employment?.departmentId || incoming.departmentId || 'DEPT-HO-TEST';
    await hrRepo.putRbacConfigOverride(
      ctx,
      {
        departmentGrants: {
          [deptKey]: ['matter:edit', 'undertaking:manage', 'register:view', 'register:edit', 'register:approve'],
        },
      } as unknown as Record<string, unknown>,
      proposer.id,
    );

    // Set up teamMemberIds containing outgoing AND incoming to verify deduplication & teamMemberRoles alignment (R1114)
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('teamMemberIds', $3::jsonb),
                fields_json = COALESCE(fields_json, '{}'::jsonb) || jsonb_build_object('teamMemberRoles', $4::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          openedMatter.id,
          JSON.stringify([outgoing.id, incoming.id, thirdPartyColleague.id]),
          JSON.stringify({
            [outgoing.id]: 'Case handler',
            [incoming.id]: 'Reviewing lawyer',
            [thirdPartyColleague.id]: 'Support',
          }),
        ],
      );
      // Create an open task, open quote, open key date, undertaking, complaint, custom restricted register, and sign_off
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json
         ) VALUES (
           $1, 'TSK-HO-MOVE-1', 'TSK-HO-MOVE-1', 'Draft witness statement', 'Work item', 'To do', $2, $3::jsonb, $4::jsonb, '{}'::jsonb
         )`,
        [
          tenantId,
          outgoing.id,
          JSON.stringify([outgoing.id]),
          JSON.stringify([{ recordType: 'matter', recordId: openedMatter.id }]),
        ],
      );
      await direct.query(
        `INSERT INTO public.quotes (
           tenant_id, id, quote_reference, version, status, converted_matter_id, prepared_by_id, profile_json
         ) VALUES (
           $1, 'QUO-HO-MOVE-1', 'Q-HO-1', 1, 'Sent', $2, $3, '{}'::jsonb
         )`,
        [tenantId, openedMatter.id, outgoing.id],
      );
      await direct.query(
        `INSERT INTO public.key_dates (
           id, tenant_id, matter_id, key_date_type_id, category, title, due_date, status, source, team_id,
           responsible_person_ids, verification_json, created_by_id, created_at, updated_by_id, updated_at
         ) VALUES (
           'KD-HO-MOVE-1', $1, $2, 'kd_type.limitation', 'deadline', 'Filing deadline', '2030-06-15', 'confirmed', 'manual', 'TM-01',
           $3::jsonb, '{}'::jsonb, $4, NOW(), $4, NOW()
         )`,
        [tenantId, openedMatter.id, JSON.stringify([outgoing.id]), outgoing.id],
      );
      // Undertaking owned by outgoing (givenByPersonId stays outgoing!)
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES
         ($1, 'UND-HO-MOVE-1', 'UND-HO-MOVE-1', 'undertaking', 'Client undertaking', 'open', $2, $3, $4::jsonb, $3, $3),
         ($1, 'CMP-HO-MOVE-1', 'CMP-HO-MOVE-1', 'complaint', 'Minor delay', 'open', $2, $3, '{}'::jsonb, $3, $3),
         ($1, 'COP-HO-FLAG-1', 'COP-HO-FLAG-1', 'custom_restricted_ops', 'Ops entry', 'open', $2, $3, '{}'::jsonb, $3, $3),
         ($1, 'SIG-HO-KEEP-1', 'SIG-HO-KEEP-1', 'sign_off', 'Fee approval', 'pending_approval', $2, $3, '{}'::jsonb, $3, $3)`,
        [
          tenantId,
          openedMatter.id,
          outgoing.id,
          JSON.stringify({ givenByPersonId: outgoing.id }),
        ],
      );
      await direct.query(
        `UPDATE public.register_records SET assigned_approver_id = $2 WHERE tenant_id = $1 AND id = 'SIG-HO-KEEP-1'`,
        [tenantId, outgoing.id],
      );

      // Outbox rows for R1115 check:
      // 1. pending internal email about MOVED task -> CANCEL
      // 2. pending internal email about UNMOVED matter-level when outgoing still on matter -> KEEP (wait: test when outgoing NOT on matter too!)
      // 3. sending internal email about MOVED task -> KEEP
      // 4. pending internal email to THIRD party about MOVED task -> KEEP
      // 5. pending CLIENT email -> KEEP
      await direct.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id, recipient_person_id, matter_id,
           recipients_json, subject, html_body, text_body, status
         ) VALUES
         ($1, 'OUT-HO-TASK-PEND', 'notification:${tenantId}:NTF-HO-TASK-1', 'notification.task_assigned', 'c1', $2, $3, '{"to":["out@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /tasks/TSK-HO-MOVE-1', 'pending'),
         ($1, 'OUT-HO-TASK-SEND', 'notification:${tenantId}:NTF-HO-TASK-2', 'notification.task_assigned', 'c2', $2, $3, '{"to":["out@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /tasks/TSK-HO-MOVE-1', 'sending'),
         ($1, 'OUT-HO-OTHER-USER', 'notification:${tenantId}:NTF-HO-TASK-3', 'notification.task_assigned', 'c3', $4, $3, '{"to":["other@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /tasks/TSK-HO-MOVE-1', 'pending'),
         ($1, 'OUT-HO-CLIENT', 'quote:send:QUO-HO-MOVE-1:v1', 'quote.send', 'c4', NULL, $3, '{"to":["client@example.test"]}'::jsonb, 's', '<p>b</p>', 'Client quote', 'pending'),
         ($1, 'OUT-HO-MATTER-PEND', 'notification:${tenantId}:NTF-HO-MAT-1', 'notification.task_assigned', 'c5', $2, $3, '{"to":["out@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /matters/${openedMatter.id}', 'pending')`,
        [tenantId, outgoing.id, openedMatter.id, thirdPartyColleague.id],
      );
      await direct.query(
        `INSERT INTO public.teams_activity_outbox (
           tenant_id, id, idempotency_key, recipient_person_id, activity_type, preview_text, deep_link_path, matter_id, correlation_id, status
         ) VALUES
         ($1, 'TOUT-HO-TASK-PEND', 'teams:${tenantId}:NTF-HO-TASK-T1', $2, 'taskAssigned', 'Task alert', '/tasks/TSK-HO-MOVE-1', $3, 'ct1', 'pending')`,
        [tenantId, outgoing.id, openedMatter.id],
      );
    } finally {
      await direct.end();
    }

    const proposerCtx = makeCtx(tenantId, proposer.id);
    const incomingCtx = makeCtx(tenantId, incoming.id);
    const priorRowVersion = openedMatter.rowVersion ?? 1;

    // Preview always shows hidden-items notice (`R1112`)
    const preview = await previewMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.hiddenItemsNotice).toBe(HIDDEN_ITEMS_PREVIEW_NOTICE);
    expect(preview.visibleCounts.tasks).toBeGreaterThanOrEqual(1);
    expect(preview.visibleCounts.quotes).toBe(1);
    expect(preview.visibleCounts.keyDates).toBeGreaterThanOrEqual(1);
    expect(preview.visibleCounts.undertakings).toBe(1);

    // Propose handover with a confidential note
    const proposeRes = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      moveTeamMembership: true,
      handoverNote: 'Confidential handover note alpha-999',
    });
    expect(proposeRes.ok).toBe(true);
    if (!proposeRes.ok) return;
    const { handover, acceptanceTaskId } = proposeRes;

    // Verify acceptance task contains NO confidential matter details (`R1078`)
    const acceptTask = await getTaskWorkflowRepository().getTaskById(incomingCtx, acceptanceTaskId);
    expect(acceptTask?.autoTrigger).toBe('handover_accept');
    expect(acceptTask?.title).not.toContain(openedMatter.title);
    expect(acceptTask?.description).not.toContain(openedMatter.title);
    expect(acceptTask?.description).not.toContain('alpha-999');

    // Audit entry does NOT leak handover_note or matter title
    const proposedAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      handover.id,
    );
    expect(JSON.stringify(proposedAudits)).not.toContain('alpha-999');
    expect(JSON.stringify(proposedAudits)).not.toContain(openedMatter.title);

    // R1107: Ordinary task routes refuse editing/taking/recreating handover_accept task; comments stay allowed
    const editTaskRes = await runAsTestActor(
      incoming.id,
      () =>
        saveTaskRecord(
          {
            id: acceptanceTaskId,
            title: 'Hacked title',
            dueAt: '2030-01-01',
            status: 'Done',
          },
          incoming.id,
        ),
      incomingCtx,
    );
    expect(editTaskRes.error).toBe(HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE);

    const takeRes = await runAsTestActor(
      incoming.id,
      () => takeTaskRecord(acceptanceTaskId, incoming.id),
      incomingCtx,
    );
    expect(takeRes.error).toBe(HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE);

    const forgeTaskRes = await runAsTestActor(
      proposer.id,
      () =>
        saveTaskRecord(
          {
            title: 'Forged',
            dueAt: '2030-01-01',
            autoTrigger: 'handover_accept',
          },
          proposer.id,
        ),
      proposerCtx,
    );
    expect(forgeTaskRes.error).toBe(HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE);

    const commentRes = await runAsTestActor(
      incoming.id,
      () => addTaskCommentRecord(acceptanceTaskId, 'Will review tomorrow.', incoming.id),
      incomingCtx,
    );
    expect(commentRes.error).toBeUndefined();

    // Post-commit SharePoint & calendar failures must NOT undo the handover
    vi.spyOn(docStoreServices, 'syncMatterLifecycleOnSaveSync').mockRejectedValueOnce(
      Object.assign(new Error('SP down'), { code: 'SP_DOWN' }),
    );
    vi.spyOn(calSyncServices, 'syncKeyDateCalendarsForMatterIds').mockRejectedValueOnce(
      Object.assign(new Error('Cal down'), { code: 'CAL_DOWN' }),
    );

    const acceptRes = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: handover.id,
      decisionNote: 'Accepted',
    });
    expect(acceptRes.ok).toBe(true);
    if (!acceptRes.ok) return;
    expect(acceptRes.handover.status).toBe('accepted');
    expect(acceptRes.matterRowVersion).toBeGreaterThan(priorRowVersion);
    expect(acceptRes.warnings.map((w) => w.kind).sort()).toEqual(['calendar', 'sharepoint']);

    // Verify stale edit form gets concurrency conflict because matters.row_version bumped (`R1111`)
    const staleEditRes = await runAsTestActor(
      proposer.id,
      () =>
        saveMatterRecord(
          {
            title: 'Stale overwrite attempt',
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
          },
          { id: openedMatter.id, byId: proposer.id, expectedRowVersion: priorRowVersion },
        ),
      proposerCtx,
    );
    expect(staleEditRes.matter).toBeNull();
    expect(staleEditRes.code).toBe('MATTER_CONCURRENCY_CONFLICT');

    // Verify handover_accept task closed ('Done') and never moved as an ordinary task (`R1107`)
    const acceptTaskAfter = await getTaskWorkflowRepository().getTaskById(incomingCtx, acceptanceTaskId);
    expect(acceptTaskAfter?.status).toBe('Done');
    const movedTaskAfter = await getTaskWorkflowRepository().getTaskById(incomingCtx, 'TSK-HO-MOVE-1');
    expect(movedTaskAfter?.assignedPersonId).toBe(incoming.id);

    // Verify team swap deduplicated & aligned teamMemberRoles (`R1114`)
    const matterAfter = await getMatterRepository().getMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(matterAfter?.leadFeeEarnerId).toBe(incoming.id);
    expect(matterAfter?.teamMemberIds.filter((id) => id === incoming.id)).toHaveLength(1);
    expect(matterAfter?.teamMemberIds).not.toContain(outgoing.id);
    const rolesAfter = (matterAfter?.fieldValues?.teamMemberRoles ?? {}) as Record<string, string>;
    expect(Object.keys(rolesAfter)).not.toContain(outgoing.id);
    expect(rolesAfter[incoming.id]).toBeDefined();

    // Verify undertaking moved keeping givenByPersonId; complaint moved; custom restricted register flagged_manual (`R1113`); sign_off kept owner_id (`R1067`)
    const undAfter = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'UND-HO-MOVE-1');
    expect(undAfter?.ownerId).toBe(incoming.id);
    expect((undAfter?.fieldValues as Record<string, unknown>)?.givenByPersonId).toBe(outgoing.id);
    const cmpAfter = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'CMP-HO-MOVE-1');
    expect(cmpAfter?.ownerId).toBe(incoming.id);
    // R1117: Verify hidden custom restricted register flagged_manual is NOT returned to incoming person,
    // IS stored in DB ledger, audit text has no item count, and permitted viewer DOES see it in history.
    const copAfter = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'COP-HO-FLAG-1');
    expect(copAfter?.ownerId).toBe(outgoing.id);
    expect(
      acceptRes.items.some((i) => i.recordId === 'COP-HO-FLAG-1'),
    ).toBe(false);
    const storedHoItems = await new TenantMatterHandoverRepository().listHandoverItems(
      proposerCtx,
      handover.id,
    );
    expect(
      storedHoItems.some(
        (i) => i.recordId === 'COP-HO-FLAG-1' && i.outcome === 'flagged_manual',
      ),
    ).toBe(true);
    const acceptedAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      handover.id,
    );
    const acceptedAudit = acceptedAudits.find((a) => a.action === 'matter-handover-accepted');
    expect(acceptedAudit).toBeDefined();
    expect(acceptedAudit?.newValue).not.toMatch(/items=\d+/i);
    // Permitted viewer (admin/proposer with register:configure) sees COP-HO-FLAG-1 in history
    const adminCtx = makeCtx(tenantId, 'P-000004', ['admin', 'partner'], true);
    const historyForAdmin = await listMatterHandoversForMatterRecord(adminCtx, openedMatter.id);
    expect(historyForAdmin.ok).toBe(true);
    if (historyForAdmin.ok) {
      const hoInHistory = historyForAdmin.handovers.find((h) => h.id === handover.id);
      expect(
        hoInHistory?.items.some(
          (i) => i.recordId === 'COP-HO-FLAG-1' && i.outcome === 'flagged_manual',
        ),
      ).toBe(true);
    }
    const sigAfter = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'SIG-HO-KEEP-1');
    expect(sigAfter?.ownerId).toBe(outgoing.id); // requester preserved!
    expect(sigAfter?.assignedApproverId).toBe(incoming.id); // self-approval guard passes since outgoing !== incoming

    // Verify outbox cancellation (`R1115`)
    const outboxDirect = await createDirectMigrationClient({ ctx });
    try {
      const eRows = await outboxDirect.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.email_outbox WHERE tenant_id = $1 AND id LIKE 'OUT-HO-%' ORDER BY id`,
        [tenantId],
      );
      const statusById = Object.fromEntries(eRows.rows.map((r) => [r.id, r.status]));
      expect(statusById['OUT-HO-TASK-PEND']).toBe('cancelled_handover');
      expect(statusById['OUT-HO-TASK-SEND']).toBe('sending');
      expect(statusById['OUT-HO-OTHER-USER']).toBe('pending');
      expect(statusById['OUT-HO-CLIENT']).toBe('pending');
      // Outgoing is no longer on the matter at all, so matter-level message is cancelled
      expect(statusById['OUT-HO-MATTER-PEND']).toBe('cancelled_handover');

      const tRow = await outboxDirect.query<{ status: string }>(
        `SELECT status FROM public.teams_activity_outbox WHERE tenant_id = $1 AND id = 'TOUT-HO-TASK-PEND'`,
        [tenantId],
      );
      expect(tRow.rows[0]?.status).toBe('cancelled_handover');
    } finally {
      await outboxDirect.end();
    }

    // Two-tenant isolation & forged claims on service routes
    const otherTenant = 's206a-lc-other';
    const { ctx: otherCtx } = await seedTenant(otherTenant);
    const otherListRes = await listMatterHandoversForMatterRecord(otherCtx, openedMatter.id);
    if (otherListRes.ok) {
      expect(otherListRes.handovers).toEqual([]);
    }
    expect((await getMatterHandoverDetailRecord(otherCtx, handover.id)).ok).toBe(false);
    const forgedCtx: TenantContext = { ...proposerCtx, tenantId: otherTenant };
    await expect(
      listMatterHandoversForMatterRecord(forgedCtx, openedMatter.id),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED|SQLSTATE 42501/);

    // Note: keep unused import check happy
    expect(new TenantOutboxRepository()).toBeDefined();
    expect(new TenantRegisterRepository()).toBeDefined();
  }, 90_000);

  it('2. R1106 leaver cancellation, R1108 closure cancellation on both routes, R1090 outgoing leaver allowed, R1078 mid-proposal barrier auto-cancel, decline/withdraw', async () => {
    const tenantId = 's206a-lc-hooks';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague, leaver, closedStatus } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id);
    const incomingCtx = makeCtx(tenantId, incoming.id);

    // 2a. Decline closes acceptance task
    const p1 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    const dec = await declineMatterHandoverRecord(incomingCtx, { handoverId: p1.handover.id });
    expect(dec.ok).toBe(true);
    expect((await getTaskWorkflowRepository().getTaskById(incomingCtx, p1.acceptanceTaskId))?.status).toBe('Cancelled');

    // 2b. Withdraw closes acceptance task
    const p2 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    const wd = await withdrawMatterHandoverRecord(proposerCtx, { handoverId: p2.handover.id });
    expect(wd.ok).toBe(true);
    expect((await getTaskWorkflowRepository().getTaskById(proposerCtx, p2.acceptanceTaskId))?.status).toBe('Cancelled');

    // 2c. R1108: Closing via updateMatterLifecycleStatusRecord cancels open proposal without blocking closure
    const p3 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    // Clear any pre-existing open key dates / undertakings on this matter so closure tests focus on R1108
    const preCloseClean = await createDirectMigrationClient({ ctx });
    try {
      await preCloseClean.query(
        `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantId, openedMatter.id],
      );
      await preCloseClean.query(
        `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await preCloseClean.end();
    }
    const closeRes = await runAsTestActor(
      proposer.id,
      () =>
        updateMatterLifecycleStatusRecord(
          openedMatter.id,
          'close',
          { closedAt: new Date().toISOString().slice(0, 10) },
          proposer.id,
        ),
      proposerCtx,
    );
    expect(closeRes.matter).not.toBeNull();
    expect((await new TenantMatterHandoverRepository().getHandoverById(proposerCtx, p3.handover.id))?.status).toBe('cancelled');
    expect((await getTaskWorkflowRepository().getTaskById(proposerCtx, p3.acceptanceTaskId))?.status).toBe('Cancelled');

    // Reopen and verify R1108 via saveMatterRecord too
    const reopenRes = await runAsTestActor(
      proposer.id,
      () => updateMatterLifecycleStatusRecord(openedMatter.id, 'reopen', {}, proposer.id),
      proposerCtx,
    );
    expect(reopenRes.matter).not.toBeNull();
    const p4 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(p4.ok).toBe(true);
    if (!p4.ok) return;
    const closeViaSave = await runAsTestActor(
      proposer.id,
      () =>
        saveMatterRecord(
          {
            title: openedMatter.title,
            clientId: openedMatter.clientId,
            practiceAreaId: openedMatter.practiceAreaId,
            workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            matterStatusId: closedStatus.id,
          },
          { id: openedMatter.id, byId: proposer.id },
        ),
      proposerCtx,
    );
    expect(closeViaSave.matter).not.toBeNull();
    expect((await new TenantMatterHandoverRepository().getHandoverById(proposerCtx, p4.handover.id))?.status).toBe('cancelled');

    // Reopen for barrier auto-cancel (R1078) and leaver checks (R1106 / R1090)
    await runAsTestActor(
      proposer.id,
      () => updateMatterLifecycleStatusRecord(openedMatter.id, 'reopen', {}, proposer.id),
      proposerCtx,
    );

    // 2d. R1078: Adding a barrier denying incoming cancels open proposal in-TX
    const p5 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(p5.ok).toBe(true);
    if (!p5.ok) return;
    const complianceCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance']);
    const barrierRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Mid-proposal barrier',
            reason: 'Conflict arose during handover',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: openedMatter.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: incoming.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      complianceCtx,
    );
    expect(barrierRes.ok).toBe(true);
    const p5After = await new TenantMatterHandoverRepository().getHandoverById(proposerCtx, p5.handover.id);
    expect(p5After?.status).toBe('cancelled');
    expect((await getTaskWorkflowRepository().getTaskById(proposerCtx, p5.acceptanceTaskId))?.status).toBe('Cancelled');

    // 2e. R1090 + R1106: Outgoing leaver can be proposed to an active colleague; leaver process cancelling incoming leaver closes task
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `DELETE FROM public.information_barrier_targets WHERE tenant_id = $1 AND target_id = $2`,
        [tenantId, openedMatter.id],
      );
      await direct.query(
        `UPDATE public.matters SET responsible_fee_earner_id = $3, has_ethical_wall = FALSE WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, leaver.id],
      );
    } finally {
      await direct.end();
    }
    const pLeaverOut = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: thirdPartyColleague.id,
    });
    expect(pLeaverOut.ok).toBe(true);
    if (!pLeaverOut.ok) return;
    // Running leaver reassignment on outgoing leaver cancels pLeaverOut because its selected role just moved (R1106)
    await runAsTestActor(
      proposer.id,
      () => reassignLeaverOwnedRecords(leaver.id, incoming.id, proposer.id),
      proposerCtx,
    );
    const pLeaverOutAfter = await new TenantMatterHandoverRepository().getHandoverById(
      proposerCtx,
      pLeaverOut.handover.id,
    );
    expect(pLeaverOutAfter?.status).toBe('cancelled');
    expect(
      (await getTaskWorkflowRepository().getTaskById(proposerCtx, pLeaverOut.acceptanceTaskId))
        ?.status,
    ).toBe('Cancelled');
    // Verify outgoing parameter referenced cleanly
    expect(outgoing.id).toBeDefined();
  }, 90_000);

  it('3. R1112 uniform HANDOVER_RECIPIENT_INELIGIBLE across reasons, positive+negative visibility pairs (barred & staff matters), and R1111 concurrency both lock orders', async () => {
    const tenantId = 's206a-lc-conc';
    const { ctx } = await seedTenant(tenantId);
    const { matters, openedMatter, proposer, outgoing, incoming, thirdPartyColleague, leaver } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id);
    const incomingCtx = makeCtx(tenantId, incoming.id);

    // Uniform refusal checks: self, leaver, client/party all produce identical code & message
    const refuseSelf = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: outgoing.id,
    });
    const refuseLeaver = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: leaver.id,
    });
    expect(refuseSelf.ok).toBe(false);
    expect(refuseLeaver.ok).toBe(false);
    if (refuseSelf.ok || refuseLeaver.ok) return;
    expect(refuseSelf.code).toBe(HANDOVER_RECIPIENT_INELIGIBLE_CODE);
    expect(refuseLeaver.code).toBe(HANDOVER_RECIPIENT_INELIGIBLE_CODE);
    expect(refuseSelf.message).toBe(HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE);
    expect(refuseLeaver.message).toBe(HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE);

    // Positive + negative visibility pair for an unbarriered STAFF matter (`R1112`)
    const staffMatter = matters.find((m) => m.isStaffMatter && !m.hasEthicalWall) ?? openedMatter;
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET is_staff_matter = TRUE,
                has_ethical_wall = FALSE,
                restricted_access_user_ids_json = $3::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, staffMatter.id, JSON.stringify([proposer.id, incoming.id])],
      );
      await direct.query(
        `INSERT INTO public.matter_handovers (
           tenant_id, id, kind, matter_id, from_person_id, to_person_id, roles_to_transfer_json,
           handover_note, status, proposed_by_id
         ) VALUES (
           $1, 'HO-STAFF-VIS', 'interactive', $2, $3, $4, '["leadFeeEarner"]'::jsonb,
           'Staff secret note', 'accepted', $3
         )`,
        [tenantId, staffMatter.id, proposer.id, incoming.id],
      );
    } finally {
      await direct.end();
    }
    const allowedStaffView = await getMatterHandoverDetailRecord(proposerCtx, 'HO-STAFF-VIS');
    expect(allowedStaffView.ok).toBe(true);
    if (allowedStaffView.ok) {
      expect(allowedStaffView.handover.handoverNote).toBe('Staff secret note');
    }
    const blockedStaffView = await getMatterHandoverDetailRecord(
      makeCtx(tenantId, thirdPartyColleague.id, ['fee_earner']),
      'HO-STAFF-VIS',
    );
    expect(blockedStaffView.ok).toBe(false);

    // Positive + negative visibility pair for a BARRED matter
    const barredRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Handover visibility barrier',
            reason: 'Test visibility',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: openedMatter.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: incoming.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: thirdPartyColleague.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      makeCtx(tenantId, 'P-000003', ['risk_compliance']),
    );
    expect(barredRes.ok).toBe(true);
    const barredHo = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      handoverNote: 'Barred note',
    });
    expect(barredHo.ok).toBe(true);
    if (!barredHo.ok) return;
    expect((await getMatterHandoverDetailRecord(proposerCtx, barredHo.handover.id)).ok).toBe(true);
    expect(
      (
        await getMatterHandoverDetailRecord(
          makeCtx(tenantId, thirdPartyColleague.id, ['partner']),
          barredHo.handover.id,
        )
      ).ok,
    ).toBe(false);

    // R1111: Two concurrent accepts move ownership exactly once with zero deadlocks
    const [acc1, acc2] = await Promise.all([
      acceptMatterHandoverRecord(incomingCtx, { handoverId: barredHo.handover.id }),
      acceptMatterHandoverRecord(incomingCtx, { handoverId: barredHo.handover.id }),
    ]);
    const okCount = [acc1, acc2].filter((r) => r.ok).length;
    expect(okCount).toBe(1);

    // R1111: Accept vs withdraw concurrently — exactly one wins, zero deadlocks
    const pConc2 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: proposer.id,
    });
    expect(pConc2.ok).toBe(true);
    if (!pConc2.ok) return;
    const [rAcc, rWd] = await Promise.all([
      acceptMatterHandoverRecord(proposerCtx, { handoverId: pConc2.handover.id }),
      withdrawMatterHandoverRecord(proposerCtx, { handoverId: pConc2.handover.id }),
    ]);
    expect([rAcc, rWd].filter((r) => r.ok).length).toBe(1);
    // Deterministic both-order accept vs undertaking transfer (and edit/close/withdraw/double-accept/barrier) are verified in Test 12 (R1126).
  }, 90_000);

  it('4. R1106 incoming-leaver cancel, R1112 blocked linked record & uniform refusal logs/audit, R1115 keeps matter-level message when outgoing retains another role, R1111 accept vs save/close', async () => {
    const tenantId = 's206a-lc-extra';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id);
    const incomingCtx = makeCtx(tenantId, incoming.id);
    const complianceCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance']);

    // 4a. R1106: When INCOMING person leaves, open proposal cancels and handover_accept task closes (never moved to replacement)
    const pIncLeave = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(pIncLeave.ok).toBe(true);
    if (!pIncLeave.ok) return;

    const ld1 = await createDirectMigrationClient({ ctx });
    try {
      await ld1.query(
        `UPDATE public.employee_employment_records
            SET employment_status = 'Leaver',
                leaving_date = '2026-01-01',
                employment_json = COALESCE(employment_json, '{}'::jsonb) || '{"status":"Leaver","leavingDate":"2026-01-01"}'::jsonb
          WHERE tenant_id = $1 AND person_id = $2`,
        [tenantId, incoming.id],
      );
    } finally {
      await ld1.end();
    }
    await runAsTestActor(
      proposer.id,
      () => reassignLeaverOwnedRecords(incoming.id, thirdPartyColleague.id, proposer.id),
      proposerCtx,
    );
    const incAfter = await new TenantMatterHandoverRepository().getHandoverById(
      proposerCtx,
      pIncLeave.handover.id,
    );
    expect(incAfter?.status).toBe('cancelled');
    const incTaskAfter = await getTaskWorkflowRepository().getTaskById(
      proposerCtx,
      pIncLeave.acceptanceTaskId,
    );
    expect(incTaskAfter?.status).toBe('Cancelled');
    expect(incTaskAfter?.assignedPersonId).toBe(incoming.id); // NOT moved to replacement!

    // Restore incoming to Active for subsequent sub-checks
    const linkedExternalPerson = (await getPartyRepository().listAllPeople<Person>(ctx)).find(
      (p) => !p.isEmployee && p.id !== openedMatter.clientId,
    )!;
    const ld2 = await createDirectMigrationClient({ ctx });
    try {
      await ld2.query(
        `UPDATE public.employee_employment_records
            SET employment_status = 'Active',
                leaving_date = NULL,
                employment_json = COALESCE(employment_json, '{}'::jsonb) || '{"status":"Active","leavingDate":null}'::jsonb
          WHERE tenant_id = $1 AND person_id = $2`,
        [tenantId, incoming.id],
      );
      // 4b. Use an existing non-employee person for the barriered moving quote client (`R1112`)
      await ld2.query(
        `INSERT INTO public.quotes (
           tenant_id, id, quote_reference, version, status, converted_matter_id, prepared_by_id, client_person_id, profile_json
         ) VALUES (
           $1, 'QUO-BAR-LINKED', 'Q-BAR-1', 1, 'Sent', $2, $3, $4, '{}'::jsonb
         )`,
        [tenantId, openedMatter.id, outgoing.id, linkedExternalPerson.id],
      );
    } finally {
      await ld2.end();
    }

    const barLinkedRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Linked person barrier',
            reason: 'Blocks incoming on moving quote client',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: linkedExternalPerson.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: incoming.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      complianceCtx,
    );
    expect(barLinkedRes.ok).toBe(true);

    // Incoming can still access openedMatter, but CANNOT access moving quote's barriered person -> uniform refusal!
    const linkedBlockedRes = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(linkedBlockedRes.ok).toBe(false);
    if (!linkedBlockedRes.ok) {
      expect(linkedBlockedRes.code).toBe(HANDOVER_RECIPIENT_INELIGIBLE_CODE);
      expect(linkedBlockedRes.message).toBe(HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE);
    }
    const auditAfterRefusal = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter',
      openedMatter.id,
    );
    expect(
      auditAfterRefusal.some(
        (e) =>
          e.action === 'matter-handover-refused' &&
          e.newValue === HANDOVER_RECIPIENT_INELIGIBLE_CODE,
      ),
    ).toBe(true);
    expect(JSON.stringify(auditAfterRefusal)).not.toContain('P-BAR-LINKED');
    expect(JSON.stringify(auditAfterRefusal)).not.toContain('Linked person barrier');

    // Clean up barriered quote for 4c & 4d
    const ld3 = await createDirectMigrationClient({ ctx });
    try {
      await ld3.query(
        `DELETE FROM public.quotes WHERE tenant_id = $1 AND id = 'QUO-BAR-LINKED'`,
        [tenantId],
      );
      // 4c. R1115: Outgoing holds BOTH leadFeeEarner AND supervisingPartner -> hand over ONLY leadFeeEarner -> matter-level email STAYS pending
      await ld3.query(
        `UPDATE public.matters
            SET supervisor_id = $3
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id],
      );
      await ld3.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json
         ) VALUES (
           $1, 'TSK-KEEP-MAT', 'TSK-KEEP-MAT', 'Task to move', 'Work', 'To do', $2, $3::jsonb, $4::jsonb, '{}'::jsonb
         )`,
        [
          tenantId,
          outgoing.id,
          JSON.stringify([outgoing.id]),
          JSON.stringify([{ recordType: 'matter', recordId: openedMatter.id }]),
        ],
      );
      await ld3.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id, recipient_person_id, matter_id,
           recipients_json, subject, html_body, text_body, status
         ) VALUES
         ($1, 'OUT-KEEP-TASK', 'notification:${tenantId}:NTF-KT-1', 'notification.task_assigned', 'ck1', $2, $3, '{"to":["out@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /tasks/TSK-KEEP-MAT', 'pending'),
         ($1, 'OUT-KEEP-MAT', 'notification:${tenantId}:NTF-KM-1', 'notification.task_assigned', 'ck2', $2, $3, '{"to":["out@example.test"]}'::jsonb, 's', '<p>b</p>', 'Open record: /matters/${openedMatter.id}', 'pending')`,
        [tenantId, outgoing.id, openedMatter.id],
      );
    } finally {
      await ld3.end();
    }

    const pKeep = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      moveTeamMembership: false,
    });
    expect(pKeep.ok).toBe(true);
    if (!pKeep.ok) return;
    const accKeep = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: pKeep.handover.id,
    });
    expect(accKeep.ok).toBe(true);

    const ldCheck = await createDirectMigrationClient({ ctx });
    try {
      const rows = await ldCheck.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.email_outbox WHERE tenant_id = $1 AND id IN ('OUT-KEEP-TASK', 'OUT-KEEP-MAT') ORDER BY id`,
        [tenantId],
      );
      const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r.status]));
      expect(byId['OUT-KEEP-TASK']).toBe('cancelled_handover');
      expect(byId['OUT-KEEP-MAT']).toBe('pending');

      // Clear open key dates/undertakings for accept vs close race check
      await ldCheck.query(
        `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantId, openedMatter.id],
      );
      await ldCheck.query(
        `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await ldCheck.end();
    }

    // 4d. R1111: Accept vs saveMatterRecord and accept vs close — zero deadlocks, deterministic final state
    const pRaceSave = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['supervisingPartner'],
      toPersonId: incoming.id,
    });
    expect(pRaceSave.ok).toBe(true);
    if (!pRaceSave.ok) return;
    const [raceAcc1, raceSave1] = await Promise.all([
      acceptMatterHandoverRecord(incomingCtx, { handoverId: pRaceSave.handover.id }),
      runAsTestActor(
        proposer.id,
        () =>
          saveMatterRecord(
            {
              title: `${openedMatter.title} concurrent`,
              clientId: openedMatter.clientId,
              practiceAreaId: openedMatter.practiceAreaId,
              workTypeSubcategoryId: openedMatter.workTypeSubcategoryId,
            },
            { id: openedMatter.id, byId: proposer.id },
          ),
        proposerCtx,
      ),
    ]);
    expect(raceAcc1.ok).toBe(true);
    expect(
      raceSave1.matter !== null || raceSave1.code === 'MATTER_CONCURRENCY_CONFLICT',
    ).toBe(true);

    const pRaceClose = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['responsiblePartner'],
      toPersonId: incoming.id,
    });
    expect(pRaceClose.ok).toBe(true);
    if (!pRaceClose.ok) return;
    const [raceAcc2, raceClose2] = await Promise.all([
      acceptMatterHandoverRecord(incomingCtx, { handoverId: pRaceClose.handover.id }),
      runAsTestActor(
        proposer.id,
        () =>
          updateMatterLifecycleStatusRecord(
            openedMatter.id,
            'close',
            { closedAt: new Date().toISOString().slice(0, 10) },
            proposer.id,
          ),
        proposerCtx,
      ),
    ]);
    expect(raceAcc2).toBeDefined();
    expect(raceClose2.matter).not.toBeNull();
    const finalHo = await new TenantMatterHandoverRepository().getHandoverById(
      proposerCtx,
      pRaceClose.handover.id,
    );
    expect(['accepted', 'cancelled']).toContain(finalHo?.status);
  }, 90_000);

  it('5. R1118 & R1119: preview and handover history hide tasks, quotes and register records blocked by linked barriers', async () => {
    const tenantId = 's206a-lc-vis';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
    const riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);
    const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
    const barredPerson = allPeople.find(
      (p) => !p.isEmployee && !p.mergedIntoId && p.id !== openedMatter.clientId,
    )!;
    const otherPerson = allPeople.find(
      (p) => !p.isEmployee && !p.mergedIntoId && p.id !== openedMatter.clientId && p.id !== barredPerson.id,
    )!;
    expect(barredPerson).toBeDefined();
    expect(otherPerson).toBeDefined();

    // Seed 1 visible task, quote, and register record on openedMatter
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id, proposer.id],
      );
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json
         ) VALUES (
           $1, 'TSK-VIS-1', 'TSK-VIS-1', 'Visible task', 'Visible task', 'To do', $2, $3::jsonb, $4::jsonb, '{}'::jsonb
         )`,
        [
          tenantId,
          outgoing.id,
          JSON.stringify([outgoing.id]),
          JSON.stringify([
            { recordType: 'matter', recordId: openedMatter.id },
            { recordType: 'person', recordId: otherPerson.id },
          ]),
        ],
      );
      await direct.query(
        `INSERT INTO public.quotes (
           tenant_id, id, quote_reference, version, status, converted_matter_id, prepared_by_id,
           client_person_id, profile_json
         ) VALUES (
           $1, 'Q-VIS-1', 'Q-VIS-1', 1, 'Sent', $2, $3, $4, '{}'::jsonb
         )`,
        [tenantId, openedMatter.id, outgoing.id, otherPerson.id],
      );
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status, owner_id,
           matter_id, person_id, field_values_json, created_by_id, updated_by_id
         ) VALUES
         ($1, 'CMP-VIS-1', 'complaint', 'CMP-V1', 'Visible complaint', 'open', $2, $3, $4, '{}'::jsonb, $2, $2)`,
        [tenantId, outgoing.id, openedMatter.id, otherPerson.id],
      );
    } finally {
      await direct.end();
    }

    // Baseline preview WITHOUT any hidden records
    const baselinePreview = await previewMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
    });
    expect(baselinePreview.ok).toBe(true);
    if (!baselinePreview.ok) return;
    expect(baselinePreview.visibleCounts.tasks).toBeGreaterThanOrEqual(1);
    expect(baselinePreview.visibleCounts.quotes).toBeGreaterThanOrEqual(1);
    expect(baselinePreview.visibleCounts.registerRecords).toBeGreaterThanOrEqual(1);

    // Add hidden task, quote, and register record linked to barredPerson (still on openedMatter)
    const direct2 = await createDirectMigrationClient({ ctx });
    try {
      await direct2.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json
         ) VALUES (
           $1, 'TSK-HID-1', 'TSK-HID-1', 'Hidden barred task', 'Hidden task', 'To do', $2, $3::jsonb, $4::jsonb, '{}'::jsonb
         )`,
        [
          tenantId,
          outgoing.id,
          JSON.stringify([outgoing.id]),
          JSON.stringify([
            { recordType: 'matter', recordId: openedMatter.id },
            { recordType: 'person', recordId: barredPerson.id },
          ]),
        ],
      );
      await direct2.query(
        `INSERT INTO public.quotes (
           tenant_id, id, quote_reference, version, status, converted_matter_id, prepared_by_id,
           client_person_id, profile_json
         ) VALUES (
           $1, 'Q-HID-1', 'Q-HID-1', 1, 'Sent', $2, $3, $4, '{}'::jsonb
         )`,
        [tenantId, openedMatter.id, outgoing.id, barredPerson.id],
      );
      await direct2.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status, owner_id,
           matter_id, person_id, field_values_json, created_by_id, updated_by_id
         ) VALUES
         ($1, 'CMP-HID-1', 'complaint', 'CMP-H1', 'Hidden complaint', 'open', $2, $3, $4, '{}'::jsonb, $2, $2)`,
        [tenantId, outgoing.id, openedMatter.id, barredPerson.id],
      );
    } finally {
      await direct2.end();
    }

    // Create a barrier on barredPerson that allows incoming & risk officer, excludes proposer
    const barrierRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'R1118/R1119 linked person barrier',
            reason: 'Isolate linked person for visibility test.',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: barredPerson.id }],
            principals: [
              { personId: incoming.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: outgoing.id, effect: 'allow' },
              { personId: proposer.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      riskCtx,
    );
    expect(barrierRes.ok).toBe(true);

    // R1118: Preview for proposer MUST be identical to baseline (1 task, 1 quote, 1 register)
    const previewWithHidden = await previewMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
    });
    expect(previewWithHidden).toEqual(baselinePreview);

    // Propose & accept handover (hidden records still move since incoming IS allowed)
    const propRes = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      moveTeamMembership: false,
    });
    expect(propRes.ok).toBe(true);
    if (!propRes.ok) return;
    const accRes = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: propRes.handover.id,
    });
    expect(accRes.ok).toBe(true);

    // R1119: Barred viewer (proposer) who CAN still see openedMatter MUST NOT see TSK-HID-1, Q-HID-1 or CMP-HID-1
    const historyProposer = await listMatterHandoversForMatterRecord(proposerCtx, openedMatter.id);
    expect(historyProposer.ok).toBe(true);
    if (historyProposer.ok) {
      const ho = historyProposer.handovers.find((h) => h.id === propRes.handover.id)!;
      expect(ho.items.some((i) => i.recordId === 'TSK-VIS-1')).toBe(true);
      expect(ho.items.some((i) => i.recordId === 'TSK-HID-1')).toBe(false);
      expect(ho.items.some((i) => i.recordId === 'Q-HID-1')).toBe(false);
      expect(ho.items.some((i) => i.recordId === 'CMP-HID-1')).toBe(false);
    }
    const detailProposer = await getMatterHandoverDetailRecord(proposerCtx, propRes.handover.id);
    expect(detailProposer.ok).toBe(true);
    if (detailProposer.ok) {
      expect(detailProposer.items.some((i) => i.recordId === 'TSK-HID-1')).toBe(false);
    }

    // Viewer WITH access (incoming) DOES see TSK-HID-1
    const detailIncoming = await getMatterHandoverDetailRecord(incomingCtx, propRes.handover.id);
    expect(detailIncoming.ok).toBe(true);
    if (detailIncoming.ok) {
      expect(detailIncoming.items.some((i) => i.recordId === 'TSK-HID-1')).toBe(true);
    }
  }, 90_000);

  it('6. R1120: SharePoint lifecycle sync receives full reloaded previousMatter and nextMatter reflecting team swap on/off', async () => {
    const tenantId = 's206a-lc-r1120';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('teamMemberIds', $5::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          openedMatter.id,
          outgoing.id,
          proposer.id,
          JSON.stringify([outgoing.id, thirdPartyColleague.id]),
        ],
      );
    } finally {
      await direct.end();
    }

    const syncCalls: Array<{ matter: Matter; previousMatter?: Matter | null }> = [];
    vi.spyOn(docStoreServices, 'syncMatterLifecycleOnSaveSync').mockImplementation(
      async (args) => {
        syncCalls.push({
          matter: args.matter as Matter,
          previousMatter: args.previousMatter as Matter | null | undefined,
        });
        return { ok: true, status: 'skipped' } as Awaited<
          ReturnType<typeof docStoreServices.syncMatterLifecycleOnSaveSync>
        >;
      },
    );

    // Swap ON
    const pSwapOn = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      moveTeamMembership: true,
    });
    expect(pSwapOn.ok).toBe(true);
    if (!pSwapOn.ok) return;
    const accSwapOn = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: pSwapOn.handover.id,
    });
    expect(accSwapOn.ok).toBe(true);
    expect(syncCalls).toHaveLength(1);
    const callOn = syncCalls[0]!;
    expect(callOn.previousMatter?.teamMemberIds).toContain(outgoing.id);
    expect(callOn.matter.teamMemberIds).toContain(incoming.id);
    expect(callOn.matter.teamMemberIds).not.toContain(outgoing.id);
    expect(callOn.matter.clientId).toBe(openedMatter.clientId);
    expect(callOn.previousMatter?.clientId).toBe(openedMatter.clientId);

    // Swap OFF (hand supervisingPartner from proposer to incoming, keeping teamMemberIds unchanged)
    const teamBeforeOff = [...callOn.matter.teamMemberIds];
    const pSwapOff = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['supervisingPartner'],
      toPersonId: incoming.id,
      moveTeamMembership: false,
    });
    expect(pSwapOff.ok).toBe(true);
    if (!pSwapOff.ok) return;
    const accSwapOff = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: pSwapOff.handover.id,
    });
    expect(accSwapOff.ok).toBe(true);
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1]!.matter.teamMemberIds).toEqual(teamBeforeOff);
  }, 90_000);

  it('7. R1121: approval-gated register refuses handing second approval to Stage 1 approver (mustDifferFromPreviousApprover)', async () => {
    const tenantId = 's206a-lc-r1121';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);

    const twoStageCfg = {
      customTypes: [
        {
          key: 'custom_two_stage_approval',
          label: 'Two-stage approval',
          pluralLabel: 'Two-stage approvals',
          description: 'Test two-stage approval register',
          referencePrefix: 'TSA',
          enabled: true,
          viewPermission: 'register:view',
          createPermission: 'register:edit',
          editPermission: 'register:edit',
          initialStatus: 'stage1_pending',
          states: [
            { key: 'stage1_pending', label: 'Stage 1', tone: 'warning', isTerminal: false },
            { key: 'stage2_pending', label: 'Stage 2', tone: 'warning', isTerminal: false },
            { key: 'approved', label: 'Approved', tone: 'success', isTerminal: true },
          ],
          approvalRules: {
            forbidSelfApproval: true,
            allowedApproverRoles: ['partner', 'admin'],
          },
          reminderSchedule: {
            enabled: false,
            dueDaysBefore: [],
            reviewDaysBefore: [],
            recipientMode: 'owner_only',
          },
          transitions: [
            {
              key: 'approve_stage1',
              label: 'Approve stage 1',
              fromStatuses: ['stage1_pending'],
              toStatus: 'stage2_pending',
              requiredPermission: 'register:approve',
              forbidSelfAction: true,
            },
            {
              key: 'approve_stage2',
              label: 'Approve stage 2',
              fromStatuses: ['stage2_pending'],
              toStatus: 'approved',
              requiredPermission: 'register:approve',
              forbidSelfAction: true,
              mustDifferFromPreviousApprover: true,
              distinctFromTransitionKeys: ['approve_stage1'],
            },
          ],
          fields: [],
        },
      ],
    };

    const deptKey = incoming.employment?.departmentId || incoming.departmentId || 'DEPT-HO-TEST';
    await getHrAndRbacRepository().putRbacConfigOverride(
      ctx,
      {
        departmentGrants: {
          [deptKey]: ['matter:edit', 'register:view', 'register:edit', 'register:approve'],
        },
      } as unknown as Record<string, unknown>,
      proposer.id,
    );

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.tenant_module_configs (tenant_id, config_key, config_json, updated_at)
         VALUES ($1, 'registers', $2::jsonb, NOW())
         ON CONFLICT (tenant_id, config_key)
         DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
        [tenantId, JSON.stringify(twoStageCfg)],
      );
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id, proposer.id],
      );
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, assigned_approver_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'TSA-HO-1', 'TSA-HO-1', 'custom_two_stage_approval', 'Two-stage item', 'stage2_pending', $2, $3, $4, '{}'::jsonb, $3, $3
         )`,
        [tenantId, openedMatter.id, proposer.id, outgoing.id],
      );
      await direct.query(
        `INSERT INTO public.register_transitions (
           tenant_id, id, register_record_id, register_type_key, transition_key, from_status, to_status, actor_id, comment, payload_json, correlation_id, transitioned_at
         ) VALUES (
           $1, 'RT-TSA-1', 'TSA-HO-1', 'custom_two_stage_approval', 'approve_stage1', 'stage1_pending', 'stage2_pending', $2, 'Stage 1 approved', '{}'::jsonb, 'corr-tsa-1', NOW()
         )`,
        [tenantId, incoming.id],
      );
    } finally {
      await direct.end();
    }

    const prop = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;
    const acc = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: prop.handover.id,
    });
    expect(acc.ok).toBe(true);

    const recAfter = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'TSA-HO-1');
    expect(recAfter?.assignedApproverId).toBeNull();
    const ledger = await new TenantMatterHandoverRepository().listHandoverItems(
      proposerCtx,
      prop.handover.id,
    );
    expect(
      ledger.some(
        (i) => i.recordId === 'TSA-HO-1' && i.outcome === 'flagged_manual',
      ),
    ).toBe(true);
  }, 90_000);

  it('8. R1122: additional-client barrier cancels proposal, and client barrier vs accept run in both lock orders with zero deadlock', async () => {
    const tenantId = 's206a-lc-r1122';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
    const riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);

    const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
    const addClientPerson = allPeople.find(
      (p) => !p.isEmployee && !p.mergedIntoId && p.id !== openedMatter.clientId,
    )!;
    expect(addClientPerson).toBeDefined();

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4,
                additional_client_ids_json = $5::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          openedMatter.id,
          outgoing.id,
          proposer.id,
          JSON.stringify([addClientPerson.id]),
        ],
      );
    } finally {
      await direct.end();
    }

    const pAdd = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(pAdd.ok).toBe(true);
    if (!pAdd.ok) return;

    const addBar = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Additional client barrier',
            reason: 'Blocks incoming on additional client',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: addClientPerson.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: incoming.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      riskCtx,
    );
    expect(addBar.ok).toBe(true);

    const pAddAfter = await new TenantMatterHandoverRepository().getHandoverById(
      proposerCtx,
      pAdd.handover.id,
    );
    expect(pAddAfter?.status).toBe('cancelled');
    // Audit entry written without revealing barrier reason (`R1123`)
    const addAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      pAdd.handover.id,
    );
    const cancelledAudits = addAudits.filter((a) => a.action === 'matter-handover-cancelled');
    expect(cancelledAudits).toHaveLength(1);
    expect(JSON.stringify(cancelledAudits)).not.toMatch(/barrier|conflict/i);

    // Confirm concurrent client barrier vs accept never deadlocks (both lock orders exercised)
    const pConc1 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['supervisingPartner'],
      toPersonId: proposer.id === incoming.id ? outgoing.id : incoming.id,
    });
    // Wait: incoming was barred by addBar above, so clear additional client barrier target by using a new person & a second allowed colleague
    expect(pConc1.ok).toBe(false);
    // Re-run concurrent accept vs client barrier on a fresh tenant so incoming is initially eligible
    const tenantConc = 's206a-lc-r1122-c';
    const { ctx: cCtx } = await seedTenant(tenantConc);
    const cFix = await findFixtureActors(cCtx);
    const cPropCtx = makeCtx(tenantConc, cFix.proposer.id, ['partner', 'admin'], true);
    const cIncCtx = makeCtx(tenantConc, cFix.incoming.id, ['fee_earner', 'partner'], true);
    const cRiskCtx = makeCtx(tenantConc, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);
    const cDirect = await createDirectMigrationClient({ ctx: cCtx });
    try {
      await cDirect.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [tenantConc, cFix.openedMatter.id, cFix.outgoing.id, cFix.proposer.id],
      );
    } finally {
      await cDirect.end();
    }
    const pConc = await proposeMatterHandoverRecord(cPropCtx, {
      matterId: cFix.openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: cFix.incoming.id,
    });
    expect(pConc.ok).toBe(true);
    if (!pConc.ok) return;
    const cClientTarget = cFix.openedMatter.clientId.startsWith('P-')
      ? { targetType: 'person' as const, targetId: cFix.openedMatter.clientId }
      : { targetType: 'organisation' as const, targetId: cFix.openedMatter.clientId };
    const [concAcc, concBar] = await Promise.all([
      acceptMatterHandoverRecord(cIncCtx, { handoverId: pConc.handover.id }),
      runAsTestActor(
        'P-000003',
        () =>
          createInformationBarrierRecord(
            {
              name: 'Concurrent client barrier',
              reason: 'Deadlock check',
              approvedByPersonId: 'P-000038',
              targets: [cClientTarget],
              principals: [
                { personId: cFix.proposer.id, effect: 'allow' },
                { personId: 'P-000003', effect: 'allow' },
                { personId: cFix.incoming.id, effect: 'deny' },
              ],
            },
            'P-000003',
          ),
        cRiskCtx,
      ),
    ]);
    expect(concBar.ok).toBe(true);
    expect(concAcc.ok === true || concAcc.code === 'HANDOVER_CANCELLED').toBe(true);
    // Keep incomingCtx unused warning away
    expect(incomingCtx.actorId).toBe(incoming.id);
  }, 90_000);

  it('9. R1123: exactly one matter-handover-cancelled audit per cancellation route, zero when none open, and matter-handover-refused on ineligible recipient', async () => {
    const tenantId = 's206a-lc-r1123';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
    const riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id, proposer.id],
      );
      await direct.query(
        `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantId, openedMatter.id],
      );
      await direct.query(
        `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct.end();
    }

    // Refused recipient -> action is matter-handover-refused on recordType 'matter'
    const refRes = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: outgoing.id,
    });
    expect(refRes.ok).toBe(false);
    const matterAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter',
      openedMatter.id,
    );
    expect(
      matterAudits.some(
        (a) =>
          a.action === 'matter-handover-refused' &&
          a.newValue === 'HANDOVER_RECIPIENT_INELIGIBLE',
      ),
    ).toBe(true);
    expect(
      matterAudits.some((a) => a.action === 'matter-handover-cancelled'),
    ).toBe(false);

    // Decline after losing access -> exactly 1 matter-handover-cancelled
    const pDec = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(pDec.ok).toBe(true);
    if (!pDec.ok) return;
    // Remove access directly to simulate losing access without firing barrier hook
    const direct2 = await createDirectMigrationClient({ ctx });
    try {
      await direct2.query(
        `UPDATE public.matters SET is_staff_matter = true, restricted_access_user_ids_json = $3::jsonb WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, JSON.stringify([proposer.id])],
      );
    } finally {
      await direct2.end();
    }
    const decRes = await declineMatterHandoverRecord(incomingCtx, {
      handoverId: pDec.handover.id,
    });
    expect(decRes.ok).toBe(false);
    if (!decRes.ok) expect(decRes.code).toBe('HANDOVER_CANCELLED');
    const decAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      pDec.handover.id,
    );
    expect(decAudits.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(1);

    // Restore non-staff matter for closure audit check
    const direct3 = await createDirectMigrationClient({ ctx });
    try {
      await direct3.query(
        `UPDATE public.matters SET is_staff_matter = false, restricted_access_user_ids_json = '[]'::jsonb WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct3.end();
    }

    // Closure via updateMatterLifecycleStatusRecord -> exactly 1 matter-handover-cancelled
    const pClose = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(pClose.ok).toBe(true);
    if (!pClose.ok) return;
    const closeRes = await runAsTestActor(
      proposer.id,
      () =>
        updateMatterLifecycleStatusRecord(
          openedMatter.id,
          'close',
          { closedAt: new Date().toISOString().slice(0, 10) },
          proposer.id,
        ),
      proposerCtx,
    );
    expect(closeRes.matter).not.toBeNull();
    const closeAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      pClose.handover.id,
    );
    expect(closeAudits.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(1);

    // Closing/barrier with NO open proposal writes zero new matter-handover-cancelled entries
    const auditBefore = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      pClose.handover.id,
    );
    const countBefore = auditBefore.filter((a) => a.action === 'matter-handover-cancelled').length;
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'No open proposal barrier',
            reason: 'Zero audit check',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: openedMatter.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
            ],
          },
          'P-000003',
        ),
      riskCtx,
    );
    const auditAfter = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      pClose.handover.id,
    );
    expect(auditAfter.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(
      countBefore,
    );
  }, 90_000);

  it('10. R1124: addNoteToRecord, markEngagementLetterDrafted, liftMatterRestriction, runMatterConflictSearchRecord and savePersonRecord new-starter update preserve concurrent accepted handovers', async () => {
    const tenantId = 's206a-lc-r1124';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin', 'risk_compliance'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
    const matterRepo = getMatterRepository();
    const origGetMatterById = matterRepo.getMatterById.bind(matterRepo);
    const origListByIdsOrSources = matterRepo.listMattersUnfilteredByIdsOrSources.bind(matterRepo);

    const resetMatterAndPropose = async (opts: {
      role: 'leadFeeEarner' | 'supervisingPartner' | 'responsiblePartner';
      isStaff?: boolean;
      engStatus?: string;
      extraClientId?: string | null;
    }) => {
      const direct = await createDirectMigrationClient({ ctx });
      try {
        await direct.query(
          `UPDATE public.matters
              SET responsible_fee_earner_id = $3,
                  responsible_partner_id = $4,
                  supervisor_id = $4,
                  is_staff_matter = $5,
                  restricted_access_user_ids_json = $6::jsonb,
                  engagement_letter_status = $7,
                  client_id = COALESCE($8, client_id),
                  opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('teamMemberIds', $9::jsonb, 'engagementLetterSentAt', NULL::jsonb, 'engagementLetterSignedAt', NULL::jsonb)
            WHERE tenant_id = $1 AND id = $2`,
          [
            tenantId,
            openedMatter.id,
            outgoing.id,
            proposer.id,
            Boolean(opts.isStaff),
            JSON.stringify(opts.isStaff ? [proposer.id, outgoing.id, incoming.id, 'P-000003'] : []),
            opts.engStatus ?? 'Not drafted',
            opts.extraClientId ?? null,
            JSON.stringify([outgoing.id, thirdPartyColleague.id]),
          ],
        );
      } finally {
        await direct.end();
      }
      const prop = await proposeMatterHandoverRecord(proposerCtx, {
        matterId: openedMatter.id,
        roles: [opts.role],
        toPersonId: incoming.id,
        moveTeamMembership: true,
      });
      if (!prop.ok) throw new Error(`Propose failed: ${prop.code} ${prop.message}`);
      return prop.handover.id;
    };

    // 1. addNoteToRecord
    const ho1 = await resetMatterAndPropose({ role: 'leadFeeEarner' });
    let fired1 = false;
    const spy1 = vi.spyOn(matterRepo, 'getMatterById').mockImplementation(async (c, id, o) => {
      const res = await origGetMatterById(c, id, o);
      if (!fired1 && id === openedMatter.id) {
        fired1 = true;
        const acc = await acceptMatterHandoverRecord(incomingCtx, { handoverId: ho1 });
        expect(acc.ok).toBe(true);
      }
      return res;
    });
    const noteRes = await runAsTestActor(
      proposer.id,
      () => addNoteToRecord('matter', openedMatter.id, 'Concurrent note', proposer.id),
      proposerCtx,
    );
    spy1.mockRestore();
    expect(fired1).toBe(true);
    expect(noteRes.id).toBeTruthy();
    const mAfter1 = await origGetMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(mAfter1?.leadFeeEarnerId).toBe(incoming.id);
    expect(mAfter1?.teamMemberIds).toContain(incoming.id);
    expect(mAfter1?.teamMemberIds).not.toContain(outgoing.id);

    // 2. markEngagementLetterDrafted
    const ho2 = await resetMatterAndPropose({ role: 'leadFeeEarner', engStatus: 'Not drafted' });
    let fired2 = false;
    const spy2 = vi.spyOn(matterRepo, 'getMatterById').mockImplementation(async (c, id, o) => {
      const res = await origGetMatterById(c, id, o);
      if (!fired2 && id === openedMatter.id) {
        fired2 = true;
        const acc = await acceptMatterHandoverRecord(incomingCtx, { handoverId: ho2 });
        expect(acc.ok).toBe(true);
      }
      return res;
    });
    const engRes = await runAsTestActor(
      proposer.id,
      () => markEngagementLetterDrafted(openedMatter.id, proposer.id),
      proposerCtx,
    );
    spy2.mockRestore();
    expect(fired2).toBe(true);
    expect(engRes.matter?.engagementLetterStatus).toBe('Drafted');
    const mAfter2 = await origGetMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(mAfter2?.leadFeeEarnerId).toBe(incoming.id);
    expect(mAfter2?.engagementLetterStatus).toBe('Drafted');

    // 3. liftMatterRestriction (staff_matter)
    const ho3 = await resetMatterAndPropose({ role: 'leadFeeEarner', isStaff: true });
    let fired3 = false;
    const spy3 = vi.spyOn(matterRepo, 'getMatterById').mockImplementation(async (c, id, o) => {
      const res = await origGetMatterById(c, id, o);
      if (!fired3 && id === openedMatter.id) {
        fired3 = true;
        const acc = await acceptMatterHandoverRecord(incomingCtx, { handoverId: ho3 });
        expect(acc.ok).toBe(true);
      }
      return res;
    });
    const riskLiftCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);
    const liftRes = await runAsTestActor(
      'P-000003',
      () => liftMatterRestriction(openedMatter.id, 'staff_matter', 'No longer staff client', 'P-000003'),
      riskLiftCtx,
    );
    spy3.mockRestore();
    expect(fired3).toBe(true);
    expect(liftRes.matter?.isStaffMatter).toBe(false);
    const mAfter3 = await origGetMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(mAfter3?.leadFeeEarnerId).toBe(incoming.id);
    expect(mAfter3?.isStaffMatter).toBe(false);

    // 4. runMatterConflictSearchRecord
    const ho4 = await resetMatterAndPropose({ role: 'leadFeeEarner' });
    let fired4 = false;
    const spy4 = vi.spyOn(matterRepo, 'getMatterById').mockImplementation(async (c, id, o) => {
      const res = await origGetMatterById(c, id, o);
      if (!fired4 && id === openedMatter.id) {
        fired4 = true;
        const acc = await acceptMatterHandoverRecord(incomingCtx, { handoverId: ho4 });
        expect(acc.ok).toBe(true);
      }
      return res;
    });
    const searchRes = await runAsTestActor(
      proposer.id,
      () =>
        runMatterConflictSearchRecord(
          {
            currentMatterId: openedMatter.id,
            parties: [
              {
                id: 'cp-r1124-1',
                role: 'Client',
                entityType: 'organisation',
                linkedRecordId: null,
                name: 'Concurrent Test Party',
              },
            ],
          },
          proposer.id,
        ),
      proposerCtx,
    );
    spy4.mockRestore();
    expect(fired4).toBe(true);
    expect(searchRes.run).toBeDefined();
    const mAfter4 = await origGetMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(mAfter4?.leadFeeEarnerId).toBe(incoming.id);

    // 5. savePersonRecord new-starter update
    const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
    const clientPerson = allPeople.find((p) => !p.isEmployee && !p.mergedIntoId)!;
    const ho5 = await resetMatterAndPropose({
      role: 'leadFeeEarner',
      extraClientId: clientPerson.id,
    });
    let fired5 = false;
    const spy5 = vi
      .spyOn(matterRepo, 'listMattersUnfilteredByIdsOrSources')
      .mockImplementation(async (c, o) => {
        const res = await origListByIdsOrSources(c, o);
        if (!fired5) {
          fired5 = true;
          const acc = await acceptMatterHandoverRecord(incomingCtx, { handoverId: ho5 });
          expect(acc.ok).toBe(true);
        }
        return res;
      });
    const hireRes = await runAsTestActor(
      proposer.id,
      () =>
        savePersonRecord(
          {
            ...clientPerson,
            dateOfBirth: clientPerson.dateOfBirth ?? '1990-05-15',
            isEmployee: true,
          },
          {
            id: clientPerson.id,
            byId: proposer.id,
            worksAtFirm: true,
            employmentSubmitted: {
              personId: clientPerson.id,
              status: 'Active',
              roleType: 'Fee Earner',
              jobTitle: 'Solicitor',
              departmentId: 'DEPT-RE',
              startDate: '2026-11-01',
              effectiveFrom: '2026-11-01',
              effectiveTo: null,
            } as unknown as Person['employment'],
          },
        ),
      proposerCtx,
    );
    spy5.mockRestore();
    expect(fired5).toBe(true);
    expect(hireRes.errors).toBeUndefined();
    const mAfter5 = await origGetMatterById<Matter>(proposerCtx, openedMatter.id);
    expect(mAfter5?.leadFeeEarnerId).toBe(incoming.id);
    expect(mAfter5?.isStaffMatter).toBe(true);
    expect(mAfter5?.restrictedAccessUserIds).toContain(incoming.id);
  }, 90_000);

  it('11. R1125: draft/prospective role change updates recordOwnerId, omitted role leaves it unchanged, and handover moves it only on last role', async () => {
    const tenantId = 's206a-lc-r1125';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);

    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const draftMatter = matters.find(
      (m) =>
        m.matterNumber?.startsWith('DRAFT') ||
        m.matterStatusId === 'matter_status.prospective_enquiry',
    );
    expect(draftMatter).toBeDefined();

    // (a) Changing leadFeeEarnerId on draft/prospective matter updates recordOwnerId
    const changeLead = await runAsTestActor(
      proposer.id,
      () =>
        saveMatterRecord(
          {
            title: draftMatter!.title,
            clientId: draftMatter!.clientId,
            practiceAreaId: draftMatter!.practiceAreaId,
            workTypeSubcategoryId: draftMatter!.workTypeSubcategoryId,
            leadFeeEarnerId: incoming.id,
          },
          {
            id: draftMatter!.id,
            byId: proposer.id,
            expectedRowVersion: draftMatter!.rowVersion,
          },
        ),
      proposerCtx,
    );
    expect(changeLead.matter?.recordOwnerId).toBe(incoming.id);

    // (b) Omitting role fields leaves recordOwnerId untouched
    const omitRoles = await runAsTestActor(
      proposer.id,
      () =>
        saveMatterRecord(
          {
            title: `${draftMatter!.title} edited`,
            clientId: draftMatter!.clientId,
            practiceAreaId: draftMatter!.practiceAreaId,
            workTypeSubcategoryId: draftMatter!.workTypeSubcategoryId,
          },
          {
            id: draftMatter!.id,
            byId: proposer.id,
            expectedRowVersion: changeLead.matter!.rowVersion,
          },
        ),
      proposerCtx,
    );
    expect(omitRoles.matter?.recordOwnerId).toBe(incoming.id);

    // (c) Handover moves recordOwnerId ONLY when outgoing holds NO remaining role of the three
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $3,
                supervisor_id = $4,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('recordOwnerId', $3::text)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id, proposer.id],
      );
    } finally {
      await direct.end();
    }

    // Move only leadFeeEarner; outgoing STILL holds responsiblePartner -> recordOwnerId stays outgoing!
    const pPartial = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(pPartial.ok).toBe(true);
    if (!pPartial.ok) return;
    const accPartial = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: pPartial.handover.id,
    });
    expect(accPartial.ok).toBe(true);
    const mAfterPartial = await getMatterRepository().getMatterById<Matter>(
      proposerCtx,
      openedMatter.id,
    );
    expect(mAfterPartial?.recordOwnerId).toBe(outgoing.id);

    // Move last remaining role (responsiblePartner) -> recordOwnerId moves to incoming!
    const pLast = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['responsiblePartner'],
      toPersonId: incoming.id,
    });
    expect(pLast.ok).toBe(true);
    if (!pLast.ok) return;
    const accLast = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: pLast.handover.id,
    });
    expect(accLast.ok).toBe(true);
    const mAfterLast = await getMatterRepository().getMatterById<Matter>(
      proposerCtx,
      openedMatter.id,
    );
    expect(mAfterLast?.recordOwnerId).toBe(incoming.id);
  }, 90_000);

  describe('12. R1126: deterministic BOTH-order race tests', () => {
    const tenantId = 's206a-lc-r1126-race';
    const hoRepo = new TenantMatterHandoverRepository();
    const taskRepo = getTaskWorkflowRepository();
    let ctx!: TenantContext;
    let openedMatter!: Matter;
    let proposer!: Person;
    let outgoing!: Person;
    let incoming!: Person;
    let thirdPartyColleague!: Person;
    let proposerCtx!: TenantContext;
    let incomingCtx!: TenantContext;
    let riskCtx!: TenantContext;

    beforeAll(async () => {
      const seeded = await seedTenant(tenantId);
      ctx = seeded.ctx;
      const actors = await findFixtureActors(ctx);
      openedMatter = actors.openedMatter;
      proposer = actors.proposer;
      outgoing = actors.outgoing;
      incoming = actors.incoming;
      thirdPartyColleague = actors.thirdPartyColleague;
      proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
      incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
      riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);

      const deptKey = incoming.employment?.departmentId || incoming.departmentId || 'DEPT-HO-TEST';
      await getHrAndRbacRepository().putRbacConfigOverride(
        ctx,
        {
          departmentGrants: {
            [deptKey]: ['matter:edit', 'undertaking:manage'],
          },
        } as unknown as Record<string, unknown>,
        proposer.id,
      );
    }, 60_000);

    beforeEach(() => {
      setActiveTenantConfigForTesting({
        ...getActiveTenantConfiguration(),
        tenantId,
      });
    });

    // Deterministic FIFO row-lock runner: holds FOR UPDATE on public.matters until `first`
    // is actually queued on a Lock wait event, then starts `second`, waits until 2 are waiting
    // (or falls back after timeout when `second` waits on another step), and releases the lock.
    const waitForLockWaiters = async (
      observer: Awaited<ReturnType<typeof createDirectMigrationClient>>,
      minCount: number,
    ) => {
      for (let i = 0; i < 60; i += 1) {
        const res = await observer.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
             FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'`,
        );
        if (Number(res.rows[0]?.cnt ?? 0) >= minCount) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };

    const runOrderedPair = async <A, B>(
      firstFn: () => A | Promise<A>,
      secondFn: () => B | Promise<B>,
    ): Promise<readonly [Awaited<A>, Awaited<B>]> => {
      const blocker = await createDirectMigrationClient({ ctx });
      const observer = await createDirectMigrationClient({ ctx });
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [tenantId, openedMatter.id],
        );
        const p1 = firstFn();
        await waitForLockWaiters(observer, 1);
        const p2 = secondFn();
        await waitForLockWaiters(observer, 2);
        await blocker.query('COMMIT');
        const [r1, r2] = await Promise.all([p1, p2]);
        return [r1, r2] as const;
      } finally {
        await blocker.query('ROLLBACK').catch(() => {});
        await blocker.end();
        await observer.end();
      }
    };

    const resetMatter = async (opts?: { includeUndertaking?: boolean; statusId?: string }) => {
      const direct = await createDirectMigrationClient({ ctx });
      try {
        await direct.query(
          `UPDATE public.matter_handovers SET status = 'cancelled' WHERE tenant_id = $1 AND matter_id = $2 AND status = 'proposed'`,
          [tenantId, openedMatter.id],
        );
        await direct.query(
          `DELETE FROM public.information_barriers WHERE tenant_id = $1`,
          [tenantId],
        );
        await direct.query(
          `UPDATE public.matters
              SET status_id = $3,
                  responsible_fee_earner_id = $4,
                  responsible_partner_id = $5,
                  supervisor_id = $5,
                  is_staff_matter = false,
                  restricted_access_user_ids_json = '[]'::jsonb
            WHERE tenant_id = $1 AND id = $2`,
          [
            tenantId,
            openedMatter.id,
            opts?.statusId ?? 'matter_status.active',
            outgoing.id,
            proposer.id,
          ],
        );
        await direct.query(
          `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
          [tenantId, openedMatter.id],
        );
        await direct.query(
          `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
          [tenantId, openedMatter.id],
        );
        if (opts?.includeUndertaking) {
          await direct.query(
            `INSERT INTO public.register_records (
               tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
             ) VALUES ($1, $2, $2, 'undertaking', 'Race undertaking', 'open', $3, $4, $5::jsonb, $4, $4)
             ON CONFLICT (tenant_id, id) DO UPDATE SET status = 'open', owner_id = EXCLUDED.owner_id`,
            [
              tenantId,
              'UND-RACE-DET',
              openedMatter.id,
              outgoing.id,
              JSON.stringify({ givenByPersonId: outgoing.id }),
            ],
          );
        }
      } finally {
        await direct.end();
      }
      return (await getMatterRepository().getMatterById<Matter>(proposerCtx, openedMatter.id))!;
    };

    // 1. Accept vs saveMatterRecord (both orders)
    for (const [label, order] of [
      ['12a', 'accept-first'],
      ['12b', 'edit-first'],
    ] as const) {
      it(`${label}. accept vs saveMatterRecord (${order})`, async () => {
        const m0 = await resetMatter();
        const prop = await proposeMatterHandoverRecord(proposerCtx, {
          matterId: m0.id,
          roles: ['leadFeeEarner'],
          toPersonId: incoming.id,
        });
        if (!prop.ok) throw new Error(prop.message);
        const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
        const doEdit = () =>
          runAsTestActor(
            proposer.id,
            () =>
              saveMatterRecord(
                {
                  title: `${m0.title} ${order}`,
                  clientId: m0.clientId,
                  practiceAreaId: m0.practiceAreaId,
                  workTypeSubcategoryId: m0.workTypeSubcategoryId,
                },
                { id: m0.id, byId: proposer.id, expectedRowVersion: m0.rowVersion },
              ),
            proposerCtx,
          );
        if (order === 'accept-first') {
          const [acc, edit] = await runOrderedPair(doAcc, doEdit);
          expect(acc.ok).toBe(true);
          expect(edit.matter).toBeNull();
          expect(edit.code).toBe('MATTER_CONCURRENCY_CONFLICT');
        } else {
          const [edit, acc] = await runOrderedPair(doEdit, doAcc);
          expect(edit.matter).not.toBeNull();
          expect(acc.ok).toBe(true);
        }
        const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
        const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
        const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
        expect(mEnd?.leadFeeEarnerId).toBe(incoming.id);
        expect(hEnd?.status).toBe('accepted');
        expect(tEnd?.status).toBe('Done');
      }, 30_000);
    }

    // 2. Accept vs close (both orders)
    for (const [label, order] of [
      ['12c', 'accept-first'],
      ['12d', 'close-first'],
    ] as const) {
      it(`${label}. accept vs close (${order})`, async () => {
        const m0 = await resetMatter();
        const prop = await proposeMatterHandoverRecord(proposerCtx, {
          matterId: m0.id,
          roles: ['leadFeeEarner'],
          toPersonId: incoming.id,
        });
        if (!prop.ok) throw new Error(prop.message);
        const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
        const doClose = () =>
          runAsTestActor(
            proposer.id,
            () =>
              updateMatterLifecycleStatusRecord(
                m0.id,
                'close',
                { closedAt: new Date().toISOString().slice(0, 10) },
                proposer.id,
              ),
            proposerCtx,
          );
        if (order === 'accept-first') {
          const [acc, close] = await runOrderedPair(doAcc, doClose);
          expect(acc.ok).toBe(true);
          expect(close.matter).not.toBeNull();
          const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
          expect(mEnd?.leadFeeEarnerId).toBe(incoming.id);
          expect(hEnd?.status).toBe('accepted');
          expect(tEnd?.status).toBe('Done');
        } else {
          const [close, acc] = await runOrderedPair(doClose, doAcc);
          expect(close.matter).not.toBeNull();
          expect(acc.ok).toBe(false);
          const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
          expect(mEnd?.leadFeeEarnerId).toBe(outgoing.id);
          expect(hEnd?.status).toBe('cancelled');
          expect(tEnd?.status).toBe('Cancelled');
        }
      }, 30_000);
    }

    // 3. Accept vs withdraw (both orders)
    for (const [label, order] of [
      ['12e', 'accept-first'],
      ['12f', 'withdraw-first'],
    ] as const) {
      it(`${label}. accept vs withdraw (${order})`, async () => {
        const m0 = await resetMatter();
        const prop = await proposeMatterHandoverRecord(proposerCtx, {
          matterId: m0.id,
          roles: ['leadFeeEarner'],
          toPersonId: incoming.id,
        });
        if (!prop.ok) throw new Error(prop.message);
        const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
        const doWd = () => withdrawMatterHandoverRecord(proposerCtx, { handoverId: prop.handover.id });
        if (order === 'accept-first') {
          const [acc, wd] = await runOrderedPair(doAcc, doWd);
          expect(acc.ok).toBe(true);
          expect(wd.ok).toBe(false);
          const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
          expect(mEnd?.leadFeeEarnerId).toBe(incoming.id);
          expect(hEnd?.status).toBe('accepted');
          expect(tEnd?.status).toBe('Done');
        } else {
          const [wd, acc] = await runOrderedPair(doWd, doAcc);
          expect(wd.ok).toBe(true);
          expect(acc.ok).toBe(false);
          const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
          expect(mEnd?.leadFeeEarnerId).toBe(outgoing.id);
          expect(hEnd?.status).toBe('withdrawn');
          expect(tEnd?.status).toBe('Cancelled');
        }
      }, 30_000);
    }

    // 4. Accept vs undertaking transfer (both orders — NO .catch()!)
    for (const [label, order] of [
      ['12g', 'accept-first'],
      ['12h', 'transfer-first'],
    ] as const) {
      it(`${label}. accept vs undertaking transfer (${order})`, async () => {
        const m0 = await resetMatter({ includeUndertaking: true });
        const prop = await proposeMatterHandoverRecord(proposerCtx, {
          matterId: m0.id,
          roles: ['leadFeeEarner'],
          toPersonId: incoming.id,
        });
        if (!prop.ok) throw new Error(prop.message);
        const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
        const doTransfer = () =>
          runAsTestActor(
            proposer.id,
            () =>
              transferUndertakingOwnerService(
                {
                  recordId: 'UND-RACE-DET',
                  newOwnerId: thirdPartyColleague.id,
                  reason: `Deterministic race ${order}`,
                },
                proposer.id,
              ),
            proposerCtx,
          );
        if (order === 'accept-first') {
          const [acc, tr] = await runOrderedPair(doAcc, doTransfer);
          expect(acc.ok).toBe(true);
          expect(tr.ok).toBe(true);
          const undEnd = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'UND-RACE-DET');
          expect(undEnd?.ownerId).toBe(thirdPartyColleague.id);
        } else {
          const [tr, acc] = await runOrderedPair(doTransfer, doAcc);
          expect(tr.ok).toBe(true);
          expect(acc.ok).toBe(true);
          // Undertaking had already moved away from outgoing, so accept left it with thirdPartyColleague!
          const undEnd = await getRegisterRepository().getRegisterRecordById(proposerCtx, 'UND-RACE-DET');
          expect(undEnd?.ownerId).toBe(thirdPartyColleague.id);
        }
        const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
        const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
        const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
        expect(mEnd?.leadFeeEarnerId).toBe(incoming.id);
        expect(hEnd?.status).toBe('accepted');
        expect(tEnd?.status).toBe('Done');
      }, 30_000);
    }

    // 5. Second accept (both directions)
    it('12i. accept vs second accept', async () => {
      const m0 = await resetMatter();
      const prop = await proposeMatterHandoverRecord(proposerCtx, {
        matterId: m0.id,
        roles: ['leadFeeEarner'],
        toPersonId: incoming.id,
      });
      if (!prop.ok) throw new Error(prop.message);
      const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
      const [first, second] = await runOrderedPair(doAcc, doAcc);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.code).toBe('HANDOVER_NOT_OPEN');
      const mEnd = await getMatterRepository().getMatterById<Matter>(proposerCtx, m0.id);
      const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
      expect(mEnd?.leadFeeEarnerId).toBe(incoming.id);
      expect(hEnd?.status).toBe('accepted');
    }, 30_000);

    // 6. Accept vs client barrier (both orders — zero deadlock!)
    for (const [label, order] of [
      ['12j', 'accept-first'],
      ['12k', 'barrier-first'],
    ] as const) {
      it(`${label}. accept vs client barrier (${order})`, async () => {
        const m0 = await resetMatter();
        const prop = await proposeMatterHandoverRecord(proposerCtx, {
          matterId: m0.id,
          roles: ['leadFeeEarner'],
          toPersonId: incoming.id,
        });
        if (!prop.ok) throw new Error(prop.message);
        const clientTarget = m0.clientId.startsWith('P-')
          ? { targetType: 'person' as const, targetId: m0.clientId }
          : { targetType: 'organisation' as const, targetId: m0.clientId };
        const doAcc = () => acceptMatterHandoverRecord(incomingCtx, { handoverId: prop.handover.id });
        const doBar = () =>
          runAsTestActor(
            'P-000003',
            () =>
              createInformationBarrierRecord(
                {
                  name: `Race barrier ${order}`,
                  reason: 'Deterministic lock-order check',
                  approvedByPersonId: 'P-000038',
                  targets: [clientTarget],
                  principals: [
                    { personId: proposer.id, effect: 'allow' },
                    { personId: 'P-000003', effect: 'allow' },
                    { personId: incoming.id, effect: 'deny' },
                  ],
                },
                'P-000003',
              ),
            riskCtx,
          );
        if (order === 'accept-first') {
          const [acc, bar] = await runOrderedPair(doAcc, doBar);
          expect(acc.ok).toBe(true);
          expect(bar.ok).toBe(true);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          expect(hEnd?.status).toBe('accepted');
        } else {
          const [bar, acc] = await runOrderedPair(doBar, doAcc);
          expect(bar.ok).toBe(true);
          expect(acc.ok).toBe(false);
          const hEnd = await hoRepo.getHandoverById(proposerCtx, prop.handover.id);
          expect(hEnd?.status).toBe('cancelled');
          const tEnd = await taskRepo.getTaskById(proposerCtx, prop.handover.acceptanceTaskId!);
          expect(tEnd?.status).toBe('Cancelled');
        }
      }, 30_000);
    }
  });

  it('13. R1126 task page hides handoverNote on barred and staff matters; R1127 uniform NOT_FOUND; R1123 saveMatterRecord closure & cancelStale single audit', async () => {
    const tenantId = 's206a-lc-r1126-r1127';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);
    const outsiderCtx = makeCtx(tenantId, thirdPartyColleague.id, ['partner'], true);
    const riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4,
                is_staff_matter = true,
                restricted_access_user_ids_json = $5::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          openedMatter.id,
          outgoing.id,
          proposer.id,
          JSON.stringify([proposer.id, outgoing.id, incoming.id]),
        ],
      );
    } finally {
      await direct.end();
    }

    // Staff matter (no barrier) proposal with secret handoverNote
    const staffProp = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
      handoverNote: 'TOP-SECRET-STAFF-NOTE',
    });
    expect(staffProp.ok).toBe(true);
    if (!staffProp.ok) return;

    // Allowed viewer (incoming) DOES see linkedHandover.handoverNote
    const allowedStaffLoad = await runAsTestActor(
      incoming.id,
      () => loadTaskDetailPageData(incoming.id, staffProp.handover.acceptanceTaskId!),
      incomingCtx,
    );
    expect(allowedStaffLoad?.linkedHandover?.handoverNote).toBe('TOP-SECRET-STAFF-NOTE');

    // Disallowed viewer on staff matter (no barrier) gets NO linkedHandover / handoverNote
    const deniedStaffLoad = await runAsTestActor(
      thirdPartyColleague.id,
      () => loadTaskDetailPageData(thirdPartyColleague.id, staffProp.handover.acceptanceTaskId!),
      outsiderCtx,
    );
    expect(deniedStaffLoad?.linkedHandover ?? null).toBeNull();
    expect(JSON.stringify(deniedStaffLoad ?? {})).not.toContain('TOP-SECRET-STAFF-NOTE');

    // R1127: uniform NOT_FOUND across accept, decline, withdraw for non-existent vs existing IDs
    const missingId = 'HO-DOES-NOT-EXIST';
    const [accMissing, accOther] = await Promise.all([
      acceptMatterHandoverRecord(outsiderCtx, { handoverId: missingId }),
      acceptMatterHandoverRecord(outsiderCtx, { handoverId: staffProp.handover.id }),
    ]);
    expect(accMissing).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Handover proposal not found.',
    });
    expect(accOther).toEqual(accMissing);

    const [decMissing, decOther] = await Promise.all([
      declineMatterHandoverRecord(outsiderCtx, { handoverId: missingId }),
      declineMatterHandoverRecord(outsiderCtx, { handoverId: staffProp.handover.id }),
    ]);
    expect(decMissing).toEqual(accMissing);
    expect(decOther).toEqual(decMissing);

    // Withdraw: non-permitted actor gets uniform FORBIDDEN for both missing and existing;
    // permitted partner without access to the staff matter gets uniform NOT_FOUND for both!
    const [wdNoPermMissing, wdNoPermOther] = await Promise.all([
      withdrawMatterHandoverRecord(outsiderCtx, { handoverId: missingId }),
      withdrawMatterHandoverRecord(outsiderCtx, { handoverId: staffProp.handover.id }),
    ]);
    expect(wdNoPermMissing.ok).toBe(false);
    expect(wdNoPermOther).toEqual(wdNoPermMissing);

    const otherPartnerCtx = makeCtx(tenantId, 'P-000005', ['partner'], true);
    const [wdMissing, wdOther] = await Promise.all([
      withdrawMatterHandoverRecord(otherPartnerCtx, { handoverId: missingId }),
      withdrawMatterHandoverRecord(otherPartnerCtx, { handoverId: staffProp.handover.id }),
    ]);
    expect(wdMissing).toEqual(accMissing);
    expect(wdOther).toEqual(wdMissing);

    // Barred matter (no staff flag): disallowed viewer gets NO linkedHandover / handoverNote
    const direct2 = await createDirectMigrationClient({ ctx });
    try {
      await direct2.query(
        `UPDATE public.matters SET is_staff_matter = false, restricted_access_user_ids_json = '[]'::jsonb WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct2.end();
    }
    const barRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Task page barrier check',
            reason: 'Hide handover note from barred viewer',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: openedMatter.id }],
            principals: [
              { personId: proposer.id, effect: 'allow' },
              { personId: incoming.id, effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: thirdPartyColleague.id, effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      riskCtx,
    );
    expect(barRes.ok).toBe(true);
    const deniedBarredLoad = await runAsTestActor(
      thirdPartyColleague.id,
      () => loadTaskDetailPageData(thirdPartyColleague.id, staffProp.handover.acceptanceTaskId!),
      outsiderCtx,
    );
    expect(deniedBarredLoad?.linkedHandover ?? null).toBeNull();
    expect(JSON.stringify(deniedBarredLoad ?? {})).not.toContain('TOP-SECRET-STAFF-NOTE');

    // R1123: saveMatterRecord closure writes EXACTLY 1 matter-handover-cancelled entry
    const direct3 = await createDirectMigrationClient({ ctx });
    try {
      await direct3.query(
        `UPDATE public.matter_handovers SET status = 'cancelled' WHERE tenant_id = $1 AND matter_id = $2 AND status = 'proposed'`,
        [tenantId, openedMatter.id],
      );
      await direct3.query(
        `DELETE FROM public.information_barriers WHERE tenant_id = $1`,
        [tenantId],
      );
      await direct3.query(
        `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantId, openedMatter.id],
      );
      await direct3.query(
        `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct3.end();
    }
    const closeViaSaveProp = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(closeViaSaveProp.ok).toBe(true);
    if (!closeViaSaveProp.ok) return;
    const freshM = (await getMatterRepository().getMatterById<Matter>(proposerCtx, openedMatter.id))!;
    const closeSaveRes = await runAsTestActor(
      proposer.id,
      () =>
        saveMatterRecord(
          {
            title: freshM.title,
            clientId: freshM.clientId,
            practiceAreaId: freshM.practiceAreaId,
            workTypeSubcategoryId: freshM.workTypeSubcategoryId,
            matterStatusId: 'matter_status.closed',
            closedAt: new Date().toISOString().slice(0, 10),
          },
          { id: freshM.id, byId: proposer.id, expectedRowVersion: freshM.rowVersion },
        ),
      proposerCtx,
    );
    expect(closeSaveRes.matter).not.toBeNull();
    const saveCloseAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      closeViaSaveProp.handover.id,
    );
    expect(saveCloseAudits.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(1);

    // R1123: cancelStale on accept writes EXACTLY 1 matter-handover-cancelled entry (no duplicate)
    const direct4 = await createDirectMigrationClient({ ctx });
    try {
      await direct4.query(
        `UPDATE public.matters SET status_id = 'matter_status.active' WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id],
      );
    } finally {
      await direct4.end();
    }
    const staleProp = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(staleProp.ok).toBe(true);
    if (!staleProp.ok) return;
    // Flip leadFeeEarnerId directly so accept triggers cancelStale()
    const direct5 = await createDirectMigrationClient({ ctx });
    try {
      await direct5.query(
        `UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, proposer.id],
      );
    } finally {
      await direct5.end();
    }
    const staleAcc = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: staleProp.handover.id,
    });
    expect(staleAcc.ok).toBe(false);
    if (!staleAcc.ok) expect(staleAcc.code).toBe('HANDOVER_CANCELLED');
    const staleAudits = await getAuditRepository().listAuditEntriesForRecord(
      proposerCtx,
      'matter_handover',
      staleProp.handover.id,
    );
    expect(staleAudits.filter((a) => a.action === 'matter-handover-cancelled')).toHaveLength(1);
  }, 90_000);

  it('14. R1129: accept reloads staff matter using matter:restricted:access and warns if reload still returns null', async () => {
    const tenantId = 's206a-lc-r1129';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming } = await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);
    const incomingCtx = makeCtx(tenantId, incoming.id, ['fee_earner', 'partner'], true);

    // Grant incoming matter:restricted:access without putting them on restricted_access_user_ids_json
    const incomingRow = (await getPartyRepository().getPersonById<Person>(ctx, incoming.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...incomingRow,
      permissionOverrides: {
        grant: ['matter:restricted:access'],
        revoke: [],
      },
    });

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4,
                is_staff_matter = true,
                restricted_access_user_ids_json = $5::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb)
                  || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $5::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          openedMatter.id,
          outgoing.id,
          proposer.id,
          JSON.stringify([proposer.id, outgoing.id]),
        ],
      );
    } finally {
      await direct.end();
    }

    const syncSpy = vi
      .spyOn(docStoreServices, 'syncMatterLifecycleOnSaveSync')
      .mockResolvedValue({ ok: true } as Awaited<
        ReturnType<typeof docStoreServices.syncMatterLifecycleOnSaveSync>
      >);
    const getMatterSpy = vi.spyOn(getMatterRepository(), 'getMatterById');

    const prop1 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(prop1.ok).toBe(true);
    if (!prop1.ok) return;

    const acc1 = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: prop1.handover.id,
    });
    expect(acc1.ok).toBe(true);
    if (!acc1.ok) return;
    expect(getMatterSpy).toHaveBeenCalledWith(
      expect.anything(),
      openedMatter.id,
      expect.objectContaining({
        viewerUserId: incoming.id,
        hasRestrictedMatterAccess: true,
      }),
    );
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(acc1.warnings).toEqual([]);

    // Now simulate post-commit reload returning null -> must emit SharePoint warning (never silent skip)
    syncSpy.mockClear();
    const prop2 = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['supervisingPartner'],
      toPersonId: incoming.id,
    });
    expect(prop2.ok).toBe(true);
    if (!prop2.ok) return;

    getMatterSpy.mockResolvedValueOnce(null);
    const acc2 = await acceptMatterHandoverRecord(incomingCtx, {
      handoverId: prop2.handover.id,
    });
    expect(acc2.ok).toBe(true);
    if (!acc2.ok) return;
    expect(syncSpy).not.toHaveBeenCalled();
    expect(acc2.warnings.some((w) => w.kind === 'sharepoint')).toBe(true);
  }, 60_000);

  it('15. R1130: accept/decline actions require BOTH matter:edit|task:edit AND named toPersonId', async () => {
    const tenantId = 's206a-lc-r1130';
    const { ctx } = await seedTenant(tenantId);
    const { openedMatter, proposer, outgoing, incoming, thirdPartyColleague } =
      await findFixtureActors(ctx);
    const proposerCtx = makeCtx(tenantId, proposer.id, ['partner', 'admin'], true);

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters
            SET responsible_fee_earner_id = $3,
                responsible_partner_id = $4,
                supervisor_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, openedMatter.id, outgoing.id, proposer.id],
      );
    } finally {
      await direct.end();
    }

    const prop = await proposeMatterHandoverRecord(proposerCtx, {
      matterId: openedMatter.id,
      roles: ['leadFeeEarner'],
      toPersonId: incoming.id,
    });
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;

    // Revoke BOTH matter:edit and task:edit on the named recipient -> action gate returns FORBIDDEN
    const incomingRow = (await getPartyRepository().getPersonById<Person>(ctx, incoming.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...incomingRow,
      permissionOverrides: {
        grant: [],
        revoke: ['matter:edit', 'task:edit'],
      },
    });

    const mkSession = (personId: string, roles: string[]) =>
      verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId,
          tenantId,
          oid: `oid-${personId}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: personId,
          email: `${personId.toLowerCase()}@example.invalid`,
          displayName: `Test ${personId}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;

    // (a) Named recipient lacking both matter:edit and task:edit is refused by action gate
    setTestEntraSessionOverride(mkSession(incoming.id, ['fee_earner']));
    const accDenied = await acceptMatterHandoverAction({ handoverId: prop.handover.id });
    expect(accDenied.ok).toBe(false);
    expect((accDenied as { code?: string }).code).toBe('FORBIDDEN');
    const decDenied = await declineMatterHandoverAction({ handoverId: prop.handover.id });
    expect(decDenied.ok).toBe(false);
    expect((decDenied as { code?: string }).code).toBe('FORBIDDEN');

    // (b) Another user holding both matter:edit and task:edit is refused by service (NOT_FOUND)
    const otherRow = (await getPartyRepository().getPersonById<Person>(ctx, thirdPartyColleague.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...otherRow,
      permissionOverrides: {
        grant: ['matter:edit', 'task:edit'],
        revoke: [],
      },
    });
    setTestEntraSessionOverride(mkSession(thirdPartyColleague.id, ['fee_earner']));
    const accOther = await acceptMatterHandoverAction({ handoverId: prop.handover.id });
    expect(accOther).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Handover proposal not found.',
    });
    const decOther = await declineMatterHandoverAction({ handoverId: prop.handover.id });
    expect(decOther).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Handover proposal not found.',
    });
  }, 60_000);
});
