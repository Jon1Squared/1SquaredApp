import 'server-only';

/**
 * Host Server Services for Information Barriers (`src/server/informationBarrierServices.ts`, ADR 0044, S1-09a).
 *
 * Extracted S1-14 module: must never import `./services` or `@/server/services`.
 *
 * Implements:
 * - Strict `S1-D12` matter barrier creation, editing, lifting, and Decision 8 governance masking.
 * - Decision 7 strict separation: `admin` is refused (`FORBIDDEN`) on all barrier reads/writes and
 *   receives only the masked aggregate `{ activeBarrierCount }` on Administration.
 * - Decision 9 single compliance approver validation (`barrier:manage` active employee, self-approval allowed).
 * - Multi-target S1-09b support across `'matter'`, `'person'`, `'organisation'`, and `'document'`
 *   with Decision 5 client-to-matter cascades and Decision 6 employee-person refusal (`BARRIER_EMPLOYEE_TARGET_FORBIDDEN`).
 * - `#21` conflict-decision transactional barrier creation/sync (source matter only).
 * - `#23` legacy `liftMatterRestriction(..., 'ethical_wall')` delegation + `R898` migrated-wall cleanup.
 * - `#24` pending internal email/Teams outbox cancellation in-TX, Decision 10 SharePoint lifecycle sync,
 *   and `#35` immediate post-commit Outlook calendar event removal across direct & cascaded matters.
 */

import crypto from 'node:crypto';
import {
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE,
  TenantDocumentRepository,
  collectBarrierTargetKeysForRecords,
  createViewerBarrierContextInternal,
  emitTenantTelemetryEvent,
  evaluateBarriersListForViewer,
  extractEffectiveBarrierAllowedUserIds,
  toBarrierTargetKey,
  type BarrierTargetLookupInput,
  type CollectBarrierTargetKeysInput,
  type DocumentBarrierTargetRef,
  type DocumentLinkRecord,
  type EnquiryBarrierTargetRef,
  type FirmAuditEntryInput,
  type FirmAuditEntryRecord,
  type GeneratedDocumentRecord,
  type InformationBarrierPrincipalEffect,
  type InformationBarrierRecord,
  type InformationBarrierSourceKind,
  type InformationBarrierStatus,
  type InformationBarrierTargetRef,
  type InformationBarrierTargetType,
  type KeyDate,
  type KeyDateBarrierTargetRef,
  type QuoteBarrierTargetRef,
  type RbacConfiguration,
  type RegisterRecord,
  type ResolvedPermissionSet,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
  type ViewerBarrierContext,
  type ViewerTargetBarrierEvaluation,
} from '@platform/core';
import { buildActionDenied, type ActionDenied } from '@/domain/actionResult';
import { isLeaverPerson, isWorkingAtFirm } from '@/domain/employment';
import { personDisplayName } from '@/domain/names';
import type { DuplicateMatch } from '@/domain/duplicates';
import type {
  IntakeEntityMatchOrganisationEntry,
  IntakeEntityMatchPeopleEntry,
} from '@/domain/intakePreviewTypes';
import type {
  AuditEntry,
  ConflictCheckMatch,
  Enquiry,
  Matter,
  NotificationItem,
  Organisation,
  OrgStructureCatalogue,
  Person,
  Quote,
  Task,
  Team,
} from '@/domain/types';
import type { GraphCalendarAdapter } from '@/domain/keyDateCalendarSync';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getChasingRepository,
  getEvidenceArtifactRepository,
  getHrAndRbacRepository,
  getInformationBarrierRepository,
  getIntakeCheckRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
  getMoneyOnAccountRepository,
  getOutboxRepository,
  getPartyRepository,
  getRateOverrideRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import {
  resolveConflictReviewTaskRouting,
  type ConflictReviewConfigInput,
} from './conflictReview';
import { syncMatterLifecycleOnSaveSync } from './documentStoreServices';
import {
  getSigningSecret,
  getTestEntraSessionOverride,
  type VerifiedEntraSessionPayload,
} from './entraAuth';
import { syncKeyDateCalendarsForMatterIds } from './keyDateCalendarSyncService';
import {
  AuthorisationError,
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
  getActiveActorSession,
  hasEmployeePermission,
  hasPersonPermission,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
  resolveDefaultServiceTenantContext,
} from './serviceSupport';

export const SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE =
  'SELF_DENIAL_OVERRIDE_FORBIDDEN' as const;
export const BARRIER_MASKED_TARGET_LABEL =
  'Restricted target — outside your allow-list' as const;
export const MIGRATED_NO_APPROVER_LABEL =
  'Migrated, no approver recorded' as const;
export const RESTRICTED_DUPLICATE_WARNING_MESSAGE =
  'Possible duplicate: restricted record, refer to Risk & Compliance' as const;

function deriveMaskedTargetSealKey(tenantId: string): Buffer {
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(`barrier-masked-target:${tenantId}`)
    .digest();
}

function sealMaskedBarrierTargetToken(params: {
  readonly tenantId: string;
  readonly barrierId: string;
  readonly actorId: string;
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
}): string {
  const key = deriveMaskedTargetSealKey(params.tenantId);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(
    `${params.tenantId}:${params.barrierId}:${params.actorId}:${params.targetType}`,
    'utf8',
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(params.targetId, 'utf8')),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `btok_${Buffer.concat([iv, tag, ciphertext]).toString('base64url')}`;
}

function unsealMaskedBarrierTargetToken(
  token: string,
  expected: {
    readonly tenantId: string;
    readonly barrierId: string;
    readonly actorId: string;
    readonly targetType: InformationBarrierTargetType;
  },
): string | null {
  const clean = token.trim();
  if (!clean.startsWith('btok_')) return null;
  let raw: Buffer;
  try {
    raw = Buffer.from(clean.slice('btok_'.length), 'base64url');
  } catch {
    return null;
  }
  if (raw.length <= 28) return null;
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  try {
    const key = deriveMaskedTargetSealKey(expected.tenantId);
    const aad = Buffer.from(
      `${expected.tenantId}:${expected.barrierId}:${expected.actorId}:${expected.targetType}`,
      'utf8',
    );
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    return plaintext.trim() || null;
  } catch {
    return null;
  }
}

export interface ClientBarrierImpactPreview {
  readonly ok: true;
  readonly targetType: 'person' | 'organisation';
  readonly targetIds: readonly string[];
  readonly matterCount: number;
  readonly enquiryCount: number;
  readonly quoteCount: number;
  readonly suggestAllowPersonIds: readonly string[];
}

export interface BarrierTargetSearchItem {
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
  readonly label: string;
  readonly subtitle: string;
}

export {
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE,
};

export interface BarrierServiceCallOptions {
  readonly tenantCtx?: TenantContext | null;
  readonly session?: VerifiedEntraSessionPayload | null;
  readonly mfaVerified?: boolean;
  readonly correlationId?: string;
  readonly calendarAdapter?: GraphCalendarAdapter;
}

export interface InformationBarrierTargetView {
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string | null;
  readonly maskedToken?: string | null;
  readonly isAccessible: boolean;
  readonly displayLabel: string;
  readonly matterNumber: string | null;
  readonly addedByPersonId: string | null;
  readonly addedAt: string;
}

export type InformationBarrierTargetSubmission =
  | InformationBarrierTargetRef
  | {
      readonly targetType: InformationBarrierTargetType;
      readonly targetId?: string | null;
      readonly maskedToken: string;
    };

export interface InformationBarrierPrincipalView {
  readonly personId: string;
  readonly displayName: string;
  readonly effect: InformationBarrierPrincipalEffect;
  readonly addedByPersonId: string | null;
  readonly addedAt: string;
  readonly note: string | null;
}

export interface InformationBarrierView {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
  readonly status: InformationBarrierStatus;
  readonly sourceKind: InformationBarrierSourceKind;
  readonly sourceMatterId: string | null;
  readonly sourceConflictMatchId: string | null;
  readonly approvedByPersonId: string | null;
  readonly approvedByDisplayName: string;
  readonly approvedAt: string | null;
  readonly createdByPersonId: string | null;
  readonly createdAt: string;
  readonly updatedByPersonId: string | null;
  readonly updatedAt: string;
  readonly liftedByPersonId: string | null;
  readonly liftedByDisplayName: string | null;
  readonly liftedAt: string | null;
  readonly liftReason: string | null;
  readonly rowVersion: number;
  readonly targets: readonly InformationBarrierTargetView[];
  readonly principals: readonly InformationBarrierPrincipalView[];
  readonly allowCount: number;
  readonly denyCount: number;
  readonly targetCount: number;
}

export interface InformationBarrierPrincipalInput {
  readonly personId: string;
  readonly effect: InformationBarrierPrincipalEffect;
  readonly note?: string | null;
}

export interface CreateInformationBarrierInput {
  readonly name: string;
  readonly reason: string;
  readonly approvedByPersonId: string;
  readonly targets: readonly InformationBarrierTargetRef[];
  readonly principals: readonly InformationBarrierPrincipalInput[];
}

export interface UpdateInformationBarrierInput {
  readonly barrierId: string;
  readonly expectedRowVersion: number;
  readonly name: string;
  readonly reason: string;
  readonly approvedByPersonId?: string | null;
  readonly targets: readonly InformationBarrierTargetSubmission[];
  readonly principals: readonly InformationBarrierPrincipalInput[];
}

export interface LiftInformationBarrierInput {
  readonly barrierId: string;
  readonly expectedRowVersion: number;
  readonly liftReason: string;
}

export type BarrierServiceFailure =
  | ActionDenied
  | {
      readonly ok: false;
      readonly denied?: false;
      readonly code: string;
      readonly status?: number;
      readonly message: string;
      readonly error: string;
    };

export interface BarriersManagementBootstrapData {
  readonly barriers: readonly InformationBarrierView[];
  readonly activeEmployees: ReadonlyArray<{
    readonly id: string;
    readonly displayName: string;
    readonly jobTitle: string;
  }>;
  readonly eligibleApprovers: ReadonlyArray<{
    readonly id: string;
    readonly displayName: string;
    readonly jobTitle: string;
  }>;
  readonly canManage: boolean;
  readonly mfaVerified: boolean;
}

export interface SyncConflictDecisionBarrierTxInput {
  readonly sourceMatterId: string;
  readonly sourceConflictMatchId: string;
  readonly name?: string;
  readonly reason: string;
  readonly approvedByPersonId?: string | null;
  readonly actorId: string;
  readonly targets?: readonly InformationBarrierTargetRef[];
  readonly allowPersonIds: readonly string[];
  readonly denyPersonIds?: readonly string[];
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantCfg: TenantConfiguration;
}

function makeCodedBarrierError(
  code: string,
  message: string,
  status?: number,
): Error & { code: string; status?: number; statusCode?: number } {
  const err = new Error(`${code}: ${message}`) as Error & {
    code: string;
    status?: number;
    statusCode?: number;
  };
  err.code = code;
  if (status !== undefined) {
    err.status = status;
    err.statusCode = status;
  }
  return err;
}

function failBarrierService(
  code: string,
  message: string,
  status?: number,
): BarrierServiceFailure {
  if (code === 'MFA_REQUIRED' || code === 'FORBIDDEN' || code === 'UNAUTHENTICATED') {
    return buildActionDenied(code, message);
  }
  return {
    ok: false,
    code,
    ...(status !== undefined ? { status } : {}),
    message,
    error: `${code}: ${message}`,
  };
}

/**
 * Target-scoped barrier hydration helper (`R889`) — never loads tenant-wide barriers.
 */
export async function hydrateViewerBarrierContext(
  ctx: TenantContext,
  viewerId: string,
  targets: readonly string[] | BarrierTargetLookupInput,
): Promise<ViewerBarrierContext> {
  const input: BarrierTargetLookupInput = Array.isArray(targets)
    ? { matterIds: targets }
    : (targets as BarrierTargetLookupInput);
  return getInformationBarrierRepository().listBarrierContextForTargets(
    ctx,
    viewerId,
    input,
  );
}

/**
 * Shared R915 helper hydrating a `ViewerBarrierContext` across the full target-key
 * closure (matters + clients + enquiries + quotes + tasks + documents + document links).
 */
export async function hydrateViewerBarrierContextForRecords(
  ctx: TenantContext,
  viewerId: string,
  records: CollectBarrierTargetKeysInput,
): Promise<ViewerBarrierContext> {
  const collected = collectBarrierTargetKeysForRecords(records);
  return hydrateViewerBarrierContext(ctx, viewerId, collected);
}

/**
 * Loads task-linked generated documents and their `document_links` (unfiltered by viewer)
 * solely so server-side TS visibility can apply the full `buildDocumentVisibleSql` cascade (`R915`).
 */
export async function loadTaskLinkedDocumentsWithCascadeTargets(
  ctx: TenantContext,
  documentIds: readonly string[],
): Promise<{
  readonly documents: GeneratedDocumentRecord[];
  readonly documentLinks: DocumentLinkRecord[];
}> {
  const cleanDocIds = Array.from(
    new Set(documentIds.map((id) => id?.trim()).filter(Boolean) as string[]),
  );
  if (cleanDocIds.length === 0) {
    return { documents: [], documentLinks: [] };
  }
  const docRepo = new TenantDocumentRepository();
  const [documents, documentLinks] = await Promise.all([
    // Reason: TS task visibility needs raw document parent/client/link fields to enforce full barrier cascade before failing closed.
    docRepo.listDocumentsByIds(ctx, cleanDocIds, { includeRestricted: true }),
    docRepo.listLinksForDocumentIds(ctx, cleanDocIds),
  ]);
  return { documents, documentLinks };
}

/**
 * In-transaction target-scoped barrier hydration helper (`R889`).
 */
export async function hydrateViewerBarrierContextInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  viewerId: string,
  targets: readonly string[] | BarrierTargetLookupInput,
): Promise<ViewerBarrierContext> {
  const input: BarrierTargetLookupInput = Array.isArray(targets)
    ? { matterIds: targets }
    : (targets as BarrierTargetLookupInput);
  return getInformationBarrierRepository().listBarrierContextForTargetsInTx(
    tx,
    ctx,
    viewerId,
    input,
  );
}

const VALID_BARRIER_TARGET_TYPES = new Set<InformationBarrierTargetType>([
  'matter',
  'person',
  'organisation',
  'document',
]);

/**
 * Multi-target validation for `S1-09b`: permits `'matter'`, `'person'`, `'organisation'`,
 * and `'document'` (generated documents). Refuses empty target sets, unknown target types,
 * or empty IDs with `BARRIER_TARGET_INVALID`.
 */
export function validateBarrierTargets(
  targets: readonly InformationBarrierTargetRef[],
): InformationBarrierTargetRef[] {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw makeCodedBarrierError(
      'BARRIER_TARGET_INVALID',
      'At least one target is required for an information barrier.',
      400,
    );
  }
  const seen = new Set<string>();
  const cleaned: InformationBarrierTargetRef[] = [];
  for (const target of targets) {
    if (!target || !VALID_BARRIER_TARGET_TYPES.has(target.targetType)) {
      throw makeCodedBarrierError(
        'BARRIER_TARGET_INVALID',
        'Information barrier targets must be a matter, person, organisation, or generated document.',
        400,
      );
    }
    const cleanId = typeof target.targetId === 'string' ? target.targetId.trim() : '';
    if (!cleanId) {
      throw makeCodedBarrierError(
        'BARRIER_TARGET_INVALID',
        `Every ${target.targetType} target must supply a valid ID.`,
        400,
      );
    }
    const key = `${target.targetType}:${cleanId}`;
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push({ targetType: target.targetType, targetId: cleanId });
    }
  }
  return cleaned;
}

function assertNoEmployeePersonBarrierTargets(
  targets: readonly InformationBarrierTargetRef[],
  people: readonly Person[],
): void {
  const personTargetIds = targets
    .filter((t) => t.targetType === 'person')
    .map((t) => t.targetId);
  if (personTargetIds.length === 0) return;
  const peopleById = new Map(people.map((p) => [p.id, p]));
  for (const pid of personTargetIds) {
    const p = peopleById.get(pid);
    if (p && (p.isEmployee || Boolean(p.employment))) {
      throw makeCodedBarrierError(
        BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE,
        400,
      );
    }
  }
}

function validateConflictBarrierTargetScope(
  targets: readonly InformationBarrierTargetRef[] | undefined,
  sourceMatterId: string | null | undefined,
): InformationBarrierTargetRef[] | undefined {
  if (!targets || targets.length === 0) {
    return undefined;
  }
  const validated = validateBarrierTargets(targets);
  const cleanSourceId = sourceMatterId?.trim() || '';
  if (
    !cleanSourceId ||
    validated.some((t) => t.targetType !== 'matter' || t.targetId !== cleanSourceId)
  ) {
    throw makeCodedBarrierError(
      'VALIDATION_ERROR',
      'A conflict-decision information barrier can only target its source matter. Additional targets can be added later on Information Barriers.',
      400,
    );
  }
  return validated;
}

function matchHasExplicitBarrierConfig(match: ConflictCheckMatch): boolean {
  return Boolean(
    match.reviewerConditionType === 'information_barrier' ||
      (typeof match.barrierName === 'string' && match.barrierName.trim().length > 0) ||
      (typeof match.barrierApprovedByPersonId === 'string' &&
        match.barrierApprovedByPersonId.trim().length > 0) ||
      (Array.isArray(match.barrierAllowPersonIds) &&
        match.barrierAllowPersonIds.length > 0) ||
      (Array.isArray(match.barrierDenyPersonIds) &&
        match.barrierDenyPersonIds.length > 0) ||
      (Array.isArray(match.barrierTargets) && match.barrierTargets.length > 0),
  );
}

function sameNormalizedStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const normA = Array.from(
    new Set((a ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();
  const normB = Array.from(
    new Set((b ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();
  if (normA.length !== normB.length) return false;
  return normA.every((val, idx) => val === normB[idx]);
}

function sameConflictBarrierTargets(
  a: readonly InformationBarrierTargetRef[] | undefined,
  b: readonly InformationBarrierTargetRef[] | undefined,
): boolean {
  const norm = (list: readonly InformationBarrierTargetRef[] | undefined) =>
    Array.from(
      new Set(
        (list ?? [])
          .filter((t) => Boolean(t?.targetId?.trim()))
          .map((t) => `${t.targetType}:${t.targetId.trim()}`),
      ),
    ).sort();
  const normA = norm(a);
  const normB = norm(b);
  if (normA.length !== normB.length) return false;
  return normA.every((val, idx) => val === normB[idx]);
}

function isSameStoredConflictBarrierMatch(
  candidate: ConflictCheckMatch,
  stored: ConflictCheckMatch | undefined,
): boolean {
  if (!stored) return false;
  if (
    stored.reviewerDecision !== 'approve_with_conditions' ||
    stored.reviewerConditionType !== 'information_barrier'
  ) {
    return false;
  }
  return (
    candidate.reviewerDecision === stored.reviewerDecision &&
    candidate.reviewerConditionType === stored.reviewerConditionType &&
    (candidate.reviewerNote?.trim() ?? '') === (stored.reviewerNote?.trim() ?? '') &&
    (candidate.barrierName?.trim() ?? '') === (stored.barrierName?.trim() ?? '') &&
    (candidate.barrierApprovedByPersonId?.trim() ?? '') ===
      (stored.barrierApprovedByPersonId?.trim() ?? '') &&
    sameNormalizedStringList(
      candidate.barrierAllowPersonIds,
      stored.barrierAllowPersonIds,
    ) &&
    sameNormalizedStringList(
      candidate.barrierDenyPersonIds,
      stored.barrierDenyPersonIds,
    ) &&
    sameConflictBarrierTargets(candidate.barrierTargets, stored.barrierTargets)
  );
}

/**
 * Identifies conflict matches in a save/conflict-update payload that attempt to create or modify
 * an `information_barrier` condition (`R905`), inspecting BOTH raw submitted matches (before
 * `reconcileServerConflictMatches` could drop unprivileged fields) and reconciled matches.
 */
export function resolveConflictBarrierWriteMatches(params: {
  readonly submittedMatches?: readonly ConflictCheckMatch[];
  readonly reconciledMatches: readonly ConflictCheckMatch[];
  readonly storedMatches?: readonly ConflictCheckMatch[];
  readonly priorLiftedMatchIds?: ReadonlySet<string>;
  readonly isNewMatter: boolean;
}): {
  readonly writeAttemptMatches: ConflictCheckMatch[];
  readonly syncableBarrierMatches: ConflictCheckMatch[];
} {
  if (params.submittedMatches === undefined) {
    return { writeAttemptMatches: [], syncableBarrierMatches: [] };
  }
  const storedById = new Map((params.storedMatches ?? []).map((m) => [m.id, m]));
  const reconciledById = new Map(params.reconciledMatches.map((m) => [m.id, m]));
  const seenAttemptIds = new Set<string>();
  const writeAttemptMatches: ConflictCheckMatch[] = [];

  for (const sub of params.submittedMatches) {
    if (!matchHasExplicitBarrierConfig(sub)) continue;
    const stored = storedById.get(sub.id);
    if (!params.isNewMatter && isSameStoredConflictBarrierMatch(sub, stored)) {
      continue;
    }
    seenAttemptIds.add(sub.id);
    writeAttemptMatches.push(reconciledById.get(sub.id) ?? sub);
  }

  for (const rec of params.reconciledMatches) {
    if (seenAttemptIds.has(rec.id)) continue;
    if (!matchHasExplicitBarrierConfig(rec)) continue;
    if (params.priorLiftedMatchIds?.has(rec.id)) continue;
    const stored = storedById.get(rec.id);
    if (!params.isNewMatter && isSameStoredConflictBarrierMatch(rec, stored)) {
      continue;
    }
    seenAttemptIds.add(rec.id);
    writeAttemptMatches.push(rec);
  }

  const syncableBarrierMatches = params.reconciledMatches.filter(
    (m) =>
      m.reviewerConditionType === 'information_barrier' &&
      !params.priorLiftedMatchIds?.has(m.id) &&
      (params.isNewMatter || seenAttemptIds.has(m.id)),
  );

  return { writeAttemptMatches, syncableBarrierMatches };
}

/**
 * Enforces `R905` for conflict-decision barrier writes BEFORE any database mutation:
 * requires `barrier:manage`, `mfaVerified === true`, non-denial on any existing active barrier
 * for the target match/matter, and source-matter-only targets.
 */
export async function authorizeAndValidateConflictBarrierWrites(params: {
  readonly ctx: TenantContext;
  readonly actor: Person;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantCfg: TenantConfiguration;
  readonly explicitMfaVerified?: boolean;
  readonly sourceMatterId?: string | null;
  readonly submittedMatches?: readonly ConflictCheckMatch[];
  readonly reconciledMatches: readonly ConflictCheckMatch[];
  readonly storedMatches?: readonly ConflictCheckMatch[];
  readonly priorLiftedMatchIds?: ReadonlySet<string>;
  readonly isNewMatter: boolean;
}): Promise<
  | {
      readonly ok: true;
      readonly writeMatchesToSync: ConflictCheckMatch[];
      readonly effectiveMfa: boolean;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly errors: Record<string, string>;
    }
> {
  const { writeAttemptMatches, syncableBarrierMatches } =
    resolveConflictBarrierWriteMatches({
      submittedMatches: params.submittedMatches,
      reconciledMatches: params.reconciledMatches,
      storedMatches: params.storedMatches,
      priorLiftedMatchIds: params.priorLiftedMatchIds,
      isNewMatter: params.isNewMatter,
    });

  if (writeAttemptMatches.length === 0) {
    return {
      ok: true,
      writeMatchesToSync: [],
      effectiveMfa: params.explicitMfaVerified ?? params.ctx.mfaVerified === true,
    };
  }

  const activeSession = getActiveActorSession();
  const verifiedActorSession = activeSession?.verifiedSession as
    | VerifiedEntraSessionPayload
    | undefined;
  const effectiveTokenRoles =
    params.ctx.actorRoles && params.ctx.actorRoles.length > 0
      ? params.ctx.actorRoles
      : activeSession?.personId === params.actor.id
        ? activeSession.tokenRoles
        : undefined;
  const effectiveMfa =
    params.explicitMfaVerified ??
    (params.ctx.mfaVerified === true ||
      (activeSession?.personId === params.actor.id &&
        (activeSession.mfaVerified ??
          verifiedActorSession?.mfaVerified ??
          false) === true));

  const permSet = resolvePersonPermissionSet(params.actor, {
    allPeople: params.people,
    teams: params.teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: params.actor.id,
    mfaVerified: effectiveMfa,
    config: { ...params.tenantCfg, rbac: params.rbacConfig },
  });

  if (
    !permSet.permissions.has('barrier:manage') &&
    !permSet.mfaPendingPermissions.has('barrier:manage')
  ) {
    const msg =
      'Forbidden: barrier:manage permission is required to create or change conflict-decision information barriers.';
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: msg,
      errors: { permission: msg },
    };
  }
  if (!effectiveMfa || !permSet.permissions.has('barrier:manage')) {
    const msg =
      'MFA_REQUIRED: Multi-factor authentication is required to create or change conflict-decision information barriers.';
    return {
      ok: false,
      code: 'MFA_REQUIRED',
      message: msg,
      errors: { mfa: msg },
    };
  }

  for (const bm of writeAttemptMatches) {
    if (bm.barrierTargets && bm.barrierTargets.length > 0) {
      try {
        validateConflictBarrierTargetScope(
          bm.barrierTargets,
          params.isNewMatter ? null : params.sourceMatterId,
        );
      } catch (err) {
        const coded = err as { code?: string };
        const msg =
          err instanceof Error
            ? err.message
            : 'Invalid conflict-decision information barrier target.';
        return {
          ok: false,
          code: coded.code ?? 'VALIDATION_ERROR',
          message: msg,
          errors: { barrier: msg },
        };
      }
    }
  }

  const cleanSourceMatterId = !params.isNewMatter
    ? params.sourceMatterId?.trim() || ''
    : '';
  if (cleanSourceMatterId) {
    const activeBarriers =
      await getInformationBarrierRepository().listActiveBarriersForMatter(
        params.ctx,
        cleanSourceMatterId,
      );
    const attemptMatchIds = new Set(writeAttemptMatches.map((m) => m.id));
    for (const existingBarrier of activeBarriers) {
      if (
        (!existingBarrier.sourceConflictMatchId ||
          attemptMatchIds.has(existingBarrier.sourceConflictMatchId)) &&
        checkActorDeniedOnBarrier(existingBarrier, params.actor.id)
      ) {
        const msg = `${SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE}: You are explicitly denied by an active information barrier on this matter and cannot modify it.`;
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: msg,
          errors: { permission: msg, barrier: msg },
        };
      }
    }
  }

  return {
    ok: true,
    writeMatchesToSync: syncableBarrierMatches,
    effectiveMfa,
  };
}

/**
 * Maps coded barrier write errors thrown inside `saveMatterRecord` / `updateMatterConflictRecord`
 * transactions into consistent action failure payloads (`R905`).
 */
export function mapConflictBarrierError(err: unknown): {
  readonly code: string;
  readonly message: string;
  readonly errors: Record<string, string>;
} | null {
  const errCode = (err as { code?: string })?.code;
  if (!errCode) {
    return null;
  }
  const msg = err instanceof Error ? err.message : `${errCode}`;
  if (errCode === SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE) {
    return {
      code: 'FORBIDDEN',
      message: msg,
      errors: { permission: msg, barrier: msg },
    };
  }
  if (
    errCode === BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE ||
    errCode === 'BARRIER_APPROVER_INVALID' ||
    errCode === 'BARRIER_VALIDATION_ERROR' ||
    errCode === 'BARRIER_PRINCIPAL_INVALID' ||
    errCode === 'BARRIER_TARGET_INVALID' ||
    errCode === 'VALIDATION_ERROR'
  ) {
    return {
      code: errCode,
      message: msg,
      errors: { barrier: msg },
    };
  }
  return null;
}

function validateAndNormalisePrincipals(
  principals: readonly InformationBarrierPrincipalInput[],
  people?: readonly Person[],
): InformationBarrierPrincipalInput[] {
  if (!Array.isArray(principals)) {
    throw makeCodedBarrierError(
      'BARRIER_PRINCIPAL_INVALID',
      'Principals must be an array.',
      400,
    );
  }
  const peopleById = people
    ? new Map(people.map((person) => [person.id, person]))
    : null;
  const effectsByPerson = new Map<string, InformationBarrierPrincipalInput>();
  for (const p of principals) {
    const cleanPersonId = typeof p?.personId === 'string' ? p.personId.trim() : '';
    if (!cleanPersonId) {
      throw makeCodedBarrierError(
        'BARRIER_PRINCIPAL_INVALID',
        'Every barrier principal must specify a personId.',
        400,
      );
    }
    if (p.effect !== 'allow' && p.effect !== 'deny') {
      throw makeCodedBarrierError(
        'BARRIER_PRINCIPAL_INVALID',
        `Invalid principal effect for "${cleanPersonId}".`,
        400,
      );
    }
    if (peopleById) {
      const person = peopleById.get(cleanPersonId);
      if (!person || person.mergedIntoId || !person.isEmployee) {
        throw makeCodedBarrierError(
          'BARRIER_PRINCIPAL_INVALID',
          `Principal "${cleanPersonId}" must be an active firm employee.`,
          400,
        );
      }
    }
    const prev = effectsByPerson.get(cleanPersonId);
    if (prev && prev.effect !== p.effect) {
      throw makeCodedBarrierError(
        'BARRIER_PRINCIPAL_INVALID',
        `Person "${cleanPersonId}" cannot appear on both the allow and deny lists of the same barrier.`,
        400,
      );
    }
    if (!prev) {
      effectsByPerson.set(cleanPersonId, {
        personId: cleanPersonId,
        effect: p.effect,
        note: p.note?.trim() || null,
      });
    }
  }
  return Array.from(effectsByPerson.values());
}

async function loadBarrierActorContext(
  actorId: string,
  options?: BarrierServiceCallOptions,
) {
  const ctx = resolveDefaultServiceTenantContext(null, actorId, {
    tenantCtx: options?.tenantCtx,
    session: options?.session,
    correlationId: options?.correlationId,
  });
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx, undefined, tenantCfg),
  ]);
  const actor = people.find((p) => p.id === actorId && !p.mergedIntoId) ?? null;
  if (!actor || !actor.isEmployee) {
    throw new AuthorisationError({
      code: 'UNAUTHENTICATED',
      message: 'Signed-in employee record is required for information barrier operations.',
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
      actorUserId: actorId || 'anonymous',
    });
  }
  const activeSession = getActiveActorSession();
  const verifiedActorSession = activeSession?.verifiedSession as
    | VerifiedEntraSessionPayload
    | undefined;
  const matchingExplicitCtx =
    options?.tenantCtx && options.tenantCtx.actorId === actor.id
      ? options.tenantCtx
      : null;
  const effectiveTokenRoles =
    matchingExplicitCtx?.actorRoles ??
    (activeSession?.personId === actor.id ? activeSession.tokenRoles : undefined);
  const effectiveMfa =
    options?.mfaVerified ??
    (matchingExplicitCtx
      ? matchingExplicitCtx.mfaVerified === true
      : options?.session
        ? options.session.mfaVerified === true
        : activeSession?.personId === actor.id
          ? (activeSession.mfaVerified ??
              verifiedActorSession?.mfaVerified ??
              false) === true
          : ctx.mfaVerified === true);

  const permSet = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: actor.id,
    mfaVerified: effectiveMfa,
    ...(matchingExplicitCtx ? { context: matchingExplicitCtx } : {}),
    config: { ...tenantCfg, rbac: rbacConfig },
  });

  const effectiveCtx: TenantContext =
    ctx.mfaVerified === effectiveMfa ? ctx : { ...ctx, mfaVerified: effectiveMfa };

  return {
    ctx: effectiveCtx,
    tenantCfg,
    actor,
    people,
    teams,
    rbacConfig,
    tokenRoles: effectiveTokenRoles,
    mfaVerified: effectiveMfa,
    permSet,
  };
}

function isEligibleApproverPerson(
  person: Person,
  people: readonly Person[],
  teams: readonly Team[],
  tenantCfg: TenantConfiguration,
  rbacConfig: RbacConfiguration,
): boolean {
  if (!person.isEmployee || person.mergedIntoId || !isWorkingAtFirm(person)) {
    return false;
  }
  const perms = resolvePersonPermissionSet(person, {
    allPeople: people,
    teams,
    mfaVerified: true,
    config: { ...tenantCfg, rbac: rbacConfig },
  });
  return perms.permissions.has('barrier:manage');
}

