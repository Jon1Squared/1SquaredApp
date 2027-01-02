import 'server-only';

/**
 * Gated server-side finance loaders (`src/server/financeServices.ts`, ADR 0029 / Slice S0-10).
 *
 * Every function resolves the actor's permissions against the active tenant and
 * filters PMS rows by `canPersonAccessMatter` (`buildRecordVisibility`) before
 * computing any summary or roll-up.
 */

import {
  assertValidPostgresTenantContext,
  compareOneSquaredAndPmsEstimates,
  evaluateTargetBarrierAccess,
  type EstimateComparisonStatus,
  type MatterEstimateWorkBasis,
  type PermissionKey,
  type TenantContext,
  type ViewerBarrierContext,
} from '@platform/core';
import { buildActionDenied, isActionDenied, type ActionDenied } from '@/domain/actionResult';
import { createDefaultHomePagesConfig, resolveEmployeeRoles } from '@/domain/homeConfig';
import { resolveMatterDefaultResponsiblePersonIds } from '@/domain/keyDates';
import { personDisplayName, primaryEmail } from '@/domain/names';
import {
  buildFeeEarnerWeeklyTime,
  buildFirmFinanceRollups,
  findPmsCodeForRecord,
  isValidPmsAsAtDate,
  PMS_AS_AT_UNAVAILABLE_LABEL,
  suggestMatterMatches,
  type PmsAdminSnapshot,
  type PmsLinkedRecordSummary,
  type PmsLinksAdminPageData,
  type PmsLinksSubTab,
} from '@/domain/pms';
import { getActiveActorSession } from '@/domain/rbac';
import type { HomePagesConfig, Matter, Organisation, Person, PmsLink, Team } from '@/domain/types';
import {
  createVerifiedTenantContext,
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getEstimateRevisionRepository,
  getHrAndRbacRepository,
  getMatterRepository,
  getPartyRepository,
  getPmsRepository,
  isNonLiveDemoEnvironment,
  resolveCurrentTenantContext,
} from '@/platform/tenantRuntime';
import { resolveEffectiveMatterFeeTerms } from './estimateRevisionServices';
import type {
  PmsCashReceivedSummary,
  PmsClient,
  PmsClientAccountEntry,
  PmsClientFinancials,
  PmsDepartmentFinancials,
  PmsDisbursement,
  PmsExtractInfo,
  PmsFeeEarner,
  PmsFeeEarnerPerformance,
  PmsFeeEarnerWeeklyTime,
  PmsInvoiceBalance,
  PmsInvoiceDetail,
  PmsMatter,
  PmsMatterFinancials,
  PmsMonthlyFeesBilled,
} from '@/pms/types';
import {
  createVerifiedSessionActorFromEntraSession,
  type VerifiedEntraSessionPayload,
} from './entraAuth';
import { canPersonAccessMatter, resolvePersonPermissionSet } from './rbacRuntime';
import { hydrateViewerBarrierContextForRecords } from './informationBarrierServices';
import { loadTenantCatalogueStoreView } from './serviceSupport';
import { buildRecordVisibility, EMPTY_HIDDEN_KEY_DATE_IDS } from './visibility';

export type FinanceActorInput =
  | string
  | { readonly personId: string }
  | { readonly id: string }
  | TenantContext
  | null
  | undefined;

export function isTenantContextInput(actor: FinanceActorInput): actor is TenantContext {
  return Boolean(
    actor &&
      typeof actor === 'object' &&
      'tenantId' in actor &&
      'postgresDatabaseName' in actor &&
      'actorId' in actor,
  );
}

export interface OneSquaredMatterBudgetComparisonDto {
  readonly status: EstimateComparisonStatus;
  readonly pmsAcceptedEstimateExVatGbp: number | null;
  readonly pmsAcceptedEstimateId: string | null;
  readonly pmsAcceptedEstimateDate: string | null;
  readonly deltaGbp: number | null;
  readonly hasPendingPmsEstimate: boolean;
  readonly hasDeclinedPmsEstimate: boolean;
  readonly unacceptedPmsEstimateNotice: string | null;
  readonly isPmsStale: boolean;
  readonly staleReason: 'as_at_age' | 'revision_newer_than_import' | null;
  readonly pmsAsAtDate: string | null;
}

export interface OneSquaredMatterBudgetMetrics {
  readonly matterId: string;
  readonly isLinkedToOneSquared: true;
  readonly effectiveWorkBasis: MatterEstimateWorkBasis;
  readonly budgetExVatGbp: number | null;
  readonly feeEstimateExVatGbp: number | null;
  readonly agreedCapExVatGbp: number | null;
  readonly usedExVatGbp: number;
  readonly budgetUsedPct: number | null;
  readonly driftedFromHistory: boolean;
  readonly driftNotice: string | null;
  readonly comparison: OneSquaredMatterBudgetComparisonDto;
}

export interface MatterFinanceRowsResult {
  pmsExtractInfo: PmsExtractInfo;
  pmsLinks: PmsLink[];
  pmsSummaryByMatterId: Record<string, PmsMatterFinancials>;
  oneSquaredBudgetByMatterId?: Record<string, OneSquaredMatterBudgetMetrics>;
  allMatterFins: PmsMatterFinancials[];
  pmsAgedDebt: PmsInvoiceBalance[];
  pmsInvoices: PmsInvoiceDetail[];
  pmsAllDisbursements: PmsDisbursement[];
  pmsClientAccountByMatterCode: Record<string, PmsClientAccountEntry[]>;
}

export interface MyFinanceFiguresResult {
  myFeeEarnerFigures: PmsFeeEarnerPerformance | null;
  myWeeklyTime: PmsFeeEarnerWeeklyTime | null;
}

export interface FirmFinanceResult {
  pmsExtractInfo: PmsExtractInfo;
  allFeeEarnerPerformance: PmsFeeEarnerPerformance[];
  pmsMonthlyFeesBilled: { months: PmsMonthlyFeesBilled[]; yearToDateTotal: number };
  pmsCashReceived: PmsCashReceivedSummary;
  pmsDepartmentFinancials: {
    departments: PmsDepartmentFinancials[];
    firmTotal: PmsDepartmentFinancials;
  };
  allClientFins: PmsClientFinancials[];
  pmsSummaryByClientId: Record<string, PmsClientFinancials>;
}

function extractExplicitActorId(actor: FinanceActorInput): string | null {
  if (typeof actor === 'string') {
    return actor.trim() || null;
  }
  if (isTenantContextInput(actor)) {
    return actor.actorId.trim() || null;
  }
  if (actor && typeof actor === 'object') {
    if ('personId' in actor && typeof actor.personId === 'string') {
      return actor.personId.trim() || null;
    }
    if ('id' in actor && typeof actor.id === 'string') {
      return actor.id.trim() || null;
    }
  }
  return null;
}

function extractActorId(actor: FinanceActorInput): string | null {
  const explicitId = extractExplicitActorId(actor);
  if (explicitId) return explicitId;
  const sessionPersonId = getActiveActorSession()?.personId;
  return sessionPersonId ? sessionPersonId.trim() : null;
}

