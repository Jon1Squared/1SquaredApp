/**
 * @platform/core-api
 * Public API and extension contract for the Platform.
 * Extensions may ONLY import from this package, never from core internals.
 */

export const CORE_VERSION = '1.1.0';
export const CORE_API_VERSION = '2.13.0';

import type {
  FeeArrangementCapEntry,
  WorkTypeFeeArrangementCapCategories,
} from '../domain/costs/statutoryCaps';

export type HostingMode = 'single_tenant' | 'multi_tenant';
export type PlatformEnvironment = 'dev' | 'test' | 'training' | 'demo' | 'live';

// Additive S2-07 (@platform/core-api 2.13.0) estimate-history public types.
export type { MatterEstimateWorkBasis } from '../domain/costs/estimateBudget';
export type { EstimateComparisonStatus } from '../domain/costs/estimateComparison';
export type EstimateRevisionStatus =
  | 'active'
  | 'pending_approval'
  | 'pending_client_agreement'
  | 'superseded'
  | 'withdrawn'
  | 'rejected';
export type EstimateRevisionSourceKind =
  | 'initial'
  | 'revision'
  | 'migrated'
  | 'reconciled_from_matter';
export type EstimateRevisionApprovalStatus =
  | 'not_required'
  | 'pending'
  | 'approved'
  | 'rejected';
export type EstimateRevisionClientAcceptanceStatus =
  | 'not_sent'
  | 'pending'
  | 'accepted'
  | 'declined';

export type HomeRoleKey =
  | 'fee_earner'
  | 'supervisor'
  | 'partner'
  | 'legal_secretary'
  | 'intake'
  | 'enquiries_coordinator'
  | 'finance'
  | 'risk_compliance'
  | 'managing_partner'
  | 'admin';

export type EmployeePermission =
  | 'employee:view_core'
  | 'employee:edit_core'
  | 'employee:hr_restricted'
  | 'employee:payroll'
  | 'employee:sensitive';

export const ALL_DOCUMENT_PERMISSION_KEYS = [
  'document_template:view',
  'document_template:build',
  'document_template:approve',
  'document_template:view_usage',
  'document_template:view_usage_by_user',
  'document_template:configure',
  'document:generate',
  'document:view',
  'document:download',
  'document:upload',
  'document:edit',
  'document:delete',
  'document:provision',
  'document_store:configure',
  'document_access:review',
  'finance:view',
] as const;

export type DocumentPermission = (typeof ALL_DOCUMENT_PERMISSION_KEYS)[number];

import type {
  KeyDateExtensionPermission,
  KeyDateExtensionPoint,
  KeyDatePermission,
} from './keyDates.types';
export * from './keyDates.types';
import type {
  RegisterAfterTransitionHookInput,
  RegisterBeforeCreateHookInput,
  RegisterBeforeCreateHookResult,
  RegisterBeforeTransitionHookInput,
  RegisterBeforeTransitionHookResult,
  RegisterExtensionPermission,
  RegisterExtensionPoint,
  RegisterPermission,
  RegistersConfiguration,
} from './registers.types';
export * from './registers.types';

export type JobOnlyPermissionKey =
  | 'tenant:provision'
  | 'tenant:migrate'
  | 'tenant:seed_demo'
  | 'keydate:run_reminders'
  | 'document_generation:purge_usage'
  | 'enquiry:run_retention_anonymise'
  | 'register:run_reminders'
  | 'notification:drain_outbox'
  | 'notification:send_digests'
  | 'quote:run_expiry'
  | 'communication:run_chases'
  | 'task:run_reminders';

export type PermissionKey =
  | EmployeePermission
  | DocumentPermission
  | KeyDatePermission
  | RegisterPermission
  | JobOnlyPermissionKey
  | 'finance:view_matter'
  | 'finance:credit_control'
  | 'finance:manage_links'
  | 'money_on_account:view'
  | 'money_on_account:request'
  | 'money_on_account:record_receipt'
  | 'risk:view'
  | 'matter:create'
  | 'matter:edit'
  | 'matter:reassign_ownership'
  | 'matter:restricted:access'
  | 'matter:restriction:lift'
  | 'barrier:view'
  | 'barrier:manage'
  | 'matter:costs:sign_off'
  | 'matter:opening_gate:override'
  | 'task:claim_any'
  | 'task:reassign_any'
  | 'task:edit'
  | 'task:comment'
  | 'enquiry:intake_view'
  | 'enquiry:create'
  | 'enquiry:edit'
  | 'enquiry:assign'
  | 'enquiry:close'
  | 'enquiry:reopen'
  | 'enquiry:anonymise'
  | 'quote:view'
  | 'quote:edit'
  | 'signoff:approve'
  | 'contact:create'
  | 'contact:edit'
  | 'record:merge'
  | 'admin:access'
  | 'admin:data_reset'
  | 'rbac:manage_config'
  | 'rbac:manage_user_overrides'
  | 'notification:view_own'
  | 'notification:manage_own_preferences';

export type PermissionDomain =
  | 'employee'
  | 'document_template'
  | 'document'
  | 'document_generation'
  | 'keydate'
  | 'key_dates'
  | 'tenancy'
  | 'finance'
  | 'risk'
  | 'matter'
  | 'task'
  | 'enquiry'
  | 'quote'
  | 'signoff'
  | 'register'
  | 'contact'
  | 'admin'
  | 'rbac'
  | 'notification'
  | 'communication';

export type PermissionSensitivity =
  | 'standard'
  | 'restricted'
  | 'confidential'
  | 'critical';

export interface PermissionRegistryEntry {
  readonly key: PermissionKey;
  readonly domain: PermissionDomain;
  readonly module?: string;
  readonly description: string;
  readonly sensitivity: PermissionSensitivity;
  readonly requiresMfa: boolean;
  readonly jobOnly?: boolean;
  readonly sinceVersion: string;
  readonly deprecated?: {
    readonly sinceVersion: string;
    readonly replacementKey?: PermissionKey;
    readonly reason: string;
  };
}

export interface PersonPermissionOverrides {
  /** Explicit permissions granted to this person on top of role/department/relationship defaults. */
  grant: PermissionKey[];
  /** Explicit permissions revoked from this person (revoke always wins over grants and defaults). */
  revoke: PermissionKey[];
  reason?: string;
  updatedAt?: string;
  updatedByUserId?: string;
}

export type RelationshipRuleKey =
  | 'is_team_lead_of_any_team'
  | 'is_team_lead_of_target_team'
  | 'is_line_manager_of_target'
  | 'is_supporting_target_fee_earner';

export interface RbacRoleDefinition {
  key: string;
  label: string;
  shortLabel?: string;
  description?: string;
  isBuiltIn?: boolean;
  permissions: PermissionKey[];
}

export interface RbacRelationshipGrantRule {
  relationship: RelationshipRuleKey;
  permissions: PermissionKey[];
  description?: string;
}

export interface RbacEmailLinkingConfig {
  enabled: boolean;
  domains: string[];
}

export interface RbacIdentityMappingConfig {
  authorityMode: 'token_only' | 'hybrid' | 'store_only';
  entraGroupToRoleKey: Record<string, string[]>;
  entraAppRoleToRoleKey: Record<string, string[]>;
  requireMfaForAdminPermissions: boolean;
  defaultRoleKeys?: string[];
  allowAcrsC1AsMfa?: boolean;
  emailLinking?: RbacEmailLinkingConfig;
}

export interface RbacConfiguration {
  roles: Record<string, RbacRoleDefinition>;
  departmentGrants: Record<string, PermissionKey[]>;
  relationshipGrants: RbacRelationshipGrantRule[];
  identityMapping: RbacIdentityMappingConfig;
}

export type ExtensionPermission =
  | 'matter:read'
  | 'client:read'
  | 'person:read'
  | 'finance:view'
  | 'document:fields:provide'
  | 'document:read'
  | 'document:write'
  | 'matter:costs:validate'
  | 'matter:open:gate'
  | 'config:read'
  | 'audit:write'
  | 'pms:sync'
  | KeyDateExtensionPermission
  | RegisterExtensionPermission;

export type ExtensionHookName =
  | 'beforeMatterCostsCalculate'
  | 'afterMatterCostsCalculate'
  | 'beforeMatterOpen'
  | 'afterMatterOpen'
  | 'onPmsOutboundCommand'
  | 'provideDocumentFields'
  | 'afterMatterDocumentsProvisioned'
  | 'beforeMatterDocumentsClose'
  | KeyDateExtensionPoint
  | RegisterExtensionPoint;

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  supportedCoreApiRange: string;
  permissions: readonly ExtensionPermission[];
  hooks: readonly ExtensionHookName[];
  uiSlots?: readonly string[];
  hookTimeoutMs?: number;
}

export interface TenantContext {
  readonly tenantId: string;
  readonly actorId: string;
  readonly actorSub?: string;
  readonly actorName: string;
  readonly actorEmail: string;
  readonly actorUpn?: string;
  readonly actorRoles: readonly string[];
  readonly actorGroups?: readonly string[];
  readonly jobPermissions?: readonly PermissionKey[];
  readonly entraObjectId?: string;
  readonly entraTenantId?: string;
  readonly mfaVerified: boolean;
  readonly hostingMode: HostingMode;
  readonly environment: PlatformEnvironment;
  readonly correlationId: string;
  readonly postgresDatabaseName: string;
  readonly blobContainerName: string;
  readonly keyVaultSecretPrefix: string;
  readonly configuredKeyVault?: TenantKeyVaultConfig;
  readonly configuredPostgresHost?: string;
}

export interface TenantKeyVaultConfig {
  readonly vaultName?: string;
  readonly vaultUri?: string;
}

export interface TenantDatabaseConfig {
  readonly dedicatedServerHost?: string;
}

export interface RateCardConfigEntry {
  id: string;
  name: string;
  practiceAreaKey: string | null;
  pmsDepartmentCode: string;
  partnerRateGbp: number;
  associateRateGbp: number;
  traineeRateGbp: number;
  customGrades: {
    id: string;
    label: string;
    hourlyRateGbp: number;
  }[];
  active: boolean;
}

export interface DisbursementPresetConfigEntry {
  id: string;
  description: string;
  defaultAmountGbp: number;
  practiceAreaKey: string | null;
  vatApplicable: boolean;
}

export type CustomFieldScreenType =
  | 'enquiry'
  | 'person'
  | 'organisation'
  | 'matter'
  | 'quote'
  | 'task';

export interface CustomFieldConfigEntry {
  id: string;
  recordType: CustomFieldScreenType;
  label: string;
  fieldType: 'text' | 'longText' | 'number' | 'date' | 'yesNo' | 'choice';
  optionsListKey?: string;
  options?: string[];
  section: string;
  required: boolean;
  sortOrder: number;
  active: boolean;
}

export type PmsFieldOwnershipDirection =
  | 'onesquared_master'
  | 'pms_master'
  | 'bidirectional';

export type PmsSyncEntityType =
  | 'client_organisation'
  | 'client_person'
  | 'matter'
  | 'fee_estimate'
  | 'employee';

export interface PmsFieldMappingEntry {
  id: string;
  entityType: PmsSyncEntityType;
  /** 1Squared field key (core property name, CORE-xxx code, or customField id) */
  onesquaredFieldKey: string;
  /** Third-party Finance/PMS DB column or API property path */
  externalFieldKey: string;
  /** System of Record ownership governing sync direction */
  ownership: PmsFieldOwnershipDirection;
  active: boolean;
}

export interface PmsIntegrationSyncConfig {
  enabled: boolean;
  providerKey: string;
  syncMode: 'read_only' | 'two_way';
  matterCodeAllocation: 'onesquared' | 'pms_on_open';
  clientCodeAllocation: 'onesquared' | 'pms_on_open';
  pollIntervalMinutes: number;
  fieldMappings: PmsFieldMappingEntry[];
  gradeRoleMap?: Record<string, string>;
}

export type PmsOutboundCommandType =
  | 'upsert_client'
  | 'open_matter'
  | 'update_matter_commercials'
  | 'revise_fee_estimate';

