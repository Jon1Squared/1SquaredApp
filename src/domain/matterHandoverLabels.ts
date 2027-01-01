import type { MatterHandoverRoleKey, MatterHandoverStatus } from '@platform/core-api';

/**
 * Shared plain-English display labels for interactive matter handovers (`R1127`).
 * Used by both `MatterHandoverDrawer` and `MatterProfileClient` so internal keys
 * (such as `leadFeeEarner`) never appear in the UI.
 */
export const MATTER_HANDOVER_ROLE_LABELS: Record<MatterHandoverRoleKey, string> = {
  leadFeeEarner: 'Fee earner',
  responsiblePartner: 'Responsible partner',
  supervisingPartner: 'Supervising partner',
};

export const MATTER_HANDOVER_STATUS_LABELS: Record<MatterHandoverStatus, string> = {
  proposed: 'Proposed',
  accepted: 'Accepted',
  declined: 'Declined',
  withdrawn: 'Withdrawn',
  cancelled: 'Cancelled',
  completed: 'Completed',
};
