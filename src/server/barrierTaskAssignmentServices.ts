import 'server-only';

/**
 * Barrier-aware task assignment validation, conflict-review routing, and system-task
 * assignee/team queue sanitisation (`R934`, `R935`, `R938`, `R939`, extracted in `R940`).
 *
 * Strictly one-way dependency boundary (`services.ts -> barrierTaskAssignmentServices.ts
 * -> informationBarrierServices.ts`): never import `./services` or `@/server/services`.
 */

import {
  toBarrierTargetKey,
  type DocumentLinkRecord,
  type GeneratedDocumentRecord,
  type InformationBarrierRecord,
  type KeyDate,
  type RbacConfiguration,
  type RegisterRecord,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
  type ViewerBarrierContext,
} from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import { isLeaverPerson, isWorkingAtFirm } from '@/domain/employment';
import type {
  Enquiry,
  Matter,
  OrgStructureCatalogue,
  Organisation,
  Person,
  Quote,
  Task,
  Team,
} from '@/domain/types';
import { getHrAndRbacRepository } from '@/platform/tenantRuntime';
import {
  resolveConflictReviewTaskRouting,
  type ConflictReviewConfigInput,
} from './conflictReview';
import {
  buildPerPersonBarrierContextLookup,
  collectEffectiveTargetKeysForRecord,
  loadActiveBarrierLookupForMatters,
  loadActiveBarrierLookupForTargets,
  loadResolvedBarrierTargetsBatch,
  type ResolvedBarrierTargetsBatch,
} from './informationBarrierServices';
import {
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
  hasPersonPermission,
} from './rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
} from './serviceSupport';

export interface SystemTaskAssignmentBatchItem {
  readonly linkedRecords: Task['linkedRecords'];
  readonly linkedKeyDateId?: string | null;
  readonly candidatePersonIds: readonly (string | null | undefined)[];
  readonly candidateTeamId?: string | null;
}

export interface SystemTaskAssignmentResolution {
  readonly permittedPersonIds: readonly string[];
  readonly permittedTeamId: string | null;
  readonly hasActiveBarrier: boolean;
  readonly activeBarriers: readonly InformationBarrierRecord[];
}

interface ParsedTaskLinkedTargetIds {
  readonly matterIds: Set<string>;
  readonly personIds: Set<string>;
  readonly organisationIds: Set<string>;
  readonly enquiryIds: Set<string>;
  readonly quoteIds: Set<string>;
  readonly documentIds: Set<string>;
  readonly keyDateIds: Set<string>;
}

function parseTaskLinkedTargetIds(
  linkedRecords: Task['linkedRecords'],
  linkedKeyDateId?: string | null,
): ParsedTaskLinkedTargetIds {
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const quoteIds = new Set<string>();
  const documentIds = new Set<string>();
  const keyDateIds = new Set<string>();

  for (const lr of linkedRecords) {
    const rt = (lr as { recordType: string }).recordType;
    const rid = typeof lr.recordId === 'string' ? lr.recordId.trim() : '';
    if (!rid) continue;
    if (rt === 'matter') matterIds.add(rid);
    else if (rt === 'enquiry') enquiryIds.add(rid);
    else if (rt === 'quote') quoteIds.add(rid);
    else if (rt === 'person') personIds.add(rid);
    else if (rt === 'organisation') organisationIds.add(rid);
    else if (rt === 'document') documentIds.add(rid);
    else if (rt === 'key_date') keyDateIds.add(rid);
  }
  if (typeof linkedKeyDateId === 'string' && linkedKeyDateId.trim()) {
    keyDateIds.add(linkedKeyDateId.trim());
  }

  return {
    matterIds,
    personIds,
    organisationIds,
    enquiryIds,
    quoteIds,
    documentIds,
    keyDateIds,
  };
}

function isRestrictedOrMissingMatter(m: Matter | undefined): boolean {
  return (
    !m ||
    Boolean(m.isStaffMatter) ||
    Boolean(m.hasEthicalWall) ||
    (Array.isArray(m.restrictedAccessUserIds) && m.restrictedAccessUserIds.length > 0)
  );
}

function resolveSystemTaskItemHasRestrictedLink(
  batch: ResolvedBarrierTargetsBatch,
  directIds: ParsedTaskLinkedTargetIds,
  itemActiveBarriers: readonly InformationBarrierRecord[],
): boolean {
  if (itemActiveBarriers.length > 0 || directIds.documentIds.size > 0) {
    return true;
  }

  const matterIds = new Set<string>(directIds.matterIds);
  const enquiryIds = new Set<string>(directIds.enquiryIds);

  for (const kdId of directIds.keyDateIds) {
    const kd = batch.keyDateRefById.get(kdId);
    if (!kd) return true;
    if (kd.matterId) matterIds.add(kd.matterId);
    if (kd.enquiryId) enquiryIds.add(kd.enquiryId);
  }

  for (const qId of directIds.quoteIds) {
    const q = batch.quoteRefById.get(qId);
    if (!q) return true;
    if (q.convertedMatterId) matterIds.add(q.convertedMatterId);
    for (const m of batch.mattersBySourceQuoteId.get(qId) ?? []) {
      matterIds.add(m.id);
    }
    if (q.linkedEnquiryId) enquiryIds.add(q.linkedEnquiryId);
  }

  for (const eId of enquiryIds) {
    const e = batch.enquiryRefById.get(eId);
    if (!e || e.status === 'Draft') return true;
    if (e.convertedMatterId) matterIds.add(e.convertedMatterId);
    for (const m of batch.mattersBySourceEnquiryId.get(eId) ?? []) {
      matterIds.add(m.id);
    }
  }

  for (const mId of matterIds) {
    if (isRestrictedOrMissingMatter(batch.matterById.get(mId))) {
      return true;
    }
  }

  return false;
}

