/**
 * Core Information Barrier Types, Single Participant Rule & Evaluation (`core/src/domain/rbac/barriers.ts`).
 *
 * Implements ADR 0044 (§§3.1, 4.1–4.5, `S1-D12`, `R884`, `R886`, `R888`, `R899`, Decisions 7–10, 17):
 * - Defines the canonical named matter participant list ONCE in TypeScript + SQL fragment form
 *   (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `teamMemberIds` — NEVER `relationshipPartnerId`).
 * - Defines the nominal branded `ViewerBarrierContext` so compile-time type checking enforces
 *   explicit barrier hydration across every matter/document/visibility helper (`R884`), plus
 *   `NO_BARRIERS_SYSTEM_CONTEXT` strictly for AST-guarded non-user system paths.
 * - Evaluates strict S1-D12 precedence (`deny` beats everything; every covering active barrier requires
 *   explicit `allow`; zero `matter:restricted:access` or admin bypass).
 */

import type {
  InformationBarrierRecord,
  InformationBarrierSourceKind,
  InformationBarrierTargetType,
} from '../../api/index';

/**
 * Single canonical list of matter participant fields across TypeScript (`canAccessMatter`),
 * SQL (`visibilitySql.ts`), migration `0031` backfill, and SharePoint folder compilation (`R899`, Decision 17).
 *
 * `relationshipPartnerId` (and legacy `originatingSolicitorId` / `responsibleSolicitorId` fields) are
 * intentionally excluded.
 */
export const MATTER_NAMED_PARTICIPANT_FIELDS = Object.freeze([
  'responsiblePartnerId',
  'supervisingPartnerId',
  'leadFeeEarnerId',
  'teamMemberIds',
] as const);

/**
 * Scalar SQL column names in `public.matters` corresponding to single-valued entries in
 * `MATTER_NAMED_PARTICIPANT_FIELDS`, paired with JSON array `MATTER_NAMED_PARTICIPANT_TEAM_JSON_PATH`.
 */
export const MATTER_NAMED_PARTICIPANT_SQL_COLUMNS = Object.freeze([
  'responsible_partner_id',
  'supervisor_id',
  'responsible_fee_earner_id',
] as const);

export const MATTER_NAMED_PARTICIPANT_TEAM_JSON_PATH =
  "opening_record_json->'teamMemberIds'" as const;

export interface MatterNamedParticipantFieldsRecord {
  readonly responsiblePartnerId?: string | null;
  readonly supervisingPartnerId?: string | null;
  readonly leadFeeEarnerId?: string | null;
  readonly teamMemberIds?: readonly string[] | null;
}

/**
 * Extracts unique, trimmed named matter participant IDs strictly from the canonical
 * `MATTER_NAMED_PARTICIPANT_FIELDS` list (`responsiblePartnerId`, `supervisingPartnerId`,
 * `leadFeeEarnerId`, and `teamMemberIds` only).
 */
export function extractMatterNamedParticipantIds(
  matter: MatterNamedParticipantFieldsRecord | null | undefined,
): string[] {
  if (!matter) return [];
  const seen = new Set<string>();
  const addId = (raw: string | null | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) seen.add(trimmed);
  };
  addId(matter.responsiblePartnerId);
  addId(matter.supervisingPartnerId);
  addId(matter.leadFeeEarnerId);
  if (Array.isArray(matter.teamMemberIds)) {
    for (const id of matter.teamMemberIds) {
      addId(id);
    }
  }
  return Array.from(seen);
}

/**
 * Returns `true` iff `viewerId` holds one of the canonical named participant roles on `matter` (`R899`).
 */
export function isViewerNamedMatterParticipant(
  matter: MatterNamedParticipantFieldsRecord | null | undefined,
  viewerId: string,
): boolean {
  const cleanViewer = viewerId.trim();
  if (!cleanViewer || !matter) return false;
  return extractMatterNamedParticipantIds(matter).includes(cleanViewer);
}

