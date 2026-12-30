import crypto from 'node:crypto';
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  assertTenantOwnsKeyVaultSecretRef,
  DocumentStoreTokenService,
  emitTenantTelemetryEvent,
  emitTenantTelemetryException,
  loadAndValidateTenantConfig,
  PlatformTelemetryRecorder,
  TenantDocumentRepository,
  TenantDocumentStoreRepository,
  resolveTenantFromVerifiedToken,
  runTenantSharePointHealthCheckJob,
  SharePointDocumentStoreProvider,
  TenantInformationBarrierRepository,
  TenantScopedEncryptedTokenCache,
  type DocumentStoreConfig,
} from '@platform/core';
import { MockSharePointGraphBackend } from '../src/testing';
import type { Matter } from '../../src/domain/types';
import { searchMatterConflicts } from '../../src/domain/matterConflicts';
import { runEnquiryConflictSearch } from '../../src/domain/enquiries';
import { runWithActiveActorSession } from '../../src/server/rbacRuntime';
import {
  getActiveTenantRawBaseConfig,
  getAuditRepository,
  getCatalogueRepository,
  getJobRunRepository,
  getOutboxRepository,
} from '../../src/platform/tenantRuntime';
import {
  clearJwksCache,
  createSignedEntraSessionCookie,
  setTestEntraSessionOverride,
  verifyEntraJwtSignatureAndClaims,
  verifySignedEntraSessionCookie,
} from '../../src/server/entraAuth';
import {
  approveSignOff,
  createOrProposeKeyDateRecord,
  discussSignOff,
  getClientPmsViewBundle,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateExceptionsReportRecord,
  getMatterPmsViewBundle,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  listAuditEntriesForRecord,
  queryKeyDatesTeamDiaryRecord,
  resetAllDemoData,
  resolveOrProvisionEntraEmployee,
  runEnquiryRetentionAnonymisationForTenant,
  runScheduledEnquiryRetentionAnonymisationJobSweep,
  runScheduledUsageRetentionPurgeJobSweep,
  saveMatterRecord,
  savePersonRecord,
  searchGlobalRecords,
  updatePersonPermissionOverrides,
} from '../../src/server/services';
import { loadHomePageData, loadKeyDatesPageData, loadMattersListPageData } from '../../src/server/pageLoaders';
import { guardedJob } from '../../src/server/authorize';
import { getDocumentRepository } from '../../src/server/documentGenerationServices';
import { getFirmFinance, getMatterFinanceRows, getMyFinanceFigures } from '../../src/server/financeServices';
import {
  addNoteAction,
  addTaskCommentAction,
  approveSignOffAction,
  assignEnquiryAction,
  closeEnquiryAction,
  deleteLinkAction,
  discussSignOffAction,
  dismissDuplicateAction,
  flagMatterWriteOffAction,
  linkPmsRecordAction,
  logEnquiryContactAction,
  logQuoteFollowUpAction,
  markQuoteSentOfflineAction,
  mergeRecordsAction,
  prepareEnquiryConversionAction,
  prepareQuoteConversionAction,
  reassignLeaverOwnedRecordsAction,
  recordInvoiceCreditControlActionAction,
  recordQuoteOutcomeAction,
  reorderChoiceValueAction,
  reorderCustomFieldAction,
  reopenEnquiryAction,
  requestMatterBillAction,
  reviseQuoteAction,
  runMatterConflictSearchAction,
  saveCustomFieldAction,
  saveEnquiryAction,
  saveLinkAction,
  saveOrganisationAction,
  savePersonAction,
  saveQuoteAction,
  saveTaskAction,
  saveTeamAction,
  sendEnquiryEmailAction,
  takeTaskAction,
  unlinkPmsRecordAction,
  updateChoiceValueAction,
} from '../../src/app/actions';
import { isActionDenied } from '../../src/domain/actionResult';
import { createSeedStore } from '../../src/seed/seedStoreBuilder';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import {
  auditEntriesSince,
  markAuditPosition,
  runAsTestActor,
  testTenantCtx,
} from '../../src/server/testSupport/auditTestSupport';
import { tenantAToken, tenantBToken } from './isolationTestSupport';

