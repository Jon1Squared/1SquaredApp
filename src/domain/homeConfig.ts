import {
  ChoiceValue,
  HomePagesConfig,
  HomeRoleKey,
  PanelCategory,
  PanelId,
  PanelPlacement,
  Person,
  RoleHomeConfig,
  Team,
} from './types';
import type { TenantConfiguration } from '@platform/core';
import {
  resolvePermissions,
  resolvePersonAuthoritativeRoles,
  type RbacConfiguration,
} from './rbac';

export interface PanelDefinition {
  id: PanelId;
  name: string;
  sourceLabel: string;
  category: PanelCategory;
  description: string;
}

export interface HeadlineCardDefinition {
  id: string;
  label: string;
  source: '1Squared' | 'PMS' | 'Both';
  defaultRoles: HomeRoleKey[];
}

export const PANEL_DEFINITIONS: PanelDefinition[] = [
  // Tasks, enquiries & daily work
  {
    id: 'to_do',
    name: 'To Do — tasks & key dates (overdue, today & tomorrow)',
    sourceLabel: '1Squared Tasks, Matter key dates & Enquiry deadlines · grouped by due date',
    category: 'Tasks, enquiries & daily work',
    description:
      'Combined view of open tasks and key dates organised by Overdue, Due today, and Due tomorrow.',
  },
  {
    id: 'my_tasks_today',
    name: "My tasks — due today & overdue",
    sourceLabel: '1Squared Tasks · sorted by priority then due time',
    category: 'Tasks, enquiries & daily work',
    description: 'Tasks assigned to the user due today or overdue, plus upcoming this week.',
  },
  {
    id: 'my_enquiries_awaiting_contact',
    name: 'My enquiries awaiting first contact',
    sourceLabel: '1Squared Enquiries · SLA countdown from Admin › Enquiries',
    category: 'Tasks, enquiries & daily work',
    description: 'Enquiries assigned to the user awaiting first contact or follow-up.',
  },
  {
    id: 'my_active_matters',
    name: 'My active matters — at a glance',
    sourceLabel: '1Squared Matters + PMS financials (`v_matter_financials`)',
    category: 'Tasks, enquiries & daily work',
    description: 'Open matters where the user is lead fee earner or team member, with PMS WIP and debt.',
  },
  {
    id: 'my_time_and_wip',
    name: 'My time & WIP',
    sourceLabel: 'PMS `time_entries` + `v_fee_earner_performance` · read-only',
    category: 'Tasks, enquiries & daily work',
    description: 'Read-only chargeable hours recorded in PMS this week, current month vs target, and unbilled WIP.',
  },
  {
    id: 'key_dates_and_deadlines',
    name: 'Key dates & deadlines (next 14 days)',
    sourceLabel: '1Squared Matter milestones, key dates & high-priority tasks',
    category: 'Tasks, enquiries & daily work',
    description: 'Upcoming completions, tribunal/court deadlines, and matter milestones.',
  },
  {
    id: 'waiting_on_client',
    name: 'Waiting on client / third party',
    sourceLabel: '1Squared Tasks with status Waiting + Onboarding checks',
    category: 'Tasks, enquiries & daily work',
    description: 'Tasks in Waiting status and pending onboarding items.',
  },
  {
    id: 'team_enquiries_and_unassigned_tasks',
    name: 'Team queue — unassigned enquiries & tasks',
    sourceLabel: '1Squared Teams · one click to claim into My work',
    category: 'Tasks, enquiries & daily work',
    description: 'Unassigned enquiries and tasks in the user’s teams ready to claim.',
  },

  // Intake & conversion
  {
    id: 'quick_enquiry_capture',
    name: 'Quick enquiry capture',
    sourceLabel: '1Squared Enquiries · inline intake form with live duplicate check',
    category: 'Intake & conversion',
    description: 'Inline phone/email/web intake form with duplicate check and automatic team routing.',
  },
  {
    id: 'callback_sla_queue',
    name: 'Callback SLA queue — all open enquiries',
    sourceLabel: '1Squared Enquiries · ordered by first-contact deadline',
    category: 'Intake & conversion',
    description: 'Every open enquiry ordered by SLA countdown.',
  },
  {
    id: 'unassigned_enquiries',
    name: 'Unassigned enquiries — needs routing or owner',
    sourceLabel: '1Squared Enquiries · claim or assign to a fee earner in one click',
    category: 'Intake & conversion',
    description: 'Enquiries in team queues without an individual fee earner owner.',
  },
  {
    id: 'awaiting_fee_earner_response',
    name: 'Assigned — awaiting fee earner first contact',
    sourceLabel: '1Squared Enquiries · chase or reassign before SLA breach',
    category: 'Intake & conversion',
    description: 'Assigned enquiries where first contact has not yet been logged.',
  },
  {
    id: 'todays_outcomes_and_conversion',
    name: "This month's outcomes & conversion",
    sourceLabel: '1Squared Enquiries · current month',
    category: 'Intake & conversion',
    description: 'Received, converted, in-progress, declined, and non-responsive enquiries.',
  },
  {
    id: 'referral_sources_this_month',
    name: 'Enquiry channels & referral sources',
    sourceLabel: '1Squared Enquiries + Referrer contacts · current month',
    category: 'Intake & conversion',
    description: 'Breakdown of enquiry origins and named referrers this month.',
  },

  // Secretarial & matter support
  {
    id: 'team_tasks_for_supported_fee_earners',
    name: 'Team task queue — for supported fee earners',
    sourceLabel: '1Squared Tasks · take ownership or complete on behalf of the team',
    category: 'Secretarial & matter support',
    description: 'Tasks in the user’s queue and delegated from supported fee earners and partners.',
  },
  {
    id: 'documents_and_correspondence_queue',
    name: 'Documents & correspondence queue',
    sourceLabel: '1Squared Tasks (`Document` / `Admin`) + auto-generated letters',
    category: 'Secretarial & matter support',
    description: 'Engagement letters, client care packs, searches, and non-engagement letters to prepare.',
  },
  {
    id: 'matter_openings_in_progress',
    name: 'Matter openings — onboarding checklist',
    sourceLabel: '1Squared Matters · conflict check, AML/CDD, engagement letter, retainer',
    category: 'Secretarial & matter support',
    description: 'Four-step onboarding tracker (Conflict, AML/CDD, Engagement letter, Retainer) per matter.',
  },
  {
    id: 'upcoming_completions_and_filings',
    name: 'Upcoming completions, filings & key dates',
    sourceLabel: '1Squared Matters · supported fee earners',
    category: 'Secretarial & matter support',
    description: 'Completions, filings, and deadlines across supported fee earners.',
  },
  {
    id: 'disbursements_and_invoices_to_log',
    name: 'Unbilled disbursements on team matters',
    sourceLabel: 'PMS `disbursements` · read-only',
    category: 'Secretarial & matter support',
    description: 'Unbilled counsel fees, search fees, and Land Registry charges on supported matters.',
  },

  // Partner oversight
  {
    id: 'matters_needing_partner_attention',
    name: 'Matters needing partner attention',
    sourceLabel: '1Squared Matters + PMS financials · exceptions & risks',
    category: 'Partner oversight',
    description: 'Supervised matters breaching fee estimate, carrying 60+ day debt, high risk, or pending AML.',
  },
  {
    id: 'sign_offs_and_approvals',
    name: 'Sign-offs & approvals waiting on you',
    sourceLabel: '1Squared Tasks & Matter onboarding · one-click approve or return',
    category: 'Partner oversight',
    description: 'Write-offs and high-risk matter openings awaiting partner approval.',
  },
  {
    id: 'team_workload_and_utilisation',
    name: 'Team workload & utilisation',
    sourceLabel: 'PMS `v_fee_earner_performance` + 1Squared open task/matter counts',
    category: 'Partner oversight',
    description: 'Fee earner open matters, tasks, current-month hours, YTD target %, and unbilled WIP.',
  },
  {
    id: 'wip_ready_to_bill_and_aged_debt',
    name: 'Unbilled WIP & overdue debt on my matters',
    sourceLabel: 'PMS `v_matter_financials` + `v_invoice_balances` · read-only',
    category: 'Partner oversight',
    description: 'Supervised matters ready to bill and overdue invoices needing partner escalation.',
  },
  {
    id: 'enquiries_and_conversion_by_practice_area',
    name: 'Enquiries & conversion — my practice area',
    sourceLabel: '1Squared Enquiries · current month',
    category: 'Partner oversight',
    description: 'Practice area intake funnel, conversion rate, and unassigned enquiry alert.',
  },
  {
    id: 'key_client_and_referrer_touchpoints',
    name: 'Key clients & referrers — touchpoints due',
    sourceLabel: '1Squared Organisations & People (`relationshipPartnerId`) + PMS exposure',
    category: 'Partner oversight',
    description: 'Key client and referrer relationships where a partner review or touchpoint is due.',
  },

  // Finance & credit control
  {
    id: 'aged_debt_by_age_band',
    name: 'Aged debt by band — firm-wide',
    sourceLabel: 'PMS `v_invoice_balances` · unpaid and part-paid bills',
    category: 'Finance & credit control',
    description: 'Stacked breakdown of firm-wide debt across Not yet due, 1–30d, 31–60d, 61–90d, and 90+d.',
  },
  {
    id: 'overdue_invoices_worklist',
    name: 'Overdue invoices — credit control worklist',
    sourceLabel: 'PMS `v_invoice_balances` + 1Squared chase tasks · ordered by days overdue',
    category: 'Finance & credit control',
    description: 'Actionable credit control queue with client billing contact, credit limit status, and chase actions.',
  },
  {
    id: 'wip_ready_to_bill',
    name: 'Unbilled WIP — ready to bill by matter',
    sourceLabel: 'PMS `v_matter_financials` + `fee_estimates` · prompt fee earners in one click',
    category: 'Finance & credit control',
    description: 'Matters with unbilled WIP and disbursements, estimate health, and one-click Request bill.',
  },
  {
    id: 'client_account_reconciliation_and_exceptions',
    name: 'Client account balances — SRA Accounts Rules monitor',
    sourceLabel: 'PMS `client_account` ledger · check for residual or stagnant balances',
    category: 'Finance & credit control',
    description: 'Client monies held by matter, last movement date, and SRA rule 2.5 residual balance checks.',
  },
  {
    id: 'disbursements_awaiting_billing',
    name: 'Unbilled disbursements — awaiting billing',
    sourceLabel: 'PMS `disbursements` · unbilled supplier items',
    category: 'Finance & credit control',
    description: 'Unbilled supplier disbursements incurred on client matters.',
  },
  {
    id: 'cash_collection_vs_target',
    name: 'Cash collection & billing — current month',
    sourceLabel: 'PMS `payments` + `invoices` · month-to-date',
    category: 'Finance & credit control',
    description: 'Current-month cash receipts, fees billed, and credit notes issued vs target.',
  },

  // Risk & compliance
  {
    id: 'aml_and_cdd_queue',
    name: 'AML & Customer Due Diligence queue',
    sourceLabel: '1Squared Matters, Organisations & People · MLR 2017 checks',
    category: 'Risk & compliance',
    description: 'Matters and clients with pending ID&V, source of funds, or source of wealth checks.',
  },
  {
    id: 'conflict_checks_awaiting_decision',
    name: 'Conflict checks — awaiting MLRO / COLP decision',
    sourceLabel: '1Squared Matters + Enquiries (`otherPartiesNamed`)',
    category: 'Risk & compliance',
    description: 'Matters and new enquiries with pending conflict searches or potential party matches.',
  },
  {
    id: 'high_risk_matters_and_pep_register',
    name: 'High-risk matters, PEPs & sanctions watch',
    sourceLabel: '1Squared Matters (`riskRatingId = High`) + PMS client account exposure',
    category: 'Risk & compliance',
    description: 'Register of high-risk matters, enhanced due diligence requirements, and client monies.',
  },
  {
    id: 'undertakings_and_file_reviews',
    name: 'Undertakings & periodic file reviews',
    sourceLabel: '1Squared Matters & Compliance tasks',
    category: 'Risk & compliance',
    description: 'Open solicitor undertakings and periodic Lexcel/CQS file review schedule.',
  },
  {
    id: 'complaints_incidents_and_breaches',
    name: 'Complaints, SRA breaches & residual balances',
    sourceLabel: 'COLP / COFA register + PMS client account monitor',
    category: 'Risk & compliance',
    description: 'Open client complaints, material SRA breaches, and residual client balance watch.',
  },
  {
    id: 'overdue_compliance_tasks_by_team',
    name: 'Overdue compliance & onboarding tasks by team',
    sourceLabel: '1Squared Tasks (`Conflict check`, `AML / ID verification`, `Onboarding`)',
    category: 'Risk & compliance',
    description: 'Team breakdown of overdue compliance and onboarding tasks with one-click Remind team lead.',
  },

  // Firm-wide executive
  {
    id: 'firm_financial_pulse',
    name: 'Firm financial pulse — year to date',
    sourceLabel: 'PMS `invoices`, `payments`, `v_matter_financials` · net of credit notes · ex VAT',
    category: 'Firm-wide executive',
    description: 'Monthly fees billed year to date plus lockup (WIP + debt) and collection rate.',
  },
  {
    id: 'performance_by_department',
    name: 'Performance by practice area',
    sourceLabel: 'PMS `v_matter_financials` + `v_fee_earner_performance` · YTD',
    category: 'Firm-wide executive',
    description: 'Open matters, billed YTD, unbilled WIP, outstanding/overdue debt, and current-month hours by department.',
  },
  {
    id: 'utilisation_and_realisation_by_grade',
    name: 'Fee earner utilisation & billing',
    sourceLabel: 'PMS `v_fee_earner_performance` · chargeable hours & billing',
    category: 'Firm-wide executive',
    description: 'Firm-wide fee earner chargeable hours, % of annual target, billed value, WIP, and write-offs.',
  },
  {
    id: 'enquiries_conversion_and_pipeline',
    name: 'New business — enquiries, conversion & SLA health',
    sourceLabel: '1Squared Enquiries · current month',
    category: 'Firm-wide executive',
    description: 'Firm-wide intake volume, conversion rate, SLA compliance, and top referral sources.',
  },
  {
    id: 'top_clients_and_concentration',
    name: 'Top clients by fees billed & total exposure',
    sourceLabel: 'PMS `v_client_financials` · revenue concentration & credit risk',
    category: 'Firm-wide executive',
    description: 'Top clients ranked by fees billed, share of firm revenue, WIP, debt, and credit limit usage.',
  },
  {
    id: 'firm_risk_and_exceptions_register',
    name: 'Exceptions — financial, compliance & operational',
    sourceLabel: 'Combined 1Squared + PMS exception feed',
    category: 'Firm-wide executive',
    description: 'Executive summary of 90+ day debt, budget overruns, AML blocks, and SLA breaches.',
  },
];