/**
 * Generates the single canonical PostgreSQL boolean expression checking whether `viewerExpr`
 * (for example `$2::text`) matches one of the named participant columns on table alias `alias`.
 */
export function buildMatterNamedParticipantSqlCondition(
  alias: string,
  viewerExpr: string,
): string {
  const scalarChecks = MATTER_NAMED_PARTICIPANT_SQL_COLUMNS.map(
    (col) => `COALESCE(${alias}.${col}, '') = ${viewerExpr}`,
  );
  const teamPath = `${alias}.${MATTER_NAMED_PARTICIPANT_TEAM_JSON_PATH}`;
  return `(
    ${scalarChecks.join('\n    OR ')}
    OR (
      jsonb_typeof(${teamPath}) = 'array'
      AND COALESCE((${teamPath}) ? ${viewerExpr}, FALSE)
    )
  )`;
}

/**
 * Generates the single canonical PostgreSQL set-returning query extracting distinct non-empty
 * named participant IDs from row alias `alias` for `0031` ethical-wall migration backfill (`R888`, `R899`).
 */
export function buildMatterNamedParticipantIdsSubquerySql(alias: string): string {
  const scalarSelects = MATTER_NAMED_PARTICIPANT_SQL_COLUMNS.map(
    (col) =>
      `SELECT ${alias}.${col} AS person_id FROM (VALUES (1)) AS _p_${col} WHERE ${alias}.${col} IS NOT NULL AND length(trim(${alias}.${col})) > 0`,
  );
  const teamPath = `${alias}.${MATTER_NAMED_PARTICIPANT_TEAM_JSON_PATH}`;
  const teamSelect = `SELECT tm.person_id AS person_id FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${teamPath}) = 'array' THEN ${teamPath} ELSE '[]'::jsonb END) AS tm(person_id) WHERE length(trim(tm.person_id)) > 0`;
  return `(
    ${[...scalarSelects, teamSelect].join('\n    UNION\n    ')}
  )`;
}

declare const VIEWER_BARRIER_CONTEXT_BRAND: unique symbol;

export interface ViewerTargetBarrierEvaluation {
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
  readonly hasActiveBarrier: boolean;
  readonly allowed: boolean;
  readonly explicitlyDenied: boolean;
  readonly blockingBarrierIds: readonly string[];
  readonly sourceKinds: readonly InformationBarrierSourceKind[];
}

export interface ViewerBarrierContext {
  readonly [VIEWER_BARRIER_CONTEXT_BRAND]: true;
  readonly tenantId: string;
  readonly viewerId: string;
  readonly isSystemNoBarriers: boolean;
  readonly coveredTargetKeys: ReadonlySet<string>;
  readonly evaluationsByTargetKey: ReadonlyMap<
    string,
    ViewerTargetBarrierEvaluation
  >;
}

export function toBarrierTargetKey(
  targetType: InformationBarrierTargetType,
  targetId: string,
): string {
  return `${targetType}:${targetId}`;
}

export interface BarrierTargetLookupIds {
  readonly matterIds: string[];
  readonly personIds: string[];
  readonly organisationIds: string[];
  readonly documentIds: string[];
}

