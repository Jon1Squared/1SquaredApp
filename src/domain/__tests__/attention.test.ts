import { describe, expect, it } from 'vitest';
import type { MinorUnits } from '@platform/core-api';
import { attentionList } from '../attention';
import type { ChoiceValue, Matter } from '../types';
import type { PmsMatterFinancials } from '@/pms/types';

const p = (n: number): MinorUnits => n as MinorUnits;

const ACTIVE_RECORD_STATUS: ChoiceValue = {
  id: 'record_status.active',
  listKey: 'record_status',
  label: 'Active',
  sortOrder: 1,
  active: true,
  systemKey: 'active',
};

function makeMatter(id: string): Matter {
  return {
    id,
    recordType: 'matter',
    matterNumber: `MAT-${id}`,
    title: `Matter ${id}`,
    clientId: 'O-000001',
    practiceAreaId: 'work_type.corporate_and_commercial',
    workTypeSubcategoryId: 'work_type.corporate_and_commercial_commercial_contracts',
    matterStatusId: 'matter_status.active',
    recordStatusId: 'record_status.active',
    responsiblePartnerId: 'P-000001',
    supervisingPartnerId: 'P-000001',
    leadFeeEarnerId: 'P-000002',
    teamMemberIds: ['P-000001', 'P-000002'],
    isRestrictedMatter: false,
    restrictedAccessUserIds: [],
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-01T09:00:00.000Z',
    createdById: 'P-000001',
    updatedById: 'P-000001',
    rowVersion: 1,
  };
}

function makePmsFinancials(overrides: Partial<PmsMatterFinancials> = {}): PmsMatterFinancials {
  return {
    matter_code: 'PEN-001',
    client_code: 'CLI-001',
    client_name: 'Pembroke Vaughan Test Client Ltd',
    matter_description: 'Minor-unit threshold check',
    work_type: 'Commercial Contracts',
    practice_area: 'Corporate & Commercial',
    responsible_partner_id: 'P-000001',
    responsible_partner_name: 'Patrick Partner',
    fee_earner_id: 'P-000002',
    fee_earner_name: 'Fiona Fee-Earner',
    billing_basis: 'Hourly Rate',
    fixed_fee_amount: 0,
    fixed_fee_amount_pence: p(0),
    estimate_alert_pct: 0.8,
    date_opened: '2026-09-01',
    date_closed: null,
    status: 'Open',
    billing_frequency: 'Monthly',
    client_reference: '',
    third_party_payer: '',
    fee_estimate: 0,
    fee_estimate_pence: p(0),
    time_value_recorded: 0,
    time_value_recorded_pence: p(0),
    unbilled_wip: 0,
    unbilled_wip_pence: p(0),
    fees_billed: 0,
    fees_billed_pence: p(0),
    disbursements_billed: 0,
    disbursements_billed_pence: p(0),
    total_invoiced_inc_vat: 0,
    total_invoiced_inc_vat_pence: p(0),
    total_paid: 0,
    total_paid_pence: p(0),
    outstanding_debt: 0,
    outstanding_debt_pence: p(0),
    unbilled_disbursements: 0,
    unbilled_disbursements_pence: p(0),
    estimate_used_pct: 0,
    written_off: 0,
    written_off_pence: p(0),
    client_account_balance: 0,
    client_account_balance_pence: p(0),
    has_pending_estimate_revision: false,
    oldest_unbilled_wip_days: null,
    max_invoice_days_past_due: null,
    ...overrides,
  };
}