function validateApproverIdOrThrow(
  approverId: string,
  people: readonly Person[],
  teams: readonly Team[],
  tenantCfg: TenantConfiguration,
  rbacConfig: RbacConfiguration,
): string {
  const cleanId = approverId.trim();
  const candidate = people.find((p) => p.id === cleanId);
  if (
    !candidate ||
    !isEligibleApproverPerson(candidate, people, teams, tenantCfg, rbacConfig)
  ) {
    throw makeCodedBarrierError(
      'BARRIER_APPROVER_INVALID',
      'Approver must be an active Risk & Compliance or Managing Partner employee with barrier:manage permission.',
      400,
    );
  }
  return candidate.id;
}

function checkActorDeniedOnBarrier(
  barrier: InformationBarrierRecord,
  actorId: string,
): boolean {
  return barrier.principals.some(
    (p) => p.personId === actorId && p.effect === 'deny',
  );
}

async function buildBarrierViewsForViewer(params: {
  ctx: TenantContext;
  actor: Person;
  people: readonly Person[];
  teams: readonly Team[];
  rbacConfig: RbacConfiguration;
  tokenRoles?: readonly string[];
  hasRestrictedMatterAccess?: boolean;
  barriers: readonly InformationBarrierRecord[];
}): Promise<InformationBarrierView[]> {
  const { ctx, actor, people, teams, rbacConfig, tokenRoles, barriers } = params;
  if (barriers.length === 0) return [];

  const peopleById = new Map(people.map((p) => [p.id, p]));
  const referencedMatterIds = Array.from(
    new Set([
      ...barriers.flatMap((b) =>
        b.targets
          .filter((t) => t.targetType === 'matter')
          .map((t) => t.targetId),
      ),
      ...barriers
        .map((b) => b.sourceMatterId)
        .filter((id): id is string => Boolean(id)),
    ]),
  );
  const referencedPersonIds = Array.from(
    new Set(
      barriers.flatMap((b) =>
        b.targets
          .filter((t) => t.targetType === 'person')
          .map((t) => t.targetId),
      ),
    ),
  );
  const referencedOrgIds = Array.from(
    new Set(
      barriers.flatMap((b) =>
        b.targets
          .filter((t) => t.targetType === 'organisation')
          .map((t) => t.targetId),
      ),
    ),
  );
  const referencedDocIds = Array.from(
    new Set(
      barriers.flatMap((b) =>
        b.targets
          .filter((t) => t.targetType === 'document')
          .map((t) => t.targetId),
      ),
    ),
  );
  const hasRestrictedMatterAccess =
    params.hasRestrictedMatterAccess ??
    resolvePersonPermissionSet(actor, {
      allPeople: people,
      teams,
      tokenRoles,
      tokenRolesActorId: actor.id,
      config: { rbac: rbacConfig },
      context: ctx,
    }).permissions.has('matter:restricted:access');

  const partyRepo = getPartyRepository();
  const docRepo = new TenantDocumentRepository();
  const [matters, targetPeople, targetOrgs, docsAll, docsVisible] =
    await Promise.all([
      referencedMatterIds.length > 0
        ? getMatterRepository().listMattersByIds<Matter>(ctx, referencedMatterIds, {
            includeRestricted: true, // Reason: buildBarrierViewsForViewer masks restricted target labels for unallowed reviewers.
          })
        : Promise.resolve([] as Matter[]),
      referencedPersonIds.length > 0
        ? partyRepo.listPeopleByIds<Person>(ctx, referencedPersonIds, {
            includeRestricted: true, // Reason: buildBarrierViewsForViewer masks restricted target labels for unallowed reviewers.
          })
        : Promise.resolve([] as Person[]),
      referencedOrgIds.length > 0
        ? partyRepo.listOrganisationsByIds<Organisation>(ctx, referencedOrgIds, {
            includeRestricted: true, // Reason: buildBarrierViewsForViewer masks restricted target labels for unallowed reviewers.
          })
        : Promise.resolve([] as Organisation[]),
      referencedDocIds.length > 0
        ? docRepo.listDocumentsByIds(ctx, referencedDocIds, {
            includeRestricted: true, // Reason: buildBarrierViewsForViewer masks restricted target labels for unallowed reviewers.
          })
        : Promise.resolve([] as GeneratedDocumentRecord[]),
      referencedDocIds.length > 0
        ? docRepo.listDocumentsByIds(ctx, referencedDocIds, {
            viewerId: actor.id,
            hasRestrictedMatterAccess,
          })
        : Promise.resolve([] as GeneratedDocumentRecord[]),
    ]);
  const viewerBarrierCtx = await hydrateViewerBarrierContextForRecords(
    ctx,
    actor.id,
    {
      matters,
      people: targetPeople,
      organisations: targetOrgs,
      documents: docsAll,
      matterIds: referencedMatterIds,
      personIds: referencedPersonIds,
      organisationIds: referencedOrgIds,
      documentIds: referencedDocIds,
    },
  );

  const matterById = new Map(matters.map((m) => [m.id, m]));
  const targetPersonById = new Map<string, Person>(peopleById);
  for (const tp of targetPeople) targetPersonById.set(tp.id, tp);
  const targetOrgById = new Map(targetOrgs.map((o) => [o.id, o]));
  const docById = new Map(docsAll.map((d) => [d.id, d]));
  const visibleDocIds = new Set(docsVisible.map((d) => d.id));
  const formatPerson = (personId: string | null | undefined): string => {
    if (!personId) return '';
    const p = peopleById.get(personId);
    return p ? personDisplayName(p) : personId;
  };

  const canActorViewMatter = (m: Matter | undefined): m is Matter =>
    Boolean(
      m &&
        canPersonAccessMatter(
          m,
          actor.id,
          actor,
          {
            allPeople: people,
            teams,
            tokenRoles,
            tokenRolesActorId: actor.id,
            config: { rbac: rbacConfig },
          },
          viewerBarrierCtx,
        ),
    );

  return barriers.map((b) => {
    const maskForTarget = (
      targetType: InformationBarrierTargetType,
      rawTargetId: string,
      addedByPersonId: string | null,
      addedAt: string,
    ): InformationBarrierTargetView => ({
      targetType,
      targetId: null,
      maskedToken: sealMaskedBarrierTargetToken({
        tenantId: ctx.tenantId,
        barrierId: b.id,
        actorId: actor.id,
        targetType,
        targetId: rawTargetId,
      }),
      isAccessible: false,
      displayLabel: BARRIER_MASKED_TARGET_LABEL,
      matterNumber: null,
      addedByPersonId,
      addedAt,
    });

    const targets: InformationBarrierTargetView[] = b.targets.map((t) => {
      if (t.targetType === 'matter') {
        const m = matterById.get(t.targetId);
        if (!canActorViewMatter(m)) {
          return maskForTarget(t.targetType, t.targetId, t.addedByPersonId, t.addedAt);
        }
        return {
          targetType: t.targetType,
          targetId: t.targetId,
          maskedToken: null,
          isAccessible: true,
          displayLabel:
            [m.matterNumber, m.title].filter(Boolean).join(' — ') || m.id,
          matterNumber: m.matterNumber ?? null,
          addedByPersonId: t.addedByPersonId,
          addedAt: t.addedAt,
        };
      }

      if (t.targetType === 'person') {
        const p = targetPersonById.get(t.targetId);
        const isAccessible = Boolean(
          p &&
            canPersonAccessBarrierTarget(
              'person',
              p.id,
              actor.id,
              viewerBarrierCtx,
            ),
        );
        if (!isAccessible || !p) {
          return maskForTarget(t.targetType, t.targetId, t.addedByPersonId, t.addedAt);
        }
        return {
          targetType: t.targetType,
          targetId: t.targetId,
          maskedToken: null,
          isAccessible: true,
          displayLabel: `${personDisplayName(p)} (${p.id})`,
          matterNumber: null,
          addedByPersonId: t.addedByPersonId,
          addedAt: t.addedAt,
        };
      }

      if (t.targetType === 'organisation') {
        const o = targetOrgById.get(t.targetId);
        const isAccessible = Boolean(
          o &&
            canPersonAccessBarrierTarget(
              'organisation',
              o.id,
              actor.id,
              viewerBarrierCtx,
            ),
        );
        if (!isAccessible || !o) {
          return maskForTarget(t.targetType, t.targetId, t.addedByPersonId, t.addedAt);
        }
        return {
          targetType: t.targetType,
          targetId: t.targetId,
          maskedToken: null,
          isAccessible: true,
          displayLabel: `${o.legalName || o.id} (${o.id})`,
          matterNumber: null,
          addedByPersonId: t.addedByPersonId,
          addedAt: t.addedAt,
        };
      }

      const d = docById.get(t.targetId);
      const isAccessible = Boolean(
        d &&
          visibleDocIds.has(d.id) &&
          canPersonAccessBarrierTarget(
            'document',
            d.id,
            actor.id,
            viewerBarrierCtx,
          ),
      );
      if (!isAccessible || !d) {
        return maskForTarget(t.targetType, t.targetId, t.addedByPersonId, t.addedAt);
      }
      return {
        targetType: t.targetType,
        targetId: t.targetId,
        maskedToken: null,
        isAccessible: true,
        displayLabel:
          [d.title, d.fileName].filter(Boolean).join(' — ') ||
          d.title ||
          d.fileName ||
          d.id,
        matterNumber: null,
        addedByPersonId: t.addedByPersonId,
        addedAt: t.addedAt,
      };
    });

    const principals: InformationBarrierPrincipalView[] = b.principals.map((p) => ({
      personId: p.personId,
      displayName: formatPerson(p.personId),
      effect: p.effect,
      addedByPersonId: p.addedByPersonId,
      addedAt: p.addedAt,
      note: p.note,
    }));

    const sourceMatter = b.sourceMatterId
      ? matterById.get(b.sourceMatterId)
      : undefined;
    const maskedSourceMatterId =
      b.sourceMatterId && canActorViewMatter(sourceMatter)
        ? b.sourceMatterId
        : null;

    return {
      id: b.id,
      name: b.name,
      reason: b.reason,
      status: b.status,
      sourceKind: b.sourceKind,
      sourceMatterId: maskedSourceMatterId,
      sourceConflictMatchId: b.sourceConflictMatchId,
      approvedByPersonId: b.approvedByPersonId,
      approvedByDisplayName: b.approvedByPersonId
        ? formatPerson(b.approvedByPersonId)
        : MIGRATED_NO_APPROVER_LABEL,
      approvedAt: b.approvedAt,
      createdByPersonId: b.createdByPersonId,
      createdAt: b.createdAt,
      updatedByPersonId: b.updatedByPersonId,
      updatedAt: b.updatedAt,
      liftedByPersonId: b.liftedByPersonId,
      liftedByDisplayName: b.liftedByPersonId
        ? formatPerson(b.liftedByPersonId)
        : null,
      liftedAt: b.liftedAt,
      liftReason: b.liftReason,
      rowVersion: b.rowVersion,
      targets,
      principals,
      allowCount: principals.filter((p) => p.effect === 'allow').length,
      denyCount: principals.filter((p) => p.effect === 'deny').length,
      targetCount: targets.length,
    };
  });
}

async function triggerPostCommitBarrierSideEffects(params: {
  ctx: TenantContext;
  actorId: string;
  affectedMatterIds: readonly string[];
  previousMattersById?: ReadonlyMap<string, Matter>;
  options?: BarrierServiceCallOptions;
}): Promise<{ calendarSyncWarning?: string }> {
  const { ctx, actorId, affectedMatterIds, previousMattersById, options } = params;
  const cleanIds = Array.from(
    new Set(affectedMatterIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) return {};

  const session =
    options?.session ??
    (getActiveActorSession()?.verifiedSession as VerifiedEntraSessionPayload | undefined) ??
    getTestEntraSessionOverride() ??
    undefined;

  if (session) {
    try {
      const updatedMatters = await getMatterRepository().listMattersByIds<Matter>(
        ctx,
        cleanIds,
        { includeRestricted: true },
      );
      for (const matter of updatedMatters) {
        const previousMatter = previousMattersById?.get(matter.id) ?? {
          ...matter,
          hasEthicalWall: !matter.hasEthicalWall,
        };
        try {
          await syncMatterLifecycleOnSaveSync({
            matter,
            previousMatter,
            userId: actorId,
            session,
            correlationId: `${ctx.correlationId}-bar-${matter.id}`,
          });
        } catch (err) {
          const code = (err as { code?: string })?.code ?? 'unavailable';
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'barrier.sharepoint_lifecycle_sync_failed',
              tenantId: ctx.tenantId,
              correlationId: ctx.correlationId,
              matterId: matter.id,
              code,
            }),
          );
        }
      }
    } catch (err) {
      const code = (err as { code?: string })?.code ?? 'unavailable';
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'barrier.sharepoint_matter_load_failed',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          code,
        }),
      );
    }
  }

  try {
    return await syncKeyDateCalendarsForMatterIds(ctx, cleanIds, {
      ...(options?.calendarAdapter ? { adapter: options.calendarAdapter } : {}),
    });
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'unavailable';
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'barrier.calendar_sync_failed',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        code,
      }),
    );
    return {};
  }
}

function mapBarrierWriteErrorToFailure(err: unknown): BarrierServiceFailure {
  const coded = err as { code?: string; status?: number; message?: string };
  const code = coded?.code ?? '';
  if (
    code === 'TENANT_CONFIG_MISMATCH' ||
    code === 'TENANCY_FORGERY_DETECTED' ||
    code === 'TENANCY_ACTOR_MISMATCH'
  ) {
    throw err;
  }
  if (code === 'MFA_REQUIRED' || code === 'FORBIDDEN' || code === 'UNAUTHENTICATED') {
    return buildActionDenied(
      code,
      coded.message || 'You are not authorised to perform this information barrier action.',
    );
  }
  const knownCodes = new Set([
    BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
    SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
    'BARRIER_CONCURRENCY_CONFLICT',
    'BARRIER_ALREADY_LIFTED',
    'BARRIER_NOT_FOUND',
    'BARRIER_TARGET_INVALID',
    'BARRIER_PRINCIPAL_INVALID',
    'BARRIER_APPROVER_INVALID',
    'BARRIER_VALIDATION_ERROR',
    'VALIDATION_ERROR',
  ]);
  if (knownCodes.has(code)) {
    return failBarrierService(
      code,
      coded.message || 'Information barrier operation failed validation.',
      coded.status ?? 400,
    );
  }
  return failBarrierService(
    'BARRIER_ERROR',
    'Unable to complete the requested information barrier operation.',
    500,
  );
}

/**
 * Lists barriers for `Risk & Compliance` / `Managing Partner` (`barrier:view`).
 * Strictly omits any barrier where the viewer holds an explicit `'deny'` principal (Decision 8),
 * masks protected matter targets outside the viewer's allow-list (`Restricted target — outside your allow-list`),
 * and refuses `admin` without `barrier:view` (Decision 7).
 */
export async function listInformationBarriersForActor(
  actorId: string,
  options?: BarrierServiceCallOptions & {
    readonly status?: InformationBarrierStatus | 'all';
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<{ readonly ok: true; readonly barriers: readonly InformationBarrierView[] } | BarrierServiceFailure> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:view')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You need "barrier:view" permission (Risk & Compliance or Managing Partner) to view information barriers.',
      );
    }

    const repo = getInformationBarrierRepository();
    const rawBarriers = await repo.listBarriers(actorCtx.ctx, {
      status: options?.status ?? 'all',
      limit: options?.limit,
      offset: options?.offset,
    });
    const deniedIds = await repo.listDeniedBarrierIdsForViewer(
      actorCtx.ctx,
      actorCtx.actor.id,
      rawBarriers.map((b) => b.id),
    );
    const nonDeniedBarriers = rawBarriers.filter((b) => !deniedIds.has(b.id));
    const views = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      barriers: nonDeniedBarriers,
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
    });
    return { ok: true, barriers: views };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Fetches detail for a single barrier (`barrier:view`).
 * Refuses `admin` (`FORBIDDEN`) and any actor with `effect = 'deny'` (`SELF_DENIAL_OVERRIDE_FORBIDDEN`).
 */
export async function getInformationBarrierDetailForActor(
  barrierId: string,
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<{ readonly ok: true; readonly barrier: InformationBarrierView } | BarrierServiceFailure> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:view')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You need "barrier:view" permission (Risk & Compliance or Managing Partner) to view information barriers.',
      );
    }
    const repo = getInformationBarrierRepository();
    const barrier = await repo.getBarrierById(actorCtx.ctx, barrierId);
    if (!barrier) {
      return failBarrierService(
        'BARRIER_NOT_FOUND',
        `Information barrier "${barrierId}" was not found.`,
        404,
      );
    }
    if (checkActorDeniedOnBarrier(barrier, actorCtx.actor.id)) {
      return failBarrierService(
        SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        'You are explicitly denied by this information barrier and cannot view or administer it.',
        403,
      );
    }
    const [view] = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      barriers: [barrier],
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
    });
    return { ok: true, barrier: view! };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Decision 7 Admin masked active count only (`Active information barriers: N`).
 * Returns strictly `{ ok: true, activeBarrierCount }` — zero barrier IDs, names, reasons, targets, or principals.
 */
export async function getActiveInformationBarrierCountForAdmin(
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<{ readonly ok: true; readonly activeBarrierCount: number } | BarrierServiceFailure> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    const hasBarrierView = actorCtx.permSet.permissions.has('barrier:view');
    const hasAdminAccess = actorCtx.permSet.permissions.has('admin:access');
    if (!hasBarrierView && !hasAdminAccess) {
      return buildActionDenied(
        'FORBIDDEN',
        'You need "admin:access" or "barrier:view" permission to view the active barrier count.',
      );
    }
    if (
      !hasBarrierView &&
      (actorCtx.permSet.mfaPendingPermissions.has('admin:access') ||
        !actorCtx.mfaVerified)
    ) {
      return buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to access Administration.',
      );
    }
    const activeBarrierCount = await getInformationBarrierRepository().countActiveBarriers(
      actorCtx.ctx,
    );
    return { ok: true, activeBarrierCount };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Creates a manual or conflict-decision matter barrier (`barrier:manage` + MFA).
 */
export async function createInformationBarrierRecord(
  input: CreateInformationBarrierInput,
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<
  | {
      readonly ok: true;
      readonly barrier: InformationBarrierView;
      readonly calendarSyncWarning?: string;
    }
  | BarrierServiceFailure
> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:manage')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You do not have permission (barrier:manage) to create information barriers.',
      );
    }
    if (
      actorCtx.permSet.mfaPendingPermissions.has('barrier:manage') ||
      !actorCtx.mfaVerified
    ) {
      return buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to create an information barrier.',
      );
    }

    const rawSourceKind = (input as { readonly sourceKind?: unknown }).sourceKind;
    if (rawSourceKind !== undefined && rawSourceKind !== 'manual') {
      return failBarrierService(
        'BARRIER_VALIDATION_ERROR',
        'Manual barrier creation only supports sourceKind "manual".',
        400,
      );
    }

    const targets = validateBarrierTargets(input.targets);
    assertNoEmployeePersonBarrierTargets(targets, actorCtx.people);
    const principals = validateAndNormalisePrincipals(
      input.principals,
      actorCtx.people,
    );
    const approverId = validateApproverIdOrThrow(
      input.approvedByPersonId ?? '',
      actorCtx.people,
      actorCtx.teams,
      actorCtx.tenantCfg,
      actorCtx.rbacConfig,
    );
    const cleanName = (input.name ?? '').trim();
    const cleanReason = (input.reason ?? '').trim();
    if (!cleanName || !cleanReason) {
      return failBarrierService(
        'BARRIER_VALIDATION_ERROR',
        'Information barrier name and compliance reason are required.',
        400,
      );
    }

    const repo = getInformationBarrierRepository();
    const directMatterIds = targets
      .filter((t) => t.targetType === 'matter')
      .map((t) => t.targetId);
    const targetPersonIds = targets
      .filter((t) => t.targetType === 'person')
      .map((t) => t.targetId);
    const targetOrgIds = targets
      .filter((t) => t.targetType === 'organisation')
      .map((t) => t.targetId);
    const preAffectedMatterIds = (
      await repo.resolveCascadedMatterIdsForTargets(actorCtx.ctx, targets)
    ).allAffectedMatterIds;
    const prevMatters = await getMatterRepository().listMattersByIds<Matter>(
      actorCtx.ctx,
      Array.from(new Set([...directMatterIds, ...preAffectedMatterIds])),
      { includeRestricted: true },
    );
    const prevMattersById = new Map(prevMatters.map((m) => [m.id, m]));

    const txCreated = await repo.withTenantTransaction(actorCtx.ctx, async (tx) => {
      const record = await repo.createBarrierInTx(tx, actorCtx.ctx, {
        name: cleanName,
        reason: cleanReason,
        sourceKind: 'manual',
        sourceMatterId: null,
        sourceConflictMatchId: null,
        approvedByPersonId: approverId,
        createdByPersonId: actorCtx.actor.id,
        targets,
        principals,
      });
      const cascadedInTx = await repo.resolveCascadedMatterIdsForClientsInTx(
        tx,
        actorCtx.ctx,
        targets,
      );
      const affectedMatterIds = Array.from(
        new Set([...directMatterIds, ...cascadedInTx]),
      );
      await repo.dropPendingBlockedInternalOutboxItemsInTx(
        tx,
        actorCtx.ctx,
        {
          matterIds: affectedMatterIds,
          personIds: targetPersonIds,
          organisationIds: targetOrgIds,
        },
        actorCtx.actor.id,
      );
      return { record, affectedMatterIds };
    });

    const sideEffectResult = await triggerPostCommitBarrierSideEffects({
      ctx: actorCtx.ctx,
      actorId: actorCtx.actor.id,
      affectedMatterIds: txCreated.affectedMatterIds,
      previousMattersById: prevMattersById,
      options,
    });

    const [view] = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
      barriers: [txCreated.record],
    });
    return {
      ok: true,
      barrier: view!,
      ...(sideEffectResult.calendarSyncWarning
        ? { calendarSyncWarning: sideEffectResult.calendarSyncWarning }
        : {}),
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Updates an active information barrier (`barrier:manage` + MFA), enforcing Decision 8 self-denial,
 * `row_version` concurrency, Decision 6 employee-person refusal, and client-to-matter cascades (`S1-09b`).
 */
export async function updateInformationBarrierRecord(
  input: UpdateInformationBarrierInput,
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<
  | {
      readonly ok: true;
      readonly barrier: InformationBarrierView;
      readonly calendarSyncWarning?: string;
    }
  | BarrierServiceFailure
> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:manage')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You do not have permission (barrier:manage) to update information barriers.',
      );
    }
    if (
      actorCtx.permSet.mfaPendingPermissions.has('barrier:manage') ||
      !actorCtx.mfaVerified
    ) {
      return buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to update an information barrier.',
      );
    }

    if (!Array.isArray(input.targets) || input.targets.length === 0) {
      throw makeCodedBarrierError(
        'BARRIER_TARGET_INVALID',
        'At least one target is required for an information barrier.',
        400,
      );
    }
    const directTargetsForPreflight: InformationBarrierTargetRef[] = [];
    for (const item of input.targets) {
      if (!item || !VALID_BARRIER_TARGET_TYPES.has(item.targetType)) {
        throw makeCodedBarrierError(
          'BARRIER_TARGET_INVALID',
          'Information barrier targets must be a matter, person, organisation, or generated document.',
          400,
        );
      }
      const directId = typeof item.targetId === 'string' ? item.targetId.trim() : '';
      const maskedTok =
        'maskedToken' in item && typeof item.maskedToken === 'string'
          ? item.maskedToken.trim()
          : '';
      if (!directId && !maskedTok) {
        throw makeCodedBarrierError(
          'BARRIER_TARGET_INVALID',
          `Every ${item.targetType} target must supply a valid ID.`,
          400,
        );
      }
      if (directId) {
        directTargetsForPreflight.push({
          targetType: item.targetType,
          targetId: directId,
        });
      }
    }
    if (directTargetsForPreflight.length > 0) {
      assertNoEmployeePersonBarrierTargets(directTargetsForPreflight, actorCtx.people);
    }

    const principals = validateAndNormalisePrincipals(
      input.principals,
      actorCtx.people,
    );
    const cleanName = (input.name ?? '').trim();
    const cleanReason = (input.reason ?? '').trim();
    if (!cleanName || !cleanReason) {
      return failBarrierService(
        'BARRIER_VALIDATION_ERROR',
        'Information barrier name and compliance reason are required.',
        400,
      );
    }
    const validatedApproverId =
      input.approvedByPersonId === undefined
        ? undefined
        : input.approvedByPersonId === null || input.approvedByPersonId.trim() === ''
          ? null
          : validateApproverIdOrThrow(
              input.approvedByPersonId,
              actorCtx.people,
              actorCtx.teams,
              actorCtx.tenantCfg,
              actorCtx.rbacConfig,
            );

    const repo = getInformationBarrierRepository();
    const preLoad = await repo.getBarrierById(actorCtx.ctx, input.barrierId);
    if (!preLoad) {
      return failBarrierService(
        'BARRIER_NOT_FOUND',
        `Information barrier "${input.barrierId}" was not found.`,
        404,
      );
    }
    if (checkActorDeniedOnBarrier(preLoad, actorCtx.actor.id)) {
      return failBarrierService(
        SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        'You are explicitly denied by this information barrier and cannot update it.',
        403,
      );
    }

    const resolvedRawTargets: InformationBarrierTargetRef[] = input.targets.map((item) => {
      const directId = typeof item.targetId === 'string' ? item.targetId.trim() : '';
      if (directId) {
        return { targetType: item.targetType, targetId: directId };
      }
      const maskedToken =
        'maskedToken' in item && typeof item.maskedToken === 'string'
          ? item.maskedToken.trim()
          : '';
      const unsealed = maskedToken
        ? unsealMaskedBarrierTargetToken(maskedToken, {
            tenantId: actorCtx.ctx.tenantId,
            barrierId: input.barrierId,
            actorId: actorCtx.actor.id,
            targetType: item.targetType,
          })
        : null;
      if (
        !unsealed ||
        !preLoad.targets.some(
          (pt) => pt.targetType === item.targetType && pt.targetId === unsealed,
        )
      ) {
        throw makeCodedBarrierError(
          'BARRIER_TARGET_INVALID',
          'Masked target token is invalid or no longer valid for this information barrier.',
          400,
        );
      }
      return { targetType: item.targetType, targetId: unsealed };
    });
    const targets = validateBarrierTargets(resolvedRawTargets);
    assertNoEmployeePersonBarrierTargets(targets, actorCtx.people);

    const combinedPreAndPostTargets: InformationBarrierTargetRef[] = [
      ...preLoad.targets.map((t) => ({
        targetType: t.targetType,
        targetId: t.targetId,
      })),
      ...targets,
    ];
    const candidateMatterIds = (
      await repo.resolveCascadedMatterIdsForTargets(
        actorCtx.ctx,
        combinedPreAndPostTargets,
      )
    ).allAffectedMatterIds;
    const prevMatters = await getMatterRepository().listMattersByIds<Matter>(
      actorCtx.ctx,
      candidateMatterIds,
      { includeRestricted: true },
    );
    const prevMattersById = new Map(prevMatters.map((m) => [m.id, m]));

    const txResult = await repo.withTenantTransaction(actorCtx.ctx, async (tx) => {
      const currentInTx = await repo.getBarrierByIdInTx(tx, actorCtx.ctx, input.barrierId);
      if (!currentInTx) {
        throw makeCodedBarrierError(
          'BARRIER_NOT_FOUND',
          `Information barrier "${input.barrierId}" was not found.`,
          404,
        );
      }
      if (checkActorDeniedOnBarrier(currentInTx, actorCtx.actor.id)) {
        throw makeCodedBarrierError(
          SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
          'You are explicitly denied by this information barrier and cannot update it.',
          403,
        );
      }

      const rawPrincipalByKey = new Map(
        input.principals.map((raw) => [
          `${raw.personId.trim()}:${raw.effect}`,
          raw,
        ]),
      );
      const existingPrincipalByKey = new Map(
        currentInTx.principals.map((ep) => [`${ep.personId}:${ep.effect}`, ep]),
      );
      const effectivePrincipals = principals.map((p) => {
        const key = `${p.personId}:${p.effect}`;
        const raw = rawPrincipalByKey.get(key);
        const existingPrincipal = existingPrincipalByKey.get(key);
        if (raw?.note === undefined && existingPrincipal?.note) {
          return { ...p, note: existingPrincipal.note };
        }
        return p;
      });

      const updated = await repo.updateBarrierInTx(tx, actorCtx.ctx, {
        barrierId: input.barrierId,
        expectedRowVersion: input.expectedRowVersion,
        name: cleanName,
        reason: cleanReason,
        ...(validatedApproverId !== undefined
          ? { approvedByPersonId: validatedApproverId }
          : {}),
        updatedByPersonId: actorCtx.actor.id,
        targets,
        principals: effectivePrincipals,
      });

      await repo.dropPendingBlockedInternalOutboxItemsInTx(
        tx,
        actorCtx.ctx,
        {
          matterIds: updated.affectedMatterIds,
          personIds: updated.affectedPersonIds,
          organisationIds: updated.affectedOrganisationIds,
        },
        actorCtx.actor.id,
      );
      return updated;
    });

    const sideEffectResult = await triggerPostCommitBarrierSideEffects({
      ctx: actorCtx.ctx,
      actorId: actorCtx.actor.id,
      affectedMatterIds: txResult.affectedMatterIds,
      previousMattersById: prevMattersById,
      options,
    });

    const [view] = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      barriers: [txResult.barrier],
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
    });
    return {
      ok: true,
      barrier: view!,
      ...(sideEffectResult.calendarSyncWarning
        ? { calendarSyncWarning: sideEffectResult.calendarSyncWarning }
        : {}),
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Lifts an active information barrier (`barrier:manage` + MFA), enforcing Decision 8 self-denial,
 * `R898` migrated-wall legacy allow-list cleanup, and post-commit SharePoint/calendar sync.
 */
export async function liftInformationBarrierRecord(
  input: LiftInformationBarrierInput,
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<
  | {
      readonly ok: true;
      readonly barrier: InformationBarrierView;
      readonly calendarSyncWarning?: string;
    }
  | BarrierServiceFailure
> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:manage')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You do not have permission (barrier:manage) to lift information barriers.',
      );
    }
    if (
      actorCtx.permSet.mfaPendingPermissions.has('barrier:manage') ||
      !actorCtx.mfaVerified
    ) {
      return buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to lift an information barrier.',
      );
    }

    const cleanReason = (input.liftReason ?? '').trim();
    if (!cleanReason) {
      return failBarrierService(
        'BARRIER_VALIDATION_ERROR',
        'A written compliance reason is required to lift an information barrier.',
        400,
      );
    }

    const repo = getInformationBarrierRepository();
    const preLoad = await repo.getBarrierById(actorCtx.ctx, input.barrierId);
    if (!preLoad) {
      return failBarrierService(
        'BARRIER_NOT_FOUND',
        `Information barrier "${input.barrierId}" was not found.`,
        404,
      );
    }
    if (checkActorDeniedOnBarrier(preLoad, actorCtx.actor.id)) {
      return failBarrierService(
        SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        'You are explicitly denied by this information barrier and cannot lift it.',
        403,
      );
    }

    const candidateMatterIds = (
      await repo.resolveCascadedMatterIdsForTargets(
        actorCtx.ctx,
        preLoad.targets.map((t) => ({
          targetType: t.targetType,
          targetId: t.targetId,
        })),
      )
    ).allAffectedMatterIds;
    const prevMatters = await getMatterRepository().listMattersByIds<Matter>(
      actorCtx.ctx,
      candidateMatterIds,
      { includeRestricted: true },
    );
    const prevMattersById = new Map(prevMatters.map((m) => [m.id, m]));

    const txResult = await repo.withTenantTransaction(actorCtx.ctx, async (tx) => {
      const currentInTx = await repo.getBarrierByIdInTx(tx, actorCtx.ctx, input.barrierId);
      if (!currentInTx) {
        throw makeCodedBarrierError(
          'BARRIER_NOT_FOUND',
          `Information barrier "${input.barrierId}" was not found.`,
          404,
        );
      }
      if (checkActorDeniedOnBarrier(currentInTx, actorCtx.actor.id)) {
        throw makeCodedBarrierError(
          SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
          'You are explicitly denied by this information barrier and cannot lift it.',
          403,
        );
      }
      return repo.liftBarrierInTx(tx, actorCtx.ctx, {
        barrierId: input.barrierId,
        expectedRowVersion: input.expectedRowVersion,
        liftedByPersonId: actorCtx.actor.id,
        liftReason: cleanReason,
      });
    });

    const sideEffectResult = await triggerPostCommitBarrierSideEffects({
      ctx: actorCtx.ctx,
      actorId: actorCtx.actor.id,
      affectedMatterIds: txResult.affectedMatterIds,
      previousMattersById: prevMattersById,
      options,
    });

    const [view] = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      barriers: [txResult.barrier],
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
    });
    return {
      ok: true,
      barrier: view!,
      ...(sideEffectResult.calendarSyncWarning
        ? { calendarSyncWarning: sideEffectResult.calendarSyncWarning }
        : {}),
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * In-transaction conflict-decision barrier creator/sync helper (`#21`).
 * Invoked inside `updateMatterConflictRecord`'s transaction so the matter conflict record,
 * active `'conflict_decision'` barrier, derived `has_ethical_wall`, outbox drop (`#24`),
 * and zero-PII audit log commit atomically together.
 */
const CONFLICT_DECISION_ALLOW_NOTE = 'Conflict decision allow-list';
const CONFLICT_DECISION_DENY_NOTE = 'Conflict decision deny-list';

export async function createOrSyncConflictInformationBarrierInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  input: SyncConflictDecisionBarrierTxInput,
): Promise<{
  readonly barrier: InformationBarrierRecord;
  readonly affectedMatterIds: readonly string[];
}> {
  const scopedTargets = validateConflictBarrierTargetScope(
    input.targets,
    input.sourceMatterId,
  );
  const targets =
    scopedTargets && scopedTargets.length > 0
      ? scopedTargets
      : validateBarrierTargets([
          { targetType: 'matter', targetId: input.sourceMatterId },
        ]);
  const approverId = validateApproverIdOrThrow(
    input.approvedByPersonId?.trim() || input.actorId,
    input.people,
    input.teams,
    input.tenantCfg,
    input.rbacConfig,
  );
  const cleanReason = input.reason.trim() || 'Conflict decision information barrier';
  const cleanName =
    input.name?.trim() ||
    `Conflict barrier (${input.sourceConflictMatchId.slice(-8)})`;

  const principals = validateAndNormalisePrincipals(
    [
      ...input.allowPersonIds.map((personId) => ({
        personId,
        effect: 'allow' as const,
        note: CONFLICT_DECISION_ALLOW_NOTE,
      })),
      ...(input.denyPersonIds ?? []).map((personId) => ({
        personId,
        effect: 'deny' as const,
        note: CONFLICT_DECISION_DENY_NOTE,
      })),
    ],
    input.people,
  );

  const repo = getInformationBarrierRepository();
  const existing = await repo.listActiveBarriersForConflictMatchInTx(
    tx,
    ctx,
    input.sourceMatterId,
    input.sourceConflictMatchId,
  );

  let barrier: InformationBarrierRecord;
  let affectedMatterIds: readonly string[];
  let dropScope: {
    readonly matterIds: readonly string[];
    readonly personIds?: readonly string[];
    readonly organisationIds?: readonly string[];
  };
  if (existing.length > 0) {
    const primary = existing[0]!;
    if (checkActorDeniedOnBarrier(primary, input.actorId)) {
      throw makeCodedBarrierError(
        SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        'You are explicitly denied by this information barrier and cannot modify it.',
        403,
      );
    }

    // R914: Preserve every existing target (such as client and document targets added via
    // `/barriers`) and ensure the source matter plus any incoming targets are included.
    const mergedTargetsByKey = new Map<string, InformationBarrierTargetRef>();
    for (const existingTarget of primary.targets) {
      mergedTargetsByKey.set(
        `${existingTarget.targetType}:${existingTarget.targetId}`,
        { targetType: existingTarget.targetType, targetId: existingTarget.targetId },
      );
    }
    for (const incomingTarget of targets) {
      mergedTargetsByKey.set(
        `${incomingTarget.targetType}:${incomingTarget.targetId}`,
        incomingTarget,
      );
    }
    mergedTargetsByKey.set(`matter:${input.sourceMatterId}`, {
      targetType: 'matter',
      targetId: input.sourceMatterId,
    });
    const mergedTargets = Array.from(mergedTargetsByKey.values());

    // R914: Preserve every existing explicit `deny` (never remove a deny) and every
    // allow principal not exclusively owned by a conflict-decision note, while applying
    // the updated conflict-decision principals.
    const incomingDenyByPerson = new Map(
      principals
        .filter((p) => p.effect === 'deny')
        .map((p) => [p.personId, p] as const),
    );
    const finalDenyIds = new Set<string>([
      ...primary.principals
        .filter((p) => p.effect === 'deny')
        .map((p) => p.personId),
      ...incomingDenyByPerson.keys(),
    ]);
    const mergedPrincipalsByPerson = new Map<string, InformationBarrierPrincipalInput>();
    for (const existingPrincipal of primary.principals) {
      if (existingPrincipal.effect === 'deny') {
        mergedPrincipalsByPerson.set(existingPrincipal.personId, {
          personId: existingPrincipal.personId,
          effect: 'deny',
          note:
            existingPrincipal.note ??
            incomingDenyByPerson.get(existingPrincipal.personId)?.note ??
            null,
        });
      } else if (
        existingPrincipal.effect === 'allow' &&
        !finalDenyIds.has(existingPrincipal.personId) &&
        existingPrincipal.note !== CONFLICT_DECISION_ALLOW_NOTE
      ) {
        mergedPrincipalsByPerson.set(existingPrincipal.personId, {
          personId: existingPrincipal.personId,
          effect: 'allow',
          note: existingPrincipal.note,
        });
      }
    }
    for (const [denyPid, denyPrincipal] of incomingDenyByPerson.entries()) {
      if (!mergedPrincipalsByPerson.has(denyPid)) {
        mergedPrincipalsByPerson.set(denyPid, denyPrincipal);
      }
    }
    for (const allowPrincipal of principals.filter((p) => p.effect === 'allow')) {
      if (finalDenyIds.has(allowPrincipal.personId)) {
        continue;
      }
      if (!mergedPrincipalsByPerson.has(allowPrincipal.personId)) {
        mergedPrincipalsByPerson.set(allowPrincipal.personId, allowPrincipal);
      }
    }
    const mergedPrincipals = Array.from(mergedPrincipalsByPerson.values());

    const updated = await repo.updateBarrierInTx(tx, ctx, {
      barrierId: primary.id,
      expectedRowVersion: primary.rowVersion,
      name: cleanName,
      reason: cleanReason,
      approvedByPersonId: approverId,
      updatedByPersonId: input.actorId,
      targets: mergedTargets,
      principals: mergedPrincipals,
    });
    barrier = updated.barrier;
    affectedMatterIds = updated.affectedMatterIds;
    dropScope = {
      matterIds: updated.affectedMatterIds,
      personIds: updated.affectedPersonIds,
      organisationIds: updated.affectedOrganisationIds,
    };
  } else {
    barrier = await repo.createBarrierInTx(tx, ctx, {
      name: cleanName,
      reason: cleanReason,
      sourceKind: 'conflict_decision',
      sourceMatterId: input.sourceMatterId,
      sourceConflictMatchId: input.sourceConflictMatchId,
      approvedByPersonId: approverId,
      createdByPersonId: input.actorId,
      targets,
      principals,
    });
    affectedMatterIds = targets.map((t) => t.targetId);
    dropScope = { matterIds: affectedMatterIds };
  }

  await repo.dropPendingBlockedInternalOutboxItemsInTx(
    tx,
    ctx,
    dropScope,
    input.actorId,
  );

  return { barrier, affectedMatterIds };
}

