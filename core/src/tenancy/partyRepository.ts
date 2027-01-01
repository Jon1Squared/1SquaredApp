/**
 * Tenant-Scoped Party & Directory Repository (`core/src/tenancy/partyRepository.ts`).
 *
 * Implements ADR 0028 §§2–5 & `S0-16` (`Owner Decision 1`, `Owner Decision 2`, `Owner Decision 4`, `R410`):
 * 1. Every read (`withTenantReadTransaction`) and write (`withTenantTransaction`) executes inside an
 *    explicit PostgreSQL transaction whose first statement is `SET LOCAL ROLE <role_tenant_slug_env>`.
 * 2. Every SQL statement scopes by `tenant_id = $1` and every returned row is verified via `assertRowTenant`.
 * 3. Synchronises `public.person_emails` in the same transaction as every `people` write (`R410`), indexing
 *    every active `emails[]` entry (`source = 'contact_email'`) and `employment.systems.firmWorkEmail`
 *    (`source = 'firm_work_email'`) so `findActivePeopleByEmail` preserves all-address S0-30 (`B13`) matching.
 * 4. Joins an active outer `withTenantTransaction` automatically via `TenantScopedRepository`'s
 *    `AsyncLocalStorage` so party, matter, key-date, document, and `audit_entries` writes commit or
 *    roll back atomically together.
 */

import type {
  FirmAuditEntryInput as AppendTenantAuditEntryInput,
  TenantContext,
} from '../api/index';
import {
  TenantScopedRepository,
  toIsoString,
  type TenantSqlClient,
} from './tenantScopedRepository';
import { TenantAuditRepository } from './auditRepository';
import {
  syncPersonFirmWorkEmailInTx,
  upsertPersonEmploymentAndPayrollInTx,
} from './hrRbacRepository';
import { doEffectiveDateRangesOverlap } from '../domain/costs/rates';
import {
  INVALID_PARENT_ORGANISATION_CODE,
  ORGANISATION_PARENT_CYCLE_CODE,
} from './rateOverrideRepository';
import {
  computeOrganisationLookupKeys,
  computePersonLookupKeys,
  extractEmailDomainKey,
  extractTokenPhoneticKeys,
  FREE_EMAIL_DOMAINS_SET,
  NAME_ORG_SUFFIXES,
  normaliseComparableNameKey,
  normalisePhoneLast9Key,
  normalisePostcodeKey,
  normaliseRegNumberKey,
} from './candidateKeys';

import {
  buildMatterBarrierHiddenSql,
  buildOrganisationVisibleSql,
  buildPersonHasStaffOrLeaverMarkerSqlPredicate,
  buildPersonVisibleSql,
  buildTargetBarrierHiddenSql,
} from './visibilitySql';

export interface PartyBarrierReadOptions {
  readonly viewerId?: string;
  readonly includeRestricted?: boolean;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function replaceRecordIdPathSegment(
  href: string,
  mergedId: string,
  survivorId: string,
): string {
  if (!href || !mergedId || mergedId === survivorId) return href;
  const escaped = mergedId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return href
    .replace(new RegExp(`(^|\\/)${escaped}(?=$|[/?#])`, 'g'), `$1${survivorId}`)
    .replace(new RegExp(`(=)${escaped}(?=$|[&#])`, 'g'), `$1${survivorId}`);
}

const MERGE_REPOINT_ID_KEYS = new Set([
  'id',
  'linkedRecordId',
  'recordId',
  'matchedId',
  'matchedRecordId',
  'sourceRecordId',
  'entityId',
  'actingSolicitorId',
  'actingSolicitorPersonId',
  'actingSolicitorOrganisationId',
  'clientId',
  'clientPersonId',
  'clientOrganisationId',
  'instructingContactId',
  'billingContactId',
  'referrerContactId',
  'linkedPersonId',
  'referrerPersonId',
  'linkedOrganisationId',
  'referredToOrganisationId',
]);

const MERGE_REPOINT_ID_ARRAY_KEYS = new Set([
  'additionalClientIds',
]);

function repointJsonIdFieldsInValue(
  value: unknown,
  mergedId: string,
  survivorId: string,
  options?: {
    allowDirectIdField?: boolean;
    extraExcludeClientId?: string;
    repointAnyStringValue?: boolean;
  },
): { value: unknown; changed: boolean } {
  if (typeof value === 'string' && options?.repointAnyStringValue && value === mergedId) {
    return { value: survivorId, changed: true };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const res = repointJsonIdFieldsInValue(item, mergedId, survivorId, options);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? mapped : value, changed };
  }
  if (!value || typeof value !== 'object') {
    return { value, changed: false };
  }
  const obj = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'href' && typeof v === 'string') {
      const nextHref = replaceRecordIdPathSegment(v, mergedId, survivorId);
      if (nextHref !== v) changed = true;
      out[k] = nextHref;
    } else if (k === 'connectedToPartyId' && v === `client-${mergedId}`) {
      changed = true;
      out[k] = `client-${survivorId}`;
    } else if (MERGE_REPOINT_ID_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      const nextArr: string[] = [];
      let arrChanged = false;
      for (const raw of v) {
        if (typeof raw !== 'string') continue;
        const mapped = raw === mergedId ? survivorId : raw;
        if (raw === mergedId) arrChanged = true;
        if (options?.extraExcludeClientId && mapped === options.extraExcludeClientId) {
          arrChanged = true;
          continue;
        }
        if (!nextArr.includes(mapped)) {
          nextArr.push(mapped);
        } else {
          arrChanged = true;
        }
      }
      if (arrChanged || nextArr.length !== v.length) changed = true;
      out[k] = arrChanged || nextArr.length !== v.length ? nextArr : v;
    } else if (MERGE_REPOINT_ID_KEYS.has(k) && typeof v === 'string') {
      if (k === 'id' && options?.allowDirectIdField === false) {
        if (v === `client-${mergedId}`) {
          changed = true;
          out[k] = `client-${survivorId}`;
        } else {
          out[k] = v;
        }
      } else if (v === mergedId) {
        changed = true;
        out[k] = survivorId;
      } else {
        out[k] = v;
      }
    } else {
      const nested = repointJsonIdFieldsInValue(v, mergedId, survivorId, options);
      if (nested.changed) changed = true;
      out[k] = nested.value;
    }
  }
  return { value: changed ? out : value, changed };
}

function rewriteConflictSnapshotJson(
  snap: Record<string, unknown>,
  recordType: 'person' | 'organisation',
  mergedId: string,
  survivorId: string,
): { next: Record<string, unknown>; changed: boolean } {
  let snapChanged = false;
  const clonedSnap = structuredClone(snap) as {
    conflicts?: Array<Record<string, unknown> & {
      recordType?: string;
      recordId?: string;
      href?: string;
      reasons?: string[];
      matchedFields?: string[];
    }>;
    knownPeople?: Array<{ id?: string }>;
    knownOrganisations?: Array<{ id?: string }>;
    searchedInput?: {
      knownPeople?: Array<{ id?: string }>;
      knownOrganisations?: Array<{ id?: string }>;
    };
  };
  if (Array.isArray(clonedSnap.conflicts)) {
    const byKey = new Map<string, (typeof clonedSnap.conflicts)[number]>();
    const dedupedConflicts: typeof clonedSnap.conflicts = [];
    for (const hit of clonedSnap.conflicts) {
      const nextHit = { ...hit };
      if (nextHit.recordId === mergedId && (!nextHit.recordType || nextHit.recordType === recordType)) {
        nextHit.recordId = survivorId;
        snapChanged = true;
      }
      if (typeof nextHit.href === 'string') {
        const nextHref = replaceRecordIdPathSegment(nextHit.href, mergedId, survivorId);
        if (nextHref !== nextHit.href) {
          nextHit.href = nextHref;
          snapChanged = true;
        }
      }
      const key =
        typeof nextHit.recordId === 'string' && typeof nextHit.recordType === 'string'
          ? `${nextHit.recordType}:${nextHit.recordId}`
          : '';
      if (key && byKey.has(key)) {
        const existing = byKey.get(key)!;
        if (Array.isArray(nextHit.reasons)) {
          const prevReasons = Array.isArray(existing.reasons) ? existing.reasons : [];
          existing.reasons = Array.from(new Set([...prevReasons, ...nextHit.reasons]));
        }
        if (Array.isArray(nextHit.matchedFields)) {
          const prevFields = Array.isArray(existing.matchedFields) ? existing.matchedFields : [];
          existing.matchedFields = Array.from(new Set([...prevFields, ...nextHit.matchedFields]));
        }
        snapChanged = true;
      } else {
        if (key) byKey.set(key, nextHit);
        dedupedConflicts.push(nextHit);
      }
    }
    clonedSnap.conflicts = dedupedConflicts;
  }
  const remapKnown = (listKey: 'knownPeople' | 'knownOrganisations') => {
    for (const holder of [clonedSnap, clonedSnap.searchedInput]) {
      const list = holder?.[listKey];
      if (holder && Array.isArray(list)) {
        const seen = new Set<string>();
        const deduped: Array<{ id?: string }> = [];
        for (const item of list) {
          const nextId = item.id === mergedId ? survivorId : item.id;
          if (item.id === mergedId) snapChanged = true;
          if (typeof nextId === 'string' && seen.has(nextId)) {
            snapChanged = true;
            continue;
          }
          if (typeof nextId === 'string') seen.add(nextId);
          deduped.push({ ...item, id: nextId });
        }
        holder[listKey] = deduped;
      }
    }
  };
  if (recordType === 'person') remapKnown('knownPeople');
  if (recordType === 'organisation') remapKnown('knownOrganisations');
  return {
    next: clonedSnap as unknown as Record<string, unknown>,
    changed: snapChanged,
  };
}

export interface TenantEmailEntry {
  id: string;
  address: string;
  typeId: string | null;
  isPrimary: boolean;
  firmIssued?: boolean;
  active?: boolean;
}

export interface TenantPhoneEntry {
  id: string;
  number: string;
  typeId: string | null;
  firmIssued?: boolean;
  active?: boolean;
}

export interface TenantAddressEntry {
  id: string;
  typeId: string | null;
  line1: string;
  line2: string;
  town: string;
  county: string;
  postcode: string;
  countryId: string | null;
}

export interface TenantOtherNameEntry {
  id: string;
  name: string;
  typeId: string | null;
}

export interface TenantPersonRecord {
  id: string;
  recordType: 'person';
  recordOwnerId: string | null;
  recordStatusId: string;
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
  sourceId: string | null;
  lastVerifiedAt: string | null;
  tags: string[];
  duplicateStatusId: string;
  notDuplicateOf: string[];
  possibleMatchIds: string[];
  mergedIntoId: string | null;
  lastInteractionAt: string | null;
  customFields: Record<string, unknown>;
  titleId: string | null;
  firstName: string;
  middleNames: string;
  surname: string;
  preferredName: string;
  dateOfBirth?: string | null;
  otherNames: TenantOtherNameEntry[];
  jobTitle: string;
  emails: TenantEmailEntry[];
  phones: TenantPhoneEntry[];
  preferredContactMethodId: string | null;
  preferredLanguageId: string | null;
  addresses: TenantAddressEntry[];
  website: string;
  relationshipOwnerId: string | null;
  relationshipStatusId: string | null;
  relationshipStandingId: string | null;
  relationshipRoleIds: string[];
  originId: string | null;
  firstKnownAt: string | null;
  engagementLevelId: string | null;
  interests: string;
  relationshipNotes: string;
  marketingConsentId: string | null;
  consentRecord: string;
  verificationStatusId: string | null;
  verifiedAt: string | null;
  verificationMethodId: string | null;
  verificationReviewerId: string | null;
  riskReferences: string;
  isEmployee: boolean;
  employeeRoleId: string | null;
  departmentId: string | null;
  employment?: unknown;
  permissionOverrides?: unknown;
  entraObjectId?: string | null;
  employeePermissions?: string[];
  documentPermissions?: string[];
  appRole?: string | null;
  roles?: string[];
  demo?: boolean;
  showsWorkOfId?: string | null;
  supportsIds?: string[];
  createdFromEnquiryId?: string | null;
}

export interface TenantPersonEmailRow {
  tenantId: string;
  personId: string;
  emailLower: string;
  source: 'contact_email' | 'firm_work_email';
  isPrimary: boolean;
  active: boolean;
  updatedAt: string;
}

export interface TenantOrganisationRecord {
  id: string;
  recordType: 'organisation';
  recordOwnerId: string | null;
  recordStatusId: string;
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
  sourceId: string | null;
  lastVerifiedAt: string | null;
  tags: string[];
  duplicateStatusId: string;
  notDuplicateOf: string[];
  possibleMatchIds: string[];
  mergedIntoId: string | null;
  lastInteractionAt: string | null;
  customFields: Record<string, unknown>;
  legalName: string;
  otherNames: TenantOtherNameEntry[];
  organisationTypeId: string | null;
  companyNumber: string;
  vatNumber: string;
  countryOfRegistrationId: string | null;
  registeredAddress: TenantAddressEntry | null;
  correspondenceAddress: TenantAddressEntry | null;
  peopleWithSignificantControl?: string[];
  directors?: string[];
  website: string;
  mainPhone: string;
  generalEmail: string;
  parentOrganisationId: string | null;
  relationshipPartnerId: string | null;
  relationshipTypeIds: string[];
  relationshipStatusId: string | null;
  relationshipStandingId: string | null;
  sectorId: string | null;
  clientTierId: string | null;
  originId: string | null;
  relationshipStartedAt: string | null;
  engagementLevelId: string | null;
  pipelineStageId: string | null;
  bdNotes: string;
  clientReference: string;
  onboardingStatusId: string | null;
  conflictStatusId: string | null;
  conflictReference: string;
  conflictDecision?: unknown;
  riskRatingId: string | null;
  riskAssessmentStatusId: string | null;
  verificationStatusId: string | null;
  billingAddress: TenantAddressEntry | null;
  invoicePreferenceId: string | null;
  paymentTermsId: string | null;
  creditControlNotes: string;
  engagementTermsRef: string;
  reviewDate: string | null;
  reviewerId: string | null;
  createdFromEnquiryId?: string | null;
}

export interface TenantPersonOrganisationLinkRecord {
  id: string;
  personId: string;
  organisationId: string;
  jobTitle: string;
  department: string;
  roleWithinOrganisation: string;
  contactRoleIds: string[];
  isPrimaryContact: boolean;
  isCurrent: boolean;
  startDate: string | null;
  endDate: string | null;
  contactStatusId: string | null;
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
}

export interface TenantNoteRecord {
  id: string;
  recordType: 'person' | 'organisation' | 'matter' | 'enquiry';
  recordId: string;
  authorId: string;
  at: string;
  text: string;
  mergedFromId?: string | null;
}

export interface TenantMergeHistoryRecord {
  id: string;
  recordType: 'person' | 'organisation';
  survivorId: string;
  mergedId: string;
  mergedLabel: string;
  byId: string;
  at: string;
  fieldsTaken: string[];
  pmsLinkConflicts?: Array<{
    keptPmsCode: string;
    discardedPmsCode: string;
  }>;
}

interface DbPersonRow {
  tenant_id: string;
  id: string;
  first_name: string;
  preferred_name: string;
  other_names: string;
  surname: string;
  title_id: string | null;
  date_of_birth: string | null;
  is_employee: boolean;
  employee_role_id: string | null;
  app_role: string | null;
  entra_object_id: string | null;
  primary_email_lower: string | null;
  job_title: string;
  department_id: string | null;
  office_id: string | null;
  supervisor_id: string | null;
  is_fee_earner: boolean;
  default_hourly_rate_gbp: string | number | null;
  client_status_id: string | null;
  aml_status_id: string | null;
  id_verified_on: string | null;
  id_expiry_date: string | null;
  created_from_enquiry_id: string | null;
  merged_into_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  emails_json: TenantEmailEntry[];
  phones_json: TenantPhoneEntry[];
  addresses_json: TenantAddressEntry[];
  relationship_role_ids_json: string[];
  roles_json: string[] | null;
  permission_overrides_json: Record<string, unknown> | null;
  dismissed_duplicate_ids_json: string[];
  custom_fields_json: Record<string, unknown>;
  profile_json: Record<string, unknown>;
  joined_employment_json?: Record<string, unknown> | null;
  joined_payroll_json?: Record<string, unknown> | null;
}

const PEOPLE_EXPLICIT_COLUMNS = `
  tenant_id, id, first_name, preferred_name, other_names, surname,
  title_id, date_of_birth, is_employee, employee_role_id, app_role,
  entra_object_id, primary_email_lower, job_title, department_id,
  office_id, supervisor_id, is_fee_earner, default_hourly_rate_gbp,
  client_status_id, aml_status_id, id_verified_on, id_expiry_date,
  created_from_enquiry_id, merged_into_id, created_at, updated_at,
  emails_json, phones_json, addresses_json, relationship_role_ids_json,
  roles_json, permission_overrides_json, dismissed_duplicate_ids_json,
  custom_fields_json, profile_json
`;

const PEOPLE_JOINED_SELECT_COLUMNS = `
  p.tenant_id, p.id, p.first_name, p.preferred_name, p.other_names, p.surname,
  p.title_id, p.date_of_birth, p.is_employee, p.employee_role_id, p.app_role,
  p.entra_object_id, p.primary_email_lower, p.job_title, p.department_id,
  p.office_id, p.supervisor_id, p.is_fee_earner, p.default_hourly_rate_gbp,
  p.client_status_id, p.aml_status_id, p.id_verified_on, p.id_expiry_date,
  p.created_from_enquiry_id, p.merged_into_id, p.created_at, p.updated_at,
  p.emails_json, p.phones_json, p.addresses_json, p.relationship_role_ids_json,
  p.roles_json, p.permission_overrides_json, p.dismissed_duplicate_ids_json,
  p.custom_fields_json, p.profile_json,
  eer.employment_json AS joined_employment_json,
  esr.payroll_json AS joined_payroll_json
`;

const PEOPLE_LEFT_JOIN_HR = `
  FROM public.people p
  LEFT JOIN public.employee_employment_records eer
    ON eer.tenant_id = p.tenant_id AND eer.person_id = p.id
  LEFT JOIN public.employee_sensitive_records esr
    ON esr.tenant_id = p.tenant_id AND esr.person_id = p.id
`;

interface DbOrganisationRow {
  tenant_id: string;
  id: string;
  legal_name: string;
  trading_name: string;
  organisation_type_id: string | null;
  company_number: string;
  vat_number: string;
  client_reference: string;
  general_email: string;
  main_phone: string;
  website: string;
  parent_organisation_id: string | null;
  relationship_partner_id: string | null;
  conflict_status: string | null;
  aml_status_id: string | null;
  client_status_id: string | null;
  created_from_enquiry_id: string | null;
  merged_into_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  registered_address_json: TenantAddressEntry | null;
  trading_address_json: TenantAddressEntry | null;
  relationship_type_ids_json: string[];
  sector_ids_json: string[];
  dismissed_duplicate_ids_json: string[];
  custom_fields_json: Record<string, unknown>;
  profile_json: Record<string, unknown>;
}

interface DbLinkRow {
  tenant_id: string;
  id: string;
  person_id: string;
  organisation_id: string;
  job_title: string;
  department: string;
  role_within_organisation: string;
  is_primary_contact: boolean;
  is_current: boolean;
  start_date: string | null;
  end_date: string | null;
  contact_status_id: string | null;
  notes: string;
  created_at: Date | string;
  updated_at: Date | string;
  contact_role_ids_json: string[];
  profile_json: Record<string, unknown>;
}

interface DbNoteRow {
  tenant_id: string;
  id: string;
  record_type: string;
  record_id: string;
  body: string;
  visibility: string;
  pinned: boolean;
  created_by_id: string;
  merged_from_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DbMergeHistoryRow {
  tenant_id: string;
  id: string;
  record_type: string;
  survivor_id: string;
  merged_id: string;
  merged_by_id: string;
  merged_at: Date | string;
  summary_json: TenantMergeHistoryRecord;
}

function safePgTimestampIso(iso: string | undefined | null): string {
  if (!iso || typeof iso !== 'string') {
    return new Date().toISOString();
  }
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed)
    ? new Date().toISOString()
    : new Date(parsed).toISOString();
}

function resolvePrimaryEmailLower(emails: readonly TenantEmailEntry[] | undefined): string | null {
  if (!Array.isArray(emails) || emails.length === 0) {
    return null;
  }
  const primary = emails.find((e) => e.isPrimary && e.active !== false && e.address?.trim());
  const firstActive = emails.find((e) => e.active !== false && e.address?.trim());
  const fallback = emails.find((e) => e.address?.trim());
  const chosen = (primary ?? firstActive ?? fallback)?.address?.trim().toLowerCase();
  return chosen || null;
}

function mapPersonRow<TPerson extends TenantPersonRecord = TenantPersonRecord>(
  row: DbPersonRow,
): TPerson {
  const prof = (row.profile_json ?? {}) as Record<string, unknown>;
  const out: TenantPersonRecord = {
    id: row.id,
    recordType: 'person',
    recordOwnerId: (prof.recordOwnerId as string | null) ?? null,
    recordStatusId: (prof.recordStatusId as string) ?? 'record_status.active',
    createdById: (prof.createdById as string) ?? 'system',
    createdAt: (prof.createdAt as string) ?? toIsoString(row.created_at),
    updatedById: (prof.updatedById as string) ?? 'system',
    updatedAt: (prof.updatedAt as string) ?? toIsoString(row.updated_at),
    sourceId: (prof.sourceId as string | null) ?? null,
    lastVerifiedAt: (prof.lastVerifiedAt as string | null) ?? null,
    tags: Array.isArray(prof.tags) ? [...(prof.tags as string[])] : [],
    duplicateStatusId:
      (prof.duplicateStatusId as string) ?? 'duplicate_status.unique',
    notDuplicateOf: Array.isArray(row.dismissed_duplicate_ids_json)
      ? [...row.dismissed_duplicate_ids_json]
      : [],
    possibleMatchIds: Array.isArray(prof.possibleMatchIds)
      ? [...(prof.possibleMatchIds as string[])]
      : [],
    mergedIntoId: row.merged_into_id ?? null,
    lastInteractionAt: (prof.lastInteractionAt as string | null) ?? null,
    customFields:
      row.custom_fields_json && typeof row.custom_fields_json === 'object'
        ? structuredClone(row.custom_fields_json)
        : {},
    titleId: row.title_id ?? null,
    firstName: row.first_name ?? '',
    middleNames: (prof.middleNames as string) ?? '',
    surname: row.surname ?? '',
    preferredName: row.preferred_name ?? '',
    otherNames: Array.isArray(prof.otherNames)
      ? structuredClone(prof.otherNames as TenantOtherNameEntry[])
      : [],
    jobTitle: row.job_title ?? '',
    emails: Array.isArray(row.emails_json)
      ? structuredClone(row.emails_json)
      : [],
    phones: Array.isArray(row.phones_json)
      ? structuredClone(row.phones_json)
      : [],
    preferredContactMethodId:
      (prof.preferredContactMethodId as string | null) ?? null,
    preferredLanguageId: (prof.preferredLanguageId as string | null) ?? null,
    addresses: Array.isArray(row.addresses_json)
      ? structuredClone(row.addresses_json)
      : [],
    website: (prof.website as string) ?? '',
    relationshipOwnerId: (prof.relationshipOwnerId as string | null) ?? null,
    relationshipStatusId:
      row.client_status_id ??
      ((prof.relationshipStatusId as string | null) ?? null),
    relationshipStandingId:
      (prof.relationshipStandingId as string | null) ?? null,
    relationshipRoleIds: Array.isArray(row.relationship_role_ids_json)
      ? [...row.relationship_role_ids_json]
      : [],
    originId: (prof.originId as string | null) ?? null,
    firstKnownAt: (prof.firstKnownAt as string | null) ?? null,
    engagementLevelId: (prof.engagementLevelId as string | null) ?? null,
    interests: (prof.interests as string) ?? '',
    relationshipNotes: (prof.relationshipNotes as string) ?? '',
    marketingConsentId: (prof.marketingConsentId as string | null) ?? null,
    consentRecord: (prof.consentRecord as string) ?? '',
    verificationStatusId:
      row.aml_status_id ??
      ((prof.verificationStatusId as string | null) ?? null),
    verifiedAt:
      row.id_verified_on ?? ((prof.verifiedAt as string | null) ?? null),
    verificationMethodId: (prof.verificationMethodId as string | null) ?? null,
    verificationReviewerId:
      (prof.verificationReviewerId as string | null) ?? null,
    riskReferences: (prof.riskReferences as string) ?? '',
    isEmployee: Boolean(row.is_employee),
    employeeRoleId: row.employee_role_id ?? null,
    departmentId: row.department_id ?? null,
  };

  if (prof.hasDateOfBirth !== false && (row.date_of_birth !== null || prof.hasDateOfBirth === true)) {
    out.dateOfBirth = row.date_of_birth;
  }
  const joinedEmp = row.joined_employment_json ?? null;
  if (joinedEmp !== null || prof.hasEmployment === true) {
    if (joinedEmp !== null) {
      const clonedEmp = structuredClone(joinedEmp);
      if (
        row.joined_payroll_json !== undefined &&
        row.joined_payroll_json !== null
      ) {
        clonedEmp.payroll = structuredClone(row.joined_payroll_json);
      } else if (row.joined_payroll_json === null) {
        delete clonedEmp.payroll;
      }
      out.employment = clonedEmp;
    } else {
      out.employment = null;
    }
  }
  if (row.permission_overrides_json !== null || prof.hasPermissionOverrides === true) {
    out.permissionOverrides =
      row.permission_overrides_json !== null
        ? structuredClone(row.permission_overrides_json)
        : null;
  }
  if (row.entra_object_id !== null || prof.hasEntraObjectId === true) {
    out.entraObjectId = row.entra_object_id;
  }
  if (Array.isArray(prof.employeePermissions)) {
    out.employeePermissions = [...(prof.employeePermissions as string[])];
  }
  if (Array.isArray(prof.documentPermissions)) {
    out.documentPermissions = [...(prof.documentPermissions as string[])];
  }
  if (row.app_role !== null || prof.hasAppRole === true) {
    out.appRole = row.app_role;
  }
  if (Array.isArray(row.roles_json)) {
    out.roles = [...row.roles_json];
  }
  if (typeof prof.demo === 'boolean') {
    out.demo = prof.demo;
  }
  if (prof.showsWorkOfId !== undefined) {
    out.showsWorkOfId = (prof.showsWorkOfId as string | null) ?? null;
  }
  if (Array.isArray(prof.supportsIds)) {
    out.supportsIds = [...(prof.supportsIds as string[])];
  }
  if (row.created_from_enquiry_id !== null || prof.hasCreatedFromEnquiryId === true) {
    out.createdFromEnquiryId = row.created_from_enquiry_id;
  }

  return out as TPerson;
}

