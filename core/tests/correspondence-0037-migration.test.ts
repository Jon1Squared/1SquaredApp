import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CORE_REQUIRED_SCHEMA_VERSION,
  CORE_TENANT_MIGRATIONS,
  CORRESPONDENCE_ANONYMISED_FILE_NAME,
  CORRESPONDENCE_ANONYMISED_MISFILED_REASON,
  CORRESPONDENCE_ANONYMISED_SENDER,
  CORRESPONDENCE_ANONYMISED_SUBJECT,
  CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE,
  TenantCorrespondenceRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { CORRESPONDENCE_MANUAL_AND_SEARCH_MIGRATION_0037 } from '../src/tenancy/migrations/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { getActiveTenantConfiguration } from '@/platform/tenantRuntime';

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
    correlationId: `corr-0037-${tenantId}-${actorId}`,
  });
}

describe('Migration 0037: correspondence manual, search indexes, request_key and trigger hardening (R1185, R1193-R1196)', () => {
  const tenantA = 'cor0037-alpha';
  const tenantB = 'cor0037-bravo';
  const ctxA = makeCtx(tenantA, 'P-000001');
  const ctxB = makeCtx(tenantB, 'P-000001');
  const corrRepo = new TenantCorrespondenceRepository();
  const outboxRepo = new TenantOutboxRepository();

  let matterIdA = '';
  let enquiryIdA = '';
  let matterIdB = '';
  let enquiryIdB = '';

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

    const baseCfg = getActiveTenantConfiguration();
    const cfgA = { ...baseCfg, tenantId: tenantA };
    const seedA = createSeedStore(new Date(), { includeSyntheticEntraOids: true });
    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: seedA,
      clearFirst: true,
      tenantConfig: cfgA,
    });
    matterIdA = seedA.matters[0]!.id;
    enquiryIdA = seedA.enquiries[0]!.id;

    const cfgB = { ...baseCfg, tenantId: tenantB };
    const seedB = createSeedStore(new Date(), { includeSyntheticEntraOids: true });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: seedB,
      clearFirst: true,
      tenantConfig: cfgB,
    });
    matterIdB = seedB.matters[0]!.id;
    enquiryIdB = seedB.enquiries[0]!.id;
  }, 90_000);

  it('1. bumps CORE_REQUIRED_SCHEMA_VERSION to 0037, installs all 3 GIN indexes + request_key index, and contains zero GRANT statements', async () => {
    expect(CORE_REQUIRED_SCHEMA_VERSION).toBe('0038');
    const mig = CORE_TENANT_MIGRATIONS.find((m) => m.version === '0037');
    expect(mig).toEqual(CORRESPONDENCE_MANUAL_AND_SEARCH_MIGRATION_0037);
    expect(mig!.upSql).not.toMatch(/\bGRANT\b/i);

    const direct = await createDirectMigrationClient({ ctx: ctxA });
    try {
      const idxRes = await direct.query<{ indexname: string }>(
        `SELECT indexname
           FROM pg_indexes
          WHERE schemaname = 'public'
            AND indexname IN (
              'uq_correspondence_entries_request_key',
              'idx_search_correspondence_entries_trgm',
              'idx_search_correspondence_entries_fts',
              'idx_search_correspondence_attachments_file_name_trgm'
            )`,
      );
      expect(idxRes.rows.map((r) => r.indexname).sort()).toEqual([
        'idx_search_correspondence_attachments_file_name_trgm',
        'idx_search_correspondence_entries_fts',
        'idx_search_correspondence_entries_trgm',
        'uq_correspondence_entries_request_key',
      ]);
    } finally {
      await direct.end();
    }
  });

  it('2. R1193: enforces strict misfiled rules and allows one-time post-flag refiled_to_entry_id link as the tenant database role', async () => {
    const entry = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdA,
        subject: 'R1193 test entry',
        summary: 'Summary',
        bodyText: 'Body text',
        senderDisplay: 'Caller',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: `rk-r1193-${randomUUID()}`,
      }),
    );
    const refiledTarget = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'phone',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdA,
        subject: 'R1193 target entry',
        summary: 'Summary',
        bodyText: 'Body text',
        senderDisplay: 'Caller',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: `rk-r1193-target-${randomUUID()}`,
      }),
    );

    const expectTriggerRefusal = async (sql: string, params: unknown[]) => {
      await expect(
        corrRepo.withTenantTransaction(ctxA, async (tx) => {
          await tx.query(sql, params);
        }),
      ).rejects.toThrow(/SQLSTATE 42501|TENANCY_DATABASE_PERMISSION_DENIED|CORRESPONDENCE_IMMUTABLE|CORRESPONDENCE_DELETE_FORBIDDEN/);
    };

    // Short / whitespace reason refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries
          SET is_misfiled = TRUE, misfiled_reason = '  no  ', misfiled_by_id = 'P-000001', misfiled_at = NOW()
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Missing actor refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries
          SET is_misfiled = TRUE, misfiled_reason = 'Wrong matter file', misfiled_by_id = NULL, misfiled_at = NOW()
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Missing timestamp refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries
          SET is_misfiled = TRUE, misfiled_reason = 'Wrong matter file', misfiled_by_id = 'P-000001', misfiled_at = NULL
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Self-refile during 4a refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries
          SET is_misfiled = TRUE, misfiled_reason = 'Wrong matter file', misfiled_by_id = 'P-000001', misfiled_at = NOW(), refiled_to_entry_id = $2
        WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Changing request_key refused (R1196)
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries SET request_key = 'rk-tampered' WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Delete refused as tenant role
    await expectTriggerRefusal(
      `DELETE FROM public.correspondence_entries WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );

    // Valid flag without refiled_to_entry_id succeeds
    const flagged = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.markEntryMisfiledInTx(ctxA, tx, {
        entryId: entry.entry.id,
        reason: 'Wrong matter file',
        actorPersonId: 'P-000001',
      }),
    );
    expect(flagged.isMisfiled).toBe(true);
    expect(flagged.refiledToEntryId).toBeNull();

    // Changing misfiled_reason on its own refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries SET misfiled_reason = 'Another reason' WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Clearing is_misfiled refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries SET is_misfiled = FALSE WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
    // Self-refile during 4b refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries SET refiled_to_entry_id = $2 WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );

    // One-time post-flag refiled_to_entry_id link (4b) succeeds
    const linked = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.linkRefiledEntryInTx(ctxA, tx, {
        sourceEntryId: entry.entry.id,
        targetEntryId: refiledTarget.entry.id,
        actorPersonId: 'P-000001',
      }),
    );
    expect(linked.refiledToEntryId).toBe(refiledTarget.entry.id);

    // Second change to refiled_to_entry_id refused
    await expectTriggerRefusal(
      `UPDATE public.correspondence_entries SET refiled_to_entry_id = 'COR-999999' WHERE tenant_id = $1 AND id = $2`,
      [tenantA, entry.entry.id],
    );
  });

  it('3. R1185 & R1194: enforces exact anonymisation rules on 0037 including mandatory Anonymised misfiled_reason on flagged entries', async () => {
    const flaggedEnq = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: enquiryIdA,
        subject: 'Flagged sensitive enquiry',
        summary: 'Private summary',
        bodyText: 'Private body',
        senderDisplay: 'Prospect Name',
        recipients: ['prospect@example.test'],
        linkedPersonIds: ['P-000001'],
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: 'local-fs',
            storageKey: `tenants/${tenantA}/correspondence/test-${randomUUID()}.txt`,
            fileName: 'private-note.txt',
            mimeType: 'text/plain',
            sizeBytes: 12,
            sha256: 'a'.repeat(64),
            scanStatus: 'clean',
          },
        ],
      }),
    );
    const unflaggedEnq = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: enquiryIdA,
        subject: 'Unflagged enquiry',
        summary: 'Summary',
        bodyText: 'Body',
        senderDisplay: 'Prospect',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
      }),
    );
    const matterEntry = await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'email',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdA,
        subject: 'Matter entry stays permanent',
        summary: 'Summary',
        bodyText: 'Body',
        senderDisplay: 'Client',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
      }),
    );

    await corrRepo.withTenantTransaction(ctxA, async (tx) =>
      corrRepo.markEntryMisfiledInTx(ctxA, tx, {
        entryId: flaggedEnq.entry.id,
        reason: 'Mentions Acme Secret Client',
        actorPersonId: 'P-000001',
      }),
    );

    // R1185: matter-linked anonymisation refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `UPDATE public.correspondence_entries
              SET subject = $3, summary = '', body_text = '', sender_display = $4,
                  recipients_json = '[]'::jsonb, linked_person_ids_json = '[]'::jsonb,
                  linked_organisation_ids_json = '[]'::jsonb, anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, matterEntry.entry.id, CORRESPONDENCE_ANONYMISED_SUBJECT, CORRESPONDENCE_ANONYMISED_SENDER],
        );
      }),
    ).rejects.toThrow(/SQLSTATE 42501|CORRESPONDENCE_IMMUTABLE/);

    // R1185: attachment anonymisation BEFORE parent refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `UPDATE public.correspondence_attachments
              SET file_name = $3, anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, flaggedEnq.entry.attachments[0]!.id, CORRESPONDENCE_ANONYMISED_FILE_NAME],
        );
      }),
    ).rejects.toThrow(/SQLSTATE 42501|CORRESPONDENCE_ATTACHMENT_IMMUTABLE/);

    // R1194: anonymising flagged entry WITHOUT setting misfiled_reason = 'Anonymised' refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `UPDATE public.correspondence_entries
              SET subject = $3, summary = '', body_text = '', sender_display = $4,
                  recipients_json = '[]'::jsonb, linked_person_ids_json = '[]'::jsonb,
                  linked_organisation_ids_json = '[]'::jsonb, anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, flaggedEnq.entry.id, CORRESPONDENCE_ANONYMISED_SUBJECT, CORRESPONDENCE_ANONYMISED_SENDER],
        );
      }),
    ).rejects.toThrow(/SQLSTATE 42501|CORRESPONDENCE_IMMUTABLE/);

    // R1194: anonymising unflagged entry WITH misfiled_reason = 'Anonymised' refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `UPDATE public.correspondence_entries
              SET subject = $3, summary = '', body_text = '', sender_display = $4,
                  recipients_json = '[]'::jsonb, linked_person_ids_json = '[]'::jsonb,
                  linked_organisation_ids_json = '[]'::jsonb, misfiled_reason = 'Anonymised',
                  anonymised_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, unflaggedEnq.entry.id, CORRESPONDENCE_ANONYMISED_SUBJECT, CORRESPONDENCE_ANONYMISED_SENDER],
        );
      }),
    ).rejects.toThrow(/SQLSTATE 42501|CORRESPONDENCE_IMMUTABLE/);

    // Repository anonymisation scrubs both (setting misfiled_reason = 'Anonymised' on flagged only)
    const anonRes = await corrRepo.anonymiseEnquiryCorrespondenceForEnquiry(ctxA, {
      enquiryId: enquiryIdA,
    });
    expect(anonRes.scrubbedEntryCount).toBeGreaterThanOrEqual(2);

    const checkFlagged = await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
      corrRepo.getEntryByIdInTx(ctxA, tx, flaggedEnq.entry.id),
    );
    expect(checkFlagged?.subject).toBe(CORRESPONDENCE_ANONYMISED_SUBJECT);
    expect(checkFlagged?.misfiledReason).toBe(CORRESPONDENCE_ANONYMISED_MISFILED_REASON);
    expect(checkFlagged?.anonymisedAt).toBeTruthy();

    const checkUnflagged = await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
      corrRepo.getEntryByIdInTx(ctxA, tx, unflaggedEnq.entry.id),
    );
    expect(checkUnflagged?.misfiledReason).toBeNull();
    expect(checkUnflagged?.anonymisedAt).toBeTruthy();

    // R1193: flagging an anonymised entry refused
    await expect(
      corrRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `UPDATE public.correspondence_entries
              SET is_misfiled = TRUE, misfiled_reason = 'Late flag', misfiled_by_id = 'P-000001', misfiled_at = NOW()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, unflaggedEnq.entry.id],
        );
      }),
    ).rejects.toThrow(/SQLSTATE 42501|CORRESPONDENCE_IMMUTABLE/);
  });

  it('4. R1195 & previous-version compatibility: auto email >20,000 chars and 1.2 MiB inserts cleanly and queues in email_outbox', async () => {
    const longBody = 'word '.repeat(260_000); // ~1.3 MiB > PostgreSQL tsvector 1 MiB limit
    const outbox = await outboxRepo.enqueueEmail(ctxA, {
      templateKey: 'enquiry.email',
      recipients: { to: ['recipient@example.test'] },
      subject: 'Very long auto email',
      htmlBody: '<p>Long</p>',
      textBody: longBody,
      createdByPersonId: 'P-000001',
      correlationId: ctxA.correlationId,
      enquiryId: enquiryIdA,
    });
    const inserted = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertAutoOutboxEntryInTx(ctxA, tx, {
        outboxId: outbox.record.id,
        outboxTemplateKey: 'enquiry.email',
        category: 'enquiry',
        enquiryId: enquiryIdA,
        subject: 'Very long auto email',
        bodyText: longBody,
        senderDisplay: 'Test Firm LLP',
        recipients: ['recipient@example.test'],
        loggedById: 'P-000001',
      }),
    );
    expect(inserted.created).toBe(true);
    expect(inserted.entry.bodyText.length).toBeGreaterThan(1_200_000);
    expect(inserted.entry.deliveryStatus).toBe('queued');

    // Outbox trigger sync still works under 0037
    const claim = (await outboxRepo.claimDueOutboxBatch(ctxA, { limit: 50 })).find(
      (r) => r.id === outbox.record.id,
    )!;
    expect(claim).toBeTruthy();
    await outboxRepo.markOutboxSent(ctxA, {
      id: claim.id,
      claimToken: claim.claimToken!,
      providerMessageId: 'long-ok',
    });
    const refreshed = await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
      corrRepo.getEntryByIdInTx(ctxA, tx, inserted.entry.id),
    );
    expect(refreshed?.deliveryStatus).toBe('sent');
  });

  it('5. R1196: request_key deduplicates same-actor retries, blocks other actors plainly, isolates tenants, and blocks forged claims', async () => {
    const sharedKey = `rk-shared-${randomUUID()}`;
    const first = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdA,
        subject: 'First idempotent entry',
        bodyText: 'Original text',
        senderDisplay: 'Sender A',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: sharedKey,
      }),
    );
    expect(first.created).toBe(true);

    // Same actor retry returns original entry
    const replay = await corrRepo.withTenantTransaction(ctxA, (tx) =>
      corrRepo.insertManualEntryInTx(ctxA, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdA,
        subject: 'Retry different subject',
        bodyText: 'Retry text',
        senderDisplay: 'Sender A',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: sharedKey,
      }),
    );
    expect(replay.created).toBe(false);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(replay.entry.subject).toBe('First idempotent entry');

    // Different actor using same key gets plain error revealing nothing
    let otherActorErr: (Error & { code?: string }) | null = null;
    try {
      await corrRepo.withTenantTransaction(ctxA, (tx) =>
        corrRepo.insertManualEntryInTx(ctxA, tx, {
          channel: 'letter',
          direction: 'inbound',
          category: 'general',
          matterId: matterIdA,
          subject: 'Other actor',
          bodyText: 'Other',
          senderDisplay: 'Sender B',
          occurredAt: new Date(Date.now() - 60_000).toISOString(),
          loggedById: 'P-000002',
          requestKey: sharedKey,
        }),
      );
    } catch (e) {
      otherActorErr = e as Error & { code?: string };
    }
    expect(otherActorErr?.code).toBe(CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE);
    expect(otherActorErr?.message).not.toContain(first.entry.id);
    expect(otherActorErr?.message).not.toContain('First idempotent entry');

    // Same request_key in tenant B succeeds independently
    const tenantBEntry = await corrRepo.withTenantTransaction(ctxB, (tx) =>
      corrRepo.insertManualEntryInTx(ctxB, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdB,
        subject: 'Bravo entry with same key',
        bodyText: 'Bravo text',
        senderDisplay: 'Sender Bravo',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: sharedKey,
      }),
    );
    expect(tenantBEntry.created).toBe(true);
    expect(tenantBEntry.entry.tenantId).toBe(tenantB);

    // Forged tenant claim using existing pattern { ...ctxA, tenantId: ctxB.tenantId }
    const forgedCtx: TenantContext = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      corrRepo.withTenantReadTransaction(forgedCtx, (tx) =>
        corrRepo.getEntryByIdInTx(forgedCtx, tx, tenantBEntry.entry.id),
      ),
    ).rejects.toThrow();

    // Reading tenant B's entry ID from tenant A never returns tenant B's data.
    // Either null (no ID collision) or strictly Alpha's own row with Alpha's tenantId/subject.
    const crossRead = await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
      corrRepo.getEntryByIdInTx(ctxA, tx, tenantBEntry.entry.id),
    );
    expect(crossRead === null || crossRead.tenantId === tenantA).toBe(true);
    expect(crossRead?.subject).not.toBe('Bravo entry with same key');
    const crossUniqueKey = `rk-bravo-only-${randomUUID()}`;
    await corrRepo.withTenantTransaction(ctxB, (tx) =>
      corrRepo.insertManualEntryInTx(ctxB, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterIdB,
        subject: 'Bravo-only entry',
        bodyText: 'Bravo only',
        senderDisplay: 'Sender Bravo',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: crossUniqueKey,
      }),
    );
    expect(
      await corrRepo.withTenantReadTransaction(ctxA, (tx) =>
        corrRepo.getEntryByRequestKeyInTx(ctxA, tx, crossUniqueKey),
      ),
    ).toBeNull();
  });

  it('6. 0037 rolls back and reapplies cleanly WITH entries present, and preserves enquiry conversion backfill compatibility', async () => {
    const runner = new TenantMigrationRunner();
    const convEnqEntry = await corrRepo.withTenantTransaction(ctxB, (tx) =>
      corrRepo.insertManualEntryInTx(ctxB, tx, {
        channel: 'phone',
        direction: 'outbound',
        category: 'enquiry',
        enquiryId: enquiryIdB,
        subject: 'Pre-conversion enquiry note',
        bodyText: 'Body',
        senderDisplay: 'Firm',
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        loggedById: 'P-000001',
        requestKey: `rk-downup-${randomUUID()}`,
      }),
    );

    // 0038 then 0037 down -> up WITH rows present
    expect(await runner.rollbackVersion(ctxB, '0038')).toBe(true);
    expect(await runner.rollbackVersion(ctxB, '0037')).toBe(true);

    // Verify column and indexes are gone after down
    const directB = await createDirectMigrationClient({ ctx: ctxB });
    try {
      const colRes = await directB.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'correspondence_entries'
            AND column_name = 'request_key'`,
      );
      expect(colRes.rowCount).toBe(0);
    } finally {
      await directB.end();
    }

    // Reapply 0037 & 0038
    expect(
      (await runner.applyUp(ctxB, CORE_TENANT_MIGRATIONS)).map((m) => m.version),
    ).toEqual(['0037', '0038']);

    // Previous-version-style conversion matter_id backfill still works under 0037
    const backfilled = await corrRepo.withTenantTransaction(ctxB, (tx) =>
      corrRepo.backfillMatterIdForEnquiryInTx(ctxB, tx, enquiryIdB, matterIdB),
    );
    expect(backfilled).toBeGreaterThanOrEqual(1);

    const after = await corrRepo.withTenantReadTransaction(ctxB, (tx) =>
      corrRepo.getEntryByIdInTx(ctxB, tx, convEnqEntry.entry.id),
    );
    expect(after?.matterId).toBe(matterIdB);
  });
});
