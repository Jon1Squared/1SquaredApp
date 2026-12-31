import type { TenantContext, TenantSqlClient } from '@platform/core';
import { findMatterTypeKeyDateConfig } from '@/domain/keyDates';
import type { KeyDatesConfig } from '@/domain/keyDates.types';
import type { ChoiceValue, Matter } from '@/domain/types';
import {
  isClosedArchivedOrAbortedMatterStatus,
  isCompletedMatterStatus,
  validateMatterClosureDate,
} from '@/domain/workTypeConfig';
import {
  getKeyDateRepository,
  getRegisterRepository,
} from '@/platform/tenantRuntime';

export const MATTER_CLOSURE_BLOCKED_CODE = 'MATTER_CLOSURE_BLOCKED';
export const MATTER_CLOSED_MUTATION_FORBIDDEN_CODE =
  'MATTER_CLOSED_MUTATION_FORBIDDEN' as const;

export const MATTER_CLOSED_MUTATION_FORBIDDEN_MESSAGE =
  'This matter is closed, archived, or aborted and cannot accept new or reopened key dates or undertakings.';

export const HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE =
  'This matter cannot be closed because an item you cannot view is still open. Contact Risk & Compliance or the supervising partner.';

export const HIDDEN_ADDITIONAL_CLOSURE_BLOCKER_SENTENCE =
  ' Another item you cannot view is also still open. Contact Risk & Compliance or the supervising partner.';

export function createMatterClosedMutationError(
  message = MATTER_CLOSED_MUTATION_FORBIDDEN_MESSAGE,
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = MATTER_CLOSED_MUTATION_FORBIDDEN_CODE;
  return err;
}

export interface MatterClosureValidationFailure {
  readonly matter: null;
  readonly code: string;
  readonly message: string;
  readonly errors: Record<string, string>;
  readonly logMeta?: {
    readonly reason: 'hidden_open_item' | 'visible_open_items' | 'visible_and_hidden_open_items' | 'invalid_closure_date';
    readonly hasVisibleBlockers: boolean;
    readonly hasHiddenBlockers: boolean;
  };
}

/**
 * Locks a matter row FOR UPDATE first (matching closure lock order) and refuses
 * mutations on closed, archived, or aborted matters (S2-05).
 */
export async function lockMatterAndAssertNotClosedInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  matterId: string,
  dbValues: readonly Pick<ChoiceValue, 'id' | 'listKey' | 'systemKey'>[],
): Promise<{ exists: boolean; matterStatusId: string | null }> {
  const res = await tx.query<{
    tenant_id: string;
    id: string;
    status_id: string | null;
  }>(
    `SELECT tenant_id, id, status_id
       FROM public.matters
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [ctx.tenantId, matterId],
  );
  const row = res.rows[0];
  if (!row) {
    return { exists: false, matterStatusId: null };
  }
  if (row.tenant_id !== ctx.tenantId) {
    const err = new Error(
      'TENANCY_FORGERY_DETECTED: Cross-tenant matter row encountered during closure lock.',
    ) as Error & { code?: string };
    err.code = 'TENANCY_FORGERY_DETECTED';
    throw err;
  }
  if (isClosedArchivedOrAbortedMatterStatus(row.status_id, dbValues)) {
    throw createMatterClosedMutationError();
  }
  return { exists: true, matterStatusId: row.status_id };
}

/**
 * Locks a matter row FOR UPDATE first (matching closure lock order) and returns
 * whether the matter is closed, archived, or aborted WITHOUT throwing, so callers
 * can check actor access before revealing closed status (S2-05, R1098).
 */
export async function lockMatterAndReadClosedStatusUsingTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  matterId: string | null | undefined,
): Promise<{ exists: boolean; matterStatusId: string | null; isClosed: boolean }> {
  if (!matterId || !matterId.trim()) {
    return { exists: false, matterStatusId: null, isClosed: false };
  }
  const statusRes = await tx.query<{
    id: string;
    list_key: string;
    metadata_json: Record<string, unknown> | null;
  }>(
    `SELECT id, list_key, metadata_json
       FROM public.choice_values
      WHERE tenant_id = $1
        AND list_key = 'matter_status'`,
    [ctx.tenantId],
  );
  const dbValues: Array<Pick<ChoiceValue, 'id' | 'listKey' | 'systemKey'>> =
    statusRes.rows.map((r) => ({
      id: r.id,
      listKey: r.list_key as ChoiceValue['listKey'],
      systemKey:
        r.metadata_json && typeof r.metadata_json.systemKey === 'string'
          ? r.metadata_json.systemKey
          : undefined,
    }));
  const res = await tx.query<{
    tenant_id: string;
    id: string;
    status_id: string | null;
  }>(
    `SELECT tenant_id, id, status_id
       FROM public.matters
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [ctx.tenantId, matterId.trim()],
  );
  const row = res.rows[0];
  if (!row) {
    return { exists: false, matterStatusId: null, isClosed: false };
  }
  if (row.tenant_id !== ctx.tenantId) {
    const err = new Error(
      'TENANCY_FORGERY_DETECTED: Cross-tenant matter row encountered during closure lock.',
    ) as Error & { code?: string };
    err.code = 'TENANCY_FORGERY_DETECTED';
    throw err;
  }
  return {
    exists: true,
    matterStatusId: row.status_id,
    isClosed: isClosedArchivedOrAbortedMatterStatus(row.status_id, dbValues),
  };
}

