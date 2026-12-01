import 'server-only';

/**
 * Generic communication chasing configuration, stop controls, and subject adapters (S1-06 / S1-14).
 */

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
  getChasingRepository,
  getInformationBarrierRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getMoneyOnAccountRepository,
} from '@/platform/tenantRuntime';
import { evaluateQuoteEffectiveStatus, quoteWorkTypeSummary } from '@/domain/quotes';
import { isLeaverPerson } from '@/domain/employment';
import { isClosedOrArchivedMatterStatus } from '@/domain/workTypeConfig';
import { isMatterEngagementSignedForGate } from '@/domain/openingGate';
import {
  canPersonAccessMatter,
  hasPersonPermission,
  type RbacConfiguration,
} from './rbacRuntime';
import {
  collectBarrierTargetKeysForRecords,
  formatMinorUnitsGbp,
  poundsToMinorUnits,
  resolveChasingConfiguration,
  sumMinorUnits,
  validateChasingConfig,
  validateChasingRuleSchedule,
} from '@platform/core';
import { buildPerPersonBarrierContextLookup } from './informationBarrierServices';
import type {
  ChasingConfiguration,
  ChasingRuleConfig,
  ChasingRuleKey,
  CommunicationChaseEntityKind,
  CommunicationChaseRecord,
  CommunicationChaseStoppedReason,
  FirmAuditEntryInput,
  MinorUnits,
  MoneyOnAccountRequestRecord,
  ResolvedPermissionSet,
  TenantConfiguration,
  TenantContext,
  TenantSqlClient,
} from '@platform/core';
import type { Enquiry, Matter, Person, Quote, Task, Team } from '@/domain/types';

export async function resolveEffectiveChasingConfig(
  ctx: TenantContext,
  tenantConfig: TenantConfiguration = getActiveTenantConfiguration(),
): Promise<ChasingConfiguration> {
  const override = await getCatalogueRepository().getModuleConfig<
    Partial<ChasingConfiguration>
  >(ctx, 'communication_chasing');
  const merged = override
    ? {
        engagementLetter:
          override.engagementLetter ?? tenantConfig.chasing?.engagementLetter,
        quote: override.quote ?? tenantConfig.chasing?.quote,
        moneyOnAccount:
          override.moneyOnAccount ?? tenantConfig.chasing?.moneyOnAccount,
      }
    : tenantConfig.chasing;
  return resolveChasingConfiguration({
    chasing: merged as ChasingConfiguration | undefined,
  });
}

