/**
 * Idempotent one-off store-to-PostgreSQL importer and clean-slate reset helper (`src/server/storePostgresImport.ts`).
 *
 * Implements the release cut-over data import contract (`docs/runbooks/store-cut-over.md`, ADR 0028 §5, `R405`, `R407`, `R413`):
 * - Imports Document Generation metadata (`documents`), Document Store metadata (`document-store`),
 *   Key Dates (`key-dates`), and the append-only firm Audit Log (`audit`) into the tenant's isolated
 *   PostgreSQL database through `TenantScopedRepository` subclasses (`SET LOCAL ROLE` inside explicit transactions).
 * - Verifies imported row counts on a fresh repository instance.
 * - Never logs personal data, client content, SQL text, or row payloads.
 */

import {
  mergeDeclarativeTenantConfigCustomFields,
  TenantAuditRepository,
  TenantCatalogueRepository,
  TenantChasingRepository,
  TenantCorrespondenceRepository,
  TenantDocumentRepository,
  TenantDocumentStoreRepository,
  TenantEngagementRepository,
  TenantEstimateRevisionRepository,
  TenantEvidenceArtifactRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantIntakeCheckRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterHandoverRepository,
  TenantMatterRepository,
  TenantMoneyOnAccountRepository,
  TenantOutboxRepository,
  TenantPartyRepository,
  TenantPmsRepository,
  TenantRateOverrideRepository,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  type RegisterRecord,
  type RegistersConfiguration,
  type FirmAuditEntryInput,
  type MatterRestrictionMetadata,
  type TenantChoiceListRecord,
  type TenantChoiceValueRecord,
  type TenantConfiguration,
  type TenantContext,
  type TenantCustomFieldDefinitionRecord,
  type TenantEmployeeEmploymentPayload,
  type TenantEmployeeMigrationReportPayload,
  type TenantEmployeeSensitiveHrPayload,
  type TenantEnquiryRecord,
  type TenantFirmProfilePayload,
  type TenantMatterRecord,
  type TenantMergeHistoryRecord,
  type TenantNoteRecord,
  type TenantNotificationRecord,
  type TenantOrganisationRecord,
  type TenantPersonOrganisationLinkRecord,
  type TenantPersonRecord,
  type TenantPmsLinkRecord,
  type TenantQuoteRecord,
  type TenantRbacConfigOverridePayload,
  type TenantSignOffRecord,
  type TenantTaskRecord,
  type TenantTeamRecord,
} from '@platform/core';
import { isMatterRestrictedForKeyDates } from '@/domain/keyDates';
import { NO_BARRIERS_SYSTEM_CONTEXT } from '@platform/core';
import { canPersonAccessMatter } from '@/domain/rbac';
import type { Matter, Person, Team } from '@/domain/types';
import { getActiveTenantConfiguration } from '@/platform/tenantRuntime';
import { getCachedDefaultWorkbookDataset } from '@/pms/importPms';
import { createSeedStore, type FirmStore } from '@/seed/seedStoreBuilder';

export type ImportableStoreModule =
  | 'parties'
  | 'rate-overrides'
  | 'matters'
  | 'intake'
  | 'quotes'
  | 'tasks'
  | 'hr'
  | 'catalogues'
  | 'pms'
  | 'documents'
  | 'document-store'
  | 'key-dates'
  | 'registers'
  | 'audit';

export const ALL_IMPORTABLE_MODULES: readonly ImportableStoreModule[] = [
  'parties',
  'rate-overrides',
  'matters',
  'intake',
  'quotes',
  'tasks',
  'hr',
  'catalogues',
  'pms',
  'documents',
  'document-store',
  'key-dates',
  'registers',
  'audit',
];

export const DEFAULT_S014_IMPORT_MODULES: readonly ImportableStoreModule[] = [
  'documents',
  'document-store',
];

export const DEFAULT_MIGRATED_POSTGRES_MODULES: readonly ImportableStoreModule[] =
  ALL_IMPORTABLE_MODULES;

export interface ImportStoreModulesOptions {
  /**
   * The caller's verified tenant context (R433): the signed-in user's context from
   * `guardedAction`, or a job entry point's system context (`scripts/`, ADR 0030 §3).
   * There is no default tenant.
   */
  ctx: TenantContext;
  /** Tenant configuration for restriction rules; must belong to `ctx.tenantId`. */
  tenantConfig?: TenantConfiguration;
  store?: FirmStore;
  modules?: readonly ImportableStoreModule[];
  clearFirst?: boolean;
}

export interface ImportStoreModulesResult {
  tenantId: string;
  environment: string;
  modules: ImportableStoreModule[];
  counts: {
    people: number;
    personEmails: number;
    organisations: number;
    links: number;
    notes: number;
    mergeHistory: number;
    matters: number;
    matterParties: number;
    matterNumberSequences: number;
    enquiries: number;
    quotes: number;
    tasks: number;
    taskLinkedRecords: number;
    notifications: number;
    signOffs: number;
    recentlyViewed: number;
    teams: number;
    employeeEmploymentRecords: number;
    employeeSensitiveRecords: number;
    hasEmployeeMigrationReport: boolean;
    hasRbacConfigOverride: boolean;
    hasFirmProfile: boolean;
    choiceLists: number;
    choiceValues: number;
    customFieldDefinitions: number;
    tenantModuleConfigs: number;
    pmsLinks: number;
    documentTemplates: number;
    documentTemplateVersions: number;
    documents: number;
    documentLinks: number;
    templateUsageEvents: number;
    hasDocumentGenerationConfigOverride: boolean;
    matterDocumentLocations: number;
    documentStoreFolderScopes: number;
    documentLifecycleJobs: number;
    documentReconciliationFindings: number;
    documentStoreAuditEvents: number;
    hasDocumentStoreConfigOverride: boolean;
    keyDates: number;
    keyDateNotApplicable: number;
    keyDateReminderStates: number;
    keyDateCalendarSyncs: number;
    hasKeyDatesConfigOverride: boolean;
    registerRecords: number;
    hasRegistersConfigOverride: boolean;
    auditEntries: number;
  };
}

