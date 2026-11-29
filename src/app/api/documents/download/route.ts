import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { canActorAccessGeneratedDocument } from '@platform/core';
import {
  buildDocumentActorFromPerson,
  toMatterAccessSubject,
} from '@/domain/documentGeneration';
import { AuthorisationError } from '@/domain/rbac';
import type { Matter } from '@/domain/types';
import {
  getInformationBarrierRepository,
  getMatterRepository,
} from '@/platform/tenantRuntime';
import { guardedRoute } from '@/server/authorize';
import { getInitializedDocGenContext } from '@/server/documentGenerationServices';
import { withAuthenticatedActor } from '@/server/services';

export const GET = guardedRoute(
  'GET /api/documents/download',
  async (request: Request) => {
    let tenantIdForLog = 'unknown';
    let correlationIdForLog = `corr-dl-${crypto.randomUUID()}`;

    try {
      const url = new URL(request.url);
      const token = url.searchParams.get('token');
      if (!token) {
        return NextResponse.json(
          { error: 'Missing scoped download token.' },
          { status: 400 },
        );
      }

      return await withAuthenticatedActor(async (actor) => {
        const { ctx, user, config, repo, storage } =
          await getInitializedDocGenContext(actor.personId, actor.session);
        tenantIdForLog = ctx.tenantId;
        correlationIdForLog = ctx.correlationId;

        const verified = await storage.verifyScopedDownloadToken(ctx, token);
        if (verified.sub !== actor.personId) {
          return NextResponse.json(
            { error: 'You do not have permission to download this document.' },
            { status: 403 },
          );
        }

        if (!verified.documentId) {
          return NextResponse.json(
            { error: 'Document not found.' },
            { status: 404 },
          );
        }

        const doc = await repo.getDocumentById(ctx, verified.documentId);
        if (!doc || doc.isDeleted || doc.storageKey !== verified.blobKey) {
          return NextResponse.json(
            { error: 'Document not found.' },
            { status: 404 },
          );
        }

        const links = await repo.listLinksForDocument(ctx, doc.id);
        const linkedMatterIds = Array.from(
          new Set([
            ...(doc.primaryMatterId ? [doc.primaryMatterId] : []),
            ...links
              .filter((link) => link.entityType === 'matter')
              .map((link) => link.entityId),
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
        const referencedMattersById = new Map(
          referencedMatters.map((m) => [m.id, m]),
        );
        if (linkedMatterIds.some((id) => !referencedMattersById.has(id))) {
          return NextResponse.json(
            { error: 'Document not found.' },
            { status: 404 },
          );
        }

        const linkedMatters = linkedMatterIds
          .map((id) => toMatterAccessSubject(referencedMattersById.get(id)!))
          .filter((s): s is NonNullable<typeof s> => Boolean(s));
        const barrierContext =
          await getInformationBarrierRepository().listBarrierContextForTargets(
            ctx,
            user.id,
            { matterIds: linkedMatterIds },
          );
        const docActor = buildDocumentActorFromPerson(user, ctx);
        if (
          !canActorAccessGeneratedDocument(
            docActor,
            doc,
            linkedMatters,
            config,
            barrierContext,
          )
        ) {
          return NextResponse.json(
            { error: 'You do not have permission to download this document.' },
            { status: 403 },
          );
        }

        const bytes = await storage.getObjectBytes(ctx, {
          blobKey: verified.blobKey,
        });

        const isPdf = verified.fileName.toLowerCase().endsWith('.pdf');
        const contentType = isPdf
          ? 'application/pdf'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

        return new NextResponse(Buffer.from(bytes), {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Disposition': `attachment; filename="${verified.fileName.replace(/"/g, '')}"`,
            'Cache-Control': 'no-store, max-age=0',
          },
        });
      });
    } catch (err) {
      if (err instanceof AuthorisationError && err.code === 'UNAUTHENTICATED') {
        return NextResponse.json(
          { error: 'Authentication is required to download documents.' },
          { status: 401 },
        );
      }
      const code =
        err instanceof Error
          ? (err.message.split(':')[0]?.trim() || 'DOWNLOAD_ERROR')
          : 'DOWNLOAD_ERROR';
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'document_download_rejected',
          tenantId: tenantIdForLog,
          correlationId: correlationIdForLog,
          errorCode: code,
        }),
      );
      return NextResponse.json(
        {
          error:
            'Unable to download the requested document. The link may have expired or you may not have permission to access it.',
        },
        { status: 403 },
      );
    }
  },
);
