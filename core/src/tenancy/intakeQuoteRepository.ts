/**
 * Tenant-Scoped Intake & Quote Repository (`core/src/tenancy/intakeQuoteRepository.ts`).
 *
 * Enforces ADR 0028 & Platform Architecture Standard §§4, 7, 8 (`R401`, `R402`, `R403`, `S0-17a`):
 * 1. Every read (`withTenantReadTransaction`) and write (`withTenantTransaction`) executes
 *    inside an explicit transaction after `SET LOCAL ROLE "<role_tenant_slug_env>"`.
 * 2. Every query predicates on `tenant_id = $1` bound from verified `TenantContext.tenantId`,
 *    and every returned row is verified via `this.assertRowTenant(row, ctx)`.
 * 3. Data-layer visibility filtering hides:
 *    - Personal `Draft` enquiries belonging to another user (`created_by_id <> viewerId AND taken_by_id <> viewerId`).
 *    - Enquiries and quotes converted into (`converted_matter_id`) or referenced by (`matters.source_enquiry_id`,
 *      `matters.source_quote_id`) a restricted staff or ethical-wall matter unless `viewerId` is in
 *      `matters.restricted_access_user_ids_json` or `includeRestricted: true` is explicitly passed.
 *    - Quotes linked (`source_enquiry_id`) to an enquiry that is hidden from `viewerId`.
 * 4. Sequence allocation (`ENQ-`, `QTE-`, `QTE-YYYY-NNNN`) uses `tenant_enquiry_id_seq`,
 *    `tenant_quote_id_seq`, `tenant_record_sequences`, and `quote_reference_sequences` without `setval` (`R460`).
 */

import { randomBytes } from 'node:crypto';
import type {
  FeeCapLevel,
  FirmAuditEntryInput as AppendTenantAuditEntryInput,
  GradeRateResolution,
  ResolvedRateSource,
  ResolvedRateTier,
  TenantContext,
  WorkTypePriceTransparencyConfig,
} from '../api/index';
import {
  minorUnitsToPgBigInt,
  minorUnitsToPounds,
  pgBigIntToMinorUnits,
  poundsToMinorUnits,
  type MinorUnits,
} from '../domain/money/index';
import {
  assertValidPostgresTenantContext,
  type TenantPostgresPoolManager,
} from './postgresPoolManager';

// ============================================================================
// Shared Home SQL field-precedence helpers (S2-04b-1, Corrections 3, 4 & 5)
// ============================================================================

export const HOME_ENQUIRY_STATUS_SQL =
  "COALESCE(NULLIF(e.status, ''), CASE WHEN jsonb_typeof(e.profile_json->'status') = 'string' THEN NULLIF(e.profile_json->>'status', '') ELSE NULL END, 'New')";

/**
 * Matches `isEnquiryOpen`: status not in the 4 closed values — intentionally includes `'Draft'`.
 */
export const HOME_ENQUIRY_OPEN_SQL =
  `(${HOME_ENQUIRY_STATUS_SQL} NOT IN ('Converted', 'Declined', 'Referred out', 'No response'))`;

export const HOME_ENQUIRY_RECEIVED_AT_SQL =
  "COALESCE(NULLIF(CASE WHEN jsonb_typeof(e.profile_json->'receivedAt') = 'string' THEN e.profile_json->>'receivedAt' ELSE NULL END, ''), to_char(e.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

/**
 * Matches `toNullableIsoString(row.first_contact_due_at, profile.firstContactDueAt)`:
 * any non-null string in `profile_json` (including `""`) wins over the column.
 */
export const HOME_ENQUIRY_FIRST_CONTACT_DUE_AT_SQL =
  "CASE WHEN jsonb_typeof(e.profile_json->'firstContactDueAt') = 'string' THEN e.profile_json->>'firstContactDueAt' WHEN e.first_contact_due_at IS NOT NULL THEN to_char(e.first_contact_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') ELSE NULL END";

export const HOME_ENQUIRY_KEY_DATE_SQL =
  "CASE WHEN jsonb_typeof(e.profile_json->'keyDate') = 'string' THEN NULLIF(e.profile_json->>'keyDate', '') ELSE NULL END";

export const HOME_ENQUIRY_KEY_DATE_LABEL_SQL =
  "COALESCE(NULLIF(CASE WHEN jsonb_typeof(e.profile_json->'keyDateLabel') = 'string' THEN e.profile_json->>'keyDateLabel' ELSE NULL END, ''), 'Key date')";

export const HOME_ENQUIRY_NEXT_ACTION_DATE_SQL =
  "CASE WHEN jsonb_typeof(e.profile_json->'nextActionDate') = 'string' THEN NULLIF(e.profile_json->>'nextActionDate', '') ELSE NULL END";

export const HOME_ENQUIRY_CHANNEL_ID_SQL =
  "COALESCE(e.channel_id, CASE WHEN jsonb_typeof(e.profile_json->'channelId') = 'string' THEN e.profile_json->>'channelId' ELSE NULL END, '')";

export const HOME_ENQUIRY_PRACTICE_AREA_ID_SQL =
  "COALESCE(e.practice_area_id, CASE WHEN jsonb_typeof(e.profile_json->'practiceAreaId') = 'string' THEN e.profile_json->>'practiceAreaId' ELSE NULL END, '')";

export const HOME_ENQUIRY_URGENCY_ID_SQL =
  "COALESCE(e.urgency_id, CASE WHEN jsonb_typeof(e.profile_json->'urgencyId') = 'string' THEN e.profile_json->>'urgencyId' ELSE NULL END, '')";

export const HOME_ENQUIRY_CONTACT_LOG_SQL =
  "CASE WHEN jsonb_typeof(e.contact_log_json) = 'array' THEN e.contact_log_json WHEN jsonb_typeof(e.profile_json->'contactLog') = 'array' THEN e.profile_json->'contactLog' ELSE '[]'::jsonb END";

export const HOME_ENQUIRY_SORT_DUE_SQL =
  `COALESCE(${HOME_ENQUIRY_FIRST_CONTACT_DUE_AT_SQL}, ${HOME_ENQUIRY_RECEIVED_AT_SQL})`;

export const HOME_ENQUIRY_DISPLAY_NAME_SQL = `CASE
  WHEN e.anonymised_at IS NOT NULL OR (jsonb_typeof(e.profile_json->'anonymisedAt') = 'string' AND NULLIF(e.profile_json->>'anonymisedAt', '') IS NOT NULL)
    THEN 'Anonymised enquirer'
  ELSE COALESCE(
    NULLIF(
      btrim(
        concat_ws(
          ' ',
          NULLIF(btrim(COALESCE(e.first_name, CASE WHEN jsonb_typeof(e.profile_json->'firstName') = 'string' THEN e.profile_json->>'firstName' ELSE '' END, '')), ''),
          NULLIF(btrim(COALESCE(e.last_name, CASE WHEN jsonb_typeof(e.profile_json->'lastName') = 'string' THEN e.profile_json->>'lastName' ELSE '' END, '')), '')
        )
      ),
      ''
    ),
    'Unknown caller'
  )
END`;

/**
 * Matches `formatLondonDateIso` using a bound `$timeZone` parameter (never hardcoded in core SQL).
 */
export function buildEnquiryLocalDateIsoSql(expr: string, tzParamIndex: number): string {
  return `CASE
    WHEN (${expr}) IS NULL OR btrim(${expr}) = '' THEN ''
    WHEN btrim(${expr}) ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN btrim(${expr})
    WHEN pg_input_is_valid(btrim(${expr}), 'timestamptz') THEN to_char((btrim(${expr})::timestamptz) AT TIME ZONE $${tzParamIndex}::text, 'YYYY-MM-DD')
    ELSE ''
  END`;
}

/**
 * Matches `isDueTimestampOverdue(dueIso, nowIso, todayIso)` with bound params.
 */
export function buildEnquiryDueOverdueSql(
  expr: string,
  nowIsoParamIndex: number,
  todayIsoParamIndex: number,
): string {
  return `(CASE
    WHEN (${expr}) IS NULL OR btrim(${expr}) = '' THEN FALSE
    WHEN btrim(${expr}) ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN btrim(${expr}) COLLATE "C" < $${todayIsoParamIndex}::text COLLATE "C"
    WHEN pg_input_is_valid(btrim(${expr}), 'timestamptz') THEN (btrim(${expr})::timestamptz < $${nowIsoParamIndex}::text::timestamptz)
    ELSE btrim(${expr}) COLLATE "C" < $${nowIsoParamIndex}::text COLLATE "C"
  END)`;
}

/**
 * Fast-path local date for `receivedAt`: uses the native `TIMESTAMPTZ` column directly
 * unless `profile_json.receivedAt` contains a non-empty string override (S2-04b-1).
 */
export function buildEnquiryLocalReceivedDateSql(tzParamIndex: number): string {
  return `CASE
    WHEN jsonb_typeof(e.profile_json->'receivedAt') = 'string' AND e.profile_json->>'receivedAt' <> ''
      THEN ${buildEnquiryLocalDateIsoSql("e.profile_json->>'receivedAt'", tzParamIndex)}
    WHEN e.received_at IS NOT NULL
      THEN to_char(e.received_at AT TIME ZONE $${tzParamIndex}::text, 'YYYY-MM-DD')
    ELSE '1970-01-01'
  END`;
}

/**
 * Fast-path local date for `firstContactDueAt`: uses native `TIMESTAMPTZ` directly
 * unless `profile_json.firstContactDueAt` holds a string override (including `""`).
 */
export function buildEnquiryLocalFirstContactDueDateSql(tzParamIndex: number): string {
  return `CASE
    WHEN jsonb_typeof(e.profile_json->'firstContactDueAt') = 'string'
      THEN ${buildEnquiryLocalDateIsoSql("e.profile_json->>'firstContactDueAt'", tzParamIndex)}
    WHEN e.first_contact_due_at IS NOT NULL
      THEN to_char(e.first_contact_due_at AT TIME ZONE $${tzParamIndex}::text, 'YYYY-MM-DD')
    ELSE ''
  END`;
}

/**
 * Fast-path overdue check for `firstContactDueAt`: compares native `TIMESTAMPTZ` directly
 * unless `profile_json.firstContactDueAt` holds a string override (including `""`).
 */
export function buildEnquiryFirstContactDueOverdueSql(
  nowIsoParamIndex: number,
  todayIsoParamIndex: number,
): string {
  return `CASE
    WHEN jsonb_typeof(e.profile_json->'firstContactDueAt') = 'string'
      THEN ${buildEnquiryDueOverdueSql("e.profile_json->>'firstContactDueAt'", nowIsoParamIndex, todayIsoParamIndex)}
    WHEN e.first_contact_due_at IS NOT NULL
      THEN (e.first_contact_due_at < $${nowIsoParamIndex}::text::timestamptz)
    ELSE FALSE
  END`;
}

/**
 * Fast-path local date for `profile_json.nextActionDate` (short-circuits when key is absent).
 */
export function buildEnquiryLocalNextActionDateSql(tzParamIndex: number): string {
  return `CASE
    WHEN (e.profile_json ? 'nextActionDate')
         AND jsonb_typeof(e.profile_json->'nextActionDate') = 'string'
         AND btrim(e.profile_json->>'nextActionDate') <> ''
      THEN ${buildEnquiryLocalDateIsoSql("e.profile_json->>'nextActionDate'", tzParamIndex)}
    ELSE ''
  END`;
}

export const HOME_ENQUIRY_HAS_FIRST_CONTACT_DUE_SQL =
  "CASE WHEN jsonb_typeof(e.profile_json->'firstContactDueAt') = 'string' THEN (e.profile_json->>'firstContactDueAt' <> '') ELSE (e.first_contact_due_at IS NOT NULL) END";

export interface HomeEnquiriesBundleResult<T = TenantEnquiryRecord> {
  readonly metrics: HomeEnquiryMetricsResult;
  readonly referralSources: HomeReferralSourceChannelRow[];
  readonly toDoScope: 'personal' | 'all';
  readonly toDoItems: T[];
  readonly myOpenItems: T[];
  readonly teamUnassignedItems: T[];
  readonly callbackSlaItems: T[];
  readonly unassignedItems: T[];
  readonly awaitingFeItems: T[];
  readonly taskLinkedItems: T[];
}

export interface HomeEnquiryMetricsResult {
  readonly totalCount: number;
  readonly totalConvertedCount: number;
  readonly openCount: number;
  readonly unassignedOpenCount: number;
  readonly awaitingFeCount: number;
  readonly noResponseCount: number;
  readonly myOpenCount: number;
  readonly teamUnassignedOpenCount: number;
  readonly monthReceivedCount: number;
  readonly monthConvertedCount: number;
  readonly monthOpenCount: number;
  readonly monthInContactCount: number;
  readonly monthUnassignedCount: number;
  readonly monthDeclinedCount: number;
  readonly monthReferredCount: number;
  readonly monthNoResponseCount: number;
  readonly callbacksDueTodayCount: number;
  readonly overdueCallbacksCount: number;
  readonly overdueSlaCount: number;
  readonly slaEvaluatedCount: number;
  readonly slaMetCount: number;
  readonly partnerMonthReceivedCount: number;
  readonly partnerMonthConvertedCount: number;
  readonly partnerMonthOpenCount: number;
  readonly partnerMonthInContactCount: number;
  readonly partnerMonthUnassignedCount: number;
  readonly personalKeyDateTotalCount: number;
  readonly personalKeyDateOverdueCount: number;
  readonly personalKeyDateTodayCount: number;
  readonly personalKeyDateTomorrowCount: number;
  readonly allKeyDateOverdueCount: number;
  readonly allKeyDateTodayCount: number;
  readonly allKeyDateTomorrowCount: number;
}

export interface HomeReferralSourceChannelRow {
  readonly channelId: string;
  readonly count: number;
  readonly convertedCount: number;
  readonly firstSeenRank: number;
}
import {
  TenantScopedRepository,
  type TenantSqlClient,
} from './tenantScopedRepository';
import { TenantAuditRepository } from './auditRepository';
import {
  buildCteEnquiryHiddenSql,
  buildCteEnquiryVisibleSql,
  buildCteQuoteHiddenSql,
  buildCteQuoteVisibleSql,
  buildEnquiryDraftOnlySqlPredicate,
  buildEnquiryVisibleSqlPredicate,
  buildMatterExplicitAllowJsonSql,
  buildMatterHiddenFromViewerSql,
  buildQuoteDraftOnlySqlPredicate,
  buildQuoteVisibleSqlPredicate,
  buildTargetBarrierHiddenSql,
  buildVisibilityCteDefinitions,
  buildVisibilityCtePrefix,
} from './visibilitySql';
export interface EnquiryBarrierTargetRef {
  readonly id: string;
  readonly status: string;
  readonly createdById?: string;
  readonly takenById?: string;
  readonly convertedMatterId?: string;
  readonly linkedPersonId?: string;
  readonly referrerPersonId?: string;
  readonly linkedOrganisationId?: string;
}

export interface QuoteBarrierTargetRef {
  readonly id: string;
  readonly convertedMatterId?: string;
  readonly linkedEnquiryId?: string;
  readonly linkedPersonId?: string;
  readonly linkedOrganisationId?: string;
}

export interface TenantEnquiryAddressRecord {
  id: string;
  typeId: string | null;
  line1: string;
  line2: string;
  town: string;
  county: string;
  postcode: string;
  countryId: string | null;
}

export type TenantContactLogMethod =
  | 'Phone'
  | 'In person'
  | 'Video call'
  | 'Call'
  | 'Email'
  | 'Voicemail'
  | 'Meeting'
  | 'Video';

export type TenantContactLogOutcome =
  | 'Spoke'
  | 'Left Message'
  | 'Left Voicemail'
  | 'No answer'
  | 'Left message'
  | 'Voicemail left'
  | 'Email sent'
  | 'Sent email'
  | 'Meeting';

export interface TenantEnquiryConflictSnapshotHitRecord {
  recordId: string;
  recordType: 'person' | 'organisation' | 'matter';
  name: string;
  recordLabel: string;
  queryTerm: string;
  href: string;
  reason: string;
  matchedFields: string[];
  severity: 'high' | 'medium' | 'low';
  strength: number;
  blocking: boolean;
}

export interface TenantEnquiryConflictSnapshotRecord {
  recordedAt: string;
  recordedById: string;
  searchedInput: {
    firstName: string;
    lastName: string;
    callingOnBehalfOf: string;
    otherPartiesNamed: string;
    email: string;
    phone: string;
    postcode: string;
    addressLine1: string;
    addressLine2: string;
    searchedSources?: string[];
  };
  matchCount: number;
  highestSeverity: 'high' | 'medium' | 'low' | 'none';
  conflictStatus: 'Not checked' | 'Clear' | 'Check' | 'Possible conflict';
  conflicts: TenantEnquiryConflictSnapshotHitRecord[];
  knownPeople: { id: string; formattedReasons: string }[];
  knownOrganisations: { id: string; formattedReasons: string }[];
}

export interface TenantConflictDecisionRecord {
  outcome: 'Cleared' | 'Potential conflict' | 'Conflict – declined';
  decidedById: string;
  decidedByName: string;
  decidedAt: string;
  sourceRecordId: string;
  matchesCount: number;
  searchedSources: string[];
  summary: string;
  warnings?: string[];
}

export interface TenantEnquiryRecord {
  id: string;
  reference: string;
  receivedAt: string;
  takenById: string;
  channelId: string;
  firstName: string;
  lastName: string;
  callingOnBehalfOf: string;
  linkedOrganisationId: string | null;
  email: string;
  phone: string;
  preferredContactMethodId: string | null;
  bestTimeToCall: string;
  address: TenantEnquiryAddressRecord | null;
  practiceAreaId: string;
  workTypeSubcategoryId: string | null;
  summary: string;
  notes: string;
  initialNotes?: string;
  otherPartiesNamed: string;
  urgencyId: string;
  keyDate: string | null;
  keyDateLabel: string;
  keyDates?: string;
  estimatedValueGbp?: number;
  fundingBasisId?: string;
  otherParties?: unknown[];
  conflictStatusId?: string;
  conflictNotes?: string;
  sourceId: string | null;
  referrerPersonId: string | null;
  marketingCampaign?: string;
  privacyNoticeGiven: boolean;
  status:
    | 'Draft'
    | 'New'
    | 'Assigned'
    | 'In contact'
    | 'Converted'
    | 'Declined'
    | 'Referred out'
    | 'No response';
  assignedTeamId: string | null;
  routedToIntakeFallback?: boolean;
  assignedToId: string | null;
  firstContactDueAt: string | null;
  firstContactMadeAt?: string | null;
  nextActionDate: string | null;
  conflictStatus?: 'Not checked' | 'Clear' | 'Check' | 'Possible conflict';
  contactLog: Array<{
    id: string;
    at: string;
    method: TenantContactLogMethod;
    outcome: TenantContactLogOutcome;
    note: string;
    byId: string;
  }>;
  closeReasonId: string | null;
  referredToOrganisationId: string | null;
  referredToName?: string;
  closeNote?: string;
  closeNotes?: string;
  closedAt?: string | null;
  closedById?: string | null;
  nonEngagementLetterTaskId?: string | null;
  convertedMatterId: string | null;
  linkedPersonId: string | null;
  retentionUntil?: string | null;
  conflictSnapshot?: TenantEnquiryConflictSnapshotRecord | null;
  conflictDecision?: TenantConflictDecisionRecord | null;
  customFields?: Record<string, unknown>;
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
  anonymisedAt?: string | null;
}

export interface TenantQuoteDisbursementRecord {
  id: string;
  description: string;
  amountExVat: number;
  vatApplicable: boolean;
  vatAmount?: number;
  vatOverridden?: boolean;
}

export interface TenantQuotePriceTransparencySnapshotRecord
  extends WorkTypePriceTransparencyConfig {
  capturedAt?: string;
  customNote?: string;
}

export interface TenantQuoteVersionSnapshotRecord {
  version: number;
  status: 'Superseded';
  feeBasis:
    | 'Fixed fee'
    | 'Estimate'
    | 'Capped fee'
    | 'Hourly rate with estimate'
    | 'Conditional fee agreement (CFA)'
    | 'Damages-based agreement (DBA)';
  feeAmountExVat: number;
  hourlyRateGbp: number | null;
  vatRatePercent?: number;
  vatAmount: number;
  vatOverridden?: boolean;
  disbursements: TenantQuoteDisbursementRecord[];
  totalIncVat: number;
  paymentOnAccountRequired?: boolean;
  paymentOnAccountPence?: MinorUnits | null;
  paymentOnAccountGbp?: number | null;
  priceTransparencySnapshot?: TenantQuotePriceTransparencySnapshotRecord | null;
  scope: string;
  assumptions: string;
  validUntil: string;
  createdAt: string;
  sentAt: string | null;
  supersededAt: string;
  capturedAt?: string;
  byId: string;
  revisionNote?: string;
  rateSource?: ResolvedRateSource | 'custom_override';
  rateTier?: ResolvedRateTier;
  rateAsAtDate?: string;
  rateCardId?: string | null;
  rateCardName?: string | null;
  rateGradeKey?: string;
  rateProvenanceByGrade?: Record<string, GradeRateResolution>;
  feeArrangementCapCategoryKey?: string;
  feeArrangementPercent?: number | null;
  feeArrangementCapBaseKey?: string;
  feeArrangementCapBaseDescription?: string;
  feeArrangementAppliedCapPercent?: number | null;
  feeArrangementCapLevel?: FeeCapLevel;
}

export interface TenantQuoteTimelineEventRecord {
  id: string;
  kind:
    | 'created'
    | 'sent'
    | 'follow_up'
    | 'revised'
    | 'accepted'
    | 'declined'
    | 'expired'
    | 'converted';
  at: string;
  byId: string | null;
  title: string;
  detail?: string;
}

export interface TenantQuoteRecord {
  id: string;
  reference: string;
  version: number;
  status: string;
  clientType: 'existing' | 'prospect';
  linkedOrganisationId: string | null;
  linkedPersonId: string | null;
  prospectName: string;
  prospectOrganisationName: string;
  prospectEmail: string;
  prospectPhone: string;
  linkedEnquiryId: string | null;
  convertedMatterId: string | null;
  practiceAreaId: string;
  workTypeSubcategoryId: string | null;
  scope: string;
  assumptions: string;
  feeBasis: string;
  feeAmountExVat: number;
  hourlyRateGbp: number | null;
  vatRatePercent?: number;
  vatAmount: number;
  vatOverridden?: boolean;
  disbursements: TenantQuoteDisbursementRecord[];
  totalIncVat: number;
  paymentOnAccountRequired?: boolean;
  paymentOnAccountPence?: MinorUnits | null;
  paymentOnAccountGbp?: number | null;
  capturedAt?: string;
  rateSource?: ResolvedRateSource | 'custom_override';
  rateTier?: ResolvedRateTier;
  rateAsAtDate?: string;
  rateCardId?: string | null;
  rateCardName?: string | null;
  rateGradeKey?: string;
  rateProvenanceByGrade?: Record<string, GradeRateResolution>;
  feeArrangementCapCategoryKey?: string;
  feeArrangementPercent?: number | null;
  feeArrangementCapBaseKey?: string;
  feeArrangementCapBaseDescription?: string;
  feeArrangementAppliedCapPercent?: number | null;
  feeArrangementCapLevel?: FeeCapLevel;
  feeEarnerId: string;
  assignedTeamId: string | null;
  validUntil: string;
  followUpAfterDays: number;
  sentAt: string | null;
  sentToEmail?: string | null;
  sentByPersonId?: string | null;
  lastSentOutboxId?: string | null;
  priceTransparencySnapshot?: TenantQuotePriceTransparencySnapshotRecord | null;
  nextFollowUpDate: string | null;
  outcomeAt: string | null;
  outcomeNote?: string;
  declineReason: string | null;
  declineNote?: string;
  conflictDecision?: TenantConflictDecisionRecord | null;
  followUps: Array<{
    id: string;
    at: string;
    method: TenantContactLogMethod;
    note: string;
    nextFollowUpDate: string | null;
    byId: string;
  }>;
  versionHistory: TenantQuoteVersionSnapshotRecord[];
  timeline: TenantQuoteTimelineEventRecord[];
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
}

interface EnquiryRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  reference: string;
  status: string;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  postcode: string | null;
  calling_on_behalf_of: string | null;
  organisation_name: string | null;
  channel_id: string | null;
  practice_area_id: string | null;
  work_type_subcategory_id: string | null;
  urgency_id: string | null;
  assigned_team_id: string | null;
  assigned_to_id: string | null;
  taken_by_id: string | null;
  created_by_id: string | null;
  updated_by_id: string | null;
  linked_person_id: string | null;
  linked_organisation_id: string | null;
  referrer_person_id: string | null;
  referred_to_organisation_id: string | null;
  converted_matter_id: string | null;
  close_reason_id: string | null;
  privacy_notice_given: boolean;
  received_at: Date | string;
  first_contact_due_at: Date | string | null;
  closed_at: Date | string | null;
  anonymised_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  summary_and_notes_json: Record<string, unknown> | null;
  contact_log_json: Array<Record<string, unknown>> | null;
  conflict_snapshot_json: Record<string, unknown> | null;
  key_dates_json: unknown;
  custom_fields_json: Record<string, string | number | boolean | string[] | null> | null;
  profile_json: Record<string, unknown> | null;
}

