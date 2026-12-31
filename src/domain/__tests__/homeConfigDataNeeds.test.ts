import { describe, expect, it } from 'vitest';
import {
  HOME_LS_QUEUE_VIEW_ALL_HREF,
  HOME_MATTERS_FOCUS_HREFS,
  createDefaultRoleConfigs,
  resolveHomeRoleDataNeeds,
  resolveHomeToDoEnquiriesViewAllHref,
  resolveHomeToDoTasksViewAllHref,
  resolveMyActiveMattersViewAllHref,
} from '@/domain/homeConfig';
import type { HomePagesConfig } from '@/domain/types';

function makeDefaultConfig(): HomePagesConfig {
  return {
    roles: createDefaultRoleConfigs(),
    firmSettings: {
      demoMode: false,
      workingDayPaceHours: 7,
      wipAgeThresholdDays: 90,
      debtOverdueThresholdDays: 60,
      callbackSlaOverdueMinutes: 120,
    },
    lastViewingRoleByUserId: {},
    updatedAt: '2026-12-31T00:00:00.000Z',
    updatedById: 'P-000004',
  };
}

describe('resolveHomeRoleDataNeeds (S2-04b-1, Correction 14)', () => {
  it('maps every built-in role to only the task, enquiry, sign-off, HRO and register data it shows', () => {
    const cfg = makeDefaultConfig();

    const fe = resolveHomeRoleDataNeeds(cfg, 'fee_earner');
    expect(fe.needsTasks).toBe(true);
    expect(fe.needsEnquiries).toBe(true);
    expect(fe.needsEnquiryPersonalQueues).toBe(true);
    expect(fe.needsEnquiryDashboardMetrics).toBe(false);
    expect(fe.needsSignOffs).toBe(false);
    expect(fe.needsHighRiskOpenings).toBe(false);
    expect(fe.needsRegisters).toBe(false);
    expect(fe.needsEnquirySlaMetrics).toBe(false);

    const pt = resolveHomeRoleDataNeeds(cfg, 'partner');
    expect(pt.needsTasks).toBe(true);
    expect(pt.needsTaskWorkload).toBe(true);
    expect(pt.needsEnquiries).toBe(true);
    expect(pt.needsEnquiryPartnerMetrics).toBe(true);
    expect(pt.needsSignOffs).toBe(true);
    expect(pt.needsHighRiskOpenings).toBe(true);
    expect(pt.needsRegisters).toBe(false); // B47 panels not shown on partner!

    const ls = resolveHomeRoleDataNeeds(cfg, 'legal_secretary');
    expect(ls.needsTasks).toBe(true);
    expect(ls.needsEnquiries).toBe(true);
    expect(ls.needsEnquiryDashboardMetrics).toBe(false);
    expect(ls.needsEnquiryPersonalQueues).toBe(false);
    expect(ls.needsEnquiryToDoKeyDates).toBe(true); // to_do only!
    expect(ls.needsSignOffs).toBe(false);
    expect(ls.needsHighRiskOpenings).toBe(false);

    const ec = resolveHomeRoleDataNeeds(cfg, 'enquiries_coordinator');
    expect(ec.needsTasks).toBe(true);
    expect(ec.needsEnquiries).toBe(true);
    expect(ec.needsEnquiryDashboardMetrics).toBe(true);
    expect(ec.needsReferralSources).toBe(true);
    expect(ec.needsSignOffs).toBe(false);

    const fin = resolveHomeRoleDataNeeds(cfg, 'finance');
    expect(fin.needsTasks).toBe(true);
    expect(fin.needsEnquiries).toBe(true);
    expect(fin.needsEnquiryDashboardMetrics).toBe(false);
    expect(fin.needsEnquiryPersonalQueues).toBe(false);
    expect(fin.needsEnquiryToDoKeyDates).toBe(true);
    expect(fin.needsFinanceClientLinks).toBe(true);
    expect(fin.needsSignOffs).toBe(false);

    const rc = resolveHomeRoleDataNeeds(cfg, 'risk_compliance');
    expect(rc.needsTasks).toBe(true);
    expect(rc.needsComplianceTasks).toBe(true);
    expect(rc.needsEnquiries).toBe(true);
    expect(rc.needsEnquiryDashboardMetrics).toBe(false);
    expect(rc.needsEnquiryPersonalQueues).toBe(false);
    expect(rc.needsEnquiryToDoKeyDates).toBe(true);
    expect(rc.needsSignOffs).toBe(false);
    expect(rc.needsHighRiskOpenings).toBe(true);
    expect(rc.needsRegisters).toBe(true); // B47 panels!

    const mp = resolveHomeRoleDataNeeds(cfg, 'managing_partner');
    expect(mp.needsTasks).toBe(false);
    expect(mp.needsEnquiries).toBe(true);
    expect(mp.needsEnquiryDashboardMetrics).toBe(true);
    expect(mp.needsEnquirySlaMetrics).toBe(true);
    expect(mp.needsSignOffs).toBe(true);
    expect(mp.needsHighRiskOpenings).toBe(true);
    expect(mp.needsFinanceClientLinks).toBe(true);
    expect(mp.needsRegisters).toBe(false);
  });

  it('returns false for tasks/enquiries/sign-offs/HRO on a custom placeholder-only role and honors card slice(0,5)', () => {
    const cfg = makeDefaultConfig();
    cfg.roles.push({
      key: 'custom_empty',
      label: 'Custom Empty',
      headlineCardIds: [
        'ls_letters_docs',
        'rc_aml_pending',
        'rc_sra_breaches',
        'ls_letters_docs',
        'rc_aml_pending',
        // 6th card must be ignored (slice(0, 5))
        'pt_sign_offs',
      ],
      primaryPanels: ['documents_and_correspondence_queue'],
      summaryPanels: ['firm_risk_and_exceptions_register'],
    } as HomePagesConfig['roles'][number]);

    const needs = resolveHomeRoleDataNeeds(cfg, 'custom_empty');
    expect(needs.needsTasks).toBe(false);
    expect(needs.needsEnquiries).toBe(false);
    expect(needs.needsSignOffs).toBe(false);
    expect(needs.needsHighRiskOpenings).toBe(false);
    expect(needs.needsRegisters).toBe(false);
    expect(needs.needsFinanceClientLinks).toBe(false);
  });

  it('R1057: resolves To Do and support-staff View all links so no matching items are left out', () => {
    expect(HOME_LS_QUEUE_VIEW_ALL_HREF).toBe('/tasks?tab=all');
    expect(resolveHomeToDoTasksViewAllHref('legal_secretary')).toBe('/tasks?tab=all');
    expect(resolveHomeToDoTasksViewAllHref('all')).toBe('/tasks?tab=all');
    expect(resolveHomeToDoTasksViewAllHref('team')).toBe('/tasks?tab=team');
    expect(resolveHomeToDoTasksViewAllHref('own')).toBe('/tasks');
    expect(resolveHomeToDoTasksViewAllHref(undefined)).toBe('/tasks');
    expect(resolveHomeToDoEnquiriesViewAllHref()).toBe('/enquiries?tab=open');
  });

  it('S2-04b-2: maps matter data needs across all 8 built-in roles, empty custom role, and focus hrefs', () => {
    const cfg = makeDefaultConfig();

    const fe = resolveHomeRoleDataNeeds(cfg, 'fee_earner');
    expect(fe.needsMatters).toBe(true);
    expect(fe.needsMyActiveMatters).toBe(true);
    expect(fe.needsFinanceMatterLookup).toBe(true);
    expect(fe.needsMatterOpenings).toBe(false);
    expect(fe.needsMatterConflicts).toBe(false);
    expect(fe.needsMatterHighRisk).toBe(false);

    const pt = resolveHomeRoleDataNeeds(cfg, 'partner');
    expect(pt.needsMatters).toBe(true);
    expect(pt.needsPartnerAttention).toBe(true);
    expect(pt.needsMatterWorkload).toBe(true);
    expect(pt.needsFinanceMatterLookup).toBe(true);
    expect(pt.needsRegisterLinkedMatters).toBe(false);

    const ls = resolveHomeRoleDataNeeds(cfg, 'legal_secretary');
    expect(ls.needsMatters).toBe(true);
    expect(ls.needsMatterOpenings).toBe(true);
    expect(ls.needsMatterUpcoming7d).toBe(true);
    expect(ls.needsMatterCompletions7dAllCount).toBe(true);
    expect(ls.needsFinanceMatterLookup).toBe(true);

    const ec = resolveHomeRoleDataNeeds(cfg, 'enquiries_coordinator');
    expect(ec.needsMatters).toBe(true); // to_do matter dates + task linked matter refs
    expect(ec.needsFinanceMatterLookup).toBe(false);
    expect(ec.needsPartnerAttention).toBe(false);
    expect(ec.needsRegisterLinkedMatters).toBe(false);

    const fin = resolveHomeRoleDataNeeds(cfg, 'finance');
    expect(fin.needsMatters).toBe(true);
    expect(fin.needsFinanceMatterLookup).toBe(true);

    const rc = resolveHomeRoleDataNeeds(cfg, 'risk_compliance');
    expect(rc.needsMatters).toBe(true);
    expect(rc.needsMatterOpenings).toBe(true);
    expect(rc.needsMatterConflicts).toBe(true);
    expect(rc.needsMatterHighRisk).toBe(true);
    expect(rc.needsRegisterLinkedMatters).toBe(true);
    expect(rc.needsFinanceMatterLookup).toBe(false);

    const mp = resolveHomeRoleDataNeeds(cfg, 'managing_partner');
    expect(mp.needsMatters).toBe(true);
    expect(mp.needsMatterSummary).toBe(true);
    expect(mp.needsFinanceMatterLookup).toBe(false);

    cfg.roles.push({
      key: 'custom_no_matters',
      label: 'Custom No Matters',
      headlineCardIds: ['ls_letters_docs', 'rc_aml_pending', 'rc_sra_breaches', 'ls_letters_docs', 'rc_aml_pending', 'fe_active_matters'],
      primaryPanels: ['documents_and_correspondence_queue'],
      summaryPanels: ['firm_risk_and_exceptions_register'],
    } as HomePagesConfig['roles'][number]);
    const empty = resolveHomeRoleDataNeeds(cfg, 'custom_no_matters');
    expect(empty.needsMatters).toBe(false);
    expect(empty.needsMatterSummary).toBe(false);
    expect(empty.needsFinanceMatterLookup).toBe(false);
    expect(empty.needsPartnerAttention).toBe(false);
    expect(empty.needsRegisterLinkedMatters).toBe(false);

    expect(HOME_MATTERS_FOCUS_HREFS).toEqual({
      openings: '/matters?focus=openings',
      conflicts: '/matters?focus=conflicts',
      highRisk: '/matters?focus=high-risk',
      dates: '/matters?focus=dates',
    });
    expect(resolveMyActiveMattersViewAllHref(false)).toBe('/matters?tab=mine');
    expect(resolveMyActiveMattersViewAllHref(true)).toBe('/matters');
  });
});
