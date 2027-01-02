import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  LocalTenantStorageProvider,
  SYSTEM_CHASE_ACTOR_ID,
  TenantCorrespondenceRepository,
  TenantDocumentRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type CorrespondenceEntryRecord,
  type DocumentPdfConverter,
  type DocumentStorageProvider,
  type TenantConfiguration,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getEngagementRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import {
  drainPendingCorrespondenceBlobDeletions,
  enqueueClientEmailWithCorrespondenceInTx,
  issueCorrespondenceAttachmentDownloadToken,
  listVisibleCorrespondenceForParent,
  resolveCorrespondenceAttachmentDownload,
  storeCorrespondencePdfBeforeTx,
} from '@/server/correspondenceServices';
import {
  reviseQuoteRecord,
  runEnquiryRetentionAnonymisationForTenant,
  saveQuoteRecord,
  sendEnquiryEmailRecord,
  sendQuoteEmailRecord,
} from '@/server/services';
import {
  loadEnquiryDetailPageData,
  loadMatterDetailPageData,
  loadQuoteDetailPageData,
} from '@/server/pageLoaders';
import {
  createAndSendMoneyOnAccountRequestRecord,
  saveMoneyOnAccountConfigRecord,
} from '@/server/moneyOnAccountServices';
import * as docGenServices from '@/server/documentGenerationServices';
import { sendNonEngagementLetterRecord } from '@/server/engagementServices';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { GET as correspondenceDownloadGET } from '@/app/api/correspondence/download/route';
import { getCorrespondenceDeliveryStatusLabel } from '@/domain/correspondenceLabels';
import type { Enquiry, Matter, Person } from '@/domain/types';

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
    correlationId: `corr-s209a-${tenantId}-${actorId}`,
  });
}

const dummyPdfConverter: DocumentPdfConverter = {
  converterId: 's209a-dummy-pdf',
  async convertDocxToPdf() {
    return new Uint8Array(Buffer.from('%PDF-1.4\n% S2-09a test PDF\n%%EOF\n'));
  },
};

function makeTenantConfigWithEmailDisabled(tenantId: string): TenantConfiguration {
  const base = getActiveTenantConfiguration();
  return {
    ...base,
    tenantId,
    integrations: {
      ...base.integrations,
      email: { provider: 'disabled' as const },
    },
    engagement: {
      ...base.engagement,
      clientCareIntroductoryParagraph: 'Thank you for instructing our firm.',
      clientCareTermsSummary: 'Standard terms summary.',
      clientCareSignatureInstruction: 'Please sign and return.',
    },
    moneyOnAccount: {
      ...base.moneyOnAccount,
      enabled: true,
      paymentReferencePrefix: 'MOA',
      clientAccount: {
        accountName: 'Test Client Account',
        bankName: 'Test Bank',
        sortCode: '12-34-56',
        accountNumber: '12345678',
        iban: '',
        bic: '',
        allowDemoPlaceholderDetails: true,
      },
    },
  } as TenantConfiguration;
}

function setCfg(cfg: TenantConfiguration) {
  setActiveTenantConfigForTesting(cfg as unknown as Record<string, unknown>);
}

async function seedIsolatedTenant(tenantId: string) {
  await provisionPostgresClusterRolesAndDatabases({
    tenants: [{ tenantId, environment: 'test' }],
  });
  const cfg = makeTenantConfigWithEmailDisabled(tenantId);
  setCfg(cfg);
  const ctx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
  const runner = new TenantMigrationRunner();
  await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
  const store = createSeedStore(new Date(), { includeSyntheticEntraOids: true });
  await importFirmStoreModulesToPostgres({
    ctx,
    store,
    clearFirst: true,
    tenantConfig: cfg,
  });
  return { ctx, cfg, store };
}