export const HEADLINE_CARD_DEFINITIONS: HeadlineCardDefinition[] = [
  // Fee Earner (01)
  { id: 'fe_tasks_due', label: 'Tasks due / overdue', source: '1Squared', defaultRoles: ['fee_earner'] },
  { id: 'fe_enquiries_contact', label: 'Enquiries to contact', source: '1Squared', defaultRoles: ['fee_earner'] },
  { id: 'fe_active_matters', label: 'My active matters', source: '1Squared', defaultRoles: ['fee_earner'] },
  { id: 'fe_hours_month', label: 'Chargeable hrs (month)', source: 'PMS', defaultRoles: ['fee_earner'] },
  { id: 'fe_unbilled_wip', label: 'My unbilled WIP', source: 'PMS', defaultRoles: ['fee_earner'] },

  // Partner (02)
  { id: 'pt_supervised_matters', label: 'Supervised matters', source: '1Squared', defaultRoles: ['partner'] },
  { id: 'pt_team_wip', label: 'Team unbilled WIP', source: 'PMS', defaultRoles: ['partner'] },
  { id: 'pt_overdue_debt', label: 'Overdue client debt', source: 'PMS', defaultRoles: ['partner'] },
  { id: 'pt_sign_offs', label: 'Sign-offs waiting', source: '1Squared', defaultRoles: ['partner'] },
  { id: 'pt_enquiries_month', label: 'Dept enquiries (month)', source: '1Squared', defaultRoles: ['partner'] },

  // Legal Secretary (03)
  { id: 'ls_tasks_queue', label: 'Tasks in my queue', source: '1Squared', defaultRoles: ['legal_secretary'] },
  { id: 'ls_letters_docs', label: 'Letters & docs to prepare', source: '1Squared', defaultRoles: ['legal_secretary'] },
  { id: 'ls_matter_openings', label: 'Matter openings in progress', source: '1Squared', defaultRoles: ['legal_secretary'] },
  { id: 'ls_completions_7d', label: 'Completions next 7 days', source: '1Squared', defaultRoles: ['legal_secretary'] },
  { id: 'ls_unbilled_disb', label: 'Unbilled disbursements', source: 'PMS', defaultRoles: ['legal_secretary'] },

  // Enquiries Coordinator (04)
  { id: 'ec_callbacks_due', label: 'Callbacks due today', source: '1Squared', defaultRoles: ['enquiries_coordinator'] },
  { id: 'ec_unassigned', label: 'Unassigned enquiries', source: '1Squared', defaultRoles: ['enquiries_coordinator'] },
  { id: 'ec_awaiting_fe', label: 'Awaiting fee earner contact', source: '1Squared', defaultRoles: ['enquiries_coordinator'] },
  { id: 'ec_converted_month', label: 'Converted this month', source: '1Squared', defaultRoles: ['enquiries_coordinator'] },
  { id: 'ec_no_response', label: '3+ attempts — no response', source: '1Squared', defaultRoles: ['enquiries_coordinator'] },

  // Finance / Credit Control (05)
  { id: 'fin_total_debt', label: 'Total outstanding debt', source: 'PMS', defaultRoles: ['finance'] },
  { id: 'fin_overdue_debt', label: 'Overdue debt', source: 'PMS', defaultRoles: ['finance'] },
  { id: 'fin_unbilled_wip', label: 'Unbilled WIP (firm)', source: 'PMS', defaultRoles: ['finance'] },
  { id: 'fin_unbilled_disb', label: 'Unbilled disbursements', source: 'PMS', defaultRoles: ['finance'] },
  { id: 'fin_client_account', label: 'Client account held', source: 'PMS', defaultRoles: ['finance'] },

  // Risk & Compliance (06)
  { id: 'rc_aml_pending', label: 'AML / ID checks pending', source: '1Squared', defaultRoles: ['risk_compliance'] },
  { id: 'rc_conflicts_pending', label: 'Conflict checks awaiting sign-off', source: '1Squared', defaultRoles: ['risk_compliance'] },
  { id: 'rc_high_risk_matters', label: 'High-risk open matters', source: '1Squared', defaultRoles: ['risk_compliance'] },
  { id: 'rc_overdue_tasks', label: 'Overdue compliance tasks', source: '1Squared', defaultRoles: ['risk_compliance'] },
  { id: 'rc_sra_breaches', label: 'Open SRA breaches / complaints', source: '1Squared', defaultRoles: ['risk_compliance'] },

  // Managing Partner (07)
  { id: 'mp_fees_ytd', label: 'Fees billed YTD', source: 'PMS', defaultRoles: ['managing_partner', 'admin'] },
  { id: 'mp_cash_month', label: 'Cash received (month)', source: 'PMS', defaultRoles: ['managing_partner', 'admin'] },
  { id: 'mp_firm_wip', label: 'Firm unbilled WIP', source: 'PMS', defaultRoles: ['managing_partner', 'admin'] },
  { id: 'mp_total_debt', label: 'Total client debt', source: 'PMS', defaultRoles: ['managing_partner', 'admin'] },
  { id: 'mp_open_matters', label: 'Open matters & conversion', source: 'Both', defaultRoles: ['managing_partner', 'admin'] },
];