describe('Platform Architecture Standard — Two-Tenant Isolation & Contract Tests', () => {
  it('enforces two-tenant SharePoint Sites.Selected grant isolation, tampered siteId/driveId rejection, and cached health isolation (R195, R196)', async () => {
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-sp-iso-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: tenantBToken,
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-sp-iso-b',
    });

    const storeA: DocumentStoreConfig = {
      storeId: 'store-alpha',
      displayName: 'Alpha SharePoint Store',
      providerType: 'sharepoint',
      isDefault: true,
      enabled: true,
      auth: {
        entraTenantId: '11111111-1111-1111-1111-111111111111',
        credentialMode: 'client_certificate',
        clientId: 'aaaaaaaa-1111-1111-1111-111111111111',
        certificateKeyVaultSecretRef: 'kv://kv-not-a-law-firm-dev/sp-cert',
        delegatedPermissionScope: 'Sites.Selected',
      },
      sharepoint: {
        hostname: 'alpha.sharepoint.com',
        siteRelativePath: '/sites/AlphaMatters',
        siteId: 'site-alpha-001',
        libraries: [
          {
            libraryId: 'lib-matters',
            displayName: 'Matters',
            libraryUrlSegment: 'Matters',
            driveId: 'drive-alpha-001',
          },
        ],
      },
    };

    const storeB: DocumentStoreConfig = {
      storeId: 'store-beta',
      displayName: 'Beta SharePoint Store',
      providerType: 'sharepoint',
      isDefault: true,
      enabled: true,
      auth: {
        entraTenantId: '22222222-2222-2222-2222-222222222222',
        credentialMode: 'client_certificate',
        clientId: 'bbbbbbbb-2222-2222-2222-222222222222',
        certificateKeyVaultSecretRef: 'kv://kv-fictional-chambers-uk-dev/sp-cert',
        delegatedPermissionScope: 'Sites.Selected',
      },
      sharepoint: {
        hostname: 'beta.sharepoint.com',
        siteRelativePath: '/sites/BetaMatters',
        siteId: 'site-beta-001',
        libraries: [
          {
            libraryId: 'lib-matters',
            displayName: 'Matters',
            libraryUrlSegment: 'Matters',
            driveId: 'drive-beta-001',
          },
        ],
      },
    };

    const backend = new MockSharePointGraphBackend();
    const tokenService = new DocumentStoreTokenService({
      cache: new TenantScopedEncryptedTokenCache(),
    });
    const providerA = new SharePointDocumentStoreProvider({
      tenantContext: ctxA,
      storeConfig: storeA,
      tokenService,
      backend,
    });
    const providerB = new SharePointDocumentStoreProvider({
      tenantContext: ctxB,
      storeConfig: storeB,
      tokenService,
      backend,
    });

    // Tenant A has fullcontrol on site-alpha-001, while Tenant B has NO grant on site-beta-001
    backend.setSitePermissionGrant({
      tenantId: ctxA.tenantId,
      storeId: storeA.storeId,
      siteId: 'site-alpha-001',
      role: 'fullcontrol',
    });
    backend.setSitePermissionGrant({
      tenantId: ctxB.tenantId,
      storeId: storeB.storeId,
      siteId: 'site-beta-001',
      role: 'none',
    });

    const [healthA] = await runTenantSharePointHealthCheckJob({
      tenantId: ctxA.tenantId,
      tenantContext: ctxA,
      stores: [storeA],
      tokenService,
      backend,
    });
    const [healthB] = await runTenantSharePointHealthCheckJob({
      tenantId: ctxB.tenantId,
      tenantContext: ctxB,
      stores: [storeB],
      tokenService,
      backend,
    });

    expect(healthA?.ok).toBe(true);
    expect(healthB?.ok).toBe(false);
    expect(healthB?.errorReasonCode).toBe('site_access_not_granted');

    // Tenant A's grant never gives Tenant B access to Tenant B's site, nor can Tenant A target Tenant B's siteId or driveId
    await expect(
      providerB.ensureFolderTree(
        {
          kind: 'provisioning',
          tenantContext: ctxB,
          triggerEvent: 'test.b',
        },
        {
          storeId: storeB.storeId,
          libraryId: 'lib-matters',
          siteId: 'site-beta-001',
          driveId: 'drive-beta-001',
        },
        [{ name: '01 Client Care', relativePath: '01 Client Care' }],
      ),
    ).rejects.toMatchObject({
      code: 'access_denied',
      reason: 'site_access_not_granted',
    });

    backend.clearCallLog();
    await expect(
      providerA.ensureFolderTree(
        {
          kind: 'provisioning',
          tenantContext: ctxA,
          triggerEvent: 'test.a.tampered',
        },
        {
          storeId: storeA.storeId,
          libraryId: 'lib-matters',
          siteId: 'site-beta-001',
          driveId: 'drive-alpha-001',
        },
        [{ name: '01 Client Care', relativePath: '01 Client Care' }],
      ),
    ).rejects.toMatchObject({
      code: 'access_denied',
      reason: 'site_or_drive_mismatch',
    });
    expect(backend.getCallLog()).toHaveLength(0);
  });

  it('S0-03 (B12, B11, B3): empty-allowlist ethical-wall matter is hidden from snapshots, search, and reports for non-participants (partner, fee earner, admin without matter:restricted:access), and blocks tampered matter/sign-off/person IDs and cross-tenant claims', async () => {
    try {
      const store = loadCommittedSeedStore();
      const namedPartner = store.people.find((p) => p.id === 'P-000005')!;
      const unnamedPartner = store.people.find((p) => p.id === 'P-000001')!;
      const unnamedFeeEarner = store.people.find((p) => p.id === 'P-000002')!;
      const adminPerson = store.people.find((p) => p.id === 'P-000004')!;

      // Create an ethical-wall matter owned by namedPartner (P-000005) and explicitly clear restrictedAccessUserIds to []
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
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
          lastRunById: namedPartner.id,
          lastRunByName: 'Named Partner',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: namedPartner.id,
          submittedByName: 'Named Partner',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const namedPartnerCookie = createSignedEntraSessionCookie({
        personId: namedPartner.id,
        tenantId: 'not-a-law-firm',
        oid: namedPartner.entraObjectId ?? '00000000-0000-4000-8000-000000000005',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: namedPartner.id,
        email: namedPartner.emails[0]?.address ?? 'partner5@notalawfirm.example',
        displayName: 'Named Partner',
        entraRoles: ['partner'],
        mappedRoles: ['partner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedNamedSession = verifySignedEntraSessionCookie(namedPartnerCookie)!;
      const namedSession = {
        personId: namedPartner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedNamedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifiedNamedSession,
      };

      const wallSaveRes = await runWithActiveActorSession(namedSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'S0-03 Empty Allowlist Ethical Wall Secret Acquisition',
            isStaffMatter: false,
            hasEthicalWall: true,
            restrictedAccessUserIds: [],
            responsiblePartnerId: namedPartner.id,
            supervisingPartnerId: namedPartner.id,
            leadFeeEarnerId: namedPartner.id,
            teamMemberIds: [namedPartner.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: namedPartner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(wallSaveRes.matter).not.toBeNull();
      const wallMatter = structuredClone(wallSaveRes.matter!);
      // Force restrictedAccessUserIds to empty array (B12 condition: hasEthicalWall === true, isStaffMatter === false, restrictedAccessUserIds === [])
      wallMatter.isStaffMatter = false;
      wallMatter.hasEthicalWall = true;
      wallMatter.restrictedAccessUserIds = [];
      await getMatterRepository().putMatter(
        testTenantCtx(namedPartner.id),
        wallMatter,
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      const barrierRepo = new TenantInformationBarrierRepository();
      await barrierRepo.withTenantTransaction(
        testTenantCtx(namedPartner.id),
        (tx) =>
          barrierRepo.createBarrierInTx(
            tx,
            testTenantCtx(namedPartner.id),
            {
              name: 'S0-03 Test Barrier',
              reason: 'Isolation test active barrier',
              sourceKind: 'manual',
              createdByPersonId: namedPartner.id,
              approvedByPersonId: namedPartner.id,
              targets: [{ targetType: 'matter', targetId: wallMatter.id }],
              principals: [{ personId: namedPartner.id, effect: 'allow' }],
            },
          ),
      );

      // Create a key date and a sign-off linked to wallMatter
      await runWithActiveActorSession(namedSession, async () =>
        createOrProposeKeyDateRecord(
          {
            matterId: wallMatter.id,
            keyDateTypeId: 'limitation',
            title: 'S0-03 Walled Matter Key Date',
            dueDate: '2026-01-01',
            responsiblePersonIds: [namedPartner.id],
            teamId: wallMatter.owningTeamId || 'TM-000001',
            source: 'manual',
          },
          namedPartner.id,
        ),
      );
      await getTaskWorkflowRepository().putSignOff(
        testTenantCtx(namedPartner.id),
        {
          id: 'SO-WALLED-01',
          kind: 'write_off',
          title: 'Walled write-off',
          matterNumber: wallMatter.matterNumber,
          matterId: wallMatter.id,
          subtitle: 'Walled matter write-off',
          requestedById: namedPartner.id,
          requestedAt: nowIso,
          assignedPartnerId: unnamedPartner.id,
          status: 'Pending',
        },
      );

      // Revoke matter:restricted:access on adminPerson to test admin without matter:restricted:access
      adminPerson.permissionOverrides = {
        grant: [],
        revoke: ['matter:restricted:access'],
      };
      await getPartyRepository().putPerson(
        testTenantCtx(unnamedPartner.id),
        adminPerson,
      );

      for (const excludedActor of [unnamedPartner, unnamedFeeEarner, adminPerson]) {
        const [mattersList, homeData, keyDatesData] = await runAsTestActor(
          excludedActor.id,
          () =>
            Promise.all([
              loadMattersListPageData(excludedActor.id, { pageSize: 200 }),
              loadHomePageData(excludedActor.id),
              loadKeyDatesPageData(excludedActor.id),
            ]),
        );
        expect(mattersList.matters.some((m) => m.id === wallMatter.id)).toBe(false);
        expect(homeData.matters.some((m) => m.id === wallMatter.id)).toBe(false);
        expect(keyDatesData.matters.some((m) => m.id === wallMatter.id)).toBe(
          false,
        );
        expect(
          keyDatesData.initialDiaryEntries.some((kd) => kd.matterId === wallMatter.id),
        ).toBe(false);

        const diary = await runAsTestActor(excludedActor.id, () =>
          queryKeyDatesTeamDiaryRecord({}, excludedActor.id),
        );
        expect(diary.some((e) => e.matterId === wallMatter.id)).toBe(false);

        const globalSearchRes = await runAsTestActor(excludedActor.id, () =>
          searchGlobalRecords({ query: wallMatter.title }, excludedActor.id),
        );
        expect(
          globalSearchRes.hits.some((h) => h.id === wallMatter.id),
        ).toBe(false);
      }

      // Positive control: named participant DOES find the ethical-wall matter in global search
      const namedSearchRes = await runAsTestActor(namedPartner.id, () =>
        searchGlobalRecords({ query: wallMatter.title }, namedPartner.id),
      );
      expect(
        namedSearchRes.hits.some((h) => h.id === wallMatter.id),
      ).toBe(true);

      // Reports also exclude the walled matter for an actor without matter:restricted:access
      const partnerExceptions = await runAsTestActor(unnamedPartner.id, () =>
        getKeyDateExceptionsReportRecord({}, unnamedPartner.id),
      );
      expect(
        partnerExceptions.some((ex) => ex.matterId === wallMatter.id),
      ).toBe(false);

      // Tampered matterId / signOffId attempts by unnamedPartner and unnamedFeeEarner are denied
      const tamperedPmsView = await runAsTestActor(unnamedPartner.id, () =>
        getMatterPmsViewBundle(wallMatter.id, unnamedPartner.id),
      );
      expect(isActionDenied(tamperedPmsView)).toBe(true);
      if (isActionDenied(tamperedPmsView)) {
        expect(tamperedPmsView.code).toBe('FORBIDDEN');
      }
      const tamperedSignOffApprove = await runAsTestActor(unnamedPartner.id, () =>
        approveSignOff('SO-WALLED-01', unnamedPartner.id),
      );
      expect(isActionDenied(tamperedSignOffApprove)).toBe(true);
      const tamperedSignOffId = await runAsTestActor(unnamedPartner.id, () =>
        approveSignOff('SO-NONEXISTENT-999', unnamedPartner.id),
      );
      expect(isActionDenied(tamperedSignOffId)).toBe(true);
      const tamperedDiscuss = await runAsTestActor(unnamedPartner.id, () =>
        discussSignOff('SO-WALLED-01', 'Probe', unnamedPartner.id),
      );
      expect(isActionDenied(tamperedDiscuss)).toBe(true);

      // Forged cross-tenant session is rejected by guardedAction on S0-03 actions
      setTestEntraSessionOverride({
        personId: unnamedPartner.id,
        tenantId: 'tenant-beta-forged',
        oid: '00000000-0000-4000-8000-000000000001',
        tid: '99999999-8888-7777-6666-555555555555',
        sub: unnamedPartner.id,
        email: 'forged@pembrokevaughan.example',
        displayName: 'Forged Partner',
        entraRoles: ['partner', 'admin'],
        mappedRoles: ['partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });

      await expect(approveSignOffAction('SO-000001')).rejects.toThrow(
        /TENANCY_FORGERY_DETECTED/i,
      );
      await expect(
        discussSignOffAction('SO-000001', 'Cross-tenant note'),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      await expect(
        savePersonAction({ firstName: 'Forged', surname: 'Tenant' }, {}),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-04: an admin of tenant B cannot change tenant A lists, custom fields, teams, or PMS links via forged tenant claims or tampered record IDs', async () => {
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const store = loadCommittedSeedStore();
      const firstValue = structuredClone(store.values[0]!);
      const firstTeam = structuredClone(store.teams[0]!);
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

      // 1. Admin of Tenant B presenting a Tenant B claim against Tenant A's runtime is rejected at the action boundary
      setTestEntraSessionOverride({
        personId: 'P-000004',
        tenantId: 'fictional-chambers-uk',
        oid: '00000000-0000-4000-8000-000000000004',
        tid: '22222222-2222-2222-2222-222222222222',
        sub: 'P-000004',
        email: 'admin@fictionalchambers.example',
        displayName: 'Tenant B Admin',
        entraRoles: ['admin'],
        mappedRoles: ['admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });

      await expect(
        updateChoiceValueAction(firstValue.id, {
          label: 'Tampered From Tenant B',
        }),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      expect(store.values.find((v) => v.id === firstValue.id)?.label).toBe(
        firstValue.label,
      );

      await expect(
        saveTeamAction({
          id: firstTeam.id,
          name: 'Tampered Team Name From Tenant B',
          memberIds: firstTeam.memberIds,
          leadIds: firstTeam.leadIds,
          practiceAreaIds: firstTeam.practiceAreaIds,
        }),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      expect(
        (await getHrAndRbacRepository().getTeamById(testDataResetContext(), firstTeam.id))?.name,
      ).toBe(firstTeam.name);

      // 2. Even within an authenticated admin session, tampered cross-tenant record IDs that do not belong to the tenant are rejected with FORBIDDEN and never create phantom records
      setTestEntraSessionOverride({
        personId: 'P-000004',
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-4000-8000-000000000004',
        tid: '00000000-0000-4000-8000-000000000000',
        sub: 'P-000004',
        email: 'huw.pritchard@notalawfirm.example',
        displayName: 'Huw Pritchard',
        entraRoles: ['admin'],
        mappedRoles: ['admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });

      const teamsCountBefore = (
        await getHrAndRbacRepository().listAllTeams(testDataResetContext())
      ).length;
      const cfCountBefore = store.customFields.length;
      const pmsLinksCountBefore = store.pmsLinks.length;

      const tamperedValUpdate = await updateChoiceValueAction(
        'choice_value.tenant_b_nonexistent',
        { label: 'Tampered' },
      );
      expect(isActionDenied(tamperedValUpdate)).toBe(true);

      const tamperedValReorder = await reorderChoiceValueAction(
        'choice_value.tenant_b_nonexistent',
        1,
      );
      expect(isActionDenied(tamperedValReorder)).toBe(true);

      const tamperedCfSave = await saveCustomFieldAction({
        id: 'cf_tenant_b_nonexistent',
        recordType: 'person',
        label: 'Tampered CF',
        fieldType: 'text',
        section: 'A',
        required: false,
      });
      expect(isActionDenied(tamperedCfSave)).toBe(true);
      expect(store.customFields.length).toBe(cfCountBefore);

      const tamperedCfReorder = await reorderCustomFieldAction(
        'cf_tenant_b_nonexistent',
        1,
      );
      expect(isActionDenied(tamperedCfReorder)).toBe(true);

      const tamperedTeamSave = await saveTeamAction({
        id: 'TM-TENANT-B-999',
        name: 'Tampered Cross-Tenant Team',
        memberIds: ['P-000001'],
        leadIds: ['P-000001'],
        practiceAreaIds: [],
      });
      expect(isActionDenied(tamperedTeamSave)).toBe(true);
      expect(
        (await getHrAndRbacRepository().listAllTeams(testDataResetContext())).length,
      ).toBe(teamsCountBefore);

      const tamperedPmsLink = await linkPmsRecordAction(
        'organisation',
        'O-TENANT-B-999',
        'CL-TAMPERED',
      );
      expect(isActionDenied(tamperedPmsLink)).toBe(true);
      expect(store.pmsLinks.length).toBe(pmsLinksCountBefore);

      const tamperedPmsUnlink = await unlinkPmsRecordAction('PMSL-TENANT-B-999');
      expect(isActionDenied(tamperedPmsUnlink)).toBe(true);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-05: rejects forged tenant claims and tampered record IDs across all 20 S0-05 record actions (with positive Tenant A controls and data-layer cluster checks)', async () => {
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const store = loadCommittedSeedStore();
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

      const tamperedIds = {
        task: 'TSK-TB-000501',
        matter: 'M-TB-000501',
        enquiry: 'ENQ-TB-000501',
        quote: 'Q-TB-000501',
        org: 'O-TB-000501',
        person: 'P-TB-000501',
        link: 'L-TB-000501',
      };

      // 1. Forged tenant claim is rejected at the action boundary across all 20 S0-05 actions (and takeTaskAction)
      setTestEntraSessionOverride({
        personId: 'P-000001',
        tenantId: 'fictional-chambers-uk',
        oid: '00000000-0000-4000-8000-000000000001',
        tid: '22222222-2222-2222-2222-222222222222',
        sub: 'P-000001',
        email: 'partner@fictionalchambers.example',
        displayName: 'Tenant B Partner',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });

      const forgedCalls: Array<() => Promise<unknown>> = [
        () =>
          saveTaskAction({
            title: 'Cross-tenant task',
            dueAt: '2026-12-01',
            assignedPersonId: 'P-000001',
          }),
        () => takeTaskAction(tamperedIds.task),
        () => addTaskCommentAction(tamperedIds.task, 'Cross-tenant comment'),
        () =>
          saveEnquiryAction({ firstName: 'Cross', lastName: 'Tenant' }, { asDraft: true }),
        () => assignEnquiryAction(tamperedIds.enquiry, 'P-000001'),
        () =>
          logEnquiryContactAction(tamperedIds.enquiry, {
            method: 'Phone',
            outcome: 'Spoke',
            note: 'Cross-tenant',
          }),
        () =>
          sendEnquiryEmailAction(tamperedIds.enquiry, {
            to: 'test@notalawfirm.example',
            subject: 'Cross-tenant',
            bodyHtml: '<p>Test</p>',
            bodyText: 'Test',
          }),
        () =>
          closeEnquiryAction(tamperedIds.enquiry, {
            targetStatus: 'Declined',
            closeReasonId: 'enquiry_close_reason.conflict',
          }),
        () => reopenEnquiryAction(tamperedIds.enquiry),
        () =>
          saveQuoteAction({
            clientType: 'prospect',
            prospectName: 'Cross Tenant',
            practiceAreaId: 'work_type.real_estate_and_property',
            scope: 'Scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1000,
          }),
        () => markQuoteSentOfflineAction({ quoteId: tamperedIds.quote }),
        () =>
          logQuoteFollowUpAction(tamperedIds.quote, {
            method: 'Phone',
            note: 'Cross-tenant',
            nextFollowUpDate: '2026-12-01',
          }),
        () =>
          reviseQuoteAction(tamperedIds.quote, {
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1200,
            scope: 'Cross-tenant',
          }),
        () => recordQuoteOutcomeAction(tamperedIds.quote, { outcome: 'Accepted' }),
        () => saveOrganisationAction({ legalName: 'Cross-Tenant Org' }, { id: tamperedIds.org }),
        () =>
          saveLinkAction({
            id: tamperedIds.link,
            personId: 'P-000001',
            organisationId: store.organisations[0]!.id,
            jobTitle: 'Director',
            department: '',
            roleWithinOrganisation: 'Director',
            contactRoleIds: [],
            isPrimaryContact: false,
            isCurrent: true,
            startDate: null,
            endDate: null,
            contactStatusId: null,
          }),
        () => deleteLinkAction(tamperedIds.link),
        () => addNoteAction('matter', tamperedIds.matter, 'Cross-tenant note'),
        () => dismissDuplicateAction('person', tamperedIds.person, 'P-000001'),
        () => mergeRecordsAction('person', 'P-000001', tamperedIds.person),
        () => reassignLeaverOwnedRecordsAction(tamperedIds.person, 'P-000001'),
      ];
      expect(forgedCalls.length).toBe(21);
      for (const invokeForged of forgedCalls) {
        await expect(invokeForged()).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      }

      // 2. Within an authenticated Tenant A session, tampered/foreign record IDs are rejected with code === 'FORBIDDEN' and a specific not-found/access-denied message
      setTestEntraSessionOverride({
        personId: 'P-000001',
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-4000-8000-000000000001',
        tid: '00000000-0000-4000-8000-000000000000',
        sub: 'P-000001',
        email: 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });

      const s005Ctx = testTenantCtx('P-000001');
      const [
        initialTasks,
        initialEnquiries,
        initialQuotes,
        initialOrgs,
        initialLinks,
        initialNotes,
      ] = await Promise.all([
        getTaskWorkflowRepository().listAllTasksUnfiltered(s005Ctx),
        getIntakeQuoteRepository().listAllEnquiriesUnfiltered(s005Ctx),
        getIntakeQuoteRepository().listAllQuotesUnfiltered(s005Ctx),
        getPartyRepository().listAllOrganisations(s005Ctx),
        getPartyRepository().listAllLinks(s005Ctx),
        getPartyRepository().listAllNotes(s005Ctx),
      ]);
      const tasksBefore = initialTasks.length;
      const enquiriesBefore = initialEnquiries.length;
      const quotesBefore = initialQuotes.length;
      const orgsBefore = initialOrgs.length;
      const linksBefore = initialLinks.length;
      const notesBefore = initialNotes.length;
      const samplePracticeAreaId = initialQuotes[0]!.practiceAreaId;

      const expectTamperedForbidden = (res: unknown, expectedMessage: string) => {
        expect(isActionDenied(res)).toBe(true);
        if (isActionDenied(res)) {
          expect(res.code).toBe('FORBIDDEN');
          expect(res.message).toBe(expectedMessage);
        }
      };

      expectTamperedForbidden(
        await saveTaskAction({
          id: tamperedIds.task,
          title: 'Tampered task',
          dueAt: '2026-12-01',
          assignedPersonId: 'P-000001',
        }),
        'Task not found.',
      );
      expectTamperedForbidden(
        await saveTaskAction({
          title: 'Task linked to tampered matter',
          dueAt: '2026-12-01',
          assignedPersonId: 'P-000001',
          linkedRecords: [{ recordType: 'matter', recordId: tamperedIds.matter }],
        }),
        'Linked matter not found or access denied.',
      );
      expectTamperedForbidden(await takeTaskAction(tamperedIds.task), 'Task not found.');
      expectTamperedForbidden(
        await addTaskCommentAction(tamperedIds.task, 'Tampered comment'),
        'Task not found or access denied.',
      );

      expectTamperedForbidden(
        await saveEnquiryAction(
          { firstName: 'Tampered', lastName: 'Enquiry' },
          { id: tamperedIds.enquiry, asDraft: true },
        ),
        'Enquiry not found.',
      );
      expectTamperedForbidden(
        await assignEnquiryAction(tamperedIds.enquiry, 'P-000001'),
        'Enquiry not found.',
      );
      expectTamperedForbidden(
        await logEnquiryContactAction(tamperedIds.enquiry, {
          method: 'Phone',
          outcome: 'Spoke',
          note: 'Tampered',
        }),
        'Enquiry not found.',
      );
      expectTamperedForbidden(
        await sendEnquiryEmailAction(tamperedIds.enquiry, {
          to: 'test@notalawfirm.example',
          subject: 'Tampered',
          bodyHtml: '<p>Test</p>',
          bodyText: 'Test',
        }),
        'Enquiry not found.',
      );
      expectTamperedForbidden(
        await closeEnquiryAction(tamperedIds.enquiry, {
          targetStatus: 'Declined',
          closeReasonId: 'enquiry_close_reason.conflict',
        }),
        'Enquiry not found.',
      );
      expectTamperedForbidden(
        await reopenEnquiryAction(tamperedIds.enquiry),
        'Enquiry not found.',
      );

      expectTamperedForbidden(
        await saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'Tampered',
            practiceAreaId: samplePracticeAreaId,
            scope: 'Scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1000,
          },
          { id: tamperedIds.quote },
        ),
        'Quote not found.',
      );
      const offlineTampered = await markQuoteSentOfflineAction({
        quoteId: tamperedIds.quote,
      });
      expect(offlineTampered).toMatchObject({
        ok: false,
        code: 'NOT_FOUND',
        message: 'Quote not found.',
      });
      expectTamperedForbidden(
        await logQuoteFollowUpAction(tamperedIds.quote, {
          method: 'Phone',
          note: 'Tampered',
          nextFollowUpDate: '2026-12-01',
        }),
        'Quote not found.',
      );
      expectTamperedForbidden(
        await reviseQuoteAction(tamperedIds.quote, {
          feeBasis: 'Fixed fee',
          feeAmountExVat: 1200,
          scope: 'Tampered',
        }),
        'Quote not found.',
      );
      expectTamperedForbidden(
        await recordQuoteOutcomeAction(tamperedIds.quote, { outcome: 'Accepted' }),
        'Quote not found.',
      );

      expectTamperedForbidden(
        await saveOrganisationAction(
          { legalName: 'Tampered Org' },
          { id: tamperedIds.org },
        ),
        'Organisation not found.',
      );
      expectTamperedForbidden(
        await saveLinkAction({
          id: tamperedIds.link,
          personId: 'P-000001',
          organisationId: store.organisations[0]!.id,
          jobTitle: 'Director',
          department: '',
          roleWithinOrganisation: 'Director',
          contactRoleIds: [],
          isPrimaryContact: false,
          isCurrent: true,
          startDate: null,
          endDate: null,
          contactStatusId: null,
        }),
        `Organisation link "${tamperedIds.link}" not found.`,
      );
      expectTamperedForbidden(
        await deleteLinkAction(tamperedIds.link),
        `Organisation link "${tamperedIds.link}" not found.`,
      );
      expectTamperedForbidden(
        await addNoteAction('matter', tamperedIds.matter, 'Tampered note'),
        `Target matter "${tamperedIds.matter}" not found.`,
      );
      expectTamperedForbidden(
        await dismissDuplicateAction('person', tamperedIds.person, 'P-000001'),
        `Target person "${tamperedIds.person}" not found.`,
      );
      expectTamperedForbidden(
        await mergeRecordsAction('person', 'P-000001', tamperedIds.person),
        'Record not found for merge.',
      );
      expectTamperedForbidden(
        await reassignLeaverOwnedRecordsAction(tamperedIds.person, 'P-000001'),
        'Source person must be an existing leaver.',
      );

      expect(
        (await getTaskWorkflowRepository().listAllTasksUnfiltered(s005Ctx))
          .length,
      ).toBe(tasksBefore);
      expect(
        (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(s005Ctx))
          .length,
      ).toBe(enquiriesBefore);
      expect(
        (await getIntakeQuoteRepository().listAllQuotesUnfiltered(s005Ctx))
          .length,
      ).toBe(quotesBefore);
      expect(
        (await getPartyRepository().listAllOrganisations(s005Ctx)).length,
      ).toBe(orgsBefore);
      expect((await getPartyRepository().listAllLinks(s005Ctx)).length).toBe(
        linksBefore,
      );
      expect((await getPartyRepository().listAllNotes(s005Ctx)).length).toBe(
        notesBefore,
      );

      // 3. Positive controls (R281, R298): all 20 S0-05 actions (plus takeTaskAction) succeed with Tenant A's valid session and valid Tenant A record IDs, producing observable state changes
      const validTask = initialTasks[0]!;
      const validTaskSave = await saveTaskAction({
        id: validTask.id,
        title: 'Tenant A Verified Task Title',
        dueAt: validTask.dueAt,
        assignedTeamId: validTask.assignedTeamId,
        assignedPersonId: validTask.assignedPersonId,
      });
      expect(isActionDenied(validTaskSave)).toBe(false);
      expect(validTaskSave.error).toBeUndefined();
      expect(
        (
          await getTaskWorkflowRepository().getTaskById(s005Ctx, validTask.id, {
            includeRestricted: true,
          })
        )?.title,
      ).toBe('Tenant A Verified Task Title');

      const actorTeam = store.teams.find(
        (tm) => tm.memberIds.includes('P-000001') || tm.leadIds.includes('P-000001'),
      )!;
      const unclaimedTaskCreate = await saveTaskAction({
        title: 'Tenant A Unclaimed Queue Task',
        dueAt: '2026-12-10',
        assignedTeamId: actorTeam.id,
        assignedPersonId: null,
      });
      expect(isActionDenied(unclaimedTaskCreate)).toBe(false);
      const unclaimedTaskId = unclaimedTaskCreate.task!.id;
      const validTaskTake = await takeTaskAction(unclaimedTaskId);
      expect(isActionDenied(validTaskTake)).toBe(false);
      expect(
        (
          await getTaskWorkflowRepository().getTaskById(
            s005Ctx,
            unclaimedTaskId,
            { includeRestricted: true },
          )
        )?.assignedPersonId,
      ).toBe('P-000001');

      const validTaskComment = await addTaskCommentAction(
        validTask.id,
        'Tenant A valid comment',
      );
      expect(isActionDenied(validTaskComment)).toBe(false);
      expect(
        (
          await getTaskWorkflowRepository().getTaskById(s005Ctx, validTask.id, {
            includeRestricted: true,
          })
        )?.comments.some((c) => c.text === 'Tenant A valid comment'),
      ).toBe(true);

      const templateEnq = initialEnquiries.find(
        (e) => e.status === 'New' || e.status === 'Assigned',
      )!;
      const validEnqCreate = await saveEnquiryAction({
        firstName: 'TenantA',
        lastName: 'PositiveControl',
        email: 'tenanta.control@notalawfirm.example',
        phone: '029 2000 5555',
        channelId: templateEnq.channelId,
        practiceAreaId: templateEnq.practiceAreaId,
        summary: 'Tenant A positive control enquiry',
        notes: 'Initial notes for Tenant A positive control enquiry',
        urgencyId: templateEnq.urgencyId,
        privacyNoticeGiven: true,
      });
      expect(isActionDenied(validEnqCreate)).toBe(false);
      const validEnqId = validEnqCreate.enquiry!.id;
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.firstName,
      ).toBe('TenantA');

      const validEnqUpdate = await saveEnquiryAction(
        {
          firstName: 'TenantA',
          lastName: 'PositiveControl',
          email: 'tenanta.control@notalawfirm.example',
          phone: '029 2000 5555',
          channelId: templateEnq.channelId,
          practiceAreaId: templateEnq.practiceAreaId,
          summary: 'Tenant A positive control enquiry updated by ID',
          notes: 'Updated notes for Tenant A positive control enquiry',
          urgencyId: templateEnq.urgencyId,
          privacyNoticeGiven: true,
        },
        { id: validEnqId },
      );
      expect(isActionDenied(validEnqUpdate)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.summary,
      ).toBe('Tenant A positive control enquiry updated by ID');

      const validEnqAssign = await assignEnquiryAction(validEnqId, 'P-000001');
      expect(isActionDenied(validEnqAssign)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.assignedToId,
      ).toBe('P-000001');

      const validEnqContactLog = await logEnquiryContactAction(validEnqId, {
        method: 'Phone',
        outcome: 'Spoke',
        note: 'Tenant A valid contact log note',
      });
      expect(isActionDenied(validEnqContactLog)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.contactLog.some((c) => c.note === 'Tenant A valid contact log note'),
      ).toBe(true);

      const auditMarkBeforeEmail = await markAuditPosition();
      const validEnqEmail = await sendEnquiryEmailAction(validEnqId, {
        to: 'tenanta.control@notalawfirm.example',
        subject: 'Tenant A Valid Follow-up Email',
        bodyHtml: '<p>Tenant A email body</p>',
        bodyText: 'Tenant A email body',
      });
      expect(isActionDenied(validEnqEmail)).toBe(false);
      const auditAfterEmail = await auditEntriesSince(auditMarkBeforeEmail);
      expect(auditAfterEmail.length).toBeGreaterThan(0);
      const queuedEntry = auditAfterEmail.find(
        (a) =>
          a.recordType === 'enquiry' &&
          a.recordId === validEnqId &&
          a.action === 'email-queued',
      );
      expect(queuedEntry).toBeDefined();
      expect(queuedEntry?.newValue).toContain('recipients:1');
      expect(JSON.stringify(queuedEntry)).not.toContain('tenanta.control@notalawfirm.example');
      expect(JSON.stringify(queuedEntry)).not.toContain('Tenant A Valid Follow-up Email');
      const queuedOutbox = await getOutboxRepository().listOutboxRecords(s005Ctx);
      expect(
        queuedOutbox.some((r) => r.templateKey === 'enquiry.email'),
      ).toBe(true);

      const validEnqClose = await closeEnquiryAction(validEnqId, {
        targetStatus: 'Declined',
        closeReasonId: 'enquiry_close_reason.conflict',
        closeNotes: 'Closed in Tenant A positive control',
      });
      expect(isActionDenied(validEnqClose)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.status,
      ).toBe('Declined');

      const validEnqReopen = await reopenEnquiryAction(validEnqId);
      expect(isActionDenied(validEnqReopen)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(s005Ctx, validEnqId, {
            includeRestricted: true,
          })
        )?.status,
      ).toBe('Assigned');

      const validQuoteCreate = await saveQuoteAction({
        clientType: 'prospect',
        prospectName: 'Tenant A Prospect',
        practiceAreaId: samplePracticeAreaId,
        scope: 'Tenant A valid quote scope',
        feeBasis: 'Fixed fee',
        feeAmountExVat: 1250,
      });
      expect(isActionDenied(validQuoteCreate)).toBe(false);
      const validQuoteId = validQuoteCreate.quote!.id;
      expect(
        (
          await getIntakeQuoteRepository().getQuoteById(s005Ctx, validQuoteId, {
            includeRestricted: true,
          })
        )?.scope,
      ).toBe('Tenant A valid quote scope');

      const validQuoteUpdate = await saveQuoteAction(
        {
          clientType: 'prospect',
          prospectName: 'Tenant A Prospect',
          practiceAreaId: samplePracticeAreaId,
          scope: 'Tenant A valid quote scope updated by ID',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 1250,
        },
        { id: validQuoteId },
      );
      expect(isActionDenied(validQuoteUpdate)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getQuoteById(s005Ctx, validQuoteId, {
            includeRestricted: true,
          })
        )?.scope,
      ).toBe('Tenant A valid quote scope updated by ID');

      const validQuoteSent = await markQuoteSentOfflineAction({
        quoteId: validQuoteId,
      });
      expect(isActionDenied(validQuoteSent)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getQuoteById(s005Ctx, validQuoteId, {
            includeRestricted: true,
          })
        )?.status,
      ).toBe('Sent');

      const validQuoteFollowUp = await logQuoteFollowUpAction(validQuoteId, {
        method: 'Phone',
        note: 'Tenant A valid quote follow-up',
        nextFollowUpDate: '2026-12-01',
      });
      expect(isActionDenied(validQuoteFollowUp)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getQuoteById(s005Ctx, validQuoteId, {
            includeRestricted: true,
          })
        )?.followUps.some((f) => f.note === 'Tenant A valid quote follow-up'),
      ).toBe(true);

      const validQuoteRevise = await reviseQuoteAction(validQuoteId, {
        feeBasis: 'Fixed fee',
        feeAmountExVat: 1500,
        scope: 'Tenant A revised quote scope',
        markAsSent: true,
      });
      expect(isActionDenied(validQuoteRevise)).toBe(false);
      const revisedQuote = await getIntakeQuoteRepository().getQuoteById(
        s005Ctx,
        validQuoteId,
        { includeRestricted: true },
      );
      expect(revisedQuote?.version).toBe(2);
      expect(revisedQuote?.feeAmountExVat).toBe(1500);

      const validQuoteOutcome = await recordQuoteOutcomeAction(validQuoteId, {
        outcome: 'Accepted',
        note: 'Tenant A accepted quote',
      });
      expect(isActionDenied(validQuoteOutcome)).toBe(false);
      expect(
        (
          await getIntakeQuoteRepository().getQuoteById(s005Ctx, validQuoteId, {
            includeRestricted: true,
          })
        )?.status,
      ).toBe('Accepted');

      const validOrg = store.organisations[0]!;
      const validOrgSave = await saveOrganisationAction(
        {
          legalName: validOrg.legalName,
          clientReference: 'TA-CTRL-01',
        },
        { id: validOrg.id },
      );
      expect(isActionDenied(validOrgSave)).toBe(false);
      expect(
        (await getPartyRepository().getOrganisationById(testTenantCtx('P-000001'), validOrg.id))?.clientReference,
      ).toBe('TA-CTRL-01');

      const validContact = store.people.find((p) => !p.isEmployee)!;
      const validLinkSave = await saveLinkAction({
        personId: validContact.id,
        organisationId: validOrg.id,
        jobTitle: 'Tenant A General Counsel',
        department: 'Legal',
        roleWithinOrganisation: 'General Counsel',
        contactRoleIds: [],
        isPrimaryContact: false,
        isCurrent: true,
        startDate: '2026-01-01',
        endDate: null,
        contactStatusId: null,
      });
      expect(isActionDenied(validLinkSave)).toBe(false);
      expect(
        (await getPartyRepository().listAllLinks(testTenantCtx('P-000001'))).some(
          (l) =>
            l.id === validLinkSave.id &&
            l.jobTitle === 'Tenant A General Counsel',
        ),
      ).toBe(true);

      const validLinkDelete = await deleteLinkAction(validLinkSave.id);
      expect(isActionDenied(validLinkDelete)).toBe(false);
      expect(
        (await getPartyRepository().listAllLinks(testTenantCtx('P-000001'))).some(
          (l) => l.id === validLinkSave.id,
        ),
      ).toBe(false);

      const validMatterNote = await addNoteAction(
        'matter',
        store.matters[0]!.id,
        'Tenant A valid matter note',
      );
      expect(isActionDenied(validMatterNote)).toBe(false);
      expect(
        (
          await getPartyRepository().listNotesForRecord(
            testTenantCtx('P-000001'),
            'matter',
            store.matters[0]!.id,
          )
        ).some(
          (n) =>
            n.recordType === 'matter' &&
            n.recordId === store.matters[0]!.id &&
            n.text === 'Tenant A valid matter note',
        ),
      ).toBe(true);

      const dupOrgA = await saveOrganisationAction(
        { legalName: 'Tenant A Duplicate Candidate Alpha Ltd' },
        {},
      );
      const dupOrgB = await saveOrganisationAction(
        { legalName: 'Tenant A Duplicate Candidate Beta Ltd' },
        {},
      );
      expect(isActionDenied(dupOrgA)).toBe(false);
      expect(isActionDenied(dupOrgB)).toBe(false);
      const validDismissDup = await dismissDuplicateAction(
        'organisation',
        dupOrgA.organisation.id,
        dupOrgB.organisation.id,
      );
      expect(isActionDenied(validDismissDup)).toBe(false);
      expect(
        (
          await getPartyRepository().getOrganisationById(
            testTenantCtx('P-000001'),
            dupOrgA.organisation.id,
          )
        )?.notDuplicateOf.includes(dupOrgB.organisation.id),
      ).toBe(true);

      const mergeOrgSurvivor = await saveOrganisationAction(
        { legalName: 'Tenant A Merge Survivor Ltd' },
        {},
      );
      const mergeOrgTarget = await saveOrganisationAction(
        { legalName: 'Tenant A Merge Target Ltd' },
        {},
      );
      expect(isActionDenied(mergeOrgSurvivor)).toBe(false);
      expect(isActionDenied(mergeOrgTarget)).toBe(false);
      const validMerge = await mergeRecordsAction(
        'organisation',
        mergeOrgSurvivor.organisation.id,
        mergeOrgTarget.organisation.id,
      );
      expect(isActionDenied(validMerge)).toBe(false);
      expect(
        (
          await getPartyRepository().getOrganisationById(
            testTenantCtx('P-000001'),
            mergeOrgTarget.organisation.id,
          )
        )?.mergedIntoId,
      ).toBe(mergeOrgSurvivor.organisation.id);

      const dupPersonA = await savePersonAction(
        { firstName: 'TenantADup', surname: 'PersonAlpha' },
        {},
      );
      const dupPersonB = await savePersonAction(
        { firstName: 'TenantADup', surname: 'PersonBeta' },
        {},
      );
      expect(isActionDenied(dupPersonA)).toBe(false);
      expect(isActionDenied(dupPersonB)).toBe(false);
      const validDismissPersonDup = await dismissDuplicateAction(
        'person',
        dupPersonA.person.id,
        dupPersonB.person.id,
      );
      expect(isActionDenied(validDismissPersonDup)).toBe(false);
      expect(
        (
          await getPartyRepository().getPersonById(
            testTenantCtx('P-000001'),
            dupPersonA.person.id,
          )
        )?.notDuplicateOf.includes(dupPersonB.person.id),
      ).toBe(true);

      const mergePersonSurvivor = await savePersonAction(
        { firstName: 'TenantAMerge', surname: 'SurvivorPerson' },
        {},
      );
      const mergePersonTarget = await savePersonAction(
        { firstName: 'TenantAMerge', surname: 'TargetPerson' },
        {},
      );
      expect(isActionDenied(mergePersonSurvivor)).toBe(false);
      expect(isActionDenied(mergePersonTarget)).toBe(false);
      const validPersonMerge = await mergeRecordsAction(
        'person',
        mergePersonSurvivor.person.id,
        mergePersonTarget.person.id,
      );
      expect(isActionDenied(validPersonMerge)).toBe(false);
      expect(
        (
          await getPartyRepository().getPersonById(
            testTenantCtx('P-000001'),
            mergePersonTarget.person.id,
          )
        )?.mergedIntoId,
      ).toBe(mergePersonSurvivor.person.id);

      const leaverCandidate = store.people.find(
        (p) => p.isEmployee && p.id !== 'P-000001' && p.id !== 'P-000002',
      )!;
      leaverCandidate.isEmployee = false;
      leaverCandidate.employment = {
        ...(leaverCandidate.employment!),
        status: 'Leaver',
      };
      await getPartyRepository().putPerson(testTenantCtx('P-000001'), leaverCandidate);
      const taskInRepo = (
        await getTaskWorkflowRepository().getTaskById(s005Ctx, validTask.id, {
          includeRestricted: true,
        })
      )!;
      taskInRepo.assignedPersonId = leaverCandidate.id;
      taskInRepo.assignedPersonIds = [leaverCandidate.id];
      await getTaskWorkflowRepository().putTask(s005Ctx, taskInRepo);
      const validLeaverReassign = await reassignLeaverOwnedRecordsAction(
        leaverCandidate.id,
        'P-000001',
      );
      expect(isActionDenied(validLeaverReassign)).toBe(false);
      expect(validLeaverReassign.reassignedCount).toBeGreaterThan(0);
      expect(
        (
          await getTaskWorkflowRepository().getTaskById(s005Ctx, validTask.id, {
            includeRestricted: true,
          })
        )?.assignedPersonId,
      ).toBe('P-000001');

      // 4. Data-layer isolation check (real PostgreSQL TenantDocumentRepository)
      const pgDocRepo = new TenantDocumentRepository();
      const ctxA = resolveTenantFromVerifiedToken({
        verifiedToken: tenantAToken,
        hostingMode: 'multi_tenant',
        environment: 'dev',
        correlationId: 'corr-s005-a',
      });
      const ctxB = resolveTenantFromVerifiedToken({
        verifiedToken: tenantBToken,
        hostingMode: 'multi_tenant',
        environment: 'dev',
        correlationId: 'corr-s005-b',
      });
      await pgDocRepo.putDocument(ctxB, {
        id: tamperedIds.task,
        tenantId: ctxB.tenantId,
        title: 'Tenant B Confidential Task',
        fileName: 'task.docx',
        documentType: 'letter',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 128,
        fileSha256: 'sha-s005-task',
        templateId: 'TPL-B',
        templateName: 'B',
        templateVersionId: 'TPLV-B',
        templateVersionNumber: 1,
        storageProvider: 'local-fs',
        storageKey: 'blob-s005-task',
        generatedByUserId: 'user-b1',
        generatedAt: new Date().toISOString(),
        isDeleted: false,
      });
      expect((await pgDocRepo.getDocumentById(ctxB, tamperedIds.task))?.title).toBe(
        'Tenant B Confidential Task',
      );
      expect(await pgDocRepo.getDocumentById(ctxA, tamperedIds.task)).toBeNull();
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-07: rejects forged tenant claims and tampered IDs on conflict search and conversion actions (with positive Tenant A controls and data-layer cluster checks)', async () => {
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const store = loadCommittedSeedStore();
      const ctxA = resolveTenantFromVerifiedToken({
        verifiedToken: tenantAToken,
        hostingMode: 'multi_tenant',
        environment: 'dev',
        correlationId: 'corr-s007-a',
      });
      const ctxB = resolveTenantFromVerifiedToken({
        verifiedToken: tenantBToken,
        hostingMode: 'multi_tenant',
        environment: 'dev',
        correlationId: 'corr-s007-b',
      });
      expect(ctxA.tenantId).toBe('not-a-law-firm');
      expect(ctxB.tenantId).toBe('fictional-chambers-uk');

      // 1. Forged tenant claim: session whose tenant claim ('pembroke-vaughan') differs from the active tenant ('not-a-law-firm')
      const forgedTenantBSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'pembroke-vaughan',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '99999999-8888-7777-6666-555555555555',
          sub: 'P-000001',
          email: 'rhian.morgan@pembroke.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(forgedTenantBSession);
      await expect(
        runMatterConflictSearchAction({
          currentMatterId: store.matters[0]!.id,
          parties: [
            {
              id: 'cp-forged-1',
              name: 'Forged Claim Party',
              entityType: 'organisation',
              role: 'Client',
              linkedRecordId: null,
            },
          ],
        }),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      await expect(
        prepareEnquiryConversionAction('ENQ-000001', {}),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      await expect(
        prepareQuoteConversionAction('Q-000001'),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);

      // 2. Tampered IDs under a valid Tenant A session fail closed with explicit "not found" errors and create nothing
      const validTenantASession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000001',
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(validTenantASession);
      const peopleBefore = store.people.length;
      const orgsBefore = store.organisations.length;
      const tamperedEnqConv = await prepareEnquiryConversionAction('ENQ-TENANT-B-501', {});
      expect(tamperedEnqConv.ok).toBe(false);
      expect(tamperedEnqConv.conflictReasons).toEqual(['Enquiry not found.']);
      const tamperedQuoteConv = await prepareQuoteConversionAction('Q-TENANT-B-501');
      expect(tamperedQuoteConv.ok).toBe(false);
      expect(tamperedQuoteConv.error).toBe('Quote not found.');
      expect(store.people.length).toBe(peopleBefore);
      expect(store.organisations.length).toBe(orgsBefore);

      // 3. Positive controls: the same actions succeed with Tenant A's valid session and valid Tenant A records
      const tenantAClientOrg = store.organisations.find(
        (o) => o.id === store.matters[0]!.clientId,
      )!;
      const posSearchRes = await runMatterConflictSearchAction({
        currentMatterId: null,
        parties: [
          {
            id: 'cp-pos-1',
            name: tenantAClientOrg.legalName,
            entityType: 'organisation',
            role: 'Opponent',
            linkedRecordId: tenantAClientOrg.id,
          },
        ],
      });
      expect(posSearchRes.errors).toBeUndefined();
      expect(posSearchRes.matches.some((m) => m.matterId === store.matters[0]!.id)).toBe(true);

      const s007Enquiries =
        await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(
          testTenantCtx('P-000001'),
        );
      const templateEnq = s007Enquiries.find((e) => e.status !== 'Draft')!;
      const cleanTenantAEnqRes = await saveEnquiryAction(
        {
          channelId: templateEnq.channelId,
          firstName: 'Carys',
          lastName: 'PositiveEnqControl',
          callingOnBehalfOf: 'Brecon Positive Control Holdings Ltd',
          email: 'carys@brecon-pos.example',
          phone: '029 2018 0444',
          preferredContactMethodId: templateEnq.preferredContactMethodId,
          sourceId: templateEnq.sourceId,
          practiceAreaId: store.matters[0]!.practiceAreaId,
          summary: 'Positive control Tenant A enquiry conversion',
          notes: 'Notes for positive control conversion.',
          otherPartiesNamed: 'None',
          urgencyId: templateEnq.urgencyId,
          privacyNoticeGiven: true,
        },
        { asDraft: false },
      );
      expect(isActionDenied(cleanTenantAEnqRes)).toBe(false);
      const cleanTenantAEnq = (cleanTenantAEnqRes as { enquiry?: { id: string } }).enquiry!;
      const posEnqConv = await prepareEnquiryConversionAction(cleanTenantAEnq.id, {
        createForBusiness: true,
      });
      expect(posEnqConv.ok).toBe(true);
      expect(posEnqConv.clientId).toBeTruthy();

      const cleanTenantAQuoteRes = await saveQuoteAction({
        clientType: 'prospect',
        prospectName: 'Gareth PositiveQuoteControl',
        prospectOrganisationName: 'Taff Positive Quote Control Ltd',
        practiceAreaId: store.matters[0]!.practiceAreaId,
        scope: 'Positive control Tenant A quote conversion',
        feeBasis: 'Fixed fee',
        feeAmountExVat: 1750,
      });
      expect(isActionDenied(cleanTenantAQuoteRes)).toBe(false);
      const cleanTenantAQuote = (cleanTenantAQuoteRes as { quote?: { id: string } }).quote!;
      const posQuoteConv = await prepareQuoteConversionAction(cleanTenantAQuote.id);
      expect(posQuoteConv.ok).toBe(true);
      expect(posQuoteConv.clientId).toBeTruthy();

      // 4. Domain and data-layer cluster checks (testing domain conflict helpers on separate stores and PostgresTenantCluster, not single-tenant store actions)
      const tenantBStore = createSeedStore();
      const pgStoreRepo = new TenantDocumentStoreRepository();
      const tenantBPerson = {
        ...tenantBStore.people[0]!,
        id: 'P-TENANT-B-501',
        firstName: 'Owain',
        surname: 'PembrokeSecretContact',
        isEmployee: false,
      };
      const tenantBOrg = {
        ...tenantBStore.organisations[0]!,
        id: 'O-TENANT-B-501',
        legalName: 'Pembroke Vaughan Secret Client Holdings Ltd',
      };
      const tenantBLink = {
        ...tenantBStore.links[0]!,
        id: 'L-TENANT-B-501',
        personId: tenantBPerson.id,
        organisationId: tenantBOrg.id,
        isCurrent: true,
      };
      const tenantBMatter = {
        ...tenantBStore.matters[0]!,
        id: 'M-TENANT-B-501',
        matterNumber: 'PV-999999',
        title: 'Pembroke Secret Matter',
        clientId: tenantBOrg.id,
        additionalClientIds: [tenantBPerson.id],
        instructingContactId: tenantBPerson.id,
        billingContactId: tenantBPerson.id,
        parties: [
          {
            id: 'MP-TB-1',
            name: tenantBOrg.legalName,
            entityType: 'organisation' as const,
            role: 'Opponent',
            linkedRecordId: tenantBOrg.id,
          },
        ],
      };
      const tenantBEnquiry = {
        ...tenantBStore.enquiries[0]!,
        id: 'ENQ-TENANT-B-501',
        firstName: tenantBPerson.firstName,
        lastName: tenantBPerson.surname,
        callingOnBehalfOf: tenantBOrg.legalName,
      };
      const tenantBQuote = {
        ...tenantBStore.quotes[0]!,
        id: 'Q-TENANT-B-501',
        prospectName: `${tenantBPerson.firstName} ${tenantBPerson.surname}`,
        prospectOrganisationName: tenantBOrg.legalName,
      };

      tenantBStore.people.push(tenantBPerson);
      tenantBStore.organisations.push(tenantBOrg);
      tenantBStore.links.push(tenantBLink);
      tenantBStore.matters.push(tenantBMatter);
      tenantBStore.enquiries.push(tenantBEnquiry);
      tenantBStore.quotes.push(tenantBQuote);

      await pgStoreRepo.putMatterLocation(ctxB, {
        id: 'LOC-TENANT-B-501',
        tenantId: ctxB.tenantId,
        matterId: tenantBMatter.id,
        storeId: 'sp-b',
        libraryId: 'lib-b',
        providerSiteId: 'site-b',
        providerDriveId: 'drive-b',
        providerFolderItemId: 'item-b-501',
        webUrl: 'https://contoso.sharepoint.com/sites/b/PV-999999',
        relativePath: 'PV-999999',
        linkMode: 'provisioned',
        routingMismatchNote: null,
        deltaSyncCursor: null,
        lastJobId: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        provisionedAt: new Date().toISOString(),

        templateId: 'tpl-default',
        templateVersion: 1,
        folderItemMap: {},
        intendedGrants: [],
        hasUniquePermissions: false,
        uniqueScopeCount: 0,

        provisioningStatus: 'provisioned',
        retentionLabelId: null,



        updatedAt: new Date().toISOString(),
      });

      const matterSearchB = searchMatterConflicts(
        {
          currentMatterId: null,
          parties: [
            {
              id: 'cp-tb-1',
              name: tenantBOrg.legalName,
              entityType: 'organisation',
              role: 'Opponent',
              linkedRecordId: tenantBOrg.id,
            },
            {
              id: 'cp-tb-2',
              name: `${tenantBPerson.firstName} ${tenantBPerson.surname}`,
              entityType: 'person',
              role: 'Opponent',
              linkedRecordId: tenantBPerson.id,
            },
          ],
          canReviewConditions: true,
        },
        {
          matters: tenantBStore.matters,
          enquiries: tenantBStore.enquiries,
          people: tenantBStore.people,
          organisations: tenantBStore.organisations,
          links: tenantBStore.links,
          tenantId: ctxB.tenantId,
          canView: () => true,
          canViewEnquiry: () => true,
        },
      );
      expect(matterSearchB.some((m) => m.matterId === tenantBMatter.id)).toBe(true);

      const enqSearchB = runEnquiryConflictSearch(
        {
          firstName: tenantBPerson.firstName,
          lastName: tenantBPerson.surname,
          callingOnBehalfOf: tenantBOrg.legalName,
          otherPartiesNamed: `${tenantBOrg.legalName}, ${tenantBPerson.firstName} ${tenantBPerson.surname}`,
        },
        tenantBStore.people,
        tenantBStore.organisations,
        tenantBStore.matters,
        tenantBStore.values,
        tenantBStore.enquiries,
        tenantBEnquiry.id,
        tenantBStore.links,
        () => true,
        ctxB.tenantId,
      );
      expect(enqSearchB.allConflicts.length).toBeGreaterThan(0);

      const matterSearchA = searchMatterConflicts(
        {
          currentMatterId: null,
          parties: [
            {
              id: 'cp-tb-1',
              name: tenantBOrg.legalName,
              entityType: 'organisation',
              role: 'Opponent',
              linkedRecordId: tenantBOrg.id,
            },
            {
              id: 'cp-tb-2',
              name: `${tenantBPerson.firstName} ${tenantBPerson.surname}`,
              entityType: 'person',
              role: 'Opponent',
              linkedRecordId: tenantBPerson.id,
            },
          ],
          canReviewConditions: true,
        },
        {
          matters: store.matters,
          enquiries: s007Enquiries,
          people: store.people,
          organisations: store.organisations,
          links: store.links,
          tenantId: ctxA.tenantId,
          canView: () => true,
          canViewEnquiry: () => true,
        },
      );
      expect(matterSearchA).toEqual([]);
      expect(JSON.stringify(matterSearchA)).not.toContain(tenantBMatter.matterNumber);

      const enqSearchA = runEnquiryConflictSearch(
        {
          firstName: tenantBPerson.firstName,
          lastName: tenantBPerson.surname,
          callingOnBehalfOf: tenantBOrg.legalName,
          otherPartiesNamed: `${tenantBOrg.legalName}, ${tenantBPerson.firstName} ${tenantBPerson.surname}`,
        },
        store.people,
        store.organisations,
        store.matters,
        store.values,
        s007Enquiries,
        null,
        store.links,
        () => true,
        ctxA.tenantId,
      );
      expect(enqSearchA.allConflicts).toEqual([]);
      expect(enqSearchA.otherPartyClientMatches).toEqual([]);
      expect(enqSearchA.clientAgainstPartyMatches).toEqual([]);
      expect(enqSearchA.hasBlockingConflict).toBe(false);

      expect(await pgStoreRepo.listMatterLocationsByMatterId(ctxA, tenantBMatter.id)).toEqual([]);
      expect(
        (await pgStoreRepo.listMatterLocationsByMatterId(ctxB, tenantBMatter.id))[0]?.matterId,
      ).toBe(tenantBMatter.id);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-09: rejects forged tenant claims and tampered IDs on mergeRecordsAction (with positive Tenant A controls and TenantDocumentRepository / cluster data-layer checks)', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const sA = (await runAsTestActor('P-000004', () =>
        savePersonRecord(
          { firstName: 'TenantA', surname: 'Survivor', isEmployee: false },
          { byId: 'P-000004' },
        ),
      )).person!;
      const mA = (await runAsTestActor('P-000004', () =>
        savePersonRecord(
          { firstName: 'TenantA', surname: 'Merged', isEmployee: false },
          { byId: 'P-000004' },
        ),
      )).person!;

      const ctxA = resolveTenantFromVerifiedToken({
        verifiedToken: tenantAToken,
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 's0-09-iso-a',
      });
      const ctxB = resolveTenantFromVerifiedToken({
        verifiedToken: tenantBToken,
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 's0-09-iso-b',
      });

      // 1. Forged tenant claim: session whose tenant claim ('pembroke-vaughan') differs from the active tenant ('not-a-law-firm')
      const forgedTenantBSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000004',
          tenantId: 'pembroke-vaughan',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '99999999-8888-7777-6666-555555555555',
          sub: 'P-000004',
          email: 'admin@pembroke.example',
          displayName: 'Admin',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(forgedTenantBSession);
      await expect(
        mergeRecordsAction('person', sA.id, mA.id),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      await expect(
        mergeRecordsAction('organisation', 'O-000001', 'O-000002'),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);

      // 2. Tampered IDs under a valid Tenant A session fail closed with FORBIDDEN and "Record not found for merge."
      const validTenantASession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'admin@notalawfirm.example',
          displayName: 'Admin',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(validTenantASession);

      const sOrgARes = await saveOrganisationAction(
        {
          legalName: 'Tenant A Survivor Org Ltd',
        },
        {},
      );
      expect(isActionDenied(sOrgARes)).toBe(false);
      const sOrgA = (sOrgARes as { organisation: { id: string } }).organisation;
      const mOrgARes = await saveOrganisationAction(
        {
          legalName: 'Tenant A Merged Org Ltd',
        },
        {},
      );
      expect(isActionDenied(mOrgARes)).toBe(false);
      const mOrgA = (mOrgARes as { organisation: { id: string } }).organisation;

      const tenantBPersonSurvId = 'P-TENANT-B-SURV';
      const tenantBPersonMergId = 'P-TENANT-B-MERG';

      const tamperedSurv = await mergeRecordsAction('person', tenantBPersonSurvId, sA.id);
      expect(isActionDenied(tamperedSurv)).toBe(true);
      if (isActionDenied(tamperedSurv)) {
        expect(tamperedSurv.code).toBe('FORBIDDEN');
        expect(tamperedSurv.message).toBe('Record not found for merge.');
      }

      const tamperedMerg = await mergeRecordsAction('person', sA.id, tenantBPersonMergId);
      expect(isActionDenied(tamperedMerg)).toBe(true);
      if (isActionDenied(tamperedMerg)) {
        expect(tamperedMerg.code).toBe('FORBIDDEN');
        expect(tamperedMerg.message).toBe('Record not found for merge.');
      }

      const tamperedBoth = await mergeRecordsAction(
        'person',
        tenantBPersonSurvId,
        tenantBPersonMergId,
      );
      expect(isActionDenied(tamperedBoth)).toBe(true);
      if (isActionDenied(tamperedBoth)) {
        expect(tamperedBoth.code).toBe('FORBIDDEN');
        expect(tamperedBoth.message).toBe('Record not found for merge.');
      }

      const tamperedOrg = await mergeRecordsAction(
        'organisation',
        'O-TENANT-B-SURV',
        'O-TENANT-B-MERG',
      );
      expect(isActionDenied(tamperedOrg)).toBe(true);
      if (isActionDenied(tamperedOrg)) {
        expect(tamperedOrg.code).toBe('FORBIDDEN');
        expect(tamperedOrg.message).toBe('Record not found for merge.');
      }
      expect((await getPartyRepository().getPersonById(testTenantCtx('P-000004'), sA.id))?.mergedIntoId).toBeNull();
      expect((await getPartyRepository().getPersonById(testTenantCtx('P-000004'), mA.id))?.mergedIntoId).toBeNull();

      // 3. Data-layer isolation checks (TenantDocumentRepository and PostgresTenantCluster) + positive Tenant A merge controls
      const repo = getDocumentRepository();
      await repo.offboardTenantData(ctxB);

      const docB = {
        id: 'DOC-TENANT-B-09',
        tenantId: ctxB.tenantId,
        title: 'Tenant B Confidential Engagement',
        fileName: 'b.docx',
        documentType: 'letter',
        outputFormat: 'docx' as const,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 512,
        fileSha256: 'sha-b',
        templateId: 'TPL-B',
        templateName: 'B',
        templateVersionId: 'TPLV-B',
        templateVersionNumber: 1,
        storageProvider: 'local-fs' as const,
        storageKey: 'blob-b-09',
        generatedByUserId: 'user-b1',
        generatedAt: new Date().toISOString(),
        primaryClientId: tenantBPersonMergId,
        recipientPartyId: mA.id,
        isDeleted: false,
      };
      const linkB = {
        id: 'DL-TENANT-B-09',
        tenantId: ctxB.tenantId,
        documentId: docB.id,
        entityType: 'person' as const,
        entityId: mA.id,
        linkRole: 'recipient_party' as const,
        createdAt: new Date().toISOString(),

      };
      await repo.putDocument(ctxB, docB);
      await repo.putDocumentLink(ctxB, linkB);

      // Positive controls: merging valid Tenant A person and organisation records succeeds
      const mergeARes = await mergeRecordsAction('person', sA.id, mA.id);
      expect(isActionDenied(mergeARes)).toBe(false);
      expect((mergeARes as { survivorId: string }).survivorId).toBe(sA.id);
      expect((await getPartyRepository().getPersonById(testTenantCtx('P-000004'), mA.id))?.mergedIntoId).toBe(sA.id);

      const mergeOrgARes = await mergeRecordsAction('organisation', sOrgA.id, mOrgA.id);
      expect(isActionDenied(mergeOrgARes)).toBe(false);
      expect((mergeOrgARes as { survivorId: string }).survivorId).toBe(sOrgA.id);
      expect((await getPartyRepository().getOrganisationById(testTenantCtx('P-000004'), mOrgA.id))?.mergedIntoId).toBe(
        sOrgA.id,
      );

      // Tenant B's document and link in TenantDocumentRepository and records in PostgresTenantCluster remain untouched
      const fetchedDocB = (await repo.getDocumentById(ctxB, docB.id))!;
      expect(fetchedDocB.primaryClientId).toBe(tenantBPersonMergId);
      expect(fetchedDocB.recipientPartyId).toBe(mA.id);
      expect((await repo.listDocumentsForEntity(ctxB, 'person', mA.id)).map((d) => d.id)).toEqual([
        docB.id,
      ]);
      expect(await repo.listDocumentsForEntity(ctxA, 'person', mA.id)).toHaveLength(0);
      expect(await repo.getDocumentById(ctxA, docB.id)).toBeNull();
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-10: enforces two-tenant isolation, tampered record ID rejection, and positive controls across all five finance loaders and three credit-control actions', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const validTenantASession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: '00000000-0000-4000-8000-000000000001',
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;

      const forgedTenantBSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'pembroke-vaughan',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '99999999-8888-7777-6666-555555555555',
          sub: '00000000-0000-4000-8000-000000000001',
          email: 'rhian.morgan@pembroke.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;

      const validActorScope = {
        tenantId: validTenantASession.tenantId,
        personId: validTenantASession.personId,
        tokenRoles: validTenantASession.mappedRoles,
        expiresAtMs: Date.now() + 3600_000,
        verifiedSession: validTenantASession,
      };

      const forgedActorScope = {
        ...validActorScope,
        tenantId: forgedTenantBSession.tenantId,
        verifiedSession: forgedTenantBSession,
      };

      // --- 1. getMatterFinanceRows ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      await expect(
        runWithActiveActorSession(forgedActorScope, () =>
          getMatterFinanceRows('P-000001', ['M-000008']),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered record ID and real restricted matter ID -> ActionDenied FORBIDDEN
      const tamperedRows = await runWithActiveActorSession(validActorScope, () =>
        getMatterFinanceRows('P-000001', ['M-TENANT-B-999']),
      );
      expect(isActionDenied(tamperedRows)).toBe(true);
      if (isActionDenied(tamperedRows)) {
        expect(tamperedRows.code).toBe('FORBIDDEN');
        expect(tamperedRows.message).toBe('Matter not found or access denied.');
      }
      const store = loadCommittedSeedStore();
      const restrictedStaffMatter = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
        testTenantCtx('P-000004'),
        'M-000014',
      ))!;
      restrictedStaffMatter.isStaffMatter = true;
      restrictedStaffMatter.responsiblePartnerId = 'P-000004';
      restrictedStaffMatter.supervisingPartnerId = 'P-000004';
      restrictedStaffMatter.leadFeeEarnerId = 'P-000004';
      restrictedStaffMatter.restrictedAccessUserIds = ['P-000004'];
      await getMatterRepository().putMatter(
        testTenantCtx('P-000004'),
        restrictedStaffMatter,
        { expectedRowVersion: null },
      );
      const validFeeEarnerSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000002',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000002',
          tid: '11111111-2222-3333-4444-555555555555',
          sub: '00000000-0000-4000-8000-000000000002',
          email: 'dafydd.evans@notalawfirm.example',
          displayName: 'Dafydd Evans',
          entraRoles: ['fee_earner'],
          mappedRoles: ['fee_earner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      const restrictedRows = await runWithActiveActorSession(
        {
          tenantId: validFeeEarnerSession.tenantId,
          personId: validFeeEarnerSession.personId,
          tokenRoles: validFeeEarnerSession.mappedRoles,
          expiresAtMs: Date.now() + 3600_000,
          verifiedSession: validFeeEarnerSession,
        },
        () => getMatterFinanceRows('P-000002', ['M-000014']),
      );
      expect(isActionDenied(restrictedRows)).toBe(true);
      if (isActionDenied(restrictedRows)) {
        expect(restrictedRows.code).toBe('FORBIDDEN');
        expect(restrictedRows.message).toBe('Matter not found or access denied.');
      }
      // (c) Positive control: valid Tenant A session + valid linked matter ID -> succeeds
      const okRows = await runWithActiveActorSession(validActorScope, () =>
        getMatterFinanceRows('P-000001', ['M-000001']),
      );
      expect(isActionDenied(okRows)).toBe(false);
      if (!isActionDenied(okRows)) {
        expect(okRows.pmsSummaryByMatterId['M-000001']).toBeDefined();
      }

      // --- 2. getMyFinanceFigures ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      await expect(
        runWithActiveActorSession(forgedActorScope, () =>
          getMyFinanceFigures('P-000001'),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered actor ID -> ActionDenied FORBIDDEN
      const tamperedMine = await runWithActiveActorSession(validActorScope, () =>
        getMyFinanceFigures('P-TENANT-B-999'),
      );
      expect(isActionDenied(tamperedMine)).toBe(true);
      if (isActionDenied(tamperedMine)) {
        expect(tamperedMine.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid actor ID -> succeeds
      const okMine = await runWithActiveActorSession(validActorScope, () =>
        getMyFinanceFigures('P-000001'),
      );
      expect(isActionDenied(okMine)).toBe(false);
      if (!isActionDenied(okMine)) {
        expect(okMine.myFeeEarnerFigures?.fee_earner_id).toBe('FE001');
      }

      // --- 3. getFirmFinance ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      await expect(
        runWithActiveActorSession(forgedActorScope, () =>
          getFirmFinance('P-000001'),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered actor ID -> ActionDenied FORBIDDEN
      const tamperedFirm = await runWithActiveActorSession(validActorScope, () =>
        getFirmFinance('P-TENANT-B-999'),
      );
      expect(isActionDenied(tamperedFirm)).toBe(true);
      if (isActionDenied(tamperedFirm)) {
        expect(tamperedFirm.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid actor ID -> succeeds
      const okFirm = await runWithActiveActorSession(validActorScope, () =>
        getFirmFinance('P-000001'),
      );
      expect(isActionDenied(okFirm)).toBe(false);
      if (!isActionDenied(okFirm)) {
        expect(okFirm.allFeeEarnerPerformance.length).toBeGreaterThan(0);
      }

      // --- 4. getMatterPmsViewBundle ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      await expect(
        runWithActiveActorSession(forgedActorScope, () =>
          getMatterPmsViewBundle('M-000008', 'P-000001'),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered matter ID -> ActionDenied FORBIDDEN
      const tamperedMatterView = await runWithActiveActorSession(validActorScope, () =>
        getMatterPmsViewBundle('M-TENANT-B-999', 'P-000001'),
      );
      expect(isActionDenied(tamperedMatterView)).toBe(true);
      if (isActionDenied(tamperedMatterView)) {
        expect(tamperedMatterView.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid linked matter ID -> succeeds
      const okMatterView = await runWithActiveActorSession(validActorScope, () =>
        getMatterPmsViewBundle('M-000008', 'P-000001'),
      );
      expect(isActionDenied(okMatterView)).toBe(false);
      if (!isActionDenied(okMatterView)) {
        expect(okMatterView.matterBundle).not.toBeNull();
      }

      // --- 5. getClientPmsViewBundle ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      await expect(
        runWithActiveActorSession(forgedActorScope, () =>
          getClientPmsViewBundle('organisation', 'O-000001', 'P-000001'),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered client record ID -> ActionDenied FORBIDDEN
      const tamperedClientView = await runWithActiveActorSession(validActorScope, () =>
        getClientPmsViewBundle('organisation', 'O-TENANT-B-999', 'P-000001'),
      );
      expect(isActionDenied(tamperedClientView)).toBe(true);
      if (isActionDenied(tamperedClientView)) {
        expect(tamperedClientView.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid client ID -> succeeds
      const okClientView = await runWithActiveActorSession(validActorScope, () =>
        getClientPmsViewBundle('organisation', 'O-000001', 'P-000001'),
      );
      expect(isActionDenied(okClientView)).toBe(false);
      if (!isActionDenied(okClientView)) {
        expect(okClientView.clientBundle).not.toBeNull();
      }

      // --- 6. requestMatterBillAction ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      setTestEntraSessionOverride(forgedTenantBSession);
      await expect(
        requestMatterBillAction('HAR001-0003'),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered matter code -> ActionDenied FORBIDDEN
      setTestEntraSessionOverride(validTenantASession);
      const tamperedBill = await requestMatterBillAction('TENANTB-9999');
      expect(isActionDenied(tamperedBill)).toBe(true);
      if (isActionDenied(tamperedBill)) {
        expect(tamperedBill.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid matter code -> succeeds
      const okBill = await requestMatterBillAction('HAR001-0003');
      expect(isActionDenied(okBill)).toBe(false);
      if (!isActionDenied(okBill)) {
        expect(okBill.ok).toBe(true);
      }

      // --- 7. flagMatterWriteOffAction ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      setTestEntraSessionOverride(forgedTenantBSession);
      await expect(
        flagMatterWriteOffAction('HAR001-0003', 350),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered matter code -> ActionDenied FORBIDDEN
      setTestEntraSessionOverride(validTenantASession);
      const tamperedWriteOff = await flagMatterWriteOffAction('TENANTB-9999', 350);
      expect(isActionDenied(tamperedWriteOff)).toBe(true);
      if (isActionDenied(tamperedWriteOff)) {
        expect(tamperedWriteOff.code).toBe('FORBIDDEN');
      }
      // (c) Positive control: valid Tenant A session + valid matter code -> succeeds
      const okWriteOff = await flagMatterWriteOffAction('HAR001-0003', 350);
      expect(isActionDenied(okWriteOff)).toBe(false);
      if (!isActionDenied(okWriteOff)) {
        expect(okWriteOff.ok).toBe(true);
      }

      // --- 8. recordInvoiceCreditControlActionAction ---
      // (a) Forged tenant claim -> TENANCY_FORGERY_DETECTED
      setTestEntraSessionOverride(forgedTenantBSession);
      await expect(
        recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0040',
          matterCode: 'HAR001-0003',
          clientCode: 'HAR001',
          actionType: 'log_call',
        }),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      // (b) Tampered matter code, mismatched clientCode, or cross-matter invoiceNumber -> ActionDenied FORBIDDEN
      setTestEntraSessionOverride(validTenantASession);
      const s010Ctx = testTenantCtx('P-000001');
      const notesCountBefore = (await getPartyRepository().listAllNotes(s010Ctx))
        .length;
      const tasksCountBefore = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(s010Ctx)
      ).length;
      const tamperedCc = await recordInvoiceCreditControlActionAction({
        invoiceNumber: 'INV-TENANT-B-999',
        matterCode: 'TENANTB-9999',
        clientCode: 'TENANTB',
        actionType: 'log_call',
      });
      expect(isActionDenied(tamperedCc)).toBe(true);
      if (isActionDenied(tamperedCc)) {
        expect(tamperedCc.code).toBe('FORBIDDEN');
      }
      const mismatchedClientCc = await recordInvoiceCreditControlActionAction({
        invoiceNumber: 'PV/2026/0040',
        matterCode: 'HAR001-0003',
        clientCode: 'SEV001',
        actionType: 'log_call',
      });
      expect(isActionDenied(mismatchedClientCc)).toBe(true);
      if (isActionDenied(mismatchedClientCc)) {
        expect(mismatchedClientCc.code).toBe('FORBIDDEN');
        expect(mismatchedClientCc.message).toMatch(/Client code does not match/i);
      }
      const crossMatterInvoiceCc = await recordInvoiceCreditControlActionAction({
        invoiceNumber: 'PV/2026/0021',
        matterCode: 'HAR001-0003',
        clientCode: 'HAR001',
        actionType: 'log_call',
      });
      expect(isActionDenied(crossMatterInvoiceCc)).toBe(true);
      if (isActionDenied(crossMatterInvoiceCc)) {
        expect(crossMatterInvoiceCc.code).toBe('FORBIDDEN');
        expect(crossMatterInvoiceCc.message).toMatch(
          /Invoice does not belong to the specified matter/i,
        );
      }
      expect((await getPartyRepository().listAllNotes(s010Ctx)).length).toBe(
        notesCountBefore,
      );
      expect(
        (await getTaskWorkflowRepository().listAllTasksUnfiltered(s010Ctx))
          .length,
      ).toBe(tasksCountBefore);
      // (c) Positive control: valid Tenant A session + valid matter code -> succeeds
      const okCc = await recordInvoiceCreditControlActionAction({
        invoiceNumber: 'PV/2026/0040',
        matterCode: 'HAR001-0003',
        clientCode: 'HAR001',
        actionType: 'log_call',
      });
      expect(isActionDenied(okCc)).toBe(false);
      if (!isActionDenied(okCc)) {
        expect(okCc.ok).toBe(true);
      }
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });
  it('S0-30 (B13): rejects forged tenant claims on savePersonAction and Entra JWT sign-in verification, and rejects tampered person IDs on savePersonAction, savePersonRecord, and updatePersonPermissionOverrides, with positive Tenant A controls', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const targetEmployeeA = store.people.find((p) => p.id === 'P-000002')!;
      delete targetEmployeeA.entraObjectId;
      await getPartyRepository().putPerson(testTenantCtx('P-000004'), targetEmployeeA);
      const originalEmailsJson = JSON.stringify(targetEmployeeA.emails);
      const tamperedPersonId = 'P-TENANT-B-EMP-99';
      const tamperedEnquiryId = 'ENQ-TENANT-B-99';

      // Set up RSA key pair and JWKS fetch stub for real Entra JWT verification (verifyEntraJwtSignatureAndClaims)
      const tenantAEntraTid = '11111111-2222-3333-4444-000000000000';
      const tenantBEntraTid = '99999999-8888-7777-6666-555555555555';
      const clientId = '00000000-0000-4000-8000-000000000111';
      const kid = 's0-30-isolation-kid';
      const nonce = 's0-30-nonce-123';
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const publicJwk = {
        ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
        kid,
        use: 'sig',
        alg: 'RS256',
      };
      clearJwksCache();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ keys: [publicJwk] }),
        }),
      );
      const signJwt = (payload: Record<string, unknown>): string => {
        const rawHeader = Buffer.from(
          JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }),
          'utf8',
        ).toString('base64url');
        const rawPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
          'base64url',
        );
        const signingInput = `${rawHeader}.${rawPayload}`;
        const sig = crypto
          .sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey)
          .toString('base64url');
        return `${signingInput}.${sig}`;
      };
      const nowSec = Math.floor(Date.now() / 1000);

      // 1. Forged tenant claim: session whose tenantId ('pembroke-vaughan') does not match active tenant ('not-a-law-firm')
      const forgedTenantBSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000004',
          tenantId: 'pembroke-vaughan',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: tenantBEntraTid,
          sub: 'P-000004',
          email: 'admin@pembroke.example',
          displayName: 'Admin',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(forgedTenantBSession);

      await expect(
        savePersonAction(
          {
            firstName: targetEmployeeA.firstName,
            surname: targetEmployeeA.surname,
            emails: [
              {
                id: 'em-forged',
                address: 'forged@notalawfirm.example',
                typeId: 'email_type.work',
                isPrimary: true,
                active: true,
              },
            ],
          },
          { id: targetEmployeeA.id },
        ),
      ).rejects.toThrow(
        'TENANCY_FORGERY_DETECTED: Request attempted to override authenticated session tenantId.',
      );

      // Forged Entra token whose tid belongs to Tenant B is rejected by verifyEntraJwtSignatureAndClaims
      const forgedTidToken = signJwt({
        aud: clientId,
        tid: tenantBEntraTid,
        iss: `https://login.microsoftonline.com/${tenantBEntraTid}/v2.0`,
        sub: 'sub-forged-b',
        oid: '22222222-0000-4000-8000-000000000002',
        nonce,
        iat: nowSec - 10,
        nbf: nowSec - 10,
        exp: nowSec + 3600,
        preferred_username: targetEmployeeA.emails[0]!.address,
        roles: [],
        amr: ['pwd', 'mfa'],
      });
      await expect(
        verifyEntraJwtSignatureAndClaims({
          idToken: forgedTidToken,
          tenantId: tenantAEntraTid,
          clientId,
          expectedNonce: nonce,
        }),
      ).rejects.toThrow(
        'Microsoft Entra ID token tenant (tid) is missing or does not match ENTRA_TENANT_ID.',
      );

      // Reload from PostgreSQL to confirm nothing was written under forged tenant claims
      const reloadedEmployeeA = (await getPartyRepository().getPersonById(
        testTenantCtx('P-000004'),
        targetEmployeeA.id,
      ))!;
      expect(reloadedEmployeeA.emails).toEqual(JSON.parse(originalEmailsJson));
      expect(reloadedEmployeeA.entraObjectId).toBeUndefined();

      // 2. Tampered person ID (an ID not in active Tenant A, including a tampered ENQ- ID) is refused on both person save and identity binding
      const validTenantASession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: tenantAEntraTid,
          sub: 'P-000004',
          email: 'catrin.williams@notalawfirm.example',
          displayName: 'Catrin Williams',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(validTenantASession);

      const tamperedActionRes = await savePersonAction(
        {
          firstName: 'Tampered',
          surname: 'TenantBPerson',
          emails: [
            {
              id: 'em-tampered',
              address: 'tampered@notalawfirm.example',
              typeId: 'email_type.work',
              isPrimary: true,
              active: true,
            },
          ],
        },
        { id: tamperedPersonId },
      );
      expect(isActionDenied(tamperedActionRes)).toBe(true);
      if (isActionDenied(tamperedActionRes)) {
        expect(tamperedActionRes.code).toBe('FORBIDDEN');
        expect(tamperedActionRes.message).toBe('Person record not found.');
      }

      const tamperedServiceRes = await savePersonRecord(
        {
          firstName: 'Tampered',
          surname: 'TenantBPerson',
          emails: [
            {
              id: 'em-tampered-svc',
              address: 'tampered.svc@notalawfirm.example',
              typeId: 'email_type.work',
              isPrimary: true,
              active: true,
            },
          ],
        },
        { id: tamperedPersonId, byId: 'P-000004', mfaVerified: true },
      );
      expect(isActionDenied(tamperedServiceRes)).toBe(true);
      expect(tamperedServiceRes.code).toBe('FORBIDDEN');
      expect(tamperedServiceRes.message).toBe('Person record not found.');

      const peopleCountBeforeTamperedEnq = (
        await getPartyRepository().listAllPeople(testTenantCtx('P-000004'))
      ).length;
      const tamperedEnqServiceRes = await savePersonRecord(
        {
          firstName: 'Tampered',
          surname: 'EnquiryCaller',
        },
        { id: tamperedEnquiryId, byId: 'P-000004', mfaVerified: true },
      );
      expect(isActionDenied(tamperedEnqServiceRes)).toBe(true);
      expect(tamperedEnqServiceRes.code).toBe('FORBIDDEN');
      expect(tamperedEnqServiceRes.message).toBe('Person record not found.');
      expect(
        (await getPartyRepository().listAllPeople(testTenantCtx('P-000004')))
          .length,
      ).toBe(peopleCountBeforeTamperedEnq);

      const tamperedBindRes = await updatePersonPermissionOverrides(
        tamperedPersonId,
        {
          grant: [],
          revoke: [],
          entraObjectId: '99999999-0000-4000-8000-000000000099',
        },
        'P-000004',
        { mfaVerified: true },
      );
      expect(tamperedBindRes.ok).toBe(false);
      expect(tamperedBindRes.error).toBe('Target employee not found.');

      expect(
        (await getPartyRepository().listAllPeople(testTenantCtx('P-000004'))).some(
          (p) => p.id === tamperedPersonId,
        ),
      ).toBe(false);

      // 3. Positive controls: valid Tenant A session updates Tenant A employee email and valid Tenant A JWT binds unbound non-privileged employee on sign-in
      const validEmailUpdate = await savePersonAction(
        {
          firstName: targetEmployeeA.firstName,
          surname: targetEmployeeA.surname,
          emails: [
            {
              id: targetEmployeeA.emails[0]!.id,
              address: 'dafydd.verified@notalawfirm.example',
              typeId: 'email_type.work',
              isPrimary: true,
              active: true,
            },
          ],
        },
        { id: targetEmployeeA.id },
      );
      expect(isActionDenied(validEmailUpdate)).toBe(false);
      expect(
        (
          await getPartyRepository().getPersonById(
            testTenantCtx('P-000004'),
            targetEmployeeA.id,
          )
        )?.emails[0]?.address,
      ).toBe('dafydd.verified@notalawfirm.example');

      const validTenantAToken = signJwt({
        aud: clientId,
        tid: tenantAEntraTid,
        iss: `https://login.microsoftonline.com/${tenantAEntraTid}/v2.0`,
        sub: 'sub-dafydd-valid',
        oid: '33333333-0000-4000-8000-000000000002',
        nonce,
        iat: nowSec - 10,
        nbf: nowSec - 10,
        exp: nowSec + 3600,
        name: 'Dafydd Evans',
        preferred_username: 'dafydd.verified@notalawfirm.example',
        roles: [],
        amr: ['pwd', 'mfa'],
      });
      const verifiedTenantAClaims = await verifyEntraJwtSignatureAndClaims({
        idToken: validTenantAToken,
        tenantId: tenantAEntraTid,
        clientId,
        expectedNonce: nonce,
      });
      const validSignInBind = await resolveOrProvisionEntraEmployee(verifiedTenantAClaims);
      expect(validSignInBind.person.id).toBe(targetEmployeeA.id);
      expect(validSignInBind.person.entraObjectId).toBe(
        '33333333-0000-4000-8000-000000000002',
      );
      expect(
        (
          await getPartyRepository().getPersonById(
            testTenantCtx('P-000004'),
            targetEmployeeA.id,
          )
        )?.entraObjectId,
      ).toBe('33333333-0000-4000-8000-000000000002');
    } finally {
      clearJwksCache();
      vi.unstubAllGlobals();
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S0-13b: isolates concurrent two-tenant telemetry events, rejects forged tenant claims with TENANCY_FORGERY_DETECTED, and scrubs PII', async () => {
    const recorder = new PlatformTelemetryRecorder();

    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: tenantAToken,
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-tel-forged-001',
        untrustedRequestTenantOverride: 'fictional-chambers-uk',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-tel-iso-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: tenantBToken,
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-tel-iso-b',
    });

    await Promise.all([
      Promise.resolve().then(() =>
        emitTenantTelemetryEvent({
          eventName: 'matter.opened',
          tenantId: ctxA.tenantId,
          correlationId: ctxA.correlationId,
          properties: {
            matterId: 'M-A-001',
            email: ctxA.actorEmail,
            matterTitle: 'Confidential Alpha Acquisition',
          },
          recorder,
        }),
      ),
      Promise.resolve().then(() =>
        emitTenantTelemetryException({
          eventName: 'matter.open_failed',
          tenantId: ctxB.tenantId,
          correlationId: ctxB.correlationId,
          error: new Error(
            'Validation failed for partner@fictionalchambers.co.uk',
          ),
          properties: {
            matterId: 'M-B-999',
            name: ctxB.actorName,
          },
          recorder,
        }),
      ),
    ]);

    const entriesA = recorder.getRecentEntries({ tenantId: ctxA.tenantId });
    expect(entriesA).toHaveLength(1);
    expect(entriesA[0]).toMatchObject({
      eventName: 'matter.opened',
      tenantId: 'not-a-law-firm',
      correlationId: 'corr-tel-iso-a',
      properties: {
        matterId: 'M-A-001',
      },
    });
    expect(JSON.stringify(entriesA)).not.toContain('notalawfirm.example');
    expect(JSON.stringify(entriesA)).not.toContain(
      'Confidential Alpha Acquisition',
    );
    expect(JSON.stringify(entriesA)).not.toContain('M-B-999');

    const entriesB = recorder.getRecentEntries({ tenantId: ctxB.tenantId });
    expect(entriesB).toHaveLength(1);
    expect(entriesB[0]?.tenantId).toBe('fictional-chambers-uk');
    expect(entriesB[0]?.correlationId).toBe('corr-tel-iso-b');
    expect(entriesB[0]?.errorName).toBe('Error');
    expect('errorMessage' in (entriesB[0] ?? {})).toBe(false);
    expect(JSON.stringify(entriesB)).not.toContain('Validation failed');
    expect(JSON.stringify(entriesB)).not.toContain('fictionalchambers.co.uk');
    expect(JSON.stringify(entriesB)).not.toContain('Bernard Sterling');
  });

  it('restricts derived Key Vault names to the context environment, so a test context cannot resolve a live vault reference (S0-13b, R425)', () => {
    const ctxTest = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-kv-env-r425',
    });
    expect(ctxTest.configuredKeyVault).toBeUndefined();

    let caught: unknown;
    try {
      assertTenantOwnsKeyVaultSecretRef(
        ctxTest,
        `kv://kv-${ctxTest.tenantId}-live/sp-provisioning-cert`,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe(
      'TENANCY_CROSS_TENANT_VAULT_ACCESS_DENIED',
    );
    expect((caught as Error).message).toBe(
      `TENANCY_CROSS_TENANT_VAULT_ACCESS_DENIED: Tenant "${ctxTest.tenantId}" is not permitted to access Key Vault "kv-${ctxTest.tenantId}-live".`,
    );

    // Positive tenant-A control: the same tenant's vault for its own environment resolves
    expect(
      assertTenantOwnsKeyVaultSecretRef(
        ctxTest,
        `kv://kv-${ctxTest.tenantId}-test/sp-provisioning-cert`,
      ),
    ).toEqual({
      vaultName: `kv-${ctxTest.tenantId}-test`,
      secretName: 'sp-provisioning-cert',
    });
  });

  it('enforces two-tenant Key Vault secret-reference isolation in DocumentStoreTokenService including 24-character truncated vault names (S0-13b, ADR 0024 AG3, R411, R413)', async () => {
    // Forged tenant claim is rejected before any Key Vault reference is inspected
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: tenantAToken,
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-kv-forged',
        untrustedRequestTenantOverride: 'fictional-chambers-uk',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    // Tenant A ('not-a-law-firm') configured with deployment output kv-notalawfirm-test
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-kv-iso-a',
      configuredKeyVault: {
        vaultName: 'kv-notalawfirm-test',
        vaultUri: 'https://kv-notalawfirm-test.vault.azure.net/',
      },
    });

    // Tenant B ('fictional-chambers-uk', >24 chars with kv-...-test) configured with 24-char Bicep output kv-fictionalchambersuk-t
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: tenantBToken,
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-kv-iso-b',
      configuredKeyVault: {
        vaultName: 'kv-fictionalchambersuk-t',
        vaultUri: 'https://kv-fictionalchambersuk-t.vault.azure.net/',
      },
    });

    const tokenService = new DocumentStoreTokenService({
      cache: new TenantScopedEncryptedTokenCache(),
    });

    const userAccessA = {
      kind: 'user' as const,
      tenantContext: ctxA,
      actorUserId: ctxA.actorId,
      entraObjectId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      userUpn: ctxA.actorEmail,
      userAssertionToken: 'verified-assertion-a',
    };
    const provAccessA = {
      kind: 'provisioning' as const,
      tenantContext: ctxA,
      triggeredByUserId: ctxA.actorId,
      triggerEvent: 'matter.opened',
    };
    const provAccessB = {
      kind: 'provisioning' as const,
      tenantContext: ctxB,
      triggeredByUserId: ctxB.actorId,
      triggerEvent: 'matter.opened',
    };

    // Attack 1: Tenant A delegated OBO call with tampered certificateKeyVaultSecretRef pointing at Tenant B's 24-char vault
    await expect(
      tokenService.acquireDelegatedUserToken({
        accessContext: userAccessA,
        storeId: 'store-alpha',
        authConfig: {
          entraTenantId: '11111111-1111-1111-1111-111111111111',
          credentialMode: 'client_certificate',
          clientId: 'aaaaaaaa-1111-1111-1111-111111111111',
          certificateKeyVaultSecretRef: 'kv://kv-fictionalchambersuk-t/sp-cert',
          delegatedPermissionScope: 'Sites.Selected',
        },
      }),
    ).rejects.toMatchObject({
      code: 'TENANCY_CROSS_TENANT_VAULT_ACCESS_DENIED',
    });

    // Attack 2: Tenant A provisioning call pointing at Tenant B's https://<vault>.vault.azure.net URI
    await expect(
      tokenService.acquireProvisioningToken({
        accessContext: provAccessA,
        storeId: 'store-alpha',
        authConfig: {
          entraTenantId: '11111111-1111-1111-1111-111111111111',
          credentialMode: 'client_certificate',
          clientId: 'aaaaaaaa-1111-1111-1111-111111111111',
          certificateKeyVaultSecretRef:
            'https://kv-fictionalchambersuk-t.vault.azure.net/secrets/sp-cert',
          delegatedPermissionScope: 'Sites.Selected',
        },
      }),
    ).rejects.toMatchObject({
      code: 'TENANCY_CROSS_TENANT_VAULT_ACCESS_DENIED',
    });

    // Positive controls: Tenant A with its own vault and Tenant B with its 24-char truncated output vault both succeed
    const tokenA = await tokenService.acquireProvisioningToken({
      accessContext: provAccessA,
      storeId: 'store-alpha',
      authConfig: {
        entraTenantId: '11111111-1111-1111-1111-111111111111',
        credentialMode: 'client_certificate',
        clientId: 'aaaaaaaa-1111-1111-1111-111111111111',
        certificateKeyVaultSecretRef: 'kv://kv-notalawfirm-test/sp-cert',
        delegatedPermissionScope: 'Sites.Selected',
      },
    });
    expect(typeof tokenA).toBe('string');
    expect(tokenA.length).toBeGreaterThan(10);

    const tokenB = await tokenService.acquireProvisioningToken({
      accessContext: provAccessB,
      storeId: 'store-beta',
      authConfig: {
        entraTenantId: '22222222-2222-2222-2222-222222222222',
        credentialMode: 'client_certificate',
        clientId: 'bbbbbbbb-2222-2222-2222-222222222222',
        certificateKeyVaultSecretRef: 'kv://kv-fictionalchambersuk-t/sp-cert',
        delegatedPermissionScope: 'Sites.Selected',
      },
    });
    expect(typeof tokenB).toBe('string');
    expect(tokenB).not.toBe(tokenA);
  });

  it('enforces two-tenant scheduled job isolation (tenant-alpha and tenant-bravo through PgBouncer) and rejects unregistered or disabled tenants (S0-19, ADR 0030, Rule 4 & Rule 9)', async () => {
    const host = process.env.PLATFORM_POSTGRES_HOST?.trim() || '127.0.0.1';
    const makeEntry = (tenantId: string, slug: string, enabled = true) => ({
      tenantId,
      slug,
      environment: 'test' as const,
      postgresHost: host,
      postgresDatabaseName: `pg_tenant_${slug}_test`,
      postgresRoleName: `role_tenant_${slug}_test`,
      keyVaultUri: `https://kv-${slug.replace(/_/g, '')}-test.vault.azure.net/`,
      packageDir: 'client-not-a-law-firm',
      timeZone: 'Europe/London',
      enabled,
    });

    const registry = {
      schemaVersion: '1.0.0' as const,
      environment: 'test' as const,
      hostingMode: 'multi_tenant' as const,
      tenants: [
        makeEntry('tenant-alpha', 'tenant_alpha', true),
        makeEntry('tenant-bravo', 'tenant_bravo', true),
        makeEntry('tenant-disabled-test', 'tenant_disabled_test', false),
      ],
    };

    // Attack 1: Unregistered tenant or empty tenant ID is refused by guardedJob with TENANCY_UNREGISTERED_JOB_TENANT
    await expect(
      guardedJob('key-date-reminders', '', async () => 'should-not-run', {
        registry,
      }),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNREGISTERED_JOB_TENANT',
    });

    await expect(
      guardedJob(
        'key-date-reminders',
        'unregistered-evil-tenant',
        async () => 'should-not-run',
        { registry },
      ),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNREGISTERED_JOB_TENANT',
    });

    // Attack 2: Disabled tenant in registry is refused by guardedJob
    await expect(
      guardedJob(
        'key-date-reminders',
        'tenant-disabled-test',
        async () => 'should-not-run',
        { registry },
      ),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNREGISTERED_JOB_TENANT',
    });

    // Build tenant contexts for tenant-alpha and tenant-bravo
    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        tenantId: 'tenant-alpha',
        email: 'admin@alpha.example',
        name: 'Alpha Admin',
        roles: ['admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-iso-job-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        tenantId: 'tenant-bravo',
        email: 'admin@bravo.example',
        name: 'Bravo Admin',
        roles: ['admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-iso-job-bravo',
    });

    const jobRunRepo = getJobRunRepository();
    const docRepo = getDocumentRepository();
    await jobRunRepo.clearTenantJobRuns(ctxAlpha);
    await jobRunRepo.clearTenantJobRuns(ctxBravo);

    // Seed an expired usage event in tenant-alpha and a fresh usage event in tenant-bravo
    const sweepNowIso = '2026-06-15T02:05:00.000Z';
    await docRepo.putUsageEvent(ctxAlpha, {
      id: 'UE-ISO-ALPHA-OLD',
      tenantId: 'tenant-alpha',
      templateId: 'TPL-ALPHA-1',
      templateVersionId: 'TPLV-ALPHA-1',
      versionNumber: 1,
      eventType: 'generated',
      occurredAt: '2020-01-10T10:00:00.000Z',
      actorUserId: 'P-000001',
      actorRoleKey: 'partner',
      sourceEntityType: 'matter',
      outputFormat: 'docx',
      missingFieldKeys: [],
      durationMs: 12,
      correlationId: 'corr-ue-alpha-old',
    });
    await docRepo.putUsageEvent(ctxBravo, {
      id: 'UE-ISO-BRAVO-RECENT',
      tenantId: 'tenant-bravo',
      templateId: 'TPL-BRAVO-1',
      templateVersionId: 'TPLV-BRAVO-1',
      versionNumber: 1,
      eventType: 'generated',
      occurredAt: '2026-06-14T10:00:00.000Z',
      actorUserId: 'P-000001',
      actorRoleKey: 'partner',
      sourceEntityType: 'matter',
      outputFormat: 'docx',
      missingFieldKeys: [],
      durationMs: 15,
      correlationId: 'corr-ue-bravo-recent',
    });

    const rawBaseConfigForPurge = getActiveTenantRawBaseConfig();
    const tenantConfigAlphaForPurge = loadAndValidateTenantConfig(
      rawBaseConfigForPurge,
      { tenantId: 'tenant-alpha', environment: 'test' },
      'test',
      'multi_tenant',
    );
    const tenantConfigBravoForPurge = loadAndValidateTenantConfig(
      rawBaseConfigForPurge,
      { tenantId: 'tenant-bravo', environment: 'test' },
      'test',
      'multi_tenant',
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(sweepNowIso));
    let purgeSummary;
    try {
      purgeSummary = await runScheduledUsageRetentionPurgeJobSweep({
        registry,
        tenantConfigOverrideByTenantId: {
          'tenant-alpha': tenantConfigAlphaForPurge,
          'tenant-bravo': tenantConfigBravoForPurge,
        },
      });
    } finally {
      vi.useRealTimers();
    }
    expect(purgeSummary.exitCode).toBe(0);
    expect(purgeSummary.succeededTenants).toEqual(['tenant-alpha', 'tenant-bravo']);

    const alphaRuns = await jobRunRepo.listJobRuns(ctxAlpha, {
      jobKey: 'usage-retention-purge',
    });
    const bravoRuns = await jobRunRepo.listJobRuns(ctxBravo, {
      jobKey: 'usage-retention-purge',
    });
    expect(alphaRuns).toHaveLength(1);
    expect(alphaRuns[0]!.tenantId).toBe('tenant-alpha');
    expect(alphaRuns[0]!.triggeredById).toBe('system:usage-retention-purge');
    expect(alphaRuns[0]!.summary.purgedEventsCount).toBeGreaterThanOrEqual(1);

    expect(bravoRuns).toHaveLength(1);
    expect(bravoRuns[0]!.tenantId).toBe('tenant-bravo');
    expect(bravoRuns[0]!.triggeredById).toBe('system:usage-retention-purge');
    expect(bravoRuns[0]!.summary.purgedEventsCount).toBe(0);
    expect(alphaRuns[0]!.correlationId).not.toBe(bravoRuns[0]!.correlationId);

    // Tenant Bravo's recent usage event remains untouched in Tenant Bravo's database, and Tenant Alpha cannot see Bravo's job_runs
    const bravoEventsAfter = await docRepo.listUsageEvents(ctxBravo);
    expect(bravoEventsAfter.some((e) => e.id === 'UE-ISO-BRAVO-RECENT')).toBe(true);
    expect(alphaRuns.some((r) => r.id === bravoRuns[0]!.id)).toBe(false);
  });

  it('S0-19b: enforces two-tenant PgBouncer isolation for enquiry-retention-anonymise (retentionMonths: 6 in tenant-alpha vs retentionMonths: 24 in tenant-bravo, tampered specificEnquiryId, and unregistered/forged tenant claims)', async () => {
    const host = process.env.PLATFORM_POSTGRES_HOST?.trim() || '127.0.0.1';
    const makeEntry = (tenantId: string, slug: string, enabled = true) => ({
      tenantId,
      slug,
      environment: 'test' as const,
      postgresHost: host,
      postgresDatabaseName: `pg_tenant_${slug}_test`,
      postgresRoleName: `role_tenant_${slug}_test`,
      keyVaultUri: `https://kv-${slug.replace(/_/g, '')}-test.vault.azure.net/`,
      packageDir: 'client-not-a-law-firm',
      timeZone: 'Europe/London',
      enabled,
    });

    const registry = {
      schemaVersion: '1.0.0' as const,
      environment: 'test' as const,
      hostingMode: 'multi_tenant' as const,
      tenants: [
        makeEntry('tenant-alpha', 'tenant_alpha', true),
        makeEntry('tenant-bravo', 'tenant_bravo', true),
        makeEntry('tenant-disabled-test', 'tenant_disabled_test', false),
      ],
    };

    // Attack 1: Unregistered or disabled tenant in guardedJob('enquiry-retention-anonymise', ...) is rejected with TENANCY_UNREGISTERED_JOB_TENANT
    await expect(
      guardedJob(
        'enquiry-retention-anonymise',
        'unregistered-evil-tenant',
        async () => 'should-not-run',
        { registry },
      ),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNREGISTERED_JOB_TENANT',
    });

    await expect(
      guardedJob(
        'enquiry-retention-anonymise',
        'tenant-disabled-test',
        async () => 'should-not-run',
        { registry },
      ),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNREGISTERED_JOB_TENANT',
    });

    // Attack 2: Forged OIDC claim with untrusted request tenant override is rejected
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: 'P-000001',
          tenantId: 'tenant-alpha',
          email: 'admin@alpha.example',
          name: 'Alpha Admin',
          roles: ['admin'],
          mfaVerified: true,
        },
        untrustedRequestTenantOverride: 'tenant-bravo',
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-forged-enq-anon',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        tenantId: 'tenant-alpha',
        email: 'admin@alpha.example',
        name: 'Alpha Admin',
        roles: ['admin', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-iso-enq-anon-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        tenantId: 'tenant-bravo',
        email: 'admin@bravo.example',
        name: 'Bravo Admin',
        roles: ['admin', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-iso-enq-anon-bravo',
    });

    const jobRunRepo = getJobRunRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const catalogueRepo = getCatalogueRepository();
    const auditRepo = getAuditRepository();
    const partyRepo = getPartyRepository();

    await jobRunRepo.clearTenantJobRuns(ctxAlpha);
    await jobRunRepo.clearTenantJobRuns(ctxBravo);

    // Ensure actor P-000001 exists in both tenant databases with risk_compliance & admin roles
    for (const [ctx, domain] of [
      [ctxAlpha, 'alpha.example'],
      [ctxBravo, 'bravo.example'],
    ] as const) {
      const existingActor = await partyRepo.getPersonById(ctx, 'P-000001');
      if (!existingActor) {
        await partyRepo.putPerson(ctx, {
          id: 'P-000001',
          recordType: 'person',
          recordOwnerId: 'P-000001',
          recordStatusId: 'person_record_status.active',
          createdById: 'P-000001',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2025-01-01T00:00:00.000Z',
          sourceId: 'data_source.manual_entry',
          lastVerifiedAt: '2025-01-01',
          tags: [],
          duplicateStatusId: 'duplicate_status.none',
          notDuplicateOf: [],
          possibleMatchIds: [],
          mergedIntoId: null,
          lastInteractionAt: null,
          customFields: {},
          titleId: null,
          firstName: 'Tenant',
          middleNames: '',
          surname: 'Admin',
          preferredName: '',
          otherNames: [],
          jobTitle: 'Managing Partner',
          emails: [
            {
              id: 'em-admin',
              typeId: null,
              address: `admin@${domain}`,
              isPrimary: true,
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
          firstKnownAt: null,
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
          employeeRoleId: 'employee_role.managing_partner',
          departmentId: null,
          roles: ['admin', 'managing_partner', 'risk_compliance'],
        });
      }
    }

    // Configure Tenant Alpha with retentionMonths: 6 and Tenant Bravo with retentionMonths: 24
    await catalogueRepo.putEnquirySettingsConfig(
      ctxAlpha,
      {
        defaultSlaHoursByUrgency: {},
        routingTeamByPracticeArea: {},
        fallbackIntakeTeamId: null,
        retentionMonths: 6,
      },
      'P-000001',
    );
    await catalogueRepo.putEnquirySettingsConfig(
      ctxBravo,
      {
        defaultSlaHoursByUrgency: {},
        routingTeamByPracticeArea: {},
        fallbackIntakeTeamId: null,
        retentionMonths: 24,
      },
      'P-000001',
    );

    await intakeRepo.clearTenantData(ctxAlpha, {
      includeEnquiries: true,
      includeQuotes: false,
    });
    await intakeRepo.clearTenantData(ctxBravo, {
      includeEnquiries: true,
      includeQuotes: false,
    });

    // Seed a 12-month-old closed unconverted enquiry in each tenant (receivedAt = 2025-06-01, sweepNowIso = 2026-06-15)
    const sweepNowIso = '2026-06-15T02:15:00.000Z';
    const baseEnq = {
      receivedAt: '2025-06-01T10:00:00.000Z',
      takenById: 'P-000001',
      channelId: 'enquiry_channel.phone',
      callingOnBehalfOf: 'Invented Holdings',
      linkedOrganisationId: null,
      preferredContactMethodId: null,
      bestTimeToCall: '',
      address: null,
      practiceAreaId: 'work_type.commercial_property',
      workTypeSubcategoryId: null,
      summary: 'Commercial lease enquiry',
      otherPartiesNamed: '',
      urgencyId: 'enquiry_urgency.standard',
      keyDate: null,
      keyDateLabel: '',
      sourceId: 'origin.website',
      referrerPersonId: null,
      privacyNoticeGiven: true,
      linkedPersonId: null,
      assignedTeamId: null,
      assignedToId: 'P-000001',
      status: 'Declined' as const,
      firstContactDueAt: null,
      nextActionDate: null,
      closeReasonId: 'enquiry_close_reason.declined_capacity',
      referredToOrganisationId: null,
      convertedMatterId: null,
      contactLog: [],
      anonymisedAt: null,
      createdById: 'P-000001',
      createdAt: '2025-06-01T10:00:00.000Z',
      updatedById: 'P-000001',
      updatedAt: '2025-06-02T10:00:00.000Z',
    };

    const runSuffix = crypto.randomUUID().slice(0, 8);
    const alphaEnqId = `ENQ-ALPHA-12M-${runSuffix}`;
    const bravoEnqId = `ENQ-BRAVO-12M-${runSuffix}`;
    const bravo30mId = `ENQ-BRAVO-30M-${runSuffix}`;

    await intakeRepo.putEnquiry(ctxAlpha, {
      ...baseEnq,
      id: alphaEnqId,
      reference: alphaEnqId,
      firstName: 'AlphaProspect',
      lastName: 'TwelveMonths',
      email: 'alpha12m@invented.example',
      phone: '07700 900111',
      notes: 'Alpha 12m prospect notes',
    });
    await intakeRepo.putEnquiry(ctxBravo, {
      ...baseEnq,
      id: bravoEnqId,
      reference: bravoEnqId,
      firstName: 'BravoProspect',
      lastName: 'TwelveMonths',
      email: 'bravo12m@invented.example',
      phone: '07700 900222',
      notes: 'Bravo 12m prospect notes',
    });
    // Also seed a 30-month-old closed unconverted enquiry in Tenant Bravo to test tampered cross-tenant specificEnquiryId
    await intakeRepo.putEnquiry(ctxBravo, {
      ...baseEnq,
      id: bravo30mId,
      reference: bravo30mId,
      receivedAt: '2023-11-01T10:00:00.000Z',
      firstName: 'BravoExpiredProspect',
      lastName: 'ThirtyMonths',
      email: 'bravo30m@invented.example',
      phone: '07700 900333',
      notes: 'Bravo 30m prospect notes',
    });

    const rawBaseConfigForAnon = getActiveTenantRawBaseConfig();
    const tenantConfigAlphaForAnon = loadAndValidateTenantConfig(
      rawBaseConfigForAnon,
      { tenantId: 'tenant-alpha', environment: 'test' },
      'test',
      'multi_tenant',
    );
    const tenantConfigBravoForAnon = loadAndValidateTenantConfig(
      rawBaseConfigForAnon,
      { tenantId: 'tenant-bravo', environment: 'test' },
      'test',
      'multi_tenant',
    );

    // Attack 3: Tampered specificEnquiryId from Tenant Alpha targeting Tenant Bravo's expired enquiry touches 0 rows in Tenant Bravo
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T01:30:00.000Z'));
    let tamperedAlphaOutcome;
    try {
      tamperedAlphaOutcome = await runEnquiryRetentionAnonymisationForTenant(
        ctxAlpha,
        {
          triggerSource: 'manual',
          actorId: 'P-000001',
          specificEnquiryId: bravo30mId,
          tenantConfig: tenantConfigAlphaForAnon,
        },
      );
    } finally {
      vi.useRealTimers();
    }
    expect(tamperedAlphaOutcome.outcome).toBe('executed');
    if (tamperedAlphaOutcome.outcome === 'executed') {
      expect(tamperedAlphaOutcome.result.evaluatedCount).toBe(0);
      expect(tamperedAlphaOutcome.result.anonymisedCount).toBe(0);
      expect(tamperedAlphaOutcome.result.scope).toBe('single');
    }

    const bravo30mAfterTamper = await intakeRepo.getEnquiryById(
      ctxBravo,
      bravo30mId,
      { includeRestricted: true },
    );
    expect(bravo30mAfterTamper?.firstName).toBe('BravoExpiredProspect');
    expect(bravo30mAfterTamper?.anonymisedAt).toBeNull();

    // Remove the 30m enquiry before running the 12-month comparison sweep across Tenant Alpha (retentionMonths: 6) and Tenant Bravo (retentionMonths: 24)
    await intakeRepo.deleteEnquiryById(ctxBravo, bravo30mId);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(sweepNowIso));
    let sweepSummary;
    try {
      sweepSummary = await runScheduledEnquiryRetentionAnonymisationJobSweep({
        registry,
        tenantConfigOverrideByTenantId: {
          'tenant-alpha': tenantConfigAlphaForAnon,
          'tenant-bravo': tenantConfigBravoForAnon,
        },
      });
    } finally {
      vi.useRealTimers();
    }
    expect(sweepSummary.exitCode).toBe(0);
    expect(sweepSummary.succeededTenants).toEqual([
      'tenant-alpha',
      'tenant-bravo',
    ]);

    // Tenant Alpha (retentionMonths: 6): 12-month-old enquiry IS anonymised (1) and audited in pg_tenant_alpha_test
    const alphaEnqAfter = (await intakeRepo.getEnquiryById(
      ctxAlpha,
      alphaEnqId,
      { includeRestricted: true },
    ))!;
    expect(alphaEnqAfter.anonymisedAt).toBe(sweepNowIso);
    expect(alphaEnqAfter.firstName).toBe('Anonymised');
    expect(alphaEnqAfter.lastName).toBe('Enquirer');
    expect(alphaEnqAfter.email).toBe('');

    const alphaAudits = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'enquiry',
      alphaEnqId,
    );
    expect(
      alphaAudits.filter((a) => a.field === 'Privacy retention anonymisation'),
    ).toHaveLength(1);
    expect(alphaAudits[0]!.byId).toBe('system:enquiry-retention-anonymise');

    // Tenant Bravo (retentionMonths: 24): 12-month-old enquiry is INTACT (0 anonymised) in pg_tenant_bravo_test
    const bravoEnqAfter = (await intakeRepo.getEnquiryById(
      ctxBravo,
      bravoEnqId,
      { includeRestricted: true },
    ))!;
    expect(bravoEnqAfter.anonymisedAt).toBeNull();
    expect(bravoEnqAfter.firstName).toBe('BravoProspect');
    expect(bravoEnqAfter.lastName).toBe('TwelveMonths');
    expect(bravoEnqAfter.email).toBe('bravo12m@invented.example');

    const bravoAudits = await auditRepo.listAuditEntriesForRecord(
      ctxBravo,
      'enquiry',
      bravoEnqId,
    );
    expect(
      bravoAudits.filter((a) => a.field === 'Privacy retention anonymisation'),
    ).toHaveLength(0);

    // Verify job_runs rows are isolated per tenant database
    const alphaJobRuns = await jobRunRepo.listJobRuns(ctxAlpha, {
      jobKey: 'enquiry-retention-anonymise',
    });
    const bravoJobRuns = await jobRunRepo.listJobRuns(ctxBravo, {
      jobKey: 'enquiry-retention-anonymise',
    });
    const alphaScheduledRun = alphaJobRuns.find(
      (r) => r.triggerSource === 'scheduled',
    )!;
    const bravoScheduledRun = bravoJobRuns.find(
      (r) => r.triggerSource === 'scheduled',
    )!;
    expect(alphaScheduledRun.tenantId).toBe('tenant-alpha');
    expect(alphaScheduledRun.summary).toEqual({
      evaluatedCount: 1,
      anonymisedCount: 1,
      retentionMonths: 6,
      scope: 'bulk',
    });
    expect(bravoScheduledRun.tenantId).toBe('tenant-bravo');
    expect(bravoScheduledRun.summary).toEqual({
      evaluatedCount: 1,
      anonymisedCount: 0,
      retentionMonths: 24,
      scope: 'bulk',
    });
    expect(alphaScheduledRun.correlationId).not.toBe(
      bravoScheduledRun.correlationId,
    );
    expect(alphaJobRuns.some((r) => r.id === bravoScheduledRun.id)).toBe(false);
  });

});
