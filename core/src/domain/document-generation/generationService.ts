/**
 * Document Generation & Preview Orchestration Service
 * (`core/src/domain/document-generation/generationService.ts`).
 *
 * Rules enforced (Standard Section 8, 14 & Functional Scope):
 * 1. Generation requires `document:generate` (and `finance:view` if the template uses Financial merge fields).
 * 2. Enforces record-level access (`canActorAccessMatterRecord`) before previewing or generating.
 * 3. Evaluates template availability rules (`sourceContexts`, `practiceAreaKeys`, `matterTypeKeys`,
 *    `clientTypes`, `allowedRoleKeys`).
 * 4. Blocks generation if any required field is empty, returning the exact missing field keys and
 *    recording a `'blocked_missing_required'` usage event (with field keys only, never values).
 * 5. Renders `.docx` via `DocumentGenerationEngine` and converts to `.pdf` via `DocumentPdfConverter`
 *    when `outputFormat === 'pdf'`.
 * 6. Saves the generated document in the tenant's storage container, links it to both the source
 *    Matter and primary Client (plus recipient party), and returns a short-lived scoped download token.
 */

import crypto from 'node:crypto';
import type {
  DocumentGenerationEngine,
  DocumentLinkRecord,
  DocumentOutputFormat,
  DocumentPdfConverter,
  DocumentStorageProvider,
  DocumentTemplateRecord,
  DocumentTemplateVersionRecord,
  FieldCatalogueEntry,
  FieldResolutionContext,
  GeneratedDocumentRecord,
  ScopedDownloadToken,
  TenantConfiguration,
  TenantContext,
} from '../../api/index';
import type { TenantDocumentRepository } from '../../tenancy/documentRepository';
import type { TenantSqlClient } from '../../tenancy/tenantScopedRepository';
import {
  evaluateTargetBarrierAccess,
  type ViewerBarrierContext,
} from '../rbac/index';
import {
  canActorReadFinancialCatalogueKey,
  getRequiredPermissionForFinancialCatalogueKey,
  resolveCatalogueValues,
} from './fieldCatalogue';
import { selectDocumentPdfConverter } from './pdfConverter';
import {
  canActorAccessGeneratedDocument,
  canActorAccessMatterRecord,
  hasDocumentPermission,
  normaliseActorHomeRoles,
  type DocumentPermissionActor,
  type DocumentRbacConfigInput,
  type MatterAccessSubject,
} from './permissions';
import { recordTemplateUsageEvent } from './usageService';

export function isTemplateAvailableInContext(params: {
  template: DocumentTemplateRecord;
  version?: DocumentTemplateVersionRecord | null;
  actor: DocumentPermissionActor;
  config?: DocumentRbacConfigInput;
  sourceEntityType: 'matter' | 'client';
  practiceAreaKey?: string | null;
  matterTypeKey?: string | null;
  clientType?: 'Organisation' | 'Person' | null;
  actorHasMatterFeeTermsPermission?: boolean;
}): { available: boolean; reason?: string } {
  const {
    template,
    version,
    actor,
    config,
    sourceEntityType,
    practiceAreaKey,
    matterTypeKey,
    clientType,
  } = params;

  if (template.status !== 'Active' || !template.activeVersionId) {
    return { available: false, reason: 'Template is not currently Active.' };
  }

  const rules = template.availabilityRules;
  if (
    rules.sourceContexts?.length &&
    !rules.sourceContexts.includes(sourceEntityType)
  ) {
    return {
      available: false,
      reason: `Template is not available on ${sourceEntityType} records.`,
    };
  }

  if (
    sourceEntityType === 'matter' &&
    rules.practiceAreaKeys?.length &&
    practiceAreaKey &&
    !rules.practiceAreaKeys.includes(practiceAreaKey)
  ) {
    return {
      available: false,
      reason: 'Template is restricted to specific practice areas.',
    };
  }

  if (
    sourceEntityType === 'matter' &&
    rules.matterTypeKeys?.length &&
    matterTypeKey &&
    !rules.matterTypeKeys.includes(matterTypeKey)
  ) {
    return {
      available: false,
      reason: 'Template is restricted to specific matter types.',
    };
  }

  if (
    rules.clientTypes?.length &&
    clientType &&
    !rules.clientTypes.includes(clientType)
  ) {
    return {
      available: false,
      reason: `Template is restricted to ${rules.clientTypes.join('/')} clients.`,
    };
  }

  const actorRoles = new Set(normaliseActorHomeRoles(actor, config));
  if (rules.allowedRoleKeys?.length) {
    const hasRole = rules.allowedRoleKeys.some((r) => actorRoles.has(r));
    if (!hasRole) {
      return {
        available: false,
        reason: 'Actor role is not in the template’s allowed roles.',
      };
    }
  }

  if (version) {
    const blockedFinancialKey = Object.values(version.fieldMappings).find(
      (m) =>
        m.sourceType === 'catalogue' &&
        Boolean(m.catalogueKey?.startsWith('financial.')) &&
        !canActorReadFinancialCatalogueKey({
          catalogueKey: m.catalogueKey!,
          actor,
          config,
          sourceEntityType: params.sourceEntityType,
          actorHasMatterFeeTermsPermission: params.actorHasMatterFeeTermsPermission,
        }),
    )?.catalogueKey;
    if (blockedFinancialKey) {
      const req = getRequiredPermissionForFinancialCatalogueKey(blockedFinancialKey);
      return {
        available: false,
        reason: `Template includes financial fields requiring "${req}" permission.`,
      };
    }
  }

  return { available: true };
}