function createSystemTaskBatchEvaluator(
  ctx: TenantContext,
  batch: ResolvedBarrierTargetsBatch,
  params: {
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
  },
) {
  const getCandidateBarrierCtx = buildPerPersonBarrierContextLookup(
    ctx.tenantId,
    batch.activeBarriers,
    batch.cleanMatterIds,
    {
      personIds: batch.cleanPersonIds,
      organisationIds: batch.cleanOrgIds,
      documentIds: batch.cleanDocIds,
    },
  );
  const peopleById = new Map(params.people.map((p) => [p.id, p] as const));
  const activeTeamById = new Map(
    params.teams.filter((tm) => tm.active).map((tm) => [tm.id, tm] as const),
  );
  const authContext = {
    allPeople: params.people,
    teams: params.teams,
    config: { rbac: params.rbacConfig },
    tenantId: ctx.tenantId,
  };

  const matterCheckCache = new Map<string, boolean>();
  const enquiryCheckCache = new Map<string, boolean>();
  const quoteCheckCache = new Map<string, boolean>();
  const keyDateCheckCache = new Map<string, boolean>();
  const docCheckCache = new Map<string, boolean>();

  const canMatter = (candidateId: string, matterId: string): boolean => {
    const cacheKey = `${candidateId}\0${matterId}`;
    const hit = matterCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const m = batch.matterById.get(matterId);
    const ok = m
      ? canPersonAccessMatter(
          m,
          candidateId,
          peopleById.get(candidateId) ?? null,
          authContext,
          getCandidateBarrierCtx(candidateId),
        )
      : false;
    matterCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canEnquiry = (candidateId: string, enquiryId: string): boolean => {
    const cacheKey = `${candidateId}\0${enquiryId}`;
    const hit = enquiryCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const e = batch.enquiryRefById.get(enquiryId);
    let ok = true;
    if (!e) {
      ok = false;
    } else if (
      e.status === 'Draft' &&
      e.createdById !== candidateId &&
      e.takenById !== candidateId
    ) {
      ok = false;
    } else {
      const bCtx = getCandidateBarrierCtx(candidateId);
      if (
        (e.linkedPersonId &&
          !canPersonAccessBarrierTarget('person', e.linkedPersonId, candidateId, bCtx)) ||
        (e.referrerPersonId &&
          !canPersonAccessBarrierTarget('person', e.referrerPersonId, candidateId, bCtx)) ||
        (e.linkedOrganisationId &&
          !canPersonAccessBarrierTarget('organisation', e.linkedOrganisationId, candidateId, bCtx)) ||
        (e.convertedMatterId && !canMatter(candidateId, e.convertedMatterId))
      ) {
        ok = false;
      } else {
        for (const m of batch.mattersBySourceEnquiryId.get(e.id) ?? []) {
          if (!canMatter(candidateId, m.id)) {
            ok = false;
            break;
          }
        }
      }
    }
    enquiryCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canQuote = (candidateId: string, quoteId: string): boolean => {
    const cacheKey = `${candidateId}\0${quoteId}`;
    const hit = quoteCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const q = batch.quoteRefById.get(quoteId);
    let ok = true;
    if (!q) {
      ok = false;
    } else {
      const bCtx = getCandidateBarrierCtx(candidateId);
      if (
        (q.linkedPersonId &&
          !canPersonAccessBarrierTarget('person', q.linkedPersonId, candidateId, bCtx)) ||
        (q.linkedOrganisationId &&
          !canPersonAccessBarrierTarget('organisation', q.linkedOrganisationId, candidateId, bCtx)) ||
        (q.convertedMatterId && !canMatter(candidateId, q.convertedMatterId)) ||
        (q.linkedEnquiryId && !canEnquiry(candidateId, q.linkedEnquiryId))
      ) {
        ok = false;
      } else {
        for (const m of batch.mattersBySourceQuoteId.get(q.id) ?? []) {
          if (!canMatter(candidateId, m.id)) {
            ok = false;
            break;
          }
        }
      }
    }
    quoteCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canKeyDate = (candidateId: string, kdId: string): boolean => {
    const cacheKey = `${candidateId}\0${kdId}`;
    const hit = keyDateCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const kd = batch.keyDateRefById.get(kdId);
    const ok = kd
      ? (!kd.matterId || canMatter(candidateId, kd.matterId)) &&
        (!kd.enquiryId || canEnquiry(candidateId, kd.enquiryId))
      : false;
    keyDateCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canDocument = (candidateId: string, docId: string): boolean => {
    const cacheKey = `${candidateId}\0${docId}`;
    const hit = docCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const bCtx = getCandidateBarrierCtx(candidateId);
    const doc = batch.docRefById.get(docId);
    let ok = true;
    if (!doc || !canPersonAccessBarrierTarget('document', docId, candidateId, bCtx)) {
      ok = false;
    } else if (
      (doc.primaryMatterId && !canMatter(candidateId, doc.primaryMatterId)) ||
      (doc.primaryEnquiryId && !canEnquiry(candidateId, doc.primaryEnquiryId)) ||
      (doc.primaryClientId &&
        (!canPersonAccessBarrierTarget('person', doc.primaryClientId, candidateId, bCtx) ||
          !canPersonAccessBarrierTarget('organisation', doc.primaryClientId, candidateId, bCtx))) ||
      (doc.recipientPartyId &&
        (!canPersonAccessBarrierTarget('person', doc.recipientPartyId, candidateId, bCtx) ||
          !canPersonAccessBarrierTarget('organisation', doc.recipientPartyId, candidateId, bCtx)))
    ) {
      ok = false;
    } else {
      for (const link of doc.links) {
        if (!link.entityId) continue;
        if (link.entityType === 'matter' && !canMatter(candidateId, link.entityId)) {
          ok = false;
          break;
        }
        if (link.entityType === 'enquiry' && !canEnquiry(candidateId, link.entityId)) {
          ok = false;
          break;
        }
        if (
          link.entityType === 'person' &&
          !canPersonAccessBarrierTarget('person', link.entityId, candidateId, bCtx)
        ) {
          ok = false;
          break;
        }
        if (
          link.entityType === 'organisation' &&
          !canPersonAccessBarrierTarget('organisation', link.entityId, candidateId, bCtx)
        ) {
          ok = false;
          break;
        }
      }
    }
    docCheckCache.set(cacheKey, ok);
    return ok;
  };

  return (
    directIds: ParsedTaskLinkedTargetIds,
    itemTargetKeys: ReadonlySet<string>,
    cleanCandidates: readonly string[],
    rawCandidateTeamId: string | null,
  ): SystemTaskAssignmentResolution => {
    const itemActiveBarriers = batch.activeBarriers.filter((b) =>
      b.targets.some((tgt) => itemTargetKeys.has(toBarrierTargetKey(tgt.targetType, tgt.targetId))),
    );
    const itemHasRestrictedLink = resolveSystemTaskItemHasRestrictedLink(
      batch,
      directIds,
      itemActiveBarriers,
    );

    if (cleanCandidates.length === 0 && (!rawCandidateTeamId || !itemHasRestrictedLink)) {
      return {
        permittedPersonIds: [],
        permittedTeamId: rawCandidateTeamId,
        hasActiveBarrier: itemActiveBarriers.length > 0,
        activeBarriers: itemActiveBarriers,
      };
    }

    const canCandidateAccessAll = (candidateId: string): boolean => {
      const bCtx = getCandidateBarrierCtx(candidateId);
      for (const mId of directIds.matterIds) {
        if (!canMatter(candidateId, mId)) return false;
      }
      for (const pId of directIds.personIds) {
        if (!canPersonAccessBarrierTarget('person', pId, candidateId, bCtx)) return false;
      }
      for (const oId of directIds.organisationIds) {
        if (!canPersonAccessBarrierTarget('organisation', oId, candidateId, bCtx)) return false;
      }
      for (const eId of directIds.enquiryIds) {
        if (!canEnquiry(candidateId, eId)) return false;
      }
      for (const qId of directIds.quoteIds) {
        if (!canQuote(candidateId, qId)) return false;
      }
      for (const dId of directIds.documentIds) {
        if (!canDocument(candidateId, dId)) return false;
      }
      for (const kdId of directIds.keyDateIds) {
        if (!canKeyDate(candidateId, kdId)) return false;
      }
      return true;
    };

    const permittedPersonIds: string[] = [];
    const accessResultByPersonId = new Map<string, boolean>();
    for (const cId of cleanCandidates) {
      const ok = canCandidateAccessAll(cId);
      accessResultByPersonId.set(cId, ok);
      if (ok) permittedPersonIds.push(cId);
    }

    let permittedTeamId = rawCandidateTeamId;
    if (permittedTeamId && itemHasRestrictedLink) {
      const targetTeam = activeTeamById.get(permittedTeamId);
      const candidateMembers = targetTeam
        ? Array.from(new Set([...targetTeam.memberIds, ...targetTeam.leadIds]))
        : [];
      let hasPermittedTeamMember = false;
      for (const mid of candidateMembers) {
        const member = peopleById.get(mid);
        if (
          !member ||
          !member.isEmployee ||
          member.mergedIntoId ||
          member.recordStatusId === 'record_status.archived' ||
          isLeaverPerson(member)
        ) {
          continue;
        }
        const cached = accessResultByPersonId.get(mid);
        const ok = cached !== undefined ? cached : canCandidateAccessAll(mid);
        accessResultByPersonId.set(mid, ok);
        if (ok) {
          hasPermittedTeamMember = true;
          break;
        }
      }
      if (!hasPermittedTeamMember) {
        permittedTeamId = null;
      }
    }

    return {
      permittedPersonIds,
      permittedTeamId,
      hasActiveBarrier: itemActiveBarriers.length > 0,
      activeBarriers: itemActiveBarriers,
    };
  };
}

/**
 * Batched R939 resolver for system task assignments (`sanitizeTasksForSystemWriteInPlace`,
 * `sanitizeEnquiryContactTaskAssignments`, and `resolvePermittedSystemTaskAssignment`).
 * Resolves barrier targets and active barriers once for the entire batch and evaluates every
 * task/candidate/team purely in memory with fail-closed missing-entity and Draft semantics.
 */
export async function resolvePermittedSystemTaskAssignmentsBatch(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly items: readonly SystemTaskAssignmentBatchItem[];
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<SystemTaskAssignmentResolution[]> {
  if (params.items.length === 0) {
    return [];
  }

  const normalized = params.items.map((item) => ({
    linkedRecords: item.linkedRecords,
    linkedKeyDateId: item.linkedKeyDateId ?? null,
    directIds: parseTaskLinkedTargetIds(item.linkedRecords, item.linkedKeyDateId),
    cleanCandidates: Array.from(
      new Set(
        item.candidatePersonIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ),
    rawCandidateTeamId:
      typeof item.candidateTeamId === 'string' && item.candidateTeamId.trim()
        ? item.candidateTeamId.trim()
        : null,
  }));

  const batch = await loadResolvedBarrierTargetsBatch(ctx, {
    tx: params.tx,
    tasks: normalized.map((n) => ({
      linkedRecords: n.linkedRecords,
      linkedKeyDateId: n.linkedKeyDateId,
    })),
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });

  const evaluateItem = createSystemTaskBatchEvaluator(ctx, batch, {
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
  });

  return normalized.map((item) => {
    const itemTargetKeys = collectEffectiveTargetKeysForRecord(batch, {
      task: {
        linkedRecords: item.linkedRecords,
        linkedKeyDateId: item.linkedKeyDateId,
      },
    });
    return evaluateItem(
      item.directIds,
      itemTargetKeys,
      item.cleanCandidates,
      item.rawCandidateTeamId,
    );
  });
}

/**
 * Resolves which candidate assignees and team queue are permitted to access all records linked
 * to a system-created or system-reassigned task (`R935`). Never uses `includeRestricted: true`
 * outside bounded matter ID loading; checks matters, people, organisations, enquiries, quotes,
 * documents, and key dates against active barriers and restricted/draft visibility.
 */
export async function resolvePermittedSystemTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly linkedKeyDateId?: string | null;
    readonly candidatePersonIds: readonly (string | null | undefined)[];
    readonly candidateTeamId?: string | null;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<SystemTaskAssignmentResolution> {
  const [res] = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: params.tx,
    items: [
      {
        linkedRecords: params.linkedRecords,
        linkedKeyDateId: params.linkedKeyDateId,
        candidatePersonIds: params.candidatePersonIds,
        candidateTeamId: params.candidateTeamId,
      },
    ],
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });
  return (
    res ?? {
      permittedPersonIds: [],
      permittedTeamId: null,
      hasActiveBarrier: false,
      activeBarriers: [],
    }
  );
}

/**
 * Convenience wrapper around `resolvePermittedSystemTaskAssignment` that lazily loads
 * staff people, teams, and RBAC configuration only when omitted and an assignee or team is supplied.
 */
export async function sanitizeSystemTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly linkedKeyDateId?: string | null;
    readonly candidatePersonIds?: readonly (string | null | undefined)[];
    readonly candidateTeamId?: string | null;
    readonly people?: readonly Person[];
    readonly teams?: readonly Team[];
    readonly rbacConfig?: RbacConfiguration;
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly assignedPersonIds: string[];
  readonly assignedTeamId: string | null;
  readonly hasActiveBarrier: boolean;
  readonly activeBarriers: readonly InformationBarrierRecord[];
}> {
  const cleanCandidates = (params.candidatePersonIds ?? [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean);
  const rawTeamId =
    typeof params.candidateTeamId === 'string' && params.candidateTeamId.trim()
      ? params.candidateTeamId.trim()
      : null;

  if (cleanCandidates.length === 0 && !rawTeamId) {
    return {
      assignedPersonId: null,
      assignedPersonIds: [],
      assignedTeamId: null,
      hasActiveBarrier: false,
      activeBarriers: [],
    };
  }

  const [people, teams, rbacConfig] = await Promise.all([
    params.people ? Promise.resolve(params.people) : loadStaffPeople(ctx),
    params.teams
      ? Promise.resolve(params.teams)
      : getHrAndRbacRepository().listAllTeams<Team>(ctx),
    params.rbacConfig
      ? Promise.resolve(params.rbacConfig)
      : loadEffectiveTenantRbacConfig(ctx, undefined, params.tenantConfig),
  ]);

  const res = await resolvePermittedSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: params.linkedRecords,
    linkedKeyDateId: params.linkedKeyDateId,
    candidatePersonIds: cleanCandidates,
    candidateTeamId: rawTeamId,
    people,
    teams,
    rbacConfig,
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });

  return {
    assignedPersonId: res.permittedPersonIds[0] ?? null,
    assignedPersonIds: [...res.permittedPersonIds],
    assignedTeamId: res.permittedTeamId,
    hasActiveBarrier: res.hasActiveBarrier,
    activeBarriers: res.activeBarriers,
  };
}

/**
 * In-place R935 gate for batches of system-created or system-updated open tasks (such as
 * key-date reminder sync/carryover). Strips blocked assignees and inaccessible team queues.
 */
export async function sanitizeTasksForSystemWriteInPlace(
  ctx: TenantContext,
  tasks: readonly Task[],
  opts?: {
    readonly tx?: TenantSqlClient;
    readonly people?: readonly Person[];
    readonly teams?: readonly Team[];
    readonly rbacConfig?: RbacConfiguration;
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<void> {
  const openTasksNeedingCheck = tasks.filter(
    (t) =>
      t.status !== 'Done' &&
      t.status !== 'Cancelled' &&
      (Boolean(t.assignedPersonId) ||
        (Array.isArray(t.assignedPersonIds) && t.assignedPersonIds.length > 0) ||
        Boolean(t.assignedTeamId)),
  );
  if (openTasksNeedingCheck.length === 0) return;

  const [people, teams, rbacConfig] = await Promise.all([
    opts?.people ? Promise.resolve(opts.people) : loadStaffPeople(ctx),
    opts?.teams
      ? Promise.resolve(opts.teams)
      : getHrAndRbacRepository().listAllTeams<Team>(ctx),
    opts?.rbacConfig
      ? Promise.resolve(opts.rbacConfig)
      : loadEffectiveTenantRbacConfig(ctx, undefined, opts?.tenantConfig),
  ]);

  const batchItems: SystemTaskAssignmentBatchItem[] = openTasksNeedingCheck.map((t) => {
    const candidateIds: string[] = [];
    if (t.assignedPersonId) candidateIds.push(t.assignedPersonId);
    if (Array.isArray(t.assignedPersonIds)) {
      for (const id of t.assignedPersonIds) {
        if (id && !candidateIds.includes(id)) candidateIds.push(id);
      }
    }
    return {
      linkedRecords: t.linkedRecords,
      linkedKeyDateId: t.linkedKeyDateId,
      candidatePersonIds: candidateIds,
      candidateTeamId: t.assignedTeamId ?? null,
    };
  });

  const resolutions = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: opts?.tx,
    items: batchItems,
    people,
    teams,
    rbacConfig,
    knownMatters: opts?.knownMatters,
    knownEnquiries: opts?.knownEnquiries,
    knownQuotes: opts?.knownQuotes,
    knownKeyDates: opts?.knownKeyDates,
  });

  openTasksNeedingCheck.forEach((t, index) => {
    const res = resolutions[index];
    if (!res) return;
    if (t.assignedPersonId) {
      t.assignedPersonId = res.permittedPersonIds.includes(t.assignedPersonId)
        ? t.assignedPersonId
        : (res.permittedPersonIds[0] ?? null);
    }
    if (Array.isArray(t.assignedPersonIds)) {
      t.assignedPersonIds = [...res.permittedPersonIds];
    }
    if (t.assignedTeamId) {
      t.assignedTeamId = res.permittedTeamId;
    }
  });
}

/**
 * Resolves conflict review task routing, existing assignee validity, permitted team queue, and
 * non-leaking restricted titles/linked records with full matter and client barrier coverage (`R935`).
 */
export async function resolveConflictReviewTaskRoutingWithBarriers(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly matter: Matter;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly orgStructure?: OrgStructureCatalogue;
    readonly conflictReviewConfig?: ConflictReviewConfigInput | null;
    readonly rbacConfig: RbacConfiguration;
    readonly existingReviewTask?: Task;
    readonly clientOrg?: Organisation;
    readonly clientPerson?: Person;
    readonly clientLabel: string;
    readonly configuredTeamKey: string | null;
    readonly configuredRoleKey: string | null;
  },
): Promise<{
  readonly effectiveReviewerId: string | null;
  readonly effectiveRiskTeamId: string | null;
  readonly linkedRecords: Task['linkedRecords'];
  readonly riskTaskTitle: string;
  readonly riskTaskDescription: string;
}> {
  const activeBarrierLookup = await loadActiveBarrierLookupForMatters(
    ctx,
    [params.matter],
    params.tx ? { tx: params.tx } : undefined,
  );
  const getConflictCandidateBarrierCtx =
    activeBarrierLookup.getRecipientBarrierContext;
  const { team: resolvedRiskTeam, assigneeId: assignedReviewerId } =
    resolveConflictReviewTaskRouting(
      {
        people: [...params.people],
        teams: [...params.teams],
        orgStructure: params.orgStructure,
      },
      params.conflictReviewConfig,
      params.matter,
      getConflictCandidateBarrierCtx,
    );

  const existingAssignee = params.existingReviewTask?.assignedPersonId
    ? params.people.find(
        (p) =>
          p.id === params.existingReviewTask!.assignedPersonId &&
          p.isEmployee &&
          isWorkingAtFirm(p) &&
          !p.mergedIntoId,
      ) ?? null
    : null;
  const keepExistingAssignee =
    existingAssignee !== null &&
    canPersonAccessMatter(
      params.matter,
      existingAssignee.id,
      existingAssignee,
      {
        allPeople: [...params.people],
        teams: [...params.teams],
        config: { rbac: params.rbacConfig },
      },
      getConflictCandidateBarrierCtx(existingAssignee.id),
    ) &&
    (hasPersonPermission(existingAssignee, 'risk:view', {
      allPeople: [...params.people],
      teams: [...params.teams],
      config: { rbac: params.rbacConfig },
    }) ||
      Boolean(
        resolvedRiskTeam && resolvedRiskTeam.memberIds.includes(existingAssignee.id),
      ));
  const rawReviewerId = keepExistingAssignee
    ? existingAssignee!.id
    : assignedReviewerId;
  const effectiveReviewer = rawReviewerId
    ? params.people.find(
        (p) =>
          p.id === rawReviewerId &&
          p.isEmployee &&
          !p.mergedIntoId &&
          canPersonAccessMatter(
            params.matter,
            p.id,
            p,
            {
              allPeople: [...params.people],
              teams: [...params.teams],
              config: { rbac: params.rbacConfig },
            },
            getConflictCandidateBarrierCtx(p.id),
          ),
      ) ?? null
    : null;
  const effectiveReviewerId = effectiveReviewer?.id ?? null;

  const isRestrictedMatter = Boolean(
    params.matter.isStaffMatter ||
      params.matter.hasEthicalWall ||
      activeBarrierLookup.activeBarriers.length > 0 ||
      (params.matter.restrictedAccessUserIds?.length ?? 0) > 0,
  );
  let effectiveRiskTeamId: string | null = resolvedRiskTeam?.id ?? null;
  if (resolvedRiskTeam && isRestrictedMatter) {
    const teamCandidateIds = Array.from(
      new Set([...resolvedRiskTeam.memberIds, ...resolvedRiskTeam.leadIds]),
    );
    const hasPermittedMember = teamCandidateIds.some((mid) => {
      const m = params.people.find((p) => p.id === mid);
      return (
        m &&
        m.isEmployee &&
        isWorkingAtFirm(m) &&
        !m.mergedIntoId &&
        canPersonAccessMatter(
          params.matter,
          m.id,
          m,
          {
            allPeople: [...params.people],
            teams: [...params.teams],
            config: { rbac: params.rbacConfig },
          },
          getConflictCandidateBarrierCtx(m.id),
        )
      );
    });
    if (!hasPermittedMember) {
      effectiveRiskTeamId = null;
    }
  }

  if (!effectiveReviewerId) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'conflict_review_task_unassigned',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        matterId: params.matter.id,
        configuredTeamKey: params.configuredTeamKey,
        configuredRoleKey: params.configuredRoleKey,
        assignedTeamId: effectiveRiskTeamId,
      }),
    );
  }

  const canIncludeMatterNames = !isRestrictedMatter || Boolean(effectiveReviewerId);
  const linkedRecords: Task['linkedRecords'] = [
    { recordType: 'matter', recordId: params.matter.id },
  ];
  if (canIncludeMatterNames) {
    if (params.clientOrg) {
      linkedRecords.push({
        recordType: 'organisation',
        recordId: params.clientOrg.id,
      });
    } else if (params.clientPerson) {
      linkedRecords.push({
        recordType: 'person',
        recordId: params.clientPerson.id,
      });
    }
  }
  const riskTaskTitle = canIncludeMatterNames
    ? `Conflict review · ${params.clientLabel} — ${params.matter.title}`
    : `Conflict review required: ${params.matter.id}`;
  const riskTaskDescription = canIncludeMatterNames
    ? params.matter.conflictCheckRecord?.reviewerMessage ||
      `Referred to Risk & Compliance for conflict review on ${params.clientLabel}.`
    : `Referred for conflict review on restricted matter ${params.matter.id}.`;

  return {
    effectiveReviewerId,
    effectiveRiskTeamId,
    linkedRecords,
    riskTaskTitle,
    riskTaskDescription,
  };
}

