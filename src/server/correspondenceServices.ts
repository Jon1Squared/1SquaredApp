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

import {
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
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import type { CorrespondencePanelEntry } from '@/domain/correspondenceLabels';
import { maskBankDetailForAudit } from '@/domain/moneyOnAccount';
import {
  getActiveTenantConfiguration,
  getCorrespondenceRepository,
  getHrAndRbacRepository,
  getOutboxRepository,
  getPartyRepository,
  resolveCurrentTenantContext,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import { getDocumentStorage } from './documentGenerationServices';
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
  let resolvedMatterId =
    input.correspondence.matterId ?? input.outbox.matterId ?? null;

  // R1188: If no matterId was given, link correspondence to the enquiry's or quote's
  // already-converted matter inside the same transaction without altering the outbox row.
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

  let linkedPersonIds: readonly string[] =
    input.correspondence.linkedPersonIds ?? [];
  let linkedOrganisationIds: readonly string[] =
    input.correspondence.linkedOrganisationIds ?? [];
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

export async function addHiddenCorrespondenceAuditKeysInBatch(
  ctx: TenantContext,
  params: {
    readonly entryIds: readonly string[];
    readonly viewerPersonId: string;
    readonly hasRestrictedAccess: boolean;
    readonly canViewQuotes: boolean;
    readonly canViewMoneyOnAccount: boolean;
    readonly canViewFinanceMatter: boolean;
    readonly hiddenKeys: Set<string>;
  },
): Promise<void> {
  if (params.entryIds.length === 0) return;
  const visible = await getCorrespondenceRepository().listVisibleEntryIds(
    ctx,
    params.entryIds,
    {
      viewerPersonId: params.viewerPersonId,
      hasRestrictedAccess: params.hasRestrictedAccess,
      canViewQuotes: params.canViewQuotes,
      canViewMoneyOnAccount: params.canViewMoneyOnAccount,
      canViewFinanceMatter: params.canViewFinanceMatter,
    },
  );
  for (const id of params.entryIds) {
    if (!visible.has(id)) {
      params.hiddenKeys.add(`correspondence:${id}`);
    }
  }
}