export const EMPLOYEE_ROLE_TO_HOME_ROLE_KEY: Record<string, string> = {
  'employee_role.fee_earner': 'fee_earner',
  'employee_role.partner': 'partner',
  'employee_role.support_staff': 'legal_secretary',
  'employee_role.business_development': 'enquiries_coordinator',
  'employee_role.finance': 'finance',
  'employee_role.risk_and_compliance': 'risk_compliance',
  'employee_role.practice_manager': 'managing_partner',
  'employee_role.system_administrator': 'admin',
};

export const HOME_ROLE_KEY_TO_EMPLOYEE_ROLE_ID: Record<string, string> = {
  fee_earner: 'employee_role.fee_earner',
  partner: 'employee_role.partner',
  legal_secretary: 'employee_role.support_staff',
  enquiries_coordinator: 'employee_role.business_development',
  finance: 'employee_role.finance',
  risk_compliance: 'employee_role.risk_and_compliance',
  managing_partner: 'employee_role.practice_manager',
  admin: 'employee_role.system_administrator',
};

export function createDefaultRoleConfigs(primaryDomain?: string): RoleHomeConfig[] {
  const domain = primaryDomain?.trim();
  const buildEmail = (localPart: string): string | undefined =>
    domain ? `${localPart}@${domain}` : undefined;
  return [
    {
      key: 'fee_earner',
      employeeRoleId: 'employee_role.fee_earner',
      label: 'Fee earner',
      shortLabel: 'Fee earner',
      purpose: "Today's tasks, enquiries to call back, active matters, key dates and personal WIP.",
      designNumber: '01',
      demoUserEmail: buildEmail('felicity.fee-earner'),
      headlineCardIds: ['fe_tasks_due', 'fe_enquiries_contact', 'fe_active_matters', 'fe_hours_month', 'fe_unbilled_wip'],
      primaryPanels: [
        'to_do',
        'my_enquiries_awaiting_contact',
        'my_active_matters',
        'team_enquiries_and_unassigned_tasks',
      ],
      summaryPanels: ['my_time_and_wip', 'waiting_on_client', 'undertakings_and_file_reviews'],
      isBuiltIn: true,
    },
    {
      key: 'partner',
      employeeRoleId: 'employee_role.partner',
      label: 'Partner',
      shortLabel: 'Partner',
      purpose: 'Matters needing attention, sign-offs, team capacity, WIP to bill, aged debt and key clients.',
      designNumber: '02',
      demoUserEmail: buildEmail('patrick.partner'),
      headlineCardIds: ['pt_supervised_matters', 'pt_team_wip', 'pt_overdue_debt', 'pt_sign_offs', 'pt_enquiries_month'],
      primaryPanels: [
        'matters_needing_partner_attention',
        'sign_offs_and_approvals',
        'team_workload_and_utilisation',
        'wip_ready_to_bill_and_aged_debt',
      ],
      summaryPanels: [
        'to_do',
        'my_enquiries_awaiting_contact',
        'enquiries_and_conversion_by_practice_area',
        'key_client_and_referrer_touchpoints',
        'undertakings_and_file_reviews',
      ],
      isBuiltIn: true,
    },
    {
      key: 'legal_secretary',
      employeeRoleId: 'employee_role.support_staff',
      label: 'Support staff',
      shortLabel: 'Support staff',
      purpose: 'Delegated tasks across supported fee earners, letters to send, matter openings and completions.',
      designNumber: '03',
      demoUserEmail: buildEmail('simone.secretary'),
      headlineCardIds: ['ls_tasks_queue', 'ls_letters_docs', 'ls_matter_openings', 'ls_completions_7d', 'ls_unbilled_disb'],
      primaryPanels: [
        'team_tasks_for_supported_fee_earners',
        'documents_and_correspondence_queue',
        'matter_openings_in_progress',
      ],
      summaryPanels: [
        'to_do',
        'waiting_on_client',
        'upcoming_completions_and_filings',
        'disbursements_and_invoices_to_log',
      ],
      isBuiltIn: true,
    },
    {
      key: 'enquiries_coordinator',
      employeeRoleId: 'employee_role.business_development',
      label: 'Business development',
      shortLabel: 'Business development',
      purpose: 'Inline enquiry capture, live callback SLA countdowns, unassigned queue and conversion funnel.',
      designNumber: '04',
      demoUserEmail: buildEmail('ethel.enquiries'),
      headlineCardIds: ['ec_callbacks_due', 'ec_unassigned', 'ec_awaiting_fe', 'ec_converted_month', 'ec_no_response'],
      primaryPanels: [
        'quick_enquiry_capture',
        'callback_sla_queue',
        'unassigned_enquiries',
        'awaiting_fee_earner_response',
      ],
      summaryPanels: [
        'to_do',
        'team_enquiries_and_unassigned_tasks',
        'todays_outcomes_and_conversion',
        'referral_sources_this_month',
      ],
      isBuiltIn: true,
    },
    {
      key: 'finance',
      employeeRoleId: 'employee_role.finance',
      label: 'Finance',
      shortLabel: 'Finance',
      purpose: 'Aged debt bands, credit control chase queue, WIP ready to bill and client account ledger.',
      designNumber: '05',
      demoUserEmail: buildEmail('frank.finance'),
      headlineCardIds: ['fin_total_debt', 'fin_overdue_debt', 'fin_unbilled_wip', 'fin_unbilled_disb', 'fin_client_account'],
      primaryPanels: ['aged_debt_by_age_band', 'overdue_invoices_worklist', 'wip_ready_to_bill'],
      summaryPanels: [
        'to_do',
        'client_account_reconciliation_and_exceptions',
        'disbursements_awaiting_billing',
        'cash_collection_vs_target',
      ],
      isBuiltIn: true,
    },
    {
      key: 'risk_compliance',
      employeeRoleId: 'employee_role.risk_and_compliance',
      label: 'Risk and compliance',
      shortLabel: 'Risk & compliance',
      purpose: 'AML & CDD queue, conflict checks awaiting decision, high-risk matters and undertakings.',
      designNumber: '06',
      demoUserEmail: buildEmail('rita.risk'),
      headlineCardIds: ['rc_aml_pending', 'rc_conflicts_pending', 'rc_high_risk_matters', 'rc_overdue_tasks', 'rc_sra_breaches'],
      primaryPanels: [
        'aml_and_cdd_queue',
        'conflict_checks_awaiting_decision',
        'high_risk_matters_and_pep_register',
      ],
      summaryPanels: [
        'to_do',
        'matter_openings_in_progress',
        'undertakings_and_file_reviews',
        'complaints_incidents_and_breaches',
        'overdue_compliance_tasks_by_team',
      ],
      isBuiltIn: true,
    },
    {
      key: 'managing_partner',
      employeeRoleId: 'employee_role.practice_manager',
      label: 'Practice manager',
      shortLabel: 'Practice manager',
      purpose: 'Firm-wide billing vs budget, lockup, departmental performance, conversion and client concentration.',
      designNumber: '07',
      demoUserEmail: buildEmail('martha.managing-partner'),
      headlineCardIds: ['mp_fees_ytd', 'mp_cash_month', 'mp_firm_wip', 'mp_total_debt', 'mp_open_matters'],
      primaryPanels: [
        'firm_financial_pulse',
        'performance_by_department',
        'utilisation_and_realisation_by_grade',
      ],
      summaryPanels: [
        'sign_offs_and_approvals',
        'aged_debt_by_age_band',
        'enquiries_conversion_and_pipeline',
        'top_clients_and_concentration',
        'firm_risk_and_exceptions_register',
      ],
      isBuiltIn: true,
    },
    {
      key: 'admin',
      employeeRoleId: 'employee_role.system_administrator',
      label: 'System administrator',
      shortLabel: 'System administrator',
      purpose: 'System configuration, role Home page layout management, and full executive overview.',
      designNumber: '00',
      demoUserEmail: buildEmail('adam.admin'),
      headlineCardIds: ['mp_fees_ytd', 'mp_cash_month', 'mp_firm_wip', 'mp_total_debt', 'mp_open_matters'],
      primaryPanels: [
        'firm_financial_pulse',
        'performance_by_department',
        'utilisation_and_realisation_by_grade',
      ],
      summaryPanels: [
        'sign_offs_and_approvals',
        'aged_debt_by_age_band',
        'enquiries_conversion_and_pipeline',
        'top_clients_and_concentration',
        'firm_risk_and_exceptions_register',
      ],
      isBuiltIn: true,
    },
  ];
}

