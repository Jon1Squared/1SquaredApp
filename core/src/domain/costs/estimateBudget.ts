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
 * Maps a canonical `MatterEstimateWorkBasis` to its stable `billing_basis.*` choice ID (`R1230c`).
 * Never uses display labels.
 */
export function mapEffectiveWorkBasisToBillingBasisId(
  workBasis: MatterEstimateWorkBasis,
): string {
  switch (workBasis) {
    case 'conditional_fee_agreement':
      return 'billing_basis.conditional_fee_cfa';
    case 'damages_based_agreement':
      return 'billing_basis.damages_based_agreement_dba';
    case 'fixed_fee':
      return 'billing_basis.fixed_fee';
    case 'capped':
      return 'billing_basis.capped_fee';
    case 'hourly_rates':
    default:
      return 'billing_basis.hourly_rate';
  }
}

const SENT_ENGAGEMENT_LETTER_STATUSES = new Set([
  'sent',
  'sent to client',
  'signed',
  'signed & returned',
]);

/**
 * Returns `true` when the engagement / client-care letter has already been sent or signed (`R1235`).
 */
export function isEngagementLetterSent(matter: {
  readonly engagementLetterStatus?: string | null;
  readonly engagementLetterSentAt?: string | null;
  readonly engagementLetterSignedAt?: string | null;
}): boolean {
  if ((matter.engagementLetterSentAt ?? '').trim()) return true;
  if ((matter.engagementLetterSignedAt ?? '').trim()) return true;
  const status = (matter.engagementLetterStatus ?? '').trim().toLowerCase();
  return SENT_ENGAGEMENT_LETTER_STATUSES.has(status);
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
 * Product-owner-approved client-agreement table (`R1220`, `R1231`, `R1235`):
 * - Pre-opening while engagement letter has NOT been sent: never waits for the client (`R1235`).
 * - First version on a matter: never waits for the client (covered by engagement letter).
 * - Fixed-fee -> fixed-fee: waits if EITHER the estimate OR the agreed fixed fee goes up (`R1231`).
 * - New estimate with cap & basis unchanged (capped / hourly): straight away.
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
  readonly matterOpened?: boolean;
  readonly engagementLetterSent?: boolean;
}): boolean {
  if (input.isFirstVersion || !input.current) {
    return false;
  }
  if (input.matterOpened === false && input.engagementLetterSent === false) {
    return false;
  }
  const prevResolved = resolveAuthoritativeBudgetExVatPence(input.current);
  const nextResolved = resolveAuthoritativeBudgetExVatPence(input.next);

  // R1231: On a fixed-fee matter, wait for the client if EITHER estimate OR agreed fixed fee goes up.
  if (
    prevResolved.effectiveWorkBasis === 'fixed_fee' &&
    nextResolved.effectiveWorkBasis === 'fixed_fee'
  ) {
    const prevEst = input.current.feeEstimateExVatPence ?? null;
    const nextEst = input.next.feeEstimateExVatPence ?? null;
    const prevCap = input.current.agreedCapExVatPence ?? null;
    const nextCap = input.next.agreedCapExVatPence ?? null;
    const estIncreased =
      nextEst !== null &&
      (prevEst !== null
        ? nextEst > prevEst
        : prevCap !== null
          ? nextEst > prevCap
          : false);
    const capIncreased =
      nextCap !== null &&
      (prevCap !== null
        ? nextCap > prevCap
        : prevEst !== null
          ? nextCap > prevEst
          : false);
    if (estIncreased || capIncreased) {
      return true;
    }
    return false;
  }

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
