/**
 * Canonical legacy conflict-check status strings shared by TypeScript domain helpers
 * (`conflictStatusPillFromLegacy`) and PostgreSQL queries (`isMatterConflictCheckAwaitingDecision`
 * parity in `TenantMatterRepository`) so the two can never drift apart (`S2-04b-2`, Correction 5).
 */

export const CLEAR_LEGACY_CONFLICT_STATUSES = [
  'Clear',
  'Cleared',
] as const;

export const NOT_STARTED_LEGACY_CONFLICT_STATUSES = [
  'Not started',
] as const;

export const IN_PROGRESS_LEGACY_CONFLICT_STATUSES = [
  'Draft',
  'In progress',
  'Not checked',
] as const;

export const DECLINED_LEGACY_CONFLICT_STATUSES = [
  'Declined — Conflict of interest',
  'Declined - Conflict of interest',
  'Conflict – declined',
  'Conflict - declined',
] as const;

export const APPROVED_LEGACY_CONFLICT_STATUSES = [
  'Approved with conditions',
  'Approved by Risk & Compliance',
] as const;

/**
 * Exact set of non-empty trimmed `conflict_check_status` strings that do NOT map to `'Referred'`.
 * Any other non-empty trimmed string maps to `'Referred'` in `conflictStatusPillFromLegacy`.
 */
export const NON_REFERRED_LEGACY_CONFLICT_STATUSES: readonly string[] = Object.freeze([
  ...CLEAR_LEGACY_CONFLICT_STATUSES,
  ...NOT_STARTED_LEGACY_CONFLICT_STATUSES,
  ...IN_PROGRESS_LEGACY_CONFLICT_STATUSES,
  ...DECLINED_LEGACY_CONFLICT_STATUSES,
  ...APPROVED_LEGACY_CONFLICT_STATUSES,
]);

export const CLEAR_LEGACY_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(
  CLEAR_LEGACY_CONFLICT_STATUSES,
);

export const IN_PROGRESS_LEGACY_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(
  IN_PROGRESS_LEGACY_CONFLICT_STATUSES,
);

export const DECLINED_LEGACY_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(
  DECLINED_LEGACY_CONFLICT_STATUSES,
);

export const APPROVED_LEGACY_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(
  APPROVED_LEGACY_CONFLICT_STATUSES,
);

export const NON_REFERRED_LEGACY_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(
  NON_REFERRED_LEGACY_CONFLICT_STATUSES,
);
