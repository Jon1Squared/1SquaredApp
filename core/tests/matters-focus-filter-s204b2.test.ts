import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantMatterRepository,
} from '@platform/core';
import { valueBySystemKey } from '@/domain/lists';
import { getAllCriticalDateFields } from '@/domain/matters';
import type { ChoiceValue, Matter, Team } from '@/domain/types';
import {
  loadMattersListPageData,
  parseMattersFocusParam,
} from '@/server/pageLoaders';
import { resetAllDemoData } from '@/server/services';
import {
  runAsTestActor,
  testTenantCtx,
} from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';

describe('S2-04b-2: /matters?focus= filter (openings, conflicts, high-risk, dates)', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('parses valid focus values and ignores unknown values', () => {
    expect(parseMattersFocusParam('openings')).toBe('openings');
    expect(parseMattersFocusParam('conflicts')).toBe('conflicts');
    expect(parseMattersFocusParam('high-risk')).toBe('high-risk');
    expect(parseMattersFocusParam('dates')).toBe('dates');
    expect(parseMattersFocusParam('unknown')).toBeNull();
    expect(parseMattersFocusParam('')).toBeNull();
    expect(parseMattersFocusParam(undefined)).toBeNull();
  });

  it('filters all 4 focus values, excludes merged matters, enforces staff-matter & two-tenant isolation, combines with q/sort/page, and rejects forged claims', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = testSecondTenantContext('fictional-chambers-uk');
    const matterRepo = new TenantMatterRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const catRepo = new TenantCatalogueRepository();
    const [teams, values] = await Promise.all([
      hrRepo.listAllTeams<Team>(ctxA),
      catRepo.listAllChoiceValues<ChoiceValue>(ctxA),
    ]);
    const prospectiveId =
      valueBySystemKey(values, 'matter_status', 'prospective')?.id ??
      'matter_status.prospective';
    const teamId = teams[0]!.id;
    const base = (
      await matterRepo.listVisibleMatters<Matter>(ctxA, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      const insertMatter = async (
        id: string,
        title: string,
        statusId: string,
        riskId: string,
        conflictStatus: string,
        isStaff: boolean,
        allowList: string,
        openingJson: string,
        milestonesJson: string,
      ) => {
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
             tenant_id, $3, 1, $3, $4, client_type, client_id,
             practice_area_id, work_type_subcategory_id, $5, current_stage_id,
             'P-000001', 'P-000002', 'P-000001', $6,
             $7, $8, $9, FALSE,
             'Signed & returned', NOW(), NOW(),
             '[]'::jsonb, $10::jsonb,
             '{}'::jsonb, '{}'::jsonb, $11::jsonb, $12::jsonb
           FROM public.matters
           WHERE tenant_id = $1 AND id = $2`,
          [
            ctxA.tenantId,
            base.id,
            id,
            title,
            statusId,
            teamId,
            riskId,
            conflictStatus,
            isStaff,
            allowList,
            openingJson,
            milestonesJson,
          ],
        );
      };

      // Public matters matching each focus (with unique search token F0C9)
      await insertMatter('M-FOC-OPEN', 'F0C9 Opening Matter', prospectiveId, 'risk_rating.low', 'Cleared', false, '[]', '{}', '{}');
      await insertMatter('M-FOC-CONF', 'F0C9 Conflict Matter', 'matter_status.active', 'risk_rating.low', 'Unrecognised escalated', false, '[]', '{"conflictDecision":null}', '{}');
      await insertMatter('M-FOC-HR', 'F0C9 High Risk Matter', 'matter_status.active', 'risk_rating.high', 'Cleared', false, '[]', '{}', '{}');
      await insertMatter('M-FOC-DATE', 'F0C9 Date Matter', 'matter_status.active', 'risk_rating.low', 'Cleared', false, '[]', '{}', '{"targetCompletionAt":"2026-12-30"}');
      // Merged matter must be EXCLUDED from /matters?focus=*
      await insertMatter('M-FOC-MERGED', 'F0C9 Merged High Risk', 'matter_status.active', 'risk_rating.critical', 'Pending conflict review', false, '[]', '{"mergedIntoId":"M-FOC-HR"}', '{"targetCompletionAt":"2026-12-30"}');
      // Staff matter (NO barrier) visible ONLY to P-000001
      await insertMatter('M-FOC-STAFF', 'F0C9 Staff All Focus', prospectiveId, 'risk_rating.critical', 'Pending conflict review', true, '["P-000001"]', '{}', '{"targetCompletionAt":"2026-12-30"}');
    });

    // Check P-000002 (blocked from staff matter, cannot bypass via focus)
    for (const [focus, expectedId] of [
      ['openings', 'M-FOC-OPEN'],
      ['conflicts', 'M-FOC-CONF'],
      ['high-risk', 'M-FOC-HR'],
      ['dates', 'M-FOC-DATE'],
    ] as const) {
      const blocked = await runAsTestActor(
        'P-000002',
        () => loadMattersListPageData('P-000002', { focus, query: 'F0C9', page: 1, pageSize: 25, sortBy: 'matter', sortDir: 'asc' }),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(blocked.filters.focus).toBe(focus);
      expect(blocked.matters.map((m) => m.id)).toEqual([expectedId]);
      expect(blocked.pagination.totalCount).toBe(1);

      // Positive control: P-000001 sees both public and staff matter (and still NOT merged)
      const allowed = await runAsTestActor(
        'P-000001',
        () => loadMattersListPageData('P-000001', { focus, query: 'F0C9', page: 1, pageSize: 25, sortBy: 'matter', sortDir: 'asc' }),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(allowed.matters.map((m) => m.id)).toEqual([expectedId, 'M-FOC-STAFF']);
      expect(allowed.pagination.totalCount).toBe(2);
    }

    // Unknown focus ignored in loader
    const unknownRes = await runAsTestActor(
      'P-000001',
      () => loadMattersListPageData('P-000001', { focus: 'nope' as never, query: 'F0C9' }),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(unknownRes.filters.focus).toBeNull();
    expect(unknownRes.matters.length).toBe(5); // all 4 public + 1 staff, excluding merged

    // Two-tenant isolation on listVisibleMattersPageWithCount with focus
    const tenantB = await matterRepo.listVisibleMattersPageWithCount<Matter>(ctxB, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
      focus: 'dates',
      focusNext14DaysIso: '2027-01-14',
      focusCriticalDateFields: getAllCriticalDateFields(),
      query: 'F0C9',
    });
    expect(tenantB.items).toEqual([]);
    expect(tenantB.totalCount).toBe(0);

    // Forged tenant claim rejected (R439 mismatched tenantId vs postgresDatabaseName)
    const forgedCtx = Object.freeze({ ...ctxA, tenantId: ctxB.tenantId });
    await expect(
      matterRepo.listVisibleMattersPageWithCount(forgedCtx, {
        viewerId: 'P-000001',
        focus: 'conflicts',
      }),
    ).rejects.toThrow();
  }, 30_000);
});
