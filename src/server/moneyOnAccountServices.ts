import 'server-only';

/**
 * Money on Account configuration, requests, receipts, and PMS ledger matching services (S1-08 / S1-14).
 */

import { randomUUID } from 'node:crypto';
import {
  collectMatterLinkedParties,
  deleteOrphanCorrespondenceBlobBestEffort,
  enqueueClientEmailWithCorrespondenceInTx,
  storeCorrespondencePdfBeforeTx,
} from './correspondenceServices';
import { getDocumentStorage } from './documentGenerationServices';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getCatalogueRepository,
  getChasingRepository,
  getEvidenceArtifactRepository,
  getInformationBarrierRepository,
  getIntakeCheckRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getMoneyOnAccountRepository,
  getOutboxRepository,
  getPartyRepository,
  getPmsRepository,
} from '@/platform/tenantRuntime';
import { addDays } from '@/domain/dates';
import { personDisplayName, primaryEmail } from '@/domain/names';
import { isClosedOrArchivedMatterStatus } from '@/domain/workTypeConfig';
import {
  areClientBankDetailsConfigured,
  assertBankDetailsSafeForEnvironment,
  buildMoneyOnAccountDisplaySummary,
  buildMoneyOnAccountPaymentReference,
  formatMaskedMoaConfigAuditSummary,
  isValidCalendarYmd,
  maskMoneyOnAccountRequestForDisplay,
  type MoneyOnAccountDisplaySummary,
  renderMoneyOnAccountRequestContent,
  renderMoneyOnAccountRequestPdfBytes,
  resolveEffectiveMoneyOnAccountConfig,
  resolveMatterAgreedPaymentOnAccountPence,
} from '@/domain/moneyOnAccount';
import { canPersonAccessMatter } from './rbacRuntime';
import {
  assertMoneyOnAccountSafeForEnvironment,
  createTenantIntakeCheckProviders,
  drainEmailOutboxForTenant,
  isValidEmailAddress,
  MoneyOnAccountConfigSchema,
  resolveEmailIntegrationConfig,
  selectDocumentPdfConverter,
  sumMinorUnits,
} from '@platform/core';
import type {
  CommunicationChaseRecord,
  DocumentPdfConverter,
  DocumentStorageProvider,
  EmailOutboxRecord,
  EmailSender,
  EvidenceArtifactRecord,
  FirmAuditEntryInput,
  IntakeEvidenceArtifactRef,
  KeyVaultSecretReader,
  MinorUnits,
  MoneyOnAccountConfiguration,
  MoneyOnAccountReceiptRecord,
  MoneyOnAccountRequestRecord,
  MoneyOnAccountRequestStatus,
  StoppedCommunicationChaseRecord,
  TenantConfiguration,
  TenantContext,
} from '@platform/core';
import type { Matter, Organisation, Person, Quote } from '@/domain/types';
import {
  escapeHtmlTextForEmail,
  loadTenantCatalogueStoreView,
  mapRegisterErrorToDenial,
  nextMonotonicIsoTimestamp,
  type RegisterServiceDenialOrError,
  registerServiceFailure,
  resolveRegisterActorAndConfig,
} from './serviceSupport';
import { resolveEffectiveChasingConfig } from './communicationChaseServices';

// ==================================================================
// S1-08: Money on Account Configuration, Requests, Receipts & PMS Matching
// ==================================================================

export async function resolveEffectiveMoneyOnAccountConfigRecord(
  ctx: TenantContext,
  tenantConfig: TenantConfiguration = getActiveTenantConfiguration(),
): Promise<MoneyOnAccountConfiguration> {
  const override = await getCatalogueRepository().getModuleConfig<
    Partial<MoneyOnAccountConfiguration>
  >(ctx, 'money_on_account');
  return resolveEffectiveMoneyOnAccountConfig(tenantConfig, override ?? null);
}

function stripOutboxBodiesForActionResponse(
  record: EmailOutboxRecord | null,
): EmailOutboxRecord | null {
  if (!record) return null;
  // R878: Outbox text/HTML bodies may contain raw bank details intended for the client email;
  // strip them before returning over interactive server actions.
  return {
    ...record,
    htmlBody: null,
    textBody: null,
  };
}

const MOA_CONFIG_FIELD_LABELS: Readonly<Record<string, string>> = {
  enabled: 'Money on Account enabled',
  paymentReferencePrefix: 'Payment reference prefix',
  requestEmailSubjectTemplate: 'Request email subject template',
  clientAccount: 'Client bank account details',
  'clientAccount.accountName': 'Account name',
  'clientAccount.bankName': 'Bank name',
  'clientAccount.sortCode': 'Sort code',
  'clientAccount.accountNumber': 'Account number',
  'clientAccount.iban': 'IBAN',
  'clientAccount.bic': 'BIC / SWIFT',
  'clientAccount.allowDemoPlaceholderDetails': 'Demo placeholder details setting',
  requestWordings: 'Request wordings',
  'requestWordings.introductoryParagraph': 'Introductory paragraph',
  'requestWordings.bankTransferInstruction': 'Bank transfer instructions',
  'requestWordings.clientMoneyComplianceNote': 'Client money compliance note',
};

function formatMoaConfigValidationIssue(
  path: readonly PropertyKey[],
  message: string,
): string {
  const dotPath = path.map((seg) => String(seg)).join('.');
  const label = MOA_CONFIG_FIELD_LABELS[dotPath];
  const cleanedMessage = message.replace(
    /^moneyOnAccount\.paymentReferencePrefix\s+must\s+be\s+/i,
    'must be ',
  );
  if (label) {
    return `${label}: ${cleanedMessage}`;
  }
  return cleanedMessage;
}

