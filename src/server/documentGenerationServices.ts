/**
 * Server Services for Core Document Generation (`src/server/documentGenerationServices.ts`).
 *
 * Bridges Next.js server actions and API routes to `@platform/core` Document Generation:
 * - Resolves `TenantContext` from the authenticated user's verified Entra ID session.
 * - Uses `LocalTenantStorageProvider` (`local-fs` under `data/storage/tenant-<slug>-<env>/`) locally
 *   or Azure Blob Storage in hosted environments.
 * - Persists all template, version, generated document, link, usage, and configuration records
 *   solely in per-tenant PostgreSQL (`TenantDocumentRepository`, `R405`).
 */

import crypto from 'node:crypto';
import {
  approveTemplateVersion,
  BasicMergeEngine,
  CLIENT_CARE_DOCUMENT_TYPE,
  buildAutoMappingsForPlaceholders,
  selectDocumentPdfConverter,
  buildValidDocxArchive,
  canActorAccessGeneratedDocument,
  createDocumentStorageProvider,
  createOrUploadDraftTemplateVersion,
  deleteGeneratedDocument,
  DocumentGenerationConfigSchema,
  emitPlatformStartupTelemetry,
  exportTemplatePackage,
  exportTemplateUsageReportCsv,
  findUnmappedPlaceholders,
  formatPdfConverterUserMessage,
  generateDocumentFromTemplate,
  getReadableCatalogueFieldsForActor,
  hasDocumentPermission,
  hasPermission,
  importTemplatePackage,
  isLiveBlobStorageEnvironment,
  normaliseActorHomeRoles,
  PDF_CONVERTER_BUSY_USER_MESSAGE,
  PdfConverterError,
  previewTemplateVersion,
  queryTemplateUsageReport,
  rejectTemplateVersion,
  resolveDocumentPermissions,
  retireTemplate,
  rollbackTemplateToVersion,
  sanitizeTelemetryProperties,
  submitTemplateVersionForApproval,
  TenantDocumentRepository,
  updateDraftTemplateVersion,
  type DocumentGenerationConfig,
  type DocumentLinkRecord,
  type DocumentOutputFormat,
  type DocumentPermission,
  type DocumentPermissionActor,
  type DocumentStorageProvider,
  type DocumentTemplateRecord,
  type DocumentTemplateVersionRecord,
  type FieldDataType,
  type FieldGroup,
  type FieldRequiredPermission,
  type GeneratedDocumentRecord,
  type PdfConverterErrorCode,
  type PromptedFieldDefinition,
  type ScopedDownloadToken,
  type TemplateAvailabilityRules,
  type TemplatePackageManifest,
  type TemplatePlaceholderMapping,
  type TemplateUsageReportFilter,
  type TemplateUsageReportResult,
  type TenantConfiguration,
  type TenantContext,
  type ViewerBarrierContext,
} from '@platform/core';
import {
  buildDocumentActorFromPerson,
  buildFieldResolutionContextForRecord,
  buildFullCatalogueFromStoreCustomFields,
  buildSeedClientCareTemplateDocxBytes,
  buildSeedGeneralCorrespondenceDocxBytes,
  isTemplateAvailableInContext,
  toMatterAccessSubject,
} from '@/domain/documentGeneration';
import {
  canPersonAccessMatter,
  getActiveActorSession,
  hasPersonPermission,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import { hydrateViewerBarrierContextForRecords } from './informationBarrierServices';
import { loadStaffPeople } from './serviceSupport';
import type {
  ChoiceList,
  ChoiceValue,
  CustomFieldDefinition,
  Matter,
  Organisation,
  Person,
  Team,
} from '@/domain/types';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import { resolveRequestCorrelationId } from './correlationId';
import {
  appendTenantAuditEntries,
  createVerifiedTenantContext,
  getActiveTenantConfiguration,
  resolveVerifiedTenantConfiguration,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getPartyRepository,
  isNonLiveDemoEnvironment,
  resolveCurrentTenantContext,
} from '@/platform/tenantRuntime';
import {
  createVerifiedSessionActorFromEntraSession,
  getTestEntraSessionOverride,
  type VerifiedEntraSessionPayload,
} from './entraAuth';

interface DocGenFirmIdentity {
  name: string;
  shortName: string;
  offices: { id: string; name: string; city: string; postcode: string }[];
}

interface DocGenCatalogueStoreView {
  isCleanDeployment?: boolean;
  firm: DocGenFirmIdentity;
  values: ChoiceValue[];
  customFields: CustomFieldDefinition[];
}

void findUnmappedPlaceholders;
void hasPermission;
void normaliseActorHomeRoles;

export interface SerializableCatalogueField {
  key: string;
  displayName: string;
  description: string;
  group: FieldGroup;
  dataType: FieldDataType;
  requiredPermission: FieldRequiredPermission;
  sinceVersion: string;
  sampleValue?: string;
}

export interface DocumentGenerationClientSnapshot {
  config: DocumentGenerationConfig;
  actor: DocumentPermissionActor;
  userPermissions: DocumentPermission[];
  permittedTemplateIds: string[];
  readableCatalogueFields: SerializableCatalogueField[];
  templates: DocumentTemplateRecord[];
  versions: DocumentTemplateVersionRecord[];
  pendingApprovalsCount: number;
  documents: GeneratedDocumentRecord[];
  documentLinks: DocumentLinkRecord[];
}

declare global {
  var __oneSquaredDocRepo: TenantDocumentRepository | undefined;
  var __oneSquaredDocStorage: DocumentStorageProvider | undefined;
  var __oneSquaredDocStorageKey: string | undefined;
  var __oneSquaredDevBlobKey: string | undefined;
  var __oneSquaredDevBlobKeyWarned: boolean | undefined;
}

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

function isLiveBlobEnvironment(environment?: string): boolean {
  return isLiveBlobStorageEnvironment(
    environment,
    getActiveTenantConfiguration().environment,
  );
}

function resolveDevFallbackSigningKey(environment?: string): string {
  if (isLiveBlobEnvironment(environment) || process.env.NODE_ENV !== 'development') {
    return '';
  }
  const tenantCfg = getActiveTenantConfiguration();
  const tenantEnv = tenantCfg.environment;
  if (tenantEnv !== 'dev' && tenantEnv !== 'test') {
    return '';
  }
  const g = globalThis as typeof globalThis & {
    __oneSquaredDevBlobKey?: string;
    __oneSquaredDevBlobKeyWarned?: boolean;
  };
  g.__oneSquaredDevBlobKey ??= crypto.randomBytes(32).toString('hex');
  if (!g.__oneSquaredDevBlobKeyWarned) {
    g.__oneSquaredDevBlobKeyWarned = true;
    const blobKeyCorrelationId = resolveRequestCorrelationId(
      null,
      'corr-blob-key',
    );
    emitPlatformStartupTelemetry({
      eventName: 'blob_signing_ephemeral_dev_key_in_use',
      severity: 'warn',
      hostingMode: tenantCfg.hostingMode,
      configuredTenantId: tenantCfg.tenantId,
      correlationId: blobKeyCorrelationId,
      properties: sanitizeTelemetryProperties({
        environment: tenantEnv,
      }),
    });
    console.warn(
      JSON.stringify(
        sanitizeTelemetryProperties({
          level: 'warn',
          event: 'blob_signing_ephemeral_dev_key_in_use',
          tenantId: tenantCfg.tenantId,
          correlationId: blobKeyCorrelationId,
          environment: tenantEnv,
          message:
            'PLATFORM_BLOB_SIGNING_KEY is unset; using an ephemeral per-process development signing key.',
        }),
      ),
    );
  }
  return g.__oneSquaredDevBlobKey;
}

export function resolveTenantBlobSigningKey(
  tenantId: string,
  environment?: string,
): string {
  const isLive = isLiveBlobEnvironment(environment);
  const configuredSecret = process.env.PLATFORM_BLOB_SIGNING_KEY?.trim() || '';
  const baseSecret = configuredSecret
    ? configuredSecret
    : isLive
      ? ''
      : isTestEnv()
        ? 'test-host-blob-signing-key-from-vault'
        : resolveDevFallbackSigningKey(environment);
  if (
    !baseSecret ||
    (baseSecret.startsWith('<') && baseSecret.endsWith('>'))
  ) {
    throw new Error(
      'STORAGE_CONFIG_ERROR: PLATFORM_BLOB_SIGNING_KEY must be configured in Key Vault / environment.',
    );
  }
  return crypto
    .createHmac('sha256', baseSecret)
    .update(`tenant-blob-signing:${tenantId}`)
    .digest('hex');
}

export function validateRuntimeDocumentStorageProvider(params: {
  environment: TenantConfiguration['environment'];
  configuredStorageProvider: string;
  envStorageProvider?: string | undefined;
}): { ok: true } | { ok: false; code: string; message: string } {
  const configured = params.configuredStorageProvider;
  const envProvider = params.envStorageProvider?.trim() || undefined;
  const isLive = isLiveBlobEnvironment(params.environment);

  if (envProvider && envProvider !== configured) {
    return {
      ok: false,
      code: 'STORAGE_PROVIDER_MISMATCH',
      message: `STORAGE_PROVIDER_MISMATCH: PLATFORM_DOCUMENT_STORAGE_PROVIDER ("${envProvider}") does not match tenant configuration documentGeneration.storageProvider ("${configured}").`,
    };
  }
  if (configured === 'azure-blob' || envProvider === 'azure-blob') {
    return {
      ok: false,
      code: 'AZURE_BLOB_STORAGE_NOT_IMPLEMENTED',
      message:
        'AZURE_BLOB_STORAGE_NOT_IMPLEMENTED: "azure-blob" document storage provider is not yet implemented.',
    };
  }
  if (isLive && configured === 'local-fs') {
    return {
      ok: false,
      code: 'STORAGE_LIVE_LOCAL_FS_FORBIDDEN',
      message:
        'STORAGE_LIVE_LOCAL_FS_FORBIDDEN: Local filesystem document storage ("local-fs") is forbidden when tenant environment is "live".',
    };
  }
  if (configured !== 'local-fs') {
    return {
      ok: false,
      code: 'STORAGE_PROVIDER_NOT_SUPPORTED',
      message: `STORAGE_PROVIDER_NOT_SUPPORTED: "${configured}" document storage provider is not yet implemented.`,
    };
  }
  return { ok: true };
}

export function assertRuntimeStorageAllowedForActiveTenant(
  config: TenantConfiguration = getActiveTenantConfiguration(),
): void {
  const check = validateRuntimeDocumentStorageProvider({
    environment: config.environment,
    configuredStorageProvider: config.documentGeneration.storageProvider,
    envStorageProvider: process.env.PLATFORM_DOCUMENT_STORAGE_PROVIDER,
  });
  if (!check.ok) {
    const err = new Error(check.message) as Error & { code?: string };
    err.code = check.code;
    throw err;
  }
}

export function getDocumentStorage(
  config: TenantConfiguration,
): DocumentStorageProvider {
  const isLive = isLiveBlobEnvironment(config.environment);
  const effectiveEnvironment = isLive ? 'live' : config.environment;
  const signingKey = resolveTenantBlobSigningKey(
    config.tenantId,
    effectiveEnvironment,
  );
  const keyDigest = crypto
    .createHash('sha256')
    .update(signingKey)
    .digest('hex')
    .slice(0, 12);
  const cacheKey = `${config.tenantId}:${effectiveEnvironment}:${config.documentGeneration.storageProvider}:${keyDigest}`;
  if (
    !global.__oneSquaredDocStorage ||
    global.__oneSquaredDocStorageKey !== cacheKey
  ) {
    global.__oneSquaredDocStorage = createDocumentStorageProvider(
      config.documentGeneration.storageProvider,
      {
        inMemoryOnly: !isLive && isTestEnv(),
        environment: effectiveEnvironment,
        tokenSigningKey: signingKey,
      },
    );
    global.__oneSquaredDocStorageKey = cacheKey;
  }
  return global.__oneSquaredDocStorage;
}

export async function getEffectiveTenantConfig(
  ctx: TenantContext,
  repo: TenantDocumentRepository,
  explicitConfig?: TenantConfiguration,
): Promise<TenantConfiguration> {
  const baseCfg = resolveVerifiedTenantConfiguration(ctx, explicitConfig);
  const override = await repo.getDocumentGenerationTenantConfig(ctx);
  if (!override) {
    return baseCfg;
  }
  return {
    ...baseCfg,
    documentGeneration: {
      ...baseCfg.documentGeneration,
      ...override,
      approval: {
        ...baseCfg.documentGeneration.approval,
        ...(override.approval ?? {}),
      },
      usage: {
        ...baseCfg.documentGeneration.usage,
        ...(override.usage ?? {}),
      },
      permissions: {
        roleDefaults: {
          ...(baseCfg.documentGeneration.permissions?.roleDefaults ?? {}),
          ...(override.permissions?.roleDefaults ?? {}),
        },
      },
      customDocumentTypes:
        override.customDocumentTypes ??
        baseCfg.documentGeneration.customDocumentTypes,
    },
  };
}

export async function resolveTenantContextForStoreUser(
  _store: unknown,
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<{ ctx: TenantContext; user: Person }> {
  const verifiedSession =
    session ??
    (getActiveActorSession()?.verifiedSession as
      | VerifiedEntraSessionPayload
      | undefined) ??
    getTestEntraSessionOverride() ??
    undefined;

  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const isSystemActor = normalizedUserId.startsWith('system:');
  const isUnitTestEnv = process.env.NODE_ENV === 'test';
  if (!verifiedSession && !isSystemActor && !isUnitTestEnv) {
    throw new Error(
      `UNAUTHENTICATED: Verified Entra ID session is required for user "${normalizedUserId || 'anonymous'}".`,
    );
  }

  const tenantCfg = getActiveTenantConfiguration();
  const prelimCtx = verifiedSession
    ? resolveCurrentTenantContext(
        createVerifiedSessionActorFromEntraSession(verifiedSession),
        tenantCfg,
      )
    : createVerifiedTenantContext(
        {
          sub: userId || 'anonymous',
          tenantId: tenantCfg.tenantId,
          roles: ['fee-earner'],
          mfaVerified: false,
        },
        tenantCfg,
      );

  const user = await getPartyRepository().getPersonById<Person>(
    prelimCtx,
    userId,
  );
  if (!user || !user.isEmployee || user.mergedIntoId) {
    throw new Error(
      `UNAUTHENTICATED: User "${userId}" was not found or is not an active employee.`,
    );
  }

  if (!verifiedSession) {
    throw new Error(
      `UNAUTHENTICATED: Verified Entra ID session is required for user "${user.id}".`,
    );
  }
  if (verifiedSession.personId !== user.id) {
    throw new Error(
      `TENANCY_ACTOR_MISMATCH: Verified session personId "${verifiedSession.personId}" does not match requested user "${user.id}".`,
    );
  }

  return { ctx: prelimCtx, user };
}

export function getDocumentRepository(): TenantDocumentRepository {
  if (!global.__oneSquaredDocRepo) {
    global.__oneSquaredDocRepo = new TenantDocumentRepository();
  }
  return global.__oneSquaredDocRepo;
}

export async function repointMergedEntityForTenant(
  ctx: TenantContext,
  entityType: 'organisation' | 'person',
  mergedId: string,
  survivorId: string,
): Promise<number> {
  return getDocumentRepository().repointMergedEntity(
    ctx,
    entityType,
    mergedId,
    survivorId,
  );
}

async function ensureSeedTemplateBlobsExist(
  ctx: TenantContext,
  repo: TenantDocumentRepository,
  storage: DocumentStorageProvider,
): Promise<void> {
  const cclVersion = await repo.getTemplateVersionById(ctx, 'TPL-SEED-CCL-V1');
  if (cclVersion) {
    try {
      await storage.getObjectBytes(ctx, { blobKey: cclVersion.blobKey });
    } catch {
      await storage.putObject(ctx, {
        category: 'templates',
        objectId: cclVersion.id,
        fileName: cclVersion.fileName,
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: buildSeedClientCareTemplateDocxBytes(),
      });
    }
  }

  const corrVersion = await repo.getTemplateVersionById(
    ctx,
    'TPL-SEED-CORR-V1',
  );
  if (corrVersion) {
    try {
      await storage.getObjectBytes(ctx, { blobKey: corrVersion.blobKey });
    } catch {
      await storage.putObject(ctx, {
        category: 'templates',
        objectId: corrVersion.id,
        fileName: corrVersion.fileName,
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: buildSeedGeneralCorrespondenceDocxBytes(),
      });
    }
  }
}

/**
 * Seeds default templates on non-clean demo stores so users immediately have:
 * 1. **Client Care & Engagement Letter** (`Active`, v1 approved)
 * 2. **General Client Correspondence Letter** (`Active`, v1 approved)
 * 3. **File Attendance & Hearing Note** (`Submitted`, awaiting approval in the Approval Queue)
 */
const inFlightSeedTemplatesByTenant = new Map<string, Promise<void>>();

async function ensureSeedDocumentTemplates(
  ctx: TenantContext,
  store: DocGenCatalogueStoreView,
  people: Person[],
  repo: TenantDocumentRepository,
  storage: DocumentStorageProvider,
): Promise<void> {
  if (store.isCleanDeployment || !isNonLiveDemoEnvironment(getActiveTenantConfiguration())) {
    return;
  }
  const inflightKey = `${ctx.tenantId}::${ctx.postgresDatabaseName}`;
  const inflight = inFlightSeedTemplatesByTenant.get(inflightKey);
  if (inflight) {
    await inflight;
    return;
  }
  const runPromise = ensureSeedDocumentTemplatesInner(ctx, store, people, repo, storage)
    .catch((err: unknown) => {
      const sqlState = (err as { sqlState?: string; code?: string })?.sqlState;
      if (sqlState === '23505') {
        return;
      }
      throw err;
    })
    .finally(() => {
      inFlightSeedTemplatesByTenant.delete(inflightKey);
    });
  inFlightSeedTemplatesByTenant.set(inflightKey, runPromise);
  await runPromise;
}

async function ensureSeedDocumentTemplatesInner(
  ctx: TenantContext,
  store: DocGenCatalogueStoreView,
  people: Person[],
  repo: TenantDocumentRepository,
  storage: DocumentStorageProvider,
): Promise<void> {
  if (store.isCleanDeployment || !isNonLiveDemoEnvironment(getActiveTenantConfiguration())) {
    return;
  }
  const existingTemplates = await repo.listTemplates(ctx);
  if (existingTemplates.length > 0) {
    await ensureSeedTemplateBlobsExist(ctx, repo, storage);
    return;
  }

  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);
  const engine = new BasicMergeEngine();
  const nowIso = '2026-04-01T09:00:00.000Z';

  // 1. Client Care & Engagement Letter (Active)
  const cclBytes = buildSeedClientCareTemplateDocxBytes();
  const cclExtracted = await engine.extractPlaceholders(cclBytes);
  const cclPrompted: PromptedFieldDefinition[] = [
    {
      key: 'specialScopeNotes',
      label: 'Special Instructions / Scope Assumptions',
      fieldType: 'text',
      required: false,
      defaultValue: 'Standard firm terms of business apply.',
      helpText: 'Optional matter-specific assumptions included in Section 1.',
    },
  ];
  const cclMappings = buildAutoMappingsForPlaceholders(
    cclExtracted.placeholders.map((p) => p.identifier),
    catalogue,
    {},
    cclPrompted,
  );
  const cclStored = await storage.putObject(ctx, {
    category: 'templates',
    objectId: 'TPL-SEED-CCL-V1',
    fileName: 'Client-Care-Engagement-Letter.docx',
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: cclBytes,
  });

  const activeEmployees = people.filter(
    (p) => p.isEmployee && !p.demo && !p.mergedIntoId,
  );
  const seedPartnerId =
    activeEmployees.find(
      (p) =>
        p.roles?.includes('partner') || p.roles?.includes('managing_partner'),
    )?.id ??
    activeEmployees[0]?.id ??
    ctx.actorId;
  const seedReviewerId =
    activeEmployees.find((p) => p.id !== seedPartnerId)?.id ?? seedPartnerId;
  const seedSubmitterId =
    activeEmployees.find(
      (p) =>
        p.id !== seedPartnerId &&
        p.id !== seedReviewerId &&
        p.roles?.includes('fee_earner'),
    )?.id ?? seedReviewerId;

  await repo.putTemplate(ctx, {
    id: 'TPL-SEED-CCL',
    tenantId: ctx.tenantId,
    code: 'CCL-ENG-01',
    name: 'Client Care & Engagement Letter',
    description:
      'Standard SRA-compliant Client Care & Engagement Letter including scope of work, fee earner details, fee estimate, and complaints procedure.',
    category: 'Client Care',
    tags: ['client-care', 'engagement', 'onboarding'],
    outputDocumentType: CLIENT_CARE_DOCUMENT_TYPE,
    filenamePattern:
      '{{matter.reference}} - Client Care Letter - {{client.name}}',
    availabilityRules: {
      sourceContexts: ['matter'],
    },
    activeVersionId: 'TPL-SEED-CCL-V1',
    status: 'Active',
    createdByUserId: seedPartnerId,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await repo.putTemplateVersion(ctx, {
    id: 'TPL-SEED-CCL-V1',
    tenantId: ctx.tenantId,
    templateId: 'TPL-SEED-CCL',
    versionNumber: 1,
    engine: 'basic-merge',
    status: 'Active',
    storageProvider: cclStored.storageProvider,
    blobKey: cclStored.blobKey,
    fileName: 'Client-Care-Engagement-Letter.docx',
    fileSha256: cclStored.sha256,
    fileSizeBytes: cclStored.sizeBytes,
    scanStatus: 'clean',
    extractedPlaceholders: cclExtracted.placeholders,
    fieldMappings: cclMappings,
    promptedFields: cclPrompted,
    createdByUserId: seedPartnerId,
    createdAt: nowIso,
    submittedByUserId: seedPartnerId,
    submittedAt: nowIso,
    reviewedByUserId: seedReviewerId,
    reviewedAt: nowIso,
    changeNote: 'Initial approved firm-wide Client Care & Engagement Letter',
  });

  // 2. General Client Correspondence Letter (Active)
  const corrBytes = buildSeedGeneralCorrespondenceDocxBytes();
  const corrExtracted = await engine.extractPlaceholders(corrBytes);
  const corrPrompted: PromptedFieldDefinition[] = [
    {
      key: 'letterBody',
      label: 'Letter Body Paragraph',
      fieldType: 'text',
      required: true,
      defaultValue:
        'We write to provide an update on the progress of your matter and confirm the next steps agreed.',
    },
  ];
  const corrMappings = buildAutoMappingsForPlaceholders(
    corrExtracted.placeholders.map((p) => p.identifier),
    catalogue,
    {},
    corrPrompted,
  );
  const corrStored = await storage.putObject(ctx, {
    category: 'templates',
    objectId: 'TPL-SEED-CORR-V1',
    fileName: 'General-Client-Correspondence.docx',
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: corrBytes,
  });

  await repo.putTemplate(ctx, {
    id: 'TPL-SEED-CORR',
    tenantId: ctx.tenantId,
    code: 'CORR-GEN-01',
    name: 'General Client Correspondence Letter',
    description:
      'Formal letterhead template for client and party correspondence from a Matter or Client record.',
    category: 'Correspondence',
    tags: ['letter', 'correspondence', 'general'],
    outputDocumentType: 'letter',
    filenamePattern:
      '{{matter.reference}} - Letter to {{party.recipient.name}}',
    availabilityRules: {
      sourceContexts: ['matter', 'client'],
    },
    activeVersionId: 'TPL-SEED-CORR-V1',
    status: 'Active',
    createdByUserId: seedPartnerId,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await repo.putTemplateVersion(ctx, {
    id: 'TPL-SEED-CORR-V1',
    tenantId: ctx.tenantId,
    templateId: 'TPL-SEED-CORR',
    versionNumber: 1,
    engine: 'basic-merge',
    status: 'Active',
    storageProvider: corrStored.storageProvider,
    blobKey: corrStored.blobKey,
    fileName: 'General-Client-Correspondence.docx',
    fileSha256: corrStored.sha256,
    fileSizeBytes: corrStored.sizeBytes,
    scanStatus: 'clean',
    extractedPlaceholders: corrExtracted.placeholders,
    fieldMappings: corrMappings,
    promptedFields: corrPrompted,
    createdByUserId: seedPartnerId,
    createdAt: nowIso,
    submittedByUserId: seedPartnerId,
    submittedAt: nowIso,
    reviewedByUserId: seedReviewerId,
    reviewedAt: nowIso,
    changeNote: 'Approved general correspondence letterhead',
  });

  // 3. Attendance & File Note (Submitted — ready in Approval Queue)
  const attBytes = buildValidDocxArchive({
    headerText: '{{ firm.registeredName }} | File Attendance Note',
    footerText: 'Matter: {{ matter.reference }} | Author: {{ user.fullName }}',
    paragraphs: [
      {
        text: 'Attendance & File Note — {{ matter.reference }}',
        heading: 'Heading1',
        bold: true,
      },
      { text: 'Date: {{ date.today | date:"d MMMM yyyy" }}' },
      { text: 'Client: {{ client.name }}' },
      { text: 'Matter: {{ matter.title }}' },
      {
        text: 'Fee Earner: {{ feeEarner.fullName }} ({{ feeEarner.jobTitle }})',
      },
      {
        text: 'Summary of Attendance / Advice Given:',
        heading: 'Heading2',
        bold: true,
      },
      { text: '{{ prompted.attendanceSummary }}' },
    ],
  });
  const attExtracted = await engine.extractPlaceholders(attBytes);
  const attPrompted: PromptedFieldDefinition[] = [
    {
      key: 'attendanceSummary',
      label: 'Attendance Note Summary',
      fieldType: 'text',
      required: true,
      defaultValue: 'Attended client by telephone to review key milestones.',
    },
  ];
  const attMappings = buildAutoMappingsForPlaceholders(
    attExtracted.placeholders.map((p) => p.identifier),
    catalogue,
    {},
    attPrompted,
  );
  const attStored = await storage.putObject(ctx, {
    category: 'templates',
    objectId: 'TPL-SEED-ATT-V1',
    fileName: 'Matter-Attendance-Note.docx',
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: attBytes,
  });

  await repo.putTemplate(ctx, {
    id: 'TPL-SEED-ATT',
    tenantId: ctx.tenantId,
    code: 'ATT-NOTE-01',
    name: 'Matter File & Telephone Attendance Note',
    description:
      'Structured attendance note template for recording client meetings, calls, and advice on the file.',
    category: 'File Notes',
    tags: ['attendance-note', 'file-note'],
    outputDocumentType: 'attendance_note',
    filenamePattern: '{{matter.reference}} - Attendance Note - {{date.today}}',
    availabilityRules: {
      sourceContexts: ['matter', 'client'],
    },
    activeVersionId: null,
    status: 'Submitted',
    createdByUserId: seedSubmitterId,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await repo.putTemplateVersion(ctx, {
    id: 'TPL-SEED-ATT-V1',
    tenantId: ctx.tenantId,
    templateId: 'TPL-SEED-ATT',
    versionNumber: 1,
    engine: 'basic-merge',
    status: 'Submitted',
    storageProvider: attStored.storageProvider,
    blobKey: attStored.blobKey,
    fileName: 'Matter-Attendance-Note.docx',
    fileSha256: attStored.sha256,
    fileSizeBytes: attStored.sizeBytes,
    scanStatus: 'clean',
    extractedPlaceholders: attExtracted.placeholders,
    fieldMappings: attMappings,
    promptedFields: attPrompted,
    createdByUserId: seedSubmitterId,
    createdAt: nowIso,
    submittedByUserId: seedSubmitterId,
    submittedAt: nowIso,
    changeNote: 'Submitted for Risk & Compliance / Partner approval',
  });
}

export interface DocGenContextScope {
  readonly loadVisibleMatters?: boolean;
  readonly matterIds?: readonly string[];
  readonly organisationIds?: readonly string[];
  readonly personIds?: readonly string[];
}

export async function getInitializedDocGenContext(
  userId: string,
  session?: VerifiedEntraSessionPayload,
  scope?: DocGenContextScope,
): Promise<{
  store: DocGenCatalogueStoreView;
  ctx: TenantContext;
  user: Person;
  people: Person[];
  organisations: Organisation[];
  matters: Matter[];
  teams: Team[];
  config: TenantConfiguration;
  repo: TenantDocumentRepository;
  storage: DocumentStorageProvider;
}> {
  const { ctx, user } = await resolveTenantContextForStoreUser(
    null,
    userId,
    session,
  );
  const repo = getDocumentRepository();
  const [staffPeople, teams, config] = await Promise.all([
    getPartyRepository().listAllPeople<Person>(ctx, {
      employeesAndLeaversOnly: true,
    }),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    getEffectiveTenantConfig(ctx, repo),
  ]);
  const hasRestrictedAccess = hasPersonPermission(
    user,
    'matter:restricted:access',
    { allPeople: staffPeople, teams, config },
  );
  const scopedMatterIds = Array.from(
    new Set(
      (scope?.matterIds ?? []).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
    ),
  );
  const matters =
    scopedMatterIds.length > 0
      ? await getMatterRepository().listMattersByIds<Matter>(
          ctx,
          scopedMatterIds,
          { viewerId: user.id, includeRestricted: true },
        )
      : scope?.loadVisibleMatters
        ? await (async () => {
            // S2-04a Correction 13: Fetch at most 10 candidate sample matters ordered non-staff first,
            // verify barrier/access rules, and return only the single selected sample matter so client
            // & party hydration runs for at most one matter.
            const candidates = await getMatterRepository().listVisibleMatters<Matter>(
              ctx,
              {
                viewerId: user.id,
                hasRestrictedMatterAccess: hasRestrictedAccess,
                preferNonStaffFirst: true,
                limit: 10,
              },
            );
            if (candidates.length === 0) return [];
            const candidateBarrierCtx = await hydrateViewerBarrierContextForRecords(
              ctx,
              user.id,
              { matters: candidates },
            );
            const accessible = candidates.filter((m) =>
              canPersonAccessMatter(
                m,
                user.id,
                user,
                {
                  allPeople: staffPeople,
                  teams,
                  config,
                },
                candidateBarrierCtx,
              ),
            );
            const chosen =
              accessible.find((m) => !m.isStaffMatter) ?? accessible[0];
            return chosen ? [chosen] : [];
          })()
        : [];

  const staffIdSet = new Set(staffPeople.map((p) => p.id));
  const extraPersonIds = new Set<string>();
  const scopedOrgIds = new Set<string>();
  for (const id of scope?.personIds ?? []) {
    if (id?.trim() && !staffIdSet.has(id.trim())) extraPersonIds.add(id.trim());
  }
  for (const id of scope?.organisationIds ?? []) {
    if (id?.trim()) scopedOrgIds.add(id.trim());
  }
  for (const m of matters) {
    if (m.clientId?.trim()) {
      scopedOrgIds.add(m.clientId.trim());
      if (!staffIdSet.has(m.clientId.trim())) extraPersonIds.add(m.clientId.trim());
    }
    for (const party of m.parties ?? []) {
      if (party.entityType === 'organisation' && party.linkedRecordId?.trim()) {
        scopedOrgIds.add(party.linkedRecordId.trim());
      } else if (party.linkedRecordId?.trim()) {
        if (!staffIdSet.has(party.linkedRecordId.trim())) {
          extraPersonIds.add(party.linkedRecordId.trim());
        }
        if (party.entityType !== 'person') {
          scopedOrgIds.add(party.linkedRecordId.trim());
        }
      }
    }
  }

  const [extraPeople, organisations] = await Promise.all([
    extraPersonIds.size > 0
      ? getPartyRepository().listPeopleByIds<Person>(
          ctx,
          Array.from(extraPersonIds),
        )
      : Promise.resolve<Person[]>([]),
    scopedOrgIds.size > 0
      ? getPartyRepository().listOrganisationsByIds<Organisation>(
          ctx,
          Array.from(scopedOrgIds),
        )
      : Promise.resolve<Organisation[]>([]),
  ]);
  const people = [...staffPeople, ...extraPeople];
  const catalogueSnap = await getCatalogueRepository().getFullCatalogueAndConfigsSnapshot<
    DocGenFirmIdentity,
    ChoiceList,
    ChoiceValue,
    CustomFieldDefinition
  >(ctx, config);
  const defaultFirm: DocGenFirmIdentity = {
    name: config.displayName,
    shortName: config.displayName.replace(/\s+LLP$/i, '').trim() || config.displayName,
    offices: [],
  };
  const store: DocGenCatalogueStoreView = {
    isCleanDeployment: Boolean(catalogueSnap.firmProfile?.isCleanDeployment),
    firm: catalogueSnap.firmProfile?.firm ?? defaultFirm,
    values: catalogueSnap.values,
    customFields: catalogueSnap.customFields,
  };
  assertRuntimeStorageAllowedForActiveTenant(config);
  const storage = getDocumentStorage(config);

  await ensureSeedDocumentTemplates(ctx, store, people, repo, storage);

  return { store, ctx, user, people, organisations, matters, teams, config, repo, storage };
}

export interface DocumentGenerationSnapshotScopeOptions {
  readonly includeDocuments?: boolean;
  readonly entityScope?: {
    readonly entityType: 'matter' | 'organisation' | 'person';
    readonly entityId: string;
  };
}

export async function getDocumentGenerationSnapshotForUser(
  userId: string,
  session?: VerifiedEntraSessionPayload,
  options?: DocumentGenerationSnapshotScopeOptions,
): Promise<DocumentGenerationClientSnapshot | ActionDenied> {
  const { store, ctx, user, config, repo } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);
  const canViewTemplates = hasDocumentPermission(
    actor,
    'document_template:view',
    config,
  );
  const canViewDocuments = hasDocumentPermission(actor, 'document:view', config);
  if (!canViewTemplates && !canViewDocuments) {
    return buildActionDenied(
      'FORBIDDEN',
      'Permission "document:view" or "document_template:view" is required to view document generation metadata.',
    );
  }
  const userPermissions = resolveDocumentPermissions(actor, config);

  let serializableCatalogue: SerializableCatalogueField[] = [];
  if (canViewTemplates) {
    const fullCatalogue = buildFullCatalogueFromStoreCustomFields(
      store.customFields,
    );
    const readableFields = getReadableCatalogueFieldsForActor(
      actor,
      fullCatalogue,
      config,
    );
    serializableCatalogue = readableFields.map((f) => ({
      key: f.key,
      displayName: f.displayName,
      description: f.description,
      group: f.group,
      dataType: f.dataType,
      requiredPermission: f.requiredPermission,
      sinceVersion: f.sinceVersion,
      sampleValue: f.sampleValue,
    }));
  }

  const shouldLoadDocs =
    canViewDocuments && options?.includeDocuments !== false;
  const scopedEntityId = options?.entityScope?.entityId?.trim() ?? '';
  const [templates, versions, allDocs] = await Promise.all([
    canViewTemplates ? repo.listTemplates(ctx) : Promise.resolve([]),
    canViewTemplates ? repo.listAllTemplateVersions(ctx) : Promise.resolve([]),
    shouldLoadDocs
      ? options?.entityScope && scopedEntityId
        ? repo.listDocumentsForEntity(
            ctx,
            options.entityScope.entityType,
            scopedEntityId,
          )
        : repo.listDocuments(ctx)
      : Promise.resolve([]),
  ]);
  const allLinks =
    shouldLoadDocs && allDocs.length > 0
      ? await repo.listLinksForDocumentIds(
          ctx,
          allDocs.map((d) => d.id),
        )
      : [];
  const pendingApprovalsCount = canViewTemplates
    ? versions.filter((v) => v.status === 'Submitted').length
    : 0;

  let accessibleDocs: GeneratedDocumentRecord[] = [];
  let documentLinks: DocumentLinkRecord[] = [];
  if (shouldLoadDocs) {
    const referencedMatterIds = Array.from(
      new Set([
        ...allDocs
          .map((d) => d.primaryMatterId)
          .filter((id): id is string => Boolean(id)),
        ...allLinks
          .filter((l) => l.entityType === 'matter')
          .map((l) => l.entityId),
      ]),
    );
    const docIds = allDocs.map((d) => d.id);
    const untypedDocClientIds = Array.from(
      new Set(
        allDocs
          .flatMap((d) => [d.primaryClientId, d.recipientPartyId])
          .map((id) => id?.trim())
          .filter(Boolean) as string[],
      ),
    );
    const personIdsForBarrier = Array.from(
      new Set([
        ...untypedDocClientIds,
        ...allLinks
          .filter((l) => l.entityType === 'person')
          .map((l) => l.entityId),
      ]),
    );
    const organisationIdsForBarrier = Array.from(
      new Set([
        ...untypedDocClientIds,
        ...allLinks
          .filter((l) => l.entityType === 'organisation')
          .map((l) => l.entityId),
      ]),
    );
    const referencedEnquiryIds = Array.from(
      new Set([
        ...allDocs
          .map((d) => d.primaryEnquiryId)
          .filter((id): id is string => Boolean(id)),
        ...allLinks
          .filter((l) => l.entityType === 'enquiry')
          .map((l) => l.entityId),
      ]),
    );
    const accessibleEnquiryIds = new Set<string>();
    if (referencedEnquiryIds.length > 0) {
      const [staffPeople, teams] = await Promise.all([
        loadStaffPeople(ctx),
        getHrAndRbacRepository().listAllTeams<Team>(ctx),
      ]);
      const hasRestrictedMatterAccess = hasPersonPermission(
        user,
        'matter:restricted:access',
        {
          allPeople: staffPeople,
          teams,
          tokenRoles: ctx.actorRoles,
          tokenRolesActorId: actor.id,
          config,
        },
      );
      const intakeQuoteRepo = getIntakeQuoteRepository();
      const trimmedEnquiryIds = Array.from(
        new Set(referencedEnquiryIds.map((enqId) => enqId.trim()).filter(Boolean)),
      );
      const hiddenEnquiryIdSet = new Set(
        await intakeQuoteRepo.listHiddenEnquiryIds(ctx, actor.id, {
          ids: trimmedEnquiryIds,
          hasRestrictedMatterAccess,
        }),
      );
      for (const cleanEnqId of trimmedEnquiryIds) {
        if (!hiddenEnquiryIdSet.has(cleanEnqId)) {
          accessibleEnquiryIds.add(cleanEnqId);
        }
      }
    }
    const referencedMatters =
      referencedMatterIds.length > 0
        ? await getMatterRepository().listMattersByIds<Matter>(
            ctx,
            referencedMatterIds,
            { includeRestricted: true },
          )
        : [];
    const mattersById = new Map(
      referencedMatters.map((m) => [m.id, toMatterAccessSubject(m)!]),
    );
    const snapshotBarrierContext: ViewerBarrierContext =
      await hydrateViewerBarrierContextForRecords(ctx, actor.id, {
        matters: referencedMatters,
        documents: allDocs,
        documentLinks: allLinks,
        matterIds: referencedMatterIds,
        personIds: personIdsForBarrier,
        organisationIds: organisationIdsForBarrier,
        documentIds: docIds,
      });

    const linksByDocId = new Map<string, DocumentLinkRecord[]>();
    for (const link of allLinks) {
      const bucket = linksByDocId.get(link.documentId);
      if (bucket) {
        bucket.push(link);
      } else {
        linksByDocId.set(link.documentId, [link]);
      }
    }

    accessibleDocs = allDocs.filter((doc) => {
      const linkedMatters = [];
      const linkedClients: Array<{
        entityType: 'person' | 'organisation';
        entityId: string;
      }> = [];
      let missingReferencedMatter = false;
      let missingReferencedEnquiry = false;
      if (doc.primaryMatterId) {
        const m = mattersById.get(doc.primaryMatterId);
        if (!m) {
          missingReferencedMatter = true;
        } else {
          linkedMatters.push(m);
        }
      }
      if (
        doc.primaryEnquiryId &&
        !accessibleEnquiryIds.has(doc.primaryEnquiryId)
      ) {
        missingReferencedEnquiry = true;
      }
      for (const l of linksByDocId.get(doc.id) ?? []) {
        if (l.entityType === 'matter') {
          const m = mattersById.get(l.entityId);
          if (!m) {
            missingReferencedMatter = true;
          } else if (!linkedMatters.some((x) => x.id === m.id)) {
            linkedMatters.push(m);
          }
        } else if (l.entityType === 'enquiry') {
          if (!accessibleEnquiryIds.has(l.entityId)) {
            missingReferencedEnquiry = true;
          }
        } else if (
          l.entityType === 'person' ||
          l.entityType === 'organisation'
        ) {
          linkedClients.push({
            entityType: l.entityType,
            entityId: l.entityId,
          });
        }
      }
      if (missingReferencedMatter || missingReferencedEnquiry) {
        return false;
      }
      return canActorAccessGeneratedDocument(
        actor,
        doc,
        linkedMatters,
        config,
        snapshotBarrierContext,
        { linkedClients },
      );
    });

    const accessibleDocIds = new Set(accessibleDocs.map((d) => d.id));
    documentLinks = allLinks.filter((l) =>
      accessibleDocIds.has(l.documentId),
    );
  }

  let permittedTemplateIds: string[] = [];
  if (canViewTemplates) {
    const [snapshotPeople, snapshotTeams] = await Promise.all([
      loadStaffPeople(ctx),
      getHrAndRbacRepository().listAllTeams<Team>(ctx),
    ]);
    const actorPermSet = resolvePersonPermissionSet(user, {
      allPeople: snapshotPeople,
      teams: snapshotTeams,
      tokenRoles: ctx.actorRoles,
      tokenRolesActorId: user.id,
      config,
      context: ctx,
      mfaVerified: ctx.mfaVerified,
    });
    const actorHasMatterFeeTermsPermission =
      actorPermSet.permissions.has('matter:create') ||
      actorPermSet.permissions.has('matter:edit') ||
      actorPermSet.permissions.has('finance:view_matter');
    const versionById = new Map(versions.map((v) => [v.id, v]));
    permittedTemplateIds = templates
      .filter((t) => {
        const activeVer = t.activeVersionId
          ? versionById.get(t.activeVersionId)
          : null;
        return isTemplateAvailableInContext({
          template: t,
          version: activeVer,
          actor,
          config,
          sourceEntityType:
            t.availabilityRules.sourceContexts?.length === 1
              ? t.availabilityRules.sourceContexts[0]
              : undefined,
          actorHasMatterFeeTermsPermission,
        }).available;
      })
      .map((t) => t.id);
  }

  return {
    config: config.documentGeneration,
    actor,
    userPermissions,
    permittedTemplateIds,
    readableCatalogueFields: serializableCatalogue,
    templates,
    versions,
    pendingApprovalsCount,
    documents: accessibleDocs,
    documentLinks,
  };
}

async function appendDocGenAuditInTransaction(
  ctx: TenantContext,
  entry: {
    recordType: 'matter' | 'organisation' | 'person';
    recordId: string;
    action: 'create' | 'update' | 'delete';
    field: string;
    oldValue: string | null;
    newValue: string | null;
    byId: string;
  },
): Promise<void> {
  await appendTenantAuditEntries(ctx, [
    {
      recordType: entry.recordType,
      recordId: entry.recordId,
      action: entry.action === 'delete' ? 'update' : entry.action,
      field: entry.field,
      oldValue: entry.oldValue,
      newValue: entry.newValue,
      byId: entry.byId,
      at: new Date().toISOString(),
    },
  ]);
}

export async function uploadTemplateDraftService(
  input: {
    templateId?: string;
    code: string;
    name: string;
    description: string;
    category: string;
    tags?: string[];
    outputDocumentType: string;
    filenamePattern: string;
    availabilityRules: TemplateAvailabilityRules;
    fileName: string;
    docxBase64: string;
    fieldMappings?: Record<string, TemplatePlaceholderMapping>;
    promptedFields?: PromptedFieldDefinition[];
    changeNote?: string;
  },
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { store, ctx, user, config, repo, storage } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);
  const engine = new BasicMergeEngine({
    maxTemplateSizeMb: config.documentGeneration.maxTemplateSizeMb,
  });

  const buf = Buffer.from(input.docxBase64, 'base64');
  const docxBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  return createOrUploadDraftTemplateVersion({
    ctx,
    repo,
    storage,
    engine,
    catalogue,
    actor,
    config,
    input: {
      templateId: input.templateId,
      code: input.code,
      name: input.name,
      description: input.description,
      category: input.category,
      tags: input.tags,
      outputDocumentType: input.outputDocumentType,
      filenamePattern: input.filenamePattern,
      availabilityRules: input.availabilityRules,
      fileName: input.fileName,
      docxBytes,
      fieldMappings: input.fieldMappings,
      promptedFields: input.promptedFields,
      changeNote: input.changeNote,
    },
    onBeforeCommitInTx: async (_tx, result) => {
      await appendDocGenAuditInTransaction(ctx, {
        recordType: 'matter',
        recordId: result.template.id,
        action: 'create',
        field: `Document Template Draft Uploaded (${result.template.code} v${result.version.versionNumber})`,
        oldValue: null,
        newValue: `${result.template.name} · ${result.version.extractedPlaceholders.length} placeholders (${result.unmappedPlaceholders.length} unmapped)`,
        byId: user.id,
      });
    },
  });
}

export async function updateTemplateDraftService(
  input: {
    versionId: string;
    fieldMappings: Record<string, TemplatePlaceholderMapping>;
    promptedFields: PromptedFieldDefinition[];
    templateMetadata?: Partial<
      Pick<
        DocumentTemplateRecord,
        | 'name'
        | 'description'
        | 'category'
        | 'tags'
        | 'outputDocumentType'
        | 'filenamePattern'
        | 'availabilityRules'
      >
    >;
    changeNote?: string;
  },
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { store, ctx, user, config, repo } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);

  return updateDraftTemplateVersion({
    ctx,
    repo,
    catalogue,
    actor,
    config,
    versionId: input.versionId,
    fieldMappings: input.fieldMappings,
    promptedFields: input.promptedFields,
    templateMetadata: input.templateMetadata,
    changeNote: input.changeNote,
  });
}

export async function submitTemplateVersionService(
  versionId: string,
  changeNote: string | undefined,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { store, ctx, user, config, repo } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);

  return repo.withTenantTransaction(ctx, async () => {
    const result = await submitTemplateVersionForApproval({
      ctx,
      repo,
      catalogue,
      actor,
      config,
      versionId,
      changeNote,
    });

    const activatedDirectly = result.version.status === 'Active';
    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: result.template.id,
      action: 'update',
      field: activatedDirectly
        ? `Document Template Activated (approval not required) (${result.template.code} v${result.version.versionNumber})`
        : `Document Template Submitted for Approval (${result.template.code} v${result.version.versionNumber})`,
      oldValue: 'Draft',
      newValue: result.version.status,
      byId: user.id,
    });

    return result;
  });
}

export async function approveTemplateVersionService(
  versionId: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { ctx, user, config, repo } = await getInitializedDocGenContext(
    userId,
    session,
  );
  const actor = buildDocumentActorFromPerson(user, ctx);

  return repo.withTenantTransaction(ctx, async () => {
    const result = await approveTemplateVersion({
      ctx,
      repo,
      actor,
      config,
      versionId,
    });

    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: result.template.id,
      action: 'update',
      field: `Document Template Approved (${result.template.code} v${result.version.versionNumber})`,
      oldValue: 'Submitted',
      newValue: 'Active',
      byId: user.id,
    });

    return result;
  });
}