export async function verifyFinanceActorAndPermission(
  actorInput: FinanceActorInput,
  requiredPermission: PermissionKey,
): Promise<
  | {
      ok: true;
      isCleanDeployment: boolean;
      homePagesConfig?: HomePagesConfig;
      ctx: TenantContext;
      tenantContext: TenantContext;
      people: Person[];
      matters: Matter[];
      teams: Team[];
      actor: Person;
      effectiveWorkPerson: Person;
      permSet: ReturnType<typeof resolvePersonPermissionSet>;
      tokenRoles: readonly string[] | undefined;
      barrierContext: ViewerBarrierContext;
      hiddenMatterIds: ReadonlySet<string>;
      hiddenPmsMatterCodes: Set<string>;
      clientBarrierHiddenPmsMatterCodes: Set<string>;
      hiddenPmsClientCodes: Set<string>;
      accessibleLinkedPmsMatterCodes: Set<string>;
      visiblePmsLinks: PmsLink[];
      tenantPmsLinks: PmsLink[];
    }
  | ActionDenied
> {
  const tenantCfg = getActiveTenantConfiguration();
  const activeSession = getActiveActorSession();
  const activeVerifiedSession = activeSession?.verifiedSession as
    | VerifiedEntraSessionPayload
    | undefined;
  let verifiedTenantContext: TenantContext | null = null;
  if (isTenantContextInput(actorInput)) {
    assertValidPostgresTenantContext(actorInput);
    verifiedTenantContext = actorInput;
  } else if (activeVerifiedSession) {
    verifiedTenantContext = resolveCurrentTenantContext(
      createVerifiedSessionActorFromEntraSession(activeVerifiedSession),
      tenantCfg,
    );
  } else if (
    activeSession?.tenantId &&
    activeSession.tenantId.trim() !== tenantCfg.tenantId
  ) {
    throw new Error(
      `TENANCY_FORGERY_DETECTED: Session tenant "${activeSession.tenantId}" does not match active tenant "${tenantCfg.tenantId}".`,
    );
  }

  const explicitActorId = extractExplicitActorId(actorInput);
  if (
    activeSession?.personId &&
    explicitActorId &&
    explicitActorId !== activeSession.personId.trim()
  ) {
    return buildActionDenied(
      'FORBIDDEN',
      'Actor identity does not match the active authenticated session.',
    );
  }

  const actorId = extractActorId(actorInput);
  if (!actorId) {
    return buildActionDenied(
      'UNAUTHENTICATED',
      'Authentication is required to view finance data.',
    );
  }

  const prelimTenantContext: TenantContext =
    verifiedTenantContext ??
    createVerifiedTenantContext(
      {
        sub: actorId,
        tenantId: tenantCfg.tenantId,
        roles: [...(activeSession?.tokenRoles ?? ['fee-earner'])],
        mfaVerified: activeSession?.mfaVerified === true,
      },
      tenantCfg,
    );

  const [people, teams, firmProfile, homePagesConfig, tenantPmsLinks] =
    await Promise.all([
      getPartyRepository().listAllPeople<Person>(prelimTenantContext, {
        employeesAndLeaversOnly: true,
      }),
      getHrAndRbacRepository().listAllTeams<Team>(prelimTenantContext),
      getCatalogueRepository().getFirmProfile(prelimTenantContext),
      getCatalogueRepository().getHomePagesConfig<HomePagesConfig>(prelimTenantContext),
      getPmsRepository().listPmsLinks<PmsLink>(prelimTenantContext),
    ]);
  const linkedMatterIds = Array.from(
    new Set(
      tenantPmsLinks
        .filter((l) => l.entityType === 'matter')
        .map((l) => l.onesquaredId)
        .filter(Boolean),
    ),
  );
  const matters =
    linkedMatterIds.length > 0
      ? await getMatterRepository().listMattersUnfilteredByIdsOrSources<Matter>(
          prelimTenantContext,
          { ids: linkedMatterIds },
        )
      : [];
  const actor = people.find((p) => p.id === actorId && !p.mergedIntoId) ?? null;
  if (!actor) {
    return buildActionDenied(
      'FORBIDDEN',
      'Authenticated user record was not found or access is denied.',
    );
  }

  const tokenRoles =
    verifiedTenantContext &&
    verifiedTenantContext.actorId === actor.id &&
    Array.isArray(verifiedTenantContext.actorRoles) &&
    verifiedTenantContext.actorRoles.length > 0
      ? verifiedTenantContext.actorRoles
      : activeSession?.personId === actor.id
        ? activeSession?.tokenRoles
        : undefined;
  const permSet = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    tokenRoles,
    tokenRolesActorId: actor.id,
    mfaVerified:
      verifiedTenantContext?.mfaVerified ?? activeSession?.mfaVerified,
    context:
      verifiedTenantContext && verifiedTenantContext.tenantId === tenantCfg.tenantId
        ? verifiedTenantContext
        : undefined,
  });
  if (!permSet.permissions.has(requiredPermission)) {
    return buildActionDenied(
      'FORBIDDEN',
      `You do not have permission (${requiredPermission}) to view this finance data.`,
    );
  }
  if (permSet.mfaPendingPermissions.has(requiredPermission)) {
    return buildActionDenied(
      'MFA_REQUIRED',
      `Multi-factor authentication (MFA) is required for permission "${requiredPermission}".`,
    );
  }

  const actorRoles = resolveEmployeeRoles(actor, teams);
  const tenantContext: TenantContext =
    verifiedTenantContext ??
    createVerifiedTenantContext(
      {
        sub: actor.id,
        tenantId: tenantCfg.tenantId,
        roles: actorRoles.length > 0 ? [...actorRoles] : ['fee-earner'],
        mfaVerified: activeSession?.mfaVerified === true,
      },
      tenantCfg,
    );

  const matterClientIds = matters.flatMap((m) =>
    [m.clientId, ...(m.additionalClientIds ?? [])].filter((id): id is string => Boolean(id)),
  );
  const linkedPersonIds = Array.from(
    new Set([
      ...tenantPmsLinks
        .filter((l) => l.entityType === 'person')
        .map((l) => l.onesquaredId),
      ...matterClientIds,
    ].filter(Boolean)),
  );
  const linkedOrganisationIds = Array.from(
    new Set([
      ...tenantPmsLinks
        .filter((l) => l.entityType === 'organisation')
        .map((l) => l.onesquaredId),
      ...matterClientIds,
    ].filter(Boolean)),
  );
  const barrierContext = await hydrateViewerBarrierContextForRecords(
    tenantContext,
    actor.id,
    {
      matters,
      personIds: linkedPersonIds,
      organisationIds: linkedOrganisationIds,
    },
  );

  const visibility = buildRecordVisibility(null, actor, {
    people,
    matters,
    teams,
    tokenRoles,
    hiddenKeyDateIds: EMPTY_HIDDEN_KEY_DATE_IDS,
    barrierContext,
  });
  const hiddenMatterIds = visibility.hiddenMatterIds;
  const hiddenPmsClientCodes = new Set(
    tenantPmsLinks
      .filter(
        (l) =>
          (l.entityType === 'person' || l.entityType === 'organisation') &&
          !evaluateTargetBarrierAccess(
            barrierContext,
            l.entityType,
            l.onesquaredId,
            actor.id,
          ).allowed,
      )
      .map((l) => l.pmsCode),
  );
  const hiddenPmsMatterCodes = new Set(
    tenantPmsLinks
      .filter((l) => l.entityType === 'matter' && hiddenMatterIds.has(l.onesquaredId))
      .map((l) => l.pmsCode),
  );
  const matterById = new Map(matters.map((m) => [m.id, m] as const));
  const isClientBlockedForMatter = (m: Matter): boolean => {
    const clientIds = [m.clientId, ...(m.additionalClientIds ?? [])]
      .map((id) => id?.trim())
      .filter((id): id is string => Boolean(id));
    return clientIds.some(
      (cid) =>
        !evaluateTargetBarrierAccess(barrierContext, 'person', cid, actor.id).allowed ||
        !evaluateTargetBarrierAccess(barrierContext, 'organisation', cid, actor.id).allowed,
    );
  };
  const clientBarrierHiddenPmsMatterCodes = new Set(
    tenantPmsLinks
      .filter((l) => {
        if (l.entityType !== 'matter') return false;
        const m = matterById.get(l.onesquaredId);
        return Boolean(m && isClientBlockedForMatter(m));
      })
      .map((l) => l.pmsCode),
  );
  const accessibleMatterIds = new Set(
    matters.filter((m) => !hiddenMatterIds.has(m.id)).map((m) => m.id),
  );
  const accessibleLinkedPmsMatterCodes = new Set(
    tenantPmsLinks
      .filter(
        (l) => l.entityType === 'matter' && accessibleMatterIds.has(l.onesquaredId),
      )
      .map((l) => l.pmsCode),
  );
  const visiblePmsLinks = tenantPmsLinks.filter(
    (l) =>
      !(l.entityType === 'matter' && hiddenMatterIds.has(l.onesquaredId)) &&
      !(
        (l.entityType === 'person' || l.entityType === 'organisation') &&
        hiddenPmsClientCodes.has(l.pmsCode)
      ),
  );
  const effectiveWorkPerson: Person =
    isNonLiveDemoEnvironment() && actor.demo && actor.showsWorkOfId
      ? (people.find((p) => p.id === actor.showsWorkOfId) ?? actor)
      : actor;

  return {
    ok: true,
    isCleanDeployment: Boolean(firmProfile?.isCleanDeployment),
    homePagesConfig: homePagesConfig ?? undefined,
    ctx: tenantContext,
    tenantContext,
    people,
    matters,
    teams,
    actor,
    effectiveWorkPerson,
    permSet,
    tokenRoles,
    barrierContext,
    hiddenMatterIds,
    hiddenPmsMatterCodes,
    clientBarrierHiddenPmsMatterCodes,
    hiddenPmsClientCodes,
    accessibleLinkedPmsMatterCodes,
    visiblePmsLinks,
    tenantPmsLinks,
  };
}