export interface SystemTaskPreloadedContextLike {
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly effectiveRbac: RbacConfiguration;
  readonly matterById: ReadonlyMap<string, Matter>;
  readonly enquiryById?: ReadonlyMap<string, Enquiry>;
  readonly quoteById?: ReadonlyMap<string, Quote>;
  readonly keyDateById?: ReadonlyMap<string, KeyDate>;
}

/**
 * Sanitizes automatic task assignees/team queues using any preloaded notification context
 * plus caller-supplied uncommitted matters or enquiries (`R935`).
 */
export async function resolveAutomaticTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly assignedPersonId: string | null;
    readonly assignedTeamId: string | null;
    readonly preloadedNotificationContext?: SystemTaskPreloadedContextLike;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly assignedTeamId: string | null;
}> {
  const pre = params.preloadedNotificationContext;
  const res = await sanitizeSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: params.linkedRecords,
    candidatePersonIds: [params.assignedPersonId],
    candidateTeamId: params.assignedTeamId,
    people: pre?.people,
    teams: pre?.teams,
    rbacConfig: pre?.effectiveRbac,
    knownMatters: [
      ...(pre ? Array.from(pre.matterById.values()) : []),
      ...(params.knownMatters ?? []),
    ],
    knownEnquiries: [
      ...(pre?.enquiryById ? Array.from(pre.enquiryById.values()) : []),
      ...(params.knownEnquiries ?? []),
    ],
    knownQuotes: pre?.quoteById ? Array.from(pre.quoteById.values()) : undefined,
    knownKeyDates: pre?.keyDateById ? Array.from(pre.keyDateById.values()) : undefined,
  });
  return {
    assignedPersonId: res.assignedPersonId,
    assignedTeamId: res.assignedTeamId,
  };
}