interface QuoteRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  quote_reference: string;
  version: number;
  status: string;
  fee_basis: string;
  client_type: string | null;
  client_person_id: string | null;
  client_organisation_id: string | null;
  prospect_name: string | null;
  source_enquiry_id: string | null;
  converted_matter_id: string | null;
  practice_area_id: string | null;
  work_type_subcategory_id: string | null;
  prepared_by_id: string | null;
  assigned_team_id: string | null;
  fee_total_ex_vat_gbp: string | number;
  total_inc_vat_gbp: string | number;
  payment_on_account_gbp: string | number | null;
  payment_on_account_pence: string | number | null;
  payment_on_account_required: boolean | null;
  valid_until: string | null;
  sent_at: Date | string | null;
  sent_to_email: string | null;
  sent_by_person_id: string | null;
  last_sent_outbox_id: string | null;
  price_transparency_snapshot_json: Record<string, unknown> | null;
  outcome_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  pricing_breakdown_json: Record<string, unknown> | null;
  follow_ups_json: Array<Record<string, unknown>> | null;
  version_history_json: Array<Record<string, unknown>> | null;
  conflict_decision_json: Record<string, unknown> | null;
  custom_fields_json: Record<string, unknown> | null;
  profile_json: Record<string, unknown> | null;
}