/**
 * Convenience wrapper that loads `matter_status` rows on the active `tx` (zero nested
 * connections) before calling `lockMatterAndAssertNotClosedInTx`.
 */
export async function lockMatterAndAssertNotClosedUsingTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  matterId: string | null | undefined,
): Promise<{ exists: boolean; matterStatusId: string | null }> {
  if (!matterId || !matterId.trim()) {
    return { exists: false, matterStatusId: null };
  }
  const statusRes = await tx.query<{
    id: string;
    list_key: string;
    metadata_json: Record<string, unknown> | null;
  }>(
    `SELECT id, list_key, metadata_json
       FROM public.choice_values
      WHERE tenant_id = $1
        AND list_key = 'matter_status'`,
    [ctx.tenantId],
  );
  const dbValues: Array<Pick<ChoiceValue, 'id' | 'listKey' | 'systemKey'>> =
    statusRes.rows.map((r) => ({
      id: r.id,
      listKey: r.list_key as ChoiceValue['listKey'],
      systemKey:
        r.metadata_json && typeof r.metadata_json.systemKey === 'string'
          ? r.metadata_json.systemKey
          : undefined,
    }));
  return lockMatterAndAssertNotClosedInTx(tx, ctx, matterId.trim(), dbValues);
}

/**
 * Unified server-side closure precondition validator run inside an active transaction
 * AFTER `SELECT ... FROM public.matters ... FOR UPDATE` (S2-05, R957).
 *
 * Rules:
 * - Runs open key-date and open undertaking checks ONLY when transitioning INTO a closed-like
 *   state (`closed`, `archived`, or `aborted`). Edits to already-closed matters and
 *   `Closed -> Archived` stay permitted.
 * - Respects `kdConfig.enabled` and per-matter-type `blockClosureWithOpenDates`.
 * - Produces byte-identical error code, message, errors map, and log metadata whether a
 *   hidden blocker is a key date or an undertaking.
 */
export async function validateMatterClosurePreconditionsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly viewerId: string;
  readonly prevMatter:
    | Pick<Matter, 'id' | 'matterStatusId' | 'openedAt' | 'closedAt'>
    | null
    | undefined;
  readonly nextStatusId: string;
  readonly nextOpenedAt: string | null | undefined;
  readonly rawClosedAt: unknown;
  readonly matterTypeId: string;
  readonly isDraftSave: boolean;
  readonly values: readonly ChoiceValue[];
  readonly tenantTodayIso: string;
  readonly timeZone: string;
  readonly hasRestrictedMatterAccess: boolean;
  readonly canViewCdd?: boolean;
  readonly canBypassEmployeeCddVisibility?: boolean;
  readonly kdConfig: KeyDatesConfig;
}): Promise<
  | { ok: false; failure: MatterClosureValidationFailure }
  | { ok: true; validatedClosedAtInput?: string }
