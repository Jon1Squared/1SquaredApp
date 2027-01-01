import 'server-only';

/**
 * Shared access, eligibility, admin-fallback, and reviewer-departure helpers
 * for assignee-only leaver review tasks (`R1142`):
 *   - `barrier_leaver_reassignment`
 *   - `staff_matter_leaver_reassignment`
 *   - `flagged_register_leaver_reassignment`
 *
 * Leaf module: never imports `./services` and uses zero `includeRestricted: true` calls.
 */

import {
  ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
  type AssigneeOnlyReviewTaskTrigger,
  type RbacConfiguration,
  type TenantConfiguration,
} from '@platform/core';
import { isWorkingAtFirm } from '@/domain/employment';
import type { Person, Team } from '@/domain/types';
import { resolvePersonPermissionSet } from './rbacRuntime';

const ASSIGNEE_ONLY_TRIGGER_SET = new Set<string>(
  ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
);

export function isAssigneeOnlyReviewTaskTrigger(
  trigger: string | null | undefined,
): trigger is AssigneeOnlyReviewTaskTrigger {
  return Boolean(trigger && ASSIGNEE_ONLY_TRIGGER_SET.has(trigger));
}

export function extractExcludedPersonIdsFromProfile(
  profileJson: Record<string, unknown> | null | undefined,
): Set<string> {
  const out = new Set<string>();
  const raw = profileJson?.excludedPersonIds;
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === 'string' && id.trim()) out.add(id.trim());
    }
  }
  return out;
}

export function isPersonEligibleForReviewTask(params: {
  readonly person: Person | null | undefined;
  readonly trigger: AssigneeOnlyReviewTaskTrigger;
  readonly excludedPersonIds?: ReadonlySet<string>;
  readonly barrierDeniedPersonIds?: ReadonlySet<string>;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantConfig?: TenantConfiguration;
}): boolean {
  const { person, trigger } = params;
  if (!person || !person.isEmployee || person.mergedIntoId || !isWorkingAtFirm(person)) {
    return false;
  }
  if (params.excludedPersonIds?.has(person.id)) return false;
  if (params.barrierDeniedPersonIds?.has(person.id)) return false;

  const perms = resolvePersonPermissionSet(person, {
    allPeople: params.allPeople,
    teams: params.teams,
    mfaVerified: true,
    config: { ...(params.tenantConfig ?? {}), rbac: params.rbacConfig },
  }).permissions;

  if (trigger === 'barrier_leaver_reassignment') {
    return perms.has('barrier:manage');
  }
  if (trigger === 'staff_matter_leaver_reassignment') {
    return (
      perms.has('matter:restricted:access') ||
      perms.has('barrier:manage') ||
      perms.has('admin:access')
    );
  }
  // flagged_register_leaver_reassignment
  return (
    perms.has('barrier:manage') ||
    perms.has('risk:view') ||
    perms.has('admin:access')
  );
}

/**
 * Selects primary eligible reviewers; for `staff_matter_leaver_reassignment` and
 * `flagged_register_leaver_reassignment`, falls back to non-excluded active `admin:access`
 * holders when no primary reviewer is available (`R1142`).
 */
export function resolveEligibleReviewTaskAssignees(params: {
  readonly trigger: AssigneeOnlyReviewTaskTrigger;
  readonly excludedPersonIds?: ReadonlySet<string>;
  readonly barrierDeniedPersonIds?: ReadonlySet<string>;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantConfig?: TenantConfiguration;
}): string[] {
  const active = params.allPeople.filter((p) => {
    if (!p.isEmployee || p.mergedIntoId || !isWorkingAtFirm(p)) return false;
    if (params.excludedPersonIds?.has(p.id)) return false;
    if (params.barrierDeniedPersonIds?.has(p.id)) return false;
    return true;
  });

  const permsOf = (p: Person) =>
    resolvePersonPermissionSet(p, {
      allPeople: params.allPeople,
      teams: params.teams,
      mfaVerified: true,
      config: { ...(params.tenantConfig ?? {}), rbac: params.rbacConfig },
    }).permissions;

  if (params.trigger === 'barrier_leaver_reassignment') {
    return active.filter((p) => permsOf(p).has('barrier:manage')).map((p) => p.id);
  }

  const primary = active
    .filter((p) => {
      const perms = permsOf(p);
      return params.trigger === 'staff_matter_leaver_reassignment'
        ? perms.has('matter:restricted:access') || perms.has('barrier:manage')
        : perms.has('barrier:manage') || perms.has('risk:view');
    })
    .map((p) => p.id);

  if (primary.length > 0) return primary;

  // R1142 fallback: non-excluded administrators who are not leaver, recipient, or party/client on held-back matters.
  return active.filter((p) => permsOf(p).has('admin:access')).map((p) => p.id);
}

/**
 * Handles a reviewer leaving (`R1142`): removes the leaver, preserves remaining
 * assigned reviewers, and re-selects eligible reviewers only if none remain.
 * Never moves the review task to the leaver's handover replacement.
 */
export function computeReviewTaskAssigneesOnReviewerDeparture(params: {
  readonly leavingPersonId: string;
  readonly currentAssignedPersonId: string | null;
  readonly currentAssignedPersonIds: readonly string[];
  readonly trigger: AssigneeOnlyReviewTaskTrigger;
  readonly excludedPersonIds?: ReadonlySet<string>;
  readonly barrierDeniedPersonIds?: ReadonlySet<string>;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantConfig?: TenantConfiguration;
}): {
  readonly assignedPersonId: string | null;
  readonly assignedPersonIds: string[];
} {
  const combinedExisting = Array.from(
    new Set(
      [
        ...(params.currentAssignedPersonIds ?? []),
        ...(params.currentAssignedPersonId ? [params.currentAssignedPersonId] : []),
      ].filter((id) => id && id !== params.leavingPersonId),
    ),
  );
  if (combinedExisting.length > 0) {
    return {
      assignedPersonId: combinedExisting[0]!,
      assignedPersonIds: combinedExisting,
    };
  }
  const mergedExcluded = new Set(params.excludedPersonIds ?? []);
  mergedExcluded.add(params.leavingPersonId);
  const reselected = resolveEligibleReviewTaskAssignees({
    trigger: params.trigger,
    excludedPersonIds: mergedExcluded,
    barrierDeniedPersonIds: params.barrierDeniedPersonIds,
    allPeople: params.allPeople,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
    tenantConfig: params.tenantConfig,
  });
  return {
    assignedPersonId: reselected[0] ?? null,
    assignedPersonIds: reselected,
  };
}