function mapOrganisationRow<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
  row: DbOrganisationRow,
): TOrg {
  const prof = (row.profile_json ?? {}) as Record<string, unknown>;
  const out: TenantOrganisationRecord = {
    id: row.id,
    recordType: 'organisation',
    recordOwnerId: (prof.recordOwnerId as string | null) ?? null,
    recordStatusId: (prof.recordStatusId as string) ?? 'record_status.active',
    createdById: (prof.createdById as string) ?? 'system',
    createdAt: (prof.createdAt as string) ?? toIsoString(row.created_at),
    updatedById: (prof.updatedById as string) ?? 'system',
    updatedAt: (prof.updatedAt as string) ?? toIsoString(row.updated_at),
    sourceId: (prof.sourceId as string | null) ?? null,
    lastVerifiedAt: (prof.lastVerifiedAt as string | null) ?? null,
    tags: Array.isArray(prof.tags) ? [...(prof.tags as string[])] : [],
    duplicateStatusId:
      (prof.duplicateStatusId as string) ?? 'duplicate_status.unique',
    notDuplicateOf: Array.isArray(row.dismissed_duplicate_ids_json)
      ? [...row.dismissed_duplicate_ids_json]
      : [],
    possibleMatchIds: Array.isArray(prof.possibleMatchIds)
      ? [...(prof.possibleMatchIds as string[])]
      : [],
    mergedIntoId: row.merged_into_id ?? null,
    lastInteractionAt: (prof.lastInteractionAt as string | null) ?? null,
    customFields:
      row.custom_fields_json && typeof row.custom_fields_json === 'object'
        ? structuredClone(row.custom_fields_json)
        : {},
    legalName: row.legal_name ?? '',
    otherNames: Array.isArray(prof.otherNames)
      ? structuredClone(prof.otherNames as TenantOtherNameEntry[])
      : [],
    organisationTypeId: row.organisation_type_id ?? null,
    companyNumber: row.company_number ?? '',
    vatNumber: row.vat_number ?? '',
    countryOfRegistrationId:
      (prof.countryOfRegistrationId as string | null) ?? null,
    registeredAddress:
      row.registered_address_json !== null
        ? structuredClone(row.registered_address_json)
        : null,
    correspondenceAddress:
      row.trading_address_json !== null
        ? structuredClone(row.trading_address_json)
        : null,
    website: row.website ?? '',
    mainPhone: row.main_phone ?? '',
    generalEmail: row.general_email ?? '',
    parentOrganisationId: row.parent_organisation_id ?? null,
    relationshipPartnerId: row.relationship_partner_id ?? null,
    relationshipTypeIds: Array.isArray(row.relationship_type_ids_json)
      ? [...row.relationship_type_ids_json]
      : [],
    relationshipStatusId:
      row.client_status_id ??
      ((prof.relationshipStatusId as string | null) ?? null),
    relationshipStandingId:
      (prof.relationshipStandingId as string | null) ?? null,
    sectorId:
      Array.isArray(row.sector_ids_json) && row.sector_ids_json.length > 0
        ? (row.sector_ids_json[0] ?? null)
        : ((prof.sectorId as string | null) ?? null),
    clientTierId: (prof.clientTierId as string | null) ?? null,
    originId: (prof.originId as string | null) ?? null,
    relationshipStartedAt:
      (prof.relationshipStartedAt as string | null) ?? null,
    engagementLevelId: (prof.engagementLevelId as string | null) ?? null,
    pipelineStageId: (prof.pipelineStageId as string | null) ?? null,
    bdNotes: (prof.bdNotes as string) ?? '',
    clientReference: row.client_reference ?? '',
    onboardingStatusId: (prof.onboardingStatusId as string | null) ?? null,
    conflictStatusId:
      row.conflict_status ??
      ((prof.conflictStatusId as string | null) ?? null),
    conflictReference: (prof.conflictReference as string) ?? '',
    riskRatingId: (prof.riskRatingId as string | null) ?? null,
    riskAssessmentStatusId:
      (prof.riskAssessmentStatusId as string | null) ?? null,
    verificationStatusId:
      row.aml_status_id ??
      ((prof.verificationStatusId as string | null) ?? null),
    billingAddress:
      prof.billingAddress !== undefined && prof.billingAddress !== null
        ? structuredClone(prof.billingAddress as TenantAddressEntry)
        : null,
    invoicePreferenceId: (prof.invoicePreferenceId as string | null) ?? null,
    paymentTermsId: (prof.paymentTermsId as string | null) ?? null,
    creditControlNotes: (prof.creditControlNotes as string) ?? '',
    engagementTermsRef: (prof.engagementTermsRef as string) ?? '',
    reviewDate: (prof.reviewDate as string | null) ?? null,
    reviewerId: (prof.reviewerId as string | null) ?? null,
  };

  if (Array.isArray(prof.peopleWithSignificantControl)) {
    out.peopleWithSignificantControl = [
      ...(prof.peopleWithSignificantControl as string[]),
    ];
  }
  if (Array.isArray(prof.directors)) {
    out.directors = [...(prof.directors as string[])];
  }
  if (prof.conflictDecision !== undefined) {
    out.conflictDecision =
      prof.conflictDecision !== null
        ? structuredClone(prof.conflictDecision as Record<string, unknown>)
        : null;
  }
  if (row.created_from_enquiry_id !== null || prof.hasCreatedFromEnquiryId === true) {
    out.createdFromEnquiryId = row.created_from_enquiry_id;
  }

  return out as TOrg;
}

function mapLinkRow<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
  row: DbLinkRow,
): TLink {
  const prof = (row.profile_json ?? {}) as Record<string, unknown>;
  const out: TenantPersonOrganisationLinkRecord = {
    id: row.id,
    personId: row.person_id,
    organisationId: row.organisation_id,
    jobTitle: row.job_title ?? '',
    department: row.department ?? '',
    roleWithinOrganisation: row.role_within_organisation ?? '',
    contactRoleIds: Array.isArray(row.contact_role_ids_json)
      ? [...row.contact_role_ids_json]
      : [],
    isPrimaryContact: Boolean(row.is_primary_contact),
    isCurrent: Boolean(row.is_current),
    startDate: row.start_date ?? null,
    endDate: row.end_date ?? null,
    contactStatusId: row.contact_status_id ?? null,
    createdById: (prof.createdById as string) ?? 'system',
    createdAt: (prof.createdAt as string) ?? toIsoString(row.created_at),
    updatedById: (prof.updatedById as string) ?? 'system',
    updatedAt: (prof.updatedAt as string) ?? toIsoString(row.updated_at),
  };
  return out as TLink;
}

function mapNoteRow<TNote extends TenantNoteRecord = TenantNoteRecord>(
  row: DbNoteRow,
): TNote {
  const out: TenantNoteRecord = {
    id: row.id,
    recordType: row.record_type as TenantNoteRecord['recordType'],
    recordId: row.record_id,
    authorId: row.created_by_id,
    at: toIsoString(row.created_at),
    text: row.body ?? '',
    ...(row.merged_from_id !== null ? { mergedFromId: row.merged_from_id } : {}),
  };
  return out as TNote;
}

function mapMergeHistoryRow<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
  row: DbMergeHistoryRow,
): TMerge {
  const summary =
    row.summary_json && typeof row.summary_json === 'object'
      ? structuredClone(row.summary_json)
      : ({} as Partial<TenantMergeHistoryRecord>);
  const out: TenantMergeHistoryRecord = {
    id: row.id,
    recordType: (row.record_type as 'person' | 'organisation') ?? 'person',
    survivorId: row.survivor_id,
    mergedId: row.merged_id,
    mergedLabel: summary.mergedLabel ?? row.merged_id,
    byId: row.merged_by_id,
    at: summary.at ?? toIsoString(row.merged_at),
    fieldsTaken: Array.isArray(summary.fieldsTaken)
      ? [...summary.fieldsTaken]
      : [],
    ...(Array.isArray(summary.pmsLinkConflicts)
      ? { pmsLinkConflicts: structuredClone(summary.pmsLinkConflicts) }
      : {}),
  };
  return out as TMerge;
}

export class TenantPartyRepository extends TenantScopedRepository {
  // ============================================================================
  // Per-Tenant Sequence Allocation (`P-`, `O-`, `L-`, `N-`, `MRG-`)
  // ============================================================================

