import 'server-only';

/**
 * Shared barrier lookup and blocked-handover cancellation helpers (`src/server/handoverBarrierCancellation.ts`).
 *
 * Extracted in S2-06a (`R1122`) so `informationBarrierServices.ts` and `matterHandoverServices.ts`
 * share one barrier lookup covering primary AND additional clients, and lock affected matters
 * strictly BEFORE open handover proposals (preventing deadlocks against `acceptMatterHandoverRecord`).
 *
 * Obeys the one-way dependency rule: never imports `./services` or `./informationBarrierServices`.
 */

import type {
  BarrierTargetLookupInput,
  LockedMatterHandoverRow,
  RbacConfiguration,
  TenantContext,
  TenantSqlClient,
  ViewerBarrierContext,
} from '@platform/core';
import type { Matter, Person, Team } from '@/domain/types';
import { getMatterHandoverRepository } from '@/platform/tenantRuntime';
import { canPersonAccessMatter } from './rbacRuntime';

export type HydrateBarrierContextInTxFn = (
  tx: TenantSqlClient,
  ctx: TenantContext,
  viewerId: string,
  lookup: BarrierTargetLookupInput,
) => Promise<ViewerBarrierContext>;

/**
 * Builds the barrier lookup covering the matter, its primary client, AND all additional clients
 * (queried across both person and organisation target keys so mixed client types are never missed).
 */
export function buildBarrierLookupForMatter(
  matter: Pick<Matter, 'id' | 'clientId'> & {
    readonly clientType?: 'person' | 'organisation' | null;
    readonly additionalClientIds?: readonly string[] | null;
  },
  extraMatterIds: readonly string[] = [],
): {
  readonly matterIds: readonly string[];
  readonly personIds?: readonly string[];
  readonly organisationIds?: readonly string[];
} {
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  if (matter.clientId) {
    if (matter.clientType === 'organisation') {
      organisationIds.add(matter.clientId);
    } else if (matter.clientType === 'person') {
      personIds.add(matter.clientId);
    } else {
      personIds.add(matter.clientId);
      organisationIds.add(matter.clientId);
    }
  }
  for (const extraCid of matter.additionalClientIds ?? []) {
    const clean = typeof extraCid === 'string' ? extraCid.trim() : '';
    if (!clean) continue;
    personIds.add(clean);
    organisationIds.add(clean);
  }
  return {
    matterIds: Array.from(new Set([matter.id, ...extraMatterIds])),
    ...(personIds.size > 0 ? { personIds: Array.from(personIds) } : {}),
    ...(organisationIds.size > 0 ? { organisationIds: Array.from(organisationIds) } : {}),
  };
}

/**
 * Cancels open handover proposals whose incoming recipient can no longer access the matter
 * after an information barrier change.
 *
 * Lock order (`R1122`, matches `acceptMatterHandoverRecord`):
 *   1. Lock all affected matters FIRST in ascending ID order (`FOR UPDATE`)
 *   2. THEN lock open proposals for those matters
 *   3. Check access using `buildBarrierLookupForMatter` (including additional clients)
 */
export async function cancelBlockedHandoversInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matterIds: readonly string[];
  readonly actorId: string;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly hydrateBarrierCtxInTx: HydrateBarrierContextInTxFn;
}): Promise<void> {
  const sortedMatterIds = Array.from(
    new Set(params.matterIds.map((id) => id.trim()).filter(Boolean)),
  ).sort();
  if (sortedMatterIds.length === 0) return;

  const hoRepo = getMatterHandoverRepository();

  // 1. Lock affected matters FIRST in ascending ID order (`R1122`).
  const lockedMatters = new Map<string, LockedMatterHandoverRow>();
  for (const matterId of sortedMatterIds) {
    const locked = await hoRepo.lockMatterRowForHandoverInTx(
      params.tx,
      params.ctx,
      matterId,
    );
    if (locked) {
      lockedMatters.set(matterId, locked);
    }
  }
  if (lockedMatters.size === 0) return;

  // 2. THEN lock open proposals on those matters.
  const proposals = await hoRepo.listOpenProposalsForMattersInTx(
    params.tx,
    params.ctx,
    Array.from(lockedMatters.keys()),
  );
  if (proposals.length === 0) return;

  for (const p of proposals) {
    if (!p.matterId) continue;
    const m = lockedMatters.get(p.matterId);
    if (!m) continue;

    const rawTeam = m.openingRecordJson.teamMemberIds;
    const teamMemberIds = Array.isArray(rawTeam)
      ? rawTeam.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const shape = {
      id: m.id,
      clientType: (m.clientType === 'person' ? 'person' : 'organisation') as
        | 'person'
        | 'organisation',
      clientId: m.clientId,
      additionalClientIds: [...m.additionalClientIds],
      isStaffMatter: m.isStaffMatter,
      hasEthicalWall: m.hasEthicalWall,
      restrictedAccessUserIds: [...m.restrictedAccessUserIds],
      responsiblePartnerId: m.responsiblePartnerId,
      supervisingPartnerId: m.supervisingPartnerId,
      leadFeeEarnerId: m.leadFeeEarnerId,
      teamMemberIds,
    };

    const recipient = params.people.find((u) => u.id === p.toPersonId) ?? null;
    const bCtx = await params.hydrateBarrierCtxInTx(
      params.tx,
      params.ctx,
      p.toPersonId,
      buildBarrierLookupForMatter(shape),
    );
    const canAccess =
      Boolean(recipient) &&
      canPersonAccessMatter(
        shape,
        p.toPersonId,
        recipient!,
        {
          allPeople: [...params.people],
          teams: [...params.teams],
          config: { rbac: params.rbacConfig },
        },
        bCtx,
      );
    if (!canAccess) {
      await hoRepo.cancelOpenHandoverProposalAndCloseTaskInTx(params.tx, params.ctx, {
        handoverId: p.id,
        actorId: params.actorId,
        decisionNote: 'This handover proposal is no longer valid and has been cancelled.',
      });
    }
  }
}
