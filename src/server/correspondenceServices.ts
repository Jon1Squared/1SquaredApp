import 'server-only';

/**
 * Extracted correspondence log service (`src/server/correspondenceServices.ts`).
 *
 * Implements ADR 0048 (`S2-09a`, `R1155`–`R1158`, `R1172`–`R1178`):
 * - Obeys the one-way dependency rule: NEVER imports `./services` or
 *   `./informationBarrierServices` (so both can safely import this module).
 * - Single client-facing outbox + correspondence writer (`enqueueClientEmailWithCorrespondenceInTx`).
 * - Pre-transaction PDF storage with safe orphan deletion (`storeCorrespondencePdfBeforeTx`,
 *   `deleteOrphanCorrespondenceBlobBestEffort`) so PDF bytes are never written while
 *   matters or quotes are locked (`R1173`).
 * - Honest post-commit blob deletion draining (`drainPendingCorrespondenceBlobDeletions`, `R1175`).
 * - Visibility-enforced list, download token, and audit-filtering helpers (`R1157`, `R1178`).
 */

import { randomUUID } from 'node:crypto';
import {
  buildEnquiryVisibleSqlPredicate,
  buildMatterHiddenFromViewerSql,
  buildOrganisationVisibleSql,
  buildPersonVisibleSql,
  buildQuoteVisibleSqlPredicate,
  isInternalOutboxTemplateKey,
  SYSTEM_CHASE_ACTOR_ID,
  TenantDocumentRepository,
  type CorrespondenceAttachmentRecord,
  type CorrespondenceCategory,
  type CorrespondenceChannel,
  type CorrespondenceDirection,
  type CorrespondenceEntryRecord,
  type CorrespondenceVisibilityContext,
  type CreateCorrespondenceAttachmentInput,
  type DocumentStorageProvider,
  type EnqueueEmailOutboxInput,
  type EnqueueEmailOutboxResult,
  type RbacConfiguration,
  type StorageProviderId,
  type StoredBlobMetadata,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
} from '@platform/core';
import { CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE } from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import type { CorrespondencePanelEntry } from '@/domain/correspondenceLabels';
import { maskBankDetailForAudit } from '@/domain/moneyOnAccount';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getCorrespondenceRepository,
  getHrAndRbacRepository,
  getOutboxRepository,
  getPartyRepository,
  resolveCurrentTenantContext,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import { getDocumentStorage } from './documentGenerationServices';
import {
  CORRESPONDENCE_DEFAULT_MAX_ATTACHMENT_BYTES,
  CORRESPONDENCE_MAX_CONFIGURABLE_ATTACHMENT_BYTES,
  CORRESPONDENCE_MIN_ATTACHMENT_BYTES,
} from './fileValidation';
import {
  getDefaultTenantRbacConfig,
  mergeRbacConfigOverlay,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import type { Person, Team } from '@/domain/types';

export const CORRESPONDENCE_PDF_STORAGE_FAILED_CODE =
  'CORRESPONDENCE_PDF_STORAGE_FAILED' as const;

export const CORRESPONDENCE_PDF_STORAGE_ERROR_MESSAGE =
  'Unable to store the PDF attachment for the correspondence log. The email has not been sent. Please try again.';

export interface StoredCorrespondencePdf {
  readonly ref: StoredBlobMetadata;
  readonly storageProvider: StorageProviderId;
  readonly storageKey: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly attachmentInput: CreateCorrespondenceAttachmentInput;
}

export type StoreCorrespondencePdfResult =
  | { readonly ok: true; readonly stored: StoredCorrespondencePdf }
  | { readonly ok: false; readonly code: typeof CORRESPONDENCE_PDF_STORAGE_FAILED_CODE; readonly error: string };

export interface DrainPendingBlobDeletionsResult {
  readonly processed: number;
  readonly deleted: number;
  readonly unavailableLocalFs: number;
  readonly failed: number;
}

export interface LinkedPartyIds {
  readonly personIds: readonly string[];
  readonly organisationIds: readonly string[];
}

function addUniquePartyId(
  id: string | null | undefined,
  personSet: Set<string>,
  orgSet: Set<string>,
  hint?: 'person' | 'organisation',
): void {
  const trimmed = id?.trim();
  if (!trimmed) return;
  if (hint === 'person') {
    personSet.add(trimmed);
    return;
  }
  if (hint === 'organisation') {
    orgSet.add(trimmed);
    return;
  }
  if (trimmed.startsWith('O-')) {
    orgSet.add(trimmed);
  } else if (trimmed.startsWith('P-')) {
    personSet.add(trimmed);
  }
}

export function collectMatterLinkedParties(
  matter:
    | {
        readonly clientId?: string | null;
        readonly clientType?: string | null;
        readonly additionalClientIds?: readonly string[] | null;
        readonly instructingContactId?: string | null;
      }
    | null
    | undefined,
): LinkedPartyIds {
  const personSet = new Set<string>();
  const orgSet = new Set<string>();
  if (!matter) return { personIds: [], organisationIds: [] };
  const clientHint =
    matter.clientType === 'organisation'
      ? 'organisation'
      : matter.clientType === 'person' || matter.clientType === 'individual'
        ? 'person'
        : undefined;
  addUniquePartyId(matter.clientId, personSet, orgSet, clientHint);
  for (const extraId of matter.additionalClientIds ?? []) {
    addUniquePartyId(extraId, personSet, orgSet);
  }
  addUniquePartyId(matter.instructingContactId, personSet, orgSet, 'person');
  return {
    personIds: Array.from(personSet),
    organisationIds: Array.from(orgSet),
  };
}

export function collectEnquiryLinkedParties(
  enquiry:
    | {
        readonly linkedPersonId?: string | null;
        readonly linkedOrganisationId?: string | null;
      }
    | null
    | undefined,
): LinkedPartyIds {
  const personSet = new Set<string>();
  const orgSet = new Set<string>();
  if (!enquiry) return { personIds: [], organisationIds: [] };
  addUniquePartyId(enquiry.linkedPersonId, personSet, orgSet, 'person');
  addUniquePartyId(
    enquiry.linkedOrganisationId,
    personSet,
    orgSet,
    'organisation',
  );
  return {
    personIds: Array.from(personSet),
    organisationIds: Array.from(orgSet),
  };
}

export function collectQuoteLinkedParties(
  quote:
    | {
        readonly linkedPersonId?: string | null;
        readonly linkedOrganisationId?: string | null;
        readonly clientPersonId?: string | null;
        readonly clientOrganisationId?: string | null;
      }
    | null
    | undefined,
): LinkedPartyIds {
  const personSet = new Set<string>();
  const orgSet = new Set<string>();
  if (!quote) return { personIds: [], organisationIds: [] };
  addUniquePartyId(quote.linkedPersonId, personSet, orgSet, 'person');
  addUniquePartyId(quote.clientPersonId, personSet, orgSet, 'person');
  addUniquePartyId(
    quote.linkedOrganisationId,
    personSet,
    orgSet,
    'organisation',
  );
  addUniquePartyId(
    quote.clientOrganisationId,
    personSet,
    orgSet,
    'organisation',
  );
  return {
    personIds: Array.from(personSet),
    organisationIds: Array.from(orgSet),
  };
}

export function mergeLinkedParties(
  ...groups: readonly LinkedPartyIds[]
): LinkedPartyIds {
  const personSet = new Set<string>();
  const orgSet = new Set<string>();
  for (const g of groups) {
    for (const id of g.personIds) if (id.trim()) personSet.add(id.trim());
    for (const id of g.organisationIds) if (id.trim()) orgSet.add(id.trim());
  }
  return {
    personIds: Array.from(personSet),
    organisationIds: Array.from(orgSet),
  };
}

function sanitiseErrorCode(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) {
      return code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64);
    }
    if (err instanceof Error && err.name) {
      return err.name.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64);
    }
  }
  return fallback;
}

