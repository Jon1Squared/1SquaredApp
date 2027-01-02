import { NextResponse } from 'next/server';
import {
  emitTenantTelemetryException,
  type CorrespondenceCategory,
  type CorrespondenceChannel,
  type CorrespondenceDirection,
} from '@platform/core';
import { isActionDenied } from '@/domain/actionResult';
import { guardedRoute } from '@/server/authorize';
import {
  createManualCorrespondenceRecord,
  precheckManualCorrespondenceAccess,
  type CorrespondenceFilePayload,
  type CorrespondenceParentType,
} from '@/server/correspondenceServices';
import {
  CORRESPONDENCE_MAX_ATTACHMENTS_PER_ENTRY,
  CORRESPONDENCE_MAX_TOTAL_UPLOAD_BYTES,
  validateCorrespondenceAttachmentFile,
} from '@/server/fileValidation';

export const dynamic = 'force-dynamic';

const MULTIPART_ENVELOPE_OVERHEAD_BYTES = 128 * 1024;

function parseJsonStringArray(raw: FormDataEntryValue | null): string[] {
  if (raw === null || raw === undefined) return [];
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    // Allow comma-separated fallback for recipients only if not JSON
  }
  return text
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Single-request manual correspondence + multi-file upload route (`R1197`, `R1198`, `R1201`, `R1218`).
 * Coarse permission (`guardedRoute`) and declared `Content-Length` are checked before the form is read,
 * access to the record is checked before any file is validated or stored, and every stored blob is
 * cleaned up on failure.
 */