export interface PmsOutboundCommand<TPayload = Record<string, unknown>> {
  id: string;
  tenantId: string;
  correlationId: string;
  commandType: PmsOutboundCommandType;
  entityType: 'organisation' | 'person' | 'matter';
  onesquaredId: string;
  externalPmsCode: string | null;
  payload: TPayload;
  mappedFields: Record<string, unknown>;
  createdAt: string;
  createdById: string;
}

export interface PmsOutboundSyncResult {
  commandId: string;
  status: 'Synced' | 'Pending' | 'Failed';
  allocatedExternalPmsCode?: string | null;
  syncedAt: string;
  errorMessage?: string | null;
}

export type DocumentOutputFormat = 'docx' | 'pdf';

export type StorageProviderId =
  | 'local-fs'
  | 'azure-blob'
  | 'sharepoint'
  | 'imanage'
  | 'netdocuments';

export type MalwareScanStatus = 'pending' | 'clean' | 'infected' | 'failed';

export type GenerationEngineId = 'basic-merge' | (string & {});

export type FieldGroup =
  | 'Client'
  | 'Matter'
  | 'Financial'
  | 'Fee Earner'
  | 'Firm'
  | 'User'
  | 'Date'
  | 'Party'
  | 'Custom';

export type FieldDataType =
  | 'text'
  | 'date'
  | 'currency'
  | 'number'
  | 'boolean'
  | 'address';

export type FieldRequiredPermission =
  | 'document:generate'
  | 'finance:view'
  | 'employee:view_core';

export interface StructuredAddressValue {
  line1?: string;
  line2?: string;
  city?: string;
  county?: string;
  postcode?: string;
  country?: string;
}

export interface FieldResolutionContext {
  tenantId: string;
  nowIso?: string;
  client?: Record<string, unknown> | null;
  matter?: Record<string, unknown> | null;
  financial?: Record<string, unknown> | null;
  feeEarner?: Record<string, unknown> | null;
  firm?: Record<string, unknown> | null;
  user?: Record<string, unknown> | null;
  recipientParty?: Record<string, unknown> | null;
  counterparty?: Record<string, unknown> | null;
  customFields?: Record<string, unknown> | null;
  extensionFields?: Record<string, unknown> | null;
  promptedValues?: Record<string, unknown> | null;
}

export interface FieldCatalogueEntry {
  key: string;
  displayName: string;
  description: string;
  group: FieldGroup;
  dataType: FieldDataType;
  requiredPermission: FieldRequiredPermission;
  sinceVersion: string;
  deprecated?: {
    sinceVersion: string;
    replacementKey?: string;
    reason: string;
  };
  sampleValue?: string;
  resolve: (ctx: FieldResolutionContext) => unknown;
}

export interface ExtensionProvidedFieldDefinition {
  key: string;
  displayName: string;
  description: string;
  group: FieldGroup;
  dataType: FieldDataType;
  requiredPermission: FieldRequiredPermission;
  requiredEntityPermission:
    | 'matter:read'
    | 'client:read'
    | 'person:read'
    | 'finance:view';
}

export interface FieldProviderHookInput {
  sourceEntityType: 'matter' | 'client';
  matterId?: string;
  clientId?: string;
  matter?: Readonly<Record<string, unknown>> | null;
  client?: Readonly<Record<string, unknown>> | null;
}

export interface FieldProviderHookResult {
  definitions: ExtensionProvidedFieldDefinition[];
  values: Record<string, unknown>;
}

export type PlaceholderFilterName =
  | 'date'
  | 'currency'
  | 'upper'
  | 'title'
  | 'words'
  | 'address_single'
  | 'address_multi';

export interface ExtractedPlaceholder {
  rawToken: string;
  identifier: string;
  inlineFilter?: {
    name: PlaceholderFilterName;
    arg?: string;
  };
  locations: Array<{
    partName: string;
    paragraphIndex: number;
  }>;
}

export type PromptedFieldType = 'text' | 'date' | 'number' | 'choice';

export interface PromptedFieldDefinition {
  key: string;
  label: string;
  fieldType: PromptedFieldType;
  required: boolean;
  options?: string[];
  defaultValue?: string;
  helpText?: string;
}

export interface TemplatePlaceholderMapping {
  placeholder: string;
  sourceType: 'catalogue' | 'prompted';
  catalogueKey?: string;
  promptedKey?: string;
  formatFilter?: PlaceholderFilterName;
  formatArg?: string;
  fallbackText?: string;
  required: boolean;
}

export interface DocumentGenerationEngine {
  readonly engineId: GenerationEngineId;
  readonly supportedVersion: string;
  extractPlaceholders(docxBytes: Uint8Array): Promise<{
    placeholders: ExtractedPlaceholder[];
    validationErrors: Array<{ code: string; message: string; token?: string }>;
  }>;
  render(input: {
    docxBytes: Uint8Array;
    resolvedValues: Record<string, unknown>;
    mappings: Record<string, TemplatePlaceholderMapping>;
  }): Promise<{
    outputBytes: Uint8Array;
    missingRequiredFields: string[];
    warnings: string[];
  }>;
}

export type DocumentPdfConverterMode = 'builtin' | 'container';

export type DocumentPdfConverterFallbackMode = 'builtin' | 'fail';

export interface DocumentPdfConverter {
  readonly converterId: string;
  convertDocxToPdf(input: {
    docxBytes: Uint8Array;
    title: string;
    authorName?: string;
    readonly tenantId?: string;
    readonly correlationId?: string;
  }): Promise<Uint8Array>;
}

export interface StoredBlobMetadata {
  storageProvider: StorageProviderId;
  containerName: string;
  blobKey: string;
  externalId?: string;
  externalVersion?: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  scanStatus: MalwareScanStatus;
  scannedAt?: string;
}

export interface ScopedDownloadToken {
  url: string;
  token: string;
  expiresAt: string;
  tenantId: string;
  blobKey: string;
  sub?: string;
  documentId?: string;
}

export interface DocumentStorageProvider {
  readonly providerId: StorageProviderId;
  putObject(
    ctx: TenantContext,
    input: {
      category: 'templates' | 'documents' | 'evidence' | 'correspondence';
      objectId: string;
      fileName: string;
      contentType: string;
      bytes: Uint8Array;
      metadata?: Record<string, string>;
    },
  ): Promise<StoredBlobMetadata>;
  objectExists?(
    ctx: TenantContext,
    ref: { blobKey: string; externalId?: string },
  ): Promise<boolean>;
  getObjectBytes(
    ctx: TenantContext,
    ref: { blobKey: string; externalId?: string },
  ): Promise<Uint8Array>;
  issueScopedDownloadToken(
    ctx: TenantContext,
    ref: {
      blobKey: string;
      externalId?: string;
      fileName: string;
      documentId?: string;
    },
    ttlSeconds?: number,
  ): Promise<ScopedDownloadToken>;
  verifyScopedDownloadToken(
    ctx: TenantContext,
    token: string,
  ): Promise<{
    blobKey: string;
    fileName: string;
    sub: string;
    documentId?: string;
  }>;
  deleteObject(
    ctx: TenantContext,
    ref: { blobKey: string; externalId?: string },
  ): Promise<void>;
  getMalwareScanStatus(
    ctx: TenantContext,
    blobKey: string,
  ): Promise<MalwareScanStatus>;
}

export const CLIENT_CARE_DOCUMENT_TYPE = 'client_care' as const;
export const NON_ENGAGEMENT_DOCUMENT_TYPE = 'non_engagement' as const;

/**
 * Returns the monotonic progression rank of a matter's B2 engagement letter status:
 * - `0`: `'' | 'Drafting'` (not yet drafted)
 * - `1`: `'Drafted'`
 * - `2`: `'Sent' | 'Sent to client'`
 * - `3`: `'Signed' | 'Signed & returned'`
 */
export function getEngagementStatusRank(
  status: string | null | undefined,
): 0 | 1 | 2 | 3 {
  const normalized = (status ?? '').trim().toLowerCase();
  if (normalized === 'signed' || normalized === 'signed & returned') {
    return 3;
  }
  if (normalized === 'sent' || normalized === 'sent to client') {
    return 2;
  }
  if (normalized === 'drafted') {
    return 1;
  }
  return 0;
}

export type TemplateStatus =
  | 'Draft'
  | 'Submitted'
  | 'Active'
  | 'Rejected'
  | 'Retired';

export interface TemplateAvailabilityRules {
  sourceContexts: Array<'matter' | 'client'>;
  practiceAreaKeys?: string[];
  matterTypeKeys?: string[];
  clientTypes?: Array<'Organisation' | 'Person'>;
  allowedRoleKeys?: HomeRoleKey[];
}

export interface DocumentTemplateRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  outputDocumentType: string;
  filenamePattern: string;
  availabilityRules: TemplateAvailabilityRules;
  activeVersionId: string | null;
  status: TemplateStatus;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentTemplateVersionRecord {
  id: string;
  tenantId: string;
  templateId: string;
  versionNumber: number;
  engine: GenerationEngineId;
  status: TemplateStatus;
  storageProvider: StorageProviderId;
  blobKey: string;
  fileName: string;
  fileSha256: string;
  fileSizeBytes: number;
  scanStatus: MalwareScanStatus;
  extractedPlaceholders: ExtractedPlaceholder[];
  fieldMappings: Record<string, TemplatePlaceholderMapping>;
  promptedFields: PromptedFieldDefinition[];
  createdByUserId: string;
  createdAt: string;
  submittedByUserId?: string | null;
  submittedAt?: string | null;
  reviewedByUserId?: string | null;
  reviewedAt?: string | null;
  rejectionReason?: string | null;
  changeNote?: string | null;
}

export interface GeneratedDocumentRecord {
  id: string;
  tenantId: string;
  title: string;
  fileName: string;
  documentType: string;
  outputFormat: DocumentOutputFormat;
  mimeType: string;
  fileSizeBytes: number;
  fileSha256: string;
  templateId: string;
  templateName: string;
  templateVersionId: string;
  templateVersionNumber: number;
  storageProvider: StorageProviderId;
  storageKey: string;
  externalId?: string | null;
  externalVersion?: string | null;
  generatedByUserId: string;
  generatedByName?: string;
  generatedAt: string;
  primaryMatterId?: string | null;
  primaryClientId?: string | null;
  primaryEnquiryId?: string | null;
  recipientPartyId?: string | null;
  isDeleted: boolean;
  deletedByUserId?: string | null;
  deletedAt?: string | null;
}

export interface DocumentLinkRecord {
  id: string;
  tenantId: string;
  documentId: string;
  entityType: 'matter' | 'organisation' | 'person' | 'enquiry';
  entityId: string;
  linkRole: 'source_matter' | 'source_enquiry' | 'primary_client' | 'recipient_party';
  createdAt: string;
}

export type TemplateUsageEventType =
  | 'generated'
  | 'previewed'
  | 'blocked_missing_required'
  | 'blocked_permission';

export interface TemplateUsageEventRecord {
  id: string;
  tenantId: string;
  templateId: string;
  templateVersionId: string;
  versionNumber: number;
  eventType: TemplateUsageEventType;
  occurredAt: string;
  actorUserId: string;
  actorRoleKey: string;
  teamId?: string | null;
  practiceAreaId?: string | null;
  matterTypeId?: string | null;
  sourceEntityType: 'matter' | 'client' | 'template_builder';
  outputFormat: DocumentOutputFormat;
  missingFieldKeys: string[];
  durationMs: number;
  correlationId: string;
}

export interface TemplateUsageDailySummaryRecord {
  tenantId: string;
  bucketDate: string;
  templateId: string;
  templateVersionId: string;
  practiceAreaId: string;
  matterTypeId: string;
  teamId: string;
  generatedCount: number;
  previewedCount: number;
  blockedMissingRequiredCount: number;
  blockedPermissionCount: number;
  lastGeneratedAt: string | null;
}

export interface TemplatePackageManifest {
  packageFormatVersion: '1.0';
  exportedAt: string;
  template: {
    code: string;
    name: string;
    description: string;
    category: string;
    tags: string[];
    outputDocumentType: string;
    filenamePattern: string;
    availabilityRules: TemplateAvailabilityRules;
  };
  version: {
    engine: GenerationEngineId;
    fileName: string;
    fileSha256: string;
    docxBase64: string;
    fieldMappings: Record<string, TemplatePlaceholderMapping>;
    promptedFields: PromptedFieldDefinition[];
    changeNote?: string;
  };
}

