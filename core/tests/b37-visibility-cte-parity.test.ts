/**
 * R943 / R942 / R949 Materialised Visibility CTE Parity & Rule 9 Two-Tenant Suite
 *
 * Tick-list of every rewired visibility CTE call site from Stage 1 B37 Report §3.1 item 4
 * (all 35 call sites across 6 repositories, backing 38 repository methods + paged/queue callers):
 *
 * 1. TenantDocumentRepository (`core/src/tenancy/documentRepository.ts`)
 *    - `:750`  `getDocumentById`
 *    - `:790`  `listDocuments`
 *    - `:890`  `listDocumentsByIds`
 *    - `:1019` `listDocumentsForEntity`
 *    - `:1089` `listVisibleDocumentsPage` (paged with count)
 *
 * 2. TenantIntakeQuoteRepository (`core/src/tenancy/intakeQuoteRepository.ts`)
 *    - `:1438` `getEnquiryById`
 *    - `:1528` `buildVisibleEnquiriesWhereSql` -> `listVisibleEnquiries`, `listVisibleEnquiriesPageWithCount` (paged with count), `listVisibleIntakeQueuePageWithCount`
 *    - `:2305` `getQuoteByIdForUpdateInTx`
 *    - `:2350` `getQuoteById`
 *    - `:2428` `buildVisibleQuotesWhereSql` -> `listVisibleQuotes`, `listVisibleQuotesPageWithCount` (paged with count), `listVisibleIntakeQueuePageWithCount`
 *    - `:2913` `listVisibleIntakeQueuePageWithCount` (unified UNION ALL queue in all 3 modes)
 *    - `:3162` `getQuoteByIdOrReference`
 *    - `:3301` `listEnquiriesByIds`
 *    - `:3361` `listQuotesByIds`
 *    - `:3542` `findSqlConflictEnquiryCandidates` (duplicate/conflict candidate query)
 *    - `:3596` `listHiddenEnquiryIds` (full scan + `ids` filter)
 *    - `:3638` `isEnquiryHiddenFromViewer`
 *    - `:3667` `listHiddenQuoteIds` (full scan + `ids` filter)
 *    - `:3704` `isQuoteHiddenFromViewerInTx` + `isQuoteHiddenFromViewer`
 *
 * 3. TenantOutboxRepository (`core/src/tenancy/outboxRepository.ts`)
 *    - `:1490` `listVisibleOutboxRecordsForAdmin`
 *    - `:1583` `getVisibleOutboxRecordForAdmin`
 *    - `:1671` `getVisibleOutboxAttachmentForAdmin`
 *
 * 4. TenantRegisterRepository (`core/src/tenancy/registerRepository.ts`)
 *    - `:668`  `getRegisterRecordById`
 *    - `:722`  `listVisibleRegisterRecords`
 *    - `:834`  `listTransitionsForRecord`
 *
 * 5. TenantSearchRepository (`core/src/tenancy/searchRepository.ts`)
 *    - `:397`  `searchRecords` (all 9 entity scopes: person, organisation, matter, enquiry, quote, task, document, key_date [R949 missing parent], register_record)
 *
 * 6. TenantTaskWorkflowRepository (`core/src/tenancy/taskWorkflowRepository.ts`)
 *    - `:897`  `getTaskById`
 *    - `:1004` `buildVisibleTasksWhereSql` -> `listVisibleTasks`, `listVisibleTasksPageWithCount` (paged with count)
 *    - `:1455` `countUrgentBadgeTasksForUser` (overdue open-task count)
 *    - `:1633` `listNotificationsForUser`
 *    - `:2027` `getSignOffById`
 *    - `:2075` `listVisibleSignOffs`
 *    - `:2145` `listTasksByIds`
 *    - `:2287` `listHiddenTaskIds`
 *    - `:2414` `getRecentlyViewedForUser`
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  GLOBAL_SEARCH_ENTITY_TYPES,
  TenantCorrespondenceRepository,
  TenantDocumentRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  TenantPartyRepository,
  TenantRegisterRepository,
  TenantSearchRepository,
  TenantTaskWorkflowRepository,
  buildCorrespondenceVisibleSql,
  buildCteCorrespondenceVisibleSql,
  buildDocumentBarrierVisibleSql,
  buildDocumentVisibleSql,
  buildEnquiryVisibleSqlPredicate,
  buildMatterHiddenFromViewerSql,
  buildOrganisationVisibleSql,
  buildPersonVisibleSql,
  buildQuoteVisibleSqlPredicate,
  buildRegisterEmployeeClientVisibleSqlPredicate,
  buildRegisterRecordVisibleSqlPredicate,
  buildTargetBarrierHiddenSql,
  buildTaskVisibleSqlPredicate,
  buildVisibilityCteDefinitions,
  resolveTenantFromVerifiedToken,
  type GeneratedDocumentRecord,
  type GlobalSearchEntityType,
  type KeyDate,
  type TenantContext,
  type TenantQuoteRecord,
  type TenantSignOffRecord,
  type TenantTaskLinkedRecord,
  type TenantTaskRecord,
  type VisibilityCteScope,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import type {
  Enquiry,
  Matter,
  Organisation,
  Person,
  Quote,
  Task,
} from '@/domain/types';
import { resetAllDemoData } from '@/server/services';
import { testTenantCtx } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';

const PARITY_TOKEN = 'B37PARITYTOKEN';

interface ViewerCase {
  readonly label: string;
  readonly viewerId: string;
  readonly hasRestrictedMatterAccess: boolean;
}

const VIEWER_MATRIX: readonly ViewerCase[] = [
  {
    label: 'allowed_no_restricted',
    viewerId: 'P-000001',
    hasRestrictedMatterAccess: false,
  },
  {
    label: 'allowed_with_restricted',
    viewerId: 'P-000001',
    hasRestrictedMatterAccess: true,
  },
  {
    label: 'denied_no_restricted',
    viewerId: 'P-000002',
    hasRestrictedMatterAccess: false,
  },
  {
    label: 'denied_with_restricted',
    viewerId: 'P-000002',
    hasRestrictedMatterAccess: true,
  },
  {
    label: 'allow_and_deny_same_barrier',
    viewerId: 'P-000005',
    hasRestrictedMatterAccess: true,
  },
  {
    label: 'staff_allow_list_member',
    viewerId: 'P-000010',
    hasRestrictedMatterAccess: false,
  },
  {
    label: 'unrestricted_omitted_no_restricted',
    viewerId: 'P-000004',
    hasRestrictedMatterAccess: false,
  },
  {
    label: 'unrestricted_omitted_with_restricted',
    viewerId: 'P-000004',
    hasRestrictedMatterAccess: true,
  },
  {
    label: 'empty_viewer',
    viewerId: '',
    hasRestrictedMatterAccess: false,
  },
];

function sortedStrings(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function makeVerifiedCtx(tenantId: string, actorId: string): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Parity Actor ${actorId || 'empty'}`,
      email: `${(actorId || 'empty').toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles: ['partner', 'risk_compliance', 'admin'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-b37-parity-${tenantId}-${actorId || 'empty'}`,
  });
}

function buildInlineSearchCountsSql(): string {
  const buildKeyDateInline = (alias: string) => `(
    $11::boolean = TRUE
    AND ${alias}.team_id = ANY($12::text[])
    AND (
      ${alias}.matter_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.matters kdm
        WHERE kdm.tenant_id = ${alias}.tenant_id
          AND kdm.id = ${alias}.matter_id
          AND ${buildMatterHiddenFromViewerSql('kdm', 2, 3)}
      )
    )
    AND (
      ${alias}.enquiry_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.enquiries kde
        WHERE kde.tenant_id = ${alias}.tenant_id
          AND kde.id = ${alias}.enquiry_id
          AND NOT ${buildEnquiryVisibleSqlPredicate(2, 3, 'kde')}
      )
    )
  )`;

  const buildRegisterInline = (alias: string) => `(
    (
      (
        ${alias}.register_type_key = 'cdd'
        AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
          viewerParamIndex: 2,
          canViewCddParamIndex: 18,
          canBypassEmployeeCddParamIndex: 19,
        })}
      )
      OR (
        ${alias}.register_type_key <> 'cdd'
        AND ($13::boolean = TRUE OR $14::boolean = TRUE)
        AND ($13::boolean = TRUE OR ${alias}.register_type_key = 'undertaking')
      )
    )
    AND ${buildRegisterRecordVisibleSqlPredicate(2, 3, alias)}
  )`;

  const entityExpr = {
    person: `(
      COALESCE(p.first_name, '') || ' ' ||
      COALESCE(p.preferred_name, '') || ' ' ||
      COALESCE(p.other_names, '') || ' ' ||
      COALESCE(p.surname, '') || ' ' ||
      COALESCE(p.job_title, '') || ' ' ||
      COALESCE(p.primary_email_lower, '') || ' ' ||
      COALESCE(p.id, '')
    )`,
    organisation: `(
      COALESCE(o.legal_name, '') || ' ' ||
      COALESCE(o.trading_name, '') || ' ' ||
      COALESCE(o.company_number, '') || ' ' ||
      COALESCE(o.vat_number, '') || ' ' ||
      COALESCE(o.client_reference, '') || ' ' ||
      COALESCE(o.general_email, '') || ' ' ||
      COALESCE(o.main_phone, '') || ' ' ||
      COALESCE(o.website, '') || ' ' ||
      COALESCE(o.id, '')
    )`,
    matter: `(
      COALESCE(m.matter_number, '') || ' ' ||
      COALESCE(m.title, '') || ' ' ||
      COALESCE(m.practice_area_id, '') || ' ' ||
      COALESCE(m.work_type_subcategory_id, '') || ' ' ||
      COALESCE(m.status_id, '') || ' ' ||
      COALESCE(m.current_stage_id, '') || ' ' ||
      COALESCE(m.id, '')
    )`,
    enquiry: `(
      COALESCE(e.reference, '') || ' ' ||
      COALESCE(e.first_name, '') || ' ' ||
      COALESCE(e.last_name, '') || ' ' ||
      COALESCE(e.email, '') || ' ' ||
      COALESCE(e.phone, '') || ' ' ||
      COALESCE(e.postcode, '') || ' ' ||
      COALESCE(e.calling_on_behalf_of, '') || ' ' ||
      COALESCE(e.organisation_name, '') || ' ' ||
      COALESCE(e.practice_area_id, '') || ' ' ||
      COALESCE(e.summary_and_notes_json->>'matterSummary', '') || ' ' ||
      COALESCE(e.id, '')
    )`,
    quote: `(
      COALESCE(q.quote_reference, '') || ' ' ||
      COALESCE(q.prospect_name, '') || ' ' ||
      COALESCE(q.status, '') || ' ' ||
      COALESCE(q.fee_basis, '') || ' ' ||
      COALESCE(q.practice_area_id, '') || ' ' ||
      COALESCE(q.id, '')
    )`,
    task: `(
      COALESCE(t.reference, '') || ' ' ||
      COALESCE(t.title, '') || ' ' ||
      COALESCE(t.description, '') || ' ' ||
      COALESCE(t.status, '') || ' ' ||
      COALESCE(t.id, '')
    )`,
    document: `(
      COALESCE(d.title, '') || ' ' ||
      COALESCE(d.file_name, '') || ' ' ||
      COALESCE(d.document_type, '') || ' ' ||
      COALESCE(d.output_format, '') || ' ' ||
      COALESCE(d.template_name, '') || ' ' ||
      COALESCE(d.generated_by_name, '') || ' ' ||
      COALESCE(d.id, '')
    )`,
    key_date: `(
      COALESCE(kd.title, '') || ' ' ||
      COALESCE(kd.category, '') || ' ' ||
      COALESCE(kd.key_date_type_id, '') || ' ' ||
      COALESCE(kd.status, '') || ' ' ||
      COALESCE(kd.notes, '') || ' ' ||
      COALESCE(kd.id, '')
    )`,
    register_record: `(
      COALESCE(r.reference, '') || ' ' ||
      COALESCE(r.title, '') || ' ' ||
      COALESCE(r.register_type_key, '') || ' ' ||
      COALESCE(r.status, '') || ' ' ||
      COALESCE(r.id, '')
    )`,
  };

  const matchSql = (expr: string) => `(
    (${expr}) ILIKE $5
    OR ($7::text IS NOT NULL AND to_tsvector('simple', ${expr}) @@ to_tsquery('simple', $7))
    OR ($4::text <> '' AND to_tsvector('simple', ${expr}) @@ websearch_to_tsquery('simple', $4))
    OR (char_length($4::text) >= 3 AND $4::text <% (${expr}))
  )`;

  return `
    WITH inline_hits AS (
      SELECT 'person'::text AS entity_type, p.id
        FROM public.people p
       WHERE p.tenant_id = $1 AND p.merged_into_id IS NULL
         AND ${buildPersonVisibleSql('p', 2)}
         AND (${matchSql(entityExpr.person)} OR EXISTS (
           SELECT 1 FROM public.person_emails pe
            WHERE pe.tenant_id = p.tenant_id AND pe.person_id = p.id AND pe.active = TRUE
              AND (pe.email_lower ILIKE $5 OR (char_length($4::text) >= 3 AND $4::text <% pe.email_lower))
         ))
      UNION ALL
      SELECT 'organisation'::text AS entity_type, o.id
        FROM public.organisations o
       WHERE o.tenant_id = $1 AND o.merged_into_id IS NULL
         AND ${buildOrganisationVisibleSql('o', 2)}
         AND ${matchSql(entityExpr.organisation)}
      UNION ALL
      SELECT 'matter'::text AS entity_type, m.id
        FROM public.matters m
       WHERE m.tenant_id = $1 AND m.client_id <> 'O-KEYDATE-STUB'
         AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 3)}
         AND ${matchSql(entityExpr.matter)}
      UNION ALL
      SELECT 'enquiry'::text AS entity_type, e.id
        FROM public.enquiries e
       WHERE e.tenant_id = $1
         AND ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}
         AND ${matchSql(entityExpr.enquiry)}
      UNION ALL
      SELECT 'quote'::text AS entity_type, q.id
        FROM public.quotes q
       WHERE q.tenant_id = $1
         AND $9::boolean = TRUE AND ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}
         AND ${matchSql(entityExpr.quote)}
      UNION ALL
      SELECT 'task'::text AS entity_type, t.id
        FROM public.tasks t
       WHERE t.tenant_id = $1
         AND ${buildTaskVisibleSqlPredicate(2, 3, 't')}
         AND ${matchSql(entityExpr.task)}
      UNION ALL
      SELECT 'document'::text AS entity_type, d.id
        FROM public.documents d
       WHERE d.tenant_id = $1
         AND $8::boolean = TRUE AND d.is_deleted = FALSE
         AND ${buildDocumentVisibleSql('d', 2, 3)}
         AND ${matchSql(entityExpr.document)}
      UNION ALL
      SELECT 'key_date'::text AS entity_type, kd.id
        FROM public.key_dates kd
       WHERE kd.tenant_id = $1
         AND ${buildKeyDateInline('kd')}
         AND ${matchSql(entityExpr.key_date)}
      UNION ALL
      SELECT 'register_record'::text AS entity_type, r.id
        FROM public.register_records r
       WHERE r.tenant_id = $1
         AND ${buildRegisterInline('r')}
         AND ${matchSql(entityExpr.register_record)}
      UNION ALL
      SELECT 'correspondence'::text AS entity_type, ce.id
        FROM public.correspondence_entries ce
       WHERE ce.tenant_id = $1
         AND ${buildCorrespondenceVisibleSql('ce', 2, 3, {
           canViewQuotes: 9,
           canViewMoneyOnAccount: 20,
           canViewFinanceMatter: 21,
         })}
         AND (
           (COALESCE(ce.id, '') || ' ' || COALESCE(ce.subject, '') || ' ' || COALESCE(ce.summary, '')) ILIKE $5
           OR (char_length($4::text) >= 3 AND $4::text <% (COALESCE(ce.id, '') || ' ' || COALESCE(ce.subject, '') || ' ' || COALESCE(ce.summary, '')))
           OR ($7::text IS NOT NULL AND to_tsvector('simple', COALESCE(ce.id, '') || ' ' || COALESCE(ce.subject, '') || ' ' || COALESCE(ce.summary, '') || ' ' || left(COALESCE(ce.body_text, ''), 20000)) @@ to_tsquery('simple', $7))
           OR ($4::text <> '' AND to_tsvector('simple', COALESCE(ce.id, '') || ' ' || COALESCE(ce.subject, '') || ' ' || COALESCE(ce.summary, '') || ' ' || left(COALESCE(ce.body_text, ''), 20000)) @@ websearch_to_tsquery('simple', $4))
           OR EXISTS (
             SELECT 1
               FROM public.correspondence_attachments ca
              WHERE ca.tenant_id = ce.tenant_id
                AND ca.entry_id = ce.id
                AND (
                  COALESCE(ca.file_name, '') ILIKE $5
                  OR (char_length($4::text) >= 3 AND $4::text <% COALESCE(ca.file_name, ''))
                )
                AND (
                  ca.storage_mode <> 'document_ref'
                  OR EXISTS (
                    SELECT 1
                      FROM public.documents d_ca
                     WHERE d_ca.tenant_id = ca.tenant_id
                       AND d_ca.id = ca.document_id
                       AND ${buildDocumentVisibleSql('d_ca', 2, 3)}
                  )
                )
           )
         )
    )
    SELECT entity_type, id
      FROM inline_hits
     WHERE ($10::boolean IS NOT NULL)
       AND ($6::text IS NOT NULL)
       AND entity_type = ANY($15::text[])
     LIMIT $16::int OFFSET $17::int
  `;
}

function buildInlineAdminOutboxWhereSql(): string {
  return `(
    (eo.matter_id IS NOT NULL OR eo.quote_id IS NOT NULL OR eo.enquiry_id IS NOT NULL)
    AND (
      eo.matter_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.matters m
         WHERE m.tenant_id = eo.tenant_id
           AND m.id = eo.matter_id
           AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 'FALSE')}
      )
    )
    AND (
      eo.quote_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.quotes q
         WHERE q.tenant_id = eo.tenant_id
           AND q.id = eo.quote_id
           AND ${buildQuoteVisibleSqlPredicate(2, 'FALSE', 'q')}
      )
    )
    AND (
      eo.enquiry_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.enquiries e
         WHERE e.tenant_id = eo.tenant_id
           AND e.id = eo.enquiry_id
           AND ${buildEnquiryVisibleSqlPredicate(2, 'FALSE', 'e')}
      )
    )
    AND (
      eo.target_person_id IS NULL
      OR NOT ${buildTargetBarrierHiddenSql('person', 'eo.target_person_id', 2, 'eo.tenant_id')}
    )
    AND (
      eo.target_organisation_id IS NULL
      OR NOT ${buildTargetBarrierHiddenSql('organisation', 'eo.target_organisation_id', 2, 'eo.tenant_id')}
    )
    AND (
      eo.related_matter_ids_json IS NULL
      OR jsonb_typeof(eo.related_matter_ids_json) <> 'array'
      OR NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements_text(eo.related_matter_ids_json) AS rm(matter_id)
          JOIN public.matters m_rel
            ON m_rel.tenant_id = eo.tenant_id
           AND m_rel.id = rm.matter_id
         WHERE ${buildMatterHiddenFromViewerSql('m_rel', 2, 'FALSE')}
      )
    )
  )`;
}

describe('B37 R943: Materialised visibility CTE parity across every rewired method, viewer & two tenants', () => {
  const ctxA = testTenantCtx('P-000001', {
    roles: ['partner', 'risk_compliance', 'admin'],
    mfaVerified: true,
  });
  const ctxAEmpty = makeVerifiedCtx('not-a-law-firm', '');
  const ctxB = makeVerifiedCtx('tenant-bravo', 'P-000001');

  const matterRepo = new TenantMatterRepository();
  const partyRepo = new TenantPartyRepository();
  const barrierRepo = new TenantInformationBarrierRepository();
  const iqRepo = new TenantIntakeQuoteRepository();
  const docRepo = new TenantDocumentRepository();
  const kdRepo = new TenantKeyDateRepository();
  const taskRepo = new TenantTaskWorkflowRepository();
  const regRepo = new TenantRegisterRepository();
  const outboxRepo = new TenantOutboxRepository();
  const searchRepo = new TenantSearchRepository();

  let openTeamId = '';

  // People & organisations
  let barredPersonId = '';
  let addClientPersonId = '';
  let openPersonId = '';
  let barredOrgId = '';
  let openOrgId = '';

  // Matters covering all barrier / staff-matter targets
  let directBarrierMatterId = '';
  let personCascadeMatterId = '';
  let orgCascadeMatterId = '';
  let additionalClientMatterId = '';
  let staffNoAllowListMatterId = '';
  let staffWithAllowListMatterId = '';
  let openMatterId = '';

  // Enquiries
  let draftEnqId = '';
  let barredPersonEnqId = '';
  let barredOrgEnqId = '';
  let staffAllowEnqId = '';
  let openEnqId = '';

  // Quotes
  let barredPersonQuoteId = '';
  let barredOrgQuoteId = '';
  let staffQuoteId = '';
  let draftEnqQuoteId = '';
  let openQuoteId = '';
  const openQuoteRef = 'Q-B37PAR-OPEN';

  // Documents
  const directBarrierDocId = 'DOC-B37-PAR-DIRECT';
  const staffMatterDocId = 'DOC-B37-PAR-STAFF';
  const docLinkBarredOrgDocId = 'DOC-B37-PAR-LINK-ORG';
  const docLinkBarredMatterDocId = 'DOC-B37-PAR-LINK-MATTER';
  const openDocId = 'DOC-B37-PAR-OPEN';

  // Key dates
  let barredMatterKdId = '';
  let staffMatterKdId = '';
  let missingParentMatterKdId = '';
  let missingParentEnqKdId = '';
  let openKdId = '';

  // Tasks
  let taskBarredKdId = '';
  let taskStaffKdId = '';
  let taskBarredDocId = '';
  let taskBarredOrgId = '';
  let taskOpenId = '';

  // Register records & sign-offs
  let regDirectMatterId = '';
  let regAddClientMatterId = '';
  let regStaffAllowId = '';
  let regBarredOrgId = '';
  let regBarredEnqOrgId = '';
  let regCddBarredPersonId = '';
  let regOpenId = '';
  let soBarredMatterId = '';
  let soStaffNoAllowId = '';
  let soOpenId = '';

  // Outbox rows
  let eoBarredMatterId = '';
  let eoBarredOrgQuoteId = '';
  let eoBarredOrgEnqId = '';
  let eoTargetPersonId = '';
  let eoRelatedStaffMatterId = '';
  let eoOpenId = '';
  let eoUnlinkedId = '';

  // Tenant B records (for Rule 9 two-tenant isolation)
  let tenantBPersonId = '';
  let tenantBOrgId = '';
  let tenantBMatterId = '';
  let tenantBEnqId = '';
  let tenantBQuoteId = '';
  let tenantBQuoteRef = '';
  let tenantBDocId = '';
  let tenantBKdId = '';
  let tenantBTaskId = '';
  let tenantBRegId = '';
  let tenantBSignOffId = '';
  let tenantBOutboxId = '';

  async function queryIds(
    sql: string,
    params: readonly unknown[],
    ctx: TenantContext = ctxA,
  ): Promise<string[]> {
    return taskRepo.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{ id: string }>(sql, params);
      return sortedStrings(res.rows.map((r) => r.id));
    });
  }

  beforeAll(async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const nowIso = '2026-12-01T10:00:00.000Z';

    const seedPeople = await partyRepo.listAllPeople<Person>(ctxA);
    const baseExtPerson = seedPeople.find(
      (p) =>
        !p.isEmployee &&
        !p.mergedIntoId &&
        !p.employment &&
        !p.entraObjectId &&
        !p.appRole &&
        !(p.roles && p.roles.length > 0),
    )!;
    const seedOrgs = await partyRepo.listAllOrganisations<Organisation>(ctxA);
    const baseOrg = seedOrgs.find((o) => !o.mergedIntoId)!;
    const baseMatter = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001', {
      includeRestricted: true,
    }))!;
    openTeamId = baseMatter.owningTeamId ?? 'T-CORP';

    // 1. Seed Tenant A people & organisations
    barredPersonId = await partyRepo.allocateNextPersonId(ctxA);
    addClientPersonId = await partyRepo.allocateNextPersonId(ctxA);
    openPersonId = await partyRepo.allocateNextPersonId(ctxA);
    for (const [id, first, surname] of [
      [barredPersonId, 'Rhys', `${PARITY_TOKEN} BarredPerson`],
      [addClientPersonId, 'Elen', `${PARITY_TOKEN} AdditionalClient`],
      [openPersonId, 'Owain', `${PARITY_TOKEN} OpenPerson`],
    ] as const) {
      await partyRepo.putPerson(ctxA, {
        ...baseExtPerson,
        id,
        firstName: first,
        middleNames: '',
        surname,
        preferredName: '',
        otherNames: [],
        isEmployee: false,
        employeeRoleId: null,
        appRole: null,
        roles: undefined,
        permissionOverrides: undefined,
        departmentId: null,
        employment: null,
        entraObjectId: null,
        emails: [],
        phones: [],
        addresses: [],
        createdFromEnquiryId: null,
        hasRestrictedAccessUserIds: false,
        restrictedAccessUserIds: [],
        mergedIntoId: null,
      });
    }

    barredOrgId = await partyRepo.allocateNextOrganisationId(ctxA);
    openOrgId = await partyRepo.allocateNextOrganisationId(ctxA);
    for (const [id, name] of [
      [barredOrgId, `${PARITY_TOKEN} Barred Holdings Ltd`],
      [openOrgId, `${PARITY_TOKEN} Open Ventures Ltd`],
    ] as const) {
      await partyRepo.putOrganisation(ctxA, {
        ...baseOrg,
        id,
        legalName: name,
        tradingName: name,
        mergedIntoId: null,
      });
    }

    // 2. Seed Tenant A matters (direct barrier, person cascade, org cascade, additional_client_ids, both staff variants, open)
    directBarrierMatterId = await matterRepo.allocateNextMatterId(ctxA);
    personCascadeMatterId = await matterRepo.allocateNextMatterId(ctxA);
    orgCascadeMatterId = await matterRepo.allocateNextMatterId(ctxA);
    additionalClientMatterId = await matterRepo.allocateNextMatterId(ctxA);
    staffNoAllowListMatterId = await matterRepo.allocateNextMatterId(ctxA);
    staffWithAllowListMatterId = await matterRepo.allocateNextMatterId(ctxA);
    openMatterId = await matterRepo.allocateNextMatterId(ctxA);
    const tempDeletedMatterId = await matterRepo.allocateNextMatterId(ctxA);

    const putParityMatter = async (
      id: string,
      overrides: Partial<Matter>,
    ) => {
      await matterRepo.putMatter(
        ctxA,
        {
          ...baseMatter,
          id,
          matterNumber: `B37P-${id}`,
          clientId: openPersonId,
          additionalClientIds: [],
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000004',
          teamMemberIds: ['P-000001', 'P-000004'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: undefined,
          owningTeamId: openTeamId,
          ...overrides,
        },
        { expectedRowVersion: null },
      );
    };

    await putParityMatter(directBarrierMatterId, {
      title: `${PARITY_TOKEN} Direct Barrier Matter`,
    });
    await putParityMatter(personCascadeMatterId, {
      title: `${PARITY_TOKEN} Person Cascade Matter`,
      clientId: barredPersonId,
    });
    await putParityMatter(orgCascadeMatterId, {
      title: `${PARITY_TOKEN} Org Cascade Matter`,
      clientId: barredOrgId,
    });
    await putParityMatter(additionalClientMatterId, {
      title: `${PARITY_TOKEN} Additional Client Matter`,
      clientId: openOrgId,
      additionalClientIds: [addClientPersonId],
    });
    await putParityMatter(staffNoAllowListMatterId, {
      title: `${PARITY_TOKEN} Staff No AllowList Matter`,
      clientId: openOrgId,
      responsiblePartnerId: 'P-000002',
      supervisingPartnerId: 'P-000002',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000002'],
      isStaffMatter: true,
      restrictedAccessUserIds: [],
    });
    await putParityMatter(staffWithAllowListMatterId, {
      title: `${PARITY_TOKEN} Staff With AllowList Matter`,
      clientId: openOrgId,
      responsiblePartnerId: 'P-000002',
      supervisingPartnerId: 'P-000002',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000002'],
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-000010'],
    });
    await putParityMatter(openMatterId, {
      title: `${PARITY_TOKEN} Open Matter`,
      clientId: openOrgId,
    });
    await putParityMatter(tempDeletedMatterId, {
      title: 'Temporary matter for missing-parent R949 key date',
      clientId: openOrgId,
    });

    // 3. Seed Enquiries
    draftEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    barredPersonEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    barredOrgEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    staffAllowEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    openEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    const seedEnq = (await iqRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxA))[0]!;

    const putParityEnq = async (id: string, overrides: Partial<Enquiry>) => {
      await iqRepo.putEnquiry(ctxA, {
        ...seedEnq,
        id,
        reference: `ENQ-${id}`,
        status: 'New',
        firstName: PARITY_TOKEN,
        lastName: id,
        callingOnBehalfOf: PARITY_TOKEN,
        otherPartiesNamed: PARITY_TOKEN,
        linkedPersonId: null,
        linkedOrganisationId: null,
        convertedMatterId: null,
        createdById: 'P-000001',
        takenById: 'P-000001',
        assignedToId: 'P-000001',
        ...overrides,
      });
    };

    await putParityEnq(draftEnqId, {
      status: 'Draft',
      lastName: 'DraftOnly',
    });
    await putParityEnq(barredPersonEnqId, {
      lastName: 'BarredPersonEnq',
      linkedPersonId: barredPersonId,
      convertedMatterId: personCascadeMatterId,
    });
    await putParityEnq(barredOrgEnqId, {
      lastName: 'BarredOrgEnq',
      linkedOrganisationId: barredOrgId,
    });
    await putParityEnq(staffAllowEnqId, {
      lastName: 'StaffAllowEnq',
      convertedMatterId: staffWithAllowListMatterId,
    });
    await putParityEnq(openEnqId, {
      lastName: 'OpenEnq',
      linkedOrganisationId: openOrgId,
    });

    // 4. Seed Quotes
    barredPersonQuoteId = await iqRepo.allocateNextQuoteId(ctxA);
    barredOrgQuoteId = await iqRepo.allocateNextQuoteId(ctxA);
    staffQuoteId = await iqRepo.allocateNextQuoteId(ctxA);
    draftEnqQuoteId = await iqRepo.allocateNextQuoteId(ctxA);
    openQuoteId = await iqRepo.allocateNextQuoteId(ctxA);
    const seedQuote = (
      await iqRepo.listAllQuotesUnfiltered<TenantQuoteRecord>(ctxA)
    )[0]!;

    const putParityQuote = async (
      id: string,
      reference: string,
      overrides: Partial<TenantQuoteRecord>,
    ) => {
      await iqRepo.putQuote(ctxA, {
        ...seedQuote,
        id,
        reference,
        status: 'Sent',
        prospectName: `${PARITY_TOKEN} ${id}`,
        linkedPersonId: null,
        linkedOrganisationId: null,
        linkedEnquiryId: null,
        convertedMatterId: null,
        ...overrides,
      });
    };

    await putParityQuote(barredPersonQuoteId, 'Q-B37PAR-PER', {
      linkedPersonId: barredPersonId,
      linkedEnquiryId: barredPersonEnqId,
      convertedMatterId: personCascadeMatterId,
    });
    await putParityQuote(barredOrgQuoteId, 'Q-B37PAR-ORG', {
      linkedOrganisationId: barredOrgId,
      linkedEnquiryId: barredOrgEnqId,
    });
    await putParityQuote(staffQuoteId, 'Q-B37PAR-STF', {
      convertedMatterId: staffNoAllowListMatterId,
    });
    await putParityQuote(draftEnqQuoteId, 'Q-B37PAR-DRF', {
      linkedEnquiryId: draftEnqId,
    });
    await putParityQuote(openQuoteId, openQuoteRef, {
      linkedOrganisationId: openOrgId,
      linkedEnquiryId: openEnqId,
    });

    // 5. Seed Documents + document_links
    const baseDoc = (id: string, overrides: Partial<GeneratedDocumentRecord>): GeneratedDocumentRecord => ({
      id,
      tenantId: ctxA.tenantId,
      title: `${PARITY_TOKEN} Doc ${id}`,
      fileName: `${id.toLowerCase()}.docx`,
      documentType: 'letter',
      outputFormat: 'docx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 128,
      fileSha256: `sha-${id}`,
      templateId: 'TPL-B37-PAR',
      templateName: 'B37 Parity Template',
      templateVersionId: 'TPLV-B37-PAR',
      templateVersionNumber: 1,
      storageProvider: 'local-fs',
      storageKey: `b37-parity/${id}`,
      generatedByUserId: 'P-000001',
      generatedAt: nowIso,
      isDeleted: false,
      ...overrides,
    });

    await docRepo.putDocument(
      ctxA,
      baseDoc(directBarrierDocId, { primaryMatterId: openMatterId }),
    );
    await docRepo.putDocument(
      ctxA,
      baseDoc(staffMatterDocId, { primaryMatterId: staffWithAllowListMatterId }),
    );
    await docRepo.putDocument(
      ctxA,
      baseDoc(docLinkBarredOrgDocId, { primaryMatterId: openMatterId }),
    );
    await docRepo.putDocumentLink(ctxA, {
      id: 'DL-B37-PAR-ORG',
      tenantId: ctxA.tenantId,
      documentId: docLinkBarredOrgDocId,
      entityType: 'organisation',
      entityId: barredOrgId,
      linkRole: 'recipient_party',
      createdAt: nowIso,
    });
    await docRepo.putDocument(
      ctxA,
      baseDoc(docLinkBarredMatterDocId, { primaryMatterId: null }),
    );
    await docRepo.putDocumentLink(ctxA, {
      id: 'DL-B37-PAR-MATTER',
      tenantId: ctxA.tenantId,
      documentId: docLinkBarredMatterDocId,
      entityType: 'matter',
      entityId: additionalClientMatterId,
      linkRole: 'source_matter',
      createdAt: nowIso,
    });
    await docRepo.putDocument(
      ctxA,
      baseDoc(openDocId, { primaryMatterId: openMatterId }),
    );
    await docRepo.putDocumentLink(ctxA, {
      id: 'DL-B37-PAR-OPEN-ORG',
      tenantId: ctxA.tenantId,
      documentId: openDocId,
      entityType: 'organisation',
      entityId: openOrgId,
      linkRole: 'primary_client',
      createdAt: nowIso,
    });

    // 6. Place active barriers covering matter, person, addClientPerson, organisation, and document
    //    with P-000001 allow, P-000002 deny, P-000005 BOTH allow & deny (deny wins!), P-000004 & P-000010 omitted.
    const barrierPrincipals = [
      { personId: 'P-000001', effect: 'allow' as const },
      { personId: 'P-000002', effect: 'deny' as const },
      { personId: 'P-000005', effect: 'allow' as const },
      { personId: 'P-000005', effect: 'deny' as const },
    ];
    await barrierRepo.withTenantTransaction(ctxA, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctxA, {
        name: 'B37 Parity Multi-Target Barrier',
        reason: 'Verify CTE visibility across all barrier target types and S1-D12 principals',
        sourceKind: 'manual',
        approvedByPersonId: 'P-000038',
        createdByPersonId: 'P-000003',
        targets: [
          { targetType: 'matter', targetId: directBarrierMatterId },
          { targetType: 'person', targetId: barredPersonId },
          { targetType: 'person', targetId: addClientPersonId },
          { targetType: 'organisation', targetId: barredOrgId },
          { targetType: 'document', targetId: directBarrierDocId },
        ],
        principals: barrierPrincipals,
      }),
    );

    // 7. Seed Key Dates (including R949 key dates whose parent matter/enquiry row is missing)
    const putParityKd = async (
      overrides: Omit<KeyDate, 'id'> & { id?: string },
    ): Promise<string> => {
      const id = overrides.id ?? (await kdRepo.allocateNextKeyDateId(ctxA));
      await kdRepo.putKeyDate(
        ctxA,
        { ...overrides, id },
        { expectedVersion: null, hasRestrictedMatterAccess: true },
      );
      return id;
    };

    const baseKdFields = {
      keyDateTypeId: 'court_deadline',
      category: 'court_deadline' as const,
      dueDate: '2027-09-01',
      isCritical: false,
      source: 'manual' as const,
      status: 'confirmed' as const,
      teamId: openTeamId,
      responsiblePersonIds: ['P-000001'],
      verification: {
        required: false,
        proposedById: 'P-000001',
        proposedAt: nowIso,
        verifiedById: 'P-000001',
        verifiedAt: nowIso,
      },
      createdById: 'P-000001',
      createdAt: nowIso,
      updatedById: 'P-000001',
      updatedAt: nowIso,
      version: 1,
    };

    barredMatterKdId = await putParityKd({
      ...baseKdFields,
      matterId: directBarrierMatterId,
      title: `${PARITY_TOKEN} Barred Matter KeyDate`,
    });
    staffMatterKdId = await putParityKd({
      ...baseKdFields,
      matterId: staffNoAllowListMatterId,
      title: `${PARITY_TOKEN} Staff Matter KeyDate`,
    });
    missingParentMatterKdId = await putParityKd({
      ...baseKdFields,
      matterId: tempDeletedMatterId,
      title: `${PARITY_TOKEN} Missing Parent Matter KeyDate`,
    });
    await matterRepo.deleteMatterById(ctxA, tempDeletedMatterId);

    missingParentEnqKdId = await putParityKd({
      ...baseKdFields,
      enquiryId: 'ENQ-MISSING-PARENT-R949',
      title: `${PARITY_TOKEN} Missing Parent Enquiry KeyDate`,
    });
    openKdId = await putParityKd({
      ...baseKdFields,
      matterId: openMatterId,
      title: `${PARITY_TOKEN} Open Matter KeyDate`,
    });

    // 8. Seed Tasks (overdue open tasks for badge counts + every linked record kind)
    const seedTask = (await taskRepo.listAllTasksUnfiltered<TenantTaskRecord>(ctxA))[0]!;
    const allViewers = ['P-000001', 'P-000002', 'P-000004', 'P-000005', 'P-000010'];
    const putParityTask = async (
      title: string,
      linkedKeyDateId: string | null,
      linkedRecords: readonly TenantTaskLinkedRecord[],
    ): Promise<string> => {
      const id = await taskRepo.allocateNextTaskId(ctxA);
      await taskRepo.putTask(ctxA, {
        ...seedTask,
        id,
        reference: `TSK-${id}`,
        title: `${PARITY_TOKEN} ${title}`,
        description: `${PARITY_TOKEN} task description`,
        status: 'To do',
        dueAt: '2026-01-01',
        assignedPersonId: 'P-000001',
        assignedPersonIds: allViewers,
        assignedTeamId: null,
        linkedKeyDateId,
        linkedRecords: [...linkedRecords],
      });
      return id;
    };

    taskBarredKdId = await putParityTask('Barred KD Task', barredMatterKdId, [
      {
        recordType: 'key_date' as unknown as TenantTaskLinkedRecord['recordType'],
        recordId: barredMatterKdId,
      },
      { recordType: 'matter', recordId: personCascadeMatterId },
      { recordType: 'enquiry', recordId: barredPersonEnqId },
      { recordType: 'quote', recordId: barredPersonQuoteId },
      { recordType: 'person', recordId: barredPersonId },
    ]);
    taskStaffKdId = await putParityTask('Staff KD Task', staffMatterKdId, [
      { recordType: 'matter', recordId: staffNoAllowListMatterId },
    ]);
    taskBarredDocId = await putParityTask('Barred Doc Task', null, [
      {
        recordType: 'document' as unknown as TenantTaskLinkedRecord['recordType'],
        recordId: docLinkBarredOrgDocId,
      },
    ]);
    taskBarredOrgId = await putParityTask('Barred Org Task', null, [
      { recordType: 'organisation', recordId: barredOrgId },
    ]);
    taskOpenId = await putParityTask('Open Task', openKdId, [
      { recordType: 'matter', recordId: openMatterId },
      { recordType: 'enquiry', recordId: openEnqId },
      { recordType: 'quote', recordId: openQuoteId },
      { recordType: 'person', recordId: openPersonId },
      { recordType: 'organisation', recordId: openOrgId },
      {
        recordType: 'document' as unknown as TenantTaskLinkedRecord['recordType'],
        recordId: openDocId,
      },
    ]);

    // 9. Seed Register records (with transitions) & Sign-offs
    const createParityReg = async (params: {
      registerTypeKey: string;
      title: string;
      matterId?: string | null;
      enquiryId?: string | null;
      personId?: string | null;
      organisationId?: string | null;
    }): Promise<string> => {
      const id = await regRepo.allocateNextRecordId(ctxA, {
        idPrefix: 'REG',
        padDigits: 6,
      });
      await regRepo.createRegisterRecord(ctxA, {
        id,
        registerTypeKey: params.registerTypeKey,
        reference: `R-${id}`,
        title: `${PARITY_TOKEN} ${params.title}`,
        status: 'recorded',
        matterId: params.matterId ?? null,
        enquiryId: params.enquiryId ?? null,
        personId: params.personId ?? null,
        organisationId: params.organisationId ?? null,
        fieldValues: {},
        createdById: 'P-000001',
      });
      return id;
    };

    regDirectMatterId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'Direct Matter Reg',
      matterId: directBarrierMatterId,
    });
    regAddClientMatterId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'AddClient Matter Reg',
      matterId: additionalClientMatterId,
    });
    regStaffAllowId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'Staff AllowList Reg',
      matterId: staffWithAllowListMatterId,
    });
    regBarredOrgId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'Barred Org Reg',
      organisationId: barredOrgId,
    });
    regBarredEnqOrgId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'Barred Org Enq Reg',
      enquiryId: barredOrgEnqId,
    });
    regCddBarredPersonId = await createParityReg({
      registerTypeKey: 'cdd',
      title: 'CDD Barred Person Reg',
      personId: barredPersonId,
    });
    regOpenId = await createParityReg({
      registerTypeKey: 'undertaking',
      title: 'Open Undertaking Reg',
      matterId: openMatterId,
    });

    const putParitySignOff = async (
      id: string,
      matterId: string,
      title: string,
    ): Promise<string> => {
      const rec: TenantSignOffRecord = {
        id,
        kind: 'write_off',
        title: `${PARITY_TOKEN} ${title}`,
        matterId,
        requestedById: 'P-000001',
        requestedAt: nowIso,
        assignedPartnerId: 'P-000001',
        status: 'Pending',
      };
      await taskRepo.putSignOff(ctxA, rec);
      return id;
    };
    soBarredMatterId = await putParitySignOff(
      'SO-B37-PAR-BARRED',
      directBarrierMatterId,
      'Barred SignOff',
    );
    soStaffNoAllowId = await putParitySignOff(
      'SO-B37-PAR-STAFF',
      staffNoAllowListMatterId,
      'Staff SignOff',
    );
    soOpenId = await putParitySignOff(
      'SO-B37-PAR-OPEN',
      openMatterId,
      'Open SignOff',
    );

    // 10. Seed Email Outbox rows with inline attachments
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n%B37-PARITY\n'));
    const enqueueParityEmail = async (
      key: string,
      links: {
        matterId?: string | null;
        quoteId?: string | null;
        enquiryId?: string | null;
        targetPersonId?: string | null;
        targetOrganisationId?: string | null;
        relatedMatterIds?: readonly string[] | null;
      },
    ): Promise<string> => {
      const res = await outboxRepo.enqueueEmail(ctxA, {
        idempotencyKey: `b37-parity-${key}`,
        templateKey: 'quote.send',
        recipients: { to: ['client@notalawfirm.example'] },
        subject: `${PARITY_TOKEN} Outbox ${key}`,
        htmlBody: '<p>Parity test</p>',
        textBody: 'Parity test',
        attachments: [
          {
            kind: 'inline',
            fileName: `${key}.pdf`,
            contentType: 'application/pdf',
            contentBytes: pdfBytes,
          },
        ],
        createdByPersonId: 'P-000001',
        ...links,
      });
      return res.record.id;
    };

    eoBarredMatterId = await enqueueParityEmail('barred-matter', {
      matterId: directBarrierMatterId,
    });
    eoBarredOrgQuoteId = await enqueueParityEmail('barred-org-quote', {
      quoteId: barredOrgQuoteId,
    });
    eoBarredOrgEnqId = await enqueueParityEmail('barred-org-enq', {
      enquiryId: barredOrgEnqId,
    });
    eoTargetPersonId = await enqueueParityEmail('target-person-on-open-matter', {
      matterId: openMatterId,
      targetPersonId: barredPersonId,
    });
    eoRelatedStaffMatterId = await enqueueParityEmail('related-staff-matter', {
      matterId: openMatterId,
      relatedMatterIds: [staffWithAllowListMatterId],
    });
    eoOpenId = await enqueueParityEmail('open', {
      matterId: openMatterId,
      quoteId: openQuoteId,
      enquiryId: openEnqId,
      targetOrganisationId: openOrgId,
      relatedMatterIds: [openMatterId],
    });
    eoUnlinkedId = await enqueueParityEmail('unlinked-hidden', {});

    // 11. Seed Notifications and Recently Viewed for every test viewer
    const ntfRefs: ReadonlyArray<{ recordId: string; matterId: string | null }> = [
      { recordId: directBarrierMatterId, matterId: directBarrierMatterId },
      { recordId: staffNoAllowListMatterId, matterId: staffNoAllowListMatterId },
      { recordId: barredMatterKdId, matterId: null },
      { recordId: barredOrgEnqId, matterId: null },
      { recordId: barredPersonQuoteId, matterId: null },
      { recordId: taskBarredDocId, matterId: null },
      { recordId: regBarredOrgId, matterId: null },
      { recordId: directBarrierDocId, matterId: null },
      { recordId: barredPersonId, matterId: null },
      { recordId: barredOrgId, matterId: null },
      { recordId: openMatterId, matterId: openMatterId },
    ];
    const recentIds = [
      directBarrierMatterId,
      additionalClientMatterId,
      staffNoAllowListMatterId,
      staffWithAllowListMatterId,
      openMatterId,
      draftEnqId,
      barredOrgEnqId,
      openEnqId,
      barredPersonQuoteId,
      openQuoteId,
      taskBarredKdId,
      taskOpenId,
      barredMatterKdId,
      openKdId,
      barredPersonId,
      openPersonId,
      barredOrgId,
      openOrgId,
      directBarrierDocId,
      docLinkBarredOrgDocId,
      openDocId,
      regDirectMatterId,
      regOpenId,
    ];
    for (const userId of allViewers) {
      for (const ref of ntfRefs) {
        const ntfId = await taskRepo.allocateNextNotificationId(ctxA);
        await taskRepo.putNotification(ctxA, {
          id: ntfId,
          recipientId: userId,
          kind: 'task_assigned',
          title: `NTF ${ref.recordId}`,
          detail: 'Parity notification',
          href: `/records/${ref.recordId}`,
          recordId: ref.recordId,
          matterId: ref.matterId,
          byId: 'P-000001',
          read: false,
          readAt: null,
          createdAt: nowIso,
        });
      }
      await taskRepo.putRecentlyViewedForUser(ctxA, userId, recentIds);
    }

    // 12. Provision and seed Tenant B (`tenant-bravo`) with distinct records for Rule 9 tests
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: 'not-a-law-firm', environment: 'test' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      ],
    });
    const migRunner = new TenantMigrationRunner();
    await migRunner.applyUp(ctxB, CORE_TENANT_MIGRATIONS);

    const bSuffix = Date.now().toString(36).toUpperCase();
    tenantBPersonId = `P-B37B-${bSuffix}`;
    tenantBOrgId = `O-B37B-${bSuffix}`;
    tenantBMatterId = `M-B37B-${bSuffix}`;
    tenantBEnqId = `ENQ-B37B-${bSuffix}`;
    tenantBQuoteId = `QTE-B37B-${bSuffix}`;
    tenantBQuoteRef = `Q-B37PAR-B-${bSuffix}`;
    tenantBDocId = `DOC-B37-B-${bSuffix}`;
    tenantBKdId = `KD-B37B-${bSuffix}`;
    tenantBTaskId = `TSK-B37B-${bSuffix}`;
    tenantBRegId = `REG-B37B-${bSuffix}`;
    tenantBSignOffId = `SO-B37B-${bSuffix}`;

    await partyRepo.putPerson(ctxB, {
      ...baseExtPerson,
      id: tenantBPersonId,
      firstName: 'Bravo',
      surname: `${PARITY_TOKEN} TenantBPerson`,
      isEmployee: false,
      employeeRoleId: null,
      appRole: null,
      roles: undefined,
      permissionOverrides: undefined,
      departmentId: null,
      employment: null,
      entraObjectId: null,
      emails: [],
      phones: [],
      addresses: [],
      createdFromEnquiryId: null,
      hasRestrictedAccessUserIds: false,
      restrictedAccessUserIds: [],
      mergedIntoId: null,
    });
    await partyRepo.putOrganisation(ctxB, {
      ...baseOrg,
      id: tenantBOrgId,
      legalName: `${PARITY_TOKEN} Tenant B Org Ltd`,
      tradingName: `${PARITY_TOKEN} Tenant B Org Ltd`,
      mergedIntoId: null,
    });
    await matterRepo.putMatter(
      ctxB,
      {
        ...baseMatter,
        id: tenantBMatterId,
        matterNumber: 'B37B-0001',
        title: `${PARITY_TOKEN} Tenant B Matter`,
        clientId: tenantBOrgId,
        additionalClientIds: [],
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: ['P-000001'],
        isStaffMatter: false,
        hasEthicalWall: false,
        restrictedAccessUserIds: [],
        owningTeamId: openTeamId,
      },
      { expectedRowVersion: null },
    );
    await iqRepo.putEnquiry(ctxB, {
      ...seedEnq,
      id: tenantBEnqId,
      reference: tenantBEnqId,
      status: 'New',
      firstName: PARITY_TOKEN,
      lastName: 'TenantBEnquiry',
      callingOnBehalfOf: PARITY_TOKEN,
      otherPartiesNamed: PARITY_TOKEN,
      linkedPersonId: tenantBPersonId,
      linkedOrganisationId: tenantBOrgId,
      convertedMatterId: tenantBMatterId,
      createdById: 'P-000001',
      takenById: 'P-000001',
      assignedToId: 'P-000001',
    });
    await iqRepo.putQuote(ctxB, {
      ...seedQuote,
      id: tenantBQuoteId,
      reference: tenantBQuoteRef,
      status: 'Sent',
      prospectName: `${PARITY_TOKEN} TenantBQuote`,
      linkedPersonId: tenantBPersonId,
      linkedOrganisationId: tenantBOrgId,
      linkedEnquiryId: tenantBEnqId,
      convertedMatterId: tenantBMatterId,
    });
    await docRepo.putDocument(
      ctxB,
      baseDoc(tenantBDocId, {
        tenantId: ctxB.tenantId,
        primaryMatterId: tenantBMatterId,
      }),
    );
    await kdRepo.putKeyDate(
      ctxB,
      {
        ...baseKdFields,
        id: tenantBKdId,
        matterId: tenantBMatterId,
        title: `${PARITY_TOKEN} Tenant B KeyDate`,
      },
      { expectedVersion: null, hasRestrictedMatterAccess: true },
    );
    await taskRepo.putTask(ctxB, {
      ...seedTask,
      id: tenantBTaskId,
      reference: tenantBTaskId,
      title: `${PARITY_TOKEN} Tenant B Task`,
      description: `${PARITY_TOKEN} Tenant B Task`,
      status: 'To do',
      dueAt: '2026-01-01',
      assignedPersonId: 'P-000001',
      assignedPersonIds: ['P-000001'],
      assignedTeamId: null,
      linkedKeyDateId: tenantBKdId,
      linkedRecords: [{ recordType: 'matter', recordId: tenantBMatterId }],
    });
    await regRepo.createRegisterRecord(ctxB, {
      id: tenantBRegId,
      registerTypeKey: 'undertaking',
      reference: `R-${tenantBRegId}`,
      title: `${PARITY_TOKEN} Tenant B Reg`,
      status: 'recorded',
      matterId: tenantBMatterId,
      fieldValues: {},
      createdById: 'P-000001',
    });
    await taskRepo.putSignOff(ctxB, {
      id: tenantBSignOffId,
      kind: 'write_off',
      title: `${PARITY_TOKEN} Tenant B SignOff`,
      matterId: tenantBMatterId,
      requestedById: 'P-000001',
      requestedAt: nowIso,
      assignedPartnerId: 'P-000001',
      status: 'Pending',
    });
    const tenantAOutboxIds = new Set(
      (
        await outboxRepo.listVisibleOutboxRecordsForAdmin(ctxA, {
          viewerId: 'P-000001',
          limit: 200,
        })
      ).map((r) => r.id),
    );
    await outboxRepo.withTenantTransaction(ctxB, async (tx) => {
      await tx.query(
        `SELECT nextval('public.tenant_email_outbox_id_seq') FROM generate_series(1, 50)`,
      );
      let eoRes = await outboxRepo.enqueueEmailInTx(tx, ctxB, {
        idempotencyKey: `b37-parity-tenant-b-outbox-${bSuffix}`,
        templateKey: 'quote.send',
        recipients: { to: ['bravo@example.test'] },
        subject: `${PARITY_TOKEN} Tenant B Outbox`,
        htmlBody: '<p>Tenant B</p>',
        textBody: 'Tenant B',
        attachments: [
          {
            kind: 'inline',
            fileName: 'bravo.pdf',
            contentType: 'application/pdf',
            contentBytes: pdfBytes,
          },
        ],
        matterId: tenantBMatterId,
        quoteId: tenantBQuoteId,
        enquiryId: tenantBEnqId,
        createdByPersonId: 'P-000001',
      });
      while (tenantAOutboxIds.has(eoRes.record.id)) {
        eoRes = await outboxRepo.enqueueEmailInTx(tx, ctxB, {
          idempotencyKey: `b37-parity-tenant-b-outbox-${bSuffix}-${eoRes.record.id}`,
          templateKey: 'quote.send',
          recipients: { to: ['bravo@example.test'] },
          subject: `${PARITY_TOKEN} Tenant B Outbox`,
          htmlBody: '<p>Tenant B</p>',
          textBody: 'Tenant B',
          attachments: [
            {
              kind: 'inline',
              fileName: 'bravo.pdf',
              contentType: 'application/pdf',
              contentBytes: pdfBytes,
            },
          ],
          matterId: tenantBMatterId,
          quoteId: tenantBQuoteId,
          enquiryId: tenantBEnqId,
          createdByPersonId: 'P-000001',
        });
      }
      tenantBOutboxId = eoRes.record.id;
    });
  }, 60_000);

  afterAll(async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
  });

  it('1. TenantDocumentRepository: all 5 rewired methods match inline predicates across viewers and includeRestricted', async () => {
    const allDocIds = [
      directBarrierDocId,
      staffMatterDocId,
      docLinkBarredOrgDocId,
      docLinkBarredMatterDocId,
      openDocId,
    ];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      for (const passRestrictedFlag of [false, true] as const) {
        const docOpts = passRestrictedFlag
          ? {
              viewerId: vc.viewerId,
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            }
          : { viewerId: vc.viewerId };
        const inlinePred = passRestrictedFlag
          ? buildDocumentVisibleSql('d', 2, 3)
          : buildDocumentBarrierVisibleSql('d', 2);
        const inlineParams = passRestrictedFlag
          ? [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess]
          : [ctxA.tenantId, vc.viewerId];

        // listDocuments
        const cteList = sortedStrings(
          (await docRepo.listDocuments(ctxForViewer, docOpts)).map((d) => d.id),
        );
        const inlineList = await queryIds(
          `SELECT d.id FROM documents d WHERE d.tenant_id = $1 AND d.is_deleted = FALSE AND ${inlinePred}`,
          inlineParams,
        );
        expect(cteList, `${vc.label} restrictedFlag=${passRestrictedFlag}`).toEqual(
          inlineList,
        );

        // listDocumentsByIds
        const cteByIds = sortedStrings(
          (await docRepo.listDocumentsByIds(ctxForViewer, allDocIds, docOpts)).map(
            (d) => d.id,
          ),
        );
        const inlineByIds = await queryIds(
          `SELECT d.id FROM documents d WHERE d.tenant_id = $1 AND d.is_deleted = FALSE AND d.id = ANY($${inlineParams.length + 1}::text[]) AND ${inlinePred}`,
          [...inlineParams, allDocIds],
        );
        const inlineByIdsNoDeletedFilter = await queryIds(
          `SELECT d.id FROM documents d WHERE d.tenant_id = $1 AND d.id = ANY($${inlineParams.length + 1}::text[]) AND ${inlinePred}`,
          [...inlineParams, allDocIds],
        );
        expect(cteByIds).toEqual(inlineByIdsNoDeletedFilter);
        expect(inlineByIds).toEqual(inlineByIdsNoDeletedFilter);

        // getDocumentById
        for (const docId of allDocIds) {
          const got = await docRepo.getDocumentById(ctxForViewer, docId, docOpts);
          expect(Boolean(got), `getDocumentById(${docId}, ${vc.label})`).toBe(
            inlineByIds.includes(docId),
          );
        }

        // listDocumentsForEntity (matter, organisation)
        const cteForMatter = sortedStrings(
          (
            await docRepo.listDocumentsForEntity(
              ctxForViewer,
              'matter',
              openMatterId,
              docOpts,
            )
          ).map((d) => d.id),
        );
        const inlineForMatter = await queryIds(
          `SELECT DISTINCT d.id FROM documents d
           LEFT JOIN document_links l ON l.document_id = d.id AND l.tenant_id = d.tenant_id
           WHERE d.tenant_id = $1 AND d.is_deleted = FALSE
             AND (d.primary_matter_id = $${inlineParams.length + 1} OR (l.entity_type = 'matter' AND l.entity_id = $${inlineParams.length + 1}))
             AND ${inlinePred}`,
          [...inlineParams, openMatterId],
        );
        expect(cteForMatter).toEqual(inlineForMatter);

        const cteForOrg = sortedStrings(
          (
            await docRepo.listDocumentsForEntity(
              ctxForViewer,
              'organisation',
              barredOrgId,
              docOpts,
            )
          ).map((d) => d.id),
        );
        const inlineForOrg = await queryIds(
          `SELECT DISTINCT d.id FROM documents d
           LEFT JOIN document_links l ON l.document_id = d.id AND l.tenant_id = d.tenant_id
           WHERE d.tenant_id = $1 AND d.is_deleted = FALSE
             AND (d.primary_client_id = $${inlineParams.length + 1} OR d.recipient_party_id = $${inlineParams.length + 1} OR (l.entity_type = 'organisation' AND l.entity_id = $${inlineParams.length + 1}))
             AND ${inlinePred}`,
          [...inlineParams, barredOrgId],
        );
        expect(cteForOrg).toEqual(inlineForOrg);
      }

      // listVisibleDocumentsPage (paged with count)
      const pageRes = await docRepo.listVisibleDocumentsPage(ctxForViewer, {
        viewerId: vc.viewerId,
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        query: PARITY_TOKEN,
        limit: 200,
        offset: 0,
      });
      const inlinePageIds = await queryIds(
        `SELECT d.id FROM documents d
         WHERE d.tenant_id = $1 AND d.is_deleted = FALSE AND d.deleted_at IS NULL
           AND ${buildDocumentVisibleSql('d', 2, 3)}
           AND lower(COALESCE(d.title, '')) LIKE $4`,
        [
          ctxA.tenantId,
          vc.viewerId.trim(),
          vc.hasRestrictedMatterAccess,
          `%${PARITY_TOKEN.toLowerCase()}%`,
        ],
      );
      expect(sortedStrings(pageRes.items.map((d) => d.id))).toEqual(inlinePageIds);
      expect(pageRes.totalCount).toBe(inlinePageIds.length);
    }

    // includeRestricted: true returns all 5 parity docs
    const unrestricted = await docRepo.listDocumentsByIds(ctxA, allDocIds, {
      viewerId: 'P-000002',
      includeRestricted: true,
    });
    expect(sortedStrings(unrestricted.map((d) => d.id))).toEqual(
      sortedStrings(allDocIds),
    );
  });

  it('2. TenantIntakeQuoteRepository (enquiries): getEnquiryById, listVisibleEnquiries, paged, listEnquiriesByIds, findSqlConflictEnquiryCandidates, listHiddenEnquiryIds, isEnquiryHiddenFromViewer match inline predicates', async () => {
    const allEnqIds = [
      draftEnqId,
      barredPersonEnqId,
      barredOrgEnqId,
      staffAllowEnqId,
      openEnqId,
    ];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineVisibleIds = await queryIds(
        `SELECT e.id FROM enquiries e
         WHERE e.tenant_id = $1
           AND ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      const inlineHiddenIds = await queryIds(
        `SELECT e.id FROM enquiries e
         WHERE e.tenant_id = $1
           AND NOT ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );

      // listVisibleEnquiries
      const cteVis = sortedStrings(
        (
          await iqRepo.listVisibleEnquiries<Enquiry>(ctxForViewer, vc.viewerId, {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          })
        ).map((e) => e.id),
      );
      expect(cteVis, `listVisibleEnquiries(${vc.label})`).toEqual(inlineVisibleIds);

      // listVisibleEnquiriesPageWithCount
      const paged = await iqRepo.listVisibleEnquiriesPageWithCount<Enquiry>(
        ctxForViewer,
        vc.viewerId,
        {
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          query: PARITY_TOKEN,
          limit: 200,
          offset: 0,
        },
      );
      const expectedParityVisibleEnqIds = inlineVisibleIds.filter((id) =>
        allEnqIds.includes(id),
      );
      expect(sortedStrings(paged.items.map((e) => e.id))).toEqual(
        expectedParityVisibleEnqIds,
      );
      expect(paged.totalCount).toBe(expectedParityVisibleEnqIds.length);

      // listEnquiriesByIds
      const byIds = sortedStrings(
        (
          await iqRepo.listEnquiriesByIds<Enquiry>(ctxForViewer, allEnqIds, {
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          })
        ).map((e) => e.id),
      );
      expect(byIds).toEqual(expectedParityVisibleEnqIds);

      // findSqlConflictEnquiryCandidates
      const dupCandidates = sortedStrings(
        (
          await iqRepo.findSqlConflictEnquiryCandidates<Enquiry>(ctxForViewer, {
            terms: [PARITY_TOKEN],
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            limit: 200,
          })
        ).map((e) => e.id),
      );
      expect(dupCandidates).toEqual(expectedParityVisibleEnqIds);

      // listHiddenEnquiryIds (unfiltered & filtered with missing ID)
      const hiddenAll = sortedStrings(
        await iqRepo.listHiddenEnquiryIds(ctxForViewer, vc.viewerId, {
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        }),
      );
      expect(hiddenAll).toEqual(inlineHiddenIds);

      const missingId = 'ENQ-DOES-NOT-EXIST-R943';
      const hiddenFiltered = sortedStrings(
        await iqRepo.listHiddenEnquiryIds(ctxForViewer, vc.viewerId, {
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          ids: [...allEnqIds, missingId],
        }),
      );
      expect(hiddenFiltered).toEqual(
        sortedStrings([
          ...inlineHiddenIds.filter((id) => allEnqIds.includes(id)),
          missingId,
        ]),
      );

      // getEnquiryById & isEnquiryHiddenFromViewer
      for (const enqId of allEnqIds) {
        const got = await iqRepo.getEnquiryById<Enquiry>(ctxForViewer, enqId, {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        });
        expect(Boolean(got), `getEnquiryById(${enqId}, ${vc.label})`).toBe(
          inlineVisibleIds.includes(enqId),
        );
        const hidden = await iqRepo.isEnquiryHiddenFromViewer(
          ctxForViewer,
          enqId,
          vc.viewerId,
          { hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess },
        );
        expect(hidden, `isEnquiryHiddenFromViewer(${enqId}, ${vc.label})`).toBe(
          inlineHiddenIds.includes(enqId),
        );
      }
    }

    // includeRestricted: true returns all 5 enquiries
    const unrestricted = await iqRepo.listEnquiriesByIds<Enquiry>(ctxA, allEnqIds, {
      viewerId: 'P-000002',
      includeRestricted: true,
    });
    expect(sortedStrings(unrestricted.map((e) => e.id))).toEqual(
      sortedStrings(allEnqIds),
    );
  });

  it('3. TenantIntakeQuoteRepository (quotes & intake queue): getQuoteById, FOR UPDATE, getQuoteByIdOrReference, listVisibleQuotes, paged, listQuotesByIds, listHiddenQuoteIds, isQuoteHiddenFromViewer(InTx), and unified queue match inline predicates', async () => {
    const allQuoteIds = [
      barredPersonQuoteId,
      barredOrgQuoteId,
      staffQuoteId,
      draftEnqQuoteId,
      openQuoteId,
    ];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineVisQuotes = await queryIds(
        `SELECT q.id FROM quotes q
         WHERE q.tenant_id = $1
           AND ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      const inlineHidQuotes = await queryIds(
        `SELECT q.id FROM quotes q
         WHERE q.tenant_id = $1
           AND NOT ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      const inlineVisEnq = await queryIds(
        `SELECT e.id FROM enquiries e
         WHERE e.tenant_id = $1
           AND ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );

      // listVisibleQuotes
      expect(
        sortedStrings(
          (
            await iqRepo.listVisibleQuotes<Quote>(ctxForViewer, vc.viewerId, {
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            })
          ).map((q) => q.id),
        ),
      ).toEqual(inlineVisQuotes);

      // listVisibleQuotesPageWithCount
      const expectedParityQuotes = inlineVisQuotes.filter((id) =>
        allQuoteIds.includes(id),
      );
      const pagedQuotes = await iqRepo.listVisibleQuotesPageWithCount<Quote>(
        ctxForViewer,
        vc.viewerId,
        {
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          query: PARITY_TOKEN,
          limit: 200,
          offset: 0,
        },
      );
      expect(sortedStrings(pagedQuotes.items.map((q) => q.id))).toEqual(
        expectedParityQuotes,
      );
      expect(pagedQuotes.totalCount).toBe(expectedParityQuotes.length);

      // listQuotesByIds
      expect(
        sortedStrings(
          (
            await iqRepo.listQuotesByIds<Quote>(ctxForViewer, allQuoteIds, {
              viewerId: vc.viewerId,
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            })
          ).map((q) => q.id),
        ),
      ).toEqual(expectedParityQuotes);

      // listHiddenQuoteIds (full + filtered)
      expect(
        sortedStrings(
          await iqRepo.listHiddenQuoteIds(ctxForViewer, vc.viewerId, {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          }),
        ),
      ).toEqual(inlineHidQuotes);
      expect(
        sortedStrings(
          await iqRepo.listHiddenQuoteIds(ctxForViewer, vc.viewerId, {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            ids: allQuoteIds,
          }),
        ),
      ).toEqual(inlineHidQuotes.filter((id) => allQuoteIds.includes(id)));

      // getQuoteById, getQuoteByIdForUpdateInTx, isQuoteHiddenFromViewer, isQuoteHiddenFromViewerInTx
      for (const qId of allQuoteIds) {
        const got = await iqRepo.getQuoteById<Quote>(ctxForViewer, qId, {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        });
        expect(Boolean(got)).toBe(inlineVisQuotes.includes(qId));

        const gotForUpdate = await iqRepo.withTenantTransaction(
          ctxForViewer,
          (tx) =>
            iqRepo.getQuoteByIdForUpdateInTx<Quote>(tx, ctxForViewer, qId, {
              viewerId: vc.viewerId,
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            }),
        );
        expect(Boolean(gotForUpdate)).toBe(inlineVisQuotes.includes(qId));

        const hidden = await iqRepo.isQuoteHiddenFromViewer(
          ctxForViewer,
          qId,
          vc.viewerId,
          { hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess },
        );
        expect(hidden).toBe(inlineHidQuotes.includes(qId));

        const hiddenInTx = await iqRepo.withTenantReadTransaction(
          ctxForViewer,
          (tx) =>
            iqRepo.isQuoteHiddenFromViewerInTx(
              tx,
              ctxForViewer,
              qId,
              vc.viewerId,
              { hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess },
            ),
        );
        expect(hiddenInTx).toBe(inlineHidQuotes.includes(qId));
      }

      // getQuoteByIdOrReference (by reference)
      const openByRef = await iqRepo.getQuoteByIdOrReference<Quote>(
        ctxForViewer,
        openQuoteRef,
        {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        },
      );
      expect(openByRef?.id).toBe(openQuoteId);
      const barredByRef = await iqRepo.getQuoteByIdOrReference<Quote>(
        ctxForViewer,
        'Q-B37PAR-ORG',
        {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        },
      );
      expect(Boolean(barredByRef)).toBe(
        inlineVisQuotes.includes(barredOrgQuoteId),
      );

      // listVisibleIntakeQueuePageWithCount in all 3 modes (both, enquiries-only, quotes-only)
      const qBoth = await iqRepo.listVisibleIntakeQueuePageWithCount<
        Enquiry,
        Quote
      >(ctxForViewer, vc.viewerId, {
        includeEnquiries: true,
        includeQuotes: true,
        todayYmd: '2026-12-01',
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        limit: 500,
      });
      expect(sortedStrings(qBoth.enquiries.map((e) => e.id))).toEqual(
        inlineVisEnq,
      );
      expect(sortedStrings(qBoth.quotes.map((q) => q.id))).toEqual(
        inlineVisQuotes,
      );
      expect(qBoth.enquiriesTotalCount).toBe(inlineVisEnq.length);
      expect(qBoth.quotesTotalCount).toBe(inlineVisQuotes.length);

      const qEnqOnly = await iqRepo.listVisibleIntakeQueuePageWithCount<
        Enquiry,
        Quote
      >(ctxForViewer, vc.viewerId, {
        includeEnquiries: true,
        includeQuotes: false,
        todayYmd: '2026-12-01',
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        limit: 500,
      });
      expect(sortedStrings(qEnqOnly.enquiries.map((e) => e.id))).toEqual(
        inlineVisEnq,
      );
      expect(qEnqOnly.quotes).toEqual([]);

      const qQuotesOnly = await iqRepo.listVisibleIntakeQueuePageWithCount<
        Enquiry,
        Quote
      >(ctxForViewer, vc.viewerId, {
        includeEnquiries: false,
        includeQuotes: true,
        todayYmd: '2026-12-01',
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        limit: 500,
      });
      expect(qQuotesOnly.enquiries).toEqual([]);
      expect(sortedStrings(qQuotesOnly.quotes.map((q) => q.id))).toEqual(
        inlineVisQuotes,
      );
    }
  });

  it('4. TenantOutboxRepository: all 3 admin methods (list, detail, attachment) match inline predicates', async () => {
    const allOutboxIds = [
      eoBarredMatterId,
      eoBarredOrgQuoteId,
      eoBarredOrgEnqId,
      eoTargetPersonId,
      eoRelatedStaffMatterId,
      eoOpenId,
      eoUnlinkedId,
    ];
    const inlineWhere = buildInlineAdminOutboxWhereSql();

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineIds = await queryIds(
        `SELECT eo.id FROM public.email_outbox eo
          WHERE eo.tenant_id = $1 AND ${inlineWhere}`,
        [ctxA.tenantId, vc.viewerId],
      );

      // listVisibleOutboxRecordsForAdmin
      const listed = await outboxRepo.listVisibleOutboxRecordsForAdmin(
        ctxForViewer,
        {
          viewerId: vc.viewerId,
          limit: 200,
        },
      );
      expect(
        sortedStrings(listed.map((r) => r.id)),
        `listVisibleOutboxRecordsForAdmin(${vc.label})`,
      ).toEqual(inlineIds);
      expect(listed.some((r) => r.id === eoUnlinkedId)).toBe(false);

      // getVisibleOutboxRecordForAdmin & getVisibleOutboxAttachmentForAdmin
      for (const eoId of allOutboxIds) {
        const expectedVisible = inlineIds.includes(eoId);
        const detail = await outboxRepo.getVisibleOutboxRecordForAdmin(
          ctxForViewer,
          { outboxId: eoId, viewerId: vc.viewerId },
        );
        expect(Boolean(detail), `outbox detail ${eoId} for ${vc.label}`).toBe(
          expectedVisible,
        );

        const att = await outboxRepo.getVisibleOutboxAttachmentForAdmin(
          ctxForViewer,
          { outboxId: eoId, ordinal: 0, viewerId: vc.viewerId },
        );
        expect(Boolean(att), `outbox attachment ${eoId} for ${vc.label}`).toBe(
          expectedVisible,
        );
      }
    }
  });

  it('5. TenantRegisterRepository: getRegisterRecordById, listVisibleRegisterRecords, and listTransitionsForRecord match inline predicates', async () => {
    const allRegIds = [
      regDirectMatterId,
      regAddClientMatterId,
      regStaffAllowId,
      regBarredOrgId,
      regBarredEnqOrgId,
      regCddBarredPersonId,
      regOpenId,
    ];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      for (const canViewCdd of [false, true] as const) {
        const canBypassCdd = vc.hasRestrictedMatterAccess;
        const inlineIds = await queryIds(
          `SELECT r.id FROM public.register_records r
           WHERE r.tenant_id = $1
             AND ${buildRegisterRecordVisibleSqlPredicate(2, 3, 'r')}
             AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
               viewerParamIndex: 2,
               canViewCddParamIndex: 4,
               canBypassEmployeeCddParamIndex: 5,
             })}`,
          [
            ctxA.tenantId,
            vc.viewerId,
            vc.hasRestrictedMatterAccess,
            canViewCdd,
            canBypassCdd,
          ],
        );

        const cteListed = sortedStrings(
          (
            await regRepo.listVisibleRegisterRecords(
              ctxForViewer,
              vc.viewerId,
              {
                hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
                canViewCdd,
              },
            )
          ).map((r) => r.id),
        );
        expect(cteListed, `${vc.label} canViewCdd=${canViewCdd}`).toEqual(
          inlineIds,
        );

        const ctePage = await regRepo.listVisibleRegisterRecordsPageWithCount(
          ctxForViewer,
          vc.viewerId,
          {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            canViewCdd,
            page: 1,
            pageSize: 100,
          },
        );
        expect(ctePage.totalCount).toBe(inlineIds.length);
        expect(sortedStrings(ctePage.records.map((r) => r.id))).toEqual(inlineIds);

        const cteCounts = await regRepo.countVisibleRegisterRecordsByType(
          ctxForViewer,
          vc.viewerId,
          {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            canViewCdd,
          },
        );
        expect(cteCounts.totalCount).toBe(inlineIds.length);

        const cteBatchTrans = await regRepo.listTransitionsForRecordIds(
          ctxForViewer,
          allRegIds,
          {
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            canViewCdd,
          },
        );
        for (const regId of allRegIds) {
          const expectedVisible = inlineIds.includes(regId);
          expect((cteBatchTrans[regId] ?? []).length > 0).toBe(expectedVisible);
        }

        for (const regId of allRegIds) {
          const expectedVisible = inlineIds.includes(regId);
          const got = await regRepo.getRegisterRecordById(ctxForViewer, regId, {
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            canViewCdd,
          });
          expect(Boolean(got)).toBe(expectedVisible);

          const transitions = await regRepo.listTransitionsForRecord(
            ctxForViewer,
            regId,
            {
              viewerId: vc.viewerId,
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
              canViewCdd,
            },
          );
          expect(transitions.length > 0).toBe(expectedVisible);
        }
      }
    }

    // includeRestricted: true returns all parity register records
    const unrestricted = await regRepo.listVisibleRegisterRecords(
      ctxA,
      'P-000002',
      { includeRestricted: true },
    );
    const unrestrictedIds = new Set(unrestricted.map((r) => r.id));
    for (const id of allRegIds) {
      expect(unrestrictedIds.has(id)).toBe(true);
    }
  });

  it('6a. TenantTaskWorkflowRepository (tasks): getTaskById, listVisibleTasks, paged, listTasksByIds, listHiddenTaskIds, and countUrgentBadgeTasksForUser match inline predicates', async () => {
    const allTaskIds = [
      taskBarredKdId,
      taskStaffKdId,
      taskBarredDocId,
      taskBarredOrgId,
      taskOpenId,
    ];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineVisTasks = await queryIds(
        `SELECT t.id FROM tasks t
         WHERE t.tenant_id = $1 AND ${buildTaskVisibleSqlPredicate(2, 3, 't')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      const inlineHidTasks = await queryIds(
        `SELECT t.id FROM tasks t
         WHERE t.tenant_id = $1 AND NOT ${buildTaskVisibleSqlPredicate(2, 3, 't')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );

      // listVisibleTasks
      expect(
        sortedStrings(
          (
            await taskRepo.listVisibleTasks<Task>(ctxForViewer, vc.viewerId, {
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            })
          ).map((t) => t.id),
        ),
      ).toEqual(inlineVisTasks);

      // listVisibleTasksPageWithCount (paged with count)
      const expectedParityTasks = inlineVisTasks.filter((id) =>
        allTaskIds.includes(id),
      );
      const pagedTasks = await taskRepo.listVisibleTasksPageWithCount<Task>(
        ctxForViewer,
        vc.viewerId,
        {
          query: PARITY_TOKEN,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          limit: 200,
          offset: 0,
        },
      );
      expect(sortedStrings(pagedTasks.items.map((t) => t.id))).toEqual(
        expectedParityTasks,
      );
      expect(pagedTasks.totalCount).toBe(expectedParityTasks.length);

      // listTasksByIds
      expect(
        sortedStrings(
          (
            await taskRepo.listTasksByIds<Task>(ctxForViewer, allTaskIds, {
              viewerId: vc.viewerId,
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            })
          ).map((t) => t.id),
        ),
      ).toEqual(expectedParityTasks);

      // listHiddenTaskIds
      expect(
        sortedStrings(
          await taskRepo.listHiddenTaskIds(ctxForViewer, vc.viewerId, {
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          }),
        ),
      ).toEqual(inlineHidTasks);

      // getTaskById
      for (const taskId of allTaskIds) {
        const got = await taskRepo.getTaskById<Task>(ctxForViewer, taskId, {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        });
        expect(Boolean(got)).toBe(inlineVisTasks.includes(taskId));
      }

      // countUrgentBadgeTasksForUser (for non-empty viewers)
      if (vc.viewerId) {
        const badgeCount = await taskRepo.countUrgentBadgeTasksForUser(
          ctxForViewer,
          vc.viewerId,
          {
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            todayIso: '2026-12-01',
          },
        );
        const inlineBadgeRes = await taskRepo.withTenantReadTransaction(
          ctxA,
          async (tx) => {
            const r = await tx.query<{ cnt: number }>(
              `SELECT COUNT(*)::int AS cnt FROM public.tasks t
               WHERE t.tenant_id = $1
                 AND t.status IN ('To do', 'In progress', 'Waiting')
                 AND (t.assigned_person_id = $3 OR t.assigned_person_ids_json ? $3)
                 AND t.due_at IS NOT NULL AND t.due_at <> ''
                 AND substring(t.due_at from 1 for 10) <= $4
                 AND ${buildTaskVisibleSqlPredicate(2, 5, 't')}`,
              [
                ctxA.tenantId,
                vc.viewerId,
                vc.viewerId,
                '2026-12-01',
                vc.hasRestrictedMatterAccess,
              ],
            );
            return Number(r.rows[0]?.cnt ?? 0);
          },
        );
        expect(badgeCount, `badgeCount(${vc.label})`).toBe(inlineBadgeRes);
      }
    }
  });

  it('6b. TenantTaskWorkflowRepository (sign-offs, notifications & recently viewed): getSignOffById, listVisibleSignOffs, listNotificationsForUser, and getRecentlyViewedForUser match inline predicates', async () => {
    const allSignOffIds = [soBarredMatterId, soStaffNoAllowId, soOpenId];

    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);

      // listVisibleSignOffs & getSignOffById
      const inlineVisSignOffs = await queryIds(
        `SELECT r.id FROM public.register_records r
         WHERE r.tenant_id = $1
           AND r.register_type_key = 'sign_off'
           AND ${buildRegisterRecordVisibleSqlPredicate(2, 3, 'r')}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      expect(
        sortedStrings(
          (
            await taskRepo.listVisibleSignOffs(ctxForViewer, vc.viewerId, {
              hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            })
          ).map((s) => s.id),
        ),
      ).toEqual(inlineVisSignOffs);
      for (const soId of allSignOffIds) {
        const got = await taskRepo.getSignOffById(ctxForViewer, soId, {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        });
        expect(Boolean(got)).toBe(inlineVisSignOffs.includes(soId));
      }

      // listNotificationsForUser & getRecentlyViewedForUser
      const targetUserId = vc.viewerId || 'P-000001';
      const cteNotifs = sortedStrings(
        (
          await taskRepo.listNotificationsForUser(ctxForViewer, targetUserId, {
            viewerId: vc.viewerId,
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          })
        ).map((n) => n.id),
      );
      const inlineNotifs = await queryIds(
        `SELECT n.id FROM notifications n
         WHERE n.tenant_id = $1 AND n.user_id = $3
           AND NOT EXISTS (
             SELECT 1 FROM matters m_nf
              WHERE m_nf.tenant_id = n.tenant_id
                AND (m_nf.id = n.record_id OR m_nf.id = n.matter_id)
                AND ${buildMatterHiddenFromViewerSql('m_nf', 2, 4)}
           )
           AND NOT EXISTS (
             SELECT 1 FROM key_dates kd_nf
             LEFT JOIN matters km_nf ON km_nf.tenant_id = kd_nf.tenant_id AND km_nf.id = kd_nf.matter_id
             LEFT JOIN enquiries ke_nf ON ke_nf.tenant_id = kd_nf.tenant_id AND ke_nf.id = kd_nf.enquiry_id
              WHERE kd_nf.tenant_id = n.tenant_id AND kd_nf.id = n.record_id
                AND (
                  (kd_nf.matter_id IS NOT NULL AND km_nf.id IS NOT NULL AND ${buildMatterHiddenFromViewerSql('km_nf', 2, 4)})
                  OR (ke_nf.id IS NOT NULL AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'ke_nf')})
                )
           )
           AND NOT EXISTS (SELECT 1 FROM enquiries e_nf WHERE e_nf.tenant_id = n.tenant_id AND e_nf.id = n.record_id AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'e_nf')})
           AND NOT EXISTS (SELECT 1 FROM quotes q_nf WHERE q_nf.tenant_id = n.tenant_id AND q_nf.id = n.record_id AND NOT ${buildQuoteVisibleSqlPredicate(2, 4, 'q_nf')})
           AND NOT EXISTS (SELECT 1 FROM tasks t_nf WHERE t_nf.tenant_id = n.tenant_id AND t_nf.id = n.record_id AND NOT ${buildTaskVisibleSqlPredicate(2, 4, 't_nf')})
           AND NOT EXISTS (SELECT 1 FROM register_records r_nf WHERE r_nf.tenant_id = n.tenant_id AND r_nf.id = n.record_id AND NOT ${buildRegisterRecordVisibleSqlPredicate(2, 4, 'r_nf')})
           AND NOT EXISTS (SELECT 1 FROM documents d_nf WHERE d_nf.tenant_id = n.tenant_id AND d_nf.id = n.record_id AND NOT ${buildDocumentVisibleSql('d_nf', 2, 4)})
           AND NOT ${buildTargetBarrierHiddenSql('person', 'n.record_id', 2, 'n.tenant_id')}
           AND NOT ${buildTargetBarrierHiddenSql('organisation', 'n.record_id', 2, 'n.tenant_id')}
           AND NOT ${buildTargetBarrierHiddenSql('document', 'n.record_id', 2, 'n.tenant_id')}`,
        [ctxA.tenantId, vc.viewerId, targetUserId, vc.hasRestrictedMatterAccess],
      );
      expect(cteNotifs, `notifications(${vc.label})`).toEqual(inlineNotifs);

      const recentProbeIds = [
        directBarrierMatterId,
        additionalClientMatterId,
        staffNoAllowListMatterId,
        staffWithAllowListMatterId,
        openMatterId,
        draftEnqId,
        barredOrgEnqId,
        openEnqId,
        barredPersonQuoteId,
        openQuoteId,
        taskBarredKdId,
        taskOpenId,
        barredMatterKdId,
        openKdId,
        barredPersonId,
        openPersonId,
        barredOrgId,
        openOrgId,
        directBarrierDocId,
        docLinkBarredOrgDocId,
        openDocId,
        regDirectMatterId,
        regOpenId,
      ];
      const cteRecent = await taskRepo.getRecentlyViewedForUser(
        ctxForViewer,
        targetUserId,
        {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        },
      );
      const inlineHiddenRecent = await queryIds(
        `SELECT m.id FROM matters m WHERE m.tenant_id = $1 AND m.id = ANY($3::text[]) AND ${buildMatterHiddenFromViewerSql('m', 2, 4)}
         UNION ALL
         SELECT e.id FROM enquiries e WHERE e.tenant_id = $1 AND e.id = ANY($3::text[]) AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'e')}
         UNION ALL
         SELECT q.id FROM quotes q WHERE q.tenant_id = $1 AND q.id = ANY($3::text[]) AND NOT ${buildQuoteVisibleSqlPredicate(2, 4, 'q')}
         UNION ALL
         SELECT t.id FROM tasks t WHERE t.tenant_id = $1 AND t.id = ANY($3::text[]) AND NOT ${buildTaskVisibleSqlPredicate(2, 4, 't')}
         UNION ALL
         SELECT kd.id FROM public.key_dates kd
         LEFT JOIN public.matters km ON km.tenant_id = kd.tenant_id AND km.id = kd.matter_id
         LEFT JOIN public.enquiries ke ON ke.tenant_id = kd.tenant_id AND ke.id = kd.enquiry_id
          WHERE kd.tenant_id = $1 AND kd.id = ANY($3::text[])
            AND ((kd.matter_id IS NOT NULL AND km.id IS NOT NULL AND ${buildMatterHiddenFromViewerSql('km', 2, 4)})
              OR (kd.enquiry_id IS NOT NULL AND ke.id IS NOT NULL AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'ke')}))
         UNION ALL
         SELECT p.id FROM public.people p WHERE p.tenant_id = $1 AND p.id = ANY($3::text[]) AND ${buildTargetBarrierHiddenSql('person', 'p.id', 2, 'p.tenant_id')}
         UNION ALL
         SELECT o.id FROM public.organisations o WHERE o.tenant_id = $1 AND o.id = ANY($3::text[]) AND ${buildTargetBarrierHiddenSql('organisation', 'o.id', 2, 'o.tenant_id')}
         UNION ALL
         SELECT d.id FROM public.documents d WHERE d.tenant_id = $1 AND d.id = ANY($3::text[]) AND NOT ${buildDocumentVisibleSql('d', 2, 4)}
         UNION ALL
         SELECT r.id FROM public.register_records r WHERE r.tenant_id = $1 AND r.id = ANY($3::text[]) AND NOT ${buildRegisterRecordVisibleSqlPredicate(2, 4, 'r')}`,
        [ctxA.tenantId, vc.viewerId, recentProbeIds, vc.hasRestrictedMatterAccess],
      );
      const hiddenRecentSet = new Set(inlineHiddenRecent);
      const expectedRecent = recentProbeIds.filter((id) => !hiddenRecentSet.has(id));
      expect(cteRecent, `recentlyViewed(${vc.label})`).toEqual(expectedRecent);
    }
  });

  it('6c. TenantKeyDateRepository (S2-04a diary CTE): queryVisibleKeyDatesDiaryPageWithCount and listVisibleKeyDatesDiaryBatch match inline predicates and exclude missing-matter orphans (R949)', async () => {
    const teamIds = await queryIds(
      `SELECT DISTINCT team_id AS id FROM public.key_dates WHERE tenant_id = $1`,
      [ctxA.tenantId],
    );
    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineIds = await queryIds(
        `SELECT kd.id
         FROM public.key_dates kd
         LEFT JOIN public.matters m ON m.tenant_id = kd.tenant_id AND m.id = kd.matter_id
         LEFT JOIN public.enquiries e ON e.tenant_id = kd.tenant_id AND e.id = kd.enquiry_id
         WHERE kd.tenant_id = $1
           AND kd.team_id = ANY($4::text[])
           AND kd.status <> 'superseded'
           AND (kd.matter_id IS NULL OR (m.id IS NOT NULL AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 3)}))
           AND (kd.enquiry_id IS NULL OR e.id IS NULL OR ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')})`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess, teamIds],
      );
      const pageRes = await kdRepo.queryVisibleKeyDatesDiaryPageWithCount(ctxForViewer, {
        viewerId: vc.viewerId,
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        permittedTeamIds: teamIds,
        todayIso: '2026-12-30',
        mode: 'list',
        page: 1,
        pageSize: 200,
      });
      expect(pageRes.totalCount, `diary page count (${vc.label})`).toBe(inlineIds.length);
      expect(sortedStrings(pageRes.keyDates.map((k) => k.id)), `diary page ids (${vc.label})`).toEqual(inlineIds);
      expect(pageRes.keyDates.some((k) => k.id === missingParentMatterKdId)).toBe(false);

      const batchRes = await kdRepo.listVisibleKeyDatesDiaryBatch(ctxForViewer, {
        viewerId: vc.viewerId,
        hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
        permittedTeamIds: teamIds,
        todayIso: '2026-12-30',
        limit: 500,
      });
      expect(sortedStrings(batchRes.map((k) => k.id)), `diary batch ids (${vc.label})`).toEqual(inlineIds);
      expect(batchRes.some((k) => k.id === missingParentMatterKdId)).toBe(false);
    }
  });

  it('6d. S2-04a exceptions CTE helpers: listVisibleMattersForKeyDateExceptionsBatch, listKeyDatesForMatterIds, and listExceptionCandidateKeyDatesBatch match inline predicates', async () => {
    for (const vc of VIEWER_MATRIX) {
      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const inlineVisibleMatterIds = await queryIds(
        `SELECT m.id FROM public.matters m
         WHERE m.tenant_id = $1
           AND m.client_id <> 'O-KEYDATE-STUB'
           AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 3)}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess],
      );
      const closedBatch = await matterRepo.listVisibleMattersForKeyDateExceptionsBatch(
        ctxForViewer,
        {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          mode: 'closed_with_open_key_dates',
          statusIds: ['matter_status.closed', 'closed'],
          openKeyDateStatuses: ['provisional', 'awaiting_verification', 'confirmed'],
          limit: 500,
        },
      );
      for (const m of closedBatch) {
        expect(inlineVisibleMatterIds).toContain(m.id);
      }

      const inlineKdIds = await queryIds(
        `SELECT kd.id FROM public.key_dates kd
         INNER JOIN public.matters m ON m.tenant_id = kd.tenant_id AND m.id = kd.matter_id
         WHERE kd.tenant_id = $1
           AND kd.matter_id = ANY($4::text[])
           AND NOT ${buildMatterHiddenFromViewerSql('m', 2, 3)}`,
        [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess, [openMatterId, directBarrierMatterId]],
      );
      const gotKds = await kdRepo.listKeyDatesForMatterIds(
        ctxForViewer,
        [openMatterId, directBarrierMatterId],
        vc.viewerId,
        { hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess },
      );
      expect(sortedStrings(gotKds.map((k) => k.id))).toEqual(inlineKdIds);

      const candidatesNoOrphans = await kdRepo.listExceptionCandidateKeyDatesBatch(
        ctxForViewer,
        {
          viewerId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          kinds: ['past_due_unresolved', 'orphan_key_date_missing_matter', 'critical_date_no_recent_activity', 'verification_overdue'],
          includeMissingMatterOrphans: false,
          todayIso: '2026-12-30',
          limit: 500,
        },
      );
      expect(candidatesNoOrphans.keyDates.some((k) => k.id === missingParentMatterKdId)).toBe(false);
    }
  });

  it('7. TenantSearchRepository: all 9 search scopes match inline predicates, including R949 key dates with missing parent rows', async () => {
    const inlineSearchSql = buildInlineSearchCountsSql();

    for (const vc of VIEWER_MATRIX) {
      if (!vc.viewerId) {
        const emptyRes = await searchRepo.searchRecords(ctxAEmpty, {
          query: PARITY_TOKEN,
          limit: 50,
          actor: {
            actorId: '',
            hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
            canViewDocuments: true,
            canViewQuotes: true,
            canViewFinance: true,
            canViewKeyDates: true,
            permittedDiaryTeamIds: [openTeamId],
            canViewRegisters: true,
            canManageUndertakings: true,
            canViewCdd: true,
            canViewRisk: true,
          },
        });
        expect(emptyRes.hits).toEqual([]);
        expect(emptyRes.totalCount).toBe(0);
        continue;
      }

      const ctxForViewer = makeVerifiedCtx('not-a-law-firm', vc.viewerId);
      const res = await searchRepo.searchRecords(ctxForViewer, {
        query: PARITY_TOKEN,
        limit: 50,
        actor: {
          actorId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: true,
          canViewMoneyOnAccount: true,
          canViewFinanceMatter: true,
          canViewKeyDates: true,
          permittedDiaryTeamIds: [openTeamId],
          canViewRegisters: true,
          canManageUndertakings: true,
          canViewCdd: true,
          canViewRisk: true,
        },
      });

      const inlineRows = await searchRepo.withTenantReadTransaction(
        ctxA,
        async (tx) => {
          await tx.query(
            `SELECT set_config('pg_trgm.similarity_threshold', '0.25', true),
                    set_config('pg_trgm.word_similarity_threshold', '0.32', true)`,
          );
          const qRes = await tx.query<{
            entity_type: GlobalSearchEntityType;
            id: string;
          }>(inlineSearchSql, [
            ctxA.tenantId,
            vc.viewerId,
            vc.hasRestrictedMatterAccess,
            PARITY_TOKEN,
            `%${PARITY_TOKEN}%`,
            `${PARITY_TOKEN}%`,
            `${PARITY_TOKEN}:*`,
            true,
            true,
            true,
            true,
            [openTeamId],
            true,
            true,
            [...GLOBAL_SEARCH_ENTITY_TYPES],
            50,
            0,
            true,
            true,
            true,
            true,
          ]);
          return qRes.rows;
        },
      );

      for (const scope of GLOBAL_SEARCH_ENTITY_TYPES) {
        const cteIds = sortedStrings(
          res.hits.filter((h) => h.entityType === scope).map((h) => h.id),
        );
        const inlineIds = sortedStrings(
          inlineRows.filter((r) => r.entity_type === scope).map((r) => r.id),
        );
        expect(cteIds, `search(${vc.label}, scope=${scope})`).toEqual(
          inlineIds,
        );
        expect(res.countsByType[scope]).toBe(inlineIds.length);
      }
      expect(res.totalCount).toBe(inlineRows.length);

      // R949 explicit proof: both missing-parent key dates remain returned when key dates are permitted
      const kdHits = new Set(
        res.hits
          .filter((h) => h.entityType === 'key_date')
          .map((h) => h.id),
      );
      expect(kdHits.has(missingParentMatterKdId)).toBe(true);
      expect(kdHits.has(missingParentEnqKdId)).toBe(true);

      // Scope filtering works identically with CTEs (test single-scope key_date & register_record)
      const kdScoped = await searchRepo.searchRecords(ctxForViewer, {
        query: PARITY_TOKEN,
        entityTypes: ['key_date'],
        limit: 50,
        actor: {
          actorId: vc.viewerId,
          hasRestrictedMatterAccess: vc.hasRestrictedMatterAccess,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: true,
          canViewMoneyOnAccount: true,
          canViewFinanceMatter: true,
          canViewKeyDates: true,
          permittedDiaryTeamIds: [openTeamId],
          canViewRegisters: true,
          canManageUndertakings: true,
          canViewCdd: true,
          canViewRisk: true,
        },
      });
      expect(sortedStrings(kdScoped.hits.map((h) => h.id))).toEqual(
        sortedStrings(
          inlineRows.filter((r) => r.entity_type === 'key_date').map((r) => r.id),
        ),
      );
    }
  });

  it('8. R942 fail-closed NULL/undefined viewer parity across all visibility CTE scopes and repository methods', async () => {
    const scopes: readonly VisibilityCteScope[] = [
      'denied_targets',
      'matter',
      'enquiry',
      'quote',
      'document',
      'key_date',
      'task',
      'register',
      'all',
    ];

    // Direct CTE verification for correspondence across VIEWER_MATRIX (R1205)
    const corrParityRepo = new TenantCorrespondenceRepository();
    for (const vc of VIEWER_MATRIX) {
      const cteIds = await corrParityRepo.withTenantReadTransaction(ctxA, async (tx) => {
        const res = await tx.query<{ id: string }>(
          `WITH ${buildVisibilityCteDefinitions({
            scope: 'all',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          })}
           SELECT ce.id
             FROM public.correspondence_entries ce
            WHERE ce.tenant_id = $1
              AND ${buildCteCorrespondenceVisibleSql('ce', {
                canViewQuotes: 4,
                canViewMoneyOnAccount: 5,
                canViewFinanceMatter: 6,
              })}
            ORDER BY ce.id`,
          [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess, true, true, true],
        );
        return res.rows.map((r) => r.id);
      });
      const inlineIds = await corrParityRepo.withTenantReadTransaction(ctxA, async (tx) => {
        const res = await tx.query<{ id: string }>(
          `SELECT ce.id
             FROM public.correspondence_entries ce
            WHERE ce.tenant_id = $1
              AND ${buildCorrespondenceVisibleSql('ce', 2, 3, {
                canViewQuotes: 4,
                canViewMoneyOnAccount: 5,
                canViewFinanceMatter: 6,
              })}
            ORDER BY ce.id`,
          [ctxA.tenantId, vc.viewerId, vc.hasRestrictedMatterAccess, true, true, true],
        );
        return res.rows.map((r) => r.id);
      });
      expect(cteIds, `correspondence CTE parity(${vc.label})`).toEqual(inlineIds);
    }

    // Direct CTE verification across all 9 VisibilityCteScope values for '', null, undefined
    for (const scope of scopes) {
      const cteDefs = buildVisibilityCteDefinitions({
        scope,
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: scope === 'denied_targets' ? 'FALSE' : 3,
      });
      const targetTable =
        scope === 'denied_targets'
          ? `SELECT target_type || ':' || target_id AS id FROM _vis_denied_targets`
          : scope === 'matter'
            ? 'SELECT id FROM _vis_hidden_matters'
            : scope === 'enquiry'
              ? 'SELECT id FROM _vis_hidden_enquiries'
              : scope === 'quote'
                ? 'SELECT id FROM _vis_hidden_quotes'
                : scope === 'document'
                  ? 'SELECT id FROM _vis_hidden_documents'
                  : scope === 'key_date'
                    ? 'SELECT id FROM _vis_hidden_key_dates'
                    : scope === 'task'
                      ? 'SELECT id FROM _vis_hidden_tasks'
                      : 'SELECT id FROM _vis_hidden_register_records';

      const paramsFor = (viewer: string | null | undefined) =>
        scope === 'denied_targets'
          ? [ctxA.tenantId, viewer]
          : [ctxA.tenantId, viewer, false];

      const expectedForEmpty = await queryIds(
        `WITH ${cteDefs} ${targetTable}`,
        paramsFor(''),
      );
      const forNull = await queryIds(
        `WITH ${cteDefs} ${targetTable}`,
        paramsFor(null),
      );
      const forUndefined = await queryIds(
        `WITH ${cteDefs} ${targetTable}`,
        paramsFor(undefined),
      );
      expect(forNull, `scope=${scope} viewer=null`).toEqual(expectedForEmpty);
      expect(forUndefined, `scope=${scope} viewer=undefined`).toEqual(
        expectedForEmpty,
      );
    }

    // Compare inline search query with NULL / undefined vs '' directly in SQL
    const inlineSearchSql = buildInlineSearchCountsSql();
    const cteSearchSql = `
      WITH ${buildVisibilityCteDefinitions({
        scope: 'all',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      })}
      SELECT 'person'::text AS entity_type, p.id FROM public.people p WHERE p.tenant_id = $1 AND p.merged_into_id IS NULL AND NOT EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = 'person' AND _vdt.target_id = p.id) AND p.surname ILIKE $4
      UNION ALL
      SELECT 'matter'::text AS entity_type, m.id FROM public.matters m WHERE m.tenant_id = $1 AND m.client_id <> 'O-KEYDATE-STUB' AND NOT EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = m.id) AND m.title ILIKE $4
      UNION ALL
      SELECT 'enquiry'::text AS entity_type, e.id FROM public.enquiries e WHERE e.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = e.id) AND e.first_name ILIKE $4
    `;

    const emptyInline = await searchRepo.withTenantReadTransaction(
      ctxA,
      async (tx) =>
        (
          await tx.query<{ entity_type: GlobalSearchEntityType; id: string }>(
            inlineSearchSql,
            [
              ctxA.tenantId,
              '',
              false,
              PARITY_TOKEN,
              `%${PARITY_TOKEN}%`,
              `${PARITY_TOKEN}%`,
              `${PARITY_TOKEN}:*`,
              true,
              true,
              true,
              true,
              [openTeamId],
              true,
              true,
              [...GLOBAL_SEARCH_ENTITY_TYPES],
              50,
              0,
              true,
              false,
              false,
              false,
            ],
          )
        ).rows,
    );

    for (const nullish of [null, undefined] as const) {
      const cteNullRes = await searchRepo.withTenantReadTransaction(
        ctxA,
        async (tx) =>
          (
            await tx.query<{ entity_type: string; id: string }>(cteSearchSql, [
              ctxA.tenantId,
              nullish,
              false,
              `%${PARITY_TOKEN}%`,
            ])
          ).rows,
      );
      expect(
        sortedStrings(
          cteNullRes
            .filter((r) => r.entity_type === 'matter')
            .map((r) => r.id),
        ),
      ).toEqual(
        sortedStrings(
          emptyInline
            .filter((r) => r.entity_type === 'matter')
            .map((r) => r.id),
        ),
      );
      expect(
        sortedStrings(
          cteNullRes
            .filter((r) => r.entity_type === 'enquiry')
            .map((r) => r.id),
        ),
      ).toEqual(
        sortedStrings(
          emptyInline
            .filter((r) => r.entity_type === 'enquiry')
            .map((r) => r.id),
        ),
      );

      // Verify repository methods called with null / undefined fail closed identically to ''
      const vNull = nullish as unknown as string;
      const enqEmpty = sortedStrings(
        (await iqRepo.listVisibleEnquiries<Enquiry>(ctxAEmpty, '')).map(
          (e) => e.id,
        ),
      );
      const enqNull = sortedStrings(
        (await iqRepo.listVisibleEnquiries<Enquiry>(ctxAEmpty, vNull)).map(
          (e) => e.id,
        ),
      );
      expect(enqNull).toEqual(enqEmpty);
      expect(enqNull).not.toContain(draftEnqId);
      expect(enqNull).not.toContain(barredOrgEnqId);
      expect(enqNull).not.toContain(staffAllowEnqId);

      expect(
        await iqRepo.getEnquiryById(ctxAEmpty, draftEnqId, { viewerId: vNull }),
      ).toBeNull();
      expect(
        await iqRepo.getEnquiryById(ctxAEmpty, barredOrgEnqId, {
          viewerId: vNull,
        }),
      ).toBeNull();
      expect(
        await iqRepo.isEnquiryHiddenFromViewer(ctxAEmpty, draftEnqId, vNull),
      ).toBe(true);

      const qEmpty = sortedStrings(
        (await iqRepo.listVisibleQuotes<Quote>(ctxAEmpty, '')).map(
          (q) => q.id,
        ),
      );
      const qNull = sortedStrings(
        (await iqRepo.listVisibleQuotes<Quote>(ctxAEmpty, vNull)).map(
          (q) => q.id,
        ),
      );
      expect(qNull).toEqual(qEmpty);
      expect(qNull).not.toContain(staffQuoteId);
      expect(qNull).not.toContain(barredOrgQuoteId);
      expect(qNull).not.toContain(draftEnqQuoteId);

      const tEmpty = sortedStrings(
        (await taskRepo.listVisibleTasks<Task>(ctxAEmpty, '')).map((t) => t.id),
      );
      const tNull = sortedStrings(
        (await taskRepo.listVisibleTasks<Task>(ctxAEmpty, vNull)).map(
          (t) => t.id,
        ),
      );
      expect(tNull).toEqual(tEmpty);
      expect(tNull).not.toContain(taskBarredKdId);
      expect(tNull).not.toContain(taskStaffKdId);
      expect(tNull).not.toContain(taskBarredDocId);

      const regEmpty = sortedStrings(
        (await regRepo.listVisibleRegisterRecords(ctxAEmpty, '')).map(
          (r) => r.id,
        ),
      );
      const regNull = sortedStrings(
        (await regRepo.listVisibleRegisterRecords(ctxAEmpty, vNull)).map(
          (r) => r.id,
        ),
      );
      expect(regNull).toEqual(regEmpty);
      expect(regNull).not.toContain(regDirectMatterId);
      expect(regNull).not.toContain(regStaffAllowId);
      expect(regNull).not.toContain(regBarredOrgId);

      expect(
        await docRepo.getDocumentById(ctxAEmpty, directBarrierDocId, {
          viewerId: vNull,
          hasRestrictedMatterAccess: false,
        }),
      ).toBeNull();
      expect(
        await docRepo.getDocumentById(ctxAEmpty, staffMatterDocId, {
          viewerId: vNull,
          hasRestrictedMatterAccess: false,
        }),
      ).toBeNull();

      // Verify repository methods called with '' / null / undefined fail closed identically to ''
      // (Note: methods with optional viewerId default omitted/undefined to userId/actorId, so pass '' where
      // target userId is P-000001 and additionally test the exact CTE SQL with SQL NULL / undefined.)
      const ntfEmpty = await taskRepo.listNotificationsForUser(
        ctxAEmpty,
        'P-000001',
        { viewerId: '' },
      );
      expect(ntfEmpty.some((n) => n.recordId === staffNoAllowListMatterId)).toBe(
        false,
      );
      expect(ntfEmpty.some((n) => n.recordId === directBarrierMatterId)).toBe(
        false,
      );
      const ntfSqlBase = `${buildVisibilityCteDefinitions({
        scope: 'all',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 4,
      })}`;
      const ntfSql = `WITH ${ntfSqlBase}
        SELECT n.id FROM notifications n
         WHERE n.tenant_id = $1 AND n.user_id = $3
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = n.record_id OR _vhm.id = n.matter_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_key_dates _vhkd WHERE _vhkd.id = n.record_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = n.record_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_quotes _vhq WHERE _vhq.id = n.record_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_tasks _vht WHERE _vht.id = n.record_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_register_records _vhr WHERE _vhr.id = n.record_id)
           AND NOT EXISTS (SELECT 1 FROM _vis_hidden_documents _vhd WHERE _vhd.id = n.record_id)`;
      expect(
        await queryIds(ntfSql, [ctxA.tenantId, nullish, 'P-000001', false]),
      ).toEqual(
        await queryIds(ntfSql, [ctxA.tenantId, '', 'P-000001', false]),
      );

      const recentEmpty = await taskRepo.getRecentlyViewedForUser(
        ctxAEmpty,
        'P-000001',
        { viewerId: '' },
      );
      expect(recentEmpty).not.toContain(staffNoAllowListMatterId);
      expect(recentEmpty).not.toContain(staffWithAllowListMatterId);
      expect(recentEmpty).not.toContain(draftEnqId);
      expect(recentEmpty).not.toContain(directBarrierMatterId);

      const recentProbe = [
        directBarrierMatterId,
        staffNoAllowListMatterId,
        staffWithAllowListMatterId,
        draftEnqId,
        openMatterId,
      ];
      const recentHiddenSql = `WITH ${ntfSqlBase}
        SELECT m.id FROM matters m WHERE m.tenant_id = $1 AND m.id = ANY($3::text[]) AND EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = m.id)
        UNION ALL
        SELECT e.id FROM enquiries e WHERE e.tenant_id = $1 AND e.id = ANY($3::text[]) AND EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = e.id)`;
      const hiddenForNull = await queryIds(recentHiddenSql, [
        ctxA.tenantId,
        nullish,
        recentProbe,
        false,
      ]);
      expect(hiddenForNull).toEqual(
        sortedStrings([
          directBarrierMatterId,
          staffNoAllowListMatterId,
          staffWithAllowListMatterId,
          draftEnqId,
        ]),
      );

      const outboxNull = await outboxRepo.listVisibleOutboxRecordsForAdmin(
        ctxAEmpty,
        { viewerId: vNull, limit: 200 },
      );
      expect(outboxNull.some((o) => o.id === eoBarredMatterId)).toBe(false);
      expect(outboxNull.some((o) => o.id === eoRelatedStaffMatterId)).toBe(
        false,
      );
    }

    // R975: Direct inline predicates against a staff matter with an empty allow-list must fail closed on SQL NULL viewer
    const seedEnqRow = (await iqRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxA))[0]!;
    const staffNoAllowEnqId = await iqRepo.allocateNextEnquiryId(ctxA);
    await iqRepo.putEnquiry(ctxA, {
      ...seedEnqRow,
      id: staffNoAllowEnqId,
      reference: staffNoAllowEnqId,
      status: 'New',
      firstName: `${PARITY_TOKEN} R975`,
      lastName: 'StaffNoAllowEnq',
      linkedPersonId: null,
      linkedOrganisationId: null,
      convertedMatterId: staffNoAllowListMatterId,
      createdById: 'P-000001',
      takenById: 'P-000001',
    });

    const staffNoAllowDocId = 'DOC-B37-PAR-STAFF-NOALLOW-R975';
    await docRepo.putDocument(ctxA, {
      id: staffNoAllowDocId,
      tenantId: ctxA.tenantId,
      title: `${PARITY_TOKEN} R975 Staff NoAllow Doc`,
      fileName: 'r975-staff-noallow.docx',
      documentType: 'letter',
      outputFormat: 'docx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 128,
      fileSha256: 'sha-r975-staff-noallow',
      templateId: 'TPL-B37-PAR',
      templateName: 'B37 Parity Template',
      templateVersionId: 'TPLV-B37-PAR',
      templateVersionNumber: 1,
      storageProvider: 'local-fs',
      storageKey: `b37-parity/${staffNoAllowDocId}`,
      generatedByUserId: 'P-000001',
      generatedAt: '2026-12-01T10:00:00.000Z',
      isDeleted: false,
      primaryMatterId: staffNoAllowListMatterId,
    });

    const staffNoAllowRegId = await regRepo.allocateNextRecordId(ctxA, {
      idPrefix: 'REG',
      padDigits: 6,
    });
    await regRepo.createRegisterRecord(ctxA, {
      id: staffNoAllowRegId,
      registerTypeKey: 'undertaking',
      reference: `R-${staffNoAllowRegId}`,
      title: `${PARITY_TOKEN} R975 Staff NoAllow Reg`,
      status: 'recorded',
      matterId: staffNoAllowListMatterId,
      enquiryId: null,
      personId: null,
      organisationId: null,
      fieldValues: {},
      createdById: 'P-000001',
    });

    const inlineMatterHiddenSql = `
      SELECT m.id FROM public.matters m
       WHERE m.tenant_id = $1 AND m.id = $3
         AND (${buildMatterHiddenFromViewerSql('m', 2, 'FALSE')}) IS TRUE
    `;
    const inlineEnqSql = `
      SELECT e.id FROM public.enquiries e
       WHERE e.tenant_id = $1 AND e.id = ANY($3::text[])
         AND ${buildEnquiryVisibleSqlPredicate(2, 'FALSE', 'e')}
    `;
    const inlineDocSql = `
      SELECT d.id FROM public.documents d
       WHERE d.tenant_id = $1 AND d.id = ANY($3::text[])
         AND ${buildDocumentVisibleSql('d', 2, 'FALSE')}
    `;
    const inlineRegSql = `
      SELECT r.id FROM public.register_records r
       WHERE r.tenant_id = $1 AND r.id = ANY($3::text[])
         AND ${buildRegisterRecordVisibleSqlPredicate(2, 'FALSE', 'r')}
    `;
    const inlineQuoteSql = `
      SELECT q.id FROM public.quotes q
       WHERE q.tenant_id = $1 AND q.id = ANY($3::text[])
         AND ${buildQuoteVisibleSqlPredicate(2, 'FALSE', 'q')}
    `;

    for (const v of [null, ''] as const) {
      expect(
        await queryIds(inlineMatterHiddenSql, [
          ctxA.tenantId,
          v,
          staffNoAllowListMatterId,
        ]),
      ).toEqual([staffNoAllowListMatterId]);

      const visEnqs = await queryIds(inlineEnqSql, [
        ctxA.tenantId,
        v,
        [staffNoAllowEnqId, openEnqId],
      ]);
      expect(visEnqs).not.toContain(staffNoAllowEnqId);
      expect(visEnqs).toContain(openEnqId);

      const visDocs = await queryIds(inlineDocSql, [
        ctxA.tenantId,
        v,
        [staffNoAllowDocId, openDocId],
      ]);
      expect(visDocs).not.toContain(staffNoAllowDocId);
      expect(visDocs).toContain(openDocId);

      const visRegs = await queryIds(inlineRegSql, [
        ctxA.tenantId,
        v,
        [staffNoAllowRegId, regOpenId],
      ]);
      expect(visRegs).not.toContain(staffNoAllowRegId);
      expect(visRegs).toContain(regOpenId);

      const visQuotes = await queryIds(inlineQuoteSql, [
        ctxA.tenantId,
        v,
        [staffQuoteId, openQuoteId],
      ]);
      expect(visQuotes).not.toContain(staffQuoteId);
      expect(visQuotes).toContain(openQuoteId);
    }
  });

  it('9. Rule 9 two-tenant isolation: Tenant B rows never appear for Tenant A across list, search, outbox, and tampered *ById calls', async () => {
    // Positive controls in Tenant B prove every Tenant B record actually exists
    expect((await docRepo.getDocumentById(ctxB, tenantBDocId))?.id).toBe(
      tenantBDocId,
    );
    expect((await iqRepo.getEnquiryById(ctxB, tenantBEnqId))?.id).toBe(
      tenantBEnqId,
    );
    expect((await iqRepo.getQuoteById(ctxB, tenantBQuoteId))?.id).toBe(
      tenantBQuoteId,
    );
    expect((await taskRepo.getTaskById(ctxB, tenantBTaskId))?.id).toBe(
      tenantBTaskId,
    );
    expect((await regRepo.getRegisterRecordById(ctxB, tenantBRegId))?.id).toBe(
      tenantBRegId,
    );
    expect((await taskRepo.getSignOffById(ctxB, tenantBSignOffId))?.id).toBe(
      tenantBSignOffId,
    );
    expect(
      (
        await outboxRepo.getVisibleOutboxRecordForAdmin(ctxB, {
          outboxId: tenantBOutboxId,
          viewerId: 'P-000001',
        })
      )?.id,
    ).toBe(tenantBOutboxId);

    // Tampered Tenant B record IDs under Tenant A context (even with unrestricted / includeRestricted)
    expect(
      await docRepo.getDocumentById(ctxA, tenantBDocId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await docRepo.listDocumentsByIds(ctxA, [tenantBDocId], {
        includeRestricted: true,
      }),
    ).toEqual([]);
    expect(
      await iqRepo.getEnquiryById(ctxA, tenantBEnqId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await iqRepo.listEnquiriesByIds(ctxA, [tenantBEnqId], {
        includeRestricted: true,
      }),
    ).toEqual([]);
    expect(
      await iqRepo.getQuoteById(ctxA, tenantBQuoteId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await iqRepo.withTenantTransaction(ctxA, (tx) =>
        iqRepo.getQuoteByIdForUpdateInTx(tx, ctxA, tenantBQuoteId, {
          includeRestricted: true,
        }),
      ),
    ).toBeNull();
    expect(
      await iqRepo.getQuoteByIdOrReference(ctxA, tenantBQuoteRef, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await iqRepo.listQuotesByIds(ctxA, [tenantBQuoteId], {
        includeRestricted: true,
      }),
    ).toEqual([]);
    expect(
      await taskRepo.getTaskById(ctxA, tenantBTaskId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await taskRepo.listTasksByIds(ctxA, [tenantBTaskId], {
        includeRestricted: true,
      }),
    ).toEqual([]);
    expect(
      await regRepo.getRegisterRecordById(ctxA, tenantBRegId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await regRepo.listTransitionsForRecord(ctxA, tenantBRegId, {
        includeRestricted: true,
      }),
    ).toEqual([]);
    expect(
      await taskRepo.getSignOffById(ctxA, tenantBSignOffId, {
        includeRestricted: true,
      }),
    ).toBeNull();
    expect(
      await outboxRepo.getVisibleOutboxRecordForAdmin(ctxA, {
        outboxId: tenantBOutboxId,
        viewerId: 'P-000001',
      }),
    ).toBeNull();
    expect(
      await outboxRepo.getVisibleOutboxAttachmentForAdmin(ctxA, {
        outboxId: tenantBOutboxId,
        ordinal: 0,
        viewerId: 'P-000001',
      }),
    ).toBeNull();
    expect(
      await iqRepo.isEnquiryHiddenFromViewer(ctxA, tenantBEnqId, 'P-000001'),
    ).toBe(false);
    expect(
      await iqRepo.isQuoteHiddenFromViewer(ctxA, tenantBQuoteId, 'P-000001'),
    ).toBe(false);

    // Search & list endpoints under Tenant A never leak Tenant B records
    const tenantASearch = await searchRepo.searchRecords(ctxA, {
      query: PARITY_TOKEN,
      limit: 50,
      actor: {
        actorId: 'P-000001',
        hasRestrictedMatterAccess: true,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: true,
        canViewKeyDates: true,
        permittedDiaryTeamIds: [openTeamId],
        canViewRegisters: true,
        canManageUndertakings: true,
        canViewCdd: true,
        canViewRisk: true,
      },
    });
    const hitIds = new Set(tenantASearch.hits.map((h) => h.id));
    for (const bId of [
      tenantBPersonId,
      tenantBOrgId,
      tenantBMatterId,
      tenantBEnqId,
      tenantBQuoteId,
      tenantBDocId,
      tenantBKdId,
      tenantBTaskId,
      tenantBRegId,
      tenantBSignOffId,
    ]) {
      expect(hitIds.has(bId), `Tenant B ID ${bId} leaked into Tenant A search`).toBe(
        false,
      );
    }

    const outboxListA = await outboxRepo.listVisibleOutboxRecordsForAdmin(
      ctxA,
      { viewerId: 'P-000001', limit: 200 },
    );
    expect(outboxListA.some((o) => o.id === tenantBOutboxId)).toBe(false);

    const docsA = await docRepo.listDocuments(ctxA, { includeRestricted: true });
    expect(docsA.some((d) => d.id === tenantBDocId)).toBe(false);
    const enqsA = await iqRepo.listVisibleEnquiries<Enquiry>(ctxA, 'P-000001', {
      includeRestricted: true,
    });
    expect(enqsA.some((e) => e.id === tenantBEnqId)).toBe(false);
    const quotesA = await iqRepo.listVisibleQuotes<Quote>(ctxA, 'P-000001', {
      includeRestricted: true,
    });
    expect(quotesA.some((q) => q.id === tenantBQuoteId)).toBe(false);
    const tasksA = await taskRepo.listVisibleTasks<Task>(ctxA, 'P-000001', {
      includeRestricted: true,
    });
    expect(tasksA.some((t) => t.id === tenantBTaskId)).toBe(false);
    const regsA = await regRepo.listVisibleRegisterRecords(ctxA, 'P-000001', {
      includeRestricted: true,
    });
    expect(regsA.some((r) => r.id === tenantBRegId)).toBe(false);
    const sosA = await taskRepo.listVisibleSignOffs(ctxA, 'P-000001', {
      includeRestricted: true,
    });
    expect(sosA.some((s) => s.id === tenantBSignOffId)).toBe(false);
  });
});