/**
 * Stores a rendered PDF in the tenant's `'correspondence'` storage category **before**
 * opening a database transaction (`R1173`). Never call while matters or quotes are locked.
 */
export async function storeCorrespondencePdfBeforeTx(
  ctx: TenantContext,
  storage: DocumentStorageProvider,
  input: {
    readonly objectId: string;
    readonly fileName: string;
    readonly pdfBytes: Uint8Array;
  },
): Promise<StoreCorrespondencePdfResult> {
  try {
    const stored = await storage.putObject(ctx, {
      category: 'correspondence',
      objectId: input.objectId,
      fileName: input.fileName,
      contentType: 'application/pdf',
      bytes: input.pdfBytes,
    });
    if (stored.scanStatus !== 'clean') {
      await deleteOrphanCorrespondenceBlobBestEffort(storage, ctx, stored, {
        subjectKind: 'correspondence',
        subjectId: input.objectId,
      });
      return {
        ok: false,
        code: CORRESPONDENCE_PDF_STORAGE_FAILED_CODE,
        error: CORRESPONDENCE_PDF_STORAGE_ERROR_MESSAGE,
      };
    }
    return {
      ok: true,
      stored: {
        ref: stored,
        storageProvider: stored.storageProvider,
        storageKey: stored.blobKey,
        fileName: input.fileName,
        mimeType: 'application/pdf',
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        attachmentInput: {
          storageMode: 'correspondence_blob',
          storageProvider: stored.storageProvider,
          storageKey: stored.blobKey,
          fileName: input.fileName,
          mimeType: 'application/pdf',
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
          scanStatus: 'clean',
        },
      },
    };
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: 'correspondence.pdf_storage_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        objectId: input.objectId,
        errorCode: sanitiseErrorCode(err, 'STORAGE_PUT_FAILED'),
      }),
    );
    return {
      ok: false,
      code: CORRESPONDENCE_PDF_STORAGE_FAILED_CODE,
      error: CORRESPONDENCE_PDF_STORAGE_ERROR_MESSAGE,
    };
  }
}

export async function deleteOrphanCorrespondenceBlobBestEffort(
  storage: DocumentStorageProvider,
  ctx: TenantContext,
  ref: { readonly blobKey: string; readonly externalId?: string } | null | undefined,
  meta: {
    readonly subjectKind: string;
    readonly subjectId: string;
  },
): Promise<void> {
  if (!ref?.blobKey) return;
  try {
    await storage.deleteObject(ctx, {
      blobKey: ref.blobKey,
      ...(ref.externalId ? { externalId: ref.externalId } : {}),
    });
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: 'correspondence.orphan_blob_delete_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        subjectKind: meta.subjectKind,
        subjectId: meta.subjectId,
        errorCode: sanitiseErrorCode(err, 'ORPHAN_BLOB_DELETE_FAILED'),
      }),
    );
  }
}

export interface EnqueueClientEmailWithCorrespondenceInput {
  readonly outbox: EnqueueEmailOutboxInput;
  readonly correspondence: {
    readonly category: CorrespondenceCategory;
    readonly channel?: CorrespondenceChannel;
    readonly direction?: CorrespondenceDirection;
    readonly matterId?: string | null;
    readonly enquiryId?: string | null;
    readonly quoteId?: string | null;
    readonly subject: string;
    readonly summary?: string;
    readonly bodyText: string;
    readonly senderDisplay: string;
    readonly recipients?: readonly string[];
    readonly linkedPersonIds?: readonly string[];
    readonly linkedOrganisationIds?: readonly string[];
    readonly occurredAt?: string;
    readonly loggedById?: string;
    readonly attachments?: readonly CreateCorrespondenceAttachmentInput[];
  };
}

function maskBankDetailsInCorrespondenceBody(
  category: CorrespondenceCategory,
  bodyText: string,
): string {
  if (
    category !== 'money_on_account' &&
    category !== 'money_on_account_chase'
  ) {
    return bodyText;
  }
  return bodyText.replace(
    /^(Sort code|Account number|IBAN|BIC):[ \t]*(.*)$/gim,
    (_match, rawLabel: string, rawValue: string) => {
      const lower = rawLabel.toLowerCase();
      if (lower === 'sort code') {
        return `${rawLabel}: ${maskBankDetailForAudit(rawValue, 'sortCode')}`;
      }
      if (lower === 'account number') {
        return `${rawLabel}: ${maskBankDetailForAudit(rawValue, 'accountNumber')}`;
      }
      if (lower === 'iban') {
        return `${rawLabel}: ${maskBankDetailForAudit(rawValue, 'iban')}`;
      }
      return `${rawLabel}: [redacted]`;
    },
  );
}

/**
 * Shared `R1188` / `R1199` helper: resolves a converted matter ID for an enquiry or quote
 * inside the caller's transaction and merges linked person/organisation IDs from the
 * resolved matter so information barriers propagate consistently across automatic emails,
 * manual entries, and refiled copies.
 */
async function resolveConvertedMatterAndLinkedPartiesInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  input: {
    readonly matterId?: string | null;
    readonly enquiryId?: string | null;
    readonly quoteId?: string | null;
    readonly linkedPersonIds?: readonly string[];
    readonly linkedOrganisationIds?: readonly string[];
  },
): Promise<{
  readonly matterId: string | null;
  readonly linkedPersonIds: readonly string[];
  readonly linkedOrganisationIds: readonly string[];
}> {
  let resolvedMatterId = input.matterId?.trim() || null;
  const resolvedEnquiryId = input.enquiryId?.trim() || null;
  const resolvedQuoteId = input.quoteId?.trim() || null;

  if (!resolvedMatterId && resolvedQuoteId) {
    const qRes = await tx.query<{
      converted_matter_id: string | null;
      source_enquiry_id: string | null;
    }>(
      `SELECT converted_matter_id, source_enquiry_id
         FROM public.quotes
        WHERE tenant_id = $1 AND id = $2
        LIMIT 1`,
      [ctx.tenantId, resolvedQuoteId],
    );
    const qRow = qRes.rows[0];
    if (qRow?.converted_matter_id) {
      resolvedMatterId = qRow.converted_matter_id;
    } else if (qRow?.source_enquiry_id) {
      const eFromQRes = await tx.query<{ converted_matter_id: string | null }>(
        `SELECT converted_matter_id
           FROM public.enquiries
          WHERE tenant_id = $1 AND id = $2
          LIMIT 1`,
        [ctx.tenantId, qRow.source_enquiry_id],
      );
      if (eFromQRes.rows[0]?.converted_matter_id) {
        resolvedMatterId = eFromQRes.rows[0].converted_matter_id;
      }
    }
  }
  if (!resolvedMatterId && resolvedEnquiryId) {
    const eRes = await tx.query<{ converted_matter_id: string | null }>(
      `SELECT converted_matter_id
         FROM public.enquiries
        WHERE tenant_id = $1 AND id = $2
        LIMIT 1`,
      [ctx.tenantId, resolvedEnquiryId],
    );
    if (eRes.rows[0]?.converted_matter_id) {
      resolvedMatterId = eRes.rows[0].converted_matter_id;
    }
  }

  let linkedPersonIds: readonly string[] = input.linkedPersonIds ?? [];
  let linkedOrganisationIds: readonly string[] =
    input.linkedOrganisationIds ?? [];
  if (resolvedMatterId) {
    const mRes = await tx.query<{
      client_id: string | null;
      client_type: string | null;
      additional_client_ids_json: unknown;
      instructing_contact_id: string | null;
    }>(
      `SELECT client_id, client_type, additional_client_ids_json, instructing_contact_id
         FROM public.matters
        WHERE tenant_id = $1 AND id = $2
        LIMIT 1`,
      [ctx.tenantId, resolvedMatterId],
    );
    const mRow = mRes.rows[0];
    if (mRow) {
      const merged = mergeLinkedParties(
        { personIds: linkedPersonIds, organisationIds: linkedOrganisationIds },
        collectMatterLinkedParties({
          clientId: mRow.client_id,
          clientType: mRow.client_type,
          additionalClientIds: Array.isArray(mRow.additional_client_ids_json)
            ? (mRow.additional_client_ids_json as string[])
            : null,
          instructingContactId: mRow.instructing_contact_id,
        }),
      );
      linkedPersonIds = merged.personIds;
      linkedOrganisationIds = merged.organisationIds;
    }
  }

  return {
    matterId: resolvedMatterId,
    linkedPersonIds,
    linkedOrganisationIds,
  };
}

