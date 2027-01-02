/**
 * Tenant-scoped permanent correspondence log repository (`core/src/tenancy/correspondenceRepository.ts`).
 *
 * Implements ADR 0048 (`S2-09a`, `R1155`, `R1156`, `R1157`, `R1158`, `R1162`, `R1172`, `R1174`, `R1175`, `R1177`, `R1178`):
 * - All reads and writes run inside the authenticated tenant's PostgreSQL database via
 *   `TenantScopedRepository` (`SET LOCAL ROLE`).
 * - Zero nested connections: every `*InTx` method operates strictly on the supplied `TenantSqlClient`.
 * - Strict `assertRowTenant` verification on every returned row.
 * - Permanent delivery status is synced by database trigger `trg_email_outbox_sync_correspondence_status`
 *   (`R1172`); this repository never overwrites `delivery_status` directly.
 */

import { randomUUID } from 'node:crypto';
import type {
  CorrespondenceAttachmentRecord,
  CorrespondenceAttachmentStorageMode,
  CorrespondenceBlobDeletionReason,
  CorrespondenceBlobDeletionStatus,
  CorrespondenceCategory,
  CorrespondenceChannel,
  CorrespondenceDeliveryStatus,
  CorrespondenceDirection,
  CorrespondenceEntryRecord,
  CorrespondenceEntrySource,
  CorrespondencePendingBlobDeletionRecord,
  StorageProviderId,
  TenantContext,
} from '../api/index';
import {
  TenantScopedRepository,
  type TenantSqlClient,
} from './tenantScopedRepository';
import {
  buildCorrespondenceAttachmentVisibleSql,
  buildCorrespondenceVisibleSql,
  buildDocumentVisibleSql,
} from './visibilitySql';

export const SYSTEM_CHASE_ACTOR_ID = 'system:communication-chasing';
export const MATTER_HAS_CORRESPONDENCE_RECORDS_CODE =
  'MATTER_HAS_CORRESPONDENCE_RECORDS';
export const CORRESPONDENCE_ANONYMISED_SUBJECT = 'Anonymised correspondence';
export const CORRESPONDENCE_ANONYMISED_SENDER = 'Anonymised';
export const CORRESPONDENCE_ANONYMISED_FILE_NAME = 'anonymised-attachment';
export const CORRESPONDENCE_ANONYMISED_MISFILED_REASON = 'Anonymised';
export const CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE =
  'CORRESPONDENCE_REQUEST_KEY_CONFLICT';

export interface InsertManualCorrespondenceInput {
  readonly channel: CorrespondenceChannel;
  readonly direction: CorrespondenceDirection;
  readonly category: CorrespondenceCategory;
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
  readonly occurredAt: string;
  readonly loggedById: string;
  readonly requestKey?: string | null;
  readonly attachments?: readonly CreateCorrespondenceAttachmentInput[];
}

export interface CreateCorrespondenceAttachmentInput {
  readonly storageMode: CorrespondenceAttachmentStorageMode;
  readonly documentId?: string | null;
  readonly storageProvider?: StorageProviderId | null;
  readonly storageKey?: string | null;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly scanStatus: 'clean';
}

export interface InsertAutoOutboxCorrespondenceInput {
  readonly outboxId: string;
  readonly outboxTemplateKey: string;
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
  readonly recipients: readonly string[];
  readonly linkedPersonIds?: readonly string[];
  readonly linkedOrganisationIds?: readonly string[];
  readonly occurredAt?: string;
  readonly loggedById: string;
  readonly attachments?: readonly CreateCorrespondenceAttachmentInput[];
}

export interface CorrespondenceVisibilityContext {
  readonly viewerPersonId: string | null;
  readonly hasRestrictedAccess: boolean;
  readonly canViewQuotes: boolean;
  readonly canViewMoneyOnAccount: boolean;
  readonly canViewFinanceMatter: boolean;
}

export interface CorrespondenceVisibleAttachmentLookupResult {
  readonly entry: CorrespondenceEntryRecord;
  readonly attachment: CorrespondenceAttachmentRecord;
}

interface DbCorrespondenceEntryRow {
  tenant_id: string;
  id: string;
  entry_source: string;
  channel: string;
  direction: string;
  category: string;
  matter_id: string | null;
  enquiry_id: string | null;
  quote_id: string | null;
  subject: string;
  summary: string;
  body_text: string;
  sender_display: string;
  recipients_json: unknown;
  linked_person_ids_json: unknown;
  linked_organisation_ids_json: unknown;
  occurred_at: Date | string;
  logged_by_id: string;
  logged_at: Date | string;
  outbox_id: string | null;
  outbox_template_key: string | null;
  delivery_status: string;
  delivery_updated_at: Date | string | null;
  delivery_failure_code: string | null;
  is_misfiled: boolean;
  misfiled_reason: string | null;
  misfiled_by_id: string | null;
  misfiled_at: Date | string | null;
  refiled_to_entry_id: string | null;
  anonymised_at: Date | string | null;
  request_key?: string | null;
}

interface DbCorrespondenceAttachmentRow {
  tenant_id: string;
  id: string;
  entry_id: string;
  storage_mode: string;
  document_id: string | null;
  storage_provider: string | null;
  storage_key: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
  sha256: string;
  scan_status: string;
  created_at: Date | string;
  anonymised_at: Date | string | null;
}

interface DbPendingBlobDeletionRow {
  tenant_id: string;
  id: string;
  entry_id: string;
  attachment_id: string;
  storage_provider: string;
  storage_key: string;
  reason: string;
  status: string;
  attempts: number | string;
  last_error_code: string | null;
  created_at: Date | string;
  deleted_at: Date | string | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function mapAttachmentRow(
  row: DbCorrespondenceAttachmentRow,
): CorrespondenceAttachmentRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    entryId: row.entry_id,
    storageMode: row.storage_mode as CorrespondenceAttachmentStorageMode,
    documentId: row.document_id ?? null,
    storageProvider: (row.storage_provider as StorageProviderId | null) ?? null,
    storageKey: row.storage_key ?? null,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes ?? 0),
    sha256: row.sha256,
    scanStatus: 'clean',
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    anonymisedAt: toIso(row.anonymised_at),
  };
}

