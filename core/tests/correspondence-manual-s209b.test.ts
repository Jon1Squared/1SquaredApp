import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  LocalTenantStorageProvider,
  TenantCorrespondenceRepository,
  TenantDocumentRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  TenantSearchRepository,
  resolveTenantFromVerifiedToken,
  type DocumentStorageProvider,
  type TenantConfiguration,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getPartyRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import {
  createManualCorrespondenceRecord,
  drainPendingCorrespondenceBlobDeletions,
  enqueueClientEmailWithCorrespondenceInTx,
  issueCorrespondenceAttachmentDownloadToken,
  loadCorrespondencePanelDataForParent,
  markCorrespondenceMisfiledRecord,
  refileCorrespondenceEntryRecord,
} from '@/server/correspondenceServices';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import {
  logManualCorrespondenceAction,
  markCorrespondenceMisfiledAction,
  refileCorrespondenceEntryAction,
} from '@/app/actions';
import { POST as correspondenceUploadPOST } from '@/app/api/correspondence/upload/route';
import type { Enquiry, Matter, Person, Quote } from '@/domain/types';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\n');
const EML_BYTES = new TextEncoder().encode(
  'From: sender@example.test\r\nTo: client@example.test\r\nSubject: Thread\r\n\r\nHello world.\r\n',
);
const OLE2_MSG_BYTES = new Uint8Array([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00,
]);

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
    correlationId: `corr-s209b-${tenantId}-${actorId}`,
  });
}

function makeTenantCfg(tenantId: string): TenantConfiguration {
  const base = getActiveTenantConfiguration();
  return {
    ...base,
    tenantId,
    correspondence: { maxAttachmentSizeBytes: 10 * 1024 * 1024 },
    integrations: {
      ...base.integrations,
      email: { ...(base.integrations.email ?? {}), provider: 'disabled' },
    },
  } as TenantConfiguration;
}