export async function saveMoneyOnAccountConfigRecord(
  newConfigInput: Partial<MoneyOnAccountConfiguration>,
  reason: string,
  byId?: string,
  options?: {
    readonly mfaVerified?: boolean;
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  { ok: true; summary: MoneyOnAccountDisplaySummary } | RegisterServiceDenialOrError
> {
  try {
    const { ctx, tenantCfg, actor, permSet } =
      await resolveRegisterActorAndConfig(byId, options?.mfaVerified, options);
    if (!permSet.permissions.has('admin:access')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to update Money on Account settings.',
      );
    }
    if (!permSet.mfaVerified) {
      return registerServiceFailure(
        'MFA_REQUIRED',
        'Multi-factor authentication is required to update Money on Account bank details.',
      );
    }
    const cleanReason = reason?.trim() || '';
    if (!cleanReason) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'An audited change reason is required to save Money on Account settings.',
      );
    }

    if (
      !newConfigInput ||
      typeof newConfigInput !== 'object' ||
      Array.isArray(newConfigInput)
    ) {
      return registerServiceFailure(
        'MOA_CONFIG_VALIDATION_ERROR',
        'Money on Account settings must be an object.',
      );
    }
    const rawInput = newConfigInput as Record<string, unknown>;
    if (
      rawInput.clientAccount !== undefined &&
      (!rawInput.clientAccount ||
        typeof rawInput.clientAccount !== 'object' ||
        Array.isArray(rawInput.clientAccount))
    ) {
      return registerServiceFailure(
        'MOA_CONFIG_VALIDATION_ERROR',
        'Client bank account details: Client account settings must be an object.',
      );
    }
    if (
      rawInput.requestWordings !== undefined &&
      (!rawInput.requestWordings ||
        typeof rawInput.requestWordings !== 'object' ||
        Array.isArray(rawInput.requestWordings))
    ) {
      return registerServiceFailure(
        'MOA_CONFIG_VALIDATION_ERROR',
        'Request wordings: Request wording settings must be an object.',
      );
    }

    const catRepo = getCatalogueRepository();
    const auditRepo = getAuditRepository();
    const prevOverridePre = await catRepo.getModuleConfig<
      Partial<MoneyOnAccountConfiguration>
    >(ctx, 'money_on_account');
    const prevEffectivePre = resolveEffectiveMoneyOnAccountConfig(
      tenantCfg,
      prevOverridePre ?? null,
    );

    const rawCa = rawInput.clientAccount as Record<string, unknown> | undefined;
    const rawWordings = rawInput.requestWordings as Record<string, unknown> | undefined;
    const normalizedRawPrefix =
      rawInput.paymentReferencePrefix !== undefined
        ? typeof rawInput.paymentReferencePrefix === 'string'
          ? rawInput.paymentReferencePrefix.trim().toUpperCase()
          : rawInput.paymentReferencePrefix
        : prevEffectivePre.paymentReferencePrefix;

    const mergedCandidate: Record<string, unknown> = {
      ...prevEffectivePre,
      ...rawInput,
      paymentReferencePrefix: normalizedRawPrefix,
      clientAccount: {
        ...prevEffectivePre.clientAccount,
        ...(rawCa ?? {}),
      },
      requestWordings: {
        ...prevEffectivePre.requestWordings,
        ...(rawWordings ?? {}),
      },
    };
    const schemaCheck = MoneyOnAccountConfigSchema.safeParse(mergedCandidate);
    if (!schemaCheck.success) {
      const msg = schemaCheck.error.issues
        .map((issue) => formatMoaConfigValidationIssue(issue.path, issue.message))
        .join(' ');
      return registerServiceFailure('MOA_CONFIG_VALIDATION_ERROR', msg);
    }
    const nextConfig: MoneyOnAccountConfiguration = schemaCheck.data;

    const ca = nextConfig.clientAccount;
    if (nextConfig.enabled && !areClientBankDetailsConfigured(nextConfig)) {
      return registerServiceFailure(
        'MOA_CONFIG_VALIDATION_ERROR',
        'Account name, bank name, sort code, and account number are required when Money on Account is enabled.',
      );
    }
    if (ca.sortCode?.trim()) {
      const sortDigits = ca.sortCode.replace(/[^0-9]/g, '');
      if (sortDigits.length < 6 || sortDigits.length > 10 || ca.sortCode.length > 20) {
        return registerServiceFailure(
          'MOA_CONFIG_VALIDATION_ERROR',
          'Enter a valid UK sort code (for example 12-34-56).',
        );
      }
    }
    if (ca.accountNumber?.trim()) {
      const acctDigits = ca.accountNumber.replace(/[^A-Za-z0-9]/g, '');
      if (acctDigits.length < 6 || acctDigits.length > 12) {
        return registerServiceFailure(
          'MOA_CONFIG_VALIDATION_ERROR',
          'Enter a valid client bank account number.',
        );
      }
    }

    const effectiveEnv =
      tenantCfg.environment === 'live' || ctx.environment === 'live'
        ? 'live'
        : tenantCfg.environment;
    try {
      assertMoneyOnAccountSafeForEnvironment(nextConfig, effectiveEnv);
    } catch (envErr) {
      const msg = envErr instanceof Error ? envErr.message : '';
      return registerServiceFailure(
        'MOA_LIVE_PLACEHOLDER_BANK_DETAILS_FORBIDDEN',
        msg ||
          'Demo placeholder client account bank details cannot be used in a live environment.',
      );
    }

    const nowIso = new Date().toISOString();
    const saved = await catRepo.withTenantTransaction(ctx, async (tx) => {
      const prevInTxOverride = await catRepo.getModuleConfigInTx<
        Partial<MoneyOnAccountConfiguration>
      >(tx, ctx, 'money_on_account');
      const prevInTx = resolveEffectiveMoneyOnAccountConfig(
        tenantCfg,
        prevInTxOverride ?? null,
      );
      const stored = await catRepo.putModuleConfigInTx<MoneyOnAccountConfiguration>(
        tx,
        ctx,
        'money_on_account',
        nextConfig,
        actor.id,
      );
      await auditRepo.appendAuditEntriesInTx(tx, ctx, [
        {
          recordType: 'money_on_account_config',
          recordId: 'FIRM-MOA-CONFIG',
          action: 'update',
          field: 'Money on account configuration',
          oldValue: formatMaskedMoaConfigAuditSummary(prevInTx),
          newValue: formatMaskedMoaConfigAuditSummary(stored),
          byId: actor.id,
          at: nowIso,
          reason: cleanReason,
        },
      ]);
      return stored;
    });

    return { ok: true, summary: buildMoneyOnAccountDisplaySummary(saved) };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function createAndSendMoneyOnAccountRequestRecord(
  input: {
    matterId: string;
    quoteId?: string | null;
    requestedAmountPence?: number;
    recipientEmail?: string;
    recipientName?: string;
    notes?: string | null;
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
  },
): Promise<
  | {
      ok: true;
      request: MoneyOnAccountRequestRecord;
      matter: Matter;
      outboxRecord: EmailOutboxRecord | null;
      chase: CommunicationChaseRecord | null;
      emailProviderDisabled: boolean;
      deduplicated: boolean;
    }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (!permSet.permissions.has('money_on_account:request')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to send Money on Account requests.',
      );
    }

    const matterIdClean = input.matterId?.trim() || '';
    if (!matterIdClean) {
      return registerServiceFailure('VALIDATION_ERROR', 'Matter ID is required.');
    }

    const matterRepo = getMatterRepository();
    const matterPre = await matterRepo.getMatterById<Matter>(ctx, matterIdClean, {
      includeRestricted: true,
    });
    const barrierContext = matterPre
      ? await getInformationBarrierRepository().listBarrierContextForTargets(
          ctx,
          actor.id,
          { matterIds: [matterPre.id] },
        )
      : null;
    if (
      !matterPre ||
      !barrierContext ||
      !canPersonAccessMatter(
        matterPre,
        actor.id,
        actor,
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
        barrierContext,
      )
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Matter was not found or access denied.',
      );
    }

    const store = await loadTenantCatalogueStoreView(ctx, {
      includePmsLinks: false,
    });
    if (isClosedOrArchivedMatterStatus(matterPre.matterStatusId, store.values)) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Money on Account requests cannot be sent on closed or archived matters.',
      );
    }

    const moaRepo = getMoneyOnAccountRepository();
    const outboxRepo = getOutboxRepository();
    const chasingRepo = getChasingRepository();
    const intakeCheckRepo = getIntakeCheckRepository();
    const auditRepo = getAuditRepository();
    const emailProviderDisabled =
      (resolveEmailIntegrationConfig(tenantCfg).provider ?? 'disabled') ===
      'disabled';
    const cleanExplicitKey = input.idempotencyKey?.trim() || '';

    // Lesson 3: Pre-TX idempotency check by key before generating PDFs or opening write locks.
    if (cleanExplicitKey) {
      const existingPre = await moaRepo.findRequestByIdempotencyKey(
        ctx,
        matterPre.id,
        cleanExplicitKey,
      );
      if (existingPre) {
        const [existingOutbox, existingChase] = await Promise.all([
          existingPre.outboxEmailId
            ? outboxRepo.getOutboxRecordById(ctx, existingPre.outboxEmailId)
            : Promise.resolve(null),
          chasingRepo.getActiveChaseForEntity(ctx, {
            entityKind: 'money_on_account',
            entityId: existingPre.id,
          }),
        ]);
        return {
          ok: true,
          request: maskMoneyOnAccountRequestForDisplay(existingPre),
          matter: matterPre,
          outboxRecord: stripOutboxBodiesForActionResponse(existingOutbox),
          chase: existingChase,
          emailProviderDisabled,
          deduplicated: true,
        };
      }
    }

    const [effectiveMoa, effectiveChasing] = await Promise.all([
      resolveEffectiveMoneyOnAccountConfigRecord(ctx, tenantCfg),
      resolveEffectiveChasingConfig(ctx, tenantCfg),
    ]);
    const effectiveEnv =
      tenantCfg.environment === 'live' || ctx.environment === 'live'
        ? 'live'
        : tenantCfg.environment;
    try {
      assertBankDetailsSafeForEnvironment(effectiveMoa, effectiveEnv);
    } catch (cfgErr) {
      const rawMsg = cfgErr instanceof Error ? cfgErr.message : '';
      if (rawMsg.startsWith('MOA_LIVE_PLACEHOLDER_BANK_DETAILS_FORBIDDEN')) {
        return registerServiceFailure(
          'MOA_LIVE_PLACEHOLDER_BANK_DETAILS_FORBIDDEN',
          rawMsg,
        );
      }
      return registerServiceFailure(
        'MOA_NOT_CONFIGURED',
        rawMsg ||
          'Client account bank details must be configured before sending Money on Account requests.',
      );
    }

    const explicitQuoteId = input.quoteId?.trim() || '';
    const candidateQuoteId = explicitQuoteId || matterPre.sourceQuoteId || '';
    const sourceQuote = candidateQuoteId
      ? await getIntakeQuoteRepository().getQuoteById<Quote>(
          ctx,
          candidateQuoteId,
          { includeRestricted: true },
        )
      : null;
    if (
      explicitQuoteId &&
      (!sourceQuote ||
        (sourceQuote.convertedMatterId !== matterPre.id &&
          matterPre.sourceQuoteId !== sourceQuote.id))
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Linked quote was not found for this matter.',
      );
    }
    const resolvedQuoteId = sourceQuote?.id ?? null;

    const agreedAmountPence = resolveMatterAgreedPaymentOnAccountPence({
      matter: matterPre,
      sourceQuote,
    });
    let resolvedAmountPence: MinorUnits;
    if (input.requestedAmountPence !== undefined) {
      if (
        typeof input.requestedAmountPence !== 'number' ||
        !Number.isSafeInteger(input.requestedAmountPence) ||
        input.requestedAmountPence <= 0
      ) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          'Requested amount must be a whole number of pence greater than £0.00.',
        );
      }
      resolvedAmountPence = input.requestedAmountPence;
    } else if (agreedAmountPence !== null && agreedAmountPence > 0) {
      resolvedAmountPence = agreedAmountPence;
    } else {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Please enter a Payment on Account amount greater than £0.00.',
      );
    }

    const partyRepo = getPartyRepository();
    const [clientPerson, clientOrg, instructingPerson] = await Promise.all([
      matterPre.clientId.startsWith('P-')
        ? partyRepo.getPersonById<Person>(ctx, matterPre.clientId)
        : Promise.resolve(null),
      matterPre.clientId.startsWith('O-')
        ? partyRepo.getOrganisationById<Organisation>(ctx, matterPre.clientId)
        : Promise.resolve(null),
      matterPre.instructingContactId &&
      matterPre.instructingContactId !== matterPre.clientId
        ? partyRepo.getPersonById<Person>(ctx, matterPre.instructingContactId)
        : Promise.resolve(null),
    ]);
    const additionalClientIds = (matterPre.additionalClientIds ?? [])
      .map((id) => id?.trim() ?? '')
      .filter(
        (id) =>
          Boolean(id) &&
          id !== matterPre.clientId &&
          id !== matterPre.instructingContactId,
      );
    const additionalClientParties = await Promise.all(
      additionalClientIds.map(async (id) => {
        if (id.startsWith('P-')) {
          return {
            kind: 'person' as const,
            party: await partyRepo.getPersonById<Person>(ctx, id),
          };
        }
        if (id.startsWith('O-')) {
          return {
            kind: 'org' as const,
            party: await partyRepo.getOrganisationById<Organisation>(ctx, id),
          };
        }
        return null;
      }),
    );
    const clientContactEmails = new Set<string>();
    for (const emailEntry of clientPerson?.emails ?? []) {
      const addr = emailEntry.address?.trim().toLowerCase();
      if (addr) clientContactEmails.add(addr);
    }
    for (const emailEntry of instructingPerson?.emails ?? []) {
      const addr = emailEntry.address?.trim().toLowerCase();
      if (addr) clientContactEmails.add(addr);
    }
    if (clientOrg?.generalEmail?.trim()) {
      clientContactEmails.add(clientOrg.generalEmail.trim().toLowerCase());
    }
    for (const extra of additionalClientParties) {
      if (!extra?.party) continue;
      if (extra.kind === 'person' && extra.party) {
        for (const emailEntry of extra.party.emails ?? []) {
          const addr = emailEntry.address?.trim().toLowerCase();
          if (addr) clientContactEmails.add(addr);
        }
      } else if (extra.kind === 'org' && extra.party?.generalEmail?.trim()) {
        clientContactEmails.add(extra.party.generalEmail.trim().toLowerCase());
      }
    }
    const recipientPerson = instructingPerson ?? clientPerson;
    const resolvedEmail = (
      input.recipientEmail?.trim() ||
      (recipientPerson ? primaryEmail(recipientPerson) : '') ||
      clientOrg?.generalEmail?.trim() ||
      ''
    ).trim();
    if (!resolvedEmail || !isValidEmailAddress(resolvedEmail)) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'A valid client recipient email address is required before sending.',
      );
    }
    const isOffClientEmail = !clientContactEmails.has(
      resolvedEmail.toLowerCase(),
    );
    const resolvedRecipientName = (
      input.recipientName?.trim() ||
      (recipientPerson ? personDisplayName(recipientPerson) : '') ||
      clientOrg?.legalName ||
      'Client'
    ).trim();
    const clientName =
      clientOrg?.legalName ||
      (clientPerson ? personDisplayName(clientPerson) : resolvedRecipientName);

    const feeEarner =
      people.find(
        (p) =>
          p.id === (matterPre.leadFeeEarnerId || matterPre.responsiblePartnerId),
      ) ?? actor;
    const firmName = store.firm.name || tenantCfg.displayName || 'Law Firm';
    const cleanNotes = input.notes?.trim() || null;

    const storage = options?.storageProvider ?? getDocumentStorage(tenantCfg);
    const paymentProvider = createTenantIntakeCheckProviders({
      tenantConfig: tenantCfg,
      repository: intakeCheckRepo,
      storageProvider: storage,
    }).payments;
    if (!paymentProvider.recordCheckInTx) {
      return registerServiceFailure(
        'MOA_NOT_CONFIGURED',
        'Payment request provider does not support transactional recording.',
      );
    }
    const converter =
      options?.pdfConverter ??
      selectDocumentPdfConverter(tenantCfg, {
        converterUrl: process.env.DOC_CONVERTER_URL,
      });

    let finalOutcome:
      | {
          ok: true;
          request: MoneyOnAccountRequestRecord;
          matter: Matter;
          outboxRecord: EmailOutboxRecord | null;
          chase: CommunicationChaseRecord | null;
          deduplicated: boolean;
        }
      | RegisterServiceDenialOrError
      | null = null;

    let seqOffset = 0;
    let forceMatterIdToken = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existingCount = await moaRepo.withTenantReadTransaction(ctx, (tx) =>
        moaRepo.countRequestsForMatterInTx(tx, ctx, matterPre.id),
      );
      const expectedSeq = existingCount + 1 + seqOffset;
      const paymentReference = buildMoneyOnAccountPaymentReference({
        prefix: effectiveMoa.paymentReferencePrefix,
        matterNumber: matterPre.matterNumber,
        matterId: matterPre.id,
        sequenceNumber: expectedSeq,
        useMatterIdToken: forceMatterIdToken,
      });

      const matterRefDisplay = matterPre.matterNumber || matterPre.id;
      const pdfRes = await renderMoneyOnAccountRequestPdfBytes({
        docxInput: {
          firmName,
          contactEmail:
            tenantCfg.firm?.contactEmail ?? tenantCfg.branding.contactEmail,
          matterReference: matterRefDisplay,
          matterTitle: matterPre.title,
          clientName,
          recipientName: resolvedRecipientName,
          feeEarnerName: personDisplayName(feeEarner),
          paymentReference,
          requestedAmountPence: resolvedAmountPence,
          config: effectiveMoa,
          notes: cleanNotes,
        },
        converter,
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
      });
      if (!pdfRes.ok) {
        return registerServiceFailure(pdfRes.code, pdfRes.error);
      }

      // R1173: store MOA PDF in correspondence storage BEFORE opening the DB transaction.
      const storedMoaPdf = await storeCorrespondencePdfBeforeTx(ctx, storage, {
        objectId: `moa-${matterPre.id}-${attempt}-${randomUUID().slice(0, 8)}`,
        fileName: pdfRes.fileName,
        pdfBytes: pdfRes.pdfBytes,
      });
      if (!storedMoaPdf.ok) {
        return registerServiceFailure(storedMoaPdf.code, storedMoaPdf.error);
      }

      const content = renderMoneyOnAccountRequestContent({
        config: effectiveMoa,
        paymentReference,
        matterTitle: matterPre.title,
        matterReference: matterRefDisplay,
        requestedAmountPence: resolvedAmountPence,
        recipientName: resolvedRecipientName,
        firmName,
      });
      const ca = effectiveMoa.clientAccount;
      const bankSummaryText = [
        `Account name: ${ca.accountName}`,
        `Bank: ${ca.bankName}`,
        `Sort code: ${ca.sortCode}`,
        `Account number: ${ca.accountNumber}`,
        ...(ca.iban?.trim() ? [`IBAN: ${ca.iban.trim()}`] : []),
        ...(ca.bic?.trim() ? [`BIC: ${ca.bic.trim()}`] : []),
        `Payment reference: ${paymentReference}`,
        `Amount requested: ${content.requestedAmountFormatted}`,
      ];
      const textBody = [
        `Dear ${resolvedRecipientName},`,
        '',
        content.introParagraph,
        '',
        ...bankSummaryText,
        '',
        content.bankTransferInstruction,
        '',
        content.clientMoneyComplianceNote,
        '',
        `Yours faithfully,\n${personDisplayName(feeEarner)} — ${firmName}`,
      ].join('\n');
      const bankListHtml = bankSummaryText
        .map((line) => `<li>${escapeHtmlTextForEmail(line)}</li>`)
        .join('');
      const htmlBody = [
        `<p>Dear ${escapeHtmlTextForEmail(resolvedRecipientName)},</p>`,
        `<p>${escapeHtmlTextForEmail(content.introParagraph)}</p>`,
        `<ul>${bankListHtml}</ul>`,
        `<p>${escapeHtmlTextForEmail(content.bankTransferInstruction)}</p>`,
        `<p>${escapeHtmlTextForEmail(content.clientMoneyComplianceNote)}</p>`,
        `<p>Yours faithfully,<br/>${escapeHtmlTextForEmail(personDisplayName(feeEarner))} — ${escapeHtmlTextForEmail(firmName)}</p>`,
      ].join('');

      try {
        finalOutcome = await moaRepo.withTenantTransaction(ctx, async (tx) => {
          await tx.query(
            'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
            [ctx.tenantId, matterPre.id],
          );
          const lockedMatter = await matterRepo.getMatterById<Matter>(
            ctx,
            matterPre.id,
            { includeRestricted: true },
          );
          if (!lockedMatter) {
            return registerServiceFailure('NOT_FOUND', 'Matter was not found.');
          }
          if (
            isClosedOrArchivedMatterStatus(
              lockedMatter.matterStatusId,
              store.values,
            )
          ) {
            return registerServiceFailure(
              'VALIDATION_ERROR',
              'Money on Account requests cannot be sent on closed or archived matters.',
            );
          }

          if (cleanExplicitKey) {
            const existingInTx = await moaRepo.findRequestByIdempotencyKeyInTx(
              tx,
              ctx,
              lockedMatter.id,
              cleanExplicitKey,
              { forUpdate: true },
            );
            if (existingInTx) {
              const [existingOutboxInTx, existingChaseInTx] = await Promise.all(
                [
                  existingInTx.outboxEmailId
                    ? outboxRepo.getOutboxRecordByIdInTx(
                        tx,
                        ctx,
                        existingInTx.outboxEmailId,
                      )
                    : Promise.resolve(null),
                  chasingRepo.getActiveChaseForEntity(ctx, {
                    entityKind: 'money_on_account',
                    entityId: existingInTx.id,
                  }),
                ],
              );
              return {
                ok: true as const,
                request: existingInTx,
                matter: lockedMatter,
                outboxRecord: existingOutboxInTx,
                chase: existingChaseInTx,
                deduplicated: true,
              };
            }
          }

          const currentCount = await moaRepo.countRequestsForMatterInTx(
            tx,
            ctx,
            lockedMatter.id,
          );
          const expectedPaymentRef = buildMoneyOnAccountPaymentReference({
            prefix: effectiveMoa.paymentReferencePrefix,
            matterNumber: lockedMatter.matterNumber,
            matterId: lockedMatter.id,
            sequenceNumber: currentCount + 1 + seqOffset,
            useMatterIdToken: forceMatterIdToken,
          });
          if (expectedPaymentRef !== paymentReference && attempt < 3) {
            const retryErr = new Error('MOA_REF_SEQ_RETRY') as Error & {
              code: string;
            };
            retryErr.code = 'MOA_REF_SEQ_RETRY';
            throw retryErr;
          }
          if (
            attempt < 3 &&
            (await moaRepo.paymentReferenceExistsInTx(tx, ctx, paymentReference))
          ) {
            const conflictErr = new Error(
              'MOA_PAYMENT_REFERENCE_CONFLICT',
            ) as Error & { code: string };
            conflictErr.code = 'MOA_PAYMENT_REFERENCE_CONFLICT';
            throw conflictErr;
          }

          const nowIso = nextMonotonicIsoTimestamp(lockedMatter.updatedAt);
          const requestId = await moaRepo.allocateRequestIdInTx(tx);
          const moaLinkedParties = collectMatterLinkedParties(lockedMatter);

          const queued = (
            await enqueueClientEmailWithCorrespondenceInTx(tx, ctx, {
              outbox: {
                idempotencyKey: `moa:request:${requestId}`,
                templateKey: 'money_on_account.request',
                recipients: { to: [resolvedEmail] },
                subject: content.subject,
                htmlBody,
                textBody,
                attachments: [
                  {
                    kind: 'inline',
                    fileName: pdfRes.fileName,
                    contentType: 'application/pdf',
                    contentBytes: pdfRes.pdfBytes,
                  },
                ],
                matterId: lockedMatter.id,
                quoteId: resolvedQuoteId,
                createdByPersonId: actor.id,
                correlationId: ctx.correlationId,
              },
              correspondence: {
                category: 'money_on_account',
                matterId: lockedMatter.id,
                quoteId: resolvedQuoteId,
                subject: content.subject,
                bodyText: textBody,
                senderDisplay: personDisplayName(actor),
                recipients: [resolvedEmail],
                linkedPersonIds: moaLinkedParties.personIds,
                linkedOrganisationIds: moaLinkedParties.organisationIds,
                occurredAt: nowIso,
                loggedById: actor.id,
                attachments: [storedMoaPdf.stored.attachmentInput],
              },
            })
          ).outbox;

          const paymentCheck = await paymentProvider.recordCheckInTx!(tx, ctx, {
            subjectType: 'matter',
            subjectId: lockedMatter.id,
            amountMinorUnits: BigInt(resolvedAmountPence),
            currency: 'GBP',
            clientAccountReference: paymentReference,
            referenceCode: requestId,
            outcome: 'requested_manual',
            notes: cleanNotes,
            evidenceRefs: [],
          });

          const insertedRequest = await moaRepo.insertRequestInTx(tx, ctx, {
            id: requestId,
            matterId: lockedMatter.id,
            quoteId: resolvedQuoteId,
            paymentReference,
            requestedAmountPence: resolvedAmountPence,
            recipientEmail: resolvedEmail,
            recipientName: resolvedRecipientName,
            status: 'requested',
            requestedAt: nowIso,
            requestedByPersonId: actor.id,
            outboxEmailId: queued.record.id,
            bankDetailsSnapshot: effectiveMoa.clientAccount,
            intakeCheckRecordId: paymentCheck.id,
            notes: cleanNotes,
            idempotencyKey: cleanExplicitKey || null,
            createdByPersonId: actor.id,
            createdAt: nowIso,
          });

          let chaseRecord: CommunicationChaseRecord | null = null;
          if (effectiveChasing.moneyOnAccount.enabled) {
            const nextActionIso = addDays(
              new Date(nowIso),
              effectiveChasing.moneyOnAccount.firstChaseDays,
            ).toISOString();
            const chaseRes = await chasingRepo.startOrReplaceChaseInTx(tx, ctx, {
              entityKind: 'money_on_account',
              entityId: insertedRequest.id,
              matterId: lockedMatter.id,
              quoteId: resolvedQuoteId,
              recipientEmail: resolvedEmail,
              recipientName: resolvedRecipientName,
              sentAt: nowIso,
              nextActionAt: nextActionIso,
              createdByPersonId: actor.id,
            });
            chaseRecord = chaseRes.chase;
          }

          await auditRepo.appendAuditEntriesInTx(tx, ctx, [
            {
              recordType: 'money_on_account_request',
              recordId: insertedRequest.id,
              action: 'create',
              field: 'Money on account requested',
              oldValue: 'none',
              newValue: `matter=${lockedMatter.id} ref=${insertedRequest.paymentReference} amountPence=${insertedRequest.requestedAmountPence} outbox=${queued.record.id}${isOffClientEmail ? '; offClientEmail=true' : ''}`,
              byId: actor.id,
              at: nowIso,
            },
          ]);

          return {
            ok: true as const,
            request: insertedRequest,
            matter: lockedMatter,
            outboxRecord: queued.record,
            chase: chaseRecord,
            deduplicated: false,
          };
        });
        if (!finalOutcome.ok || finalOutcome.deduplicated) {
          await deleteOrphanCorrespondenceBlobBestEffort(
            storage,
            ctx,
            storedMoaPdf.stored.ref,
            { subjectKind: 'money_on_account', subjectId: matterPre.id },
          );
        }
        break;
      } catch (retryOrDbErr) {
        await deleteOrphanCorrespondenceBlobBestEffort(
          storage,
          ctx,
          storedMoaPdf.stored.ref,
          { subjectKind: 'money_on_account', subjectId: matterPre.id },
        );
        const errCode = (retryOrDbErr as { code?: string })?.code;
        if (errCode === 'MOA_REF_SEQ_RETRY' && attempt < 3) {
          continue;
        }
        if (errCode === 'MOA_PAYMENT_REFERENCE_CONFLICT' && attempt < 3) {
          if (!forceMatterIdToken) {
            forceMatterIdToken = true;
          } else {
            seqOffset += 1;
          }
          continue;
        }
        throw retryOrDbErr;
      }
    }

    if (!finalOutcome) {
      return registerServiceFailure(
        'INTERNAL_ERROR',
        'Unable to allocate a unique Money on Account request reference.',
      );
    }
    if (!finalOutcome.ok) {
      return finalOutcome;
    }

    let finalOutbox = finalOutcome.outboxRecord;
    if (!finalOutcome.deduplicated && !emailProviderDisabled && finalOutbox) {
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
          finalOutbox.id,
        );
        if (refreshed) {
          finalOutbox = refreshed;
        }
      } catch {
        // Best-effort post-commit drain; outbox row stays pending.
      }
    }

    return {
      ok: true,
      request: maskMoneyOnAccountRequestForDisplay(finalOutcome.request),
      matter: finalOutcome.matter,
      outboxRecord: stripOutboxBodiesForActionResponse(finalOutbox),
      chase: finalOutcome.chase,
      emailProviderDisabled,
      deduplicated: finalOutcome.deduplicated,
    };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function cancelMoneyOnAccountRequestRecord(
  input: {
    requestId: string;
    reason: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | {
      ok: true;
      request: MoneyOnAccountRequestRecord;
      stoppedChase: CommunicationChaseRecord | null;
    }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (!permSet.permissions.has('money_on_account:request')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to cancel Money on Account requests.',
      );
    }

    const requestIdClean = input.requestId?.trim() || '';
    const cleanReason = input.reason?.trim() || '';
    if (!requestIdClean) {
      return registerServiceFailure('VALIDATION_ERROR', 'Request ID is required.');
    }

    const moaRepo = getMoneyOnAccountRepository();
    const matterRepo = getMatterRepository();
    const chasingRepo = getChasingRepository();
    const auditRepo = getAuditRepository();

    // Lesson 5: Check request + matter access BEFORE state/input branching -> uniform NOT_FOUND.
    const requestPre = await moaRepo.getRequestById(ctx, requestIdClean);
    const matterPre = requestPre
      ? await matterRepo.getMatterById<Matter>(ctx, requestPre.matterId, {
          includeRestricted: true,
        })
      : null;
    const cancelBarrierCtx = matterPre
      ? await getInformationBarrierRepository().listBarrierContextForTargets(
          ctx,
          actor.id,
          { matterIds: [matterPre.id] },
        )
      : null;
    if (
      !requestPre ||
      !matterPre ||
      !cancelBarrierCtx ||
      !canPersonAccessMatter(
        matterPre,
        actor.id,
        actor,
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
        cancelBarrierCtx,
      )
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Money on Account request was not found.',
      );
    }

    if (!cleanReason) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'A cancellation reason is required.',
      );
    }

    const storage = getDocumentStorage(tenantCfg);
    const paymentProvider = createTenantIntakeCheckProviders({
      tenantConfig: tenantCfg,
      repository: getIntakeCheckRepository(),
      storageProvider: storage,
    }).payments;

    return await moaRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [ctx.tenantId, matterPre.id],
      );
      const lockedRequest = await moaRepo.getRequestByIdInTx(
        tx,
        ctx,
        requestPre.id,
        { forUpdate: true },
      );
      if (!lockedRequest || lockedRequest.matterId !== matterPre.id) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Money on Account request was not found.',
        );
      }

      // Lesson 4: Stored state validation only — never cancel 'received' or already-'cancelled'.
      if (
        lockedRequest.status !== 'draft' &&
        lockedRequest.status !== 'requested' &&
        lockedRequest.status !== 'part_received'
      ) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          `Cannot cancel a Money on Account request in "${lockedRequest.status}" status.`,
        );
      }

      const receipts = await moaRepo.listReceiptsForRequestInTx(
        tx,
        ctx,
        lockedRequest.id,
      );
      const hasUnreversedReceipts = receipts.some((r) => !r.reversedAt?.trim());
      if (hasUnreversedReceipts) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          'Reverse active recorded receipts before cancelling this Money on Account request.',
        );
      }

      const nowIso = new Date().toISOString();
      if (paymentProvider.recordCheckInTx) {
        await paymentProvider.recordCheckInTx(tx, ctx, {
          subjectType: 'matter',
          subjectId: lockedRequest.matterId,
          amountMinorUnits: BigInt(0),
          currency: 'GBP',
          clientAccountReference: lockedRequest.paymentReference,
          referenceCode: lockedRequest.id,
          outcome: 'cancelled',
          notes: cleanReason,
          evidenceRefs: [],
        });
      }

      const updated = await moaRepo.updateRequestInTx(tx, ctx, lockedRequest.id, {
        status: 'cancelled',
        cancelledAt: nowIso,
        cancelledByPersonId: actor.id,
        cancellationReason: cleanReason,
        updatedAt: nowIso,
      });

      // Lesson 2: Immediately stop active money_on_account chase in the SAME TX + audit oldValue.
      const stoppedChase = await chasingRepo.stopActiveChaseInTx(tx, ctx, {
        entityKind: 'money_on_account',
        entityId: updated.id,
        reason: 'cancelled',
        stoppedByPersonId: actor.id,
        stoppedAt: nowIso,
      });

      const auditEntries: FirmAuditEntryInput[] = [
        {
          recordType: 'money_on_account_request',
          recordId: updated.id,
          action: 'update',
          field: 'Money on account request cancelled',
          oldValue: lockedRequest.status,
          newValue: `cancelled (ref=${updated.paymentReference})`,
          byId: actor.id,
          at: nowIso,
          reason: cleanReason,
        },
      ];
      if (stoppedChase) {
        auditEntries.push({
          recordType: 'communication_chase',
          recordId: stoppedChase.id,
          action: 'update',
          field: 'Communication chase stopped',
          oldValue: stoppedChase.previousStatus,
          newValue: `stopped (${stoppedChase.stoppedReason ?? 'cancelled'})`,
          byId: actor.id,
          at: nowIso,
        });
      }
      await auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);

      return {
        ok: true as const,
        request: maskMoneyOnAccountRequestForDisplay(updated),
        stoppedChase,
      };
    });
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