/**
 * Synchronises `homePagesConfig.roles` with the active `employee_role` items
 * in the People section of the Taxonomy (`values.filter(v => v.listKey === 'employee_role')`).
 * Also removes any deprecated test roles (`test_role`).
 */
export function syncHomeRolesWithEmployeeRoles(
  roles: RoleHomeConfig[],
  values: ChoiceValue[],
  defaults?: RoleHomeConfig[],
): RoleHomeConfig[] {
  const defaultRoles =
    defaults && defaults.length > 0 ? defaults : createDefaultRoleConfigs();
  const cleanedRoles = (roles ?? []).filter((r) => r.key !== 'test_role');
  const employeeRoleValues = values
    .filter((v) => v.listKey === 'employee_role' && v.active)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  if (employeeRoleValues.length === 0) {
    return cleanedRoles.length > 0 ? cleanedRoles : defaultRoles;
  }

  const matchedKeys = new Set<string>();
  const result: RoleHomeConfig[] = [];

  // First keep existing roles that match an active `employee_role` item, updating their label/employeeRoleId
  for (const existing of cleanedRoles) {
    const linkedId = existing.employeeRoleId ?? HOME_ROLE_KEY_TO_EMPLOYEE_ROLE_ID[existing.key] ?? `employee_role.${existing.key}`;
    const matchingVal = employeeRoleValues.find(
      (v) =>
        v.id === linkedId ||
        EMPLOYEE_ROLE_TO_HOME_ROLE_KEY[v.id] === existing.key ||
        v.id === `employee_role.${existing.key}`,
    );
    if (matchingVal) {
      matchedKeys.add(existing.key);
      result.push({
        ...existing,
        employeeRoleId: matchingVal.id,
        label: matchingVal.label,
        shortLabel: existing.shortLabel || matchingVal.label,
      });
    } else if (!existing.isBuiltIn) {
      // Preserve custom role if it isn't deactivated in employee_role
      const inactiveMatch = values.find(
        (v) =>
          v.listKey === 'employee_role' &&
          !v.active &&
          (v.id === linkedId || v.id === `employee_role.${existing.key}`),
      );
      if (!inactiveMatch) {
        matchedKeys.add(existing.key);
        result.push({
          ...existing,
          employeeRoleId: linkedId,
        });
      }
    }
  }

  // Ensure any new active `employee_role` taxonomy item has a corresponding RoleHomeConfig
  const fallbackTemplate =
    result.find((r) => r.key === 'fee_earner') ?? defaultRoles[0];

  for (const val of employeeRoleValues) {
    const mappedKey =
      EMPLOYEE_ROLE_TO_HOME_ROLE_KEY[val.id] ?? val.id.replace(/^employee_role\./, '');
    if (matchedKeys.has(mappedKey) || result.some((r) => r.employeeRoleId === val.id)) {
      continue;
    }
    const defaultMatch = defaultRoles.find(
      (d) => d.key === mappedKey || d.employeeRoleId === val.id,
    );
    if (defaultMatch) {
      matchedKeys.add(defaultMatch.key);
      result.push({
        ...defaultMatch,
        employeeRoleId: val.id,
        label: val.label,
      });
    } else {
      matchedKeys.add(mappedKey);
      result.push({
        key: mappedKey,
        employeeRoleId: val.id,
        label: val.label,
        shortLabel: val.label,
        purpose: val.description || `Tailored Home page for ${val.label}.`,
        headlineCardIds: [...fallbackTemplate.headlineCardIds],
        primaryPanels: [...fallbackTemplate.primaryPanels],
        summaryPanels: [...fallbackTemplate.summaryPanels],
        isBuiltIn: false,
      });
    }
  }

  return result;
}

