import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPermissionRequestCache,
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantHrAndRbacRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  TenantPmsRepository,
  type TenantContext,
  type TenantPmsExtractDataset,
} from '@platform/core';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { isActionDenied } from '@/domain/actionResult';
import { resolvePersonAuthoritativeRoles } from '@/domain/rbac';
import type { Person, Team } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import { getDefaultTenantRbacConfig } from '@/server/rbacRuntime';
import {
  createRecordFromPms,
  savePersonRecord,
  updateEmployeeRoleSetting,
  updateTenantRbacConfig,
} from '@/server/services';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';

function makeTenantCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = ['partner', 'risk_compliance', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    correlationId: `s1-exit-l-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

function setSessionForActor(params: {
  personId: string;
  tenantId: string;
  roles: string[];
  mfaVerified?: boolean;
}) {
  setTestEntraSessionOverride({
    personId: params.personId,
    tenantId: params.tenantId,
    oid: `oid-${params.tenantId}-${params.personId}`,
    tid: `tid-${params.tenantId}`,
    sub: params.personId,
    email: `${params.personId.toLowerCase()}@${params.tenantId}.example`,
    displayName: `Actor ${params.personId}`,
    entraRoles: params.roles,
    mappedRoles: params.roles,
    entraGroups: [],
    mfaVerified: params.mfaVerified ?? false,
    amr: params.mfaVerified ? ['pwd', 'mfa'] : ['pwd'],
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

function makeEmptyPmsDataset(): TenantPmsExtractDataset {
  return {
    extractInfo: {
      asAtDate: '2026-10-31',
      importedAt: '2026-10-31T10:00:00.000Z',
      sourceFile: 'synthetic-r1007.xlsx',
    },
    feeEarners: [],
    clients: [],
    matters: [],
    feeEstimates: [],
    invoices: [],
    timeEntries: [],
    disbursements: [],
    payments: [],
    clientAccount: [],
  };
}

describe('Stage 1 exit review — Group L (R1007 D5 employee role paths)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(
      originalConfig as unknown as Record<string, unknown>,
    );
    clearPermissionRequestCache();
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R1007 (D5): savePersonRecord, updateEmployeeRoleSetting, and PMS employee import enforce MFA barrier:manage whenever resolved roles change barrier:view/manage, across two tenants with tampered-ID and forged-claim rejection', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const cfgAlpha = loadAndValidateTenantConfig(
      {
        ...notALawFirmConfig,
        tenantId: tenantAlpha,
        hostingMode: 'multi_tenant',
      },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      {
        ...notALawFirmConfig,
        tenantId: tenantBravo,
        hostingMode: 'multi_tenant',
      },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );

    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: cfgAlpha as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: cfgBravo as never,
      store: seed,
      clearFirst: true,
    });

    const partyRepo = new TenantPartyRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const auditRepo = new TenantAuditRepository();
    const pmsRepo = new TenantPmsRepository();

    const bravoPeopleBefore = (
      await partyRepo.listAllPeople<Person>(ctxBravo)
    ).map((p) => p.id);

    const baseEmp = structuredClone(
      seed.people.find((p) => p.id === 'P-000002')!,
    ) as Person;
    const baseAdmin = structuredClone(
      seed.people.find((p) => p.id === 'P-000004')!,
    ) as Person;
    const riskRoleChoice = seed.values.find(
      (v) =>
        v.listKey === 'employee_role' &&
        v.id === 'employee_role.risk_and_compliance' &&
        v.active,
    );
    expect(riskRoleChoice).toBeDefined();

    const defaultDeptId = baseEmp.employment?.departmentId || 'DEPT-CORP';
    const makeCoreEmp = (
      id: string,
      employeeNumber: string,
      roleType: 'Fee earner' | 'Business services',
      jobTitle: string,
    ) =>
      baseEmp.employment
        ? {
            ...structuredClone(baseEmp.employment),
            personId: id,
            employeeNumber,
            roleType,
            jobTitle,
            departmentId: defaultDeptId,
            lineManagerId: 'P-000001',
            feeEarner: baseEmp.employment.feeEarner
              ? {
                  ...structuredClone(baseEmp.employment.feeEarner),
                  timekeeperCode: `TK-${employeeNumber}`,
                }
              : null,
          }
        : null;

    const hrEditor: Person = {
      ...baseEmp,
      id: 'P-HR-EDITOR-R1007',
      firstName: 'Carys',
      surname: 'MorganR1007',
      dateOfBirth: '1986-04-12',
      roles: ['fee_earner'],
      appRole: 'fee_earner',
      employeeRoleId: 'employee_role.fee_earner',
      employment: makeCoreEmp('P-HR-EDITOR-R1007', 'EMP-R1007-HR', 'Fee earner', 'Fee earner'),
      permissionOverrides: {
        grant: [
          'employee:view_core',
          'employee:edit_core',
          'contact:create',
          'contact:edit',
        ],
        revoke: [],
        updatedAt: '2026-11-15T10:00:00.000Z',
        updatedByUserId: 'P-000001',
      },
    };
    const pureAdmin: Person = {
      ...baseAdmin,
      id: 'P-PURE-ADMIN-R1007',
      firstName: 'Huw',
      surname: 'AdminR1007',
      dateOfBirth: '1984-02-10',
      roles: ['admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.system_administrator',
      employment: makeCoreEmp('P-PURE-ADMIN-R1007', 'EMP-R1007-ADM', 'Business services', 'System administrator'),
      permissionOverrides: undefined,
    };
    const mfaBarrierManager: Person = {
      ...baseAdmin,
      id: 'P-BM-ADMIN-R1007',
      firstName: 'Bethan',
      surname: 'BarrierMgrR1007',
      dateOfBirth: '1982-06-15',
      roles: ['managing_partner', 'admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.partner',
      employment: makeCoreEmp('P-BM-ADMIN-R1007', 'EMP-R1007-BM', 'Business services', 'Managing partner'),
      permissionOverrides: undefined,
    };
    const legacyFeeEarnerNoRoles: Person = {
      ...baseEmp,
      id: 'P-LEGACY-FE-R1007',
      firstName: 'Trystan',
      surname: 'FeeEarnerR1007',
      dateOfBirth: '1987-09-20',
      roles: undefined,
      appRole: undefined,
      employeeRoleId: 'employee_role.fee_earner',
      permissionOverrides: undefined,
      employment: makeCoreEmp('P-LEGACY-FE-R1007', 'EMP-R1007-FE', 'Fee earner', 'Solicitor'),
    };
    const legacyRiskNoRoles: Person = {
      ...baseEmp,
      id: 'P-LEGACY-RISK-R1007',
      firstName: 'Nia',
      surname: 'RiskEmpR1007',
      dateOfBirth: '1985-11-05',
      roles: undefined,
      appRole: undefined,
      employeeRoleId: 'employee_role.risk_and_compliance',
      permissionOverrides: undefined,
      employment: makeCoreEmp('P-LEGACY-RISK-R1007', 'EMP-R1007-RISK', 'Business services', 'Risk officer'),
    };
    const bravoOnlyEmp: Person = {
      ...baseEmp,
      id: 'P-BRAVO-EMP-R1007',
      firstName: 'Gareth',
      surname: 'BravoOnlyR1007',
      dateOfBirth: '1989-03-18',
      roles: undefined,
      appRole: undefined,
      employeeRoleId: 'employee_role.fee_earner',
      employment: makeCoreEmp('P-BRAVO-EMP-R1007', 'EMP-R1007-BRV', 'Fee earner', 'Fee earner'),
      permissionOverrides: undefined,
    };

    await Promise.all([
      partyRepo.putPerson(ctxAlpha, hrEditor),
      partyRepo.putPerson(ctxAlpha, pureAdmin),
      partyRepo.putPerson(ctxAlpha, mfaBarrierManager),
      partyRepo.putPerson(ctxAlpha, legacyFeeEarnerNoRoles),
      partyRepo.putPerson(ctxAlpha, legacyRiskNoRoles),
      partyRepo.putPerson(ctxBravo, bravoOnlyEmp),
    ]);

    const workEmailTypeId = seed.values.find(
      (v) => v.listKey === 'email_type' && v.label === 'Work',
    )?.id ?? 'email_type.work';

    const alphaCountBefore = (
      await partyRepo.listAllPeople<Person>(ctxAlpha)
    ).length;

    // 1. HR editor with MFA creates new employee with employee_role.risk_and_compliance -> FORBIDDEN, no row, content-free audit
    setSessionForActor({
      personId: hrEditor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: true,
    });
    const newRiskAuditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      'new-person',
      { limit: 50 },
    );
    const createRiskDenied = await savePersonRecord(
      {
        firstName: 'Dylan',
        surname: 'DaviesR1007',
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
        emails: [
          {
            id: 'EM-R1007-1',
            address: 'dylan.davies.r1007@notalawfirm.example',
            typeId: workEmailTypeId,
            isPrimary: true,
          },
        ],
      },
      { byId: hrEditor.id, mfaVerified: true },
    );
    expect(isActionDenied(createRiskDenied)).toBe(true);
    expect(createRiskDenied.code).toBe('FORBIDDEN');
    expect(createRiskDenied.person).toBeNull();
    expect((await partyRepo.listAllPeople<Person>(ctxAlpha)).length).toBe(
      alphaCountBefore,
    );
    const newRiskAuditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      'new-person',
      { limit: 50 },
    );
    expect(newRiskAuditsAfter.length).toBe(newRiskAuditsBefore.length + 1);
    const createDenialRow = newRiskAuditsAfter[0]!;
    expect(createDenialRow.action).toBe('rbac-barrier-change-denied');
    expect(createDenialRow.oldValue).toBeNull();
    expect(createDenialRow.newValue).toBeNull();
    expect(JSON.stringify(createDenialRow)).not.toContain('Dylan');
    expect(JSON.stringify(createDenialRow)).not.toContain('DaviesR1007');
    expect(JSON.stringify(createDenialRow)).not.toContain(
      'dylan.davies.r1007@notalawfirm.example',
    );

    const makeEmpSubmit = (
      roleType: 'Fee earner' | 'Business services',
      employeeNumber: string,
      jobTitle: string,
    ) => ({
      roleType,
      engagementType: 'Employee' as const,
      status: 'Active' as const,
      employeeNumber,
      jobTitle,
      departmentId: defaultDeptId,
      lineManagerId: 'P-000001',
    });

    // 2. HR editor with MFA edits existing employee without roles (fee_earner -> risk_and_compliance) -> FORBIDDEN, unchanged
    const editToRiskAuditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    const editToRiskDenied = await savePersonRecord(
      {
        firstName: legacyFeeEarnerNoRoles.firstName,
        surname: legacyFeeEarnerNoRoles.surname,
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
      },
      {
        id: legacyFeeEarnerNoRoles.id,
        byId: hrEditor.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Business services', 'EMP-R1007-FE', 'Risk Officer'),
      },
    );
    expect(isActionDenied(editToRiskDenied)).toBe(true);
    expect(editToRiskDenied.code).toBe('FORBIDDEN');
    expect(editToRiskDenied.person).toBeNull();
    const persistedLegacyFe = await partyRepo.getPersonById<Person>(
      ctxAlpha,
      legacyFeeEarnerNoRoles.id,
    );
    expect(persistedLegacyFe?.employeeRoleId).toBe('employee_role.fee_earner');
    const editToRiskAuditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    expect(editToRiskAuditsAfter.length).toBe(editToRiskAuditsBefore.length + 1);
    expect(editToRiskAuditsAfter[0]!.action).toBe('rbac-barrier-change-denied');

    // 3. HR editor with MFA moves an existing risk_and_compliance employee (no roles array) away from risk_and_compliance -> FORBIDDEN
    const moveAwayDenied = await savePersonRecord(
      {
        firstName: legacyRiskNoRoles.firstName,
        surname: legacyRiskNoRoles.surname,
        isEmployee: true,
      },
      {
        id: legacyRiskNoRoles.id,
        byId: hrEditor.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Fee earner', 'EMP-R1007-RISK', 'Solicitor'),
      },
    );
    expect(isActionDenied(moveAwayDenied)).toBe(true);
    expect(moveAwayDenied.code).toBe('FORBIDDEN');
    expect(moveAwayDenied.person).toBeNull();
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, legacyRiskNoRoles.id))
        ?.employeeRoleId,
    ).toBe('employee_role.risk_and_compliance');

    // 4. Custom role carrying barrier:view used via employee_role.<key> -> refused for HR editor, allowed for MFA barrier manager
    const baseRbac = getDefaultTenantRbacConfig(tenantAlpha);
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const addCustomBarrierRole = await updateTenantRbacConfig(
      {
        roles: {
          ...baseRbac.roles,
          barrier_auditor: {
            key: 'barrier_auditor',
            label: 'Barrier Auditor',
            permissions: ['employee:view_core', 'barrier:view'],
          },
        },
      },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(addCustomBarrierRole.ok).toBe(true);

    setSessionForActor({
      personId: hrEditor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: true,
    });
    const customRoleDenied = await savePersonRecord(
      {
        firstName: 'Seren',
        surname: 'AuditorR1007',
        dateOfBirth: '1988-05-14',
        isEmployee: true,
        employeeRoleId: 'employee_role.barrier_auditor',
        emails: [
          {
            id: 'EM-R1007-4',
            address: 'seren.auditor.r1007@notalawfirm.example',
            typeId: workEmailTypeId,
            isPrimary: true,
          },
        ],
      },
      {
        byId: hrEditor.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Business services', 'EMP-R1007-4A', 'Barrier Auditor'),
      },
    );
    expect(isActionDenied(customRoleDenied)).toBe(true);
    expect(customRoleDenied.code).toBe('FORBIDDEN');
    expect(customRoleDenied.person).toBeNull();

    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const customRoleOk = await savePersonRecord(
      {
        firstName: 'Seren',
        surname: 'AuditorAllowedR1007',
        dateOfBirth: '1988-05-14',
        isEmployee: true,
        employeeRoleId: 'employee_role.barrier_auditor',
        emails: [
          {
            id: 'EM-R1007-4B',
            address: 'seren.allowed.r1007@notalawfirm.example',
            typeId: workEmailTypeId,
            isPrimary: true,
          },
        ],
      },
      {
        byId: mfaBarrierManager.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Business services', 'EMP-R1007-4B', 'Barrier Auditor'),
      },
    );
    expect(isActionDenied(customRoleOk)).toBe(false);
    expect(customRoleOk.errors).toBeUndefined();
    expect(customRoleOk.person?.employeeRoleId).toBe('employee_role.barrier_auditor');
    expect(
      resolvePersonAuthoritativeRoles(
        customRoleOk.person,
        await hrRepo.listAllTeams<Team>(ctxAlpha),
        ['barrier_auditor'],
      ),
    ).toEqual(['barrier_auditor']);

    // 6. Same barrier:manage holder WITHOUT MFA cannot perform cases 1 or 2 -> refused
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
    });
    const noMfaCreateDenied = await savePersonRecord(
      {
        firstName: 'Lowri',
        surname: 'NoMfaR1007',
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
      },
      { byId: mfaBarrierManager.id, mfaVerified: false },
    );
    expect(isActionDenied(noMfaCreateDenied)).toBe(true);
    expect(['FORBIDDEN', 'MFA_REQUIRED']).toContain(noMfaCreateDenied.code);
    expect(noMfaCreateDenied.person).toBeNull();

    const noMfaEditAuditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    const noMfaEditDenied = await savePersonRecord(
      {
        firstName: legacyFeeEarnerNoRoles.firstName,
        surname: legacyFeeEarnerNoRoles.surname,
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
      },
      {
        id: legacyFeeEarnerNoRoles.id,
        byId: mfaBarrierManager.id,
        mfaVerified: false,
        employmentSubmitted: makeEmpSubmit('Business services', 'EMP-R1007-FE', 'Risk Officer'),
      },
    );
    expect(isActionDenied(noMfaEditDenied)).toBe(true);
    expect(noMfaEditDenied.code).toBe('FORBIDDEN');
    expect(noMfaEditDenied.person).toBeNull();
    const noMfaEditAuditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    expect(noMfaEditAuditsAfter.length).toBe(noMfaEditAuditsBefore.length + 1);
    expect(noMfaEditAuditsAfter[0]!.action).toBe('rbac-barrier-change-denied');

    // 5. MFA barrier:manage holder performs cases 1 and 2 -> both succeed and resolve to ['risk_compliance']
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const allTeamsAlpha = await hrRepo.listAllTeams<Team>(ctxAlpha);
    const bmCreateOk = await savePersonRecord(
      {
        firstName: 'Elin',
        surname: 'ComplianceNewR1007',
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
        emails: [
          {
            id: 'EM-R1007-5',
            address: 'elin.compliance.r1007@notalawfirm.example',
            typeId: workEmailTypeId,
            isPrimary: true,
          },
        ],
      },
      { byId: mfaBarrierManager.id, mfaVerified: true },
    );
    expect(isActionDenied(bmCreateOk)).toBe(false);
    expect(bmCreateOk.errors).toBeUndefined();
    expect(bmCreateOk.person?.id).toBeTruthy();
    expect(
      resolvePersonAuthoritativeRoles(bmCreateOk.person, allTeamsAlpha, [
        'barrier_auditor',
      ]),
    ).toEqual(['risk_compliance']);

    const bmPromoteOk = await savePersonRecord(
      {
        firstName: legacyFeeEarnerNoRoles.firstName,
        surname: legacyFeeEarnerNoRoles.surname,
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
      },
      {
        id: legacyFeeEarnerNoRoles.id,
        byId: mfaBarrierManager.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Business services', 'EMP-R1007-FE', 'Risk Officer'),
      },
    );
    expect(isActionDenied(bmPromoteOk)).toBe(false);
    expect(bmPromoteOk.errors).toBeUndefined();
    expect(
      resolvePersonAuthoritativeRoles(bmPromoteOk.person, allTeamsAlpha, [
        'barrier_auditor',
      ]),
    ).toEqual(['risk_compliance']);

    // Restore legacyFeeEarnerNoRoles back to fee_earner cleanly before Case 8
    const bmRestoreFe = await savePersonRecord(
      {
        firstName: legacyFeeEarnerNoRoles.firstName,
        surname: legacyFeeEarnerNoRoles.surname,
        isEmployee: true,
        employeeRoleId: 'employee_role.fee_earner',
      },
      {
        id: legacyFeeEarnerNoRoles.id,
        byId: mfaBarrierManager.id,
        mfaVerified: true,
        employmentSubmitted: makeEmpSubmit('Fee earner', 'EMP-R1007-FE', 'Solicitor'),
      },
    );
    expect(isActionDenied(bmRestoreFe)).toBe(false);
    expect(bmRestoreFe.errors).toBeUndefined();

    // 7. HR editor creates normal fee-earner employee -> succeeds (existing behaviour unchanged)
    setSessionForActor({
      personId: hrEditor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: true,
    });
    const hrCreateFeOk = await savePersonRecord(
      {
        firstName: 'Iwan',
        surname: 'NormalFeeEarnerR1007',
        isEmployee: true,
        employeeRoleId: 'employee_role.fee_earner',
        emails: [
          {
            id: 'EM-R1007-7',
            address: 'iwan.fe.r1007@notalawfirm.example',
            typeId: workEmailTypeId,
            isPrimary: true,
          },
        ],
      },
      { byId: hrEditor.id, mfaVerified: true },
    );
    expect(isActionDenied(hrCreateFeOk)).toBe(false);
    expect(hrCreateFeOk.errors).toBeUndefined();
    expect(hrCreateFeOk.person?.id).toBeTruthy();
    expect(resolvePersonAuthoritativeRoles(hrCreateFeOk.person, allTeamsAlpha)).toEqual([
      'fee_earner',
    ]);

    // 8. updateEmployeeRoleSetting: when enquiries_coordinator carries barrier:view, pure admin cannot switch appRole to call_handler, but can switch to team_lead
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const addBarrierToCallHandler = await updateTenantRbacConfig(
      {
        roles: {
          ...addCustomBarrierRole.rbacConfig!.roles,
          enquiries_coordinator: {
            ...addCustomBarrierRole.rbacConfig!.roles.enquiries_coordinator,
            permissions: Array.from(
              new Set([
                ...addCustomBarrierRole.rbacConfig!.roles.enquiries_coordinator
                  .permissions,
                'barrier:view',
              ]),
            ),
          },
        },
      },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(addBarrierToCallHandler.ok).toBe(true);

    setSessionForActor({
      personId: pureAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });
    const appRoleBefore = (
      await partyRepo.getPersonById<Person>(ctxAlpha, legacyFeeEarnerNoRoles.id)
    )?.appRole ?? null;
    const appRoleAuditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    const appRoleBarrierDenied = await updateEmployeeRoleSetting(
      legacyFeeEarnerNoRoles.id,
      'call_handler',
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(appRoleBarrierDenied.ok).toBe(false);
    expect(appRoleBarrierDenied.code).toBe('FORBIDDEN');
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, legacyFeeEarnerNoRoles.id))
        ?.appRole ?? null,
    ).toBe(appRoleBefore);
    const appRoleAuditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      legacyFeeEarnerNoRoles.id,
      { limit: 50 },
    );
    expect(appRoleAuditsAfter.length).toBe(appRoleAuditsBefore.length + 1);
    expect(appRoleAuditsAfter[0]!.action).toBe('rbac-barrier-change-denied');

    const nonBarrierAppRoleOk = await updateEmployeeRoleSetting(
      legacyFeeEarnerNoRoles.id,
      'team_lead',
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(nonBarrierAppRoleOk.ok).toBe(true);
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, legacyFeeEarnerNoRoles.id))
        ?.appRole,
    ).toBe('team_lead');

    // Also verify external contact creation with internalSystemStep succeeds even if fee_earner held barrier:view
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    await updateTenantRbacConfig(
      {
        roles: {
          ...addBarrierToCallHandler.rbacConfig!.roles,
          fee_earner: {
            ...addBarrierToCallHandler.rbacConfig!.roles.fee_earner,
            permissions: Array.from(
              new Set([
                ...addBarrierToCallHandler.rbacConfig!.roles.fee_earner.permissions,
                'barrier:view',
              ]),
            ),
          },
        },
      },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    setSessionForActor({
      personId: hrEditor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: true,
    });
    const externalContactOk = await savePersonRecord(
      {
        firstName: 'Sioned',
        surname: 'EnquiryContactR1007',
        emails: [],
      },
      { byId: hrEditor.id, internalSystemStep: 'enquiry_conversion' },
    );
    expect(isActionDenied(externalContactOk)).toBe(false);
    expect(externalContactOk.errors).toBeUndefined();
    expect(externalContactOk.person?.id).toBeTruthy();

    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    await updateTenantRbacConfig(
      {
        roles: {
          ...addBarrierToCallHandler.rbacConfig!.roles,
        },
      },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );

    // 9. PMS import (createRecordFromPms) mapped to employee_role.risk_and_compliance refused for pure admin without barrier:manage
    const rawWithGradeMap = {
      ...(cfgAlpha as unknown as Record<string, unknown>),
      integrations: {
        ...((cfgAlpha as unknown as { integrations?: Record<string, unknown> })
          .integrations ?? {}),
        pmsSync: {
          ...(((
            cfgAlpha as unknown as {
              integrations?: { pmsSync?: Record<string, unknown> };
            }
          ).integrations?.pmsSync) ?? {}),
          gradeRoleMap: {
            'Compliance Director': 'employee_role.risk_and_compliance',
          },
        },
      },
    };
    setActiveTenantConfigForTesting(rawWithGradeMap, { environment: 'test' });
    await pmsRepo.clearTenantData(ctxAlpha);
    await pmsRepo.importExtractDataset(ctxAlpha, {
      ...makeEmptyPmsDataset(),
      feeEarners: [
        {
          fee_earner_id: 'FE-R1007-RISK',
          initials: 'CD',
          first_name: 'Rhys',
          last_name: 'CompliancePmsR1007',
          email: 'rhys.pms.r1007@notalawfirm.example',
          grade: 'Compliance Director',
          department: 'Corporate and commercial',
          standard_hourly_rate: 400,
          annual_target_hours: 1000,
          annual_target_fees: 350000,
          active: 'Yes',
        },
      ],
    });
    setSessionForActor({
      personId: pureAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });
    const alphaCountBeforePms = (
      await partyRepo.listAllPeople<Person>(ctxAlpha)
    ).length;
    const pmsAuditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      'new-person',
      { limit: 50 },
    );
    const pmsRiskDenied = await createRecordFromPms(
      'employee',
      'FE-R1007-RISK',
      pureAdmin.id,
      { mfaVerified: true, tenantCtx: ctxAlpha },
    );
    expect(pmsRiskDenied.ok).toBe(false);
    expect(isActionDenied(pmsRiskDenied)).toBe(true);
    expect(pmsRiskDenied.code).toBe('FORBIDDEN');
    expect((await partyRepo.listAllPeople<Person>(ctxAlpha)).length).toBe(
      alphaCountBeforePms,
    );
    const pmsAuditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      'new-person',
      { limit: 50 },
    );
    expect(pmsAuditsAfter.length).toBe(pmsAuditsBefore.length + 1);
    expect(pmsAuditsAfter[0]!.action).toBe('rbac-barrier-change-denied');
    expect(JSON.stringify(pmsAuditsAfter[0])).not.toContain('Rhys');
    expect(JSON.stringify(pmsAuditsAfter[0])).not.toContain('CompliancePmsR1007');
    expect(JSON.stringify(pmsAuditsAfter[0])).not.toContain(
      'rhys.pms.r1007@notalawfirm.example',
    );

    // 10. Two-tenant isolation, tampered Bravo person ID, and forged tenant claim
    const bravoPeopleAfter = (
      await partyRepo.listAllPeople<Person>(ctxBravo)
    ).map((p) => p.id);
    expect(bravoPeopleAfter).toEqual([...bravoPeopleBefore, bravoOnlyEmp.id]);

    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const tamperedSaveBravoId = await savePersonRecord(
      {
        firstName: bravoOnlyEmp.firstName,
        surname: bravoOnlyEmp.surname,
        isEmployee: true,
        employeeRoleId: 'employee_role.risk_and_compliance',
      },
      { id: bravoOnlyEmp.id, byId: mfaBarrierManager.id, mfaVerified: true },
    );
    expect(isActionDenied(tamperedSaveBravoId)).toBe(true);
    expect(tamperedSaveBravoId.code).toBe('FORBIDDEN');
    expect(tamperedSaveBravoId.person).toBeNull();

    setSessionForActor({
      personId: pureAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });
    const tamperedAppRoleBravoId = await updateEmployeeRoleSetting(
      bravoOnlyEmp.id,
      'call_handler',
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(tamperedAppRoleBravoId.ok).toBe(false);
    expect(
      (await partyRepo.getPersonById<Person>(ctxBravo, bravoOnlyEmp.id))
        ?.employeeRoleId,
    ).toBe('employee_role.fee_earner');

    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantBravo,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    await expect(
      savePersonRecord(
        {
          firstName: 'Forged',
          surname: 'TenantClaimR1007',
          isEmployee: true,
          employeeRoleId: 'employee_role.risk_and_compliance',
        },
        { byId: mfaBarrierManager.id, mfaVerified: true },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
    await expect(
      updateEmployeeRoleSetting(
        legacyFeeEarnerNoRoles.id,
        'call_handler',
        mfaBarrierManager.id,
        { mfaVerified: true },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });
});
