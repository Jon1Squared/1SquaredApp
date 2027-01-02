import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  getActiveTenantTransactionState,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantCorrespondenceRepository,
  TenantDocumentRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantPartyRepository,
  TenantPostgresPoolManager,
  TenantRegisterRepository,
  TenantSearchRepository,
  TenantTaskWorkflowRepository,
  type TenantContext,
  type TenantEnquiryRecord,
  type TenantMatterRecord,
  type TenantNotificationRecord,
  type TenantPersonRecord,
  type TenantQuoteRecord,
  type TenantSignOffRecord,
  type TenantTaskRecord,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getJobRunRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import {
  createSignedEntraSessionCookie,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import { runWithActiveActorSession } from '@/server/rbacRuntime';
import {
  addTaskCommentRecord,
  approveSignOff,
  discussSignOff,
  enqueueNotificationEmailIfImmediate,
  enqueueNotificationTeamsActivityIfEnabled,
  executeNotificationDigestsForTenant,
  getKeyDateRepository,
  listFirmAuditEntriesPage,
  prepareEnquiryConversion,
  resetAllDemoData,
  saveEnquiryRecord,
  saveMatterRecord,
  saveQuoteRecord,
  saveTaskRecord,
  saveTeamRecord,
} from '@/server/services';
import { getAppSnapshot } from '@/server/__tests__/testAppSnapshot';
import { isActionDenied } from '@/domain/actionResult';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { setAuditAdapterFailureHookForTesting } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import type { Matter, Task } from '@/domain/types';

function makeTenantCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = [
    'admin',
    'managing_partner',
    'partner',
    'risk_compliance',
    'fee_earner',
  ],
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      tenantId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      roles,
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s017a-${tenantId}-${actorId}`,
  });
}

function makeActorSession(
  personId: string,
  roles: string[] = [
    'admin',
    'managing_partner',
    'partner',
    'risk_compliance',
    'fee_earner',
  ],
  tenantId = 'not-a-law-firm',
) {
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const cookieVal = createSignedEntraSessionCookie({
    personId,
    tenantId,
    oid: `00000000-0000-4000-8000-${personId.replace(/\D/g, '').padStart(12, '0')}`,
    tid: '11111111-2222-3333-4444-000000000000',
    sub: personId,
    email: `${personId.toLowerCase()}@notalawfirm.example`,
    displayName: `Test Actor ${personId}`,
    entraRoles: roles,
    mappedRoles: roles,
    entraGroups: [],
    mfaVerified: true,
    amr: ['pwd', 'mfa'],
    authenticatedAt: nowIso,
    expiresAt,
  });
  const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
  return {
    personId,
    tenantId,
    tokenRoles: verifiedSession.mappedRoles,
    expiresAtMs: Date.parse(expiresAt),
    verifiedSession,
  };
}

function makeSampleEnquiry(
  id: string,
  overrides: Partial<TenantEnquiryRecord> = {},
): TenantEnquiryRecord {
  const nowIso = '2026-11-11T10:00:00.000Z';
  return {
    id,
    reference: id,
    receivedAt: nowIso,
    takenById: 'P-ALPHA-1',
    channelId: 'enquiry_channel.phone',
    firstName: 'Eleanor',
    lastName: 'Vance',
    callingOnBehalfOf: '',
    linkedOrganisationId: null,
    email: 'eleanor.vance@invented.example',
    phone: '020 7946 0101',
    preferredContactMethodId: 'contact_method.email',
    bestTimeToCall: 'Morning',
    address: {
      id: 'ADDR-1',
      typeId: null,
      line1: '10 Invented Way',
      line2: '',
      town: 'London',
      county: 'Greater London',
      postcode: 'EC1A 1BB',
      countryId: null,
    },
    practiceAreaId: 'practice_area.commercial_property',
    workTypeSubcategoryId: null,
    summary: 'Lease renewal enquiry for invented commercial unit',
    notes: 'Initial call notes',
    initialNotes: 'Initial call notes',
    otherPartiesNamed: '',
    urgencyId: 'urgency.normal',
    keyDate: null,
    keyDateLabel: '',
    keyDates: '2026-12-01',
    estimatedValueGbp: 4500,
    fundingBasisId: 'funding_basis.private',
    otherParties: [],
    conflictStatusId: 'conflict_status.not_checked',
    conflictNotes: '',
    sourceId: 'record_source.website',
    referrerPersonId: null,
    marketingCampaign: '',
    assignedTeamId: 'TM-000001',
    assignedToId: 'P-ALPHA-1',
    status: 'New',
    firstContactDueAt: '2026-11-12T10:00:00.000Z',
    firstContactMadeAt: null,
    nextActionDate: null,
    contactLog: [],
    closeReasonId: null,
    closeNote: '',
    closedAt: null,
    closedById: null,
    referredToOrganisationId: null,
    nonEngagementLetterTaskId: null,
    linkedPersonId: null,
    convertedMatterId: null,
    privacyNoticeGiven: true,
    retentionUntil: '2028-11-11',
    anonymisedAt: null,
    createdById: 'P-ALPHA-1',
    createdAt: nowIso,
    updatedById: 'P-ALPHA-1',
    updatedAt: nowIso,
    customFields: {},
    ...overrides,
  };
}

function makeSampleQuote(
  id: string,
  overrides: Partial<TenantQuoteRecord> = {},
): TenantQuoteRecord {
  const nowIso = '2026-11-11T10:00:00.000Z';
  return {
    id,
    reference: id,
    version: 1,
    status: 'Sent',
    clientType: 'prospect',
    linkedOrganisationId: null,
    linkedPersonId: null,
    prospectName: 'Eleanor Vance',
    prospectOrganisationName: 'Vance Holdings Ltd',
    prospectEmail: 'eleanor.vance@invented.example',
    prospectPhone: '020 7946 0101',
    linkedEnquiryId: null,
    convertedMatterId: null,
    practiceAreaId: 'practice_area.commercial_property',
    workTypeSubcategoryId: null,
    scope: 'Commercial lease review and report on title',
    assumptions: 'Standard institutional lease',
    feeBasis: 'Fixed fee',
    feeAmountExVat: 2500,
    hourlyRateGbp: null,
    vatAmount: 500,
    vatOverridden: false,
    disbursements: [
      {
        id: 'DISB-1',
        description: 'Land Registry search',
        amountExVat: 50,
        vatApplicable: false,
      },
    ],
    totalIncVat: 3050,
    feeEarnerId: 'P-ALPHA-1',
    assignedTeamId: 'TM-000001',
    validUntil: '2026-12-11',
    followUpAfterDays: 5,
    sentAt: nowIso,
    nextFollowUpDate: '2026-11-16',
    outcomeAt: null,
    declineReason: null,
    followUps: [],
    versionHistory: [],
    timeline: [],
    createdById: 'P-ALPHA-1',
    createdAt: nowIso,
    updatedById: 'P-ALPHA-1',
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeSampleTask(
  id: string,
  overrides: Partial<TenantTaskRecord> = {},
): TenantTaskRecord {
  const nowIso = '2026-11-11T10:00:00.000Z';
  return {
    id,
    reference: id,
    title: 'Follow up with prospect',
    description: 'Call prospect regarding quote',
    taskTypeId: 'task_type.follow_up',
    priorityId: 'task_priority.normal',
    status: 'To do',
    dueAt: '2026-11-15',
    assignedPersonId: 'P-ALPHA-1',
    assignedPersonIds: ['P-ALPHA-1'],
    assignedTeamId: 'TM-000001',
    linkedRecords: [],
    checklist: [],
    comments: [],
    createdById: 'P-ALPHA-1',
    createdAt: nowIso,
    updatedById: 'P-ALPHA-1',
    updatedAt: nowIso,
    completedAt: null,
    completedById: null,
    ...overrides,
  };
}

describe('S0-17a: Intake (enquiries), quotes, tasks, notifications, sign-offs and recently viewed on PostgreSQL', () => {
  afterEach(() => {
    setAuditAdapterFailureHookForTesting(null);
    setTestEntraSessionOverride(undefined);
  });

  it('Two-tenant isolation & R460 sequence privileges: TenantIntakeQuoteRepository and TenantTaskWorkflowRepository enforce positive control, forged claims, tampered IDs, SET LOCAL ROLE on a single connection, and fresh-connection reads', async () => {
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: 'tenant-alpha', environment: 'test' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      ],
    });
    const ctxA = makeTenantCtx('tenant-alpha', 'P-ALPHA-1');
    const ctxB = makeTenantCtx('tenant-bravo', 'P-BRAVO-1');

    // Forged claim without __verifiedByOidcMiddleware or with untrustedRequestTenantOverride is rejected
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: false as unknown as true,
          sub: 'attacker',
          tenantId: 'tenant-alpha',
          name: 'Attacker',
          email: 'attacker@alpha.example',
          roles: ['admin'],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-forged-s017a-1',
      }),
    ).toThrow(
      /TENANCY_AUTH_ERROR: Tenant context can only be resolved from a verified OIDC token/i,
    );
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: 'attacker',
          tenantId: 'tenant-alpha',
          name: 'Attacker',
          email: 'attacker@alpha.example',
          roles: ['admin'],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-forged-s017a-2',
        untrustedRequestTenantOverride: 'tenant-bravo',
      }),
    ).toThrow(
      /TENANCY_FORGERY_DETECTED.*Request attempted to override authenticated token tenantId/i,
    );

    const iqRepo = new TenantIntakeQuoteRepository();
    const twRepo = new TenantTaskWorkflowRepository();

    await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxA);
    await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxB);
    await twRepo.clearTenantData(ctxA);
    await iqRepo.clearTenantData(ctxA);
    await twRepo.clearTenantData(ctxB);
    await iqRepo.clearTenantData(ctxB);

    // Sequence allocation & R460 privilege enforcement (USAGE, SELECT only — setval denied with 42501)
    const enqIdA = await iqRepo.allocateNextEnquiryId(ctxA);
    const qteIdA = await iqRepo.allocateNextQuoteId(ctxA);
    const qteRefA = await iqRepo.allocateNextQuoteReference(ctxA, 2026);
    const tskIdA = await twRepo.allocateNextTaskId(ctxA);
    const ntfIdA = await twRepo.allocateNextNotificationId(ctxA);
    const soIdA = await twRepo.allocateNextSignOffId(ctxA);

    expect(enqIdA).toMatch(/^ENQ-\d{6}$/);
    expect(qteIdA).toMatch(/^QTE-\d{6}$/);
    expect(qteRefA).toMatch(/^QTE-2026-\d{4}$/);
    expect(tskIdA).toMatch(/^TSK-\d{6}$/);
    expect(ntfIdA).toMatch(/^NTF-\d{6}$/);
    expect(soIdA).toMatch(/^SO-\d{6}$/);

    for (const seqName of [
      'tenant_enquiry_id_seq',
      'tenant_quote_id_seq',
      'tenant_task_id_seq',
      'tenant_notification_id_seq',
      'tenant_sign_off_id_seq',
    ]) {
      await expect(
        iqRepo.withTenantTransaction(ctxA, async (tx) => {
          await tx.query(`SELECT setval('public.${seqName}', 999999, true)`);
        }),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringMatching(
          /TENANCY_DATABASE_PERMISSION_DENIED.*SQLSTATE 42501/i,
        ),
      });
    }

    // Positive control in Tenant A
    const enqA = makeSampleEnquiry('ENQ-ISO-ALPHA-1');
    const qteA = makeSampleQuote('QTE-2026-9001', {
      linkedEnquiryId: enqA.id,
    });
    const tskA = makeSampleTask('TSK-ISO-ALPHA-1', {
      linkedRecords: [
        { recordType: 'enquiry', recordId: enqA.id },
        { recordType: 'quote', recordId: qteA.id },
      ],
    });
    const ntfA: TenantNotificationRecord = {
      id: 'NTF-ISO-ALPHA-1',
      recipientId: 'P-ALPHA-1',
      kind: 'task_assigned',
      title: 'Alpha task assigned',
      detail: 'Follow up on Alpha quote',
      href: `/tasks?task=${tskA.id}`,
      recordId: tskA.id,
      createdAt: '2026-11-11T10:05:00.000Z',
      read: false,
      byId: 'P-ALPHA-1',
    };
    const soA: TenantSignOffRecord = {
      id: 'SO-ISO-ALPHA-1',
      kind: 'new_matter_approval',
      title: 'Alpha matter opening sign-off',
      summary: 'Partner approval required',
      matterId: null,
      requestedById: 'P-ALPHA-1',
      requestedAt: '2026-11-11T10:06:00.000Z',
      approverRole: 'partner',
      status: 'pending',
    };

    await iqRepo.putEnquiry(ctxA, enqA);
    await iqRepo.putQuote(ctxA, qteA);
    await twRepo.putTask(ctxA, tskA);
    await twRepo.putNotification(ctxA, ntfA);
    await twRepo.putSignOff(ctxA, soA);
    await twRepo.putRecentlyViewedForUser(ctxA, 'P-ALPHA-1', [
      enqA.id,
      qteA.id,
      tskA.id,
    ]);

    expect((await iqRepo.getEnquiryById(ctxA, enqA.id))?.id).toBe(enqA.id);
    expect((await iqRepo.getQuoteById(ctxA, qteA.id))?.id).toBe(qteA.id);
    expect((await twRepo.getTaskById(ctxA, tskA.id))?.id).toBe(tskA.id);
    expect(await twRepo.listNotificationsForUser(ctxA, 'P-ALPHA-1')).toHaveLength(1);
    expect((await twRepo.getSignOffById(ctxA, soA.id))?.id).toBe(soA.id);
    expect(await twRepo.getRecentlyViewedForUser(ctxA, 'P-ALPHA-1')).toEqual([
      enqA.id,
      qteA.id,
      tskA.id,
    ]);

    // Tenant B cannot read or mutate Tenant A's records by ID
    expect(await iqRepo.getEnquiryById(ctxB, enqA.id)).toBeNull();
    expect(await iqRepo.getQuoteById(ctxB, qteA.id)).toBeNull();
    expect(await twRepo.getTaskById(ctxB, tskA.id)).toBeNull();
    expect(await twRepo.listNotificationsForUser(ctxB, 'P-ALPHA-1')).toEqual([]);
    expect(await twRepo.getSignOffById(ctxB, soA.id)).toBeNull();
    expect(await twRepo.getRecentlyViewedForUser(ctxB, 'P-ALPHA-1')).toEqual([]);
    expect(await iqRepo.deleteEnquiryById(ctxB, enqA.id)).toBe(false);
    expect(await iqRepo.deleteQuoteById(ctxB, qteA.id)).toBe(false);
    expect(await twRepo.deleteTaskById(ctxB, tskA.id)).toBe(false);
    expect(await twRepo.deleteNotificationById(ctxB, ntfA.id)).toBe(false);
    expect(await twRepo.deleteSignOffById(ctxB, soA.id)).toBe(false);

    // Single-connection SET LOCAL ROLE switching between roles
    const roleA = await iqRepo.withTenantReadTransaction(ctxA, async (tx) => {
      const r = await tx.query<{ current_user: string }>(
        'SELECT current_user',
      );
      return r.rows[0]?.current_user;
    });
    const roleB = await iqRepo.withTenantReadTransaction(ctxB, async (tx) => {
      const r = await tx.query<{ current_user: string }>(
        'SELECT current_user',
      );
      return r.rows[0]?.current_user;
    });
    expect(roleA).toBe('role_tenant_tenant_alpha_test');
    expect(roleB).toBe('role_tenant_tenant_bravo_test');
    expect(roleA).not.toBe(roleB);

    // Fresh-connection verification on a brand-new pool manager
    const freshPoolMgr = new TenantPostgresPoolManager();
    try {
      const freshIqRepo = new TenantIntakeQuoteRepository({
        poolManager: freshPoolMgr,
      });
      const freshTwRepo = new TenantTaskWorkflowRepository({
        poolManager: freshPoolMgr,
      });

      expect(await freshIqRepo.listVisibleEnquiries(ctxA, 'P-ALPHA-1')).toHaveLength(1);
      expect(await freshIqRepo.listVisibleQuotes(ctxA, 'P-ALPHA-1')).toHaveLength(1);
      expect(await freshTwRepo.listVisibleTasks(ctxA, 'P-ALPHA-1')).toHaveLength(1);
      expect(await freshTwRepo.listVisibleSignOffs(ctxA, 'P-ALPHA-1')).toHaveLength(1);

      expect(await freshIqRepo.listVisibleEnquiries(ctxB, 'P-BRAVO-1')).toEqual([]);
      expect(await freshIqRepo.listVisibleQuotes(ctxB, 'P-BRAVO-1')).toEqual([]);
      expect(await freshTwRepo.listVisibleTasks(ctxB, 'P-BRAVO-1')).toEqual([]);
      expect(await freshTwRepo.listVisibleSignOffs(ctxB, 'P-BRAVO-1')).toEqual([]);
    } finally {
      await freshPoolMgr.closeAllPools();
    }
  });

  it('Staff-matter & ethical-wall linkage filtering: enquiries, quotes, tasks, notifications, sign-offs and recentlyViewed linked to a restricted matter or personal draft enquiry are hidden from non-restricted viewers and visible to authorised viewers in the same test', async () => {
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId: 'tenant-alpha', environment: 'test' }],
    });
    const ctxAllowed = makeTenantCtx('tenant-alpha', 'P-ALLOWED');
    const ctxBlocked = makeTenantCtx('tenant-alpha', 'P-BLOCKED');

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const keyDateRepo = new TenantKeyDateRepository();
    const iqRepo = new TenantIntakeQuoteRepository();
    const twRepo = new TenantTaskWorkflowRepository();

    await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxAllowed);
    await twRepo.clearTenantData(ctxAllowed);
    await iqRepo.clearTenantData(ctxAllowed);
    await matterRepo.clearTenantData(ctxAllowed, { resetMatterNumberSequences: true });
    await partyRepo.clearTenantData(ctxAllowed);

    // Create a restricted staff/ethical-wall matter accessible only to P-ALLOWED
    const seedMatter = structuredClone(loadCommittedSeedStore().matters[0]!);
    const restrictedMatter: TenantMatterRecord = {
      ...seedMatter,
      id: 'M-RESTRICTED-1',
      rowVersion: 1,
      matterNumber: 'MAT-26-0001',
      title: 'Restricted Staff Investigation',
      isStaffMatter: true,
      hasEthicalWall: true,
      restrictedAccessUserIds: ['P-ALLOWED'],
      sourceEnquiryId: 'ENQ-CONVERTED-RESTRICTED',
      sourceQuoteId: 'QTE-CONVERTED-RESTRICTED',
      parties: [],
    };
    await matterRepo.createMatter(ctxAllowed, restrictedMatter, {
      sqlRestrictedAccessUserIds: ['P-ALLOWED'],
    });
    await keyDateRepo.setMatterRestriction(ctxAllowed, {
      matterId: restrictedMatter.id,
      isRestricted: true,
      restrictedAccessUserIds: ['P-ALLOWED'],
    });

    // 1. Enquiry converted into restricted matter
    const convertedRestrictedEnq = makeSampleEnquiry('ENQ-CONVERTED-RESTRICTED', {
      status: 'Converted',
      convertedMatterId: restrictedMatter.id,
    });
    // 2. Personal Draft enquiry belonging to P-ALLOWED
    const draftEnq = makeSampleEnquiry('ENQ-PERSONAL-DRAFT', {
      status: 'Draft',
      takenById: 'P-ALLOWED',
      createdById: 'P-ALLOWED',
    });
    // 3. Open enquiry with a conflict hit referencing restrictedMatter
    const openEnqWithRestrictedHit = makeSampleEnquiry('ENQ-OPEN-WITH-HIT', {
      status: 'New',
      conflictSnapshot: {
        recordedAt: '2026-11-11T09:30:00.000Z',
        recordedById: 'P-ALLOWED',
        searchedInput: {
          firstName: 'Eleanor',
          lastName: 'Vance',
          callingOnBehalfOf: '',
          otherPartiesNamed: '',
          email: 'eleanor.vance@invented.example',
          phone: '020 7946 0101',
          postcode: 'EC1A 1BB',
          addressLine1: '10 Invented Way',
          addressLine2: '',
        },
        matchCount: 2,
        highestSeverity: 'high',
        conflictStatus: 'Possible conflict',
        conflicts: [
          {
            recordType: 'matter',
            recordId: restrictedMatter.id,
            name: 'Restricted Staff Investigation',
            recordLabel: 'Restricted Staff Investigation',
            queryTerm: 'Investigation',
            reason: 'Matched title',
            matchedFields: ['title'],
            severity: 'high',
            strength: 90,
            blocking: true,
            href: `/matters/${restrictedMatter.id}`,
          },
          {
            recordType: 'person',
            recordId: 'P-PUBLIC-1',
            name: 'Public Contact',
            recordLabel: 'Public Contact',
            queryTerm: 'Public',
            reason: 'Matched surname',
            matchedFields: ['surname'],
            severity: 'medium',
            strength: 60,
            blocking: false,
            href: '/people/P-PUBLIC-1',
          },
        ],
        knownPeople: [],
        knownOrganisations: [],
      },
    });
    await iqRepo.putEnquiries(ctxAllowed, [
      convertedRestrictedEnq,
      draftEnq,
      openEnqWithRestrictedHit,
    ]);

    // 4. Quote converted into restricted matter & quote linked to hidden draft enquiry
    const convertedRestrictedQuote = makeSampleQuote('QTE-CONVERTED-RESTRICTED', {
      status: 'Converted',
      convertedMatterId: restrictedMatter.id,
    });
    const quoteOnDraftEnq = makeSampleQuote('QTE-ON-DRAFT-ENQ', {
      status: 'Draft',
      linkedEnquiryId: draftEnq.id,
    });
    const publicQuote = makeSampleQuote('QTE-PUBLIC-1', {
      status: 'Sent',
      linkedEnquiryId: openEnqWithRestrictedHit.id,
    });
    await iqRepo.putQuotes(ctxAllowed, [
      convertedRestrictedQuote,
      quoteOnDraftEnq,
      publicQuote,
    ]);

    // 5. Tasks linked to restricted matter, hidden enquiry, hidden quote, and public enquiry
    const taskOnRestrictedMatter = makeSampleTask('TSK-ON-RESTRICTED-MATTER', {
      linkedRecords: [{ recordType: 'matter', recordId: restrictedMatter.id }],
    });
    const taskOnRestrictedEnq = makeSampleTask('TSK-ON-RESTRICTED-ENQ', {
      linkedRecords: [
        { recordType: 'enquiry', recordId: convertedRestrictedEnq.id },
      ],
    });
    const taskOnRestrictedQuote = makeSampleTask('TSK-ON-RESTRICTED-QTE', {
      linkedRecords: [
        { recordType: 'quote', recordId: convertedRestrictedQuote.id },
      ],
    });
    const publicTask = makeSampleTask('TSK-PUBLIC-1', {
      linkedRecords: [
        { recordType: 'enquiry', recordId: openEnqWithRestrictedHit.id },
      ],
    });
    await twRepo.putTasks(ctxAllowed, [
      taskOnRestrictedMatter,
      taskOnRestrictedEnq,
      taskOnRestrictedQuote,
      publicTask,
    ]);

    // 6. Sign-off on restricted matter vs unrestricted sign-off
    const restrictedSignOff: TenantSignOffRecord = {
      id: 'SO-RESTRICTED-1',
      kind: 'bill_request',
      title: 'Restricted bill request',
      summary: 'Bill on restricted staff matter',
      matterId: restrictedMatter.id,
      requestedById: 'P-ALLOWED',
      requestedAt: '2026-11-11T10:00:00.000Z',
      approverRole: 'partner',
      status: 'pending',
    };
    const publicSignOff: TenantSignOffRecord = {
      id: 'SO-PUBLIC-1',
      kind: 'new_matter_approval',
      title: 'Public sign-off',
      summary: 'General sign-off',
      matterId: null,
      requestedById: 'P-ALLOWED',
      requestedAt: '2026-11-11T10:01:00.000Z',
      approverRole: 'partner',
      status: 'pending',
    };
    await twRepo.putSignOffs(ctxAllowed, [restrictedSignOff, publicSignOff]);

    // 7. Notifications & recently viewed for both viewers
    await twRepo.putNotifications(ctxAllowed, [
      {
        id: 'NTF-BLOCKED-RESTRICTED',
        recipientId: 'P-BLOCKED',
        kind: 'task_assigned',
        title: 'Secret task',
        detail: 'Should be hidden',
        href: `/matters/${restrictedMatter.id}`,
        recordId: restrictedMatter.id,
        createdAt: '2026-11-11T10:02:00.000Z',
        read: false,
      },
      {
        id: 'NTF-BLOCKED-PUBLIC',
        recipientId: 'P-BLOCKED',
        kind: 'task_assigned',
        title: 'Public task',
        detail: 'Visible',
        href: `/tasks?task=${publicTask.id}`,
        recordId: publicTask.id,
        createdAt: '2026-11-11T10:03:00.000Z',
        read: false,
      },
      {
        id: 'NTF-ALLOWED-RESTRICTED',
        recipientId: 'P-ALLOWED',
        kind: 'task_assigned',
        title: 'Allowed secret task',
        detail: 'Visible to P-ALLOWED',
        href: `/matters/${restrictedMatter.id}`,
        recordId: restrictedMatter.id,
        createdAt: '2026-11-11T10:04:00.000Z',
        read: false,
      },
    ]);
    await twRepo.putRecentlyViewedForUser(ctxAllowed, 'P-BLOCKED', [
      restrictedMatter.id,
      convertedRestrictedEnq.id,
      convertedRestrictedQuote.id,
      taskOnRestrictedMatter.id,
      publicTask.id,
    ]);
    await twRepo.putRecentlyViewedForUser(ctxAllowed, 'P-ALLOWED', [
      restrictedMatter.id,
      convertedRestrictedEnq.id,
      convertedRestrictedQuote.id,
      taskOnRestrictedMatter.id,
      publicTask.id,
    ]);

    // Non-restricted viewer (P-BLOCKED) assertions
    const blockedEnquiries = await iqRepo.listVisibleEnquiries(
      ctxBlocked,
      'P-BLOCKED',
    );
    expect(blockedEnquiries.map((e) => e.id)).toEqual(['ENQ-OPEN-WITH-HIT']);
    expect(
      blockedEnquiries[0]?.conflictSnapshot?.conflicts?.map(
        (c: { recordId: string }) => c.recordId,
      ),
    ).toEqual(['P-PUBLIC-1']);
    expect(
      await iqRepo.getEnquiryById(ctxBlocked, convertedRestrictedEnq.id, {
        viewerId: 'P-BLOCKED',
      }),
    ).toBeNull();
    expect(
      await iqRepo.getEnquiryById(ctxBlocked, draftEnq.id, {
        viewerId: 'P-BLOCKED',
      }),
    ).toBeNull();

    const blockedQuotes = await iqRepo.listVisibleQuotes(ctxBlocked, 'P-BLOCKED');
    expect(blockedQuotes.map((q) => q.id)).toEqual(['QTE-PUBLIC-1']);
    expect(
      await iqRepo.getQuoteById(ctxBlocked, convertedRestrictedQuote.id, {
        viewerId: 'P-BLOCKED',
      }),
    ).toBeNull();

    const blockedTasks = await twRepo.listVisibleTasks(ctxBlocked, 'P-BLOCKED');
    expect(blockedTasks.map((t) => t.id)).toEqual(['TSK-PUBLIC-1']);
    expect(
      await twRepo.getTaskById(ctxBlocked, taskOnRestrictedMatter.id, {
        viewerId: 'P-BLOCKED',
      }),
    ).toBeNull();

    const blockedSignOffs = await twRepo.listVisibleSignOffs(
      ctxBlocked,
      'P-BLOCKED',
    );
    expect(blockedSignOffs.map((s) => s.id)).toEqual(['SO-PUBLIC-1']);

    const blockedNotifications = await twRepo.listNotificationsForUser(
      ctxBlocked,
      'P-BLOCKED',
      { viewerId: 'P-BLOCKED' },
    );
    expect(blockedNotifications.map((n) => n.id)).toEqual(['NTF-BLOCKED-PUBLIC']);

    const blockedRecent = await twRepo.getRecentlyViewedForUser(
      ctxBlocked,
      'P-BLOCKED',
      { viewerId: 'P-BLOCKED' },
    );
    expect(blockedRecent).toEqual(['TSK-PUBLIC-1']);

    // Authorised control viewer (P-ALLOWED) assertions in the same test
    const allowedEnquiries = await iqRepo.listVisibleEnquiries(
      ctxAllowed,
      'P-ALLOWED',
    );
    expect(allowedEnquiries.map((e) => e.id).sort()).toEqual([
      'ENQ-CONVERTED-RESTRICTED',
      'ENQ-OPEN-WITH-HIT',
      'ENQ-PERSONAL-DRAFT',
    ]);
    const allowedOpenEnq = allowedEnquiries.find(
      (e) => e.id === 'ENQ-OPEN-WITH-HIT',
    );
    expect(
      allowedOpenEnq?.conflictSnapshot?.conflicts
        ?.map((c: { recordId: string }) => c.recordId)
        .sort(),
    ).toEqual(['M-RESTRICTED-1', 'P-PUBLIC-1']);

    const allowedQuotes = await iqRepo.listVisibleQuotes(ctxAllowed, 'P-ALLOWED');
    expect(allowedQuotes.map((q) => q.id).sort()).toEqual([
      'QTE-CONVERTED-RESTRICTED',
      'QTE-ON-DRAFT-ENQ',
      'QTE-PUBLIC-1',
    ]);

    const allowedTasks = await twRepo.listVisibleTasks(ctxAllowed, 'P-ALLOWED');
    expect(allowedTasks.map((t) => t.id).sort()).toEqual([
      'TSK-ON-RESTRICTED-ENQ',
      'TSK-ON-RESTRICTED-MATTER',
      'TSK-ON-RESTRICTED-QTE',
      'TSK-PUBLIC-1',
    ]);

    const allowedSignOffs = await twRepo.listVisibleSignOffs(
      ctxAllowed,
      'P-ALLOWED',
    );
    expect(allowedSignOffs.map((s) => s.id).sort()).toEqual([
      'SO-PUBLIC-1',
      'SO-RESTRICTED-1',
    ]);

    const allowedNotifications = await twRepo.listNotificationsForUser(
      ctxAllowed,
      'P-ALLOWED',
      { viewerId: 'P-ALLOWED' },
    );
    expect(allowedNotifications.map((n) => n.id)).toEqual([
      'NTF-ALLOWED-RESTRICTED',
    ]);

    const allowedRecent = await twRepo.getRecentlyViewedForUser(
      ctxAllowed,
      'P-ALLOWED',
      { viewerId: 'P-ALLOWED' },
    );
    expect(allowedRecent).toEqual([
      restrictedMatter.id,
      convertedRestrictedEnq.id,
      convertedRestrictedQuote.id,
      taskOnRestrictedMatter.id,
      publicTask.id,
    ]);
  });

  it('Same-transaction atomicity: saveEnquiryRecord, saveQuoteRecord, saveTaskRecord, approveSignOff, discussSignOff, anonymiseExpiredEnquiries, and saveMatterRecord conversion roll back data + automatic tasks + audit_entries together on failure', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testDataResetContext();
    const session = makeActorSession('P-000001');
    setTestEntraSessionOverride(session.verifiedSession);

    const freshPoolMgr = new TenantPostgresPoolManager();
    const freshIqRepo = new TenantIntakeQuoteRepository({
      poolManager: freshPoolMgr,
    });
    const freshTwRepo = new TenantTaskWorkflowRepository({
      poolManager: freshPoolMgr,
    });
    const freshMatterRepo = new TenantMatterRepository({
      poolManager: freshPoolMgr,
    });
    const freshAuditRepo = new TenantAuditRepository({
      poolManager: freshPoolMgr,
    });

    try {
      await runWithActiveActorSession(session, async () => {
        // 1. saveEnquiryRecord rollback on audit failure
        const enqCountBefore = (await freshIqRepo.listAllEnquiriesUnfiltered(ctx))
          .length;
        setAuditAdapterFailureHookForTesting(() => {
          throw new Error('SIMULATED_S017A_ENQUIRY_AUDIT_FAILURE');
        });
        await expect(
          saveEnquiryRecord(
            {
              takenById: 'P-000001',
              channelId: 'enquiry_channel.phone',
              firstName: 'RolledBack',
              lastName: 'Enquirer',
              callingOnBehalfOf: '',
              linkedOrganisationId: null,
              email: 'rolledback.enquirer@invented.example',
              phone: '020 7946 0999',
              preferredContactMethodId: 'contact_method.email',
              bestTimeToCall: 'Anytime',
              address: null,
              practiceAreaId: 'practice_area.commercial_property',
              workTypeSubcategoryId: null,
              summary: 'Should roll back on audit failure',
              notes: 'Initial high-level enquiry notes for rollback test.',
              otherPartiesNamed: '',
              urgencyId: 'urgency.normal',
              keyDate: null,
              keyDateLabel: '',
              sourceId: 'record_source.website',
              referrerPersonId: null,
              assignedTeamId: 'TM-000001',
              assignedToId: 'P-000001',
              privacyNoticeGiven: true,
              customFields: {},
            },
            { byId: 'P-000001' },
          ),
        ).rejects.toThrow(/SIMULATED_S017A_ENQUIRY_AUDIT_FAILURE/);
        setAuditAdapterFailureHookForTesting(null);

        expect((await freshIqRepo.listAllEnquiriesUnfiltered(ctx)).length).toBe(
          enqCountBefore,
        );
        expect(
          (await freshIqRepo.listAllEnquiriesUnfiltered(ctx)).some(
            (e) => e.firstName === 'RolledBack',
          ),
        ).toBe(false);

        // 2. saveQuoteRecord rollback on audit failure
        const quoteCountBefore = (await freshIqRepo.listAllQuotesUnfiltered(ctx))
          .length;
        setAuditAdapterFailureHookForTesting(() => {
          throw new Error('SIMULATED_S017A_QUOTE_AUDIT_FAILURE');
        });
        await expect(
          saveQuoteRecord(
            {
              clientType: 'prospect',
              prospectName: 'RolledBack Prospect',
              prospectEmail: 'rolledback.prospect@invented.example',
              practiceAreaId: 'practice_area.commercial_property',
              scope: 'Rolled back quote scope',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 1800,
              disbursements: [],
              feeEarnerId: 'P-000001',
            },
            { byId: 'P-000001', markAsSent: true },
          ),
        ).rejects.toThrow(/SIMULATED_S017A_QUOTE_AUDIT_FAILURE/);
        setAuditAdapterFailureHookForTesting(null);

        expect((await freshIqRepo.listAllQuotesUnfiltered(ctx)).length).toBe(
          quoteCountBefore,
        );
        expect(
          (await freshIqRepo.listAllQuotesUnfiltered(ctx)).some(
            (q) => q.prospectName === 'RolledBack Prospect',
          ),
        ).toBe(false);

        // 3. saveTaskRecord rollback on audit failure
        const taskCountBefore = (await freshTwRepo.listAllTasksUnfiltered(ctx))
          .length;
        setAuditAdapterFailureHookForTesting(() => {
          throw new Error('SIMULATED_S017A_TASK_AUDIT_FAILURE');
        });
        await expect(
          saveTaskRecord(
            {
              title: 'RolledBack Task Title',
              description: 'Should roll back',
              taskTypeId: 'task_type.general',
              priorityId: 'task_priority.normal',
              status: 'To do',
              dueAt: '2026-12-01',
              assignedPersonId: 'P-000001',
              assignedTeamId: 'TM-000001',
              linkedRecords: [],
            },
            'P-000001',
          ),
        ).rejects.toThrow(/SIMULATED_S017A_TASK_AUDIT_FAILURE/);
        setAuditAdapterFailureHookForTesting(null);

        expect((await freshTwRepo.listAllTasksUnfiltered(ctx)).length).toBe(
          taskCountBefore,
        );
        expect(
          (await freshTwRepo.listAllTasksUnfiltered(ctx)).some(
            (t) => t.title === 'RolledBack Task Title',
          ),
        ).toBe(false);

        // 4. approveSignOff & discussSignOff rollback on audit failure
        const pendingSignOff = (
          await freshTwRepo.listAllSignOffsUnfiltered(ctx)
        ).find((s) => s.status === 'Pending');
        expect(pendingSignOff).toBeDefined();
        let signOffAuditHookCalls = 0;
        setAuditAdapterFailureHookForTesting(() => {
          signOffAuditHookCalls += 1;
          throw new Error('SIMULATED_S017A_SIGNOFF_AUDIT_FAILURE');
        });
        await expect(
          approveSignOff(pendingSignOff!.id, 'P-000001'),
        ).rejects.toThrow(/The requested register operation could not be completed\./);
        await expect(
          discussSignOff(pendingSignOff!.id, 'Discuss note', 'P-000001'),
        ).rejects.toThrow(/The requested register operation could not be completed\./);
        setAuditAdapterFailureHookForTesting(null);
        expect(signOffAuditHookCalls).toBe(2);

        const freshSignOff = await freshTwRepo.getSignOffById(
          ctx,
          pendingSignOff!.id,
          { includeRestricted: true },
        );
        expect(freshSignOff?.status).toBe('Pending');

        // 5. saveMatterRecord conversion atomicity (matter + enquiry conversion + automatic tasks + audit_entries)
        const createdEnqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'ConvertAtomicity',
            lastName: 'Client',
            callingOnBehalfOf: '',
            linkedOrganisationId: 'O-000001',
            email: 'convert.atomicity@invented.example',
            phone: '020 7946 0888',
            preferredContactMethodId: 'contact_method.email',
            bestTimeToCall: 'Morning',
            address: null,
            practiceAreaId: 'practice_area.commercial_property',
            workTypeSubcategoryId: null,
            summary: 'Enquiry for atomic conversion test',
            notes: 'Enquiry high-level notes for atomic conversion test.',
            otherPartiesNamed: '',
            urgencyId: 'urgency.normal',
            keyDate: null,
            keyDateLabel: '',
            sourceId: 'record_source.website',
            referrerPersonId: null,
            assignedTeamId: 'TM-000001',
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
            customFields: {},
          },
          { byId: 'P-000001' },
        );
        expect(createdEnqRes.enquiry).toBeDefined();
        const convEnqId = createdEnqRes.enquiry!.id;

        const prepRes = await prepareEnquiryConversion(
          convEnqId,
          { useOrganisationId: 'O-000001' },
          'P-000001',
        );
        expect(prepRes.ok).toBe(true);

        const baseMatter = (
          await freshMatterRepo.listAllMattersUnfiltered<Matter>(ctx)
        ).find((m) => !m.isStaffMatter)!;
        const { id: _omittedMatterId, ...rawMatterTemplate } = baseMatter;
        void _omittedMatterId;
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

        const mattersBeforeConv = (
          await freshMatterRepo.listAllMattersUnfiltered(ctx)
        ).length;
        const tasksBeforeConv = (await freshTwRepo.listAllTasksUnfiltered(ctx))
          .length;

        // Fail when the matter creation audit entry is staged/appended at the end of saveMatterRecord
        setAuditAdapterFailureHookForTesting(({ entries }) => {
          if (entries.some((e) => e.recordType === 'matter')) {
            throw new Error('SIMULATED_S017A_CONVERSION_MATTER_AUDIT_FAILURE');
          }
        });

        await expect(
          saveMatterRecord(
            {
              ...matterTemplate,
              matterNumber: 'DRAFT',
              openedAt: null,
              fieldValues: {},
              title: 'Atomic Conversion Matter That Fails',
              sourceEnquiryId: convEnqId,
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
            },
            { byId: 'P-000001', saveMode: 'submit_cleared' },
          ),
        ).rejects.toThrow(/SIMULATED_S017A_CONVERSION_MATTER_AUDIT_FAILURE/);
        setAuditAdapterFailureHookForTesting(null);

        // Verify on fresh connection that matter, enquiry conversion state, and automatic tasks all rolled back together
        expect(
          (await freshMatterRepo.listAllMattersUnfiltered(ctx)).length,
        ).toBe(mattersBeforeConv);
        expect((await freshTwRepo.listAllTasksUnfiltered(ctx)).length).toBe(
          tasksBeforeConv,
        );
        const freshEnqAfterRollback = await freshIqRepo.getEnquiryById(
          ctx,
          convEnqId,
          { includeRestricted: true },
        );
        expect(freshEnqAfterRollback?.status).not.toBe('Converted');
        expect(freshEnqAfterRollback?.convertedMatterId).toBeNull();

        // 6. anonymiseExpiredEnquiries same-transaction atomicity
        const expiredEnq = makeSampleEnquiry('ENQ-EXPIRED-ATOM-1', {
          status: 'Declined',
          closedAt: '2020-01-01T10:00:00.000Z',
          retentionUntil: '2022-01-01',
          firstName: 'SensitiveFirst',
          lastName: 'SensitiveLast',
          email: 'sensitive@invented.example',
        });
        await getIntakeQuoteRepository().putEnquiry(ctx, expiredEnq);

        // Repository-level atomic rollback when audit entry is invalid
        await expect(
          freshIqRepo.anonymiseExpiredEnquiries(ctx, {
            asOfIso: '2026-11-11T12:00:00.000Z',
            byId: 'P-000001',
            specificEnquiryId: expiredEnq.id,
            auditEntries: [
              {
                recordType: 'enquiry',
                recordId: '',
                action: 'anonymise',
                field: 'Personal data',
                oldValue: 'Retained',
                newValue: 'Anonymised',
                byId: 'P-000001',
              },
            ],
          }),
        ).rejects.toThrow();

        const stillUnanonymised = await freshIqRepo.getEnquiryById(
          ctx,
          expiredEnq.id,
          { includeRestricted: true },
        );
        expect(stillUnanonymised?.firstName).toBe('SensitiveFirst');
        expect(stillUnanonymised?.anonymisedAt).toBeNull();

        // Positive control: anonymiseExpiredEnquiries commits enquiry + audit_entries together
        const anonResult = await freshIqRepo.anonymiseExpiredEnquiries(ctx, {
          asOfIso: '2026-11-11T12:00:00.000Z',
          byId: 'P-000001',
          specificEnquiryId: expiredEnq.id,
        });
        expect(anonResult.map((e) => e.id)).toEqual([expiredEnq.id]);
        const afterAnon = await freshIqRepo.getEnquiryById(ctx, expiredEnq.id, {
          includeRestricted: true,
        });
        expect(afterAnon?.firstName).toBe('Anonymised');
        expect(afterAnon?.lastName).toBe('Enquirer');
        expect(afterAnon?.anonymisedAt).toBe('2026-11-11T12:00:00.000Z');
        const anonAudit = await freshAuditRepo.listAuditEntriesForRecord(
          ctx,
          'enquiry',
          expiredEnq.id,
        );
        expect(
          anonAudit.some((a) => a.field === 'Privacy retention anonymisation'),
        ).toBe(true);
      });
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await freshPoolMgr.closeAllPools();
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('Merge repointing in one PostgreSQL transaction: executeMergeInTransaction repoints enquiries, quotes, tasks, notifications and recently_viewed atomically and rolls back all tables on failure', async () => {
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId: 'tenant-alpha', environment: 'test' }],
    });
    const ctx = makeTenantCtx('tenant-alpha', 'P-ALPHA-1');

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const iqRepo = new TenantIntakeQuoteRepository();
    const twRepo = new TenantTaskWorkflowRepository();

    await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctx);
    await twRepo.clearTenantData(ctx);
    await iqRepo.clearTenantData(ctx);
    await matterRepo.clearTenantData(ctx, { resetMatterNumberSequences: true });
    await partyRepo.clearTenantData(ctx);

    const nowIso = '2026-11-11T11:00:00.000Z';
    const survivorPerson: TenantPersonRecord = {
      id: 'P-SURVIVOR',
      recordType: 'person',
      recordOwnerId: 'P-ALPHA-1',
      recordStatusId: 'record_status.active',
      createdById: 'P-ALPHA-1',
      createdAt: nowIso,
      updatedById: 'P-ALPHA-1',
      updatedAt: nowIso,
      sourceId: null,
      lastVerifiedAt: null,
      tags: [],
      duplicateStatusId: 'duplicate_status.unique',
      notDuplicateOf: [],
      possibleMatchIds: ['P-MERGED'],
      mergedIntoId: null,
      lastInteractionAt: null,
      customFields: {},
      titleId: null,
      firstName: 'Arthur',
      middleNames: '',
      surname: 'Pendleton',
      preferredName: '',
      dateOfBirth: null,
      otherNames: [],
      jobTitle: 'Director',
      emails: [
        {
          id: 'em-surv',
          address: 'arthur@pendleton.example',
          typeId: 'email_type.work',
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
      isEmployee: false,
      employeeRoleId: null,
      departmentId: null,
      appRole: null,
    };
    const mergedPerson: TenantPersonRecord = {
      ...survivorPerson,
      id: 'P-MERGED',
      possibleMatchIds: ['P-SURVIVOR'],
      emails: [
        {
          id: 'em-mrg',
          address: 'a.pendleton@duplicate.example',
          typeId: 'email_type.personal',
          isPrimary: true,
        },
      ],
    };
    await partyRepo.putPeople(ctx, [survivorPerson, mergedPerson]);

    const enqToRepoint = makeSampleEnquiry('ENQ-MERGE-1', {
      linkedPersonId: 'P-MERGED',
      referrerPersonId: 'P-MERGED',
      conflictSnapshot: {
        recordedAt: nowIso,
        recordedById: 'P-ALPHA-1',
        searchedInput: {
          firstName: 'Arthur',
          lastName: 'Pendleton',
          callingOnBehalfOf: '',
          otherPartiesNamed: '',
          email: 'eleanor.vance@invented.example',
          phone: '020 7946 0101',
          postcode: 'EC1A 1BB',
          addressLine1: '10 Invented Way',
          addressLine2: '',
        },
        matchCount: 1,
        highestSeverity: 'medium',
        conflictStatus: 'Check',
        conflicts: [
          {
            recordType: 'person',
            recordId: 'P-MERGED',
            name: 'Arthur Pendleton',
            recordLabel: 'Arthur Pendleton',
            queryTerm: 'Pendleton',
            reason: 'Duplicate person',
            matchedFields: ['surname'],
            severity: 'medium',
            strength: 70,
            blocking: false,
            href: '/people/P-MERGED',
          },
        ],
        knownPeople: [{ id: 'P-MERGED', formattedReasons: 'Arthur Pendleton' }],
        knownOrganisations: [],
      },
    });
    const quoteToRepoint = makeSampleQuote('QTE-MERGE-1', {
      clientType: 'existing',
      linkedPersonId: 'P-MERGED',
    });
    const taskToRepoint = makeSampleTask('TSK-MERGE-1', {
      linkedRecords: [
        { recordType: 'person', recordId: 'P-MERGED' },
        { recordType: 'person', recordId: 'P-SURVIVOR' },
      ],
    });
    const ntfToRepoint: TenantNotificationRecord = {
      id: 'NTF-MERGE-1',
      recipientId: 'P-ALPHA-1',
      kind: 'task_assigned',
      title: 'Review person P-MERGED',
      detail: 'Merge candidate',
      href: '/people/P-MERGED',
      recordId: 'P-MERGED',
      createdAt: nowIso,
      read: false,
    };

    await iqRepo.putEnquiry(ctx, enqToRepoint);
    await iqRepo.putQuote(ctx, quoteToRepoint);
    await twRepo.putTask(ctx, taskToRepoint);
    await twRepo.putNotification(ctx, ntfToRepoint);
    await twRepo.putRecentlyViewedForUser(ctx, 'P-ALPHA-1', [
      'P-MERGED',
      'P-SURVIVOR',
    ]);

    // 1. Forced audit failure rolls back the entire merge transaction across all tables
    await expect(
      partyRepo.executeMergeInTransaction(ctx, {
        recordType: 'person',
        survivor: {
          ...survivorPerson,
          possibleMatchIds: [],
        },
        merged: {
          ...mergedPerson,
          mergedIntoId: 'P-SURVIVOR',
          recordStatusId: 'record_status.merged',
          duplicateStatusId: 'duplicate_status.merged',
          possibleMatchIds: [],
        },
        mergeHistory: {
          id: 'MRG-ROLLBACK-1',
          recordType: 'person',
          survivorId: 'P-SURVIVOR',
          mergedId: 'P-MERGED',
          mergedLabel: 'Arthur Pendleton',
          byId: 'P-ALPHA-1',
          at: nowIso,
          fieldsTaken: ['Emails'],
        },
        auditEntries: [
          {
            id: 'AU-DUP-MERGE-FAIL',
            recordType: 'person',
            recordId: 'P-SURVIVOR',
            action: 'merge',
            field: 'Merged record',
            oldValue: 'P-MERGED',
            newValue: 'P-SURVIVOR',
            byId: 'P-ALPHA-1',
          },
          {
            id: 'AU-DUP-MERGE-FAIL',
            recordType: 'person',
            recordId: 'P-SURVIVOR',
            action: 'merge',
            field: 'Duplicate audit id triggers rollback after repoints',
            oldValue: 'P-MERGED',
            newValue: 'P-SURVIVOR',
            byId: 'P-ALPHA-1',
          },
        ],
      }),
    ).rejects.toThrow();

    expect(
      (await iqRepo.getEnquiryById(ctx, 'ENQ-MERGE-1'))?.linkedPersonId,
    ).toBe('P-MERGED');
    expect(
      (await iqRepo.getQuoteById(ctx, 'QTE-MERGE-1'))?.linkedPersonId,
    ).toBe('P-MERGED');
    expect(
      (await twRepo.getTaskById(ctx, 'TSK-MERGE-1'))?.linkedRecords.map(
        (lr) => lr.recordId,
      ),
    ).toEqual(['P-MERGED', 'P-SURVIVOR']);
    expect(await twRepo.getRecentlyViewedForUser(ctx, 'P-ALPHA-1')).toEqual([
      'P-MERGED',
      'P-SURVIVOR',
    ]);

    // 2. Positive control: valid merge commits all repointed S0-17a tables + audit_entries atomically
    await partyRepo.executeMergeInTransaction(ctx, {
      recordType: 'person',
      survivor: {
        ...survivorPerson,
        possibleMatchIds: [],
      },
      merged: {
        ...mergedPerson,
        mergedIntoId: 'P-SURVIVOR',
        recordStatusId: 'record_status.merged',
        duplicateStatusId: 'duplicate_status.merged',
        possibleMatchIds: [],
      },
      mergeHistory: {
        id: 'MRG-OK-1',
        recordType: 'person',
        survivorId: 'P-SURVIVOR',
        mergedId: 'P-MERGED',
        mergedLabel: 'Arthur Pendleton',
        byId: 'P-ALPHA-1',
        at: nowIso,
        fieldsTaken: ['Emails'],
      },
      auditEntries: [
        {
          recordType: 'person',
          recordId: 'P-SURVIVOR',
          action: 'merge',
          field: 'Merged P-MERGED into P-SURVIVOR',
          oldValue: 'P-MERGED',
          newValue: 'P-SURVIVOR',
          byId: 'P-ALPHA-1',
        },
      ],
    });

    const repointedEnq = await iqRepo.getEnquiryById(ctx, 'ENQ-MERGE-1');
    expect(repointedEnq?.linkedPersonId).toBe('P-SURVIVOR');
    expect(repointedEnq?.referrerPersonId).toBe('P-SURVIVOR');
    expect(repointedEnq?.conflictSnapshot?.conflicts?.[0]?.recordId).toBe(
      'P-SURVIVOR',
    );
    expect(repointedEnq?.conflictSnapshot?.conflicts?.[0]?.href).toBe(
      '/people/P-SURVIVOR',
    );
    expect(repointedEnq?.conflictSnapshot?.knownPeople?.[0]?.id).toBe(
      'P-SURVIVOR',
    );

    const repointedQuote = await iqRepo.getQuoteById(ctx, 'QTE-MERGE-1');
    expect(repointedQuote?.linkedPersonId).toBe('P-SURVIVOR');

    // Task linked_records de-duplicated ('person:P-MERGED' + 'person:P-SURVIVOR' -> single 'person:P-SURVIVOR')
    const repointedTask = await twRepo.getTaskById(ctx, 'TSK-MERGE-1');
    expect(repointedTask?.linkedRecords).toEqual([
      { recordType: 'person', recordId: 'P-SURVIVOR' },
    ]);

    const repointedNotifs = await twRepo.listNotificationsForUser(
      ctx,
      'P-ALPHA-1',
      { includeRestricted: true },
    );
    expect(repointedNotifs[0]?.recordId).toBe('P-SURVIVOR');
    expect(repointedNotifs[0]?.href).toBe('/people/P-SURVIVOR');

    // Recently viewed de-duplicated to ['P-SURVIVOR']
    expect(
      await twRepo.getRecentlyViewedForUser(ctx, 'P-ALPHA-1', {
        includeRestricted: true,
      }),
    ).toEqual(['P-SURVIVOR']);
  });

  it('Import idempotency: importFirmStoreModulesToPostgres([parties, matters, intake, quotes, tasks]) run twice produces identical row counts and sequences continue past imported high-water marks', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testDataResetContext();
    const seedStore = loadCommittedSeedStore();

    const run1 = await importFirmStoreModulesToPostgres({
      ctx,
      store: seedStore,
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks'],
    });
    const run2 = await importFirmStoreModulesToPostgres({
      ctx,
      store: seedStore,
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks'],
    });

    expect(run2).toEqual(run1);
    expect(run1.counts.enquiries).toBe(seedStore.enquiries.length);
    expect(run1.counts.quotes).toBe(seedStore.quotes.length);
    expect(run1.counts.tasks).toBe(seedStore.tasks.length);
    expect(run1.counts.notifications).toBe(seedStore.notifications.length);
    expect(run1.counts.signOffs).toBe(seedStore.signOffs.length);
    expect(run1.counts.recentlyViewed).toBe(
      Object.keys(seedStore.recentlyViewed ?? {}).length,
    );

    const nextEnqId = await getIntakeQuoteRepository().allocateNextEnquiryId(ctx);
    expect(seedStore.enquiries.some((e) => e.id === nextEnqId)).toBe(false);

    const nextQteRef =
      await getIntakeQuoteRepository().allocateNextQuoteReference(
        ctx,
        new Date().getFullYear(),
      );
    expect(seedStore.quotes.some((q) => q.reference === nextQteRef)).toBe(false);

    const nextTaskId = await getTaskWorkflowRepository().allocateNextTaskId(ctx);
    expect(seedStore.tasks.some((t) => t.id === nextTaskId)).toBe(false);

    const nextNtfId =
      await getTaskWorkflowRepository().allocateNextNotificationId(ctx);
    expect(seedStore.notifications.some((n) => n.id === nextNtfId)).toBe(false);

    const nextSoId =
      await getTaskWorkflowRepository().allocateNextSignOffId(ctx);
    expect(seedStore.signOffs.some((s) => s.id === nextSoId)).toBe(false);

    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R465: Cold-start / new-replica survival preserves enquiries, quotes, and tasks written via services across vi.resetModules() without running clearTenantData', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const carysSession = makeActorSession('P-000001');

    // 1. Write an enquiry, quote, and task through the services
    const savedEnqRes = await runWithActiveActorSession(carysSession, () =>
      saveEnquiryRecord(
        {
          takenById: 'P-000001',
          channelId: 'enquiry_channel.phone',
          firstName: 'ColdStart',
          lastName: 'EnquirySurvivor',
          callingOnBehalfOf: '',
          linkedOrganisationId: 'O-000001',
          email: 'coldstart.enquiry@invented.example',
          phone: '020 7946 0465',
          preferredContactMethodId: 'contact_method.email',
          bestTimeToCall: 'Morning',
          address: null,
          practiceAreaId: 'practice_area.commercial_property',
          workTypeSubcategoryId: null,
          summary: 'R465 Cold Start Enquiry Survival Summary',
          notes: 'R465 Cold Start Enquiry Survival Notes.',
          otherPartiesNamed: '',
          urgencyId: 'urgency.normal',
          keyDate: null,
          keyDateLabel: '',
          sourceId: 'record_source.website',
          referrerPersonId: null,
          assignedTeamId: 'TM-000001',
          assignedToId: 'P-000001',
          privacyNoticeGiven: true,
          customFields: {},
        },
        { byId: 'P-000001' },
      ),
    );
    expect(savedEnqRes.errors).toBeUndefined();
    const enquiryId = savedEnqRes.enquiry!.id;

    const savedQuoteRes = await runWithActiveActorSession(carysSession, () =>
      saveQuoteRecord(
        {
          clientType: 'prospect',
          prospectName: 'R465 ColdStart Quote Prospect',
          prospectEmail: 'coldstart.quote@invented.example',
          practiceAreaId: 'practice_area.commercial_property',
          scope: 'R465 Cold Start Quote Scope',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 2400,
          disbursements: [],
          feeEarnerId: 'P-000001',
        },
        { byId: 'P-000001', markAsSent: true },
      ),
    );
    expect(savedQuoteRes.error).toBeUndefined();
    const quoteId = savedQuoteRes.quote!.id;

    const savedTaskRes = await runWithActiveActorSession(carysSession, () =>
      saveTaskRecord(
        {
          title: 'R465 Cold Start Task Title',
          description: 'Task that must survive cold start',
          taskTypeId: 'task_type.general',
          priorityId: 'task_priority.normal',
          status: 'To do',
          dueAt: '2026-12-15',
          assignedPersonId: 'P-000001',
          assignedTeamId: 'TM-000001',
          linkedRecords: [{ recordType: 'enquiry', recordId: enquiryId }],
        },
        'P-000001',
      ),
    );
    expect(savedTaskRes.error).toBeUndefined();
    const taskId = savedTaskRes.task!.id;

    // 2. Simulate a restart: vi.resetModules(), clear every __oneSquared* global, unset ONESQUARED_RUNTIME_STORE_PATH
    const savedRuntimeStoreEnv = process.env.ONESQUARED_RUNTIME_STORE_PATH;
    await getGlobalTenantPostgresPoolManager().closeAllPools();

    try {
      delete process.env.ONESQUARED_RUNTIME_STORE_PATH;
      vi.resetModules();
      for (const key of Object.keys(globalThis)) {
        if (key.startsWith('__oneSquared')) {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }

      const freshCore = await import('@platform/core');
      const clearIntakeSpy = vi.spyOn(
        freshCore.TenantIntakeQuoteRepository.prototype,
        'clearTenantData',
      );
      const clearTaskSpy = vi.spyOn(
        freshCore.TenantTaskWorkflowRepository.prototype,
        'clearTenantData',
      );
      const clearPartySpy = vi.spyOn(
        freshCore.TenantPartyRepository.prototype,
        'clearTenantData',
      );
      const clearMatterSpy = vi.spyOn(
        freshCore.TenantMatterRepository.prototype,
        'clearTenantData',
      );

      const freshEntraAuth = await import('@/server/entraAuth');
      const freshRbacRuntime = await import('@/server/rbacRuntime');
      const freshServices = await import('@/server/services');
      const freshSnapshot = await import('@/server/__tests__/testAppSnapshot');

      const freshCookie = freshEntraAuth.createSignedEntraSessionCookie(
        carysSession.verifiedSession,
      );
      const freshVerified =
        freshEntraAuth.verifySignedEntraSessionCookie(freshCookie)!;
      const freshCarysSession = {
        ...carysSession,
        verifiedSession: freshVerified,
      };

      // 3. Read all three back through the services on the cold-started module graph
      const snapshotAfterColdStart = await freshRbacRuntime.runWithActiveActorSession(
        freshCarysSession,
        () => freshSnapshot.getAppSnapshot('P-000001'),
      );

      // 4. Assert enquiry, quote, and task are unchanged and no clearTenantData ran
      const readBackEnq = snapshotAfterColdStart.enquiries.find(
        (e) => e.id === enquiryId,
      );
      const readBackQuote = snapshotAfterColdStart.quotes.find(
        (q) => q.id === quoteId,
      );
      const readBackTask = snapshotAfterColdStart.tasks.find(
        (t) => t.id === taskId,
      );
      expect(readBackEnq).toBeDefined();
      expect(readBackEnq?.firstName).toBe('ColdStart');
      expect(readBackEnq?.lastName).toBe('EnquirySurvivor');
      expect(readBackQuote).toBeDefined();
      expect(readBackQuote?.prospectName).toBe('R465 ColdStart Quote Prospect');
      expect(readBackTask).toBeDefined();
      expect(readBackTask?.title).toBe('R465 Cold Start Task Title');

      expect(clearIntakeSpy).not.toHaveBeenCalled();
      expect(clearTaskSpy).not.toHaveBeenCalled();
      expect(clearPartySpy).not.toHaveBeenCalled();
      expect(clearMatterSpy).not.toHaveBeenCalled();

      await freshCore.getGlobalTenantPostgresPoolManager().closeAllPools();
    } finally {
      if (savedRuntimeStoreEnv !== undefined) {
        process.env.ONESQUARED_RUNTIME_STORE_PATH = savedRuntimeStoreEnv;
      } else {
        delete process.env.ONESQUARED_RUNTIME_STORE_PATH;
      }
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R466: Two isolated module instances (replicas) sharing one database see Replica A new enquiry, quote, and task straight away without process-level cache', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const carysSession = makeActorSession('P-000001');

    // Load Replica A and Replica B from separate vi.resetModules() module graphs
    vi.resetModules();
    const replicaAEntra = await import('@/server/entraAuth');
    const replicaARbac = await import('@/server/rbacRuntime');
    const replicaAServices = await import('@/server/services');
    const replicaASnapshot = await import('@/server/__tests__/testAppSnapshot');
    const replicaACore = await import('@platform/core');
    const replicaASession = {
      ...carysSession,
      verifiedSession: replicaAEntra.verifySignedEntraSessionCookie(
        replicaAEntra.createSignedEntraSessionCookie(carysSession.verifiedSession),
      )!,
    };

    vi.resetModules();
    for (const key of Object.keys(globalThis)) {
      if (key.startsWith('__oneSquared')) {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    const replicaBEntra = await import('@/server/entraAuth');
    const replicaBRbac = await import('@/server/rbacRuntime');
    const replicaBServices = await import('@/server/services');
    const replicaBSnapshot = await import('@/server/__tests__/testAppSnapshot');
    const replicaBCore = await import('@platform/core');
    const replicaBSession = {
      ...carysSession,
      verifiedSession: replicaBEntra.verifySignedEntraSessionCookie(
        replicaBEntra.createSignedEntraSessionCookie(carysSession.verifiedSession),
      )!,
    };

    try {
      // 1. Replica B reads initial snapshot before Replica A writes
      const snapBInitial = await replicaBRbac.runWithActiveActorSession(
        replicaBSession,
        () => replicaBSnapshot.getAppSnapshot('P-000001'),
      );
      const initialEnqCount = snapBInitial.enquiries.length;
      const initialQuoteCount = snapBInitial.quotes.length;
      const initialTaskCount = snapBInitial.tasks.length;

      // 2. Replica A creates a new enquiry, a new quote, and a new task
      const newEnqFromA = await replicaARbac.runWithActiveActorSession(
        replicaASession,
        () =>
          replicaAServices.saveEnquiryRecord(
            {
              takenById: 'P-000001',
              channelId: 'enquiry_channel.phone',
              firstName: 'ReplicaA',
              lastName: 'ImmediateEnquiry',
              callingOnBehalfOf: '',
              linkedOrganisationId: 'O-000001',
              email: 'replicaa.enquiry@invented.example',
              phone: '020 7946 0466',
              preferredContactMethodId: 'contact_method.email',
              bestTimeToCall: 'Afternoon',
              address: null,
              practiceAreaId: 'practice_area.commercial_property',
              workTypeSubcategoryId: null,
              summary: 'Replica A newly created enquiry',
              notes: 'Replica A newly created enquiry notes.',
              otherPartiesNamed: '',
              urgencyId: 'urgency.normal',
              keyDate: null,
              keyDateLabel: '',
              sourceId: 'record_source.website',
              referrerPersonId: null,
              assignedTeamId: 'TM-000001',
              assignedToId: 'P-000001',
              privacyNoticeGiven: true,
              customFields: {},
            },
            { byId: 'P-000001' },
          ),
      );
      expect(newEnqFromA.errors).toBeUndefined();
      const newEnqId = newEnqFromA.enquiry!.id;

      const newQuoteFromA = await replicaARbac.runWithActiveActorSession(
        replicaASession,
        () =>
          replicaAServices.saveQuoteRecord(
            {
              clientType: 'prospect',
              prospectName: 'Replica A Immediate Prospect',
              prospectEmail: 'replicaa.quote@invented.example',
              practiceAreaId: 'practice_area.commercial_property',
              scope: 'Replica A quote scope',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 3200,
              disbursements: [],
              feeEarnerId: 'P-000001',
            },
            { byId: 'P-000001', markAsSent: true },
          ),
      );
      expect(newQuoteFromA.error).toBeUndefined();
      const newQuoteId = newQuoteFromA.quote!.id;

      const newTaskFromA = await replicaARbac.runWithActiveActorSession(
        replicaASession,
        () =>
          replicaAServices.saveTaskRecord(
            {
              title: 'Replica A Immediate Task',
              description: 'Created on Replica A',
              taskTypeId: 'task_type.general',
              priorityId: 'task_priority.normal',
              status: 'To do',
              dueAt: '2026-12-20',
              assignedPersonId: 'P-000001',
              assignedTeamId: 'TM-000001',
              linkedRecords: [],
            },
            'P-000001',
          ),
      );
      expect(newTaskFromA.error).toBeUndefined();
      const newTaskId = newTaskFromA.task!.id;

      // 3. Instance B sees Instance A's new enquiry, quote, and task straight away
      const snapBAfterA = await replicaBRbac.runWithActiveActorSession(
        replicaBSession,
        () => replicaBSnapshot.getAppSnapshot('P-000001'),
      );
      expect(snapBAfterA.enquiries.some((e) => e.id === newEnqId)).toBe(true);
      expect(snapBAfterA.quotes.some((q) => q.id === newQuoteId)).toBe(true);
      expect(snapBAfterA.tasks.some((t) => t.id === newTaskId)).toBe(true);
      expect(snapBAfterA.enquiries.length).toBeGreaterThan(initialEnqCount);
      expect(snapBAfterA.quotes.length).toBe(initialQuoteCount + 1);
      expect(snapBAfterA.tasks.length).toBeGreaterThan(initialTaskCount);

      // 4. Saving an unrelated enquiry on Replica B does not overwrite or lose Replica A's new enquiry, quote, or task
      const existingEnqInB = snapBInitial.enquiries.find(
        (e) => e.id === 'ENQ-000001',
      )!;
      const updateEnq1FromB = await replicaBRbac.runWithActiveActorSession(
        replicaBSession,
        () =>
          replicaBServices.saveEnquiryRecord(
            {
              ...existingEnqInB,
              summary: 'Replica B Updated ENQ-000001 Summary',
            },
            { id: 'ENQ-000001', byId: 'P-000001' },
          ),
      );
      expect(updateEnq1FromB.errors).toBeUndefined();

      const snapAVerify = await replicaARbac.runWithActiveActorSession(
        replicaASession,
        () => replicaASnapshot.getAppSnapshot('P-000001'),
      );
      expect(snapAVerify.enquiries.some((e) => e.id === newEnqId)).toBe(true);
      expect(snapAVerify.quotes.some((q) => q.id === newQuoteId)).toBe(true);
      expect(snapAVerify.tasks.some((t) => t.id === newTaskId)).toBe(true);
      expect(
        snapAVerify.enquiries.find((e) => e.id === 'ENQ-000001')?.summary,
      ).toBe('Replica B Updated ENQ-000001 Summary');
    } finally {
      await replicaACore.getGlobalTenantPostgresPoolManager().closeAllPools();
      await replicaBCore.getGlobalTenantPostgresPoolManager().closeAllPools();
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R467: Services-level two-tenant test in one process (Model B configuration) interleaves enquiry, quote, and task saves and reads across Tenant A and Tenant B with zero cross-tenant leakage', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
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
    const validatedConfigA = getActiveTenantConfiguration();
    setActiveTenantConfigForTesting(rawConfigB, {});
    const validatedConfigB = getActiveTenantConfiguration();
    setActiveTenantConfigForTesting(null);

    const sessionA = makeActorSession(
      'P-000001',
      ['admin', 'managing_partner', 'partner', 'risk_compliance', 'fee_earner'],
      'tenant-a',
    );
    const sessionB = makeActorSession(
      'P-000001',
      ['admin', 'managing_partner', 'partner', 'risk_compliance', 'fee_earner'],
      'tenant-b',
    );
    const ctxA = makeTenantCtx('tenant-a', 'P-000001');
    const ctxB = makeTenantCtx('tenant-b', 'P-000001');
    const seedStore = loadCommittedSeedStore();

    try {
      await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxA);
      await getTaskWorkflowRepository().clearTenantData(ctxA);
      await getIntakeQuoteRepository().clearTenantData(ctxA);
      await getMatterRepository().clearTenantData(ctxA);
      await getPartyRepository().clearTenantData(ctxA);
      await new TenantAuditRepository().resetNonLiveAuditLog(ctxA);
      await importFirmStoreModulesToPostgres({
        ctx: ctxA,
        tenantConfig: validatedConfigA,
        store: seedStore,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks'],
      });

      await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxB);
      await getTaskWorkflowRepository().clearTenantData(ctxB);
      await getIntakeQuoteRepository().clearTenantData(ctxB);
      await getMatterRepository().clearTenantData(ctxB);
      await getPartyRepository().clearTenantData(ctxB);
      await new TenantAuditRepository().resetNonLiveAuditLog(ctxB);
      await importFirmStoreModulesToPostgres({
        ctx: ctxB,
        tenantConfig: validatedConfigB,
        store: seedStore,
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks'],
      });

      // Step 1: Tenant A saves an enquiry, quote, and task via services
      setActiveTenantConfigForTesting(rawConfigA, {});
      const enqARes = await runWithActiveActorSession(sessionA, () =>
        saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'TenantAOnlyEnqFirst',
            lastName: 'TenantAOnlyEnqLast',
            callingOnBehalfOf: '',
            linkedOrganisationId: 'O-000001',
            email: 'tenanta.enq@invented.example',
            phone: '020 7946 0111',
            preferredContactMethodId: 'contact_method.email',
            bestTimeToCall: 'Morning',
            address: null,
            practiceAreaId: 'practice_area.commercial_property',
            workTypeSubcategoryId: null,
            summary: 'Tenant A Exclusive Enquiry Summary',
            notes: 'Tenant A Exclusive Enquiry Notes.',
            otherPartiesNamed: '',
            urgencyId: 'urgency.normal',
            keyDate: null,
            keyDateLabel: '',
            sourceId: 'record_source.website',
            referrerPersonId: null,
            assignedTeamId: 'TM-000001',
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
            customFields: {},
          },
          { byId: 'P-000001' },
        ),
      );
      expect(enqARes.errors).toBeUndefined();

      const quoteARes = await runWithActiveActorSession(sessionA, () =>
        saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'Tenant A Exclusive Quote Prospect',
            prospectEmail: 'tenanta.quote@invented.example',
            practiceAreaId: 'practice_area.commercial_property',
            scope: 'Tenant A Exclusive Quote Scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 4100,
            disbursements: [],
            feeEarnerId: 'P-000001',
          },
          { byId: 'P-000001', markAsSent: true },
        ),
      );
      expect(quoteARes.error).toBeUndefined();

      const taskARes = await runWithActiveActorSession(sessionA, () =>
        saveTaskRecord(
          {
            title: 'Tenant A Exclusive Task Title',
            description: 'Tenant A Exclusive Task Description',
            taskTypeId: 'task_type.general',
            priorityId: 'task_priority.normal',
            status: 'To do',
            dueAt: '2026-12-22',
            assignedPersonId: 'P-000001',
            assignedTeamId: 'TM-000001',
            linkedRecords: [],
          },
          'P-000001',
        ),
      );
      expect(taskARes.error).toBeUndefined();

      // Step 2: Interleave Tenant B saves in the same process
      setActiveTenantConfigForTesting(rawConfigB, {});
      const enqBRes = await runWithActiveActorSession(sessionB, () =>
        saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'TenantBOnlyEnqFirst',
            lastName: 'TenantBOnlyEnqLast',
            callingOnBehalfOf: '',
            linkedOrganisationId: 'O-000001',
            email: 'tenantb.enq@invented.example',
            phone: '020 7946 0222',
            preferredContactMethodId: 'contact_method.email',
            bestTimeToCall: 'Afternoon',
            address: null,
            practiceAreaId: 'practice_area.commercial_property',
            workTypeSubcategoryId: null,
            summary: 'Tenant B Exclusive Enquiry Summary',
            notes: 'Tenant B Exclusive Enquiry Notes.',
            otherPartiesNamed: '',
            urgencyId: 'urgency.normal',
            keyDate: null,
            keyDateLabel: '',
            sourceId: 'record_source.website',
            referrerPersonId: null,
            assignedTeamId: 'TM-000001',
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
            customFields: {},
          },
          { byId: 'P-000001' },
        ),
      );
      expect(enqBRes.errors).toBeUndefined();

      const quoteBRes = await runWithActiveActorSession(sessionB, () =>
        saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'Tenant B Exclusive Quote Prospect',
            prospectEmail: 'tenantb.quote@invented.example',
            practiceAreaId: 'practice_area.commercial_property',
            scope: 'Tenant B Exclusive Quote Scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 5200,
            disbursements: [],
            feeEarnerId: 'P-000001',
          },
          { byId: 'P-000001', markAsSent: true },
        ),
      );
      expect(quoteBRes.error).toBeUndefined();

      const taskBRes = await runWithActiveActorSession(sessionB, () =>
        saveTaskRecord(
          {
            title: 'Tenant B Exclusive Task Title',
            description: 'Tenant B Exclusive Task Description',
            taskTypeId: 'task_type.general',
            priorityId: 'task_priority.normal',
            status: 'To do',
            dueAt: '2026-12-23',
            assignedPersonId: 'P-000001',
            assignedTeamId: 'TM-000001',
            linkedRecords: [],
          },
          'P-000001',
        ),
      );
      expect(taskBRes.error).toBeUndefined();

      // Step 3: Read Tenant A snapshot & audit and assert positive and negative controls
      setActiveTenantConfigForTesting(rawConfigA, {});
      const snapA = await runWithActiveActorSession(sessionA, () =>
        getAppSnapshot('P-000001'),
      );
      const auditA = await runWithActiveActorSession(sessionA, () =>
        listFirmAuditEntriesPage('P-000001', { limit: 200 }),
      );

      expect(
        snapA.enquiries.some((e) => e.firstName === 'TenantAOnlyEnqFirst'),
      ).toBe(true);
      expect(
        snapA.quotes.some(
          (q) => q.prospectName === 'Tenant A Exclusive Quote Prospect',
        ),
      ).toBe(true);
      expect(
        snapA.tasks.some((t) => t.title === 'Tenant A Exclusive Task Title'),
      ).toBe(true);
      expect(
        auditA.entries.some((a) =>
          String(a.newValue ?? '').includes('Tenant A Exclusive'),
        ),
      ).toBe(true);

      expect(
        snapA.enquiries.some((e) => e.firstName === 'TenantBOnlyEnqFirst'),
      ).toBe(false);
      expect(
        snapA.quotes.some(
          (q) => q.prospectName === 'Tenant B Exclusive Quote Prospect',
        ),
      ).toBe(false);
      expect(
        snapA.tasks.some((t) => t.title === 'Tenant B Exclusive Task Title'),
      ).toBe(false);
      expect(
        auditA.entries.some((a) =>
          String(a.newValue ?? '').includes('Tenant B Exclusive'),
        ),
      ).toBe(false);

      // Step 4: Read Tenant B snapshot & audit and assert positive and negative controls
      setActiveTenantConfigForTesting(rawConfigB, {});
      const snapB = await runWithActiveActorSession(sessionB, () =>
        getAppSnapshot('P-000001'),
      );
      const auditB = await runWithActiveActorSession(sessionB, () =>
        listFirmAuditEntriesPage('P-000001', { limit: 200 }),
      );

      expect(
        snapB.enquiries.some((e) => e.firstName === 'TenantBOnlyEnqFirst'),
      ).toBe(true);
      expect(
        snapB.quotes.some(
          (q) => q.prospectName === 'Tenant B Exclusive Quote Prospect',
        ),
      ).toBe(true);
      expect(
        snapB.tasks.some((t) => t.title === 'Tenant B Exclusive Task Title'),
      ).toBe(true);
      expect(
        auditB.entries.some((a) =>
          String(a.newValue ?? '').includes('Tenant B Exclusive'),
        ),
      ).toBe(true);

      expect(
        snapB.enquiries.some((e) => e.firstName === 'TenantAOnlyEnqFirst'),
      ).toBe(false);
      expect(
        snapB.quotes.some(
          (q) => q.prospectName === 'Tenant A Exclusive Quote Prospect',
        ),
      ).toBe(false);
      expect(
        snapB.tasks.some((t) => t.title === 'Tenant A Exclusive Task Title'),
      ).toBe(false);
      expect(
        auditB.entries.some((a) =>
          String(a.newValue ?? '').includes('Tenant A Exclusive'),
        ),
      ).toBe(false);
    } finally {
      setActiveTenantConfigForTesting(null);
      await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxA);
      await getTaskWorkflowRepository().clearTenantData(ctxA);
      await getIntakeQuoteRepository().clearTenantData(ctxA);
      await getMatterRepository().clearTenantData(ctxA);
      await getPartyRepository().clearTenantData(ctxA);
      await new TenantAuditRepository().resetNonLiveAuditLog(ctxA);
      await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctxB);
      await getTaskWorkflowRepository().clearTenantData(ctxB);
      await getIntakeQuoteRepository().clearTenantData(ctxB);
      await getMatterRepository().clearTenantData(ctxB);
      await getPartyRepository().clearTenantData(ctxB);
      await new TenantAuditRepository().resetNonLiveAuditLog(ctxB);
      await resetAllDemoData('P-000001', testDataResetContext());
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });

  it('R509: blocks assigning restricted-matter tasks to non-permitted users/teams and suppresses notifications, email_outbox, and teams_activity_outbox for non-permitted recipients', async () => {
    const ctx = makeTenantCtx('not-a-law-firm', 'P-000001');
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const matterRepo = getMatterRepository();
      const taskRepo = getTaskWorkflowRepository();
      const outboxRepo = getOutboxRepository();

      // Enable immediate email & Teams delivery in tenant test config override so any leaked notification would hit email_outbox & teams_activity_outbox
      const baseCfg = JSON.parse(
        fs.readFileSync(
          path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
          'utf8',
        ),
      ) as Record<string, unknown>;
      setActiveTenantConfigForTesting(baseCfg, {
        integrations: {
          email: {
            provider: 'dev_catcher',
            senderAddress: 'notifications@notalawfirm.example',
            recipientAllowList: ['@notalawfirm.example'],
            devCatcher: { host: '127.0.0.1', port: 1025, secure: false },
          },
          teams: {
            provider: 'dev_catcher',
            teamsAppId: '76474047-ac1f-49ee-83f3-5a2a58c2b3f8',
            recipientAllowList: ['@notalawfirm.example'],
            devCatcher: { endpointUrl: 'http://127.0.0.1:4125/teams' },
          },
        },
      });

      const activeSession = makeActorSession(
        'P-000001',
        ['partner', 'fee_earner'],
        'not-a-law-firm',
      );
      setTestEntraSessionOverride(activeSession.verifiedSession);

      // P-000002 (unpermitted) and P-000010 (permitted positive control, member of TM-000001) opt into immediate email + Teams
      const hrRepo = getHrAndRbacRepository();
      const partyRepo = getPartyRepository();
      const kdRepo = getKeyDateRepository();
      const allPeopleForR509 = await partyRepo.listAllPeople<TenantPersonRecord & { emails?: Array<{ address: string; isPrimary?: boolean }> }>(ctx);
      const p2Email = allPeopleForR509.find((p) => p.id === 'P-000002')?.emails?.find((e) => e.isPrimary)?.address.toLowerCase();
      const p10Email = allPeopleForR509.find((p) => p.id === 'P-000010')?.emails?.find((e) => e.isPrimary)?.address.toLowerCase();
      expect(p2Email).toBeTruthy();
      expect(p10Email).toBeTruthy();

      const tm1 = await hrRepo.getTeamById(ctx, 'TM-000001');
      expect(tm1?.memberIds).toContain('P-000002');
      expect(tm1?.memberIds).toContain('P-000010');

      for (const pid of ['P-000002', 'P-000010'] as const) {
        await outboxRepo.upsertNotificationPreference(ctx, {
          personId: pid,
          notificationKind: 'task_assigned',
          inAppEnabled: true,
          emailFrequency: 'immediate',
          teamsEnabled: true,
        });
        await outboxRepo.upsertNotificationPreference(ctx, {
          personId: pid,
          notificationKind: 'team_task_arrived',
          inAppEnabled: true,
          emailFrequency: 'immediate',
          teamsEnabled: true,
        });
      }

      const baseMatter = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
        includeRestricted: true,
      }))!;
      const wallMatter: Matter = {
        ...baseMatter,
        id: 'M-R509-WALL-01',
        matterNumber: 'MAT-R509-WALL-01',
        title: 'Confidential R509 Restricted Matter Secret',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001', 'P-000010'],
        isStaffMatter: true,
        hasEthicalWall: true,
        restrictedAccessUserIds: ['P-000001', 'P-000010'],
      };
      await matterRepo.putMatter(ctx, wallMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001', 'P-000010'],
      });

      const emailsBefore = (await outboxRepo.listOutboxRecords(ctx)).length;
      const teamsBefore = (await outboxRepo.listTeamsOutboxRecords(ctx)).length;

      await runWithActiveActorSession(activeSession, async () => {
        // 1. Assigning a restricted-matter task directly to unpermitted P-000002 is refused with FORBIDDEN
        const deniedDirect = await saveTaskRecord(
          {
            title: 'Confidential R509 Direct Assignee Secret',
            dueAt: '2027-02-01',
            assignedPersonId: 'P-000002',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(deniedDirect)).toBe(true);
        expect(deniedDirect.code).toBe('FORBIDDEN');

        // R556: Creating a new task linked only via linkedKeyDateId to a restricted-matter key date MUST also check matter restriction
        await kdRepo.putKeyDate(
          ctx,
          {
            id: 'KD-R556-WALL',
            matterId: wallMatter.id,
            keyDateTypeId: 'limitation',
            category: 'limitation',
            title: 'Confidential R556 Key Date',
            dueDate: '2027-03-01',
            isCritical: true,
            status: 'confirmed',
            source: 'manual',
            teamId: 'TM-000001',
            responsiblePersonIds: ['P-000001'],
            verification: { required: false },
            createdById: 'P-000001',
            createdAt: '2026-11-19T10:00:00.000Z',
            updatedById: 'P-000001',
            updatedAt: '2026-11-19T10:00:00.000Z',
            version: 1,
          },
          { expectedVersion: null },
        );
        const deniedViaKd = await saveTaskRecord(
          {
            title: 'Confidential R556 Linked KeyDate Secret',
            dueAt: '2027-02-01',
            assignedPersonId: 'P-000002',
            linkedKeyDateId: 'KD-R556-WALL',
          } as Parameters<typeof saveTaskRecord>[0],
          'P-000001',
        );
        expect(isActionDenied(deniedViaKd)).toBe(true);
        expect(deniedViaKd.code).toBe('FORBIDDEN');

        // 2. Assigning to a team whose members all lack access to wallMatter is refused
        const adminSession = makeActorSession('P-000004', ['admin'], 'not-a-law-firm');
        const unpermittedTeamRes = await runWithActiveActorSession(adminSession, () =>
          saveTeamRecord(
            {
              name: 'Unpermitted Only Team R509',
              description: 'No permitted members on wallMatter',
              memberIds: ['P-000002', 'P-000006'],
              leadIds: ['P-000002'],
              practiceAreaIds: [],
              active: true,
            },
            'P-000004',
          ),
        );
        expect(unpermittedTeamRes.team?.id).toBeTruthy();

        const deniedTeam = await saveTaskRecord(
          {
            title: 'Confidential R509 Unpermitted Team Secret',
            dueAt: '2027-02-01',
            assignedTeamId: unpermittedTeamRes.team!.id,
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(deniedTeam)).toBe(true);
        expect(deniedTeam.code).toBe('FORBIDDEN');

        // 3. Mixed team assignment (TM-000001 contains unpermitted P-000002 AND permitted P-000010):
        //    saveTaskRecord succeeds, suppresses team_task_arrived for P-000002, and delivers notification + email + Teams outbox to permitted P-000010 (R542)
        const mixedTeamTask = await saveTaskRecord(
          {
            title: 'Confidential R509 Mixed Team Queue Secret',
            dueAt: '2027-02-01',
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(mixedTeamTask.error).toBeUndefined();

        // 3b. Commenting on a restricted-matter task: permitted actor's comment notifies only permitted users,
        //     and even if a legacy task row had unpermitted P-000002 recorded as createdById, task_comment notifications/outbox are suppressed!
        await outboxRepo.upsertNotificationPreference(ctx, {
          personId: 'P-000002',
          notificationKind: 'task_comment',
          inAppEnabled: true,
          emailFrequency: 'immediate',
          teamsEnabled: true,
        });
        const legacyRestrictedTask = {
          ...mixedTeamTask.task!,
          id: 'TSK-R509-LEGACY-COMMENT',
          reference: 'TSK-R509-LEGACY-COMMENT',
          createdById: 'P-000002',
        };
        await taskRepo.putTask(ctx, legacyRestrictedTask);
        const commentRes = await addTaskCommentRecord(
          legacyRestrictedTask.id,
          'Confidential comment secret for R509',
          'P-000001',
        );
        expect(commentRes.error).toBeUndefined();
      });

      const p2NotificationsUnfiltered =
        await taskRepo.listNotificationsForUser<TenantNotificationRecord>(
          ctx,
          'P-000002',
          { includeRestricted: true },
        );
      expect(
        p2NotificationsUnfiltered.some((n) =>
          n.title.includes('Confidential') || n.detail.includes('Confidential'),
        ),
      ).toBe(false);

      // R542 positive control: permitted team member P-000010 received notification + email_outbox + teams_activity_outbox for mixedTeamTask
      const p10Notifications =
        await taskRepo.listNotificationsForUser<TenantNotificationRecord>(
          ctx,
          'P-000010',
          { includeRestricted: true },
        );
      expect(
        p10Notifications.some(
          (n) => n.kind === 'team_task_arrived' && n.detail.includes('Confidential R509 Mixed Team Queue Secret'),
        ),
      ).toBe(true);
      const allOutboxEmails = await outboxRepo.listOutboxRecords(ctx);
      expect(allOutboxEmails.some((r) => (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p2Email))).toBe(false);
      expect(
        allOutboxEmails.slice(emailsBefore).some((r) => (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p10Email)),
      ).toBe(true);
      const allTeamsOutbox = await outboxRepo.listTeamsOutboxRecords(ctx);
      expect(allTeamsOutbox.some((r) => r.recipientPersonId === 'P-000002')).toBe(false);
      expect(allTeamsOutbox.slice(teamsBefore).some((r) => r.recipientPersonId === 'P-000010')).toBe(true);

      // 4. Direct defence-in-depth calls to outbox helpers for a non-permitted recipient must write zero rows
      const forgedEmailItem = await enqueueNotificationEmailIfImmediate(
        ctx,
        {
          id: 'NTF-R509-DEFENSE',
          recipientId: 'P-000002',
          kind: 'task_assigned',
          title: 'Secret Matter Alert R509',
          detail: 'Should never enqueue',
          href: `/matters/${wallMatter.id}`,
          recordId: wallMatter.id,
          matterId: wallMatter.id,
          createdAt: new Date().toISOString(),
          read: false,
          byId: 'P-000001',
        },
        { byId: 'P-000001', drainImmediately: false },
      );
      expect(forgedEmailItem).toBeNull();

      const forgedTeamsItem = await enqueueNotificationTeamsActivityIfEnabled(
        ctx,
        {
          id: 'NTF-R509-DEFENSE-TEAMS',
          recipientId: 'P-000002',
          kind: 'task_assigned',
          title: 'Secret Matter Alert R509',
          detail: 'Should never enqueue',
          href: `/matters/${wallMatter.id}`,
          recordId: wallMatter.id,
          matterId: wallMatter.id,
          createdAt: new Date().toISOString(),
          read: false,
          byId: 'P-000001',
        },
        { byId: 'P-000001', drainImmediately: false },
      );
      expect(forgedTeamsItem).toBeNull();

      expect(
        (await outboxRepo.listOutboxRecords(ctx)).filter((r) =>
          (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p2Email),
        ),
      ).toHaveLength(0);
      expect(
        (await outboxRepo.listTeamsOutboxRecords(ctx)).filter(
          (r) => r.recipientPersonId === 'P-000002',
        ),
      ).toHaveLength(0);
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R543: allows editing and reassigning away an existing restricted task after an assignee loses access, while actually removing cleared assignees', async () => {
    const ctx = makeTenantCtx('not-a-law-firm', 'P-000001');
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const matterRepo = getMatterRepository();
      const baseMatter = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
        includeRestricted: true,
      }))!;
      const wallMatter: Matter = {
        ...baseMatter,
        id: 'M-R543-WALL-01',
        matterNumber: 'MAT-R543-WALL-01',
        title: 'Confidential R543 Restricted Matter',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001', 'P-000002'],
        isStaffMatter: true,
        hasEthicalWall: true,
        restrictedAccessUserIds: ['P-000001', 'P-000002'],
      };
      await matterRepo.putMatter(ctx, wallMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001', 'P-000002'],
      });
      const activeSession = makeActorSession(
        'P-000001',
        ['partner', 'fee_earner'],
        'not-a-law-firm',
      );
      setTestEntraSessionOverride(activeSession.verifiedSession);

      await runWithActiveActorSession(activeSession, async () => {
        const created = await saveTaskRecord(
          {
            title: 'R543 Pre-Revocation Restricted Task',
            dueAt: '2027-02-01',
            assignedPersonId: 'P-000002',
            assignedPersonIds: ['P-000002'],
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(created.task?.id).toBeTruthy();

        // Revoke P-000002's access to wallMatter
        await matterRepo.putMatter(
          ctx,
          { ...wallMatter, teamMemberIds: ['P-000001'], restrictedAccessUserIds: ['P-000001'] },
          { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
        );

        // Editing title while keeping existing assignee succeeds
        const edited = await saveTaskRecord(
          {
            id: created.task!.id,
            title: 'R543 Edited Title Retaining Legacy Assignee',
            dueAt: '2027-02-02',
            assignedPersonId: 'P-000002',
            assignedPersonIds: ['P-000002'],
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(edited)).toBe(false);
        expect(edited.task?.title).toBe('R543 Edited Title Retaining Legacy Assignee');

        // R569: Adding a new inaccessible assignee (P-000006) while keeping legacy assignee P-000002 MUST fail with FORBIDDEN
        const addNewInaccessible = await saveTaskRecord(
          {
            id: created.task!.id,
            title: 'R543 Attempt Add New Inaccessible Assignee',
            dueAt: '2027-02-02',
            assignedPersonId: 'P-000002',
            assignedPersonIds: ['P-000002', 'P-000006'],
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(addNewInaccessible)).toBe(true);
        expect(addNewInaccessible.code).toBe('FORBIDDEN');

        // Reassigning away (clearing person assignees onto mixed-access team TM-000001 — permitted P-000001 alongside unpermitted P-000002) succeeds and removes P-000002
        const cleared = await saveTaskRecord(
          {
            id: created.task!.id,
            title: 'R543 Cleared Assignee Onto Team',
            dueAt: '2027-02-02',
            assignedPersonId: null,
            assignedPersonIds: [],
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(cleared)).toBe(false);
        expect(cleared.task?.assignedPersonId).toBeNull();
        expect(cleared.task?.assignedPersonIds ?? []).not.toContain('P-000002');

        // Re-adding now-inaccessible P-000002 after clearing assignees MUST also fail with FORBIDDEN
        const reAddInaccessible = await saveTaskRecord(
          {
            id: created.task!.id,
            title: 'R543 Attempt Re-Add Inaccessible Assignee',
            dueAt: '2027-02-02',
            assignedPersonId: 'P-000002',
            assignedPersonIds: ['P-000002'],
            assignedTeamId: 'TM-000001',
            linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
          },
          'P-000001',
        );
        expect(isActionDenied(reAddInaccessible)).toBe(true);
        expect(reAddInaccessible.code).toBe('FORBIDDEN');
      });
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R568 & R573: refuses client changes to linkedKeyDateId on existing tasks, checks every key_date in linkedRecords across notifications/digests/visibility/SQL/search, and runs R556 key-date lookup inside the task transaction', async () => {
    const ctx = makeTenantCtx('not-a-law-firm', 'P-000001');
    const matterRepo = getMatterRepository();
    const kdRepo = getKeyDateRepository();
    const taskRepo = getTaskWorkflowRepository();
    const outboxRepo = getOutboxRepository();
    const partyRepo = getPartyRepository();
    const searchRepo = new TenantSearchRepository();
    let getKdSpy: ReturnType<typeof vi.spyOn> | null = null;
    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const baseCfg = JSON.parse(
        fs.readFileSync(
          path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
          'utf8',
        ),
      ) as Record<string, unknown>;
      setActiveTenantConfigForTesting(baseCfg, {
        integrations: {
          email: {
            provider: 'dev_catcher',
            senderAddress: 'notifications@notalawfirm.example',
            recipientAllowList: ['@notalawfirm.example'],
            devCatcher: { host: '127.0.0.1', port: 1025, secure: false },
          },
          teams: {
            provider: 'dev_catcher',
            teamsAppId: '76474047-ac1f-49ee-83f3-5a2a58c2b3f8',
            recipientAllowList: ['@notalawfirm.example'],
            devCatcher: { endpointUrl: 'http://127.0.0.1:4125/teams' },
          },
        },
      });
      const activeCfg = getActiveTenantConfiguration();

      const allPeople = await partyRepo.listAllPeople<
        TenantPersonRecord & { emails?: Array<{ address: string; isPrimary?: boolean }> }
      >(ctx);
      const p2Email = allPeople
        .find((p) => p.id === 'P-000002')
        ?.emails?.find((e) => e.isPrimary)
        ?.address.toLowerCase();
      const p10Email = allPeople
        .find((p) => p.id === 'P-000010')
        ?.emails?.find((e) => e.isPrimary)
        ?.address.toLowerCase();
      expect(p2Email).toBeTruthy();
      expect(p10Email).toBeTruthy();

      for (const pid of ['P-000002', 'P-000010'] as const) {
        for (const kind of [
          'team_task_arrived',
          'task_assigned',
          'task_comment',
        ] as const) {
          await outboxRepo.upsertNotificationPreference(ctx, {
            personId: pid,
            notificationKind: kind,
            inAppEnabled: true,
            emailFrequency: 'immediate',
            teamsEnabled: true,
          });
        }
      }

      const baseMatter = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
        includeRestricted: true,
      }))!;
      const wallMatter: Matter = {
        ...baseMatter,
        id: 'M-R568-WALL-01',
        matterNumber: 'MAT-R568-WALL-01',
        title: 'Confidential R568 Second KeyDate Restricted Matter',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001', 'P-000010'],
        isStaffMatter: true,
        hasEthicalWall: true,
        restrictedAccessUserIds: ['P-000001', 'P-000010'],
      };
      await matterRepo.putMatter(ctx, wallMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001', 'P-000010'],
      });

      const kdOpenId = 'KD-R568-OPEN';
      const kdWallId = 'KD-R568-WALL';
      await kdRepo.putKeyDate(
        ctx,
        {
          id: kdOpenId,
          matterId: 'M-000001',
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Unrestricted First Key Date R568',
          dueDate: '2027-04-01',
          isCritical: false,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds: ['P-000001'],
          verification: { required: false },
          createdById: 'P-000001',
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2026-11-19T10:00:00.000Z',
          version: 1,
        },
        { expectedVersion: null },
      );
      await kdRepo.putKeyDate(
        ctx,
        {
          id: kdWallId,
          matterId: wallMatter.id,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Restricted Second Key Date R568 Secret',
          dueDate: '2027-04-15',
          isCritical: true,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds: ['P-000001', 'P-000010'],
          verification: { required: false },
          createdById: 'P-000001',
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2026-11-19T10:00:00.000Z',
          version: 1,
        },
        { expectedVersion: null },
      );

      const p1Session = makeActorSession(
        'P-000001',
        ['partner', 'fee_earner'],
        'not-a-law-firm',
      );
      setTestEntraSessionOverride(p1Session.verifiedSession);

      // R573 spy: capture transaction state when getKeyDateRepository().getKeyDateById runs inside saveTaskRecord
      const kdLookupTxStates: Array<{
        kdId: string;
        txState: ReturnType<typeof getActiveTenantTransactionState>;
      }> = [];
      const kdRepoForSpy = getKeyDateRepository();
      const origGetKdById = kdRepoForSpy.getKeyDateById.bind(kdRepoForSpy);
      getKdSpy = vi
        .spyOn(kdRepoForSpy, 'getKeyDateById')
        .mockImplementation(async (c, id, viewerId, opts) => {
          kdLookupTxStates.push({
            kdId: id,
            txState: getActiveTenantTransactionState(),
          });
          return origGetKdById(c, id, viewerId, opts);
        });

      const twoKdToken = 'ConfidentialR568TwoKdSecret';
      let kdLockedTaskId = '';
      let twoKdTaskId = '';

      await runWithActiveActorSession(p1Session, async () => {
        // Sub-case A: client cannot pass linkedKeyDateId: null (or change it) to drop a task's key-date link
        const createdKdTask = await saveTaskRecord(
          {
            title: 'R568 Locked KeyDate Task Secret',
            dueAt: '2027-04-15',
            assignedPersonId: 'P-000001',
            linkedKeyDateId: kdWallId,
          },
          'P-000001',
        );
        expect(createdKdTask.task?.id).toBeTruthy();
        kdLockedTaskId = createdKdTask.task!.id;

        // R573: getKeyDateById lookup during saveTaskRecord must have run inside a writable tenant transaction
        const r573Lookup = kdLookupTxStates.find((x) => x.kdId === kdWallId);
        expect(r573Lookup).toBeDefined();
        expect(r573Lookup!.txState).not.toBeNull();
        expect(r573Lookup!.txState!.tenantId).toBe('not-a-law-firm');
        expect(r573Lookup!.txState!.readOnly).toBe(false);

        const unlinkAttempt = await saveTaskRecord(
          {
            id: kdLockedTaskId,
            title: 'R568 Unlink Attempt',
            dueAt: '2027-04-16',
            assignedPersonId: 'P-000001',
            linkedKeyDateId: null,
          },
          'P-000001',
        );
        expect(isActionDenied(unlinkAttempt)).toBe(true);
        expect(unlinkAttempt.code).toBe('FORBIDDEN');

        const swapAttempt = await saveTaskRecord(
          {
            id: kdLockedTaskId,
            title: 'R568 Swap KeyDate Attempt',
            dueAt: '2027-04-16',
            assignedPersonId: 'P-000001',
            linkedKeyDateId: kdOpenId,
          },
          'P-000001',
        );
        expect(isActionDenied(swapAttempt)).toBe(true);
        expect(swapAttempt.code).toBe('FORBIDDEN');

        const persistedAfterRefusal = await taskRepo.getTaskById<Task>(
          ctx,
          kdLockedTaskId,
          { includeRestricted: true },
        );
        expect(persistedAfterRefusal?.linkedKeyDateId).toBe(kdWallId);

        // Editing without specifying linkedKeyDateId (e.g. changing linkedRecords) keeps existing.linkedKeyDateId intact
        const omittedKdEdit = await saveTaskRecord(
          {
            id: kdLockedTaskId,
            title: 'R568 Preserved KeyDate Title',
            dueAt: '2027-04-16',
            assignedPersonId: 'P-000001',
            linkedRecords: [
              { recordType: 'key_date', recordId: kdOpenId },
            ] as unknown as Task['linkedRecords'],
          },
          'P-000001',
        );
        expect(isActionDenied(omittedKdEdit)).toBe(false);
        expect(omittedKdEdit.task?.linkedKeyDateId).toBe(kdWallId);

        // Sub-case B: task with TWO key_date links where the SECOND (kdWallId) is on a restricted matter
        const twoKdRes = await saveTaskRecord(
          {
            title: `${twoKdToken} Dual KeyDate Task`,
            dueAt: '2027-04-15',
            assignedTeamId: 'TM-000001',
            linkedRecords: [
              { recordType: 'key_date', recordId: kdOpenId },
              { recordType: 'key_date', recordId: kdWallId },
            ] as unknown as Task['linkedRecords'],
          },
          'P-000001',
        );
        expect(twoKdRes.error).toBeUndefined();
        expect(twoKdRes.task?.id).toBeTruthy();
        twoKdTaskId = twoKdRes.task!.id;

        // Also exercise unpreloaded addTaskCommentRecord path with two key_date links (legacy createdById: 'P-000002')
        const commentTask = {
          ...twoKdRes.task!,
          id: 'TSK-R568-TWO-KD-COMMENT',
          reference: 'TSK-R568-TWO-KD-COMMENT',
          createdById: 'P-000002',
        };
        await taskRepo.putTask(ctx, commentTask);
        const commentRes = await addTaskCommentRecord(
          commentTask.id,
          `Comment on ${twoKdToken}`,
          'P-000001',
        );
        expect(commentRes.error).toBeUndefined();

        // Direct unpreloaded email & Teams outbox hooks targeting the dual-key-date task for unpermitted P-000002
        const directEmailOutbox = await enqueueNotificationEmailIfImmediate(
          ctx,
          {
            id: 'NTF-R568-UNPRELOADED-EMAIL',
            recipientId: 'P-000002',
            kind: 'task_assigned',
            title: `Direct ${twoKdToken} Notice`,
            detail: 'Should be suppressed by second key_date link',
            href: `/tasks/${twoKdTaskId}`,
            recordId: twoKdTaskId,
            createdAt: new Date().toISOString(),
            read: false,
            byId: 'P-000001',
          },
          { byId: 'P-000001', drainImmediately: false },
        );
        expect(directEmailOutbox).toBeNull();

        const directTeamsOutbox = await enqueueNotificationTeamsActivityIfEnabled(
          ctx,
          {
            id: 'NTF-R568-UNPRELOADED-TEAMS',
            recipientId: 'P-000002',
            kind: 'task_assigned',
            title: `Direct ${twoKdToken} Notice`,
            detail: 'Should be suppressed by second key_date link',
            href: `/tasks/${twoKdTaskId}`,
            recordId: twoKdTaskId,
            createdAt: new Date().toISOString(),
            read: false,
            byId: 'P-000001',
          },
          { byId: 'P-000001', drainImmediately: false },
        );
        expect(directTeamsOutbox).toBeNull();
      });

      // Assert P-000002 received ZERO notifications, email outbox rows, or Teams outbox rows, while P-000010 received the team notification
      const p2Notifs = await taskRepo.listNotificationsForUser<TenantNotificationRecord>(
        ctx,
        'P-000002',
        { includeRestricted: true },
      );
      expect(p2Notifs.some((n) => n.title.includes(twoKdToken) || n.detail.includes(twoKdToken))).toBe(false);

      const p10Notifs = await taskRepo.listNotificationsForUser<TenantNotificationRecord>(
        ctx,
        'P-000010',
        { includeRestricted: true },
      );
      expect(
        p10Notifs.some((n) => n.kind === 'team_task_arrived' && n.detail.includes(twoKdToken)),
      ).toBe(true);

      const allOutboxEmails = await outboxRepo.listOutboxRecords(ctx);
      expect(
        allOutboxEmails.some((r) => (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p2Email)),
      ).toBe(false);
      expect(
        allOutboxEmails.some((r) => (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p10Email)),
      ).toBe(true);

      const allTeamsOutbox = await outboxRepo.listTeamsOutboxRecords(ctx);
      expect(allTeamsOutbox.some((r) => r.recipientPersonId === 'P-000002')).toBe(false);
      expect(allTeamsOutbox.some((r) => r.recipientPersonId === 'P-000010')).toBe(true);

      // Assert snapshot visibility, SQL listVisibleTasks, and Global Search hide twoKdTaskId from P-000002 and show it to P-000001
      const p2Session = makeActorSession('P-000002', ['fee_earner'], 'not-a-law-firm');
      setTestEntraSessionOverride(p2Session.verifiedSession);
      const p2Snap = await runWithActiveActorSession(p2Session, () => getAppSnapshot('P-000002'));
      expect(p2Snap.tasks.some((t) => t.id === twoKdTaskId)).toBe(false);

      setTestEntraSessionOverride(p1Session.verifiedSession);
      const p1Snap = await runWithActiveActorSession(p1Session, () => getAppSnapshot('P-000001'));
      expect(p1Snap.tasks.some((t) => t.id === twoKdTaskId)).toBe(true);

      expect((await taskRepo.listVisibleTasks(ctx, 'P-000002')).some((t) => t.id === twoKdTaskId)).toBe(false);
      expect((await taskRepo.listVisibleTasks(ctx, 'P-000001')).some((t) => t.id === twoKdTaskId)).toBe(true);

      const p2Search = await searchRepo.searchRecords(ctx, {
        query: twoKdToken,
        entityTypes: ['task'],
        actor: {
          actorId: 'P-000002',
          hasRestrictedMatterAccess: false,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: false,
          canViewKeyDates: true,
          permittedDiaryTeamIds: ['TM-000001'],
          canViewRegisters: true,
          canManageUndertakings: true,
        },
      });
      expect(p2Search.hits.some((h) => h.id === twoKdTaskId)).toBe(false);

      const p1Search = await searchRepo.searchRecords(ctx, {
        query: twoKdToken,
        entityTypes: ['task'],
        actor: {
          actorId: 'P-000001',
          hasRestrictedMatterAccess: false,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: false,
          canViewKeyDates: true,
          permittedDiaryTeamIds: ['TM-000001'],
          canViewRegisters: true,
          canManageUndertakings: true,
        },
      });
      expect(p1Search.hits.some((h) => h.id === twoKdTaskId)).toBe(true);

      // Assert extractNotificationMatterIds + executeNotificationDigestsForTenant suppress digest delivery for legacy undigested notifications on twoKdTaskId
      for (const pid of ['P-000002', 'P-000010'] as const) {
        await outboxRepo.upsertNotificationPreference(ctx, {
          personId: pid,
          notificationKind: 'task_assigned',
          inAppEnabled: true,
          emailFrequency: 'daily_digest',
          teamsEnabled: false,
        });
      }
      await taskRepo.putNotification(ctx, {
        id: 'NTF-R568-DIGEST-P2',
        recipientId: 'P-000002',
        kind: 'task_assigned',
        title: `Digest ${twoKdToken} P2 Secret`,
        detail: 'Must be suppressed from P-000002 digest',
        href: `/tasks/${twoKdTaskId}`,
        recordId: twoKdTaskId,
        createdAt: '2026-03-30T06:00:00.000Z',
        read: false,
        byId: 'P-000001',
      });
      await taskRepo.putNotification(ctx, {
        id: 'NTF-R568-DIGEST-P10',
        recipientId: 'P-000010',
        kind: 'task_assigned',
        title: `Digest ${twoKdToken} P10 Allowed`,
        detail: 'Allowed in P-000010 digest',
        href: `/tasks/${twoKdTaskId}`,
        recordId: twoKdTaskId,
        createdAt: '2026-03-30T06:00:00.000Z',
        read: false,
        byId: 'P-000001',
      });

      await getJobRunRepository().clearTenantJobRuns(ctx);
      const digestOutcome = await executeNotificationDigestsForTenant(ctx, {
        tenantConfig: activeCfg,
        now: new Date('2026-03-30T07:00:00.000Z'),
        drainAfterCommit: false,
      });
      expect(digestOutcome.outcome).toBe('executed');
      const emailsAfterDigest = await outboxRepo.listOutboxRecords(ctx);
      expect(
        emailsAfterDigest.some(
          (r) =>
            r.templateKey === 'notification-digest-daily' &&
            (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p2Email),
        ),
      ).toBe(false);
      expect(
        emailsAfterDigest.some(
          (r) =>
            r.templateKey === 'notification-digest-daily' &&
            (r.recipients?.to ?? []).some((e) => e.toLowerCase() === p10Email),
        ),
      ).toBe(true);
    } finally {
      getKdSpy?.mockRestore();
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await getJobRunRepository().clearTenantJobRuns(ctx).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S1-09a (ADR 0044) Cases A-D: Enquiries, Quotes, Tasks, and Sign-offs enforce active barriers over named roles, matter:restricted:access, B1 allow + B2 deny, and pure HR staff matters', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const adminCtx = makeTenantCtx('not-a-law-firm', 'P-000001');
    const matterRepo = getMatterRepository();
    const iqRepo = getIntakeQuoteRepository();
    const twRepo = getTaskWorkflowRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    try {
      const baseMatter = structuredClone(
        loadCommittedSeedStore().matters.find((m) => !m.isStaffMatter)!,
      );
      const barrierMatterId = 'M-S109A-IQT-B1';
      const staffMatterId = 'M-S109A-IQT-S1';

      await matterRepo.putMatter(
        adminCtx,
        {
          ...baseMatter,
          id: barrierMatterId,
          matterNumber: 'NLF-S109A-IQT-B1',
          title: 'S1-09a IQT Barrier Matter',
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
        adminCtx,
        {
          ...baseMatter,
          id: staffMatterId,
          matterNumber: 'NLF-S109A-IQT-S1',
          title: 'S1-09a IQT Staff Matter',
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

      const enqTemplate = structuredClone(loadCommittedSeedStore().enquiries[0]!);
      const barrierEnqId = 'ENQ-S109A-IQT-B1';
      const staffEnqId = 'ENQ-S109A-IQT-S1';
      await iqRepo.putEnquiry(adminCtx, {
        ...enqTemplate,
        id: barrierEnqId,
        convertedMatterId: barrierMatterId,
        createdById: 'P-000002',
        assignedToId: 'P-000002',
        status: 'Converted',
      });
      await iqRepo.putEnquiry(adminCtx, {
        ...enqTemplate,
        id: staffEnqId,
        convertedMatterId: staffMatterId,
        createdById: 'P-000001',
        assignedToId: 'P-000001',
        status: 'Converted',
      });

      const quoteTemplate = structuredClone(loadCommittedSeedStore().quotes[0]!);
      const barrierQuoteId = 'QTE-S109A-IQT-B1';
      const staffQuoteId = 'QTE-S109A-IQT-S1';
      await iqRepo.putQuote(adminCtx, {
        ...quoteTemplate,
        id: barrierQuoteId,
        status: 'Converted',
        convertedMatterId: barrierMatterId,
        linkedEnquiryId: barrierEnqId,
        feeEarnerId: 'P-000002',
        createdById: 'P-000002',
      });
      await iqRepo.putQuote(adminCtx, {
        ...quoteTemplate,
        id: staffQuoteId,
        status: 'Converted',
        convertedMatterId: staffMatterId,
        linkedEnquiryId: staffEnqId,
        feeEarnerId: 'P-000001',
        createdById: 'P-000001',
      });

      const taskTemplate = structuredClone(loadCommittedSeedStore().tasks[0]!);
      const barrierTaskId = 'TSK-S109A-IQT-B1';
      const staffTaskId = 'TSK-S109A-IQT-S1';
      const baseTask: TenantTaskRecord = {
        ...taskTemplate,
        id: barrierTaskId,
        reference: 'TSK-S109A-B1',
        title: 'S1-09a Barrier Task',
        taskTypeId: 'task_type.general',
        priorityId: 'task_priority.normal',
        status: 'To do',
        dueAt: '2026-12-20',
        assignedPersonId: 'P-000002',
        assignedTeamId: 'TM-000001',
        linkedRecords: [{ recordType: 'matter', recordId: barrierMatterId }],
        createdById: 'P-000002',
        updatedById: 'P-000002',
        createdAt: '2026-11-15T10:00:00.000Z',
        updatedAt: '2026-11-15T10:00:00.000Z',
      };
      await twRepo.putTask(adminCtx, baseTask);
      await twRepo.putTask(adminCtx, {
        ...baseTask,
        id: staffTaskId,
        reference: 'TSK-S109A-S1',
        title: 'S1-09a Staff Task',
        assignedPersonId: 'P-000001',
        linkedRecords: [{ recordType: 'matter', recordId: staffMatterId }],
        createdById: 'P-000001',
        updatedById: 'P-000001',
      });

      const regRepo = new TenantRegisterRepository();

      const barrierSoId = 'SO-S109A-IQT-B1';
      const staffSoId = 'SO-S109A-IQT-S1';
      await twRepo.putSignOffs(adminCtx, [
        {
          id: barrierSoId,
          kind: 'bill_request',
          title: 'S1-09a Barrier Sign-off',
          summary: 'Barriered matter sign-off',
          matterId: barrierMatterId,
          requestedById: 'P-000038',
          requestedAt: '2026-11-15T10:00:00.000Z',
          approverRole: 'partner',
          status: 'pending',
        },
        {
          id: staffSoId,
          kind: 'bill_request',
          title: 'S1-09a Staff Sign-off',
          summary: 'Staff matter sign-off',
          matterId: staffMatterId,
          requestedById: 'P-000038',
          requestedAt: '2026-11-15T10:00:00.000Z',
          approverRole: 'partner',
          status: 'pending',
        },
      ]);
      await regRepo.createRegisterRecord(adminCtx, {
        id: barrierSoId,
        registerTypeKey: 'sign_off',
        reference: barrierSoId,
        title: 'S1-09a Barrier Sign-off',
        status: 'pending_approval',
        matterId: barrierMatterId,
        ownerId: 'P-000038',
        assignedApproverId: null,
        fieldValues: {
          signOffKind: 'write_off',
          matterNumber: 'NLF-S109A-IQT-B1',
        },
        createdById: 'P-000038',
      });
      await regRepo.createRegisterRecord(adminCtx, {
        id: staffSoId,
        registerTypeKey: 'sign_off',
        reference: staffSoId,
        title: 'S1-09a Staff Sign-off',
        status: 'pending_approval',
        matterId: staffMatterId,
        ownerId: 'P-000038',
        assignedApproverId: null,
        fieldValues: {
          signOffKind: 'write_off',
          matterNumber: 'NLF-S109A-IQT-S1',
        },
        createdById: 'P-000038',
      });

      await barrierRepo.withTenantTransaction(adminCtx, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, adminCtx, {
          name: 'S1-09a IQT Allow B1',
          reason: 'Allow P-000001 and P-000002',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: barrierMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, adminCtx, {
          name: 'S1-09a IQT Deny B2',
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

      const inspectSurface = async (
        viewerId: string,
        roles: string[],
        hasRestrictedMatterAccess: boolean,
        targetKind: 'barrier' | 'staff',
      ) => {
        const mId = targetKind === 'barrier' ? barrierMatterId : staffMatterId;
        const eId = targetKind === 'barrier' ? barrierEnqId : staffEnqId;
        const qId = targetKind === 'barrier' ? barrierQuoteId : staffQuoteId;
        const tId = targetKind === 'barrier' ? barrierTaskId : staffTaskId;
        const soId = targetKind === 'barrier' ? barrierSoId : staffSoId;

        const vCtx = makeTenantCtx('not-a-law-firm', viewerId, roles);
        const session = makeActorSession(viewerId, roles);
        setTestEntraSessionOverride(session.verifiedSession);

        const [
          enqs,
          enqById,
          quotes,
          quoteById,
          tasks,
          taskById,
          hiddenTaskIds,
          signOffs,
          soById,
          snap,
          soAction,
          taskCreate,
        ] = await Promise.all([
          iqRepo.listVisibleEnquiries(vCtx, viewerId, { hasRestrictedMatterAccess }),
          iqRepo.getEnquiryById(vCtx, eId, { viewerId, hasRestrictedMatterAccess }),
          iqRepo.listVisibleQuotes(vCtx, viewerId, { hasRestrictedMatterAccess }),
          iqRepo.getQuoteById(vCtx, qId, { viewerId, hasRestrictedMatterAccess }),
          twRepo.listVisibleTasks(vCtx, viewerId, { hasRestrictedMatterAccess }),
          twRepo.getTaskById(vCtx, tId, { viewerId, hasRestrictedMatterAccess }),
          twRepo.listHiddenTaskIds(vCtx, viewerId, { hasRestrictedMatterAccess }),
          twRepo.listVisibleSignOffs(vCtx, viewerId, { hasRestrictedMatterAccess }),
          twRepo.getSignOffById(vCtx, soId, { viewerId, hasRestrictedMatterAccess }),
          runWithActiveActorSession(session, () => getAppSnapshot(viewerId)),
          runWithActiveActorSession(session, () => discussSignOff(soId, 'Check note', viewerId)),
          runWithActiveActorSession(session, () =>
            saveTaskRecord(
              {
                title: `Probe ${viewerId} ${targetKind}`,
                dueAt: '2026-12-22',
                assignedPersonId: viewerId,
                assignedTeamId: 'TM-000001',
                linkedRecords: [{ recordType: 'matter', recordId: mId }],
              },
              viewerId,
            ),
          ),
        ]);

        return {
          allVisible:
            enqs.some((e) => e.id === eId) &&
            enqById !== null &&
            quotes.some((q) => q.id === qId) &&
            quoteById !== null &&
            tasks.some((t) => t.id === tId) &&
            taskById !== null &&
            !hiddenTaskIds.includes(tId) &&
            signOffs.some((s) => s.id === soId) &&
            soById !== null &&
            snap.enquiries.some((e) => e.id === eId) &&
            snap.quotes.some((q) => q.id === qId) &&
            snap.tasks.some((t) => t.id === tId) &&
            snap.signOffs.some((s) => s.id === soId),
          allHidden:
            !enqs.some((e) => e.id === eId) &&
            enqById === null &&
            !quotes.some((q) => q.id === qId) &&
            quoteById === null &&
            !tasks.some((t) => t.id === tId) &&
            taskById === null &&
            hiddenTaskIds.includes(tId) &&
            !signOffs.some((s) => s.id === soId) &&
            soById === null &&
            !snap.enquiries.some((e) => e.id === eId) &&
            !snap.quotes.some((q) => q.id === qId) &&
            !snap.tasks.some((t) => t.id === tId) &&
            !snap.signOffs.some((s) => s.id === soId) &&
            isActionDenied(soAction) &&
            isActionDenied(taskCreate),
          soAction,
          taskCreate,
        };
      };

      // Positive control: B1 allow P-000001 sees all four surfaces on barrierMatter and staffMatter
      const p1B = await inspectSurface('P-000001', ['partner', 'fee_earner'], false, 'barrier');
      expect(p1B.allVisible).toBe(true);
      expect(isActionDenied(p1B.soAction)).toBe(false);
      expect(isActionDenied(p1B.taskCreate)).toBe(false);

      // Case A: unlisted fee earner P-000006
      const p6B = await inspectSurface('P-000006', ['fee_earner'], false, 'barrier');
      expect(p6B.allHidden).toBe(true);
      const p6S = await inspectSurface('P-000006', ['fee_earner'], false, 'staff');
      expect(p6S.allHidden).toBe(true);

      // Case B & Case D (pre-barrier): P-000003 (risk_compliance + partner for signOff)
      // blocked on barrierMatter (Case B), visible on pure HR staffMatter (Case D)
      const p3B = await inspectSurface('P-000003', ['risk_compliance', 'partner'], true, 'barrier');
      expect(p3B.allHidden).toBe(true);
      const p3SPre = await inspectSurface('P-000003', ['risk_compliance', 'partner'], true, 'staff');
      expect(p3SPre.allVisible).toBe(true);
      expect(isActionDenied(p3SPre.soAction)).toBe(false);

      // Case C: P-000002 (B1 allow + B2 deny) -> blocked across all four surfaces + write actions
      const p2B = await inspectSurface('P-000002', ['partner', 'fee_earner'], false, 'barrier');
      expect(p2B.allHidden).toBe(true);

      // Case D (post-barrier): place active barrier B3 (allow P-000001) on staffMatter
      await barrierRepo.withTenantTransaction(adminCtx, (tx) =>
        barrierRepo.createBarrierInTx(tx, adminCtx, {
          name: 'S1-09a IQT Staff Wall B3',
          reason: 'Case D blocks P-000003 once barrier active',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: staffMatterId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        }),
      );

      const p3SPost = await inspectSurface('P-000003', ['risk_compliance', 'partner'], true, 'staff');
      expect(p3SPost.allHidden).toBe(true);
      const p1SPost = await inspectSurface('P-000001', ['partner', 'fee_earner'], false, 'staff');
      expect(p1SPost.allVisible).toBe(true);
    } finally {
      setTestEntraSessionOverride(null);
      await barrierRepo.clearTenantData(adminCtx).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S1-09b (ADR 0044) Cases A-D (#45): Client-cascaded enquiries, quotes, and task_linked_records (person, organisation, document) enforce barriers and preserve Case D staff matter', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const adminCtx = makeTenantCtx('not-a-law-firm', 'P-000001');
    const matterRepo = getMatterRepository();
    const partyRepo = getPartyRepository();
    const iqRepo = getIntakeQuoteRepository();
    const twRepo = getTaskWorkflowRepository();
    const docRepo = new TenantDocumentRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    try {
      const store = loadCommittedSeedStore();
      const baseMatter = structuredClone(store.matters.find((m) => !m.isStaffMatter)!);
      const baseOrg = structuredClone(store.organisations[0]!);
      const baseExtPerson = structuredClone(store.people.find((p) => !p.isEmployee)!);

      const openMatterId = 'M-S109B-IQT-OPEN';
      const staffMatterId = 'M-S109B-IQT-STF';
      const walledOrgId = 'O-S109B-IQT-WALLED';
      const walledPersonId = 'P-S109B-IQT-WALLED';
      const docId = 'DOC-S109B-IQT-1';

      await partyRepo.putOrganisation(adminCtx, {
        ...baseOrg,
        id: walledOrgId,
        legalName: 'S1-09b IQT Shielded Client Ltd',
        mergedIntoId: null,
      });
      await partyRepo.putPerson(adminCtx, {
        ...baseExtPerson,
        id: walledPersonId,
        firstName: 'Nerys',
        surname: 'ShieldedIqtPerson',
        isEmployee: false,
        mergedIntoId: null,
      });
      await matterRepo.putMatter(
        adminCtx,
        {
          ...baseMatter,
          id: openMatterId,
          matterNumber: 'NLF-S109B-IQT-OPN',
          title: 'S1-09b IQT Open Matter',
          isStaffMatter: false,
          hasEthicalWall: false,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000002',
          leadFeeEarnerId: 'P-000006',
          teamMemberIds: ['P-000001', 'P-000002', 'P-000006'],
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null },
      );
      await matterRepo.putMatter(
        adminCtx,
        {
          ...baseMatter,
          id: staffMatterId,
          matterNumber: 'NLF-S109B-IQT-STF',
          title: 'S1-09b IQT Pure Staff Matter',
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

      await docRepo.putDocument(adminCtx, {
        tenantId: 'not-a-law-firm',
        id: docId,
        title: 'S1-09b Confidential Generated Advice Note',
        fileName: 's109b-walled-advice.docx',
        documentType: 'letter',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 128,
        fileSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        templateId: 'TPL-LEGACY',
        templateName: 'Template',
        templateVersionId: 'TPLV-LEGACY',
        templateVersionNumber: 1,
        storageProvider: 'local-fs',
        storageKey: 'not-a-law-firm/docs/s109b-iqt-doc.docx',
        externalId: null,
        externalVersion: null,
        generatedByUserId: 'P-000001',
        generatedByName: 'Rhian Morgan',
        generatedAt: '2026-11-15T10:00:00.000Z',
        primaryMatterId: openMatterId,
        primaryClientId: null,
        primaryEnquiryId: null,
        recipientPartyId: null,
        isDeleted: false,
        deletedByUserId: null,
        deletedAt: null,
      });

      const enqTemplate = structuredClone(store.enquiries[0]!);
      const clientOrgEnqId = 'ENQ-S109B-IQT-ORG';
      const clientPerEnqId = 'ENQ-S109B-IQT-PER';
      await iqRepo.putEnquiry(adminCtx, {
        ...enqTemplate,
        id: clientOrgEnqId,
        linkedOrganisationId: walledOrgId,
        linkedPersonId: null,
        convertedMatterId: null,
        createdById: 'P-000002',
        takenById: 'P-000002',
        assignedToId: 'P-000002',
        status: 'New',
      });
      await iqRepo.putEnquiry(adminCtx, {
        ...enqTemplate,
        id: clientPerEnqId,
        linkedOrganisationId: null,
        linkedPersonId: walledPersonId,
        convertedMatterId: null,
        createdById: 'P-000002',
        takenById: 'P-000002',
        assignedToId: 'P-000002',
        status: 'New',
      });

      const quoteTemplate = structuredClone(store.quotes[0]!);
      const clientQuoteId = 'QTE-S109B-IQT-ORG';
      await iqRepo.putQuote(adminCtx, {
        ...quoteTemplate,
        id: clientQuoteId,
        clientType: 'existing',
        linkedOrganisationId: walledOrgId,
        linkedPersonId: null,
        linkedEnquiryId: clientOrgEnqId,
        convertedMatterId: null,
        feeEarnerId: 'P-000002',
        createdById: 'P-000002',
        status: 'Sent',
      });

      const taskTemplate = structuredClone(store.tasks[0]!);
      const perTaskId = 'TSK-S109B-IQT-PER';
      const orgTaskId = 'TSK-S109B-IQT-ORG';
      const docTaskId = 'TSK-S109B-IQT-DOC';
      const staffTaskId = 'TSK-S109B-IQT-STF';
      const makeTask = (
        id: string,
        ref: string,
        title: string,
        linkedRecords: TenantTaskRecord['linkedRecords'],
      ): TenantTaskRecord => ({
        ...taskTemplate,
        id,
        reference: ref,
        title,
        taskTypeId: 'task_type.general',
        priorityId: 'task_priority.normal',
        status: 'To do',
        dueAt: '2026-12-20',
        assignedPersonId: 'P-000002',
        assignedTeamId: 'TM-000001',
        linkedRecords,
        createdById: 'P-000002',
        updatedById: 'P-000002',
        createdAt: '2026-11-15T10:00:00.000Z',
        updatedAt: '2026-11-15T10:00:00.000Z',
      });
      await twRepo.putTask(adminCtx, makeTask(perTaskId, 'TSK-S109B-P', 'Person Linked Task', [{ recordType: 'person', recordId: walledPersonId }]));
      await twRepo.putTask(adminCtx, makeTask(orgTaskId, 'TSK-S109B-O', 'Org Linked Task', [{ recordType: 'organisation', recordId: walledOrgId }]));
      await twRepo.putTask(adminCtx, makeTask(docTaskId, 'TSK-S109B-D', 'Doc Linked Task', [{ recordType: 'document', recordId: docId } as never]));
      await twRepo.putTask(adminCtx, {
        ...makeTask(staffTaskId, 'TSK-S109B-S', 'Case D Staff Task', [{ recordType: 'matter', recordId: staffMatterId }]),
        assignedPersonId: 'P-000001',
        createdById: 'P-000001',
        updatedById: 'P-000001',
      });

      await barrierRepo.withTenantTransaction(adminCtx, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, adminCtx, {
          name: 'S1-09b IQT Multi Wall B1',
          reason: 'Cases A-C allow P1 and P2',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: walledPersonId },
            { targetType: 'organisation', targetId: walledOrgId },
            { targetType: 'document', targetId: docId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, adminCtx, {
          name: 'S1-09b IQT Multi Deny B2',
          reason: 'Case C deny P2 while allowing P1',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: walledPersonId },
            { targetType: 'organisation', targetId: walledOrgId },
            { targetType: 'document', targetId: docId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      });

      const inspectFor = async (
        viewerId: string,
        roles: string[],
        hasRestrictedMatterAccess: boolean,
      ) => {
        const vCtx = makeTenantCtx('not-a-law-firm', viewerId, roles);
        const session = makeActorSession(viewerId, roles);
        setTestEntraSessionOverride(session.verifiedSession);
        const [enqs, enqOrg, enqPer, quotes, quoteById, tasks, tPer, tOrg, tDoc, tStf, hiddenTaskIds, snap] =
          await Promise.all([
            iqRepo.listVisibleEnquiries(vCtx, viewerId, { hasRestrictedMatterAccess }),
            iqRepo.getEnquiryById(vCtx, clientOrgEnqId, { viewerId, hasRestrictedMatterAccess }),
            iqRepo.getEnquiryById(vCtx, clientPerEnqId, { viewerId, hasRestrictedMatterAccess }),
            iqRepo.listVisibleQuotes(vCtx, viewerId, { hasRestrictedMatterAccess }),
            iqRepo.getQuoteById(vCtx, clientQuoteId, { viewerId, hasRestrictedMatterAccess }),
            twRepo.listVisibleTasks(vCtx, viewerId, { hasRestrictedMatterAccess }),
            twRepo.getTaskById(vCtx, perTaskId, { viewerId, hasRestrictedMatterAccess }),
            twRepo.getTaskById(vCtx, orgTaskId, { viewerId, hasRestrictedMatterAccess }),
            twRepo.getTaskById(vCtx, docTaskId, { viewerId, hasRestrictedMatterAccess }),
            twRepo.getTaskById(vCtx, staffTaskId, { viewerId, hasRestrictedMatterAccess }),
            twRepo.listHiddenTaskIds(vCtx, viewerId, { hasRestrictedMatterAccess }),
            runWithActiveActorSession(session, () => getAppSnapshot(viewerId)),
          ]);
        return { enqs, enqOrg, enqPer, quotes, quoteById, tasks, tPer, tOrg, tDoc, tStf, hiddenTaskIds, snap };
      };

      // Positive control: P-000001 sees client-linked enquiries, quote, and person/org/doc tasks + staff task
      const p1 = await inspectFor('P-000001', ['partner'], true);
      expect(p1.enqs.some((e) => e.id === clientOrgEnqId)).toBe(true);
      expect(p1.enqs.some((e) => e.id === clientPerEnqId)).toBe(true);
      expect(p1.enqOrg?.id).toBe(clientOrgEnqId);
      expect(p1.enqPer?.id).toBe(clientPerEnqId);
      expect(p1.quotes.some((q) => q.id === clientQuoteId)).toBe(true);
      expect(p1.quoteById?.id).toBe(clientQuoteId);
      expect(p1.tPer?.id).toBe(perTaskId);
      expect(p1.tOrg?.id).toBe(orgTaskId);
      expect(p1.tDoc?.id).toBe(docTaskId);
      expect(p1.tStf?.id).toBe(staffTaskId);

      // Cases A (P-000006), B (P-000003 oversight), C (P-000002 deny): hide client enquiries/quote & person/org/doc tasks; preserve Case D for P-000003
      for (const [uid, roles, hasRest] of [
        ['P-000006', ['fee_earner'], false],
        ['P-000003', ['risk_compliance'], true],
        ['P-000002', ['partner', 'fee_earner'], false],
      ] as Array<[string, string[], boolean]>) {
        const res = await inspectFor(uid, roles, hasRest);
        expect(res.enqs.some((e) => e.id === clientOrgEnqId || e.id === clientPerEnqId)).toBe(false);
        expect(res.enqOrg).toBeNull();
        expect(res.enqPer).toBeNull();
        expect(res.quotes.some((q) => q.id === clientQuoteId)).toBe(false);
        expect(res.quoteById).toBeNull();
        expect(res.tasks.some((t) => [perTaskId, orgTaskId, docTaskId].includes(t.id))).toBe(false);
        expect(res.tPer).toBeNull();
        expect(res.tOrg).toBeNull();
        expect(res.tDoc).toBeNull();
        expect(res.hiddenTaskIds.includes(perTaskId)).toBe(true);
        expect(res.hiddenTaskIds.includes(orgTaskId)).toBe(true);
        expect(res.hiddenTaskIds.includes(docTaskId)).toBe(true);
        expect(res.snap.enquiries.some((e) => e.id === clientOrgEnqId || e.id === clientPerEnqId)).toBe(false);
        expect(res.snap.quotes.some((q) => q.id === clientQuoteId)).toBe(false);
        expect(res.snap.tasks.some((t) => [perTaskId, orgTaskId, docTaskId].includes(t.id))).toBe(false);
        if (uid === 'P-000003') {
          expect(res.tStf?.id).toBe(staffTaskId);
        } else if (uid === 'P-000006') {
          expect(res.tStf).toBeNull();
        }
      }
    } finally {
      setTestEntraSessionOverride(null);
      await docRepo
        .withTenantTransaction(adminCtx, (tx) =>
          tx.query('DELETE FROM public.documents WHERE tenant_id = $1 AND id = $2', [
            'not-a-law-firm',
            'DOC-S109B-IQT-1',
          ]),
        )
        .catch(() => undefined);
      await barrierRepo.clearTenantData(adminCtx).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R1010: saveQuoteRecord refuses empty and whitespace-only practiceAreaId', async () => {
    const sessionA = makeActorSession('P-000001');
    await runWithActiveActorSession(sessionA, async () => {
      for (const badPracticeAreaId of ['', '   ']) {
        const res = await saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'R1010 Missing Practice Area Prospect',
            prospectEmail: 'r1010@invented.example',
            practiceAreaId: badPracticeAreaId,
            scope: 'Should be rejected for missing practice area',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 950,
            disbursements: [],
            feeEarnerId: 'P-000001',
          },
          { byId: 'P-000001', markAsSent: false },
        );
        expect(res.quote).toBeUndefined();
        expect(res.error).toMatch(/practice area/i);
      }
    });
  });
});