> {
  const {
    tx,
    ctx,
    viewerId,
    prevMatter,
    nextStatusId,
    nextOpenedAt,
    rawClosedAt,
    matterTypeId,
    isDraftSave,
    values,
    tenantTodayIso,
    timeZone,
    hasRestrictedMatterAccess,
    canViewCdd = false,
    canBypassEmployeeCddVisibility = false,
    kdConfig,
  } = params;

  const wasClosedLike = prevMatter
    ? isClosedArchivedOrAbortedMatterStatus(prevMatter.matterStatusId, values)
    : false;
  const isClosedLikeNow = isClosedArchivedOrAbortedMatterStatus(nextStatusId, values);
  const isTransitioningIntoClosed = !wasClosedLike && isClosedLikeNow;

  const trimmedInputClosedAt =
    typeof rawClosedAt === 'string' ? rawClosedAt.trim() : '';

  if (isTransitioningIntoClosed && prevMatter && !isDraftSave) {
    const mtConfig = findMatterTypeKeyDateConfig(kdConfig, matterTypeId);
    const shouldCheckKeyDates =
      Boolean(kdConfig.enabled) && (mtConfig?.blockClosureWithOpenDates ?? true);

    const keyDateResult = shouldCheckKeyDates
      ? await getKeyDateRepository().countOpenKeyDatesForMatterInTx(
          tx,
          ctx,
          prevMatter.id,
          viewerId,
          { hasRestrictedMatterAccess },
        )
      : { totalOpen: 0, visibleOpenItems: [], hasHiddenOpen: false };

    const undertakingResult =
      await getRegisterRepository().countOpenUndertakingsForMatterInTx(
        tx,
        ctx,
        prevMatter.id,
        viewerId,
        {
          hasRestrictedMatterAccess,
          canViewCdd,
          canBypassEmployeeCddVisibility,
        },
      );

    const visibleKds = keyDateResult.visibleOpenItems;
    const visibleUnds = undertakingResult.visibleOpenItems;
    const hasHiddenOpen =
      keyDateResult.hasHiddenOpen || undertakingResult.hasHiddenOpen;

    if (visibleKds.length > 0 || visibleUnds.length > 0 || hasHiddenOpen) {
      // Hidden-only blocker: MUST be identical regardless of whether the hidden item is a key date or undertaking.
      if (visibleKds.length === 0 && visibleUnds.length === 0 && hasHiddenOpen) {
        return {
          ok: false,
          failure: {
            matter: null,
            code: MATTER_CLOSURE_BLOCKED_CODE,
            message: HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE,
            errors: { closure: HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE },
            logMeta: {
              reason: 'hidden_open_item',
              hasVisibleBlockers: false,
              hasHiddenBlockers: true,
            },
          },
        };
      }

      // Preserve existing OPEN_KEY_DATES_BLOCK_CLOSURE code only when there are NO hidden blockers and NO undertakings.
      if (!hasHiddenOpen && visibleKds.length > 0 && visibleUnds.length === 0) {
        const msg = `Cannot close matter while ${visibleKds.length} key date(s) remain open (${visibleKds.map((d) => `${d.title} [${d.status}]`).join(', ')}). Resolve them as met, missed, or waived first.`;
        return {
          ok: false,
          failure: {
            matter: null,
            code: 'OPEN_KEY_DATES_BLOCK_CLOSURE',
            message: `OPEN_KEY_DATES_BLOCK_CLOSURE: ${msg}`,
            errors: { keyDates: msg },
            logMeta: {
              reason: 'visible_open_items',
              hasVisibleBlockers: true,
              hasHiddenBlockers: false,
            },
          },
        };
      }

      const parts: string[] = [];
      const errors: Record<string, string> = {};
      if (visibleKds.length > 0) {
        const kdMsg = `${visibleKds.length} key date(s) remain open (${visibleKds.map((d) => `${d.title} [${d.status}]`).join(', ')}). Resolve them as met, missed, or waived first.`;
        parts.push(kdMsg);
        errors.keyDates = kdMsg;
      }
      if (visibleUnds.length > 0) {
        const undMsg = `${visibleUnds.length} undertaking(s) remain open (${visibleUnds.map((u) => `${u.reference} ${u.title} [${u.status}]`).join(', ')}). Discharge or cancel them first.`;
        parts.push(undMsg);
        errors.undertakings = undMsg;
      }
      let message = `Cannot close matter while ${parts.join(' ')}`;
      if (hasHiddenOpen) {
        message += HIDDEN_ADDITIONAL_CLOSURE_BLOCKER_SENTENCE;
      }
      errors.closure = message;
      return {
        ok: false,
        failure: {
          matter: null,
          code: MATTER_CLOSURE_BLOCKED_CODE,
          message,
          errors,
          logMeta: {
            reason: hasHiddenOpen
              ? 'visible_and_hidden_open_items'
              : 'visible_open_items',
            hasVisibleBlockers: true,
            hasHiddenBlockers: hasHiddenOpen,
          },
        },
      };
    }
  }

  if (isTransitioningIntoClosed) {
    const dateCheck = validateMatterClosureDate({
      rawClosedAt: rawClosedAt as string | null | undefined,
      openedAt: prevMatter?.openedAt || nextOpenedAt,
      tenantTodayIso,
      timeZone,
    });
    if (!dateCheck.ok) {
      return {
        ok: false,
        failure: {
          matter: null,
          code: dateCheck.code,
          message: dateCheck.message,
          errors: { closedAt: dateCheck.message },
          logMeta: {
            reason: 'invalid_closure_date',
            hasVisibleBlockers: false,
            hasHiddenBlockers: false,
          },
        },
      };
    }
    return { ok: true, validatedClosedAtInput: dateCheck.closedAt };
  }

  if (!isClosedLikeNow) {
    if (trimmedInputClosedAt) {
      const msg =
        'INVALID_CLOSURE_DATE: Closure date may only be supplied when closing a matter.';
      return {
        ok: false,
        failure: {
          matter: null,
          code: 'INVALID_CLOSURE_DATE',
          message: msg,
          errors: { closedAt: msg },
          logMeta: {
            reason: 'invalid_closure_date',
            hasVisibleBlockers: false,
            hasHiddenBlockers: false,
          },
        },
      };
    }
    return { ok: true };
  }

  const existingClosedIso = (prevMatter?.closedAt ?? '').trim().slice(0, 10);
  if (trimmedInputClosedAt && trimmedInputClosedAt.slice(0, 10) !== existingClosedIso) {
    const msg =
      'INVALID_CLOSURE_DATE: Cannot change the closure date of an already-closed matter; reopen it first.';
    return {
      ok: false,
      failure: {
        matter: null,
        code: 'INVALID_CLOSURE_DATE',
        message: msg,
        errors: { closedAt: msg },
        logMeta: {
          reason: 'invalid_closure_date',
          hasVisibleBlockers: false,
          hasHiddenBlockers: false,
        },
      },
    };
  }
  return { ok: true };
}