async function cleanupOrphanMoaProofBestEffort(params: {
  readonly storage: DocumentStorageProvider;
  readonly evidenceRepo: ReturnType<typeof getEvidenceArtifactRepository>;
  readonly moaRepo: ReturnType<typeof getMoneyOnAccountRepository>;
  readonly ctx: TenantContext;
  readonly artifact: EvidenceArtifactRecord | null;
}): Promise<void> {
  const { storage, evidenceRepo, moaRepo, ctx, artifact } = params;
  if (!artifact) return;

  // R880: Hold FOR UPDATE on evidence_artifacts, re-check references, and delete the DB row inside
  // one transaction BEFORE removing the stored blob post-commit.
  let deletedBlobKey: string | null = null;
  try {
    deletedBlobKey = await evidenceRepo.withTenantTransaction(ctx, async (tx) => {
      const locked = await evidenceRepo.getArtifactByIdInTx(
        tx,
        ctx,
        artifact.id,
        { forUpdate: true },
      );
      if (!locked) return null;
      const stillReferenced = await moaRepo.isEvidenceArtifactReferencedInReceiptsInTx(
        tx,
        ctx,
        locked.id,
      );
      if (stillReferenced) return null;
      const deleted = await evidenceRepo.deleteArtifactByIdInTx(
        tx,
        ctx,
        locked.id,
      );
      return deleted ? locked.blobKey : null;
    });
  } catch (err) {
    const errorCode =
      err instanceof Error
        ? (err as { code?: unknown }).code
          ? String((err as { code?: unknown }).code)
          : err.name
        : 'ORPHAN_ARTIFACT_ROW_DELETE_FAILED';
    console.warn(
      JSON.stringify({
        event: 'moa.orphan_proof_row_delete_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        artifactId: artifact.id,
        errorCode: errorCode.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64),
      }),
    );
    return;
  }

  if (!deletedBlobKey) return;

  try {
    await storage.deleteObject(ctx, { blobKey: deletedBlobKey });
  } catch (err) {
    const errorCode =
      err instanceof Error
        ? (err as { code?: unknown }).code
          ? String((err as { code?: unknown }).code)
          : err.name
        : 'ORPHAN_BLOB_DELETE_FAILED';
    console.warn(
      JSON.stringify({
        event: 'moa.orphan_proof_blob_delete_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        artifactId: artifact.id,
        errorCode: errorCode.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64),
      }),
    );
  }
}