export interface DocumentGenerationConfig {
  enabled: boolean;
  maxTemplateSizeMb: number;
  defaultOutputFormat: DocumentOutputFormat;
  allowUserFormatOverride: boolean;
  storageProvider: StorageProviderId;
  pdfConverter?: DocumentPdfConverterMode;
  pdfConverterFallback?: DocumentPdfConverterFallbackMode;
  approval: {
    requireApproval: boolean;
    allowSelfApproval: boolean;
  };
  usage: {
    retentionMonths: number;
    lowUseThreshold: number;
    showUserLevelDetail: boolean;
  };
  /**
   * @deprecated Replaced by `rbac.roles` (ADR-0011). Retained in v1.x for backward compatibility;
   * emits a deprecation warning when supplied in raw tenant config.
   */
  permissions?: {
    roleDefaults: Partial<Record<DocumentPermission, string[]>>;
  };
  customDocumentTypes: Array<{
    key: string;
    label: string;
  }>;
}

export interface TenantAuthenticationConfiguration {
  readonly requireMfaForSignIn: boolean;
}

export interface TenantConfiguration {
  schemaVersion: string;
  tenantId: string;
  displayName: string;
  hostingMode: HostingMode;
  environment: PlatformEnvironment;
  timeZone: string;
  authentication?: TenantAuthenticationConfiguration;
  branding: {
    primaryDomain: string;
    accentColorHex: string;
    logoAssetKey: string;
    contactEmail?: string;
    website?: string;
  };
  firm?: {
    contactEmail?: string;
    website?: string;
  };
  conflictReview?: {
    assigneeTeamKey?: string | null;
    assigneeRoleKey?: string | null;
  };
  featureFlags: {
    enableMatterCostsGovernance: boolean;
    enablePmsLiveRateSync: boolean;
    enableAiMatterExtraction: boolean;
    enableDemoMode?: boolean;
  };
  matterCosts: {
    rateSourceMode: 'application_table' | 'pms_when_linked';
    allowMatterRateOverrides: boolean;
    partnerSignOffThresholdGbp: number;
    vatRatePercent: number;
    pmsStaleWarningDays?: number;
    rateCards: RateCardConfigEntry[];
    disbursementPresets: DisbursementPresetConfigEntry[];
    feeArrangementCaps: FeeArrangementCapEntry[];
  };
  integrations: {
    pmsConnectionSecretVaultRef: string;
    companiesHouseApiKeyVaultRef: string;
    aiProviderChoice: 'azure_openai_uk' | 'anthropic' | 'disabled';
    pmsSync?: PmsIntegrationSyncConfig;
    email?: TenantEmailIntegrationConfig;
    teams?: TenantTeamsIntegrationConfig;
    intakeChecks?: TenantIntakeChecksIntegrationConfig;
  };
  customFields: CustomFieldConfigEntry[];
  enabledExtensions: string[];
  documentGeneration: DocumentGenerationConfig;
  rbac: RbacConfiguration;
  documentStores?: DocumentStoreConfig[];
  documentRouting?: DocumentRoutingRule[];
  documentAccess?: DocumentAccessConfig;
  matterFolderNameTemplate?: string;
  matterFolderTemplates?: MatterFolderTemplatesConfig;
  keyDates?: KeyDatesConfiguration;
  registers?: RegistersConfiguration;
  keyVault?: TenantKeyVaultConfig;
  database?: TenantDatabaseConfig;
  workTypes?: WorkTypesConfiguration;
  matterNumbering?: MatterNumberingConfig;
  notifications?: TenantNotificationsConfig;
  enquiries?: {
    readonly fallbackTeamId: string | null;
  };
  cdd?: CddConfiguration;
  correspondence?: {
    readonly maxAttachmentSizeBytes?: number;
  };
  chasing?: ChasingConfiguration;
  engagement?: EngagementConfiguration;
  moneyOnAccount?: MoneyOnAccountConfiguration;
}

// ------------------------------------------------------------------ Communication Chasing & Engagement Config (ADR 0042, S1-06)

export interface ChasingRuleConfig {
  readonly enabled: boolean;
  readonly sendEmails: boolean;
  readonly firstChaseDays: number;
  readonly secondChaseDays: number;
  readonly escalateTaskDays: number;
}

export interface ChasingConfiguration {
  readonly engagementLetter: ChasingRuleConfig;
  readonly quote: ChasingRuleConfig;
  readonly moneyOnAccount: ChasingRuleConfig;
}

export type ChasingRuleKey = keyof ChasingConfiguration;

export const NON_ENGAGEMENT_REASON_KEYS = Object.freeze([
  'conflict',
  'outside_expertise',
  'not_viable',
  'referred_out',
  'defaultFallback',
] as const);

export type NonEngagementReasonKey = (typeof NON_ENGAGEMENT_REASON_KEYS)[number];

export interface NonEngagementReasonWordingConfig {
  readonly subjectTemplate: string;
  readonly bodyParagraphs: readonly string[];
}

export interface NonEngagementWordingMap {
  readonly conflict: NonEngagementReasonWordingConfig;
  readonly outside_expertise: NonEngagementReasonWordingConfig;
  readonly not_viable: NonEngagementReasonWordingConfig;
  readonly referred_out: NonEngagementReasonWordingConfig;
  readonly defaultFallback: NonEngagementReasonWordingConfig;
}

export interface EngagementConfiguration {
  readonly clientCareIntroductoryParagraph: string;
  readonly clientCareTermsSummary: string;
  readonly clientCareSignatureInstruction: string;
  readonly nonEngagementWording: NonEngagementWordingMap;
}

// ------------------------------------------------------------------ Money on Account Configuration (ADR 0043, S1-08)

export interface BankAccountDetailsConfig {
  readonly accountName: string;
  readonly bankName: string;
  readonly sortCode: string;
  readonly accountNumber: string;
  readonly iban: string;
  readonly bic: string;
  readonly allowDemoPlaceholderDetails: boolean;
}

export interface MoneyOnAccountRequestWordingsConfig {
  readonly introductoryParagraph: string;
  readonly bankTransferInstruction: string;
  readonly clientMoneyComplianceNote: string;
}

export interface MoneyOnAccountConfiguration {
  readonly enabled: boolean;
  readonly clientAccount: BankAccountDetailsConfig;
  readonly requestEmailSubjectTemplate: string;
  readonly requestWordings: MoneyOnAccountRequestWordingsConfig;
  readonly paymentReferencePrefix: string;
}

// ------------------------------------------------------------------ Client Due Diligence Configuration (ADR 0039, S1-04)

export type CddClientCategoryKey =
  | 'individual'
  | 'company_or_llp'
  | 'trust_charity_or_partnership';

export type CddRiskTierKey = 'standard' | 'high';

export interface CddChecklistItemTemplate {
  readonly itemKey: string;
  readonly label: string;
  readonly description?: string;
  readonly required: boolean;
  readonly requiresEvidence: boolean;
  readonly linkedIntakeCheckKind?: 'identity_verification' | 'sanctions_pep';
}

export interface CddChecklistTemplateSet {
  readonly standard: readonly CddChecklistItemTemplate[];
  readonly highAdditional: readonly CddChecklistItemTemplate[];
}

export interface CddConfiguration {
  readonly enabled?: boolean;
  readonly clientTypeMapping?: Readonly<Record<string, CddClientCategoryKey>>;
  readonly riskTierMapping?: Readonly<Record<string, CddRiskTierKey>>;
  readonly checklists?: Readonly<Partial<Record<CddClientCategoryKey, CddChecklistTemplateSet>>>;
  readonly recheckIntervalsMonths?: {
    readonly standard: number;
    readonly high: number;
  };
  readonly reminderScheduleDaysBefore?: readonly number[];
  readonly maxEvidenceFileSizeBytes?: number;
}

// ------------------------------------------------------------------ Work Type & Departmental Behaviour Configuration (S0-22)

export type WorkTypeAutoTaskTrigger = 'matter_open';

export interface WorkTypeAutoTaskTemplateConfig {
  id: string;
  title: string;
  trigger: WorkTypeAutoTaskTrigger;
  dueWorkingDaysOffset: number;
  priorityId:
    | 'task_priority.low'
    | 'task_priority.normal'
    | 'task_priority.high'
    | 'task_priority.urgent';
  ownerRoleKey: HomeRoleKey;
}

export type WorkTypeRiskLevel = 'low' | 'medium' | 'high';

export type WorkTypeRiskSectionKey =
  | 'client'
  | 'matter'
  | 'jurisdiction'
  | 'delivery'
  | 'work_type';

export interface WorkTypeRiskQuestionOptionConfig {
  value: string;
  label: string;
  score: number;
  riskLevel: WorkTypeRiskLevel;
}

export interface WorkTypeRiskQuestionConfig {
  id: string;
  sectionKey: WorkTypeRiskSectionKey;
  sectionTitle?: string;
  prompt: string;
  weight: number;
  required?: boolean;
  options: WorkTypeRiskQuestionOptionConfig[];
}

export interface WorkTypeRetentionConfig {
  retentionYears: number;
  baseline: 'closed_on';
  allowMatterOverride?: boolean;
  statutoryNote?: string;
}

export type WorkTypeFeeCapOverrideConfig = FeeArrangementCapEntry;

/** @deprecated Use `WorkTypeFeeCapOverrideConfig` (activated in S0-28b). */
export type WorkTypeFeeCapOverrideReservedConfig = WorkTypeFeeCapOverrideConfig;

export type WorkTypeFeeArrangementCapCategoriesConfig =
  WorkTypeFeeArrangementCapCategories;

export type MatterNumberingSequenceScope =
  | 'client_ref_prefix'
  | 'firm'
  | 'year'
  | 'department';

export interface MatterNumberingConfig {
  readonly pattern: string;
  readonly sequenceScope: MatterNumberingSequenceScope;
  readonly emptyTokenFallback: string;
}

export interface WorkTypeOpeningGateConfig {
  readonly allowConflictOverride?: boolean;
  readonly requireCddComplete?: boolean;
  readonly allowCddOverride?: boolean;
  readonly requireEngagementSigned?: boolean;
  readonly requireFundsOnAccount?: boolean;
}

export interface WorkTypePriceTransparencyConfig {
  readonly enabled?: boolean;
  readonly headlineSummary?: string;
  readonly serviceDescription?: string;
  readonly keyStages?: string;
  readonly typicalTimescales?: string;
  readonly disbursementsGuidance?: string;
  readonly exclusionsAndVatNote?: string;
}

export interface WorkTypeDefaultsConfig {
  autoTaskTemplates: WorkTypeAutoTaskTemplateConfig[];
  riskQuestions: WorkTypeRiskQuestionConfig[];
  retention: WorkTypeRetentionConfig;
  openingGate?: WorkTypeOpeningGateConfig;
  priceTransparency?: WorkTypePriceTransparencyConfig;
}

export interface WorkTypeConfigItem {
  workTypeId: string;
  practiceAreaId?: string;
  active?: boolean;
  autoTaskTemplates?: WorkTypeAutoTaskTemplateConfig[];
  riskQuestions?: WorkTypeRiskQuestionConfig[];
  retention?: WorkTypeRetentionConfig;
  openingGate?: WorkTypeOpeningGateConfig;
  priceTransparency?: WorkTypePriceTransparencyConfig;
  feeArrangementCapCategories?: WorkTypeFeeArrangementCapCategoriesConfig;
  workTypeCapOverrides?: WorkTypeFeeCapOverrideConfig[];
}

export interface WorkTypesConfiguration {
  defaults: WorkTypeDefaultsConfig;
  items: WorkTypeConfigItem[];
}

// ------------------------------------------------------------------ External Document Store Integration Contracts (ADR-0017 .. ADR-0021)

export type DocumentStoreProviderType =
  | 'sharepoint'
  | 'azure_blob'
  | 'imanage'
  | 'netdocuments';

export type DocumentAccessLevel =
  | 'none'
  | 'read'
  | 'contribute'
  | 'edit'
  | 'manage';