export async function rejectTemplateVersionService(
  versionId: string,
  rejectionReason: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { ctx, user, config, repo } = await getInitializedDocGenContext(
    userId,
    session,
  );
  const actor = buildDocumentActorFromPerson(user, ctx);

  return repo.withTenantTransaction(ctx, async () => {
    const result = await rejectTemplateVersion({
      ctx,
      repo,
      actor,
      config,
      versionId,
      rejectionReason,
    });

    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: result.template.id,
      action: 'update',
      field: `Document Template Rejected (${result.template.code} v${result.version.versionNumber})`,
      oldValue: 'Submitted',
      newValue: `Rejected: ${rejectionReason}`,
      byId: user.id,
    });

    return result;
  });
}

export async function retireTemplateService(
  templateId: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { ctx, user, config, repo } = await getInitializedDocGenContext(
    userId,
    session,
  );
  const actor = buildDocumentActorFromPerson(user, ctx);

  return repo.withTenantTransaction(ctx, async () => {
    const result = await retireTemplate({
      ctx,
      repo,
      actor,
      config,
      templateId,
    });

    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: result.id,
      action: 'update',
      field: `Document Template Retired (${result.code})`,
      oldValue: 'Active',
      newValue: 'Retired',
      byId: user.id,
    });

    return result;
  });
}