/**
 * Pre-computes barrier-checked task assignee/team targets for open enquiry contact tasks
 * during enquiry assignment before opening the write transaction (`R935`).
 */
export async function sanitizeEnquiryContactTaskAssignments(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly enquiry: Enquiry;
    readonly tasks: readonly Task[];
    readonly assignedToId: string | null;
    readonly assignedTeamId: string | null | undefined;
    readonly callBackTaskTypeId?: string;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly matters: readonly Matter[];
  },
): Promise<{
  readonly openContactTasks: Task[];
  readonly sanitizedContactAssignments: Map<
    string,
    { assignedPersonId: string | null; assignedTeamId: string | null }
  >;
}> {
  const sanitizedContactAssignments = new Map<
    string,
    { assignedPersonId: string | null; assignedTeamId: string | null }
  >();
  if (!params.assignedToId) {
    return { openContactTasks: [], sanitizedContactAssignments };
  }
  const openContactTasks = params.tasks.filter((t) => {
    if (t.status === 'Done' || t.status === 'Cancelled') return false;
    const isLinked = t.linkedRecords.some(
      (lr) => lr.recordType === 'enquiry' && lr.recordId === params.enquiry.id,
    );
    const isContactTask =
      t.autoTrigger === 'enquiry_contact' ||
      (t.autoTrigger == null &&
        Boolean(params.callBackTaskTypeId && t.taskTypeId === params.callBackTaskTypeId));
    return isLinked && isContactTask;
  });
  if (openContactTasks.length === 0) {
    return { openContactTasks, sanitizedContactAssignments };
  }
  const resolutions = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: params.tx,
    items: openContactTasks.map((t) => ({
      linkedRecords: t.linkedRecords,
      linkedKeyDateId: t.linkedKeyDateId,
      candidatePersonIds: [params.assignedToId],
      candidateTeamId: params.assignedTeamId ?? t.assignedTeamId ?? null,
    })),
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
    knownMatters: params.matters,
    knownEnquiries: [params.enquiry],
  });
  openContactTasks.forEach((t, index) => {
    const res = resolutions[index];
    sanitizedContactAssignments.set(t.id, {
      assignedPersonId: res?.permittedPersonIds[0] ?? null,
      assignedTeamId: res?.permittedTeamId ?? null,
    });
  });
  return { openContactTasks, sanitizedContactAssignments };
}