function toIsoString(value: Date | string | null | undefined): string {
  if (!value) {
    return new Date(0).toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toNullableIsoString(
  value: Date | string | null | undefined,
  fallback?: string | null,
): string | null {
  if (fallback !== undefined && fallback !== null) {
    return fallback;
  }
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function createIntakeQuoteError(code: string, message: string): Error & { code: string } {
  const err = new Error(`${code}: ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

function rebaseSqlParams(sql: string, offset: number): string {
  if (offset === 0) return sql;
  return sql.replace(/\$(\d+)\b/g, (_m, n) => `$${Number(n) + offset}`);
}

function mapRowToEnquiry(row: EnquiryRow): TenantEnquiryRecord {
  const profile =
    row.profile_json && typeof row.profile_json === 'object'
      ? (structuredClone(row.profile_json) as Partial<TenantEnquiryRecord>)
      : {};
  const summaryNotes =
    row.summary_and_notes_json && typeof row.summary_and_notes_json === 'object'
      ? row.summary_and_notes_json
      : {};
  const contactLog = Array.isArray(row.contact_log_json)
    ? (structuredClone(row.contact_log_json) as Array<Record<string, unknown>>)
    : Array.isArray(profile.contactLog)
      ? structuredClone(profile.contactLog)
      : [];
  const customFields =
    row.custom_fields_json && typeof row.custom_fields_json === 'object'
      ? structuredClone(row.custom_fields_json)
      : (profile.customFields ?? {});

  const conflictSnapshot =
    row.conflict_snapshot_json && typeof row.conflict_snapshot_json === 'object'
      ? (structuredClone(
          row.conflict_snapshot_json,
        ) as unknown as TenantEnquiryRecord['conflictSnapshot'])
      : profile.conflictSnapshot;

  return {
    ...profile,
    id: row.id,
    reference: row.reference || profile.reference || row.id,
    receivedAt:
      typeof profile.receivedAt === 'string' && profile.receivedAt
        ? profile.receivedAt
        : toIsoString(row.received_at),
    takenById: row.taken_by_id ?? profile.takenById ?? '',
    channelId: row.channel_id ?? profile.channelId ?? '',
    firstName: row.first_name ?? profile.firstName ?? '',
    lastName: row.last_name ?? profile.lastName ?? '',
    callingOnBehalfOf: row.calling_on_behalf_of ?? profile.callingOnBehalfOf ?? '',
    linkedOrganisationId:
      row.linked_organisation_id !== undefined
        ? row.linked_organisation_id
        : (profile.linkedOrganisationId ?? null),
    email: row.email ?? profile.email ?? '',
    phone: row.phone ?? profile.phone ?? '',
    preferredContactMethodId: profile.preferredContactMethodId ?? null,
    bestTimeToCall: profile.bestTimeToCall ?? '',
    address: profile.address !== undefined ? profile.address : null,
    practiceAreaId: row.practice_area_id ?? profile.practiceAreaId ?? '',
    workTypeSubcategoryId:
      row.work_type_subcategory_id !== undefined
        ? row.work_type_subcategory_id
        : (profile.workTypeSubcategoryId ?? null),
    summary:
      typeof summaryNotes.summary === 'string'
        ? summaryNotes.summary
        : (profile.summary ?? ''),
    notes:
      typeof summaryNotes.notes === 'string'
        ? summaryNotes.notes
        : (profile.notes ?? ''),
    otherPartiesNamed:
      typeof summaryNotes.otherPartiesNamed === 'string'
        ? summaryNotes.otherPartiesNamed
        : (profile.otherPartiesNamed ?? ''),
    urgencyId: row.urgency_id ?? profile.urgencyId ?? '',
    keyDate: profile.keyDate ?? null,
    keyDateLabel: profile.keyDateLabel ?? '',
    sourceId: profile.sourceId ?? null,
    referrerPersonId:
      row.referrer_person_id !== undefined
        ? row.referrer_person_id
        : (profile.referrerPersonId ?? null),
    privacyNoticeGiven: Boolean(row.privacy_notice_given),
    status: (row.status || profile.status || 'New') as TenantEnquiryRecord['status'],
    assignedTeamId:
      row.assigned_team_id !== undefined
        ? row.assigned_team_id
        : (profile.assignedTeamId ?? null),
    assignedToId:
      row.assigned_to_id !== undefined
        ? row.assigned_to_id
        : (profile.assignedToId ?? null),
    firstContactDueAt: toNullableIsoString(
      row.first_contact_due_at,
      profile.firstContactDueAt,
    ),
    firstContactMadeAt: profile.firstContactMadeAt ?? null,
    nextActionDate: profile.nextActionDate ?? null,
    contactLog: contactLog as TenantEnquiryRecord['contactLog'],
    closeReasonId:
      row.close_reason_id !== undefined
        ? row.close_reason_id
        : (profile.closeReasonId ?? null),
    referredToOrganisationId:
      row.referred_to_organisation_id !== undefined
        ? row.referred_to_organisation_id
        : (profile.referredToOrganisationId ?? null),
    closeNote:
      typeof summaryNotes.closeNote === 'string'
        ? summaryNotes.closeNote
        : (profile.closeNote ?? ''),
    closedAt: toNullableIsoString(row.closed_at, profile.closedAt),
    closedById: profile.closedById ?? null,
    nonEngagementLetterTaskId: profile.nonEngagementLetterTaskId ?? null,
    convertedMatterId:
      row.converted_matter_id !== undefined
        ? row.converted_matter_id
        : (profile.convertedMatterId ?? null),
    linkedPersonId:
      row.linked_person_id !== undefined
        ? row.linked_person_id
        : (profile.linkedPersonId ?? null),
    ...(conflictSnapshot !== undefined ? { conflictSnapshot } : {}),
    ...(profile.conflictDecision !== undefined
      ? { conflictDecision: structuredClone(profile.conflictDecision) }
      : {}),
    customFields,
    createdById: row.created_by_id ?? profile.createdById ?? '',
    createdAt:
      typeof profile.createdAt === 'string' && profile.createdAt
        ? profile.createdAt
        : toIsoString(row.created_at),
    updatedById: row.updated_by_id ?? profile.updatedById ?? '',
    updatedAt:
      typeof profile.updatedAt === 'string' && profile.updatedAt
        ? profile.updatedAt
        : toIsoString(row.updated_at),
    anonymisedAt:
      row.anonymised_at !== null && row.anonymised_at !== undefined
        ? toIsoString(row.anonymised_at)
        : (profile.anonymisedAt ?? null),
  };
}

function mapRowToQuote(row: QuoteRow): TenantQuoteRecord {
  const profile =
    row.profile_json && typeof row.profile_json === 'object'
      ? (structuredClone(row.profile_json) as Partial<TenantQuoteRecord>)
      : {};
  const pricing =
    row.pricing_breakdown_json && typeof row.pricing_breakdown_json === 'object'
      ? row.pricing_breakdown_json
      : {};
  const followUps = Array.isArray(row.follow_ups_json)
    ? (structuredClone(row.follow_ups_json) as Array<Record<string, unknown>>)
    : Array.isArray(profile.followUps)
      ? structuredClone(profile.followUps)
      : [];
  const versionHistory = Array.isArray(row.version_history_json)
    ? (structuredClone(row.version_history_json) as Array<Record<string, unknown>>)
    : Array.isArray(profile.versionHistory)
      ? structuredClone(profile.versionHistory)
      : [];
  const conflictDecision =
    row.conflict_decision_json && typeof row.conflict_decision_json === 'object'
      ? structuredClone(row.conflict_decision_json)
      : profile.conflictDecision;

  let poaPence: MinorUnits | null = null;
  if (
    row.payment_on_account_pence !== null &&
    row.payment_on_account_pence !== undefined
  ) {
    poaPence = pgBigIntToMinorUnits(
      row.payment_on_account_pence,
      'quotes.payment_on_account_pence',
    );
  } else if (
    row.payment_on_account_gbp !== null &&
    row.payment_on_account_gbp !== undefined &&
    Number.isFinite(Number(row.payment_on_account_gbp))
  ) {
    poaPence = poundsToMinorUnits(Number(row.payment_on_account_gbp));
  } else if (
    typeof profile.paymentOnAccountPence === 'number' &&
    Number.isSafeInteger(profile.paymentOnAccountPence)
  ) {
    poaPence = profile.paymentOnAccountPence;
  } else if (
    typeof profile.paymentOnAccountGbp === 'number' &&
    Number.isFinite(profile.paymentOnAccountGbp)
  ) {
    poaPence = poundsToMinorUnits(profile.paymentOnAccountGbp);
  }

  const poaRequired =
    row.payment_on_account_required !== null &&
    row.payment_on_account_required !== undefined
      ? Boolean(row.payment_on_account_required)
      : Boolean(
          profile.paymentOnAccountRequired ??
            (poaPence !== null && poaPence > 0),
        );
  const poaGbp = poaPence !== null ? minorUnitsToPounds(poaPence) : null;
  const priceTransparencySnapshot =
    row.price_transparency_snapshot_json &&
    typeof row.price_transparency_snapshot_json === 'object'
      ? (structuredClone(
          row.price_transparency_snapshot_json,
        ) as unknown as TenantQuotePriceTransparencySnapshotRecord)
      : profile.priceTransparencySnapshot &&
          typeof profile.priceTransparencySnapshot === 'object'
        ? structuredClone(profile.priceTransparencySnapshot)
        : null;

  return {
    ...profile,
    id: row.id,
    reference: row.quote_reference || profile.reference || row.id,
    version: Number(row.version ?? profile.version ?? 1),
    status: row.status || profile.status || 'Draft',
    clientType:
      row.client_type === 'existing' || row.client_type === 'prospect'
        ? row.client_type
        : (profile.clientType ?? 'prospect'),
    linkedOrganisationId:
      row.client_organisation_id !== undefined
        ? row.client_organisation_id
        : (profile.linkedOrganisationId ?? null),
    linkedPersonId:
      row.client_person_id !== undefined
        ? row.client_person_id
        : (profile.linkedPersonId ?? null),
    prospectName: row.prospect_name ?? profile.prospectName ?? '',
    prospectOrganisationName: profile.prospectOrganisationName ?? '',
    prospectEmail: profile.prospectEmail ?? '',
    prospectPhone: profile.prospectPhone ?? '',
    linkedEnquiryId:
      row.source_enquiry_id !== undefined
        ? row.source_enquiry_id
        : (profile.linkedEnquiryId ?? null),
    convertedMatterId:
      row.converted_matter_id !== undefined
        ? row.converted_matter_id
        : (profile.convertedMatterId ?? null),
    practiceAreaId: row.practice_area_id ?? profile.practiceAreaId ?? '',
    workTypeSubcategoryId:
      row.work_type_subcategory_id !== undefined
        ? row.work_type_subcategory_id
        : (profile.workTypeSubcategoryId ?? null),
    scope:
      typeof pricing.scope === 'string' ? pricing.scope : (profile.scope ?? ''),
    assumptions:
      typeof pricing.assumptions === 'string'
        ? pricing.assumptions
        : (profile.assumptions ?? ''),
    feeBasis: row.fee_basis || profile.feeBasis || 'Fixed fee',
    feeAmountExVat: Number(
      row.fee_total_ex_vat_gbp ?? profile.feeAmountExVat ?? 0,
    ),
    hourlyRateGbp:
      pricing.hourlyRateGbp !== undefined
        ? (pricing.hourlyRateGbp as number | null)
        : (profile.hourlyRateGbp ?? null),
    vatRatePercent:
      typeof pricing.vatRatePercent === 'number' && Number.isFinite(pricing.vatRatePercent)
        ? pricing.vatRatePercent
        : typeof profile.vatRatePercent === 'number' && Number.isFinite(profile.vatRatePercent)
          ? profile.vatRatePercent
          : 20,
    vatAmount: Number(pricing.vatAmount ?? profile.vatAmount ?? 0),
    vatOverridden: Boolean(pricing.vatOverridden ?? profile.vatOverridden ?? false),
    disbursements: Array.isArray(pricing.disbursements)
      ? (structuredClone(
          pricing.disbursements,
        ) as TenantQuoteDisbursementRecord[])
      : Array.isArray(profile.disbursements)
        ? structuredClone(profile.disbursements)
        : [],
    totalIncVat: Number(row.total_inc_vat_gbp ?? profile.totalIncVat ?? 0),
    ...((pricing.capturedAt ?? profile.capturedAt)
      ? { capturedAt: String(pricing.capturedAt ?? profile.capturedAt) }
      : {}),
    ...((pricing.rateSource ?? profile.rateSource)
      ? {
          rateSource: (pricing.rateSource ?? profile.rateSource) as TenantQuoteRecord['rateSource'],
        }
      : {}),
    ...(typeof (pricing.rateTier ?? profile.rateTier) === 'number'
      ? { rateTier: (pricing.rateTier ?? profile.rateTier) as ResolvedRateTier }
      : {}),
    ...((pricing.rateAsAtDate ?? profile.rateAsAtDate)
      ? { rateAsAtDate: String(pricing.rateAsAtDate ?? profile.rateAsAtDate) }
      : {}),
    ...((pricing.rateCardId ?? profile.rateCardId) !== undefined
      ? {
          rateCardId: (pricing.rateCardId ?? profile.rateCardId ?? null) as string | null,
        }
      : {}),
    ...((pricing.rateCardName ?? profile.rateCardName) !== undefined
      ? {
          rateCardName: (pricing.rateCardName ?? profile.rateCardName ?? null) as string | null,
        }
      : {}),
    ...((pricing.rateGradeKey ?? profile.rateGradeKey)
      ? { rateGradeKey: String(pricing.rateGradeKey ?? profile.rateGradeKey) }
      : {}),
    ...((pricing.rateProvenanceByGrade ?? profile.rateProvenanceByGrade)
      ? {
          rateProvenanceByGrade: structuredClone(
            pricing.rateProvenanceByGrade ?? profile.rateProvenanceByGrade,
          ) as Record<string, GradeRateResolution>,
        }
      : {}),
    ...((pricing.feeArrangementCapCategoryKey ?? profile.feeArrangementCapCategoryKey)
      ? {
          feeArrangementCapCategoryKey: String(
            pricing.feeArrangementCapCategoryKey ?? profile.feeArrangementCapCategoryKey,
          ),
        }
      : {}),
    ...((pricing.feeArrangementPercent ?? profile.feeArrangementPercent) !== undefined
      ? {
          feeArrangementPercent: (pricing.feeArrangementPercent ??
            profile.feeArrangementPercent ??
            null) as number | null,
        }
      : {}),
    ...((pricing.feeArrangementCapBaseKey ?? profile.feeArrangementCapBaseKey)
      ? {
          feeArrangementCapBaseKey: String(
            pricing.feeArrangementCapBaseKey ?? profile.feeArrangementCapBaseKey,
          ),
        }
      : {}),
    ...((pricing.feeArrangementCapBaseDescription ?? profile.feeArrangementCapBaseDescription)
      ? {
          feeArrangementCapBaseDescription: String(
            pricing.feeArrangementCapBaseDescription ?? profile.feeArrangementCapBaseDescription,
          ),
        }
      : {}),
    ...((pricing.feeArrangementAppliedCapPercent ?? profile.feeArrangementAppliedCapPercent) !==
    undefined
      ? {
          feeArrangementAppliedCapPercent: (pricing.feeArrangementAppliedCapPercent ??
            profile.feeArrangementAppliedCapPercent ??
            null) as number | null,
        }
      : {}),
    ...((pricing.feeArrangementCapLevel ?? profile.feeArrangementCapLevel)
      ? {
          feeArrangementCapLevel: (pricing.feeArrangementCapLevel ??
            profile.feeArrangementCapLevel) as FeeCapLevel,
        }
      : {}),
    feeEarnerId: row.prepared_by_id ?? profile.feeEarnerId ?? '',
    assignedTeamId:
      row.assigned_team_id !== undefined
        ? row.assigned_team_id
        : (profile.assignedTeamId ?? null),
    paymentOnAccountRequired: poaRequired,
    paymentOnAccountPence: poaPence,
    paymentOnAccountGbp: poaGbp,
    validUntil: row.valid_until ?? profile.validUntil ?? '',
    followUpAfterDays: Number(profile.followUpAfterDays ?? 7),
    sentAt: toNullableIsoString(row.sent_at, profile.sentAt),
    sentToEmail:
      row.sent_to_email !== undefined
        ? row.sent_to_email
        : (profile.sentToEmail ?? null),
    sentByPersonId:
      row.sent_by_person_id !== undefined
        ? row.sent_by_person_id
        : (profile.sentByPersonId ?? null),
    lastSentOutboxId:
      row.last_sent_outbox_id !== undefined
        ? row.last_sent_outbox_id
        : (profile.lastSentOutboxId ?? null),
    priceTransparencySnapshot,
    nextFollowUpDate: profile.nextFollowUpDate ?? null,
    outcomeAt: toNullableIsoString(row.outcome_at, profile.outcomeAt),
    ...(profile.outcomeNote !== undefined
      ? { outcomeNote: profile.outcomeNote }
      : {}),
    declineReason: profile.declineReason ?? null,
    ...(profile.declineNote !== undefined
      ? { declineNote: profile.declineNote }
      : {}),
    ...(conflictDecision !== undefined
      ? { conflictDecision: conflictDecision as TenantQuoteRecord['conflictDecision'] }
      : {}),
    followUps: followUps as TenantQuoteRecord['followUps'],
    versionHistory: versionHistory as TenantQuoteRecord['versionHistory'],
    timeline: Array.isArray(profile.timeline)
      ? structuredClone(profile.timeline)
      : [],
    createdById: profile.createdById ?? row.prepared_by_id ?? '',
    createdAt:
      typeof profile.createdAt === 'string' && profile.createdAt
        ? profile.createdAt
        : toIsoString(row.created_at),
    updatedById: profile.updatedById ?? row.prepared_by_id ?? '',
    updatedAt:
      typeof profile.updatedAt === 'string' && profile.updatedAt
        ? profile.updatedAt
        : toIsoString(row.updated_at),
  };
}

/**
 * Extracts the explicit `restrictedAccessUserIds` JSONB array configured on a matter row,
 * respecting `opening_record_json.hasRestrictedAccessUserIds` so SQL predicates never mistake
 * pre-expanded participant cache columns for an explicit allow-list (`R676`; `S1-09` adds full `S1-D12`).
 */
export {
  buildEnquiryDraftOnlySqlPredicate,
  buildEnquiryVisibleSqlPredicate,
  buildMatterExplicitAllowJsonSql,
  buildMatterHiddenFromViewerSql,
  buildQuoteDraftOnlySqlPredicate,
  buildQuoteVisibleSqlPredicate,
};

export const ENQUIRY_DRAFT_ONLY_SQL_PREDICATE =
  buildEnquiryDraftOnlySqlPredicate(2);

export const QUOTE_DRAFT_ONLY_SQL_PREDICATE =
  buildQuoteDraftOnlySqlPredicate(2);

export const ENQUIRY_VISIBLE_SQL_PREDICATE = buildEnquiryVisibleSqlPredicate(2);

export const QUOTE_VISIBLE_SQL_PREDICATE = buildQuoteVisibleSqlPredicate(2);

export interface HiddenConflictSnapshotTargets {
  readonly hiddenMatterIds: ReadonlySet<string>;
  readonly hiddenPersonIds?: ReadonlySet<string>;
  readonly hiddenOrganisationIds?: ReadonlySet<string>;
}

/**
 * Redacts or drops restricted matter, person, and organisation hits from a stored
 * enquiry `conflictSnapshot` for a specific viewer (`R972`, `R991`, `R994`), and
 * re-randomises + collapses any legacy `restricted-*` tokens per `(category, queryTerm)`.
 */
export function sanitizeConflictSnapshotForViewer<
  TSnapshot extends TenantEnquiryConflictSnapshotRecord = TenantEnquiryConflictSnapshotRecord,
>(
  snapshot: TSnapshot | null | undefined,
  hiddenTargets: HiddenConflictSnapshotTargets,
): TSnapshot | null | undefined {
  if (!snapshot || typeof snapshot !== 'object') {
    return snapshot;
  }
  const hiddenMatterIds = hiddenTargets.hiddenMatterIds;
  const hiddenPersonIds = hiddenTargets.hiddenPersonIds;
  const hiddenOrgIds = hiddenTargets.hiddenOrganisationIds;
  const conflicts = Array.isArray(snapshot.conflicts) ? snapshot.conflicts : [];
  const severityRank: Record<'high' | 'medium' | 'low', number> = {
    high: 3,
    medium: 2,
    low: 1,
  };
  const restrictedByKey = new Map<string, TenantEnquiryConflictSnapshotHitRecord>();
  const nextConflicts: TenantEnquiryConflictSnapshotHitRecord[] = [];
  let modified = false;

  for (const c of conflicts) {
    if (!c || typeof c !== 'object') continue;
    if (c.recordType === 'matter' && hiddenMatterIds.has(c.recordId)) {
      modified = true;
      continue;
    }
    if (c.recordType === 'person' && hiddenPersonIds?.has(c.recordId)) {
      modified = true;
      continue;
    }
    if (c.recordType === 'organisation' && hiddenOrgIds?.has(c.recordId)) {
      modified = true;
      continue;
    }
    if (typeof c.recordId === 'string' && c.recordId.startsWith('restricted-')) {
      modified = true;
      const labelLower = String(c.recordLabel || c.name || '').toLowerCase();
      const category = labelLower.includes('client')
        ? 'client'
        : labelLower.includes('enquiry')
          ? 'enquiry'
          : 'matter';
      const collapseKey = `${category}::${String(c.queryTerm ?? '').trim().toLowerCase()}`;
      const existing = restrictedByKey.get(collapseKey);
      if (!existing) {
        const freshHit: TenantEnquiryConflictSnapshotHitRecord = {
          ...c,
          recordId: `restricted-${randomBytes(16).toString('hex')}`,
          href: '',
          matchedFields: c.matchedFields?.length ? [c.matchedFields[0]!] : [],
        };
        restrictedByKey.set(collapseKey, freshHit);
        nextConflicts.push(freshHit);
      } else {
        const nextSev = c.severity ?? 'medium';
        const prevSev = existing.severity ?? 'medium';
        if (
          severityRank[nextSev] > severityRank[prevSev] ||
          (severityRank[nextSev] === severityRank[prevSev] && c.strength > existing.strength)
        ) {
          existing.severity = nextSev;
          existing.reason = c.reason;
          existing.matchedFields = c.matchedFields?.length ? [c.matchedFields[0]!] : [];
        }
        if (c.strength > existing.strength) {
          existing.strength = c.strength;
        }
        if (c.blocking) {
          existing.blocking = true;
        }
      }
      continue;
    }
    nextConflicts.push(c);
  }

  let nextKnownPeople = snapshot.knownPeople;
  if (Array.isArray(snapshot.knownPeople) && hiddenPersonIds?.size) {
    const filteredPeople = snapshot.knownPeople.filter(
      (kp) => !hiddenPersonIds.has(kp.id),
    );
    if (filteredPeople.length !== snapshot.knownPeople.length) {
      nextKnownPeople = filteredPeople;
      modified = true;
    }
  }

  let nextKnownOrgs = snapshot.knownOrganisations;
  if (Array.isArray(snapshot.knownOrganisations) && hiddenOrgIds?.size) {
    const filteredOrgs = snapshot.knownOrganisations.filter(
      (ko) => !hiddenOrgIds.has(ko.id),
    );
    if (filteredOrgs.length !== snapshot.knownOrganisations.length) {
      nextKnownOrgs = filteredOrgs;
      modified = true;
    }
  }

  if (!modified) {
    return snapshot;
  }

  let highestSeverity: 'high' | 'medium' | 'low' | 'none' = 'none';
  for (const hit of nextConflicts) {
    const sev = hit.severity ?? 'low';
    if (
      highestSeverity === 'none' ||
      severityRank[sev] > severityRank[highestSeverity]
    ) {
      highestSeverity = sev;
    }
  }

  return {
    ...snapshot,
    matchCount: nextConflicts.length,
    ...(snapshot.highestSeverity !== undefined ? { highestSeverity } : {}),
    conflicts: nextConflicts,
    ...(nextKnownPeople !== undefined ? { knownPeople: nextKnownPeople } : {}),
    ...(nextKnownOrgs !== undefined ? { knownOrganisations: nextKnownOrgs } : {}),
  };
}

function isConflictSnapshotObject(
  val: unknown,
): val is TenantEnquiryConflictSnapshotRecord {
  return Boolean(
    val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      Array.isArray((val as { conflicts?: unknown }).conflicts),
  );
}

export function sanitizeEnquiryAuditSnapshotForViewer(
  snapshot: unknown,
  hiddenTargets: HiddenConflictSnapshotTargets,
): unknown {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return snapshot;
  }
  if (isConflictSnapshotObject(snapshot)) {
    return sanitizeConflictSnapshotForViewer(snapshot, hiddenTargets);
  }
  const obj = snapshot as Record<string, unknown>;
  let changed = false;
  const nextObj: Record<string, unknown> = { ...obj };
  if ('conflictSnapshot' in obj && isConflictSnapshotObject(obj.conflictSnapshot)) {
    const cleaned = sanitizeConflictSnapshotForViewer(
      obj.conflictSnapshot,
      hiddenTargets,
    );
    if (cleaned !== obj.conflictSnapshot) {
      nextObj.conflictSnapshot = cleaned;
      changed = true;
    }
  }
  for (const key of ['before', 'after'] as const) {
    if (key in obj && obj[key] && typeof obj[key] === 'object') {
      const cleaned = sanitizeEnquiryAuditSnapshotForViewer(obj[key], hiddenTargets);
      if (cleaned !== obj[key]) {
        nextObj[key] = cleaned;
        changed = true;
      }
    }
  }
  return changed ? nextObj : snapshot;
}

export class TenantIntakeQuoteRepository extends TenantScopedRepository {
  private readonly auditRepo: TenantAuditRepository;

  public constructor(options?: {
    poolManager?: TenantPostgresPoolManager;
    requiredSchemaVersion?: string;
    statementTimeoutMs?: number;
  }) {
    super(options);
    this.auditRepo = new TenantAuditRepository(options);
  }

  private async listHiddenRestrictedMatterIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    viewerId: string,
    hasRestrictedMatterAccess = false,
  ): Promise<Set<string>> {
    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT m.tenant_id, m.id
       FROM matters m
       WHERE m.tenant_id = $1
         AND ${buildMatterHiddenFromViewerSql('m', 2, 3)}`,
      [ctx.tenantId, viewerId, Boolean(hasRestrictedMatterAccess)],
    );
    const ids = new Set<string>();
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'matters.restricted_check');
      ids.add(row.id);
    }
    return ids;
  }

  private async listHiddenRestrictedClientIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    viewerId: string,
  ): Promise<{
    readonly hiddenPersonIds: Set<string>;
    readonly hiddenOrganisationIds: Set<string>;
  }> {
    const res = await tx.query<{
      tenant_id: string;
      target_type: string;
      target_id: string;
    }>(
      `SELECT DISTINCT ibt.tenant_id, ibt.target_type, ibt.target_id
         FROM public.information_barrier_targets ibt
         JOIN public.information_barriers ib
           ON ib.tenant_id = ibt.tenant_id
          AND ib.id = ibt.barrier_id
        WHERE ibt.tenant_id = $1
          AND ib.status = 'active'
          AND (
            (ibt.target_type = 'person' AND ${buildTargetBarrierHiddenSql('person', 'ibt.target_id', 2, 'ibt.tenant_id')})
            OR (ibt.target_type = 'organisation' AND ${buildTargetBarrierHiddenSql('organisation', 'ibt.target_id', 2, 'ibt.tenant_id')})
          )`,
      [ctx.tenantId, viewerId],
    );
    const hiddenPersonIds = new Set<string>();
    const hiddenOrganisationIds = new Set<string>();
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'InformationBarrierTarget');
      if (row.target_type === 'person') {
        hiddenPersonIds.add(row.target_id);
      } else if (row.target_type === 'organisation') {
        hiddenOrganisationIds.add(row.target_id);
      }
    }
    return { hiddenPersonIds, hiddenOrganisationIds };
  }

  public async listHiddenConflictSnapshotTargets(
    ctx: TenantContext,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<HiddenConflictSnapshotTargets> {
    const cleanViewerId = viewerId.trim() || '__none__';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const hiddenMatterIds = await this.listHiddenRestrictedMatterIdsInTx(
        tx,
        ctx,
        cleanViewerId,
        Boolean(options?.hasRestrictedMatterAccess),
      );
      const hiddenClientIds = await this.listHiddenRestrictedClientIdsInTx(
        tx,
        ctx,
        cleanViewerId,
      );
      return {
        hiddenMatterIds,
        hiddenPersonIds: hiddenClientIds.hiddenPersonIds,
        hiddenOrganisationIds: hiddenClientIds.hiddenOrganisationIds,
      };
    });
  }

  private hasNonEmptyConflictSnapshot(
    enquiry: Pick<TenantEnquiryRecord, 'conflictSnapshot'>,
  ): boolean {
    const snap = enquiry.conflictSnapshot;
    return Boolean(
      snap &&
        (snap.conflicts?.length ||
          snap.knownPeople?.length ||
          snap.knownOrganisations?.length),
    );
  }

  public async loadHiddenConflictTargetsForAuditRows(
    ctx: TenantContext,
    viewerId: string,
    rows: readonly { readonly recordType: string; readonly snapshot?: unknown }[],
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<HiddenConflictSnapshotTargets | undefined> {
    const hasEnquirySnapshots = rows.some(
      (row) =>
        row.recordType === 'enquiry' &&
        row.snapshot !== undefined &&
        row.snapshot !== null,
    );
    if (!hasEnquirySnapshots) {
      return undefined;
    }
    return this.listHiddenConflictSnapshotTargets(ctx, viewerId, options);
  }

  private async sanitizeEnquiriesForViewerInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    mappedEnquiries: readonly TenantEnquiryRecord[],
    options: {
      readonly viewerId: string;
      readonly hasRestrictedMatterAccess: boolean;
      readonly includeAll?: boolean;
    },
  ): Promise<TenantEnquiryRecord[]> {
    if (
      options.includeAll ||
      !mappedEnquiries.some((e) => this.hasNonEmptyConflictSnapshot(e))
    ) {
      return [...mappedEnquiries];
    }
    const hiddenMatterIds = await this.listHiddenRestrictedMatterIdsInTx(
      tx,
      ctx,
      options.viewerId,
      options.hasRestrictedMatterAccess,
    );
    const hiddenClientIds = await this.listHiddenRestrictedClientIdsInTx(
      tx,
      ctx,
      options.viewerId,
    );
    return mappedEnquiries.map((mapped) =>
      this.sanitizeEnquiryConflictSnapshotForViewer(
        mapped,
        hiddenMatterIds,
        hiddenClientIds,
      ),
    );
  }

  public async sanitizeEnquiryForViewer<
    T extends { conflictSnapshot?: TenantEnquiryConflictSnapshotRecord | null },
  >(
    ctx: TenantContext,
    enquiry: T,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<T> {
    const snap = enquiry.conflictSnapshot;
    if (!snap || !this.hasNonEmptyConflictSnapshot({ conflictSnapshot: snap })) {
      return enquiry;
    }
    const hiddenTargets = await this.listHiddenConflictSnapshotTargets(
      ctx,
      viewerId,
      options,
    );
    const nextSnapshot = sanitizeConflictSnapshotForViewer(snap, hiddenTargets);
    if (nextSnapshot === snap) {
      return enquiry;
    }
    return {
      ...enquiry,
      conflictSnapshot: nextSnapshot,
    };
  }

  private sanitizeEnquiryConflictSnapshotForViewer(
    enquiry: TenantEnquiryRecord,
    hiddenMatterIds: ReadonlySet<string>,
    hiddenClientIds?: {
      readonly hiddenPersonIds: ReadonlySet<string>;
      readonly hiddenOrganisationIds: ReadonlySet<string>;
    },
  ): TenantEnquiryRecord {
    const snap = enquiry.conflictSnapshot;
    if (
      !snap ||
      (!snap.conflicts?.length &&
        !snap.knownPeople?.length &&
        !snap.knownOrganisations?.length)
    ) {
      return enquiry;
    }
    const nextSnapshot = sanitizeConflictSnapshotForViewer(snap, {
      hiddenMatterIds,
      hiddenPersonIds: hiddenClientIds?.hiddenPersonIds,
      hiddenOrganisationIds: hiddenClientIds?.hiddenOrganisationIds,
    });
    if (nextSnapshot === snap) {
      return enquiry;
    }
    return {
      ...enquiry,
      conflictSnapshot: nextSnapshot,
    };
  }

  // ---------------------------------------------------------------------------
  // Sequence Allocation (`ENQ-`, `QTE-`, `QTE-YYYY-NNNN`, `R460`)
  // ---------------------------------------------------------------------------

  public async allocateNextEnquiryIds(
    ctx: TenantContext,
    count: number,
    options?: { padDigits?: number },
  ): Promise<string[]> {
    const safeCount = Math.max(0, Math.floor(count));
    if (safeCount === 0) {
      return [];
    }
    const padDigits = options?.padDigits ?? 6;
    return this.withTenantTransaction(ctx, async (tx) => {
      const results: string[] = [];
      for (let i = 0; i < safeCount; i++) {
        const res = await tx.query<{ tenant_id: string; last_value: string }>(
          `WITH seq AS (
             SELECT nextval('tenant_enquiry_id_seq') AS val
           ),
           max_existing AS (
             SELECT COALESCE(
               MAX(SUBSTRING(id FROM '^ENQ-([0-9]+)$')::bigint),
               0
             ) AS max_id
             FROM enquiries
             WHERE tenant_id = $1 AND id ~ '^ENQ-[0-9]+$'
           )
           INSERT INTO tenant_record_sequences (tenant_id, counter_key, last_value)
           SELECT $1, 'ENQ', GREATEST((SELECT val FROM seq), (SELECT max_id FROM max_existing) + 1)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE
             SET last_value = GREATEST(
               tenant_record_sequences.last_value + 1,
               EXCLUDED.last_value,
               (SELECT max_id FROM max_existing) + 1
             )
           RETURNING tenant_id, last_value::text AS last_value`,
          [ctx.tenantId],
        );
        const row = res.rows[0];
        if (!row) {
          throw createIntakeQuoteError(
            'INTAKE_SEQUENCE_ERROR',
            'Failed to allocate next enquiry ID.',
          );
        }
        this.assertRowTenant(ctx, row.tenant_id, 'tenant_record_sequences.ENQ');
        results.push(`ENQ-${String(Number(row.last_value)).padStart(padDigits, '0')}`);
      }
      return results;
    });
  }

  public async allocateNextEnquiryId(
    ctx: TenantContext,
    options?: { padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextEnquiryIds(ctx, 1, options);
    return id!;
  }

  public async allocateNextQuoteIds(
    ctx: TenantContext,
    count: number,
    options?: { padDigits?: number },
  ): Promise<string[]> {
    const safeCount = Math.max(0, Math.floor(count));
    if (safeCount === 0) {
      return [];
    }
    const padDigits = options?.padDigits ?? 6;
    return this.withTenantTransaction(ctx, async (tx) => {
      const results: string[] = [];
      for (let i = 0; i < safeCount; i++) {
        const res = await tx.query<{ tenant_id: string; last_value: string }>(
          `WITH seq AS (
             SELECT nextval('tenant_quote_id_seq') AS val
           ),
           max_existing AS (
             SELECT COALESCE(
               MAX(SUBSTRING(id FROM '^QTE-([0-9]+)$')::bigint),
               0
             ) AS max_id
             FROM quotes
             WHERE tenant_id = $1 AND id ~ '^QTE-[0-9]+$'
           )
           INSERT INTO tenant_record_sequences (tenant_id, counter_key, last_value)
           SELECT $1, 'QTE', GREATEST((SELECT val FROM seq), (SELECT max_id FROM max_existing) + 1)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE
             SET last_value = GREATEST(
               tenant_record_sequences.last_value + 1,
               EXCLUDED.last_value,
               (SELECT max_id FROM max_existing) + 1
             )
           RETURNING tenant_id, last_value::text AS last_value`,
          [ctx.tenantId],
        );
        const row = res.rows[0];
        if (!row) {
          throw createIntakeQuoteError(
            'QUOTE_SEQUENCE_ERROR',
            'Failed to allocate next quote ID.',
          );
        }
        this.assertRowTenant(ctx, row.tenant_id, 'tenant_record_sequences.QTE');
        results.push(`QTE-${String(Number(row.last_value)).padStart(padDigits, '0')}`);
      }
      return results;
    });
  }

  public async allocateNextQuoteId(
    ctx: TenantContext,
    options?: { padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextQuoteIds(ctx, 1, options);
    return id!;
  }

  public async allocateNextQuoteReferences(
    ctx: TenantContext,
    year: number,
    count: number,
  ): Promise<string[]> {
    const safeYear = Math.floor(year);
    const safeCount = Math.max(0, Math.floor(count));
    if (safeCount === 0) {
      return [];
    }
    const pattern = `^QTE-${safeYear}-([0-9]+)$`;
    return this.withTenantTransaction(ctx, async (tx) => {
      const results: string[] = [];
      for (let i = 0; i < safeCount; i++) {
        const res = await tx.query<{ tenant_id: string; last_number: string }>(
          `WITH seq AS (
             SELECT nextval('tenant_quote_id_seq') AS val
           ),
           max_existing AS (
             SELECT COALESCE(
               MAX(SUBSTRING(quote_reference FROM $3)::bigint),
               0
             ) AS max_num
             FROM quotes
             WHERE tenant_id = $1 AND quote_reference ~ $3
           )
           INSERT INTO quote_reference_sequences (tenant_id, year, last_number, updated_at)
           SELECT $1, $2, GREATEST(1, (SELECT max_num FROM max_existing) + 1), NOW()
           ON CONFLICT (tenant_id, year) DO UPDATE
             SET last_number = GREATEST(
               quote_reference_sequences.last_number + 1,
               (SELECT max_num FROM max_existing) + 1
             ),
             updated_at = NOW()
           RETURNING tenant_id, last_number::text AS last_number`,
          [ctx.tenantId, safeYear, pattern],
        );
        const row = res.rows[0];
        if (!row) {
          throw createIntakeQuoteError(
            'QUOTE_SEQUENCE_ERROR',
            'Failed to allocate next quote reference.',
          );
        }
        this.assertRowTenant(ctx, row.tenant_id, 'quote_reference_sequences');
        results.push(
          `QTE-${safeYear}-${String(Number(row.last_number)).padStart(4, '0')}`,
        );
      }
      return results;
    });
  }

  public async allocateNextQuoteReference(
    ctx: TenantContext,
    year = new Date().getUTCFullYear(),
  ): Promise<string> {
    const [ref] = await this.allocateNextQuoteReferences(ctx, year, 1);
    return ref!;
  }

  // ---------------------------------------------------------------------------
  // Enquiries CRUD & Queries
  // ---------------------------------------------------------------------------

  public async upsertEnquiryInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    enquiry: TenantEnquiryRecord,
  ): Promise<void> {
    if (!enquiry?.id?.trim()) {
      throw createIntakeQuoteError('INTAKE_VALIDATION_ERROR', 'Enquiry id is required.');
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM enquiries WHERE id = $1`,
      [enquiry.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        throw createIntakeQuoteError(
          'TENANCY_CROSS_TENANT_RECORD_ACCESS',
          `Enquiry "${enquiry.id}" belongs to another tenant.`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const receivedAt = enquiry.receivedAt || nowIso;
    const createdAt = enquiry.createdAt || receivedAt;
    const updatedAt = enquiry.updatedAt || nowIso;
    const summaryAndNotes = {
      summary: enquiry.summary ?? '',
      notes: enquiry.notes ?? '',
      otherPartiesNamed: enquiry.otherPartiesNamed ?? '',
      closeNote: enquiry.closeNote ?? '',
    };
    const keyDatesJson = enquiry.keyDate
      ? [{ keyDate: enquiry.keyDate, keyDateLabel: enquiry.keyDateLabel ?? '' }]
      : [];

    await tx.query(
      `INSERT INTO enquiries (
         tenant_id, id, reference, status, first_name, last_name,
         email, phone, postcode, calling_on_behalf_of, organisation_name,
         channel_id, practice_area_id, work_type_subcategory_id, urgency_id,
         assigned_team_id, assigned_to_id, taken_by_id, created_by_id, updated_by_id,
         linked_person_id, linked_organisation_id, referrer_person_id,
         referred_to_organisation_id, converted_matter_id, close_reason_id,
         privacy_notice_given, received_at, first_contact_due_at, closed_at,
         anonymised_at, created_at, updated_at,
         summary_and_notes_json, contact_log_json, conflict_snapshot_json,
         key_dates_json, custom_fields_json, profile_json
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11,
         $12, $13, $14, $15,
         $16, $17, $18, $19, $20,
         $21, $22, $23,
         $24, $25, $26,
         $27, $28::timestamptz, $29::timestamptz, $30::timestamptz,
         $31::timestamptz, $32::timestamptz, $33::timestamptz,
         $34::jsonb, $35::jsonb, $36::jsonb,
         $37::jsonb, $38::jsonb, $39::jsonb
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         reference = EXCLUDED.reference,
         status = EXCLUDED.status,
         first_name = EXCLUDED.first_name,
         last_name = EXCLUDED.last_name,
         email = EXCLUDED.email,
         phone = EXCLUDED.phone,
         postcode = EXCLUDED.postcode,
         calling_on_behalf_of = EXCLUDED.calling_on_behalf_of,
         organisation_name = EXCLUDED.organisation_name,
         channel_id = EXCLUDED.channel_id,
         practice_area_id = EXCLUDED.practice_area_id,
         work_type_subcategory_id = EXCLUDED.work_type_subcategory_id,
         urgency_id = EXCLUDED.urgency_id,
         assigned_team_id = EXCLUDED.assigned_team_id,
         assigned_to_id = EXCLUDED.assigned_to_id,
         taken_by_id = EXCLUDED.taken_by_id,
         created_by_id = EXCLUDED.created_by_id,
         updated_by_id = EXCLUDED.updated_by_id,
         linked_person_id = EXCLUDED.linked_person_id,
         linked_organisation_id = EXCLUDED.linked_organisation_id,
         referrer_person_id = EXCLUDED.referrer_person_id,
         referred_to_organisation_id = EXCLUDED.referred_to_organisation_id,
         converted_matter_id = EXCLUDED.converted_matter_id,
         close_reason_id = EXCLUDED.close_reason_id,
         privacy_notice_given = EXCLUDED.privacy_notice_given,
         received_at = EXCLUDED.received_at,
         first_contact_due_at = EXCLUDED.first_contact_due_at,
         closed_at = EXCLUDED.closed_at,
         anonymised_at = EXCLUDED.anonymised_at,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         summary_and_notes_json = EXCLUDED.summary_and_notes_json,
         contact_log_json = EXCLUDED.contact_log_json,
         conflict_snapshot_json = EXCLUDED.conflict_snapshot_json,
         key_dates_json = EXCLUDED.key_dates_json,
         custom_fields_json = EXCLUDED.custom_fields_json,
         profile_json = EXCLUDED.profile_json`,
      [
        ctx.tenantId,
        enquiry.id,
        enquiry.reference || enquiry.id,
        enquiry.status || 'New',
        enquiry.firstName ?? '',
        enquiry.lastName ?? '',
        enquiry.email || null,
        enquiry.phone || null,
        enquiry.address?.postcode || null,
        enquiry.callingOnBehalfOf || null,
        enquiry.callingOnBehalfOf || null,
        enquiry.channelId || null,
        enquiry.practiceAreaId || null,
        enquiry.workTypeSubcategoryId ?? null,
        enquiry.urgencyId || null,
        enquiry.assignedTeamId ?? null,
        enquiry.assignedToId ?? null,
        enquiry.takenById || null,
        enquiry.createdById || null,
        enquiry.updatedById || null,
        enquiry.linkedPersonId ?? null,
        enquiry.linkedOrganisationId ?? null,
        enquiry.referrerPersonId ?? null,
        enquiry.referredToOrganisationId ?? null,
        enquiry.convertedMatterId ?? null,
        enquiry.closeReasonId ?? null,
        Boolean(enquiry.privacyNoticeGiven),
        receivedAt,
        enquiry.firstContactDueAt ?? null,
        enquiry.closedAt ?? null,
        enquiry.anonymisedAt ?? null,
        createdAt,
        updatedAt,
        JSON.stringify(summaryAndNotes),
        JSON.stringify(enquiry.contactLog ?? []),
        enquiry.conflictSnapshot !== undefined && enquiry.conflictSnapshot !== null
          ? JSON.stringify(enquiry.conflictSnapshot)
          : null,
        JSON.stringify(keyDatesJson),
        JSON.stringify(enquiry.customFields ?? {}),
        JSON.stringify(enquiry),
      ],
    );  }

  public async putEnquiry<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    enquiry: TenantEnquiryRecord,
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<T> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertEnquiryInTx(tx, ctx, enquiry);
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
      const res = await tx.query<EnquiryRow>(
        `SELECT * FROM enquiries WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, enquiry.id],
      );
      const row = res.rows[0];
      if (!row) {
        throw createIntakeQuoteError('INTAKE_WRITE_ERROR', 'Failed to read saved enquiry.');
      }
      this.assertRowTenant(ctx, row.tenant_id, 'enquiries.putEnquiry');
      return mapRowToEnquiry(row) as unknown as T;
    });
  }

  public async putEnquiries(
    ctx: TenantContext,
    enquiries: readonly TenantEnquiryRecord[],
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const enquiry of enquiries) {
        await this.upsertEnquiryInTx(tx, ctx, enquiry);
      }
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
    });
  }

  public async getEnquiryById<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    enquiryId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'enquiry',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      const predicate = buildCteEnquiryVisibleSql('e');
      const res = includeRestricted
        ? await tx.query<EnquiryRow>(
            `SELECT * FROM enquiries e WHERE e.tenant_id = $1 AND e.id = $2`,
            [ctx.tenantId, enquiryId],
          )
        : await tx.query<EnquiryRow>(
            `${ctePrefix}SELECT * FROM enquiries e
             WHERE e.tenant_id = $1
               AND e.id = $4
               AND ${predicate}`,
            [ctx.tenantId, viewerId, hasRestrictedMatterAccess, enquiryId],
          );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'enquiries.getEnquiryById');
      const mapped = mapRowToEnquiry(row);
      if (includeRestricted) {
        return mapped as unknown as T;
      }
      const hiddenMatterIds = await this.listHiddenRestrictedMatterIdsInTx(
        tx,
        ctx,
        viewerId,
        hasRestrictedMatterAccess,
      );
      const hiddenClientIds = await this.listHiddenRestrictedClientIdsInTx(
        tx,
        ctx,
        viewerId,
      );
      return this.sanitizeEnquiryConflictSnapshotForViewer(
        mapped,
        hiddenMatterIds,
        hiddenClientIds,
      ) as unknown as T;
    });
  }

  private buildVisibleEnquiriesWhereSql(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      openOnly?: boolean;
      assignedTeamId?: string;
      assignedTeamIds?: readonly string[];
      requireAssignedTeam?: boolean;
      assignedToId?: string;
      assignedToOrTeams?: {
        readonly assignedToId?: string;
        readonly assignedTeamIds?: readonly string[];
      };
      createdOrTakenById?: string;
      practiceAreaId?: string;
      urgencyId?: string;
      channelId?: string;
      linkedPersonId?: string;
      relatedPersonId?: string;
      linkedOrganisationId?: string;
      relatedOrganisationId?: string;
      convertedMatterId?: string;
      linkedPersonIds?: readonly string[];
      linkedOrganisationIds?: readonly string[];
      query?: string;
      excludeIds?: readonly string[];
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      canViewQuotes?: boolean;
    },
  ): { readonly ctePrefix: string; readonly whereSql: string; readonly params: unknown[] } {
    const includeRestricted = Boolean(options?.includeRestricted);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const params: unknown[] = includeRestricted
      ? [ctx.tenantId]
      : [ctx.tenantId, viewerId, hasRestrictedMatterAccess];
    const ctePrefix = includeRestricted
      ? ''
      : buildVisibilityCtePrefix({
          scope: 'enquiry',
          tenantParamIndex: 1,
          viewerParamIndex: 2,
          hasRestrictedAccessExpr: 3,
        });
    const clauses: string[] = ['e.tenant_id = $1'];
    if (!includeRestricted) {
      clauses.push(buildCteEnquiryVisibleSql('e'));
    }
    if (options?.status) {
      params.push(options.status);
      clauses.push(`e.status = $${params.length}`);
    }
    const statuses = Array.from(new Set((options?.statuses ?? []).filter(Boolean)));
    if (statuses.length > 0) {
      params.push(statuses);
      clauses.push(`e.status = ANY($${params.length}::text[])`);
    }
    const excludeStatuses = new Set((options?.excludeStatuses ?? []).filter(Boolean));
    if (options?.openOnly) {
      for (const closed of ['Converted', 'Declined', 'Referred out', 'No response']) {
        excludeStatuses.add(closed);
      }
    }
    if (excludeStatuses.size > 0) {
      params.push(Array.from(excludeStatuses));
      clauses.push(`e.status <> ALL($${params.length}::text[])`);
    }
    if (options?.assignedTeamId) {
      params.push(options.assignedTeamId);
      clauses.push(`e.assigned_team_id = $${params.length}`);
    }
    const assignedTeamIds = Array.from(
      new Set((options?.assignedTeamIds ?? []).map((x) => x.trim()).filter(Boolean)),
    );
    if (assignedTeamIds.length > 0) {
      params.push(assignedTeamIds);
      clauses.push(`e.assigned_team_id = ANY($${params.length}::text[])`);
    } else if (options?.requireAssignedTeam) {
      clauses.push(`e.assigned_team_id IS NOT NULL AND e.assigned_team_id <> ''`);
    }
    if (options?.assignedToId) {
      params.push(options.assignedToId);
      clauses.push(`e.assigned_to_id = $${params.length}`);
    }
    if (options?.assignedToOrTeams) {
      const orParts: string[] = [];
      const assignedTo = options.assignedToOrTeams.assignedToId?.trim();
      const teamIds = Array.from(
        new Set((options.assignedToOrTeams.assignedTeamIds ?? []).filter(Boolean)),
      );
      if (assignedTo) {
        params.push(assignedTo);
        orParts.push(`e.assigned_to_id = $${params.length}`);
      }
      if (teamIds.length > 0) {
        params.push(teamIds);
        orParts.push(`e.assigned_team_id = ANY($${params.length}::text[])`);
      }
      if (orParts.length > 0) {
        clauses.push(`(${orParts.join(' OR ')})`);
      }
    }
    if (options?.createdOrTakenById?.trim()) {
      params.push(options.createdOrTakenById.trim());
      const cIdx = params.length;
      clauses.push(`(e.taken_by_id = $${cIdx} OR e.created_by_id = $${cIdx})`);
    }
    if (options?.practiceAreaId?.trim()) {
      params.push(options.practiceAreaId.trim());
      clauses.push(`e.practice_area_id = $${params.length}`);
    }
    if (options?.urgencyId?.trim()) {
      params.push(options.urgencyId.trim());
      clauses.push(`e.urgency_id = $${params.length}`);
    }
    if (options?.channelId?.trim()) {
      params.push(options.channelId.trim());
      clauses.push(`e.channel_id = $${params.length}`);
    }
    if (options?.linkedPersonId?.trim()) {
      params.push(options.linkedPersonId.trim());
      clauses.push(`e.linked_person_id = $${params.length}`);
    }
    if (options?.relatedPersonId?.trim()) {
      params.push(options.relatedPersonId.trim());
      const idx = params.length;
      clauses.push(
        `(e.linked_person_id = $${idx} OR e.referrer_person_id = $${idx} OR e.taken_by_id = $${idx} OR e.assigned_to_id = $${idx} OR e.created_by_id = $${idx})`,
      );
    }
    if (options?.linkedOrganisationId?.trim()) {
      params.push(options.linkedOrganisationId.trim());
      clauses.push(`e.linked_organisation_id = $${params.length}`);
    }
    if (options?.relatedOrganisationId?.trim()) {
      params.push(options.relatedOrganisationId.trim());
      const idx = params.length;
      clauses.push(
        `(e.linked_organisation_id = $${idx} OR e.referred_to_organisation_id = $${idx})`,
      );
    }
    if (options?.convertedMatterId?.trim()) {
      params.push(options.convertedMatterId.trim());
      clauses.push(`e.converted_matter_id = $${params.length}`);
    }
    const linkedPersonIds = Array.from(
      new Set((options?.linkedPersonIds ?? []).filter(Boolean)),
    );
    if (linkedPersonIds.length > 0) {
      params.push(linkedPersonIds);
      clauses.push(`e.linked_person_id = ANY($${params.length}::text[])`);
    }
    const linkedOrgIds = Array.from(
      new Set((options?.linkedOrganisationIds ?? []).filter(Boolean)),
    );
    if (linkedOrgIds.length > 0) {
      params.push(linkedOrgIds);
      clauses.push(`e.linked_organisation_id = ANY($${params.length}::text[])`);
    }
    const excludeIds = Array.from(
      new Set((options?.excludeIds ?? []).map((id) => id?.trim()).filter(Boolean) as string[]),
    );
    if (excludeIds.length > 0) {
      params.push(excludeIds);
      clauses.push(`e.id <> ALL($${params.length}::text[])`);
    }
    const cleanQuery = options?.query?.trim().toLowerCase() ?? '';
    if (cleanQuery) {
      params.push(`%${cleanQuery.replace(/[\\%_]/g, '\\$&')}%`);
      const pat = `$${params.length}`;
      const linkedQuoteClause = options?.canViewQuotes
        ? `\n           OR EXISTS (
             SELECT 1 FROM public.quotes lq
             WHERE lq.tenant_id = e.tenant_id AND lq.source_enquiry_id = e.id
               AND lower(COALESCE(lq.quote_reference, '')) LIKE ${pat} ESCAPE '\\'
           )`
        : '';
      clauses.push(
        `(
           lower(COALESCE(e.id, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.reference, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.first_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.last_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(trim(concat_ws(' ', NULLIF(e.first_name, ''), NULLIF(e.last_name, '')))) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.calling_on_behalf_of, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.email, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.phone, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.summary_and_notes_json->>'summary', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.profile_json->'address'->>'town', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(e.profile_json->'address'->>'postcode', '')) LIKE ${pat} ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM public.organisations lo
             WHERE lo.tenant_id = e.tenant_id AND lo.id = e.linked_organisation_id
               AND (lower(COALESCE(lo.legal_name, '')) LIKE ${pat} ESCAPE '\\' OR lower(COALESCE(lo.trading_name, '')) LIKE ${pat} ESCAPE '\\')
           )${linkedQuoteClause}
         )`,
      );
    }
    return { ctePrefix, whereSql: clauses.join(' AND '), params };
  }

  public async listVisibleEnquiries<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      openOnly?: boolean;
      assignedTeamId?: string;
      assignedToId?: string;
      assignedToOrTeams?: {
        readonly assignedToId?: string;
        readonly assignedTeamIds?: readonly string[];
      };
      linkedPersonId?: string;
      relatedPersonId?: string;
      linkedOrganisationId?: string;
      relatedOrganisationId?: string;
      convertedMatterId?: string;
      linkedPersonIds?: readonly string[];
      linkedOrganisationIds?: readonly string[];
      query?: string;
      excludeIds?: readonly string[];
      limit?: number;
      offset?: number;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      canViewQuotes?: boolean;
    },
  ): Promise<T[]> {
    const includeRestricted = Boolean(options?.includeRestricted);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const { ctePrefix, whereSql, params } = this.buildVisibleEnquiriesWhereSql(
      ctx,
      viewerId,
      options,
    );
    return this.withTenantReadTransaction(ctx, async (tx) => {
      let sql = `${ctePrefix}SELECT * FROM enquiries e
         WHERE ${whereSql}
         ORDER BY e.received_at DESC, e.id ASC`;
      if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
        params.push(Math.max(1, Math.min(500, Math.floor(options.limit))));
        sql += ` LIMIT $${params.length}`;
      }
      if (typeof options?.offset === 'number' && Number.isFinite(options.offset)) {
        params.push(Math.max(0, Math.floor(options.offset)));
        sql += ` OFFSET $${params.length}`;
      }

      const res = await tx.query<EnquiryRow>(sql, params);
      const hiddenMatterIds = includeRestricted
        ? new Set<string>()
        : await this.listHiddenRestrictedMatterIdsInTx(
            tx,
            ctx,
            viewerId,
            hasRestrictedMatterAccess,
          );
      const hiddenClientIds = includeRestricted
        ? {
            hiddenPersonIds: new Set<string>(),
            hiddenOrganisationIds: new Set<string>(),
          }
        : await this.listHiddenRestrictedClientIdsInTx(tx, ctx, viewerId);

      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.listVisibleEnquiries');
        const mapped = mapRowToEnquiry(row);
        return (
          includeRestricted
            ? mapped
            : this.sanitizeEnquiryConflictSnapshotForViewer(
                mapped,
                hiddenMatterIds,
                hiddenClientIds,
              )
        ) as unknown as T;
      });
    });
  }

  /**
   * Loads a bounded page of visible enquiries plus total SQL match count (`R702`, `R729`).
   */
  public async listVisibleEnquiriesPageWithCount<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      openOnly?: boolean;
      assignedTeamId?: string;
      assignedTeamIds?: readonly string[];
      requireAssignedTeam?: boolean;
      assignedToId?: string;
      createdOrTakenById?: string;
      practiceAreaId?: string;
      urgencyId?: string;
      channelId?: string;
      query?: string;
      excludeIds?: readonly string[];
      limit?: number;
      offset?: number;
      hasRestrictedMatterAccess?: boolean;
      canViewQuotes?: boolean;
    },
  ): Promise<{
    readonly items: T[];
    readonly totalCount: number;
    readonly effectivePage: number;
  }> {
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 100;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const { ctePrefix, whereSql, params } = this.buildVisibleEnquiriesWhereSql(
      ctx,
      viewerId,
      options,
    );
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt FROM enquiries e WHERE ${whereSql}`,
        params,
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
      const effectivePage =
        totalCount === 0
          ? 1
          : Math.min(Math.floor(offset / limit) + 1, totalPages);
      const effectiveOffset =
        totalCount > 0 && offset >= totalCount
          ? (totalPages - 1) * limit
          : offset;
      const pageParams = [...params, limit, effectiveOffset];
      const res = await tx.query<EnquiryRow>(
        `${ctePrefix}SELECT * FROM enquiries e
         WHERE ${whereSql}
         ORDER BY e.received_at DESC, e.id ASC
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const hiddenMatterIds = await this.listHiddenRestrictedMatterIdsInTx(
        tx,
        ctx,
        viewerId,
        hasRestrictedMatterAccess,
      );
      const hiddenClientIds = await this.listHiddenRestrictedClientIdsInTx(
        tx,
        ctx,
        viewerId,
      );

      const items = res.rows.map((row) => {
        this.assertRowTenant(
          ctx,
          row.tenant_id,
          'enquiries.listVisibleEnquiriesPageWithCount',
        );
        const mapped = mapRowToEnquiry(row);
        return this.sanitizeEnquiryConflictSnapshotForViewer(
          mapped,
          hiddenMatterIds,
          hiddenClientIds,
        ) as unknown as T;
      });
      return { items, totalCount, effectivePage };
    });
  }

  public async listAllEnquiriesUnfiltered<T = TenantEnquiryRecord>(
    ctx: TenantContext,
  ): Promise<T[]> {
    return (await this.listVisibleEnquiries(ctx, ctx.actorId, {
      includeRestricted: true,
    })) as unknown as T[];
  }

  public async deleteEnquiryById(
    ctx: TenantContext,
    enquiryId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM enquiries WHERE tenant_id = $1 AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, enquiryId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.deleteEnquiryById');
      }      return res.rowCount > 0;
    });
  }

  /**
   * Counts closed unconverted enquiries eligible for retention anonymisation
   * (`received_at < cutoffIso`), matching `isReadyForRetentionAnonymisation`.
   */
  public async countEnquiriesReadyForRetention(
    ctx: TenantContext,
    cutoffIso: string,
  ): Promise<number> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM public.enquiries e
         WHERE e.tenant_id = $1
           AND e.status IN ('Declined', 'Referred out', 'No response')
           AND e.converted_matter_id IS NULL
           AND e.anonymised_at IS NULL
           AND e.received_at < $2::timestamptz`,
        [ctx.tenantId, cutoffIso],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    });
  }

  /**
   * Anonymises unconverted closed enquiries past the retention cutoff (`retentionMonths`)
   * and writes `audit_entries` in the same PostgreSQL transaction (`S0-17a`).
   */
  public async anonymiseExpiredEnquiries<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    params: {
      byId: string;
      retentionMonths?: number;
      now?: Date;
      asOfIso?: string;
      specificEnquiryId?: string;
      auditEntries?: readonly AppendTenantAuditEntryInput[];
    },
  ): Promise<T[]> {
    const now = params.now
      ? params.now
      : params.asOfIso
        ? new Date(params.asOfIso)
        : new Date();
    const nowIso = now.toISOString();
    const months = Math.max(1, Math.floor(params.retentionMonths || 12));
    const cutoff = new Date(now.getTime());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
    const cutoffIso = cutoff.toISOString();

    return this.withTenantTransaction(ctx, async (tx) => {
      const queryParams: unknown[] = [ctx.tenantId, cutoffIso];
      let targetClause = '';
      if (params.specificEnquiryId) {
        queryParams.push(params.specificEnquiryId);
        targetClause = `AND e.id = $${queryParams.length}`;
      }

      const candidateRes = await tx.query<EnquiryRow>(
        `SELECT * FROM enquiries e
         WHERE e.tenant_id = $1
           AND (e.status IN ('Declined', 'Referred out', 'No response') OR e.status LIKE 'Closed%')
           AND e.converted_matter_id IS NULL
           AND e.anonymised_at IS NULL
           AND e.closed_at IS NOT NULL
           AND e.closed_at <= $2::timestamptz
           ${targetClause}
         ORDER BY e.closed_at ASC, e.id ASC
         FOR UPDATE`,
        queryParams,
      );

      if (candidateRes.rows.length === 0) {
        return [];
      }

      const anonymised: TenantEnquiryRecord[] = [];
      const auditEntries: AppendTenantAuditEntryInput[] = [];
      const retentionNote =
        '[Personal details removed under the firm data retention policy. Practice area, channel, dates and outcome retained for reporting.]';

      for (const row of candidateRes.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.anonymiseExpiredEnquiries');
        const current = mapRowToEnquiry(row);
        const updated: TenantEnquiryRecord = {
          ...current,
          firstName: 'Anonymised',
          lastName: 'Enquirer',
          callingOnBehalfOf: '',
          email: '',
          phone: '',
          address: null,
          otherPartiesNamed: '',
          notes: retentionNote,
          anonymisedAt: nowIso,
          updatedAt: nowIso,
          updatedById: params.byId,
        };
        await this.upsertEnquiryInTx(tx, ctx, updated);
        anonymised.push(updated);
        auditEntries.push({
          recordType: 'enquiry',
          recordId: updated.id,
          action: 'update',
          field: 'Privacy retention anonymisation',
          oldValue: 'Personal details stored',
          newValue:
            'Personal details removed; practice area, channel, dates and outcome kept',
          byId: params.byId,
          at: nowIso,
        });
      }

      if (params.auditEntries?.length) {
        auditEntries.push(...params.auditEntries);
      }

      await this.auditRepo.appendAuditEntries(ctx, auditEntries);
      return anonymised as unknown as T[];
    });
  }

  // ---------------------------------------------------------------------------
  // Quotes CRUD & Queries
  // ---------------------------------------------------------------------------

  public async upsertQuoteInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    quote: TenantQuoteRecord,
  ): Promise<void> {
    if (!quote?.id?.trim()) {
      throw createIntakeQuoteError('QUOTE_VALIDATION_ERROR', 'Quote id is required.');
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM quotes WHERE id = $1`,
      [quote.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        throw createIntakeQuoteError(
          'TENANCY_CROSS_TENANT_RECORD_ACCESS',
          `Quote "${quote.id}" belongs to another tenant.`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const createdAt = quote.createdAt || nowIso;
    const updatedAt = quote.updatedAt || nowIso;

    let poaPence: MinorUnits | null = null;
    if (
      quote.paymentOnAccountPence !== undefined &&
      quote.paymentOnAccountPence !== null
    ) {
      if (
        typeof quote.paymentOnAccountPence !== 'number' ||
        !Number.isSafeInteger(quote.paymentOnAccountPence)
      ) {
        throw createIntakeQuoteError(
          'QUOTE_VALIDATION_ERROR',
          'Payment on account pence must be a safe integer.',
        );
      }
      poaPence = quote.paymentOnAccountPence;
    } else if (
      quote.paymentOnAccountPence === undefined &&
      quote.paymentOnAccountGbp !== undefined &&
      quote.paymentOnAccountGbp !== null &&
      Number.isFinite(Number(quote.paymentOnAccountGbp))
    ) {
      poaPence = poundsToMinorUnits(Number(quote.paymentOnAccountGbp));
    }

    if (poaPence !== null && poaPence < 0) {
      throw createIntakeQuoteError(
        'QUOTE_VALIDATION_ERROR',
        'Payment on account cannot be negative.',
      );
    }
    const poaGbp = poaPence !== null ? minorUnitsToPounds(poaPence) : null;
    const poaPenceSql = poaPence !== null ? minorUnitsToPgBigInt(poaPence) : null;
    const poaRequired = Boolean(
      quote.paymentOnAccountRequired ?? (poaPence !== null && poaPence > 0),
    );
    const normalizedSentToEmail = quote.sentToEmail ?? null;
    const normalizedSentByPersonId = quote.sentByPersonId ?? null;
    const normalizedLastSentOutboxId = quote.lastSentOutboxId ?? null;
    const normalizedTransparencySnapshot =
      quote.priceTransparencySnapshot !== undefined &&
      quote.priceTransparencySnapshot !== null
        ? structuredClone(quote.priceTransparencySnapshot)
        : null;
    const normalizedQuoteForProfile: TenantQuoteRecord = {
      ...quote,
      paymentOnAccountRequired: poaRequired,
      paymentOnAccountPence: poaPence,
      paymentOnAccountGbp: poaGbp,
      sentToEmail: normalizedSentToEmail,
      sentByPersonId: normalizedSentByPersonId,
      lastSentOutboxId: normalizedLastSentOutboxId,
      priceTransparencySnapshot: normalizedTransparencySnapshot,
    };
    const pricingBreakdown = {
      scope: quote.scope ?? '',
      assumptions: quote.assumptions ?? '',
      hourlyRateGbp: quote.hourlyRateGbp ?? null,
      vatRatePercent:
        typeof quote.vatRatePercent === 'number' && Number.isFinite(quote.vatRatePercent)
          ? quote.vatRatePercent
          : 20,
      vatAmount: Number(quote.vatAmount ?? 0),
      vatOverridden: Boolean(quote.vatOverridden),
      disbursements: quote.disbursements ?? [],
      ...(quote.capturedAt ? { capturedAt: quote.capturedAt } : {}),
      ...(quote.rateSource ? { rateSource: quote.rateSource } : {}),
      ...(typeof quote.rateTier === 'number' ? { rateTier: quote.rateTier } : {}),
      ...(quote.rateAsAtDate ? { rateAsAtDate: quote.rateAsAtDate } : {}),
      ...(quote.rateCardId !== undefined ? { rateCardId: quote.rateCardId } : {}),
      ...(quote.rateCardName !== undefined ? { rateCardName: quote.rateCardName } : {}),
      ...(quote.rateGradeKey ? { rateGradeKey: quote.rateGradeKey } : {}),
      ...(quote.rateProvenanceByGrade
        ? { rateProvenanceByGrade: quote.rateProvenanceByGrade }
        : {}),
      ...(quote.feeArrangementCapCategoryKey
        ? { feeArrangementCapCategoryKey: quote.feeArrangementCapCategoryKey }
        : {}),
      ...(quote.feeArrangementPercent !== undefined
        ? { feeArrangementPercent: quote.feeArrangementPercent }
        : {}),
      ...(quote.feeArrangementCapBaseKey
        ? { feeArrangementCapBaseKey: quote.feeArrangementCapBaseKey }
        : {}),
      ...(quote.feeArrangementCapBaseDescription
        ? { feeArrangementCapBaseDescription: quote.feeArrangementCapBaseDescription }
        : {}),
      ...(quote.feeArrangementAppliedCapPercent !== undefined
        ? { feeArrangementAppliedCapPercent: quote.feeArrangementAppliedCapPercent }
        : {}),
      ...(quote.feeArrangementCapLevel
        ? { feeArrangementCapLevel: quote.feeArrangementCapLevel }
        : {}),
    };

    await tx.query(
      `INSERT INTO quotes (
         tenant_id, id, quote_reference, version, status, fee_basis,
         client_type, client_person_id, client_organisation_id, prospect_name,
         source_enquiry_id, converted_matter_id, practice_area_id, work_type_subcategory_id,
         prepared_by_id, assigned_team_id, fee_total_ex_vat_gbp, total_inc_vat_gbp,
         payment_on_account_gbp, valid_until, sent_at, outcome_at,
         created_at, updated_at,
         pricing_breakdown_json, follow_ups_json, version_history_json,
         conflict_decision_json, custom_fields_json, profile_json,
         payment_on_account_pence, payment_on_account_required,
         sent_to_email, sent_by_person_id, last_sent_outbox_id,
         price_transparency_snapshot_json
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18,
         $19, $20, $21::timestamptz, $22::timestamptz,
         $23::timestamptz, $24::timestamptz,
         $25::jsonb, $26::jsonb, $27::jsonb,
         $28::jsonb, $29::jsonb, $30::jsonb,
         $31::bigint, $32::boolean,
         $33, $34, $35,
         $36::jsonb
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         quote_reference = EXCLUDED.quote_reference,
         version = EXCLUDED.version,
         status = EXCLUDED.status,
         fee_basis = EXCLUDED.fee_basis,
         client_type = EXCLUDED.client_type,
         client_person_id = EXCLUDED.client_person_id,
         client_organisation_id = EXCLUDED.client_organisation_id,
         prospect_name = EXCLUDED.prospect_name,
         source_enquiry_id = EXCLUDED.source_enquiry_id,
         converted_matter_id = EXCLUDED.converted_matter_id,
         practice_area_id = EXCLUDED.practice_area_id,
         work_type_subcategory_id = EXCLUDED.work_type_subcategory_id,
         prepared_by_id = EXCLUDED.prepared_by_id,
         assigned_team_id = EXCLUDED.assigned_team_id,
         fee_total_ex_vat_gbp = EXCLUDED.fee_total_ex_vat_gbp,
         total_inc_vat_gbp = EXCLUDED.total_inc_vat_gbp,
         payment_on_account_gbp = EXCLUDED.payment_on_account_gbp,
         valid_until = EXCLUDED.valid_until,
         sent_at = EXCLUDED.sent_at,
         outcome_at = EXCLUDED.outcome_at,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         pricing_breakdown_json = EXCLUDED.pricing_breakdown_json,
         follow_ups_json = EXCLUDED.follow_ups_json,
         version_history_json = EXCLUDED.version_history_json,
         conflict_decision_json = EXCLUDED.conflict_decision_json,
         custom_fields_json = EXCLUDED.custom_fields_json,
         profile_json = EXCLUDED.profile_json,
         payment_on_account_pence = EXCLUDED.payment_on_account_pence,
         payment_on_account_required = EXCLUDED.payment_on_account_required,
         sent_to_email = EXCLUDED.sent_to_email,
         sent_by_person_id = EXCLUDED.sent_by_person_id,
         last_sent_outbox_id = EXCLUDED.last_sent_outbox_id,
         price_transparency_snapshot_json = EXCLUDED.price_transparency_snapshot_json`,
      [
        ctx.tenantId,
        quote.id,
        quote.reference || quote.id,
        Number(quote.version ?? 1),
        quote.status || 'Draft',
        quote.feeBasis || 'Fixed fee',
        quote.clientType || 'prospect',
        quote.linkedPersonId ?? null,
        quote.linkedOrganisationId ?? null,
        quote.prospectName || null,
        quote.linkedEnquiryId ?? null,
        quote.convertedMatterId ?? null,
        quote.practiceAreaId || null,
        quote.workTypeSubcategoryId ?? null,
        quote.feeEarnerId || null,
        quote.assignedTeamId ?? null,
        Number(quote.feeAmountExVat ?? 0),
        Number(quote.totalIncVat ?? 0),
        poaGbp,
        quote.validUntil || null,
        quote.sentAt ?? null,
        quote.outcomeAt ?? null,
        createdAt,
        updatedAt,
        JSON.stringify(pricingBreakdown),
        JSON.stringify(quote.followUps ?? []),
        JSON.stringify(quote.versionHistory ?? []),
        quote.conflictDecision !== undefined && quote.conflictDecision !== null
          ? JSON.stringify(quote.conflictDecision)
          : null,
        JSON.stringify({}),
        JSON.stringify(normalizedQuoteForProfile),
        poaPenceSql,
        poaRequired,
        normalizedSentToEmail,
        normalizedSentByPersonId,
        normalizedLastSentOutboxId,
        normalizedTransparencySnapshot !== null
          ? JSON.stringify(normalizedTransparencySnapshot)
          : null,
      ],
    );  }

  public async putQuote<T = TenantQuoteRecord>(
    ctx: TenantContext,
    quote: TenantQuoteRecord,
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<T> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertQuoteInTx(tx, ctx, quote);
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
      const res = await tx.query<QuoteRow>(
        `SELECT * FROM quotes WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, quote.id],
      );
      const row = res.rows[0];
      if (!row) {
        throw createIntakeQuoteError('QUOTE_WRITE_ERROR', 'Failed to read saved quote.');
      }
      this.assertRowTenant(ctx, row.tenant_id, 'quotes.putQuote');
      return mapRowToQuote(row) as unknown as T;
    });
  }

  public async putQuotes(
    ctx: TenantContext,
    quotes: readonly TenantQuoteRecord[],
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const quote of quotes) {
        await this.upsertQuoteInTx(tx, ctx, quote);
      }
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
    });
  }

  public async getQuoteByIdForUpdateInTx<T = TenantQuoteRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    quoteId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    assertValidPostgresTenantContext(ctx);
    const cleanId = quoteId?.trim();
    if (!cleanId) return null;
    const includeRestricted = Boolean(options?.includeRestricted);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const viewerId = options?.viewerId ?? ctx.actorId;
    const ctePrefix = includeRestricted
      ? ''
      : buildVisibilityCtePrefix({
          scope: 'quote',
          tenantParamIndex: 1,
          viewerParamIndex: 2,
          hasRestrictedAccessExpr: 3,
        });
    const predicate = buildCteQuoteVisibleSql('q');
    const res = includeRestricted
      ? await tx.query<QuoteRow>(
          `SELECT * FROM quotes q WHERE q.tenant_id = $1 AND q.id = $2 FOR UPDATE OF q`,
          [ctx.tenantId, cleanId],
        )
      : await tx.query<QuoteRow>(
          `${ctePrefix}SELECT * FROM quotes q
           WHERE q.tenant_id = $1
             AND q.id = $4
             AND ${predicate}
           FOR UPDATE OF q`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess, cleanId],
        );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    this.assertRowTenant(ctx, row.tenant_id, 'quotes.getQuoteByIdForUpdateInTx');
    return mapRowToQuote(row) as unknown as T;
  }

  public async getQuoteById<T = TenantQuoteRecord>(
    ctx: TenantContext,
    quoteId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'quote',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      const predicate = buildCteQuoteVisibleSql('q');
      const res = includeRestricted
        ? await tx.query<QuoteRow>(
            `SELECT * FROM quotes q WHERE q.tenant_id = $1 AND q.id = $2`,
            [ctx.tenantId, quoteId],
          )
        : await tx.query<QuoteRow>(
            `${ctePrefix}SELECT * FROM quotes q
             WHERE q.tenant_id = $1
               AND q.id = $4
               AND ${predicate}`,
            [ctx.tenantId, viewerId, hasRestrictedMatterAccess, quoteId],
          );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'quotes.getQuoteById');
      return mapRowToQuote(row) as unknown as T;
    });
  }

  private buildVisibleQuotesWhereSql(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      effectiveOpenTodayYmd?: string;
      effectiveClosedTodayYmd?: string;
      effectiveExpiredTodayYmd?: string;
      supersededInHistoryOnly?: boolean;
      assignedTeamId?: string;
      assignedTeamIds?: readonly string[];
      requireAssignedTeam?: boolean;
      feeEarnerId?: string;
      createdOrPreparedById?: string;
      practiceAreaId?: string;
      feeBasis?: string;
      urgencyId?: string;
      channelId?: string;
      validUntilFrom?: string;
      validUntilTo?: string;
      followUpDue?: {
        readonly mode: 'overdue' | 'today' | 'this_week';
        readonly todayYmd: string;
        readonly weekEndYmd: string;
      };
      sourceEnquiryId?: string;
      convertedMatterId?: string;
      linkedPersonId?: string;
      linkedOrganisationId?: string;
      query?: string;
      excludeIds?: readonly string[];
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      omitVisibilityParams?: boolean;
    },
  ): { readonly ctePrefix: string; readonly whereSql: string; readonly params: unknown[] } {
    const includeRestricted = Boolean(options?.includeRestricted);
    const omitVisibilityParams = Boolean(options?.omitVisibilityParams);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const params: unknown[] =
      includeRestricted || omitVisibilityParams
        ? [ctx.tenantId]
        : [ctx.tenantId, viewerId, hasRestrictedMatterAccess];
    const ctePrefix =
      includeRestricted || omitVisibilityParams
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'quote',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
    const clauses: string[] = ['q.tenant_id = $1'];
    if (!includeRestricted) {
      clauses.push(buildCteQuoteVisibleSql('q'));
    }
    if (options?.status) {
      params.push(options.status);
      clauses.push(`q.status = $${params.length}`);
    }
    if (options?.effectiveOpenTodayYmd) {
      params.push(options.effectiveOpenTodayYmd);
      clauses.push(
        `q.status IN ('Sent', 'Follow-up due') AND (q.valid_until IS NULL OR q.valid_until = '' OR q.valid_until >= $${params.length})`,
      );
    } else if (options?.effectiveClosedTodayYmd) {
      params.push(options.effectiveClosedTodayYmd);
      clauses.push(
        `(q.status IN ('Accepted', 'Declined', 'Expired', 'Superseded') OR (q.status IN ('Sent', 'Follow-up due') AND q.valid_until IS NOT NULL AND q.valid_until <> '' AND q.valid_until < $${params.length}))`,
      );
    } else if (options?.effectiveExpiredTodayYmd) {
      params.push(options.effectiveExpiredTodayYmd);
      clauses.push(
        `(q.status = 'Expired' OR (q.status IN ('Sent', 'Follow-up due') AND q.valid_until IS NOT NULL AND q.valid_until <> '' AND q.valid_until < $${params.length}))`,
      );
    } else if (options?.supersededInHistoryOnly) {
      clauses.push(
        `(q.status = 'Superseded' OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(q.version_history_json, '[]'::jsonb)) vh WHERE vh->>'status' = 'Superseded'))`,
      );
    }
    const statuses = Array.from(new Set((options?.statuses ?? []).filter(Boolean)));
    if (statuses.length > 0) {
      params.push(statuses);
      clauses.push(`q.status = ANY($${params.length}::text[])`);
    }
    const excludeStatuses = Array.from(
      new Set((options?.excludeStatuses ?? []).filter(Boolean)),
    );
    if (excludeStatuses.length > 0) {
      params.push(excludeStatuses);
      clauses.push(`q.status <> ALL($${params.length}::text[])`);
    }
    if (options?.assignedTeamId) {
      params.push(options.assignedTeamId);
      clauses.push(`q.assigned_team_id = $${params.length}`);
    }
    const assignedTeamIds = Array.from(
      new Set((options?.assignedTeamIds ?? []).map((x) => x.trim()).filter(Boolean)),
    );
    if (assignedTeamIds.length > 0) {
      params.push(assignedTeamIds);
      clauses.push(`q.assigned_team_id = ANY($${params.length}::text[])`);
    } else if (options?.requireAssignedTeam) {
      clauses.push(`q.assigned_team_id IS NOT NULL AND q.assigned_team_id <> ''`);
    }
    if (options?.feeEarnerId?.trim()) {
      params.push(options.feeEarnerId.trim());
      clauses.push(`q.prepared_by_id = $${params.length}`);
    }
    if (options?.createdOrPreparedById?.trim()) {
      params.push(options.createdOrPreparedById.trim());
      const cIdx = params.length;
      clauses.push(
        `(q.prepared_by_id = $${cIdx} OR q.profile_json->>'createdById' = $${cIdx})`,
      );
    }
    if (options?.practiceAreaId?.trim()) {
      params.push(options.practiceAreaId.trim());
      clauses.push(`q.practice_area_id = $${params.length}`);
    }
    if (options?.feeBasis?.trim()) {
      params.push(options.feeBasis.trim());
      clauses.push(`q.fee_basis = $${params.length}`);
    }
    if (options?.urgencyId?.trim()) {
      params.push(options.urgencyId.trim());
      clauses.push(
        `EXISTS (SELECT 1 FROM enquiries le WHERE le.tenant_id = q.tenant_id AND le.id = q.source_enquiry_id AND le.urgency_id = $${params.length})`,
      );
    }
    if (options?.channelId?.trim()) {
      params.push(options.channelId.trim());
      clauses.push(
        `EXISTS (SELECT 1 FROM enquiries le WHERE le.tenant_id = q.tenant_id AND le.id = q.source_enquiry_id AND le.channel_id = $${params.length})`,
      );
    }
    if (options?.validUntilFrom?.trim()) {
      params.push(options.validUntilFrom.trim());
      clauses.push(`q.valid_until >= $${params.length}`);
    }
    if (options?.validUntilTo?.trim()) {
      params.push(options.validUntilTo.trim());
      clauses.push(`q.valid_until <= $${params.length}`);
    }
    if (options?.followUpDue) {
      const f = options.followUpDue;
      clauses.push(
        `NULLIF(COALESCE(q.profile_json->>'nextFollowUpDate', ''), '') IS NOT NULL`,
      );
      if (f.mode === 'overdue') {
        params.push(f.todayYmd);
        clauses.push(`(q.profile_json->>'nextFollowUpDate') < $${params.length}`);
      } else if (f.mode === 'today') {
        params.push(f.todayYmd);
        clauses.push(`substring(q.profile_json->>'nextFollowUpDate' from 1 for 10) = $${params.length}`);
      } else if (f.mode === 'this_week') {
        params.push(f.todayYmd, f.weekEndYmd);
        clauses.push(
          `substring(q.profile_json->>'nextFollowUpDate' from 1 for 10) >= $${params.length - 1} AND substring(q.profile_json->>'nextFollowUpDate' from 1 for 10) <= $${params.length}`,
        );
      }
    }
    if (options?.sourceEnquiryId) {
      params.push(options.sourceEnquiryId);
      clauses.push(`q.source_enquiry_id = $${params.length}`);
    }
    if (options?.convertedMatterId?.trim()) {
      params.push(options.convertedMatterId.trim());
      clauses.push(`q.converted_matter_id = $${params.length}`);
    }
    if (options?.linkedPersonId?.trim()) {
      params.push(options.linkedPersonId.trim());
      clauses.push(`q.client_person_id = $${params.length}`);
    }
    if (options?.linkedOrganisationId?.trim()) {
      params.push(options.linkedOrganisationId.trim());
      clauses.push(`q.client_organisation_id = $${params.length}`);
    }
    const excludeIds = Array.from(
      new Set((options?.excludeIds ?? []).map((id) => id?.trim()).filter(Boolean) as string[]),
    );
    if (excludeIds.length > 0) {
      params.push(excludeIds);
      clauses.push(`q.id <> ALL($${params.length}::text[])`);
    }
    const cleanQuery = options?.query?.trim().toLowerCase() ?? '';
    if (cleanQuery) {
      params.push(`%${cleanQuery.replace(/[\\%_]/g, '\\$&')}%`);
      const pat = `$${params.length}`;
      clauses.push(
        `(
           lower(COALESCE(q.id, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.quote_reference, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.prospect_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.profile_json->>'prospectOrganisationName', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.profile_json->>'prospectEmail', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.profile_json->>'prospectPhone', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.pricing_breakdown_json->>'scope', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(q.source_enquiry_id, '')) LIKE ${pat} ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM public.people cp
             WHERE cp.tenant_id = q.tenant_id AND cp.id = q.client_person_id
               AND (
                 lower(COALESCE(cp.first_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(cp.surname, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(trim(concat_ws(' ', NULLIF(cp.first_name, ''), NULLIF(cp.surname, '')))) LIKE ${pat} ESCAPE '\\'
               )
           )
           OR EXISTS (
             SELECT 1 FROM public.organisations co
             WHERE co.tenant_id = q.tenant_id AND co.id = q.client_organisation_id
               AND (
                 lower(COALESCE(co.legal_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(co.trading_name, '')) LIKE ${pat} ESCAPE '\\'
               )
           )
           OR EXISTS (
             SELECT 1 FROM public.enquiries le
             WHERE le.tenant_id = q.tenant_id AND le.id = q.source_enquiry_id
               AND (
                 lower(COALESCE(le.reference, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(le.first_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(le.last_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(trim(concat_ws(' ', NULLIF(le.first_name, ''), NULLIF(le.last_name, '')))) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(le.calling_on_behalf_of, '')) LIKE ${pat} ESCAPE '\\'
               )
           )
         )`,
      );
    }
    return { ctePrefix, whereSql: clauses.join(' AND '), params };
  }

  public async listVisibleQuotes<T = TenantQuoteRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      sourceEnquiryId?: string;
      convertedMatterId?: string;
      linkedPersonId?: string;
      linkedOrganisationId?: string;
      query?: string;
      excludeIds?: readonly string[];
      limit?: number;
      offset?: number;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T[]> {
    const { ctePrefix, whereSql, params } = this.buildVisibleQuotesWhereSql(
      ctx,
      viewerId,
      options,
    );
    return this.withTenantReadTransaction(ctx, async (tx) => {
      let sql = `${ctePrefix}SELECT * FROM quotes q
         WHERE ${whereSql}
         ORDER BY q.created_at DESC, q.id ASC`;
      if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
        params.push(Math.max(1, Math.min(500, Math.floor(options.limit))));
        sql += ` LIMIT $${params.length}`;
      }
      if (typeof options?.offset === 'number' && Number.isFinite(options.offset)) {
        params.push(Math.max(0, Math.floor(options.offset)));
        sql += ` OFFSET $${params.length}`;
      }

      const res = await tx.query<QuoteRow>(sql, params);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'quotes.listVisibleQuotes');
        return mapRowToQuote(row) as unknown as T;
      });
    });
  }

  /**
   * Loads a bounded page of visible quotes plus total SQL match count (`R702`).
   */
  public async listVisibleQuotesPageWithCount<T = TenantQuoteRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statuses?: readonly string[];
      excludeStatuses?: readonly string[];
      effectiveOpenTodayYmd?: string;
      effectiveClosedTodayYmd?: string;
      effectiveExpiredTodayYmd?: string;
      supersededInHistoryOnly?: boolean;
      assignedTeamId?: string;
      assignedTeamIds?: readonly string[];
      requireAssignedTeam?: boolean;
      feeEarnerId?: string;
      createdOrPreparedById?: string;
      practiceAreaId?: string;
      feeBasis?: string;
      urgencyId?: string;
      channelId?: string;
      validUntilFrom?: string;
      validUntilTo?: string;
      followUpDue?: {
        readonly mode: 'overdue' | 'today' | 'this_week';
        readonly todayYmd: string;
        readonly weekEndYmd: string;
      };
      query?: string;
      excludeIds?: readonly string[];
      limit?: number;
      offset?: number;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<{
    readonly items: T[];
    readonly totalCount: number;
    readonly effectivePage: number;
  }> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 100;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const { ctePrefix, whereSql, params } = this.buildVisibleQuotesWhereSql(
      ctx,
      viewerId,
      options,
    );
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt FROM quotes q WHERE ${whereSql}`,
        params,
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
      const effectivePage =
        totalCount === 0
          ? 1
          : Math.min(Math.floor(offset / limit) + 1, totalPages);
      const effectiveOffset =
        totalCount > 0 && offset >= totalCount
          ? (totalPages - 1) * limit
          : offset;
      const pageParams = [...params, limit, effectiveOffset];
      const res = await tx.query<QuoteRow>(
        `${ctePrefix}SELECT * FROM quotes q
         WHERE ${whereSql}
         ORDER BY q.created_at DESC, q.id ASC
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const items = res.rows.map((row) => {
        this.assertRowTenant(
          ctx,
          row.tenant_id,
          'quotes.listVisibleQuotesPageWithCount',
        );
        return mapRowToQuote(row) as unknown as T;
      });
      return { items, totalCount, effectivePage };
    });
  }

  /**
   * Unified `UNION ALL` SQL paging over visible enquiries and quotes (`R720`, `R722`, `R729`).
   * Runs one combined `COUNT(*)`, one shared `ORDER BY`, and one `LIMIT`/`OFFSET` across both tables.
   */
  public async listVisibleIntakeQueuePageWithCount<
    TEnquiry = TenantEnquiryRecord,
    TQuote = TenantQuoteRecord,
  >(
    ctx: TenantContext,
    viewerId: string,
    options: {
      includeEnquiries: boolean;
      includeQuotes: boolean;
      enquiryOptions?: Omit<
        NonNullable<
          Parameters<TenantIntakeQuoteRepository['buildVisibleEnquiriesWhereSql']>[2]
        >,
        'includeRestricted'
      >;
      quoteOptions?: Omit<
        NonNullable<
          Parameters<TenantIntakeQuoteRepository['buildVisibleQuotesWhereSql']>[2]
        >,
        'includeRestricted' | 'omitVisibilityParams'
      >;
      todayYmd: string;
      emergencyUrgencyIds?: readonly string[];
      urgentUrgencyIds?: readonly string[];
      standardUrgencyIds?: readonly string[];
      sortBy?: 'urgency' | 'status' | 'receivedAt';
      sortDir?: 'asc' | 'desc';
      limit?: number;
      offset?: number;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<{
    readonly orderedQueueItems: ReadonlyArray<{
      readonly kind: 'enquiry' | 'quote';
      readonly id: string;
    }>;
    readonly enquiries: TEnquiry[];
    readonly quotes: TQuote[];
    readonly totalCount: number;
    readonly enquiriesTotalCount: number;
    readonly quotesTotalCount: number;
    readonly effectivePage: number;
  }> {
    if (!options.includeEnquiries && !options.includeQuotes) {
      return {
        orderedQueueItems: [],
        enquiries: [],
        quotes: [],
        totalCount: 0,
        enquiriesTotalCount: 0,
        quotesTotalCount: 0,
        effectivePage: 1,
      };
    }

    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const limit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 100;
    const offset =
      typeof options.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const dirSql = options.sortDir === 'desc' ? 'DESC' : 'ASC';

    const branches: string[] = [];
    const combinedParams: unknown[] = [];

    if (options.includeEnquiries) {
      const enqBuilt = this.buildVisibleEnquiriesWhereSql(ctx, viewerId, {
        ...options.enquiryOptions,
        includeRestricted: false,
        hasRestrictedMatterAccess,
      });
      const baseCount = combinedParams.length;
      const emergencyIds = Array.from(
        new Set((options.emergencyUrgencyIds ?? []).filter(Boolean)),
      );
      const urgentIds = Array.from(
        new Set((options.urgentUrgencyIds ?? []).filter(Boolean)),
      );
      const standardIds = Array.from(
        new Set((options.standardUrgencyIds ?? []).filter(Boolean)),
      );
      const emIdx = `$${enqBuilt.params.length + 1}`;
      const urgIdx = `$${enqBuilt.params.length + 2}`;
      const stdIdx = `$${enqBuilt.params.length + 3}`;
      const branchSql = `
        SELECT
          'enquiry'::text AS kind,
          e.id AS id,
          COALESCE(e.received_at, e.created_at) AS sort_ts,
          CASE WHEN (e.urgency_id = ANY(${emIdx}::text[]) OR e.urgency_id = ANY(${urgIdx}::text[])) THEN 1 ELSE 3 END AS default_tier,
          CASE WHEN e.urgency_id = ANY(${emIdx}::text[]) THEN 0 WHEN e.urgency_id = ANY(${urgIdx}::text[]) THEN 1 ELSE 99 END AS emergency_sub,
          NULL::text AS follow_up_key,
          CASE WHEN e.urgency_id = ANY(${emIdx}::text[]) THEN 0 WHEN e.urgency_id = ANY(${urgIdx}::text[]) THEN 1 WHEN e.urgency_id = ANY(${stdIdx}::text[]) THEN 2 ELSE 3 END AS urgency_rank,
          CASE e.status
            WHEN 'New' THEN 1
            WHEN 'Assigned' THEN 3
            WHEN 'In contact' THEN 5
            WHEN 'Draft' THEN 6
            WHEN 'Converted' THEN 8
            WHEN 'Declined' THEN 9
            WHEN 'Referred out' THEN 10
            WHEN 'No response' THEN 11
            ELSE 99
          END AS status_rank
        FROM public.enquiries e
        WHERE ${enqBuilt.whereSql}`;
      branches.push(rebaseSqlParams(branchSql, baseCount));
      combinedParams.push(...enqBuilt.params, emergencyIds, urgentIds, standardIds);
    }

    if (options.includeQuotes) {
      const quoteBuilt = this.buildVisibleQuotesWhereSql(ctx, viewerId, {
        ...options.quoteOptions,
        includeRestricted: false,
        hasRestrictedMatterAccess,
        omitVisibilityParams: options.includeEnquiries,
      });
      const baseCount = combinedParams.length;
      const dayIdx = `$${quoteBuilt.params.length + 1}`;
      const effStatusSql = `CASE WHEN q.status IN ('Sent', 'Follow-up due') AND q.valid_until IS NOT NULL AND q.valid_until <> '' AND q.valid_until < ${dayIdx} THEN 'Expired' ELSE q.status END`;
      const overdueFollowUpSql = `(
        (q.status IN ('Sent', 'Follow-up due') AND (q.valid_until IS NULL OR q.valid_until = '' OR q.valid_until >= ${dayIdx}))
        AND (
          (NULLIF(COALESCE(q.profile_json->>'nextFollowUpDate', ''), '') IS NOT NULL AND (
            (q.profile_json->>'nextFollowUpDate') < ${dayIdx}
            OR (q.status = 'Follow-up due' AND (q.profile_json->>'nextFollowUpDate') <= ${dayIdx})
          ))
          OR (NULLIF(COALESCE(q.profile_json->>'nextFollowUpDate', ''), '') IS NULL AND q.status = 'Follow-up due')
        )
      )`;
      const branchSql = `
        SELECT
          'quote'::text AS kind,
          q.id AS id,
          q.created_at AS sort_ts,
          CASE WHEN ${overdueFollowUpSql} THEN 2 ELSE 3 END AS default_tier,
          99 AS emergency_sub,
          CASE WHEN ${overdueFollowUpSql} THEN COALESCE(NULLIF(q.profile_json->>'nextFollowUpDate', ''), '0000-00-00') ELSE NULL END AS follow_up_key,
          2 AS urgency_rank,
          CASE (${effStatusSql})
            WHEN 'Follow-up due' THEN 2
            WHEN 'Sent' THEN 4
            WHEN 'Draft' THEN 6
            WHEN 'Accepted' THEN 7
            WHEN 'Declined' THEN 9
            WHEN 'Expired' THEN 12
            WHEN 'Superseded' THEN 13
            ELSE 99
          END AS status_rank
        FROM public.quotes q
        WHERE ${quoteBuilt.whereSql}`;
      branches.push(rebaseSqlParams(branchSql, baseCount));
      combinedParams.push(...quoteBuilt.params, options.todayYmd);
    }

    const unionSql = branches.join('\nUNION ALL\n');
    const queueCteDefs = buildVisibilityCteDefinitions({
      scope: 'quote',
      tenantParamIndex: 1,
      viewerParamIndex: 2,
      hasRestrictedAccessExpr: 3,
    });
    const orderBySql =
      options.sortBy === 'urgency'
        ? `u.urgency_rank ${dirSql}, u.sort_ts ASC, u.kind ASC, u.id ASC`
        : options.sortBy === 'status'
          ? `u.status_rank ${dirSql}, u.sort_ts ASC, u.kind ASC, u.id ASC`
          : options.sortBy === 'receivedAt'
            ? `u.sort_ts ${dirSql}, u.kind ASC, u.id ASC`
            : `u.default_tier ASC, u.emergency_sub ASC, u.follow_up_key ASC NULLS LAST, u.sort_ts ASC, u.kind ASC, u.id ASC`;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{
        total_count: number;
        enquiries_count: number;
        quotes_count: number;
      }>(
        `WITH ${queueCteDefs},
         combined AS (${unionSql})
         SELECT
           COUNT(*)::int AS total_count,
           COUNT(*) FILTER (WHERE kind = 'enquiry')::int AS enquiries_count,
           COUNT(*) FILTER (WHERE kind = 'quote')::int AS quotes_count
         FROM combined`,
        combinedParams,
      );
      const totalCount = Number(countRes.rows[0]?.total_count ?? 0);
      const enquiriesTotalCount = Number(countRes.rows[0]?.enquiries_count ?? 0);
      const quotesTotalCount = Number(countRes.rows[0]?.quotes_count ?? 0);
      const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
      const effectivePage =
        totalCount === 0
          ? 1
          : Math.min(Math.floor(offset / limit) + 1, totalPages);
      const effectiveOffset =
        totalCount > 0 && offset >= totalCount
          ? (totalPages - 1) * limit
          : offset;

      const pageParams = [...combinedParams, limit, effectiveOffset];
      const pageRes = await tx.query<{ kind: 'enquiry' | 'quote'; id: string }>(
        `WITH ${queueCteDefs},
         combined AS (${unionSql})
         SELECT u.kind, u.id
         FROM combined u
         ORDER BY ${orderBySql}
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const orderedQueueItems = pageRes.rows.map((r) => ({
        kind: r.kind,
        id: r.id,
      }));
      const pageEnqIds = orderedQueueItems
        .filter((r) => r.kind === 'enquiry')
        .map((r) => r.id);
      const pageQuoteIds = orderedQueueItems
        .filter((r) => r.kind === 'quote')
        .map((r) => r.id);

      let enquiries: TEnquiry[] = [];
      let quotes: TQuote[] = [];

      if (pageEnqIds.length > 0) {
        const enqRowsRes = await tx.query<EnquiryRow>(
          `SELECT * FROM public.enquiries WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, pageEnqIds],
        );
        const mappedEnquiries = enqRowsRes.rows.map((row) => {
          this.assertRowTenant(
            ctx,
            row.tenant_id,
            'intakeQueue.listVisibleIntakeQueuePageWithCount.enquiries',
          );
          return mapRowToEnquiry(row);
        });
        const cleanEnquiries = await this.sanitizeEnquiriesForViewerInTx(
          tx,
          ctx,
          mappedEnquiries,
          { viewerId, hasRestrictedMatterAccess },
        );
        const byId = new Map<string, TEnquiry>();
        for (const clean of cleanEnquiries) {
          byId.set(clean.id, clean as unknown as TEnquiry);
        }
        enquiries = pageEnqIds
          .map((id) => byId.get(id))
          .filter((item): item is TEnquiry => Boolean(item));
      }

      if (pageQuoteIds.length > 0) {
        const quoteRowsRes = await tx.query<QuoteRow>(
          `SELECT * FROM public.quotes WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, pageQuoteIds],
        );
        const byId = new Map<string, TQuote>();
        for (const row of quoteRowsRes.rows) {
          this.assertRowTenant(
            ctx,
            row.tenant_id,
            'intakeQueue.listVisibleIntakeQueuePageWithCount.quotes',
          );
          byId.set(row.id, mapRowToQuote(row) as unknown as TQuote);
        }
        quotes = pageQuoteIds
          .map((id) => byId.get(id))
          .filter((item): item is TQuote => Boolean(item));
      }

      return {
        orderedQueueItems,
        enquiries,
        quotes,
        totalCount,
        enquiriesTotalCount,
        quotesTotalCount,
        effectivePage,
      };
    });
  }

  public async listAllQuotesUnfiltered<T = TenantQuoteRecord>(
    ctx: TenantContext,
  ): Promise<T[]> {
    return (await this.listVisibleQuotes(ctx, ctx.actorId, {
      includeRestricted: true,
    })) as unknown as T[];
  }

  /**
   * Loads open quotes (`Sent` or `Follow-up due`) whose `valid_until` date is strictly
   * before `localDateYmd` for unattended lifecycle expiry (`quote-expiry` job, R663).
   */
  public async listOverdueQuotesForLifecycleSweep<T = TenantQuoteRecord>(
    ctx: TenantContext,
    localDateYmd: string,
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<QuoteRow>(
        `SELECT * FROM quotes q
         WHERE q.tenant_id = $1
           AND q.status IN ('Sent', 'Follow-up due')
           AND q.valid_until IS NOT NULL
           AND q.valid_until <> ''
           AND q.valid_until < $2
         ORDER BY q.id ASC`,
        [ctx.tenantId, localDateYmd],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(
          ctx,
          row.tenant_id,
          'quotes.listOverdueQuotesForLifecycleSweep',
        );
        return mapRowToQuote(row) as unknown as T;
      });
    });
  }

  /**
   * Atomically locks and expires a single quote only if it is still open (`Sent` or
   * `Follow-up due`) with `valid_until < localDate` (`R675`). Uses `FOR UPDATE SKIP LOCKED`
   * so concurrent status changes or another worker never get overwritten or stall the sweep.
   */
  public async expireQuoteIfOverdue<
    T extends { status: string; timeline?: unknown[]; updatedAt?: string } = TenantQuoteRecord,
  >(
    ctx: TenantContext,
    quoteId: string,
    options: {
      readonly localDate: string;
      readonly applyTransition: (quote: T) => {
        readonly shouldPersist: boolean;
        readonly previousStatus: string;
      };
      readonly onPersistedInTx?: (
        expiredQuote: T,
        previousStatus: string,
        tx: TenantSqlClient,
      ) => Promise<void>;
    },
  ): Promise<{ expired: boolean; previousStatus: string | null; quote: T | null }> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<QuoteRow>(
        `SELECT * FROM quotes q
         WHERE q.tenant_id = $1
           AND q.id = $2
           AND q.status IN ('Sent', 'Follow-up due')
           AND NULLIF(q.valid_until, '') IS NOT NULL
           AND q.valid_until < $3
         FOR UPDATE SKIP LOCKED`,
        [ctx.tenantId, quoteId, options.localDate],
      );
      if (res.rows.length === 0) {
        return { expired: false, previousStatus: null, quote: null };
      }
      const row = res.rows[0]!;
      this.assertRowTenant(
        ctx,
        row.tenant_id,
        'quotes.expireQuoteIfOverdue',
      );
      const freshQuote = mapRowToQuote(row) as unknown as T;
      const { shouldPersist, previousStatus } = options.applyTransition(freshQuote);
      if (!shouldPersist) {
        return { expired: false, previousStatus, quote: null };
      }
      await this.upsertQuoteInTx(
        tx,
        ctx,
        freshQuote as unknown as TenantQuoteRecord,
      );
      await options.onPersistedInTx?.(freshQuote, previousStatus, tx);
      return { expired: true, previousStatus, quote: freshQuote };
    });
  }

  // ---------------------------------------------------------------------------
  // S1-02a Scoped Intake & Quote Lookups
  // ---------------------------------------------------------------------------

  public async getQuoteByIdOrReference<T = TenantQuoteRecord>(
    ctx: TenantContext,
    idOrReference: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    if (!idOrReference?.trim()) return null;
    const key = idOrReference.trim();
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'quote',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      const predicate = buildCteQuoteVisibleSql('q');
      const res = includeRestricted
        ? await tx.query<QuoteRow>(
            `SELECT * FROM quotes q WHERE q.tenant_id = $1 AND (q.id = $2 OR q.quote_reference = $2) LIMIT 1`,
            [ctx.tenantId, key],
          )
        : await tx.query<QuoteRow>(
            `${ctePrefix}SELECT * FROM quotes q
             WHERE q.tenant_id = $1
               AND (q.id = $4 OR q.quote_reference = $4)
               AND ${predicate}
             LIMIT 1`,
            [ctx.tenantId, viewerId, hasRestrictedMatterAccess, key],
          );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'quotes.getQuoteByIdOrReference');
      return mapRowToQuote(row) as unknown as T;
    });
  }

  public async listEnquiryTargetRefsByIds(
    ctx: TenantContext,
    enquiryIds: readonly string[],
    tx?: TenantSqlClient,
  ): Promise<EnquiryBarrierTargetRef[]> {
    const cleanIds = Array.from(
      new Set(enquiryIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    const run = async (sqlTx: TenantSqlClient): Promise<EnquiryBarrierTargetRef[]> => {
      const res = await sqlTx.query<{
        id: string;
        tenant_id: string;
        status: string;
        created_by_id: string | null;
        taken_by_id: string | null;
        converted_matter_id: string | null;
        linked_person_id: string | null;
        referrer_person_id: string | null;
        linked_organisation_id: string | null;
      }>(
        `SELECT id, tenant_id, status, created_by_id, taken_by_id,
                converted_matter_id, linked_person_id, referrer_person_id, linked_organisation_id
           FROM public.enquiries
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
          ORDER BY id ASC`,
        [ctx.tenantId, cleanIds],
      );
      return res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'enquiries.listEnquiryTargetRefsByIds');
        return {
          id: r.id,
          status: r.status,
          ...(r.created_by_id ? { createdById: r.created_by_id } : {}),
          ...(r.taken_by_id ? { takenById: r.taken_by_id } : {}),
          ...(r.converted_matter_id ? { convertedMatterId: r.converted_matter_id } : {}),
          ...(r.linked_person_id ? { linkedPersonId: r.linked_person_id } : {}),
          ...(r.referrer_person_id ? { referrerPersonId: r.referrer_person_id } : {}),
          ...(r.linked_organisation_id ? { linkedOrganisationId: r.linked_organisation_id } : {}),
        };
      });
    };
    return tx ? run(tx) : this.withTenantReadTransaction(ctx, run);
  }

  public async listQuoteTargetRefsByIds(
    ctx: TenantContext,
    quoteIds: readonly string[],
    tx?: TenantSqlClient,
  ): Promise<QuoteBarrierTargetRef[]> {
    const cleanIds = Array.from(
      new Set(quoteIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    const run = async (sqlTx: TenantSqlClient): Promise<QuoteBarrierTargetRef[]> => {
      const res = await sqlTx.query<{
        id: string;
        tenant_id: string;
        converted_matter_id: string | null;
        source_enquiry_id: string | null;
        client_person_id: string | null;
        client_organisation_id: string | null;
      }>(
        `SELECT id, tenant_id, converted_matter_id, source_enquiry_id,
                client_person_id, client_organisation_id
           FROM public.quotes
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
          ORDER BY id ASC`,
        [ctx.tenantId, cleanIds],
      );
      return res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'quotes.listQuoteTargetRefsByIds');
        return {
          id: r.id,
          ...(r.converted_matter_id ? { convertedMatterId: r.converted_matter_id } : {}),
          ...(r.source_enquiry_id ? { linkedEnquiryId: r.source_enquiry_id } : {}),
          ...(r.client_person_id ? { linkedPersonId: r.client_person_id } : {}),
          ...(r.client_organisation_id ? { linkedOrganisationId: r.client_organisation_id } : {}),
        };
      });
    };
    return tx ? run(tx) : this.withTenantReadTransaction(ctx, run);
  }

  public async listEnquiriesByIds<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    enquiryIds: readonly string[],
    options?: {
      includeRestricted?: boolean;
      viewerId?: string;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T[]> {
    const cleanIds = Array.from(
      new Set(enquiryIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = (options?.viewerId ?? ctx.actorId ?? '').trim() || '__none__';
      const sqlParams: unknown[] = [ctx.tenantId, cleanIds];
      let ctePrefix = '';
      const whereClauses = ['e.tenant_id = $1', 'e.id = ANY($2::text[])'];
      if (!includeRestricted) {
        sqlParams.push(viewerId, hasRestrictedMatterAccess);
        const vIdx = sqlParams.length - 1;
        const rIdx = sqlParams.length;
        ctePrefix = buildVisibilityCtePrefix({
          scope: 'enquiry',
          tenantParamIndex: 1,
          viewerParamIndex: vIdx,
          hasRestrictedAccessExpr: rIdx,
        });
        whereClauses.push(buildCteEnquiryVisibleSql('e'));
      }
      const res = await tx.query<EnquiryRow>(
        `${ctePrefix}SELECT * FROM enquiries e
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY e.id ASC`,
        sqlParams,
      );
      const mappedEnquiries = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.listEnquiriesByIds');
        return mapRowToEnquiry(row);
      });
      return (await this.sanitizeEnquiriesForViewerInTx(tx, ctx, mappedEnquiries, {
        viewerId,
        hasRestrictedMatterAccess,
        includeAll: includeRestricted,
      })) as unknown as T[];
    });
  }

  public async listQuotesByIds<T = TenantQuoteRecord>(
    ctx: TenantContext,
    quoteIds: readonly string[],
    options?: {
      includeRestricted?: boolean;
      viewerId?: string;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T[]> {
    const cleanIds = Array.from(
      new Set(quoteIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = (options?.viewerId ?? ctx.actorId ?? '').trim() || '__none__';
      const sqlParams: unknown[] = [ctx.tenantId, cleanIds];
      let ctePrefix = '';
      const whereClauses = ['q.tenant_id = $1', 'q.id = ANY($2::text[])'];
      if (!includeRestricted) {
        sqlParams.push(viewerId, hasRestrictedMatterAccess);
        const vIdx = sqlParams.length - 1;
        const rIdx = sqlParams.length;
        ctePrefix = buildVisibilityCtePrefix({
          scope: 'quote',
          tenantParamIndex: 1,
          viewerParamIndex: vIdx,
          hasRestrictedAccessExpr: rIdx,
        });
        whereClauses.push(buildCteQuoteVisibleSql('q'));
      }
      const res = await tx.query<QuoteRow>(
        `${ctePrefix}SELECT * FROM quotes q
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY q.id ASC`,
        sqlParams,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'quotes.listQuotesByIds');
        return mapRowToQuote(row) as unknown as T;
      });
    });
  }

  public async listEnquiriesForOwnerOrMatters<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    filter: {
      readonly ownerPersonId?: string;
      readonly matterIds?: readonly string[];
      readonly clientPersonIds?: readonly string[];
      readonly clientOrgIds?: readonly string[];
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const orClauses: string[] = [];
      const params: unknown[] = [ctx.tenantId];
      if (filter.ownerPersonId?.trim()) {
        params.push(filter.ownerPersonId.trim());
        const idx = params.length;
        orClauses.push(
          `(e.assigned_to_id = $${idx} OR e.taken_by_id = $${idx} OR e.created_by_id = $${idx} OR e.linked_person_id = $${idx})`,
        );
      }
      const mIds = Array.from(
        new Set((filter.matterIds ?? []).filter(Boolean)),
      );
      if (mIds.length > 0) {
        params.push(mIds);
        orClauses.push(`e.converted_matter_id = ANY($${params.length}::text[])`);
      }
      const pIds = Array.from(
        new Set((filter.clientPersonIds ?? []).filter(Boolean)),
      );
      if (pIds.length > 0) {
        params.push(pIds);
        const idx = params.length;
        orClauses.push(
          `(e.linked_person_id = ANY($${idx}::text[]) OR e.summary_and_notes_json->>'referrerPersonId' = ANY($${idx}::text[]))`,
        );
      }
      const oIds = Array.from(
        new Set((filter.clientOrgIds ?? []).filter(Boolean)),
      );
      if (oIds.length > 0) {
        params.push(oIds);
        orClauses.push(`e.linked_organisation_id = ANY($${params.length}::text[])`);
      }
      if (orClauses.length === 0) return [];
      const res = await tx.query<EnquiryRow>(
        `SELECT * FROM enquiries e
         WHERE e.tenant_id = $1 AND (${orClauses.join(' OR ')})
         ORDER BY e.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(
          ctx,
          row.tenant_id,
          'enquiries.listEnquiriesForOwnerOrMatters',
        );
        return mapRowToEnquiry(row) as unknown as T;
      });
    });
  }

  public async findSqlConflictEnquiryCandidates<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    params: {
      readonly terms?: readonly string[];
      readonly emails?: readonly string[];
      readonly phones?: readonly string[];
      readonly linkedPersonIds?: readonly string[];
      readonly linkedOrganisationIds?: readonly string[];
      readonly excludeEnquiryId?: string | null;
      readonly includeAll?: boolean;
      readonly viewerId?: string;
      readonly hasRestrictedMatterAccess?: boolean;
      readonly limit?: number;
    },
  ): Promise<T[]> {
    const candidateLimit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(1000, Math.floor(params.limit)))
        : 1000;
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const orClauses: string[] = [];
      const scoreParts: string[] = [];
      const sqlParams: unknown[] = [ctx.tenantId];

      const pIds = Array.from(
        new Set((params.linkedPersonIds ?? []).map((x) => x.trim()).filter(Boolean)),
      );
      if (pIds.length > 0) {
        sqlParams.push(pIds);
        const idx = sqlParams.length;
        const pExpr = `(e.linked_person_id = ANY($${idx}::text[]) OR e.referrer_person_id = ANY($${idx}::text[]) OR e.summary_and_notes_json->>'referrerPersonId' = ANY($${idx}::text[]))`;
        orClauses.push(pExpr);
        scoreParts.push(`(CASE WHEN ${pExpr} THEN 100 ELSE 0 END)`);
      }
      const oIds = Array.from(
        new Set((params.linkedOrganisationIds ?? []).map((x) => x.trim()).filter(Boolean)),
      );
      if (oIds.length > 0) {
        sqlParams.push(oIds);
        const idx = sqlParams.length;
        orClauses.push(`e.linked_organisation_id = ANY($${idx}::text[])`);
        scoreParts.push(
          `(CASE WHEN e.linked_organisation_id = ANY($${idx}::text[]) THEN 100 ELSE 0 END)`,
        );
      }
      const emails = Array.from(
        new Set((params.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
      );
      if (emails.length > 0) {
        sqlParams.push(emails);
        const idx = sqlParams.length;
        orClauses.push(`lower(COALESCE(e.email, '')) = ANY($${idx}::text[])`);
        scoreParts.push(
          `(CASE WHEN lower(COALESCE(e.email, '')) = ANY($${idx}::text[]) THEN 80 ELSE 0 END)`,
        );
      }
      const terms = Array.from(
        new Set((params.terms ?? []).map((t) => t.trim()).filter((t) => t.length >= 2)),
      );
      for (const term of terms) {
        const escaped = term.replace(/[\\%_]/g, '\\$&');
        sqlParams.push(`%${escaped}%`, term);
        const likeIdx = sqlParams.length - 1;
        const trgmIdx = sqlParams.length;
        const enqOtherExpr = `COALESCE(e.summary_and_notes_json->>'otherPartiesNamed', e.profile_json->>'otherPartiesNamed', '')`;
        const enqConcatLower = `lower(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') || ' ' || COALESCE(e.calling_on_behalf_of, '') || ' ' || COALESCE(e.organisation_name, '') || ' ' || ${enqOtherExpr})`;
        orClauses.push(
          `(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') ILIKE $${likeIdx} OR COALESCE(e.calling_on_behalf_of, '') ILIKE $${likeIdx} OR COALESCE(e.organisation_name, '') ILIKE $${likeIdx} OR ${enqOtherExpr} ILIKE $${likeIdx} OR word_similarity($${trgmIdx}, ${enqConcatLower}) >= 0.28 OR word_similarity(${enqConcatLower}, $${trgmIdx}) >= 0.28 OR (length(trim(COALESCE(e.calling_on_behalf_of, ''))) >= 3 AND strpos(lower($${trgmIdx}), lower(trim(COALESCE(e.calling_on_behalf_of, '')))) > 0) OR (length(trim(COALESCE(e.organisation_name, ''))) >= 3 AND strpos(lower($${trgmIdx}), lower(trim(COALESCE(e.organisation_name, '')))) > 0))`,
        );
        scoreParts.push(
          `(CASE WHEN lower(trim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, ''))) = lower($${trgmIdx}) OR lower(trim(COALESCE(e.calling_on_behalf_of, ''))) = lower($${trgmIdx}) OR lower(trim(COALESCE(e.organisation_name, ''))) = lower($${trgmIdx}) THEN 60 WHEN COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '') ILIKE $${likeIdx} OR COALESCE(e.calling_on_behalf_of, '') ILIKE $${likeIdx} OR COALESCE(e.organisation_name, '') ILIKE $${likeIdx} OR ${enqOtherExpr} ILIKE $${likeIdx} THEN 30 ELSE 10 END)`,
        );
      }
      for (const ph of params.phones ?? []) {
        const digits = ph.replace(/\D/g, '');
        if (digits.length >= 7) {
          const suffix = digits.slice(-7);
          sqlParams.push(`%${suffix}%`);
          const idx = sqlParams.length;
          const phoneExpr = `regexp_replace(COALESCE(e.phone, ''), '[^0-9]', '', 'g') LIKE $${idx}`;
          orClauses.push(phoneExpr);
          scoreParts.push(`(CASE WHEN ${phoneExpr} THEN 70 ELSE 0 END)`);
        }
      }
      if (orClauses.length === 0) return [];

      const whereClauses: string[] = ['e.tenant_id = $1', `(${orClauses.join(' OR ')})`];
      if (params.excludeEnquiryId?.trim()) {
        sqlParams.push(params.excludeEnquiryId.trim());
        whereClauses.push(`e.id <> $${sqlParams.length}`);
      }
      let ctePrefix = '';
      if (!params.includeAll) {
        sqlParams.push(
          params.viewerId ?? ctx.actorId,
          Boolean(params.hasRestrictedMatterAccess),
        );
        const vIdx = sqlParams.length - 1;
        const rIdx = sqlParams.length;
        ctePrefix = buildVisibilityCtePrefix({
          scope: 'enquiry',
          tenantParamIndex: 1,
          viewerParamIndex: vIdx,
          hasRestrictedAccessExpr: rIdx,
        });
        whereClauses.push(buildCteEnquiryVisibleSql('e'));
      }

      const scoreExpr = scoreParts.length > 0 ? scoreParts.join(' + ') : '0';
      sqlParams.push(candidateLimit);
      const limitIdx = sqlParams.length;
      const res = await tx.query<EnquiryRow>(
        `${ctePrefix}SELECT * FROM enquiries e
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY (${scoreExpr}) DESC, e.received_at DESC, e.id ASC
         LIMIT $${limitIdx}`,
        sqlParams,
      );
      const mappedEnquiries = res.rows.map((row) => {
        this.assertRowTenant(
          ctx,
          row.tenant_id,
          'enquiries.findSqlConflictEnquiryCandidates',
        );
        return mapRowToEnquiry(row);
      });
      return (await this.sanitizeEnquiriesForViewerInTx(tx, ctx, mappedEnquiries, {
        viewerId: params.viewerId ?? ctx.actorId,
        hasRestrictedMatterAccess: Boolean(params.hasRestrictedMatterAccess),
        includeAll: params.includeAll,
      })) as unknown as T[];
    });
  }

  public async listHiddenEnquiryIds(
    ctx: TenantContext,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean; ids?: readonly string[] },
  ): Promise<string[]> {
    const filterIds = options?.ids
      ? Array.from(new Set(options.ids.map((id) => id?.trim()).filter(Boolean) as string[]))
      : null;
    if (filterIds && filterIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const hasRestricted = Boolean(options?.hasRestrictedMatterAccess);
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const hiddenPred = buildCteEnquiryHiddenSql('e');
      const res = filterIds
        ? await tx.query<{ tenant_id: string | null; id: string }>(
            `${ctePrefix}SELECT e.tenant_id, u.id
               FROM unnest($4::text[]) AS u(id)
               LEFT JOIN enquiries e
                 ON e.tenant_id = $1 AND e.id = u.id
              WHERE e.id IS NULL OR ${hiddenPred}
              ORDER BY u.id ASC`,
            [ctx.tenantId, viewerId, hasRestricted, filterIds],
          )
        : await tx.query<{ tenant_id: string | null; id: string }>(
            `${ctePrefix}SELECT e.tenant_id, e.id FROM enquiries e
             WHERE e.tenant_id = $1 AND ${hiddenPred}
             ORDER BY e.id ASC`,
            [ctx.tenantId, viewerId, hasRestricted],
          );
      return res.rows.map((r) => {
        if (r.tenant_id !== null) {
          this.assertRowTenant(ctx, r.tenant_id, 'enquiries.listHiddenEnquiryIds');
        }
        return r.id;
      });
    });
  }

  public async isEnquiryHiddenFromViewer(
    ctx: TenantContext,
    enquiryId: string,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<boolean> {
    const cleanId = enquiryId?.trim();
    if (!cleanId) return false;
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const hasRestricted = Boolean(options?.hasRestrictedMatterAccess);
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const hiddenPred = buildCteEnquiryHiddenSql('e');
      const res = await tx.query<{ is_hidden: boolean }>(
        `${ctePrefix}SELECT EXISTS (
           SELECT 1 FROM enquiries e
           WHERE e.tenant_id = $1 AND e.id = $4 AND ${hiddenPred}
         ) AS is_hidden`,
        [ctx.tenantId, viewerId, hasRestricted, cleanId],
      );
      return Boolean(res.rows[0]?.is_hidden);
    });
  }

  public async listHiddenQuoteIds(
    ctx: TenantContext,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean; ids?: readonly string[] },
  ): Promise<string[]> {
    const filterIds = options?.ids
      ? Array.from(new Set(options.ids.map((id) => id?.trim()).filter(Boolean) as string[]))
      : null;
    if (filterIds && filterIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const hasRestricted = Boolean(options?.hasRestrictedMatterAccess);
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'quote',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const hiddenPred = buildCteQuoteHiddenSql('q');
      const res = filterIds
        ? await tx.query<{ tenant_id: string; id: string }>(
            `${ctePrefix}SELECT q.tenant_id, q.id FROM quotes q
             WHERE q.tenant_id = $1 AND q.id = ANY($4::text[]) AND ${hiddenPred}
             ORDER BY q.id ASC`,
            [ctx.tenantId, viewerId, hasRestricted, filterIds],
          )
        : await tx.query<{ tenant_id: string; id: string }>(
            `${ctePrefix}SELECT q.tenant_id, q.id FROM quotes q
             WHERE q.tenant_id = $1 AND ${hiddenPred}
             ORDER BY q.id ASC`,
            [ctx.tenantId, viewerId, hasRestricted],
          );
      return res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'quotes.listHiddenQuoteIds');
        return r.id;
      });
    });
  }

  public async isQuoteHiddenFromViewerInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    quoteId: string,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<boolean> {
    const cleanId = quoteId?.trim();
    if (!cleanId) return false;
    const hasRestricted = Boolean(options?.hasRestrictedMatterAccess);
    const ctePrefix = buildVisibilityCtePrefix({
      scope: 'quote',
      tenantParamIndex: 1,
      viewerParamIndex: 2,
      hasRestrictedAccessExpr: 3,
    });
    const hiddenPred = buildCteQuoteHiddenSql('q');
    const res = await tx.query<{ is_hidden: boolean }>(
      `${ctePrefix}SELECT EXISTS (
         SELECT 1 FROM quotes q
         WHERE q.tenant_id = $1 AND q.id = $4 AND ${hiddenPred}
       ) AS is_hidden`,
      [ctx.tenantId, viewerId, hasRestricted, cleanId],
    );
    return Boolean(res.rows[0]?.is_hidden);
  }

  public async isQuoteHiddenFromViewer(
    ctx: TenantContext,
    quoteId: string,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<boolean> {
    const cleanId = quoteId?.trim();
    if (!cleanId) return false;
    return this.withTenantReadTransaction(ctx, async (tx) =>
      this.isQuoteHiddenFromViewerInTx(tx, ctx, cleanId, viewerId, options),
    );
  }

  public async deleteQuoteById(
    ctx: TenantContext,
    quoteId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM quotes WHERE tenant_id = $1 AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, quoteId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'quotes.deleteQuoteById');
      }      return res.rowCount > 0;
    });
  }

  public async countAllTenantIntakeQuoteRows(ctx: TenantContext): Promise<{
    enquiries: number;
    quotes: number;
  }> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const [enqRes, qteRes] = await Promise.all([
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM enquiries WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM quotes WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
      ]);
      return {
        enquiries: Number(enqRes.rows[0]?.count ?? 0),
        quotes: Number(qteRes.rows[0]?.count ?? 0),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // S2-04b-1 Bounded Home Enquiry Queries
  // ---------------------------------------------------------------------------

  public async getHomeEnquiryMetrics(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly timeZone: string;
      readonly nowIso: string;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly currentMonthKey: string;
      readonly ownPersonIds: readonly string[];
      readonly relevantPersonIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly myPracticeAreaIds: readonly string[];
      readonly includeGlobalMetrics?: boolean;
      readonly includeDashboardMetrics?: boolean;
      readonly includePersonalQueues?: boolean;
      readonly includeSlaMetrics?: boolean;
      readonly includePartnerMetrics?: boolean;
      readonly includeToDoKeyDates?: boolean;
    },
  ): Promise<HomeEnquiryMetricsResult> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const relevantPersonIds = Array.from(new Set(options.relevantPersonIds.filter(Boolean)));
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));
    const myPracticeAreaIds = Array.from(new Set(options.myPracticeAreaIds.filter(Boolean)));
    const hasNoTeams = myTeamIds.length === 0;
    const includeDashboardMetrics =
      options.includeDashboardMetrics ?? Boolean(options.includeGlobalMetrics);
    const includePersonalQueues =
      options.includePersonalQueues ?? Boolean(options.includeGlobalMetrics);
    const includeSlaMetrics = Boolean(options.includeSlaMetrics);
    const includePartnerMetrics = Boolean(options.includePartnerMetrics);
    const includeToDoKeyDates = Boolean(options.includeToDoKeyDates);
    const computeMonth =
      includeDashboardMetrics || includeSlaMetrics || includePartnerMetrics;
    const computeCallbacks = includeDashboardMetrics || includeSlaMetrics;
    const computeContactLog = includeDashboardMetrics || includeSlaMetrics;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const status = HOME_ENQUIRY_STATUS_SQL;
      const isOpen = HOME_ENQUIRY_OPEN_SQL;
      const firstContactDueAt = HOME_ENQUIRY_FIRST_CONTACT_DUE_AT_SQL;
      const keyDate = HOME_ENQUIRY_KEY_DATE_SQL;
      const nextActionDate = HOME_ENQUIRY_NEXT_ACTION_DATE_SQL;
      const contactLog = HOME_ENQUIRY_CONTACT_LOG_SQL;
      const contactLen = computeContactLog ? `jsonb_array_length(${contactLog})` : '0';
      const localReceivedDate = computeMonth
        ? buildEnquiryLocalReceivedDateSql(4)
        : "''";
      const localFirstDueDate = computeCallbacks
        ? buildEnquiryLocalFirstContactDueDateSql(4)
        : "''";
      const localNextActionDate = computeCallbacks
        ? buildEnquiryLocalNextActionDateSql(4)
        : "''";
      const firstDueOverdue = computeCallbacks
        ? buildEnquiryFirstContactDueOverdueSql(5, 6)
        : 'FALSE';
      const hasDue = computeCallbacks ? HOME_ENQUIRY_HAS_FIRST_CONTACT_DUE_SQL : 'FALSE';
      const keyDate10 = `left(COALESCE(${keyDate}, ''), 10)`;

      const isMyOpen = `(${isOpen} AND e.assigned_to_id = ANY($9::text[]))`;
      const isTeamUnassigned = hasNoTeams
        ? `(${isOpen} AND e.assigned_to_id IS NULL)`
        : `(${isOpen} AND e.assigned_to_id IS NULL AND e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[]))`;
      const isMonth = computeMonth
        ? `(${localReceivedDate} <> '' AND left(${localReceivedDate}, 7) = $8)`
        : 'FALSE';
      const isPartnerScope = includePartnerMetrics
        ? `((${HOME_ENQUIRY_PRACTICE_AREA_ID_SQL} = ANY($12::text[])) OR (e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[])))`
        : 'FALSE';
      const isPersonalKeyDate = includeToDoKeyDates
        ? `(${isOpen} AND ${keyDate} IS NOT NULL AND (e.assigned_to_id = ANY($10::text[]) OR (e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[]))))`
        : 'FALSE';
      const isAllKeyDate = includeToDoKeyDates
        ? `(${isOpen} AND ${keyDate} IS NOT NULL)`
        : 'FALSE';

      const earliestContactExpr = includeSlaMetrics
        ? `CASE WHEN ${contactLen} > 0 THEN (SELECT min(elem->>'at') FROM jsonb_array_elements(${contactLog}) AS elem WHERE jsonb_typeof(elem) = 'object' AND jsonb_typeof(elem->'at') = 'string' AND elem->>'at' <> '') ELSE NULL END`
        : 'NULL::text';

      let baseWhere: string;
      if (computeMonth) {
        baseWhere = `e.tenant_id = $1 AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includePersonalQueues && includeToDoKeyDates) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND (e.assigned_to_id = ANY($9::text[]) OR e.assigned_to_id IS NULL OR ${keyDate} IS NOT NULL) AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includePersonalQueues) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND (e.assigned_to_id = ANY($9::text[]) OR e.assigned_to_id IS NULL) AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includeToDoKeyDates) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND ${keyDate} IS NOT NULL AND ${buildCteEnquiryVisibleSql('e')}`;
      } else {
        baseWhere = `e.tenant_id = $1 AND FALSE`;
      }

      const slaSelect = includeSlaMetrics
        ? `COUNT(*) FILTER (WHERE b._is_open AND b._has_due AND b._earliest_contact IS NULL AND b._first_due_overdue)::int AS "overdueSlaCount",
           COUNT(*) FILTER (WHERE b._has_due AND (b._earliest_contact IS NOT NULL OR b._first_due_overdue))::int AS "slaEvaluatedCount",
           COUNT(*) FILTER (WHERE b._has_due AND b._earliest_contact IS NOT NULL AND b._earliest_contact COLLATE "C" <= b._first_due_text COLLATE "C")::int AS "slaMetCount",`
        : `0::int AS "overdueSlaCount",
           0::int AS "slaEvaluatedCount",
           0::int AS "slaMetCount",`;

      const res = await tx.query<Record<string, number>>(
        `WITH ${cteDefs},
         _p AS (
           SELECT $4::text AS _tz, $5::text AS _now, $6::text AS _today, $7::text AS _tomorrow,
                  $8::text AS _month, $9::text[] AS _own, $10::text[] AS _rel,
                  $11::text[] AS _teams, $12::text[] AS _pas
         ),
         b AS (
           SELECT
             ${status} AS _status,
             ${isOpen} AS _is_open,
             ${contactLen} AS _contact_len,
             ${isMonth} AS _is_month,
             ${isPartnerScope} AS _is_partner,
             ${isMyOpen} AS _is_my_open,
             ${isTeamUnassigned} AS _is_team_unassigned,
             ${isPersonalKeyDate} AS _is_personal_kd,
             ${isAllKeyDate} AS _is_all_kd,
             ${keyDate10} AS _kd10,
             (e.assigned_to_id IS NULL) AS _unassigned,
             (${hasDue}) AS _has_due,
             ${includeSlaMetrics ? `COALESCE(${firstContactDueAt}, '')` : "''::text"} AS _first_due_text,
             (${firstDueOverdue}) AS _first_due_overdue,
             ${localFirstDueDate} AS _local_first_due,
             ${localNextActionDate} AS _local_next_action,
             ${computeCallbacks ? `(COALESCE(${nextActionDate}, '') <> '')` : 'FALSE'} AS _has_next_action,
             ${earliestContactExpr} AS _earliest_contact
           FROM enquiries e
           WHERE ${baseWhere}
         )
         SELECT
           COUNT(*)::int AS "totalCount",
           COUNT(*) FILTER (WHERE b._status = 'Converted')::int AS "totalConvertedCount",
           COUNT(*) FILTER (WHERE b._is_open)::int AS "openCount",
           COUNT(*) FILTER (WHERE b._is_open AND b._unassigned)::int AS "unassignedOpenCount",
           COUNT(*) FILTER (WHERE b._is_open AND NOT b._unassigned AND b._status = 'Assigned')::int AS "awaitingFeCount",
           COUNT(*) FILTER (WHERE b._contact_len >= 3)::int AS "noResponseCount",
           COUNT(*) FILTER (WHERE b._is_my_open)::int AS "myOpenCount",
           COUNT(*) FILTER (WHERE b._is_team_unassigned)::int AS "teamUnassignedOpenCount",
           COUNT(*) FILTER (WHERE b._is_month)::int AS "monthReceivedCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Converted')::int AS "monthConvertedCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._is_open)::int AS "monthOpenCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._status = 'In contact')::int AS "monthInContactCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._is_open AND b._unassigned)::int AS "monthUnassignedCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Declined')::int AS "monthDeclinedCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Referred out')::int AS "monthReferredCount",
           COUNT(*) FILTER (WHERE b._is_month AND b._status = 'No response')::int AS "monthNoResponseCount",
           COUNT(*) FILTER (WHERE b._is_open AND b._contact_len = 0 AND (b._local_first_due = $6 OR b._local_next_action = $6))::int AS "callbacksDueTodayCount",
           COUNT(*) FILTER (WHERE b._is_open AND ((b._has_due AND b._first_due_overdue AND b._contact_len = 0) OR (b._has_next_action AND b._local_next_action <> '' AND b._local_next_action COLLATE "C" < $6 COLLATE "C")))::int AS "overdueCallbacksCount",
           ${slaSelect}
           COUNT(*) FILTER (WHERE b._is_partner AND b._is_month)::int AS "partnerMonthReceivedCount",
           COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._status = 'Converted')::int AS "partnerMonthConvertedCount",
           COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._is_open)::int AS "partnerMonthOpenCount",
           COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._status = 'In contact')::int AS "partnerMonthInContactCount",
           COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._is_open AND b._unassigned)::int AS "partnerMonthUnassignedCount",
           COUNT(*) FILTER (WHERE b._is_personal_kd)::int AS "personalKeyDateTotalCount",
           COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" < $6 COLLATE "C")::int AS "personalKeyDateOverdueCount",
           COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" = $6 COLLATE "C")::int AS "personalKeyDateTodayCount",
           COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" = $7 COLLATE "C")::int AS "personalKeyDateTomorrowCount",
           COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" < $6 COLLATE "C")::int AS "allKeyDateOverdueCount",
           COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" = $6 COLLATE "C")::int AS "allKeyDateTodayCount",
           COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" = $7::text COLLATE "C")::int AS "allKeyDateTomorrowCount"
         FROM b CROSS JOIN _p`,
        [
          ctx.tenantId,
          viewerId,
          hasRestrictedMatterAccess,
          options.timeZone,
          options.nowIso,
          options.todayIso,
          options.tomorrowIso,
          options.currentMonthKey,
          ownPersonIds,
          relevantPersonIds,
          myTeamIds,
          myPracticeAreaIds,
        ],
      );
      const r = res.rows[0] ?? {};
      return {
        totalCount: Number(r.totalCount ?? 0),
        totalConvertedCount: Number(r.totalConvertedCount ?? 0),
        openCount: Number(r.openCount ?? 0),
        unassignedOpenCount: Number(r.unassignedOpenCount ?? 0),
        awaitingFeCount: Number(r.awaitingFeCount ?? 0),
        noResponseCount: Number(r.noResponseCount ?? 0),
        myOpenCount: Number(r.myOpenCount ?? 0),
        teamUnassignedOpenCount: Number(r.teamUnassignedOpenCount ?? 0),
        monthReceivedCount: Number(r.monthReceivedCount ?? 0),
        monthConvertedCount: Number(r.monthConvertedCount ?? 0),
        monthOpenCount: Number(r.monthOpenCount ?? 0),
        monthInContactCount: Number(r.monthInContactCount ?? 0),
        monthUnassignedCount: Number(r.monthUnassignedCount ?? 0),
        monthDeclinedCount: Number(r.monthDeclinedCount ?? 0),
        monthReferredCount: Number(r.monthReferredCount ?? 0),
        monthNoResponseCount: Number(r.monthNoResponseCount ?? 0),
        callbacksDueTodayCount: Number(r.callbacksDueTodayCount ?? 0),
        overdueCallbacksCount: Number(r.overdueCallbacksCount ?? 0),
        overdueSlaCount: Number(r.overdueSlaCount ?? 0),
        slaEvaluatedCount: Number(r.slaEvaluatedCount ?? 0),
        slaMetCount: Number(r.slaMetCount ?? 0),
        partnerMonthReceivedCount: Number(r.partnerMonthReceivedCount ?? 0),
        partnerMonthConvertedCount: Number(r.partnerMonthConvertedCount ?? 0),
        partnerMonthOpenCount: Number(r.partnerMonthOpenCount ?? 0),
        partnerMonthInContactCount: Number(r.partnerMonthInContactCount ?? 0),
        partnerMonthUnassignedCount: Number(r.partnerMonthUnassignedCount ?? 0),
        personalKeyDateTotalCount: Number(r.personalKeyDateTotalCount ?? 0),
        personalKeyDateOverdueCount: Number(r.personalKeyDateOverdueCount ?? 0),
        personalKeyDateTodayCount: Number(r.personalKeyDateTodayCount ?? 0),
        personalKeyDateTomorrowCount: Number(r.personalKeyDateTomorrowCount ?? 0),
        allKeyDateOverdueCount: Number(r.allKeyDateOverdueCount ?? 0),
        allKeyDateTodayCount: Number(r.allKeyDateTodayCount ?? 0),
        allKeyDateTomorrowCount: Number(r.allKeyDateTomorrowCount ?? 0),
      };
    });
  }

  public async listHomeReferralSourcesForMonth(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly timeZone: string;
      readonly currentMonthKey: string;
    },
  ): Promise<HomeReferralSourceChannelRow[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const localReceivedDate = buildEnquiryLocalReceivedDateSql(4);
      const res = await tx.query<{
        channel_id: string;
        cnt: number;
        converted_cnt: number;
        first_seen_rank: number;
      }>(
        `WITH ${cteDefs},
         ordered AS (
           SELECT
             ${HOME_ENQUIRY_CHANNEL_ID_SQL} AS channel_id,
             (${HOME_ENQUIRY_STATUS_SQL} = 'Converted') AS is_converted,
             ROW_NUMBER() OVER (ORDER BY e.received_at DESC, e.id ASC)::int AS rn
           FROM enquiries e
           WHERE e.tenant_id = $1
             AND ${localReceivedDate} <> ''
             AND left(${localReceivedDate}, 7) = $5
             AND ${buildCteEnquiryVisibleSql('e')}
         )
         SELECT
           channel_id,
           COUNT(*)::int AS cnt,
           COUNT(*) FILTER (WHERE is_converted)::int AS converted_cnt,
           MIN(rn)::int AS first_seen_rank
         FROM ordered
         GROUP BY channel_id
         ORDER BY cnt DESC, first_seen_rank ASC`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, options.timeZone, options.currentMonthKey],
      );
      return res.rows.map((r) => ({
        channelId: r.channel_id,
        count: Number(r.cnt ?? 0),
        convertedCount: Number(r.converted_cnt ?? 0),
        firstSeenRank: Number(r.first_seen_rank ?? 0),
      }));
    });
  }

  public async listHomeToDoEnquiriesByBucket<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly scope: 'personal' | 'all';
      readonly relevantPersonIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly limitPerBucket?: number;
    },
  ): Promise<T[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const limitPerBucket = Math.max(1, Math.min(200, Math.floor(options.limitPerBucket ?? 50)));
    const relevantPersonIds = Array.from(new Set(options.relevantPersonIds.filter(Boolean)));
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const params: unknown[] = [
        ctx.tenantId,
        viewerId,
        hasRestrictedMatterAccess,
        options.todayIso,
        options.tomorrowIso,
        limitPerBucket,
      ];
      let scopeClause = 'TRUE';
      if (options.scope === 'personal') {
        params.push(relevantPersonIds);
        const pIdx = params.length;
        params.push(myTeamIds);
        const tIdx = params.length;
        scopeClause = `(e.assigned_to_id = ANY($${pIdx}::text[]) OR (e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($${tIdx}::text[])))`;
      }
      const keyDate = HOME_ENQUIRY_KEY_DATE_SQL;
      const kd10 = `left(${keyDate}, 10)`;
      const urg = `lower(${HOME_ENQUIRY_URGENCY_ID_SQL})`;
      const titleExpr = `(${HOME_ENQUIRY_KEY_DATE_LABEL_SQL} || ' — ' || ${HOME_ENQUIRY_DISPLAY_NAME_SQL})`;

      const res = await tx.query<EnquiryRow>(
        `WITH ${cteDefs},
         _ranked AS (
           SELECT e.*,
             ROW_NUMBER() OVER (
               PARTITION BY CASE
                 WHEN ${kd10} COLLATE "C" < $4 COLLATE "C" THEN 'overdue'
                 WHEN ${kd10} COLLATE "C" = $4 COLLATE "C" THEN 'today'
                 ELSE 'tomorrow'
               END
               ORDER BY ${kd10} COLLATE "C" ASC,
                        (${kd10} COLLATE "C" <= $4 COLLATE "C" OR ${urg} LIKE '%emergency%' OR ${urg} LIKE '%urgent%') DESC,
                        ${titleExpr} COLLATE "C" ASC,
                        e.id ASC
             ) AS _rn
           FROM enquiries e
           WHERE e.tenant_id = $1
             AND ${HOME_ENQUIRY_OPEN_SQL}
             AND ${keyDate} IS NOT NULL
             AND ${kd10} COLLATE "C" <= $5 COLLATE "C"
             AND ${scopeClause}
             AND ${buildCteEnquiryVisibleSql('e')}
         )
         SELECT * FROM _ranked WHERE _rn <= $6
         ORDER BY id ASC`,
        params,
      );
      const mapped = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.listHomeToDoEnquiriesByBucket');
        return mapRowToEnquiry(row);
      });
      return (await this.sanitizeEnquiriesForViewerInTx(tx, ctx, mapped, {
        viewerId,
        hasRestrictedMatterAccess,
        includeAll: false,
      })) as unknown as T[];
    });
  }

  public async listHomeScopedEnquiries<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly mode: 'my_open' | 'team_unassigned' | 'callback_sla' | 'unassigned' | 'awaiting_fe';
      readonly ownPersonIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly limit: number;
    },
  ): Promise<T[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit)));
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const params: unknown[] = [ctx.tenantId, viewerId, hasRestrictedMatterAccess, limit];
      const clauses = [
        'e.tenant_id = $1',
        HOME_ENQUIRY_OPEN_SQL,
        buildCteEnquiryVisibleSql('e'),
      ];
      if (options.mode === 'my_open') {
        params.push(ownPersonIds);
        clauses.push(`e.assigned_to_id = ANY($${params.length}::text[])`);
      } else if (options.mode === 'team_unassigned') {
        clauses.push('e.assigned_to_id IS NULL');
        if (myTeamIds.length > 0) {
          params.push(myTeamIds);
          clauses.push(`(e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($${params.length}::text[]))`);
        }
      } else if (options.mode === 'unassigned') {
        clauses.push('e.assigned_to_id IS NULL');
      } else if (options.mode === 'awaiting_fe') {
        clauses.push('e.assigned_to_id IS NOT NULL');
        clauses.push(`${HOME_ENQUIRY_STATUS_SQL} = 'Assigned'`);
      }

      const res = await tx.query<EnquiryRow>(
        `${ctePrefix}SELECT * FROM enquiries e
         WHERE ${clauses.join(' AND ')}
         ORDER BY ${HOME_ENQUIRY_SORT_DUE_SQL} COLLATE "C" ASC, e.id ASC
         LIMIT $4`,
        params,
      );
      const mapped = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'enquiries.listHomeScopedEnquiries');
        return mapRowToEnquiry(row);
      });
      return (await this.sanitizeEnquiriesForViewerInTx(tx, ctx, mapped, {
        viewerId,
        hasRestrictedMatterAccess,
        includeAll: false,
      })) as unknown as T[];
    });
  }

  /**
   * Single-CTE bounded Home enquiry loader (`S2-04b-1`).
   * Builds `_vis_hidden_enquiries` ONCE inside the caller's read transaction, computes
   * metrics, optional monthly referral source rows, all requested bounded queue ID lists,
   * and optional task-linked enquiry IDs, then hydrates unique winning records via one
   * primary-key lookup and sanitises conflict snapshots once.
   */
  public async getHomeEnquiriesBundle<T = TenantEnquiryRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly timeZone: string;
      readonly nowIso: string;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly currentMonthKey: string;
      readonly ownPersonIds: readonly string[];
      readonly relevantPersonIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly myPracticeAreaIds: readonly string[];
      readonly includeDashboardMetrics?: boolean;
      readonly includePersonalQueues?: boolean;
      readonly includeSlaMetrics?: boolean;
      readonly includePartnerMetrics?: boolean;
      readonly includeToDoKeyDates?: boolean;
      readonly wantReferralSources?: boolean;
      readonly wantToDoList?: boolean;
      readonly wantMyOpenList?: boolean;
      readonly wantTeamUnassignedList?: boolean;
      readonly wantCallbackSlaList?: boolean;
      readonly wantUnassignedList?: boolean;
      readonly wantAwaitingFeList?: boolean;
      readonly toDoLimitPerBucket?: number;
      readonly compactQueueLimit?: number;
      readonly listQueueLimit?: number;
      readonly extraTaskLinkedEnquiryIds?: readonly string[];
    },
  ): Promise<HomeEnquiriesBundleResult<T>> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const relevantPersonIds = Array.from(new Set(options.relevantPersonIds.filter(Boolean)));
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));
    const myPracticeAreaIds = Array.from(new Set(options.myPracticeAreaIds.filter(Boolean)));
    const extraTaskLinkedIds = Array.from(
      new Set((options.extraTaskLinkedEnquiryIds ?? []).filter(Boolean)),
    );
    const hasNoTeams = myTeamIds.length === 0;
    const includeDashboardMetrics = Boolean(options.includeDashboardMetrics);
    const includePersonalQueues = Boolean(options.includePersonalQueues);
    const includeSlaMetrics = Boolean(options.includeSlaMetrics);
    const includePartnerMetrics = Boolean(options.includePartnerMetrics);
    const includeToDoKeyDates = Boolean(options.includeToDoKeyDates);
    const wantReferralSources = Boolean(options.wantReferralSources);
    const wantToDoList = Boolean(options.wantToDoList) && includeToDoKeyDates;
    const wantMyOpenList = Boolean(options.wantMyOpenList);
    const wantTeamUnassignedList = Boolean(options.wantTeamUnassignedList);
    const wantCallbackSlaList = Boolean(options.wantCallbackSlaList);
    const wantUnassignedList = Boolean(options.wantUnassignedList);
    const wantAwaitingFeList = Boolean(options.wantAwaitingFeList);
    const toDoLimit = Math.max(1, Math.min(200, Math.floor(options.toDoLimitPerBucket ?? 50)));
    const compactLimit = Math.max(1, Math.min(200, Math.floor(options.compactQueueLimit ?? 6)));
    const listLimit = Math.max(1, Math.min(200, Math.floor(options.listQueueLimit ?? 25)));

    const needFullOpenForQueues =
      wantCallbackSlaList || wantUnassignedList || wantAwaitingFeList;
    const computeMonth =
      includeDashboardMetrics ||
      includeSlaMetrics ||
      includePartnerMetrics ||
      wantReferralSources;
    const computeCallbacks = includeDashboardMetrics || includeSlaMetrics;
    const computeContactLog = includeDashboardMetrics || includeSlaMetrics;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'enquiry',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });

      const status = HOME_ENQUIRY_STATUS_SQL;
      const isOpen = HOME_ENQUIRY_OPEN_SQL;
      const firstContactDueAt = HOME_ENQUIRY_FIRST_CONTACT_DUE_AT_SQL;
      const keyDate = HOME_ENQUIRY_KEY_DATE_SQL;
      const nextActionDate = HOME_ENQUIRY_NEXT_ACTION_DATE_SQL;
      const contactLog = HOME_ENQUIRY_CONTACT_LOG_SQL;
      const contactLen = computeContactLog ? `jsonb_array_length(${contactLog})` : '0';
      const localReceivedDate = computeMonth ? buildEnquiryLocalReceivedDateSql(4) : "''";
      const localFirstDueDate = computeCallbacks ? buildEnquiryLocalFirstContactDueDateSql(4) : "''";
      const localNextActionDate = computeCallbacks ? buildEnquiryLocalNextActionDateSql(4) : "''";
      const firstDueOverdue = computeCallbacks ? buildEnquiryFirstContactDueOverdueSql(5, 6) : 'FALSE';
      const hasDue = computeCallbacks ? HOME_ENQUIRY_HAS_FIRST_CONTACT_DUE_SQL : 'FALSE';
      const keyDate10 = `left(COALESCE(${keyDate}, ''), 10)`;
      const sortDue =
        wantMyOpenList ||
        wantTeamUnassignedList ||
        wantCallbackSlaList ||
        wantUnassignedList ||
        wantAwaitingFeList
          ? HOME_ENQUIRY_SORT_DUE_SQL
          : "''::text";
      const urg = wantToDoList ? `lower(${HOME_ENQUIRY_URGENCY_ID_SQL})` : "''::text";
      const kdTitle = wantToDoList
        ? `(${HOME_ENQUIRY_KEY_DATE_LABEL_SQL} || ' — ' || ${HOME_ENQUIRY_DISPLAY_NAME_SQL})`
        : "''::text";

      const isMyOpen = `(${isOpen} AND e.assigned_to_id = ANY($9::text[]))`;
      const isTeamUnassigned = hasNoTeams
        ? `(${isOpen} AND e.assigned_to_id IS NULL)`
        : `(${isOpen} AND e.assigned_to_id IS NULL AND e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[]))`;
      const isMonth = computeMonth
        ? `(${localReceivedDate} <> '' AND left(${localReceivedDate}, 7) = $8)`
        : 'FALSE';
      const isPartnerScope = includePartnerMetrics
        ? `((${HOME_ENQUIRY_PRACTICE_AREA_ID_SQL} = ANY($12::text[])) OR (e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[])))`
        : 'FALSE';
      const isPersonalKeyDate = includeToDoKeyDates
        ? `(${isOpen} AND ${keyDate} IS NOT NULL AND (e.assigned_to_id = ANY($10::text[]) OR (e.assigned_team_id IS NOT NULL AND e.assigned_team_id = ANY($11::text[]))))`
        : 'FALSE';
      const isAllKeyDate = includeToDoKeyDates
        ? `(${isOpen} AND ${keyDate} IS NOT NULL)`
        : 'FALSE';

      const earliestContactExpr = includeSlaMetrics
        ? `CASE WHEN ${contactLen} > 0 THEN (SELECT min(elem->>'at') FROM jsonb_array_elements(${contactLog}) AS elem WHERE jsonb_typeof(elem) = 'object' AND jsonb_typeof(elem->'at') = 'string' AND elem->>'at' <> '') ELSE NULL END`
        : 'NULL::text';

      let baseWhere: string;
      if (computeMonth) {
        baseWhere = `e.tenant_id = $1 AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (needFullOpenForQueues) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includePersonalQueues && includeToDoKeyDates) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND (e.assigned_to_id = ANY($9::text[]) OR e.assigned_to_id IS NULL OR ${keyDate} IS NOT NULL) AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includePersonalQueues) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND (e.assigned_to_id = ANY($9::text[]) OR e.assigned_to_id IS NULL) AND ${buildCteEnquiryVisibleSql('e')}`;
      } else if (includeToDoKeyDates) {
        baseWhere = `e.tenant_id = $1 AND ${isOpen} AND ${keyDate} IS NOT NULL AND ${buildCteEnquiryVisibleSql('e')}`;
      } else {
        baseWhere = `e.tenant_id = $1 AND FALSE`;
      }

      const slaSelect = includeSlaMetrics
        ? `COUNT(*) FILTER (WHERE b._is_open AND b._has_due AND b._earliest_contact IS NULL AND b._first_due_overdue)::int AS "overdueSlaCount",
           COUNT(*) FILTER (WHERE b._has_due AND (b._earliest_contact IS NOT NULL OR b._first_due_overdue))::int AS "slaEvaluatedCount",
           COUNT(*) FILTER (WHERE b._has_due AND b._earliest_contact IS NOT NULL AND b._earliest_contact COLLATE "C" <= b._first_due_text COLLATE "C")::int AS "slaMetCount",`
        : `0::int AS "overdueSlaCount",
           0::int AS "slaEvaluatedCount",
           0::int AS "slaMetCount",`;

      const referralCteSql = wantReferralSources
        ? `,
         _ref_ordered AS (
           SELECT
             b._channel_id AS channel_id,
             (b._status = 'Converted') AS is_converted,
             ROW_NUMBER() OVER (ORDER BY b._received_at_col DESC, b.id ASC)::int AS rn
           FROM b
           WHERE b._is_month
         ),
         _ref_grouped AS (
           SELECT
             channel_id,
             COUNT(*)::int AS cnt,
             COUNT(*) FILTER (WHERE is_converted)::int AS converted_cnt,
             MIN(rn)::int AS first_seen_rank
           FROM _ref_ordered
           GROUP BY channel_id
           ORDER BY cnt DESC, first_seen_rank ASC
         )`
        : '';

      const referralSelectExpr = wantReferralSources
        ? `COALESCE((SELECT jsonb_agg(jsonb_build_object('channelId', channel_id, 'count', cnt, 'convertedCount', converted_cnt, 'firstSeenRank', first_seen_rank) ORDER BY cnt DESC, first_seen_rank ASC) FROM _ref_grouped), '[]'::jsonb)`
        : `'[]'::jsonb`;

      const toDoSelectExpr = wantToDoList
        ? `ARRAY(
             SELECT id FROM (
               SELECT b.id,
                 ROW_NUMBER() OVER (
                   PARTITION BY CASE
                     WHEN b._kd10 COLLATE "C" < $6 COLLATE "C" THEN 'overdue'
                     WHEN b._kd10 COLLATE "C" = $6 COLLATE "C" THEN 'today'
                     ELSE 'tomorrow'
                   END
                   ORDER BY b._kd10 COLLATE "C" ASC,
                            (b._kd10 COLLATE "C" <= $6 COLLATE "C" OR b._urg LIKE '%emergency%' OR b._urg LIKE '%urgent%') DESC,
                            b._kd_title COLLATE "C" ASC,
                            b.id ASC
                 ) AS _rn
               FROM b
               WHERE b._kd10 COLLATE "C" <= $7 COLLATE "C"
                 AND CASE WHEN m."personalKeyDateTotalCount" > 0 THEN b._is_personal_kd ELSE b._is_all_kd END
             ) _td
             WHERE _td._rn <= $13
             ORDER BY _td.id ASC
           )`
        : `ARRAY[]::text[]`;

      const myOpenSelectExpr = wantMyOpenList
        ? `ARRAY(SELECT b.id FROM b WHERE b._is_my_open ORDER BY b._sort_due COLLATE "C" ASC, b.id ASC LIMIT $15)`
        : `ARRAY[]::text[]`;
      const teamUnassignedSelectExpr = wantTeamUnassignedList
        ? `ARRAY(SELECT b.id FROM b WHERE b._is_team_unassigned ORDER BY b._sort_due COLLATE "C" ASC, b.id ASC LIMIT $15)`
        : `ARRAY[]::text[]`;
      const callbackSlaSelectExpr = wantCallbackSlaList
        ? `ARRAY(SELECT b.id FROM b WHERE b._is_open ORDER BY b._sort_due COLLATE "C" ASC, b.id ASC LIMIT $14)`
        : `ARRAY[]::text[]`;
      const unassignedSelectExpr = wantUnassignedList
        ? `ARRAY(SELECT b.id FROM b WHERE b._is_open AND b._unassigned ORDER BY b._sort_due COLLATE "C" ASC, b.id ASC LIMIT $15)`
        : `ARRAY[]::text[]`;
      const awaitingFeSelectExpr = wantAwaitingFeList
        ? `ARRAY(SELECT b.id FROM b WHERE b._is_open AND NOT b._unassigned AND b._status = 'Assigned' ORDER BY b._sort_due COLLATE "C" ASC, b.id ASC LIMIT $15)`
        : `ARRAY[]::text[]`;
      const taskLinkedSelectExpr =
        extraTaskLinkedIds.length > 0
          ? `ARRAY(SELECT e.id FROM enquiries e WHERE e.tenant_id = $1 AND e.id = ANY($16::text[]) AND ${buildCteEnquiryVisibleSql('e')} ORDER BY e.id ASC)`
          : `ARRAY[]::text[]`;

      const res = await tx.query<{
        metrics_json: Record<string, number>;
        referral_sources_json: HomeReferralSourceChannelRow[];
        to_do_ids: string[];
        my_open_ids: string[];
        team_unassigned_ids: string[];
        callback_sla_ids: string[];
        unassigned_ids: string[];
        awaiting_fe_ids: string[];
        task_linked_ids: string[];
      }>(
        `WITH ${cteDefs},
         b AS MATERIALIZED (
           SELECT
             e.id,
             e.received_at AS _received_at_col,
             ${wantReferralSources ? HOME_ENQUIRY_CHANNEL_ID_SQL : "''::text"} AS _channel_id,
             ${status} AS _status,
             ${isOpen} AS _is_open,
             ${contactLen} AS _contact_len,
             ${isMonth} AS _is_month,
             ${isPartnerScope} AS _is_partner,
             ${isMyOpen} AS _is_my_open,
             ${isTeamUnassigned} AS _is_team_unassigned,
             ${isPersonalKeyDate} AS _is_personal_kd,
             ${isAllKeyDate} AS _is_all_kd,
             ${keyDate10} AS _kd10,
             ${urg} AS _urg,
             ${kdTitle} AS _kd_title,
             ${sortDue} AS _sort_due,
             (e.assigned_to_id IS NULL) AS _unassigned,
             (${hasDue}) AS _has_due,
             ${includeSlaMetrics ? `COALESCE(${firstContactDueAt}, '')` : "''::text"} AS _first_due_text,
             (${firstDueOverdue}) AS _first_due_overdue,
             ${localFirstDueDate} AS _local_first_due,
             ${localNextActionDate} AS _local_next_action,
             ${computeCallbacks ? `(COALESCE(${nextActionDate}, '') <> '')` : 'FALSE'} AS _has_next_action,
             ${earliestContactExpr} AS _earliest_contact
           FROM enquiries e
           WHERE ${baseWhere}
         ),
         _metrics AS (
           SELECT
             COUNT(*)::int AS "totalCount",
             COUNT(*) FILTER (WHERE b._status = 'Converted')::int AS "totalConvertedCount",
             COUNT(*) FILTER (WHERE b._is_open)::int AS "openCount",
             COUNT(*) FILTER (WHERE b._is_open AND b._unassigned)::int AS "unassignedOpenCount",
             COUNT(*) FILTER (WHERE b._is_open AND NOT b._unassigned AND b._status = 'Assigned')::int AS "awaitingFeCount",
             COUNT(*) FILTER (WHERE b._contact_len >= 3)::int AS "noResponseCount",
             COUNT(*) FILTER (WHERE b._is_my_open)::int AS "myOpenCount",
             COUNT(*) FILTER (WHERE b._is_team_unassigned)::int AS "teamUnassignedOpenCount",
             COUNT(*) FILTER (WHERE b._is_month)::int AS "monthReceivedCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Converted')::int AS "monthConvertedCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._is_open)::int AS "monthOpenCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._status = 'In contact')::int AS "monthInContactCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._is_open AND b._unassigned)::int AS "monthUnassignedCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Declined')::int AS "monthDeclinedCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._status = 'Referred out')::int AS "monthReferredCount",
             COUNT(*) FILTER (WHERE b._is_month AND b._status = 'No response')::int AS "monthNoResponseCount",
             COUNT(*) FILTER (WHERE b._is_open AND b._contact_len = 0 AND (b._local_first_due = $6 OR b._local_next_action = $6))::int AS "callbacksDueTodayCount",
             COUNT(*) FILTER (WHERE b._is_open AND ((b._has_due AND b._first_due_overdue AND b._contact_len = 0) OR (b._has_next_action AND b._local_next_action <> '' AND b._local_next_action COLLATE "C" < $6 COLLATE "C")))::int AS "overdueCallbacksCount",
             ${slaSelect}
             COUNT(*) FILTER (WHERE b._is_partner AND b._is_month)::int AS "partnerMonthReceivedCount",
             COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._status = 'Converted')::int AS "partnerMonthConvertedCount",
             COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._is_open)::int AS "partnerMonthOpenCount",
             COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._status = 'In contact')::int AS "partnerMonthInContactCount",
             COUNT(*) FILTER (WHERE b._is_partner AND b._is_month AND b._is_open AND b._unassigned)::int AS "partnerMonthUnassignedCount",
             COUNT(*) FILTER (WHERE b._is_personal_kd)::int AS "personalKeyDateTotalCount",
             COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" < $6 COLLATE "C")::int AS "personalKeyDateOverdueCount",
             COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" = $6 COLLATE "C")::int AS "personalKeyDateTodayCount",
             COUNT(*) FILTER (WHERE b._is_personal_kd AND b._kd10 COLLATE "C" = $7 COLLATE "C")::int AS "personalKeyDateTomorrowCount",
             COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" < $6 COLLATE "C")::int AS "allKeyDateOverdueCount",
             COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" = $6 COLLATE "C")::int AS "allKeyDateTodayCount",
             COUNT(*) FILTER (WHERE b._is_all_kd AND b._kd10 COLLATE "C" = $7 COLLATE "C")::int AS "allKeyDateTomorrowCount"
           FROM b
         )${referralCteSql}
         SELECT
           to_jsonb(m.*) AS metrics_json,
           ${referralSelectExpr} AS referral_sources_json,
           ${toDoSelectExpr} AS to_do_ids,
           ${myOpenSelectExpr} AS my_open_ids,
           ${teamUnassignedSelectExpr} AS team_unassigned_ids,
           ${callbackSlaSelectExpr} AS callback_sla_ids,
           ${unassignedSelectExpr} AS unassigned_ids,
           ${awaitingFeSelectExpr} AS awaiting_fe_ids,
           ${taskLinkedSelectExpr} AS task_linked_ids
         FROM _metrics m
         CROSS JOIN (
           SELECT $4::text AS _tz, $5::text AS _now, $6::text AS _today, $7::text AS _tomorrow,
                  $8::text AS _month, $9::text[] AS _own, $10::text[] AS _rel,
                  $11::text[] AS _teams, $12::text[] AS _pas,
                  $13::int AS _td_lim, $14::int AS _c_lim, $15::int AS _l_lim,
                  $16::text[] AS _extra
         ) _p`,
        [
          ctx.tenantId,
          viewerId,
          hasRestrictedMatterAccess,
          options.timeZone,
          options.nowIso,
          options.todayIso,
          options.tomorrowIso,
          options.currentMonthKey,
          ownPersonIds,
          relevantPersonIds,
          myTeamIds,
          myPracticeAreaIds,
          toDoLimit,
          compactLimit,
          listLimit,
          extraTaskLinkedIds,
        ],
      );

      const row = res.rows[0];
      const r = row?.metrics_json ?? {};
      const metrics: HomeEnquiryMetricsResult = {
        totalCount: Number(r.totalCount ?? 0),
        totalConvertedCount: Number(r.totalConvertedCount ?? 0),
        openCount: Number(r.openCount ?? 0),
        unassignedOpenCount: Number(r.unassignedOpenCount ?? 0),
        awaitingFeCount: Number(r.awaitingFeCount ?? 0),
        noResponseCount: Number(r.noResponseCount ?? 0),
        myOpenCount: Number(r.myOpenCount ?? 0),
        teamUnassignedOpenCount: Number(r.teamUnassignedOpenCount ?? 0),
        monthReceivedCount: Number(r.monthReceivedCount ?? 0),
        monthConvertedCount: Number(r.monthConvertedCount ?? 0),
        monthOpenCount: Number(r.monthOpenCount ?? 0),
        monthInContactCount: Number(r.monthInContactCount ?? 0),
        monthUnassignedCount: Number(r.monthUnassignedCount ?? 0),
        monthDeclinedCount: Number(r.monthDeclinedCount ?? 0),
        monthReferredCount: Number(r.monthReferredCount ?? 0),
        monthNoResponseCount: Number(r.monthNoResponseCount ?? 0),
        callbacksDueTodayCount: Number(r.callbacksDueTodayCount ?? 0),
        overdueCallbacksCount: Number(r.overdueCallbacksCount ?? 0),
        overdueSlaCount: Number(r.overdueSlaCount ?? 0),
        slaEvaluatedCount: Number(r.slaEvaluatedCount ?? 0),
        slaMetCount: Number(r.slaMetCount ?? 0),
        partnerMonthReceivedCount: Number(r.partnerMonthReceivedCount ?? 0),
        partnerMonthConvertedCount: Number(r.partnerMonthConvertedCount ?? 0),
        partnerMonthOpenCount: Number(r.partnerMonthOpenCount ?? 0),
        partnerMonthInContactCount: Number(r.partnerMonthInContactCount ?? 0),
        partnerMonthUnassignedCount: Number(r.partnerMonthUnassignedCount ?? 0),
        personalKeyDateTotalCount: Number(r.personalKeyDateTotalCount ?? 0),
        personalKeyDateOverdueCount: Number(r.personalKeyDateOverdueCount ?? 0),
        personalKeyDateTodayCount: Number(r.personalKeyDateTodayCount ?? 0),
        personalKeyDateTomorrowCount: Number(r.personalKeyDateTomorrowCount ?? 0),
        allKeyDateOverdueCount: Number(r.allKeyDateOverdueCount ?? 0),
        allKeyDateTodayCount: Number(r.allKeyDateTodayCount ?? 0),
        allKeyDateTomorrowCount: Number(r.allKeyDateTomorrowCount ?? 0),
      };

      const toDoIds = Array.isArray(row?.to_do_ids) ? row.to_do_ids : [];
      const myOpenIds = Array.isArray(row?.my_open_ids) ? row.my_open_ids : [];
      const teamUnassignedIds = Array.isArray(row?.team_unassigned_ids) ? row.team_unassigned_ids : [];
      const callbackSlaIds = Array.isArray(row?.callback_sla_ids) ? row.callback_sla_ids : [];
      const unassignedIds = Array.isArray(row?.unassigned_ids) ? row.unassigned_ids : [];
      const awaitingFeIds = Array.isArray(row?.awaiting_fe_ids) ? row.awaiting_fe_ids : [];
      const taskLinkedIds = Array.isArray(row?.task_linked_ids) ? row.task_linked_ids : [];

      const uniqueIds = Array.from(
        new Set([
          ...toDoIds,
          ...myOpenIds,
          ...teamUnassignedIds,
          ...callbackSlaIds,
          ...unassignedIds,
          ...awaitingFeIds,
          ...taskLinkedIds,
        ]),
      );

      const byId = new Map<string, TenantEnquiryRecord>();
      if (uniqueIds.length > 0) {
        const hydRes = await tx.query<EnquiryRow>(
          `SELECT * FROM enquiries WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, uniqueIds],
        );
        const mapped = hydRes.rows.map((eRow) => {
          this.assertRowTenant(ctx, eRow.tenant_id, 'enquiries.getHomeEnquiriesBundle');
          return mapRowToEnquiry(eRow);
        });
        const sanitized = await this.sanitizeEnquiriesForViewerInTx(tx, ctx, mapped, {
          viewerId,
          hasRestrictedMatterAccess,
          includeAll: false,
        });
        for (const e of sanitized) {
          byId.set(e.id, e);
        }
      }

      const pick = (ids: readonly string[]): T[] =>
        ids
          .map((id) => byId.get(id))
          .filter((item): item is TenantEnquiryRecord => Boolean(item)) as unknown as T[];

      const referralSources: HomeReferralSourceChannelRow[] = Array.isArray(
        row?.referral_sources_json,
      )
        ? row.referral_sources_json.map((item) => ({
            channelId: String(item.channelId ?? ''),
            count: Number(item.count ?? 0),
            convertedCount: Number(item.convertedCount ?? 0),
            firstSeenRank: Number(item.firstSeenRank ?? 0),
          }))
        : [];

      return {
        metrics,
        referralSources,
        toDoScope: metrics.personalKeyDateTotalCount > 0 ? 'personal' : 'all',
        toDoItems: pick(toDoIds),
        myOpenItems: pick(myOpenIds),
        teamUnassignedItems: pick(teamUnassignedIds),
        callbackSlaItems: pick(callbackSlaIds),
        unassignedItems: pick(unassignedIds),
        awaitingFeItems: pick(awaitingFeIds),
        taskLinkedItems: pick(taskLinkedIds),
      };
    });
  }

  public async clearTenantData(
    ctx: TenantContext,
    options?: { includeEnquiries?: boolean; includeQuotes?: boolean },
  ): Promise<void> {
    const includeEnquiries = options?.includeEnquiries ?? true;
    const includeQuotes = options?.includeQuotes ?? true;
    await this.withTenantTransaction(ctx, async (tx) => {
      if (includeQuotes) {
        await tx.query(`DELETE FROM quotes WHERE tenant_id = $1`, [ctx.tenantId]);
        await tx.query(
          `DELETE FROM quote_reference_sequences WHERE tenant_id = $1`,
          [ctx.tenantId],
        );
        await tx.query(
          `DELETE FROM tenant_record_sequences WHERE tenant_id = $1 AND counter_key = 'QTE'`,
          [ctx.tenantId],
        );
      }
      if (includeEnquiries) {
        await tx.query(`DELETE FROM enquiries WHERE tenant_id = $1`, [ctx.tenantId]);
        await tx.query(
          `DELETE FROM tenant_record_sequences WHERE tenant_id = $1 AND counter_key = 'ENQ'`,
          [ctx.tenantId],
        );
      }    });
  }
}
