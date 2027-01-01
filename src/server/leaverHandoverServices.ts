import 'server-only';

/**
 * Unified leaver handover service (`src/server/leaverHandoverServices.ts`).
 *
 * Extracted S2-06b module (ADR 0046, ADR 0044 amendment): obeys the one-way dependency
 * rule (never imports `./services` or `@/server/services`) and uses zero
 * `includeRestricted: true` bypasses.
 *
 * Lock order (`R1128`, `R1131`):
 *   1. Per-leaver advisory lock (`pg_try_advisory_xact_lock`)
 *   2. `public.matters` in ascending `id` order (`FOR UPDATE`)
 *   3. `public.matter_handovers` open proposals in ascending `id` order (`FOR UPDATE`)
 *   4. Linked records (`tasks`, `quotes`, `key_dates`, `register_records`, `enquiries`,
 *      `people`, `organisations`, `email_outbox`, `teams_activity_outbox`) in ascending `id` order
 */

import { randomUUID } from 'node:crypto';
import {
  ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
  resolveTenantLocalDateAndHour,
  type FirmAuditEntryInput,
  type InformationBarrierRecord,
  type MatterHandoverItemOutcome,
  type MatterHandoverItemRecordType,
  type MatterHandoverRecord,
  type MatterHandoverRoleKey,
  type PermissionKey,
  type RbacConfiguration,
  type TenantConfiguration,
  type TenantContext,
} from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import {
  filterEmploymentForUser,
  isLeaverPerson,
  isRegisterRecordTransferableByLeaver,
} from '@/domain/employment';
import { personDisplayName } from '@/domain/names';
import { isClosedArchivedOrAbortedMatterStatus } from '@/domain/workTypeConfig';
import { isEnquiryOpen } from '@/domain/enquiries';
import type {
  Enquiry,
  Matter,
  Organisation,
  Person,
  Task,
  Team,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getHrAndRbacRepository,
  getInformationBarrierRepository,
  getMatterHandoverRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import {
  getDefaultTenantRbacConfig,
  mergeRbacConfigOverlay,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import {
  getRepositorySingleton,
  scheduleDocumentLifecycleDrainInBackground,
} from './documentStoreServices';
import { syncKeyDateCalendarsForMatterIds } from './keyDateCalendarSyncService';
import {
  createAllLeaverBarrierReviewTasksInTx,
  loadLeaverOwnedPartiesForHandover,
} from './informationBarrierServices';
import {
  enqueueNotificationInTx,
  notifyUnassignedLeaverBarrierReviews,
} from './notificationDeliveryServices';
import {
  filterVisibleHandoverItemsInTx,
  HANDOVER_RECORD_PARTICIPANTS,
  isActiveEmployeeForHandover,
  isPersonPartyOrClientOnMatter,
  loadMatterChoiceAndRegisterContextInTx,
} from './matterHandoverServices';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
  resolveDefaultServiceTenantContext,
} from './serviceSupport';
import { resolveEligibleReviewTaskAssignees } from './reviewTaskAccess';
import { computeMatterRestrictionMetadataForStore } from './storePostgresImport';

export const LEAVER_HIDDEN_RECORDS_NOTICE =
  "Records you can't view may also have moved";

export const LEAVER_HANDOVER_PREVIEW_LIMIT = 500;

export interface LeaverHandoverCountsByType {
  readonly matters: number;
  readonly tasks: number;
  readonly enquiries: number;
  readonly quotes: number;
  readonly keyDates: number;
  readonly registerRecords: number;
  readonly people: number;
  readonly organisations: number;
  readonly total: number;
}

export interface LeaverFlaggedManualItem {
  readonly recordType: MatterHandoverItemRecordType;
  readonly recordId: string;
}

export interface LeaverHandoverPreviewSummary {
  readonly leaverId: string;
  readonly counts: LeaverHandoverCountsByType;
  readonly flaggedManualCount?: number;
  readonly flaggedManualItems?: readonly LeaverFlaggedManualItem[];
  readonly hasVisibleOpenUndertakings: boolean;
  readonly notice: string;
  readonly hrChecklist: readonly LeaverHrChecklistItem[] | null;
}

export interface LeaverHandoverConfirmationSummary {
  readonly handover: MatterHandoverRecord;
  readonly movedCounts: LeaverHandoverCountsByType;
  readonly flaggedManualCount: number;
  readonly notice: string;
  readonly canConfirm: boolean;
}

export type ConfirmLeaverHandoverResult =
  | {
      readonly ok: true;
      readonly handover: MatterHandoverRecord;
      readonly message?: string;
    }
  | (ActionDenied & { readonly message: string });

export interface LeaverHrChecklistItem {
  readonly category:
    | 'line_manager'
    | 'supervising_partner'
    | 'timesheet_approver'
    | 'holiday_approver'
    | 'onboarding_buddy'
    | 'person_supervisor'
    | 'shows_work_of'
    | 'supports'
    | 'team_lead'
    | 'team_member';
  readonly recordId: string;
  readonly recordLabel: string;
  readonly fieldKey: string;
  readonly warning?: string;
}

export interface ReassignLeaverOptions {
  readonly undertakingsToEmployeeId?: string | null;
}

export interface ReassignLeaverResult extends Partial<ActionDenied> {
  readonly reassignedCount: number;
  readonly inProgress?: boolean;
  readonly notice?: string;
  readonly handoverId?: string;
  readonly hrChecklist?: readonly LeaverHrChecklistItem[];
  readonly errors?: Record<string, string>;
}

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function isStaffMatterRestricted(matter: Pick<Matter, 'isStaffMatter' | 'restrictedAccessUserIds'>): boolean {
  return Boolean(matter.isStaffMatter) || (matter.restrictedAccessUserIds?.length ?? 0) > 0;
}

function isMatterStaffConflictForPerson(
  matter: Matter,
  personId: string,
  hasActiveBarrier: boolean,
  partyPersonIds: ReadonlySet<string> | undefined,
): boolean {
  if (hasActiveBarrier || !isStaffMatterRestricted(matter)) return false;
  return isPersonPartyOrClientOnMatter(matter, personId, partyPersonIds);
}

function buildHrChecklistForLeaver(params: {
  readonly fromLeaverId: string;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly viewer?: Person | null;
  readonly rbacConfig?: RbacConfiguration;
  readonly tenantConfig?: TenantConfiguration;
  readonly tenantId?: string;
}): LeaverHrChecklistItem[] | null {
  const { fromLeaverId, people, teams, viewer, rbacConfig, tenantConfig, tenantId } = params;
  const rbacOpts = rbacConfig
    ? {
        config: { ...(tenantConfig ?? {}), rbac: rbacConfig },
        ...(tenantId ?? tenantConfig?.tenantId
          ? { tenantId: tenantId ?? tenantConfig?.tenantId }
          : {}),
      }
    : undefined;
  const fromLeaver = people.find((p) => p.id === fromLeaverId);
  if (viewer !== undefined) {
    if (
      !viewer ||
      !fromLeaver ||
      !filterEmploymentForUser(
        fromLeaver.employment,
        viewer,
        [...people],
        [...teams],
        undefined,
        rbacOpts,
      )
    ) {
      return null;
    }
  }
  const canViewPersonEmp = (p: Person): boolean => {
    if (viewer === undefined) return true;
    return Boolean(
      filterEmploymentForUser(
        p.employment,
        viewer,
        [...people],
        [...teams],
        undefined,
        rbacOpts,
      ),
    );
  };
  const items: LeaverHrChecklistItem[] = [];
  for (const p of people) {
    if (p.id === fromLeaverId || p.mergedIntoId) continue;
    if (!canViewPersonEmp(p)) continue;
    const label = personDisplayName(p);
    const emp = p.employment;
    if (emp?.lineManagerId === fromLeaverId) {
      items.push({
        category: 'line_manager',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'employment.lineManagerId',
      });
    }
    if (emp?.supervisingPartnerId === fromLeaverId) {
      items.push({
        category: 'supervising_partner',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'employment.supervisingPartnerId',
      });
    }
    if (emp?.timesheetApproverId === fromLeaverId) {
      items.push({
        category: 'timesheet_approver',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'employment.timesheetApproverId',
      });
    }
    if (emp?.holidayApproverId === fromLeaverId) {
      items.push({
        category: 'holiday_approver',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'employment.holidayApproverId',
      });
    }
    if (emp?.onboardingBuddyId === fromLeaverId) {
      items.push({
        category: 'onboarding_buddy',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'employment.onboardingBuddyId',
      });
    }
    if (p.showsWorkOfId === fromLeaverId) {
      items.push({
        category: 'shows_work_of',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'showsWorkOfId',
      });
    }
    if ((p.supportsIds ?? []).includes(fromLeaverId)) {
      items.push({
        category: 'supports',
        recordId: p.id,
        recordLabel: label,
        fieldKey: 'supportsIds',
      });
    }
  }
  for (const t of teams) {
    const isLead = (t.leadIds ?? []).includes(fromLeaverId);
    const isMember = (t.memberIds ?? []).includes(fromLeaverId);
    if (isLead) {
      const remainingLeads = (t.leadIds ?? []).filter((id) => id !== fromLeaverId);
      items.push({
        category: 'team_lead',
        recordId: t.id,
        recordLabel: t.name,
        fieldKey: 'leadIds',
        ...(remainingLeads.length === 0
          ? { warning: 'This team will have no remaining team lead.' }
          : {}),
      });
    } else if (isMember) {
      items.push({
        category: 'team_member',
        recordId: t.id,
        recordLabel: t.name,
        fieldKey: 'memberIds',
      });
    }
  }
  return items;
}

function logLeaverSharePointSyncError(
  tenantId: string,
  err: unknown,
  correlationId: string,
): void {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'document_store.lifecycle_sync_unhandled',
      tenantId,
      correlationId,
      code: (err as { code?: string })?.code ?? 'unavailable',
    }),
  );
}