export async function rollbackTemplateVersionService(
  templateId: string,
  targetVersionId: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { ctx, user, config, repo } = await getInitializedDocGenContext(
    userId,
    session,
  );
  const actor = buildDocumentActorFromPerson(user, ctx);

  return repo.withTenantTransaction(ctx, async () => {
    const result = await rollbackTemplateToVersion({
      ctx,
      repo,
      actor,
      config,
      templateId,
      targetVersionId,
    });

    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: result.template.id,
      action: 'update',
      field: `Document Template Rolled Back (${result.template.code} -> v${result.activeVersion.versionNumber})`,
      oldValue: null,
      newValue: `Active v${result.activeVersion.versionNumber}`,
      byId: user.id,
    });

    return result;
  });
}

export async function exportTemplatePackageService(
  templateId: string,
  versionId: string | undefined,
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<TemplatePackageManifest> {
  const { ctx, user, config, repo, storage } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);

  return exportTemplatePackage({
    ctx,
    repo,
    storage,
    actor,
    config,
    templateId,
    versionId,
  });
}

export async function importTemplatePackageService(
  pkg: TemplatePackageManifest,
  userId: string,
  session?: VerifiedEntraSessionPayload,
) {
  const { store, ctx, user, config, repo, storage } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);
  const engine = new BasicMergeEngine({
    maxTemplateSizeMb: config.documentGeneration.maxTemplateSizeMb,
  });

  return importTemplatePackage({
    ctx,
    repo,
    storage,
    engine,
    catalogue,
    actor,
    config,
    pkg,
    onBeforeCommitInTx: async (_tx, result) => {
      await appendDocGenAuditInTransaction(ctx, {
        recordType: 'matter',
        recordId: result.template.id,
        action: 'create',
        field: `Template Package Imported as Draft (${result.template.code} v${result.version.versionNumber})`,
        oldValue: null,
        newValue: result.template.name,
        byId: user.id,
      });
    },
  });
}