/**
 * Shared transaction helper synchronizing unlifted `information_barrier` conflict matches
 * (`#21`) from both `saveMatterRecord` and `updateMatterConflictRecord`.
 */
export async function syncConflictBarrierMatchesInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matter: Matter;
  readonly barrierMatches: readonly ConflictCheckMatch[];
  readonly actorId: string;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly tenantCfg: TenantConfiguration;
  readonly fallbackReason: string;
}): Promise<Set<string>> {
  const affectedMatterIds = new Set<string>();
  const { tx, ctx, matter, barrierMatches } = params;
  if (barrierMatches.length === 0) {
    return affectedMatterIds;
  }
  const defaultAllowIds = Array.from(
    new Set(
      [
        matter.responsiblePartnerId,
        matter.supervisingPartnerId,
        matter.leadFeeEarnerId,
        ...(matter.teamMemberIds ?? []),
      ].filter((id): id is string => Boolean(id)),
    ),
  );
  for (const bm of barrierMatches) {
    const syncRes = await createOrSyncConflictInformationBarrierInTx(tx, ctx, {
      sourceMatterId: matter.id,
      sourceConflictMatchId: bm.id,
      ...(bm.barrierName ? { name: bm.barrierName } : {}),
      reason: bm.reviewerNote?.trim() || params.fallbackReason,
      approvedByPersonId:
        bm.barrierApprovedByPersonId?.trim() || params.actorId,
      actorId: params.actorId,
      ...(bm.barrierTargets && bm.barrierTargets.length > 0
        ? { targets: bm.barrierTargets }
        : {}),
      allowPersonIds:
        bm.barrierAllowPersonIds && bm.barrierAllowPersonIds.length > 0
          ? bm.barrierAllowPersonIds
          : defaultAllowIds,
      ...(bm.barrierDenyPersonIds && bm.barrierDenyPersonIds.length > 0
        ? { denyPersonIds: bm.barrierDenyPersonIds }
        : {}),
      people: params.people,
      teams: params.teams,
      rbacConfig: params.rbacConfig,
      tenantCfg: params.tenantCfg,
    });
    for (const mId of syncRes.affectedMatterIds) {
      affectedMatterIds.add(mId);
    }
  }
  return affectedMatterIds;
}

/**
 * Delegates `liftMatterRestriction(matterId, 'ethical_wall', reason, byId)` (`#23`)
 * into the `information_barriers` repository (`barrier:manage` + MFA required).
 * Note: denial message preserves `matter:restriction:lift` for backward compatibility
 * alongside `barrier:manage`.
 */