export function createDefaultHomePagesConfig(
  now: string,
  primaryDomain?: string,
): HomePagesConfig {
  return {
    roles: createDefaultRoleConfigs(primaryDomain),
    firmSettings: {
      demoMode: false,
      workingDayPaceHours: null,
      wipAgeThresholdDays: 60,
      debtOverdueThresholdDays: 30,
      callbackSlaOverdueMinutes: 0,
    },
    lastViewingRoleByUserId: {},
    updatedAt: now,
    updatedById: 'system',
  };
}

export function getPanelPlacement(roleConfig: RoleHomeConfig, panelId: PanelId): PanelPlacement {
  if (roleConfig.primaryPanels.includes(panelId)) return 'primary';
  if (roleConfig.summaryPanels.includes(panelId)) return 'summary';
  return 'off';
}

export function cyclePanelPlacement(current: PanelPlacement): PanelPlacement {
  if (current === 'primary') return 'summary';
  if (current === 'summary') return 'off';
  return 'primary';
}

export function setRolePanelPlacement(
  roleConfig: RoleHomeConfig,
  panelId: PanelId,
  placement: PanelPlacement
): RoleHomeConfig {
  const primaryPanels = roleConfig.primaryPanels.filter((id) => id !== panelId);
  const summaryPanels = roleConfig.summaryPanels.filter((id) => id !== panelId);
  if (placement === 'primary') {
    primaryPanels.push(panelId);
  } else if (placement === 'summary') {
    summaryPanels.push(panelId);
  }
  return {
    ...roleConfig,
    primaryPanels,
    summaryPanels,
  };
}

/**
 * Derive an employee's multi-role array (`roles`) if not explicitly set, or return their explicit `roles`.
 * The first element (`roles[0]`) is the employee's default Home role.
 */
