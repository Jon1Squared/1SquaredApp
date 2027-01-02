import 'server-only';

/**
 * Extracted Matter Estimate Revision Service (`src/server/estimateRevisionServices.ts`, `S2-07`, ADR 0047).
 *
 * Obeys the one-way dependency rule (`serviceModuleBoundaries.test.ts`):
 * NEVER imports `./services`.
 *
 * Enforces:
 * - `R1219`: effective fee basis resolved via shared `resolveEffectiveWorkBasis` (never display labels).
 * - `R1220`: product-owner-approved client-agreement rules (`doesRevisionRequireClientAgreement`).
 * - `R1221`: version-level partner sign-off with `expectedRevisionId`, one-time active approval,
 *   fail-closed `beforeMatterCostsCalculate` hook check, and zero-amount/zero-reason `approval_requested`
 *   notification to the responsible partner (no self-notification).
 * - `R1222`: single effective fee-terms resolver (`resolveEffectiveMatterFeeTerms`), rolling-deploy
 *   drift reconciliation (`reconciled_from_matter`), submitted-value comparison (ignoring snapshot defaults),
 *   and typed `ESTIMATE_REASON_REQUIRED`.
 * - `R1227`: strict lock order (`public.matters FOR UPDATE` first, then `matter_estimate_revisions`),
 *   extension hook outside DB transaction, zero nested DB connections.
 * - `R1229` / `R1207`: uniform `NOT_FOUND` on hidden/missing matters and slim return DTOs.
 */

import {
  doesRevisionRequireClientAgreement,
  isEngagementLetterSent,
  isNonDraftMatterNumber,
  mapEffectiveWorkBasisToBillingBasisId,
  minorUnitsToPounds,
  normalizeStoredWorkBasis,
  percentToBasisPoints,
  resolveAuthoritativeBudgetExVatPence,
  resolveEffectiveWorkBasis,
  resolveTenantLocalDateAndHour,
  validateFeeArrangementTerms,
  type EstimateRevisionApprovalStatus,
  type EstimateRevisionClientAcceptanceStatus,
  type EstimateRevisionSourceKind,
  type EstimateRevisionStatus,
  type FeeArrangementBasis,
  type FeeCapErrorCode,
  type MatterEstimateRevisionRecord,
  type MatterEstimateWorkBasis,
  type MinorUnits,
  type RbacConfiguration,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
  type WorkTypesConfiguration,
} from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import {
  mapMatterWorkBasisToArrangementBasis,
  resolveEffectiveMatterCostsConfig,
} from '@/domain/matterCosts';
import type { PartnerCostSignOffRecord } from '@/domain/matterFieldValues';
import { personDisplayName } from '@/domain/names';
import type {
  ChoiceValue,
  Matter,
  MatterCostsConfig,
  MatterCostsSnapshot,
  MatterCostWorkBasis,
  Person,
  Team,
} from '@/domain/types';
import {
  resolveEffectiveWorkTypesConfig,
  resolveWorkTypeFeeArrangementSettings,
} from '@/domain/workTypeConfig';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getCatalogueRepository,
  getEstimateRevisionRepository,
  getHrAndRbacRepository,
  getInformationBarrierRepository,
  getMatterRepository,
  getPlatformExtensionHost,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import { hydrateViewerBarrierContext } from './informationBarrierServices';
import {
  drainNotificationOutboxesBestEffort,
  pushNotification,
} from './notificationDeliveryServices';
import {
  canPersonAccessMatter,
  getDefaultTenantRbacConfig,
  mergeRbacConfigOverlay,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import { loadStaffPeople, resolveDefaultServiceTenantContext } from './serviceSupport';

function tryResolveEstimateTenantContext(
  explicitCtx: TenantContext | null | undefined,
  byId?: string,
): TenantContext | null {
  if (explicitCtx) return explicitCtx;
  if (!byId?.trim()) return null;
  try {
    return resolveDefaultServiceTenantContext(null, byId);
  } catch {
    return null;
  }
}

export const ESTIMATE_REASON_REQUIRED_CODE = 'ESTIMATE_REASON_REQUIRED' as const;
export const ESTIMATE_REASON_MIN_CHARS = 5;
export const ESTIMATE_REASON_MAX_CHARS = 1000;
export const ESTIMATE_REVISION_CONFLICT_CODE = 'ESTIMATE_REVISION_CONFLICT' as const;

export class EstimateRevisionValidationRollbackError extends Error {
  public readonly code: typeof ESTIMATE_REASON_REQUIRED_CODE | 'VALIDATION_ERROR';
  constructor(
    code: typeof ESTIMATE_REASON_REQUIRED_CODE | 'VALIDATION_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'EstimateRevisionValidationRollbackError';
    this.code = code;
  }
}
export const ESTIMATE_DRIFT_NOTICE =
  "These fee figures were changed outside the estimate history and aren't in the history yet." as const;

export const ESTIMATE_REASON_CATEGORIES = [
  'scope_change',
  'complexity',
  'court_or_tribunal',
  'counterparty_conduct',
  'client_instruction',
  'correction',
  'other',
] as const;

export type EstimateReasonCategory = (typeof ESTIMATE_REASON_CATEGORIES)[number];

export interface EstimateRevisionDto {
  readonly id: string;
  readonly versionNumber: number;
  readonly status: EstimateRevisionStatus;
  readonly sourceKind: EstimateRevisionSourceKind;
  readonly workBasis: MatterEstimateWorkBasis | null;
  readonly effectiveWorkBasis: MatterEstimateWorkBasis;
  readonly feeEstimateExVatPence: string | null;
  readonly agreedCapExVatPence: string | null;
  readonly authoritativeBudgetExVatPence: string | null;
  readonly disbursementsExVatPence: string | null;
  readonly vatRateBps: number | null;
  readonly feeVatPence: string | null;
  readonly disbursementsVatPence: string | null;
  readonly totalIncVatPence: string | null;
  readonly reason: string | null;
  readonly reasonCategory: string | null;
  readonly migrationNote: string | null;
  readonly recordedById: string | null;
  readonly recordedByName: string | null;
  readonly recordedAt: string;
  readonly approvalStatus: EstimateRevisionApprovalStatus;
  readonly approvedById: string | null;
  readonly approvedByName: string | null;
  readonly approvedAt: string | null;
  readonly approvalNote: string | null;
  readonly supersededByRevisionId: string | null;
  readonly clientAcceptanceStatus: EstimateRevisionClientAcceptanceStatus;
  readonly clientCommunicatedAt: string | null;
  readonly clientRespondedAt: string | null;
  readonly clientResponseNote: string | null;
}

export interface MatterEstimateHistoryView {
  readonly matterId: string;
  readonly activeRevision: EstimateRevisionDto | null;
  readonly pendingApprovalRevision: EstimateRevisionDto | null;
  readonly pendingClientAgreementRevision: EstimateRevisionDto | null;
  readonly revisions: readonly EstimateRevisionDto[];
  readonly driftedFromHistory: boolean;
  readonly driftNotice: string | null;
  readonly canRevise: boolean;
  readonly canSignOff: boolean;
  readonly canRecordClientResponse: boolean;
}

export interface SlimEstimateActionSuccess {
  readonly ok: true;
  readonly revisionId: string;
  readonly status: EstimateRevisionStatus;
  readonly versionNumber: number;
  readonly rowVersion: number;
  readonly pendingApproval: boolean;
  readonly pendingClientAgreement: boolean;
  readonly awaitingClientConfirmation: boolean;
}

export interface EstimateActionFailure {
  readonly ok: false;
  readonly code:
    | 'NOT_FOUND'
    | 'VALIDATION_ERROR'
    | 'CONFLICT'
    | 'MATTER_CONCURRENCY_CONFLICT'
    | typeof ESTIMATE_REASON_REQUIRED_CODE
    | typeof ESTIMATE_REVISION_CONFLICT_CODE
    | FeeCapErrorCode;
  readonly error: string;
}

export type EstimateActionResult =
  | SlimEstimateActionSuccess
  | EstimateActionFailure
  | ActionDenied;

export interface EffectiveMatterFeeTerms {
  readonly feeEstimateExVatPence: bigint | null;
  readonly agreedCapExVatPence: bigint | null;
  readonly disbursementsExVatPence: bigint | null;
  readonly vatRateBps: number | null;
  readonly workBasis: MatterEstimateWorkBasis | null;
  readonly effectiveWorkBasis: MatterEstimateWorkBasis;
  readonly authoritativeBudgetExVatPence: bigint | null;
  readonly feeEstimateGbp: number | null;
  readonly agreedFeeCapGbp: number | null;
  readonly driftedFromHistory: boolean;
  readonly driftNotice: string | null;
  readonly source: 'active_revision' | 'matter_json';
}

function parseGbpToBigIntPence(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text);
  if (!match) return null;
  const whole = BigInt(match[1]!);
  const frac = match[2] ?? '';
  const fracPadded = (frac + '00').slice(0, 2);
  const thirdDigit = frac.length >= 3 ? Number(frac[2]) : 0;
  let scaled = whole * BigInt(100) + BigInt(fracPadded);
  if (thirdDigit >= 5) scaled += BigInt(1);
  return scaled;
}

function parsePercentToBps(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  return Number(percentToBasisPoints(num));
}

function bigIntPenceToGbp(pence: bigint | null): number | null {
  if (pence === null) return null;
  return minorUnitsToPounds(Number(pence) as MinorUnits);
}

function vatHalfAway(amountPence: bigint, rateBps: number): bigint {
  return (amountPence * BigInt(rateBps) + BigInt(5000)) / BigInt(10000);
}

function extractMatterJsonFeeTerms(matter: Matter): {
  readonly feeEstimateExVatPence: bigint | null;
  readonly agreedCapExVatPence: bigint | null;
  readonly disbursementsExVatPence: bigint | null;
  readonly vatRateBps: number | null;
  readonly workBasis: MatterEstimateWorkBasis | null;
} {
  const mcRaw = matter.fieldValues?.['matterCosts'];
  const mc =
    mcRaw && typeof mcRaw === 'object' && !Array.isArray(mcRaw)
      ? (mcRaw as Record<string, unknown>)
      : null;
  const feeEstimateExVatPence =
    parseGbpToBigIntPence(mc?.totalEstimateGbp) ??
    parseGbpToBigIntPence(matter.feeEstimateGbp);
  const agreedCapExVatPence =
    parseGbpToBigIntPence(mc?.agreedCapGbp) ??
    parseGbpToBigIntPence(matter.agreedFeeCapGbp);
  const disbursementsExVatPence = parseGbpToBigIntPence(mc?.disbursementsTotalGbp);
  const vatRateBps = parsePercentToBps(mc?.vatRatePercent);
  const workBasis = normalizeStoredWorkBasis(
    typeof mc?.workBasis === 'string' ? mc.workBasis : null,
  );
  return {
    feeEstimateExVatPence,
    agreedCapExVatPence,
    disbursementsExVatPence,
    vatRateBps,
    workBasis,
  };
}

/**
 * Single effective fee-terms resolver used across screens, documents, and checks (`R1222`, `R1219`).
 * Never reads `matters.fee_estimate_pence` or `matters.agreed_fee_cap_pence` directly because
 * an older build running during rollback or rolling deploy does not update those columns.
 */