export async function liftInformationBarrierForMatterRecord(
  matterId: string,
  reason: string,
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<{
  readonly matter: Matter | null;
  readonly errors?: Record<string, string>;
}> {
  let actorCtx: Awaited<ReturnType<typeof loadBarrierActorContext>>;
  try {
    actorCtx = await loadBarrierActorContext(actorId, options);
  } catch (err) {
    const coded = err as { code?: string };
    if (coded?.code === 'UNAUTHENTICATED') {
      return {
        matter: null,
        errors: {
          access: 'Matter not found or restricted.',
          permission: 'Matter not found or restricted.',
        },
      };
    }
    return {
      matter: null,
      errors: {
        access: 'Matter not found or restricted.',
        permission: 'Matter not found or restricted.',
      },
    };
  }

  const hasPermissionWithoutMfa =
    actorCtx.permSet.permissions.has('barrier:manage') ||
    actorCtx.permSet.mfaPendingPermissions.has('barrier:manage');
  if (!hasPermissionWithoutMfa) {
    return {
      matter: null,
      errors: {
        permission:
          'You do not have permission (barrier:manage / matter:restriction:lift) to lift information barriers.',
      },
    };
  }

  if (!actorCtx.permSet.permissions.has('barrier:manage') || !actorCtx.mfaVerified) {
    return {
      matter: null,
      errors: {
        mfa: 'MFA_REQUIRED: Multi-factor authentication is required to lift a staff matter or information barrier restriction.',
      },
    };
  }

  const matterRepo = getMatterRepository();
  const barrierRepo = getInformationBarrierRepository();
  const [matter, activeBarriers] = await Promise.all([
    matterRepo.getMatterById<Matter>(actorCtx.ctx, matterId, {
      includeRestricted: true,
    }),
    barrierRepo.listActiveBarriersForMatter(actorCtx.ctx, matterId),
  ]);

  if (!matter) {
    return {
      matter: null,
      errors: {
        access: 'Matter not found or restricted.',
        permission: 'Matter not found or restricted.',
      },
    };
  }

  const cleanReason = (reason ?? '').trim();
  if (!cleanReason) {
    return {
      matter: null,
      errors: {
        reason: 'A written reason is required to lift a matter restriction.',
      },
    };
  }

  if (
    activeBarriers.some((b) => checkActorDeniedOnBarrier(b, actorCtx.actor.id))
  ) {
    return {
      matter: null,
      errors: {
        permission: `${SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE}: You are explicitly denied by an active information barrier covering this matter and cannot lift it.`,
      },
    };
  }

  if (activeBarriers.length === 0) {
    const viewerBarrierCtx = await hydrateViewerBarrierContext(
      actorCtx.ctx,
      actorCtx.actor.id,
      [matterId],
    );
    if (
      !canPersonAccessMatter(
        matter,
        actorCtx.actor.id,
        actorCtx.actor,
        {
          allPeople: actorCtx.people,
          teams: actorCtx.teams,
          tokenRoles: actorCtx.tokenRoles,
          tokenRolesActorId: actorCtx.actor.id,
          config: { rbac: actorCtx.rbacConfig },
        },
        viewerBarrierCtx,
      )
    ) {
      return {
        matter: null,
        errors: {
          access: 'Matter not found or restricted.',
          permission: 'Matter not found or restricted.',
        },
      };
    }
    return { matter };
  }

  const prevMatter = structuredClone(matter);
  const nowIso = new Date().toISOString();

  const savedMatterInTx = await barrierRepo.withTenantTransaction(
    actorCtx.ctx,
    async (tx) => {
      await tx.query(
        'SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [actorCtx.ctx.tenantId, matterId],
      );
      const freshBarriers = await barrierRepo.listActiveBarriersForTargetInTx(
        tx,
        actorCtx.ctx,
        'matter',
        matterId,
      );
      const liftedMatchIds = new Set<string>(
        matter.restrictionLift?.ethicalWall?.liftedBarrierMatchIds ?? [],
      );
      for (const m of matter.conflictCheckRecord?.matches ?? []) {
        if (m.reviewerConditionType === 'information_barrier') {
          liftedMatchIds.add(m.id);
        }
      }
      for (const b of freshBarriers) {
        if (checkActorDeniedOnBarrier(b, actorCtx.actor.id)) {
          throw makeCodedBarrierError(
            SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
            'You are explicitly denied by an active information barrier covering this matter and cannot lift it.',
            403,
          );
        }
        if (b.sourceConflictMatchId) {
          liftedMatchIds.add(b.sourceConflictMatchId);
        }
        const remainingTargets = b.targets.filter(
          (t) => !(t.targetType === 'matter' && t.targetId === matterId),
        );
        if (remainingTargets.length === 0) {
          await barrierRepo.liftBarrierInTx(tx, actorCtx.ctx, {
            barrierId: b.id,
            expectedRowVersion: b.rowVersion,
            liftedByPersonId: actorCtx.actor.id,
            liftReason: cleanReason,
            liftedAtIso: nowIso,
          });
        } else {
          await barrierRepo.updateBarrierInTx(tx, actorCtx.ctx, {
            barrierId: b.id,
            expectedRowVersion: b.rowVersion,
            name: b.name,
            reason: b.reason,
            approvedByPersonId: b.approvedByPersonId,
            updatedByPersonId: actorCtx.actor.id,
            targets: remainingTargets.map((t) => ({
              targetType: t.targetType,
              targetId: t.targetId,
            })),
            principals: b.principals.map((p) => ({
              personId: p.personId,
              effect: p.effect,
              note: p.note,
            })),
          });
        }
      }

      const freshMatter = await matterRepo.getMatterById<Matter>(
        actorCtx.ctx,
        matterId,
        { includeRestricted: true },
      );
      let updatedMatter = freshMatter;
      if (freshMatter) {
        freshMatter.hasEthicalWall = false;
        freshMatter.restrictionLift = {
          ...(freshMatter.restrictionLift ?? {}),
          ethicalWall: {
            liftedAt: nowIso,
            byId: actorCtx.actor.id,
            liftedBarrierMatchIds: Array.from(liftedMatchIds),
          },
        };
        freshMatter.updatedAt = nowIso;
        freshMatter.updatedById = actorCtx.actor.id;
        updatedMatter = await matterRepo.putMatter(actorCtx.ctx, freshMatter, {
          expectedRowVersion: freshMatter.rowVersion ?? null,
          ...(freshMatter.restrictedAccessUserIds !== undefined
            ? { sqlRestrictedAccessUserIds: freshMatter.restrictedAccessUserIds }
            : {}),
        });
        const derivedWall =
          await barrierRepo.syncMatterDerivedEthicalWallFlagInTx(
            tx,
            actorCtx.ctx,
            [matterId],
          );
        if (updatedMatter && derivedWall.has(matterId)) {
          updatedMatter.hasEthicalWall = derivedWall.get(matterId)!;
        }
      }

      await getAuditRepository().appendAuditEntryInTx(tx, actorCtx.ctx, {
        recordType: 'matter',
        recordId: matterId,
        action: 'matter-restriction-lift',
        field: 'Information barrier',
        oldValue: String(Boolean(prevMatter.hasEthicalWall)),
        newValue: 'false',
        reason: cleanReason,
        byId: actorCtx.actor.id,
        at: nowIso,
      });

      return updatedMatter;
    },
  );

  await triggerPostCommitBarrierSideEffects({
    ctx: actorCtx.ctx,
    actorId: actorCtx.actor.id,
    affectedMatterIds: [matterId],
    previousMattersById: new Map([[matterId, prevMatter]]),
    options,
  });

  return { matter: savedMatterInTx ?? matter };
}

/**
 * Loads `/barriers` management workspace data (`barrier:view` required; `admin` refused).
 * Lists accessible matters only (`canPersonAccessMatter(..., barrierContext)`) plus active employees
 * and eligible approvers (`barrier:manage`).
 */
export async function getBarriersManagementBootstrapForActor(
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<
  | ({ readonly ok: true } & BarriersManagementBootstrapData)
  | BarrierServiceFailure
> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:view')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You need "barrier:view" permission (Risk & Compliance or Managing Partner) to view information barriers.',
      );
    }

    const repo = getInformationBarrierRepository();
    const rawBarriers = await repo.listBarriers(actorCtx.ctx, { status: 'all' });

    const deniedIds = await repo.listDeniedBarrierIdsForViewer(
      actorCtx.ctx,
      actorCtx.actor.id,
      rawBarriers.map((b) => b.id),
    );
    const nonDeniedBarriers = rawBarriers.filter((b) => !deniedIds.has(b.id));

    const barrierViews = await buildBarrierViewsForViewer({
      ctx: actorCtx.ctx,
      actor: actorCtx.actor,
      people: actorCtx.people,
      teams: actorCtx.teams,
      rbacConfig: actorCtx.rbacConfig,
      tokenRoles: actorCtx.tokenRoles,
      barriers: nonDeniedBarriers,
      hasRestrictedMatterAccess: actorCtx.permSet.permissions.has(
        'matter:restricted:access',
      ),
    });

    const activeEmployees = actorCtx.people
      .filter((p) => p.isEmployee && !p.mergedIntoId && isWorkingAtFirm(p))
      .map((p) => ({
        id: p.id,
        displayName: personDisplayName(p),
        jobTitle: p.employment?.jobTitle ?? p.jobTitle ?? '',
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    const eligibleApprovers = actorCtx.people
      .filter((p) =>
        isEligibleApproverPerson(
          p,
          actorCtx.people,
          actorCtx.teams,
          actorCtx.tenantCfg,
          actorCtx.rbacConfig,
        ),
      )
      .map((p) => ({
        id: p.id,
        displayName: personDisplayName(p),
        jobTitle: p.employment?.jobTitle ?? p.jobTitle ?? '',
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    return {
      ok: true,
      barriers: barrierViews,
      activeEmployees,
      eligibleApprovers,
      canManage:
        actorCtx.permSet.permissions.has('barrier:manage') ||
        actorCtx.permSet.mfaPendingPermissions.has('barrier:manage'),
      mfaVerified: actorCtx.mfaVerified,
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Previews client-to-matter cascade counts and pre-filled team allow-list (`R897`)
 * without exposing restricted matter/enquiry/quote titles or IDs. Requires `barrier:manage` + MFA.
 */
export async function previewClientBarrierImpactRecord(
  input: {
    readonly targetType: 'person' | 'organisation';
    readonly targetIds: readonly string[];
    readonly excludeDenyPersonIds?: readonly string[];
  },
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<ClientBarrierImpactPreview | BarrierServiceFailure> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:manage')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You do not have permission (barrier:manage) to preview information barrier cascade impact.',
      );
    }
    if (
      actorCtx.permSet.mfaPendingPermissions.has('barrier:manage') ||
      !actorCtx.mfaVerified
    ) {
      return buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to preview information barrier cascade impact.',
      );
    }
    if (input.targetType !== 'person' && input.targetType !== 'organisation') {
      return failBarrierService(
        'BARRIER_TARGET_INVALID',
        'Client impact preview only supports "person" or "organisation" targets.',
        400,
      );
    }
    if (
      !Array.isArray(input.targetIds) ||
      input.targetIds.length === 0 ||
      input.targetIds.length > 50
    ) {
      return failBarrierService(
        'BARRIER_TARGET_INVALID',
        'Supply between 1 and 50 client IDs to preview cascade impact.',
        400,
      );
    }

    const cleanIds = Array.from(
      new Set(
        input.targetIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );
    if (cleanIds.length === 0 || cleanIds.length !== input.targetIds.length) {
      return failBarrierService(
        'BARRIER_TARGET_INVALID',
        'Every client target ID must be a non-empty string.',
        400,
      );
    }

    const repo = getInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    if (input.targetType === 'person') {
      assertNoEmployeePersonBarrierTargets(
        cleanIds.map((targetId) => ({ targetType: 'person' as const, targetId })),
        actorCtx.people,
      );
      const found = await partyRepo.listPeopleByIds<Person>(actorCtx.ctx, cleanIds);
      if (found.length !== cleanIds.length) {
        return failBarrierService(
          'BARRIER_TARGET_INVALID',
          'One or more person targets could not be found in this tenant.',
          404,
        );
      }
      const staffMarkedIds = await repo.listPersonIdsWithStaffOrLeaverMarker(
        actorCtx.ctx,
        cleanIds,
      );
      if (
        staffMarkedIds.length > 0 ||
        found.some((p) => p.isEmployee || Boolean(p.employment))
      ) {
        return failBarrierService(
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE,
          400,
        );
      }
    } else {
      const found = await partyRepo.listOrganisationsByIds<Organisation>(
        actorCtx.ctx,
        cleanIds,
      );
      if (found.length !== cleanIds.length) {
        return failBarrierService(
          'BARRIER_TARGET_INVALID',
          'One or more organisation targets could not be found in this tenant.',
          404,
        );
      }
    }

    const impact = await repo.withTenantReadTransaction(actorCtx.ctx, (tx) =>
      repo.previewClientCascadeImpactInTx(tx, actorCtx.ctx, {
        targetType: input.targetType,
        targetIds: cleanIds,
      }),
    );

    const denySet = new Set(
      (input.excludeDenyPersonIds ?? [])
        .map((id) => id?.trim())
        .filter((id): id is string => Boolean(id)),
    );
    const activeEmployeeIds = new Set(
      actorCtx.people
        .filter((p) => p.isEmployee && !p.mergedIntoId && isWorkingAtFirm(p))
        .map((p) => p.id),
    );
    const suggestSet = new Set<string>();
    for (const row of impact.matterTeamRows) {
      if (!row.isOpen || row.isStaffMatter || row.restrictedAccessUserIds.length > 0) {
        continue;
      }
      const candidates = [
        row.responsiblePartnerId,
        row.supervisingPartnerId,
        row.leadFeeEarnerId,
        ...row.teamMemberIds,
      ];
      for (const pid of candidates) {
        const cleanPid = pid?.trim() ?? '';
        if (cleanPid && activeEmployeeIds.has(cleanPid) && !denySet.has(cleanPid)) {
          suggestSet.add(cleanPid);
        }
      }
    }

    return {
      ok: true,
      targetType: input.targetType,
      targetIds: cleanIds,
      matterCount: impact.matterCount,
      enquiryCount: impact.enquiryCount,
      quoteCount: impact.quoteCount,
      suggestAllowPersonIds: Array.from(suggestSet).sort(),
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

async function resolveViewerHasRestrictedMatterAccessIfNeeded(
  ctx: TenantContext,
  viewerId: string,
  explicit?: boolean,
): Promise<boolean> {
  if (typeof explicit === 'boolean') return explicit;
  const cleanId = viewerId.trim();
  if (!cleanId) return false;
  const partyRepo = getPartyRepository();
  const hrRepo = getHrAndRbacRepository();
  const [viewer, staffPeople, teams, rbacCfg] = await Promise.all([
    partyRepo.getPersonById<Person>(ctx, cleanId, { includeRestricted: true }), // Reason: resolve viewer's employee/RBAC record for barrier target search authorisation.
    loadStaffPeople(ctx),
    hrRepo.listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  if (!viewer) return false;
  const activeSession = getActiveActorSession();
  const tokenRoles =
    activeSession?.personId === viewer.id
      ? activeSession.tokenRoles
      : ctx.actorRoles;
  return resolvePersonPermissionSet(viewer, {
    allPeople: staffPeople,
    teams,
    tokenRoles,
    tokenRolesActorId: viewer.id,
    config: { rbac: rbacCfg },
    context: ctx,
  }).permissions.has('matter:restricted:access');
}

/**
 * Splits a batch of person and/or organisation candidates into visible vs barrier-hidden IDs
 * for `R900` duplicate handling and strict picker filtering (`#29`, `#40`), checking both
 * direct target barriers and enquiry-origin restrictions (`createdFromEnquiryId`).
 */
export async function splitPartiesByBarrierVisibility(
  ctx: TenantContext,
  viewerId: string,
  input: {
    readonly people?: readonly Person[];
    readonly organisations?: readonly Organisation[];
    readonly hasRestrictedMatterAccess?: boolean;
  },
): Promise<{
  readonly visiblePeople: Person[];
  readonly visibleOrganisations: Organisation[];
  readonly hiddenPersonIds: Set<string>;
  readonly hiddenOrganisationIds: Set<string>;
  readonly hasRestrictedMatches: boolean;
}> {
  const peopleList = input.people ?? [];
  const orgList = input.organisations ?? [];
  const personIds = Array.from(new Set(peopleList.map((p) => p.id).filter(Boolean)));
  const orgIds = Array.from(new Set(orgList.map((o) => o.id).filter(Boolean)));
  if (personIds.length === 0 && orgIds.length === 0) {
    return {
      visiblePeople: [],
      visibleOrganisations: [],
      hiddenPersonIds: new Set(),
      hiddenOrganisationIds: new Set(),
      hasRestrictedMatches: false,
    };
  }
  const enqIds = Array.from(
    new Set(
      [...peopleList, ...orgList]
        .map((r) => (r as { createdFromEnquiryId?: string | null }).createdFromEnquiryId?.trim() ?? '')
        .filter(Boolean),
    ),
  );
  const barrierPromise = hydrateViewerBarrierContext(ctx, viewerId, {
    personIds,
    organisationIds: orgIds,
  });
  const hiddenEnqPromise =
    enqIds.length > 0
      ? resolveViewerHasRestrictedMatterAccessIfNeeded(
          ctx,
          viewerId,
          input.hasRestrictedMatterAccess,
        ).then((hasRestricted) =>
          getIntakeQuoteRepository().listHiddenEnquiryIds(ctx, viewerId, {
            ids: enqIds,
            hasRestrictedMatterAccess: hasRestricted,
          }),
        )
      : Promise.resolve([] as string[]);
  const [barrierCtx, hiddenEnqList] = await Promise.all([barrierPromise, hiddenEnqPromise]);
  const hiddenEnqSet = new Set(hiddenEnqList);

  const hiddenPersonIds = new Set<string>();
  const visiblePeople: Person[] = [];
  for (const p of peopleList) {
    const blockedByEnq = Boolean(p.createdFromEnquiryId && hiddenEnqSet.has(p.createdFromEnquiryId));
    if (!blockedByEnq && canPersonAccessBarrierTarget('person', p.id, viewerId, barrierCtx)) {
      visiblePeople.push(p);
    } else {
      hiddenPersonIds.add(p.id);
    }
  }
  const hiddenOrganisationIds = new Set<string>();
  const visibleOrganisations: Organisation[] = [];
  for (const o of orgList) {
    const createdFromEnq = (o as { createdFromEnquiryId?: string | null }).createdFromEnquiryId;
    const blockedByEnq = Boolean(createdFromEnq && hiddenEnqSet.has(createdFromEnq));
    if (!blockedByEnq && canPersonAccessBarrierTarget('organisation', o.id, viewerId, barrierCtx)) {
      visibleOrganisations.push(o);
    } else {
      hiddenOrganisationIds.add(o.id);
    }
  }
  return {
    visiblePeople,
    visibleOrganisations,
    hiddenPersonIds,
    hiddenOrganisationIds,
    hasRestrictedMatches: hiddenPersonIds.size > 0 || hiddenOrganisationIds.size > 0,
  };
}

/**
 * Strips barrier-restricted party IDs (both direct barriers and enquiry-origin restricted contacts)
 * from `possibleMatchIds` and `notDuplicateOf` on visible `Person` or `Organisation` records (`R900`).
 * Issues zero DB queries when neither array is populated and remains strictly target-scoped (`R889`).
 */
export async function sanitizePartyDuplicateRefsForViewer<
  T extends { possibleMatchIds: string[]; notDuplicateOf: string[] },
>(
  ctx: TenantContext,
  viewerId: string,
  recordType: 'person' | 'organisation',
  records: readonly T[],
  options?: { readonly hasRestrictedMatterAccess?: boolean },
): Promise<T[]> {
  if (records.length === 0) return [];
  const referencedIds = Array.from(
    new Set(
      records
        .flatMap((r) => [...(r.possibleMatchIds ?? []), ...(r.notDuplicateOf ?? [])])
        .map((id) => id?.trim() ?? '')
        .filter(Boolean),
    ),
  );
  if (referencedIds.length === 0) {
    return [...records];
  }
  const partyRepo = getPartyRepository();
  const [barrierCtx, refParties] = await Promise.all([
    hydrateViewerBarrierContext(
      ctx,
      viewerId,
      recordType === 'person'
        ? { personIds: referencedIds }
        : { organisationIds: referencedIds },
    ),
    recordType === 'person'
      ? partyRepo.listPeopleByIds<Person>(ctx, referencedIds, { includeRestricted: true }) // Reason: inspect `createdFromEnquiryId` cascade before masking duplicate refs for viewer.
      : partyRepo.listOrganisationsByIds<Organisation>(ctx, referencedIds, {
          includeRestricted: true, // Reason: inspect `createdFromEnquiryId` cascade before masking duplicate refs for viewer.
        }),
  ]);
  const enqIds = Array.from(
    new Set(
      refParties
        .map((r) => (r as { createdFromEnquiryId?: string | null }).createdFromEnquiryId?.trim() ?? '')
        .filter(Boolean),
    ),
  );
  const hiddenEnqSet =
    enqIds.length > 0
      ? new Set(
          await resolveViewerHasRestrictedMatterAccessIfNeeded(
            ctx,
            viewerId,
            options?.hasRestrictedMatterAccess,
          ).then((hasRestricted) =>
            getIntakeQuoteRepository().listHiddenEnquiryIds(ctx, viewerId, {
              ids: enqIds,
              hasRestrictedMatterAccess: hasRestricted,
            }),
          ),
        )
      : new Set<string>();
  const hiddenByEnqIds = new Set<string>(
    refParties
      .filter((r) => {
        const createdFromEnq = (r as { createdFromEnquiryId?: string | null }).createdFromEnquiryId;
        return Boolean(createdFromEnq && hiddenEnqSet.has(createdFromEnq));
      })
      .map((r) => r.id),
  );
  const isRefVisible = (id: string): boolean =>
    !hiddenByEnqIds.has(id) && canPersonAccessBarrierTarget(recordType, id, viewerId, barrierCtx);

  let anyChanged = false;
  const result = records.map((r) => {
    const nextPossible = (r.possibleMatchIds ?? []).filter(isRefVisible);
    const nextNotDup = (r.notDuplicateOf ?? []).filter(isRefVisible);
    const changed =
      nextPossible.length !== (r.possibleMatchIds?.length ?? 0) ||
      nextNotDup.length !== (r.notDuplicateOf?.length ?? 0);
    if (!changed) return r;
    anyChanged = true;
    return {
      ...r,
      possibleMatchIds: nextPossible,
      notDuplicateOf: nextNotDup,
    };
  });
  return anyChanged ? result : [...records];
}

/**
 * Filters barrier-restricted duplicate matches and sanitizes `possibleMatchIds` /
 * `notDuplicateOf` on surviving visible candidates for intake duplicate previews (`R900`).
 */
export async function filterAndSanitizeIntakeDuplicateMatches(params: {
  readonly ctx: TenantContext;
  readonly viewerId: string;
  readonly duplicatePeopleRaw: readonly DuplicateMatch<Person>[];
  readonly duplicateOrganisationsRaw: readonly DuplicateMatch<Organisation>[];
  readonly entityMatchesPeopleRaw: readonly IntakeEntityMatchPeopleEntry[];
  readonly entityMatchesOrgsRaw: readonly IntakeEntityMatchOrganisationEntry[];
}): Promise<{
  readonly duplicatePeople: DuplicateMatch<Person>[];
  readonly duplicateOrganisations: DuplicateMatch<Organisation>[];
  readonly entityMatches: {
    readonly people: IntakeEntityMatchPeopleEntry[];
    readonly organisations: IntakeEntityMatchOrganisationEntry[];
  };
  readonly hasRestrictedDuplicateMatch: boolean;
}> {
  const matchedDupPeopleToSplit = [
    ...params.duplicatePeopleRaw.map((m) => m.record),
    ...params.entityMatchesPeopleRaw.map((entry) => entry.person),
  ];
  const matchedDupOrgsToSplit = [
    ...params.duplicateOrganisationsRaw.map((m) => m.record),
    ...params.entityMatchesOrgsRaw.map((entry) => entry.organisation),
  ];
  const dupSplit =
    matchedDupPeopleToSplit.length > 0 || matchedDupOrgsToSplit.length > 0
      ? await splitPartiesByBarrierVisibility(params.ctx, params.viewerId, {
          people: matchedDupPeopleToSplit,
          organisations: matchedDupOrgsToSplit,
        })
      : {
          visiblePeople: [] as Person[],
          visibleOrganisations: [] as Organisation[],
          hiddenPersonIds: new Set<string>(),
          hiddenOrganisationIds: new Set<string>(),
          hasRestrictedMatches: false,
        };

  const visibleDupPeople = params.duplicatePeopleRaw.filter(
    (m) => !dupSplit.hiddenPersonIds.has(m.record.id),
  );
  const visibleDupOrgs = params.duplicateOrganisationsRaw.filter(
    (m) => !dupSplit.hiddenOrganisationIds.has(m.record.id),
  );
  const visibleEntityPeople = params.entityMatchesPeopleRaw.filter(
    (entry) => !dupSplit.hiddenPersonIds.has(entry.person.id),
  );
  const visibleEntityOrgs = params.entityMatchesOrgsRaw.filter(
    (entry) => !dupSplit.hiddenOrganisationIds.has(entry.organisation.id),
  );

  const [
    sanitizedDupPeopleRecs,
    sanitizedEntityPeopleRecs,
    sanitizedDupOrgRecs,
    sanitizedEntityOrgRecs,
  ] = await Promise.all([
    sanitizePartyDuplicateRefsForViewer(
      params.ctx,
      params.viewerId,
      'person',
      visibleDupPeople.map((m) => m.record),
    ),
    sanitizePartyDuplicateRefsForViewer(
      params.ctx,
      params.viewerId,
      'person',
      visibleEntityPeople.map((entry) => entry.person),
    ),
    sanitizePartyDuplicateRefsForViewer(
      params.ctx,
      params.viewerId,
      'organisation',
      visibleDupOrgs.map((m) => m.record),
    ),
    sanitizePartyDuplicateRefsForViewer(
      params.ctx,
      params.viewerId,
      'organisation',
      visibleEntityOrgs.map((entry) => entry.organisation),
    ),
  ]);

  return {
    duplicatePeople: visibleDupPeople.map((m, idx) => ({
      ...m,
      record: sanitizedDupPeopleRecs[idx]!,
    })),
    duplicateOrganisations: visibleDupOrgs.map((m, idx) => ({
      ...m,
      record: sanitizedDupOrgRecs[idx]!,
    })),
    entityMatches: {
      people: visibleEntityPeople.map((entry, idx) => ({
        ...entry,
        person: sanitizedEntityPeopleRecs[idx]!,
      })),
      organisations: visibleEntityOrgs.map((entry, idx) => ({
        ...entry,
        organisation: sanitizedEntityOrgRecs[idx]!,
      })),
    },
    hasRestrictedDuplicateMatch: dupSplit.hasRestrictedMatches,
  };
}

/**
 * Computes whether an actor holds `barrier:manage` with MFA verified (for merge repointing auth).
 */
export function canActorManageBarriersWithMfa(
  actor: Person | null,
  ctx: TenantContext,
  people: readonly Person[],
  teams: readonly Team[],
  rbacConfig: RbacConfiguration,
  tenantCfg?: TenantConfiguration,
  explicitMfaVerified?: boolean,
): boolean {
  if (!actor) return false;
  const activeSession = getActiveActorSession();
  const verifiedActorSession = activeSession?.verifiedSession as
    | VerifiedEntraSessionPayload
    | undefined;
  const effectiveTokenRoles =
    ctx.actorId === actor.id && ctx.actorRoles
      ? ctx.actorRoles
      : activeSession?.personId === actor.id
        ? activeSession.tokenRoles
        : undefined;
  const effectiveMfa =
    explicitMfaVerified !== undefined
      ? explicitMfaVerified === true
      : ctx.mfaVerified === true ||
        (activeSession?.personId === actor.id &&
          (activeSession.mfaVerified ?? verifiedActorSession?.mfaVerified ?? false) === true);
  if (!effectiveMfa) return false;
  const permSet = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: actor.id,
    mfaVerified: effectiveMfa,
    config: { ...(tenantCfg ?? getActiveTenantConfiguration()), rbac: rbacConfig },
    context: ctx,
  });
  return (
    permSet.permissions.has('barrier:manage') &&
    !permSet.mfaPendingPermissions.has('barrier:manage')
  );
}

/**
 * Triggers outbox sweeps, SharePoint permission recalculation, and calendar sync for
 * matters affected by a survivor party whose merged record carried active barrier targets.
 */
export async function runPostMergeBarrierSideEffects(
  ctx: TenantContext,
  actorId: string,
  recordType: 'person' | 'organisation',
  survivorId: string,
  options?: BarrierServiceCallOptions,
): Promise<void> {
  const repo = getInformationBarrierRepository();
  const activeBarriers = await repo.listActiveBarriersForTargets(
    ctx,
    recordType === 'person'
      ? { personIds: [survivorId] }
      : { organisationIds: [survivorId] },
  );
  if (activeBarriers.length === 0) return;

  const targetRef: InformationBarrierTargetRef = {
    targetType: recordType,
    targetId: survivorId,
  };
  const affectedMatterIds = await repo.withTenantTransaction(ctx, async (tx) => {
    const cascaded = await repo.resolveCascadedMatterIdsForClientsInTx(tx, ctx, [
      targetRef,
    ]);
    await repo.dropPendingBlockedInternalOutboxItemsInTx(
      tx,
      ctx,
      {
        matterIds: cascaded,
        ...(recordType === 'person'
          ? { personIds: [survivorId] }
          : { organisationIds: [survivorId] }),
      },
      actorId,
    );
    return cascaded;
  });

  if (affectedMatterIds.length > 0) {
    await triggerPostCommitBarrierSideEffects({
      ctx,
      actorId,
      affectedMatterIds,
      options,
    });
  }
}

/**
 * Builds an empty `ViewerBarrierContext` when zero matter IDs are in scope or no actor exists.
 */
export function createEmptyViewerBarrierContext(
  viewerId: string,
  tenantId = '',
): ViewerBarrierContext {
  return buildPerPersonBarrierContextLookup(tenantId, [], [])(viewerId);
}

/**
 * Builds a memoized per-person `ViewerBarrierContext` lookup over preloaded active barriers
 * for a bounded set of matter, person, organisation, and document IDs (used by schedulers and notification/task routing loops).
 */
export function buildPerPersonBarrierContextLookup(
  tenantId: string,
  activeBarriers:
    | ReadonlyMap<string, readonly InformationBarrierRecord[]>
    | readonly InformationBarrierRecord[],
  matterIds: readonly string[],
  extraTargets?: {
    readonly personIds?: readonly string[];
    readonly organisationIds?: readonly string[];
    readonly documentIds?: readonly string[];
    readonly extraBarriers?: readonly InformationBarrierRecord[];
  },
): (personId: string) => ViewerBarrierContext {
  const cleanMatterIds = Array.from(
    new Set(matterIds.map((id) => id.trim()).filter(Boolean)),
  );
  const cleanPersonIds = Array.from(
    new Set((extraTargets?.personIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const cleanOrgIds = Array.from(
    new Set(
      (extraTargets?.organisationIds ?? []).map((id) => id.trim()).filter(Boolean),
    ),
  );
  const cleanDocIds = Array.from(
    new Set(
      (extraTargets?.documentIds ?? []).map((id) => id.trim()).filter(Boolean),
    ),
  );
  const barriersByMatterId = new Map<string, InformationBarrierRecord[]>();
  const barriersByTargetKey = new Map<string, InformationBarrierRecord[]>();
  const addBarrierForKey = (key: string, barrier: InformationBarrierRecord) => {
    const bucket = barriersByTargetKey.get(key) ?? [];
    if (!bucket.some((b) => b.id === barrier.id)) {
      bucket.push(barrier);
    }
    barriersByTargetKey.set(key, bucket);
  };
  if (activeBarriers instanceof Map) {
    for (const [mId, list] of activeBarriers.entries()) {
      const cleanMId = mId.trim();
      if (cleanMId && list.length > 0) {
        barriersByMatterId.set(cleanMId, [...list]);
        for (const b of list) {
          addBarrierForKey(toBarrierTargetKey('matter', cleanMId), b);
          for (const target of b.targets) {
            if (target.targetType !== 'matter') {
              addBarrierForKey(
                toBarrierTargetKey(target.targetType, target.targetId.trim()),
                b,
              );
            }
          }
        }
      }
    }
  } else {
    for (const barrier of activeBarriers as readonly InformationBarrierRecord[]) {
      for (const target of barrier.targets) {
        const cleanTId = target.targetId.trim();
        if (!cleanTId) continue;
        addBarrierForKey(toBarrierTargetKey(target.targetType, cleanTId), barrier);
        if (target.targetType === 'matter') {
          const bucket = barriersByMatterId.get(cleanTId) ?? [];
          if (!bucket.some((b) => b.id === barrier.id)) {
            bucket.push(barrier);
          }
          barriersByMatterId.set(cleanTId, bucket);
        }
      }
    }
  }
  for (const barrier of extraTargets?.extraBarriers ?? []) {
    for (const target of barrier.targets) {
      const cleanTId = target.targetId.trim();
      if (!cleanTId) continue;
      addBarrierForKey(toBarrierTargetKey(target.targetType, cleanTId), barrier);
    }
  }
  const coveredTargetKeys = [
    ...cleanMatterIds.map((id) => toBarrierTargetKey('matter', id)),
    ...cleanPersonIds.map((id) => toBarrierTargetKey('person', id)),
    ...cleanOrgIds.map((id) => toBarrierTargetKey('organisation', id)),
    ...cleanDocIds.map((id) => toBarrierTargetKey('document', id)),
  ];

  const cache = new Map<string, ViewerBarrierContext>();
  return (personId: string): ViewerBarrierContext => {
    const cleanId = personId.trim();
    const existing = cache.get(cleanId);
    if (existing) {
      return existing;
    }
    const evaluations: ViewerTargetBarrierEvaluation[] = [];
    if (cleanId && coveredTargetKeys.length > 0) {
      for (const mId of cleanMatterIds) {
        const forMatter = barriersByMatterId.get(mId);
        if (forMatter && forMatter.length > 0) {
          evaluations.push(
            evaluateBarriersListForViewer('matter', mId, cleanId, forMatter),
          );
        }
      }
      for (const pId of cleanPersonIds) {
        const list = barriersByTargetKey.get(toBarrierTargetKey('person', pId));
        if (list && list.length > 0) {
          evaluations.push(
            evaluateBarriersListForViewer('person', pId, cleanId, list),
          );
        }
      }
      for (const oId of cleanOrgIds) {
        const list = barriersByTargetKey.get(toBarrierTargetKey('organisation', oId));
        if (list && list.length > 0) {
          evaluations.push(
            evaluateBarriersListForViewer('organisation', oId, cleanId, list),
          );
        }
      }
      for (const dId of cleanDocIds) {
        const list = barriersByTargetKey.get(toBarrierTargetKey('document', dId));
        if (list && list.length > 0) {
          evaluations.push(
            evaluateBarriersListForViewer('document', dId, cleanId, list),
          );
        }
      }
    }
    const built = createViewerBarrierContextInternal({
      tenantId,
      viewerId: cleanId,
      coveredTargetKeys,
      evaluations,
    });
    cache.set(cleanId, built);
    return built;
  };
}

/**
 * Loads active barriers once for bounded matter, person, organisation, and document IDs
 * (including Decision 5 client-to-matter cascades) and builds a memoized per-person lookup (`R894`).
 */
export async function loadActiveBarrierLookupForTargets(
  ctx: TenantContext,
  targets: BarrierTargetLookupInput,
  options?: { readonly tx?: TenantSqlClient },
): Promise<{
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly activeBarriersByMatterId: ReadonlyMap<
    string,
    readonly InformationBarrierRecord[]
  >;
  readonly activeBarrierMatterIds: ReadonlySet<string>;
  readonly getRecipientBarrierContext: (personId: string) => ViewerBarrierContext;
}> {
  const cleanMatterIds = Array.from(
    new Set((targets.matterIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const expandedPersonIds = new Set(
    (targets.personIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const expandedOrgIds = new Set(
    (targets.organisationIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const cleanDocIds = Array.from(
    new Set((targets.documentIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const repo = getInformationBarrierRepository();
  const tx = options?.tx;
  const [barriersMap, matterClientIds] =
    cleanMatterIds.length > 0
      ? await Promise.all([
          tx
            ? repo.listActiveBarriersForMatterIdsInTx(tx, ctx, cleanMatterIds)
            : repo.listActiveBarriersForMatterIds(ctx, cleanMatterIds),
          repo.listMatterClientIdsForBarrierTargets(ctx, cleanMatterIds),
        ])
      : [new Map<string, InformationBarrierRecord[]>(), [] as string[]];
  for (const clientId of matterClientIds) {
    expandedPersonIds.add(clientId);
    expandedOrgIds.add(clientId);
  }
  const cleanPersonIds = Array.from(expandedPersonIds);
  const cleanOrgIds = Array.from(expandedOrgIds);
  const nonMatterBarriers =
    cleanPersonIds.length > 0 || cleanOrgIds.length > 0 || cleanDocIds.length > 0
      ? tx
        ? await repo.listActiveBarriersForTargetsInTx(tx, ctx, {
            personIds: cleanPersonIds,
            organisationIds: cleanOrgIds,
            documentIds: cleanDocIds,
          })
        : await repo.listActiveBarriersForTargets(ctx, {
            personIds: cleanPersonIds,
            organisationIds: cleanOrgIds,
            documentIds: cleanDocIds,
          })
      : ([] as InformationBarrierRecord[]);
  const dedupedBarriers = new Map<string, InformationBarrierRecord>();
  const activeBarrierMatterIds = new Set<string>();
  for (const [mId, list] of barriersMap.entries()) {
    if (list.length > 0) {
      activeBarrierMatterIds.add(mId);
      for (const b of list) {
        if (!dedupedBarriers.has(b.id)) {
          dedupedBarriers.set(b.id, b);
        }
      }
    }
  }
  for (const b of nonMatterBarriers) {
    if (!dedupedBarriers.has(b.id)) {
      dedupedBarriers.set(b.id, b);
    }
  }
  return {
    activeBarriers: Array.from(dedupedBarriers.values()),
    activeBarriersByMatterId: barriersMap,
    activeBarrierMatterIds,
    getRecipientBarrierContext: buildPerPersonBarrierContextLookup(
      ctx.tenantId,
      barriersMap,
      cleanMatterIds,
      {
        personIds: cleanPersonIds,
        organisationIds: cleanOrgIds,
        documentIds: cleanDocIds,
        extraBarriers: nonMatterBarriers,
      },
    ),
  };
}

export function buildMatterBarrierLookup(
  tenantId: string,
  activeBarriers:
    | ReadonlyMap<string, readonly InformationBarrierRecord[]>
    | readonly InformationBarrierRecord[],
  matters: ReadonlyArray<{
    readonly id: string;
    readonly clientId?: string | null;
    readonly clientType?: 'person' | 'organisation' | null;
    readonly additionalClientIds?: readonly string[] | null;
  }>,
  extra?: {
    readonly personIds?: readonly string[];
    readonly organisationIds?: readonly string[];
    readonly documentIds?: readonly string[];
  },
): (personId: string) => ViewerBarrierContext {
  const keys = collectBarrierTargetKeysForRecords({
    matters,
    personIds: extra?.personIds,
    organisationIds: extra?.organisationIds,
    documentIds: extra?.documentIds,
  });
  return buildPerPersonBarrierContextLookup(tenantId, activeBarriers, keys.matterIds, {
    personIds: keys.personIds,
    organisationIds: keys.organisationIds,
    documentIds: keys.documentIds,
  });
}

/**
 * Loads active matter barriers once for a bounded set of matters (or matter IDs) and
 * builds a memoized per-person `ViewerBarrierContext` lookup covering matter + client keys.
 */
export async function loadActiveBarrierLookupForMatters(
  ctx: TenantContext,
  matterOrIdList: ReadonlyArray<
    | string
    | {
        readonly id: string;
        readonly clientId?: string | null;
        readonly clientType?: 'person' | 'organisation' | null;
        readonly additionalClientIds?: readonly string[] | null;
      }
  >,
  options?: { readonly tx?: TenantSqlClient },
): Promise<{
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly activeBarriersByMatterId: ReadonlyMap<
    string,
    readonly InformationBarrierRecord[]
  >;
  readonly activeBarrierMatterIds: ReadonlySet<string>;
  readonly getRecipientBarrierContext: (personId: string) => ViewerBarrierContext;
}> {
  const matterObjects: Array<{
    readonly id: string;
    readonly clientId?: string | null;
    readonly clientType?: 'person' | 'organisation' | null;
    readonly additionalClientIds?: readonly string[] | null;
  }> = [];
  const rawMatterIds: string[] = [];
  for (const item of matterOrIdList) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean) rawMatterIds.push(clean);
    } else if (item && typeof item === 'object' && item.id) {
      matterObjects.push(item);
    }
  }
  const targetKeys = collectBarrierTargetKeysForRecords({
    matters: matterObjects,
    matterIds: rawMatterIds,
  });
  return loadActiveBarrierLookupForTargets(ctx, targetKeys, options);
}

export function buildAuditRowKey(recordType: string, recordId: string): string {
  return `${recordType}::${recordId}`;
}

/**
 * Resolves hidden audit row keys across barriered/restricted matters, enquiries, quotes,
 * information barriers (Decision 7/8), and outbox items in batch (`#25` / `#36`).
 */
export async function resolveHiddenMatterLinkedAuditKeysInBatch(params: {
  ctx: TenantContext;
  viewer: Person;
  people: readonly Person[];
  teams: readonly Team[];
  rbacConfig: RbacConfiguration;
  effectiveTokenRoles: readonly string[] | undefined;
  permSet: ResolvedPermissionSet;
  hiddenMatterIds: ReadonlySet<string>;
  hiddenEnquiryIds: ReadonlySet<string>;
  hiddenQuoteIds: ReadonlySet<string>;
  rows: ReadonlyArray<{ recordType: string; recordId: string }>;
}): Promise<Set<string>> {
  const {
    ctx,
    viewer,
    people,
    teams,
    rbacConfig,
    effectiveTokenRoles,
    permSet,
    hiddenMatterIds,
    hiddenEnquiryIds,
    hiddenQuoteIds,
    rows,
  } = params;
  const hiddenKeys = new Set<string>();
  const canViewBarriers = permSet.permissions.has('barrier:view');
  const hasRestrictedAccess = permSet.permissions.has('matter:restricted:access');

  const uniqIds = (type: string): string[] =>
    Array.from(
      new Set(
        rows
          .filter((r) => r.recordType === type && r.recordId)
          .map((r) => r.recordId),
      ),
    );

  const barrierIds = uniqIds('information_barrier');
  if (barrierIds.length > 0) {
    if (!canViewBarriers) {
      for (const id of barrierIds) {
        hiddenKeys.add(buildAuditRowKey('information_barrier', id));
      }
    } else {
      const deniedSet =
        await getInformationBarrierRepository().listDeniedBarrierIdsForViewer(
          ctx,
          viewer.id,
          barrierIds,
        );
      for (const id of deniedSet) {
        hiddenKeys.add(buildAuditRowKey('information_barrier', id));
      }
    }
  }

  const personAuditIds = uniqIds('person');
  const orgAuditIds = uniqIds('organisation');
  const docAuditIds = uniqIds('document');
  const clientOverrideIds = uniqIds('client_rate_override');
  const registerIds = uniqIds('register_record');
  const chaseIds = uniqIds('communication_chase').filter(
    (id) => id !== 'FIRM-CHASING-JOB',
  );
  const moaReqIds = uniqIds('money_on_account_request');
  const moaRecIds = uniqIds('money_on_account_receipt');
  const overrideIds = uniqIds('matter_rate_override');
  const evidenceIds = uniqIds('evidence_artifact');
  const outboxIds = uniqIds('email_outbox');
  const outboxAttachmentIds = uniqIds('email_outbox_attachment');
  const teamsOutboxIds = uniqIds('teams_activity_outbox');
  const intakeCheckIds = uniqIds('intake_check');

  const registerRepo = getRegisterRepository();
  const chasingRepo = getChasingRepository();
  const moaRepo = getMoneyOnAccountRepository();
  const rateRepo = getRateOverrideRepository();
  const evidenceRepo = getEvidenceArtifactRepository();
  const outboxRepo = getOutboxRepository();
  const intakeCheckRepo = getIntakeCheckRepository();
  const docRepo = new TenantDocumentRepository();

  const attachmentOutboxIdByKey = new Map<string, string>();
  const neededOutboxIds = new Set<string>(outboxIds);
  for (const attId of outboxAttachmentIds) {
    const emailId = attId.split(':')[0]?.trim() || '';
    attachmentOutboxIdByKey.set(attId, emailId);
    if (emailId) neededOutboxIds.add(emailId);
  }

  const [
    visibleDocsForAudit,
    clientOverrideRecs,
    registerRecs,
    chaseRecs,
    moaReqRecs,
    moaRecRecs,
    overrideRecs,
    evidenceRecs,
    outboxRecs,
    teamsOutboxRecs,
    intakeCheckRecs,
  ] = await Promise.all([
    docAuditIds.length > 0
      ? docRepo.listDocumentsByIds(ctx, docAuditIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess: hasRestrictedAccess,
        })
      : Promise.resolve([] as GeneratedDocumentRecord[]),
    Promise.all(
      clientOverrideIds.map((id) => rateRepo.getClientRateOverrideById(ctx, id)),
    ),
    Promise.all(registerIds.map((id) => registerRepo.getRegisterRecordById(ctx, id))),
    Promise.all(chaseIds.map((id) => chasingRepo.getChaseById(ctx, id))),
    Promise.all(moaReqIds.map((id) => moaRepo.getRequestById(ctx, id))),
    Promise.all(moaRecIds.map((id) => moaRepo.getReceiptById(ctx, id))),
    Promise.all(
      overrideIds.map((id) => rateRepo.getMatterRateOverrideById(ctx, id)),
    ),
    Promise.all(evidenceIds.map((id) => evidenceRepo.getArtifactById(ctx, id))),
    Promise.all(
      Array.from(neededOutboxIds).map((id) =>
        outboxRepo.getOutboxRecordById(ctx, id),
      ),
    ),
    Promise.all(teamsOutboxIds.map((id) => outboxRepo.getTeamsOutboxRecordById(ctx, id))),
    Promise.all(
      intakeCheckIds.map((id) => intakeCheckRepo.getCheckById(ctx, id)),
    ),
  ]);
  const visibleDocIdSet = new Set(visibleDocsForAudit.map((d) => d.id));
  for (const dId of docAuditIds) {
    if (!visibleDocIdSet.has(dId)) {
      hiddenKeys.add(buildAuditRowKey('document', dId));
    }
  }

  const moaChaseRequestIds = chaseRecs
    .filter((c) => c?.entityKind === 'money_on_account' && !c.matterId && c.entityId)
    .map((c) => c!.entityId);
  const extraMoaReqs =
    moaChaseRequestIds.length > 0
      ? await Promise.all(moaChaseRequestIds.map((id) => moaRepo.getRequestById(ctx, id)))
      : [];
  const moaReqById = new Map<string, { matterId?: string | null }>();
  for (const r of [...moaReqRecs, ...extraMoaReqs]) {
    if (r?.id) moaReqById.set(r.id, r);
  }

  const outboxById = new Map<string, (typeof outboxRecs)[number]>();
  for (const r of outboxRecs) {
    if (r?.id) outboxById.set(r.id, r);
  }

  type RecordLinks = {
    key: string;
    matterIds: string[];
    enquiryIds: string[];
    quoteIds: string[];
    personIds: string[];
    organisationIds: string[];
  };
  const evaluated: RecordLinks[] = [];

  personAuditIds.forEach((id) => {
    evaluated.push({
      key: buildAuditRowKey('person', id),
      matterIds: [],
      enquiryIds: [],
      quoteIds: [],
      personIds: [id],
      organisationIds: [],
    });
  });

  orgAuditIds.forEach((id) => {
    evaluated.push({
      key: buildAuditRowKey('organisation', id),
      matterIds: [],
      enquiryIds: [],
      quoteIds: [],
      personIds: [],
      organisationIds: [id],
    });
  });

  clientOverrideIds.forEach((id, idx) => {
    const ov = clientOverrideRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('client_rate_override', id),
      matterIds: [],
      enquiryIds: [],
      quoteIds: [],
      personIds: ov?.clientType === 'person' && ov.clientId ? [ov.clientId] : [],
      organisationIds:
        ov?.clientType === 'organisation' && ov.clientId ? [ov.clientId] : [],
    });
  });

  registerIds.forEach((id, idx) => {
    const rec = registerRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('register_record', id),
      matterIds: rec?.matterId ? [rec.matterId] : [],
      enquiryIds: rec?.enquiryId ? [rec.enquiryId] : [],
      quoteIds: [],
      personIds: rec?.personId ? [rec.personId] : [],
      organisationIds: rec?.organisationId ? [rec.organisationId] : [],
    });
  });

  chaseIds.forEach((id, idx) => {
    const c = chaseRecs[idx];
    const matterIds: string[] = [];
    const quoteIds: string[] = [];
    if (c?.matterId) matterIds.push(c.matterId);
    if (c?.entityKind === 'engagement_letter' && c.entityId) {
      matterIds.push(c.entityId);
    } else if (c?.entityKind === 'money_on_account' && c.entityId) {
      const req = moaReqById.get(c.entityId);
      if (req?.matterId) matterIds.push(req.matterId);
    } else if (c?.entityKind === 'quote' && (c.quoteId || c.entityId)) {
      quoteIds.push((c.quoteId || c.entityId)!);
    }
    evaluated.push({
      key: buildAuditRowKey('communication_chase', id),
      matterIds,
      enquiryIds: [],
      quoteIds,
      personIds: [],
      organisationIds: [],
    });
  });

  moaReqIds.forEach((id, idx) => {
    const req = moaReqRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('money_on_account_request', id),
      matterIds: req?.matterId ? [req.matterId] : [],
      enquiryIds: [],
      quoteIds: req?.quoteId ? [req.quoteId] : [],
      personIds: [],
      organisationIds: [],
    });
  });

  moaRecIds.forEach((id, idx) => {
    const rec = moaRecRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('money_on_account_receipt', id),
      matterIds: rec?.matterId ? [rec.matterId] : [],
      enquiryIds: [],
      quoteIds: [],
      personIds: [],
      organisationIds: [],
    });
  });

  overrideIds.forEach((id, idx) => {
    const ov = overrideRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('matter_rate_override', id),
      matterIds: ov?.matterId ? [ov.matterId] : [],
      enquiryIds: [],
      quoteIds: [],
      personIds: [],
      organisationIds: [],
    });
  });

  evidenceIds.forEach((id, idx) => {
    const art = evidenceRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('evidence_artifact', id),
      matterIds: art?.subjectType === 'matter' && art.subjectId ? [art.subjectId] : [],
      enquiryIds: art?.subjectType === 'enquiry' && art.subjectId ? [art.subjectId] : [],
      quoteIds: [],
      personIds: art?.subjectType === 'person' && art.subjectId ? [art.subjectId] : [],
      organisationIds:
        art?.subjectType === 'organisation' && art.subjectId ? [art.subjectId] : [],
    });
  });

  const pushOutboxEval = (
    auditKey: string,
    o: (typeof outboxRecs)[number] | null | undefined,
  ) => {
    if (!o) {
      evaluated.push({
        key: auditKey,
        matterIds: [],
        enquiryIds: [],
        quoteIds: [],
        personIds: [],
        organisationIds: [],
      });
      return;
    }
    evaluated.push({
      key: auditKey,
      matterIds: Array.from(
        new Set([
          ...(o.matterId ? [o.matterId] : []),
          ...((o as { relatedMatterIds?: readonly string[] }).relatedMatterIds ?? []),
        ]),
      ),
      enquiryIds: o.enquiryId ? [o.enquiryId] : [],
      quoteIds: o.quoteId ? [o.quoteId] : [],
      personIds: (o as { targetPersonId?: string | null }).targetPersonId
        ? [(o as { targetPersonId: string }).targetPersonId]
        : [],
      organisationIds: (o as { targetOrganisationId?: string | null })
        .targetOrganisationId
        ? [(o as { targetOrganisationId: string }).targetOrganisationId]
        : [],
    });
  };
  for (const id of outboxIds) {
    pushOutboxEval(buildAuditRowKey('email_outbox', id), outboxById.get(id));
  }
  for (const attId of outboxAttachmentIds) {
    const emailId = attachmentOutboxIdByKey.get(attId) ?? '';
    pushOutboxEval(
      buildAuditRowKey('email_outbox_attachment', attId),
      emailId ? outboxById.get(emailId) : null,
    );
  }

  teamsOutboxIds.forEach((id, idx) => {
    const t = teamsOutboxRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('teams_activity_outbox', id),
      matterIds: t?.matterId ? [t.matterId] : [],
      enquiryIds: t?.enquiryId ? [t.enquiryId] : [],
      quoteIds: t?.quoteId ? [t.quoteId] : [],
      personIds: (t as { targetPersonId?: string | null } | null)?.targetPersonId
        ? [(t as { targetPersonId: string }).targetPersonId]
        : [],
      organisationIds: (
        t as { targetOrganisationId?: string | null } | null
      )?.targetOrganisationId
        ? [(t as { targetOrganisationId: string }).targetOrganisationId]
        : [],
    });
  });

  intakeCheckIds.forEach((id, idx) => {
    const ic = intakeCheckRecs[idx];
    evaluated.push({
      key: buildAuditRowKey('intake_check', id),
      matterIds: ic?.subjectType === 'matter' && ic.subjectId ? [ic.subjectId] : [],
      enquiryIds: [],
      quoteIds: ic?.subjectType === 'quote' && ic.subjectId ? [ic.subjectId] : [],
      personIds:
        (ic?.subjectType as string) === 'person' && ic?.subjectId
          ? [ic.subjectId]
          : [],
      organisationIds:
        (ic?.subjectType as string) === 'organisation' && ic?.subjectId
          ? [ic.subjectId]
          : [],
    });
  });

  const allMatterIds = Array.from(
    new Set(evaluated.flatMap((e) => e.matterIds).filter(Boolean)),
  );
  const allPersonIds = Array.from(
    new Set(evaluated.flatMap((e) => e.personIds).filter(Boolean)),
  );
  const allOrgIds = Array.from(
    new Set(evaluated.flatMap((e) => e.organisationIds).filter(Boolean)),
  );
  const needDirectMatterCheck = allMatterIds.filter((id) => !hiddenMatterIds.has(id));
  const loadedMatters =
    needDirectMatterCheck.length > 0
      ? await getMatterRepository().listMattersByIds<Matter>(
          ctx,
          needDirectMatterCheck,
          {
            // Reason: Evaluate record-level matter/client barrier & staff-matter checks against the loaded matter fields.
            includeRestricted: true,
          },
        )
      : [];
  const barrierCtx =
    loadedMatters.length > 0 || allPersonIds.length > 0 || allOrgIds.length > 0
      ? await hydrateViewerBarrierContextForRecords(ctx, viewer.id, {
          matters: loadedMatters,
          matterIds: needDirectMatterCheck,
          personIds: allPersonIds,
          organisationIds: allOrgIds,
        })
      : null;
  const matterById = new Map(loadedMatters.map((m) => [m.id, m]));

  const intakeRepo = getIntakeQuoteRepository();
  const extraHiddenQuoteIds = new Set(hiddenQuoteIds);
  const extraHiddenEnquiryIds = new Set(hiddenEnquiryIds);
  for (const e of evaluated) {
    for (const qId of e.quoteIds) {
      if (!extraHiddenQuoteIds.has(qId)) {
        const qHidden = await intakeRepo.isQuoteHiddenFromViewer(
          ctx,
          qId,
          viewer.id,
          { hasRestrictedMatterAccess: hasRestrictedAccess },
        );
        if (qHidden) extraHiddenQuoteIds.add(qId);
      }
    }
    for (const enqId of e.enquiryIds) {
      if (!extraHiddenEnquiryIds.has(enqId)) {
        const eHidden = await intakeRepo.isEnquiryHiddenFromViewer(
          ctx,
          enqId,
          viewer.id,
          { hasRestrictedMatterAccess: hasRestrictedAccess },
        );
        if (eHidden) extraHiddenEnquiryIds.add(enqId);
      }
    }
  }

  for (const e of evaluated) {
    const blockedByMatter = e.matterIds.some((mId) => {
      if (hiddenMatterIds.has(mId)) return true;
      const m = matterById.get(mId);
      if (!m || !barrierCtx) return true;
      return !canPersonAccessMatter(
        m,
        viewer.id,
        viewer,
        {
          allPeople: people,
          teams,
          tokenRoles: effectiveTokenRoles,
          tokenRolesActorId: viewer.id,
          config: { rbac: rbacConfig },
        },
        barrierCtx,
      );
    });
    const blockedByQuote = e.quoteIds.some((qId) => extraHiddenQuoteIds.has(qId));
    const blockedByEnquiry = e.enquiryIds.some((enqId) =>
      extraHiddenEnquiryIds.has(enqId),
    );
    const blockedByPerson = e.personIds.some(
      (pId) =>
        !barrierCtx ||
        !canPersonAccessBarrierTarget('person', pId, viewer.id, barrierCtx),
    );
    const blockedByOrganisation = e.organisationIds.some(
      (oId) =>
        !barrierCtx ||
        !canPersonAccessBarrierTarget('organisation', oId, viewer.id, barrierCtx),
    );
    if (
      blockedByMatter ||
      blockedByQuote ||
      blockedByEnquiry ||
      blockedByPerson ||
      blockedByOrganisation
    ) {
      hiddenKeys.add(e.key);
    }
  }

  return hiddenKeys;
}

export function redactRestrictedAuditEntryForViewer(
  entry: AuditEntry,
  matters: readonly Matter[],
  canViewMatter: (matter: Matter) => boolean,
): AuditEntry {
  if (entry.recordType !== 'person') return entry;
  const isConflictOnHire =
    entry.field?.startsWith('Conflict check on hire') ||
    (entry.snapshot &&
      typeof entry.snapshot === 'object' &&
      (entry.snapshot as { kind?: unknown }).kind === 'conflict_check_on_hire');
  if (!isConflictOnHire) return entry;

  const matterById = new Map(matters.map((m) => [m.id, m]));
  const hiddenMatters = matters.filter((m) => !canViewMatter(m));
  const sanitizeString = (val: string | null): string | null => {
    if (!val) return val;
    let out = val;
    for (const hm of hiddenMatters) {
      if (hm.matterNumber && out.includes(hm.matterNumber)) {
        out = out.split(hm.matterNumber).join('[restricted matter redacted]');
      }
      if (hm.id && out.includes(hm.id)) {
        out = out.split(hm.id).join('[restricted matter redacted]');
      }
      if (hm.title && out.includes(hm.title)) {
        out = out.split(hm.title).join('[restricted matter redacted]');
      }
    }
    return out;
  };

  let nextNewValue = sanitizeString(entry.newValue);
  let nextSnapshot = entry.snapshot;
  if (
    entry.snapshot &&
    typeof entry.snapshot === 'object' &&
    (entry.snapshot as { kind?: unknown }).kind === 'conflict_check_on_hire'
  ) {
    const snapObj = entry.snapshot as {
      kind?: string;
      openMatterIds?: unknown;
    };
    const rawIds = Array.isArray(snapObj.openMatterIds)
      ? snapObj.openMatterIds.filter((id): id is string => typeof id === 'string')
      : [];
    const visibleMatters = rawIds
      .map((id) => matterById.get(id))
      .filter((m): m is Matter => Boolean(m && canViewMatter(m)));
    const hiddenCount = rawIds.length - visibleMatters.length;
    if (hiddenCount > 0) {
      const summaryParts = [
        ...visibleMatters.map((m) => m.matterNumber),
        `${hiddenCount} restricted matter(s) redacted`,
      ];
      nextNewValue =
        visibleMatters.length > 0
          ? `Person is a party on ${rawIds.length} open matter(s) (${summaryParts.join(', ')}). Flagged to Risk & Compliance to consider an information barrier.`
          : `Person is a party on ${hiddenCount} restricted open matter(s) (details hidden under ethical wall / staff-matter restriction). Flagged to Risk & Compliance to consider an information barrier.`;
      nextSnapshot = {
        kind: 'conflict_check_on_hire',
        openMatterIds: visibleMatters.map((m) => m.id),
      };
    } else if (rawIds.length > 0) {
      const refs = rawIds
        .map((id) => matterById.get(id)?.matterNumber ?? id)
        .join(', ');
      nextNewValue = `Person is a party on ${rawIds.length} open matter(s) (${refs}). Flagged to Risk & Compliance to consider an information barrier.`;
    }
  }

  return {
    ...entry,
    oldValue: sanitizeString(entry.oldValue),
    newValue: nextNewValue,
    ...(nextSnapshot !== undefined ? { snapshot: nextSnapshot } : {}),
  };
}

export function mapFirmAuditRecordToAuditEntry(rec: FirmAuditEntryRecord): AuditEntry {
  return {
    id: rec.id,
    recordType: rec.recordType as AuditEntry['recordType'],
    recordId: rec.recordId,
    action: rec.action as AuditEntry['action'],
    field: rec.field,
    oldValue: rec.oldValue,
    newValue: rec.newValue,
    byId: rec.byId,
    at: rec.at,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    ...(rec.snapshot !== undefined ? { snapshot: rec.snapshot } : {}),
  };
}

/**
 * Record-scoped audit query for profile pages (R413), hitting idx_audit_entries_tenant_record
 * and enforcing restricted-matter, task/enquiry/quote visibility, and HR payroll/sensitive permissions.
 */
export async function listAuditEntriesForRecord(
  recordType: AuditEntry['recordType'],
  recordId: string,
  viewerId: string,
  options?: { limit?: number; tokenRoles?: readonly string[] },
): Promise<AuditEntry[]> {
  let ctx: TenantContext;
  try {
    ctx = resolveDefaultServiceTenantContext(null, viewerId);
  } catch {
    return [];
  }
  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const taskRepo = getTaskWorkflowRepository();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const viewer = people.find(
    (p) => p.id === viewerId && !p.mergedIntoId,
  );
  if (!viewer) {
    return [];
  }
  const activeSession = getActiveActorSession();
  const effectiveTokenRoles =
    options?.tokenRoles ??
    (activeSession?.personId === viewer.id ? activeSession.tokenRoles : undefined);
  const permSet = resolvePersonPermissionSet(viewer, {
    allPeople: people,
    teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: viewer.id,
    config: { ...getActiveTenantConfiguration(), rbac: rbacConfig },
    context: ctx,
    mfaVerified: ctx.mfaVerified,
  });
  const hasRestrictedAccess = permSet.permissions.has('matter:restricted:access');

  if (recordType === 'matter') {
    const [[m], matterBarrierCtx] = await Promise.all([
      matterRepo.listMattersByIds<Matter>(ctx, [recordId], {
        includeRestricted: true,
      }),
      hydrateViewerBarrierContext(ctx, viewer.id, [recordId]),
    ]);
    if (
      !m ||
      !canPersonAccessMatter(
        m,
        viewer.id,
        viewer,
        {
          allPeople: people,
          teams,
          tokenRoles: effectiveTokenRoles,
          tokenRolesActorId: viewer.id,
          config: { rbac: rbacConfig },
        },
        matterBarrierCtx,
      )
    ) {
      return [];
    }
  } else if (recordType === 'enquiry') {
    const e = await intakeRepo.getEnquiryById<Enquiry>(ctx, recordId, {
      viewerId: viewer.id,
      hasRestrictedMatterAccess: hasRestrictedAccess,
    });
    if (!e) {
      return [];
    }
  } else if (recordType === 'quote') {
    const q = await intakeRepo.getQuoteByIdOrReference<Quote>(ctx, recordId, {
      viewerId: viewer.id,
      hasRestrictedMatterAccess: hasRestrictedAccess,
    });
    if (!q) {
      return [];
    }
  } else if (recordType === 'task') {
    const t = await taskRepo.getTaskById<Task>(ctx, recordId, {
      viewerId: viewer.id,
      hasRestrictedMatterAccess: hasRestrictedAccess,
    });
    if (!t) {
      return [];
    }
    const candidateKdIds = Array.from(
      new Set(
        [
          t.linkedKeyDateId,
          ...t.linkedRecords
            .filter((lr) => (lr as { recordType: string }).recordType === 'key_date')
            .map((lr) => lr.recordId),
        ]
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    );
    if (candidateKdIds.length > 0) {
      const hiddenKdIds =
        await getKeyDateRepository().listHiddenKeyDateIdsForViewerByIds(
          ctx,
          candidateKdIds,
          viewer.id,
          { hasRestrictedMatterAccess: hasRestrictedAccess },
        );
      if (hiddenKdIds.size > 0) {
        return [];
      }
    }
  } else if (recordType === 'key_date') {
    const isHiddenKd =
      await getKeyDateRepository().isKeyDateAuditRecordHiddenForViewer(
        ctx,
        recordId,
        viewer.id,
        { hasRestrictedMatterAccess: hasRestrictedAccess },
      );
    if (isHiddenKd) {
      return [];
    }
  } else if (recordType === 'person') {
    const p = await getPartyRepository().getPersonById<Person>(ctx, recordId, {
      viewerId: viewer.id,
    });
    if (!p) {
      return [];
    }
  } else if (recordType === 'organisation') {
    const o = await getPartyRepository().getOrganisationById<Organisation>(
      ctx,
      recordId,
      { viewerId: viewer.id },
    );
    if (!o) {
      return [];
    }
  } else if ((recordType as string) === 'document') {
    const d = await new TenantDocumentRepository().getDocumentById(
      ctx,
      recordId,
      {
        viewerId: viewer.id,
        hasRestrictedMatterAccess: hasRestrictedAccess,
      },
    );
    if (!d) {
      return [];
    }
  } else if (recordType === 'employee_payroll') {
    if (!hasEmployeePermission(viewer, 'employee:payroll', people, teams, { config: { rbac: rbacConfig } })) {
      return [];
    }
  } else if (recordType === 'employee_sensitive') {
    if (!hasEmployeePermission(viewer, 'employee:sensitive', people, teams, { config: { rbac: rbacConfig } })) {
      return [];
    }
  } else {
    const hiddenKeys = await resolveHiddenMatterLinkedAuditKeysInBatch({
      ctx,
      viewer,
      people,
      teams,
      rbacConfig,
      effectiveTokenRoles,
      permSet,
      hiddenMatterIds: new Set(),
      hiddenEnquiryIds: new Set(),
      hiddenQuoteIds: new Set(),
      rows: [{ recordType, recordId }],
    });
    if (hiddenKeys.has(buildAuditRowKey(recordType, recordId))) {
      return [];
    }
  }

  const rows = await getAuditRepository().listAuditEntriesForRecord(
    ctx,
    recordType,
    recordId,
    { limit: options?.limit ?? 200 },
  );
  const openMatterIds = Array.from(
    new Set(
      rows.flatMap((row) => {
        const snap = row.snapshot as { kind?: unknown; openMatterIds?: unknown } | undefined;
        return snap?.kind === 'conflict_check_on_hire' && Array.isArray(snap.openMatterIds)
          ? snap.openMatterIds.filter((id): id is string => typeof id === 'string')
          : [];
      }),
    ),
  );
  const [referencedMatters, openMatterBarrierCtx] =
    openMatterIds.length > 0
      ? await Promise.all([
          matterRepo.listMattersByIds<Matter>(ctx, openMatterIds, {
            includeRestricted: true,
          }),
          hydrateViewerBarrierContext(ctx, viewer.id, openMatterIds),
        ])
      : [[] as Matter[], await hydrateViewerBarrierContext(ctx, viewer.id, [])];
  const canViewReferencedMatter = (m: Matter): boolean =>
    canPersonAccessMatter(
      m,
      viewer.id,
      viewer,
      {
        allPeople: people,
        teams,
        tokenRoles: effectiveTokenRoles,
        tokenRolesActorId: viewer.id,
        config: { rbac: rbacConfig },
      },
      openMatterBarrierCtx,
    );
  return rows.map((row) =>
    redactRestrictedAuditEntryForViewer(
      mapFirmAuditRecordToAuditEntry(row),
      referencedMatters,
      canViewReferencedMatter,
    ),
  );
}

/**
 * Paginated firm-wide audit query for Admin (R413, R451, R452, R457), hitting idx_audit_entries_tenant_seq,
 * enforcing admin:access, and filling each page with visible entries after redacting restricted matters,
 * hidden tasks/enquiries/quotes/key-dates, and unpermitted HR audit rows.
 */
export async function listFirmAuditEntriesPage(
  viewerId: string,
  options?: {
    limit?: number;
    beforeSeq?: number;
    tokenRoles?: readonly string[];
  },
): Promise<
  { entries: AuditEntry[]; nextBeforeSeq: number | null } & Partial<ActionDenied>
> {
  let ctx: TenantContext;
  try {
    ctx = resolveDefaultServiceTenantContext(null, viewerId);
  } catch {
    return {
      ...buildActionDenied(
        'FORBIDDEN',
        'You need "admin:access" permission to view the firm audit log.',
      ),
      entries: [],
      nextBeforeSeq: null,
    };
  }
  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const taskRepo = getTaskWorkflowRepository();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const viewer = people.find(
    (p) => p.id === viewerId && !p.mergedIntoId,
  );
  const activeSession = getActiveActorSession();
  const effectiveTokenRoles =
    options?.tokenRoles ??
    (viewer && activeSession?.personId === viewer.id
      ? activeSession.tokenRoles
      : undefined);
  const permSet = resolvePersonPermissionSet(viewer ?? null, {
    allPeople: people,
    teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: viewer?.id,
    config: { ...getActiveTenantConfiguration(), rbac: rbacConfig },
    context: ctx,
    mfaVerified: ctx.mfaVerified,
  });
  if (!viewer || !permSet.permissions.has('admin:access')) {
    return {
      ...buildActionDenied(
        'FORBIDDEN',
        'You need "admin:access" permission to view the firm audit log.',
      ),
      entries: [],
      nextBeforeSeq: null,
    };
  }
  if (permSet.mfaPendingPermissions.has('admin:access')) {
    return {
      ...buildActionDenied(
        'MFA_REQUIRED',
        'Multi-factor authentication (MFA) is required to view the firm audit log.',
      ),
      entries: [],
      nextBeforeSeq: null,
    };
  }

  const hasRestrictedAccess = permSet.permissions.has('matter:restricted:access');
  const [
    hiddenMatterIdList,
    hiddenEnquiryIdList,
    hiddenQuoteIdList,
    hiddenTaskIdList,
  ] = await Promise.all([
    matterRepo.listHiddenRestrictedMatterIds(ctx, viewer.id, {
      hasRestrictedMatterAccess: hasRestrictedAccess,
    }),
    intakeRepo.listHiddenEnquiryIds(ctx, viewer.id, {
      hasRestrictedMatterAccess: hasRestrictedAccess,
    }),
    intakeRepo.listHiddenQuoteIds(ctx, viewer.id, {
      hasRestrictedMatterAccess: hasRestrictedAccess,
    }),
    taskRepo.listHiddenTaskIds(ctx, viewer.id, {
      hasRestrictedMatterAccess: hasRestrictedAccess,
    }),
  ]);
  const hiddenMatterIds = new Set(hiddenMatterIdList);
  const hiddenEnquiryIds = new Set(hiddenEnquiryIdList);
  const hiddenQuoteIds = new Set(hiddenQuoteIdList);
  const hiddenTaskIds = new Set(hiddenTaskIdList);
  const hiddenKeyDateIds =
    await getKeyDateRepository().listHiddenKeyDateIdsForMattersAndEnquiries(
      ctx,
      { hiddenMatterIds, hiddenEnquiryIds },
    );
  const canPayroll = hasEmployeePermission(
    viewer,
    'employee:payroll',
    people,
    teams,
    { config: { rbac: rbacConfig } },
  );
  const canSensitive = hasEmployeePermission(
    viewer,
    'employee:sensitive',
    people,
    teams,
    { config: { rbac: rbacConfig } },
  );

  const isVisibleBaseAuditRow = (
    a: FirmAuditEntryRecord,
    pageHiddenLinkedKeys: ReadonlySet<string>,
  ): boolean => {
    if (a.recordType === 'matter' && hiddenMatterIds.has(a.recordId)) {
      return false;
    }
    if (a.recordType === 'task' && hiddenTaskIds.has(a.recordId)) {
      return false;
    }
    if (a.recordType === 'enquiry' && hiddenEnquiryIds.has(a.recordId)) {
      return false;
    }
    if (a.recordType === 'quote' && hiddenQuoteIds.has(a.recordId)) {
      return false;
    }
    if (a.recordType === 'key_date') {
      if (hiddenKeyDateIds.has(a.recordId)) return false;
      const prefix = a.recordId.split(':')[0];
      if (prefix && (hiddenMatterIds.has(prefix) || hiddenEnquiryIds.has(prefix))) return false;
    }
    if (a.recordType === 'employee_payroll' && !canPayroll) {
      return false;
    }
    if (a.recordType === 'employee_sensitive' && !canSensitive) {
      return false;
    }
    if (pageHiddenLinkedKeys.has(buildAuditRowKey(a.recordType, a.recordId))) {
      return false;
    }
    return true;
  };

  const resolvedHiddenKeyCache = new Map<string, boolean>();
  const targetLimit = Math.min(
    2000,
    Math.max(1, Math.floor(options?.limit ?? 250)),
  );
  const collected: FirmAuditEntryRecord[] = [];
  let cursor = options?.beforeSeq;
  let hasMoreAfterCollected = false;

  while (collected.length < targetLimit) {
    const page = await getAuditRepository().listFirmAuditEntriesPage(ctx, {
      limit: Math.max(targetLimit, 250),
      beforeSeq: cursor,
    });
    if (page.entries.length === 0) {
      hasMoreAfterCollected = false;
      break;
    }

    const uncachedLinkedRows = page.entries.filter(
      (a) =>
        !resolvedHiddenKeyCache.has(buildAuditRowKey(a.recordType, a.recordId)),
    );
    const newlyHiddenKeys =
      uncachedLinkedRows.length > 0
        ? await resolveHiddenMatterLinkedAuditKeysInBatch({
            ctx,
            viewer,
            people,
            teams,
            rbacConfig,
            effectiveTokenRoles,
            permSet,
            hiddenMatterIds,
            hiddenEnquiryIds,
            hiddenQuoteIds,
            rows: uncachedLinkedRows,
          })
        : new Set<string>();
    for (const r of uncachedLinkedRows) {
      const k = buildAuditRowKey(r.recordType, r.recordId);
      resolvedHiddenKeyCache.set(k, newlyHiddenKeys.has(k));
    }
    const pageHiddenLinkedKeys = new Set<string>();
    for (const r of page.entries) {
      const k = buildAuditRowKey(r.recordType, r.recordId);
      if (resolvedHiddenKeyCache.get(k)) pageHiddenLinkedKeys.add(k);
    }

    let stoppedMidBatch = false;
    for (let i = 0; i < page.entries.length; i++) {
      const a = page.entries[i]!;
      if (!isVisibleBaseAuditRow(a, pageHiddenLinkedKeys)) continue;
      if (collected.length < targetLimit) {
        collected.push(a);
      } else {
        hasMoreAfterCollected = true;
        stoppedMidBatch = true;
        break;
      }
    }
    if (stoppedMidBatch) {
      break;
    }
    if (page.nextBeforeSeq === null) {
      hasMoreAfterCollected = false;
      break;
    }
    if (collected.length >= targetLimit) {
      hasMoreAfterCollected = true;
      break;
    }
    cursor = page.nextBeforeSeq;
  }

  const lastVisible = collected.at(-1);
  const nextBeforeSeq =
    hasMoreAfterCollected && lastVisible?.seq !== undefined
      ? lastVisible.seq
      : null;

  const openMatterIds = Array.from(
    new Set(
      collected.flatMap((row) => {
        const snap = row.snapshot as { kind?: unknown; openMatterIds?: unknown } | undefined;
        return snap?.kind === 'conflict_check_on_hire' && Array.isArray(snap.openMatterIds)
          ? snap.openMatterIds.filter((id): id is string => typeof id === 'string')
          : [];
      }),
    ),
  );
  const [referencedMatters, openMatterBarrierCtx] =
    openMatterIds.length > 0
      ? await Promise.all([
          matterRepo.listMattersByIds<Matter>(ctx, openMatterIds, {
            includeRestricted: true,
          }),
          hydrateViewerBarrierContext(ctx, viewer.id, openMatterIds),
        ])
      : [[] as Matter[], await hydrateViewerBarrierContext(ctx, viewer.id, [])];
  const canViewMatterDirect = (m: Matter): boolean =>
    canPersonAccessMatter(
      m,
      viewer.id,
      viewer,
      {
        allPeople: people,
        teams,
        tokenRoles: effectiveTokenRoles,
        tokenRolesActorId: viewer.id,
        config: { rbac: rbacConfig },
      },
      openMatterBarrierCtx,
    );

  return {
    entries: collected.map((row) =>
      redactRestrictedAuditEntryForViewer(
        mapFirmAuditRecordToAuditEntry(row),
        referencedMatters,
        canViewMatterDirect,
      ),
    ),
    nextBeforeSeq,
  };
}

export interface SystemTaskAssignmentBatchItem {
  readonly linkedRecords: Task['linkedRecords'];
  readonly linkedKeyDateId?: string | null;
  readonly candidatePersonIds: readonly (string | null | undefined)[];
  readonly candidateTeamId?: string | null;
}

export interface SystemTaskAssignmentResolution {
  readonly permittedPersonIds: readonly string[];
  readonly permittedTeamId: string | null;
  readonly hasActiveBarrier: boolean;
  readonly activeBarriers: readonly InformationBarrierRecord[];
}

interface ParsedTaskLinkedTargetIds {
  readonly matterIds: Set<string>;
  readonly personIds: Set<string>;
  readonly organisationIds: Set<string>;
  readonly enquiryIds: Set<string>;
  readonly quoteIds: Set<string>;
  readonly documentIds: Set<string>;
  readonly keyDateIds: Set<string>;
}

function parseTaskLinkedTargetIds(
  linkedRecords: Task['linkedRecords'],
  linkedKeyDateId?: string | null,
): ParsedTaskLinkedTargetIds {
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const quoteIds = new Set<string>();
  const documentIds = new Set<string>();
  const keyDateIds = new Set<string>();

  for (const lr of linkedRecords) {
    const rt = (lr as { recordType: string }).recordType;
    const rid = typeof lr.recordId === 'string' ? lr.recordId.trim() : '';
    if (!rid) continue;
    if (rt === 'matter') matterIds.add(rid);
    else if (rt === 'enquiry') enquiryIds.add(rid);
    else if (rt === 'quote') quoteIds.add(rid);
    else if (rt === 'person') personIds.add(rid);
    else if (rt === 'organisation') organisationIds.add(rid);
    else if (rt === 'document') documentIds.add(rid);
    else if (rt === 'key_date') keyDateIds.add(rid);
  }
  if (typeof linkedKeyDateId === 'string' && linkedKeyDateId.trim()) {
    keyDateIds.add(linkedKeyDateId.trim());
  }

  return {
    matterIds,
    personIds,
    organisationIds,
    enquiryIds,
    quoteIds,
    documentIds,
    keyDateIds,
  };
}

function isRestrictedOrMissingMatter(m: Matter | undefined): boolean {
  return (
    !m ||
    Boolean(m.isStaffMatter) ||
    Boolean(m.hasEthicalWall) ||
    (Array.isArray(m.restrictedAccessUserIds) && m.restrictedAccessUserIds.length > 0)
  );
}

function resolveSystemTaskItemHasRestrictedLink(
  batch: ResolvedBarrierTargetsBatch,
  directIds: ParsedTaskLinkedTargetIds,
  itemActiveBarriers: readonly InformationBarrierRecord[],
): boolean {
  if (itemActiveBarriers.length > 0 || directIds.documentIds.size > 0) {
    return true;
  }

  const matterIds = new Set<string>(directIds.matterIds);
  const enquiryIds = new Set<string>(directIds.enquiryIds);

  for (const kdId of directIds.keyDateIds) {
    const kd = batch.keyDateRefById.get(kdId);
    if (!kd) return true;
    if (kd.matterId) matterIds.add(kd.matterId);
    if (kd.enquiryId) enquiryIds.add(kd.enquiryId);
  }

  for (const qId of directIds.quoteIds) {
    const q = batch.quoteRefById.get(qId);
    if (!q) return true;
    if (q.convertedMatterId) matterIds.add(q.convertedMatterId);
    for (const m of batch.mattersBySourceQuoteId.get(qId) ?? []) {
      matterIds.add(m.id);
    }
    if (q.linkedEnquiryId) enquiryIds.add(q.linkedEnquiryId);
  }

  for (const eId of enquiryIds) {
    const e = batch.enquiryRefById.get(eId);
    if (!e || e.status === 'Draft') return true;
    if (e.convertedMatterId) matterIds.add(e.convertedMatterId);
    for (const m of batch.mattersBySourceEnquiryId.get(eId) ?? []) {
      matterIds.add(m.id);
    }
  }

  for (const mId of matterIds) {
    if (isRestrictedOrMissingMatter(batch.matterById.get(mId))) {
      return true;
    }
  }

  return false;
}

function createSystemTaskBatchEvaluator(
  ctx: TenantContext,
  batch: ResolvedBarrierTargetsBatch,
  params: {
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
  },
) {
  const getCandidateBarrierCtx = buildPerPersonBarrierContextLookup(
    ctx.tenantId,
    batch.activeBarriers,
    batch.cleanMatterIds,
    {
      personIds: batch.cleanPersonIds,
      organisationIds: batch.cleanOrgIds,
      documentIds: batch.cleanDocIds,
    },
  );
  const peopleById = new Map(params.people.map((p) => [p.id, p] as const));
  const activeTeamById = new Map(
    params.teams.filter((tm) => tm.active).map((tm) => [tm.id, tm] as const),
  );
  const authContext = {
    allPeople: params.people,
    teams: params.teams,
    config: { rbac: params.rbacConfig },
    tenantId: ctx.tenantId,
  };

  const matterCheckCache = new Map<string, boolean>();
  const enquiryCheckCache = new Map<string, boolean>();
  const quoteCheckCache = new Map<string, boolean>();
  const keyDateCheckCache = new Map<string, boolean>();
  const docCheckCache = new Map<string, boolean>();

  const canMatter = (candidateId: string, matterId: string): boolean => {
    const cacheKey = `${candidateId}\0${matterId}`;
    const hit = matterCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const m = batch.matterById.get(matterId);
    const ok = m
      ? canPersonAccessMatter(
          m,
          candidateId,
          peopleById.get(candidateId) ?? null,
          authContext,
          getCandidateBarrierCtx(candidateId),
        )
      : false;
    matterCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canEnquiry = (candidateId: string, enquiryId: string): boolean => {
    const cacheKey = `${candidateId}\0${enquiryId}`;
    const hit = enquiryCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const e = batch.enquiryRefById.get(enquiryId);
    let ok = true;
    if (!e) {
      ok = false;
    } else if (
      e.status === 'Draft' &&
      e.createdById !== candidateId &&
      e.takenById !== candidateId
    ) {
      ok = false;
    } else {
      const bCtx = getCandidateBarrierCtx(candidateId);
      if (
        (e.linkedPersonId &&
          !canPersonAccessBarrierTarget('person', e.linkedPersonId, candidateId, bCtx)) ||
        (e.referrerPersonId &&
          !canPersonAccessBarrierTarget('person', e.referrerPersonId, candidateId, bCtx)) ||
        (e.linkedOrganisationId &&
          !canPersonAccessBarrierTarget('organisation', e.linkedOrganisationId, candidateId, bCtx)) ||
        (e.convertedMatterId && !canMatter(candidateId, e.convertedMatterId))
      ) {
        ok = false;
      } else {
        for (const m of batch.mattersBySourceEnquiryId.get(e.id) ?? []) {
          if (!canMatter(candidateId, m.id)) {
            ok = false;
            break;
          }
        }
      }
    }
    enquiryCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canQuote = (candidateId: string, quoteId: string): boolean => {
    const cacheKey = `${candidateId}\0${quoteId}`;
    const hit = quoteCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const q = batch.quoteRefById.get(quoteId);
    let ok = true;
    if (!q) {
      ok = false;
    } else {
      const bCtx = getCandidateBarrierCtx(candidateId);
      if (
        (q.linkedPersonId &&
          !canPersonAccessBarrierTarget('person', q.linkedPersonId, candidateId, bCtx)) ||
        (q.linkedOrganisationId &&
          !canPersonAccessBarrierTarget('organisation', q.linkedOrganisationId, candidateId, bCtx)) ||
        (q.convertedMatterId && !canMatter(candidateId, q.convertedMatterId)) ||
        (q.linkedEnquiryId && !canEnquiry(candidateId, q.linkedEnquiryId))
      ) {
        ok = false;
      } else {
        for (const m of batch.mattersBySourceQuoteId.get(q.id) ?? []) {
          if (!canMatter(candidateId, m.id)) {
            ok = false;
            break;
          }
        }
      }
    }
    quoteCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canKeyDate = (candidateId: string, kdId: string): boolean => {
    const cacheKey = `${candidateId}\0${kdId}`;
    const hit = keyDateCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const kd = batch.keyDateRefById.get(kdId);
    const ok = kd
      ? (!kd.matterId || canMatter(candidateId, kd.matterId)) &&
        (!kd.enquiryId || canEnquiry(candidateId, kd.enquiryId))
      : false;
    keyDateCheckCache.set(cacheKey, ok);
    return ok;
  };

  const canDocument = (candidateId: string, docId: string): boolean => {
    const cacheKey = `${candidateId}\0${docId}`;
    const hit = docCheckCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const bCtx = getCandidateBarrierCtx(candidateId);
    const doc = batch.docRefById.get(docId);
    let ok = true;
    if (!doc || !canPersonAccessBarrierTarget('document', docId, candidateId, bCtx)) {
      ok = false;
    } else if (
      (doc.primaryMatterId && !canMatter(candidateId, doc.primaryMatterId)) ||
      (doc.primaryEnquiryId && !canEnquiry(candidateId, doc.primaryEnquiryId)) ||
      (doc.primaryClientId &&
        (!canPersonAccessBarrierTarget('person', doc.primaryClientId, candidateId, bCtx) ||
          !canPersonAccessBarrierTarget('organisation', doc.primaryClientId, candidateId, bCtx))) ||
      (doc.recipientPartyId &&
        (!canPersonAccessBarrierTarget('person', doc.recipientPartyId, candidateId, bCtx) ||
          !canPersonAccessBarrierTarget('organisation', doc.recipientPartyId, candidateId, bCtx)))
    ) {
      ok = false;
    } else {
      for (const link of doc.links) {
        if (!link.entityId) continue;
        if (link.entityType === 'matter' && !canMatter(candidateId, link.entityId)) {
          ok = false;
          break;
        }
        if (link.entityType === 'enquiry' && !canEnquiry(candidateId, link.entityId)) {
          ok = false;
          break;
        }
        if (
          link.entityType === 'person' &&
          !canPersonAccessBarrierTarget('person', link.entityId, candidateId, bCtx)
        ) {
          ok = false;
          break;
        }
        if (
          link.entityType === 'organisation' &&
          !canPersonAccessBarrierTarget('organisation', link.entityId, candidateId, bCtx)
        ) {
          ok = false;
          break;
        }
      }
    }
    docCheckCache.set(cacheKey, ok);
    return ok;
  };

  return (
    directIds: ParsedTaskLinkedTargetIds,
    itemTargetKeys: ReadonlySet<string>,
    cleanCandidates: readonly string[],
    rawCandidateTeamId: string | null,
  ): SystemTaskAssignmentResolution => {
    const itemActiveBarriers = batch.activeBarriers.filter((b) =>
      b.targets.some((tgt) => itemTargetKeys.has(toBarrierTargetKey(tgt.targetType, tgt.targetId))),
    );
    const itemHasRestrictedLink = resolveSystemTaskItemHasRestrictedLink(
      batch,
      directIds,
      itemActiveBarriers,
    );

    if (cleanCandidates.length === 0 && (!rawCandidateTeamId || !itemHasRestrictedLink)) {
      return {
        permittedPersonIds: [],
        permittedTeamId: rawCandidateTeamId,
        hasActiveBarrier: itemActiveBarriers.length > 0,
        activeBarriers: itemActiveBarriers,
      };
    }

    const canCandidateAccessAll = (candidateId: string): boolean => {
      const bCtx = getCandidateBarrierCtx(candidateId);
      for (const mId of directIds.matterIds) {
        if (!canMatter(candidateId, mId)) return false;
      }
      for (const pId of directIds.personIds) {
        if (!canPersonAccessBarrierTarget('person', pId, candidateId, bCtx)) return false;
      }
      for (const oId of directIds.organisationIds) {
        if (!canPersonAccessBarrierTarget('organisation', oId, candidateId, bCtx)) return false;
      }
      for (const eId of directIds.enquiryIds) {
        if (!canEnquiry(candidateId, eId)) return false;
      }
      for (const qId of directIds.quoteIds) {
        if (!canQuote(candidateId, qId)) return false;
      }
      for (const dId of directIds.documentIds) {
        if (!canDocument(candidateId, dId)) return false;
      }
      for (const kdId of directIds.keyDateIds) {
        if (!canKeyDate(candidateId, kdId)) return false;
      }
      return true;
    };

    const permittedPersonIds: string[] = [];
    const accessResultByPersonId = new Map<string, boolean>();
    for (const cId of cleanCandidates) {
      const ok = canCandidateAccessAll(cId);
      accessResultByPersonId.set(cId, ok);
      if (ok) permittedPersonIds.push(cId);
    }

    let permittedTeamId = rawCandidateTeamId;
    if (permittedTeamId && itemHasRestrictedLink) {
      const targetTeam = activeTeamById.get(permittedTeamId);
      const candidateMembers = targetTeam
        ? Array.from(new Set([...targetTeam.memberIds, ...targetTeam.leadIds]))
        : [];
      let hasPermittedTeamMember = false;
      for (const mid of candidateMembers) {
        const member = peopleById.get(mid);
        if (
          !member ||
          !member.isEmployee ||
          member.mergedIntoId ||
          member.recordStatusId === 'record_status.archived' ||
          isLeaverPerson(member)
        ) {
          continue;
        }
        const cached = accessResultByPersonId.get(mid);
        const ok = cached !== undefined ? cached : canCandidateAccessAll(mid);
        accessResultByPersonId.set(mid, ok);
        if (ok) {
          hasPermittedTeamMember = true;
          break;
        }
      }
      if (!hasPermittedTeamMember) {
        permittedTeamId = null;
      }
    }

    return {
      permittedPersonIds,
      permittedTeamId,
      hasActiveBarrier: itemActiveBarriers.length > 0,
      activeBarriers: itemActiveBarriers,
    };
  };
}

/**
 * Batched R939 resolver for system task assignments (`sanitizeTasksForSystemWriteInPlace`,
 * `sanitizeEnquiryContactTaskAssignments`, and `resolvePermittedSystemTaskAssignment`).
 * Resolves barrier targets and active barriers once for the entire batch and evaluates every
 * task/candidate/team purely in memory with fail-closed missing-entity and Draft semantics.
 */
export async function resolvePermittedSystemTaskAssignmentsBatch(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly items: readonly SystemTaskAssignmentBatchItem[];
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<SystemTaskAssignmentResolution[]> {
  if (params.items.length === 0) {
    return [];
  }

  const normalized = params.items.map((item) => ({
    linkedRecords: item.linkedRecords,
    linkedKeyDateId: item.linkedKeyDateId ?? null,
    directIds: parseTaskLinkedTargetIds(item.linkedRecords, item.linkedKeyDateId),
    cleanCandidates: Array.from(
      new Set(
        item.candidatePersonIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ),
    rawCandidateTeamId:
      typeof item.candidateTeamId === 'string' && item.candidateTeamId.trim()
        ? item.candidateTeamId.trim()
        : null,
  }));

  const batch = await loadResolvedBarrierTargetsBatch(ctx, {
    tx: params.tx,
    tasks: normalized.map((n) => ({
      linkedRecords: n.linkedRecords,
      linkedKeyDateId: n.linkedKeyDateId,
    })),
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });

  const evaluateItem = createSystemTaskBatchEvaluator(ctx, batch, {
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
  });

  return normalized.map((item) => {
    const itemTargetKeys = collectEffectiveTargetKeysForRecord(batch, {
      task: {
        linkedRecords: item.linkedRecords,
        linkedKeyDateId: item.linkedKeyDateId,
      },
    });
    return evaluateItem(
      item.directIds,
      itemTargetKeys,
      item.cleanCandidates,
      item.rawCandidateTeamId,
    );
  });
}

/**
 * Resolves which candidate assignees and team queue are permitted to access all records linked
 * to a system-created or system-reassigned task (`R935`). Never uses `includeRestricted: true`
 * outside bounded matter ID loading; checks matters, people, organisations, enquiries, quotes,
 * documents, and key dates against active barriers and restricted/draft visibility.
 */
export async function resolvePermittedSystemTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly linkedKeyDateId?: string | null;
    readonly candidatePersonIds: readonly (string | null | undefined)[];
    readonly candidateTeamId?: string | null;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<SystemTaskAssignmentResolution> {
  const [res] = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: params.tx,
    items: [
      {
        linkedRecords: params.linkedRecords,
        linkedKeyDateId: params.linkedKeyDateId,
        candidatePersonIds: params.candidatePersonIds,
        candidateTeamId: params.candidateTeamId,
      },
    ],
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });
  return (
    res ?? {
      permittedPersonIds: [],
      permittedTeamId: null,
      hasActiveBarrier: false,
      activeBarriers: [],
    }
  );
}

/**
 * Convenience wrapper around `resolvePermittedSystemTaskAssignment` that lazily loads
 * staff people, teams, and RBAC configuration only when omitted and an assignee or team is supplied.
 */
export async function sanitizeSystemTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly linkedKeyDateId?: string | null;
    readonly candidatePersonIds?: readonly (string | null | undefined)[];
    readonly candidateTeamId?: string | null;
    readonly people?: readonly Person[];
    readonly teams?: readonly Team[];
    readonly rbacConfig?: RbacConfiguration;
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly assignedPersonIds: string[];
  readonly assignedTeamId: string | null;
  readonly hasActiveBarrier: boolean;
  readonly activeBarriers: readonly InformationBarrierRecord[];
}> {
  const cleanCandidates = (params.candidatePersonIds ?? [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean);
  const rawTeamId =
    typeof params.candidateTeamId === 'string' && params.candidateTeamId.trim()
      ? params.candidateTeamId.trim()
      : null;

  if (cleanCandidates.length === 0 && !rawTeamId) {
    return {
      assignedPersonId: null,
      assignedPersonIds: [],
      assignedTeamId: null,
      hasActiveBarrier: false,
      activeBarriers: [],
    };
  }

  const [people, teams, rbacConfig] = await Promise.all([
    params.people ? Promise.resolve(params.people) : loadStaffPeople(ctx),
    params.teams
      ? Promise.resolve(params.teams)
      : getHrAndRbacRepository().listAllTeams<Team>(ctx),
    params.rbacConfig
      ? Promise.resolve(params.rbacConfig)
      : loadEffectiveTenantRbacConfig(ctx, undefined, params.tenantConfig),
  ]);

  const res = await resolvePermittedSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: params.linkedRecords,
    linkedKeyDateId: params.linkedKeyDateId,
    candidatePersonIds: cleanCandidates,
    candidateTeamId: rawTeamId,
    people,
    teams,
    rbacConfig,
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
    knownQuotes: params.knownQuotes,
    knownKeyDates: params.knownKeyDates,
  });

  return {
    assignedPersonId: res.permittedPersonIds[0] ?? null,
    assignedPersonIds: [...res.permittedPersonIds],
    assignedTeamId: res.permittedTeamId,
    hasActiveBarrier: res.hasActiveBarrier,
    activeBarriers: res.activeBarriers,
  };
}

/**
 * In-place R935 gate for batches of system-created or system-updated open tasks (such as
 * key-date reminder sync/carryover). Strips blocked assignees and inaccessible team queues.
 */
export async function sanitizeTasksForSystemWriteInPlace(
  ctx: TenantContext,
  tasks: readonly Task[],
  opts?: {
    readonly tx?: TenantSqlClient;
    readonly people?: readonly Person[];
    readonly teams?: readonly Team[];
    readonly rbacConfig?: RbacConfiguration;
    readonly tenantConfig?: TenantConfiguration;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<void> {
  const openTasksNeedingCheck = tasks.filter(
    (t) =>
      t.status !== 'Done' &&
      t.status !== 'Cancelled' &&
      (Boolean(t.assignedPersonId) ||
        (Array.isArray(t.assignedPersonIds) && t.assignedPersonIds.length > 0) ||
        Boolean(t.assignedTeamId)),
  );
  if (openTasksNeedingCheck.length === 0) return;

  const [people, teams, rbacConfig] = await Promise.all([
    opts?.people ? Promise.resolve(opts.people) : loadStaffPeople(ctx),
    opts?.teams
      ? Promise.resolve(opts.teams)
      : getHrAndRbacRepository().listAllTeams<Team>(ctx),
    opts?.rbacConfig
      ? Promise.resolve(opts.rbacConfig)
      : loadEffectiveTenantRbacConfig(ctx, undefined, opts?.tenantConfig),
  ]);

  const batchItems: SystemTaskAssignmentBatchItem[] = openTasksNeedingCheck.map((t) => {
    const candidateIds: string[] = [];
    if (t.assignedPersonId) candidateIds.push(t.assignedPersonId);
    if (Array.isArray(t.assignedPersonIds)) {
      for (const id of t.assignedPersonIds) {
        if (id && !candidateIds.includes(id)) candidateIds.push(id);
      }
    }
    return {
      linkedRecords: t.linkedRecords,
      linkedKeyDateId: t.linkedKeyDateId,
      candidatePersonIds: candidateIds,
      candidateTeamId: t.assignedTeamId ?? null,
    };
  });

  const resolutions = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: opts?.tx,
    items: batchItems,
    people,
    teams,
    rbacConfig,
    knownMatters: opts?.knownMatters,
    knownEnquiries: opts?.knownEnquiries,
    knownQuotes: opts?.knownQuotes,
    knownKeyDates: opts?.knownKeyDates,
  });

  openTasksNeedingCheck.forEach((t, index) => {
    const res = resolutions[index];
    if (!res) return;
    if (t.assignedPersonId) {
      t.assignedPersonId = res.permittedPersonIds.includes(t.assignedPersonId)
        ? t.assignedPersonId
        : (res.permittedPersonIds[0] ?? null);
    }
    if (Array.isArray(t.assignedPersonIds)) {
      t.assignedPersonIds = [...res.permittedPersonIds];
    }
    if (t.assignedTeamId) {
      t.assignedTeamId = res.permittedTeamId;
    }
  });
}

/**
 * Resolves conflict review task routing, existing assignee validity, permitted team queue, and
 * non-leaking restricted titles/linked records with full matter and client barrier coverage (`R935`).
 */
export async function resolveConflictReviewTaskRoutingWithBarriers(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly matter: Matter;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly orgStructure?: OrgStructureCatalogue;
    readonly conflictReviewConfig?: ConflictReviewConfigInput | null;
    readonly rbacConfig: RbacConfiguration;
    readonly existingReviewTask?: Task;
    readonly clientOrg?: Organisation;
    readonly clientPerson?: Person;
    readonly clientLabel: string;
    readonly configuredTeamKey: string | null;
    readonly configuredRoleKey: string | null;
  },
): Promise<{
  readonly effectiveReviewerId: string | null;
  readonly effectiveRiskTeamId: string | null;
  readonly linkedRecords: Task['linkedRecords'];
  readonly riskTaskTitle: string;
  readonly riskTaskDescription: string;
}> {
  const activeBarrierLookup = await loadActiveBarrierLookupForMatters(
    ctx,
    [params.matter],
    params.tx ? { tx: params.tx } : undefined,
  );
  const getConflictCandidateBarrierCtx =
    activeBarrierLookup.getRecipientBarrierContext;
  const { team: resolvedRiskTeam, assigneeId: assignedReviewerId } =
    resolveConflictReviewTaskRouting(
      {
        people: [...params.people],
        teams: [...params.teams],
        orgStructure: params.orgStructure,
      },
      params.conflictReviewConfig,
      params.matter,
      getConflictCandidateBarrierCtx,
    );

  const existingAssignee = params.existingReviewTask?.assignedPersonId
    ? params.people.find(
        (p) =>
          p.id === params.existingReviewTask!.assignedPersonId &&
          p.isEmployee &&
          isWorkingAtFirm(p) &&
          !p.mergedIntoId,
      ) ?? null
    : null;
  const keepExistingAssignee =
    existingAssignee !== null &&
    canPersonAccessMatter(
      params.matter,
      existingAssignee.id,
      existingAssignee,
      {
        allPeople: [...params.people],
        teams: [...params.teams],
        config: { rbac: params.rbacConfig },
      },
      getConflictCandidateBarrierCtx(existingAssignee.id),
    ) &&
    (hasPersonPermission(existingAssignee, 'risk:view', {
      allPeople: [...params.people],
      teams: [...params.teams],
      config: { rbac: params.rbacConfig },
    }) ||
      Boolean(
        resolvedRiskTeam && resolvedRiskTeam.memberIds.includes(existingAssignee.id),
      ));
  const rawReviewerId = keepExistingAssignee
    ? existingAssignee!.id
    : assignedReviewerId;
  const effectiveReviewer = rawReviewerId
    ? params.people.find(
        (p) =>
          p.id === rawReviewerId &&
          p.isEmployee &&
          !p.mergedIntoId &&
          canPersonAccessMatter(
            params.matter,
            p.id,
            p,
            {
              allPeople: [...params.people],
              teams: [...params.teams],
              config: { rbac: params.rbacConfig },
            },
            getConflictCandidateBarrierCtx(p.id),
          ),
      ) ?? null
    : null;
  const effectiveReviewerId = effectiveReviewer?.id ?? null;

  const isRestrictedMatter = Boolean(
    params.matter.isStaffMatter ||
      params.matter.hasEthicalWall ||
      activeBarrierLookup.activeBarriers.length > 0 ||
      (params.matter.restrictedAccessUserIds?.length ?? 0) > 0,
  );
  let effectiveRiskTeamId: string | null = resolvedRiskTeam?.id ?? null;
  if (resolvedRiskTeam && isRestrictedMatter) {
    const teamCandidateIds = Array.from(
      new Set([...resolvedRiskTeam.memberIds, ...resolvedRiskTeam.leadIds]),
    );
    const hasPermittedMember = teamCandidateIds.some((mid) => {
      const m = params.people.find((p) => p.id === mid);
      return (
        m &&
        m.isEmployee &&
        isWorkingAtFirm(m) &&
        !m.mergedIntoId &&
        canPersonAccessMatter(
          params.matter,
          m.id,
          m,
          {
            allPeople: [...params.people],
            teams: [...params.teams],
            config: { rbac: params.rbacConfig },
          },
          getConflictCandidateBarrierCtx(m.id),
        )
      );
    });
    if (!hasPermittedMember) {
      effectiveRiskTeamId = null;
    }
  }

  if (!effectiveReviewerId) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'conflict_review_task_unassigned',
        tenantId: ctx.tenantId,
        correlationId: ctx.correlationId,
        matterId: params.matter.id,
        configuredTeamKey: params.configuredTeamKey,
        configuredRoleKey: params.configuredRoleKey,
        assignedTeamId: effectiveRiskTeamId,
      }),
    );
  }

  const canIncludeMatterNames = !isRestrictedMatter || Boolean(effectiveReviewerId);
  const linkedRecords: Task['linkedRecords'] = [
    { recordType: 'matter', recordId: params.matter.id },
  ];
  if (canIncludeMatterNames) {
    if (params.clientOrg) {
      linkedRecords.push({
        recordType: 'organisation',
        recordId: params.clientOrg.id,
      });
    } else if (params.clientPerson) {
      linkedRecords.push({
        recordType: 'person',
        recordId: params.clientPerson.id,
      });
    }
  }
  const riskTaskTitle = canIncludeMatterNames
    ? `Conflict review · ${params.clientLabel} — ${params.matter.title}`
    : `Conflict review required: ${params.matter.id}`;
  const riskTaskDescription = canIncludeMatterNames
    ? params.matter.conflictCheckRecord?.reviewerMessage ||
      `Referred to Risk & Compliance for conflict review on ${params.clientLabel}.`
    : `Referred for conflict review on restricted matter ${params.matter.id}.`;

  return {
    effectiveReviewerId,
    effectiveRiskTeamId,
    linkedRecords,
    riskTaskTitle,
    riskTaskDescription,
  };
}