describe('S2-09a: Permanent correspondence log (ADR 0048, R1155-R1158, R1172-R1178)', () => {
  const tenantA = 's209a-alpha';
  const tenantB = 's209a-bravo';
  let ctxA: TenantContext;
  let ctxB: TenantContext;
  let cfgA: TenantConfiguration;
  let cfgB: TenantConfiguration;
  let tmpStorageDir: string;

  beforeAll(async () => {
    const a = await seedIsolatedTenant(tenantA);
    const b = await seedIsolatedTenant(tenantB);
    ctxA = a.ctx;
    ctxB = b.ctx;
    cfgA = a.cfg;
    cfgB = b.cfg;
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 's209a-blobs-'));
  }, 60_000);

  afterEach(() => {
    setTestActorSession(null);
    setCfg(cfgA);
  });

  it('1. Enforces two-tenant isolation, forged tenant claims ({ ...ctxA, tenantId: ctxB.tenantId }) across all repository methods, tampered IDs, and uniform 404 on GET /api/correspondence/download', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const outboxRepo = new TenantOutboxRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA))[0]!;
    const matterB = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxB))[0]!;

    const storageA = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      environment: 'test',
      tokenSigningKey: 's209a-test-key-alpha',
    });
    const storedPdf = await storeCorrespondencePdfBeforeTx(ctxA, storageA, {
      objectId: 'iso-att-a',
      fileName: 'quote-a.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% Alpha\n%%EOF\n')),
    });
    expect(storedPdf.ok).toBe(true);
    if (!storedPdf.ok) return;

    const entryA = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `s209a-iso-a-${Date.now()}`,
          templateKey: 'enquiry.email',
          recipients: { to: ['client-a@example.test'] },
          subject: 'Alpha Confidential',
          htmlBody: '<p>Alpha body</p>',
          textBody: 'Alpha body',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'general',
          matterId: matterA.id,
          subject: 'Alpha Confidential',
          bodyText: 'Alpha body',
          senderDisplay: 'Partner Alpha',
          recipients: ['client-a@example.test'],
          attachments: [storedPdf.stored.attachmentInput],
        },
      });
      return res.correspondence;
    });
    const attAId = entryA.attachments[0]!.id;

    const allPerms = {
      viewerPersonId: 'P-000001',
      hasRestrictedAccess: true,
      canViewQuotes: true,
      canViewMoneyOnAccount: true,
      canViewFinanceMatter: true,
    };

    // Tenant B cannot see Tenant A's entry even with matterA.id
    expect(
      await corrRepo.listVisibleEntriesForParent(ctxB, {
        parentType: 'matter',
        parentId: matterA.id,
        visibility: allPerms,
      }),
    ).toEqual([]);

    // Forged claim pattern: { ...ctxA, tenantId: ctxB.tenantId } across EVERY repository method
    const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      corrRepo.listVisibleEntriesForParent(forgedCtx, {
        parentType: 'matter',
        parentId: matterB.id,
        visibility: allPerms,
      }),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.listVisibleEntryIds(forgedCtx, [entryA.id], allPerms),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.getVisibleAttachmentById(forgedCtx, {
        attachmentId: attAId,
        visibility: allPerms,
      }),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(corrRepo.listPendingBlobDeletions(forgedCtx)).rejects.toThrow(
      /TENANCY|MISMATCH|INVALID|CROSS/i,
    );
    await expect(
      corrRepo.markBlobDeletionOutcome(forgedCtx, {
        id: 'CORBLOB-fake',
        status: 'deleted',
      }),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.withTenantTransaction(forgedCtx, (tx) =>
        corrRepo.insertAutoOutboxEntryInTx(forgedCtx, tx, {
          outboxId: 'OUT-FORGED',
          outboxTemplateKey: 'enquiry.email',
          category: 'general',
          matterId: matterB.id,
          subject: 'Forged',
          bodyText: 'Forged',
          senderDisplay: 'Forged',
          recipients: ['forged@example.test'],
          loggedById: 'P-000001',
        }),
      ),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.withTenantTransaction(forgedCtx, (tx) =>
        corrRepo.backfillMatterIdForEnquiryInTx(forgedCtx, tx, 'ENQ-FAKE', matterB.id),
      ),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.withTenantTransaction(forgedCtx, (tx) =>
        corrRepo.backfillMatterIdForQuoteInTx(forgedCtx, tx, 'QT-FAKE', matterB.id),
      ),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.withTenantTransaction(forgedCtx, (tx) =>
        corrRepo.repointMergedPartyInTx(forgedCtx, tx, {
          recordType: 'person',
          mergedId: 'P-1',
          survivorId: 'P-2',
        }),
      ),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(
      corrRepo.withTenantTransaction(forgedCtx, (tx) =>
        corrRepo.anonymiseEnquiryCorrespondenceInTx(forgedCtx, tx, {
          enquiryId: 'ENQ-FAKE',
        }),
      ),
    ).rejects.toThrow(/TENANCY|MISMATCH|INVALID|CROSS/i);
    await expect(corrRepo.resetNonLiveCorrespondenceLog(forgedCtx)).rejects.toThrow(
      /TENANCY|MISMATCH|INVALID|CROSS/i,
    );

    // Tampered attachment ID on Tenant B returns null
    expect(
      await corrRepo.getVisibleAttachmentById(ctxB, {
        attachmentId: attAId,
        visibility: allPerms,
      }),
    ).toBeNull();

    // Download route returns uniform 404 for missing, invalid token, and cross-tenant token
    const tokenRes = await issueCorrespondenceAttachmentDownloadToken(
      { attachmentId: attAId },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA, storageProvider: storageA },
    );
    expect(tokenRes.ok).toBe(true);
    if (!tokenRes.ok) return;

    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });
    const dlMissing = await correspondenceDownloadGET(
      new NextRequest('http://localhost/api/correspondence/download'),
      { params: Promise.resolve({}) },
    );
    const dlInvalid = await correspondenceDownloadGET(
      new NextRequest(
        'http://localhost/api/correspondence/download?token=tampered-token',
      ),
      { params: Promise.resolve({}) },
    );
    // R1192: Successful download via GET /api/correspondence/download checks bytes + safe headers
    // and second authorised user gets 404 when reusing User 1's token (STORAGE_TOKEN_ACTOR_MISMATCH).
    const dlStorageSpy = vi
      .spyOn(docGenServices, 'getDocumentStorage')
      .mockReturnValue(storageA);
    try {
      const dlOk = await correspondenceDownloadGET(
        new NextRequest(
          `http://localhost/api/correspondence/download?token=${encodeURIComponent(tokenRes.token)}`,
        ),
        { params: Promise.resolve({}) },
      );
      expect(dlOk.status).toBe(200);
      expect(dlOk.headers.get('content-type')).toBe('application/pdf');
      expect(dlOk.headers.get('content-disposition')).toContain('attachment; filename=');
      expect(dlOk.headers.get('x-content-type-options')).toBe('nosniff');
      expect(dlOk.headers.get('cache-control')).toBe('no-store, max-age=0');
      const dlOkText = Buffer.from(await dlOk.arrayBuffer()).toString('utf8');
      expect(dlOkText).toContain('%PDF-1.4');

      // R1192: Second authorised user who CAN see the entry gets 404 when reusing User 1's token
      const p2Ctx = makeCtx(tenantA, 'P-000002', ['fee_earner', 'partner'], false);
      const p2CanSee = await corrRepo.listVisibleEntriesForParent(p2Ctx, {
        parentType: 'matter',
        parentId: matterA.id,
        visibility: {
          viewerPersonId: 'P-000002',
          hasRestrictedAccess: false,
          canViewQuotes: true,
          canViewMoneyOnAccount: true,
          canViewFinanceMatter: true,
        },
      });
      expect(p2CanSee.some((e) => e.id === entryA.id)).toBe(true);
      setTestActorSession('P-000002', {
        tenantId: tenantA,
        roles: ['fee_earner', 'partner'],
        mfaVerified: false,
      });
      const dlOtherActor = await correspondenceDownloadGET(
        new NextRequest(
          `http://localhost/api/correspondence/download?token=${encodeURIComponent(tokenRes.token)}`,
        ),
        { params: Promise.resolve({}) },
      );
      expect(dlOtherActor.status).toBe(404);
      expect(await dlOtherActor.json()).toEqual({
        ok: false,
        code: 'NOT_FOUND',
        error: 'Attachment not found.',
      });
    } finally {
      dlStorageSpy.mockRestore();
      setTestActorSession(null);
    }
    const crossTenantResolve = await resolveCorrespondenceAttachmentDownload(
      { token: tokenRes.token },
      'P-000001',
      { tenantCtx: ctxB, tenantConfig: cfgB, storageProvider: storageA },
    );
    expect(dlMissing.status).toBe(404);
    expect(dlInvalid.status).toBe(404);
    expect(await dlMissing.json()).toEqual(await dlInvalid.json());
    expect(crossTenantResolve.ok).toBe(false);

    // Outbox still works cleanly for Tenant A
    expect(await outboxRepo.getOutboxRecordById(ctxA, entryA.outboxId!)).toBeTruthy();
  });

  it('2. R1172: database trigger syncs all 7 email_outbox status transitions, retries with error code, clears error on sent, and survives content scrub', async () => {
    setCfg(cfgA);
    const outboxRepo = new TenantOutboxRepository();
    const corrRepo = new TenantCorrespondenceRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA))[0]!;

    const makeLinkedEmail = async (suffix: string) =>
      outboxRepo.withTenantTransaction(ctxA, async (tx) => {
        const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
          outbox: {
            idempotencyKey: `s209a-r1172-${suffix}-${Date.now()}`,
            templateKey: 'enquiry.email',
            recipients: { to: ['sync@example.test'] },
            subject: `Sync ${suffix}`,
            htmlBody: '<p>Sync body</p>',
            textBody: 'Sync body text',
            matterId: matterA.id,
            createdByPersonId: 'P-000001',
            correlationId: ctxA.correlationId,
          },
          correspondence: {
            category: 'general',
            matterId: matterA.id,
            subject: `Sync ${suffix}`,
            bodyText: 'Sync body text',
            senderDisplay: 'Partner',
            recipients: ['sync@example.test'],
          },
        });
        return res;
      });

    const getStatus = async (entryId: string) => {
      const list = await corrRepo.listVisibleEntriesForParent(ctxA, {
        parentType: 'matter',
        parentId: matterA.id,
        visibility: {
          viewerPersonId: 'P-000001',
          hasRestrictedAccess: true,
          canViewQuotes: true,
          canViewMoneyOnAccount: true,
          canViewFinanceMatter: true,
        },
        limit: 500,
      });
      return list.find((e) => e.id === entryId) ?? null;
    };

    // Case A: pending -> sending -> pending (retry w/ error code) -> sending -> sent (error code cleared)
    const a = await makeLinkedEmail('retry-sent');
    expect(a.correspondence.deliveryStatus).toBe('queued');
    expect(getCorrespondenceDeliveryStatusLabel('queued')).toBe('Waiting to be sent');

    const claim1 = await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 });
    const rowA1 = claim1.find((r) => r.id === a.outbox.record.id)!;
    expect(rowA1).toBeTruthy();
    expect((await getStatus(a.correspondence.id))?.deliveryStatus).toBe('sending');

    await outboxRepo.markOutboxAttemptFailed(ctxA, {
      id: rowA1.id,
      claimToken: rowA1.claimToken!,
      error: Object.assign(new Error('SMTP timeout'), { code: 'SMTP_TEMP_TIMEOUT' }),
      maxAttempts: 3,
      failedAt: new Date(Date.now() - 10_000),
    });
    await outboxRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `UPDATE public.email_outbox SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, rowA1.id],
      );
    });
    const afterRetry = await getStatus(a.correspondence.id);
    expect(afterRetry?.deliveryStatus).toBe('queued');
    expect(afterRetry?.deliveryFailureCode).toBe('SMTP_TEMP_TIMEOUT');

    const claim2 = await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 });
    const rowA2 = claim2.find((r) => r.id === a.outbox.record.id)!;
    await outboxRepo.markOutboxSent(ctxA, {
      id: rowA2.id,
      claimToken: rowA2.claimToken!,
      providerMessageId: 'msg-final-ok',
    });
    const afterSent = await getStatus(a.correspondence.id);
    expect(afterSent?.deliveryStatus).toBe('sent');
    expect(afterSent?.deliveryFailureCode).toBeNull();

    // Case B: dropped_allowlist, dropped_barrier, dropped_chase_stopped, failed_permanent
    const bAllow = await makeLinkedEmail('allow');
    const bBarrier = await makeLinkedEmail('barrier');
    const bChase = await makeLinkedEmail('chase');
    const bFail = await makeLinkedEmail('fail');
    const claims = await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 });
    const byId = new Map(claims.map((c) => [c.id, c]));

    await outboxRepo.markOutboxDroppedAllowlist(ctxA, {
      id: bAllow.outbox.record.id,
      claimToken: byId.get(bAllow.outbox.record.id)!.claimToken!,
      reasonCode: 'ALLOWLIST_BLOCKED',
    });
    await outboxRepo.markOutboxDroppedBarrier(ctxA, {
      id: bBarrier.outbox.record.id,
      claimToken: byId.get(bBarrier.outbox.record.id)!.claimToken!,
      reasonCode: 'BARRIER_BLOCKED',
    });
    await outboxRepo.markOutboxDroppedChaseStopped(ctxA, {
      id: bChase.outbox.record.id,
      claimToken: byId.get(bChase.outbox.record.id)!.claimToken!,
      reasonCode: 'CHASE_STOPPED',
    });
    await outboxRepo.markOutboxAttemptFailed(ctxA, {
      id: bFail.outbox.record.id,
      claimToken: byId.get(bFail.outbox.record.id)!.claimToken!,
      error: Object.assign(new Error('Permanent reject'), { code: 'SMTP_PERM_REJECT' }),
      maxAttempts: 3,
      forcePermanent: true,
    });

    expect((await getStatus(bAllow.correspondence.id))?.deliveryStatus).toBe('dropped_allowlist');
    expect((await getStatus(bBarrier.correspondence.id))?.deliveryStatus).toBe('dropped_barrier');
    expect((await getStatus(bChase.correspondence.id))?.deliveryStatus).toBe('dropped_chase_stopped');
    expect((await getStatus(bFail.correspondence.id))?.deliveryStatus).toBe('failed_permanent');
    expect((await getStatus(bFail.correspondence.id))?.deliveryFailureCode).toBe('SMTP_PERM_REJECT');

    // Outbox content scrub must leave the correspondence log intact
    await outboxRepo.scrubExpiredOutboxContent(ctxA, {
      retentionDays: 0,
      now: new Date(Date.now() + 86_400_000),
    });
    const afterScrub = await getStatus(a.correspondence.id);
    expect(afterScrub?.subject).toBe('Sync retry-sent');
    expect(afterScrub?.bodyText).toBe('Sync body text');
    expect(afterScrub?.deliveryStatus).toBe('sent');
  });

  it('3. R1157 & R1178: enforces real legal_secretary RBAC (sees quote & MOA, not costs_update), category matrix, and all 4 barrier/restriction types with positive+negative checks', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const matterRepo = getMatterRepository();
    const allMatters = await matterRepo.listAllMattersUnfiltered<Matter>(ctxA);
    const openMatter = allMatters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!;

    const seedCat = async (
      category: CorrespondenceEntryRecord['category'],
      opts?: { matterId?: string; linkedPersonIds?: string[]; attachment?: CorrespondenceEntryRecord['attachments'][number] },
    ) =>
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
          outbox: {
            idempotencyKey: `s209a-cat-${category}-${Date.now()}-${Math.random()}`,
            templateKey: 'enquiry.email',
            recipients: { to: ['cat@example.test'] },
            subject: `Cat ${category}`,
            htmlBody: '<p>body</p>',
            textBody: 'body',
            matterId: opts?.matterId ?? openMatter.id,
            createdByPersonId: 'P-000001',
            correlationId: ctxA.correlationId,
          },
          correspondence: {
            category,
            matterId: opts?.matterId ?? openMatter.id,
            subject: `Cat ${category}`,
            bodyText: 'body',
            senderDisplay: 'Partner',
            recipients: ['cat@example.test'],
            linkedPersonIds: opts?.linkedPersonIds ?? [],
            ...(opts?.attachment ? { attachments: [opts.attachment] } : {}),
          },
        });
        return res.correspondence;
      });

    const eGeneral = await seedCat('general');
    const eQuote = await seedCat('quote');
    const eMoa = await seedCat('money_on_account');
    const eCosts = await seedCat('costs_update');

    // Real legal secretary (P-000010) sees quote & MOA, NOT costs_update
    const secCtx = makeCtx(tenantA, 'P-000010', ['legal_secretary', 'enquiries_coordinator'], false);
    const realSec = await listVisibleCorrespondenceForParent(ctxA, 'P-000010', {
      parentType: 'matter',
      parentId: openMatter.id,
      tenantConfig: cfgA,
      limit: 500,
    });
    void secCtx;
    const realSecIds = new Set(realSec.entries.map((e) => e.id));
    expect(realSecIds.has(eGeneral.id)).toBe(true);
    expect(realSecIds.has(eQuote.id)).toBe(true);
    expect(realSecIds.has(eMoa.id)).toBe(true);
    expect(realSecIds.has(eCosts.id)).toBe(false);

    // Allowed partner sees all 4
    const partnerIds = new Set(
      (
        await corrRepo.listVisibleEntriesForParent(ctxA, {
          parentType: 'matter',
          parentId: openMatter.id,
          visibility: {
            viewerPersonId: 'P-000001',
            hasRestrictedAccess: true,
            canViewQuotes: true,
            canViewMoneyOnAccount: true,
            canViewFinanceMatter: true,
          },
          limit: 500,
        })
      ).map((e) => e.id),
    );
    expect(partnerIds.has(eGeneral.id)).toBe(true);
    expect(partnerIds.has(eQuote.id)).toBe(true);
    expect(partnerIds.has(eMoa.id)).toBe(true);
    expect(partnerIds.has(eCosts.id)).toBe(true);

    // User without quote:view / money_on_account:view sees only general
    const minIds = new Set(
      (
        await corrRepo.listVisibleEntriesForParent(ctxA, {
          parentType: 'matter',
          parentId: openMatter.id,
          visibility: {
            viewerPersonId: 'P-000005',
            hasRestrictedAccess: false,
            canViewQuotes: false,
            canViewMoneyOnAccount: false,
            canViewFinanceMatter: false,
          },
          limit: 500,
        })
      ).map((e) => e.id),
    );
    expect(minIds.has(eGeneral.id)).toBe(true);
    expect(minIds.has(eQuote.id)).toBe(false);
    expect(minIds.has(eMoa.id)).toBe(false);
    expect(minIds.has(eCosts.id)).toBe(false);

    // (a) Barred matter: allowed principal CAN see, denied principal CANNOT
    const matterForBarrier = allMatters.find(
      (m) => m.id !== openMatter.id && !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const eBarredMatter = await seedCat('general', { matterId: matterForBarrier.id });
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    const bmRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09a Matter Barrier',
            reason: 'Conflict screening',
            targets: [{ targetType: 'matter', targetId: matterForBarrier.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    expect(bmRes.ok).toBe(true);
    expect(
      (
        await listVisibleCorrespondenceForParent(ctxA, 'P-000001', {
          parentType: 'matter',
          parentId: matterForBarrier.id,
          tenantConfig: cfgA,
        })
      ).entries.some((e) => e.id === eBarredMatter.id),
    ).toBe(true);
    expect(
      (
        await listVisibleCorrespondenceForParent(ctxA, 'P-000002', {
          parentType: 'matter',
          parentId: matterForBarrier.id,
          tenantConfig: cfgA,
        })
      ).entries.some((e) => e.id === eBarredMatter.id),
    ).toBe(false);

    // (b) Staff matter with NO barrier: allow-listed member CAN see, non-member CANNOT
    const staffMatterBase = allMatters.find(
      (m) => m.id !== openMatter.id && m.id !== matterForBarrier.id && !m.hasEthicalWall,
    )!;
    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `UPDATE public.matters
            SET is_staff_matter = TRUE,
                has_ethical_wall = FALSE,
                restricted_access_user_ids_json = '["P-000001"]'::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"hasRestrictedAccessUserIds": true}'::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tenantA, staffMatterBase.id],
      );
    });
    const eStaff = await seedCat('general', { matterId: staffMatterBase.id });
    expect(
      (
        await corrRepo.listVisibleEntriesForParent(ctxA, {
          parentType: 'matter',
          parentId: staffMatterBase.id,
          visibility: {
            viewerPersonId: 'P-000001',
            hasRestrictedAccess: false,
            canViewQuotes: true,
            canViewMoneyOnAccount: true,
            canViewFinanceMatter: true,
          },
        })
      ).some((e) => e.id === eStaff.id),
    ).toBe(true);
    expect(
      (
        await corrRepo.listVisibleEntriesForParent(ctxA, {
          parentType: 'matter',
          parentId: staffMatterBase.id,
          visibility: {
            viewerPersonId: 'P-000002',
            hasRestrictedAccess: false,
            canViewQuotes: true,
            canViewMoneyOnAccount: true,
            canViewFinanceMatter: true,
          },
        })
      ).some((e) => e.id === eStaff.id),
    ).toBe(false);

    // (c) Direct client barrier hides entry via linked_person_ids_json
    const nonEmpPerson = (await getPartyRepository().listAllPeople<Person>(ctxA)).find(
      (p) => !p.isEmployee && !p.mergedIntoId,
    )!;
    const eLinkedClient = await seedCat('general', { linkedPersonIds: [nonEmpPerson.id] });
    const cbRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09a Client Barrier',
            reason: 'Conflict screening',
            targets: [{ targetType: 'person', targetId: nonEmpPerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    expect(cbRes.ok).toBe(true);
    expect(
      (
        await listVisibleCorrespondenceForParent(ctxA, 'P-000001', {
          parentType: 'matter',
          parentId: openMatter.id,
          tenantConfig: cfgA,
          limit: 500,
        })
      ).entries.some((e) => e.id === eLinkedClient.id),
    ).toBe(true);
    expect(
      (
        await listVisibleCorrespondenceForParent(ctxA, 'P-000002', {
          parentType: 'matter',
          parentId: openMatter.id,
          tenantConfig: cfgA,
          limit: 500,
        })
      ).entries.some((e) => e.id === eLinkedClient.id),
    ).toBe(false);

    // (d) Barred document_ref attachment: allowed principal sees & downloads, denied principal does NOT
    const docRepo = new TenantDocumentRepository();
    const docId = `DOC-S209A-BAR-${Date.now()}`;
    const docStorage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      environment: 'test',
      tokenSigningKey: 's209a-doc-bar-key',
    });
    const docBlob = await docStorage.putObject(ctxA, {
      category: 'documents',
      objectId: docId,
      fileName: 'barred-letter.pdf',
      contentType: 'application/pdf',
      bytes: new Uint8Array(Buffer.from('%PDF-1.4\n% Barred doc\n%%EOF\n')),
    });
    const nowIso = new Date().toISOString();
    await docRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.document_templates (
           id, tenant_id, code, name, description, category, tags, output_document_type,
           status, created_by_user_id, created_at, updated_at
         ) VALUES ($1, $2, $3, 'Test Tpl', '', 'General', '[]'::jsonb, 'letter', 'Active', 'P-000001', $4::timestamptz, $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPL-S209A-${docId}`, tenantA, `S209A-${Date.now()}`, nowIso],
      );
      await tx.query(
        `INSERT INTO public.document_template_versions (
           id, tenant_id, template_id, version_number, status, storage_provider, blob_key,
           file_name, file_sha256, file_size_bytes, scan_status, created_by_user_id, created_at
         ) VALUES ($1, $2, $3, 1, 'Active', 'local-fs', 'tpl-key', 'tpl.docx', repeat('a', 64), 10, 'clean', 'P-000001', $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPLV-S209A-${docId}`, tenantA, `TPL-S209A-${docId}`, nowIso],
      );
      await docRepo.putDocumentInTx(tx, ctxA, {
        id: docId,
        tenantId: tenantA,
        title: 'Barred Letter',
        fileName: 'barred-letter.pdf',
        documentType: 'letter',
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: docBlob.sizeBytes,
        fileSha256: docBlob.sha256,
        templateId: `TPL-S209A-${docId}`,
        templateName: 'Test Tpl',
        templateVersionId: `TPLV-S209A-${docId}`,
        templateVersionNumber: 1,
        storageProvider: docBlob.storageProvider,
        storageKey: docBlob.blobKey,
        generatedByUserId: 'P-000001',
        generatedByName: 'Partner',
        generatedAt: nowIso,
        primaryMatterId: openMatter.id,
        primaryClientId: openMatter.clientId,
        isDeleted: false,
      });
    });
    const eDocRef = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `s209a-docref-${Date.now()}`,
          templateKey: 'engagement.client_care',
          recipients: { to: ['docref@example.test'] },
          subject: 'Doc Ref Entry',
          htmlBody: '<p>doc</p>',
          textBody: 'doc',
          matterId: openMatter.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'client_care',
          matterId: openMatter.id,
          subject: 'Doc Ref Entry',
          bodyText: 'doc',
          senderDisplay: 'Partner',
          recipients: ['docref@example.test'],
          attachments: [
            {
              storageMode: 'document_ref',
              documentId: docId,
              fileName: 'barred-letter.pdf',
              mimeType: 'application/pdf',
              sizeBytes: docBlob.sizeBytes,
              sha256: docBlob.sha256,
              scanStatus: 'clean',
            },
          ],
        },
      });
      return res.correspondence;
    });
    const docAttId = eDocRef.attachments[0]!.id;
    const dbRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09a Doc Barrier',
            reason: 'Privilege restriction',
            targets: [{ targetType: 'document', targetId: docId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    expect(dbRes.ok).toBe(true);

    const allowedDocList = await listVisibleCorrespondenceForParent(ctxA, 'P-000001', {
      parentType: 'matter',
      parentId: openMatter.id,
      tenantConfig: cfgA,
      limit: 500,
    });
    const deniedDocList = await listVisibleCorrespondenceForParent(ctxA, 'P-000002', {
      parentType: 'matter',
      parentId: openMatter.id,
      tenantConfig: cfgA,
      limit: 500,
    });
    expect(
      allowedDocList.entries.find((e) => e.id === eDocRef.id)?.attachments.map((a) => a.id),
    ).toEqual([docAttId]);
    expect(deniedDocList.entries.find((e) => e.id === eDocRef.id)?.attachments).toEqual([]);
    const deniedTok = await issueCorrespondenceAttachmentDownloadToken(
      { attachmentId: docAttId },
      'P-000002',
      { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner'], false), tenantConfig: cfgA, storageProvider: docStorage },
    );
    expect(deniedTok.ok).toBe(false);
  });

  it('4. R1156 & R1177: permanence triggers block direct UPDATE/DELETE on BOTH entries and attachments as role_tenant_*, rollback refuses with rows, previous-version outbox works with 0036, and live reset refuses', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const outboxRepo = new TenantOutboxRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA))[0]!;

    const entry = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `s209a-perm-${Date.now()}`,
          templateKey: 'enquiry.email',
          recipients: { to: ['perm@example.test'] },
          subject: 'Permanent Subject',
          htmlBody: '<p>Permanent</p>',
          textBody: 'Permanent',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'general',
          matterId: matterA.id,
          subject: 'Permanent Subject',
          bodyText: 'Permanent',
          senderDisplay: 'Partner',
          recipients: ['perm@example.test'],
          attachments: [
            {
              storageMode: 'correspondence_blob',
              storageProvider: 'local-fs',
              storageKey: `tenants/${tenantA}/correspondence/perm/test.pdf`,
              fileName: 'perm.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 32,
              sha256: 'a'.repeat(64),
              scanStatus: 'clean',
            },
          ],
        },
      });
      return res.correspondence;
    });
    const attId = entry.attachments[0]!.id;

    // Direct UPDATE and DELETE on BOTH tables as role_tenant_* must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_entries SET subject = 'Tampered' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, entry.id],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_IMMUTABLE|42501/i);
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_entries SET delivery_status = 'sent' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, entry.id],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_IMMUTABLE|42501/i);
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `DELETE FROM public.correspondence_entries WHERE tenant_id = $1 AND id = $2`,
          [tenantA, entry.id],
        ),
      ),
    ).rejects.toThrow(/permission denied|CORRESPONDENCE_DELETE_FORBIDDEN|42501/i);
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_attachments SET file_name = 'tampered.pdf' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, attId],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_ATTACHMENT_IMMUTABLE|42501/i);
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `DELETE FROM public.correspondence_attachments WHERE tenant_id = $1 AND id = $2`,
          [tenantA, attId],
        ),
      ),
    ).rejects.toThrow(/permission denied|CORRESPONDENCE_ATTACHMENT_DELETE_FORBIDDEN|42501/i);

    // Previous-version compatibility: unlinked email_outbox enqueue/claim/sent works with 0036 in place
    const legacyOut = await outboxRepo.enqueueEmail(ctxA, {
      idempotencyKey: `s209a-legacy-${Date.now()}`,
      templateKey: 'enquiry.email',
      recipients: { to: ['legacy@example.test'] },
      subject: 'Legacy App Version Email',
      htmlBody: '<p>Legacy</p>',
      textBody: 'Legacy',
      createdByPersonId: 'P-000001',
      correlationId: ctxA.correlationId,
    });
    const legacyClaim = (await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 })).find(
      (r) => r.id === legacyOut.record.id,
    )!;
    expect(legacyClaim).toBeTruthy();
    const legacySent = await outboxRepo.markOutboxSent(ctxA, {
      id: legacyClaim.id,
      claimToken: legacyClaim.claimToken!,
      providerMessageId: 'legacy-ok',
    });
    expect(legacySent.updated).toBe(true);

    // 0037 rolls back safely even while rows exist; 0036 rollback refuses while rows exist,
    // then re-up 0037 -> non-live reset -> 0037 & 0036 down -> up (0036, 0037) succeeds.
    const runner = new TenantMigrationRunner();
    expect(await runner.rollbackVersion(ctxA, '0038')).toBe(true);
    expect(await runner.rollbackVersion(ctxA, '0037')).toBe(true);
    await expect(runner.rollbackVersion(ctxA, '0036')).rejects.toThrow(
      /SQLSTATE P0001|ROLLBACK_BLOCKED/i,
    );
    expect((await runner.applyUp(ctxA, CORE_TENANT_MIGRATIONS)).map((m) => m.version)).toEqual([
      '0037',
      '0038',
    ]);
    await corrRepo.resetNonLiveCorrespondenceLog(ctxA);
    expect(await runner.rollbackVersion(ctxA, '0038')).toBe(true);
    expect(await runner.rollbackVersion(ctxA, '0037')).toBe(true);
    expect(await runner.rollbackVersion(ctxA, '0036')).toBe(true);
    expect((await runner.applyUp(ctxA, CORE_TENANT_MIGRATIONS)).map((m) => m.version)).toEqual([
      '0036',
      '0037',
      '0038',
    ]);

    // Live context refused at repository boundary
    const liveCtx = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Live Test',
        email: 'live@example.test',
        tenantId: tenantA,
        roles: ['admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'live',
      correlationId: 'corr-live-guard',
    });
    await expect(corrRepo.resetNonLiveCorrespondenceLog(liveCtx)).rejects.toThrow(
      /LIVE_CORRESPONDENCE_RESET_FORBIDDEN/,
    );
  });

  it('5. R1174, R1175, R1179: anonymisation leaves non-engagement document & dispatch intact, handles local-fs missing vs existing honestly, and isolates per-row delete failures', async () => {
    setCfg(cfgA);
    const diskStorage = new LocalTenantStorageProvider({
      rootDir: tmpStorageDir,
      inMemoryOnly: false,
      environment: 'test',
      tokenSigningKey: 's209a-disk-test-key',
    });
    const intakeRepo = getIntakeQuoteRepository();
    const corrRepo = new TenantCorrespondenceRepository();
    const allEnqs = await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxA);
    const baseEnq = allEnqs.find((e) => !e.convertedMatterId && e.status !== 'Draft')!;
    const oldDate = '2020-01-10T10:00:00.000Z';
    const closeReasons = await getOutboxRepository().withTenantReadTransaction(ctxA, (tx) =>
      tx.query<{ id: string }>(
        `SELECT id FROM public.choice_values WHERE tenant_id = $1 AND list_key = 'enquiry_close_reason' AND label = 'Conflict' LIMIT 1`,
        [tenantA],
      ),
    );
    const closedEnq: Enquiry = {
      ...baseEnq,
      status: 'Declined',
      closeReasonId: closeReasons.rows[0]?.id ?? null,
      receivedAt: oldDate,
      convertedMatterId: null,
      anonymisedAt: null,
      updatedAt: oldDate,
    };
    await intakeRepo.putEnquiry(ctxA, closedEnq);

    // Ensure non-engagement letter works on closedEnq by checking its exact error if refused
    const nonEngRes = await runAsTestActor(
      'P-000001',
      () =>
        sendNonEngagementLetterRecord(
          {
            enquiryId: closedEnq.id,
            recipientEmail: 'declined@example.test',
            recipientName: 'Declined Enquirer',
          },
          'P-000001',
          {
            tenantCtx: ctxA,
            tenantConfig: cfgA,
            pdfConverter: dummyPdfConverter,
            storageProvider: diskStorage,
            drainAfterCommit: false,
          },
        ),
      ctxA,
    );
    expect(nonEngRes.ok, JSON.stringify(nonEngRes)).toBe(true);
    if (!nonEngRes.ok) return;
    const nonEngDocId = nonEngRes.documentId;

    const blobExists = await storeCorrespondencePdfBeforeTx(ctxA, diskStorage, {
      objectId: 'anon-exists',
      fileName: 'exists.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% Exists\n%%EOF\n')),
    });
    const blobMissing = await storeCorrespondencePdfBeforeTx(ctxA, diskStorage, {
      objectId: 'anon-missing',
      fileName: 'missing.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% Missing\n%%EOF\n')),
    });
    expect(blobExists.ok && blobMissing.ok).toBe(true);
    if (!blobExists.ok || !blobMissing.ok) return;
    fs.unlinkSync(path.join(tmpStorageDir, ...blobMissing.stored.storageKey.split('/')));

    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `s209a-anon-1-${Date.now()}`,
          templateKey: 'enquiry.email',
          recipients: { to: ['enq@example.test'] },
          subject: 'Enquirer Personal Name',
          htmlBody: '<p>Sensitive</p>',
          textBody: 'Sensitive',
          enquiryId: closedEnq.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'enquiry',
          enquiryId: closedEnq.id,
          subject: 'Enquirer Personal Name',
          bodyText: 'Sensitive',
          senderDisplay: 'Partner',
          recipients: ['enq@example.test'],
          attachments: [blobExists.stored.attachmentInput, blobMissing.stored.attachmentInput],
        },
      });
    });

    await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: closedEnq.id,
      nowIso: new Date().toISOString(),
    });

    // R1174: non-engagement public.documents row, its file, AND engagement_dispatches stay intact!
    const docAfter = await new TenantDocumentRepository().getDocumentById(ctxA, nonEngDocId, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
    });
    expect(docAfter).toBeTruthy();
    expect(await diskStorage.objectExists(ctxA, { blobKey: docAfter!.storageKey })).toBe(true);
    const dispatchesAfter = await getEngagementRepository().listDispatchesForEnquiry(
      ctxA,
      closedEnq.id,
    );
    expect(dispatchesAfter.length).toBeGreaterThanOrEqual(1);

    // Log entries and attachment file names are scrubbed
    const scrubbedEntries = await corrRepo.listVisibleEntriesForParent(ctxA, {
      parentType: 'enquiry',
      parentId: closedEnq.id,
      visibility: {
        viewerPersonId: 'P-000001',
        hasRestrictedAccess: true,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
    });
    expect(scrubbedEntries.every((e) => e.subject === 'Anonymised correspondence')).toBe(true);
    expect(
      scrubbedEntries.every((e) => e.attachments.every((a) => a.fileName === 'anonymised-attachment')),
    ).toBe(true);

    // Single-row deleteObject failure must not stop sibling deletions
    const flakyStorage: DocumentStorageProvider = {
      providerId: 'local-fs',
      putObject: (c, i) => diskStorage.putObject(c, i),
      getObjectBytes: (c, r) => diskStorage.getObjectBytes(c, r),
      issueScopedDownloadToken: (c, r, t) => diskStorage.issueScopedDownloadToken(c, r, t),
      verifyScopedDownloadToken: (c, t) => diskStorage.verifyScopedDownloadToken(c, t),
      getMalwareScanStatus: (c, k) => diskStorage.getMalwareScanStatus(c, k),
      objectExists: async (c, r) => diskStorage.objectExists(c, r),
      deleteObject: async (c, r) => {
        if (r.blobKey === blobExists.stored.storageKey) {
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        }
        return diskStorage.deleteObject(c, r);
      },
    };
    const flakyDrain = await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: flakyStorage,
      tenantConfig: cfgA,
    });
    expect(flakyDrain.failed).toBe(1);
    expect(flakyDrain.unavailableLocalFs).toBe(1);

    // Retry with real diskStorage succeeds on blobExists and keeps blobMissing as unavailable_local_fs
    const realDrain = await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: diskStorage,
      tenantConfig: cfgA,
    });
    expect(realDrain.deleted).toBe(1);
    expect(realDrain.unavailableLocalFs).toBe(1);
    expect(
      await diskStorage.objectExists(ctxA, { blobKey: blobExists.stored.storageKey }),
    ).toBe(false);

    const adminAnonCtx = makeCtx(tenantA, 'P-000004', ['admin'], true);
    const runOutcome = await runEnquiryRetentionAnonymisationForTenant(adminAnonCtx, {
      triggerSource: 'manual',
      actorId: 'P-000004',
      specificEnquiryId: closedEnq.id,
      tenantConfig: cfgA,
      storageProvider: diskStorage,
    });
    expect(runOutcome.outcome).toBe('executed');
  });

  it('6. R1173: quote storage failure refuses send; repeat send deletes pre-stored duplicate blob', async () => {
    setCfg(cfgA);
    const feeCtx = makeCtx(tenantA, 'P-000002', ['fee_earner'], false);
    const draftRes = await runAsTestActor(
      'P-000002',
      () =>
        saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'Storage Test',
            prospectEmail: 'storage-test@example.test',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Test quote',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 950,
            validUntil: '2027-12-31',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { byId: 'P-000002' },
          { tenantCtx: feeCtx, tenantConfig: cfgA },
        ),
      feeCtx,
    );
    expect(draftRes.quote?.id).toBeTruthy();

    const failingStorage: DocumentStorageProvider = {
      providerId: 'local-fs',
      async putObject() {
        throw new Error('DISK_FULL');
      },
      async getObjectBytes() {
        throw new Error('DISK_FULL');
      },
      async issueScopedDownloadToken() {
        throw new Error('DISK_FULL');
      },
      async verifyScopedDownloadToken() {
        throw new Error('DISK_FULL');
      },
      async deleteObject() {},
      async getMalwareScanStatus() {
        return 'pending';
      },
      async objectExists() {
        return false;
      },
    };
    const failSend = await runAsTestActor(
      'P-000002',
      () =>
        sendQuoteEmailRecord(
          { quoteId: draftRes.quote!.id, idempotencyKey: 'storage-fail-1' },
          'P-000002',
          { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: failingStorage },
        ),
      feeCtx,
    );
    expect(failSend.ok).toBe(false);
    if (!failSend.ok && 'code' in failSend) {
      expect(failSend.code).toBe('CORRESPONDENCE_PDF_STORAGE_FAILED');
    }

    // Repeat send deletes pre-stored duplicate blob
    const putKeys: string[] = [];
    const deletedKeys: string[] = [];
    const memStorage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      environment: 'test',
      tokenSigningKey: 's209a-spy-signing-key-long',
    });
    const spyStorage: DocumentStorageProvider = {
      providerId: 'local-fs',
      putObject: async (c, i) => {
        const res = await memStorage.putObject(c, i);
        putKeys.push(res.blobKey);
        return res;
      },
      getObjectBytes: (c, r) => memStorage.getObjectBytes(c, r),
      issueScopedDownloadToken: (c, r, t) => memStorage.issueScopedDownloadToken(c, r, t),
      verifyScopedDownloadToken: (c, t) => memStorage.verifyScopedDownloadToken(c, t),
      deleteObject: async (c, r) => {
        deletedKeys.push(r.blobKey);
        return memStorage.deleteObject(c, r);
      },
      getMalwareScanStatus: (c, k) => memStorage.getMalwareScanStatus(c, k),
      objectExists: (c, r) => memStorage.objectExists(c, r),
    };
    const first = await runAsTestActor(
      'P-000002',
      () =>
        sendQuoteEmailRecord(
          { quoteId: draftRes.quote!.id, idempotencyKey: 'repeat-key-1' },
          'P-000002',
          { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spyStorage },
        ),
      feeCtx,
    );
    const second = await runAsTestActor(
      'P-000002',
      () =>
        sendQuoteEmailRecord(
          { quoteId: draftRes.quote!.id, idempotencyKey: 'repeat-key-1' },
          'P-000002',
          { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spyStorage },
        ),
      feeCtx,
    );
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.outboxRecord.id).toBe(second.outboxRecord.id);
    // Repeat send deletes pre-stored duplicate blob
    if (putKeys.length === 2) {
      expect(deletedKeys).toContain(putKeys[1]);
    } else {
      expect(putKeys.length).toBe(1);
    }

    // Failed transaction deletes pre-stored orphan blob (R1173)
    const txFailDraft = await runAsTestActor(
      'P-000002',
      () =>
        saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'TX Fail Storage Test',
            prospectEmail: 'tx-fail-storage@example.test',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Test quote for failed TX cleanup',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 975,
            validUntil: '2027-12-31',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { byId: 'P-000002' },
          { tenantCtx: feeCtx, tenantConfig: cfgA },
        ),
      feeCtx,
    );
    expect(txFailDraft.quote?.id).toBeTruthy();
    const putCountBeforeFail = putKeys.length;
    const enqueueSpy = vi
      .spyOn(getOutboxRepository(), 'enqueueEmailInTx')
      .mockRejectedValueOnce(new Error('SIMULATED_TX_FAILURE'));
    try {
      const txFailRes = await runAsTestActor(
        'P-000002',
        () =>
          sendQuoteEmailRecord(
            { quoteId: txFailDraft.quote!.id, idempotencyKey: 'tx-fail-key-1' },
            'P-000002',
            { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spyStorage },
          ),
        feeCtx,
      );
      expect(txFailRes.ok).toBe(false);
      if (!txFailRes.ok && 'code' in txFailRes) {
        expect(txFailRes.code).toBe('INTERNAL_ERROR');
      }
    } finally {
      enqueueSpy.mockRestore();
    }
    expect(putKeys.length).toBe(putCountBeforeFail + 1);
    const failedBlobKey = putKeys[putKeys.length - 1]!;
    expect(deletedKeys).toContain(failedBlobKey);
    expect(
      await memStorage.objectExists(feeCtx, {
        blobKey: failedBlobKey,
      }),
    ).toBe(false);
  });

  it('7. R1178: enquiryId fix, system chase actor, conversion backfill, and party merge repointing', async () => {
    setCfg(cfgA);
    const intakeRepo = getIntakeQuoteRepository();
    const corrRepo = new TenantCorrespondenceRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA))[0]!;
    const enq = (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxA)).find(
      (e) => !e.convertedMatterId && e.status !== 'Draft',
    )!;
    const emailRes = await runAsTestActor(
      'P-000001',
      () =>
        sendEnquiryEmailRecord(
          enq.id,
          {
            to: 'enq-link@example.test',
            subject: 'Enquiry Link Check',
            bodyHtml: '<p>Hello enquiry</p>',
            bodyText: 'Hello enquiry',
          },
          'P-000001',
        ),
      ctxA,
    );
    expect(emailRes.error).toBeUndefined();

    const enqEntries = await corrRepo.listVisibleEntriesForParent(ctxA, {
      parentType: 'enquiry',
      parentId: enq.id,
      visibility: {
        viewerPersonId: 'P-000001',
        hasRestrictedAccess: true,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
    });
    const linked = enqEntries.find((e) => e.subject === 'Enquiry Link Check')!;
    expect(linked.enquiryId).toBe(enq.id);
    const outboxRec = await getOutboxRepository().getOutboxRecordById(ctxA, linked.outboxId!);
    expect(outboxRec?.enquiryId).toBe(enq.id);

    // System chase actor (no FK to people) + firm name sender + backfill + party merge
    const backfillAndMerge = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const chaseEntry = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `s209a-chase-sys-${Date.now()}`,
          templateKey: 'communication.chase.quote.step1',
          recipients: { to: ['chase@example.test'] },
          subject: 'Automated Quote Follow-up',
          htmlBody: '<p>Follow up</p>',
          textBody: 'Follow up',
          enquiryId: enq.id,
          createdByPersonId: null,
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'quote_chase',
          enquiryId: enq.id,
          subject: 'Automated Quote Follow-up',
          bodyText: 'Follow up',
          senderDisplay: cfgA.displayName || 'Law Firm',
          recipients: ['chase@example.test'],
          loggedById: SYSTEM_CHASE_ACTOR_ID,
          linkedPersonIds: ['P-MERGE-OLD'],
        },
      });
      const backfilled = await corrRepo.backfillMatterIdForEnquiryInTx(
        ctxA,
        tx,
        enq.id,
        matterA.id,
      );
      const repointed = await corrRepo.repointMergedPartyInTx(ctxA, tx, {
        recordType: 'person',
        mergedId: 'P-MERGE-OLD',
        survivorId: 'P-MERGE-NEW',
      });
      return { chaseEntry: chaseEntry.correspondence, backfilled, repointed };
    });
    expect(backfillAndMerge.chaseEntry.loggedById).toBe(SYSTEM_CHASE_ACTOR_ID);
    expect(backfillAndMerge.chaseEntry.senderDisplay).toBe(cfgA.displayName || 'Law Firm');
    expect(backfillAndMerge.backfilled).toBeGreaterThanOrEqual(1);
    expect(backfillAndMerge.repointed).toBe(1);
  });

  it('8. R1185: blocks forged content with anonymised_at set on matter entries, enquiry entries, and attachments as role_tenant_*', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const enq: Enquiry = {
      id: `ENQ-R1185-${Date.now()}`,
      reference: `ENQ-R1185-${Date.now()}`,
      status: 'Declined',
      closeReasonId: 'enq_close_reason.conflict_of_interest',
      firstName: 'Test',
      lastName: 'Prospect',
      email: 'r1185@example.test',
      phone: '',
      postcode: '',
      callingOnBehalfOf: '',
      organisationName: '',
      channelId: 'enq_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      workTypeSubcategoryId: '',
      urgencyId: 'urgency.normal',
      assignedTeamId: 'team.corporate',
      assignedToId: 'P-000001',
      takenById: 'P-000001',
      summary: 'R1185 enquiry',
      notes: '',
      privacyNoticeGiven: true,
      receivedAt: '2026-01-01T00:00:00.000Z',
      closedAt: '2026-01-02T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      createdById: 'P-000001',
      updatedById: 'P-000001',
      contactLog: [],
      keyDates: [],
    } as unknown as Enquiry;
    await getIntakeQuoteRepository().putEnquiry(ctxA, enq);

    const suffix = Date.now();
    const seeded = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const mRes = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1185-matter-${suffix}`,
          templateKey: 'engagement.client_care',
          recipients: { to: ['r1185-m@example.test'] },
          subject: 'Matter Original Subject',
          htmlBody: '<p>Matter original</p>',
          textBody: 'Matter original',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'client_care',
          matterId: matterA.id,
          subject: 'Matter Original Subject',
          bodyText: 'Matter original',
          senderDisplay: 'Law Firm',
          recipients: ['r1185-m@example.test'],
          loggedById: 'P-000001',
          attachments: [
            {
              storageMode: 'correspondence_blob',
              storageProvider: 'local-fs',
              storageKey: `tenants/${tenantA}/correspondence/r1185/m-${suffix}.pdf`,
              fileName: 'matter-original.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 12,
              sha256: 'a'.repeat(64),
              scanStatus: 'clean',
            },
          ],
        },
      });
      const eRes = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1185-enq-${suffix}`,
          templateKey: 'enquiry.email',
          recipients: { to: ['r1185-e@example.test'] },
          subject: 'Enquiry Original Subject',
          htmlBody: '<p>Enquiry original</p>',
          textBody: 'Enquiry original',
          enquiryId: enq.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'enquiry',
          enquiryId: enq.id,
          subject: 'Enquiry Original Subject',
          bodyText: 'Enquiry original',
          senderDisplay: 'Law Firm',
          recipients: ['r1185-e@example.test'],
          loggedById: 'P-000001',
          attachments: [
            {
              storageMode: 'correspondence_blob',
              storageProvider: 'local-fs',
              storageKey: `tenants/${tenantA}/correspondence/r1185/e-${suffix}.pdf`,
              fileName: 'enquiry-original.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 12,
              sha256: 'b'.repeat(64),
              scanStatus: 'clean',
            },
          ],
        },
      });
      return {
        matterEntry: mRes.correspondence,
        matterAttId: mRes.correspondence.attachments[0]!.id,
        enqEntry: eRes.correspondence,
        enqAttId: eRes.correspondence.attachments[0]!.id,
      };
    });

    // Forged content with anonymised_at set on a MATTER entry must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_entries
              SET subject = 'FORGED', body_text = 'FORGED', anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.matterEntry.id],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_IMMUTABLE|42501/i);

    // Even exact scrubbed values on a MATTER entry must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_entries
              SET subject = 'Anonymised correspondence',
                  summary = '',
                  body_text = '',
                  sender_display = 'Anonymised',
                  recipients_json = '[]'::jsonb,
                  linked_person_ids_json = '[]'::jsonb,
                  linked_organisation_ids_json = '[]'::jsonb,
                  anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.matterEntry.id],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_IMMUTABLE|42501/i);

    // Forged content with anonymised_at set on an UNCONVERTED ENQUIRY entry must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_entries
              SET subject = 'FORGED', body_text = 'FORGED', anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.enqEntry.id],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_IMMUTABLE|42501/i);

    // Attachment anonymisation before parent entry is anonymised must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_attachments
              SET file_name = 'anonymised-attachment', anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.enqAttId],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_ATTACHMENT_IMMUTABLE|42501/i);

    // Forged attachment file_name with anonymised_at set (before entry anon) must be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_attachments
              SET file_name = 'forged.pdf', anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.matterAttId],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_ATTACHMENT_IMMUTABLE|42501/i);

    // Real scrub on the unconverted enquiry entry works
    const scrubbed = await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: enq.id,
      nowIso: '2027-01-01T12:00:00.000Z',
    });
    expect(scrubbed.scrubbedEntryCount).toBe(1);
    expect(scrubbed.scrubbedAttachmentCount).toBe(1);

    // Forged file_name on attachment AFTER another entry is anonymised must still be refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.correspondence_attachments
              SET file_name = 'forged-after.pdf', anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, seeded.matterAttId],
        ),
      ),
    ).rejects.toThrow(/CORRESPONDENCE_ATTACHMENT_IMMUTABLE|42501/i);
  });

  it('9. R1186: pending blob deletions are drained before unavailable_local_fs and least-attempted rows first', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    await corrRepo.resetNonLiveCorrespondenceLog(ctxA);
    const diskStorage = new LocalTenantStorageProvider({
      rootDir: tmpStorageDir,
      inMemoryOnly: false,
      environment: 'test',
      tokenSigningKey: 's209a-r1186-test-key',
    });
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const targetBlob = await storeCorrespondencePdfBeforeTx(ctxA, diskStorage, {
      objectId: `r1186-target-${Date.now()}`,
      fileName: 'r1186-target.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% R1186\n%%EOF\n')),
    });
    expect(targetBlob.ok).toBe(true);
    if (!targetBlob.ok) return;

    const suffix = Date.now();
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const e = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1186-entry-${suffix}`,
          templateKey: 'engagement.client_care',
          recipients: { to: ['r1186@example.test'] },
          subject: 'R1186 Blob Queue',
          htmlBody: '<p>R1186</p>',
          textBody: 'R1186',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'client_care',
          matterId: matterA.id,
          subject: 'R1186 Blob Queue',
          bodyText: 'R1186',
          senderDisplay: 'Law Firm',
          recipients: ['r1186@example.test'],
          loggedById: 'P-000001',
          attachments: [targetBlob.stored.attachmentInput],
        },
      });
      const attId = e.correspondence.attachments[0]!.id;
      for (let i = 0; i < 100; i += 1) {
        const ts = new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString();
        await tx.query(
          `INSERT INTO public.correspondence_pending_blob_deletions (
             tenant_id, id, entry_id, attachment_id,
             storage_provider, storage_key, reason, status, attempts, created_at
           ) VALUES ($1, $2, $3, $4, 'local-fs', $5, 'enquiry_anonymisation', 'unavailable_local_fs', 1, $6::timestamptz)`,
          [tenantA, `CORBLOB-UNAVAIL-${suffix}-${i}`, e.correspondence.id, attId, `tenant-${tenantA}-test/correspondence/unavail-${i}.pdf`, ts],
        );
      }
      await tx.query(
        `INSERT INTO public.correspondence_pending_blob_deletions (
           tenant_id, id, entry_id, attachment_id,
           storage_provider, storage_key, reason, status, attempts, created_at
         ) VALUES ($1, $2, $3, $4, 'local-fs', $5, 'enquiry_anonymisation', 'pending', 0, $6::timestamptz)`,
        [tenantA, `CORBLOB-TARGET-${suffix}`, e.correspondence.id, attId, targetBlob.stored.storageKey, new Date(Date.UTC(2026, 6, 1)).toISOString()],
      );
    });

    // Part A: newer pending file MUST be deleted on the FIRST run despite 100 older unavailable_local_fs rows
    await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: diskStorage,
      tenantConfig: cfgA,
      limit: 100,
    });
    expect(await diskStorage.objectExists(ctxA, { blobKey: targetBlob.stored.storageKey })).toBe(false);

    // Part B: 100 older failing pending rows + 1 newer good pending row -> reached by the SECOND run
    await corrRepo.resetNonLiveCorrespondenceLog(ctxA);
    const targetBlob2 = await storeCorrespondencePdfBeforeTx(ctxA, diskStorage, {
      objectId: `r1186-target2-${Date.now()}`,
      fileName: 'r1186-target2.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% R1186-2\n%%EOF\n')),
    });
    expect(targetBlob2.ok).toBe(true);
    if (!targetBlob2.ok) return;

    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const e2 = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1186-entry2-${suffix}`,
          templateKey: 'engagement.client_care',
          recipients: { to: ['r1186-2@example.test'] },
          subject: 'R1186 Failing Pending Queue',
          htmlBody: '<p>R1186-2</p>',
          textBody: 'R1186-2',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'client_care',
          matterId: matterA.id,
          subject: 'R1186 Failing Pending Queue',
          bodyText: 'R1186-2',
          senderDisplay: 'Law Firm',
          recipients: ['r1186-2@example.test'],
          loggedById: 'P-000001',
          attachments: [targetBlob2.stored.attachmentInput],
        },
      });
      const attId2 = e2.correspondence.attachments[0]!.id;
      for (let i = 0; i < 100; i += 1) {
        const ts = new Date(Date.UTC(2025, 1, 1, 0, i)).toISOString();
        await tx.query(
          `INSERT INTO public.correspondence_pending_blob_deletions (
             tenant_id, id, entry_id, attachment_id,
             storage_provider, storage_key, reason, status, attempts, created_at
           ) VALUES ($1, $2, $3, $4, 'local-fs', $5, 'enquiry_anonymisation', 'pending', 0, $6::timestamptz)`,
          [tenantA, `CORBLOB-FAIL-${suffix}-${i}`, e2.correspondence.id, attId2, `tenant-${tenantA}-test/correspondence/fail-${i}.pdf`, ts],
        );
      }
      await tx.query(
        `INSERT INTO public.correspondence_pending_blob_deletions (
           tenant_id, id, entry_id, attachment_id,
           storage_provider, storage_key, reason, status, attempts, created_at
         ) VALUES ($1, $2, $3, $4, 'local-fs', $5, 'enquiry_anonymisation', 'pending', 0, $6::timestamptz)`,
        [tenantA, `CORBLOB-TARGET2-${suffix}`, e2.correspondence.id, attId2, targetBlob2.stored.storageKey, new Date(Date.UTC(2026, 6, 2)).toISOString()],
      );
    });

    const flakyStorage: DocumentStorageProvider = {
      providerId: 'local-fs',
      putObject: (c, i) => diskStorage.putObject(c, i),
      getObjectBytes: (c, r) => diskStorage.getObjectBytes(c, r),
      issueScopedDownloadToken: (c, r, t) => diskStorage.issueScopedDownloadToken(c, r, t),
      verifyScopedDownloadToken: (c, t) => diskStorage.verifyScopedDownloadToken(c, t),
      getMalwareScanStatus: (c, k) => diskStorage.getMalwareScanStatus(c, k),
      objectExists: async (c, r) => {
        if (r.blobKey.includes('/fail-')) return true;
        return diskStorage.objectExists(c, r);
      },
      deleteObject: async (c, r) => {
        if (r.blobKey.includes('/fail-')) {
          throw new Error('SIMULATED_DELETE_FAILURE');
        }
        return diskStorage.deleteObject(c, r);
      },
    };

    await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: flakyStorage,
      tenantConfig: cfgA,
      limit: 100,
    });
    await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: flakyStorage,
      tenantConfig: cfgA,
      limit: 100,
    });
    expect(await diskStorage.objectExists(ctxA, { blobKey: targetBlob2.stored.storageKey })).toBe(false);
  });

  it('10. R1187: drain does not open storage with zero pending rows, and anonymisation succeeds when storage cannot be opened', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    await corrRepo.resetNonLiveCorrespondenceLog(ctxA);

    // Part A: zero pending rows -> storage factory is never called and drain returns cleanly
    const storageSpy = vi
      .spyOn(docGenServices, 'getDocumentStorage')
      .mockImplementation(() => {
        throw new Error('STORAGE_PROVIDER_NOT_SUPPORTED');
      });
    try {
      const emptyDrain = await drainPendingCorrespondenceBlobDeletions(ctxA, {
        tenantConfig: cfgA,
      });
      expect(emptyDrain).toEqual({
        processed: 0,
        deleted: 0,
        unavailableLocalFs: 0,
        failed: 0,
      });
      expect(storageSpy).not.toHaveBeenCalled();
    } finally {
      storageSpy.mockRestore();
    }

    // Part B: eligible closed enquiry with a correspondence PDF -> anonymisation reports executed
    // even when storage cannot be opened; row stays pending; next run deletes file cleanly.
    const diskStorage = new LocalTenantStorageProvider({
      rootDir: tmpStorageDir,
      inMemoryOnly: false,
      environment: 'test',
      tokenSigningKey: 's209a-r1187-test-key',
    });
    const pdf = await storeCorrespondencePdfBeforeTx(ctxA, diskStorage, {
      objectId: `r1187-pdf-${Date.now()}`,
      fileName: 'r1187.pdf',
      pdfBytes: new Uint8Array(Buffer.from('%PDF-1.4\n% R1187\n%%EOF\n')),
    });
    expect(pdf.ok).toBe(true);
    if (!pdf.ok) return;

    const intakeRepo = getIntakeQuoteRepository();
    const enqId = `ENQ-R1187-${Date.now()}`;
    const oldDate = '2020-01-10T10:00:00.000Z';
    const closeReasons = await getOutboxRepository().withTenantReadTransaction(ctxA, (tx) =>
      tx.query<{ id: string }>(
        `SELECT id FROM public.choice_values WHERE tenant_id = $1 AND list_key = 'enquiry_close_reason' AND label = 'Conflict' LIMIT 1`,
        [tenantA],
      ),
    );
    await intakeRepo.putEnquiry(ctxA, {
      id: enqId,
      reference: enqId,
      status: 'Declined',
      closeReasonId: closeReasons.rows[0]?.id ?? null,
      firstName: 'Old',
      lastName: 'Prospect',
      email: 'r1187@example.test',
      phone: '',
      postcode: '',
      callingOnBehalfOf: '',
      organisationName: '',
      channelId: 'enq_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      workTypeSubcategoryId: '',
      urgencyId: 'urgency.normal',
      assignedTeamId: 'team.corporate',
      assignedToId: 'P-000001',
      takenById: 'P-000001',
      summary: 'Old enquiry',
      notes: '',
      privacyNoticeGiven: true,
      receivedAt: oldDate,
      closedAt: oldDate,
      convertedMatterId: null,
      anonymisedAt: null,
      createdAt: oldDate,
      updatedAt: oldDate,
      createdById: 'P-000001',
      updatedById: 'P-000001',
      contactLog: [],
      keyDates: [],
    } as unknown as Enquiry);

    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1187-out-${Date.now()}`,
          templateKey: 'enquiry.email',
          recipients: { to: ['r1187@example.test'] },
          subject: 'R1187 Enquiry Email',
          htmlBody: '<p>R1187</p>',
          textBody: 'R1187',
          enquiryId: enqId,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'enquiry',
          enquiryId: enqId,
          subject: 'R1187 Enquiry Email',
          bodyText: 'R1187',
          senderDisplay: 'Law Firm',
          recipients: ['r1187@example.test'],
          loggedById: 'P-000001',
          attachments: [pdf.stored.attachmentInput],
        },
      });
    });

    const failingStorageSpy = vi
      .spyOn(docGenServices, 'getDocumentStorage')
      .mockImplementation(() => {
        throw new Error('STORAGE_PROVIDER_NOT_SUPPORTED');
      });
    try {
      const outcome = await runEnquiryRetentionAnonymisationForTenant(ctxA, {
        triggerSource: 'manual',
        actorId: 'P-000001',
        specificEnquiryId: enqId,
        tenantConfig: cfgA,
      });
      expect(outcome.outcome).toBe('executed');
      if (outcome.outcome === 'executed') {
        expect(outcome.result.anonymisedCount).toBe(1);
      }
    } finally {
      failingStorageSpy.mockRestore();
    }

    const stillPending = await corrRepo.listPendingBlobDeletions(ctxA, 100);
    const matchingRow = stillPending.find((r) => r.storageKey === pdf.stored.storageKey);
    expect(matchingRow?.status).toBe('pending');
    expect(await diskStorage.objectExists(ctxA, { blobKey: pdf.stored.storageKey })).toBe(true);

    // Next run with a working store deletes the file cleanly
    const recoverDrain = await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage: diskStorage,
      tenantConfig: cfgA,
    });
    expect(recoverDrain.deleted).toBeGreaterThanOrEqual(1);
    expect(await diskStorage.objectExists(ctxA, { blobKey: pdf.stored.storageKey })).toBe(false);
  });

  it('11. R1188: emails from a converted enquiry or a quote linked to one appear on the matter and inherit matter barriers', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall && Boolean(m.clientId),
    )!;
    const suffix = Date.now();
    const convertedEnqId = `ENQ-R1188-${suffix}`;
    await intakeRepo.putEnquiry(ctxA, {
      id: convertedEnqId,
      reference: convertedEnqId,
      status: 'Converted',
      firstName: 'Converted',
      lastName: 'Client',
      email: 'r1188-enq@example.test',
      phone: '',
      postcode: '',
      callingOnBehalfOf: '',
      organisationName: '',
      channelId: 'enq_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      workTypeSubcategoryId: '',
      urgencyId: 'urgency.normal',
      assignedTeamId: 'team.corporate',
      assignedToId: 'P-000001',
      takenById: 'P-000001',
      summary: 'Already converted',
      notes: '',
      privacyNoticeGiven: true,
      receivedAt: '2026-01-01T00:00:00.000Z',
      convertedMatterId: matterA.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      createdById: 'P-000001',
      updatedById: 'P-000001',
      contactLog: [],
      keyDates: [],
    } as unknown as Enquiry);

    // 1. Send email from already-converted enquiry
    const enqSend = await runAsTestActor(
      'P-000001',
      () =>
        sendEnquiryEmailRecord(
          convertedEnqId,
          {
            to: 'r1188-enq@example.test',
            subject: `Post-conversion Enquiry ${suffix}`,
            bodyHtml: '<p>Hello from converted enquiry</p>',
            bodyText: 'Hello from converted enquiry',
            submissionId: `r1188-enq-send-${suffix}`,
          },
          'P-000001',
        ),
      ctxA,
    );
    expect(enqSend.error).toBeUndefined();

    // 2. Create & send quote linked to the converted enquiry (convertedMatterId = null)
    const draftQuote = await runAsTestActor(
      'P-000001',
      () =>
        saveQuoteRecord(
          {
            linkedEnquiryId: convertedEnqId,
            clientType: 'prospect',
            prospectName: 'Converted Prospect',
            prospectEmail: 'r1188-quote@example.test',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Post-conversion quote scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1200,
            validUntil: '2027-12-31',
            feeEarnerId: 'P-000001',
            followUpAfterDays: 7,
          },
          { byId: 'P-000001' },
          { tenantCtx: ctxA, tenantConfig: cfgA },
        ),
      ctxA,
    );
    expect(draftQuote.quote?.id).toBeTruthy();
    const quoteStorage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      environment: 'test',
      tokenSigningKey: 's209a-r1188-quote-key',
    });
    const quoteSend = await runAsTestActor(
      'P-000001',
      () =>
        sendQuoteEmailRecord(
          { quoteId: draftQuote.quote!.id, idempotencyKey: `r1188-q-send-${suffix}` },
          'P-000001',
          { tenantCtx: ctxA, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: quoteStorage },
        ),
      ctxA,
    );
    expect(quoteSend.ok, JSON.stringify(quoteSend)).toBe(true);
    if (!quoteSend.ok) return;

    // Both entries appear on the matter and inherit matter linked client ID
    const matterEntries = await corrRepo.listVisibleEntriesForParent(ctxA, {
      parentType: 'matter',
      parentId: matterA.id,
      visibility: {
        viewerPersonId: 'P-000001',
        hasRestrictedAccess: true,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
      limit: 200,
    });
    const enqEntry = matterEntries.find((e) => e.subject === `Post-conversion Enquiry ${suffix}`);
    const qEntry = matterEntries.find((e) => e.quoteId === draftQuote.quote!.id);
    expect(enqEntry?.matterId).toBe(matterA.id);
    expect(qEntry?.matterId).toBe(matterA.id);
    const combinedParties = (entry: CorrespondenceEntryRecord) => [
      ...entry.linkedPersonIds,
      ...entry.linkedOrganisationIds,
    ];
    expect(combinedParties(enqEntry!)).toContain(matterA.clientId);
    expect(combinedParties(qEntry!)).toContain(matterA.clientId);

    // Outbox matter_id was NOT changed by R1188
    const enqOutbox = await getOutboxRepository().getOutboxRecordById(ctxA, enqEntry!.outboxId!);
    expect(enqOutbox?.matterId ?? null).toBeNull();
    const qOutbox = await getOutboxRepository().getOutboxRecordById(ctxA, qEntry!.outboxId!);
    expect(qOutbox?.matterId ?? null).toBeNull();

    // Barrier on the matter hides both entries from P-000002 on matter, enquiry, and quote
    const riskCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance', 'partner', 'fee_earner'], true);
    const barRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: `R1188 Barrier ${suffix}`,
            reason: 'Conflict test',
            targets: [{ targetType: 'matter', targetId: matterA.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: riskCtx },
        ),
      riskCtx,
    );
    expect(barRes.ok, JSON.stringify(barRes)).toBe(true);

    const blockedVis = {
      viewerPersonId: 'P-000002',
      hasRestrictedAccess: false,
      canViewQuotes: true,
      canViewMoneyOnAccount: true,
      canViewFinanceMatter: true,
    };
    const [bMatter, bEnq, bQuote] = await Promise.all([
      corrRepo.listVisibleEntriesForParent(ctxA, { parentType: 'matter', parentId: matterA.id, visibility: blockedVis }),
      corrRepo.listVisibleEntriesForParent(ctxA, { parentType: 'enquiry', parentId: convertedEnqId, visibility: blockedVis }),
      corrRepo.listVisibleEntriesForParent(ctxA, { parentType: 'quote', parentId: draftQuote.quote!.id, visibility: blockedVis }),
    ]);
    expect(bMatter.some((e) => e.id === enqEntry!.id || e.id === qEntry!.id)).toBe(false);
    expect(bEnq.some((e) => e.id === enqEntry!.id)).toBe(false);
    expect(bQuote.some((e) => e.id === qEntry!.id)).toBe(false);
  });

  it('12. R1189: Matter, Enquiry, and Quote detail page loaders strip all internal correspondence fields', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const enqA = (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered<Enquiry>(ctxA)).find(
      (e) => !e.convertedMatterId && e.status !== 'Draft',
    )!;
    const quoteA = (await getIntakeQuoteRepository().listAllQuotesUnfiltered<{ id: string }>(ctxA))[0]!;

    const suffix = Date.now();
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      for (const spec of [
        { key: `r1189-m-${suffix}`, tpl: 'engagement.client_care', cat: 'client_care' as const, matterId: matterA.id, enquiryId: null, quoteId: null },
        { key: `r1189-e-${suffix}`, tpl: 'enquiry.email', cat: 'enquiry' as const, matterId: null, enquiryId: enqA.id, quoteId: null },
        { key: `r1189-q-${suffix}`, tpl: 'quote.send', cat: 'quote' as const, matterId: null, enquiryId: null, quoteId: quoteA.id },
      ]) {
        await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
          outbox: {
            idempotencyKey: spec.key,
            templateKey: spec.tpl,
            recipients: { to: ['r1189@example.test'] },
            subject: `R1189 ${spec.key}`,
            htmlBody: '<p>R1189</p>',
            textBody: 'R1189',
            matterId: spec.matterId,
            enquiryId: spec.enquiryId,
            quoteId: spec.quoteId,
            createdByPersonId: 'P-000001',
            correlationId: ctxA.correlationId,
          },
          correspondence: {
            category: spec.cat,
            matterId: spec.matterId,
            enquiryId: spec.enquiryId,
            quoteId: spec.quoteId,
            subject: `R1189 ${spec.key}`,
            bodyText: 'R1189 body',
            senderDisplay: 'Law Firm',
            recipients: ['r1189@example.test'],
            loggedById: 'P-000001',
            attachments: [
              {
                storageMode: 'correspondence_blob',
                storageProvider: 'local-fs',
                storageKey: `tenant-${tenantA}-test/correspondence/r1189/${spec.key}.pdf`,
                fileName: `${spec.key}.pdf`,
                mimeType: 'application/pdf',
                sizeBytes: 12,
                sha256: 'c'.repeat(64),
                scanStatus: 'clean',
              },
            ],
          },
        });
      }
    });

    const forbiddenKeys = new Set([
      'storageKey', 'storageProvider', 'sha256', 'outboxId', 'outboxTemplateKey',
      'tenantId', 'linkedPersonIds', 'linkedOrganisationIds', 'storageMode',
      'documentId', 'mimeType', 'sizeBytes', 'scanStatus', 'requestKey',
      'loggedById', 'loggedAt', 'deliveryUpdatedAt', 'deliveryFailureCode',
      'matterId', 'enquiryId', 'quoteId',
      'misfiledById', 'misfiledAt', 'refiledToEntryId',
      'anonymisedAt', 'createdAt', 'entryId',
    ]);
    function findForbiddenKeys(val: unknown, out: string[] = []): string[] {
      if (Array.isArray(val)) {
        for (const item of val) findForbiddenKeys(item, out);
      } else if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (forbiddenKeys.has(k)) out.push(k);
          findForbiddenKeys(v, out);
        }
      }
      return out;
    }

    const [mData, eData, qData] = await Promise.all([
      runAsTestActor('P-000001', () => loadMatterDetailPageData('P-000001', matterA.id, undefined, { tenantCtx: ctxA }), ctxA),
      runAsTestActor('P-000001', () => loadEnquiryDetailPageData('P-000001', enqA.id, { tenantCtx: ctxA }), ctxA),
      runAsTestActor('P-000001', () => loadQuoteDetailPageData('P-000001', quoteA.id, { tenantCtx: ctxA }), ctxA),
    ]);
    expect(mData?.kind).toBe('profile');
    expect(eData).not.toBeNull();
    expect(qData).not.toBeNull();
    if (mData?.kind !== 'profile' || !eData || !qData) return;

    for (const [label, entries] of [
      ['matter', mData.correspondenceEntries],
      ['enquiry', eData.correspondenceEntries],
      ['quote', qData.correspondenceEntries],
    ] as const) {
      expect(entries.length, `${label} entries`).toBeGreaterThan(0);
      expect(findForbiddenKeys(entries), `${label} forbidden keys`).toEqual([]);
      const first = entries[0] as unknown as Record<string, unknown>;
      for (const required of ['id', 'channel', 'direction', 'category', 'subject', 'bodyText', 'senderDisplay', 'recipients', 'occurredAt', 'deliveryStatus', 'attachments']) {
        expect(required in first, `${label} missing ${required}`).toBe(true);
      }
    }
  });

  it('13. R1190: shows truncation notice only when more than 100 VISIBLE entries exist', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    await corrRepo.resetNonLiveCorrespondenceLog(ctxA);
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const suffix = Date.now();
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      for (let i = 0; i < 100; i += 1) {
        await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
          outbox: {
            idempotencyKey: `r1190-vis-${suffix}-${i}`,
            templateKey: 'engagement.client_care',
            recipients: { to: ['r1190@example.test'] },
            subject: `R1190 Visible ${i}`,
            htmlBody: '<p>Vis</p>',
            textBody: 'Vis',
            matterId: matterA.id,
            createdByPersonId: 'P-000001',
            correlationId: ctxA.correlationId,
          },
          correspondence: {
            category: 'client_care',
            matterId: matterA.id,
            subject: `R1190 Visible ${i}`,
            bodyText: 'Vis',
            senderDisplay: 'Law Firm',
            recipients: ['r1190@example.test'],
            loggedById: 'P-000001',
          },
        });
      }
      for (let i = 0; i < 3; i += 1) {
        await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
          outbox: {
            idempotencyKey: `r1190-hid-${suffix}-${i}`,
            templateKey: 'enquiry.email',
            recipients: { to: ['r1190-hid@example.test'] },
            subject: `R1190 Hidden Costs ${i}`,
            htmlBody: '<p>Hid</p>',
            textBody: 'Hid',
            matterId: matterA.id,
            createdByPersonId: 'P-000001',
            correlationId: ctxA.correlationId,
          },
          correspondence: {
            category: 'costs_update',
            matterId: matterA.id,
            subject: `R1190 Hidden Costs ${i}`,
            bodyText: 'Hid',
            senderDisplay: 'Law Firm',
            recipients: ['r1190-hid@example.test'],
            loggedById: 'P-000001',
          },
        });
      }
    });

    // Legal secretary (no finance:view_matter) sees 100 visible + 3 hidden -> hasMore MUST be false
    const secCtx = makeCtx(tenantA, 'P-000010', ['legal_secretary', 'enquiries_coordinator'], false);
    const data100 = await runAsTestActor(
      'P-000010',
      () => loadMatterDetailPageData('P-000010', matterA.id, undefined, { tenantCtx: secCtx }),
      secCtx,
    );
    expect(data100?.kind).toBe('profile');
    if (data100?.kind !== 'profile') return;
    expect(data100.correspondenceEntries.length).toBe(100);
    expect((data100 as unknown as { correspondenceHasMore?: boolean }).correspondenceHasMore).toBe(false);

    // Add 1 more visible entry (101 visible total) -> hasMore MUST be true
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1190-vis101-${suffix}`,
          templateKey: 'engagement.client_care',
          recipients: { to: ['r1190@example.test'] },
          subject: 'R1190 Visible 101',
          htmlBody: '<p>Vis 101</p>',
          textBody: 'Vis 101',
          matterId: matterA.id,
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'client_care',
          matterId: matterA.id,
          subject: 'R1190 Visible 101',
          bodyText: 'Vis 101',
          senderDisplay: 'Law Firm',
          recipients: ['r1190@example.test'],
          loggedById: 'P-000001',
        },
      });
    });

    const data101 = await runAsTestActor(
      'P-000010',
      () => loadMatterDetailPageData('P-000010', matterA.id, undefined, { tenantCtx: secCtx }),
      secCtx,
    );
    expect(data101?.kind).toBe('profile');
    if (data101?.kind !== 'profile') return;
    expect(data101.correspondenceEntries.length).toBe(100);
    expect((data101 as unknown as { correspondenceHasMore?: boolean }).correspondenceHasMore).toBe(true);
  });

  it('14. R1191: masks MOA sort code, account number, and IBAN to last 2 characters and redacts BIC in request and chase log entries', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const moaSave = await runAsTestActor(
      'P-000001',
      () =>
        saveMoneyOnAccountConfigRecord(
          {
            enabled: true,
            paymentReferencePrefix: 'NALF',
            clientAccount: {
              accountName: 'Test Client Account',
              bankName: 'Example Bank',
              sortCode: '12-34-56',
              accountNumber: '87654321',
              iban: 'GB29NWBK60161331926819',
              bic: 'NWBKGB2L',
              allowDemoPlaceholderDetails: true,
            },
          },
          'R1191 test setup',
          'P-000001',
          { mfaVerified: true, tenantCtx: ctxA, tenantConfig: cfgA },
        ),
      ctxA,
    );
    expect(moaSave.ok, JSON.stringify(moaSave)).toBe(true);

    const moaStorage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      environment: 'test',
      tokenSigningKey: 's209a-r1191-moa-key',
    });
    const suffix = Date.now();
    const moaReq = await runAsTestActor(
      'P-000001',
      () =>
        createAndSendMoneyOnAccountRequestRecord(
          {
            matterId: matterA.id,
            requestedAmountPence: 50_000,
            recipientEmail: 'r1191@example.test',
            recipientName: 'R1191 Client',
            idempotencyKey: `r1191-moa-${suffix}`,
          },
          'P-000001',
          { tenantCtx: ctxA, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: moaStorage },
        ),
      ctxA,
    );
    expect(moaReq.ok, JSON.stringify(moaReq)).toBe(true);

    const chaseBody = [
      'Please pay on account using these details:',
      'Sort code: 12-34-56',
      'Account number: 87654321',
      'IBAN: GB29NWBK60161331926819',
      'BIC: NWBKGB2L',
    ].join('\n');
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          idempotencyKey: `r1191-chase-${suffix}`,
          templateKey: 'communication.chase.money_on_account.step1',
          recipients: { to: ['r1191@example.test'] },
          subject: `R1191 Chase ${suffix}`,
          htmlBody: '<p>Chase</p>',
          textBody: chaseBody,
          matterId: matterA.id,
          createdByPersonId: null,
          correlationId: ctxA.correlationId,
        },
        correspondence: {
          category: 'money_on_account_chase',
          matterId: matterA.id,
          subject: `R1191 Chase ${suffix}`,
          bodyText: chaseBody,
          senderDisplay: 'Law Firm',
          recipients: ['r1191@example.test'],
          loggedById: SYSTEM_CHASE_ACTOR_ID,
        },
      });
    });

    const entries = await corrRepo.listVisibleEntriesForParent(ctxA, {
      parentType: 'matter',
      parentId: matterA.id,
      visibility: {
        viewerPersonId: 'P-000001',
        hasRestrictedAccess: true,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
      limit: 200,
    });
    const reqEntry = entries.find((e) => e.category === 'money_on_account')!;
    const chaseEntry = entries.find((e) => e.subject === `R1191 Chase ${suffix}`)!;
    expect(reqEntry).toBeTruthy();
    expect(chaseEntry).toBeTruthy();
    for (const [label, entry] of [
      ['request', reqEntry],
      ['chase', chaseEntry],
    ] as const) {
      expect(entry.bodyText, `${label} raw sort`).not.toContain('12-34-56');
      expect(entry.bodyText, `${label} raw acct`).not.toContain('87654321');
      expect(entry.bodyText, `${label} raw iban`).not.toContain('GB29NWBK60161331926819');
      expect(entry.bodyText, `${label} raw bic`).not.toContain('NWBKGB2L');
      expect(entry.bodyText, `${label} masked sort`).toContain('Sort code: **-**-56');
      expect(entry.bodyText, `${label} masked acct`).toContain('Account number: ******21');
      expect(entry.bodyText, `${label} masked iban`).toContain('IBAN: ********************19');
      expect(entry.bodyText, `${label} redacted bic`).toContain('BIC: [redacted]');
    }
  });

  it('15. R1192: saveQuote (create+send, edit+send), reviseQuote, and MOA all attach openable PDFs, clean up orphan blobs on failed TX, and refuse send on storage failure', async () => {
    setCfg(cfgA);
    const corrRepo = new TenantCorrespondenceRepository();
    const feeCtx = makeCtx(tenantA, 'P-000002', ['fee_earner'], false);
    const matterA = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const failingStorage: DocumentStorageProvider = {
      providerId: 'local-fs',
      async putObject() { throw new Error('DISK_FULL'); },
      async getObjectBytes() { throw new Error('DISK_FULL'); },
      async issueScopedDownloadToken() { throw new Error('DISK_FULL'); },
      async verifyScopedDownloadToken() { throw new Error('DISK_FULL'); },
      async deleteObject() {},
      async getMalwareScanStatus() { return 'pending'; },
      async objectExists() { return false; },
    };
    const makeSpyStorage = () => {
      const putKeys: string[] = [];
      const deletedKeys: string[] = [];
      const mem = new LocalTenantStorageProvider({
        inMemoryOnly: true,
        environment: 'test',
        tokenSigningKey: `s209a-r1192-${Date.now()}-key`,
      });
      const spy: DocumentStorageProvider = {
        providerId: 'local-fs',
        putObject: async (c, i) => { const r = await mem.putObject(c, i); putKeys.push(r.blobKey); return r; },
        getObjectBytes: (c, r) => mem.getObjectBytes(c, r),
        issueScopedDownloadToken: (c, r, t) => mem.issueScopedDownloadToken(c, r, t),
        verifyScopedDownloadToken: (c, t) => mem.verifyScopedDownloadToken(c, t),
        deleteObject: async (c, r) => { deletedKeys.push(r.blobKey); return mem.deleteObject(c, r); },
        getMalwareScanStatus: (c, k) => mem.getMalwareScanStatus(c, k),
        objectExists: (c, r) => mem.objectExists(c, r),
      };
      return { mem, spy, putKeys, deletedKeys };
    };
    const fullVis = {
      viewerPersonId: 'P-000002',
      hasRestrictedAccess: false,
      canViewQuotes: true,
      canViewMoneyOnAccount: true,
      canViewFinanceMatter: true,
    };
    const assertPdfReadable = async (attId: string, storage: DocumentStorageProvider) => {
      const tok = await issueCorrespondenceAttachmentDownloadToken(
        { attachmentId: attId },
        'P-000002',
        { tenantCtx: feeCtx, tenantConfig: cfgA, storageProvider: storage },
      );
      expect(tok.ok).toBe(true);
      if (!tok.ok) return;
      const dl = await resolveCorrespondenceAttachmentDownload(
        { token: tok.token },
        'P-000002',
        { tenantCtx: feeCtx, tenantConfig: cfgA, storageProvider: storage },
      );
      expect(dl.ok).toBe(true);
      if (!dl.ok) return;
      expect(Buffer.from(dl.bytes).toString('utf8')).toContain('%PDF-1.4');
    };
    const suffix = Date.now();
    const baseQuoteInput = {
      clientType: 'prospect' as const,
      prospectName: 'R1192 Quote Client',
      prospectEmail: 'r1192-quote@example.test',
      practiceAreaId: 'work_type.corporate_and_commercial',
      scope: 'R1192 scope',
      feeBasis: 'Fixed fee' as const,
      feeAmountExVat: 1100,
      validUntil: '2027-12-31',
      feeEarnerId: 'P-000002',
      followUpAfterDays: 7,
    };

    // (a) saveQuoteRecord create + send
    {
      const { mem, spy, putKeys, deletedKeys } = makeSpyStorage();
      const sf = await runAsTestActor('P-000002', () => saveQuoteRecord(baseQuoteInput, { byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-cs@example.test', idempotencyKey: `r1192-cs-sf-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: failingStorage }), feeCtx);
      expect(sf.code).toBe('CORRESPONDENCE_PDF_STORAGE_FAILED');

      const failSpy = vi.spyOn(getOutboxRepository(), 'enqueueEmailInTx').mockRejectedValueOnce(new Error('SIM_TX_CS'));
      try {
        await expect(runAsTestActor('P-000002', () => saveQuoteRecord(baseQuoteInput, { byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-cs@example.test', idempotencyKey: `r1192-cs-tx-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx)).rejects.toThrow('SIM_TX_CS');
      } finally { failSpy.mockRestore(); }
      expect(putKeys.length).toBe(1);
      expect(deletedKeys).toContain(putKeys[0]);
      expect(await mem.objectExists(feeCtx, { blobKey: putKeys[0]! })).toBe(false);

      const ok = await runAsTestActor('P-000002', () => saveQuoteRecord(baseQuoteInput, { byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-cs@example.test', idempotencyKey: `r1192-cs-ok-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx);
      expect(ok.quote?.id).toBeTruthy();
      const entries = await corrRepo.listVisibleEntriesForParent(feeCtx, { parentType: 'quote', parentId: ok.quote!.id, visibility: fullVis });
      expect(entries[0]?.attachments[0]?.id).toBeTruthy();
      await assertPdfReadable(entries[0]!.attachments[0]!.id, spy);
    }

    // (b) saveQuoteRecord edit + send
    {
      const draft = await runAsTestActor('P-000002', () => saveQuoteRecord(baseQuoteInput, { byId: 'P-000002' }, { tenantCtx: feeCtx, tenantConfig: cfgA }), feeCtx);
      expect(draft.quote?.id).toBeTruthy();
      const { mem, spy, putKeys, deletedKeys } = makeSpyStorage();
      const sf = await runAsTestActor('P-000002', () => saveQuoteRecord({ ...baseQuoteInput, scope: 'Edited sf' }, { id: draft.quote!.id, byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-es@example.test', idempotencyKey: `r1192-es-sf-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: failingStorage }), feeCtx);
      expect(sf.code).toBe('CORRESPONDENCE_PDF_STORAGE_FAILED');

      const failSpy = vi.spyOn(getOutboxRepository(), 'enqueueEmailInTx').mockRejectedValueOnce(new Error('SIM_TX_ES'));
      try {
        await expect(runAsTestActor('P-000002', () => saveQuoteRecord({ ...baseQuoteInput, scope: 'Edited tx' }, { id: draft.quote!.id, byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-es@example.test', idempotencyKey: `r1192-es-tx-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx)).rejects.toThrow('SIM_TX_ES');
      } finally { failSpy.mockRestore(); }
      expect(putKeys.length).toBe(1);
      expect(deletedKeys).toContain(putKeys[0]);
      expect(await mem.objectExists(feeCtx, { blobKey: putKeys[0]! })).toBe(false);

      const ok = await runAsTestActor('P-000002', () => saveQuoteRecord({ ...baseQuoteInput, scope: 'Edited ok' }, { id: draft.quote!.id, byId: 'P-000002', markAsSent: true, sendMode: 'email', recipientEmail: 'r1192-es@example.test', idempotencyKey: `r1192-es-ok-${suffix}` }, { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx);
      expect(ok.quote?.id).toBe(draft.quote!.id);
      const entries = await corrRepo.listVisibleEntriesForParent(feeCtx, { parentType: 'quote', parentId: draft.quote!.id, visibility: fullVis });
      expect(entries[0]?.attachments[0]?.id).toBeTruthy();
      await assertPdfReadable(entries[0]!.attachments[0]!.id, spy);
    }

    // (c) reviseQuoteRecord
    {
      const sentDraft = await runAsTestActor('P-000002', () => saveQuoteRecord(baseQuoteInput, { byId: 'P-000002', markAsSent: true, sendMode: 'offline' }, { tenantCtx: feeCtx, tenantConfig: cfgA }), feeCtx);
      expect(sentDraft.quote?.id).toBeTruthy();
      const { mem, spy, putKeys, deletedKeys } = makeSpyStorage();
      const revInput = { feeBasis: 'Fixed fee' as const, feeAmountExVat: 1250, scope: 'Revised R1192', validUntil: '2027-12-31', followUpAfterDays: 7, revisionNote: 'Updated scope', markAsSent: true, sendMode: 'email' as const, recipientEmail: 'r1192-rv@example.test' };
      const sf = await runAsTestActor('P-000002', () => reviseQuoteRecord(sentDraft.quote!.id, { ...revInput, idempotencyKey: `r1192-rv-sf-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: failingStorage }), feeCtx);
      expect(sf.code).toBe('CORRESPONDENCE_PDF_STORAGE_FAILED');

      const failSpy = vi.spyOn(getOutboxRepository(), 'enqueueEmailInTx').mockRejectedValueOnce(new Error('SIM_TX_RV'));
      try {
        await expect(runAsTestActor('P-000002', () => reviseQuoteRecord(sentDraft.quote!.id, { ...revInput, idempotencyKey: `r1192-rv-tx-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx)).rejects.toThrow('SIM_TX_RV');
      } finally { failSpy.mockRestore(); }
      expect(putKeys.length).toBe(1);
      expect(deletedKeys).toContain(putKeys[0]);
      expect(await mem.objectExists(feeCtx, { blobKey: putKeys[0]! })).toBe(false);

      const ok = await runAsTestActor('P-000002', () => reviseQuoteRecord(sentDraft.quote!.id, { ...revInput, idempotencyKey: `r1192-rv-ok-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx);
      expect(ok.quote?.id).toBe(sentDraft.quote!.id);
      const entries = await corrRepo.listVisibleEntriesForParent(feeCtx, { parentType: 'quote', parentId: sentDraft.quote!.id, visibility: fullVis });
      expect(entries[0]?.attachments[0]?.id).toBeTruthy();
      await assertPdfReadable(entries[0]!.attachments[0]!.id, spy);
    }

    // (d) createAndSendMoneyOnAccountRequestRecord
    {
      const { mem, spy, putKeys, deletedKeys } = makeSpyStorage();
      const sf = await runAsTestActor('P-000002', () => createAndSendMoneyOnAccountRequestRecord({ matterId: matterA.id, requestedAmountPence: 25_000, recipientEmail: 'r1192-moa@example.test', recipientName: 'MOA Test', idempotencyKey: `r1192-moa-sf-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: failingStorage }), feeCtx);
      expect(sf.ok).toBe(false);
      if (!sf.ok && 'code' in sf) expect(sf.code).toBe('CORRESPONDENCE_PDF_STORAGE_FAILED');

      const failSpy = vi.spyOn(getOutboxRepository(), 'enqueueEmailInTx').mockRejectedValueOnce(new Error('SIM_TX_MOA'));
      try {
        const txFail = await runAsTestActor('P-000002', () => createAndSendMoneyOnAccountRequestRecord({ matterId: matterA.id, requestedAmountPence: 25_000, recipientEmail: 'r1192-moa@example.test', recipientName: 'MOA Test', idempotencyKey: `r1192-moa-tx-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx);
        expect(txFail.ok).toBe(false);
      } finally { failSpy.mockRestore(); }
      expect(putKeys.length).toBeGreaterThanOrEqual(1);
      for (const k of putKeys) {
        expect(deletedKeys).toContain(k);
        expect(await mem.objectExists(feeCtx, { blobKey: k })).toBe(false);
      }

      const ok = await runAsTestActor('P-000002', () => createAndSendMoneyOnAccountRequestRecord({ matterId: matterA.id, requestedAmountPence: 25_000, recipientEmail: 'r1192-moa@example.test', recipientName: 'MOA Test', idempotencyKey: `r1192-moa-ok-${suffix}` }, 'P-000002', { tenantCtx: feeCtx, tenantConfig: cfgA, pdfConverter: dummyPdfConverter, storageProvider: spy }), feeCtx);
      expect(ok.ok, JSON.stringify(ok)).toBe(true);
      const entries = await corrRepo.listVisibleEntriesForParent(feeCtx, { parentType: 'matter', parentId: matterA.id, visibility: fullVis, limit: 200 });
      const moaEntry = entries.find((e) => e.category === 'money_on_account' && e.recipients.includes('r1192-moa@example.test'));
      expect(moaEntry?.attachments[0]?.id).toBeTruthy();
      await assertPdfReadable(moaEntry!.attachments[0]!.id, spy);
    }
  });

  it('16. R1192: _live database refuses DELETE on correspondence_entries and correspondence_attachments even for a non-tenant role', async () => {
    const liveTenantId = 's209a-live-perm';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId: liveTenantId, environment: 'live' }],
    });
    const liveCtx = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Live Test',
        email: 'live-test@example.test',
        tenantId: liveTenantId,
        roles: ['partner', 'admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'live',
      correlationId: `corr-${liveTenantId}`,
    });
    await new TenantMigrationRunner().applyUp(liveCtx, CORE_TENANT_MIGRATIONS);

    const suffix = Date.now();
    const entryId = `COR-LIVE-${suffix}`;
    const attId = `CORATT-LIVE-${suffix}`;
    const client = await createDirectMigrationClient({ ctx: liveCtx });
    try {
      await client.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name, received_at
         ) VALUES ($1, $2, $2, 'New', 'Live', 'Enq', NOW())
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [liveTenantId, `ENQ-LIVE-${suffix}`],
      );
      await client.query(
        `INSERT INTO public.correspondence_entries (
           tenant_id, id, entry_source, channel, direction, category, enquiry_id,
           subject, summary, body_text, sender_display, recipients_json,
           linked_person_ids_json, linked_organisation_ids_json,
           occurred_at, logged_by_id, delivery_status
         ) VALUES ($1, $2, 'manual', 'email', 'outbound', 'enquiry', $3,
           'Live entry', '', 'Live body', 'Firm', '["live@example.test"]'::jsonb,
           '[]'::jsonb, '[]'::jsonb, NOW(), 'P-000001', 'logged')`,
        [liveTenantId, entryId, `ENQ-LIVE-${suffix}`],
      );
      await client.query(
        `INSERT INTO public.correspondence_attachments (
           tenant_id, id, entry_id, storage_mode, storage_provider, storage_key,
           file_name, mime_type, size_bytes, sha256, scan_status
         ) VALUES ($1, $2, $3, 'correspondence_blob', 'azure-blob', $4,
           'live.pdf', 'application/pdf', 10, $5, 'clean')`,
        [liveTenantId, attId, entryId, `tenant-${liveTenantId}-live/correspondence/live.pdf`, 'd'.repeat(64)],
      );

      await expect(
        client.query(`DELETE FROM public.correspondence_attachments WHERE tenant_id = $1 AND id = $2`, [liveTenantId, attId]),
      ).rejects.toThrow(/CORRESPONDENCE_ATTACHMENT_DELETE_FORBIDDEN/i);
      await expect(
        client.query(`DELETE FROM public.correspondence_entries WHERE tenant_id = $1 AND id = $2`, [liveTenantId, entryId]),
      ).rejects.toThrow(/CORRESPONDENCE_DELETE_FORBIDDEN/i);
    } finally {
      await client.end();
    }
  });
});
