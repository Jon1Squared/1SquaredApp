import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMatterHandoverRepository,
  TenantMigrationRunner,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getCatalogueRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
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
  filterVisibleHandoverItemsInTx,
  proposeMatterHandoverRecord,
} from '@/server/matterHandoverServices';
import { reassignLeaverOwnedRecords } from '@/server/leaverHandoverServices';
import {
  saveMatterRecord,
  updateMatterLifecycleStatusRecord,
} from '@/server/services';
import {
  createInformationBarrierRecord,
  listAuditEntriesForRecord,
} from '@/server/informationBarrierServices';
import { transferUndertakingOwnerService } from '@/server/undertakingServices';
import {
  createDefaultEmploymentRecord,
  filterEmployeesForMatterDepartment,
} from '@/domain/employment';
import { isActionDenied } from '@/domain/actionResult';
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
    correlationId: `corr-s206b-${tenantId}-${actorId}`,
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

async function markPersonAsLeaver(ctx: TenantContext, personId: string) {
  const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
  const target = allPeople.find((p) => p.id === personId)!;
  const employment = {
    ...(target.employment ??
      createDefaultEmploymentRecord({
        person: target,
        allPeople,
        byId: 'P-000001',
        status: 'Leaver',
      })),
    status: 'Leaver' as const,
  };
  await getPartyRepository().putPerson(ctx, { ...target, employment });
  return target;
}

