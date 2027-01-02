export type MatterEstimateWorkBasis =
  | 'hourly_rates'
  | 'fixed_fee'
  | 'capped'
  | 'conditional_fee_agreement'
  | 'damages_based_agreement';

const VALID_WORK_BASES = new Set<string>([
  'hourly_rates',
  'fixed_fee',
  'capped',
  'conditional_fee_agreement',
  'damages_based_agreement',
]);

/**
 * Shared non-draft check (`R1226`): a matter is non-draft when its matter number
 * is non-empty after trimming and does not start with `DRAFT` (case-insensitive).
 * Must match the SQL predicate in migration `0038_matter_estimate_revisions_expand`.
 */
export function isNonDraftMatterNumber(
  matterNumber: string | null | undefined,
): boolean {
  const trimmed = (matterNumber ?? '').trim();
  if (!trimmed) return false;
  return !trimmed.toUpperCase().startsWith('DRAFT');
}

export function normalizeStoredWorkBasis(
  raw: string | null | undefined,
): MatterEstimateWorkBasis | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  return VALID_WORK_BASES.has(trimmed)
    ? (trimmed as MatterEstimateWorkBasis)
    : null;
}

/**
 * Resolves a matter's effective fee basis (`R1219`):
 * 1. Uses stored `work_basis` when valid and non-empty.
 * 2. Otherwise maps stable `billingBasisId` values (never display labels),
 *    matching `mapBillingBasisLabelToWorkBasis` including treating an hourly
 *    matter with a positive agreed cap as `'capped'`.
 */
export function resolveEffectiveWorkBasis(input: {
  readonly storedWorkBasis?: string | null;
  readonly billingBasisId?: string | null;
  readonly agreedCapExVatPence?: bigint | null;
}): MatterEstimateWorkBasis {
  const stored = normalizeStoredWorkBasis(input.storedWorkBasis);
  if (stored) return stored;

  const billingId = (input.billingBasisId ?? '').trim();
  if (billingId === 'billing_basis.conditional_fee_cfa') {
    return 'conditional_fee_agreement';
  }
  if (billingId === 'billing_basis.damages_based_agreement_dba') {
    return 'damages_based_agreement';
  }
  if (billingId === 'billing_basis.fixed_fee') {
    return 'fixed_fee';
  }
  if (billingId === 'billing_basis.capped_fee') {
    return 'capped';
  }
  if (
    input.agreedCapExVatPence !== null &&
    input.agreedCapExVatPence !== undefined &&
    input.agreedCapExVatPence > BigInt(0)
  ) {
    return 'capped';
  }
  return 'hourly_rates';
}

/**
 * Authoritative ex-VAT legal fee budget (`R1219`, ADR 0047 §2.3):
 * uses `agreedCapExVatPence` when the effective basis is `'capped'` (or when
 * `feeEstimateExVatPence` is null), else `feeEstimateExVatPence`.
 */
export function resolveAuthoritativeBudgetExVatPence(input: {
  readonly storedWorkBasis?: string | null;
  readonly billingBasisId?: string | null;
  readonly feeEstimateExVatPence?: bigint | null;
  readonly agreedCapExVatPence?: bigint | null;
}): {
  readonly effectiveWorkBasis: MatterEstimateWorkBasis;
  readonly budgetExVatPence: bigint | null;
} {
  const effectiveWorkBasis = resolveEffectiveWorkBasis({
    storedWorkBasis: input.storedWorkBasis,
    billingBasisId: input.billingBasisId,
    agreedCapExVatPence: input.agreedCapExVatPence,
  });
  const est = input.feeEstimateExVatPence ?? null;
  const cap = input.agreedCapExVatPence ?? null;

  if (effectiveWorkBasis === 'capped') {
    return {
      effectiveWorkBasis,
      budgetExVatPence: cap ?? est,
    };
  }
  return {
    effectiveWorkBasis,
    budgetExVatPence: est ?? cap,
  };
}

/**
 * Returns unclipped ratio `used / budget`, or `null` when budget is missing or `<= 0`
 * (never `Infinity`, `NaN`, or misleading `0%`, `R1154`).
 */
export function computeEstimateUsedPct(
  usedExVatPence: bigint | null | undefined,
  budgetExVatPence: bigint | null | undefined,
): number | null {
  if (
    budgetExVatPence === null ||
    budgetExVatPence === undefined ||
    budgetExVatPence <= BigInt(0)
  ) {
    return null;
  }
  if (usedExVatPence === null || usedExVatPence === undefined) {
    return 0;
  }
  return Number(usedExVatPence) / Number(budgetExVatPence);
}

export interface ClientAgreementCandidate {
  readonly storedWorkBasis?: string | null;
  readonly billingBasisId?: string | null;
  readonly feeEstimateExVatPence?: bigint | null;
  readonly agreedCapExVatPence?: bigint | null;
}

function resolveCapOrFixedLimitPence(
  effectiveBasis: MatterEstimateWorkBasis,
  input: ClientAgreementCandidate,
): bigint | null {
  if (effectiveBasis === 'capped') {
    return input.agreedCapExVatPence ?? null;
  }
  if (effectiveBasis === 'fixed_fee') {
    return input.agreedCapExVatPence ?? input.feeEstimateExVatPence ?? null;
  }
  return null;
}

/**
 * Product-owner-approved client-agreement table (`R1220`, 2 January 2027):
 * - First version on a matter: never waits for the client (covered by engagement letter).
 * - New estimate with cap & basis unchanged: straight away.
 * - Lower cap or lower fixed fee: straight away.
 * - First cap or fixed fee on a matter with only an estimate: straight away if <= current budget, else waits.
 * - Higher cap or higher fixed fee: waits.
 * - Removing a cap or fixed fee, or changing to a basis without that limit: waits.
 * Disbursements and VAT never affect this decision.
 */
export function doesRevisionRequireClientAgreement(input: {
  readonly isFirstVersion: boolean;
  readonly current: ClientAgreementCandidate | null;
  readonly next: ClientAgreementCandidate;
}): boolean {
  if (input.isFirstVersion || !input.current) {
    return false;
  }
  const prevResolved = resolveAuthoritativeBudgetExVatPence(input.current);
  const nextResolved = resolveAuthoritativeBudgetExVatPence(input.next);

  const prevLimit = resolveCapOrFixedLimitPence(
    prevResolved.effectiveWorkBasis,
    input.current,
  );
  const nextLimit = resolveCapOrFixedLimitPence(
    nextResolved.effectiveWorkBasis,
    input.next,
  );

  if (prevLimit !== null && nextLimit === null) {
    return true;
  }
  if (prevLimit === null && nextLimit !== null) {
    if (prevResolved.budgetExVatPence === null) {
      return true;
    }
    return nextLimit > prevResolved.budgetExVatPence;
  }
  if (prevLimit !== null && nextLimit !== null) {
    return nextLimit > prevLimit;
  }
  return false;
}
