import 'server-only';

/**
 * Shared leaf server-service support helpers extracted from `src/server/services.ts` (S1-14).
 * Leaf module only: must never import `./services` or `@/server/services`.
 */

import {
  appendTenantAuditEntries,
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getEvidenceArtifactRepository,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getPartyRepository,
  getPmsRepository,
  getRegisterRepository,
  resolveCurrentTenantContext,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import { type ActionDenied, buildActionDenied } from '@/domain/actionResult';
import {
  createDefaultHomePagesConfig,
  createDefaultRoleConfigs,
  resolveEmployeeRoles,
  syncHomeRolesWithEmployeeRoles,
} from '@/domain/homeConfig';
import {
  buildDefaultOrgStructure,
  resolveDepartmentForPracticeArea,
} from '@/domain/orgStructure';
import { resolveEffectiveWorkTypesConfig } from '@/domain/workTypeConfig';
import {
  OPENING_GATE_INCONSISTENT_CODE,
  OPENING_GATE_INCONSISTENT_USER_MESSAGE,
  OPENING_GATE_OVERRIDE_ERROR_CODES,
} from '@/domain/openingGate';
import {
  buildDefaultMatterPartyTaxonomy,
  migrateMatterPartiesToTwoFieldModel,
} from '@/domain/matterParties';
import {
  resolveEffectiveMatterCostsConfig,
  syncRateCardsWithPmsFeeEarners,
} from '@/domain/matterCosts';
import { resolvePersonAuthoritativeRoles } from '@/domain/rbac';
import {
  AuthorisationError,
  getActiveActorSession,
  getDefaultTenantRbacConfig,
  mergeRbacConfigOverlay,
  type RbacConfiguration,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import {
  createVerifiedSessionActorFromEntraSession,
  getTestEntraSessionOverride,
  type VerifiedEntraSessionPayload,
} from './entraAuth';
import {
  createDefaultRbacConfig,
  doesRoleChangeAffectBarrierPermissions,
  REGISTER_DOMAIN_ERROR_CODES,
  validateUserOverrideOrRoleMutation,
} from '@platform/core';
import type {
  PermissionKey,
  ResolvedPermissionSet,
  TenantConfiguration,
  TenantContext,
  WorkTypesConfiguration,
} from '@platform/core';
import type {
  ChoiceList,
  ChoiceValue,
  CustomFieldDefinition,
  EnquirySettings,
  HomePagesConfig,
  HomeRoleKey,
  MatterCostsConfig,
  MatterPartyMigrationReport,
  MatterPartyTaxonomy,
  OrgStructureCatalogue,
  Person,
  PmsLink,
  TaskSettings,
  Team,
} from '@/domain/types';
import type { PmsFeeEarner } from '@/pms/types';
import { DEFAULT_ENQUIRY_SETTINGS, DEFAULT_TASK_SETTINGS } from '@/seed/demo';
import { buildSeedLists } from '@/seed/lists';
import type { FirmStore } from '@/seed/seedStoreBuilder';

export async function loadStaffPeople(ctx: TenantContext): Promise<Person[]> {
  return getPartyRepository().listAllPeople<Person>(ctx, {
    employeesAndLeaversOnly: true,
  });
}

export function nextMonotonicIsoTimestamp(previousIso?: string | null): string {
  const nowMs = Date.now();
  const prevMs = previousIso ? Date.parse(previousIso) : NaN;
  if (!Number.isNaN(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function resolveDefaultServiceTenantContext(
  _store?: FirmStore | null,
  preferredActorId?: string | null,
  options?: {
    tenantCtx?: TenantContext | null;
    session?: VerifiedEntraSessionPayload | null;
    correlationId?: string;
  },
): TenantContext {
  if (options?.tenantCtx) {
    return options.tenantCtx;
  }
  const activeTenantConfig = getActiveTenantConfiguration();
  const activeActorSession = getActiveActorSession()?.verifiedSession as
    | VerifiedEntraSessionPayload
    | undefined;
  const candidateSession =
    options?.session ??
    activeActorSession ??
    getTestEntraSessionOverride() ??
    undefined;

  if (candidateSession) {
    const cleanActor = preferredActorId?.trim();
    if (
      cleanActor &&
      cleanActor !== 'system' &&
      candidateSession.personId !== cleanActor
    ) {
      const err = new Error(
        `TENANCY_ACTOR_MISMATCH: Verified session personId "${candidateSession.personId}" does not match requested actor "${cleanActor}".`,
      ) as Error & { code: string };
      err.code = 'TENANCY_ACTOR_MISMATCH';
      throw err;
    }
    return resolveCurrentTenantContext(
      createVerifiedSessionActorFromEntraSession(candidateSession, {
        correlationId: options?.correlationId,
      }),
      activeTenantConfig,
    );
  }

  const err = new Error(
    'UNAUTHENTICATED: Verified Entra ID session is required for tenant data access.',
  ) as Error & { code: string };
  err.code = 'UNAUTHENTICATED';
  throw err;
}

export async function loadTenantCatalogueStoreView(
  ctx: TenantContext,
  options?: { includePmsLinks?: boolean },
): Promise<FirmStore> {
  const activeTenantConfig = getActiveTenantConfiguration();
  const catSnap =
    await getCatalogueRepository().getFullCatalogueAndConfigsSnapshot<
      FirmStore['firm'],
      ChoiceList,
      ChoiceValue,
      CustomFieldDefinition
    >(ctx, activeTenantConfig);
  const seedLists = buildSeedLists();
  const nowIso = new Date().toISOString();

  const lists: ChoiceList[] = [...catSnap.lists];
  for (const l of seedLists.lists) {
    if (!lists.some((x) => x.key === l.key)) {
      lists.push(l);
    }
  }
  const mpList = lists.find((x) => x.key === 'matter_party_role');
  if (mpList && mpList.label !== 'Matter Parties') {
    mpList.label = 'Matter Parties';
  }

  let values: ChoiceValue[] = [...catSnap.values];
  for (const v of seedLists.values) {
    const existingVal = values.find((x) => x.id === v.id);
    if (!existingVal) {
      values.push(v);
    } else if (v.listKey === 'work_type' && v.meta) {
      if (
        existingVal.meta?.amlInScope === undefined ||
        existingVal.meta?.clientMoneyThresholdGbp === undefined ||
        (v.meta.departmentId !== undefined && existingVal.meta?.departmentId === undefined)
      ) {
        existingVal.meta = {
          ...v.meta,
          ...(existingVal.meta ?? {}),
        };
      }
    }
  }

  const orgStructure: OrgStructureCatalogue =
    (catSnap.moduleConfigs.org_structure as OrgStructureCatalogue | undefined) ??
    buildDefaultOrgStructure({
      legalName: activeTenantConfig.displayName,
    });
  for (const v of values) {
    if (v.listKey === 'work_type' && !v.parentId && !v.meta?.departmentId) {
      const resolvedDept = resolveDepartmentForPracticeArea(v.id, orgStructure, values);
      if (resolvedDept) {
        v.meta = { ...(v.meta ?? {}), departmentId: resolvedDept.id };
      }
    }
  }

  const matterPartyTaxonomy =
    (catSnap.moduleConfigs.matter_party_taxonomy as MatterPartyTaxonomy | undefined) ??
    buildDefaultMatterPartyTaxonomy(values);
  let matterPartyMigrationReport = catSnap.moduleConfigs
    .matter_party_migration_report as MatterPartyMigrationReport | undefined;

  if (
    !catSnap.moduleConfigs.matter_party_taxonomy ||
    !matterPartyMigrationReport
  ) {
    const partyMig = migrateMatterPartiesToTwoFieldModel(
      values,
      [],
      matterPartyTaxonomy,
      nowIso,
    );
    values = partyMig.values;
    if (!matterPartyMigrationReport) {
      matterPartyMigrationReport = partyMig.report;
    }
  }

  const rawHomePages =
    (catSnap.moduleConfigs.home_pages as HomePagesConfig | undefined) ??
    createDefaultHomePagesConfig(
      nowIso,
      activeTenantConfig.branding.primaryDomain,
    );
  const syncedRoles = syncHomeRolesWithEmployeeRoles(
    rawHomePages.roles ?? [],
    values,
    createDefaultRoleConfigs(activeTenantConfig.branding.primaryDomain),
  );
  const homePagesConfig: HomePagesConfig = {
    ...rawHomePages,
    roles: syncedRoles,
  };

  const baseMatterCostsConfig = resolveEffectiveMatterCostsConfig(
    activeTenantConfig,
    catSnap.moduleConfigs.matter_costs as MatterCostsConfig | undefined,
    {
      values,
      clientProfileCode: activeTenantConfig.tenantId,
      displayName: activeTenantConfig.displayName,
      primaryDomain: activeTenantConfig.branding.primaryDomain,
    },
  );
  const matterCostsConfig = catSnap.moduleConfigs.matter_costs
    ? baseMatterCostsConfig
    : syncRateCardsWithPmsFeeEarners(
        baseMatterCostsConfig,
        (await getPmsRepository().listFeeEarnersOnly(ctx)) as unknown as PmsFeeEarner[],
        values,
      );

  const persistedEnquirySettings =
    catSnap.moduleConfigs.enquiry_settings as Partial<EnquirySettings> | undefined;
  const configuredFallbackTeamId =
    activeTenantConfig.enquiries?.fallbackTeamId?.trim() || null;
  const persistedFallbackTeamId =
    typeof persistedEnquirySettings?.fallbackTeamId === 'string' &&
    persistedEnquirySettings.fallbackTeamId.trim().length > 0
      ? persistedEnquirySettings.fallbackTeamId.trim()
      : null;
  const enquirySettings: EnquirySettings = {
    ...DEFAULT_ENQUIRY_SETTINGS,
    ...(persistedEnquirySettings ?? {}),
    fallbackTeamId: persistedFallbackTeamId ?? configuredFallbackTeamId ?? null,
  };

  const taskSettings: TaskSettings =
    (catSnap.moduleConfigs.task_settings as TaskSettings | undefined) ?? {
      templates: DEFAULT_TASK_SETTINGS.templates.map((t) => ({ ...t })),
    };

  const firm = catSnap.firmProfile
    ? {
        name: catSnap.firmProfile.firm.name,
        shortName: catSnap.firmProfile.firm.shortName,
        offices: [...catSnap.firmProfile.firm.offices],
      }
    : {
        name: activeTenantConfig.displayName,
        shortName:
          activeTenantConfig.displayName.replace(/\s+LLP$/i, '').trim() ||
          activeTenantConfig.displayName,
        offices: orgStructure.offices.map((o) => o.name),
      };

  return {
    firmId: catSnap.firmProfile?.firmId ?? ctx.tenantId,
    firm,
    isCleanDeployment: catSnap.firmProfile?.isCleanDeployment ?? false,
    lists,
    values,
    customFields: catSnap.customFields,
    orgStructure,
    matterPartyTaxonomy,
    matterPartyMigrationReport,
    people: [],
    employeeSensitiveRecords: {},
    organisations: [],
    links: [],
    matters: [],
    teams: [],
    tasks: [],
    enquiries: [],
    quotes: [],
    notifications: [],
    enquirySettings,
    taskSettings,
    signOffs: [],
    homePagesConfig,
    matterCostsConfig,
    pmsLinks: options?.includePmsLinks
      ? await getPmsRepository().listPmsLinks<PmsLink>(ctx)
      : [],
    notes: [],
    audit: [],
    mergeHistory: [],
    recentlyViewed: {},
    counters: {},
    keyDates: [],
    keyDateNotApplicable: [],
    keyDateReminderStates: [],
    keyDateCalendarSyncs: [],
    workTypesConfig: resolveEffectiveWorkTypesConfig(
      activeTenantConfig,
      (catSnap.moduleConfigs.work_type_configs as WorkTypesConfiguration | undefined) ?? null,
    ),
    workTypeConfigsOverride:
      (catSnap.moduleConfigs.work_type_configs as WorkTypesConfiguration | undefined) ??
      undefined,
  };
}

export async function loadEffectiveTenantRbacConfig(
  ctx: TenantContext,
  preloadedOverride?: Partial<RbacConfiguration> | null,
  explicitTenantConfig?: TenantConfiguration,
): Promise<RbacConfiguration> {
  const activeCfg = getActiveTenantConfiguration();
  let base: RbacConfiguration;
  if (explicitTenantConfig) {
    if (explicitTenantConfig.tenantId !== ctx.tenantId) {
      const mismatchErr = new Error(
        `TENANT_CONFIG_MISMATCH: Supplied TenantConfiguration tenantId "${explicitTenantConfig.tenantId}" does not match caller context tenantId "${ctx.tenantId}".`,
      ) as Error & { code?: string };
      mismatchErr.code = 'TENANT_CONFIG_MISMATCH';
      throw mismatchErr;
    }
    base = explicitTenantConfig.rbac;
  } else if (ctx.tenantId === activeCfg.tenantId) {
    base = getDefaultTenantRbacConfig(ctx.tenantId);
  } else {
    const mismatchErr = new Error(
      `TENANT_CONFIG_MISMATCH: Active process TenantConfiguration tenantId "${activeCfg.tenantId}" does not match caller context tenantId "${ctx.tenantId}", and no explicit tenantConfig was supplied.`,
    ) as Error & { code?: string };
    mismatchErr.code = 'TENANT_CONFIG_MISMATCH';
    throw mismatchErr;
  }
  const override =
    preloadedOverride !== undefined
      ? preloadedOverride
      : await getHrAndRbacRepository().getRbacConfigOverride<RbacConfiguration>(
          ctx,
        );
  const effective = override ? mergeRbacConfigOverlay(base, override) : base;
  const activeSession = getActiveActorSession();
  if (activeSession && activeSession.tenantId === ctx.tenantId) {
    activeSession.effectiveRbacConfig = effective;
  }
  return effective;
}

export async function loadEffectiveRbacConfigForMatterAccess(
  ctx: TenantContext,
  explicitTenantConfig?: TenantConfiguration,
): Promise<RbacConfiguration> {
  const activeCfg = getActiveTenantConfiguration();
  if (explicitTenantConfig || ctx.tenantId === activeCfg.tenantId) {
    return loadEffectiveTenantRbacConfig(ctx, undefined, explicitTenantConfig);
  }
  // Model B multi-tenant call without explicit TenantConfiguration: never fall back
  // to another tenant's active process config (R586); compose core default RBAC with
  // this tenant's own PostgreSQL override row.
  const override =
    await getHrAndRbacRepository().getRbacConfigOverride<RbacConfiguration>(ctx);
  return override
    ? mergeRbacConfigOverlay(createDefaultRbacConfig(), override)
    : createDefaultRbacConfig();
}

export function escapeHtmlTextForEmail(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function resolveRegisterActorAndConfig(
  byId?: string,
  explicitMfa?: boolean,
  explicitOptions?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<{
  ctx: TenantContext;
  tenantCfg: TenantConfiguration;
  actor: Person;
  people: Person[];
  teams: Team[];
  actorRoles: HomeRoleKey[];
  rbacConfig: RbacConfiguration;
  permSet: ReturnType<typeof resolvePersonPermissionSet>;
}> {
  const ctx = resolveDefaultServiceTenantContext(null, byId, {
    tenantCtx: explicitOptions?.tenantCtx,
  });
  const tenantCfg = resolveVerifiedTenantConfiguration(
    ctx,
    explicitOptions?.tenantConfig,
  );
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx, undefined, tenantCfg),
  ]);
  const actor = people.find((p) => p.id === (byId || ctx.actorId) && !p.mergedIntoId) ?? null;
  if (!actor) {
    throw new AuthorisationError({
      code: 'UNAUTHENTICATED',
      message: 'Signed-in employee record is required for register operations.',
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
      actorUserId: byId || ctx.actorId || 'anonymous',
    });
  }
  const activeSession = getActiveActorSession();
  const matchingExplicitCtx =
    explicitOptions?.tenantCtx && explicitOptions.tenantCtx.actorId === actor.id
      ? explicitOptions.tenantCtx
      : null;
  const effectiveTokenRoles =
    matchingExplicitCtx?.actorRoles ??
    (activeSession?.personId === actor.id ? activeSession.tokenRoles : undefined);
  const effectiveMfa =
    explicitMfa ??
    (matchingExplicitCtx
      ? matchingExplicitCtx.mfaVerified === true
      : activeSession?.personId === actor.id
        ? activeSession.mfaVerified === true
        : false);
  const permSet = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    tokenRoles: effectiveTokenRoles,
    tokenRolesActorId: actor.id,
    mfaVerified: effectiveMfa,
    ...(matchingExplicitCtx ? { context: matchingExplicitCtx } : {}),
    config: { ...tenantCfg, rbac: rbacConfig },
  });
  const actorRoles = resolveEmployeeRoles(actor, teams);
  return {
    ctx,
    tenantCfg,
    actor,
    people,
    teams,
    actorRoles,
    rbacConfig,
    permSet,
  };
}

export type RegisterServiceDenialOrError =
  | ActionDenied
  | {
      ok: false;
      denied?: false;
      code: string;
      message: string;
      error: string;
    };

export function registerServiceFailure(
  code: string,
  message: string,
): RegisterServiceDenialOrError {
  if (code === 'MFA_REQUIRED' || code === 'FORBIDDEN' || code === 'UNAUTHENTICATED') {
    return buildActionDenied(code, message);
  }
  return {
    ok: false,
    code,
    message,
    error: message,
  };
}

const EXPOSED_REGISTER_SERVICE_ERROR_CODES = new Set<string>([
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'EVIDENCE_MALWARE_DETECTED',
  'REGISTER_TYPE_DISABLED',
  'MATTER_CONCURRENCY_CONFLICT',
  'OPENING_GATE_OVERRIDE_ALREADY_ACTIVE',
  'MATTER_NUMBERING_VALIDATION_ERROR',
  'ENGAGEMENT_SIGNED_COPY_REQUIRED',
  'EMAIL_ATTACHMENT_SIZE_LIMIT_EXCEEDED',
  'CHASING_VALIDATION_ERROR',
  'ENGAGEMENT_CONFIG_VALIDATION_ERROR',
  'MOA_NOT_CONFIGURED',
  'MOA_LIVE_PLACEHOLDER_BANK_DETAILS_FORBIDDEN',
  'MOA_PMS_RECEIPT_ALREADY_MATCHED',
  'MOA_PAYMENT_REFERENCE_CONFLICT',
  'MOA_REQUEST_IDEMPOTENCY_CONFLICT',
  'MOA_RECEIPT_IDEMPOTENCY_CONFLICT',
  'MOA_CONFIG_VALIDATION_ERROR',
  'MATTER_HAS_CLIENT_MONEY_RECORDS',
  OPENING_GATE_OVERRIDE_ERROR_CODES.FORBIDDEN,
  OPENING_GATE_OVERRIDE_ERROR_CODES.VALIDATION,
  OPENING_GATE_OVERRIDE_ERROR_CODES.BLOCKED,
  REGISTER_DOMAIN_ERROR_CODES.VALIDATION_ERROR,
  REGISTER_DOMAIN_ERROR_CODES.INVALID_TRANSITION,
  REGISTER_DOMAIN_ERROR_CODES.SYSTEM_ONLY_TRANSITION,
  REGISTER_DOMAIN_ERROR_CODES.SELF_APPROVAL_FORBIDDEN,
  REGISTER_DOMAIN_ERROR_CODES.DISTINCT_APPROVER_REQUIRED,
  REGISTER_DOMAIN_ERROR_CODES.APPROVER_MISMATCH,
  REGISTER_DOMAIN_ERROR_CODES.CONCURRENCY_CONFLICT,
  REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
  REGISTER_DOMAIN_ERROR_CODES.TYPE_DISABLED,
  REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD,
  REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
  'MATTER_CLOSED_MUTATION_FORBIDDEN',
]);

export function mapRegisterErrorToDenial(err: unknown): RegisterServiceDenialOrError {
  const rawErr = err as { name?: string; code?: string; message?: string; issues?: Array<{ message?: string }> };
  if (rawErr?.name === 'ZodError' && Array.isArray(rawErr.issues)) {
    const firstIssue = rawErr.issues[0]?.message || 'Configuration validation failed.';
    return registerServiceFailure('VALIDATION_ERROR', firstIssue);
  }
  const rawCode = rawErr?.code ?? '';
  if (
    rawCode === 'TENANT_CONFIG_MISMATCH' ||
    rawCode === 'TENANCY_FORGERY_DETECTED'
  ) {
    throw err;
  }
  if (rawCode === 'MFA_REQUIRED') {
    const msg =
      rawErr?.message || 'Multi-factor authentication is required for this action.';
    return registerServiceFailure('MFA_REQUIRED', msg);
  }
  if (rawCode === OPENING_GATE_INCONSISTENT_CODE) {
    return registerServiceFailure(
      OPENING_GATE_INCONSISTENT_CODE,
      OPENING_GATE_INCONSISTENT_USER_MESSAGE,
    );
  }
  if (EXPOSED_REGISTER_SERVICE_ERROR_CODES.has(rawCode)) {
    let msg =
      rawErr?.message || (err instanceof Error ? err.message : 'Register operation failed.');
    if (
      rawCode === 'MATTER_CLOSED_MUTATION_FORBIDDEN' ||
      rawCode === REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD ||
      rawCode === REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED
    ) {
      const prefix = `${rawCode}: `;
      if (msg.startsWith(prefix)) {
        msg = msg.slice(prefix.length);
      }
    }
    return registerServiceFailure(rawCode, msg);
  }
  return registerServiceFailure(
    'INTERNAL_ERROR',
    'The requested register operation could not be completed.',
  );
}

export interface AuditRecordLinks {
  key: string;
  matterIds: string[];
  enquiryIds: string[];
  quoteIds: string[];
  personIds: string[];
  organisationIds: string[];
}

export async function resolveAuditRegisterAndEvidenceLinks(
  ctx: TenantContext,
  registerIds: readonly string[],
  evidenceIds: readonly string[],
  buildKey: (recordType: string, recordId: string) => string,
): Promise<{
  evaluated: AuditRecordLinks[];
  hiddenKeys: string[];
}> {
  const registerRepo = getRegisterRepository();
  const evidenceRepo = getEvidenceArtifactRepository();
  const loadRegisterUnrestricted = (id: string) =>
    registerRepo.getRegisterRecordById(ctx, id, {
      // Reason: Evaluate register record matter, enquiry, person, and organisation links fail-closed for audit rows without bypassing barriers while keeping CDD permission checks separate.
      includeRestricted: true,
    });

  const [registerRecs, evidenceRecs] = await Promise.all([
    Promise.all(registerIds.map((id) => loadRegisterUnrestricted(id))),
    Promise.all(evidenceIds.map((id) => evidenceRepo.getArtifactById(ctx, id))),
  ]);

  const regById = new Map<
    string,
    Awaited<ReturnType<typeof loadRegisterUnrestricted>>
  >();
  registerIds.forEach((id, idx) => {
    regById.set(id, registerRecs[idx] ?? null);
  });

  const extraRegisterIds = Array.from(
    new Set(
      evidenceRecs
        .filter(
          (a): a is NonNullable<typeof a> =>
            Boolean(a && a.subjectType === 'register' && a.subjectId),
        )
        .map((a) => a.subjectId)
        .filter((id) => !regById.has(id)),
    ),
  );
  if (extraRegisterIds.length > 0) {
    const extraRegs = await Promise.all(
      extraRegisterIds.map((id) => loadRegisterUnrestricted(id)),
    );
    extraRegisterIds.forEach((id, idx) => {
      regById.set(id, extraRegs[idx] ?? null);
    });
  }

  const evaluated: AuditRecordLinks[] = [];
  const hiddenKeys: string[] = [];

  for (const id of registerIds) {
    const rec = regById.get(id);
    if (!rec) {
      hiddenKeys.push(buildKey('register_record', id));
      continue;
    }
    evaluated.push({
      key: buildKey('register_record', id),
      matterIds: rec.matterId ? [rec.matterId] : [],
      enquiryIds: rec.enquiryId ? [rec.enquiryId] : [],
      quoteIds: [],
      personIds: rec.personId ? [rec.personId] : [],
      organisationIds: rec.organisationId ? [rec.organisationId] : [],
    });
  }

  evidenceIds.forEach((id, idx) => {
    const art = evidenceRecs[idx];
    const rowKey = buildKey('evidence_artifact', id);
    if (!art || !art.subjectId) {
      hiddenKeys.push(rowKey);
      return;
    }
    if (art.subjectType === 'register') {
      const reg = regById.get(art.subjectId);
      if (!reg) {
        hiddenKeys.push(rowKey);
        return;
      }
      evaluated.push({
        key: rowKey,
        matterIds: reg.matterId ? [reg.matterId] : [],
        enquiryIds: reg.enquiryId ? [reg.enquiryId] : [],
        quoteIds: [],
        personIds: reg.personId ? [reg.personId] : [],
        organisationIds: reg.organisationId ? [reg.organisationId] : [],
      });
      return;
    }
    evaluated.push({
      key: rowKey,
      matterIds: art.subjectType === 'matter' ? [art.subjectId] : [],
      enquiryIds: art.subjectType === 'enquiry' ? [art.subjectId] : [],
      quoteIds: art.subjectType === 'quote' ? [art.subjectId] : [],
      personIds: art.subjectType === 'person' ? [art.subjectId] : [],
      organisationIds: art.subjectType === 'organisation' ? [art.subjectId] : [],
    });
  });

  return { evaluated, hiddenKeys };
}

export async function findHiddenQuoteAndEnquiryIdsForAudit(
  ctx: TenantContext,
  evaluated: readonly AuditRecordLinks[],
  viewerId: string,
  hasRestrictedMatterAccess: boolean,
  baseHiddenQuoteIds: ReadonlySet<string>,
  baseHiddenEnquiryIds: ReadonlySet<string>,
): Promise<{
  hiddenQuoteIds: Set<string>;
  hiddenEnquiryIds: Set<string>;
}> {
  const hiddenQuoteIds = new Set(baseHiddenQuoteIds);
  const hiddenEnquiryIds = new Set(baseHiddenEnquiryIds);
  const neededQuoteIds = Array.from(
    new Set(
      evaluated.flatMap((e) => e.quoteIds).filter((id) => id && !hiddenQuoteIds.has(id)),
    ),
  );
  const neededEnquiryIds = Array.from(
    new Set(
      evaluated
        .flatMap((e) => e.enquiryIds)
        .filter((id) => id && !hiddenEnquiryIds.has(id)),
    ),
  );
  const intakeRepo = getIntakeQuoteRepository();
  const [visibleQuotes, visibleEnquiries] = await Promise.all([
    neededQuoteIds.length > 0
      ? intakeRepo.listQuotesByIds<{ id: string }>(ctx, neededQuoteIds, {
          viewerId,
          hasRestrictedMatterAccess,
        })
      : Promise.resolve([]),
    neededEnquiryIds.length > 0
      ? intakeRepo.listEnquiriesByIds<{ id: string }>(ctx, neededEnquiryIds, {
          viewerId,
          hasRestrictedMatterAccess,
        })
      : Promise.resolve([]),
  ]);
  const visibleQuoteSet = new Set(visibleQuotes.map((q) => q.id));
  const visibleEnqSet = new Set(visibleEnquiries.map((e) => e.id));
  for (const qId of neededQuoteIds) {
    if (!visibleQuoteSet.has(qId)) hiddenQuoteIds.add(qId);
  }
  for (const enqId of neededEnquiryIds) {
    if (!visibleEnqSet.has(enqId)) hiddenEnquiryIds.add(enqId);
  }
  return { hiddenQuoteIds, hiddenEnquiryIds };
}

function formatAuthorisationGateError(err: unknown): {
  ok: false;
  code?: string;
  error: string;
} {
  const code = err instanceof AuthorisationError ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, code, error: code ? `${code}: ${message}` : message };
}

function resolveEffectiveStoredRoleKeysForD5(
  person: Person | null | undefined,
  teams: readonly Team[],
  rbacConfig: RbacConfiguration,
): string[] {
  // Pure external contacts without employment/role fields resolve to [] rather than
  // ['fee_earner'], so contact creation/conversion cannot falsely trigger employee D5 checks.
  if (
    !person ||
    (!person.isEmployee &&
      !person.employment &&
      !person.employeeRoleId &&
      !person.appRole &&
      !(person.roles && person.roles.length > 0))
  ) {
    return [];
  }
  return resolvePersonAuthoritativeRoles(
    person,
    teams,
    Object.keys(rbacConfig.roles ?? {}),
  );
}

/**
 * Compares effective resolved role keys before and after a person/employee update to
 * detect whether barrier permissions (`barrier:view` / `barrier:manage`) are affected (`R1007`, D5).
 */
export function doesPersonResolvedRoleChangeAffectBarrierPermissions(params: {
  readonly existingPerson: Person | null | undefined;
  readonly nextPerson: Person;
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
}): boolean {
  return doesRoleChangeAffectBarrierPermissions({
    previousRoles: resolveEffectiveStoredRoleKeysForD5(
      params.existingPerson,
      params.teams,
      params.rbacConfig,
    ),
    nextRoles: resolveEffectiveStoredRoleKeysForD5(
      params.nextPerson,
      params.teams,
      params.rbacConfig,
    ),
    rbacConfig: params.rbacConfig,
  });
}

/**
 * Refuses and writes a content-free `rbac-barrier-change-denied` audit row when a
 * barrier-permission change is attempted without `barrier:manage` and verified MFA (D5).
 */
export async function enforceD5BarrierPermissionDenialAndAudit(params: {
  readonly ctx: TenantContext;
  readonly actorPerms: ResolvedPermissionSet;
  readonly targetPersonId: string;
  readonly affectsBarrierPermissions: boolean;
  readonly mfaVerified: boolean;
  readonly field: string;
  readonly auditReason: string;
  readonly errorMessage: string;
  readonly byId: string;
}): Promise<{ ok: false; code: 'FORBIDDEN'; error: string } | null> {
  if (
    !params.affectsBarrierPermissions ||
    (params.actorPerms.permissions.has('barrier:manage') && params.mfaVerified)
  ) {
    return null;
  }
  await appendTenantAuditEntries(params.ctx, [
    {
      recordType: 'person',
      recordId: params.targetPersonId,
      action: 'rbac-barrier-change-denied',
      field: params.field,
      oldValue: null,
      newValue: null,
      reason: params.auditReason,
      byId: params.byId,
      at: new Date().toISOString(),
    },
  ]);
  return { ok: false, code: 'FORBIDDEN', error: params.errorMessage };
}

/** Enforces base RBAC mutation rules and the D5 MFA barrier-manager gate. */
export async function enforceBarrierPermissionMutationGate(params: {
  readonly ctx: TenantContext;
  readonly actorPerms: ResolvedPermissionSet;
  readonly targetPersonId: string;
  readonly rbacConfig: RbacConfiguration;
  readonly affectsBarrierPermissions: boolean;
  readonly mfaVerified: boolean;
  readonly field: string;
  readonly auditReason: string;
  readonly errorMessage: string;
  readonly byId: string;
  readonly addedRoleKeys?: readonly string[];
  readonly addedPermissions?: readonly PermissionKey[];
}): Promise<{ ok: false; code?: string; error: string } | null> {
  try {
    validateUserOverrideOrRoleMutation({
      actorPermissions: params.actorPerms,
      targetPersonId: params.targetPersonId,
      rbacConfig: params.rbacConfig,
    });
  } catch (err) {
    return formatAuthorisationGateError(err);
  }

  const barrierDenied = await enforceD5BarrierPermissionDenialAndAudit({
    ctx: params.ctx,
    actorPerms: params.actorPerms,
    targetPersonId: params.targetPersonId,
    affectsBarrierPermissions: params.affectsBarrierPermissions,
    mfaVerified: params.mfaVerified,
    field: params.field,
    auditReason: params.auditReason,
    errorMessage: params.errorMessage,
    byId: params.byId,
  });
  if (barrierDenied) {
    return barrierDenied;
  }

  try {
    validateUserOverrideOrRoleMutation({
      actorPermissions: params.actorPerms,
      targetPersonId: params.targetPersonId,
      ...(params.addedRoleKeys !== undefined
        ? { addedRoleKeys: params.addedRoleKeys }
        : {}),
      ...(params.addedPermissions !== undefined
        ? { addedPermissions: params.addedPermissions }
        : {}),
      rbacConfig: params.rbacConfig,
    });
  } catch (err) {
    return formatAuthorisationGateError(err);
  }

  return null;
}