export interface SystemTaskPreloadedContextLike {
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly effectiveRbac: RbacConfiguration;
  readonly matterById: ReadonlyMap<string, Matter>;
  readonly enquiryById?: ReadonlyMap<string, Enquiry>;
  readonly quoteById?: ReadonlyMap<string, Quote>;
  readonly keyDateById?: ReadonlyMap<string, KeyDate>;
}

/**
 * Sanitizes automatic task assignees/team queues using any preloaded notification context
 * plus caller-supplied uncommitted matters or enquiries (`R935`).
 */
export async function resolveAutomaticTaskAssignment(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly linkedRecords: Task['linkedRecords'];
    readonly assignedPersonId: string | null;
    readonly assignedTeamId: string | null;
    readonly preloadedNotificationContext?: SystemTaskPreloadedContextLike;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly assignedTeamId: string | null;
}> {
  const pre = params.preloadedNotificationContext;
  const res = await sanitizeSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: params.linkedRecords,
    candidatePersonIds: [params.assignedPersonId],
    candidateTeamId: params.assignedTeamId,
    people: pre?.people,
    teams: pre?.teams,
    rbacConfig: pre?.effectiveRbac,
    knownMatters: [
      ...(pre ? Array.from(pre.matterById.values()) : []),
      ...(params.knownMatters ?? []),
    ],
    knownEnquiries: [
      ...(pre?.enquiryById ? Array.from(pre.enquiryById.values()) : []),
      ...(params.knownEnquiries ?? []),
    ],
    knownQuotes: pre?.quoteById ? Array.from(pre.quoteById.values()) : undefined,
    knownKeyDates: pre?.keyDateById ? Array.from(pre.keyDateById.values()) : undefined,
  });
  return {
    assignedPersonId: res.assignedPersonId,
    assignedTeamId: res.assignedTeamId,
  };
}