export type DocumentConflictBehavior = 'fail' | 'rename' | 'replace';

export type DocumentStoreErrorCode =
  | 'not_found'
  | 'access_denied'
  | 'conflict'
  | 'throttled'
  | 'unavailable'
  | 'misconfigured'
  | 'invalid_path'
  | 'reauthentication_required';

export type DocumentStoreErrorReason =
  | 'site_access_not_granted'
  | 'site_grant_role_insufficient'
  | 'excess_permissions_consented'
  | 'site_or_drive_mismatch';

export type SharePointRoleVerificationStatus =
  | 'verified'
  | 'not_verified'
  | 'insufficient';

export interface DocumentStoreCapabilities {
  readonly versions: boolean;
  readonly checkInOut: boolean;
  readonly uniqueFolderPermissions: boolean;
  readonly metadataColumns: boolean;
  readonly retentionLabels: boolean;
  readonly changeTracking: boolean;
  readonly resumableLargeUpload: boolean;
  readonly deepLinkCoAuthoring: boolean;
  readonly maxPathLengthChars: number;
  readonly maxSegmentLengthChars: number;
}

export interface UserAccessContext {
  readonly kind: 'user';
  readonly tenantContext: TenantContext;
  readonly actorUserId?: string;
  readonly entraObjectId: string;
  readonly userUpn?: string;
  /**
   * Incoming verified user OIDC/OAuth token assertion used strictly for server-side
   * On-Behalf-Of (OBO) exchange. Never logged, persisted to DB, or returned to client.
   */
  readonly userAssertionToken?: string;
}

export interface ProvisioningAccessContext {
  readonly kind: 'provisioning';
  readonly tenantContext: TenantContext;
  readonly triggeredByUserId?: string | null;
  readonly triggerEvent: string;
  readonly jobId?: string;
}

export type DocumentAccessContext =
  | UserAccessContext
  | ProvisioningAccessContext;

export type DocumentStoreAccessContext = DocumentAccessContext;

export interface DocumentStoreContainerRef {
  readonly storeId: string;
  readonly libraryId?: string;
  readonly siteId: string;
  readonly driveId: string;
  readonly folderItemId?: string;
  readonly relativePath?: string;
}

export interface DocumentStoreItemRef {
  readonly storeId: string;
  readonly libraryId?: string;
  readonly siteId: string;
  readonly driveId: string;
  readonly itemId: string;
}

export interface DocumentStoreItem {
  readonly itemId: string;
  readonly storeId: string;
  readonly siteId: string;
  readonly driveId: string;
  readonly parentItemId: string | null;
  readonly itemType: 'file' | 'folder';
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
  readonly webUrl: string;
  readonly eTag?: string;
  readonly versionLabel?: string;
  readonly createdAt: string;
  readonly createdByDisplayName?: string;
  readonly lastModifiedAt: string;
  readonly lastModifiedByDisplayName?: string;
  readonly childCount?: number;
  readonly hasUniquePermissions?: boolean;
  /** Phase 2 hook: SharePoint/DMS metadata columns */
  readonly customMetadata?: Record<string, unknown>;
  /** Phase 2 hook: SharePoint/DMS content type identifier */
  readonly contentTypeId?: string;
  /** Phase 2 hook: Applied retention label */
  readonly retentionLabel?: string | null;
}

export interface DocumentStorePagingOptions {
  readonly pageSize?: number;
  readonly cursor?: string | null;
}

export interface DocumentStoreListPage {
  readonly items: DocumentStoreItem[];
  readonly nextCursor: string | null;
  readonly totalCount?: number;
}

export type DocumentStoreListResult = DocumentStoreListPage;

export interface DocumentEffectiveAccess {
  readonly level: DocumentAccessLevel;
  readonly canRead: boolean;
  readonly canDownload: boolean;
  readonly canUpload: boolean;
  readonly canCreateFolder: boolean;
  readonly canRename: boolean;
  readonly canMove: boolean;
  readonly canDelete: boolean;
  readonly canManagePermissions: boolean;
}

export interface DocumentUploadOptions {
  readonly conflictBehavior?: DocumentConflictBehavior;
  readonly mimeType?: string;
  readonly contentType?: string;
  readonly ifMatchETag?: string;
  readonly chunkSizeBytes?: number;
  readonly onProgress?: (uploadedBytes: number, totalBytes: number) => void;
  /** Phase 2 hook: Optional metadata columns to set on upload */
  readonly customMetadata?: Record<string, unknown>;
}

export interface DocumentStoreConnectionTestResult {
  readonly ok: boolean;
  readonly providerType: DocumentStoreProviderType;
  readonly storeId: string;
  readonly checkedAt: string;
  readonly latencyMs: number;
  readonly simulated?: boolean;
  readonly errorCode?: DocumentStoreErrorCode;
  readonly errorReason?: string;
  readonly errorReasonCode?: DocumentStoreErrorReason;
  readonly roleVerificationStatus?: SharePointRoleVerificationStatus;
  readonly warnings?: readonly string[];
  readonly checks: {
    readonly credentialsValid: boolean;
    readonly targetSiteReachable: boolean;
    readonly librariesFound: boolean;
    readonly permissionManagementSupported: boolean;
  };
}

export interface DocumentLocationResolutionInput {
  readonly storeId?: string;
  readonly libraryId?: string;
  readonly rawUrlOrPath: string;
}

export type ResolveDocumentLocationInput = DocumentLocationResolutionInput;

export interface DocumentLocationResolutionResult {
  readonly resolved: boolean;
  readonly libraryId?: string;
  readonly siteId?: string;
  readonly driveId?: string;
  readonly libraryName?: string;
  readonly folderItemId?: string;
  readonly relativePath?: string;
  readonly webUrl?: string;
  readonly errorCode?: DocumentStoreErrorCode;
  readonly errorMessage?: string;
}

export type ResolvedDocumentStoreLocation = DocumentLocationResolutionResult;

export interface DocumentStoreFolderTreeNode {
  readonly name: string;
  readonly relativePath: string;
  readonly description?: string;
  readonly children?: DocumentStoreFolderTreeNode[];
}

export type DocumentFolderTreeNodeInput = DocumentStoreFolderTreeNode;

export interface DocumentFolderEnsureResult {
  readonly rootFolderItemId: string;
  readonly rootWebUrl: string;
  /** Map of relative path (e.g. "01 Correspondence" or "02 Documents/Drafts") to provider itemId */
  readonly folderItemMap: Record<string, string>;
}

export type EnsuredFolderTreeResult = DocumentFolderEnsureResult;

export type DocumentPrincipalType = 'group' | 'user';

export interface DocumentPrincipalRef {
  readonly principalType: DocumentPrincipalType;
  /** Entra Object GUID (`oid` or Group Object ID) */
  readonly entraObjectId: string;
  /** 1Squared Person ID, Department ID, Team ID, or named group key */
  readonly internalId?: string;
  /** User Principal Name / work email for resolving users who have not yet signed in */
  readonly upn?: string;
  readonly displayName?: string;
}

export interface DocumentPrincipalLookupInput {
  readonly principalType: DocumentPrincipalType;
  readonly entraObjectId?: string;
  readonly upn?: string;
  readonly internalId?: string;
  readonly displayName?: string;
}

export type ResolvedDocumentPrincipal = DocumentPrincipalRef;

export interface DocumentPermissionGrant {
  readonly principal: DocumentPrincipalRef;
  readonly level: DocumentAccessLevel;
}

export interface DocumentPermissionSharingLink {
  readonly linkId: string;
  readonly scope: 'anonymous' | 'organization' | 'users';
  readonly type: 'view' | 'edit' | 'embed' | string;
  readonly webUrl?: string;
}

export type DetectedSharingLink = DocumentPermissionSharingLink;

export interface DocumentPermissionSnapshot {
  readonly itemId: string;
  readonly inheritsFromParent: boolean;
  readonly grants: DocumentPermissionGrant[];
  readonly sharingLinks: DocumentPermissionSharingLink[];
}

export type DocumentItemPermissionsState = DocumentPermissionSnapshot;

export interface DocumentStoreProvider {
  readonly providerType: DocumentStoreProviderType;
  readonly storeId: string;
  readonly capabilities: DocumentStoreCapabilities;

  // ---------------- User-context operations (always acting as the signed-in user via OBO) ----------------
  listItems(
    ctx: DocumentAccessContext,
    containerRef: DocumentStoreContainerRef,
    paging?: DocumentStorePagingOptions,
  ): Promise<DocumentStoreListPage>;