/**
 * Single shared writer for all client-facing outbound emails (`ADR 0048 §2.4`).
 * Queues the `public.email_outbox` row and inserts its permanent `public.correspondence_entries`
 * record inside the SAME PostgreSQL transaction (`delivery_status = 'queued'`).
 * Deduplicates idempotent replays cleanly without duplicating entries or attachments.
 * Refuses internal notification template keys so barrier attribution is never bypassed.
 */
export async function enqueueClientEmailWithCorrespondenceInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  input: EnqueueClientEmailWithCorrespondenceInput,
): Promise<{
  readonly outbox: EnqueueEmailOutboxResult;
  readonly correspondence: CorrespondenceEntryRecord;
  readonly correspondenceCreated: boolean;
}> {
  if (isInternalOutboxTemplateKey(input.outbox.templateKey)) {
    throw new Error(
      `CORRESPONDENCE_INTERNAL_TEMPLATE_FORBIDDEN: Internal template "${input.outbox.templateKey}" must use the internal notification delivery route.`,
    );
  }
  const outboxRepo = getOutboxRepository();
  const corrRepo = getCorrespondenceRepository();

  const outbox = await outboxRepo.enqueueEmailInTx(tx, ctx, {
    ...input.outbox,
    templateKey: input.outbox.templateKey,
  });
  const recipients =
    input.correspondence.recipients ?? [
      ...input.outbox.recipients.to,
      ...(input.outbox.recipients.cc ?? []),
      ...(input.outbox.recipients.bcc ?? []),
    ];
  const loggedById =
    input.correspondence.loggedById?.trim() ||
    input.outbox.createdByPersonId?.trim() ||
    SYSTEM_CHASE_ACTOR_ID;
  const safeBodyText = maskBankDetailsInCorrespondenceBody(
    input.correspondence.category,
    input.correspondence.bodyText,
  );

  const resolvedEnquiryId =
    input.correspondence.enquiryId ?? input.outbox.enquiryId ?? null;
  const resolvedQuoteId =
    input.correspondence.quoteId ?? input.outbox.quoteId ?? null;
  const resolvedLinkage = await resolveConvertedMatterAndLinkedPartiesInTx(
    tx,
    ctx,
    {
      matterId: input.correspondence.matterId ?? input.outbox.matterId ?? null,
      enquiryId: resolvedEnquiryId,
      quoteId: resolvedQuoteId,
      linkedPersonIds: input.correspondence.linkedPersonIds ?? [],
      linkedOrganisationIds: input.correspondence.linkedOrganisationIds ?? [],
    },
  );
  const resolvedMatterId = resolvedLinkage.matterId;
  const linkedPersonIds = resolvedLinkage.linkedPersonIds;
  const linkedOrganisationIds = resolvedLinkage.linkedOrganisationIds;

  const { entry, created } = await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
    outboxId: outbox.record.id,
    outboxTemplateKey: input.outbox.templateKey,
    category: input.correspondence.category,
    channel: input.correspondence.channel ?? 'email',
    direction: input.correspondence.direction ?? 'outbound',
    matterId: resolvedMatterId,
    enquiryId: resolvedEnquiryId,
    quoteId: resolvedQuoteId,
    subject: input.correspondence.subject,
    summary: input.correspondence.summary ?? '',
    bodyText: safeBodyText,
    senderDisplay: input.correspondence.senderDisplay,
    recipients,
    linkedPersonIds,
    linkedOrganisationIds,
    occurredAt: input.correspondence.occurredAt,
    loggedById,
    attachments: input.correspondence.attachments ?? [],
  });

  return {
    outbox,
    correspondence: entry,
    correspondenceCreated: created,
  };
}

/**
 * Drains `pending` and `unavailable_local_fs` correspondence blob deletion rows
 * **after** the anonymisation transaction has committed (`R1155`, `R1175`).
 *
 * - On `local-fs`, checks `objectExists` before `deleteObject`. Missing files are
 *   marked `'unavailable_local_fs'`, never `'deleted'`.
 * - Each row is isolated in its own `try/catch` so one failure never stops the rest.
 * - Reports zero-PII counts only.
 */
export async function drainPendingCorrespondenceBlobDeletions(
  ctx: TenantContext,
  options?: {
    readonly storage?: DocumentStorageProvider;
    readonly tenantConfig?: TenantConfiguration;
    readonly limit?: number;
  },
): Promise<DrainPendingBlobDeletionsResult> {
  const corrRepo = getCorrespondenceRepository();
  const pending = await corrRepo.listPendingBlobDeletions(
    ctx,
    options?.limit ?? 100,
  );
  if (pending.length === 0) {
    return {
      processed: 0,
      deleted: 0,
      unavailableLocalFs: 0,
      failed: 0,
    };
  }

  const tenantCfg = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const storage = options?.storage ?? getDocumentStorage(tenantCfg);

  let deleted = 0;
  let unavailableLocalFs = 0;
  let failed = 0;

  for (const row of pending) {
    try {
      if (storage.providerId === 'local-fs' && storage.objectExists) {
        const exists = await storage.objectExists(ctx, {
          blobKey: row.storageKey,
        });
        if (!exists) {
          await corrRepo.markBlobDeletionOutcome(ctx, {
            id: row.id,
            status: 'unavailable_local_fs',
            lastErrorCode: 'LOCAL_FILE_NOT_FOUND',
          });
          unavailableLocalFs += 1;
          continue;
        }
      }

      await storage.deleteObject(ctx, { blobKey: row.storageKey });
      await corrRepo.markBlobDeletionOutcome(ctx, {
        id: row.id,
        status: 'deleted',
        lastErrorCode: null,
        deletedAt: new Date().toISOString(),
      });
      deleted += 1;
    } catch (err) {
      failed += 1;
      const errCode = sanitiseErrorCode(err, 'BLOB_DELETE_FAILED');
      await corrRepo
        .markBlobDeletionOutcome(ctx, {
          id: row.id,
          status: 'pending',
          lastErrorCode: errCode,
        })
        .catch(() => undefined);
      console.warn(
        JSON.stringify({
          event: 'correspondence.blob_deletion_failed',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          deletionId: row.id,
          errorCode: errCode,
        }),
      );
    }
  }

  return {
    processed: pending.length,
    deleted,
    unavailableLocalFs,
    failed,
  };
}