/**
 * Pre-computes barrier-checked task assignee/team targets for open enquiry contact tasks
 * during enquiry assignment before opening the write transaction (`R935`).
 */
export async function sanitizeEnquiryContactTaskAssignments(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly enquiry: Enquiry;
    readonly tasks: readonly Task[];
    readonly assignedToId: string | null;
    readonly assignedTeamId: string | null | undefined;
    readonly callBackTaskTypeId?: string;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly matters: readonly Matter[];
  },
): Promise<{
  readonly openContactTasks: Task[];
  readonly sanitizedContactAssignments: Map<
    string,
    { assignedPersonId: string | null; assignedTeamId: string | null }
  >;
}> {
  const sanitizedContactAssignments = new Map<
    string,
    { assignedPersonId: string | null; assignedTeamId: string | null }
  >();
  if (!params.assignedToId) {
    return { openContactTasks: [], sanitizedContactAssignments };
  }
  const openContactTasks = params.tasks.filter((t) => {
    if (t.status === 'Done' || t.status === 'Cancelled') return false;
    const isLinked = t.linkedRecords.some(
      (lr) => lr.recordType === 'enquiry' && lr.recordId === params.enquiry.id,
    );
    const isContactTask =
      t.autoTrigger === 'enquiry_contact' ||
      (t.autoTrigger == null &&
        Boolean(params.callBackTaskTypeId && t.taskTypeId === params.callBackTaskTypeId));
    return isLinked && isContactTask;
  });
  if (openContactTasks.length === 0) {
    return { openContactTasks, sanitizedContactAssignments };
  }
  const resolutions = await resolvePermittedSystemTaskAssignmentsBatch(ctx, {
    tx: params.tx,
    items: openContactTasks.map((t) => ({
      linkedRecords: t.linkedRecords,
      linkedKeyDateId: t.linkedKeyDateId,
      candidatePersonIds: [params.assignedToId],
      candidateTeamId: params.assignedTeamId ?? t.assignedTeamId ?? null,
    })),
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
    knownMatters: params.matters,
    knownEnquiries: [params.enquiry],
  });
  openContactTasks.forEach((t, index) => {
    const res = resolutions[index];
    sanitizedContactAssignments.set(t.id, {
      assignedPersonId: res?.permittedPersonIds[0] ?? null,
      assignedTeamId: res?.permittedTeamId ?? null,
    });
  });
  return { openContactTasks, sanitizedContactAssignments };
}

/**
 * Resolves the permitted assignee and linked task records for a register sign-off discussion
 * task, checking linked matter, person, organisation, and enquiry barriers (`R935`).
 */
export async function sanitizeRegisterSignOffTaskAssignee(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly record: Pick<
      RegisterRecord,
      'matterId' | 'personId' | 'organisationId' | 'enquiryId' | 'ownerId'
    >;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
  },
): Promise<{
  readonly assignedPersonId: string | null;
  readonly linkedRecords: Task['linkedRecords'];
}> {
  const linkedRecords: Task['linkedRecords'] = [];
  if (params.record.matterId) {
    linkedRecords.push({ recordType: 'matter', recordId: params.record.matterId });
  }
  const accessCheckLinks: Task['linkedRecords'] = [...linkedRecords];
  if (params.record.personId) {
    accessCheckLinks.push({ recordType: 'person', recordId: params.record.personId });
  }
  if (params.record.organisationId) {
    accessCheckLinks.push({
      recordType: 'organisation',
      recordId: params.record.organisationId,
    });
  }
  if (params.record.enquiryId) {
    accessCheckLinks.push({ recordType: 'enquiry', recordId: params.record.enquiryId });
  }
  const res = await sanitizeSystemTaskAssignment(ctx, {
    tx: params.tx,
    linkedRecords: accessCheckLinks,
    candidatePersonIds: [params.record.ownerId],
    people: params.people,
    teams: params.teams,
    rbacConfig: params.rbacConfig,
  });
  return { assignedPersonId: res.assignedPersonId, linkedRecords };
}

/**
 * Loads all client people and organisations owned by a leaver across active barriers (`R935`)
 * so leaver handover transfers ownership and raises count-only Risk & Compliance review tasks
 * without exposing protected details to the acting administrator.
 */
export async function loadLeaverOwnedPartiesForHandover(
  ctx: TenantContext,
  fromLeaverId: string,
): Promise<{
  readonly ownedExternalPeople: Person[];
  readonly organisations: Organisation[];
}> {
  const partyRepo = getPartyRepository();
  const [ownedExternalPeople, organisations] = await Promise.all([
    partyRepo.listPeopleOwnedByPerson<Person>(ctx, fromLeaverId, {
      // Reason: leaver handover must reassign all owned client records and raise count-only R&C barrier review tasks without disclosing details to the admin.
      includeRestricted: true,
    }),
    partyRepo.listOrganisationsOwnedByPerson<Organisation>(ctx, fromLeaverId, {
      // Reason: leaver handover must reassign all owned client records and raise count-only R&C barrier review tasks without disclosing details to the admin.
      includeRestricted: true,
    }),
  ]);
  return { ownedExternalPeople, organisations };
}

export interface ResolvedBarrierTargetsBatch {
  readonly matterById: ReadonlyMap<string, Matter>;
  readonly mattersBySourceEnquiryId: ReadonlyMap<string, readonly Matter[]>;
  readonly mattersBySourceQuoteId: ReadonlyMap<string, readonly Matter[]>;
  readonly enquiryRefById: ReadonlyMap<string, EnquiryBarrierTargetRef>;
  readonly quoteRefById: ReadonlyMap<string, QuoteBarrierTargetRef>;
  readonly keyDateRefById: ReadonlyMap<string, KeyDateBarrierTargetRef>;
  readonly docRefById: ReadonlyMap<string, DocumentBarrierTargetRef>;
  readonly cleanMatterIds: readonly string[];
  readonly cleanPersonIds: readonly string[];
  readonly cleanOrgIds: readonly string[];
  readonly cleanDocIds: readonly string[];
  readonly activeBarriers: readonly InformationBarrierRecord[];
}

function addMatterClientTargetIds(
  matter: Pick<Matter, 'clientId' | 'additionalClientIds'> & {
    readonly clientType?: 'person' | 'organisation' | null;
  },
  personIds: Set<string>,
  organisationIds: Set<string>,
): void {
  const clientId = typeof matter.clientId === 'string' ? matter.clientId.trim() : '';
  if (clientId) {
    if (matter.clientType === 'person') {
      personIds.add(clientId);
    } else if (matter.clientType === 'organisation') {
      organisationIds.add(clientId);
    } else {
      personIds.add(clientId);
      organisationIds.add(clientId);
    }
  }
  for (const cid of matter.additionalClientIds ?? []) {
    const cleanCid = typeof cid === 'string' ? cid.trim() : '';
    if (cleanCid) {
      personIds.add(cleanCid);
      organisationIds.add(cleanCid);
    }
  }
}

/**
 * Resolves the full barrier target closure (matters, client people/organisations,
 * documents, enquiries, quotes, key dates) and fetches active barriers in a single
 * batched repository pass (`R937`, `R939`).
 */
export async function loadResolvedBarrierTargetsBatch(
  ctx: TenantContext,
  params: {
    readonly tx?: TenantSqlClient;
    readonly tasks?: ReadonlyArray<Pick<Task, 'linkedRecords' | 'linkedKeyDateId'>>;
    readonly matters?: readonly Matter[];
    readonly enquiries?: readonly Enquiry[];
    readonly people?: ReadonlyArray<Pick<Person, 'id'>>;
    readonly organisations?: ReadonlyArray<Pick<Organisation, 'id'>>;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly knownQuotes?: readonly Quote[];
    readonly knownKeyDates?: readonly KeyDate[];
  },
): Promise<ResolvedBarrierTargetsBatch> {
  const matterById = new Map<string, Matter>();
  const mattersBySourceEnquiryId = new Map<string, Matter[]>();
  const mattersBySourceQuoteId = new Map<string, Matter[]>();
  const registerMatter = (m: Matter) => {
    if (!matterById.has(m.id)) {
      matterById.set(m.id, m);
    }
    if (m.sourceEnquiryId) {
      const list = mattersBySourceEnquiryId.get(m.sourceEnquiryId) ?? [];
      if (!list.some((x) => x.id === m.id)) list.push(m);
      mattersBySourceEnquiryId.set(m.sourceEnquiryId, list);
    }
    if (m.sourceQuoteId) {
      const list = mattersBySourceQuoteId.get(m.sourceQuoteId) ?? [];
      if (!list.some((x) => x.id === m.id)) list.push(m);
      mattersBySourceQuoteId.set(m.sourceQuoteId, list);
    }
  };
  for (const m of params.knownMatters ?? []) registerMatter(m);
  for (const m of params.matters ?? []) registerMatter(m);

  const enquiryRefById = new Map<string, EnquiryBarrierTargetRef>();
  const registerEnquiry = (e: Enquiry) => {
    if (enquiryRefById.has(e.id)) return;
    enquiryRefById.set(e.id, {
      id: e.id,
      status: e.status,
      ...(e.createdById ? { createdById: e.createdById } : {}),
      ...(e.takenById ? { takenById: e.takenById } : {}),
      ...(e.convertedMatterId ? { convertedMatterId: e.convertedMatterId } : {}),
      ...(e.linkedPersonId ? { linkedPersonId: e.linkedPersonId } : {}),
      ...(e.referrerPersonId ? { referrerPersonId: e.referrerPersonId } : {}),
      ...(e.linkedOrganisationId ? { linkedOrganisationId: e.linkedOrganisationId } : {}),
    });
  };
  for (const e of params.knownEnquiries ?? []) registerEnquiry(e);
  for (const e of params.enquiries ?? []) registerEnquiry(e);

  const quoteRefById = new Map<string, QuoteBarrierTargetRef>();
  for (const q of params.knownQuotes ?? []) {
    if (quoteRefById.has(q.id)) continue;
    quoteRefById.set(q.id, {
      id: q.id,
      ...(q.convertedMatterId ? { convertedMatterId: q.convertedMatterId } : {}),
      ...(q.linkedEnquiryId ? { linkedEnquiryId: q.linkedEnquiryId } : {}),
      ...(q.linkedPersonId ? { linkedPersonId: q.linkedPersonId } : {}),
      ...(q.linkedOrganisationId ? { linkedOrganisationId: q.linkedOrganisationId } : {}),
    });
  }

  const keyDateRefById = new Map<string, KeyDateBarrierTargetRef>();
  for (const kd of params.knownKeyDates ?? []) {
    if (keyDateRefById.has(kd.id)) continue;
    keyDateRefById.set(kd.id, {
      id: kd.id,
      ...(kd.matterId ? { matterId: kd.matterId } : {}),
      ...(kd.enquiryId ? { enquiryId: kd.enquiryId } : {}),
    });
  }

  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const documentIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const quoteIds = new Set<string>();
  const keyDateIds = new Set<string>();

  for (const m of params.matters ?? []) {
    if (m.id) matterIds.add(m.id);
    addMatterClientTargetIds(m, personIds, organisationIds);
  }
  for (const p of params.people ?? []) {
    if (p.id) personIds.add(p.id);
  }
  for (const o of params.organisations ?? []) {
    if (o.id) organisationIds.add(o.id);
  }
  for (const e of params.enquiries ?? []) {
    if (e.id) enquiryIds.add(e.id);
    if (e.convertedMatterId) matterIds.add(e.convertedMatterId);
    if (e.linkedPersonId) personIds.add(e.linkedPersonId);
    if (e.referrerPersonId) personIds.add(e.referrerPersonId);
    if (e.linkedOrganisationId) organisationIds.add(e.linkedOrganisationId);
  }
  for (const t of params.tasks ?? []) {
    for (const lr of t.linkedRecords) {
      const rt = (lr as { recordType: string }).recordType;
      const rid = typeof lr.recordId === 'string' ? lr.recordId.trim() : '';
      if (!rid) continue;
      if (rt === 'matter') matterIds.add(rid);
      else if (rt === 'person') personIds.add(rid);
      else if (rt === 'organisation') organisationIds.add(rid);
      else if (rt === 'document') documentIds.add(rid);
      else if (rt === 'enquiry') enquiryIds.add(rid);
      else if (rt === 'quote') quoteIds.add(rid);
      else if (rt === 'key_date') keyDateIds.add(rid);
    }
    if (typeof t.linkedKeyDateId === 'string' && t.linkedKeyDateId.trim()) {
      keyDateIds.add(t.linkedKeyDateId.trim());
    }
  }

  const docRepo = new TenantDocumentRepository();
  const keyDateRepo = getKeyDateRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const docRefById = new Map<string, DocumentBarrierTargetRef>();

  if (documentIds.size > 0) {
    const docRefs = await docRepo.listDocumentTargetRefsByIds(
      ctx,
      Array.from(documentIds),
      params.tx,
    );
    for (const d of docRefs) {
      docRefById.set(d.id, d);
      if (d.primaryMatterId) matterIds.add(d.primaryMatterId);
      if (d.primaryEnquiryId) enquiryIds.add(d.primaryEnquiryId);
      if (d.primaryClientId) {
        personIds.add(d.primaryClientId);
        organisationIds.add(d.primaryClientId);
      }
      if (d.recipientPartyId) {
        personIds.add(d.recipientPartyId);
        organisationIds.add(d.recipientPartyId);
      }
      for (const link of d.links) {
        if (link.entityType === 'matter' && link.entityId) matterIds.add(link.entityId);
        else if (link.entityType === 'enquiry' && link.entityId) enquiryIds.add(link.entityId);
        else if (link.entityType === 'person' && link.entityId) personIds.add(link.entityId);
        else if (link.entityType === 'organisation' && link.entityId) {
          organisationIds.add(link.entityId);
        }
      }
    }
  }

  const missingKdIds = Array.from(keyDateIds).filter((id) => !keyDateRefById.has(id));
  if (missingKdIds.length > 0) {
    const kdRefs = await keyDateRepo.listKeyDateTargetRefsByIds(ctx, missingKdIds, params.tx);
    for (const kd of kdRefs) keyDateRefById.set(kd.id, kd);
  }
  for (const kdId of keyDateIds) {
    const kd = keyDateRefById.get(kdId);
    if (kd?.matterId) matterIds.add(kd.matterId);
    if (kd?.enquiryId) enquiryIds.add(kd.enquiryId);
  }

  const missingQuoteIds = Array.from(quoteIds).filter((id) => !quoteRefById.has(id));
  if (missingQuoteIds.length > 0) {
    const qRefs = await intakeRepo.listQuoteTargetRefsByIds(ctx, missingQuoteIds, params.tx);
    for (const q of qRefs) quoteRefById.set(q.id, q);
  }
  for (const qId of quoteIds) {
    const q = quoteRefById.get(qId);
    if (q?.convertedMatterId) matterIds.add(q.convertedMatterId);
    if (q?.linkedEnquiryId) enquiryIds.add(q.linkedEnquiryId);
    if (q?.linkedPersonId) personIds.add(q.linkedPersonId);
    if (q?.linkedOrganisationId) organisationIds.add(q.linkedOrganisationId);
  }

  const missingEnqIds = Array.from(enquiryIds).filter((id) => !enquiryRefById.has(id));
  if (missingEnqIds.length > 0) {
    const enqRefs = await intakeRepo.listEnquiryTargetRefsByIds(ctx, missingEnqIds, params.tx);
    for (const e of enqRefs) enquiryRefById.set(e.id, e);
  }
  for (const eId of enquiryIds) {
    const e = enquiryRefById.get(eId);
    if (e?.convertedMatterId) matterIds.add(e.convertedMatterId);
    if (e?.linkedPersonId) personIds.add(e.linkedPersonId);
    if (e?.referrerPersonId) personIds.add(e.referrerPersonId);
    if (e?.linkedOrganisationId) organisationIds.add(e.linkedOrganisationId);
  }

  const missingMatterIds = Array.from(matterIds).filter((id) => !matterById.has(id));
  const enqIdList = Array.from(enquiryIds);
  const quoteIdList = Array.from(quoteIds);
  if (missingMatterIds.length > 0 || enqIdList.length > 0 || quoteIdList.length > 0) {
    const loadedMatters =
      await getMatterRepository().listMattersUnfilteredByIdsOrSources<Matter>(ctx, {
        ...(missingMatterIds.length > 0 ? { ids: missingMatterIds } : {}),
        ...(enqIdList.length > 0 ? { sourceEnquiryIds: enqIdList } : {}),
        ...(quoteIdList.length > 0 ? { sourceQuoteIds: quoteIdList } : {}),
      });
    for (const m of loadedMatters) {
      registerMatter(m);
      matterIds.add(m.id);
    }
  }
  for (const mId of matterIds) {
    const m = matterById.get(mId);
    if (m) addMatterClientTargetIds(m, personIds, organisationIds);
  }

  const cleanMatterIds = Array.from(matterIds);
  const cleanPersonIds = Array.from(personIds);
  const cleanOrgIds = Array.from(organisationIds);
  const cleanDocIds = Array.from(documentIds);
  const barrierRepo = getInformationBarrierRepository();
  const activeBarriers =
    cleanMatterIds.length > 0 ||
    cleanPersonIds.length > 0 ||
    cleanOrgIds.length > 0 ||
    cleanDocIds.length > 0
      ? params.tx
        ? await barrierRepo.listActiveBarriersForTargetsInTx(params.tx, ctx, {
            matterIds: cleanMatterIds,
            personIds: cleanPersonIds,
            organisationIds: cleanOrgIds,
            documentIds: cleanDocIds,
          })
        : await barrierRepo.listActiveBarriersForTargets(ctx, {
            matterIds: cleanMatterIds,
            personIds: cleanPersonIds,
            organisationIds: cleanOrgIds,
            documentIds: cleanDocIds,
          })
      : [];

  return {
    matterById,
    mattersBySourceEnquiryId,
    mattersBySourceQuoteId,
    enquiryRefById,
    quoteRefById,
    keyDateRefById,
    docRefById,
    cleanMatterIds,
    cleanPersonIds,
    cleanOrgIds,
    cleanDocIds,
    activeBarriers,
  };
}

