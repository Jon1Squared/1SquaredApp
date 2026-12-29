import type { ChoiceValue, Matter } from './types';

export interface ResolvedMatterStageGroup {
  readonly groupId: string | null;
  readonly groupLabel: string;
  readonly source: 'work_type' | 'practice_area' | 'default_group' | 'first_active' | 'none';
}

export interface ResolvedMatterStageList {
  readonly groupId: string | null;
  readonly groupLabel: string;
  readonly stages: readonly ChoiceValue[];
  readonly currentStage: ChoiceValue | null;
  readonly currentStageGroupId: string | null;
  readonly currentStageGroupLabel: string | null;
  readonly currentIndex: number;
  readonly isCrossGroup: boolean;
  readonly isInactive: boolean;
  readonly isUnset: boolean;
  readonly isMissing: boolean;
  readonly progressPct: number | null;
}

function getStringMeta(value: ChoiceValue | undefined, key: string): string | null {
  const raw = value?.meta?.[key];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareBySortAndId(a: ChoiceValue, b: ChoiceValue): number {
  const sortDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  if (sortDiff !== 0) return sortDiff;
  return a.id.localeCompare(b.id);
}

function findActiveGroupById(
  values: readonly ChoiceValue[],
  groupId: string | null | undefined,
): ChoiceValue | null {
  if (!groupId?.trim()) return null;
  const match = values.find(
    (v) => v.listKey === 'matter_stage_group' && v.id === groupId.trim() && v.active,
  );
  return match ?? null;
}

function resolveStageGroupFromMappedId(
  values: readonly ChoiceValue[],
  mappedId: string | null,
): ChoiceValue | null {
  if (!mappedId) return null;
  const directGroup = findActiveGroupById(values, mappedId);
  if (directGroup) return directGroup;

  // Handle indirection where meta.matterStageId points to a matter_stage stage or milestone ID.
  const stageOrMilestone = values.find(
    (v) => v.listKey === 'matter_stage' && v.id === mappedId,
  );
  if (!stageOrMilestone) return null;
  let stageValue: ChoiceValue | undefined = stageOrMilestone;
  if (stageOrMilestone.parentId) {
    stageValue = values.find(
      (v) => v.listKey === 'matter_stage' && v.id === stageOrMilestone.parentId,
    );
  }
  const indirectGroupId = getStringMeta(stageValue, 'stageGroupId');
  return findActiveGroupById(values, indirectGroupId);
}

/**
 * Resolves the active `matter_stage_group` for a matter based strictly on stable IDs:
 * 1. Selected `work_type` subcategory (`meta.matterStageId`)
 * 2. Parent `work_type` practice area (`meta.matterStageId`)
 * 3. Active `matter_stage_group` with `systemKey === 'default_group'`
 * 4. First active `matter_stage_group` ordered by `(sortOrder ASC, id ASC)`
 */
export function resolveMatterStageGroup(
  values: readonly ChoiceValue[],
  workTypeSubcategoryId?: string | null,
  practiceAreaId?: string | null,
): ResolvedMatterStageGroup {
  if (workTypeSubcategoryId?.trim()) {
    const sub = values.find(
      (v) => v.listKey === 'work_type' && v.id === workTypeSubcategoryId.trim(),
    );
    const mapped = resolveStageGroupFromMappedId(values, getStringMeta(sub, 'matterStageId'));
    if (mapped) {
      return {
        groupId: mapped.id,
        groupLabel: mapped.label,
        source: 'work_type',
      };
    }
    // If practiceAreaId wasn't passed explicitly, check the subcategory's parentId.
    if (!practiceAreaId?.trim() && sub?.parentId) {
      const parentFromSub = values.find(
        (v) => v.listKey === 'work_type' && v.id === sub.parentId,
      );
      const parentMapped = resolveStageGroupFromMappedId(
        values,
        getStringMeta(parentFromSub, 'matterStageId'),
      );
      if (parentMapped) {
        return {
          groupId: parentMapped.id,
          groupLabel: parentMapped.label,
          source: 'practice_area',
        };
      }
    }
  }

  if (practiceAreaId?.trim()) {
    const pa = values.find(
      (v) => v.listKey === 'work_type' && v.id === practiceAreaId.trim(),
    );
    const mapped = resolveStageGroupFromMappedId(values, getStringMeta(pa, 'matterStageId'));
    if (mapped) {
      return {
        groupId: mapped.id,
        groupLabel: mapped.label,
        source: 'practice_area',
      };
    }
  }

  const activeGroups = values
    .filter((v) => v.listKey === 'matter_stage_group' && v.active)
    .sort(compareBySortAndId);
  const defaultGroup = activeGroups.find(
    (g) =>
      g.systemKey === 'default_group' ||
      getStringMeta(g, 'systemKey') === 'default_group',
  );
  if (defaultGroup) {
    return {
      groupId: defaultGroup.id,
      groupLabel: defaultGroup.label,
      source: 'default_group',
    };
  }
  const firstActive = activeGroups[0];
  if (firstActive) {
    return {
      groupId: firstActive.id,
      groupLabel: firstActive.label,
      source: 'first_active',
    };
  }
  return {
    groupId: null,
    groupLabel: 'Default',
    source: 'none',
  };
}

export interface MatterStageTarget {
  readonly stageId?: string | null;
  readonly workTypeSubcategoryId?: string | null;
  readonly practiceAreaId?: string | null;
}

/**
 * Resolves the full ordered stage list and current stage positioning strictly by
 * `ChoiceValue.id` and `(sortOrder ASC, id ASC)` — never by label text or regex.
 */
export function resolveMatterStageList(
  values: readonly ChoiceValue[],
  matter: Pick<Matter, 'stageId' | 'workTypeSubcategoryId' | 'practiceAreaId'> | MatterStageTarget,
): ResolvedMatterStageList {
  const group = resolveMatterStageGroup(
    values,
    matter.workTypeSubcategoryId,
    matter.practiceAreaId,
  );
  const stages = group.groupId
    ? values
        .filter(
          (v) =>
            v.listKey === 'matter_stage' &&
            !v.parentId &&
            v.active &&
            getStringMeta(v, 'stageGroupId') === group.groupId,
        )
        .sort(compareBySortAndId)
    : [];

  const rawStageId = matter.stageId?.trim() || '';
  if (!rawStageId) {
    return {
      groupId: group.groupId,
      groupLabel: group.groupLabel,
      stages,
      currentStage: null,
      currentStageGroupId: null,
      currentStageGroupLabel: null,
      currentIndex: -1,
      isCrossGroup: false,
      isInactive: false,
      isUnset: true,
      isMissing: false,
      progressPct: null,
    };
  }

  const savedValue =
    values.find((v) => v.listKey === 'matter_stage' && v.id === rawStageId) ?? null;
  if (!savedValue) {
    return {
      groupId: group.groupId,
      groupLabel: group.groupLabel,
      stages,
      currentStage: null,
      currentStageGroupId: null,
      currentStageGroupLabel: null,
      currentIndex: -1,
      isCrossGroup: false,
      isInactive: false,
      isUnset: false,
      isMissing: true,
      progressPct: null,
    };
  }

  const savedGroupId = getStringMeta(savedValue, 'stageGroupId');
  const savedGroupLabel = savedGroupId
    ? (values.find((v) => v.listKey === 'matter_stage_group' && v.id === savedGroupId)?.label ??
        savedGroupId)
    : null;
  const isCrossGroup = Boolean(
    group.groupId && savedGroupId !== group.groupId,
  );
  const isInactive = !savedValue.active;
  const activeIdx =
    !isCrossGroup && !isInactive
      ? stages.findIndex((s) => s.id === savedValue.id)
      : -1;
  const progressPct =
    activeIdx >= 0 && stages.length > 0
      ? Math.round(((activeIdx + 1) / stages.length) * 100)
      : null;

  return {
    groupId: group.groupId,
    groupLabel: group.groupLabel,
    stages,
    currentStage: savedValue,
    currentStageGroupId: savedGroupId,
    currentStageGroupLabel: savedGroupLabel,
    currentIndex: activeIdx,
    isCrossGroup,
    isInactive,
    isUnset: false,
    isMissing: false,
    progressPct,
  };
}

/**
 * Formats a concise human-readable summary for the matter stage bar.
 */
export function formatMatterStageStatusText(
  stageList: ResolvedMatterStageList,
): string {
  if (stageList.isUnset) return 'No stage set';
  if (stageList.isMissing) return 'Unknown stage';
  if (stageList.currentIndex >= 0 && stageList.stages.length > 0) {
    return `Stage ${stageList.currentIndex + 1} of ${stageList.stages.length}`;
  }
  if (stageList.currentStage) {
    if (stageList.isInactive) return `${stageList.currentStage.label} (archived stage)`;
    if (stageList.isCrossGroup) {
      return stageList.currentStageGroupLabel
        ? `${stageList.currentStage.label} (from ${stageList.currentStageGroupLabel})`
        : stageList.currentStage.label;
    }
    return stageList.currentStage.label;
  }
  return 'No stage set';
}