async function resolveViewerCorrespondenceVisibility(
  ctx: TenantContext,
  actorId: string | null | undefined,
  tenantConfig?: TenantConfiguration,
): Promise<{
  readonly visibility: CorrespondenceVisibilityContext;
  readonly canDownloadAttachments: boolean;
}> {
  if (!actorId?.trim()) {
    return {
      visibility: {
        viewerPersonId: null,
        hasRestrictedAccess: false,
        canViewQuotes: false,
        canViewMoneyOnAccount: false,
        canViewFinanceMatter: false,
      },
      canDownloadAttachments: false,
    };
  }
  const hrRepo = getHrAndRbacRepository();
  const [people, teams, rbacOverride] = await Promise.all([
    getPartyRepository().listAllPeople<Person>(ctx, {
      employeesAndLeaversOnly: true,
    }),
    hrRepo.listAllTeams<Team>(ctx),
    hrRepo.getRbacConfigOverride<RbacConfiguration>(ctx),
  ]);
  const effectiveCfg = tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, tenantConfig)
    : getActiveTenantConfiguration();
  void effectiveCfg;
  const baseRbac = getDefaultTenantRbacConfig(ctx.tenantId);
  const rbac = rbacOverride
    ? mergeRbacConfigOverlay(baseRbac, rbacOverride)
    : baseRbac;
  const actor = people.find((p) => p.id === actorId) ?? null;
  const permSet = resolvePersonPermissionSet(actor, {
    tenantId: ctx.tenantId,
    context: ctx,
    allPeople: people,
    teams,
    config: { rbac },
    tokenRoles: ctx.actorRoles,
  });
  return {
    visibility: {
      viewerPersonId: actorId,
      hasRestrictedAccess: permSet.permissions.has('matter:restricted:access'),
      canViewQuotes: permSet.permissions.has('quote:view'),
      canViewMoneyOnAccount: permSet.permissions.has('money_on_account:view'),
      canViewFinanceMatter: permSet.permissions.has('finance:view_matter'),
    },
    canDownloadAttachments:
      permSet.permissions.has('document:download') ||
      permSet.permissions.has('document:view'),
  };
}