  getItem(
    ctx: DocumentAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<DocumentStoreItem>;

  downloadContent(
    ctx: UserAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<{
    stream: ReadableStream<Uint8Array>;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    eTag?: string;
  }>;

  uploadContent(
    ctx: DocumentAccessContext,
    containerRef: DocumentStoreContainerRef,
    name: string,
    stream: ReadableStream<Uint8Array> | Uint8Array,
    sizeBytes: number,
    options?: DocumentUploadOptions,
  ): Promise<DocumentStoreItem>;

  createFolder(
    ctx: UserAccessContext,
    containerRef: DocumentStoreContainerRef,
    name: string,
    conflictBehavior?: DocumentConflictBehavior,
  ): Promise<DocumentStoreItem>;

  renameItem(
    ctx: UserAccessContext,
    itemRef: DocumentStoreItemRef,
    newName: string,
  ): Promise<DocumentStoreItem>;

  moveItem(
    ctx: DocumentAccessContext,
    itemRef: DocumentStoreItemRef,
    targetContainerRef: DocumentStoreContainerRef,
    newName?: string,
  ): Promise<DocumentStoreItem>;

  deleteItem(
    ctx: UserAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<void>;

  getWebUrl(
    ctx: UserAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<{ webUrl: string; openInAppUrl?: string }>;

  getEffectiveAccess(
    ctx: UserAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<DocumentEffectiveAccess>;

  // ---------------- Provisioning-context operations (always acting as application identity) ----------------
  testConnection(
    ctx: ProvisioningAccessContext,
  ): Promise<DocumentStoreConnectionTestResult>;

  resolveLocation(
    ctx: ProvisioningAccessContext,
    input: DocumentLocationResolutionInput,
  ): Promise<DocumentLocationResolutionResult>;

  ensureFolderTree(
    ctx: ProvisioningAccessContext,
    rootRef: DocumentStoreContainerRef,
    tree: readonly DocumentStoreFolderTreeNode[],
  ): Promise<DocumentFolderEnsureResult>;

  getPermissions(
    ctx: ProvisioningAccessContext,
    itemRef: DocumentStoreItemRef,
  ): Promise<DocumentPermissionSnapshot>;

  setPermissions(
    ctx: ProvisioningAccessContext,
    itemRef: DocumentStoreItemRef,
    intendedGrants: readonly DocumentPermissionGrant[],
    options: { inherit: boolean },
  ): Promise<DocumentPermissionSnapshot>;

  resolvePrincipal(
    ctx: ProvisioningAccessContext,
    lookup: DocumentPrincipalLookupInput,
  ): Promise<DocumentPrincipalRef | null>;

  // ---------------- Phase 2 Optional Extension Capabilities (non-breaking) ----------------
  searchItems?(
    ctx: UserAccessContext,
    scopeRef: DocumentStoreContainerRef,
    query: string,
    paging?: DocumentStorePagingOptions,
  ): Promise<DocumentStoreListPage>;

  getChanges?(
    ctx: ProvisioningAccessContext,
    containerRef: DocumentStoreContainerRef,
    deltaToken?: string | null,
  ): Promise<{
    items: DocumentStoreItem[];
    deletedItemIds: string[];
    nextDeltaToken: string;
  }>;

  applyRetentionLabel?(
    ctx: ProvisioningAccessContext,
    itemRef: DocumentStoreItemRef,
    retentionLabelName: string | null,
  ): Promise<void>;
}

/**
 * Phase 2 design interface (`ADR-0019`): Synchronises 1Squared department and team memberships
 * to Microsoft Entra ID Security Groups. Exported in Phase 1 so Phase 2 requires no breaking changes.
 */
export interface GroupMembershipSync {
  previewGroupSync(
    ctx: ProvisioningAccessContext,
    input: {
      groupObjectId: string;
      expectedMemberEntraObjectIds: readonly string[];
    },
  ): Promise<{
    toAddEntraObjectIds: string[];
    toRemoveEntraObjectIds: string[];
  }>;

  reconcileGroupMembership(
    ctx: ProvisioningAccessContext,
    input: {
      groupObjectId: string;
      expectedMemberEntraObjectIds: readonly string[];
      dryRun?: boolean;
    },
  ): Promise<{
    addedCount: number;
    removedCount: number;
  }>;
}

// ---------------- Tenant Configuration Types for Document Stores, Routing, Access & Templates ----------------

export interface SharePointLibraryConfig {
  libraryId: string;
  displayName: string;
  libraryUrlSegment: string;
  driveId?: string;
}

export interface SharePointStoreConfig {
  hostname: string;
  siteRelativePath: string;
  siteId?: string;
  libraries: SharePointLibraryConfig[];
}

export interface DocumentStoreAuthConfig {
  entraTenantId: string;
  credentialMode: 'client_certificate' | 'managed_identity';
  clientId?: string;
  certificateKeyVaultSecretRef?: string;
  managedIdentityClientId?: string;
  delegatedPermissionScope: 'Files.ReadWrite.All' | 'Sites.Selected';
}

export interface DocumentStoreConfig {
  storeId: string;
  displayName: string;
  providerType: DocumentStoreProviderType;
  isDefault: boolean;
  enabled: boolean;
  auth: DocumentStoreAuthConfig;
  sharepoint?: SharePointStoreConfig;
}

export interface DocumentRoutingMatchCriteria {
  departmentId?: string;
  teamId?: string;
  workTypeId?: string;
}

export interface DocumentRoutingRule {
  ruleId?: string;
  match: 'default' | DocumentRoutingMatchCriteria;
  storeId: string;
  libraryId: string;
  basePath: string;
}

export interface DocumentAccessGroupGrantRule {
  groupId: string;
  level: DocumentAccessLevel;
  description?: string;
}

export interface DocumentAccessPolicyConfig {
  libraryRoot: DocumentAccessGroupGrantRule[];
  owningDepartment: DocumentAccessLevel;
  owningTeam: DocumentAccessLevel;
  otherDepartments: DocumentAccessLevel;
  matterTeamOutsider: DocumentAccessLevel;
  restrictedMatter: {
    allowedUserLevel: DocumentAccessLevel;
    groups: DocumentAccessGroupGrantRule[];
  };
  closedMatter: DocumentAccessLevel;
}

export interface DocumentAccessConfig {
  departmentEntraGroups: Record<string, string>;
  teamEntraGroups: Record<string, string>;
  uniqueScopeWarningThreshold?: number;
  autoRemediateDrift?: boolean;
  defaultPolicy?: DocumentAccessPolicyConfig;
  policiesByStore?: Record<string, DocumentAccessPolicyConfig>;
}

export interface MatterFolderNodeAccessOverride {
  inherit: boolean;
  grants?: Array<{
    principalType: DocumentPrincipalType;
    principalId: string;
    level: DocumentAccessLevel;
  }>;
}

export interface MatterFolderTemplateNode {
  name: string;
  description?: string;
  orderPrefix?: 'none' | 'two_digit';
  access?: MatterFolderNodeAccessOverride | null;
  filingAliases?: string[];
  children?: MatterFolderTemplateNode[];
}

export interface MatterFolderTemplateOperation {
  op: 'add' | 'remove' | 'rename' | 'move' | 'setAccess';
  parentPath?: string;
  path?: string;
  newName?: string;
  newParentPath?: string;
  node?: MatterFolderTemplateNode;
  access?: MatterFolderNodeAccessOverride | null;
}

export interface MatterFolderTemplateDefinition {
  templateId: string;
  version: number;
  mode: 'replaces' | 'extends';
  description?: string;
  nodes?: MatterFolderTemplateNode[];
  operations?: MatterFolderTemplateOperation[];
}

export type MatterFolderTemplateOverlay = MatterFolderTemplateDefinition;

export interface MatterFolderTemplatesConfig {
  default: MatterFolderTemplateDefinition;
  byDepartment?: Record<string, MatterFolderTemplateDefinition>;
  byWorkType?: Record<string, MatterFolderTemplateDefinition>;
}

export interface MatterDocumentsLifecycleHookInput {
  matterId: string;
  storeId: string;
  libraryId: string;
  rootFolderItemId: string;
  templateId?: string;
  templateVersion?: number;
  closedAt?: string;
  retentionPeriod?: string;
}

export type MatterDocumentsProvisionedHookInput =
  MatterDocumentsLifecycleHookInput;
export type MatterDocumentsCloseHookInput = MatterDocumentsLifecycleHookInput;

export interface MatterDocumentsCloseHookResult {
  /** Phase 2 hook: Optional retention label to apply on matter closure */
  retentionLabelToApply?: string | null;
}

export interface MatterCostsHookInput {
  matterId: string;
  workBasis:
    | 'hourly_rates'
    | 'fixed_fee'
    | 'capped'
    | 'conditional_fee_agreement'
    | 'damages_based_agreement';
  estimatedFeeGbp: number;
  disbursementsTotalGbp: number;
  partnerSignOffCompleted: boolean;
}

export interface MatterCostsHookResult {
  requiresPartnerSignOff: boolean;
  governanceWarnings: string[];
  allowProceed: boolean;
}

export interface ExtensionExecutionContext {
  readonly tenant: Pick<
    TenantContext,
    'tenantId' | 'hostingMode' | 'environment' | 'correlationId' | 'actorRoles'
  >;
  readonly config?: Readonly<TenantConfiguration>;
}

export interface PlatformExtension {
  readonly manifest: ExtensionManifest;
  readonly hooks: {
    beforeMatterCostsCalculate?: (
      ctx: ExtensionExecutionContext,
      input: MatterCostsHookInput,
    ) => Promise<MatterCostsHookResult> | MatterCostsHookResult;
    beforeMatterOpen?: (
      ctx: ExtensionExecutionContext,
      input: MatterCostsHookInput,
    ) => Promise<MatterCostsHookResult> | MatterCostsHookResult;
    onPmsOutboundCommand?: (
      ctx: ExtensionExecutionContext,
      command: PmsOutboundCommand,
    ) => Promise<PmsOutboundSyncResult> | PmsOutboundSyncResult;
    provideDocumentFields?: (
      ctx: ExtensionExecutionContext,
      input: FieldProviderHookInput,
    ) => Promise<FieldProviderHookResult> | FieldProviderHookResult;
    afterMatterDocumentsProvisioned?: (
      ctx: ExtensionExecutionContext,
      input: MatterDocumentsLifecycleHookInput,
    ) => Promise<void> | void;
    beforeMatterDocumentsClose?: (
      ctx: ExtensionExecutionContext,
      input: MatterDocumentsLifecycleHookInput,
    ) =>
      | Promise<MatterDocumentsCloseHookResult | void>
      | MatterDocumentsCloseHookResult
      | void;
    'keyDate.beforeCreate'?: (
      ctx: ExtensionExecutionContext,
      input: KeyDateBeforeCreateHookInput,
    ) => Promise<KeyDateBeforeCreateHookResult> | KeyDateBeforeCreateHookResult;
    'keyDate.afterStatusChange'?: (
      ctx: ExtensionExecutionContext,
      input: KeyDateAfterStatusChangeHookInput,
    ) => Promise<void> | void;
    'keyDate.calculateCustomRule'?: (
      ctx: ExtensionExecutionContext,
      input: KeyDateCalculateCustomRuleHookInput,
    ) =>
      | Promise<KeyDateCalculateCustomRuleHookResult>
      | KeyDateCalculateCustomRuleHookResult;
    'register.beforeCreate'?: (
      ctx: ExtensionExecutionContext,
      input: RegisterBeforeCreateHookInput,
    ) => Promise<RegisterBeforeCreateHookResult | void> | RegisterBeforeCreateHookResult | void;
    'register.beforeTransition'?: (
      ctx: ExtensionExecutionContext,
      input: RegisterBeforeTransitionHookInput,
    ) =>
      | Promise<RegisterBeforeTransitionHookResult | void>
      | RegisterBeforeTransitionHookResult
      | void;
    'register.afterTransition'?: (
      ctx: ExtensionExecutionContext,
      input: RegisterAfterTransitionHookInput,
    ) => Promise<void> | void;
  };
}

// ---------------- Key Dates & Limitation Configuration and Extension Hook Contracts ----------------

export interface KeyDateBeforeCreateHookInput {
  matterId?: string;
  enquiryId?: string;
  keyDateTypeId: string;
  category: string;
  title: string;
  dueDate: string;
  dueTime?: string;
  isCritical: boolean;
  teamId: string;
  responsiblePersonIds: string[];
  notes?: string;
}

export interface KeyDateBeforeCreateHookResult {
  allowProceed: boolean;
  rejectionReason?: string;
  enrichedFields?: Partial<
    Pick<
      KeyDateBeforeCreateHookInput,
      'title' | 'dueDate' | 'dueTime' | 'isCritical' | 'notes'
    >
  >;
}

export interface KeyDateAfterStatusChangeHookInput {
  keyDateId: string;
  matterId?: string;
  enquiryId?: string;
  keyDateTypeId: string;
  previousStatus?: string;
  newStatus: string;
  dueDate: string;
  changedById: string;
  changedAt: string;
}

export interface KeyDateCalculateCustomRuleHookInput {
  ruleSetId: string;
  ruleId: string;
  triggers: Record<string, unknown>;
}

export interface KeyDateCalculateCustomRuleHookResult {
  date: string;
  explanation: string[];
  warnings?: string[];
}

export interface KeyDatesConfiguration {
  enabled: boolean;
  defaults?: {
    verification?: {
      required: boolean;
      appliesTo?: 'all' | 'critical_only' | 'limitation_only';
    };
    calendarSync?: {
      enabled: boolean;
    };
    reminderScheduleId?: string;
    teamAssignment?: 'matter_owning_team';
  };
  keyDateTypes?: Array<{
    id: string;
    label: string;
    category:
      | 'limitation'
      | 'court_deadline'
      | 'contractual'
      | 'undertaking'
      | 'compliance'
      | 'internal_milestone';
    defaultCritical?: boolean;
    reminderScheduleId?: string;
    allowManualEntry?: boolean;
    allowCalculation?: boolean;
    active?: boolean;
  }>;
  matterTypes?: Array<{
    matterTypeId: string;
    requiredKeyDateTypeIds?: string[];
    allowNotApplicable?: boolean;
    blockClosureWithOpenDates?: boolean;
    defaultRuleSetIds?: string[];
    verification?: {
      required: boolean;
      appliesTo?: 'all' | 'critical_only' | 'limitation_only';
    };
    calendarSync?: {
      enabled: boolean;
    };
  }>;
  reminderSchedules?: Array<{
    id: string;
    label: string;
    stages: Array<{
      daysBefore: number;
      priority?: 'normal' | 'high' | 'urgent';
    }>;
    escalation?: {
      afterUnacknowledgedDays?: number;
      levels?: string[];
    };
  }>;
  limitationRuleSets?: Array<{
    id: string;
    version: number;
    label: string;
    jurisdiction: 'england_and_wales' | 'scotland' | 'northern_ireland' | 'other';
    reviewStatus: 'unreviewed' | 'reviewed';
    reviewedBy?: string;
    reviewedOn?: string;
    rules: Array<{
      id: string;
      label: string;
      claimType?: string;
      guidanceNote?: string;
      trigger:
        | { kind: 'single'; field: string }
        | { kind: 'later_of'; fields: string[] };
      period: {
        years?: number;
        months?: number;
        days?: number;
      };
      countMethod?: 'calendar' | 'business_days' | 'clear_days';
      calendarId?: string;
      nonWorkingDayAdjustment?: 'none' | 'next_working_day' | 'previous_working_day';
      minorityAdjustment?: {
        enabled?: boolean;
        ageOfMajority?: number;
      };
      applyStandstillPeriods?: boolean;
      longstop?: {
        field: string;
        period: {
          years?: number;
          months?: number;
          days?: number;
        };
      };
    }>;
  }>;
  businessCalendars?: Array<{
    id: string;
    label: string;
    weekendDays?: number[];
    nonWorkingDates?: string[];
    source?: 'manual' | 'imported';
  }>;
  calendarSync?: {
    provider?: 'microsoft_graph';
    targets?: Array<'responsible_persons' | 'team_calendar'>;
    eventTitleTemplate?: string;
    includeMatterDescription?: boolean;
    statusesToSync?: Array<'provisional' | 'awaiting_verification' | 'confirmed'>;
    teamCalendarMappings?: Array<{
      teamId: string;
      groupId: string;
    }>;
  };
  exceptions?: {
    verificationOverdueDays?: number;
    criticalNoActivityDays?: number;
    criticalNoActivityWindowDays?: number;
  };
  permissions?: {
    roleGrants?: Record<string, KeyDatePermission[]>;
  };
}

// ------------------------------------------------------------------ Firm-Wide Append-Only Audit Log Contracts (ADR-0028, S0-15)

export type FirmAuditRecordType =
  | 'person'
  | 'organisation'
  | 'matter'
  | 'enquiry'
  | 'quote'
  | 'task'
  | 'team'
  | 'list'
  | 'customField'
  | 'system'
  | 'employee_payroll'
  | 'employee_sensitive'
  | 'key_date'
  | 'register_record'
  | 'registers_config'
  | 'email_outbox'
  | 'email_outbox_attachment'
  | 'teams_activity_outbox'
  | 'intake_check'
  | 'evidence_artifact'
  | 'engagement_dispatch'
  | 'communication_chase'
  | 'engagement_config'
  | 'chasing_config'
  | 'money_on_account_request'
  | 'money_on_account_receipt'
  | 'money_on_account_config'
  | 'notification_digest'
  | 'notification_preferences'
  | 'information_barrier';

export interface FirmAuditEntryRecord {
  id: string;
  seq?: number;
  recordType: FirmAuditRecordType | string;
  recordId: string;
  action: string;
  field: string | null;
  oldValue: string | null;
  newValue: string | null;
  byId: string;
  at: string;
  reason?: string | null;
  snapshot?: unknown;
}

export interface FirmAuditEntryInput {
  id?: string;
  recordType: FirmAuditRecordType | string;
  recordId: string;
  action: string;
  field: string | null;
  oldValue: string | null;
  newValue: string | null;
  byId: string;
  at?: string;
  reason?: string | null;
  snapshot?: unknown;
}

export interface FirmAuditPageResult {
  entries: FirmAuditEntryRecord[];
  nextBeforeSeq: number | null;
}

export * from '../domain/money/index';
export * from '../domain/costs/index';

// ------------------------------------------------------------------ Transactional Email & Notification Preferences (ADR 0027, ADR 0035, S0-26)

export type EmailProviderId = 'disabled' | 'dev_catcher' | 'graph' | 'acs';

export interface TenantEmailGraphConfig {
  tenantId: string;
  clientId: string;
  certificateVaultRef: string;
  certificateThumbprint: string;
}

export interface TenantEmailAcsConfig {
  connectionVaultRef: string;
}

export interface TenantEmailDevCatcherConfig {
  host: string;
  port: number;
  secure?: boolean;
}

export interface TenantEmailIntegrationConfig {
  provider: EmailProviderId;
  senderAddress?: string;
  replyTo?: string;
  outboxContentRetentionDays?: number;
  recipientAllowList?: string[];
  recipientAllowListVaultRef?: string;
  graph?: TenantEmailGraphConfig;
  acs?: TenantEmailAcsConfig;
  devCatcher?: TenantEmailDevCatcherConfig;
}

export const MAX_EMAIL_TOTAL_ATTACHMENT_BYTES = 3_000_000;

export interface EmailAttachmentRef {
  readonly kind?: 'blob';
  readonly blobKey: string;
  readonly externalId?: string;
  readonly fileName: string;
  readonly contentType: string;
}

export interface EmailInlineAttachment {
  readonly kind: 'inline';
  readonly fileName: string;
  readonly contentType: string;
  readonly contentBytes: Uint8Array;
  readonly sha256?: string;
  readonly byteSize?: number;
}

export interface EmailOutboxAttachmentMetadata {
  readonly source: 'outbox';
  readonly ordinal: number;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export type OutgoingEmailAttachment = EmailAttachmentRef | EmailInlineAttachment;

export type EmailOutboxStoredAttachment =
  | EmailAttachmentRef
  | EmailOutboxAttachmentMetadata;

export interface EmailRecipientList {
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
}

export interface OutgoingEmail {
  readonly idempotencyKey?: string;
  readonly templateKey: string;
  readonly recipients: EmailRecipientList;
  readonly from?: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly htmlBody: string;
  readonly textBody: string;
  readonly attachments?: readonly OutgoingEmailAttachment[];
  readonly createdByPersonId?: string | null;
}

export type EmailSendStatus = 'sent' | 'dropped_allowlist' | 'disabled';

export interface EmailSendResult {
  readonly status: EmailSendStatus;
  readonly provider: EmailProviderId;
  readonly providerMessageId?: string | null;
  readonly blockedRecipients?: readonly string[];
  readonly errorCode?: string | null;
}

export interface EmailAllowListEvaluation {
  readonly enforced: boolean;
  readonly allowed: boolean;
  readonly allowedRecipients: readonly string[];
  readonly blockedRecipients: readonly string[];
  readonly reason?: string;
}

export interface EmailSender {
  readonly provider: EmailProviderId;
  send(ctx: TenantContext, message: OutgoingEmail): Promise<EmailSendResult>;
}

export type EmailOutboxStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'dropped_allowlist'
  | 'dropped_barrier'
  | 'dropped_chase_stopped'
  | 'cancelled_handover'
  | 'failed_permanent';

export type CorrespondenceEntrySource = 'auto_outbox' | 'manual';

export type CorrespondenceChannel =
  | 'email'
  | 'letter'
  | 'phone'
  | 'meeting'
  | 'portal'
  | 'other';

export type CorrespondenceDirection =
  | 'outbound'
  | 'inbound'
  | 'internal_note';

export type CorrespondenceCategory =
  | 'general'
  | 'enquiry'
  | 'quote'
  | 'quote_chase'
  | 'client_care'
  | 'non_engagement'
  | 'money_on_account'
  | 'money_on_account_chase'
  | 'chase'
  | 'costs_update'
  | 'third_party';

export type CorrespondenceDeliveryStatus =
  | 'logged'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'dropped_allowlist'
  | 'dropped_barrier'
  | 'dropped_chase_stopped'
  | 'failed_permanent';

export type CorrespondenceAttachmentStorageMode =
  | 'document_ref'
  | 'correspondence_blob';

export type CorrespondenceBlobDeletionReason = 'enquiry_anonymisation';

export type CorrespondenceBlobDeletionStatus =
  | 'pending'
  | 'deleted'
  | 'unavailable_local_fs';

export interface CorrespondenceAttachmentRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly entryId: string;
  readonly storageMode: CorrespondenceAttachmentStorageMode;
  readonly documentId: string | null;
  readonly storageProvider: StorageProviderId | null;
  readonly storageKey: string | null;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly scanStatus: 'clean';
  readonly createdAt: string;
  readonly anonymisedAt: string | null;
}

export interface CorrespondenceEntryRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly entrySource: CorrespondenceEntrySource;
  readonly channel: CorrespondenceChannel;
  readonly direction: CorrespondenceDirection;
  readonly category: CorrespondenceCategory;
  readonly matterId: string | null;
  readonly enquiryId: string | null;
  readonly quoteId: string | null;
  readonly subject: string;
  readonly summary: string;
  readonly bodyText: string;
  readonly senderDisplay: string;
  readonly recipients: readonly string[];
  readonly linkedPersonIds: readonly string[];
  readonly linkedOrganisationIds: readonly string[];
  readonly occurredAt: string;
  readonly loggedById: string;
  readonly loggedAt: string;
  readonly outboxId: string | null;
  readonly outboxTemplateKey: string | null;
  readonly deliveryStatus: CorrespondenceDeliveryStatus;
  readonly deliveryUpdatedAt: string | null;
  readonly deliveryFailureCode: string | null;
  readonly isMisfiled: boolean;
  readonly misfiledReason: string | null;
  readonly misfiledById: string | null;
  readonly misfiledAt: string | null;
  readonly refiledToEntryId: string | null;
  readonly anonymisedAt: string | null;
  readonly attachments: readonly CorrespondenceAttachmentRecord[];
}

export interface CorrespondencePendingBlobDeletionRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly entryId: string;
  readonly attachmentId: string;
  readonly storageProvider: StorageProviderId;
  readonly storageKey: string;
  readonly reason: CorrespondenceBlobDeletionReason;
  readonly status: CorrespondenceBlobDeletionStatus;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly deletedAt: string | null;
}

export interface EmailOutboxRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly templateKey: string;
  readonly correlationId: string;
  readonly recipients: EmailRecipientList;
  readonly subject: string | null;
  readonly htmlBody: string | null;
  readonly textBody: string | null;
  readonly attachments: readonly EmailOutboxStoredAttachment[];
  readonly status: EmailOutboxStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly claimedAt: string | null;
  readonly claimToken: string | null;
  readonly sentAt: string | null;
  readonly providerMessageId: string | null;
  readonly lastErrorCode: string | null;
  readonly contentScrubbedAt: string | null;
  readonly createdByPersonId: string | null;
  readonly matterId?: string | null;
  readonly quoteId?: string | null;
  readonly enquiryId?: string | null;
  readonly recipientPersonId?: string | null;
  readonly targetPersonId?: string | null;
  readonly targetOrganisationId?: string | null;
  readonly relatedMatterIds?: readonly string[] | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EmailOutboxAdminListItem {
  readonly tenantId: string;
  readonly id: string;
  readonly templateKey: string;
  readonly recipients: EmailRecipientList;
  readonly subject: string | null;
  readonly attachments: readonly EmailOutboxStoredAttachment[];
  readonly status: EmailOutboxStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly sentAt: string | null;
  readonly lastErrorCode: string | null;
  readonly contentScrubbedAt: string | null;
  readonly matterId: string | null;
  readonly quoteId: string | null;
  readonly enquiryId: string | null;
  readonly createdByPersonId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EmailOutboxAdminDetail extends EmailOutboxAdminListItem {
  readonly textBody: string | null;
  readonly providerMessageId: string | null;
}

export interface EmailOutboxAdminAttachmentResult {
  readonly outboxId: string;
  readonly ordinal: number;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly contentBytes: Uint8Array;
}

export type NotificationKind =
  | 'task_assigned'
  | 'team_task_arrived'
  | 'task_comment'
  | 'enquiry_assigned'
  | 'task_due_soon'
  | 'task_overdue'
  | 'approval_requested'
  | 'approval_decided'
  | 'key_date_approaching'
  | 'key_date_escalation'
  | 'credit_control_escalation'
  | 'register_review_assigned'
  | 'register_reminder'
  | 'general';

export type NotificationChannelFrequency =
  | 'immediate'
  | 'daily_digest'
  | 'weekly_digest'
  | 'none';

export interface NotificationPreferenceLock {
  readonly inAppEnabled?: true;
  readonly emailFrequency?: 'immediate';
}

/**
 * Mandatory server-enforced notification channels (ADR 0035 amendment, S2-D20).
 * Callers cannot disable locked channels through self-service updates or stale rows.
 */
export const LOCKED_NOTIFICATION_PREFERENCES: Readonly<
  Partial<Record<NotificationKind, NotificationPreferenceLock>>
> = Object.freeze({
  key_date_approaching: Object.freeze({
    inAppEnabled: true as const,
  }),
  key_date_escalation: Object.freeze({
    inAppEnabled: true as const,
    emailFrequency: 'immediate' as const,
  }),
});

export function getLockedNotificationPreference(
  kind: NotificationKind,
): NotificationPreferenceLock | null {
  return LOCKED_NOTIFICATION_PREFERENCES[kind] ?? null;
}

export function clampLockedNotificationPreference(
  kind: NotificationKind,
  pref: {
    readonly inAppEnabled: boolean;
    readonly emailFrequency: NotificationChannelFrequency;
  },
): {
  readonly inAppEnabled: boolean;
  readonly emailFrequency: NotificationChannelFrequency;
} {
  const lock = getLockedNotificationPreference(kind);
  if (!lock) {
    return pref;
  }
  return {
    inAppEnabled: lock.inAppEnabled ?? pref.inAppEnabled,
    emailFrequency: lock.emailFrequency ?? pref.emailFrequency,
  };
}

export function validateNotificationPreferenceLock(
  kind: NotificationKind,
  patch: {
    readonly inAppEnabled?: boolean;
    readonly emailFrequency?: NotificationChannelFrequency;
  },
): string | null {
  const lock = getLockedNotificationPreference(kind);
  if (!lock) {
    return null;
  }
  if (lock.inAppEnabled === true && patch.inAppEnabled === false) {
    return `In-app notifications for "${kind}" cannot be turned off.`;
  }
  if (
    lock.emailFrequency !== undefined &&
    patch.emailFrequency !== undefined &&
    patch.emailFrequency !== lock.emailFrequency
  ) {
    return `Email frequency for "${kind}" is locked to "${lock.emailFrequency}" and cannot be changed.`;
  }
  return null;
}

export interface UserNotificationPreference {
  readonly tenantId: string;
  readonly personId: string;
  readonly notificationKind: NotificationKind;
  readonly inAppEnabled: boolean;
  readonly emailFrequency: NotificationChannelFrequency;
  readonly teamsEnabled: boolean;
  readonly digestDayOfWeek: number;
  readonly updatedAt: string;
}

// ------------------------------------------------------------------ Teams Activity Feed & Digests (ADR 0035, S0-29)

export interface TenantNotificationsConfig {
  digestHourLocal?: number;
  reminderDueSoonDays?: number;
}

export type TeamsIntegrationProviderId = 'disabled' | 'dev_catcher' | 'graph';

export interface TenantTeamsDevCatcherConfig {
  endpointUrl: string;
}

export interface TenantTeamsGraphConfig {
  tenantId: string;
  clientId: string;
  certificateVaultRef: string;
  certificateThumbprint?: string;
}

export interface TenantTeamsIntegrationConfig {
  provider: TeamsIntegrationProviderId;
  teamsAppId?: string;
  recipientAllowList?: string[];
  recipientAllowListVaultRef?: string;
  devCatcher?: TenantTeamsDevCatcherConfig;
  graph?: TenantTeamsGraphConfig;
}

export interface OutgoingTeamsActivityTemplateParameter {
  readonly name: string;
  readonly value: string;
}

export interface OutgoingTeamsActivity {
  readonly idempotencyKey: string;
  readonly recipientPersonId: string;
  readonly activityType: string;
  readonly previewText: string;
  readonly templateParameters: readonly OutgoingTeamsActivityTemplateParameter[];
  readonly deepLinkPath: string;
  readonly correlationId: string;
}

export type TeamsSendResult =
  | { readonly outcome: 'sent'; readonly providerRequestId?: string }
  | { readonly outcome: 'dropped_unbound' }
  | { readonly outcome: 'dropped_not_allow_listed'; readonly reason: string };

export interface TeamsNotifier {
  readonly provider: TeamsIntegrationProviderId;
  sendActivity(
    ctx: TenantContext,
    activity: OutgoingTeamsActivity,
  ): Promise<TeamsSendResult>;
}

export type TeamsActivityOutboxStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'dropped_allowlist'
  | 'dropped_barrier'
  | 'dropped_unbound'
  | 'cancelled_handover'
  | 'failed_permanent';

export type MatterHandoverKind = 'interactive' | 'leaver';

export type MatterHandoverStatus =
  | 'proposed'
  | 'accepted'
  | 'declined'
  | 'withdrawn'
  | 'completed'
  | 'cancelled';

export type MatterHandoverRoleKey =
  | 'leadFeeEarner'
  | 'responsiblePartner'
  | 'supervisingPartner';

export type MatterHandoverItemRecordType =
  | 'matter'
  | 'task'
  | 'enquiry'
  | 'quote'
  | 'key_date'
  | 'register_record'
  | 'person'
  | 'organisation'
  | 'outbox_email'
  | 'outbox_teams';

export type MatterHandoverItemOutcome =
  | 'moved'
  | 'skipped_closed'
  | 'deferred_barrier'
  | 'cancelled_outbox'
  | 'flagged_manual';

export interface MatterHandoverRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly kind: MatterHandoverKind;
  readonly matterId: string | null;
  readonly fromPersonId: string;
  readonly toPersonId: string;
  readonly undertakingsToPersonId: string | null;
  readonly rolesToTransfer: readonly MatterHandoverRoleKey[];
  readonly moveTeamMembership: boolean;
  readonly handoverNote: string | null;
  readonly status: MatterHandoverStatus;
  readonly proposedById: string;
  readonly proposedAt: string;
  readonly decidedById: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly acceptanceTaskId: string | null;
  readonly confirmationTaskId: string | null;
  readonly confirmedAt: string | null;
  readonly confirmedById: string | null;
  readonly rowVersion: number;
  readonly updatedAt: string;
}

export interface MatterHandoverItemRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly handoverId: string;
  readonly recordType: MatterHandoverItemRecordType;
  readonly recordId: string;
  readonly fieldKey: string;
  readonly outcome: MatterHandoverItemOutcome;
  readonly occurredAt: string;
}

export interface TeamsActivityOutboxRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly recipientPersonId: string;
  readonly entraObjectId: string | null;
  readonly activityType: string;
  readonly previewText: string | null;
  readonly templateParameters: readonly OutgoingTeamsActivityTemplateParameter[];
  readonly deepLinkPath: string;
  readonly correlationId: string;
  readonly status: TeamsActivityOutboxStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly claimedAt: string | null;
  readonly claimToken: string | null;
  readonly sentAt: string | null;
  readonly providerRequestId: string | null;
  readonly lastErrorCode: string | null;
  readonly contentScrubbedAt: string | null;
  readonly createdByPersonId: string | null;
  readonly matterId?: string | null;
  readonly quoteId?: string | null;
  readonly enquiryId?: string | null;
  readonly targetPersonId?: string | null;
  readonly targetOrganisationId?: string | null;
  readonly relatedMatterIds?: readonly string[] | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// ------------------------------------------------------------------ Intake Check Interfaces & Manual Contracts (ADR 0038, S1-03)

export type IntakeCheckProviderMode = 'manual';

export type IntakeCheckKind =
  | 'identity_verification'
  | 'sanctions_pep'
  | 'e_signature'
  | 'payment_request';

export type IntakeCheckSubjectType =
  | 'person'
  | 'organisation'
  | 'matter'
  | 'quote';

export type EvidenceArtifactSubjectType =
  | 'person'
  | 'organisation'
  | 'matter'
  | 'enquiry'
  | 'quote'
  | 'register';

export const EVIDENCE_PURPOSES = Object.freeze([
  'cdd',
  'engagement_signed',
  'moa_receipt',
  'general',
  'undertaking_discharge',
] as const);

export type EvidencePurpose = (typeof EVIDENCE_PURPOSES)[number];

export interface EvidenceArtifactRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly blobKey: string;
  readonly subjectType: EvidenceArtifactSubjectType;
  readonly subjectId: string;
  readonly purpose?: EvidencePurpose;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly scanStatus: MalwareScanStatus;
  readonly uploadedByPersonId: string;
  readonly uploadedAt: string;
}

export interface IntakeEvidenceArtifactRef {
  readonly blobKey: string;
  readonly sha256: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly scanStatus: MalwareScanStatus | 'quarantined';
  readonly fileName?: string;
  readonly uploadedByActorId?: string;
  readonly uploadedAt?: string;
}

export const IDENTITY_VERIFICATION_OUTCOMES = Object.freeze([
  'verified',
  'failed',
  'pending',
  'expired',
] as const);

export type IdentityVerificationOutcome =
  (typeof IDENTITY_VERIFICATION_OUTCOMES)[number];

export interface IdentityVerificationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly checkKind: 'identity_verification';
  readonly provider: IntakeCheckProviderMode;
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: IdentityVerificationOutcome;
  readonly verificationMethod: string;
  readonly referenceCode: string | null;
  readonly expiresAt: string | null;
  readonly notes: string | null;
  readonly evidenceRefs: readonly IntakeEvidenceArtifactRef[];
  readonly recordedByPersonId: string;
  readonly recordedAt: string;
  readonly correlationId: string;
}