export function resolveEmployeeRoles(person: Person, teams: Team[] = []): string[] {
  return resolvePersonAuthoritativeRoles(person, teams);
}

/**
 * Returns true when the user holds the built-in `admin` role and may preview any configured Home role.
 */
export function canPreviewAnyHomeRole(userRoles: readonly string[]): boolean {
  return userRoles.includes('admin');
}

/**
 * Resolve which role the user is currently viewing Home as.
 * Checks `lastViewingRoleByUserId[user.id]`, validated against the user's own `roles`
 * (or any configured Home role when `canPreviewAnyHomeRole(userRoles)` is true).
 * Falls back to `roles[0]`.
 */
export function resolveActiveViewingRole(
  person: Person | null | undefined,
  config: HomePagesConfig,
  teams: Team[] = []
): string {
  if (!person) return 'fee_earner';
  const userRoles = resolveEmployeeRoles(person, teams);
  const remembered = config.lastViewingRoleByUserId?.[person.id];
  if (
    remembered &&
    (userRoles.includes(remembered) ||
      (canPreviewAnyHomeRole(userRoles) &&
        config.roles.some((r) => r.key === remembered)))
  ) {
    return remembered;
  }
  return userRoles[0] || 'fee_earner';
}

/**
 * Resolve the role key displayed in the header "Viewing as" selector, honouring `?previewRole=`
 * and `?view=` query parameters on `/`.
 */
export function resolveHeaderDisplayedViewingRole(params: {
  activeViewingRole: string;
  pathname: string;
  previewRoleParam?: string | null;
  viewParam?: string | null;
  configuredRoleKeys: readonly string[];
}): string {
  if (params.pathname === '/') {
    const mappedView =
      params.viewParam === 'finance'
        ? 'finance'
        : params.viewParam === 'risk_compliance'
          ? 'risk_compliance'
          : params.viewParam || null;
    const requestedRole = params.previewRoleParam || mappedView;
    if (requestedRole && params.configuredRoleKeys.includes(requestedRole)) {
      return requestedRole;
    }
  }
  return params.activeViewingRole;
}

/**
 * Resolve the list of selectable role keys in the header "Viewing as" dropdown.
 */
export function resolveViewingRoleOptions(params: {
  currentUserRoles: readonly string[];
  configuredRoleKeys: readonly string[];
  pathname: string;
  displayedRoleKey?: string;
}): string[] {
  const canPreviewAny = canPreviewAnyHomeRole(params.currentUserRoles);
  return Array.from(
    new Set([
      ...(canPreviewAny ? params.configuredRoleKeys : params.currentUserRoles),
      ...(canPreviewAny && params.pathname.startsWith('/matters')
        ? ['fee_earner', 'risk_compliance']
        : []),
      ...(params.displayedRoleKey &&
      params.configuredRoleKeys.includes(params.displayedRoleKey)
        ? [params.displayedRoleKey]
        : []),
    ]),
  );
}

export interface LeftRailVisibility {
  home: boolean;
  enquiries: boolean;
  tasks: boolean;
  keyDates: boolean;
  registers: boolean;
  matters: boolean;
  contacts: boolean;
  finance: boolean;
  risk: boolean;
  barriers: boolean;
  admin: boolean;
}

/**
 * Compute left-rail item visibility based on the user's active viewing role and full role list.
 * Matches docs/role-home-pages.md and docs/designs/home/01..07.
 */
export function getLeftRailVisibility(
  activeRole: string,
  userRoles: string[] = [activeRole],
  options?: {
    config?: {
      environment?: TenantConfiguration['environment'];
      rbac: RbacConfiguration;
    };
    tenantId?: string;
  },
): LeftRailVisibility {
  const activeTenantId = options?.tenantId?.trim() || '';
  const rbacConfig = options?.config?.rbac;
  if (!rbacConfig || !activeTenantId) {
    throw new Error(
      'RBAC_CONFIG_REQUIRED: getLeftRailVisibility needs config.rbac and tenantId.',
    );
  }
  const config = {
    ...(options?.config?.environment !== undefined
      ? { environment: options.config.environment }
      : {}),
    rbac: rbacConfig,
  };
  const authoritativeRoles = userRoles.length > 0 ? userRoles : [activeRole];
  const userPerms = resolvePermissions({
    context: {
      tenantId: activeTenantId,
      correlationId: '',
      actorId: '__rail_user__',
      actorRoles: authoritativeRoles,
      mfaVerified: false,
    },
    actor: { userId: '__rail_user__', roles: authoritativeRoles },
    config,
  });
  const activeRolePerms = resolvePermissions({
    context: {
      tenantId: activeTenantId,
      correlationId: '',
      actorId: '__rail_active_role__',
      actorRoles: [activeRole],
      mfaVerified: false,
    },
    actor: { userId: '__rail_active_role__', roles: [activeRole] },
    config,
  });

  const isFinanceView = activeRole === 'finance';
  const isIntakeView = activeRole === 'enquiries_coordinator';

  const canSeeKeyDates = userPerms.has('keydate:view');
  const canSeeRegisters =
    userPerms.has('register:view') || userPerms.has('undertaking:manage');
  const canSeeFinance = userPerms.has('finance:view') && activeRolePerms.has('finance:view');
  const canSeeRisk = userPerms.has('risk:view') && activeRolePerms.has('risk:view');
  const canSeeBarriers = userPerms.has('barrier:view');
  const canSeeAdmin = userPerms.has('admin:access');

  return {
    home: true,
    enquiries: !isFinanceView,
    tasks: true,
    keyDates: canSeeKeyDates,
    registers: canSeeRegisters,
    matters: !isIntakeView,
    contacts: true,
    finance: canSeeFinance,
    risk: canSeeRisk,
    barriers: canSeeBarriers,
    admin: canSeeAdmin,
  };
}

export type HeadlineCardId = RoleHomeConfig['headlineCardIds'][number];

