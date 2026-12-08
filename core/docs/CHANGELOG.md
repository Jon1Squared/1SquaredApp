# `@platform/core` Changelog

All notable changes to `@platform/core` and `@platform/core-api` are documented in this file.

## 2026-12-07 — Extension API v2.8.0 (Stage 1 Exit Hardening: Chasing Outbox Cancellation Contract, ADR 0042)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.7.0'` to `'2.8.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0042](../../docs/decisions/0042-generic-communication-chasing-mechanism.md)):**
  - Added `'dropped_chase_stopped'` to `EmailOutboxStatus` so stopping or superseding a communication chase (engagement letter signed/withdrawn, quote accepted/declined/expired/superseded, money on account received/cancelled, manual stop, or matter closure/deletion) cancels pending/retrying reminder emails atomically in the same transaction (`cancelQueuedChaseOutboxEmailsInTx`), whilst `drainEmailOutboxForTenant` re-verifies active chase status immediately before sending.
  - Adding `'dropped_chase_stopped'` to the `EmailOutboxStatus` union is additive for producers; extensions that `switch` exhaustively over `EmailOutboxStatus` must add a case (or a `default`) when moving to `^2.8.0`.
  - Added migration `0032_email_outbox_chase_stopped_status` (`CORE_REQUIRED_SCHEMA_VERSION = '0032'`, expand-only CHECK constraint addition on `public.email_outbox.status`, reversible downgrade cleaning stopped chase rows first).

## 2026-11-29 — Extension API v2.7.0 (`S1-09a` Core Information Barriers, RBAC & Outbox Attribution Contracts, ADR 0044)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.6.0'` to `'2.7.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0044](../../docs/decisions/0044-information-barriers.md)):**
  - Added `'barrier:view'` (`requiresMfa: false`) and `'barrier:manage'` (`requiresMfa: true`) to `PermissionKey` and `PERMISSION_REGISTRY` (`87` total / `76` user / `11` job-only; granted strictly to `risk_compliance` and `managing_partner` only, excluded from `admin`).
  - Added `'information_barrier'` to `FirmAuditRecordType`.
  - Added `'dropped_barrier'` to `EmailOutboxStatus` and `TeamsActivityOutboxStatus`, and optional outbox attribution fields (`recipientPersonId?`, `targetPersonId?`, `targetOrganisationId?`, `relatedMatterIds?` on `EmailOutboxRecord`; `matterId?`, `quoteId?`, `enquiryId?`, `targetPersonId?`, `targetOrganisationId?` on `TeamsActivityOutboxRecord`).
  - Added `InformationBarrierStatus`, `InformationBarrierSourceKind`, `InformationBarrierTargetType`, `InformationBarrierPrincipalEffect`, `InformationBarrierTargetRef`, `InformationBarrierTargetRecord`, `InformationBarrierPrincipalRecord`, and `InformationBarrierRecord`.
  - Added migration `0031_information_barriers_expand` (`CORE_REQUIRED_SCHEMA_VERSION = '0031'`), `TenantInformationBarrierRepository`, `ViewerBarrierContext` (`NO_BARRIERS_SYSTEM_CONTEXT`), unified SQL visibility helpers, and `ADR 0019 §5` SharePoint folder barrier compilation.
  - Converged matter participant evaluation across TypeScript (`canAccessMatter`), PostgreSQL repositories (`visibilitySql.ts`), SharePoint folder compilation, document generation, and `0031` backfill onto the single canonical `MATTER_NAMED_PARTICIPANT_FIELDS` list (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `teamMemberIds` — excluding `relationshipPartnerId`, `R899` / Decision 17), converging legacy SQL Rules B–D onto Rule A (`R886`).