describe('attentionList integer minor-unit PMS thresholds (R981)', () => {
  const today = new Date('2026-10-16T10:00:00.000Z');
  const values = [ACTIVE_RECORD_STATUS];

  it('triggers pms_capped_fee_exceeded at +1p over cap (100001p vs 100000p) and not at equality (100000p)', () => {
    const matterOver = makeMatter('M-CAP-OVER');
    const matterEqual = makeMatter('M-CAP-EQUAL');
    const matterFallback = makeMatter('M-CAP-FALLBACK');

    const items = attentionList([], values, today, {
      userId: 'P-000002',
      matters: [matterOver, matterEqual, matterFallback],
      canViewFinance: true,
      pmsSummaryByMatterId: {
        [matterOver.id]: makePmsFinancials({
          billing_basis: 'Capped Fee',
          fixed_fee_amount: 1000,
          fixed_fee_amount_pence: p(100000),
          time_value_recorded: 1000.01,
          time_value_recorded_pence: p(100001),
        }),
        [matterEqual.id]: makePmsFinancials({
          billing_basis: 'Capped Fee',
          fixed_fee_amount: 1000,
          fixed_fee_amount_pence: p(100000),
          // Authoritative integer pence (100000p == 100000p) prevents false positive even with float drift
          time_value_recorded: 1000 + 1e-6,
          time_value_recorded_pence: p(100000),
        }),
        [matterFallback.id]: makePmsFinancials({
          billing_basis: 'Capped Fee',
          fixed_fee_amount: 1000,
          fixed_fee_amount_pence: undefined,
          time_value_recorded: 1000.01,
          time_value_recorded_pence: undefined,
        }),
      },
    });

    const capped = items.filter((i) => i.kind === 'pms_capped_fee_exceeded');
    expect(new Set(capped.map((i) => i.recordId))).toEqual(
      new Set(['M-CAP-OVER', 'M-CAP-FALLBACK']),
    );
    expect(capped.find((i) => i.recordId === 'M-CAP-OVER')?.detail).toBe(
      '£1,000.01 time recorded against £1,000.00 cap (PMS)',
    );
  });

  it('triggers pms_overdue_bill_60 at 1p overdue (>60d) and ignores 0p', () => {
    const matter1p = makeMatter('M-DEBT-1P');
    const matter0p = makeMatter('M-DEBT-0P');
    const matterPenceOnly = makeMatter('M-DEBT-PENCE-ONLY');

    const items = attentionList([], values, today, {
      userId: 'P-000002',
      matters: [matter1p, matter0p, matterPenceOnly],
      canViewFinance: true,
      pmsSummaryByMatterId: {
        [matter1p.id]: makePmsFinancials({
          max_invoice_days_past_due: 61,
          outstanding_debt: 0.01,
          outstanding_debt_pence: p(1),
        }),
        [matter0p.id]: makePmsFinancials({
          max_invoice_days_past_due: 61,
          outstanding_debt: 0.01,
          outstanding_debt_pence: p(0),
        }),
        [matterPenceOnly.id]: makePmsFinancials({
          max_invoice_days_past_due: 75,
          outstanding_debt: 0,
          outstanding_debt_pence: p(1),
        }),
      },
    });

    const overdue = items.filter((i) => i.kind === 'pms_overdue_bill_60');
    expect(new Set(overdue.map((i) => i.recordId))).toEqual(
      new Set(['M-DEBT-1P', 'M-DEBT-PENCE-ONLY']),
    );
    expect(overdue.find((i) => i.recordId === 'M-DEBT-1P')?.detail).toBe(
      '£0.01 outstanding debt over 60 days past due (PMS)',
    );
  });

  it('triggers pms_old_wip_30 at 1p WIP (>30d) and ignores 0p', () => {
    const matter1p = makeMatter('M-WIP-1P');
    const matter0p = makeMatter('M-WIP-0P');
    const matterPenceOnly = makeMatter('M-WIP-PENCE-ONLY');

    const items = attentionList([], values, today, {
      userId: 'P-000002',
      matters: [matter1p, matter0p, matterPenceOnly],
      canViewFinance: true,
      pmsSummaryByMatterId: {
        [matter1p.id]: makePmsFinancials({
          oldest_unbilled_wip_days: 31,
          unbilled_wip: 0.01,
          unbilled_wip_pence: p(1),
        }),
        [matter0p.id]: makePmsFinancials({
          oldest_unbilled_wip_days: 31,
          unbilled_wip: 0.01,
          unbilled_wip_pence: p(0),
        }),
        [matterPenceOnly.id]: makePmsFinancials({
          oldest_unbilled_wip_days: 45,
          unbilled_wip: 0,
          unbilled_wip_pence: p(1),
        }),
      },
    });

    const oldWip = items.filter((i) => i.kind === 'pms_old_wip_30');
    expect(new Set(oldWip.map((i) => i.recordId))).toEqual(
      new Set(['M-WIP-1P', 'M-WIP-PENCE-ONLY']),
    );
    expect(oldWip.find((i) => i.recordId === 'M-WIP-1P')?.detail).toBe(
      '£0.01 unbilled WIP older than 30 days (PMS)',
    );
  });
});
