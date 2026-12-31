import {
  REGISTER_DOMAIN_ERROR_CODES,
  createRegisterDomainError,
  resolveIsoTimestampToLocalYmd,
  type RegisterRecord,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
} from '@platform/core';
import { isLeaverPerson } from '@/domain/employment';
import { resolvePersonPermissionSet } from '@/domain/rbac';
import type { Matter, Person, Team } from '@/domain/types';
import {
  getAuditRepository,
  getHrAndRbacRepository,
  getMatterRepository,
  getPartyRepository,
  getRegisterRepository,
} from '@/platform/tenantRuntime';
import { hydrateViewerBarrierContext } from './informationBarrierServices';
import { canPersonAccessMatter } from './rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  mapRegisterErrorToDenial,
  registerServiceFailure,
  resolveRegisterActorAndConfig,
  type RegisterServiceDenialOrError,
} from './serviceSupport';

export interface UndertakingEvidenceRefLike {
  readonly blobKey?: unknown;
  readonly sha256?: unknown;
}

/**
 * Verifies server-side that a discharge transition includes at least one clean
 * `undertaking_discharge` evidence artifact belonging strictly to this exact
 * undertaking record and tenant, with matching `blob_key` and `sha256` (S2-05, S2-D8).
 */
export async function verifyUndertakingDischargeEvidenceInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  record: Pick<RegisterRecord, 'id' | 'registerTypeKey'>,
  dischargeEvidenceRefs: unknown,
): Promise<void> {
  if (
    !Array.isArray(dischargeEvidenceRefs) ||
    dischargeEvidenceRefs.length === 0
  ) {
    throw createRegisterDomainError(
      REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
      'At least one clean discharge evidence file is required to discharge an undertaking.',
    );
  }

  const submittedRefs: Array<{ blobKey: string; sha256: string }> = [];
  for (const item of dischargeEvidenceRefs as UndertakingEvidenceRefLike[]) {
    const blobKey = typeof item?.blobKey === 'string' ? item.blobKey.trim() : '';
    const sha256 = typeof item?.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (!blobKey || !sha256) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
        'Each discharge evidence reference must include a valid blobKey and sha256.',
      );
    }
    submittedRefs.push({ blobKey, sha256 });
  }

  const rowsRes = await tx.query<{
    tenant_id: string;
    blob_key: string;
    sha256: string;
    purpose: string;
    scan_status: string;
    subject_type: string;
    subject_id: string;
  }>(
    `SELECT tenant_id, blob_key, sha256, purpose, scan_status, subject_type, subject_id
       FROM public.evidence_artifacts
      WHERE tenant_id = $1
        AND subject_type = 'register'
        AND subject_id = $2
        AND purpose = 'undertaking_discharge'
        AND scan_status = 'clean'`,
    [ctx.tenantId, record.id],
  );

  const validByBlobKey = new Map<string, string>();
  for (const row of rowsRes.rows) {
    if (row.tenant_id !== ctx.tenantId) {
      const err = new Error(
        'TENANCY_FORGERY_DETECTED: Cross-tenant evidence artifact row encountered.',
      ) as Error & { code?: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    validByBlobKey.set(row.blob_key, row.sha256.toLowerCase());
  }

  for (const ref of submittedRefs) {
    const storedSha = validByBlobKey.get(ref.blobKey);
    if (!storedSha || storedSha !== ref.sha256) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
        'Submitted discharge evidence file does not belong to this undertaking, has the wrong purpose, or has not passed virus scanning.',
      );
    }
  }
}

/**
 * When an `overdue` undertaking's `due_at` is edited forward to today or a future
 * date in the tenant timezone, determines whether it returns to `'varied'` (when
 * its latest transition into `'overdue'` came from `'varied'`) or `'open'` (R1071).
 * Allowed even on a closed matter because it is not a `reopen`.
 */
export async function resolveUndertakingForwardDueDateStatusInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  record: Pick<RegisterRecord, 'id' | 'registerTypeKey' | 'status'>,
  newDueAt: string | null | undefined,
  timeZone: string,
  localDateYmd: string,
): Promise<'varied' | 'open' | null> {
  if (record.registerTypeKey !== 'undertaking' || record.status !== 'overdue') {
    return null;
  }
  if (!newDueAt) {
    return null;
  }
  const newDueLocalYmd = resolveIsoTimestampToLocalYmd(newDueAt, timeZone);
  if (newDueLocalYmd < localDateYmd) {
    return null;
  }
  const trRes = await tx.query<{ from_status: string }>(
    `SELECT from_status
       FROM public.register_transitions
      WHERE tenant_id = $1
        AND register_record_id = $2
        AND to_status = 'overdue'
      ORDER BY transitioned_at DESC, id DESC
      LIMIT 1`,
    [ctx.tenantId, record.id],
  );
  return trRes.rows[0]?.from_status === 'varied' ? 'varied' : 'open';
}