function collectEffectiveTargetKeysForRecord(
  batch: ResolvedBarrierTargetsBatch,
  seed: {
    readonly matter?: Matter;
    readonly enquiry?: Enquiry;
    readonly personId?: string;
    readonly organisationId?: string;
    readonly task?: Pick<Task, 'linkedRecords' | 'linkedKeyDateId'>;
  },
): Set<string> {
  const keys = new Set<string>();
  const visitedEnquiries = new Set<string>();
  const addMatter = (mId: string | null | undefined, inlineMatter?: Matter) => {
    const cleanId = typeof mId === 'string' ? mId.trim() : '';
    if (!cleanId) return;
    keys.add(toBarrierTargetKey('matter', cleanId));
    const m = inlineMatter ?? batch.matterById.get(cleanId);
    if (!m) return;
    if (m.clientId) {
      const mClientType = (m as Matter & { clientType?: 'person' | 'organisation' | null })
        .clientType;
      if (mClientType === 'person') keys.add(toBarrierTargetKey('person', m.clientId));
      else if (mClientType === 'organisation') {
        keys.add(toBarrierTargetKey('organisation', m.clientId));
      } else {
        keys.add(toBarrierTargetKey('person', m.clientId));
        keys.add(toBarrierTargetKey('organisation', m.clientId));
      }
    }
    for (const cid of m.additionalClientIds ?? []) {
      if (!cid) continue;
      keys.add(toBarrierTargetKey('person', cid));
      keys.add(toBarrierTargetKey('organisation', cid));
    }
  };
  const addEnquiry = (eId: string | null | undefined) => {
    const cleanId = typeof eId === 'string' ? eId.trim() : '';
    if (!cleanId || visitedEnquiries.has(cleanId)) return;
    visitedEnquiries.add(cleanId);
    const e = batch.enquiryRefById.get(cleanId);
    if (e) {
      if (e.linkedPersonId) keys.add(toBarrierTargetKey('person', e.linkedPersonId));
      if (e.referrerPersonId) keys.add(toBarrierTargetKey('person', e.referrerPersonId));
      if (e.linkedOrganisationId) {
        keys.add(toBarrierTargetKey('organisation', e.linkedOrganisationId));
      }
      if (e.convertedMatterId) addMatter(e.convertedMatterId);
    }
    for (const m of batch.mattersBySourceEnquiryId.get(cleanId) ?? []) {
      addMatter(m.id, m);
    }
  };
  const addQuote = (qId: string | null | undefined) => {
    const cleanId = typeof qId === 'string' ? qId.trim() : '';
    if (!cleanId) return;
    const q = batch.quoteRefById.get(cleanId);
    if (q) {
      if (q.linkedPersonId) keys.add(toBarrierTargetKey('person', q.linkedPersonId));
      if (q.linkedOrganisationId) {
        keys.add(toBarrierTargetKey('organisation', q.linkedOrganisationId));
      }
      if (q.convertedMatterId) addMatter(q.convertedMatterId);
      if (q.linkedEnquiryId) addEnquiry(q.linkedEnquiryId);
    }
    for (const m of batch.mattersBySourceQuoteId.get(cleanId) ?? []) {
      addMatter(m.id, m);
    }
  };
  const addKeyDate = (kdId: string | null | undefined) => {
    const cleanId = typeof kdId === 'string' ? kdId.trim() : '';
    if (!cleanId) return;
    const kd = batch.keyDateRefById.get(cleanId);
    if (!kd) return;
    if (kd.matterId) addMatter(kd.matterId);
    if (kd.enquiryId) addEnquiry(kd.enquiryId);
  };
  const addDocument = (dId: string | null | undefined) => {
    const cleanId = typeof dId === 'string' ? dId.trim() : '';
    if (!cleanId) return;
    keys.add(toBarrierTargetKey('document', cleanId));
    const doc = batch.docRefById.get(cleanId);
    if (!doc) return;
    if (doc.primaryMatterId) addMatter(doc.primaryMatterId);
    if (doc.primaryEnquiryId) addEnquiry(doc.primaryEnquiryId);
    if (doc.primaryClientId) {
      keys.add(toBarrierTargetKey('person', doc.primaryClientId));
      keys.add(toBarrierTargetKey('organisation', doc.primaryClientId));
    }
    if (doc.recipientPartyId) {
      keys.add(toBarrierTargetKey('person', doc.recipientPartyId));
      keys.add(toBarrierTargetKey('organisation', doc.recipientPartyId));
    }
    for (const link of doc.links) {
      if (link.entityType === 'matter' && link.entityId) addMatter(link.entityId);
      else if (link.entityType === 'enquiry' && link.entityId) addEnquiry(link.entityId);
      else if (link.entityType === 'person' && link.entityId) {
        keys.add(toBarrierTargetKey('person', link.entityId));
      } else if (link.entityType === 'organisation' && link.entityId) {
        keys.add(toBarrierTargetKey('organisation', link.entityId));
      }
    }
  };

  if (seed.matter) addMatter(seed.matter.id, seed.matter);
  if (seed.enquiry) addEnquiry(seed.enquiry.id);
  if (seed.personId) keys.add(toBarrierTargetKey('person', seed.personId));
  if (seed.organisationId) keys.add(toBarrierTargetKey('organisation', seed.organisationId));
  if (seed.task) {
    for (const lr of seed.task.linkedRecords) {
      const rt = (lr as { recordType: string }).recordType;
      const rid = typeof lr.recordId === 'string' ? lr.recordId.trim() : '';
      if (!rid) continue;
      if (rt === 'matter') addMatter(rid);
      else if (rt === 'person') keys.add(toBarrierTargetKey('person', rid));
      else if (rt === 'organisation') keys.add(toBarrierTargetKey('organisation', rid));
      else if (rt === 'document') addDocument(rid);
      else if (rt === 'enquiry') addEnquiry(rid);
      else if (rt === 'quote') addQuote(rid);
      else if (rt === 'key_date') addKeyDate(rid);
    }
    if (seed.task.linkedKeyDateId) addKeyDate(seed.task.linkedKeyDateId);
  }
  return keys;
}

/**
 * Reassigns every open leaver-owned task to `toEmployeeId` per ADR 0044 Decision 13 (`R937`).
 * Never leaves blocked tasks unassigned, never widens barrier allow-lists, and preserves team queues;
 * blocking barriers are surfaced via count-only Risk & Compliance review tasks.
 */
export function reassignLeaverOpenTasksForHandover(params: {
  readonly fromLeaverId: string;
  readonly toEmployeeId: string;
  readonly fromName: string;
  readonly toName: string;
  readonly byId: string;
  readonly nowIso: string;
  readonly tasks: readonly Task[];
  readonly writeAuditFn: (entry: Omit<AuditEntry, 'id'>) => void;
}): {
  readonly changedTasks: Array<{ task: Task; prevTask: Task }>;
  readonly reassignedTaskCount: number;
} {
  const changedTasks: Array<{ task: Task; prevTask: Task }> = [];
  let reassignedTaskCount = 0;

  for (const t of params.tasks) {
    if (t.status === 'Done' || t.status === 'Cancelled') continue;
    const isSingleMatch = t.assignedPersonId === params.fromLeaverId;
    const isMultiMatch =
      Array.isArray(t.assignedPersonIds) &&
      t.assignedPersonIds.includes(params.fromLeaverId);
    if (!isSingleMatch && !isMultiMatch) continue;

    const prevTask = structuredClone(t);
    if (isMultiMatch) {
      t.assignedPersonIds = Array.from(
        new Set(
          t.assignedPersonIds!.map((id) =>
            id === params.fromLeaverId ? params.toEmployeeId : id,
          ),
        ),
      );
    }
    if (isSingleMatch) {
      t.assignedPersonId = params.toEmployeeId;
    }
    t.updatedAt = params.nowIso;
    t.updatedById = params.byId;
    changedTasks.push({ task: t, prevTask });
    reassignedTaskCount += 1;
    params.writeAuditFn({
      recordType: 'task',
      recordId: t.id,
      action: 'assign',
      field: 'Leaver reassignment (Assigned to)',
      oldValue: `${params.fromName} (${params.fromLeaverId})`,
      newValue: `${params.toName} (${params.toEmployeeId})`,
      byId: params.byId,
      at: params.nowIso,
    });
  }

  return { changedTasks, reassignedTaskCount };
}

/**
 * Creates one idempotent, count-only Risk & Compliance review task per blocking active barrier
 * (matter, client person/organisation, or generated document) across all reassigned tasks,
 * enquiries, matters, and clients (`Decision 13` / `R937`).
 */
export async function createAllLeaverBarrierReviewTasksInTx(
  ctx: TenantContext,
  tx: TenantSqlClient,
  params: {
    readonly toEmployeeId: string;
    readonly changedMatters: ReadonlyArray<{ matter: Matter }>;
    readonly changedPeople: ReadonlyArray<{ person: Person }>;
    readonly changedOrganisations: ReadonlyArray<{ org: Organisation }>;
    readonly changedTasks: ReadonlyArray<{ task: Task }>;
    readonly changedEnquiries: ReadonlyArray<{ enquiry: Enquiry }>;
    readonly knownMatters?: readonly Matter[];
    readonly knownEnquiries?: readonly Enquiry[];
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly tenantConfig: TenantConfiguration;
    readonly reviewTaskTypeId: string;
    readonly normalPriorityId: string;
    readonly dueDateYmd: string;
    readonly byId: string;
    readonly nowIso: string;
  },
): Promise<{
  readonly unassignedReviewCount: number;
  readonly unassignedAffectedRecordCount: number;
}> {
  if (
    params.changedMatters.length === 0 &&
    params.changedPeople.length === 0 &&
    params.changedOrganisations.length === 0 &&
    params.changedTasks.length === 0 &&
    params.changedEnquiries.length === 0
  ) {
    return { unassignedReviewCount: 0, unassignedAffectedRecordCount: 0 };
  }

  const batch = await loadResolvedBarrierTargetsBatch(ctx, {
    tx,
    tasks: params.changedTasks.map((x) => x.task),
    matters: params.changedMatters.map((x) => x.matter),
    enquiries: params.changedEnquiries.map((x) => x.enquiry),
    people: params.changedPeople.map((x) => x.person),
    organisations: params.changedOrganisations.map((x) => x.org),
    knownMatters: params.knownMatters,
    knownEnquiries: params.knownEnquiries,
  });

  if (batch.activeBarriers.length === 0) {
    return { unassignedReviewCount: 0, unassignedAffectedRecordCount: 0 };
  }

  const blockingBarriers = batch.activeBarriers.filter((b) => {
    const firstTarget = b.targets[0];
    const probeType = firstTarget?.targetType ?? 'matter';
    const probeId = firstTarget?.targetId ?? '__probe__';
    return !evaluateBarriersListForViewer(
      probeType,
      probeId,
      params.toEmployeeId,
      [b],
    ).allowed;
  });
  if (blockingBarriers.length === 0) {
    return { unassignedReviewCount: 0, unassignedAffectedRecordCount: 0 };
  }

  const barrierTargetSets = new Map<string, Set<string>>();
  for (const b of blockingBarriers) {
    barrierTargetSets.set(
      b.id,
      new Set(b.targets.map((t) => toBarrierTargetKey(t.targetType, t.targetId))),
    );
  }

  type BlockedCounts = {
    barrier: InformationBarrierRecord;
    taskIds: Set<string>;
    enquiryIds: Set<string>;
    matterIds: Set<string>;
    clientKeys: Set<string>;
  };
  const blockedByBarrierId = new Map<string, BlockedCounts>();
  const ensureEntry = (barrier: InformationBarrierRecord): BlockedCounts => {
    let existing = blockedByBarrierId.get(barrier.id);
    if (!existing) {
      existing = {
        barrier,
        taskIds: new Set<string>(),
        enquiryIds: new Set<string>(),
        matterIds: new Set<string>(),
        clientKeys: new Set<string>(),
      };
      blockedByBarrierId.set(barrier.id, existing);
    }
    return existing;
  };
  const recordHitsForTargets = (
    recordTargetKeys: ReadonlySet<string>,
    onHit: (entry: BlockedCounts) => void,
  ) => {
    if (recordTargetKeys.size === 0) return;
    for (const b of blockingBarriers) {
      const bTargets = barrierTargetSets.get(b.id)!;
      for (const rk of recordTargetKeys) {
        if (bTargets.has(rk)) {
          onHit(ensureEntry(b));
          break;
        }
      }
    }
  };

  for (const { task: ct } of params.changedTasks) {
    const keys = collectEffectiveTargetKeysForRecord(batch, { task: ct });
    recordHitsForTargets(keys, (entry) => entry.taskIds.add(ct.id));
  }
  for (const { enquiry: ce } of params.changedEnquiries) {
    const keys = collectEffectiveTargetKeysForRecord(batch, { enquiry: ce });
    recordHitsForTargets(keys, (entry) => entry.enquiryIds.add(ce.id));
  }
  for (const { matter: m } of params.changedMatters) {
    const keys = collectEffectiveTargetKeysForRecord(batch, { matter: m });
    recordHitsForTargets(keys, (entry) => entry.matterIds.add(m.id));
  }
  for (const { person: p } of params.changedPeople) {
    const keys = collectEffectiveTargetKeysForRecord(batch, { personId: p.id });
    recordHitsForTargets(keys, (entry) => entry.clientKeys.add(`person:${p.id}`));
  }
  for (const { org: o } of params.changedOrganisations) {
    const keys = collectEffectiveTargetKeysForRecord(batch, { organisationId: o.id });
    recordHitsForTargets(keys, (entry) => entry.clientKeys.add(`organisation:${o.id}`));
  }

  if (blockedByBarrierId.size === 0) {
    return { unassignedReviewCount: 0, unassignedAffectedRecordCount: 0 };
  }

  const candidateIdempKeys = Array.from(blockedByBarrierId.keys()).map(
    (bId) => `barrier-leaver-reassignment:${bId}:${params.toEmployeeId}`,
  );
  const existingReviewTasks =
    await getTaskWorkflowRepository().listTasksByIdsOrIdempotencyKeys<Task>(ctx, {
      idempotencyKeys: candidateIdempKeys,
    });
  const existingIdempotencyKeys = new Set(
    existingReviewTasks.map((t) => t.idempotencyKey).filter((k): k is string => Boolean(k)),
  );

  let unassignedReviewCount = 0;
  const unassignedAffectedRecordKeys = new Set<string>();

  const orderedEntries = Array.from(blockedByBarrierId.values()).sort((a, b) =>
    a.barrier.id.localeCompare(b.barrier.id),
  );
  for (const entry of orderedEntries) {
    const outcome = await createLeaverBarrierReviewTaskInTx(ctx, {
      barrier: entry.barrier,
      toEmployeeId: params.toEmployeeId,
      movedTaskCount: entry.taskIds.size,
      movedEnquiryCount: entry.enquiryIds.size,
      movedMatterCount: entry.matterIds.size,
      movedClientCount: entry.clientKeys.size,
      existingIdempotencyKeys,
      people: params.people,
      teams: params.teams,
      rbacConfig: params.rbacConfig,
      tenantConfig: params.tenantConfig,
      reviewTaskTypeId: params.reviewTaskTypeId,
      normalPriorityId: params.normalPriorityId,
      dueDateYmd: params.dueDateYmd,
      byId: params.byId,
      nowIso: params.nowIso,
    });
    if (outcome === 'created_unassigned') {
      unassignedReviewCount += 1;
      for (const id of entry.taskIds) unassignedAffectedRecordKeys.add(`task:${id}`);
      for (const id of entry.enquiryIds) unassignedAffectedRecordKeys.add(`enquiry:${id}`);
      for (const id of entry.matterIds) unassignedAffectedRecordKeys.add(`matter:${id}`);
      for (const ck of entry.clientKeys) unassignedAffectedRecordKeys.add(`client:${ck}`);
    }
  }

  return {
    unassignedReviewCount,
    unassignedAffectedRecordCount: unassignedAffectedRecordKeys.size,
  };
}

/**
 * Creates one idempotent, count-only Risk & Compliance review task for a blocking barrier
 * across reassigned tasks, enquiries, matters, and clients (`Decision 13` / `R937`).
 */
export async function createLeaverBarrierReviewTaskInTx(
  ctx: TenantContext,
  params: {
    readonly barrier: InformationBarrierRecord;
    readonly toEmployeeId: string;
    readonly movedTaskCount: number;
    readonly movedEnquiryCount: number;
    readonly movedMatterCount: number;
    readonly movedClientCount: number;
    readonly existingIdempotencyKeys?: ReadonlySet<string>;
    readonly people: readonly Person[];
    readonly teams: readonly Team[];
    readonly rbacConfig: RbacConfiguration;
    readonly tenantConfig: TenantConfiguration;
    readonly reviewTaskTypeId: string;
    readonly normalPriorityId: string;
    readonly dueDateYmd: string;
    readonly byId: string;
    readonly nowIso: string;
  },
): Promise<'skipped' | 'created_assigned' | 'created_unassigned'> {
  const totalAffected =
    params.movedTaskCount +
    params.movedEnquiryCount +
    params.movedMatterCount +
    params.movedClientCount;
  if (totalAffected === 0) return 'skipped';

  const barrier = params.barrier;
  const idempotencyKey = `barrier-leaver-reassignment:${barrier.id}:${params.toEmployeeId}`;
  const taskRepo = getTaskWorkflowRepository();
  if (params.existingIdempotencyKeys) {
    if (params.existingIdempotencyKeys.has(idempotencyKey)) return 'skipped';
  } else {
    const existingBarrierTasks = await taskRepo.listTasksLinkedToRecord<Task>(
      ctx,
      'information_barrier',
      barrier.id,
    );
    if (existingBarrierTasks.some((bt) => bt.idempotencyKey === idempotencyKey)) {
      return 'skipped';
    }
  }

  const eligibleRcIds = params.people
    .filter((p) => {
      if (!p.isEmployee || p.mergedIntoId || !isWorkingAtFirm(p)) {
        return false;
      }
      const pPerms = resolvePersonPermissionSet(p, {
        allPeople: params.people,
        teams: params.teams,
        mfaVerified: true,
        config: { ...params.tenantConfig, rbac: params.rbacConfig },
      });
      if (!pPerms.permissions.has('barrier:manage')) return false;
      return !barrier.principals.some(
        (pr) => pr.personId === p.id && pr.effect === 'deny',
      );
    })
    .map((p) => p.id);

  const reviewTaskId = await taskRepo.allocateNextTaskId(ctx);
  const taskLabel = params.movedTaskCount === 1 ? 'open task' : 'open tasks';
  const enquiryLabel =
    params.movedEnquiryCount === 1 ? 'open enquiry' : 'open enquiries';
  const matterLabel = params.movedMatterCount === 1 ? 'matter' : 'matters';
  const clientLabel = params.movedClientCount === 1 ? 'client' : 'clients';
  const barrierReviewTask: Task = {
    id: reviewTaskId,
    reference: reviewTaskId,
    title: `Review information barrier (${barrier.id}) after leaver reassignment`,
    description: `${params.movedTaskCount} ${taskLabel}, ${params.movedEnquiryCount} ${enquiryLabel}, ${params.movedMatterCount} ${matterLabel} and ${params.movedClientCount} ${clientLabel} were reassigned to a colleague who is not currently on the allow-list for information barrier ${barrier.id}. They remain hidden from the new owner until Risk & Compliance approves adding them to ${barrier.id}, adjusts the barrier, or reassigns ownership.`,
    taskTypeId: params.reviewTaskTypeId,
    priorityId: params.normalPriorityId,
    dueAt: params.dueDateYmd,
    assignedTeamId: null,
    assignedPersonId: eligibleRcIds[0] ?? null,
    assignedPersonIds: eligibleRcIds,
    status: 'To do',
    linkedRecords: [
      {
        recordType: 'information_barrier',
        recordId: barrier.id,
      },
    ],
    autoTrigger: 'barrier_leaver_reassignment',
    idempotencyKey,
    createdById: params.byId,
    createdAt: params.nowIso,
    updatedById: params.byId,
    updatedAt: params.nowIso,
    completedById: null,
    completedAt: null,
    comments: [],
  };
  await taskRepo.putTask(ctx, barrierReviewTask);
  return eligibleRcIds.length === 0 ? 'created_unassigned' : 'created_assigned';
}

/**
 * Emits a zero-PII count-only alert notification and telemetry event when leaver
 * reassignment creates barrier review tasks with zero eligible `barrier:manage` reviewers (`R937`).
 * Notifies active `barrier:manage` holders first and falls back to `admin:access` holders only
 * if no active `barrier:manage` holder exists.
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
}): Promise<void> {
  if (params.unassignedCount <= 0) return;

  const taskRepo = getTaskWorkflowRepository();
  const activeEmployees = params.people.filter(
    (p) => p.isEmployee && !p.mergedIntoId && isWorkingAtFirm(p),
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
    recordCount === 1 ? '1 reassigned record needs' : `${recordCount} reassigned records need`;
  const detail = `${recordClause} an information barrier review, but no eligible Risk & Compliance reviewer was available.`;
  for (const recipient of recipients) {
    const id = await taskRepo.allocateNextNotificationId(params.ctx);
    await taskRepo.putNotification(params.ctx, {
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
    });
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

/**
 * Extracts all barrier-relevant target IDs (matters, people, organisations, generated documents)
 * referenced directly or transitively by a `NotificationItem` (`#45` / `R894`).
 */