/**
 * Resolves the permitted assignee and linked task records for a register sign-off discussion
 * task, checking linked matter, person, organisation, and enquiry barriers (`R935`).
 */
export async function sanitizeRegisterSignOffTaskAssignee(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly record: Pick<
      RegisterRecord,
      'matterId' | 'personId' | 'organisationId' | 'enquiryId' | 'ownerId'
    >;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly linkedRecords: Task['linkedRecords'];
}> {
  const linkedRecords: Task['linkedRecords'] = [];
  if (params.record.matterId) {
    linkedRecords.push({ recordType: 'matter', recordId: params.record.matterId });
  }
  const accessCheckLinks: Task['linkedRecords'] = [...linkedRecords];
  if (params.record.personId) {
    accessCheckLinks.push({ recordType: 'person', recordId: params.record.personId });
  }
  if (params.record.organisationId) {
    accessCheckLinks.push({
      recordType: 'organisation',
      recordId: params.record.organisationId,
    });
  }
  if (params.record.enquiryId) {
    accessCheckLinks.push({ recordType: 'enquiry', recordId: params.record.enquiryId });
  }
  const res = await sanitizeSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: accessCheckLinks,
    candidatePersonIds: [params.record.ownerId],
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
  });
  return { assignedPersonId: res.assignedPersonId, linkedRecords };
}