export async function previewTemplateService(
  input: {
    versionId: string;
    matterId?: string | null;
    organisationId?: string | null;
    personId?: string | null;
    recipientPartyId?: string | null;
    promptedValues?: Record<string, unknown>;
    outputFormat?: DocumentOutputFormat;
  },
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<{
  fileBase64: string;
  fileName: string;
  mimeType: string;
  missingRequiredFields: string[];
}> {
  const { store, ctx, user, people, organisations, matters, teams, config, repo, storage } =
    await getInitializedDocGenContext(userId, session, {
      loadVisibleMatters: !input.matterId,
      matterIds: input.matterId ? [input.matterId] : [],
      organisationIds: input.organisationId ? [input.organisationId] : [],
      personIds: [input.personId, input.recipientPartyId].filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
    });
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);
  const engine = new BasicMergeEngine();
  const pdfConverter = selectDocumentPdfConverter(config, {
    converterUrl: process.env.DOC_CONVERTER_URL,
  });
  const previewPersonIds = [input.personId, input.recipientPartyId].filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  const previewOrgIds = input.organisationId?.trim()
    ? [input.organisationId.trim()]
    : [];
  const previewBarrierContext = await hydrateViewerBarrierContextForRecords(
    ctx,
    user.id,
    {
      matters,
      personIds: previewPersonIds,
      organisationIds: previewOrgIds,
    },
  );

  const accessibleMatters = matters.filter((m) =>
    canPersonAccessMatter(
      m,
      user.id,
      user,
      {
        allPeople: people,
        teams,
        config,
      },
      previewBarrierContext,
    ),
  );
  if (input.matterId) {
    const requestedMatter = accessibleMatters.find(
      (m) => m.id === input.matterId,
    );
    if (!requestedMatter) {
      throw new Error('Matter not found or restricted.');
    }
  }
  const matter = input.matterId
    ? accessibleMatters.find((m) => m.id === input.matterId)
    : accessibleMatters.find((m) => !m.isStaffMatter) ?? accessibleMatters[0];
  const organisation = input.organisationId
    ? organisations.find((o) => o.id === input.organisationId)
    : undefined;
  const person = input.personId
    ? people.find((p) => p.id === input.personId)
    : undefined;

  const permSetForFeeTerms = resolvePersonPermissionSet(user, {
    allPeople: people,
    teams,
    tokenRoles: ctx.actorRoles,
    tokenRolesActorId: user.id,
    config,
    context: ctx,
    mfaVerified: ctx.mfaVerified,
  });
  const actorHasMatterFeeTermsPermission =
    permSetForFeeTerms.permissions.has('matter:create') ||
    permSetForFeeTerms.permissions.has('matter:edit') ||
    permSetForFeeTerms.permissions.has('finance:view_matter');
  let matterForResolution = matter;
  if (matter && actorHasMatterFeeTermsPermission) {
    const { getEstimateRevisionRepository } = await import('@/platform/tenantRuntime');
    const { resolveEffectiveMatterFeeTerms } = await import('./estimateRevisionServices');
    const activeMap = await getEstimateRevisionRepository().getActiveRevisionsForMatterIds(
      ctx,
      [matter.id],
    );
    const activeRev = activeMap.get(matter.id) ?? null;
    const eff = resolveEffectiveMatterFeeTerms(matter, activeRev);
    matterForResolution = {
      ...matter,
      feeEstimateGbp: eff.feeEstimateGbp,
      agreedFeeCapGbp: eff.agreedFeeCapGbp,
    };
  }
  const resolutionContext = buildFieldResolutionContextForRecord({
    tenantId: ctx.tenantId,
    matter: matterForResolution,
    organisation,
    person,
    currentUser: user,
    recipientPartyId: input.recipientPartyId,
    promptedValues: input.promptedValues,
    people,
    organisations,
    values: store.values,
    firm: {
      name: store.firm.shortName,
      legalName: store.firm.name,
      email: config.firm?.contactEmail || config.branding.contactEmail || '',
      website: config.firm?.website || config.branding.website || '',
    },
  });

  const res = await previewTemplateVersion({
    ctx,
    repo,
    storage,
    engine,
    pdfConverter,
    catalogue,
    actor,
    config,
    versionId: input.versionId,
    resolutionContext,
    barrierContext: previewBarrierContext,
    matterAccessSubject: matter ? toMatterAccessSubject(matter) : null,
    clientTarget:
      input.organisationId?.trim()
        ? { targetType: 'organisation', targetId: input.organisationId.trim() }
        : input.personId?.trim()
          ? { targetType: 'person', targetId: input.personId.trim() }
          : null,
    outputFormat: input.outputFormat,
    sourceEntityType: matter ? 'matter' : 'client',
    actorHasMatterFeeTermsPermission,
  });

  return {
    fileBase64: Buffer.from(res.outputBytes).toString('base64'),
    fileName: res.fileName,
    mimeType: res.mimeType,
    missingRequiredFields: res.missingRequiredFields,
  };
}

