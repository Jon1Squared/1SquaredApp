import type {
  CorrespondenceCategory,
  CorrespondenceChannel,
  CorrespondenceDeliveryStatus,
  CorrespondenceDirection,
} from '@platform/core';

/**
 * Plain-English labels for correspondence log entries (`ADR 0048`, `S2-09a`, `R1178`).
 * Every delivery status uses clear wording and never says "Sent" while queued, blocked,
 * failed, or while outbound email is turned off.
 */
export const CORRESPONDENCE_DELIVERY_STATUS_LABELS: Readonly<
  Record<CorrespondenceDeliveryStatus, string>
> = Object.freeze({
  logged: 'Logged',
  queued: 'Waiting to be sent',
  sending: 'Sending',
  sent: 'Sent',
  dropped_allowlist: 'Not sent: blocked by the email allow-list',
  dropped_barrier: 'Not sent: information barrier',
  dropped_chase_stopped: 'Not sent: chase stopped',
  failed_permanent: 'Failed',
});

export function getCorrespondenceDeliveryStatusLabel(
  status: CorrespondenceDeliveryStatus,
): string {
  return CORRESPONDENCE_DELIVERY_STATUS_LABELS[status] ?? 'Waiting to be sent';
}

export const CORRESPONDENCE_CATEGORY_LABELS: Readonly<
  Record<CorrespondenceCategory, string>
> = Object.freeze({
  general: 'General',
  enquiry: 'Enquiry',
  quote: 'Quote',
  quote_chase: 'Quote follow-up',
  client_care: 'Client care letter',
  non_engagement: 'Non-engagement letter',
  money_on_account: 'Money on account request',
  money_on_account_chase: 'Money on account follow-up',
  chase: 'Follow-up',
  costs_update: 'Costs update',
  third_party: 'Third party',
});

export const CORRESPONDENCE_CHANNEL_LABELS: Readonly<
  Record<CorrespondenceChannel, string>
> = Object.freeze({
  email: 'Email',
  letter: 'Letter',
  phone: 'Phone',
  meeting: 'Meeting',
  portal: 'Portal',
  other: 'Other',
});

export const CORRESPONDENCE_DIRECTION_LABELS: Readonly<
  Record<CorrespondenceDirection, string>
> = Object.freeze({
  outbound: 'Outbound',
  inbound: 'Inbound',
  internal_note: 'Internal note',
});

export function isCorrespondenceDeliveryFailure(
  status: CorrespondenceDeliveryStatus,
): boolean {
  return (
    status === 'dropped_allowlist' ||
    status === 'dropped_barrier' ||
    status === 'dropped_chase_stopped' ||
    status === 'failed_permanent'
  );
}

/**
 * Browser-safe correspondence attachment DTO (`R1189`).
 * Exposes only fields rendered by `CorrespondenceLogPanel` plus the attachment ID.
 */
export interface CorrespondencePanelAttachment {
  readonly id: string;
  readonly fileName: string;
  readonly isAnonymised: boolean;
}

/**
 * Browser-safe link to a refiled copy, populated ONLY when the viewer is permitted
 * to view the target entry (`R1202`).
 */
export interface CorrespondenceRefiledToLink {
  readonly entryId: string;
  readonly href: string;
}

/**
 * Browser-safe correspondence entry DTO (`R1189`).
 * Strips storage keys, hashes, outbox metadata, tenant IDs, actor IDs, request keys,
 * and linked party IDs.
 */
export interface CorrespondencePanelEntry {
  readonly id: string;
  readonly entrySource: 'auto_outbox' | 'manual';
  readonly channel: CorrespondenceChannel;
  readonly direction: CorrespondenceDirection;
  readonly category: CorrespondenceCategory;
  readonly subject: string;
  readonly summary: string;
  readonly bodyText: string;
  readonly senderDisplay: string;
  readonly recipients: readonly string[];
  readonly occurredAt: string;
  readonly deliveryStatus: CorrespondenceDeliveryStatus;
  readonly loggedByDisplay: string;
  readonly isMisfiled: boolean;
  readonly misfiledReason: string | null;
  readonly refiledTo: CorrespondenceRefiledToLink | null;
  readonly isRefiledCopy: boolean;
  readonly isFromSearch?: boolean;
  readonly isAnonymised?: boolean;
  readonly attachments: readonly CorrespondencePanelAttachment[];
}

/**
 * Unwraps a Next.js `searchParams` entry that may be a string array when the same
 * query parameter appears more than once (e.g. `?entry=COR-1&entry=COR-2`), always
 * returning the first value without throwing (`R1208`).
 */
export function firstSearchParamValue(
  value: string | readonly string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' ? value : undefined;
}