export interface CollectBarrierTargetKeysInput {
  readonly matters?: ReadonlyArray<{
    readonly id?: string | null;
    readonly clientId?: string | null;
    readonly clientType?: 'person' | 'organisation' | null;
    readonly additionalClientIds?: readonly string[] | null;
  }>;
  readonly enquiries?: ReadonlyArray<{
    readonly convertedMatterId?: string | null;
    readonly linkedPersonId?: string | null;
    readonly linkedOrganisationId?: string | null;
  }>;
  readonly quotes?: ReadonlyArray<{
    readonly convertedMatterId?: string | null;
    readonly linkedPersonId?: string | null;
    readonly linkedOrganisationId?: string | null;
  }>;
  readonly tasks?: ReadonlyArray<{
    readonly linkedRecords?: ReadonlyArray<{
      readonly recordType: string;
      readonly recordId?: string | null;
    }> | null;
  }>;
  readonly documents?: ReadonlyArray<{
    readonly id?: string | null;
    readonly primaryMatterId?: string | null;
    readonly primaryClientId?: string | null;
    readonly recipientPartyId?: string | null;
  }>;
  readonly documentLinks?: ReadonlyArray<{
    readonly documentId?: string | null;
    readonly entityType: string;
    readonly entityId?: string | null;
  }>;
  readonly people?: ReadonlyArray<{ readonly id?: string | null }>;
  readonly organisations?: ReadonlyArray<{ readonly id?: string | null }>;
  readonly matterIds?: readonly (string | null | undefined)[];
  readonly personIds?: readonly (string | null | undefined)[];
  readonly organisationIds?: readonly (string | null | undefined)[];
  readonly documentIds?: readonly (string | null | undefined)[];
}

/**
 * Shared R915 helper collecting every matter, person, organisation, and document barrier
 * target ID referenced by a bounded batch of records so every `buildRecordVisibility`,
 * `canPersonAccessBarrierTarget`, `canAccessMatter`, and `canActorAccessGeneratedDocument`
 * caller hydrates the full target-key closure in one canonical shape.
 */
export function collectBarrierTargetKeysForRecords(
  input: CollectBarrierTargetKeysInput,
): BarrierTargetLookupIds {
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const organisationIds = new Set<string>();
  const documentIds = new Set<string>();

  const add = (set: Set<string>, raw: string | null | undefined) => {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (clean) set.add(clean);
  };
  const addUntypedClient = (raw: string | null | undefined) => {
    add(personIds, raw);
    add(organisationIds, raw);
  };

  for (const rawId of input.matterIds ?? []) add(matterIds, rawId);
  for (const rawId of input.personIds ?? []) add(personIds, rawId);
  for (const rawId of input.organisationIds ?? []) add(organisationIds, rawId);
  for (const rawId of input.documentIds ?? []) add(documentIds, rawId);

  for (const m of input.matters ?? []) {
    add(matterIds, m?.id);
    if (m?.clientType === 'person') {
      add(personIds, m.clientId);
    } else if (m?.clientType === 'organisation') {
      add(organisationIds, m.clientId);
    } else {
      addUntypedClient(m?.clientId);
    }
    if (Array.isArray(m?.additionalClientIds)) {
      for (const addId of m.additionalClientIds) {
        addUntypedClient(addId);
      }
    }
  }

  for (const e of input.enquiries ?? []) {
    add(matterIds, e?.convertedMatterId);
    add(personIds, e?.linkedPersonId);
    add(organisationIds, e?.linkedOrganisationId);
  }

  for (const q of input.quotes ?? []) {
    add(matterIds, q?.convertedMatterId);
    add(personIds, q?.linkedPersonId);
    add(organisationIds, q?.linkedOrganisationId);
  }

  for (const t of input.tasks ?? []) {
    for (const lr of t?.linkedRecords ?? []) {
      if (!lr?.recordId) continue;
      if (lr.recordType === 'matter') add(matterIds, lr.recordId);
      else if (lr.recordType === 'person') add(personIds, lr.recordId);
      else if (lr.recordType === 'organisation') add(organisationIds, lr.recordId);
      else if (lr.recordType === 'document') add(documentIds, lr.recordId);
    }
  }

  for (const d of input.documents ?? []) {
    add(documentIds, d?.id);
    add(matterIds, d?.primaryMatterId);
    addUntypedClient(d?.primaryClientId);
    addUntypedClient(d?.recipientPartyId);
  }

  for (const link of input.documentLinks ?? []) {
    add(documentIds, link?.documentId);
    if (link?.entityType === 'matter') add(matterIds, link.entityId);
    else if (link?.entityType === 'person') add(personIds, link.entityId);
    else if (link?.entityType === 'organisation') {
      add(organisationIds, link.entityId);
    }
  }

  for (const p of input.people ?? []) add(personIds, p?.id);
  for (const o of input.organisations ?? []) add(organisationIds, o?.id);

  return {
    matterIds: Array.from(matterIds),
    personIds: Array.from(personIds),
    organisationIds: Array.from(organisationIds),
    documentIds: Array.from(documentIds),
  };
}

