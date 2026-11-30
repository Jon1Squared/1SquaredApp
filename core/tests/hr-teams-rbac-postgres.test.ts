import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantPartyRepository,
  TenantPostgresPoolManager,
  type TenantConfiguration,
  type TenantContext,
  type TenantPersonRecord,
  type TenantTeamRecord,
} from '@platform/core';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  resolveCurrentTenantContext,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import {
  createSignedEntraSessionCookie,
  createVerifiedSessionActorFromEntraSession,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import { runWithActiveActorSession } from '@/server/rbacRuntime';
import {
  getEmployeeDetailsForUser,
  getHrAndRbacRepository,
  getPartyRepository,
  listRegistersWorkspaceDataRecord,
  logEmployeeRestrictedAccess,
  previewRbacOverrides,
  reassignLeaverOwnedRecords,
  resetAllDemoData,
  savePersonRecord,
  saveTeamRecord,
  updatePersonPermissionOverrides,
  updateTenantRbacConfig,
} from '@/server/services';
import { getAppSnapshot } from '@/server/__tests__/testAppSnapshot';
import {
  auditEntriesForRecord,
  makeVerifiedTestEntraSession,
  markAuditPosition,
  setAuditAdapterFailureHookForTesting,
} from '@/server/testSupport/auditTestSupport';
import { revealEmployeePayrollAction } from '@/app/actions';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { isActionDenied } from '@/domain/actionResult';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import type { EmployeeSensitiveRecord, EmploymentRecord, Matter, Person } from '@/domain/types';

afterEach(() => {
  setTestEntraSessionOverride(null);
});

function makeTenantContext(
  tenantId: 'tenant-a' | 'tenant-b',
  actorId = `actor-${tenantId}`,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      tenantId,
      name: `Actor ${tenantId}`,
      email: `actor@${tenantId}.example`,
      roles: ['admin', 'managing_partner', 'partner', 'fee_earner'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s017b-${tenantId}`,
  });
}

function makeHostActorAndContext(actorPersonId = 'P-000001') {
  const cfg = getActiveTenantConfiguration();
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const roles = [
    'admin',
    'managing_partner',
    'partner',
    'fee_earner',
    'enquiries_coordinator',
    'finance',
    'risk_compliance',
  ];
  const cookieVal = createSignedEntraSessionCookie({
    personId: actorPersonId,
    tenantId: cfg.tenantId,
    oid: `00000000-0000-4000-8000-${actorPersonId.replace(/\D/g, '').padStart(12, '0')}`,
    tid: '11111111-2222-3333-4444-000000000000',
    sub: actorPersonId,
    email: `${actorPersonId.toLowerCase()}@${cfg.branding.primaryDomain}`,
    displayName: `Test Actor ${actorPersonId}`,
    entraRoles: roles,
    mappedRoles: roles,
    entraGroups: [],
    mfaVerified: true,
    amr: ['pwd', 'mfa'],
    authenticatedAt: nowIso,
    expiresAt,
  });
  const verified = verifySignedEntraSessionCookie(cookieVal)!;
  setTestEntraSessionOverride(verified);
  const ctx = resolveCurrentTenantContext(
    createVerifiedSessionActorFromEntraSession(verified, {
      correlationId: `corr-s017b-host-${actorPersonId}`,
    }),
    cfg,
  );
  const actorSession = {
    personId: actorPersonId,
    tenantId: cfg.tenantId,
    tokenRoles: verified.mappedRoles,
    mfaVerified: true,
    expiresAtMs: Date.parse(expiresAt),
    verifiedSession: verified,
  };
  return { ctx, actorSession };
}

function makeSamplePerson(id: string, email: string): TenantPersonRecord {
  return {
    id,
    recordType: 'person',
    recordOwnerId: id,
    recordStatusId: 'person_record_status.active',
    createdById: id,
    createdAt: '2026-11-11T09:00:00.000Z',
    updatedById: id,
    updatedAt: '2026-11-11T09:00:00.000Z',
    sourceId: null,
    lastVerifiedAt: '2026-11-11',
    tags: [],
    duplicateStatusId: 'duplicate_status.none',
    notDuplicateOf: [],
    possibleMatchIds: [],
    mergedIntoId: null,
    lastInteractionAt: '2026-11-11',
    customFields: {},
    titleId: null,
    firstName: 'Carys',
    middleNames: '',
    surname: `Employee-${id}`,
    preferredName: '',
    dateOfBirth: '1988-04-12',
    otherNames: [],
    jobTitle: 'Senior Associate',
    emails: [
      {
        id: `em-${id}-1`,
        address: email,
        typeId: 'email_type.work',
        isPrimary: true,
        active: true,
      },
    ],
    phones: [],
    preferredContactMethodId: null,
    preferredLanguageId: null,
    addresses: [],
    website: '',
    relationshipOwnerId: null,
    relationshipStatusId: null,
    relationshipStandingId: null,
    relationshipRoleIds: [],
    originId: null,
    firstKnownAt: '2024-01-10',
    engagementLevelId: null,
    interests: '',
    relationshipNotes: '',
    marketingConsentId: null,
    consentRecord: '',
    verificationStatusId: null,
    verifiedAt: null,
    verificationMethodId: null,
    verificationReviewerId: null,
    riskReferences: '',
    isEmployee: true,
    employeeRoleId: 'employee_role.solicitor',
    departmentId: 'DEPT-CORP',
    appRole: 'fee_earner',
    roles: ['fee_earner'],
    entraObjectId: `oid-${id}`,
  };
}

describe('S0-17b: PostgreSQL HR, Teams & RBAC Repository, R408/R410/R413/R417/R421/R460, and Audit Atomicity', () => {
  it('enforces two-tenant isolation, forged-claim rejection, single-connection SET LOCAL ROLE, R402 privileges, and R460 sequence privileges across teams, HR records, and RBAC overrides', async () => {
    const ctxA = makeTenantContext('tenant-a');
    const ctxB = makeTenantContext('tenant-b');
    const poolMgr = new TenantPostgresPoolManager({ maxConnectionsPerTenant: 1 });
    const partyRepo = new TenantPartyRepository({ poolManager: poolMgr });
    const hrRepo = new TenantHrAndRbacRepository({ poolManager: poolMgr });

    try {
      await partyRepo.clearTenantData(ctxA);
      await partyRepo.clearTenantData(ctxB);
      await hrRepo.clearTenantData(ctxA);
      await hrRepo.clearTenantData(ctxB);

      const personA = makeSamplePerson('P-HR-A1', 'carys.a@tenant-a.example');
      const personB = makeSamplePerson('P-HR-B1', 'carys.b@tenant-b.example');
      await partyRepo.putPeople(ctxA, [personA]);
      await partyRepo.putPeople(ctxB, [personB]);

      const teamAId = await hrRepo.allocateNextTeamId(ctxA);
      const teamBId = await hrRepo.allocateNextTeamId(ctxB);
      expect(teamAId).toMatch(/^TM-\d{6}$/);
      expect(teamBId).toMatch(/^TM-\d{6}$/);

      const teamA: TenantTeamRecord = {
        id: teamAId,
        name: 'Tenant A Corporate',
        description: 'Corporate team A',
        memberIds: ['P-HR-A1'],
        leadIds: ['P-HR-A1'],
        practiceAreaIds: ['work_type.corporate'],
        active: true,
        createdById: ctxA.actorId,
        createdAt: '2026-11-11T10:00:00.000Z',
        updatedById: ctxA.actorId,
        updatedAt: '2026-11-11T10:00:00.000Z',
      };
      const teamB: TenantTeamRecord = {
        id: teamBId,
        name: 'Tenant B Disputes',
        description: 'Disputes team B',
        memberIds: ['P-HR-B1'],
        leadIds: ['P-HR-B1'],
        practiceAreaIds: ['work_type.litigation'],
        active: true,
        createdById: ctxB.actorId,
        createdAt: '2026-11-11T10:00:00.000Z',
        updatedById: ctxB.actorId,
        updatedAt: '2026-11-11T10:00:00.000Z',
      };
      await hrRepo.putTeam(ctxA, teamA);
      await hrRepo.putTeam(ctxB, teamB);

      await hrRepo.putEmploymentRecord(ctxA, 'P-HR-A1', {
        personId: 'P-HR-A1',
        status: 'Active',
        engagementType: 'Employee',
        jobTitle: 'Corporate Associate A',
        departmentId: 'DEPT-CORP',
        effectiveFrom: '2024-02-01',
        contract: {
          startDate: '2024-02-01',
          leavingDate: null,
          noticeEndDate: null,
          hrRetentionUntil: '2031-02-01',
        },
        payroll: {
          salaryOrDrawingsGbp: 78000,
          nationalInsuranceNumber: 'QQ123456C',
        },
        systems: {
          firmWorkEmail: 'carys.work.a@tenant-a.example',
        },
        updatedAt: '2026-11-11T10:05:00.000Z',
        updatedById: ctxA.actorId,
      });

      await hrRepo.putSensitiveRecord(ctxA, {
        personId: 'P-HR-A1',
        reasonableAdjustmentsNeeded: 'Standing desk A',
        diversity: { disability: 'No' },
        updatedById: ctxA.actorId,
        updatedAt: '2026-11-11T10:05:00.000Z',
      });

      await hrRepo.putMigrationReport(ctxA, {
        migratedAt: '2026-11-11T10:05:00.000Z',
        employeesMigrated: 1,
      });

      await hrRepo.putRbacConfigOverride(
        ctxA,
        {
          roles: {
            fee_earner: {
              key: 'fee_earner',
              label: 'Fee Earner A',
              permissions: ['matter:edit', 'task:edit'],
            },
          },
        },
        ctxA.actorId,
      );

      // Positive control: Tenant A reads its own records; Tenant B reads only its own
      const teamsA = await hrRepo.listAllTeams(ctxA);
      const teamsB = await hrRepo.listAllTeams(ctxB);
      expect(teamsA.map((t) => t.name)).toEqual(['Tenant A Corporate']);
      expect(teamsB.map((t) => t.name)).toEqual(['Tenant B Disputes']);

      expect(await hrRepo.getEmploymentRecord(ctxA, 'P-HR-A1')).toMatchObject({
        jobTitle: 'Corporate Associate A',
      });
      expect(await hrRepo.getEmploymentRecord(ctxB, 'P-HR-A1')).toBeNull();

      expect(await hrRepo.getSensitiveRecord(ctxA, 'P-HR-A1')).toMatchObject({
        reasonableAdjustmentsNeeded: 'Standing desk A',
      });
      expect(await hrRepo.getSensitiveRecord(ctxB, 'P-HR-A1')).toBeNull();

      expect(await hrRepo.getMigrationReport(ctxA)).toMatchObject({
        employeesMigrated: 1,
      });
      expect(await hrRepo.getMigrationReport(ctxB)).toBeNull();

      expect(await hrRepo.getRbacConfigOverride(ctxA)).toMatchObject({
        roles: {
          fee_earner: { label: 'Fee Earner A' },
        },
      });
      expect(await hrRepo.getRbacConfigOverride(ctxB)).toBeNull();

      // Forged tenant claim is rejected with TENANCY_FORGERY_DETECTED and invalid context is rejected with TENANCY_ISOLATION_ERROR
      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'actor-a',
            tenantId: 'tenant-a',
            name: 'Actor A',
            email: 'actor@tenant-a.example',
            roles: ['admin'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'corr-forged',
          untrustedRequestTenantOverride: 'tenant-b',
        }),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);

      const forgedCtx = Object.freeze({
        ...ctxA,
        tenantId: '',
      }) as unknown as TenantContext;
      await expect(hrRepo.listAllTeams(forgedCtx)).rejects.toThrow(
        /TENANCY_ISOLATION_ERROR/,
      );

      // Single-connection role switching & R402 / R460 verification on raw connection
      const { pool: poolA } = await poolMgr.getPoolForTenant(ctxA);
      const rawClient = await poolA.connect();
      try {
        for (const tableName of [
          'teams',
          'employee_employment_records',
          'employee_sensitive_records',
          'tenant_rbac_configs',
        ]) {
          // Base login role without SET LOCAL ROLE is denied table access (R402)
          await expect(
            rawClient.query(`SELECT * FROM public.${tableName}`),
          ).rejects.toMatchObject({
            code: '42501',
            message: expect.stringMatching(
              new RegExp(`permission denied for (table ${tableName}|schema public)`, 'i'),
            ),
          });
        }

        // Cross-tenant role on single connection is also denied (42501)
        await rawClient.query('BEGIN');
        await rawClient.query('SET LOCAL ROLE "role_tenant_tenant_b_test"');
        await expect(
          rawClient.query('SELECT * FROM public.teams'),
        ).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/permission denied for (table teams|schema public)/i),
        });
        await rawClient.query('ROLLBACK');

        // R460: role_tenant_tenant_a_test has USAGE, SELECT on tenant_team_id_seq, but UPDATE (setval) is denied with 42501
        await rawClient.query('BEGIN');
        await rawClient.query('SET LOCAL ROLE "role_tenant_tenant_a_test"');
        await expect(
          rawClient.query("SELECT setval('public.tenant_team_id_seq', 999999, true)"),
        ).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/permission denied for sequence tenant_team_id_seq/i),
        });
        await rawClient.query('ROLLBACK');
      } finally {
        rawClient.release();
      }
    } finally {
      await poolMgr.closeAllPools();
    }
  });

  it('enforces ON DELETE RESTRICT on employee_employment_records and employee_sensitive_records so statutory HR retention records cannot be cascade-deleted with people (R413)', async () => {
    const ctx = makeTenantContext('tenant-a');
    const poolMgr = new TenantPostgresPoolManager();
    const partyRepo = new TenantPartyRepository({ poolManager: poolMgr });
    const hrRepo = new TenantHrAndRbacRepository({ poolManager: poolMgr });

    try {
      await partyRepo.clearTenantData(ctx);
      await hrRepo.clearTenantData(ctx);

      const empPerson = makeSamplePerson('P-RETENTION-1', 'retention@tenant-a.example');
      await partyRepo.putPeople(ctx, [empPerson]);
      await hrRepo.putEmploymentRecord(ctx, 'P-RETENTION-1', {
        personId: 'P-RETENTION-1',
        status: 'Leaver',
        engagementType: 'Employee',
        jobTitle: 'Former Solicitor',
        departmentId: 'DEPT-CORP',
        effectiveFrom: '2020-01-01',
        effectiveTo: '2026-01-31',
        contract: {
          startDate: '2020-01-01',
          leavingDate: '2026-01-31',
          hrRetentionUntil: '2033-01-31',
        },
      });
      await hrRepo.putSensitiveRecord(ctx, {
        personId: 'P-RETENTION-1',
        reasonableAdjustmentsNeeded: 'Protected record',
        diversity: {},
        updatedById: ctx.actorId,
        updatedAt: '2026-11-11T10:00:00.000Z',
      });

      // Attempting to delete the person row while employment/sensitive rows exist must fail with 23503 ON DELETE RESTRICT
      await expect(
        partyRepo.withTenantTransaction(ctx, async (tx) => {
          await tx.query(
            'DELETE FROM public.people WHERE tenant_id = $1 AND id = $2',
            [ctx.tenantId, 'P-RETENTION-1'],
          );
        }),
      ).rejects.toMatchObject({
        code: '23503',
        message: expect.stringMatching(/TENANCY_FOREIGN_KEY_RESTRICT.*SQLSTATE 23503/),
      });

      // Fresh connection confirms both the person row and HR/sensitive rows remain intact
      const directClient = await createDirectMigrationClient({ ctx });
      try {
        const personCount = await directClient.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM public.people WHERE tenant_id = $1 AND id = $2',
          [ctx.tenantId, 'P-RETENTION-1'],
        );
        const empCount = await directClient.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM public.employee_employment_records WHERE tenant_id = $1 AND person_id = $2',
          [ctx.tenantId, 'P-RETENTION-1'],
        );
        const sensCount = await directClient.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM public.employee_sensitive_records WHERE tenant_id = $1 AND person_id = $2',
          [ctx.tenantId, 'P-RETENTION-1'],
        );
        expect(Number(personCount.rows[0]?.cnt)).toBe(1);
        expect(Number(empCount.rows[0]?.cnt)).toBe(1);
        expect(Number(sensCount.rows[0]?.cnt)).toBe(1);
      } finally {
        await directClient.end();
      }
    } finally {
      await poolMgr.closeAllPools();
    }
  });

  it('maintains firmWorkEmail in person_emails (source = firm_work_email) on employment updates and imports post-S0-16 live people.employment_json edits on --modules hr (R410, R421)', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    await runWithActiveActorSession(actorSession, async () => {
      const store = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr'],
        clearFirst: true,
      });

      // 1. R410: Updating firmWorkEmail via savePersonRecord updates person_emails (source = 'firm_work_email') in the same transaction
      const dafydd = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000002'))!;
      const updatedFirmEmail = 'dafydd.updated-work@notalawfirm.co.uk';
      const saveRes = await savePersonRecord(
        {
          firstName: dafydd.firstName,
          surname: dafydd.surname,
          emails: dafydd.emails,
        },
        {
          id: dafydd.id,
          byId: 'P-000001',
          mfaVerified: true,
          employmentSubmitted: {
            systems: {
              networkLogin: dafydd.employment?.systems?.networkLogin ?? 'd.lloyd',
              buildingPassNumber: dafydd.employment?.systems?.buildingPassNumber ?? 'BP-002',
              extension: dafydd.employment?.systems?.extension ?? '202',
              dataProtectionTrainingCompletedAt:
                dafydd.employment?.systems?.dataProtectionTrainingCompletedAt ?? null,
              amlTrainingCompletedAt:
                dafydd.employment?.systems?.amlTrainingCompletedAt ?? null,
              infoSecTrainingCompletedAt:
                dafydd.employment?.systems?.infoSecTrainingCompletedAt ?? null,
              firmWorkEmail: updatedFirmEmail,
            },
          },
        },
      );
      expect(saveRes.errors).toBeUndefined();

      // Verify via TenantPartyRepository.findActivePeopleByEmail on a fresh query that S0-30 (B13) email lookup finds Dafydd by the new firmWorkEmail
      const matchedByEmail = await getPartyRepository().findActivePeopleByEmail(
        ctx,
        updatedFirmEmail,
      );
      expect(matchedByEmail.map((p) => p.id)).toContain('P-000002');

      // Verify on a fresh direct connection that person_emails has source = 'firm_work_email'
      const directClient = await createDirectMigrationClient({ ctx });
      try {
        const emailRows = await directClient.query<{
          email_lower: string;
          source: string;
        }>(
          `SELECT email_lower, source
             FROM public.person_emails
            WHERE tenant_id = $1 AND person_id = 'P-000002' AND source = 'firm_work_email'`,
          [ctx.tenantId],
        );
        expect(emailRows.rows).toEqual([
          {
            email_lower: updatedFirmEmail,
            source: 'firm_work_email',
          },
        ]);

        // 2. R421: Simulate a live edit stored in PostgreSQL employee_employment_records / employee_sensitive_records
        // while an imported seed store.people[].employment still has an older pre-cut-over value
        const savedEmp = saveRes.person.employment!;
        const { payroll: livePayroll, ...liveEmpWithoutPayroll } = {
          ...savedEmp,
          jobTitle: 'Post-S016 Live Promoted Partner',
          updatedAt: '2099-01-01T00:00:00.000Z',
          payroll: {
            externalPayrollReference: 'PAY-LIVE-S016',
            nationalInsuranceNumber:
              savedEmp.payroll?.nationalInsuranceNumber ?? 'QQ123456C',
            bankAccountName:
              savedEmp.payroll?.bankAccountName ?? 'D Lloyd',
            bankSortCode: savedEmp.payroll?.bankSortCode ?? '20-00-00',
            bankAccountNumber:
              savedEmp.payroll?.bankAccountNumber ?? '12345678',
            starterDeclarationOrP45:
              savedEmp.payroll?.starterDeclarationOrP45 ?? 'P45',
            studentLoanPlan: savedEmp.payroll?.studentLoanPlan ?? 'None',
            pensionAutoEnrolmentStatus:
              savedEmp.payroll?.pensionAutoEnrolmentStatus ?? 'Enrolled',
            pensionOptOutDate: savedEmp.payroll?.pensionOptOutDate ?? null,
          },
          systems: {
            networkLogin: savedEmp.systems?.networkLogin ?? 'd.lloyd',
            buildingPassNumber: savedEmp.systems?.buildingPassNumber ?? 'BP-002',
            extension: savedEmp.systems?.extension ?? '202',
            dataProtectionTrainingCompletedAt:
              savedEmp.systems?.dataProtectionTrainingCompletedAt ?? null,
            amlTrainingCompletedAt:
              savedEmp.systems?.amlTrainingCompletedAt ?? null,
            infoSecTrainingCompletedAt:
              savedEmp.systems?.infoSecTrainingCompletedAt ?? null,
            firmWorkEmail: 'dafydd.live-s016@notalawfirm.co.uk',
          },
        };
        await directClient.query(
          `UPDATE public.employee_employment_records
              SET employment_json = $3::jsonb,
                  updated_at = '2099-01-01T00:00:00.000Z'::timestamptz
            WHERE tenant_id = $1 AND person_id = $2`,
          [ctx.tenantId, 'P-000002', JSON.stringify(liveEmpWithoutPayroll)],
        );
        await directClient.query(
          `UPDATE public.employee_sensitive_records
              SET payroll_json = $3::jsonb,
                  updated_at = '2099-01-01T00:00:00.000Z'::timestamptz
            WHERE tenant_id = $1 AND person_id = $2`,
          [ctx.tenantId, 'P-000002', JSON.stringify(livePayroll)],
        );
      } finally {
        await directClient.end();
      }

      // Stale JSON store copy has an older jobTitle and firmWorkEmail
      const staleStore = createSeedStore();
      const staleDafydd = staleStore.people.find((p) => p.id === 'P-000002')!;
      expect(staleDafydd.employment?.jobTitle).not.toBe('Post-S016 Live Promoted Partner');

      // Running `--modules hr` import must read authoritative post-S0-16 `people.employment_json` from PostgreSQL (R421)
      await importFirmStoreModulesToPostgres({
        ctx,
        store: staleStore,
        modules: ['hr'],
        clearFirst: false,
      });

      const checkClient = await createDirectMigrationClient({ ctx });
      try {
        const empRow = await checkClient.query<{
          employment_json: EmploymentRecord;
        }>(
          `SELECT employment_json
             FROM public.employee_employment_records
            WHERE tenant_id = $1 AND person_id = 'P-000002'`,
          [ctx.tenantId],
        );
        expect(empRow.rows[0]?.employment_json.jobTitle).toBe(
          'Post-S016 Live Promoted Partner',
        );
        expect(empRow.rows[0]?.employment_json.payroll?.externalPayrollReference).toBe(
          'PAY-LIVE-S016',
        );

        const sensRow = await checkClient.query<{
          payroll_json: EmploymentRecord['payroll'] | null;
        }>(
          `SELECT payroll_json
             FROM public.employee_sensitive_records
            WHERE tenant_id = $1 AND person_id = 'P-000002'`,
          [ctx.tenantId],
        );
        expect(sensRow.rows[0]?.payroll_json?.externalPayrollReference).toBe(
          'PAY-LIVE-S016',
        );

        const fweRow = await checkClient.query<{ email_lower: string }>(
          `SELECT email_lower
             FROM public.person_emails
            WHERE tenant_id = $1 AND person_id = 'P-000002' AND source = 'firm_work_email'`,
          [ctx.tenantId],
        );
        expect(fweRow.rows[0]?.email_lower).toBe(
          'dafydd.live-s016@notalawfirm.co.uk',
        );
      } finally {
        await checkClient.end();
      }
    });
  });

  it('proves zero runtime dependency on people.employment_json with the column permanently dropped by migration 0015 (R408, R417)', async () => {
    const ctx = makeTenantContext('tenant-a');
    const poolMgr = new TenantPostgresPoolManager();
    const partyRepo = new TenantPartyRepository({ poolManager: poolMgr });
    const hrRepo = new TenantHrAndRbacRepository({ poolManager: poolMgr });

    const directClient = await createDirectMigrationClient({ ctx });
    try {
      await partyRepo.clearTenantData(ctx);
      await hrRepo.clearTenantData(ctx);

      // Verify migration 0015 has permanently dropped people.employment_json on tenant-a (R408, R417)
      const colCheck = await directClient.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'people' AND column_name = 'employment_json'`,
      );
      expect(colCheck.rowCount).toBe(0);

      const person = makeSamplePerson('P-NO-EMPJSON-1', 'no-empjson@tenant-a.example');
      person.employment = {
        personId: 'P-NO-EMPJSON-1',
        status: 'Active',
        engagementType: 'Employee',
        jobTitle: 'Solicitor Without Legacy Column',
        departmentId: 'DEPT-CORP',
        effectiveFrom: '2025-01-01',
        systems: {
          firmWorkEmail: 'no-empjson.work@tenant-a.example',
        },
      };

      await partyRepo.putPeople(ctx, [person]);
      const loadedById = await partyRepo.getPersonById(ctx, 'P-NO-EMPJSON-1');
      expect(loadedById?.employment).toMatchObject({
        jobTitle: 'Solicitor Without Legacy Column',
      });

      const allPeople = await partyRepo.listAllPeople(ctx);
      expect(allPeople).toHaveLength(1);
      expect(allPeople[0]?.employment).toMatchObject({
        jobTitle: 'Solicitor Without Legacy Column',
      });

      const byEmail = await partyRepo.findActivePeopleByEmail(
        ctx,
        'no-empjson.work@tenant-a.example',
      );
      expect(byEmail.map((p) => p.id)).toEqual(['P-NO-EMPJSON-1']);
    } finally {
      await directClient.end();
      await poolMgr.closeAllPools();
    }
  });

  it('commits HR sensitive/payroll reads and writes and their audit_entries in one PostgreSQL transaction and rolls back both on forced failure (Carry-forward item 3)', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    await runWithActiveActorSession(actorSession, async () => {
      const store = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr'],
        clearFirst: true,
      });

      const auditRepo = new TenantAuditRepository();
      const beforeAuditRows = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'employee_sensitive',
        'P-000002',
      );
      const beforeViewSensitiveCount = beforeAuditRows.filter(
        (a) => a.action === 'view-sensitive',
      ).length;

      // 1. Forced failure inside getEmployeeDetailsForUser rolls back view-payroll and view-sensitive audit entries
      await expect(
        getEmployeeDetailsForUser('P-000002', 'P-000001', {
          logViewPayroll: true,
          logViewSensitive: true,
          beforeCommitHook: () => {
            throw new Error('HR_FORCED_READ_AUDIT_ROLLBACK');
          },
        }),
      ).rejects.toThrow('HR_FORCED_READ_AUDIT_ROLLBACK');

      const afterFailedReadSensAudit = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'employee_sensitive',
        'P-000002',
      );
      expect(
        afterFailedReadSensAudit.filter((a) => a.action === 'view-sensitive').length,
      ).toBe(beforeViewSensitiveCount);

      // Positive control: without forced failure, getEmployeeDetailsForUser returns sensitive record and commits view-sensitive + view-payroll
      const okDetails = await getEmployeeDetailsForUser('P-000002', 'P-000001', {
        logViewPayroll: true,
        logViewSensitive: true,
      });
      expect(okDetails.errors).toBeUndefined();
      const afterOkReadSensAudit = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'employee_sensitive',
        'P-000002',
      );
      expect(
        afterOkReadSensAudit.filter((a) => a.action === 'view-sensitive').length,
      ).toBe(beforeViewSensitiveCount + 1);

      // 2. Forced failure during HR sensitive + payroll write in one transaction rolls back both data and audit_entries
      const hrRepo = getHrAndRbacRepository();
      const beforeSensRecord = await hrRepo.getSensitiveRecord(
        ctx,
        'P-000002',
      );
      const beforeUpdateSensCount = (
        await auditRepo.listAuditEntriesForRecord(ctx, 'employee_sensitive', 'P-000002')
      ).filter((a) => a.action === 'update-sensitive').length;

      await expect(
        hrRepo.withTenantTransaction(ctx, async () => {
          await hrRepo.putSensitiveRecord(
            ctx,
            {
              personId: 'P-000002',
              reasonableAdjustmentsNeeded: 'SHOULD_ROLL_BACK_ADJUSTMENT',
              diversity: (beforeSensRecord?.diversity ?? {}) as EmployeeSensitiveRecord['diversity'],
              updatedById: 'P-000001',
              updatedAt: new Date().toISOString(),
            } satisfies EmployeeSensitiveRecord,
          );
          await hrRepo.appendHrAuditEntriesInTx(ctx, [
            {
              recordType: 'employee_sensitive',
              recordId: 'P-000002',
              action: 'update-sensitive',
              field: 'Sensitive information (special category data)',
              oldValue: 'Recorded',
              newValue: 'SHOULD_ROLL_BACK_AUDIT',
              byId: 'P-000001',
            },
          ]);
          throw new Error('HR_FORCED_WRITE_AUDIT_ROLLBACK');
        }),
      ).rejects.toThrow('HR_FORCED_WRITE_AUDIT_ROLLBACK');

      // Fresh direct connection verifies neither the sensitive change nor the audit entry survived
      const directClient = await createDirectMigrationClient({ ctx });
      try {
        const sensRow = await directClient.query<{
          sensitive_hr_json: EmployeeSensitiveRecord;
        }>(
          `SELECT sensitive_hr_json
             FROM public.employee_sensitive_records
            WHERE tenant_id = $1 AND person_id = 'P-000002'`,
          [ctx.tenantId],
        );
        expect(
          sensRow.rows[0]?.sensitive_hr_json?.reasonableAdjustmentsNeeded,
        ).not.toBe('SHOULD_ROLL_BACK_ADJUSTMENT');

        const auditRows = await directClient.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
             FROM public.audit_entries
            WHERE tenant_id = $1
              AND record_type = 'employee_sensitive'
              AND record_id = 'P-000002'
              AND new_value = 'SHOULD_ROLL_BACK_AUDIT'`,
          [ctx.tenantId],
        );
        expect(Number(auditRows.rows[0]?.cnt)).toBe(0);
      } finally {
        await directClient.end();
      }

      const afterRollbackUpdateSensCount = (
        await auditRepo.listAuditEntriesForRecord(ctx, 'employee_sensitive', 'P-000002')
      ).filter((a) => a.action === 'update-sensitive').length;
      expect(afterRollbackUpdateSensCount).toBe(beforeUpdateSensCount);

      // Also verify host services saveTeamRecord, updateTenantRbacConfig, previewRbacOverrides, logEmployeeRestrictedAccess, and reassignLeaverOwnedRecords
      const teamSave = await saveTeamRecord(
        {
          name: 'S0-17b Specialist Team',
          description: 'PostgreSQL-backed team',
          memberIds: ['P-000001', 'P-000002'],
          leadIds: ['P-000002'],
          practiceAreaIds: [],
          active: true,
        },
        'P-000001',
      );
      expect(teamSave.error).toBeUndefined();
      expect(teamSave.team?.id).toMatch(/^TM-\d{6}$/);

      const logRes = await logEmployeeRestrictedAccess(
        'P-000002',
        'payroll',
        'P-000001',
      );
      expect(logRes.error).toBeUndefined();
      expect(logRes.auditEntry?.action).toBe('view-payroll');

      const rbacUpdate = await updateTenantRbacConfig(
        {
          departmentGrants: {
            'DEPT-CORP': ['matter:edit'],
          },
        },
        'P-000001',
        { mfaVerified: true },
      );
      expect(rbacUpdate.ok).toBe(true);

      const previewRes = await previewRbacOverrides(
        'P-000002',
        { grant: ['risk:view'], revoke: [] },
        'P-000001',
        { mfaVerified: true },
      );
      expect(previewRes.ok).toBe(true);
      expect(previewRes.permissions).toContain('risk:view');

      const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
      const leaver = allPeople.find(
        (p) => p.employment?.status === 'Leaver',
      );
      if (leaver) {
        const reassignRes = await reassignLeaverOwnedRecords(
          leaver.id,
          'P-000001',
          'P-000001',
        );
        expect(reassignRes.errors).toBeUndefined();
      }
    });
  });

  it('R468: updating payroll and sensitive HR fields via savePersonRecord never writes payroll, sensitive HR, or moved collections into runtime-store.json on disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '1sq-r468-hr-'));
    const runtimeStorePath = path.join(tmpDir, 'runtime-store.json');
    const prevStorePath = process.env.ONESQUARED_RUNTIME_STORE_PATH;
    const prevNodeEnv = process.env.NODE_ENV;
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    try {
      await runWithActiveActorSession(actorSession, async () => {
        await resetAllDemoData('P-000001', ctx);
        process.env.ONESQUARED_RUNTIME_STORE_PATH = runtimeStorePath;
        (process.env as Record<string, string | undefined>).NODE_ENV = 'development';

        const dafydd = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000002'))!;
        const secretNi = 'JC987654D';
        const secretBankAcct = '87654321';
        const secretSortCode = '40-55-66';
        const secretPayrollRef = 'PAY-R468-NEVER-IN-JSON';
        const secretSensitiveAdjustment = 'R468_CONFIDENTIAL_MEDICAL_ADJUSTMENT_NEVER_ON_DISK';

        const saveRes = await savePersonRecord(
          {
            ...dafydd,
            firstName: dafydd.firstName,
            surname: dafydd.surname,
          },
          {
            id: dafydd.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              ...dafydd.employment,
              payroll: {
                externalPayrollReference: secretPayrollRef,
                nationalInsuranceNumber: secretNi,
                bankAccountName: 'Dafydd R468 Secret Account',
                bankSortCode: secretSortCode,
                bankAccountNumber: secretBankAcct,
                starterDeclarationOrP45: 'P45',
                studentLoanPlan: 'Plan 2',
                pensionAutoEnrolmentStatus: 'Enrolled',
                pensionOptOutDate: null,
              },
            },
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: secretSensitiveAdjustment,
            },
            sensitiveSectionOpened: true,
            sensitiveSectionEdited: true,
          },
        );
        expect(saveRes.errors).toBeUndefined();

        // Runtime JSON store is retired (S0-20): no runtime-store.json file is ever written to disk
        expect(fs.existsSync(runtimeStorePath)).toBe(false);
      });
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevStorePath === undefined) {
        delete process.env.ONESQUARED_RUNTIME_STORE_PATH;
      } else {
        process.env.ONESQUARED_RUNTIME_STORE_PATH = prevStorePath;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await resetAllDemoData('P-000001', ctx);
    }
  });

  it('R465 & R466: HR employment, sensitive HR, teams, and RBAC overrides survive simulated cold-start restart and are immediately visible across isolated module instances without clearTenantData', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    try {
      await runWithActiveActorSession(actorSession, async () => {
        await resetAllDemoData('P-000001', ctx);

        const dafydd = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000002'))!;
        const saveRes = await savePersonRecord(
          {
            ...dafydd,
            firstName: dafydd.firstName,
            surname: dafydd.surname,
          },
          {
            id: dafydd.id,
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              ...dafydd.employment,
              jobTitle: 'R465 Cold-Start Principal Associate',
              payroll: {
                externalPayrollReference: 'PAY-R465-SURVIVES',
                nationalInsuranceNumber: 'JC112233A',
                bankAccountName: 'D Evans Cold Start',
                bankSortCode: '20-11-22',
                bankAccountNumber: '11223344',
                starterDeclarationOrP45: 'P45',
                studentLoanPlan: 'None',
                pensionAutoEnrolmentStatus: 'Enrolled',
                pensionOptOutDate: null,
              },
            },
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: 'R465 Cold-Start Ergonomic Keyboard',
            },
            sensitiveSectionOpened: true,
            sensitiveSectionEdited: true,
          },
        );
        expect(saveRes.errors).toBeUndefined();

        const createdTeam = await saveTeamRecord(
          {
            name: 'R465 Cold-Start Restructuring Team',
            description: 'Must survive cold start and be visible on Replica B',
            memberIds: ['P-000001', 'P-000002'],
            leadIds: ['P-000002'],
            practiceAreaIds: [],
            active: true,
          },
          'P-000001',
        );
        expect(createdTeam.team?.id).toBeDefined();

        const rbacRes = await updateTenantRbacConfig(
          {
            departmentGrants: {
              'DEPT-R465': ['risk:view'],
            },
          },
          'P-000001',
          { mfaVerified: true },
        );
        expect(rbacRes.ok).toBe(true);

        // Simulate a cold start / second replica: reset modules and wipe all __oneSquared* globals
        vi.resetModules();
        for (const key of Object.keys(globalThis)) {
          if (key.startsWith('__oneSquared')) {
            delete (globalThis as Record<string, unknown>)[key];
          }
        }
        delete process.env.ONESQUARED_RUNTIME_STORE_PATH;

        const replicaBServices = await import('@/server/services');
        const replicaBSnapshot = await import('@/server/__tests__/testAppSnapshot');
        const replicaBRbac = await import('@/server/rbacRuntime');
        const replicaBEntra = await import('@/server/entraAuth');

        const clearSpy = vi.spyOn(
          replicaBServices.getHrAndRbacRepository(),
          'clearTenantData',
        );

        const cfgB = getActiveTenantConfiguration();
        const cookieB = replicaBEntra.createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: cfgB.tenantId,
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000001',
          email: `p-000001@${cfgB.branding.primaryDomain}`,
          displayName: 'Test Actor P-000001',
          entraRoles: ['admin', 'managing_partner', 'partner'],
          mappedRoles: ['admin', 'managing_partner', 'partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const verifiedB = replicaBEntra.verifySignedEntraSessionCookie(cookieB)!;
        replicaBEntra.setTestEntraSessionOverride(verifiedB);

        await replicaBRbac.runWithActiveActorSession(
          {
            personId: 'P-000001',
            tenantId: cfgB.tenantId,
            tokenRoles: verifiedB.mappedRoles,
            mfaVerified: true,
            expiresAtMs: Date.now() + 3600_000,
            verifiedSession: verifiedB,
          },
          async () => {
            const snapB = await replicaBSnapshot.getAppSnapshot('P-000001');
            expect(
              snapB.teams.some((t) => t.name === 'R465 Cold-Start Restructuring Team'),
            ).toBe(true);
            expect(snapB.rbacConfig.departmentGrants?.['DEPT-R465']).toEqual([
              'risk:view',
            ]);
            const dafyddInSnapB = snapB.people.find((p) => p.id === 'P-000002');
            expect(dafyddInSnapB?.employment?.jobTitle).toBe(
              'R465 Cold-Start Principal Associate',
            );

            const detailsB = await replicaBServices.getEmployeeDetailsForUser(
              'P-000002',
              'P-000001',
              { logViewPayroll: true, logViewSensitive: true },
            );
            expect(
              detailsB.employment?.payroll?.externalPayrollReference,
            ).toBe('PAY-R465-SURVIVES');
            expect(detailsB.sensitive?.reasonableAdjustmentsNeeded).toBe(
              'R465 Cold-Start Ergonomic Keyboard',
            );
            expect(clearSpy).not.toHaveBeenCalled();
          },
        );
      });
    } finally {
      await resetAllDemoData('P-000001', ctx);
    }
  });

  it('R467: services-level Model B two-tenant interleaving in one process isolates teams, employment/sensitive HR, RBAC overrides, and audit entries across tenant-a and tenant-b', async () => {
    const rawBaseConfig = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const rawConfigA: Record<string, unknown> = {
      ...structuredClone(rawBaseConfig),
      tenantId: 'tenant-a',
      displayName: 'Tenant A Law LLP',
      hostingMode: 'multi_tenant',
    };
    const rawConfigB: Record<string, unknown> = {
      ...structuredClone(rawBaseConfig),
      tenantId: 'tenant-b',
      displayName: 'Tenant B Chambers LLP',
      hostingMode: 'multi_tenant',
    };
    setActiveTenantConfigForTesting(rawConfigA, {});
    const tenantACfg: TenantConfiguration = getActiveTenantConfiguration();
    setActiveTenantConfigForTesting(rawConfigB, {});
    const tenantBCfg: TenantConfiguration = getActiveTenantConfiguration();
    setActiveTenantConfigForTesting(null);

    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const ctxB = makeTenantContext('tenant-b', 'P-000001');

    const runInTenant = async <T>(
      rawCfg: Record<string, unknown>,
      cfg: TenantConfiguration,
      fn: () => Promise<T>,
    ): Promise<T> => {
      setActiveTenantConfigForTesting(rawCfg, {});
      const roles = ['admin', 'managing_partner', 'partner', 'fee_earner'];
      const cookie = createSignedEntraSessionCookie({
        personId: 'P-000001',
        tenantId: cfg.tenantId,
        oid: '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: 'P-000001',
        email: `p1@${cfg.branding.primaryDomain}`,
        displayName: `Actor ${cfg.tenantId}`,
        entraRoles: roles,
        mappedRoles: roles,
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      const verified = verifySignedEntraSessionCookie(cookie)!;
      setTestEntraSessionOverride(verified);
      return runWithActiveActorSession(
        {
          personId: 'P-000001',
          tenantId: cfg.tenantId,
          tokenRoles: roles,
          mfaVerified: true,
          expiresAtMs: Date.now() + 3600_000,
          verifiedSession: verified,
        },
        fn,
      );
    };

    try {
      const seedA = createSeedStore();
      const seedB = createSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx: ctxA,
        store: seedA,
        tenantConfig: tenantACfg,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr'],
        clearFirst: true,
      });
      await importFirmStoreModulesToPostgres({
        ctx: ctxB,
        store: seedB,
        tenantConfig: tenantBCfg,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr'],
        clearFirst: true,
      });

      // Interleave service writes on tenant-a and tenant-b
      const teamA = await runInTenant(rawConfigA, tenantACfg, () =>
        saveTeamRecord(
          {
            name: 'Tenant A Exclusive Restructuring Team',
            description: 'Tenant A only',
            memberIds: ['P-000001', 'P-000002'],
            leadIds: ['P-000002'],
            practiceAreaIds: [],
            active: true,
          },
          'P-000001',
        ),
      );
      expect(teamA.team?.name).toBe('Tenant A Exclusive Restructuring Team');

      const teamB = await runInTenant(rawConfigB, tenantBCfg, () =>
        saveTeamRecord(
          {
            name: 'Tenant B Exclusive Disputes Team',
            description: 'Tenant B only',
            memberIds: ['P-000001', 'P-000002'],
            leadIds: ['P-000002'],
            practiceAreaIds: [],
            active: true,
          },
          'P-000001',
        ),
      );
      expect(teamB.team?.name).toBe('Tenant B Exclusive Disputes Team');

      await runInTenant(rawConfigA, tenantACfg, async () => {
        const p2A = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000002'))!;
        await savePersonRecord(
          { ...p2A, firstName: p2A.firstName, surname: p2A.surname },
          {
            id: 'P-000002',
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              ...p2A.employment,
              jobTitle: 'Tenant A Head of Tax',
            },
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: 'Tenant A Secret Adjustment',
            },
            sensitiveSectionOpened: true,
            sensitiveSectionEdited: true,
          },
        );
        await updateTenantRbacConfig(
          { departmentGrants: { 'DEPT-TENANT-A': ['risk:view'] } },
          'P-000001',
          { mfaVerified: true },
        );
      });

      await runInTenant(rawConfigB, tenantBCfg, async () => {
        const p2B = (await getPartyRepository().getPersonById<Person>(ctxB, 'P-000002'))!;
        await savePersonRecord(
          { ...p2B, firstName: p2B.firstName, surname: p2B.surname },
          {
            id: 'P-000002',
            byId: 'P-000001',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              ...p2B.employment,
              jobTitle: 'Tenant B Head of IP',
            },
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: 'Tenant B Secret Adjustment',
            },
            sensitiveSectionOpened: true,
            sensitiveSectionEdited: true,
          },
        );
        await updateTenantRbacConfig(
          { departmentGrants: { 'DEPT-TENANT-B': ['finance:view'] } },
          'P-000001',
          { mfaVerified: true },
        );
      });

      // Verify positive controls and strict cross-tenant isolation via service reads
      await runInTenant(rawConfigA, tenantACfg, async () => {
        const snapA = await getAppSnapshot('P-000001');
        expect(
          snapA.teams.some((t) => t.name === 'Tenant A Exclusive Restructuring Team'),
        ).toBe(true);
        expect(
          snapA.teams.some((t) => t.name === 'Tenant B Exclusive Disputes Team'),
        ).toBe(false);
        expect(snapA.rbacConfig.departmentGrants?.['DEPT-TENANT-A']).toEqual([
          'risk:view',
        ]);
        expect(
          snapA.rbacConfig.departmentGrants?.['DEPT-TENANT-B'],
        ).toBeUndefined();
        const detailsA = await getEmployeeDetailsForUser('P-000002', 'P-000001', {
          logViewSensitive: true,
        });
        expect(detailsA.employment?.jobTitle).toBe('Tenant A Head of Tax');
        expect(detailsA.sensitive?.reasonableAdjustmentsNeeded).toBe(
          'Tenant A Secret Adjustment',
        );
      });

      await runInTenant(rawConfigB, tenantBCfg, async () => {
        const snapB = await getAppSnapshot('P-000001');
        expect(
          snapB.teams.some((t) => t.name === 'Tenant B Exclusive Disputes Team'),
        ).toBe(true);
        expect(
          snapB.teams.some((t) => t.name === 'Tenant A Exclusive Restructuring Team'),
        ).toBe(false);
        expect(snapB.rbacConfig.departmentGrants?.['DEPT-TENANT-B']).toEqual([
          'finance:view',
        ]);
        expect(
          snapB.rbacConfig.departmentGrants?.['DEPT-TENANT-A'],
        ).toBeUndefined();
        const detailsB = await getEmployeeDetailsForUser('P-000002', 'P-000001', {
          logViewSensitive: true,
        });
        expect(detailsB.employment?.jobTitle).toBe('Tenant B Head of IP');
        expect(detailsB.sensitive?.reasonableAdjustmentsNeeded).toBe(
          'Tenant B Secret Adjustment',
        );
      });
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
    }
  });

  it('R477: two-replica RBAC override test using separate vi.resetModules() graphs — setting, clearing, and re-setting an override on Replica A immediately governs guarded actions on Replica B with no snapshot load in between, and updateTenantRbacConfig enforces row_version', async () => {
    const loadReplica = async () => {
      vi.resetModules();
      const servicesMod = await import('@/server/services');
      const entraAuthMod = await import('@/server/entraAuth');
      const rbacRuntimeMod = await import('@/server/rbacRuntime');
      const actionsMod = await import('@/app/actions');
      const tenantRuntimeMod = await import('@/platform/tenantRuntime');
      return {
        services: servicesMod,
        entraAuth: entraAuthMod,
        rbacRuntime: rbacRuntimeMod,
        actions: actionsMod,
        tenantRuntime: tenantRuntimeMod,
      };
    };

    const replicaA = await loadReplica();
    const replicaB = await loadReplica();

    expect(replicaA.services).not.toBe(replicaB.services);
    expect(replicaA.rbacRuntime).not.toBe(replicaB.rbacRuntime);
    expect(replicaA.actions).not.toBe(replicaB.actions);

    const runOnReplica = async <T>(
      replica: Awaited<ReturnType<typeof loadReplica>>,
      actorPersonId: string,
      roles: string[],
      fn: (ctx: TenantContext) => Promise<T>,
    ): Promise<T> => {
      const cfg = replica.tenantRuntime.getActiveTenantConfiguration();
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();
      const cookieVal = replica.entraAuth.createSignedEntraSessionCookie({
        personId: actorPersonId,
        tenantId: cfg.tenantId,
        oid: `00000000-0000-4000-8000-${actorPersonId.replace(/\D/g, '').padStart(12, '0')}`,
        tid: '11111111-2222-3333-4444-000000000000',
        sub: actorPersonId,
        email: `${actorPersonId.toLowerCase()}@${cfg.branding.primaryDomain}`,
        displayName: `Replica Actor ${actorPersonId}`,
        entraRoles: roles,
        mappedRoles: roles,
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verified =
        replica.entraAuth.verifySignedEntraSessionCookie(cookieVal)!;
      replica.entraAuth.setTestEntraSessionOverride(verified);
      const ctx = replica.tenantRuntime.resolveCurrentTenantContext(
        replica.entraAuth.createVerifiedSessionActorFromEntraSession(verified, {
          correlationId: `corr-r477-${actorPersonId}`,
        }),
        cfg,
      );
      try {
        return await replica.rbacRuntime.runWithActiveActorSession(
          {
            personId: actorPersonId,
            tenantId: cfg.tenantId,
            tokenRoles: roles,
            mfaVerified: true,
            expiresAtMs: Date.parse(expiresAt),
            verifiedSession: verified,
          },
          () => fn(ctx),
        );
      } finally {
        replica.entraAuth.setTestEntraSessionOverride(null);
      }
    };

    const sampleEnquiryPayload = (suffix: string) => ({
      status: 'New' as const,
      firstName: 'R477',
      lastName: `Caller-${suffix}`,
      email: `r477.${suffix}@notalawfirm.example`,
      phone: '029 2000 4770',
      practiceAreaId: 'pa_corp',
      workTypeSubcategoryId: 'wt_corp_ma',
      summary: `R477 two-replica enquiry ${suffix}`,
      notes: 'Testing R477 across independent module graphs',
      urgencyId: 'enquiry_urgency.standard',
      sourceId: 'source.website',
      assignedTeamId: 'TM-000001',
      assignedToId: 'P-000002',
      privacyNoticeGiven: true,
    });

    try {
      // Seed demo data on Replica A
      await runOnReplica(
        replicaA,
        'P-000001',
        ['admin', 'managing_partner', 'partner', 'fee_earner'],
        async (ctxA) => {
          await replicaA.services.resetAllDemoData('P-000001', ctxA);
        },
      );

      const baseFeeEarnerRole =
        replicaA.rbacRuntime.getDefaultTenantRbacConfig().roles['fee_earner']!;
      expect(baseFeeEarnerRole.permissions).toContain('enquiry:create');

      const overrideWithoutEnquiryCreate = {
        roles: {
          fee_earner: {
            ...baseFeeEarnerRole,
            permissions: baseFeeEarnerRole.permissions.filter(
              (p) => p !== 'enquiry:create',
            ),
          },
        },
      };

      // Step 1: Replica A sets an override that removes permission 'enquiry:create' from role 'fee_earner'.
      // On Replica B, a guarded action ('saveEnquiryAction') that needs 'enquiry:create' is denied.
      await runOnReplica(
        replicaA,
        'P-000004',
        ['admin'],
        async () => {
          const res = await replicaA.services.updateTenantRbacConfig(
            overrideWithoutEnquiryCreate,
            'P-000004',
            { mfaVerified: true },
          );
          expect(res.ok).toBe(true);
        },
      );

      const step1OnB = await runOnReplica(
        replicaB,
        'P-000002',
        ['fee_earner'],
        async () =>
          replicaB.actions.saveEnquiryAction(sampleEnquiryPayload('step1')),
      );
      expect(step1OnB).toMatchObject({
        ok: false,
        denied: true,
        code: 'FORBIDDEN',
      });

      // Step 2: Replica A clears the override.
      // Replica B allows the guarded action, with NO snapshot load in between.
      await runOnReplica(
        replicaA,
        'P-000004',
        ['admin'],
        async () => {
          const res = await replicaA.services.updateTenantRbacConfig(
            null,
            'P-000004',
            { mfaVerified: true },
          );
          expect(res.ok).toBe(true);
        },
      );

      const step2OnB = await runOnReplica(
        replicaB,
        'P-000002',
        ['fee_earner'],
        async () =>
          replicaB.actions.saveEnquiryAction(sampleEnquiryPayload('step2')),
      );
      expect('denied' in step2OnB && step2OnB.denied).toBe(false);
      expect(
        (step2OnB as { enquiry?: { id: string } | null }).enquiry?.id,
      ).toMatch(/^ENQ-\d{6}$/);

      // Step 3: Replica A sets the override again.
      // Replica B denies the guarded action.
      await runOnReplica(
        replicaA,
        'P-000004',
        ['admin'],
        async () => {
          const res = await replicaA.services.updateTenantRbacConfig(
            overrideWithoutEnquiryCreate,
            'P-000004',
            { mfaVerified: true },
          );
          expect(res.ok).toBe(true);
        },
      );

      const step3OnB = await runOnReplica(
        replicaB,
        'P-000002',
        ['fee_earner'],
        async () =>
          replicaB.actions.saveEnquiryAction(sampleEnquiryPayload('step3')),
      );
      expect(step3OnB).toMatchObject({
        ok: false,
        denied: true,
        code: 'FORBIDDEN',
      });

      // Also verify row_version optimistic concurrency on updateTenantRbacConfig:
      await expect(
        runOnReplica(replicaA, 'P-000004', ['admin'], async () =>
          replicaA.services.updateTenantRbacConfig(
            overrideWithoutEnquiryCreate,
            'P-000004',
            { mfaVerified: true, expectedRowVersion: 999 },
          ),
        ),
      ).rejects.toMatchObject({
        code: 'RBAC_CONFIG_CONCURRENCY_CONFLICT',
        message: expect.stringMatching(/RBAC_CONFIG_CONCURRENCY_CONFLICT/),
      });
    } finally {
      const { ctx, actorSession } = makeHostActorAndContext('P-000001');
      await runWithActiveActorSession(actorSession, () =>
        resetAllDemoData('P-000001', ctx),
      );
    }
  });

  it('R477 contract: src/server/rbacRuntime.ts holds zero module-level Map or Set instances and exports no process-wide override mutator', async () => {
    const rbacRuntimePath = path.resolve(
      __dirname,
      '../../src/server/rbacRuntime.ts',
    );
    const rawSource = fs.readFileSync(rbacRuntimePath, 'utf8');
    const strippedComments = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(strippedComments).not.toMatch(/\bnew\s+Map\b/);
    expect(strippedComments).not.toMatch(/\bnew\s+Set\b/);
    expect(strippedComments).not.toMatch(/\bsetRuntimeRbacConfigOverride\b/);
    expect(strippedComments).not.toMatch(/\btenantRbacConfigCacheByTenant\b/);
    expect(strippedComments).not.toMatch(/\bruntimeRbacConfigOverrideByTenant\b/);

    const rbacRuntimeMod = await import('@/server/rbacRuntime');
    expect('setRuntimeRbacConfigOverride' in rbacRuntimeMod).toBe(false);
  });

  it('R508: savePersonRecord returns person: null on every denied or validation-error path and strips payroll on save return & override updates', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000004');
    try {
      await runWithActiveActorSession(actorSession, async () => {
        await resetAllDemoData('P-000001', ctx);
        const target = (await getPartyRepository().getPersonById<Person>(
          ctx,
          'P-000002',
        ))!;
        expect(target.employment?.payroll?.externalPayrollReference).toBeTruthy();

        const feeEarnerCtx = makeHostActorAndContext('P-000006');
        const nonHrSession = {
          ...feeEarnerCtx.actorSession,
          personId: 'P-000006',
          tokenRoles: ['fee_earner'],
        };

        // 1. Non-HR caller failing blank-surname validation before permission check must receive person: null (never target.employment.payroll)
        await runWithActiveActorSession(nonHrSession, async () => {
          const blankNameRes = await savePersonRecord(
            { firstName: 'Dafydd', surname: '' },
            { id: 'P-000002', byId: 'P-000006', worksAtFirm: true },
          );
          expect(blankNameRes.errors?.name).toBeTruthy();
          expect(blankNameRes.person).toBeNull();

          // 2. Permission denial (employee:edit_core) must return person: null
          const forbiddenRes = await savePersonRecord(
            { firstName: 'Dafydd', surname: 'Evans' },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
              employmentSubmitted: { jobTitle: 'Blocked Change' },
            },
          );
          expect(forbiddenRes.code).toBe('FORBIDDEN');
          expect(forbiddenRes.person).toBeNull();
        });

        // 3. Actor with employee:edit_core (granted via override) but WITHOUT employee:payroll
        //    must get person: null on payroll denial and validation failures, and stripped payroll on success
        const coreOnlyTarget = (await getPartyRepository().getPersonById<Person>(
          ctx,
          'P-000006',
        ))!;
        await getPartyRepository().putPerson(ctx, {
          ...coreOnlyTarget,
          permissionOverrides: {
            grant: ['employee:edit_core'],
            revoke: ['employee:payroll', 'employee:sensitive'],
          },
        });
        const coreOnlySession = {
          ...makeHostActorAndContext('P-000006').actorSession,
          tokenRoles: ['fee_earner'],
        };

        await runWithActiveActorSession(coreOnlySession, async () => {
          const payrollDeniedRes = await savePersonRecord(
            { firstName: 'Dafydd', surname: 'Evans' },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
              employmentSubmitted: {
                payroll: {
                  externalPayrollReference: 'PAY-TAMPERED',
                  nationalInsuranceNumber: '',
                  bankAccountName: '',
                  bankSortCode: '',
                  bankAccountNumber: '',
                  starterDeclarationOrP45: '',
                  studentLoanPlan: '',
                  pensionAutoEnrolmentStatus: '',
                  pensionOptOutDate: null,
                },
              },
            },
          );
          expect(payrollDeniedRes.code).toBe('FORBIDDEN');
          expect(payrollDeniedRes.person).toBeNull();

          const empValidationFailRes = await savePersonRecord(
            { firstName: 'Dafydd', surname: 'Evans' },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
              employmentSubmitted: {
                jobTitle: 'Senior Associate',
                employeeNumber: '   ',
              },
            },
          );
          expect(empValidationFailRes.errors?.employeeNumber).toBeTruthy();
          expect(empValidationFailRes.person).toBeNull();

          const okSaveRes = await savePersonRecord(
            {
              firstName: target.firstName,
              surname: target.surname,
              preferredName: 'Daf Core Only',
            },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
            },
          );
          expect(okSaveRes.errors).toBeUndefined();
          expect(okSaveRes.person.employment?.payroll).toBeUndefined();

          // R539 (case 2): no-HR user passing forbidden security fields on existing employee gets person: null and zero sensitive leaks
          const permOverrideDeniedRes = await savePersonRecord(
            {
              firstName: 'Dafydd',
              surname: 'Evans',
              permissionOverrides: { grant: ['admin:access'], revoke: [] },
            },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
            },
          );
          expect(permOverrideDeniedRes.code).toBe('FORBIDDEN');
          expect(permOverrideDeniedRes.person).toBeNull();
          expect(JSON.stringify(permOverrideDeniedRes)).not.toContain('externalPayrollReference');
          expect(JSON.stringify(permOverrideDeniedRes)).not.toContain('admin:access');

          const entraOidDeniedRes = await savePersonRecord(
            {
              firstName: 'Dafydd',
              surname: 'Evans',
              entraObjectId: '00000000-0000-4000-8000-000000000999',
            },
            {
              id: 'P-000002',
              byId: 'P-000006',
              worksAtFirm: true,
            },
          );
          expect(entraOidDeniedRes.code).toBe('FORBIDDEN');
          expect(entraOidDeniedRes.person).toBeNull();
          expect(JSON.stringify(entraOidDeniedRes)).not.toContain('00000000-0000-4000-8000-000000000999');
        });

        // 4. Even for an employee:payroll holder, savePersonRecord & updatePersonPermissionOverrides never return raw payroll in bulk/save returns,
        //    and R555 strips permissionOverrides/entraObjectId for HR editors lacking rbac:manage_user_overrides/rbac:manage_config
        const p2WithRbacFields = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000002'))!;
        p2WithRbacFields.permissionOverrides = { grant: ['document:view'], revoke: [] };
        p2WithRbacFields.entraObjectId = '00000000-0000-4000-8000-000000000222';
        await getPartyRepository().putPerson(ctx, p2WithRbacFields);

        const nonRbacPartnerSession = makeVerifiedTestEntraSession('P-000001', { roles: ['partner'] });
        setTestEntraSessionOverride(nonRbacPartnerSession);
        await runWithActiveActorSession(
          {
            personId: 'P-000001',
            tenantId: nonRbacPartnerSession.tenantId,
            tokenRoles: nonRbacPartnerSession.mappedRoles,
            expiresAtMs: Date.parse(nonRbacPartnerSession.expiresAt),
            verifiedSession: nonRbacPartnerSession,
          },
          async () => {
            const partnerSaveRes = await savePersonRecord(
              {
                firstName: target.firstName,
                surname: target.surname,
                preferredName: 'Daf Partner Save',
              },
              {
                id: 'P-000002',
                byId: 'P-000001',
                worksAtFirm: true,
              },
            );
            expect(partnerSaveRes.errors).toBeUndefined();
            expect(partnerSaveRes.person.permissionOverrides).toBeUndefined();
            expect(partnerSaveRes.person.entraObjectId).toBeUndefined();
            const storedAfterPartner = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000002'))!;
            expect(storedAfterPartner.permissionOverrides).toEqual({
              grant: ['document:view'],
              revoke: [],
            });
            expect(storedAfterPartner.entraObjectId).toBe('00000000-0000-4000-8000-000000000222');
          },
        );
        setTestEntraSessionOverride(actorSession.verifiedSession);

        const adminSaveRes = await savePersonRecord(
          {
            firstName: target.firstName,
            surname: target.surname,
            preferredName: 'Daf Admin Save',
          },
          {
            id: 'P-000002',
            byId: 'P-000004',
            worksAtFirm: true,
          },
        );
        expect(adminSaveRes.errors).toBeUndefined();
        expect(adminSaveRes.person.employment?.payroll).toBeUndefined();
        expect(adminSaveRes.person.permissionOverrides).toEqual({
          grant: ['document:view'],
          revoke: [],
        });
        expect(adminSaveRes.person.entraObjectId).toBe('00000000-0000-4000-8000-000000000222');

        const overrideRes = await updatePersonPermissionOverrides(
          'P-000002',
          { grant: [], revoke: [] },
          'P-000004',
          { mfaVerified: true },
        );
        expect(overrideRes.ok).toBe(true);
        expect(overrideRes.person?.employment?.payroll).toBeUndefined();
      });
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', ctx);
    }
  });

  it('R513: omits payroll from getAppSnapshot and listRegistersWorkspaceDataRecord even for payroll holders, preserves stored payroll on non-payroll save, and gates per-person payroll read on view-payroll audit commit', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000004');
    try {
      await runWithActiveActorSession(actorSession, async () => {
        await resetAllDemoData('P-000001', ctx);
        const targetBefore = (await getPartyRepository().getPersonById<Person>(
          ctx,
          'P-000002',
        ))!;
        const expectedPayRef =
          targetBefore.employment?.payroll?.externalPayrollReference;
        expect(expectedPayRef).toBeTruthy();

        const auditPosBeforeSnap = await markAuditPosition();

        // 1. Bulk snapshot and registers workspace must NEVER include payroll (including currentUser, effectiveWorkPerson, employees) or write view-payroll audit entries
        const snap = await getAppSnapshot('P-000004');
        expect(snap.currentUser.employment?.payroll).toBeUndefined();
        expect(snap.effectiveWorkPerson.employment?.payroll).toBeUndefined();
        for (const e of snap.employees) {
          expect(e.employment?.payroll).toBeUndefined();
        }
        for (const p of snap.people) {
          expect(p.employment?.payroll).toBeUndefined();
        }
        // R538: effectiveWorkPerson resolved via demo showsWorkOfId must also carry filtered employment without payroll
        const adminPersonBefore = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000004'))!;
        const rawBaseForShowsWork = structuredClone(
          getActiveTenantRawBaseConfig() as Record<string, unknown>,
        );
        try {
          setActiveTenantConfigForTesting(
            {
              ...rawBaseForShowsWork,
              environment: 'test',
              hostingMode: 'multi_tenant',
              featureFlags: {
                ...((rawBaseForShowsWork.featureFlags as Record<string, unknown>) ?? {}),
                enableDemoMode: true,
              },
            },
            {
              tenantId: 'not-a-law-firm',
              environment: 'test',
              hostingMode: 'multi_tenant',
              featureFlags: {
                ...((rawBaseForShowsWork.featureFlags as Record<string, unknown>) ?? {}),
                enableDemoMode: true,
              },
            },
          );
          await getPartyRepository().putPerson(ctx, {
            ...adminPersonBefore,
            demo: true,
            showsWorkOfId: 'P-000002',
          });
          const snapWithShowsWork = await getAppSnapshot('P-000004');
          expect(snapWithShowsWork.effectiveWorkPerson.id).toBe('P-000002');
          expect(snapWithShowsWork.effectiveWorkPerson.employment?.payroll).toBeUndefined();
        } finally {
          setActiveTenantConfigForTesting(null);
          await getPartyRepository().putPerson(ctx, adminPersonBefore);
        }
        const regSnap = await listRegistersWorkspaceDataRecord();
        expect(regSnap.ok).toBe(true);
        if (regSnap.ok) {
          for (const p of regSnap.people) {
            expect(p.employment?.payroll).toBeUndefined();
          }
        }
        const payrollAuditsAfterBulk = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterBulk).toHaveLength(0);

        // 2. Unrevealed getEmployeeDetailsForUser (without logViewPayroll: true) must NOT return payroll or log view-payroll
        const unrevealed = await getEmployeeDetailsForUser('P-000002', 'P-000004');
        expect(unrevealed.employment?.payroll).toBeUndefined();
        const payrollAuditsAfterUnrevealed = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterUnrevealed).toHaveLength(0);

        // 3. Forced audit failure on getEmployeeDetailsForUser({ logViewPayroll: true }) rolls back and returns no payroll
        const hrAuditSpy = vi
          .spyOn(getHrAndRbacRepository(), 'appendHrAuditEntriesInTx')
          .mockRejectedValueOnce(new Error('R513_FORCED_PAYROLL_AUDIT_FAILURE'));
        try {
          await expect(
            getEmployeeDetailsForUser('P-000002', 'P-000004', {
              logViewPayroll: true,
            }),
          ).rejects.toThrow('R513_FORCED_PAYROLL_AUDIT_FAILURE');
        } finally {
          hrAuditSpy.mockRestore();
        }
        const payrollAuditsAfterFailedWrite = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterFailedWrite).toHaveLength(0);

        // 4. Positive control: getEmployeeDetailsForUser({ logViewPayroll: true }) returns payroll and commits view-payroll audit
        const revealed = await getEmployeeDetailsForUser('P-000002', 'P-000004', {
          logViewPayroll: true,
        });
        expect(revealed.employment?.payroll?.externalPayrollReference).toBe(
          expectedPayRef,
        );
        const payrollAuditsAfterReveal = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterReveal).toHaveLength(1);

        // 5. revealEmployeePayrollAction enforces employee:payroll and logs view-payroll for authorised reveal
        const feeEarnerVerified = makeVerifiedTestEntraSession('P-000002', {
          roles: ['fee_earner'],
        });
        setTestEntraSessionOverride(feeEarnerVerified);
        await runWithActiveActorSession(
          {
            personId: 'P-000002',
            tenantId: feeEarnerVerified.tenantId,
            tokenRoles: feeEarnerVerified.mappedRoles,
            expiresAtMs: Date.parse(feeEarnerVerified.expiresAt),
            verifiedSession: feeEarnerVerified,
          },
          async () => {
            const deniedActionRes = await revealEmployeePayrollAction('P-000002');
            expect(isActionDenied(deniedActionRes)).toBe(true);
            if (isActionDenied(deniedActionRes)) {
              expect(deniedActionRes.code).toBe('FORBIDDEN');
            }
          },
        );
        const payrollAuditsAfterDeniedAction = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterDeniedAction).toHaveLength(1);

        setTestEntraSessionOverride(actorSession.verifiedSession);
        const expectedNino = 'AB123456C';
        const expectedBankAccount = '87654321';
        await getHrAndRbacRepository().putEmployeeSensitiveRecord(ctx, {
          personId: 'P-000002',
          payroll: {
            ...targetBefore.employment!.payroll!,
            nationalInsuranceNumber: expectedNino,
            bankAccountName: 'Dafydd Evans',
            bankSortCode: '12-34-56',
            bankAccountNumber: expectedBankAccount,
            buildingSocietyRollNumber: 'BSR-123',
          },
          updatedById: 'P-000004',
          updatedAt: new Date().toISOString(),
        });

        // R553: default mode returns server-masked NI/bank details for profile viewing
        const revealMaskedRes = await revealEmployeePayrollAction('P-000002');
        expect(isActionDenied(revealMaskedRes)).toBe(false);
        if (!isActionDenied(revealMaskedRes)) {
          expect(revealMaskedRes.payroll?.externalPayrollReference).toBe(expectedPayRef);
          expect(revealMaskedRes.payroll?.nationalInsuranceNumber.startsWith('•')).toBe(true);
          expect(revealMaskedRes.payroll?.nationalInsuranceNumber).not.toBe(expectedNino);
          expect(revealMaskedRes.payroll?.bankAccountNumber.startsWith('•')).toBe(true);
          expect(revealMaskedRes.payroll?.bankAccountNumber).not.toBe(expectedBankAccount);
          expect(revealMaskedRes.payroll?.bankAccountName).toBe('');
          expect(revealMaskedRes.payroll?.buildingSocietyRollNumber).toBe('');
        }

        // R553: full mode returns raw NI/bank details for editing
        const revealActionRes = await revealEmployeePayrollAction('P-000002', {
          mode: 'full',
        });
        expect(isActionDenied(revealActionRes)).toBe(false);
        if (!isActionDenied(revealActionRes)) {
          expect(revealActionRes.payroll?.externalPayrollReference).toBe(expectedPayRef);
          expect(revealActionRes.payroll?.nationalInsuranceNumber).toBe(expectedNino);
          expect(revealActionRes.payroll?.bankAccountNumber).toBe(expectedBankAccount);
        }
        const payrollAuditsAfterAction = (
          await auditEntriesForRecord('employee_payroll', 'P-000002', auditPosBeforeSnap)
        ).filter((a) => a.action === 'view-payroll');
        expect(payrollAuditsAfterAction).toHaveLength(3);

        // R540: Non-employee contact and employee with null payroll must NOT write false view-payroll audit entries
        const allPeopleBeforeR540 = await getPartyRepository().listAllPeople<Person>(ctx);
        const externalContact = allPeopleBeforeR540.find(
          (p) => !p.isEmployee && !p.employment && !p.mergedIntoId,
        )!;
        expect(externalContact).toBeDefined();
        const r540Mark = await markAuditPosition();
        const contactReveal = await getEmployeeDetailsForUser(externalContact.id, 'P-000004', {
          logViewPayroll: true,
        });
        expect(contactReveal.employment).toBeNull();
        expect(
          (await auditEntriesForRecord('employee_payroll', externalContact.id, r540Mark)).filter(
            (a) => a.action === 'view-payroll',
          ),
        ).toHaveLength(0);

        const noPayrollEmpDetails = await getEmployeeDetailsForUser('P-000010', 'P-000004', {
          logViewPayroll: true,
        });
        // Check a person whose sensitive payroll_json is explicitly cleared
        await getHrAndRbacRepository().putEmployeeSensitiveRecord(ctx, {
          personId: 'P-000010',
          payroll: null,
          updatedById: 'P-000004',
          updatedAt: new Date().toISOString(),
        });
        const r540NullPayMark = await markAuditPosition();
        const nullPayReveal = await getEmployeeDetailsForUser('P-000010', 'P-000004', {
          logViewPayroll: true,
        });
        expect(nullPayReveal.employment?.payroll).toBeUndefined();
        expect(
          (await auditEntriesForRecord('employee_payroll', 'P-000010', r540NullPayMark)).filter(
            (a) => a.action === 'view-payroll',
          ),
        ).toHaveLength(0);
        void noPayrollEmpDetails;

        // 6. Editing non-payroll employment fields using the payroll-stripped snapshot person must preserve stored payroll in PostgreSQL
        const dafyddFromSnap = snap.people.find((p) => p.id === 'P-000002')!;
        expect(dafyddFromSnap.employment?.payroll).toBeUndefined();
        const nonPayrollEdit = await savePersonRecord(
          {
            ...dafyddFromSnap,
            preferredName: 'Daf Non-Payroll Edit',
          },
          {
            id: dafyddFromSnap.id,
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: {
              ...dafyddFromSnap.employment,
              jobTitle: 'Senior Associate (Updated Non-Payroll)',
            },
          },
        );
        expect(nonPayrollEdit.errors).toBeUndefined();
        const storedAfterEdit = (await getPartyRepository().getPersonById<Person>(
          ctx,
          'P-000002',
        ))!;
        expect(storedAfterEdit.employment?.payroll?.externalPayrollReference).toBe(
          expectedPayRef,
        );
        expect(storedAfterEdit.employment?.jobTitle).toBe(
          'Senior Associate (Updated Non-Payroll)',
        );
      });
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', ctx);
    }
  });

  it('R592: savePersonRecord synchronises team membership via Team.departmentId even when the team display name is renamed', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000004');
    try {
      await resetAllDemoData('P-000001', ctx);
      const hrRepo = getHrAndRbacRepository();
      const existingTeams = await hrRepo.listAllTeams<TenantTeamRecord>(ctx);
      const corpTeam = existingTeams.find((t) =>
        t.name.toLowerCase().includes('corporate'),
      )!;
      expect(corpTeam).toBeDefined();

      // Admin renames team and ensures stable departmentId link
      await hrRepo.putTeam(ctx, {
        ...corpTeam,
        name: 'Commercial Advisory Hub',
        departmentId: 'DEPT-CORP',
      });

      const res = await runWithActiveActorSession(actorSession, () =>
        savePersonRecord(
          {
            firstName: 'Nia',
            surname: 'Griffiths',
            dateOfBirth: '1988-05-12',
            employeeRoleId: 'employee_role.partner',
            emails: [
              {
                id: 'EM-R592-1',
                address: 'nia.griffiths@notalawfirm.example',
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: {
              departmentId: 'DEPT-CORP',
              roleType: 'Partner/Member',
              jobTitle: 'Commercial Partner',
              employeeNumber: 'EMP-9592',
            },
          },
        ),
      );

      expect(res.errors).toBeUndefined();
      expect(res.person?.id).toBeTruthy();

      const updatedTeam = (await hrRepo.listAllTeams<TenantTeamRecord>(ctx)).find(
        (t) => t.id === corpTeam.id,
      )!;
      expect(updatedTeam.memberIds).toContain(res.person!.id);
      expect(updatedTeam.leadIds).toContain(res.person!.id);
    } finally {
      await resetAllDemoData('P-000001', ctx);
    }
  });

  it('S1-09a (ADR 0044) Cases A-D: getEmployeeDetailsForUser redacts barriered matters in conflictCheckOnHire across Cases A-D', async () => {
    const { ctx } = makeHostActorAndContext('P-000001');
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();
    const partyRepo = getPartyRepository();
    const hrRepo = getHrAndRbacRepository();

    try {
      await resetAllDemoData('P-000001', ctx);
      await barrierRepo.clearTenantData(ctx);

      const baseMatter = structuredClone(
        loadCommittedSeedStore().matters.find((m) => !m.isStaffMatter)!,
      );
      const barrierMatterId = 'M-S109A-HR-B1';
      const staffMatterId = 'M-S109A-HR-S1';

      await matterRepo.putMatter(ctx, {
        ...baseMatter,
        id: barrierMatterId,
        matterNumber: 'NLF-HR-B1',
        title: 'S1-09a HR Conflict Barrier Matter',
        isStaffMatter: false,
        hasEthicalWall: false,
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000006',
        leadFeeEarnerId: 'P-000006',
        teamMemberIds: ['P-000001', 'P-000006'],
        restrictedAccessUserIds: [],
      });
      await matterRepo.putMatter(
        ctx,
        {
          ...baseMatter,
          id: staffMatterId,
          matterNumber: 'NLF-HR-S1',
          title: 'S1-09a HR Conflict Staff Matter',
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

      // Overlapping B1 allow [P-000001, P-000002] + B2 allow [P-000001] deny [P-000002]
      await barrierRepo.withTenantTransaction(ctx, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'S1-09a HR Allow B1',
          reason: 'Cases A-C allow P1 and P2',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: barrierMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'S1-09a HR Deny B2',
          reason: 'Case C deny P2 while preserving P1',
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

      const targetEmp = (await partyRepo.getPersonById<Person>(ctx, 'P-000010'))!;
      const existingEmp =
        (await hrRepo.getEmploymentRecord<EmploymentRecord>(ctx, 'P-000010')) ??
        targetEmp.employment!;
      const conflictOnHire = {
        checkedAt: '2026-11-10T10:00:00.000Z',
        checkedById: 'P-000004',
        openMatterIds: [barrierMatterId, staffMatterId],
        flaggedToRisk: true,
        informationBarrierConsidered: true,
        riskNotes: 'Conflict check flagged barrierMatter and staffMatter.',
      };
      const updatedEmp: EmploymentRecord = {
        ...existingEmp,
        conflictCheckOnHire: conflictOnHire,
      };
      await hrRepo.putEmploymentRecord(
        ctx,
        'P-000010',
        updatedEmp as unknown as import('@platform/core').TenantEmploymentRecord,
      );
      await partyRepo.putPerson(ctx, {
        ...targetEmp,
        employment: updatedEmp,
      });

      const readHireAs = async (viewerId: string, roles: readonly string[]) => {
        const verified = makeVerifiedTestEntraSession(viewerId, { roles: [...roles] });
        setTestEntraSessionOverride(verified);
        return runWithActiveActorSession(
          {
            personId: viewerId,
            tenantId: verified.tenantId,
            tokenRoles: verified.mappedRoles,
            expiresAtMs: Date.parse(verified.expiresAt),
            verifiedSession: verified,
          },
          () => getEmployeeDetailsForUser('P-000010', viewerId),
        );
      };

      // Positive control: P-000001 sees both openMatterIds
      const p1Res = await readHireAs('P-000001', ['partner']);
      expect(p1Res.employment?.conflictCheckOnHire?.openMatterIds).toEqual([
        barrierMatterId,
        staffMatterId,
      ]);

      // Case A (P-000006 named supervisor on barrierMatter) sees neither
      const p6Res = await readHireAs('P-000006', ['fee_earner']);
      expect(p6Res.employment?.conflictCheckOnHire?.openMatterIds).toEqual([]);
      expect(p6Res.employment?.conflictCheckOnHire?.riskNotes).toContain('details hidden');

      // Case B + Case D pre-barrier: P-000003 (risk_compliance / matter:restricted:access) omits barrierMatter, sees staffMatter
      const p3PreRes = await readHireAs('P-000003', ['risk_compliance']);
      expect(p3PreRes.employment?.conflictCheckOnHire?.openMatterIds).toEqual([staffMatterId]);
      expect(p3PreRes.employment?.conflictCheckOnHire?.riskNotes).toContain('NLF-HR-S1');
      expect(p3PreRes.employment?.conflictCheckOnHire?.riskNotes).not.toContain('NLF-HR-B1');

      // Case C (P-000002 B1 allow + B2 deny) sees neither
      const p2Res = await readHireAs('P-000002', ['partner']);
      expect(p2Res.employment?.conflictCheckOnHire?.openMatterIds).toEqual([]);

      // Case D post-barrier: place B3 (allow P-000001) on staffMatter -> P-000003 now loses staffMatter too
      await barrierRepo.withTenantTransaction(ctx, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'S1-09a HR Staff Wall B3',
          reason: 'Case D blocks P-000003 once barrier active',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: staffMatterId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        }),
      );

      const p3PostRes = await readHireAs('P-000003', ['risk_compliance']);
      expect(p3PostRes.employment?.conflictCheckOnHire?.openMatterIds).toEqual([]);
      expect(p3PostRes.employment?.conflictCheckOnHire?.riskNotes).not.toContain('NLF-HR-S1');

      const p1PostRes = await readHireAs('P-000001', ['partner']);
      expect(p1PostRes.employment?.conflictCheckOnHire?.openMatterIds).toEqual([
        barrierMatterId,
        staffMatterId,
      ]);
    } finally {
      setTestEntraSessionOverride(null);
      await barrierRepo.clearTenantData(ctx).catch(() => undefined);
      await resetAllDemoData('P-000001', ctx);
    }
  });
});