/**
 * Computes the authoritative `MatterRestrictionMetadata` for a matter, respecting staff matters
 * (`isStaffMatter`), fail-closed ethical walls (`hasEthicalWall`, `B12`), and `canPersonAccessMatter`.
 */
export function computeMatterRestrictionMetadataForStore(
  matter: Matter,
  people: readonly Person[],
  teams: readonly Team[],
  tenantConfig?: TenantConfiguration,
): MatterRestrictionMetadata {
  const isStaffOrExplicitRestricted = Boolean(
    matter.isStaffMatter ||
      (Array.isArray(matter.restrictedAccessUserIds) &&
        matter.restrictedAccessUserIds.length > 0),
  );
  if (!isStaffOrExplicitRestricted) {
    return {
      matterId: matter.id,
      isRestricted: isMatterRestrictedForKeyDates(matter),
      restrictedAccessUserIds: [],
    };
  }
  const effectiveTenantConfig = tenantConfig ?? getActiveTenantConfiguration();
  const permittedIds = new Set<string>(matter.restrictedAccessUserIds ?? []);
  for (const person of people) {
    if (!person.isEmployee || person.mergedIntoId) continue;
    if (
      canPersonAccessMatter(
        matter,
        person.id,
        person,
        {
          allPeople: people,
          teams,
          config: effectiveTenantConfig,
          tenantId: effectiveTenantConfig.tenantId,
        },
        NO_BARRIERS_SYSTEM_CONTEXT,
      )
    ) {
      permittedIds.add(person.id);
    }
  }
  return {
    matterId: matter.id,
    isRestricted: true,
    restrictedAccessUserIds: Array.from(permittedIds),
  };
}

export async function clearMigratedPostgresModulesForTenant(options: {
  ctx: TenantContext;
  modules?: readonly ImportableStoreModule[];
  resetMatterNumberSequences?: boolean;
}): Promise<void> {
  const { ctx } = options;
  const modules = options.modules ?? DEFAULT_MIGRATED_POSTGRES_MODULES;

  if (
    modules.includes('documents') ||
    modules.includes('tasks') ||
    modules.includes('intake') ||
    modules.includes('quotes') ||
    modules.includes('matters')
  ) {
    // R1162 / R1177: clear permanent correspondence rows first (before documents, quotes,
    // enquiries, matters, and email_outbox) via the non-live SECURITY DEFINER reset function.
    await new TenantCorrespondenceRepository().resetNonLiveCorrespondenceLog(ctx);
  }

  if (modules.includes('documents')) {
    const docRepo = new TenantDocumentRepository();
    await docRepo.offboardTenantData(ctx);
  }
  if (modules.includes('document-store')) {
    const docStoreRepo = new TenantDocumentStoreRepository();
    await docStoreRepo.clearTenantData(ctx);
  }
  if (modules.includes('key-dates')) {
    const keyDateRepo = new TenantKeyDateRepository();
    await keyDateRepo.clearTenantData(ctx);
  }
  if (modules.includes('registers')) {
    const registerRepo = new TenantRegisterRepository();
    await registerRepo.clearTenantData(ctx);
    await new TenantEvidenceArtifactRepository().clearTenantData(ctx);
    await new TenantIntakeCheckRepository().clearTenantData(ctx);
  }
  if (modules.includes('tasks')) {
    const taskRepo = new TenantTaskWorkflowRepository();
    await taskRepo.clearTenantData(ctx);
    const outboxRepo = new TenantOutboxRepository();
    await outboxRepo.clearTenantData(ctx);
    await new TenantChasingRepository().clearTenantData(ctx);
    await new TenantEngagementRepository().clearTenantData(ctx);
  }
  if (modules.includes('intake') || modules.includes('quotes')) {
    const intakeQuoteRepo = new TenantIntakeQuoteRepository();
    await intakeQuoteRepo.clearTenantData(ctx, {
      includeEnquiries: modules.includes('intake'),
      includeQuotes: modules.includes('quotes'),
    });
  }
  if (
    modules.includes('matters') ||
    modules.includes('parties') ||
    modules.includes('rate-overrides')
  ) {
    const rateOverrideRepo = new TenantRateOverrideRepository();
    await rateOverrideRepo.clearTenantData(ctx, {
      includeClientOverrides:
        modules.includes('parties') || modules.includes('rate-overrides'),
      includeMatterOverrides:
        modules.includes('matters') || modules.includes('rate-overrides'),
    });
  }
  if (modules.includes('matters') || modules.includes('parties')) {
    await new TenantMatterHandoverRepository().clearTenantData(ctx);
    await new TenantInformationBarrierRepository().clearTenantData(ctx);
  }
  if (modules.includes('matters')) {
    await new TenantEstimateRevisionRepository().resetNonLiveEstimateRevisions(ctx);
    await new TenantMoneyOnAccountRepository().clearTenantData(ctx);
    const matterRepo = new TenantMatterRepository();
    await matterRepo.clearTenantData(ctx, {
      ...(options.resetMatterNumberSequences !== undefined
        ? { resetMatterNumberSequences: options.resetMatterNumberSequences }
        : {}),
    });
  }
  if (modules.includes('hr')) {
    const hrRbacRepo = new TenantHrAndRbacRepository();
    await hrRbacRepo.clearTenantData(ctx);
  }
  if (modules.includes('catalogues')) {
    const catalogueRepo = new TenantCatalogueRepository();
    await catalogueRepo.clearTenantData(ctx);
  }
  if (modules.includes('pms')) {
    const pmsRepo = new TenantPmsRepository();
    await pmsRepo.clearTenantData(ctx, {
      keepExtractTables: options.resetMatterNumberSequences !== true,
    });
  }
  if (modules.includes('parties')) {
    const partyRepo = new TenantPartyRepository();
    await partyRepo.clearTenantData(ctx);
  }
  if (modules.includes('audit')) {
    // R453: runs under the caller's tenant role through the non-live reset function (0008).
    await new TenantAuditRepository().resetNonLiveAuditLog(ctx);
  }
}