/**
 * Collects every barrier target ID reachable from a task's linked matters, clients,
 * enquiries, quotes, people, organisations, and generated documents (plus document
 * cascade links) and hydrates per-candidate `ViewerBarrierContext` lookups (`R934`).
 */
export async function loadTaskTargetBarrierLookup(
  ctx: TenantContext,
  params: {
    readonly matters: readonly Matter[];
    readonly enquiries: readonly Enquiry[];
    readonly quotes: readonly Quote[];
    readonly candidateLinks: Task['linkedRecords'];
    readonly existingLinks?: Task['linkedRecords'];
    readonly documents: readonly GeneratedDocumentRecord[];
    readonly documentLinks: readonly DocumentLinkRecord[];
  },
): Promise<{
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly getRecipientBarrierContext: (personId: string) => ViewerBarrierContext;
}> {
  const matterIds = new Set<string>(params.matters.map((m) => m.id));
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const documentIds = new Set<string>(params.documents.map((d) => d.id));

  for (const m of params.matters) {
    if (m.clientId) {
      personIds.add(m.clientId);
      organisationIds.add(m.clientId);
    }
    for (const cid of m.additionalClientIds ?? []) {
      if (cid) {
        personIds.add(cid);
        organisationIds.add(cid);
      }
    }
  }
  for (const e of params.enquiries) {
    if (e.linkedPersonId) personIds.add(e.linkedPersonId);
    if (e.referrerPersonId) personIds.add(e.referrerPersonId);
    if (e.linkedOrganisationId) organisationIds.add(e.linkedOrganisationId);
    if (e.convertedMatterId) matterIds.add(e.convertedMatterId);
  }
  for (const q of params.quotes) {
    if (q.linkedPersonId) personIds.add(q.linkedPersonId);
    if (q.linkedOrganisationId) organisationIds.add(q.linkedOrganisationId);
    if (q.convertedMatterId) matterIds.add(q.convertedMatterId);
  }
  for (const doc of params.documents) {
    if (doc.primaryMatterId) matterIds.add(doc.primaryMatterId);
    if (doc.primaryClientId) {
      personIds.add(doc.primaryClientId);
      organisationIds.add(doc.primaryClientId);
    }
    if (doc.recipientPartyId) {
      personIds.add(doc.recipientPartyId);
      organisationIds.add(doc.recipientPartyId);
    }
  }
  for (const dl of params.documentLinks) {
    if (dl.entityType === 'matter') matterIds.add(dl.entityId);
    else if (dl.entityType === 'person') personIds.add(dl.entityId);
    else if (dl.entityType === 'organisation') organisationIds.add(dl.entityId);
  }
  for (const lr of [...params.candidateLinks, ...(params.existingLinks ?? [])]) {
    const rt = (lr as { recordType: string }).recordType;
    if (rt === 'matter') matterIds.add(lr.recordId);
    else if (rt === 'person') personIds.add(lr.recordId);
    else if (rt === 'organisation') organisationIds.add(lr.recordId);
    else if (rt === 'document') documentIds.add(lr.recordId);
  }

  const lookup = await loadActiveBarrierLookupForTargets(ctx, {
    matterIds: Array.from(matterIds),
    personIds: Array.from(personIds),
    organisationIds: Array.from(organisationIds),
    documentIds: Array.from(documentIds),
  });
  return {
    activeBarriers: lookup.activeBarriers,
    getRecipientBarrierContext: lookup.getRecipientBarrierContext,
  };
}

/**
 * Validates that every task assignee (and at least one active team member when
 * assigned to a team on restricted or barrier-protected links) has access to every
 * linked matter, draft/barriered enquiry, quote, person, organisation, key date,
 * and document (`R509` / `R934`).
 */