function mapEntryRow(
  row: DbCorrespondenceEntryRow,
  attachments: readonly CorrespondenceAttachmentRecord[] = [],
): CorrespondenceEntryRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    entrySource: row.entry_source as CorrespondenceEntrySource,
    channel: row.channel as CorrespondenceChannel,
    direction: row.direction as CorrespondenceDirection,
    category: row.category as CorrespondenceCategory,
    matterId: row.matter_id ?? null,
    enquiryId: row.enquiry_id ?? null,
    quoteId: row.quote_id ?? null,
    subject: row.subject,
    summary: row.summary,
    bodyText: row.body_text,
    senderDisplay: row.sender_display,
    recipients: toStringArray(row.recipients_json),
    linkedPersonIds: toStringArray(row.linked_person_ids_json),
    linkedOrganisationIds: toStringArray(row.linked_organisation_ids_json),
    occurredAt: toIso(row.occurred_at) ?? new Date().toISOString(),
    loggedById: row.logged_by_id,
    loggedAt: toIso(row.logged_at) ?? new Date().toISOString(),
    outboxId: row.outbox_id ?? null,
    outboxTemplateKey: row.outbox_template_key ?? null,
    deliveryStatus: row.delivery_status as CorrespondenceDeliveryStatus,
    deliveryUpdatedAt: toIso(row.delivery_updated_at),
    deliveryFailureCode: row.delivery_failure_code ?? null,
    isMisfiled: Boolean(row.is_misfiled),
    misfiledReason: row.misfiled_reason ?? null,
    misfiledById: row.misfiled_by_id ?? null,
    misfiledAt: toIso(row.misfiled_at),
    refiledToEntryId: row.refiled_to_entry_id ?? null,
    anonymisedAt: toIso(row.anonymised_at),
    attachments,
  };
}

function mapPendingBlobDeletionRow(
  row: DbPendingBlobDeletionRow,
): CorrespondencePendingBlobDeletionRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    entryId: row.entry_id,
    attachmentId: row.attachment_id,
    storageProvider: row.storage_provider as StorageProviderId,
    storageKey: row.storage_key,
    reason: row.reason as CorrespondenceBlobDeletionReason,
    status: row.status as CorrespondenceBlobDeletionStatus,
    attempts: Number(row.attempts ?? 0),
    lastErrorCode: row.last_error_code ?? null,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    deletedAt: toIso(row.deleted_at),
  };
}

export class TenantCorrespondenceRepository extends TenantScopedRepository {
  private checkRow<T extends { tenant_id: string }>(
    ctx: TenantContext,
    row: T,
    op: string,
  ): T {
    this.assertRowTenant(ctx, row.tenant_id, op);
    return row;
  }

