import 'server-only';

/**
 * Shared transactional notification delivery services (`src/server/notificationDeliveryServices.ts`).
 *
 * Extracted S2-01 module: obeys the one-way dependency rule (never imports `./services`
 * or `@/server/services`) and imports one-way into `./informationBarrierServices`.
 *
 * Guarantees:
 * - In-app notifications, immediate email outbox rows and Teams activity outbox rows are
 *   written atomically inside the caller's database transaction (`enqueueNotificationInTx`).
 * - Outbox drains (`drainNotificationOutboxesBestEffort`) run strictly post-commit when
 *   outside an active tenant transaction (`!hasActiveTenantTransaction(ctx)`).
 * - `enquiryId`, `matterId`, `relatedMatterIds`, `targetPersonId` and `targetOrganisationId`
 *   are threaded into both outboxes so drain-time barrier re-checks work for matters,
 *   enquiries and converted matters.
 * - Locked notification preferences (`S2-D20` / ADR 0035 amendment) are clamped on enqueue.
 */

import {
  buildSafeTeamsActivityFromNotification,
  clampLockedNotificationPreference,
  collectBarrierTargetKeysForRecords,
  drainEmailOutboxForTenant,
  drainTeamsOutboxForTenant,
  emitTenantTelemetryEvent,
  hasActiveTenantTransaction,
  resolveEmailIntegrationConfig,
  resolveTeamsIntegrationConfig,
  type DocumentStorageProvider,
  type EmailOutboxRecord,
  type EmailSender,
  type InformationBarrierRecord,
  type KeyDate,
  type KeyVaultSecretReader,
  type RbacConfiguration,
  type RegisterRecord,
  type TeamsActivityOutboxRecord,
  type TeamsDevCatcherHandler,
  type TeamsNotifier,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
} from '@platform/core';
import { isLeaverPerson, isWorkingAtFirm } from '@/domain/employment';
import type {
  Enquiry,
  Matter,
  NotificationItem,
  NotificationKind,
  Person,
  Quote,
  Task,
  Team,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
  getOutboxRepository,
  getPartyRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import {
  buildMatterBarrierLookup,
  createEmptyViewerBarrierContext,
  extractNotificationBarrierTargets,
  hydrateViewerBarrierContext,
} from './informationBarrierServices';
import {
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import {
  escapeHtmlTextForEmail,
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
} from './serviceSupport';
import { resolveCurrentRequestCorrelationId } from './telemetry';

export function resolvePrimaryActiveEmailForPerson(person: Person): string | null {
  const activeEmails = (person.emails ?? []).filter(
    (entry) => entry.active !== false && entry.address?.trim(),
  );
  if (activeEmails.length === 0) {
    return null;
  }
  return (
    activeEmails.find((entry) => entry.isPrimary)?.address.trim() ??
    activeEmails[0]?.address.trim() ??
    null
  );
}

export interface NotificationAccessContext {
  readonly people: readonly Person[];
  readonly personById: ReadonlyMap<string, Person>;
  readonly teams: readonly Team[];
  readonly effectiveRbac: RbacConfiguration;
  readonly matterById: ReadonlyMap<string, Matter>;
  readonly enquiryById?: ReadonlyMap<string, Enquiry>;
  readonly quoteById?: ReadonlyMap<string, Quote>;
  readonly keyDateById?: ReadonlyMap<string, KeyDate>;
  readonly registerRecordById?: ReadonlyMap<string, RegisterRecord>;
  readonly activeBarriers?: readonly InformationBarrierRecord[];
}

export function buildNotificationAccessContext(params: {
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly effectiveRbac: RbacConfiguration;
  readonly matters: readonly Matter[];
  readonly enquiries?: readonly Enquiry[];
  readonly quotes?: readonly Quote[];
  readonly keyDates?: readonly KeyDate[];
  readonly registerRecords?: readonly RegisterRecord[];
  readonly activeBarriers?: readonly InformationBarrierRecord[];
}): NotificationAccessContext {
  return {
    people: params.people,
    personById: new Map(params.people.map((p) => [p.id, p])),
    teams: params.teams,
    effectiveRbac: params.effectiveRbac,
    matterById: new Map(params.matters.map((m) => [m.id, m])),
    enquiryById: params.enquiries ? new Map(params.enquiries.map((e) => [e.id, e])) : undefined,
    quoteById: params.quotes ? new Map(params.quotes.map((q) => [q.id, q])) : undefined,
    keyDateById: params.keyDates ? new Map(params.keyDates.map((kd) => [kd.id, kd])) : undefined,
    registerRecordById: params.registerRecords
      ? new Map(params.registerRecords.map((r) => [r.id, r]))
      : undefined,
    ...(params.activeBarriers ? { activeBarriers: params.activeBarriers } : {}),
  };
}

export function isEligibleNotificationRecipient(
  person: Person | null | undefined,
): person is Person {
  return Boolean(
    person &&
      person.isEmployee &&
      !person.mergedIntoId &&
      person.recordStatusId !== 'record_status.archived' &&
      !isLeaverPerson(person),
  );
}

/**
 * Verifies whether `item.recipientId` is an active employee entitled to view every matter
 * and personal draft enquiry linked to `item` (`R509`).
 * Checks direct `matterId`, `enquiryId`, `/matters/<id>` hrefs, linked tasks, key dates,
 * enquiries (personal drafts, `convertedMatterId`, `matters.sourceEnquiryId`), quotes, and registers.
 */
export async function canRecipientReceiveNotification(
  ctx: TenantContext,
  item: NotificationItem,
  options?: {
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatterIds?: readonly string[];
    readonly knownTask?: Task | null;
    readonly preloaded?: NotificationAccessContext;
    readonly suppressLog?: boolean;
  },
): Promise<{
  readonly allowed: boolean;
  readonly people: readonly Person[];
  readonly recipient: Person | null;
  readonly matterIds?: readonly string[];
  readonly targetPersonId?: string | null;
  readonly targetOrganisationId?: string | null;
}> {
  const partyRepo = getPartyRepository();
  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const taskRepo = getTaskWorkflowRepository();
  const hrRepo = getHrAndRbacRepository();
  const keyDateRepo = getKeyDateRepository();
  const registerRepo = getRegisterRepository();

  const preloaded = options?.preloaded;
  const [effectiveRbac, fetchedTask, directRecipient] = await Promise.all([
    preloaded
      ? Promise.resolve(preloaded.effectiveRbac)
      : loadEffectiveTenantRbacConfig(ctx, undefined, options?.tenantConfig),
    options?.knownTask !== undefined
      ? Promise.resolve(options.knownTask)
      : item.recordId
        ? taskRepo.getTaskById<Task>(ctx, item.recordId, { includeRestricted: true })
        : Promise.resolve(null),
    preloaded
      ? Promise.resolve(preloaded.personById.get(item.recipientId) ?? null)
      : partyRepo.getPersonById<Person>(ctx, item.recipientId),
  ]);

  const recipient = isEligibleNotificationRecipient(directRecipient) ? directRecipient : null;
  const loadedPeople: readonly Person[] = preloaded?.people ?? (recipient ? [recipient] : []);

  const deny = async (reasonCode: string): Promise<{
    readonly allowed: boolean;
    readonly people: readonly Person[];
    readonly recipient: Person | null;
  }> => {
    if (!options?.suppressLog) {
      emitTenantTelemetryEvent({
        eventName: 'notification.restricted_suppressed',
        tenantId: ctx.tenantId,
        correlationId: await resolveCurrentRequestCorrelationId(ctx.correlationId),
        severity: 'warn',
        properties: {
          recipientId: item.recipientId,
          recordId: item.recordId,
          matterId: item.matterId ?? '',
          kind: item.kind,
          reasonCode,
        },
      });
    }
    return { allowed: false, people: loadedPeople, recipient };
  };

  if (!recipient) {
    return deny('recipient_ineligible');
  }

  const taskById = new Map<string, Task>();
  if (fetchedTask) {
    taskById.set(fetchedTask.id, fetchedTask);
  }

  let matterById: ReadonlyMap<string, Matter>;
  let enquiryById: ReadonlyMap<string, Enquiry>;
  let quoteById: ReadonlyMap<string, Quote>;
  let keyDateById: ReadonlyMap<string, KeyDate>;
  let registerRecordById: ReadonlyMap<string, RegisterRecord>;
  let teams: readonly Team[];
  let peopleForRbac: readonly Person[] = loadedPeople;

  if (preloaded) {
    matterById = preloaded.matterById;
    enquiryById = preloaded.enquiryById ?? new Map();
    quoteById = preloaded.quoteById ?? new Map();
    keyDateById = preloaded.keyDateById ?? new Map();
    registerRecordById = preloaded.registerRecordById ?? new Map();
    teams = preloaded.teams;

    const missingKdIds = new Set<string>();
    if (fetchedTask?.linkedKeyDateId && !keyDateById.has(fetchedTask.linkedKeyDateId)) {
      missingKdIds.add(fetchedTask.linkedKeyDateId);
    }
    for (const lr of fetchedTask?.linkedRecords ?? []) {
      if (
        (lr as { recordType: string }).recordType === 'key_date' &&
        lr.recordId &&
        !keyDateById.has(lr.recordId)
      ) {
        missingKdIds.add(lr.recordId);
      }
    }
    const hrefKdPreMatch = /\/key-dates\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefKdPreMatch?.[1] && !keyDateById.has(hrefKdPreMatch[1])) {
      missingKdIds.add(hrefKdPreMatch[1]);
    }
    const preRecId = item.recordId?.trim();
    if (
      preRecId &&
      (preRecId.startsWith('KD-') || item.kind.startsWith('keydate_')) &&
      !keyDateById.has(preRecId)
    ) {
      missingKdIds.add(preRecId);
    }
    if (missingKdIds.size > 0) {
      const kdMap = new Map(keyDateById);
      const extraKds = await Promise.all(
        [...missingKdIds].map((id) =>
          keyDateRepo.getKeyDateById(ctx, id, item.recipientId, { includeRestricted: true }),
        ),
      );
      for (const kd of extraKds) {
        if (kd) kdMap.set(kd.id, kd);
      }
      keyDateById = kdMap;
    }
  } else {
    const candidateMatterIds = new Set<string>(
      (options?.knownMatterIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    if (item.matterId?.trim()) {
      candidateMatterIds.add(item.matterId.trim());
    }
    const hrefMatterMatch = /\/matters\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefMatterMatch?.[1]) candidateMatterIds.add(hrefMatterMatch[1]);

    const candidateEnquiryIds = new Set<string>();
    if (item.enquiryId?.trim()) {
      candidateEnquiryIds.add(item.enquiryId.trim());
    }
    const hrefEnqMatch = /\/enquiries\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefEnqMatch?.[1]) candidateEnquiryIds.add(hrefEnqMatch[1]);

    const candidateQuoteIds = new Set<string>();
    const hrefQuoteMatch = /\/quotes\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefQuoteMatch?.[1]) candidateQuoteIds.add(hrefQuoteMatch[1]);

    const candidateKeyDateIds = new Set<string>();
    const hrefKdMatch = /\/key-dates\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefKdMatch?.[1]) candidateKeyDateIds.add(hrefKdMatch[1]);

    const candidateRegisterIds = new Set<string>();
    const hrefRegMatch = /\/registers\/([^/?#]+)/.exec(item.href ?? '');
    if (hrefRegMatch?.[1]) candidateRegisterIds.add(hrefRegMatch[1]);

    if (fetchedTask) {
      for (const lr of fetchedTask.linkedRecords ?? []) {
        if (!lr.recordId) continue;
        if (lr.recordType === 'matter') candidateMatterIds.add(lr.recordId);
        else if (lr.recordType === 'enquiry') candidateEnquiryIds.add(lr.recordId);
        else if (lr.recordType === 'quote') candidateQuoteIds.add(lr.recordId);
        else if ((lr as { recordType: string }).recordType === 'key_date') {
          candidateKeyDateIds.add(lr.recordId);
        }
      }
      if (fetchedTask.linkedKeyDateId) {
        candidateKeyDateIds.add(fetchedTask.linkedKeyDateId);
      }
    } else if (item.recordId?.trim()) {
      const recId = item.recordId.trim();
      if (recId.startsWith('MAT-') || recId.startsWith('M-')) {
        candidateMatterIds.add(recId);
      } else if (recId.startsWith('ENQ-') || item.kind.startsWith('enquiry_')) {
        candidateEnquiryIds.add(recId);
      } else if (recId.startsWith('QTE-') || recId.startsWith('QT-')) {
        candidateQuoteIds.add(recId);
      } else if (recId.startsWith('KD-') || item.kind.startsWith('keydate_')) {
        candidateKeyDateIds.add(recId);
      } else if (recId.startsWith('REG-') || item.kind.startsWith('register_')) {
        candidateRegisterIds.add(recId);
      } else if (
        candidateMatterIds.size === 0 &&
        candidateEnquiryIds.size === 0 &&
        candidateQuoteIds.size === 0 &&
        candidateKeyDateIds.size === 0 &&
        candidateRegisterIds.size === 0
      ) {
        candidateMatterIds.add(recId);
        candidateEnquiryIds.add(recId);
        candidateQuoteIds.add(recId);
        candidateKeyDateIds.add(recId);
        candidateRegisterIds.add(recId);
      }
    }

    const [loadedKeyDates, loadedQuotes, loadedEnquiries, loadedRegisters] = await Promise.all([
      Promise.all(
        [...candidateKeyDateIds].map((id) =>
          keyDateRepo.getKeyDateById(ctx, id, item.recipientId, { includeRestricted: true }),
        ),
      ),
      Promise.all(
        [...candidateQuoteIds].map((id) =>
          intakeRepo.getQuoteById<Quote>(ctx, id, { includeRestricted: true }),
        ),
      ),
      Promise.all(
        [...candidateEnquiryIds].map((id) =>
          intakeRepo.getEnquiryById<Enquiry>(ctx, id, { includeRestricted: true }),
        ),
      ),
      Promise.all(
        [...candidateRegisterIds].map((id) =>
          registerRepo.getRegisterRecordById(ctx, id, { includeRestricted: true }),
        ),
      ),
    ]);

    const kdMap = new Map<string, KeyDate>();
    for (const kd of loadedKeyDates) {
      if (!kd) continue;
      kdMap.set(kd.id, kd);
      if (kd.matterId) candidateMatterIds.add(kd.matterId);
      if (kd.enquiryId) candidateEnquiryIds.add(kd.enquiryId);
    }

    const qMap = new Map<string, Quote>();
    for (const q of loadedQuotes) {
      if (!q) continue;
      qMap.set(q.id, q);
      if (q.convertedMatterId) candidateMatterIds.add(q.convertedMatterId);
      if (q.linkedEnquiryId) candidateEnquiryIds.add(q.linkedEnquiryId);
    }

    const enqMap = new Map<string, Enquiry>();
    for (const e of loadedEnquiries) {
      if (!e) continue;
      enqMap.set(e.id, e);
      if (e.convertedMatterId) candidateMatterIds.add(e.convertedMatterId);
    }

    const missingSecondaryEnqIds = [...candidateEnquiryIds].filter((id) => !enqMap.has(id));
    if (missingSecondaryEnqIds.length > 0) {
      const secondaryEnquiries = await Promise.all(
        missingSecondaryEnqIds.map((id) =>
          intakeRepo.getEnquiryById<Enquiry>(ctx, id, { includeRestricted: true }),
        ),
      );
      for (const e of secondaryEnquiries) {
        if (!e) continue;
        enqMap.set(e.id, e);
        if (e.convertedMatterId) candidateMatterIds.add(e.convertedMatterId);
      }
    }

    const regMap = new Map<string, RegisterRecord>();
    for (const r of loadedRegisters) {
      if (!r) continue;
      regMap.set(r.id, r as RegisterRecord);
      if (r.matterId) candidateMatterIds.add(r.matterId);
    }

    const sourceEnquiryIds = [...enqMap.keys()];
    const sourceQuoteIds = [...qMap.keys()];
    const needMatters =
      candidateMatterIds.size > 0 || sourceEnquiryIds.length > 0 || sourceQuoteIds.length > 0;
    const loadedMatters = needMatters
      ? await matterRepo.listMattersUnfilteredByIdsOrSources<Matter>(ctx, {
          ids: [...candidateMatterIds],
          sourceEnquiryIds,
          sourceQuoteIds,
        })
      : [];

    const mMap = new Map(loadedMatters.map((m) => [m.id, m]));
    matterById = mMap;
    enquiryById = enqMap;
    quoteById = qMap;
    keyDateById = kdMap;
    registerRecordById = regMap;

    if (mMap.size > 0 || candidateMatterIds.size > 0) {
      const lineManagerGrantsRestricted = Boolean(
        effectiveRbac.relationshipGrants?.some(
          (g) =>
            g.relationship === 'is_line_manager_of_target' &&
            g.permissions.includes('matter:restricted:access'),
        ),
      );
      const [loadedTeams, loadedAllPeople] = await Promise.all([
        hrRepo.listAllTeams<Team>(ctx),
        lineManagerGrantsRestricted ? loadStaffPeople(ctx) : Promise.resolve([recipient]),
      ]);
      teams = loadedTeams;
      peopleForRbac = loadedAllPeople;
    } else {
      teams = [];
    }
  }

  const extracted = extractNotificationBarrierTargets({
    item,
    matterById,
    taskById,
    keyDateById,
    enquiryById,
    quoteById,
    registerRecordById,
  });

  if (extracted.hiddenDraftEnquiry) {
    return deny('hidden_draft_enquiry');
  }

  const allMatterIds = new Set<string>(extracted.matterIds);
  for (const knownId of options?.knownMatterIds ?? []) {
    if (knownId?.trim()) {
      allMatterIds.add(knownId.trim());
    }
  }

  if (allMatterIds.size > 0 && teams.length === 0 && !preloaded) {
    teams = await hrRepo.listAllTeams<Team>(ctx);
  }

  const resolvedMatterIds = Array.from(allMatterIds);
  const resolvedMatters = resolvedMatterIds
    .map((id) => matterById.get(id))
    .filter((m): m is Matter => Boolean(m));
  const targetKeys = collectBarrierTargetKeysForRecords({
    matters: resolvedMatters,
    matterIds: resolvedMatterIds,
    personIds: extracted.personIds,
    organisationIds: extracted.organisationIds,
    documentIds: extracted.documentIds,
  });
  const hasEntityTargets =
    targetKeys.personIds.length > 0 ||
    targetKeys.organisationIds.length > 0 ||
    targetKeys.documentIds.length > 0;
  const recipientBarrierCtx =
    targetKeys.matterIds.length === 0 && !hasEntityTargets
      ? createEmptyViewerBarrierContext(recipient.id, ctx.tenantId)
      : preloaded?.activeBarriers !== undefined &&
          targetKeys.matterIds.every((id) => preloaded.matterById.has(id)) &&
          extracted.personIds.length === 0 &&
          extracted.organisationIds.length === 0 &&
          extracted.documentIds.length === 0
        ? buildMatterBarrierLookup(ctx.tenantId, preloaded.activeBarriers, resolvedMatters)(
            recipient.id,
          )
        : await hydrateViewerBarrierContext(ctx, recipient.id, targetKeys);

  for (const pId of extracted.personIds) {
    if (!canPersonAccessBarrierTarget('person', pId, recipient.id, recipientBarrierCtx)) {
      return deny('restricted_matter_denied');
    }
  }
  for (const oId of extracted.organisationIds) {
    if (!canPersonAccessBarrierTarget('organisation', oId, recipient.id, recipientBarrierCtx)) {
      return deny('restricted_matter_denied');
    }
  }
  for (const dId of extracted.documentIds) {
    if (!canPersonAccessBarrierTarget('document', dId, recipient.id, recipientBarrierCtx)) {
      return deny('restricted_matter_denied');
    }
  }

  for (const mId of resolvedMatterIds) {
    const matter = matterById.get(mId);
    if (
      !matter ||
      !canPersonAccessMatter(
        matter,
        recipient.id,
        recipient,
        {
          allPeople: peopleForRbac,
          teams,
          config: { rbac: effectiveRbac },
          tenantId: ctx.tenantId,
        },
        recipientBarrierCtx,
      )
    ) {
      return deny(matter ? 'restricted_matter_denied' : 'linked_matter_missing');
    }
  }

  return {
    allowed: true,
    people: peopleForRbac,
    recipient,
    matterIds: resolvedMatterIds,
    targetPersonId: extracted.personIds[0] ?? null,
    targetOrganisationId: extracted.organisationIds[0] ?? null,
  };
}

/**
 * Enqueues an immediate transactional email into `public.email_outbox` when
 * `integrations.email.provider !== 'disabled'` and the recipient's effective notification
 * preference (after applying `S2-D20` preference locks) resolves to `emailFrequency === 'immediate'`,
 * followed by a best-effort post-commit drain when outside an enclosing database transaction.
 */
export async function enqueueNotificationEmailIfImmediate(
  ctx: TenantContext,
  item: NotificationItem,
  options?: {
    readonly byId?: string | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly emailSender?: EmailSender;
    readonly secretReader?: KeyVaultSecretReader;
    readonly storageProvider?: DocumentStorageProvider;
    readonly drainImmediately?: boolean;
    readonly knownMatterIds?: readonly string[];
    readonly knownTask?: Task | null;
    readonly preloaded?: NotificationAccessContext;
    readonly recipientPerson?: Person | null;
    readonly accessAlreadyVerified?: boolean;
    readonly targetPersonId?: string | null;
    readonly targetOrganisationId?: string | null;
  },
): Promise<EmailOutboxRecord | null> {
  const tenantConfig = options?.tenantConfig ?? getActiveTenantConfiguration();
  const emailCfg = resolveEmailIntegrationConfig(tenantConfig);
  if ((emailCfg.provider ?? 'disabled') === 'disabled') {
    return null;
  }

  let verifiedRecipient: Person | null | undefined = options?.recipientPerson;
  let verifiedMatterIds: readonly string[] = options?.knownMatterIds ?? [];
  let verifiedTargetPersonId: string | null = options?.targetPersonId ?? null;
  let verifiedTargetOrganisationId: string | null = options?.targetOrganisationId ?? null;
  if (!options?.accessAlreadyVerified) {
    const access = await canRecipientReceiveNotification(ctx, item, {
      tenantConfig,
      knownMatterIds: options?.knownMatterIds,
      knownTask: options?.knownTask,
      preloaded: options?.preloaded,
    });
    if (!access.allowed) {
      return null;
    }
    verifiedRecipient = verifiedRecipient ?? access.recipient;
    if (access.matterIds && access.matterIds.length > 0) {
      verifiedMatterIds = access.matterIds;
    }
    verifiedTargetPersonId = access.targetPersonId ?? null;
    verifiedTargetOrganisationId = access.targetOrganisationId ?? null;
  }

  const outboxRepo = getOutboxRepository();
  const rawPreference = await outboxRepo.getNotificationPreference(
    ctx,
    item.recipientId,
    item.kind,
  );
  const effectivePreference = clampLockedNotificationPreference(item.kind, rawPreference);
  if (effectivePreference.emailFrequency !== 'immediate') {
    return null;
  }

  const recipientCandidate =
    verifiedRecipient ??
    options?.preloaded?.personById.get(item.recipientId) ??
    (await getPartyRepository().getPersonById<Person>(ctx, item.recipientId));
  const recipient =
    recipientCandidate && !recipientCandidate.mergedIntoId ? recipientCandidate : null;
  const recipientAddress = recipient
    ? resolvePrimaryActiveEmailForPerson(recipient)
    : null;
  if (!recipientAddress) {
    return null;
  }

  const subject = `[${tenantConfig.displayName}] ${item.title}`;
  const textLines = [item.title, item.detail, item.href ? `Open record: ${item.href}` : ''].filter(
    Boolean,
  );
  const htmlBody = [
    `<p><strong>${escapeHtmlTextForEmail(item.title)}</strong></p>`,
    item.detail ? `<p>${escapeHtmlTextForEmail(item.detail)}</p>` : '',
    item.href
      ? `<p>Reference path: <code>${escapeHtmlTextForEmail(item.href)}</code></p>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  const resolvedEmailMatterIds = Array.from(
    new Set([
      ...(item.matterId?.trim() ? [item.matterId.trim()] : []),
      ...verifiedMatterIds.map((id) => id.trim()).filter(Boolean),
    ]),
  );
  const resolvedEnquiryId = item.enquiryId?.trim() || null;
  const { record } = await outboxRepo.enqueueEmail(ctx, {
    idempotencyKey: `notification:${ctx.tenantId}:${item.id}`,
    templateKey: `notification.${item.kind}`,
    recipients: { to: [recipientAddress] },
    subject,
    htmlBody,
    textBody: textLines.join('\n\n'),
    recipientPersonId: item.recipientId,
    matterId:
      item.matterId?.trim() ||
      (resolvedEmailMatterIds.length === 1 ? resolvedEmailMatterIds[0] : null),
    ...(resolvedEnquiryId ? { enquiryId: resolvedEnquiryId } : {}),
    ...(resolvedEmailMatterIds.length > 0
      ? { relatedMatterIds: resolvedEmailMatterIds }
      : {}),
    ...(verifiedTargetPersonId ? { targetPersonId: verifiedTargetPersonId } : {}),
    ...(verifiedTargetOrganisationId
      ? { targetOrganisationId: verifiedTargetOrganisationId }
      : {}),
    createdByPersonId: options?.byId ?? item.byId ?? null,
    correlationId: ctx.correlationId,
  });

  if (options?.drainImmediately !== false && !hasActiveTenantTransaction(ctx)) {
    try {
      await drainEmailOutboxForTenant(ctx, {
        tenantConfig,
        outboxRepository: outboxRepo,
        emailSender: options?.emailSender,
        secretReader: options?.secretReader,
        storageProvider: options?.storageProvider,
        actorId: options?.byId ?? 'system:notification-immediate',
        batchSize: 10,
      });
    } catch {
      // Best-effort post-commit drain: outbox row remains pending/scheduled for retry by outbox-drain.
    }
  }

  return record;
}

/**
 * Enqueues a strictly scrubbed Teams Activity notification into `public.teams_activity_outbox`
 * when `integrations.teams.provider !== 'disabled'` and the recipient has opted in
 * (`teamsEnabled === true`) for `item.kind`, followed by a best-effort post-commit drain
 * when outside an enclosing database transaction (ADR 0035 §3.1).
 */
export async function enqueueNotificationTeamsActivityIfEnabled(
  ctx: TenantContext,
  item: NotificationItem,
  options?: {
    readonly byId?: string | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly teamsNotifier?: TeamsNotifier;
    readonly secretReader?: KeyVaultSecretReader;
    readonly teamsDevCatcherHandler?: TeamsDevCatcherHandler;
    readonly drainImmediately?: boolean;
    readonly knownMatterIds?: readonly string[];
    readonly knownTask?: Task | null;
    readonly preloaded?: NotificationAccessContext;
    readonly accessAlreadyVerified?: boolean;
    readonly targetPersonId?: string | null;
    readonly targetOrganisationId?: string | null;
  },
): Promise<TeamsActivityOutboxRecord | null> {
  const tenantConfig = options?.tenantConfig ?? getActiveTenantConfiguration();
  const teamsCfg = resolveTeamsIntegrationConfig(tenantConfig);
  if ((teamsCfg.provider ?? 'disabled') === 'disabled') {
    return null;
  }

  let verifiedTeamsMatterIds: readonly string[] = options?.knownMatterIds ?? [];
  let verifiedTeamsTargetPersonId: string | null = options?.targetPersonId ?? null;
  let verifiedTeamsTargetOrgId: string | null = options?.targetOrganisationId ?? null;
  if (!options?.accessAlreadyVerified) {
    const access = await canRecipientReceiveNotification(ctx, item, {
      tenantConfig,
      knownMatterIds: options?.knownMatterIds,
      knownTask: options?.knownTask,
      preloaded: options?.preloaded,
    });
    if (!access.allowed) {
      return null;
    }
    if (access.matterIds && access.matterIds.length > 0) {
      verifiedTeamsMatterIds = access.matterIds;
    }
    verifiedTeamsTargetPersonId = access.targetPersonId ?? null;
    verifiedTeamsTargetOrgId = access.targetOrganisationId ?? null;
  }

  const outboxRepo = getOutboxRepository();
  const preference = await outboxRepo.getNotificationPreference(
    ctx,
    item.recipientId,
    item.kind,
  );
  if (!preference.teamsEnabled) {
    return null;
  }

  const scrubbedActivity = buildSafeTeamsActivityFromNotification({
    tenantId: ctx.tenantId,
    notificationId: item.id,
    recipientPersonId: item.recipientId,
    kind: item.kind,
    href: item.href,
    recordId: item.recordId,
    correlationId: ctx.correlationId,
  });

  const resolvedTeamsMatterIds = Array.from(
    new Set([
      ...(item.matterId?.trim() ? [item.matterId.trim()] : []),
      ...verifiedTeamsMatterIds.map((id) => id.trim()).filter(Boolean),
    ]),
  );
  const resolvedTeamsEnquiryId = item.enquiryId?.trim() || null;
  const { record } = await outboxRepo.enqueueTeamsActivity(ctx, {
    idempotencyKey: scrubbedActivity.idempotencyKey,
    recipientPersonId: scrubbedActivity.recipientPersonId,
    activityType: scrubbedActivity.activityType,
    previewText: scrubbedActivity.previewText,
    templateParameters: scrubbedActivity.templateParameters,
    deepLinkPath: scrubbedActivity.deepLinkPath,
    ...(item.matterId?.trim() || resolvedTeamsMatterIds.length === 1
      ? {
          matterId:
            item.matterId?.trim() || resolvedTeamsMatterIds[0] || undefined,
        }
      : {}),
    ...(resolvedTeamsEnquiryId ? { enquiryId: resolvedTeamsEnquiryId } : {}),
    ...(resolvedTeamsMatterIds.length > 0
      ? { relatedMatterIds: resolvedTeamsMatterIds }
      : {}),
    ...(verifiedTeamsTargetPersonId
      ? { targetPersonId: verifiedTeamsTargetPersonId }
      : {}),
    ...(verifiedTeamsTargetOrgId
      ? { targetOrganisationId: verifiedTeamsTargetOrgId }
      : {}),
    correlationId: scrubbedActivity.correlationId,
    createdByPersonId: options?.byId ?? item.byId ?? null,
  });

  if (options?.drainImmediately !== false && !hasActiveTenantTransaction(ctx)) {
    try {
      await drainTeamsOutboxForTenant(ctx, {
        tenantConfig,
        outboxRepository: outboxRepo,
        teamsNotifier: options?.teamsNotifier,
        secretReader: options?.secretReader,
        devCatcherHandler: options?.teamsDevCatcherHandler,
        actorId: options?.byId ?? 'system:notification-teams',
        batchSize: 10,
      });
    } catch {
      // Best-effort post-commit drain: outbox row stays pending for outbox-drain.
    }
  }

  return record;
}

export interface DrainNotificationOutboxesOptions {
  readonly emailSender?: EmailSender;
  readonly teamsNotifier?: TeamsNotifier;
  readonly secretReader?: KeyVaultSecretReader;
  readonly storageProvider?: DocumentStorageProvider;
  readonly teamsDevCatcherHandler?: TeamsDevCatcherHandler;
  readonly batchSize?: number;
}

/**
 * Best-effort post-commit drain for both email and Teams activity outboxes.
 * Refuses to run when called inside an active database transaction.
 */
export async function drainNotificationOutboxesBestEffort(
  ctx: TenantContext,
  tenantConfig: TenantConfiguration | undefined,
  actorId: string,
  options?: DrainNotificationOutboxesOptions,
): Promise<void> {
  if (hasActiveTenantTransaction(ctx)) {
    return;
  }
  const effectiveCfg = tenantConfig ?? getActiveTenantConfiguration();
  const outboxRepo = getOutboxRepository();
  const batchSize = options?.batchSize ?? 10;
  const emailCfg = resolveEmailIntegrationConfig(effectiveCfg);
  if ((emailCfg.provider ?? 'disabled') !== 'disabled') {
    try {
      await drainEmailOutboxForTenant(ctx, {
        tenantConfig: effectiveCfg,
        outboxRepository: outboxRepo,
        emailSender: options?.emailSender,
        secretReader: options?.secretReader,
        storageProvider: options?.storageProvider,
        actorId,
        batchSize,
      });
    } catch {
      // Best-effort post-commit drain: outbox row remains pending/scheduled for retry by outbox-drain.
    }
  }
  const teamsCfg = resolveTeamsIntegrationConfig(effectiveCfg);
  if ((teamsCfg.provider ?? 'disabled') !== 'disabled') {
    try {
      await drainTeamsOutboxForTenant(ctx, {
        tenantConfig: effectiveCfg,
        outboxRepository: outboxRepo,
        teamsNotifier: options?.teamsNotifier,
        secretReader: options?.secretReader,
        devCatcherHandler: options?.teamsDevCatcherHandler,
        actorId,
        batchSize,
      });
    } catch {
      // Best-effort post-commit drain: outbox row stays pending for outbox-drain.
    }
  }
}

export const drainNotificationOutboxesAfterCommit = drainNotificationOutboxesBestEffort;

/**
 * Atomically writes an in-app notification plus immediate email and Teams outbox rows
 * inside the caller's active database transaction (`tx`). Always sets `drainImmediately: false`
 * so delivery runs only after the transaction commits.
 */
export async function enqueueNotificationInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  item: NotificationItem,
  options?: {
    readonly byId?: string | null;
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatterIds?: readonly string[];
    readonly knownTask?: Task | null;
    readonly preloaded?: NotificationAccessContext;
    readonly recipientPerson?: Person | null;
    readonly accessAlreadyVerified?: boolean;
    readonly targetPersonId?: string | null;
    readonly targetOrganisationId?: string | null;
  },
): Promise<boolean> {
  const tenantConfig = options?.tenantConfig ?? getActiveTenantConfiguration();
  let verifiedRecipient: Person | null | undefined = options?.recipientPerson;
  let verifiedMatterIds: readonly string[] = options?.knownMatterIds ?? [];
  let verifiedTargetPersonId: string | null = options?.targetPersonId ?? null;
  let verifiedTargetOrganisationId: string | null = options?.targetOrganisationId ?? null;
  if (!options?.accessAlreadyVerified) {
    const access = await canRecipientReceiveNotification(ctx, item, {
      tenantConfig,
      knownMatterIds: options?.knownMatterIds,
      knownTask: options?.knownTask,
      preloaded: options?.preloaded,
    });
    if (!access.allowed) {
      return false;
    }
    verifiedRecipient = verifiedRecipient ?? access.recipient;
    if (access.matterIds && access.matterIds.length > 0) {
      verifiedMatterIds = access.matterIds;
    }
    verifiedTargetPersonId = access.targetPersonId ?? null;
    verifiedTargetOrganisationId = access.targetOrganisationId ?? null;
  }

  const taskRepo = getTaskWorkflowRepository();
  await taskRepo.upsertNotificationInTx(tx, ctx, item);

  const enqueueOptions = {
    byId: options?.byId ?? item.byId,
    tenantConfig,
    drainImmediately: false,
    knownMatterIds: verifiedMatterIds,
    knownTask: options?.knownTask,
    preloaded: options?.preloaded,
    recipientPerson: verifiedRecipient,
    accessAlreadyVerified: true,
    targetPersonId: verifiedTargetPersonId,
    targetOrganisationId: verifiedTargetOrganisationId,
  };
  await enqueueNotificationEmailIfImmediate(ctx, item, enqueueOptions);
  await enqueueNotificationTeamsActivityIfEnabled(ctx, item, enqueueOptions);
  return true;
}

export async function pushNotification(
  ctx: TenantContext,
  input: {
    recipientId: string;
    kind: NotificationKind;
    title: string;
    detail: string;
    href: string;
    recordId: string;
    matterId?: string | null;
    enquiryId?: string | null;
    knownMatterIds?: readonly string[];
    knownTask?: Task | null;
    preloaded?: NotificationAccessContext;
    tenantConfig?: TenantConfiguration;
    byId: string;
    at?: string;
  },
): Promise<NotificationItem | null> {
  // Don't notify someone about an action they took themselves unless it's an overdue alert
  if (input.recipientId === input.byId && input.kind !== 'task_overdue') return null;
  const inferredMatterId =
    input.matterId ??
    (input.knownMatterIds?.length === 1 ? input.knownMatterIds[0] : undefined) ??
    (input.recordId.startsWith('MAT-') || input.recordId.startsWith('M-')
      ? input.recordId
      : /\/matters\/([^/?#]+)/.exec(input.href)?.[1] ?? null);
  const candidateItem: NotificationItem = {
    id: 'NTF-CHECK',
    recipientId: input.recipientId,
    kind: input.kind,
    title: input.title,
    detail: input.detail,
    href: input.href,
    recordId: input.recordId,
    ...(inferredMatterId ? { matterId: inferredMatterId } : {}),
    ...(input.enquiryId?.trim() ? { enquiryId: input.enquiryId.trim() } : {}),
    createdAt: input.at ?? new Date().toISOString(),
    read: false,
    byId: input.byId,
  };
  const access = await canRecipientReceiveNotification(ctx, candidateItem, {
    tenantConfig: input.tenantConfig,
    knownMatterIds: input.knownMatterIds,
    knownTask: input.knownTask,
    preloaded: input.preloaded,
  });
  if (!access.allowed) {
    return null;
  }

  const taskRepo = getTaskWorkflowRepository();
  const resolvedKnownMatterIds =
    access.matterIds && access.matterIds.length > 0
      ? access.matterIds
      : input.knownMatterIds;
  const wasInTx = hasActiveTenantTransaction(ctx);
  const item = await taskRepo.withTenantTransaction(ctx, async (tx) => {
    const id = await taskRepo.allocateNextNotificationId(ctx);
    const created: NotificationItem = {
      ...candidateItem,
      id,
    };
    await enqueueNotificationInTx(tx, ctx, created, {
      byId: input.byId,
      tenantConfig: input.tenantConfig,
      knownMatterIds: resolvedKnownMatterIds,
      knownTask: input.knownTask,
      preloaded: input.preloaded,
      recipientPerson: access.recipient,
      accessAlreadyVerified: true,
      targetPersonId: access.targetPersonId ?? null,
      targetOrganisationId: access.targetOrganisationId ?? null,
    });
    return created;
  });

  if (!wasInTx && !hasActiveTenantTransaction(ctx)) {
    await drainNotificationOutboxesBestEffort(ctx, input.tenantConfig, input.byId);
  }
  return item;
}

/**
 * Alerts active Risk & Compliance managers (`barrier:manage`) when a leaver reassignment
 * creates information barrier review tasks without an eligible reviewer, falling back to
 * `admin:access` holders if no active `barrier:manage` holder exists.
 *
 * Per ADR 0044 Decision 15 / R1024, these notices carry counts only and MUST NOT attach
 * `matterId`, `enquiryId`, `relatedMatterIds`, `targetPersonId` or `targetOrganisationId`
 * so drain-time barrier checks never drop them for a reviewer outside the barrier.
 */
export async function notifyUnassignedLeaverBarrierReviews(params: {
  readonly ctx: TenantContext;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantConfig: TenantConfiguration;
  readonly unassignedCount: number;
  readonly affectedRecordCount?: number;
  readonly byId: string;
  readonly nowIso: string;
  readonly emailSender?: EmailSender;
  readonly teamsNotifier?: TeamsNotifier;
  readonly excludePersonIds?: ReadonlySet<string>;
}): Promise<void> {
  if (params.unassignedCount <= 0) return;

  const taskRepo = getTaskWorkflowRepository();
  const activeEmployees = params.people.filter(
    (p) =>
      p.isEmployee &&
      !p.mergedIntoId &&
      isWorkingAtFirm(p) &&
      !params.excludePersonIds?.has(p.id),
  );
  const permsByPersonId = new Map<string, ReadonlySet<string>>();
  const getPerms = (p: Person): ReadonlySet<string> => {
    let cached = permsByPersonId.get(p.id);
    if (!cached) {
      cached = resolvePersonPermissionSet(p, {
        allPeople: params.people,
        teams: params.teams,
        mfaVerified: true,
        config: { ...params.tenantConfig, rbac: params.rbacConfig },
      }).permissions;
      permsByPersonId.set(p.id, cached);
    }
    return cached;
  };
  const barrierManagers = activeEmployees.filter((p) =>
    getPerms(p).has('barrier:manage'),
  );
  const recipients =
    barrierManagers.length > 0
      ? barrierManagers
      : activeEmployees.filter((p) => getPerms(p).has('admin:access'));
  const alertHref = barrierManagers.length > 0 ? '/barriers' : '/admin';

  const recordCount = params.affectedRecordCount ?? params.unassignedCount;
  const recordClause =
    recordCount === 1
      ? '1 reassigned record needs'
      : `${recordCount} reassigned records need`;
  const detail = `${recordClause} an information barrier review, but no eligible Risk & Compliance reviewer was available.`;

  if (recipients.length > 0) {
    const wasInTx = hasActiveTenantTransaction(params.ctx);
    await taskRepo.withTenantTransaction(params.ctx, async (tx) => {
      for (const recipient of recipients) {
        const id = await taskRepo.allocateNextNotificationId(params.ctx);
        const item: NotificationItem = {
          id,
          recipientId: recipient.id,
          kind: 'general',
          title: 'Unassigned information barrier review tasks',
          detail,
          href: alertHref,
          recordId: 'ADMIN-BARRIER-REVIEW',
          createdAt: params.nowIso,
          read: false,
          byId: params.byId,
        };
        await enqueueNotificationInTx(tx, params.ctx, item, {
          byId: params.byId,
          tenantConfig: params.tenantConfig,
          recipientPerson: recipient,
          accessAlreadyVerified: true,
        });
      }
    });

    if (!wasInTx && !hasActiveTenantTransaction(params.ctx)) {
      await drainNotificationOutboxesBestEffort(
        params.ctx,
        params.tenantConfig,
        params.byId,
        {
          emailSender: params.emailSender,
          teamsNotifier: params.teamsNotifier,
        },
      );
    }
  }

  try {
    emitTenantTelemetryEvent({
      eventName: 'barrier.leaver_reassignment.no_eligible_reviewer',
      severity: 'warn',
      tenantId: params.ctx.tenantId,
      correlationId: params.ctx.correlationId,
      properties: {
        unassignedReviewTaskCount: params.unassignedCount,
      },
    });
  } catch {
    // Telemetry errors must never fail completed leaver reassignments.
  }
}