export function resolveEffectiveMatterFeeTerms(
  matter: Matter,
  activeRevision: MatterEstimateRevisionRecord | null | undefined,
): EffectiveMatterFeeTerms {
  const jsonTerms = extractMatterJsonFeeTerms(matter);
  if (!activeRevision) {
    const budget = resolveAuthoritativeBudgetExVatPence({
      storedWorkBasis: jsonTerms.workBasis,
      billingBasisId: matter.billingBasisId,
      feeEstimateExVatPence: jsonTerms.feeEstimateExVatPence,
      agreedCapExVatPence: jsonTerms.agreedCapExVatPence,
    });
    return {
      ...jsonTerms,
      effectiveWorkBasis: budget.effectiveWorkBasis,
      authoritativeBudgetExVatPence: budget.budgetExVatPence,
      feeEstimateGbp: bigIntPenceToGbp(jsonTerms.feeEstimateExVatPence),
      agreedFeeCapGbp: bigIntPenceToGbp(jsonTerms.agreedCapExVatPence),
      driftedFromHistory: false,
      driftNotice: null,
      source: 'matter_json',
    };
  }

  const drifted =
    jsonTerms.feeEstimateExVatPence !== activeRevision.feeEstimateExVatPence ||
    jsonTerms.agreedCapExVatPence !== activeRevision.agreedCapExVatPence;

  if (drifted) {
    const budget = resolveAuthoritativeBudgetExVatPence({
      storedWorkBasis: jsonTerms.workBasis ?? activeRevision.workBasis,
      billingBasisId: matter.billingBasisId,
      feeEstimateExVatPence: jsonTerms.feeEstimateExVatPence,
      agreedCapExVatPence: jsonTerms.agreedCapExVatPence,
    });
    return {
      feeEstimateExVatPence: jsonTerms.feeEstimateExVatPence,
      agreedCapExVatPence: jsonTerms.agreedCapExVatPence,
      disbursementsExVatPence: jsonTerms.disbursementsExVatPence,
      vatRateBps: jsonTerms.vatRateBps,
      workBasis: jsonTerms.workBasis ?? activeRevision.workBasis,
      effectiveWorkBasis: budget.effectiveWorkBasis,
      authoritativeBudgetExVatPence: budget.budgetExVatPence,
      feeEstimateGbp: bigIntPenceToGbp(jsonTerms.feeEstimateExVatPence),
      agreedFeeCapGbp: bigIntPenceToGbp(jsonTerms.agreedCapExVatPence),
      driftedFromHistory: true,
      driftNotice: ESTIMATE_DRIFT_NOTICE,
      source: 'matter_json',
    };
  }

  const budget = resolveAuthoritativeBudgetExVatPence({
    storedWorkBasis: activeRevision.workBasis,
    billingBasisId: matter.billingBasisId,
    feeEstimateExVatPence: activeRevision.feeEstimateExVatPence,
    agreedCapExVatPence: activeRevision.agreedCapExVatPence,
  });
  return {
    feeEstimateExVatPence: activeRevision.feeEstimateExVatPence,
    agreedCapExVatPence: activeRevision.agreedCapExVatPence,
    disbursementsExVatPence: activeRevision.disbursementsExVatPence,
    vatRateBps: activeRevision.vatRateBps,
    workBasis: activeRevision.workBasis,
    effectiveWorkBasis: budget.effectiveWorkBasis,
    authoritativeBudgetExVatPence: budget.budgetExVatPence,
    feeEstimateGbp: bigIntPenceToGbp(activeRevision.feeEstimateExVatPence),
    agreedFeeCapGbp: bigIntPenceToGbp(activeRevision.agreedCapExVatPence),
    driftedFromHistory: false,
    driftNotice: null,
    source: 'active_revision',
  };
}

function computeTotalsForRevision(input: {
  readonly feeEstimateExVatPence: bigint | null;
  readonly disbursementsExVatPence: bigint | null;
  readonly vatRateBps: number | null;
  readonly disbursementsSnapshot?: readonly Record<string, unknown>[];
}): {
  readonly feeVatPence: bigint | null;
  readonly disbursementsVatPence: bigint | null;
  readonly totalIncVatPence: bigint | null;
} {
  if (input.feeEstimateExVatPence === null || input.vatRateBps === null) {
    return {
      feeVatPence: null,
      disbursementsVatPence: null,
      totalIncVatPence: null,
    };
  }
  const feeVatPence = vatHalfAway(input.feeEstimateExVatPence, input.vatRateBps);
  const disbItems = input.disbursementsSnapshot ?? [];
  let disbursementsVatPence: bigint | null = null;
  if (disbItems.length > 0) {
    let totalDisbVat = BigInt(0);
    let known = true;
    for (const item of disbItems) {
      const amt = parseGbpToBigIntPence(item.amountGbp);
      if (amt === null) {
        known = false;
        break;
      }
      if (item.vatApplicable === false) continue;
      const overrideBps =
        item.vatRateOverridePercent !== null &&
        item.vatRateOverridePercent !== undefined &&
        String(item.vatRateOverridePercent).trim() !== ''
          ? parsePercentToBps(item.vatRateOverridePercent)
          : input.vatRateBps;
      if (overrideBps === null) {
        known = false;
        break;
      }
      totalDisbVat += vatHalfAway(amt, overrideBps);
    }
    disbursementsVatPence = known ? totalDisbVat : null;
  } else if (input.disbursementsExVatPence !== null) {
    disbursementsVatPence = vatHalfAway(
      input.disbursementsExVatPence,
      input.vatRateBps,
    );
  }
  let totalIncVatPence: bigint | null = null;
  if (input.disbursementsExVatPence === null) {
    totalIncVatPence = input.feeEstimateExVatPence + feeVatPence;
  } else if (disbursementsVatPence !== null) {
    totalIncVatPence =
      input.feeEstimateExVatPence +
      feeVatPence +
      input.disbursementsExVatPence +
      disbursementsVatPence;
  }
  return { feeVatPence, disbursementsVatPence, totalIncVatPence };
}

function toDto(
  rev: MatterEstimateRevisionRecord,
  billingBasisId: string | null | undefined,
  personNames: ReadonlyMap<string, string>,
): EstimateRevisionDto {
  const resolved = resolveAuthoritativeBudgetExVatPence({
    storedWorkBasis: rev.workBasis,
    billingBasisId,
    feeEstimateExVatPence: rev.feeEstimateExVatPence,
    agreedCapExVatPence: rev.agreedCapExVatPence,
  });
  return {
    id: rev.id,
    versionNumber: rev.versionNumber,
    status: rev.status,
    sourceKind: rev.sourceKind,
    workBasis: rev.workBasis,
    effectiveWorkBasis: resolved.effectiveWorkBasis,
    feeEstimateExVatPence:
      rev.feeEstimateExVatPence !== null
        ? rev.feeEstimateExVatPence.toString()
        : null,
    agreedCapExVatPence:
      rev.agreedCapExVatPence !== null ? rev.agreedCapExVatPence.toString() : null,
    authoritativeBudgetExVatPence:
      resolved.budgetExVatPence !== null
        ? resolved.budgetExVatPence.toString()
        : null,
    disbursementsExVatPence:
      rev.disbursementsExVatPence !== null
        ? rev.disbursementsExVatPence.toString()
        : null,
    vatRateBps: rev.vatRateBps,
    feeVatPence: rev.feeVatPence !== null ? rev.feeVatPence.toString() : null,
    disbursementsVatPence:
      rev.disbursementsVatPence !== null
        ? rev.disbursementsVatPence.toString()
        : null,
    totalIncVatPence:
      rev.totalIncVatPence !== null ? rev.totalIncVatPence.toString() : null,
    reason: rev.reason,
    reasonCategory: rev.reasonCategory,
    migrationNote: rev.migrationNote,
    recordedById: rev.recordedById,
    recordedByName: rev.recordedById
      ? (personNames.get(rev.recordedById) ?? rev.recordedById)
      : null,
    recordedAt: rev.recordedAt,
    approvalStatus: rev.approvalStatus,
    approvedById: rev.approvedById,
    approvedByName: rev.approvedById
      ? (personNames.get(rev.approvedById) ?? rev.approvedById)
      : null,
    approvedAt: rev.approvedAt,
    approvalNote: rev.approvalNote,
    supersededByRevisionId: rev.supersededByRevisionId,
    clientAcceptanceStatus: rev.clientAcceptanceStatus,
    clientCommunicatedAt: rev.clientCommunicatedAt,
    clientRespondedAt: rev.clientRespondedAt,
    clientResponseNote: rev.clientResponseNote,
  };
}

function isMatterOpenedForEstimateRules(matter: Matter): boolean {
  if (!isNonDraftMatterNumber(matter.matterNumber)) return false;
  const sid = (matter.matterStatusId ?? '').trim();
  return (
    sid !== '' &&
    sid !== 'matter_status.prospective' &&
    sid !== 'matter_status.prospective_enquiry' &&
    sid !== 'matter_status.cmi_incomplete'
  );
}

function sumDisbursementSnapshotPence(
  snapshot: readonly Record<string, unknown>[],
): bigint | null {
  if (snapshot.length === 0) return BigInt(0);
  let total = BigInt(0);
  for (const item of snapshot) {
    const amt = parseGbpToBigIntPence(item.amountGbp);
    if (amt === null) return null;
    total += amt;
  }
  return total;
}

function resolveNextDisbursementsSnapshot(input: {
  readonly submittedTotalProvided: boolean;
  readonly nextDisbPence: bigint | null;
  readonly submittedSnapshot?: readonly Record<string, unknown>[];
  readonly baselineSnapshot: readonly Record<string, unknown>[];
}): readonly Record<string, unknown>[] {
  if (input.submittedSnapshot !== undefined) {
    return input.submittedSnapshot;
  }
  if (!input.submittedTotalProvided) {
    return input.baselineSnapshot;
  }
  if (input.baselineSnapshot.length === 0) {
    return [];
  }
  const prevSum = sumDisbursementSnapshotPence(input.baselineSnapshot);
  if (
    prevSum !== null &&
    (input.nextDisbPence ?? BigInt(0)) === prevSum
  ) {
    return input.baselineSnapshot;
  }
  return [];
}

/**
 * Single shared mapper that copies EVERY fee field from a revision onto a `Matter` snapshot,
 * including empty/null values so stale fields (e.g. removed disbursements, cleared cap, old VAT)
 * never linger across save, revise, approve, sign-off, or client agreement (`R1232`, `R1230c`).
 */
