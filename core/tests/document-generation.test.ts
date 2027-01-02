import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import {
  ALL_DOCUMENT_PERMISSION_KEYS,
  approveTemplateVersion,
  BasicMergeEngine,
  buildFullFieldCatalogueForTenant,
  BuiltInOpenXmlPdfConverter,
  buildValidDocxArchive,
  CORE_API_VERSION,
  CORE_FIELD_CATALOGUE,
  CORE_TENANT_MIGRATIONS,
  createDirectMigrationClient,
  createOrUploadDraftTemplateVersion,
  DEFAULT_DOCUMENT_PERMISSION_ROLES,
  deleteGeneratedDocument,
  executeUsageRetentionPurgeJob,
  exportTemplatePackage,
  exportTemplateUsageReportCsv,
  ExtensionHost,
  generateDocumentFromTemplate,
  getReadableCatalogueFieldsForActor,
  hasDocumentPermission,
  importTemplatePackage,
  isExcludedSensitiveEmployeeFieldKey,
  listAccessibleDocumentsForEntity,
  loadAndValidateTenantConfig,
  LocalTenantStorageProvider,
  previewTemplateVersion,
  queryTemplateUsageReport,
  rejectTemplateVersion,
  resolveDocumentPermissions,
  resolveTenantFromVerifiedToken,
  retireTemplate,
  rollbackTemplateToVersion,
  submitTemplateVersionForApproval,
  TenantAuditRepository,
  TenantDocumentRepository,
  TenantInformationBarrierRepository,
  TenantMigrationRunner,
  updateDraftTemplateVersion,
  createDocumentStorageProvider,
  createViewerBarrierContextInternal,
  toBarrierTargetKey,
  type DocumentGenerationConfig,
  type DocumentPermission,
  type PlatformExtension,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { updateDocumentGenerationConfigAction } from '@/app/actions';
import { GET as getDocumentDownloadRoute } from '@/app/api/documents/download/route';
import { GET as getMatterDocumentsRoute } from '@/app/api/matters/[id]/documents/route';
import { isActionDenied } from '@/domain/actionResult';
import { toMatterAccessSubject } from '@/domain/documentGeneration';
import { resolveEmployeeRoles } from '@/domain/homeConfig';
import { runWithActiveActorSession } from '@/domain/rbac';
import type { Person } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getPartyRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  deleteGeneratedDocumentService,
  downloadGeneratedDocumentService,
  generateDocumentService,
  getDocumentGenerationSnapshotForUser,
  getInitializedDocGenContext,
  previewTemplateService,
  resolveTenantBlobSigningKey,
  updateDocumentGenerationConfigService,
} from '@/server/documentGenerationServices';
import {
  createSignedEntraSessionCookie,
  isVerifiedEntraSessionPayload,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { getMatterRepository } from '@/server/services';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import notALawFirmDevOverlay from '../../client-not-a-law-firm/config/environments/dev.json';

function buildSignedTestSession(params: {
  personId: string;
  tenantId: string;
  roles: string[];
  mfaVerified: boolean;
  displayName?: string;
  email?: string;
  oid?: string;
}) {
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  const signed = createSignedEntraSessionCookie({
    personId: params.personId,
    oid:
      params.oid ??
      `00000000-0000-4000-8000-${params.personId.replace(/\D/g, '').padStart(12, '0')}`,
    tid: '00000000-0000-4000-8000-000000000099',
    tenantId: params.tenantId,
    sub: params.personId,
    email:
      params.email ??
      `${params.personId.toLowerCase()}@${params.tenantId === 'not-a-law-firm' ? 'notalawfirm' : params.tenantId}.example`,
    displayName: params.displayName ?? `Test Actor ${params.personId}`,
    entraRoles: params.roles,
    mappedRoles: params.roles,
    entraGroups: [],
    mfaVerified: params.mfaVerified,
    amr: params.mfaVerified ? ['pwd', 'mfa'] : ['pwd'],
    authenticatedAt: nowIso,
    expiresAt,
  });
  return verifySignedEntraSessionCookie(signed)!;
}

function buildTestSessionScopeForEmployee(
  personId: string,
  options?: { mfaVerified?: boolean; rolesOverride?: string[] },
) {
  const store = loadCommittedSeedStore();
  const tenantId = getActiveTenantConfiguration().tenantId;
  const emp = store.people.find((p) => p.id === personId);
  if (!emp) return null;
  const roles = options?.rolesOverride ?? resolveEmployeeRoles(emp, store.teams);
  const mfaVerified = options?.mfaVerified ?? true;
  const verified = buildSignedTestSession({
    personId: emp.id,
    tenantId,
    roles,
    mfaVerified,
    oid: emp.entraObjectId ?? undefined,
    email:
      emp.emails?.[0]?.address ?? `${emp.id.toLowerCase()}@notalawfirm.example`,
    displayName:
      `${emp.firstName ?? ''} ${emp.surname ?? ''}`.trim() || emp.id,
  });
  if (!verified) return null;
  return {
    personId: emp.id,
    tenantId,
    tokenRoles: roles,
    mfaVerified,
    expiresAtMs: Date.parse(verified.expiresAt),
    verifiedSession: verified,
  };
}

function runAsTestEmployee<T>(
  personId: string,
  fn: () => T,
  options?: { mfaVerified?: boolean; rolesOverride?: string[] },
): T {
  const scope = buildTestSessionScopeForEmployee(personId, options);
  if (!scope) return fn();
  return runWithActiveActorSession(scope, fn);
}

function buildFullRoleDefaults(): Record<DocumentPermission, string[]> {
  return Object.fromEntries(
    ALL_DOCUMENT_PERMISSION_KEYS.map((permissionKey) => [
      permissionKey,
      [...DEFAULT_DOCUMENT_PERMISSION_ROLES[permissionKey]],
    ]),
  ) as Record<DocumentPermission, string[]>;
}

describe('Document Generation — Unit, Contract, Isolation, Record-Access & Security Suite', () => {
  const baseTenantConfig = loadAndValidateTenantConfig(
    notALawFirmBaseConfig,
    notALawFirmDevOverlay,
    'dev',
    'multi_tenant',
  );

  const tenantAAdminToken = {
    __verifiedByOidcMiddleware: true as const,
    sub: 'P-ADMIN-1',
    tenantId: 'not-a-law-firm',
    email: 'admin@notalawfirm.example',
    name: 'Alice Vance',
    roles: ['admin', 'partner'],
    mfaVerified: true,
  };

  const tenantBAdminToken = {
    __verifiedByOidcMiddleware: true as const,
    sub: 'P-ADMIN-B1',
    tenantId: 'pembroke-vaughan',
    email: 'admin@pembrokevaughan.example',
    name: 'Bernard Sterling',
    roles: ['admin', 'managing_partner'],
    mfaVerified: true,
  };

  const ctxA = resolveTenantFromVerifiedToken({
    verifiedToken: tenantAAdminToken,
    hostingMode: 'multi_tenant',
    environment: 'dev',
    correlationId: 'corr-docgen-a',
  });

  const ctxB = resolveTenantFromVerifiedToken({
    verifiedToken: tenantBAdminToken,
    hostingMode: 'multi_tenant',
    environment: 'dev',
    correlationId: 'corr-docgen-b',
  });

  const configB = loadAndValidateTenantConfig(
    {
      ...notALawFirmBaseConfig,
      tenantId: 'pembroke-vaughan',
      displayName: 'Pembroke Vaughan LLP',
    },
    notALawFirmDevOverlay,
    'dev',
    'multi_tenant',
  );

  it('1. Coalesces split runs in Word XML, applies all filters, and escapes XML special characters', async () => {
    const engine = new BasicMergeEngine();

    // Construct a .docx where `{{ matter.reference | upper }}` and `{{ client.name }}` are split across <w:r> runs with <w:proofErr/>
    const splitRunDocx = buildValidDocxArchive({
      headerText: 'Ref: {{ matter.reference | upper }}',
      footerText: 'Generated on {{ date.today | date:"d MMMM yyyy" }}',
      paragraphs: [
        {
          rawRunsXml: [
            '<w:r><w:rPr><w:b/></w:rPr><w:t>{{</w:t></w:r>',
            '<w:proofErr w:type="spellStart"/>',
            '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> client.</w:t></w:r>',
            '<w:r><w:rPr><w:b/></w:rPr><w:t>name</w:t></w:r>',
            '<w:proofErr w:type="spellEnd"/>',
            '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> }}</w:t></w:r>',
          ].join(''),
        },
        {
          text: 'Fee Estimate: {{ financial.feeEstimate | currency }} ({{ financial.feeEstimate | words }})',
        },
        {
          text: 'Matter Title: {{ matter.title | title }}',
        },
        {
          text: 'Address Single: {{ client.primaryAddress | address_single }}',
        },
        {
          text: 'Address Multi:\n{{ client.primaryAddress | address_multi }}',
        },
      ],
    });

    const extracted = await engine.extractPlaceholders(splitRunDocx);
    expect(extracted.validationErrors).toHaveLength(0);
    const ids = extracted.placeholders.map((p) => p.identifier);
    expect(ids).toContain('matter.reference');
    expect(ids).toContain('date.today');
    expect(ids).toContain('client.name');
    expect(ids).toContain('financial.feeEstimate');
    expect(ids).toContain('matter.title');
    expect(ids).toContain('client.primaryAddress');

    const rendered = await engine.render({
      docxBytes: splitRunDocx,
      resolvedValues: {
        'matter.reference': 'pv-2026-0099',
        'date.today': '2026-04-20',
        'client.name': 'A & B <Holdings> "UK" Ltd',
        'financial.feeEstimate': 1250.5,
        'matter.title': 'share purchase agreement',
        'client.primaryAddress': {
          line1: '10 Bishopsgate',
          city: 'London',
          postcode: 'EC2N 4BQ',
        },
      },
      mappings: {},
    });

    expect(rendered.missingRequiredFields).toHaveLength(0);
    expect(rendered.outputBytes.length).toBeGreaterThan(200);

    // Convert to PDF using BuiltInOpenXmlPdfConverter and verify PDF header & content
    const pdfConverter = new BuiltInOpenXmlPdfConverter();
    const pdfBytes = await pdfConverter.convertDocxToPdf({
      docxBytes: rendered.outputBytes,
      title: 'Test Letter',
    });
    const pdfText = new TextDecoder('latin1').decode(pdfBytes);
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('PV-2026-0099');
    expect(pdfText).toContain('20 April 2026');
    expect(pdfText).toContain('A & B <Holdings> "UK" Ltd');
    expect(pdfText).toContain('1,250.50');
    expect(pdfText).toContain(
      'one thousand two hundred and fifty pounds and fifty pence',
    );
    expect(pdfText).toContain('Share Purchase Agreement');
    expect(pdfText).toContain('10 Bishopsgate, London, EC2N 4BQ');
  });

  it('2. Rejects reserved {% ... %} block syntax, .docm macros, and non-ZIP files', async () => {
    const engine = new BasicMergeEngine();

    const blockDocx = buildValidDocxArchive({
      paragraphs: [
        {
          text: '{% if matter.isHighValue %}High value clause{% endif %}',
        },
      ],
    });

    const extraction = await engine.extractPlaceholders(blockDocx);
    expect(extraction.validationErrors.length).toBeGreaterThan(0);
    expect(extraction.validationErrors[0]?.code).toBe(
      'RESERVED_BLOCK_SYNTAX_UNSUPPORTED',
    );

    await expect(
      engine.render({
        docxBytes: blockDocx,
        resolvedValues: {},
        mappings: {},
      }),
    ).rejects.toThrow(/RESERVED_BLOCK_SYNTAX_UNSUPPORTED/);

    // Macro archive containing word/vbaProject.bin is rejected
    const macroDocx = buildValidDocxArchive({
      paragraphs: [{ text: 'Hello {{ client.name }}' }],
      extraEntries: [
        {
          fileName: 'word/vbaProject.bin',
          data: new Uint8Array([1, 2, 3, 4]),
        },
      ],
    });

    await expect(engine.extractPlaceholders(macroDocx)).rejects.toThrow(
      /DOCX_MACRO_REJECTED/,
    );

    // Non-ZIP bytes rejected
    await expect(
      engine.extractPlaceholders(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04])),
    ).rejects.toThrow(/DOCX_INVALID_SIGNATURE/);
  });

  it('3. Excludes all HR, payroll, and sensitive employee fields from the Field Catalogue and extensions', async () => {
    const forbiddenSamples = [
      'employee.salary',
      'feeEarner.payrollId',
      'feeEarner.bankAccountNumber',
      'feeEarner.sortCode',
      'feeEarner.niNumber',
      'feeEarner.taxCode',
      'feeEarner.rightToWorkStatus',
      'feeEarner.emergencyContactName',
      'feeEarner.homeAddress',
      'feeEarner.personalEmail',
      'feeEarner.diversityEthnicity',
      'feeEarner.disabilityStatus',
      'feeEarner.reasonableAdjustments',
      'user.salaryGbp',
      'user.sicknessDays',
      'user.disciplinaryRecord',
    ];

    for (const sample of forbiddenSamples) {
      expect(isExcludedSensitiveEmployeeFieldKey(sample)).toBe(true);
    }

    for (const entry of CORE_FIELD_CATALOGUE) {
      expect(isExcludedSensitiveEmployeeFieldKey(entry.key)).toBe(false);
      expect(['document:generate', 'finance:view', 'employee:view_core']).toContain(
        entry.requiredPermission,
      );
    }

    // Verify FieldProvider extension host blocks sensitive employee fields and enforces permissions
    const host = new ExtensionHost({ coreApiVersion: CORE_API_VERSION });

    const unauthorizedExt: PlatformExtension = {
      manifest: {
        id: 'unauth-field-ext',
        name: 'Missing Permission Extension',
        version: '1.0.0',
        description: 'Tries to provide fields without document:fields:provide',
        supportedCoreApiRange: '^2.0.0',
        permissions: ['matter:read'],
        hooks: ['provideDocumentFields'],
      },
      hooks: {},
    };

    expect(() => host.registerExtension(unauthorizedExt)).toThrow(
      /EXTENSION_PERMISSION_ERROR/,
    );

    const validFieldExt: PlatformExtension = {
      manifest: {
        id: 'corp-completion-fields',
        name: 'Corporate Completion Field Provider',
        version: '1.0.0',
        description: 'Provides calculated completion fields and tests HR blocklist',
        supportedCoreApiRange: '^2.0.0',
        permissions: ['document:fields:provide', 'matter:read'],
        hooks: ['provideDocumentFields'],
      },
      hooks: {
        provideDocumentFields(_ctx, input) {
          return {
            definitions: [
              {
                key: 'completionLongStopDate',
                displayName: 'Completion Long-Stop Date',
                description: 'Calculated long-stop date from matter opening',
                group: 'Matter',
                dataType: 'date',
                requiredPermission: 'document:generate',
                requiredEntityPermission: 'matter:read',
              },
              {
                key: 'feeEarner.salary', // Should be blocked by security filter!
                displayName: 'Leaked Salary',
                description: 'Should never pass',
                group: 'Fee Earner',
                dataType: 'currency',
                requiredPermission: 'employee:view_core',
                requiredEntityPermission: 'matter:read',
              },
            ],
            values: {
              completionLongStopDate: '2026-09-30',
              'feeEarner.salary': 120000,
              echoMatterId: input.matterId,
            },
          };
        },
      },
    };

    host.registerExtension(validFieldExt);
    const extResult = await host.executeFieldProviders(
      ctxA,
      {
        ...baseTenantConfig,
        enabledExtensions: ['corp-completion-fields'],
      },
      {
        sourceEntityType: 'matter',
        matterId: 'M-0001',
        matter: { id: 'M-0001' },
      },
    );

    expect(extResult.catalogueEntries).toHaveLength(1);
    expect(extResult.catalogueEntries[0]?.key).toBe(
      'ext.corp-completion-fields.completionLongStopDate',
    );
    expect(
      extResult.resolvedValues[
        'ext.corp-completion-fields.completionLongStopDate'
      ],
    ).toBe('2026-09-30');
    expect(
      extResult.resolvedValues['ext.corp-completion-fields.feeEarner.salary'],
    ).toBeUndefined();
    expect(extResult.isolatedErrors[0]).toContain('restricted HR/payroll');
  });

  it('4. Enforces DocumentPermission resolution from full role set (ignoring Viewing-As role) and finance:view gating', () => {
    const partnerViewingAsSecretary = {
      id: 'P-PARTNER-1',
      tenantId: baseTenantConfig.tenantId,
      roles: ['partner'],
      activeViewingRole: 'legal_secretary', // UI "Viewing as" switcher
    };

    const secretaryActor = {
      id: 'P-SEC-1',
      tenantId: baseTenantConfig.tenantId,
      roles: ['legal_secretary'],
    };

    // Partner still holds finance:view and document_template:view_usage despite "Viewing as" legal_secretary
    const partnerPerms = resolveDocumentPermissions(
      partnerViewingAsSecretary,
      baseTenantConfig,
    );
    expect(partnerPerms).toContain('finance:view');
    expect(partnerPerms).toContain('document_template:view_usage');

    // Legal secretary has document:generate and document:view, but NOT finance:view or document_template:build
    expect(
      hasDocumentPermission(secretaryActor, 'document:generate', baseTenantConfig),
    ).toBe(true);
    expect(
      hasDocumentPermission(secretaryActor, 'finance:view', baseTenantConfig),
    ).toBe(false);
    expect(
      hasDocumentPermission(
        secretaryActor,
        'document_template:build',
        baseTenantConfig,
      ),
    ).toBe(false);

    // S2-07 (R1224): Readable catalogue fields for secretaryActor allow ONLY the 3 fee-term keys
    // (requiredPermission: document:generate) and exclude all other Financial fields (finance:view).
    const secretaryFields = getReadableCatalogueFieldsForActor(
      secretaryActor,
      CORE_FIELD_CATALOGUE,
      baseTenantConfig,
    );
    const secretaryFinancialKeys = secretaryFields
      .filter((f) => f.group === 'Financial')
      .map((f) => f.key)
      .sort();
    expect(secretaryFinancialKeys).toEqual([
      'financial.agreedFeeCap',
      'financial.feeEstimate',
      'financial.retainerAmount',
    ]);

    const partnerFields = getReadableCatalogueFieldsForActor(
      partnerViewingAsSecretary,
      CORE_FIELD_CATALOGUE,
      baseTenantConfig,
    );
    expect(partnerFields.some((f) => f.group === 'Financial')).toBe(true);
  });

  it('5. Enforces approval workflow, blocks unmapped placeholders & self-approval, and supports rollback & package transfer', async () => {
    const repo = new TenantDocumentRepository();
    const storage = new LocalTenantStorageProvider({ inMemoryOnly: true });
    const engine = new BasicMergeEngine();
    const catalogue = buildFullFieldCatalogueForTenant({
      customFields: baseTenantConfig.customFields,
    });

    const builderActor = {
      id: 'P-BUILDER-1',
      tenantId: ctxA.tenantId,
      roles: ['admin', 'managing_partner'],
    };
    const secondApproverActor = {
      id: 'P-APPROVER-2',
      tenantId: ctxA.tenantId,
      roles: ['risk_compliance'],
    };

    const docxV1 = buildValidDocxArchive({
      paragraphs: [
        { text: 'Our Ref: {{ matter.reference }}' },
        { text: 'Client: {{ client.name }}' },
        { text: 'Custom Unmapped Token: {{ CustomRefToken }}' },
      ],
    });

    const draft1 = await createOrUploadDraftTemplateVersion({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: builderActor,
      config: baseTenantConfig,
      input: {
        code: 'ENG-LETTER-01',
        name: 'Standard Engagement Letter',
        description: 'Client engagement letter',
        category: 'Client Care',
        outputDocumentType: 'client_care',
        filenamePattern: '{{matter.reference}} - Engagement Letter',
        availabilityRules: {
          sourceContexts: ['matter'],
        },
        fileName: 'engagement-letter.docx',
        docxBytes: docxV1,
      },
    });

    // `matter.reference` and `client.name` auto-map, while `CustomRefToken` is flagged as unmapped
    expect(draft1.unmappedPlaceholders).toEqual(['CustomRefToken']);

    // Submitting while `CustomRefToken` is unmapped is blocked
    await expect(submitTemplateVersionForApproval({
        ctx: ctxA,
        repo,
        catalogue,
        actor: builderActor,
        config: baseTenantConfig,
        versionId: draft1.version.id,
      })).rejects.toThrow(/TEMPLATE_UNMAPPED_PLACEHOLDERS/);

    // Map `CustomRefToken` as a Prompted Field
    await updateDraftTemplateVersion({
      ctx: ctxA,
      repo,
      catalogue,
      actor: builderActor,
      config: baseTenantConfig,
      versionId: draft1.version.id,
      promptedFields: [
        {
          key: 'specialInstructionNote',
          label: 'Special Instruction Note',
          fieldType: 'text',
          required: true,
        },
      ],
      fieldMappings: {
        ...draft1.version.fieldMappings,
        CustomRefToken: {
          placeholder: 'CustomRefToken',
          sourceType: 'prompted',
          promptedKey: 'specialInstructionNote',
          required: true,
        },
      },
    });

    // Now submit succeeds
    const submitted1 = await submitTemplateVersionForApproval({
      ctx: ctxA,
      repo,
      catalogue,
      actor: builderActor,
      config: baseTenantConfig,
      versionId: draft1.version.id,
    });
    expect(submitted1.version.status).toBe('Submitted');

    // Self-approval by `builderActor` is blocked when `allowSelfApproval` is false (default)
    await expect(approveTemplateVersion({
        ctx: ctxA,
        repo,
        actor: builderActor,
        config: baseTenantConfig,
        versionId: draft1.version.id,
      })).rejects.toThrow(/TEMPLATE_SELF_APPROVAL_FORBIDDEN/);

    // Second approver (`secondApproverActor`) approves v1 -> Active
    const approved1 = await approveTemplateVersion({
      ctx: ctxA,
      repo,
      actor: secondApproverActor,
      config: baseTenantConfig,
      versionId: draft1.version.id,
    });
    expect(approved1.version.status).toBe('Active');
    expect(approved1.template.activeVersionId).toBe(approved1.version.id);

    // Upload v2, submit, approve -> v1 becomes Retired, v2 becomes Active
    const docxV2 = buildValidDocxArchive({
      paragraphs: [
        { text: 'Our Ref: {{ matter.reference }} (v2)' },
        { text: 'Client: {{ client.name }}' },
      ],
    });
    const draft2 = await createOrUploadDraftTemplateVersion({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: builderActor,
      config: baseTenantConfig,
      input: {
        templateId: approved1.template.id,
        code: 'ENG-LETTER-01',
        name: 'Standard Engagement Letter',
        description: 'Client engagement letter v2',
        category: 'Client Care',
        outputDocumentType: 'client_care',
        filenamePattern: '{{matter.reference}} - Engagement Letter',
        availabilityRules: { sourceContexts: ['matter'] },
        fileName: 'engagement-letter-v2.docx',
        docxBytes: docxV2,
      },
    });
    await submitTemplateVersionForApproval({
      ctx: ctxA,
      repo,
      catalogue,
      actor: builderActor,
      config: baseTenantConfig,
      versionId: draft2.version.id,
    });
    const approved2 = await approveTemplateVersion({
      ctx: ctxA,
      repo,
      actor: secondApproverActor,
      config: baseTenantConfig,
      versionId: draft2.version.id,
    });
    expect(approved2.template.activeVersionId).toBe(draft2.version.id);
    expect((await repo.getTemplateVersionById(ctxA, draft1.version.id))?.status).toBe(
      'Retired',
    );

    // Roll back from v2 to v1
    const rolledBack = await rollbackTemplateToVersion({
      ctx: ctxA,
      repo,
      actor: secondApproverActor,
      config: baseTenantConfig,
      templateId: approved1.template.id,
      targetVersionId: draft1.version.id,
    });
    expect(rolledBack.template.activeVersionId).toBe(draft1.version.id);
    expect(rolledBack.activeVersion.status).toBe('Active');

    // Export package from Tenant A and import into Tenant B -> arrives in Tenant B as `Draft`
    const exportedPkg = await exportTemplatePackage({
      ctx: ctxA,
      repo,
      storage,
      actor: builderActor,
      config: baseTenantConfig,
      templateId: approved1.template.id,
    });
    const importedInB = await importTemplatePackage({
      ctx: ctxB,
      repo,
      storage,
      engine,
      catalogue,
      actor: { id: 'P-ADMIN-B1', tenantId: ctxB.tenantId, roles: ['admin'] },
      config: configB,
      pkg: exportedPkg,
    });
    expect(importedInB.version.status).toBe('Draft');
    expect(importedInB.template.status).toBe('Draft');
  });

  it('6. Enforces two-tenant isolation and restricted staff-matter inheritance across Matter and Client screens', async () => {
    const repo = new TenantDocumentRepository();
    const storage = new LocalTenantStorageProvider({ inMemoryOnly: true });
    const engine = new BasicMergeEngine();
    const catalogue = buildFullFieldCatalogueForTenant();

    const builderA = { id: 'P-BUILD-A', tenantId: ctxA.tenantId, roles: ['admin'] };
    await repo.offboardTenantData(ctxA);
    await repo.offboardTenantData(ctxB);
    const approverA = { id: 'P-APP-A', tenantId: ctxA.tenantId, roles: ['risk_compliance'] };
    const feeEarnerAssigned = { id: 'P-FE-ASSIGNED', tenantId: ctxA.tenantId, roles: ['fee_earner'] };
    const feeEarnerUnassigned = { id: 'P-FE-OTHER', tenantId: ctxA.tenantId, roles: ['fee_earner'] };

    const docxBytes = buildValidDocxArchive({
      paragraphs: [
        { text: 'Matter Ref: {{ matter.reference }}' },
        { text: 'Client Name: {{ client.name }}' },
        { text: 'Special Prompt: {{ prompted.specialTerm }}' },
      ],
    });

    const created = await createOrUploadDraftTemplateVersion({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: builderA,
      config: baseTenantConfig,
      input: {
        code: 'MATTER-LETTER',
        name: 'Matter Advice Letter',
        description: 'General advice letter',
        category: 'Correspondence',
        outputDocumentType: 'letter',
        filenamePattern: '{{matter.reference}} - Advice Letter',
        availabilityRules: { sourceContexts: ['matter', 'client'] },
        fileName: 'advice.docx',
        docxBytes,
        promptedFields: [
          {
            key: 'specialTerm',
            label: 'Special Term',
            fieldType: 'text',
            required: true,
          },
        ],
        fieldMappings: {
          'matter.reference': {
            placeholder: 'matter.reference',
            sourceType: 'catalogue',
            catalogueKey: 'matter.reference',
            required: true,
          },
          'client.name': {
            placeholder: 'client.name',
            sourceType: 'catalogue',
            catalogueKey: 'client.name',
            required: true,
          },
          'prompted.specialTerm': {
            placeholder: 'prompted.specialTerm',
            sourceType: 'prompted',
            promptedKey: 'specialTerm',
            required: true,
          },
        },
      },
    });

    await submitTemplateVersionForApproval({
      ctx: ctxA,
      repo,
      catalogue,
      actor: builderA,
      config: baseTenantConfig,
      versionId: created.version.id,
    });
    await approveTemplateVersion({
      ctx: ctxA,
      repo,
      actor: approverA,
      config: baseTenantConfig,
      versionId: created.version.id,
    });

    const restrictedMatter = {
      id: 'MAT-STAFF-01',
      clientId: 'CLI-STAFF-01',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-FE-ASSIGNED'],
      responsibleSolicitorId: 'P-FE-ASSIGNED',
    };

    const staffDocIds: string[] = [];
    const staffBarrierFor = (viewerId: string) =>
      createViewerBarrierContextInternal({
        tenantId: ctxA.tenantId,
        viewerId,
        coveredTargetKeys: [
          toBarrierTargetKey('matter', 'MAT-STAFF-01'),
          toBarrierTargetKey('person', 'CLI-STAFF-01'),
          toBarrierTargetKey('organisation', 'CLI-STAFF-01'),
          ...staffDocIds.map((docId) => toBarrierTargetKey('document', docId)),
        ],
      });

    // Unassigned fee earner is blocked from generating on the restricted staff matter
    await expect(
      generateDocumentFromTemplate({
        ctx: ctxA,
        repo,
        storage,
        engine,
        catalogue,
        actor: feeEarnerUnassigned,
        barrierContext: staffBarrierFor(feeEarnerUnassigned.id),
        config: baseTenantConfig,
        templateId: created.template.id,
        sourceEntityType: 'matter',
        matterAccessSubject: restrictedMatter,
        primaryClientId: 'CLI-STAFF-01',
        primaryClientEntityType: 'person',
        resolutionContext: {
          tenantId: ctxA.tenantId,
          matter: { id: 'MAT-STAFF-01', reference: 'PV-STAFF-01' },
          client: { id: 'CLI-STAFF-01', name: 'Staff Member Client' },
          promptedValues: { specialTerm: 'Confidential term' },
        },
      }),
    ).rejects.toThrow(/DOCUMENT_RECORD_ACCESS_DENIED/);

    // Assigned fee earner attempting generation with missing required prompted field gets `blocked_missing_required`
    const blockedAttempt = await generateDocumentFromTemplate({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: feeEarnerAssigned,
      barrierContext: staffBarrierFor(feeEarnerAssigned.id),
      config: baseTenantConfig,
      templateId: created.template.id,
      sourceEntityType: 'matter',
      matterAccessSubject: restrictedMatter,
      primaryClientId: 'CLI-STAFF-01',
      primaryClientEntityType: 'person',
      resolutionContext: {
        tenantId: ctxA.tenantId,
        matter: { id: 'MAT-STAFF-01', reference: 'PV-STAFF-01' },
        client: { id: 'CLI-STAFF-01', name: 'Staff Member Client' },
        promptedValues: { specialTerm: '' }, // Empty required field!
      },
    });
    expect(blockedAttempt.status).toBe('blocked_missing_required');
    expect(blockedAttempt.missingRequiredFields).toContain(
      'prompted.specialTerm',
    );

    // Assigned fee earner generates PDF document with all required fields populated
    const generatedRes = await generateDocumentFromTemplate({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: feeEarnerAssigned,
      barrierContext: staffBarrierFor(feeEarnerAssigned.id),
      config: baseTenantConfig,
      templateId: created.template.id,
      sourceEntityType: 'matter',
      matterAccessSubject: restrictedMatter,
      primaryClientId: 'CLI-STAFF-01',
      primaryClientEntityType: 'person',
      practiceAreaId: 'Employment',
      matterTypeId: 'Executive Severance',
      teamId: 'TEAM-EMP',
      outputFormat: 'pdf',
      resolutionContext: {
        tenantId: ctxA.tenantId,
        matter: { id: 'MAT-STAFF-01', reference: 'PV-STAFF-01' },
        client: { id: 'CLI-STAFF-01', name: 'Staff Member Client' },
        promptedValues: { specialTerm: 'Agreed settlement clause' },
      },
    });

    expect(generatedRes.status).toBe('generated');
    staffDocIds.push(generatedRes.document!.id);
    expect(generatedRes.document?.outputFormat).toBe('pdf');
    expect(generatedRes.document?.fileName).toBe(
      'PV-STAFF-01 - Advice Letter.pdf',
    );

    const resolveMatter = (id: string) =>
      id === 'MAT-STAFF-01' ? restrictedMatter : null;

    // Assigned fee earner sees the document on BOTH the Matter screen and the Client screen
    expect(
      await listAccessibleDocumentsForEntity({
        ctx: ctxA,
        repo,
        actor: feeEarnerAssigned,
        barrierContext: staffBarrierFor(feeEarnerAssigned.id),
        config: baseTenantConfig,
        entityType: 'matter',
        entityId: 'MAT-STAFF-01',
        resolveMatterSubject: resolveMatter,
      }),
    ).toHaveLength(1);

    expect(
      await listAccessibleDocumentsForEntity({
        ctx: ctxA,
        repo,
        actor: feeEarnerAssigned,
        barrierContext: staffBarrierFor(feeEarnerAssigned.id),
        config: baseTenantConfig,
        entityType: 'person',
        entityId: 'CLI-STAFF-01',
        resolveMatterSubject: resolveMatter,
      }),
    ).toHaveLength(1);

    // Unassigned fee earner CANNOT see the document on the Matter screen OR on the Client (`person`) screen!
    expect(
      await listAccessibleDocumentsForEntity({
        ctx: ctxA,
        repo,
        actor: feeEarnerUnassigned,
        barrierContext: staffBarrierFor(feeEarnerUnassigned.id),
        config: baseTenantConfig,
        entityType: 'matter',
        entityId: 'MAT-STAFF-01',
        resolveMatterSubject: resolveMatter,
      }),
    ).toHaveLength(0);

    expect(
      await listAccessibleDocumentsForEntity({
        ctx: ctxA,
        repo,
        actor: feeEarnerUnassigned,
        barrierContext: staffBarrierFor(feeEarnerUnassigned.id),
        config: baseTenantConfig,
        entityType: 'person',
        entityId: 'CLI-STAFF-01',
        resolveMatterSubject: resolveMatter,
      }),
    ).toHaveLength(0);

    // TWO-TENANT ISOLATION: Tenant B cannot read Tenant A's template, document, blob, or download token
    expect(await repo.getTemplateById(ctxB, created.template.id)).toBeNull();
    expect(
      await repo.getDocumentById(ctxB, generatedRes.document!.id),
    ).toBeNull();
    await expect(
      storage.getObjectBytes(ctxB, {
        blobKey: generatedRes.document!.storageKey,
      }),
    ).rejects.toThrow(/STORAGE_TENANCY_ISOLATION_ERROR/);
    await expect(
      storage.verifyScopedDownloadToken(
        ctxB,
        generatedRes.downloadToken!.token,
      ),
    ).rejects.toThrow(/STORAGE_TOKEN_FORGERY/);

    // Usage reporting & dual user-level gate (`document_template:view_usage_by_user` + `showUserLevelDetail`)
    const partnerActor = { id: 'P-PARTNER-1', tenantId: ctxA.tenantId, roles: ['partner'] };
    const partnerReport = await queryTemplateUsageReport({
      ctx: ctxA,
      repo,
      actor: partnerActor,
      config: baseTenantConfig,
    });
    expect(partnerReport.totalGeneratedCount).toBe(1);
    expect(partnerReport.totalBlockedMissingRequiredCount).toBe(1);
    expect(partnerReport.userLevelDetailPermitted).toBe(false);
    expect(partnerReport.byUser).toBeUndefined();

    const adminReport = await queryTemplateUsageReport({
      ctx: ctxA,
      repo,
      actor: builderA, // Admin has `document_template:view_usage_by_user`
      config: baseTenantConfig,
    });
    expect(adminReport.userLevelDetailPermitted).toBe(true);
    expect(adminReport.byUser).toHaveLength(1);
    expect(adminReport.byUser?.[0]?.userId).toBe('P-FE-ASSIGNED');

    const csv = exportTemplateUsageReportCsv(adminReport, true);
    expect(csv).toContain('MATTER-LETTER');
    expect(csv).toContain('P-FE-ASSIGNED');

    // When `showUserLevelDetail` is false in tenant config, even Admin cannot see `byUser`
    const adminReportPrivacyOff = await queryTemplateUsageReport({
      ctx: ctxA,
      repo,
      actor: builderA,
      config: {
        ...baseTenantConfig,
        documentGeneration: {
          ...baseTenantConfig.documentGeneration,
          usage: {
            ...baseTenantConfig.documentGeneration.usage,
            showUserLevelDetail: false,
          },
        },
      },
    });
    expect(adminReportPrivacyOff.userLevelDetailPermitted).toBe(false);
    expect(adminReportPrivacyOff.byUser).toBeUndefined();

    // Retention purge background job & delete document
    const purgeResult = await executeUsageRetentionPurgeJob(ctxA, repo, {
      jobId: 'JOB-RETENTION-1',
      tenantId: ctxA.tenantId,
      correlationId: ctxA.correlationId,
      payload: {
        retentionMonths: 12,
        nowIso: '2029-01-01T00:00:00Z',
      },
    });
    expect(purgeResult.purgedEventsCount).toBe(2);

    await deleteGeneratedDocument({
      ctx: ctxA,
      repo,
      storage,
      actor: builderA,
      barrierContext: staffBarrierFor(builderA.id),
      config: baseTenantConfig,
      documentId: generatedRes.document!.id,
      resolveMatterSubject: resolveMatter,
    });
    expect(
      (await repo.getDocumentById(ctxA, generatedRes.document!.id))?.isDeleted,
    ).toBe(true);
  });

  it('7. Verifies per-tenant reversible database migrations (up, rollback, re-apply)', async () => {
    const runner = new TenantMigrationRunner();
    try {
      await runner.applyUp(ctxA);
      expect(await runner.listAppliedMigrations(ctxA)).toHaveLength(
        CORE_TENANT_MIGRATIONS.length,
      );
      expect(await runner.getActiveTables(ctxA)).toContain('document_templates');
      expect(await runner.getActiveTables(ctxA)).toContain('template_usage_daily_summaries');
      expect(await runner.getActiveTables(ctxA)).toContain('matter_document_locations');
      expect(await runner.getActiveTables(ctxA)).toContain('key_dates');
      expect(await runner.getActiveTables(ctxA)).toContain('audit_entries');

      // Roll back migrations in reverse order down to 0001 on Tenant A (leaving Tenant B untouched!)
      for (const m of [...CORE_TENANT_MIGRATIONS].slice(1).reverse()) {
        expect(await runner.rollbackVersion(ctxA, m.version)).toBe(true);
      }
      const rolledBack = await runner.rollbackVersion(ctxA, '0001');
      expect(rolledBack).toBe(true);
      expect(await runner.getActiveTables(ctxA)).not.toContain('document_templates');
      expect(await runner.getActiveTables(ctxB)).toContain('document_templates');

      // Re-apply cleanly
      const reapplied = await runner.applyUp(ctxA);
      expect(reapplied).toHaveLength(CORE_TENANT_MIGRATIONS.length);
      expect(await runner.getActiveTables(ctxA)).toContain('documents');
    } finally {
      await runner.applyUp(ctxA);
    }
  });

  it('8. Enforces R1, R15, R17, R24: requires explicit signing key, binds download tokens to sub and documentId, uses timingSafeEqual, and rejects unimplemented azure_blob provider', async () => {
    // R1: Missing or short signing key must throw STORAGE_CONFIG_ERROR
    expect(() => new LocalTenantStorageProvider('')).toThrow(
      /STORAGE_CONFIG_ERROR/,
    );
    expect(() => new LocalTenantStorageProvider('short-key')).toThrow(
      /STORAGE_CONFIG_ERROR/,
    );

    // R15: azure_blob must throw STORAGE_PROVIDER_NOT_SUPPORTED rather than writing to local disk
    expect(() =>
      createDocumentStorageProvider(
        'azure_blob',
        'test-signing-key-at-least-16-chars',
      ),
    ).toThrow(/STORAGE_PROVIDER_NOT_SUPPORTED/);

    // R17 & R24: Scoped download token binds sub (actorId) and documentId, and rejects another user or tampered signature
    const storage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      tokenSigningKey: 'tenant-a-secret-signing-key-32bytes!',
    });
    const ctxUserA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        ...tenantAAdminToken,
        sub: 'P-USER-A',
      },
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-dl-a',
    });
    const ctxUserB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        ...tenantAAdminToken,
        sub: 'P-USER-B',
      },
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-dl-b',
    });

    const stored = await storage.putObject(ctxUserA, {
      category: 'documents',
      objectId: 'DOC-100',
      fileName: 'letter.docx',
      contentType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: new Uint8Array([1, 2, 3, 4]),
    });

    const issued = await storage.issueScopedDownloadToken(
      ctxUserA,
      {
        blobKey: stored.blobKey,
        fileName: 'letter.docx',
        documentId: 'DOC-100',
      },
      300,
    );

    const verifiedA = await storage.verifyScopedDownloadToken(
      ctxUserA,
      issued.token,
    );
    expect(verifiedA.sub).toBe('P-USER-A');
    expect(verifiedA.documentId).toBe('DOC-100');
    expect(verifiedA.blobKey).toBe(stored.blobKey);

    // User B in the same tenant cannot redeem User A's download token
    await expect(
      storage.verifyScopedDownloadToken(ctxUserB, issued.token),
    ).rejects.toThrow(/STORAGE_TOKEN_ACTOR_MISMATCH|STORAGE_TOKEN_FORGERY/);

    // Tampered signature of different or same length is rejected
    const [payloadPart, sigPart] = issued.token.split('.');
    await expect(
      storage.verifyScopedDownloadToken(ctxUserA, `${payloadPart}.deadbeef`),
    ).rejects.toThrow(/STORAGE_TOKEN_FORGERY/);

    // R24: Flipping a single hex character in a valid token's signature (keeping the same length) is rejected
    const flippedFirstChar = sigPart![0] === 'a' ? 'b' : 'a';
    const sameLengthTamperedSig = `${flippedFirstChar}${sigPart!.slice(1)}`;
    expect(sameLengthTamperedSig.length).toBe(sigPart!.length);
    await expect(
      storage.verifyScopedDownloadToken(
        ctxUserA,
        `${payloadPart}.${sameLengthTamperedSig}`,
      ),
    ).rejects.toThrow(/STORAGE_TOKEN_FORGERY/);

    // R1 & R22: Token hand-signed with the old constant 'platform-scoped-blob-token-key-v1:<tenantId>' is rejected by both core storage and host getDocumentStorage()
    const oldSigningSecret = `platform-scoped-blob-token-key-v1:${ctxUserA.tenantId}`;
    const forgedSigWithOldKey = crypto
      .createHmac('sha256', oldSigningSecret)
      .update(payloadPart!)
      .digest('hex');
    await expect(
      storage.verifyScopedDownloadToken(
        ctxUserA,
        `${payloadPart}.${forgedSigWithOldKey}`,
      ),
    ).rejects.toThrow(/STORAGE_TOKEN_FORGERY/);

    const hostInit = await runAsTestEmployee('P-000004', () =>
      getInitializedDocGenContext('P-000004'),
    );
    const hostStored = await hostInit.storage.putObject(hostInit.ctx, {
      category: 'documents',
      objectId: 'DOC-HOST-1',
      fileName: 'host-letter.docx',
      contentType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    const hostIssued = await hostInit.storage.issueScopedDownloadToken(
      hostInit.ctx,
      {
        blobKey: hostStored.blobKey,
        fileName: 'host-letter.docx',
        documentId: 'DOC-HOST-1',
      },
      300,
    );
    const [hostPayloadPart] = hostIssued.token.split('.');
    const hostForgedSigWithOldKey = crypto
      .createHmac(
        'sha256',
        `platform-scoped-blob-token-key-v1:${hostInit.ctx.tenantId}`,
      )
      .update(hostPayloadPart!)
      .digest('hex');
    await expect(
      hostInit.storage.verifyScopedDownloadToken(
        hostInit.ctx,
        `${hostPayloadPart}.${hostForgedSigWithOldKey}`,
      ),
    ).rejects.toThrow(/STORAGE_TOKEN_FORGERY/);

    // R1 & R213: Outside test mode, resolveTenantBlobSigningKey throws when PLATFORM_BLOB_SIGNING_KEY is unset in production/live/training, and uses an ephemeral per-process key in development (dev/test only)
    const prevKey = process.env.PLATFORM_BLOB_SIGNING_KEY;
    const prevAuth = process.env.AUTH_SECRET;
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevPlatformEnv = process.env.PLATFORM_ENVIRONMENT;
    try {
      delete process.env.PLATFORM_BLOB_SIGNING_KEY;
      process.env.AUTH_SECRET = 'some-auth-secret-that-must-not-be-used';
      delete process.env.VITEST;

      // 1. NODE_ENV=development + environment 'live' throws STORAGE_CONFIG_ERROR
      (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
      process.env.PLATFORM_ENVIRONMENT = 'live';
      expect(() => resolveTenantBlobSigningKey('not-a-law-firm')).toThrow(
        /STORAGE_CONFIG_ERROR/,
      );

      // 2. NODE_ENV=development + environment 'training' throws STORAGE_CONFIG_ERROR
      process.env.PLATFORM_ENVIRONMENT = 'training';
      expect(() => resolveTenantBlobSigningKey('not-a-law-firm')).toThrow(
        /STORAGE_CONFIG_ERROR/,
      );

      // 3 & 4. NODE_ENV=development + environment 'dev' returns a 64-char hex key not derived from the test literal, and stays consistent across calls in the same process
      process.env.PLATFORM_ENVIRONMENT = 'dev';
      const testLiteralKey = crypto
        .createHmac('sha256', 'test-host-blob-signing-key-from-vault')
        .update('tenant-blob-signing:not-a-law-firm')
        .digest('hex');
      const devKey1 = resolveTenantBlobSigningKey('not-a-law-firm');
      const devKey2 = resolveTenantBlobSigningKey('not-a-law-firm');
      expect(devKey1).toMatch(/^[0-9a-f]{64}$/);
      expect(devKey1).not.toBe(testLiteralKey);
      expect(devKey2).toBe(devKey1);

      // 5. NODE_ENV=production throws STORAGE_CONFIG_ERROR
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      expect(() => resolveTenantBlobSigningKey('not-a-law-firm')).toThrow(
        /STORAGE_CONFIG_ERROR/,
      );
    } finally {
      if (prevKey === undefined) delete process.env.PLATFORM_BLOB_SIGNING_KEY;
      else process.env.PLATFORM_BLOB_SIGNING_KEY = prevKey;
      if (prevAuth === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = prevAuth;
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevPlatformEnv === undefined) delete process.env.PLATFORM_ENVIRONMENT;
      else process.env.PLATFORM_ENVIRONMENT = prevPlatformEnv;
    }

    // Verified Entra session payload is a plain object without Symbol properties (safe for React Server-to-Client component serialization)
    const signedCookie = createSignedEntraSessionCookie({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      oid: '00000000-0000-0000-0000-000000000001',
      tid: '00000000-0000-0000-0000-000000000099',
      sub: 'sub-p-000001',
      email: 'rhian.morgan@notalawfirm.example',
      displayName: 'Rhian Morgan',
      entraRoles: ['partner'],
      mappedRoles: ['partner'],
      entraGroups: [],
      mfaVerified: true,
      amr: ['pwd', 'mfa'],
      authenticatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const verifiedSession = verifySignedEntraSessionCookie(signedCookie);
    expect(verifiedSession).not.toBeNull();
    expect(isVerifiedEntraSessionPayload(verifiedSession)).toBe(true);
    expect(Object.getOwnPropertySymbols(verifiedSession!)).toHaveLength(0);

    // R22: Forged untrustedRequestTenantOverride is rejected with TENANCY_FORGERY_DETECTED
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: tenantAAdminToken,
        hostingMode: 'multi_tenant',
        environment: 'dev',
        correlationId: 'corr-forged',
        untrustedRequestTenantOverride: 'forged-other-tenant',
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('9. Enforces R6 & R11: custom tenant role config in canActorAccessMatterRecord and hasEthicalWall restriction in document generation', async () => {
    const repo = new TenantDocumentRepository();
    const storage = new LocalTenantStorageProvider({
      inMemoryOnly: true,
      tokenSigningKey: 'tenant-a-secret-signing-key-32bytes!',
    });
    const engine = new BasicMergeEngine();
    const catalogue = buildFullFieldCatalogueForTenant();

    // R6: Tenant config that removes `matter:restricted:access` from `partner`
    const partnerPermsWithoutRestricted = (
      baseTenantConfig.rbac?.roles.partner?.permissions ?? []
    ).filter((p) => p !== 'matter:restricted:access');

    const customPartnerConfig = {
      ...baseTenantConfig,
      rbac: {
        ...baseTenantConfig.rbac!,
        roles: {
          ...baseTenantConfig.rbac!.roles,
          partner: {
            ...baseTenantConfig.rbac!.roles.partner!,
            key: 'partner',
            label: 'Partner',
            isBuiltIn: true,
            permissions: partnerPermsWithoutRestricted,
          },
        },
      },
    };

    const builder = { id: 'P-ADMIN-1', tenantId: ctxA.tenantId, roles: ['admin'] };
    const unnamedPartner = { id: 'P-PARTNER-UNNAMED', tenantId: ctxA.tenantId, roles: ['partner'] };
    const namedPartner = { id: 'P-PARTNER-NAMED', tenantId: ctxA.tenantId, roles: ['partner'] };

    const docxBytes = buildValidDocxArchive({
      paragraphs: [{ text: 'Hello {{ client.name }}' }],
    });
    const created = await createOrUploadDraftTemplateVersion({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: builder,
      config: customPartnerConfig,
      input: {
        code: 'STAFF-CONFIG-TPL',
        name: 'Staff Matter Template',
        description: 'Custom RBAC config test template',
        category: 'General',
        outputDocumentType: 'letter',
        filenamePattern: '{{matter.reference}} - Staff Letter',
        availabilityRules: { sourceContexts: ['matter'] },
        fileName: 'staff-letter.docx',
        docxBytes,
        fieldMappings: {
          'client.name': {
            placeholder: 'client.name',
            sourceType: 'catalogue',
            catalogueKey: 'client.name',
            required: true,
          },
        },
      },
    });
    await submitTemplateVersionForApproval({
      ctx: ctxA,
      repo,
      catalogue,
      actor: builder,
      config: customPartnerConfig,
      versionId: created.version.id,
    });
    await approveTemplateVersion({
      ctx: ctxA,
      repo,
      actor: { id: 'P-RISK-APPROVER', tenantId: ctxA.tenantId, roles: ['risk_compliance'] },
      config: customPartnerConfig,
      versionId: created.version.id,
    });

    const staffMatterSubject = {
      id: 'M-STAFF-CFG-1',
      clientId: 'CLI-1',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-PARTNER-NAMED'],
      responsiblePartnerId: 'P-PARTNER-NAMED',
      teamMemberIds: ['P-PARTNER-NAMED'],
    };
    const resolveStaffMatter = (matterId: string) =>
      matterId === 'M-STAFF-CFG-1' ? staffMatterSubject : null;
    const cfgDocIds: string[] = [];
    const cfgBarrierFor = (viewerId: string) =>
      createViewerBarrierContextInternal({
        tenantId: ctxA.tenantId,
        viewerId,
        coveredTargetKeys: [
          toBarrierTargetKey('matter', 'M-STAFF-CFG-1'),
          toBarrierTargetKey('person', 'CLI-1'),
          toBarrierTargetKey('organisation', 'CLI-1'),
          ...cfgDocIds.map((docId) => toBarrierTargetKey('document', docId)),
        ],
      });

    // R6: Unnamed partner is refused by previewTemplateVersion and generateDocumentFromTemplate when tenant config removes matter:restricted:access from partner
    await expect(
      previewTemplateVersion({
        ctx: ctxA,
        repo,
        storage,
        engine,
        catalogue,
        actor: unnamedPartner,
        barrierContext: cfgBarrierFor(unnamedPartner.id),
        config: customPartnerConfig,
        versionId: created.version.id,
        matterAccessSubject: staffMatterSubject,
        resolutionContext: {
          tenantId: ctxA.tenantId,
          matter: { id: 'M-STAFF-CFG-1', reference: 'MAT-STAFF-1' },
          client: { id: 'CLI-1', name: 'Acme Ltd' },
        },
      }),
    ).rejects.toThrow(/DOCUMENT_RECORD_ACCESS_DENIED/);

    await expect(
      generateDocumentFromTemplate({
        ctx: ctxA,
        repo,
        storage,
        engine,
        catalogue,
        actor: unnamedPartner,
        barrierContext: cfgBarrierFor(unnamedPartner.id),
        config: customPartnerConfig,
        templateId: created.template.id,
        sourceEntityType: 'matter',
        matterAccessSubject: staffMatterSubject,
        resolutionContext: {
          tenantId: ctxA.tenantId,
          matter: { id: 'M-STAFF-CFG-1', reference: 'MAT-STAFF-1' },
          client: { id: 'CLI-1', name: 'Acme Ltd' },
        },
      }),
    ).rejects.toThrow(/DOCUMENT_RECORD_ACCESS_DENIED/);

    // Named partner on the staff matter succeeds
    const genOk = await generateDocumentFromTemplate({
      ctx: ctxA,
      repo,
      storage,
      engine,
      catalogue,
      actor: namedPartner,
      barrierContext: cfgBarrierFor(namedPartner.id),
      config: customPartnerConfig,
      templateId: created.template.id,
      sourceEntityType: 'matter',
      matterAccessSubject: staffMatterSubject,
      resolutionContext: {
        tenantId: ctxA.tenantId,
        matter: { id: 'M-STAFF-CFG-1', reference: 'MAT-STAFF-1' },
        client: { id: 'CLI-1', name: 'Acme Ltd' },
      },
    });
    expect(genOk.document).toBeDefined();
    cfgDocIds.push(genOk.document!.id);

    // Unnamed partner cannot list or delete the generated document
    expect(
      await listAccessibleDocumentsForEntity({
        ctx: ctxA,
        repo,
        actor: unnamedPartner,
        barrierContext: cfgBarrierFor(unnamedPartner.id),
        config: customPartnerConfig,
        entityType: 'matter',
        entityId: 'M-STAFF-CFG-1',
        resolveMatterSubject: resolveStaffMatter,
      }),
    ).toHaveLength(0);

    await expect(
      deleteGeneratedDocument({
        ctx: ctxA,
        repo,
        storage,
        actor: unnamedPartner,
        barrierContext: cfgBarrierFor(unnamedPartner.id),
        config: customPartnerConfig,
        documentId: genOk.document!.id,
        resolveMatterSubject: resolveStaffMatter,
      }),
    ).rejects.toThrow(/DOCUMENT_RECORD_ACCESS_DENIED/);

    // R11 / B12: toMatterAccessSubject maps hasEthicalWall: true to hasEthicalWall: true (leaving isStaffMatter: false)
    const ethicalWallSubject = toMatterAccessSubject({
      id: 'M-WALL-1',
      isStaffMatter: false,
      hasEthicalWall: true,
      restrictedAccessUserIds: ['P-PARTNER-NAMED'],
      leadFeeEarnerId: 'P-PARTNER-NAMED',
    } as never);
    expect(ethicalWallSubject?.isStaffMatter).toBe(false);
    expect(ethicalWallSubject?.hasEthicalWall).toBe(true);

    // R11: getDocumentGenerationSnapshotForUser omits a document linked to a matter with hasEthicalWall: true (even when isStaffMatter: false) for an excluded employee
    const store = loadCommittedSeedStore();
    const origWallMatter = structuredClone(
      store.matters.find((m) => m.id === 'M-000002')!,
    );
    const { ctx, repo: hostRepo } = await runAsTestEmployee('P-000001', () =>
      getInitializedDocGenContext('P-000001'),
    );
    try {
      const wallMatter = store.matters.find((m) => m.id === 'M-000002')!;
      wallMatter.isStaffMatter = false;
      wallMatter.hasEthicalWall = true;
      wallMatter.restrictedAccessUserIds = ['P-000001'];
      wallMatter.leadFeeEarnerId = 'P-000001';
      wallMatter.supervisingPartnerId = 'P-000001';
      wallMatter.responsiblePartnerId = 'P-000001';
      wallMatter.teamMemberIds = ['P-000001'];
      await getMatterRepository().putMatter(ctx, wallMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });
      const docRecord = {
        id: 'DOC-WALL-R11',
        tenantId: ctx.tenantId,
        templateId: 'TPL-1',
        templateName: 'TPL-1',
        templateVersionId: 'TPLV-1',
        templateVersionNumber: 1,
        title: 'Ethical Wall Document',
        fileName: 'wall.docx',
        documentType: 'letter',
        outputFormat: 'docx' as const,
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 10,
        fileSha256: 'abc',
        storageProvider: 'local-fs' as const,
        storageKey: 'key-wall-r11',
        primaryMatterId: 'M-000002',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-03T10:00:00.000Z',
        isDeleted: false,
      };
      await hostRepo.putDocument(ctx, docRecord);

      // P-000007 is an excluded fee earner (not on M-000002's ethical wall allow-list)
      const excludedSnap = await runAsTestEmployee('P-000007', () =>
        getDocumentGenerationSnapshotForUser('P-000007'),
      );
      if (isActionDenied(excludedSnap)) {
        throw new Error(excludedSnap.message);
      }
      expect(
        excludedSnap.documents.some((d) => d.id === 'DOC-WALL-R11'),
      ).toBe(false);

      // P-000001 (on the allow-list) sees the document
      const allowedSnap = await runAsTestEmployee('P-000001', () =>
        getDocumentGenerationSnapshotForUser('P-000001'),
      );
      if (isActionDenied(allowedSnap)) {
        throw new Error(allowedSnap.message);
      }
      expect(
        allowedSnap.documents.some((d) => d.id === 'DOC-WALL-R11'),
      ).toBe(true);
    } finally {
      await getMatterRepository().putMatter(ctx, origWallMatter, {
        expectedRowVersion: null,
      });
    }
  });

  it('10. Enforces R16, R19, R22, R51 & R78: schema validation on updateDocumentGenerationConfigService, UNAUTHENTICATED on unknown userId, and download route soft-delete & auth checks', async () => {
    const store = loadCommittedSeedStore();
    const origStaffMatter = structuredClone(
      store.matters.find((m) => m.id === 'M-000002')!,
    );
    const initCtx = await runAsTestEmployee('P-000001', () => getInitializedDocGenContext('P-000001'));
    try {
      await expect(
        getDocumentGenerationSnapshotForUser('NON-EXISTENT-USER'),
      ).rejects.toThrow(/UNAUTHENTICATED/);

      const beforeInvalidSave = await initCtx.repo.getDocumentGenerationTenantConfig(initCtx.ctx);
      await expect(
        runAsTestEmployee('P-000004', () =>
          updateDocumentGenerationConfigService(
            {
              customDocumentTypes: [
                { key: '', label: 'Invalid' },
              ],
            },
            'P-000004',
          ),
        ),
      ).rejects.toThrow(ZodError);
      // R16: Stored PostgreSQL settings remain unchanged when validation rejects the update
      expect(await initCtx.repo.getDocumentGenerationTenantConfig(initCtx.ctx)).toEqual(beforeInvalidSave);

      await expect(
        runAsTestEmployee('P-000004', () =>
          updateDocumentGenerationConfigService(
            {
              storageProvider: 'invalid-provider' as never,
            },
            'P-000004',
          ),
        ),
      ).rejects.toThrow(ZodError);
      expect(await initCtx.repo.getDocumentGenerationTenantConfig(initCtx.ctx)).toEqual(beforeInvalidSave);

      // R22: Excluded user calling GET /api/matters/[id]/documents route handler on a staff matter gets access_denied and empty locations
      const staffMatter = store.matters.find((m) => m.id === 'M-000002')!;
      staffMatter.isStaffMatter = true;
      staffMatter.restrictedAccessUserIds = ['P-000001'];
      await getMatterRepository().putMatter(initCtx.ctx, staffMatter, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });
      setTestEntraSessionOverride({
        sub: 'P-000007',
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-0000-0000-000000000007',
        tid: '11111111-2222-3333-4444-555555555555',
        displayName: 'Excluded Solicitor',
        email: 'excluded@notalawfirm.example',
        personId: 'P-000007',
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      try {
        const staffRouteReq = new NextRequest(
          'http://localhost:3000/api/matters/M-000002/documents',
          { method: 'GET' },
        );
        const staffRouteResp = await getMatterDocumentsRoute(staffRouteReq, {
          params: Promise.resolve({ id: 'M-000002' }),
        });
        const staffRouteBody = (await staffRouteResp.json()) as {
          errorCode?: string;
          locations?: unknown[];
        };
        expect(staffRouteBody.errorCode).toBe('access_denied');
        expect(staffRouteBody.locations).toEqual([]);
      } finally {
        setTestEntraSessionOverride(undefined);
      }

      // R78: GET /api/documents/download rejects a valid token for a soft-deleted document (404) and a token without documentId (404)
      const {
        ctx,
        repo: hostRepo,
        storage: hostStorage,
      } = await runAsTestEmployee('P-000001', () =>
        getInitializedDocGenContext('P-000001'),
      );

      const storedBlob = await hostStorage.putObject(ctx, {
        category: 'documents',
        objectId: 'DOC-SOFT-DEL-78',
        fileName: 'deleted-doc.docx',
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: new Uint8Array([10, 20, 30]),
      });

      const deletedDoc = {
        id: 'DOC-SOFT-DEL-78',
        tenantId: ctx.tenantId,
        templateId: 'TPL-1',
        templateCode: 'TPL-1',
        templateVersionId: 'TPLV-1',
        templateVersionNumber: 1,
        title: 'Deleted Document',
        fileName: 'deleted-doc.docx',
        documentType: 'letter',
        templateName: 'TPL-1',
        outputFormat: 'docx' as const,
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 3,
        fileSha256: storedBlob.sha256,
        storageProvider: 'local-fs' as const,
        storageKey: storedBlob.blobKey,
        primaryMatterId: 'M-000001',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-03T10:00:00.000Z',
        isDeleted: true,
        deletedAt: '2026-11-03T11:00:00.000Z',
        deletedByUserId: 'P-000001',
      };
      await hostRepo.putDocument(ctx, deletedDoc);

      const tokenForDeleted = await hostStorage.issueScopedDownloadToken(
        ctx,
        {
          blobKey: storedBlob.blobKey,
          fileName: 'deleted-doc.docx',
          documentId: 'DOC-SOFT-DEL-78',
        },
        300,
      );
      setTestEntraSessionOverride({
        sub: 'P-000001',
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-0000-0000-000000000001',
        tid: '11111111-2222-3333-4444-555555555555',
        displayName: 'Admin User',
        email: 'admin@notalawfirm.example',
        personId: 'P-000001',
        entraRoles: ['admin'],
        mappedRoles: ['admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      try {
        const delDlResp = await getDocumentDownloadRoute(
          new NextRequest(
            `http://localhost:3000/api/documents/download?token=${encodeURIComponent(tokenForDeleted.token)}`,
          ),
        );
        expect(delDlResp.status).toBe(404);

        const tokenWithoutDocId = await hostStorage.issueScopedDownloadToken(
          ctx,
          {
            blobKey: storedBlob.blobKey,
            fileName: 'deleted-doc.docx',
          },
          300,
        );
        const noDocIdResp = await getDocumentDownloadRoute(
          new NextRequest(
            `http://localhost:3000/api/documents/download?token=${encodeURIComponent(tokenWithoutDocId.token)}`,
          ),
        );
        expect(noDocIdResp.status).toBe(404);
      } finally {
        setTestEntraSessionOverride(undefined);
      }

      // R51: Calling GET /api/documents/download with no session returns 401
      setTestEntraSessionOverride(null);
      try {
        const unauthDlResp = await getDocumentDownloadRoute(
          new NextRequest(
            `http://localhost:3000/api/documents/download?token=${encodeURIComponent(tokenForDeleted.token)}`,
          ),
        );
        expect(unauthDlResp.status).toBe(401);
      } finally {
        setTestEntraSessionOverride(undefined);
      }
    } finally {
      await getMatterRepository().putMatter(initCtx.ctx, origStaffMatter, {
        expectedRowVersion: null,
      });
    }
  });

  it('11. B16 #1: Admin (P-000001) without MFA saving approval.requireApproval rejects with MFA_REQUIRED and writes nothing', async () => {
    const noMfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000001',
      noMfaAdminSession,
    );
    const beforeOverride = await repo.getDocumentGenerationTenantConfig(ctx);
    const auditRepo = new TenantAuditRepository();
    const beforeAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );

    await expect(
      updateDocumentGenerationConfigService(
        {
          approval: {
            requireApproval: false,
            allowSelfApproval: false,
          },
        },
        'P-000001',
        noMfaAdminSession,
      ),
    ).rejects.toThrow(/MFA_REQUIRED/);

    expect(await repo.getDocumentGenerationTenantConfig(ctx)).toEqual(
      beforeOverride,
    );
    const afterAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );
    expect(afterAudits).toHaveLength(beforeAudits.length);
  });

  it('12. B16 #2: Admin (P-000001) without MFA saving permissions.roleDefaults rejects with MFA_REQUIRED and stores nothing', async () => {
    const noMfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000001',
      noMfaAdminSession,
    );
    const beforeOverride = await repo.getDocumentGenerationTenantConfig(ctx);
    const auditRepo = new TenantAuditRepository();
    const beforeAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );

    await expect(
      updateDocumentGenerationConfigService(
        {
          permissions: {
            roleDefaults: buildFullRoleDefaults(),
          },
        },
        'P-000001',
        noMfaAdminSession,
      ),
    ).rejects.toThrow(/MFA_REQUIRED/);

    expect(await repo.getDocumentGenerationTenantConfig(ctx)).toEqual(
      beforeOverride,
    );
    const afterAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );
    expect(afterAudits).toHaveLength(beforeAudits.length);
  });

  it('13. B16 #3: Admin (P-000001) without MFA making an ordinary settings change (maxTemplateSizeMb) rejects with MFA_REQUIRED', async () => {
    const noMfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000001',
      noMfaAdminSession,
    );
    const beforeOverride = await repo.getDocumentGenerationTenantConfig(ctx);
    const auditRepo = new TenantAuditRepository();
    const beforeAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );

    await expect(
      updateDocumentGenerationConfigService(
        { maxTemplateSizeMb: 15 },
        'P-000001',
        noMfaAdminSession,
      ),
    ).rejects.toThrow(/MFA_REQUIRED/);

    expect(await repo.getDocumentGenerationTenantConfig(ctx)).toEqual(
      beforeOverride,
    );
    const afterAudits = await auditRepo.listAuditEntriesForRecord(
      ctx,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );
    expect(afterAudits).toHaveLength(beforeAudits.length);
  });

  it('14. B16 #4: Admin (P-000001) with MFA succeeds on approval, permissions, and ordinary changes and restores the original override', async () => {
    const mfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000001',
      mfaAdminSession,
    );
    const originalDocGenOverride = await repo.getDocumentGenerationTenantConfig(
      ctx,
    );
    const fullRoleDefaults = buildFullRoleDefaults();

    try {
      const savedApproval = await updateDocumentGenerationConfigService(
        {
          approval: {
            requireApproval: false,
            allowSelfApproval: false,
          },
        },
        'P-000001',
        mfaAdminSession,
      );
      expect(savedApproval.approval.requireApproval).toBe(false);
      expect(
        (await repo.getDocumentGenerationTenantConfig(ctx))?.approval
          ?.requireApproval,
      ).toBe(false);

      const savedPerms = await updateDocumentGenerationConfigService(
        {
          permissions: {
            roleDefaults: fullRoleDefaults,
          },
        },
        'P-000001',
        mfaAdminSession,
      );
      expect(savedPerms.permissions?.roleDefaults).toEqual(fullRoleDefaults);
      expect(
        (await repo.getDocumentGenerationTenantConfig(ctx))?.permissions
          ?.roleDefaults,
      ).toEqual(fullRoleDefaults);

      const savedOrdinary = await updateDocumentGenerationConfigService(
        { maxTemplateSizeMb: 15 },
        'P-000001',
        mfaAdminSession,
      );
      expect(savedOrdinary.maxTemplateSizeMb).toBe(15);
      expect(
        (await repo.getDocumentGenerationTenantConfig(ctx))?.maxTemplateSizeMb,
      ).toBe(15);
    } finally {
      await repo.putDocumentGenerationTenantConfig(
        ctx,
        originalDocGenOverride,
        'P-000001',
      );
    }
  });

  it('15. B16 #5: User with document_template:build only and MFA can save ordinary settings but rejects permissions changes with DOCUMENT_PERMISSION_DENIED', async () => {
    const mfaAdminSession = buildSignedTestSession({
      personId: 'P-000004',
      tenantId: 'not-a-law-firm',
      roles: ['admin'],
      mfaVerified: true,
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000004',
      mfaAdminSession,
    );
    const partyRepo = getPartyRepository();
    const origP2 = await partyRepo.getPersonById<Person>(ctx, 'P-000002');
    expect(origP2).not.toBeNull();
    const originalDocGenOverride = await repo.getDocumentGenerationTenantConfig(
      ctx,
    );

    try {
      await partyRepo.putPerson(ctx, {
        ...origP2!,
        roles: ['fee_earner'],
        permissionOverrides: {
          grant: ['document_template:build'],
          revoke: [],
        },
      });

      const builderSession = buildSignedTestSession({
        personId: 'P-000002',
        tenantId: 'not-a-law-firm',
        roles: ['fee_earner'],
        mfaVerified: true,
        displayName: `${origP2!.firstName} ${origP2!.surname}`,
        email: 'dafydd.evans@notalawfirm.example',
      });

      const ordinarySaved = await updateDocumentGenerationConfigService(
        { maxTemplateSizeMb: 14 },
        'P-000002',
        builderSession,
      );
      expect(ordinarySaved.maxTemplateSizeMb).toBe(14);

      await expect(
        updateDocumentGenerationConfigService(
          {
            permissions: {
              roleDefaults: buildFullRoleDefaults(),
            },
          },
          'P-000002',
          builderSession,
        ),
      ).rejects.toThrow(/DOCUMENT_PERMISSION_DENIED/);

      await expect(
        updateDocumentGenerationConfigService(
          {
            approval: {
              requireApproval: false,
              allowSelfApproval: false,
            },
          },
          'P-000002',
          builderSession,
        ),
      ).rejects.toThrow(/DOCUMENT_PERMISSION_DENIED/);
    } finally {
      if (origP2) {
        await partyRepo.putPerson(ctx, origP2);
      }
      await repo.putDocumentGenerationTenantConfig(
        ctx,
        originalDocGenOverride,
        'P-000004',
      );
    }
  });

  it('16. B16 #6 (Rule 9): enforces two-tenant isolation across tenant-alpha and tenant-bravo and rejects forged tenant claims', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });

    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Alpha Admin',
        email: 'alpha.admin@alpha.example',
        tenantId: tenantAlpha,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-b16-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Bravo Admin',
        email: 'bravo.admin@bravo.example',
        tenantId: tenantBravo,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-b16-bravo',
    });

    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const rawBase = getActiveTenantRawBaseConfig();
    const alphaRaw = {
      ...structuredClone(rawBase),
      tenantId: tenantAlpha,
      displayName: 'Tenant Alpha LLP',
    };
    const bravoRaw = {
      ...structuredClone(rawBase),
      tenantId: tenantBravo,
      displayName: 'Tenant Bravo LLP',
    };

    const alphaValidated = loadAndValidateTenantConfig(
      alphaRaw,
      {},
      'test',
      'multi_tenant',
    );
    const bravoValidated = loadAndValidateTenantConfig(
      bravoRaw,
      {},
      'test',
      'multi_tenant',
    );

    const alphaSeed = createSeedStore();
    const bravoSeed = createSeedStore();
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: alphaValidated,
      store: alphaSeed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: bravoValidated,
      store: bravoSeed,
      clearFirst: true,
    });

    const docRepo = new TenantDocumentRepository();
    const auditRepo = new TenantAuditRepository();
    const origAlphaOverride: Partial<DocumentGenerationConfig> | null =
      await docRepo.getDocumentGenerationTenantConfig(ctxAlpha);
    const origBravoOverride: Partial<DocumentGenerationConfig> | null =
      await docRepo.getDocumentGenerationTenantConfig(ctxBravo);
    const origBravoAudits = await auditRepo.listAuditEntriesForRecord(
      ctxBravo,
      'matter',
      'FIRM-DOCGEN-CONFIG',
    );

    try {
      setActiveTenantConfigForTesting(alphaRaw);
      const alphaAdminSession = buildSignedTestSession({
        personId: 'P-000001',
        tenantId: tenantAlpha,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
        email: 'admin@alpha.example',
      });

      const savedAlpha = await updateDocumentGenerationConfigService(
        {
          maxTemplateSizeMb: 22,
          defaultOutputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      );
      expect(savedAlpha.maxTemplateSizeMb).toBe(22);
      expect(savedAlpha.defaultOutputFormat).toBe('pdf');

      const storedAlpha = await docRepo.getDocumentGenerationTenantConfig(
        ctxAlpha,
      );
      expect(storedAlpha?.maxTemplateSizeMb).toBe(22);
      expect(storedAlpha?.defaultOutputFormat).toBe('pdf');
      expect(await docRepo.getDocumentGenerationTenantConfig(ctxBravo)).toEqual(
        origBravoOverride,
      );
      expect(
        await auditRepo.listAuditEntriesForRecord(
          ctxBravo,
          'matter',
          'FIRM-DOCGEN-CONFIG',
        ),
      ).toHaveLength(origBravoAudits.length);

      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'P-000001',
            name: 'Forged Actor',
            email: 'forged@alpha.example',
            tenantId: tenantAlpha,
            roles: ['admin'],
            mfaVerified: true,
          },
          untrustedRequestTenantOverride: tenantBravo,
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'corr-b16-forged-override',
        }),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);

      const bravoAdminSession = buildSignedTestSession({
        personId: 'P-000001',
        tenantId: tenantBravo,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
        email: 'admin@bravo.example',
      });
      await expect(
        updateDocumentGenerationConfigService(
          { maxTemplateSizeMb: 18 },
          'P-000001',
          bravoAdminSession,
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);

      await expect(
        updateDocumentGenerationConfigService(
          { maxTemplateSizeMb: 18 },
          'P-000004',
          alphaAdminSession,
        ),
      ).rejects.toThrow(/TENANCY_ACTOR_MISMATCH/);

      const forgedCtx = Object.freeze({
        ...ctxAlpha,
        tenantId: tenantBravo,
      }) as TenantContext;
      await expect(
        docRepo.getDocumentGenerationTenantConfig(forgedCtx),
      ).rejects.toThrow();
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        origAlphaOverride,
        'P-000001',
      );
      await docRepo.putDocumentGenerationTenantConfig(
        ctxBravo,
        origBravoOverride,
        'P-000001',
      );
    }
  }, 30_000);

  it('17. B16 #7: server action updateDocumentGenerationConfigAction without MFA rejects with MFA_REQUIRED and leaves stored config unchanged', async () => {
    const mfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });
    const { ctx, repo } = await getInitializedDocGenContext(
      'P-000001',
      mfaAdminSession,
    );
    const originalDocGenOverride = await repo.getDocumentGenerationTenantConfig(
      ctx,
    );
    const noMfaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: 'not-a-law-firm',
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
      displayName: 'Rhian Morgan',
      email: 'rhian.morgan@notalawfirm.example',
    });

    try {
      setTestEntraSessionOverride(noMfaAdminSession);
      await expect(
        updateDocumentGenerationConfigAction({ maxTemplateSizeMb: 19 }),
      ).rejects.toThrow(/MFA_REQUIRED/);

      expect(await repo.getDocumentGenerationTenantConfig(ctx)).toEqual(
        originalDocGenOverride,
      );
    } finally {
      setTestEntraSessionOverride(undefined);
      await repo.putDocumentGenerationTenantConfig(
        ctx,
        originalDocGenOverride,
        'P-000001',
      );
    }
  });

  it('18. R640: effective tenant config storageProvider DB override mismatching PLATFORM_DOCUMENT_STORAGE_PROVIDER or using unimplemented sharepoint/azure-blob fails closed at document generation time for only the affected tenant', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });

    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Alpha Admin',
        email: 'alpha.admin@alpha.example',
        tenantId: tenantAlpha,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r640-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Bravo Admin',
        email: 'bravo.admin@bravo.example',
        tenantId: tenantBravo,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r640-bravo',
    });

    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const rawBase = getActiveTenantRawBaseConfig();
    const alphaRaw = {
      ...structuredClone(rawBase),
      tenantId: tenantAlpha,
      displayName: 'Tenant Alpha LLP',
    };
    const bravoRaw = {
      ...structuredClone(rawBase),
      tenantId: tenantBravo,
      displayName: 'Tenant Bravo LLP',
    };

    const alphaValidated = loadAndValidateTenantConfig(
      alphaRaw,
      {},
      'test',
      'multi_tenant',
    );
    const bravoValidated = loadAndValidateTenantConfig(
      bravoRaw,
      {},
      'test',
      'multi_tenant',
    );

    const alphaSeed = createSeedStore();
    const bravoSeed = createSeedStore();
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: alphaValidated,
      store: alphaSeed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: bravoValidated,
      store: bravoSeed,
      clearFirst: true,
    });

    const docRepo = new TenantDocumentRepository();
    const origAlphaOverride = await docRepo.getDocumentGenerationTenantConfig(
      ctxAlpha,
    );
    const origBravoOverride = await docRepo.getDocumentGenerationTenantConfig(
      ctxBravo,
    );

    const alphaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: tenantAlpha,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
      email: 'admin@alpha.example',
    });
    const bravoAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: tenantBravo,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
      email: 'admin@bravo.example',
    });

    try {
      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        {
          ...alphaValidated.documentGeneration,
          storageProvider: 'sharepoint',
        },
        'P-000001',
      );
      await docRepo.putDocumentGenerationTenantConfig(
        ctxBravo,
        {
          ...bravoValidated.documentGeneration,
          storageProvider: 'local-fs',
        },
        'P-000001',
      );

      setActiveTenantConfigForTesting(alphaRaw);
      vi.stubEnv('PLATFORM_DOCUMENT_STORAGE_PROVIDER', 'local-fs');

      await expect(
        getInitializedDocGenContext('P-000001', alphaAdminSession),
      ).rejects.toThrow(/STORAGE_PROVIDER_MISMATCH/);
      await expect(
        getDocumentGenerationSnapshotForUser('P-000001', alphaAdminSession),
      ).rejects.toThrow(/STORAGE_PROVIDER_MISMATCH/);
      await expect(
        generateDocumentService(
          {
            templateId: 'missing',
            sourceEntityType: 'matter',
            matterId: 'M-000001',
          },
          'P-000001',
          alphaAdminSession,
        ),
      ).rejects.toThrow(/STORAGE_PROVIDER_MISMATCH/);

      // Tenant Bravo remains unaffected on 'local-fs'
      setActiveTenantConfigForTesting(bravoRaw);
      const bravoCtx = await getInitializedDocGenContext(
        'P-000001',
        bravoAdminSession,
      );
      expect(bravoCtx.config.tenantId).toBe(tenantBravo);
      expect(bravoCtx.config.documentGeneration.storageProvider).toBe(
        'local-fs',
      );

      // Even without PLATFORM_DOCUMENT_STORAGE_PROVIDER env set, unimplemented DB overrides fail closed (never falling back to local-fs)
      setActiveTenantConfigForTesting(alphaRaw);
      vi.stubEnv('PLATFORM_DOCUMENT_STORAGE_PROVIDER', '');
      await expect(
        getInitializedDocGenContext('P-000001', alphaAdminSession),
      ).rejects.toThrow(/STORAGE_PROVIDER_NOT_SUPPORTED/);
      expect(() =>
        createDocumentStorageProvider(
          'sharepoint',
          'test-signing-key-at-least-16-chars',
        ),
      ).toThrow(/STORAGE_PROVIDER_NOT_SUPPORTED/);

      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        {
          ...alphaValidated.documentGeneration,
          storageProvider: 'azure-blob',
        },
        'P-000001',
      );
      await expect(
        getInitializedDocGenContext('P-000001', alphaAdminSession),
      ).rejects.toThrow(/AZURE_BLOB_STORAGE_NOT_IMPLEMENTED/);
    } finally {
      vi.unstubAllEnvs();
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        origAlphaOverride,
        'P-000001',
      );
      await docRepo.putDocumentGenerationTenantConfig(
        ctxBravo,
        origBravoOverride,
        'P-000001',
      );
    }
  }, 30_000);

  it('19. S1-10: previewTemplateService and generateDocumentService route container PDF rendering over DOC_CONVERTER_URL and enforce builtin vs fail fallback modes', async () => {
    const tenantAlpha = 'tenant-alpha';

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId: tenantAlpha, environment: 'test' }],
    });

    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Alpha Admin',
        email: 'alpha.admin@alpha.example',
        tenantId: tenantAlpha,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-s110-service',
    });

    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);

    const rawBase = getActiveTenantRawBaseConfig();
    const alphaRaw = {
      ...structuredClone(rawBase),
      tenantId: tenantAlpha,
      displayName: 'Tenant Alpha LLP',
    };
    const alphaValidated = loadAndValidateTenantConfig(
      alphaRaw,
      {},
      'test',
      'multi_tenant',
    );
    const alphaSeed = createSeedStore();
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: alphaValidated,
      store: alphaSeed,
      clearFirst: true,
    });

    const docRepo = new TenantDocumentRepository();
    const origAlphaOverride = await docRepo.getDocumentGenerationTenantConfig(
      ctxAlpha,
    );
    const alphaAdminSession = buildSignedTestSession({
      personId: 'P-000001',
      tenantId: tenantAlpha,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
      email: 'admin@alpha.example',
    });

    const seenConverterTenantIds: Array<string | string[] | undefined> = [];
    let serverMode: 'ok' | 'busy_503' | 'error_500' = 'ok';
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/convert' && req.method === 'POST') {
          seenConverterTenantIds.push(req.headers['x-tenant-id']);
          if (serverMode === 'busy_503') {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Retry-After', '0');
            res.end(JSON.stringify({ errorCode: 'PDF_CONVERTER_BUSY' }));
            return;
          }
          if (serverMode === 'error_500') {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ errorCode: 'PDF_CONVERTER_HTTP_ERROR' }));
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/pdf');
          res.end(
            Buffer.from('%PDF-1.7\n%S110-CONTAINER-PDF\n%%EOF\n', 'latin1'),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const fakeConverterUrl = `http://127.0.0.1:${addr.port}`;

    try {
      setActiveTenantConfigForTesting(alphaRaw);
      vi.stubEnv('PLATFORM_DOCUMENT_STORAGE_PROVIDER', 'local-fs');
      vi.stubEnv('DOC_CONVERTER_URL', fakeConverterUrl);

      const { storage: alphaStorage } = await getInitializedDocGenContext(
        'P-000001',
        alphaAdminSession,
      );
      const docxBytes = buildValidDocxArchive({
        paragraphs: [
          { text: 'Dear {{ client.name }}, reference {{ matter.reference }}.' },
        ],
      });
      const autoApproveCfg = {
        ...alphaValidated,
        documentGeneration: {
          ...alphaValidated.documentGeneration,
          approval: { requireApproval: false, allowSelfApproval: true },
        },
      };
      const actor = {
        id: 'P-000001',
        tenantId: tenantAlpha,
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      };
      const created = await createOrUploadDraftTemplateVersion({
        ctx: ctxAlpha,
        repo: docRepo,
        storage: alphaStorage,
        engine: new BasicMergeEngine(),
        catalogue: buildFullFieldCatalogueForTenant(),
        actor,
        config: autoApproveCfg,
        input: {
          code: `S110-CTR-${Date.now()}`,
          name: 'S1-10 Container Letter',
          description: 'S1-10 HTTP converter integration test template',
          category: 'Correspondence',
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}} - S110 Letter',
          availabilityRules: { sourceContexts: ['matter', 'client'] },
          fileName: 's110.docx',
          docxBytes,
          promptedFields: [],
          fieldMappings: {
            'matter.reference': {
              placeholder: 'matter.reference',
              sourceType: 'catalogue',
              catalogueKey: 'matter.reference',
              required: true,
            },
            'client.name': {
              placeholder: 'client.name',
              sourceType: 'catalogue',
              catalogueKey: 'client.name',
              required: true,
            },
          },
        },
      });
      await submitTemplateVersionForApproval({
        ctx: ctxAlpha,
        repo: docRepo,
        catalogue: buildFullFieldCatalogueForTenant(),
        actor,
        config: autoApproveCfg,
        versionId: created.version.id,
      });

      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        {
          ...alphaValidated.documentGeneration,
          pdfConverter: 'container',
          pdfConverterFallback: 'builtin',
        },
        'P-000001',
      );

      const previewRes = await previewTemplateService(
        {
          versionId: created.version.id,
          matterId: 'M-000001',
          outputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      );
      expect(
        Buffer.from(previewRes.fileBase64, 'base64').toString('latin1'),
      ).toContain('S110-CONTAINER-PDF');

      const genRes = await generateDocumentService(
        {
          templateId: created.template.id,
          sourceEntityType: 'matter',
          matterId: 'M-000001',
          outputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      );
      expect(genRes.status).toBe('generated');
      expect(
        Buffer.from(genRes.fileBase64 ?? '', 'base64').toString('latin1'),
      ).toContain('S110-CONTAINER-PDF');
      expect(seenConverterTenantIds).toEqual([tenantAlpha, tenantAlpha]);

      // Unreachable URL + fallback:'builtin' logs structured warning and renders %PDF-1.4
      vi.stubEnv('DOC_CONVERTER_URL', 'http://127.0.0.1:1');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fallbackGen = await generateDocumentService(
        {
          templateId: created.template.id,
          sourceEntityType: 'matter',
          matterId: 'M-000001',
          outputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      );
      expect(fallbackGen.status).toBe('generated');
      expect(
        Buffer.from(fallbackGen.fileBase64 ?? '', 'base64')
          .toString('latin1')
          .startsWith('%PDF-1.4'),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0] ?? '').includes(
            'document_generation.pdf_converter_fallback',
          ),
        ),
      ).toBe(true);
      warnSpy.mockRestore();

      // fallback:'fail' refuses silently falling back when DOC_CONVERTER_URL is unreachable
      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        {
          ...alphaValidated.documentGeneration,
          pdfConverter: 'container',
          pdfConverterFallback: 'fail',
        },
        'P-000001',
      );
      await expect(
        previewTemplateService(
          {
            versionId: created.version.id,
            matterId: 'M-000001',
            outputFormat: 'pdf',
          },
          'P-000001',
          alphaAdminSession,
        ),
      ).rejects.toMatchObject({ code: 'PDF_CONVERTER_UNREACHABLE' });

      // R688: generateDocumentService catches PdfConverterError in fail mode, returns typed converter_busy / converter_failed, and leaves zero partial rows
      vi.stubEnv('DOC_CONVERTER_URL', fakeConverterUrl);
      const countDocGenTables = async () => {
        const direct = await createDirectMigrationClient({ ctx: ctxAlpha });
        try {
          const [docs, links, events, daily] = await Promise.all([
            direct.query<{ c: string }>(
              `SELECT count(*)::text AS c FROM public.documents WHERE tenant_id = $1`,
              [tenantAlpha],
            ),
            direct.query<{ c: string }>(
              `SELECT count(*)::text AS c FROM public.document_links WHERE tenant_id = $1`,
              [tenantAlpha],
            ),
            direct.query<{ c: string }>(
              `SELECT count(*)::text AS c FROM public.template_usage_events WHERE tenant_id = $1`,
              [tenantAlpha],
            ),
            direct.query<{ c: string }>(
              `SELECT count(*)::text AS c FROM public.template_usage_daily_summaries WHERE tenant_id = $1`,
              [tenantAlpha],
            ),
          ]);
          return {
            documents: Number(docs.rows[0]?.c ?? 0),
            documentLinks: Number(links.rows[0]?.c ?? 0),
            usageEvents: Number(events.rows[0]?.c ?? 0),
            usageDaily: Number(daily.rows[0]?.c ?? 0),
          };
        } finally {
          await direct.end();
        }
      };

      const countsBefore = await countDocGenTables();
      serverMode = 'busy_503';
      const busyGenRes = (await generateDocumentService(
        {
          templateId: created.template.id,
          sourceEntityType: 'matter',
          matterId: 'M-000001',
          outputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      )) as unknown as {
        status: string;
        errorCode?: string;
        message?: string;
        document?: unknown;
      };
      expect(busyGenRes).toMatchObject({
        status: 'converter_busy',
        errorCode: 'PDF_CONVERTER_BUSY',
        message: 'The PDF converter is busy. Please try again in a moment.',
      });
      expect(busyGenRes.document).toBeUndefined();
      expect(await countDocGenTables()).toEqual(countsBefore);

      serverMode = 'error_500';
      const failedGenRes = (await generateDocumentService(
        {
          templateId: created.template.id,
          sourceEntityType: 'matter',
          matterId: 'M-000001',
          outputFormat: 'pdf',
        },
        'P-000001',
        alphaAdminSession,
      )) as unknown as {
        status: string;
        errorCode?: string;
        message?: string;
        document?: unknown;
      };
      expect(failedGenRes.status).toBe('converter_failed');
      expect(failedGenRes.errorCode).toBe('PDF_CONVERTER_HTTP_ERROR');
      expect(typeof failedGenRes.message).toBe('string');
      expect(failedGenRes.message!.length).toBeGreaterThan(0);
      expect(failedGenRes.message).not.toContain('127.0.0.1');
      expect(failedGenRes.document).toBeUndefined();
      expect(await countDocGenTables()).toEqual(countsBefore);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      await docRepo.putDocumentGenerationTenantConfig(
        ctxAlpha,
        origAlphaOverride,
        'P-000001',
      );
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('S1-09a (ADR 0044) Cases A-D (#19 & #26): getDocumentGenerationSnapshotForUser, downloadGeneratedDocumentService, and GET /api/documents/download enforce active barriers and HR staff matters', async () => {
    const { ctx, repo: hostRepo, storage: hostStorage } = await runAsTestEmployee(
      'P-000001',
      () => getInitializedDocGenContext('P-000001'),
    );
    const matterRepo = getMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    await barrierRepo.clearTenantData(ctx);

    const store = loadCommittedSeedStore();
    const origM1 =
      (await matterRepo.getMatterById(ctx, 'M-000001', { includeRestricted: true })) ??
      structuredClone(store.matters.find((m) => m.id === 'M-000001')!);
    const origM2 =
      (await matterRepo.getMatterById(ctx, 'M-000002', { includeRestricted: true })) ??
      structuredClone(store.matters.find((m) => m.id === 'M-000002')!);

    try {
      const m1Base = structuredClone(store.matters.find((m) => m.id === 'M-000001')!);
      m1Base.isStaffMatter = false;
      m1Base.hasEthicalWall = false;
      m1Base.responsiblePartnerId = 'P-000001';
      m1Base.supervisingPartnerId = 'P-000006';
      m1Base.leadFeeEarnerId = 'P-000006';
      m1Base.teamMemberIds = ['P-000001', 'P-000006'];
      m1Base.restrictedAccessUserIds = [];
      await matterRepo.putMatter(ctx, m1Base, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: [],
      });

      const m2Base = structuredClone(store.matters.find((m) => m.id === 'M-000002')!);
      m2Base.isStaffMatter = true;
      m2Base.hasEthicalWall = false;
      m2Base.responsiblePartnerId = 'P-000001';
      m2Base.supervisingPartnerId = 'P-000001';
      m2Base.leadFeeEarnerId = 'P-000001';
      m2Base.teamMemberIds = ['P-000001'];
      m2Base.restrictedAccessUserIds = ['P-000001'];
      await matterRepo.putMatter(ctx, m2Base, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });

      // Overlapping B1 (allow P1, P2) + B2 (allow P1, deny P2) on M-000001
      await barrierRepo.withTenantTransaction(ctx, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'DocGen Barrier B1',
          reason: 'Allow P1 and P2 on M-000001',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000003',
          targets: [{ targetType: 'matter', targetId: 'M-000001' }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'DocGen Barrier B2',
          reason: 'Deny P2 while preserving P1',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000003',
          targets: [{ targetType: 'matter', targetId: 'M-000001' }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      });

      const barrierDocId = 'DOC-S109A-BARRIER-AD';
      const staffDocId = 'DOC-S109A-STAFF-AD';
      const blobBarrier = await hostStorage.putObject(ctx, {
        category: 'documents',
        objectId: barrierDocId,
        fileName: 'barrier-letter.docx',
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: new Uint8Array([80, 75, 3, 4, 1, 2]),
      });
      const blobStaff = await hostStorage.putObject(ctx, {
        category: 'documents',
        objectId: staffDocId,
        fileName: 'staff-letter.docx',
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: new Uint8Array([80, 75, 3, 4, 5, 6]),
      });

      await hostRepo.putDocument(ctx, {
        id: barrierDocId,
        tenantId: ctx.tenantId,
        templateId: 'TPL-S109A',
        templateVersionId: 'TPLV-S109A',
        templateVersionNumber: 1,
        title: 'Barriered Matter Document',
        fileName: 'barrier-letter.docx',
        documentType: 'letter',
        templateName: 'TPL-S109A',
        outputFormat: 'docx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 6,
        fileSha256: blobBarrier.sha256,
        storageProvider: 'local-fs',
        storageKey: blobBarrier.blobKey,
        primaryMatterId: 'M-000001',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-29T10:00:00.000Z',
        isDeleted: false,
      });
      await hostRepo.putDocument(ctx, {
        id: staffDocId,
        tenantId: ctx.tenantId,
        templateId: 'TPL-S109A',
        templateVersionId: 'TPLV-S109A',
        templateVersionNumber: 1,
        title: 'HR Staff Matter Document',
        fileName: 'staff-letter.docx',
        documentType: 'letter',
        templateName: 'TPL-S109A',
        outputFormat: 'docx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 6,
        fileSha256: blobStaff.sha256,
        storageProvider: 'local-fs',
        storageKey: blobStaff.blobKey,
        primaryMatterId: 'M-000002',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-29T10:05:00.000Z',
        isDeleted: false,
      });

      const issueTokenForActor = async (
        personId: string,
        rolesOverride: string[],
        docId: string,
        blobKey: string,
        fileName: string,
      ) => {
        const scope = buildTestSessionScopeForEmployee(personId, { rolesOverride })!;
        setTestEntraSessionOverride(scope.verifiedSession);
        try {
          const actorInit = await getInitializedDocGenContext(personId, scope.verifiedSession);
          const issued = await actorInit.storage.issueScopedDownloadToken(
            actorInit.ctx,
            { documentId: docId, blobKey, fileName },
            300,
          );
          return { token: issued.token, session: scope.verifiedSession };
        } finally {
          setTestEntraSessionOverride(undefined);
        }
      };

      const callDownloadRouteWithToken = async (
        session: NonNullable<ReturnType<typeof buildTestSessionScopeForEmployee>>['verifiedSession'],
        token: string,
      ) => {
        setTestEntraSessionOverride(session);
        try {
          return await getDocumentDownloadRoute(
            new NextRequest(
              `http://localhost:3000/api/documents/download?token=${encodeURIComponent(token)}`,
            ),
          );
        } finally {
          setTestEntraSessionOverride(undefined);
        }
      };

      // Pre-mint valid scoped download tokens for all actors on both docs
      const barrierTokP1 = await issueTokenForActor(
        'P-000001',
        ['partner', 'fee_earner'],
        barrierDocId,
        blobBarrier.blobKey,
        'barrier-letter.docx',
      );
      const barrierTokP6 = await issueTokenForActor(
        'P-000006',
        ['fee_earner'],
        barrierDocId,
        blobBarrier.blobKey,
        'barrier-letter.docx',
      );
      const barrierTokP3 = await issueTokenForActor(
        'P-000003',
        ['risk_compliance', 'fee_earner', 'partner'],
        barrierDocId,
        blobBarrier.blobKey,
        'barrier-letter.docx',
      );
      const barrierTokP2 = await issueTokenForActor(
        'P-000002',
        ['partner', 'fee_earner'],
        barrierDocId,
        blobBarrier.blobKey,
        'barrier-letter.docx',
      );

      const staffTokP1 = await issueTokenForActor(
        'P-000001',
        ['partner', 'fee_earner'],
        staffDocId,
        blobStaff.blobKey,
        'staff-letter.docx',
      );
      const staffTokP3 = await issueTokenForActor(
        'P-000003',
        ['risk_compliance', 'fee_earner', 'partner'],
        staffDocId,
        blobStaff.blobKey,
        'staff-letter.docx',
      );
      const staffTokP6 = await issueTokenForActor(
        'P-000006',
        ['fee_earner'],
        staffDocId,
        blobStaff.blobKey,
        'staff-letter.docx',
      );

      // Snapshot (#19) & service download & route (#26) checks
      const snapP1 = await runAsTestEmployee('P-000001', () =>
        getDocumentGenerationSnapshotForUser('P-000001'),
      );
      if (isActionDenied(snapP1)) throw new Error(snapP1.message);
      expect(snapP1.documents.some((d) => d.id === barrierDocId)).toBe(true);
      expect(snapP1.documents.some((d) => d.id === staffDocId)).toBe(true);
      expect(
        (await callDownloadRouteWithToken(barrierTokP1.session, barrierTokP1.token)).status,
      ).toBe(200);
      expect(
        (await callDownloadRouteWithToken(staffTokP1.session, staffTokP1.token)).status,
      ).toBe(200);
      const svcOk = await downloadGeneratedDocumentService(
        barrierDocId,
        'P-000001',
        barrierTokP1.session,
      );
      expect(svcOk.fileName).toBe('barrier-letter.docx');

      // Cases A (P-000006), B (P-000003), C (P-000002) blocked on DOC-S109A-BARRIER
      for (const [pid, roles, tok] of [
        ['P-000006', ['fee_earner'], barrierTokP6],
        ['P-000003', ['risk_compliance', 'fee_earner', 'partner'], barrierTokP3],
        ['P-000002', ['partner', 'fee_earner'], barrierTokP2],
      ] as const) {
        const snap = await runAsTestEmployee(
          pid,
          () => getDocumentGenerationSnapshotForUser(pid),
          { rolesOverride: [...roles] },
        );
        if (isActionDenied(snap)) throw new Error(snap.message);
        expect(snap.documents.some((d) => d.id === barrierDocId)).toBe(false);
        await expect(
          downloadGeneratedDocumentService(barrierDocId, pid, tok.session),
        ).rejects.toThrow(/DOCUMENT_ACCESS_DENIED/);
        const dlResp = await callDownloadRouteWithToken(tok.session, tok.token);
        expect(dlResp.status).toBe(404);
        await expect(dlResp.json()).resolves.toEqual({ error: 'Document not found.' });
      }

      // Case D pre-barrier on M-000002: P-000003 sees and downloads staffDoc; P-000006 is excluded
      const snapP3Pre = await runAsTestEmployee(
        'P-000003',
        () => getDocumentGenerationSnapshotForUser('P-000003'),
        { rolesOverride: ['risk_compliance', 'fee_earner', 'partner'] },
      );
      if (isActionDenied(snapP3Pre)) throw new Error(snapP3Pre.message);
      expect(snapP3Pre.documents.some((d) => d.id === staffDocId)).toBe(true);
      expect((await callDownloadRouteWithToken(staffTokP3.session, staffTokP3.token)).status).toBe(
        200,
      );

      const snapP6Pre = await runAsTestEmployee('P-000006', () =>
        getDocumentGenerationSnapshotForUser('P-000006'),
      );
      if (isActionDenied(snapP6Pre)) throw new Error(snapP6Pre.message);
      expect(snapP6Pre.documents.some((d) => d.id === staffDocId)).toBe(false);
      expect((await callDownloadRouteWithToken(staffTokP6.session, staffTokP6.token)).status).toBe(
        404,
      );

      // Case D post-barrier: place B3 (allow P-000001) on M-000002 -> P-000003 loses access even with pre-minted token!
      await barrierRepo.withTenantTransaction(ctx, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'DocGen Staff B3',
          reason: 'Block P3 on staff matter once barrier active',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000003',
          targets: [{ targetType: 'matter', targetId: 'M-000002' }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        }),
      );

      const snapP3Post = await runAsTestEmployee(
        'P-000003',
        () => getDocumentGenerationSnapshotForUser('P-000003'),
        { rolesOverride: ['risk_compliance', 'fee_earner', 'partner'] },
      );
      if (isActionDenied(snapP3Post)) throw new Error(snapP3Post.message);
      expect(snapP3Post.documents.some((d) => d.id === staffDocId)).toBe(false);
      await expect(
        downloadGeneratedDocumentService(staffDocId, 'P-000003', staffTokP3.session),
      ).rejects.toThrow(/DOCUMENT_ACCESS_DENIED/);
      expect((await callDownloadRouteWithToken(staffTokP3.session, staffTokP3.token)).status).toBe(
        404,
      );
      expect((await callDownloadRouteWithToken(staffTokP1.session, staffTokP1.token)).status).toBe(
        200,
      );
    } finally {
      setTestEntraSessionOverride(undefined);
      await barrierRepo.clearTenantData(ctx).catch(() => undefined);
      await matterRepo
        .putMatter(ctx, origM1 as never, { expectedRowVersion: null })
        .catch(() => undefined);
      await matterRepo
        .putMatter(ctx, origM2 as never, { expectedRowVersion: null })
        .catch(() => undefined);
      for (const docId of ['DOC-S109A-BARRIER-AD', 'DOC-S109A-STAFF-AD']) {
        await hostRepo
          .withTenantTransaction(ctx, async (tx) => {
            await tx.query(
              `DELETE FROM public.documents WHERE tenant_id = $1 AND id = $2`,
              [ctx.tenantId, docId],
            );
          })
          .catch(() => undefined);
      }
    }
  });

  it('S1-09b (ADR 0044) Cases A-D (#44): Direct document barriers and client-cascaded generated docs enforce list/download/delete while parent matter stays accessible and Case D staff matter preserved', async () => {
    const { ctx, repo: hostRepo, storage: hostStorage } = await runAsTestEmployee(
      'P-000001',
      () => getInitializedDocGenContext('P-000001'),
    );
    const matterRepo = getMatterRepository();
    const partyRepo = getPartyRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    await barrierRepo.clearTenantData(ctx);

    const store = loadCommittedSeedStore();
    const origM1 =
      (await matterRepo.getMatterById(ctx, 'M-000001', { includeRestricted: true })) ??
      structuredClone(store.matters.find((m) => m.id === 'M-000001')!);
    const origM2 =
      (await matterRepo.getMatterById(ctx, 'M-000002', { includeRestricted: true })) ??
      structuredClone(store.matters.find((m) => m.id === 'M-000002')!);

    const directDocId = 'DOC-S109B-DIRECT-WALL';
    const clientDocId = 'DOC-S109B-CLIENT-CASC';
    const staffDocId = 'DOC-S109B-STAFF-DOC';
    const walledOrgId = 'ORG-S109B-DOCGEN-CLIENT';

    try {
      const m1Clean = structuredClone(store.matters.find((m) => m.id === 'M-000001')!);
      m1Clean.isStaffMatter = false;
      m1Clean.hasEthicalWall = false;
      m1Clean.responsiblePartnerId = 'P-000001';
      m1Clean.supervisingPartnerId = 'P-000006';
      m1Clean.leadFeeEarnerId = 'P-000006';
      m1Clean.teamMemberIds = ['P-000001', 'P-000006'];
      m1Clean.restrictedAccessUserIds = [];
      await matterRepo.putMatter(ctx, m1Clean, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: [],
      });

      const m2Staff = structuredClone(store.matters.find((m) => m.id === 'M-000002')!);
      m2Staff.isStaffMatter = true;
      m2Staff.hasEthicalWall = false;
      m2Staff.responsiblePartnerId = 'P-000001';
      m2Staff.supervisingPartnerId = 'P-000001';
      m2Staff.leadFeeEarnerId = 'P-000001';
      m2Staff.teamMemberIds = ['P-000001'];
      m2Staff.restrictedAccessUserIds = ['P-000001'];
      await matterRepo.putMatter(ctx, m2Staff, {
        expectedRowVersion: null,
        sqlRestrictedAccessUserIds: ['P-000001'],
      });

      const orgTemplate = structuredClone(store.organisations[0]!);
      await partyRepo.putOrganisation(ctx, {
        ...orgTemplate,
        id: walledOrgId,
        legalName: 'S1-09b Walled Doc Client Ltd',
        mergedIntoId: null,
      });

      const putBlob = async (docId: string, fileName: string, b: number) =>
        hostStorage.putObject(ctx, {
          category: 'documents',
          objectId: docId,
          fileName,
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: new Uint8Array([80, 75, 3, 4, b, b + 1]),
        });
      const blobDirect = await putBlob(directDocId, 'direct-walled.docx', 11);
      const blobClient = await putBlob(clientDocId, 'client-cascaded.docx', 22);
      const blobStaff = await putBlob(staffDocId, 'staff-only.docx', 33);

      await hostRepo.putDocument(ctx, {
        id: directDocId,
        tenantId: ctx.tenantId,
        templateId: 'TPL-S109B',
        templateVersionId: 'TPLV-S109B',
        templateVersionNumber: 1,
        title: 'Direct Document Barriered Letter',
        fileName: 'direct-walled.docx',
        documentType: 'letter',
        templateName: 'TPL-S109B',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 6,
        fileSha256: blobDirect.sha256,
        storageProvider: 'local-fs',
        storageKey: blobDirect.blobKey,
        primaryMatterId: 'M-000001',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-29T10:00:00.000Z',
        isDeleted: false,
      });
      await hostRepo.putDocument(ctx, {
        id: clientDocId,
        tenantId: ctx.tenantId,
        templateId: 'TPL-S109B',
        templateVersionId: 'TPLV-S109B',
        templateVersionNumber: 1,
        title: 'Client Barriered Letter',
        fileName: 'client-cascaded.docx',
        documentType: 'letter',
        templateName: 'TPL-S109B',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 6,
        fileSha256: blobClient.sha256,
        storageProvider: 'local-fs',
        storageKey: blobClient.blobKey,
        primaryClientId: walledOrgId,
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-29T10:01:00.000Z',
        isDeleted: false,
      });
      await hostRepo.putDocument(ctx, {
        id: staffDocId,
        tenantId: ctx.tenantId,
        templateId: 'TPL-S109B',
        templateVersionId: 'TPLV-S109B',
        templateVersionNumber: 1,
        title: 'Pure Staff Document',
        fileName: 'staff-only.docx',
        documentType: 'letter',
        templateName: 'TPL-S109B',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: 6,
        fileSha256: blobStaff.sha256,
        storageProvider: 'local-fs',
        storageKey: blobStaff.blobKey,
        primaryMatterId: 'M-000002',
        generatedByUserId: 'P-000001',
        generatedAt: '2026-11-29T10:02:00.000Z',
        isDeleted: false,
      });

      await barrierRepo.withTenantTransaction(ctx, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'DocGen S1-09b Wall B1',
          reason: 'Cases A-C allow P-000001 & P-000002',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000003',
          targets: [
            { targetType: 'document', targetId: directDocId },
            { targetType: 'organisation', targetId: walledOrgId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, ctx, {
          name: 'DocGen S1-09b Wall B2',
          reason: 'Case C deny P-000002',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000003',
          targets: [
            { targetType: 'document', targetId: directDocId },
            { targetType: 'organisation', targetId: walledOrgId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      });

      const issueTok = async (
        pid: string,
        rolesOverride: string[],
        docId: string,
        blobKey: string,
        fileName: string,
      ) => {
        const scope = buildTestSessionScopeForEmployee(pid, { rolesOverride })!;
        setTestEntraSessionOverride(scope.verifiedSession);
        try {
          const init = await getInitializedDocGenContext(pid, scope.verifiedSession);
          const issued = await init.storage.issueScopedDownloadToken(
            init.ctx,
            { documentId: docId, blobKey, fileName },
            300,
          );
          return { token: issued.token, session: scope.verifiedSession };
        } finally {
          setTestEntraSessionOverride(undefined);
        }
      };

      const downloadViaRoute = async (
        session: NonNullable<ReturnType<typeof buildTestSessionScopeForEmployee>>['verifiedSession'],
        token: string,
      ) => {
        setTestEntraSessionOverride(session);
        try {
          return await getDocumentDownloadRoute(
            new NextRequest(
              `http://localhost:3000/api/documents/download?token=${encodeURIComponent(token)}`,
            ),
          );
        } finally {
          setTestEntraSessionOverride(undefined);
        }
      };

      // Cases A (P-000006), B (P-000003), C (P-000002): excluded from list, download & delete on both direct & client docs,
      // while R896 ensures M-000001 stays visible to team member P-000006 despite directDocId barrier!
      expect(await matterRepo.getMatterById(ctx, 'M-000001', { viewerId: 'P-000006' })).not.toBeNull();

      for (const [pid, roles] of [
        ['P-000006', ['fee_earner', 'partner']],
        ['P-000003', ['risk_compliance', 'fee_earner', 'partner']],
        ['P-000002', ['partner', 'fee_earner']],
      ] as Array<[string, string[]]>) {
        const tokDirect = await issueTok(pid, roles, directDocId, blobDirect.blobKey, 'direct-walled.docx');
        const tokClient = await issueTok(pid, roles, clientDocId, blobClient.blobKey, 'client-cascaded.docx');
        const snap = await runAsTestEmployee(
          pid,
          () => getDocumentGenerationSnapshotForUser(pid),
          { rolesOverride: roles },
        );
        if (isActionDenied(snap)) throw new Error(snap.message);
        expect(snap.documents.some((d) => d.id === directDocId)).toBe(false);
        expect(snap.documents.some((d) => d.id === clientDocId)).toBe(false);

        await expect(
          downloadGeneratedDocumentService(directDocId, pid, tokDirect.session),
        ).rejects.toThrow(/DOCUMENT_ACCESS_DENIED/);
        await expect(
          downloadGeneratedDocumentService(clientDocId, pid, tokClient.session),
        ).rejects.toThrow(/DOCUMENT_ACCESS_DENIED/);
        expect((await downloadViaRoute(tokDirect.session, tokDirect.token)).status).toBe(404);
        expect((await downloadViaRoute(tokClient.session, tokClient.token)).status).toBe(404);

        await expect(
          deleteGeneratedDocumentService(directDocId, pid, tokDirect.session),
        ).rejects.toThrow(/DOCUMENT_NOT_FOUND/);
        await expect(
          deleteGeneratedDocumentService(clientDocId, pid, tokClient.session),
        ).rejects.toThrow(/DOCUMENT_NOT_FOUND/);
      }

      // Case D: P-000003 (matter:restricted:access) sees staffDoc while P-000006 does not
      const snapP3 = await runAsTestEmployee(
        'P-000003',
        () => getDocumentGenerationSnapshotForUser('P-000003'),
        { rolesOverride: ['risk_compliance', 'fee_earner', 'partner'] },
      );
      if (isActionDenied(snapP3)) throw new Error(snapP3.message);
      expect(snapP3.documents.some((d) => d.id === staffDocId)).toBe(true);

      // Positive control: P-000001 sees, downloads, and can soft-delete directDocId & clientDocId
      const p1TokDirect = await issueTok('P-000001', ['partner', 'fee_earner'], directDocId, blobDirect.blobKey, 'direct-walled.docx');
      expect((await downloadViaRoute(p1TokDirect.session, p1TokDirect.token)).status).toBe(200);
      const deleted = await deleteGeneratedDocumentService(directDocId, 'P-000001', p1TokDirect.session);
      expect(deleted.isDeleted).toBe(true);
    } finally {
      setTestEntraSessionOverride(undefined);
      await barrierRepo.clearTenantData(ctx).catch(() => undefined);
      await matterRepo.putMatter(ctx, origM1 as never, { expectedRowVersion: null }).catch(() => undefined);
      await matterRepo.putMatter(ctx, origM2 as never, { expectedRowVersion: null }).catch(() => undefined);
      for (const docId of [directDocId, clientDocId, staffDocId]) {
        await hostRepo
          .withTenantTransaction(ctx, async (tx) => {
            await tx.query(`DELETE FROM public.documents WHERE tenant_id = $1 AND id = $2`, [
              ctx.tenantId,
              docId,
            ]);
          })
          .catch(() => undefined);
      }
    }
  });
});