  private async allocateEntryIdInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
  ): Promise<string> {
    const seqRes = await tx.query<{ last_value: string }>(
      `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
       VALUES ($1, 'COR', 1)
       ON CONFLICT (tenant_id, counter_key)
       DO UPDATE SET last_value = public.tenant_record_sequences.last_value + 1
       RETURNING last_value::text AS last_value`,
      [ctx.tenantId],
    );
    const nextNum = Number(seqRes.rows[0]?.last_value ?? '1') || 1;
    return `COR-${String(nextNum).padStart(6, '0')}`;
  }

  /**
   * Inserts an automatic outbox-linked correspondence entry inside the caller's transaction.
   * Deduplicates by `(tenant_id, outbox_id)`: if an entry already exists for `outboxId`,
   * returns the existing record with `created: false` and does not duplicate attachments.
   */
  public async insertAutoOutboxEntryInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: InsertAutoOutboxCorrespondenceInput,
  ): Promise<{ entry: CorrespondenceEntryRecord; created: boolean }> {
    const matterId = input.matterId?.trim() || null;
    const enquiryId = input.enquiryId?.trim() || null;
    const quoteId = input.quoteId?.trim() || null;
    if (!matterId && !enquiryId && !quoteId) {
      throw new Error(
        'CORRESPONDENCE_PARENT_REQUIRED: A correspondence entry requires at least one matter, enquiry, or quote link.',
      );
    }

    const existingRes = await tx.query<DbCorrespondenceEntryRow>(
      `SELECT * FROM public.correspondence_entries
        WHERE tenant_id = $1 AND outbox_id = $2
        LIMIT 1`,
      [ctx.tenantId, input.outboxId],
    );
    if (existingRes.rows[0]) {
      const existingRow = this.checkRow(
        ctx,
        existingRes.rows[0],
        'correspondence.getByOutboxId',
      );
      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `SELECT * FROM public.correspondence_attachments
          WHERE tenant_id = $1 AND entry_id = $2
          ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, existingRow.id],
      );
      const attachments = attRes.rows.map((r) =>
        mapAttachmentRow(
          this.checkRow(ctx, r, 'correspondence.attachments.get'),
        ),
      );
      return {
        entry: mapEntryRow(existingRow, attachments),
        created: false,
      };
    }

    const entryId = await this.allocateEntryIdInTx(ctx, tx);
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    const recipients = toStringArray(input.recipients);
    const linkedPersonIds = toStringArray(input.linkedPersonIds ?? []);
    const linkedOrganisationIds = toStringArray(
      input.linkedOrganisationIds ?? [],
    );

    const insertRes = await tx.query<DbCorrespondenceEntryRow>(
      `INSERT INTO public.correspondence_entries (
         tenant_id, id, entry_source, channel, direction, category,
         matter_id, enquiry_id, quote_id,
         subject, summary, body_text,
         sender_display, recipients_json,
         linked_person_ids_json, linked_organisation_ids_json,
         occurred_at, logged_by_id,
         outbox_id, outbox_template_key,
         delivery_status
       )
       VALUES (
         $1, $2, 'auto_outbox', $3, $4, $5,
         $6, $7, $8,
         $9, $10, $11,
         $12, $13::jsonb,
         $14::jsonb, $15::jsonb,
         $16::timestamptz, $17,
         $18, $19,
         'queued'
       )
       ON CONFLICT (tenant_id, outbox_id) WHERE outbox_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        ctx.tenantId,
        entryId,
        input.channel ?? 'email',
        input.direction ?? 'outbound',
        input.category,
        matterId,
        enquiryId,
        quoteId,
        input.subject,
        input.summary ?? '',
        input.bodyText,
        input.senderDisplay,
        JSON.stringify(recipients),
        JSON.stringify(linkedPersonIds),
        JSON.stringify(linkedOrganisationIds),
        occurredAt,
        input.loggedById,
        input.outboxId,
        input.outboxTemplateKey,
      ],
    );

    if (!insertRes.rows[0]) {
      const retryRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT * FROM public.correspondence_entries
          WHERE tenant_id = $1 AND outbox_id = $2
          LIMIT 1`,
        [ctx.tenantId, input.outboxId],
      );
      if (!retryRes.rows[0]) {
        throw new Error(
          'CORRESPONDENCE_CONFLICT: Failed to locate existing entry after unique conflict.',
        );
      }
      const existingRow = this.checkRow(
        ctx,
        retryRes.rows[0],
        'correspondence.getByOutboxId',
      );
      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `SELECT * FROM public.correspondence_attachments
          WHERE tenant_id = $1 AND entry_id = $2
          ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, existingRow.id],
      );
      return {
        entry: mapEntryRow(
          existingRow,
          attRes.rows.map((r) =>
            mapAttachmentRow(
              this.checkRow(ctx, r, 'correspondence.attachments.get'),
            ),
          ),
        ),
        created: false,
      };
    }

    const row = this.checkRow(
      ctx,
      insertRes.rows[0],
      'correspondence.insertAutoOutbox',
    );
    const createdAttachments: CorrespondenceAttachmentRecord[] = [];
    for (const att of input.attachments ?? []) {
      if (att.scanStatus !== 'clean') {
        throw new Error(
          'CORRESPONDENCE_ATTACHMENT_UNSAFE: Only malware-clean attachments may be recorded.',
        );
      }
      const attachmentId = `CORATT-${randomUUID()}`;
      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `INSERT INTO public.correspondence_attachments (
           tenant_id, id, entry_id, storage_mode,
           document_id, storage_provider, storage_key,
           file_name, mime_type, size_bytes, sha256, scan_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'clean')
         RETURNING *`,
        [
          ctx.tenantId,
          attachmentId,
          row.id,
          att.storageMode,
          att.storageMode === 'document_ref' ? (att.documentId ?? null) : null,
          att.storageMode === 'correspondence_blob'
            ? (att.storageProvider ?? null)
            : null,
          att.storageMode === 'correspondence_blob'
            ? (att.storageKey ?? null)
            : null,
          att.fileName,
          att.mimeType,
          att.sizeBytes,
          att.sha256,
        ],
      );
      if (attRes.rows[0]) {
        createdAttachments.push(
          mapAttachmentRow(
            this.checkRow(
              ctx,
              attRes.rows[0],
              'correspondence.attachments.insert',
            ),
          ),
        );
      }
    }

    return {
      entry: mapEntryRow(row, createdAttachments),
      created: true,
    };
  }

  private createRequestKeyConflictError(): Error & { code: string } {
    const err = new Error(
      'This request could not be completed. Please refresh and try again.',
    ) as Error & { code: string };
    err.code = CORRESPONDENCE_REQUEST_KEY_CONFLICT_CODE;
    return err;
  }

  /**
   * Inserts a manual correspondence entry inside the caller's transaction (`R1196`, `R1197`, `R1203`).
   * Deduplicates by `(tenant_id, request_key)`:
   * - If the same actor replays the key, returns `{ entry, created: false }` so callers can discard
   *   any newly uploaded blobs.
   * - If a different actor already used the key, throws `CORRESPONDENCE_REQUEST_KEY_CONFLICT`
   *   with a plain message revealing nothing about the existing entry.
   */
  public async insertManualEntryInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: InsertManualCorrespondenceInput,
  ): Promise<{ entry: CorrespondenceEntryRecord; created: boolean }> {
    const matterId = input.matterId?.trim() || null;
    const enquiryId = input.enquiryId?.trim() || null;
    const quoteId = input.quoteId?.trim() || null;
    if (!matterId && !enquiryId && !quoteId) {
      throw new Error(
        'CORRESPONDENCE_PARENT_REQUIRED: A correspondence entry requires at least one matter, enquiry, or quote link.',
      );
    }

    const requestKey = input.requestKey?.trim() || null;
    if (requestKey) {
      const existingRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT * FROM public.correspondence_entries
          WHERE tenant_id = $1 AND request_key = $2
          LIMIT 1`,
        [ctx.tenantId, requestKey],
      );
      if (existingRes.rows[0]) {
        const existingRow = this.checkRow(
          ctx,
          existingRes.rows[0],
          'correspondence.getByRequestKey',
        );
        if (existingRow.logged_by_id !== input.loggedById) {
          throw this.createRequestKeyConflictError();
        }
        const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
          `SELECT * FROM public.correspondence_attachments
            WHERE tenant_id = $1 AND entry_id = $2
            ORDER BY created_at ASC, id ASC`,
          [ctx.tenantId, existingRow.id],
        );
        return {
          entry: mapEntryRow(
            existingRow,
            attRes.rows.map((r) =>
              mapAttachmentRow(
                this.checkRow(ctx, r, 'correspondence.attachments.get'),
              ),
            ),
          ),
          created: false,
        };
      }
    }

    const entryId = await this.allocateEntryIdInTx(ctx, tx);
    const recipients = toStringArray(input.recipients ?? []);
    const linkedPersonIds = toStringArray(input.linkedPersonIds ?? []);
    const linkedOrganisationIds = toStringArray(
      input.linkedOrganisationIds ?? [],
    );

    const insertRes = await tx.query<DbCorrespondenceEntryRow>(
      `INSERT INTO public.correspondence_entries (
         tenant_id, id, entry_source, channel, direction, category,
         matter_id, enquiry_id, quote_id,
         subject, summary, body_text,
         sender_display, recipients_json,
         linked_person_ids_json, linked_organisation_ids_json,
         occurred_at, logged_by_id,
         delivery_status, request_key
       )
       VALUES (
         $1, $2, 'manual', $3, $4, $5,
         $6, $7, $8,
         $9, $10, $11,
         $12, $13::jsonb,
         $14::jsonb, $15::jsonb,
         $16::timestamptz, $17,
         'logged', $18
       )
       ON CONFLICT (tenant_id, request_key) WHERE request_key IS NOT NULL AND request_key <> '' DO NOTHING
       RETURNING *`,
      [
        ctx.tenantId,
        entryId,
        input.channel,
        input.direction,
        input.category,
        matterId,
        enquiryId,
        quoteId,
        input.subject,
        input.summary ?? '',
        input.bodyText,
        input.senderDisplay,
        JSON.stringify(recipients),
        JSON.stringify(linkedPersonIds),
        JSON.stringify(linkedOrganisationIds),
        input.occurredAt,
        input.loggedById,
        requestKey,
      ],
    );

    if (!insertRes.rows[0]) {
      if (!requestKey) {
        throw new Error(
          'CORRESPONDENCE_CONFLICT: Failed to insert manual correspondence entry.',
        );
      }
      const retryRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT * FROM public.correspondence_entries
          WHERE tenant_id = $1 AND request_key = $2
          LIMIT 1`,
        [ctx.tenantId, requestKey],
      );
      if (!retryRes.rows[0]) {
        throw this.createRequestKeyConflictError();
      }
      const existingRow = this.checkRow(
        ctx,
        retryRes.rows[0],
        'correspondence.getByRequestKey',
      );
      if (existingRow.logged_by_id !== input.loggedById) {
        throw this.createRequestKeyConflictError();
      }
      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `SELECT * FROM public.correspondence_attachments
          WHERE tenant_id = $1 AND entry_id = $2
          ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, existingRow.id],
      );
      return {
        entry: mapEntryRow(
          existingRow,
          attRes.rows.map((r) =>
            mapAttachmentRow(
              this.checkRow(ctx, r, 'correspondence.attachments.get'),
            ),
          ),
        ),
        created: false,
      };
    }

    const row = this.checkRow(
      ctx,
      insertRes.rows[0],
      'correspondence.insertManual',
    );
    const createdAttachments: CorrespondenceAttachmentRecord[] = [];
    for (const att of input.attachments ?? []) {
      if (att.scanStatus !== 'clean') {
        throw new Error(
          'CORRESPONDENCE_ATTACHMENT_UNSAFE: Only malware-clean attachments may be recorded.',
        );
      }
      const attachmentId = `CORATT-${randomUUID()}`;
      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `INSERT INTO public.correspondence_attachments (
           tenant_id, id, entry_id, storage_mode,
           document_id, storage_provider, storage_key,
           file_name, mime_type, size_bytes, sha256, scan_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'clean')
         RETURNING *`,
        [
          ctx.tenantId,
          attachmentId,
          row.id,
          att.storageMode,
          att.storageMode === 'document_ref' ? (att.documentId ?? null) : null,
          att.storageMode === 'correspondence_blob'
            ? (att.storageProvider ?? null)
            : null,
          att.storageMode === 'correspondence_blob'
            ? (att.storageKey ?? null)
            : null,
          att.fileName,
          att.mimeType,
          att.sizeBytes,
          att.sha256,
        ],
      );
      if (attRes.rows[0]) {
        createdAttachments.push(
          mapAttachmentRow(
            this.checkRow(
              ctx,
              attRes.rows[0],
              'correspondence.attachments.insert',
            ),
          ),
        );
      }
    }

    return {
      entry: mapEntryRow(row, createdAttachments),
      created: true,
    };
  }

  public async getEntryByIdInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    entryId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<CorrespondenceEntryRecord | null> {
    const lockClause = options?.forUpdate ? ' FOR UPDATE' : '';
    const res = await tx.query<DbCorrespondenceEntryRow>(
      `SELECT * FROM public.correspondence_entries
        WHERE tenant_id = $1 AND id = $2
        LIMIT 1${lockClause}`,
      [ctx.tenantId, entryId],
    );
    if (!res.rows[0]) return null;
    const row = this.checkRow(ctx, res.rows[0], 'correspondence.getByIdInTx');
    const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
      `SELECT * FROM public.correspondence_attachments
        WHERE tenant_id = $1 AND entry_id = $2
        ORDER BY created_at ASC, id ASC`,
      [ctx.tenantId, row.id],
    );
    const attachments = attRes.rows.map((r) =>
      mapAttachmentRow(
        this.checkRow(ctx, r, 'correspondence.attachments.getInTx'),
      ),
    );
    return mapEntryRow(row, attachments);
  }

  public async getEntryByRequestKeyInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    requestKey: string,
  ): Promise<CorrespondenceEntryRecord | null> {
    const trimmed = requestKey.trim();
    if (!trimmed) return null;
    const res = await tx.query<DbCorrespondenceEntryRow>(
      `SELECT * FROM public.correspondence_entries
        WHERE tenant_id = $1 AND request_key = $2
        LIMIT 1`,
      [ctx.tenantId, trimmed],
    );
    if (!res.rows[0]) return null;
    const row = this.checkRow(
      ctx,
      res.rows[0],
      'correspondence.getByRequestKeyInTx',
    );
    const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
      `SELECT * FROM public.correspondence_attachments
        WHERE tenant_id = $1 AND entry_id = $2
        ORDER BY created_at ASC, id ASC`,
      [ctx.tenantId, row.id],
    );
    const attachments = attRes.rows.map((r) =>
      mapAttachmentRow(
        this.checkRow(ctx, r, 'correspondence.attachments.getInTx'),
      ),
    );
    return mapEntryRow(row, attachments);
  }

  public async isEntryVisibleInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    entryId: string,
    visibility: CorrespondenceVisibilityContext,
  ): Promise<boolean> {
    const visibleEntrySql = buildCorrespondenceVisibleSql('ce', 2, 3, {
      canViewQuotes: 4,
      canViewMoneyOnAccount: 5,
      canViewFinanceMatter: 6,
    });
    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT ce.tenant_id, ce.id
         FROM public.correspondence_entries ce
        WHERE ce.tenant_id = $1
          AND ce.id = $7
          AND ${visibleEntrySql}
        LIMIT 1`,
      [
        ctx.tenantId,
        visibility.viewerPersonId ?? '',
        visibility.hasRestrictedAccess,
        visibility.canViewQuotes,
        visibility.canViewMoneyOnAccount,
        visibility.canViewFinanceMatter,
        entryId,
      ],
    );
    if (!res.rows[0]) return false;
    this.checkRow(ctx, res.rows[0], 'correspondence.isEntryVisibleInTx');
    return true;
  }

  public async filterVisibleEntryIdsInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    entryIds: readonly string[],
    visibility: CorrespondenceVisibilityContext,
  ): Promise<Set<string>> {
    const ids = toStringArray(entryIds);
    if (ids.length === 0) return new Set();
    const visibleEntrySql = buildCorrespondenceVisibleSql('ce', 2, 3, {
      canViewQuotes: 4,
      canViewMoneyOnAccount: 5,
      canViewFinanceMatter: 6,
    });
    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT ce.tenant_id, ce.id
         FROM public.correspondence_entries ce
        WHERE ce.tenant_id = $1
          AND ce.id = ANY($7::text[])
          AND ${visibleEntrySql}`,
      [
        ctx.tenantId,
        visibility.viewerPersonId ?? '',
        visibility.hasRestrictedAccess,
        visibility.canViewQuotes,
        visibility.canViewMoneyOnAccount,
        visibility.canViewFinanceMatter,
        ids,
      ],
    );
    const visible = new Set<string>();
    for (const r of res.rows) {
      visible.add(
        this.checkRow(ctx, r, 'correspondence.filterVisibleEntryIdsInTx').id,
      );
    }
    return visible;
  }

  public async listVisibleAttachmentsForEntryInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    entryId: string,
    visibility: CorrespondenceVisibilityContext,
  ): Promise<CorrespondenceAttachmentRecord[]> {
    const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
      `SELECT ca.*
         FROM public.correspondence_attachments ca
        WHERE ca.tenant_id = $1
          AND ca.entry_id = $4
          AND (
            ca.storage_mode <> 'document_ref'
            OR EXISTS (
              SELECT 1
                FROM public.documents d_ca
               WHERE d_ca.tenant_id = ca.tenant_id
                 AND d_ca.id = ca.document_id
                 AND ${buildDocumentVisibleSql('d_ca', 2, 3)}
            )
          )
        ORDER BY ca.created_at ASC, ca.id ASC`,
      [
        ctx.tenantId,
        visibility.viewerPersonId ?? '',
        visibility.hasRestrictedAccess,
        entryId,
      ],
    );
    return attRes.rows.map((r) =>
      mapAttachmentRow(
        this.checkRow(ctx, r, 'correspondence.listVisibleAttachmentsInTx'),
      ),
    );
  }

  public async markEntryMisfiledInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly entryId: string;
      readonly reason: string;
      readonly actorPersonId: string;
      readonly nowIso?: string;
      readonly refiledToEntryId?: string | null;
    },
  ): Promise<CorrespondenceEntryRecord> {
    const reason = input.reason.trim();
    if (reason.length < 5) {
      throw new Error(
        'CORRESPONDENCE_MISFILED_REASON_TOO_SHORT: Please provide a reason of at least 5 characters.',
      );
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    const refiledToEntryId = input.refiledToEntryId?.trim() || null;
    const res = await tx.query<DbCorrespondenceEntryRow>(
      `UPDATE public.correspondence_entries
          SET is_misfiled = TRUE,
              misfiled_reason = $3,
              misfiled_by_id = $4,
              misfiled_at = $5::timestamptz,
              refiled_to_entry_id = $6
        WHERE tenant_id = $1
          AND id = $2
          AND is_misfiled = FALSE
          AND anonymised_at IS NULL
        RETURNING *`,
      [
        ctx.tenantId,
        input.entryId,
        reason,
        input.actorPersonId,
        nowIso,
        refiledToEntryId,
      ],
    );
    if (!res.rows[0]) {
      const err = new Error(
        'CORRESPONDENCE_MISFILED_CONFLICT: Entry is already marked misfiled, anonymised, or not found.',
      ) as Error & { code: string };
      err.code = 'CORRESPONDENCE_MISFILED_CONFLICT';
      throw err;
    }
    const row = this.checkRow(ctx, res.rows[0], 'correspondence.markMisfiled');
    return mapEntryRow(row, []);
  }

  public async linkRefiledEntryInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly sourceEntryId: string;
      readonly targetEntryId: string;
      readonly reason?: string | null;
      readonly actorPersonId: string;
      readonly nowIso?: string;
    },
  ): Promise<CorrespondenceEntryRecord> {
    if (input.sourceEntryId === input.targetEntryId) {
      throw new Error(
        'CORRESPONDENCE_SELF_REFILE_FORBIDDEN: An entry cannot be refiled to itself.',
      );
    }
    const current = await this.getEntryByIdInTx(ctx, tx, input.sourceEntryId, {
      forUpdate: true,
    });
    if (!current || current.anonymisedAt || current.refiledToEntryId) {
      const err = new Error(
        'CORRESPONDENCE_REFILE_CONFLICT: Entry cannot be refiled.',
      ) as Error & { code: string };
      err.code = 'CORRESPONDENCE_REFILE_CONFLICT';
      throw err;
    }

    if (current.isMisfiled) {
      const res = await tx.query<DbCorrespondenceEntryRow>(
        `UPDATE public.correspondence_entries
            SET refiled_to_entry_id = $3
          WHERE tenant_id = $1
            AND id = $2
            AND is_misfiled = TRUE
            AND anonymised_at IS NULL
            AND refiled_to_entry_id IS NULL
          RETURNING *`,
        [ctx.tenantId, input.sourceEntryId, input.targetEntryId],
      );
      if (!res.rows[0]) {
        const err = new Error(
          'CORRESPONDENCE_REFILE_CONFLICT: Entry could not be linked to the refiled copy.',
        ) as Error & { code: string };
        err.code = 'CORRESPONDENCE_REFILE_CONFLICT';
        throw err;
      }
      return mapEntryRow(
        this.checkRow(ctx, res.rows[0], 'correspondence.linkRefiledEntry'),
        current.attachments,
      );
    }

    const reason = (input.reason ?? '').trim();
    if (reason.length < 5) {
      throw new Error(
        'CORRESPONDENCE_MISFILED_REASON_TOO_SHORT: Please provide a reason of at least 5 characters.',
      );
    }
    const updated = await this.markEntryMisfiledInTx(ctx, tx, {
      entryId: input.sourceEntryId,
      reason,
      actorPersonId: input.actorPersonId,
      nowIso: input.nowIso,
      refiledToEntryId: input.targetEntryId,
    });
    return { ...updated, attachments: current.attachments };
  }

  public async getVisibleEntryById(
    ctx: TenantContext,
    input: {
      readonly entryId: string;
      readonly visibility: CorrespondenceVisibilityContext;
    },
  ): Promise<CorrespondenceEntryRecord | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const visibleEntrySql = buildCorrespondenceVisibleSql('ce', 2, 3, {
        canViewQuotes: 4,
        canViewMoneyOnAccount: 5,
        canViewFinanceMatter: 6,
      });
      const entryRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT ce.*
           FROM public.correspondence_entries ce
          WHERE ce.tenant_id = $1
            AND ce.id = $7
            AND ${visibleEntrySql}
          LIMIT 1`,
        [
          ctx.tenantId,
          input.visibility.viewerPersonId ?? '',
          input.visibility.hasRestrictedAccess,
          input.visibility.canViewQuotes,
          input.visibility.canViewMoneyOnAccount,
          input.visibility.canViewFinanceMatter,
          input.entryId,
        ],
      );
      if (!entryRes.rows[0]) return null;
      const entryRow = this.checkRow(
        ctx,
        entryRes.rows[0],
        'correspondence.getVisibleEntryById',
      );
      const attachments = await this.listVisibleAttachmentsForEntryInTx(
        ctx,
        tx,
        entryRow.id,
        input.visibility,
      );
      return mapEntryRow(entryRow, attachments);
    });
  }

  public async listVisibleEntriesForParent(
    ctx: TenantContext,
    input: {
      readonly parentType: 'matter' | 'enquiry' | 'quote';
      readonly parentId: string;
      readonly visibility: CorrespondenceVisibilityContext;
      readonly limit?: number;
    },
  ): Promise<CorrespondenceEntryRecord[]> {
    const parentColumn =
      input.parentType === 'matter'
        ? 'matter_id'
        : input.parentType === 'enquiry'
          ? 'enquiry_id'
          : 'quote_id';
    const boundedLimit = Math.min(Math.max(input.limit ?? 100, 1), 500);

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const visibleEntrySql = buildCorrespondenceVisibleSql('ce', 2, 3, {
        canViewQuotes: 4,
        canViewMoneyOnAccount: 5,
        canViewFinanceMatter: 6,
      });
      const entryRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT ce.*
           FROM public.correspondence_entries ce
          WHERE ce.tenant_id = $1
            AND ce.${parentColumn} = $7
            AND ${visibleEntrySql}
          ORDER BY ce.occurred_at DESC, ce.id DESC
          LIMIT $8`,
        [
          ctx.tenantId,
          input.visibility.viewerPersonId ?? '',
          input.visibility.hasRestrictedAccess,
          input.visibility.canViewQuotes,
          input.visibility.canViewMoneyOnAccount,
          input.visibility.canViewFinanceMatter,
          input.parentId,
          boundedLimit,
        ],
      );

      if (entryRes.rows.length === 0) {
        return [];
      }

      const entries = entryRes.rows.map((r) =>
        this.checkRow(ctx, r, 'correspondence.listVisibleEntriesForParent'),
      );
      const entryIds = entries.map((e) => e.id);

      const attRes = await tx.query<DbCorrespondenceAttachmentRow>(
        `SELECT ca.*
           FROM public.correspondence_attachments ca
          WHERE ca.tenant_id = $1
            AND ca.entry_id = ANY($4::text[])
            AND (
              ca.storage_mode <> 'document_ref'
              OR EXISTS (
                SELECT 1
                  FROM public.documents d_ca
                 WHERE d_ca.tenant_id = ca.tenant_id
                   AND d_ca.id = ca.document_id
                   AND ${buildDocumentVisibleSql('d_ca', 2, 3)}
              )
            )
          ORDER BY ca.created_at ASC, ca.id ASC`,
        [
          ctx.tenantId,
          input.visibility.viewerPersonId ?? '',
          input.visibility.hasRestrictedAccess,
          entryIds,
        ],
      );

      const attachmentsByEntry = new Map<
        string,
        CorrespondenceAttachmentRecord[]
      >();
      for (const rawAtt of attRes.rows) {
        const checked = this.checkRow(
          ctx,
          rawAtt,
          'correspondence.listVisibleAttachmentsForParent',
        );
        const mapped = mapAttachmentRow(checked);
        const list = attachmentsByEntry.get(mapped.entryId) ?? [];
        list.push(mapped);
        attachmentsByEntry.set(mapped.entryId, list);
      }

      return entries.map((row) =>
        mapEntryRow(row, attachmentsByEntry.get(row.id) ?? []),
      );
    });
  }

  public async getVisibleAttachmentById(
    ctx: TenantContext,
    input: {
      readonly attachmentId: string;
      readonly visibility: CorrespondenceVisibilityContext;
    },
  ): Promise<CorrespondenceVisibleAttachmentLookupResult | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const attVisSql = buildCorrespondenceAttachmentVisibleSql('ca', 'ce', 2, 3, {
        canViewQuotes: 4,
        canViewMoneyOnAccount: 5,
        canViewFinanceMatter: 6,
      });
      const res = await tx.query<DbCorrespondenceAttachmentRow>(
        `SELECT ca.*
           FROM public.correspondence_attachments ca
           JOIN public.correspondence_entries ce
             ON ce.tenant_id = ca.tenant_id
            AND ce.id = ca.entry_id
          WHERE ca.tenant_id = $1
            AND ca.id = $7
            AND ${attVisSql}
          LIMIT 1`,
        [
          ctx.tenantId,
          input.visibility.viewerPersonId ?? '',
          input.visibility.hasRestrictedAccess,
          input.visibility.canViewQuotes,
          input.visibility.canViewMoneyOnAccount,
          input.visibility.canViewFinanceMatter,
          input.attachmentId,
        ],
      );
      if (!res.rows[0]) return null;
      const attRow = this.checkRow(
        ctx,
        res.rows[0],
        'correspondence.getVisibleAttachmentById',
      );
      const entryRes = await tx.query<DbCorrespondenceEntryRow>(
        `SELECT * FROM public.correspondence_entries
          WHERE tenant_id = $1 AND id = $2
          LIMIT 1`,
        [ctx.tenantId, attRow.entry_id],
      );
      if (!entryRes.rows[0]) return null;
      const entryRow = this.checkRow(
        ctx,
        entryRes.rows[0],
        'correspondence.getVisibleAttachmentById.entry',
      );
      const attachment = mapAttachmentRow(attRow);
      return {
        entry: mapEntryRow(entryRow, [attachment]),
        attachment,
      };
    });
  }

  public async backfillMatterIdForEnquiryInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    enquiryId: string,
    matterId: string,
  ): Promise<number> {
    const res = await tx.query(
      `UPDATE public.correspondence_entries
          SET matter_id = $3
        WHERE tenant_id = $1
          AND enquiry_id = $2
          AND matter_id IS NULL`,
      [ctx.tenantId, enquiryId, matterId],
    );
    return res.rowCount;
  }

  public async backfillMatterIdForQuoteInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    quoteId: string,
    matterId: string,
  ): Promise<number> {
    const res = await tx.query(
      `UPDATE public.correspondence_entries
          SET matter_id = $3
        WHERE tenant_id = $1
          AND quote_id = $2
          AND matter_id IS NULL`,
      [ctx.tenantId, quoteId, matterId],
    );
    return res.rowCount;
  }

  public async repointMergedPartyInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly recordType: 'person' | 'organisation';
      readonly mergedId: string;
      readonly survivorId: string;
    },
  ): Promise<number> {
    const column =
      input.recordType === 'person'
        ? 'linked_person_ids_json'
        : 'linked_organisation_ids_json';

    const rowsRes = await tx.query<{
      tenant_id: string;
      id: string;
      linked_ids: unknown;
    }>(
      `SELECT tenant_id, id, ${column} AS linked_ids
         FROM public.correspondence_entries
        WHERE tenant_id = $1
          AND anonymised_at IS NULL
          AND ${column} @> jsonb_build_array($2::text)`,
      [ctx.tenantId, input.mergedId],
    );

    let updated = 0;
    for (const raw of rowsRes.rows) {
      const checked = this.checkRow(
        ctx,
        raw,
        'correspondence.repointMergedParty',
      );
      const current = toStringArray(checked.linked_ids);
      const next: string[] = [];
      const seen = new Set<string>();
      for (const id of current) {
        const mapped = id === input.mergedId ? input.survivorId : id;
        if (mapped && !seen.has(mapped)) {
          seen.add(mapped);
          next.push(mapped);
        }
      }
      await tx.query(
        `UPDATE public.correspondence_entries
            SET ${column} = $3::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, checked.id, JSON.stringify(next)],
      );
      updated += 1;
    }
    return updated;
  }

  /**
   * Anonymises correspondence for an unconverted enquiry and its unconverted quotes inside the
   * caller's transaction (`R1155`, `R1158`, `R1174`, `R1175`, `R1179`).
   *
   * - Never touches rows with a non-null `matter_id`.
   * - Never modifies `public.documents` or `public.engagement_dispatches` (`R1174`).
   * - Queues `correspondence_pending_blob_deletions` only when no remaining non-anonymised
   *   attachment still references the same `storage_key` (`R1179`).
   */
  public async anonymiseEnquiryCorrespondenceInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly enquiryId: string;
      readonly unconvertedQuoteIds?: readonly string[];
      readonly nowIso?: string;
    },
  ): Promise<{
    scrubbedEntryCount: number;
    scrubbedAttachmentCount: number;
    queuedBlobDeletionCount: number;
  }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const quoteIds = toStringArray(input.unconvertedQuoteIds ?? []);

    const entriesRes = await tx.query<{ tenant_id: string; id: string }>(
      `UPDATE public.correspondence_entries
          SET subject = $4,
              summary = '',
              body_text = '',
              sender_display = $5,
              recipients_json = '[]'::jsonb,
              linked_person_ids_json = '[]'::jsonb,
              linked_organisation_ids_json = '[]'::jsonb,
              misfiled_reason = CASE WHEN is_misfiled = TRUE THEN $7 ELSE misfiled_reason END,
              anonymised_at = $6::timestamptz
        WHERE tenant_id = $1
          AND anonymised_at IS NULL
          AND matter_id IS NULL
          AND (
            enquiry_id = $2
            OR quote_id IN (
              SELECT q.id
                FROM public.quotes q
               WHERE q.tenant_id = $1
                 AND q.source_enquiry_id = $2
                 AND q.converted_matter_id IS NULL
            )
            OR (cardinality($3::text[]) > 0 AND quote_id = ANY($3::text[]))
          )
        RETURNING tenant_id, id`,
      [
        ctx.tenantId,
        input.enquiryId,
        quoteIds,
        CORRESPONDENCE_ANONYMISED_SUBJECT,
        CORRESPONDENCE_ANONYMISED_SENDER,
        nowIso,
        CORRESPONDENCE_ANONYMISED_MISFILED_REASON,
      ],
    );

    const scrubbedEntryIds = entriesRes.rows.map(
      (r) =>
        this.checkRow(ctx, r, 'correspondence.anonymiseEntries').id,
    );
    if (scrubbedEntryIds.length === 0) {
      return {
        scrubbedEntryCount: 0,
        scrubbedAttachmentCount: 0,
        queuedBlobDeletionCount: 0,
      };
    }

    const attRes = await tx.query<{
      tenant_id: string;
      id: string;
      entry_id: string;
      storage_mode: string;
      storage_provider: string | null;
      storage_key: string | null;
    }>(
      `UPDATE public.correspondence_attachments
          SET file_name = $3,
              anonymised_at = $4::timestamptz
        WHERE tenant_id = $1
          AND entry_id = ANY($2::text[])
          AND anonymised_at IS NULL
        RETURNING tenant_id, id, entry_id, storage_mode, storage_provider, storage_key`,
      [
        ctx.tenantId,
        scrubbedEntryIds,
        CORRESPONDENCE_ANONYMISED_FILE_NAME,
        nowIso,
      ],
    );

    let queuedBlobDeletionCount = 0;
    const seenKeys = new Set<string>();
    for (const rawAtt of attRes.rows) {
      const att = this.checkRow(
        ctx,
        rawAtt,
        'correspondence.anonymiseAttachments',
      );
      if (
        att.storage_mode !== 'correspondence_blob' ||
        !att.storage_provider ||
        !att.storage_key
      ) {
        continue;
      }
      if (seenKeys.has(att.storage_key)) continue;
      seenKeys.add(att.storage_key);

      const stillUsedRes = await tx.query(
        `SELECT 1
           FROM public.correspondence_attachments
          WHERE tenant_id = $1
            AND storage_key = $2
            AND anonymised_at IS NULL
          LIMIT 1`,
        [ctx.tenantId, att.storage_key],
      );
      if (stillUsedRes.rowCount > 0) {
        continue;
      }

      const alreadyQueuedRes = await tx.query(
        `SELECT 1
           FROM public.correspondence_pending_blob_deletions
          WHERE tenant_id = $1
            AND storage_key = $2
            AND status IN ('pending', 'unavailable_local_fs')
          LIMIT 1`,
        [ctx.tenantId, att.storage_key],
      );
      if (alreadyQueuedRes.rowCount > 0) {
        continue;
      }

      await tx.query(
        `INSERT INTO public.correspondence_pending_blob_deletions (
           tenant_id, id, entry_id, attachment_id,
           storage_provider, storage_key, reason, status, attempts, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'enquiry_anonymisation', 'pending', 0, $7::timestamptz)`,
        [
          ctx.tenantId,
          `CORBLOB-${randomUUID()}`,
          att.entry_id,
          att.id,
          att.storage_provider,
          att.storage_key,
          nowIso,
        ],
      );
      queuedBlobDeletionCount += 1;
    }

    return {
      scrubbedEntryCount: scrubbedEntryIds.length,
      scrubbedAttachmentCount: attRes.rows.length,
      queuedBlobDeletionCount,
    };
  }

  /**
   * Convenience wrapper that joins an ambient tenant transaction when called inside
   * `executeControlledTenantJobRun` (zero nested connections).
   */
  public async anonymiseEnquiryCorrespondenceForEnquiry(
    ctx: TenantContext,
    input: {
      readonly enquiryId: string;
      readonly unconvertedQuoteIds?: readonly string[];
      readonly nowIso?: string;
    },
  ): Promise<{
    scrubbedEntryCount: number;
    scrubbedAttachmentCount: number;
    queuedBlobDeletionCount: number;
  }> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.anonymiseEnquiryCorrespondenceInTx(ctx, tx, input),
    );
  }

  public async listPendingBlobDeletions(
    ctx: TenantContext,
    limit = 100,
  ): Promise<CorrespondencePendingBlobDeletionRecord[]> {
    const boundedLimit = Math.min(Math.max(limit, 1), 500);
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbPendingBlobDeletionRow>(
        `SELECT *
           FROM public.correspondence_pending_blob_deletions
          WHERE tenant_id = $1
            AND status IN ('pending', 'unavailable_local_fs')
          ORDER BY
            CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC,
            attempts ASC,
            created_at ASC,
            id ASC
          LIMIT $2`,
        [ctx.tenantId, boundedLimit],
      );
      return res.rows.map((r) =>
        mapPendingBlobDeletionRow(
          this.checkRow(ctx, r, 'correspondence.listPendingBlobDeletions'),
        ),
      );
    });
  }

  public async markBlobDeletionOutcome(
    ctx: TenantContext,
    input: {
      readonly id: string;
      readonly status: CorrespondenceBlobDeletionStatus;
      readonly lastErrorCode?: string | null;
      readonly deletedAt?: string | null;
    },
  ): Promise<CorrespondencePendingBlobDeletionRecord | null> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<DbPendingBlobDeletionRow>(
        `UPDATE public.correspondence_pending_blob_deletions
            SET status = $3,
                attempts = attempts + 1,
                last_error_code = $4,
                deleted_at = CASE WHEN $3 = 'deleted' THEN COALESCE($5::timestamptz, NOW()) ELSE NULL END
          WHERE tenant_id = $1
            AND id = $2
          RETURNING *`,
        [
          ctx.tenantId,
          input.id,
          input.status,
          input.lastErrorCode ?? null,
          input.deletedAt ?? null,
        ],
      );
      if (!res.rows[0]) return null;
      return mapPendingBlobDeletionRow(
        this.checkRow(ctx, res.rows[0], 'correspondence.markBlobDeletionOutcome'),
      );
    });
  }

  /**
   * Returns the subset of `entryIds` visible to `visibility` under the exact shared
   * `buildCorrespondenceVisibleSql` predicate (parents, direct party barriers, and
   * `R1157` category permissions).
   */
  public async listVisibleEntryIds(
    ctx: TenantContext,
    entryIds: readonly string[],
    visibility: CorrespondenceVisibilityContext,
  ): Promise<Set<string>> {
    const ids = toStringArray(entryIds);
    if (ids.length === 0) return new Set();
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const visibleEntrySql = buildCorrespondenceVisibleSql('ce', 2, 3, {
        canViewQuotes: 4,
        canViewMoneyOnAccount: 5,
        canViewFinanceMatter: 6,
      });
      const res = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT ce.tenant_id, ce.id
           FROM public.correspondence_entries ce
          WHERE ce.tenant_id = $1
            AND ce.id = ANY($7::text[])
            AND ${visibleEntrySql}`,
        [
          ctx.tenantId,
          visibility.viewerPersonId ?? '',
          visibility.hasRestrictedAccess,
          visibility.canViewQuotes,
          visibility.canViewMoneyOnAccount,
          visibility.canViewFinanceMatter,
          ids,
        ],
      );
      const visible = new Set<string>();
      for (const r of res.rows) {
        visible.add(
          this.checkRow(ctx, r, 'correspondence.listVisibleEntryIds').id,
        );
      }
      return visible;
    });
  }

  /**
   * Non-live demo reset (`R1162`, `R1177`). Runs under the caller's tenant role via the
   * `SECURITY DEFINER` function installed by migration `0036` in non-live databases only.
   */
  public async resetNonLiveCorrespondenceLog(
    ctx: TenantContext,
  ): Promise<void> {
    if (ctx.environment === 'live') {
      const err = new Error(
        'LIVE_CORRESPONDENCE_RESET_FORBIDDEN: Permanent correspondence entries cannot be cleared in the live environment.',
      ) as Error & { code: string };
      err.code = 'LIVE_CORRESPONDENCE_RESET_FORBIDDEN';
      throw err;
    }
    await this.withTenantTransaction(ctx, async (tx) => {
      await tx.query('SELECT public.reset_non_live_correspondence_log($1)', [
        ctx.tenantId,
      ]);
    });
  }
}
