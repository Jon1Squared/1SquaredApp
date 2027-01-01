import 'server-only';

/**
 * Client Care / Engagement configuration and Non-Engagement letter dispatch services (S1-06 / S1-14).
 * Functions requiring deep matter helpers (`markEngagementLetterDrafted`, `recordEngagementLetterSignedRecord`,
 * and `sendEngagementLetterRecord` with its private formatters) remain in `src/server/services.ts`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  collectEnquiryLinkedParties,
  enqueueClientEmailWithCorrespondenceInTx,
} from './correspondenceServices';
import { getDocumentRepository, getDocumentStorage } from './documentGenerationServices';
import {
  escapeHtmlTextForEmail,
  loadTenantCatalogueStoreView,
  mapRegisterErrorToDenial,
  type RegisterServiceDenialOrError,
  registerServiceFailure,
  resolveRegisterActorAndConfig,
} from './serviceSupport';
import {
  appendTenantAuditEntries,
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getEngagementRepository,
  getIntakeQuoteRepository,
  getOutboxRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import { resolveLabel, systemKeyOf } from '@/domain/lists';
import { personDisplayName, primaryEmail } from '@/domain/names';
import { isTaskOpen } from '@/domain/tasks';
import {
  buildValidDocxArchive,
  drainEmailOutboxForTenant,
  hasActiveTenantTransaction,
  isValidEmailAddress,
  MAX_EMAIL_TOTAL_ATTACHMENT_BYTES,
  NON_ENGAGEMENT_DOCUMENT_TYPE,
  renderNonEngagementLetterContent,
  resolveEmailIntegrationConfig,
  resolveEngagementConfiguration,
  selectDocumentPdfConverter,
  TenantDocumentRepository,
  validateEngagementConfig,
} from '@platform/core';
import type {
  DocumentPdfConverter,
  DocumentStorageProvider,
  EmailOutboxRecord,
  EmailSender,
  EngagementConfiguration,
  EngagementDispatchRecord,
  KeyVaultSecretReader,
  TenantConfiguration,
  TenantContext,
  TenantSqlClient,
} from '@platform/core';
import type { Enquiry, EnquiryStatus, Person, Task } from '@/domain/types';

export async function resolveEffectiveEngagementConfig(
  ctx: TenantContext,
  tenantConfig: TenantConfiguration = getActiveTenantConfiguration(),
): Promise<EngagementConfiguration> {
  const override = await getCatalogueRepository().getModuleConfig<
    Partial<EngagementConfiguration>
  >(ctx, 'engagement_config');
  const base = tenantConfig.engagement;
  const merged = override
    ? {
        clientCareIntroductoryParagraph:
          override.clientCareIntroductoryParagraph ??
          base?.clientCareIntroductoryParagraph,
        clientCareTermsSummary:
          override.clientCareTermsSummary ?? base?.clientCareTermsSummary,
        clientCareSignatureInstruction:
          override.clientCareSignatureInstruction ??
          base?.clientCareSignatureInstruction,
        nonEngagementWording: {
          ...(base?.nonEngagementWording ?? {}),
          ...(override.nonEngagementWording ?? {}),
        },
      }
    : base;
  return resolveEngagementConfiguration({
    engagement: merged as EngagementConfiguration | undefined,
  });
}

export async function saveEngagementConfigRecord(
  newConfigInput: Partial<EngagementConfiguration>,
  reason: string,
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{ ok: true; config: EngagementConfiguration } | RegisterServiceDenialOrError> {
  try {
    const { ctx, actor, permSet } = await resolveRegisterActorAndConfig(
      byId,
      options?.mfaVerified,
      options,
    );
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to update engagement wording settings.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to update engagement wording settings.',
      );
    }
    const cleanReason = reason?.trim() || '';
    if (!cleanReason) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'An audited change reason is required to save engagement configuration.',
      );
    }

    let schemaValidated: EngagementConfiguration;
    try {
      schemaValidated = validateEngagementConfig(newConfigInput);
    } catch (err) {
      return registerServiceFailure(
        'ENGAGEMENT_CONFIG_VALIDATION_ERROR',
        err instanceof Error ? err.message : 'Invalid engagement configuration.',
      );
    }

    const catRepo = getCatalogueRepository();
    const nowIso = new Date().toISOString();
    const saved = await catRepo.withTenantTransaction(ctx, async () => {
      const prev =
        await catRepo.getModuleConfig<EngagementConfiguration>(
          ctx,
          'engagement_config',
        );
      const stored = await catRepo.putModuleConfig<EngagementConfiguration>(
        ctx,
        'engagement_config',
        schemaValidated,
        actor.id,
      );
      await appendTenantAuditEntries(ctx, [
        {
          recordType: 'engagement_config',
          recordId: 'FIRM-ENGAGEMENT-CONFIG',
          action: 'update',
          field: 'Engagement wording configuration',
          oldValue: prev ? 'custom' : 'default',
          newValue: `introChars=${stored.clientCareIntroductoryParagraph.length} termsChars=${stored.clientCareTermsSummary.length}`,
          byId: actor.id,
          at: nowIso,
          reason: cleanReason,
        },
      ]);
      return stored;
    });

    return { ok: true, config: saved };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export function sanitizeTemplateIdSuffix(tenantId: string): string {
  return tenantId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'default';
}

export async function ensureBuiltInCommunicationTemplateInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  docRepo: TenantDocumentRepository,
  params: {
    readonly templateId: string;
    readonly versionId: string;
    readonly code: string;
    readonly name: string;
    readonly documentType: string;
    readonly actorId: string;
    readonly nowIso: string;
    readonly sourceContext: 'matter' | 'client';
  },
): Promise<void> {
  const existingTplRes = await tx.query<{ id: string }>(
    `SELECT id FROM public.document_templates WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
    [ctx.tenantId, params.templateId],
  );
  if (!existingTplRes.rows[0]) {
    await docRepo.putTemplate(ctx, {
      id: params.templateId,
      tenantId: ctx.tenantId,
      code: params.code,
      name: params.name,
      description: `System-managed template metadata for ${params.name}.`,
      category: 'Client Care',
      tags: ['system', params.documentType],
      outputDocumentType: params.documentType,
      filenamePattern: '{{matter.reference}} - {{template.name}}',
      availabilityRules: { sourceContexts: [params.sourceContext] },
      activeVersionId: params.versionId,
      status: 'Active',
      createdByUserId: params.actorId,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    });
  }

  const existingVerRes = await tx.query<{ id: string }>(
    `SELECT id FROM public.document_template_versions WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
    [ctx.tenantId, params.versionId],
  );
  if (!existingVerRes.rows[0]) {
    await docRepo.putTemplateVersion(ctx, {
      id: params.versionId,
      tenantId: ctx.tenantId,
      templateId: params.templateId,
      versionNumber: 1,
      engine: 'basic-merge',
      status: 'Active',
      storageProvider: 'local-fs',
      blobKey: `${ctx.tenantId}/templates/${params.versionId}.docx`,
      fileName: `${params.code}.docx`,
      fileSha256: createHash('sha256').update(params.versionId).digest('hex'),
      fileSizeBytes: 0,
      scanStatus: 'clean',
      extractedPlaceholders: [],
      fieldMappings: {},
      promptedFields: [],
      createdByUserId: params.actorId,
      createdAt: params.nowIso,
    });
  }
}

export async function deleteOrphanDispatchBlobBestEffort(
  storage: DocumentStorageProvider,
  ctx: TenantContext,
  ref: Parameters<DocumentStorageProvider['deleteObject']>[1] | null | undefined,
  meta: {
    readonly subjectKind: 'matter' | 'enquiry';
    readonly subjectId: string;
    readonly documentId: string;
  },
): Promise<void> {
  if (!ref) return;
  try {
    await storage.deleteObject(ctx, ref);
  } catch (err) {
    const errorCode =
      err instanceof Error
        ? (err as { code?: unknown }).code
          ? String((err as { code?: unknown }).code)
          : err.name
        : 'ORPHAN_BLOB_DELETE_FAILED';
    console.warn(
      JSON.stringify({
        event: 'engagement.orphan_blob_delete_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        subjectKind: meta.subjectKind,
        subjectId: meta.subjectId,
        documentId: meta.documentId,
        errorCode: errorCode.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64),
      }),
    );
  }
}

export async function sendNonEngagementLetterRecord(
  input: {
    enquiryId: string;
    recipientEmail?: string;
    recipientName?: string;
    idempotencyKey?: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly pdfConverter?: DocumentPdfConverter;
    readonly emailSender?: EmailSender;
    readonly secretReader?: KeyVaultSecretReader;
    readonly storageProvider?: DocumentStorageProvider;
    readonly drainAfterCommit?: boolean;
  },
): Promise<
  | {
      ok: true;
      dispatch: EngagementDispatchRecord;
      outboxRecord: EmailOutboxRecord;
      documentId: string;
      closedTaskIds: string[];
      emailProviderDisabled: boolean;
    }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, tenantCfg, actor, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (
      !permSet.permissions.has('enquiry:edit') &&
      !permSet.permissions.has('enquiry:close') &&
      !permSet.permissions.has('matter:edit')
    ) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to send non-engagement letters.',
      );
    }

    const cleanEnquiryId = input.enquiryId?.trim() || '';
    if (!cleanEnquiryId) {
      return registerServiceFailure('VALIDATION_ERROR', 'Enquiry ID is required.');
    }

    const intakeRepo = getIntakeQuoteRepository();
    const enquiryPre = await intakeRepo.getEnquiryById<Enquiry>(
      ctx,
      cleanEnquiryId,
      { includeRestricted: true },
    );
    const hasRestrictedMatterAccess = permSet.permissions.has(
      'matter:restricted:access',
    );
    const hidden = enquiryPre
      ? await intakeRepo.isEnquiryHiddenFromViewer(ctx, enquiryPre.id, actor.id, {
          hasRestrictedMatterAccess,
        })
      : true;
    if (!enquiryPre || hidden) {
      return registerServiceFailure('NOT_FOUND', 'Enquiry was not found.');
    }

    const store = await loadTenantCatalogueStoreView(ctx, {
      includePmsLinks: false,
    });
    const allowedClosedStatuses = new Set<EnquiryStatus>([
      'Declined',
      'Referred out',
      'No response',
    ]);
    if (!allowedClosedStatuses.has(enquiryPre.status)) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Non-engagement letters can only be sent after an enquiry is closed as Declined, Referred out, or No response.',
      );
    }
    const storedReasonChoice = enquiryPre.closeReasonId
      ? store.values.find(
          (v) =>
            v.listKey === 'enquiry_close_reason' &&
            v.id === enquiryPre.closeReasonId,
        )
      : undefined;
    if (enquiryPre.status === 'Declined' && !storedReasonChoice) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'A valid close reason must be recorded on the closed enquiry before sending a non-engagement letter.',
      );
    }

    const outboxRepo = getOutboxRepository();
    const engagementRepo = getEngagementRepository();
    const cleanExplicitKey = input.idempotencyKey?.trim() || '';
    const dispatchKey = cleanExplicitKey || randomUUID();
    const outboxIdempotencyKey = `engagement:non_engagement:${enquiryPre.id}:${dispatchKey}`;
    const emailProviderDisabled =
      (resolveEmailIntegrationConfig(tenantCfg).provider ?? 'disabled') ===
      'disabled';

    if (cleanExplicitKey) {
      const existingDispatch = await engagementRepo.getDispatchByIdempotencyKey(
        ctx,
        outboxIdempotencyKey,
      );
      if (existingDispatch) {
        const existingOutbox = existingDispatch.outboxEmailId
          ? await outboxRepo.getOutboxRecordById(
              ctx,
              existingDispatch.outboxEmailId,
            )
          : null;
        if (existingOutbox) {
          return {
            ok: true,
            dispatch: existingDispatch,
            outboxRecord: existingOutbox,
            documentId: existingDispatch.documentId ?? '',
            closedTaskIds: [],
            emailProviderDisabled,
          };
        }
      }
    }

    const partyRepo = getPartyRepository();
    const linkedPerson = enquiryPre.linkedPersonId
      ? await partyRepo.getPersonById<Person>(ctx, enquiryPre.linkedPersonId)
      : null;

    const resolvedEmail = (
      input.recipientEmail?.trim() ||
      (linkedPerson ? primaryEmail(linkedPerson) : '') ||
      enquiryPre.email?.trim() ||
      ''
    ).trim();
    if (!resolvedEmail || !isValidEmailAddress(resolvedEmail)) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'A valid recipient email address is required to send the non-engagement letter.',
      );
    }

    const resolvedRecipientName = (
      input.recipientName?.trim() ||
      (linkedPerson ? personDisplayName(linkedPerson) : '') ||
      `${enquiryPre.firstName} ${enquiryPre.lastName}`.trim() ||
      enquiryPre.callingOnBehalfOf ||
      'Client'
    ).trim();

    const closeReasonKey =
      storedReasonChoice?.systemKey?.trim() ||
      systemKeyOf(store.values, enquiryPre.closeReasonId) ||
      (enquiryPre.status === 'Referred out'
        ? 'referred_out'
        : enquiryPre.status === 'No response'
          ? 'no_response'
          : null);
    const matterAreaLabel = resolveLabel(store.values, enquiryPre.practiceAreaId);
    const effectiveEngagement = await resolveEffectiveEngagementConfig(
      ctx,
      tenantCfg,
    );
    const firmName = store.firm.name || tenantCfg.displayName || 'the firm';
    const renderedLetter = renderNonEngagementLetterContent({
      config: {
        displayName: firmName,
        engagement: effectiveEngagement,
      },
      closeReasonSystemKey: closeReasonKey,
      recipientName: resolvedRecipientName,
      enquiryReference: enquiryPre.reference || enquiryPre.id,
      matterAreaLabel,
      feeEarnerOrSenderName: personDisplayName(actor),
    });

    const docxBytes = buildValidDocxArchive({
      headerText: `${firmName} | Ref: ${enquiryPre.reference || enquiryPre.id}`,
      footerText: 'Private & Confidential — Non-Engagement Confirmation',
      paragraphs: [
        { text: firmName, heading: 'Heading1', bold: true },
        {
          text: `PRIVATE & CONFIDENTIAL — Ref: ${enquiryPre.reference || enquiryPre.id}`,
          bold: true,
        },
        { text: renderedLetter.subject, heading: 'Heading2', bold: true },
        ...renderedLetter.paragraphs.map((text) => ({ text })),
      ],
    });

    const converter =
      options?.pdfConverter ??
      selectDocumentPdfConverter(tenantCfg, {
        converterUrl: process.env.DOC_CONVERTER_URL,
      });
    const pdfBytes = await converter.convertDocxToPdf({
      docxBytes,
      title: `Non-Engagement Letter — ${enquiryPre.reference || enquiryPre.id}`,
      authorName: personDisplayName(actor),
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
    });

    if (pdfBytes.byteLength > MAX_EMAIL_TOTAL_ATTACHMENT_BYTES) {
      return registerServiceFailure(
        'EMAIL_ATTACHMENT_SIZE_LIMIT_EXCEEDED',
        'The generated letter PDF exceeds the 3 MB email attachment limit.',
      );
    }

    const storage = options?.storageProvider ?? getDocumentStorage(tenantCfg);
    const docId = `DOC-NENG-${randomUUID().slice(0, 12).toUpperCase()}`;
    const pdfFileName =
      `${enquiryPre.reference || enquiryPre.id} - Non-Engagement Letter.pdf`.replace(
        /[/\\]/g,
        '_',
      );
    const storedBlob = await storage.putObject(ctx, {
      category: 'documents',
      objectId: docId,
      fileName: pdfFileName,
      contentType: 'application/pdf',
      bytes: pdfBytes,
    });

    const sha256 = createHash('sha256').update(pdfBytes).digest('hex');
    const safeSubject = renderedLetter.subject.replace(/[\r\n]+/g, ' ').trim();
    const textBody = renderedLetter.paragraphs.join('\n\n');
    const htmlBody = renderedLetter.paragraphs
      .map((p) => `<p>${escapeHtmlTextForEmail(p)}</p>`)
      .join('');

    const docRepo = getDocumentRepository();
    const taskRepo = getTaskWorkflowRepository();

    const sysTplId = `TPL-SYS-NON-ENG-${sanitizeTemplateIdSuffix(ctx.tenantId)}`;
    const sysVerId = `${sysTplId}-V1`;

    let txResult;
    try {
      txResult = await intakeRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          'SELECT id FROM public.enquiries WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [ctx.tenantId, enquiryPre.id],
        );

      const existingInTx = await engagementRepo.getDispatchByIdempotencyKeyInTx(
        tx,
        ctx,
        outboxIdempotencyKey,
      );
      if (existingInTx) {
        const existingOutboxInTx = existingInTx.outboxEmailId
          ? await outboxRepo.getOutboxRecordByIdInTx(
              tx,
              ctx,
              existingInTx.outboxEmailId,
            )
          : null;
        if (existingOutboxInTx) {
          return {
            earlyReturn: true as const,
            dispatch: existingInTx,
            outboxRecord: existingOutboxInTx,
            documentId: existingInTx.documentId ?? docId,
            closedTaskIds: [] as string[],
          };
        }
      }

      const nowIso = new Date().toISOString();
      await ensureBuiltInCommunicationTemplateInTx(tx, ctx, docRepo, {
        templateId: sysTplId,
        versionId: sysVerId,
        code: 'SYS-NON-ENG-01',
        name: 'Non-Engagement Letter',
        documentType: NON_ENGAGEMENT_DOCUMENT_TYPE,
        actorId: actor.id,
        nowIso,
        sourceContext: 'client',
      });

      await docRepo.putDocumentInTx(tx, ctx, {
        id: docId,
        tenantId: ctx.tenantId,
        title: `${enquiryPre.reference || enquiryPre.id} — Non-Engagement Letter`,
        fileName: pdfFileName,
        documentType: NON_ENGAGEMENT_DOCUMENT_TYPE,
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: pdfBytes.byteLength,
        fileSha256: sha256,
        templateId: sysTplId,
        templateName: 'Non-Engagement Letter',
        templateVersionId: sysVerId,
        templateVersionNumber: 1,
        storageProvider: storedBlob.storageProvider,
        storageKey: storedBlob.blobKey,
        externalId: storedBlob.externalId ?? null,
        externalVersion: storedBlob.externalVersion ?? null,
        generatedByUserId: actor.id,
        generatedByName: personDisplayName(actor),
        generatedAt: nowIso,
        primaryMatterId: null,
        primaryClientId:
          enquiryPre.linkedOrganisationId ?? enquiryPre.linkedPersonId ?? null,
        primaryEnquiryId: enquiryPre.id,
        recipientPartyId: enquiryPre.linkedPersonId ?? null,
        isDeleted: false,
      });
      await docRepo.putDocumentLinkInTx(tx, ctx, {
        id: `DL-${randomUUID().slice(0, 12).toUpperCase()}`,
        tenantId: ctx.tenantId,
        documentId: docId,
        entityType: 'enquiry',
        entityId: enquiryPre.id,
        linkRole: 'source_enquiry',
        createdAt: nowIso,
      });

      const enqLinkedParties = collectEnquiryLinkedParties(enquiryPre);
      const queued = (
        await enqueueClientEmailWithCorrespondenceInTx(tx, ctx, {
          outbox: {
            idempotencyKey: outboxIdempotencyKey,
            templateKey: 'engagement.non_engagement',
            recipients: { to: [resolvedEmail] },
            subject: safeSubject,
            htmlBody,
            textBody,
            attachments: [
              {
                kind: 'inline',
                fileName: pdfFileName,
                contentType: 'application/pdf',
                contentBytes: pdfBytes,
              },
            ],
            enquiryId: enquiryPre.id,
            createdByPersonId: actor.id,
            correlationId: ctx.correlationId,
          },
          correspondence: {
            category: 'non_engagement',
            enquiryId: enquiryPre.id,
            subject: safeSubject,
            bodyText: textBody,
            senderDisplay: personDisplayName(actor),
            recipients: [resolvedEmail],
            linkedPersonIds: enqLinkedParties.personIds,
            linkedOrganisationIds: enqLinkedParties.organisationIds,
            occurredAt: nowIso,
            loggedById: actor.id,
            attachments: [
              {
                storageMode: 'document_ref',
                documentId: docId,
                fileName: pdfFileName,
                mimeType: 'application/pdf',
                sizeBytes: pdfBytes.byteLength,
                sha256,
                scanStatus: 'clean',
              },
            ],
          },
        })
      ).outbox;

      const dispatchRes = await engagementRepo.createDispatchInTx(tx, ctx, {
        kind: 'non_engagement',
        enquiryId: enquiryPre.id,
        documentId: docId,
        outboxEmailId: queued.record.id,
        recipientEmail: resolvedEmail,
        recipientName: resolvedRecipientName,
        sentAt: nowIso,
        sentByPersonId: actor.id,
        idempotencyKey: outboxIdempotencyKey,
      });

      const closedTaskIds: string[] = [];
      if (!dispatchRes.deduplicated) {
        const linkedTasks = await taskRepo.listTasksLinkedToRecord<Task>(
          ctx,
          'enquiry',
          enquiryPre.id,
        );
        for (const t of linkedTasks) {
          if (t.autoTrigger === 'non_engagement_letter' && isTaskOpen(t)) {
            const prevTaskStatus = t.status;
            const updatedTask: Task = {
              ...t,
              status: 'Done',
              completedAt: nowIso,
              completedById: actor.id,
              updatedAt: nowIso,
              updatedById: actor.id,
            };
            await taskRepo.putTask(ctx, updatedTask);
            closedTaskIds.push(t.id);
            await appendTenantAuditEntries(ctx, [
              {
                recordType: 'task',
                recordId: t.id,
                action: 'status-change',
                field: 'Task completed on non-engagement letter dispatch',
                oldValue: prevTaskStatus,
                newValue: 'Done',
                byId: actor.id,
                at: nowIso,
              },
            ]);
          }
        }

        await appendTenantAuditEntries(ctx, [
          {
            recordType: 'enquiry',
            recordId: enquiryPre.id,
            action: 'update',
            field: 'Non-engagement letter sent',
            oldValue: enquiryPre.status,
            newValue: `reason=${renderedLetter.reasonKey} dispatch=${dispatchRes.record.id} outbox=${queued.record.id}`,
            byId: actor.id,
            at: nowIso,
          },
        ]);
      }

      return {
        earlyReturn: false as const,
        dispatch: dispatchRes.record,
        outboxRecord: queued.record,
        documentId: docId,
        closedTaskIds,
      };
      });
    } catch (txErr) {
      await deleteOrphanDispatchBlobBestEffort(storage, ctx, storedBlob, {
        subjectKind: 'enquiry',
        subjectId: enquiryPre.id,
        documentId: docId,
      });
      throw txErr;
    }

    if (txResult.earlyReturn) {
      await deleteOrphanDispatchBlobBestEffort(storage, ctx, storedBlob, {
        subjectKind: 'enquiry',
        subjectId: enquiryPre.id,
        documentId: docId,
      });
    }

    let finalOutboxRecord = txResult.outboxRecord;
    if (
      !txResult.earlyReturn &&
      options?.drainAfterCommit !== false &&
      !emailProviderDisabled &&
      !hasActiveTenantTransaction(ctx)
    ) {
      try {
        await drainEmailOutboxForTenant(ctx, {
          tenantConfig: tenantCfg,
          outboxRepository: outboxRepo,
          emailSender: options?.emailSender,
          secretReader: options?.secretReader,
          storageProvider: storage,
          actorId: actor.id,
          batchSize: 10,
        });
        const refreshed = await outboxRepo.getOutboxRecordById(
          ctx,
          txResult.outboxRecord.id,
        );
        if (refreshed) {
          finalOutboxRecord = refreshed;
        }
      } catch {
        // Best-effort post-commit drain; email stays pending in email_outbox.
      }
    }

    return {
      ok: true,
      dispatch: txResult.dispatch,
      outboxRecord: finalOutboxRecord,
      documentId: txResult.documentId,
      closedTaskIds: txResult.closedTaskIds,
      emailProviderDisabled,
    };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}