/**
 * Shared batch helper (`S2-07`, `R1225`, `R1237`): computes 1Squared authoritative
 * budget metrics and PMS estimate comparisons for a set of linked matters in two
 * batch queries (active revisions + PMS fee estimates), never one query per matter.
 */
export async function computeOneSquaredBudgetsForMatterLinks(input: {
  readonly ctx: TenantContext;
  readonly matters: readonly Pick<
    Matter,
    'id' | 'billingBasisId' | 'feeEstimateGbp' | 'agreedFeeCapGbp' | 'fieldValues'
  >[];
  readonly pmsLinks: readonly Pick<PmsLink, 'entityType' | 'onesquaredId' | 'pmsCode'>[];
  readonly pmsSummaryByMatterId: Readonly<Record<string, PmsMatterFinancials>>;
  readonly pmsExtractInfo: Pick<PmsExtractInfo, 'asAtDate' | 'importedAt'>;
}): Promise<Record<string, OneSquaredMatterBudgetMetrics>> {
  const linkedMatterIds: string[] = [];
  const linkedCodesSet = new Set<string>();
  for (const link of input.pmsLinks) {
    if (link.entityType !== 'matter') continue;
    const fin = input.pmsSummaryByMatterId[link.onesquaredId];
    if (!fin) continue;
    if (!linkedMatterIds.includes(link.onesquaredId)) {
      linkedMatterIds.push(link.onesquaredId);
    }
    linkedCodesSet.add(fin.matter_code);
  }
  const result: Record<string, OneSquaredMatterBudgetMetrics> = {};
  if (linkedMatterIds.length === 0) return result;

  const tenantCfg = getActiveTenantConfiguration();
  const staleDays = tenantCfg.matterCosts?.pmsStaleWarningDays ?? 7;
  const pmsRepo = getPmsRepository();
  const [activeRevsByMatterId, pmsEstimateRows] = await Promise.all([
    getEstimateRevisionRepository().getActiveRevisionsForMatterIds(
      input.ctx,
      linkedMatterIds,
    ),
    pmsRepo.listFeeEstimatesByMatterCodes(input.ctx, Array.from(linkedCodesSet)),
  ]);
  const pmsEstByCode = new Map<string, typeof pmsEstimateRows>();
  for (const row of pmsEstimateRows) {
    const list = pmsEstByCode.get(row.matter_code) ?? [];
    list.push(row);
    pmsEstByCode.set(row.matter_code, list);
  }
  const matterById = new Map(input.matters.map((m) => [m.id, m]));
  for (const matterId of linkedMatterIds) {
    const matter = matterById.get(matterId);
    const fin = input.pmsSummaryByMatterId[matterId];
    if (!matter || !fin) continue;
    const activeRev = activeRevsByMatterId.get(matterId) ?? null;
    const eff = resolveEffectiveMatterFeeTerms(matter as Matter, activeRev);
    const usedPence = Math.round(
      (Number(fin.fees_billed ?? 0) + Number(fin.unbilled_wip ?? 0)) * 100,
    );
    const usedExVatGbp = usedPence / 100;
    const budgetExVatGbp =
      eff.authoritativeBudgetExVatPence !== null
        ? Number(eff.authoritativeBudgetExVatPence) / 100
        : null;
    const budgetUsedPct =
      budgetExVatGbp !== null && budgetExVatGbp > 0
        ? usedExVatGbp / budgetExVatGbp
        : null;
    const rows = (pmsEstByCode.get(fin.matter_code) ?? []).map((r) => ({
      estimateId: r.estimate_id,
      dateGiven: r.date_given,
      feesEstimatePence: BigInt(Math.round(Number(r.fees_estimate ?? 0) * 100)),
      acceptedByClient: r.accepted_by_client,
    }));
    const cmp = compareOneSquaredAndPmsEstimates({
      hasPmsLink: true,
      oneSquaredBudgetExVatPence: eff.authoritativeBudgetExVatPence,
      activeRevisionRecordedAtIso: activeRev?.recordedAt ?? null,
      pmsFeeEstimates: rows,
      pmsMatterFallbackEstimatePence:
        fin.fee_estimate > 0 ? BigInt(Math.round(fin.fee_estimate * 100)) : null,
      pmsAsAtDate: input.pmsExtractInfo.asAtDate,
      pmsImportedAtIso: input.pmsExtractInfo.importedAt,
      pmsStaleWarningDays: staleDays,
    });
    result[matterId] = {
      matterId,
      isLinkedToOneSquared: true,
      effectiveWorkBasis: eff.effectiveWorkBasis,
      budgetExVatGbp,
      feeEstimateExVatGbp: eff.feeEstimateGbp,
      agreedCapExVatGbp: eff.agreedFeeCapGbp,
      usedExVatGbp,
      budgetUsedPct,
      driftedFromHistory: eff.driftedFromHistory,
      driftNotice: eff.driftNotice,
      comparison: {
        status: cmp.status,
        pmsAcceptedEstimateExVatGbp:
          cmp.pmsAcceptedEstimateExVatPence !== null
            ? Number(cmp.pmsAcceptedEstimateExVatPence) / 100
            : null,
        pmsAcceptedEstimateId: cmp.pmsAcceptedEstimateId,
        pmsAcceptedEstimateDate: cmp.pmsAcceptedEstimateDate,
        deltaGbp: cmp.deltaPence !== null ? Number(cmp.deltaPence) / 100 : null,
        hasPendingPmsEstimate: cmp.hasPendingPmsEstimate,
        hasDeclinedPmsEstimate: cmp.hasDeclinedPmsEstimate,
        unacceptedPmsEstimateNotice: cmp.unacceptedPmsEstimateNotice,
        isPmsStale: cmp.isPmsStale,
        staleReason: cmp.staleReason,
        pmsAsAtDate: cmp.pmsAsAtDate,
      },
    };
  }
  return result;
}

