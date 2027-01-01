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
  resolveTenantLocalDateAndHour,
  type FirmAuditEntryInput,
  type InformationBarrierRecord,
  type MatterHandoverItemOutcome,
  type MatterHandoverItemRecordType,
  type MatterHandoverRoleKey,
  type RbacConfiguration,
} from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import { isLeaverPerson } from '@/domain/employment';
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
import { notifyUnassignedLeaverBarrierReviews } from './notificationDeliveryServices';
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
import { computeMatterRestrictionMetadataForStore } from './storePostgresImport';

export const LEAVER_HIDDEN_RECORDS_NOTICE =
  "Records you can't view may also have moved";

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
}): LeaverHrChecklistItem[] {
  const { fromLeaverId, people, teams } = params;
  const items: LeaverHrChecklistItem[] = [];
  for (const p of people) {
    if (p.id === fromLeaverId || p.mergedIntoId) continue;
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

    // 2. Single load inside TX (`R1131`, `R1132`).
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
    const effectiveRbac = txRbacOverride
      ? mergeRbacConfigOverlay(
          getDefaultTenantRbacConfig(reassignCtx.tenantId),
          txRbacOverride,
        )
      : rbacConfig;
    const effectiveTenantConfig = { ...tenantCfg, rbac: effectiveRbac };

    // 3. In-TX rechecks of permissions, leaver status & active recipients (`R1132`).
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

    // 4. Discover candidate matters & lock STRICTLY: matters -> proposals -> linked records (`R1128`).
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

    // 5. Compute staff-matter hold-back sets for BOTH recipients (`R1134`).
    const heldBackMatterIds = new Set<string>();
    const undertakingsHeldBackMatterIds = new Set<string>();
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

    // 7. Transfer People & Organisations (CRM ownership).
    const changedPeople: Array<{ person: Person; prevPerson: Person }> = [];
    for (const p of people) {
      if (p.mergedIntoId) continue;
      const movedRoles: string[] = [];
      const prevPerson =
        p.relationshipOwnerId === fromLeaverId ||
        p.recordOwnerId === fromLeaverId ||
        p.verificationReviewerId === fromLeaverId
          ? structuredClone(p)
          : null;
      if (p.relationshipOwnerId === fromLeaverId) {
        p.relationshipOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Relationship owner');
        ledgerInputs.push({
          recordType: 'person',
          recordId: p.id,
          fieldKey: 'relationshipOwnerId',
          outcome: 'moved',
        });
      }
      if (p.recordOwnerId === fromLeaverId) {
        p.recordOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Record owner');
        ledgerInputs.push({
          recordType: 'person',
          recordId: p.id,
          fieldKey: 'recordOwnerId',
          outcome: 'moved',
        });
      }
      if (p.verificationReviewerId === fromLeaverId) {
        p.verificationReviewerId = toEmployeeId;
        count += 1;
        movedRoles.push('Verification reviewer');
        ledgerInputs.push({
          recordType: 'person',
          recordId: p.id,
          fieldKey: 'verificationReviewerId',
          outcome: 'moved',
        });
      }
      if (movedRoles.length > 0 && prevPerson) {
        p.updatedAt = nowIso;
        p.updatedById = byId;
        changedPeople.push({ person: p, prevPerson });
        auditEntries.push({
          recordType: 'person',
          recordId: p.id,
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
    for (const o of organisations) {
      if (o.mergedIntoId) continue;
      const movedRoles: string[] = [];
      const prevOrg =
        o.relationshipPartnerId === fromLeaverId ||
        o.recordOwnerId === fromLeaverId ||
        o.reviewerId === fromLeaverId
          ? structuredClone(o)
          : null;
      if (o.relationshipPartnerId === fromLeaverId) {
        o.relationshipPartnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Relationship partner');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: o.id,
          fieldKey: 'relationshipPartnerId',
          outcome: 'moved',
        });
      }
      if (o.recordOwnerId === fromLeaverId) {
        o.recordOwnerId = toEmployeeId;
        count += 1;
        movedRoles.push('Record owner');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: o.id,
          fieldKey: 'recordOwnerId',
          outcome: 'moved',
        });
      }
      if (o.reviewerId === fromLeaverId) {
        o.reviewerId = toEmployeeId;
        count += 1;
        movedRoles.push('Reviewer');
        ledgerInputs.push({
          recordType: 'organisation',
          recordId: o.id,
          fieldKey: 'reviewerId',
          outcome: 'moved',
        });
      }
      if (movedRoles.length > 0 && prevOrg) {
        o.updatedAt = nowIso;
        o.updatedById = byId;
        changedOrganisations.push({ org: o, prevOrg });
        auditEntries.push({
          recordType: 'organisation',
          recordId: o.id,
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
      if (heldBackMatterIds.has(m.id)) continue;
      if (isClosedArchivedOrAbortedMatterStatus(m.matterStatusId, choiceCtx.values)) continue;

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

    // Persist matters, people, organisations in bulk / TX.
    await handoverRepo.batchUpdateMattersForLeaverInTx(
      tx,
      reassignCtx,
      matterBatchUpdates,
      { actorId: byId, nowIso },
    );
    for (const { person: p } of changedPeople) {
      await partyRepo.putPerson(reassignCtx, p);
    }
    for (const { org: o } of changedOrganisations) {
      await partyRepo.putOrganisation(reassignCtx, o);
    }

    // 9. Cancel affected open interactive proposals (`R1106`, `R1134`).
    for (const prop of openProposals) {
      if (prop.status !== 'proposed') continue;
      const incomingIsLeaver = prop.toPersonId === fromLeaverId;
      if (prop.matterId && heldBackMatterIds.has(prop.matterId) && !incomingIsLeaver) {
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
        registerTypeMap: choiceCtx.registerTypeMap,
      });
      flaggedManualRegisterCount += partRes.flaggedManualRegisterCount ?? 0;
      for (const item of partRes.items) {
        ledgerInputs.push(item);
        if (item.outcome === 'moved') count += 1;
        if (item.outcome === 'moved') {
          auditEntries.push({
            recordType: item.recordType as FirmAuditEntryInput['recordType'],
            recordId: item.recordId,
            action: 'assign',
            field: `Leaver reassignment (${item.fieldKey})`,
            oldValue: `${fromName} (${fromLeaverId})`,
            newValue: `${toName} (${
              item.recordType === 'register_record'
                ? effectiveUndertakingsRecipientId
                : toEmployeeId
            })`,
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
      if (enq.convertedMatterId && heldBackMatterIds.has(enq.convertedMatterId)) {
        continue;
      }
      if (!isEnquiryOpen({ status: enq.status } as Enquiry)) continue;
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
      const touchesHeldBack =
        (em.matterId && heldBackMatterIds.has(em.matterId)) ||
        (em.quoteId && heldBackQuoteIds.has(em.quoteId)) ||
        (em.enquiryId && heldBackEnquiryIds.has(em.enquiryId)) ||
        em.relatedMatterIds.some((mid) => heldBackMatterIds.has(mid));
      if (touchesHeldBack) continue;
      ledgerInputs.push({
        recordType: 'outbox_email',
        recordId: em.id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox',
      });
    }
    for (const tm of outboxCancelRes.cancelledTeams) {
      const touchesHeldBack =
        (tm.matterId && heldBackMatterIds.has(tm.matterId)) ||
        (tm.quoteId && heldBackQuoteIds.has(tm.quoteId)) ||
        (tm.enquiryId && heldBackEnquiryIds.has(tm.enquiryId)) ||
        tm.relatedMatterIds.some((mid) => heldBackMatterIds.has(mid));
      if (touchesHeldBack) continue;
      ledgerInputs.push({
        recordType: 'outbox_teams',
        recordId: tm.id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox',
      });
    }

    // 13. Persist leaver handover header + batch ledger items (`R1086`: handover_note = NULL).
    const handoverId = await handoverRepo.allocateNextHandoverIdInTx(tx, reassignCtx);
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
    });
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

    // R1134: Urgent count-only staff-matter review task & restricted audit entry (zero leakage to runner/recipients).
    const dueDateYmd = resolveTenantLocalDateAndHour(
      new Date(nowIso),
      tenantCfg.timeZone || 'Europe/London',
    ).localDate;
    const combinedHeldBackMatterIds = new Set<string>([
      ...heldBackMatterIds,
      ...undertakingsHeldBackMatterIds,
    ]);
    let staffMatterUnassignedCount = 0;
    const taskRepo = getTaskWorkflowRepository();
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
      const eligibleStaffReviewers = people
        .filter((p) => {
          if (!isActiveEmployeeForHandover(p)) return false;
          if (allConflictedPartyIds.has(p.id)) return false;
          const pPerms = resolvePersonPermissionSet(p, {
            allPeople: people,
            teams,
            mfaVerified: true,
            config: { ...tenantCfg, rbac: effectiveRbac },
          }).permissions;
          return pPerms.has('matter:restricted:access') || pPerms.has('barrier:manage');
        })
        .map((p) => p.id);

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

    // R1137: Count-only Risk & Compliance review task when non-approval/approval registers were flagged_manual.
    if (flaggedManualRegisterCount > 0) {
      const flagKey = `flagged-register-leaver-reassignment:${fromLeaverId}:${toEmployeeId}:${flaggedManualRegisterCount}`;
      const existingFlagTasks = await taskRepo.listTasksByIdsOrIdempotencyKeysInTx<Task>(tx, reassignCtx, {
        idempotencyKeys: [flagKey],
        openOnly: true,
      });
      if (!existingFlagTasks.some((t) => t.status !== 'Done' && t.status !== 'Cancelled')) {
        const eligibleRcIds = people
          .filter((p) => {
            if (!isActiveEmployeeForHandover(p)) return false;
            const pPerms = resolvePersonPermissionSet(p, {
              allPeople: people,
              teams,
              mfaVerified: true,
              config: { ...tenantCfg, rbac: effectiveRbac },
            }).permissions;
            return pPerms.has('barrier:manage') || pPerms.has('risk:view');
          })
          .map((p) => p.id);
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
          autoTrigger: 'barrier_leaver_reassignment',
          idempotencyKey: flagKey,
          createdById: byId,
          createdAt: nowIso,
          updatedById: byId,
          updatedAt: nowIso,
          completedById: null,
          completedAt: null,
          comments: [],
        });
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
      hrChecklist,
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

  const totalUnassignedCount =
    txResult.unassignedBarrierReviewCount + txResult.staffMatterUnassignedCount;
  if (totalUnassignedCount > 0) {
    try {
      await notifyUnassignedLeaverBarrierReviews({
        ctx: reassignCtx,
        people: txResult.people,
        teams: txResult.teams,
        rbacConfig: txResult.rbacConfig,
        tenantConfig: tenantCfg,
        unassignedCount: totalUnassignedCount,
        affectedRecordCount: txResult.unassignedAffectedRecordCount,
        byId,
        nowIso,
      });
    } catch {
      // Operational admin alert failure must not fail committed leaver reassignment.
    }
  }

  // R1135: Never return unassignedBarrierReviewCount to the runner.
  return {
    reassignedCount: txResult.count,
    handoverId: txResult.handoverId,
    notice: LEAVER_HIDDEN_RECORDS_NOTICE,
    hrChecklist: txResult.hrChecklist,
  };
}
