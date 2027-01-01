import 'server-only';

/**
 * Post-Commit Key-Date Outlook Calendar Synchronisation & Config Helpers
 * (`src/server/keyDateCalendarSyncService.ts`).
 *
 * Extracted leaf module (`S1-14`) shared by `services.ts` and `informationBarrierServices.ts`
 * so creating, modifying, or lifting a matter barrier immediately disables calendar sync and
 * removes already-synced Outlook events (`#35`). Must never import `./services`.
 */

import { randomUUID } from 'node:crypto';
import {
  validateKeyDatesConfig,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
} from '@platform/core';
import {
  getInformationBarrierRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import { resolveDefaultServiceTenantContext } from './serviceSupport';
import {
  ManagedIdentityGraphCalendarAdapter,
  sanitizeCalendarSyncError,
  syncKeyDateToOutlookCalendar,
  type GraphCalendarAdapter,
} from '@/domain/keyDateCalendarSync';
import { evaluateMatterKeyDateOpeningGate } from '@/domain/keyDates';
import {
  formatMissingRequiredKeyDatesMessage,
  createOpeningGateKeyDatesRollbackError,
} from '@/domain/openingGate';
import type {
  KeyDate,
  KeyDateCalendarSync,
  KeyDatesConfig,
} from '@/domain/keyDates.types';
import type { Enquiry, Matter } from '@/domain/types';

export const CALENDAR_SYNC_WARNING_MESSAGE =
  'Key date changes were saved, but Outlook calendar synchronisation failed and is queued for retry (see Compliance exceptions).';

export async function getKeyDatesConfig(
  storeOrOptions?:
    | { lists: unknown }
    | {
        ctx?: TenantContext;
        userId?: string;
        tenantConfig?: TenantConfiguration;
      },
): Promise<KeyDatesConfig> {
  const isOptionsObj =
    Boolean(storeOrOptions) &&
    typeof storeOrOptions === 'object' &&
    !('lists' in (storeOrOptions as Record<string, unknown>));
  const opts = isOptionsObj
    ? (storeOrOptions as {
        ctx?: TenantContext;
        userId?: string;
        tenantConfig?: TenantConfiguration;
      })
    : undefined;

  const ctx =
    opts?.ctx ?? resolveDefaultServiceTenantContext(null, opts?.userId);
  const tenantConfig = resolveVerifiedTenantConfiguration(
    ctx,
    opts?.tenantConfig,
  );
  const override = await getKeyDateRepository().getKeyDatesTenantConfig(ctx);
  const raw = override ?? tenantConfig.keyDates ?? { enabled: false };
  return validateKeyDatesConfig(raw) as unknown as KeyDatesConfig;
}

export async function runPostCommitKeyDateCalendarSync(params: {
  ctx: TenantContext;
  config?: KeyDatesConfig;
  tenantConfig?: TenantConfiguration;
  nowIso: string;
  existingSyncs?: KeyDateCalendarSync[];
  items: Array<{
    keyDate: KeyDate;
    matter: Matter | null;
    enquiry: Enquiry | null;
  }>;
  adapter?: GraphCalendarAdapter;
  leaseTtlMs?: number;
  hasRestrictedMatterAccess?: boolean;
}): Promise<{ calendarSyncWarning?: string }> {
  if (params.items.length === 0) return {};
  const keyDateRepo = getKeyDateRepository();
  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const barrierRepo = getInformationBarrierRepository();
  const uniqueKeyDateIds = Array.from(
    new Set(params.items.map((item) => item.keyDate.id)),
  );
  const leaseTtlMs = params.leaseTtlMs ?? 30_000;
  const failures: Array<{
    keyDateId: string;
    attempts: number;
    error: string;
  }> = [];
  const adapterIsConfigured =
    Boolean(params.adapter) &&
    !(
      params.adapter instanceof ManagedIdentityGraphCalendarAdapter &&
      !params.adapter.isConfigured
    );
  const deleteDisplacedEvents = async (
    events: ReadonlyArray<{ target: string; eventId: string }>,
  ): Promise<void> => {
    if (!adapterIsConfigured || !params.adapter || events.length === 0) return;
    for (const ext of events) {
      try {
        await params.adapter.deleteEvent({
          target: ext.target,
          eventId: ext.eventId,
        });
      } catch {
        // Best-effort cleanup of displaced external calendar events after lease loss or skew
      }
    }
  };

  for (const keyDateId of uniqueKeyDateIds) {
    const maxAttempts = 3;
    const myLeaseToken = randomUUID();
    let completed = false;
    const observedExternalEvents: Array<{ target: string; eventId: string }> =
      [];

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let claimedLeaseInTx1 = false;
      try {
        let tx1:
          | {
              latestKd: KeyDate;
              latestSync: KeyDateCalendarSync;
              latestMatter: Matter | null;
              latestEnquiry: Enquiry | null;
              latestConfig: KeyDatesConfig;
              hasActiveBarrier: boolean;
            }
          | null = null;
        let skippedByActiveLease = false;

        for (let leaseWait = 0; leaseWait <= 2; leaseWait += 1) {
          const claimAttempt = await keyDateRepo.withTenantTransaction(
            params.ctx,
            async () => {
              const { keyDate: latestKd, calendarSync: latestSync } =
                await keyDateRepo.readKeyDateAndCalendarSyncForUpdate(
                  params.ctx,
                  keyDateId,
                  {
                    hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
                  },
                );
              if (!latestKd) {
                return { status: 'missing' as const };
              }
              const nowMs = Date.now();
              const activeOtherLease =
                latestSync?.state === 'syncing' &&
                Boolean(latestSync.leaseToken) &&
                latestSync.leaseToken !== myLeaseToken &&
                Boolean(latestSync.leaseExpiresAt) &&
                Date.parse(latestSync.leaseExpiresAt!) > nowMs;
              if (activeOtherLease) {
                return { status: 'busy' as const };
              }

              const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
              const claimedSync: KeyDateCalendarSync = {
                keyDateId,
                state: 'syncing',
                externalEvents: latestSync?.externalEvents ?? [],
                ...(latestSync?.lastSyncedAt
                  ? { lastSyncedAt: latestSync.lastSyncedAt }
                  : {}),
                ...(latestSync?.lastError
                  ? { lastError: latestSync.lastError }
                  : {}),
                attempts: latestSync?.attempts ?? 0,
                leaseToken: myLeaseToken,
                leaseExpiresAt,
              };
              const savedClaim = await keyDateRepo.putCalendarSync(
                params.ctx,
                claimedSync,
                {
                  hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
                },
              );

              const [
                latestMatter,
                latestEnquiry,
                latestConfig,
                activeBarriersMap,
              ] = await Promise.all([
                latestKd.matterId
                  ? matterRepo.getMatterById<Matter>(
                      params.ctx,
                      latestKd.matterId,
                      { includeRestricted: true },
                    )
                  : Promise.resolve(null),
                latestKd.enquiryId
                  ? intakeRepo.getEnquiryById<Enquiry>(
                      params.ctx,
                      latestKd.enquiryId,
                      { includeRestricted: true },
                    )
                  : Promise.resolve(null),
                getKeyDatesConfig({
                  ctx: params.ctx,
                  tenantConfig: params.tenantConfig,
                }),
                latestKd.matterId
                  ? barrierRepo.listActiveBarriersForMatterIds(params.ctx, [
                      latestKd.matterId,
                    ])
                  : Promise.resolve(new Map()),
              ]);
              const hasActiveBarrier = Boolean(
                latestKd.matterId &&
                  (activeBarriersMap.get(latestKd.matterId)?.length ?? 0) > 0,
              );
              return {
                status: 'claimed' as const,
                latestKd,
                latestSync: savedClaim,
                latestMatter: latestMatter ?? null,
                latestEnquiry: latestEnquiry ?? null,
                latestConfig,
                hasActiveBarrier,
              };
            },
          );

          if (claimAttempt.status === 'missing') {
            completed = true;
            break;
          }
          if (claimAttempt.status === 'busy') {
            if (leaseWait < 2) {
              await new Promise((r) => setTimeout(r, 25));
              continue;
            }
            skippedByActiveLease = true;
            completed = true;
            break;
          }
          tx1 = claimAttempt;
          claimedLeaseInTx1 = true;
          break;
        }

        if (skippedByActiveLease || !tx1) {
          completed = true;
          break;
        }

        const observedVersion = tx1.latestKd.version;
        const baseSync: KeyDateCalendarSync = structuredClone(tx1.latestSync);
        if (observedExternalEvents.length > 0) {
          const mergedMap = new Map(
            baseSync.externalEvents.map((e) => [e.target, e.eventId]),
          );
          for (const ext of observedExternalEvents) {
            if (!mergedMap.has(ext.target)) {
              mergedMap.set(ext.target, ext.eventId);
            }
          }
          baseSync.externalEvents = Array.from(mergedMap.entries()).map(
            ([target, eventId]) => ({ target, eventId }),
          );
        }

        let updatedSync: KeyDateCalendarSync;
        try {
          const workingSyncs = [baseSync];
          updatedSync = await syncKeyDateToOutlookCalendar({
            keyDate: tx1.latestKd,
            config: tx1.latestConfig,
            matter: tx1.latestMatter,
            enquiry: tx1.latestEnquiry,
            hasActiveBarrier: tx1.hasActiveBarrier,
            calendarSyncs: workingSyncs,
            ...(params.adapter ? { adapter: params.adapter } : {}),
            nowIso: params.nowIso,
          });
        } catch (graphErr) {
          updatedSync = {
            ...baseSync,
            state: 'failed',
            lastError: sanitizeCalendarSyncError(graphErr),
            attempts: (baseSync.attempts ?? 0) + 1,
          };
        }

        for (const ext of updatedSync.externalEvents) {
          if (
            !observedExternalEvents.some(
              (e) => e.target === ext.target && e.eventId === ext.eventId,
            )
          ) {
            observedExternalEvents.push(ext);
          }
        }

        const tx2Result = await keyDateRepo.withTenantTransaction(
          params.ctx,
          async () => {
            const { keyDate: recheckedKd, calendarSync: currentDbSync } =
              await keyDateRepo.readKeyDateAndCalendarSyncForUpdate(
                params.ctx,
                keyDateId,
                {
                  hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
                },
              );
            if (!recheckedKd) {
              return {
                action: 'done' as const,
                displacedEvents: updatedSync.externalEvents,
              };
            }

            if (currentDbSync?.leaseToken !== myLeaseToken) {
              const displacedEvents = updatedSync.externalEvents.filter(
                (ext) =>
                  !currentDbSync?.externalEvents.some(
                    (c) => c.target === ext.target && c.eventId === ext.eventId,
                  ),
              );
              return {
                action: 'done' as const,
                finalSync: currentDbSync ?? undefined,
                displacedEvents,
              };
            }

            if (recheckedKd.version === observedVersion) {
              const committedSync: KeyDateCalendarSync = {
                keyDateId: updatedSync.keyDateId,
                state: updatedSync.state,
                externalEvents: updatedSync.externalEvents,
                ...(updatedSync.lastSyncedAt
                  ? { lastSyncedAt: updatedSync.lastSyncedAt }
                  : {}),
                ...(updatedSync.lastError
                  ? { lastError: updatedSync.lastError }
                  : {}),
                attempts: updatedSync.attempts,
              };
              await keyDateRepo.putCalendarSync(params.ctx, committedSync, {
                hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
              });
              return {
                action: 'done' as const,
                finalSync: committedSync,
                displacedEvents: [] as Array<{
                  target: string;
                  eventId: string;
                }>,
              };
            }

            const mergedByTarget = new Map(
              (currentDbSync?.externalEvents ?? []).map((e) => [
                e.target,
                e.eventId,
              ]),
            );
            const displacedEvents: Array<{ target: string; eventId: string }> =
              [];
            for (const ext of updatedSync.externalEvents) {
              const existingWinner = mergedByTarget.get(ext.target);
              if (!existingWinner) {
                mergedByTarget.set(ext.target, ext.eventId);
              } else if (existingWinner !== ext.eventId) {
                displacedEvents.push(ext);
              }
            }
            const mergedEvents = Array.from(mergedByTarget.entries()).map(
              ([target, eventId]) => ({ target, eventId }),
            );
            const isFinalAttempt = attempt >= maxAttempts;
            const skewedSync: KeyDateCalendarSync = {
              keyDateId,
              state: isFinalAttempt ? 'failed' : 'syncing',
              externalEvents: mergedEvents,
              ...(currentDbSync?.lastSyncedAt
                ? { lastSyncedAt: currentDbSync.lastSyncedAt }
                : {}),
              ...(isFinalAttempt
                ? { lastError: 'CONCURRENT_CALENDAR_SYNC_VERSION_SKEW' }
                : currentDbSync?.lastError
                  ? { lastError: currentDbSync.lastError }
                  : {}),
              attempts: Math.max(
                currentDbSync?.attempts ?? 0,
                updatedSync.attempts ?? 0,
              ),
              ...(isFinalAttempt
                ? {}
                : {
                    leaseToken: myLeaseToken,
                    leaseExpiresAt: new Date(
                      Date.now() + leaseTtlMs,
                    ).toISOString(),
                  }),
            };
            await keyDateRepo.putCalendarSync(params.ctx, skewedSync, {
              hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
            });
            return {
              action: isFinalAttempt
                ? ('failed' as const)
                : ('retry' as const),
              finalSync: skewedSync,
              displacedEvents,
            };
          },
        );

        await deleteDisplacedEvents(tx2Result.displacedEvents);

        if (tx2Result.action === 'done') {
          if (tx2Result.finalSync?.state === 'failed') {
            failures.push({
              keyDateId,
              attempts: tx2Result.finalSync.attempts ?? 1,
              error:
                tx2Result.finalSync.lastError ??
                'Microsoft Graph calendar sync error',
            });
          }
          completed = true;
          break;
        }
        if (tx2Result.action === 'failed') {
          failures.push({
            keyDateId,
            attempts: tx2Result.finalSync?.attempts ?? attempt,
            error:
              tx2Result.finalSync?.lastError ??
              'CONCURRENT_CALENDAR_SYNC_VERSION_SKEW',
          });
          completed = true;
          break;
        }
      } catch (err) {
        const redacted = sanitizeCalendarSyncError(err);
        let recordedAttempts = attempt;
        try {
          if (claimedLeaseInTx1) {
            const existingFailed = await keyDateRepo.getCalendarSync(
              params.ctx,
              keyDateId,
              params.ctx.actorId,
              { hasRestrictedMatterAccess: params.hasRestrictedMatterAccess },
            );
            if (
              !existingFailed?.leaseToken ||
              existingFailed.leaseToken === myLeaseToken
            ) {
              recordedAttempts = (existingFailed?.attempts ?? 0) + 1;
              await keyDateRepo.putCalendarSync(
                params.ctx,
                {
                  keyDateId,
                  state: 'failed',
                  externalEvents:
                    existingFailed?.externalEvents ?? observedExternalEvents,
                  ...(existingFailed?.lastSyncedAt
                    ? { lastSyncedAt: existingFailed.lastSyncedAt }
                    : {}),
                  lastError: redacted,
                  attempts: recordedAttempts,
                },
                { hasRestrictedMatterAccess: params.hasRestrictedMatterAccess },
              );
            }
          }
        } catch {
          // Best-effort retry persistence; key date mutation is already committed
        }
        failures.push({
          keyDateId,
          attempts: recordedAttempts,
          error: redacted,
        });
        completed = true;
        break;
      }
    }

    if (!completed) {
      failures.push({
        keyDateId,
        attempts: maxAttempts,
        error: 'CONCURRENT_CALENDAR_SYNC_VERSION_SKEW',
      });
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'keydate.calendar_sync_failed',
          tenantId: params.ctx.tenantId,
          correlationId: params.ctx.correlationId,
          keyDateId: failure.keyDateId,
          attempts: failure.attempts,
          error: failure.error,
        }),
      );
    }
    return { calendarSyncWarning: CALENDAR_SYNC_WARNING_MESSAGE };
  }
  return {};
}