/**
 * Loads per-matter PMS summaries, aged debt, invoices, disbursements, and client
 * account entries for linked 1Squared matters the actor can access.
 *
 * Requires `finance:view_matter` and fails closed on unlinked PMS matters.
 */
export async function getMatterFinanceRows(
  actorInput: FinanceActorInput,
  matterIds?: readonly string[],
  options?: { readonly summaryOnly?: boolean },
): Promise<MatterFinanceRowsResult | ActionDenied> {
  const auth = await verifyFinanceActorAndPermission(actorInput, 'finance:view_matter');
  if (!auth.ok) return auth;

  const {
    ctx,
    isCleanDeployment,
    people,
    matters,
    teams,
    actor,
    effectiveWorkPerson,
    permSet,
    tokenRoles,
    barrierContext,
    hiddenMatterIds,
    accessibleLinkedPmsMatterCodes,
    visiblePmsLinks,
    tenantPmsLinks,
  } = auth;

  const hasFirmFinanceView = permSet.permissions.has('finance:view');
  const isOwnMatterForFinance = (matter: Matter): boolean => {
    if (hasFirmFinanceView) return true;
    const teamIds = resolveMatterDefaultResponsiblePersonIds(matter);
    return (
      teamIds.includes(effectiveWorkPerson.id) || teamIds.includes(actor.id)
    );
  };

  const ownMatterIds = hasFirmFinanceView
    ? null
    : new Set(
        matters
          .filter(
            (m) =>
              !m.mergedIntoId &&
              !hiddenMatterIds.has(m.id) &&
              isOwnMatterForFinance(m),
          )
          .map((m) => m.id),
      );

  const scopedVisiblePmsLinks = hasFirmFinanceView
    ? visiblePmsLinks
    : visiblePmsLinks.filter(
        (l) => l.entityType !== 'matter' || ownMatterIds!.has(l.onesquaredId),
      );
  const scopedAccessibleLinkedPmsMatterCodes = hasFirmFinanceView
    ? accessibleLinkedPmsMatterCodes
    : new Set(
        scopedVisiblePmsLinks
          .filter((l) => l.entityType === 'matter')
          .map((l) => l.pmsCode),
      );

  let allowedPmsCodesFilter: Set<string> | null = null;
  let allowedMatterIdsFilter: Set<string> | null = null;

  if (matterIds !== undefined) {
    allowedMatterIdsFilter = new Set<string>();
    allowedPmsCodesFilter = new Set<string>();
    for (const matterId of matterIds) {
      const matter = matters.find((m) => m.id === matterId && !m.mergedIntoId);
      if (
        !matter ||
        !canPersonAccessMatter(
          matter,
          actor.id,
          actor,
          {
            allPeople: people,
            teams,
            tokenRoles,
            tokenRolesActorId: actor.id,
          },
          barrierContext,
        ) ||
        !isOwnMatterForFinance(matter)
      ) {
        return buildActionDenied(
          'FORBIDDEN',
          'Matter not found or access denied.',
        );
      }
      allowedMatterIdsFilter.add(matter.id);
      const code = findPmsCodeForRecord(scopedVisiblePmsLinks, 'matter', matter.id);
      if (code) {
        allowedPmsCodesFilter.add(code);
      }
    }
  }

  const now = new Date();
  const isCleanEmpty = isCleanDeployment && tenantPmsLinks.length === 0;

  if (isCleanEmpty) {
    return {
      pmsExtractInfo: {
        asAtDate: '',
        sourceFile: 'No PMS linked (Clean Client Deployment)',
        importedAt: now.toISOString(),
      },
      pmsLinks: scopedVisiblePmsLinks,
      pmsSummaryByMatterId: {},
      allMatterFins: [],
      pmsAgedDebt: [],
      pmsInvoices: [],
      pmsAllDisbursements: [],
      pmsClientAccountByMatterCode: {},
    };
  }

  const pmsRepo = getPmsRepository();
  const pmsExtractInfo = await pmsRepo.getExtractInfo(ctx);
  if (!isValidPmsAsAtDate(pmsExtractInfo.asAtDate)) {
    return {
      pmsExtractInfo: {
        asAtDate: '',
        sourceFile: PMS_AS_AT_UNAVAILABLE_LABEL,
        importedAt: pmsExtractInfo.importedAt,
      },
      pmsLinks: scopedVisiblePmsLinks,
      pmsSummaryByMatterId: {},
      allMatterFins: [],
      pmsAgedDebt: [],
      pmsInvoices: [],
      pmsAllDisbursements: [],
      pmsClientAccountByMatterCode: {},
    };
  }

  const isCodeAllowed = (matterCode: string): boolean => {
    if (!scopedAccessibleLinkedPmsMatterCodes.has(matterCode)) return false;
    if (allowedPmsCodesFilter && !allowedPmsCodesFilter.has(matterCode)) return false;
    return true;
  };
  const targetMatterCodes = Array.from(scopedAccessibleLinkedPmsMatterCodes).filter(
    (code) => isCodeAllowed(code),
  );

  const allMatterFins = await pmsRepo.getMatterFinanceSummaryRows(
    ctx,
    targetMatterCodes,
  );
  const finByMatterCode = new Map(allMatterFins.map((f) => [f.matter_code, f]));

  const pmsSummaryByMatterId: Record<string, PmsMatterFinancials> = {};
  const linkedMatterIdByCode = new Map<string, string>();
  const linkedMatterIds: string[] = [];
  for (const link of scopedVisiblePmsLinks) {
    if (link.entityType !== 'matter') continue;
    if (allowedMatterIdsFilter && !allowedMatterIdsFilter.has(link.onesquaredId)) {
      continue;
    }
    const fin = finByMatterCode.get(link.pmsCode);
    if (fin) {
      pmsSummaryByMatterId[link.onesquaredId] = fin;
      linkedMatterIdByCode.set(link.pmsCode, link.onesquaredId);
      linkedMatterIds.push(link.onesquaredId);
    }
  }

  // S2-07 (R1225): Batch-load active estimate revisions and PMS fee estimate rows ONCE per page.
  const oneSquaredBudgetByMatterId = await computeOneSquaredBudgetsForMatterLinks({
    ctx,
    matters,
    pmsLinks: scopedVisiblePmsLinks,
    pmsSummaryByMatterId,
    pmsExtractInfo,
  });

  if (options?.summaryOnly || targetMatterCodes.length === 0) {
    return {
      pmsExtractInfo,
      pmsLinks: scopedVisiblePmsLinks,
      pmsSummaryByMatterId,
      oneSquaredBudgetByMatterId,
      allMatterFins,
      pmsAgedDebt: [],
      pmsInvoices: [],
      pmsAllDisbursements: [],
      pmsClientAccountByMatterCode: {},
    };
  }

  const disbMatterCodes = allMatterFins
    .filter((mf) => mf.unbilled_disbursements > 0)
    .map((mf) => mf.matter_code);

  const [agedDebtRows, pmsInvoices, pmsAllDisbursements, allClientAccountEntries] =
    await Promise.all([
      targetMatterCodes.length > 0
        ? pmsRepo.listAgedDebtByMatterCodes(ctx, targetMatterCodes)
        : Promise.resolve([]),
      pmsRepo.listInvoicesByMatterCodes(ctx, targetMatterCodes),
      disbMatterCodes.length > 0
        ? pmsRepo.listDisbursementsByMatterCodes(ctx, disbMatterCodes)
        : Promise.resolve([]),
      pmsRepo.listClientAccountEntriesByMatterCodes(ctx, targetMatterCodes),
    ]);

  const pmsAgedDebt: PmsInvoiceBalance[] = agedDebtRows.filter((inv) =>
    isCodeAllowed(inv.matter_code),
  );
  const pmsClientAccountByMatterCode: Record<string, PmsClientAccountEntry[]> = {};
  for (const entry of allClientAccountEntries) {
    const existing = pmsClientAccountByMatterCode[entry.matter_code];
    if (existing) {
      existing.push(entry);
    } else {
      pmsClientAccountByMatterCode[entry.matter_code] = [entry];
    }
  }
  for (const mf of allMatterFins) {
    if (
      mf.client_account_balance > 0 &&
      !pmsClientAccountByMatterCode[mf.matter_code]
    ) {
      pmsClientAccountByMatterCode[mf.matter_code] = [];
    }
  }

  return {
    pmsExtractInfo,
    pmsLinks: scopedVisiblePmsLinks,
    pmsSummaryByMatterId,
    oneSquaredBudgetByMatterId,
    allMatterFins,
    pmsAgedDebt,
    pmsInvoices,
    pmsAllDisbursements,
    pmsClientAccountByMatterCode,
  };
}

