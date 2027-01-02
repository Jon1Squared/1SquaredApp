import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantMatterRepository,
} from '@platform/core';
import { extractCriticalDates, getAllCriticalDateFields } from '@/domain/matters';
import {
  isMatterConflictCheckAwaitingDecision,
  isMatterOpeningInProgress,
} from '@/domain/matterOpeningRecord';
import { valueBySystemKey } from '@/domain/lists';
import type { ChoiceValue, Matter, Team } from '@/domain/types';
import { resetAllDemoData } from '@/server/services';
import { testTenantCtx } from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';

const TODAY = '2026-12-31';
const TOMORROW = '2027-01-01';
const NEXT_7 = '2027-01-07';
const NEXT_14 = '2027-01-14';

function makeTenantBCtx() {
  return testSecondTenantContext('fictional-chambers-uk');
}

describe('S2-04b-2: Bounded Home matters repository helpers, aggregates & readers', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('extracts identical critical dates in SQL and extractCriticalDates across every awkward JSONB shape', async () => {
    const ctx = testTenantCtx('P-000001');
    const matterRepo = new TenantMatterRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctx);
    const teamId = teams[0]!.id;
    const base = (
      await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    const critFields = getAllCriticalDateFields();
    expect(critFields.length).toBeGreaterThanOrEqual(69);

    await matterRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query('SELECT public.reset_non_live_estimate_revisions($1)', [ctx.tenantId]);
      await tx.query('DELETE FROM public.matter_parties WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query(
        "DELETE FROM public.matters WHERE tenant_id = $1 AND id <> $2 AND client_id <> 'O-KEYDATE-STUB'",
        [ctx.tenantId, base.id],
      );

      // Matter 1: targetCompletionAt + destruction_date column overrides milestones_json + dynamic fields (string, primary, secondary, date, invalid) + non-subcategory field + customKeyDates
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, destruction_date, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-CD-AWK', 1, 'CD-001', 'Awkward Critical Dates', client_type, client_id,
           practice_area_id, work_type_subcategory_id, 'matter_status.active', current_stage_id,
           'P-000001', 'P-000002', 'P-000001', $3,
           'risk_rating.low', 'Cleared', FALSE, FALSE,
           'Signed & returned', '2026-12-30', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{
             "FG02-008": " 2026-12-31 ",
             "FG02-011": {"primary": "2027-01-01", "secondary": "2027-01-05"},
             "FG04-007": {"primary": "not-a-date", "secondary": "2027-01-02", "date": "2027-01-06"},
             "FG05-007": {"primary": "", "secondary": null, "date": "2027-01-03"},
             "FG05-009": {"primary": "2027-01-04T09:00:00Z"},
             "FA01-03": "2026-12-29",
             "EM07-07": "invalid-date",
             "customKeyDates": [
               {"id": "CKD-1", "label": "Custom deadline", "date": "2027-01-01"},
               {"label": "   ", "date": "2026-12-31"},
               {"id": "CKD-BAD", "label": "Bad", "date": "31/12/2026"},
               "not-an-object",
               null
             ]
           }'::jsonb,
           '{}'::jsonb,
           '{"teamMemberIds":[]}'::jsonb,
           '{"targetCompletionAt":"2026-12-28T15:00:00Z","destructionDueAt":"2028-01-01"}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, base.id, teamId],
      );

      // Matter 2: destruction_date NULL falls back to milestones_json.destructionDueAt
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, destruction_date, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-CD-FALLBACK', 1, 'CD-002', 'Destruction Fallback', client_type, client_id,
           practice_area_id, work_type_subcategory_id, 'matter_status.active', current_stage_id,
           'P-000001', 'P-000002', 'P-000001', $3,
           'risk_rating.low', 'Cleared', FALSE, FALSE,
           'Signed & returned', NULL, NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{"customKeyDates":"not-an-array"}'::jsonb,
           '{}'::jsonb,
           '{"teamMemberIds":"not-an-array"}'::jsonb,
           '{"destructionDueAt":"2026-12-31"}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, base.id, teamId],
      );

      // Delete the seed base matter so only our 2 matters remain
      await tx.query('DELETE FROM public.matters WHERE tenant_id = $1 AND id = $2', [
        ctx.tenantId,
        base.id,
      ]);
    });

    const visibleMatters = await matterRepo.listVisibleMatters<Matter>(ctx, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
    });
    const tsDates = visibleMatters
      .flatMap((m) =>
        extractCriticalDates(m, '').map((cd) => ({
          matterId: m.id,
          fieldId: cd.fieldId,
          label: cd.label,
          dateIso: cd.date.slice(0, 10),
        })),
      )
      .filter((d) => d.dateIso <= TOMORROW)
      .sort((a, b) =>
        `${a.dateIso}|${a.matterId}|${a.fieldId}`.localeCompare(
          `${b.dateIso}|${b.matterId}|${b.fieldId}`,
        ),
      );

    const bundle = await matterRepo.getHomeMattersBundle<Matter>(ctx, 'P-000001', {
      hasRestrictedMatterAccess: true,
      canViewCdd: true,
      effectiveWorkPersonId: 'P-000002',
      relevantPersonIds: ['P-000002'],
      supportedFeeEarnerIds: ['P-000002'],
      openingStatusIds: [],
      highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
      criticalRiskRatingIds: ['risk_rating.critical'],
      criticalDateFields: critFields,
      todayIso: TODAY,
      tomorrowIso: TOMORROW,
      next7DaysIso: NEXT_7,
      next14DaysIso: NEXT_14,
      wantSummary: true,
      wantToDoDates: true,
      wantKeyDates14d: true,
      wantUpcomingCompletions7d: true,
      wantCompletions7dAllCount: true,
    });

    const sqlDates = bundle.toDoDateItems
      .map((d) => ({
        matterId: d.matterId,
        fieldId: d.fieldId,
        label: d.label,
        dateIso: d.dateIso,
      }))
      .sort((a, b) =>
        `${a.dateIso}|${a.matterId}|${a.fieldId}`.localeCompare(
          `${b.dateIso}|${b.matterId}|${b.fieldId}`,
        ),
      );

    expect(sqlDates).toEqual(tsDates);
    expect(bundle.summary.toDoOverdueCount).toBe(
      tsDates.filter((d) => d.dateIso < TODAY).length,
    );
    expect(bundle.summary.toDoTodayCount).toBe(
      tsDates.filter((d) => d.dateIso === TODAY).length,
    );
    expect(bundle.summary.toDoTomorrowCount).toBe(
      tsDates.filter((d) => d.dateIso === TOMORROW).length,
    );

    const ts14d = visibleMatters
      .flatMap((m) =>
        extractCriticalDates(m, '').map((cd) => ({
          matterId: m.id,
          fieldId: cd.fieldId,
          dateIso: cd.date.slice(0, 10),
        })),
      )
      .filter((d) => d.dateIso >= TODAY && d.dateIso <= NEXT_14);
    expect(bundle.summary.keyDates14dCount).toBe(ts14d.length);
    expect(bundle.summary.completions7dAllCount).toBe(
      ts14d.filter((d) => d.dateIso <= NEXT_7).length,
    );
    expect(bundle.summary.upcomingCompletions7dCount).toBe(
      ts14d.filter((d) => d.dateIso <= NEXT_7).length,
    );
    // Ensure invalid formats (EM07-07, FG05-009 timestamp, CKD-BAD) were NOT emitted
    expect(bundle.keyDates14dItems.map((d) => d.fieldId)).not.toContain('EM07-07');
    expect(bundle.keyDates14dItems.map((d) => d.fieldId)).not.toContain('FG05-009');
    expect(bundle.keyDates14dItems.map((d) => d.fieldId)).not.toContain('CKD-BAD');
    // Ensure destruction_date column won over milestones_json.destructionDueAt (2028-01-01)
    expect(
      bundle.toDoDateItems.find((d) => d.matterId === 'MAT-CD-AWK' && d.fieldId === 'CORE-063')
        ?.dateIso,
    ).toBe('2026-12-30');
    // Ensure MAT-CD-FALLBACK used milestones_json.destructionDueAt
    expect(
      bundle.toDoDateItems.find((d) => d.matterId === 'MAT-CD-FALLBACK' && d.fieldId === 'CORE-063')
        ?.dateIso,
    ).toBe('2026-12-31');
    // Ensure non-subcategory critical field FA01-03 was included
    expect(
      bundle.toDoDateItems.some((d) => d.matterId === 'MAT-CD-AWK' && d.fieldId === 'FA01-03'),
    ).toBe(true);
    // Ensure empty customKeyDates label defaulted to 'Imminent deadline / key date'
    expect(
      bundle.toDoDateItems.find(
        (d) => d.matterId === 'MAT-CD-AWK' && d.fieldId === 'RISK-DATE-2026-12-31',
      )?.label,
    ).toBe('Imminent deadline / key date');
  }, 30_000);

  it('matches awkward statuses, JSON null conflict records, 5 mine scopes, 60 overdue dates, cut-list orders, and merged matters', async () => {
    const ctx = testTenantCtx('P-000001');
    const matterRepo = new TenantMatterRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const catRepo = new TenantCatalogueRepository();
    const [teams, values, baseMatters] = await Promise.all([
      hrRepo.listAllTeams<Team>(ctx),
      catRepo.listAllChoiceValues<ChoiceValue>(ctx),
      matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      }),
    ]);
    const base = baseMatters[0]!;
    const teamId = teams[0]!.id;
    const prospectiveId =
      valueBySystemKey(values, 'matter_status', 'prospective')?.id ?? 'matter_status.prospective';
    const cmiId =
      valueBySystemKey(values, 'matter_status', 'cmi_incomplete')?.id ??
      'matter_status.cmi_incomplete';
    const openingStatusIds = [prospectiveId, cmiId];

    await matterRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query('SELECT public.reset_non_live_estimate_revisions($1)', [ctx.tenantId]);
      await tx.query('DELETE FROM public.matter_parties WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query('DELETE FROM public.matters WHERE tenant_id = $1', [ctx.tenantId]);

      const ins = async (
        id: string,
        opts: {
          status?: string | null;
          risk?: string;
          lead?: string | null;
          partner?: string | null;
          supervisor?: string | null;
          conflictStatus?: string;
          conflictRecord?: string | null;
          openingJson?: string;
          milestonesJson?: string;
          createdAtOffsetDays?: number;
          clientId?: string;
        },
      ) => {
        await tx.query(
          `INSERT INTO public.matters (
             tenant_id, id, row_version, matter_number, title, client_type, client_id,
             practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
             responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
             risk_rating_id, conflict_check_status, conflict_check_record_json,
             is_staff_matter, has_ethical_wall, engagement_letter_status, created_at, updated_at,
             additional_client_ids_json, restricted_access_user_ids_json,
             fields_json, custom_fields_json, opening_record_json, milestones_json
           ) VALUES (
             $1, $2, 1, $3, $4, 'organisation', $5,
             $6, $7, $8, 'stage.open',
             $9, $10, $11, $12,
             $13, $14, $15::jsonb,
             FALSE, FALSE, 'Signed & returned', NOW() - ($16::int || ' days')::interval, NOW(),
             '[]'::jsonb, '[]'::jsonb,
             '{}'::jsonb, '{}'::jsonb, $17::jsonb, $18::jsonb
           )`,
          [
            ctx.tenantId,
            id,
            `MN-${id}`,
            `Title ${id}`,
            opts.clientId ?? base.clientId,
            base.practiceAreaId,
            base.workTypeSubcategoryId ?? base.practiceAreaId,
            opts.status === undefined ? 'matter_status.active' : opts.status,
            opts.partner === undefined ? 'P-000001' : opts.partner,
            opts.lead === undefined ? 'P-000002' : opts.lead,
            opts.supervisor === undefined ? 'P-000003' : opts.supervisor,
            teamId,
            opts.risk ?? 'risk_rating.low',
            opts.conflictStatus ?? 'Cleared',
            opts.conflictRecord ?? null,
            opts.createdAtOffsetDays ?? 1,
            opts.openingJson ?? '{}',
            opts.milestonesJson ?? '{}',
          ],
        );
      };

      // O-KEYDATE-STUB must ALWAYS be excluded
      await ins('STUB-SKIP', { clientId: 'O-KEYDATE-STUB', risk: 'risk_rating.critical' });
      // Closed matter (counted in closedCount firm-wide, excluded from open, INCLUDED in conflict/opening if matching)
      await ins('M-CLOSED-1', {
        status: 'matter_status.closed',
        partner: 'P-000099',
        supervisor: 'P-000099',
        lead: 'P-000002',
        conflictStatus: 'Unknown custom escalated status',
      });
      // Merged matter (INCLUDED on Home!)
      await ins('M-MERGED-1', {
        openingJson: '{"mergedIntoId":"M-CLOSED-1"}',
        lead: 'P-000002',
        partner: 'P-000001',
      });
      // Blank/completed/archived status (ALL count as open!)
      await ins('M-NULL-ST', { status: '', lead: 'P-000002', partner: 'P-000099' });
      await ins('M-COMP-ST', { status: 'matter_status.completed', lead: 'P-000099', partner: 'P-000099', supervisor: 'P-000001' });
      await ins('M-ARCH-ST', { status: 'matter_status.archived', lead: 'P-000099', partner: 'P-000099', openingJson: '{"relationshipPartnerId":"P-000002"}' });
      // JSON 'null' conflict_check_record_json + JSON 'null' conflictDecision + unknown legacy status -> Referred!
      await ins('M-CONF-JSONNULL', {
        conflictRecord: 'null',
        openingJson: '{"conflictDecision":null,"teamMemberIds":"not-an-array"}',
        conflictStatus: 'Custom unrecognised status',
        createdAtOffsetDays: 20,
      });
      // Blank legacy status -> NOT Referred ('In progress')
      await ins('M-CONF-BLANK', { conflictStatus: '   ' });
      // Known non-referred statuses with dashes
      await ins('M-CONF-DECL-EM', { conflictStatus: 'Declined — Conflict of interest' });
      await ins('M-CONF-DECL-EN', { conflictStatus: 'Conflict – declined' });
      await ins('M-CONF-APPR', { conflictStatus: 'Approved by Risk & Compliance' });
      // Record status Cleared overrides unknown legacy text
      await ins('M-CONF-REC-CLR', {
        conflictRecord: '{"status":"Cleared"}',
        conflictStatus: 'Unknown status ignored',
      });
      // Record status Referred -> Referred (newer than M-CONF-JSONNULL)
      await ins('M-CONF-REC-REF', {
        conflictRecord: '{"status":"Referred"}',
        conflictStatus: 'Cleared',
        createdAtOffsetDays: 10,
      });
      // Openings (oldest first)
      await ins('M-OPEN-OLD', { status: prospectiveId, createdAtOffsetDays: 30 });
      await ins('M-OPEN-NEW', { status: cmiId, createdAtOffsetDays: 5 });
      // High vs Critical ordering (Critical before High)
      await ins('M-HR-HIGH', { risk: 'risk_rating.high' });
      await ins('M-HR-CRIT', { risk: 'risk_rating.critical' });
      // Date strictly for ls_completions_7d (owned by P-000099, NOT supported FE P-000002)
      await ins('M-OTHER-7D', {
        lead: 'P-000099',
        partner: 'P-000099',
        supervisor: 'P-000099',
        milestonesJson: '{"targetCompletionAt":"2027-01-04"}',
      });
      // 60 overdue dates on P-000002 + 1 today + 1 tomorrow
      for (let i = 1; i <= 60; i += 1) {
        const day = String(((i - 1) % 28) + 1).padStart(2, '0');
        await ins(`M-OV-${String(i).padStart(2, '0')}`, {
          lead: 'P-000002',
          partner: 'P-000099',
          supervisor: 'P-000099',
          milestonesJson: `{"targetCompletionAt":"2026-11-${day}"}`,
        });
      }
      await ins('M-TODAY', {
        lead: 'P-000002',
        partner: 'P-000099',
        supervisor: 'P-000099',
        milestonesJson: `{"targetCompletionAt":"${TODAY}"}`,
      });
      await ins('M-TOMORROW', {
        lead: 'P-000002',
        partner: 'P-000099',
        supervisor: 'P-000099',
        milestonesJson: `{"targetCompletionAt":"${TOMORROW}"}`,
      });
    });

    const allMatters = await matterRepo.listVisibleMatters<Matter>(ctx, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
    });
    const expectedConflicts = allMatters.filter((m) => isMatterConflictCheckAwaitingDecision(m));
    const expectedOpenings = allMatters.filter((m) => isMatterOpeningInProgress(m, values));

    const bundle = await matterRepo.getHomeMattersBundle<Matter>(ctx, 'P-000001', {
      hasRestrictedMatterAccess: true,
      canViewCdd: true,
      effectiveWorkPersonId: 'P-000002',
      relevantPersonIds: ['P-000002'],
      supportedFeeEarnerIds: ['P-000002'],
      openingStatusIds,
      highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
      criticalRiskRatingIds: ['risk_rating.critical'],
      criticalDateFields: getAllCriticalDateFields(),
      todayIso: TODAY,
      tomorrowIso: TOMORROW,
      next7DaysIso: NEXT_7,
      next14DaysIso: NEXT_14,
      wantSummary: true,
      wantMyActiveList: true,
      wantOpeningsList: true,
      wantConflictsList: true,
      wantHighRiskList: true,
      wantToDoDates: true,
      wantUpcomingCompletions7d: true,
      wantCompletions7dAllCount: true,
      wantWorkload: true,
    });

    // Exact parity checks
    expect(bundle.summary.closedCount).toBe(1);
    expect(bundle.summary.conflictsPendingCount).toBe(expectedConflicts.length);
    expect(bundle.conflictsItems.map((m) => m.id)).toEqual([
      'M-CONF-JSONNULL',
      'M-CONF-REC-REF',
      'M-CLOSED-1',
    ]);
    expect(bundle.summary.openingsCount).toBe(expectedOpenings.length);
    expect(bundle.openingsItems.map((m) => m.id)).toEqual(['M-OPEN-OLD', 'M-OPEN-NEW']);
    expect(bundle.highRiskItems.map((m) => m.id)).toEqual(['M-HR-CRIT', 'M-HR-HIGH']);

    // ls_completions_7d counts ALL open matters (incl. M-OTHER-7D), while upcomingCompletions7d is scoped to P-000002
    expect(bundle.summary.completions7dAllCount).toBe(3); // TODAY, TOMORROW, M-OTHER-7D
    expect(bundle.summary.upcomingCompletions7dCount).toBe(2); // TODAY, TOMORROW

    // 60 overdue dates capped at 50, today & tomorrow still returned, totals exact!
    expect(bundle.summary.toDoScope).toBe('personal');
    expect(bundle.summary.toDoOverdueCount).toBe(60);
    expect(bundle.summary.toDoTodayCount).toBe(1);
    expect(bundle.summary.toDoTomorrowCount).toBe(1);
    expect(bundle.toDoDateItems.filter((d) => d.dateIso < TODAY).length).toBe(50);
    expect(bundle.toDoDateItems.some((d) => d.matterId === 'M-TODAY')).toBe(true);
    expect(bundle.toDoDateItems.some((d) => d.matterId === 'M-TOMORROW')).toBe(true);

    // Merged matter IS included in myActiveMatters
    expect(bundle.summary.myActiveCount).toBeGreaterThan(0);
    const mergedFound = await matterRepo.listHomeMatterFinanceMatches(ctx, 'P-000001', {
      hasRestrictedMatterAccess: true,
      effectiveWorkPersonId: 'P-000002',
      supportedFeeEarnerIds: ['P-000002'],
      candidateMatterIds: ['M-MERGED-1', 'M-CLOSED-1', 'M-COMP-ST', 'M-ARCH-ST'],
      candidateMatterNumbers: [],
    });
    const byId = new Map(mergedFound.map((r) => [r.id, r]));
    expect(byId.get('M-MERGED-1')?.isMyActive).toBe(true);
    // Closed matter IS included for isSupportedFeeEarner, excluded from isMyActive
    expect(byId.get('M-CLOSED-1')?.isMyActive).toBe(false);
    expect(byId.get('M-CLOSED-1')?.isSupportedFeeEarner).toBe(true);
    // Completed is open & supervised by P-000001
    expect(byId.get('M-COMP-ST')?.isMyActive).toBe(false);

    // Workload counts lead/teamMemberIds only, NOT responsible_partner_id
    const wl = new Map(bundle.workloadRows.map((r) => [r.personId, r.openCount]));
    expect(wl.get('P-000001') ?? 0).toBe(0); // only partner, never lead or teamMember
    expect(wl.get('P-000002') ?? 0).toBeGreaterThanOrEqual(62);
  }, 30_000);

  it('enforces staff-matter isolation, CDD redaction, partner-attention exclusion, two-tenant isolation, tampered IDs & forged claims', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = makeTenantBCtx();
    const matterRepo = new TenantMatterRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctxA);
    const teamId = teams[0]!.id;
    const base = (
      await matterRepo.listVisibleMatters<Matter>(ctxA, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      // Staff matter (NO barrier!) visible ONLY to P-000001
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
           tenant_id, 'MAT-STAFF-S204B2', 1, 'STF-204B2', 'Staff Matter Hidden', client_type, client_id,
           practice_area_id, work_type_subcategory_id, 'matter_status.active', current_stage_id,
           'P-000001', 'P-000002', 'P-000001', $3,
           'risk_rating.critical', 'Potential conflict', TRUE, FALSE,
           'Signed & returned', NOW() - interval '100 days', NOW(),
           '[]'::jsonb, '["P-000001"]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"amlStatus":"Pending"}'::jsonb, '{"targetCompletionAt":"2026-12-31"}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, base.id, teamId],
      );
      // 30 active/supervised/supported matters for >25 finance matching test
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
           tenant_id, 'MAT-FIN-' || lpad(g::text, 2, '0'), 1, 'FIN-' || lpad(g::text, 2, '0'),
           'Finance Match ' || g, client_type, client_id,
           practice_area_id, work_type_subcategory_id,
           CASE WHEN g = 30 THEN 'matter_status.closed' ELSE 'matter_status.active' END,
           current_stage_id,
           'P-000001', 'P-000002', 'P-000001', $3,
           'risk_rating.high', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"amlStatus":"Pending"}'::jsonb, '{}'::jsonb
         FROM public.matters, generate_series(1, 30) g
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, base.id, teamId],
      );
    });

    const commonOpts = {
      hasRestrictedMatterAccess: false,
      canViewCdd: false,
      effectiveWorkPersonId: 'P-000002',
      relevantPersonIds: ['P-000002'],
      supportedFeeEarnerIds: ['P-000002'],
      openingStatusIds: ['matter_status.prospective', 'matter_status.cmi_incomplete'],
      highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
      criticalRiskRatingIds: ['risk_rating.critical'],
      criticalDateFields: getAllCriticalDateFields(),
      todayIso: TODAY,
      tomorrowIso: TOMORROW,
      next7DaysIso: NEXT_7,
      next14DaysIso: NEXT_14,
      wantSummary: true,
      wantMyActiveList: true,
      wantHighRiskList: true,
      wantConflictsList: true,
      wantToDoDates: true,
      extraMatterIds: ['MAT-STAFF-S204B2'],
    };

    // Blocked viewer P-000002 sees ZERO staff matter anywhere
    const blocked = await matterRepo.getHomeMattersBundle<Matter>(ctxA, 'P-000002', commonOpts);
    expect(blocked.highRiskItems.map((m) => m.id)).not.toContain('MAT-STAFF-S204B2');
    expect(blocked.conflictsItems.map((m) => m.id)).not.toContain('MAT-STAFF-S204B2');
    expect(blocked.toDoDateItems.map((d) => d.matterId)).not.toContain('MAT-STAFF-S204B2');
    expect(blocked.linkedMatterRefs.map((r) => r.id)).not.toContain('MAT-STAFF-S204B2');
    // CDD redacted when canViewCdd=false
    expect(blocked.highRiskItems[0]?.amlStatus).toBe('Not available to you');

    // Positive control: allow-listed P-000001 DOES see MAT-STAFF-S204B2
    const allowed = await matterRepo.getHomeMattersBundle<Matter>(ctxA, 'P-000001', {
      ...commonOpts,
      canViewCdd: true,
    });
    expect(allowed.highRiskItems.map((m) => m.id)).toContain('MAT-STAFF-S204B2');
    expect(allowed.conflictsItems.map((m) => m.id)).toContain('MAT-STAFF-S204B2');
    expect(allowed.toDoDateItems.map((d) => d.matterId)).toContain('MAT-STAFF-S204B2');
    expect(allowed.linkedMatterRefs.map((r) => r.id)).toContain('MAT-STAFF-S204B2');

    // Finance match lookup returns ALL 30 matters (>25 cap), incl. closed #30 for supported FE, hiding staff matter from P-000002
    const finIds = [
      'MAT-STAFF-S204B2',
      ...Array.from({ length: 30 }, (_, i) => `MAT-FIN-${String(i + 1).padStart(2, '0')}`),
    ];
    const finBlocked = await matterRepo.listHomeMatterFinanceMatches(ctxA, 'P-000002', {
      hasRestrictedMatterAccess: false,
      effectiveWorkPersonId: 'P-000002',
      supportedFeeEarnerIds: ['P-000002'],
      candidateMatterIds: finIds,
      candidateMatterNumbers: [],
    });
    expect(finBlocked.length).toBe(30);
    expect(finBlocked.map((r) => r.id)).not.toContain('MAT-STAFF-S204B2');
    expect(finBlocked.find((r) => r.id === 'MAT-FIN-30')?.isSupportedFeeEarner).toBe(true);
    expect(finBlocked.find((r) => r.id === 'MAT-FIN-30')?.isMyActive).toBe(false);

    const finAllowed = await matterRepo.listHomeMatterFinanceMatches(ctxA, 'P-000001', {
      hasRestrictedMatterAccess: false,
      effectiveWorkPersonId: 'P-000001',
      supportedFeeEarnerIds: ['P-000002'],
      candidateMatterIds: finIds,
      candidateMatterNumbers: [],
    });
    expect(finAllowed.map((r) => r.id)).toContain('MAT-STAFF-S204B2');

    // Partner attention CDD: returns empty when !canViewCdd, excludes passed matter numbers & staff matter when blocked
    const attnNoCdd = await matterRepo.listHomePartnerAttentionCddMatters(ctxA, 'P-000001', {
      canViewCdd: false,
      effectiveWorkPersonId: 'P-000001',
      highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
      excludeMatterNumbers: [],
    });
    expect(attnNoCdd.totalCount).toBe(0);
    const attnAllowed = await matterRepo.listHomePartnerAttentionCddMatters<Matter>(
      ctxA,
      'P-000001',
      {
        canViewCdd: true,
        effectiveWorkPersonId: 'P-000001',
        highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
        excludeMatterNumbers: ['FIN-01'],
        limit: 6,
      },
    );
    expect(attnAllowed.items.length).toBe(6);
    expect(attnAllowed.totalCount).toBeGreaterThanOrEqual(30);
    expect(attnAllowed.items.map((m) => m.matterNumber)).not.toContain('FIN-01');

    // Tenant B isolation + tampered record IDs from Tenant A
    const tenantB = await matterRepo.getHomeMattersBundle<Matter>(ctxB, 'P-000001', {
      ...commonOpts,
      canViewCdd: true,
      hasRestrictedMatterAccess: true,
    });
    expect(tenantB.highRiskItems.map((m) => m.id)).not.toContain('MAT-STAFF-S204B2');
    expect(tenantB.highRiskItems.some((m) => m.id.startsWith('MAT-FIN-'))).toBe(false);
    expect(tenantB.conflictsItems.map((m) => m.id)).not.toContain('MAT-STAFF-S204B2');
    expect(tenantB.toDoDateItems.map((d) => d.matterId)).not.toContain('MAT-STAFF-S204B2');
    expect(tenantB.linkedMatterRefs).toEqual([]);
    const finB = await matterRepo.listHomeMatterFinanceMatches(ctxB, 'P-000001', {
      hasRestrictedMatterAccess: true,
      effectiveWorkPersonId: 'P-000001',
      supportedFeeEarnerIds: ['P-000002'],
      candidateMatterIds: finIds,
      candidateMatterNumbers: ['STF-204B2', 'FIN-01'],
    });
    expect(finB).toEqual([]);
    const attnB = await matterRepo.listHomePartnerAttentionCddMatters<Matter>(ctxB, 'P-000001', {
      hasRestrictedMatterAccess: true,
      canViewCdd: true,
      effectiveWorkPersonId: 'P-000001',
      highRiskRatingIds: ['risk_rating.high', 'risk_rating.critical'],
      excludeMatterNumbers: [],
    });
    expect(attnB.items.some((m) => m.id === 'MAT-STAFF-S204B2' || m.id.startsWith('MAT-FIN-'))).toBe(false);

    // Forged tenant claims (R439 mismatched tenantId vs postgresDatabaseName — avoids PgBouncer retry stall)
    const forgedCtx = Object.freeze({ ...ctxA, tenantId: ctxB.tenantId });
    await expect(
      matterRepo.getHomeMattersBundle(forgedCtx, 'P-000001', commonOpts),
    ).rejects.toThrow();
    await expect(
      matterRepo.listHomeMatterFinanceMatches(forgedCtx, 'P-000001', {
        effectiveWorkPersonId: 'P-000001',
        supportedFeeEarnerIds: [],
        candidateMatterIds: ['MAT-FIN-01'],
        candidateMatterNumbers: [],
      }),
    ).rejects.toThrow();
    await expect(
      matterRepo.listHomePartnerAttentionCddMatters(forgedCtx, 'P-000001', {
        canViewCdd: true,
        effectiveWorkPersonId: 'P-000001',
        highRiskRatingIds: ['risk_rating.high'],
        excludeMatterNumbers: [],
      }),
    ).rejects.toThrow();
  }, 30_000);
});