export async function importFirmStoreModulesToPostgres(
  options: ImportStoreModulesOptions,
): Promise<ImportStoreModulesResult> {
  const { ctx } = options;
  const tenantConfig = options.tenantConfig ?? getActiveTenantConfiguration();
  if (ctx.environment === 'live' || tenantConfig.environment === 'live') {
    const err = new Error(
      'DEMO_DATA_LIVE_FORBIDDEN: Demo/seed store imports are forbidden in the live environment.',
    ) as Error & { code?: string };
    err.code = 'DEMO_DATA_LIVE_FORBIDDEN';
    throw err;
  }
  if (tenantConfig.tenantId !== ctx.tenantId) {
    throw new Error(
      'STORE_IMPORT_TENANT_MISMATCH: Tenant configuration does not belong to the caller tenant context.',
    );
  }
  const store = options.store ?? createSeedStore();
  const modules: ImportableStoreModule[] = [
    ...(options.modules ?? DEFAULT_MIGRATED_POSTGRES_MODULES),
  ];

  if (options.clearFirst) {
    await clearMigratedPostgresModulesForTenant({ ctx, modules });
  }

  const counts: ImportStoreModulesResult['counts'] = {
    people: 0,
    personEmails: 0,
    organisations: 0,
    links: 0,
    notes: 0,
    mergeHistory: 0,
    matters: 0,
    matterParties: 0,
    matterNumberSequences: 0,
    enquiries: 0,
    quotes: 0,
    tasks: 0,
    taskLinkedRecords: 0,
    notifications: 0,
    signOffs: 0,
    recentlyViewed: 0,
    teams: 0,
    employeeEmploymentRecords: 0,
    employeeSensitiveRecords: 0,
    hasEmployeeMigrationReport: false,
    hasRbacConfigOverride: false,
    hasFirmProfile: false,
    choiceLists: 0,
    choiceValues: 0,
    customFieldDefinitions: 0,
    tenantModuleConfigs: 0,
    pmsLinks: 0,
    documentTemplates: 0,
    documentTemplateVersions: 0,
    documents: 0,
    documentLinks: 0,
    templateUsageEvents: 0,
    hasDocumentGenerationConfigOverride: false,
    matterDocumentLocations: 0,
    documentStoreFolderScopes: 0,
    documentLifecycleJobs: 0,
    documentReconciliationFindings: 0,
    documentStoreAuditEvents: 0,
    hasDocumentStoreConfigOverride: false,
    keyDates: 0,
    keyDateNotApplicable: 0,
    keyDateReminderStates: 0,
    keyDateCalendarSyncs: 0,
    hasKeyDatesConfigOverride: false,
    registerRecords: 0,
    hasRegistersConfigOverride: false,
    auditEntries: 0,
  };

  // R421: Capture any pre-existing PostgreSQL `employee_employment_records`
  // before `parties` import runs so live employment edits in PostgreSQL are never overwritten
  // by stale `store.people[].employment`.
  const preImportPgEmployment = modules.includes('hr')
    ? await new TenantHrAndRbacRepository().readAuthoritativePeopleEmploymentForImport(
        ctx,
      )
    : [];
  const preImportPgEmpByPersonId = new Map(
    preImportPgEmployment.map((row) => [row.personId, row]),
  );

  if (modules.includes('parties')) {
    const partyRepo = new TenantPartyRepository();
    const people = (store.people ?? []).map((p) => {
      const existingPg = preImportPgEmpByPersonId.get(p.id);
      if (existingPg?.employment) {
        return {
          ...p,
          employment: existingPg.employment,
        } as unknown as TenantPersonRecord;
      }
      return p as unknown as TenantPersonRecord;
    });
    const organisations = (store.organisations ??
      []) as unknown as TenantOrganisationRecord[];
    const links = (store.links ??
      []) as unknown as TenantPersonOrganisationLinkRecord[];
    const notes = (store.notes ?? []) as unknown as TenantNoteRecord[];
    const mergeHistory = (store.mergeHistory ??
      []) as unknown as TenantMergeHistoryRecord[];

    await partyRepo.withTenantTransaction(ctx, async () => {
      for (const person of people) {
        await partyRepo.putPerson(ctx, person);
        counts.people += 1;
      }
      for (const org of organisations) {
        await partyRepo.putOrganisation(ctx, org);
        counts.organisations += 1;
      }
      for (const link of links) {
        await partyRepo.putLink(ctx, link);
        counts.links += 1;
      }
      for (const note of notes) {
        await partyRepo.putNote(ctx, note);
        counts.notes += 1;
      }
      for (const mh of mergeHistory) {
        await partyRepo.putMergeHistory(ctx, mh);
        counts.mergeHistory += 1;
      }
    });

    const verifyPartyRepo = new TenantPartyRepository();
    const verifiedPartyCounts =
      await verifyPartyRepo.countAllTenantPartyRows(ctx);
    counts.personEmails = verifiedPartyCounts.personEmails;
    if (
      verifiedPartyCounts.people < counts.people ||
      verifiedPartyCounts.organisations < counts.organisations ||
      verifiedPartyCounts.links < counts.links ||
      verifiedPartyCounts.notes < counts.notes ||
      verifiedPartyCounts.mergeHistory < counts.mergeHistory
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection parties row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('matters')) {
    await new TenantEstimateRevisionRepository().resetNonLiveEstimateRevisions(ctx);
    await new TenantMoneyOnAccountRepository().clearTenantData(ctx);
    const matterRepo = new TenantMatterRepository();
    const people = store.people ?? [];
    const teams = store.teams ?? [];
    const matters = (store.matters ?? []) as unknown as TenantMatterRecord[];
    const sqlRestrictions = new Map<string, readonly string[]>();
    for (const m of store.matters ?? []) {
      const meta = computeMatterRestrictionMetadataForStore(
        m,
        people,
        teams,
        tenantConfig,
      );
      sqlRestrictions.set(m.id, meta.restrictedAccessUserIds);
    }

    await matterRepo.withTenantTransaction(ctx, async () => {
      const importedMatters = await matterRepo.importMatters(ctx, matters, {
        sqlRestrictedAccessUserIdsByMatterId: sqlRestrictions,
      });
      const rvMap = new Map<string, number>();
      for (const im of importedMatters) {
        rvMap.set(im.id, im.rowVersion ?? 1);
      }
      for (const m of store.matters ?? []) {
        m.rowVersion = rvMap.get(m.id) ?? m.rowVersion ?? 1;
      }
    });
    counts.matters = matters.length;

    const verifyMatterRepo = new TenantMatterRepository();
    const verifiedMatterCounts =
      await verifyMatterRepo.countAllTenantMatterRows(ctx);
    counts.matterParties = verifiedMatterCounts.matterParties;
    counts.matterNumberSequences = verifiedMatterCounts.matterNumberSequences;
    if (verifiedMatterCounts.matters < counts.matters) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection matters row count did not match imported total.',
      );
    }
  }

  if (modules.includes('intake') || modules.includes('quotes')) {
    const intakeQuoteRepo = new TenantIntakeQuoteRepository();
    const enquiries = modules.includes('intake')
      ? ((store.enquiries ?? []) as unknown as TenantEnquiryRecord[])
      : [];
    const quotes = modules.includes('quotes')
      ? ((store.quotes ?? []) as unknown as TenantQuoteRecord[])
      : [];

    await intakeQuoteRepo.withTenantTransaction(ctx, async () => {
      if (modules.includes('intake')) {
        await intakeQuoteRepo.putEnquiries(ctx, enquiries);
        counts.enquiries = enquiries.length;
      }
      if (modules.includes('quotes')) {
        await intakeQuoteRepo.putQuotes(ctx, quotes);
        counts.quotes = quotes.length;
      }
    });

    const verifyIqRepo = new TenantIntakeQuoteRepository();
    const verifiedIqCounts =
      await verifyIqRepo.countAllTenantIntakeQuoteRows(ctx);
    if (
      (modules.includes('intake') &&
        verifiedIqCounts.enquiries < counts.enquiries) ||
      (modules.includes('quotes') && verifiedIqCounts.quotes < counts.quotes)
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection enquiries/quotes row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('tasks')) {
    const taskRepo = new TenantTaskWorkflowRepository();
    const tasks = (store.tasks ?? []) as unknown as TenantTaskRecord[];
    const notifications = (store.notifications ??
      []) as unknown as TenantNotificationRecord[];
    const signOffs = (store.signOffs ?? []) as unknown as TenantSignOffRecord[];
    const recentlyViewedEntries = Object.entries(store.recentlyViewed ?? {});

    await taskRepo.withTenantTransaction(ctx, async () => {
      await taskRepo.putTasks(ctx, tasks);
      counts.tasks = tasks.length;

      await taskRepo.putNotifications(ctx, notifications);
      counts.notifications = notifications.length;

      await taskRepo.putSignOffs(ctx, signOffs, {
        allowSeedIdempotentUpsert: true,
      });
      counts.signOffs = signOffs.length;

      for (const [userId, items] of recentlyViewedEntries) {
        if (!userId) continue;
        await taskRepo.putRecentlyViewedForUser(
          ctx,
          userId,
          Array.isArray(items) ? items : [],
        );
        counts.recentlyViewed += 1;
      }
    });

    const verifyTaskRepo = new TenantTaskWorkflowRepository();
    const verifiedTaskCounts =
      await verifyTaskRepo.countAllTenantTaskWorkflowRows(ctx);
    counts.taskLinkedRecords = verifiedTaskCounts.taskLinkedRecords;
    if (
      verifiedTaskCounts.tasks < counts.tasks ||
      verifiedTaskCounts.notifications < counts.notifications ||
      verifiedTaskCounts.signOffs < counts.signOffs ||
      verifiedTaskCounts.recentlyViewed < counts.recentlyViewed
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection tasks/workflows row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('hr')) {
    const hrRbacRepo = new TenantHrAndRbacRepository();
    const partyRepo = new TenantPartyRepository();

    // R421: Read authoritative employment from PostgreSQL (`employee_employment_records`)
    // and combine with pre-import snapshot and fallback `store.people` so live employment edits win.
    const currentPgEmployment =
      await hrRbacRepo.readAuthoritativePeopleEmploymentForImport(ctx);
    const currentPgByPersonId = new Map(
      currentPgEmployment.map((row) => [row.personId, row]),
    );
    const storePeopleById = new Map(
      (store.people ?? []).map((p) => [p.id, p]),
    );
    const sensitiveRecordsMap = (store.employeeSensitiveRecords ?? {}) as Record<
      string,
      TenantEmployeeSensitiveHrPayload | undefined
    >;

    const allCandidatePersonIds = new Set<string>([
      ...preImportPgEmpByPersonId.keys(),
      ...currentPgByPersonId.keys(),
      ...storePeopleById.keys(),
      ...Object.keys(sensitiveRecordsMap),
    ]);

    const teams = (store.teams ?? []) as unknown as TenantTeamRecord[];
    const migrationReport = (store.employeeMigrationReport ??
      null) as TenantEmployeeMigrationReportPayload | null;
    const rbacOverride = (store.rbacConfigOverride ??
      null) as TenantRbacConfigOverridePayload | null;

    await hrRbacRepo.withTenantTransaction(ctx, async () => {
      await hrRbacRepo.putTeams(ctx, teams);
      counts.teams = teams.length;

      for (const personId of allCandidatePersonIds) {
        const prePg = preImportPgEmpByPersonId.get(personId);
        const curPg = currentPgByPersonId.get(personId);
        const storePerson = storePeopleById.get(personId);
        const sensitiveHr = sensitiveRecordsMap[personId] ?? null;

        const authoritativeEmployment: TenantEmployeeEmploymentPayload | null =
          prePg?.employment ??
          curPg?.employment ??
          ((storePerson?.employment as unknown as TenantEmployeeEmploymentPayload | undefined) ??
            null);

        if (!authoritativeEmployment && !sensitiveHr) {
          continue;
        }

        // Ensure the parent `public.people` row exists before inserting into `employee_employment_records`
        // or `employee_sensitive_records` (`ON DELETE RESTRICT` FK `R413`).
        if (!curPg && storePerson) {
          await partyRepo.putPerson(
            ctx,
            {
              ...storePerson,
              employment: authoritativeEmployment ?? undefined,
            } as unknown as TenantPersonRecord,
          );
        }

        const mergedIntoId =
          curPg?.mergedIntoId ?? storePerson?.mergedIntoId ?? null;

        if (authoritativeEmployment) {
          await hrRbacRepo.putEmploymentRecord(
            ctx,
            personId,
            authoritativeEmployment,
            {
              syncFirmWorkEmail: true,
              personMergedIntoId: mergedIntoId,
            },
          );
          counts.employeeEmploymentRecords += 1;
        }

        const payroll =
          authoritativeEmployment?.payroll &&
          typeof authoritativeEmployment.payroll === 'object'
            ? authoritativeEmployment.payroll
            : null;

        if (payroll || sensitiveHr) {
          await hrRbacRepo.putEmployeeSensitiveRecord(ctx, {
            personId,
            payroll,
            sensitiveHr,
            updatedById: sensitiveHr?.updatedById ?? 'system-store-import',
            ...(sensitiveHr?.updatedAt
              ? { updatedAt: sensitiveHr.updatedAt }
              : {}),
          });
          counts.employeeSensitiveRecords += 1;
        }
      }

      if (migrationReport) {
        await hrRbacRepo.putEmployeeMigrationReport(ctx, migrationReport);
        counts.hasEmployeeMigrationReport = true;
      }

      if (rbacOverride && Object.keys(rbacOverride).length > 0) {
        await hrRbacRepo.putRbacConfigOverride(
          ctx,
          rbacOverride,
          'system-store-import',
        );
        counts.hasRbacConfigOverride = true;
      }
    });

    const verifyHrRepo = new TenantHrAndRbacRepository();
    const verifiedHrCounts = await verifyHrRepo.countAllTenantHrRbacRows(ctx);
    const verifyPartyRepo = new TenantPartyRepository();
    const verifiedPartyCounts =
      await verifyPartyRepo.countAllTenantPartyRows(ctx);
    counts.personEmails = verifiedPartyCounts.personEmails;
    if (
      verifiedHrCounts.teams < counts.teams ||
      verifiedHrCounts.employmentRecords < counts.employeeEmploymentRecords ||
      verifiedHrCounts.sensitiveRecords < counts.employeeSensitiveRecords ||
      (counts.hasEmployeeMigrationReport &&
        !verifiedHrCounts.hasMigrationReport) ||
      (counts.hasRbacConfigOverride && !verifiedHrCounts.hasRbacConfigOverride)
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection HR/teams/RBAC row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('catalogues')) {
    const catalogueRepo = new TenantCatalogueRepository();
    const rawLists = (store.lists ?? []) as unknown as TenantChoiceListRecord[];
    const rawValues = (store.values ??
      []) as unknown as TenantChoiceValueRecord[];
    const rawCustomFields = (store.customFields ??
      []) as unknown as TenantCustomFieldDefinitionRecord[];

    const mergedCatalogues = mergeDeclarativeTenantConfigCustomFields(
      tenantConfig,
      rawCustomFields,
      rawLists,
      rawValues,
    );

    const moduleConfigEntries: Array<{
      key:
        | 'org_structure'
        | 'matter_party_taxonomy'
        | 'matter_party_migration_report'
        | 'home_pages'
        | 'matter_costs'
        | 'enquiry_settings'
        | 'task_settings'
        | 'counters'
        | 'work_type_configs';
      value: unknown;
    }> = [];
    if (store.orgStructure !== undefined) {
      moduleConfigEntries.push({
        key: 'org_structure',
        value: store.orgStructure,
      });
    }
    if (store.matterPartyTaxonomy !== undefined) {
      moduleConfigEntries.push({
        key: 'matter_party_taxonomy',
        value: store.matterPartyTaxonomy,
      });
    }
    if (
      store.matterPartyMigrationReport !== undefined &&
      store.matterPartyMigrationReport !== null
    ) {
      moduleConfigEntries.push({
        key: 'matter_party_migration_report',
        value: store.matterPartyMigrationReport,
      });
    }
    if (store.homePagesConfig !== undefined) {
      moduleConfigEntries.push({
        key: 'home_pages',
        value: store.homePagesConfig,
      });
    }
    if (store.matterCostsConfig !== undefined) {
      moduleConfigEntries.push({
        key: 'matter_costs',
        value: store.matterCostsConfig,
      });
    }
    if (store.enquirySettings !== undefined) {
      moduleConfigEntries.push({
        key: 'enquiry_settings',
        value: store.enquirySettings,
      });
    }
    if (store.taskSettings !== undefined) {
      moduleConfigEntries.push({
        key: 'task_settings',
        value: store.taskSettings,
      });
    }
    if (store.counters !== undefined) {
      moduleConfigEntries.push({
        key: 'counters',
        value: store.counters,
      });
    }
    if (store.workTypeConfigsOverride !== undefined) {
      moduleConfigEntries.push({
        key: 'work_type_configs',
        value: store.workTypeConfigsOverride,
      });
    }

    await catalogueRepo.withTenantTransaction(ctx, async () => {
      if (store.firm) {
        await catalogueRepo.putFirmProfile(ctx, {
          firmId: store.firmId ?? ctx.tenantId,
          isCleanDeployment: Boolean(store.isCleanDeployment),
          firm: store.firm as unknown as TenantFirmProfilePayload,
        });
        counts.hasFirmProfile = true;
      }

      await catalogueRepo.putChoiceLists(ctx, mergedCatalogues.lists);
      counts.choiceLists = mergedCatalogues.lists.length;

      await catalogueRepo.putChoiceValues(ctx, mergedCatalogues.values);
      counts.choiceValues = mergedCatalogues.values.length;

      await catalogueRepo.putCustomFieldDefinitions(
        ctx,
        mergedCatalogues.customFields,
      );
      counts.customFieldDefinitions = mergedCatalogues.customFields.length;

      for (const entry of moduleConfigEntries) {
        await catalogueRepo.putModuleConfig(
          ctx,
          entry.key,
          entry.value,
          'system-store-import',
        );
        counts.tenantModuleConfigs += 1;
      }
    });

    const verifyCatalogueRepo = new TenantCatalogueRepository();
    const verifiedCatalogueCounts =
      await verifyCatalogueRepo.countAllTenantCatalogueRows(ctx);
    if (
      (counts.hasFirmProfile && !verifiedCatalogueCounts.hasFirmProfile) ||
      verifiedCatalogueCounts.choiceLists < counts.choiceLists ||
      verifiedCatalogueCounts.choiceValues < counts.choiceValues ||
      verifiedCatalogueCounts.customFieldDefinitions <
        counts.customFieldDefinitions ||
      verifiedCatalogueCounts.moduleConfigs < counts.tenantModuleConfigs
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection catalogues/configs row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('pms')) {
    const pmsRepo = new TenantPmsRepository();
    const pmsLinks = (store.pmsLinks ?? []) as unknown as TenantPmsLinkRecord[];

    await pmsRepo.withTenantTransaction(ctx, async () => {
      if (store.isCleanDeployment) {
        await pmsRepo.clearTenantData(ctx);
      } else {
        const defaultDataset = getCachedDefaultWorkbookDataset();
        const existingInfo = await pmsRepo.getExtractInfo(ctx);
        if (
          !existingInfo.asAtDate ||
          existingInfo.asAtDate !== defaultDataset.extractInfo.asAtDate ||
          existingInfo.sourceFile !== defaultDataset.extractInfo.sourceFile
        ) {
          await pmsRepo.importExtractDataset(ctx, defaultDataset);
        }
        await pmsRepo.putPmsLinks(ctx, pmsLinks, { replaceAll: true });
        counts.pmsLinks = pmsLinks.length;
      }
    });

    const verifyPmsRepo = new TenantPmsRepository();
    const verifiedPmsCounts = await verifyPmsRepo.countAllTenantPmsRows(ctx);
    if (verifiedPmsCounts.pmsLinks < counts.pmsLinks) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection pms_links row count did not match imported total.',
      );
    }
  }

  if (modules.includes('documents')) {
    const docRepo = new TenantDocumentRepository();

    await docRepo.withTenantTransaction(ctx, async () => {
      if (store.documentGenerationConfigOverride !== undefined) {
        await docRepo.putDocumentGenerationTenantConfig(
          ctx,
          store.documentGenerationConfigOverride,
          'system-store-import',
        );
        counts.hasDocumentGenerationConfigOverride = true;
      }

      const templates = (store.documentTemplates ?? []).filter(
        (t) => !t.tenantId || t.tenantId === ctx.tenantId,
      );
      for (const t of templates) {
        await docRepo.putTemplate(ctx, { ...t, tenantId: ctx.tenantId });
        counts.documentTemplates += 1;
      }

      const versions = (store.documentTemplateVersions ?? []).filter(
        (v) => !v.tenantId || v.tenantId === ctx.tenantId,
      );
      for (const v of versions) {
        await docRepo.putTemplateVersion(ctx, { ...v, tenantId: ctx.tenantId });
        counts.documentTemplateVersions += 1;
      }

      const docs = (store.documents ?? []).filter(
        (d) => !d.tenantId || d.tenantId === ctx.tenantId,
      );
      for (const d of docs) {
        await docRepo.putDocument(ctx, { ...d, tenantId: ctx.tenantId });
        counts.documents += 1;
      }

      const validDocIds = new Set(
        (
          await docRepo.listDocuments(ctx, {
            includeDeleted: true,
            includeRestricted: true, // Reason: seed/import verifier must count every persisted tenant document regardless of barriers.
          })
        ).map((d) => d.id),
      );
      const links = (store.documentLinks ?? []).filter(
        (l) =>
          (!l.tenantId || l.tenantId === ctx.tenantId) &&
          validDocIds.has(l.documentId),
      );
      for (const l of links) {
        await docRepo.putDocumentLink(ctx, { ...l, tenantId: ctx.tenantId });
        counts.documentLinks += 1;
      }

      const validTemplateIds = new Set(
        (await docRepo.listTemplates(ctx)).map((t) => t.id),
      );
      const validVersionIds = new Set(
        (await docRepo.listAllTemplateVersions(ctx)).map((v) => v.id),
      );
      const usageEvents = (store.templateUsageEvents ?? []).filter(
        (ev) =>
          (!ev.tenantId || ev.tenantId === ctx.tenantId) &&
          validTemplateIds.has(ev.templateId) &&
          validVersionIds.has(ev.templateVersionId),
      );
      for (const ev of usageEvents) {
        await docRepo.putUsageEvent(ctx, { ...ev, tenantId: ctx.tenantId });
        counts.templateUsageEvents += 1;
      }
    });

    // Verify counts via a fresh repository instance
    const verifyDocRepo = new TenantDocumentRepository();
    const [
      verifiedTemplates,
      verifiedVersions,
      verifiedDocs,
      verifiedLinks,
      verifiedEvents,
    ] = await Promise.all([
      verifyDocRepo.listTemplates(ctx),
      verifyDocRepo.listAllTemplateVersions(ctx),
      verifyDocRepo.listDocuments(ctx, {
        includeDeleted: true,
        includeRestricted: true, // Reason: seed/import verifier must count every persisted tenant document regardless of barriers.
      }),
      verifyDocRepo.listAllDocumentLinks(ctx),
      verifyDocRepo.listUsageEvents(ctx),
    ]);

    if (
      verifiedTemplates.length < counts.documentTemplates ||
      verifiedVersions.length < counts.documentTemplateVersions ||
      verifiedDocs.length < counts.documents ||
      verifiedLinks.length < counts.documentLinks ||
      verifiedEvents.length < counts.templateUsageEvents
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection document metadata row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('document-store')) {
    const docStoreRepo = new TenantDocumentStoreRepository();

    await docStoreRepo.withTenantTransaction(ctx, async () => {
      if (
        store.documentStoreConfigOverride &&
        Object.keys(store.documentStoreConfigOverride).length > 0
      ) {
        await docStoreRepo.putDocumentStoreTenantConfig(
          ctx,
          store.documentStoreConfigOverride,
          'system-store-import',
        );
        counts.hasDocumentStoreConfigOverride = true;
      }

      const nowIso = new Date().toISOString();
      for (const p of store.people ?? []) {
        const oid = p.entraObjectId?.trim();
        if (
          p.isEmployee &&
          !p.mergedIntoId &&
          oid &&
          !p.tags?.includes('no-entra-id')
        ) {
          const upn =
            p.emails?.find((e) => e.isPrimary)?.address ||
            p.emails?.[0]?.address ||
            null;
          await docStoreRepo.putPersonEntraIdentity(ctx, {
            tenantId: ctx.tenantId,
            personId: p.id,
            entraObjectId: oid,
            ...(upn ? { upn } : {}),
            populatedSource: 'admin_provisioned',
            updatedAt: nowIso,
          });
        }
      }

      const locations = (store.matterDocumentLocations ?? []).filter(
        (loc) => !loc.tenantId || loc.tenantId === ctx.tenantId,
      );
      for (const loc of locations) {
        await docStoreRepo.putMatterLocation(ctx, {
          ...loc,
          tenantId: ctx.tenantId,
        });
        counts.matterDocumentLocations += 1;
      }

      const scopes = (store.documentStoreFolderScopes ?? []).filter(
        (s) => !s.tenantId || s.tenantId === ctx.tenantId,
      );
      for (const s of scopes) {
        await docStoreRepo.putFolderScope(ctx, {
          ...s,
          tenantId: ctx.tenantId,
        });
        counts.documentStoreFolderScopes += 1;
      }

      const jobs = (store.documentLifecycleJobs ?? []).filter(
        (j) => !j.tenantId || j.tenantId === ctx.tenantId,
      );
      for (const j of jobs) {
        await docStoreRepo.putLifecycleJob(ctx, {
          ...j,
          tenantId: ctx.tenantId,
        });
        counts.documentLifecycleJobs += 1;
      }

      const findings = (store.documentReconciliationFindings ?? []).filter(
        (f) => !f.tenantId || f.tenantId === ctx.tenantId,
      );
      for (const f of findings) {
        await docStoreRepo.putReconciliationFinding(ctx, {
          ...f,
          tenantId: ctx.tenantId,
        });
        counts.documentReconciliationFindings += 1;
      }

      const auditEvents = (store.documentStoreAuditEvents ?? []).filter(
        (ev) => !ev.tenantId || ev.tenantId === ctx.tenantId,
      );
      for (const ev of auditEvents) {
        await docStoreRepo.appendAuditEvent(ctx, {
          ...ev,
          tenantId: ctx.tenantId,
        });
        counts.documentStoreAuditEvents += 1;
      }
    });

    const verifyDocStoreRepo = new TenantDocumentStoreRepository();
    const [
      verifiedLocations,
      verifiedScopes,
      verifiedJobs,
      verifiedFindings,
      verifiedAudits,
    ] = await Promise.all([
      verifyDocStoreRepo.listAllMatterLocations(ctx),
      verifyDocStoreRepo.listFolderScopes(ctx),
      verifyDocStoreRepo.listLifecycleJobs(ctx),
      verifyDocStoreRepo.listReconciliationFindings(ctx),
      verifyDocStoreRepo.listAuditEvents(ctx),
    ]);

    if (
      verifiedLocations.length < counts.matterDocumentLocations ||
      verifiedScopes.length < counts.documentStoreFolderScopes ||
      verifiedJobs.length < counts.documentLifecycleJobs ||
      verifiedFindings.length < counts.documentReconciliationFindings ||
      verifiedAudits.length < counts.documentStoreAuditEvents
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection document store metadata row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('key-dates')) {
    const keyDateRepo = new TenantKeyDateRepository();
    const matters =
      (store.matters?.length ?? 0) > 0
        ? store.matters!
        : ((await new TenantMatterRepository().listAllMattersUnfiltered(
            ctx,
          )) as unknown as Matter[]);
    const matterIdSet = new Set(matters.map((m) => m.id));
    const enquiries =
      (store.enquiries?.length ?? 0) > 0
        ? store.enquiries!
        : ((await new TenantIntakeQuoteRepository().listAllEnquiriesUnfiltered(
            ctx,
          )) as Array<{ id: string }>);
    const enquiryIdSet = new Set(enquiries.map((e) => e.id));

    await keyDateRepo.withTenantTransaction(ctx, async () => {
      if (store.keyDatesConfigOverride !== undefined) {
        await keyDateRepo.putKeyDatesTenantConfig(
          ctx,
          store.keyDatesConfigOverride as unknown as import('@platform/core').KeyDatesConfiguration,
          'system-store-import',
        );
        counts.hasKeyDatesConfigOverride = true;
      }

      const keyDates = (store.keyDates ?? []).filter(
        (kd) =>
          (!kd.matterId || matterIdSet.has(kd.matterId)) &&
          (!kd.enquiryId || enquiryIdSet.has(kd.enquiryId)),
      );
      const importedKeyDateIds = new Set<string>(keyDates.map((kd) => kd.id));
      await keyDateRepo.importKeyDates(ctx, keyDates);
      counts.keyDates += keyDates.length;

      for (const na of store.keyDateNotApplicable ?? []) {
        if (!matterIdSet.has(na.matterId)) continue;
        await keyDateRepo.putNotApplicable(ctx, na);
        counts.keyDateNotApplicable += 1;
      }
      for (const rs of store.keyDateReminderStates ?? []) {
        if (!importedKeyDateIds.has(rs.keyDateId)) continue;
        await keyDateRepo.putReminderState(ctx, rs);
        counts.keyDateReminderStates += 1;
      }
      for (const cs of store.keyDateCalendarSyncs ?? []) {
        if (!importedKeyDateIds.has(cs.keyDateId)) continue;
        await keyDateRepo.putCalendarSync(ctx, cs);
        counts.keyDateCalendarSyncs += 1;
      }
    });

    const verifyKdRepo = new TenantKeyDateRepository();
    const verifiedKdCounts = await verifyKdRepo.countAllTenantKeyDateRows(ctx);
    if (
      verifiedKdCounts.keyDates < counts.keyDates ||
      verifiedKdCounts.notApplicable < counts.keyDateNotApplicable ||
      verifiedKdCounts.reminderStates < counts.keyDateReminderStates ||
      verifiedKdCounts.calendarSyncs < counts.keyDateCalendarSyncs ||
      (counts.hasKeyDatesConfigOverride && !verifiedKdCounts.hasConfigOverride)
    ) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection key dates row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('registers')) {
    const registerRepo = new TenantRegisterRepository();
    const registerRows: RegisterRecord[] = (store.registerRecords ?? []).filter(
      (r) => r.registerTypeKey !== 'sign_off',
    );
    if (registerRows.length > 0) {
      await registerRepo.putRegisterRecords(ctx, registerRows);
      counts.registerRecords = registerRows.length;
    }
    if (store.registersConfigOverride !== undefined) {
      await new TenantCatalogueRepository().putModuleConfig<RegistersConfiguration>(
        ctx,
        'registers',
        store.registersConfigOverride,
        ctx.actorId || 'system:import',
      );
      counts.hasRegistersConfigOverride = true;
    }
    const verifyRegRepo = new TenantRegisterRepository();
    const verifiedRegCounts = await verifyRegRepo.countAllTenantRegisterRows(ctx);
    if (verifiedRegCounts.registerRecords < counts.registerRecords) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection registers row counts did not match imported totals.',
      );
    }
  }

  if (modules.includes('audit')) {
    const auditRepo = new TenantAuditRepository();
    const rawEntries = store.audit ?? [];
    // Deduplicate by id and insert oldest-first so BIGSERIAL `seq` preserves chronological order
    const seenIds = new Set<string>();
    const chronologicalEntries: FirmAuditEntryInput[] = [];
    for (let i = rawEntries.length - 1; i >= 0; i--) {
      const entry = rawEntries[i]!;
      if (!entry.id || seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      chronologicalEntries.push({
        id: entry.id,
        recordType: entry.recordType,
        recordId: entry.recordId,
        action: entry.action,
        field: entry.field,
        oldValue: entry.oldValue,
        newValue: entry.newValue,
        byId: entry.byId,
        at: entry.at,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.snapshot !== undefined ? { snapshot: entry.snapshot } : {}),
      });
    }

    await auditRepo.importAuditEntries(ctx, chronologicalEntries);
    counts.auditEntries = chronologicalEntries.length;

    const verifyAuditRepo = new TenantAuditRepository();
    const verifiedAuditCount = await verifyAuditRepo.countAuditEntries(ctx);
    if (verifiedAuditCount < counts.auditEntries) {
      throw new Error(
        'STORE_IMPORT_VERIFICATION_FAILED: Fresh-connection audit_entries row count did not match imported total.',
      );
    }
  }

  return {
    tenantId: ctx.tenantId,
    environment: ctx.environment,
    modules,
    counts,
  };
}
