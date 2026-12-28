import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import {
  assignEnquiryAction,
  closeEnquiryAction,
  logEnquiryContactAction,
  reopenEnquiryAction,
  sendEnquiryEmailAction,
} from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import type { Enquiry, Matter, Organisation, Person } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import {
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
} from '@/server/informationBarrierServices';
import {
  updateEmployeeRolesAndSupports,
  updatePersonPermissionOverrides,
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
    correlationId: `s1-exit-h-${tenantId}-${actorId}`,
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

describe('Stage 1 exit review — Group H (barrier leaks & RBAC D5)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R991 (Blocking): stored conflict snapshots re-redact legacy tokens and barriered matter hits across all enquiry actions and both audit views, while preserving hits for allow-listed users and isolating Tenant B', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    const matterRepo = new TenantMatterRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const auditRepo = new TenantAuditRepository();

    const outsideFeeEarner = seed.people.find(
      (p) =>
        p.isEmployee &&
        p.id !== 'P-000001' &&
        p.employeeRoleId === 'employee_role.fee_earner' &&
        !(p.roles ?? []).some((r) =>
          ['partner', 'managing_partner', 'admin', 'risk_compliance'].includes(r),
        ),
    )!;
    expect(outsideFeeEarner).toBeDefined();

    const baseEmp = structuredClone(seed.people.find((p) => p.id === 'P-000004')!) as Person;
    const outsideAdmin: Person = {
      ...baseEmp,
      id: 'P-ADMIN-R991',
      firstName: 'Excluded',
      surname: 'AdminR991',
      roles: ['admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.system_administrator',
      permissionOverrides: undefined,
    };
    await partyRepo.putPerson(ctxAlpha, outsideAdmin);

    const baseMatter = structuredClone(
      seed.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!,
    ) as Matter;
    const barrieredMatter: Matter = {
      ...baseMatter,
      id: 'M-R991-BARRIER',
      matterNumber: 'MAT-R991-SECRET',
      title: 'Confidential Project Nightjar R991',
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      isStaffMatter: false,
      hasEthicalWall: true,
      restrictedAccessUserIds: ['P-000001'],
    };
    await matterRepo.putMatter(ctxAlpha, barrieredMatter, { expectedRowVersion: null });

    await barrierRepo.withTenantTransaction(ctxAlpha, async (tx) => {
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R991 Secret Matter Barrier',
        reason: 'Isolate Nightjar matter from non-allowlisted staff',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [{ targetType: 'matter', targetId: barrieredMatter.id }],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
    });

    const legacyToken = `restricted-${crypto
      .createHash('sha256')
      .update(`${tenantAlpha}:M-R991-LEGACY-RAW`)
      .digest('hex')}`;

    const storedSnapshot = {
      recordedAt: '2026-11-20T09:00:00.000Z',
      recordedById: 'P-000001',
      searchedInput: {
        firstName: 'Harriet',
        lastName: 'FenwickR991',
        callingOnBehalfOf: '',
        otherPartiesNamed: 'Nightjar Counterparty',
        email: '',
        phone: '',
        postcode: '',
        addressLine1: '',
        addressLine2: '',
      },
      matchCount: 2,
      highestSeverity: 'high' as const,
      conflictStatus: 'Possible conflict' as const,
      conflicts: [
        {
          recordId: legacyToken,
          recordType: 'matter' as const,
          name: 'Restricted matter',
          recordLabel: 'Restricted matter',
          queryTerm: 'LegacyTermR991',
          href: '',
          reason: 'Matched a restricted matter (legacy)',
          matchedFields: ['notes'],
          severity: 'medium' as const,
          strength: 4,
          blocking: false,
        },
        {
          recordId: barrieredMatter.id,
          recordType: 'matter' as const,
          name: barrieredMatter.title,
          recordLabel: `${barrieredMatter.matterNumber} — ${barrieredMatter.title}`,
          queryTerm: 'Nightjar',
          href: `/matters/${barrieredMatter.id}`,
          reason: `Matched barriered matter ${barrieredMatter.matterNumber} (${barrieredMatter.title})`,
          matchedFields: ['title', 'matterNumber'],
          severity: 'high' as const,
          strength: 95,
          blocking: true,
        },
      ],
      knownPeople: [],
      knownOrganisations: [],
    };

    const baseEnq = structuredClone(seed.enquiries[0]!) as Enquiry;
    const enqAlpha: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R991-ALPHA',
      reference: 'ENQ-2026-R991',
      status: 'Assigned',
      assignedToId: outsideFeeEarner.id,
      assignedTeamId: null,
      takenById: outsideFeeEarner.id,
      createdById: outsideFeeEarner.id,
      firstName: 'Harriet',
      lastName: 'FenwickR991',
      convertedMatterId: null,
      linkedPersonId: null,
      linkedOrganisationId: null,
      referrerPersonId: null,
      contactLog: [],
      conflictStatus: 'Possible conflict',
      conflictSnapshot: structuredClone(storedSnapshot),
    };
    await intakeRepo.putEnquiry(ctxAlpha, enqAlpha);

    const bravoBaseEnq = structuredClone(
      (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxBravo))[0]!,
    );
    const enqBravoOnly: Enquiry = {
      ...bravoBaseEnq,
      id: 'ENQ-R991-BRAVO-ONLY',
      reference: 'ENQ-2026-R991-BRV',
      status: 'Assigned',
      assignedToId: 'P-000001',
      linkedPersonId: null,
      linkedOrganisationId: null,
      referrerPersonId: null,
      convertedMatterId: null,
      contactLog: [],
    };
    await intakeRepo.putEnquiry(ctxBravo, enqBravoOnly);

    // Seed both saveEnquiryRecord-style direct snapshot audit row and before/after wrapper audit row
    await auditRepo.appendAuditEntries(ctxAlpha, [
      {
        recordType: 'enquiry',
        recordId: enqAlpha.id,
        action: 'conflict-decision',
        field: 'Quick conflict check recorded',
        oldValue: null,
        newValue: '2 possible conflicts (high severity)',
        byId: 'P-000001',
        at: '2026-11-20T09:00:00.000Z',
        snapshot: structuredClone(storedSnapshot),
      },
      {
        recordType: 'enquiry',
        recordId: enqAlpha.id,
        action: 'update',
        field: 'Conflict snapshot wrapper check',
        oldValue: null,
        newValue: 'Wrapper snapshot recorded',
        byId: 'P-000001',
        at: '2026-11-20T09:01:00.000Z',
        snapshot: {
          conflictSnapshot: structuredClone(storedSnapshot),
          before: { conflictSnapshot: structuredClone(storedSnapshot) },
          after: structuredClone(storedSnapshot),
        },
      },
    ]);

    const assertNoSecretLeak = (payload: unknown, label: string) => {
      const json = JSON.stringify(payload);
      expect(json, `${label}: legacyToken`).not.toContain(legacyToken);
      expect(json, `${label}: barriered title`).not.toContain(barrieredMatter.title);
      expect(json, `${label}: barriered number`).not.toContain(barrieredMatter.matterNumber);
      expect(json, `${label}: barriered ID`).not.toContain(barrieredMatter.id);
    };

    const closeReasonId =
      seed.values.find((v) => v.listKey === 'enquiry_close_reason' && v.active)?.id ??
      'enquiry_close_reason.withdrawn';

    // 1. Outside assignee calls enquiry actions and per-record audit query
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    setSessionForActor({
      personId: outsideFeeEarner.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    const logRes = await logEnquiryContactAction(enqAlpha.id, {
      method: 'Phone',
      outcome: 'No answer',
      note: 'Attempted follow-up call R991',
    });
    expect(isActionDenied(logRes)).toBe(false);
    if (isActionDenied(logRes)) throw new Error(logRes.error);
    expect(logRes.enquiry).toBeDefined();
    assertNoSecretLeak(logRes.enquiry, 'logEnquiryContactAction');
    const tokFromLog = logRes.enquiry!.conflictSnapshot!.conflicts[0]!.recordId;
    expect(tokFromLog).toMatch(/^restricted-[0-9a-f]{32}$/);

    const assignRes = await assignEnquiryAction(enqAlpha.id, outsideFeeEarner.id, null);
    expect(isActionDenied(assignRes)).toBe(false);
    if (isActionDenied(assignRes)) throw new Error(assignRes.error);
    expect(assignRes.enquiry).toBeDefined();
    assertNoSecretLeak(assignRes.enquiry, 'assignEnquiryAction');
    const tokFromAssign = assignRes.enquiry!.conflictSnapshot!.conflicts[0]!.recordId;
    expect(tokFromAssign).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(tokFromAssign).not.toBe(tokFromLog);

    const emailRes = await sendEnquiryEmailAction(enqAlpha.id, {
      to: 'harriet.r991@invented.example',
      subject: 'Your enquiry R991',
      bodyHtml: '<p>Thank you for your enquiry.</p>',
      bodyText: 'Thank you for your enquiry.',
    });
    expect(isActionDenied(emailRes)).toBe(false);
    if (isActionDenied(emailRes)) throw new Error(emailRes.error);
    assertNoSecretLeak(emailRes.enquiry, 'sendEnquiryEmailAction');

    const closeRes = await closeEnquiryAction(enqAlpha.id, {
      targetStatus: 'Declined',
      closeReasonId,
      closeNotes: 'Declined after conflict check',
    });
    expect(isActionDenied(closeRes)).toBe(false);
    if (isActionDenied(closeRes)) throw new Error(closeRes.error);
    assertNoSecretLeak(closeRes.enquiry, 'closeEnquiryAction');

    const reopenRes = await reopenEnquiryAction(enqAlpha.id);
    expect(isActionDenied(reopenRes)).toBe(false);
    if (isActionDenied(reopenRes)) throw new Error(reopenRes.error);
    assertNoSecretLeak(reopenRes.enquiry, 'reopenEnquiryAction');

    const assigneeAudits = await listAuditEntriesForRecord(
      'enquiry',
      enqAlpha.id,
      outsideFeeEarner.id,
      { limit: 200 },
    );
    expect(assigneeAudits.some((a) => a.action === 'conflict-decision')).toBe(true);
    expect(assigneeAudits.some((a) => a.field === 'Conflict snapshot wrapper check')).toBe(true);
    assertNoSecretLeak(assigneeAudits, 'listAuditEntriesForRecord(outsideAssignee)');
    const auditConflictEntry = assigneeAudits.find(
      (a) => a.action === 'conflict-decision',
    )!;
    expect(
      (auditConflictEntry.snapshot as { conflicts: Array<{ recordId: string }> }).conflicts[0]!
        .recordId,
    ).toMatch(/^restricted-[0-9a-f]{32}$/);

    // 2. Outside MFA admin calls firm-wide audit log and per-record audit query
    setSessionForActor({
      personId: outsideAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });
    const firmAuditPage = await listFirmAuditEntriesPage(outsideAdmin.id, { limit: 250 });
    expect(isActionDenied(firmAuditPage)).toBe(false);
    const matchingFirmEntries = firmAuditPage.entries.filter(
      (e) => e.recordType === 'enquiry' && e.recordId === enqAlpha.id,
    );
    expect(matchingFirmEntries.length).toBeGreaterThanOrEqual(2);
    assertNoSecretLeak(matchingFirmEntries, 'listFirmAuditEntriesPage(outsideAdmin)');

    const adminRecordAudits = await listAuditEntriesForRecord(
      'enquiry',
      enqAlpha.id,
      outsideAdmin.id,
      { limit: 200 },
    );
    assertNoSecretLeak(adminRecordAudits, 'listAuditEntriesForRecord(outsideAdmin)');

    // 3. Allow-listed user still sees the clear barriered matter hit on enquiry actions & both audit views
    setSessionForActor({
      personId: 'P-000001',
      tenantId: tenantAlpha,
      roles: ['partner', 'risk_compliance', 'admin'],
      mfaVerified: true,
    });
    const allowEnq = await intakeRepo.getEnquiryById<Enquiry>(
      ctxAlpha,
      enqAlpha.id,
      { viewerId: 'P-000001', hasRestrictedMatterAccess: false },
    );
    expect(
      allowEnq?.conflictSnapshot?.conflicts.some((c) => c.recordId === barrieredMatter.id),
    ).toBe(true);

    const allowRecordAudits = await listAuditEntriesForRecord(
      'enquiry',
      enqAlpha.id,
      'P-000001',
      { limit: 200 },
    );
    const allowConflictRow = allowRecordAudits.find((a) => a.action === 'conflict-decision');
    expect(JSON.stringify(allowConflictRow)).toContain(barrieredMatter.id);
    expect(JSON.stringify(allowConflictRow)).toContain(barrieredMatter.matterNumber);

    const allowFirmAuditPage = await listFirmAuditEntriesPage('P-000001', { limit: 250 });
    expect(isActionDenied(allowFirmAuditPage)).toBe(false);
    const allowFirmConflictRow = allowFirmAuditPage.entries.find(
      (e) =>
        e.recordType === 'enquiry' &&
        e.recordId === enqAlpha.id &&
        e.action === 'conflict-decision',
    );
    expect(JSON.stringify(allowFirmConflictRow)).toContain(barrieredMatter.id);

    // 4. Tenant B isolation + tampered cross-tenant ID + forged tenant claim
    expect(
      await intakeRepo.getEnquiryById(ctxBravo, enqAlpha.id, { includeRestricted: true }),
    ).toBeNull();
    setSessionForActor({
      personId: outsideFeeEarner.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    const tamperedLog = await logEnquiryContactAction(enqBravoOnly.id, {
      method: 'Phone',
      outcome: 'Spoke',
      note: 'Cross-tenant attempt',
    });
    expect(isActionDenied(tamperedLog)).toBe(true);
    expect(
      await listAuditEntriesForRecord('enquiry', enqBravoOnly.id, 'P-000001', {
        limit: 50,
      }),
    ).toEqual([]);
    const reloadedBravoEnq = await intakeRepo.getEnquiryById<Enquiry>(
      ctxBravo,
      enqBravoOnly.id,
      { includeRestricted: true },
    );
    expect(reloadedBravoEnq?.contactLog).toEqual([]);

    setSessionForActor({
      personId: outsideFeeEarner.id,
      tenantId: tenantBravo,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    await expect(
      assignEnquiryAction(enqAlpha.id, outsideFeeEarner.id, null),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R994: stored conflict hits naming barriered client people and organisations are redacted in intake queue, listEnquiriesByIds, and SQL conflict candidate queries across two tenants', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    const intakeRepo = new TenantIntakeQuoteRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    const outsideFeeEarner = seed.people.find(
      (p) =>
        p.isEmployee &&
        p.id !== 'P-000001' &&
        p.employeeRoleId === 'employee_role.fee_earner' &&
        !(p.roles ?? []).some((r) =>
          ['partner', 'managing_partner', 'admin', 'risk_compliance'].includes(r),
        ),
    )!;
    const basePerson = structuredClone(seed.people.find((p) => !p.isEmployee)!) as Person;
    const baseOrg = structuredClone(seed.organisations[0]!) as Organisation;

    const barrieredPerson: Person = {
      ...basePerson,
      id: 'P-R994-WALL-CLIENT',
      firstName: 'Alistair',
      surname: 'BlackwoodR994',
      preferredName: '',
      isEmployee: false,
      emails: [],
      phones: [],
      addresses: [],
    };
    const barrieredOrg: Organisation = {
      ...baseOrg,
      id: 'O-R994-WALL-CLIENT',
      legalName: 'Blackwood Holdings R994 Ltd',
      otherNames: [],
      generalEmail: '',
      mainPhone: '',
    };
    const publicPerson: Person = {
      ...basePerson,
      id: 'P-R994-PUBLIC',
      firstName: 'Samira',
      surname: 'PublicR994',
      preferredName: '',
      isEmployee: false,
      emails: [],
      phones: [],
      addresses: [],
    };

    await partyRepo.putPerson(ctxAlpha, barrieredPerson);
    await partyRepo.putPerson(ctxAlpha, publicPerson);
    await partyRepo.putOrganisation(ctxAlpha, barrieredOrg);

    await barrierRepo.withTenantTransaction(ctxAlpha, async (tx) => {
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R994 Client Person & Org Barrier',
        reason: 'Isolate protected client person and organisation',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [
          { targetType: 'person', targetId: barrieredPerson.id },
          { targetType: 'organisation', targetId: barrieredOrg.id },
        ],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
    });

    const baseEnq = structuredClone(seed.enquiries[0]!) as Enquiry;
    const enqWithClientHits: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R994-CLIENT-HITS',
      reference: 'ENQ-2026-R994',
      status: 'New',
      receivedAt: '2026-12-07T12:00:00.000Z',
      assignedToId: outsideFeeEarner.id,
      assignedTeamId: null,
      takenById: outsideFeeEarner.id,
      createdById: outsideFeeEarner.id,
      firstName: 'IntakeTokenR994',
      lastName: 'CallerR994',
      callingOnBehalfOf: '',
      email: 'caller.r994@invented.example',
      linkedPersonId: null,
      linkedOrganisationId: null,
      referrerPersonId: null,
      convertedMatterId: null,
      contactLog: [],
      conflictStatus: 'Possible conflict',
      conflictSnapshot: {
        recordedAt: '2026-11-22T10:00:00.000Z',
        recordedById: 'P-000001',
        searchedInput: {
          firstName: 'IntakeTokenR994',
          lastName: 'CallerR994',
          callingOnBehalfOf: '',
          otherPartiesNamed: 'BlackwoodR994',
          email: '',
          phone: '',
          postcode: '',
          addressLine1: '',
          addressLine2: '',
        },
        matchCount: 3,
        highestSeverity: 'high',
        conflictStatus: 'Possible conflict',
        conflicts: [
          {
            recordId: barrieredPerson.id,
            recordType: 'person',
            name: 'Alistair BlackwoodR994',
            recordLabel: 'Client · Alistair BlackwoodR994',
            queryTerm: 'BlackwoodR994',
            href: `/people/${barrieredPerson.id}`,
            reason: 'Matched restricted client Alistair BlackwoodR994',
            matchedFields: ['name'],
            severity: 'high',
            strength: 95,
            blocking: true,
          },
          {
            recordId: barrieredOrg.id,
            recordType: 'organisation',
            name: barrieredOrg.legalName,
            recordLabel: barrieredOrg.legalName,
            queryTerm: 'Blackwood',
            href: `/organisations/${barrieredOrg.id}`,
            reason: `Matched ${barrieredOrg.legalName}`,
            matchedFields: ['legalName'],
            severity: 'high',
            strength: 90,
            blocking: true,
          },
          {
            recordId: publicPerson.id,
            recordType: 'person',
            name: 'Samira PublicR994',
            recordLabel: 'Client · Samira PublicR994',
            queryTerm: 'PublicR994',
            href: `/people/${publicPerson.id}`,
            reason: 'Matched public person Samira PublicR994',
            matchedFields: ['name'],
            severity: 'medium',
            strength: 60,
            blocking: false,
          },
        ],
        knownPeople: [
          { id: barrieredPerson.id, formattedReasons: 'Barriered person note' },
          { id: publicPerson.id, formattedReasons: 'Public person note' },
        ],
        knownOrganisations: [
          { id: barrieredOrg.id, formattedReasons: 'Barriered org note' },
        ],
      },
    };
    await intakeRepo.putEnquiry(ctxAlpha, enqWithClientHits);

    const ctxOutside = makeTenantCtx(tenantAlpha, outsideFeeEarner.id, ['fee_earner'], false);
    const ctxAllowed = makeTenantCtx(
      tenantAlpha,
      'P-000001',
      ['partner', 'risk_compliance'],
      true,
    );

    const assertClientHitsHidden = (enq: Enquiry | undefined, label: string) => {
      expect(enq, `${label}: enquiry present`).toBeDefined();
      const ids = enq!.conflictSnapshot?.conflicts.map((c) => c.recordId) ?? [];
      expect(ids, `${label}: only public hit remains`).toEqual([publicPerson.id]);
      expect(enq!.conflictSnapshot?.matchCount).toBe(1);
      expect(enq!.conflictSnapshot?.highestSeverity).toBe('medium');
      expect(enq!.conflictSnapshot?.knownPeople.map((k) => k.id)).toEqual([publicPerson.id]);
      expect(enq!.conflictSnapshot?.knownOrganisations).toEqual([]);
      const serialized = JSON.stringify(enq);
      expect(serialized, `${label}: person ID hidden`).not.toContain(barrieredPerson.id);
      expect(serialized, `${label}: org ID hidden`).not.toContain(barrieredOrg.id);
      expect(serialized, `${label}: person name hidden`).not.toContain('Alistair BlackwoodR994');
      expect(serialized, `${label}: org name hidden`).not.toContain(barrieredOrg.legalName);
    };

    // 1. Intake queue (`listVisibleIntakeQueuePageWithCount`)
    const queueRes = await intakeRepo.listVisibleIntakeQueuePageWithCount<Enquiry>(
      ctxOutside,
      outsideFeeEarner.id,
      {
        includeEnquiries: true,
        includeQuotes: false,
        enquiryOptions: { query: 'IntakeTokenR994' },
        todayYmd: '2026-12-07',
        limit: 50,
        offset: 0,
      },
    );
    const queueEnq = queueRes.enquiries.find((e) => e.id === enqWithClientHits.id);
    assertClientHitsHidden(queueEnq, 'listVisibleIntakeQueuePageWithCount');

    // 2. `listEnquiriesByIds`
    const byIdsRes = await intakeRepo.listEnquiriesByIds<Enquiry>(
      ctxOutside,
      [enqWithClientHits.id],
      { viewerId: outsideFeeEarner.id },
    );
    assertClientHitsHidden(byIdsRes[0], 'listEnquiriesByIds');

    // 3. `findSqlConflictEnquiryCandidates`
    const sqlCandidates = await intakeRepo.findSqlConflictEnquiryCandidates<Enquiry>(
      ctxOutside,
      {
        terms: ['IntakeTokenR994'],
        viewerId: outsideFeeEarner.id,
        includeAll: false,
      },
    );
    assertClientHitsHidden(
      sqlCandidates.find((e) => e.id === enqWithClientHits.id),
      'findSqlConflictEnquiryCandidates',
    );

    // 4. Positive control for allow-listed user
    const allowedByIds = await intakeRepo.listEnquiriesByIds<Enquiry>(
      ctxAllowed,
      [enqWithClientHits.id],
      { viewerId: 'P-000001' },
    );
    expect(
      allowedByIds[0]?.conflictSnapshot?.conflicts.map((c) => c.recordId).sort(),
    ).toEqual([barrieredOrg.id, barrieredPerson.id, publicPerson.id].sort());

    // 5. Tenant B isolation + tampered cross-tenant ID + forged tenant claim
    const bravoSeedEnq = structuredClone(
      (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxBravo))[0]!,
    );
    const bravoOnlyEnq: Enquiry = {
      ...bravoSeedEnq,
      id: 'ENQ-R994-BRAVO-ONLY',
      reference: 'ENQ-2026-R994-BRV',
      linkedPersonId: null,
      linkedOrganisationId: null,
      referrerPersonId: null,
      convertedMatterId: null,
    };
    await intakeRepo.putEnquiry(ctxBravo, bravoOnlyEnq);
    expect(
      await intakeRepo.listEnquiriesByIds(ctxBravo, [enqWithClientHits.id], {
        viewerId: 'P-000001',
      }),
    ).toEqual([]);
    expect(
      await intakeRepo.listEnquiriesByIds(ctxOutside, [bravoOnlyEnq.id], {
        viewerId: outsideFeeEarner.id,
      }),
    ).toEqual([]);
    const bravoQueue = await intakeRepo.listVisibleIntakeQueuePageWithCount<Enquiry>(
      ctxBravo,
      'P-000001',
      {
        includeEnquiries: true,
        includeQuotes: false,
        enquiryOptions: { query: 'IntakeTokenR994' },
        todayYmd: '2026-12-07',
      },
    );
    expect(bravoQueue.enquiries).toEqual([]);

    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: outsideFeeEarner.id,
          name: 'Forged Claim',
          email: 'forged@tenant-alpha.example',
          tenantId: tenantAlpha,
          roles: ['fee_earner'],
          mfaVerified: false,
        },
        untrustedRequestTenantOverride: tenantBravo,
        correlationId: 's1-exit-h-r994-forged',
        environment: 'test',
        hostingMode: 'multi_tenant',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R992 (D5): pure admin with MFA cannot add or remove barrier roles or grant/revoke barrier permissions by override (refused & audited); MFA barrier manager succeeds; non-barrier role changes succeed; Tenant B isolated', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    const auditRepo = new TenantAuditRepository();

    const baseEmp = structuredClone(seed.people.find((p) => p.id === 'P-000004')!) as Person;
    const pureAdmin: Person = {
      ...baseEmp,
      id: 'P-ADMIN-R992',
      firstName: 'Pure',
      surname: 'AdminR992',
      roles: ['admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.system_administrator',
      permissionOverrides: undefined,
    };
    const mfaBarrierManager: Person = {
      ...baseEmp,
      id: 'P-BARRIER-MGR-R992',
      firstName: 'Chief',
      surname: 'BarrierMgrR992',
      roles: ['managing_partner', 'admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.partner',
      permissionOverrides: undefined,
    };
    const colleague: Person = {
      ...baseEmp,
      id: 'P-COLLEAGUE-R992',
      firstName: 'Ordinary',
      surname: 'FeeEarnerR992',
      roles: ['fee_earner'],
      appRole: 'fee_earner',
      employeeRoleId: 'employee_role.fee_earner',
      permissionOverrides: undefined,
    };
    const existingBarrierHolder: Person = {
      ...baseEmp,
      id: 'P-RISK-HOLDER-R992',
      firstName: 'Existing',
      surname: 'RiskHolderR992',
      roles: ['risk_compliance', 'fee_earner'],
      appRole: 'fee_earner',
      employeeRoleId: 'employee_role.risk_and_compliance',
      permissionOverrides: undefined,
    };
    const bravoOnlyPerson: Person = {
      ...baseEmp,
      id: 'P-BRAVO-ONLY-R992',
      firstName: 'Bravo',
      surname: 'IsolatedR992',
      roles: ['risk_compliance'],
      appRole: 'fee_earner',
      employeeRoleId: 'employee_role.risk_and_compliance',
      permissionOverrides: undefined,
    };

    await Promise.all([
      partyRepo.putPerson(ctxAlpha, pureAdmin),
      partyRepo.putPerson(ctxAlpha, mfaBarrierManager),
      partyRepo.putPerson(ctxAlpha, colleague),
      partyRepo.putPerson(ctxAlpha, existingBarrierHolder),
      partyRepo.putPerson(ctxBravo, bravoOnlyPerson),
    ]);

    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    setSessionForActor({
      personId: pureAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });

    // 1a. Pure admin with MFA tries to add risk_compliance to colleague -> FORBIDDEN + content-free audit
    const beforeColleagueAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      colleague.id,
      { limit: 50 },
    );
    const addBarrierRoleAttempt = await updateEmployeeRolesAndSupports(
      colleague.id,
      { roles: ['fee_earner', 'risk_compliance'] },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(addBarrierRoleAttempt.ok).toBe(false);
    expect(addBarrierRoleAttempt.code).toBe('FORBIDDEN');
    expect((await partyRepo.getPersonById<Person>(ctxAlpha, colleague.id))?.roles).toEqual([
      'fee_earner',
    ]);
    const afterColleagueAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      colleague.id,
      { limit: 50 },
    );
    expect(afterColleagueAudits.length).toBe(beforeColleagueAudits.length + 1);
    expect(afterColleagueAudits[0]!.action).toBe('rbac-barrier-change-denied');
    expect(afterColleagueAudits[0]!.oldValue).toBeNull();
    expect(afterColleagueAudits[0]!.newValue).toBeNull();
    expect(JSON.stringify(afterColleagueAudits[0]!)).not.toContain('risk_compliance');

    // 1b. Pure admin with MFA tries to remove risk_compliance from existing holder -> FORBIDDEN + audited
    const beforeHolderAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      existingBarrierHolder.id,
      { limit: 50 },
    );
    const removeBarrierRoleAttempt = await updateEmployeeRolesAndSupports(
      existingBarrierHolder.id,
      { roles: ['fee_earner'] },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(removeBarrierRoleAttempt.ok).toBe(false);
    expect(removeBarrierRoleAttempt.code).toBe('FORBIDDEN');
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, existingBarrierHolder.id))?.roles,
    ).toEqual(['risk_compliance', 'fee_earner']);
    const afterRemoveRoleAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      existingBarrierHolder.id,
      { limit: 50 },
    );
    expect(afterRemoveRoleAudits.length).toBe(beforeHolderAudits.length + 1);
    expect(afterRemoveRoleAudits[0]!.action).toBe('rbac-barrier-change-denied');
    expect(afterRemoveRoleAudits[0]!.oldValue).toBeNull();
    expect(afterRemoveRoleAudits[0]!.newValue).toBeNull();

    // 1c. Pure admin with MFA tries to revoke barrier:manage by override -> FORBIDDEN + audited
    const revokeBarrierPermAttempt = await updatePersonPermissionOverrides(
      existingBarrierHolder.id,
      { grant: [], revoke: ['barrier:manage'], reason: 'Secret revoke reason R992' },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(revokeBarrierPermAttempt.ok).toBe(false);
    expect(revokeBarrierPermAttempt.code).toBe('FORBIDDEN');
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, existingBarrierHolder.id))
        ?.permissionOverrides ?? null,
    ).toBeNull();
    const afterRevokeAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      existingBarrierHolder.id,
      { limit: 50 },
    );
    expect(afterRevokeAudits.length).toBe(afterRemoveRoleAudits.length + 1);
    expect(afterRevokeAudits[0]!.action).toBe('rbac-barrier-change-denied');
    expect(afterRevokeAudits[0]!.oldValue).toBeNull();
    expect(afterRevokeAudits[0]!.newValue).toBeNull();
    expect(JSON.stringify(afterRevokeAudits[0]!)).not.toContain('Secret revoke reason R992');
    expect(JSON.stringify(afterRevokeAudits[0]!)).not.toContain('revoke');

    // 1c-bis. Pure admin with MFA tries to grant barrier:view by override -> FORBIDDEN + audited
    const grantBarrierViewAttempt = await updatePersonPermissionOverrides(
      colleague.id,
      { grant: ['barrier:view'], revoke: [], reason: 'Secret grant reason R992' },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(grantBarrierViewAttempt.ok).toBe(false);
    expect(grantBarrierViewAttempt.code).toBe('FORBIDDEN');
    const afterGrantAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'person',
      colleague.id,
      { limit: 50 },
    );
    expect(afterGrantAudits[0]!.action).toBe('rbac-barrier-change-denied');
    expect(afterGrantAudits[0]!.oldValue).toBeNull();
    expect(afterGrantAudits[0]!.newValue).toBeNull();
    expect(JSON.stringify(afterGrantAudits[0]!)).not.toContain('Secret grant reason R992');
    expect(JSON.stringify(afterGrantAudits[0]!)).not.toContain('barrier:view');

    // 1d. Pure admin with MFA CAN make a non-barrier role change
    const nonBarrierRoleRes = await updateEmployeeRolesAndSupports(
      colleague.id,
      { roles: ['fee_earner', 'supervisor'] },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(nonBarrierRoleRes.ok).toBe(true);
    expect((await partyRepo.getPersonById<Person>(ctxAlpha, colleague.id))?.roles).toEqual([
      'fee_earner',
      'supervisor',
    ]);

    // 2. MFA barrier manager succeeds on adding risk_compliance, removing it, and revoking barrier:manage
    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const mgrAddRes = await updateEmployeeRolesAndSupports(
      colleague.id,
      { roles: ['fee_earner', 'supervisor', 'risk_compliance'] },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(mgrAddRes.ok).toBe(true);
    expect((await partyRepo.getPersonById<Person>(ctxAlpha, colleague.id))?.roles).toContain(
      'risk_compliance',
    );

    const mgrRemoveRes = await updateEmployeeRolesAndSupports(
      existingBarrierHolder.id,
      { roles: ['fee_earner'] },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(mgrRemoveRes.ok).toBe(true);
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, existingBarrierHolder.id))?.roles,
    ).toEqual(['fee_earner']);

    const mgrRevokeRes = await updatePersonPermissionOverrides(
      colleague.id,
      { grant: [], revoke: ['barrier:manage'], reason: 'Segregation of duties' },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(mgrRevokeRes.ok).toBe(true);
    expect(
      (await partyRepo.getPersonById<Person>(ctxAlpha, colleague.id))?.permissionOverrides
        ?.revoke,
    ).toContain('barrier:manage');

    // 3. Tenant B isolation + tampered Bravo person ID + forged tenant claim
    const tamperedPersonAttempt = await updateEmployeeRolesAndSupports(
      bravoOnlyPerson.id,
      { roles: ['fee_earner'] },
      mfaBarrierManager.id,
      { mfaVerified: true },
    );
    expect(tamperedPersonAttempt.ok).toBe(false);
    expect(
      (await partyRepo.getPersonById<Person>(ctxBravo, bravoOnlyPerson.id))?.roles,
    ).toEqual(['risk_compliance']);

    setSessionForActor({
      personId: mfaBarrierManager.id,
      tenantId: tenantBravo,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    await expect(
      updatePersonPermissionOverrides(
        colleague.id,
        { grant: [], revoke: [] },
        mfaBarrierManager.id,
        { mfaVerified: true },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });
});