export async function saveChasingConfigRecord(
  newConfigInput: Partial<ChasingConfiguration>,
  reason: string,
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{ ok: true; config: ChasingConfiguration } | RegisterServiceDenialOrError> {
  try {
    const { ctx, actor, permSet } = await resolveRegisterActorAndConfig(
      byId,
      options?.mfaVerified,
      options,
    );
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to update communication chasing settings.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to update communication chasing settings.',
      );
    }
    const cleanReason = reason?.trim() || '';
    if (!cleanReason) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'An audited change reason is required to save communication chasing settings.',
      );
    }

    let schemaValidated: ChasingConfiguration;
    try {
      schemaValidated = validateChasingConfig(newConfigInput);
    } catch (err) {
      return registerServiceFailure(
        'CHASING_VALIDATION_ERROR',
        err instanceof Error ? err.message : 'Invalid chasing configuration.',
      );
    }

    for (const [key, rule] of [
      ['engagementLetter', schemaValidated.engagementLetter],
      ['quote', schemaValidated.quote],
      ['moneyOnAccount', schemaValidated.moneyOnAccount],
    ] as const) {
      const check = validateChasingRuleSchedule(rule, key);
      if (!check.ok) {
        return registerServiceFailure('CHASING_VALIDATION_ERROR', check.error);
      }
    }

    const catRepo = getCatalogueRepository();
    const nowIso = new Date().toISOString();
    const saved = await catRepo.withTenantTransaction(ctx, async () => {
      const prev =
        await catRepo.getModuleConfig<ChasingConfiguration>(
          ctx,
          'communication_chasing',
        );
      const stored = await catRepo.putModuleConfig<ChasingConfiguration>(
        ctx,
        'communication_chasing',
        schemaValidated,
        actor.id,
      );
      await appendTenantAuditEntries(ctx, [
        {
          recordType: 'chasing_config',
          recordId: 'FIRM-CHASING-CONFIG',
          action: 'update',
          field: 'Communication chasing configuration',
          oldValue: prev ? 'custom' : 'default',
          newValue: `engagement=${stored.engagementLetter.enabled ? 'on' : 'off'}(${stored.engagementLetter.firstChaseDays}/${stored.engagementLetter.secondChaseDays}/${stored.engagementLetter.escalateTaskDays}) quote=${stored.quote.enabled ? 'on' : 'off'} moa=${stored.moneyOnAccount.enabled ? 'on' : 'off'}`,
          byId: actor.id,
          at: nowIso,
          reason: cleanReason,
          snapshot: { before: prev, after: stored },
        },
      ]);
      return stored;
    });

    return { ok: true, config: saved };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function authorizeCommunicationChaseSubjectAccess(params: {
  readonly ctx: TenantContext;
  readonly actor: Person;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly permSet: ResolvedPermissionSet;
  readonly chase: CommunicationChaseRecord;
}): Promise<boolean> {
  const { ctx, actor, people, teams, rbacConfig, permSet, chase } = params;
  if (chase.entityKind === 'engagement_letter') {
    if (!permSet.permissions.has('matter:edit')) {
      return false;
    }
    const matter = await getMatterRepository().getMatterById<Matter>(
      ctx,
      chase.matterId ?? chase.entityId,
      { includeRestricted: true },
    );
    if (!matter) return false;
    const barrierContext =
      await getInformationBarrierRepository().listBarrierContextForTargets(
        ctx,
        actor.id,
        { matterIds: [matter.id] },
      );
    return canPersonAccessMatter(
      matter,
      actor.id,
      actor,
      {
        allPeople: people,
        teams,
        config: { rbac: rbacConfig },
      },
      barrierContext,
    );
  }
  if (chase.entityKind === 'money_on_account') {
    if (!permSet.permissions.has('money_on_account:request')) {
      return false;
    }
    let resolvedMatterId = chase.matterId?.trim() || '';
    if (!resolvedMatterId && chase.entityId) {
      const req = await getMoneyOnAccountRepository().getRequestById(
        ctx,
        chase.entityId,
      );
      resolvedMatterId = req?.matterId ?? '';
    }
    if (!resolvedMatterId) {
      return false;
    }
    const matter = await getMatterRepository().getMatterById<Matter>(
      ctx,
      resolvedMatterId,
      { includeRestricted: true },
    );
    if (!matter) return false;
    const barrierContext =
      await getInformationBarrierRepository().listBarrierContextForTargets(
        ctx,
        actor.id,
        { matterIds: [matter.id] },
      );
    return canPersonAccessMatter(
      matter,
      actor.id,
      actor,
      {
        allPeople: people,
        teams,
        config: { rbac: rbacConfig },
      },
      barrierContext,
    );
  }
  if (chase.entityKind === 'quote') {
    if (!permSet.permissions.has('quote:edit')) {
      return false;
    }
    const hasRestrictedMatterAccess = permSet.permissions.has(
      'matter:restricted:access',
    );
    const quoteHidden = await getIntakeQuoteRepository().isQuoteHiddenFromViewer(
      ctx,
      chase.quoteId ?? chase.entityId,
      actor.id,
      { hasRestrictedMatterAccess },
    );
    return !quoteHidden;
  }
  return false;
}