/**
 * Internal constructor reserved for `TenantInformationBarrierRepository` and
 * `buildPerPersonBarrierContextLookup` (and controlled unit tests).
 * Do NOT export from `@platform/core-api`.
 */
export function createViewerBarrierContextInternal(params: {
  readonly tenantId: string;
  readonly viewerId: string;
  readonly coveredTargetKeys?: ReadonlySet<string> | readonly string[];
  readonly evaluations?: readonly ViewerTargetBarrierEvaluation[];
}): ViewerBarrierContext {
  const coveredSet: Set<string> =
    params.coveredTargetKeys instanceof Set
      ? new Set<string>(params.coveredTargetKeys)
      : new Set<string>(params.coveredTargetKeys ?? []);
  const map = new Map<string, ViewerTargetBarrierEvaluation>();
  for (const evaluation of params.evaluations ?? []) {
    const key = toBarrierTargetKey(evaluation.targetType, evaluation.targetId);
    coveredSet.add(key);
    map.set(key, Object.freeze({ ...evaluation }));
  }
  return Object.freeze({
    tenantId: params.tenantId,
    viewerId: params.viewerId,
    isSystemNoBarriers: false,
    coveredTargetKeys: coveredSet,
    evaluationsByTargetKey: map,
  }) as unknown as ViewerBarrierContext;
}

/**
 * Non-user system barrier context permitted ONLY at AST-guarded internal system call sites
 * (`noBarriersSystemContextGuard.test.ts`, `R884`). Never use on paths that return records
 * or send notifications to users.
 */
export const NO_BARRIERS_SYSTEM_CONTEXT: ViewerBarrierContext = Object.freeze({
  tenantId: '__system__',
  viewerId: '__system__',
  isSystemNoBarriers: true,
  coveredTargetKeys: new Set<string>(),
  evaluationsByTargetKey: new Map<string, ViewerTargetBarrierEvaluation>(),
}) as unknown as ViewerBarrierContext;

export interface TargetBarrierAccessResult {
  readonly hasActiveBarrier: boolean;
  readonly allowed: boolean;
  readonly explicitlyDenied: boolean;
  readonly blockingBarrierIds: readonly string[];
  readonly sourceKinds: readonly InformationBarrierSourceKind[];
}

/**
 * Evaluates S1-D12 barrier access for `(targetType, targetId)` under a required `ViewerBarrierContext`.
 *
 * Fails closed (`allowed: false`) if the context is missing, corresponds to a different `viewerId`,
 * or was not hydrated for the requested target (`coveredTargetKeys`) when `isSystemNoBarriers` is false.
 */
export function evaluateTargetBarrierAccess(
  barrierContext: ViewerBarrierContext | null | undefined,
  targetType: InformationBarrierTargetType,
  targetId: string,
  expectedViewerId?: string,
): TargetBarrierAccessResult {
  if (!barrierContext) {
    return {
      hasActiveBarrier: true,
      allowed: false,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    };
  }
  if (barrierContext.isSystemNoBarriers) {
    return {
      hasActiveBarrier: false,
      allowed: true,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    };
  }
  if (
    expectedViewerId &&
    barrierContext.viewerId &&
    expectedViewerId !== barrierContext.viewerId
  ) {
    return {
      hasActiveBarrier: true,
      allowed: false,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    };
  }
  const key = toBarrierTargetKey(targetType, targetId);
  if (!barrierContext.coveredTargetKeys.has(key)) {
    return {
      hasActiveBarrier: true,
      allowed: false,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    };
  }
  const evaluation = barrierContext.evaluationsByTargetKey.get(key);
  if (!evaluation || !evaluation.hasActiveBarrier) {
    return {
      hasActiveBarrier: false,
      allowed: true,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    };
  }
  return {
    hasActiveBarrier: true,
    allowed: evaluation.allowed,
    explicitlyDenied: evaluation.explicitlyDenied,
    blockingBarrierIds: evaluation.blockingBarrierIds,
    sourceKinds: evaluation.sourceKinds,
  };
}