export const POST = guardedRoute(
  'POST /api/correspondence/upload',
  async (request, _context, actor) => {
    try {
      const rawContentLength = request.headers.get('content-length')?.trim() ?? '';
      if (!/^\d+$/.test(rawContentLength)) {
        return NextResponse.json(
          {
            ok: false,
            code: 'LENGTH_REQUIRED',
            error:
              "The upload couldn't be checked because the request size wasn't sent. Please try again.",
          },
          { status: 411 },
        );
      }
      const contentLength = Number(rawContentLength);
      if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
        return NextResponse.json(
          {
            ok: false,
            code: 'LENGTH_REQUIRED',
            error:
              "The upload couldn't be checked because the request size wasn't sent. Please try again.",
          },
          { status: 411 },
        );
      }
      if (
        contentLength >
        CORRESPONDENCE_MAX_TOTAL_UPLOAD_BYTES + MULTIPART_ENVELOPE_OVERHEAD_BYTES
      ) {
        return NextResponse.json(
          {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error:
              'These files are too large together. The combined limit is 25 MB per entry.',
          },
          { status: 413 },
        );
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return NextResponse.json(
          {
            ok: false,
            code: 'VALIDATION_ERROR',
            error: 'The form and files could not be read. Please try again.',
          },
          { status: 400 },
        );
      }

      const parentType = String(formData.get('parentType') ?? '').trim() as CorrespondenceParentType;
      const parentId = String(formData.get('parentId') ?? '').trim();
      const channel = String(formData.get('channel') ?? '').trim() as CorrespondenceChannel;
      const direction = String(formData.get('direction') ?? '').trim() as CorrespondenceDirection;
      const category = String(formData.get('category') ?? '').trim() as CorrespondenceCategory;
      const subject = String(formData.get('subject') ?? '');
      const summary = String(formData.get('summary') ?? '');
      const bodyText = String(formData.get('bodyText') ?? '');
      const senderDisplay = String(formData.get('senderDisplay') ?? '');
      const occurredAt = String(formData.get('occurredAt') ?? '');
      const rawRequestKey = formData.get('requestKey');
      const requestKey =
        typeof rawRequestKey === 'string' && rawRequestKey.trim() !== ''
          ? rawRequestKey
          : null;
      const recipients = parseJsonStringArray(formData.get('recipients'));
      const linkedPersonIds = parseJsonStringArray(formData.get('linkedPersonIds'));
      const linkedOrganisationIds = parseJsonStringArray(
        formData.get('linkedOrganisationIds'),
      );

      // R1197 / R1218: Coarse permission and Content-Length were checked before reading the form;
      // check access to the record before any file is validated or stored.
      const precheck = await precheckManualCorrespondenceAccess(
        {
          parentType,
          parentId,
          category,
          linkedPersonIds,
          linkedOrganisationIds,
          requestKey,
        },
        actor?.personId,
        actor?.tenantContext ? { tenantCtx: actor.tenantContext } : undefined,
      );
      if (isActionDenied(precheck)) {
        const status = precheck.code === 'UNAUTHENTICATED' ? 401 : 403;
        return NextResponse.json(
          {
            ok: false,
            denied: true,
            code: precheck.code,
            error: precheck.message,
          },
          { status },
        );
      }
      if (!precheck.ok) {
        const status =
          precheck.code === 'NOT_FOUND'
            ? 404
            : precheck.code === 'ANONYMISED_RECORD'
              ? 409
              : 400;
        return NextResponse.json(
          { ok: false, code: precheck.code, error: precheck.error },
          { status },
        );
      }

      const fileEntries = formData
        .getAll('files')
        .filter(
          (entry): entry is File =>
            typeof entry !== 'string' && typeof entry?.arrayBuffer === 'function',
        );

      if (fileEntries.length > CORRESPONDENCE_MAX_ATTACHMENTS_PER_ENTRY) {
        return NextResponse.json(
          {
            ok: false,
            code: 'VALIDATION_ERROR',
            error: `You can attach up to ${CORRESPONDENCE_MAX_ATTACHMENTS_PER_ENTRY} files per entry.`,
          },
          { status: 400 },
        );
      }

      let totalBytes = 0;
      const validatedFiles: CorrespondenceFilePayload[] = [];
      for (const fileEntry of fileEntries) {
        if (fileEntry.size > precheck.maxAttachmentSizeBytes) {
          const mb = (precheck.maxAttachmentSizeBytes / (1024 * 1024)).toFixed(
            precheck.maxAttachmentSizeBytes % (1024 * 1024) === 0 ? 0 : 1,
          );
          return NextResponse.json(
            {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `"${fileEntry.name || 'file'}" is too large. The limit is ${mb} MB per file.`,
            },
            { status: 413 },
          );
        }
        totalBytes += fileEntry.size;
        if (totalBytes > CORRESPONDENCE_MAX_TOTAL_UPLOAD_BYTES) {
          return NextResponse.json(
            {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error:
                'These files are too large together. The combined limit is 25 MB per entry.',
            },
            { status: 413 },
          );
        }

        const bytes = new Uint8Array(await fileEntry.arrayBuffer());
        const validation = validateCorrespondenceAttachmentFile({
          fileName: fileEntry.name || 'attachment',
          declaredContentType: fileEntry.type || '',
          bytes,
          maxBytes: precheck.maxAttachmentSizeBytes,
        });
        if (!validation.ok) {
          const status =
            validation.code === 'CORRESPONDENCE_MALWARE_DETECTED'
              ? 422
              : validation.code === 'PAYLOAD_TOO_LARGE'
                ? 413
                : validation.code === 'UNSUPPORTED_MEDIA_TYPE'
                  ? 415
                  : 400;
          return NextResponse.json(
            { ok: false, code: validation.code, error: validation.error },
            { status },
          );
        }
        validatedFiles.push({
          fileName: validation.fileName,
          mimeType: validation.mimeType,
          bytes,
        });
      }

      const result = await createManualCorrespondenceRecord(
        {
          parentType,
          parentId,
          channel,
          direction,
          category,
          subject,
          summary,
          bodyText,
          senderDisplay,
          recipients,
          linkedPersonIds,
          linkedOrganisationIds,
          occurredAt,
          requestKey,
        },
        actor?.personId,
        {
          files: validatedFiles,
          ...(actor?.tenantContext ? { tenantCtx: actor.tenantContext } : {}),
        },
      );

      if (isActionDenied(result)) {
        const status = result.code === 'UNAUTHENTICATED' ? 401 : 403;
        return NextResponse.json(
          {
            ok: false,
            denied: true,
            code: result.code,
            error: result.message,
          },
          { status },
        );
      }
      if (!result.ok) {
        const status =
          result.code === 'NOT_FOUND'
            ? 404
            : result.code === 'ANONYMISED_RECORD' || result.code === 'CONFLICT'
              ? 409
              : 400;
        return NextResponse.json(
          { ok: false, code: result.code, error: result.error },
          { status },
        );
      }

      return NextResponse.json(
        {
          ok: true,
          entryId: result.entry.id,
          created: result.created,
          attachmentCount: result.entry.attachments.length,
        },
        {
          status: 200,
          headers: {
            'Cache-Control': 'no-store, max-age=0',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    } catch (err) {
      if (actor?.tenantContext?.tenantId && actor?.tenantContext?.correlationId) {
        try {
          emitTenantTelemetryException({
            eventName: 'api.correspondence.upload.unhandled_error',
            tenantId: actor.tenantContext.tenantId,
            correlationId: actor.tenantContext.correlationId,
            error: err,
          });
        } catch {
          // Never fail error responses if telemetry logging fails.
        }
      }
      return NextResponse.json(
        {
          ok: false,
          code: 'INTERNAL_ERROR',
          error:
            'Something went wrong while saving the correspondence entry. Please try again.',
        },
        { status: 500 },
      );
    }
  },
);