export interface RecordManualIdentityVerificationInput {
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: IdentityVerificationOutcome;
  readonly verificationMethod: string;
  readonly referenceCode?: string | null;
  readonly expiresAt?: string | null;
  readonly notes?: string | null;
  readonly evidenceRefs?: readonly IntakeEvidenceArtifactRef[];
}

export interface IdentityVerificationProvider {
  readonly providerId: IntakeCheckProviderMode;
  recordManualCheck(
    ctx: TenantContext,
    input: RecordManualIdentityVerificationInput,
  ): Promise<IdentityVerificationRecord>;
  getLatestCheckForSubject(
    ctx: TenantContext,
    subject: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
    },
  ): Promise<IdentityVerificationRecord | null>;
}

export const SANCTIONS_PEP_OUTCOMES = Object.freeze([
  'clear',
  'match_flagged',
  'pending',
] as const);

export type SanctionsPepOutcome = (typeof SANCTIONS_PEP_OUTCOMES)[number];

export interface SanctionsPepScreeningRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly checkKind: 'sanctions_pep';
  readonly provider: IntakeCheckProviderMode;
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: SanctionsPepOutcome;
  readonly screeningScope: string;
  readonly referenceCode: string | null;
  readonly notes: string | null;
  readonly evidenceRefs: readonly IntakeEvidenceArtifactRef[];
  readonly recordedByPersonId: string;
  readonly recordedAt: string;
  readonly correlationId: string;
}