/**
 * Loads the signed-in actor's own fee-earner hours and WIP (`myFeeEarnerFigures`,
 * `myWeeklyTime`), counting only linked 1Squared matters the actor can access.
 *
 * Requires `finance:view_matter` and fails closed on unlinked PMS matters.
 */
export async function getMyFinanceFigures(
  actorInput: FinanceActorInput,
): Promise<MyFinanceFiguresResult | ActionDenied> {
  const auth = await verifyFinanceActorAndPermission(actorInput, 'finance:view_matter');
  if (!auth.ok) return auth;

  const {
    ctx,
    isCleanDeployment,
    homePagesConfig,
    actor,
    effectiveWorkPerson,
    accessibleLinkedPmsMatterCodes,
    visiblePmsLinks,
    tenantPmsLinks,
  } = auth;
  const isCleanEmpty = isCleanDeployment && tenantPmsLinks.length === 0;
  if (isCleanEmpty) {
    return { myFeeEarnerFigures: null, myWeeklyTime: null };
  }

  const myFeCode =
    findPmsCodeForRecord(visiblePmsLinks, 'employee', effectiveWorkPerson.id) ??
    findPmsCodeForRecord(visiblePmsLinks, 'employee', actor.id);
  if (!myFeCode) {
    return { myFeeEarnerFigures: null, myWeeklyTime: null };
  }

  const feSummary = await getPmsRepository().getFeeEarnerTimeSummary(
    ctx,
    myFeCode,
    { accessibleMatterCodes: Array.from(accessibleLinkedPmsMatterCodes) },
  );
  const extractInfo = feSummary.extractInfo;
  if (!isValidPmsAsAtDate(extractInfo.asAtDate)) {
    return { myFeeEarnerFigures: null, myWeeklyTime: null };
  }
  const myFe = feSummary.feeEarner;
  if (!myFe) {
    return { myFeeEarnerFigures: null, myWeeklyTime: null };
  }

  const timeEntries = feSummary.timeEntries;
  const rollups = buildFirmFinanceRollups(
    {
      asAtDate: extractInfo.asAtDate,
      feeEarners: [myFe],
      clients: [],
      matterFinancials: [],
      invoices: [],
      timeEntries,
      payments: [],
    },
    new Set(),
  );
  const myFeeEarnerFigures = rollups.allFeeEarnerPerformance[0] ?? null;

  const activeTenantCfg = getActiveTenantConfiguration();
  const rawHomePagesConfig =
    homePagesConfig ??
    createDefaultHomePagesConfig(
      new Date().toISOString(),
      activeTenantCfg.branding.primaryDomain,
    );
  const myWeeklyTime = buildFeeEarnerWeeklyTime({
    feeEarner: myFe,
    timeEntries,
    asAtDate: extractInfo.asAtDate,
    customDailyPace: rawHomePagesConfig.firmSettings.workingDayPaceHours,
  });

  return {
    myFeeEarnerFigures,
    myWeeklyTime,
  };
}

/**
 * Loads firm-wide financial roll-ups (`allFeeEarnerPerformance`, `pmsMonthlyFeesBilled`,
 * `pmsCashReceived`, `pmsDepartmentFinancials`, `allClientFins`, `pmsSummaryByClientId`),
 * calculated strictly from matter-filtered rows via `buildFirmFinanceRollups`.
 *
 * Requires `finance:view`.
 */