## 2026-11-27 — Extension API v2.6.0 (`S1-08` Money on Account Configuration, RBAC & Payment Request Contracts, ADR 0043)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.5.0'` to `'2.6.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0043](../../docs/decisions/0043-money-on-account-requests-and-receipts.md)):**
  - Added `'money_on_account:view'`, `'money_on_account:request'`, and `'money_on_account:record_receipt'` to `PermissionKey` and `PERMISSION_REGISTRY` (`85` total / `74` user / `11` job-only; `money_on_account:record_receipt` granted strictly to `finance`, `partner`, and `managing_partner` only).
  - Added `'money_on_account_request'`, `'money_on_account_receipt'`, and `'money_on_account_config'` to `FirmAuditRecordType`.
  - Added `BankAccountDetailsConfig`, `MoneyOnAccountRequestWordingsConfig`, `MoneyOnAccountConfiguration`, `MoneyOnAccountRequestStatus`, `MoneyOnAccountReceiptSource`, `MoneyOnAccountRequestRecord`, `MoneyOnAccountReceiptRecord`, and `RecordManualPaymentCancellationInput`.
  - Added optional `moneyOnAccount?: MoneyOnAccountConfiguration` to `TenantConfiguration` (safe core defaults: `enabled: false`, empty bank details, `paymentReferencePrefix: 'MOA'`; live placeholder refusal).
  - Extended `PaymentRequestProvider` additively with optional `recordManualCancellation?`, `listPaymentRequestsForSubject?`, and `recordCheckInTx?`, implemented on `ManualPaymentRequestProvider`.

## 2026-11-27 — Extension API v2.5.0 (`S1-07` Quote Price Transparency Configuration)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.4.0'` to `'2.5.0'` (`@platform/core-api`, `core/src/api/index.ts`):**
  - Added `WorkTypePriceTransparencyConfig` (`enabled`, `headlineSummary`, `serviceDescription`, `keyStages`, `typicalTimescales`, `disbursementsGuidance`, `exclusionsAndVatNote`) and optional `priceTransparency` fields on `WorkTypeDefaultsConfig` and `WorkTypeConfigItem` (safe core defaults: `enabled: false`, empty strings `""`).

## 2026-11-26 — Extension API v2.4.0 (`S1-06` Engagement Letters, Non-Engagement Dispatch, Evidence Purposes & Generic Communication Chasing, ADR 0042)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.3.0'` to `'2.4.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0042](../../docs/decisions/0042-generic-communication-chasing-mechanism.md)):**
  - Added job-only permission `'communication:run_chases'` to `JobOnlyPermissionKey` and `PERMISSION_REGISTRY`.
  - Added `NON_ENGAGEMENT_DOCUMENT_TYPE = 'non_engagement'`.
  - Added `EVIDENCE_PURPOSES` and `EvidencePurpose` (`'cdd' | 'engagement_signed' | 'moa_receipt' | 'general'`) plus optional `purpose?: EvidencePurpose` on `EvidenceArtifactRecord` (`R817` stored-purpose decoupling).
  - Added `ChasingRuleConfig`, `ChasingConfiguration`, `NonEngagementReasonKey`, `NonEngagementReasonWordingConfig`, `NonEngagementWordingMap`, and `EngagementConfiguration`, and optional `chasing` / `engagement` properties on `TenantConfiguration`.
  - Added ADR 0042 generic communication chasing types (`CommunicationChaseEntityKind`, `CommunicationChaseRecord`, `CommunicationChaseEventRecord`, `CommunicationChaseEntityAdapter`) and `EngagementDispatchRecord`.
  - Added optional additive methods `listEnvelopes?`, `cancelManualRequest?`, and `recordCheckInTx?` on `ESignatureProvider`.

## 2026-11-26 — Extension API v2.3.0 (`S1-12` Minor-Unit PostgreSQL & Formatting Helpers, ADR 0041)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.2.0'` to `'2.3.0'` (`@platform/core-api`, `core/src/domain/money/index.ts`, [ADR 0041](../../docs/decisions/0041-pms-money-as-integer-pence.md)):**
  - `pgBigIntToMinorUnits(value, label?)` — parses PostgreSQL `BIGINT` (`int8`) decimal strings, `bigint`, or safe integers into validated `MinorUnits`, normalising `-0` and rejecting fractional, malformed, or out-of-range inputs.
  - `minorUnitsToPgBigInt(minorUnits)` — validates `MinorUnits` and serialises to canonical PostgreSQL `BIGINT` decimal strings.
  - `subtractMinorUnits(minuend, subtrahend)` — exact `BigInt` difference within the safe integer range.
  - `formatMinorUnitsGbp(minorUnits, options?)` — pure integer GBP currency formatter with optional `accountingBrackets` and `omitZeroPence` flags and zero floating-point conversion.