export function applyRevisionToMatterSnapshot(
  matter: Matter,
  revision: MatterEstimateRevisionRecord,
  options?: { readonly syncBillingBasisId?: boolean },
): {
  readonly matter: Matter;
  readonly nextBillingBasisId: string;
  readonly curFields: Record<string, unknown>;
} {
  const estGbp = bigIntPenceToGbp(revision.feeEstimateExVatPence);
  const capGbp = bigIntPenceToGbp(revision.agreedCapExVatPence);
  const disbGbp = bigIntPenceToGbp(revision.disbursementsExVatPence);
  const vatPct = revision.vatRateBps !== null ? revision.vatRateBps / 100 : null;
  const feeVatGbp = bigIntPenceToGbp(revision.feeVatPence);
  const disbVatGbp = bigIntPenceToGbp(revision.disbursementsVatPence);
  const disbIncVatGbp =
    revision.disbursementsExVatPence !== null && revision.disbursementsVatPence !== null
      ? bigIntPenceToGbp(revision.disbursementsExVatPence + revision.disbursementsVatPence)
      : null;
  const totalExVatPence =
    revision.feeEstimateExVatPence !== null
      ? revision.feeEstimateExVatPence + (revision.disbursementsExVatPence ?? BigInt(0))
      : null;
  const totalExVatGbp = bigIntPenceToGbp(totalExVatPence);
  const totalIncVatGbp = bigIntPenceToGbp(revision.totalIncVatPence);

  const existingEffBasis = resolveEffectiveWorkBasis({
    storedWorkBasis: null,
    billingBasisId: matter.billingBasisId,
    agreedCapExVatPence: parseGbpToBigIntPence(matter.agreedFeeCapGbp),
  });
  const revEffBasis = revision.workBasis
    ? resolveEffectiveWorkBasis({
        storedWorkBasis: revision.workBasis,
        billingBasisId: matter.billingBasisId,
        agreedCapExVatPence: revision.agreedCapExVatPence,
      })
    : existingEffBasis;
  const nextBillingBasisId =
    options?.syncBillingBasisId !== false &&
    revision.workBasis &&
    revEffBasis !== existingEffBasis
      ? mapEffectiveWorkBasisToBillingBasisId(revEffBasis)
      : matter.billingBasisId;

  const curFields = { ...(matter.fieldValues ?? {}) };
  const curMcRaw = curFields['matterCosts'];
  const curMc =
    curMcRaw && typeof curMcRaw === 'object' && !Array.isArray(curMcRaw)
      ? ({ ...(curMcRaw as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  curMc.totalEstimateGbp = estGbp;
  curMc.agreedCapGbp = capGbp;
  if (revision.workBasis) {
    curMc.workBasis = revision.workBasis;
  } else {
    delete curMc.workBasis;
  }
  curMc.disbursements = revision.disbursementsSnapshot;
  if (disbGbp !== null) {
    curMc.disbursementsTotalGbp = disbGbp;
  } else {
    delete curMc.disbursementsTotalGbp;
  }
  if (vatPct !== null) {
    curMc.vatRatePercent = vatPct;
  } else {
    delete curMc.vatRatePercent;
  }
  if (feeVatGbp !== null) {
    curMc.estimatedFeeVatGbp = feeVatGbp;
  } else {
    delete curMc.estimatedFeeVatGbp;
  }
  if (disbVatGbp !== null) {
    curMc.disbursementsVatGbp = disbVatGbp;
  } else {
    delete curMc.disbursementsVatGbp;
  }
  if (disbIncVatGbp !== null) {
    curMc.disbursementsTotalIncVatGbp = disbIncVatGbp;
  } else {
    delete curMc.disbursementsTotalIncVatGbp;
  }
  if (totalExVatGbp !== null) {
    curMc.totalExVatGbp = totalExVatGbp;
  } else {
    delete curMc.totalExVatGbp;
  }
  if (totalIncVatGbp !== null) {
    curMc.totalIncVatGbp = totalIncVatGbp;
  } else {
    delete curMc.totalIncVatGbp;
  }
  curFields['matterCosts'] = curMc;

  return {
    matter: {
      ...matter,
      feeEstimateGbp: estGbp,
      agreedFeeCapGbp: capGbp,
      billingBasisId: nextBillingBasisId,
      fieldValues: curFields,
    },
    nextBillingBasisId,
    curFields,
  };
}

/**
 * Syncs `public.matters` pence columns, `costs_json`, `opening_record_json`, and `fields_json`
 * from a revision that is becoming (or staying) active, optionally carrying approval metadata.
 */
async function syncMatterActiveRevisionMirrorInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  input: {
    readonly matter: Matter;
    readonly revision: MatterEstimateRevisionRecord;
    readonly signOffRecord?: PartnerCostSignOffRecord | null;
    readonly bumpRowVersion?: boolean;
    readonly syncBillingBasisId?: boolean;
  },
): Promise<number> {
  const estGbp = bigIntPenceToGbp(input.revision.feeEstimateExVatPence);
  const capGbp = bigIntPenceToGbp(input.revision.agreedCapExVatPence);
  const applied = applyRevisionToMatterSnapshot(input.matter, input.revision, {
    syncBillingBasisId: input.syncBillingBasisId,
  });
  const curFields = applied.curFields;
  const nextBillingBasisId = applied.nextBillingBasisId;

  if (input.signOffRecord !== undefined) {
    if (input.signOffRecord) {
      curFields['partnerCostSignOffCompleted'] = true;
      curFields['partnerCostSignOff'] = input.signOffRecord;
    } else {
      curFields['partnerCostSignOffCompleted'] = false;
      delete curFields['partnerCostSignOff'];
    }
  }

  const bump = input.bumpRowVersion ? 'row_version = row_version + 1,' : '';
  const updRes = await tx.query<{ row_version: number | string }>(
    `UPDATE public.matters
        SET ${bump}
            fee_estimate_pence = $3::bigint,
            agreed_fee_cap_pence = $4::bigint,
            costs_json = COALESCE(costs_json, '{}'::jsonb) || jsonb_build_object(
              'feeEstimateGbp', to_jsonb($5::double precision),
              'agreedFeeCapGbp', to_jsonb($6::double precision),
              'billingBasisId', to_jsonb($8::text)
            ),
            opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object(
              'feeEstimateGbp', to_jsonb($5::double precision),
              'agreedFeeCapGbp', to_jsonb($6::double precision),
              'billingBasisId', to_jsonb($8::text)
            ),
            fields_json = $7::jsonb,
            updated_at = NOW()
      WHERE tenant_id = $1 AND id = $2
      RETURNING row_version`,
    [
      ctx.tenantId,
      input.matter.id,
      input.revision.feeEstimateExVatPence !== null
        ? input.revision.feeEstimateExVatPence.toString()
        : null,
      input.revision.agreedCapExVatPence !== null
        ? input.revision.agreedCapExVatPence.toString()
        : null,
      estGbp,
      capGbp,
      JSON.stringify(curFields),
      nextBillingBasisId,
    ],
  );
  return Number(updRes.rows[0]?.row_version ?? input.matter.rowVersion ?? 1);
}

/**
 * Checks whether the `beforeMatterCostsCalculate` extension hook requires Partner sign-off.
 * Fails closed (`true`) if the hook throws or returns an unexpected failure (`R1221`).
 */
export async function evaluateHookRequiresPartnerSignOff(input: {
  readonly ctx: TenantContext;
  readonly tenantConfig: TenantConfiguration;
  readonly matterId: string;
  readonly workBasis: string;
  readonly estimatedFeeGbp: number;
  readonly disbursementsTotalGbp: number;
  readonly partnerSignOffCompleted: boolean;
}): Promise<{
  readonly requiresPartnerSignOff: boolean;
  readonly hookFailed: boolean;
  readonly governance: {
    readonly allowProceed: boolean;
    readonly requiresPartnerSignOff: boolean;
    readonly governanceWarnings: readonly string[];
    readonly appliedTransformations?: readonly string[];
  };
}> {
  if (!input.tenantConfig.featureFlags?.enableMatterCostsGovernance) {
    return {
      requiresPartnerSignOff: false,
      hookFailed: false,
      governance: {
        allowProceed: true,
        requiresPartnerSignOff: false,
        governanceWarnings: [],
        appliedTransformations: [],
      },
    };
  }
  try {
    const host = getPlatformExtensionHost();
    const validWorkBasis: MatterCostWorkBasis =
      input.workBasis === 'hourly_rates' ||
      input.workBasis === 'fixed_fee' ||
      input.workBasis === 'capped' ||
      input.workBasis === 'conditional_fee_agreement' ||
      input.workBasis === 'damages_based_agreement'
        ? input.workBasis
        : 'hourly_rates';
    const result = await host.executeMatterCostsHook(
      'beforeMatterCostsCalculate',
      input.ctx,
      input.tenantConfig,
      {
        matterId: input.matterId,
        workBasis: validWorkBasis,
        estimatedFeeGbp: input.estimatedFeeGbp,
        disbursementsTotalGbp: input.disbursementsTotalGbp,
        partnerSignOffCompleted: input.partnerSignOffCompleted,
      },
    );
    return {
      requiresPartnerSignOff: Boolean(result.requiresPartnerSignOff),
      hookFailed: false,
      governance: result,
    };
  } catch {
    return {
      requiresPartnerSignOff: true,
      hookFailed: true,
      governance: {
        allowProceed: true,
        requiresPartnerSignOff: true,
        governanceWarnings: [
          'Matter costs governance check was unavailable; partner sign-off is required before changes take effect.',
        ],
        appliedTransformations: [],
      },
    };
  }
}

async function resolveActorContext(
  ctx: TenantContext,
  byId: string,
  tenantConfig: TenantConfiguration,
): Promise<{
  readonly actor: Person | null;
  readonly allPeople: Person[];
  readonly teams: Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly permissions: ReadonlySet<string>;
  readonly hasRestrictedMatterAccess: boolean;
  readonly canViewFeeTerms: boolean;
  readonly canViewFinanceMatter: boolean;
  readonly canSignOffCosts: boolean;
  readonly canEditMatter: boolean;
}> {
  const hrRepo = getHrAndRbacRepository();
  const [allPeople, teams, savedRbac] = await Promise.all([
    loadStaffPeople(ctx),
    hrRepo.listAllTeams<Team>(ctx),
    hrRepo.getRbacConfigOverride<Partial<RbacConfiguration>>(ctx),
  ]);
  const rbacConfig = savedRbac
    ? mergeRbacConfigOverlay(
        getDefaultTenantRbacConfig(tenantConfig.tenantId),
        savedRbac,
      )
    : getDefaultTenantRbacConfig(tenantConfig.tenantId);
  const actor = allPeople.find((p) => p.id === byId) ?? null;
  const permSet = actor
    ? resolvePersonPermissionSet(actor, {
        allPeople,
        teams,
        tokenRoles: ctx.actorRoles,
        tokenRolesActorId: actor.id,
        config: { rbac: rbacConfig },
        context: ctx,
        mfaVerified: ctx.mfaVerified,
      })
    : { permissions: new Set<string>() };
  const perms = permSet.permissions;
  const canViewFinanceMatter = perms.has('finance:view_matter');
  const canEditMatter = perms.has('matter:edit');
  const canViewFeeTerms =
    perms.has('matter:create') || canEditMatter || canViewFinanceMatter;
  return {
    actor,
    allPeople,
    teams,
    rbacConfig,
    permissions: perms,
    hasRestrictedMatterAccess: perms.has('matter:restricted:access'),
    canViewFeeTerms,
    canViewFinanceMatter,
    canSignOffCosts: perms.has('matter:costs:sign_off'),
    canEditMatter,
  };
}

async function assertMatterAccessibleInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  matter: Matter | null,
  actorCtx: Awaited<ReturnType<typeof resolveActorContext>>,
): Promise<boolean> {
  if (!matter || !actorCtx.actor) return false;
  const barrierCtx =
    await getInformationBarrierRepository().listBarrierContextForTargetsInTx(
      tx,
      ctx,
      actorCtx.actor.id,
      { matterIds: [matter.id] },
    );
  return canPersonAccessMatter(
    matter,
    actorCtx.actor.id,
    actorCtx.actor,
    {
      allPeople: actorCtx.allPeople,
      teams: actorCtx.teams,
      tokenRoles: ctx.actorRoles,
      tokenRolesActorId: actorCtx.actor.id,
      config: { rbac: actorCtx.rbacConfig },
      context: ctx,
      mfaVerified: ctx.mfaVerified,
    },
    barrierCtx,
  );
}

async function assertMatterAccessible(
  ctx: TenantContext,
  matter: Matter | null,
  actorCtx: Awaited<ReturnType<typeof resolveActorContext>>,
): Promise<boolean> {
  if (!matter || !actorCtx.actor) return false;
  const barrierCtx = await hydrateViewerBarrierContext(
    ctx,
    actorCtx.actor.id,
    [matter.id],
  );
  return canPersonAccessMatter(
    matter,
    actorCtx.actor.id,
    actorCtx.actor,
    {
      allPeople: actorCtx.allPeople,
      teams: actorCtx.teams,
      tokenRoles: ctx.actorRoles,
      tokenRolesActorId: actorCtx.actor.id,
      config: { rbac: actorCtx.rbacConfig },
      context: ctx,
      mfaVerified: ctx.mfaVerified,
    },
    barrierCtx,
  );
}

export async function notifyResponsiblePartnerIfNeeded(input: {
  readonly ctx: TenantContext;
  readonly tenantConfig: TenantConfiguration;
  readonly matter: Matter;
  readonly revisionId: string;
  readonly actorId: string;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly nowIso: string;
}): Promise<boolean> {
  const recipientId = input.matter.responsiblePartnerId?.trim();
  if (!recipientId || recipientId === input.actorId) return false;
  const recipient = input.allPeople.find((p) => p.id === recipientId);
  if (!recipient) return false;
  const personById = new Map<string, Person>();
  for (const p of input.allPeople) personById.set(p.id, p);
  const pushed = await pushNotification(input.ctx, {
    recipientId,
    kind: 'approval_requested',
    title: 'Estimate approval requested',
    // R1221: Never include the amount or free-text reason in the notification.
    detail: `An estimate change on ${input.matter.matterNumber || input.matter.id} is awaiting partner approval.`,
    href: `/matters/${encodeURIComponent(input.matter.id)}?tab=overview`,
    recordId: input.revisionId,
    matterId: input.matter.id,
    knownMatterIds: [input.matter.id],
    knownTask: null,
    preloaded: {
      people: input.allPeople,
      personById,
      teams: input.teams,
      effectiveRbac: input.rbacConfig,
      matterById: new Map([[input.matter.id, input.matter]]),
    },
    tenantConfig: input.tenantConfig,
    byId: input.actorId,
    at: input.nowIso,
  });
  return Boolean(pushed);
}

/**
 * Reconciles older-app JSON drift into `reconciled_from_matter` before applying a new change (`R1222`).
 */
export async function reconcileMatterEstimateDriftInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  lockedMatter: Matter,
  activeRevision: MatterEstimateRevisionRecord,
): Promise<MatterEstimateRevisionRecord> {
  const jsonTerms = extractMatterJsonFeeTerms(lockedMatter);
  const mcRaw = lockedMatter.fieldValues?.['matterCosts'];
  const mcObj =
    mcRaw && typeof mcRaw === 'object' && !Array.isArray(mcRaw)
      ? (mcRaw as Record<string, unknown>)
      : null;
  const jsonDisbLines = Array.isArray(mcObj?.disbursements)
    ? (mcObj!.disbursements as Record<string, unknown>[])
    : undefined;
  const resolvedDisbSnapshot = resolveNextDisbursementsSnapshot({
    submittedTotalProvided: jsonTerms.disbursementsExVatPence !== null,
    nextDisbPence: jsonTerms.disbursementsExVatPence ?? activeRevision.disbursementsExVatPence,
    submittedSnapshot: jsonDisbLines,
    baselineSnapshot: activeRevision.disbursementsSnapshot,
  });
  const activeEffBasis = resolveEffectiveWorkBasis({
    storedWorkBasis: activeRevision.workBasis,
    billingBasisId: lockedMatter.billingBasisId,
    agreedCapExVatPence: activeRevision.agreedCapExVatPence,
  });
  const jsonEffBasis =
    jsonTerms.workBasis !== null
      ? jsonTerms.workBasis
      : activeEffBasis;
  const drifted =
    jsonTerms.feeEstimateExVatPence !== activeRevision.feeEstimateExVatPence ||
    jsonTerms.agreedCapExVatPence !== activeRevision.agreedCapExVatPence ||
    (jsonTerms.workBasis !== null && jsonEffBasis !== activeEffBasis) ||
    (jsonTerms.disbursementsExVatPence !== null &&
      jsonTerms.disbursementsExVatPence !== (activeRevision.disbursementsExVatPence ?? BigInt(0))) ||
    (jsonTerms.vatRateBps !== null && jsonTerms.vatRateBps !== activeRevision.vatRateBps);
  if (!drifted) return activeRevision;
  if (
    jsonTerms.feeEstimateExVatPence === null &&
    jsonTerms.agreedCapExVatPence === null
  ) {
    return activeRevision;
  }

  const revRepo = getEstimateRevisionRepository();
  const nextVer = await revRepo.nextVersionNumberInTx(ctx, tx, lockedMatter.id);
  const reconciledId = await revRepo.allocateRevisionIdInTx(ctx, tx);
  const effDisbPence = jsonTerms.disbursementsExVatPence ?? activeRevision.disbursementsExVatPence;
  const effVatBps = jsonTerms.vatRateBps ?? activeRevision.vatRateBps;
  const totals = computeTotalsForRevision({
    feeEstimateExVatPence: jsonTerms.feeEstimateExVatPence,
    disbursementsExVatPence: effDisbPence,
    vatRateBps: effVatBps,
    disbursementsSnapshot: resolvedDisbSnapshot,
  });
  // Supersede BEFORE inserting the new active revision so uq_matter_estimate_revisions_one_active never collides.
  await revRepo.supersedeActiveRevisionInTx(ctx, tx, {
    revisionId: activeRevision.id,
    supersededByRevisionId: reconciledId,
  });
  const reconciled = await revRepo.insertRevisionInTx(ctx, tx, {
    id: reconciledId,
    matterId: lockedMatter.id,
    versionNumber: nextVer,
    status: 'active',
    sourceKind: 'reconciled_from_matter',
    workBasis: jsonTerms.workBasis ?? activeRevision.workBasis,
    feeEstimateExVatPence: jsonTerms.feeEstimateExVatPence,
    agreedCapExVatPence: jsonTerms.agreedCapExVatPence,
    disbursementsExVatPence: effDisbPence,
    disbursementsSnapshot: resolvedDisbSnapshot,
    vatRateBps: effVatBps,
    feeVatPence: totals.feeVatPence,
    disbursementsVatPence: totals.disbursementsVatPence,
    totalIncVatPence: totals.totalIncVatPence,
    migrationNote: 'reconciled_from_matter_json',
    recordedById: null,
    approvalStatus: 'not_required',
    clientAcceptanceStatus: 'not_sent',
  });
  // R1222: Keep matters pence columns aligned with the reconciled active revision.
  await tx.query(
    `UPDATE public.matters
        SET fee_estimate_pence = $3::bigint,
            agreed_fee_cap_pence = $4::bigint,
            updated_at = NOW()
      WHERE tenant_id = $1 AND id = $2`,
    [
      ctx.tenantId,
      lockedMatter.id,
      reconciled.feeEstimateExVatPence !== null
        ? reconciled.feeEstimateExVatPence.toString()
        : null,
      reconciled.agreedCapExVatPence !== null
        ? reconciled.agreedCapExVatPence.toString()
        : null,
    ],
  );
  return reconciled;
}