export async function getFirmFinance(
  actorInput: FinanceActorInput,
): Promise<FirmFinanceResult | ActionDenied> {
  const auth = await verifyFinanceActorAndPermission(actorInput, 'finance:view');
  if (!auth.ok) return auth;

  const {
    ctx,
    actor,
    isCleanDeployment,
    hiddenPmsMatterCodes,
    clientBarrierHiddenPmsMatterCodes,
    hiddenPmsClientCodes,
    visiblePmsLinks,
    tenantPmsLinks,
  } = auth;
  const now = new Date();
  const isCleanEmpty = isCleanDeployment && tenantPmsLinks.length === 0;
  if (isCleanEmpty) {
    return {
      pmsExtractInfo: {
        asAtDate: '',
        sourceFile: 'No PMS linked (Clean Client Deployment)',
        importedAt: now.toISOString(),
      },
      allFeeEarnerPerformance: [],
      pmsMonthlyFeesBilled: { months: [], yearToDateTotal: 0 },
      pmsCashReceived: {
        currentMonthTotal: 0,
        currentMonthReceiptCount: 0,
        previousMonthTotal: 0,
        previousMonthReceiptCount: 0,
      },
      pmsDepartmentFinancials: {
        departments: [],
        firmTotal: {
          practiceArea: 'Firm total',
          openMatters: 0,
          billedThisYear: 0,
          unbilledWip: 0,
          outstandingDebt: 0,
          overdueDebt: 0,
          currentMonthHours: 0,
        },
      },
      allClientFins: [],
      pmsSummaryByClientId: {},
    };
  }

  const sqlRollups = await getPmsRepository().getFirmFinanceRollupsSql(ctx, {
    hiddenMatterCodes: Array.from(hiddenPmsMatterCodes),
    hiddenClientCodes: Array.from(hiddenPmsClientCodes),
    clientBarrierHiddenMatterCodes: Array.from(clientBarrierHiddenPmsMatterCodes),
    viewerId: actor.id,
  });
  const extractInfo = sqlRollups.extractInfo;
  if (!isValidPmsAsAtDate(extractInfo.asAtDate)) {
    return {
      pmsExtractInfo: {
        asAtDate: '',
        sourceFile: PMS_AS_AT_UNAVAILABLE_LABEL,
        importedAt: extractInfo.importedAt,
      },
      allFeeEarnerPerformance: [],
      pmsMonthlyFeesBilled: { months: [], yearToDateTotal: 0 },
      pmsCashReceived: {
        currentMonthTotal: 0,
        currentMonthReceiptCount: 0,
        previousMonthTotal: 0,
        previousMonthReceiptCount: 0,
      },
      pmsDepartmentFinancials: {
        departments: [],
        firmTotal: {
          practiceArea: 'Firm total',
          openMatters: 0,
          billedThisYear: 0,
          unbilledWip: 0,
          outstandingDebt: 0,
          overdueDebt: 0,
          currentMonthHours: 0,
        },
      },
      allClientFins: [],
      pmsSummaryByClientId: {},
    };
  }
  const rollups = buildFirmFinanceRollups(
    {
      asAtDate: extractInfo.asAtDate,
      feeEarners: sqlRollups.feeEarners,
      clients: sqlRollups.clients,
      matterFinancials: sqlRollups.matterFinancials,
      invoices: sqlRollups.invoiceBalances,
      timeEntries: sqlRollups.timeEntries,
      payments: sqlRollups.payments,
    },
    hiddenPmsMatterCodes,
  );

  const finByClientCode = new Map(
    rollups.allClientFins.map((f) => [f.client_code, f]),
  );
  const pmsSummaryByClientId: Record<string, PmsClientFinancials> = {};
  for (const link of visiblePmsLinks) {
    if (link.entityType === 'organisation' || link.entityType === 'person') {
      const fin = finByClientCode.get(link.pmsCode);
      if (fin) {
        pmsSummaryByClientId[link.onesquaredId] = fin;
      }
    }
  }

  return {
    pmsExtractInfo: extractInfo,
    allFeeEarnerPerformance: rollups.allFeeEarnerPerformance,
    pmsMonthlyFeesBilled: rollups.pmsMonthlyFeesBilled,
    pmsCashReceived: rollups.pmsCashReceived,
    pmsDepartmentFinancials: rollups.pmsDepartmentFinancials,
    allClientFins: rollups.allClientFins,
    pmsSummaryByClientId,
  };
}

export type { PmsAdminSnapshot } from '@/domain/pms';

function buildPmsAdminSnapshotFromVerifiedAuth(
  auth: Extract<Awaited<ReturnType<typeof verifyFinanceActorAndPermission>>, { ok: true }>,
  storeValues: Awaited<ReturnType<typeof loadTenantCatalogueStoreView>>['values'],
  pmsSnap: Awaited<ReturnType<ReturnType<typeof getPmsRepository>['getPmsAdminSummarySnapshot']>>,
): PmsAdminSnapshot {
  const { isCleanDeployment, people, matters, teams, actor, tokenRoles, tenantPmsLinks, barrierContext, hiddenPmsClientCodes } =
    auth;
  if (isCleanDeployment && tenantPmsLinks.length === 0) {
    return {
      extractInfo: {
        asAtDate: '',
        sourceFile: 'No PMS linked (Clean Client Deployment)',
        importedAt: new Date().toISOString(),
      },
      pmsLinks: [],
      pmsFeeEarners: [],
      pmsClients: [],
      pmsMatters: [],
      suggestedMatterMatches: [],
    };
  }
  const visibleMatters = matters.filter((m) =>
    canPersonAccessMatter(
      m,
      actor.id,
      actor,
      {
        allPeople: people,
        teams,
        tokenRoles,
        tokenRolesActorId: actor.id,
      },
      barrierContext,
    ),
  );
  const visibleMatterIdSet = new Set(visibleMatters.map((m) => m.id));
  const hiddenPmsCodes = new Set(
    tenantPmsLinks
      .filter((l) => l.entityType === 'matter' && !visibleMatterIdSet.has(l.onesquaredId))
      .map((l) => l.pmsCode),
  );
  const effectiveHiddenClientCodes = new Set([
    ...hiddenPmsClientCodes,
    ...pmsSnap.effectiveHiddenClientCodes,
  ]);
  const visiblePmsLinks = tenantPmsLinks.filter(
    (l) =>
      !(l.entityType === 'matter' && !visibleMatterIdSet.has(l.onesquaredId)) &&
      !(
        (l.entityType === 'person' || l.entityType === 'organisation') &&
        effectiveHiddenClientCodes.has(l.pmsCode)
      ),
  );
  const extractInfo = pmsSnap.extractInfo as unknown as PmsExtractInfo;
  const pmsFeeEarners = pmsSnap.feeEarners as unknown as PmsFeeEarner[];
  const pmsClients = (pmsSnap.clients as unknown as PmsClient[]).filter(
    (pc) => !effectiveHiddenClientCodes.has(pc.client_code),
  );
  const pmsMatters = (pmsSnap.matters as unknown as PmsMatter[]).filter(
    (pm) =>
      !hiddenPmsCodes.has(pm.matter_code) &&
      !effectiveHiddenClientCodes.has(pm.client_code),
  );
  const suggestedMatterMatches = suggestMatterMatches(
    visiblePmsLinks,
    visibleMatters,
    pmsMatters,
    storeValues,
  );
  return {
    extractInfo,
    pmsLinks: visiblePmsLinks,
    pmsFeeEarners,
    pmsClients,
    pmsMatters,
    suggestedMatterMatches,
  };
}

