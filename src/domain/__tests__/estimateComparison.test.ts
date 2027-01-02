import { describe, expect, it } from 'vitest';
import {
  compareOneSquaredAndPmsEstimates,
  computeEstimateUsedPct,
  doesRevisionRequireClientAgreement,
  isEngagementLetterSent,
  isNonDraftMatterNumber,
  mapEffectiveWorkBasisToBillingBasisId,
  resolveAuthoritativeBudgetExVatPence,
  resolveEffectiveWorkBasis,
} from '@platform/core';

describe('S2-07: estimateBudget & estimateComparison helpers (R1219, R1220, R1225, R1226)', () => {
  it('identifies non-draft matter numbers consistently (R1226)', () => {
    expect(isNonDraftMatterNumber(null)).toBe(false);
    expect(isNonDraftMatterNumber('   ')).toBe(false);
    expect(isNonDraftMatterNumber('DRAFT')).toBe(false);
    expect(isNonDraftMatterNumber('draft-001')).toBe(false);
    expect(isNonDraftMatterNumber('  PEN001-0004  ')).toBe(true);
    expect(isNonDraftMatterNumber('SEV001-0009')).toBe(true);
  });

  it('resolves effective basis and authoritative budget on capped, fixed-fee, and hourly-with-cap matters (R1219)', () => {
    // Capped matter M-000003: est £145k, cap £160k -> capped, budget £160k
    expect(
      resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: null,
        billingBasisId: 'billing_basis.capped_fee',
        feeEstimateExVatPence: BigInt(14500000),
        agreedCapExVatPence: BigInt(16000000),
      }),
    ).toEqual({ effectiveWorkBasis: 'capped', budgetExVatPence: BigInt(16000000) });

    // Saving the form later fills in storedWorkBasis='capped' -> budget must not move
    expect(
      resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: 'capped',
        billingBasisId: 'billing_basis.capped_fee',
        feeEstimateExVatPence: BigInt(14500000),
        agreedCapExVatPence: BigInt(16000000),
      }),
    ).toEqual({ effectiveWorkBasis: 'capped', budgetExVatPence: BigInt(16000000) });

    // Fixed-fee matter M-000001: est £8.5k, cap £9k -> fixed_fee, budget £8.5k
    expect(
      resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: null,
        billingBasisId: 'billing_basis.fixed_fee',
        feeEstimateExVatPence: BigInt(850000),
        agreedCapExVatPence: BigInt(900000),
      }),
    ).toEqual({ effectiveWorkBasis: 'fixed_fee', budgetExVatPence: BigInt(850000) });

    // Hourly matter with cap M-000005: est £185k, cap £210k -> capped, budget £210k
    expect(
      resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: null,
        billingBasisId: 'billing_basis.hourly_rate',
        feeEstimateExVatPence: BigInt(18500000),
        agreedCapExVatPence: BigInt(21000000),
      }),
    ).toEqual({ effectiveWorkBasis: 'capped', budgetExVatPence: BigInt(21000000) });

    // CFA / DBA by stable ID
    expect(
      resolveEffectiveWorkBasis({
        storedWorkBasis: null,
        billingBasisId: 'billing_basis.conditional_fee_cfa',
      }),
    ).toBe('conditional_fee_agreement');
    expect(
      resolveEffectiveWorkBasis({
        storedWorkBasis: null,
        billingBasisId: 'billing_basis.damages_based_agreement_dba',
      }),
    ).toBe('damages_based_agreement');
  });

  it('returns null (not Infinity/NaN/0%) for missing or zero budgets (R1154)', () => {
    expect(computeEstimateUsedPct(BigInt(100000), null)).toBeNull();
    expect(computeEstimateUsedPct(BigInt(100000), BigInt(0))).toBeNull();
    expect(computeEstimateUsedPct(BigInt(100000), BigInt(-50))).toBeNull();
    expect(computeEstimateUsedPct(BigInt(120000), BigInt(100000))).toBeCloseTo(1.2, 6);
    expect(computeEstimateUsedPct(BigInt(0), BigInt(100000))).toBe(0);
  });

  it('enforces every row of the R1220 client-agreement table', () => {
    // 1. First version never waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: true,
        current: null,
        next: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(500000), agreedCapExVatPence: BigInt(500000) },
      }),
    ).toBe(false);

    // 2. New estimate with cap & basis unchanged -> straight away
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(1000000) },
        next: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(950000), agreedCapExVatPence: BigInt(1000000) },
      }),
    ).toBe(false);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: null },
        next: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(1200000), agreedCapExVatPence: null },
      }),
    ).toBe(false);

    // 3. Lower cap or lower fixed fee -> straight away
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(1000000) },
        next: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(900000) },
      }),
    ).toBe(false);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(500000), agreedCapExVatPence: BigInt(500000) },
        next: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(450000), agreedCapExVatPence: BigInt(450000) },
      }),
    ).toBe(false);

    // 4. First cap/fixed fee on estimate-only matter: <= current budget straight away, > waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(1000000), agreedCapExVatPence: null },
        next: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(1000000), agreedCapExVatPence: BigInt(1000000) },
      }),
    ).toBe(false);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(1000000), agreedCapExVatPence: null },
        next: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(1000000), agreedCapExVatPence: BigInt(1200000) },
      }),
    ).toBe(true);

    // 5. Higher cap or higher fixed fee -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(1000000) },
        next: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(1100000) },
      }),
    ).toBe(true);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(500000), agreedCapExVatPence: BigInt(500000) },
        next: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(550000), agreedCapExVatPence: BigInt(550000) },
      }),
    ).toBe(true);

    // 6. Removing cap/fixed fee or switching to hourly -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'capped', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: BigInt(1000000) },
        next: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(800000), agreedCapExVatPence: null },
      }),
    ).toBe(true);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: { storedWorkBasis: 'fixed_fee', feeEstimateExVatPence: BigInt(500000), agreedCapExVatPence: BigInt(500000) },
        next: { storedWorkBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(500000), agreedCapExVatPence: null },
      }),
    ).toBe(true);
  });

  it('requires client agreement when either estimate or agreed fixed fee rises on a fixed-fee matter (R1231)', () => {
    const base = {
      storedWorkBasis: 'fixed_fee',
      billingBasisId: 'billing_basis.fixed_fee',
      feeEstimateExVatPence: BigInt(850000),
      agreedCapExVatPence: BigInt(900000),
    };
    // Raise estimate alone (£8,500 -> £20,000, cap unchanged at £9,000) -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(2000000) },
      }),
    ).toBe(true);
    // Raise agreed fixed fee alone (£9,000 -> £12,000, estimate unchanged at £8,500) -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, agreedCapExVatPence: BigInt(1200000) },
      }),
    ).toBe(true);
    // Raise both -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(1500000), agreedCapExVatPence: BigInt(1600000) },
      }),
    ).toBe(true);
    // Lower estimate alone -> straight away
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(700000) },
      }),
    ).toBe(false);
    // Lower agreed fixed fee alone -> straight away
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, agreedCapExVatPence: BigInt(800000) },
      }),
    ).toBe(false);
    // Lower both -> straight away
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(700000), agreedCapExVatPence: BigInt(750000) },
      }),
    ).toBe(false);

    // R1230c: stable billingBasisId mapping
    expect(mapEffectiveWorkBasisToBillingBasisId('hourly_rates')).toBe('billing_basis.hourly_rate');
    expect(mapEffectiveWorkBasisToBillingBasisId('fixed_fee')).toBe('billing_basis.fixed_fee');
    expect(mapEffectiveWorkBasisToBillingBasisId('capped')).toBe('billing_basis.capped_fee');
    expect(mapEffectiveWorkBasisToBillingBasisId('conditional_fee_agreement')).toBe('billing_basis.conditional_fee_cfa');
    expect(mapEffectiveWorkBasisToBillingBasisId('damages_based_agreement')).toBe('billing_basis.damages_based_agreement_dba');

    // R1235: pre-opening while engagement letter unsent skips client agreement; once sent or opened, R1220 applies
    expect(isEngagementLetterSent({ engagementLetterStatus: 'Drafting', engagementLetterSentAt: null })).toBe(false);
    expect(isEngagementLetterSent({ engagementLetterStatus: 'Sent', engagementLetterSentAt: null })).toBe(true);
    expect(isEngagementLetterSent({ engagementLetterStatus: 'Drafting', engagementLetterSentAt: '2027-01-01' })).toBe(true);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        matterOpened: false,
        engagementLetterSent: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(2000000) },
      }),
    ).toBe(false);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        matterOpened: false,
        engagementLetterSent: true,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(2000000) },
      }),
    ).toBe(true);
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        matterOpened: true,
        engagementLetterSent: false,
        current: base,
        next: { ...base, feeEstimateExVatPence: BigInt(2000000) },
      }),
    ).toBe(true);
  });

  it('compares exact integer pence against latest accepted PMS estimate and detects staleness (R1225)', () => {
    const res = compareOneSquaredAndPmsEstimates({
      hasPmsLink: true,
      oneSquaredBudgetExVatPence: BigInt(6000000),
      activeRevisionRecordedAtIso: '2027-01-02T10:00:00.000Z',
      pmsFeeEstimates: [
        { estimateId: 'E0010', dateGiven: '2026-10-01', feesEstimatePence: BigInt(6000000), acceptedByClient: 'Yes' },
        { estimateId: 'E0011', dateGiven: '2026-11-01', feesEstimatePence: BigInt(7200000), acceptedByClient: 'Pending' },
      ],
      pmsAsAtDate: '2026-12-01',
      pmsImportedAtIso: '2026-12-02T00:00:00.000Z',
      pmsStaleWarningDays: 7,
      nowIso: '2027-01-02T12:00:00.000Z',
    });
    expect(res.status).toBe('matched');
    expect(res.pmsAcceptedEstimateId).toBe('E0010');
    expect(res.deltaPence).toBe(BigInt(0));
    expect(res.hasPendingPmsEstimate).toBe(true);
    expect(res.isPmsStale).toBe(true);
    expect(res.staleReason).toBe('as_at_age');

    const noLink = compareOneSquaredAndPmsEstimates({
      hasPmsLink: false,
      oneSquaredBudgetExVatPence: BigInt(500000),
    });
    expect(noLink.status).toBe('no_pms_link');

    const noEst = compareOneSquaredAndPmsEstimates({
      hasPmsLink: true,
      oneSquaredBudgetExVatPence: null,
      pmsFeeEstimates: [
        { estimateId: 'E0001', dateGiven: '2026-12-30', feesEstimatePence: BigInt(250000), acceptedByClient: 'Yes' },
      ],
      pmsAsAtDate: '2026-12-30',
      nowIso: '2027-01-02T12:00:00.000Z',
    });
    expect(noEst.status).toBe('no_onesquared_estimate');
    expect(noEst.pmsAcceptedEstimateExVatPence).toBe(BigInt(250000));
    expect(noEst.isPmsStale).toBe(false);
  });
});