export interface EvaluateMatterSaveEstimateInput {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matter: Matter;
  readonly existingMatter: Matter | null;
  readonly submittedCostsProvided: boolean;
  readonly submittedFeeFieldsProvided: boolean;
  readonly submittedWorkBasis?: string | null;
  readonly submittedVatRatePercent?: number | null;
  readonly submittedFeeEstimateGbp?: number | null;
  readonly submittedAgreedCapGbp?: number | null;
  readonly submittedDisbursementsTotalGbp?: number | null;
  readonly submittedDisbursementsSnapshot?: readonly Record<string, unknown>[];
  readonly reason?: string | null;
  readonly reasonCategory?: string | null;
  readonly actorId: string;
  readonly actorName: string;
  readonly actorCanSignOff: boolean;
  readonly hookRequiresPartnerSignOff: boolean;
  readonly nowIso: string;
}

export type EvaluateMatterSaveEstimateOutcome =
  | {
      readonly ok: true;
      readonly revisionCreated: boolean;
      readonly revision: MatterEstimateRevisionRecord | null;
      readonly pendingApproval: boolean;
      readonly pendingClientAgreement: boolean;
      readonly notifyPartnerRevisionId: string | null;
    }
  | {
      readonly ok: false;
      readonly code: typeof ESTIMATE_REASON_REQUIRED_CODE | 'VALIDATION_ERROR';
      readonly error: string;
    };

/**
 * Shared transactional writer invoked by `saveMatterRecord` after locking `public.matters` (`R1219`–`R1222`, `R1227`).
 */
