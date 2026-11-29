import 'server-only';

/**
 * Administration email outbox viewer services (S1-06 / S1-14).
 */

import {
  mapRegisterErrorToDenial,
  type RegisterServiceDenialOrError,
  registerServiceFailure,
  resolveRegisterActorAndConfig,
} from './serviceSupport';
import { appendTenantAuditEntries, getOutboxRepository } from '@/platform/tenantRuntime';
import type {
  EmailOutboxAdminAttachmentResult,
  EmailOutboxAdminDetail,
  EmailOutboxAdminListItem,
  EmailOutboxStatus,
  TenantConfiguration,
  TenantContext,
} from '@platform/core';

export async function listOutboxMessagesForAdminRecord(
  filter: {
    status?: EmailOutboxStatus;
    limit?: number;
    offset?: number;
  } = {},
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | { ok: true; messages: readonly EmailOutboxAdminListItem[] }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, actor, permSet } = await resolveRegisterActorAndConfig(
      byId,
      options?.mfaVerified,
      options,
    );
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to view the email outbox.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to view the email outbox.',
      );
    }

    const messages = await getOutboxRepository().listVisibleOutboxRecordsForAdmin(
      ctx,
      {
        viewerId: actor.id,
        ...(filter.status ? { status: filter.status } : {}),
        limit: filter.limit,
        offset: filter.offset,
      },
    );
    return { ok: true, messages };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function getOutboxMessageForAdminRecord(
  input: { outboxId: string },
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  { ok: true; message: EmailOutboxAdminDetail } | RegisterServiceDenialOrError
> {
  try {
    const { ctx, actor, permSet } = await resolveRegisterActorAndConfig(
      byId,
      options?.mfaVerified,
      options,
    );
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to view the email outbox.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to view outbox messages.',
      );
    }

    const cleanId = input.outboxId?.trim() || '';
    if (!cleanId) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Email outbox message was not found.',
      );
    }

    const message = await getOutboxRepository().getVisibleOutboxRecordForAdmin(
      ctx,
      {
        outboxId: cleanId,
        viewerId: actor.id,
      },
    );
    if (!message) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Email outbox message was not found.',
      );
    }

    await appendTenantAuditEntries(ctx, [
      {
        recordType: 'email_outbox',
        recordId: message.id,
        action: 'view',
        field: 'Outbox message inspected',
        oldValue: '',
        newValue: `template=${message.templateKey} status=${message.status}`,
        byId: actor.id,
        at: new Date().toISOString(),
      },
    ]);

    return { ok: true, message };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function downloadOutboxAttachmentForAdminRecord(
  input: { outboxId: string; ordinal: number },
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | { ok: true; attachment: EmailOutboxAdminAttachmentResult }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, actor, permSet } = await resolveRegisterActorAndConfig(
      byId,
      options?.mfaVerified,
      options,
    );
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to download outbox attachments.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to download outbox attachments.',
      );
    }

    const cleanId = input.outboxId?.trim() || '';
    if (!cleanId || !Number.isInteger(input.ordinal) || input.ordinal < 0) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Email outbox attachment was not found.',
      );
    }

    const attachment =
      await getOutboxRepository().getVisibleOutboxAttachmentForAdmin(ctx, {
        outboxId: cleanId,
        ordinal: input.ordinal,
        viewerId: actor.id,
      });
    if (!attachment) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Email outbox attachment was not found.',
      );
    }

    await appendTenantAuditEntries(ctx, [
      {
        recordType: 'email_outbox_attachment',
        recordId: `${attachment.outboxId}:${attachment.ordinal}`,
        action: 'download',
        field: 'Outbox attachment downloaded',
        oldValue: '',
        newValue: `bytes=${attachment.byteSize} sha256=${attachment.sha256.slice(0, 12)}`,
        byId: actor.id,
        at: new Date().toISOString(),
      },
    ]);

    return { ok: true, attachment };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}