/**
 * Reassigns records owned by a leaver to an active employee inside one tenant transaction
 * (`S2-06b`, ADR 0046, ADR 0044 amendment, `R1128`, `R1131`–`R1133`, `R1137`).
 */
export async function reassignLeaverOwnedRecords(
  fromLeaverId: string,
  toEmployeeId: string,
  byId: string,
  options?: ReassignLeaverOptions,
): Promise<ReassignLeaverResult> {
  const reassignCtx = resolveDefaultServiceTenantContext(null, byId);
  const tenantCfg = getActiveTenantConfiguration();
  const partyRepo = getPartyRepository();
  const matterRepo = getMatterRepository();
  const hrRepo = getHrAndRbacRepository();
  const barrierRepo = getInformationBarrierRepository();
  const handoverRepo = getMatterHandoverRepository();
  const outboxRepo = getOutboxRepository();
  const auditRepo = getAuditRepository();
  const nowIso = new Date().toISOString();

  const requestedUndertakingsRecipientId = options?.undertakingsToEmployeeId?.trim() || null;
  const effectiveUndertakingsRecipientId = requestedUndertakingsRecipientId ?? toEmployeeId;

  const movedKeyDateMatterIdsSet = new Set<string>();
  let enqueuedSharePointCount = 0;

  const txResult = await partyRepo.withTenantTransaction(reassignCtx, async (tx) => {
    // 1. Per-leaver advisory lock (`R1132`).
    const acquired = await handoverRepo.tryAcquireLeaverHandoverLockInTx(
      tx,
      reassignCtx,
      fromLeaverId,
    );
    if (!acquired) {
      const msg =
        'A handover for this leaver is already in progress. Please wait for it to finish and try again.';
      return {
        committed: false as const,
        result: {
          ok: false,
          reassignedCount: 0,
          inProgress: true,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { inProgress: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    // 2. Lock matters & open proposals FIRST, then lock people & organisations in ID order (`R1128`, `R1131`, `R1143`).
    const candidateMatterIds = await handoverRepo.discoverLeaverCandidateMatterIdsInTx(
      tx,
      reassignCtx,
      fromLeaverId,
    );
    const lockedMatters =
      candidateMatterIds.length > 0
        ? await matterRepo.lockMattersForRestrictionRecompute<Matter>(reassignCtx, {
            matterIds: candidateMatterIds,
          })
        : [];
    const lockedMatterIds = lockedMatters.map((m) => m.id);
    const lockedMatterById = new Map(lockedMatters.map((m) => [m.id, m]));

    const openProposals = await handoverRepo.lockOpenProposalsForLeaverInTx(
      tx,
      reassignCtx,
      { matterIds: lockedMatterIds, leaverPersonId: fromLeaverId },
    );

    // R1143: Lock people (core actors + staff + leaver-owned) and leaver-owned organisations in ID order
    // AFTER matters & proposals, then re-read everything while all locks are held.
    const [lockedPeopleRows, lockedOrgRows] = await Promise.all([
      handoverRepo.lockAndLoadPeopleForLeaverInTx(tx, reassignCtx, {
        requiredPersonIds: [
          byId,
          fromLeaverId,
          toEmployeeId,
          effectiveUndertakingsRecipientId,
        ],
        fromLeaverId,
      }),
      handoverRepo.lockAndLoadOrganisationsForLeaverInTx(tx, reassignCtx, fromLeaverId),
    ]);

    const [
      staffPeople,
      ownedParties,
      teams,
      rbacConfig,
      txRbacOverride,
      choiceCtx,
    ] = await Promise.all([
      loadStaffPeople(reassignCtx),
      loadLeaverOwnedPartiesForHandover(reassignCtx, fromLeaverId),
      hrRepo.listAllTeams<Team>(reassignCtx),
      loadEffectiveTenantRbacConfig(reassignCtx),
      hrRepo.getRbacConfigOverride<RbacConfiguration>(reassignCtx),
      loadMatterChoiceAndRegisterContextInTx(tx, reassignCtx, tenantCfg),
    ]);
    const { ownedExternalPeople, organisations } = ownedParties;
    const people = dedupeById([...staffPeople, ...ownedExternalPeople]);
    const peopleById = new Map(people.map((p) => [p.id, p]));
    const lockedOrgById = new Map(organisations.map((o) => [o.id, o]));
    const effectiveRbac = txRbacOverride
      ? mergeRbacConfigOverlay(
          getDefaultTenantRbacConfig(reassignCtx.tenantId),
          txRbacOverride,
        )
      : rbacConfig;
    const effectiveTenantConfig = { ...tenantCfg, rbac: effectiveRbac };

    // 3. In-TX rechecks of permissions, leaver status & active recipients AFTER locks are held (`R1132`, `R1143`).
    const actor = people.find((p) => p.id === byId) ?? null;
    const actorPerms = resolvePersonPermissionSet(actor, {
      allPeople: people,
      teams,
      config: { rbac: effectiveRbac },
    }).permissions;
    if (
      !actorPerms.has('employee:edit_core') ||
      !actorPerms.has('matter:reassign_ownership')
    ) {
      const msg =
        'You must hold both employee:edit_core and matter:reassign_ownership to reassign records owned by a leaver.';
      return {
        committed: false as const,
        result: {
          ...buildActionDenied('FORBIDDEN', msg),
          reassignedCount: 0,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { permission: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    const fromLeaver = people.find((p) => p.id === fromLeaverId);
    if (!fromLeaver || !isLeaverPerson(fromLeaver)) {
      const msg = 'Source person must be an existing leaver.';
      return {
        committed: false as const,
        result: {
          ...buildActionDenied('FORBIDDEN', msg),
          reassignedCount: 0,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { fromLeaverId: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    const targetEmp = people.find((p) => p.id === toEmployeeId);
    if (!targetEmp || !isActiveEmployeeForHandover(targetEmp)) {
      const msg = 'Replacement owner must be an active employee.';
      return {
        committed: false as const,
        result: {
          ...buildActionDenied('FORBIDDEN', msg),
          reassignedCount: 0,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { toEmployeeId: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    const undertakingsTargetEmp =
      effectiveUndertakingsRecipientId === toEmployeeId
        ? targetEmp
        : people.find((p) => p.id === effectiveUndertakingsRecipientId);
    if (!undertakingsTargetEmp || !isActiveEmployeeForHandover(undertakingsTargetEmp)) {
      const msg = 'Undertakings recipient must be an active employee.';
      return {
        committed: false as const,
        result: {
          ...buildActionDenied('FORBIDDEN', msg),
          reassignedCount: 0,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { undertakingsToEmployeeId: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    const recipientPerms = resolvePersonPermissionSet(targetEmp, {
      allPeople: people,
      teams,
      config: { rbac: effectiveRbac },
    }).permissions;
    const undertakingsRecipientPerms =
      effectiveUndertakingsRecipientId === toEmployeeId
        ? recipientPerms
        : resolvePersonPermissionSet(undertakingsTargetEmp, {
            allPeople: people,
            teams,
            config: { rbac: effectiveRbac },
          }).permissions;

    const [activeBarriersByMatterId, partyPersonIdsByMatterId] =
      lockedMatterIds.length > 0
        ? await Promise.all([
            barrierRepo.listActiveBarriersForMatterIdsInTx(tx, reassignCtx, lockedMatterIds),
            handoverRepo.loadMatterPartyPersonIdsBatchInTx(tx, reassignCtx, lockedMatterIds),
          ])
        : [
            new Map<string, InformationBarrierRecord[]>(),
            new Map<string, Set<string>>(),
          ];

    // 5. Compute staff-matter hold-back sets & indirect link maps for BOTH recipients (`R1134`, `R1145`).
    const heldBackMatterIds = new Set<string>();
    const undertakingsHeldBackMatterIds = new Set<string>();
    const actuallyHeldBackMatterIds = new Set<string>();
    for (const m of lockedMatters) {
      const hasBarrier = (activeBarriersByMatterId.get(m.id)?.length ?? 0) > 0;
      const partyIds = partyPersonIdsByMatterId.get(m.id);
      if (isMatterStaffConflictForPerson(m, toEmployeeId, hasBarrier, partyIds)) {
        heldBackMatterIds.add(m.id);
      }
      if (
        isMatterStaffConflictForPerson(
          m,
          effectiveUndertakingsRecipientId,
          hasBarrier,
          partyIds,
        )
      ) {
        undertakingsHeldBackMatterIds.add(m.id);
      }
    }
    const [heldBackIndirectMaps, undertakingsIndirectMaps] = await Promise.all([
      handoverRepo.loadIndirectHoldBackLinkMapsInTx(
        tx,
        reassignCtx,
        Array.from(heldBackMatterIds),
      ),
      handoverRepo.loadIndirectHoldBackLinkMapsInTx(
        tx,
        reassignCtx,
        Array.from(undertakingsHeldBackMatterIds),
      ),
    ]);

    // 6. Pre-check undertaking:manage on non-held-back open undertakings BEFORE any mutation (`R1084`, `R1132`, `R1134`).
    const undertakingRegType = choiceCtx.registerTypeMap.get('undertaking');
    const fullUndRes = await tx.query<{ matter_id: string | null; status: string }>(
      `SELECT matter_id, status
         FROM public.register_records
        WHERE tenant_id = $1
          AND register_type_key = 'undertaking'
          AND owner_id = $2
        ORDER BY id ASC
        FOR UPDATE`,
      [reassignCtx.tenantId, fromLeaverId],
    );
    let hasTransferableOpenUndertaking = false;
    for (const row of fullUndRes.rows) {
      if (row.matter_id && undertakingsHeldBackMatterIds.has(row.matter_id)) continue;
      if (
        undertakingRegType &&
        undertakingRegType.states.find((s) => s.key === row.status)?.isTerminal
      ) {
        continue;
      }
      hasTransferableOpenUndertaking = true;
      break;
    }

    if (
      hasTransferableOpenUndertaking &&
      !undertakingsRecipientPerms.has('undertaking:manage')
    ) {
      const msg =
        'Choose an active colleague permitted to manage undertakings (or specify a separate undertakings recipient) before completing this handover.';
      return {
        committed: false as const,
        result: {
          ...buildActionDenied('FORBIDDEN', msg),
          reassignedCount: 0,
          notice: LEAVER_HIDDEN_RECORDS_NOTICE,
          errors: { undertakingsToEmployeeId: msg },
        } satisfies ReassignLeaverResult,
      };
    }

    const fromName = personDisplayName(fromLeaver);
    const toName = personDisplayName(targetEmp);
    const auditEntries: FirmAuditEntryInput[] = [];
    const ledgerInputs: Array<{
      recordType: MatterHandoverItemRecordType;
      recordId: string;
      fieldKey: string;
      outcome: MatterHandoverItemOutcome;
    }> = [];
    let count = 0;

    // 7. Transfer People & Organisations (CRM ownership) using JSONB owner-only patches (`R1143`).
    const changedPeople: Array<{ person: Person; prevPerson: Person }> = [];
    const personOwnerPatches: Array<{ id: string; patch: Record<string, unknown> }> = [];
    for (const lp of lockedPeopleRows) {
      if (lp.mergedIntoId) continue;
      const patch: Record<string, unknown> = {};
      const movedRoles: string[] = [];
      if (lp.relationshipOwnerId === fromLeaverId) {
        patch.relationshipOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Relationship owner');
        ledgerInputs.push({
          recordType: 'person',
          recordId: lp.id,
          fieldKey: 'relationshipOwnerId',
          outcome: 'moved',
        });
      }
      if (lp.recordOwnerId === fromLeaverId) {
        patch.recordOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Record owner');
        ledgerInputs.push({
          recordType: 'person',
          recordId: lp.id,
          fieldKey: 'recordOwnerId',
          outcome: 'moved',
        });
      }
      if (lp.verificationReviewerId === fromLeaverId) {
        patch.verificationReviewerId = toEmployeeId;
        count += 1;
        movedRoles.push('Verification reviewer');
        ledgerInputs.push({
          recordType: 'person',
          recordId: lp.id,
          fieldKey: 'verificationReviewerId',
          outcome: 'moved',
        });
      }
      if (movedRoles.length > 0) {
        const existingPerson = peopleById.get(lp.id);
        const prevPerson = existingPerson ? structuredClone(existingPerson) : ({ id: lp.id } as Person);
        const nextPerson: Person = existingPerson
          ? {
              ...existingPerson,
              ...(patch.relationshipOwnerId ? { relationshipOwnerId: toEmployeeId } : {}),
              ...(patch.recordOwnerId ? { recordOwnerId: toEmployeeId } : {}),
              ...(patch.verificationReviewerId ? { verificationReviewerId: toEmployeeId } : {}),
              updatedAt: nowIso,
              updatedById: byId,
            }
          : ({
              id: lp.id,
              ...patch,
              updatedAt: nowIso,
              updatedById: byId,
            } as unknown as Person);
        personOwnerPatches.push({ id: lp.id, patch });
        changedPeople.push({ person: nextPerson, prevPerson });
        auditEntries.push({
          recordType: 'person',
          recordId: lp.id,
          action: 'assign',
          field: `Leaver reassignment (${movedRoles.join(', ')})`,
          oldValue: `${fromName} (${fromLeaverId})`,
          newValue: `${toName} (${toEmployeeId})`,
          byId,
          at: nowIso,
        });
      }
    }

    const changedOrganisations: Array<{ org: Organisation; prevOrg: Organisation }> = [];
    const orgOwnerPatches: Array<{
      id: string;
      relationshipPartnerId?: string | null;
      updateRelationshipPartnerColumn: boolean;
      patch: Record<string, unknown>;
    }> = [];
    for (const lo of lockedOrgRows) {
      if (lo.mergedIntoId) continue;
      const patch: Record<string, unknown> = {};
      const movedRoles: string[] = [];
      let updateRp = false;
      if (lo.relationshipPartnerId === fromLeaverId) {
        patch.relationshipPartnerId = toEmployeeId;
        updateRp = true;
        count += 1;
        movedRoles.push('Relationship partner');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: lo.id,
          fieldKey: 'relationshipPartnerId',
          outcome: 'moved',
        });
      }
      if (lo.recordOwnerId === fromLeaverId) {
        patch.recordOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Record owner');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: lo.id,
          fieldKey: 'recordOwnerId',
          outcome: 'moved',
        });
      }
      if (lo.reviewerId === fromLeaverId) {
        patch.reviewerId = toEmployeeId;
        count += 1;
        movedRoles.push('Reviewer');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: lo.id,
          fieldKey: 'reviewerId',
          outcome: 'moved',
        });
      }
      if (movedRoles.length > 0) {
        const existingOrg = lockedOrgById.get(lo.id);
        const prevOrg = existingOrg ? structuredClone(existingOrg) : ({ id: lo.id } as Organisation);
        const nextOrg: Organisation = existingOrg
          ? {
              ...existingOrg,
              ...(updateRp ? { relationshipPartnerId: toEmployeeId } : {}),
              ...(patch.recordOwnerId ? { recordOwnerId: toEmployeeId } : {}),
              ...(patch.reviewerId ? { reviewerId: toEmployeeId } : {}),
              updatedAt: nowIso,
              updatedById: byId,
            }
          : ({
              id: lo.id,
              ...patch,
              updatedAt: nowIso,
              updatedById: byId,
            } as unknown as Organisation);
        orgOwnerPatches.push({
          id: lo.id,
          updateRelationshipPartnerColumn: updateRp,
          ...(updateRp ? { relationshipPartnerId: toEmployeeId } : {}),
          patch,
        });
        changedOrganisations.push({ org: nextOrg, prevOrg });
        auditEntries.push({
          recordType: 'organisation',
          recordId: lo.id,
          action: 'assign',
          field: `Leaver reassignment (${movedRoles.join(', ')})`,
          oldValue: `${fromName} (${fromLeaverId})`,
          newValue: `${toName} (${toEmployeeId})`,
          byId,
          at: nowIso,
        });
      }
    }

    // 8. Transfer qualifying open/`completed` Matters (closed/archived/aborted untouched; held-back untouched).
    const changedMatters: Array<{ matter: Matter; prevMatter: Matter }> = [];
    const movedRolesByMatterId = new Map<string, Set<MatterHandoverRoleKey>>();
    const matterBatchUpdates: Array<{
      id: string;
      responsiblePartnerId: string | null;
      supervisingPartnerId: string | null;
      leadFeeEarnerId: string | null;
      isStaffMatter: boolean;
      hasEthicalWall: boolean;
      restrictedAccessUserIds: string[];
      openingRecordJson: Record<string, unknown>;
      fieldsJson: Record<string, unknown>;
    }> = [];

    for (const m of lockedMatters) {
      if (isClosedArchivedOrAbortedMatterStatus(m.matterStatusId, choiceCtx.values)) continue;
      const leaverHoldsRoleOnMatter =
        m.responsiblePartnerId === fromLeaverId ||
        m.supervisingPartnerId === fromLeaverId ||
        m.leadFeeEarnerId === fromLeaverId ||
        (m.teamMemberIds ?? []).includes(fromLeaverId) ||
        m.relationshipPartnerId === fromLeaverId ||
        m.recordOwnerId === fromLeaverId;
      if (heldBackMatterIds.has(m.id)) {
        if (leaverHoldsRoleOnMatter) {
          actuallyHeldBackMatterIds.add(m.id);
        }
        continue;
      }

      const prevMatter = structuredClone(m);
      const movedRoles: string[] = [];
      const movedRoleKeys = new Set<MatterHandoverRoleKey>();

      if (m.responsiblePartnerId === fromLeaverId) {
        m.responsiblePartnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Responsible partner');
        movedRoleKeys.add('responsiblePartner');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'responsiblePartnerId',
          outcome: 'moved',
        });
      }
      if (m.supervisingPartnerId === fromLeaverId) {
        m.supervisingPartnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Supervising partner');
        movedRoleKeys.add('supervisingPartner');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'supervisingPartnerId',
          outcome: 'moved',
        });
      }
      if (m.leadFeeEarnerId === fromLeaverId) {
        m.leadFeeEarnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Lead fee earner');
        movedRoleKeys.add('leadFeeEarner');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'leadFeeEarnerId',
          outcome: 'moved',
        });
      }
      if ((m.teamMemberIds ?? []).includes(fromLeaverId)) {
        const nextTeam = Array.from(
          new Set(
            (m.teamMemberIds ?? []).map((id) => (id === fromLeaverId ? toEmployeeId : id)),
          ),
        );
        m.teamMemberIds = nextTeam;
        count += 1;
        movedRoles.push('Team member');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'teamMemberIds',
          outcome: 'moved',
        });
      }
      if (m.relationshipPartnerId === fromLeaverId) {
        m.relationshipPartnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Relationship partner');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'relationshipPartnerId',
          outcome: 'moved',
        });
      }
      if (m.recordOwnerId === fromLeaverId) {
        m.recordOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Record owner');
        ledgerInputs.push({
          recordType: 'matter',
          recordId: m.id,
          fieldKey: 'recordOwnerId',
          outcome: 'moved',
        });
      }

      if (movedRoles.length === 0) continue;
      if (movedRoleKeys.size > 0) {
        movedRolesByMatterId.set(m.id, movedRoleKeys);
      }

      const activeBarriersForMatter = activeBarriersByMatterId.get(m.id) ?? [];
      const hasActiveBarrier = activeBarriersForMatter.length > 0;
      const isStaffOnlyRestricted =
        !hasActiveBarrier && isStaffMatterRestricted(m);
      if (isStaffOnlyRestricted) {
        const nextRestricted = new Set(m.restrictedAccessUserIds ?? []);
        nextRestricted.delete(fromLeaverId);
        nextRestricted.add(toEmployeeId);
        m.restrictedAccessUserIds = Array.from(nextRestricted);
      }

      const meta = computeMatterRestrictionMetadataForStore(
        m,
        staffPeople,
        teams,
        effectiveTenantConfig,
      );
      m.hasEthicalWall = hasActiveBarrier;
      m.restrictedAccessUserIds = [...meta.restrictedAccessUserIds];
      m.updatedAt = nowIso;
      m.updatedById = byId;

      const openingRecordJson: Record<string, unknown> = {
        teamMemberIds: [...(m.teamMemberIds ?? [])],
        relationshipPartnerId: m.relationshipPartnerId ?? null,
        recordOwnerId: m.recordOwnerId ?? null,
        hasRestrictedAccessUserIds: meta.restrictedAccessUserIds.length > 0,
        restrictedAccessUserIdsFallback: [...meta.restrictedAccessUserIds],
      };
      const rawTeamMemberRoles = (
        m as unknown as { teamMemberRoles?: Array<Record<string, unknown>> }
      ).teamMemberRoles;
      if (Array.isArray(rawTeamMemberRoles)) {
        const remappedRoles = rawTeamMemberRoles.map((entry) =>
          entry && entry.personId === fromLeaverId
            ? { ...entry, personId: toEmployeeId }
            : entry,
        );
        const dedupedRoles: Array<Record<string, unknown>> = [];
        const seenPersonRole = new Set<string>();
        for (const r of remappedRoles) {
          const key = `${String(r?.personId ?? '')}:${String(r?.role ?? '')}`;
          if (seenPersonRole.has(key)) continue;
          seenPersonRole.add(key);
          dedupedRoles.push(r);
        }
        openingRecordJson.teamMemberRoles = dedupedRoles;
      }

      const fieldsJson: Record<string, unknown> = {
        ...(m.updatedById ? { updatedById: m.updatedById } : {}),
      };

      matterBatchUpdates.push({
        id: m.id,
        responsiblePartnerId: m.responsiblePartnerId ?? null,
        supervisingPartnerId: m.supervisingPartnerId ?? null,
        leadFeeEarnerId: m.leadFeeEarnerId ?? null,
        isStaffMatter: Boolean(m.isStaffMatter),
        hasEthicalWall: hasActiveBarrier,
        restrictedAccessUserIds: [...meta.restrictedAccessUserIds],
        openingRecordJson,
        fieldsJson,
      });

      changedMatters.push({ matter: m, prevMatter });
      auditEntries.push({
        recordType: 'matter',
        recordId: m.id,
        action: 'assign',
        field: `Leaver reassignment (${movedRoles.join(', ')})`,
        oldValue: `${fromName} (${fromLeaverId})`,
        newValue: `${toName} (${toEmployeeId})`,
        byId,
        at: nowIso,
      });
    }

    // Persist matters, people, organisations in bulk / TX (JSONB owner patches preserve concurrent edits, R1143).
    await handoverRepo.batchUpdateMattersForLeaverInTx(
      tx,
      reassignCtx,
      matterBatchUpdates,
      { actorId: byId, nowIso },
    );
    await handoverRepo.batchPatchPersonOwnersInTx(
      tx,
      reassignCtx,
      personOwnerPatches,
      { actorId: byId, nowIso },
    );
    await handoverRepo.batchPatchOrganisationOwnersInTx(
      tx,
      reassignCtx,
      orgOwnerPatches,
      { actorId: byId, nowIso },
    );

    // 9. Cancel affected open interactive proposals (`R1106`, `R1134`, `R1145`).
    for (const prop of openProposals) {
      if (prop.status !== 'proposed') continue;
      const incomingIsLeaver = prop.toPersonId === fromLeaverId;
      if (prop.matterId && heldBackMatterIds.has(prop.matterId) && !incomingIsLeaver) {
        if (prop.fromPersonId === fromLeaverId) {
          actuallyHeldBackMatterIds.add(prop.matterId);
        }
        continue;
      }
      const movedRoles = prop.matterId ? movedRolesByMatterId.get(prop.matterId) : undefined;
      const selectedRoleMoved =
        Boolean(movedRoles) && prop.rolesToTransfer.some((r) => movedRoles!.has(r));
      if (!incomingIsLeaver && !selectedRoleMoved) continue;
      await handoverRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, reassignCtx, {
        handoverId: prop.id,
        actorId: byId,
        nowIso,
        decisionNote: incomingIsLeaver
          ? 'Cancelled because the proposed recipient has left the firm.'
          : 'Cancelled because ownership moved during a leaver handover.',
      });
    }

    // 10. Transfer linked child records via HANDOVER_RECORD_PARTICIPANTS (`R1133`, `R1137`).
    const changedTasks: Array<{ task: Task }> = [];
    const changedQuotes: Array<{ id: string; matterId?: string | null; personId?: string | null; organisationId?: string | null }> = [];
    const changedKeyDates: Array<{ id: string; matterId?: string | null }> = [];
    const changedRegisterRecords: Array<{ id: string; matterId?: string | null; personId?: string | null; organisationId?: string | null }> = [];
    let flaggedManualRegisterCount = 0;
    for (const participant of HANDOVER_RECORD_PARTICIPANTS) {
      const partRes = await participant.transferForPersonInTx({
        tx,
        ctx: reassignCtx,
        fromPersonId: fromLeaverId,
        toPersonId: toEmployeeId,
        undertakingsToPersonId: effectiveUndertakingsRecipientId,
        recipientPerms,
        actorId: byId,
        nowIso,
        heldBackMatterIds,
        undertakingsHeldBackMatterIds,
        heldBackEnquiryIdToMatterIds: heldBackIndirectMaps.enquiryIdToMatterIds,
        heldBackQuoteIdToMatterIds: heldBackIndirectMaps.quoteIdToMatterIds,
        heldBackKeyDateIdToMatterIds: heldBackIndirectMaps.keyDateIdToMatterIds,
        undertakingsHeldBackEnquiryIdToMatterIds: undertakingsIndirectMaps.enquiryIdToMatterIds,
        registerTypeMap: choiceCtx.registerTypeMap,
        allPeople: people,
        teams,
        rbacConfig: effectiveRbac,
        tenantConfig: effectiveTenantConfig,
      });
      for (const hitMid of partRes.heldBackMatterIdsHit ?? []) {
        actuallyHeldBackMatterIds.add(hitMid);
      }
      flaggedManualRegisterCount += partRes.flaggedManualRegisterCount ?? 0;
      for (const item of partRes.items) {
        ledgerInputs.push(item);
        if (item.outcome === 'moved') count += 1;
        if (item.outcome === 'moved') {
          const targetOwnerId = item.newOwnerId ?? toEmployeeId;
          const targetOwnerPerson = peopleById.get(targetOwnerId);
          const targetOwnerName = targetOwnerPerson
            ? personDisplayName(targetOwnerPerson)
            : toName;
          auditEntries.push({
            recordType: item.recordType as FirmAuditEntryInput['recordType'],
            recordId: item.recordId,
            action: 'assign',
            field: `Leaver reassignment (${item.fieldKey})`,
            oldValue: `${fromName} (${fromLeaverId})`,
            newValue: `${targetOwnerName} (${targetOwnerId})`,
            byId,
            at: nowIso,
          });
        }
      }
      if (participant.recordType === 'task') {
        for (const rec of partRes.movedRecords) {
          changedTasks.push({
            task: {
              id: rec.recordId,
              linkedRecords: rec.linkedRecords
                ? [...rec.linkedRecords]
                : rec.matterIds.map((mid) => ({
                    recordType: 'matter' as const,
                    recordId: mid,
                  })),
            } as Task,
          });
        }
      } else if (participant.recordType === 'quote') {
        for (const rec of partRes.movedRecords) {
          if (rec.outcome === 'moved') {
            changedQuotes.push({ id: rec.recordId, matterId: rec.matterIds[0] ?? null, personId: rec.personId ?? null, organisationId: rec.organisationId ?? null });
          }
        }
      } else if (participant.recordType === 'key_date') {
        for (const rec of partRes.movedRecords) {
          if (rec.outcome === 'moved') {
            changedKeyDates.push({ id: rec.recordId, matterId: rec.matterIds[0] ?? null });
            for (const mid of rec.matterIds) movedKeyDateMatterIdsSet.add(mid);
          }
        }
      } else if (participant.recordType === 'register_record') {
        for (const rec of partRes.movedRecords) {
          if (rec.outcome === 'moved') {
            changedRegisterRecords.push({ id: rec.recordId, matterId: rec.matterIds[0] ?? null, personId: rec.personId ?? null, organisationId: rec.organisationId ?? null });
          }
        }
      }
    }

    // 11. Transfer open Enquiries (skipping held-back matters).
    const openEnquiries = await handoverRepo.lockOpenEnquiriesForPersonInTx(
      tx,
      reassignCtx,
      fromLeaverId,
    );
    const enquiryUpdates: Array<{
      id: string;
      assignedToId: string;
      profileJson: Record<string, unknown>;
    }> = [];
    const changedEnquiries: Array<{ enquiry: Enquiry }> = [];
    for (const enq of openEnquiries) {
      if (!isEnquiryOpen({ status: enq.status } as Enquiry)) continue;
      if (enq.convertedMatterId && heldBackMatterIds.has(enq.convertedMatterId)) {
        actuallyHeldBackMatterIds.add(enq.convertedMatterId);
        continue;
      }
      enquiryUpdates.push({
        id: enq.id,
        assignedToId: toEmployeeId,
        profileJson: enq.profileJson,
      });
      count += 1;
      ledgerInputs.push({
        recordType: 'enquiry',
        recordId: enq.id,
        fieldKey: 'assignedToId',
        outcome: 'moved',
      });
      auditEntries.push({
        recordType: 'enquiry',
        recordId: enq.id,
        action: 'assign',
        field: 'Leaver reassignment (Assigned to)',
        oldValue: `${fromName} (${fromLeaverId})`,
        newValue: `${toName} (${toEmployeeId})`,
        byId,
        at: nowIso,
      });
      changedEnquiries.push({
        enquiry: {
          id: enq.id,
          convertedMatterId: enq.convertedMatterId,
          linkedPersonId: enq.linkedPersonId,
          linkedOrganisationId: enq.linkedOrganisationId,
        } as Enquiry,
      });
    }
    await handoverRepo.batchUpdateEnquiriesForHandoverInTx(
      tx,
      reassignCtx,
      enquiryUpdates,
      { actorId: byId, nowIso },
    );

    // 12. Cancel ALL pending internal outbox messages to the leaver (incl. digests, `R1133`).
    // R1134: Omit ledger rows for any message linked to a held-back matter (directly or via quote/enquiry).
    const heldBackQuoteIds = new Set<string>();
    const heldBackEnquiryIds = new Set<string>();
    if (heldBackMatterIds.size > 0) {
      const hbIds = Array.from(heldBackMatterIds);
      const [hbQ, hbE] = await Promise.all([
        tx.query<{ id: string }>(
          `SELECT id FROM public.quotes WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [reassignCtx.tenantId, hbIds],
        ),
        tx.query<{ id: string }>(
          `SELECT id FROM public.enquiries WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [reassignCtx.tenantId, hbIds],
        ),
      ]);
      for (const r of hbQ.rows) heldBackQuoteIds.add(r.id);
      for (const r of hbE.rows) heldBackEnquiryIds.add(r.id);
    }
    const outboxCancelRes = await outboxRepo.cancelAllPendingInternalOutboxItemsForLeaverInTx(
      tx,
      reassignCtx,
      { leaverPersonId: fromLeaverId, nowIso },
    );
    for (const em of outboxCancelRes.cancelledEmails) {
      const hitMids: string[] = [];
      if (em.matterId && heldBackMatterIds.has(em.matterId)) hitMids.push(em.matterId);
      if (em.quoteId) {
        for (const mid of heldBackIndirectMaps.quoteIdToMatterIds.get(em.quoteId) ?? []) {
          hitMids.push(mid);
        }
      }
      if (em.enquiryId) {
        for (const mid of heldBackIndirectMaps.enquiryIdToMatterIds.get(em.enquiryId) ?? []) {
          hitMids.push(mid);
        }
      }
      for (const mid of em.relatedMatterIds) {
        if (heldBackMatterIds.has(mid)) hitMids.push(mid);
      }
      if (hitMids.length > 0) {
        for (const mid of hitMids) actuallyHeldBackMatterIds.add(mid);
        continue;
      }
      ledgerInputs.push({
        recordType: 'outbox_email',
        recordId: em.id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox',
      });
    }
    for (const tm of outboxCancelRes.cancelledTeams) {
      const hitMids: string[] = [];
      if (tm.matterId && heldBackMatterIds.has(tm.matterId)) hitMids.push(tm.matterId);
      if (tm.quoteId) {
        for (const mid of heldBackIndirectMaps.quoteIdToMatterIds.get(tm.quoteId) ?? []) {
          hitMids.push(mid);
        }
      }
      if (tm.enquiryId) {
        for (const mid of heldBackIndirectMaps.enquiryIdToMatterIds.get(tm.enquiryId) ?? []) {
          hitMids.push(mid);
        }
      }
      for (const mid of tm.relatedMatterIds) {
        if (heldBackMatterIds.has(mid)) hitMids.push(mid);
      }
      if (hitMids.length > 0) {
        for (const mid of hitMids) actuallyHeldBackMatterIds.add(mid);
        continue;
      }
      ledgerInputs.push({
        recordType: 'outbox_teams',
        recordId: tm.id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox',
      });
    }

    // 13. Persist leaver handover header + reuse single open confirmation task per pair (`R1086`, `R1138`, `R1146`).
    const taskRepo = getTaskWorkflowRepository();
    const dueDateYmd = resolveTenantLocalDateAndHour(
      new Date(nowIso),
      tenantCfg.timeZone || 'Europe/London',
    ).localDate;
    const handoverId = await handoverRepo.allocateNextHandoverIdInTx(tx, reassignCtx);
    const existingConfirmTaskId = await handoverRepo.findOpenConfirmationTaskForPairInTx(
      tx,
      reassignCtx,
      fromLeaverId,
      toEmployeeId,
    );
    const confirmTaskId =
      existingConfirmTaskId ?? (await taskRepo.allocateNextTaskId(reassignCtx));
    if (!existingConfirmTaskId) {
      await taskRepo.putTask(reassignCtx, {
        id: confirmTaskId,
        reference: confirmTaskId,
        title: 'Confirm leaver handover',
        description:
          'Records from a colleague leaving the firm have been reassigned to you. Open this task to review the records you can view and confirm the handover.',
        taskTypeId: choiceCtx.defaultTaskTypeId,
        priorityId: choiceCtx.defaultTaskPriorityId,
        dueAt: dueDateYmd,
        assignedTeamId: null,
        assignedPersonId: toEmployeeId,
        assignedPersonIds: [toEmployeeId],
        status: 'To do',
        linkedRecords: [],
        autoTrigger: 'handover_confirm',
        idempotencyKey: `handover-confirm:${handoverId}`,
        createdById: byId,
        createdAt: nowIso,
        updatedById: byId,
        updatedAt: nowIso,
        completedById: null,
        completedAt: null,
        comments: [],
      });
    }

    await handoverRepo.createHandoverInTx(tx, reassignCtx, {
      id: handoverId,
      kind: 'leaver',
      matterId: null,
      fromPersonId: fromLeaverId,
      toPersonId: toEmployeeId,
      undertakingsToPersonId:
        effectiveUndertakingsRecipientId === toEmployeeId
          ? null
          : effectiveUndertakingsRecipientId,
      rolesToTransfer: ['leadFeeEarner', 'responsiblePartner', 'supervisingPartner'],
      moveTeamMembership: true,
      handoverNote: null,
      status: 'completed',
      proposedById: byId,
      proposedAt: nowIso,
      decidedById: byId,
      decidedAt: nowIso,
      confirmationTaskId: confirmTaskId,
    });

    // R1138: Non-confidential notification to separate undertakings recipient (zero counts/names/IDs).
    const movedUndertakingToSeparateRecipient =
      effectiveUndertakingsRecipientId !== toEmployeeId &&
      ledgerInputs.some(
        (i) =>
          i.recordType === 'register_record' &&
          i.outcome === 'moved' &&
          i.fieldKey === 'ownerId',
      );
    if (movedUndertakingToSeparateRecipient) {
      await enqueueNotificationInTx(
        tx,
        reassignCtx,
        {
          id: `NTF-LH-UND-${handoverId}`,
          recipientId: effectiveUndertakingsRecipientId,
          kind: 'general',
          title: 'Undertakings reassigned to you',
          detail:
            'Open undertakings from a colleague leaving the firm have been reassigned to you.',
          href: '/registers',
          recordId: handoverId,
          read: false,
          createdAt: nowIso,
          byId,
        },
        {
          byId,
          tenantConfig: effectiveTenantConfig,
          recipientPerson: undertakingsTargetEmp,
          accessAlreadyVerified: true,
        },
      );
    }

    const insertedItems = await handoverRepo.batchInsertHandoverItemsInTx(
      tx,
      reassignCtx,
      handoverId,
      ledgerInputs,
    );

    // R1135: Return ONLY the count of moved records the runner is permitted to view.
    const visibleItemsForRunner = await filterVisibleHandoverItemsInTx({
      tx,
      ctx: reassignCtx,
      items: insertedItems.filter((i) => i.outcome === 'moved'),
      viewerId: byId,
      viewer: actor,
      viewerPerms: actorPerms,
      registerTypeMap: choiceCtx.registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig: effectiveRbac,
    });
    const runnerVisibleMovedCount = visibleItemsForRunner.length;

    // 14. Leaver summary audit entry — NO count (`R1135`).
    auditEntries.push({
      recordType: 'person',
      recordId: fromLeaverId,
      action: 'assign',
      field: 'Leaver record reassignment',
      oldValue: fromLeaverId,
      newValue: `Completed leaver record handover to ${toName} (${toEmployeeId})`,
      byId,
      at: nowIso,
    });

    // R1134 / R1145: Urgent count-only staff-matter review task & restricted audit entry ONLY when something was really held back.
    const combinedHeldBackMatterIds = actuallyHeldBackMatterIds;
    let staffMatterUnassignedCount = 0;
    let staffMatterAlertExcludeIds: string[] = [
      fromLeaverId,
      toEmployeeId,
      effectiveUndertakingsRecipientId,
    ];
    if (combinedHeldBackMatterIds.size > 0) {
      const heldBackCount = combinedHeldBackMatterIds.size;
      const allConflictedPartyIds = new Set<string>([
        fromLeaverId,
        toEmployeeId,
        effectiveUndertakingsRecipientId,
      ]);
      for (const mId of combinedHeldBackMatterIds) {
        const m = lockedMatterById.get(mId);
        if (m) {
          if (m.clientId) allConflictedPartyIds.add(m.clientId);
          for (const cid of m.additionalClientIds ?? []) allConflictedPartyIds.add(cid);
        }
        for (const pid of partyPersonIdsByMatterId.get(mId) ?? []) {
          allConflictedPartyIds.add(pid);
        }
      }
      staffMatterAlertExcludeIds = Array.from(allConflictedPartyIds);
      const eligibleStaffReviewers = resolveEligibleReviewTaskAssignees({
        trigger: 'staff_matter_leaver_reassignment',
        excludedPersonIds: allConflictedPartyIds,
        allPeople: people,
        teams,
        rbacConfig: effectiveRbac,
        tenantConfig: tenantCfg,
      });

      const staffReviewKey = `staff-matter-leaver-reassignment:${fromLeaverId}:${toEmployeeId}:${effectiveUndertakingsRecipientId}:${heldBackCount}`;
      const existingStaffTasks = await taskRepo.listTasksByIdsOrIdempotencyKeysInTx<Task>(tx, reassignCtx, {
        idempotencyKeys: [staffReviewKey],
        openOnly: true,
      });
      if (!existingStaffTasks.some((t) => t.status !== 'Done' && t.status !== 'Cancelled')) {
        const staffTaskId = await taskRepo.allocateNextTaskId(reassignCtx);
        await taskRepo.putTask(reassignCtx, {
          id: staffTaskId,
          reference: staffTaskId,
          title: 'Staff matter leaver handover review',
          description: `${heldBackCount} staff matter${heldBackCount === 1 ? '' : 's'} could not be reassigned automatically during a leaver handover. Someone holding both matter:reassign_ownership and access to the matter must propose an interactive handover to an eligible colleague.`,
          taskTypeId: choiceCtx.defaultTaskTypeId,
          priorityId: choiceCtx.defaultTaskPriorityId,
          dueAt: dueDateYmd,
          assignedTeamId: null,
          assignedPersonId: eligibleStaffReviewers[0] ?? null,
          assignedPersonIds: eligibleStaffReviewers,
          status: 'To do',
          linkedRecords: [],
          autoTrigger: 'staff_matter_leaver_reassignment',
          excludedPersonIds: staffMatterAlertExcludeIds,
          idempotencyKey: staffReviewKey,
          createdById: byId,
          createdAt: nowIso,
          updatedById: byId,
          updatedAt: nowIso,
          completedById: null,
          completedAt: null,
          comments: [],
        });
        if (eligibleStaffReviewers.length === 0) {
          staffMatterUnassignedCount = 1;
        }
      }
      auditEntries.push({
        recordType: 'matter_handover',
        recordId: handoverId,
        action: 'staff_matter_review',
        field: 'staff_matter_hold_back',
        oldValue: 'auto_transfer',
        newValue: 'review_required',
        byId,
        at: nowIso,
      });
    }

    // R1137 / R1142: Count-only Risk & Compliance review task with its own trigger when registers were flagged_manual.
    let flaggedRegisterUnassignedCount = 0;
    const flaggedExcludeIds = [
      fromLeaverId,
      toEmployeeId,
      effectiveUndertakingsRecipientId,
    ];
    if (flaggedManualRegisterCount > 0) {
      const flagKey = `flagged-register-leaver-reassignment:${fromLeaverId}:${toEmployeeId}:${flaggedManualRegisterCount}`;
      const existingFlagTasks = await taskRepo.listTasksByIdsOrIdempotencyKeysInTx<Task>(tx, reassignCtx, {
        idempotencyKeys: [flagKey],
        openOnly: true,
      });
      if (!existingFlagTasks.some((t) => t.status !== 'Done' && t.status !== 'Cancelled')) {
        const eligibleRcIds = resolveEligibleReviewTaskAssignees({
          trigger: 'flagged_register_leaver_reassignment',
          excludedPersonIds: new Set(flaggedExcludeIds),
          allPeople: people,
          teams,
          rbacConfig: effectiveRbac,
          tenantConfig: tenantCfg,
        });
        const flagTaskId = await taskRepo.allocateNextTaskId(reassignCtx);
        await taskRepo.putTask(reassignCtx, {
          id: flagTaskId,
          reference: flagTaskId,
          title: 'Register records requiring manual reassignment',
          description: `${flaggedManualRegisterCount} register record${flaggedManualRegisterCount === 1 ? '' : 's'} required manual reassignment after a leaver handover because the replacement lacked permission or approval eligibility.`,
          taskTypeId: choiceCtx.defaultTaskTypeId,
          priorityId: choiceCtx.defaultTaskPriorityId,
          dueAt: dueDateYmd,
          assignedTeamId: null,
          assignedPersonId: eligibleRcIds[0] ?? null,
          assignedPersonIds: eligibleRcIds,
          status: 'To do',
          linkedRecords: [],
          autoTrigger: 'flagged_register_leaver_reassignment',
          excludedPersonIds: flaggedExcludeIds,
          idempotencyKey: flagKey,
          createdById: byId,
          createdAt: nowIso,
          updatedById: byId,
          updatedAt: nowIso,
          completedById: null,
          completedAt: null,
          comments: [],
        });
        if (eligibleRcIds.length === 0) {
          flaggedRegisterUnassignedCount = 1;
        }
      }
    }

    if (auditEntries.length > 0) {
      await auditRepo.appendAuditEntries(reassignCtx, auditEntries);
    }

    // 15. Count-only Risk & Compliance barrier review tasks (extended with quotes/key dates/registers).
    const reviewOutcome = await createAllLeaverBarrierReviewTasksInTx(reassignCtx, tx, {
      fromLeaverId,
      toEmployeeId,
      changedMatters,
      changedPeople,
      changedOrganisations,
      changedTasks,
      changedEnquiries,
      changedQuotes,
      changedKeyDates,
      changedRegisterRecords,
      knownMatters: lockedMatters,
      people,
      teams,
      rbacConfig: effectiveRbac,
      tenantConfig: tenantCfg,
      reviewTaskTypeId: choiceCtx.defaultTaskTypeId,
      normalPriorityId: choiceCtx.defaultTaskPriorityId,
      dueDateYmd,
      byId,
      nowIso,
    });

    // R1140: Queue SharePoint permission updates inside the handover TX for ALL moved provisioned matters.
    if (changedMatters.length > 0) {
      const docRepo = getRepositorySingleton();
      const provisionedLocations = await docRepo.listProvisionedLocationsForMattersInTx(
        tx,
        reassignCtx,
        changedMatters.map((cm) => cm.matter.id),
      );
      if (provisionedLocations.length > 0) {
        const queuedJobs = provisionedLocations.map((loc) => ({
          id: `job-perm-${randomUUID()}`,
          tenantId: reassignCtx.tenantId,
          correlationId: `corr-leaver-reassign-${loc.matterId}-${handoverId}`,
          storeId: loc.storeId,
          matterId: loc.matterId,
          jobType: 'recalculate_permissions' as const,
          status: 'queued' as const,
          attemptCount: 0,
          maxAttempts: 3,
          triggeredByUserId: byId,
          triggerEvent: 'matter.leaver_handover',
          payload: {
            locationId: loc.id,
            handoverId,
          },
          result: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        }));
        const insertedJobs = await docRepo.insertQueuedLifecycleJobsInTx(
          tx,
          reassignCtx,
          queuedJobs,
        );
        enqueuedSharePointCount = insertedJobs.length;
      }
    }

    const hrChecklist = buildHrChecklistForLeaver({
      fromLeaverId,
      people: staffPeople,
      teams,
      viewer: actor,
      rbacConfig: effectiveRbac,
      tenantConfig: effectiveTenantConfig,
      tenantId: reassignCtx.tenantId,
    });

    return {
      committed: true as const,
      handoverId,
      count: runnerVisibleMovedCount,
      people,
      teams,
      rbacConfig: effectiveRbac,
      effectiveTenantConfig,
      unassignedBarrierReviewCount: reviewOutcome.unassignedReviewCount,
      unassignedAffectedRecordCount: reviewOutcome.unassignedAffectedRecordCount,
      staffMatterUnassignedCount,
      staffMatterAlertExcludeIds,
      flaggedRegisterUnassignedCount,
      flaggedExcludeIds,
      hrChecklist: hrChecklist ?? undefined,
      lockedMatterById,
    };
  });

  if (!txResult.committed) {
    return txResult.result as unknown as ReassignLeaverResult;
  }

  // R1140: Kick off queued SharePoint updates in the background (max 4 at a time; never fails handover).
  if (enqueuedSharePointCount > 0) {
    try {
      scheduleDocumentLifecycleDrainInBackground(reassignCtx, {
        tenantConfig: txResult.effectiveTenantConfig,
        maxConcurrency: 4,
      });
    } catch (err) {
      logLeaverSharePointSyncError(
        reassignCtx.tenantId,
        err,
        `corr-leaver-reassign-${txResult.handoverId}`,
      );
    }
  }

  // Sync Outlook key date calendars for moved open key dates (explicit tenantConfig; never fails handover).
  if (movedKeyDateMatterIdsSet.size > 0) {
    try {
      await syncKeyDateCalendarsForMatterIds(
        reassignCtx,
        Array.from(movedKeyDateMatterIdsSet),
        {
          tenantConfig: txResult.effectiveTenantConfig,
          nowIso,
        },
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'leaver.calendar_sync_error',
          tenantId: reassignCtx.tenantId,
          correlationId: reassignCtx.correlationId,
          code: (err as { code?: string })?.code ?? 'unavailable',
        }),
      );
    }
  }

  if (txResult.unassignedBarrierReviewCount > 0) {
    try {
      await notifyUnassignedLeaverBarrierReviews({
        ctx: reassignCtx,
        people: txResult.people,
        teams: txResult.teams,
        rbacConfig: txResult.rbacConfig,
        tenantConfig: tenantCfg,
        unassignedCount: txResult.unassignedBarrierReviewCount,
        affectedRecordCount: txResult.unassignedAffectedRecordCount,
        excludePersonIds: new Set(txResult.flaggedExcludeIds),
        byId,
        nowIso,
      });
    } catch {
      // Operational admin alert failure must not fail committed leaver reassignment.
    }
  }
  if (txResult.staffMatterUnassignedCount > 0) {
    try {
      await notifyUnassignedLeaverBarrierReviews({
        ctx: reassignCtx,
        people: txResult.people,
        teams: txResult.teams,
        rbacConfig: txResult.rbacConfig,
        tenantConfig: tenantCfg,
        unassignedCount: txResult.staffMatterUnassignedCount,
        affectedRecordCount: txResult.staffMatterUnassignedCount,
        excludePersonIds: new Set(txResult.staffMatterAlertExcludeIds),
        byId,
        nowIso,
      });
    } catch {
      // Operational admin alert failure must not fail committed leaver reassignment.
    }
  }
  if (txResult.flaggedRegisterUnassignedCount > 0) {
    try {
      await notifyUnassignedLeaverBarrierReviews({
        ctx: reassignCtx,
        people: txResult.people,
        teams: txResult.teams,
        rbacConfig: txResult.rbacConfig,
        tenantConfig: tenantCfg,
        unassignedCount: txResult.flaggedRegisterUnassignedCount,
        affectedRecordCount: txResult.flaggedRegisterUnassignedCount,
        excludePersonIds: new Set(txResult.flaggedExcludeIds),
        byId,
        nowIso,
      });
    } catch {
      // Operational admin alert failure must not fail committed leaver reassignment.
    }
  }

  // R1135 / R1148: Never return unassignedBarrierReviewCount; omit hrChecklist when runner cannot view employment.
  return {
    reassignedCount: txResult.count,
    handoverId: txResult.handoverId,
    notice: LEAVER_HIDDEN_RECORDS_NOTICE,
    ...(txResult.hrChecklist !== undefined ? { hrChecklist: txResult.hrChecklist } : {}),
  };
}

function emptyCounts(): LeaverHandoverCountsByType {
  return {
    matters: 0,
    tasks: 0,
    enquiries: 0,
    quotes: 0,
    keyDates: 0,
    registerRecords: 0,
    people: 0,
    organisations: 0,
    total: 0,
  };
}

function tallyItemsByRecordType(
  items: ReadonlyArray<{ recordType: MatterHandoverItemRecordType; recordId: string }>,
): LeaverHandoverCountsByType {
  const seen = {
    matter: new Set<string>(),
    task: new Set<string>(),
    enquiry: new Set<string>(),
    quote: new Set<string>(),
    key_date: new Set<string>(),
    register_record: new Set<string>(),
    person: new Set<string>(),
    organisation: new Set<string>(),
  };
  for (const item of items) {
    if (item.recordType === 'matter') seen.matter.add(item.recordId);
    else if (item.recordType === 'task') seen.task.add(item.recordId);
    else if (item.recordType === 'enquiry') seen.enquiry.add(item.recordId);
    else if (item.recordType === 'quote') seen.quote.add(item.recordId);
    else if (item.recordType === 'key_date') seen.key_date.add(item.recordId);
    else if (item.recordType === 'register_record') seen.register_record.add(item.recordId);
    else if (item.recordType === 'person') seen.person.add(item.recordId);
    else if (item.recordType === 'organisation') seen.organisation.add(item.recordId);
  }
  const matters = seen.matter.size;
  const tasks = seen.task.size;
  const enquiries = seen.enquiry.size;
  const quotes = seen.quote.size;
  const keyDates = seen.key_date.size;
  const registerRecords = seen.register_record.size;
  const people = seen.person.size;
  const organisations = seen.organisation.size;
  return {
    matters,
    tasks,
    enquiries,
    quotes,
    keyDates,
    registerRecords,
    people,
    organisations,
    total:
      matters +
      tasks +
      enquiries +
      quotes +
      keyDates +
      registerRecords +
      people +
      organisations,
  };
}

/**
 * Confirms receipt of a unified leaver handover (`S2-06b`, `R1138`).
 * Only the named replacement recipient (`toPersonId`) may confirm it.
 */
export async function confirmLeaverHandoverRecord(
  ctx: TenantContext,
  input: { readonly handoverId: string },
): Promise<ConfirmLeaverHandoverResult> {
  const handoverId = input.handoverId?.trim();
  if (!handoverId) {
    return {
      ...buildActionDenied('FORBIDDEN', 'Handover not found.'),
      message: 'Handover not found.',
    };
  }
  const handoverRepo = getMatterHandoverRepository();
  const taskRepo = getTaskWorkflowRepository();
  const auditRepo = getAuditRepository();
  const nowIso = new Date().toISOString();

  return handoverRepo.withTenantTransaction(ctx, async (tx) => {
    const handover = await handoverRepo.getHandoverByIdInTx(tx, ctx, handoverId, {
      forUpdate: true,
    });
    if (
      !handover ||
      handover.kind !== 'leaver' ||
      handover.toPersonId !== ctx.actorId
    ) {
      return {
        ...buildActionDenied('FORBIDDEN', 'Handover not found.'),
        message: 'Handover not found.',
      };
    }
    if (handover.confirmedAt) {
      return { ok: true, handover };
    }

    // R1146: Confirm ALL unconfirmed leaver handovers sharing the same confirmation task.
    const siblingHandovers = handover.confirmationTaskId
      ? await handoverRepo.listHandoversByConfirmationTaskIdInTx(
          tx,
          ctx,
          handover.confirmationTaskId,
          { forUpdate: true },
        )
      : [handover];
    const toConfirm = siblingHandovers.filter(
      (h) => h.kind === 'leaver' && h.toPersonId === ctx.actorId && !h.confirmedAt,
    );
    let updated = handover;
    const confirmAudits: FirmAuditEntryInput[] = [];
    for (const h of toConfirm) {
      const hUpdated = await handoverRepo.updateHandoverInTx(tx, ctx, {
        handoverId: h.id,
        confirmedAt: nowIso,
        confirmedById: ctx.actorId,
        nowIso,
      });
      if (h.id === handover.id) updated = hUpdated;
      confirmAudits.push({
        recordType: 'matter_handover',
        recordId: h.id,
        action: 'update',
        field: 'confirmation',
        oldValue: 'unconfirmed',
        newValue: 'confirmed',
        byId: ctx.actorId,
        at: nowIso,
      });
    }

    if (handover.confirmationTaskId) {
      const taskRows = await taskRepo.listTasksByIdsOrIdempotencyKeysInTx<Task>(tx, ctx, {
        ids: [handover.confirmationTaskId],
        openOnly: false,
      });
      const task = taskRows[0];
      if (task && task.status !== 'Done' && task.status !== 'Cancelled') {
        await taskRepo.putTask(ctx, {
          ...task,
          status: 'Done',
          completedAt: nowIso,
          completedById: ctx.actorId,
          updatedAt: nowIso,
          updatedById: ctx.actorId,
        });
      }
    }

    if (confirmAudits.length > 0) {
      await auditRepo.appendAuditEntries(ctx, confirmAudits);
    }

    return { ok: true, handover: updated };
  });
}

/**
 * Computes live viewer-filtered leaver handover counts when opening a `handover_confirm` task (`R1138`).
 * Never relies on stored counts.
 */
export async function loadLeaverHandoverConfirmationSummary(
  ctx: TenantContext,
  params: {
    readonly confirmationTaskId: string;
    readonly taskStatus: string;
    readonly viewerId: string;
    readonly viewer?: Person | null;
    readonly viewerPerms: ReadonlySet<PermissionKey>;
    readonly allPeople: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly tenantConfig: TenantConfiguration;
  },
): Promise<LeaverHandoverConfirmationSummary | null> {
  const handoverRepo = getMatterHandoverRepository();
  const handovers = await handoverRepo.listHandoversByConfirmationTaskId(
    ctx,
    params.confirmationTaskId,
  );
  const leaverHandovers = handovers.filter((h) => h.kind === 'leaver');
  const handover = leaverHandovers[0];
  if (!handover) {
    return null;
  }

  return handoverRepo.withTenantReadTransaction(ctx, async (tx) => {
    const choiceCtx = await loadMatterChoiceAndRegisterContextInTx(
      tx,
      ctx,
      params.tenantConfig,
    );
    // R1146: Combine items across ALL unconfirmed leaver handovers sharing this confirmation task.
    const unconfirmed = leaverHandovers.filter((h) => !h.confirmedAt);
    const scopeHandovers = unconfirmed.length > 0 ? unconfirmed : leaverHandovers;
    const itemLists = await Promise.all(
      scopeHandovers.map((h) => handoverRepo.listHandoverItems(ctx, h.id)),
    );
    const items = itemLists.flat();
    const movedAndFlagged = items.filter(
      (i) => i.outcome === 'moved' || i.outcome === 'flagged_manual',
    );
    const visible = await filterVisibleHandoverItemsInTx({
      tx,
      ctx,
      items: movedAndFlagged,
      viewerId: params.viewerId,
      viewer: params.viewer,
      viewerPerms: params.viewerPerms,
      registerTypeMap: choiceCtx.registerTypeMap,
      allPeople: params.allPeople,
      teams: params.teams,
      rbacConfig: params.rbacConfig,
    });
    const movedVisible = visible.filter((i) => i.outcome === 'moved');
    const flaggedVisible = visible.filter((i) => i.outcome === 'flagged_manual');
    const canConfirm =
      scopeHandovers.some((h) => h.toPersonId === params.viewerId && !h.confirmedAt) &&
      params.taskStatus !== 'Done' &&
      params.taskStatus !== 'Cancelled';

    return {
      handover,
      movedCounts: tallyItemsByRecordType(movedVisible),
      flaggedManualCount: flaggedVisible.length,
      notice: LEAVER_HIDDEN_RECORDS_NOTICE,
      canConfirm,
    };
  });
}

/**
 * Computes exact, viewer-filtered record totals for a leaver handover preview (`R1139`),
 * batching visibility filtering in slices of `LEAVER_HANDOVER_PREVIEW_LIMIT` (500) so memory
 * stays bounded while counts stay exact even past 500 records.
 * `hrChecklist` is strictly `null` unless `canViewEmployment === true` (direct reports count as HR info).
 */
export async function loadLeaverHandoverPreviewForViewer(
  ctx: TenantContext,
  params: {
    readonly leaverPersonId: string;
    readonly viewer?: Person | null;
    readonly viewerPerms: ReadonlySet<PermissionKey>;
    readonly allPeople: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly tenantConfig: TenantConfiguration;
    readonly canViewEmployment: boolean;
  },
): Promise<LeaverHandoverPreviewSummary> {
  const handoverRepo = getMatterHandoverRepository();
  const nowIso = new Date().toISOString();

  return handoverRepo.withTenantReadTransaction(ctx, async (tx) => {
    const choiceCtx = await loadMatterChoiceAndRegisterContextInTx(
      tx,
      ctx,
      params.tenantConfig,
    );
    const closedStatusIds = choiceCtx.values
      .filter((v) =>
        isClosedArchivedOrAbortedMatterStatus(v.id, [...choiceCtx.values]),
      )
      .map((v) => v.id);

    const [
      matterRes,
      taskRes,
      enqRes,
      quoteRes,
      kdRes,
      regRes,
      personRes,
      orgRes,
    ] = await Promise.all([
      tx.query<{ id: string }>(
        `SELECT id FROM public.matters
          WHERE tenant_id = $1
            AND (cardinality($3::text[]) = 0 OR NOT (status_id = ANY($3::text[])))
            AND (
              responsible_partner_id = $2
              OR responsible_fee_earner_id = $2
              OR supervisor_id = $2
              OR (jsonb_typeof(opening_record_json->'teamMemberIds') = 'array' AND (opening_record_json->'teamMemberIds') ? $2)
              OR opening_record_json->>'relationshipPartnerId' = $2
              OR opening_record_json->>'recordOwnerId' = $2
            )
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId, closedStatusIds],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.tasks
          WHERE tenant_id = $1
            AND status NOT IN ('Done', 'Cancelled')
            AND COALESCE(auto_trigger, profile_json->>'autoTrigger', '') NOT IN (${[
              'handover_accept',
              'handover_confirm',
              ...ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
            ]
              .map((k) => `'${k}'`)
              .join(', ')})
            AND (
              assigned_person_id = $2
              OR (jsonb_typeof(assigned_person_ids_json) = 'array' AND assigned_person_ids_json ? $2)
            )
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.enquiries
          WHERE tenant_id = $1
            AND assigned_to_id = $2
            AND status NOT IN ('Converted', 'Declined', 'Referred out', 'No response')
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.quotes
          WHERE tenant_id = $1
            AND prepared_by_id = $2
            AND status IN ('Draft', 'Internal review', 'Sent', 'Awaiting response')
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.key_dates
          WHERE tenant_id = $1
            AND status IN ('Active', 'Due soon', 'Overdue', 'Extended')
            AND jsonb_typeof(responsible_person_ids) = 'array'
            AND responsible_person_ids ? $2
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{
        id: string;
        register_type_key: string;
        status: string;
        owner_id: string | null;
        assigned_approver_id: string | null;
      }>(
        `SELECT id, register_type_key, status, owner_id, assigned_approver_id
           FROM public.register_records
          WHERE tenant_id = $1
            AND (owner_id = $2 OR assigned_approver_id = $2)
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.people
          WHERE tenant_id = $1
            AND merged_into_id IS NULL
            AND id <> $2
            AND (
              profile_json->>'relationshipOwnerId' = $2
              OR profile_json->>'recordOwnerId' = $2
              OR profile_json->>'verificationReviewerId' = $2
            )
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
      tx.query<{ id: string }>(
        `SELECT id FROM public.organisations
          WHERE tenant_id = $1
            AND merged_into_id IS NULL
            AND (
              profile_json->>'relationshipPartnerId' = $2
              OR profile_json->>'recordOwnerId' = $2
              OR profile_json->>'reviewerId' = $2
            )
          ORDER BY id ASC`,
        [ctx.tenantId, params.leaverPersonId],
      ),
    ]);

    // R1147: Share transferable register rule (approval registers count ONLY pending assignedApproverId; ignore unknown types).
    const openRegisterRows = regRes.rows.filter((row) =>
      isRegisterRecordTransferableByLeaver({
        registerType: choiceCtx.registerTypeMap.get(row.register_type_key),
        status: row.status,
        ownerId: row.owner_id,
        assignedApproverId: row.assigned_approver_id,
        leaverPersonId: params.leaverPersonId,
      }).transferable,
    );
    const openUndertakingIdSet = new Set(
      openRegisterRows
        .filter((r) => r.register_type_key === 'undertaking')
        .map((r) => r.id),
    );

    const candidateItems: Array<{
      id: string;
      tenantId: string;
      handoverId: string;
      recordType: MatterHandoverItemRecordType;
      recordId: string;
      fieldKey: string;
      outcome: MatterHandoverItemOutcome;
      occurredAt: string;
    }> = [
      ...matterRes.rows.map((r) => ({ id: `p-m-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'matter' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...taskRes.rows.map((r) => ({ id: `p-t-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'task' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...enqRes.rows.map((r) => ({ id: `p-e-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'enquiry' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...quoteRes.rows.map((r) => ({ id: `p-q-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'quote' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...kdRes.rows.map((r) => ({ id: `p-k-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'key_date' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...openRegisterRows.map((r) => ({ id: `p-r-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'register_record' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...personRes.rows.map((r) => ({ id: `p-p-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'person' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
      ...orgRes.rows.map((r) => ({ id: `p-o-${r.id}`, tenantId: ctx.tenantId, handoverId: 'preview', recordType: 'organisation' as const, recordId: r.id, fieldKey: 'owner', outcome: 'moved' as const, occurredAt: nowIso })),
    ];

    const visibleItems: Array<{ recordType: MatterHandoverItemRecordType; recordId: string }> = [];
    let hasVisibleOpenUndertakings = false;
    for (let i = 0; i < candidateItems.length; i += LEAVER_HANDOVER_PREVIEW_LIMIT) {
      const chunk = candidateItems.slice(i, i + LEAVER_HANDOVER_PREVIEW_LIMIT);
      const visChunk = await filterVisibleHandoverItemsInTx({
        tx,
        ctx,
        items: chunk,
        viewerId: params.viewer?.id ?? ctx.actorId,
        viewer: params.viewer,
        viewerPerms: params.viewerPerms,
        registerTypeMap: choiceCtx.registerTypeMap,
        allPeople: params.allPeople,
        teams: params.teams,
        rbacConfig: params.rbacConfig,
      });
      for (const item of visChunk) {
        visibleItems.push(item);
      }
    }

    // R1147 & R1152: Surface viewer-filtered records previously flagged for manual
    // follow-up separately, intersected with still-open leaver-owned visible items so
    // each record is counted strictly once and reassigned/closed records drop out.
    const flaggedRes = await tx.query<{
      id: string;
      handover_id: string;
      record_type: MatterHandoverItemRecordType;
      record_id: string;
      field_key: string;
      outcome: MatterHandoverItemOutcome;
      occurred_at: Date | string;
    }>(
      `SELECT DISTINCT ON (hi.record_type, hi.record_id)
              hi.id, hi.handover_id, hi.record_type, hi.record_id, hi.field_key, hi.outcome, hi.occurred_at
         FROM public.matter_handover_items hi
         JOIN public.matter_handovers h
           ON h.tenant_id = hi.tenant_id
          AND h.id = hi.handover_id
        WHERE hi.tenant_id = $1
          AND h.kind = 'leaver'
          AND h.from_person_id = $2
          AND hi.outcome = 'flagged_manual'
        ORDER BY hi.record_type, hi.record_id, hi.occurred_at DESC`,
      [ctx.tenantId, params.leaverPersonId],
    );
    const visibleOpenKeys = new Set<string>(
      visibleItems.map((it) => `${it.recordType}:${it.recordId}`),
    );
    const activeFlaggedIds = new Set<string>();
    const activeFlaggedItems: LeaverFlaggedManualItem[] = [];
    for (const r of flaggedRes.rows) {
      const key = `${r.record_type}:${r.record_id}`;
      // Only keep flagged items that are STILL open, owned by this leaver, and visible to the viewer.
      if (visibleOpenKeys.has(key) && !activeFlaggedIds.has(key)) {
        activeFlaggedIds.add(key);
        activeFlaggedItems.push({
          recordType: r.record_type,
          recordId: r.record_id,
        });
      }
    }

    const transferableVisibleItems: typeof visibleItems = [];
    for (const item of visibleItems) {
      const key = `${item.recordType}:${item.recordId}`;
      if (activeFlaggedIds.has(key)) {
        continue;
      }
      transferableVisibleItems.push(item);
      if (item.recordType === 'register_record' && openUndertakingIdSet.has(item.recordId)) {
        hasVisibleOpenUndertakings = true;
      }
    }

    const hrChecklist = params.canViewEmployment
      ? buildHrChecklistForLeaver({
          fromLeaverId: params.leaverPersonId,
          people: params.allPeople,
          teams: params.teams,
          viewer: params.viewer ?? null,
          rbacConfig: params.rbacConfig,
          tenantConfig: params.tenantConfig,
          tenantId: ctx.tenantId,
        })
      : null;

    return {
      leaverId: params.leaverPersonId,
      counts:
        transferableVisibleItems.length > 0
          ? tallyItemsByRecordType(transferableVisibleItems)
          : emptyCounts(),
      flaggedManualCount: activeFlaggedIds.size,
      flaggedManualItems: activeFlaggedItems,
      hasVisibleOpenUndertakings,
      notice: LEAVER_HIDDEN_RECORDS_NOTICE,
      hrChecklist,
    };
  });
}