export async function evaluateAndPersistMatterEstimateInTx(
  input: EvaluateMatterSaveEstimateInput,
): Promise<EvaluateMatterSaveEstimateOutcome> {
  const { tx, ctx, matter } = input;
  if (!isNonDraftMatterNumber(matter.matterNumber)) {
    return {
      ok: true,
      revisionCreated: false,
      revision: null,
      pendingApproval: false,
      pendingClientAgreement: false,
      notifyPartnerRevisionId: null,
    };
  }

  const revRepo = getEstimateRevisionRepository();
  const auditRepo = getAuditRepository();
  const existingRevs = await revRepo.listRevisionsForMatterInTx(ctx, tx, matter.id);
  let activeRev = existingRevs.find((r) => r.status === 'active') ?? null;
  const pendingApprovalRev =
    existingRevs.find((r) => r.status === 'pending_approval') ?? null;
  const pendingClientRev =
    existingRevs.find((r) => r.status === 'pending_client_agreement') ?? null;

  // Drift check (R1222): record JSON drift before applying any new change.
  if (activeRev && input.existingMatter) {
    activeRev = await reconcileMatterEstimateDriftInTx(
      tx,
      ctx,
      input.existingMatter,
      activeRev,
    );
  }

  // Determine submitted values without treating resolveMatterCostsSnapshot defaults as changes.
  const anyCostInput = input.submittedCostsProvided || input.submittedFeeFieldsProvided;
  if (!anyCostInput) {
    return {
      ok: true,
      revisionCreated: false,
      revision: activeRev,
      pendingApproval: Boolean(pendingApprovalRev),
      pendingClientAgreement: Boolean(pendingClientRev),
      notifyPartnerRevisionId: null,
    };
  }

  const nextEstPence =
    input.submittedFeeEstimateGbp !== undefined
      ? parseGbpToBigIntPence(input.submittedFeeEstimateGbp)
      : activeRev?.feeEstimateExVatPence ?? null;
  const nextCapPence =
    input.submittedAgreedCapGbp !== undefined
      ? parseGbpToBigIntPence(input.submittedAgreedCapGbp)
      : activeRev?.agreedCapExVatPence ?? null;
  const nextDisbPence =
    input.submittedDisbursementsTotalGbp !== undefined
      ? parseGbpToBigIntPence(input.submittedDisbursementsTotalGbp)
      : activeRev?.disbursementsExVatPence ?? null;
  const nextBasis =
    input.submittedWorkBasis !== undefined
      ? normalizeStoredWorkBasis(input.submittedWorkBasis)
      : activeRev?.workBasis ?? null;
  const nextVatBps =
    input.submittedVatRatePercent !== undefined
      ? parsePercentToBps(input.submittedVatRatePercent)
      : activeRev?.vatRateBps ?? null;

  if (nextEstPence === null && nextCapPence === null) {
    return {
      ok: true,
      revisionCreated: false,
      revision: activeRev,
      pendingApproval: Boolean(pendingApprovalRev),
      pendingClientAgreement: Boolean(pendingClientRev),
      notifyPartnerRevisionId: null,
    };
  }

  const baseline = activeRev ?? pendingApprovalRev;
  if (!baseline) {
    // First revision on matter (v1, source_kind = 'initial', never waits for client per R1220).
    const totals = computeTotalsForRevision({
      feeEstimateExVatPence: nextEstPence,
      disbursementsExVatPence: nextDisbPence,
      vatRateBps: nextVatBps,
      disbursementsSnapshot: input.submittedDisbursementsSnapshot,
    });
    const needsApproval = input.hookRequiresPartnerSignOff;
    const autoApproved = needsApproval && input.actorCanSignOff;
    const status: EstimateRevisionStatus =
      needsApproval && !autoApproved ? 'pending_approval' : 'active';
    const approvalStatus: EstimateRevisionApprovalStatus = autoApproved
      ? 'approved'
      : needsApproval
        ? 'pending'
        : 'not_required';
    const inserted = await revRepo.insertRevisionInTx(ctx, tx, {
      matterId: matter.id,
      versionNumber: await revRepo.nextVersionNumberInTx(ctx, tx, matter.id),
      status,
      sourceKind: 'initial',
      workBasis: nextBasis,
      feeEstimateExVatPence: nextEstPence,
      agreedCapExVatPence: nextCapPence,
      disbursementsExVatPence: nextDisbPence,
      vatRateBps: nextVatBps,
      feeVatPence: totals.feeVatPence,
      disbursementsVatPence: totals.disbursementsVatPence,
      totalIncVatPence: totals.totalIncVatPence,
      disbursementsSnapshot: input.submittedDisbursementsSnapshot,
      recordedById: input.actorId,
      recordedAt: input.nowIso,
      approvalStatus,
      approvedById: autoApproved ? input.actorId : null,
      approvedAt: autoApproved ? input.nowIso : null,
      approvalNote: autoApproved ? 'Approved on save' : null,
      clientAcceptanceStatus: 'not_sent',
    });
    if (status === 'active') {
      const signOff: PartnerCostSignOffRecord | null | undefined = autoApproved
        ? {
            byId: input.actorId,
            byName: input.actorName,
            at: input.nowIso,
            note: 'Approved on save',
            signedOffEstimateGbp: bigIntPenceToGbp(nextEstPence ?? nextCapPence),
          }
        : undefined;
      await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
        matter,
        revision: inserted,
        signOffRecord: signOff,
      });
    } else {
      // R1221: New-matter pending v1 keeps the proposed figure on matter so opening check / letters work.
      await tx.query(
        `UPDATE public.matters
            SET fee_estimate_pence = $3::bigint,
                agreed_fee_cap_pence = $4::bigint
          WHERE tenant_id = $1 AND id = $2`,
        [
          ctx.tenantId,
          matter.id,
          nextEstPence !== null ? nextEstPence.toString() : null,
          nextCapPence !== null ? nextCapPence.toString() : null,
        ],
      );
    }
    await auditRepo.appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: matter.id,
        action: 'create',
        field: 'estimate_revision',
        oldValue: '',
        newValue: `v${inserted.versionNumber};status=${inserted.status};source=initial`,
        byId: input.actorId,
        at: input.nowIso,
      },
    ]);
    return {
      ok: true,
      revisionCreated: true,
      revision: inserted,
      pendingApproval: status === 'pending_approval',
      pendingClientAgreement: false,
      notifyPartnerRevisionId: status === 'pending_approval' ? inserted.id : null,
    };
  }

  // Compare submitted monetary & basis fields with baseline (R1230a: compare EFFECTIVE bases).
  const existingBillingBasisId = input.existingMatter?.billingBasisId ?? matter.billingBasisId;
  const baselineEffectiveBasis = resolveEffectiveWorkBasis({
    storedWorkBasis: baseline.workBasis,
    billingBasisId: existingBillingBasisId,
    agreedCapExVatPence: baseline.agreedCapExVatPence,
  });
  const nextEffectiveBasis =
    nextBasis !== null
      ? nextBasis
      : resolveEffectiveWorkBasis({
          storedWorkBasis: baseline.workBasis,
          billingBasisId: matter.billingBasisId,
          agreedCapExVatPence: nextCapPence,
        });
  // Treat null and 0 disbursements identically so snapshot defaults don't trigger false diffs (R1222).
  const priceChanged =
    nextEstPence !== baseline.feeEstimateExVatPence ||
    nextCapPence !== baseline.agreedCapExVatPence ||
    (nextDisbPence ?? BigInt(0)) !== (baseline.disbursementsExVatPence ?? BigInt(0));
  const basisChanged = nextEffectiveBasis !== baselineEffectiveBasis;
  const vatChanged =
    nextVatBps !== null &&
    baseline.vatRateBps !== null &&
    nextVatBps !== baseline.vatRateBps;

  // One-time NULL -> value metadata completion on migrated v1 ONLY when submitted basis equals effective basis (R1230a).
  if (
    !priceChanged &&
    !basisChanged &&
    !vatChanged &&
    baseline.status === 'active' &&
    baseline.sourceKind === 'migrated' &&
    baseline.versionNumber === 1 &&
    ((baseline.workBasis === null && nextBasis !== null && nextBasis === baselineEffectiveBasis) ||
      (baseline.vatRateBps === null && nextVatBps !== null))
  ) {
    const totals = computeTotalsForRevision({
      feeEstimateExVatPence: baseline.feeEstimateExVatPence,
      disbursementsExVatPence: baseline.disbursementsExVatPence,
      vatRateBps: baseline.vatRateBps ?? nextVatBps,
      disbursementsSnapshot: baseline.disbursementsSnapshot,
    });
    const updated = await revRepo.fillMigratedMetadataInTx(ctx, tx, {
      revisionId: baseline.id,
      workBasis: baseline.workBasis === null ? nextBasis : null,
      vatRateBps: baseline.vatRateBps === null ? nextVatBps : null,
      feeVatPence: totals.feeVatPence,
      disbursementsVatPence: totals.disbursementsVatPence,
      totalIncVatPence: totals.totalIncVatPence,
    });
    return {
      ok: true,
      revisionCreated: false,
      revision: updated,
      pendingApproval: Boolean(pendingApprovalRev),
      pendingClientAgreement: Boolean(pendingClientRev),
      notifyPartnerRevisionId: null,
    };
  }

  // No-op save: identical figures create zero new versions.
  if (!priceChanged && !basisChanged && !vatChanged) {
    return {
      ok: true,
      revisionCreated: false,
      revision: baseline,
      pendingApproval: Boolean(pendingApprovalRev),
      pendingClientAgreement: Boolean(pendingClientRev),
      notifyPartnerRevisionId: null,
    };
  }

  // Price/basis/VAT change on v2+ requires a trimmed reason >= 5 chars (R1222).
  const trimmedReason = (input.reason ?? '').trim();
  if (trimmedReason.length < ESTIMATE_REASON_MIN_CHARS) {
    return {
      ok: false,
      code: ESTIMATE_REASON_REQUIRED_CODE,
      error: `Please provide a reason of at least ${ESTIMATE_REASON_MIN_CHARS} characters for changing the estimate.`,
    };
  }
  if (trimmedReason.length > ESTIMATE_REASON_MAX_CHARS) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: `The reason must be ${ESTIMATE_REASON_MAX_CHARS} characters or fewer.`,
    };
  }

  const effectiveNextBasis = nextBasis ?? nextEffectiveBasis;
  const effectiveNextVat = nextVatBps ?? baseline.vatRateBps;
  const nextDisbursementsSnapshot = resolveNextDisbursementsSnapshot({
    submittedTotalProvided: input.submittedDisbursementsTotalGbp !== undefined,
    nextDisbPence,
    submittedSnapshot: input.submittedDisbursementsSnapshot,
    baselineSnapshot: activeRev?.disbursementsSnapshot ?? baseline.disbursementsSnapshot,
  });
  const totals = computeTotalsForRevision({
    feeEstimateExVatPence: nextEstPence,
    disbursementsExVatPence: nextDisbPence,
    vatRateBps: effectiveNextVat,
    disbursementsSnapshot: nextDisbursementsSnapshot,
  });

  const matterForGate = input.existingMatter ?? matter;
  const matterOpened = isMatterOpenedForEstimateRules(matterForGate);
  const engagementLetterSent = isEngagementLetterSent(matterForGate);
  const needsApproval = input.hookRequiresPartnerSignOff;
  const autoApproved = needsApproval && input.actorCanSignOff;
  const requiresClientAgreement = doesRevisionRequireClientAgreement({
    isFirstVersion: false,
    matterOpened,
    engagementLetterSent,
    current: {
      storedWorkBasis: activeRev?.workBasis ?? baseline.workBasis,
      billingBasisId: existingBillingBasisId,
      feeEstimateExVatPence: activeRev?.feeEstimateExVatPence ?? baseline.feeEstimateExVatPence,
      agreedCapExVatPence: activeRev?.agreedCapExVatPence ?? baseline.agreedCapExVatPence,
    },
    next: {
      storedWorkBasis: effectiveNextBasis,
      billingBasisId: matter.billingBasisId,
      feeEstimateExVatPence: nextEstPence,
      agreedCapExVatPence: nextCapPence,
    },
  });

  const nextStatus: EstimateRevisionStatus =
    needsApproval && !autoApproved
      ? 'pending_approval'
      : requiresClientAgreement
        ? 'pending_client_agreement'
        : 'active';
  const approvalStatus: EstimateRevisionApprovalStatus = autoApproved
    ? 'approved'
    : needsApproval
      ? 'pending'
      : 'not_required';
  const clientAcceptanceStatus: EstimateRevisionClientAcceptanceStatus =
    nextStatus === 'pending_client_agreement' ||
    (nextStatus === 'active' && (matterOpened || engagementLetterSent))
      ? 'pending'
      : 'not_sent';

  // Auto-withdraw any earlier waiting row so unique partial indexes never fail (R1161).
  if (pendingApprovalRev) {
    await revRepo.withdrawWaitingRevisionInTx(ctx, tx, pendingApprovalRev.id);
  }
  if (pendingClientRev) {
    await revRepo.withdrawWaitingRevisionInTx(ctx, tx, pendingClientRev.id);
  }

  const newRevisionId = await revRepo.allocateRevisionIdInTx(ctx, tx);
  if (nextStatus === 'active' && activeRev) {
    // Supersede BEFORE inserting the new active row so uq_matter_estimate_revisions_one_active never collides.
    await revRepo.supersedeActiveRevisionInTx(ctx, tx, {
      revisionId: activeRev.id,
      supersededByRevisionId: newRevisionId,
    });
  }

  const inserted = await revRepo.insertRevisionInTx(ctx, tx, {
    id: newRevisionId,
    matterId: matter.id,
    versionNumber: await revRepo.nextVersionNumberInTx(ctx, tx, matter.id),
    status: nextStatus,
    sourceKind: 'revision',
    workBasis: effectiveNextBasis,
    feeEstimateExVatPence: nextEstPence,
    agreedCapExVatPence: nextCapPence,
    disbursementsExVatPence: nextDisbPence,
    vatRateBps: effectiveNextVat,
    feeVatPence: totals.feeVatPence,
    disbursementsVatPence: totals.disbursementsVatPence,
    totalIncVatPence: totals.totalIncVatPence,
    disbursementsSnapshot: nextDisbursementsSnapshot,
    reason: trimmedReason,
    reasonCategory: input.reasonCategory?.trim() || 'other',
    recordedById: input.actorId,
    recordedAt: input.nowIso,
    approvalStatus,
    approvedById: autoApproved ? input.actorId : null,
    approvedAt: autoApproved ? input.nowIso : null,
    approvalNote: autoApproved ? 'Approved on save' : null,
    clientAcceptanceStatus,
  });

  if (nextStatus === 'active') {
    const signOff: PartnerCostSignOffRecord | null | undefined = autoApproved
      ? {
          byId: input.actorId,
          byName: input.actorName,
          at: input.nowIso,
          note: 'Approved on save',
          signedOffEstimateGbp: bigIntPenceToGbp(nextEstPence ?? nextCapPence),
        }
      : needsApproval
        ? undefined
        : null;
    await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
      matter,
      revision: inserted,
      signOffRecord: signOff,
      syncBillingBasisId: true,
    });
  } else if (activeRev) {
    // R1221 / R1230c / R1232: Keep non-fee fields from this save (title, stageId, matterOpeningGate),
    // while restoring EVERY fee field (matterCosts, billingBasisId, partnerCostSignOff*) from before the save.
    const restoredFields = { ...(matter.fieldValues ?? {}) };
    const prevMc = matterForGate.fieldValues?.['matterCosts'];
    if (prevMc !== undefined) {
      restoredFields['matterCosts'] = prevMc;
    } else {
      delete restoredFields['matterCosts'];
    }
    if (matterForGate.fieldValues?.['partnerCostSignOffCompleted'] !== undefined) {
      restoredFields['partnerCostSignOffCompleted'] =
        matterForGate.fieldValues['partnerCostSignOffCompleted'];
    }
    if (matterForGate.fieldValues?.['partnerCostSignOff'] !== undefined) {
      restoredFields['partnerCostSignOff'] =
        matterForGate.fieldValues['partnerCostSignOff'];
    } else {
      delete restoredFields['partnerCostSignOff'];
    }
    await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
      matter: {
        ...matter,
        billingBasisId: matterForGate.billingBasisId,
        feeEstimateGbp: matterForGate.feeEstimateGbp,
        agreedFeeCapGbp: matterForGate.agreedFeeCapGbp,
        fieldValues: restoredFields,
      },
      revision: activeRev,
      syncBillingBasisId: false,
    });
  } else if (!matterOpened) {
    // R1235 / R1221: Unopened matter with no active version always mirrors the latest proposed figure.
    await tx.query(
      `UPDATE public.matters
          SET fee_estimate_pence = $3::bigint,
              agreed_fee_cap_pence = $4::bigint,
              updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        matter.id,
        nextEstPence !== null ? nextEstPence.toString() : null,
        nextCapPence !== null ? nextCapPence.toString() : null,
      ],
    );
  }

  // Zero-PII audit row (never stores free-text reason, R1228).
  await auditRepo.appendAuditEntriesInTx(tx, ctx, [
    {
      recordType: 'matter',
      recordId: matter.id,
      action: 'create',
      field: 'estimate_revision',
      oldValue: activeRev ? `v${activeRev.versionNumber}` : '',
      newValue: `v${inserted.versionNumber};status=${inserted.status};source=revision`,
      byId: input.actorId,
      at: input.nowIso,
    },
  ]);

  return {
    ok: true,
    revisionCreated: true,
    revision: inserted,
    pendingApproval: nextStatus === 'pending_approval',
    pendingClientAgreement: nextStatus === 'pending_client_agreement',
    notifyPartnerRevisionId: nextStatus === 'pending_approval' ? inserted.id : null,
  };
}

export async function approveRevisionDuringSignOffInTx(input: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly tenantConfig: TenantConfiguration;
  readonly freshMatter: Matter;
  readonly targetRev: MatterEstimateRevisionRecord;
  readonly activeRev: MatterEstimateRevisionRecord | null;
  readonly wasProspectiveBeforeSignOff?: boolean;
  readonly byId: string;
  readonly nowIso: string;
  readonly note: string | null;
}): Promise<
  | {
      readonly ok: false;
      readonly code: FeeCapErrorCode;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly outcome: 'waiting_client' | 'activated' | 'approved_active_once';
      readonly approvedEstimateGbp: number | null;
      readonly approvedCapGbp: number | null;
      readonly approvedWorkBasis: MatterEstimateWorkBasis | null;
      readonly syncedMatter?: Matter;
    }
> {
  const revRepo = getEstimateRevisionRepository();
  const auditRepo = getAuditRepository();
  const { tx, ctx, freshMatter, targetRev, activeRev } = input;

  if (targetRev.status === 'pending_approval') {
    const capCheck = await validateCfaDbaForRevision({
      ctx,
      matter: freshMatter,
      workBasis: targetRev.workBasis,
      tenantConfig: input.tenantConfig,
    });
    if (!capCheck.ok) {
      return { ok: false, code: capCheck.code, message: capCheck.error };
    }
    const waitClient = doesRevisionRequireClientAgreement({
      isFirstVersion: targetRev.sourceKind === 'initial' || !activeRev,
      matterOpened:
        input.wasProspectiveBeforeSignOff !== undefined
          ? !input.wasProspectiveBeforeSignOff
          : isMatterOpenedForEstimateRules(freshMatter),
      engagementLetterSent: isEngagementLetterSent(freshMatter),
      current: activeRev
        ? {
            storedWorkBasis: activeRev.workBasis,
            billingBasisId: freshMatter.billingBasisId,
            feeEstimateExVatPence: activeRev.feeEstimateExVatPence,
            agreedCapExVatPence: activeRev.agreedCapExVatPence,
          }
        : null,
      next: {
        storedWorkBasis: targetRev.workBasis,
        billingBasisId: targetRev.workBasis
          ? mapEffectiveWorkBasisToBillingBasisId(targetRev.workBasis)
          : freshMatter.billingBasisId,
        feeEstimateExVatPence: targetRev.feeEstimateExVatPence,
        agreedCapExVatPence: targetRev.agreedCapExVatPence,
      },
    });
    const nextRevStatus = waitClient ? 'pending_client_agreement' : 'active';
    // Supersede BEFORE activating so uq_matter_estimate_revisions_one_active never collides.
    if (nextRevStatus === 'active' && activeRev) {
      await revRepo.supersedeActiveRevisionInTx(ctx, tx, {
        revisionId: activeRev.id,
        supersededByRevisionId: targetRev.id,
      });
    }
    const approvedRev = await revRepo.approvePendingRevisionInTx(ctx, tx, {
      revisionId: targetRev.id,
      nextStatus: nextRevStatus,
      approvedById: input.byId,
      approvedAtIso: input.nowIso,
      approvalNote: input.note,
      clientAcceptanceStatus:
        nextRevStatus === 'pending_client_agreement' || activeRev
          ? 'pending'
          : 'not_sent',
    });
    await auditRepo.appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: freshMatter.id,
        action: 'update',
        field: 'estimate_revision_approved',
        oldValue: 'pending_approval',
        newValue: `v${approvedRev.versionNumber};status=${nextRevStatus}`,
        byId: input.byId,
        at: input.nowIso,
      },
    ]);
    if (nextRevStatus === 'pending_client_agreement') {
      // R1221: Leave matter's active figures and existing partnerCostSignOff untouched.
      await tx.query(
        'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, freshMatter.id],
      );
      return {
        ok: true,
        outcome: 'waiting_client',
        approvedEstimateGbp: null,
        approvedCapGbp: null,
        approvedWorkBasis: targetRev.workBasis,
      };
    }
    const synced = applyRevisionToMatterSnapshot(freshMatter, approvedRev, {
      syncBillingBasisId: true,
    });
    await tx.query(
      `UPDATE public.matters
          SET fee_estimate_pence = $3::bigint,
              agreed_fee_cap_pence = $4::bigint,
              costs_json = COALESCE(costs_json, '{}'::jsonb) || jsonb_build_object(
                'feeEstimateGbp', to_jsonb($5::double precision),
                'agreedFeeCapGbp', to_jsonb($6::double precision),
                'billingBasisId', to_jsonb($7::text)
              ),
              opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || jsonb_build_object(
                'feeEstimateGbp', to_jsonb($5::double precision),
                'agreedFeeCapGbp', to_jsonb($6::double precision),
                'billingBasisId', to_jsonb($7::text)
              )
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        freshMatter.id,
        approvedRev.feeEstimateExVatPence !== null
          ? approvedRev.feeEstimateExVatPence.toString()
          : null,
        approvedRev.agreedCapExVatPence !== null
          ? approvedRev.agreedCapExVatPence.toString()
          : null,
        synced.matter.feeEstimateGbp,
        synced.matter.agreedFeeCapGbp,
        synced.nextBillingBasisId,
      ],
    );
    return {
      ok: true,
      outcome: 'activated',
      approvedEstimateGbp: synced.matter.feeEstimateGbp,
      approvedCapGbp: synced.matter.agreedFeeCapGbp,
      approvedWorkBasis: approvedRev.workBasis,
      syncedMatter: synced.matter,
    };
  }

  await revRepo.approveActiveRevisionOnceInTx(ctx, tx, {
    revisionId: targetRev.id,
    approvedById: input.byId,
    approvedAtIso: input.nowIso,
    approvalNote: input.note,
  });
  await auditRepo.appendAuditEntriesInTx(tx, ctx, [
    {
      recordType: 'matter',
      recordId: freshMatter.id,
      action: 'update',
      field: 'estimate_revision_approved',
      oldValue: targetRev.status,
      newValue: `v${targetRev.versionNumber};status=active`,
      byId: input.byId,
      at: input.nowIso,
    },
  ]);
  return {
    ok: true,
    outcome: 'approved_active_once',
    approvedEstimateGbp: bigIntPenceToGbp(targetRev.feeEstimateExVatPence),
    approvedCapGbp: bigIntPenceToGbp(targetRev.agreedCapExVatPence),
    approvedWorkBasis: targetRev.workBasis,
  };
}