export function evaluateMatterBarrierAccess(
  barrierContext: ViewerBarrierContext | null | undefined,
  matterId: string,
  expectedViewerId?: string,
): TargetBarrierAccessResult {
  return evaluateTargetBarrierAccess(
    barrierContext,
    'matter',
    matterId,
    expectedViewerId,
  );
}

/**
 * Evaluates a set of active barriers covering one target for `viewerId` under strict S1-D12:
 * - explicit `'deny'` on ANY covering active barrier -> `allowed: false, explicitlyDenied: true`;
 * - `'allow'` required on EVERY covering active barrier -> missing on any barrier rejects.
 */
export function evaluateBarriersListForViewer(
  targetType: InformationBarrierTargetType,
  targetId: string,
  viewerId: string,
  activeBarriersForTarget: readonly Pick<
    InformationBarrierRecord,
    'id' | 'status' | 'sourceKind' | 'principals'
  >[],
): ViewerTargetBarrierEvaluation {
  const active = activeBarriersForTarget.filter((b) => b.status === 'active');
  if (active.length === 0) {
    return Object.freeze({
      targetType,
      targetId,
      hasActiveBarrier: false,
      allowed: true,
      explicitlyDenied: false,
      blockingBarrierIds: [],
      sourceKinds: [],
    });
  }

  let explicitlyDenied = false;
  const blockingBarrierIds: string[] = [];
  const sourceKinds = new Set<InformationBarrierSourceKind>();

  for (const barrier of active) {
    sourceKinds.add(barrier.sourceKind);
    const hasDeny = barrier.principals.some(
      (p) => p.personId === viewerId && p.effect === 'deny',
    );
    const hasAllow = barrier.principals.some(
      (p) => p.personId === viewerId && p.effect === 'allow',
    );
    if (hasDeny) {
      explicitlyDenied = true;
      blockingBarrierIds.push(barrier.id);
    } else if (!hasAllow) {
      blockingBarrierIds.push(barrier.id);
    }
  }

  return Object.freeze({
    targetType,
    targetId,
    hasActiveBarrier: true,
    allowed: !explicitlyDenied && blockingBarrierIds.length === 0,
    explicitlyDenied,
    blockingBarrierIds: Object.freeze(blockingBarrierIds),
    sourceKinds: Object.freeze(Array.from(sourceKinds)),
  });
}

/**
 * Computes effective permitted user IDs across all active barriers covering a matter for
 * ADR 0019 §5 / Decision 10 SharePoint permission compilation (`intersection(allow) \\ union(deny)`).
 */
export function extractEffectiveBarrierAllowedUserIds(
  activeBarriers: readonly Pick<InformationBarrierRecord, 'status' | 'principals'>[],
): string[] {
  const active = activeBarriers.filter((b) => b.status === 'active');
  if (active.length === 0) return [];

  const denySet = new Set<string>();
  let allowedIntersection: Set<string> | null = null;

  for (const barrier of active) {
    const barrierAllows = new Set<string>();
    for (const principal of barrier.principals) {
      if (principal.effect === 'deny') {
        denySet.add(principal.personId);
      } else if (principal.effect === 'allow') {
        barrierAllows.add(principal.personId);
      }
    }
    if (allowedIntersection === null) {
      allowedIntersection = barrierAllows;
    } else {
      const prevIntersection: Set<string> = allowedIntersection;
      allowedIntersection = new Set<string>(
        Array.from(prevIntersection).filter((id) => barrierAllows.has(id)),
      );
    }
  }

  if (!allowedIntersection) return [];
  return Array.from(allowedIntersection).filter((id) => !denySet.has(id)).sort();
}