export async function listVisibleCorrespondenceForParent(
  ctx: TenantContext,
  actorId: string | null | undefined,
  input: {
    readonly parentType: 'matter' | 'enquiry' | 'quote';
    readonly parentId: string;
    readonly limit?: number;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{
  readonly entries: readonly CorrespondenceEntryRecord[];
  readonly canDownloadAttachments: boolean;
}> {
  const { visibility, canDownloadAttachments } =
    await resolveViewerCorrespondenceVisibility(
      ctx,
      actorId,
      input.tenantConfig,
    );
  const entries = await getCorrespondenceRepository().listVisibleEntriesForParent(
    ctx,
    {
      parentType: input.parentType,
      parentId: input.parentId,
      visibility,
      limit: input.limit,
    },
  );
  return { entries, canDownloadAttachments };
}

export function toCorrespondencePanelEntry(
  entry: CorrespondenceEntryRecord,
): CorrespondencePanelEntry {
  return {
    id: entry.id,
    channel: entry.channel,
    direction: entry.direction,
    category: entry.category,
    subject: entry.subject,
    bodyText: entry.bodyText,
    senderDisplay: entry.senderDisplay,
    recipients: [...entry.recipients],
    occurredAt: entry.occurredAt,
    deliveryStatus: entry.deliveryStatus,
    attachments: entry.attachments.map((att) => ({
      id: att.id,
      fileName: att.fileName,
      isAnonymised: Boolean(att.anonymisedAt),
    })),
  };
}

/**
 * Shared loader helper used by Matter, Enquiry, and Quote pages (`R1189`, `R1190`).
 * Fetches `limit + 1` visible entries to detect truncation strictly among entries
 * the viewer can see, and strips all internal storage/outbox/party fields.
 */
export async function loadCorrespondencePanelDataForParent(
  ctx: TenantContext,
  actorId: string | null | undefined,
  input: {
    readonly parentType: 'matter' | 'enquiry' | 'quote';
    readonly parentId: string;
    readonly limit?: number;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{
  readonly correspondenceEntries: CorrespondencePanelEntry[];
  readonly correspondenceHasMore: boolean;
  readonly canDownloadCorrespondenceAttachments: boolean;
}> {
  const displayLimit = Math.min(Math.max(input.limit ?? 100, 1), 499);
  const corr = await listVisibleCorrespondenceForParent(ctx, actorId, {
    parentType: input.parentType,
    parentId: input.parentId,
    limit: displayLimit + 1,
    tenantConfig: input.tenantConfig,
  });
  const hasMore = corr.entries.length > displayLimit;
  const visibleSlice = hasMore ? corr.entries.slice(0, displayLimit) : corr.entries;
  return {
    correspondenceEntries: visibleSlice.map(toCorrespondencePanelEntry),
    correspondenceHasMore: hasMore,
    canDownloadCorrespondenceAttachments: corr.canDownloadAttachments,
  };
}

export async function issueCorrespondenceAttachmentDownloadToken(
  input: { readonly attachmentId: string },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly storageProvider?: DocumentStorageProvider;
  },
): Promise<
  | { readonly ok: true; readonly token: string; readonly downloadUrl: string; readonly fileName: string }
  | { readonly ok: false; readonly code: 'NOT_FOUND'; readonly error: string }
  | ActionDenied
> {
  const ctx = options?.tenantCtx ?? resolveCurrentTenantContext();
  if (!ctx || !byId?.trim()) {
    return buildActionDenied(
      'UNAUTHENTICATED',
      'Authentication required to download correspondence attachments.',
    );
  }
  const cleanId = input.attachmentId?.trim() ?? '';
  if (!cleanId) {
    return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
  }

  const tenantCfg = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const { visibility, canDownloadAttachments } =
    await resolveViewerCorrespondenceVisibility(ctx, byId, tenantCfg);
  if (!canDownloadAttachments) {
    return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
  }

  const found = await getCorrespondenceRepository().getVisibleAttachmentById(
    ctx,
    { attachmentId: cleanId, visibility },
  );
  if (!found || found.attachment.anonymisedAt) {
    return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
  }

  const storage = options?.storageProvider ?? getDocumentStorage(tenantCfg);
  let blobKey: string | null = null;
  let externalId: string | undefined;
  if (found.attachment.storageMode === 'document_ref') {
    if (!found.attachment.documentId) {
      return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
    }
    const doc = await new TenantDocumentRepository().getDocumentById(
      ctx,
      found.attachment.documentId,
      {
        viewerId: byId,
        hasRestrictedMatterAccess: visibility.hasRestrictedAccess,
      },
    );
    if (!doc || doc.isDeleted) {
      return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
    }
    blobKey = doc.storageKey;
    externalId = doc.externalId ?? undefined;
  } else {
    blobKey = found.attachment.storageKey;
  }

  if (!blobKey) {
    return { ok: false, code: 'NOT_FOUND', error: 'Attachment not found.' };
  }

  const scoped = await storage.issueScopedDownloadToken(
    ctx,
    {
      blobKey,
      ...(externalId ? { externalId } : {}),
      fileName: found.attachment.fileName,
      documentId: found.attachment.id,
    },
    300,
  );

  return {
    ok: true,
    token: scoped.token,
    downloadUrl: `/api/correspondence/download?token=${encodeURIComponent(scoped.token)}`,
    fileName: found.attachment.fileName,
  };
}

export async function resolveCorrespondenceAttachmentDownload(
  input: { readonly token: string },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly storageProvider?: DocumentStorageProvider;
  },
): Promise<
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly attachment: CorrespondenceAttachmentRecord;
    }
  | { readonly ok: false; readonly code: 'NOT_FOUND'; readonly error: string }
> {
  const notFound = {
    ok: false as const,
    code: 'NOT_FOUND' as const,
    error: 'Attachment not found.',
  };
  const ctx = options?.tenantCtx ?? resolveCurrentTenantContext();
  if (!ctx || !byId?.trim()) return notFound;
  const cleanToken = input.token?.trim() ?? '';
  if (!cleanToken) return notFound;

  const tenantCfg = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const storage = options?.storageProvider ?? getDocumentStorage(tenantCfg);

  let verified: {
    blobKey: string;
    fileName: string;
    sub: string;
    documentId?: string;
  };
  try {
    verified = await storage.verifyScopedDownloadToken(ctx, cleanToken);
  } catch {
    return notFound;
  }

  const attachmentId = verified.documentId?.trim() ?? '';
  if (!attachmentId) return notFound;

  const { visibility, canDownloadAttachments } =
    await resolveViewerCorrespondenceVisibility(ctx, byId, tenantCfg);
  if (!canDownloadAttachments) return notFound;

  const found = await getCorrespondenceRepository().getVisibleAttachmentById(
    ctx,
    { attachmentId, visibility },
  );
  if (!found || found.attachment.anonymisedAt) return notFound;

  let blobKey: string | null = null;
  let externalId: string | undefined;
  if (found.attachment.storageMode === 'document_ref') {
    if (!found.attachment.documentId) return notFound;
    const doc = await new TenantDocumentRepository().getDocumentById(
      ctx,
      found.attachment.documentId,
      {
        viewerId: byId,
        hasRestrictedMatterAccess: visibility.hasRestrictedAccess,
      },
    );
    if (!doc || doc.isDeleted) return notFound;
    blobKey = doc.storageKey;
    externalId = doc.externalId ?? undefined;
  } else {
    blobKey = found.attachment.storageKey;
  }

  if (!blobKey || blobKey !== verified.blobKey) return notFound;

  try {
    const bytes = await storage.getObjectBytes(ctx, {
      blobKey,
      ...(externalId ? { externalId } : {}),
    });
    return { ok: true, bytes, attachment: found.attachment };
  } catch {
    return notFound;
  }
}

// ============================================================================
// S2-09b: Config limit, manual entries, uploads, misfiled & refiling
// ============================================================================

export type CorrespondenceParentType = 'matter' | 'enquiry' | 'quote';

export const MANUAL_SUBJECT_MAX_CHARS = 300;
export const MANUAL_SUMMARY_MAX_CHARS = 2_000;
export const MANUAL_BODY_MAX_CHARS = 20_000;

const VALID_CHANNELS = new Set<CorrespondenceChannel>([
  'email',
  'letter',
  'phone',
  'meeting',
  'portal',
  'other',
]);

const VALID_DIRECTIONS = new Set<CorrespondenceDirection>([
  'outbound',
  'inbound',
  'internal_note',
]);

const VALID_CATEGORIES = new Set<CorrespondenceCategory>([
  'general',
  'enquiry',
  'quote',
  'quote_chase',
  'client_care',
  'non_engagement',
  'money_on_account',
  'money_on_account_chase',
  'chase',
  'costs_update',
  'third_party',
]);

export function resolveEffectiveCorrespondenceMaxAttachmentBytes(
  tenantConfig?: TenantConfiguration | null,
): number {
  const cfg = tenantConfig ?? getActiveTenantConfiguration();
  const raw = cfg.correspondence?.maxAttachmentSizeBytes;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw)
  ) {
    return CORRESPONDENCE_DEFAULT_MAX_ATTACHMENT_BYTES;
  }
  return Math.min(
    Math.max(raw, CORRESPONDENCE_MIN_ATTACHMENT_BYTES),
    CORRESPONDENCE_MAX_CONFIGURABLE_ATTACHMENT_BYTES,
  );
}

export function isCategoryAllowedForVisibility(
  category: CorrespondenceCategory,
  visibility: CorrespondenceVisibilityContext,
): boolean {
  if (category === 'quote' || category === 'quote_chase') {
    return visibility.canViewQuotes;
  }
  if (
    category === 'money_on_account' ||
    category === 'money_on_account_chase'
  ) {
    return visibility.canViewMoneyOnAccount;
  }
  if (category === 'costs_update') {
    return visibility.canViewFinanceMatter;
  }
  return true;
}

interface ViewerFullCorrespondenceAccess {
  readonly actor: Person | null;
  readonly visibility: CorrespondenceVisibilityContext;
  readonly canDownloadAttachments: boolean;
  readonly canEditMatter: boolean;
  readonly canEditEnquiry: boolean;
  readonly canEditQuote: boolean;
}

async function resolveViewerFullCorrespondenceAccess(
  ctx: TenantContext,
  actorId: string | null | undefined,
  tenantConfig?: TenantConfiguration,
): Promise<ViewerFullCorrespondenceAccess> {
  if (!actorId?.trim()) {
    return {
      actor: null,
      visibility: {
        viewerPersonId: null,
        hasRestrictedAccess: false,
        canViewQuotes: false,
        canViewMoneyOnAccount: false,
        canViewFinanceMatter: false,
      },
      canDownloadAttachments: false,
      canEditMatter: false,
      canEditEnquiry: false,
      canEditQuote: false,
    };
  }
  const hrRepo = getHrAndRbacRepository();
  const [people, teams, rbacOverride] = await Promise.all([
    getPartyRepository().listAllPeople<Person>(ctx, {
      employeesAndLeaversOnly: true,
    }),
    hrRepo.listAllTeams<Team>(ctx),
    hrRepo.getRbacConfigOverride<RbacConfiguration>(ctx),
  ]);
  const effectiveCfg = tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, tenantConfig)
    : getActiveTenantConfiguration();
  void effectiveCfg;
  const baseRbac = getDefaultTenantRbacConfig(ctx.tenantId);
  const rbac = rbacOverride
    ? mergeRbacConfigOverlay(baseRbac, rbacOverride)
    : baseRbac;
  const actor = people.find((p) => p.id === actorId) ?? null;
  const permSet = resolvePersonPermissionSet(actor, {
    tenantId: ctx.tenantId,
    context: ctx,
    allPeople: people,
    teams,
    config: { rbac },
    tokenRoles: ctx.actorRoles,
  });
  return {
    actor,
    visibility: {
      viewerPersonId: actorId,
      hasRestrictedAccess: permSet.permissions.has('matter:restricted:access'),
      canViewQuotes: permSet.permissions.has('quote:view'),
      canViewMoneyOnAccount: permSet.permissions.has('money_on_account:view'),
      canViewFinanceMatter: permSet.permissions.has('finance:view_matter'),
    },
    canDownloadAttachments:
      permSet.permissions.has('document:download') ||
      permSet.permissions.has('document:view'),
    canEditMatter: permSet.permissions.has('matter:edit'),
    canEditEnquiry: permSet.permissions.has('enquiry:edit'),
    canEditQuote: permSet.permissions.has('quote:edit'),
  };
}