export async function validateCfaDbaForRevision(input: {
  readonly ctx: TenantContext;
  readonly matter: Matter;
  readonly workBasis: MatterEstimateWorkBasis | null;
  readonly tenantConfig: TenantConfiguration;
}): Promise<{ ok: true } | { ok: false; code: FeeCapErrorCode; error: string }> {
  const arrangementBasis = mapMatterWorkBasisToArrangementBasis(
    input.workBasis ?? undefined,
  );
  if (!arrangementBasis) return { ok: true };
  const mc = (input.matter.fieldValues?.['matterCosts'] ?? {}) as Partial<MatterCostsSnapshot>;
  const catRepo = getCatalogueRepository();
  const [workTypesOverride, costsOverride, values] = await Promise.all([
    catRepo.getWorkTypeConfigs<WorkTypesConfiguration>(input.ctx),
    catRepo.getMatterCostsConfig<MatterCostsConfig>(input.ctx),
    catRepo.listAllChoiceValues<ChoiceValue>(input.ctx),
  ]);
  const workTypesConfig = resolveEffectiveWorkTypesConfig(
    input.tenantConfig,
    workTypesOverride ?? null,
  );
  const effectiveCostsConfig = resolveEffectiveMatterCostsConfig(
    input.tenantConfig,
    costsOverride ?? null,
    {
      values,
      clientProfileCode: input.tenantConfig.tenantId,
      displayName: input.tenantConfig.displayName,
      primaryDomain: input.tenantConfig.branding.primaryDomain,
    },
  );
  const workTypeSettings = resolveWorkTypeFeeArrangementSettings(workTypesConfig, {
    workTypeSubcategoryId: input.matter.workTypeSubcategoryId,
    practiceAreaId: input.matter.practiceAreaId,
  });
  const asAtDate = resolveTenantLocalDateAndHour(
    new Date(),
    input.tenantConfig.timeZone || 'Europe/London',
  ).localDate;
  const check = validateFeeArrangementTerms({
    feeBasis: arrangementBasis as FeeArrangementBasis,
    workTypeId: workTypeSettings.effectiveWorkTypeId,
    workTypeCapCategories: workTypeSettings.feeArrangementCapCategories,
    submittedCapCategoryKey: mc.feeArrangementCapCategoryKey ?? null,
    submittedPercent: mc.feeArrangementPercent ?? null,
    submittedCapBaseKey: mc.feeArrangementCapBaseKey ?? null,
    firmCaps:
      effectiveCostsConfig.feeArrangementCaps ??
      input.tenantConfig.matterCosts.feeArrangementCaps,
    workTypeCapOverrides: workTypeSettings.workTypeCapOverrides,
    asAtDate,
  });
  if (!check.ok) {
    return { ok: false, code: check.code, error: check.message };
  }
  return { ok: true };
}

export async function loadMatterEstimateHistoryView(
  ctx: TenantContext,
  matterId: string,
  byId: string,
  options?: { readonly tenantConfig?: TenantConfiguration },
): Promise<MatterEstimateHistoryView | null> {
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canViewFeeTerms) return null;
  const matter = await getMatterRepository().getMatterById<Matter>(ctx, matterId, {
    viewerId: byId,
    hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess,
  });
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return null;
  }
  const revs = await getEstimateRevisionRepository().listRevisionsForMatter(
    ctx,
    matter.id,
  );
  const personNames = new Map<string, string>();
  for (const p of actorCtx.allPeople) {
    personNames.set(p.id, personDisplayName(p));
  }
  const active = revs.find((r) => r.status === 'active') ?? null;
  const pendingApproval = revs.find((r) => r.status === 'pending_approval') ?? null;
  const pendingClient =
    revs.find((r) => r.status === 'pending_client_agreement') ?? null;
  const effective = resolveEffectiveMatterFeeTerms(matter, active);
  return {
    matterId: matter.id,
    activeRevision: active ? toDto(active, matter.billingBasisId, personNames) : null,
    pendingApprovalRevision: pendingApproval
      ? toDto(pendingApproval, matter.billingBasisId, personNames)
      : null,
    pendingClientAgreementRevision: pendingClient
      ? toDto(pendingClient, matter.billingBasisId, personNames)
      : null,
    revisions: revs.map((r) => toDto(r, matter.billingBasisId, personNames)),
    driftedFromHistory: effective.driftedFromHistory,
    driftNotice: effective.driftNotice,
    canRevise: actorCtx.canEditMatter,
    canSignOff: actorCtx.canSignOffCosts,
    canRecordClientResponse: actorCtx.canEditMatter,
  };
}

