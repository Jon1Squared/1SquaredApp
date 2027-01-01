import { NextResponse } from 'next/server';
import { emitTenantTelemetryException } from '@platform/core';
import { guardedRoute } from '@/server/authorize';
import { resolveCorrespondenceAttachmentDownload } from '@/server/correspondenceServices';

export const dynamic = 'force-dynamic';

const UNIFORM_NOT_FOUND = {
  ok: false,
  code: 'NOT_FOUND',
  error: 'Attachment not found.',
} as const;

export const GET = guardedRoute(
  'GET /api/correspondence/download',
  async (request, _context, actor) => {
    try {
      const url = new URL(request.url);
      const token = url.searchParams.get('token')?.trim() ?? '';
      if (!token) {
        return NextResponse.json(UNIFORM_NOT_FOUND, { status: 404 });
      }

      const result = await resolveCorrespondenceAttachmentDownload(
        { token },
        actor?.personId,
        actor?.tenantContext ? { tenantCtx: actor.tenantContext } : undefined,
      );

      if (!result.ok) {
        return NextResponse.json(UNIFORM_NOT_FOUND, { status: 404 });
      }

      const rawName =
        result.attachment.fileName.replace(/[\r\n]/g, '_').trim() ||
        'attachment.bin';
      const asciiFallback =
        rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') ||
        'attachment.bin';
      const utf8Encoded = encodeURIComponent(rawName).replace(
        /['()*!]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      );

      return new NextResponse(Buffer.from(result.bytes), {
        status: 200,
        headers: {
          'Content-Type':
            result.attachment.mimeType || 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store, max-age=0',
        },
      });
    } catch (err) {
      if (actor?.tenantContext?.tenantId && actor?.tenantContext?.correlationId) {
        try {
          emitTenantTelemetryException({
            eventName: 'api.correspondence.download.unhandled_error',
            tenantId: actor.tenantContext.tenantId,
            correlationId: actor.tenantContext.correlationId,
            error: err,
          });
        } catch {
          // Never fail error responses if telemetry logging fails.
        }
      }
      return NextResponse.json(UNIFORM_NOT_FOUND, { status: 404 });
    }
  },
);