export interface MatterOpenBlockersBannerSummary {
  readonly visibleOpenCount: number;
  readonly hasHiddenOpen: boolean;
}

/**
 * Loads non-blocking banner summary for `Completed` and already-closed/archived/aborted matters.
 * Never reveals hidden counts, titles, or item types.
 */
export async function loadMatterOpenBlockersSummaryForBanner(params: {
  readonly ctx: TenantContext;
  readonly matter: Pick<Matter, 'id' | 'matterStatusId' | 'matterTypeId' | 'practiceAreaId'>;
  readonly viewerId: string;
  readonly values: readonly ChoiceValue[];
  readonly kdConfig: KeyDatesConfig;
  readonly hasRestrictedMatterAccess: boolean;
  readonly canViewCdd?: boolean;
  readonly canBypassEmployeeCddVisibility?: boolean;
}): Promise<MatterOpenBlockersBannerSummary> {
  const {
    ctx,
    matter,
    viewerId,
    values,
    kdConfig,
    hasRestrictedMatterAccess,
    canViewCdd = false,
    canBypassEmployeeCddVisibility = false,
  } = params;

  const showBanner =
    isCompletedMatterStatus(matter.matterStatusId, values) ||
    isClosedArchivedOrAbortedMatterStatus(matter.matterStatusId, values);
  if (!showBanner) {
    return { visibleOpenCount: 0, hasHiddenOpen: false };
  }

  const matterTypeId = matter.matterTypeId || matter.practiceAreaId;
  const mtConfig = findMatterTypeKeyDateConfig(kdConfig, matterTypeId);
  const checkKds =
    Boolean(kdConfig.enabled) && (mtConfig?.blockClosureWithOpenDates ?? true);

  const [kdRes, undRes] = await Promise.all([
    checkKds
      ? getKeyDateRepository().withTenantReadTransaction(ctx, (tx) =>
          getKeyDateRepository().countOpenKeyDatesForMatterInTx(
            tx,
            ctx,
            matter.id,
            viewerId,
            { hasRestrictedMatterAccess },
          ),
        )
      : Promise.resolve({ totalOpen: 0, visibleOpenItems: [], hasHiddenOpen: false }),
    getRegisterRepository().countOpenUndertakingsForMatter(
      ctx,
      matter.id,
      viewerId,
      {
        hasRestrictedMatterAccess,
        canViewCdd,
        canBypassEmployeeCddVisibility,
      },
    ),
  ]);

  return {
    visibleOpenCount: kdRes.visibleOpenItems.length + undRes.visibleOpenItems.length,
    hasHiddenOpen: kdRes.hasHiddenOpen || undRes.hasHiddenOpen,
  };
}