function canEditParentType(
  access: ViewerFullCorrespondenceAccess,
  parentType: CorrespondenceParentType,
): boolean {
  if (parentType === 'matter') return access.canEditMatter;
  if (parentType === 'enquiry') return access.canEditEnquiry;
  return access.canEditQuote;
}

export interface ManualCorrespondenceInput {
  readonly parentType: CorrespondenceParentType;
  readonly parentId: string;
  readonly channel: CorrespondenceChannel;
  readonly direction: CorrespondenceDirection;
  readonly category: CorrespondenceCategory;
  readonly subject: string;
  readonly summary?: string;
  readonly bodyText?: string;
  readonly senderDisplay?: string;
  readonly recipients?: readonly string[];
  readonly linkedPersonIds?: readonly string[];
  readonly linkedOrganisationIds?: readonly string[];
  readonly occurredAt: string;
  readonly requestKey?: string | null;
}

export interface CorrespondenceFilePayload {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export type ManualCorrespondenceFailureCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'ANONYMISED_RECORD'
  | 'CONFLICT';

export type ManualCorrespondenceResult =
  | {
      readonly ok: true;
      readonly entry: CorrespondenceEntryRecord;
      readonly created: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ManualCorrespondenceFailureCode;
      readonly error: string;
    }
  | ActionDenied;

const UNIFORM_RECORD_NOT_FOUND = {
  ok: false as const,
  code: 'NOT_FOUND' as const,
  error: 'Record not found.',
};

const ANONYMISED_PARENT_ERROR = {
  ok: false as const,
  code: 'ANONYMISED_RECORD' as const,
  error:
    'Correspondence cannot be logged on or refiled to an anonymised enquiry or quote.',
};

function normaliseUniqueIds(ids: readonly string[] | undefined): string[] {
  if (!ids) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function validateManualInputFields(
  input: ManualCorrespondenceInput,
): { ok: true; occurredAtIso: string } | { ok: false; error: string } {
  if (!VALID_CHANNELS.has(input.channel)) {
    return { ok: false, error: 'Please choose a valid channel.' };
  }
  if (!VALID_DIRECTIONS.has(input.direction)) {
    return { ok: false, error: 'Please choose a valid direction.' };
  }
  if (!VALID_CATEGORIES.has(input.category)) {
    return { ok: false, error: 'Please choose a valid category.' };
  }
  const subject = (input.subject ?? '').trim();
  if (!subject) {
    return { ok: false, error: 'Please enter a subject.' };
  }
  if (subject.length > MANUAL_SUBJECT_MAX_CHARS) {
    return {
      ok: false,
      error: `Subject must be ${MANUAL_SUBJECT_MAX_CHARS} characters or fewer.`,
    };
  }
  const summary = input.summary ?? '';
  if (summary.length > MANUAL_SUMMARY_MAX_CHARS) {
    return {
      ok: false,
      error: `Summary must be ${MANUAL_SUMMARY_MAX_CHARS} characters or fewer.`,
    };
  }
  const bodyText = input.bodyText ?? '';
  if (bodyText.length > MANUAL_BODY_MAX_CHARS) {
    return {
      ok: false,
      error: `Message text must be ${MANUAL_BODY_MAX_CHARS} characters or fewer.`,
    };
  }
  const rawOccurredAt = (input.occurredAt ?? '').trim();
  const parsedMs = rawOccurredAt ? Date.parse(rawOccurredAt) : NaN;
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: 'Please enter a valid date and time.' };
  }
  if (parsedMs > Date.now()) {
    return { ok: false, error: 'The date and time cannot be in the future.' };
  }
  if (
    input.parentType !== 'matter' &&
    input.parentType !== 'enquiry' &&
    input.parentType !== 'quote'
  ) {
    return { ok: false, error: 'Please choose a valid parent record.' };
  }
  if (!input.parentId?.trim()) {
    return { ok: false, error: 'A parent record is required.' };
  }
  return { ok: true, occurredAtIso: new Date(parsedMs).toISOString() };
}

/**
 * Locks and verifies a parent record (`matter`, `enquiry`, or `quote`) inside the caller's
 * transaction following existing lock order (`enquiries` before `quotes`, `R1200`), checks
 * visibility and non-anonymised state, and returns the parent's linked parties.
 */
async function lockAndCheckParentForWriteInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  access: ViewerFullCorrespondenceAccess,
  parentType: CorrespondenceParentType,
  parentId: string,
): Promise<
  | {
      readonly ok: true;
      readonly matterId: string | null;
      readonly enquiryId: string | null;
      readonly quoteId: string | null;
      readonly linkedParties: LinkedPartyIds;
    }
  | { readonly ok: false; readonly code: 'NOT_FOUND' | 'ANONYMISED_RECORD'; readonly error: string }