export async function recordMoneyOnAccountReceiptRecord(
  input: {
    requestId: string;
    amountPence: number;
    receivedDate: string;
    bankReference?: string | null;
    notes?: string | null;
    evidenceArtifactId?: string | null;
    idempotencyKey?: string | null;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | {
      ok: true;
      receipt: MoneyOnAccountReceiptRecord;
      request: MoneyOnAccountRequestRecord;
      stoppedChase: CommunicationChaseRecord | null;
      deduplicated: boolean;
    }
  | RegisterServiceDenialOrError
> {
  let ownedMoaArtifact: EvidenceArtifactRecord | null = null;
  let resolvedStorage: DocumentStorageProvider | null = null;
  let resolvedCtx: TenantContext | null = null;
  const moaRepo = getMoneyOnAccountRepository();
  const evidenceRepo = getEvidenceArtifactRepository();

  const cleanupOwnedOrphanIfUnused = async (
    referencedArtifactId?: string | null,
  ) => {
    if (
      !ownedMoaArtifact ||
      !resolvedStorage ||
      !resolvedCtx ||
      referencedArtifactId === ownedMoaArtifact.id
    ) {
      return;
    }
    await cleanupOrphanMoaProofBestEffort({
      storage: resolvedStorage,
      evidenceRepo,
      moaRepo,
      ctx: resolvedCtx,
      artifact: ownedMoaArtifact,
    });
  };

  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    resolvedCtx = ctx;
    if (!permSet.permissions.has('money_on_account:record_receipt')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to record Money on Account receipts.',
      );
    }

    const requestIdClean = input.requestId?.trim() || '';
    if (!requestIdClean) {
      return registerServiceFailure('VALIDATION_ERROR', 'Request ID is required.');
    }

    const matterRepo = getMatterRepository();
    const chasingRepo = getChasingRepository();
    const auditRepo = getAuditRepository();
    resolvedStorage = getDocumentStorage(tenantCfg);

    // Lesson 5: Resolve request + matter access FIRST -> uniform NOT_FOUND.
    const requestPre = await moaRepo.getRequestById(ctx, requestIdClean);
    const matterPre = requestPre
      ? await matterRepo.getMatterById<Matter>(ctx, requestPre.matterId, {
          includeRestricted: true,
        })
      : null;
    const receiptBarrierCtx = matterPre
      ? await getInformationBarrierRepository().listBarrierContextForTargets(
          ctx,
          actor.id,
          { matterIds: [matterPre.id] },
        )
      : null;
    if (
      !requestPre ||
      !matterPre ||
      !receiptBarrierCtx ||
      !canPersonAccessMatter(
        matterPre,
        actor.id,
        actor,
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
        receiptBarrierCtx,
      )
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Money on Account request was not found.',
      );
    }

    const cleanArtifactId = input.evidenceArtifactId?.trim() || null;
    if (cleanArtifactId) {
      const artifact = await evidenceRepo.getArtifactById(ctx, cleanArtifactId);
      // Lesson 5 & Lesson 7 / R868: Missing, cross-matter, unscanned, or wrong-purpose
      // artifacts all return identical opaque NOT_FOUND.
      if (
        !artifact ||
        artifact.subjectType !== 'matter' ||
        artifact.subjectId !== matterPre.id ||
        artifact.scanStatus !== 'clean' ||
        artifact.purpose !== 'moa_receipt'
      ) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Evidence file not found or access denied.',
        );
      }
      if (artifact.uploadedByPersonId === actor.id) {
        ownedMoaArtifact = artifact;
      }
    }

    const cleanIdempotencyKey = input.idempotencyKey?.trim() || '';
    if (cleanIdempotencyKey) {
      const existingPre = await moaRepo.findReceiptByIdempotencyKey(
        ctx,
        requestPre.id,
        cleanIdempotencyKey,
      );
      if (existingPre) {
        await cleanupOwnedOrphanIfUnused(existingPre.evidenceArtifactId);
        const latestRequest =
          (await moaRepo.getRequestById(ctx, requestPre.id)) ?? requestPre;
        return {
          ok: true,
          receipt: existingPre,
          request: maskMoneyOnAccountRequestForDisplay(latestRequest),
          stoppedChase: null,
          deduplicated: true,
        };
      }
    }

    if (
      typeof input.amountPence !== 'number' ||
      !Number.isSafeInteger(input.amountPence) ||
      input.amountPence <= 0
    ) {
      await cleanupOwnedOrphanIfUnused();
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Receipt amount must be a whole number of pence greater than £0.00.',
      );
    }
    const cleanDate = input.receivedDate?.trim() || '';
    if (!isValidCalendarYmd(cleanDate)) {
      await cleanupOwnedOrphanIfUnused();
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'A valid calendar receipt date (YYYY-MM-DD) is required.',
      );
    }

    const paymentProvider = createTenantIntakeCheckProviders({
      tenantConfig: tenantCfg,
      repository: getIntakeCheckRepository(),
      storageProvider: resolvedStorage,
    }).payments;
    if (!paymentProvider.recordCheckInTx) {
      await cleanupOwnedOrphanIfUnused();
      return registerServiceFailure(
        'MOA_NOT_CONFIGURED',
        'Payment request provider does not support transactional recording.',
      );
    }

    const cleanBankRef = input.bankReference?.trim() || null;
    const cleanNotes = input.notes?.trim() || null;

    try {
      const txResult = await moaRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [ctx.tenantId, matterPre.id],
        );
        const lockedRequest = await moaRepo.getRequestByIdInTx(
          tx,
          ctx,
          requestPre.id,
          { forUpdate: true },
        );
        if (!lockedRequest || lockedRequest.matterId !== matterPre.id) {
          return registerServiceFailure(
            'NOT_FOUND',
            'Money on Account request was not found.',
          );
        }

        if (cleanIdempotencyKey) {
          const existingInTx = await moaRepo.findReceiptByIdempotencyKeyInTx(
            tx,
            ctx,
            lockedRequest.id,
            cleanIdempotencyKey,
            { forUpdate: true },
          );
          if (existingInTx) {
            return {
              ok: true as const,
              receipt: existingInTx,
              request: lockedRequest,
              stoppedChase: null,
              deduplicated: true,
            };
          }
        }

        // Lesson 4: Stored state must be 'requested' or 'part_received'.
        if (
          lockedRequest.status !== 'requested' &&
          lockedRequest.status !== 'part_received'
        ) {
          return registerServiceFailure(
            'VALIDATION_ERROR',
            `Receipts can only be recorded on requested or part-received requests (current status: "${lockedRequest.status}").`,
          );
        }

        // R880: Lock and re-verify the proof artifact inside the same transaction so concurrent
        // orphan cleanup cannot delete the row or blob underneath a committing receipt.
        let lockedEvidenceRefs: IntakeEvidenceArtifactRef[] = [];
        if (cleanArtifactId) {
          const lockedArtifact = await evidenceRepo.getArtifactByIdInTx(
            tx,
            ctx,
            cleanArtifactId,
            { forUpdate: true },
          );
          if (
            !lockedArtifact ||
            lockedArtifact.subjectType !== 'matter' ||
            lockedArtifact.subjectId !== matterPre.id ||
            lockedArtifact.scanStatus !== 'clean' ||
            lockedArtifact.purpose !== 'moa_receipt'
          ) {
            return registerServiceFailure(
              'NOT_FOUND',
              'Evidence file not found or access denied.',
            );
          }
          lockedEvidenceRefs = [
            {
              blobKey: lockedArtifact.blobKey,
              sha256: lockedArtifact.sha256,
              contentType: lockedArtifact.contentType,
              sizeBytes: lockedArtifact.byteSize,
              scanStatus: lockedArtifact.scanStatus,
              fileName: lockedArtifact.fileName,
              uploadedByActorId: lockedArtifact.uploadedByPersonId,
              uploadedAt: lockedArtifact.uploadedAt,
            },
          ];
        }

        const nowIso = new Date().toISOString();
        const receiptId = await moaRepo.allocateReceiptIdInTx(tx);

        const paymentCheck = await paymentProvider.recordCheckInTx!(tx, ctx, {
          subjectType: 'matter',
          subjectId: lockedRequest.matterId,
          amountMinorUnits: BigInt(input.amountPence),
          currency: 'GBP',
          clientAccountReference: lockedRequest.paymentReference,
          referenceCode: receiptId,
          bankStatementReference: cleanBankRef,
          notes: cleanNotes,
          outcome: 'receipt_recorded_manual',
          evidenceRefs: lockedEvidenceRefs,
        });

        const insertedReceipt = await moaRepo.insertReceiptInTx(tx, ctx, {
          id: receiptId,
          requestId: lockedRequest.id,
          matterId: lockedRequest.matterId,
          source: 'manual',
          amountPence: input.amountPence,
          receivedDate: cleanDate,
          bankReference: cleanBankRef,
          notes: cleanNotes,
          intakeCheckRecordId: paymentCheck.id,
          evidenceArtifactId: cleanArtifactId,
          idempotencyKey: cleanIdempotencyKey || null,
          recordedByPersonId: actor.id,
          recordedAt: nowIso,
        });

        const allReceipts = await moaRepo.listReceiptsForRequestInTx(
          tx,
          ctx,
          lockedRequest.id,
        );
        const totalReceivedPence = sumMinorUnits(
          allReceipts.filter((r) => !r.reversedAt?.trim()).map((r) => r.amountPence),
        );
        const nextStatus: MoneyOnAccountRequestStatus =
          totalReceivedPence >= lockedRequest.requestedAmountPence
            ? 'received'
            : 'part_received';

        const updatedRequest = await moaRepo.updateRequestInTx(
          tx,
          ctx,
          lockedRequest.id,
          {
            status: nextStatus,
            updatedAt: nowIso,
          },
        );

        let stoppedChase: StoppedCommunicationChaseRecord | null = null;
        const auditEntries: FirmAuditEntryInput[] = [
          {
            recordType: 'money_on_account_receipt',
            recordId: insertedReceipt.id,
            action: 'create',
            field: 'Money on account receipt recorded',
            oldValue: lockedRequest.status,
            newValue: `request=${updatedRequest.id} source=manual amountPence=${insertedReceipt.amountPence} status=${nextStatus}`,
            byId: actor.id,
            at: nowIso,
          },
        ];

        if (nextStatus === 'received') {
          stoppedChase = await chasingRepo.stopActiveChaseInTx(tx, ctx, {
            entityKind: 'money_on_account',
            entityId: updatedRequest.id,
            reason: 'received',
            stoppedByPersonId: actor.id,
            stoppedAt: nowIso,
          });
          if (stoppedChase) {
            auditEntries.push({
              recordType: 'communication_chase',
              recordId: stoppedChase.id,
              action: 'update',
              field: 'Communication chase stopped',
              oldValue: stoppedChase.previousStatus,
              newValue: `stopped (${stoppedChase.stoppedReason ?? 'received'})`,
              byId: actor.id,
              at: nowIso,
            });
          }
        }

        await auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);

        return {
          ok: true as const,
          receipt: insertedReceipt,
          request: updatedRequest,
          stoppedChase,
          deduplicated: false,
        };
      });

      if (!txResult.ok) {
        await cleanupOwnedOrphanIfUnused();
        return txResult;
      }
      if (txResult.deduplicated) {
        await cleanupOwnedOrphanIfUnused(txResult.receipt.evidenceArtifactId);
      }
      return {
        ...txResult,
        request: maskMoneyOnAccountRequestForDisplay(txResult.request),
      };
    } catch (txErr) {
      const errCode = (txErr as { code?: string })?.code;
      if (errCode === 'MOA_RECEIPT_IDEMPOTENCY_CONFLICT' && cleanIdempotencyKey) {
        const existingAfterConflict = await moaRepo.findReceiptByIdempotencyKey(
          ctx,
          requestPre.id,
          cleanIdempotencyKey,
        );
        if (existingAfterConflict) {
          await cleanupOwnedOrphanIfUnused(existingAfterConflict.evidenceArtifactId);
          const latestRequest =
            (await moaRepo.getRequestById(ctx, requestPre.id)) ?? requestPre;
          return {
            ok: true,
            receipt: existingAfterConflict,
            request: maskMoneyOnAccountRequestForDisplay(latestRequest),
            stoppedChase: null,
            deduplicated: true,
          };
        }
      }
      throw txErr;
    }
  } catch (err) {
    await cleanupOwnedOrphanIfUnused();
    return mapRegisterErrorToDenial(err);
  }
}

