import { AsyncLocalStorage } from 'node:async_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDACTED_MATTER_CDD_STATUS,
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantPmsRepository,
  TenantRegisterRepository,
  TenantScopedRepository,
  getNestedConnectionAcquisitions,
} from '@platform/core';
import { addDays, toIsoDate } from '@/domain/dates';
import { formatLondonDateIso } from '@/domain/enquiries';
import {
  createDefaultRoleConfigs,
  resolveHomeRoleDataNeeds,
} from '@/domain/homeConfig';
import { valueBySystemKey } from '@/domain/lists';
import {
  isHighOrCriticalRiskRating,
  isMatterConflictCheckAwaitingDecision,
  isMatterOpeningInProgress,
} from '@/domain/matterOpeningRecord';
import { extractCriticalDates, getAllCriticalDateFields } from '@/domain/matters';
import { findOneSquaredIdForPmsCode } from '@/domain/pms';
import type { ChoiceValue, Matter, Team } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import {
  loadHomeBoundedBundle,
  loadHomePostFinanceMatterLookup,
} from '@/server/homeQueryServices';
import { loadHomePageData } from '@/server/pageLoaders';
import { resetAllDemoData, saveHomePagesConfig } from '@/server/services';
import { runAsTestActor, testTenantCtx } from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';

const FIXED_NOW_ISO = '2026-12-31T12:00:00.000Z';
const FIXED_TODAY_ISO = formatLondonDateIso(FIXED_NOW_ISO);
const addDaysIso = (iso: string, days: number) =>
  toIsoDate(addDays(new Date(`${iso}T12:00:00Z`), days));
const FIXED_TOMORROW_ISO = addDaysIso(FIXED_TODAY_ISO, 1);
const FIXED_NEXT_7_ISO = addDaysIso(FIXED_TODAY_ISO, 7);
const FIXED_NEXT_14_ISO = addDaysIso(FIXED_TODAY_ISO, 14);

const cmpC = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

async function runAs<T>(
  actorId: string,
  roles: string[],
  mfaVerified: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return runAsTestActor(actorId, fn, { roles, mfaVerified });
}

function isLegacyOpen(m: Matter): boolean {
  return m.matterStatusId !== 'matter_status.closed';
}

function assertBoundedListParity(
  actualIds: readonly string[],
  expectedOrderedIds: readonly string[],
  limit: number,
  label: string,
) {
  if (expectedOrderedIds.length <= limit) {
    expect(actualIds, `${label} (exact ordered set <= ${limit})`).toEqual(
      expectedOrderedIds,
    );
  } else {
    expect(actualIds, `${label} (first ${limit} in agreed order)`).toEqual(
      expectedOrderedIds.slice(0, limit),
    );
  }
}

interface LegacyDateEntry {
  matterId: string;
  fieldId: string;
  label: string;
  dateIso: string;
  title: string;
}

function computeLegacyDates(matters: readonly Matter[]): LegacyDateEntry[] {
  const out: LegacyDateEntry[] = [];
  for (const m of matters) {
    for (const d of extractCriticalDates(m)) {
      const dateIso = d.date.trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) continue;
      out.push({
        matterId: m.id,
        fieldId: d.fieldId,
        label: d.label,
        dateIso,
        title: m.title ?? '',
      });
    }
  }
  return out;
}

interface LegacyMatterMetrics {
  openCount: number;
  closedCount: number;
  myActiveCount: number;
  supervisedCount: number;
  openingsCount: number;
  conflictsPendingCount: number;
  highRiskOpenCount: number;
  completions7dAllCount: number;
  toDoScope: 'personal' | 'all';
  toDoOverdueCount: number;
  toDoTodayCount: number;
  toDoTomorrowCount: number;
  toDoExpectedKeys: string[];
  myActiveIdsOrdered: string[];
  openingsIdsOrdered: string[];
  conflictsIdsOrdered: string[];
  highRiskIdsOrdered: string[];
  keyDates14dCount: number;
  keyDates14dKeysOrdered: string[];
  upcoming7dCount: number;
  upcoming7dKeysOrdered: string[];
  workloadByPersonId: Record<string, number>;
  partnerAttentionCddIdsOrdered: string[];
  partnerAttentionCddTotal: number;
}