export async function generateDocumentService(
  input: {
    templateId: string;
    sourceEntityType: 'matter' | 'client';
    matterId?: string | null;
    organisationId?: string | null;
    personId?: string | null;
    recipientPartyId?: string | null;
    recipientPartyEntityType?: 'organisation' | 'person' | null;
    promptedValues?: Record<string, unknown>;
    outputFormat?: DocumentOutputFormat;
  },
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<{
  status:
    | 'generated'
    | 'blocked_missing_required'
    | 'converter_busy'
    | 'converter_failed';
  document?: GeneratedDocumentRecord;
  downloadToken?: ScopedDownloadToken;
  fileBase64?: string;
  missingRequiredFields: string[];
  errorCode?: PdfConverterErrorCode;
  message?: string;
}> {
  const { store, ctx, user, people, organisations, matters, teams, config, repo, storage } =
    await getInitializedDocGenContext(userId, session, {
      matterIds: input.matterId ? [input.matterId] : [],
      organisationIds: [
        input.organisationId,
        input.recipientPartyEntityType === 'organisation'
          ? input.recipientPartyId
          : null,
      ].filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
      personIds: [input.personId, input.recipientPartyId].filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
    });
  const actor = buildDocumentActorFromPerson(user, ctx);
  const catalogue = buildFullCatalogueFromStoreCustomFields(store.customFields);
  const engine = new BasicMergeEngine();
  const pdfConverter = selectDocumentPdfConverter(config, {
    converterUrl: process.env.DOC_CONVERTER_URL,
  });

  const matter = input.matterId
    ? matters.find((m) => m.id === input.matterId)
    : null;
  const organisation = input.organisationId
    ? organisations.find((o) => o.id === input.organisationId)
    : matter?.clientId
      ? organisations.find((o) => o.id === matter.clientId)
      : null;
  const person = input.personId
    ? people.find((p) => p.id === input.personId)
    : matter?.clientId
      ? people.find((p) => p.id === matter.clientId)
      : null;

  const primaryClientId = organisation?.id ?? person?.id ?? null;
  const primaryClientEntityType: 'organisation' | 'person' | null = organisation
    ? 'organisation'
    : person
      ? 'person'
      : null;

  const practiceAreaLabel = matter?.practiceAreaId
    ? (store.values.find((v) => v.id === matter.practiceAreaId)?.label ??
      matter.practiceAreaId)
    : null;
  const matterTypeLabel = matter?.workTypeSubcategoryId
    ? (store.values.find((v) => v.id === matter.workTypeSubcategoryId)?.label ??
      matter.workTypeSubcategoryId)
    : null;
  const userTeam = teams.find(
    (t) => t.memberIds.includes(user.id) || t.leadIds.includes(user.id),
  );

  const permSetForFeeTerms = resolvePersonPermissionSet(user, {
    allPeople: people,
    teams,
    tokenRoles: ctx.actorRoles,
    tokenRolesActorId: user.id,
    config,
    context: ctx,
    mfaVerified: ctx.mfaVerified,
  });
  const actorHasMatterFeeTermsPermission =
    permSetForFeeTerms.permissions.has('matter:create') ||
    permSetForFeeTerms.permissions.has('matter:edit') ||
    permSetForFeeTerms.permissions.has('finance:view_matter');
  let matterForResolution = matter;
  if (matter && actorHasMatterFeeTermsPermission) {
    const { getEstimateRevisionRepository } = await import('@/platform/tenantRuntime');
    const { resolveEffectiveMatterFeeTerms } = await import('./estimateRevisionServices');
    const activeMap = await getEstimateRevisionRepository().getActiveRevisionsForMatterIds(
      ctx,
      [matter.id],
    );
    const activeRev = activeMap.get(matter.id) ?? null;
    const eff = resolveEffectiveMatterFeeTerms(matter, activeRev);
    matterForResolution = {
      ...matter,
      feeEstimateGbp: eff.feeEstimateGbp,
      agreedFeeCapGbp: eff.agreedFeeCapGbp,
    };
  }
  const resolutionContext = buildFieldResolutionContextForRecord({
    tenantId: ctx.tenantId,
    matter: matterForResolution,
    organisation,
    person,
    currentUser: user,
    recipientPartyId: input.recipientPartyId,
    promptedValues: input.promptedValues,
    people,
    organisations,
    values: store.values,
    firm: {
      name: store.firm.shortName,
      legalName: store.firm.name,
      email: config.firm?.contactEmail || config.branding.contactEmail || '',
      website: config.firm?.website || config.branding.website || '',
    },
  });

  const genPersonIds = Array.from(
    new Set(
      [
        primaryClientEntityType === 'person' ? primaryClientId : null,
        input.personId,
        input.recipientPartyId,
      ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0),
    ),
  );
  const genOrgIds = Array.from(
    new Set(
      [
        primaryClientEntityType === 'organisation' ? primaryClientId : null,
        input.organisationId,
        input.recipientPartyId && input.recipientPartyEntityType === 'organisation'
          ? input.recipientPartyId
          : null,
      ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0),
    ),
  );
  const generateBarrierContext = await hydrateViewerBarrierContextForRecords(
    ctx,
    user.id,
    {
      matters: matter ? [matter] : [],
      personIds: [
        ...genPersonIds,
        ...(input.recipientPartyId?.trim() ? [input.recipientPartyId.trim()] : []),
        ...(primaryClientId?.trim() ? [primaryClientId.trim()] : []),
      ],
      organisationIds: [
        ...genOrgIds,
        ...(input.recipientPartyId?.trim() ? [input.recipientPartyId.trim()] : []),
        ...(primaryClientId?.trim() ? [primaryClientId.trim()] : []),
      ],
    },
  );

  let res;
  try {
    res = await repo.withTenantTransaction(ctx, async () => {
      const generated = await generateDocumentFromTemplate({
        ctx,
        repo,
        storage,
        engine,
        pdfConverter,
        catalogue,
        actor,
        config,
        templateId: input.templateId,
        sourceEntityType: input.sourceEntityType,
        matterAccessSubject: matter ? toMatterAccessSubject(matter) : null,
        primaryClientId,
        primaryClientEntityType,
        recipientPartyId: input.recipientPartyId ?? primaryClientId,
        recipientPartyEntityType:
          input.recipientPartyEntityType ?? primaryClientEntityType,
        practiceAreaId: practiceAreaLabel,
        matterTypeId: matterTypeLabel,
        teamId: userTeam?.name ?? null,
        outputFormat: input.outputFormat,
        actorHasMatterFeeTermsPermission,
        resolutionContext,
        barrierContext: generateBarrierContext,
      });

      if (generated.status === 'generated' && generated.document) {
        await appendDocGenAuditInTransaction(ctx, {
          recordType: matter
            ? 'matter'
            : organisation
              ? 'organisation'
              : 'person',
          recordId: matter?.id ?? primaryClientId ?? generated.document.id,
          action: 'create',
          field: `Document Generated (${generated.document.templateName} v${generated.document.templateVersionNumber})`,
          oldValue: null,
          newValue: `${generated.document.fileName} (${generated.document.outputFormat.toUpperCase()})`,
          byId: user.id,
        });

        if (
          matter &&
          generated.document.documentType === CLIENT_CARE_DOCUMENT_TYPE &&
          canPersonAccessMatter(
            matter,
            user.id,
            user,
            {
              allPeople: people,
              teams,
            },
            generateBarrierContext,
          ) &&
          hasPersonPermission(user, 'matter:edit', {
            allPeople: people,
            teams,
          })
        ) {
          const draftedRes =
            await getMatterRepository().markEngagementLetterDraftedIfEligible<Matter>(
              ctx,
              { matterId: matter.id, updatedById: user.id },
            );
          if (draftedRes.updated) {
            await appendDocGenAuditInTransaction(ctx, {
              recordType: 'matter',
              recordId: matter.id,
              action: 'update',
              field: 'Engagement letter status',
              oldValue: draftedRes.previousStatus || null,
              newValue: 'Drafted',
              byId: user.id,
            });
          }
        }
      }

      return generated;
    });
  } catch (err) {
    if (err instanceof PdfConverterError) {
      if (err.code === 'PDF_CONVERTER_BUSY') {
        return {
          status: 'converter_busy',
          errorCode: err.code,
          message: PDF_CONVERTER_BUSY_USER_MESSAGE,
          missingRequiredFields: [],
        };
      }
      return {
        status: 'converter_failed',
        errorCode: err.code,
        message: formatPdfConverterUserMessage(err.code),
        missingRequiredFields: [],
      };
    }
    throw err;
  }

  return {
    status: res.status,
    document: res.document,
    downloadToken: res.downloadToken,
    fileBase64: res.outputBytes
      ? Buffer.from(res.outputBytes).toString('base64')
      : undefined,
    missingRequiredFields: res.missingRequiredFields,
  };
}

export async function downloadGeneratedDocumentService(
  documentId: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<{
  fileBase64: string;
  fileName: string;
  mimeType: string;
  downloadToken: ScopedDownloadToken;
}> {
  const { ctx, user, config, repo, storage } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);

  const doc = await repo.getDocumentById(ctx, documentId, {
    includeRestricted: true, // Reason: doc download/context access evaluator inspects `doc.primaryMatterId` and links before enforcing barrier checks.
  });
  if (!doc || doc.isDeleted) {
    throw new Error('DOCUMENT_NOT_FOUND: Document not found.');
  }

  const docLinks = await repo.listLinksForDocument(ctx, doc.id);
  const linkedMatterIds = Array.from(
    new Set([
      ...(doc.primaryMatterId ? [doc.primaryMatterId] : []),
      ...docLinks
        .filter((link) => link.entityType === 'matter')
        .map((link) => link.entityId),
    ]),
  );
  const untypedDocClientIds = Array.from(
    new Set(
      [doc.primaryClientId, doc.recipientPartyId]
        .map((x) => x?.trim())
        .filter(Boolean) as string[],
    ),
  );
  const linkedClients = docLinks
    .filter(
      (link): link is DocumentLinkRecord & {
        entityType: 'person' | 'organisation';
      } => link.entityType === 'person' || link.entityType === 'organisation',
    )
    .map((link) => ({
      entityType: link.entityType,
      entityId: link.entityId,
    }));
  const personIdsForBarrier = Array.from(
    new Set([
      ...untypedDocClientIds,
      ...linkedClients
        .filter((c) => c.entityType === 'person')
        .map((c) => c.entityId),
    ]),
  );
  const organisationIdsForBarrier = Array.from(
    new Set([
      ...untypedDocClientIds,
      ...linkedClients
        .filter((c) => c.entityType === 'organisation')
        .map((c) => c.entityId),
    ]),
  );
  const referencedMatters =
    linkedMatterIds.length > 0
      ? await getMatterRepository().listMattersByIds<Matter>(
          ctx,
          linkedMatterIds,
          { includeRestricted: true },
        )
      : [];
  const referencedMattersById = new Map(referencedMatters.map((m) => [m.id, m]));
  if (linkedMatterIds.some((id) => !referencedMattersById.has(id))) {
    throw new Error(
      'DOCUMENT_ACCESS_DENIED: You do not have permission to view or download this document.',
    );
  }

  const linkedMatters = [];
  if (doc.primaryMatterId) {
    const m = referencedMattersById.get(doc.primaryMatterId);
    if (m) linkedMatters.push(toMatterAccessSubject(m)!);
  }
  for (const link of docLinks) {
    if (link.entityType === 'matter') {
      const m = referencedMattersById.get(link.entityId);
      if (m && !linkedMatters.some((x) => x.id === m.id)) {
        linkedMatters.push(toMatterAccessSubject(m)!);
      }
    }
  }

  const downloadBarrierContext = await hydrateViewerBarrierContextForRecords(
    ctx,
    actor.id,
    {
      matters: referencedMatters,
      documents: [doc],
      documentLinks: docLinks,
      matterIds: linkedMatterIds,
      documentIds: [doc.id],
      personIds: personIdsForBarrier,
      organisationIds: organisationIdsForBarrier,
    },
  );

  const referencedEnquiryIds = Array.from(
    new Set([
      ...(doc.primaryEnquiryId ? [doc.primaryEnquiryId] : []),
      ...docLinks
        .filter((link) => link.entityType === 'enquiry')
        .map((link) => link.entityId),
    ]),
  );
  if (referencedEnquiryIds.length > 0) {
    const hasRestrictedMatterAccess = await hasPersonPermission(
      user,
      'matter:restricted:access',
    );
    const intakeQuoteRepo = getIntakeQuoteRepository();
    const hiddenEnquiryIds = await intakeQuoteRepo.listHiddenEnquiryIds(
      ctx,
      actor.id,
      {
        ids: referencedEnquiryIds,
        hasRestrictedMatterAccess,
      },
    );
    if (hiddenEnquiryIds.length > 0) {
      throw new Error(
        'DOCUMENT_ACCESS_DENIED: You do not have permission to view or download this document.',
      );
    }
  }

  if (
    !canActorAccessGeneratedDocument(
      actor,
      doc,
      linkedMatters,
      config,
      downloadBarrierContext,
      { linkedClients },
    )
  ) {
    throw new Error(
      'DOCUMENT_ACCESS_DENIED: You do not have permission to view or download this document.',
    );
  }

  const downloadToken = await storage.issueScopedDownloadToken(ctx, {
    blobKey: doc.storageKey,
    fileName: doc.fileName,
    documentId: doc.id,
  });
  const bytes = await storage.getObjectBytes(ctx, {
    blobKey: doc.storageKey,
  });

  return {
    fileBase64: Buffer.from(bytes).toString('base64'),
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    downloadToken,
  };
}

export async function deleteGeneratedDocumentService(
  documentId: string,
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<GeneratedDocumentRecord> {
  const { ctx, user, config, repo, storage } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);

  // R968: All DB reads (FOR UPDATE + barriers), soft-delete write, and audit entry run inside ONE TX before storage deletion post-commit.
  return deleteGeneratedDocument({
    ctx,
    repo,
    storage,
    actor,
    config,
    documentId,
    resolveAccessAndBarriersInTx: async (_tx, existingDoc, existingLinks) => {
      const referencedMatterIds = Array.from(
        new Set([
          ...(existingDoc.primaryMatterId ? [existingDoc.primaryMatterId] : []),
          ...existingLinks
            .filter((l) => l.entityType === 'matter')
            .map((l) => l.entityId),
        ]),
      );
      const referencedMatters =
        referencedMatterIds.length > 0
          ? await getMatterRepository().listMattersByIds<Matter>(
              ctx,
              referencedMatterIds,
              { includeRestricted: true },
            )
          : [];
      const untypedDelClients = Array.from(
        new Set(
          [existingDoc.primaryClientId, existingDoc.recipientPartyId]
            .map((x) => x?.trim())
            .filter(Boolean) as string[],
        ),
      );
      const delPersonIds = Array.from(
        new Set([
          ...untypedDelClients,
          ...existingLinks
            .filter((l) => l.entityType === 'person')
            .map((l) => l.entityId),
        ]),
      );
      const delOrgIds = Array.from(
        new Set([
          ...untypedDelClients,
          ...existingLinks
            .filter((l) => l.entityType === 'organisation')
            .map((l) => l.entityId),
        ]),
      );
      const barrierContext = await hydrateViewerBarrierContextForRecords(
        ctx,
        actor.id,
        {
          matters: referencedMatters,
          documents: [existingDoc],
          documentLinks: [...existingLinks],
          matterIds: referencedMatterIds,
          documentIds: [existingDoc.id],
          personIds: delPersonIds,
          organisationIds: delOrgIds,
        },
      );
      return {
        barrierContext,
        resolveMatterSubject: (matterId) => {
          const m = referencedMatters.find((x) => x.id === matterId);
          return m ? toMatterAccessSubject(m) : null;
        },
      };
    },
    onBeforeCommitInTx: async (_tx, deleted) => {
      await appendDocGenAuditInTransaction(ctx, {
        recordType: deleted.primaryMatterId ? 'matter' : 'organisation',
        recordId: deleted.primaryMatterId ?? deleted.primaryClientId ?? deleted.id,
        action: 'delete',
        field: 'Generated Document Deleted',
        oldValue: deleted.fileName,
        newValue: 'Deleted',
        byId: user.id,
      });
    },
  });
}

export interface EnrichedTemplateUsageReportResult
  extends TemplateUsageReportResult {
  userDisplayNamesById: Record<string, string>;
  csvContent: string;
}

export async function getTemplateUsageReportService(
  filter: TemplateUsageReportFilter = {},
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<EnrichedTemplateUsageReportResult> {
  const { ctx, user, people, config, repo } =
    await getInitializedDocGenContext(userId, session);
  const actor = buildDocumentActorFromPerson(user, ctx);

  const report = await queryTemplateUsageReport({
    ctx,
    repo,
    actor,
    config,
    filter,
  });

  const userDisplayNamesById: Record<string, string> = {};
  if (report.userLevelDetailPermitted && report.byUser) {
    const knownPeopleIds = new Set(people.map((p) => p.id));
    const missingUserIds = report.byUser
      .map((u) => u.userId)
      .filter((id) => Boolean(id) && !knownPeopleIds.has(id));
    const extraPeople =
      missingUserIds.length > 0
        ? await getPartyRepository().listPeopleByIds<Person>(ctx, missingUserIds)
        : [];
    const lookupPeople = [...people, ...extraPeople];
    for (const u of report.byUser) {
      const found = lookupPeople.find((p) => p.id === u.userId);
      userDisplayNamesById[u.userId] = found
        ? `${found.firstName} ${found.surname}`.trim() || found.id
        : u.userId;
    }
  }

  const csvContent = exportTemplateUsageReportCsv(
    report,
    report.userLevelDetailPermitted,
  );

  return {
    ...report,
    userDisplayNamesById,
    csvContent,
  };
}

export async function updateDocumentGenerationConfigService(
  patch: Partial<DocumentGenerationConfig>,
  userId: string,
  session?: VerifiedEntraSessionPayload,
): Promise<DocumentGenerationConfig> {
  const { ctx, user, people, teams, config, repo } =
    await getInitializedDocGenContext(userId, session);
  if (ctx.mfaVerified !== true) {
    throw new Error(
      'MFA_REQUIRED: Multi-factor authentication is required to change document generation settings.',
    );
  }
  const actor = buildDocumentActorFromPerson(user, ctx);

  const isSecuritySensitivePatch =
    patch.permissions !== undefined ||
    patch.approval?.requireApproval !== undefined ||
    patch.approval?.allowSelfApproval !== undefined;
  const personPermOptions = {
    allPeople: people,
    teams,
    config,
    context: ctx,
    mfaVerified: ctx.mfaVerified,
    enforceMfa: true,
  };
  const canUpdateConfig = isSecuritySensitivePatch
    ? hasPersonPermission(user, 'rbac:manage_config', personPermOptions) ||
      hasPersonPermission(user, 'admin:access', personPermOptions)
    : hasDocumentPermission(actor, 'document_template:build', config) ||
      hasPersonPermission(user, 'rbac:manage_config', personPermOptions);

  if (!canUpdateConfig) {
    throw new Error(
      isSecuritySensitivePatch
        ? 'DOCUMENT_PERMISSION_DENIED: Updating RBAC or approval security settings requires "rbac:manage_config".'
        : 'DOCUMENT_PERMISSION_DENIED: Updating document generation settings requires "document_template:build".',
    );
  }

  const merged: DocumentGenerationConfig = {
    ...config.documentGeneration,
    ...patch,
    approval: {
      ...config.documentGeneration.approval,
      ...(patch.approval ?? {}),
    },
    usage: {
      ...config.documentGeneration.usage,
      ...(patch.usage ?? {}),
    },
    permissions: {
      roleDefaults: {
        ...(config.documentGeneration.permissions?.roleDefaults ?? {}),
        ...(patch.permissions?.roleDefaults ?? {}),
      },
    },
    customDocumentTypes:
      patch.customDocumentTypes ??
      config.documentGeneration.customDocumentTypes,
  };

  const validated = DocumentGenerationConfigSchema.parse(
    merged,
  ) as DocumentGenerationConfig;

  const storageCheck = validateRuntimeDocumentStorageProvider({
    environment: config.environment,
    configuredStorageProvider: validated.storageProvider,
    envStorageProvider: process.env.PLATFORM_DOCUMENT_STORAGE_PROVIDER,
  });
  if (!storageCheck.ok) {
    const err = new Error(storageCheck.message) as Error & { code?: string };
    err.code = storageCheck.code;
    throw err;
  }

  await repo.withTenantTransaction(ctx, async () => {
    await repo.putDocumentGenerationTenantConfig(ctx, validated, user.id);
    await appendDocGenAuditInTransaction(ctx, {
      recordType: 'matter',
      recordId: 'FIRM-DOCGEN-CONFIG',
      action: 'update',
      field: 'Document Generation Configuration Updated',
      oldValue: null,
      newValue: `Storage: ${validated.storageProvider}, Default Format: ${validated.defaultOutputFormat}, Self-Approval: ${validated.approval.allowSelfApproval}`,
      byId: user.id,
    });
  });

  return validated;
}