export async function matchPmsClientLedgerReceiptRecord(
  input: {
    requestId: string;
    pmsTransactionId: string;
    notes?: string | null;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | {
      ok: true;
      receipt: MoneyOnAccountReceiptRecord;
      request: MoneyOnAccountRequestRecord;
      stoppedChase: CommunicationChaseRecord | null;
    }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (
      !permSet.permissions.has('money_on_account:record_receipt') ||
      !permSet.permissions.has('finance:view_matter')
    ) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to match PMS client ledger receipts.',
      );
    }

    const requestIdClean = input.requestId?.trim() || '';
    const txIdClean = input.pmsTransactionId?.trim() || '';
    if (!requestIdClean || !txIdClean) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Request ID and PMS transaction ID are required.',
      );
    }

    const moaRepo = getMoneyOnAccountRepository();
    const matterRepo = getMatterRepository();
    const pmsRepo = getPmsRepository();
    const chasingRepo = getChasingRepository();
    const auditRepo = getAuditRepository();

    // Lesson 5: Check request + matter access BEFORE ANY PMS ledger lookup!
    const requestPre = await moaRepo.getRequestById(ctx, requestIdClean);
    const matterPre = requestPre
      ? await matterRepo.getMatterById<Matter>(ctx, requestPre.matterId, {
          includeRestricted: true,
        })
      : null;
    const matchBarrierCtx = matterPre
      ? await getInformationBarrierRepository().listBarrierContextForTargets(
          ctx,
          actor.id,
          { matterIds: [matterPre.id] },
        )
      : null;
    if (
      !requestPre ||
      !matterPre ||
      !matchBarrierCtx ||
      !canPersonAccessMatter(
        matterPre,
        actor.id,
        actor,
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
        matchBarrierCtx,
      )
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Money on Account request was not found.',
      );
    }

    const storage = getDocumentStorage(tenantCfg);
    const paymentProvider = createTenantIntakeCheckProviders({
      tenantConfig: tenantCfg,
      repository: getIntakeCheckRepository(),
      storageProvider: storage,
    }).payments;
    if (!paymentProvider.recordCheckInTx) {
      return registerServiceFailure(
        'MOA_NOT_CONFIGURED',
        'Payment request provider does not support transactional recording.',
      );
    }
    const cleanNotes = input.notes?.trim() || null;

    return await moaRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [ctx.tenantId, matterPre.id],
      );
      const lockedRequest = await moaRepo.getRequestByIdInTx(
        tx,
        ctx,
        requestPre.id,
        { forUpdate: true },
      );
      if (!lockedRequest || lockedRequest.matterId !== matterPre.id) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Money on Account request was not found.',
        );
      }

      if (
        lockedRequest.status !== 'requested' &&
        lockedRequest.status !== 'part_received'
      ) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          `PMS receipts can only be matched to requested or part-received requests (current status: "${lockedRequest.status}").`,
        );
      }

      const pmsMatterCode = await pmsRepo.getMatterPmsCodeInTx(
        tx,
        ctx,
        matterPre.id,
      );
      if (!pmsMatterCode) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          'This matter is not linked to a PMS matter code.',
        );
      }

      const pmsEntry = await pmsRepo.getClientLedgerEntryByTransactionIdInTx(
        tx,
        ctx,
        txIdClean,
        { forShare: true },
      );
      if (!pmsEntry || pmsEntry.matter_code !== pmsMatterCode) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Matching PMS client ledger entry was not found for this matter.',
        );
      }

      if (
        pmsEntry.type !== 'Receipt' ||
        typeof pmsEntry.amount_pence !== 'number' ||
        !Number.isSafeInteger(pmsEntry.amount_pence) ||
        pmsEntry.amount_pence <= 0
      ) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          'Only positive client account Receipt entries with a whole-penny amount can be matched as Money on Account receipts.',
        );
      }
      const pmsAmountPence = pmsEntry.amount_pence;

      const nowIso = new Date().toISOString();
      const receiptId = await moaRepo.allocateReceiptIdInTx(tx);
      const receivedDate = isValidCalendarYmd(pmsEntry.date)
        ? pmsEntry.date
        : nowIso.slice(0, 10);

      const paymentCheck = await paymentProvider.recordCheckInTx!(tx, ctx, {
        subjectType: 'matter',
        subjectId: lockedRequest.matterId,
        amountMinorUnits: BigInt(pmsAmountPence),
        currency: 'GBP',
        clientAccountReference: lockedRequest.paymentReference,
        referenceCode: receiptId,
        bankStatementReference: pmsEntry.transaction_id,
        notes: cleanNotes,
        outcome: 'receipt_recorded_manual',
        evidenceRefs: [],
      });

      const insertedReceipt = await moaRepo.insertReceiptInTx(tx, ctx, {
        id: receiptId,
        requestId: lockedRequest.id,
        matterId: lockedRequest.matterId,
        source: 'pms_ledger',
        amountPence: pmsAmountPence,
        receivedDate,
        bankReference: pmsEntry.transaction_id,
        notes: cleanNotes,
        pmsTransactionId: pmsEntry.transaction_id,
        pmsMatterCode,
        intakeCheckRecordId: paymentCheck.id,
        recordedByPersonId: actor.id,
        recordedAt: nowIso,
      });

      const allReceipts = await moaRepo.listReceiptsForRequestInTx(
        tx,
        ctx,
        lockedRequest.id,
      );
      const totalReceivedPence = sumMinorUnits(
        allReceipts.filter((r) => !r.reversedAt?.trim()).map((r) => r.amountPence),
      );
      const nextStatus: MoneyOnAccountRequestStatus =
        totalReceivedPence >= lockedRequest.requestedAmountPence
          ? 'received'
          : 'part_received';

      const updatedRequest = await moaRepo.updateRequestInTx(
        tx,
        ctx,
        lockedRequest.id,
        {
          status: nextStatus,
          updatedAt: nowIso,
        },
      );

      let stoppedChase: StoppedCommunicationChaseRecord | null = null;
      const auditEntries: FirmAuditEntryInput[] = [
        {
          recordType: 'money_on_account_receipt',
          recordId: insertedReceipt.id,
          action: 'create',
          field: 'Money on account receipt matched to PMS ledger',
          oldValue: lockedRequest.status,
          newValue: `request=${updatedRequest.id} source=pms_ledger pmsTx=${pmsEntry.transaction_id} amountPence=${insertedReceipt.amountPence} status=${nextStatus}`,
          byId: actor.id,
          at: nowIso,
        },
      ];

      if (nextStatus === 'received') {
        stoppedChase = await chasingRepo.stopActiveChaseInTx(tx, ctx, {
          entityKind: 'money_on_account',
          entityId: updatedRequest.id,
          reason: 'received',
          stoppedByPersonId: actor.id,
          stoppedAt: nowIso,
        });
        if (stoppedChase) {
          auditEntries.push({
            recordType: 'communication_chase',
            recordId: stoppedChase.id,
            action: 'update',
            field: 'Communication chase stopped',
            oldValue: stoppedChase.previousStatus,
            newValue: `stopped (${stoppedChase.stoppedReason ?? 'received'})`,
            byId: actor.id,
            at: nowIso,
          });
        }
      }

      await auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);

      return {
        ok: true as const,
        receipt: insertedReceipt,
        request: maskMoneyOnAccountRequestForDisplay(updatedRequest),
        stoppedChase,
      };
    });
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}