describe('S2-09b: Manual correspondence, uploads, misfiled, refiling and barriers (R1196-R1203)', () => {
  const tenantA = 's209b-alpha';
  const tenantB = 's209b-bravo';
  const ctxA = makeCtx(tenantA, 'P-000001');
  const ctxB = makeCtx(tenantB, 'P-000001');
  const corrRepo = new TenantCorrespondenceRepository();
  const outboxRepo = new TenantOutboxRepository();

  let cfgA: TenantConfiguration;
  let cfgB: TenantConfiguration;
  let tmpStorageDir: string;
  let storage: LocalTenantStorageProvider;
  let seedMattersA: Matter[] = [];
  let seedEnquiriesA: Enquiry[] = [];
  let seedQuotesA: Quote[] = [];
  let seedPeopleA: Person[] = [];
  let matterIdB = '';

  beforeAll(async () => {
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantA, environment: 'test' },
        { tenantId: tenantB, environment: 'test' },
      ],
    });
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxA, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxB, CORE_TENANT_MIGRATIONS);

    cfgA = makeTenantCfg(tenantA);
    cfgB = makeTenantCfg(tenantB);
    setActiveTenantConfigForTesting(cfgA as unknown as Record<string, unknown>);

    const storeA = createSeedStore(new Date(), { includeSyntheticEntraOids: true });
    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: storeA,
      clearFirst: true,
      tenantConfig: cfgA,
    });
    seedMattersA = storeA.matters;
    seedEnquiriesA = storeA.enquiries;
    seedQuotesA = storeA.quotes;
    seedPeopleA = storeA.people;

    const storeB = createSeedStore(new Date(), { includeSyntheticEntraOids: true });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: storeB,
      clearFirst: true,
      tenantConfig: cfgB,
    });
    const bravoOnlyMatter: Matter = {
      ...storeB.matters[0]!,
      id: `M-BRAVO-ONLY-${randomUUID().slice(0, 8)}`,
    };
    await getMatterRepository().putMatter(ctxB, bravoOnlyMatter);
    matterIdB = bravoOnlyMatter.id;

    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 's209b-blobs-'));
    storage = new LocalTenantStorageProvider({
      rootDir: tmpStorageDir,
      tokenSigningKey: 's209b-test-signing-key-not-a-secret',
      environment: 'test',
    });
  }, 90_000);

  afterEach(() => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(cfgA as unknown as Record<string, unknown>);
    vi.restoreAllMocks();
  });

  const pastIso = () => new Date(Date.now() - 120_000).toISOString();

  it('1. validates limits, allows closed matters, masks MOA bank details, enforces R1157 category permissions, and checks two-tenant isolation + forged claims', async () => {
    const matter = seedMattersA[0]!;
    const closedMatter: Matter = {
      ...matter,
      id: `M-S209B-CLOSED-${randomUUID().slice(0, 8)}`,
      matterStatusId: 'matter_status.closed',
    };
    await getMatterRepository().putMatter(ctxA, closedMatter);

    // Closed matter accepts manual entries
    const closedRes = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: closedMatter.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Post-closure call',
        summary: 'Client asked for archive copy.',
        bodyText: 'Spoke with client about final file copy.',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(closedRes.ok).toBe(true);

    // Field validations
    for (const bad of [
      { subject: '   ', occurredAt: pastIso() },
      { subject: 'x'.repeat(301), occurredAt: pastIso() },
      { subject: 'ok', summary: 'y'.repeat(2001), occurredAt: pastIso() },
      { subject: 'ok', bodyText: 'z'.repeat(20001), occurredAt: pastIso() },
      { subject: 'ok', occurredAt: new Date(Date.now() + 600_000).toISOString() },
    ]) {
      const res = await createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: matter.id,
          channel: 'letter',
          direction: 'inbound',
          category: 'general',
          ...bad,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      );
      expect(res.ok).toBe(false);
    }

    // MOA bank detail masking (R1191)
    const moaRes = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'letter',
        direction: 'outbound',
        category: 'money_on_account',
        subject: 'Manual MOA letter',
        bodyText: 'Sort code: 12-34-56\nAccount number: 12345678\nIBAN: GB82WEST12345698765432\nBIC: WESTGB2L',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(moaRes.ok).toBe(true);
    if (!moaRes.ok) throw new Error('Expected moaRes.ok to be true');
    expect(moaRes.entry.bodyText).not.toContain('12-34-56');
    expect(moaRes.entry.bodyText).not.toContain('12345678');
    expect(moaRes.entry.bodyText).not.toContain('GB82WEST12345698765432');
    expect(moaRes.entry.bodyText).not.toContain('WESTGB2L');
    expect(moaRes.entry.bodyText).toContain('[redacted]');

    // Legal secretary (P-000010, real seeded role legal_secretary + enquiries_coordinator):
    // allowed quote & MOA, blocked costs_update (R1212)
    const secPerson = seedPeopleA.find((p) => p.id === 'P-000010');
    expect(secPerson).toBeDefined();
    const secCtx = makeCtx(tenantA, secPerson!.id, ['legal_secretary', 'enquiries_coordinator'], false);
    const secQuote = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'phone',
        direction: 'outbound',
        category: 'quote',
        subject: 'Sec quote call',
        occurredAt: pastIso(),
      },
      secPerson!.id,
      { tenantCtx: secCtx, tenantConfig: cfgA },
    );
    expect(secQuote.ok).toBe(true);

    const secCosts = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'phone',
        direction: 'outbound',
        category: 'costs_update',
        subject: 'Sec costs call',
        occurredAt: pastIso(),
      },
      secPerson!.id,
      { tenantCtx: secCtx, tenantConfig: cfgA },
    );
    expect(secCosts).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // Two-tenant isolation & forged claims ({ ...ctxA, tenantId: ctxB.tenantId })
    const crossMatter = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matterIdB,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Cross-tenant attempt',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(crossMatter).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const forgedCtx: TenantContext = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: matterIdB,
          channel: 'phone',
          direction: 'inbound',
          category: 'general',
          subject: 'Forged claim',
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: forgedCtx, tenantConfig: cfgB },
      ),
    ).rejects.toThrow();
  });

  it('2. R1197, R1198, R1201: POST /api/correspondence/upload handles duplicate filenames, .eml/.msg octet-stream, 3rd-of-3 cleanup, DB failure cleanup, and pre-read auth check', async () => {
    const matter = seedMattersA[0]!;
    const reqKey = `rk-upload-${randomUUID()}`;
    const reqOccurredAt = pastIso();
    const pdf2Bytes = new TextEncoder().encode('%PDF-1.4\n2 0 obj<<>>endobj\n');

    // Duplicate filenames "scan.pdf" + .eml & .msg with application/octet-stream
    const resMulti = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        subject: 'Duplicate scan names',
        occurredAt: reqOccurredAt,
        requestKey: reqKey,
      },
      'P-000001',
      {
        tenantCtx: ctxA,
        tenantConfig: cfgA,
        storageProvider: storage,
        files: [
          { fileName: 'scan.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
          { fileName: 'scan.pdf', mimeType: 'application/pdf', bytes: pdf2Bytes },
          { fileName: 'msg.eml', mimeType: 'message/rfc822', bytes: EML_BYTES },
          { fileName: 'mail.msg', mimeType: 'application/vnd.ms-outlook', bytes: OLE2_MSG_BYTES },
        ],
      },
    );
    expect(resMulti.ok).toBe(true);
    if (!resMulti.ok) throw new Error('Expected resMulti.ok to be true');
    expect(resMulti.entry.attachments.length).toBe(4);
    const keys = resMulti.entry.attachments.map((a) => a.storageKey);
    expect(new Set(keys).size).toBe(4); // R1201: distinct random IDs

    // Same-actor exact request_key replay deletes duplicate blobs and returns original entry (R1215)
    const deletedKeysOnReplay: string[] = [];
    const spyStorageReplay: DocumentStorageProvider = {
      providerId: storage.providerId,
      putObject: (c, p) => storage.putObject(c, p),
      getObjectBytes: (c, p) => storage.getObjectBytes(c, p),
      getMalwareScanStatus: (c, p) => storage.getMalwareScanStatus(c, p),
      deleteObject: async (c, p) => {
        deletedKeysOnReplay.push(p.blobKey);
        return storage.deleteObject(c, p);
      },
      issueScopedDownloadToken: (c, p, t) => storage.issueScopedDownloadToken(c, p, t),
      verifyScopedDownloadToken: (c, t) => storage.verifyScopedDownloadToken(c, t),
    };
    const replayRes = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        subject: 'Duplicate scan names',
        occurredAt: reqOccurredAt,
        requestKey: reqKey,
      },
      'P-000001',
      {
        tenantCtx: ctxA,
        tenantConfig: cfgA,
        storageProvider: spyStorageReplay,
        files: [
          { fileName: 'scan.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
          { fileName: 'scan.pdf', mimeType: 'application/pdf', bytes: pdf2Bytes },
          { fileName: 'msg.eml', mimeType: 'message/rfc822', bytes: EML_BYTES },
          { fileName: 'mail.msg', mimeType: 'application/vnd.ms-outlook', bytes: OLE2_MSG_BYTES },
        ],
      },
    );
    expect(replayRes.ok).toBe(true);
    if (!replayRes.ok) throw new Error('Expected replayRes.ok to be true');
    expect(replayRes.created).toBe(false);
    expect(replayRes.entry.id).toBe(resMulti.entry.id);
    expect(deletedKeysOnReplay.length).toBe(4);

    // 3rd of 3 files fails -> deletes files 1 & 2 and saves NO entry
    let putCount = 0;
    const deletedOnThirdFail: string[] = [];
    const failingThirdStorage: DocumentStorageProvider = {
      providerId: storage.providerId,
      putObject: async (c, p) => {
        putCount += 1;
        if (putCount === 3) {
          throw new Error('SIMULATED_THIRD_PUT_FAILURE');
        }
        return storage.putObject(c, p);
      },
      getMalwareScanStatus: (c, p) => storage.getMalwareScanStatus(c, p),
      deleteObject: async (c, p) => {
        deletedOnThirdFail.push(p.blobKey);
        return storage.deleteObject(c, p);
      },
      getObjectBytes: (c, p) => storage.getObjectBytes(c, p),
      issueScopedDownloadToken: (c, p, t) => storage.issueScopedDownloadToken(c, p, t),
      verifyScopedDownloadToken: (c, t) => storage.verifyScopedDownloadToken(c, t),
    };
    const thirdFailKey = `rk-3rd-${randomUUID()}`;
    const thirdFailRes = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matter.id,
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        subject: 'Should not save',
        occurredAt: pastIso(),
        requestKey: thirdFailKey,
      },
      'P-000001',
      {
        tenantCtx: ctxA,
        tenantConfig: cfgA,
        storageProvider: failingThirdStorage,
        files: [
          { fileName: 'one.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
          { fileName: 'two.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
          { fileName: 'three.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
        ],
      },
    );
    expect(thirdFailRes.ok).toBe(false);
    expect(deletedOnThirdFail.length).toBe(2);
    expect(
      await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
        corrRepo.getEntryByRequestKeyInTx(ctxA, tx, thirdFailKey),
      ),
    ).toBeNull();

    // DB save failure deletes ALL stored files
    const deletedOnDbFail: string[] = [];
    const dbFailStorage: DocumentStorageProvider = {
      providerId: storage.providerId,
      putObject: (c, p) => storage.putObject(c, p),
      getMalwareScanStatus: (c, p) => storage.getMalwareScanStatus(c, p),
      deleteObject: async (c, p) => {
        deletedOnDbFail.push(p.blobKey);
        return storage.deleteObject(c, p);
      },
      getObjectBytes: (c, p) => storage.getObjectBytes(c, p),
      issueScopedDownloadToken: (c, p, t) => storage.issueScopedDownloadToken(c, p, t),
      verifyScopedDownloadToken: (c, t) => storage.verifyScopedDownloadToken(c, t),
    };
    vi.spyOn(TenantCorrespondenceRepository.prototype, 'insertManualEntryInTx').mockRejectedValueOnce(
      new Error('SIMULATED_DB_FAILURE'),
    );
    await expect(
      createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: matter.id,
          channel: 'email',
          direction: 'inbound',
          category: 'general',
          subject: 'DB fails after store',
          occurredAt: pastIso(),
        },
        'P-000001',
        {
          tenantCtx: ctxA,
          tenantConfig: cfgA,
          storageProvider: dbFailStorage,
          files: [
            { fileName: 'a.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
            { fileName: 'b.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
          ],
        },
      ),
    ).rejects.toThrow(/SIMULATED_DB_FAILURE/);
    expect(deletedOnDbFail.length).toBe(2);

    // HTTP route tests: 411 missing Content-Length, 413 oversize >25 MiB, 404 before reading files
    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });
    const noLenReq = new NextRequest('http://localhost/api/correspondence/upload', {
      method: 'POST',
    });
    const noLenRes = await correspondenceUploadPOST(noLenReq, { params: Promise.resolve({}) });
    expect(noLenRes.status).toBe(411);

    const bigLenReq = new NextRequest('http://localhost/api/correspondence/upload', {
      method: 'POST',
      headers: { 'content-length': String(26 * 1024 * 1024) },
    });
    const bigLenRes = await correspondenceUploadPOST(bigLenReq, { params: Promise.resolve({}) });
    expect(bigLenRes.status).toBe(413);

    const fd = new FormData();
    fd.append('parentType', 'matter');
    fd.append('parentId', matterIdB); // cross-tenant matter
    fd.append('channel', 'email');
    fd.append('direction', 'inbound');
    fd.append('category', 'general');
    fd.append('subject', 'Should fail before file read');
    fd.append('occurredAt', pastIso());
    const fakeFile = new File([EML_BYTES], 'thread.eml', { type: 'application/octet-stream' });
    fd.append('files', fakeFile);
    const bodyReq = new NextRequest('http://localhost/api/correspondence/upload', {
      method: 'POST',
      headers: { 'content-length': '2048' },
      body: fd,
    });
    const res404 = await correspondenceUploadPOST(bodyReq, { params: Promise.resolve({}) });
    expect(res404.status).toBe(404);
  });

  it('3. R1199 & R1200: converted enquiry/quote entries inherit matter_id, invisible picked party refused, anonymised enquiry/quote refused', async () => {
    const targetMatter = seedMattersA[0]!;
    const convEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-S209B-CONV-${randomUUID().slice(0, 8)}`,
      reference: `ENQ-S209B-C-${randomUUID().slice(0, 6)}`,
      convertedMatterId: targetMatter.id,
      anonymisedAt: null,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, convEnq);

    const convRes = await createManualCorrespondenceRecord(
      {
        parentType: 'enquiry',
        parentId: convEnq.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'enquiry',
        subject: 'Note on converted enquiry',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(convRes.ok).toBe(true);
    if (!convRes.ok) throw new Error('Expected convRes.ok to be true');
    expect(convRes.entry.matterId).toBe(targetMatter.id);
    expect(convRes.entry.enquiryId).toBe(convEnq.id);

    // Anonymised enquiry & quote belonging to one refused (R1200)
    const anonEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-S209B-ANON-${randomUUID().slice(0, 8)}`,
      reference: `ENQ-S209B-A-${randomUUID().slice(0, 6)}`,
      convertedMatterId: null,
      anonymisedAt: pastIso(),
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, anonEnq);
    const anonQuote: Quote = {
      ...seedQuotesA[0]!,
      id: `Q-S209B-ANON-${randomUUID().slice(0, 8)}`,
      reference: `Q-S209B-A-${randomUUID().slice(0, 6)}`,
      linkedEnquiryId: anonEnq.id,
      convertedMatterId: null,
    };
    await getIntakeQuoteRepository().putQuote(ctxA, anonQuote);

    expect(
      await createManualCorrespondenceRecord(
        {
          parentType: 'enquiry',
          parentId: anonEnq.id,
          channel: 'phone',
          direction: 'inbound',
          category: 'enquiry',
          subject: 'Blocked on anon enq',
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ).toMatchObject({ ok: false, code: 'ANONYMISED_RECORD' });

    expect(
      await createManualCorrespondenceRecord(
        {
          parentType: 'quote',
          parentId: anonQuote.id,
          channel: 'phone',
          direction: 'inbound',
          category: 'quote',
          subject: 'Blocked on anon quote',
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ).toMatchObject({ ok: false, code: 'ANONYMISED_RECORD' });
  });

  it('4. R1196, R1202, R1203: misfiled + post-flag refile, zero-PII audit, refiled copy never shown as sent, invisible target link hidden, concurrent request_key & dual refile', async () => {
    const srcMatter = seedMattersA[0]!;
    const dstMatter = seedMattersA[1]!;

    // Concurrent identical request_key -> 1 entry only
    const raceKey = `rk-race-${randomUUID()}`;
    const raceOccurredAt = pastIso();
    const [r1, r2] = await Promise.all([
      createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: srcMatter.id,
          channel: 'phone',
          direction: 'inbound',
          category: 'general',
          subject: 'Concurrent manual note',
          occurredAt: raceOccurredAt,
          requestKey: raceKey,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
      createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: srcMatter.id,
          channel: 'phone',
          direction: 'inbound',
          category: 'general',
          subject: 'Concurrent manual note',
          occurredAt: raceOccurredAt,
          requestKey: raceKey,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) throw new Error('Expected both concurrent calls to succeed');
    expect(r1.entry.id).toBe(r2.entry.id);
    expect([r1.created, r2.created].filter(Boolean).length).toBe(1);

    // Create an auto_outbox email on srcMatter, mark it 'sent', then flag & refile
    const autoCreated = await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      const res = await enqueueClientEmailWithCorrespondenceInTx(tx, ctxA, {
        outbox: {
          templateKey: 'enquiry.email',
          recipients: { to: ['client@example.test'] },
          subject: 'Auto email later refiled',
          htmlBody: '<p>Auto</p>',
          textBody: 'Auto body text',
          createdByPersonId: 'P-000001',
          correlationId: ctxA.correlationId,
          matterId: srcMatter.id,
        },
        correspondence: {
          category: 'general',
          matterId: srcMatter.id,
          subject: 'Auto email later refiled',
          bodyText: 'Auto body text',
          senderDisplay: 'Test Firm LLP',
        },
      });
      return res;
    });
    const claim = (await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 })).find(
      (o) => o.id === autoCreated.outbox.record.id,
    )!;
    await outboxRepo.markOutboxSent(ctxA, {
      id: claim.id,
      claimToken: claim.claimToken!,
      providerMessageId: 'msg-refile-test',
    });

    // Flag misfiled first (separate step)
    const flagged = await markCorrespondenceMisfiledRecord(
      { entryId: autoCreated.correspondence.id, reason: 'Filed on wrong client matter' },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(flagged.ok).toBe(true);

    // Concurrent dual refile on the already-flagged entry -> exactly 1 copy!
    const [rf1, rf2] = await Promise.all([
      refileCorrespondenceEntryRecord(
        {
          sourceEntryId: autoCreated.correspondence.id,
          targetParentType: 'matter',
          targetParentId: dstMatter.id,
          requestKey: `rk-refile-a-${randomUUID()}`,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
      refileCorrespondenceEntryRecord(
        {
          sourceEntryId: autoCreated.correspondence.id,
          targetParentType: 'matter',
          targetParentId: dstMatter.id,
          requestKey: `rk-refile-b-${randomUUID()}`,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ]);
    const refileSuccesses = [rf1, rf2].filter((r) => r.ok);
    const refileConflicts = [rf1, rf2].filter((r) => !r.ok && r.code === 'CONFLICT');
    expect(refileSuccesses.length).toBe(1);
    expect(refileConflicts.length).toBe(1);

    const newCopy = refileSuccesses[0]!.ok ? refileSuccesses[0]!.entry : null;
    expect(newCopy).toBeTruthy();
    // Refiled copy of auto email is manual 'logged', NEVER 'sent'
    expect(newCopy!.entrySource).toBe('manual');
    expect(newCopy!.deliveryStatus).toBe('logged');

    // R1202: original entry's audit rows NEVER contain new copy ID, target matter ID, or misfiled reason text
    const origAudits = await getAuditRepository().listAuditEntriesForRecord(
      ctxA,
      'correspondence',
      autoCreated.correspondence.id,
    );
    const serializedAudit = JSON.stringify(origAudits);
    expect(serializedAudit).not.toContain(newCopy!.id);
    expect(serializedAudit).not.toContain(dstMatter.id);
    expect(serializedAudit).not.toContain('Filed on wrong client matter');

    // R1189: browser DTO strips internal fields; R1203: isRefiledCopy true on dstMatter
    const dstPanel = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'matter',
      parentId: dstMatter.id,
      tenantConfig: cfgA,
    });
    const copyInPanel = dstPanel.correspondenceEntries.find((e) => e.id === newCopy!.id)!;
    expect(copyInPanel.isRefiledCopy).toBe(true);
    expect(copyInPanel.deliveryStatus).toBe('logged');
    for (const forbidden of [
      'storageKey',
      'storageProvider',
      'sha256',
      'outboxId',
      'tenantId',
      'linkedPersonIds',
      'linkedOrganisationIds',
      'requestKey',
      'loggedById',
      'misfiledById',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(copyInPanel, forbidden)).toBe(false);
    }

    // R1202: barrier on dstMatter hides refiledTo link from excluded viewer while allowing P-000001
    const excludedUser = seedPeopleA.find((p) => p.isEmployee && p.id !== 'P-000001' && p.id !== 'P-000003')!;
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09b Target Barrier',
            reason: 'S2-09b test barrier on refiled target',
            targets: [{ targetType: 'matter', targetId: dstMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: excludedUser.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );

    const allowedSrcPanel = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'matter',
      parentId: srcMatter.id,
      tenantConfig: cfgA,
    });
    expect(
      allowedSrcPanel.correspondenceEntries.find((e) => e.id === autoCreated.correspondence.id)
        ?.refiledTo?.entryId,
    ).toBe(newCopy!.id);

    const excludedSrcPanel = await loadCorrespondencePanelDataForParent(ctxA, excludedUser.id, {
      parentType: 'matter',
      parentId: srcMatter.id,
      tenantConfig: cfgA,
    });
    const excludedOrig = excludedSrcPanel.correspondenceEntries.find(
      (e) => e.id === autoCreated.correspondence.id,
    );
    expect(excludedOrig).toBeDefined();
    expect(excludedOrig!.isMisfiled).toBe(true);
    expect(excludedOrig!.refiledTo).toBeNull();
  });

  it('5. R1179 (both deletion orders), staff matter without barrier, barred client, and barred document_ref', async () => {
    const sharedKeyA = `tenants/${tenantA}/correspondence/shared-order1-${randomUUID()}.pdf`;
    const sharedKeyB = `tenants/${tenantA}/correspondence/shared-order2-${randomUUID()}.pdf`;
    const storedA = await storage.putObject(ctxA, {
      category: 'correspondence',
      objectId: `cor-r1179-a-${randomUUID()}`,
      fileName: 'shared-a.pdf',
      contentType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    const storedB = await storage.putObject(ctxA, {
      category: 'correspondence',
      objectId: `cor-r1179-b-${randomUUID()}`,
      fileName: 'shared-b.pdf',
      contentType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    void sharedKeyA;
    void sharedKeyB;

    const enq1: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1179-1-${randomUUID().slice(0, 8)}`,
      reference: `ENQ-R1179-1-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: null,
    };
    const enq2: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1179-2-${randomUUID().slice(0, 8)}`,
      reference: `ENQ-R1179-2-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: null,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, enq1);
    await getIntakeQuoteRepository().putEnquiry(ctxA, enq2);

    // Order 1: enq1 entry AND matter copy share storedA. Anonymising enq1 keeps storedA alive!
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: enq1.id,
        subject: 'R1179 order 1 source',
        bodyText: 'Source',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: storedA.storageProvider,
            storageKey: storedA.blobKey,
            fileName: 'shared-a.pdf',
            mimeType: 'application/pdf',
            sizeBytes: storedA.sizeBytes,
            sha256: storedA.sha256,
            scanStatus: 'clean',
          },
        ],
      });
      await corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        matterId: seedMattersA[0]!.id,
        subject: 'R1179 order 1 surviving copy',
        bodyText: 'Copy',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: storedA.storageProvider,
            storageKey: storedA.blobKey,
            fileName: 'shared-a.pdf',
            mimeType: 'application/pdf',
            sizeBytes: storedA.sha256 ? storedA.sizeBytes : storedA.sizeBytes,
            sha256: storedA.sha256,
            scanStatus: 'clean',
          },
        ],
      });
    });

    const anon1 = await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: enq1.id,
    });
    expect(anon1.queuedBlobDeletionCount).toBe(0);
    expect(await storage.objectExists?.(ctxA, { blobKey: storedA.blobKey })).toBe(true);

    // Order 2: enq1 copy + enq2 copy share storedB. Anonymise enq1 (keeps blob), then enq2 (queues & deletes blob)!
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: enq1.id,
        subject: 'R1179 order 2 enq1',
        bodyText: 'Enq1',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: storedB.storageProvider,
            storageKey: storedB.blobKey,
            fileName: 'shared-b.pdf',
            mimeType: 'application/pdf',
            sizeBytes: storedB.sizeBytes,
            sha256: storedB.sha256,
            scanStatus: 'clean',
          },
        ],
      });
      await corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: enq2.id,
        subject: 'R1179 order 2 enq2',
        bodyText: 'Enq2',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: storedB.storageProvider,
            storageKey: storedB.blobKey,
            fileName: 'shared-b.pdf',
            mimeType: 'application/pdf',
            sizeBytes: storedB.sizeBytes,
            sha256: storedB.sha256,
            scanStatus: 'clean',
          },
        ],
      });
    });

    const anon2a = await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: enq1.id,
    });
    expect(anon2a.queuedBlobDeletionCount).toBe(0);
    expect(await storage.objectExists?.(ctxA, { blobKey: storedB.blobKey })).toBe(true);

    const anon2b = await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: enq2.id,
    });
    expect(anon2b.queuedBlobDeletionCount).toBe(1);
    const drain = await drainPendingCorrespondenceBlobDeletions(ctxA, {
      storage,
      tenantConfig: cfgA,
    });
    expect(drain.deleted).toBeGreaterThanOrEqual(1);
    expect(await storage.objectExists?.(ctxA, { blobKey: storedB.blobKey })).toBe(false);

    // Staff matter (no barrier) + barred client + barred document_ref paired with allowed viewer
    const staffMatter: Matter = {
      ...seedMattersA[0]!,
      id: `M-STAFF-S209B-${randomUUID().slice(0, 8)}`,
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-000001'],
      leadFeeEarnerId: 'P-000001',
      responsiblePartnerId: 'P-000001',
    };
    await getMatterRepository().putMatter(ctxA, staffMatter);
    const staffEntry = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: staffMatter.id,
        channel: 'meeting',
        direction: 'internal_note',
        category: 'general',
        subject: 'Restricted staff matter note',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(staffEntry.ok).toBe(true);

    const feeEarner = seedPeopleA.find(
      (p) => p.isEmployee && p.employeeRoleId?.includes('fee_earner') && p.id !== 'P-000001',
    )!;
    const allowedStaff = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'matter',
      parentId: staffMatter.id,
      tenantConfig: cfgA,
    });
    expect(allowedStaff.correspondenceEntries.length).toBe(1);
    const deniedStaff = await loadCorrespondencePanelDataForParent(ctxA, feeEarner.id, {
      parentType: 'matter',
      parentId: staffMatter.id,
      tenantConfig: cfgA,
    });
    expect(deniedStaff.correspondenceEntries.length).toBe(0);

    // Barred client on linked_person_ids_json
    const clientPerson = seedPeopleA.find((p) => !p.isEmployee)!;
    const rcCtx5 = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09b Client Barrier',
            reason: 'S2-09b barred client test',
            targets: [{ targetType: 'person', targetId: clientPerson.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: feeEarner.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx5 },
        ),
      rcCtx5,
    );
    const clientNote = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: seedMattersA[0]!.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Barred client note',
        linkedPersonIds: [clientPerson.id],
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(clientNote.ok).toBe(true);
    if (!clientNote.ok) throw new Error('Expected clientNote.ok to be true');
    const allowedSee = await corrRepo.getVisibleEntryById(ctxA, {
      entryId: clientNote.entry.id,
      visibility: {
        viewerPersonId: 'P-000001',
        hasRestrictedAccess: true,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
    });
    expect(allowedSee?.id).toBe(clientNote.entry.id);

    const deniedSee = await corrRepo.getVisibleEntryById(ctxA, {
      entryId: clientNote.entry.id,
      visibility: {
        viewerPersonId: feeEarner.id,
        hasRestrictedAccess: false,
        canViewQuotes: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
      },
    });
    expect(deniedSee).toBeNull();

    // Barred document_ref attachment
    const docRepo = new TenantDocumentRepository();
    const docId = `DOC-S209B-${randomUUID().slice(0, 8)}`;
    const nowDocIso = new Date().toISOString();
    const docStored = await storage.putObject(ctxA, {
      category: 'documents',
      objectId: docId,
      fileName: 'barred-letter.pdf',
      contentType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    await docRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.document_templates (
           id, tenant_id, code, name, description, category, tags, output_document_type,
           status, created_by_user_id, created_at, updated_at
         ) VALUES ($1, $2, $3, 'Test Tpl', '', 'General', '[]'::jsonb, 'letter', 'Active', 'P-000001', $4::timestamptz, $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPL-S209B-${docId}`, tenantA, `S209B-${Date.now()}`, nowDocIso],
      );
      await tx.query(
        `INSERT INTO public.document_template_versions (
           id, tenant_id, template_id, version_number, status, storage_provider, blob_key,
           file_name, file_sha256, file_size_bytes, scan_status, created_by_user_id, created_at
         ) VALUES ($1, $2, $3, 1, 'Active', 'local-fs', 'tpl-key', 'tpl.docx', repeat('a', 64), 10, 'clean', 'P-000001', $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPLV-S209B-${docId}`, tenantA, `TPL-S209B-${docId}`, nowDocIso],
      );
      await docRepo.putDocumentInTx(tx, ctxA, {
        id: docId,
        tenantId: tenantA,
        title: 'Barred Letter',
        fileName: 'barred-letter.pdf',
        documentType: 'letter',
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: docStored.sizeBytes,
        fileSha256: docStored.sha256,
        templateId: `TPL-S209B-${docId}`,
        templateName: 'Test Tpl',
        templateVersionId: `TPLV-S209B-${docId}`,
        templateVersionNumber: 1,
        storageProvider: docStored.storageProvider,
        storageKey: docStored.blobKey,
        generatedByUserId: 'P-000001',
        generatedByName: 'Partner',
        generatedAt: nowDocIso,
        primaryMatterId: seedMattersA[0]!.id,
        primaryClientId: seedMattersA[0]!.clientId,
        isDeleted: false,
      });
    });
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09b Document Barrier',
            reason: 'S2-09b barred document test',
            targets: [{ targetType: 'document', targetId: docId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: feeEarner.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx5 },
        ),
      rcCtx5,
    );
    const docEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'general',
        matterId: seedMattersA[0]!.id,
        subject: 'Entry with barred doc attachment',
        bodyText: 'Body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'document_ref',
            documentId: docId,
            fileName: 'barred-letter.pdf',
            mimeType: 'application/pdf',
            sizeBytes: docStored.sizeBytes,
            sha256: docStored.sha256,
            scanStatus: 'clean',
          },
        ],
      }),
    );
    const barredAttId = docEntry.entry.attachments[0]!.id;
    const allowedDocToken = await issueCorrespondenceAttachmentDownloadToken(
      { attachmentId: barredAttId },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA, storageProvider: storage },
    );
    expect(allowedDocToken.ok).toBe(true);
    const deniedDocToken = await issueCorrespondenceAttachmentDownloadToken(
      { attachmentId: barredAttId },
      feeEarner.id,
      {
        tenantCtx: makeCtx(tenantA, feeEarner.id, ['fee_earner']),
        tenantConfig: cfgA,
        storageProvider: storage,
      },
    );
    expect(deniedDocToken).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // Refiling silently skips invisible document_ref attachment (R1203)
    const refilerCtx = makeCtx(tenantA, feeEarner.id, ['fee_earner']);
    const refileByFeeEarner = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: docEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: seedMattersA[2]!.id,
        reason: 'Wrong matter tested',
      },
      feeEarner.id,
      { tenantCtx: refilerCtx, tenantConfig: cfgA },
    );
    expect(refileByFeeEarner.ok).toBe(true);
    if (!refileByFeeEarner.ok) throw new Error('Expected refileByFeeEarner.ok to be true');
    expect(refileByFeeEarner.entry.attachments.length).toBe(0);
    void getPartyRepository;
  });

  it('6. R1204, R1205, R1206: global search enforces separate category flags (finance:view_matter only), hides barred doc filenames & body text, shows Misfiled badge, and links matter -> enquiry -> quote', async () => {
    const searchRepo = new TenantSearchRepository();
    const token = `S209BSEARCH${randomUUID().slice(0, 6).toUpperCase()}`;
    const bodySecret = `BODYSECRET${randomUUID().slice(0, 6).toUpperCase()}`;
    const matter = seedMattersA[0]!;
    const enquiry = seedEnquiriesA[0]!;
    const quote = seedQuotesA[0]!;

    // Seed entries across categories and parent combos
    const costsEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'costs_update',
        matterId: matter.id,
        enquiryId: enquiry.id,
        quoteId: quote.id,
        subject: `Costs update ${token}`,
        summary: 'Summary',
        bodyText: `Sensitive details ${bodySecret}`,
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.markEntryMisfiledInTx(ctxA, tx, {
        entryId: costsEntry.entry.id,
        reason: 'Wrong matter checked in search',
        actorPersonId: 'P-000001',
      }),
    );
    const quoteOnlyEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'outbound',
        category: 'quote',
        quoteId: quote.id,
        subject: `Quote sent ${token}`,
        bodyText: 'Quote body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const moaOnlyEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'outbound',
        category: 'money_on_account',
        enquiryId: enquiry.id,
        quoteId: quote.id,
        subject: `MOA request ${token}`,
        bodyText: 'MOA body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );

    // R1204: canViewFinance=TRUE WITHOUT canViewFinanceMatter MUST NOT see costs_update
    const financeViewOnly = await searchRepo.searchRecords(ctxA, {
      query: token,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: false,
        canViewFinance: true, // NOT sufficient for costs_update!
        canViewMoneyOnAccount: false,
        canViewFinanceMatter: false,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(financeViewOnly.totalCount).toBe(0);
    expect(financeViewOnly.countsByType.correspondence).toBe(0);

    // Full viewer sees all 3 with exact href priority (matter -> enquiry -> quote) & Misfiled badge
    const fullViewer = await searchRepo.searchRecords(ctxA, {
      query: token,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(fullViewer.totalCount).toBe(3);
    const byId = new Map(fullViewer.hits.map((h) => [h.id, h]));
    expect(byId.get(costsEntry.entry.id)?.statusLabel).toBe('Misfiled');
    expect(byId.get(costsEntry.entry.id)?.href).toBe(
      `/matters/${matter.id}?tab=correspondence&entry=${costsEntry.entry.id}`,
    );
    expect(byId.get(moaOnlyEntry.entry.id)?.href).toBe(
      `/enquiries/${enquiry.id}?tab=correspondence&entry=${moaOnlyEntry.entry.id}`,
    );
    expect(byId.get(quoteOnlyEntry.entry.id)?.href).toBe(
      `/quotes/${quote.id}?tab=correspondence&entry=${quoteOnlyEntry.entry.id}`,
    );

    // R1205: full-text body search finds entry WITHOUT exposing body text in result
    const bodyHit = await searchRepo.searchRecords(ctxA, {
      query: bodySecret,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(bodyHit.totalCount).toBe(1);
    const serializedHit = JSON.stringify(bodyHit.hits[0]);
    expect(serializedHit).not.toContain(bodySecret);

    // R1204: quote/MOA only viewer cannot see costs_update
    const quoteAndMoa = await searchRepo.searchRecords(ctxA, {
      query: token,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: false,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: false,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(quoteAndMoa.hits.map((h) => h.id).sort()).toEqual(
      [quoteOnlyEntry.entry.id, moaOnlyEntry.entry.id].sort(),
    );

    // Cross-tenant search returns zero hits
    const crossSearch = await searchRepo.searchRecords(ctxB, {
      query: token,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(crossSearch.totalCount).toBe(0);
    expect(crossSearch.countsByType.correspondence).toBe(0);

    // Barred document_ref attachment file name does NOT match excluded viewer (R1204)
    const feeEarner = seedPeopleA.find(
      (p) => p.isEmployee && p.employeeRoleId?.includes('fee_earner') && p.id !== 'P-000001',
    )!;
    const uniqueDocToken = `XQVZ${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
    const docRepo = new TenantDocumentRepository();
    const docId = `DOC-SRCH-${randomUUID().slice(0, 8)}`;
    const nowDocIso = new Date().toISOString();
    const docStored = await storage.putObject(ctxA, {
      category: 'documents',
      objectId: docId,
      fileName: `${uniqueDocToken}.pdf`,
      contentType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    await docRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.document_templates (
           id, tenant_id, code, name, description, category, tags, output_document_type,
           status, created_by_user_id, created_at, updated_at
         ) VALUES ($1, $2, $3, 'Search Tpl', '', 'General', '[]'::jsonb, 'letter', 'Active', 'P-000001', $4::timestamptz, $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPL-SRCH-${docId}`, tenantA, `SRCH-${Date.now()}`, nowDocIso],
      );
      await tx.query(
        `INSERT INTO public.document_template_versions (
           id, tenant_id, template_id, version_number, status, storage_provider, blob_key,
           file_name, file_sha256, file_size_bytes, scan_status, created_by_user_id, created_at
         ) VALUES ($1, $2, $3, 1, 'Active', 'local-fs', 'tpl-key', 'tpl.docx', repeat('a', 64), 10, 'clean', 'P-000001', $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPLV-SRCH-${docId}`, tenantA, `TPL-SRCH-${docId}`, nowDocIso],
      );
      await docRepo.putDocumentInTx(tx, ctxA, {
        id: docId,
        tenantId: tenantA,
        title: 'Barred Search Letter',
        fileName: `${uniqueDocToken}.pdf`,
        documentType: 'letter',
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: docStored.sizeBytes,
        fileSha256: docStored.sha256,
        templateId: `TPL-SRCH-${docId}`,
        templateName: 'Search Tpl',
        templateVersionId: `TPLV-SRCH-${docId}`,
        templateVersionNumber: 1,
        storageProvider: docStored.storageProvider,
        storageKey: docStored.blobKey,
        generatedByUserId: 'P-000001',
        generatedByName: 'Partner',
        generatedAt: nowDocIso,
        primaryMatterId: matter.id,
        primaryClientId: matter.clientId,
        isDeleted: false,
      });
    });
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'S2-09b Search Doc Barrier',
            reason: 'Privilege search restriction',
            targets: [{ targetType: 'document', targetId: docId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: feeEarner.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'general',
        matterId: matter.id,
        subject: 'Neutral subject without token',
        bodyText: 'Neutral body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'document_ref',
            documentId: docId,
            fileName: `${uniqueDocToken}.pdf`,
            mimeType: 'application/pdf',
            sizeBytes: docStored.sizeBytes,
            sha256: docStored.sha256,
            scanStatus: 'clean',
          },
        ],
      }),
    );

    const allowedAttSearch = await searchRepo.searchRecords(ctxA, {
      query: uniqueDocToken,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(allowedAttSearch.totalCount).toBe(1);

    const deniedAttSearch = await searchRepo.searchRecords(ctxA, {
      query: uniqueDocToken,
      entityTypes: ['correspondence'],
      actor: {
        actorId: feeEarner.id,
        hasRestrictedMatterAccess: false,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(deniedAttSearch.totalCount).toBe(0);
    expect(deniedAttSearch.countsByType.correspondence).toBe(0);
  });

  it('7. R1207 & review checks: actions return slim {ok, entryId, created} with zero barred attachment/internal leak, 403 upload never reads formData, and invalid channel/direction are rejected', async () => {
    const matter = seedMattersA[0]!;
    const targetMatter = seedMattersA[1]!;
    const feeEarner = seedPeopleA.find((p) => p.isEmployee && p.id === 'P-000002')!;
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    const reqKey = `rk-r1207-${randomUUID()}`;
    const reqOccurredAt = pastIso();

    // Create a manual entry via action as partner (P-000001)
    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });
    const createdRes = await logManualCorrespondenceAction({
      parentType: 'matter',
      parentId: matter.id,
      channel: 'phone',
      direction: 'inbound',
      category: 'general',
      subject: 'R1207 action payload check',
      summary: 'Slim response test',
      bodyText: 'Plain body',
      occurredAt: reqOccurredAt,
      requestKey: reqKey,
    });
    expect(createdRes.ok).toBe(true);
    expect(Object.keys(createdRes).sort()).toEqual(['created', 'entryId', 'ok']);
    expect((createdRes as { created?: boolean }).created).toBe(true);
    const createdEntryId = (createdRes as unknown as { entryId?: string }).entryId;
    expect(createdEntryId).toMatch(/^COR-/);

    // Exact repeat with same requestKey returns identical slim keys with created: false (R1215)
    const replayRes = await logManualCorrespondenceAction({
      parentType: 'matter',
      parentId: matter.id,
      channel: 'phone',
      direction: 'inbound',
      category: 'general',
      subject: 'R1207 action payload check',
      summary: 'Slim response test',
      bodyText: 'Plain body',
      occurredAt: reqOccurredAt,
      requestKey: reqKey,
    });
    expect(replayRes.ok).toBe(true);
    expect(Object.keys(replayRes).sort()).toEqual(['created', 'entryId', 'ok']);
    expect((replayRes as { created?: boolean }).created).toBe(false);
    expect((replayRes as unknown as { entryId?: string }).entryId).toBe(createdEntryId);

    // Invalid channel & direction rejected
    const badChannel = await logManualCorrespondenceAction({
      parentType: 'matter',
      parentId: matter.id,
      channel: 'carrier_pigeon' as unknown as 'email',
      direction: 'inbound',
      category: 'general',
      subject: 'Bad channel',
      occurredAt: pastIso(),
    });
    expect(badChannel).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    const badDirection = await logManualCorrespondenceAction({
      parentType: 'matter',
      parentId: matter.id,
      channel: 'email',
      direction: 'sideways' as unknown as 'inbound',
      category: 'general',
      subject: 'Bad direction',
      occurredAt: pastIso(),
    });
    expect(badDirection).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    // Barred document_ref attachment flagged by barred fee earner (R1207)
    const docRepo = new TenantDocumentRepository();
    const docId = `DOC-R1207-${randomUUID().slice(0, 8)}`;
    const secretFileName = `SECRET-R1207-${randomUUID().slice(0, 6)}.pdf`;
    const nowDocIso = new Date().toISOString();
    const docStored = await storage.putObject(ctxA, {
      category: 'documents',
      objectId: docId,
      fileName: secretFileName,
      contentType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    await docRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.document_templates (
           id, tenant_id, code, name, description, category, tags, output_document_type,
           status, created_by_user_id, created_at, updated_at
         ) VALUES ($1, $2, $3, 'R1207 Tpl', '', 'General', '[]'::jsonb, 'letter', 'Active', 'P-000001', $4::timestamptz, $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPL-${docId}`, tenantA, `R1207-${Date.now()}`, nowDocIso],
      );
      await tx.query(
        `INSERT INTO public.document_template_versions (
           id, tenant_id, template_id, version_number, status, storage_provider, blob_key,
           file_name, file_sha256, file_size_bytes, scan_status, created_by_user_id, created_at
         ) VALUES ($1, $2, $3, 1, 'Active', 'local-fs', 'tpl-key', 'tpl.docx', repeat('b', 64), 10, 'clean', 'P-000001', $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [`TPLV-${docId}`, tenantA, `TPL-${docId}`, nowDocIso],
      );
      await docRepo.putDocumentInTx(tx, ctxA, {
        id: docId,
        tenantId: tenantA,
        title: 'Barred R1207 Letter',
        fileName: secretFileName,
        documentType: 'letter',
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: docStored.sizeBytes,
        fileSha256: docStored.sha256,
        templateId: `TPL-${docId}`,
        templateName: 'R1207 Tpl',
        templateVersionId: `TPLV-${docId}`,
        templateVersionNumber: 1,
        storageProvider: docStored.storageProvider,
        storageKey: docStored.blobKey,
        generatedByUserId: 'P-000001',
        generatedByName: 'Partner',
        generatedAt: nowDocIso,
        primaryMatterId: matter.id,
        primaryClientId: matter.clientId,
        isDeleted: false,
      });
    });
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'R1207 Barred Doc',
            reason: 'R1207 test barrier',
            targets: [{ targetType: 'document', targetId: docId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: feeEarner.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    const barredEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'general',
        matterId: matter.id,
        subject: 'R1207 entry with barred attachment',
        bodyText: 'Public body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'document_ref',
            documentId: docId,
            fileName: secretFileName,
            mimeType: 'application/pdf',
            sizeBytes: docStored.sizeBytes,
            sha256: docStored.sha256,
            scanStatus: 'clean',
          },
        ],
      }),
    );

    // Allowed partner still sees the attachment in the panel (positive control)
    const partnerPanel = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'matter',
      parentId: matter.id,
      highlightEntryId: barredEntry.entry.id,
      tenantConfig: cfgA,
    });
    expect(
      partnerPanel.correspondenceEntries.find((e) => e.id === barredEntry.entry.id)?.attachments.map((a) => a.fileName),
    ).toEqual([secretFileName]);

    // Fee earner barred from document flags entry via action -> slim keys only, zero leak
    setTestActorSession(feeEarner.id, {
      tenantId: tenantA,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    const flaggedRes = await markCorrespondenceMisfiledAction({
      entryId: barredEntry.entry.id,
      reason: 'Flagged by barred fee earner',
    });
    expect(flaggedRes.ok).toBe(true);
    expect(Object.keys(flaggedRes).sort()).toEqual(['created', 'entryId', 'ok']);
    const flaggedJson = JSON.stringify(flaggedRes);
    expect(flaggedJson).not.toContain(secretFileName);
    expect(flaggedJson).not.toContain(docId);
    expect(flaggedJson).not.toContain(docStored.sha256);
    expect(flaggedJson).not.toContain(tenantA);
    expect(flaggedJson).not.toContain('P-000001');

    // Service-level check: markCorrespondenceMisfiledRecord also filters attachments for barred viewer
    const entry2 = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'general',
        matterId: matter.id,
        subject: 'R1207 service attachment filter',
        bodyText: 'Body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'document_ref',
            documentId: docId,
            fileName: secretFileName,
            mimeType: 'application/pdf',
            sizeBytes: docStored.sizeBytes,
            sha256: docStored.sha256,
            scanStatus: 'clean',
          },
        ],
      }),
    );
    const svcFlag = await markCorrespondenceMisfiledRecord(
      { entryId: entry2.entry.id, reason: 'Service flag check' },
      feeEarner.id,
      { tenantCtx: makeCtx(tenantA, feeEarner.id, ['fee_earner'], false), tenantConfig: cfgA },
    );
    expect(svcFlag.ok).toBe(true);
    if (!svcFlag.ok) throw new Error('Expected svcFlag.ok to be true');
    expect(svcFlag.entry.attachments).toEqual([]);

    // Refile via action returns identical slim keys only
    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });
    const refiledRes = await refileCorrespondenceEntryAction({
      sourceEntryId: barredEntry.entry.id,
      targetParentType: 'matter',
      targetParentId: targetMatter.id,
      requestKey: `rk-r1207-refile-${randomUUID()}`,
    });
    expect(refiledRes.ok).toBe(true);
    expect(Object.keys(refiledRes).sort()).toEqual(['created', 'entryId', 'ok']);
    expect((refiledRes as { created?: boolean }).created).toBe(true);

    // Review point: upload route returns 403 before calling request.formData() when actor lacks all 3 edit perms
    setTestActorSession('P-000009', {
      tenantId: tenantA,
      roles: ['finance'],
      mfaVerified: false,
    });
    let formDataCalled = false;
    const req403 = new NextRequest('http://localhost/api/correspondence/upload', {
      method: 'POST',
      headers: { 'content-length': '128' },
    });
    Object.defineProperty(req403, 'formData', {
      value: async () => {
        formDataCalled = true;
        throw new Error('formData should never be read on 403');
      },
    });
    const resp403 = await correspondenceUploadPOST(req403, { params: Promise.resolve({}) });
    expect(resp403.status).toBe(403);
    expect(formDataCalled).toBe(false);
  });

  it('8. R1210, R1211, R1213: neutral refile conflict, refile by matterNumber, sender/recipient limits, summary bank masking, and anonymised UI flags', async () => {
    const srcMatter = seedMattersA[0]!;
    const dstMatter = seedMattersA[1]!;
    const feeEarner = seedPeopleA.find((p) => p.isEmployee && p.id === 'P-000002')!;
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);

    // Create a barred target matter for R1210 & R1211
    const barredTarget: Matter = {
      ...dstMatter,
      id: `M-R1210-BAR-${randomUUID().slice(0, 6)}`,
      matterNumber: `R1210-${randomUUID().slice(0, 6).toUpperCase()}`,
      title: 'R1210 Barred Target',
    };
    await getMatterRepository().putMatter(ctxA, barredTarget);
    await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'R1210 Refile Target Barrier',
            reason: 'R1210 test barrier',
            targets: [{ targetType: 'matter', targetId: barredTarget.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: feeEarner.id, effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );

    // Seed an entry on srcMatter, then refile it to barredTarget as P-000001
    const origEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        matterId: srcMatter.id,
        subject: 'R1210 source entry',
        bodyText: 'Body',
        senderDisplay: 'Firm',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const r1210Refile = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: origEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: barredTarget.id,
        reason: 'Refiling to barred matter',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(r1210Refile.ok).toBe(true);

    // Allowed editor gets the clearer message
    const allowedRepeat = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: origEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: srcMatter.id,
        reason: 'Retry allowed editor',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(allowedRepeat).toMatchObject({
      ok: false,
      code: 'CONFLICT',
      error: 'This entry has already been refiled.',
    });

    // Barred editor gets neutral message matching anonymised source
    const deniedRepeat = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: origEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: srcMatter.id,
        reason: 'Retry denied editor',
      },
      feeEarner.id,
      { tenantCtx: makeCtx(tenantA, feeEarner.id, ['fee_earner'], false), tenantConfig: cfgA },
    );
    expect(deniedRepeat).toMatchObject({
      ok: false,
      code: 'CONFLICT',
      error: "This entry can't be refiled.",
    });

    // Anonymised entry gives the exact same neutral message
    const anonEnqForRefile: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1210-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1210-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: null,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, anonEnqForRefile);
    const anonEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: anonEnqForRefile.id,
        subject: 'Will anonymise',
        bodyText: 'Personal details',
        senderDisplay: 'Prospect',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.anonymiseEnquiryCorrespondenceInTx(ctxA, tx, {
        enquiryId: anonEnqForRefile.id,
        nowIso: new Date().toISOString(),
      }),
    );
    const anonRepeat = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: anonEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: dstMatter.id,
        reason: 'Attempt on anonymised',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(anonRepeat).toMatchObject({
      ok: false,
      error: "This entry can't be refiled.",
    });

    // R1211: refile by matterNumber (mixed case + surrounding spaces)
    const entryForNumber = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: srcMatter.id,
        subject: 'R1211 matter number refile',
        bodyText: 'Body',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const byNumRes = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: entryForNumber.entry.id,
        targetParentType: 'matter',
        targetParentId: `  ${dstMatter.matterNumber.toLowerCase()}  `,
        reason: 'Refile by matter number',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(byNumRes.ok).toBe(true);
    if (!byNumRes.ok) throw new Error('Expected refile by matterNumber to succeed');
    expect(byNumRes.entry.matterId).toBe(dstMatter.id);

    // Hidden matter number and invented matter number give identical NOT_FOUND
    const entryForHiddenNum = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: srcMatter.id,
        subject: 'R1211 hidden matter number source',
        bodyText: 'Body',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const hiddenNumRes = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: entryForHiddenNum.entry.id,
        targetParentType: 'matter',
        targetParentId: barredTarget.matterNumber,
        reason: 'Hidden matter number',
      },
      feeEarner.id,
      { tenantCtx: makeCtx(tenantA, feeEarner.id, ['fee_earner'], false), tenantConfig: cfgA },
    );
    const unknownNumRes = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: entryForHiddenNum.entry.id,
        targetParentType: 'matter',
        targetParentId: 'NOPE-999999',
        reason: 'Invented matter number',
      },
      feeEarner.id,
      { tenantCtx: makeCtx(tenantA, feeEarner.id, ['fee_earner'], false), tenantConfig: cfgA },
    );
    expect(hiddenNumRes).toEqual({ ok: false, code: 'NOT_FOUND', error: 'Record not found.' });
    expect(unknownNumRes).toEqual(hiddenNumRes);

    // Duplicate visible matterNumber asks for the matter ID
    const dupNum = `DUP-${randomUUID().slice(0, 6).toUpperCase()}`;
    const dup1: Matter = { ...dstMatter, id: `M-DUP1-${randomUUID().slice(0, 5)}`, matterNumber: dupNum };
    const dup2: Matter = { ...dstMatter, id: `M-DUP2-${randomUUID().slice(0, 5)}`, matterNumber: dupNum };
    await getMatterRepository().putMatter(ctxA, dup1);
    await getMatterRepository().putMatter(ctxA, dup2);
    const dupEntry = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: srcMatter.id,
        subject: 'R1211 duplicate number source',
        bodyText: 'Body',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const dupRes = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: dupEntry.entry.id,
        targetParentType: 'matter',
        targetParentId: dupNum,
        reason: 'Duplicate matter number',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(dupRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect((dupRes as { error?: string }).error).toMatch(/ID/i);

    // R1213: sender > 300, > 100 recipients, recipient > 320 rejected
    expect(
      await createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: srcMatter.id,
          channel: 'email',
          direction: 'inbound',
          category: 'general',
          subject: 'Sender too long',
          senderDisplay: 'S'.repeat(301),
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    expect(
      await createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: srcMatter.id,
          channel: 'email',
          direction: 'inbound',
          category: 'general',
          subject: 'Too many recipients',
          recipients: Array.from({ length: 101 }, (_, i) => `u${i}@example.test`),
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    expect(
      await createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: srcMatter.id,
          channel: 'email',
          direction: 'inbound',
          category: 'general',
          subject: 'Recipient too long',
          recipients: ['r'.repeat(321)],
          occurredAt: pastIso(),
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      ),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    // R1213: MOA summary bank detail masking
    const moaSum = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: srcMatter.id,
        channel: 'letter',
        direction: 'outbound',
        category: 'money_on_account',
        subject: 'MOA summary masking check',
        summary: 'Sort code: 12-34-56, Account number: 12345678, IBAN: GB82WEST12345698765432, BIC: WESTGB2L',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(moaSum.ok).toBe(true);
    if (!moaSum.ok) throw new Error('Expected moaSum.ok to be true');
    expect(moaSum.entry.summary).not.toContain('12-34-56');
    expect(moaSum.entry.summary).not.toContain('12345678');
    expect(moaSum.entry.summary).not.toContain('GB82WEST12345698765432');
    expect(moaSum.entry.summary).not.toContain('WESTGB2L');
    expect(moaSum.entry.summary).toContain('[redacted]');

    // R1213: anonymised enquiry and its quote hide Log/Flag/Refile flags; anonymised entry has isAnonymised: true
    const anonEnqPanel: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1213-UI-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1213-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: pastIso(),
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, anonEnqPanel);
    const anonQuotePanel: Quote = {
      ...seedQuotesA[0]!,
      id: `Q-R1213-UI-${randomUUID().slice(0, 6)}`,
      reference: `Q-R1213-${randomUUID().slice(0, 4)}`,
      linkedEnquiryId: anonEnqPanel.id,
      convertedMatterId: null,
    };
    await getIntakeQuoteRepository().putQuote(ctxA, anonQuotePanel);

    const enqPanelData = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'enquiry',
      parentId: anonEnqPanel.id,
      tenantConfig: cfgA,
    });
    expect(enqPanelData.canLogCorrespondence).toBe(false);
    expect(enqPanelData.canEditCorrespondence).toBe(false);

    const quotePanelData = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'quote',
      parentId: anonQuotePanel.id,
      tenantConfig: cfgA,
    });
    expect(quotePanelData.canLogCorrespondence).toBe(false);
    expect(quotePanelData.canEditCorrespondence).toBe(false);

    const anonEntryPanel = await loadCorrespondencePanelDataForParent(ctxA, 'P-000001', {
      parentType: 'enquiry',
      parentId: anonEnqForRefile.id,
      highlightEntryId: anonEntry.entry.id,
      tenantConfig: cfgA,
    });
    const anonPanelRow = anonEntryPanel.correspondenceEntries.find(
      (e) => e.id === anonEntry.entry.id,
    );
    expect(anonPanelRow).toBeDefined();
    expect(anonPanelRow?.isAnonymised).toBe(true);
  });

  it('9. R1209: body-only match is still found and ranks strictly below subject match with unchanged counts', async () => {
    const searchRepo = new TenantSearchRepository();
    const matter = seedMattersA[0]!;
    const tok = `R1209RANK${randomUUID().slice(0, 6).toUpperCase()}`;

    const bodyOnly = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        matterId: matter.id,
        subject: 'Neutral subject alpha',
        summary: 'Neutral summary alpha',
        bodyText: `Message mentions ${tok} inside the body text only.`,
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );
    const subjMatch = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        matterId: matter.id,
        subject: `Subject mentions ${tok}`,
        summary: 'Neutral summary beta',
        bodyText: 'Neutral body text without token.',
        senderDisplay: 'Client',
        occurredAt: pastIso(),
        loggedById: 'P-000001',
      }),
    );

    const res = await searchRepo.searchRecords(ctxA, {
      query: tok,
      entityTypes: ['correspondence'],
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewMoneyOnAccount: true,
        canViewFinanceMatter: true,
        canViewKeyDates: false,
        permittedDiaryTeamIds: [],
        canViewRegisters: false,
        canManageUndertakings: false,
      },
    });
    expect(res.totalCount).toBe(2);
    expect(res.countsByType.correspondence).toBe(2);
    expect(res.hits.map((h) => h.id)).toEqual([subjMatch.entry.id, bodyOnly.entry.id]);
  });

  it('10. R1214: POST /api/correspondence/upload saves PDF on matter, enquiry, and quote, and refuses anonymised (409) and barred/cross-tenant/invented (identical 404) without storing files', async () => {
    const putSpy = vi.spyOn(LocalTenantStorageProvider.prototype, 'putObject');
    const rcCtx = makeCtx(tenantA, 'P-000003', ['risk_compliance'], true);
    const matter = seedMattersA[0]!;

    const liveEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1214-LIVE-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1214-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: undefined,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, liveEnq);

    const liveQuote: Quote = {
      ...seedQuotesA[0]!,
      id: `Q-R1214-LIVE-${randomUUID().slice(0, 6)}`,
      reference: `Q-R1214-${randomUUID().slice(0, 4)}`,
      linkedEnquiryId: liveEnq.id,
      convertedMatterId: null,
    };
    await getIntakeQuoteRepository().putQuote(ctxA, liveQuote);

    const anonEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1214-ANON-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1214A-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: pastIso(),
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, anonEnq);

    const anonQuote: Quote = {
      ...seedQuotesA[0]!,
      id: `Q-R1214-ANON-${randomUUID().slice(0, 6)}`,
      reference: `Q-R1214A-${randomUUID().slice(0, 4)}`,
      linkedEnquiryId: anonEnq.id,
      convertedMatterId: null,
    };
    await getIntakeQuoteRepository().putQuote(ctxA, anonQuote);

    const barredPersonBase = seedPeopleA.find((p) => !p.isEmployee)!;
    const barredClientId = `P-R1214-BAR-${randomUUID().slice(0, 6)}`;
    const barredClient: Person = {
      ...barredPersonBase,
      id: barredClientId,
      isEmployee: false,
      firstName: 'Barred',
      surname: 'EnquiryClient',
    };
    await getPartyRepository().putPerson(ctxA, barredClient);

    const barredEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1214-BAR-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1214B-${randomUUID().slice(0, 4)}`,
      linkedPersonId: barredClientId,
      linkedOrganisationId: null,
      convertedMatterId: null,
      anonymisedAt: undefined,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, barredEnq);

    const barredQuote: Quote = {
      ...seedQuotesA[0]!,
      id: `Q-R1214-BAR-${randomUUID().slice(0, 6)}`,
      reference: `Q-R1214B-${randomUUID().slice(0, 4)}`,
      linkedEnquiryId: liveEnq.id,
      clientType: 'existing',
      linkedPersonId: barredClientId,
      linkedOrganisationId: null,
      convertedMatterId: null,
    };
    await getIntakeQuoteRepository().putQuote(ctxA, barredQuote);

    const bravoOnlyEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1214-BRAVO-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1214BR-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: undefined,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxB, bravoOnlyEnq);

    const barrierRes = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'R1214 Barred Enquiry Client',
            reason: 'R1214 upload precheck test',
            targets: [{ targetType: 'person', targetId: barredClientId }],
            principals: [
              { personId: 'P-000003', effect: 'allow' },
              { personId: 'P-000001', effect: 'deny' },
            ],
            approvedByPersonId: 'P-000003',
          },
          'P-000003',
          { tenantCtx: rcCtx },
        ),
      rcCtx,
    );
    expect(barrierRes.ok).toBe(true);

    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });

    const postPdf = async (
      parentType: 'matter' | 'enquiry' | 'quote',
      parentId: string,
      subject: string,
    ) => {
      const fd = new FormData();
      fd.append('parentType', parentType);
      fd.append('parentId', parentId);
      fd.append('channel', 'letter');
      fd.append('direction', 'inbound');
      fd.append('category', 'general');
      fd.append('subject', subject);
      fd.append('occurredAt', pastIso());
      fd.append('files', new File([PDF_BYTES], 'note.pdf', { type: 'application/pdf' }));
      const req = new NextRequest('http://localhost/api/correspondence/upload', {
        method: 'POST',
        headers: { 'content-length': '2048' },
        body: fd,
      });
      const res = await correspondenceUploadPOST(req, { params: Promise.resolve({}) });
      const json = (await res.json()) as {
        ok?: boolean;
        entryId?: string;
        attachmentCount?: number;
        code?: string;
        error?: string;
      };
      return { status: res.status, json };
    };

    // Positive: matter, enquiry, quote each return 200 with attachmentCount: 1 and land on the right record.
    const positiveTargets = [
      { type: 'matter' as const, id: matter.id, subject: 'R1214 matter PDF' },
      { type: 'enquiry' as const, id: liveEnq.id, subject: 'R1214 enquiry PDF' },
      { type: 'quote' as const, id: liveQuote.id, subject: 'R1214 quote PDF' },
    ];
    const positiveResults = [];
    for (const target of positiveTargets) {
      positiveResults.push({ target, res: await postPdf(target.type, target.id, target.subject) });
    }
    expect.soft(
      positiveResults.map((r) => ({ type: r.target.type, status: r.res.status, code: r.res.json.code })),
    ).toEqual([
      { type: 'matter', status: 200, code: undefined },
      { type: 'enquiry', status: 200, code: undefined },
      { type: 'quote', status: 200, code: undefined },
    ]);
    for (const { target, res } of positiveResults) {
      expect(res.status, `${target.type}: ${JSON.stringify(res.json)}`).toBe(200);
      expect(res.json.ok).toBe(true);
      expect(res.json.attachmentCount).toBe(1);
      expect(res.json.entryId).toMatch(/^COR-/);
      const saved = await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
        corrRepo.getEntryByIdInTx(ctxA, tx, res.json.entryId!),
      );
      expect(saved).not.toBeNull();
      if (target.type === 'matter') {
        expect(saved?.matterId).toBe(target.id);
        expect(saved?.enquiryId).toBeNull();
        expect(saved?.quoteId).toBeNull();
      } else if (target.type === 'enquiry') {
        expect(saved?.enquiryId).toBe(target.id);
        expect(saved?.quoteId).toBeNull();
      } else {
        expect(saved?.quoteId).toBe(target.id);
        expect(saved?.enquiryId).toBeNull();
      }
    }
    expect(putSpy).toHaveBeenCalledTimes(3);
    putSpy.mockClear();

    // Negative: anonymised enquiry and its quote return 409 and store 0 files.
    const anonEnqRes = await postPdf('enquiry', anonEnq.id, 'R1214 anon enquiry');
    expect(anonEnqRes.status).toBe(409);
    const anonQuoteRes = await postPdf('quote', anonQuote.id, 'R1214 anon quote');
    expect(anonQuoteRes.status).toBe(409);

    // Negative: barred enquiry, barred quote, cross-tenant enquiry, and invented enquiry return identical 404 and store 0 files.
    const inventedRes = await postPdf('enquiry', `ENQ-INVENTED-${randomUUID().slice(0, 6)}`, 'R1214 invented');
    const barredEnqRes = await postPdf('enquiry', barredEnq.id, 'R1214 barred enquiry');
    const barredQuoteRes = await postPdf('quote', barredQuote.id, 'R1214 barred quote');
    const bravoEnqRes = await postPdf('enquiry', bravoOnlyEnq.id, 'R1214 bravo enquiry');

    expect(inventedRes.status).toBe(404);
    expect(barredEnqRes.status).toBe(404);
    expect(barredQuoteRes.status).toBe(404);
    expect(bravoEnqRes.status).toBe(404);
    expect(barredEnqRes.json).toEqual(inventedRes.json);
    expect(barredQuoteRes.json).toEqual(inventedRes.json);
    expect(bravoEnqRes.json).toEqual(inventedRes.json);
    expect(putSpy).toHaveBeenCalledTimes(0);
  });

  it('11. R1215 & R1216: exact replay matches (order-independent files & converted enquiry), mismatched replay and refile target return CONFLICT & clean up files, and requestKey is limited to 128 chars [A-Za-z0-9_-]', async () => {
    const MISMATCH_MSG =
      'This entry may already have been saved. Copy any changes you need, then close this form and check the log.';
    const NEUTRAL_CONFLICT_MSG =
      'This request could not be completed. Please refresh and try again.';

    const matterA = seedMattersA[0]!;
    const matterB = seedMattersA[1]!;
    const clientBase = seedPeopleA.find((p) => !p.isEmployee)!;
    const clientPersonId = `P-R1215-A-${randomUUID().slice(0, 6)}`;
    const otherClientId = `P-R1215-B-${randomUUID().slice(0, 6)}`;
    await getPartyRepository().putPerson(ctxA, {
      ...clientBase,
      id: clientPersonId,
      isEmployee: false,
      firstName: 'Alpha',
      surname: 'ReplayClient',
    });
    await getPartyRepository().putPerson(ctxA, {
      ...clientBase,
      id: otherClientId,
      isEmployee: false,
      firstName: 'Beta',
      surname: 'ReplayClient',
    });
    const clientPerson = { id: clientPersonId };
    const otherClient = { id: otherClientId };
    const pdfAlt = new TextEncoder().encode('%PDF-1.4\n3 0 obj<<>>endobj\n');
    const deletedKeys: string[] = [];
    const spyStorage: DocumentStorageProvider = {
      providerId: storage.providerId,
      putObject: (c, p) => storage.putObject(c, p),
      getObjectBytes: (c, p) => storage.getObjectBytes(c, p),
      getMalwareScanStatus: (c, p) => storage.getMalwareScanStatus(c, p),
      deleteObject: async (c, p) => {
        deletedKeys.push(p.blobKey);
        return storage.deleteObject(c, p);
      },
      issueScopedDownloadToken: (c, p, t) => storage.issueScopedDownloadToken(c, p, t),
      verifyScopedDownloadToken: (c, t) => storage.verifyScopedDownloadToken(c, t),
    };

    const reqKey = `rk-r1215-${randomUUID()}`;
    const occurredAt = pastIso();
    const baseInput = {
      parentType: 'matter' as const,
      parentId: matterA.id,
      channel: 'email' as const,
      direction: 'inbound' as const,
      category: 'general' as const,
      subject: 'Initial R1215 subject',
      summary: 'Initial summary',
      bodyText: 'Initial body text',
      senderDisplay: 'Client Sender',
      recipients: ['alpha@example.test', 'beta@example.test'],
      linkedPersonIds: [clientPerson.id],
      occurredAt,
      requestKey: reqKey,
    };
    const baseFiles = [
      { fileName: 'first.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
      { fileName: 'second.pdf', mimeType: 'application/pdf', bytes: pdfAlt },
    ];

    const created = await createManualCorrespondenceRecord(baseInput, 'P-000001', {
      tenantCtx: ctxA,
      tenantConfig: cfgA,
      storageProvider: spyStorage,
      files: baseFiles,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('Expected created.ok to be true');
    expect(created.created).toBe(true);

    // Exact repeat with files in reversed order -> created: false, returns original, deletes 2 duplicates
    deletedKeys.length = 0;
    const exactRepeat = await createManualCorrespondenceRecord(baseInput, 'P-000001', {
      tenantCtx: ctxA,
      tenantConfig: cfgA,
      storageProvider: spyStorage,
      files: [baseFiles[1]!, baseFiles[0]!],
    });
    expect(exactRepeat.ok).toBe(true);
    if (!exactRepeat.ok) throw new Error('Expected exactRepeat.ok to be true');
    expect(exactRepeat.created).toBe(false);
    expect(exactRepeat.entry.id).toBe(created.entry.id);
    expect(deletedKeys.length).toBe(2);

    // Mismatched repeats: different matter, enquiry, corrected subject, added file, unmatched extra picked party
    const liveEnq: Enquiry = {
      ...seedEnquiriesA[0]!,
      id: `ENQ-R1215-${randomUUID().slice(0, 6)}`,
      reference: `ENQ-R1215-${randomUUID().slice(0, 4)}`,
      convertedMatterId: null,
      anonymisedAt: undefined,
    };
    await getIntakeQuoteRepository().putEnquiry(ctxA, liveEnq);

    const mismatches: Array<{ label: string; input: typeof baseInput; files: typeof baseFiles }> = [
      {
        label: 'different matter',
        input: { ...baseInput, parentId: matterB.id },
        files: baseFiles,
      },
      {
        label: 'enquiry instead of matter',
        input: {
          ...baseInput,
          parentType: 'enquiry' as unknown as 'matter',
          parentId: liveEnq.id,
        },
        files: baseFiles,
      },
      {
        label: 'corrected subject',
        input: { ...baseInput, subject: 'Corrected R1215 subject' },
        files: baseFiles,
      },
      {
        label: 'added file',
        input: baseInput,
        files: [...baseFiles, { fileName: 'extra.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES }],
      },
      {
        label: 'unmatched extra picked party',
        input: { ...baseInput, linkedPersonIds: [clientPerson.id, otherClient.id] },
        files: baseFiles,
      },
    ];
    for (const m of mismatches) {
      deletedKeys.length = 0;
      const res = await createManualCorrespondenceRecord(m.input, 'P-000001', {
        tenantCtx: ctxA,
        tenantConfig: cfgA,
        storageProvider: spyStorage,
        files: m.files,
      });
      expect(res, m.label).toEqual({
        ok: false,
        code: 'CONFLICT',
        error: MISMATCH_MSG,
      });
      expect(deletedKeys.length, `${m.label} cleanup`).toBe(m.files.length);
    }

    // Different-actor reuse keeps neutral message (and deletes files stored by the rejected request)
    deletedKeys.length = 0;
    const diffActorRes = await createManualCorrespondenceRecord(baseInput, 'P-000002', {
      tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner'], false),
      tenantConfig: cfgA,
      storageProvider: spyStorage,
      files: baseFiles,
    });
    expect(diffActorRes).toEqual({
      ok: false,
      code: 'CONFLICT',
      error: NEUTRAL_CONFLICT_MSG,
    });
    expect(deletedKeys.length).toBe(baseFiles.length);

    // Exact repeat after enquiry is converted to a matter still returns created: false
    const convEnqKey = `rk-r1215-conv-${randomUUID()}`;
    const convOcc = pastIso();
    const enqEntryInput = {
      parentType: 'enquiry' as const,
      parentId: liveEnq.id,
      channel: 'phone' as const,
      direction: 'inbound' as const,
      category: 'general' as const,
      subject: 'Pre-conversion enquiry call',
      occurredAt: convOcc,
      requestKey: convEnqKey,
    };
    const enqCreated = await createManualCorrespondenceRecord(enqEntryInput, 'P-000001', {
      tenantCtx: ctxA,
      tenantConfig: cfgA,
    });
    expect(enqCreated.ok).toBe(true);
    if (!enqCreated.ok) throw new Error('Expected enqCreated.ok to be true');
    await getIntakeQuoteRepository().putEnquiry(ctxA, {
      ...liveEnq,
      convertedMatterId: matterA.id,
    });
    await corrRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `UPDATE public.correspondence_entries
            SET matter_id = $3
          WHERE tenant_id = $1 AND id = $2`,
        [tenantA, enqCreated.entry.id, matterA.id],
      );
    });
    const enqReplayAfterConv = await createManualCorrespondenceRecord(enqEntryInput, 'P-000001', {
      tenantCtx: ctxA,
      tenantConfig: cfgA,
    });
    expect(enqReplayAfterConv.ok).toBe(true);
    if (!enqReplayAfterConv.ok) throw new Error('Expected enqReplayAfterConv.ok to be true');
    expect(enqReplayAfterConv.created).toBe(false);
    expect(enqReplayAfterConv.entry.id).toBe(enqCreated.entry.id);

    // Refiling with same requestKey and different target returns neutral CONFLICT; same target returns created: false
    const refileKey = `rk-r1215-refile-${randomUUID()}`;
    const refileSrc = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matterA.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Refile replay source',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(refileSrc.ok).toBe(true);
    if (!refileSrc.ok) throw new Error('Expected refileSrc.ok to be true');
    const refiled1 = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: refileSrc.entry.id,
        targetParentType: 'matter',
        targetParentId: matterB.id,
        reason: 'Wrong matter originally',
        requestKey: refileKey,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(refiled1.ok).toBe(true);
    if (!refiled1.ok) throw new Error('Expected refiled1.ok to be true');
    expect(refiled1.created).toBe(true);

    const refileSameTarget = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: refileSrc.entry.id,
        targetParentType: 'matter',
        targetParentId: matterB.id,
        reason: 'Wrong matter originally',
        requestKey: refileKey,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(refileSameTarget.ok).toBe(true);
    if (!refileSameTarget.ok) throw new Error('Expected refileSameTarget.ok to be true');
    expect(refileSameTarget.created).toBe(false);
    expect(refileSameTarget.entry.id).toBe(refiled1.entry.id);

    const refileDiffTarget = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: refileSrc.entry.id,
        targetParentType: 'enquiry',
        targetParentId: liveEnq.id,
        reason: 'Wrong matter originally',
        requestKey: refileKey,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(refileDiffTarget).toEqual({
      ok: false,
      code: 'CONFLICT',
      error: NEUTRAL_CONFLICT_MSG,
    });
  });

  it('12. R1216: requestKey is limited to 128 chars from [A-Za-z0-9_-] on logging (service & route) and refiling, with empty allowed', async () => {
    const matterA = seedMattersA[0]!;
    const matterB = seedMattersA[1]!;
    const pdfFile = { fileName: 'first.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES };
    const enqCreated = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matterA.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'R1216 refile source',
        occurredAt: pastIso(),
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(enqCreated.ok).toBe(true);
    if (!enqCreated.ok) throw new Error('Expected enqCreated.ok to be true');

    const key128 = `aB0_-${'k'.repeat(123)}`;
    const key129 = 'k'.repeat(129);
    const badCharKey = 'bad key!';
    const putSpy = vi.spyOn(LocalTenantStorageProvider.prototype, 'putObject');
    setTestActorSession('P-000001', {
      tenantId: tenantA,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    });

    for (const invalidKey of [key129, badCharKey]) {
      const svcBad = await createManualCorrespondenceRecord(
        {
          parentType: 'matter',
          parentId: matterA.id,
          channel: 'phone',
          direction: 'inbound',
          category: 'general',
          subject: 'Invalid key service',
          occurredAt: pastIso(),
          requestKey: invalidKey,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA, storageProvider: storage, files: [pdfFile] },
      );
      expect(svcBad.ok, `service invalidKey len=${invalidKey.length}`).toBe(false);
      if (!svcBad.ok) expect(svcBad.code).toBe('VALIDATION_ERROR');

      const fd = new FormData();
      fd.append('parentType', 'matter');
      fd.append('parentId', matterA.id);
      fd.append('channel', 'letter');
      fd.append('direction', 'inbound');
      fd.append('category', 'general');
      fd.append('subject', 'Invalid key route');
      fd.append('occurredAt', pastIso());
      fd.append('requestKey', invalidKey);
      fd.append('files', new File([PDF_BYTES], 'note.pdf', { type: 'application/pdf' }));
      const req = new NextRequest('http://localhost/api/correspondence/upload', {
        method: 'POST',
        headers: { 'content-length': '2048' },
        body: fd,
      });
      const routeRes = await correspondenceUploadPOST(req, { params: Promise.resolve({}) });
      const routeJson = (await routeRes.json()) as { ok?: boolean; code?: string };
      expect(routeRes.status, `route invalidKey len=${invalidKey.length}`).toBe(400);
      expect(routeJson.code).toBe('VALIDATION_ERROR');

      const refileBad = await refileCorrespondenceEntryRecord(
        {
          sourceEntryId: enqCreated.entry.id,
          targetParentType: 'matter',
          targetParentId: matterB.id,
          reason: 'Invalid key refile check',
          requestKey: invalidKey,
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: cfgA },
      );
      expect(refileBad.ok, `refile invalidKey len=${invalidKey.length}`).toBe(false);
      if (!refileBad.ok) expect(refileBad.code).toBe('VALIDATION_ERROR');
    }
    expect(putSpy).toHaveBeenCalledTimes(0);

    // Empty/blank key remains allowed
    const okEmpty = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matterA.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Empty key allowed',
        occurredAt: pastIso(),
        requestKey: '   ',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(okEmpty.ok).toBe(true);

    // 128-character valid key succeeds for both logging and refiling
    const ok128Log = await createManualCorrespondenceRecord(
      {
        parentType: 'matter',
        parentId: matterA.id,
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        subject: 'Valid 128 key log',
        occurredAt: pastIso(),
        requestKey: key128,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(ok128Log.ok).toBe(true);
    const refile128Key = `rF9-_${'r'.repeat(123)}`;
    const ok128Refile = await refileCorrespondenceEntryRecord(
      {
        sourceEntryId: enqCreated.entry.id,
        targetParentType: 'matter',
        targetParentId: matterB.id,
        reason: 'Valid 128 key refile check',
        requestKey: refile128Key,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: cfgA },
    );
    expect(ok128Refile.ok).toBe(true);
  });
});