export interface RecordManualSanctionsPepInput {
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: SanctionsPepOutcome;
  readonly screeningScope: string;
  readonly referenceCode?: string | null;
  readonly notes?: string | null;
  readonly evidenceRefs?: readonly IntakeEvidenceArtifactRef[];
}

export interface SanctionsPepScreeningProvider {
  readonly providerId: IntakeCheckProviderMode;
  recordManualScreening(
    ctx: TenantContext,
    input: RecordManualSanctionsPepInput,
  ): Promise<SanctionsPepScreeningRecord>;
  getLatestScreeningForSubject(
    ctx: TenantContext,
    subject: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
    },
  ): Promise<SanctionsPepScreeningRecord | null>;
}

export const E_SIGNATURE_OUTCOMES = Object.freeze([
  'requested_manual',
  'signed_uploaded',
  'declined',
] as const);

export type ESignatureOutcome = (typeof E_SIGNATURE_OUTCOMES)[number];

export interface ESignatureEnvelopeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly checkKind: 'e_signature';
  readonly provider: IntakeCheckProviderMode;
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: ESignatureOutcome;
  readonly referenceCode: string | null;
  readonly documentId: string | null;
  readonly notes: string | null;
  readonly evidenceRefs: readonly IntakeEvidenceArtifactRef[];
  readonly recordedByPersonId: string;
  readonly recordedAt: string;
  readonly correlationId: string;
}

export interface RecordManualESignatureInput {
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: ESignatureOutcome;
  readonly referenceCode?: string | null;
  readonly documentId?: string | null;
  readonly notes?: string | null;
  readonly evidenceRefs?: readonly IntakeEvidenceArtifactRef[];
}