export async function reverseMoneyOnAccountReceiptRecord(
  input: {
    receiptId: string;
    reason: string;
  },
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<
  | {
      ok: true;
      receipt: MoneyOnAccountReceiptRecord;
      request: MoneyOnAccountRequestRecord;
    }
  | RegisterServiceDenialOrError
> {
  try {
    const { ctx, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    if (!permSet.permissions.has('money_on_account:record_receipt')) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to reverse Money on Account receipts.',
      );
    }

    const receiptIdClean = input.receiptId?.trim() || '';
    const cleanReason = input.reason?.trim() || '';
    if (!receiptIdClean) {
      return registerServiceFailure('VALIDATION_ERROR', 'Receipt ID is required.');
    }

    const moaRepo = getMoneyOnAccountRepository();
    const matterRepo = getMatterRepository();
    const auditRepo = getAuditRepository();

    // Lesson 5: Check receipt + request + matter access FIRST -> uniform NOT_FOUND.
    const receiptPre = await moaRepo.getReceiptById(ctx, receiptIdClean);
    const requestPre = receiptPre
      ? await moaRepo.getRequestById(ctx, receiptPre.requestId)
      : null;
    const matterPre = receiptPre
      ? await matterRepo.getMatterById<Matter>(ctx, receiptPre.matterId, {
          includeRestricted: true,
        })
      : null;
    const reverseBarrierCtx = matterPre
      ? await getInformationBarrierRepository().listBarrierContextForTargets(
          ctx,
          actor.id,
          { matterIds: [matterPre.id] },
        )
      : null;
    if (
      !receiptPre ||
      !requestPre ||
      !matterPre ||
      !reverseBarrierCtx ||
      !canPersonAccessMatter(
        matterPre,
        actor.id,
        actor,
        {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        },
        reverseBarrierCtx,
      )
    ) {
      return registerServiceFailure(
        'NOT_FOUND',
        'Money on Account receipt was not found.',
      );
    }

    if (cleanReason.length < 5) {
      return registerServiceFailure(
        'VALIDATION_ERROR',
        'Please provide a reversal reason of at least 5 characters.',
      );
    }

    return await moaRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [ctx.tenantId, matterPre.id],
      );
      const lockedRequest = await moaRepo.getRequestByIdInTx(
        tx,
        ctx,
        requestPre.id,
        { forUpdate: true },
      );
      if (!lockedRequest || lockedRequest.matterId !== matterPre.id) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Money on Account request was not found.',
        );
      }

      const currentReceipt = await moaRepo.getReceiptByIdInTx(
        tx,
        ctx,
        receiptPre.id,
      );
      if (!currentReceipt) {
        return registerServiceFailure(
          'NOT_FOUND',
          'Money on Account receipt was not found.',
        );
      }
      if (currentReceipt.reversedAt?.trim()) {
        return registerServiceFailure(
          'VALIDATION_ERROR',
          'This Money on Account receipt has already been reversed.',
        );
      }

      const nowIso = new Date().toISOString();
      const reversedReceipt = await moaRepo.reverseReceiptInTx(tx, ctx, {
        receiptId: currentReceipt.id,
        reversedAt: nowIso,
        reversedByPersonId: actor.id,
        reversalReason: cleanReason,
      });

      const allReceipts = await moaRepo.listReceiptsForRequestInTx(
        tx,
        ctx,
        lockedRequest.id,
      );
      const remainingReceivedPence = sumMinorUnits(
        allReceipts.filter((r) => !r.reversedAt?.trim()).map((r) => r.amountPence),
      );

      let nextStatus: MoneyOnAccountRequestStatus = lockedRequest.status;
      if (lockedRequest.status !== 'cancelled' && lockedRequest.status !== 'draft') {
        nextStatus =
          remainingReceivedPence >= lockedRequest.requestedAmountPence
            ? 'received'
            : remainingReceivedPence > 0
              ? 'part_received'
              : 'requested';
      }

      const updatedRequest = await moaRepo.updateRequestInTx(
        tx,
        ctx,
        lockedRequest.id,
        {
          status: nextStatus,
          updatedAt: nowIso,
        },
      );

      await auditRepo.appendAuditEntriesInTx(tx, ctx, [
        {
          recordType: 'money_on_account_receipt',
          recordId: reversedReceipt.id,
          action: 'update',
          field: 'Money on account receipt reversed',
          oldValue: lockedRequest.status,
          newValue: `request=${updatedRequest.id} reversedAmountPence=${reversedReceipt.amountPence} status=${nextStatus}`,
          byId: actor.id,
          at: nowIso,
          reason: cleanReason,
        },
      ]);

      return {
        ok: true as const,
        receipt: reversedReceipt,
        request: maskMoneyOnAccountRequestForDisplay(updatedRequest),
      };
    });
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}