export function renderFilenameFromPattern(
  pattern: string,
  templateName: string,
  resolvedValues: Record<string, unknown>,
  outputFormat: DocumentOutputFormat,
): string {
  const basePattern = pattern?.trim() || '{{matter.reference}} - {{template.name}}';
  const substituted = basePattern.replace(
    /\{\{\s*([^}]+?)\s*\}\}/g,
    (_m, rawKey: string) => {
      const key = rawKey.trim();
      if (key === 'template.name') return templateName;
      const val = resolvedValues[key];
      return val !== undefined && val !== null && String(val).trim() !== ''
        ? String(val).trim()
        : '';
    },
  );

  const cleaned = substituted
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '');

  const stem = cleaned || templateName.replace(/[^a-zA-Z0-9_-]/g, '-');
  const ext = outputFormat === 'pdf' ? '.pdf' : '.docx';
  return stem.toLowerCase().endsWith(ext) ? stem : `${stem}${ext}`;
}

export async function previewTemplateVersion(params: {
  ctx: TenantContext;
  repo: TenantDocumentRepository;
  storage: DocumentStorageProvider;
  engine: DocumentGenerationEngine;
  pdfConverter?: DocumentPdfConverter;
  catalogue: readonly FieldCatalogueEntry[];
  actor: DocumentPermissionActor;
  config: TenantConfiguration;
  versionId: string;
  resolutionContext: FieldResolutionContext;
  barrierContext: ViewerBarrierContext;
  matterAccessSubject?: MatterAccessSubject | null;
  clientTarget?: {
    readonly targetType: 'person' | 'organisation';
    readonly targetId: string;
  } | null;
  outputFormat?: DocumentOutputFormat;
  sourceEntityType?: 'matter' | 'client' | 'quote';
  actorHasMatterFeeTermsPermission?: boolean;
}): Promise<{
  outputBytes: Uint8Array;
  fileName: string;
  mimeType: string;
  missingRequiredFields: string[];
}> {
  const {
    ctx,
    repo,
    storage,
    engine,
    catalogue,
    actor,
    config,
    versionId,
    resolutionContext,
    barrierContext,
  } = params;

  const canPreview =
    hasDocumentPermission(actor, 'document_template:build', config) ||
    hasDocumentPermission(actor, 'document_template:approve', config) ||
    hasDocumentPermission(actor, 'document:generate', config);
  if (!canPreview) {
    throw new Error(
      'DOCUMENT_PERMISSION_DENIED: Actor is not permitted to preview templates.',
    );
  }

  if (
    params.matterAccessSubject &&
    !canActorAccessMatterRecord(
      actor,
      params.matterAccessSubject,
      config,
      barrierContext,
    )
  ) {
    throw new Error(
      'DOCUMENT_RECORD_ACCESS_DENIED: Actor is not authorised to access the selected matter record.',
    );
  }
  if (!barrierContext.isSystemNoBarriers) {
    if (params.clientTarget?.targetId) {
      const ev = evaluateTargetBarrierAccess(
        barrierContext,
        params.clientTarget.targetType,
        params.clientTarget.targetId,
        actor.id,
      );
      if (ev.hasActiveBarrier && !ev.allowed) {
        throw new Error(
          'DOCUMENT_RECORD_ACCESS_DENIED: Actor is not authorised to access the selected client record.',
        );
      }
    } else if (typeof resolutionContext.client?.id === 'string' && resolutionContext.client.id.trim()) {
      const clientId = resolutionContext.client.id.trim();
      for (const targetType of ['person', 'organisation'] as const) {
        const ev = evaluateTargetBarrierAccess(
          barrierContext,
          targetType,
          clientId,
          actor.id,
        );
        if (ev.hasActiveBarrier && !ev.allowed) {
          throw new Error(
            'DOCUMENT_RECORD_ACCESS_DENIED: Actor is not authorised to access the selected client record.',
          );
        }
      }
    }
  }

  const version = await repo.getTemplateVersionById(ctx, versionId);
  if (!version) {
    throw new Error('TEMPLATE_VERSION_NOT_FOUND: Template version not found.');
  }

  if (version.scanStatus !== 'clean') {
    throw new Error(
      `TEMPLATE_MALWARE_GATE: Cannot preview template with scan status "${version.scanStatus}".`,
    );
  }

  const template = await repo.getTemplateById(ctx, version.templateId);
  if (!template) {
    throw new Error('TEMPLATE_NOT_FOUND: Template not found.');
  }

  const startMs = Date.now();
  const docxBytes = await storage.getObjectBytes(ctx, {
    blobKey: version.blobKey,
  });

  const { values: resolvedValues } = resolveCatalogueValues(
    resolutionContext,
    catalogue,
    actor,
    config,
    {
      sourceEntityType: params.sourceEntityType,
      actorHasMatterFeeTermsPermission: params.actorHasMatterFeeTermsPermission,
    },
  );

  const rendered = await engine.render({
    docxBytes,
    resolvedValues,
    mappings: version.fieldMappings,
  });

  const format: DocumentOutputFormat =
    params.outputFormat ?? config.documentGeneration.defaultOutputFormat;

  await recordTemplateUsageEvent(ctx, repo, {
    templateId: template.id,
    templateVersionId: version.id,
    versionNumber: version.versionNumber,
    eventType: 'previewed',
    actor,
    sourceEntityType: 'template_builder',
    outputFormat: format,
    missingFieldKeys: rendered.missingRequiredFields,
    durationMs: Date.now() - startMs,
  });

  if (rendered.missingRequiredFields.length > 0) {
    return {
      outputBytes: new Uint8Array(0),
      fileName: '',
      mimeType: '',
      missingRequiredFields: rendered.missingRequiredFields,
    };
  }

  const fileName = renderFilenameFromPattern(
    template.filenamePattern,
    template.name,
    resolvedValues,
    format,
  );

  if (format === 'pdf') {
    const converter = params.pdfConverter ?? selectDocumentPdfConverter(config);
    const pdfBytes = await converter.convertDocxToPdf({
      docxBytes: rendered.outputBytes,
      title: template.name,
      authorName: ctx.actorName,
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
    });
    return {
      outputBytes: pdfBytes,
      fileName,
      mimeType: 'application/pdf',
      missingRequiredFields: [],
    };
  }

  return {
    outputBytes: rendered.outputBytes,
    fileName,
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    missingRequiredFields: [],
  };
}