export async function reviseMatterEstimateRecord(
  input: {
    readonly matterId: string;
    readonly expectedRowVersion: number;
    readonly workBasis?: MatterEstimateWorkBasis | null;
    readonly feeEstimateGbp?: number | null;
    readonly agreedCapGbp?: number | null;
    readonly disbursementsTotalGbp?: number | null;
    readonly vatRatePercent?: number | null;
    readonly reason: string;
    readonly reasonCategory?: string | null;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<EstimateActionResult> {
  const ctx = tryResolveEstimateTenantContext(options?.tenantCtx, byId);
  if (!ctx || !byId?.trim()) {
    return buildActionDenied('UNAUTHENTICATED', 'Authentication required.');
  }
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canEditMatter || !actorCtx.actor) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    input.matterId,
    { viewerId: byId, hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess },
  );
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  if (
    input.feeEstimateGbp !== undefined &&
    input.feeEstimateGbp !== null &&
    (!Number.isFinite(input.feeEstimateGbp) || input.feeEstimateGbp < 0)
  ) {
    return { ok: false, code: 'VALIDATION_ERROR', error: 'Please enter a valid estimate.' };
  }
  if (
    input.agreedCapGbp !== undefined &&
    input.agreedCapGbp !== null &&
    (!Number.isFinite(input.agreedCapGbp) || input.agreedCapGbp < 0)
  ) {
    return { ok: false, code: 'VALIDATION_ERROR', error: 'Please enter a valid agreed cap.' };
  }
  // R1239: Merge submitted fields with current baseline before validating or calling the approval hook.
  const preTxActiveMap = await getEstimateRevisionRepository().getActiveRevisionsForMatterIds(
    ctx,
    [matter.id],
  );
  const preTxActive = preTxActiveMap.get(matter.id) ?? null;
  const preTxJson = extractMatterJsonFeeTerms(matter);
  const preTxBaselineEstPence =
    preTxActive?.feeEstimateExVatPence ?? preTxJson.feeEstimateExVatPence;
  const preTxBaselineCapPence =
    preTxActive?.agreedCapExVatPence ?? preTxJson.agreedCapExVatPence;
  const preTxBaselineDisbPence =
    preTxActive?.disbursementsExVatPence ?? preTxJson.disbursementsExVatPence;
  const preTxBaselineBasis =
    preTxActive?.workBasis ??
    resolveEffectiveWorkBasis({
      storedWorkBasis: preTxJson.workBasis,
      billingBasisId: matter.billingBasisId,
      agreedCapExVatPence: preTxBaselineCapPence,
    });
  const proposedBasis =
    input.workBasis ??
    (input.agreedCapGbp !== undefined
      ? resolveEffectiveWorkBasis({
          storedWorkBasis: preTxActive?.workBasis ?? preTxJson.workBasis,
          billingBasisId: matter.billingBasisId,
          agreedCapExVatPence: parseGbpToBigIntPence(input.agreedCapGbp),
        })
      : preTxBaselineBasis);
  const capCheck = await validateCfaDbaForRevision({
    ctx,
    matter,
    workBasis: proposedBasis,
    tenantConfig,
  });
  if (!capCheck.ok) return capCheck;

  const estForHook =
    input.feeEstimateGbp !== undefined
      ? Number(input.feeEstimateGbp ?? input.agreedCapGbp ?? 0)
      : Number(
          bigIntPenceToGbp(preTxBaselineEstPence ?? preTxBaselineCapPence) ?? 0,
        );
  const disbForHook =
    input.disbursementsTotalGbp !== undefined
      ? Number(input.disbursementsTotalGbp ?? 0)
      : Number(bigIntPenceToGbp(preTxBaselineDisbPence) ?? 0);
  // R1221/R1227/R1239: Run extension hook BEFORE opening the DB transaction with
  // complete merged terms and partnerSignOffCompleted: false.
  const hookCheck = await evaluateHookRequiresPartnerSignOff({
    ctx,
    tenantConfig,
    matterId: matter.id,
    workBasis: proposedBasis,
    estimatedFeeGbp: estForHook,
    disbursementsTotalGbp: disbForHook,
    partnerSignOffCompleted: false,
  });

  const nowIso = new Date().toISOString();
  let notifyRevId: string | null = null;
  let resultRowVersion = matter.rowVersion ?? 1;
  let outcomeRev: MatterEstimateRevisionRecord | null = null;
  let pendingApproval = false;
  let pendingClientAgreement = false;
  let errorOut: EstimateActionFailure | null = null;

  await getMatterRepository().withTenantTransaction(ctx, async (tx) => {
    const freshMatter = await getMatterRepository().lockAndGetMatterByIdInTx<Matter>(
      tx,
      ctx,
      matter.id,
    );
    if (!freshMatter || !(await assertMatterAccessibleInTx(tx, ctx, freshMatter, actorCtx))) {
      errorOut = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      return;
    }
    const lockedRv = freshMatter.rowVersion ?? 1;
    if (lockedRv !== input.expectedRowVersion) {
      errorOut = {
        ok: false,
        code: 'MATTER_CONCURRENCY_CONFLICT',
        error: 'This matter was changed by someone else while you were saving. Please reload and try again.',
      };
      return;
    }
    // R1239: Verify baseline figures haven't changed since pre-tx hook evaluation.
    const inTxRevs = await getEstimateRevisionRepository().listRevisionsForMatterInTx(
      ctx,
      tx,
      freshMatter.id,
    );
    const inTxActive = inTxRevs.find((r) => r.status === 'active') ?? null;
    if ((inTxActive?.id ?? null) !== (preTxActive?.id ?? null)) {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'The estimate changed while you were submitting. Please reload and try again.',
      };
      return;
    }
    const evalRes = await evaluateAndPersistMatterEstimateInTx({
      tx,
      ctx,
      matter: freshMatter,
      existingMatter: freshMatter,
      submittedCostsProvided: true,
      submittedFeeFieldsProvided: true,
      submittedWorkBasis: input.workBasis,
      submittedFeeEstimateGbp: input.feeEstimateGbp,
      submittedAgreedCapGbp: input.agreedCapGbp,
      submittedDisbursementsTotalGbp: input.disbursementsTotalGbp,
      submittedVatRatePercent: input.vatRatePercent,
      reason: input.reason,
      reasonCategory: input.reasonCategory,
      actorId: byId,
      actorName: personDisplayName(actorCtx.actor!),
      actorCanSignOff: actorCtx.canSignOffCosts,
      hookRequiresPartnerSignOff: hookCheck.requiresPartnerSignOff,
      nowIso,
    });
    if (!evalRes.ok) {
      errorOut = evalRes;
      return;
    }
    const rvBump = await tx.query<{ row_version: number | string }>(
      'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
      [ctx.tenantId, matter.id],
    );
    resultRowVersion = Number(rvBump.rows[0]?.row_version ?? lockedRv + 1);
    outcomeRev = evalRes.revision;
    pendingApproval = evalRes.pendingApproval;
    pendingClientAgreement = evalRes.pendingClientAgreement;
    notifyRevId = evalRes.notifyPartnerRevisionId;
  });

  if (errorOut) return errorOut;
  if (notifyRevId) {
    const pushed = await notifyResponsiblePartnerIfNeeded({
      ctx,
      tenantConfig,
      matter,
      revisionId: notifyRevId,
      actorId: byId,
      allPeople: actorCtx.allPeople,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      nowIso,
    });
    if (pushed) {
      await drainNotificationOutboxesBestEffort(ctx, tenantConfig, byId);
    }
  }
  const finalRev = outcomeRev as MatterEstimateRevisionRecord | null;
  if (!finalRev) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'No estimate change was recorded.',
    };
  }
  return {
    ok: true,
    revisionId: finalRev.id,
    status: finalRev.status,
    versionNumber: finalRev.versionNumber,
    rowVersion: resultRowVersion,
    pendingApproval,
    pendingClientAgreement,
    awaitingClientConfirmation:
      finalRev.status === 'active' && finalRev.clientAcceptanceStatus === 'pending',
  };
}

export async function approveMatterEstimateRevisionRecord(
  input: {
    readonly matterId: string;
    readonly expectedRevisionId: string;
    readonly expectedRowVersion?: number;
    readonly note?: string | null;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<EstimateActionResult> {
  const ctx = tryResolveEstimateTenantContext(options?.tenantCtx, byId);
  if (!ctx || !byId?.trim()) {
    return buildActionDenied('UNAUTHENTICATED', 'Authentication required.');
  }
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canSignOffCosts || !actorCtx.actor) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    input.matterId,
    { viewerId: byId, hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess },
  );
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }

  const nowIso = new Date().toISOString();
  const noteTrimmed = input.note?.trim() || null;
  let errorOut: EstimateActionFailure | null = null;
  let resultRev: MatterEstimateRevisionRecord | null = null;
  let resultRowVersion = matter.rowVersion ?? 1;

  await getMatterRepository().withTenantTransaction(ctx, async (tx) => {
    const freshMatter = await getMatterRepository().lockAndGetMatterByIdInTx<Matter>(
      tx,
      ctx,
      matter.id,
    );
    if (!freshMatter || !(await assertMatterAccessibleInTx(tx, ctx, freshMatter, actorCtx))) {
      errorOut = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      return;
    }
    const lockedRv = freshMatter.rowVersion ?? 1;
    if (
      input.expectedRowVersion !== undefined &&
      lockedRv !== input.expectedRowVersion
    ) {
      errorOut = {
        ok: false,
        code: 'MATTER_CONCURRENCY_CONFLICT',
        error: 'This matter was changed by someone else while you were saving. Please reload and try again.',
      };
      return;
    }
    const revRepo = getEstimateRevisionRepository();
    const target = await revRepo.getRevisionByIdInTx(
      ctx,
      tx,
      input.expectedRevisionId,
      { forUpdate: true },
    );
    if (!target || target.matterId !== freshMatter.id) {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'The estimate awaiting approval has changed. Please refresh and review it again.',
      };
      return;
    }
    const allRevs = await revRepo.listRevisionsForMatterInTx(ctx, tx, freshMatter.id);
    const currentActive = allRevs.find((r) => r.status === 'active') ?? null;

    const capCheck = await validateCfaDbaForRevision({
      ctx,
      matter: freshMatter,
      workBasis: target.workBasis,
      tenantConfig,
    });
    if (!capCheck.ok) {
      errorOut = capCheck;
      return;
    }

    if (target.status === 'pending_approval') {
      const waitClient = doesRevisionRequireClientAgreement({
        isFirstVersion: target.sourceKind === 'initial' || !currentActive,
        matterOpened: isMatterOpenedForEstimateRules(freshMatter),
        engagementLetterSent: isEngagementLetterSent(freshMatter),
        current: currentActive
          ? {
              storedWorkBasis: currentActive.workBasis,
              billingBasisId: freshMatter.billingBasisId,
              feeEstimateExVatPence: currentActive.feeEstimateExVatPence,
              agreedCapExVatPence: currentActive.agreedCapExVatPence,
            }
          : null,
        next: {
          storedWorkBasis: target.workBasis,
          billingBasisId: target.workBasis
            ? mapEffectiveWorkBasisToBillingBasisId(target.workBasis)
            : freshMatter.billingBasisId,
          feeEstimateExVatPence: target.feeEstimateExVatPence,
          agreedCapExVatPence: target.agreedCapExVatPence,
        },
      });
      const nextStatus: 'active' | 'pending_client_agreement' = waitClient
        ? 'pending_client_agreement'
        : 'active';
      // Supersede BEFORE activating so uq_matter_estimate_revisions_one_active never collides.
      if (nextStatus === 'active' && currentActive) {
        await revRepo.supersedeActiveRevisionInTx(ctx, tx, {
          revisionId: currentActive.id,
          supersededByRevisionId: target.id,
        });
      }
      const approved = await revRepo.approvePendingRevisionInTx(ctx, tx, {
        revisionId: target.id,
        nextStatus,
        approvedById: byId,
        approvedAtIso: nowIso,
        approvalNote: noteTrimmed,
        clientAcceptanceStatus:
          nextStatus === 'pending_client_agreement' || currentActive
            ? 'pending'
            : 'not_sent',
      });
      if (nextStatus === 'active') {
        resultRowVersion = await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
          matter: freshMatter,
          revision: approved,
          signOffRecord: {
            byId,
            byName: personDisplayName(actorCtx.actor!),
            at: nowIso,
            note: noteTrimmed ?? '',
            signedOffEstimateGbp: bigIntPenceToGbp(
              approved.feeEstimateExVatPence ?? approved.agreedCapExVatPence,
            ),
          },
          bumpRowVersion: true,
        });
      } else {
        // R1221: Approved version waiting for client leaves matter's existing sign-off alone.
        const rvRes = await tx.query<{ row_version: number | string }>(
          'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
          [ctx.tenantId, freshMatter.id],
        );
        resultRowVersion = Number(rvRes.rows[0]?.row_version ?? lockedRv + 1);
      }
      resultRev = approved;
    } else if (
      target.status === 'active' &&
      (target.approvalStatus === 'not_required' ||
        target.approvalStatus === 'pending') &&
      !target.approvedById
    ) {
      // R1221: One-time approval on an unapproved active v1.
      const approved = await revRepo.approveActiveRevisionOnceInTx(ctx, tx, {
        revisionId: target.id,
        approvedById: byId,
        approvedAtIso: nowIso,
        approvalNote: noteTrimmed,
      });
      resultRowVersion = await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
        matter: freshMatter,
        revision: approved,
        signOffRecord: {
          byId,
          byName: personDisplayName(actorCtx.actor!),
          at: nowIso,
          note: noteTrimmed ?? '',
          signedOffEstimateGbp: bigIntPenceToGbp(
            approved.feeEstimateExVatPence ?? approved.agreedCapExVatPence,
          ),
        },
        bumpRowVersion: true,
      });
      resultRev = approved;
    } else {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'The estimate awaiting approval has changed. Please refresh and review it again.',
      };
      return;
    }

    await getAuditRepository().appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: matter.id,
        action: 'update',
        field: 'estimate_revision_approved',
        oldValue: target.status,
        newValue: `v${resultRev.versionNumber};status=${resultRev.status}`,
        byId,
        at: nowIso,
      },
    ]);
  });

  if (errorOut) return errorOut;
  const finalRev = resultRev!;
  return {
    ok: true,
    revisionId: finalRev.id,
    status: finalRev.status,
    versionNumber: finalRev.versionNumber,
    rowVersion: resultRowVersion,
    pendingApproval: false,
    pendingClientAgreement: finalRev.status === 'pending_client_agreement',
    awaitingClientConfirmation:
      finalRev.status === 'active' && finalRev.clientAcceptanceStatus === 'pending',
  };
}