export async function getPmsAdminSnapshot(
  byId?: FinanceActorInput,
): Promise<PmsAdminSnapshot | ActionDenied> {
  const auth = await verifyFinanceActorAndPermission(byId, 'finance:manage_links');
  if (!auth.ok) return auth;

  const { ctx, isCleanDeployment, tenantPmsLinks } = auth;
  if (isCleanDeployment && tenantPmsLinks.length === 0) {
    return {
      extractInfo: {
        asAtDate: '',
        sourceFile: 'No PMS linked (Clean Client Deployment)',
        importedAt: new Date().toISOString(),
      },
      pmsLinks: [],
      pmsFeeEarners: [],
      pmsClients: [],
      pmsMatters: [],
      suggestedMatterMatches: [],
    };
  }
  const store = await loadTenantCatalogueStoreView(ctx);
  const pmsSnap = await getPmsRepository().getPmsAdminSummarySnapshot(ctx, {
    hiddenClientCodes: Array.from(auth.hiddenPmsClientCodes),
    clientBarrierHiddenMatterCodes: Array.from(auth.clientBarrierHiddenPmsMatterCodes),
    viewerId: auth.actor.id,
  });
  return buildPmsAdminSnapshotFromVerifiedAuth(auth, store.values, pmsSnap);
}

const VALID_PMS_LINKS_SUBTABS = new Set<PmsLinksSubTab>([
  'organisations',
  'people',
  'employees',
  'matters',
]);

/**
 * Resolves linked display labels and a paged, searched SQL page of unlinked
 * 1Squared records from a validated `PmsAdminSnapshot` (`R700`), eliminating
 * client-side reliance on full-tenant directory arrays.
 */