export interface HomeRoleDataNeeds {
  readonly needsFullMatterFinance: boolean;
  readonly needsFinanceClientLinks: boolean;
  /** True when any of the 2 remaining B47 register panels (still reading the 200-row slice) is shown. */
  readonly needsRegisters: boolean;
  readonly needsUndertakingsPanel: boolean;
  readonly needsTasks: boolean;
  readonly needsEnquiries: boolean;
  readonly needsSignOffs: boolean;
  readonly needsHighRiskOpenings: boolean;
  readonly needsEnquiryDashboardMetrics: boolean;
  readonly needsEnquiryPersonalQueues: boolean;
  readonly needsEnquirySlaMetrics: boolean;
  readonly needsEnquiryPartnerMetrics: boolean;
  readonly needsEnquiryToDoKeyDates: boolean;
  readonly needsReferralSources: boolean;
  readonly needsTaskWorkload: boolean;
  readonly needsComplianceTasks: boolean;
  /** `S2-04b-2` bounded Home matter data needs. */
  readonly needsMatters: boolean;
  readonly needsMatterSummary: boolean;
  readonly needsMyActiveMatters: boolean;
  readonly needsMatterOpenings: boolean;
  readonly needsMatterConflicts: boolean;
  readonly needsMatterHighRisk: boolean;
  readonly needsMatterToDoDates: boolean;
  readonly needsMatterKeyDates14d: boolean;
  readonly needsMatterUpcoming7d: boolean;
  readonly needsMatterCompletions7dAllCount: boolean;
  readonly needsMatterWorkload: boolean;
  readonly needsPartnerAttention: boolean;
  readonly needsFinanceMatterLookup: boolean;
  readonly needsRegisterLinkedMatters: boolean;
  readonly activeCardIds: readonly HeadlineCardId[];
  readonly activePanelIds: readonly PanelId[];
}

const HOME_FULL_FINANCE_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'pt_overdue_debt',
  'ls_unbilled_disb',
  'fin_total_debt',
  'fin_overdue_debt',
  'fin_unbilled_disb',
  'mp_total_debt',
]);

const HOME_FULL_FINANCE_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'disbursements_and_invoices_to_log',
  'matters_needing_partner_attention',
  'wip_ready_to_bill_and_aged_debt',
  'aged_debt_by_age_band',
  'overdue_invoices_worklist',
  'disbursements_awaiting_billing',
  'cash_collection_vs_target',
  'firm_financial_pulse',
]);

const HOME_FINANCE_CLIENT_LINK_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'overdue_invoices_worklist',
  'top_clients_and_concentration',
]);

/**
 * The 2 Home register panels still served by the legacy 200-record slice (`B47`).
 * `sign_offs_and_approvals` reads pending HRO openings directly (`R1054`), and
 * `undertakings_and_file_reviews` uses a bounded SQL query (`S2-D19`, `S2-05`).
 */
const HOME_REGISTER_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'high_risk_matters_and_pep_register',
  'complaints_incidents_and_breaches',
]);

const HOME_HRO_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'sign_offs_and_approvals',
  'high_risk_matters_and_pep_register',
]);

const HOME_TASK_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'fe_tasks_due',
  'ls_tasks_queue',
  'rc_overdue_tasks',
]);

const HOME_TASK_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'to_do',
  'my_tasks_today',
  'waiting_on_client',
  'team_enquiries_and_unassigned_tasks',
  'team_tasks_for_supported_fee_earners',
  'team_workload_and_utilisation',
  'overdue_compliance_tasks_by_team',
]);

const HOME_ENQUIRY_DASHBOARD_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'ec_callbacks_due',
  'ec_unassigned',
  'ec_awaiting_fe',
  'ec_converted_month',
  'ec_no_response',
  'mp_open_matters',
]);

const HOME_ENQUIRY_DASHBOARD_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'callback_sla_queue',
  'unassigned_enquiries',
  'awaiting_fee_earner_response',
  'todays_outcomes_and_conversion',
  'enquiries_conversion_and_pipeline',
]);

const HOME_ENQUIRY_PERSONAL_QUEUE_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'fe_enquiries_contact',
]);

const HOME_ENQUIRY_PERSONAL_QUEUE_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'my_enquiries_awaiting_contact',
  'team_enquiries_and_unassigned_tasks',
]);

const HOME_ENQUIRY_PARTNER_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'pt_enquiries_month',
]);

const HOME_ENQUIRY_PARTNER_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'enquiries_and_conversion_by_practice_area',
]);

const HOME_SIGN_OFF_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'pt_sign_offs',
]);

const HOME_SIGN_OFF_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'sign_offs_and_approvals',
]);

const HOME_MATTER_SUMMARY_CARD_IDS: ReadonlySet<HeadlineCardId> = new Set([
  'fe_active_matters',
  'pt_supervised_matters',
  'ls_matter_openings',
  'ls_completions_7d',
  'rc_conflicts_pending',
  'rc_high_risk_matters',
  'mp_open_matters',
]);

const HOME_FINANCE_MATTER_LOOKUP_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'my_active_matters',
  'disbursements_and_invoices_to_log',
  'matters_needing_partner_attention',
  'wip_ready_to_bill_and_aged_debt',
  'overdue_invoices_worklist',
  'wip_ready_to_bill',
  'disbursements_awaiting_billing',
]);

const HOME_REGISTER_LINKED_MATTER_PANEL_IDS: ReadonlySet<PanelId> = new Set([
  'high_risk_matters_and_pep_register',
  'complaints_incidents_and_breaches',
]);

/**
 * Derive Home loader data requirements strictly from the resolved Home role's
 * configured headline cards (first 5) and panels (mirroring `HomeClient` selection).
 * Supports built-in, custom client, and `?previewRole=` role layouts alike.
 */