## 2026-11-22 — Extension API v2.1.0 (`S1-03` Intake Check Interfaces, Evidence Storage & Outbox Attachment References)

### Added (Backward Compatible within `^2.0.0`)
- **`CORE_API_VERSION` bumped from `'2.0.0'` to `'2.1.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0038](../../docs/decisions/0038-intake-check-interfaces-and-manual-adapters.md)):**
  - Existing extensions declaring `^2.0.0` remain compatible without modification.
  - Added intake check provider interfaces (`IdentityVerificationProvider`, `SanctionsPepScreeningProvider`, `ESignatureProvider`, `ClientPaymentRequestProvider`, `TenantIntakeCheckProviders`) and records (`IdentityVerificationRecord`, `SanctionsPepScreeningRecord`, `ESignatureRecord`, `PaymentRequestRecord` with integer `bigint` minor units `amountMinorUnits` and `currency`).
  - Added `DocumentStorageObjectCategory` `'evidence'` on `DocumentStorageProvider.putObject`.
  - Added `'intake_check'` to `FirmAuditRecordType`.
  - Added `MAX_EMAIL_TOTAL_ATTACHMENT_BYTES` (`3_000_000`), `EmailInlineAttachment`, `EmailOutboxAttachmentMetadata`, and extended `OutgoingEmail.attachments` / `EmailOutboxRecord.attachments`.
  - Added `integrations.intakeChecks` (`idVerification`, `sanctionsPep`, `eSignature`, `payments`, each defaulting to `'manual'`) to `TenantConfiguration` schema, Zod parser, and deep-merge defaults.
- **Database Migration `0023` & Manual Providers (`@platform/core`, `core/src/tenancy/`, `core/src/integrations/intake-checks/`):**
  - Added migration `0023_intake_checks_and_outbox_attachments_expand` (`CORE_REQUIRED_SCHEMA_VERSION = '0023'`), `TenantIntakeCheckRepository`, manual provider implementations, and transactional `public.email_outbox_attachments` storage with retention cleanup.
- **Additive v`2.1.0` PDF Converter Additions (`S1-10`, item `46`, `@platform/core-api`, `@platform/core`):**
  - Added optional `tenantId` and `correlationId` inputs on `DocumentPdfConverter.convertDocxToPdf` for zero-PII outbound correlation logging, plus `DocumentPdfConverterMode` (`'builtin' | 'container'`) and `DocumentPdfConverterFallbackMode` (`'builtin' | 'fail'`) on `DocumentGenerationConfig`.
  - Added `HttpPdfConverter` (`60s` default cold-start-tolerant timeout, `25 MiB` DOCX size limit, `%PDF-` signature validation), `FallbackAwarePdfConverter` (structured zero-PII fallback warning logs or fail-closed mode), and `selectDocumentPdfConverter`.

## 2026-11-21 — Extension API v2.0.0 (Least-Privilege `config:read`, `manifest.hooks` Gate & Registry Update)

### Breaking Changes
- **`CORE_API_VERSION` bumped from `'1.1.0'` to `'2.0.0'` (`@platform/core-api`, `core/src/api/index.ts`, [ADR 0037](../../docs/decisions/0037-extension-api-v2-least-privilege-config-context.md)):**
  - Narrowed `ExtensionExecutionContext.config` from `TenantConfiguration` to `TenantConfiguration | undefined` (`readonly config?: TenantConfiguration`).
  - `ExtensionHost` (`core/src/extension-host/index.ts`) populates `ctx.config` only when `'config:read'` is declared in `manifest.permissions` and passes `undefined` otherwise.
  - All hook runners refuse extensions whose `manifest.hooks` omits the invoked hook.
  - Manifests still declaring `^1.0.0` or `^1.1.0` fail closed at registration with `EXTENSION_COMPATIBILITY_ERROR`. See [`core/docs/extension-api-v2-migration.md`](./extension-api-v2-migration.md) for upgrade instructions.

## 2026-11-09 — Slice S0-30 (Employee Identity Binding & Sign-In Email Linking Configuration)

### Added
- **Sign-in email linking configuration (`@platform/core-api`, `@platform/core`, `core/schemas/tenant-config.schema.json`, `core/src/api/index.ts`, `core/src/domain/rbac/registry.ts`, `core/src/config-engine/index.ts`):**
  - Added `RbacEmailLinkingConfig` (`{ enabled: boolean; domains: string[] }`) and optional `emailLinking?: RbacEmailLinkingConfig` on `RbacIdentityMappingConfig` in `@platform/core-api`.
  - Added `rbac.identityMapping.emailLinking` (`enabled` default `true`; `domains` default `[]`, validated as lower-case domain names) to `core/schemas/tenant-config.schema.json`, `TenantConfigurationSchema`, `DEFAULT_RBAC_IDENTITY_MAPPING`, `createDefaultRbacConfig`, and `loadAndValidateTenantConfig`.
- **Entra token email-verification claim (`@platform/core`, `core/src/domain/rbac/entra.ts`):**
  - Added optional `xms_edov?: boolean` to `EntraIdRawTokenClaims`, honoured only when `xms_edov === true`.

## 2026-11-08 — Slice S0-11b (Additive `demo` Environment & Branding Re-reservation)

### Added
- **Additive `demo` Deployment Environment (`@platform/core-api`, `@platform/core`, `core/schemas/tenant-config.schema.json`, `core/infra/main.bicep`):**
  - Added `'demo'` to `PlatformEnvironment`, `TenantConfigurationSchema.shape.environment`, `core/schemas/tenant-config.schema.json`, and `core/infra/main.bicep` (`dev | test | training | demo | live`, default `'dev'`).

### Changed
- **Branding Reservation Metadata (`core/src/config-engine/index.ts`, `core/schemas/tenant-config.schema.json`):**
  - Updated `branding.accentColorHex` and `branding.logoAssetKey` reservation metadata from `S0-11b` to `backlog` (tracked under backlog item `F21`, as the demo tenant uses the standard platform theme and logo).

## 2026-11-08 — Slice S0-12 (Tenant Configuration Reserved Settings & Template Approval Gate)

### Added
- **Reserved Tenant Settings Inspection (`@platform/core`, `core/src/config-engine/index.ts`, `core/schemas/tenant-config.schema.json`):**
  - Added `"x-reserved": { "for": "S0-... | backlog", "reason": "..." }` metadata in `core/schemas/tenant-config.schema.json` and `core/schemas/keyDates.config.schema.json` (and `[x-reserved:...]` descriptions in `TenantConfigurationSchema`) for all 24 reserved tenant settings: `branding.accentColorHex` and `branding.logoAssetKey` (`S0-11b`), `matterCosts.*` (`S0-23`), `integrations.pmsConnectionSecretVaultRef`, `integrations.companiesHouseApiKeyVaultRef`, and `integrations.pmsSync.*` (`S0-18`), `customFields` (`S0-17`), `documentGeneration.usage.retentionMonths` (`S0-19`), `documentGeneration.customDocumentTypes` (`backlog`), `documentAccess.autoRemediateDrift` (`S0-25`), and `keyDates.defaults.teamAssignment`, `keyDates.matterTypes[].defaultRuleSetIds`, `keyDates.limitationRuleSets[].rules[].claimType`, and `keyDates.calendarSync.provider` (`backlog`), recording reserved array settings once at the array node without expanding child fields.
  - Exported `ConfigReservedSettingNotice`, `RESERVED_TENANT_CONFIG_SETTINGS` (derived directly from the JSON schemas' `x-reserved` entries, resolving relative `$ref` files), `collectStructuredConfigReservedSettings`, and `collectConfigReservedSettings` from `@platform/core`.
  - Extended `validateTenantConfigWithWarnings` to return `reservedSettings: string[]` and `structuredReservedSettings: ConfigReservedSettingNotice[]` alongside `deprecationWarnings` and `structuredDeprecationWarnings`.

### Changed
- **`submitTemplateVersionForApproval` (`core/src/domain/document-generation/approvalWorkflow.ts`):**
  - Enforced `config.documentGeneration.approval.requireApproval` (default `true`): when `requireApproval === false`, submitting a clean, mapped `Draft` template version retires any previously `Active` version and transitions the version and template directly to `'Active'`.

## 2026-11-08 — Slice S0-09 (Tenant Document Repository Entity Repointing and Recipient Matching)

### Added
- **`TenantDocumentRepository.repointMergedEntity`, `snapshotTenantDocumentsAndLinks`, and `restoreTenantDocumentsAndLinks` (`@platform/core`, `core/src/tenancy/documentRepository.ts`):**
  - Added tenant-scoped `repointMergedEntity(ctx, entityType, mergedId, survivorId): number` on `TenantDocumentRepository` (exported via `@platform/core`) to repoint `GeneratedDocumentRecord.primaryClientId` and `GeneratedDocumentRecord.recipientPartyId` and repoint or de-duplicate `DocumentLinkRecord.entityId` within the caller's `ctx.tenantId` partition when an organisation or person record is merged.
  - Added additive tenant-scoped `snapshotTenantDocumentsAndLinks(ctx): { documents: GeneratedDocumentRecord[]; links: DocumentLinkRecord[] }` and `restoreTenantDocumentsAndLinks(ctx, snapshot): void` on `TenantDocumentRepository` so callers can capture and atomically restore a tenant's document and link partition on rollback (validating that every snapshot record belongs to `ctx.tenantId` before modifying the repository).

### Changed
- **`TenantDocumentRepository.listDocumentsForEntity` (`core/src/tenancy/documentRepository.ts`):**
  - Extended `listDocumentsForEntity(ctx, entityType, entityId, options)` so that, in addition to matching `DocumentLinkRecord` entries and `primaryMatterId` / `primaryClientId`, it also matches `GeneratedDocumentRecord.recipientPartyId === entityId` when `entityType` is `'person'` or `'organisation'`, ensuring generated documents addressed to a recipient party are returned by `listDocumentsForEntity` and core `generationService` entity queries after a merge.

## 2026-11-07 — Slice S0-03 (B12, RBAC Registry Additions)

### Added
- **Permission keys (`@platform/core-api`, `core/src/domain/rbac/registry.ts`):**
  - `admin:data_reset` (`requiresMfa: true`, `critical`): granted to `admin` only for non-live data reset and clean-deployment clear operations.
  - `signoff:approve` (`restricted`): granted to `partner`, `managing_partner`, and `admin` for approving or discussing partner sign-off items.
  - `enquiry:anonymise` (`restricted`): granted to `risk_compliance` and `admin` for running enquiry retention anonymisation.
  - `contact:create` and `contact:edit` (`standard`): granted to `fee_earner`, `supervisor`, `partner`, `legal_secretary`, `enquiries_coordinator`, `intake`, `managing_partner`, and `admin` (plus `contact:edit` for `risk_compliance`) for non-employee contact and organisation creation and editing.
- **Ethical walls fail closed (`MatterAccessRecord.hasEthicalWall`, B12):**
  - Added optional `hasEthicalWall?: boolean` to `MatterAccessRecord` (`core/src/domain/rbac/resolver.ts`) and `MatterAccessSubject` (`core/src/domain/document-generation/permissions.ts`).
  - Updated `canAccessMatter` so `Boolean(matter.hasEthicalWall)` marks a matter as restricted even when `isStaffMatter` is `false` and `restrictedAccessUserIds` is empty (`[]`), failing closed unless the actor is a named matter participant or holds `matter:restricted:access`.