> {
  const viewerId = access.visibility.viewerPersonId ?? '';
  const hasRestricted = access.visibility.hasRestrictedAccess;

  if (parentType === 'matter') {
    const res = await tx.query<{
      id: string;
      client_id: string | null;
      client_type: string | null;
      additional_client_ids_json: unknown;
      instructing_contact_id: string | null;
    }>(
      `SELECT m.id, m.client_id, m.client_type, m.additional_client_ids_json, m.instructing_contact_id
         FROM public.matters m
        WHERE m.tenant_id = $1
          AND m.id = $4
          AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 3)}
        LIMIT 1`,
      [ctx.tenantId, viewerId, hasRestricted, parentId],
    );
    const row = res.rows[0];
    if (!row) return UNIFORM_RECORD_NOT_FOUND;
    return {
      ok: true,
      matterId: row.id,
      enquiryId: null,
      quoteId: null,
      linkedParties: collectMatterLinkedParties({
        clientId: row.client_id,
        clientType: row.client_type,
        additionalClientIds: Array.isArray(row.additional_client_ids_json)
          ? (row.additional_client_ids_json as string[])
          : null,
        instructingContactId: row.instructing_contact_id,
      }),
    };
  }

  if (parentType === 'enquiry') {
    // R1200: Lock enquiry row first so logging and anonymisation cannot pass each other.
    const lockRes = await tx.query<{
      id: string;
      anonymised_at: Date | string | null;
      linked_person_id: string | null;
      linked_organisation_id: string | null;
      converted_matter_id: string | null;
    }>(
      `SELECT e.id, e.anonymised_at, e.linked_person_id, e.linked_organisation_id, e.converted_matter_id
         FROM public.enquiries e
        WHERE e.tenant_id = $1
          AND e.id = $2
        FOR UPDATE`,
      [ctx.tenantId, parentId],
    );
    const locked = lockRes.rows[0];
    if (!locked) return UNIFORM_RECORD_NOT_FOUND;

    const visRes = await tx.query<{ id: string }>(
      `SELECT e.id
         FROM public.enquiries e
        WHERE e.tenant_id = $1
          AND e.id = $4
          AND ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}
        LIMIT 1`,
      [ctx.tenantId, viewerId, hasRestricted, parentId],
    );
    if (!visRes.rows[0]) return UNIFORM_RECORD_NOT_FOUND;
    if (locked.anonymised_at) return ANONYMISED_PARENT_ERROR;

    return {
      ok: true,
      matterId: locked.converted_matter_id ?? null,
      enquiryId: locked.id,
      quoteId: null,
      linkedParties: collectEnquiryLinkedParties({
        linkedPersonId: locked.linked_person_id,
        linkedOrganisationId: locked.linked_organisation_id,
      }),
    };
  }

  // parentType === 'quote'
  // Follow lock order: read source_enquiry_id first, lock enquiry (if any), then lock quote (`R1200`).
  const qPeekRes = await tx.query<{ source_enquiry_id: string | null }>(
    `SELECT source_enquiry_id
       FROM public.quotes
      WHERE tenant_id = $1 AND id = $2
      LIMIT 1`,
    [ctx.tenantId, parentId],
  );
  const qPeek = qPeekRes.rows[0];
  if (!qPeek) return UNIFORM_RECORD_NOT_FOUND;

  let sourceEnquiryAnonymised = false;
  if (qPeek.source_enquiry_id) {
    const eLockRes = await tx.query<{
      id: string;
      anonymised_at: Date | string | null;
    }>(
      `SELECT id, anonymised_at
         FROM public.enquiries
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [ctx.tenantId, qPeek.source_enquiry_id],
    );
    if (eLockRes.rows[0]?.anonymised_at) {
      sourceEnquiryAnonymised = true;
    }
  }

  const qLockRes = await tx.query<{
    id: string;
    source_enquiry_id: string | null;
    converted_matter_id: string | null;
    client_person_id: string | null;
    client_organisation_id: string | null;
  }>(
    `SELECT id, source_enquiry_id, converted_matter_id, client_person_id, client_organisation_id
       FROM public.quotes
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [ctx.tenantId, parentId],
  );
  const lockedQuote = qLockRes.rows[0];
  if (!lockedQuote) return UNIFORM_RECORD_NOT_FOUND;

  const visRes = await tx.query<{ id: string }>(
    `SELECT q.id
       FROM public.quotes q
      WHERE q.tenant_id = $1
        AND q.id = $4
        AND ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}
      LIMIT 1`,
    [ctx.tenantId, viewerId, hasRestricted, parentId],
  );
  if (!visRes.rows[0]) return UNIFORM_RECORD_NOT_FOUND;

  if (sourceEnquiryAnonymised) return ANONYMISED_PARENT_ERROR;

  return {
    ok: true,
    matterId: lockedQuote.converted_matter_id ?? null,
    enquiryId: null,
    quoteId: lockedQuote.id,
    linkedParties: collectQuoteLinkedParties({
      clientPersonId: lockedQuote.client_person_id,
      clientOrganisationId: lockedQuote.client_organisation_id,
    }),
  };
}

async function verifyPickedLinkedPartiesVisibleInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  viewerPersonId: string,
  personIds: readonly string[],
  organisationIds: readonly string[],
): Promise<boolean> {
  if (personIds.length > 0) {
    const pRes = await tx.query<{ id: string }>(
      `SELECT p.id
         FROM public.people p
        WHERE p.tenant_id = $1
          AND p.id = ANY($3::text[])
          AND ${buildPersonVisibleSql('p', 2)}`,
      [ctx.tenantId, viewerPersonId, [...personIds]],
    );
    if (pRes.rows.length !== personIds.length) return false;
  }
  if (organisationIds.length > 0) {
    const oRes = await tx.query<{ id: string }>(
      `SELECT o.id
         FROM public.organisations o
        WHERE o.tenant_id = $1
          AND o.id = ANY($3::text[])
          AND ${buildOrganisationVisibleSql('o', 2)}`,
      [ctx.tenantId, viewerPersonId, [...organisationIds]],
    );
    if (oRes.rows.length !== organisationIds.length) return false;
  }
  return true;
}

/**
 * Checks permission, parent access, category permission, and non-anonymised state
 * **before** `POST /api/correspondence/upload` reads file bytes or stores any file (`R1197`).
 */
export async function precheckManualCorrespondenceAccess(
  input: Pick<
    ManualCorrespondenceInput,
    'parentType' | 'parentId' | 'category' | 'linkedPersonIds' | 'linkedOrganisationIds'
  >,
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | { readonly ok: true; readonly maxAttachmentSizeBytes: number }
  | { readonly ok: false; readonly code: ManualCorrespondenceFailureCode; readonly error: string }
  | ActionDenied
> {
  const ctx = options?.tenantCtx ?? resolveCurrentTenantContext();
  if (!ctx || !byId?.trim()) {
    return buildActionDenied(
      'UNAUTHENTICATED',
      'Authentication required to log correspondence.',
    );
  }
  if (
    input.parentType !== 'matter' &&
    input.parentType !== 'enquiry' &&
    input.parentType !== 'quote'
  ) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'Please choose a valid parent record.',
    };
  }
  if (!VALID_CATEGORIES.has(input.category)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: 'Please choose a valid category.',
    };
  }

  const tenantCfg = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const access = await resolveViewerFullCorrespondenceAccess(
    ctx,
    byId,
    tenantCfg,
  );
  if (!canEditParentType(access, input.parentType)) {
    return UNIFORM_RECORD_NOT_FOUND;
  }
  if (!isCategoryAllowedForVisibility(input.category, access.visibility)) {
    return UNIFORM_RECORD_NOT_FOUND;
  }

  const pickedPeople = normaliseUniqueIds(input.linkedPersonIds);
  const pickedOrgs = normaliseUniqueIds(input.linkedOrganisationIds);
  const corrRepo = getCorrespondenceRepository();
  const check = await corrRepo.withTenantReadTransaction(ctx, async (tx) => {
    const parentOk = await lockAndCheckParentForWriteInTx(
      tx,
      ctx,
      access,
      input.parentType,
      input.parentId.trim(),
    );
    if (!parentOk.ok) return parentOk;

    const partiesOk = await verifyPickedLinkedPartiesVisibleInTx(
      tx,
      ctx,
      byId,
      pickedPeople,
      pickedOrgs,
    );
    if (!partiesOk) return UNIFORM_RECORD_NOT_FOUND;

    return { ok: true as const };
  });

  if (!check.ok) return check;
  return {
    ok: true,
    maxAttachmentSizeBytes:
      resolveEffectiveCorrespondenceMaxAttachmentBytes(tenantCfg),
  };
}

/**
 * Shared service function used by both `logManualCorrespondenceAction` (no files) and
 * `POST /api/correspondence/upload` (form + files together, `R1197`).
 *
 * - Stores files with a fresh random `objectId` per file BEFORE opening the transaction (`R1201`).
 * - If any file fails post-storage scan, the DB save fails, the pre-commit visibility check fails,
 *   or a same-actor `request_key` replay returns the original entry, every file stored by this
 *   request is deleted best-effort (`evidenceUploadStore.ts` pattern).
 */