export async function buildPmsLinksAdminDataFromSnapshot(
  ctx: TenantContext,
  actorId: string,
  hasRestrictedMatterAccess: boolean,
  pmsAdmin: PmsAdminSnapshot,
  input?: {
    readonly subTab?: PmsLinksSubTab;
    readonly query?: string;
    readonly page?: number;
    readonly pageSize?: number;
  },
): Promise<PmsLinksAdminPageData | ActionDenied> {
  const subTab = input?.subTab ?? 'organisations';
  if (!VALID_PMS_LINKS_SUBTABS.has(subTab)) {
    return buildActionDenied(
      'VALIDATION_ERROR',
      'subTab must be organisations, people, employees, or matters.',
    );
  }
  const rawQuery = input?.query ?? '';
  if (typeof rawQuery !== 'string' || rawQuery.length > 200) {
    return buildActionDenied(
      'VALIDATION_ERROR',
      'query must be a string of 200 characters or fewer.',
    );
  }
  const pageRaw = input?.page ?? 1;
  if (
    typeof pageRaw !== 'number' ||
    !Number.isInteger(pageRaw) ||
    pageRaw < 1
  ) {
    return buildActionDenied(
      'VALIDATION_ERROR',
      'page must be a positive integer.',
    );
  }
  const pageSizeRaw = input?.pageSize ?? 50;
  if (
    typeof pageSizeRaw !== 'number' ||
    !Number.isInteger(pageSizeRaw) ||
    pageSizeRaw < 1 ||
    pageSizeRaw > 100
  ) {
    return buildActionDenied(
      'VALIDATION_ERROR',
      'pageSize must be an integer between 1 and 100.',
    );
  }

  const query = rawQuery.trim();
  const page = pageRaw;
  const pageSize = pageSizeRaw;
  const offset = (page - 1) * pageSize;

  const partyRepo = getPartyRepository();
  const matterRepo = getMatterRepository();
  const viewerCtx: TenantContext =
    ctx.actorId === actorId ? ctx : { ...ctx, actorId };
  const allPmsLinks = await getPmsRepository().listPmsLinks<PmsLink>(viewerCtx);

  const orgLinksSnapshot = pmsAdmin.pmsLinks.filter(
    (l) => l.entityType === 'organisation',
  );
  const allOrgPmsLinks = allPmsLinks.filter(
    (l) => l.entityType === 'organisation',
  );
  const effectiveOrgLinks =
    allOrgPmsLinks.length >= orgLinksSnapshot.length
      ? allOrgPmsLinks
      : orgLinksSnapshot;
  const linkedOrgIds = Array.from(
    new Set(effectiveOrgLinks.map((l) => l.onesquaredId)),
  );

  const personLinksSnapshot = pmsAdmin.pmsLinks.filter(
    (l) => l.entityType === 'person',
  );
  const allPersonPmsLinks = allPmsLinks.filter(
    (l) => l.entityType === 'person',
  );
  const effectivePersonLinks =
    allPersonPmsLinks.length >= personLinksSnapshot.length
      ? allPersonPmsLinks
      : personLinksSnapshot;
  const linkedPersonIds = Array.from(
    new Set(effectivePersonLinks.map((l) => l.onesquaredId)),
  );

  const linkedEmployeeIds = Array.from(
    new Set(
      pmsAdmin.pmsLinks
        .filter((l) => l.entityType === 'employee')
        .map((l) => l.onesquaredId),
    ),
  );
  const allMatterPmsLinks = allPmsLinks.filter((l) => l.entityType === 'matter');
  const snapshotMatterLinks = pmsAdmin.pmsLinks.filter(
    (l) => l.entityType === 'matter',
  );
  const effectiveMatterLinks =
    allMatterPmsLinks.length >= snapshotMatterLinks.length
      ? allMatterPmsLinks
      : snapshotMatterLinks;
  const allMatterLinkIds = Array.from(
    new Set(effectiveMatterLinks.map((l) => l.onesquaredId)),
  );
  const linkedMatterIds = allMatterLinkIds;

  const [linkedOrgs, linkedPeople, linkedMatters] = await Promise.all([
    linkedOrgIds.length > 0
      ? partyRepo.listOrganisationsByIds<Organisation>(viewerCtx, linkedOrgIds)
      : Promise.resolve<Organisation[]>([]),
    linkedPersonIds.length > 0 || linkedEmployeeIds.length > 0
      ? partyRepo.listPeopleByIds<Person>(viewerCtx, [
          ...linkedPersonIds,
          ...linkedEmployeeIds,
        ])
      : Promise.resolve<Person[]>([]),
    allMatterLinkIds.length > 0
      ? matterRepo.listMattersByIds<Matter>(viewerCtx, allMatterLinkIds, {
          viewerId: actorId,
          hasRestrictedMatterAccess,
        })
      : Promise.resolve<Matter[]>([]),
  ]);
  const visibleOrgIdSet = new Set(linkedOrgs.map((o) => o.id));
  const visiblePersonIdSet = new Set(linkedPeople.map((p) => p.id));
  const visibleMatterIdSet = new Set(linkedMatters.map((m) => m.id));
  const hiddenClientLinks = [
    ...effectiveOrgLinks.filter((l) => !visibleOrgIdSet.has(l.onesquaredId)),
    ...effectivePersonLinks.filter((l) => !visiblePersonIdSet.has(l.onesquaredId)),
  ];
  const hiddenClientPmsCodes = new Set(hiddenClientLinks.map((l) => l.pmsCode));
  const hiddenMatterLinks = effectiveMatterLinks.filter(
    (l) => !visibleMatterIdSet.has(l.onesquaredId),
  );
  const hiddenRestrictedMatterLinksCount = hiddenMatterLinks.length;
  const hiddenMatterPmsCodes = new Set(hiddenMatterLinks.map((l) => l.pmsCode));
  const visiblePmsLinks = pmsAdmin.pmsLinks.filter(
    (l) =>
      !(l.entityType === 'matter' && !visibleMatterIdSet.has(l.onesquaredId)) &&
      !(l.entityType === 'organisation' && !visibleOrgIdSet.has(l.onesquaredId)) &&
      !(l.entityType === 'person' && !visiblePersonIdSet.has(l.onesquaredId)) &&
      !(
        (l.entityType === 'organisation' || l.entityType === 'person') &&
        hiddenClientPmsCodes.has(l.pmsCode)
      ),
  );
  const visiblePmsClients = pmsAdmin.pmsClients.filter(
    (pc) => !hiddenClientPmsCodes.has(pc.client_code),
  );
  const visiblePmsMatters = pmsAdmin.pmsMatters.filter(
    (pm) =>
      !hiddenMatterPmsCodes.has(pm.matter_code) &&
      !hiddenClientPmsCodes.has(pm.client_code),
  );
  const filteredPmsAdmin: PmsAdminSnapshot =
    visiblePmsLinks.length !== pmsAdmin.pmsLinks.length ||
    visiblePmsClients.length !== pmsAdmin.pmsClients.length ||
    visiblePmsMatters.length !== pmsAdmin.pmsMatters.length
      ? {
          ...pmsAdmin,
          pmsLinks: visiblePmsLinks,
          pmsClients: visiblePmsClients,
          pmsMatters: visiblePmsMatters,
        }
      : pmsAdmin;

  const linkedRecordTitles: Record<string, PmsLinkedRecordSummary> = {};
  for (const o of linkedOrgs) {
    linkedRecordTitles[o.id] = {
      id: o.id,
      entityType: 'organisation',
      label: o.legalName,
      href: `/organisations/${o.id}`,
      companyNumber: o.companyNumber || undefined,
    };
  }
  for (const p of linkedPeople) {
    linkedRecordTitles[p.id] = {
      id: p.id,
      entityType: p.isEmployee ? 'employee' : 'person',
      label: personDisplayName(p),
      href: `/people/${p.id}`,
      primaryEmail: primaryEmail(p) || undefined,
    };
  }
  for (const m of linkedMatters) {
    linkedRecordTitles[m.id] = {
      id: m.id,
      entityType: 'matter',
      label: `${m.matterNumber} — ${m.title}`,
      href: `/matters/${m.id}`,
      matterNumber: m.matterNumber,
      title: m.title,
      openedAt: m.openedAt,
    };
  }

  let unlinkedOrganisationsPage: PmsLinksAdminPageData['unlinkedOrganisationsPage'] =
    { items: [], totalCount: 0 };
  let unlinkedPeoplePage: PmsLinksAdminPageData['unlinkedPeoplePage'] = {
    items: [],
    totalCount: 0,
  };
  let unlinkedEmployeesPage: PmsLinksAdminPageData['unlinkedEmployeesPage'] = {
    items: [],
    totalCount: 0,
  };
  let unlinkedMattersPage: PmsLinksAdminPageData['unlinkedMattersPage'] = {
    items: [],
    totalCount: 0,
  };

  if (subTab === 'organisations') {
    const res = await partyRepo.listOrganisationsPageWithCount<Organisation>(
      viewerCtx,
      {
        includeMerged: false,
        excludeIds: linkedOrgIds,
        query,
        limit: pageSize,
        offset,
      },
    );
    unlinkedOrganisationsPage = {
      items: res.items.map((o) => ({
        id: o.id,
        legalName: o.legalName,
        companyNumber: o.companyNumber ?? '',
        generalEmail: o.generalEmail ?? '',
      })),
      totalCount: res.totalCount,
    };
  } else if (subTab === 'people') {
    const res = await partyRepo.listPeoplePageWithCount<Person>(viewerCtx, {
      includeMerged: false,
      nonEmployeesOnly: true,
      excludeIds: linkedPersonIds,
      query,
      limit: pageSize,
      offset,
    });
    unlinkedPeoplePage = {
      items: res.items.map((p) => ({
        id: p.id,
        displayName: personDisplayName(p),
        primaryEmail: primaryEmail(p) || '',
      })),
      totalCount: res.totalCount,
    };
  } else if (subTab === 'employees') {
    const res = await partyRepo.listPeoplePageWithCount<Person>(viewerCtx, {
      includeMerged: false,
      employeesOnly: true,
      excludeIds: linkedEmployeeIds,
      query,
      limit: pageSize,
      offset,
    });
    unlinkedEmployeesPage = {
      items: res.items.map((p) => ({
        id: p.id,
        displayName: personDisplayName(p),
        jobTitle: p.jobTitle ?? '',
        primaryEmail: primaryEmail(p) || '',
      })),
      totalCount: res.totalCount,
    };
  } else {
    const res = await matterRepo.listVisibleMattersPageWithCount<Matter>(viewerCtx, {
      viewerId: actorId,
      hasRestrictedMatterAccess,
      includeMerged: false,
      excludeIds: linkedMatterIds,
      query,
      limit: pageSize,
      offset,
    });
    unlinkedMattersPage = {
      items: res.items.map((m) => ({
        id: m.id,
        matterNumber: m.matterNumber,
        title: m.title,
        openedAt: m.openedAt,
      })),
      totalCount: res.totalCount,
    };
  }

  return {
    pmsAdmin: filteredPmsAdmin,
    subTab,
    query,
    page,
    pageSize,
    linkedRecordTitles,
    hiddenRestrictedMatterLinksCount,
    unlinkedOrganisationsPage,
    unlinkedPeoplePage,
    unlinkedEmployeesPage,
    unlinkedMattersPage,
  };
}

/**
 * Guarded service loader for `/admin/pms-links` (`R700`): enforces
 * `finance:manage_links` and fetches server-paged, searched unlinked records.
 */
export async function loadPmsLinksAdminDataRecord(
  input: {
    readonly subTab?: PmsLinksSubTab;
    readonly query?: string;
    readonly page?: number;
    readonly pageSize?: number;
  },
  byId?: string,
  options?: { tenantCtx?: TenantContext | null },
): Promise<PmsLinksAdminPageData | ActionDenied> {
  const auth = await verifyFinanceActorAndPermission(
    options?.tenantCtx ?? byId ?? null,
    'finance:manage_links',
  );
  if (!auth.ok) return auth;

  const snap = await getPmsAdminSnapshot(auth.ctx);
  if (isActionDenied(snap)) return snap;

  return buildPmsLinksAdminDataFromSnapshot(
    auth.ctx,
    auth.actor.id,
    auth.permSet.permissions.has('matter:restricted:access'),
    snap,
    input,
  );
}
