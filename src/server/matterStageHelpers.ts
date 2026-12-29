import 'server-only';

/**
 * Matter stage validation and default resolution helpers (`src/server/matterStageHelpers.ts`, S2-02).
 *
 * Extracted module: obeys the one-way dependency rule (never imports `./services`).
 * Does NOT write `public.matters.stage_group_id` (`R1026`): the stage group is always
 * resolved live from the matter's work type / practice area.
 */

import {
  resolveMatterStageGroup,
  resolveMatterStageList,
} from '@/domain/matterStages';
import type { ChoiceValue } from '@/domain/types';

export interface ResolveMatterStageForSaveInput {
  readonly inputStageId: string | undefined | null;
  readonly existingStageId: string | undefined | null;
  readonly isExisting: boolean;
  readonly isExistingUnopened?: boolean;
  readonly isDraftSave: boolean;
  readonly workTypeSubcategoryId?: string | null;
  readonly practiceAreaId?: string | null;
}

export type ResolveMatterStageForSaveResult =
  | { readonly ok: true; readonly stageId: string }
  | { readonly ok: false; readonly error: string };

/**
 * Returns the first active stage ID for the matter's resolved stage group,
 * or `''` if the resolved group has no active stages.
 */
export function resolveDefaultStageIdForMatter(
  values: readonly ChoiceValue[],
  params: {
    readonly workTypeSubcategoryId?: string | null;
    readonly practiceAreaId?: string | null;
  },
): string {
  const list = resolveMatterStageList(values, {
    workTypeSubcategoryId: params.workTypeSubcategoryId,
    practiceAreaId: params.practiceAreaId,
    stageId: '',
  });
  return list.stages[0]?.id ?? '';
}

/**
 * Validates a matter stage change only when the stage is actually changed.
 * Unchanged existing stages (even renamed, archived, missing, or from another group)
 * are preserved intact on unrelated edits.
 */
export function validateMatterStageChange(
  values: readonly ChoiceValue[],
  params: ResolveMatterStageForSaveInput,
): ResolveMatterStageForSaveResult {
  const existingStage = (params.existingStageId ?? '').trim();
  const hasExplicitInput =
    params.inputStageId !== undefined && params.inputStageId !== null;
  const nextStage = hasExplicitInput ? params.inputStageId!.trim() : '';

  // Existing matter: preserve saved stage unchanged unless caller explicitly changed it,
  // except when an unopened draft with no stage is submitted/opened for the first time (R1036).
  if (params.isExisting) {
    if (!hasExplicitInput || nextStage === existingStage) {
      if (!existingStage && !params.isDraftSave && params.isExistingUnopened) {
        return {
          ok: true,
          stageId: resolveDefaultStageIdForMatter(values, {
            workTypeSubcategoryId: params.workTypeSubcategoryId,
            practiceAreaId: params.practiceAreaId,
          }),
        };
      }
      return { ok: true, stageId: existingStage };
    }
    if (!nextStage) {
      if (params.isDraftSave) {
        return { ok: true, stageId: '' };
      }
      return {
        ok: false,
        error: 'Select an active stage from this matter’s stage list.',
      };
    }
  } else if (!nextStage) {
    // New matter with no explicit stage: leave draft empty; default non-draft to group's first active stage.
    if (params.isDraftSave) {
      return { ok: true, stageId: '' };
    }
    return {
      ok: true,
      stageId: resolveDefaultStageIdForMatter(values, {
        workTypeSubcategoryId: params.workTypeSubcategoryId,
        practiceAreaId: params.practiceAreaId,
      }),
    };
  }

  // Caller explicitly set or changed stageId to a non-empty value: validate strictly.
  const group = resolveMatterStageGroup(
    values,
    params.workTypeSubcategoryId,
    params.practiceAreaId,
  );
  const candidate = values.find(
    (v) => v.listKey === 'matter_stage' && v.id === nextStage,
  );
  if (!candidate) {
    return {
      ok: false,
      error: 'The selected matter stage was not found in this firm’s stage lists.',
    };
  }
  if (candidate.parentId) {
    return {
      ok: false,
      error: 'Select a matter stage rather than a milestone.',
    };
  }
  if (!candidate.active) {
    return {
      ok: false,
      error: 'The selected matter stage is archived. Choose an active stage.',
    };
  }
  const candidateGroupId =
    typeof candidate.meta?.stageGroupId === 'string'
      ? candidate.meta.stageGroupId.trim()
      : '';
  if (group.groupId && candidateGroupId !== group.groupId) {
    return {
      ok: false,
      error: `The selected stage does not belong to "${group.groupLabel}".`,
    };
  }
  return { ok: true, stageId: candidate.id };
}