describe('S2-06b Commit 3: Unified leaver handover transaction (R1128, R1131-R1133, R1137)', () => {
  afterEach(() => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
    vi.restoreAllMocks();
  });

  async function findActors(ctx: TenantContext) {
    const [matters, people, values] = await Promise.all([
      getMatterRepository().listAllMattersUnfiltered<Matter>(ctx),
      getPartyRepository().listAllPeople<Person>(ctx),
      getCatalogueRepository().listAllChoiceValues<ChoiceValue>(ctx),
    ]);
    const activeStatusId =
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'active')?.id ??
      'matter_status.active';
    const closedStatusId =
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'closed')?.id ??
      'matter_status.closed';
    const archivedStatusId =
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'archived')?.id ??
      'matter_status.archived';
    const abortedStatusId =
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'aborted')?.id ??
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'aborted_lost')?.id ??
      'matter_status.aborted';
    const completedStatusId =
      values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'completed')?.id ??
      'matter_status.completed';
    const employees = people.filter(
      (p) => p.isEmployee && !p.mergedIntoId && p.employment?.status !== 'Leaver',
    );
    const runner = employees.find((p) => p.id === 'P-000001') ?? employees[0]!;
    const leaver = employees.find((p) => p.id === 'P-000002') ?? employees[1]!;
    const recipient = employees.find((p) => p.id === 'P-000004') ?? employees[2]!;
    const altRecipient = employees.find((p) => p.id === 'P-000010') ?? employees[3]!;
    const openMatters = matters.filter(
      (m) =>
        m.matterStatusId === activeStatusId &&
        !m.isStaffMatter &&
        !m.hasEthicalWall,
    );
    return {
      runner,
      leaver,
      recipient,
      altRecipient,
      openMatters,
      activeStatusId,
      closedStatusId,
      archivedStatusId,
      abortedStatusId,
      completedStatusId,
      people,
      values,
    };
  }

  it('1. leaves closed/archived/aborted matters untouched, moves completed & team/relationship/recordOwner-only matters, and still moves open children on closed matters (R1133)', async () => {
    const tenantId = 's206b-c3-statuses';
    const { ctx } = await seedTenant(tenantId);
    const fix = await findActors(ctx);
    await markPersonAsLeaver(ctx, fix.leaver.id);
    const runnerCtx = makeCtx(tenantId, fix.runner.id, ['partner', 'admin'], true);

    const [mClosed, mArchived, mAborted, mCompleted, mTeamOnly] = fix.openMatters;
    expect(mTeamOnly).toBeDefined();
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters SET status_id = $3, responsible_fee_earner_id = $4 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mClosed!.id, fix.closedStatusId, fix.leaver.id],
      );
      await direct.query(
        `UPDATE public.matters SET status_id = $3, responsible_fee_earner_id = $4 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mArchived!.id, fix.archivedStatusId, fix.leaver.id],
      );
      await direct.query(
        `UPDATE public.matters SET status_id = $3, responsible_fee_earner_id = $4 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mAborted!.id, fix.abortedStatusId, fix.leaver.id],
      );
      await direct.query(
        `UPDATE public.matters SET status_id = $3, responsible_fee_earner_id = $4 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mCompleted!.id, fix.completedStatusId, fix.leaver.id],
      );
      // mTeamOnly: leaver is ONLY in opening_record_json (teamMemberIds, relationshipPartnerId, recordOwnerId)
      await direct.query(
        `UPDATE public.matters
            SET responsible_partner_id = $3,
                supervisor_id = $3,
                responsible_fee_earner_id = $3,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb)
                  || jsonb_build_object(
                    'teamMemberIds', jsonb_build_array($4::text, $3::text),
                    'relationshipPartnerId', $4::text,
                    'recordOwnerId', $4::text
                  )
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mTeamOnly!.id, fix.recipient.id, fix.leaver.id],
      );
      // Open task, key date, and undertaking on the CLOSED matter must still move!
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'T-S206B-CLOSED', 'TSK-CL', 'Open task on closed matter', 'To do', $3, jsonb_build_array($3::text),
           jsonb_build_array(jsonb_build_object('recordType', 'matter', 'recordId', $2::text)), '{}'::jsonb, $3, $3
         )`,
        [tenantId, mClosed!.id, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.key_dates (
           tenant_id, id, matter_id, key_date_type_id, category, title, due_date, status, source, team_id,
           responsible_person_ids, verification_json, created_by_id, created_at, updated_by_id, updated_at
         ) VALUES (
           $1, 'KD-S206B-CLOSED', $2, 'kd_type.limitation', 'deadline', 'Open KD on closed matter', '2027-06-01', 'confirmed', 'manual', 'TM-01',
           jsonb_build_array($3::text), '{}'::jsonb, $3, NOW(), $3, NOW()
         )`,
        [tenantId, mClosed!.id, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'UND-S206B-CLOSED', 'UND-CL', 'undertaking', 'Open UND on closed matter', 'open', $2, $3,
           jsonb_build_object('givenByPersonId', $3::text), $3, $3
         )`,
        [tenantId, mClosed!.id, fix.leaver.id],
      );
      // Non-matter (enquiry-linked, matter_id IS NULL) open task, quote, and key date
      await direct.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name, assigned_to_id, received_at, profile_json
         ) VALUES (
           $1, 'ENQ-S206B-NM', 'ENQ-NM', 'Assigned', 'Test', 'Caller', $2, NOW(), '{}'::jsonb
         )`,
        [tenantId, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'T-S206B-NOMATTER', 'TSK-NM', 'Standalone task', 'To do', $2, jsonb_build_array($2::text), '[]'::jsonb, '{}'::jsonb, $2, $2
         )`,
        [tenantId, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.quotes (
           tenant_id, id, quote_reference, status, prepared_by_id, profile_json
         ) VALUES (
           $1, 'Q-S206B-NOMATTER', 'QUO-NM', 'Draft', $2, jsonb_build_object('feeEarnerId', $2::text)
         )`,
        [tenantId, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.key_dates (
           tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title, due_date, status, source, team_id,
           responsible_person_ids, verification_json, created_by_id, created_at, updated_by_id, updated_at
         ) VALUES (
           $1, 'KD-S206B-NOMATTER', NULL, 'ENQ-S206B-NM', 'kd_type.limitation', 'deadline', 'Enquiry KD', '2027-07-01', 'provisional', 'manual', 'TM-01',
           jsonb_build_array($2::text), '{}'::jsonb, $2, NOW(), $2, NOW()
         )`,
        [tenantId, fix.leaver.id],
      );
    } finally {
      await direct.end();
    }

    const res = await runAsTestActor(
      fix.runner.id,
      () => reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id),
      runnerCtx,
    );
    expect(isActionDenied(res)).toBe(false);
    expect(res.handoverId).toBeDefined();
    expect(res.notice).toBe("Records you can't view may also have moved");

    // Leaver header has handover_note = NULL (R1086)
    const header = await new TenantMatterHandoverRepository().getHandoverById(
      runnerCtx,
      res.handoverId!,
    );
    expect(header?.kind).toBe('leaver');
    expect(header?.matterId).toBeNull();
    expect(header?.handoverNote).toBeNull();
    expect(header?.status).toBe('completed');

    // Closed/archived/aborted matters' own fields stay untouched; completed & team-only move!
    const matterRepo = getMatterRepository();
    const afterClosed = await matterRepo.getMatterById<Matter>(runnerCtx, mClosed!.id);
    const afterArchived = await matterRepo.getMatterById<Matter>(runnerCtx, mArchived!.id);
    const afterAborted = await matterRepo.getMatterById<Matter>(runnerCtx, mAborted!.id);
    const afterCompleted = await matterRepo.getMatterById<Matter>(runnerCtx, mCompleted!.id);
    const afterTeamOnly = await matterRepo.getMatterById<Matter>(runnerCtx, mTeamOnly!.id);
    expect(afterClosed?.leadFeeEarnerId).toBe(fix.leaver.id);
    expect(afterArchived?.leadFeeEarnerId).toBe(fix.leaver.id);
    expect(afterAborted?.leadFeeEarnerId).toBe(fix.leaver.id);
    expect(afterCompleted?.leadFeeEarnerId).toBe(fix.recipient.id);
    expect(afterTeamOnly?.teamMemberIds).toContain(fix.recipient.id);
    expect(afterTeamOnly?.teamMemberIds).not.toContain(fix.leaver.id);
    expect(afterTeamOnly?.teamMemberIds.filter((id) => id === fix.recipient.id)).toHaveLength(1);
    expect(afterTeamOnly?.relationshipPartnerId).toBe(fix.recipient.id);
    expect(afterTeamOnly?.recordOwnerId).toBe(fix.recipient.id);

    // Open children on closed matter AND non-matter children all moved; givenByPersonId stays immutable!
    expect((await getTaskWorkflowRepository().getTaskById(runnerCtx, 'T-S206B-CLOSED'))?.assignedPersonId).toBe(fix.recipient.id);
    expect((await getTaskWorkflowRepository().getTaskById(runnerCtx, 'T-S206B-NOMATTER'))?.assignedPersonId).toBe(fix.recipient.id);
    expect((await getKeyDateRepository().getKeyDateById(runnerCtx, 'KD-S206B-CLOSED'))?.responsiblePersonIds).toEqual([fix.recipient.id]);
    expect((await getKeyDateRepository().getKeyDateById(runnerCtx, 'KD-S206B-NOMATTER'))?.responsiblePersonIds).toEqual([fix.recipient.id]);
    const undAfter = await getRegisterRepository().getRegisterRecordById(runnerCtx, 'UND-S206B-CLOSED');
    expect(undAfter?.ownerId).toBe(fix.recipient.id);
    expect((undAfter?.fieldValues as { givenByPersonId?: string })?.givenByPersonId).toBe(fix.leaver.id);
    const qAfter = await getIntakeQuoteRepository().getQuoteById(runnerCtx, 'Q-S206B-NOMATTER');
    expect(qAfter?.feeEarnerId).toBe(fix.recipient.id);

    // Audit on leaver person contains NO count (R1135)
    const leaverAudits = await getAuditRepository().listAuditEntriesForRecord(
      runnerCtx,
      'person',
      fix.leaver.id,
    );
    const reassignAudit = leaverAudits.find((a) => a.field === 'Leaver record reassignment');
    expect(reassignAudit?.newValue).not.toMatch(/\d+ record role/);
  }, 30_000);

  it('2. refuses undertaking transfer without undertaking:manage before moving anything, and supports separate undertakingsToEmployeeId (R1084, R1132)', async () => {
    const tenantId = 's206b-c3-und';
    const { ctx } = await seedTenant(tenantId);
    const fix = await findActors(ctx);
    await markPersonAsLeaver(ctx, fix.leaver.id);
    const runnerCtx = makeCtx(tenantId, fix.runner.id, ['partner', 'admin'], true);

    // Revoke undertaking:manage on main recipient; ensure altRecipient holds it
    const recipRow = (await getPartyRepository().getPersonById<Person>(ctx, fix.recipient.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...recipRow,
      permissionOverrides: { grant: [], revoke: ['undertaking:manage'] },
    });
    const altRow = (await getPartyRepository().getPersonById<Person>(ctx, fix.altRecipient.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...altRow,
      permissionOverrides: { grant: ['undertaking:manage'], revoke: [] },
    });

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'UND-S206B-GATE', 'UND-G', 'undertaking', 'Gated undertaking', 'open', $2, $3,
           jsonb_build_object('givenByPersonId', $3::text), $3, $3
         )`,
        [tenantId, fix.openMatters[0]!.id, fix.leaver.id],
      );
      await direct.query(
        `UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, fix.openMatters[0]!.id, fix.leaver.id],
      );
    } finally {
      await direct.end();
    }

    // Attempt without separate recipient -> refused BEFORE moving matter!
    const denied = await runAsTestActor(
      fix.runner.id,
      () => reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id),
      runnerCtx,
    );
    expect(isActionDenied(denied)).toBe(true);
    expect(
      (await getMatterRepository().getMatterById<Matter>(runnerCtx, fix.openMatters[0]!.id))
        ?.leadFeeEarnerId,
    ).toBe(fix.leaver.id);

    // Retry with separate active undertakingsToEmployeeId holding undertaking:manage -> succeeds!
    const okRes = await runAsTestActor(
      fix.runner.id,
      () =>
        reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id, {
          undertakingsToEmployeeId: fix.altRecipient.id,
        }),
      runnerCtx,
    );
    expect(isActionDenied(okRes)).toBe(false);
    expect(
      (await getMatterRepository().getMatterById<Matter>(runnerCtx, fix.openMatters[0]!.id))
        ?.leadFeeEarnerId,
    ).toBe(fix.recipient.id);
    const undAfter = await getRegisterRepository().getRegisterRecordById(runnerCtx, 'UND-S206B-GATE');
    expect(undAfter?.ownerId).toBe(fix.altRecipient.id);
    expect((undAfter?.fieldValues as { givenByPersonId?: string })?.givenByPersonId).toBe(fix.leaver.id);
  }, 30_000);

  it('3. flags complaint/cdd registers when recipient lacks permission, keeps approval owner_id untouched, and cancels ALL pending internal outbox incl. digests (R1133, R1137)', async () => {
    const tenantId = 's206b-c3-reg-outbox';
    const { ctx } = await seedTenant(tenantId);
    const fix = await findActors(ctx);
    await markPersonAsLeaver(ctx, fix.leaver.id);
    const runnerCtx = makeCtx(tenantId, fix.runner.id, ['partner', 'admin'], true);

    // Revoke cdd:view/cdd:record on recipient so cdd must be flagged_manual
    const recipRow = (await getPartyRepository().getPersonById<Person>(ctx, fix.recipient.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...recipRow,
      permissionOverrides: { grant: [], revoke: ['cdd:view', 'cdd:record', 'register:approve'] },
    });

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'CDD-S206B-FLAG', 'CDD-F', 'cdd', 'Client CDD', 'in_progress', NULL, $2, '{}'::jsonb, $2, $2
         )`,
        [tenantId, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, assigned_approver_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'SO-S206B-APP', 'SO-A', 'sign_off', 'Approval item', 'pending', $2, $3, $4, '{}'::jsonb, $3, $3
         )`,
        [tenantId, fix.openMatters[0]!.id, fix.runner.id, fix.leaver.id],
      );
      // Pending internal digest + pending internal notification + pending client email + sending internal email
      await direct.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id, recipient_person_id,
           recipients_json, subject, text_body, html_body, status
         ) VALUES
           ($1, 'EM-DIGEST-1', 'digest:1', 'notification-digest-daily', 'c-dig', $2, '{"to":["a@example.invalid"]}'::jsonb, 'Digest', 'x', '<p>x</p>', 'pending'),
           ($1, 'EM-CLIENT-1', 'client:1', 'quote.send', 'c-cli', $2, '{"to":["c@example.invalid"]}'::jsonb, 'Quote', 'x', '<p>x</p>', 'pending'),
           ($1, 'EM-SENDING-1', 'sending:1', 'notification.task_assigned', 'c-snd', $2, '{"to":["a@example.invalid"]}'::jsonb, 'Task', 'x', '<p>x</p>', 'sending')`,
        [tenantId, fix.leaver.id],
      );
      await direct.query(
        `INSERT INTO public.teams_activity_outbox (
           tenant_id, id, idempotency_key, recipient_person_id, activity_type, preview_text, deep_link_path, correlation_id, status
         ) VALUES
           ($1, 'TM-DIGEST-1', 'tdigest:1', $2, 'daily_digest', 'Digest', '/tasks', 'c-tdig', 'pending')`,
        [tenantId, fix.leaver.id],
      );
    } finally {
      await direct.end();
    }

    const res = await runAsTestActor(
      fix.runner.id,
      () => reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id),
      runnerCtx,
    );
    expect(isActionDenied(res)).toBe(false);

    // CDD stayed with leaver and was flagged_manual (verify directly via DB row since CDD has viewer checks)
    const cddCheck = await createDirectMigrationClient({ ctx });
    try {
      const cddRow = await cddCheck.query<{ owner_id: string | null }>(
        `SELECT owner_id FROM public.register_records WHERE tenant_id = $1 AND id = 'CDD-S206B-FLAG'`,
        [tenantId],
      );
      expect(cddRow.rows[0]?.owner_id).toBe(fix.leaver.id);
    } finally {
      await cddCheck.end();
    }
    // Approval register kept owner_id = runner and cleared assigned_approver_id (recipient lacks register:approve)
    const soAfter = await getRegisterRepository().getRegisterRecordById(runnerCtx, 'SO-S206B-APP');
    expect(soAfter?.ownerId).toBe(fix.runner.id);
    expect(soAfter?.assignedApproverId).toBeNull();

    const ledger = await new TenantMatterHandoverRepository().listHandoverItems(
      runnerCtx,
      res.handoverId!,
    );
    expect(ledger.some((i) => i.recordId === 'CDD-S206B-FLAG' && i.outcome === 'flagged_manual')).toBe(true);
    expect(ledger.some((i) => i.recordId === 'SO-S206B-APP' && i.outcome === 'flagged_manual')).toBe(true);

    // Pending internal digest (email & Teams) cancelled; client email & sending row untouched!
    const directCheck = await createDirectMigrationClient({ ctx });
    try {
      const emStatuses = await directCheck.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.email_outbox WHERE tenant_id = $1 AND id IN ('EM-DIGEST-1','EM-CLIENT-1','EM-SENDING-1') ORDER BY id`,
        [tenantId],
      );
      const map = new Map(emStatuses.rows.map((r) => [r.id, r.status]));
      expect(map.get('EM-DIGEST-1')).toBe('cancelled_handover');
      expect(map.get('EM-CLIENT-1')).toBe('pending');
      expect(map.get('EM-SENDING-1')).toBe('sending');

      const tmStatuses = await directCheck.query<{ id: string; status: string }>(
        `SELECT id, status FROM public.teams_activity_outbox WHERE tenant_id = $1 AND id = 'TM-DIGEST-1'`,
        [tenantId],
      );
      expect(tmStatuses.rows[0]?.status).toBe('cancelled_handover');
    } finally {
      await directCheck.end();
    }
  }, 30_000);

  it('4. returns plain already-in-progress message when per-leaver advisory lock is held (R1132) and leaves HR fields in checklist (R1083)', async () => {
    const tenantId = 's206b-c3-lock-hr';
    const { ctx } = await seedTenant(tenantId);
    const fix = await findActors(ctx);
    await markPersonAsLeaver(ctx, fix.leaver.id);
    const runnerCtx = makeCtx(tenantId, fix.runner.id, ['partner', 'admin'], true);

    // Assign leaver as lineManagerId on recipient (must stay untouched & appear in hrChecklist)
    const recipRow = (await getPartyRepository().getPersonById<Person>(ctx, fix.recipient.id))!;
    const recipEmp = {
      ...(recipRow.employment ??
        createDefaultEmploymentRecord({
          person: recipRow,
          allPeople: fix.people,
          byId: 'P-000001',
        })),
      lineManagerId: fix.leaver.id,
    };
    await getPartyRepository().putPerson(ctx, { ...recipRow, employment: recipEmp });

    // Hold the exact advisory lock on a separate connection
    const blocker = await createDirectMigrationClient({ ctx });
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT pg_advisory_xact_lock(hashtext('leaver_handover:' || $1 || ':' || $2))`,
        [tenantId, fix.leaver.id],
      );
      const blocked = await runAsTestActor(
        fix.runner.id,
        () => reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id),
        runnerCtx,
      );
      expect(blocked.inProgress).toBe(true);
      expect(blocked.errors?.inProgress).toMatch(/already in progress/i);
      await blocker.query('COMMIT');
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }

    // Now lock is released -> succeeds, lineManagerId untouched & listed in hrChecklist!
    const okRes = await runAsTestActor(
      fix.runner.id,
      () => reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id),
      runnerCtx,
    );
    expect(okRes.inProgress).toBeUndefined();
    expect(
      okRes.hrChecklist?.some(
        (h) => h.category === 'line_manager' && h.recordId === fix.recipient.id,
      ),
    ).toBe(true);
    const recipAfter = await getPartyRepository().getPersonById<Person>(ctx, fix.recipient.id);
    expect(recipAfter?.employment?.lineManagerId).toBe(fix.leaver.id);
  }, 30_000);

  describe('5. R1128/R1131: deterministic BOTH-order FIFO lock tests (leaver handover vs concurrent operations)', () => {
    const tenantId = 's206b-c3-races';
    let ctx!: TenantContext;
    let runnerCtx!: TenantContext;
    let altCtx!: TenantContext;
    let riskCtx!: TenantContext;
    let matterId!: string;
    let clientId!: string;
    let leaverId!: string;
    let recipientId!: string;
    let altId!: string;
    let runnerId!: string;
    const hoRepo = new TenantMatterHandoverRepository();

    beforeAll(async () => {
      const seeded = await seedTenant(tenantId);
      ctx = seeded.ctx;
      const fix = await findActors(ctx);
      await markPersonAsLeaver(ctx, fix.leaver.id);
      runnerId = fix.runner.id;
      leaverId = fix.leaver.id;
      recipientId = fix.recipient.id;
      altId = fix.altRecipient.id;
      matterId = fix.openMatters[0]!.id;
      clientId = fix.openMatters[0]!.clientId;
      runnerCtx = makeCtx(tenantId, runnerId, ['partner', 'admin'], true);
      altCtx = makeCtx(tenantId, altId, ['fee_earner', 'partner'], true);
      riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);
      // Grant runner and altRecipient undertaking:manage so race tests 5i/5j can transfer undertakings cleanly
      const runnerRow = (await getPartyRepository().getPersonById<Person>(ctx, runnerId))!;
      await getPartyRepository().putPerson(ctx, {
        ...runnerRow,
        permissionOverrides: { grant: ['undertaking:manage'], revoke: [] },
      });
      const altRow = (await getPartyRepository().getPersonById<Person>(ctx, altId))!;
      await getPartyRepository().putPerson(ctx, {
        ...altRow,
        permissionOverrides: { grant: ['undertaking:manage'], revoke: [] },
      });
    }, 60_000);

    beforeEach(() => {
      setActiveTenantConfigForTesting({ ...getActiveTenantConfiguration(), tenantId });
    });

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
          [tenantId, matterId],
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

    const resetRaceMatter = async (includeUndertaking = false) => {
      const direct = await createDirectMigrationClient({ ctx });
      try {
        await direct.query(
          `UPDATE public.matter_handovers SET status = 'cancelled' WHERE tenant_id = $1 AND status = 'proposed'`,
          [tenantId],
        );
        await direct.query(`DELETE FROM public.information_barriers WHERE tenant_id = $1`, [tenantId]);
        await direct.query(
          `UPDATE public.matters
              SET status_id = 'matter_status.active',
                  responsible_fee_earner_id = $3,
                  responsible_partner_id = $4,
                  supervisor_id = $4,
                  is_staff_matter = false,
                  restricted_access_user_ids_json = '[]'::jsonb
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, matterId, leaverId, runnerId],
        );
        await direct.query(
          `UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`,
          [tenantId, matterId],
        );
        await direct.query(
          `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`,
          [tenantId, matterId],
        );
        if (includeUndertaking) {
          await direct.query(
            `INSERT INTO public.register_records (
               tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
             ) VALUES ($1, 'UND-LEAVER-RACE', 'UND-LR', 'undertaking', 'Race und', 'open', $2, $3, jsonb_build_object('givenByPersonId', $3::text), $3, $3)
             ON CONFLICT (tenant_id, id) DO UPDATE SET status = 'open', owner_id = EXCLUDED.owner_id`,
            [tenantId, matterId, leaverId],
          );
        }
      } finally {
        await direct.end();
      }
      return (await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId))!;
    };

    const doLeaver = () =>
      runAsTestActor(
        runnerId,
        () => reassignLeaverOwnedRecords(leaverId, recipientId, runnerId),
        runnerCtx,
      );

    for (const [label, order] of [
      ['5a', 'accept-first'],
      ['5b', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs accept (${order})`, async () => {
        await resetRaceMatter();
        const prop = await proposeMatterHandoverRecord(runnerCtx, {
          matterId,
          roles: ['leadFeeEarner'],
          toPersonId: altId,
        });
        expect(prop.ok).toBe(true);
        if (!prop.ok) return;
        const doAcc = () => acceptMatterHandoverRecord(altCtx, { handoverId: prop.handover.id });
        if (order === 'accept-first') {
          const [acc, lv] = await runOrderedPair(doAcc, doLeaver);
          expect(acc.ok).toBe(true);
          expect(isActionDenied(lv)).toBe(false);
          // Accepted handover MUST NOT be overwritten by leaver handover!
          const mEnd = await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId);
          expect(mEnd?.leadFeeEarnerId).toBe(altId);
        } else {
          const [lv, acc] = await runOrderedPair(doLeaver, doAcc);
          expect(isActionDenied(lv)).toBe(false);
          expect(acc.ok).toBe(false);
          const mEnd = await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId);
          const hEnd = await hoRepo.getHandoverById(runnerCtx, prop.handover.id);
          expect(mEnd?.leadFeeEarnerId).toBe(recipientId);
          expect(hEnd?.status).toBe('cancelled');
        }
      }, 30_000);
    }

    for (const [label, order] of [
      ['5c', 'propose-first'],
      ['5d', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs propose (${order})`, async () => {
        await resetRaceMatter();
        const doProp = () =>
          proposeMatterHandoverRecord(runnerCtx, {
            matterId,
            roles: ['leadFeeEarner'],
            toPersonId: altId,
          });
        if (order === 'propose-first') {
          const [prop, lv] = await runOrderedPair(doProp, doLeaver);
          expect(isActionDenied(lv)).toBe(false);
          const mEnd = await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId);
          expect(mEnd?.leadFeeEarnerId).toBe(recipientId);
          if (prop.ok) {
            expect((await hoRepo.getHandoverById(runnerCtx, prop.handover.id))?.status).toBe('cancelled');
          }
        } else {
          const [lv, prop] = await runOrderedPair(doLeaver, doProp);
          expect(isActionDenied(lv)).toBe(false);
          // Propose ran after leaver handover so it must never propose from the departed leaver.
          if (prop.ok) {
            expect(prop.handover.fromPersonId).toBe(recipientId);
          }
          expect((await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId))?.leadFeeEarnerId).toBe(recipientId);
        }
      }, 30_000);
    }

    for (const [label, order] of [
      ['5e', 'edit-first'],
      ['5f', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs saveMatterRecord (${order})`, async () => {
        const m0 = await resetRaceMatter();
        const doEdit = () =>
          runAsTestActor(
            runnerId,
            () =>
              saveMatterRecord(
                {
                  title: `${m0.title} ${order}`,
                  clientId: m0.clientId,
                  practiceAreaId: m0.practiceAreaId,
                  workTypeSubcategoryId: m0.workTypeSubcategoryId,
                },
                { id: m0.id, byId: runnerId, expectedRowVersion: m0.rowVersion },
              ),
            runnerCtx,
          );
        if (order === 'edit-first') {
          const [ed, lv] = await runOrderedPair(doEdit, doLeaver);
          expect(ed.matter).not.toBeNull();
          expect(isActionDenied(lv)).toBe(false);
        } else {
          const [lv, ed] = await runOrderedPair(doLeaver, doEdit);
          expect(isActionDenied(lv)).toBe(false);
          expect(ed.code).toBe('MATTER_CONCURRENCY_CONFLICT');
        }
        expect((await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId))?.leadFeeEarnerId).toBe(recipientId);
      }, 30_000);
    }

    for (const [label, order] of [
      ['5g', 'close-first'],
      ['5h', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs close (${order})`, async () => {
        await resetRaceMatter();
        const doClose = () =>
          runAsTestActor(
            runnerId,
            () =>
              updateMatterLifecycleStatusRecord(
                matterId,
                'close',
                { closedAt: '2026-12-01' },
                runnerId,
              ),
            runnerCtx,
          );
        if (order === 'close-first') {
          const [cl, lv] = await runOrderedPair(doClose, doLeaver);
          expect(cl.errors).toBeUndefined();
          expect(cl.matter).not.toBeNull();
          expect(isActionDenied(lv)).toBe(false);
          // Closed matter stayed with leaver!
          expect((await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId))?.leadFeeEarnerId).toBe(leaverId);
        } else {
          const [lv, cl] = await runOrderedPair(doLeaver, doClose);
          expect(isActionDenied(lv)).toBe(false);
          expect(cl.errors).toBeUndefined();
          expect(cl.matter).not.toBeNull();
          expect((await getMatterRepository().getMatterById<Matter>(runnerCtx, matterId))?.leadFeeEarnerId).toBe(recipientId);
        }
      }, 30_000);
    }

    for (const [label, order] of [
      ['5i', 'transfer-first'],
      ['5j', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs undertaking transfer (${order})`, async () => {
        await resetRaceMatter(true);
        const doTr = () =>
          runAsTestActor(
            runnerId,
            () =>
              transferUndertakingOwnerService(
                {
                  recordId: 'UND-LEAVER-RACE',
                  newOwnerId: altId,
                  reason: `Race ${order}`,
                },
                runnerId,
              ),
            runnerCtx,
          );
        const [r1, r2] =
          order === 'transfer-first'
            ? await runOrderedPair(doTr, doLeaver)
            : await runOrderedPair(doLeaver, doTr);
        const trRes = (order === 'transfer-first' ? r1 : r2) as { ok?: boolean };
        expect(trRes.ok).toBe(true);
        const undEnd = await getRegisterRepository().getRegisterRecordById(runnerCtx, 'UND-LEAVER-RACE');
        expect(undEnd?.ownerId).toBe(altId);
      }, 30_000);
    }

    for (const [label, order] of [
      ['5k', 'barrier-first'],
      ['5l', 'leaver-first'],
    ] as const) {
      it(`${label}. leaver vs new client barrier (${order})`, async () => {
        await resetRaceMatter();
        const target = clientId.startsWith('P-')
          ? { targetType: 'person' as const, targetId: clientId }
          : { targetType: 'organisation' as const, targetId: clientId };
        const doBar = () =>
          runAsTestActor(
            'P-000003',
            () =>
              createInformationBarrierRecord(
                {
                  name: `Leaver race barrier ${order}`,
                  reason: 'Lock-order check',
                  approvedByPersonId: 'P-000038',
                  targets: [target],
                  principals: [
                    { personId: runnerId, effect: 'allow' },
                    { personId: 'P-000003', effect: 'allow' },
                  ],
                },
                'P-000003',
              ),
            riskCtx,
          );
        const [r1, r2] =
          order === 'barrier-first'
            ? await runOrderedPair(doBar, doLeaver)
            : await runOrderedPair(doLeaver, doBar);
        expect(r1).toBeDefined();
        expect(r2).toBeDefined();
      }, 30_000);
    }
  });

  it('6. R1134: holds back staff matters (owned & task-only, main & undertakings recipient), excludes held-back undertaking from check, omits ledger/outbox rows, keeps non-incoming proposal, creates count-only review task', async () => {
    const tenantId = 's206b-c4-staff-hold';
    const { ctx } = await seedTenant(tenantId);
    const fix = await findActors(ctx);
    await markPersonAsLeaver(ctx, fix.leaver.id);
    const runnerCtx = makeCtx(tenantId, fix.runner.id, ['partner', 'admin'], true);

    const [mClient, mAddClient, mParty, mTaskOnly, mUndOnly] = fix.openMatters;
    expect(mUndOnly).toBeDefined();
    // Revoke undertaking:manage on altRecipient so we prove held-back undertaking is excluded from check!
    const altRow = (await getPartyRepository().getPersonById<Person>(ctx, fix.altRecipient.id))!;
    await getPartyRepository().putPerson(ctx, {
      ...altRow,
      permissionOverrides: { grant: [], revoke: ['undertaking:manage'] },
    });

    const direct = await createDirectMigrationClient({ ctx });
    try {
      // Clear any seed open undertakings owned by leaver so UND-STAFF-HELD is the sole open undertaking.
      await direct.query(
        `UPDATE public.register_records SET status = 'discharged' WHERE tenant_id = $1 AND register_type_key = 'undertaking' AND owner_id = $2`,
        [tenantId, fix.leaver.id],
      );
      // mClient: recipient is client_id
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, client_type = 'person', client_id = $3, responsible_fee_earner_id = $4,
                restricted_access_user_ids_json = $5::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $5::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mClient!.id, fix.recipient.id, fix.leaver.id, JSON.stringify([fix.leaver.id, 'P-000003'])],
      );
      // mAddClient: recipient is in additional_client_ids_json
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, additional_client_ids_json = jsonb_build_array($3::text), responsible_fee_earner_id = $4,
                restricted_access_user_ids_json = $5::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $5::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mAddClient!.id, fix.recipient.id, fix.leaver.id, JSON.stringify([fix.leaver.id, 'P-000003'])],
      );
      // mParty: recipient is in matter_parties
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, responsible_fee_earner_id = $3,
                restricted_access_user_ids_json = $4::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $4::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mParty!.id, fix.leaver.id, JSON.stringify([fix.leaver.id, 'P-000003'])],
      );
      await direct.query(
        `INSERT INTO public.matter_parties (tenant_id, id, matter_id, entity_type, entity_id)
         VALUES ($1, 'MP-STAFF-RECIP', $2, 'person', $3)`,
        [tenantId, mParty!.id, fix.recipient.id],
      );
      // mTaskOnly: leaver does NOT own matter, only owns a single open task on recipient's staff matter!
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, client_type = 'person', client_id = $3,
                responsible_partner_id = 'P-000003', supervisor_id = 'P-000003', responsible_fee_earner_id = 'P-000003',
                restricted_access_user_ids_json = $4::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $4::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mTaskOnly!.id, fix.recipient.id, JSON.stringify(['P-000003'])],
      );
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'T-STAFF-ONLY', 'TSK-STF', 'Task on non-owned staff matter', 'To do', $3, jsonb_build_array($3::text),
           jsonb_build_array(jsonb_build_object('recordType', 'matter', 'recordId', $2::text)), '{}'::jsonb, $3, $3
         )`,
        [tenantId, mTaskOnly!.id, fix.leaver.id],
      );
      // mUndOnly: staff matter about altRecipient (separate undertakings recipient) with open undertaking owned by leaver!
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, client_type = 'person', client_id = $3,
                responsible_partner_id = 'P-000003', supervisor_id = 'P-000003', responsible_fee_earner_id = 'P-000003',
                restricted_access_user_ids_json = $4::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $4::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mUndOnly!.id, fix.altRecipient.id, JSON.stringify(['P-000003'])],
      );
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'UND-STAFF-HELD', 'UND-SH', 'undertaking', 'Held staff undertaking', 'open', $2, $3,
           jsonb_build_object('givenByPersonId', $3::text), $3, $3
         )`,
        [tenantId, mUndOnly!.id, fix.leaver.id],
      );
      // Pending internal email on mClient (must NOT appear in matter_handover_items!)
      await direct.query(
        `INSERT INTO public.email_outbox (
           tenant_id, id, idempotency_key, template_key, correlation_id, recipient_person_id, matter_id,
           recipients_json, subject, text_body, html_body, status
         ) VALUES (
           $1, 'EM-STAFF-HELD', 'estaff:1', 'notification.task_assigned', 'cs1', $2, $3,
           '{"to":["a@example.invalid"]}'::jsonb, 'Held', 'x', '<p>x</p>', 'pending'
         )`,
        [tenantId, fix.leaver.id, mClient!.id],
      );
      // Open interactive proposal on mClient where leaver is outgoing (not incoming) -> must be left proposed!
      await direct.query(
        `INSERT INTO public.matter_handovers (
           tenant_id, id, kind, matter_id, from_person_id, to_person_id, roles_to_transfer_json, status, proposed_by_id
         ) VALUES (
           $1, 'HO-STAFF-KEEP', 'interactive', $2, $3, 'P-000003', '["leadFeeEarner"]'::jsonb, 'proposed', 'P-000003'
         )`,
        [tenantId, mClient!.id, fix.leaver.id],
      );
    } finally {
      await direct.end();
    }

    const res = await runAsTestActor(
      fix.runner.id,
      () =>
        reassignLeaverOwnedRecords(fix.leaver.id, fix.recipient.id, fix.runner.id, {
          undertakingsToEmployeeId: fix.altRecipient.id,
        }),
      runnerCtx,
    );
    // Held-back undertaking was excluded from undertaking:manage check so handover succeeded!
    expect(isActionDenied(res)).toBe(false);
    expect((res as unknown as Record<string, unknown>).unassignedBarrierReviewCount).toBeUndefined();

    const directCheck = await createDirectMigrationClient({ ctx });
    try {
      // All 3 owned staff matters stayed with leaver; task-only stayed with leaver; undertaking stayed with leaver
      const mats = await directCheck.query<{ id: string; responsible_fee_earner_id: string | null }>(
        `SELECT id, responsible_fee_earner_id FROM public.matters WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, [mClient!.id, mAddClient!.id, mParty!.id]],
      );
      for (const m of mats.rows) expect(m.responsible_fee_earner_id).toBe(fix.leaver.id);
      const tRow = await directCheck.query<{ assigned_person_id: string | null }>(
        `SELECT assigned_person_id FROM public.tasks WHERE tenant_id = $1 AND id = 'T-STAFF-ONLY'`,
        [tenantId],
      );
      expect(tRow.rows[0]?.assigned_person_id).toBe(fix.leaver.id);
      const uRow = await directCheck.query<{ owner_id: string | null }>(
        `SELECT owner_id FROM public.register_records WHERE tenant_id = $1 AND id = 'UND-STAFF-HELD'`,
        [tenantId],
      );
      expect(uRow.rows[0]?.owner_id).toBe(fix.leaver.id);

      // Zero ledger rows for any held-back matter, task, undertaking, or outbox message!
      const ledgerRows = await directCheck.query<{ record_id: string }>(
        `SELECT record_id FROM public.matter_handover_items WHERE tenant_id = $1 AND handover_id = $2`,
        [tenantId, res.handoverId!],
      );
      const ledgerIds = new Set(ledgerRows.rows.map((r) => r.record_id));
      expect(ledgerIds.has(mClient!.id)).toBe(false);
      expect(ledgerIds.has(mAddClient!.id)).toBe(false);
      expect(ledgerIds.has(mParty!.id)).toBe(false);
      expect(ledgerIds.has('T-STAFF-ONLY')).toBe(false);
      expect(ledgerIds.has('UND-STAFF-HELD')).toBe(false);
      expect(ledgerIds.has('EM-STAFF-HELD')).toBe(false);

      // Open proposal on held-back matter was left alone ('proposed')
      const propRow = await directCheck.query<{ status: string }>(
        `SELECT status FROM public.matter_handovers WHERE tenant_id = $1 AND id = 'HO-STAFF-KEEP'`,
        [tenantId],
      );
      expect(propRow.rows[0]?.status).toBe('proposed');

      // Count-only urgent staff_matter_leaver_reassignment task exists for P-000003 (not recipient/altRecipient!)
      const stfTasks = await directCheck.query<{
        title: string;
        description: string;
        assigned_person_ids_json: string[];
      }>(
        `SELECT title, description, assigned_person_ids_json FROM public.tasks WHERE tenant_id = $1 AND auto_trigger = 'staff_matter_leaver_reassignment'`,
        [tenantId],
      );
      expect(stfTasks.rows).toHaveLength(1);
      expect(stfTasks.rows[0]!.description).toContain('matter:reassign_ownership');
      expect(stfTasks.rows[0]!.assigned_person_ids_json).toContain('P-000003');
      expect(stfTasks.rows[0]!.assigned_person_ids_json).not.toContain(fix.recipient.id);
      expect(stfTasks.rows[0]!.assigned_person_ids_json).not.toContain(fix.altRecipient.id);
    } finally {
      await directCheck.end();
    }

    // R1090: Held-back staff matter can subsequently be handed over to a third eligible person via S2-06a!
    const rcCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner', 'admin'], true);
    const deptEligible = filterEmployeesForMatterDepartment({
      employees: fix.people.filter(
        (p) =>
          p.isEmployee &&
          !p.mergedIntoId &&
          p.employment?.status !== 'Leaver' &&
          p.id !== fix.leaver.id &&
          p.id !== fix.recipient.id &&
          p.id !== fix.altRecipient.id &&
          p.id !== 'P-000003',
      ),
      practiceAreaId: mClient!.practiceAreaId,
      practiceAreas: fix.values.filter((v) => v.listKey === 'practice_area'),
    });
    const thirdCandidate = deptEligible[0] ?? fix.people.find((p) => p.id === 'P-000005')!;
    const thirdRecipientId = thirdCandidate.id;
    const rcRow = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000003'))!;
    await getPartyRepository().putPerson(ctx, {
      ...rcRow,
      permissionOverrides: {
        grant: ['matter:reassign_ownership', 'matter:restricted:access'],
      },
    });
    const thirdRow = (await getPartyRepository().getPersonById<Person>(ctx, thirdRecipientId))!;
    await getPartyRepository().putPerson(ctx, {
      ...thirdRow,
      permissionOverrides: {
        grant: ['matter:edit', 'matter:restricted:access'],
      },
    });
    const thirdCtx = makeCtx(tenantId, thirdRecipientId, ['partner'], true);
    const directPrep = await createDirectMigrationClient({ ctx });
    try {
      await directPrep.query(
        `UPDATE public.matter_handovers SET status = 'withdrawn' WHERE tenant_id = $1 AND id = 'HO-STAFF-KEEP'`,
        [tenantId],
      );
      await directPrep.query(
        `UPDATE public.matters SET restricted_access_user_ids_json = $3::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $3::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mClient!.id, JSON.stringify([fix.leaver.id, 'P-000003', thirdRecipientId])],
      );
    } finally {
      await directPrep.end();
    }
    const p3 = await proposeMatterHandoverRecord(rcCtx, {
      matterId: mClient!.id,
      roles: ['leadFeeEarner'],
      toPersonId: thirdRecipientId,
    });
    expect(p3.ok, JSON.stringify(p3)).toBe(true);
    if (!p3.ok) return;
    const acc3 = await acceptMatterHandoverRecord(thirdCtx, { handoverId: p3.handover.id });
    expect(acc3.ok).toBe(true);
  }, 30_000);

  it('7. R1134 & R1135: identical reply, runner-visible ledger and audit WITH vs WITHOUT hidden barred & staff matters (including runner === toEmployeeId)', async () => {
    const runScenario = async (tenantId: string, withHidden: boolean) => {
      const { ctx } = await seedTenant(tenantId);
      const fix = await findActors(ctx);
      await markPersonAsLeaver(ctx, fix.leaver.id);
      // Runner IS the replacement (recipient) with NO matter:restricted:access
      const runnerRecip = fix.recipient;
      const runnerRecipRow = (await getPartyRepository().getPersonById<Person>(ctx, runnerRecip.id))!;
      await getPartyRepository().putPerson(ctx, {
        ...runnerRecipRow,
        permissionOverrides: {
          grant: ['employee:edit_core', 'matter:reassign_ownership'],
          revoke: ['matter:restricted:access'],
        },
      });
      const runnerRecipCtx = makeCtx(tenantId, runnerRecip.id, ['partner', 'fee_earner'], true);

      const [visibleM, barredM, staffM] = fix.openMatters;
      const direct = await createDirectMigrationClient({ ctx });
      try {
        // Ensure seed links between leaver and barredM/staffM (matters + children) are absent in BOTH runs
        // so withHidden differs strictly by the hidden barred & staff matters.
        const hiddenIds = [barredM!.id, staffM!.id];
        await direct.query(
          `UPDATE public.matters SET responsible_fee_earner_id = 'P-000003', responsible_partner_id = 'P-000003', supervisor_id = 'P-000003',
                  opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('relationshipPartnerId', 'P-000003', 'recordOwnerId', 'P-000003', 'teamMemberIds', '[]'::jsonb)
            WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [tenantId, hiddenIds],
        );
        await direct.query(
          `UPDATE public.tasks SET assigned_person_id = 'P-000003', assigned_person_ids_json = '["P-000003"]'::jsonb
            WHERE tenant_id = $1 AND (assigned_person_id = $2 OR assigned_person_ids_json ? $2)
              AND EXISTS (SELECT 1 FROM public.task_linked_records tlr WHERE tlr.tenant_id = $1 AND tlr.task_id = tasks.id AND tlr.record_type = 'matter' AND tlr.record_id = ANY($3::text[]))`,
          [tenantId, fix.leaver.id, hiddenIds],
        );
        await direct.query(
          `UPDATE public.enquiries SET assigned_to_id = 'P-000003' WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [tenantId, hiddenIds],
        );
        await direct.query(
          `UPDATE public.quotes SET prepared_by_id = 'P-000003' WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [tenantId, hiddenIds],
        );
        await direct.query(
          `UPDATE public.key_dates SET responsible_person_ids = '["P-000003"]'::jsonb WHERE tenant_id = $1 AND matter_id = ANY($2::text[])`,
          [tenantId, hiddenIds],
        );
        await direct.query(
          `UPDATE public.register_records SET owner_id = 'P-000003', assigned_approver_id = NULL WHERE tenant_id = $1 AND matter_id = ANY($2::text[])`,
          [tenantId, hiddenIds],
        );
        await direct.query(
          `UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = $2`,
          [tenantId, visibleM!.id, fix.leaver.id],
        );
        if (withHidden) {
          await direct.query(
            `UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = $2`,
            [tenantId, barredM!.id, fix.leaver.id],
          );
          await direct.query(
            `UPDATE public.matters SET is_staff_matter = true, client_type = 'person', client_id = $3, responsible_fee_earner_id = $4,
                    restricted_access_user_ids_json = $5::jsonb,
                    opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object('hasRestrictedAccessUserIds', true, 'restrictedAccessUserIdsFallback', $5::jsonb)
              WHERE tenant_id = $1 AND id = $2`,
            [tenantId, staffM!.id, runnerRecip.id, fix.leaver.id, JSON.stringify([fix.leaver.id, 'P-000003'])],
          );
        }
      } finally {
        await direct.end();
      }
      if (withHidden) {
        const riskCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);
        await runAsTestActor(
          'P-000003',
          () =>
            createInformationBarrierRecord(
              {
                name: 'Hidden barrier',
                reason: 'Non-disclosure test',
                approvedByPersonId: 'P-000038',
                targets: [{ targetType: 'matter', targetId: barredM!.id }],
                principals: [
                  { personId: 'P-000003', effect: 'allow' },
                  { personId: fix.leaver.id, effect: 'allow' },
                ],
              },
              'P-000003',
            ),
          riskCtx,
        );
      }

      const beforeRunnerTasks = await getTaskWorkflowRepository().listVisibleTasks(
        runnerRecipCtx,
        runnerRecip.id,
      );
      const beforeRunnerTaskPage = await getTaskWorkflowRepository().listVisibleTasksPageWithCount(
        runnerRecipCtx,
        runnerRecip.id,
        { limit: 200, offset: 0 },
      );
      const beforeTaskIdSet = new Set(beforeRunnerTasks.map((t) => t.id));

      const res = await runAsTestActor(
        runnerRecip.id,
        () => reassignLeaverOwnedRecords(fix.leaver.id, runnerRecip.id, runnerRecip.id),
        runnerRecipCtx,
      );
      const runnerLeaverAudits = await runAsTestActor(
        runnerRecip.id,
        () => listAuditEntriesForRecord('person', fix.leaver.id, runnerRecip.id),
        runnerRecipCtx,
      );
      const runnerHandoverAudits = await runAsTestActor(
        runnerRecip.id,
        () => listAuditEntriesForRecord('matter_handover', res.handoverId!, runnerRecip.id),
        runnerRecipCtx,
      );
      const reassignAudit = runnerLeaverAudits.find((a) => a.field === 'Leaver record reassignment');
      const runnerVisibleLedger = await new TenantMatterHandoverRepository().withTenantReadTransaction(
        runnerRecipCtx,
        async (tx) => {
          const allItems = await new TenantMatterHandoverRepository().listHandoverItems(
            runnerRecipCtx,
            res.handoverId!,
          );
          return filterVisibleHandoverItemsInTx({
            tx,
            ctx: runnerRecipCtx,
            items: allItems,
            viewerId: runnerRecip.id,
            viewerPerms: new Set(['employee:edit_core', 'matter:reassign_ownership']),
            registerTypeMap: new Map(),
          });
        },
      );
      // Allowed viewer (P-000003) check on barred matter ledger row and staff_matter_review audit entry
      const rcCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);
      const allowedLedger = await new TenantMatterHandoverRepository().listHandoverItems(
        rcCtx,
        res.handoverId!,
      );
      const allowedHandoverAudits = await runAsTestActor(
        'P-000003',
        () => listAuditEntriesForRecord('matter_handover', res.handoverId!, 'P-000003'),
        rcCtx,
      );
      const runnerTasks = await getTaskWorkflowRepository().listVisibleTasks(
        runnerRecipCtx,
        runnerRecip.id,
      );
      const runnerTaskPage = await getTaskWorkflowRepository().listVisibleTasksPageWithCount(
        runnerRecipCtx,
        runnerRecip.id,
        { limit: 200, offset: 0 },
      );
      return {
        reassignedCount: res.reassignedCount,
        notice: res.notice,
        hasUnassignedKey: 'unassignedBarrierReviewCount' in res,
        auditNewValue: reassignAudit?.newValue ?? null,
        runnerHandoverAuditActions: runnerHandoverAudits.map((a) => a.action),
        runnerAddedTaskShapes: runnerTasks
          .filter((t) => !beforeTaskIdSet.has(t.id))
          .map((t) => ({
            title: t.title,
            autoTrigger: (t as { autoTrigger?: string | null }).autoTrigger ?? null,
          })),
        runnerAddedTaskCount: runnerTaskPage.totalCount - beforeRunnerTaskPage.totalCount,
        runnerVisibleReviewTriggers: runnerTasks
          .map((t) => (t as { autoTrigger?: string | null }).autoTrigger)
          .filter((at) =>
            at === 'barrier_leaver_reassignment' ||
            at === 'staff_matter_leaver_reassignment' ||
            at === 'flagged_register_leaver_reassignment',
          ),
        runnerVisibleLedgerKeys: runnerVisibleLedger
          .map((i) => `${i.recordType}:${i.recordId}:${i.fieldKey}:${i.outcome}`)
          .sort(),
        allowedSawBarredMatter: allowedLedger.some((i) => i.recordId === barredM!.id),
        allowedSawStaffReviewAudit: allowedHandoverAudits.some(
          (a) => a.action === 'staff_matter_review',
        ),
      };
    };

    const withoutHidden = await runScenario('s206b-c4-nd-off', false);
    const withHidden = await runScenario('s206b-c4-nd-on', true);

    const onlyInWithout = withoutHidden.runnerVisibleLedgerKeys.filter(
      (k) => !withHidden.runnerVisibleLedgerKeys.includes(k),
    );
    const onlyInWith = withHidden.runnerVisibleLedgerKeys.filter(
      (k) => !withoutHidden.runnerVisibleLedgerKeys.includes(k),
    );
    expect(withHidden.runnerAddedTaskShapes).toEqual(withoutHidden.runnerAddedTaskShapes);
    expect(withHidden.runnerAddedTaskCount).toBe(withoutHidden.runnerAddedTaskCount);
    expect(withHidden.runnerAddedTaskCount).toBe(1);
    expect(withHidden.runnerVisibleReviewTriggers).toEqual([]);
    expect(withoutHidden.runnerVisibleReviewTriggers).toEqual([]);
    expect(withHidden.runnerVisibleLedgerKeys, JSON.stringify({ onlyInWithout, onlyInWith })).toEqual(
      withoutHidden.runnerVisibleLedgerKeys,
    );
    expect(withHidden.reassignedCount, JSON.stringify({ onlyInWithout, onlyInWith })).toBe(
      withoutHidden.reassignedCount,
    );
    expect(withHidden.notice).toBe(withoutHidden.notice);
    expect(withHidden.hasUnassignedKey).toBe(false);
    expect(withoutHidden.hasUnassignedKey).toBe(false);
    expect(withHidden.auditNewValue).toBe(withoutHidden.auditNewValue);
    expect(withHidden.runnerHandoverAuditActions).toEqual(withoutHidden.runnerHandoverAuditActions);
    expect(withHidden.runnerHandoverAuditActions).not.toContain('staff_matter_review');
    expect(withHidden.runnerVisibleLedgerKeys).toEqual(withoutHidden.runnerVisibleLedgerKeys);
    expect(withHidden.allowedSawBarredMatter).toBe(true);
    expect(withoutHidden.allowedSawBarredMatter).toBe(false);
    expect(withHidden.allowedSawStaffReviewAudit).toBe(true);
    expect(withoutHidden.allowedSawStaffReviewAudit).toBe(false);
  }, 30_000);

  it('8. R1136 & Rule 9: filterVisibleHandoverItemsInTx hides unrecognised record types and isolates tenants/forged claims', async () => {
    const { ctx: ctxA } = await seedTenant('s206b-c4-iso-a');
    const { ctx: ctxB } = await seedTenant('s206b-c4-iso-b');
    const fixA = await findActors(ctxA);
    await markPersonAsLeaver(ctxA, fixA.leaver.id);
    const hoRepo = new TenantMatterHandoverRepository();

    // Unknown recordType fails closed
    const filtered = await hoRepo.withTenantReadTransaction(ctxA, (tx) =>
      filterVisibleHandoverItemsInTx({
        tx,
        ctx: ctxA,
        items: [
          {
            id: 'HOI-UNK',
            tenantId: ctxA.tenantId,
            handoverId: 'HO-1',
            recordType: 'unknown_future_type' as never,
            recordId: 'X-1',
            fieldKey: 'ownerId',
            outcome: 'moved',
            occurredAt: new Date().toISOString(),
          },
        ],
        viewerId: fixA.runner.id,
        viewerPerms: new Set(['matter:edit', 'matter:restricted:access']),
        registerTypeMap: new Map(),
      }),
    );
    expect(filtered).toEqual([]);

    // Forged tenant claim rejected
    const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      hoRepo.withTenantReadTransaction(forgedCtx, (tx) =>
        filterVisibleHandoverItemsInTx({
          tx,
          ctx: forgedCtx,
          items: [
            {
              id: 'HOI-FORG',
              tenantId: ctxA.tenantId,
              handoverId: 'HO-1',
              recordType: 'matter',
              recordId: fixA.openMatters[0]!.id,
              fieldKey: 'leadFeeEarnerId',
              outcome: 'moved',
              occurredAt: new Date().toISOString(),
            },
          ],
          viewerId: fixA.runner.id,
          viewerPerms: new Set(),
          registerTypeMap: new Map(),
        }),
      ),
    ).rejects.toThrow();

    // Tampered cross-tenant leaver ID denied
    const resB = await runAsTestActor(
      fixA.runner.id,
      () => reassignLeaverOwnedRecords(fixA.leaver.id, fixA.recipient.id, fixA.runner.id),
      ctxB,
    );
    expect(isActionDenied(resB)).toBe(true);
  }, 30_000);
});
