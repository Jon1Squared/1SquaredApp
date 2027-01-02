export interface PmsEstimateRowForComparison {
  readonly estimateId: string;
  readonly dateGiven: string;
  readonly feesEstimatePence: bigint | null;
  readonly acceptedByClient: 'Yes' | 'No' | 'Pending' | string | null | undefined;
}

export type EstimateComparisonStatus =
  | 'no_pms_link'
  | 'no_onesquared_estimate'
  | 'no_pms_estimate'
  | 'matched'
  | 'differs';

export interface EstimateComparisonResult {
  readonly status: EstimateComparisonStatus;
  readonly oneSquaredBudgetExVatPence: bigint | null;
  readonly pmsAcceptedEstimateExVatPence: bigint | null;
  readonly pmsAcceptedEstimateId: string | null;
  readonly pmsAcceptedEstimateDate: string | null;
  readonly deltaPence: bigint | null;
  readonly hasPendingPmsEstimate: boolean;
  readonly hasDeclinedPmsEstimate: boolean;
  readonly unacceptedPmsEstimateNotice: string | null;
  readonly isPmsStale: boolean;
  readonly staleReason: 'as_at_age' | 'revision_newer_than_import' | null;
  readonly pmsAsAtDate: string | null;
}

function compareEstimateRowsDesc(
  a: PmsEstimateRowForComparison,
  b: PmsEstimateRowForComparison,
): number {
  const dateCmp = (b.dateGiven ?? '').localeCompare(a.dateGiven ?? '');
  if (dateCmp !== 0) return dateCmp;
  return (b.estimateId ?? '').localeCompare(a.estimateId ?? '');
}

/**
 * Compares 1Squared's active ex-VAT budget in exact integer pence against the
 * latest **accepted** (`accepted_by_client === 'Yes'`) PMS estimate (`R1225`, ADR 0047 §2.6).
 * Unaccepted (`'Pending'` / `'No'`) rows are surfaced as notices rather than used as the comparison baseline.
 */
export function compareOneSquaredAndPmsEstimates(input: {
  readonly hasPmsLink: boolean;
  readonly oneSquaredBudgetExVatPence: bigint | null;
  readonly activeRevisionRecordedAtIso?: string | null;
  readonly pmsFeeEstimates?: readonly PmsEstimateRowForComparison[];
  readonly pmsMatterFallbackEstimatePence?: bigint | null;
  readonly pmsAsAtDate?: string | null;
  readonly pmsImportedAtIso?: string | null;
  readonly pmsStaleWarningDays?: number;
  readonly nowIso?: string;
}): EstimateComparisonResult {
  const staleDays =
    typeof input.pmsStaleWarningDays === 'number' &&
    Number.isFinite(input.pmsStaleWarningDays) &&
    input.pmsStaleWarningDays >= 1
      ? Math.floor(input.pmsStaleWarningDays)
      : 7;

  const pmsAsAtDate = input.pmsAsAtDate?.trim() || null;
  let isPmsStale = false;
  let staleReason: 'as_at_age' | 'revision_newer_than_import' | null = null;

  if (input.hasPmsLink) {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    if (pmsAsAtDate && Number.isFinite(nowMs)) {
      const asAtMs = Date.parse(`${pmsAsAtDate}T00:00:00Z`);
      if (Number.isFinite(asAtMs)) {
        const ageDays = (nowMs - asAtMs) / (24 * 60 * 60 * 1000);
        if (ageDays > staleDays) {
          isPmsStale = true;
          staleReason = 'as_at_age';
        }
      }
    }
    if (!isPmsStale && input.activeRevisionRecordedAtIso && input.pmsImportedAtIso) {
      const revMs = Date.parse(input.activeRevisionRecordedAtIso);
      const impMs = Date.parse(input.pmsImportedAtIso);
      if (Number.isFinite(revMs) && Number.isFinite(impMs) && revMs > impMs) {
        isPmsStale = true;
        staleReason = 'revision_newer_than_import';
      }
    }
  }

  if (!input.hasPmsLink) {
    return {
      status: 'no_pms_link',
      oneSquaredBudgetExVatPence: input.oneSquaredBudgetExVatPence,
      pmsAcceptedEstimateExVatPence: null,
      pmsAcceptedEstimateId: null,
      pmsAcceptedEstimateDate: null,
      deltaPence: null,
      hasPendingPmsEstimate: false,
      hasDeclinedPmsEstimate: false,
      unacceptedPmsEstimateNotice: null,
      isPmsStale: false,
      staleReason: null,
      pmsAsAtDate: null,
    };
  }

  const rows = [...(input.pmsFeeEstimates ?? [])].sort(compareEstimateRowsDesc);
  const hasPendingPmsEstimate = rows.some((r) => r.acceptedByClient === 'Pending');
  const hasDeclinedPmsEstimate = rows.some((r) => r.acceptedByClient === 'No');
  const unacceptedPmsEstimateNotice = hasPendingPmsEstimate
    ? 'The PMS shows an estimate revision awaiting client agreement.'
    : hasDeclinedPmsEstimate
      ? 'The PMS includes an estimate declined by the client.'
      : null;

  const latestAccepted = rows.find(
    (r) =>
      r.acceptedByClient === 'Yes' &&
      r.feesEstimatePence !== null &&
      r.feesEstimatePence > BigInt(0),
  );
  const pmsAcceptedPence =
    latestAccepted?.feesEstimatePence ??
    (input.pmsMatterFallbackEstimatePence !== null &&
    input.pmsMatterFallbackEstimatePence !== undefined &&
    input.pmsMatterFallbackEstimatePence > BigInt(0)
      ? input.pmsMatterFallbackEstimatePence
      : null);

  if (input.oneSquaredBudgetExVatPence === null) {
    return {
      status: 'no_onesquared_estimate',
      oneSquaredBudgetExVatPence: null,
      pmsAcceptedEstimateExVatPence: pmsAcceptedPence,
      pmsAcceptedEstimateId: latestAccepted?.estimateId ?? null,
      pmsAcceptedEstimateDate: latestAccepted?.dateGiven ?? null,
      deltaPence: null,
      hasPendingPmsEstimate,
      hasDeclinedPmsEstimate,
      unacceptedPmsEstimateNotice,
      isPmsStale,
      staleReason,
      pmsAsAtDate,
    };
  }

  if (pmsAcceptedPence === null) {
    return {
      status: 'no_pms_estimate',
      oneSquaredBudgetExVatPence: input.oneSquaredBudgetExVatPence,
      pmsAcceptedEstimateExVatPence: null,
      pmsAcceptedEstimateId: null,
      pmsAcceptedEstimateDate: null,
      deltaPence: null,
      hasPendingPmsEstimate,
      hasDeclinedPmsEstimate,
      unacceptedPmsEstimateNotice,
      isPmsStale,
      staleReason,
      pmsAsAtDate,
    };
  }

  const deltaPence = input.oneSquaredBudgetExVatPence - pmsAcceptedPence;
  return {
    status: deltaPence === BigInt(0) ? 'matched' : 'differs',
    oneSquaredBudgetExVatPence: input.oneSquaredBudgetExVatPence,
    pmsAcceptedEstimateExVatPence: pmsAcceptedPence,
    pmsAcceptedEstimateId: latestAccepted?.estimateId ?? null,
    pmsAcceptedEstimateDate: latestAccepted?.dateGiven ?? null,
    deltaPence,
    hasPendingPmsEstimate,
    hasDeclinedPmsEstimate,
    unacceptedPmsEstimateNotice,
    isPmsStale,
    staleReason,
    pmsAsAtDate,
  };
}