export async function createManualCorrespondenceRecord(
  input: ManualCorrespondenceInput,
  byId?: string,
  options?: {
    readonly files?: readonly CorrespondenceFilePayload[];
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly storageProvider?: DocumentStorageProvider;
  },
): Promise<ManualCorrespondenceResult> {
  const ctx = options?.tenantCtx ?? resolveCurrentTenantContext();
  if (!ctx || !byId?.trim()) {
    return buildActionDenied(
      'UNAUTHENTICATED',
      'Authentication required to log correspondence.',
    );
  }

  const fieldCheck = validateManualInputFields(input);
  if (!fieldCheck.ok) {
    return { ok: false, code: 'VALIDATION_ERROR', error: fieldCheck.error };
  }

  const tenantCfg = options?.tenantConfig
    ? resolveVerifiedTenantConfiguration(ctx, options.tenantConfig)
    : getActiveTenantConfiguration();
  const access = await resolveViewerFullCorrespondenceAccess(
    ctx,
    byId,
    tenantCfg,
  );
  if (!canEditParentType(access, input.parentType)) {
    return UNIFORM_RECORD_NOT_FOUND;
  }
  if (!isCategoryAllowedForVisibility(input.category, access.visibility)) {
    return UNIFORM_RECORD_NOT_FOUND;
  }

  const files = options?.files ?? [];
  const storedRefs: StoredBlobMetadata[] = [];
  const storage =
    files.length > 0
      ? (options?.storageProvider ?? getDocumentStorage(tenantCfg))
      : null;

  const cleanupAllStored = async (reasonEvent: string) => {
    if (!storage || storedRefs.length === 0) return;
    for (const ref of storedRefs) {
      await deleteOrphanCorrespondenceBlobBestEffort(storage, ctx, ref, {
        subjectKind: 'correspondence_manual',
        subjectId: reasonEvent,
      });
    }
  };

  // Pre-store all files outside the DB transaction with a unique random objectId per file (R1201).
  const attachmentInputs: CreateCorrespondenceAttachmentInput[] = [];
  if (files.length > 0 && storage) {
    for (const file of files) {
      const objectId = `cor-${randomUUID()}`;
      try {
        const stored = await storage.putObject(ctx, {
          category: 'correspondence',
          objectId,
          fileName: file.fileName,
          contentType: file.mimeType,
          bytes: file.bytes,
        });
        storedRefs.push(stored);
        if (stored.scanStatus !== 'clean') {
          await cleanupAllStored('post_scan_rejected');
          return {
            ok: false,
            code: 'VALIDATION_ERROR',
            error: `"${file.fileName}" failed a basic safety check and cannot be attached.`,
          };
        }
        attachmentInputs.push({
          storageMode: 'correspondence_blob',
          storageProvider: stored.storageProvider,
          storageKey: stored.blobKey,
          fileName: file.fileName,
          mimeType: file.mimeType,
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
          scanStatus: 'clean',
        });
      } catch {
        await cleanupAllStored('storage_put_failed');
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          error:
            'One or more attachments could not be saved. No correspondence entry was recorded. Please try again.',
        };
      }
    }
  }

  const pickedPeople = normaliseUniqueIds(input.linkedPersonIds);
  const pickedOrgs = normaliseUniqueIds(input.linkedOrganisationIds);
  const safeBodyText = maskBankDetailsInCorrespondenceBody(
    input.category,
    input.bodyText ?? '',
  );
  const senderDisplay =
    (input.senderDisplay ?? '').trim() ||
    (access.actor
      ? `${access.actor.firstName ?? ''} ${access.actor.surname ?? ''}`.trim()
      : '') ||
    'Recorded manually';
  const recipients = normaliseUniqueIds(input.recipients);
  const corrRepo = getCorrespondenceRepository();
  const auditRepo = getAuditRepository();
  const requestKey = input.requestKey?.trim() || null;

  class ManualAbortError extends Error {
    constructor(
      public readonly code: ManualCorrespondenceFailureCode,
      message: string,
    ) {
      super(message);
    }
  }

  try {
    const txResult = await corrRepo.withTenantTransaction(ctx, async (tx) => {
      const parentCheck = await lockAndCheckParentForWriteInTx(
        tx,
        ctx,
        access,
        input.parentType,
        input.parentId.trim(),
      );
      if (!parentCheck.ok) {
        throw new ManualAbortError(parentCheck.code, parentCheck.error);
      }

      const partiesOk = await verifyPickedLinkedPartiesVisibleInTx(
        tx,
        ctx,
        byId,
        pickedPeople,
        pickedOrgs,
      );
      if (!partiesOk) {
        throw new ManualAbortError('NOT_FOUND', UNIFORM_RECORD_NOT_FOUND.error);
      }

      // Share R1188 converted-matter resolution + linked party merging (`R1199`).
      const resolvedLinkage = await resolveConvertedMatterAndLinkedPartiesInTx(
        tx,
        ctx,
        {
          matterId: parentCheck.matterId,
          enquiryId: parentCheck.enquiryId,
          quoteId: parentCheck.quoteId,
          linkedPersonIds: [
            ...parentCheck.linkedParties.personIds,
            ...pickedPeople,
          ],
          linkedOrganisationIds: [
            ...parentCheck.linkedParties.organisationIds,
            ...pickedOrgs,
          ],
        },
      );

      const inserted = await corrRepo.insertManualEntryInTx(ctx, tx, {
        channel: input.channel,
        direction: input.direction,
        category: input.category,
        matterId: resolvedLinkage.matterId,
        enquiryId: parentCheck.enquiryId,
        quoteId: parentCheck.quoteId,
        subject: input.subject.trim(),
        summary: input.summary ?? '',
        bodyText: safeBodyText,
        senderDisplay,
        recipients,
        linkedPersonIds: resolvedLinkage.linkedPersonIds,
        linkedOrganisationIds: resolvedLinkage.linkedOrganisationIds,
        occurredAt: fieldCheck.occurredAtIso,
        loggedById: byId,
        requestKey,
        attachments: attachmentInputs,
      });

      // R1199: Verify the actor can see the entry they are saving before commit.
      if (inserted.created) {
        const visibleToActor = await corrRepo.isEntryVisibleInTx(
          ctx,
          tx,
          inserted.entry.id,
          access.visibility,
        );
        if (!visibleToActor) {
          throw new ManualAbortError('NOT_FOUND', UNIFORM_RECORD_NOT_FOUND.error);
        }

        // Zero-PII audit entry (`record_type = 'correspondence'`).
        await auditRepo.appendAuditEntriesInTx(tx, ctx, [
          {
            recordType: 'correspondence',
            recordId: inserted.entry.id,
            action: 'create',
            field: 'manual_entry',
            oldValue: '',
            newValue: `channel=${input.channel};category=${input.category};attachments=${attachmentInputs.length}`,
            byId,
            at: new Date().toISOString(),
          },
        ]);
      }

      return inserted;
    });

    // R1196: Same-actor replay returns the original entry; delete any duplicate files stored by the replay.
    if (!txResult.created && storedRefs.length > 0) {
      await cleanupAllStored('idempotent_replay_cleanup');
    }

    return {
      ok: true,
      entry: txResult.entry,
      created: txResult.created,
    };
  } catch (err) {
    await cleanupAllStored('manual_entry_tx_failed');
    if (err instanceof ManualAbortError) {
      return { ok: false, code: err.code, error: err.message };
    }
    const coded = err as { code?: string; message?: string };
    if (coded?.code === CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE) {
      return {
        ok: false,
        code: 'CONFLICT',
        error:
          'This request could not be completed. Please refresh and try again.',
      };
    }
    throw err;
  }
}