export function extractNotificationBarrierTargets(params: {
  readonly item: NotificationItem;
  readonly matterById: ReadonlyMap<string, Matter>;
  readonly taskById: ReadonlyMap<string, Task>;
  readonly keyDateById: ReadonlyMap<string, KeyDate>;
  readonly enquiryById: ReadonlyMap<string, Enquiry>;
  readonly quoteById: ReadonlyMap<string, Quote>;
  readonly registerRecordById: ReadonlyMap<string, RegisterRecord>;
}): {
  readonly matterIds: readonly string[];
  readonly personIds: readonly string[];
  readonly organisationIds: readonly string[];
  readonly documentIds: readonly string[];
  readonly hiddenDraftEnquiry: boolean;
} {
  const { item } = params;
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const documentIds = new Set<string>();
  let hiddenDraftEnquiry = false;

  if (item.matterId?.trim()) matterIds.add(item.matterId.trim());
  if (item.recordId && params.matterById.has(item.recordId)) matterIds.add(item.recordId);

  const href = item.href ?? '';
  const mHref = /\/matters\/([^/?#]+)/.exec(href);
  if (mHref?.[1]) matterIds.add(mHref[1]);
  const pHref = /\/people\/([^/?#]+)/.exec(href);
  if (pHref?.[1]) personIds.add(pHref[1]);
  const oHref = /\/organisations\/([^/?#]+)/.exec(href);
  if (oHref?.[1]) organisationIds.add(oHref[1]);
  const dHref = /\/documents\/([^/?#]+)/.exec(href);
  if (dHref?.[1]) documentIds.add(dHref[1]);

  const addEnquiryMatters = (enq: Enquiry | undefined) => {
    if (!enq) return;
    if (
      enq.status === 'Draft' &&
      enq.createdById !== item.recipientId &&
      enq.takenById !== item.recipientId
    ) {
      hiddenDraftEnquiry = true;
    }
    if (enq.linkedPersonId) personIds.add(enq.linkedPersonId);
    if (enq.linkedOrganisationId) organisationIds.add(enq.linkedOrganisationId);
    if (enq.convertedMatterId) matterIds.add(enq.convertedMatterId);
    for (const m of params.matterById.values()) {
      if (m.sourceEnquiryId === enq.id) matterIds.add(m.id);
    }
  };

  const addQuoteMatters = (q: Quote | undefined) => {
    if (!q) return;
    if (q.linkedPersonId) personIds.add(q.linkedPersonId);
    if (q.linkedOrganisationId) organisationIds.add(q.linkedOrganisationId);
    if (q.convertedMatterId) matterIds.add(q.convertedMatterId);
    for (const m of params.matterById.values()) {
      if (m.sourceQuoteId === q.id) matterIds.add(m.id);
    }
    if (q.linkedEnquiryId) {
      addEnquiryMatters(params.enquiryById.get(q.linkedEnquiryId));
    }
  };

  const addKeyDateMatters = (kd: KeyDate | undefined) => {
    if (!kd) return;
    if (kd.matterId) matterIds.add(kd.matterId);
    if (kd.enquiryId) addEnquiryMatters(params.enquiryById.get(kd.enquiryId));
  };

  const hrefKdMatch = /\/key-dates\/([^/?#]+)/.exec(href);
  if (hrefKdMatch?.[1]) addKeyDateMatters(params.keyDateById.get(hrefKdMatch[1]));

  const task = item.recordId ? params.taskById.get(item.recordId) : undefined;
  if (task) {
    for (const lr of task.linkedRecords ?? []) {
      const rType = lr.recordType as string;
      if (rType === 'matter' && lr.recordId) matterIds.add(lr.recordId);
      else if (rType === 'enquiry' && lr.recordId) {
        addEnquiryMatters(params.enquiryById.get(lr.recordId));
      } else if (rType === 'quote' && lr.recordId) {
        addQuoteMatters(params.quoteById.get(lr.recordId));
      } else if (rType === 'key_date' && lr.recordId) {
        addKeyDateMatters(params.keyDateById.get(lr.recordId));
      } else if (rType === 'person' && lr.recordId) {
        personIds.add(lr.recordId);
      } else if (rType === 'organisation' && lr.recordId) {
        organisationIds.add(lr.recordId);
      } else if (rType === 'document' && lr.recordId) {
        documentIds.add(lr.recordId);
      }
    }
    if (task.linkedKeyDateId) {
      addKeyDateMatters(params.keyDateById.get(task.linkedKeyDateId));
    }
  }

  addKeyDateMatters(item.recordId ? params.keyDateById.get(item.recordId) : undefined);
  addEnquiryMatters(item.recordId ? params.enquiryById.get(item.recordId) : undefined);
  addQuoteMatters(item.recordId ? params.quoteById.get(item.recordId) : undefined);

  const reg = item.recordId ? params.registerRecordById.get(item.recordId) : undefined;
  if (reg?.matterId) matterIds.add(reg.matterId);
  if (reg?.personId) personIds.add(reg.personId);
  if (reg?.organisationId) organisationIds.add(reg.organisationId);

  return {
    matterIds: Array.from(matterIds),
    personIds: Array.from(personIds),
    organisationIds: Array.from(organisationIds),
    documentIds: Array.from(documentIds),
    hiddenDraftEnquiry,
  };
}

/**
 * Searches accessible barrier targets of type `'matter' | 'person' | 'organisation' | 'document'`
 * for the `/barriers` drawer (S1-09a Suggestion 5 & `S1-09b`), enforcing `barrier:view`, capping
 * results to at most 25 rows, and excluding active/former firm employees from `'person'` targets.
 */
export async function searchBarrierTargetsRecord(
  input: {
    readonly targetType: InformationBarrierTargetType;
    readonly query: string;
    readonly limit?: number;
  },
  actorId: string,
  options?: BarrierServiceCallOptions,
): Promise<
  | { readonly ok: true; readonly items: readonly BarrierTargetSearchItem[] }
  | BarrierServiceFailure
> {
  try {
    const actorCtx = await loadBarrierActorContext(actorId, options);
    if (!actorCtx.permSet.permissions.has('barrier:view')) {
      return buildActionDenied(
        'FORBIDDEN',
        'You need "barrier:view" permission (Risk & Compliance or Managing Partner) to search barrier targets.',
      );
    }

    if (!input || !VALID_BARRIER_TARGET_TYPES.has(input.targetType)) {
      return failBarrierService(
        'BARRIER_TARGET_INVALID',
        'Target type must be matter, person, organisation, or document.',
        400,
      );
    }
    const rawQuery = typeof input.query === 'string' ? input.query : '';
    if (rawQuery.length > 200) {
      return failBarrierService(
        'BARRIER_VALIDATION_ERROR',
        'Search query must be 200 characters or fewer.',
        400,
      );
    }
    const query = rawQuery.trim();
    const limit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.max(1, Math.min(25, Math.floor(input.limit)))
        : 20;
    const hasRestrictedMatterAccess = actorCtx.permSet.permissions.has(
      'matter:restricted:access',
    );

    if (input.targetType === 'matter') {
      const matters = await getMatterRepository().searchVisibleMatters<Matter>(
        actorCtx.ctx,
        query,
        {
          viewerId: actorCtx.actor.id,
          hasRestrictedMatterAccess,
          includeMerged: false,
          limit,
        },
      );
      return {
        ok: true,
        items: matters.slice(0, limit).map((m) => ({
          targetType: 'matter' as const,
          targetId: m.id,
          label: [m.matterNumber, m.title].filter(Boolean).join(' — ') || m.id,
          subtitle: m.hasEthicalWall ? 'Matter (restricted)' : 'Matter',
        })),
      };
    }

    if (input.targetType === 'person') {
      const peopleFound = await getPartyRepository().searchPeople<Person>(
        actorCtx.ctx,
        query,
        {
          includeMerged: false,
          excludeEmployeesAndLeavers: true,
          limit,
        },
      );
      return {
        ok: true,
        items: peopleFound
          .filter(
            (p) =>
              !p.mergedIntoId &&
              !p.isEmployee &&
              !p.employment &&
              !isLeaverPerson(p),
          )
          .slice(0, limit)
          .map((p) => ({
            targetType: 'person' as const,
            targetId: p.id,
            label: `${personDisplayName(p)} (${p.id})`,
            subtitle: p.jobTitle?.trim() || 'Individual client',
          })),
      };
    }

    if (input.targetType === 'organisation') {
      const orgsFound =
        await getPartyRepository().searchOrganisations<Organisation>(
          actorCtx.ctx,
          query,
          {
            includeMerged: false,
            limit,
          },
        );
      return {
        ok: true,
        items: orgsFound
          .filter((o) => !o.mergedIntoId)
          .slice(0, limit)
          .map((o) => ({
            targetType: 'organisation' as const,
            targetId: o.id,
            label: `${o.legalName || o.id} (${o.id})`,
            subtitle: o.companyNumber?.trim()
              ? `Company ${o.companyNumber.trim()}`
              : 'Client organisation',
          })),
      };
    }

    const docsPage = await new TenantDocumentRepository().listVisibleDocumentsPage(
      actorCtx.ctx,
      {
        viewerId: actorCtx.actor.id,
        hasRestrictedMatterAccess,
        query,
        limit,
        offset: 0,
      },
    );
    return {
      ok: true,
      items: docsPage.items.slice(0, limit).map((d) => ({
        targetType: 'document' as const,
        targetId: d.id,
        label:
          [d.title, d.fileName].filter(Boolean).join(' — ') ||
          d.title ||
          d.fileName ||
          d.id,
        subtitle: d.documentType?.trim() || 'Generated document',
      })),
    };
  } catch (err) {
    return mapBarrierWriteErrorToFailure(err);
  }
}

/**
 * Verifies whether an actor may access all subject links attached to a register
 * record (`matterId`, `personId`, `organisationId`, and `enquiryId`). Matches SQL
 * visibility in `buildRegisterRecordVisibleSqlPredicate` so read, create, edit,
 * and transition services never expose barrier-restricted client/enquiry links.
 */
export async function canActorAccessRegisterLinkedSubjects(params: {
  readonly ctx: TenantContext;
  readonly viewerId: string;
  readonly actor: Person;
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig?: RbacConfiguration;
  readonly hasRestrictedMatterAccess: boolean;
  readonly matterId?: string | null;
  readonly personId?: string | null;
  readonly organisationId?: string | null;
  readonly enquiryId?: string | null;
}): Promise<{
  readonly allowed: boolean;
  readonly deniedByMatter: boolean;
  readonly matter: Matter | null;
}> {
  const cleanMatterId = params.matterId?.trim() || '';
  const cleanPersonId = params.personId?.trim() || '';
  const cleanOrgId = params.organisationId?.trim() || '';
  const cleanEnquiryId = params.enquiryId?.trim() || '';

  if (!cleanMatterId && !cleanPersonId && !cleanOrgId && !cleanEnquiryId) {
    return { allowed: true, deniedByMatter: false, matter: null };
  }

  const barrierPromise =
    cleanMatterId || cleanPersonId || cleanOrgId
      ? hydrateViewerBarrierContext(params.ctx, params.viewerId, {
          matterIds: cleanMatterId ? [cleanMatterId] : [],
          personIds: cleanPersonId ? [cleanPersonId] : [],
          organisationIds: cleanOrgId ? [cleanOrgId] : [],
        })
      : Promise.resolve(null);

  const [barrierCtx, matter, visibleEnquiry] = await Promise.all([
    barrierPromise,
    cleanMatterId
      ? getMatterRepository().getMatterById<Matter>(params.ctx, cleanMatterId, {
          includeRestricted: true, // Reason: conflict barrier pre-check loads target matter to validate approver/target coherence before saving.
        })
      : Promise.resolve<Matter | null>(null),
    cleanEnquiryId
      ? getIntakeQuoteRepository().getEnquiryById(params.ctx, cleanEnquiryId, {
          viewerId: params.viewerId,
          hasRestrictedMatterAccess: params.hasRestrictedMatterAccess,
        })
      : Promise.resolve(null),
  ]);

  if (
    cleanMatterId &&
    (!matter ||
      !canPersonAccessMatter(
        matter,
        params.viewerId,
        params.actor,
        {
          allPeople: params.people,
          teams: params.teams,
          ...(params.rbacConfig ? { config: { rbac: params.rbacConfig } } : {}),
        },
        barrierCtx!,
      ))
  ) {
    return { allowed: false, deniedByMatter: true, matter: null };
  }
  if (
    cleanPersonId &&
    !canPersonAccessBarrierTarget('person', cleanPersonId, params.viewerId, barrierCtx!)
  ) {
    return { allowed: false, deniedByMatter: false, matter };
  }
  if (
    cleanOrgId &&
    !canPersonAccessBarrierTarget('organisation', cleanOrgId, params.viewerId, barrierCtx!)
  ) {
    return { allowed: false, deniedByMatter: false, matter };
  }
  if (cleanEnquiryId && !visibleEnquiry) {
    return { allowed: false, deniedByMatter: false, matter };
  }

  return { allowed: true, deniedByMatter: false, matter };
}

function collectCleanEnquiryIds(values: ReadonlyArray<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (clean.startsWith('ENQ-')) {
      out.add(clean);
    }
  }
  return Array.from(out);
}

/**
 * Collects every `ENQ-` identifier referenced by a matter save payload (`R925`),
 * separating already-persisted unchanged field references on `existing` from newly
 * introduced `input` references that must pass viewer visibility before promotion.
 */
export function collectMatterSaveEnquiryIds(
  input: {
    readonly sourceEnquiryId?: string | null;
    readonly clientId?: string | null;
    readonly additionalClientIds?: ReadonlyArray<string | null | undefined> | null;
    readonly instructingContactId?: string | null;
    readonly billingContactId?: string | null;
    readonly referrerContactId?: string | null;
    readonly parties?: ReadonlyArray<{ readonly linkedRecordId?: string | null }> | null;
    readonly conflictCheckRecord?: {
      readonly parties?: ReadonlyArray<{ readonly linkedRecordId?: string | null }> | null;
    } | null;
  },
  existing?: {
    readonly sourceEnquiryId?: string | null;
    readonly clientId?: string | null;
    readonly additionalClientIds?: ReadonlyArray<string | null | undefined> | null;
    readonly instructingContactId?: string | null;
    readonly billingContactId?: string | null;
    readonly referrerContactId?: string | null;
    readonly parties?: ReadonlyArray<{ readonly linkedRecordId?: string | null }> | null;
    readonly conflictCheckRecord?: {
      readonly parties?: ReadonlyArray<{ readonly linkedRecordId?: string | null }> | null;
    } | null;
  } | null,
): {
  readonly allEnquiryIds: string[];
  readonly newInputEnquiryIds: string[];
} {
  const resolvedParties = input.parties ?? existing?.parties ?? [];
  const resolvedConflictParties =
    input.conflictCheckRecord?.parties ?? existing?.conflictCheckRecord?.parties ?? [];
  const allEnquiryIds = collectCleanEnquiryIds([
    input.sourceEnquiryId,
    existing?.sourceEnquiryId,
    input.clientId,
    existing?.clientId,
    ...(input.additionalClientIds ?? existing?.additionalClientIds ?? []),
    input.instructingContactId,
    existing?.instructingContactId,
    input.billingContactId,
    existing?.billingContactId,
    input.referrerContactId,
    existing?.referrerContactId,
    ...resolvedParties.map((p) => p.linkedRecordId),
    ...resolvedConflictParties.map((p) => p.linkedRecordId),
  ]);

  const existingAdditional = new Set(collectCleanEnquiryIds(existing?.additionalClientIds ?? []));
  const existingPartyEnqs = new Set(
    collectCleanEnquiryIds((existing?.parties ?? []).map((p) => p.linkedRecordId)),
  );
  const existingConflictPartyEnqs = new Set(
    collectCleanEnquiryIds(
      (existing?.conflictCheckRecord?.parties ?? []).map((p) => p.linkedRecordId),
    ),
  );
  const newInputSet = new Set<string>();
  const addIfChanged = (incoming: string | null | undefined, persisted: string | null | undefined) => {
    const clean = typeof incoming === 'string' ? incoming.trim() : '';
    const prev = typeof persisted === 'string' ? persisted.trim() : '';
    if (clean.startsWith('ENQ-') && clean !== prev) {
      newInputSet.add(clean);
    }
  };
  addIfChanged(input.sourceEnquiryId, existing?.sourceEnquiryId);
  addIfChanged(input.clientId, existing?.clientId);
  addIfChanged(input.instructingContactId, existing?.instructingContactId);
  addIfChanged(input.billingContactId, existing?.billingContactId);
  addIfChanged(input.referrerContactId, existing?.referrerContactId);
  for (const clean of collectCleanEnquiryIds(input.additionalClientIds ?? [])) {
    if (!existingAdditional.has(clean)) newInputSet.add(clean);
  }
  for (const clean of collectCleanEnquiryIds((input.parties ?? []).map((p) => p.linkedRecordId))) {
    if (!existingPartyEnqs.has(clean)) newInputSet.add(clean);
  }
  for (const clean of collectCleanEnquiryIds(
    (input.conflictCheckRecord?.parties ?? []).map((p) => p.linkedRecordId),
  )) {
    if (!existingConflictPartyEnqs.has(clean)) newInputSet.add(clean);
  }

  return {
    allEnquiryIds,
    newInputEnquiryIds: Array.from(newInputSet),
  };
}

/**
 * Returns any newly submitted `ENQ-` IDs on matter save that are hidden from the
 * acting viewer or do not exist (`R925`), so callers fail with one generic error.
 */
export async function findHiddenOrMissingMatterSaveEnquiryIds(
  ctx: TenantContext,
  viewerId: string,
  newEnquiryIds: readonly string[],
  hasRestrictedMatterAccess: boolean,
): Promise<string[]> {
  if (newEnquiryIds.length === 0) return [];
  return getIntakeQuoteRepository().listHiddenEnquiryIds(ctx, viewerId, {
    ids: newEnquiryIds,
    hasRestrictedMatterAccess,
  });
}

/**
 * Collects all `ENQ-` references for a matter save and refuses newly linked
 * enquiry IDs that are hidden from the viewer or missing (`R925`), returning an
 * identical generic `NOT_FOUND` response in both cases so no barrier oracle leaks.
 */
export async function prepareMatterSaveEnquiryReferences(
  ctx: TenantContext,
  params: {
    readonly input: Parameters<typeof collectMatterSaveEnquiryIds>[0];
    readonly existing?: Parameters<typeof collectMatterSaveEnquiryIds>[1];
    readonly skipVisibilityCheck: boolean;
    readonly viewerId: string;
    readonly hasRestrictedMatterAccess: () => boolean;
  },
): Promise<{
  readonly allEnquiryIds: string[];
  readonly refusal: {
    readonly matter: null;
    readonly code: 'NOT_FOUND';
    readonly message: string;
    readonly errors: { readonly parties: string };
  } | null;
}> {
  const { allEnquiryIds, newInputEnquiryIds } = collectMatterSaveEnquiryIds(
    params.input,
    params.existing,
  );
  if (newInputEnquiryIds.length > 0 && !params.skipVisibilityCheck) {
    const hiddenOrMissing = await findHiddenOrMissingMatterSaveEnquiryIds(
      ctx,
      params.viewerId,
      newInputEnquiryIds,
      params.hasRestrictedMatterAccess(),
    );
    if (hiddenOrMissing.length > 0) {
      const message = 'One or more selected parties could not be found.';
      return {
        allEnquiryIds,
        refusal: { matter: null, code: 'NOT_FOUND', message, errors: { parties: message } },
      };
    }
  }
  return { allEnquiryIds, refusal: null };
}

/**
 * Refuses newly introduced non-`ENQ-` party references on matter save whose
 * target record is hidden from the viewer or does not exist (`R927`), using the
 * same generic `NOT_FOUND` response as `prepareMatterSaveEnquiryReferences`.
 */
export function findUnavailableMatterSavePartyRefusal(params: {
  readonly input: Parameters<typeof collectMatterSaveEnquiryIds>[0];
  readonly existing?: Parameters<typeof collectMatterSaveEnquiryIds>[1];
  readonly visiblePeople: ReadonlyArray<{ readonly id: string }>;
  readonly visibleOrganisations: ReadonlyArray<{ readonly id: string }>;
  readonly skipVisibilityCheck: boolean;
}): {
  readonly matter: null;
  readonly code: 'NOT_FOUND';
  readonly message: string;
  readonly errors: { readonly parties: string };
} | null {
  if (params.skipVisibilityCheck) return null;
  const visibleIds = new Set<string>([
    ...params.visiblePeople.map((p) => p.id),
    ...params.visibleOrganisations.map((o) => o.id),
  ]);
  const existingRefIdSet = new Set(
    [
      params.existing?.clientId,
      ...(params.existing?.additionalClientIds ?? []),
      params.existing?.instructingContactId,
      params.existing?.billingContactId,
      params.existing?.referrerContactId,
      ...(params.existing?.parties ?? []).map((p) => p.linkedRecordId),
      ...(params.existing?.conflictCheckRecord?.parties ?? []).map((p) => p.linkedRecordId),
    ]
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean),
  );
  const hasUnavailable = [
    params.input.clientId,
    ...(params.input.additionalClientIds ?? []),
    params.input.instructingContactId,
    params.input.billingContactId,
    params.input.referrerContactId,
    ...(params.input.parties ?? []).map((p) => p.linkedRecordId),
    ...(params.input.conflictCheckRecord?.parties ?? []).map((p) => p.linkedRecordId),
  ].some((raw) => {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    return (
      Boolean(clean) &&
      !clean.startsWith('ENQ-') &&
      !existingRefIdSet.has(clean) &&
      !visibleIds.has(clean)
    );
  });
  if (!hasUnavailable) return null;
  const message = 'One or more selected parties could not be found.';
  return { matter: null, code: 'NOT_FOUND', message, errors: { parties: message } };
}

/**
 * Collects every barrier target ID reachable from a task's linked matters, clients,
 * enquiries, quotes, people, organisations, and generated documents (plus document
 * cascade links) and hydrates per-candidate `ViewerBarrierContext` lookups (`R934`).
 */
export async function loadTaskTargetBarrierLookup(
  ctx: TenantContext,
  params: {
    readonly matters: readonly Matter[];
    readonly enquiries: readonly Enquiry[];
    readonly quotes: readonly Quote[];
    readonly candidateLinks: Task['linkedRecords'];
    readonly existingLinks?: Task['linkedRecords'];
    readonly documents: readonly GeneratedDocumentRecord[];
    readonly documentLinks: readonly DocumentLinkRecord[];
  },
): Promise<{
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly getRecipientBarrierContext: (personId: string) => ViewerBarrierContext;
}> {
  const matterIds = new Set<string>(params.matters.map((m) => m.id));
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const documentIds = new Set<string>(params.documents.map((d) => d.id));

  for (const m of params.matters) {
    if (m.clientId) {
      personIds.add(m.clientId);
      organisationIds.add(m.clientId);
    }
    for (const cid of m.additionalClientIds ?? []) {
      if (cid) {
        personIds.add(cid);
        organisationIds.add(cid);
      }
    }
  }
  for (const e of params.enquiries) {
    if (e.linkedPersonId) personIds.add(e.linkedPersonId);
    if (e.referrerPersonId) personIds.add(e.referrerPersonId);
    if (e.linkedOrganisationId) organisationIds.add(e.linkedOrganisationId);
    if (e.convertedMatterId) matterIds.add(e.convertedMatterId);
  }
  for (const q of params.quotes) {
    if (q.linkedPersonId) personIds.add(q.linkedPersonId);
    if (q.linkedOrganisationId) organisationIds.add(q.linkedOrganisationId);
    if (q.convertedMatterId) matterIds.add(q.convertedMatterId);
  }
  for (const doc of params.documents) {
    if (doc.primaryMatterId) matterIds.add(doc.primaryMatterId);
    if (doc.primaryClientId) {
      personIds.add(doc.primaryClientId);
      organisationIds.add(doc.primaryClientId);
    }
    if (doc.recipientPartyId) {
      personIds.add(doc.recipientPartyId);
      organisationIds.add(doc.recipientPartyId);
    }
  }
  for (const dl of params.documentLinks) {
    if (dl.entityType === 'matter') matterIds.add(dl.entityId);
    else if (dl.entityType === 'person') personIds.add(dl.entityId);
    else if (dl.entityType === 'organisation') organisationIds.add(dl.entityId);
  }
  for (const lr of [...params.candidateLinks, ...(params.existingLinks ?? [])]) {
    const rt = (lr as { recordType: string }).recordType;
    if (rt === 'matter') matterIds.add(lr.recordId);
    else if (rt === 'person') personIds.add(lr.recordId);
    else if (rt === 'organisation') organisationIds.add(lr.recordId);
    else if (rt === 'document') documentIds.add(lr.recordId);
  }

  const lookup = await loadActiveBarrierLookupForTargets(ctx, {
    matterIds: Array.from(matterIds),
    personIds: Array.from(personIds),
    organisationIds: Array.from(organisationIds),
    documentIds: Array.from(documentIds),
  });
  return {
    activeBarriers: lookup.activeBarriers,
    getRecipientBarrierContext: lookup.getRecipientBarrierContext,
  };
}

/**
 * Validates that every task assignee (and at least one active team member when
 * assigned to a team on restricted or barrier-protected links) has access to every
 * linked matter, draft/barriered enquiry, quote, person, organisation, key date,
 * and document (`R509` / `R934`).
 */
export function validateTaskAssigneesAndTeamAccess(params: {
  readonly tenantId: string;
  readonly existing: Task | null;
  readonly candidateLinks: Task['linkedRecords'];
  readonly effectiveLinkedKeyDateId: string | null;
  readonly matters: readonly Matter[];
  readonly linkedMatters: readonly Matter[];
  readonly enquiries: readonly Enquiry[];
  readonly linkedEnquiriesList: readonly Enquiry[];
  readonly quotes: readonly Quote[];
  readonly loadedKeyDateById: ReadonlyMap<string, KeyDate>;
  readonly documents: readonly GeneratedDocumentRecord[];
  readonly documentLinks: readonly DocumentLinkRecord[];
  readonly people: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly targetAssigneeIds: readonly string[];
  readonly targetTeamId: string | null;
  readonly activeBarriers: readonly InformationBarrierRecord[];
  readonly getCandidateBarrierCtx: (personId: string) => ViewerBarrierContext;
  readonly existingMatterIds: ReadonlySet<string>;
  readonly existingEnquiryIds: ReadonlySet<string>;
  readonly internalSystemStep: boolean;
}): ({ error: string } & ActionDenied) | null {
  const {
    tenantId,
    existing,
    candidateLinks,
    matters,
    linkedMatters,
    enquiries,
    linkedEnquiriesList,
    quotes,
    documents,
    documentLinks,
    people,
    teams,
    rbacConfig,
    targetAssigneeIds,
    targetTeamId,
    activeBarriers,
    getCandidateBarrierCtx,
    existingMatterIds,
    existingEnquiryIds,
    internalSystemStep,
  } = params;

  const matterById = new Map(matters.map((m) => [m.id, m] as const));
  const enquiryById = new Map(enquiries.map((e) => [e.id, e] as const));
  const quoteById = new Map(quotes.map((q) => [q.id, q] as const));
  const docById = new Map(documents.map((d) => [d.id, d] as const));
  const docLinksByDocId = new Map<string, DocumentLinkRecord[]>();
  for (const dl of documentLinks) {
    const arr = docLinksByDocId.get(dl.documentId) ?? [];
    arr.push(dl);
    docLinksByDocId.set(dl.documentId, arr);
  }

  const linkedQuoteMap = new Map<string, Quote>();
  const linkedPersonIdSet = new Set<string>();
  const linkedOrgIdSet = new Set<string>();
  const linkedDocIdSet = new Set<string>();
  for (const lr of candidateLinks) {
    const rt = (lr as { recordType: string }).recordType;
    if (rt === 'quote') {
      const q = quoteById.get(lr.recordId);
      if (q) linkedQuoteMap.set(q.id, q);
    } else if (rt === 'person' && lr.recordId) {
      linkedPersonIdSet.add(lr.recordId);
    } else if (rt === 'organisation' && lr.recordId) {
      linkedOrgIdSet.add(lr.recordId);
    } else if (rt === 'document' && lr.recordId) {
      linkedDocIdSet.add(lr.recordId);
    }
  }
  const linkedQuotesList = Array.from(linkedQuoteMap.values());
  const linkedPersonIds = Array.from(linkedPersonIdSet);
  const linkedOrgIds = Array.from(linkedOrgIdSet);
  const linkedDocumentIds = Array.from(linkedDocIdSet);

  const existingQuoteIds = new Set<string>();
  const existingPersonIds = new Set<string>();
  const existingOrgIds = new Set<string>();
  const existingDocumentIds = new Set<string>();
  const existingAssigneeSet = new Set(
    existing
      ? existing.assignedPersonIds ?? (existing.assignedPersonId ? [existing.assignedPersonId] : [])
      : [],
  );
  if (existing) {
    for (const lr of existing.linkedRecords ?? []) {
      const rt = (lr as { recordType: string }).recordType;
      if (rt === 'quote') existingQuoteIds.add(lr.recordId);
      else if (rt === 'person') existingPersonIds.add(lr.recordId);
      else if (rt === 'organisation') existingOrgIds.add(lr.recordId);
      else if (rt === 'document') existingDocumentIds.add(lr.recordId);
    }
  }

  const canCandidateAccessMatter = (
    m: Matter,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean =>
    canPersonAccessMatter(
      m,
      candidateId,
      candidate,
      { allPeople: people, teams, config: { rbac: rbacConfig }, tenantId },
      bCtx,
    );

  const canCandidateAccessPartyId = (
    targetType: 'person' | 'organisation',
    id: string | null | undefined,
    candidateId: string,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    const clean = typeof id === 'string' ? id.trim() : '';
    if (!clean) return true;
    return canPersonAccessBarrierTarget(targetType, clean, candidateId, bCtx);
  };

  const canCandidateAccessEnquiry = (
    le: Enquiry,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): 'ok' | 'draft' | 'barrier' => {
    if (le.status === 'Draft' && le.createdById !== candidateId && le.takenById !== candidateId) {
      return 'draft';
    }
    if (!canCandidateAccessPartyId('person', le.linkedPersonId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (!canCandidateAccessPartyId('person', le.referrerPersonId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (!canCandidateAccessPartyId('organisation', le.linkedOrganisationId, candidateId, bCtx)) {
      return 'barrier';
    }
    if (le.convertedMatterId) {
      const cm = matterById.get(le.convertedMatterId);
      if (cm && !canCandidateAccessMatter(cm, candidateId, candidate, bCtx)) return 'barrier';
    }
    for (const m of matters) {
      if (m.sourceEnquiryId === le.id && !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) {
        return 'barrier';
      }
    }
    return 'ok';
  };

  const canCandidateAccessQuote = (
    q: Quote,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    if (!canCandidateAccessPartyId('person', q.linkedPersonId, candidateId, bCtx)) return false;
    if (!canCandidateAccessPartyId('organisation', q.linkedOrganisationId, candidateId, bCtx)) {
      return false;
    }
    if (q.linkedEnquiryId) {
      const le = enquiryById.get(q.linkedEnquiryId);
      if (le && canCandidateAccessEnquiry(le, candidateId, candidate, bCtx) !== 'ok') return false;
    }
    if (q.convertedMatterId) {
      const cm = matterById.get(q.convertedMatterId);
      if (cm && !canCandidateAccessMatter(cm, candidateId, candidate, bCtx)) return false;
    }
    for (const m of matters) {
      if (m.sourceQuoteId === q.id && !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) {
        return false;
      }
    }
    return true;
  };

  const canCandidateAccessDocument = (
    docId: string,
    candidateId: string,
    candidate: Person | null,
    bCtx: ViewerBarrierContext,
  ): boolean => {
    if (!canPersonAccessBarrierTarget('document', docId, candidateId, bCtx)) return false;
    const doc = docById.get(docId);
    if (!doc || doc.isDeleted) return false;
    if (doc.primaryMatterId) {
      const pm = matterById.get(doc.primaryMatterId);
      if (!pm || !canCandidateAccessMatter(pm, candidateId, candidate, bCtx)) return false;
    }
    if (doc.primaryEnquiryId) {
      const pe = enquiryById.get(doc.primaryEnquiryId);
      if (!pe || canCandidateAccessEnquiry(pe, candidateId, candidate, bCtx) !== 'ok') {
        return false;
      }
    }
    if (doc.primaryClientId) {
      if (
        !canCandidateAccessPartyId('person', doc.primaryClientId, candidateId, bCtx) ||
        !canCandidateAccessPartyId('organisation', doc.primaryClientId, candidateId, bCtx)
      ) {
        return false;
      }
    }
    if (doc.recipientPartyId) {
      if (
        !canCandidateAccessPartyId('person', doc.recipientPartyId, candidateId, bCtx) ||
        !canCandidateAccessPartyId('organisation', doc.recipientPartyId, candidateId, bCtx)
      ) {
        return false;
      }
    }
    for (const dl of docLinksByDocId.get(docId) ?? []) {
      if (dl.entityType === 'matter') {
        const m = matterById.get(dl.entityId);
        if (!m || !canCandidateAccessMatter(m, candidateId, candidate, bCtx)) return false;
      } else if (dl.entityType === 'enquiry') {
        const e = enquiryById.get(dl.entityId);
        if (!e || canCandidateAccessEnquiry(e, candidateId, candidate, bCtx) !== 'ok') return false;
      } else if (dl.entityType === 'person' || dl.entityType === 'organisation') {
        if (!canCandidateAccessPartyId(dl.entityType, dl.entityId, candidateId, bCtx)) return false;
      }
    }
    return true;
  };

  const linkedRecordBarrierDenial = () => {
    const msg =
      'Selected assignee cannot be assigned to this task because they do not have access to one or more linked records.';
    return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
  };

  for (const pid of targetAssigneeIds) {
    const isExistingAssignee = Boolean(existing && existingAssigneeSet.has(pid));
    const assignee = people.find((p) => p.id === pid) ?? null;
    const assigneeBarrierCtx = getCandidateBarrierCtx(pid);

    for (const lm of linkedMatters) {
      if (isExistingAssignee && existingMatterIds.has(lm.id)) continue;
      if (!canCandidateAccessMatter(lm, pid, assignee, assigneeBarrierCtx)) {
        const msg = `Selected assignee does not have access to restricted matter "${lm.id}".`;
        return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
      }
    }
    for (const le of linkedEnquiriesList) {
      if (isExistingAssignee && existingEnquiryIds.has(le.id)) continue;
      const status = canCandidateAccessEnquiry(le, pid, assignee, assigneeBarrierCtx);
      if (status === 'draft') {
        const msg = `Selected assignee does not have access to personal draft enquiry "${le.id}".`;
        return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
      }
      if (status === 'barrier') {
        return linkedRecordBarrierDenial();
      }
    }
    for (const lq of linkedQuotesList) {
      if (isExistingAssignee && existingQuoteIds.has(lq.id)) continue;
      if (!canCandidateAccessQuote(lq, pid, assignee, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const lpId of linkedPersonIds) {
      if (isExistingAssignee && existingPersonIds.has(lpId)) continue;
      if (!canCandidateAccessPartyId('person', lpId, pid, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const loId of linkedOrgIds) {
      if (isExistingAssignee && existingOrgIds.has(loId)) continue;
      if (!canCandidateAccessPartyId('organisation', loId, pid, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
    for (const ldId of linkedDocumentIds) {
      if (isExistingAssignee && existingDocumentIds.has(ldId)) continue;
      if (!canCandidateAccessDocument(ldId, pid, assignee, assigneeBarrierCtx)) {
        return linkedRecordBarrierDenial();
      }
    }
  }

  const isMatterRestrictedLink = (m: Matter) =>
    Boolean(m.isStaffMatter) ||
    Boolean(m.hasEthicalWall) ||
    (Array.isArray(m.restrictedAccessUserIds) && m.restrictedAccessUserIds.length > 0);
  const hasAnyBarrieredLink = activeBarriers.length > 0;
  const hasRestrictedLink =
    linkedMatters.some(isMatterRestrictedLink) ||
    linkedEnquiriesList.some((e) => e.status === 'Draft') ||
    hasAnyBarrieredLink;
  const hasNewlyAddedLink =
    linkedMatters.some((m) => !existingMatterIds.has(m.id)) ||
    linkedEnquiriesList.some((e) => !existingEnquiryIds.has(e.id)) ||
    linkedQuotesList.some((q) => !existingQuoteIds.has(q.id)) ||
    linkedPersonIds.some((id) => !existingPersonIds.has(id)) ||
    linkedOrgIds.some((id) => !existingOrgIds.has(id)) ||
    linkedDocumentIds.some((id) => !existingDocumentIds.has(id));
  const hasNewlyAddedRestrictedLink =
    linkedMatters.some((m) => !existingMatterIds.has(m.id) && isMatterRestrictedLink(m)) ||
    linkedEnquiriesList.some((e) => !existingEnquiryIds.has(e.id) && e.status === 'Draft') ||
    (hasAnyBarrieredLink && hasNewlyAddedLink);
  const shouldCheckTargetTeam =
    !existing ||
    targetTeamId !== (existing.assignedTeamId ?? null) ||
    hasNewlyAddedRestrictedLink;

  if (!internalSystemStep && targetTeamId && hasRestrictedLink && shouldCheckTargetTeam) {
    const targetTeam = teams.find((tm) => tm.id === targetTeamId && tm.active);
    const candidateMembers = targetTeam
      ? Array.from(new Set([...targetTeam.memberIds, ...targetTeam.leadIds]))
      : [];
    const hasPermittedTeamMember = candidateMembers.some((mid) => {
      const member = people.find(
        (p) =>
          p.id === mid &&
          p.isEmployee &&
          !p.mergedIntoId &&
          p.recordStatusId !== 'record_status.archived' &&
          !isLeaverPerson(p),
      );
      if (!member) return false;
      const memberBarrierCtx = getCandidateBarrierCtx(mid);
      if (linkedMatters.some((lm) => !canCandidateAccessMatter(lm, mid, member, memberBarrierCtx))) {
        return false;
      }
      if (
        linkedEnquiriesList.some(
          (le) => canCandidateAccessEnquiry(le, mid, member, memberBarrierCtx) !== 'ok',
        )
      ) {
        return false;
      }
      if (linkedQuotesList.some((lq) => !canCandidateAccessQuote(lq, mid, member, memberBarrierCtx))) {
        return false;
      }
      if (linkedPersonIds.some((id) => !canCandidateAccessPartyId('person', id, mid, memberBarrierCtx))) {
        return false;
      }
      if (linkedOrgIds.some((id) => !canCandidateAccessPartyId('organisation', id, mid, memberBarrierCtx))) {
        return false;
      }
      if (
        linkedDocumentIds.some(
          (docId) => !canCandidateAccessDocument(docId, mid, member, memberBarrierCtx),
        )
      ) {
        return false;
      }
      return true;
    });
    if (!hasPermittedTeamMember) {
      const msg = linkedMatters.some(isMatterRestrictedLink)
        ? 'The selected team has no permitted members who can access the linked restricted matter.'
        : 'The selected team has no permitted members who can access the linked restricted records.';
      return { ...buildActionDenied('FORBIDDEN', msg), error: msg };
    }
  }

  return null;
}

export {
  extractEffectiveBarrierAllowedUserIds,
  type FirmAuditEntryInput,
};