export async function rejectMatterEstimateRevisionRecord(
  input: {
    readonly matterId: string;
    readonly expectedRevisionId: string;
    readonly reason: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<EstimateActionResult> {
  const ctx = tryResolveEstimateTenantContext(options?.tenantCtx, byId);
  if (!ctx || !byId?.trim()) {
    return buildActionDenied('UNAUTHENTICATED', 'Authentication required.');
  }
  const reason = (input.reason ?? '').trim();
  if (reason.length < ESTIMATE_REASON_MIN_CHARS) {
    return {
      ok: false,
      code: ESTIMATE_REASON_REQUIRED_CODE,
      error: `Please give a reason of at least ${ESTIMATE_REASON_MIN_CHARS} characters for rejecting this estimate.`,
    };
  }
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canSignOffCosts) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    input.matterId,
    { viewerId: byId, hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess },
  );
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }

  const nowIso = new Date().toISOString();
  let errorOut: EstimateActionFailure | null = null;
  let rejected: MatterEstimateRevisionRecord | null = null;
  let rv = matter.rowVersion ?? 1;

  await getMatterRepository().withTenantTransaction(ctx, async (tx) => {
    const freshMatter = await getMatterRepository().lockAndGetMatterByIdInTx<Matter>(
      tx,
      ctx,
      matter.id,
    );
    if (!freshMatter || !(await assertMatterAccessibleInTx(tx, ctx, freshMatter, actorCtx))) {
      errorOut = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      return;
    }
    const revRepo = getEstimateRevisionRepository();
    const target = await revRepo.getRevisionByIdInTx(
      ctx,
      tx,
      input.expectedRevisionId,
      { forUpdate: true },
    );
    if (!target || target.matterId !== freshMatter.id || target.status !== 'pending_approval') {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'The estimate awaiting approval has changed. Please refresh and review it again.',
      };
      return;
    }
    rejected = await revRepo.rejectPendingRevisionInTx(ctx, tx, {
      revisionId: target.id,
      approvedById: byId,
      approvedAtIso: nowIso,
      approvalNote: reason,
    });
    const rvRes = await tx.query<{ row_version: number | string }>(
      'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
      [ctx.tenantId, freshMatter.id],
    );
    rv = Number(rvRes.rows[0]?.row_version ?? rv + 1);
    await getAuditRepository().appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: freshMatter.id,
        action: 'update',
        field: 'estimate_revision_rejected',
        oldValue: 'pending_approval',
        newValue: `v${rejected.versionNumber};status=rejected`,
        byId,
        at: nowIso,
      },
    ]);
  });
  if (errorOut) return errorOut;
  const finalRev = rejected!;
  return {
    ok: true,
    revisionId: finalRev.id,
    status: finalRev.status,
    versionNumber: finalRev.versionNumber,
    rowVersion: rv,
    pendingApproval: false,
    pendingClientAgreement: false,
    awaitingClientConfirmation: false,
  };
}

export async function recordMatterEstimateClientResponseRecord(
  input: {
    readonly matterId: string;
    readonly expectedRevisionId: string;
    readonly decision: 'accepted' | 'declined';
    readonly respondedAt?: string | null;
    readonly note?: string | null;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<EstimateActionResult> {
  const ctx = tryResolveEstimateTenantContext(options?.tenantCtx, byId);
  if (!ctx || !byId?.trim()) {
    return buildActionDenied('UNAUTHENTICATED', 'Authentication required.');
  }
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canEditMatter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    input.matterId,
    { viewerId: byId, hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess },
  );
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const parsedDateMs = input.respondedAt?.trim()
    ? Date.parse(input.respondedAt.trim())
    : Date.now();
  if (!Number.isFinite(parsedDateMs) || parsedDateMs > Date.now() + 60_000) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'Please enter a valid date for the client response.',
    };
  }
  const respondedAtIso = new Date(parsedDateMs).toISOString();
  const auditNowIso = new Date().toISOString();
  const noteTrimmed = input.note?.trim() || null;

  let errorOut: EstimateActionFailure | null = null;
  let updatedRev: MatterEstimateRevisionRecord | null = null;
  let rv = matter.rowVersion ?? 1;

  await getMatterRepository().withTenantTransaction(ctx, async (tx) => {
    const freshMatter = await getMatterRepository().lockAndGetMatterByIdInTx<Matter>(
      tx,
      ctx,
      matter.id,
    );
    if (!freshMatter || !(await assertMatterAccessibleInTx(tx, ctx, freshMatter, actorCtx))) {
      errorOut = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      return;
    }
    rv = freshMatter.rowVersion ?? rv;
    const revRepo = getEstimateRevisionRepository();
    const target = await revRepo.getRevisionByIdInTx(
      ctx,
      tx,
      input.expectedRevisionId,
      { forUpdate: true },
    );
    if (!target || target.matterId !== freshMatter.id) {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'This estimate revision has changed. Please refresh and try again.',
      };
      return;
    }
    if (target.status === 'pending_client_agreement') {
      if (input.decision === 'accepted') {
        const capCheck = await validateCfaDbaForRevision({
          ctx,
          matter: freshMatter,
          workBasis: target.workBasis,
          tenantConfig,
        });
        if (!capCheck.ok) {
          errorOut = capCheck;
          return;
        }
        const allRevs = await revRepo.listRevisionsForMatterInTx(ctx, tx, freshMatter.id);
        const currentActive = allRevs.find((r) => r.status === 'active') ?? null;
        // Supersede BEFORE activating so uq_matter_estimate_revisions_one_active never collides.
        if (currentActive) {
          await revRepo.supersedeActiveRevisionInTx(ctx, tx, {
            revisionId: currentActive.id,
            supersededByRevisionId: target.id,
          });
        }
        updatedRev = await revRepo.recordClientDecisionOnPendingInTx(ctx, tx, {
          revisionId: target.id,
          accepted: true,
          respondedAtIso,
          note: noteTrimmed,
        });
        const signOff: PartnerCostSignOffRecord | null | undefined =
          updatedRev.approvalStatus === 'approved' && updatedRev.approvedById
            ? {
                byId: updatedRev.approvedById,
                byName:
                  personDisplayName(
                    actorCtx.allPeople.find((p) => p.id === updatedRev!.approvedById) ??
                      actorCtx.actor!,
                  ) || updatedRev.approvedById,
                at: updatedRev.approvedAt ?? auditNowIso,
                note: updatedRev.approvalNote ?? '',
                signedOffEstimateGbp: bigIntPenceToGbp(
                  updatedRev.feeEstimateExVatPence ?? updatedRev.agreedCapExVatPence,
                ),
              }
            : null;
        rv = await syncMatterActiveRevisionMirrorInTx(tx, ctx, {
          matter: freshMatter,
          revision: updatedRev,
          signOffRecord: signOff,
          bumpRowVersion: true,
        });
      } else {
        updatedRev = await revRepo.recordClientDecisionOnPendingInTx(ctx, tx, {
          revisionId: target.id,
          accepted: false,
          respondedAtIso,
          note: noteTrimmed,
        });
        const rvRes = await tx.query<{ row_version: number | string }>(
          'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
          [ctx.tenantId, freshMatter.id],
        );
        rv = Number(rvRes.rows[0]?.row_version ?? rv + 1);
      }
    } else if (target.status === 'active') {
      // R1220: Refusal on an active estimate records the refusal and leaves the figure in place.
      updatedRev = await revRepo.recordClientResponseOnActiveInTx(ctx, tx, {
        revisionId: target.id,
        status: input.decision,
        respondedAtIso,
        note: noteTrimmed,
      });
      const rvRes = await tx.query<{ row_version: number | string }>(
        'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
        [ctx.tenantId, freshMatter.id],
      );
      rv = Number(rvRes.rows[0]?.row_version ?? rv + 1);
    } else {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'Client response can only be recorded on an active or waiting estimate.',
      };
      return;
    }

    await getAuditRepository().appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: freshMatter.id,
        action: 'update',
        field: 'estimate_client_response',
        oldValue: target.clientAcceptanceStatus,
        newValue: `v${updatedRev.versionNumber};client=${input.decision}`,
        byId,
        at: auditNowIso,
      },
    ]);
  });

  if (errorOut) return errorOut;
  const finalRev = updatedRev!;
  return {
    ok: true,
    revisionId: finalRev.id,
    status: finalRev.status,
    versionNumber: finalRev.versionNumber,
    rowVersion: rv,
    pendingApproval: false,
    pendingClientAgreement: false,
    awaitingClientConfirmation: false,
  };
}

export async function withdrawMatterEstimateRevisionRecord(
  input: {
    readonly matterId: string;
    readonly expectedRevisionId: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<EstimateActionResult> {
  const ctx = tryResolveEstimateTenantContext(options?.tenantCtx, byId);
  if (!ctx || !byId?.trim()) {
    return buildActionDenied('UNAUTHENTICATED', 'Authentication required.');
  }
  const tenantConfig = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const actorCtx = await resolveActorContext(ctx, byId, tenantConfig);
  if (!actorCtx.canEditMatter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    input.matterId,
    { viewerId: byId, hasRestrictedMatterAccess: actorCtx.hasRestrictedMatterAccess },
  );
  if (!(await assertMatterAccessible(ctx, matter, actorCtx)) || !matter) {
    return { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
  }
  const nowIso = new Date().toISOString();
  let errorOut: EstimateActionFailure | null = null;
  let withdrawn: MatterEstimateRevisionRecord | null = null;
  let rv = matter.rowVersion ?? 1;

  await getMatterRepository().withTenantTransaction(ctx, async (tx) => {
    const freshMatter = await getMatterRepository().lockAndGetMatterByIdInTx<Matter>(
      tx,
      ctx,
      matter.id,
    );
    if (!freshMatter || !(await assertMatterAccessibleInTx(tx, ctx, freshMatter, actorCtx))) {
      errorOut = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      return;
    }
    const revRepo = getEstimateRevisionRepository();
    const target = await revRepo.getRevisionByIdInTx(
      ctx,
      tx,
      input.expectedRevisionId,
      { forUpdate: true },
    );
    if (
      !target ||
      target.matterId !== freshMatter.id ||
      (target.status !== 'pending_approval' &&
        target.status !== 'pending_client_agreement')
    ) {
      errorOut = {
        ok: false,
        code: ESTIMATE_REVISION_CONFLICT_CODE,
        error: 'Only a waiting estimate revision can be withdrawn.',
      };
      return;
    }
    withdrawn = await revRepo.withdrawWaitingRevisionInTx(ctx, tx, target.id);
    const rvRes = await tx.query<{ row_version: number | string }>(
      'UPDATE public.matters SET row_version = row_version + 1, updated_at = NOW() WHERE tenant_id = $1 AND id = $2 RETURNING row_version',
      [ctx.tenantId, freshMatter.id],
    );
    rv = Number(rvRes.rows[0]?.row_version ?? rv + 1);
    await getAuditRepository().appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'matter',
        recordId: freshMatter.id,
        action: 'update',
        field: 'estimate_revision_withdrawn',
        oldValue: target.status,
        newValue: `v${withdrawn.versionNumber};status=withdrawn`,
        byId,
        at: nowIso,
      },
    ]);
  });

  if (errorOut) return errorOut;
  const finalRev = withdrawn!;
  return {
    ok: true,
    revisionId: finalRev.id,
    status: finalRev.status,
    versionNumber: finalRev.versionNumber,
    rowVersion: rv,
    pendingApproval: false,
    pendingClientAgreement: false,
    awaitingClientConfirmation: false,
  };
}