/**
 * Transfers an undertaking's `owner_id` to an active employee who holds
 * `undertaking:manage` and can access the linked matter (if any).
 * Allowed on closed, archived, or aborted matters (R1066).
 */
export async function transferUndertakingOwnerService(
  input: {
    recordId: string;
    newOwnerId: string;
    expectedRowVersion?: number;
    reason?: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{ ok: true; record: RegisterRecord } | RegisterServiceDenialOrError> {
  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);

    if (!permSet.permissions.has('undertaking:manage')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'Missing required permission "undertaking:manage" to transfer an undertaking.',
      );
    }

    const recordId = input.recordId?.trim() || '';
    const newOwnerId = input.newOwnerId?.trim() || '';
    if (!recordId || !newOwnerId) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'recordId and newOwnerId are required.',
      );
    }

    const registerRepo = getRegisterRepository();
    const partyRepo = getPartyRepository();
    const hrRepo = getHrAndRbacRepository();
    const matterRepo = getMatterRepository();

    const hasRestrictedMatterAccess = permSet.permissions.has('matter:restricted:access');
    const canViewCdd = permSet.permissions.has('cdd:view');
    const existingPre = await registerRepo.getRegisterRecordById(ctx, recordId, {
      viewerId: actor.id,
      hasRestrictedMatterAccess,
      canViewCdd,
    });
    if (!existingPre || existingPre.registerTypeKey !== 'undertaking') {
      return registerServiceFailure('NOT_FOUND', 'Undertaking record was not found.');
    }

    const preMatter = existingPre.matterId
      ? await matterRepo.getMatterById<Matter>(ctx, existingPre.matterId, {
          viewerId: actor.id,
          hasRestrictedMatterAccess,
        })
      : null;

    if (existingPre.matterId) {
      const actorBarrierCtx = await hydrateViewerBarrierContext(ctx, actor.id, [
        existingPre.matterId,
      ]);
      if (
        !preMatter ||
        !canPersonAccessMatter(
          preMatter,
          actor.id,
          actor,
          { allPeople: people, teams, config: { rbac: rbacConfig } },
          actorBarrierCtx,
        )
      ) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Undertaking record was not found.',
        );
      }
    }

    const allPeople = await partyRepo.listAllPeople<Person>(ctx);
    const allTeams = await hrRepo.listAllTeams<Team>(ctx);
    const effectiveRbac = await loadEffectiveTenantRbacConfig(ctx, undefined, tenantCfg);
    const incomingOwner = allPeople.find((p) => p.id === newOwnerId);
    if (!incomingOwner || incomingOwner.mergedIntoId || isLeaverPerson(incomingOwner)) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'The incoming owner must be an active employee.',
      );
    }

    const incomingPerms = resolvePersonPermissionSet(incomingOwner, {
      allPeople,
      teams: allTeams,
      config: { ...tenantCfg, rbac: effectiveRbac },
      context: ctx,
    });
    if (!incomingPerms.permissions.has('undertaking:manage')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'The incoming owner must hold the "undertaking:manage" permission.',
      );
    }

    if (existingPre.matterId && preMatter) {
      const incomingBarrierCtx = await hydrateViewerBarrierContext(ctx, incomingOwner.id, [
        existingPre.matterId,
      ]);
      if (
        !canPersonAccessMatter(
          preMatter,
          incomingOwner.id,
          incomingOwner,
          { allPeople, teams: allTeams, config: { rbac: effectiveRbac } },
          incomingBarrierCtx,
        )
      ) {
        return registerServiceFailure(
          'FORBIDDEN',
          'The incoming owner cannot take over this undertaking because they cannot access the linked matter.',
        );
      }
    }

    void hasRestrictedMatterAccess;

    const updatedRecord = await registerRepo.withTenantTransaction(ctx, async (tx) => {
      const { previousRecord, updatedRecord: updated } =
        await registerRepo.updateRegisterRecordOwnerInTx(tx, ctx, {
          recordId: existingPre.id,
          newOwnerId: incomingOwner.id,
          expectedRowVersion: input.expectedRowVersion,
          updatedById: actor.id,
        });
      const nowIso = new Date().toISOString();
      await getAuditRepository().appendAuditEntriesInTx(tx, ctx, [
        {
          recordType: 'register_record',
          recordId: updated.id,
          action: 'update',
          field: 'Undertaking owner transferred',
          oldValue: previousRecord.ownerId,
          newValue: updated.ownerId,
          byId: actor.id,
          at: nowIso,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        },
      ]);
      return updated;
    });

    return { ok: true, record: updatedRecord };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}