export async function stopCommunicationChaseRecord(
  input: {
    chaseId: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{ ok: true; chase: CommunicationChaseRecord } | RegisterServiceDenialOrError> {
  try {
    const { ctx, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (
      !permSet.permissions.has('matter:edit') &&
      !permSet.permissions.has('quote:edit') &&
      !permSet.permissions.has('money_on_account:request')
    ) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to stop communication chasing.',
      );
    }

    const cleanChaseId = input.chaseId?.trim() || '';
    if (!cleanChaseId) {
      return registerServiceFailure('VALIDATION_ERROR', 'Chase ID is required.');
    }

    const opaqueNotFound = () =>
      registerServiceFailure('NOT_FOUND', 'Communication chase was not found.');

    const chasingRepo = getChasingRepository();
    const chasePre = await chasingRepo.getChaseById(ctx, cleanChaseId);
    if (!chasePre) {
      return opaqueNotFound();
    }

    // R836: Subject access and kind-specific permission checks both collapse to identical
    // opaque NOT_FOUND so chase existence or entityKind is never revealed to unauthorised callers.
    const authorised = await authorizeCommunicationChaseSubjectAccess({
      ctx,
      actor,
      people,
      teams,
      rbacConfig,
      permSet,
      chase: chasePre,
    });
    if (!authorised) {
      return opaqueNotFound();
    }

    // R836: User-initiated stops always store 'manual_stop'; already-stopped chases are idempotent no-ops.
    const stopReason: CommunicationChaseStoppedReason = 'manual_stop';
    const stoppedAt = new Date().toISOString();
    const stopped = await chasingRepo.withTenantTransaction(ctx, async (tx) => {
      const lockRes = await tx.query<{ status: string }>(
        `SELECT status
           FROM public.communication_chases
          WHERE tenant_id = $1
            AND id = $2
          LIMIT 1
          FOR UPDATE`,
        [ctx.tenantId, chasePre.id],
      );
      const lockedStatus = lockRes.rows[0]?.status;
      if (!lockedStatus) return null;
      const res = await chasingRepo.stopChaseByIdInTx(tx, ctx, {
        chaseId: chasePre.id,
        reason: stopReason,
        stoppedByPersonId: actor.id,
        stoppedAt,
      });
      if (!res) return null;
      if (lockedStatus === 'active' || lockedStatus === 'needs_owner') {
        await appendTenantAuditEntries(ctx, [
          {
            recordType: 'communication_chase',
            recordId: res.id,
            action: 'update',
            field: 'Communication chase stopped',
            oldValue: lockedStatus,
            newValue: `${res.status} (${res.stoppedReason ?? stopReason})`,
            byId: actor.id,
            at: stoppedAt,
          },
        ]);
      }
      return res;
    });

    if (!stopped) {
      return opaqueNotFound();
    }
    return { ok: true, chase: stopped };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export interface CommunicationChaseExecutionContext {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly chase: CommunicationChaseRecord;
  readonly rule: ChasingRuleConfig;
  readonly tenantConfig: TenantConfiguration;
  readonly store: Awaited<ReturnType<typeof loadTenantCatalogueStoreView>>;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly nowIso: string;
}

export interface CommunicationChaseBuiltEmail {
  readonly templateKey: string;
  readonly subject: string;
  readonly textBody: string;
  readonly htmlBody: string;
  readonly recipientName?: string | null;
  readonly matterId?: string | null;
  readonly quoteId?: string | null;
  readonly enquiryId?: string | null;
}

export interface CommunicationChaseEscalationCandidatesSpec {
  readonly orderedPersonIds: readonly string[];
  readonly canPersonAccessSubject: (person: Person) => boolean;
  readonly taskTitle: string;
  readonly taskDescription: string;
  readonly failureTaskTitle?: string;
  readonly failureTaskDescription?: string;
  readonly linkedRecords: Task['linkedRecords'];
  readonly matterId?: string | null;
  readonly notificationDetail: string;
  readonly auditField: string;
  readonly autoTrigger: Task['autoTrigger'];
}

export interface CommunicationChaseAdapter<TSubject = unknown> {
  readonly entityKind: CommunicationChaseEntityKind;
  readonly ruleKey: ChasingRuleKey;
  checkStop(params: {
    readonly tx: TenantSqlClient;
    readonly ctx: TenantContext;
    readonly chase: CommunicationChaseRecord;
    readonly store: Awaited<ReturnType<typeof loadTenantCatalogueStoreView>>;
    readonly nowIso: string;
  }): Promise<
    | { readonly stop: true; readonly reason: CommunicationChaseStoppedReason }
    | { readonly stop: false; readonly subject: TSubject }
  >;
  buildEmail(params: {
    readonly tx: TenantSqlClient;
    readonly ctx: TenantContext;
    readonly chase: CommunicationChaseRecord;
    readonly stepIndex: 1 | 2;
    readonly rule: ChasingRuleConfig;
    readonly subject: TSubject;
    readonly recipientEmail: string;
    readonly recipientName: string;
    readonly tenantConfig: TenantConfiguration;
    readonly store: Awaited<ReturnType<typeof loadTenantCatalogueStoreView>>;
    readonly nowIso: string;
  }): Promise<CommunicationChaseBuiltEmail>;
  escalationCandidates(params: {
    readonly tx: TenantSqlClient;
    readonly ctx: TenantContext;
    readonly chase: CommunicationChaseRecord;
    readonly rule: ChasingRuleConfig;
    readonly subject: TSubject;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly nowIso: string;
  }): Promise<CommunicationChaseEscalationCandidatesSpec>;
  onEmailQueuedInTx?(params: {
    readonly tx: TenantSqlClient;
    readonly ctx: TenantContext;
    readonly chase: CommunicationChaseRecord;
    readonly stepIndex: 1 | 2;
    readonly outboxEmailId: string;
    readonly subject: TSubject;
    readonly triggeredById: string;
    readonly nowIso: string;
  }): Promise<void>;
}

export function resolveEligibleChaseEscalationAssignee(params: {
  readonly orderedPersonIds: readonly string[];
  readonly canPersonAccessSubject: (person: Person) => boolean;
  readonly people: readonly Person[];
}): Person | null {
  const seen = new Set<string>();
  for (const rawId of params.orderedPersonIds) {
    const candidateId = rawId?.trim();
    if (!candidateId || seen.has(candidateId)) continue;
    seen.add(candidateId);
    const candidate = params.people.find(
      (p) =>
        p.id === candidateId &&
        p.isEmployee &&
        !p.mergedIntoId &&
        !isLeaverPerson(p),
    );
    if (!candidate) continue;
    if (params.canPersonAccessSubject(candidate)) {
      return candidate;
    }
  }
  return null;
}

const ENGAGEMENT_LETTER_CHASE_ADAPTER: CommunicationChaseAdapter<Matter> = {
  entityKind: 'engagement_letter',
  ruleKey: 'engagementLetter',
  async checkStop({ ctx, chase, store }) {
    const matterId = chase.matterId ?? chase.entityId;
    const matter = await getMatterRepository().getMatterById<Matter>(
      ctx,
      matterId,
      { includeRestricted: true },
    );
    if (!matter) {
      return { stop: true, reason: 'entity_missing' };
    }
    if (isClosedOrArchivedMatterStatus(matter.matterStatusId, store.values)) {
      return { stop: true, reason: 'matter_closed' };
    }
    if (isMatterEngagementSignedForGate(matter)) {
      return { stop: true, reason: 'signed' };
    }
    return { stop: false, subject: matter };
  },
  async buildEmail({
    stepIndex,
    subject: matter,
    recipientName,
    tenantConfig,
    store,
  }) {
    const firmName = store.firm.name || tenantConfig.displayName || 'the firm';
    const isSecond = stepIndex === 2;
    const subject = isSecond
      ? `Second reminder: Client Care & Engagement Letter (${matter.matterNumber || matter.id})`
      : `Reminder: Client Care & Engagement Letter (${matter.matterNumber || matter.id})`;
    const textBody = isSecond
      ? `Dear ${recipientName},\n\nWe are writing again regarding the Client Care & Engagement Letter for ${matter.title} (${matter.matterNumber || matter.id}). Please sign and return a scanned copy or clear photograph so we can confirm your instructions and begin work.\n\nYours faithfully,\n${firmName}`
      : `Dear ${recipientName},\n\nThis is a friendly reminder regarding the Client Care & Engagement Letter sent for ${matter.title} (${matter.matterNumber || matter.id}). Please sign and return a scanned copy or clear photograph at your convenience.\n\nYours faithfully,\n${firmName}`;
    const htmlBody = `<p>Dear ${escapeHtmlTextForEmail(recipientName)},</p><p>${escapeHtmlTextForEmail(textBody.split('\n\n')[1] ?? textBody)}</p><p>Yours faithfully,<br/>${escapeHtmlTextForEmail(firmName)}</p>`;
    return {
      templateKey: isSecond
        ? 'communication.chase.engagement_letter.step2'
        : 'communication.chase.engagement_letter.step1',
      subject,
      textBody,
      htmlBody,
      recipientName,
      matterId: matter.id,
    };
  },
  async escalationCandidates({
    tx,
    ctx,
    rule,
    subject: matter,
    people,
    teams,
    rbacConfig,
  }) {
    const owningTeam =
      (matter.owningTeamId
        ? teams.find(
            (t) =>
              t.active &&
              (t.id === matter.owningTeamId ||
                t.orgTeamId === matter.owningTeamId),
          )
        : undefined) ??
      (matter.practiceAreaId
        ? teams.find(
            (t) =>
              t.active && t.practiceAreaIds.includes(matter.practiceAreaId),
          )
        : undefined);
    const orderedPersonIds = [
      matter.leadFeeEarnerId,
      matter.responsiblePartnerId,
      matter.supervisingPartnerId,
      ...(owningTeam?.leadIds ?? []),
    ].filter((id): id is string => Boolean(id?.trim()));
    const activeBarriersMap =
      await getInformationBarrierRepository().listActiveBarriersForMatterIdsInTx(
        tx,
        ctx,
        [matter.id],
      );
    const chaseTargetKeys = collectBarrierTargetKeysForRecords({
      matters: [matter],
    });
    const buildCandidateBarrierContext = buildPerPersonBarrierContextLookup(
      ctx.tenantId,
      activeBarriersMap,
      chaseTargetKeys.matterIds,
      {
        personIds: chaseTargetKeys.personIds,
        organisationIds: chaseTargetKeys.organisationIds,
      },
    );
    return {
      orderedPersonIds,
      canPersonAccessSubject: (candidate) =>
        canPersonAccessMatter(
          matter,
          candidate.id,
          candidate,
          {
            allPeople: people,
            teams,
            config: { rbac: rbacConfig },
          },
          buildCandidateBarrierContext(candidate.id),
        ),
      taskTitle: `Follow up unsigned engagement letter: ${matter.matterNumber || matter.id}`,
      taskDescription: `No signed engagement letter has been recorded after ${rule.escalateTaskDays} days. Please contact the client to confirm instructions.`,
      failureTaskTitle: `Follow up failed engagement chase: ${matter.matterNumber || matter.id}`,
      failureTaskDescription: `Automated engagement chasing failed 3 times consecutively for ${matter.matterNumber || matter.id}. Please review and follow up directly with the client.`,
      linkedRecords: [{ recordType: 'matter', recordId: matter.id }],
      matterId: matter.id,
      notificationDetail: 'Engagement letter chase escalated',
      auditField: 'Engagement chase escalation task',
      autoTrigger: 'communication_chase_escalation',
    };
  },
};

const QUOTE_CHASE_ADAPTER: CommunicationChaseAdapter<Quote> = {
  entityKind: 'quote',
  ruleKey: 'quote',
  async checkStop({ ctx, chase, store, nowIso }) {
    const quoteId = chase.quoteId ?? chase.entityId;
    const quote = await getIntakeQuoteRepository().getQuoteById<Quote>(
      ctx,
      quoteId,
      { includeRestricted: true },
    );
    if (!quote) {
      return { stop: true, reason: 'entity_missing' };
    }
    if (quote.status === 'Accepted') {
      return { stop: true, reason: 'accepted' };
    }
    if (quote.status === 'Declined') {
      return { stop: true, reason: 'declined' };
    }
    if (quote.status === 'Expired') {
      return { stop: true, reason: 'expired' };
    }
    if (quote.status === 'Superseded' || quote.status === 'Draft') {
      return { stop: true, reason: 'superseded' };
    }
    const effective = evaluateQuoteEffectiveStatus(quote, new Date(nowIso));
    if (effective === 'Expired') {
      return { stop: true, reason: 'expired' };
    }
    if (quote.convertedMatterId) {
      const convertedMatter = await getMatterRepository().getMatterById<Matter>(
        ctx,
        quote.convertedMatterId,
        { includeRestricted: true },
      );
      if (
        convertedMatter &&
        isClosedOrArchivedMatterStatus(
          convertedMatter.matterStatusId,
          store.values,
        )
      ) {
        return { stop: true, reason: 'matter_closed' };
      }
    }
    return { stop: false, subject: quote };
  },
  async buildEmail({
    stepIndex,
    subject: quote,
    recipientName,
    tenantConfig,
    store,
  }) {
    const firmName = store.firm.name || tenantConfig.displayName || 'the firm';
    const workTypeLabel = quoteWorkTypeSummary(quote, store.values);
    const totalPence = poundsToMinorUnits(
      Number.isFinite(Number(quote.totalIncVat))
        ? String(quote.totalIncVat)
        : '0',
    );
    const totalFormatted = formatMinorUnitsGbp(totalPence);
    const isSecond = stepIndex === 2;
    const subject = isSecond
      ? `Second reminder: Fee Quote ${quote.reference} (v${quote.version})`
      : `Reminder: Fee Quote ${quote.reference} (v${quote.version})`;
    const validityLine = quote.validUntil
      ? ` This quote remains valid until ${quote.validUntil}.`
      : '';
    const poaNote =
      quote.paymentOnAccountRequired &&
      typeof quote.paymentOnAccountPence === 'number' &&
      quote.paymentOnAccountPence > 0
        ? ` A Payment on Account of ${formatMinorUnitsGbp(quote.paymentOnAccountPence)} will be required before work begins.`
        : '';
    const textBody = isSecond
      ? `Dear ${recipientName},\n\nWe are following up again regarding your fee quote ${quote.reference} (Version ${quote.version}) for ${workTypeLabel} (${totalFormatted} inc. VAT).${poaNote}${validityLine}\n\nPlease let us know if you would like us to proceed.\n\nYours faithfully,\n${firmName}`
      : `Dear ${recipientName},\n\nThis is a friendly reminder regarding your fee quote ${quote.reference} (Version ${quote.version}) for ${workTypeLabel} (${totalFormatted} inc. VAT).${poaNote}${validityLine}\n\nPlease let us know if you have any questions or would like us to proceed.\n\nYours faithfully,\n${firmName}`;
    const bodyPara = textBody.split('\n\n')[1] ?? textBody;
    const htmlBody = `<p>Dear ${escapeHtmlTextForEmail(recipientName)},</p><p>${escapeHtmlTextForEmail(bodyPara)}</p><p>Please reply to this email or contact your fee earner if you would like to proceed.</p><p>Yours faithfully,<br/>${escapeHtmlTextForEmail(firmName)}</p>`;
    return {
      templateKey: isSecond
        ? 'communication.chase.quote.step2'
        : 'communication.chase.quote.step1',
      subject,
      textBody,
      htmlBody,
      recipientName,
      quoteId: quote.id,
      matterId: quote.convertedMatterId ?? null,
      enquiryId: quote.linkedEnquiryId ?? null,
    };
  },
  async onEmailQueuedInTx({
    tx,
    ctx,
    chase,
    stepIndex,
    outboxEmailId,
    subject: quote,
    triggeredById,
    nowIso,
  }) {
    const intakeRepo = getIntakeQuoteRepository();
    const lockedQuote = await intakeRepo.getQuoteByIdForUpdateInTx<Quote>(
      tx,
      ctx,
      quote.id,
      { includeRestricted: true },
    );
    if (!lockedQuote) return;
    lockedQuote.timeline.push({
      id: `QT-CHS-${chase.id}-S${stepIndex}`,
      kind: 'follow_up',
      at: nowIso,
      byId: triggeredById,
      title: `Automated follow-up email #${stepIndex} queued`,
      detail: `Outbox ${outboxEmailId}`,
    });
    lockedQuote.updatedAt = nowIso;
    await intakeRepo.upsertQuoteInTx(tx, ctx, lockedQuote);
  },
  async escalationCandidates({
    tx,
    ctx,
    rule,
    subject: quote,
    people,
    teams,
    rbacConfig,
  }) {
    const intakeRepo = getIntakeQuoteRepository();
    const [convertedMatter, linkedEnq] = await Promise.all([
      quote.convertedMatterId
        ? getMatterRepository().getMatterById<Matter>(
            ctx,
            quote.convertedMatterId,
            { includeRestricted: true },
          )
        : Promise.resolve(null),
      quote.linkedEnquiryId
        ? intakeRepo.getEnquiryById<Enquiry>(
            ctx,
            quote.linkedEnquiryId,
            { includeRestricted: true },
          )
        : Promise.resolve(null),
    ]);
    const owningTeam =
      (quote.assignedTeamId
        ? teams.find((t) => t.active && t.id === quote.assignedTeamId)
        : undefined) ??
      (quote.practiceAreaId
        ? teams.find(
            (t) => t.active && t.practiceAreaIds.includes(quote.practiceAreaId),
          )
        : undefined);
    const orderedPersonIds = [
      quote.feeEarnerId,
      ...(owningTeam?.leadIds ?? []),
    ].filter((id): id is string => Boolean(id?.trim()));

    const eligibleCandidateIds = new Set<string>();
    const checkedIds = new Set<string>();
    for (const candidateId of orderedPersonIds) {
      if (checkedIds.has(candidateId)) continue;
      checkedIds.add(candidateId);
      const candidate = people.find((p) => p.id === candidateId);
      if (!candidate || candidate.mergedIntoId || !candidate.isEmployee) {
        continue;
      }
      if (
        !hasPersonPermission(candidate, 'quote:view', {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        })
      ) {
        continue;
      }
      const hasRestrictedMatterAccess = hasPersonPermission(
        candidate,
        'matter:restricted:access',
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
      );
      const isHidden = await intakeRepo.isQuoteHiddenFromViewerInTx(
        tx,
        ctx,
        quote.id,
        candidate.id,
        { hasRestrictedMatterAccess },
      );
      if (!isHidden) {
        eligibleCandidateIds.add(candidate.id);
      }
    }

    const linkedRecords: Task['linkedRecords'] = [
      { recordType: 'quote', recordId: quote.id },
      ...(convertedMatter
        ? [{ recordType: 'matter' as const, recordId: convertedMatter.id }]
        : []),
      ...(linkedEnq
        ? [{ recordType: 'enquiry' as const, recordId: linkedEnq.id }]
        : []),
    ];

    return {
      orderedPersonIds,
      canPersonAccessSubject: (candidate) => eligibleCandidateIds.has(candidate.id),
      taskTitle: `Follow up open quote: ${quote.reference} (v${quote.version})`,
      taskDescription: `No outcome has been recorded for quote ${quote.reference} after ${rule.escalateTaskDays} days. Please follow up with the prospect or client.`,
      failureTaskTitle: `Follow up failed quote chase: ${quote.reference}`,
      failureTaskDescription: `Automated quote chasing failed 3 times consecutively for ${quote.reference}. Please review and follow up directly.`,
      linkedRecords,
      matterId: quote.convertedMatterId ?? null,
      notificationDetail: 'Quote chase escalated',
      auditField: 'Quote chase escalation task',
      autoTrigger: 'communication_chase_escalation',
    };
  },
};

interface MoneyOnAccountChaseSubject {
  readonly request: MoneyOnAccountRequestRecord;
  readonly matter: Matter;
  readonly outstandingPence: MinorUnits;
  readonly receivedPence: MinorUnits;
}

const MONEY_ON_ACCOUNT_CHASE_ADAPTER: CommunicationChaseAdapter<MoneyOnAccountChaseSubject> = {
  entityKind: 'money_on_account',
  ruleKey: 'moneyOnAccount',
  async checkStop({ tx, ctx, chase, store }) {
    const moaRepo = getMoneyOnAccountRepository();
    const request = await moaRepo.getRequestByIdInTx(tx, ctx, chase.entityId);
    if (!request) {
      return { stop: true, reason: 'entity_missing' };
    }
    if (request.status === 'received') {
      return { stop: true, reason: 'received' };
    }
    if (request.status === 'cancelled') {
      return { stop: true, reason: 'cancelled' };
    }
    const matter = await getMatterRepository().getMatterById<Matter>(
      ctx,
      request.matterId,
      { includeRestricted: true },
    );
    if (!matter) {
      return { stop: true, reason: 'entity_missing' };
    }
    if (isClosedOrArchivedMatterStatus(matter.matterStatusId, store.values)) {
      return { stop: true, reason: 'matter_closed' };
    }
    const receipts = await moaRepo.listReceiptsForRequestInTx(tx, ctx, request.id);
    const receivedPence = sumMinorUnits(
      receipts.filter((r) => !r.reversedAt?.trim()).map((r) => r.amountPence),
    );
    const outstandingPence = Math.max(0, request.requestedAmountPence - receivedPence);
    if (outstandingPence <= 0) {
      return { stop: true, reason: 'received' };
    }
    return {
      stop: false,
      subject: { request, matter, outstandingPence, receivedPence },
    };
  },
  async buildEmail({
    stepIndex,
    subject: { request, matter, outstandingPence },
    recipientName,
    tenantConfig,
    store,
  }) {
    const firmName = store.firm.name || tenantConfig.displayName || 'the firm';
    const ca = request.bankDetailsSnapshot;
    const outstandingFormatted = formatMinorUnitsGbp(outstandingPence);
    const matterRef = matter.matterNumber || matter.id;
    const isSecond = stepIndex === 2;
    const subject = isSecond
      ? `Second reminder: Payment on account (${request.paymentReference}) — ${matter.title}`
      : `Reminder: Payment on account (${request.paymentReference}) — ${matter.title}`;

    const bankDetailsSummary = [
      `Account name: ${ca.accountName}`,
      `Bank: ${ca.bankName}`,
      `Sort code: ${ca.sortCode}`,
      `Account number: ${ca.accountNumber}`,
      ...(ca.iban?.trim() ? [`IBAN: ${ca.iban.trim()}`] : []),
      ...(ca.bic?.trim() ? [`BIC: ${ca.bic.trim()}`] : []),
      `Payment reference (required): ${request.paymentReference}`,
      `Amount outstanding: ${outstandingFormatted}`,
    ];

    const leadLine = isSecond
      ? `We are writing again regarding our payment on account request (${request.paymentReference}) for ${matter.title} (${matterRef}). Balance outstanding: ${outstandingFormatted}.`
      : `This is a friendly reminder regarding our payment on account request (${request.paymentReference}) for ${matter.title} (${matterRef}). Balance outstanding: ${outstandingFormatted}.`;

    const textBody = [
      `Dear ${recipientName},`,
      '',
      leadLine,
      '',
      ...bankDetailsSummary,
      '',
      'Please quote the exact payment reference shown above so we can allocate your transfer promptly.',
      '',
      `Yours faithfully,\n${firmName}`,
    ].join('\n');

    const bankHtmlList = bankDetailsSummary
      .map((line) => `<li>${escapeHtmlTextForEmail(line)}</li>`)
      .join('');
    const htmlBody = `<p>Dear ${escapeHtmlTextForEmail(recipientName)},</p><p>${escapeHtmlTextForEmail(leadLine)}</p><ul>${bankHtmlList}</ul><p>Please quote the exact payment reference shown above so we can allocate your transfer promptly.</p><p>Yours faithfully,<br/>${escapeHtmlTextForEmail(firmName)}</p>`;

    return {
      templateKey: isSecond
        ? 'communication.chase.money_on_account.step2'
        : 'communication.chase.money_on_account.step1',
      subject,
      textBody,
      htmlBody,
      recipientName,
      matterId: matter.id,
      quoteId: request.quoteId ?? matter.sourceQuoteId ?? null,
    };
  },
  async escalationCandidates({
    tx,
    ctx,
    rule,
    subject: { request, matter, outstandingPence },
    people,
    teams,
    rbacConfig,
  }) {
    const owningTeam =
      (matter.owningTeamId
        ? teams.find(
            (t) =>
              t.active &&
              (t.id === matter.owningTeamId ||
                t.orgTeamId === matter.owningTeamId),
          )
        : undefined) ??
      (matter.practiceAreaId
        ? teams.find(
            (t) =>
              t.active && t.practiceAreaIds.includes(matter.practiceAreaId),
          )
        : undefined);
    const orderedPersonIds = [
      matter.leadFeeEarnerId,
      matter.responsiblePartnerId,
      matter.supervisingPartnerId,
      ...(owningTeam?.leadIds ?? []),
    ].filter((id): id is string => Boolean(id?.trim()));

    const linkedRecords: Task['linkedRecords'] = [
      { recordType: 'matter', recordId: matter.id },
      ...(request.quoteId
        ? [{ recordType: 'quote' as const, recordId: request.quoteId }]
        : []),
    ];

    const activeBarriersMap =
      await getInformationBarrierRepository().listActiveBarriersForMatterIdsInTx(
        tx,
        ctx,
        [matter.id],
      );
    const chaseTargetKeys = collectBarrierTargetKeysForRecords({
      matters: [matter],
    });
    const buildCandidateBarrierContext = buildPerPersonBarrierContextLookup(
      ctx.tenantId,
      activeBarriersMap,
      chaseTargetKeys.matterIds,
      {
        personIds: chaseTargetKeys.personIds,
        organisationIds: chaseTargetKeys.organisationIds,
      },
    );
    const intakeRepo = getIntakeQuoteRepository();
    const eligibleCandidateIds = new Set<string>();
    const checkedIds = new Set<string>();
    for (const candidateId of orderedPersonIds) {
      if (checkedIds.has(candidateId)) continue;
      checkedIds.add(candidateId);
      const candidate = people.find((p) => p.id === candidateId);
      if (!candidate || candidate.mergedIntoId || !candidate.isEmployee) {
        continue;
      }
      if (
        !canPersonAccessMatter(
          matter,
          candidate.id,
          candidate,
          {
            allPeople: people,
            teams,
            config: { rbac: rbacConfig },
          },
          buildCandidateBarrierContext(candidate.id),
        )
      ) {
        continue;
      }
      if (request.quoteId) {
        const hasRestrictedMatterAccess = hasPersonPermission(
          candidate,
          'matter:restricted:access',
          {
            allPeople: people,
            teams,
            config: { rbac: rbacConfig },
          },
        );
        const quoteHidden = await intakeRepo.isQuoteHiddenFromViewerInTx(
          tx,
          ctx,
          request.quoteId,
          candidate.id,
          { hasRestrictedMatterAccess },
        );
        if (quoteHidden) continue;
      }
      eligibleCandidateIds.add(candidate.id);
    }

    return {
      orderedPersonIds,
      canPersonAccessSubject: (candidate) => eligibleCandidateIds.has(candidate.id),
      taskTitle: `Follow up outstanding payment on account: ${request.paymentReference} (${matter.matterNumber || matter.id})`,
      taskDescription: `Payment on account ${request.paymentReference} (${formatMinorUnitsGbp(outstandingPence)} remaining) remains unpaid after ${rule.escalateTaskDays} days. Please contact the client to follow up.`,
      failureTaskTitle: `Follow up failed money on account chase: ${request.paymentReference}`,
      failureTaskDescription: `Automated payment on account chasing failed 3 times consecutively for ${request.paymentReference} (${matter.matterNumber || matter.id}). Please review and follow up directly.`,
      linkedRecords,
      matterId: matter.id,
      notificationDetail: 'Money on account chase escalated',
      auditField: 'Money on account chase escalation task',
      autoTrigger: 'communication_chase_escalation',
    };
  },
};

export const COMMUNICATION_CHASE_ADAPTERS: ReadonlyMap<
  CommunicationChaseEntityKind,
  CommunicationChaseAdapter<unknown>
> = new Map<CommunicationChaseEntityKind, CommunicationChaseAdapter<unknown>>([
  [
    'engagement_letter',
    ENGAGEMENT_LETTER_CHASE_ADAPTER as CommunicationChaseAdapter<unknown>,
  ],
  [
    'quote',
    QUOTE_CHASE_ADAPTER as CommunicationChaseAdapter<unknown>,
  ],
  [
    'money_on_account',
    MONEY_ON_ACCOUNT_CHASE_ADAPTER as CommunicationChaseAdapter<unknown>,
  ],
]);

export function buildZeroPiiChaseStepAuditEntry(params: {
  readonly tenantId: string;
  readonly chaseId: string;
  readonly stepIndex: number;
  readonly action: string;
  readonly field: string;
  readonly outcome: string;
  readonly actorId: string;
  readonly at: string;
}): FirmAuditEntryInput {
  return {
    recordType: 'communication_chase',
    recordId: params.chaseId,
    action: params.action,
    field: params.field,
    oldValue: `step=${params.stepIndex}`,
    newValue: `tenant=${params.tenantId} chaseId=${params.chaseId} step=${params.stepIndex} outcome=${params.outcome}`,
    byId: params.actorId,
    at: params.at,
  };
}
