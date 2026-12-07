/**
 * S0-15 — firm audit log and key dates on PostgreSQL (`docs/roadmap/slices/s0-15-key-dates-and-audit-log.md`, Tests).
 *
 * Covers:
 * - Append-only `audit_entries` (R413): the tenant role has SELECT, INSERT only.
 * - Scoped audit queries (R413) and `getAppSnapshot().audit === []`.
 * - Same-transaction atomicity for key-date and Document Generation writes (Owner Decision 4, R405).
 * - Concurrent interleaving with per-record delta compensation (R406).
 * - Nested re-entrancy of `withJsonStoreWriteLock` without deadlock (R418).
 * - Idempotent `key-dates` / `audit` import with AU- sequence continuation.
 * - Two-tenant isolation of `TenantAuditRepository` (positive control, forged claim, tampered IDs, SET LOCAL ROLE).
 *
 * All fixtures are invented (the invented demo tenant seed data and synthetic `firm-alpha` / `firm-beta` tenants).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import AdminCatchAllPage from '../../src/app/(app)/admin/[[...slug]]/page';
import {
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantInformationBarrierRepository,
  TenantPostgresPoolManager,
  type FirmAuditEntryInput,
  type TenantContext,
} from '../src/index';
import { createInformationBarrierRecord } from '../../src/server/informationBarrierServices';
import {
  executeMerge,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDatesConfig,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
  logEmployeeRestrictedAccess,
  resetAllDemoData,
  saveClientRateOverrideRecord,
  saveKeyDatesConfigRecord,
  saveMatterRecord,
  savePersonRecord,
  switchUserInDemoMode,
  takeTaskRecord,
  updatePersonPermissionOverrides,
  updateTenantRbacConfig,
} from '../../src/server/services';
import { getAppSnapshot } from '../../src/server/__tests__/testAppSnapshot';
import {
  flushStagedAuditEntries,
  getAuditRepository,
  runWithAuditStagingScope,
  stageAuditEntry,
} from '../../src/platform/tenantRuntime';
import { uploadTemplateDraftService } from '../../src/server/documentGenerationServices';
import { buildValidDocxArchive } from '@platform/core';
import { getDocumentRepository } from '../../src/server/documentGenerationServices';
import { importFirmStoreModulesToPostgres } from '../../src/server/storePostgresImport';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import { createSeedStore } from '../../src/seed/seedStoreBuilder';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import { canUserTakeTask } from '../../src/server/rbacRuntime';
import { runWithActiveActorSession } from '../../src/domain/rbac';
import { resolveEmployeeRoles } from '../../src/domain/homeConfig';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import {
  createSignedEntraSessionCookie,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '../../src/server/entraAuth';
import {
  auditEntriesWrittenSince,
  getKeyDateRepository,
  setAuditAdapterFailureHookForTesting,
  testTenantCtx,
} from '../../src/server/testSupport/auditTestSupport';

function runAsTestEmployee<T>(personId: string, fn: () => T): T {
  const store = loadCommittedSeedStore();
  const tenantId = getActiveTenantConfiguration().tenantId;
  const emp =
    store.people.find((p) => p.id === personId) ??
    createSeedStore(new Date(), { includeSyntheticEntraOids: true }).people.find((p) => p.id === personId)!;
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  const roles = resolveEmployeeRoles(emp, store.teams);
  const verified = verifySignedEntraSessionCookie(
    createSignedEntraSessionCookie({
      personId: emp.id,
      oid:
        emp.entraObjectId ??
        `00000000-0000-4000-8000-${emp.id.replace(/\D/g, '').padStart(12, '0')}`,
      tid: '00000000-0000-4000-8000-000000000099',
      tenantId,
      sub: emp.id,
      email: emp.emails?.[0]?.address ?? `${emp.id.toLowerCase()}@notalawfirm.example`,
      displayName: `${emp.firstName ?? ''} ${emp.surname ?? ''}`.trim() || emp.id,
      entraRoles: roles,
      mappedRoles: roles,
      entraGroups: [],
      mfaVerified: true,
      amr: ['pwd', 'mfa'],
      authenticatedAt: nowIso,
      expiresAt,
    }),
  )!;
  return runWithActiveActorSession(
    {
      personId: emp.id,
      tenantId,
      tokenRoles: roles,
      expiresAtMs: Date.parse(expiresAt),
      verifiedSession: verified,
    },
    fn,
  );
}

function makeTenantCtx(tenantId: string, actorId = 'user-1'): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      tenantId,
      name: `Actor ${actorId}`,
      email: `${actorId}@${tenantId}.example.invalid`,
      roles: ['admin'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-audit-${tenantId}-${actorId}`,
  });
}

function auditInput(recordId: string, field: string, recordType = 'matter') {
  return {
    recordType,
    recordId,
    action: 'update',
    field,
    oldValue: null,
    newValue: 'invented value',
    byId: 'user-1',
    at: new Date().toISOString(),
  } as const;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`DEADLOCK_TIMEOUT: ${label} exceeded ${ms}ms`)), ms),
    ),
  ]);
}

describe('S0-15: firm audit log on PostgreSQL (R405, R406, R413, R418)', () => {
  afterEach(() => {
    setAuditAdapterFailureHookForTesting(null);
  });

  it('R413: audit_entries is append-only — UPDATE and DELETE as role_tenant_* fail with SQLSTATE 42501', async () => {
    const repo = new TenantAuditRepository();
    const ctx = makeTenantCtx('firm-alpha');
    const appended = await repo.appendAuditEntry(ctx, auditInput('M-ALPHA-IMMUTABLE', 'Immutable row'));

    // Positive control: SELECT and INSERT are permitted for the tenant role
    const readBack = await repo.listAuditEntriesForRecord(ctx, 'matter', 'M-ALPHA-IMMUTABLE');
    expect(readBack.map((r) => r.id)).toContain(appended.id);

    await expect(
      repo.withTenantTransaction(ctx, (tx) =>
        tx.query("UPDATE public.audit_entries SET field = 'tampered' WHERE tenant_id = $1 AND id = $2", [
          ctx.tenantId,
          appended.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      repo.withTenantTransaction(ctx, (tx) =>
        tx.query('DELETE FROM public.audit_entries WHERE tenant_id = $1 AND id = $2', [
          ctx.tenantId,
          appended.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const afterAttempts = await repo.listAuditEntriesForRecord(ctx, 'matter', 'M-ALPHA-IMMUTABLE');
    const row = afterAttempts.find((r) => r.id === appended.id);
    expect(row?.field).toBe('Immutable row');
  });

  it('R413: listAuditEntriesForRecord returns only the matching (record_type, record_id) rows bounded by limit', async () => {
    const repo = new TenantAuditRepository();
    const ctx = makeTenantCtx('firm-alpha');
    const suffix = Date.now().toString(36);
    const target = `M-SCOPED-${suffix}`;
    const other = `M-OTHER-${suffix}`;
    await repo.appendAuditEntries(ctx, [
      auditInput(target, 'First'),
      auditInput(target, 'Second'),
      auditInput(target, 'Third'),
      auditInput(other, 'Unrelated'),
      auditInput(target, 'Wrong type', 'task'),
    ]);

    const all = await repo.listAuditEntriesForRecord(ctx, 'matter', target);
    expect(all).toHaveLength(3);
    expect(all.every((r) => r.recordType === 'matter' && r.recordId === target)).toBe(true);

    const bounded = await repo.listAuditEntriesForRecord(ctx, 'matter', target, { limit: 2 });
    expect(bounded).toHaveLength(2);
    expect(bounded.every((r) => r.recordId === target)).toBe(true);
  });

  it('R451: listFirmAuditEntriesPage orders by seq DESC alone so entries with earlier client-supplied at timestamps are never skipped across pages', async () => {
    const repo = new TenantAuditRepository();
    const ctx = makeTenantCtx('firm-alpha');
    const suffix = Date.now().toString(36);

    const [entry1] = await repo.appendAuditEntries(ctx, [
      {
        ...auditInput(`M-R451-1-${suffix}`, 'Later timestamp, earlier seq'),
        at: '2026-04-12T10:05:00.000Z',
      },
    ]);
    const [entry2] = await repo.appendAuditEntries(ctx, [
      {
        ...auditInput(`M-R451-2-${suffix}`, 'Earlier timestamp, later seq'),
        at: '2026-04-12T10:00:00.000Z',
      },
    ]);
    expect(entry1!.seq).toBeDefined();
    expect(entry2!.seq).toBeDefined();
    expect(entry2!.seq!).toBeGreaterThan(entry1!.seq!);

    const page1 = await repo.listFirmAuditEntriesPage(ctx, { limit: 1 });
    expect(page1.entries).toHaveLength(1);
    expect(page1.entries[0]!.id).toBe(entry2!.id);
    expect(page1.entries[0]!.seq).toBe(entry2!.seq);
    expect(page1.nextBeforeSeq).toBe(entry2!.seq);

    const page2 = await repo.listFirmAuditEntriesPage(ctx, {
      limit: 1,
      beforeSeq: page1.nextBeforeSeq!,
    });
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]!.id).toBe(entry1!.id);
    expect(page2.entries[0]!.seq).toBe(entry1!.seq);
  });

  it('R455: runtime appendAuditEntry rejects duplicate audit IDs with TENANCY_AUDIT_WRITE_ERROR while importAuditEntries remains idempotent', async () => {
    const repo = new TenantAuditRepository();
    const ctx = makeTenantCtx('firm-alpha');
    const explicitId = await repo.allocateNextAuditId(ctx);
    const recordId = `M-R455-${Date.now().toString(36)}`;

    const first = await repo.appendAuditEntry(ctx, {
      id: explicitId,
      recordType: 'matter',
      recordId,
      action: 'create',
      field: 'Original field',
      oldValue: null,
      newValue: 'Invented original value',
      byId: 'P-000001',
      at: '2026-04-12T10:00:00.000Z',
    });
    expect(first.id).toBe(explicitId);

    let duplicateErr: (Error & { code?: string }) | null = null;
    try {
      await repo.appendAuditEntry(ctx, {
        id: explicitId,
        recordType: 'matter',
        recordId,
        action: 'delete',
        field: 'Tampered field',
        oldValue: 'Invented original value',
        newValue: 'Invented forged replacement',
        byId: 'P-000001',
        at: '2026-04-12T10:01:00.000Z',
      });
    } catch (err) {
      duplicateErr = err as Error & { code?: string };
    }
    expect(duplicateErr).not.toBeNull();
    expect(duplicateErr?.code).toBe('TENANCY_AUDIT_WRITE_ERROR');
    expect(duplicateErr?.message).toContain('Duplicate or invalid firm audit entry');
    expect(duplicateErr?.message).not.toContain(explicitId);
    expect(duplicateErr?.message).not.toContain('Invented forged replacement');

    const freshRepo = new TenantAuditRepository();
    const rows = await freshRepo.listAuditEntriesForRecord(ctx, 'matter', recordId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(explicitId);
    expect(rows[0]!.action).toBe('create');
    expect(rows[0]!.newValue).toBe('Invented original value');
  });

  it('R460: tenant role has UPDATE privilege on tenant_audit_id_seq only and cannot call setval on other sequences', async () => {
    const repo = new TenantAuditRepository();
    const ctx = makeTenantCtx('firm-alpha');

    const privs = await repo.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{
        audit_update: boolean;
        kd_update: boolean;
        kd_usage: boolean;
      }>(
        `SELECT
           has_sequence_privilege(current_user, 'public.tenant_audit_id_seq', 'UPDATE') AS audit_update,
           has_sequence_privilege(current_user, 'public.tenant_key_date_id_seq', 'UPDATE') AS kd_update,
           has_sequence_privilege(current_user, 'public.tenant_key_date_id_seq', 'USAGE') AS kd_usage`,
      );
      return res.rows[0]!;
    });
    expect(privs.audit_update).toBe(true);
    expect(privs.kd_update).toBe(false);
    expect(privs.kd_usage).toBe(true);

    await expect(
      repo.withTenantTransaction(ctx, (tx) =>
        tx.query("SELECT setval('public.tenant_key_date_id_seq', 1, false)"),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('R413: scoped service queries redact staff-matter and HR rows for unauthorised viewers, and getAppSnapshot returns audit = []', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const staffMatter = store.matters.find((m) => m.id === 'M-000014')!;
      staffMatter.isStaffMatter = true;
      staffMatter.responsiblePartnerId = 'P-000004';
      staffMatter.supervisingPartnerId = 'P-000004';
      staffMatter.leadFeeEarnerId = 'P-000004';
      staffMatter.teamMemberIds = ['P-000004'];
      staffMatter.restrictedAccessUserIds = ['P-000004'];
      await getMatterRepository().putMatter(
        testTenantCtx('P-000004'),
        staffMatter,
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-000004'],
        },
      );

      await getAuditRepository().appendAuditEntry(testTenantCtx('P-000004'), {
        recordType: 'matter',
        recordId: 'M-000014',
        action: 'update',
        field: 'Staff matter note',
        oldValue: null,
        newValue: 'Invented staff matter change',
        byId: 'P-000004',
        at: new Date().toISOString(),
      });

      // Authorised viewer (restricted access list) sees the row; fee earner outside the list gets []
      const allowed = await runAsTestEmployee('P-000004', () =>
        listAuditEntriesForRecord('matter', 'M-000014', 'P-000004', { limit: 200 }),
      );
      expect(allowed.some((a) => a.field === 'Staff matter note')).toBe(true);
      const denied = await runAsTestEmployee('P-000002', () =>
        listAuditEntriesForRecord('matter', 'M-000014', 'P-000002', { limit: 200 }),
      );
      expect(denied).toEqual([]);
      const deniedFirmPage = await runAsTestEmployee('P-000002', () =>
        listFirmAuditEntriesPage('P-000002', { limit: 2000 }),
      );
      expect(deniedFirmPage.code).toBe('FORBIDDEN');
      expect(deniedFirmPage.entries).toEqual([]);

      // HR sensitive access audit: visible to the HR-permitted admin, redacted for a fee earner
      const hrLog = await runAsTestEmployee('P-000004', () =>
        logEmployeeRestrictedAccess('P-000003', 'sensitive', 'P-000004', 'Viewed sensitive tab'),
      );
      expect(hrLog.error).toBeUndefined();
      const hrAllowed = await runAsTestEmployee('P-000004', () =>
        listAuditEntriesForRecord('employee_sensitive', 'P-000003', 'P-000004', { limit: 200 }),
      );
      expect(hrAllowed.some((a) => a.action === 'view-sensitive')).toBe(true);
      const hrDenied = await runAsTestEmployee('P-000002', () =>
        listAuditEntriesForRecord('employee_sensitive', 'P-000003', 'P-000002', { limit: 200 }),
      );
      expect(hrDenied).toEqual([]);

      // getAppSnapshot no longer loads the firm-wide audit table
      const snap = await runAsTestEmployee('P-000004', () => getAppSnapshot('P-000004'));
      expect(snap.audit).toEqual([]);
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('Owner Decision 4: a forced failure during a key-date config write commits neither the config nor audit_entries', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const kdRepo = getKeyDateRepository();
    const originalOverride = await kdRepo.getKeyDatesTenantConfig(testTenantCtx('P-000004'));
    try {
      const current = structuredClone(
        await runAsTestEmployee('P-000004', () => getKeyDatesConfig(loadCommittedSeedStore())),
      );
      expect((current.limitationRuleSets ?? []).length).toBeGreaterThan(0);
      const next = structuredClone(current);
      const firstRuleSet = next.limitationRuleSets![0]!;
      next.limitationRuleSets![0] = { ...firstRuleSet, version: firstRuleSet.version + 1 };

      const startedAt = Date.now();
      let keyDateHookFired = false;
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === 'FIRM-KEY-DATES-CONFIG')) {
          keyDateHookFired = true;
          throw new Error('SIMULATED_AUDIT_FAILURE_KEY_DATES');
        }
      });
      // The service either rethrows or returns a structured failure; either way nothing may commit
      const outcome = await runAsTestEmployee('P-000004', () =>
        saveKeyDatesConfigRecord(next, 'Forced failure test', 'P-000004', {
          mfaVerified: true,
        }),
      ).catch((err: unknown) => ({ ok: false as const, error: String(err) }));
      expect(outcome.ok).toBe(false);
      // The failure was the forced audit failure inside the transaction, not an earlier validation error
      expect(keyDateHookFired).toBe(true);
      setAuditAdapterFailureHookForTesting(null);

      const overrideAfter = await kdRepo.getKeyDatesTenantConfig(testTenantCtx('P-000004'));
      expect(overrideAfter).toEqual(originalOverride);
      const writtenAudit = await auditEntriesWrittenSince(startedAt);
      expect(writtenAudit.some((a) => a.recordId === 'FIRM-KEY-DATES-CONFIG')).toBe(false);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      if (originalOverride) {
        await kdRepo.putKeyDatesTenantConfig(testTenantCtx('P-000004'), originalOverride, 'P-000004');
      }
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('Owner Decision 4 / R405: a forced failure during a Document Generation template write commits neither the template nor audit_entries', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const docRepo = getDocumentRepository();
    const ctx = testTenantCtx('P-000004');
    const code = 'TPL-S015-ATOMIC';
    expect(await docRepo.getTemplateByCode(ctx, code)).toBeNull();
    const docxBase64 = Buffer.from(
      buildValidDocxArchive({ paragraphs: [{ text: 'Dear {{client.name}}, ref {{matter.reference}}.' }] }),
    ).toString('base64');
    const startedAt = Date.now();
    let hookFired = false;
    try {
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => String(e.field ?? '').startsWith('Document Template Draft Uploaded'))) {
          hookFired = true;
          throw new Error('SIMULATED_AUDIT_FAILURE_DOCGEN');
        }
      });
      await expect(
        runAsTestEmployee('P-000004', () =>
          uploadTemplateDraftService(
            {
              code,
              name: 'Atomicity Test Template',
              description: 'Invented template for S0-15 atomicity test',
              category: 'General',
              outputDocumentType: 'Letter',
              filenamePattern: '{matter.reference}-atomic',
              availabilityRules: { sourceContexts: ['matter'] },
              fileName: 'atomic.docx',
              docxBase64,
            },
            'P-000004',
          ),
        ),
      ).rejects.toThrow();
      setAuditAdapterFailureHookForTesting(null);
      expect(hookFired).toBe(true);

      expect(await docRepo.getTemplateByCode(ctx, code)).toBeNull();
      const writtenAudit = await auditEntriesWrittenSince(startedAt);
      expect(
        writtenAudit.some((a) => String(a.field ?? '').startsWith('Document Template Draft Uploaded')),
      ).toBe(false);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R406: concurrent opA (audit append fails) and opB (succeeds) — opB JSON and audit survive, only opA delta is reverted', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const startedAt = Date.now();
      const beforeA = structuredClone(
        (await getPartyRepository().getPersonById<import('@/domain/types').Person>(
          testTenantCtx('P-000004'),
          'P-000002',
        ))!,
      );
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === 'P-000002')) {
          throw new Error('SIMULATED_AUDIT_FAILURE_OP_A');
        }
      });

      const [opA, opB] = await Promise.allSettled([
        runAsTestEmployee('P-000004', () =>
          updatePersonPermissionOverrides(
            'P-000002',
            { grant: ['risk:view'], revoke: [], reason: 'Operation A (forced to fail)' },
            'P-000004',
            { mfaVerified: true },
          ),
        ),
        runAsTestEmployee('P-000004', () =>
          updatePersonPermissionOverrides(
            'P-000005',
            { grant: ['risk:view'], revoke: [], reason: 'Operation B (succeeds)' },
            'P-000004',
            { mfaVerified: true },
          ),
        ),
      ]);
      setAuditAdapterFailureHookForTesting(null);

      expect(opA.status).toBe('rejected');
      expect(opB.status).toBe('fulfilled');
      if (opB.status === 'fulfilled') expect(opB.value.ok).toBe(true);

      // Re-read from PostgreSQL party repository
      const reloadedPeople = await getPartyRepository().listAllPeople<import('@/domain/types').Person>(
        testTenantCtx('P-000004'),
      );
      const afterA = reloadedPeople.find((p) => p.id === 'P-000002')!;
      const afterB = reloadedPeople.find((p) => p.id === 'P-000005')!;
      expect(afterA.permissionOverrides ?? null).toEqual(beforeA.permissionOverrides ?? null);
      expect(afterA.updatedAt).toBe(beforeA.updatedAt);
      expect(afterB.permissionOverrides?.grant).toContain('risk:view');
      expect(afterB.permissionOverrides?.reason).toBe('Operation B (succeeds)');

      const written = await auditEntriesWrittenSince(startedAt);
      expect(written.some((a) => a.recordId === 'P-000005')).toBe(true);
      expect(written.some((a) => a.recordId === 'P-000002')).toBe(false);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R418: nested locked calls (takeTaskRecord -> saveTaskRecord, nested runUnmigratedJsonMutationWithAudit) complete under 2s and roll back cleanly on forced failure', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const ctx = testTenantCtx('P-000004');
      const [allTasks, allPeople] = await Promise.all([
        getTaskWorkflowRepository().listAllTasksUnfiltered(ctx),
        getPartyRepository().listAllPeople<import('@/domain/types').Person>(ctx),
      ]);
      let pick: { taskId: string; personId: string } | null = null;
      for (const task of allTasks) {
        if (task.assignedPersonId) continue;
        const taker = allPeople.find(
          (p) => p.isEmployee && canUserTakeTask(p.id, task, store.teams, allPeople, store.values),
        );
        if (taker) {
          pick = { taskId: task.id, personId: taker.id };
          break;
        }
      }
      expect(pick).not.toBeNull();
      const { taskId, personId } = pick!;

      // (a) Forced PostgreSQL audit failure: outer (take) and inner (save) deltas are both reverted
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === taskId)) {
          throw new Error('SIMULATED_AUDIT_FAILURE_NESTED');
        }
      });
      await expect(
        withTimeout(
          runAsTestEmployee(personId, () => takeTaskRecord(taskId, personId)),
          2000,
          'takeTaskRecord (forced failure)',
        ),
      ).rejects.toThrow(/SIMULATED_AUDIT_FAILURE_NESTED/);
      setAuditAdapterFailureHookForTesting(null);
      expect(
        (
          await getTaskWorkflowRepository().getTaskById(ctx, taskId, {
            includeRestricted: true,
          })
        )?.assignedPersonId ?? null,
      ).toBeNull();

      // (b) Same nested call succeeds without deadlock
      const taken = await withTimeout(
        runAsTestEmployee(personId, () => takeTaskRecord(taskId, personId)),
        2000,
        'takeTaskRecord',
      );
      expect(taken.error).toBeUndefined();
      expect(taken.task?.assignedPersonId).toBe(personId);

      // (c) Real saveMatterRecord (with sourceEnquiryId) -> finalizeEnquiryConversionToMatter -> raiseAutomaticTask
      //     nested chain (R418, R456): on a forced PostgreSQL audit failure, neither the matter nor the automatic
      //     task nor the enquiry status change survives in PostgreSQL, and no audit rows exist on a fresh connection.
      const openEnquiry = (
        await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx)
      ).find((e) => e.status !== 'Converted' && e.status !== 'No response')!;
      expect(openEnquiry).toBeDefined();
      const baseMatter = (
        await getMatterRepository().listAllMattersUnfiltered<import('@/domain/types').Matter>(
          testTenantCtx('P-000004'),
        )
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
          lastRunById: 'P-000004',
          lastRunByName: 'Catrin Williams',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: 'P-000004',
          submittedByName: 'Catrin Williams',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };
      const conversionTitle = `R456 Enquiry Conversion Matter ${Date.now().toString(36)}`;
      const preTasksCount = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)
      ).length;
      const preEnquiryStatus = openEnquiry.status;
      const freshAuditRepo = new TenantAuditRepository();
      const preEnquiryAuditIds = new Set(
        (
          await freshAuditRepo.listAuditEntriesForRecord(
            testTenantCtx('P-000004'),
            'enquiry',
            openEnquiry.id,
          )
        ).map((a) => a.id),
      );
      const startedAt = Date.now();

      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === openEnquiry.id || String(e.newValue ?? '').includes(conversionTitle))) {
          throw new Error('SIMULATED_AUDIT_FAILURE_ENQUIRY_CONVERSION');
        }
      });

      await expect(
        withTimeout(
          runAsTestEmployee('P-000004', () =>
            saveMatterRecord(
              {
                ...matterTemplate,
                matterNumber: 'DRAFT',
                openedAt: null,
                fieldValues: {},
                title: conversionTitle,
                sourceEnquiryId: openEnquiry.id,
                agreedFeeCapGbp: 5000,
                feeEstimateGbp: 5000,
              },
              { byId: 'P-000004', saveMode: 'submit_cleared' },
            ),
          ),
          2000,
          'saveMatterRecord -> finalizeEnquiryConversionToMatter -> raiseAutomaticTask (forced failure)',
        ),
      ).rejects.toThrow(/SIMULATED_AUDIT_FAILURE_ENQUIRY_CONVERSION/);
      setAuditAdapterFailureHookForTesting(null);

      const reloadedMatters = await getMatterRepository().listAllMattersUnfiltered(
        testTenantCtx('P-000004'),
      );
      const reloadedTasks =
        await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx);
      const reloadedEnq = await getIntakeQuoteRepository().getEnquiryById(
        ctx,
        openEnquiry.id,
        { includeRestricted: true },
      );
      expect(reloadedMatters.some((m) => m.title === conversionTitle)).toBe(false);
      expect(reloadedTasks.length).toBe(preTasksCount);
      expect(reloadedEnq?.status).toBe(preEnquiryStatus);

      const freshEnquiryAudit = await freshAuditRepo.listAuditEntriesForRecord(
        testTenantCtx('P-000004'),
        'enquiry',
        openEnquiry.id,
      );
      expect(freshEnquiryAudit.some((a) => !preEnquiryAuditIds.has(a.id))).toBe(false);
      const written = await auditEntriesWrittenSince(startedAt);
      expect(written.some((a) => String(a.newValue ?? '').includes(conversionTitle))).toBe(false);

      // Positive control (R464): identical saveMatterRecord (with sourceEnquiryId) with no forced failure
      // commits the matter, converts the enquiry, creates the automatic 'complete_matter_opening' task,
      // and commits matter, enquiry, and task audit rows readable on a fresh connection.
      await resetAllDemoData('P-000001', testDataResetContext());
      const cleanOpenEnquiry = (
        await getIntakeQuoteRepository().getEnquiryById(ctx, openEnquiry.id, {
          includeRestricted: true,
        })
      )!;
      expect(cleanOpenEnquiry).toBeDefined();
      const prePositiveTasksCount = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)
      ).length;
      const positiveTitle = `R464 Positive Conversion Matter ${Date.now().toString(36)}`;
      const positiveSaveRes = await withTimeout(
        runAsTestEmployee('P-000004', () =>
          saveMatterRecord(
            {
              ...matterTemplate,
              matterNumber: 'DRAFT',
              openedAt: null,
              fieldValues: {},
              title: positiveTitle,
              sourceEnquiryId: cleanOpenEnquiry.id,
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
            },
            { byId: 'P-000004', saveMode: 'submit_cleared' },
          ),
        ),
        2000,
        'saveMatterRecord -> finalizeEnquiryConversionToMatter -> raiseAutomaticTask (positive control)',
      );
      expect(positiveSaveRes.errors).toBeUndefined();
      expect(positiveSaveRes.matter).not.toBeNull();
      expect(positiveSaveRes.matter!.matterNumber).not.toBe('DRAFT');

      const afterPositiveTasks =
        await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx);
      const newAutoTasks = afterPositiveTasks.filter(
        (t) =>
          t.autoTrigger === 'complete_matter_opening' &&
          t.linkedRecords.some(
            (lr) => lr.recordType === 'matter' && lr.recordId === positiveSaveRes.matter!.id,
          ),
      );
      expect(newAutoTasks).toHaveLength(1);
      const newWorkTypeAutoTasks = afterPositiveTasks.filter(
        (t) =>
          t.autoTrigger === 'work_type_auto_task' &&
          t.linkedRecords.some(
            (lr) => lr.recordType === 'matter' && lr.recordId === positiveSaveRes.matter!.id,
          ),
      );
      expect(newWorkTypeAutoTasks.length).toBeGreaterThanOrEqual(1);
      expect(afterPositiveTasks.length).toBe(
        prePositiveTasksCount + 1 + newWorkTypeAutoTasks.length,
      );
      const createdAutoTask = newAutoTasks[0]!;
      expect(
        (
          await getIntakeQuoteRepository().getEnquiryById(
            ctx,
            cleanOpenEnquiry.id,
            { includeRestricted: true },
          )
        )?.status,
      ).toBe('Converted');

      const freshPoolMgr = new TenantPostgresPoolManager();
      try {
        const freshPositiveAuditRepo = new TenantAuditRepository({
          poolManager: freshPoolMgr,
        });
        const positiveCtx = testTenantCtx('P-000004');
        const matterAuditRows = await freshPositiveAuditRepo.listAuditEntriesForRecord(
          positiveCtx,
          'matter',
          positiveSaveRes.matter!.id,
        );
        const enquiryAuditRows = await freshPositiveAuditRepo.listAuditEntriesForRecord(
          positiveCtx,
          'enquiry',
          cleanOpenEnquiry.id,
        );
        const taskAuditRows = await freshPositiveAuditRepo.listAuditEntriesForRecord(
          positiveCtx,
          'task',
          createdAutoTask.id,
        );
        expect(
          matterAuditRows.some((a) => String(a.newValue ?? '').includes(positiveTitle)),
        ).toBe(true);
        expect(
          enquiryAuditRows.some(
            (a) =>
              a.action === 'convert' &&
              String(a.newValue ?? '').includes(positiveSaveRes.matter!.id),
          ),
        ).toBe(true);
        expect(taskAuditRows.some((a) => a.action === 'create')).toBe(true);
      } finally {
        await freshPoolMgr.closeAllPools();
      }
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R442: forced PostgreSQL audit failure during savePersonRecord (sensitive HR update) and updateTenantRbacConfig reverts employeeSensitiveRecords and rbacConfigOverride in PostgreSQL', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const targetEmployeeId = 'P-000002';
      const targetPerson = structuredClone(
        (await getPartyRepository().getPersonById<import('@/domain/types').Person>(
          testTenantCtx('P-000004'),
          targetEmployeeId,
        ))!,
      );
      const beforeSensitive = structuredClone(
        await getHrAndRbacRepository().getSensitiveRecord<
          import('../../src/domain/types').EmployeeSensitiveRecord
        >(testDataResetContext(), targetEmployeeId),
      );

      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.action === 'update-sensitive')) {
          throw new Error('SIMULATED_AUDIT_FAILURE_SENSITIVE_HR');
        }
      });

      await expect(
        runAsTestEmployee('P-000004', () =>
          savePersonRecord(
            {
              ...targetPerson,
              firstName: targetPerson.firstName,
              surname: targetPerson.surname,
              dateOfBirth: targetPerson.dateOfBirth || '1985-06-15',
              isEmployee: true,
            },
            {
              id: targetEmployeeId,
              byId: 'P-000004',
              mfaVerified: true,
              worksAtFirm: true,
              sensitiveSubmitted: {
                ...(beforeSensitive ?? {}),
                reasonableAdjustmentsNeeded: 'Invented R442 rollback adjustment',
              },
            },
          ),
        ),
      ).rejects.toThrow(/SIMULATED_AUDIT_FAILURE_SENSITIVE_HR/);
      setAuditAdapterFailureHookForTesting(null);

      expect(
        await getHrAndRbacRepository().getSensitiveRecord(
          testDataResetContext(),
          targetEmployeeId,
        ),
      ).toEqual(beforeSensitive);

      // Part 2: RBAC configuration override rollback
      const beforeRbacOverride = structuredClone(
        await getHrAndRbacRepository().getRbacConfigOverride(testDataResetContext()),
      );
      const snap = await runAsTestEmployee('P-000004', () => getAppSnapshot('P-000004'));
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === 'TENANT-RBAC-CONFIG')) {
          throw new Error('SIMULATED_AUDIT_FAILURE_RBAC_OVERRIDE');
        }
      });

      await expect(
        runAsTestEmployee('P-000004', () =>
          updateTenantRbacConfig(
            {
              identityMapping: {
                ...snap.rbacConfig.identityMapping,
                entraGroupToRoleKey: {
                  ...snap.rbacConfig.identityMapping.entraGroupToRoleKey,
                  '22222222-3333-4444-5555-666666666666': ['partner'],
                },
              },
            },
            'P-000004',
            { mfaVerified: true },
          ),
        ),
      ).rejects.toThrow(/SIMULATED_AUDIT_FAILURE_RBAC_OVERRIDE/);
      setAuditAdapterFailureHookForTesting(null);

      expect(
        await getHrAndRbacRepository().getRbacConfigOverride(testDataResetContext()),
      ).toEqual(beforeRbacOverride);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R444: stageAuditEntry outside an active staging scope throws TENANCY_AUDIT_WRITE_ERROR, and switchUserInDemoMode writes an audit_entries row readable on a fresh connection', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      let outsideErr: (Error & { code?: string }) | null = null;
      try {
        stageAuditEntry({
          recordType: 'person',
          recordId: 'P-000002',
          action: 'update',
          field: 'Unscoped test',
          oldValue: null,
          newValue: 'invented',
          byId: 'P-000004',
        });
      } catch (err) {
        outsideErr = err as Error & { code?: string };
      }
      expect(outsideErr).not.toBeNull();
      expect(outsideErr?.code).toBe('TENANCY_AUDIT_WRITE_ERROR');
      expect(outsideErr?.message).toContain('outside an active audit staging scope');

      // Part 2: switchUserInDemoMode persists an audit_entries row on a fresh connection
      const rawBaseCfg = getActiveTenantRawBaseConfig();
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        featureFlags: {
          ...(rawBaseCfg.featureFlags as Record<string, unknown>),
          enableDemoMode: true,
        },
      });
      const store = loadCommittedSeedStore();
      const adminPerson = store.people.find((p) => p.id === 'P-000001')!;
      const targetDemoPerson = store.people.find(
        (p) => p.isEmployee && p.demo && p.id !== 'P-000001' && !p.mergedIntoId,
      )!;
      expect(targetDemoPerson).toBeDefined();

      const nowMs = Date.now();
      setTestEntraSessionOverride({
        tenantId: 'not-a-law-firm',
        personId: adminPerson.id,
        oid: adminPerson.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-4333-8444-555555555555',
        sub: adminPerson.id,
        email: adminPerson.emails?.[0]?.address ?? 'dafydd@notalawfirm.example.invalid',
        displayName: 'Dafydd Llewellyn',
        entraRoles: resolveEmployeeRoles(adminPerson, store.teams),
        mappedRoles: resolveEmployeeRoles(adminPerson, store.teams),
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
      });

      const startedAt = Date.now();
      const switched = await runAsTestEmployee(adminPerson.id, () =>
        switchUserInDemoMode(targetDemoPerson.id),
      );
      expect(switched.ok).toBe(true);
      expect(switched.personId).toBe(targetDemoPerson.id);

      const freshRepo = new TenantAuditRepository();
      const rows = await freshRepo.listAuditEntriesForRecord(
        testTenantCtx(adminPerson.id),
        'person',
        targetDemoPerson.id,
      );
      expect(
        rows.some(
          (r) =>
            r.field === 'Demo user switch' &&
            r.oldValue === adminPerson.id &&
            r.newValue === targetDemoPerson.id &&
            Date.parse(r.at) >= startedAt,
        ),
      ).toBe(true);
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R446: nested runWithAuditStagingScope inside withTenantTransaction where outer inserts record X, inner updates X, and outer audit append fails rolls back X and commits no inner audit row', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const teamId = 'TM-R446-OVERLAP';
      const startedAt = Date.now();
      const ctx = testTenantCtx('P-000004');
      const hrRepo = getHrAndRbacRepository();

      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.recordId === 'R446-OUTER-TRIGGER')) {
          throw new Error('SIMULATED_R446_OUTER_AUDIT_FAILURE');
        }
      });

      await expect(
        runWithAuditStagingScope(() =>
          hrRepo.withTenantTransaction(ctx, async () => {
            const nowIso = new Date().toISOString();
            await hrRepo.putTeam(ctx, {
              id: teamId,
              name: 'Inserted by outer frame',
              description: 'Outer team detail',
              leadIds: ['P-000001'],
              memberIds: ['P-000001'],
              practiceAreaIds: [],
              active: true,
              createdById: 'P-000004',
              createdAt: nowIso,
              updatedById: 'P-000004',
              updatedAt: nowIso,
            });

            await runWithAuditStagingScope(async () => {
              const target = await hrRepo.getTeamById<import('@/domain/types').Team>(ctx, teamId);
              expect(target).not.toBeNull();
              await hrRepo.putTeam(ctx, {
                ...target!,
                name: 'Updated by inner frame',
              });
              stageAuditEntry({
                recordType: 'team',
                recordId: teamId,
                action: 'update',
                field: 'Inner team update',
                oldValue: 'Inserted by outer frame',
                newValue: 'Updated by inner frame',
                byId: 'P-000004',
              });
              await flushStagedAuditEntries(ctx);
            });

            stageAuditEntry({
              recordType: 'team',
              recordId: 'R446-OUTER-TRIGGER',
              action: 'create',
              field: 'Outer team trigger',
              oldValue: null,
              newValue: teamId,
              byId: 'P-000004',
            });
            await flushStagedAuditEntries(ctx);
          }),
        ),
      ).rejects.toThrow(/SIMULATED_R446_OUTER_AUDIT_FAILURE/);
      setAuditAdapterFailureHookForTesting(null);

      expect(await hrRepo.getTeamById(ctx, teamId)).toBeNull();

      const freshRepo = new TenantAuditRepository();
      const innerRows = await freshRepo.listAuditEntriesForRecord(
        ctx,
        'team',
        teamId,
      );
      expect(innerRows.filter((r) => Date.parse(r.at) >= startedAt)).toEqual([]);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R447 / R475: flushStagedAuditEntries requires an active withTenantTransaction and runWithAuditStagingScope rejects unflushed staged entries', async () => {
    const ctx = testTenantCtx('P-000004');
    await expect(
      runWithAuditStagingScope(async () => {
        stageAuditEntry({
          recordType: 'person',
          recordId: 'P-000002',
          action: 'update',
          field: 'Outside tx test',
          oldValue: null,
          newValue: 'invented',
          byId: 'P-000004',
        });
        await flushStagedAuditEntries(ctx);
      }),
    ).rejects.toMatchObject({
      code: 'TENANCY_AUDIT_TRANSACTION_REQUIRED',
    });

    await expect(
      runWithAuditStagingScope(async () => {
        stageAuditEntry({
          recordType: 'person',
          recordId: 'P-000002',
          action: 'update',
          field: 'Unflushed test',
          oldValue: null,
          newValue: 'invented',
          byId: 'P-000004',
        });
      }),
    ).rejects.toMatchObject({
      code: 'TENANCY_UNFLUSHED_AUDIT_ERROR',
    });
  });

  it('Import idempotency: importFirmStoreModulesToPostgres([key-dates, audit]) run twice gives identical counts and the AU- sequence continues', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const ctx = testTenantCtx('P-000004');
      const auditRepo = getAuditRepository();
      const kdRepo = getKeyDateRepository();

      const first = await importFirmStoreModulesToPostgres({
        ctx,
        store: loadCommittedSeedStore(),
        modules: ['key-dates', 'audit'],
      });
      const auditCountAfterFirst = await auditRepo.countAuditEntries(ctx);
      const keyDatesAfterFirst = (await kdRepo.listAllVisibleKeyDates(ctx)).length;

      const second = await importFirmStoreModulesToPostgres({
        ctx,
        store: loadCommittedSeedStore(),
        modules: ['key-dates', 'audit'],
      });
      const auditCountAfterSecond = await auditRepo.countAuditEntries(ctx);
      const keyDatesAfterSecond = (await kdRepo.listAllVisibleKeyDates(ctx)).length;

      expect(second.counts.keyDates).toBe(first.counts.keyDates);
      expect(second.counts.keyDateNotApplicable).toBe(first.counts.keyDateNotApplicable);
      expect(second.counts.keyDateReminderStates).toBe(first.counts.keyDateReminderStates);
      expect(second.counts.keyDateCalendarSyncs).toBe(first.counts.keyDateCalendarSyncs);
      expect(second.counts.auditEntries).toBe(first.counts.auditEntries);
      expect(auditCountAfterSecond).toBe(auditCountAfterFirst);
      expect(keyDatesAfterSecond).toBe(keyDatesAfterFirst);

      // AU- sequence continues beyond every imported ID (no reuse after re-import)
      const importedMax = Math.max(
        0,
        ...(loadCommittedSeedStore().audit ?? []).map((a) => Number.parseInt(a.id.replace(/^AU-/, ''), 10) || 0),
      );
      const appended = await auditRepo.appendAuditEntry(ctx, {
        recordType: 'matter',
        recordId: 'M-IMPORT-SEQUENCE',
        action: 'update',
        field: 'Sequence continuation',
        oldValue: null,
        newValue: 'invented',
        byId: 'P-000001',
        at: new Date().toISOString(),
      });
      const appendedNum = Number.parseInt(appended.id.replace(/^AU-/, ''), 10);
      expect(appendedNum).toBeGreaterThan(importedMax);
      expect(await auditRepo.countAuditEntries(ctx)).toBe(auditCountAfterSecond + 1);
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('Two-tenant isolation: TenantAuditRepository positive control, forged tenant claim, tampered record IDs and SET LOCAL ROLE per tenant', async () => {
    const repo = new TenantAuditRepository();
    const ctxA = makeTenantCtx('firm-alpha', 'user-a');
    const ctxB = makeTenantCtx('firm-beta', 'user-b');
    const recordA = `M-ALPHA-${Date.now().toString(36)}`;

    // (a) Positive control: Tenant A reads its own row
    const rowA = await repo.appendAuditEntry(ctxA, auditInput(recordA, 'Tenant A only'));
    const ownRead = await repo.listAuditEntriesForRecord(ctxA, 'matter', recordA);
    expect(ownRead.map((r) => r.id)).toContain(rowA.id);
    expect(ownRead.every((r) => r.recordId === recordA)).toBe(true);

    // (b) Forged tenant claim is rejected before any repository access
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: 'user-a',
          tenantId: 'firm-alpha',
          name: 'Actor user-a',
          email: 'user-a@firm-alpha.example.invalid',
          roles: ['admin'],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-audit-forged',
        untrustedRequestTenantOverride: 'firm-beta',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    // (c) Tenant B with Tenant A's tampered record ID gets [] (record and firm page)
    expect(await repo.listAuditEntriesForRecord(ctxB, 'matter', recordA)).toEqual([]);
    const pageB = await repo.listFirmAuditEntriesPage(ctxB, { limit: 2000 });
    expect(pageB.entries.some((r) => r.id === rowA.id && r.recordId === recordA)).toBe(false);

    // (d) SET LOCAL ROLE: each transaction runs as its own tenant role, which reverts on commit
    const roleA = await repo.withTenantReadTransaction(ctxA, async (tx) => {
      const res = await tx.query<{ role: string }>('SELECT current_user AS role');
      return res.rows[0]!.role;
    });
    const roleB = await repo.withTenantReadTransaction(ctxB, async (tx) => {
      const res = await tx.query<{ role: string }>('SELECT current_user AS role');
      return res.rows[0]!.role;
    });
    expect(roleA).toMatch(/^role_tenant_/);
    expect(roleB).toMatch(/^role_tenant_/);
    expect(roleA).not.toBe(roleB);
    const crossTenantRows = await repo.withTenantReadTransaction(ctxB, async (tx) => {
      const res = await tx.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM public.audit_entries WHERE tenant_id = $1',
        ['firm-alpha'],
      );
      return Number(res.rows[0]!.n);
    });
    expect(crossTenantRows).toBe(0);
  });

  it('R443: executeMerge reverts only its own per-record deltas on failure without wiping a concurrent unrelated save', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const store = loadCommittedSeedStore();
    const carys = store.people.find((p) => p.id === 'P-000001')!;
    const unrelatedPerson = store.people.find(
      (p) => !p.isEmployee && !p.mergedIntoId && p.id !== 'P-000001',
    )!;
    const candidates = store.people.filter(
      (p) =>
        !p.isEmployee &&
        !p.mergedIntoId &&
        p.id !== unrelatedPerson.id,
    );
    const survivor = candidates[0]!;
    const merged = candidates[1]!;
    const survivorBeforeName = survivor.surname;

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const verifiedSession = verifySignedEntraSessionCookie(
      createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      }),
    )!;
    const actorSession = {
      personId: carys.id,
      tenantId: 'not-a-law-firm',
      tokenRoles: verifiedSession.mappedRoles,
      expiresAtMs: Date.parse(expiresAt),
      verifiedSession,
    };

    try {
      setAuditAdapterFailureHookForTesting(({ entries }) => {
        if (entries.some((e) => e.action === 'merge' || e.action === 'merged-into')) {
          throw new Error('SIMULATED_AUDIT_FAILURE_MERGE');
        }
      });

      const [unrelatedRes, mergeOutcome] = await Promise.allSettled([
        runWithActiveActorSession(actorSession, async () =>
          savePersonRecord(
            {
              ...unrelatedPerson,
              surname: 'R443-Unrelated-Preserved',
            },
            { id: unrelatedPerson.id, byId: carys.id, mfaVerified: true },
          ),
        ),
        runWithActiveActorSession(actorSession, async () =>
          executeMerge('person', survivor.id, merged.id, carys.id),
        ),
      ]);

      expect(unrelatedRes.status).toBe('fulfilled');
      if (unrelatedRes.status === 'fulfilled') {
        expect(unrelatedRes.value.errors).toBeUndefined();
        expect(unrelatedRes.value.person?.surname).toBe('R443-Unrelated-Preserved');
      }
      expect(mergeOutcome.status).toBe('rejected');

      setAuditAdapterFailureHookForTesting(null);
      const reloadedPeople = await getPartyRepository().listAllPeople(
        testTenantCtx('P-000001'),
      );
      const reloadedMergeHistory = await getPartyRepository().listAllMergeHistory(
        testTenantCtx('P-000001'),
      );
      expect(
        reloadedPeople.find((p) => p.id === unrelatedPerson.id)?.surname,
      ).toBe('R443-Unrelated-Preserved');
      expect(
        reloadedPeople.find((p) => p.id === merged.id)?.mergedIntoId,
      ).toBeFalsy();
      expect(
        reloadedPeople.find((p) => p.id === survivor.id)?.surname,
      ).toBe(survivorBeforeName);
      expect(
        reloadedMergeHistory.some(
          (mh) => mh.survivorId === survivor.id && mh.mergedId === merged.id,
        ),
      ).toBe(false);
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R452: listFirmAuditEntriesPage keeps fetching until 250 visible rows are collected when 300 rows include 100 restricted rows, and AdminCatchAllPage renders the Firm audit log section with Next link', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      // Admin viewer P-000004 has admin:access without matter:restricted:access and is NOT on restrictedAccessUserIds for staff matter M-000014
      const adminViewer = store.people.find((p) => p.id === 'P-000004')!;
      adminViewer.permissionOverrides = {
        grant: ['admin:access'],
        revoke: ['matter:restricted:access'],
      };
      const staffMatter = store.matters.find((m) => m.id === 'M-000014')!;
      staffMatter.isStaffMatter = true;
      staffMatter.responsiblePartnerId = 'P-000001';
      staffMatter.supervisingPartnerId = 'P-000001';
      staffMatter.leadFeeEarnerId = 'P-000001';
      staffMatter.teamMemberIds = ['P-000001'];
      staffMatter.restrictedAccessUserIds = ['P-000001'];
      const visibleMatter = store.matters.find(
        (m) => m.id !== 'M-000014' && !m.isStaffMatter && !m.hasEthicalWall,
      )!;
      await getPartyRepository().putPerson(
        testTenantCtx('P-000001'),
        adminViewer,
      );
      await getMatterRepository().putMatter(
        testTenantCtx('P-000001'),
        staffMatter,
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-000001'],
        },
      );

      const ctx = testTenantCtx('P-000001');
      const batch300: FirmAuditEntryInput[] = [];
      // Append 200 visible matter audit rows and 100 restricted staff-matter audit rows (300 total)
      for (let i = 0; i < 300; i++) {
        const isRestricted = i % 3 === 0 && batch300.filter((x) => x.recordId === staffMatter.id).length < 100;
        batch300.push({
          recordType: 'matter',
          recordId: isRestricted ? staffMatter.id : visibleMatter.id,
          action: 'update',
          field: isRestricted ? `R452-restricted-${i}` : `R452-visible-${i}`,
          oldValue: null,
          newValue: `Invented batch value ${i}`,
          byId: 'P-000001',
          at: new Date(Date.now() + i).toISOString(),
        });
      }
      // Also ensure at least 50 more visible rows exist so 300 rows (with 100 restricted) plus earlier visible rows fill 250 visible rows on page 1
      const extraVisible: FirmAuditEntryInput[] = [];
      for (let i = 0; i < 60; i++) {
        extraVisible.push({
          recordType: 'matter',
          recordId: visibleMatter.id,
          action: 'update',
          field: `R452-extra-visible-${i}`,
          oldValue: null,
          newValue: `Invented extra value ${i}`,
          byId: 'P-000001',
          at: new Date(Date.now() - 10_000 + i).toISOString(),
        });
      }
      await getAuditRepository().appendAuditEntries(ctx, [...extraVisible, ...batch300]);

      const page1 = await runAsTestEmployee('P-000004', () =>
        listFirmAuditEntriesPage('P-000004', { limit: 250 }),
      );
      expect(page1.code).toBeUndefined();
      expect(page1.entries).toHaveLength(250);
      expect(page1.entries.some((e) => e.recordId === staffMatter.id)).toBe(false);
      expect(page1.nextBeforeSeq).not.toBeNull();

      // Verify AdminCatchAllPage renders the Firm audit log section and Next pagination link
      const adminPerson = store.people.find((p) => p.id === 'P-000004')!;
      const nowMs = Date.now();
      setTestEntraSessionOverride({
        tenantId: 'not-a-law-firm',
        personId: adminPerson.id,
        oid: adminPerson.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
        tid: '11111111-2222-4333-8444-555555555555',
        sub: adminPerson.id,
        email: adminPerson.emails?.[0]?.address ?? 'sian@notalawfirm.example.invalid',
        displayName: 'Siân Phillips',
        entraRoles: ['admin'],
        mappedRoles: ['admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
      });

      const pageEl = await AdminCatchAllPage({
        params: Promise.resolve({}),
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(pageEl);
      expect(html).toContain('Firm audit log');
      expect(html).toContain('data-testid="admin-firm-audit-log"');
      expect(html).toContain(`?auditBeforeSeq=${page1.nextBeforeSeq}`);
    } finally {
      setTestEntraSessionOverride(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R457: listFirmAuditEntriesPage returns FORBIDDEN for non-admins, honours active session tokenRoles, and hides staff-matter rows from non-restricted viewers while showing them to an authorised admin control', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const nonRestrictedAdmin = store.people.find((p) => p.id === 'P-000004')!;
      nonRestrictedAdmin.permissionOverrides = {
        grant: ['admin:access'],
        revoke: ['matter:restricted:access'],
      };
      const staffMatter = store.matters.find((m) => m.id === 'M-000014')!;
      staffMatter.isStaffMatter = true;
      staffMatter.responsiblePartnerId = 'P-000001';
      staffMatter.supervisingPartnerId = 'P-000001';
      staffMatter.leadFeeEarnerId = 'P-000001';
      staffMatter.teamMemberIds = ['P-000001'];
      staffMatter.restrictedAccessUserIds = ['P-000001'];
      await getPartyRepository().putPerson(
        testTenantCtx('P-000001'),
        nonRestrictedAdmin,
      );
      await getMatterRepository().putMatter(
        testTenantCtx('P-000001'),
        staffMatter,
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-000001'],
        },
      );

      const staffMarkerField = `R457-staff-audit-${Date.now().toString(36)}`;
      await getAuditRepository().appendAuditEntry(testTenantCtx('P-000001'), {
        recordType: 'matter',
        recordId: staffMatter.id,
        action: 'update',
        field: staffMarkerField,
        oldValue: null,
        newValue: 'Invented restricted staff matter update',
        byId: 'P-000001',
        at: new Date().toISOString(),
      });

      // 1. Non-admin call returns FORBIDDEN with code and message
      const feeEarnerPage = await runAsTestEmployee('P-000002', () =>
        listFirmAuditEntriesPage('P-000002', { limit: 50 }),
      );
      expect(feeEarnerPage.code).toBe('FORBIDDEN');
      expect(feeEarnerPage.message).toContain('admin:access');
      expect(feeEarnerPage.entries).toEqual([]);

      // 2. Staff-matter audit row is hidden from an admin who is not in restrictedAccessUserIds (P-000004)
      const nonRestrictedAdminRecord = await runAsTestEmployee('P-000004', () =>
        listAuditEntriesForRecord('matter', staffMatter.id, 'P-000004', { limit: 50 }),
      );
      expect(nonRestrictedAdminRecord).toEqual([]);
      const nonRestrictedAdminPage = await runAsTestEmployee('P-000004', () =>
        listFirmAuditEntriesPage('P-000004', {
          limit: 50,
        }),
      );
      expect(nonRestrictedAdminPage.code).toBeUndefined();
      expect(
        nonRestrictedAdminPage.entries.some((e) => e.field === staffMarkerField),
      ).toBe(false);

      // 3. Admin control on restrictedAccessUserIds (P-000001) sees the staff-matter audit row in both record and firm queries
      const restrictedAdminRecord = await runAsTestEmployee('P-000001', () =>
        listAuditEntriesForRecord('matter', staffMatter.id, 'P-000001', { limit: 50 }),
      );
      expect(
        restrictedAdminRecord.some((e) => e.field === staffMarkerField),
      ).toBe(true);
      const restrictedAdminPage = await runAsTestEmployee('P-000001', () =>
        listFirmAuditEntriesPage('P-000001', {
          limit: 50,
        }),
      );
      expect(restrictedAdminPage.code).toBeUndefined();
      expect(
        restrictedAdminPage.entries.some((e) => e.field === staffMarkerField),
      ).toBe(true);

      // 4. Active session tokenRoles are honoured when options.tokenRoles is omitted
      const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const verifiedSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: feeEarner.id,
          tenantId: 'not-a-law-firm',
          oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000002',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: feeEarner.id,
          email: feeEarner.emails[0]?.address ?? 'fee@notalawfirm.example',
          displayName: 'Fee Earner',
          entraRoles: ['admin', 'risk_compliance'],
          mappedRoles: ['admin', 'risk_compliance'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      const sessionElevatedPage = await runWithActiveActorSession(
        {
          personId: feeEarner.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: ['admin', 'risk_compliance'],
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession,
        },
        () => listFirmAuditEntriesPage(feeEarner.id, { limit: 50 }),
      );
      expect(sessionElevatedPage.code).toBeUndefined();
      expect(
        sessionElevatedPage.entries.some((e) => e.field === staffMarkerField),
      ).toBe(true);
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R445: service functions reject with UNAUTHENTICATED when called without a verified Entra ID session or test override, and succeed with an explicit actor session', async () => {
    setTestEntraSessionOverride(undefined);
    await expect(getAppSnapshot('P-000001')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'UNAUTHENTICATED: Verified Entra ID session is required for tenant data access.',
    });

    const targetPerson = structuredClone(
      loadCommittedSeedStore().people.find((p) => !p.isEmployee && !p.mergedIntoId)!,
    );
    await expect(
      savePersonRecord(
        {
          ...targetPerson,
          surname: 'R445-Unauthenticated-Rejected',
        },
        { id: targetPerson.id, byId: 'P-000001', mfaVerified: true },
      ),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'UNAUTHENTICATED: Verified Entra ID session is required for tenant data access.',
    });

    // Positive control: explicit verified session for P-000001 succeeds
    const snap = await runAsTestEmployee('P-000001', () => getAppSnapshot('P-000001'));
    expect(snap.people.length).toBeGreaterThan(0);
  });

  it('S1-09a (ADR 0044) Cases A-D & Decisions 7-8: listFirmAuditEntriesPage (#25) and listAuditEntriesForRecord (#36) enforce active barriers, pure admin exclusion, self-denial, and HR staff matters', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    await barrierRepo.clearTenantData(testTenantCtx('P-000001'));

    const runWithRoles = async <T>(
      person: ReturnType<typeof loadCommittedSeedStore>['people'][number],
      roles: readonly string[],
      fn: () => Promise<T>,
    ): Promise<T> => {
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const verifiedSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid:
            person.entraObjectId ??
            `00000000-0000-4000-8000-${person.id.replace(/\D/g, '').padStart(12, '0')}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email: person.emails[0]?.address ?? `${person.id.toLowerCase()}@notalawfirm.example`,
          displayName: `${person.firstName ?? ''} ${person.surname ?? ''}`.trim() || person.id,
          entraRoles: [...roles],
          mappedRoles: [...roles],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      setTestEntraSessionOverride(verifiedSession);
      try {
        return await runWithActiveActorSession(
          {
            personId: person.id,
            tenantId: 'not-a-law-firm',
            tokenRoles: [...roles],
            expiresAtMs: Date.parse(expiresAt),
            verifiedSession,
          },
          fn,
        );
      } finally {
        setTestEntraSessionOverride(undefined);
      }
    };

    try {
      const store = loadCommittedSeedStore();
      const baseAdmin = store.people.find((p) => p.id === 'P-000004')!;
      const pureAdmin: typeof baseAdmin = {
        ...structuredClone(baseAdmin),
        id: 'P-PURE-ADMIN-AUD',
        firstName: 'Pure',
        surname: 'AdminAudit',
        roles: ['admin'],
        appRole: 'admin' as const,
        employeeRoleId: 'employee_role.system_administrator',
        entraObjectId: '00000000-0000-4000-8000-990000000004',
        emails: [
          {
            id: 'em-pure-admin-aud',
            typeId: 'email_type.work',
            address: 'pure.admin.audit@notalawfirm.example',
            isPrimary: true,
            active: true,
          },
        ],
        permissionOverrides: undefined,
      };
      await getPartyRepository().putPerson(testTenantCtx('P-000001'), pureAdmin);

      const p1 = store.people.find((p) => p.id === 'P-000001')!;
      const p2 = store.people.find((p) => p.id === 'P-000002')!;
      const p3 = store.people.find((p) => p.id === 'P-000003')!;
      const p6 = store.people.find((p) => p.id === 'P-000006')!;

      const barrierMatter = structuredClone(store.matters.find((m) => m.id === 'M-000015')!);
      barrierMatter.isStaffMatter = false;
      barrierMatter.hasEthicalWall = false;
      barrierMatter.responsiblePartnerId = 'P-000001';
      barrierMatter.supervisingPartnerId = 'P-000006';
      barrierMatter.leadFeeEarnerId = 'P-000006';
      barrierMatter.teamMemberIds = ['P-000001', 'P-000006'];
      barrierMatter.restrictedAccessUserIds = [];
      await getMatterRepository().putMatter(testTenantCtx('P-000001'), barrierMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: [],
      });

      const staffMatter = structuredClone(store.matters.find((m) => m.id === 'M-000014')!);
      staffMatter.isStaffMatter = true;
      staffMatter.hasEthicalWall = false;
      staffMatter.responsiblePartnerId = 'P-000001';
      staffMatter.supervisingPartnerId = 'P-000001';
      staffMatter.leadFeeEarnerId = 'P-000001';
      staffMatter.teamMemberIds = ['P-000001'];
      staffMatter.restrictedAccessUserIds = ['P-000001'];
      await getMatterRepository().putMatter(testTenantCtx('P-000001'), staffMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });

      const b1Res = await runWithRoles(p3, ['risk_compliance'], () =>
        createInformationBarrierRecord(
          {
            name: 'Audit Test Barrier B1',
            reason: 'Allow P1 and P2',
            approvedByPersonId: 'P-000003',
            targets: [{ targetType: 'matter', targetId: barrierMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
            ],
          },
          'P-000003',
        ),
      );
      expect(b1Res.ok).toBe(true);
      if (!b1Res.ok) throw new Error(b1Res.message);
      const b1Id = b1Res.barrier.id;

      const b2Res = await runWithRoles(p3, ['risk_compliance'], () =>
        createInformationBarrierRecord(
          {
            name: 'Audit Test Barrier B2',
            reason: 'Deny P2 while preserving P1',
            approvedByPersonId: 'P-000003',
            targets: [{ targetType: 'matter', targetId: barrierMatter.id }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      );
      expect(b2Res.ok).toBe(true);
      if (!b2Res.ok) throw new Error(b2Res.message);
      const b2Id = b2Res.barrier.id;

      const barrierMarker = `S109A-barrier-audit-${Date.now().toString(36)}`;
      const staffMarker = `S109A-staff-audit-${Date.now().toString(36)}`;
      await getAuditRepository().appendAuditEntry(testTenantCtx('P-000001'), {
        recordType: 'matter',
        recordId: barrierMatter.id,
        action: 'update',
        field: barrierMarker,
        oldValue: null,
        newValue: 'Secret Barrier Matter Audit Update',
        byId: 'P-000001',
        at: new Date().toISOString(),
      });
      await getAuditRepository().appendAuditEntry(testTenantCtx('P-000001'), {
        recordType: 'matter',
        recordId: staffMatter.id,
        action: 'update',
        field: staffMarker,
        oldValue: null,
        newValue: 'HR Staff Matter Audit Update',
        byId: 'P-000001',
        at: new Date().toISOString(),
      });

      // Decision 7: Pure admin (holds admin:access + matter:restricted:access per DEFAULT_RBAC_ROLES.admin, NO barrier:view)
      // Sees zero barriered-matter rows and zero information_barrier audit rows, while seeing pure HR staffMatter pre-B3 (ADR 0014)
      const pureAdminPage = await runWithRoles(pureAdmin, ['admin'], () =>
        listFirmAuditEntriesPage(pureAdmin.id, { limit: 150, tokenRoles: ['admin'] }),
      );
      expect(pureAdminPage.code).toBeUndefined();
      expect(pureAdminPage.entries.some((e) => e.field === barrierMarker)).toBe(false);
      expect(pureAdminPage.entries.some((e) => e.field === staffMarker)).toBe(true);
      const infoBarrierRecordType = 'information_barrier' as Parameters<
        typeof listAuditEntriesForRecord
      >[0];
      expect(
        pureAdminPage.entries.some(
          (e) => String(e.recordType) === 'information_barrier',
        ),
      ).toBe(false);
      expect(
        await runWithRoles(pureAdmin, ['admin'], () =>
          listAuditEntriesForRecord(infoBarrierRecordType, b1Id, pureAdmin.id, {
            tokenRoles: ['admin'],
          }),
        ),
      ).toEqual([]);
      expect(
        await runWithRoles(pureAdmin, ['admin'], () =>
          listAuditEntriesForRecord('matter', barrierMatter.id, pureAdmin.id, {
            tokenRoles: ['admin'],
          }),
        ),
      ).toEqual([]);

      // Case A: Unlisted participant fee_earner (P-000006)
      expect(
        await runWithRoles(p6, ['fee_earner'], () =>
          listAuditEntriesForRecord('matter', barrierMatter.id, p6.id),
        ),
      ).toEqual([]);
      expect(
        await runWithRoles(p6, ['fee_earner'], () =>
          listAuditEntriesForRecord('matter', staffMatter.id, p6.id),
        ),
      ).toEqual([]);
      const p6Page = await runWithRoles(p6, ['fee_earner'], () =>
        listFirmAuditEntriesPage(p6.id, { limit: 50 }),
      );
      expect(p6Page.code).toBe('FORBIDDEN');

      // Case B: Unlisted risk_compliance + admin (P-000003) -> hidden barrierMatter, visible non-denied B1/B2 metadata (Decision 8), visible pre-B3 staffMatter (Case D)
      expect(
        await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
          listAuditEntriesForRecord('matter', barrierMatter.id, p3.id, {
            tokenRoles: ['admin', 'risk_compliance'],
          }),
        ),
      ).toEqual([]);
      expect(
        (
          await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
            listAuditEntriesForRecord('matter', staffMatter.id, p3.id, {
              tokenRoles: ['admin', 'risk_compliance'],
            }),
          )
        ).some((e) => e.field === staffMarker),
      ).toBe(true);
      expect(
        (
          await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
            listAuditEntriesForRecord(infoBarrierRecordType, b1Id, p3.id, {
              tokenRoles: ['admin', 'risk_compliance'],
            }),
          )
        ).length,
      ).toBeGreaterThanOrEqual(1);
      const p3PagePreB3 = await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
        listFirmAuditEntriesPage(p3.id, {
          limit: 150,
          tokenRoles: ['admin', 'risk_compliance'],
        }),
      );
      expect(p3PagePreB3.entries.some((e) => e.field === barrierMarker)).toBe(false);
      expect(p3PagePreB3.entries.some((e) => e.field === staffMarker)).toBe(true);
      expect(
        p3PagePreB3.entries.some(
          (e) =>
            String(e.recordType) === 'information_barrier' && e.recordId === b1Id,
        ),
      ).toBe(true);
      expect(
        p3PagePreB3.entries.some(
          (e) =>
            String(e.recordType) === 'information_barrier' && e.recordId === b2Id,
        ),
      ).toBe(true);

      // Case C & Decision 8: P-000002 (allow on B1, deny on B2) -> hidden barrierMatter AND hidden B2 information_barrier rows
      expect(
        await runWithRoles(p2, ['admin', 'risk_compliance'], () =>
          listAuditEntriesForRecord('matter', barrierMatter.id, p2.id, {
            tokenRoles: ['admin', 'risk_compliance'],
          }),
        ),
      ).toEqual([]);
      expect(
        await runWithRoles(p2, ['admin', 'risk_compliance'], () =>
          listAuditEntriesForRecord(infoBarrierRecordType, b2Id, p2.id, {
            tokenRoles: ['admin', 'risk_compliance'],
          }),
        ),
      ).toEqual([]);
      const p2Page = await runWithRoles(p2, ['admin', 'risk_compliance'], () =>
        listFirmAuditEntriesPage(p2.id, {
          limit: 150,
          tokenRoles: ['admin', 'risk_compliance'],
        }),
      );
      expect(p2Page.entries.some((e) => e.field === barrierMarker)).toBe(false);
      expect(
        p2Page.entries.some(
          (e) =>
            String(e.recordType) === 'information_barrier' && e.recordId === b2Id,
        ),
      ).toBe(false);
      expect(
        p2Page.entries.some(
          (e) =>
            String(e.recordType) === 'information_barrier' && e.recordId === b1Id,
        ),
      ).toBe(true);

      // Allowed control: P-000001 sees both barrierMatter and staffMatter audit rows
      expect(
        (
          await runWithRoles(p1, ['admin', 'partner'], () =>
            listAuditEntriesForRecord('matter', barrierMatter.id, p1.id, {
              tokenRoles: ['admin', 'partner'],
            }),
          )
        ).some((e) => e.field === barrierMarker),
      ).toBe(true);
      const p1Page = await runWithRoles(p1, ['admin', 'partner'], () =>
        listFirmAuditEntriesPage(p1.id, {
          limit: 150,
          tokenRoles: ['admin', 'partner'],
        }),
      );
      expect(p1Page.entries.some((e) => e.field === barrierMarker)).toBe(true);
      expect(p1Page.entries.some((e) => e.field === staffMarker)).toBe(true);

      // Case D post-B3: place B3 (allow P-000001) on staffMatter -> both pureAdmin and P-000003 now lose staffMatter audit rows
      const b3Res = await runWithRoles(p3, ['risk_compliance'], () =>
        createInformationBarrierRecord(
          {
            name: 'Audit Test Barrier B3 Staff',
            reason: 'Place active barrier on HR staff matter',
            approvedByPersonId: 'P-000003',
            targets: [{ targetType: 'matter', targetId: staffMatter.id }],
            principals: [{ personId: 'P-000001', effect: 'allow' }],
          },
          'P-000003',
        ),
      );
      expect(b3Res.ok).toBe(true);
      expect(
        await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
          listAuditEntriesForRecord('matter', staffMatter.id, p3.id, {
            tokenRoles: ['admin', 'risk_compliance'],
          }),
        ),
      ).toEqual([]);
      const p3PagePostB3 = await runWithRoles(p3, ['admin', 'risk_compliance'], () =>
        listFirmAuditEntriesPage(p3.id, {
          limit: 150,
          tokenRoles: ['admin', 'risk_compliance'],
        }),
      );
      expect(p3PagePostB3.entries.some((e) => e.field === staffMarker)).toBe(false);
      expect(
        await runWithRoles(pureAdmin, ['admin'], () =>
          listAuditEntriesForRecord('matter', staffMatter.id, pureAdmin.id, {
            tokenRoles: ['admin'],
          }),
        ),
      ).toEqual([]);
      const pureAdminPostB3 = await runWithRoles(pureAdmin, ['admin'], () =>
        listFirmAuditEntriesPage(pureAdmin.id, { limit: 150, tokenRoles: ['admin'] }),
      );
      expect(pureAdminPostB3.entries.some((e) => e.field === staffMarker)).toBe(false);
    } finally {
      setTestEntraSessionOverride(undefined);
      await barrierRepo.clearTenantData(testTenantCtx('P-000001')).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S1-09b (ADR 0044) Cases A-D (#45): Audit filtering hides person, organisation, document, and client_rate_override audit rows across direct and firm pages while preserving Case D staff matters', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const docRepo = getDocumentRepository();
    await barrierRepo.clearTenantData(testTenantCtx('P-000001'));

    const runWithRoles = async <T>(
      person: ReturnType<typeof loadCommittedSeedStore>['people'][number],
      roles: readonly string[],
      fn: () => Promise<T>,
    ): Promise<T> => {
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const verifiedSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid:
            person.entraObjectId ??
            `00000000-0000-4000-8000-${person.id.replace(/\D/g, '').padStart(12, '0')}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email: person.emails[0]?.address ?? `${person.id.toLowerCase()}@notalawfirm.example`,
          displayName: `${person.firstName ?? ''} ${person.surname ?? ''}`.trim() || person.id,
          entraRoles: [...roles],
          mappedRoles: [...roles],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      setTestEntraSessionOverride(verifiedSession);
      try {
        return await runWithActiveActorSession(
          {
            personId: person.id,
            tenantId: 'not-a-law-firm',
            tokenRoles: [...roles],
            expiresAtMs: Date.parse(expiresAt),
            verifiedSession,
          },
          fn,
        );
      } finally {
        setTestEntraSessionOverride(undefined);
      }
    };

    try {
      const store = loadCommittedSeedStore();
      const p1 = store.people.find((p) => p.id === 'P-000001')!;
      const p2 = store.people.find((p) => p.id === 'P-000002')!;
      const p3 = store.people.find((p) => p.id === 'P-000003')!;
      const p6 = store.people.find((p) => p.id === 'P-000006')!;
      const pureAdmin = {
        ...structuredClone(store.people.find((p) => p.id === 'P-000004')!),
        id: 'P-PURE-ADMIN-109B',
        firstName: 'Pure',
        surname: 'Admin109B',
        roles: ['admin'],
        appRole: 'admin' as const,
        employeeRoleId: 'employee_role.system_administrator',
        entraObjectId: '00000000-0000-4000-8000-990000001094',
        emails: [
          {
            id: 'em-pure-admin-109b',
            typeId: 'email_type.work',
            address: 'pure.admin.109b@notalawfirm.example',
            isPrimary: true,
            active: true,
          },
        ],
        permissionOverrides: undefined,
      };
      await getPartyRepository().putPerson(testTenantCtx('P-000001'), pureAdmin);

      const walledOrgId = 'O-S109B-AUD-WALLED';
      const walledPersonId = 'P-S109B-AUD-WALLED';
      const walledDocId = 'DOC-S109B-AUD-WALLED';
      const staffMatter = structuredClone(store.matters.find((m) => !m.isStaffMatter)!);
      staffMatter.id = 'M-S109B-AUD-STF';
      staffMatter.matterNumber = 'NLF-S109B-AUD-STF';
      staffMatter.title = 'S1-09b Audit Pure HR Staff Matter';
      staffMatter.isStaffMatter = true;
      staffMatter.hasEthicalWall = false;
      staffMatter.responsiblePartnerId = 'P-000001';
      staffMatter.supervisingPartnerId = 'P-000001';
      staffMatter.leadFeeEarnerId = 'P-000001';
      staffMatter.teamMemberIds = ['P-000001'];
      staffMatter.restrictedAccessUserIds = ['P-000001'];

      const baseOrg = structuredClone(store.organisations[0]!);
      const baseExtPerson = structuredClone(store.people.find((p) => !p.isEmployee)!);
      await getPartyRepository().putOrganisation(testTenantCtx('P-000001'), {
        ...baseOrg,
        id: walledOrgId,
        legalName: 'S1-09b Audit Shielded Org Ltd',
        mergedIntoId: null,
      });
      await getPartyRepository().putPerson(testTenantCtx('P-000001'), {
        ...baseExtPerson,
        id: walledPersonId,
        firstName: 'Ceri',
        surname: 'AuditShieldedPerson',
        isEmployee: false,
        mergedIntoId: null,
      });
      await getMatterRepository().putMatter(testTenantCtx('P-000001'), staffMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });
      await docRepo.putDocument(testTenantCtx('P-000001'), {
        tenantId: 'not-a-law-firm',
        id: walledDocId,
        title: 'S1-09b Audit Shielded Generated Doc',
        fileName: 's109b-audit-doc.docx',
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
        storageKey: 'not-a-law-firm/docs/s109b-audit-doc.docx',
        externalId: null,
        externalVersion: null,
        generatedByUserId: 'P-000001',
        generatedByName: 'Rhian Morgan',
        generatedAt: '2026-11-15T10:00:00.000Z',
        primaryMatterId: null,
        primaryClientId: null,
        primaryEnquiryId: null,
        recipientPartyId: null,
        isDeleted: false,
        deletedByUserId: null,
        deletedAt: null,
      });

      const rateRes = await runWithRoles(p1, ['partner', 'finance'], () =>
        saveClientRateOverrideRecord(
          {
            clientType: 'organisation',
            clientId: walledOrgId,
            gradeKey: 'partner',
            rateGbp: 450,
            effectiveFrom: '2026-01-01',
            notes: 'Shielded rate override audit test',
          },
          p1.id,
        ),
      );
      expect(rateRes.override?.id).toBeDefined();
      const rateOverrideId = rateRes.override!.id;

      // Place B1 (allow P1, P2) and B2 (allow P1, deny P2) covering person, org, and doc
      const b1Res = await runWithRoles(p3, ['risk_compliance'], () =>
        createInformationBarrierRecord(
          {
            name: 'Audit Test S1-09b Multi B1',
            reason: 'Allow P1 and P2',
            approvedByPersonId: 'P-000003',
            targets: [
              { targetType: 'person', targetId: walledPersonId },
              { targetType: 'organisation', targetId: walledOrgId },
              { targetType: 'document', targetId: walledDocId },
            ],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
            ],
          },
          'P-000003',
        ),
      );
      expect(b1Res.ok).toBe(true);
      const b2Res = await runWithRoles(p3, ['risk_compliance'], () =>
        createInformationBarrierRecord(
          {
            name: 'Audit Test S1-09b Multi Deny B2',
            reason: 'Deny P2 while allowing P1',
            approvedByPersonId: 'P-000003',
            targets: [
              { targetType: 'person', targetId: walledPersonId },
              { targetType: 'organisation', targetId: walledOrgId },
              { targetType: 'document', targetId: walledDocId },
            ],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          },
          'P-000003',
        ),
      );
      expect(b2Res.ok).toBe(true);

      const perMarker = `S109B-per-aud-${Date.now().toString(36)}`;
      const orgMarker = `S109B-org-aud-${Date.now().toString(36)}`;
      const docMarker = `S109B-doc-aud-${Date.now().toString(36)}`;
      const staffMarker = `S109B-stf-aud-${Date.now().toString(36)}`;
      const atIso = new Date().toISOString();
      await getAuditRepository().appendAuditEntries(testTenantCtx('P-000001'), [
        { recordType: 'person', recordId: walledPersonId, action: 'update', field: perMarker, oldValue: null, newValue: 'Protected person', byId: 'P-000001', at: atIso },
        { recordType: 'organisation', recordId: walledOrgId, action: 'update', field: orgMarker, oldValue: null, newValue: 'Protected org', byId: 'P-000001', at: atIso },
        { recordType: 'document', recordId: walledDocId, action: 'create', field: docMarker, oldValue: null, newValue: 'Protected doc', byId: 'P-000001', at: atIso },
        { recordType: 'matter', recordId: staffMatter.id, action: 'update', field: staffMarker, oldValue: null, newValue: 'HR staff note', byId: 'P-000001', at: atIso },
      ]);

      // Positive control: P-000001 sees person, organisation, document, client_rate_override, and staff audit entries
      const p1Page = await runWithRoles(p1, ['admin', 'partner'], () =>
        listFirmAuditEntriesPage(p1.id, { limit: 150, tokenRoles: ['admin', 'partner'] }),
      );
      expect(p1Page.entries.some((e) => e.field === perMarker)).toBe(true);
      expect(p1Page.entries.some((e) => e.field === orgMarker)).toBe(true);
      expect(p1Page.entries.some((e) => e.field === docMarker)).toBe(true);
      expect(p1Page.entries.some((e) => e.recordType === 'client_rate_override' && e.recordId === rateOverrideId)).toBe(true);
      expect(p1Page.entries.some((e) => e.field === staffMarker)).toBe(true);
      expect((await runWithRoles(p1, ['admin', 'partner'], () => listAuditEntriesForRecord('person', walledPersonId, p1.id, { tokenRoles: ['admin', 'partner'] }))).some((e) => e.field === perMarker)).toBe(true);
      expect((await runWithRoles(p1, ['admin', 'partner'], () => listAuditEntriesForRecord('organisation', walledOrgId, p1.id, { tokenRoles: ['admin', 'partner'] }))).some((e) => e.field === orgMarker)).toBe(true);
      expect((await runWithRoles(p1, ['admin', 'partner'], () => listAuditEntriesForRecord('document' as never, walledDocId, p1.id, { tokenRoles: ['admin', 'partner'] }))).some((e) => e.field === docMarker)).toBe(true);
      expect((await runWithRoles(p1, ['admin', 'partner'], () => listAuditEntriesForRecord('client_rate_override' as never, rateOverrideId, p1.id, { tokenRoles: ['admin', 'partner'] }))).some((e) => e.recordId === rateOverrideId)).toBe(true);

      // Pure Admin (no barrier:view), Case B (P-000003 oversight), and Case C (P-000002 B1+B2 deny):
      // all hide person, organisation, document, and client_rate_override rows; Case D staffMarker stays visible to P3/pureAdmin pre-B3
      for (const [viewer, roles] of [
        [pureAdmin, ['admin']],
        [p3, ['admin', 'risk_compliance']],
        [p2, ['admin', 'risk_compliance']],
      ] as Array<[typeof p1, readonly string[]]>) {
        expect(await runWithRoles(viewer, roles, () => listAuditEntriesForRecord('person', walledPersonId, viewer.id, { tokenRoles: [...roles] }))).toEqual([]);
        expect(await runWithRoles(viewer, roles, () => listAuditEntriesForRecord('organisation', walledOrgId, viewer.id, { tokenRoles: [...roles] }))).toEqual([]);
        expect(await runWithRoles(viewer, roles, () => listAuditEntriesForRecord('document' as never, walledDocId, viewer.id, { tokenRoles: [...roles] }))).toEqual([]);
        expect(await runWithRoles(viewer, roles, () => listAuditEntriesForRecord('client_rate_override' as never, rateOverrideId, viewer.id, { tokenRoles: [...roles] }))).toEqual([]);
        const page = await runWithRoles(viewer, roles, () =>
          listFirmAuditEntriesPage(viewer.id, { limit: 150, tokenRoles: [...roles] }),
        );
        expect(page.entries.some((e) => e.field === perMarker || e.field === orgMarker || e.field === docMarker)).toBe(false);
        expect(page.entries.some((e) => e.recordType === 'client_rate_override' && e.recordId === rateOverrideId)).toBe(false);
        if (viewer.id === p3.id || viewer.id === pureAdmin.id) {
          expect(page.entries.some((e) => e.field === staffMarker)).toBe(true);
        }
      }

      // Case A: Fee earner without audit:view denied firm page and gets empty per-record lists
      expect(await runWithRoles(p6, ['fee_earner'], () => listAuditEntriesForRecord('organisation', walledOrgId, p6.id))).toEqual([]);
      expect((await runWithRoles(p6, ['fee_earner'], () => listFirmAuditEntriesPage(p6.id, { limit: 50 }))).code).toBe('FORBIDDEN');
    } finally {
      setTestEntraSessionOverride(undefined);
      await docRepo
        .withTenantTransaction(testTenantCtx('P-000001'), (tx) =>
          tx.query('DELETE FROM public.documents WHERE tenant_id = $1 AND id = $2', [
            'not-a-law-firm',
            'DOC-S109B-AUD-WALLED',
          ]),
        )
        .catch(() => undefined);
      await barrierRepo.clearTenantData(testTenantCtx('P-000001')).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R960: firm and per-record audit logs fail closed for barriered, staff-matter, missing, cross-tenant register records and linked quote/register evidence artifacts while preserving normal CDD visibility', async () => {
    const {
      CORE_TENANT_MIGRATIONS,
      TenantAuditRepository,
      TenantEvidenceArtifactRepository,
      TenantInformationBarrierRepository,
      TenantIntakeQuoteRepository,
      TenantMatterRepository,
      TenantMigrationRunner,
      TenantPartyRepository,
      TenantRegisterRepository,
      getGlobalTenantPostgresPoolManager,
      loadAndValidateTenantConfig,
      resolveTenantFromVerifiedToken,
    } = await import('@platform/core');
    const { provisionPostgresClusterRolesAndDatabases } = await import(
      '../src/tenancy/postgresAdminBootstrap'
    );
    const notALawFirmBaseConfig = (
      await import('../../client-not-a-law-firm/config/base.json')
    ).default;
    const { importFirmStoreModulesToPostgres } = await import(
      '../../src/server/storePostgresImport'
    );
    const {
      listAuditEntriesForRecord,
      listFirmAuditEntriesPage,
      resolveDefaultServiceTenantContext,
    } = await import('../../src/server/services');
    const { getActiveTenantConfiguration } = await import(
      '../../src/platform/tenantRuntime'
    );
    const { runWithActiveActorSession } = await import(
      '../../src/server/rbacRuntime'
    );
    const { verifySignedEntraSessionCookie } = await import(
      '../../src/server/entraAuth'
    );

    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const makeCtx = (tenantId: string, sub = 'P-000001') =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub,
          name: `Actor ${sub}`,
          email: `${sub.toLowerCase()}@${tenantId}.example`,
          tenantId,
          roles: ['admin', 'partner', 'risk_compliance'],
          mfaVerified: true,
        },
        correlationId: `corr-r960-${tenantId}-${sub}`,
        environment: 'test',
        hostingMode: 'multi_tenant',
      });

    const ctxAlpha = makeCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);

    const alphaRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: tenantAlpha,
      hostingMode: 'multi_tenant',
    };
    const bravoRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: tenantBravo,
      hostingMode: 'multi_tenant',
    };
    const alphaCfg = loadAndValidateTenantConfig(
      alphaRaw,
      { tenantId: tenantAlpha, environment: 'test' },
      'test',
      'multi_tenant',
    );
    const bravoCfg = loadAndValidateTenantConfig(
      bravoRaw,
      { tenantId: tenantBravo, environment: 'test' },
      'test',
      'multi_tenant',
    );

    const originalConfig = getActiveTenantConfiguration();
    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'), {
      includeSyntheticEntraOids: true,
    });
    setActiveTenantConfigForTesting(alphaRaw, {});
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: alphaCfg as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: bravoCfg as never,
      store: seed,
      clearFirst: true,
    });

    const runWithActor = async <T>(
      tenantId: string,
      personId: string,
      roles: readonly string[],
      fn: () => Promise<T>,
    ): Promise<T> => {
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookie = createSignedEntraSessionCookie({
        personId,
        tenantId,
        oid: `00000000-0000-4000-8000-${personId.replace(/\D/g, '').padStart(12, '0')}`,
        tid: `tid-${tenantId}`,
        sub: personId,
        email: `${personId.toLowerCase()}@${tenantId}.example`,
        displayName: `Actor ${personId}`,
        entraRoles: [...roles],
        mappedRoles: [...roles],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookie)!;
      setTestEntraSessionOverride(verifiedSession);
      try {
        return await runWithActiveActorSession(
          {
            personId,
            tenantId,
            tokenRoles: [...roles],
            expiresAtMs: Date.parse(expiresAt),
            verifiedSession,
          },
          fn,
        );
      } finally {
        setTestEntraSessionOverride(undefined);
      }
    };

    const barrierRepo = new TenantInformationBarrierRepository();
    try {
      const partyRepo = new TenantPartyRepository();
      const matterRepo = new TenantMatterRepository();
      const registerRepo = new TenantRegisterRepository();
      const intakeRepo = new TenantIntakeQuoteRepository();
      const evidenceRepo = new TenantEvidenceArtifactRepository();
      const auditRepo = new TenantAuditRepository();

      const pureAdmin = {
        ...structuredClone(seed.people.find((p) => p.id === 'P-000004')!),
        id: 'P-PURE-ADMIN-R960',
        firstName: 'Pure',
        surname: 'AdminR960',
        roles: ['admin'],
        appRole: 'admin' as const,
        employeeRoleId: 'employee_role.system_administrator',
        entraObjectId: '00000000-0000-4000-8000-990000009601',
        emails: [
          {
            id: 'em-pure-admin-r960',
            typeId: 'email_type.work',
            address: 'pure.admin.r960@tenant-alpha.example',
            isPrimary: true,
            active: true,
          },
        ],
        permissionOverrides: undefined,
      };
      await partyRepo.putPerson(ctxAlpha, pureAdmin);

      const nonRestrictedAdmin = {
        ...structuredClone(pureAdmin),
        id: 'P-NON-RESTR-ADMIN-R960',
        firstName: 'Scoped',
        surname: 'AdminR960',
        entraObjectId: '00000000-0000-4000-8000-990000009602',
        emails: [
          {
            id: 'em-non-restr-admin-r960',
            typeId: 'email_type.work',
            address: 'scoped.admin.r960@tenant-alpha.example',
            isPrimary: true,
            active: true,
          },
        ],
        permissionOverrides: {
          grant: [],
          revoke: ['matter:restricted:access', 'matter:view_restricted'] as never[],
          reason: 'R960 non-listed admin without restricted matter oversight',
        },
      };
      await partyRepo.putPerson(ctxAlpha, nonRestrictedAdmin);

      const baseOrg = structuredClone(seed.organisations[0]!);
      const baseMatter = structuredClone(
        seed.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!,
      );
      const baseQuote = structuredClone(seed.quotes[0]!);

      await partyRepo.putOrganisation(ctxAlpha, {
        ...baseOrg,
        id: 'O-R960-OPEN',
        legalName: 'Alpha Open Client Ltd R960',
        mergedIntoId: null,
      });

      const barrieredMatter = {
        ...baseMatter,
        id: 'M-R960-BARRIER',
        matterNumber: 'MAT-R960-WALL',
        title: 'Alpha Secret Barriered Matter R960',
        clientId: 'O-R960-OPEN',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001'],
        hasEthicalWall: true,
        isStaffMatter: false,
        restrictedAccessUserIds: ['P-000001'],
      };
      const staffMatter = {
        ...baseMatter,
        id: 'M-R960-STAFF',
        matterNumber: 'MAT-R960-STAFF',
        title: 'Alpha Confidential Staff Matter R960',
        clientId: 'O-R960-OPEN',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001'],
        hasEthicalWall: false,
        isStaffMatter: true,
        restrictedAccessUserIds: ['P-000001'],
      };
      const openMatter = {
        ...baseMatter,
        id: 'M-R960-OPEN',
        matterNumber: 'MAT-R960-OPEN',
        title: 'Alpha Standard Open Matter R960',
        clientId: 'O-R960-OPEN',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001', pureAdmin.id],
        hasEthicalWall: false,
        isStaffMatter: false,
        restrictedAccessUserIds: [],
      };
      await matterRepo.putMatter(ctxAlpha, barrieredMatter, {
        expectedRowVersion: null,
      });
      await matterRepo.putMatter(ctxAlpha, staffMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });
      await matterRepo.putMatter(ctxAlpha, openMatter, {
        expectedRowVersion: null,
      });

      const bravoMatter = {
        ...baseMatter,
        id: 'M-R960-BRAVO-OPEN',
        matterNumber: 'MAT-R960-BRV',
        title: 'Bravo Open Matter R960',
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001'],
        hasEthicalWall: false,
        isStaffMatter: false,
        restrictedAccessUserIds: [],
      };
      await matterRepo.putMatter(ctxBravo, bravoMatter, {
        expectedRowVersion: null,
      });

      await barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctxAlpha, {
          name: 'R960 Register Audit Barrier',
          reason: 'Shield barriered matter register and linked evidence audit rows',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000001',
          targets: [{ targetType: 'matter', targetId: barrieredMatter.id }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        }),
      );

      const atIso = '2026-11-20T12:00:00.000Z';
      const mkReg = (
        tenantId: string,
        id: string,
        registerTypeKey: string,
        title: string,
        matterId: string | null,
        organisationId: string | null = null,
      ) => ({
        id,
        tenantId,
        registerTypeKey,
        reference: `REF-${id}`,
        title,
        status: 'active',
        matterId,
        enquiryId: null,
        personId: null,
        organisationId,
        ownerId: 'P-000001',
        assignedApproverId: null,
        decidedById: null,
        decidedAt: null,
        dueAt: null,
        reviewAt: null,
        reminderScheduleDays: null,
        fieldValues: {},
        rowVersion: 1,
        createdById: 'P-000001',
        createdAt: atIso,
        updatedById: 'P-000001',
        updatedAt: atIso,
      });

      await registerRepo.putRegisterRecords(ctxAlpha, [
        mkReg(
          tenantAlpha,
          'REG-R960-BARRIER',
          'undertaking',
          'Secret Barriered Undertaking R960',
          barrieredMatter.id,
        ),
        mkReg(
          tenantAlpha,
          'REG-R960-STAFF',
          'undertaking',
          'Secret Staff Matter Undertaking R960',
          staffMatter.id,
        ),
        mkReg(
          tenantAlpha,
          'REG-R960-OPEN-CDD',
          'cdd',
          'Open Client CDD Record R960',
          openMatter.id,
          'O-R960-OPEN',
        ),
      ]);
      await registerRepo.putRegisterRecords(ctxBravo, [
        mkReg(
          tenantBravo,
          'REG-R960-BRAVO-ONLY',
          'undertaking',
          'Bravo Exclusive Undertaking R960',
          bravoMatter.id,
        ),
      ]);

      await intakeRepo.putQuote(ctxAlpha, {
        ...(baseQuote as unknown as Record<string, unknown>),
        id: 'QT-R960-BARRIER',
        reference: 'QT-2026-R960W',
        status: 'Accepted',
        convertedMatterId: barrieredMatter.id,
        linkedPersonId: null,
        linkedOrganisationId: null,
        linkedEnquiryId: null,
      } as never);

      await evidenceRepo.createArtifact(ctxAlpha, {
        id: 'EV-R960-QUOTE',
        blobKey: 'r960/quote-ev.pdf',
        subjectType: 'quote',
        subjectId: 'QT-R960-BARRIER',
        purpose: 'moa_receipt',
        fileName: 'r960-quote-secret.pdf',
        contentType: 'application/pdf',
        byteSize: 64,
        sha256: 'a'.repeat(64),
        scanStatus: 'clean',
        uploadedByPersonId: 'P-000001',
        uploadedAt: atIso,
      });
      await evidenceRepo.createArtifact(ctxAlpha, {
        id: 'EV-R960-REG',
        blobKey: 'r960/reg-ev.pdf',
        subjectType: 'register',
        subjectId: 'REG-R960-BARRIER',
        purpose: 'cdd',
        fileName: 'r960-reg-secret.pdf',
        contentType: 'application/pdf',
        byteSize: 64,
        sha256: 'b'.repeat(64),
        scanStatus: 'clean',
        uploadedByPersonId: 'P-000001',
        uploadedAt: atIso,
      });

      const auditTs = new Date().toISOString();
      await auditRepo.appendAuditEntries(ctxAlpha, [
        {
          recordType: 'register_record',
          recordId: 'REG-R960-BARRIER',
          action: 'update',
          field: 'R960-BARRIER-REG-MARKER',
          oldValue: null,
          newValue: 'Secret transition comment on barriered register',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'register_record',
          recordId: 'REG-R960-STAFF',
          action: 'update',
          field: 'R960-STAFF-REG-MARKER',
          oldValue: null,
          newValue: 'Secret transition comment on staff register',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'register_record',
          recordId: 'REG-R960-OPEN-CDD',
          action: 'update',
          field: 'R960-OPEN-CDD-MARKER',
          oldValue: null,
          newValue: 'Open CDD status updated',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'register_record',
          recordId: 'REG-R960-MISSING-DELETED',
          action: 'update',
          field: 'R960-MISSING-REG-MARKER',
          oldValue: null,
          newValue: 'Deleted register title leak',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'register_record',
          recordId: 'REG-R960-BRAVO-ONLY',
          action: 'update',
          field: 'R960-CROSS-TENANT-REG-MARKER',
          oldValue: null,
          newValue: 'Tampered Tenant B register reference',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'evidence_artifact',
          recordId: 'EV-R960-QUOTE',
          action: 'create',
          field: 'R960-EV-QUOTE-MARKER',
          oldValue: null,
          newValue: 'Secret quote evidence file',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'evidence_artifact',
          recordId: 'EV-R960-REG',
          action: 'create',
          field: 'R960-EV-REG-MARKER',
          oldValue: null,
          newValue: 'Secret register evidence file',
          byId: 'P-000001',
          at: auditTs,
        },
        {
          recordType: 'evidence_artifact',
          recordId: 'EV-R960-MISSING',
          action: 'create',
          field: 'R960-EV-MISSING-MARKER',
          oldValue: null,
          newValue: 'Deleted evidence file',
          byId: 'P-000001',
          at: auditTs,
        },
      ]);
      await auditRepo.appendAuditEntry(ctxBravo, {
        recordType: 'register_record',
        recordId: 'REG-R960-BRAVO-ONLY',
        action: 'create',
        field: 'R960-BRAVO-REAL-MARKER',
        oldValue: null,
        newValue: 'Bravo Confidential Undertaking R960',
        byId: 'P-000001',
        at: auditTs,
      });

      // Unlisted pureAdmin in Tenant Alpha: (a) barriered reg hidden, open CDD visible,
      // (c) missing reg & missing evidence hidden, (d) Tenant B reg hidden, linked quote/register evidence hidden
      const adminPage = await runWithActor(
        tenantAlpha,
        pureAdmin.id,
        ['admin'],
        () =>
          listFirmAuditEntriesPage(pureAdmin.id, {
            limit: 150,
            tokenRoles: ['admin'],
          }),
      );
      const adminFields = new Set(adminPage.entries.map((e) => e.field));
      expect(adminFields.has('R960-BARRIER-REG-MARKER')).toBe(false);
      expect(adminFields.has('R960-MISSING-REG-MARKER')).toBe(false);
      expect(adminFields.has('R960-CROSS-TENANT-REG-MARKER')).toBe(false);
      expect(adminFields.has('R960-EV-QUOTE-MARKER')).toBe(false);
      expect(adminFields.has('R960-EV-REG-MARKER')).toBe(false);
      expect(adminFields.has('R960-EV-MISSING-MARKER')).toBe(false);
      expect(adminFields.has('R960-BRAVO-REAL-MARKER')).toBe(false);
      expect(adminFields.has('R960-OPEN-CDD-MARKER')).toBe(true);

      // (b) Non-listed admin without restricted-matter oversight hides staff-matter register rows
      // on both the firm audit page and per-record audit while keeping open CDD visible
      const nonRestrPage = await runWithActor(
        tenantAlpha,
        nonRestrictedAdmin.id,
        ['admin'],
        () =>
          listFirmAuditEntriesPage(nonRestrictedAdmin.id, {
            limit: 150,
            tokenRoles: ['admin'],
          }),
      );
      const nonRestrFields = new Set(nonRestrPage.entries.map((e) => e.field));
      expect(nonRestrFields.has('R960-BARRIER-REG-MARKER')).toBe(false);
      expect(nonRestrFields.has('R960-STAFF-REG-MARKER')).toBe(false);
      expect(nonRestrFields.has('R960-OPEN-CDD-MARKER')).toBe(true);
      expect(
        await runWithActor(
          tenantAlpha,
          nonRestrictedAdmin.id,
          ['admin'],
          () =>
            listAuditEntriesForRecord(
              'register_record' as never,
              'REG-R960-STAFF',
              nonRestrictedAdmin.id,
              { tokenRoles: ['admin'] },
            ),
        ),
      ).toEqual([]);

      for (const hiddenTarget of [
        ['register_record', 'REG-R960-BARRIER'],
        ['register_record', 'REG-R960-MISSING-DELETED'],
        ['register_record', 'REG-R960-BRAVO-ONLY'],
        ['evidence_artifact', 'EV-R960-QUOTE'],
        ['evidence_artifact', 'EV-R960-REG'],
        ['evidence_artifact', 'EV-R960-MISSING'],
      ] as const) {
        const perRec = await runWithActor(
          tenantAlpha,
          pureAdmin.id,
          ['admin'],
          () =>
            listAuditEntriesForRecord(
              hiddenTarget[0] as never,
              hiddenTarget[1],
              pureAdmin.id,
              { tokenRoles: ['admin'] },
            ),
        );
        expect(perRec).toEqual([]);
      }

      const openCddPerRec = await runWithActor(
        tenantAlpha,
        pureAdmin.id,
        ['admin'],
        () =>
          listAuditEntriesForRecord(
            'register_record' as never,
            'REG-R960-OPEN-CDD',
            pureAdmin.id,
            { tokenRoles: ['admin'] },
          ),
      );
      expect(openCddPerRec.some((e) => e.field === 'R960-OPEN-CDD-MARKER')).toBe(
        true,
      );

      // Positive control: allow-listed principal P-000001 sees (a), (b), and linked evidence, while (c) & (d) still fail closed
      const p1Page = await runWithActor(
        tenantAlpha,
        'P-000001',
        ['admin', 'partner'],
        () =>
          listFirmAuditEntriesPage('P-000001', {
            limit: 150,
            tokenRoles: ['admin', 'partner'],
          }),
      );
      const p1Fields = new Set(p1Page.entries.map((e) => e.field));
      expect(p1Fields.has('R960-BARRIER-REG-MARKER')).toBe(true);
      expect(p1Fields.has('R960-STAFF-REG-MARKER')).toBe(true);
      expect(p1Fields.has('R960-OPEN-CDD-MARKER')).toBe(true);
      expect(p1Fields.has('R960-EV-QUOTE-MARKER')).toBe(true);
      expect(p1Fields.has('R960-EV-REG-MARKER')).toBe(true);
      expect(p1Fields.has('R960-MISSING-REG-MARKER')).toBe(false);
      expect(p1Fields.has('R960-CROSS-TENANT-REG-MARKER')).toBe(false);
      expect(p1Fields.has('R960-EV-MISSING-MARKER')).toBe(false);
      expect(p1Fields.has('R960-BRAVO-REAL-MARKER')).toBe(false);

      expect(
        (
          await runWithActor(
            tenantAlpha,
            'P-000001',
            ['admin', 'partner'],
            () =>
              listAuditEntriesForRecord(
                'register_record' as never,
                'REG-R960-BARRIER',
                'P-000001',
                { tokenRoles: ['admin', 'partner'] },
              ),
          )
        ).some((e) => e.field === 'R960-BARRIER-REG-MARKER'),
      ).toBe(true);
      expect(
        await runWithActor(
          tenantAlpha,
          'P-000001',
          ['admin', 'partner'],
          () =>
            listAuditEntriesForRecord(
              'register_record' as never,
              'REG-R960-BRAVO-ONLY',
              'P-000001',
              { tokenRoles: ['admin', 'partner'] },
            ),
        ),
      ).toEqual([]);

      // Tenant Bravo sees only its own REG-R960-BRAVO-ONLY row
      setActiveTenantConfigForTesting(bravoRaw, {});
      const bravoPage = await runWithActor(
        tenantBravo,
        'P-000001',
        ['admin', 'partner'],
        () =>
          listFirmAuditEntriesPage('P-000001', {
            limit: 150,
            tokenRoles: ['admin', 'partner'],
          }),
      );
      expect(
        bravoPage.entries.some((e) => e.field === 'R960-BRAVO-REAL-MARKER'),
      ).toBe(true);
      expect(
        bravoPage.entries.some((e) => e.field === 'R960-BARRIER-REG-MARKER'),
      ).toBe(false);

      // Forged tenant claim rejects with TENANCY_FORGERY_DETECTED and exposes zero audit entries
      setActiveTenantConfigForTesting(alphaRaw, {});
      const forgedPage = await runWithActor(
        tenantBravo,
        'P-000001',
        ['admin', 'partner'],
        () => {
          expect(() =>
            resolveDefaultServiceTenantContext(null, 'P-000001'),
          ).toThrow(/TENANCY_FORGERY_DETECTED/);
          return listFirmAuditEntriesPage('P-000001', {
            limit: 50,
            tokenRoles: ['admin', 'partner'],
          });
        },
      );
      expect(forgedPage).toMatchObject({ ok: false, entries: [] });
    } finally {
      setTestEntraSessionOverride(undefined);
      setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
      await barrierRepo.clearTenantData(ctxAlpha).catch(() => undefined);
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});