export interface ESignatureProvider {
  readonly providerId: IntakeCheckProviderMode;
  recordManualRequest(
    ctx: TenantContext,
    input: RecordManualESignatureInput,
  ): Promise<ESignatureEnvelopeRecord>;
  recordManualSignedDocument(
    ctx: TenantContext,
    input: RecordManualESignatureInput,
  ): Promise<ESignatureEnvelopeRecord>;
  getLatestEnvelope(
    ctx: TenantContext,
    subject: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
    },
  ): Promise<ESignatureEnvelopeRecord | null>;
  listEnvelopes?(
    ctx: TenantContext,
    subject: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
    },
  ): Promise<readonly ESignatureEnvelopeRecord[]>;
  cancelManualRequest?(
    ctx: TenantContext,
    input: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
      readonly referenceCode?: string | null;
      readonly notes?: string | null;
    },
  ): Promise<ESignatureEnvelopeRecord>;
  recordCheckInTx?(
    tx: unknown,
    ctx: TenantContext,
    input: RecordManualESignatureInput,
  ): Promise<ESignatureEnvelopeRecord>;
}

// ------------------------------------------------------------------ Communication Chasing & Engagement Dispatches (ADR 0042, S1-06)

export const COMMUNICATION_CHASE_ENTITY_KINDS = Object.freeze([
  'engagement_letter',
  'quote',
  'money_on_account',
] as const);

export type CommunicationChaseEntityKind =
  (typeof COMMUNICATION_CHASE_ENTITY_KINDS)[number];

export type CommunicationChaseStatus =
  | 'active'
  | 'stopped'
  | 'completed'
  | 'needs_owner'
  | 'failed';

export type CommunicationChaseStoppedReason =
  | 'signed'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'superseded'
  | 'received'
  | 'withdrawn'
  | 'cancelled'
  | 'manual_stop'
  | 'matter_closed'
  | 'entity_missing';

export type CommunicationChaseActionKind = 'chase_email' | 'escalation_task';

export type CommunicationChaseOutcome =
  | 'executed'
  | 'skipped_emails_disabled'
  | 'skipped_no_recipient'
  | 'suppressed_restricted'
  | 'escalation_unassigned'
  | 'step_failed';

export interface CommunicationChaseRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly entityKind: CommunicationChaseEntityKind;
  readonly entityId: string;
  readonly matterId: string | null;
  readonly quoteId: string | null;
  readonly recipientEmail: string | null;
  readonly recipientName: string | null;
  readonly sentAt: string;
  readonly status: CommunicationChaseStatus;
  readonly stoppedReason: CommunicationChaseStoppedReason | null;
  readonly stoppedAt: string | null;
  readonly stoppedByPersonId: string | null;
  readonly lastChasedAt: string | null;
  readonly nextStepIndex: number;
  readonly nextActionAt: string | null;
  readonly consecutiveFailureCount: number;
  readonly lastErrorCode: string | null;
  readonly createdByPersonId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CommunicationChaseEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly chaseId: string;
  readonly stepIndex: 1 | 2 | 3;
  readonly actionKind: CommunicationChaseActionKind;
  readonly outcome: CommunicationChaseOutcome;
  readonly outboxEmailId: string | null;
  readonly taskId: string | null;
  readonly executedAt: string;
}

export interface CommunicationChaseStepEmailPayload {
  readonly subject: string;
  readonly textBody: string;
  readonly htmlBody?: string;
  readonly templateKey: string;
  readonly recipientEmail: string;
  readonly recipientName?: string | null;
  readonly matterId?: string | null;
  readonly quoteId?: string | null;
  readonly enquiryId?: string | null;
}

export interface CommunicationChaseEscalationPayload {
  readonly title: string;
  readonly description: string;
  readonly assigneePersonId: string | null;
  readonly matterId?: string | null;
  readonly quoteId?: string | null;
  readonly enquiryId?: string | null;
  readonly dueAt: string;
  readonly priorityId?: string;
  readonly autoTrigger: string;
}

export type CommunicationChaseStepPlan =
  | { readonly action: 'stop'; readonly reason: CommunicationChaseStoppedReason }
  | {
      readonly action: 'skip';
      readonly outcome:
        | 'skipped_emails_disabled'
        | 'skipped_no_recipient'
        | 'suppressed_restricted';
    }
  | {
      readonly action: 'send_email';
      readonly email: CommunicationChaseStepEmailPayload;
      readonly auditField: string;
      readonly auditNewValue?: string;
    }
  | {
      readonly action: 'create_escalation_task';
      readonly task: CommunicationChaseEscalationPayload;
      readonly auditField: string;
      readonly auditNewValue?: string;
    };

export interface CommunicationChaseEntityAdapter {
  readonly entityKind: CommunicationChaseEntityKind;
  evaluateChaseStep(params: {
    readonly ctx: TenantContext;
    readonly chase: CommunicationChaseRecord;
    readonly schedule: ChasingRuleConfig;
    readonly stepIndex: 1 | 2 | 3;
    readonly now: Date;
  }): Promise<CommunicationChaseStepPlan>;
}

export type EngagementDispatchKind = 'client_care' | 'non_engagement';
export type EngagementDispatchStatus = 'sent' | 'signed' | 'withdrawn';

export interface EngagementDispatchRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: EngagementDispatchKind;
  readonly matterId: string | null;
  readonly enquiryId: string | null;
  readonly documentId: string | null;
  readonly outboxEmailId: string | null;
  readonly recipientEmail: string;
  readonly recipientName: string | null;
  readonly status: EngagementDispatchStatus;
  readonly sentAt: string;
  readonly sentByPersonId: string;
  readonly signedEvidenceArtifactId: string | null;
  readonly signedAt: string | null;
  readonly signedByPersonId: string | null;
  readonly intakeCheckRecordId: string | null;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export const PAYMENT_REQUEST_OUTCOMES = Object.freeze([
  'requested_manual',
  'receipt_recorded_manual',
  'cancelled',
] as const);

export type PaymentRequestOutcome =
  (typeof PAYMENT_REQUEST_OUTCOMES)[number];

export const INTAKE_CHECK_OUTCOMES_BY_KIND = Object.freeze({
  identity_verification: IDENTITY_VERIFICATION_OUTCOMES,
  sanctions_pep: SANCTIONS_PEP_OUTCOMES,
  e_signature: E_SIGNATURE_OUTCOMES,
  payment_request: PAYMENT_REQUEST_OUTCOMES,
}) satisfies Readonly<Record<IntakeCheckKind, readonly string[]>>;

export interface PaymentRequestRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly checkKind: 'payment_request';
  readonly provider: IntakeCheckProviderMode;
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly outcome: PaymentRequestOutcome;
  readonly amountMinorUnits: bigint;
  readonly currency: 'GBP';
  readonly clientAccountReference: string;
  readonly bankStatementReference: string | null;
  readonly referenceCode: string | null;
  readonly notes: string | null;
  readonly evidenceRefs: readonly IntakeEvidenceArtifactRef[];
  readonly recordedByPersonId: string;
  readonly recordedAt: string;
  readonly correlationId: string;
}

export interface RecordManualPaymentRequestInput {
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly amountMinorUnits: bigint;
  readonly currency?: 'GBP';
  readonly clientAccountReference: string;
  readonly bankStatementReference?: string | null;
  readonly referenceCode?: string | null;
  readonly notes?: string | null;
  readonly evidenceRefs?: readonly IntakeEvidenceArtifactRef[];
}

export type MoneyOnAccountRequestStatus =
  | 'draft'
  | 'requested'
  | 'part_received'
  | 'received'
  | 'cancelled';

export type MoneyOnAccountReceiptSource = 'manual' | 'pms_ledger';

export interface MoneyOnAccountRequestRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly matterId: string;
  readonly quoteId: string | null;
  readonly paymentReference: string;
  readonly requestedAmountPence: number;
  readonly currency: 'GBP';
  readonly recipientEmail: string;
  readonly recipientName: string;
  readonly status: MoneyOnAccountRequestStatus;
  readonly requestedAt: string | null;
  readonly requestedByPersonId: string | null;
  readonly outboxEmailId: string | null;
  readonly bankDetailsSnapshot: BankAccountDetailsConfig;
  readonly intakeCheckRecordId: string | null;
  readonly notes: string | null;
  readonly cancelledAt: string | null;
  readonly cancelledByPersonId: string | null;
  readonly cancellationReason: string | null;
  readonly idempotencyKey: string | null;
  readonly rowVersion: number;
  readonly createdByPersonId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MoneyOnAccountReceiptRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly matterId: string;
  readonly source: MoneyOnAccountReceiptSource;
  readonly amountPence: number;
  readonly receivedDate: string;
  readonly bankReference: string | null;
  readonly notes: string | null;
  readonly pmsTransactionId: string | null;
  readonly pmsMatterCode: string | null;
  readonly intakeCheckRecordId: string | null;
  readonly evidenceArtifactId: string | null;
  readonly recordedByPersonId: string;
  readonly recordedAt: string;
  readonly reversedAt: string | null;
  readonly reversedByPersonId: string | null;
  readonly reversalReason: string | null;
  readonly idempotencyKey?: string | null;
}

export interface RecordManualPaymentCancellationInput {
  readonly subjectType: IntakeCheckSubjectType;
  readonly subjectId: string;
  readonly clientAccountReference: string;
  readonly referenceCode?: string | null;
  readonly notes?: string | null;
}

export interface PaymentRequestProvider {
  readonly providerId: IntakeCheckProviderMode;
  recordManualPaymentRequest(
    ctx: TenantContext,
    input: RecordManualPaymentRequestInput,
  ): Promise<PaymentRequestRecord>;
  recordManualReceipt(
    ctx: TenantContext,
    input: RecordManualPaymentRequestInput,
  ): Promise<PaymentRequestRecord>;
  getPaymentRequest(
    ctx: TenantContext,
    id: string,
  ): Promise<PaymentRequestRecord | null>;
  recordManualCancellation?(
    ctx: TenantContext,
    input: RecordManualPaymentCancellationInput,
  ): Promise<PaymentRequestRecord>;
  listPaymentRequestsForSubject?(
    ctx: TenantContext,
    subject: {
      readonly subjectType: IntakeCheckSubjectType;
      readonly subjectId: string;
    },
  ): Promise<readonly PaymentRequestRecord[]>;
  recordCheckInTx?(
    tx: unknown,
    ctx: TenantContext,
    input: RecordManualPaymentRequestInput & {
      readonly outcome?: PaymentRequestOutcome;
    },
  ): Promise<PaymentRequestRecord>;
}

export interface TenantIntakeChecksIntegrationConfig {
  readonly idVerification: { readonly provider: IntakeCheckProviderMode };
  readonly sanctionsPep: { readonly provider: IntakeCheckProviderMode };
  readonly eSignature: { readonly provider: IntakeCheckProviderMode };
  readonly payments: { readonly provider: IntakeCheckProviderMode };
}

// ------------------------------------------------------------------ Information Barriers (ADR 0044, S1-09a)

export type InformationBarrierStatus = 'active' | 'lifted';

export type InformationBarrierSourceKind =
  | 'manual'
  | 'conflict_decision'
  | 'migrated_ethical_wall';

export type InformationBarrierTargetType =
  | 'matter'
  | 'person'
  | 'organisation'
  | 'document';

export type InformationBarrierPrincipalEffect = 'allow' | 'deny';

export interface InformationBarrierTargetRef {
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
}

export interface InformationBarrierTargetRecord {
  readonly tenantId: string;
  readonly barrierId: string;
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
  readonly addedByPersonId: string | null;
  readonly addedAt: string;
}

export interface InformationBarrierPrincipalRecord {
  readonly tenantId: string;
  readonly barrierId: string;
  readonly personId: string;
  readonly effect: InformationBarrierPrincipalEffect;
  readonly addedByPersonId: string | null;
  readonly addedAt: string;
  readonly note: string | null;
}

export interface InformationBarrierRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly reason: string;
  readonly status: InformationBarrierStatus;
  readonly sourceKind: InformationBarrierSourceKind;
  readonly sourceMatterId: string | null;
  readonly sourceConflictMatchId: string | null;
  readonly approvedByPersonId: string | null;
  readonly approvedAt: string | null;
  readonly createdByPersonId: string | null;
  readonly createdAt: string;
  readonly updatedByPersonId: string | null;
  readonly updatedAt: string;
  readonly liftedByPersonId: string | null;
  readonly liftedAt: string | null;
  readonly liftReason: string | null;
  readonly rowVersion: number;
  readonly targets: readonly InformationBarrierTargetRecord[];
  readonly principals: readonly InformationBarrierPrincipalRecord[];
}




