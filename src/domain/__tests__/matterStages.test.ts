import { describe, expect, it } from 'vitest';
import { buildSeedLists } from '@/seed/lists';
import { reorder } from '@/domain/lists';
import {
  formatMatterStageStatusText,
  resolveMatterStageGroup,
  resolveMatterStageList,
} from '@/domain/matterStages';
import { MATTER_FIELD_MODEL, resolveFieldOptions } from '@/domain/matters';
import type { ChoiceValue } from '@/domain/types';

function makeMappedValues(
  workTypeId: string,
  mappedTargetId: string,
): ChoiceValue[] {
  const values = buildSeedLists().values.map((v) => ({ ...v, meta: v.meta ? { ...v.meta } : undefined }));
  const wt = values.find((v) => v.listKey === 'work_type' && v.id === workTypeId);
  if (wt) {
    wt.meta = { ...(wt.meta ?? {}), matterStageId: mappedTargetId };
  }
  return values;
}

describe('S2-02: matterStages domain helpers & reorder scoping', () => {
  const seedValues = buildSeedLists().values;
  const allGroups = seedValues.filter((v) => v.listKey === 'matter_stage_group' && v.active);

  it('seeds all 9 stage groups and resolves each by work-type mapping strictly by ID', () => {
    expect(allGroups).toHaveLength(9);
    const expectedCounts: Record<string, number> = {
      'matter_stage_group.default_group': 7,
      'matter_stage_group.civil_litigation_multi_track': 11,
      'matter_stage_group.employment_tribunal_claim': 8,
      'matter_stage_group.family_financial_remedies': 11,
      'matter_stage_group.residential_conveyancing_purchase': 8,
      'matter_stage_group.probate_and_estate_administration': 9,
      'matter_stage_group.corporate_manda_share_purchase_buy_side': 7,
      'matter_stage_group.debt_recovery': 4,
      'matter_stage_group.advisory_non_contentious_advice': 3,
    };
    const sampleWorkType = seedValues.find((v) => v.listKey === 'work_type' && v.parentId)!;
    for (const [groupId, count] of Object.entries(expectedCounts)) {
      const mapped = makeMappedValues(sampleWorkType.id, groupId);
      const list = resolveMatterStageList(mapped, {
        workTypeSubcategoryId: sampleWorkType.id,
        stageId: '',
      });
      expect(list.groupId).toBe(groupId);
      expect(list.stages).toHaveLength(count);
      expect(list.isUnset).toBe(true);
      expect(list.progressPct).toBeNull();
    }
  });

  it('falls back work_type -> practice_area -> default_group and supports stage/milestone indirection', () => {
    const pa = seedValues.find((v) => v.listKey === 'work_type' && !v.parentId)!;
    const sub = seedValues.find((v) => v.listKey === 'work_type' && v.parentId === pa.id)!;

    // Unmapped falls back to default_group (7 stages)
    const fallback = resolveMatterStageGroup(seedValues, sub.id, pa.id);
    expect(fallback.groupId).toBe('matter_stage_group.default_group');
    expect(fallback.source).toBe('default_group');

    // Practice area mapping applies when subcategory is unmapped
    const paMapped = makeMappedValues(pa.id, 'matter_stage_group.debt_recovery');
    const fromPa = resolveMatterStageGroup(paMapped, sub.id, pa.id);
    expect(fromPa.groupId).toBe('matter_stage_group.debt_recovery');
    expect(fromPa.source).toBe('practice_area');

    // Subcategory pointing to a stage ID resolves to that stage's group
    const debtStage = seedValues.find(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.meta?.stageGroupId === 'matter_stage_group.debt_recovery',
    )!;
    const indirect = resolveMatterStageGroup(
      makeMappedValues(sub.id, debtStage.id),
      sub.id,
      pa.id,
    );
    expect(indirect.groupId).toBe('matter_stage_group.debt_recovery');
    expect(indirect.source).toBe('work_type');
  });

  it('handles renamed, inactive, cross-group, empty, missing, and Stage 7 of 7 cleanly without regex', () => {
    const defaultStages = seedValues
      .filter(
        (v) =>
          v.listKey === 'matter_stage' &&
          !v.parentId &&
          v.meta?.stageGroupId === 'matter_stage_group.default_group',
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);
    expect(defaultStages).toHaveLength(7);

    // Stage 7 is NOT clamped to 6!
    const stage7 = defaultStages[6]!;
    const s7List = resolveMatterStageList(seedValues, { stageId: stage7.id });
    expect(s7List.currentIndex).toBe(6);
    expect(s7List.progressPct).toBe(100);
    expect(formatMatterStageStatusText(s7List)).toBe('Stage 7 of 7');

    // Renamed stage still resolves to index 0
    const renamed = seedValues.map((v) =>
      v.id === defaultStages[0]!.id ? { ...v, label: 'Custom Opening Name' } : v,
    );
    const renList = resolveMatterStageList(renamed, { stageId: defaultStages[0]!.id });
    expect(renList.currentIndex).toBe(0);
    expect(renList.currentStage?.label).toBe('Custom Opening Name');

    // Archived (inactive) stage preserved with label
    const archived = seedValues.map((v) =>
      v.id === defaultStages[1]!.id ? { ...v, active: false } : v,
    );
    const archList = resolveMatterStageList(archived, { stageId: defaultStages[1]!.id });
    expect(archList.isInactive).toBe(true);
    expect(archList.currentIndex).toBe(-1);
    expect(archList.progressPct).toBeNull();
    expect(formatMatterStageStatusText(archList)).toContain('archived stage');

    // Cross-group saved stage kept intact with notice metadata
    const wt = seedValues.find((v) => v.listKey === 'work_type' && v.parentId)!;
    const mapped = makeMappedValues(wt.id, 'matter_stage_group.debt_recovery');
    const crossList = resolveMatterStageList(mapped, {
      workTypeSubcategoryId: wt.id,
      stageId: stage7.id,
    });
    expect(crossList.isCrossGroup).toBe(true);
    expect(crossList.currentStage?.id).toBe(stage7.id);
    expect(crossList.currentStageGroupLabel).toContain('Default');
    expect(crossList.progressPct).toBeNull();

    // Missing unknown ID
    const missingList = resolveMatterStageList(seedValues, { stageId: 'matter_stage.does_not_exist' });
    expect(missingList.isMissing).toBe(true);
    expect(missingList.progressPct).toBeNull();
    expect(formatMatterStageStatusText(missingList)).toBe('Unknown stage');

    // Empty stage list (no active groups)
    const emptyList = resolveMatterStageList([], { stageId: '' });
    expect(emptyList.stages).toHaveLength(0);
    expect(emptyList.groupId).toBeNull();
  });

  it('scopes lists.reorder() for matter_stage strictly to meta.stageGroupId', () => {
    const debtStages = seedValues
      .filter(
        (v) =>
          v.listKey === 'matter_stage' &&
          !v.parentId &&
          v.meta?.stageGroupId === 'matter_stage_group.debt_recovery',
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const defaultStagesBefore = seedValues.filter(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.meta?.stageGroupId === 'matter_stage_group.default_group',
    );
    const changed = reorder(seedValues, debtStages[0]!.id, 1);
    expect(changed.length).toBeGreaterThan(0);
    // Every changed row must belong to debt_recovery — never default_group or another list
    for (const row of changed) {
      expect(row.meta?.stageGroupId).toBe('matter_stage_group.debt_recovery');
    }
    expect(defaultStagesBefore.some((d) => changed.some((c) => c.id === d.id))).toBe(false);
  });

  it('scopes CORE-060 field options to resolved stage group while keeping saved cross-group stage selectable', () => {
    const wt = seedValues.find((v) => v.listKey === 'work_type' && v.parentId)!;
    const mapped = makeMappedValues(wt.id, 'matter_stage_group.advisory_non_contentious_advice');
    const stageField = MATTER_FIELD_MODEL.coreFields.find((f) => f.id === 'CORE-060')!;
    const crossStage = seedValues.find(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.meta?.stageGroupId === 'matter_stage_group.default_group',
    )!;
    const opts = resolveFieldOptions(stageField, mapped, {
      workTypeSubcategoryId: wt.id,
      stageId: crossStage.id,
    } as never);
    // 3 active advisory stages + 1 preserved cross-group current stage
    expect(opts).toHaveLength(4);
    expect(opts.some((o) => o.id === crossStage.id)).toBe(true);
  });
});