/**
 * Post-commit helper invoked whenever a matter barrier is created, updated, or lifted (`#35`)
 * so any previously synced Outlook events on affected key dates are deleted immediately.
 */
export async function syncKeyDateCalendarsForMatterIds(
  ctx: TenantContext,
  matterIds: readonly string[],
  options?: {
    readonly adapter?: GraphCalendarAdapter;
    readonly nowIso?: string;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{ calendarSyncWarning?: string }> {
  const cleanIds = Array.from(
    new Set(matterIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) return {};

  const syncCtx: TenantContext = {
    ...ctx,
    actorId: 'system:barrier-calendar-sync',
    actorSub: 'system:barrier-calendar-sync',
    actorRoles: [],
    jobPermissions: ['keydate:run_reminders'],
    mfaVerified: false,
  };

  const keyDateRepo = getKeyDateRepository();
  const keyDates = await keyDateRepo.listKeyDatesByMatterIdsForCalendarSync(
    syncCtx,
    cleanIds,
  );
  if (keyDates.length === 0) return {};

  const existingSyncs = await keyDateRepo.listCalendarSyncsForKeyDateIds(
    syncCtx,
    keyDates.map((kd) => kd.id),
    { includeRestricted: true },
  );
  const matterRepo = getMatterRepository();
  const matters = await matterRepo.listMattersByIds<Matter>(syncCtx, cleanIds, {
    includeRestricted: true,
  });
  const matterById = new Map(matters.map((m) => [m.id, m]));

  return runPostCommitKeyDateCalendarSync({
    ctx: syncCtx,
    ...(options?.tenantConfig ? { tenantConfig: options.tenantConfig } : {}),
    nowIso: options?.nowIso ?? new Date().toISOString(),
    existingSyncs,
    items: keyDates.map((kd) => ({
      keyDate: kd,
      matter: kd.matterId ? (matterById.get(kd.matterId) ?? null) : null,
      enquiry: null,
    })),
    ...(options?.adapter ? { adapter: options.adapter } : {}),
  });
}

export async function evaluateRequiredKeyDatesForMatter(params: {
  readonly ctx: TenantContext;
  readonly tx?: TenantSqlClient;
  readonly matter: Pick<Matter, 'id' | 'matterTypeId' | 'practiceAreaId'>;
  readonly isNewMatter?: boolean;
  readonly hasRestrictedMatterAccess?: boolean;
  readonly tenantConfig?: TenantConfiguration;
}): Promise<{
  readonly enabled: boolean;
  readonly canOpen: boolean;
  readonly missingKeyDateTypes: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly errorMessage: string | null;
}> {
  const { ctx, tx, matter, isNewMatter = false, tenantConfig } = params;
  const kdConfig = await getKeyDatesConfig({ ctx, tenantConfig });
  if (!kdConfig.enabled) {
    return {
      enabled: false,
      canOpen: true,
      missingKeyDateTypes: [],
      errorMessage: null,
    };
  }
  const keyDateRepo = getKeyDateRepository();
  const hasPersistedMatterId = Boolean(!isNewMatter && matter.id && matter.id !== 'M-PENDING');
  // R957: System-scoped opening-gate facts read only type IDs, statuses, and non-empty N/A flags
  // so hidden key dates and N/A decisions cannot be bypassed by the acting user's view.
  const facts = hasPersistedMatterId
    ? tx
      ? await keyDateRepo.listMatterKeyDateOpeningGateFactsInTx(tx, ctx, matter.id)
      : await keyDateRepo.listMatterKeyDateOpeningGateFacts(ctx, matter.id)
    : { keyDates: [], notApplicableTypeIds: [] };
  const matterKds = facts.keyDates.map((kd) => ({
    keyDateTypeId: kd.keyDateTypeId,
    status: kd.status,
  })) as KeyDate[];
  const matterNas = facts.notApplicableTypeIds.map((keyDateTypeId) => ({
    keyDateTypeId,
    reason: 'recorded',
  })) as Array<{ keyDateTypeId: string; reason: string }>;
  const targetMatterTypeId = matter.matterTypeId || matter.practiceAreaId;
  const openGate = evaluateMatterKeyDateOpeningGate(
    kdConfig,
    targetMatterTypeId,
    matterKds,
    matterNas as never,
  );
  const missingKeyDateTypes = openGate.missingKeyDateTypes.map((t) => ({
    id: t.id,
    label: t.label,
  }));
  return {
    enabled: true,
    canOpen: openGate.canOpen,
    missingKeyDateTypes,
    errorMessage: openGate.canOpen
      ? null
      : formatMissingRequiredKeyDatesMessage(
          missingKeyDateTypes.map((t) => t.label),
          { isNewMatter: Boolean(isNewMatter) },
        ),
  };
}

export async function assertRequiredKeyDatesForActiveSave(params: {
  readonly ctx: TenantContext;
  readonly tx?: TenantSqlClient;
  readonly matter: Pick<Matter, 'id' | 'matterTypeId' | 'practiceAreaId'>;
  readonly isNewMatter: boolean;
  readonly hasRestrictedMatterAccess: boolean;
  readonly tenantConfig?: TenantConfiguration;
}): Promise<void> {
  const res = await evaluateRequiredKeyDatesForMatter(params);
  if (!res.canOpen) {
    throw createOpeningGateKeyDatesRollbackError(
      res.errorMessage ??
        formatMissingRequiredKeyDatesMessage(
          res.missingKeyDateTypes.map((t) => t.label),
          { isNewMatter: params.isNewMatter },
        ),
    );
  }
}