  private async allocateSequenceIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      prefix: 'P' | 'O' | 'L' | 'N' | 'MRG';
      sequenceName: string;
      tableName: string;
      regexPattern: string;
      substringStart: number;
      count: number;
    },
  ): Promise<string[]> {
    const n = Math.max(0, Math.floor(params.count));
    if (n === 0) return [];

    const maxRes = await tx.query<{ max_num: string | number }>(
      `SELECT GREATEST(
         COALESCE(
           (SELECT MAX(CASE WHEN id ~ $2 THEN SUBSTRING(id FROM ${params.substringStart})::bigint ELSE 0 END)
            FROM public.${params.tableName}
            WHERE tenant_id = $1),
           0
         ),
         COALESCE(
           (SELECT last_value FROM public.tenant_record_sequences WHERE tenant_id = $1 AND counter_key = $3),
           0
         )
       ) AS max_num`,
      [ctx.tenantId, params.regexPattern, params.prefix],
    );
    let currentHigh = Number(maxRes.rows[0]?.max_num ?? 0);

    const allocated: string[] = [];
    for (let i = 0; i < n; i++) {
      let seqVal = 0;
      do {
        const nextRes = await tx.query<{ val: string | number }>(
          `SELECT nextval('public.${params.sequenceName}')::bigint AS val`,
        );
        seqVal = Number(nextRes.rows[0]?.val ?? 1);
      } while (seqVal <= currentHigh);
      currentHigh = seqVal;
      allocated.push(`${params.prefix}-${String(seqVal).padStart(6, '0')}`);
    }

    await tx.query(
      `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
       VALUES ($1, $2, $3::bigint)
       ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
         last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
      [ctx.tenantId, params.prefix, currentHigh],
    );

    return allocated;
  }

  public async allocateNextPersonId(ctx: TenantContext): Promise<string> {
    const ids = await this.allocateNextPersonIds(ctx, 1);
    return ids[0]!;
  }

  public async allocateNextPersonIds(
    ctx: TenantContext,
    count: number,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateSequenceIdsInTx(tx, ctx, {
        prefix: 'P',
        sequenceName: 'tenant_person_id_seq',
        tableName: 'people',
        regexPattern: '^P-[0-9]+$',
        substringStart: 3,
        count,
      }),
    );
  }

  public async allocateNextOrganisationId(ctx: TenantContext): Promise<string> {
    const ids = await this.allocateNextOrganisationIds(ctx, 1);
    return ids[0]!;
  }

  public async allocateNextOrganisationIds(
    ctx: TenantContext,
    count: number,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateSequenceIdsInTx(tx, ctx, {
        prefix: 'O',
        sequenceName: 'tenant_organisation_id_seq',
        tableName: 'organisations',
        regexPattern: '^O-[0-9]+$',
        substringStart: 3,
        count,
      }),
    );
  }

  public async allocateNextLinkId(ctx: TenantContext): Promise<string> {
    const ids = await this.allocateNextLinkIds(ctx, 1);
    return ids[0]!;
  }

  public async allocateNextLinkIds(
    ctx: TenantContext,
    count: number,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateSequenceIdsInTx(tx, ctx, {
        prefix: 'L',
        sequenceName: 'tenant_link_id_seq',
        tableName: 'person_organisation_links',
        regexPattern: '^L-[0-9]+$',
        substringStart: 3,
        count,
      }),
    );
  }

  public async allocateNextNoteId(ctx: TenantContext): Promise<string> {
    const ids = await this.allocateNextNoteIds(ctx, 1);
    return ids[0]!;
  }

  public async allocateNextNoteIds(
    ctx: TenantContext,
    count: number,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateSequenceIdsInTx(tx, ctx, {
        prefix: 'N',
        sequenceName: 'tenant_note_id_seq',
        tableName: 'notes',
        regexPattern: '^N-[0-9]+$',
        substringStart: 3,
        count,
      }),
    );
  }

  public async allocateNextMergeHistoryId(ctx: TenantContext): Promise<string> {
    const ids = await this.allocateNextMergeHistoryIds(ctx, 1);
    return ids[0]!;
  }

  public async allocateNextMergeHistoryIds(
    ctx: TenantContext,
    count: number,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateSequenceIdsInTx(tx, ctx, {
        prefix: 'MRG',
        sequenceName: 'tenant_merge_history_id_seq',
        tableName: 'merge_history',
        regexPattern: '^MRG-[0-9]+$',
        substringStart: 5,
        count,
      }),
    );
  }

  // ============================================================================
  // People & `person_emails` (`R410`)
  // ============================================================================

  private async syncPersonEmailsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    person: TenantPersonRecord,
  ): Promise<void> {
    await tx.query(
      "DELETE FROM public.person_emails WHERE tenant_id = $1 AND person_id = $2 AND source = 'contact_email'",
      [ctx.tenantId, person.id],
    );

    const isTombstoned = Boolean(person.mergedIntoId);
    const contactEmailsByLower = new Map<
      string,
      { isPrimary: boolean; active: boolean }
    >();

    for (const entry of person.emails ?? []) {
      const lower = entry.address?.trim().toLowerCase();
      if (!lower) continue;
      const entryActive = !isTombstoned && entry.active !== false;
      const entryPrimary = Boolean(entry.isPrimary);
      const existing = contactEmailsByLower.get(lower);
      if (!existing) {
        contactEmailsByLower.set(lower, {
          isPrimary: entryPrimary,
          active: entryActive,
        });
      } else {
        contactEmailsByLower.set(lower, {
          isPrimary: existing.isPrimary || entryPrimary,
          active: existing.active || entryActive,
        });
      }
    }

    for (const [emailLower, meta] of contactEmailsByLower.entries()) {
      await tx.query(
        `INSERT INTO public.person_emails (
           tenant_id, person_id, email_lower, source, is_primary, active, updated_at
         ) VALUES ($1, $2, $3, 'contact_email', $4, $5, NOW())
         ON CONFLICT (tenant_id, person_id, email_lower, source) DO UPDATE SET
           is_primary = EXCLUDED.is_primary,
           active = EXCLUDED.active,
           updated_at = NOW()`,
        [ctx.tenantId, person.id, emailLower, meta.isPrimary, meta.active],
      );
    }
  }

  private async upsertPersonInTx<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    person: TPerson,
  ): Promise<TPerson> {
    const employment = (person.employment ?? null) as Record<string, unknown> | null;
    const feeEarner = (employment?.feeEarner ?? null) as Record<string, unknown> | null;
    const rightToWork = (employment?.rightToWork ?? null) as Record<string, unknown> | null;
    const roleType = employment?.roleType as string | undefined;

    const officeId = (employment?.officeId as string | null) ?? null;
    const supervisorId =
      (employment?.supervisingPartnerId as string | null) ??
      (employment?.lineManagerId as string | null) ??
      null;
    const isFeeEarner = Boolean(
      roleType === 'Fee earner' ||
        roleType === 'Partner/Member' ||
        feeEarner !== null,
    );
    const defaultHourlyRateGbp =
      typeof feeEarner?.chargeOutRateGbp === 'number'
        ? feeEarner.chargeOutRateGbp
        : null;
    const idExpiryDate = (rightToWork?.expiryDate as string | null) ?? null;

    const profileJson: Record<string, unknown> = {
      recordOwnerId: person.recordOwnerId ?? null,
      recordStatusId: person.recordStatusId ?? 'record_status.active',
      createdById: person.createdById ?? 'system',
      createdAt: person.createdAt,
      updatedById: person.updatedById ?? 'system',
      updatedAt: person.updatedAt,
      sourceId: person.sourceId ?? null,
      lastVerifiedAt: person.lastVerifiedAt ?? null,
      tags: person.tags ?? [],
      duplicateStatusId: person.duplicateStatusId ?? 'duplicate_status.unique',
      possibleMatchIds: person.possibleMatchIds ?? [],
      lastInteractionAt: person.lastInteractionAt ?? null,
      middleNames: person.middleNames ?? '',
      otherNames: person.otherNames ?? [],
      preferredContactMethodId: person.preferredContactMethodId ?? null,
      preferredLanguageId: person.preferredLanguageId ?? null,
      website: person.website ?? '',
      relationshipOwnerId: person.relationshipOwnerId ?? null,
      relationshipStatusId: person.relationshipStatusId ?? null,
      relationshipStandingId: person.relationshipStandingId ?? null,
      originId: person.originId ?? null,
      firstKnownAt: person.firstKnownAt ?? null,
      engagementLevelId: person.engagementLevelId ?? null,
      interests: person.interests ?? '',
      relationshipNotes: person.relationshipNotes ?? '',
      marketingConsentId: person.marketingConsentId ?? null,
      consentRecord: person.consentRecord ?? '',
      verificationStatusId: person.verificationStatusId ?? null,
      verifiedAt: person.verifiedAt ?? null,
      verificationMethodId: person.verificationMethodId ?? null,
      verificationReviewerId: person.verificationReviewerId ?? null,
      riskReferences: person.riskReferences ?? '',
      hasDateOfBirth: Object.prototype.hasOwnProperty.call(person, 'dateOfBirth'),
      hasEmployment: Object.prototype.hasOwnProperty.call(person, 'employment'),
      hasPermissionOverrides: Object.prototype.hasOwnProperty.call(
        person,
        'permissionOverrides',
      ),
      hasEntraObjectId: Object.prototype.hasOwnProperty.call(
        person,
        'entraObjectId',
      ),
      hasAppRole: Object.prototype.hasOwnProperty.call(person, 'appRole'),
      hasCreatedFromEnquiryId: Object.prototype.hasOwnProperty.call(
        person,
        'createdFromEnquiryId',
      ),
      ...(person.employeePermissions !== undefined
        ? { employeePermissions: person.employeePermissions }
        : {}),
      ...(person.documentPermissions !== undefined
        ? { documentPermissions: person.documentPermissions }
        : {}),
      ...(person.demo !== undefined ? { demo: person.demo } : {}),
      ...(person.showsWorkOfId !== undefined
        ? { showsWorkOfId: person.showsWorkOfId }
        : {}),
      ...(person.supportsIds !== undefined
        ? { supportsIds: person.supportsIds }
        : {}),
    };

    const otherNamesSummary = (person.otherNames ?? [])
      .map((o) => o.name)
      .filter(Boolean)
      .join('; ');
    const cleanEntraOid = person.entraObjectId?.trim() || null;
    const personLookupKeys = computePersonLookupKeys(person);

    const res = await tx.query<DbPersonRow>(
      `INSERT INTO public.people (${PEOPLE_EXPLICIT_COLUMNS},
         phone_last9_keys, postcode_keys, phonetic_keys
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11,
         $12, $13, $14, $15,
         $16, $17, $18, $19,
         $20, $21, $22, $23,
         $24, $25, $26::timestamptz, $27::timestamptz,
         $28::jsonb, $29::jsonb, $30::jsonb, $31::jsonb,
         $32::jsonb, $33::jsonb, $34::jsonb,
         $35::jsonb, $36::jsonb,
         $37::text[], $38::text[], $39::text[]
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         first_name = EXCLUDED.first_name,
         preferred_name = EXCLUDED.preferred_name,
         other_names = EXCLUDED.other_names,
         surname = EXCLUDED.surname,
         title_id = EXCLUDED.title_id,
         date_of_birth = EXCLUDED.date_of_birth,
         is_employee = EXCLUDED.is_employee,
         employee_role_id = EXCLUDED.employee_role_id,
         app_role = EXCLUDED.app_role,
         entra_object_id = EXCLUDED.entra_object_id,
         primary_email_lower = EXCLUDED.primary_email_lower,
         job_title = EXCLUDED.job_title,
         department_id = EXCLUDED.department_id,
         office_id = EXCLUDED.office_id,
         supervisor_id = EXCLUDED.supervisor_id,
         is_fee_earner = EXCLUDED.is_fee_earner,
         default_hourly_rate_gbp = EXCLUDED.default_hourly_rate_gbp,
         client_status_id = EXCLUDED.client_status_id,
         aml_status_id = EXCLUDED.aml_status_id,
         id_verified_on = EXCLUDED.id_verified_on,
         id_expiry_date = EXCLUDED.id_expiry_date,
         created_from_enquiry_id = EXCLUDED.created_from_enquiry_id,
         merged_into_id = EXCLUDED.merged_into_id,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         emails_json = EXCLUDED.emails_json,
         phones_json = EXCLUDED.phones_json,
         addresses_json = EXCLUDED.addresses_json,
         relationship_role_ids_json = EXCLUDED.relationship_role_ids_json,
         roles_json = EXCLUDED.roles_json,
         permission_overrides_json = EXCLUDED.permission_overrides_json,
         dismissed_duplicate_ids_json = EXCLUDED.dismissed_duplicate_ids_json,
         custom_fields_json = EXCLUDED.custom_fields_json,
         profile_json = EXCLUDED.profile_json,
         phone_last9_keys = EXCLUDED.phone_last9_keys,
         postcode_keys = EXCLUDED.postcode_keys,
         phonetic_keys = EXCLUDED.phonetic_keys
       RETURNING ${PEOPLE_EXPLICIT_COLUMNS}`,
      [
        ctx.tenantId,
        person.id,
        person.firstName ?? '',
        person.preferredName ?? '',
        otherNamesSummary,
        person.surname ?? '',
        person.titleId ?? null,
        person.dateOfBirth ?? null,
        Boolean(person.isEmployee),
        person.employeeRoleId ?? null,
        person.appRole ?? null,
        cleanEntraOid,
        resolvePrimaryEmailLower(person.emails),
        person.jobTitle ?? '',
        person.departmentId ?? null,
        officeId,
        supervisorId,
        isFeeEarner,
        defaultHourlyRateGbp,
        person.relationshipStatusId ?? null,
        person.verificationStatusId ?? null,
        person.verifiedAt ?? null,
        idExpiryDate,
        person.createdFromEnquiryId ?? null,
        person.mergedIntoId ?? null,
        safePgTimestampIso(person.createdAt),
        safePgTimestampIso(person.updatedAt),
        JSON.stringify(person.emails ?? []),
        JSON.stringify(person.phones ?? []),
        JSON.stringify(person.addresses ?? []),
        JSON.stringify(person.relationshipRoleIds ?? []),
        person.roles !== undefined ? JSON.stringify(person.roles) : null,
        person.permissionOverrides !== undefined &&
        person.permissionOverrides !== null
          ? JSON.stringify(person.permissionOverrides)
          : null,
        JSON.stringify(person.notDuplicateOf ?? []),
        JSON.stringify(person.customFields ?? {}),
        JSON.stringify(profileJson),
        personLookupKeys.phoneLast9Keys,
        personLookupKeys.postcodeKeys,
        personLookupKeys.phoneticKeys,
      ],
    );

    const saved = res.rows[0];
    if (!saved) {
      throw new Error(
        'TENANCY_ISOLATION_ERROR: Person row could not be persisted.',
      );
    }
    this.assertRowTenant(ctx, saved.tenant_id, 'Person');
    await this.syncPersonEmailsInTx(tx, ctx, person);

    const isTombstoned = Boolean(person.mergedIntoId);
    if (person.employment !== undefined && person.employment !== null) {
      await upsertPersonEmploymentAndPayrollInTx(
        tx,
        ctx,
        person.id,
        person.employment as Record<string, unknown>,
        {
          updatedById: person.updatedById,
          updatedAt: person.updatedAt,
          isMergedOrTombstoned: isTombstoned,
        },
      );
      const empObj = person.employment as Record<string, unknown>;
      saved.joined_employment_json = structuredClone(empObj);
      if (empObj.payroll && typeof empObj.payroll === 'object') {
        saved.joined_payroll_json = structuredClone(
          empObj.payroll as Record<string, unknown>,
        );
      }
    } else if (person.employment === null) {
      await syncPersonFirmWorkEmailInTx(tx, ctx, person.id, null, {
        isMergedOrTombstoned: isTombstoned,
      });
      saved.joined_employment_json = null;
    } else {
      const hrRes = await tx.query<{
        tenant_id: string;
        employment_json: Record<string, unknown> | null;
        payroll_json: Record<string, unknown> | null;
      }>(
        `SELECT eer.tenant_id, eer.employment_json, esr.payroll_json
         FROM public.employee_employment_records eer
         LEFT JOIN public.employee_sensitive_records esr
           ON esr.tenant_id = eer.tenant_id AND esr.person_id = eer.person_id
         WHERE eer.tenant_id = $1 AND eer.person_id = $2`,
        [ctx.tenantId, person.id],
      );
      const hrRow = hrRes.rows[0];
      if (hrRow) {
        this.assertRowTenant(
          ctx,
          hrRow.tenant_id,
          'employee_employment_records',
        );
        saved.joined_employment_json = hrRow.employment_json;
        saved.joined_payroll_json = hrRow.payroll_json;
        await syncPersonFirmWorkEmailInTx(
          tx,
          ctx,
          person.id,
          hrRow.employment_json,
          { isMergedOrTombstoned: isTombstoned },
        );
      }
    }

    return mapPersonRow<TPerson>(saved);
  }

  public async putPerson<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    person: TPerson,
  ): Promise<TPerson> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.upsertPersonInTx<TPerson>(tx, ctx, person),
    );
  }

  public async putPeople<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    people: readonly TPerson[],
  ): Promise<TPerson[]> {
    if (people.length === 0) return [];
    return this.withTenantTransaction(ctx, async (tx) => {
      const out: TPerson[] = [];
      let maxNum = 0;
      for (const person of people) {
        out.push(await this.upsertPersonInTx<TPerson>(tx, ctx, person));
        const match = /^P-(\d+)$/.exec(person.id);
        if (match?.[1]) {
          const n = Number.parseInt(match[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      if (maxNum > 0) {
        await tx.query(
          `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
           VALUES ($1, 'P', $2::bigint)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
             last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
          [ctx.tenantId, maxNum],
        );
      }
      return out;
    });
  }

  public async getPersonById<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    id: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TPerson | null> {
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildPersonVisibleSql('p', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, id]
        : [ctx.tenantId, id, viewerId];
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE p.tenant_id = $1 AND p.id = $2${barrierClause}`,
        params,
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'Person');
      return mapPersonRow<TPerson>(row);
    });
  }

  public async getPersonByEntraObjectId<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    entraObjectId: string,
  ): Promise<TPerson | null> {
    const cleanOid = entraObjectId?.trim();
    if (!cleanOid) return null;
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE p.tenant_id = $1
           AND lower(p.entra_object_id) = lower($2)
           AND p.merged_into_id IS NULL
         ORDER BY p.id ASC
         LIMIT 1`,
        [ctx.tenantId, cleanOid],
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'Person');
      return mapPersonRow<TPerson>(row);
    });
  }

  public async findActivePeopleByEmail<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    email: string,
  ): Promise<TPerson[]> {
    const cleanLower = email?.trim().toLowerCase();
    if (!cleanLower) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE p.tenant_id = $1
           AND p.merged_into_id IS NULL
           AND EXISTS (
             SELECT 1
             FROM public.person_emails pe
             WHERE pe.tenant_id = p.tenant_id
               AND pe.person_id = p.id
               AND pe.email_lower = $2
               AND pe.active = TRUE
           )
         ORDER BY p.id ASC`,
        [ctx.tenantId, cleanLower],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  public async listPersonEmails(
    ctx: TenantContext,
    personId: string,
  ): Promise<TenantPersonEmailRow[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{
        tenant_id: string;
        person_id: string;
        email_lower: string;
        source: 'contact_email' | 'firm_work_email';
        is_primary: boolean;
        active: boolean;
        updated_at: Date | string;
      }>(
        `SELECT *
         FROM public.person_emails
         WHERE tenant_id = $1 AND person_id = $2
         ORDER BY email_lower ASC, source ASC`,
        [ctx.tenantId, personId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'PersonEmail');
        return {
          tenantId: row.tenant_id,
          personId: row.person_id,
          emailLower: row.email_lower,
          source: row.source,
          isPrimary: Boolean(row.is_primary),
          active: Boolean(row.active),
          updatedAt: toIsoString(row.updated_at),
        };
      });
    });
  }

  public async listAllPeople<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    options?: {
      includeMerged?: boolean;
      employeesOnly?: boolean;
      employeesAndLeaversOnly?: boolean;
    } & PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const includeMerged = options?.includeMerged ?? true;
    const employeesOnly = options?.employeesOnly ?? false;
    const employeesAndLeaversOnly = options?.employeesAndLeaversOnly ?? false;
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['p.tenant_id = $1'];
      const params: unknown[] = [ctx.tenantId];
      if (!includeMerged) {
        clauses.push('p.merged_into_id IS NULL');
      }
      if (employeesOnly) {
        clauses.push('p.is_employee = TRUE');
      } else if (employeesAndLeaversOnly) {
        clauses.push(
          `(p.is_employee = TRUE OR EXISTS (SELECT 1 FROM public.employee_employment_records eer_chk WHERE eer_chk.tenant_id = p.tenant_id AND eer_chk.person_id = p.id))`,
        );
      }
      if (!includeRestricted) {
        params.push(viewerId);
        clauses.push(buildPersonVisibleSql('p', params.length));
      }
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE ${clauses.join(' AND ')}
         ORDER BY p.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  public async deletePersonById(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const handoverCheck = await tx.query<{ exists_flag: number }>(
        `SELECT 1 AS exists_flag
           FROM public.matter_handovers
          WHERE tenant_id = $1
            AND (
              from_person_id = $2
              OR to_person_id = $2
              OR undertakings_to_person_id = $2
              OR proposed_by_id = $2
              OR decided_by_id = $2
              OR confirmed_by_id = $2
            )
          LIMIT 1`,
        [ctx.tenantId, id],
      );
      if (handoverCheck.rows.length > 0) {
        const err = new Error(
          'This person is referenced by matter handover records and cannot be deleted.',
        ) as Error & { code: string };
        err.code = 'PERSON_HAS_HANDOVER_RECORDS';
        throw err;
      }
      await tx.query(
        'DELETE FROM public.person_emails WHERE tenant_id = $1 AND person_id = $2',
        [ctx.tenantId, id],
      );
      const del = await tx.query(
        'DELETE FROM public.people WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      return del.rowCount > 0;
    });
  }

  // ============================================================================
  // Organisations
  // ============================================================================

  /**
   * Validates that setting `parentOrganisationId` on `organisationId` points to an active
   * (`merged_into_id IS NULL`) organisation in the tenant and introduces no direct or
   * transitive hierarchy cycles (`ORGANISATION_PARENT_CYCLE` / `INVALID_PARENT_ORGANISATION`).
   */
  public async validateOrganisationParentLinkInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    organisationId: string | null | undefined,
    parentOrganisationId: string | null | undefined,
  ): Promise<void> {
    const parentId = parentOrganisationId?.trim() || null;
    if (!parentId) {
      return;
    }
    const selfId = organisationId?.trim() || null;
    if (selfId && parentId === selfId) {
      const err = new Error(
        `${ORGANISATION_PARENT_CYCLE_CODE}: An organisation cannot be its own parent.`,
      ) as Error & { code: string };
      err.code = ORGANISATION_PARENT_CYCLE_CODE;
      throw err;
    }

    const initialRes = await tx.query<{
      tenant_id: string;
      id: string;
      merged_into_id: string | null;
      parent_organisation_id: string | null;
    }>(
      `SELECT tenant_id, id, merged_into_id, parent_organisation_id
       FROM public.organisations
       WHERE tenant_id = $1 AND id = $2`,
      [ctx.tenantId, parentId],
    );
    const initialRow = initialRes.rows[0];
    if (!initialRow) {
      const err = new Error(
        `${INVALID_PARENT_ORGANISATION_CODE}: Parent organisation "${parentId}" was not found in this tenant.`,
      ) as Error & { code: string };
      err.code = INVALID_PARENT_ORGANISATION_CODE;
      throw err;
    }
    this.assertRowTenant(ctx, initialRow.tenant_id, 'organisations.validateParentLinkInitial');
    if (initialRow.merged_into_id) {
      const err = new Error(
        `${INVALID_PARENT_ORGANISATION_CODE}: Parent organisation "${parentId}" has been merged/deactivated and cannot be linked as a parent group.`,
      ) as Error & { code: string };
      err.code = INVALID_PARENT_ORGANISATION_CODE;
      throw err;
    }

    const visited = new Set<string>([initialRow.id]);
    let cursorParentId = initialRow.parent_organisation_id;
    let hops = 0;

    while (cursorParentId && hops < 50) {
      hops += 1;
      if (selfId && cursorParentId === selfId) {
        const err = new Error(
          `${ORGANISATION_PARENT_CYCLE_CODE}: Linking "${parentId}" as parent of "${selfId}" would create a cyclic organisation hierarchy.`,
        ) as Error & { code: string };
        err.code = ORGANISATION_PARENT_CYCLE_CODE;
        throw err;
      }
      if (visited.has(cursorParentId)) {
        const err = new Error(
          `${ORGANISATION_PARENT_CYCLE_CODE}: Organisation parent hierarchy contains a cycle at "${cursorParentId}".`,
        ) as Error & { code: string };
        err.code = ORGANISATION_PARENT_CYCLE_CODE;
        throw err;
      }
      visited.add(cursorParentId);

      const ancestorRes = await tx.query<{
        tenant_id: string;
        id: string;
        merged_into_id: string | null;
        parent_organisation_id: string | null;
      }>(
        `SELECT tenant_id, id, merged_into_id, parent_organisation_id
         FROM public.organisations
         WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, cursorParentId],
      );
      const ancestor = ancestorRes.rows[0];
      if (!ancestor) {
        break;
      }
      this.assertRowTenant(ctx, ancestor.tenant_id, 'organisations.validateParentLinkAncestor');
      if (ancestor.merged_into_id) {
        break;
      }
      cursorParentId = ancestor.parent_organisation_id;
    }
  }

  public async validateOrganisationParentLink(
    ctx: TenantContext,
    organisationId: string | null | undefined,
    parentOrganisationId: string | null | undefined,
  ): Promise<void> {
    await this.withTenantReadTransaction(ctx, (tx) =>
      this.validateOrganisationParentLinkInTx(tx, ctx, organisationId, parentOrganisationId),
    );
  }

  private async upsertOrganisationInTx<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    org: TOrg,
  ): Promise<TOrg> {
    if (org.parentOrganisationId && org.parentOrganisationId === org.id) {
      const err = new Error(
        `${ORGANISATION_PARENT_CYCLE_CODE}: Organisation "${org.id}" cannot reference itself as its parent organisation.`,
      ) as Error & { code: string };
      err.code = ORGANISATION_PARENT_CYCLE_CODE;
      throw err;
    }
    const profileJson: Record<string, unknown> = {
      recordOwnerId: org.recordOwnerId ?? null,
      recordStatusId: org.recordStatusId ?? 'record_status.active',
      createdById: org.createdById ?? 'system',
      createdAt: org.createdAt,
      updatedById: org.updatedById ?? 'system',
      updatedAt: org.updatedAt,
      sourceId: org.sourceId ?? null,
      lastVerifiedAt: org.lastVerifiedAt ?? null,
      tags: org.tags ?? [],
      duplicateStatusId: org.duplicateStatusId ?? 'duplicate_status.unique',
      possibleMatchIds: org.possibleMatchIds ?? [],
      lastInteractionAt: org.lastInteractionAt ?? null,
      otherNames: org.otherNames ?? [],
      countryOfRegistrationId: org.countryOfRegistrationId ?? null,
      relationshipStatusId: org.relationshipStatusId ?? null,
      relationshipStandingId: org.relationshipStandingId ?? null,
      sectorId: org.sectorId ?? null,
      clientTierId: org.clientTierId ?? null,
      originId: org.originId ?? null,
      relationshipStartedAt: org.relationshipStartedAt ?? null,
      engagementLevelId: org.engagementLevelId ?? null,
      pipelineStageId: org.pipelineStageId ?? null,
      bdNotes: org.bdNotes ?? '',
      onboardingStatusId: org.onboardingStatusId ?? null,
      conflictStatusId: org.conflictStatusId ?? null,
      conflictReference: org.conflictReference ?? '',
      riskRatingId: org.riskRatingId ?? null,
      riskAssessmentStatusId: org.riskAssessmentStatusId ?? null,
      verificationStatusId: org.verificationStatusId ?? null,
      billingAddress: org.billingAddress ?? null,
      invoicePreferenceId: org.invoicePreferenceId ?? null,
      paymentTermsId: org.paymentTermsId ?? null,
      creditControlNotes: org.creditControlNotes ?? '',
      engagementTermsRef: org.engagementTermsRef ?? '',
      reviewDate: org.reviewDate ?? null,
      reviewerId: org.reviewerId ?? null,
      hasCreatedFromEnquiryId: Object.prototype.hasOwnProperty.call(
        org,
        'createdFromEnquiryId',
      ),
      ...(org.peopleWithSignificantControl !== undefined
        ? { peopleWithSignificantControl: org.peopleWithSignificantControl }
        : {}),
      ...(org.directors !== undefined ? { directors: org.directors } : {}),
      ...(org.conflictDecision !== undefined
        ? { conflictDecision: org.conflictDecision }
        : {}),
    };

    const tradingName = org.otherNames?.[0]?.name ?? '';
    const sectorIds = org.sectorId ? [org.sectorId] : [];
    const orgLookupKeys = computeOrganisationLookupKeys(org);

    const res = await tx.query<DbOrganisationRow>(
      `INSERT INTO public.organisations (
         tenant_id, id, legal_name, trading_name, organisation_type_id,
         company_number, vat_number, client_reference, general_email,
         main_phone, website, parent_organisation_id, relationship_partner_id,
         conflict_status, aml_status_id, client_status_id, created_from_enquiry_id,
         merged_into_id, created_at, updated_at, registered_address_json,
         trading_address_json, relationship_type_ids_json, sector_ids_json,
         dismissed_duplicate_ids_json, custom_fields_json, profile_json,
         norm_company_number, email_domains, phone_last9_keys, postcode_keys, phonetic_keys
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16, $17,
         $18, $19::timestamptz, $20::timestamptz, $21::jsonb,
         $22::jsonb, $23::jsonb, $24::jsonb,
         $25::jsonb, $26::jsonb, $27::jsonb,
         $28, $29::text[], $30::text[], $31::text[], $32::text[]
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         legal_name = EXCLUDED.legal_name,
         trading_name = EXCLUDED.trading_name,
         organisation_type_id = EXCLUDED.organisation_type_id,
         company_number = EXCLUDED.company_number,
         vat_number = EXCLUDED.vat_number,
         client_reference = EXCLUDED.client_reference,
         general_email = EXCLUDED.general_email,
         main_phone = EXCLUDED.main_phone,
         website = EXCLUDED.website,
         parent_organisation_id = EXCLUDED.parent_organisation_id,
         relationship_partner_id = EXCLUDED.relationship_partner_id,
         conflict_status = EXCLUDED.conflict_status,
         aml_status_id = EXCLUDED.aml_status_id,
         client_status_id = EXCLUDED.client_status_id,
         created_from_enquiry_id = EXCLUDED.created_from_enquiry_id,
         merged_into_id = EXCLUDED.merged_into_id,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         registered_address_json = EXCLUDED.registered_address_json,
         trading_address_json = EXCLUDED.trading_address_json,
         relationship_type_ids_json = EXCLUDED.relationship_type_ids_json,
         sector_ids_json = EXCLUDED.sector_ids_json,
         dismissed_duplicate_ids_json = EXCLUDED.dismissed_duplicate_ids_json,
         custom_fields_json = EXCLUDED.custom_fields_json,
         profile_json = EXCLUDED.profile_json,
         norm_company_number = EXCLUDED.norm_company_number,
         email_domains = EXCLUDED.email_domains,
         phone_last9_keys = EXCLUDED.phone_last9_keys,
         postcode_keys = EXCLUDED.postcode_keys,
         phonetic_keys = EXCLUDED.phonetic_keys
       RETURNING *`,
      [
        ctx.tenantId,
        org.id,
        org.legalName ?? '',
        tradingName,
        org.organisationTypeId ?? null,
        org.companyNumber ?? '',
        org.vatNumber ?? '',
        org.clientReference ?? '',
        org.generalEmail ?? '',
        org.mainPhone ?? '',
        org.website ?? '',
        org.parentOrganisationId ?? null,
        org.relationshipPartnerId ?? null,
        org.conflictStatusId ?? null,
        org.verificationStatusId ?? null,
        org.relationshipStatusId ?? null,
        org.createdFromEnquiryId ?? null,
        org.mergedIntoId ?? null,
        safePgTimestampIso(org.createdAt),
        safePgTimestampIso(org.updatedAt),
        org.registeredAddress ? JSON.stringify(org.registeredAddress) : null,
        org.correspondenceAddress
          ? JSON.stringify(org.correspondenceAddress)
          : null,
        JSON.stringify(org.relationshipTypeIds ?? []),
        JSON.stringify(sectorIds),
        JSON.stringify(org.notDuplicateOf ?? []),
        JSON.stringify(org.customFields ?? {}),
        JSON.stringify(profileJson),
        orgLookupKeys.normCompanyNumber,
        orgLookupKeys.emailDomains,
        orgLookupKeys.phoneLast9Keys,
        orgLookupKeys.postcodeKeys,
        orgLookupKeys.phoneticKeys,
      ],
    );

    const saved = res.rows[0];
    if (!saved) {
      throw new Error(
        'TENANCY_ISOLATION_ERROR: Organisation row could not be persisted.',
      );
    }
    this.assertRowTenant(ctx, saved.tenant_id, 'Organisation');
    return mapOrganisationRow<TOrg>(saved);
  }

  public async putOrganisation<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    org: TOrg,
  ): Promise<TOrg> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.upsertOrganisationInTx<TOrg>(tx, ctx, org),
    );
  }

  public async putOrganisations<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    orgs: readonly TOrg[],
  ): Promise<TOrg[]> {
    if (orgs.length === 0) return [];
    return this.withTenantTransaction(ctx, async (tx) => {
      const out: TOrg[] = [];
      let maxNum = 0;
      for (const org of orgs) {
        out.push(await this.upsertOrganisationInTx<TOrg>(tx, ctx, org));
        const match = /^O-(\d+)$/.exec(org.id);
        if (match?.[1]) {
          const n = Number.parseInt(match[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      if (maxNum > 0) {
        await tx.query(
          `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
           VALUES ($1, 'O', $2::bigint)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
             last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
          [ctx.tenantId, maxNum],
        );
      }
      return out;
    });
  }

  public async getOrganisationById<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    id: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TOrg | null> {
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('o', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, id]
        : [ctx.tenantId, id, viewerId];
      const res = await tx.query<DbOrganisationRow>(
        `SELECT o.* FROM public.organisations o WHERE o.tenant_id = $1 AND o.id = $2${barrierClause}`,
        params,
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
      return mapOrganisationRow<TOrg>(row);
    });
  }

  public async listAllOrganisations<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    options?: { includeMerged?: boolean } & PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const includeMerged = options?.includeMerged ?? true;
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['o.tenant_id = $1'];
      const params: unknown[] = [ctx.tenantId];
      if (!includeMerged) {
        clauses.push('o.merged_into_id IS NULL');
      }
      if (!includeRestricted) {
        params.push(viewerId);
        clauses.push(buildOrganisationVisibleSql('o', params.length));
      }
      const res = await tx.query<DbOrganisationRow>(
        `SELECT o.* FROM public.organisations o WHERE ${clauses.join(' AND ')} ORDER BY o.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  public async deleteOrganisationById(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const del = await tx.query(
        'DELETE FROM public.organisations WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      return del.rowCount > 0;
    });
  }

  // ============================================================================
  // Person–Organisation Links (`person_organisation_links`)
  // ============================================================================

  private async upsertLinkInTx<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    link: TLink,
  ): Promise<TLink> {
    const profileJson = {
      createdById: link.createdById ?? 'system',
      createdAt: link.createdAt,
      updatedById: link.updatedById ?? 'system',
      updatedAt: link.updatedAt,
    };

    const res = await tx.query<DbLinkRow>(
      `INSERT INTO public.person_organisation_links (
         tenant_id, id, person_id, organisation_id, job_title, department,
         role_within_organisation, is_primary_contact, is_current, start_date,
         end_date, contact_status_id, notes, created_at, updated_at,
         contact_role_ids_json, profile_json
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, '', $13::timestamptz, $14::timestamptz,
         $15::jsonb, $16::jsonb
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         person_id = EXCLUDED.person_id,
         organisation_id = EXCLUDED.organisation_id,
         job_title = EXCLUDED.job_title,
         department = EXCLUDED.department,
         role_within_organisation = EXCLUDED.role_within_organisation,
         is_primary_contact = EXCLUDED.is_primary_contact,
         is_current = EXCLUDED.is_current,
         start_date = EXCLUDED.start_date,
         end_date = EXCLUDED.end_date,
         contact_status_id = EXCLUDED.contact_status_id,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         contact_role_ids_json = EXCLUDED.contact_role_ids_json,
         profile_json = EXCLUDED.profile_json
       RETURNING *`,
      [
        ctx.tenantId,
        link.id,
        link.personId,
        link.organisationId,
        link.jobTitle ?? '',
        link.department ?? '',
        link.roleWithinOrganisation ?? '',
        Boolean(link.isPrimaryContact),
        Boolean(link.isCurrent),
        link.startDate ?? null,
        link.endDate ?? null,
        link.contactStatusId ?? null,
        safePgTimestampIso(link.createdAt),
        safePgTimestampIso(link.updatedAt),
        JSON.stringify(link.contactRoleIds ?? []),
        JSON.stringify(profileJson),
      ],
    );

    const saved = res.rows[0];
    if (!saved) {
      throw new Error(
        'TENANCY_ISOLATION_ERROR: PersonOrganisationLink row could not be persisted.',
      );
    }
    this.assertRowTenant(ctx, saved.tenant_id, 'PersonOrganisationLink');
    return mapLinkRow<TLink>(saved);
  }

  public async putLink<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    link: TLink,
  ): Promise<TLink> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.upsertLinkInTx<TLink>(tx, ctx, link),
    );
  }

  public async putLinks<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    links: readonly TLink[],
  ): Promise<TLink[]> {
    if (links.length === 0) return [];
    return this.withTenantTransaction(ctx, async (tx) => {
      const out: TLink[] = [];
      let maxNum = 0;
      for (const link of links) {
        out.push(await this.upsertLinkInTx<TLink>(tx, ctx, link));
        const match = /^L-(\d+)$/.exec(link.id);
        if (match?.[1]) {
          const n = Number.parseInt(match[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      if (maxNum > 0) {
        await tx.query(
          `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
           VALUES ($1, 'L', $2::bigint)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
             last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
          [ctx.tenantId, maxNum],
        );
      }
      return out;
    });
  }

  public async getLinkById<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    id: string,
  ): Promise<TLink | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbLinkRow>(
        'SELECT * FROM public.person_organisation_links WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'PersonOrganisationLink');
      return mapLinkRow<TLink>(row);
    });
  }

  public async listAllLinks<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    filter?: { personId?: string; organisationId?: string } & PartyBarrierReadOptions,
  ): Promise<TLink[]> {
    const includeRestricted = filter?.includeRestricted === true;
    const viewerId = filter?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['pol.tenant_id = $1'];
      const values: unknown[] = [ctx.tenantId];
      if (filter?.personId) {
        values.push(filter.personId);
        clauses.push(`pol.person_id = $${values.length}`);
      }
      if (filter?.organisationId) {
        values.push(filter.organisationId);
        clauses.push(`pol.organisation_id = $${values.length}`);
      }
      if (!includeRestricted) {
        values.push(viewerId);
        const vIdx = values.length;
        clauses.push(
          `(NOT ${buildTargetBarrierHiddenSql('person', 'pol.person_id', vIdx, 'pol.tenant_id')})`,
        );
        clauses.push(
          `(NOT ${buildTargetBarrierHiddenSql('organisation', 'pol.organisation_id', vIdx, 'pol.tenant_id')})`,
        );
      }
      const res = await tx.query<DbLinkRow>(
        `SELECT pol.*
         FROM public.person_organisation_links pol
         WHERE ${clauses.join(' AND ')}
         ORDER BY pol.id ASC`,
        values,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'PersonOrganisationLink');
        return mapLinkRow<TLink>(row);
      });
    });
  }

  public async deleteLinkById(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const del = await tx.query(
        'DELETE FROM public.person_organisation_links WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      return del.rowCount > 0;
    });
  }

  public async deleteLink(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.deleteLinkById(ctx, id);
  }

  public async listLinksForPerson<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    personId: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TLink[]> {
    return this.listAllLinks<TLink>(ctx, { personId, ...options });
  }

  // ============================================================================
  // Notes (`notes`)
  // ============================================================================

  private async upsertNoteInTx<TNote extends TenantNoteRecord = TenantNoteRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    note: TNote,
  ): Promise<TNote> {
    const safeAt = safePgTimestampIso(note.at);
    const res = await tx.query<DbNoteRow>(
      `INSERT INTO public.notes (
         tenant_id, id, record_type, record_id, body, visibility,
         pinned, created_by_id, merged_from_id, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'standard',
         FALSE, $6, $7, $8::timestamptz, $8::timestamptz
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         record_type = EXCLUDED.record_type,
         record_id = EXCLUDED.record_id,
         body = EXCLUDED.body,
         created_by_id = EXCLUDED.created_by_id,
         merged_from_id = EXCLUDED.merged_from_id,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        ctx.tenantId,
        note.id,
        note.recordType,
        note.recordId,
        note.text ?? '',
        note.authorId ?? 'system',
        note.mergedFromId ?? null,
        safeAt,
      ],
    );
    const saved = res.rows[0];
    if (!saved) {
      throw new Error(
        'TENANCY_ISOLATION_ERROR: Note row could not be persisted.',
      );
    }
    this.assertRowTenant(ctx, saved.tenant_id, 'Note');
    return mapNoteRow<TNote>(saved);
  }

  public async putNote<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    note: TNote,
  ): Promise<TNote> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.upsertNoteInTx<TNote>(tx, ctx, note),
    );
  }

  public async putNotes<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    notes: readonly TNote[],
  ): Promise<TNote[]> {
    if (notes.length === 0) return [];
    return this.withTenantTransaction(ctx, async (tx) => {
      const out: TNote[] = [];
      let maxNum = 0;
      for (const note of notes) {
        out.push(await this.upsertNoteInTx<TNote>(tx, ctx, note));
        const match = /^N-(\d+)$/.exec(note.id);
        if (match?.[1]) {
          const n = Number.parseInt(match[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      if (maxNum > 0) {
        await tx.query(
          `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
           VALUES ($1, 'N', $2::bigint)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
             last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
          [ctx.tenantId, maxNum],
        );
      }
      return out;
    });
  }

  public async getNoteById<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    id: string,
  ): Promise<TNote | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbNoteRow>(
        'SELECT * FROM public.notes WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'Note');
      return mapNoteRow<TNote>(row);
    });
  }

  public async listAllNotes<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    filter?: { recordType?: string; recordId?: string } & PartyBarrierReadOptions,
  ): Promise<TNote[]> {
    const includeRestricted = filter?.includeRestricted === true;
    const viewerId = filter?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['n.tenant_id = $1'];
      const values: unknown[] = [ctx.tenantId];
      if (filter?.recordType) {
        values.push(filter.recordType);
        clauses.push(`n.record_type = $${values.length}`);
      }
      if (filter?.recordId) {
        values.push(filter.recordId);
        clauses.push(`n.record_id = $${values.length}`);
      }
      if (!includeRestricted) {
        values.push(viewerId);
        const vIdx = values.length;
        clauses.push(
          `NOT (
            (n.record_type = 'person' AND ${buildTargetBarrierHiddenSql('person', 'n.record_id', vIdx, 'n.tenant_id')})
            OR (n.record_type = 'organisation' AND ${buildTargetBarrierHiddenSql('organisation', 'n.record_id', vIdx, 'n.tenant_id')})
            OR (n.record_type = 'document' AND ${buildTargetBarrierHiddenSql('document', 'n.record_id', vIdx, 'n.tenant_id')})
            OR (n.record_type = 'matter' AND (
              ${buildTargetBarrierHiddenSql('matter', 'n.record_id', vIdx, 'n.tenant_id')}
              OR EXISTS (
                SELECT 1
                  FROM public.matters nm
                 WHERE nm.tenant_id = n.tenant_id
                   AND nm.id = n.record_id
                   AND ${buildMatterBarrierHiddenSql('nm', vIdx)}
              )
            ))
          )`,
        );
      }
      const res = await tx.query<DbNoteRow>(
        `SELECT n.*
         FROM public.notes n
         WHERE ${clauses.join(' AND ')}
         ORDER BY n.created_at DESC, n.id DESC`,
        values,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Note');
        return mapNoteRow<TNote>(row);
      });
    });
  }

  public async listNotesForRecord<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    recordType: string,
    recordId: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TNote[]> {
    return this.listAllNotes<TNote>(ctx, { recordType, recordId, ...options });
  }

  public async deleteNoteById(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const del = await tx.query(
        'DELETE FROM public.notes WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      return del.rowCount > 0;
    });
  }

  // ============================================================================
  // Merge History (`merge_history`)
  // ============================================================================

  private async upsertMergeHistoryInTx<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    record: TMerge,
  ): Promise<TMerge> {
    const safeAt = safePgTimestampIso(record.at);
    const res = await tx.query<DbMergeHistoryRow>(
      `INSERT INTO public.merge_history (
         tenant_id, id, record_type, survivor_id, merged_id,
         merged_by_id, merged_at, summary_json
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7::timestamptz, $8::jsonb
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         record_type = EXCLUDED.record_type,
         survivor_id = EXCLUDED.survivor_id,
         merged_id = EXCLUDED.merged_id,
         merged_by_id = EXCLUDED.merged_by_id,
         merged_at = EXCLUDED.merged_at,
         summary_json = EXCLUDED.summary_json
       RETURNING *`,
      [
        ctx.tenantId,
        record.id,
        record.recordType,
        record.survivorId,
        record.mergedId,
        record.byId,
        safeAt,
        JSON.stringify(record),
      ],
    );
    const saved = res.rows[0];
    if (!saved) {
      throw new Error(
        'TENANCY_ISOLATION_ERROR: MergeHistory row could not be persisted.',
      );
    }
    this.assertRowTenant(ctx, saved.tenant_id, 'MergeHistory');
    return mapMergeHistoryRow<TMerge>(saved);
  }

  public async deleteMergeHistoryById(
    ctx: TenantContext,
    id: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const del = await tx.query(
        'DELETE FROM public.merge_history WHERE tenant_id = $1 AND id = $2',
        [ctx.tenantId, id],
      );
      return del.rowCount > 0;
    });
  }

  public async putMergeHistory<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
    ctx: TenantContext,
    record: TMerge,
  ): Promise<TMerge> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.upsertMergeHistoryInTx<TMerge>(tx, ctx, record),
    );
  }

  public async putMergeHistoryRecords<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
    ctx: TenantContext,
    records: readonly TMerge[],
  ): Promise<TMerge[]> {
    if (records.length === 0) return [];
    return this.withTenantTransaction(ctx, async (tx) => {
      const out: TMerge[] = [];
      let maxNum = 0;
      for (const rec of records) {
        out.push(await this.upsertMergeHistoryInTx<TMerge>(tx, ctx, rec));
        const match = /^MRG-(\d+)$/.exec(rec.id);
        if (match?.[1]) {
          const n = Number.parseInt(match[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      if (maxNum > 0) {
        await tx.query(
          `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
           VALUES ($1, 'MRG', $2::bigint)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
             last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
          [ctx.tenantId, maxNum],
        );
      }
      return out;
    });
  }

  public async listAllMergeHistory<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
    ctx: TenantContext,
    filter?: { recordType?: string; survivorId?: string; mergedId?: string },
  ): Promise<TMerge[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['tenant_id = $1'];
      const values: unknown[] = [ctx.tenantId];
      if (filter?.recordType) {
        values.push(filter.recordType);
        clauses.push(`record_type = $${values.length}`);
      }
      if (filter?.survivorId) {
        values.push(filter.survivorId);
        clauses.push(`survivor_id = $${values.length}`);
      }
      if (filter?.mergedId) {
        values.push(filter.mergedId);
        clauses.push(`merged_id = $${values.length}`);
      }
      const res = await tx.query<DbMergeHistoryRow>(
        `SELECT *
         FROM public.merge_history
         WHERE ${clauses.join(' AND ')}
         ORDER BY merged_at DESC, id DESC`,
        values,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'MergeHistory');
        return mapMergeHistoryRow<TMerge>(row);
      });
    });
  }

  /**
   * Atomically executes a person or organisation merge in a single PostgreSQL transaction (`S0-16`, `S0-17a`),
   * repointing all client/party references across `people`, `person_emails`, `organisations`,
   * `person_organisation_links`, `notes`, `matters` (incrementing `row_version`), `matter_parties`,
   * `documents`, `document_links`, `enquiries`, `quotes`, `tasks`, `task_linked_records`, `notifications`,
   * `recently_viewed`, `teams`, `employee_sensitive_records`, `employee_employment_records`, `pms_links`,
   * `client_rate_overrides`, `register_records` (incrementing `row_version`), `merge_history`, and
   * `audit_entries`.
   */
  public async executeMergeInTransaction(
    ctx: TenantContext,
    params: {
      recordType: 'person' | 'organisation';
      survivorId?: string;
      mergedId?: string;
      survivor?: TenantPersonRecord | TenantOrganisationRecord;
      merged?: TenantPersonRecord | TenantOrganisationRecord;
      survivorPerson?: TenantPersonRecord;
      mergedPerson?: TenantPersonRecord;
      survivorOrganisation?: TenantOrganisationRecord;
      mergedOrganisation?: TenantOrganisationRecord;
      linksToUpsert?: readonly TenantPersonOrganisationLinkRecord[];
      linkIdsToDelete?: readonly string[];
      repointedSubsidiaries?: readonly TenantOrganisationRecord[];
      notesToRepoint?: readonly TenantNoteRecord[];
      mergeHistory?: TenantMergeHistoryRecord;
      auditEntries?: readonly AppendTenantAuditEntryInput[];
      repointDocumentsInTx?: (tx: TenantSqlClient) => Promise<number>;
      barrierMergeAuth?: {
        readonly actorId: string;
        readonly canManageBarriersWithMfa: boolean;
        readonly bypassBarrierCheck?: boolean;
      };
    },
  ): Promise<{ readonly repointedDocumentsCount: number }> {
    const { recordType } = params;
    const survivorPerson =
      params.survivorPerson ??
      (recordType === 'person'
        ? (params.survivor as TenantPersonRecord | undefined)
        : undefined);
    const mergedPerson =
      params.mergedPerson ??
      (recordType === 'person'
        ? (params.merged as TenantPersonRecord | undefined)
        : undefined);
    const survivorOrganisation =
      params.survivorOrganisation ??
      (recordType === 'organisation'
        ? (params.survivor as TenantOrganisationRecord | undefined)
        : undefined);
    const mergedOrganisation =
      params.mergedOrganisation ??
      (recordType === 'organisation'
        ? (params.merged as TenantOrganisationRecord | undefined)
        : undefined);
    const survivorId =
      params.survivorId ??
      survivorPerson?.id ??
      survivorOrganisation?.id ??
      params.mergeHistory?.survivorId ??
      '';
    const mergedId =
      params.mergedId ??
      mergedPerson?.id ??
      mergedOrganisation?.id ??
      params.mergeHistory?.mergedId ??
      '';
    if (!survivorId?.trim() || !mergedId?.trim() || survivorId === mergedId) {
      throw new Error(
        'PARTY_MERGE_VALIDATION_ERROR: Distinct survivorId and mergedId are required for executeMergeInTransaction.',
      );
    }

    return this.withTenantTransaction(ctx, async (tx) => {
      const targetTable =
        recordType === 'person' ? 'public.people' : 'public.organisations';
      const lockIds = [survivorId, mergedId].sort();
      const lockedTargets = await tx.query<{
        tenant_id: string;
        id: string;
        merged_into_id: string | null;
        parent_organisation_id?: string | null;
      }>(
        recordType === 'organisation'
          ? `SELECT tenant_id, id, merged_into_id, parent_organisation_id
             FROM public.organisations
             WHERE tenant_id = $1 AND id = ANY($2::text[])
             ORDER BY id ASC
             FOR UPDATE`
          : `SELECT tenant_id, id, merged_into_id
             FROM public.people
             WHERE tenant_id = $1 AND id = ANY($2::text[])
             ORDER BY id ASC
             FOR UPDATE`,
        [ctx.tenantId, lockIds],
      );
      const lockedById = new Map<string, (typeof lockedTargets.rows)[number]>();
      for (const row of lockedTargets.rows) {
        this.assertRowTenant(ctx, row.tenant_id, `${targetTable}.executeMergeInTransaction`);
        lockedById.set(row.id, row);
        if (row.id === survivorId && row.merged_into_id) {
          throw new Error(
            `PARTY_MERGE_VALIDATION_ERROR: Survivor "${survivorId}" is already merged into "${row.merged_into_id}".`,
          );
        }
        if (row.id === mergedId && row.merged_into_id) {
          throw new Error(
            `PARTY_MERGE_VALIDATION_ERROR: Record "${mergedId}" is already merged into "${row.merged_into_id}".`,
          );
        }
      }

      if (params.barrierMergeAuth?.bypassBarrierCheck !== true) {
        const mergeActorId =
          params.barrierMergeAuth?.actorId?.trim() ??
          ctx.actorId?.trim() ??
          '';
        const barrierRes = await tx.query<{
          tenant_id: string;
          barrier_id: string;
          target_id: string;
          person_id: string | null;
          effect: string | null;
        }>(
          `SELECT ibt.tenant_id,
                  ib.id AS barrier_id,
                  ibt.target_id,
                  ibp.person_id,
                  ibp.effect
             FROM public.information_barrier_targets ibt
             JOIN public.information_barriers ib
               ON ib.tenant_id = ibt.tenant_id
              AND ib.id = ibt.barrier_id
             LEFT JOIN public.information_barrier_principals ibp
               ON ibp.tenant_id = ib.tenant_id
              AND ibp.barrier_id = ib.id
            WHERE ibt.tenant_id = $1
              AND ib.status = 'active'
              AND ibt.target_type = $2
              AND ibt.target_id = ANY($3::text[])
            FOR SHARE OF ib, ibt`,
          [ctx.tenantId, recordType, lockIds],
        );
        if (barrierRes.rows.length > 0) {
          const barrierIdsByTarget = new Map<string, Set<string>>();
          const evalByBarrierId = new Map<
            string,
            { denied: boolean; allowed: boolean }
          >();
          for (const bRow of barrierRes.rows) {
            this.assertRowTenant(
              ctx,
              bRow.tenant_id,
              'InformationBarrierTarget.executeMergeInTransaction',
            );
            const set = barrierIdsByTarget.get(bRow.target_id) ?? new Set();
            set.add(bRow.barrier_id);
            barrierIdsByTarget.set(bRow.target_id, set);
            const acc = evalByBarrierId.get(bRow.barrier_id) ?? {
              denied: false,
              allowed: false,
            };
            if (mergeActorId && bRow.person_id === mergeActorId) {
              if (bRow.effect === 'deny') acc.denied = true;
              if (bRow.effect === 'allow') acc.allowed = true;
            }
            evalByBarrierId.set(bRow.barrier_id, acc);
          }
          for (const bIds of barrierIdsByTarget.values()) {
            for (const bId of bIds) {
              const ev = evalByBarrierId.get(bId);
              if (!mergeActorId || !ev || ev.denied || !ev.allowed) {
                const err = new Error(
                  'NOT_FOUND: One or more merge targets do not exist in this tenant.',
                ) as Error & { code: string };
                err.code = 'NOT_FOUND';
                throw err;
              }
            }
          }
          if (!params.barrierMergeAuth?.canManageBarriersWithMfa) {
            const err = new Error(
              'NOT_FOUND: One or more merge targets do not exist in this tenant.',
            ) as Error & { code: string };
            err.code = 'NOT_FOUND';
            throw err;
          }
        }
      }
      if (!survivorPerson && !survivorOrganisation && !lockedById.has(survivorId)) {
        throw new Error(
          `PARTY_MERGE_VALIDATION_ERROR: Survivor "${survivorId}" was not found in tenant.`,
        );
      }
      if (!mergedPerson && !mergedOrganisation && !lockedById.has(mergedId)) {
        throw new Error(
          `PARTY_MERGE_VALIDATION_ERROR: Merge target "${mergedId}" was not found in tenant.`,
        );
      }

      // 1. Update survivor & tombstone merged party
      if (recordType === 'person') {
        if (survivorPerson) {
          await this.upsertPersonInTx(tx, ctx, survivorPerson);
        }
        if (mergedPerson) {
          await this.upsertPersonInTx(tx, ctx, {
            ...mergedPerson,
            mergedIntoId: survivorId,
          });
        } else {
          await tx.query(
            `UPDATE public.people
             SET merged_into_id = $2, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $3`,
            [ctx.tenantId, survivorId, mergedId],
          );
          await tx.query(
            `UPDATE public.person_emails
             SET active = FALSE, updated_at = NOW()
             WHERE tenant_id = $1 AND person_id = $2`,
            [ctx.tenantId, mergedId],
          );
        }
      } else {
        const mergedParentBefore =
          mergedOrganisation?.parentOrganisationId ??
          lockedById.get(mergedId)?.parent_organisation_id ??
          null;
        const safeInheritedParent =
          mergedParentBefore && mergedParentBefore !== survivorId && mergedParentBefore !== mergedId
            ? mergedParentBefore
            : null;
        if (survivorOrganisation) {
          const cleanParent =
            survivorOrganisation.parentOrganisationId === survivorId ||
            survivorOrganisation.parentOrganisationId === mergedId
              ? safeInheritedParent
              : survivorOrganisation.parentOrganisationId;
          await this.upsertOrganisationInTx(tx, ctx, {
            ...survivorOrganisation,
            parentOrganisationId: cleanParent,
          });
        }
        if (mergedOrganisation) {
          await this.upsertOrganisationInTx(tx, ctx, {
            ...mergedOrganisation,
            mergedIntoId: survivorId,
          });
        } else {
          await tx.query(
            `UPDATE public.organisations
             SET merged_into_id = $2, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $3`,
            [ctx.tenantId, survivorId, mergedId],
          );
        }
        if (params.repointedSubsidiaries) {
          for (const sub of params.repointedSubsidiaries) {
            const subParent =
              sub.id === survivorId &&
              (sub.parentOrganisationId === survivorId || sub.parentOrganisationId === mergedId)
                ? safeInheritedParent
                : sub.parentOrganisationId === mergedId && sub.id !== survivorId
                  ? survivorId
                  : sub.parentOrganisationId;
            await this.upsertOrganisationInTx(tx, ctx, {
              ...sub,
              parentOrganisationId: subParent,
            });
          }
        } else {
          // Repoint child organisations' parent_organisation_id (avoiding self-parenting)
          await tx.query(
            `UPDATE public.organisations
             SET parent_organisation_id = CASE WHEN id = $2 THEN $4 ELSE $2 END,
                 profile_json = jsonb_set(
                   profile_json,
                   '{parentOrganisationId}',
                   CASE WHEN id = $2 THEN COALESCE(to_jsonb($4::text), 'null'::jsonb) ELSE to_jsonb($2::text) END,
                   true
                 ),
                 updated_at = NOW()
             WHERE tenant_id = $1 AND parent_organisation_id = $3`,
            [ctx.tenantId, survivorId, mergedId, safeInheritedParent],
          );
        }
        // Final belt-and-braces guard against self-parenting or pointing to tombstone
        await tx.query(
          `UPDATE public.organisations
           SET parent_organisation_id = $4,
               profile_json = jsonb_set(
                 profile_json,
                 '{parentOrganisationId}',
                 COALESCE(to_jsonb($4::text), 'null'::jsonb),
                 true
               ),
               updated_at = NOW()
           WHERE tenant_id = $1
             AND id = $2
             AND (
               parent_organisation_id IN ($2, $3)
               OR profile_json->>'parentOrganisationId' IN ($2, $3)
             )`,
          [ctx.tenantId, survivorId, mergedId, safeInheritedParent],
        );
      }

      // 2. Repoint person_organisation_links (deduplicating colliding links)
      if (params.linkIdsToDelete || params.linksToUpsert) {
        for (const linkId of params.linkIdsToDelete ?? []) {
          await tx.query(
            'DELETE FROM public.person_organisation_links WHERE tenant_id = $1 AND id = $2',
            [ctx.tenantId, linkId],
          );
        }
        for (const link of params.linksToUpsert ?? []) {
          await this.upsertLinkInTx(tx, ctx, link);
        }
      } else if (recordType === 'person') {
        await tx.query(
          `DELETE FROM public.person_organisation_links l_merged
           USING public.person_organisation_links l_surv
           WHERE l_merged.tenant_id = $1
             AND l_surv.tenant_id = $1
             AND l_merged.person_id = $3
             AND l_surv.person_id = $2
             AND l_merged.organisation_id = l_surv.organisation_id
             AND l_merged.is_current = l_surv.is_current`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.person_organisation_links
           SET person_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND person_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      } else {
        await tx.query(
          `DELETE FROM public.person_organisation_links l_merged
           USING public.person_organisation_links l_surv
           WHERE l_merged.tenant_id = $1
             AND l_surv.tenant_id = $1
             AND l_merged.organisation_id = $3
             AND l_surv.organisation_id = $2
             AND l_merged.person_id = l_surv.person_id
             AND l_merged.is_current = l_surv.is_current`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.person_organisation_links
           SET organisation_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND organisation_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      }

      // 3. Repoint notes
      if (params.notesToRepoint) {
        for (const note of params.notesToRepoint) {
          await this.upsertNoteInTx(tx, ctx, note);
        }
      } else {
        await tx.query(
          `UPDATE public.notes
           SET record_id = $2
           WHERE tenant_id = $1 AND record_type = $3 AND record_id = $4`,
          [ctx.tenantId, survivorId, recordType, mergedId],
        );
      }

      // 4. Repoint matters & matter_parties
      const likeMergedPattern = `%${escapeSqlLikePattern(mergedId)}%`;
      await tx.query(
        `UPDATE public.matters
         SET client_id = $2, updated_at = NOW()
         WHERE tenant_id = $1 AND client_id = $3`,
        [ctx.tenantId, survivorId, mergedId],
      );
      if (recordType === 'person') {
        await tx.query(
          `UPDATE public.matters
           SET instructing_contact_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND instructing_contact_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.matters
           SET billing_contact_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND billing_contact_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.matters
           SET referrer_person_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND referrer_person_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.matter_parties
           SET acting_solicitor_person_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND acting_solicitor_person_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      } else {
        await tx.query(
          `UPDATE public.matters
           SET referrer_organisation_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND referrer_organisation_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
        await tx.query(
          `UPDATE public.matter_parties
           SET acting_solicitor_organisation_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND acting_solicitor_organisation_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      }

      const matterJsonRows = await tx.query<{
        tenant_id: string;
        id: string;
        client_id: string;
        additional_client_ids_json: unknown;
        conflict_check_record_json: Record<string, unknown> | null;
        opening_record_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, client_id, additional_client_ids_json,
                conflict_check_record_json, opening_record_json
         FROM public.matters
         WHERE tenant_id = $1
           AND (
             additional_client_ids_json ? $3
             OR (client_id = $2 AND additional_client_ids_json ? $2)
             OR (conflict_check_record_json IS NOT NULL AND conflict_check_record_json::text LIKE $4 ESCAPE '\\')
             OR (opening_record_json IS NOT NULL AND opening_record_json::text LIKE $4 ESCAPE '\\')
           )
         FOR UPDATE`,
        [ctx.tenantId, survivorId, mergedId, likeMergedPattern],
      );
      for (const mRow of matterJsonRows.rows) {
        this.assertRowTenant(ctx, mRow.tenant_id, 'matters.executeMergeInTransaction');
        let matterChanged = false;
        const rawAdditional = Array.isArray(mRow.additional_client_ids_json)
          ? (mRow.additional_client_ids_json as unknown[])
          : [];
        const nextAdditional: string[] = [];
        for (const entry of rawAdditional) {
          if (typeof entry !== 'string') continue;
          const mapped = entry === mergedId ? survivorId : entry;
          if (entry === mergedId) matterChanged = true;
          if (mapped === mRow.client_id) {
            matterChanged = true;
            continue;
          }
          if (!nextAdditional.includes(mapped)) {
            nextAdditional.push(mapped);
          } else {
            matterChanged = true;
          }
        }

        let nextConflictCheck = mRow.conflict_check_record_json;
        if (nextConflictCheck && typeof nextConflictCheck === 'object') {
          const repointed = repointJsonIdFieldsInValue(
            nextConflictCheck,
            mergedId,
            survivorId,
            { allowDirectIdField: false, extraExcludeClientId: mRow.client_id },
          );
          if (repointed.changed) {
            nextConflictCheck = repointed.value as Record<string, unknown>;
            matterChanged = true;
          }
        }

        let nextOpeningRecord = mRow.opening_record_json;
        if (nextOpeningRecord && typeof nextOpeningRecord === 'object') {
          const repointed = repointJsonIdFieldsInValue(
            nextOpeningRecord,
            mergedId,
            survivorId,
            { allowDirectIdField: false, extraExcludeClientId: mRow.client_id },
          );
          if (repointed.changed) {
            nextOpeningRecord = repointed.value as Record<string, unknown>;
            matterChanged = true;
          }
        }

        if (matterChanged) {
          await tx.query(
            `UPDATE public.matters
             SET additional_client_ids_json = $3::jsonb,
                 conflict_check_record_json = $4::jsonb,
                 opening_record_json = $5::jsonb,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              mRow.id,
              JSON.stringify(nextAdditional),
              nextConflictCheck ? JSON.stringify(nextConflictCheck) : null,
              nextOpeningRecord ? JSON.stringify(nextOpeningRecord) : null,
            ],
          );
        }
      }

      // Repoint & de-duplicate exact same-matter collisions on matter_parties while preserving distinct roles/capacities
      const mpRows = await tx.query<{
        tenant_id: string;
        id: string;
        matter_id: string;
        entity_type: string | null;
        entity_id: string | null;
        relationship_id: string | null;
        capacity_id: string | null;
        acting_solicitor_person_id: string | null;
        acting_solicitor_organisation_id: string | null;
        sort_order: number;
        metadata_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, matter_id, entity_type, entity_id,
                relationship_id, capacity_id,
                acting_solicitor_person_id, acting_solicitor_organisation_id,
                sort_order, metadata_json
         FROM public.matter_parties
         WHERE tenant_id = $1
           AND matter_id IN (
             SELECT DISTINCT matter_id
             FROM public.matter_parties
             WHERE tenant_id = $1
               AND (
                 (entity_type = $2 AND entity_id = $3)
                 OR acting_solicitor_person_id = $3
                 OR acting_solicitor_organisation_id = $3
                 OR metadata_json::text LIKE $4 ESCAPE '\\'
               )
           )
         ORDER BY matter_id ASC, sort_order ASC, id ASC
         FOR UPDATE`,
        [ctx.tenantId, recordType, mergedId, likeMergedPattern],
      );
      const mpByMatter = new Map<string, (typeof mpRows.rows)[number][]>();
      for (const mp of mpRows.rows) {
        this.assertRowTenant(ctx, mp.tenant_id, 'matter_parties.executeMergeInTransaction');
        const list = mpByMatter.get(mp.matter_id) ?? [];
        list.push(mp);
        mpByMatter.set(mp.matter_id, list);
      }
      const deletedMatterPartyRowIds: string[] = [];
      for (const [, rows] of mpByMatter) {
        const survivingSignatures = new Map<string, string>();
        const deletedMetaIdToSurvivorMetaId = new Map<string, string>();
        const prepared: Array<{
          row: (typeof rows)[number];
          nextEntityId: string | null;
          nextMeta: Record<string, unknown>;
          metaChanged: boolean;
          entityChanged: boolean;
        }> = [];

        const makeSignature = (
          row: (typeof rows)[number],
          entityId: string | null,
          meta: Record<string, unknown>,
        ): string | null => {
          if (row.entity_type !== recordType || entityId !== survivorId) return null;
          const relCode =
            typeof meta.relationshipCode === 'string' && meta.relationshipCode
              ? meta.relationshipCode
              : (row.relationship_id ?? '');
          const capCodes =
            Array.isArray(meta.capacityCodes) && meta.capacityCodes.length > 0
              ? [...meta.capacityCodes].map(String).sort().join('|')
              : (row.capacity_id ?? '');
          const roleFallback =
            !meta.relationshipCode && typeof meta.role === 'string'
              ? meta.role.trim().toLowerCase()
              : '';
          return `${row.entity_type}:${entityId}:${relCode}:${capCodes}:${roleFallback}`;
        };

        // First register already-surviving rows for survivorId so their party IDs win on collision
        for (const r of rows) {
          const meta =
            r.metadata_json && typeof r.metadata_json === 'object'
              ? (structuredClone(r.metadata_json) as Record<string, unknown>)
              : {};
          if (r.entity_type === recordType && r.entity_id === survivorId) {
            const sig = makeSignature(r, r.entity_id, meta);
            const metaId = typeof meta.id === 'string' && meta.id ? meta.id : r.id;
            if (sig && !survivingSignatures.has(sig)) {
              survivingSignatures.set(sig, metaId);
            }
          }
        }

        for (const r of rows) {
          let entityChanged = false;
          let nextEntityId = r.entity_id;
          if (r.entity_type === recordType && r.entity_id === mergedId) {
            nextEntityId = survivorId;
            entityChanged = true;
          }
          const baseMeta =
            r.metadata_json && typeof r.metadata_json === 'object'
              ? (structuredClone(r.metadata_json) as Record<string, unknown>)
              : {};
          const repointedMeta = repointJsonIdFieldsInValue(baseMeta, mergedId, survivorId, {
            allowDirectIdField: false,
          });
          const nextMeta = repointedMeta.value as Record<string, unknown>;
          const metaChanged = repointedMeta.changed;

          const sig = makeSignature(r, nextEntityId, nextMeta);
          const metaId = typeof nextMeta.id === 'string' && nextMeta.id ? nextMeta.id : r.id;
          if (sig) {
            const existingMetaId = survivingSignatures.get(sig);
            if (existingMetaId && r.entity_id === mergedId) {
              deletedMatterPartyRowIds.push(r.id);
              deletedMetaIdToSurvivorMetaId.set(metaId, existingMetaId);
              continue;
            }
            if (!existingMetaId) {
              survivingSignatures.set(sig, metaId);
            }
          }

          prepared.push({
            row: r,
            nextEntityId,
            nextMeta,
            metaChanged,
            entityChanged,
          });
        }

        for (const item of prepared) {
          let finalMetaChanged = item.metaChanged;
          if (
            typeof item.nextMeta.connectedToPartyId === 'string' &&
            deletedMetaIdToSurvivorMetaId.has(item.nextMeta.connectedToPartyId)
          ) {
            item.nextMeta.connectedToPartyId = deletedMetaIdToSurvivorMetaId.get(
              item.nextMeta.connectedToPartyId,
            );
            finalMetaChanged = true;
          }
          if (item.entityChanged || finalMetaChanged) {
            await tx.query(
              `UPDATE public.matter_parties
               SET entity_id = $3,
                   metadata_json = $4::jsonb,
                   updated_at = NOW()
               WHERE tenant_id = $1 AND id = $2`,
              [
                ctx.tenantId,
                item.row.id,
                item.nextEntityId,
                JSON.stringify(item.nextMeta),
              ],
            );
          }
        }
      }
      if (deletedMatterPartyRowIds.length > 0) {
        await tx.query(
          `DELETE FROM public.matter_parties
           WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, deletedMatterPartyRowIds],
        );
      }

      // 6. Repoint documents & document_links (preserve distinct link_role entries per document)
      let repointedDocumentsCount = 0;
      if (params.repointDocumentsInTx) {
        repointedDocumentsCount = await params.repointDocumentsInTx(tx);
      } else {
        const docUpd = await tx.query(
          `UPDATE public.documents
           SET primary_client_id = CASE WHEN primary_client_id = $3 THEN $2 ELSE primary_client_id END,
               recipient_party_id = CASE WHEN recipient_party_id = $3 THEN $2 ELSE recipient_party_id END
           WHERE tenant_id = $1 AND (primary_client_id = $3 OR recipient_party_id = $3)`,
          [ctx.tenantId, survivorId, mergedId],
        );
        const linkDel = await tx.query(
          `DELETE FROM public.document_links dl_merged
           USING public.document_links dl_surv
           WHERE dl_merged.tenant_id = $1
             AND dl_surv.tenant_id = $1
             AND dl_merged.document_id = dl_surv.document_id
             AND dl_merged.entity_type = $2
             AND dl_surv.entity_type = $2
             AND dl_merged.entity_id = $3
             AND dl_surv.entity_id = $4
             AND dl_merged.link_role = dl_surv.link_role`,
          [ctx.tenantId, recordType, mergedId, survivorId],
        );
        const linkUpd = await tx.query(
          `UPDATE public.document_links
           SET entity_id = $2
           WHERE tenant_id = $1 AND entity_type = $3 AND entity_id = $4`,
          [ctx.tenantId, survivorId, recordType, mergedId],
        );
        repointedDocumentsCount =
          (docUpd.rowCount ?? 0) + (linkDel.rowCount ?? 0) + (linkUpd.rowCount ?? 0);
      }

      // 7. Repoint enquiries (`S0-17a` + `S0-21` profile_json & snapshot sync)
      if (recordType === 'person') {
        await tx.query(
          `UPDATE public.enquiries
           SET linked_person_id = CASE WHEN linked_person_id = $3 THEN $2 ELSE linked_person_id END,
               referrer_person_id = CASE WHEN referrer_person_id = $3 THEN $2 ELSE referrer_person_id END,
               updated_at = NOW()
           WHERE tenant_id = $1 AND (linked_person_id = $3 OR referrer_person_id = $3)`,
          [ctx.tenantId, survivorId, mergedId],
        );
      } else {
        await tx.query(
          `UPDATE public.enquiries
           SET linked_organisation_id = CASE WHEN linked_organisation_id = $3 THEN $2 ELSE linked_organisation_id END,
               referred_to_organisation_id = CASE WHEN referred_to_organisation_id = $3 THEN $2 ELSE referred_to_organisation_id END,
               updated_at = NOW()
           WHERE tenant_id = $1 AND (linked_organisation_id = $3 OR referred_to_organisation_id = $3)`,
          [ctx.tenantId, survivorId, mergedId],
        );
      }
      const enqSnapRes = await tx.query<{
        tenant_id: string;
        id: string;
        conflict_snapshot_json: Record<string, unknown> | null;
        profile_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, conflict_snapshot_json, profile_json
         FROM public.enquiries
         WHERE tenant_id = $1
           AND (
             conflict_snapshot_json IS NOT NULL
             OR profile_json::text LIKE $2 ESCAPE '\\'
           )
         FOR UPDATE`,
        [ctx.tenantId, likeMergedPattern],
      );
      for (const enqRow of enqSnapRes.rows) {
        this.assertRowTenant(
          ctx,
          enqRow.tenant_id,
          'enquiries.executeMergeInTransaction',
        );
        let rowChanged = false;
        let nextSnap = enqRow.conflict_snapshot_json;
        if (nextSnap && typeof nextSnap === 'object') {
          const snapRes = rewriteConflictSnapshotJson(
            nextSnap,
            recordType,
            mergedId,
            survivorId,
          );
          if (snapRes.changed) {
            nextSnap = snapRes.next;
            rowChanged = true;
          }
        }

        let nextProfile = enqRow.profile_json;
        if (nextProfile && typeof nextProfile === 'object') {
          const clonedProfile = structuredClone(nextProfile) as Record<string, unknown>;
          let profChanged = false;
          if (recordType === 'person') {
            for (const field of ['linkedPersonId', 'referrerPersonId']) {
              if (clonedProfile[field] === mergedId) {
                clonedProfile[field] = survivorId;
                profChanged = true;
              }
            }
          } else {
            for (const field of ['linkedOrganisationId', 'referredToOrganisationId']) {
              if (clonedProfile[field] === mergedId) {
                clonedProfile[field] = survivorId;
                profChanged = true;
              }
            }
          }
          if (
            clonedProfile.conflictSnapshot &&
            typeof clonedProfile.conflictSnapshot === 'object'
          ) {
            const profSnapRes = rewriteConflictSnapshotJson(
              clonedProfile.conflictSnapshot as Record<string, unknown>,
              recordType,
              mergedId,
              survivorId,
            );
            if (profSnapRes.changed) {
              clonedProfile.conflictSnapshot = profSnapRes.next;
              profChanged = true;
            }
          }
          if (profChanged) {
            nextProfile = clonedProfile;
            rowChanged = true;
          }
        }

        if (rowChanged) {
          await tx.query(
            `UPDATE public.enquiries
             SET conflict_snapshot_json = $3::jsonb,
                 profile_json = $4::jsonb,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              enqRow.id,
              nextSnap ? JSON.stringify(nextSnap) : null,
              JSON.stringify(nextProfile ?? {}),
            ],
          );
        }
      }

      // 8. Repoint quotes (`S0-17a` + `S0-21` profile_json & conflict_decision_json sync)
      if (recordType === 'person') {
        await tx.query(
          `UPDATE public.quotes
           SET client_person_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND client_person_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      } else {
        await tx.query(
          `UPDATE public.quotes
           SET client_organisation_id = $2, updated_at = NOW()
           WHERE tenant_id = $1 AND client_organisation_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      }
      const quoteRows = await tx.query<{
        tenant_id: string;
        id: string;
        conflict_decision_json: Record<string, unknown> | null;
        profile_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, conflict_decision_json, profile_json
         FROM public.quotes
         WHERE tenant_id = $1
           AND (
             (conflict_decision_json IS NOT NULL AND conflict_decision_json::text LIKE $2 ESCAPE '\\')
             OR profile_json::text LIKE $2 ESCAPE '\\'
           )
         FOR UPDATE`,
        [ctx.tenantId, likeMergedPattern],
      );
      for (const qRow of quoteRows.rows) {
        this.assertRowTenant(ctx, qRow.tenant_id, 'quotes.executeMergeInTransaction');
        let qChanged = false;
        let nextDecision = qRow.conflict_decision_json;
        if (nextDecision && typeof nextDecision === 'object') {
          const res = repointJsonIdFieldsInValue(nextDecision, mergedId, survivorId, {
            allowDirectIdField: false,
          });
          if (res.changed) {
            nextDecision = res.value as Record<string, unknown>;
            qChanged = true;
          }
        }
        let nextProfile = qRow.profile_json;
        if (nextProfile && typeof nextProfile === 'object') {
          const res = repointJsonIdFieldsInValue(nextProfile, mergedId, survivorId, {
            allowDirectIdField: false,
          });
          if (res.changed) {
            nextProfile = res.value as Record<string, unknown>;
            qChanged = true;
          }
        }
        if (qChanged) {
          await tx.query(
            `UPDATE public.quotes
             SET conflict_decision_json = $3::jsonb,
                 profile_json = $4::jsonb,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              qRow.id,
              nextDecision ? JSON.stringify(nextDecision) : null,
              JSON.stringify(nextProfile ?? {}),
            ],
          );
        }
      }

      // 9. Repoint task_linked_records & tasks JSONB (`S0-17a` + `S0-21`)
      await tx.query(
        `DELETE FROM public.task_linked_records tlr_merged
         USING public.task_linked_records tlr_surv
         WHERE tlr_merged.tenant_id = $1
           AND tlr_surv.tenant_id = $1
           AND tlr_merged.task_id = tlr_surv.task_id
           AND tlr_merged.record_type = $2
           AND tlr_surv.record_type = $2
           AND tlr_merged.record_id = $3
           AND tlr_surv.record_id = $4`,
        [ctx.tenantId, recordType, mergedId, survivorId],
      );
      await tx.query(
        `UPDATE public.task_linked_records
         SET record_id = $4
         WHERE tenant_id = $1 AND record_type = $2 AND record_id = $3`,
        [ctx.tenantId, recordType, mergedId, survivorId],
      );
      const taskRows = await tx.query<{
        tenant_id: string;
        id: string;
        linked_records_json: Array<{ recordType?: string; recordId?: string }> | null;
        profile_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, linked_records_json, profile_json
         FROM public.tasks
         WHERE tenant_id = $1
           AND (
             linked_records_json::text LIKE $2 ESCAPE '\\'
             OR profile_json::text LIKE $2 ESCAPE '\\'
           )
         FOR UPDATE`,
        [ctx.tenantId, likeMergedPattern],
      );
      const remapTaskLinks = (
        arr: unknown,
      ): { next: Array<{ recordType: string; recordId: string }>; changed: boolean } => {
        if (!Array.isArray(arr)) return { next: [], changed: false };
        let changed = false;
        const seen = new Set<string>();
        const out: Array<{ recordType: string; recordId: string }> = [];
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as { recordType?: string; recordId?: string };
          const rType = typeof rec.recordType === 'string' ? rec.recordType : '';
          let rId = typeof rec.recordId === 'string' ? rec.recordId : '';
          if (rType === recordType && rId === mergedId) {
            rId = survivorId;
            changed = true;
          }
          const key = `${rType}:${rId}`;
          if (seen.has(key)) {
            changed = true;
            continue;
          }
          seen.add(key);
          out.push({ recordType: rType, recordId: rId });
        }
        return { next: out, changed };
      };
      for (const tRow of taskRows.rows) {
        this.assertRowTenant(ctx, tRow.tenant_id, 'tasks.executeMergeInTransaction');
        let taskChanged = false;
        let nextLinkedJson = tRow.linked_records_json ?? [];
        if (Array.isArray(tRow.linked_records_json)) {
          const remapped = remapTaskLinks(tRow.linked_records_json);
          if (remapped.changed) {
            nextLinkedJson = remapped.next;
            taskChanged = true;
          }
        }
        let nextProfile = tRow.profile_json;
        if (nextProfile && typeof nextProfile === 'object') {
          const clonedProf = structuredClone(nextProfile) as Record<string, unknown>;
          let profChanged = false;
          if (Array.isArray(clonedProf.linkedRecords)) {
            const remappedProf = remapTaskLinks(clonedProf.linkedRecords);
            if (remappedProf.changed) {
              clonedProf.linkedRecords = remappedProf.next;
              profChanged = true;
            }
          }
          if (profChanged) {
            nextProfile = clonedProf;
            taskChanged = true;
          }
        }
        if (taskChanged) {
          await tx.query(
            `UPDATE public.tasks
             SET linked_records_json = $3::jsonb,
                 profile_json = $4::jsonb,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              tRow.id,
              JSON.stringify(nextLinkedJson),
              JSON.stringify(nextProfile ?? {}),
            ],
          );
        }
      }

      // 10. Repoint notifications (`S0-17a` + `S0-21` path-boundary href & metadata_json sync)
      const notifRows = await tx.query<{
        tenant_id: string;
        id: string;
        record_id: string;
        href: string;
        by_id: string | null;
        metadata_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, record_id, href, by_id, metadata_json
         FROM public.notifications
         WHERE tenant_id = $1
           AND (
             record_id = $2
             OR by_id = $2
             OR href LIKE $3 ESCAPE '\\'
             OR metadata_json::text LIKE $3 ESCAPE '\\'
           )
         FOR UPDATE`,
        [ctx.tenantId, mergedId, likeMergedPattern],
      );
      for (const nRow of notifRows.rows) {
        this.assertRowTenant(ctx, nRow.tenant_id, 'notifications.executeMergeInTransaction');
        const nextRecordId = nRow.record_id === mergedId ? survivorId : nRow.record_id;
        const nextById = nRow.by_id === mergedId ? survivorId : nRow.by_id;
        const nextHref =
          typeof nRow.href === 'string'
            ? replaceRecordIdPathSegment(nRow.href, mergedId, survivorId)
            : nRow.href;
        let metaChanged = false;
        let nextMeta = nRow.metadata_json;
        if (nextMeta && typeof nextMeta === 'object') {
          const clonedMeta = structuredClone(nextMeta) as Record<string, unknown>;
          if (clonedMeta.recordId === mergedId) {
            clonedMeta.recordId = survivorId;
            metaChanged = true;
          }
          if (clonedMeta.byId === mergedId) {
            clonedMeta.byId = survivorId;
            metaChanged = true;
          }
          if (typeof clonedMeta.href === 'string') {
            const mappedMetaHref = replaceRecordIdPathSegment(
              clonedMeta.href,
              mergedId,
              survivorId,
            );
            if (mappedMetaHref !== clonedMeta.href) {
              clonedMeta.href = mappedMetaHref;
              metaChanged = true;
            }
          }
          if (metaChanged) {
            nextMeta = clonedMeta;
          }
        }
        if (
          nextRecordId !== nRow.record_id ||
          nextById !== nRow.by_id ||
          nextHref !== nRow.href ||
          metaChanged
        ) {
          await tx.query(
            `UPDATE public.notifications
             SET record_id = $3,
                 href = $4,
                 by_id = $5,
                 metadata_json = $6::jsonb
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              nRow.id,
              nextRecordId,
              nextHref,
              nextById,
              JSON.stringify(nextMeta ?? {}),
            ],
          );
        }
      }

      // 11. Repoint recently_viewed (`S0-17a`)
      const rvRes = await tx.query<{
        tenant_id: string;
        user_id: string;
        items_json: string[] | null;
      }>(
        `SELECT tenant_id, user_id, items_json
         FROM public.recently_viewed
         WHERE tenant_id = $1 AND items_json ? $2
         FOR UPDATE`,
        [ctx.tenantId, mergedId],
      );
      for (const rvRow of rvRes.rows) {
        this.assertRowTenant(ctx, rvRow.tenant_id, 'recently_viewed.executeMergeInTransaction');
        const items = Array.isArray(rvRow.items_json) ? rvRow.items_json : [];
        const deduped: string[] = [];
        for (const item of items) {
          const mapped = item === mergedId ? survivorId : item;
          if (!deduped.includes(mapped)) {
            deduped.push(mapped);
          }
        }
        await tx.query(
          `UPDATE public.recently_viewed
           SET items_json = $3::jsonb, updated_at = NOW()
           WHERE tenant_id = $1 AND user_id = $2`,
          [ctx.tenantId, rvRow.user_id, JSON.stringify(deduped)],
        );
      }

      // 12. Repoint teams, employee_employment_records, and employee_sensitive_records (`S0-17b`)
      if (recordType === 'person') {
        const teamRes = await tx.query<{
          tenant_id: string;
          id: string;
          member_ids_json: string[] | null;
          lead_ids_json: string[] | null;
          payload_json: Record<string, unknown> | null;
        }>(
          `SELECT tenant_id, id, member_ids_json, lead_ids_json, payload_json
           FROM public.teams
           WHERE tenant_id = $1
             AND (member_ids_json ? $2 OR lead_ids_json ? $2)
           FOR UPDATE`,
          [ctx.tenantId, mergedId],
        );
        for (const teamRow of teamRes.rows) {
          this.assertRowTenant(ctx, teamRow.tenant_id, 'teams.executeMergeInTransaction');
          const remapIds = (arr: string[] | null | undefined): string[] => {
            if (!Array.isArray(arr)) return [];
            const out: string[] = [];
            for (const item of arr) {
              const mapped = item === mergedId ? survivorId : item;
              if (!out.includes(mapped)) out.push(mapped);
            }
            return out;
          };
          const nextMembers = remapIds(teamRow.member_ids_json);
          const nextLeads = remapIds(teamRow.lead_ids_json);
          const nextPayload: Record<string, unknown> =
            teamRow.payload_json && typeof teamRow.payload_json === 'object'
              ? { ...teamRow.payload_json, memberIds: nextMembers, leadIds: nextLeads }
              : { id: teamRow.id, memberIds: nextMembers, leadIds: nextLeads };
          await tx.query(
            `UPDATE public.teams
             SET member_ids_json = $3::jsonb,
                 lead_ids_json = $4::jsonb,
                 payload_json = $5::jsonb,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              teamRow.id,
              JSON.stringify(nextMembers),
              JSON.stringify(nextLeads),
              JSON.stringify(nextPayload),
            ],
          );
        }

        // Preserve merged person's sensitive HR / payroll onto survivor if survivor has none
        await tx.query(
          `INSERT INTO public.employee_sensitive_records (
             tenant_id, person_id, updated_at, updated_by_id, payroll_json, sensitive_hr_json
           )
           SELECT
             tenant_id, $2, NOW(), updated_by_id, payroll_json, sensitive_hr_json
           FROM public.employee_sensitive_records
           WHERE tenant_id = $1 AND person_id = $3
           ON CONFLICT (tenant_id, person_id) DO UPDATE SET
             payroll_json = COALESCE(public.employee_sensitive_records.payroll_json, EXCLUDED.payroll_json),
             sensitive_hr_json = COALESCE(public.employee_sensitive_records.sensitive_hr_json, EXCLUDED.sensitive_hr_json),
             updated_at = NOW()`,
          [ctx.tenantId, survivorId, mergedId],
        );

        // Repoint manager / supervisor / approver person references inside employee_employment_records
        const empRows = await tx.query<{
          tenant_id: string;
          person_id: string;
          employment_json: Record<string, unknown> | null;
        }>(
          `SELECT tenant_id, person_id, employment_json
           FROM public.employee_employment_records
           WHERE tenant_id = $1
           FOR UPDATE`,
          [ctx.tenantId],
        );
        for (const empRow of empRows.rows) {
          this.assertRowTenant(
            ctx,
            empRow.tenant_id,
            'employee_employment_records.executeMergeInTransaction',
          );
          const emp = empRow.employment_json;
          if (!emp || typeof emp !== 'object') continue;
          let empChanged = false;
          const nextEmp = structuredClone(emp) as Record<string, unknown>;
          for (const key of [
            'supervisorPersonId',
            'lineManagerPersonId',
            'approverPersonId',
            'secondaryApproverPersonId',
          ]) {
            if (nextEmp[key] === mergedId) {
              nextEmp[key] = survivorId;
              empChanged = true;
            }
          }
          if (empChanged) {
            await tx.query(
              `UPDATE public.employee_employment_records
               SET employment_json = $3::jsonb, updated_at = NOW()
               WHERE tenant_id = $1 AND person_id = $2`,
              [ctx.tenantId, empRow.person_id, JSON.stringify(nextEmp)],
            );
          }
        }
      }

      // 12b. Repoint pms_links (`S0-18`), discarding colliding links where survivor already has one for the same entity_type
      await tx.query(
        `DELETE FROM public.pms_links pl_merged
         USING public.pms_links pl_surv
         WHERE pl_merged.tenant_id = $1
           AND pl_surv.tenant_id = $1
           AND pl_merged.onesquared_id = $3
           AND pl_surv.onesquared_id = $2
           AND pl_merged.entity_type = pl_surv.entity_type`,
        [ctx.tenantId, survivorId, mergedId],
      );
      await tx.query(
        `UPDATE public.pms_links
         SET onesquared_id = $2,
             payload_json = jsonb_set(payload_json, '{onesquaredId}', to_jsonb($2::text), true)
         WHERE tenant_id = $1 AND onesquared_id = $3`,
        [ctx.tenantId, survivorId, mergedId],
      );

      // 12b. Reconcile negotiated client_rate_overrides (`S0-28a`):
      //      Repoint non-overlapping merged overrides to survivor; preserve survivor on overlapping
      //      (practice_area_id, grade_key, effective_from..effective_to) ranges and remove colliding rows.
      const overrideRowsRes = await tx.query<{
        tenant_id: string;
        id: string;
        client_type: string;
        client_id: string;
        practice_area_id: string | null;
        grade_key: string;
        effective_from_ymd: string;
        effective_to_ymd: string | null;
      }>(
        `SELECT tenant_id, id, client_type, client_id, practice_area_id, grade_key,
                TO_CHAR(effective_from, 'YYYY-MM-DD') AS effective_from_ymd,
                TO_CHAR(effective_to, 'YYYY-MM-DD') AS effective_to_ymd
         FROM public.client_rate_overrides
         WHERE tenant_id = $1 AND client_id = ANY($2::text[])
         ORDER BY CASE WHEN client_id = $3 THEN 0 ELSE 1 END, effective_from ASC, id ASC
         FOR UPDATE`,
        [ctx.tenantId, [survivorId, mergedId], survivorId],
      );
      const acceptedSurvivorOverrides: Array<{
        practiceAreaId: string | null;
        gradeKey: string;
        effectiveFrom: string;
        effectiveTo: string | null;
      }> = [];
      const mergedOverridesToCheck: Array<{
        id: string;
        practiceAreaId: string | null;
        gradeKey: string;
        effectiveFrom: string;
        effectiveTo: string | null;
      }> = [];
      for (const row of overrideRowsRes.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'client_rate_overrides.executeMergeInTransaction');
        const normalised = {
          id: row.id,
          practiceAreaId: row.practice_area_id ?? null,
          gradeKey: row.grade_key,
          effectiveFrom: row.effective_from_ymd,
          effectiveTo: row.effective_to_ymd ?? null,
        };
        if (row.client_id === survivorId) {
          acceptedSurvivorOverrides.push(normalised);
        } else if (row.client_id === mergedId) {
          mergedOverridesToCheck.push(normalised);
        }
      }

      const repointedOverrideIds: string[] = [];
      const droppedOverrideIds: string[] = [];
      for (const mergedOvr of mergedOverridesToCheck) {
        const collidesWithSurvivor = acceptedSurvivorOverrides.some(
          (survOvr) =>
            survOvr.practiceAreaId === mergedOvr.practiceAreaId &&
            survOvr.gradeKey === mergedOvr.gradeKey &&
            doEffectiveDateRangesOverlap(
              survOvr.effectiveFrom,
              survOvr.effectiveTo,
              mergedOvr.effectiveFrom,
              mergedOvr.effectiveTo,
            ),
        );
        if (collidesWithSurvivor) {
          await tx.query(
            `DELETE FROM public.client_rate_overrides
             WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, mergedOvr.id],
          );
          droppedOverrideIds.push(mergedOvr.id);
        } else {
          await tx.query(
            `UPDATE public.client_rate_overrides
             SET client_id = $2,
                 client_type = $3,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND id = $4`,
            [ctx.tenantId, survivorId, recordType, mergedOvr.id],
          );
          acceptedSurvivorOverrides.push(mergedOvr);
          repointedOverrideIds.push(mergedOvr.id);
        }
      }

      // 12c. Repoint register_records (`R515` / `R551` / `R565` / `S0-24`):
      //      Repoint person_id / organisation_id foreign-reference columns plus any matching JSON IDs
      //      (including nested `{ id: <mergedId> }` objects) in field_values_json, bumping row_version.
      if (recordType === 'person') {
        await tx.query(
          `UPDATE public.register_records
           SET person_id = $2, row_version = row_version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND person_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      } else {
        await tx.query(
          `UPDATE public.register_records
           SET organisation_id = $2, row_version = row_version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND organisation_id = $3`,
          [ctx.tenantId, survivorId, mergedId],
        );
      }
      const regRows = await tx.query<{
        tenant_id: string;
        id: string;
        field_values_json: Record<string, unknown> | null;
      }>(
        `SELECT tenant_id, id, field_values_json
         FROM public.register_records
         WHERE tenant_id = $1
           AND field_values_json::text LIKE $2 ESCAPE '\\'
         FOR UPDATE`,
        [ctx.tenantId, likeMergedPattern],
      );
      for (const regRow of regRows.rows) {
        this.assertRowTenant(ctx, regRow.tenant_id, 'register_records.executeMergeInTransaction');
        const fv = regRow.field_values_json;
        if (!fv || typeof fv !== 'object') continue;
        const repointed = repointJsonIdFieldsInValue(fv, mergedId, survivorId, {
          allowDirectIdField: true,
          repointAnyStringValue: true,
        });
        if (repointed.changed) {
          await tx.query(
            `UPDATE public.register_records
             SET field_values_json = $3::jsonb, row_version = row_version + 1, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, regRow.id, JSON.stringify(repointed.value ?? {})],
          );
        }
      }

      // 12d. Repoint intake_check_records & evidence_artifacts subject_id (`R754`):
      await tx.query(
        `UPDATE public.intake_check_records
         SET subject_id = $3
         WHERE tenant_id = $1
           AND subject_type = $2
           AND subject_id = $4`,
        [ctx.tenantId, recordType, survivorId, mergedId],
      );
      await tx.query(
        `UPDATE public.evidence_artifacts
         SET subject_id = $3
         WHERE tenant_id = $1
           AND subject_type = $2
           AND subject_id = $4`,
        [ctx.tenantId, recordType, survivorId, mergedId],
      );

      // 12e. Deduplicate and repoint information_barrier_targets & outbox target columns (`S1-09b Decision 7`)
      const deletedDuplicateBarrierTargets = await tx.query<{
        tenant_id: string;
        barrier_id: string;
      }>(
        `DELETE FROM public.information_barrier_targets ibt_m
          WHERE ibt_m.tenant_id = $1
            AND ibt_m.target_type = $2
            AND ibt_m.target_id = $4
            AND EXISTS (
              SELECT 1
                FROM public.information_barrier_targets ibt_s
               WHERE ibt_s.tenant_id = ibt_m.tenant_id
                 AND ibt_s.barrier_id = ibt_m.barrier_id
                 AND ibt_s.target_type = ibt_m.target_type
                 AND ibt_s.target_id = $3
            )
         RETURNING ibt_m.tenant_id, ibt_m.barrier_id`,
        [ctx.tenantId, recordType, survivorId, mergedId],
      );
      const repointedBarrierTargets = await tx.query<{
        tenant_id: string;
        barrier_id: string;
      }>(
        `UPDATE public.information_barrier_targets
            SET target_id = $3
          WHERE tenant_id = $1
            AND target_type = $2
            AND target_id = $4
         RETURNING tenant_id, barrier_id`,
        [ctx.tenantId, recordType, survivorId, mergedId],
      );
      const outboxTargetCol =
        recordType === 'person'
          ? 'target_person_id'
          : 'target_organisation_id';
      await tx.query(
        `UPDATE public.email_outbox
            SET ${outboxTargetCol} = $2,
                updated_at = NOW()
          WHERE tenant_id = $1
            AND ${outboxTargetCol} = $3`,
        [ctx.tenantId, survivorId, mergedId],
      );
      await tx.query(
        `UPDATE public.teams_activity_outbox
            SET ${outboxTargetCol} = $2,
                updated_at = NOW()
          WHERE tenant_id = $1
            AND ${outboxTargetCol} = $3`,
        [ctx.tenantId, survivorId, mergedId],
      );

      // 12f. Repoint matter_handovers person FK columns on person merge (`R1116`)
      if (recordType === 'person') {
        const nowMergeIso = new Date().toISOString();
        for (const col of [
          'from_person_id',
          'to_person_id',
          'undertakings_to_person_id',
          'proposed_by_id',
          'decided_by_id',
          'confirmed_by_id',
        ] as const) {
          await tx.query(
            `UPDATE public.matter_handovers
                SET ${col} = $2,
                    updated_at = $4::timestamptz
              WHERE tenant_id = $1 AND ${col} = $3`,
            [ctx.tenantId, survivorId, mergedId, nowMergeIso],
          );
        }
        const selfOpenProposals = await tx.query<{
          tenant_id: string;
          id: string;
          acceptance_task_id: string | null;
        }>(
          `SELECT tenant_id, id, acceptance_task_id
             FROM public.matter_handovers
            WHERE tenant_id = $1
              AND status = 'proposed'
              AND from_person_id = to_person_id
            ORDER BY id ASC
            FOR UPDATE`,
          [ctx.tenantId],
        );
        for (const sp of selfOpenProposals.rows) {
          this.assertRowTenant(ctx, sp.tenant_id, 'matter_handovers.executeMergeInTransaction');
          await tx.query(
            `UPDATE public.matter_handovers
                SET status = 'cancelled',
                    decided_by_id = $3,
                    decided_at = $4::timestamptz,
                    decision_note = 'Cancelled because outgoing and incoming person records were merged.',
                    row_version = row_version + 1,
                    updated_at = $4::timestamptz
              WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, sp.id, ctx.actorId || survivorId, nowMergeIso],
          );
          if (sp.acceptance_task_id) {
            await tx.query(
              `UPDATE public.tasks
                  SET status = 'Cancelled',
                      completed_by_id = $3,
                      completed_at = $4::timestamptz,
                      updated_by_id = $3,
                      updated_at = $4::timestamptz,
                      profile_json = COALESCE(profile_json, '{}'::jsonb) || jsonb_build_object(
                        'status', 'Cancelled',
                        'completedById', $3::text,
                        'completedAt', $4::text,
                        'updatedById', $3::text,
                        'updatedAt', $4::text
                      )
                WHERE tenant_id = $1
                  AND id = $2
                  AND status NOT IN ('Done', 'Cancelled')`,
              [ctx.tenantId, sp.acceptance_task_id, ctx.actorId || survivorId, nowMergeIso],
            );
          }
        }
      }

      // 13. Record merge_history & audit_entries in the same transaction
      if (params.mergeHistory) {
        const persistedMergeHistory: TenantMergeHistoryRecord =
          repointedDocumentsCount > 0 &&
          !params.mergeHistory.fieldsTaken.includes('Generated documents')
            ? {
                ...params.mergeHistory,
                fieldsTaken: [...params.mergeHistory.fieldsTaken, 'Generated documents'],
              }
            : params.mergeHistory;
        await this.upsertMergeHistoryInTx(tx, ctx, persistedMergeHistory);
      }
      const barrierRepointAudit: AppendTenantAuditEntryInput[] =
        deletedDuplicateBarrierTargets.rows.length > 0 ||
        repointedBarrierTargets.rows.length > 0
          ? [
              {
                recordType,
                recordId: survivorId,
                action: 'merge',
                field: 'informationBarrierTargets',
                oldValue: mergedId,
                newValue: survivorId,
                reason: `Transferred information barrier targets on merge of ${mergedId} into ${survivorId} (repointed=${repointedBarrierTargets.rows.length}, deduplicated=${deletedDuplicateBarrierTargets.rows.length}).`,
                byId: params.mergeHistory?.byId ?? ctx.actorId ?? 'system',
                at: params.mergeHistory?.at ?? new Date().toISOString(),
              },
            ]
          : [];
      const extraOverrideMergeAudit: AppendTenantAuditEntryInput[] =
        repointedOverrideIds.length > 0 || droppedOverrideIds.length > 0
          ? [
              {
                recordType,
                recordId: survivorId,
                action: 'merge',
                field: 'clientRateOverrides',
                oldValue: mergedId,
                newValue: survivorId,
                reason: `Reconciled negotiated client rate overrides on merge of ${mergedId} into ${survivorId}: repointed [${repointedOverrideIds.join(', ') || 'none'}], superseded overlapping [${droppedOverrideIds.join(', ') || 'none'}].`,
                byId: params.mergeHistory?.byId ?? ctx.actorId ?? 'system',
                at: params.mergeHistory?.at ?? new Date().toISOString(),
              },
            ]
          : [];
      const combinedAuditEntries = [
        ...(params.auditEntries ?? []),
        ...barrierRepointAudit,
        ...extraOverrideMergeAudit,
      ];
      if (combinedAuditEntries.length > 0) {
        const auditRepo = new TenantAuditRepository({
          poolManager: this.explicitPoolManager,
        });
        await auditRepo.appendAuditEntries(ctx, combinedAuditEntries);
      }
      return { repointedDocumentsCount };
    });
  }

  // ============================================================================
  // S1-02a Scoped Lookups & Candidate Graph Selection
  // ============================================================================

  public async listPeopleByIds<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    personIds: readonly string[],
    options?: PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const cleanIds = Array.from(
      new Set(personIds.map((id) => id?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildPersonVisibleSql('p', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, cleanIds]
        : [ctx.tenantId, cleanIds, viewerId];
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE p.tenant_id = $1
           AND p.id = ANY($2::text[])${barrierClause}
         ORDER BY p.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  public async listOrganisationsByIds<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    organisationIds: readonly string[],
    options?: PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const cleanIds = Array.from(
      new Set(organisationIds.map((id) => id?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('o', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, cleanIds]
        : [ctx.tenantId, cleanIds, viewerId];
      const res = await tx.query<DbOrganisationRow>(
        `SELECT o.* FROM public.organisations o
         WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])${barrierClause}
         ORDER BY o.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  public async listLinksForEntities<TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord>(
    ctx: TenantContext,
    filter: {
      readonly personIds?: readonly string[];
      readonly organisationIds?: readonly string[];
    } & PartyBarrierReadOptions,
  ): Promise<TLink[]> {
    const pIds = Array.from(
      new Set((filter.personIds ?? []).map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    const oIds = Array.from(
      new Set((filter.organisationIds ?? []).map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (pIds.length === 0 && oIds.length === 0) return [];
    const includeRestricted = filter.includeRestricted === true;
    const viewerId = filter.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses: string[] = [];
      const params: unknown[] = [ctx.tenantId];
      if (pIds.length > 0) {
        params.push(pIds);
        clauses.push(`pol.person_id = ANY($${params.length}::text[])`);
      }
      if (oIds.length > 0) {
        params.push(oIds);
        clauses.push(`pol.organisation_id = ANY($${params.length}::text[])`);
      }
      let barrierSql = '';
      if (!includeRestricted) {
        params.push(viewerId);
        const vIdx = params.length;
        barrierSql = ` AND (NOT ${buildTargetBarrierHiddenSql('person', 'pol.person_id', vIdx, 'pol.tenant_id')}) AND (NOT ${buildTargetBarrierHiddenSql('organisation', 'pol.organisation_id', vIdx, 'pol.tenant_id')})`;
      }
      const res = await tx.query<DbLinkRow>(
        `SELECT pol.* FROM public.person_organisation_links pol
         WHERE pol.tenant_id = $1 AND (${clauses.join(' OR ')})${barrierSql}
         ORDER BY pol.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Link');
        return mapLinkRow<TLink>(row);
      });
    });
  }

  public async listNotesForRecords<TNote extends TenantNoteRecord = TenantNoteRecord>(
    ctx: TenantContext,
    records: readonly { readonly recordType: string; readonly recordId: string }[],
    options?: PartyBarrierReadOptions,
  ): Promise<TNote[]> {
    const clean = records.filter((r) => r.recordType?.trim() && r.recordId?.trim());
    if (clean.length === 0) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const recordIds = Array.from(new Set(clean.map((r) => r.recordId)));
      const recordTypes = Array.from(new Set(clean.map((r) => r.recordType)));
      const params: unknown[] = [ctx.tenantId, recordTypes, recordIds];
      let barrierSql = '';
      if (!includeRestricted) {
        params.push(viewerId);
        const vIdx = params.length;
        barrierSql = ` AND NOT (
          (n.record_type = 'person' AND ${buildTargetBarrierHiddenSql('person', 'n.record_id', vIdx, 'n.tenant_id')})
          OR (n.record_type = 'organisation' AND ${buildTargetBarrierHiddenSql('organisation', 'n.record_id', vIdx, 'n.tenant_id')})
          OR (n.record_type = 'document' AND ${buildTargetBarrierHiddenSql('document', 'n.record_id', vIdx, 'n.tenant_id')})
          OR (n.record_type = 'matter' AND (
            ${buildTargetBarrierHiddenSql('matter', 'n.record_id', vIdx, 'n.tenant_id')}
            OR EXISTS (
              SELECT 1
                FROM public.matters nm
               WHERE nm.tenant_id = n.tenant_id
                 AND nm.id = n.record_id
                 AND ${buildMatterBarrierHiddenSql('nm', vIdx)}
            )
          ))
        )`;
      }
      const res = await tx.query<DbNoteRow>(
        `SELECT n.* FROM public.notes n
         WHERE n.tenant_id = $1
           AND n.record_type = ANY($2::text[])
           AND n.record_id = ANY($3::text[])${barrierSql}
         ORDER BY n.created_at DESC, n.id DESC`,
        params,
      );
      const wanted = new Set(clean.map((r) => `${r.recordType}::${r.recordId}`));
      return res.rows
        .filter((row) => {
          this.assertRowTenant(ctx, row.tenant_id, 'Note');
          return wanted.has(`${row.record_type}::${row.record_id}`);
        })
        .map((row) => mapNoteRow<TNote>(row));
    });
  }

  public async listMergeHistoryForEntity<TMerge extends TenantMergeHistoryRecord = TenantMergeHistoryRecord>(
    ctx: TenantContext,
    entityId: string,
    recordType?: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TMerge[]> {
    if (!entityId?.trim()) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const params: unknown[] = [ctx.tenantId, entityId.trim()];
      let typeClause = '';
      if (recordType) {
        params.push(recordType);
        typeClause = ` AND mh.record_type = $${params.length}`;
      }
      let barrierClause = '';
      if (!includeRestricted) {
        params.push(viewerId);
        const vIdx = params.length;
        barrierClause = ` AND NOT (
          (mh.record_type = 'person' AND (
            ${buildTargetBarrierHiddenSql('person', 'mh.survivor_id', vIdx, 'mh.tenant_id')}
            OR ${buildTargetBarrierHiddenSql('person', 'mh.merged_id', vIdx, 'mh.tenant_id')}
          ))
          OR (mh.record_type = 'organisation' AND (
            ${buildTargetBarrierHiddenSql('organisation', 'mh.survivor_id', vIdx, 'mh.tenant_id')}
            OR ${buildTargetBarrierHiddenSql('organisation', 'mh.merged_id', vIdx, 'mh.tenant_id')}
          ))
        )`;
      }
      const res = await tx.query<DbMergeHistoryRow>(
        `SELECT mh.* FROM public.merge_history mh
         WHERE mh.tenant_id = $1
           AND (mh.survivor_id = $2 OR mh.merged_id = $2)${typeClause}${barrierClause}
         ORDER BY mh.merged_at DESC, mh.id DESC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'MergeHistory');
        return mapMergeHistoryRow<TMerge>(row);
      });
    });
  }

  public async expandCorporateGroupOrganisationIds<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    seedOrganisationIds: readonly string[],
    options?: PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const cleanSeeds = Array.from(
      new Set(seedOrganisationIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanSeeds.length === 0) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const seedVisible = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('seed_org', 3)}`;
      const parentVisible = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('parent', 3)}`;
      const childVisible = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('child', 3)}`;
      const outVisible = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('o', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, cleanSeeds]
        : [ctx.tenantId, cleanSeeds, viewerId];
      const res = await tx.query<DbOrganisationRow>(
        `WITH RECURSIVE
         ancestors(id, depth) AS (
           SELECT seed_org.id, 0
           FROM public.organisations seed_org
           WHERE seed_org.tenant_id = $1 AND seed_org.id = ANY($2::text[]) AND seed_org.merged_into_id IS NULL${seedVisible}
           UNION ALL
           SELECT parent.id, a.depth + 1
           FROM ancestors a
           JOIN public.organisations child
             ON child.tenant_id = $1 AND child.id = a.id
           JOIN public.organisations parent
             ON parent.tenant_id = $1 AND parent.id = child.parent_organisation_id
           WHERE parent.merged_into_id IS NULL AND a.depth < 10${parentVisible}
         ),
         descendants(id, depth) AS (
           SELECT DISTINCT id, 0 FROM ancestors
           UNION ALL
           SELECT child.id, d.depth + 1
           FROM descendants d
           JOIN public.organisations child
             ON child.tenant_id = $1 AND child.parent_organisation_id = d.id
           WHERE child.merged_into_id IS NULL AND d.depth < 10${childVisible}
         ),
         all_group_ids AS (
           SELECT id FROM ancestors
           UNION
           SELECT id FROM descendants
         )
         SELECT o.*
         FROM public.organisations o
         JOIN all_group_ids g ON o.id = g.id
         WHERE o.tenant_id = $1${outVisible}
         ORDER BY o.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  public async findSqlDuplicateCandidates<
    TRecord extends TenantPersonRecord | TenantOrganisationRecord =
      | TenantPersonRecord
      | TenantOrganisationRecord,
  >(
    ctx: TenantContext,
    query:
      | {
          readonly kind: 'person';
          readonly id?: string;
          readonly firstName?: string;
          readonly preferredName?: string;
          readonly surname?: string;
          readonly otherNames?: readonly string[];
          readonly emails?: readonly string[];
          readonly phones?: readonly string[];
          readonly postcodes?: readonly string[];
          readonly fuzzy?: boolean;
          readonly includeMerged?: boolean;
          readonly limit?: number;
        }
      | {
          readonly kind: 'organisation';
          readonly id?: string;
          readonly legalName?: string;
          readonly otherNames?: readonly string[];
          readonly companyNumber?: string;
          readonly companyNumbers?: readonly string[];
          readonly emails?: readonly string[];
          readonly phones?: readonly string[];
          readonly postcodes?: readonly string[];
          readonly fuzzy?: boolean;
          readonly includeMerged?: boolean;
          readonly limit?: number;
        },
  ): Promise<TRecord[]> {
    const candidateLimit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.max(1, Math.min(1000, Math.floor(query.limit)))
        : 1000;
    return this.withTenantReadTransaction(ctx, async (tx) => {
      if (query.kind === 'person') {
        const emails = Array.from(
          new Set(
            (query.emails ?? [])
              .map((e) => e.trim().toLowerCase())
              .filter(Boolean),
          ),
        );
        const phoneLast9s = Array.from(
          new Set(
            (query.phones ?? []).map(normalisePhoneLast9Key).filter(Boolean),
          ),
        );
        const postcodes = Array.from(
          new Set(
            (query.postcodes ?? []).map(normalisePostcodeKey).filter(Boolean),
          ),
        );
        const nameTexts = [
          query.firstName,
          query.preferredName,
          query.surname,
          ...(query.otherNames ?? []),
        ].filter(Boolean) as string[];
        const phoneticOnly = extractTokenPhoneticKeys(nameTexts).filter(
          (k) => k.startsWith('P:') || k.startsWith('S:'),
        );
        const surnameTokens = [query.surname]
          .map(normaliseComparableNameKey)
          .filter(Boolean);
        const firstTokens = [query.firstName, query.preferredName]
          .map(normaliseComparableNameKey)
          .filter(Boolean);
        const fullTerms = Array.from(
          new Set(
            [
              `${query.firstName ?? ''} ${query.surname ?? ''}`.trim(),
              `${query.preferredName ?? ''} ${query.surname ?? ''}`.trim(),
              query.firstName?.trim() ?? '',
              query.surname?.trim() ?? '',
              ...(query.otherNames ?? []).map((n) => n.trim()),
            ].filter((t) => t.length >= 2),
          ),
        );

        const orClauses: string[] = [];
        const scoreParts: string[] = [];
        const params: unknown[] = [ctx.tenantId];

        if (query.id?.trim()) {
          params.push(query.id.trim());
          const idx = params.length;
          orClauses.push(`p.id = $${idx}`);
          scoreParts.push(`(CASE WHEN p.id = $${idx} THEN 100 ELSE 0 END)`);
        }
        if (emails.length > 0) {
          params.push(emails);
          const idx = params.length;
          const emailMatchExpr = `(p.primary_email_lower = ANY($${idx}::text[]) OR EXISTS (SELECT 1 FROM public.person_emails pe WHERE pe.tenant_id = p.tenant_id AND pe.person_id = p.id AND pe.active = TRUE AND pe.email_lower = ANY($${idx}::text[])))`;
          orClauses.push(emailMatchExpr);
          scoreParts.push(`(CASE WHEN ${emailMatchExpr} THEN 80 ELSE 0 END)`);
        }
        if (phoneLast9s.length > 0) {
          params.push(phoneLast9s);
          const idx = params.length;
          orClauses.push(`p.phone_last9_keys && $${idx}::text[]`);
          scoreParts.push(
            `(CASE WHEN p.phone_last9_keys && $${idx}::text[] THEN 70 ELSE 0 END)`,
          );
        }
        if (postcodes.length > 0) {
          params.push(postcodes);
          const idx = params.length;
          orClauses.push(`p.postcode_keys && $${idx}::text[]`);
          scoreParts.push(
            `(CASE WHEN p.postcode_keys && $${idx}::text[] THEN 50 ELSE 0 END)`,
          );
        }
        if (phoneticOnly.length > 0 && surnameTokens.length > 0) {
          const surnameKeys = extractTokenPhoneticKeys(surnameTokens).filter(
            (k) => !k.startsWith('I:'),
          );
          if (surnameKeys.length > 0) {
            params.push(surnameKeys);
            const idx = params.length;
            orClauses.push(`p.phonetic_keys && $${idx}::text[]`);
            scoreParts.push(
              `(CASE WHEN p.phonetic_keys && $${idx}::text[] THEN 15 ELSE 0 END)`,
            );
          }
        } else if (phoneticOnly.length > 0 && fullTerms.length > 0) {
          params.push(phoneticOnly);
          const idx = params.length;
          orClauses.push(`p.phonetic_keys && $${idx}::text[]`);
          scoreParts.push(
            `(CASE WHEN p.phonetic_keys && $${idx}::text[] THEN 15 ELSE 0 END)`,
          );
        }
        // Initial + surname or first-token matches when both exist (e.g. "J. Smith" vs "John Smith")
        if (firstTokens.length > 0 && surnameTokens.length > 0) {
          const firstInitials = firstTokens
            .map((t) => `I:${t[0]}`)
            .filter(Boolean);
          const surnameKeys = extractTokenPhoneticKeys(surnameTokens).filter(
            (k) => !k.startsWith('I:'),
          );
          if (firstInitials.length > 0 && surnameKeys.length > 0) {
            params.push(firstInitials, surnameKeys);
            const initIdx = params.length - 1;
            const surIdx = params.length;
            orClauses.push(
              `(p.phonetic_keys && $${initIdx}::text[] AND p.phonetic_keys && $${surIdx}::text[])`,
            );
            scoreParts.push(
              `(CASE WHEN p.phonetic_keys && $${initIdx}::text[] AND p.phonetic_keys && $${surIdx}::text[] THEN 20 ELSE 0 END)`,
            );
          }
        }
        for (const term of fullTerms) {
          params.push(`%${escapeSqlLikePattern(term)}%`);
          const likeIdx = params.length;
          params.push(term);
          const termIdx = params.length;
          const pConcat = `lower(COALESCE(p.first_name, '') || ' ' || COALESCE(p.preferred_name, '') || ' ' || COALESCE(p.other_names, '') || ' ' || COALESCE(p.surname, ''))`;
          const pFull = `lower(trim(COALESCE(p.first_name, '') || ' ' || COALESCE(p.surname, '')))`;
          const pPref = `lower(trim(COALESCE(p.preferred_name, '') || ' ' || COALESCE(p.surname, '')))`;
          const pOther = `lower(trim(COALESCE(p.other_names, '')))`;
          orClauses.push(
            `(COALESCE(p.first_name, '') || ' ' || COALESCE(p.surname, '') ILIKE $${likeIdx} OR COALESCE(p.preferred_name, '') || ' ' || COALESCE(p.surname, '') ILIKE $${likeIdx} OR COALESCE(p.other_names, '') ILIKE $${likeIdx} OR word_similarity($${termIdx}, ${pConcat}) >= 0.28 OR word_similarity(${pConcat}, $${termIdx}) >= 0.28 OR (length(${pFull}) >= 3 AND strpos(lower($${termIdx}), ${pFull}) > 0) OR (length(${pPref}) >= 3 AND strpos(lower($${termIdx}), ${pPref}) > 0) OR (length(${pOther}) >= 3 AND strpos(lower($${termIdx}), ${pOther}) > 0))`,
          );
          scoreParts.push(
            `(CASE WHEN ${pFull} = lower($${termIdx}) OR ${pPref} = lower($${termIdx}) THEN 60 WHEN COALESCE(p.first_name, '') || ' ' || COALESCE(p.surname, '') ILIKE $${likeIdx} OR COALESCE(p.preferred_name, '') || ' ' || COALESCE(p.surname, '') ILIKE $${likeIdx} OR COALESCE(p.other_names, '') ILIKE $${likeIdx} THEN 30 ELSE 10 END)`,
          );
        }

        if (orClauses.length === 0) return [];
        const mergedClause = query.includeMerged
          ? ''
          : ' AND p.merged_into_id IS NULL';
        const scoreExpr = scoreParts.length > 0 ? scoreParts.join(' + ') : '0';
        params.push(candidateLimit);
        const limitIdx = params.length;
        const res = await tx.query<DbPersonRow>(
          `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
           ${PEOPLE_LEFT_JOIN_HR}
           WHERE p.tenant_id = $1${mergedClause}
             AND (${orClauses.join(' OR ')})
           ORDER BY (${scoreExpr}) DESC, p.id ASC
           LIMIT $${limitIdx}`,
          params,
        );
        const mapped = res.rows.map((row) => {
          this.assertRowTenant(ctx, row.tenant_id, 'Person');
          return mapPersonRow<TenantPersonRecord>(row) as TRecord;
        });
        if (mapped.length > 500) {
          console.warn(
            JSON.stringify({
              level: 'warn',
              event: 'tenancy.candidate_query.high_cardinality',
              tenantId: ctx.tenantId,
              correlationId: ctx.correlationId,
              operation: 'findSqlDuplicateCandidates:person',
              candidateCount: mapped.length,
            }),
          );
        }
        return mapped;
      }

      // Organisation candidate lookup
      const companyNos = Array.from(
        new Set(
          [query.companyNumber, ...(query.companyNumbers ?? [])]
            .map(normaliseRegNumberKey)
            .filter(Boolean),
        ),
      );
      const emails = Array.from(
        new Set(
          (query.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
        ),
      );
      const emailDomains = Array.from(
        new Set(
          emails
            .map(extractEmailDomainKey)
            .filter((d) => d && !FREE_EMAIL_DOMAINS_SET.has(d)),
        ),
      );
      const phoneLast9s = Array.from(
        new Set(
          (query.phones ?? []).map(normalisePhoneLast9Key).filter(Boolean),
        ),
      );
      const postcodes = Array.from(
        new Set(
          (query.postcodes ?? []).map(normalisePostcodeKey).filter(Boolean),
        ),
      );
      const orgNames = [query.legalName, ...(query.otherNames ?? [])]
        .map((n) => n?.trim() ?? '')
        .filter((n) => n.length >= 2);
      const phoneticKeys = extractTokenPhoneticKeys(orgNames).filter(
        (k) => !k.startsWith('I:'),
      );

      const orClauses: string[] = [];
      const scoreParts: string[] = [];
      const params: unknown[] = [ctx.tenantId];

      if (query.id?.trim()) {
        params.push(query.id.trim());
        const idx = params.length;
        orClauses.push(`id = $${idx}`);
        scoreParts.push(`(CASE WHEN id = $${idx} THEN 100 ELSE 0 END)`);
      }
      if (companyNos.length > 0) {
        params.push(companyNos);
        const idx = params.length;
        orClauses.push(`norm_company_number = ANY($${idx}::text[])`);
        scoreParts.push(
          `(CASE WHEN norm_company_number = ANY($${idx}::text[]) THEN 90 ELSE 0 END)`,
        );
      }
      if (emails.length > 0) {
        params.push(emails);
        const idx = params.length;
        orClauses.push(`lower(general_email) = ANY($${idx}::text[])`);
        scoreParts.push(
          `(CASE WHEN lower(general_email) = ANY($${idx}::text[]) THEN 80 ELSE 0 END)`,
        );
      }
      if (emailDomains.length > 0) {
        params.push(emailDomains);
        const idx = params.length;
        orClauses.push(`email_domains && $${idx}::text[]`);
        scoreParts.push(
          `(CASE WHEN email_domains && $${idx}::text[] THEN 45 ELSE 0 END)`,
        );
      }
      if (phoneLast9s.length > 0) {
        params.push(phoneLast9s);
        const idx = params.length;
        orClauses.push(`phone_last9_keys && $${idx}::text[]`);
        scoreParts.push(
          `(CASE WHEN phone_last9_keys && $${idx}::text[] THEN 70 ELSE 0 END)`,
        );
      }
      if (postcodes.length > 0) {
        params.push(postcodes);
        const idx = params.length;
        orClauses.push(`postcode_keys && $${idx}::text[]`);
        scoreParts.push(
          `(CASE WHEN postcode_keys && $${idx}::text[] THEN 50 ELSE 0 END)`,
        );
      }
      if (phoneticKeys.length > 0) {
        params.push(phoneticKeys);
        const idx = params.length;
        orClauses.push(`phonetic_keys && $${idx}::text[]`);
        scoreParts.push(
          `(CASE WHEN phonetic_keys && $${idx}::text[] THEN 15 ELSE 0 END)`,
        );
      }
      for (const name of orgNames) {
        const comp = normaliseComparableNameKey(name);
        const searchTerm = comp || name;
        params.push(`%${escapeSqlLikePattern(searchTerm)}%`, searchTerm);
        const likeIdx = params.length - 1;
        const trgmIdx = params.length;
        const orgConcat = `lower(COALESCE(legal_name, '') || ' ' || COALESCE(trading_name, ''))`;
        const otherNameValueSql = `COALESCE(elem->>'name', CASE WHEN jsonb_typeof(elem) = 'string' THEN elem #>> '{}' ELSE '' END)`;
        orClauses.push(
          `(legal_name ILIKE $${likeIdx} OR trading_name ILIKE $${likeIdx} OR word_similarity($${trgmIdx}, ${orgConcat}) >= 0.28 OR word_similarity(${orgConcat}, $${trgmIdx}) >= 0.28 OR similarity(lower(legal_name), $${trgmIdx}) >= 0.25 OR (length(trim(legal_name)) >= 3 AND strpos(lower($${trgmIdx}), lower(trim(legal_name))) > 0) OR (length(trim(trading_name)) >= 3 AND strpos(lower($${trgmIdx}), lower(trim(trading_name))) > 0) OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile_json->'otherNames') = 'array' THEN profile_json->'otherNames' ELSE '[]'::jsonb END) AS elem WHERE ${otherNameValueSql} ILIKE $${likeIdx} OR word_similarity($${trgmIdx}, lower(${otherNameValueSql})) >= 0.28 OR word_similarity(lower(${otherNameValueSql}), $${trgmIdx}) >= 0.28 OR similarity(lower(${otherNameValueSql}), $${trgmIdx}) >= 0.25 OR (length(trim(${otherNameValueSql})) >= 3 AND strpos(lower($${trgmIdx}), lower(trim(${otherNameValueSql}))) > 0)))`,
        );
        scoreParts.push(
          `(CASE WHEN lower(trim(COALESCE(legal_name, ''))) = lower($${trgmIdx}) OR lower(trim(COALESCE(trading_name, ''))) = lower($${trgmIdx}) THEN 60 WHEN legal_name ILIKE $${likeIdx} OR trading_name ILIKE $${likeIdx} THEN 30 ELSE 10 END)`,
        );
      }

      if (orClauses.length === 0) return [];
      const mergedClause = query.includeMerged
        ? ''
        : ' AND merged_into_id IS NULL';
      const scoreExpr = scoreParts.length > 0 ? scoreParts.join(' + ') : '0';
      params.push(candidateLimit);
      const limitIdx = params.length;
      const res = await tx.query<DbOrganisationRow>(
        `SELECT * FROM public.organisations
         WHERE tenant_id = $1${mergedClause}
           AND (${orClauses.join(' OR ')})
         ORDER BY (${scoreExpr}) DESC, id ASC
         LIMIT $${limitIdx}`,
        params,
      );
      const mappedOrgs = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TenantOrganisationRecord>(row) as TRecord;
      });
      if (mappedOrgs.length > 500) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'tenancy.candidate_query.high_cardinality',
            tenantId: ctx.tenantId,
            correlationId: ctx.correlationId,
            operation: 'findSqlDuplicateCandidates:organisation',
            candidateCount: mappedOrgs.length,
          }),
        );
      }
      return mappedOrgs;
    });
  }

  public async findSqlConflictCandidates<
    TPerson extends TenantPersonRecord = TenantPersonRecord,
    TOrg extends TenantOrganisationRecord = TenantOrganisationRecord,
    TLink extends TenantPersonOrganisationLinkRecord = TenantPersonOrganisationLinkRecord,
  >(
    ctx: TenantContext,
    params: {
      readonly terms?: readonly string[];
      readonly emails?: readonly string[];
      readonly phones?: readonly string[];
      readonly postcodes?: readonly string[];
      readonly companyNumbers?: readonly string[];
      readonly linkedPersonIds?: readonly string[];
      readonly linkedOrganisationIds?: readonly string[];
    },
  ): Promise<{
    readonly people: TPerson[];
    readonly organisations: TOrg[];
    readonly links: TLink[];
    readonly directPersonIds: string[];
    readonly directOrganisationIds: string[];
  }> {
    const cleanTerms = Array.from(
      new Set((params.terms ?? []).map((t) => t.trim()).filter(Boolean)),
    );
    const cleanEmails = Array.from(
      new Set((params.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
    );
    const cleanPhones = Array.from(
      new Set((params.phones ?? []).map(normalisePhoneLast9Key).filter(Boolean)),
    );
    const cleanPostcodes = Array.from(
      new Set((params.postcodes ?? []).map(normalisePostcodeKey).filter(Boolean)),
    );
    const cleanCompanyNos = Array.from(
      new Set((params.companyNumbers ?? []).map(normaliseRegNumberKey).filter(Boolean)),
    );
    const seedPersonIds = new Set(
      (params.linkedPersonIds ?? []).map((x) => x.trim()).filter(Boolean),
    );
    const seedOrgIds = new Set(
      (params.linkedOrganisationIds ?? []).map((x) => x.trim()).filter(Boolean),
    );

    const personMap = new Map<string, TPerson>();
    const orgMap = new Map<string, TOrg>();

    const visitedMergePersonIds = new Set<string>();
    const visitedMergeOrgIds = new Set<string>();

    const expandMergeHistoryIds = async (
      personIds: Set<string>,
      orgIds: Set<string>,
    ): Promise<void> => {
      const seedPairs: Array<{
        recordType: 'person' | 'organisation';
        id: string;
      }> = [
        ...Array.from(personIds)
          .filter((id) => Boolean(id) && !visitedMergePersonIds.has(id))
          .map((id) => ({ recordType: 'person' as const, id })),
        ...Array.from(orgIds)
          .filter((id) => Boolean(id) && !visitedMergeOrgIds.has(id))
          .map((id) => ({ recordType: 'organisation' as const, id })),
      ];
      if (seedPairs.length === 0) return;

      for (const seed of seedPairs) {
        if (seed.recordType === 'person') visitedMergePersonIds.add(seed.id);
        else visitedMergeOrgIds.add(seed.id);
      }

      const MAX_MERGE_DEPTH = 10;
      await this.withTenantReadTransaction(ctx, async (tx) => {
        const res = await tx.query<{
          tenant_id: string;
          record_type: string;
          entity_id: string;
          depth: number;
        }>(
          `WITH RECURSIVE seeds AS (
             SELECT DISTINCT
               v."recordType"::text AS record_type,
               v.id::text AS entity_id
             FROM jsonb_to_recordset($2::jsonb) AS v("recordType" text, id text)
           ),
           chain(tenant_id, record_type, entity_id, depth, path) AS (
             SELECT
               $1::text AS tenant_id,
               s.record_type,
               s.entity_id,
               0 AS depth,
               ARRAY[s.entity_id]::text[] AS path
             FROM seeds s
             UNION ALL
             SELECT
               c.tenant_id,
               c.record_type,
               CASE
                 WHEN mh.merged_id = c.entity_id THEN mh.survivor_id
                 ELSE mh.merged_id
               END AS entity_id,
               c.depth + 1 AS depth,
               c.path || CASE
                 WHEN mh.merged_id = c.entity_id THEN mh.survivor_id
                 ELSE mh.merged_id
               END
             FROM chain c
             JOIN public.merge_history mh
               ON mh.tenant_id = $1
              AND mh.record_type = c.record_type
              AND (mh.merged_id = c.entity_id OR mh.survivor_id = c.entity_id)
             WHERE c.depth <= $3
               AND NOT (
                 (CASE WHEN mh.merged_id = c.entity_id THEN mh.survivor_id ELSE mh.merged_id END) = ANY(c.path)
               )
           )
           SELECT
             $1::text AS tenant_id,
             record_type,
             entity_id,
             MIN(depth)::int AS depth
           FROM chain
           GROUP BY record_type, entity_id`,
          [ctx.tenantId, JSON.stringify(seedPairs), MAX_MERGE_DEPTH],
        );

        let depthGuardHit = false;
        for (const row of res.rows) {
          this.assertRowTenant(ctx, row.tenant_id, 'merge_history.expand');
          if (row.depth > MAX_MERGE_DEPTH) {
            depthGuardHit = true;
            continue;
          }
          if (row.record_type === 'person') {
            visitedMergePersonIds.add(row.entity_id);
            personIds.add(row.entity_id);
          } else if (row.record_type === 'organisation') {
            visitedMergeOrgIds.add(row.entity_id);
            orgIds.add(row.entity_id);
          }
        }
        if (depthGuardHit) {
          console.warn(
            JSON.stringify({
              level: 'warn',
              event: 'tenancy.merge_history.depth_guard_hit',
              tenantId: ctx.tenantId,
              correlationId: ctx.correlationId,
              maxDepth: MAX_MERGE_DEPTH,
            }),
          );
        }
      });
    };

    // Step 1: Traverse multi-hop merge history chains BEFORE loading seed people/organisations
    if (seedPersonIds.size > 0 || seedOrgIds.size > 0) {
      await expandMergeHistoryIds(seedPersonIds, seedOrgIds);
      const [directPeople, directOrgs] = await Promise.all([
        this.listPeopleByIds<TPerson>(ctx, Array.from(seedPersonIds), {
          includeRestricted: true, // Reason: conflict candidate loader must detect restricted matches before domain redaction.
        }),
        this.listOrganisationsByIds<TOrg>(ctx, Array.from(seedOrgIds), {
          includeRestricted: true, // Reason: conflict candidate loader must detect restricted matches before domain redaction.
        }),
      ]);
      for (const p of directPeople) personMap.set(p.id, p);
      for (const o of directOrgs) orgMap.set(o.id, o);
    }

    const STOP_WORDS = new Set([
      'the',
      'and',
      'of',
      'for',
      'in',
      'at',
      'by',
      'to',
      'corp',
      'uk',
      'group',
      'holdings',
      ...NAME_ORG_SUFFIXES,
    ]);
    const filteredTerms = cleanTerms.filter((term) => {
      const tokens = normaliseComparableNameKey(term).split(' ').filter(Boolean);
      const rawTokens = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const informativeTokens = tokens.filter(
        (t) => !STOP_WORDS.has(t) && t.length >= 2,
      );
      return informativeTokens.length > 0 || rawTokens.length >= 2;
    });
    const effectiveTerms =
      filteredTerms.length > 0 ? filteredTerms : cleanTerms;

    // Step 2: Query people & organisations matching terms/emails/phones/postcodes/companyNos
    for (const term of effectiveTerms) {
      const tokens = normaliseComparableNameKey(term).split(' ').filter(Boolean);
      const nonStopTokens = tokens.filter((t) => !STOP_WORDS.has(t));
      const hintTokens = nonStopTokens.length > 0 ? nonStopTokens : tokens;
      const firstNameGuess = hintTokens.length >= 2 ? hintTokens[0] : term;
      const surnameGuess =
        hintTokens.length >= 2 ? hintTokens[hintTokens.length - 1] : undefined;
      const strippedPhrase =
        nonStopTokens.length > 0 && nonStopTokens.length < tokens.length
          ? nonStopTokens.join(' ')
          : null;
      const orgOtherNames = strippedPhrase ? [term, strippedPhrase] : [term];
      const [pHits, oHits] = await Promise.all([
        this.findSqlDuplicateCandidates<TPerson>(ctx, {
          kind: 'person',
          firstName: firstNameGuess,
          surname: surnameGuess,
          otherNames: orgOtherNames,
          emails: cleanEmails,
          phones: cleanPhones,
          postcodes: cleanPostcodes,
          fuzzy: true,
          includeMerged: true,
        }),
        this.findSqlDuplicateCandidates<TOrg>(ctx, {
          kind: 'organisation',
          legalName: term,
          otherNames: orgOtherNames,
          companyNumbers: cleanCompanyNos,
          emails: cleanEmails,
          phones: cleanPhones,
          postcodes: cleanPostcodes,
          fuzzy: true,
          includeMerged: true,
        }),
      ]);
      for (const p of pHits) personMap.set(p.id, p);
      for (const o of oHits) orgMap.set(o.id, o);
    }

    if (
      effectiveTerms.length === 0 &&
      (cleanEmails.length > 0 ||
        cleanPhones.length > 0 ||
        cleanPostcodes.length > 0 ||
        cleanCompanyNos.length > 0)
    ) {
      const [pHits, oHits] = await Promise.all([
        this.findSqlDuplicateCandidates<TPerson>(ctx, {
          kind: 'person',
          emails: cleanEmails,
          phones: cleanPhones,
          postcodes: cleanPostcodes,
          includeMerged: true,
        }),
        this.findSqlDuplicateCandidates<TOrg>(ctx, {
          kind: 'organisation',
          companyNumbers: cleanCompanyNos,
          emails: cleanEmails,
          phones: cleanPhones,
          postcodes: cleanPostcodes,
          includeMerged: true,
        }),
      ]);
      for (const p of pHits) personMap.set(p.id, p);
      for (const o of oHits) orgMap.set(o.id, o);
    }

    // Expand merge chains for any Step 2 hits so merged hits resolve their survivors & prior siblings
    if (personMap.size > 0 || orgMap.size > 0) {
      const chainPersonIds = new Set(personMap.keys());
      const chainOrgIds = new Set(orgMap.keys());
      await expandMergeHistoryIds(chainPersonIds, chainOrgIds);
      const missingChainPersonIds = Array.from(chainPersonIds).filter(
        (id) => !personMap.has(id),
      );
      const missingChainOrgIds = Array.from(chainOrgIds).filter(
        (id) => !orgMap.has(id),
      );
      if (missingChainPersonIds.length > 0 || missingChainOrgIds.length > 0) {
        const [chainPeople, chainOrgs] = await Promise.all([
          this.listPeopleByIds<TPerson>(ctx, missingChainPersonIds, {
            includeRestricted: true, // Reason: resolve merge-chain survivors so conflict redaction still catches merged restricted parties.
          }),
          this.listOrganisationsByIds<TOrg>(ctx, missingChainOrgIds, {
            includeRestricted: true, // Reason: resolve merge-chain survivors so conflict redaction still catches merged restricted parties.
          }),
        ]);
        for (const p of chainPeople) personMap.set(p.id, p);
        for (const o of chainOrgs) orgMap.set(o.id, o);
      }
    }

    const directPersonIds = Array.from(personMap.keys());
    const directOrganisationIds = Array.from(orgMap.keys());

    // Step 3: Expand corporate groups (ancestors & descendants) and 2-hop person-organisation links
    if (orgMap.size > 0) {
      const groupOrgs = await this.expandCorporateGroupOrganisationIds<TOrg>(
        ctx,
        Array.from(orgMap.keys()),
        { includeRestricted: true }, // Reason: corporate-group conflict detection includes restricted parents/subsidiaries for redacted hits.
      );
      for (const o of groupOrgs) orgMap.set(o.id, o);
    }

    const linksHop1 = await this.listLinksForEntities<TLink>(ctx, {
      personIds: Array.from(personMap.keys()),
      organisationIds: Array.from(orgMap.keys()),
      includeRestricted: true, // Reason: link-based conflict detection must see barriered links for redacted hits before caller scoping (`R918`).
    });

    const missingPersonIds = new Set<string>();
    const missingOrgIds = new Set<string>();
    for (const ln of linksHop1) {
      if (ln.personId && !personMap.has(ln.personId)) missingPersonIds.add(ln.personId);
      if (ln.organisationId && !orgMap.has(ln.organisationId)) {
        missingOrgIds.add(ln.organisationId);
      }
    }

    if (missingPersonIds.size > 0 || missingOrgIds.size > 0) {
      const [extraPeople, extraOrgs, groupOrgsHop2] = await Promise.all([
        this.listPeopleByIds<TPerson>(ctx, Array.from(missingPersonIds), {
          includeRestricted: true, // Reason: hydrate linked conflict candidates prior to barrier redaction.
        }),
        this.listOrganisationsByIds<TOrg>(ctx, Array.from(missingOrgIds), {
          includeRestricted: true, // Reason: hydrate linked conflict candidates prior to barrier redaction.
        }),
        missingOrgIds.size > 0
          ? this.expandCorporateGroupOrganisationIds<TOrg>(
              ctx,
              Array.from(missingOrgIds),
              { includeRestricted: true }, // Reason: expand corporate-group conflict closure before barrier redaction.
            )
          : Promise.resolve([]),
      ]);
      for (const p of extraPeople) personMap.set(p.id, p);
      for (const o of extraOrgs) orgMap.set(o.id, o);
      for (const o of groupOrgsHop2) orgMap.set(o.id, o);
    }

    // Fetch all links touching the expanded person/org closure so searchMatterConflicts link checks are complete
    const allLinks = await this.listLinksForEntities<TLink>(ctx, {
      personIds: Array.from(personMap.keys()),
      organisationIds: Array.from(orgMap.keys()),
      includeRestricted: true, // Reason: supply full candidate links to redacted conflict search (`R918`).
    });

    const peopleOut = Array.from(personMap.values());
    const orgsOut = Array.from(orgMap.values());
    if (peopleOut.length + orgsOut.length > 500) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'tenancy.candidate_query.high_cardinality',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          operation: 'findSqlConflictCandidates',
          candidateCount: peopleOut.length + orgsOut.length,
        }),
      );
    }

    return {
      people: peopleOut,
      organisations: orgsOut,
      links: allLinks,
      directPersonIds,
      directOrganisationIds,
    };
  }

  // ============================================================================
  // Counts & Clear
  // ============================================================================

  public async countAllTenantPartyRows(ctx: TenantContext): Promise<{
    people: number;
    personEmails: number;
    organisations: number;
    links: number;
    notes: number;
    mergeHistory: number;
  }> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{
        p_cnt: number;
        pe_cnt: number;
        o_cnt: number;
        l_cnt: number;
        n_cnt: number;
        mrg_cnt: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.people WHERE tenant_id = $1) AS p_cnt,
           (SELECT COUNT(*)::int FROM public.person_emails WHERE tenant_id = $1) AS pe_cnt,
           (SELECT COUNT(*)::int FROM public.organisations WHERE tenant_id = $1) AS o_cnt,
           (SELECT COUNT(*)::int FROM public.person_organisation_links WHERE tenant_id = $1) AS l_cnt,
           (SELECT COUNT(*)::int FROM public.notes WHERE tenant_id = $1) AS n_cnt,
           (SELECT COUNT(*)::int FROM public.merge_history WHERE tenant_id = $1) AS mrg_cnt`,
        [ctx.tenantId],
      );
      const row = res.rows[0];
      return {
        people: Number(row?.p_cnt ?? 0),
        personEmails: Number(row?.pe_cnt ?? 0),
        organisations: Number(row?.o_cnt ?? 0),
        links: Number(row?.l_cnt ?? 0),
        notes: Number(row?.n_cnt ?? 0),
        mergeHistory: Number(row?.mrg_cnt ?? 0),
      };
    });
  }

  public async listPeopleOwnedByPerson<
    TPerson extends TenantPersonRecord = TenantPersonRecord,
  >(
    ctx: TenantContext,
    ownerPersonId: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const cleanId = ownerPersonId?.trim();
    if (!cleanId) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildPersonVisibleSql('p', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, cleanId]
        : [ctx.tenantId, cleanId, viewerId];
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE p.tenant_id = $1
           AND p.merged_into_id IS NULL
           AND (
             p.profile_json->>'recordOwnerId' = $2
             OR p.profile_json->>'relationshipOwnerId' = $2
             OR p.profile_json->>'verificationReviewerId' = $2
           )${barrierClause}
         ORDER BY p.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  public async listOrganisationsOwnedByPerson<
    TOrg extends TenantOrganisationRecord = TenantOrganisationRecord,
  >(
    ctx: TenantContext,
    ownerPersonId: string,
    options?: PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const cleanId = ownerPersonId?.trim();
    if (!cleanId) return [];
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const barrierClause = includeRestricted
        ? ''
        : ` AND ${buildOrganisationVisibleSql('o', 3)}`;
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId, cleanId]
        : [ctx.tenantId, cleanId, viewerId];
      const res = await tx.query<DbOrganisationRow>(
        `SELECT o.* FROM public.organisations o
         WHERE o.tenant_id = $1
           AND o.merged_into_id IS NULL
           AND (
             o.relationship_partner_id = $2
             OR o.profile_json->>'recordOwnerId' = $2
             OR o.profile_json->>'reviewerId' = $2
           )${barrierClause}
         ORDER BY o.id ASC`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  private buildPeoplePageWhereSql(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly employeesOnly?: boolean;
      readonly nonEmployeesOnly?: boolean;
      readonly employeesAndLeaversOnly?: boolean;
      readonly excludeEmployeesAndLeavers?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly archivedOnly?: boolean;
      readonly inactiveStatusIds?: readonly string[];
      readonly relationshipRoleId?: string;
      readonly relationshipStatusId?: string;
      readonly relationshipOwnerId?: string;
      readonly excludeIds?: readonly string[];
      readonly query?: string;
    } & PartyBarrierReadOptions,
  ): { readonly whereSql: string; readonly params: unknown[] } {
    const includeMerged = options?.includeMerged ?? true;
    const employeesOnly = options?.employeesOnly ?? false;
    const nonEmployeesOnly = options?.nonEmployeesOnly ?? false;
    const employeesAndLeaversOnly = options?.employeesAndLeaversOnly ?? false;
    const excludeEmployeesAndLeavers =
      options?.excludeEmployeesAndLeavers ?? false;
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    const excludeInactiveStatusIds = Array.from(
      new Set(
        (options?.excludeInactiveStatusIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const inactiveStatusIds = Array.from(
      new Set(
        (options?.inactiveStatusIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const archivedOnly = options?.archivedOnly ?? false;
    const relationshipRoleId = options?.relationshipRoleId?.trim() || undefined;
    const relationshipStatusId = options?.relationshipStatusId?.trim() || undefined;
    const relationshipOwnerId = options?.relationshipOwnerId?.trim() || undefined;
    const excludeIds = Array.from(
      new Set(
        (options?.excludeIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const cleanQuery = options?.query?.trim().toLowerCase() ?? '';

    const clauses = ['p.tenant_id = $1'];
    const params: unknown[] = [ctx.tenantId];
    let viewerParamIdx: number | null = null;
    if (!includeRestricted) {
      params.push(viewerId);
      viewerParamIdx = params.length;
      clauses.push(buildPersonVisibleSql('p', viewerParamIdx));
    }
    if (!includeMerged) {
      clauses.push('p.merged_into_id IS NULL');
    }
    if (employeesOnly) {
      clauses.push('p.is_employee = TRUE');
    } else if (nonEmployeesOnly) {
      clauses.push('p.is_employee = FALSE');
    } else if (employeesAndLeaversOnly) {
      clauses.push(
        `(p.is_employee = TRUE OR EXISTS (SELECT 1 FROM public.employee_employment_records eer_chk WHERE eer_chk.tenant_id = p.tenant_id AND eer_chk.person_id = p.id))`,
      );
    }
    if (excludeEmployeesAndLeavers) {
      clauses.push(`NOT (${buildPersonHasStaffOrLeaverMarkerSqlPredicate('p')})`);
    }
    if (archivedOnly) {
      if (inactiveStatusIds.length > 0) {
        params.push(inactiveStatusIds);
        clauses.push(
          `COALESCE(p.profile_json->>'recordStatusId', 'record_status.active') = ANY($${params.length}::text[])`,
        );
      } else {
        clauses.push('FALSE');
      }
    } else if (excludeInactiveStatusIds.length > 0) {
      params.push(excludeInactiveStatusIds);
      clauses.push(
        `COALESCE(p.profile_json->>'recordStatusId', 'record_status.active') <> ALL($${params.length}::text[])`,
      );
    }
    if (relationshipRoleId) {
      params.push(relationshipRoleId);
      clauses.push(`p.relationship_role_ids_json ? $${params.length}`);
    }
    if (relationshipStatusId) {
      params.push(relationshipStatusId);
      clauses.push(
        `COALESCE(p.client_status_id, p.profile_json->>'relationshipStatusId') = $${params.length}`,
      );
    }
    if (relationshipOwnerId) {
      params.push(relationshipOwnerId);
      clauses.push(`p.profile_json->>'relationshipOwnerId' = $${params.length}`);
    }
    if (excludeIds.length > 0) {
      params.push(excludeIds);
      clauses.push(`p.id <> ALL($${params.length}::text[])`);
    }
    if (cleanQuery) {
      params.push(`%${escapeSqlLikePattern(cleanQuery)}%`);
      const pat = `$${params.length}`;
      clauses.push(
        `(
           lower(COALESCE(p.id, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.first_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.preferred_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.other_names, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.surname, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(trim(concat_ws(' ', NULLIF(p.first_name, ''), NULLIF(p.surname, '')))) LIKE ${pat} ESCAPE '\\'
           OR lower(trim(concat_ws(' ', NULLIF(p.preferred_name, ''), NULLIF(p.surname, '')))) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.job_title, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(p.primary_email_lower, '')) LIKE ${pat} ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM public.person_emails pe
             WHERE pe.tenant_id = p.tenant_id AND pe.person_id = p.id AND pe.active = TRUE AND pe.email_lower LIKE ${pat} ESCAPE '\\'
           )
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(p.phones_json) = 'array' THEN p.phones_json ELSE '[]'::jsonb END
             ) ph
             WHERE lower(COALESCE(ph->>'number', '')) LIKE ${pat} ESCAPE '\\'
           )
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(p.addresses_json) = 'array' THEN p.addresses_json ELSE '[]'::jsonb END
             ) addr
             WHERE lower(COALESCE(addr->>'town', '')) LIKE ${pat} ESCAPE '\\'
               OR lower(COALESCE(addr->>'postcode', '')) LIKE ${pat} ESCAPE '\\'
           )
           OR EXISTS (
             SELECT 1 FROM public.person_organisation_links pol
             JOIN public.organisations o
               ON o.tenant_id = pol.tenant_id AND o.id = pol.organisation_id
             WHERE pol.tenant_id = p.tenant_id
               AND pol.person_id = p.id
               ${viewerParamIdx ? `AND ${buildOrganisationVisibleSql('o', viewerParamIdx)}` : ''}
               AND (
                 lower(COALESCE(o.legal_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(o.trading_name, '')) LIKE ${pat} ESCAPE '\\'
               )
           )
         )`,
      );
    }
    return { whereSql: clauses.join(' AND '), params };
  }

  /**
   * Loads a bounded page of tenant people plus the total SQL match count (`R700`, `R702`, `R722`, `R729`).
   */
  public async listPeoplePageWithCount<
    TPerson extends TenantPersonRecord = TenantPersonRecord,
  >(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly employeesOnly?: boolean;
      readonly nonEmployeesOnly?: boolean;
      readonly employeesAndLeaversOnly?: boolean;
      readonly excludeEmployeesAndLeavers?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly archivedOnly?: boolean;
      readonly inactiveStatusIds?: readonly string[];
      readonly relationshipRoleId?: string;
      readonly relationshipStatusId?: string;
      readonly relationshipOwnerId?: string;
      readonly excludeIds?: readonly string[];
      readonly query?: string;
      readonly sortBy?: 'person' | 'status';
      readonly sortDir?: 'asc' | 'desc';
      readonly statusSortIds?: readonly string[];
      readonly limit?: number;
      readonly offset?: number;
    } & PartyBarrierReadOptions,
  ): Promise<{
    readonly items: TPerson[];
    readonly totalCount: number;
    readonly effectivePage: number;
  }> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 50;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const dirSql = options?.sortDir === 'desc' ? 'DESC' : 'ASC';
    const statusSortIds = Array.from(
      new Set((options?.statusSortIds ?? []).filter(Boolean)),
    );
    const { whereSql, params } = this.buildPeoplePageWhereSql(ctx, options);

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.people p WHERE ${whereSql}`,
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

      const pageParams: unknown[] = [...params];
      let sortSql = `lower(COALESCE(p.surname, '')) ${dirSql}, lower(COALESCE(p.first_name, '')) ${dirSql}, p.id ASC`;
      if (options?.sortBy === 'status') {
        if (statusSortIds.length > 0) {
          pageParams.push(statusSortIds);
          sortSql = `CASE WHEN COALESCE(p.client_status_id, p.profile_json->>'relationshipStatusId', '') = '' THEN 0 ELSE COALESCE(NULLIF(array_position($${pageParams.length}::text[], COALESCE(p.client_status_id, p.profile_json->>'relationshipStatusId')), 0), 9999) END ${dirSql}, lower(COALESCE(p.surname, '')) ASC, lower(COALESCE(p.first_name, '')) ASC, p.id ASC`;
        } else {
          sortSql = `lower(COALESCE(p.client_status_id, p.profile_json->>'relationshipStatusId', '')) ${dirSql}, lower(COALESCE(p.surname, '')) ASC, p.id ASC`;
        }
      }

      pageParams.push(limit, effectiveOffset);
      const res = await tx.query<DbPersonRow>(
        `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE ${whereSql}
         ORDER BY ${sortSql}
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const items = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
      return { items, totalCount, effectivePage };
    });
  }

  /**
   * Loads a bounded page of tenant people directly from SQL (`S1-02b`).
   */
  public async listPeoplePage<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly employeesOnly?: boolean;
      readonly nonEmployeesOnly?: boolean;
      readonly employeesAndLeaversOnly?: boolean;
      readonly excludeEmployeesAndLeavers?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly excludeIds?: readonly string[];
      readonly query?: string;
      readonly limit?: number;
      readonly offset?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : null;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : null;
    const { whereSql, params } = this.buildPeoplePageWhereSql(ctx, options);

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const pageParams = [...params];
      let sql = `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE ${whereSql}
         ORDER BY lower(COALESCE(p.surname, '')), lower(COALESCE(p.first_name, '')), p.id ASC`;
      if (limit !== null) {
        pageParams.push(limit);
        sql += ` LIMIT $${pageParams.length}`;
      }
      if (offset !== null) {
        pageParams.push(offset);
        sql += ` OFFSET $${pageParams.length}`;
      }
      const res = await tx.query<DbPersonRow>(sql, pageParams);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  /**
   * Searches people within the tenant using SQL predicates and an explicit limit (`S1-02b`).
   */
  public async searchPeople<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    query: string,
    options?: {
      readonly includeMerged?: boolean;
      readonly employeesOnly?: boolean;
      readonly employeesAndLeaversOnly?: boolean;
      readonly excludeEmployeesAndLeavers?: boolean;
      readonly excludeIds?: readonly string[];
      readonly limit?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 25)));
    return this.listPeoplePage<TPerson>(ctx, {
      includeMerged: options?.includeMerged ?? false,
      employeesOnly: options?.employeesOnly,
      employeesAndLeaversOnly: options?.employeesAndLeaversOnly,
      excludeEmployeesAndLeavers: options?.excludeEmployeesAndLeavers,
      excludeIds: options?.excludeIds,
      viewerId: options?.viewerId,
      includeRestricted: options?.includeRestricted,
      query,
      limit,
    });
  }

  private buildOrganisationsPageWhereSql(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly archivedOnly?: boolean;
      readonly inactiveStatusIds?: readonly string[];
      readonly relationshipTypeId?: string;
      readonly relationshipStatusId?: string;
      readonly organisationTypeId?: string;
      readonly sectorId?: string;
      readonly relationshipPartnerId?: string;
      readonly tabFilter?: {
        readonly mode: 'clients' | 'prospects' | 'referrers';
        readonly clientRelTypeIds: readonly string[];
        readonly clientStatusIds: readonly string[];
        readonly prospectRelTypeIds: readonly string[];
        readonly prospectStatusIds: readonly string[];
      };
      readonly excludeIds?: readonly string[];
      readonly query?: string;
    } & PartyBarrierReadOptions,
  ): { readonly whereSql: string; readonly params: unknown[] } {
    const includeMerged = options?.includeMerged ?? true;
    const includeRestricted = options?.includeRestricted === true;
    const viewerId = options?.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    const excludeInactiveStatusIds = Array.from(
      new Set(
        (options?.excludeInactiveStatusIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const inactiveStatusIds = Array.from(
      new Set(
        (options?.inactiveStatusIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const archivedOnly = options?.archivedOnly ?? false;
    const relationshipTypeId = options?.relationshipTypeId?.trim() || undefined;
    const relationshipStatusId = options?.relationshipStatusId?.trim() || undefined;
    const organisationTypeId = options?.organisationTypeId?.trim() || undefined;
    const sectorId = options?.sectorId?.trim() || undefined;
    const relationshipPartnerId = options?.relationshipPartnerId?.trim() || undefined;
    const excludeIds = Array.from(
      new Set(
        (options?.excludeIds ?? [])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const cleanQuery = options?.query?.trim().toLowerCase() ?? '';

    const clauses = ['organisations.tenant_id = $1'];
    const params: unknown[] = [ctx.tenantId];
    let viewerParamIdx: number | null = null;
    if (!includeRestricted) {
      params.push(viewerId);
      viewerParamIdx = params.length;
      clauses.push(buildOrganisationVisibleSql('organisations', viewerParamIdx));
    }
    if (!includeMerged) {
      clauses.push('merged_into_id IS NULL');
    }
    if (archivedOnly) {
      if (inactiveStatusIds.length > 0) {
        params.push(inactiveStatusIds);
        clauses.push(
          `COALESCE(profile_json->>'recordStatusId', 'record_status.active') = ANY($${params.length}::text[])`,
        );
      } else {
        clauses.push('FALSE');
      }
    } else if (excludeInactiveStatusIds.length > 0) {
      params.push(excludeInactiveStatusIds);
      clauses.push(
        `COALESCE(profile_json->>'recordStatusId', 'record_status.active') <> ALL($${params.length}::text[])`,
      );
    }
    if (relationshipTypeId) {
      params.push(relationshipTypeId);
      clauses.push(`relationship_type_ids_json ? $${params.length}`);
    }
    if (relationshipStatusId) {
      params.push(relationshipStatusId);
      clauses.push(
        `COALESCE(client_status_id, profile_json->>'relationshipStatusId') = $${params.length}`,
      );
    }
    if (organisationTypeId) {
      params.push(organisationTypeId);
      clauses.push(`organisation_type_id = $${params.length}`);
    }
    if (sectorId) {
      params.push(sectorId);
      const sIdx = params.length;
      clauses.push(
        `(sector_ids_json ? $${sIdx} OR profile_json->>'sectorId' = $${sIdx})`,
      );
    }
    if (relationshipPartnerId) {
      params.push(relationshipPartnerId);
      clauses.push(`relationship_partner_id = $${params.length}`);
    }
    if (options?.tabFilter) {
      const buildGroupMatchSql = (
        relIds: readonly string[],
        statIds: readonly string[],
      ): string => {
        const parts: string[] = [];
        if (relIds.length > 0) {
          params.push([...relIds]);
          parts.push(`relationship_type_ids_json ?| $${params.length}::text[]`);
        }
        if (statIds.length > 0) {
          params.push([...statIds]);
          parts.push(
            `COALESCE(client_status_id, profile_json->>'relationshipStatusId') = ANY($${params.length}::text[])`,
          );
        }
        return parts.length > 0 ? `(${parts.join(' OR ')})` : 'FALSE';
      };
      if (options.tabFilter.mode === 'clients') {
        const isClientSql = buildGroupMatchSql(
          options.tabFilter.clientRelTypeIds,
          options.tabFilter.clientStatusIds,
        );
        clauses.push(isClientSql);
      } else if (options.tabFilter.mode === 'prospects') {
        const isProspectSql = buildGroupMatchSql(
          options.tabFilter.prospectRelTypeIds,
          options.tabFilter.prospectStatusIds,
        );
        clauses.push(isProspectSql);
      } else if (options.tabFilter.mode === 'referrers') {
        const isClientSql = buildGroupMatchSql(
          options.tabFilter.clientRelTypeIds,
          options.tabFilter.clientStatusIds,
        );
        const isProspectSql = buildGroupMatchSql(
          options.tabFilter.prospectRelTypeIds,
          options.tabFilter.prospectStatusIds,
        );
        clauses.push(`NOT (${isClientSql}) AND NOT (${isProspectSql})`);
      }
    }
    if (excludeIds.length > 0) {
      params.push(excludeIds);
      clauses.push(`id <> ALL($${params.length}::text[])`);
    }
    if (cleanQuery) {
      params.push(`%${escapeSqlLikePattern(cleanQuery)}%`);
      const pat = `$${params.length}`;
      clauses.push(
        `(
           lower(COALESCE(organisations.id, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.legal_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.trading_name, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.company_number, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.general_email, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.main_phone, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.registered_address_json->>'town', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.registered_address_json->>'postcode', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.trading_address_json->>'town', '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(organisations.trading_address_json->>'postcode', '')) LIKE ${pat} ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(organisations.profile_json->'otherNames') = 'array' THEN organisations.profile_json->'otherNames' ELSE '[]'::jsonb END
             ) onm
             WHERE lower(COALESCE(onm->>'name', '')) LIKE ${pat} ESCAPE '\\'
           )
           OR EXISTS (
             SELECT 1 FROM public.person_organisation_links pol
             JOIN public.people p
               ON p.tenant_id = pol.tenant_id AND p.id = pol.person_id
             WHERE pol.tenant_id = organisations.tenant_id
               AND pol.organisation_id = organisations.id
               ${viewerParamIdx ? `AND ${buildPersonVisibleSql('p', viewerParamIdx)}` : ''}
               AND (
                 lower(COALESCE(p.first_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(p.preferred_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(p.surname, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(trim(concat_ws(' ', NULLIF(p.first_name, ''), NULLIF(p.surname, '')))) LIKE ${pat} ESCAPE '\\'
               )
           )
         )`,
      );
    }
    return { whereSql: clauses.join(' AND '), params };
  }

  /**
   * Loads a bounded page of tenant organisations plus total SQL match count (`R700`, `R702`, `R722`, `R729`).
   */
  public async listOrganisationsPageWithCount<
    TOrg extends TenantOrganisationRecord = TenantOrganisationRecord,
  >(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly archivedOnly?: boolean;
      readonly inactiveStatusIds?: readonly string[];
      readonly relationshipTypeId?: string;
      readonly relationshipStatusId?: string;
      readonly organisationTypeId?: string;
      readonly sectorId?: string;
      readonly relationshipPartnerId?: string;
      readonly tabFilter?: {
        readonly mode: 'clients' | 'prospects' | 'referrers';
        readonly clientRelTypeIds: readonly string[];
        readonly clientStatusIds: readonly string[];
        readonly prospectRelTypeIds: readonly string[];
        readonly prospectStatusIds: readonly string[];
      };
      readonly excludeIds?: readonly string[];
      readonly query?: string;
      readonly sortBy?: 'organisation' | 'status';
      readonly sortDir?: 'asc' | 'desc';
      readonly statusSortIds?: readonly string[];
      readonly limit?: number;
      readonly offset?: number;
    } & PartyBarrierReadOptions,
  ): Promise<{
    readonly items: TOrg[];
    readonly totalCount: number;
    readonly effectivePage: number;
  }> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 50;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const dirSql = options?.sortDir === 'desc' ? 'DESC' : 'ASC';
    const statusSortIds = Array.from(
      new Set((options?.statusSortIds ?? []).filter(Boolean)),
    );
    const { whereSql, params } = this.buildOrganisationsPageWhereSql(ctx, options);

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.organisations WHERE ${whereSql}`,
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

      const pageParams: unknown[] = [...params];
      let sortSql = `lower(COALESCE(organisations.legal_name, '')) ${dirSql}, organisations.id ASC`;
      if (options?.sortBy === 'status') {
        if (statusSortIds.length > 0) {
          pageParams.push(statusSortIds);
          sortSql = `CASE WHEN COALESCE(organisations.client_status_id, organisations.profile_json->>'relationshipStatusId', '') = '' THEN 0 ELSE COALESCE(NULLIF(array_position($${pageParams.length}::text[], COALESCE(organisations.client_status_id, organisations.profile_json->>'relationshipStatusId')), 0), 9999) END ${dirSql}, lower(COALESCE(organisations.legal_name, '')) ASC, organisations.id ASC`;
        } else {
          sortSql = `lower(COALESCE(organisations.client_status_id, organisations.profile_json->>'relationshipStatusId', '')) ${dirSql}, lower(COALESCE(organisations.legal_name, '')) ASC, organisations.id ASC`;
        }
      }

      pageParams.push(limit, effectiveOffset);
      const res = await tx.query<DbOrganisationRow>(
        `SELECT * FROM public.organisations
         WHERE ${whereSql}
         ORDER BY ${sortSql}
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const items = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
      return { items, totalCount, effectivePage };
    });
  }

  /**
   * Loads a bounded page of tenant organisations directly from SQL (`S1-02b`).
   */
  public async listOrganisationsPage<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    options?: {
      readonly includeMerged?: boolean;
      readonly excludeInactiveStatusIds?: readonly string[];
      readonly excludeIds?: readonly string[];
      readonly query?: string;
      readonly limit?: number;
      readonly offset?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : null;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : null;
    const { whereSql, params } = this.buildOrganisationsPageWhereSql(ctx, options);

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const pageParams = [...params];
      let sql = `SELECT * FROM public.organisations
         WHERE ${whereSql}
         ORDER BY lower(COALESCE(legal_name, '')), id ASC`;
      if (limit !== null) {
        pageParams.push(limit);
        sql += ` LIMIT $${pageParams.length}`;
      }
      if (offset !== null) {
        pageParams.push(offset);
        sql += ` OFFSET $${pageParams.length}`;
      }
      const res = await tx.query<DbOrganisationRow>(sql, pageParams);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  /**
   * Searches organisations within the tenant using SQL predicates and an explicit limit (`S1-02b`).
   */
  public async searchOrganisations<TOrg extends TenantOrganisationRecord = TenantOrganisationRecord>(
    ctx: TenantContext,
    query: string,
    options?: {
      readonly includeMerged?: boolean;
      readonly excludeIds?: readonly string[];
      readonly limit?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 25)));
    return this.listOrganisationsPage<TOrg>(ctx, {
      includeMerged: options?.includeMerged ?? false,
      excludeIds: options?.excludeIds,
      viewerId: options?.viewerId,
      includeRestricted: options?.includeRestricted,
      query,
      limit,
    });
  }

  /**
   * Returns active, non-merged people likely needing attention (possible duplicate, expired
   * verification, or stale verification date) so dashboards avoid loading all people (`S1-02b`).
   */
  public async listPeopleRequiringAttention<TPerson extends TenantPersonRecord = TenantPersonRecord>(
    ctx: TenantContext,
    criteria: {
      readonly inactiveRecordStatusIds?: readonly string[];
      readonly possibleDuplicateStatusIds?: readonly string[];
      readonly expiredVerificationStatusIds?: readonly string[];
      readonly staleBeforeIso?: string;
      readonly ownerPersonId?: string;
      readonly limit?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TPerson[]> {
    const inactiveIds = Array.from(new Set((criteria.inactiveRecordStatusIds ?? []).filter(Boolean)));
    const duplicateIds = Array.from(new Set((criteria.possibleDuplicateStatusIds ?? []).filter(Boolean)));
    const expiredIds = Array.from(new Set((criteria.expiredVerificationStatusIds ?? []).filter(Boolean)));
    const staleDate = criteria.staleBeforeIso?.trim().slice(0, 10) || '';
    const ownerPersonId = criteria.ownerPersonId?.trim() || '';
    const includeRestricted = criteria.includeRestricted === true;
    const viewerId = criteria.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    const limit =
      typeof criteria.limit === 'number' && Number.isFinite(criteria.limit)
        ? Math.max(1, Math.min(500, Math.floor(criteria.limit)))
        : null;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['p.tenant_id = $1', 'p.merged_into_id IS NULL'];
      const params: unknown[] = [ctx.tenantId];
      if (!includeRestricted) {
        params.push(viewerId);
        clauses.push(buildPersonVisibleSql('p', params.length));
      }
      if (inactiveIds.length > 0) {
        params.push(inactiveIds);
        clauses.push(
          `COALESCE(p.profile_json->>'recordStatusId', 'record_status.active') <> ALL($${params.length}::text[])`,
        );
      }
      if (ownerPersonId) {
        params.push(ownerPersonId);
        const oIdx = params.length;
        clauses.push(
          `(
             p.profile_json->>'recordOwnerId' = $${oIdx}
             OR p.profile_json->>'relationshipOwnerId' = $${oIdx}
             OR p.profile_json->>'verificationReviewerId' = $${oIdx}
           )`,
        );
      }
      const attentionOr: string[] = [];
      if (duplicateIds.length > 0) {
        params.push(duplicateIds);
        attentionOr.push(`p.profile_json->>'duplicateStatusId' = ANY($${params.length}::text[])`);
      }
      if (expiredIds.length > 0) {
        params.push(expiredIds);
        attentionOr.push(
          `COALESCE(p.aml_status_id, p.profile_json->>'verificationStatusId') = ANY($${params.length}::text[])`,
        );
      }
      if (staleDate) {
        params.push(staleDate);
        attentionOr.push(
          `(p.is_employee = FALSE AND NULLIF(p.profile_json->>'lastVerifiedAt', '') IS NOT NULL AND LEFT(p.profile_json->>'lastVerifiedAt', 10) <= $${params.length})`,
        );
      }
      if (attentionOr.length === 0) return [];
      clauses.push(`(${attentionOr.join(' OR ')})`);

      let sql = `SELECT ${PEOPLE_JOINED_SELECT_COLUMNS}
         ${PEOPLE_LEFT_JOIN_HR}
         WHERE ${clauses.join(' AND ')}
         ORDER BY p.id ASC`;
      if (limit !== null) {
        params.push(limit);
        sql += ` LIMIT $${params.length}`;
      }
      const res = await tx.query<DbPersonRow>(sql, params);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Person');
        return mapPersonRow<TPerson>(row);
      });
    });
  }

  /**
   * Returns active, non-merged organisations likely needing attention (possible duplicate, expired
   * verification, potential conflict, overdue review, or stale verification) (`S1-02b`).
   */
  public async listOrganisationsRequiringAttention<
    TOrg extends TenantOrganisationRecord = TenantOrganisationRecord,
  >(
    ctx: TenantContext,
    criteria: {
      readonly inactiveRecordStatusIds?: readonly string[];
      readonly possibleDuplicateStatusIds?: readonly string[];
      readonly expiredVerificationStatusIds?: readonly string[];
      readonly potentialConflictStatusIds?: readonly string[];
      readonly reviewBeforeIso?: string;
      readonly staleBeforeIso?: string;
      readonly ownerPersonId?: string;
      readonly limit?: number;
    } & PartyBarrierReadOptions,
  ): Promise<TOrg[]> {
    const inactiveIds = Array.from(new Set((criteria.inactiveRecordStatusIds ?? []).filter(Boolean)));
    const duplicateIds = Array.from(new Set((criteria.possibleDuplicateStatusIds ?? []).filter(Boolean)));
    const expiredIds = Array.from(new Set((criteria.expiredVerificationStatusIds ?? []).filter(Boolean)));
    const conflictIds = Array.from(new Set((criteria.potentialConflictStatusIds ?? []).filter(Boolean)));
    const reviewDate = criteria.reviewBeforeIso?.trim().slice(0, 10) || '';
    const staleDate = criteria.staleBeforeIso?.trim().slice(0, 10) || '';
    const ownerPersonId = criteria.ownerPersonId?.trim() || '';
    const includeRestricted = criteria.includeRestricted === true;
    const viewerId = criteria.viewerId?.trim() ?? ctx.actorId?.trim() ?? '';
    const limit =
      typeof criteria.limit === 'number' && Number.isFinite(criteria.limit)
        ? Math.max(1, Math.min(500, Math.floor(criteria.limit)))
        : null;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const clauses = ['organisations.tenant_id = $1', 'organisations.merged_into_id IS NULL'];
      const params: unknown[] = [ctx.tenantId];
      if (!includeRestricted) {
        params.push(viewerId);
        clauses.push(buildOrganisationVisibleSql('organisations', params.length));
      }
      if (inactiveIds.length > 0) {
        params.push(inactiveIds);
        clauses.push(
          `COALESCE(profile_json->>'recordStatusId', 'record_status.active') <> ALL($${params.length}::text[])`,
        );
      }
      if (ownerPersonId) {
        params.push(ownerPersonId);
        const oIdx = params.length;
        clauses.push(
          `(
             relationship_partner_id = $${oIdx}
             OR profile_json->>'recordOwnerId' = $${oIdx}
             OR profile_json->>'reviewerId' = $${oIdx}
           )`,
        );
      }
      const attentionOr: string[] = [];
      if (duplicateIds.length > 0) {
        params.push(duplicateIds);
        attentionOr.push(`profile_json->>'duplicateStatusId' = ANY($${params.length}::text[])`);
      }
      if (expiredIds.length > 0) {
        params.push(expiredIds);
        attentionOr.push(
          `COALESCE(aml_status_id, profile_json->>'verificationStatusId') = ANY($${params.length}::text[])`,
        );
      }
      if (conflictIds.length > 0) {
        params.push(conflictIds);
        attentionOr.push(
          `COALESCE(conflict_status, profile_json->>'conflictStatusId') = ANY($${params.length}::text[])`,
        );
      }
      if (reviewDate) {
        params.push(reviewDate);
        attentionOr.push(
          `(NULLIF(profile_json->>'reviewDate', '') IS NOT NULL AND LEFT(profile_json->>'reviewDate', 10) <= $${params.length})`,
        );
      }
      if (staleDate) {
        params.push(staleDate);
        attentionOr.push(
          `(NULLIF(profile_json->>'lastVerifiedAt', '') IS NOT NULL AND LEFT(profile_json->>'lastVerifiedAt', 10) <= $${params.length})`,
        );
      }
      if (attentionOr.length === 0) return [];
      clauses.push(`(${attentionOr.join(' OR ')})`);

      let sql = `SELECT * FROM public.organisations
         WHERE ${clauses.join(' AND ')}
         ORDER BY id ASC`;
      if (limit !== null) {
        params.push(limit);
        sql += ` LIMIT $${params.length}`;
      }
      const res = await tx.query<DbOrganisationRow>(sql, params);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
        return mapOrganisationRow<TOrg>(row);
      });
    });
  }

  public async clearTenantData(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      const barrierTblRes = await tx.query<{ reg: string | null }>(
        "SELECT to_regclass('public.information_barriers')::text AS reg",
      );
      if (barrierTblRes.rows[0]?.reg) {
        await tx.query(
          'DELETE FROM public.information_barrier_principals WHERE tenant_id = $1',
          [ctx.tenantId],
        );
        await tx.query(
          'DELETE FROM public.information_barrier_targets WHERE tenant_id = $1',
          [ctx.tenantId],
        );
        await tx.query(
          'DELETE FROM public.information_barriers WHERE tenant_id = $1',
          [ctx.tenantId],
        );
        await tx.query(
          "DELETE FROM public.tenant_record_sequences WHERE tenant_id = $1 AND counter_key = 'BAR'",
          [ctx.tenantId],
        );
      }
      await tx.query('DELETE FROM public.merge_history WHERE tenant_id = $1', [
        ctx.tenantId,
      ]);
      await tx.query('DELETE FROM public.notes WHERE tenant_id = $1', [
        ctx.tenantId,
      ]);
      await tx.query(
        'DELETE FROM public.person_organisation_links WHERE tenant_id = $1',
        [ctx.tenantId],
      );
      await tx.query('DELETE FROM public.organisations WHERE tenant_id = $1', [
        ctx.tenantId,
      ]);
      await tx.query('DELETE FROM public.person_emails WHERE tenant_id = $1', [
        ctx.tenantId,
      ]);
      await tx.query(
        'DELETE FROM public.employee_sensitive_records WHERE tenant_id = $1',
        [ctx.tenantId],
      );
      await tx.query(
        'DELETE FROM public.employee_employment_records WHERE tenant_id = $1',
        [ctx.tenantId],
      );
      await tx.query('DELETE FROM public.people WHERE tenant_id = $1', [
        ctx.tenantId,
      ]);
      await tx.query(
        `DELETE FROM public.tenant_record_sequences
         WHERE tenant_id = $1 AND counter_key IN ('P', 'O', 'L', 'N', 'MRG')`,
        [ctx.tenantId],
      );
    });
  }
}

export { TenantPartyRepository as TenantDirectoryRepository };