function computeLegacyMatterMetrics(params: {
  visibleMatters: readonly Matter[];
  values: ChoiceValue[];
  effectiveWorkPersonId: string;
  currentUserId: string;
  activeRoleKey: string;
  supportedFeIds: readonly string[];
  canViewCdd: boolean;
  excludeAttentionNumbers: ReadonlySet<string>;
}): LegacyMatterMetrics {
  const {
    visibleMatters,
    values,
    effectiveWorkPersonId,
    currentUserId,
    activeRoleKey,
    supportedFeIds,
    canViewCdd,
    excludeAttentionNumbers,
  } = params;

  const base = visibleMatters.filter((m) => m.clientId !== 'O-KEYDATE-STUB');
  const openMatters = base.filter(isLegacyOpen);
  const closedMatters = base.filter((m) => m.matterStatusId === 'matter_status.closed');

  const safeTeam = (m: Matter): string[] =>
    Array.isArray(m.teamMemberIds) ? m.teamMemberIds : [];

  const myActiveMatters = openMatters
    .filter(
      (m) =>
        m.leadFeeEarnerId === effectiveWorkPersonId ||
        m.responsiblePartnerId === effectiveWorkPersonId ||
        safeTeam(m).includes(effectiveWorkPersonId),
    )
    .sort((a, b) => cmpC(a.id, b.id));

  const supervisedMatters = openMatters.filter(
    (m) =>
      m.supervisingPartnerId === effectiveWorkPersonId ||
      m.responsiblePartnerId === effectiveWorkPersonId,
  );

  const openingsMatters = base
    .filter((m) => isMatterOpeningInProgress(m, values))
    .sort((a, b) => {
      const ca = a.createdAt ? new Date(a.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
      const cb = b.createdAt ? new Date(b.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
      if (ca !== cb) return ca - cb;
      return cmpC(a.id, b.id);
    });

  const conflictsMatters = base
    .filter((m) => isMatterConflictCheckAwaitingDecision(m))
    .sort((a, b) => {
      const ca = a.createdAt ? new Date(a.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
      const cb = b.createdAt ? new Date(b.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
      if (ca !== cb) return ca - cb;
      return cmpC(a.id, b.id);
    });

  const criticalSet = new Set<string>(['risk_rating.critical']);
  for (const v of values) {
    if (v.listKey === 'risk_rating' && v.systemKey === 'critical') criticalSet.add(v.id);
  }
  const highRiskMatters = openMatters
    .filter((m) => isHighOrCriticalRiskRating(m.riskRatingId, values))
    .sort((a, b) => {
      const ra = a.riskRatingId && criticalSet.has(a.riskRatingId) ? 0 : 1;
      const rb = b.riskRatingId && criticalSet.has(b.riskRatingId) ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return cmpC(a.id, b.id);
    });

  const relevantIds = new Set<string>([
    effectiveWorkPersonId,
    currentUserId,
    ...(activeRoleKey === 'legal_secretary' ? supportedFeIds : []),
  ]);
  const toDoPersonalMatters = openMatters.filter(
    (m) =>
      (m.leadFeeEarnerId && relevantIds.has(m.leadFeeEarnerId)) ||
      (m.responsiblePartnerId && relevantIds.has(m.responsiblePartnerId)) ||
      (m.supervisingPartnerId && relevantIds.has(m.supervisingPartnerId)) ||
      (m.relationshipPartnerId && relevantIds.has(m.relationshipPartnerId)) ||
      safeTeam(m).some((pid) => relevantIds.has(pid)),
  );
  const toDoScope: 'personal' | 'all' = toDoPersonalMatters.length > 0 ? 'personal' : 'all';
  const toDoSource = toDoScope === 'personal' ? toDoPersonalMatters : openMatters;
  const toDoAllDates = computeLegacyDates(toDoSource).filter(
    (d) => cmpC(d.dateIso, FIXED_TOMORROW_ISO) <= 0,
  );
  const toDoOverdue = toDoAllDates.filter((d) => cmpC(d.dateIso, FIXED_TODAY_ISO) < 0);
  const toDoToday = toDoAllDates.filter((d) => d.dateIso === FIXED_TODAY_ISO);
  const toDoTomorrow = toDoAllDates.filter((d) => d.dateIso === FIXED_TOMORROW_ISO);

  const sortBucket = (arr: LegacyDateEntry[]) =>
    [...arr].sort((a, b) => {
      const d = cmpC(a.dateIso, b.dateIso);
      if (d !== 0) return d;
      const la = `${a.label} — ${a.title}`;
      const lb = `${b.label} — ${b.title}`;
      const t = cmpC(la, lb);
      if (t !== 0) return t;
      const m = cmpC(a.matterId, b.matterId);
      if (m !== 0) return m;
      return cmpC(a.fieldId, b.fieldId);
    });

  const toDoExpectedKeys = [
    ...sortBucket(toDoOverdue).slice(0, 50),
    ...sortBucket(toDoToday).slice(0, 50),
    ...sortBucket(toDoTomorrow).slice(0, 50),
  ].map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`);

  const completions7dAllCount = computeLegacyDates(openMatters).filter(
    (d) => cmpC(d.dateIso, FIXED_TODAY_ISO) >= 0 && cmpC(d.dateIso, FIXED_NEXT_7_ISO) <= 0,
  ).length;

  const keyDates14dAll = computeLegacyDates(myActiveMatters)
    .filter(
      (d) => cmpC(d.dateIso, FIXED_TODAY_ISO) >= 0 && cmpC(d.dateIso, FIXED_NEXT_14_ISO) <= 0,
    )
    .sort((a, b) => cmpC(a.dateIso, b.dateIso) || cmpC(a.matterId, b.matterId) || cmpC(a.fieldId, b.fieldId));

  const upcomingSource =
    supportedFeIds.length === 0
      ? openMatters
      : openMatters.filter(
          (m) =>
            (m.leadFeeEarnerId && supportedFeIds.includes(m.leadFeeEarnerId)) ||
            safeTeam(m).some((pid) => supportedFeIds.includes(pid)),
        );
  const upcoming7dAll = computeLegacyDates(upcomingSource)
    .filter(
      (d) => cmpC(d.dateIso, FIXED_TODAY_ISO) >= 0 && cmpC(d.dateIso, FIXED_NEXT_7_ISO) <= 0,
    )
    .sort((a, b) => cmpC(a.dateIso, b.dateIso) || cmpC(a.matterId, b.matterId) || cmpC(a.fieldId, b.fieldId));

  const workloadByPersonId: Record<string, number> = {};
  for (const m of openMatters) {
    const seen = new Set<string>();
    if (m.leadFeeEarnerId) seen.add(m.leadFeeEarnerId);
    for (const pid of safeTeam(m)) {
      if (pid) seen.add(pid);
    }
    for (const pid of seen) {
      workloadByPersonId[pid] = (workloadByPersonId[pid] ?? 0) + 1;
    }
  }

  const cddAttentionAll = canViewCdd
    ? supervisedMatters
        .filter(
          (m) =>
            isHighOrCriticalRiskRating(m.riskRatingId, values) &&
            !['Verified', 'Not required', 'Not available to you'].includes(m.amlStatus ?? '') &&
            !excludeAttentionNumbers.has(m.matterNumber),
        )
        .sort((a, b) => cmpC(a.id, b.id))
    : [];

  return {
    openCount: openMatters.length,
    closedCount: closedMatters.length,
    myActiveCount: myActiveMatters.length,
    supervisedCount: supervisedMatters.length,
    openingsCount: openingsMatters.length,
    conflictsPendingCount: conflictsMatters.length,
    highRiskOpenCount: highRiskMatters.length,
    completions7dAllCount,
    toDoScope,
    toDoOverdueCount: toDoOverdue.length,
    toDoTodayCount: toDoToday.length,
    toDoTomorrowCount: toDoTomorrow.length,
    toDoExpectedKeys,
    myActiveIdsOrdered: myActiveMatters.map((m) => m.id),
    openingsIdsOrdered: openingsMatters.map((m) => m.id),
    conflictsIdsOrdered: conflictsMatters.map((m) => m.id),
    highRiskIdsOrdered: highRiskMatters.map((m) => m.id),
    keyDates14dCount: keyDates14dAll.length,
    keyDates14dKeysOrdered: keyDates14dAll.map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`),
    upcoming7dCount: upcoming7dAll.length,
    upcoming7dKeysOrdered: upcoming7dAll.map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`),
    workloadByPersonId,
    partnerAttentionCddIdsOrdered: cddAttentionAll.map((m) => m.id),
    partnerAttentionCddTotal: cddAttentionAll.length,
  };
}

describe('S2-04b-2: Full Home matters parity, edge cases, barriers, connections & isolation', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('matches legacy full-list matter metrics and ordered rows across all 8 roles, custom_all_s204b2, custom_empty_s204b2, previewRole, and showsWorkOfId (every metric > 0)', async () => {
    const adminCtx = testTenantCtx('P-000004');
    const matterRepo = new TenantMatterRepository();
    const catRepo = new TenantCatalogueRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    const values = await catRepo.listAllChoiceValues<ChoiceValue>(adminCtx);
    const prospectiveId = valueBySystemKey(values, 'matter_status', 'prospective')!.id;
    const teams = await hrRepo.listAllTeams<Team>(adminCtx);
    const teamId = teams[0]!.id;
    const template = (
      await matterRepo.listVisibleMatters<Matter>(adminCtx, {
        viewerId: 'P-000004',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    // Seed awkward & rich matters so EVERY tracked figure is > 0 across scenarios
    await matterRepo.withTenantTransaction(adminCtx, async (tx) => {
      const insertMatter = async (
        id: string,
        num: string,
        overrides: Record<string, unknown>,
      ) => {
        await tx.query(
          `INSERT INTO public.matters (
             tenant_id, id, row_version, matter_number, title, client_type, client_id,
             practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
             responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
             risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
             engagement_letter_status, destruction_date, created_at, updated_at,
             additional_client_ids_json, restricted_access_user_ids_json,
             fields_json, custom_fields_json, opening_record_json, milestones_json,
             conflict_check_record_json
           )
           SELECT
             tenant_id, $3, 1, $4, $5, client_type, client_id,
             practice_area_id, work_type_subcategory_id, $6, current_stage_id,
             $7, $8, $9, $10,
             $11, $12, $13, $14,
             'Signed & returned', $15, $16::timestamptz, NOW(),
             '[]'::jsonb, $17::jsonb,
             $18::jsonb, '{}'::jsonb, $19::jsonb, $20::jsonb,
             $21::jsonb
           FROM public.matters
           WHERE tenant_id = $1 AND id = $2`,
          [
            adminCtx.tenantId,
            template.id,
            id,
            num,
            String(overrides.title ?? id),
            overrides.statusId ?? 'matter_status.active',
            overrides.responsiblePartnerId ?? 'P-000001',
            overrides.leadFeeEarnerId ?? 'P-000002',
            overrides.supervisorId ?? 'P-000001',
            teamId,
            overrides.riskRatingId ?? 'risk_rating.low',
            overrides.conflictStatus ?? 'Cleared',
            Boolean(overrides.isStaffMatter ?? false),
            Boolean(overrides.hasEthicalWall ?? false),
            overrides.destructionDate ?? null,
            overrides.createdAt ?? '2026-01-01T10:00:00Z',
            JSON.stringify(overrides.restrictedUsers ?? []),
            JSON.stringify(overrides.fields ?? {}),
            JSON.stringify(overrides.openingRecord ?? {}),
            JSON.stringify(overrides.milestones ?? {}),
            overrides.conflictRecord === undefined
              ? null
              : JSON.stringify(overrides.conflictRecord),
          ],
        );
      };

      // Opening in progress + unrecognised legacy conflict status + JSON null conflict_check_record & decision
      await insertMatter('MAT-PAR-OPENING', 'PAR-OPEN-01', {
        title: 'Opening In Progress Legacy',
        statusId: prospectiveId,
        conflictStatus: 'Escalated custom status',
        conflictRecord: null,
        openingRecord: { teamMemberIds: ['P-000002'], conflictDecision: null, amlStatus: 'Pending' },
        riskRatingId: 'risk_rating.high',
        createdAt: '2025-06-01T09:00:00Z',
      });
      // Blank legacy status + missing status_id + non-array teamMemberIds + awkward dates
      await insertMatter('MAT-PAR-AWK', 'PAR-AWK-01', {
        title: 'Awkward Dates & Missing Status',
        statusId: null,
        conflictStatus: '',
        conflictRecord: null,
        riskRatingId: 'risk_rating.critical',
        destructionDate: '2026-12-30',
        openingRecord: { teamMemberIds: 'not-an-array', amlStatus: 'CMI incomplete' },
        fields: {
          'FG02-008': '2026-12-31',
          'FG02-011': { primary: '2027-01-01', secondary: '2027-01-05' },
          'FG04-007': { primary: 'bad-date', secondary: '2027-01-02', date: '2027-01-09' },
          'FA01-03': '2027-01-10',
          customKeyDates: [{ id: 'CKD-PAR-1', label: 'Custom Hearing', date: '2027-01-03' }],
        },
        milestones: { targetCompletionAt: '2026-12-29T10:00:00Z' },
        createdAt: '2025-07-01T09:00:00Z',
      });
      // Merged matter (still counted on Home)
      await insertMatter('MAT-PAR-MERGED', 'PAR-MRG-01', {
        title: 'Merged High Risk Matter',
        statusId: 'matter_status.active',
        riskRatingId: 'risk_rating.high',
        openingRecord: {
          teamMemberIds: ['P-000002'],
          amlStatus: 'Pending',
          mergedIntoId: template.id,
        },
        milestones: { targetCompletionAt: '2027-01-02' },
      });
      // Staff matter (restricted to P-000003 & P-000001 only — P-000002 MUST NOT see it)
      await insertMatter('MAT-PAR-STAFF', 'PAR-STF-01', {
        title: 'Staff Restricted Matter',
        statusId: 'matter_status.active',
        riskRatingId: 'risk_rating.critical',
        isStaffMatter: true,
        restrictedUsers: ['P-000001', 'P-000003'],
        conflictStatus: 'Pending conflict review',
        milestones: { targetCompletionAt: '2026-12-31' },
      });
      // Barred matter (P-000003 allowed, P-000001 & P-000002 denied — overrides restricted access!)
      await insertMatter('MAT-PAR-BARRED', 'PAR-BAR-01', {
        title: 'Barrier Restricted Matter',
        statusId: 'matter_status.active',
        riskRatingId: 'risk_rating.critical',
        hasEthicalWall: true,
        restrictedUsers: ['P-000003'],
        conflictStatus: 'Pending conflict review',
        milestones: { targetCompletionAt: '2026-12-31' },
      });
      // Closed matter (ensures closedCount > 0)
      await insertMatter('MAT-PAR-CLOSED', 'PAR-CLS-01', {
        title: 'Closed Matter',
        statusId: 'matter_status.closed',
        conflictStatus: 'Cleared',
      });
      // R1061: Matters proving showsWorkOfId applies the SIGNED-IN demo viewer's barriers/staff limits
      await insertMatter('MAT-PAR-P1-BARRED', 'PAR-P1B-01', {
        title: 'P1 Allowed Barred From P45',
        statusId: 'matter_status.active',
        riskRatingId: 'risk_rating.high',
        hasEthicalWall: true,
        restrictedUsers: ['P-000001', 'P-000003'],
        responsiblePartnerId: 'P-000001',
        supervisorId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        conflictStatus: 'Pending conflict review',
        milestones: { targetCompletionAt: '2026-12-31' },
      });
      await insertMatter('MAT-PAR-P2-STAFF', 'PAR-P2S-01', {
        title: 'P2 Allowed Staff Hidden From P44',
        statusId: 'matter_status.active',
        riskRatingId: 'risk_rating.high',
        isStaffMatter: true,
        restrictedUsers: ['P-000002', 'P-000003'],
        responsiblePartnerId: 'P-000001',
        supervisorId: 'P-000001',
        leadFeeEarnerId: 'P-000002',
        conflictStatus: 'Pending conflict review',
        milestones: { targetCompletionAt: '2026-12-31' },
      });
    });

    await barrierRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           approved_by_person_id, approved_at, created_by_person_id, updated_by_person_id, created_at
         ) VALUES
         ($1, 'BR-PAR-S204B2', 'Parity Barrier', 'Test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW()),
         ($1, 'BR-PAR-P1-ONLY', 'P1 Only Barrier', 'Test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_targets (tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at)
         VALUES
         ($1, 'BR-PAR-S204B2', 'matter', 'MAT-PAR-BARRED', 'P-000003', NOW()),
         ($1, 'BR-PAR-P1-ONLY', 'matter', 'MAT-PAR-P1-BARRED', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_principals (tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at)
         VALUES
         ($1, 'BR-PAR-S204B2', 'P-000003', 'allow', 'P-000003', NOW()),
         ($1, 'BR-PAR-P1-ONLY', 'P-000001', 'allow', 'P-000003', NOW()),
         ($1, 'BR-PAR-P1-ONLY', 'P-000003', 'allow', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
    });

    // Save custom_all_s204b2 (every matter card & panel) and custom_empty_s204b2 (no matter data)
    const defaultRoles = createDefaultRoleConfigs();
    const cfg = await catRepo.getHomePagesConfig<{
      roles: ReturnType<typeof createDefaultRoleConfigs>;
      firmSettings: {
        demoMode: boolean;
        workingDayPaceHours: number;
        wipAgeThresholdDays: number;
        debtOverdueThresholdDays: number;
        callbackSlaOverdueMinutes: number;
      };
      lastViewingRoleByUserId: Record<string, string>;
      updatedAt: string;
      updatedById: string;
    }>(adminCtx);
    await runAs('P-000004', ['admin'], true, () =>
      saveHomePagesConfig(
        {
          roles: [
            ...defaultRoles,
            {
              key: 'custom_all_s204b2',
              label: 'All Matter Panels',
              shortLabel: 'All Matters',
              purpose: 'Parity check across every matter card and panel.',
              headlineCardIds: [
                'fe_active_matters',
                'pt_supervised_matters',
                'ls_matter_openings',
                'ls_completions_7d',
                'rc_conflicts_pending',
                'rc_high_risk_matters',
                'mp_open_matters',
              ],
              primaryPanels: [
                'to_do',
                'my_active_matters',
                'key_dates_and_deadlines',
                'matter_openings_in_progress',
                'upcoming_completions_and_filings',
                'matters_needing_partner_attention',
                'team_workload_and_utilisation',
                'conflict_checks_awaiting_decision',
                'high_risk_matters_and_pep_register',
                'wip_ready_to_bill_and_aged_debt',
                'disbursements_and_invoices_to_log',
                'sign_offs_and_approvals',
              ],
              summaryPanels: [],
            },
            {
              key: 'custom_empty_s204b2',
              label: 'Empty Matter Role',
              shortLabel: 'No Matters',
              purpose: 'Verifies 0 matter queries when no matter card or panel is shown.',
              headlineCardIds: [],
              primaryPanels: ['firm_risk_and_exceptions_register'],
              summaryPanels: [],
            },
          ],
          firmSettings: cfg?.firmSettings ?? {
            demoMode: false,
            workingDayPaceHours: 7,
            wipAgeThresholdDays: 90,
            debtOverdueThresholdDays: 60,
            callbackSlaOverdueMinutes: 120,
          },
        },
        'P-000004',
        { mfaVerified: true },
      ),
    );

    const maxSeen: Record<string, number> = {};
    const trackMax = (k: string, v: number) => {
      maxSeen[k] = Math.max(maxSeen[k] ?? 0, v);
    };

    const REQUIRED_PARITY_METRICS = [
      'openCount',
      'closedCount',
      'myActiveCount',
      'supervisedCount',
      'openingsCount',
      'conflictsPendingCount',
      'highRiskOpenCount',
      'completions7dAllCount',
      'toDoOverdueCount',
      'toDoTodayCount',
      'toDoTomorrowCount',
      'keyDates14dCount',
      'upcoming7dCount',
      'workloadPeople',
      'partnerAttentionCddTotal',
    ] as const;

    const scenarios: Array<{
      actorId: string;
      roles: string[];
      mfa: boolean;
      previewRole?: string;
      expectedEffectiveWorkPersonId?: string;
      label: string;
      hasRestricted: boolean;
    }> = [
      { actorId: 'P-000002', roles: ['fee_earner'], mfa: false, label: 'fee_earner', hasRestricted: false },
      { actorId: 'P-000001', roles: ['partner'], mfa: false, label: 'partner', hasRestricted: true },
      { actorId: 'P-000010', roles: ['legal_secretary'], mfa: false, label: 'legal_secretary', hasRestricted: false },
      { actorId: 'P-000042', roles: ['enquiries_coordinator'], mfa: false, label: 'enquiries_coordinator', hasRestricted: false },
      { actorId: 'P-000009', roles: ['finance'], mfa: false, label: 'finance', hasRestricted: false },
      { actorId: 'P-000003', roles: ['risk_compliance'], mfa: true, label: 'risk_compliance', hasRestricted: true },
      { actorId: 'P-000038', roles: ['managing_partner'], mfa: false, label: 'managing_partner', hasRestricted: true },
      { actorId: 'P-000004', roles: ['admin'], mfa: true, label: 'admin', hasRestricted: true },
      { actorId: 'P-000001', roles: ['partner'], mfa: false, previewRole: 'custom_all_s204b2', label: 'custom_all_s204b2', hasRestricted: true },
      { actorId: 'P-000002', roles: ['fee_earner'], mfa: false, previewRole: 'risk_compliance', label: 'previewRole_risk', hasRestricted: false },
      {
        actorId: 'P-000045',
        roles: ['partner', 'fee_earner'],
        mfa: false,
        previewRole: 'custom_all_s204b2',
        expectedEffectiveWorkPersonId: 'P-000001',
        label: 'demo_showsWorkOf_P1_as_P45',
        hasRestricted: true,
      },
      {
        actorId: 'P-000044',
        roles: ['fee_earner'],
        mfa: false,
        expectedEffectiveWorkPersonId: 'P-000002',
        label: 'demo_showsWorkOf_P2_as_P44',
        hasRestricted: false,
      },
    ];

    const baseCfg = getActiveTenantConfiguration();
    setActiveTenantConfigForTesting({
      ...baseCfg,
      featureFlags: { ...baseCfg.featureFlags, enableDemoMode: true },
    });
    try {
    for (const s of scenarios) {
      const actual = await runAs(s.actorId, s.roles, s.mfa, () =>
        loadHomePageData(
          s.actorId,
          s.previewRole ? { previewRole: s.previewRole } : undefined,
          { nowIso: FIXED_NOW_ISO },
        ),
      );
      if (s.expectedEffectiveWorkPersonId) {
        expect(actual.shell.currentUserId, `${s.label} currentUserId`).toBe(s.actorId);
        expect(actual.shell.effectiveWorkPerson.id, `${s.label} effectiveWorkPerson.id`).toBe(
          s.expectedEffectiveWorkPersonId,
        );
      }
      const actorCtx = testTenantCtx(s.actorId, { roles: s.roles });
      const visibleMatters = await matterRepo.listVisibleMatters<Matter>(actorCtx, {
        viewerId: s.actorId,
        hasRestrictedMatterAccess: actual.shell.hasRestrictedMatterAccess,
        canViewCdd: actual.canViewCdd,
      });

      const excludeAttentionNumbers = new Set<string>();
      for (const mf of actual.matterFinance?.allMatterFins ?? []) {
        const overdueDays = mf.max_invoice_days_past_due ?? 0;
        const estPct = mf.estimate_used_pct ? Math.round(mf.estimate_used_pct * 100) : 0;
        if ((overdueDays > 60 && mf.outstanding_debt > 0) || estPct >= 85) {
          excludeAttentionNumbers.add(mf.matter_code);
        }
      }
      const supportedFeIds =
        actual.shell.effectiveWorkPerson.supportsIds &&
        actual.shell.effectiveWorkPerson.supportsIds.length > 0
          ? actual.shell.effectiveWorkPerson.supportsIds
          : actual.shell.currentUser.supportsIds ?? [];

      const leg = computeLegacyMatterMetrics({
        visibleMatters,
        values: actual.shell.values,
        effectiveWorkPersonId: actual.shell.effectiveWorkPerson.id,
        currentUserId: actual.shell.currentUserId,
        activeRoleKey: actual.activeRoleKey,
        supportedFeIds,
        canViewCdd: actual.canViewCdd,
        excludeAttentionNumbers,
      });

      const bm = actual.homeBoundedData.matters;
      const needs = resolveHomeRoleDataNeeds(actual.shell.homePagesConfig, actual.activeRoleKey);
      if (!needs.needsMatters) {
        expect(bm, `${s.label}: expected matters bundle to be null`).toBeNull();
        continue;
      }
      expect(bm, `${s.label}: expected matters bundle`).not.toBeNull();

      if (needs.needsMatterSummary) {
        expect(bm!.summary.openCount, `${s.label} openCount`).toBe(leg.openCount);
        expect(bm!.summary.closedCount, `${s.label} closedCount`).toBe(leg.closedCount);
        expect(bm!.summary.myActiveCount, `${s.label} myActiveCount`).toBe(leg.myActiveCount);
        expect(bm!.summary.supervisedCount, `${s.label} supervisedCount`).toBe(leg.supervisedCount);
        expect(bm!.summary.openingsCount, `${s.label} openingsCount`).toBe(leg.openingsCount);
        expect(bm!.summary.conflictsPendingCount, `${s.label} conflictsPendingCount`).toBe(leg.conflictsPendingCount);
        expect(bm!.summary.highRiskOpenCount, `${s.label} highRiskOpenCount`).toBe(leg.highRiskOpenCount);
        trackMax('openCount', leg.openCount);
        trackMax('closedCount', leg.closedCount);
        trackMax('myActiveCount', leg.myActiveCount);
        trackMax('supervisedCount', leg.supervisedCount);
        trackMax('openingsCount', leg.openingsCount);
        trackMax('conflictsPendingCount', leg.conflictsPendingCount);
        trackMax('highRiskOpenCount', leg.highRiskOpenCount);
      }
      if (needs.needsMatterCompletions7dAllCount) {
        expect(bm!.summary.completions7dAllCount, `${s.label} completions7dAllCount`).toBe(leg.completions7dAllCount);
        trackMax('completions7dAllCount', leg.completions7dAllCount);
      }
      if (needs.needsMyActiveMatters) {
        assertBoundedListParity(bm!.myActiveMatters.items.map((m) => m.id), leg.myActiveIdsOrdered, 25, `${s.label} myActiveMatters`);
      }
      if (needs.needsMatterOpenings) {
        assertBoundedListParity(bm!.matterOpenings.items.map((m) => m.id), leg.openingsIdsOrdered, 25, `${s.label} matterOpenings`);
      }
      if (needs.needsMatterConflicts) {
        assertBoundedListParity(bm!.conflictChecks.items.map((m) => m.id), leg.conflictsIdsOrdered, 25, `${s.label} conflictChecks`);
      }
      if (needs.needsMatterHighRisk) {
        assertBoundedListParity(bm!.highRiskMatters.items.map((m) => m.id), leg.highRiskIdsOrdered, 25, `${s.label} highRiskMatters`);
      }
      if (needs.needsMatterToDoDates) {
        expect(bm!.toDoScope, `${s.label} toDoScope`).toBe(leg.toDoScope);
        expect(bm!.toDoCounts.overdue, `${s.label} toDoOverdue`).toBe(leg.toDoOverdueCount);
        expect(bm!.toDoCounts.today, `${s.label} toDoToday`).toBe(leg.toDoTodayCount);
        expect(bm!.toDoCounts.tomorrow, `${s.label} toDoTomorrow`).toBe(leg.toDoTomorrowCount);
        expect(
          bm!.toDoDateItems.map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`),
          `${s.label} toDoDateItems`,
        ).toEqual(leg.toDoExpectedKeys);
        trackMax('toDoOverdueCount', leg.toDoOverdueCount);
        trackMax('toDoTodayCount', leg.toDoTodayCount);
        trackMax('toDoTomorrowCount', leg.toDoTomorrowCount);
      }
      if (needs.needsMatterKeyDates14d) {
        expect(bm!.keyDates14d.totalCount, `${s.label} keyDates14d.totalCount`).toBe(leg.keyDates14dCount);
        assertBoundedListParity(
          bm!.keyDates14d.items.map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`),
          leg.keyDates14dKeysOrdered,
          25,
          `${s.label} keyDates14d`,
        );
        trackMax('keyDates14dCount', leg.keyDates14dCount);
      }
      if (needs.needsMatterUpcoming7d) {
        expect(bm!.upcomingCompletions7d.totalCount, `${s.label} upcoming7d.totalCount`).toBe(leg.upcoming7dCount);
        assertBoundedListParity(
          bm!.upcomingCompletions7d.items.map((d) => `${d.matterId}:${d.fieldId}:${d.dateIso}`),
          leg.upcoming7dKeysOrdered,
          25,
          `${s.label} upcomingCompletions7d`,
        );
        trackMax('upcoming7dCount', leg.upcoming7dCount);
      }
      if (needs.needsMatterWorkload) {
        expect(bm!.workloadOpenMattersByPersonId, `${s.label} workloadOpenMattersByPersonId`).toEqual(leg.workloadByPersonId);
        trackMax('workloadPeople', Object.keys(leg.workloadByPersonId).length);
      }
      if (needs.needsPartnerAttention && actual.canViewCdd) {
        const pAttn = actual.homeBoundedData.matterPostFinance?.partnerAttentionCdd;
        expect(pAttn?.totalCount, `${s.label} partnerAttentionCdd.totalCount`).toBe(leg.partnerAttentionCddTotal);
        assertBoundedListParity(
          (pAttn?.items ?? []).map((m) => m.id),
          leg.partnerAttentionCddIdsOrdered,
          6,
          `${s.label} partnerAttentionCdd`,
        );
        trackMax('partnerAttentionCddTotal', leg.partnerAttentionCddTotal);
      }

      // Verify staff & barrier isolation with positive control (P-000003 CAN see both!)
      const allReturnedMatterIds = new Set(actual.matters.map((m) => m.id));
      if (s.actorId === 'P-000003') {
        expect(allReturnedMatterIds.has('MAT-PAR-BARRED') || visibleMatters.some((m) => m.id === 'MAT-PAR-BARRED')).toBe(true);
        expect(visibleMatters.some((m) => m.id === 'MAT-PAR-STAFF')).toBe(true);
      } else {
        expect(allReturnedMatterIds.has('MAT-PAR-BARRED'), `${s.label} must not see barred matter`).toBe(false);
        if (s.actorId === 'P-000001') {
          expect(visibleMatters.some((m) => m.id === 'MAT-PAR-STAFF'), `${s.label} is allowed on MAT-PAR-STAFF`).toBe(true);
        } else if (!actual.shell.hasRestrictedMatterAccess) {
          expect(allReturnedMatterIds.has('MAT-PAR-STAFF'), `${s.label} must not see staff matter`).toBe(false);
        }
      }
      // R1061: Positive & negative controls proving signed-in demo user's own barriers/staff limits apply
      if (s.actorId === 'P-000001') {
        expect(visibleMatters.some((m) => m.id === 'MAT-PAR-P1-BARRED'), 'P-000001 must see MAT-PAR-P1-BARRED').toBe(true);
      } else if (s.actorId === 'P-000045') {
        expect(visibleMatters.some((m) => m.id === 'MAT-PAR-P1-BARRED'), 'P-000045 must NOT see MAT-PAR-P1-BARRED').toBe(false);
        expect(allReturnedMatterIds.has('MAT-PAR-P1-BARRED'), 'P-000045 Home must NOT contain MAT-PAR-P1-BARRED').toBe(false);
      }
      if (s.actorId === 'P-000002') {
        expect(visibleMatters.some((m) => m.id === 'MAT-PAR-P2-STAFF'), 'P-000002 must see MAT-PAR-P2-STAFF').toBe(true);
      } else if (s.actorId === 'P-000044') {
        expect(visibleMatters.some((m) => m.id === 'MAT-PAR-P2-STAFF'), 'P-000044 must NOT see MAT-PAR-P2-STAFF').toBe(false);
        expect(allReturnedMatterIds.has('MAT-PAR-P2-STAFF'), 'P-000044 Home must NOT contain MAT-PAR-P2-STAFF').toBe(false);
      }
    }
    } finally {
      setActiveTenantConfigForTesting(baseCfg as unknown as Record<string, unknown>);
    }

    // R1061: Assert EVERY name in the fixed required list was recorded and strictly > 0!
    for (const key of REQUIRED_PARITY_METRICS) {
      expect(maxSeen[key] ?? 0, `Expected required metric ${key} > 0 in at least one scenario`).toBeGreaterThan(0);
    }

    // R1061: custom_empty_s204b2 runs ZERO matter repository calls (verified via spies)
    const matterMethodSpies = [
      vi.spyOn(TenantMatterRepository.prototype, 'getHomeMattersBundle'),
      vi.spyOn(TenantMatterRepository.prototype, 'listHomeMatterFinanceMatches'),
      vi.spyOn(TenantMatterRepository.prototype, 'listHomePartnerAttentionCddMatters'),
      vi.spyOn(TenantMatterRepository.prototype, 'listMattersByIds'),
      vi.spyOn(TenantMatterRepository.prototype, 'listVisibleMatters'),
    ];
    try {
      const emptyData = await runAs('P-000004', ['admin'], true, () =>
        loadHomePageData('P-000004', { previewRole: 'custom_empty_s204b2' }, { nowIso: FIXED_NOW_ISO }),
      );
      expect(emptyData.homeBoundedData.matters).toBeNull();
      expect(emptyData.homeBoundedData.matterPostFinance).toBeNull();
      expect(emptyData.matters).toEqual([]);
      for (const spy of matterMethodSpies) {
        expect(spy, `Expected 0 calls to ${spy.getMockName()}`).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of matterMethodSpies) {
        spy.mockRestore();
      }
    }
  }, 90_000);

  it('R1061: real loadHomePageData finance panels match legacy rules with >25 matters, closed supported matter, different PMS code, and zero-supervised partner', async () => {
    const adminCtx = testTenantCtx('P-000004');
    const matterRepo = new TenantMatterRepository();
    const pmsRepo = new TenantPmsRepository();
    const catRepo = new TenantCatalogueRepository();
    const base = (
      await matterRepo.listVisibleMatters<Matter>(adminCtx, {
        viewerId: 'P-000004',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    const pmsCodes = [
      ...Array.from({ length: 28 }, (_, i) => `FINP-${String(i + 1).padStart(2, '0')}`),
      'PMS-DIFF-99',
    ];
    const matterIds = [
      ...Array.from({ length: 28 }, (_, i) => `MAT-FINP-${String(i + 1).padStart(2, '0')}`),
      'MAT-FINP-DIFF',
    ];
    const clearSyntheticPmsRows = async () => {
      await pmsRepo.withTenantTransaction(adminCtx, async (tx) => {
        await tx.query(
          `DELETE FROM public.pms_links WHERE tenant_id = $1 AND onesquared_id = ANY($2::text[])`,
          [adminCtx.tenantId, matterIds],
        );
        await tx.query(
          `DELETE FROM public.pms_disbursements WHERE tenant_id = $1 AND matter_code = ANY($2::text[])`,
          [adminCtx.tenantId, pmsCodes],
        );
        await tx.query(
          `DELETE FROM public.pms_time_entries WHERE tenant_id = $1 AND matter_code = ANY($2::text[])`,
          [adminCtx.tenantId, pmsCodes],
        );
        await tx.query(
          `DELETE FROM public.pms_matters WHERE tenant_id = $1 AND matter_code = ANY($2::text[])`,
          [adminCtx.tenantId, pmsCodes],
        );
      });
    };
    // resetAllDemoData keeps PMS extract tables, so clear our synthetic rows before seeding and in finally.
    await clearSyntheticPmsRows();
    try {

    // Seed 27 open matters + 1 closed matter + 1 open matter with a different PMS code (PMS-DIFF-99)
    await matterRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-FINP-' || lpad(g::text, 2, '0'), 1,
           'FINP-' || lpad(g::text, 2, '0'), 'Finance Panel Matter ' || g,
           client_type, client_id, practice_area_id, work_type_subcategory_id,
           CASE WHEN g = 28 THEN 'matter_status.closed' ELSE 'matter_status.active' END,
           current_stage_id, 'P-000001', 'P-000002', 'P-000001', team_id,
           'risk_rating.low', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"teamMemberIds":[]}'::jsonb, '{}'::jsonb
         FROM public.matters, generate_series(1, 28) g
         WHERE tenant_id = $1 AND id = $2`,
        [adminCtx.tenantId, base.id],
      );
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-FINP-DIFF', 1,
           'LOCAL-DIFF-99', 'Different PMS Code Matter',
           client_type, client_id, practice_area_id, work_type_subcategory_id,
           'matter_status.active', current_stage_id, 'P-000001', 'P-000002', 'P-000001', team_id,
           'risk_rating.low', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"teamMemberIds":[]}'::jsonb, '{}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [adminCtx.tenantId, base.id],
      );
    });

    await pmsRepo.withTenantTransaction(adminCtx, async (tx) => {
      const tmpl = (
        await tx.query<{
          client_code: string;
          department: string;
          work_type: string;
          responsible_partner_id: string;
        }>(
          `SELECT client_code, department, work_type, responsible_partner_id
           FROM public.pms_matters WHERE tenant_id = $1 LIMIT 1`,
          [adminCtx.tenantId],
        )
      ).rows[0]!;
      const items = [
        ...Array.from({ length: 28 }, (_, i) => ({
          id: `MAT-FINP-${String(i + 1).padStart(2, '0')}`,
          code: `FINP-${String(i + 1).padStart(2, '0')}`,
        })),
        { id: 'MAT-FINP-DIFF', code: 'PMS-DIFF-99' },
      ];
      for (const item of items) {
        await tx.query(
          `INSERT INTO public.pms_matters (
             tenant_id, matter_code, client_code, matter_description, department, work_type,
             responsible_partner_id, acting_fee_earner_id, billing_basis,
             fee_estimate, fee_estimate_pence, matter_status, payload_json
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, 'FE-OTHER', 'Hourly',
             5000, 500000, 'Open',
             jsonb_build_object('matter_code', $2::text, 'status', 'Open')
           )`,
          [adminCtx.tenantId, item.code, tmpl.client_code, `PMS ${item.code}`, tmpl.department, tmpl.work_type, tmpl.responsible_partner_id],
        );
        await tx.query(
          `INSERT INTO public.pms_time_entries (
             tenant_id, time_id, matter_code, fee_earner_id, entry_date,
             hours, value, value_pence, billing_status, invoice_number, payload_json
           ) VALUES (
             $1, $2, $3, 'FE-OTHER', '2026-12-20',
             1, 100, 10000, 'Unbilled', NULL,
             jsonb_build_object('time_id', $2::text, 'billed_status', 'Unbilled', 'date', '2026-12-20')
           )`,
          [adminCtx.tenantId, `TE-${item.code}`, item.code],
        );
        await tx.query(
          `INSERT INTO public.pms_disbursements (
             tenant_id, disbursement_id, matter_code, entry_date,
             amount_ex_vat, amount_ex_vat_pence, billing_status, invoice_number, payload_json
           ) VALUES (
             $1, $2, $3, '2026-12-21',
             50, 5000, 'Unbilled', NULL,
             jsonb_build_object('disbursement_id', $2::text, 'billed_status', 'Unbilled', 'date', '2026-12-21')
           )`,
          [adminCtx.tenantId, `DB-${item.code}`, item.code],
        );
        await tx.query(
          `INSERT INTO public.pms_links (
             tenant_id, id, entity_type, onesquared_id, pms_code,
             match_status, confidence, match_reason,
             linked_at, linked_by_id, last_synced_at, payload_json
           ) VALUES (
             $1, $2, 'matter', $3, $4,
             'Confirmed', 1.0, 'R1061 test link',
             NOW(), 'P-000004', NOW(), '{}'::jsonb
           )`,
          [adminCtx.tenantId, `PMSL-${item.code}`, item.id, item.code],
        );
      }
    });

    // Ensure custom role includes all 3 finance panels for comparison
    const defaultRoles = createDefaultRoleConfigs();
    const cfg = await catRepo.getHomePagesConfig<{
      roles: ReturnType<typeof createDefaultRoleConfigs>;
      firmSettings: {
        demoMode: boolean;
        workingDayPaceHours: number;
        wipAgeThresholdDays: number;
        debtOverdueThresholdDays: number;
        callbackSlaOverdueMinutes: number;
      };
      lastViewingRoleByUserId: Record<string, string>;
      updatedAt: string;
      updatedById: string;
    }>(adminCtx);
    await runAs('P-000004', ['admin'], true, () =>
      saveHomePagesConfig(
        {
          ...cfg,
          roles: [
            ...defaultRoles,
            {
              key: 'custom_fin_s204b2',
              label: 'Finance Panels R1061',
              shortLabel: 'Fin R1061',
              purpose: 'Test all three finance panels.',
              description: 'Test all three finance panels.',
              headlineCardIds: ['fe_active_matters', 'pt_supervised_matters', 'ls_matter_openings'],
              primaryPanels: [
                'my_active_matters',
                'wip_ready_to_bill_and_aged_debt',
                'disbursements_and_invoices_to_log',
              ],
              summaryPanels: [],
            } as (typeof defaultRoles)[number],
          ],
        },
        'P-000004',
        { mfaVerified: true },
      ),
    );

    const compareFinancePanels = async (
      actorId: string,
      roles: string[],
      previewRole: string,
      label: string,
    ) => {
      const actual = await runAs(actorId, roles, false, () =>
        loadHomePageData(actorId, { previewRole }, { nowIso: FIXED_NOW_ISO }),
      );
      const actorCtx = testTenantCtx(actorId, { roles });
      const visibleMatters = await matterRepo.listVisibleMatters<Matter>(actorCtx, {
        viewerId: actorId,
        hasRestrictedMatterAccess: actual.shell.hasRestrictedMatterAccess,
      });
      const allMatterFins = actual.matterFinance?.allMatterFins ?? [];
      const pmsAllDisbursements = actual.matterFinance?.pmsAllDisbursements ?? [];
      const pmsLinks = actual.matterFinance?.pmsLinks ?? [];
      const effId = actual.shell.effectiveWorkPerson.id;
      const feCode =
        actual.myFinance?.myWeeklyTime?.feeEarnerId ??
        actual.shell.effectiveWorkPerson.employment?.feeEarner?.timekeeperCode ??
        null;
      const supportedIds =
        actual.shell.effectiveWorkPerson.supportsIds &&
        actual.shell.effectiveWorkPerson.supportsIds.length > 0
          ? actual.shell.effectiveWorkPerson.supportsIds
          : actual.shell.currentUser.supportsIds ?? [];
      const supportedSet = new Set(supportedIds);

      const bFin = actual.homeBoundedData.matterPostFinance?.financeMatches ?? [];
      // 1. my_active_matters
      const legMyActive = visibleMatters.filter(
        (m) =>
          isLegacyOpen(m) &&
          (m.leadFeeEarnerId === effId ||
            m.responsiblePartnerId === effId ||
            (Array.isArray(m.teamMemberIds) && m.teamMemberIds.includes(effId))),
      );
      const legMyActiveCodes = new Set(legMyActive.map((m) => m.matterNumber));
      const legMyActiveIds = new Set(legMyActive.map((m) => m.id));
      const legMyRows = allMatterFins
        .filter((m) => {
          if (m.status !== 'Open') return false;
          if (feCode && m.fee_earner_id === feCode) return true;
          if (legMyActiveCodes.has(m.matter_code)) return true;
          const linkedId = findOneSquaredIdForPmsCode(pmsLinks, 'matter', m.matter_code);
          return linkedId !== null && legMyActiveIds.has(linkedId);
        })
        .map((m) => m.matter_code)
        .sort();
      const newMyActiveIds = new Set(bFin.filter((f) => f.isMyActive).map((f) => f.id));
      const newMyActiveCodes = new Set(bFin.filter((f) => f.isMyActive).map((f) => f.matterNumber));
      const newMyRows = allMatterFins
        .filter((m) => {
          if (m.status !== 'Open') return false;
          if (feCode && m.fee_earner_id === feCode) return true;
          if (newMyActiveCodes.has(m.matter_code)) return true;
          const linkedId = findOneSquaredIdForPmsCode(pmsLinks, 'matter', m.matter_code);
          return linkedId !== null && newMyActiveIds.has(linkedId);
        })
        .map((m) => m.matter_code)
        .sort();
      expect(newMyRows, `${label} my_active_matters`).toEqual(legMyRows);

      // 2. wip_ready_to_bill_and_aged_debt
      const legSup = visibleMatters.filter(
        (m) => isLegacyOpen(m) && (m.supervisingPartnerId === effId || m.responsiblePartnerId === effId),
      );
      const legSupCodes = new Set(legSup.map((m) => m.matterNumber));
      const legWipRows = allMatterFins
        .filter(
          (mf) =>
            (legSupCodes.size === 0 || legSupCodes.has(mf.matter_code)) &&
            (mf.unbilled_wip > 0 || mf.outstanding_debt > 0),
        )
        .map((mf) => mf.matter_code)
        .sort();
      const hasSup = (actual.homeBoundedData.matters?.summary.supervisedCount ?? 0) > 0;
      const newSupCodes = new Set(bFin.filter((f) => f.isSupervised).map((f) => f.matterNumber));
      const newWipRows = allMatterFins
        .filter(
          (mf) =>
            (!hasSup || newSupCodes.has(mf.matter_code)) &&
            (mf.unbilled_wip > 0 || mf.outstanding_debt > 0),
        )
        .map((mf) => mf.matter_code)
        .sort();
      expect(newWipRows, `${label} wip_ready_to_bill_and_aged_debt`).toEqual(legWipRows);

      // 3. disbursements_and_invoices_to_log (includes CLOSED matters for supported FEs!)
      const legSupFeCodes = new Set(
        visibleMatters
          .filter(
            (m) =>
              supportedSet.size === 0 ||
              (m.leadFeeEarnerId !== null && supportedSet.has(m.leadFeeEarnerId)) ||
              (Array.isArray(m.teamMemberIds) && m.teamMemberIds.some((id) => supportedSet.has(id))),
          )
          .map((m) => m.matterNumber),
      );
      const legDisbIds = pmsAllDisbursements
        .filter(
          (d) =>
            d.billed_status === 'Unbilled' &&
            (supportedSet.size === 0 || legSupFeCodes.has(d.matter_code)),
        )
        .map((d) => d.disbursement_id)
        .sort();
      const newSupFeCodes = new Set(
        bFin.filter((f) => f.isSupportedFeeEarner).map((f) => f.matterNumber),
      );
      const newDisbIds = pmsAllDisbursements
        .filter(
          (d) =>
            d.billed_status === 'Unbilled' &&
            (supportedSet.size === 0 || newSupFeCodes.has(d.matter_code)),
        )
        .map((d) => d.disbursement_id)
        .sort();
      expect(newDisbIds, `${label} disbursements_and_invoices_to_log`).toEqual(legDisbIds);

      return { newMyRows, newWipRows, newDisbIds, supervisedCount: actual.homeBoundedData.matters?.summary.supervisedCount ?? 0 };
    };

    const feRes = await compareFinancePanels('P-000002', ['fee_earner'], 'custom_fin_s204b2', 'fe_P2');
    expect(feRes.newMyRows.length).toBeGreaterThanOrEqual(28);
    expect(feRes.newMyRows).toContain('PMS-DIFF-99');
    expect(feRes.newMyRows).not.toContain('FINP-28');

    // Single person (P-000001) with >25 active, supervised AND supported matters having finance rows
    const hrRepoForSupports = new TenantHrAndRbacRepository();
    let origP1Profile: Record<string, unknown> = {};
    await hrRepoForSupports.withTenantTransaction(adminCtx, async (tx) => {
      const res = await tx.query<{ profile_json: Record<string, unknown> | null }>(
        `SELECT profile_json FROM public.people WHERE tenant_id = $1 AND id = 'P-000001'`,
        [adminCtx.tenantId],
      );
      origP1Profile = res.rows[0]?.profile_json ?? {};
      await tx.query(
        `UPDATE public.people
         SET profile_json = jsonb_set(COALESCE(profile_json, '{}'::jsonb), '{supportsIds}', '["P-000002"]'::jsonb)
         WHERE tenant_id = $1 AND id = 'P-000001'`,
        [adminCtx.tenantId],
      );
    });
    let ptRes: Awaited<ReturnType<typeof compareFinancePanels>>;
    try {
      ptRes = await compareFinancePanels('P-000001', ['partner'], 'custom_fin_s204b2', 'partner_P1');
    } finally {
      await hrRepoForSupports.withTenantTransaction(adminCtx, async (tx) => {
        await tx.query(
          `UPDATE public.people SET profile_json = $2::jsonb WHERE tenant_id = $1 AND id = 'P-000001'`,
          [adminCtx.tenantId, JSON.stringify(origP1Profile)],
        );
      });
    }
    expect(ptRes.newMyRows.length).toBeGreaterThanOrEqual(28);
    expect(ptRes.newMyRows).toContain('PMS-DIFF-99');
    expect(ptRes.newMyRows).not.toContain('FINP-28');
    // wip_ready_to_bill_and_aged_debt and disbursements_and_invoices_to_log match by matterNumber (legacy parity),
    // so LOCAL-DIFF-99 / PMS-DIFF-99 is excluded there while FINP-01..27 (and closed FINP-28 for disbursements) match.
    expect(ptRes.newWipRows.length).toBeGreaterThanOrEqual(27);
    expect(ptRes.newWipRows).not.toContain('FINP-28');
    expect(ptRes.newDisbIds.length).toBeGreaterThanOrEqual(28);
    expect(ptRes.newDisbIds).toContain('DB-FINP-28'); // closed matter STILL included!

    const lsRes = await compareFinancePanels('P-000010', ['legal_secretary', 'finance'], 'custom_fin_s204b2', 'ls_P10');
    expect(lsRes.newDisbIds.length).toBeGreaterThanOrEqual(28);
    expect(lsRes.newDisbIds).toContain('DB-FINP-28'); // closed matter STILL included!

    // Zero-supervised partner fallback check (P-000003 holds partner role and supervises 0 matters)
    const zeroSupRes = await compareFinancePanels('P-000003', ['partner'], 'custom_fin_s204b2', 'zero_sup_P3');
    expect(zeroSupRes.supervisedCount).toBe(0);
    expect(zeroSupRes.newWipRows.length).toBeGreaterThanOrEqual(28);
    } finally {
      await clearSyntheticPmsRows();
    }
  }, 90_000);

  it('preserves >25 finance matches (incl. closed supported), 60 overdue To Do dates, Approve-button linked matters, CDD redaction, DB connections & two-tenant isolation', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = testSecondTenantContext('fictional-chambers-uk');
    const matterRepo = new TenantMatterRepository();
    const pmsRepo = new TenantPmsRepository();
    const regRepo = new TenantRegisterRepository();
    const catRepo = new TenantCatalogueRepository();
    const values = await catRepo.listAllChoiceValues<ChoiceValue>(ctxA);
    const highRiskIds = ['risk_rating.high', 'risk_rating.critical'];
    const base = (
      await matterRepo.listVisibleMatters<Matter>(ctxA, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    // 1. Seed 30 active matters owned by P-000002 (supervised by P-000001) + 1 closed supported matter,
    //    AND 60 overdue critical dates on one matter
    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-FIN28-' || lpad(g::text, 2, '0'), 1,
           'FIN28-' || lpad(g::text, 2, '0'), 'Finance Match ' || g,
           client_type, client_id, practice_area_id, work_type_subcategory_id,
           CASE WHEN g = 30 THEN 'matter_status.closed' ELSE 'matter_status.active' END,
           current_stage_id, 'P-000001', 'P-000002', 'P-000001', team_id,
           'risk_rating.low', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"teamMemberIds":[]}'::jsonb, '{}'::jsonb
         FROM public.matters, generate_series(1, 30) g
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, base.id],
      );

      // 60 overdue custom key dates on MAT-60-OD plus 1 today & 1 tomorrow
      const customDates = [
        ...Array.from({ length: 60 }, (_, i) => ({
          id: `OD-${String(i + 1).padStart(2, '0')}`,
          label: `Overdue ${i + 1}`,
          date: addDaysIso(FIXED_TODAY_ISO, -(i + 1)),
        })),
        { id: 'TD-01', label: 'Due Today', date: FIXED_TODAY_ISO },
        { id: 'TM-01', label: 'Due Tomorrow', date: FIXED_TOMORROW_ISO },
      ];
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-60-OD', 1, 'OD60-001', 'Sixty Overdue Dates',
           client_type, client_id, practice_area_id, work_type_subcategory_id,
           'matter_status.active', current_stage_id, 'P-000001', 'P-000002', 'P-000001', team_id,
           'risk_rating.high', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           $3::jsonb, '{}'::jsonb, '{"teamMemberIds":[]}'::jsonb, '{}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, base.id, JSON.stringify({ customKeyDates: customDates })],
      );
    });

    // Verify >25 finance matches incl. closed matter MAT-FIN28-30 for supported fee earner P-000002
    const finMatches = await matterRepo.listHomeMatterFinanceMatches(ctxA, 'P-000001', {
      hasRestrictedMatterAccess: true,
      effectiveWorkPersonId: 'P-000001',
      supportedFeeEarnerIds: ['P-000002'],
      candidateMatterIds: Array.from({ length: 30 }, (_, i) => `MAT-FIN28-${String(i + 1).padStart(2, '0')}`),
      candidateMatterNumbers: [],
    });
    expect(finMatches.length).toBe(30);
    expect(finMatches.filter((m) => m.isMyActive).length).toBe(29);
    expect(finMatches.filter((m) => m.isSupervised).length).toBe(29);
    // Closed matter #30 is STILL included for isSupportedFeeEarner!
    expect(finMatches.find((m) => m.id === 'MAT-FIN28-30')?.isSupportedFeeEarner).toBe(true);
    expect(finMatches.find((m) => m.id === 'MAT-FIN28-30')?.isSupervised).toBe(false);

    // Verify 60 overdue To Do dates still include Due Today & Due Tomorrow and exact counts
    const tdBundle = await matterRepo.getHomeMattersBundle<Matter>(ctxA, 'P-000001', {
      hasRestrictedMatterAccess: true,
      canViewCdd: true,
      activeStatusIds: ['matter_status.active'],
      effectiveWorkPersonId: 'P-000001',
      relevantPersonIds: ['P-000001'],
      supportedFeeEarnerIds: [],
      openingStatusIds: [],
      highRiskRatingIds: highRiskIds,
      criticalRiskRatingIds: ['risk_rating.critical'],
      criticalDateFields: getAllCriticalDateFields(),
      todayIso: FIXED_TODAY_ISO,
      tomorrowIso: FIXED_TOMORROW_ISO,
      next7DaysIso: FIXED_NEXT_7_ISO,
      next14DaysIso: FIXED_NEXT_14_ISO,
      wantSummary: true,
      wantToDoDates: true,
      toDoLimitPerBucket: 50,
    });
    expect(tdBundle.summary.toDoOverdueCount).toBeGreaterThanOrEqual(60);
    expect(tdBundle.toDoDateItems.filter((d) => d.dateIso < FIXED_TODAY_ISO).length).toBe(50);
    expect(tdBundle.toDoDateItems.some((d) => d.matterId === 'MAT-60-OD' && d.dateIso === FIXED_TODAY_ISO)).toBe(true);
    expect(tdBundle.toDoDateItems.some((d) => d.matterId === 'MAT-60-OD' && d.dateIso === FIXED_TOMORROW_ISO)).toBe(true);

    // Verify Approve-button linked matter present on BOTH sign_offs_and_approvals (partner)
    // AND high_risk_matters_and_pep_register (risk_compliance via registerLinkedMatters even
    // when the linked matter is NOT in highRiskMatters).
    await regRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         ($1, 'HRO-BLK-S204B2', 'high_risk_opening', 'HRO-BLK-1', 'Partner Own Opening', 'pending_partner',
          'MAT-60-OD', 'P-000002', 1, 'P-000002', NOW(), 'P-000002', NOW(), '{"matterNumber":"OD60-001"}'::jsonb),
         ($1, 'HRO-BLK-RC-S204B2', 'high_risk_opening', 'HRO-BLK-2', 'Risk Register Linked Opening', 'pending_compliance',
          'MAT-FIN28-01', 'P-000002', 1, 'P-000002', NOW(), 'P-000002', NOW(), '{"matterNumber":"FIN28-01"}'::jsonb)`,
        [ctxA.tenantId],
      );
    });
    const partnerHome = await runAs('P-000001', ['partner'], false, () =>
      loadHomePageData('P-000001', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    expect(partnerHome.homeBoundedData.pendingHro?.items.some((r) => r.id === 'HRO-BLK-S204B2')).toBe(true);
    const hroLinked = partnerHome.homeBoundedData.pendingHro?.linkedMatters.find((m) => m.id === 'MAT-60-OD');
    expect(hroLinked?.responsiblePartnerId).toBe('P-000001');
    expect(hroLinked?.leadFeeEarnerId).toBe('P-000002');
    expect(partnerHome.matters.some((m) => m.id === 'MAT-60-OD')).toBe(true);

    const riskHome = await runAs('P-000003', ['risk_compliance'], true, () =>
      loadHomePageData('P-000003', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    expect(riskHome.registerRecords.some((r) => r.id === 'HRO-BLK-RC-S204B2')).toBe(true);
    expect(riskHome.homeBoundedData.matters?.highRiskMatters.items.some((m) => m.id === 'MAT-FIN28-01')).toBe(false);
    const regLinked = riskHome.homeBoundedData.matterPostFinance?.registerLinkedMatters.find((m) => m.id === 'MAT-FIN28-01');
    expect(regLinked?.responsiblePartnerId).toBe('P-000001');
    expect(regLinked?.leadFeeEarnerId).toBe('P-000002');
    expect(riskHome.matters.some((m) => m.id === 'MAT-FIN28-01')).toBe(true);

    // Correction 15: CDD redaction on homeBoundedData for viewer without cdd:view (finance)
    const finHome = await runAs('P-000009', ['finance'], false, () =>
      loadHomePageData('P-000009', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    expect(finHome.canViewCdd).toBe(false);
    expect(finHome.homeBoundedData.matterPostFinance?.partnerAttentionCdd.items ?? []).toEqual([]);
    for (const m of [
      ...finHome.matters,
      ...(finHome.homeBoundedData.matters?.myActiveMatters.items ?? []),
      ...(finHome.homeBoundedData.matters?.highRiskMatters.items ?? []),
      ...(finHome.homeBoundedData.matterPostFinance?.registerLinkedMatters ?? []),
    ]) {
      expect(m.amlStatus).toBe(REDACTED_MATTER_CDD_STATUS);
    }

    // DB connection count check: 1 for Read 1, <=1 sequential for Read 2, 0 for enquiries_coordinator, 0 nested!
    const txAls = new AsyncLocalStorage<{ count: number; depth: number }>();
    const origProto = TenantScopedRepository.prototype as unknown as {
      withTenantReadTransaction: (...a: unknown[]) => Promise<unknown>;
    };
    const origReadTx = origProto.withTenantReadTransaction;
    origProto.withTenantReadTransaction = async function patchedReadTx(...args: unknown[]) {
      const store = txAls.getStore();
      if (!store) return origReadTx.apply(this, args);
      if (store.depth === 0) store.count += 1;
      store.depth += 1;
      try {
        return await origReadTx.apply(this, args);
      } finally {
        store.depth -= 1;
      }
    };
    try {
      const partnerNeeds = resolveHomeRoleDataNeeds(partnerHome.shell.homePagesConfig, 'partner');
      const enqNeeds = resolveHomeRoleDataNeeds(partnerHome.shell.homePagesConfig, 'enquiries_coordinator');
      const nestedBefore = getNestedConnectionAcquisitions().length;

      const read1 = { count: 0, depth: 0 };
      await txAls.run(read1, () =>
        loadHomeBoundedBundle({
          ctx: ctxA,
          currentUserId: 'P-000001',
          currentUser: { id: 'P-000001', supportsIds: [] },
          effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
          currentUserRoles: ['partner'],
          currentUserPermissions: ['register:view'],
          hasRestrictedMatterAccess: true,
          canViewCdd: true,
          activeStatusIds: ['matter_status.active'],
          teams: [],
          values,
          registerTypes: [],
          activeRoleKey: 'partner',
          roleDataNeeds: partnerNeeds,
          nowIso: FIXED_NOW_ISO,
        }),
      );
      expect(read1.count).toBe(1);

      const read2 = { count: 0, depth: 0 };
      const links = await pmsRepo.listPmsLinks(ctxA);
      await txAls.run(read2, () =>
        loadHomePostFinanceMatterLookup({
          ctx: ctxA,
          currentUserId: 'P-000001',
          currentUser: { id: 'P-000001', supportsIds: [] },
          effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
          hasRestrictedMatterAccess: true,
          canViewCdd: true,
          activeStatusIds: ['matter_status.active'],
          values,
          roleDataNeeds: partnerNeeds,
          allMatterFins: [],
          pmsAllDisbursements: [],
          pmsAgedDebt: [],
          pmsLinks: links,
          registerRecords: [],
        }),
      );
      expect(read2.count).toBeLessThanOrEqual(1);

      const read2Enq = { count: 0, depth: 0 };
      const enqPost = await txAls.run(read2Enq, () =>
        loadHomePostFinanceMatterLookup({
          ctx: ctxA,
          currentUserId: 'P-000042',
          currentUser: { id: 'P-000042', supportsIds: [] },
          effectiveWorkPerson: { id: 'P-000042', supportsIds: [] },
          hasRestrictedMatterAccess: false,
          canViewCdd: false,
          activeStatusIds: ['matter_status.active'],
          values,
          roleDataNeeds: enqNeeds,
          allMatterFins: [],
          pmsAllDisbursements: [],
          pmsAgedDebt: [],
          pmsLinks: [],
          registerRecords: [],
        }),
      );
      expect(enqPost).toBeNull();
      expect(read2Enq.count).toBe(0);
      expect(getNestedConnectionAcquisitions().length - nestedBefore).toBe(0);
    } finally {
      origProto.withTenantReadTransaction = origReadTx;
    }

    // Two-tenant isolation + tampered IDs + forged R439 claim across all new methods + focus
    const forgedCtx = Object.freeze({ ...ctxA, tenantId: ctxB.tenantId });
    const bFin = await matterRepo.listHomeMatterFinanceMatches(ctxB, 'P-000001', {
      hasRestrictedMatterAccess: true,
      effectiveWorkPersonId: 'P-000001',
      supportedFeeEarnerIds: [],
      candidateMatterIds: ['MAT-FIN28-01'],
      candidateMatterNumbers: ['FIN28-01'],
    });
    expect(bFin).toEqual([]);
    const bFocus = await matterRepo.listVisibleMattersPageWithCount<Matter>(ctxB, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
      focus: 'high-risk',
      focusHighRiskRatingIds: highRiskIds,
      limit: 50,
      offset: 0,
    });
    expect(bFocus.items.some((m) => m.id === 'MAT-60-OD')).toBe(false);

    await expect(
      matterRepo.getHomeMattersBundle(forgedCtx, 'P-000001', {
        hasRestrictedMatterAccess: false,
        canViewCdd: false,
        activeStatusIds: [],
        effectiveWorkPersonId: 'P-000001',
        relevantPersonIds: ['P-000001'],
        supportedFeeEarnerIds: [],
        openingStatusIds: [],
        highRiskRatingIds: highRiskIds,
        criticalRiskRatingIds: ['risk_rating.critical'],
        criticalDateFields: [],
        todayIso: FIXED_TODAY_ISO,
        tomorrowIso: FIXED_TOMORROW_ISO,
        next7DaysIso: FIXED_NEXT_7_ISO,
        next14DaysIso: FIXED_NEXT_14_ISO,
        wantSummary: true,
      }),
    ).rejects.toThrow();
    await expect(
      matterRepo.listHomeMatterFinanceMatches(forgedCtx, 'P-000001', {
        hasRestrictedMatterAccess: false,
        effectiveWorkPersonId: 'P-000001',
        supportedFeeEarnerIds: [],
        candidateMatterIds: ['MAT-FIN28-01'],
        candidateMatterNumbers: [],
      }),
    ).rejects.toThrow();
    await expect(
      matterRepo.listHomePartnerAttentionCddMatters(forgedCtx, 'P-000001', {
        hasRestrictedMatterAccess: false,
        canViewCdd: true,
        activeStatusIds: [],
        effectiveWorkPersonId: 'P-000001',
        highRiskRatingIds: highRiskIds,
        excludeMatterNumbers: [],
      }),
    ).rejects.toThrow();
    await expect(
      matterRepo.listVisibleMattersPageWithCount(forgedCtx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: false,
        focus: 'high-risk',
        focusHighRiskRatingIds: highRiskIds,
        limit: 10,
        offset: 0,
      }),
    ).rejects.toThrow();
  }, 90_000);
});