export async function generateDocumentFromTemplate(params: {
  ctx: TenantContext;
  repo: TenantDocumentRepository;
  storage: DocumentStorageProvider;
  engine: DocumentGenerationEngine;
  pdfConverter?: DocumentPdfConverter;
  catalogue: readonly FieldCatalogueEntry[];
  actor: DocumentPermissionActor;
  config: TenantConfiguration;
  templateId: string;
  sourceEntityType: 'matter' | 'client';
  matterAccessSubject?: MatterAccessSubject | null;
  primaryClientId?: string | null;
  primaryClientEntityType?: 'organisation' | 'person' | null;
  recipientPartyId?: string | null;
  recipientPartyEntityType?: 'organisation' | 'person' | null;
  practiceAreaId?: string | null;
  matterTypeId?: string | null;
  teamId?: string | null;
  outputFormat?: DocumentOutputFormat;
  actorHasMatterFeeTermsPermission?: boolean;
  resolutionContext: FieldResolutionContext;
  barrierContext: ViewerBarrierContext;
}): Promise<{
  status: 'generated' | 'blocked_missing_required';
  document?: GeneratedDocumentRecord;
  links?: DocumentLinkRecord[];
  downloadToken?: ScopedDownloadToken;
  outputBytes?: Uint8Array;
  missingRequiredFields: string[];
}> {
  const {
    ctx,
    repo,
    storage,
    engine,
    catalogue,
    actor,
    config,
    templateId,
    sourceEntityType,
    matterAccessSubject,
    resolutionContext,
    barrierContext,
  } = params;

  if (!config.documentGeneration.enabled) {
    throw new Error(
      'DOCUMENT_GENERATION_DISABLED: Document generation is disabled for this tenant.',
    );
  }

  if (!hasDocumentPermission(actor, 'document:generate', config)) {
    throw new Error(
      'DOCUMENT_PERMISSION_DENIED: Actor lacks required permission "document:generate".',
    );
  }

  if (
    matterAccessSubject &&
    !canActorAccessMatterRecord(
      actor,
      matterAccessSubject,
      config,
      barrierContext,
    )
  ) {
    throw new Error(
      'DOCUMENT_RECORD_ACCESS_DENIED: Actor is not authorised to access or generate documents from this restricted matter.',
    );
  }
  if (!barrierContext.isSystemNoBarriers) {
    const checkClientAccess = (
      id: string | null | undefined,
      entityType: 'organisation' | 'person' | null | undefined,
    ) => {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId) return;
      const types: Array<'person' | 'organisation'> = entityType
        ? [entityType]
        : ['person', 'organisation'];
      for (const t of types) {
        const ev = evaluateTargetBarrierAccess(
          barrierContext,
          t,
          cleanId,
          actor.id,
        );
        if (ev.hasActiveBarrier && !ev.allowed) {
          throw new Error(
            'DOCUMENT_RECORD_ACCESS_DENIED: Actor is not authorised to access or generate documents for this restricted client.',
          );
        }
      }
    };
    checkClientAccess(
      params.primaryClientId,
      params.primaryClientEntityType,
    );
    checkClientAccess(
      params.recipientPartyId,
      params.recipientPartyEntityType,
    );
  }

  const template = await repo.getTemplateById(ctx, templateId);
  if (!template || !template.activeVersionId) {
    throw new Error(
      'TEMPLATE_NOT_ACTIVE: Selected template is not found or does not have an Active approved version.',
    );
  }

  const version = await repo.getTemplateVersionById(ctx, template.activeVersionId);
  if (!version || version.status !== 'Active') {
    throw new Error(
      'TEMPLATE_VERSION_NOT_ACTIVE: Active version for template was not found.',
    );
  }

  if (version.scanStatus !== 'clean') {
    throw new Error(
      `TEMPLATE_MALWARE_GATE: Template version scan status is "${version.scanStatus}".`,
    );
  }

  const format: DocumentOutputFormat =
    params.outputFormat && config.documentGeneration.allowUserFormatOverride
      ? params.outputFormat
      : config.documentGeneration.defaultOutputFormat;

  const availability = isTemplateAvailableInContext({
    template,
    version,
    actor,
    config,
    sourceEntityType,
    practiceAreaKey: params.practiceAreaId,
    matterTypeKey: params.matterTypeId,
    actorHasMatterFeeTermsPermission: params.actorHasMatterFeeTermsPermission,
    clientType:
      params.primaryClientEntityType === 'organisation'
        ? 'Organisation'
        : params.primaryClientEntityType === 'person'
          ? 'Person'
          : null,
  });

  if (!availability.available) {
    await recordTemplateUsageEvent(ctx, repo, {
      templateId: template.id,
      templateVersionId: version.id,
      versionNumber: version.versionNumber,
      eventType: 'blocked_permission',
      actor,
      teamId: params.teamId,
      practiceAreaId: params.practiceAreaId,
      matterTypeId: params.matterTypeId,
      sourceEntityType,
      outputFormat: format,
    });
    throw new Error(
      `TEMPLATE_NOT_AVAILABLE_IN_CONTEXT: ${availability.reason}`,
    );
  }

  const startMs = Date.now();
  const { values: resolvedValues } = resolveCatalogueValues(
    resolutionContext,
    catalogue,
    actor,
    config,
    {
      sourceEntityType: params.sourceEntityType,
      actorHasMatterFeeTermsPermission: params.actorHasMatterFeeTermsPermission,
    },
  );

  // Check required prompted fields before rendering
  const missingPrompted: string[] = [];
  for (const pf of version.promptedFields) {
    if (!pf.required) continue;
    const val =
      resolutionContext.promptedValues?.[pf.key] ??
      resolvedValues[`prompted.${pf.key}`];
    if (
      val === undefined ||
      val === null ||
      (typeof val === 'string' && val.trim() === '')
    ) {
      missingPrompted.push(`prompted.${pf.key}`);
    }
  }

  const templateDocxBytes = await storage.getObjectBytes(ctx, {
    blobKey: version.blobKey,
  });

  const rendered = await engine.render({
    docxBytes: templateDocxBytes,
    resolvedValues,
    mappings: version.fieldMappings,
  });

  const allMissingRequired = Array.from(
    new Set([...missingPrompted, ...rendered.missingRequiredFields]),
  );

  if (allMissingRequired.length > 0) {
    await recordTemplateUsageEvent(ctx, repo, {
      templateId: template.id,
      templateVersionId: version.id,
      versionNumber: version.versionNumber,
      eventType: 'blocked_missing_required',
      actor,
      teamId: params.teamId,
      practiceAreaId: params.practiceAreaId,
      matterTypeId: params.matterTypeId,
      sourceEntityType,
      outputFormat: format,
      missingFieldKeys: allMissingRequired,
      durationMs: Date.now() - startMs,
    });

    return {
      status: 'blocked_missing_required',
      missingRequiredFields: allMissingRequired,
    };
  }

  const fileName = renderFilenameFromPattern(
    template.filenamePattern,
    template.name,
    resolvedValues,
    format,
  );

  let finalBytes = rendered.outputBytes;
  let mimeType =
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  if (format === 'pdf') {
    const converter = params.pdfConverter ?? selectDocumentPdfConverter(config);
    finalBytes = await converter.convertDocxToPdf({
      docxBytes: rendered.outputBytes,
      title: template.name,
      authorName: ctx.actorName,
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
    });
    mimeType = 'application/pdf';
  }

  const documentId = `DOC-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const storedBlob = await storage.putObject(ctx, {
    category: 'documents',
    objectId: documentId,
    fileName,
    contentType: mimeType,
    bytes: finalBytes,
  });

  const nowIso = new Date().toISOString();
  const sha256 = crypto.createHash('sha256').update(finalBytes).digest('hex');

  const docRecord: GeneratedDocumentRecord = {
    id: documentId,
    tenantId: ctx.tenantId,
    title: fileName.replace(/\.(docx|pdf)$/i, ''),
    fileName,
    documentType: template.outputDocumentType,
    outputFormat: format,
    mimeType,
    fileSizeBytes: finalBytes.length,
    fileSha256: sha256,
    templateId: template.id,
    templateName: template.name,
    templateVersionId: version.id,
    templateVersionNumber: version.versionNumber,
    storageProvider: storedBlob.storageProvider,
    storageKey: storedBlob.blobKey,
    externalId: storedBlob.externalId ?? null,
    externalVersion: storedBlob.externalVersion ?? null,
    generatedByUserId: actor.id,
    generatedByName: ctx.actorName,
    generatedAt: nowIso,
    primaryMatterId: matterAccessSubject?.id ?? null,
    primaryClientId:
      params.primaryClientId ?? matterAccessSubject?.clientId ?? null,
    recipientPartyId: params.recipientPartyId ?? null,
    isDeleted: false,
  };

  await repo.putDocument(ctx, docRecord);

  const links: DocumentLinkRecord[] = [];
  if (docRecord.primaryMatterId) {
    links.push(
      await repo.putDocumentLink(ctx, {
        id: `${documentId}-LNK-MAT`,
        tenantId: ctx.tenantId,
        documentId,
        entityType: 'matter',
        entityId: docRecord.primaryMatterId,
        linkRole: 'source_matter',
        createdAt: nowIso,
      }),
    );
  }

  if (docRecord.primaryClientId && params.primaryClientEntityType) {
    links.push(
      await repo.putDocumentLink(ctx, {
        id: `${documentId}-LNK-CLI`,
        tenantId: ctx.tenantId,
        documentId,
        entityType: params.primaryClientEntityType,
        entityId: docRecord.primaryClientId,
        linkRole: 'primary_client',
        createdAt: nowIso,
      }),
    );
  }

  if (
    params.recipientPartyId &&
    params.recipientPartyEntityType &&
    params.recipientPartyId !== docRecord.primaryClientId
  ) {
    links.push(
      await repo.putDocumentLink(ctx, {
        id: `${documentId}-LNK-PTY`,
        tenantId: ctx.tenantId,
        documentId,
        entityType: params.recipientPartyEntityType,
        entityId: params.recipientPartyId,
        linkRole: 'recipient_party',
        createdAt: nowIso,
      }),
    );
  }

  await recordTemplateUsageEvent(ctx, repo, {
    templateId: template.id,
    templateVersionId: version.id,
    versionNumber: version.versionNumber,
    eventType: 'generated',
    actor,
    teamId: params.teamId,
    practiceAreaId: params.practiceAreaId,
    matterTypeId: params.matterTypeId,
    sourceEntityType,
    outputFormat: format,
    durationMs: Date.now() - startMs,
    occurredAt: nowIso,
  });

  const downloadToken = await storage.issueScopedDownloadToken(ctx, {
    blobKey: storedBlob.blobKey,
    fileName,
    documentId,
  });

  return {
    status: 'generated',
    document: docRecord,
    links,
    downloadToken,
    outputBytes: finalBytes,
    missingRequiredFields: [],
  };
}

/**
 * Lists generated documents for a Matter or Client (`organisation` | `person`) screen,
 * enforcing both `document:view` and restricted staff matter inheritance (`canActorAccessGeneratedDocument`).
 */
export async function listAccessibleDocumentsForEntity(params: {
  ctx: TenantContext;
  repo: TenantDocumentRepository;
  actor: DocumentPermissionActor;
  config: TenantConfiguration;
  entityType: 'matter' | 'organisation' | 'person';
  entityId: string;
  barrierContext: ViewerBarrierContext;
  resolveMatterSubject: (matterId: string) => MatterAccessSubject | null | undefined;
}): Promise<GeneratedDocumentRecord[]> {
  const {
    ctx,
    repo,
    actor,
    config,
    entityType,
    entityId,
    barrierContext,
    resolveMatterSubject,
  } = params;

  if (!hasDocumentPermission(actor, 'document:view', config)) {
    return [];
  }

  if (entityType === 'matter') {
    const matterSubj = resolveMatterSubject(entityId);
    if (
      !matterSubj ||
      !canActorAccessMatterRecord(actor, matterSubj, config, barrierContext)
    ) {
      return [];
    }
  } else if (!barrierContext.isSystemNoBarriers) {
    const entityEval = evaluateTargetBarrierAccess(
      barrierContext,
      entityType,
      entityId,
      actor.id,
    );
    if (entityEval.hasActiveBarrier && !entityEval.allowed) {
      return [];
    }
  }

  const rawDocs = await repo.listDocumentsForEntity(ctx, entityType, entityId, {
    viewerId: actor.id,
  });
  const docIds = rawDocs.map((d) => d.id);
  const allDocLinks = await repo.listLinksForDocumentIds(ctx, docIds);
  const linksByDocId = new Map<string, DocumentLinkRecord[]>();
  for (const link of allDocLinks) {
    const arr = linksByDocId.get(link.documentId) ?? [];
    arr.push(link);
    linksByDocId.set(link.documentId, arr);
  }

  const out: GeneratedDocumentRecord[] = [];
  for (const doc of rawDocs) {
    const linkedMatters: MatterAccessSubject[] = [];
    const linkedClients: Array<{
      entityType: 'person' | 'organisation';
      entityId: string;
    }> = [];
    let missingReferencedMatter = false;
    if (doc.primaryMatterId) {
      const m = resolveMatterSubject(doc.primaryMatterId);
      if (!m) {
        missingReferencedMatter = true;
      } else {
        linkedMatters.push(m);
      }
    }
    for (const link of linksByDocId.get(doc.id) ?? []) {
      if (link.entityType === 'matter') {
        const m = resolveMatterSubject(link.entityId);
        if (!m) {
          missingReferencedMatter = true;
        } else if (!linkedMatters.some((x) => x.id === m.id)) {
          linkedMatters.push(m);
        }
      } else if (
        link.entityType === 'person' ||
        link.entityType === 'organisation'
      ) {
        linkedClients.push({
          entityType: link.entityType,
          entityId: link.entityId,
        });
      }
    }
    if (
      !missingReferencedMatter &&
      canActorAccessGeneratedDocument(
        actor,
        doc,
        linkedMatters,
        config,
        barrierContext,
        { linkedClients },
      )
    ) {
      out.push(doc);
    }
  }
  return out;
}

/**
 * Soft-deletes a generated document inside an atomic database transaction
 * (`FOR UPDATE` row lock, re-evaluated access/barrier checks, soft-delete row, and
 * optional atomic audit hook) and removes its binary from storage ONLY after commit.
 */
export async function deleteGeneratedDocument(params: {
  ctx: TenantContext;
  repo: TenantDocumentRepository;
  storage: DocumentStorageProvider;
  actor: DocumentPermissionActor;
  config: TenantConfiguration;
  documentId: string;
  barrierContext?: ViewerBarrierContext;
  resolveMatterSubject?: (matterId: string) => MatterAccessSubject | null | undefined;
  resolveAccessAndBarriersInTx?: (
    tx: TenantSqlClient,
    doc: GeneratedDocumentRecord,
    docLinks: readonly DocumentLinkRecord[],
  ) => Promise<{
    barrierContext: ViewerBarrierContext;
    resolveMatterSubject: (matterId: string) => MatterAccessSubject | null | undefined;
  }>;
  onBeforeCommitInTx?: (
    tx: TenantSqlClient,
    deleted: GeneratedDocumentRecord,
  ) => Promise<void>;
}): Promise<GeneratedDocumentRecord> {
  const {
    ctx,
    repo,
    storage,
    actor,
    config,
    documentId,
    barrierContext,
    resolveMatterSubject,
    resolveAccessAndBarriersInTx,
    onBeforeCommitInTx,
  } = params;

  if (!hasDocumentPermission(actor, 'document:delete', config)) {
    throw new Error(
      'DOCUMENT_PERMISSION_DENIED: Deleting generated documents requires "document:delete".',
    );
  }

  // R968: Acquire FOR UPDATE lock, re-check access/barriers, persist soft delete, and write audit inside ONE TX before removing blob post-commit.
  const deleted = await repo.withTenantTransaction(ctx, async (tx) => {
    const doc = await repo.getDocumentByIdForUpdateInTx(tx, ctx, documentId, {
      viewerId: actor.id,
    });
    if (!doc || doc.isDeleted) {
      throw new Error('DOCUMENT_NOT_FOUND: Document not found.');
    }

    const docLinks = await repo.listLinksForDocumentInTx(tx, ctx, doc.id);
    const resolvedAccess = resolveAccessAndBarriersInTx
      ? await resolveAccessAndBarriersInTx(tx, doc, docLinks)
      : { barrierContext, resolveMatterSubject };
    if (!resolvedAccess.barrierContext || !resolvedAccess.resolveMatterSubject) {
      throw new Error(
        'DOCUMENT_BARRIER_CONTEXT_REQUIRED: Document deletion requires verified access and barrier context.',
      );
    }

    const effectiveBarrierContext = resolvedAccess.barrierContext;
    const effectiveResolveMatter = resolvedAccess.resolveMatterSubject;

    const referencedMatterIds = Array.from(
      new Set([
        ...(doc.primaryMatterId ? [doc.primaryMatterId] : []),
        ...docLinks
          .filter((l) => l.entityType === 'matter')
          .map((l) => l.entityId),
      ]),
    );
    for (const mId of referencedMatterIds) {
      const m = effectiveResolveMatter(mId);
      if (
        !m ||
        !canActorAccessMatterRecord(actor, m, config, effectiveBarrierContext)
      ) {
        throw new Error(
          'DOCUMENT_RECORD_ACCESS_DENIED: Actor cannot delete a document linked to a restricted matter they cannot access.',
        );
      }
    }
    if (!effectiveBarrierContext.isSystemNoBarriers) {
      const docEval = evaluateTargetBarrierAccess(
        effectiveBarrierContext,
        'document',
        doc.id,
        actor.id,
      );
      if (docEval.hasActiveBarrier && !docEval.allowed) {
        throw new Error(
          'DOCUMENT_RECORD_ACCESS_DENIED: Actor cannot delete a document restricted by an active information barrier.',
        );
      }
      for (const link of docLinks) {
        if (link.entityType === 'person' || link.entityType === 'organisation') {
          const clientEval = evaluateTargetBarrierAccess(
            effectiveBarrierContext,
            link.entityType,
            link.entityId,
            actor.id,
          );
          if (clientEval.hasActiveBarrier && !clientEval.allowed) {
            throw new Error(
              'DOCUMENT_RECORD_ACCESS_DENIED: Actor cannot delete a document linked to a barriered client.',
            );
          }
        }
      }
      for (const untypedId of [doc.primaryClientId, doc.recipientPartyId]) {
        const cleanId = untypedId?.trim();
        if (!cleanId) continue;
        for (const t of ['person', 'organisation'] as const) {
          const clientEval = evaluateTargetBarrierAccess(
            effectiveBarrierContext,
            t,
            cleanId,
            actor.id,
          );
          if (clientEval.hasActiveBarrier && !clientEval.allowed) {
            throw new Error(
              'DOCUMENT_RECORD_ACCESS_DENIED: Actor cannot delete a document linked to a barriered client.',
            );
          }
        }
      }
    }

    const nextDeleted: GeneratedDocumentRecord = {
      ...doc,
      isDeleted: true,
      deletedByUserId: actor.id,
      deletedAt: new Date().toISOString(),
    };

    const saved = await repo.putDocumentInTx(tx, ctx, nextDeleted);
    if (onBeforeCommitInTx) {
      await onBeforeCommitInTx(tx, saved);
    }
    return saved;
  });

  try {
    await storage.deleteObject(ctx, { blobKey: deleted.storageKey });
  } catch (err) {
    const errorCode =
      err instanceof Error
        ? (err as { code?: unknown }).code
          ? String((err as { code?: unknown }).code)
          : err.name
        : 'DOCUMENT_BLOB_DELETE_POST_COMMIT_FAILED';
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'document_generation.blob_delete_post_commit_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        documentId: deleted.id,
        errorCode: errorCode.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64),
      }),
    );
  }

  return deleted;
}