export function resolveHomeRoleDataNeeds(
  homePagesConfig: HomePagesConfig,
  activeRoleKey: string,
): HomeRoleDataNeeds {
  const roleConfig =
    homePagesConfig.roles.find((r) => r.key === activeRoleKey) ??
    homePagesConfig.roles.find((r) => r.key === 'fee_earner') ??
    homePagesConfig.roles[0];
  if (!roleConfig) {
    return {
      needsFullMatterFinance: false,
      needsFinanceClientLinks: false,
      needsRegisters: false,
      needsUndertakingsPanel: false,
      needsTasks: false,
      needsEnquiries: false,
      needsSignOffs: false,
      needsHighRiskOpenings: false,
      needsEnquiryDashboardMetrics: false,
      needsEnquiryPersonalQueues: false,
      needsEnquirySlaMetrics: false,
      needsEnquiryPartnerMetrics: false,
      needsEnquiryToDoKeyDates: false,
      needsReferralSources: false,
      needsTaskWorkload: false,
      needsComplianceTasks: false,
      needsMatters: false,
      needsMatterSummary: false,
      needsMyActiveMatters: false,
      needsMatterOpenings: false,
      needsMatterConflicts: false,
      needsMatterHighRisk: false,
      needsMatterToDoDates: false,
      needsMatterKeyDates14d: false,
      needsMatterUpcoming7d: false,
      needsMatterCompletions7dAllCount: false,
      needsMatterWorkload: false,
      needsPartnerAttention: false,
      needsFinanceMatterLookup: false,
      needsRegisterLinkedMatters: false,
      activeCardIds: [],
      activePanelIds: [],
    };
  }
  const activeCardIds = roleConfig.headlineCardIds.slice(0, 5);
  const activePanelIds = [...roleConfig.primaryPanels, ...roleConfig.summaryPanels];

  const needsEnquiryDashboardMetrics =
    activeCardIds.some((cid) => HOME_ENQUIRY_DASHBOARD_CARD_IDS.has(cid)) ||
    activePanelIds.some((pid) => HOME_ENQUIRY_DASHBOARD_PANEL_IDS.has(pid));
  const needsEnquiryPersonalQueues =
    activeCardIds.some((cid) => HOME_ENQUIRY_PERSONAL_QUEUE_CARD_IDS.has(cid)) ||
    activePanelIds.some((pid) => HOME_ENQUIRY_PERSONAL_QUEUE_PANEL_IDS.has(pid));
  const needsEnquirySlaMetrics = activePanelIds.includes('enquiries_conversion_and_pipeline');
  const needsEnquiryPartnerMetrics =
    activeCardIds.some((cid) => HOME_ENQUIRY_PARTNER_CARD_IDS.has(cid)) ||
    activePanelIds.some((pid) => HOME_ENQUIRY_PARTNER_PANEL_IDS.has(pid));
  const needsEnquiryToDoKeyDates = activePanelIds.includes('to_do');
  const needsReferralSources = activePanelIds.includes('referral_sources_this_month');

  const needsTasks =
    activeCardIds.some((cid) => HOME_TASK_CARD_IDS.has(cid)) ||
    activePanelIds.some((pid) => HOME_TASK_PANEL_IDS.has(pid));
  const needsSignOffs =
    activeCardIds.some((cid) => HOME_SIGN_OFF_CARD_IDS.has(cid)) ||
    activePanelIds.some((pid) => HOME_SIGN_OFF_PANEL_IDS.has(pid));

  const needsMyActiveMatters = activePanelIds.includes('my_active_matters');
  const needsMatterOpenings = activePanelIds.includes('matter_openings_in_progress');
  const needsMatterConflicts = activePanelIds.includes('conflict_checks_awaiting_decision');
  const needsMatterHighRisk = activePanelIds.includes('high_risk_matters_and_pep_register');
  const needsMatterToDoDates = activePanelIds.includes('to_do');
  const needsMatterKeyDates14d = activePanelIds.includes('key_dates_and_deadlines');
  const needsMatterUpcoming7d = activePanelIds.includes('upcoming_completions_and_filings');
  const needsMatterCompletions7dAllCount = activeCardIds.includes('ls_completions_7d');
  const needsMatterWorkload = activePanelIds.includes('team_workload_and_utilisation');
  const needsPartnerAttention = activePanelIds.includes('matters_needing_partner_attention');
  const needsFinanceMatterLookup = activePanelIds.some((pid) =>
    HOME_FINANCE_MATTER_LOOKUP_PANEL_IDS.has(pid),
  );
  const needsRegisterLinkedMatters = activePanelIds.some((pid) =>
    HOME_REGISTER_LINKED_MATTER_PANEL_IDS.has(pid),
  );
  const needsMatterSummary =
    activeCardIds.some((cid) => HOME_MATTER_SUMMARY_CARD_IDS.has(cid)) ||
    needsMyActiveMatters ||
    needsMatterOpenings ||
    needsMatterConflicts ||
    needsMatterHighRisk ||
    needsMatterToDoDates ||
    needsMatterKeyDates14d ||
    needsMatterUpcoming7d ||
    needsPartnerAttention ||
    activePanelIds.includes('wip_ready_to_bill_and_aged_debt');
  const needsMatters =
    needsMatterSummary ||
    needsMatterCompletions7dAllCount ||
    needsMatterWorkload ||
    needsTasks ||
    needsSignOffs;

  return {
    needsFullMatterFinance:
      activeCardIds.some((cid) => HOME_FULL_FINANCE_CARD_IDS.has(cid)) ||
      activePanelIds.some((pid) => HOME_FULL_FINANCE_PANEL_IDS.has(pid)),
    needsFinanceClientLinks: activePanelIds.some((pid) =>
      HOME_FINANCE_CLIENT_LINK_PANEL_IDS.has(pid),
    ),
    needsRegisters: activePanelIds.some((pid) => HOME_REGISTER_PANEL_IDS.has(pid)),
    needsUndertakingsPanel: activePanelIds.includes('undertakings_and_file_reviews'),
    needsTasks,
    needsEnquiries:
      needsEnquiryDashboardMetrics ||
      needsEnquiryPersonalQueues ||
      needsEnquirySlaMetrics ||
      needsEnquiryPartnerMetrics ||
      needsEnquiryToDoKeyDates ||
      needsReferralSources,
    needsSignOffs,
    needsHighRiskOpenings: activePanelIds.some((pid) => HOME_HRO_PANEL_IDS.has(pid)),
    needsEnquiryDashboardMetrics,
    needsEnquiryPersonalQueues,
    needsEnquirySlaMetrics,
    needsEnquiryPartnerMetrics,
    needsEnquiryToDoKeyDates,
    needsReferralSources,
    needsTaskWorkload: activePanelIds.includes('team_workload_and_utilisation'),
    needsComplianceTasks: activePanelIds.includes('overdue_compliance_tasks_by_team'),
    needsMatters,
    needsMatterSummary,
    needsMyActiveMatters,
    needsMatterOpenings,
    needsMatterConflicts,
    needsMatterHighRisk,
    needsMatterToDoDates,
    needsMatterKeyDates14d,
    needsMatterUpcoming7d,
    needsMatterCompletions7dAllCount,
    needsMatterWorkload,
    needsPartnerAttention,
    needsFinanceMatterLookup,
    needsRegisterLinkedMatters,
    activeCardIds,
    activePanelIds,
  };
}

/**
 * Support staff (`legal_secretary`) task lists include tasks assigned to the user and
 * to supported fee earners, which may have no team (`R1057`). `/tasks?tab=team` omits those.
 */
export const HOME_LS_QUEUE_VIEW_ALL_HREF = '/tasks?tab=all';

export function resolveHomeToDoTasksViewAllHref(
  toDoScope: 'own' | 'team' | 'all' | 'legal_secretary' | undefined,
): string {
  if (toDoScope === 'team') return '/tasks?tab=team';
  if (toDoScope === 'all' || toDoScope === 'legal_secretary') return '/tasks?tab=all';
  return '/tasks';
}

/**
 * Personal To Do enquiries include enquiries assigned to the user's teams, which
 * `/enquiries?tab=mine` omits (`R1057`). Always link to `/enquiries?tab=open`.
 */
export function resolveHomeToDoEnquiriesViewAllHref(): string {
  return '/enquiries?tab=open';
}

export const HOME_MATTERS_FOCUS_HREFS = {
  openings: '/matters?focus=openings',
  conflicts: '/matters?focus=conflicts',
  highRisk: '/matters?focus=high-risk',
  dates: '/matters?focus=dates',
} as const;

export function resolveMyActiveMattersViewAllHref(isViewingOther: boolean): string {
  return isViewingOther ? '/matters' : '/matters?tab=mine';
}