export function validateTaskAssigneesAndTeamAccess(params: {
  readonly tenantId: string;
  readonly existing: Task | null;
  readonly candidateLinks: Task['linkedRecords'];
  readonly effectiveLinkedKeyDateId: string | null;
  readonly matters: readonly Matter[];
  readonly linkedMatters: readonly Matter[];
  readonly enquiries: readonly Enquiry[];
  readonly linkedEnquiriesList: readonly Enquiry[];
  readonly quotes: readonly Quote[];
  readonly loadedKeyDateById: ReadonlyMap<string, KeyDate>;
  readonly documents: readonly GeneratedDocumentRecord[];
  readonly documentLinks: readonly DocumentLinkRecord[];
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly targetAssigneeIds: readonly string[];
  readonly targetTeamId: string | null;
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly getCandidateBarrierCtx: (personId: string) => ViewerBarrierContext;
  readonly existingMatterIds: ReadonlySet<string>;
  readonly existingEnquiryIds: ReadonlySet<string>;
  readonly internalSystemStep: boolean;
}): ({ error: string } & ActionDenied) | null {
  const {
    tenantId,
    existing,
    candidateLinks,
    matters,
    linkedMatters,
    enquiries,
    linkedEnquiriesList,
    quotes,
    documents,
    documentLinks,
    people,
    teams,
    rbacConfig,
    targetAssigneeIds,
    targetTeamId,
    activeBarriers,
    getCandidateBarrierCtx,
    existingMatterIds,
    existingEnquiryIds,
    internalSystemStep,
  } = params;

  const matterById = new Map(matters.map((m) => [m.id, m] as const));
  const enquiryById = new Map(enquiries.map((e) => [e.id, e] as const));
  const quoteById = new Map(quotes.map((q) => [q.id, q] as const));
  const docById = new Map(documents.map((d) => [d.id, d] as const));
  const docLinksByDocId = new Map<string, DocumentLinkRecord[]>();
  for (const dl of documentLinks) {
    const arr = docLinksByDocId.get(dl.documentId) ?? [];
    arr.push(dl);
    docLinksByDocId.set(dl.documentId, arr);
  }

  const linkedQuoteMap = new Map<string, Quote>();
  const linkedPersonIdSet = new Set<string>();
  const linkedOrgIdSet = new Set<string>();
  const linkedDocIdSet = new Set<string>();
  for (const lr of candidateLinks) {
    const rt = (lr as { recordType: string }).recordType;
    if (rt === 'quote') {
      const q = quoteById.get(lr.recordId);
      if (q) linkedQuoteMap.set(q.id, q);
    } else if (rt === 'person' && lr.recordId) {
      linkedPersonIdSet.add(lr.recordId);
    } else if (rt === 'organisation' && lr.recordId) {
      linkedOrgIdSet.add(lr.recordId);
    } else if (rt === 'document' && lr.recordId) {
      linkedDocIdSet.add(lr.recordId);
    }
  }
  const linkedQuotesList = Array.from(linkedQuoteMap.values());
  const linkedPersonIds = Array.from(linkedPersonIdSet);
  const linkedOrgIds = Array.from(linkedOrgIdSet);
  const linkedDocumentIds = Array.from(linkedDocIdSet);

  const existingQuoteIds = new Set<string>();
  const existingPersonIds = new Set<string>();
  const existingOrgIds = new Set<string>();
  const existingDocumentIds = new Set<string>();
  const existingAssigneeSet = new Set(
    existing
      ? existing.assignedPersonIds ?? (existing.assignedPersonId ? [existing.assignedPersonId] : [])
      : [],
  );
  if (existing) {
    for (const lr of existing.linkedRecords ?? []) {
      const rt = (lr as { recordType: string }).recordType;
      if (rt === 'quote') existingQuoteIds.add(lr.recordId);
      else if (rt === 'person') existingPersonIds.add(lr.recordId);
      else if (rt === 'organisation') existingOrgIds.add(lr.recordId);
      else if (rt === 'document') existingDocumentIds.add(lr.recordId);
    }
  }

  const canCandidateAccessMatter = (
    m: Matter,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean =>
    canPersonAccessMatter(
      m,
      candidateId,
      candidate,
      { allPeople: people, teams, config: { rbac: rbacConfig }, tenantId },
      bCtx,
    );

  const canCandidateAccessPartyId = (
    targetType: 'person' | 'organisation',
    id: string | null | undefined,
    candidateId: string,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    const clean = typeof id === 'string' ? id.trim() : '';
    if (!clean) return true;
    return canPersonAccessBarrierTarget(targetType, clean, candidateId, bCtx);
  };

  const canCandidateAccessEnquiry = (
    le: Enquiry,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): 'ok' | 'draft' | 'barrier' => {
    if (le.status === 'Draft' && le.createdById !== candidateId && le.takenById !== candidateId) {
      return 'draft';
    }
    if (!canCandidateAccessPartyId('person', le.linkedPersonId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (!canCandidateAccessPartyId('person', le.referrerPersonId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (!canCandidateAccessPartyId('organisation', le.linkedOrganisationId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (le.convertedMatterId) {
      const cm = matterById.get(le.convertedMatterId);
      if (cm && !canCandidateAccessMatter(cm, candidateId, candidate, bCtx)) return 'barrier';
    }
    for (const m of matters) {
      if (m.sourceEnquiryId === le.id && !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) {
        return 'barrier';
      }
    }
    return 'ok';
  };

  const canCandidateAccessQuote = (
    q: Quote,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    if (!canCandidateAccessPartyId('person', q.linkedPersonId, candidateId, bCtx)) return false;
    if (!canCandidateAccessPartyId('organisation', q.linkedOrganisationId, candidateId, bCtx)) {
      return false;
    }
    if (q.linkedEnquiryId) {
      const le = enquiryById.get(q.linkedEnquiryId);
      if (le && canCandidateAccessEnquiry(le, candidateId, candidate, bCtx) !== 'ok') return false;
    }
    if (q.convertedMatterId) {
      const cm = matterById.get(q.convertedMatterId);
      if (cm && !canCandidateAccessMatter(cm, candidateId, candidate, bCtx)) return false;
    }
    for (const m of matters) {
      if (m.sourceQuoteId === q.id && !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) {
        return false;
      }
    }
    return true;
  };

  const canCandidateAccessDocument = (
    docId: string,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    if (!canPersonAccessBarrierTarget('document', docId, candidateId, bCtx)) return false;
    const doc = docById.get(docId);
    if (!doc || doc.isDeleted) return false;
    if (doc.primaryMatterId) {
      const pm = matterById.get(doc.primaryMatterId);
      if (!pm || !canCandidateAccessMatter(pm, candidateId, candidate, bCtx)) return false;
    }
    if (doc.primaryEnquiryId) {
      const pe = enquiryById.get(doc.primaryEnquiryId);
      if (!pe || canCandidateAccessEnquiry(pe, candidateId, candidate, bCtx) !== 'ok') {
        return false;
      }
    }
    if (doc.primaryClientId) {
      if (
        !canCandidateAccessPartyId('person', doc.primaryClientId, candidateId, bCtx) ||
        !canCandidateAccessPartyId('organisation', doc.primaryClientId, candidateId, bCtx)
      ) {
        return false;
      }
    }
    if (doc.recipientPartyId) {
      if (
        !canCandidateAccessPartyId('person', doc.recipientPartyId, candidateId, bCtx) ||
        !canCandidateAccessPartyId('organisation', doc.recipientPartyId, candidateId, bCtx)
      ) {
        return false;
      }
    }
    for (const dl of docLinksByDocId.get(docId) ?? []) {
      if (dl.entityType === 'matter') {
        const m = matterById.get(dl.entityId);
        if (!m || !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) return false;
      } else if (dl.entityType === 'enquiry') {
        const e = enquiryById.get(dl.entityId);
        if (!e || canCandidateAccessEnquiry(e, candidateId, candidate, bCtx) !== 'ok') return false;
      } else if (dl.entityType === 'person' || dl.entityType === 'organisation') {
        if (!canCandidateAccessPartyId(dl.entityType, dl.entityId, candidateId, bCtx)) return false;
      }
    }
    return true;
  };

  const linkedRecordBarrierDenial = () => {
    const msg =
      'Selected assignee cannot be assigned to this task because they do not have access to one or more linked records.';
    return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
  };

  for (const pid of targetAssigneeIds) {
    const isExistingAssignee = Boolean(existing && existingAssigneeSet.has(pid));
    const assignee = people.find((p) => p.id === pid) ?? null;
    const assigneeBarrierCtx = getCandidateBarrierCtx(pid);

    for (const lm of linkedMatters) {
      if (isExistingAssignee && existingMatterIds.has(lm.id)) continue;
      if (!canCandidateAccessMatter(lm, pid, assignee, assigneeBarrierCtx)) {
        const msg = `Selected assignee does not have access to restricted matter "${lm.id}".`;
        return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
      }
    }
    for (const le of linkedEnquiriesList) {
      if (isExistingAssignee && existingEnquiryIds.has(le.id)) continue;
      const status = canCandidateAccessEnquiry(le, pid, assignee, assigneeBarrierCtx);
      if (status === 'draft') {
        const msg = `Selected assignee does not have access to personal draft enquiry "${le.id}".`;
        return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
      }
      if (status === 'barrier') {
        return linkedRecordBarrierDenial();
      }
    }
    for (const lq of linkedQuotesList) {
      if (isExistingAssignee && existingQuoteIds.has(lq.id)) continue;
      if (!canCandidateAccessQuote(lq, pid, assignee, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const lpId of linkedPersonIds) {
      if (isExistingAssignee && existingPersonIds.has(lpId)) continue;
      if (!canCandidateAccessPartyId('person', lpId, pid, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const loId of linkedOrgIds) {
      if (isExistingAssignee && existingOrgIds.has(loId)) continue;
      if (!canCandidateAccessPartyId('organisation', loId, pid, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const ldId of linkedDocumentIds) {
      if (isExistingAssignee && existingDocumentIds.has(ldId)) continue;
      if (!canCandidateAccessDocument(ldId, pid, assignee, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
  }

  const isMatterRestrictedLink = (m: Matter) =>
    Boolean(m.isStaffMatter) ||
    Boolean(m.hasEthicalWall) ||
    (Array.isArray(m.restrictedAccessUserIds) && m.restrictedAccessUserIds.length > 0);
  const hasAnyBarrieredLink = activeBarriers.length > 0;
  const hasRestrictedLink =
    linkedMatters.some(isMatterRestrictedLink) ||
    linkedEnquiriesList.some((e) => e.status === 'Draft') ||
    hasAnyBarrieredLink;
  const hasNewlyAddedLink =
    linkedMatters.some((m) => !existingMatterIds.has(m.id)) ||
    linkedEnquiriesList.some((e) => !existingEnquiryIds.has(e.id)) ||
    linkedQuotesList.some((q) => !existingQuoteIds.has(q.id)) ||
    linkedPersonIds.some((id) => !existingPersonIds.has(id)) ||
    linkedOrgIds.some((id) => !existingOrgIds.has(id)) ||
    linkedDocumentIds.some((id) => !existingDocumentIds.has(id));
  const hasNewlyAddedRestrictedLink =
    linkedMatters.some((m) => !existingMatterIds.has(m.id) && isMatterRestrictedLink(m)) ||
    linkedEnquiriesList.some((e) => !existingEnquiryIds.has(e.id) && e.status === 'Draft') ||
    (hasAnyBarrieredLink && hasNewlyAddedLink);
  const shouldCheckTargetTeam =
    !existing ||
    targetTeamId !== (existing.assignedTeamId ?? null) ||
    hasNewlyAddedRestrictedLink;

  if (!internalSystemStep && targetTeamId && hasRestrictedLink && shouldCheckTargetTeam) {
    const targetTeam = teams.find((tm) => tm.id === targetTeamId && tm.active);
    const candidateMembers = targetTeam
      ? Array.from(new Set([...targetTeam.memberIds, ...targetTeam.leadIds]))
      : [];
    const hasPermittedTeamMember = candidateMembers.some((mid) => {
      const member = people.find(
        (p) =>
          p.id === mid &&
          p.isEmployee &&
          !p.mergedIntoId &&
          p.recordStatusId !== 'record_status.archived' &&
          !isLeaverPerson(p),
      );
      if (!member) return false;
      const memberBarrierCtx = getCandidateBarrierCtx(mid);
      if (linkedMatters.some((lm) => !canCandidateAccessMatter(lm, mid, member, memberBarrierCtx))) {
        return false;
      }
      if (
        linkedEnquiriesList.some(
          (le) => canCandidateAccessEnquiry(le, mid, member, memberBarrierCtx) !== 'ok',
        )
      ) {
        return false;
      }
      if (linkedQuotesList.some((lq) => !canCandidateAccessQuote(lq, mid, member, memberBarrierCtx))) {
        return false;
      }
      if (linkedPersonIds.some((id) => !canCandidateAccessPartyId('person', id, mid, memberBarrierCtx))) {
        return false;
      }
      if (linkedOrgIds.some((id) => !canCandidateAccessPartyId('organisation', id, mid, memberBarrierCtx))) {
        return false;
      }
      if (
        linkedDocumentIds.some(
          (docId) => !canCandidateAccessDocument(docId, mid, member, memberBarrierCtx),
        )
      ) {
        return false;
      }
      return true;
    });
    if (!hasPermittedTeamMember) {
      const msg = linkedMatters.some(isMatterRestrictedLink)
        ? 'The selected team has no permitted members who can access the linked restricted matter.'
        : 'The selected team has no permitted members who can access the linked restricted records.';
      return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
    }
  }

  return null;
}
