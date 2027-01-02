/**
 * Reversible, expand/contract per-tenant database migrations (`core/src/tenancy/migrations/`).
 *
 * Rules enforced (Platform Architecture Standard Section 9):
 * 1. Every migration is backward compatible (expand first), reversible (`downSql`), and tracked per tenant.
 * 2. The migration runner refuses to run without a valid `TenantContext`.
 * 3. Supports forward application, rollback, and re-application verification in CI.
 */

import crypto from 'node:crypto';
import type * as PgTypes from 'pg';
import type { TenantContext } from '../../api/index';
import { emitTenancyTelemetryEvent } from '../telemetryBridge';
import {
  computeOrganisationLookupKeys,
  computePersonLookupKeys,
} from '../candidateKeys';
import {
  assertValidPostgresTenantContext,
  createDirectMigrationClient,
  invalidateGlobalTenantSchemaReadiness,
  quotePgIdentifier,
  resolvePostgresMigrateUser,
  resolvePostgresRuntimeUser,
  resolveTenantPostgresRoleName,
  sanitizePostgresError,
} from '../postgresPoolManager';
import { toIsoString } from '../tenantScopedRepository';

export interface TenantMigrationDefinition {
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly upSql: string;
  readonly downSql: string;
  readonly tablesChanged: readonly string[];
  readonly dependsOn?: readonly string[];
  /**
   * Optional TypeScript backfill or verification hook run inside the migration transaction
   * immediately after `upSql`. May return zero-PII verification metadata to attach onto the
   * committed `AppliedTenantMigrationRecord`.
   */
  readonly afterUpSql?: (
    client: PgTypes.Client,
    ctx: TenantContext,
  ) => Promise<void | Record<string, unknown>>;
  /**
   * Optional post-commit hook (such as zero-PII telemetry emission) run after `COMMIT`.
   * Excluded from `computeMigrationChecksum` and isolated so post-commit failures never
   * roll back or fail an already-committed migration (`R913`).
   */
  readonly afterCommit?: (
    ctx: TenantContext,
    verificationMetadata?: Readonly<Record<string, unknown>>,
  ) => Promise<void> | void;
  /**
   * Deterministic signature hashed into `computeMigrationChecksum` when `afterUpSql` is used,
   * leaving checksums for pure-SQL migrations untouched when `undefined`.
   */
  readonly backfillSignature?: string;
  /**
   * Checksums recorded by earlier releases of this same migration whose `upSql` is
   * unchanged and only `downSql` was corrected. Never list a checksum whose `upSql` differs.
   */
  readonly acceptedPriorChecksums?: readonly string[];
}

export interface AppliedTenantMigrationRecord {
  tenantId: string;
  databaseName: string;
  version: string;
  name: string;
  checksum: string;
  appliedAt: string;
  readonly verificationMetadata?: Readonly<Record<string, unknown>>;
}

export const DOCUMENT_GENERATION_MIGRATION_0001: TenantMigrationDefinition = {
  version: '0001',
  name: '0001_document_generation_expand',
  description:
    'Expand schema with tenant-scoped document_templates, document_template_versions, documents, document_links, template_usage_events, and template_usage_daily_summaries tables.',
  tablesChanged: [
    'document_templates',
    'document_template_versions',
    'documents',
    'document_links',
    'template_usage_events',
    'template_usage_daily_summaries',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS document_templates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'General',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_document_type TEXT NOT NULL DEFAULT 'letter',
  filename_pattern TEXT NOT NULL DEFAULT '{{matter.reference}} - {{template.name}}',
  availability_rules JSONB NOT NULL DEFAULT '{"sourceContexts":["matter","client"]}'::jsonb,
  active_version_id TEXT NULL,
  status TEXT NOT NULL DEFAULT 'Draft',
  created_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_document_templates_tenant_code UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_document_templates_tenant_status
  ON document_templates (tenant_id, status);

CREATE TABLE IF NOT EXISTS document_template_versions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  template_id TEXT NOT NULL REFERENCES document_templates(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  engine TEXT NOT NULL DEFAULT 'basic-merge',
  status TEXT NOT NULL DEFAULT 'Draft',
  storage_provider TEXT NOT NULL DEFAULT 'local-fs',
  blob_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL,
  scan_status TEXT NOT NULL DEFAULT 'pending',
  extracted_placeholders JSONB NOT NULL DEFAULT '[]'::jsonb,
  field_mappings JSONB NOT NULL DEFAULT '{}'::jsonb,
  prompted_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by_user_id TEXT NULL,
  submitted_at TIMESTAMPTZ NULL,
  reviewed_by_user_id TEXT NULL,
  reviewed_at TIMESTAMPTZ NULL,
  rejection_reason TEXT NULL,
  change_note TEXT NULL,
  CONSTRAINT uq_document_template_versions_num UNIQUE (tenant_id, template_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_document_template_versions_tenant_status
  ON document_template_versions (tenant_id, status);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  output_format TEXT NOT NULL DEFAULT 'docx',
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL,
  file_sha256 TEXT NOT NULL,
  template_id TEXT NOT NULL REFERENCES document_templates(id),
  template_name TEXT NOT NULL,
  template_version_id TEXT NOT NULL REFERENCES document_template_versions(id),
  template_version_number INTEGER NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'local-fs',
  storage_key TEXT NOT NULL,
  external_id TEXT NULL,
  external_version TEXT NULL,
  generated_by_user_id TEXT NOT NULL,
  generated_by_name TEXT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  primary_matter_id TEXT NULL,
  primary_client_id TEXT NULL,
  recipient_party_id TEXT NULL,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_by_user_id TEXT NULL,
  deleted_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_tenant_matter
  ON documents (tenant_id, primary_matter_id, generated_at DESC);

CREATE INDEX IF NOT EXISTS idx_documents_tenant_client
  ON documents (tenant_id, primary_client_id, generated_at DESC);

CREATE TABLE IF NOT EXISTS document_links (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  link_role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_links_tenant_entity
  ON document_links (tenant_id, entity_type, entity_id);

CREATE TABLE IF NOT EXISTS template_usage_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_user_id TEXT NOT NULL,
  actor_role_key TEXT NOT NULL,
  team_id TEXT NULL,
  practice_area_id TEXT NULL,
  matter_type_id TEXT NULL,
  source_entity_type TEXT NOT NULL,
  output_format TEXT NOT NULL DEFAULT 'docx',
  missing_field_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_template_usage_events_tenant_occurred
  ON template_usage_events (tenant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_template_usage_events_tenant_template
  ON template_usage_events (tenant_id, template_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_template_usage_events_tenant_actor
  ON template_usage_events (tenant_id, actor_user_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS template_usage_daily_summaries (
  tenant_id TEXT NOT NULL,
  bucket_date DATE NOT NULL,
  template_id TEXT NOT NULL,
  template_version_id TEXT NOT NULL,
  practice_area_id TEXT NOT NULL DEFAULT '',
  matter_type_id TEXT NOT NULL DEFAULT '',
  team_id TEXT NOT NULL DEFAULT '',
  generated_count INTEGER NOT NULL DEFAULT 0,
  previewed_count INTEGER NOT NULL DEFAULT 0,
  blocked_missing_required_count INTEGER NOT NULL DEFAULT 0,
  blocked_permission_count INTEGER NOT NULL DEFAULT 0,
  last_generated_at TIMESTAMPTZ NULL,
  PRIMARY KEY (
    tenant_id,
    bucket_date,
    template_id,
    template_version_id,
    practice_area_id,
    matter_type_id,
    team_id
  )
);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS template_usage_daily_summaries;
DROP TABLE IF EXISTS template_usage_events;
DROP TABLE IF EXISTS document_links;
DROP TABLE IF EXISTS documents;
DROP TABLE IF EXISTS document_template_versions;
DROP TABLE IF EXISTS document_templates;
`.trim(),
};

export const DOCUMENT_STORE_INTEGRATION_MIGRATION_0002: TenantMigrationDefinition = {
  version: '0002',
  name: '0002_document_store_integration_expand',
  description:
    'Expand schema with tenant-scoped matter_document_locations, document_store_folder_scopes, document_lifecycle_jobs, document_reconciliation_findings, document_store_audit_events, and person_entra_identities tables.',
  tablesChanged: [
    'matter_document_locations',
    'document_store_folder_scopes',
    'document_lifecycle_jobs',
    'document_reconciliation_findings',
    'document_store_audit_events',
    'person_entra_identities',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS person_entra_identities (
  tenant_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  entra_object_id TEXT NOT NULL,
  upn TEXT NULL,
  populated_source TEXT NOT NULL DEFAULT 'oidc_signin',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, person_id),
  CONSTRAINT uq_person_entra_identities_oid UNIQUE (tenant_id, entra_object_id)
);

CREATE TABLE IF NOT EXISTS matter_document_locations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  provider_site_id TEXT NOT NULL,
  provider_drive_id TEXT NOT NULL,
  provider_folder_item_id TEXT NOT NULL,
  web_url TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  folder_item_map JSONB NOT NULL DEFAULT '{}'::jsonb,
  template_id TEXT NOT NULL,
  template_version INTEGER NOT NULL DEFAULT 1,
  provisioning_status TEXT NOT NULL DEFAULT 'pending',
  link_mode TEXT NOT NULL DEFAULT 'provisioned',
  routing_mismatch_note TEXT NULL,
  has_unique_permissions BOOLEAN NOT NULL DEFAULT FALSE,
  unique_scope_count INTEGER NOT NULL DEFAULT 0,
  intended_grants JSONB NOT NULL DEFAULT '[]'::jsonb,
  retention_label_id TEXT NULL,
  delta_sync_cursor TEXT NULL,
  last_job_id TEXT NULL,
  last_error_code TEXT NULL,
  last_error_message TEXT NULL,
  provisioned_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_matter_document_locations_store UNIQUE (tenant_id, matter_id, store_id, library_id)
);

CREATE INDEX IF NOT EXISTS idx_matter_document_locations_tenant_matter
  ON matter_document_locations (tenant_id, matter_id);

CREATE TABLE IF NOT EXISTS document_store_folder_scopes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  provider_item_id TEXT NOT NULL,
  has_unique_permissions BOOLEAN NOT NULL DEFAULT TRUE,
  intended_grants JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_document_store_folder_scopes_key UNIQUE (tenant_id, store_id, library_id, scope_type, scope_key)
);

CREATE TABLE IF NOT EXISTS document_lifecycle_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  matter_id TEXT NULL,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  triggered_by_user_id TEXT NULL,
  trigger_event TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB NULL,
  last_error_code TEXT NULL,
  last_error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_lifecycle_jobs_tenant_status
  ON document_lifecycle_jobs (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS document_reconciliation_findings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  matter_id TEXT NULL,
  provider_item_id TEXT NULL,
  scope_identifier TEXT NOT NULL,
  finding_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  status TEXT NOT NULL DEFAULT 'open',
  intended_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  actual_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  remediated_at TIMESTAMPTZ NULL,
  remediated_by_user_id TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_document_reconciliation_findings_tenant_status
  ON document_reconciliation_findings (tenant_id, status, detected_at DESC);

CREATE TABLE IF NOT EXISTS document_store_audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_user_id TEXT NULL,
  identity_used TEXT NOT NULL,
  trigger_event TEXT NOT NULL,
  action TEXT NOT NULL,
  matter_id TEXT NULL,
  store_id TEXT NULL,
  library_id TEXT NULL,
  provider_item_id TEXT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_document_store_audit_events_tenant_occurred
  ON document_store_audit_events (tenant_id, occurred_at DESC);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS document_store_audit_events;
DROP TABLE IF EXISTS document_reconciliation_findings;
DROP TABLE IF EXISTS document_lifecycle_jobs;
DROP TABLE IF EXISTS document_store_folder_scopes;
DROP TABLE IF EXISTS matter_document_locations;
DROP TABLE IF EXISTS person_entra_identities;
`.trim(),
};

export const KEY_DATES_MIGRATION_0003: TenantMigrationDefinition = {
  version: '0003',
  name: '0003_key_dates_expand',
  description:
    'Expand-phase migration creating tenant-scoped key_dates, key_date_not_applicable, key_date_reminder_states, key_date_calendar_syncs, and key_date_audit_events tables.',
  tablesChanged: [
    'key_dates',
    'key_date_not_applicable',
    'key_date_reminder_states',
    'key_date_calendar_syncs',
    'key_date_audit_events',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS key_dates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  matter_id TEXT NULL,
  enquiry_id TEXT NULL,
  key_date_type_id TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  due_date DATE NOT NULL,
  due_time TEXT NULL,
  is_critical BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  team_id TEXT NOT NULL,
  responsible_person_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  calculation_json JSONB NULL,
  verification_json JSONB NOT NULL,
  outcome_json JSONB NULL,
  supersedes_key_date_id TEXT NULL REFERENCES key_dates(id),
  superseded_by_key_date_id TEXT NULL REFERENCES key_dates(id),
  notes TEXT NULL,
  source_document_id TEXT NULL,
  created_by_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT chk_key_dates_entity CHECK (
    (matter_id IS NOT NULL AND enquiry_id IS NULL) OR
    (matter_id IS NULL AND enquiry_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_key_dates_tenant_matter
  ON key_dates (tenant_id, matter_id);

CREATE INDEX IF NOT EXISTS idx_key_dates_tenant_enquiry
  ON key_dates (tenant_id, enquiry_id);

CREATE INDEX IF NOT EXISTS idx_key_dates_tenant_team_due
  ON key_dates (tenant_id, team_id, due_date);

CREATE TABLE IF NOT EXISTS key_date_not_applicable (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  key_date_type_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  recorded_by_id TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  UNIQUE (tenant_id, matter_id, key_date_type_id)
);

CREATE TABLE IF NOT EXISTS key_date_reminder_states (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  key_date_id TEXT NOT NULL UNIQUE REFERENCES key_dates(id),
  task_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  reminder_schedule_id TEXT NOT NULL,
  current_stage_days_before INTEGER NOT NULL,
  stage_entered_at TIMESTAMPTZ NOT NULL,
  acknowledged_by_id TEXT NULL,
  acknowledged_at TIMESTAMPTZ NULL,
  escalation_level INTEGER NOT NULL DEFAULT 0,
  last_notified_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_key_date_reminder_states_idempotency UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS key_date_calendar_syncs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  key_date_id TEXT NOT NULL UNIQUE REFERENCES key_dates(id),
  state TEXT NOT NULL,
  external_events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_synced_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS key_date_audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  action TEXT NOT NULL,
  key_date_id TEXT NULL,
  matter_id TEXT NULL,
  enquiry_id TEXT NULL,
  actor_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  reason TEXT NULL,
  before_json JSONB NULL,
  after_json JSONB NULL,
  correlation_id TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_key_date_audit_events_tenant_key_date
  ON key_date_audit_events (tenant_id, key_date_id, occurred_at DESC);
`.trim(),
  downSql: `
-- Audit table key_date_audit_events is intentionally retained on rollback to preserve immutable regulatory audit history (ADR-0022).
DROP TABLE IF EXISTS key_date_calendar_syncs;
DROP TABLE IF EXISTS key_date_reminder_states;
DROP TABLE IF EXISTS key_date_not_applicable;
DROP INDEX IF EXISTS idx_key_dates_tenant_team_due;
DROP INDEX IF EXISTS idx_key_dates_tenant_enquiry;
DROP INDEX IF EXISTS idx_key_dates_tenant_matter;
DROP TABLE IF EXISTS key_dates;
`.trim(),
};

export const KEY_DATES_REMINDER_LAST_SKIPPED_REASON_MIGRATION_0004: TenantMigrationDefinition = {
  version: '0004',
  name: '0004_key_date_reminder_last_skipped_reason_expand',
  description:
    'Adds nullable last_skipped_reason column with CHECK constraint to key_date_reminder_states so skipped reminder reasons (no_permitted_assignees, missing_matter) persist across tenant databases.',
  tablesChanged: ['key_date_reminder_states'],
  dependsOn: ['0003'],
  upSql: `
ALTER TABLE key_date_reminder_states
  ADD COLUMN IF NOT EXISTS last_skipped_reason TEXT NULL
  CONSTRAINT chk_key_date_reminder_states_last_skipped_reason
  CHECK (last_skipped_reason IS NULL OR last_skipped_reason IN ('no_permitted_assignees', 'missing_matter'));
`.trim(),
  downSql: `
ALTER TABLE key_date_reminder_states
  DROP CONSTRAINT IF EXISTS chk_key_date_reminder_states_last_skipped_reason;
ALTER TABLE key_date_reminder_states
  DROP COLUMN IF EXISTS last_skipped_reason;
`.trim(),
};

export const KEY_DATES_MATTER_RESTRICTIONS_MIGRATION_0005: TenantMigrationDefinition = {
  version: '0005',
  name: '0005_key_dates_matter_restrictions_expand',
  description:
    'Adds matter_restriction_metadata and key_dates_tenant_configs tables so restricted/staff matter visibility and per-tenant key date configuration overrides persist in PostgreSQL.',
  tablesChanged: ['matter_restriction_metadata', 'key_dates_tenant_configs'],
  dependsOn: ['0003'],
  upSql: `
CREATE TABLE IF NOT EXISTS matter_restriction_metadata (
  tenant_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  is_restricted BOOLEAN NOT NULL DEFAULT FALSE,
  restricted_access_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, matter_id)
);

CREATE TABLE IF NOT EXISTS key_dates_tenant_configs (
  tenant_id TEXT PRIMARY KEY,
  config_json JSONB NOT NULL,
  updated_by_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS key_dates_tenant_configs;
DROP TABLE IF EXISTS matter_restriction_metadata;
`.trim(),
};

export const DOCUMENT_GENERATION_TENANT_CONFIG_MIGRATION_0006: TenantMigrationDefinition = {
  version: '0006',
  name: '0006_document_generation_tenant_config_expand',
  description:
    'Adds document_generation_tenant_configs and document_store_tenant_configs tables for per-tenant runtime configuration overrides and decouples generated documents historical template references.',
  tablesChanged: [
    'document_generation_tenant_configs',
    'document_store_tenant_configs',
    'documents',
  ],
  dependsOn: ['0001', '0002'],
  upSql: `
CREATE TABLE IF NOT EXISTS document_generation_tenant_configs (
  tenant_id TEXT PRIMARY KEY,
  config_json JSONB NOT NULL,
  updated_by_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS document_store_tenant_configs (
  tenant_id TEXT PRIMARY KEY,
  config_json JSONB NOT NULL,
  updated_by_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS documents_template_id_fkey,
  DROP CONSTRAINT IF EXISTS documents_template_version_id_fkey;
`.trim(),
  // R434: the upSql drops the documents -> template foreign keys, so the downSql restores them.
  // NOT VALID keeps the rollback safe when rows written after 0006 no longer satisfy them.
  downSql: `
DROP TABLE IF EXISTS document_store_tenant_configs;
DROP TABLE IF EXISTS document_generation_tenant_configs;

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS documents_template_id_fkey,
  DROP CONSTRAINT IF EXISTS documents_template_version_id_fkey;
ALTER TABLE documents
  ADD CONSTRAINT documents_template_id_fkey
    FOREIGN KEY (template_id) REFERENCES document_templates(id) NOT VALID,
  ADD CONSTRAINT documents_template_version_id_fkey
    FOREIGN KEY (template_version_id) REFERENCES document_template_versions(id) NOT VALID;
`.trim(),
  // Checksum recorded before R434 corrected the downSql (the upSql is unchanged).
  acceptedPriorChecksums: [
    'a2f39b9403c1dbd0e15f81f52150b804fec75196bcd5e352b6db8d4a3424cf54',
  ],
};

export const FIRM_AUDIT_LOG_MIGRATION_0007: TenantMigrationDefinition = {
  version: '0007',
  name: '0007_firm_audit_log_expand',
  description:
    'Expand-phase migration creating append-only firm-wide audit_entries table, per-tenant audit/key-date sequences, and record/chronological indexes with SELECT/INSERT-only tenant-role privileges (ADR 0028, S0-15, R413).',
  tablesChanged: ['audit_entries'],
  dependsOn: ['0006'],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS tenant_audit_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_key_date_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS audit_entries (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq BIGSERIAL NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  action TEXT NOT NULL,
  field TEXT NULL,
  old_value TEXT NULL,
  new_value TEXT NULL,
  reason TEXT NULL,
  by_id TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  at_iso TEXT NOT NULL,
  snapshot_json JSONB NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_audit_entries_tenant_at
  ON audit_entries (tenant_id, at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_audit_entries_tenant_record
  ON audit_entries (tenant_id, record_type, record_id, at DESC);

DO $$
DECLARE
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF v_role IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE ALL ON TABLE public.audit_entries FROM %I', v_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE public.audit_entries TO %I', v_role);
    EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.tenant_audit_id_seq, public.tenant_key_date_id_seq, public.audit_entries_seq_seq TO %I', v_role);
  END IF;
END $$;
`.trim(),
  downSql: `
DROP INDEX IF EXISTS idx_audit_entries_tenant_record;
DROP INDEX IF EXISTS idx_audit_entries_tenant_at;
DROP TABLE IF EXISTS audit_entries;
DROP SEQUENCE IF EXISTS tenant_key_date_id_seq;
DROP SEQUENCE IF EXISTS tenant_audit_id_seq;
`.trim(),
};

/**
 * R453: lets the web app's demo reset clear the audit log under the tenant role, without the
 * migrate identity. The function exists only in non-live databases and refuses again at run time
 * if the database is a `_live` one. The tenant role keeps SELECT and INSERT only on audit_entries.
 */
export const NON_LIVE_AUDIT_RESET_MIGRATION_0008: TenantMigrationDefinition = {
  version: '0008',
  name: '0008_non_live_audit_reset_function',
  description:
    'Expand-phase migration adding the SECURITY DEFINER public.reset_non_live_audit_log(text) function in non-live tenant databases only, executable by the tenant role, so demo reset never needs the migrate identity, plus idx_audit_entries_tenant_seq and sequence privilege tightening (S0-15, R451, R453, R460).',
  tablesChanged: [],
  dependsOn: ['0007'],
  upSql: `
CREATE INDEX IF NOT EXISTS idx_audit_entries_tenant_seq
  ON public.audit_entries (tenant_id, seq DESC);

DO $do$
DECLARE
  v_suffix TEXT := substring(current_database() from '^pg_tenant_(.+)$');
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE UPDATE ON ALL SEQUENCES IN SCHEMA public FROM %I', v_role);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', v_role);
    EXECUTE format('GRANT UPDATE ON SEQUENCE public.tenant_audit_id_seq TO %I', v_role);
  END IF;
  IF v_suffix IS NULL OR right(v_suffix, 5) = '_live' THEN
    RETURN;
  END IF;
  EXECUTE $fn$
    CREATE OR REPLACE FUNCTION public.reset_non_live_audit_log(p_tenant_id TEXT)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $body$
    BEGIN
      IF right(current_database(), 5) = '_live' THEN
        RAISE EXCEPTION 'LIVE_AUDIT_RESET_FORBIDDEN: Immutable audit_entries cannot be cleared in the live environment.'
          USING ERRCODE = '42501';
      END IF;
      DELETE FROM public.audit_entries WHERE tenant_id = p_tenant_id;
      PERFORM setval('public.tenant_audit_id_seq', 1, false);
    END
    $body$
  $fn$;
  EXECUTE 'REVOKE ALL ON FUNCTION public.reset_non_live_audit_log(TEXT) FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.reset_non_live_audit_log(TEXT) TO %I', v_role);
  END IF;
END
$do$;
`.trim(),
  downSql: `
DROP FUNCTION IF EXISTS public.reset_non_live_audit_log(TEXT);
DROP INDEX IF EXISTS public.idx_audit_entries_tenant_seq;
`.trim(),
};

export const PARTIES_AND_MATTERS_MIGRATION_0009: TenantMigrationDefinition = {
  version: '0009',
  name: '0009_parties_and_matters_expand',
  description:
    'Expand-phase migration creating people, person_emails, organisations, person_organisation_links, notes, merge_history, matters (with row_version optimistic concurrency), matter_parties, matter_number_sequences, tenant_record_sequences, and per-tenant sequences (ADR 0028, S0-16, B6, R408, R409, R410, R448).',
  tablesChanged: [
    'tenant_record_sequences',
    'matter_number_sequences',
    'people',
    'person_emails',
    'organisations',
    'person_organisation_links',
    'notes',
    'merge_history',
    'matters',
    'matter_parties',
  ],
  dependsOn: ['0008'],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS tenant_person_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_organisation_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_link_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_note_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_merge_history_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_matter_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_matter_number_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS tenant_record_sequences (
  tenant_id TEXT NOT NULL,
  counter_key TEXT NOT NULL,
  last_value BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, counter_key)
);

CREATE TABLE IF NOT EXISTS matter_number_sequences (
  tenant_id TEXT NOT NULL,
  prefix TEXT NOT NULL,
  last_number BIGINT NOT NULL CHECK (last_number >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, prefix)
);

CREATE TABLE IF NOT EXISTS people (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  preferred_name TEXT NOT NULL DEFAULT '',
  other_names TEXT NOT NULL DEFAULT '',
  surname TEXT NOT NULL DEFAULT '',
  title_id TEXT NULL,
  date_of_birth TEXT NULL,
  is_employee BOOLEAN NOT NULL DEFAULT FALSE,
  employee_role_id TEXT NULL,
  app_role TEXT NULL,
  entra_object_id TEXT NULL,
  primary_email_lower TEXT NULL,
  job_title TEXT NOT NULL DEFAULT '',
  department_id TEXT NULL,
  office_id TEXT NULL,
  supervisor_id TEXT NULL,
  is_fee_earner BOOLEAN NOT NULL DEFAULT FALSE,
  default_hourly_rate_gbp NUMERIC(12,2) NULL,
  client_status_id TEXT NULL,
  aml_status_id TEXT NULL,
  id_verified_on TEXT NULL,
  id_expiry_date TEXT NULL,
  created_from_enquiry_id TEXT NULL,
  merged_into_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  emails_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  phones_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  addresses_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  relationship_role_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  roles_json JSONB NULL,
  permission_overrides_json JSONB NULL,
  dismissed_duplicate_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  employment_json JSONB NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_people_tenant_entra_oid
  ON people (tenant_id, entra_object_id)
  WHERE entra_object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_people_tenant_surname
  ON people (tenant_id, lower(surname), lower(first_name));

CREATE INDEX IF NOT EXISTS idx_people_tenant_employee
  ON people (tenant_id, is_employee)
  WHERE merged_into_id IS NULL;

CREATE TABLE IF NOT EXISTS person_emails (
  tenant_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  email_lower TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('contact_email', 'firm_work_email')),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, person_id, email_lower, source),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_person_emails_tenant_active
  ON person_emails (tenant_id, email_lower)
  WHERE active = TRUE;

CREATE TABLE IF NOT EXISTS organisations (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  legal_name TEXT NOT NULL DEFAULT '',
  trading_name TEXT NOT NULL DEFAULT '',
  organisation_type_id TEXT NULL,
  company_number TEXT NOT NULL DEFAULT '',
  vat_number TEXT NOT NULL DEFAULT '',
  client_reference TEXT NOT NULL DEFAULT '',
  general_email TEXT NOT NULL DEFAULT '',
  main_phone TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  parent_organisation_id TEXT NULL,
  relationship_partner_id TEXT NULL,
  conflict_status TEXT NULL,
  aml_status_id TEXT NULL,
  client_status_id TEXT NULL,
  created_from_enquiry_id TEXT NULL,
  merged_into_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  registered_address_json JSONB NULL,
  trading_address_json JSONB NULL,
  relationship_type_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  sector_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  dismissed_duplicate_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_organisations_tenant_name
  ON organisations (tenant_id, lower(legal_name));

CREATE INDEX IF NOT EXISTS idx_organisations_tenant_company_no
  ON organisations (tenant_id, company_number)
  WHERE company_number <> '';

CREATE INDEX IF NOT EXISTS idx_organisations_tenant_parent
  ON organisations (tenant_id, parent_organisation_id)
  WHERE parent_organisation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS person_organisation_links (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  organisation_id TEXT NOT NULL,
  job_title TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  role_within_organisation TEXT NOT NULL DEFAULT '',
  is_primary_contact BOOLEAN NOT NULL DEFAULT FALSE,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  start_date TEXT NULL,
  end_date TEXT NULL,
  contact_status_id TEXT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  contact_role_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_po_links_tenant_person
  ON person_organisation_links (tenant_id, person_id);

CREATE INDEX IF NOT EXISTS idx_po_links_tenant_org
  ON person_organisation_links (tenant_id, organisation_id);

CREATE TABLE IF NOT EXISTS notes (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'standard',
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  created_by_id TEXT NOT NULL,
  merged_from_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_notes_tenant_record
  ON notes (tenant_id, record_type, record_id, created_at DESC);

CREATE TABLE IF NOT EXISTS merge_history (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  survivor_id TEXT NOT NULL,
  merged_id TEXT NOT NULL,
  merged_by_id TEXT NOT NULL,
  merged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_merge_history_tenant_survivor
  ON merge_history (tenant_id, record_type, survivor_id);

CREATE INDEX IF NOT EXISTS idx_merge_history_tenant_merged
  ON merge_history (tenant_id, record_type, merged_id);

CREATE TABLE IF NOT EXISTS matters (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  row_version INTEGER NOT NULL DEFAULT 1,
  matter_number TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  client_type TEXT NOT NULL DEFAULT 'organisation',
  client_id TEXT NOT NULL DEFAULT '',
  instructing_contact_id TEXT NULL,
  billing_contact_id TEXT NULL,
  referrer_person_id TEXT NULL,
  referrer_organisation_id TEXT NULL,
  legal_entity_id TEXT NULL,
  department_id TEXT NULL,
  team_id TEXT NULL,
  office_id TEXT NULL,
  practice_area_id TEXT NOT NULL DEFAULT '',
  work_type_subcategory_id TEXT NOT NULL DEFAULT '',
  status_id TEXT NOT NULL DEFAULT '',
  stage_group_id TEXT NULL,
  current_stage_id TEXT NOT NULL DEFAULT '',
  responsible_partner_id TEXT NULL,
  responsible_fee_earner_id TEXT NULL,
  supervisor_id TEXT NULL,
  risk_rating_id TEXT NOT NULL DEFAULT '',
  conflict_check_status TEXT NOT NULL DEFAULT '',
  conflict_cleared_by_id TEXT NULL,
  is_staff_matter BOOLEAN NOT NULL DEFAULT FALSE,
  has_ethical_wall BOOLEAN NOT NULL DEFAULT FALSE,
  source_enquiry_id TEXT NULL,
  source_quote_id TEXT NULL,
  opened_on TEXT NULL,
  closed_on TEXT NULL,
  destruction_date TEXT NULL,
  engagement_letter_status TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  additional_client_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  restricted_access_user_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  custom_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  conflict_check_record_json JSONB NULL,
  risk_assessment_json JSONB NULL,
  costs_json JSONB NULL,
  opening_record_json JSONB NULL,
  milestones_json JSONB NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_matters_tenant_number
  ON matters (tenant_id, matter_number);

CREATE INDEX IF NOT EXISTS idx_matters_tenant_client
  ON matters (tenant_id, client_id);

CREATE INDEX IF NOT EXISTS idx_matters_tenant_status
  ON matters (tenant_id, status_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_matters_tenant_fee_earner
  ON matters (tenant_id, responsible_fee_earner_id);

CREATE INDEX IF NOT EXISTS idx_matters_tenant_restricted
  ON matters (tenant_id, is_staff_matter, has_ethical_wall);

CREATE TABLE IF NOT EXISTS matter_parties (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  entity_type TEXT NULL,
  entity_id TEXT NULL,
  relationship_id TEXT NULL,
  capacity_id TEXT NULL,
  reference TEXT NULL,
  acting_solicitor_organisation_id TEXT NULL,
  acting_solicitor_person_id TEXT NULL,
  notes TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id) REFERENCES matters (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_matter_parties_tenant_matter
  ON matter_parties (tenant_id, matter_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_matter_parties_tenant_entity
  ON matter_parties (tenant_id, entity_type, entity_id);
`.trim(),
  downSql: `
DROP INDEX IF EXISTS idx_matter_parties_tenant_entity;
DROP INDEX IF EXISTS idx_matter_parties_tenant_matter;
DROP TABLE IF EXISTS matter_parties;

DROP INDEX IF EXISTS idx_matters_tenant_restricted;
DROP INDEX IF EXISTS idx_matters_tenant_fee_earner;
DROP INDEX IF EXISTS idx_matters_tenant_status;
DROP INDEX IF EXISTS idx_matters_tenant_client;
DROP INDEX IF EXISTS idx_matters_tenant_number;
DROP TABLE IF EXISTS matters;

DROP INDEX IF EXISTS idx_merge_history_tenant_merged;
DROP INDEX IF EXISTS idx_merge_history_tenant_survivor;
DROP TABLE IF EXISTS merge_history;

DROP INDEX IF EXISTS idx_notes_tenant_record;
DROP TABLE IF EXISTS notes;

DROP INDEX IF EXISTS idx_po_links_tenant_org;
DROP INDEX IF EXISTS idx_po_links_tenant_person;
DROP TABLE IF EXISTS person_organisation_links;

DROP INDEX IF EXISTS idx_organisations_tenant_parent;
DROP INDEX IF EXISTS idx_organisations_tenant_company_no;
DROP INDEX IF EXISTS idx_organisations_tenant_name;
DROP TABLE IF EXISTS organisations;

DROP INDEX IF EXISTS idx_person_emails_tenant_active;
DROP TABLE IF EXISTS person_emails;

DROP INDEX IF EXISTS idx_people_tenant_employee;
DROP INDEX IF EXISTS idx_people_tenant_surname;
DROP INDEX IF EXISTS idx_people_tenant_entra_oid;
DROP TABLE IF EXISTS people;

DROP TABLE IF EXISTS matter_number_sequences;
DROP TABLE IF EXISTS tenant_record_sequences;

DROP SEQUENCE IF EXISTS tenant_matter_number_seq;
DROP SEQUENCE IF EXISTS tenant_matter_id_seq;
DROP SEQUENCE IF EXISTS tenant_merge_history_id_seq;
DROP SEQUENCE IF EXISTS tenant_note_id_seq;
DROP SEQUENCE IF EXISTS tenant_link_id_seq;
DROP SEQUENCE IF EXISTS tenant_organisation_id_seq;
DROP SEQUENCE IF EXISTS tenant_person_id_seq;
`.trim(),
};

export const INTAKE_QUOTES_TASKS_MIGRATION_0010: TenantMigrationDefinition = {
  version: '0010',
  name: '0010_intake_quotes_tasks_expand',
  description:
    'Creates tenant-scoped tables and sequences for enquiries, quotes, tasks, task_linked_records, notifications, sign_offs, and recently_viewed (S0-17a).',
  dependsOn: ['0009'],
  tablesChanged: [
    'enquiries',
    'quotes',
    'quote_reference_sequences',
    'tasks',
    'task_linked_records',
    'notifications',
    'sign_offs',
    'recently_viewed',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS tenant_enquiry_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_quote_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_task_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_notification_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS tenant_sign_off_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS enquiries (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reference TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'New',
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  email TEXT NULL,
  phone TEXT NULL,
  postcode TEXT NULL,
  calling_on_behalf_of TEXT NULL,
  organisation_name TEXT NULL,
  channel_id TEXT NULL,
  practice_area_id TEXT NULL,
  work_type_subcategory_id TEXT NULL,
  urgency_id TEXT NULL,
  assigned_team_id TEXT NULL,
  assigned_to_id TEXT NULL,
  taken_by_id TEXT NULL,
  created_by_id TEXT NULL,
  updated_by_id TEXT NULL,
  linked_person_id TEXT NULL,
  linked_organisation_id TEXT NULL,
  referrer_person_id TEXT NULL,
  referred_to_organisation_id TEXT NULL,
  converted_matter_id TEXT NULL,
  close_reason_id TEXT NULL,
  privacy_notice_given BOOLEAN NOT NULL DEFAULT FALSE,
  received_at TIMESTAMPTZ NOT NULL,
  first_contact_due_at TIMESTAMPTZ NULL,
  closed_at TIMESTAMPTZ NULL,
  anonymised_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  summary_and_notes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  contact_log_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  conflict_snapshot_json JSONB NULL,
  key_dates_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_status
  ON enquiries (tenant_id, status, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_team
  ON enquiries (tenant_id, assigned_team_id, status);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_assignee
  ON enquiries (tenant_id, assigned_to_id, status);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_linked_person
  ON enquiries (tenant_id, linked_person_id);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_linked_org
  ON enquiries (tenant_id, linked_organisation_id);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_converted_matter
  ON enquiries (tenant_id, converted_matter_id);

CREATE INDEX IF NOT EXISTS idx_enquiries_tenant_retention
  ON enquiries (tenant_id, status, closed_at);

CREATE TABLE IF NOT EXISTS quotes (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  quote_reference TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'Draft',
  fee_basis TEXT NOT NULL DEFAULT '',
  client_type TEXT NULL,
  client_person_id TEXT NULL,
  client_organisation_id TEXT NULL,
  prospect_name TEXT NULL,
  source_enquiry_id TEXT NULL,
  converted_matter_id TEXT NULL,
  practice_area_id TEXT NULL,
  work_type_subcategory_id TEXT NULL,
  prepared_by_id TEXT NULL,
  assigned_team_id TEXT NULL,
  fee_total_ex_vat_gbp NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_inc_vat_gbp NUMERIC(12,2) NOT NULL DEFAULT 0,
  payment_on_account_gbp NUMERIC(12,2) NULL,
  valid_until TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  outcome_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pricing_breakdown_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  follow_ups_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  version_history_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  conflict_decision_json JSONB NULL,
  custom_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_quotes_tenant_status
  ON quotes (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_quotes_tenant_enquiry
  ON quotes (tenant_id, source_enquiry_id);

CREATE INDEX IF NOT EXISTS idx_quotes_tenant_converted_matter
  ON quotes (tenant_id, converted_matter_id);

CREATE INDEX IF NOT EXISTS idx_quotes_tenant_reference
  ON quotes (tenant_id, quote_reference);

CREATE TABLE IF NOT EXISTS quote_reference_sequences (
  tenant_id TEXT NOT NULL,
  year INTEGER NOT NULL,
  last_number BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, year)
);

CREATE TABLE IF NOT EXISTS tasks (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reference TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'To do',
  task_type_id TEXT NULL,
  priority_id TEXT NULL,
  due_at TEXT NULL,
  assigned_team_id TEXT NULL,
  assigned_person_id TEXT NULL,
  multi_assignee_mode TEXT NULL,
  linked_key_date_id TEXT NULL,
  system_key TEXT NULL,
  auto_trigger TEXT NULL,
  created_by_id TEXT NULL,
  updated_by_id TEXT NULL,
  completed_by_id TEXT NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assigned_person_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  linked_records_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  comments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  checklist_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_tenant_status_due
  ON tasks (tenant_id, status, due_at);

CREATE INDEX IF NOT EXISTS idx_tasks_tenant_team
  ON tasks (tenant_id, assigned_team_id, status);

CREATE INDEX IF NOT EXISTS idx_tasks_tenant_person
  ON tasks (tenant_id, assigned_person_id, status);

CREATE TABLE IF NOT EXISTS task_linked_records (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, task_id, record_type, record_id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_linked_records_tenant_target
  ON task_linked_records (tenant_id, record_type, record_id);

CREATE TABLE IF NOT EXISTS notifications (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  href TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  by_id TEXT NULL,
  read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_notifications_tenant_user_created
  ON notifications (tenant_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sign_offs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  matter_id TEXT NULL,
  matter_number TEXT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  requested_by_id TEXT NULL,
  assigned_approver_id TEXT NULL,
  decided_by_id TEXT NULL,
  amount_gbp NUMERIC(12,2) NULL,
  requested_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ NULL,
  discussion_note TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_sign_offs_tenant_status_matter
  ON sign_offs (tenant_id, status, matter_id);

CREATE TABLE IF NOT EXISTS recently_viewed (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id)
);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS recently_viewed;

DROP INDEX IF EXISTS idx_sign_offs_tenant_status_matter;
DROP TABLE IF EXISTS sign_offs;

DROP INDEX IF EXISTS idx_notifications_tenant_user_created;
DROP TABLE IF EXISTS notifications;

DROP INDEX IF EXISTS idx_task_linked_records_tenant_target;
DROP TABLE IF EXISTS task_linked_records;

DROP INDEX IF EXISTS idx_tasks_tenant_person;
DROP INDEX IF EXISTS idx_tasks_tenant_team;
DROP INDEX IF EXISTS idx_tasks_tenant_status_due;
DROP TABLE IF EXISTS tasks;

DROP TABLE IF EXISTS quote_reference_sequences;

DROP INDEX IF EXISTS idx_quotes_tenant_reference;
DROP INDEX IF EXISTS idx_quotes_tenant_converted_matter;
DROP INDEX IF EXISTS idx_quotes_tenant_enquiry;
DROP INDEX IF EXISTS idx_quotes_tenant_status;
DROP TABLE IF EXISTS quotes;

DROP INDEX IF EXISTS idx_enquiries_tenant_retention;
DROP INDEX IF EXISTS idx_enquiries_tenant_converted_matter;
DROP INDEX IF EXISTS idx_enquiries_tenant_linked_org;
DROP INDEX IF EXISTS idx_enquiries_tenant_linked_person;
DROP INDEX IF EXISTS idx_enquiries_tenant_assignee;
DROP INDEX IF EXISTS idx_enquiries_tenant_team;
DROP INDEX IF EXISTS idx_enquiries_tenant_status;
DROP TABLE IF EXISTS enquiries;

DROP SEQUENCE IF EXISTS tenant_sign_off_id_seq;
DROP SEQUENCE IF EXISTS tenant_notification_id_seq;
DROP SEQUENCE IF EXISTS tenant_task_id_seq;
DROP SEQUENCE IF EXISTS tenant_quote_id_seq;
DROP SEQUENCE IF EXISTS tenant_enquiry_id_seq;
`.trim(),
};

export const HR_TEAMS_AND_RBAC_MIGRATION_0011: TenantMigrationDefinition = {
  version: '0011',
  name: '0011_hr_teams_and_rbac_expand',
  description:
    'Creates tenant-scoped tables and sequences for teams, employee_employment_records (ON DELETE RESTRICT), employee_sensitive_records (ON DELETE RESTRICT), employee_migration_reports, and tenant_rbac_configs (S0-17b).',
  dependsOn: ['0010'],
  tablesChanged: [
    'teams',
    'employee_employment_records',
    'employee_sensitive_records',
    'employee_migration_reports',
    'tenant_rbac_configs',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS tenant_team_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS teams (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_id TEXT NULL,
  updated_by_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  member_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  lead_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  practice_area_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_teams_tenant_active
  ON teams (tenant_id, active);

CREATE TABLE IF NOT EXISTS employee_employment_records (
  tenant_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  employment_status TEXT NULL,
  worker_type TEXT NULL,
  start_date TEXT NULL,
  leaving_date TEXT NULL,
  notice_end_date TEXT NULL,
  hr_retention_until TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  employment_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_emp_records_tenant_status
  ON employee_employment_records (tenant_id, employment_status);

CREATE TABLE IF NOT EXISTS employee_sensitive_records (
  tenant_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NULL,
  payroll_json JSONB NULL,
  sensitive_hr_json JSONB NULL,
  PRIMARY KEY (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS employee_migration_reports (
  tenant_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  report_json JSONB NULL,
  PRIMARY KEY (tenant_id)
);

CREATE TABLE IF NOT EXISTS tenant_rbac_configs (
  tenant_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NULL,
  rbac_override_json JSONB NULL,
  PRIMARY KEY (tenant_id)
);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS tenant_rbac_configs;
DROP TABLE IF EXISTS employee_migration_reports;
DROP TABLE IF EXISTS employee_sensitive_records;

DROP INDEX IF EXISTS idx_emp_records_tenant_status;
DROP TABLE IF EXISTS employee_employment_records;

DROP INDEX IF EXISTS idx_teams_tenant_active;
DROP TABLE IF EXISTS teams;

DROP SEQUENCE IF EXISTS tenant_team_id_seq;
`.trim(),
};

export const CATALOGUES_AND_CONFIG_MIGRATION_0012: TenantMigrationDefinition = {
  version: '0012',
  name: '0012_catalogues_and_config_expand',
  description:
    'Creates tenant-scoped tables for firm_profiles, choice_lists, choice_values, custom_field_definitions, and tenant_module_configs (S0-17c).',
  dependsOn: ['0011'],
  tablesChanged: [
    'firm_profiles',
    'choice_lists',
    'choice_values',
    'custom_field_definitions',
    'tenant_module_configs',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS firm_profiles (
  tenant_id TEXT NOT NULL,
  firm_id TEXT NOT NULL,
  is_clean_deployment BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  firm_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id)
);

CREATE TABLE IF NOT EXISTS choice_lists (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT NULL,
  allow_hierarchy BOOLEAN NOT NULL DEFAULT FALSE,
  system_locked BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE IF NOT EXISTS choice_values (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  list_key TEXT NOT NULL,
  code TEXT NULL,
  label TEXT NOT NULL,
  parent_id TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 1,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_choice_values_tenant_list
  ON choice_values (tenant_id, list_key, sort_order);

CREATE TABLE IF NOT EXISTS custom_field_definitions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  field_key TEXT NOT NULL,
  label TEXT NOT NULL,
  field_type TEXT NOT NULL,
  section TEXT NOT NULL,
  required BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'admin',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_custom_fields_tenant_type
  ON custom_field_definitions (tenant_id, record_type, sort_order);

CREATE TABLE IF NOT EXISTS tenant_module_configs (
  tenant_id TEXT NOT NULL,
  config_key TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NULL,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, config_key)
);
`.trim(),
  downSql: `
DROP TABLE IF EXISTS tenant_module_configs;

DROP INDEX IF EXISTS idx_custom_fields_tenant_type;
DROP TABLE IF EXISTS custom_field_definitions;

DROP INDEX IF EXISTS idx_choice_values_tenant_list;
DROP TABLE IF EXISTS choice_values;

DROP TABLE IF EXISTS choice_lists;
DROP TABLE IF EXISTS firm_profiles;
`.trim(),
};

export const PMS_PER_TENANT_MIGRATION_0013: TenantMigrationDefinition = {
  version: '0013',
  name: '0013_pms_per_tenant_expand',
  description:
    'Creates tenant-scoped tables for pms_links, pms_extract_metadata, per-tenant PMS extract tables, pms_matter_financials, and pms_credit_control_log (S0-18).',
  dependsOn: ['0012'],
  tablesChanged: [
    'pms_links',
    'pms_extract_metadata',
    'pms_fee_earners',
    'pms_clients',
    'pms_matters',
    'pms_matter_financials',
    'pms_fee_estimates',
    'pms_invoices',
    'pms_payments',
    'pms_time_entries',
    'pms_disbursements',
    'pms_client_account_entries',
    'pms_credit_control_log',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_pms_link_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS pms_links (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  onesquared_id TEXT NOT NULL,
  pms_code TEXT NOT NULL,
  match_status TEXT NOT NULL,
  confidence TEXT NOT NULL,
  match_reason TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  linked_by_id TEXT NULL,
  last_synced_at TIMESTAMPTZ NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pms_links_tenant_entity_osid
  ON pms_links (tenant_id, entity_type, onesquared_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pms_links_tenant_entity_code
  ON pms_links (tenant_id, entity_type, pms_code);

CREATE TABLE IF NOT EXISTS pms_extract_metadata (
  tenant_id TEXT NOT NULL,
  as_at_date TEXT NOT NULL,
  source_name TEXT NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id)
);

CREATE TABLE IF NOT EXISTS pms_fee_earners (
  tenant_id TEXT NOT NULL,
  fee_earner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  grade TEXT NOT NULL,
  department TEXT NOT NULL,
  office TEXT NOT NULL,
  charge_out_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, fee_earner_id)
);

CREATE TABLE IF NOT EXISTS pms_clients (
  tenant_id TEXT NOT NULL,
  client_code TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_type TEXT NOT NULL,
  company_number TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, client_code)
);

CREATE TABLE IF NOT EXISTS pms_matters (
  tenant_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  client_code TEXT NOT NULL,
  matter_description TEXT NOT NULL,
  department TEXT NOT NULL,
  work_type TEXT NOT NULL,
  responsible_partner_id TEXT NOT NULL,
  acting_fee_earner_id TEXT NOT NULL,
  billing_basis TEXT NOT NULL,
  fee_estimate DOUBLE PRECISION NOT NULL DEFAULT 0,
  matter_status TEXT NOT NULL,
  open_date TEXT NULL,
  close_date TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, matter_code)
);

CREATE INDEX IF NOT EXISTS idx_pms_matters_tenant_client
  ON pms_matters (tenant_id, client_code);

CREATE INDEX IF NOT EXISTS idx_pms_matters_tenant_fe
  ON pms_matters (tenant_id, acting_fee_earner_id);

CREATE TABLE IF NOT EXISTS pms_matter_financials (
  tenant_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  client_code TEXT NOT NULL,
  matter_description TEXT NOT NULL,
  department TEXT NOT NULL,
  work_type TEXT NOT NULL,
  responsible_partner_id TEXT NOT NULL,
  acting_fee_earner_id TEXT NOT NULL,
  billing_basis TEXT NOT NULL,
  matter_status TEXT NOT NULL,
  open_date TEXT NULL,
  close_date TEXT NULL,
  current_fee_estimate DOUBLE PRECISION NOT NULL DEFAULT 0,
  wip_hours DOUBLE PRECISION NOT NULL DEFAULT 0,
  wip_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_time_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  billed_fees_ex_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  billed_disb_ex_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  billed_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  billed_total_inc_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  cash_received DOUBLE PRECISION NOT NULL DEFAULT 0,
  outstanding_debt DOUBLE PRECISION NOT NULL DEFAULT 0,
  unbilled_disbursements DOUBLE PRECISION NOT NULL DEFAULT 0,
  client_account_balance DOUBLE PRECISION NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, matter_code)
);

CREATE INDEX IF NOT EXISTS idx_pms_fin_tenant_client
  ON pms_matter_financials (tenant_id, client_code);

CREATE INDEX IF NOT EXISTS idx_pms_fin_tenant_fe
  ON pms_matter_financials (tenant_id, acting_fee_earner_id);

CREATE TABLE IF NOT EXISTS pms_fee_estimates (
  tenant_id TEXT NOT NULL,
  estimate_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  estimate_date TEXT NOT NULL,
  estimated_fees_ex_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, estimate_id)
);

CREATE INDEX IF NOT EXISTS idx_pms_estimates_tenant_matter
  ON pms_fee_estimates (tenant_id, matter_code, version);

CREATE TABLE IF NOT EXISTS pms_invoices (
  tenant_id TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  client_code TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL,
  total_inc_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_pms_invoices_tenant_matter
  ON pms_invoices (tenant_id, matter_code, invoice_date DESC);

CREATE INDEX IF NOT EXISTS idx_pms_invoices_tenant_client
  ON pms_invoices (tenant_id, client_code);

CREATE TABLE IF NOT EXISTS pms_payments (
  tenant_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  client_code TEXT NOT NULL,
  payment_date TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, receipt_id)
);

CREATE INDEX IF NOT EXISTS idx_pms_payments_tenant_invoice
  ON pms_payments (tenant_id, invoice_number);

CREATE INDEX IF NOT EXISTS idx_pms_payments_tenant_matter
  ON pms_payments (tenant_id, matter_code);

CREATE INDEX IF NOT EXISTS idx_pms_payments_tenant_client
  ON pms_payments (tenant_id, client_code);

CREATE INDEX IF NOT EXISTS idx_pms_payments_tenant_date
  ON pms_payments (tenant_id, payment_date);

CREATE TABLE IF NOT EXISTS pms_time_entries (
  tenant_id TEXT NOT NULL,
  time_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  fee_earner_id TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  hours DOUBLE PRECISION NOT NULL DEFAULT 0,
  value DOUBLE PRECISION NOT NULL DEFAULT 0,
  billing_status TEXT NOT NULL,
  invoice_number TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, time_id)
);

CREATE INDEX IF NOT EXISTS idx_pms_time_tenant_matter
  ON pms_time_entries (tenant_id, matter_code, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_pms_time_tenant_fe
  ON pms_time_entries (tenant_id, fee_earner_id);

CREATE INDEX IF NOT EXISTS idx_pms_time_tenant_date
  ON pms_time_entries (tenant_id, entry_date DESC);

CREATE TABLE IF NOT EXISTS pms_disbursements (
  tenant_id TEXT NOT NULL,
  disbursement_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  amount_ex_vat DOUBLE PRECISION NOT NULL DEFAULT 0,
  billing_status TEXT NOT NULL,
  invoice_number TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, disbursement_id)
);

CREATE INDEX IF NOT EXISTS idx_pms_disb_tenant_matter
  ON pms_disbursements (tenant_id, matter_code, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_pms_disb_tenant_date
  ON pms_disbursements (tenant_id, entry_date DESC);

CREATE TABLE IF NOT EXISTS pms_client_account_entries (
  tenant_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  client_code TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  balance_after DOUBLE PRECISION NOT NULL DEFAULT 0,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_pms_client_acct_tenant_matter
  ON pms_client_account_entries (tenant_id, matter_code, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_pms_client_acct_tenant_client
  ON pms_client_account_entries (tenant_id, client_code);

CREATE INDEX IF NOT EXISTS idx_pms_client_acct_tenant_date
  ON pms_client_account_entries (tenant_id, entry_date DESC);

CREATE TABLE IF NOT EXISTS pms_credit_control_log (
  tenant_id TEXT NOT NULL,
  id BIGSERIAL NOT NULL,
  invoice_number TEXT NOT NULL,
  matter_code TEXT NOT NULL,
  action_type TEXT NOT NULL,
  notes TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_pms_cc_log_tenant_invoice
  ON pms_credit_control_log (tenant_id, invoice_number, id DESC);

CREATE INDEX IF NOT EXISTS idx_pms_cc_log_tenant_matter
  ON pms_credit_control_log (tenant_id, matter_code, id DESC);
`.trim(),
  downSql: `
DROP INDEX IF EXISTS idx_pms_cc_log_tenant_matter;
DROP INDEX IF EXISTS idx_pms_cc_log_tenant_invoice;
DROP TABLE IF EXISTS pms_credit_control_log;

DROP INDEX IF EXISTS idx_pms_client_acct_tenant_date;
DROP INDEX IF EXISTS idx_pms_client_acct_tenant_client;
DROP INDEX IF EXISTS idx_pms_client_acct_tenant_matter;
DROP TABLE IF EXISTS pms_client_account_entries;

DROP INDEX IF EXISTS idx_pms_disb_tenant_date;
DROP INDEX IF EXISTS idx_pms_disb_tenant_matter;
DROP TABLE IF EXISTS pms_disbursements;

DROP INDEX IF EXISTS idx_pms_time_tenant_date;
DROP INDEX IF EXISTS idx_pms_time_tenant_fe;
DROP INDEX IF EXISTS idx_pms_time_tenant_matter;
DROP TABLE IF EXISTS pms_time_entries;

DROP INDEX IF EXISTS idx_pms_payments_tenant_date;
DROP INDEX IF EXISTS idx_pms_payments_tenant_client;
DROP INDEX IF EXISTS idx_pms_payments_tenant_matter;
DROP INDEX IF EXISTS idx_pms_payments_tenant_invoice;
DROP TABLE IF EXISTS pms_payments;

DROP INDEX IF EXISTS idx_pms_invoices_tenant_client;
DROP INDEX IF EXISTS idx_pms_invoices_tenant_matter;
DROP TABLE IF EXISTS pms_invoices;

DROP INDEX IF EXISTS idx_pms_estimates_tenant_matter;
DROP TABLE IF EXISTS pms_fee_estimates;

DROP INDEX IF EXISTS idx_pms_fin_tenant_fe;
DROP INDEX IF EXISTS idx_pms_fin_tenant_client;
DROP TABLE IF EXISTS pms_matter_financials;

DROP INDEX IF EXISTS idx_pms_matters_tenant_fe;
DROP INDEX IF EXISTS idx_pms_matters_tenant_client;
DROP TABLE IF EXISTS pms_matters;

DROP TABLE IF EXISTS pms_clients;
DROP TABLE IF EXISTS pms_fee_earners;
DROP TABLE IF EXISTS pms_extract_metadata;

DROP INDEX IF EXISTS idx_pms_links_tenant_entity_code;
DROP INDEX IF EXISTS idx_pms_links_tenant_entity_osid;
DROP TABLE IF EXISTS pms_links;

DROP SEQUENCE IF EXISTS public.tenant_pms_link_id_seq;
`.trim(),
};

export const SCHEDULER_JOB_RUNS_MIGRATION_0014: TenantMigrationDefinition = {
  version: '0014',
  name: '0014_scheduler_job_runs_expand',
  description:
    'Create per-tenant job_runs table for daily scheduler and manual job execution tracking, advisory lock coordination, and once-per-local-day scheduled idempotency',
  tablesChanged: ['job_runs'],
  dependsOn: ['0013'],
  upSql: `
CREATE TABLE IF NOT EXISTS public.job_runs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  job_key TEXT NOT NULL,
  local_date TEXT NOT NULL,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('scheduled', 'manual')),
  triggered_by_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NULL,
  correlation_id TEXT NOT NULL,
  error_code TEXT NULL,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_job_runs_scheduled_once_per_day
  ON public.job_runs (tenant_id, job_key, local_date)
  WHERE status = 'succeeded' AND trigger_source = 'scheduled';

CREATE INDEX IF NOT EXISTS idx_job_runs_tenant_job_date_status
  ON public.job_runs (tenant_id, job_key, local_date, status);
`.trim(),
  downSql: `
DROP INDEX IF EXISTS public.idx_job_runs_tenant_job_date_status;
DROP INDEX IF EXISTS public.idx_job_runs_scheduled_once_per_day;
DROP TABLE IF EXISTS public.job_runs;
`.trim(),
};

export const TRANSITIONAL_BRIDGES_CONTRACT_MIGRATION_0015: TenantMigrationDefinition = {
  version: '0015',
  name: '0015_transitional_bridges_contract',
  description:
    'Drops transitional people.employment_json column and matter_restriction_metadata table after S0-16 and S0-17b cut-overs (ADR 0028, R408).',
  tablesChanged: ['people', 'matter_restriction_metadata'],
  dependsOn: ['0014'],
  upSql: `
ALTER TABLE people DROP COLUMN IF EXISTS employment_json;
DROP TABLE IF EXISTS matter_restriction_metadata;
`.trim(),
  downSql: `
CREATE TABLE IF NOT EXISTS matter_restriction_metadata (
  tenant_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  is_restricted BOOLEAN NOT NULL DEFAULT FALSE,
  restricted_access_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, matter_id)
);

INSERT INTO matter_restriction_metadata (tenant_id, matter_id, is_restricted, restricted_access_user_ids, updated_at)
SELECT tenant_id, id, (is_staff_matter OR has_ethical_wall), restricted_access_user_ids_json, updated_at
FROM matters
ON CONFLICT (tenant_id, matter_id) DO UPDATE SET
  is_restricted = EXCLUDED.is_restricted,
  restricted_access_user_ids = EXCLUDED.restricted_access_user_ids,
  updated_at = EXCLUDED.updated_at;

ALTER TABLE people ADD COLUMN IF NOT EXISTS employment_json JSONB NULL;

UPDATE people p
SET employment_json = e.employment_json
FROM employee_employment_records e
WHERE p.tenant_id = e.tenant_id AND p.id = e.person_id;
`.trim(),
};

export const NEGOTIATED_RATES_MIGRATION_0016: TenantMigrationDefinition = {
  version: '0016',
  name: '0016_negotiated_rates_expand',
  description:
    'Creates tenant-scoped client_rate_overrides and matter_rate_overrides tables and ID sequences for effective-dated 4-tier negotiated rate resolution (ADR 0034, S0-28a).',
  tablesChanged: ['client_rate_overrides', 'matter_rate_overrides'],
  dependsOn: ['0015'],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_client_rate_override_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS public.tenant_matter_rate_override_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.client_rate_overrides (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  client_type TEXT NOT NULL CHECK (client_type IN ('person', 'organisation')),
  client_id TEXT NOT NULL,
  practice_area_id TEXT NULL,
  grade_key TEXT NOT NULL,
  rate_minor_units BIGINT NOT NULL CHECK (rate_minor_units >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE INDEX IF NOT EXISTS idx_client_rate_overrides_lookup
  ON public.client_rate_overrides (tenant_id, client_id, grade_key, practice_area_id, effective_from, effective_to);

CREATE TABLE IF NOT EXISTS public.matter_rate_overrides (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  grade_key TEXT NOT NULL,
  rate_minor_units BIGINT NOT NULL CHECK (rate_minor_units >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id) REFERENCES public.matters (tenant_id, id) ON DELETE CASCADE,
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE INDEX IF NOT EXISTS idx_matter_rate_overrides_lookup
  ON public.matter_rate_overrides (tenant_id, matter_id, grade_key, effective_from, effective_to);
`.trim(),
  downSql: `
DROP INDEX IF EXISTS public.idx_matter_rate_overrides_lookup;
DROP TABLE IF EXISTS public.matter_rate_overrides;
DROP SEQUENCE IF EXISTS public.tenant_matter_rate_override_id_seq;

DROP INDEX IF EXISTS public.idx_client_rate_overrides_lookup;
DROP TABLE IF EXISTS public.client_rate_overrides;
DROP SEQUENCE IF EXISTS public.tenant_client_rate_override_id_seq;
`.trim(),
};

export const REGISTERS_ENGINE_MIGRATION_0017: TenantMigrationDefinition = {
  version: '0017',
  name: '0017_registers_engine_expand',
  description:
    'Creates tenant-scoped register_records, register_transitions, and register_reminder_states tables and sequences, and backfills sign_offs records into register_records (ADR 0032, S0-24).',
  tablesChanged: [
    'register_records',
    'register_transitions',
    'register_reminder_states',
  ],
  dependsOn: ['0016'],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_register_record_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS public.tenant_register_transition_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.register_records (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  register_type_key TEXT NOT NULL,
  reference TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  matter_id TEXT NULL,
  enquiry_id TEXT NULL,
  person_id TEXT NULL,
  organisation_id TEXT NULL,
  owner_id TEXT NULL,
  assigned_approver_id TEXT NULL,
  decided_by_id TEXT NULL,
  decided_at TIMESTAMPTZ NULL,
  due_at TIMESTAMPTZ NULL,
  review_at TIMESTAMPTZ NULL,
  reminder_schedule_days_json JSONB NULL,
  field_values_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  row_version INTEGER NOT NULL DEFAULT 1,
  created_by_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_register_records_tenant_type_status
  ON public.register_records (tenant_id, register_type_key, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_register_records_tenant_matter
  ON public.register_records (tenant_id, matter_id)
  WHERE matter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_register_records_tenant_due
  ON public.register_records (tenant_id, due_at)
  WHERE due_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_register_records_tenant_review
  ON public.register_records (tenant_id, review_at)
  WHERE review_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.register_transitions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  register_record_id TEXT NOT NULL,
  register_type_key TEXT NOT NULL,
  transition_key TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  comment TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_id TEXT NOT NULL,
  transitioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, register_record_id)
    REFERENCES public.register_records (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_register_transitions_tenant_record
  ON public.register_transitions (tenant_id, register_record_id, transitioned_at DESC);

CREATE TABLE IF NOT EXISTS public.register_reminder_states (
  tenant_id TEXT NOT NULL,
  register_record_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('due', 'review')),
  stage_days_before INTEGER NOT NULL,
  last_notified_at TIMESTAMPTZ NULL,
  last_skipped_reason TEXT NULL CHECK (
    last_skipped_reason IS NULL
    OR last_skipped_reason IN ('no_permitted_recipients', 'missing_matter', 'terminal_status')
  ),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, register_record_id, trigger_kind, stage_days_before),
  CONSTRAINT uq_register_reminder_states_idempotency UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, register_record_id)
    REFERENCES public.register_records (tenant_id, id)
    ON DELETE CASCADE
);

INSERT INTO public.register_records (
  tenant_id,
  id,
  register_type_key,
  reference,
  title,
  status,
  matter_id,
  owner_id,
  assigned_approver_id,
  decided_by_id,
  decided_at,
  field_values_json,
  row_version,
  created_by_id,
  created_at,
  updated_by_id,
  updated_at
)
SELECT
  s.tenant_id,
  s.id,
  CASE
    WHEN s.kind = 'undertaking' THEN 'undertaking'
    ELSE 'sign_off'
  END AS register_type_key,
  s.id AS reference,
  s.title,
  CASE
    WHEN s.kind = 'undertaking' THEN
      CASE s.status
        WHEN 'Approved' THEN 'discharged'
        WHEN 'Rejected' THEN 'cancelled'
        ELSE 'open'
      END
    ELSE
      CASE s.status
        WHEN 'Approved' THEN 'approved'
        WHEN 'Rejected' THEN 'rejected'
        WHEN 'Discussing' THEN 'discussing'
        ELSE 'pending_approval'
      END
  END AS status,
  s.matter_id,
  s.requested_by_id,
  CASE
    WHEN s.kind = 'undertaking' THEN NULL
    ELSE s.assigned_approver_id
  END AS assigned_approver_id,
  s.decided_by_id,
  s.decided_at,
  COALESCE(s.payload_json, '{}'::jsonb)
    || jsonb_strip_nulls(
      jsonb_build_object(
        'signOffKind', s.kind,
        'matterNumber', s.matter_number,
        'subtitle', s.subtitle,
        'amountGbp', s.amount_gbp,
        'discussionNote', s.discussion_note
      )
    ),
  1,
  COALESCE(s.requested_by_id, 'system'),
  s.requested_at,
  COALESCE(s.decided_by_id, s.requested_by_id, 'system'),
  COALESCE(s.decided_at, s.requested_at)
FROM public.sign_offs s
WHERE s.kind IN ('write_off', 'matter_opening', 'undertaking')
ON CONFLICT (tenant_id, id) DO NOTHING;
`.trim(),
  downSql: `
INSERT INTO public.sign_offs (
  tenant_id,
  id,
  kind,
  status,
  matter_id,
  matter_number,
  title,
  subtitle,
  requested_by_id,
  assigned_approver_id,
  decided_by_id,
  amount_gbp,
  requested_at,
  decided_at,
  discussion_note,
  payload_json
)
SELECT
  r.tenant_id,
  r.id,
  COALESCE(
    NULLIF(r.field_values_json->>'signOffKind', ''),
    CASE WHEN r.register_type_key = 'undertaking' THEN 'undertaking' ELSE 'write_off' END
  ) AS kind,
  CASE r.status
    WHEN 'approved' THEN 'Approved'
    WHEN 'discharged' THEN 'Approved'
    WHEN 'rejected' THEN 'Rejected'
    WHEN 'cancelled' THEN 'Rejected'
    WHEN 'discussing' THEN 'Discussing'
    ELSE 'Pending'
  END AS status,
  r.matter_id,
  NULLIF(r.field_values_json->>'matterNumber', ''),
  r.title,
  COALESCE(r.field_values_json->>'subtitle', ''),
  r.owner_id,
  r.assigned_approver_id,
  r.decided_by_id,
  CASE
    WHEN r.field_values_json ? 'amountGbp' AND r.field_values_json->>'amountGbp' ~ '^-?[0-9]+(\\.[0-9]+)?$'
    THEN (r.field_values_json->>'amountGbp')::numeric(12,2)
    ELSE NULL
  END AS amount_gbp,
  r.created_at,
  r.decided_at,
  NULLIF(r.field_values_json->>'discussionNote', ''),
  r.field_values_json - 'signOffKind' - 'matterNumber' - 'subtitle' - 'amountGbp' - 'discussionNote'
FROM public.register_records r
WHERE r.register_type_key = 'sign_off'
   OR (r.register_type_key = 'undertaking' AND r.field_values_json->>'signOffKind' = 'undertaking')
ON CONFLICT (tenant_id, id) DO UPDATE SET
  kind = EXCLUDED.kind,
  status = EXCLUDED.status,
  matter_id = EXCLUDED.matter_id,
  matter_number = EXCLUDED.matter_number,
  title = EXCLUDED.title,
  subtitle = EXCLUDED.subtitle,
  requested_by_id = EXCLUDED.requested_by_id,
  assigned_approver_id = EXCLUDED.assigned_approver_id,
  decided_by_id = EXCLUDED.decided_by_id,
  amount_gbp = EXCLUDED.amount_gbp,
  requested_at = EXCLUDED.requested_at,
  decided_at = EXCLUDED.decided_at,
  discussion_note = EXCLUDED.discussion_note,
  payload_json = EXCLUDED.payload_json;

DROP TABLE IF EXISTS public.register_reminder_states;
DROP INDEX IF EXISTS public.idx_register_transitions_tenant_record;
DROP TABLE IF EXISTS public.register_transitions;
DROP INDEX IF EXISTS public.idx_register_records_tenant_review;
DROP INDEX IF EXISTS public.idx_register_records_tenant_due;
DROP INDEX IF EXISTS public.idx_register_records_tenant_matter;
DROP INDEX IF EXISTS public.idx_register_records_tenant_type_status;
DROP TABLE IF EXISTS public.register_records;
DROP SEQUENCE IF EXISTS public.tenant_register_transition_id_seq;
DROP SEQUENCE IF EXISTS public.tenant_register_record_id_seq;
`.trim(),
};

export const TENANT_SEARCH_INDEXES_MIGRATION_0018: TenantMigrationDefinition = {
  version: '0018',
  name: '0018_tenant_search_indexes_expand',
  description:
    'Install pg_trgm extension in public schema and create IMMUTABLE GIN full-text and trigram indexes across searchable entity tables plus document_links lookup index.',
  dependsOn: ['0017'],
  tablesChanged: [
    'people',
    'person_emails',
    'organisations',
    'matters',
    'enquiries',
    'quotes',
    'tasks',
    'documents',
    'document_links',
    'key_dates',
    'register_records',
  ],
  upSql: `
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE INDEX IF NOT EXISTS idx_document_links_tenant_document
  ON public.document_links (tenant_id, document_id);

CREATE INDEX IF NOT EXISTS idx_search_people_fts
  ON public.people USING GIN (
    to_tsvector(
      'simple',
      COALESCE(first_name, '') || ' ' ||
      COALESCE(preferred_name, '') || ' ' ||
      COALESCE(other_names, '') || ' ' ||
      COALESCE(surname, '') || ' ' ||
      COALESCE(job_title, '') || ' ' ||
      COALESCE(primary_email_lower, '') || ' ' ||
      COALESCE(id, '')
    )
  )
  WHERE merged_into_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_search_people_trgm
  ON public.people USING GIN (
    (
      COALESCE(first_name, '') || ' ' ||
      COALESCE(preferred_name, '') || ' ' ||
      COALESCE(other_names, '') || ' ' ||
      COALESCE(surname, '') || ' ' ||
      COALESCE(job_title, '') || ' ' ||
      COALESCE(primary_email_lower, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  )
  WHERE merged_into_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_search_person_emails_trgm
  ON public.person_emails USING GIN (email_lower gin_trgm_ops)
  WHERE active = TRUE;

CREATE INDEX IF NOT EXISTS idx_search_organisations_fts
  ON public.organisations USING GIN (
    to_tsvector(
      'simple',
      COALESCE(legal_name, '') || ' ' ||
      COALESCE(trading_name, '') || ' ' ||
      COALESCE(company_number, '') || ' ' ||
      COALESCE(vat_number, '') || ' ' ||
      COALESCE(client_reference, '') || ' ' ||
      COALESCE(general_email, '') || ' ' ||
      COALESCE(main_phone, '') || ' ' ||
      COALESCE(website, '') || ' ' ||
      COALESCE(id, '')
    )
  )
  WHERE merged_into_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_search_organisations_trgm
  ON public.organisations USING GIN (
    (
      COALESCE(legal_name, '') || ' ' ||
      COALESCE(trading_name, '') || ' ' ||
      COALESCE(company_number, '') || ' ' ||
      COALESCE(vat_number, '') || ' ' ||
      COALESCE(client_reference, '') || ' ' ||
      COALESCE(general_email, '') || ' ' ||
      COALESCE(main_phone, '') || ' ' ||
      COALESCE(website, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  )
  WHERE merged_into_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_search_matters_fts
  ON public.matters USING GIN (
    to_tsvector(
      'simple',
      COALESCE(matter_number, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(work_type_subcategory_id, '') || ' ' ||
      COALESCE(status_id, '') || ' ' ||
      COALESCE(current_stage_id, '') || ' ' ||
      COALESCE(id, '')
    )
  )
  WHERE client_id <> 'O-KEYDATE-STUB';

CREATE INDEX IF NOT EXISTS idx_search_matters_trgm
  ON public.matters USING GIN (
    (
      COALESCE(matter_number, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(work_type_subcategory_id, '') || ' ' ||
      COALESCE(status_id, '') || ' ' ||
      COALESCE(current_stage_id, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  )
  WHERE client_id <> 'O-KEYDATE-STUB';

CREATE INDEX IF NOT EXISTS idx_search_enquiries_fts
  ON public.enquiries USING GIN (
    to_tsvector(
      'simple',
      COALESCE(reference, '') || ' ' ||
      COALESCE(first_name, '') || ' ' ||
      COALESCE(last_name, '') || ' ' ||
      COALESCE(email, '') || ' ' ||
      COALESCE(phone, '') || ' ' ||
      COALESCE(postcode, '') || ' ' ||
      COALESCE(calling_on_behalf_of, '') || ' ' ||
      COALESCE(organisation_name, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(summary_and_notes_json->>'matterSummary', '') || ' ' ||
      COALESCE(id, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_enquiries_trgm
  ON public.enquiries USING GIN (
    (
      COALESCE(reference, '') || ' ' ||
      COALESCE(first_name, '') || ' ' ||
      COALESCE(last_name, '') || ' ' ||
      COALESCE(email, '') || ' ' ||
      COALESCE(phone, '') || ' ' ||
      COALESCE(postcode, '') || ' ' ||
      COALESCE(calling_on_behalf_of, '') || ' ' ||
      COALESCE(organisation_name, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(summary_and_notes_json->>'matterSummary', '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  );

CREATE INDEX IF NOT EXISTS idx_search_quotes_fts
  ON public.quotes USING GIN (
    to_tsvector(
      'simple',
      COALESCE(quote_reference, '') || ' ' ||
      COALESCE(prospect_name, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(fee_basis, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(id, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_quotes_trgm
  ON public.quotes USING GIN (
    (
      COALESCE(quote_reference, '') || ' ' ||
      COALESCE(prospect_name, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(fee_basis, '') || ' ' ||
      COALESCE(practice_area_id, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  );

CREATE INDEX IF NOT EXISTS idx_search_tasks_fts
  ON public.tasks USING GIN (
    to_tsvector(
      'simple',
      COALESCE(reference, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(description, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(id, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_tasks_trgm
  ON public.tasks USING GIN (
    (
      COALESCE(reference, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(description, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  );

CREATE INDEX IF NOT EXISTS idx_search_documents_fts
  ON public.documents USING GIN (
    to_tsvector(
      'simple',
      COALESCE(title, '') || ' ' ||
      COALESCE(file_name, '') || ' ' ||
      COALESCE(document_type, '') || ' ' ||
      COALESCE(output_format, '') || ' ' ||
      COALESCE(template_name, '') || ' ' ||
      COALESCE(generated_by_name, '') || ' ' ||
      COALESCE(id, '')
    )
  )
  WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_search_documents_trgm
  ON public.documents USING GIN (
    (
      COALESCE(title, '') || ' ' ||
      COALESCE(file_name, '') || ' ' ||
      COALESCE(document_type, '') || ' ' ||
      COALESCE(output_format, '') || ' ' ||
      COALESCE(template_name, '') || ' ' ||
      COALESCE(generated_by_name, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  )
  WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_search_key_dates_fts
  ON public.key_dates USING GIN (
    to_tsvector(
      'simple',
      COALESCE(title, '') || ' ' ||
      COALESCE(category, '') || ' ' ||
      COALESCE(key_date_type_id, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(notes, '') || ' ' ||
      COALESCE(id, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_key_dates_trgm
  ON public.key_dates USING GIN (
    (
      COALESCE(title, '') || ' ' ||
      COALESCE(category, '') || ' ' ||
      COALESCE(key_date_type_id, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(notes, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  );

CREATE INDEX IF NOT EXISTS idx_search_register_records_fts
  ON public.register_records USING GIN (
    to_tsvector(
      'simple',
      COALESCE(reference, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(register_type_key, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(id, '')
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_register_records_trgm
  ON public.register_records USING GIN (
    (
      COALESCE(reference, '') || ' ' ||
      COALESCE(title, '') || ' ' ||
      COALESCE(register_type_key, '') || ' ' ||
      COALESCE(status, '') || ' ' ||
      COALESCE(id, '')
    ) gin_trgm_ops
  );
`.trim(),
  downSql: `
DROP INDEX IF EXISTS public.idx_search_register_records_trgm;
DROP INDEX IF EXISTS public.idx_search_register_records_fts;
DROP INDEX IF EXISTS public.idx_search_key_dates_trgm;
DROP INDEX IF EXISTS public.idx_search_key_dates_fts;
DROP INDEX IF EXISTS public.idx_search_documents_trgm;
DROP INDEX IF EXISTS public.idx_search_documents_fts;
DROP INDEX IF EXISTS public.idx_search_tasks_trgm;
DROP INDEX IF EXISTS public.idx_search_tasks_fts;
DROP INDEX IF EXISTS public.idx_search_quotes_trgm;
DROP INDEX IF EXISTS public.idx_search_quotes_fts;
DROP INDEX IF EXISTS public.idx_search_enquiries_trgm;
DROP INDEX IF EXISTS public.idx_search_enquiries_fts;
DROP INDEX IF EXISTS public.idx_search_matters_trgm;
DROP INDEX IF EXISTS public.idx_search_matters_fts;
DROP INDEX IF EXISTS public.idx_search_organisations_trgm;
DROP INDEX IF EXISTS public.idx_search_organisations_fts;
DROP INDEX IF EXISTS public.idx_search_person_emails_trgm;
DROP INDEX IF EXISTS public.idx_search_people_trgm;
DROP INDEX IF EXISTS public.idx_search_people_fts;
DROP INDEX IF EXISTS public.idx_document_links_tenant_document;
`.trim(),
};

export const EMAIL_OUTBOX_AND_PREFERENCES_MIGRATION_0019: TenantMigrationDefinition =
  {
    version: '0019',
    name: '0019_email_outbox_and_preferences_expand',
    description:
      'Creates tenant-scoped email_outbox queue table and sequence, plus user_notification_preferences table for transactional email delivery, outbox draining, and notification channel preferences (ADR 0027, ADR 0035, S0-26).',
    tablesChanged: ['email_outbox', 'user_notification_preferences'],
    dependsOn: ['0018'],
    upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_email_outbox_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.email_outbox (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  template_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  recipients_json JSONB NOT NULL,
  subject TEXT NULL,
  html_body TEXT NULL,
  text_body TEXT NULL,
  attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'failed_permanent')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ NULL,
  claim_token TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  provider_message_id TEXT NULL,
  last_error_code TEXT NULL,
  content_scrubbed_at TIMESTAMPTZ NULL,
  created_by_person_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (
    (content_scrubbed_at IS NOT NULL)
    OR (subject IS NOT NULL AND html_body IS NOT NULL AND text_body IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_email_outbox_due
  ON public.email_outbox (tenant_id, status, next_attempt_at)
  WHERE status IN ('pending', 'sending');

CREATE INDEX IF NOT EXISTS idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'failed_permanent');

CREATE TABLE IF NOT EXISTS public.user_notification_preferences (
  tenant_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  notification_kind TEXT NOT NULL,
  in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  email_frequency TEXT NOT NULL DEFAULT 'daily_digest'
    CHECK (email_frequency IN ('immediate', 'daily_digest', 'weekly_digest', 'none')),
  teams_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  digest_day_of_week SMALLINT NOT NULL DEFAULT 1
    CHECK (digest_day_of_week BETWEEN 0 AND 6),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, person_id, notification_kind)
);
`.trim(),
    downSql: `
DROP TABLE IF EXISTS public.user_notification_preferences;
DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
DROP INDEX IF EXISTS public.idx_email_outbox_due;
DROP TABLE IF EXISTS public.email_outbox;
DROP SEQUENCE IF EXISTS public.tenant_email_outbox_id_seq;
`.trim(),
  };

export const TEAMS_OUTBOX_AND_DIGESTS_MIGRATION_0020: TenantMigrationDefinition =
  {
    version: '0020',
    name: '0020_teams_outbox_and_digests_expand',
    description:
      'Creates tenant-scoped teams_activity_outbox queue table and sequence, and extends notifications with digest_sent_at and matter_id columns plus partial index for daily and weekly digests (ADR 0035, S0-29).',
    dependsOn: ['0019'],
    tablesChanged: ['teams_activity_outbox', 'notifications'],
    upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_teams_outbox_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.teams_activity_outbox (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  recipient_person_id TEXT NOT NULL,
  entra_object_id TEXT NULL,
  activity_type TEXT NOT NULL,
  preview_text TEXT NULL,
  template_parameters_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  deep_link_path TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending',
      'sending',
      'sent',
      'dropped_allowlist',
      'dropped_unbound',
      'failed_permanent'
    )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ NULL,
  claim_token TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  provider_request_id TEXT NULL,
  last_error_code TEXT NULL,
  content_scrubbed_at TIMESTAMPTZ NULL,
  created_by_person_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_teams_activity_outbox_idempotency UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT chk_teams_activity_outbox_content_or_scrubbed
    CHECK ((content_scrubbed_at IS NOT NULL) OR (preview_text IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_teams_activity_outbox_due
  ON public.teams_activity_outbox (tenant_id, status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_teams_activity_outbox_scrub
  ON public.teams_activity_outbox (tenant_id, updated_at);

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS digest_sent_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS matter_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_undigested
  ON public.notifications (tenant_id, user_id, created_at)
  WHERE digest_sent_at IS NULL;
`.trim(),
    downSql: `
DROP INDEX IF EXISTS public.idx_notifications_undigested;
ALTER TABLE public.notifications
  DROP COLUMN IF EXISTS matter_id,
  DROP COLUMN IF EXISTS digest_sent_at;
DROP INDEX IF EXISTS public.idx_teams_activity_outbox_scrub;
DROP INDEX IF EXISTS public.idx_teams_activity_outbox_due;
DROP TABLE IF EXISTS public.teams_activity_outbox;
DROP SEQUENCE IF EXISTS public.tenant_teams_outbox_id_seq;
`.trim(),
  };

// Retained `0021_stable_keys_and_team_metadata_backfill` name for applied-migration
// stability after R619 removed English team-name matching in favour of explicit
// team `systemKey: 'intake'` / `enquiries.fallbackTeamId` (configured via Admin
// or `Load demo dataset`).
export const STABLE_KEYS_AND_TEAM_METADATA_BACKFILL_MIGRATION_0021: TenantMigrationDefinition =
  {
    version: '0021',
    name: '0021_stable_keys_and_team_metadata_backfill',
    description:
      'Reversible idempotent per-tenant backfill of canonical choice_values systemKeys and legacy conflict_check_draft / conflict_check_review task autoTrigger values without team layout assumptions (R600, R604, R619, R621).',
    dependsOn: ['0020'],
    tablesChanged: ['choice_values', 'tasks'],
    upSql: `
CREATE TABLE IF NOT EXISTS public.migration_0021_backfill_audit (
  tenant_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  written_value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, entity_kind, record_id)
);

REVOKE ALL ON TABLE public.migration_0021_backfill_audit FROM PUBLIC;
DO $$
DECLARE
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF v_role IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE ALL ON TABLE public.migration_0021_backfill_audit FROM %I', v_role);
  END IF;
END $$;

WITH choice_mapping(id, list_key, sys_key) AS (
  VALUES
    ('person_role.client_contact', 'person_role', 'client_contact'),
    ('person_role.private_client', 'person_role', 'private_client'),
    ('person_role.referrer', 'person_role', 'referrer'),
    ('person_role.introducer', 'person_role', 'introducer'),
    ('person_role.supplier_contact', 'person_role', 'supplier_contact'),
    ('person_role.counsel', 'person_role', 'counsel'),
    ('person_role.expert', 'person_role', 'expert'),
    ('person_role.internal_colleague', 'person_role', 'internal_colleague'),
    ('person_role.professional_adviser', 'person_role', 'professional_adviser'),
    ('person_role.opposing_party', 'person_role', 'opposing_party'),
    ('person_record_status.active', 'person_record_status', 'active'),
    ('person_record_status.archived', 'person_record_status', 'archived'),
    ('person_record_status.deceased', 'person_record_status', 'deceased'),
    ('person_record_status.merged', 'person_record_status', 'merged'),
    ('employee_role.partner', 'employee_role', 'partner'),
    ('employee_role.fee_earner', 'employee_role', 'fee_earner'),
    ('employee_role.senior_solicitor', 'employee_role', 'senior_solicitor'),
    ('employee_role.solicitor', 'employee_role', 'solicitor'),
    ('employee_role.trainee_paralegal', 'employee_role', 'trainee_paralegal'),
    ('employee_role.practice_manager', 'employee_role', 'practice_manager'),
    ('employee_role.business_development', 'employee_role', 'business_development'),
    ('employee_role.risk_and_compliance', 'employee_role', 'risk_and_compliance'),
    ('employee_role.finance', 'employee_role', 'finance'),
    ('employee_role.support_staff', 'employee_role', 'support_staff'),
    ('employee_role.system_administrator', 'employee_role', 'system_administrator'),
    ('employee_role.supervisor', 'employee_role', 'supervisor'),
    ('employee_role.intake', 'employee_role', 'intake'),
    ('employee_role.enquiries_coordinator', 'employee_role', 'enquiries_coordinator'),
    ('other_name_type.previous_name', 'other_name_type', 'previous_name'),
    ('other_name_type.maiden_name', 'other_name_type', 'maiden_name'),
    ('other_name_type.also_known_as', 'other_name_type', 'also_known_as'),
    ('other_name_type.alias', 'other_name_type', 'alias'),
    ('organisation_relationship_type.client', 'organisation_relationship_type', 'client'),
    ('organisation_relationship_type.former_client', 'organisation_relationship_type', 'former_client'),
    ('organisation_relationship_type.prospect', 'organisation_relationship_type', 'prospect'),
    ('organisation_relationship_type.referrer', 'organisation_relationship_type', 'referrer'),
    ('organisation_relationship_type.introducer', 'organisation_relationship_type', 'introducer'),
    ('organisation_relationship_type.business_development_contact', 'organisation_relationship_type', 'business_development_contact'),
    ('organisation_relationship_type.supplier', 'organisation_relationship_type', 'supplier'),
    ('organisation_relationship_type.strategic_partner', 'organisation_relationship_type', 'strategic_partner'),
    ('organisation_relationship_type.opposing_solicitors', 'organisation_relationship_type', 'opposing_solicitors'),
    ('organisation_relationship_type.counterparty', 'organisation_relationship_type', 'counterparty'),
    ('organisation_relationship_type.barristers', 'organisation_relationship_type', 'barristers'),
    ('organisation_relationship_type.experts_and_consultants', 'organisation_relationship_type', 'experts_and_consultants'),
    ('organisation_relationship_type.professional_adviser', 'organisation_relationship_type', 'professional_adviser'),
    ('organisation_record_status.active', 'organisation_record_status', 'active'),
    ('organisation_record_status.archived', 'organisation_record_status', 'archived'),
    ('organisation_record_status.merged', 'organisation_record_status', 'merged'),
    ('organisation_record_status.dissolved', 'organisation_record_status', 'dissolved'),
    ('conflict_status.cleared', 'conflict_status', 'cleared'),
    ('conflict_status.potential_conflict', 'conflict_status', 'potential_conflict'),
    ('relationship_status.prospective', 'relationship_status', 'prospective'),
    ('relationship_status.active', 'relationship_status', 'active'),
    ('relationship_status.dormant', 'relationship_status', 'dormant'),
    ('relationship_status.former', 'relationship_status', 'former'),
    ('duplicate_status.none', 'duplicate_status', 'none'),
    ('duplicate_status.possible_match', 'duplicate_status', 'possible_match'),
    ('duplicate_status.confirmed_duplicate', 'duplicate_status', 'confirmed_duplicate'),
    ('duplicate_status.merged', 'duplicate_status', 'merged'),
    ('verification_status.not_started', 'verification_status', 'not_started'),
    ('verification_status.in_progress', 'verification_status', 'in_progress'),
    ('verification_status.verified', 'verification_status', 'verified'),
    ('verification_status.expired', 'verification_status', 'expired'),
    ('verification_status.not_required', 'verification_status', 'not_required'),
    ('risk_rating.low', 'risk_rating', 'low'),
    ('risk_rating.medium', 'risk_rating', 'medium'),
    ('risk_rating.high', 'risk_rating', 'high'),
    ('risk_rating.critical', 'risk_rating', 'critical'),
    ('risk_rating.conflict_flagged', 'risk_rating', 'conflict_flagged'),
    ('risk_rating.sensitive', 'risk_rating', 'sensitive'),
    ('matter_status.prospective_enquiry', 'matter_status', 'prospective'),
    ('matter_status.cmi_incomplete', 'matter_status', 'cmi_incomplete'),
    ('matter_status.active', 'matter_status', 'active'),
    ('matter_status.on_hold', 'matter_status', 'on_hold'),
    ('matter_status.completed', 'matter_status', 'completed'),
    ('matter_status.closed', 'matter_status', 'closed'),
    ('matter_status.archived', 'matter_status', 'archived'),
    ('matter_status.aborted_lost', 'matter_status', 'aborted'),
    ('enquiry_channel.phone', 'enquiry_channel', 'phone'),
    ('enquiry_channel.email', 'enquiry_channel', 'email'),
    ('enquiry_channel.web_form', 'enquiry_channel', 'web_form'),
    ('enquiry_channel.walk_in', 'enquiry_channel', 'walk_in'),
    ('enquiry_channel.referral', 'enquiry_channel', 'referral'),
    ('enquiry_channel.existing_client', 'enquiry_channel', 'existing_client'),
    ('enquiry_urgency.standard', 'enquiry_urgency', 'standard'),
    ('enquiry_urgency.urgent', 'enquiry_urgency', 'urgent'),
    ('enquiry_urgency.emergency', 'enquiry_urgency', 'emergency'),
    ('enquiry_close_reason.conflict', 'enquiry_close_reason', 'conflict'),
    ('enquiry_close_reason.outside_our_expertise', 'enquiry_close_reason', 'outside_expertise'),
    ('enquiry_close_reason.not_commercially_viable', 'enquiry_close_reason', 'not_viable'),
    ('enquiry_close_reason.client_went_elsewhere', 'enquiry_close_reason', 'went_elsewhere'),
    ('enquiry_close_reason.no_response', 'enquiry_close_reason', 'no_response'),
    ('enquiry_close_reason.referred_out', 'enquiry_close_reason', 'referred_out'),
    ('enquiry_close_reason.other', 'enquiry_close_reason', 'other'),
    ('task_type.call_back', 'task_type', 'call_back'),
    ('task_type.follow_up', 'task_type', 'follow_up'),
    ('task_type.send_letter', 'task_type', 'send_letter'),
    ('task_type.conflict_check', 'task_type', 'conflict_check'),
    ('task_type.review', 'task_type', 'review'),
    ('task_type.complete_matter_opening', 'task_type', 'complete_matter_opening'),
    ('task_type.general', 'task_type', 'general'),
    ('task_priority.low', 'task_priority', 'low'),
    ('task_priority.normal', 'task_priority', 'normal'),
    ('task_priority.high', 'task_priority', 'high'),
    ('task_priority.urgent', 'task_priority', 'urgent'),
    ('task_status.to_do', 'task_status', 'todo'),
    ('task_status.in_progress', 'task_status', 'in_progress'),
    ('task_status.waiting', 'task_status', 'waiting'),
    ('task_status.done', 'task_status', 'done'),
    ('task_status.cancelled', 'task_status', 'cancelled'),
    ('matter_stage_group.default_group', 'matter_stage_group', 'default_group')
),
inserted_choice_audit AS (
  INSERT INTO public.migration_0021_backfill_audit (tenant_id, entity_kind, record_id, written_value)
  SELECT cv.tenant_id, 'choice_value', cv.id, cm.sys_key
    FROM public.choice_values cv
    JOIN choice_mapping cm ON cm.id = cv.id AND cm.list_key = cv.list_key
   WHERE COALESCE(cv.metadata_json->>'systemKey', '') = ''
     AND NOT EXISTS (
       SELECT 1
         FROM public.choice_values cv2
        WHERE cv2.tenant_id = cv.tenant_id
          AND cv2.list_key = cv.list_key
          AND cv2.id <> cv.id
          AND cv2.metadata_json->>'systemKey' = cm.sys_key
     )
  ON CONFLICT (tenant_id, entity_kind, record_id) DO NOTHING
  RETURNING tenant_id, record_id, written_value
)
UPDATE public.choice_values cv
   SET metadata_json = jsonb_set(
     COALESCE(cv.metadata_json, '{}'::jsonb),
     '{systemKey}',
     to_jsonb(ica.written_value),
     true
   )
  FROM inserted_choice_audit ica
  JOIN choice_mapping cm ON cm.id = ica.record_id
 WHERE cv.tenant_id = ica.tenant_id
   AND cv.id = ica.record_id
   AND cv.list_key = cm.list_key
   AND COALESCE(cv.metadata_json->>'systemKey', '') = ''
   AND NOT EXISTS (
     SELECT 1
       FROM public.choice_values cv2
      WHERE cv2.tenant_id = cv.tenant_id
        AND cv2.list_key = cv.list_key
        AND cv2.id <> cv.id
        AND cv2.metadata_json->>'systemKey' = ica.written_value
   );

WITH task_matter_links AS (
  SELECT tlr.tenant_id, tlr.task_id, tlr.record_id AS matter_id
    FROM public.task_linked_records tlr
   WHERE tlr.record_type = 'matter'
  UNION
  SELECT t.tenant_id, t.id AS task_id, lr.elem->>'recordId' AS matter_id
    FROM public.tasks t
   CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t.linked_records_json, '[]'::jsonb)) AS lr(elem)
   WHERE lr.elem->>'recordType' = 'matter'
     AND COALESCE(lr.elem->>'recordId', '') <> ''
),
eligible_matter_tasks AS (
  SELECT
    t.tenant_id,
    tml.matter_id,
    t.id,
    t.created_at,
    CASE
      WHEN (
        CASE
          WHEN m.conflict_check_record_json IS NOT NULL
            AND COALESCE(trim(m.conflict_check_record_json->>'status'), '') <> ''
          THEN trim(m.conflict_check_record_json->>'status') = 'Referred'
          ELSE trim(COALESCE(m.conflict_check_status, '')) IN (
            'Referred',
            'Pending conflict review',
            'Potential conflict — escalated',
            'Potential conflict - escalated',
            'Potential conflict'
          )
        END
      ) THEN 'conflict_check_review'
      WHEN (
        (
          COALESCE(trim(m.conflict_check_record_json->>'savedDraftAtDisplay'), '') <> ''
          AND COALESCE(trim(m.conflict_check_record_json->>'status'), '') IN ('In progress', 'Not started', '')
        )
        OR (
          COALESCE(trim(m.conflict_check_record_json->>'status'), '') = ''
          AND trim(COALESCE(m.conflict_check_status, '')) = 'Draft'
        )
      ) THEN 'conflict_check_draft'
      ELSE NULL
    END AS trigger_value
  FROM public.tasks t
  JOIN task_matter_links tml ON tml.tenant_id = t.tenant_id AND tml.task_id = t.id
  JOIN public.matters m ON m.tenant_id = tml.tenant_id AND m.id = tml.matter_id
  WHERE t.auto_trigger IS NULL
    AND COALESCE(t.profile_json->>'autoTrigger', '') = ''
    AND t.task_type_id = 'task_type.conflict_check'
    AND t.status NOT IN ('Done', 'Cancelled')
),
task_candidates AS (
  SELECT DISTINCT ON (tenant_id, matter_id)
    tenant_id,
    id,
    trigger_value
  FROM eligible_matter_tasks
  WHERE trigger_value IS NOT NULL
  ORDER BY tenant_id, matter_id, created_at DESC, id DESC
),
inserted_task_audit AS (
  INSERT INTO public.migration_0021_backfill_audit (tenant_id, entity_kind, record_id, written_value)
  SELECT tc.tenant_id, 'task', tc.id, tc.trigger_value
    FROM task_candidates tc
   WHERE tc.trigger_value IS NOT NULL
  ON CONFLICT (tenant_id, entity_kind, record_id) DO NOTHING
  RETURNING tenant_id, record_id, written_value
)
UPDATE public.tasks t
   SET auto_trigger = ita.written_value,
       profile_json = jsonb_set(
         COALESCE(t.profile_json, '{}'::jsonb),
         '{autoTrigger}',
         to_jsonb(ita.written_value),
         true
       )
  FROM inserted_task_audit ita
 WHERE t.tenant_id = ita.tenant_id
   AND t.id = ita.record_id
   AND t.auto_trigger IS NULL;
`.trim(),
    downSql: `
UPDATE public.choice_values cv
   SET metadata_json = COALESCE(cv.metadata_json, '{}'::jsonb) - 'systemKey'
  FROM public.migration_0021_backfill_audit a
 WHERE a.tenant_id = cv.tenant_id
   AND a.entity_kind = 'choice_value'
   AND a.record_id = cv.id
   AND cv.metadata_json->>'systemKey' = a.written_value;

UPDATE public.tasks t
   SET auto_trigger = NULL,
       profile_json = COALESCE(t.profile_json, '{}'::jsonb) - 'autoTrigger'
  FROM public.migration_0021_backfill_audit a
 WHERE a.tenant_id = t.tenant_id
   AND a.entity_kind = 'task'
   AND a.record_id = t.id
   AND t.auto_trigger = a.written_value;

DROP TABLE IF EXISTS public.migration_0021_backfill_audit CASCADE;
`.trim(),
  };

export const KEY_DATE_CALENDAR_SYNC_LEASE_MIGRATION_0022: TenantMigrationDefinition =
  {
    version: '0022',
    name: '0022_key_date_calendar_sync_lease_expand',
    description:
      'Expand-phase migration adding short-lived lease_token and lease_expires_at columns to key_date_calendar_syncs for single-flight post-commit Outlook calendar sync coordination (R627).',
    dependsOn: ['0003'],
    tablesChanged: ['key_date_calendar_syncs'],
    upSql: `
ALTER TABLE public.key_date_calendar_syncs
  ADD COLUMN IF NOT EXISTS lease_token TEXT NULL,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NULL;
`.trim(),
    downSql: `
ALTER TABLE public.key_date_calendar_syncs
  DROP COLUMN IF EXISTS lease_expires_at,
  DROP COLUMN IF EXISTS lease_token;
`.trim(),
  };

export const INTAKE_CHECKS_AND_OUTBOX_ATTACHMENTS_MIGRATION_0023: TenantMigrationDefinition =
  {
    version: '0023',
    name: '0023_intake_checks_and_outbox_attachments_expand',
    description:
      'Expand-phase migration creating public.intake_check_records (manual intake check adapters, ADR 0038 S1-D1) and public.email_outbox_attachments (transient outbox-held PDF bytes, S1-D11).',
    dependsOn: ['0007', '0019'],
    tablesChanged: ['intake_check_records', 'email_outbox_attachments'],
    upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_intake_check_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.intake_check_records (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  check_kind TEXT NOT NULL CHECK (
    check_kind IN ('identity_verification', 'sanctions_pep', 'e_signature', 'payment_request')
  ),
  provider TEXT NOT NULL CHECK (provider IN ('manual')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('person', 'organisation', 'matter', 'quote')),
  subject_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  amount_minor_units BIGINT NULL CHECK (amount_minor_units IS NULL OR amount_minor_units >= 0),
  currency TEXT NULL CHECK (currency IS NULL OR currency IN ('GBP')),
  reference_code TEXT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recorded_by_person_id TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  correlation_id TEXT NOT NULL,
  CONSTRAINT chk_intake_check_records_outcome_by_kind CHECK (
    (check_kind = 'identity_verification' AND outcome IN ('verified', 'failed', 'pending', 'expired'))
    OR (check_kind = 'sanctions_pep' AND outcome IN ('clear', 'match_flagged', 'pending'))
    OR (check_kind = 'e_signature' AND outcome IN ('requested_manual', 'signed_uploaded', 'declined'))
    OR (check_kind = 'payment_request' AND outcome IN ('requested_manual', 'receipt_recorded_manual', 'cancelled'))
  ),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_intake_check_records_tenant_subject
  ON public.intake_check_records (tenant_id, subject_type, subject_id, check_kind, recorded_at DESC);

CREATE TABLE IF NOT EXISTS public.email_outbox_attachments (
  tenant_id TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  sha256 TEXT NOT NULL,
  content_bytes BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, outbox_id, ordinal),
  FOREIGN KEY (tenant_id, outbox_id)
    REFERENCES public.email_outbox (tenant_id, id)
    ON DELETE CASCADE
);
`.trim(),
    downSql: `
DROP TABLE IF EXISTS public.email_outbox_attachments;
DROP INDEX IF EXISTS idx_intake_check_records_tenant_subject;
DROP TABLE IF EXISTS public.intake_check_records;
DROP SEQUENCE IF EXISTS public.tenant_intake_check_id_seq;
`.trim(),
  };

export const SCOPED_LOOKUP_AND_CANDIDATE_INDEXES_MIGRATION_0024: TenantMigrationDefinition =
  {
    version: '0024',
    name: '0024_scoped_lookup_and_candidate_indexes_expand',
    description:
      'Expand-phase migration adding indexed lookup/candidate columns on public.people and public.organisations plus restricted-matter partial index for server-side B15 SQL scoping.',
    dependsOn: ['0009', '0018'],
    tablesChanged: ['people', 'organisations', 'matters'],
    backfillSignature: 'ts-candidate-keys-v2',
    upSql: `
ALTER TABLE public.people
  ADD COLUMN IF NOT EXISTS phone_last9_keys TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS postcode_keys TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS phonetic_keys TEXT[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE public.organisations
  ADD COLUMN IF NOT EXISTS norm_company_number TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS email_domains TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS phone_last9_keys TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS postcode_keys TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS phonetic_keys TEXT[] NOT NULL DEFAULT '{}'::text[];

CREATE INDEX IF NOT EXISTS idx_people_phone_last9_gin
  ON public.people USING GIN (phone_last9_keys);
CREATE INDEX IF NOT EXISTS idx_people_postcode_keys_gin
  ON public.people USING GIN (postcode_keys);
CREATE INDEX IF NOT EXISTS idx_people_phonetic_keys_gin
  ON public.people USING GIN (phonetic_keys);
CREATE INDEX IF NOT EXISTS idx_organisations_email_domains_gin
  ON public.organisations USING GIN (email_domains);
CREATE INDEX IF NOT EXISTS idx_organisations_phone_last9_gin
  ON public.organisations USING GIN (phone_last9_keys);
CREATE INDEX IF NOT EXISTS idx_organisations_postcode_keys_gin
  ON public.organisations USING GIN (postcode_keys);
CREATE INDEX IF NOT EXISTS idx_organisations_phonetic_keys_gin
  ON public.organisations USING GIN (phonetic_keys);
CREATE INDEX IF NOT EXISTS idx_organisations_tenant_norm_company_no
  ON public.organisations (tenant_id, norm_company_number)
  WHERE norm_company_number <> '';
CREATE INDEX IF NOT EXISTS idx_matters_tenant_restricted_acl
  ON public.matters (tenant_id, id)
  WHERE (
    is_staff_matter = TRUE
    OR has_ethical_wall = TRUE
    OR jsonb_array_length(COALESCE(restricted_access_user_ids_json, '[]'::jsonb)) > 0
  );
`.trim(),
    downSql: `
DROP INDEX IF EXISTS public.idx_matters_tenant_restricted_acl;
DROP INDEX IF EXISTS public.idx_organisations_tenant_norm_company_no;
DROP INDEX IF EXISTS public.idx_organisations_phonetic_keys_gin;
DROP INDEX IF EXISTS public.idx_organisations_postcode_keys_gin;
DROP INDEX IF EXISTS public.idx_organisations_phone_last9_gin;
DROP INDEX IF EXISTS public.idx_organisations_email_domains_gin;
DROP INDEX IF EXISTS public.idx_people_phonetic_keys_gin;
DROP INDEX IF EXISTS public.idx_people_postcode_keys_gin;
DROP INDEX IF EXISTS public.idx_people_phone_last9_gin;
ALTER TABLE public.organisations
  DROP COLUMN IF EXISTS phonetic_keys,
  DROP COLUMN IF EXISTS postcode_keys,
  DROP COLUMN IF EXISTS phone_last9_keys,
  DROP COLUMN IF EXISTS email_domains,
  DROP COLUMN IF EXISTS norm_company_number;
ALTER TABLE public.people
  DROP COLUMN IF EXISTS phonetic_keys,
  DROP COLUMN IF EXISTS postcode_keys,
  DROP COLUMN IF EXISTS phone_last9_keys;
`.trim(),
    afterUpSql: async (client: PgTypes.Client, ctx: TenantContext) => {
      const BATCH_SIZE = 500;
      const parseOtherNames = (
        prof: unknown,
        fallbackText?: string,
      ): Array<{ name?: string }> => {
        const profObj =
          prof && typeof prof === 'object' && !Array.isArray(prof)
            ? (prof as Record<string, unknown>)
            : {};
        if (Array.isArray(profObj.otherNames) && profObj.otherNames.length > 0) {
          return profObj.otherNames
            .map((entry) =>
              typeof entry === 'string'
                ? { name: entry }
                : { name: String((entry as { name?: unknown })?.name ?? '') },
            )
            .filter((entry) => entry.name.trim().length > 0);
        }
        if (fallbackText && fallbackText.trim()) {
          return fallbackText
            .split(/[;,]+/)
            .map((s) => ({ name: s.trim() }))
            .filter((entry) => entry.name.length > 0);
        }
        return [];
      };

      let lastPersonId: string | null = null;
      while (true) {
        interface PeopleBackfillRow {
          id: string;
          first_name: string | null;
          preferred_name: string | null;
          other_names: string | null;
          surname: string | null;
          phones_json: unknown;
          addresses_json: unknown;
          profile_json: unknown;
        }
        const peopleRes: PgTypes.QueryResult<PeopleBackfillRow> =
          await client.query<PeopleBackfillRow>(
            `SELECT id, first_name, preferred_name, other_names, surname,
                    phones_json, addresses_json, profile_json
               FROM public.people
              WHERE tenant_id = $1
                AND ($2::text IS NULL OR id > $2::text)
              ORDER BY id ASC
              LIMIT $3`,
            [ctx.tenantId, lastPersonId, BATCH_SIZE],
          );
        if (peopleRes.rows.length === 0) break;
        const chunk = peopleRes.rows.map((row) => {
          const phones = Array.isArray(row.phones_json)
            ? row.phones_json.map((p) =>
                typeof p === 'string'
                  ? { number: p }
                  : { number: String((p as { number?: unknown })?.number ?? '') },
              )
            : [];
          const addresses = Array.isArray(row.addresses_json)
            ? row.addresses_json.map((a) => ({
                postcode: String((a as { postcode?: unknown })?.postcode ?? ''),
              }))
            : [];
          const keys = computePersonLookupKeys({
            firstName: row.first_name ?? '',
            preferredName: row.preferred_name ?? '',
            surname: row.surname ?? '',
            otherNames: parseOtherNames(row.profile_json, row.other_names ?? ''),
            phones,
            addresses,
          });
          return {
            id: row.id,
            phoneLast9Keys: keys.phoneLast9Keys,
            postcodeKeys: keys.postcodeKeys,
            phoneticKeys: keys.phoneticKeys,
          };
        });
        await client.query(
          `UPDATE public.people AS p
              SET phone_last9_keys = v."phoneLast9Keys",
                  postcode_keys = v."postcodeKeys",
                  phonetic_keys = v."phoneticKeys"
             FROM jsonb_to_recordset($2::jsonb) AS v(
               id text,
               "phoneLast9Keys" text[],
               "postcodeKeys" text[],
               "phoneticKeys" text[]
             )
            WHERE p.tenant_id = $1 AND p.id = v.id`,
          [ctx.tenantId, JSON.stringify(chunk)],
        );
        lastPersonId = peopleRes.rows[peopleRes.rows.length - 1]!.id;
        if (peopleRes.rows.length < BATCH_SIZE) break;
      }

      let lastOrgId: string | null = null;
      while (true) {
        interface OrgBackfillRow {
          id: string;
          legal_name: string | null;
          trading_name: string | null;
          company_number: string | null;
          general_email: string | null;
          main_phone: string | null;
          website: string | null;
          registered_address_json: { postcode?: string } | null;
          trading_address_json: { postcode?: string } | null;
          profile_json: unknown;
        }
        const orgRes: PgTypes.QueryResult<OrgBackfillRow> =
          await client.query<OrgBackfillRow>(
            `SELECT id, legal_name, trading_name, company_number, general_email,
                    main_phone, website, registered_address_json, trading_address_json,
                    profile_json
               FROM public.organisations
              WHERE tenant_id = $1
                AND ($2::text IS NULL OR id > $2::text)
              ORDER BY id ASC
              LIMIT $3`,
            [ctx.tenantId, lastOrgId, BATCH_SIZE],
          );
        if (orgRes.rows.length === 0) break;
        const chunk = orgRes.rows.map((row) => {
          const prof =
            row.profile_json &&
            typeof row.profile_json === 'object' &&
            !Array.isArray(row.profile_json)
              ? (row.profile_json as Record<string, unknown>)
              : {};
          const billingAddr =
            prof.billingAddress && typeof prof.billingAddress === 'object'
              ? (prof.billingAddress as { postcode?: string })
              : null;
          const keys = computeOrganisationLookupKeys({
            legalName: row.legal_name ?? '',
            companyNumber: row.company_number ?? '',
            generalEmail: row.general_email ?? '',
            mainPhone: row.main_phone ?? '',
            website: row.website ?? '',
            registeredAddress: row.registered_address_json,
            correspondenceAddress: row.trading_address_json,
            billingAddress: billingAddr,
            otherNames: parseOtherNames(row.profile_json, row.trading_name ?? ''),
          });
          return {
            id: row.id,
            normCompanyNumber: keys.normCompanyNumber,
            emailDomains: keys.emailDomains,
            phoneLast9Keys: keys.phoneLast9Keys,
            postcodeKeys: keys.postcodeKeys,
            phoneticKeys: keys.phoneticKeys,
          };
        });
        await client.query(
          `UPDATE public.organisations AS o
              SET norm_company_number = v."normCompanyNumber",
                  email_domains = v."emailDomains",
                  phone_last9_keys = v."phoneLast9Keys",
                  postcode_keys = v."postcodeKeys",
                  phonetic_keys = v."phoneticKeys"
             FROM jsonb_to_recordset($2::jsonb) AS v(
               id text,
               "normCompanyNumber" text,
               "emailDomains" text[],
               "phoneLast9Keys" text[],
               "postcodeKeys" text[],
               "phoneticKeys" text[]
             )
            WHERE o.tenant_id = $1 AND o.id = v.id`,
          [ctx.tenantId, JSON.stringify(chunk)],
        );
        lastOrgId = orgRes.rows[orgRes.rows.length - 1]!.id;
        if (orgRes.rows.length < BATCH_SIZE) break;
      }
    },
  };

export const REGISTERS_CDD_AND_ORG_TYPE_KEYS_MIGRATION_0025: TenantMigrationDefinition =
  {
    version: '0025',
    name: '0025_registers_cdd_and_org_type_keys_expand',
    description:
      'Expand migration adding client-subject indexes on register_records, public.evidence_artifacts table and sequence, and reversible migration 0021-pattern systemKey backfill for all 13 organisation_type choice values (ADR 0039, R743).',
    dependsOn: ['0009', '0012', '0017', '0021', '0023'],
    tablesChanged: ['register_records', 'evidence_artifacts', 'choice_values'],
    upSql: `
CREATE INDEX IF NOT EXISTS idx_register_records_tenant_person
  ON public.register_records (tenant_id, person_id, register_type_key, status)
  WHERE person_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_register_records_tenant_organisation
  ON public.register_records (tenant_id, organisation_id, register_type_key, status)
  WHERE organisation_id IS NOT NULL;

CREATE SEQUENCE IF NOT EXISTS public.tenant_evidence_artifact_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.evidence_artifacts (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('person', 'organisation', 'matter', 'enquiry', 'quote', 'register')),
  subject_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL CHECK (byte_size > 0),
  sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL CHECK (scan_status IN ('clean', 'infected', 'pending')),
  uploaded_by_person_id TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_evidence_artifacts_blob UNIQUE (tenant_id, blob_key)
);

CREATE INDEX IF NOT EXISTS idx_evidence_artifacts_tenant_subject
  ON public.evidence_artifacts (tenant_id, subject_type, subject_id, uploaded_at DESC);

CREATE TABLE IF NOT EXISTS public.migration_0025_backfill_audit (
  tenant_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  written_value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, entity_kind, record_id)
);

REVOKE ALL ON TABLE public.migration_0025_backfill_audit FROM PUBLIC;
DO $$
DECLARE
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF v_role IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE ALL ON TABLE public.migration_0025_backfill_audit FROM %I', v_role);
  END IF;
END $$;

WITH org_type_mapping(id, list_key, sys_key) AS (
  VALUES
    ('organisation_type.company', 'organisation_type', 'company'),
    ('organisation_type.plc', 'organisation_type', 'plc'),
    ('organisation_type.llp', 'organisation_type', 'llp'),
    ('organisation_type.partnership', 'organisation_type', 'partnership'),
    ('organisation_type.sole_trader', 'organisation_type', 'sole_trader'),
    ('organisation_type.charity', 'organisation_type', 'charity'),
    ('organisation_type.public_body', 'organisation_type', 'public_body'),
    ('organisation_type.law_firm', 'organisation_type', 'law_firm'),
    ('organisation_type.barristers_chambers', 'organisation_type', 'barristers_chambers'),
    ('organisation_type.supplier', 'organisation_type', 'supplier'),
    ('organisation_type.non_profit', 'organisation_type', 'non_profit'),
    ('organisation_type.insurer', 'organisation_type', 'insurer'),
    ('organisation_type.trust', 'organisation_type', 'trust')
),
inserted_choice_audit AS (
  INSERT INTO public.migration_0025_backfill_audit (tenant_id, entity_kind, record_id, written_value)
  SELECT cv.tenant_id, 'choice_value', cv.id, om.sys_key
    FROM public.choice_values cv
    JOIN org_type_mapping om ON om.id = cv.id AND om.list_key = cv.list_key
   WHERE COALESCE(cv.metadata_json->>'systemKey', '') = ''
     AND NOT EXISTS (
       SELECT 1
         FROM public.choice_values cv2
        WHERE cv2.tenant_id = cv.tenant_id
          AND cv2.list_key = cv.list_key
          AND cv2.id <> cv.id
          AND cv2.metadata_json->>'systemKey' = om.sys_key
     )
  ON CONFLICT (tenant_id, entity_kind, record_id) DO NOTHING
  RETURNING tenant_id, record_id, written_value
)
UPDATE public.choice_values cv
   SET metadata_json = jsonb_set(
     COALESCE(cv.metadata_json, '{}'::jsonb),
     '{systemKey}',
     to_jsonb(ica.written_value),
     true
   )
  FROM inserted_choice_audit ica
  JOIN org_type_mapping om ON om.id = ica.record_id
 WHERE cv.tenant_id = ica.tenant_id
   AND cv.id = ica.record_id
   AND cv.list_key = om.list_key
   AND COALESCE(cv.metadata_json->>'systemKey', '') = ''
   AND NOT EXISTS (
     SELECT 1
       FROM public.choice_values cv2
      WHERE cv2.tenant_id = cv.tenant_id
        AND cv2.list_key = cv.list_key
        AND cv2.id <> cv.id
        AND cv2.metadata_json->>'systemKey' = ica.written_value
   );
`.trim(),
    // WARNING (R788 Option B — Destructive Down Migration):
    // Rolling back `0025_registers_cdd_and_org_type_keys_expand` drops `public.evidence_artifacts`
    // and its `public.tenant_evidence_artifact_id_seq` sequence while the uploaded blobs remain in
    // blob storage (`tenant-<tenantId>-<env>/evidence/...`), orphaning uploaded evidence metadata links.
    // BEFORE running down migration 0025 in any non-empty environment:
    //   1. Export `public.evidence_artifacts` (and any `register_records` where `register_type_key = 'cdd'`)
    //      to the tenant backup bucket, and place the tenant in maintenance mode.
    // To recover after an accidental rollback:
    //   1. Re-apply migration 0025 (`upSql`) and restore the `evidence_artifacts` dump from backup
    //      (plus reset `tenant_evidence_artifact_id_seq` above the restored max EVD number);
    //   2. Any unreferenced blobs still in `tenant-<tenantId>-<env>/evidence/...` can be matched via
    //      `register_records.field_values_json` (`checklistItems[].evidenceRefs` & `supportingEvidence`)
    //      and `audit_entries` (`record_type = 'evidence_artifact'`). See `docs/guides/platform-technical-notes.md`.
    downSql: `
UPDATE public.choice_values cv
   SET metadata_json = COALESCE(cv.metadata_json, '{}'::jsonb) - 'systemKey'
  FROM public.migration_0025_backfill_audit a
 WHERE a.tenant_id = cv.tenant_id
   AND a.entity_kind = 'choice_value'
   AND a.record_id = cv.id
   AND cv.metadata_json->>'systemKey' = a.written_value;

DROP TABLE IF EXISTS public.migration_0025_backfill_audit CASCADE;
DROP INDEX IF EXISTS public.idx_evidence_artifacts_tenant_subject;
DROP TABLE IF EXISTS public.evidence_artifacts CASCADE;
DROP SEQUENCE IF EXISTS public.tenant_evidence_artifact_id_seq;
DROP INDEX IF EXISTS public.idx_register_records_tenant_organisation;
DROP INDEX IF EXISTS public.idx_register_records_tenant_person;
`.trim(),
  };

export const OPENING_GATE_OVERRIDES_AND_NUMBERING_MIGRATION_0026: TenantMigrationDefinition =
  {
    version: '0026',
    name: '0026_opening_gate_overrides_and_numbering_expand',
    description:
      'Expand schema with public.matter_opening_gate_overrides (tenant_opening_override_id_seq), nullable number_sequence_key and number_sequence_value on public.matters, and non-destructive backfill without altering existing matter_number values or adding a unique matter_number index (ADR 0040, R743, R744).',
    tablesChanged: ['matter_opening_gate_overrides', 'matters'],
    dependsOn: ['0009', '0025'],
    upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_opening_override_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.matter_opening_gate_overrides (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  precondition_key TEXT NOT NULL CHECK (
    precondition_key IN ('conflict_cleared', 'cdd_complete', 'engagement_signed', 'funds_on_account')
  ),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) >= 10),
  overridden_by_person_id TEXT NOT NULL,
  overridden_at TIMESTAMPTZ NOT NULL,
  revoked_by_person_id TEXT NULL,
  revoked_at TIMESTAMPTZ NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_matter_opening_gate_overrides_active
  ON public.matter_opening_gate_overrides (tenant_id, matter_id, precondition_key)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_matter_opening_gate_overrides_matter
  ON public.matter_opening_gate_overrides (tenant_id, matter_id, overridden_at DESC);

ALTER TABLE public.matters
  ADD COLUMN IF NOT EXISTS number_sequence_key TEXT NULL,
  ADD COLUMN IF NOT EXISTS number_sequence_value BIGINT NULL;

UPDATE public.matters
SET
  number_sequence_key = UPPER((regexp_match(btrim(matter_number), '^([A-Za-z0-9_-]+)-([0-9]+)$'))[1]),
  number_sequence_value = ((regexp_match(btrim(matter_number), '^([A-Za-z0-9_-]+)-([0-9]+)$'))[2])::bigint
WHERE number_sequence_key IS NULL
  AND matter_number IS NOT NULL
  AND btrim(matter_number) <> ''
  AND UPPER(btrim(matter_number)) NOT LIKE 'DRAFT%'
  AND btrim(matter_number) ~ '^[A-Za-z0-9_-]+-[0-9]+$';
`.trim(),
    downSql: `
ALTER TABLE public.matters
  DROP COLUMN IF EXISTS number_sequence_value,
  DROP COLUMN IF EXISTS number_sequence_key;

DROP INDEX IF EXISTS public.idx_matter_opening_gate_overrides_matter;
DROP INDEX IF EXISTS public.uq_matter_opening_gate_overrides_active;
DROP TABLE IF EXISTS public.matter_opening_gate_overrides CASCADE;
DROP SEQUENCE IF EXISTS public.tenant_opening_override_id_seq;
`.trim(),
  };

export interface PmsPenceColumnSpec {
  readonly table: string;
  readonly sourceColumn: string;
  readonly penceColumn: string;
  readonly nullable: boolean;
}

export const PMS_PENCE_MIGRATION_0027_COLUMNS: readonly PmsPenceColumnSpec[] =
  Object.freeze([
    {
      table: 'pms_fee_earners',
      sourceColumn: 'charge_out_rate',
      penceColumn: 'charge_out_rate_pence',
      nullable: false,
    },
    {
      table: 'pms_matters',
      sourceColumn: 'fee_estimate',
      penceColumn: 'fee_estimate_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'current_fee_estimate',
      penceColumn: 'current_fee_estimate_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'wip_value',
      penceColumn: 'wip_value_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'total_time_value',
      penceColumn: 'total_time_value_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'billed_fees_ex_vat',
      penceColumn: 'billed_fees_ex_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'billed_disb_ex_vat',
      penceColumn: 'billed_disb_ex_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'billed_vat',
      penceColumn: 'billed_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'billed_total_inc_vat',
      penceColumn: 'billed_total_inc_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'cash_received',
      penceColumn: 'cash_received_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'outstanding_debt',
      penceColumn: 'outstanding_debt_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'unbilled_disbursements',
      penceColumn: 'unbilled_disbursements_pence',
      nullable: false,
    },
    {
      table: 'pms_matter_financials',
      sourceColumn: 'client_account_balance',
      penceColumn: 'client_account_balance_pence',
      nullable: false,
    },
    {
      table: 'pms_fee_estimates',
      sourceColumn: 'estimated_fees_ex_vat',
      penceColumn: 'estimated_fees_ex_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_invoices',
      sourceColumn: 'total_inc_vat',
      penceColumn: 'total_inc_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_payments',
      sourceColumn: 'amount',
      penceColumn: 'amount_pence',
      nullable: false,
    },
    {
      table: 'pms_time_entries',
      sourceColumn: 'value',
      penceColumn: 'value_pence',
      nullable: false,
    },
    {
      table: 'pms_disbursements',
      sourceColumn: 'amount_ex_vat',
      penceColumn: 'amount_ex_vat_pence',
      nullable: false,
    },
    {
      table: 'pms_client_account_entries',
      sourceColumn: 'amount',
      penceColumn: 'amount_pence',
      nullable: false,
    },
    {
      table: 'pms_client_account_entries',
      sourceColumn: 'balance_after',
      penceColumn: 'balance_after_pence',
      nullable: false,
    },
  ]);

export interface PmsPenceColumnVerificationEntry {
  readonly table: string;
  readonly column: string;
  readonly sourceColumn: string;
  readonly rowCount: number;
  readonly nonNullCount: number;
  readonly totalDiffPence: number;
}

export interface PmsPenceConversionVerificationReport {
  readonly tenantId: string;
  readonly databaseName: string;
  readonly tablesVerified: number;
  readonly totalColumnsVerified: number;
  readonly totalRowsChecked: number;
  readonly totalNonNullChecked: number;
  readonly mismatchCount: number;
  readonly maxColumnTotalDiffPence: number;
  readonly columns: readonly PmsPenceColumnVerificationEntry[];
}

const MATTER_RETAINER_GBP_TEXT_EXPR =
  "COALESCE(NULLIF(btrim(costs_json->>'retainerMoniesOnAccountGbp'), ''), NULLIF(btrim(opening_record_json->>'retainerMoniesOnAccountGbp'), ''))";

export async function verifyPmsMoneyPenceConversionInClient(
  client: PgTypes.Client,
  ctx: TenantContext,
): Promise<PmsPenceConversionVerificationReport> {
  const columns: PmsPenceColumnVerificationEntry[] = [];
  const tableRowCountByTable = new Map<string, number>();
  let totalRowsChecked = 0;
  let totalNonNullChecked = 0;
  let maxColumnTotalDiffPence = 0;
  let mismatchCount = 0;
  const mismatchDetails: string[] = [];

  const verifyColumn = async (spec: {
    readonly table: string;
    readonly sourceLabel: string;
    readonly sourceExpr: string;
    readonly penceColumn: string;
  }): Promise<void> => {
    const tableIdent = quotePgIdentifier(spec.table);
    const penceIdent = quotePgIdentifier(spec.penceColumn);

    // Check 1: row-level round-trip within < 0.005 (and exact 0.005 half-penny away-from-zero direction)
    const roundTripRes = await client.query<{ bad_count: string }>(
      `SELECT COUNT(*)::bigint::text AS bad_count
         FROM public.${tableIdent}
        WHERE tenant_id = $1
          AND (
            ((${penceIdent}) IS NULL) IS DISTINCT FROM ((${spec.sourceExpr}) IS NULL)
            OR (
              ${penceIdent} IS NOT NULL
              AND (${spec.sourceExpr}) IS NOT NULL
              AND (
                ABS((${penceIdent}::numeric / 100.0) - (${spec.sourceExpr})::numeric) > 0.005
                OR (
                  ABS((${penceIdent}::numeric / 100.0) - (${spec.sourceExpr})::numeric) = 0.005
                  AND ABS(${penceIdent}::numeric) <= ABS((${spec.sourceExpr})::numeric) * 100
                )
              )
            )
          )`,
      [ctx.tenantId],
    );
    const badRoundTrip = Number(roundTripRes.rows[0]?.bad_count ?? '0');

    // Check 2 & 3: per-column totals within 1p per non-null row + row/non-null count parity
    const statsRes = await client.query<{
      row_count: string;
      src_non_null: string;
      pence_non_null: string;
      total_diff_pence: string;
    }>(
      `SELECT
         COUNT(*)::bigint::text AS row_count,
         COUNT(${spec.sourceExpr})::bigint::text AS src_non_null,
         COUNT(${penceIdent})::bigint::text AS pence_non_null,
         (
           COALESCE(SUM(${penceIdent}::numeric), 0)
           - COALESCE(ROUND(SUM((${spec.sourceExpr})::numeric) * 100), 0)
         )::bigint::text AS total_diff_pence
       FROM public.${tableIdent}
       WHERE tenant_id = $1`,
      [ctx.tenantId],
    );
    const rowCount = Number(statsRes.rows[0]?.row_count ?? '0');
    const srcNonNull = Number(statsRes.rows[0]?.src_non_null ?? '0');
    const penceNonNull = Number(statsRes.rows[0]?.pence_non_null ?? '0');
    const totalDiffPence = Number(statsRes.rows[0]?.total_diff_pence ?? '0');
    const absDiff = Math.abs(totalDiffPence);

    const prevTableRows = tableRowCountByTable.get(spec.table);
    let tableRowParityError = false;
    if (prevTableRows === undefined) {
      tableRowCountByTable.set(spec.table, rowCount);
      totalRowsChecked += rowCount;
    } else if (prevTableRows !== rowCount) {
      tableRowParityError = true;
    }

    const totalOutOfTolerance = absDiff > srcNonNull;
    const countMismatch = srcNonNull !== penceNonNull || tableRowParityError;

    if (badRoundTrip > 0 || totalOutOfTolerance || countMismatch) {
      mismatchCount += badRoundTrip + (totalOutOfTolerance ? 1 : 0) + (countMismatch ? 1 : 0);
      mismatchDetails.push(
        `${spec.table}.${spec.penceColumn} (badRoundTrip=${badRoundTrip}, srcNonNull=${srcNonNull}, penceNonNull=${penceNonNull}, totalDiffPence=${totalDiffPence})`,
      );
    }

    totalNonNullChecked += srcNonNull;
    if (absDiff > maxColumnTotalDiffPence) {
      maxColumnTotalDiffPence = absDiff;
    }

    columns.push(
      Object.freeze({
        table: spec.table,
        column: spec.penceColumn,
        sourceColumn: spec.sourceLabel,
        rowCount,
        nonNullCount: srcNonNull,
        totalDiffPence,
      }),
    );
  };

  for (const col of PMS_PENCE_MIGRATION_0027_COLUMNS) {
    await verifyColumn({
      table: col.table,
      sourceLabel: col.sourceColumn,
      sourceExpr: quotePgIdentifier(col.sourceColumn),
      penceColumn: col.penceColumn,
    });
  }

  await verifyColumn({
    table: 'matters',
    sourceLabel: 'retainerMoniesOnAccountGbp',
    sourceExpr: `CASE WHEN ${MATTER_RETAINER_GBP_TEXT_EXPR} IS NULL THEN NULL ELSE (${MATTER_RETAINER_GBP_TEXT_EXPR})::numeric END`,
    penceColumn: 'retainer_monies_on_account_pence',
  });

  if (mismatchCount > 0) {
    const err = new Error(
      `PMS_PENCE_CONVERSION_MISMATCH: Failed post-conversion verification across ${mismatchDetails.join('; ')}.`,
    ) as Error & { code: string };
    err.code = 'PMS_PENCE_CONVERSION_MISMATCH';
    throw err;
  }

  return Object.freeze({
    tenantId: ctx.tenantId,
    databaseName: ctx.postgresDatabaseName,
    tablesVerified: tableRowCountByTable.size,
    totalColumnsVerified: columns.length,
    totalRowsChecked,
    totalNonNullChecked,
    mismatchCount: 0,
    maxColumnTotalDiffPence,
    columns: Object.freeze(columns),
  });
}

const PMS_PRECHECK_COLUMNS_SQL = PMS_PENCE_MIGRATION_0027_COLUMNS.map(
  (c) => `('${c.table}', '${c.sourceColumn}')`,
).join(',\n      ');

export const PMS_MONEY_AND_RETAINER_PENCE_MIGRATION_0027: TenantMigrationDefinition =
  {
    version: '0027',
    name: '0027_pms_money_and_retainer_pence_expand',
    description:
      'Expand the 20 monetary PMS columns across 9 pms_* tables (retaining wip_hours and hours as DOUBLE PRECISION) and public.matters.retainer_monies_on_account_pence to signed BIGINT integer pence, backfill via ROUND(col::numeric * 100)::bigint, and run fail-closed R820 conversion verification in afterUpSql (ADR 0041).',
    tablesChanged: [
      'pms_fee_earners',
      'pms_matters',
      'pms_matter_financials',
      'pms_fee_estimates',
      'pms_invoices',
      'pms_payments',
      'pms_time_entries',
      'pms_disbursements',
      'pms_client_account_entries',
      'matters',
    ],
    dependsOn: ['0009', '0013'],
    backfillSignature: 'pms-money-and-retainer-pence-0027-r820-v1',
    upSql: `
ALTER TABLE public.pms_fee_earners
  ADD COLUMN IF NOT EXISTS charge_out_rate_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_matters
  ADD COLUMN IF NOT EXISTS fee_estimate_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_matter_financials
  ADD COLUMN IF NOT EXISTS current_fee_estimate_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS wip_value_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_time_value_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billed_fees_ex_vat_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billed_disb_ex_vat_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billed_vat_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billed_total_inc_vat_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cash_received_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS outstanding_debt_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unbilled_disbursements_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS client_account_balance_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_fee_estimates
  ADD COLUMN IF NOT EXISTS estimated_fees_ex_vat_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_invoices
  ADD COLUMN IF NOT EXISTS total_inc_vat_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_payments
  ADD COLUMN IF NOT EXISTS amount_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_time_entries
  ADD COLUMN IF NOT EXISTS value_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_disbursements
  ADD COLUMN IF NOT EXISTS amount_ex_vat_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.pms_client_account_entries
  ADD COLUMN IF NOT EXISTS amount_pence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_after_pence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.matters
  ADD COLUMN IF NOT EXISTS retainer_monies_on_account_pence BIGINT NULL
  CHECK (retainer_monies_on_account_pence IS NULL OR retainer_monies_on_account_pence >= 0);

DO $$
DECLARE
  rec RECORD;
  bad_count BIGINT;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ${PMS_PRECHECK_COLUMNS_SQL}
    ) AS cols(tbl, col)
  LOOP
    EXECUTE format(
      'SELECT COUNT(*)::bigint FROM public.%I WHERE %I IS NOT NULL AND (%I IN (''NaN''::double precision, ''Infinity''::double precision, ''-Infinity''::double precision) OR ABS(%I) > 90071992547409.91::double precision)',
      rec.tbl, rec.col, rec.col, rec.col
    ) INTO bad_count;
    IF bad_count > 0 THEN
      RAISE EXCEPTION 'PMS_PENCE_CONVERSION_MISMATCH: non-finite or out-of-range float detected in %.% (count=%)', rec.tbl, rec.col, bad_count;
    END IF;
  END LOOP;

  SELECT COUNT(*)::bigint INTO bad_count
    FROM public.matters
   WHERE ${MATTER_RETAINER_GBP_TEXT_EXPR} IS NOT NULL
     AND (
       ${MATTER_RETAINER_GBP_TEXT_EXPR} !~ '^\\s*[-+]?[0-9]+(\\.[0-9]+)?\\s*$'
       OR (${MATTER_RETAINER_GBP_TEXT_EXPR})::numeric < 0
       OR (${MATTER_RETAINER_GBP_TEXT_EXPR})::numeric > 90071992547409.91
     );
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'PMS_PENCE_CONVERSION_MISMATCH: invalid or out-of-range retainerMoniesOnAccountGbp detected in matters (count=%)', bad_count;
  END IF;
END $$;

UPDATE public.pms_fee_earners
   SET charge_out_rate_pence = ROUND((charge_out_rate::numeric) * 100)::bigint;

UPDATE public.pms_matters
   SET fee_estimate_pence = ROUND((fee_estimate::numeric) * 100)::bigint;

UPDATE public.pms_matter_financials
   SET current_fee_estimate_pence = ROUND((current_fee_estimate::numeric) * 100)::bigint,
       wip_value_pence = ROUND((wip_value::numeric) * 100)::bigint,
       total_time_value_pence = ROUND((total_time_value::numeric) * 100)::bigint,
       billed_fees_ex_vat_pence = ROUND((billed_fees_ex_vat::numeric) * 100)::bigint,
       billed_disb_ex_vat_pence = ROUND((billed_disb_ex_vat::numeric) * 100)::bigint,
       billed_vat_pence = ROUND((billed_vat::numeric) * 100)::bigint,
       billed_total_inc_vat_pence = ROUND((billed_total_inc_vat::numeric) * 100)::bigint,
       cash_received_pence = ROUND((cash_received::numeric) * 100)::bigint,
       outstanding_debt_pence = ROUND((outstanding_debt::numeric) * 100)::bigint,
       unbilled_disbursements_pence = ROUND((unbilled_disbursements::numeric) * 100)::bigint,
       client_account_balance_pence = ROUND((client_account_balance::numeric) * 100)::bigint;

UPDATE public.pms_fee_estimates
   SET estimated_fees_ex_vat_pence = ROUND((estimated_fees_ex_vat::numeric) * 100)::bigint;

UPDATE public.pms_invoices
   SET total_inc_vat_pence = ROUND((total_inc_vat::numeric) * 100)::bigint;

UPDATE public.pms_payments
   SET amount_pence = ROUND((amount::numeric) * 100)::bigint;

UPDATE public.pms_time_entries
   SET value_pence = ROUND((value::numeric) * 100)::bigint;

UPDATE public.pms_disbursements
   SET amount_ex_vat_pence = ROUND((amount_ex_vat::numeric) * 100)::bigint;

UPDATE public.pms_client_account_entries
   SET amount_pence = ROUND((amount::numeric) * 100)::bigint,
       balance_after_pence = ROUND((balance_after::numeric) * 100)::bigint;

UPDATE public.matters
   SET retainer_monies_on_account_pence = CASE
     WHEN ${MATTER_RETAINER_GBP_TEXT_EXPR} IS NULL THEN NULL
     ELSE ROUND(((${MATTER_RETAINER_GBP_TEXT_EXPR})::numeric) * 100)::bigint
   END;
`.trim(),
    afterUpSql: async (client, ctx) => {
      const pmsPenceVerification = await verifyPmsMoneyPenceConversionInClient(
        client,
        ctx,
      );
      return { pmsPenceVerification };
    },
    downSql: `
ALTER TABLE public.matters
  DROP COLUMN IF EXISTS retainer_monies_on_account_pence;

ALTER TABLE public.pms_client_account_entries
  DROP COLUMN IF EXISTS balance_after_pence,
  DROP COLUMN IF EXISTS amount_pence;

ALTER TABLE public.pms_disbursements
  DROP COLUMN IF EXISTS amount_ex_vat_pence;

ALTER TABLE public.pms_time_entries
  DROP COLUMN IF EXISTS value_pence;

ALTER TABLE public.pms_payments
  DROP COLUMN IF EXISTS amount_pence;

ALTER TABLE public.pms_invoices
  DROP COLUMN IF EXISTS total_inc_vat_pence;

ALTER TABLE public.pms_fee_estimates
  DROP COLUMN IF EXISTS estimated_fees_ex_vat_pence;

ALTER TABLE public.pms_matter_financials
  DROP COLUMN IF EXISTS client_account_balance_pence,
  DROP COLUMN IF EXISTS unbilled_disbursements_pence,
  DROP COLUMN IF EXISTS outstanding_debt_pence,
  DROP COLUMN IF EXISTS cash_received_pence,
  DROP COLUMN IF EXISTS billed_total_inc_vat_pence,
  DROP COLUMN IF EXISTS billed_vat_pence,
  DROP COLUMN IF EXISTS billed_disb_ex_vat_pence,
  DROP COLUMN IF EXISTS billed_fees_ex_vat_pence,
  DROP COLUMN IF EXISTS total_time_value_pence,
  DROP COLUMN IF EXISTS wip_value_pence,
  DROP COLUMN IF EXISTS current_fee_estimate_pence;

ALTER TABLE public.pms_matters
  DROP COLUMN IF EXISTS fee_estimate_pence;

ALTER TABLE public.pms_fee_earners
  DROP COLUMN IF EXISTS charge_out_rate_pence;
`.trim(),
  };

export const ENGAGEMENT_AND_CHASING_MIGRATION_0028: TenantMigrationDefinition = {
  version: '0028',
  name: '0028_engagement_and_chasing_expand',
  description:
    'Expand-phase migration adding public.communication_chases, public.communication_chase_events, public.engagement_dispatches, evidence_artifacts.purpose (R817), documents.primary_enquiry_id, and email_outbox.{matter_id, quote_id, enquiry_id} links (R823 / R826, ADR 0042, S1-06).',
  dependsOn: ['0001', '0009', '0010', '0019', '0023', '0025'],
  tablesChanged: [
    'communication_chases',
    'communication_chase_events',
    'engagement_dispatches',
    'evidence_artifacts',
    'documents',
    'email_outbox',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_communication_chase_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS public.tenant_communication_chase_event_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS public.tenant_engagement_dispatch_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.communication_chases (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('engagement_letter', 'quote', 'money_on_account')),
  entity_id TEXT NOT NULL,
  matter_id TEXT NULL,
  quote_id TEXT NULL,
  recipient_email TEXT NULL,
  recipient_name TEXT NULL,
  sent_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'stopped', 'completed', 'needs_owner', 'failed')),
  stopped_reason TEXT NULL CHECK (
    stopped_reason IS NULL OR stopped_reason IN (
      'signed', 'accepted', 'declined', 'expired', 'superseded',
      'received', 'withdrawn', 'cancelled', 'manual_stop', 'matter_closed', 'entity_missing'
    )
  ),
  stopped_at TIMESTAMPTZ NULL,
  stopped_by_person_id TEXT NULL,
  last_chased_at TIMESTAMPTZ NULL,
  next_step_index INTEGER NOT NULL DEFAULT 1 CHECK (next_step_index BETWEEN 1 AND 4),
  next_action_at TIMESTAMPTZ NULL,
  consecutive_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failure_count >= 0),
  last_error_code TEXT NULL,
  created_by_person_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_communication_chases_active
  ON public.communication_chases (tenant_id, entity_kind, entity_id)
  WHERE status IN ('active', 'needs_owner');

CREATE INDEX IF NOT EXISTS idx_communication_chases_due
  ON public.communication_chases (tenant_id, status, next_action_at ASC)
  WHERE status = 'active' AND next_action_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_communication_chases_matter
  ON public.communication_chases (tenant_id, matter_id)
  WHERE matter_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.communication_chase_events (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chase_id TEXT NOT NULL,
  step_index INTEGER NOT NULL CHECK (step_index IN (1, 2, 3)),
  action_kind TEXT NOT NULL CHECK (action_kind IN ('chase_email', 'escalation_task')),
  outcome TEXT NOT NULL CHECK (
    outcome IN (
      'executed',
      'skipped_emails_disabled',
      'skipped_no_recipient',
      'suppressed_restricted',
      'escalation_unassigned',
      'step_failed'
    )
  ),
  outbox_email_id TEXT NULL,
  task_id TEXT NULL,
  executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, chase_id)
    REFERENCES public.communication_chases (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT uq_communication_chase_events_step UNIQUE (tenant_id, chase_id, step_index)
);

CREATE TABLE IF NOT EXISTS public.engagement_dispatches (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('client_care', 'non_engagement')),
  matter_id TEXT NULL,
  enquiry_id TEXT NULL,
  document_id TEXT NULL,
  outbox_email_id TEXT NULL,
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'signed', 'withdrawn')),
  sent_at TIMESTAMPTZ NOT NULL,
  sent_by_person_id TEXT NOT NULL,
  signed_evidence_artifact_id TEXT NULL,
  signed_at TIMESTAMPTZ NULL,
  signed_by_person_id TEXT NULL,
  intake_check_record_id TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_engagement_dispatches_idempotency UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_engagement_dispatches_tenant_matter
  ON public.engagement_dispatches (tenant_id, matter_id, sent_at DESC)
  WHERE matter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_engagement_dispatches_tenant_enquiry
  ON public.engagement_dispatches (tenant_id, enquiry_id, sent_at DESC)
  WHERE enquiry_id IS NOT NULL;

ALTER TABLE public.evidence_artifacts
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'cdd'
  CHECK (purpose IN ('cdd', 'engagement_signed', 'moa_receipt', 'general'));

ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS primary_enquiry_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_documents_tenant_enquiry
  ON public.documents (tenant_id, primary_enquiry_id)
  WHERE primary_enquiry_id IS NOT NULL;

ALTER TABLE public.email_outbox
  ADD COLUMN IF NOT EXISTS matter_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS quote_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS enquiry_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_matter
  ON public.email_outbox (tenant_id, matter_id, created_at DESC)
  WHERE matter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_quote
  ON public.email_outbox (tenant_id, quote_id, created_at DESC)
  WHERE quote_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_enquiry
  ON public.email_outbox (tenant_id, enquiry_id, created_at DESC)
  WHERE enquiry_id IS NOT NULL;
`.trim(),
  downSql: `
DROP INDEX IF EXISTS idx_email_outbox_tenant_enquiry;
DROP INDEX IF EXISTS idx_email_outbox_tenant_quote;
DROP INDEX IF EXISTS idx_email_outbox_tenant_matter;

ALTER TABLE public.email_outbox
  DROP COLUMN IF EXISTS enquiry_id,
  DROP COLUMN IF EXISTS quote_id,
  DROP COLUMN IF EXISTS matter_id;

DROP INDEX IF EXISTS idx_documents_tenant_enquiry;

ALTER TABLE public.documents
  DROP COLUMN IF EXISTS primary_enquiry_id;

ALTER TABLE public.evidence_artifacts
  DROP COLUMN IF EXISTS purpose;

DROP INDEX IF EXISTS idx_engagement_dispatches_tenant_enquiry;
DROP INDEX IF EXISTS idx_engagement_dispatches_tenant_matter;
DROP TABLE IF EXISTS public.engagement_dispatches;

DROP TABLE IF EXISTS public.communication_chase_events;
DROP INDEX IF EXISTS idx_communication_chases_matter;
DROP INDEX IF EXISTS idx_communication_chases_due;
DROP INDEX IF EXISTS uq_communication_chases_active;
DROP TABLE IF EXISTS public.communication_chases;

DROP SEQUENCE IF EXISTS public.tenant_engagement_dispatch_id_seq;
DROP SEQUENCE IF EXISTS public.tenant_communication_chase_event_id_seq;
DROP SEQUENCE IF EXISTS public.tenant_communication_chase_id_seq;
`.trim(),
};

export const QUOTES_POA_AND_DISPATCH_MIGRATION_0029: TenantMigrationDefinition = {
  version: '0029',
  name: '0029_quotes_poa_and_dispatch_expand',
  description:
    'Expand-phase migration adding integer-pence Payment on Account, email dispatch metadata, and Price Transparency snapshot columns to public.quotes (S1-07).',
  dependsOn: ['0010', '0019', '0028'],
  tablesChanged: ['quotes'],
  upSql: `
ALTER TABLE public.quotes
  ADD COLUMN IF NOT EXISTS payment_on_account_pence BIGINT NULL CHECK (payment_on_account_pence IS NULL OR payment_on_account_pence >= 0),
  ADD COLUMN IF NOT EXISTS payment_on_account_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sent_to_email TEXT NULL,
  ADD COLUMN IF NOT EXISTS sent_by_person_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_sent_outbox_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS price_transparency_snapshot_json JSONB NULL;

UPDATE public.quotes
   SET payment_on_account_pence = ROUND((payment_on_account_gbp::numeric) * 100)::bigint
 WHERE payment_on_account_gbp IS NOT NULL
   AND payment_on_account_pence IS NULL
   AND payment_on_account_gbp >= 0;

UPDATE public.quotes
   SET payment_on_account_required = TRUE
 WHERE payment_on_account_pence IS NOT NULL
   AND payment_on_account_pence > 0
   AND payment_on_account_required = FALSE;
`.trim(),
  downSql: `
ALTER TABLE public.quotes
  DROP COLUMN IF EXISTS price_transparency_snapshot_json,
  DROP COLUMN IF EXISTS last_sent_outbox_id,
  DROP COLUMN IF EXISTS sent_by_person_id,
  DROP COLUMN IF EXISTS sent_to_email,
  DROP COLUMN IF EXISTS payment_on_account_required,
  DROP COLUMN IF EXISTS payment_on_account_pence;
`.trim(),
};

export const MONEY_ON_ACCOUNT_MIGRATION_0030: TenantMigrationDefinition = {
  version: '0030',
  name: '0030_money_on_account_expand',
  description:
    'Expand-phase migration adding public.money_on_account_requests, public.money_on_account_receipts (with uq_moa_receipts_tenant_pms_tx), and sequences (ADR 0043, S1-08).',
  dependsOn: ['0009', '0010', '0013', '0023', '0027', '0028', '0029'],
  tablesChanged: [
    'money_on_account_requests',
    'money_on_account_receipts',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_moa_request_id_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS public.tenant_moa_receipt_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.money_on_account_requests (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  quote_id TEXT NULL,
  payment_reference TEXT NOT NULL,
  requested_amount_pence BIGINT NOT NULL CHECK (requested_amount_pence > 0),
  currency TEXT NOT NULL DEFAULT 'GBP' CHECK (currency = 'GBP'),
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'requested', 'part_received', 'received', 'cancelled')),
  requested_at TIMESTAMPTZ NULL,
  requested_by_person_id TEXT NULL,
  outbox_email_id TEXT NULL,
  bank_details_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  intake_check_record_id TEXT NULL,
  notes TEXT NULL,
  cancelled_at TIMESTAMPTZ NULL,
  cancelled_by_person_id TEXT NULL,
  cancellation_reason TEXT NULL,
  idempotency_key TEXT NULL,
  row_version INTEGER NOT NULL DEFAULT 1,
  created_by_person_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_moa_requests_payment_ref UNIQUE (tenant_id, payment_reference)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_moa_requests_idempotency_key
  ON public.money_on_account_requests (tenant_id, matter_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_moa_requests_tenant_matter
  ON public.money_on_account_requests (tenant_id, matter_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.money_on_account_receipts (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual', 'pms_ledger')),
  amount_pence BIGINT NOT NULL CHECK (amount_pence > 0),
  received_date TEXT NOT NULL,
  bank_reference TEXT NULL,
  notes TEXT NULL,
  pms_transaction_id TEXT NULL,
  pms_matter_code TEXT NULL,
  intake_check_record_id TEXT NULL,
  evidence_artifact_id TEXT NULL,
  idempotency_key TEXT NULL,
  recorded_by_person_id TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reversed_at TIMESTAMPTZ NULL,
  reversed_by_person_id TEXT NULL,
  reversal_reason TEXT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES public.money_on_account_requests (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_moa_receipts_request
  ON public.money_on_account_receipts (tenant_id, request_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_moa_receipts_matter
  ON public.money_on_account_receipts (tenant_id, matter_id, recorded_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_moa_receipts_tenant_pms_tx
  ON public.money_on_account_receipts (tenant_id, pms_transaction_id)
  WHERE pms_transaction_id IS NOT NULL AND reversed_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_moa_receipts_idempotency_key
  ON public.money_on_account_receipts (tenant_id, request_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
`.trim(),
  downSql: `
DROP INDEX IF EXISTS uq_moa_receipts_idempotency_key;
DROP INDEX IF EXISTS uq_moa_receipts_tenant_pms_tx;
DROP INDEX IF EXISTS idx_moa_receipts_matter;
DROP INDEX IF EXISTS idx_moa_receipts_request;
DROP TABLE IF EXISTS public.money_on_account_receipts;

DROP INDEX IF EXISTS idx_moa_requests_tenant_matter;
DROP INDEX IF EXISTS uq_moa_requests_idempotency_key;
DROP TABLE IF EXISTS public.money_on_account_requests;

DROP SEQUENCE IF EXISTS public.tenant_moa_receipt_id_seq;
DROP SEQUENCE IF EXISTS public.tenant_moa_request_id_seq;
`.trim(),
};

export const INFORMATION_BARRIERS_MIGRATION_0031: TenantMigrationDefinition = {
  version: '0031',
  name: '0031_information_barriers_expand',
  description:
    'Expand-phase migration creating public.information_barriers, public.information_barrier_targets, public.information_barrier_principals, BAR sequence, outbox recipient/target attribution columns + dropped_barrier status, and idempotent backfill of legacy has_ethical_wall matters (ADR 0044, S1-09a, R885, R887, R888, R899, R902).',
  dependsOn: ['0009', '0010', '0013', '0014', '0019', '0020', '0028'],
  backfillSignature: 's1-09a-0031-v2',
  tablesChanged: [
    'information_barriers',
    'information_barrier_targets',
    'information_barrier_principals',
    'email_outbox',
    'teams_activity_outbox',
    'tenant_record_sequences',
  ],
  upSql: `
CREATE SEQUENCE IF NOT EXISTS public.tenant_information_barrier_id_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS public.information_barriers (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'lifted')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('manual', 'conflict_decision', 'migrated_ethical_wall')),
  source_matter_id TEXT NULL,
  source_conflict_match_id TEXT NULL,
  approved_by_person_id TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  created_by_person_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_person_id TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lifted_by_person_id TEXT NULL,
  lifted_at TIMESTAMPTZ NULL,
  lift_reason TEXT NULL,
  row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, source_matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE SET NULL (source_matter_id),
  FOREIGN KEY (tenant_id, approved_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, created_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, updated_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, lifted_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_info_barriers_actor_consistency CHECK (
    source_kind = 'migrated_ethical_wall'
    OR (created_by_person_id IS NOT NULL AND updated_by_person_id IS NOT NULL)
  ),
  CONSTRAINT chk_info_barriers_approver_consistency CHECK (
    ((approved_by_person_id IS NULL) = (approved_at IS NULL))
    AND (
      source_kind = 'migrated_ethical_wall'
      OR (approved_by_person_id IS NOT NULL AND approved_at IS NOT NULL)
    )
  ),
  CONSTRAINT chk_info_barriers_lift_consistency CHECK (
    (status = 'active' AND lifted_at IS NULL AND lifted_by_person_id IS NULL AND lift_reason IS NULL)
    OR (
      status = 'lifted'
      AND lifted_at IS NOT NULL
      AND lifted_by_person_id IS NOT NULL
      AND length(trim(COALESCE(lift_reason, ''))) > 0
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_info_barriers_tenant_status_updated
  ON public.information_barriers (tenant_id, status, updated_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_info_barriers_tenant_source_matter
  ON public.information_barriers (tenant_id, source_matter_id)
  WHERE source_matter_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_info_barriers_active_conflict_match
  ON public.information_barriers (tenant_id, source_matter_id, source_conflict_match_id)
  WHERE status = 'active'
    AND source_matter_id IS NOT NULL
    AND source_conflict_match_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.information_barrier_targets (
  tenant_id TEXT NOT NULL,
  barrier_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('matter', 'person', 'organisation', 'document')),
  target_id TEXT NOT NULL,
  added_by_person_id TEXT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, barrier_id, target_type, target_id),
  FOREIGN KEY (tenant_id, barrier_id)
    REFERENCES public.information_barriers (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, added_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_info_barrier_targets_lookup
  ON public.information_barrier_targets (tenant_id, target_type, target_id, barrier_id);

CREATE TABLE IF NOT EXISTS public.information_barrier_principals (
  tenant_id TEXT NOT NULL,
  barrier_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  added_by_person_id TEXT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note TEXT NULL,
  PRIMARY KEY (tenant_id, barrier_id, person_id, effect),
  FOREIGN KEY (tenant_id, barrier_id)
    REFERENCES public.information_barriers (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, added_by_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_info_barrier_principals_person
  ON public.information_barrier_principals (tenant_id, person_id, effect, barrier_id);

CREATE INDEX IF NOT EXISTS idx_info_barrier_principals_barrier_effect
  ON public.information_barrier_principals (tenant_id, barrier_id, effect, person_id);

ALTER TABLE public.email_outbox
  ADD COLUMN IF NOT EXISTS recipient_person_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS target_person_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS target_organisation_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS related_matter_ids_json JSONB NULL;

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.email_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_allowlist%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.email_outbox
    ADD CONSTRAINT chk_email_outbox_status_0031
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'failed_permanent'));
END $$;

DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX IF NOT EXISTS idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'failed_permanent');

CREATE INDEX IF NOT EXISTS idx_email_outbox_pending_recipient
  ON public.email_outbox (tenant_id, status, recipient_person_id)
  WHERE status IN ('pending', 'sending') AND recipient_person_id IS NOT NULL;

ALTER TABLE public.teams_activity_outbox
  ADD COLUMN IF NOT EXISTS matter_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS quote_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS enquiry_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS target_person_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS target_organisation_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS related_matter_ids_json JSONB NULL;

WITH matched_internal_email_recipients AS (
  SELECT eo.tenant_id,
         eo.id AS outbox_id,
         MIN(p.id) AS unique_person_id,
         COUNT(DISTINCT p.id) AS match_count
    FROM public.email_outbox eo
    JOIN public.people p
      ON p.tenant_id = eo.tenant_id
     AND p.is_employee = TRUE
     AND p.merged_into_id IS NULL
    LEFT JOIN public.employee_employment_records eer
      ON eer.tenant_id = p.tenant_id
     AND eer.person_id = p.id
   WHERE COALESCE(eer.employment_json->>'status', '') <> 'Leaver'
     AND eo.status IN ('pending', 'sending')
     AND eo.recipient_person_id IS NULL
     AND (
       eo.template_key LIKE 'notification.%'
       OR eo.template_key LIKE 'notification-digest-%'
     )
     AND jsonb_typeof(eo.recipients_json->'to') = 'array'
     AND jsonb_array_length(eo.recipients_json->'to') = 1
     AND COALESCE(
       CASE
         WHEN jsonb_typeof(eo.recipients_json->'cc') = 'array'
           THEN jsonb_array_length(eo.recipients_json->'cc')
         ELSE 0
       END,
       0
     ) = 0
     AND COALESCE(
       CASE
         WHEN jsonb_typeof(eo.recipients_json->'bcc') = 'array'
           THEN jsonb_array_length(eo.recipients_json->'bcc')
         ELSE 0
       END,
       0
     ) = 0
     AND length(trim(COALESCE(eo.recipients_json->'to'->>0, ''))) > 0
     AND (
       lower(trim(COALESCE(p.primary_email_lower, ''))) = lower(trim(eo.recipients_json->'to'->>0))
       OR lower(trim(COALESCE(eer.employment_json->'systems'->>'firmWorkEmail', ''))) = lower(trim(eo.recipients_json->'to'->>0))
       OR EXISTS (
         SELECT 1
           FROM public.person_emails pe
          WHERE pe.tenant_id = p.tenant_id
            AND pe.person_id = p.id
            AND pe.active = TRUE
            AND lower(trim(pe.email_lower)) = lower(trim(eo.recipients_json->'to'->>0))
       )
     )
   GROUP BY eo.tenant_id, eo.id
)
UPDATE public.email_outbox eo
   SET recipient_person_id = mr.unique_person_id
  FROM matched_internal_email_recipients mr
 WHERE eo.tenant_id = mr.tenant_id
   AND eo.id = mr.outbox_id
   AND mr.match_count = 1
   AND eo.recipient_person_id IS NULL;

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.teams_activity_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_unbound%'
  LOOP
    EXECUTE format('ALTER TABLE public.teams_activity_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.teams_activity_outbox
    ADD CONSTRAINT chk_teams_activity_outbox_status_0031
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_unbound', 'failed_permanent'));
END $$;

CREATE INDEX IF NOT EXISTS idx_teams_activity_outbox_pending_matter
  ON public.teams_activity_outbox (tenant_id, status, recipient_person_id, matter_id)
  WHERE status IN ('pending', 'sending');

DO $$
DECLARE
  v_m RECORD;
  v_actor_id TEXT;
  v_allow_json JSONB;
  v_high_seq BIGINT;
  v_seq_val BIGINT;
  v_barrier_id TEXT;
BEGIN
  FOR v_m IN
    SELECT m.tenant_id,
           m.id,
           m.matter_number,
           m.conflict_cleared_by_id,
           m.responsible_partner_id,
           m.supervisor_id,
           m.responsible_fee_earner_id,
           (
    CASE
      WHEN (m.opening_record_json->>'hasRestrictedAccessUserIds') = 'true'
        THEN CASE
          WHEN jsonb_typeof(m.opening_record_json->'restrictedAccessUserIdsFallback') = 'array'
            THEN m.opening_record_json->'restrictedAccessUserIdsFallback'
          WHEN jsonb_typeof(m.restricted_access_user_ids_json) = 'array'
            THEN m.restricted_access_user_ids_json
          ELSE '[]'::jsonb
        END
      WHEN (m.opening_record_json->>'hasRestrictedAccessUserIds') = 'false'
        THEN '[]'::jsonb
      WHEN jsonb_typeof(m.restricted_access_user_ids_json) = 'array'
        THEN m.restricted_access_user_ids_json
      ELSE '[]'::jsonb
    END
  ) AS allow_json
      FROM public.matters m
     WHERE m.has_ethical_wall = TRUE
       AND m.client_id <> 'O-KEYDATE-STUB'
       AND NOT EXISTS (
         SELECT 1
           FROM public.information_barrier_targets ibt
           JOIN public.information_barriers ib
             ON ib.tenant_id = ibt.tenant_id
            AND ib.id = ibt.barrier_id
          WHERE ibt.tenant_id = m.tenant_id
            AND ibt.target_type = 'matter'
            AND ibt.target_id = m.id
            AND ib.status = 'active'
       )
     ORDER BY m.tenant_id ASC, m.id ASC
  LOOP
    v_allow_json := COALESCE(v_m.allow_json, '[]'::jsonb);

    v_actor_id := COALESCE(
      (SELECT p.id FROM public.people p WHERE p.tenant_id = v_m.tenant_id AND p.id = v_m.conflict_cleared_by_id AND p.is_employee = TRUE AND p.merged_into_id IS NULL LIMIT 1),
      (SELECT p.id FROM public.people p WHERE p.tenant_id = v_m.tenant_id AND p.id = v_m.responsible_partner_id AND p.is_employee = TRUE AND p.merged_into_id IS NULL LIMIT 1),
      (SELECT p.id FROM public.people p WHERE p.tenant_id = v_m.tenant_id AND p.id = v_m.supervisor_id AND p.is_employee = TRUE AND p.merged_into_id IS NULL LIMIT 1),
      (SELECT p.id FROM public.people p WHERE p.tenant_id = v_m.tenant_id AND p.id = v_m.responsible_fee_earner_id AND p.is_employee = TRUE AND p.merged_into_id IS NULL LIMIT 1),
      (SELECT p.id
         FROM jsonb_array_elements_text(v_allow_json) AS _el(person_id)
         JOIN public.people p
           ON p.tenant_id = v_m.tenant_id
          AND p.id = _el.person_id
          AND p.is_employee = TRUE
          AND p.merged_into_id IS NULL
        LIMIT 1)
    );

    SELECT GREATEST(
      COALESCE((SELECT MAX(CASE WHEN id ~ '^BAR-[0-9]+$' THEN SUBSTRING(id FROM 5)::bigint ELSE 0 END)
                  FROM public.information_barriers
                 WHERE tenant_id = v_m.tenant_id), 0),
      COALESCE((SELECT last_value
                  FROM public.tenant_record_sequences
                 WHERE tenant_id = v_m.tenant_id AND counter_key = 'BAR'), 0)
    ) INTO v_high_seq;

    v_seq_val := nextval('public.tenant_information_barrier_id_seq');
    IF v_seq_val <= v_high_seq THEN
      v_seq_val := v_high_seq + 1;
    END IF;

    INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
    VALUES (v_m.tenant_id, 'BAR', v_seq_val)
    ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
      last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value);

    v_barrier_id := 'BAR-' || LPAD(v_seq_val::text, 6, '0');

    INSERT INTO public.information_barriers (
      tenant_id, id, name, reason, status, source_kind,
      source_matter_id, source_conflict_match_id,
      approved_by_person_id, approved_at,
      created_by_person_id, created_at, updated_by_person_id, updated_at,
      row_version
    ) VALUES (
      v_m.tenant_id,
      v_barrier_id,
      'Migrated ethical wall (' || COALESCE(NULLIF(trim(v_m.matter_number), ''), v_m.id) || ')',
      'Migrated from legacy ethical wall flag by migration 0031.',
      'active',
      'migrated_ethical_wall',
      v_m.id,
      NULL,
      NULL,
      NULL,
      v_actor_id,
      NOW(),
      v_actor_id,
      NOW(),
      1
    );

    INSERT INTO public.information_barrier_targets (
      tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
    ) VALUES (
      v_m.tenant_id, v_barrier_id, 'matter', v_m.id, v_actor_id, NOW()
    );

    IF jsonb_array_length(v_allow_json) > 0 THEN
      INSERT INTO public.information_barrier_principals (
        tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
      )
      SELECT DISTINCT v_m.tenant_id, v_barrier_id, p.id, 'allow', v_actor_id, NOW(),
             'Migrated explicit legacy allow-list principal'
        FROM jsonb_array_elements_text(v_allow_json) AS elem(person_id)
        JOIN public.people p
          ON p.tenant_id = v_m.tenant_id
         AND p.id = elem.person_id
         AND p.is_employee = TRUE
         AND p.merged_into_id IS NULL
      ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO public.information_barrier_principals (
        tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
      )
      SELECT DISTINCT m2.tenant_id, v_barrier_id, p.id, 'allow', v_actor_id, NOW(),
             'Migrated named participant (empty allow-list fallback)'
        FROM public.matters m2
        CROSS JOIN LATERAL (
    SELECT m2.responsible_partner_id AS person_id FROM (VALUES (1)) AS _p_responsible_partner_id WHERE m2.responsible_partner_id IS NOT NULL AND length(trim(m2.responsible_partner_id)) > 0
    UNION
    SELECT m2.supervisor_id AS person_id FROM (VALUES (1)) AS _p_supervisor_id WHERE m2.supervisor_id IS NOT NULL AND length(trim(m2.supervisor_id)) > 0
    UNION
    SELECT m2.responsible_fee_earner_id AS person_id FROM (VALUES (1)) AS _p_responsible_fee_earner_id WHERE m2.responsible_fee_earner_id IS NOT NULL AND length(trim(m2.responsible_fee_earner_id)) > 0
    UNION
    SELECT tm.person_id AS person_id FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(m2.opening_record_json->'teamMemberIds') = 'array' THEN m2.opening_record_json->'teamMemberIds' ELSE '[]'::jsonb END) AS tm(person_id) WHERE length(trim(tm.person_id)) > 0
  ) AS np
        JOIN public.people p
          ON p.tenant_id = m2.tenant_id
         AND p.id = np.person_id
         AND p.is_employee = TRUE
         AND p.merged_into_id IS NULL
       WHERE m2.tenant_id = v_m.tenant_id
         AND m2.id = v_m.id
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END $$;
`.trim(),
  afterUpSql: async (client, ctx) => {
    const countRes = await client.query<{
      cnt: string | number;
      without_principals_cnt: string | number;
    }>(
      `SELECT COUNT(*)::int AS cnt,
              COUNT(*) FILTER (
                WHERE NOT EXISTS (
                  SELECT 1
                    FROM public.information_barrier_principals ibp
                   WHERE ibp.tenant_id = ib.tenant_id
                     AND ibp.barrier_id = ib.id
                     AND ibp.effect = 'allow'
                )
              )::int AS without_principals_cnt
         FROM public.information_barriers ib
        WHERE ib.tenant_id = $1
          AND ib.source_kind = 'migrated_ethical_wall'`,
      [ctx.tenantId],
    );
    const migratedEthicalWallCount = Number(countRes.rows[0]?.cnt ?? 0);
    const migratedWithoutPrincipalsCount = Number(
      countRes.rows[0]?.without_principals_cnt ?? 0,
    );
    return {
      migratedEthicalWallCount,
      migratedWithoutPrincipalsCount,
    };
  },
  afterCommit: (ctx, verificationMetadata) => {
    const migratedEthicalWallCount = Number(
      verificationMetadata?.migratedEthicalWallCount ?? 0,
    );
    const migratedWithoutPrincipalsCount = Number(
      verificationMetadata?.migratedWithoutPrincipalsCount ?? 0,
    );
    emitTenancyTelemetryEvent({
      eventName: 'job.migrate.ethical_walls_migrated',
      tenantId: ctx.tenantId,
      correlationId: ctx.correlationId,
      properties: {
        migratedEthicalWallCount,
        migratedWithoutPrincipalsCount,
      },
    });
  },
  downSql: `
UPDATE public.email_outbox
   SET status = 'dropped_allowlist'
 WHERE status = 'dropped_barrier';

UPDATE public.teams_activity_outbox
   SET status = 'dropped_allowlist'
 WHERE status = 'dropped_barrier';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.email_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_barrier%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.email_outbox
    ADD CONSTRAINT email_outbox_status_check
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'failed_permanent'));

  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.teams_activity_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_barrier%'
  LOOP
    EXECUTE format('ALTER TABLE public.teams_activity_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.teams_activity_outbox
    ADD CONSTRAINT teams_activity_outbox_status_check
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_unbound', 'failed_permanent'));
END $$;

DROP INDEX IF EXISTS public.idx_email_outbox_pending_recipient;
DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX IF NOT EXISTS idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'failed_permanent');

DROP INDEX IF EXISTS public.idx_teams_activity_outbox_pending_matter;

ALTER TABLE public.email_outbox
  DROP COLUMN IF EXISTS related_matter_ids_json,
  DROP COLUMN IF EXISTS target_organisation_id,
  DROP COLUMN IF EXISTS target_person_id,
  DROP COLUMN IF EXISTS recipient_person_id;

ALTER TABLE public.teams_activity_outbox
  DROP COLUMN IF EXISTS related_matter_ids_json,
  DROP COLUMN IF EXISTS target_organisation_id,
  DROP COLUMN IF EXISTS target_person_id,
  DROP COLUMN IF EXISTS enquiry_id,
  DROP COLUMN IF EXISTS quote_id,
  DROP COLUMN IF EXISTS matter_id;

DROP INDEX IF EXISTS public.idx_info_barrier_principals_barrier_effect;
DROP INDEX IF EXISTS public.idx_info_barrier_principals_person;
DROP TABLE IF EXISTS public.information_barrier_principals;

DROP INDEX IF EXISTS public.idx_info_barrier_targets_lookup;
DROP TABLE IF EXISTS public.information_barrier_targets;

DROP INDEX IF EXISTS public.uq_info_barriers_active_conflict_match;
DROP INDEX IF EXISTS public.idx_info_barriers_tenant_source_matter;
DROP INDEX IF EXISTS public.idx_info_barriers_tenant_status_updated;
DROP TABLE IF EXISTS public.information_barriers;

DROP SEQUENCE IF EXISTS public.tenant_information_barrier_id_seq;
DELETE FROM public.tenant_record_sequences WHERE counter_key = 'BAR';
`.trim(),
};

export const EMAIL_OUTBOX_CHASE_STOPPED_MIGRATION_0032: TenantMigrationDefinition = {
  version: '0032',
  name: '0032_email_outbox_chase_stopped_status',
  description:
    'Add dropped_chase_stopped status to public.email_outbox check constraint and scrub partial index so queued chase emails are cancelled atomically when a chase stops (R970).',
  dependsOn: ['0019', '0028', '0031'],
  tablesChanged: ['email_outbox'],
  upSql: `
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.email_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_allowlist%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.email_outbox
    ADD CONSTRAINT chk_email_outbox_status_0032
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent'));
END $$;

DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX IF NOT EXISTS idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent');
`.trim(),
  downSql: `
UPDATE public.email_outbox
   SET status = 'dropped_allowlist'
 WHERE status = 'dropped_chase_stopped';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.email_outbox'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_chase_stopped%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
  ALTER TABLE public.email_outbox
    ADD CONSTRAINT chk_email_outbox_status_0031
    CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'failed_permanent'));
END $$;

DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX IF NOT EXISTS idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'failed_permanent');
`.trim(),
};

export const TASK_REMINDERS_AND_ROLLOUT_MIGRATION_0033: TenantMigrationDefinition = {
  version: '0033',
  name: '0033_task_reminders_and_rollout_expand',
  description:
    'Creates empty tenant_reminder_rollout and task_reminder_states tables for scheduled task reminders (R1030) and backfills stored key_date_approaching notification preference rows to in-app on and email immediate while keeping digest_day_of_week and teams_enabled (R1021, ADR 0035 amendment S2-D20).',
  dependsOn: ['0019', '0032'],
  tablesChanged: [
    'tenant_reminder_rollout',
    'task_reminder_states',
    'user_notification_preferences',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS public.tenant_reminder_rollout (
  tenant_id TEXT PRIMARY KEY,
  rollout_start_date DATE NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.task_reminder_states (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  reminder_kind TEXT NOT NULL CHECK (reminder_kind IN ('task_due_soon', 'task_overdue')),
  recipient_person_id TEXT NOT NULL,
  due_at_snapshot TEXT NOT NULL,
  notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, task_id, reminder_kind, recipient_person_id, due_at_snapshot)
);

CREATE INDEX IF NOT EXISTS idx_task_reminder_states_tenant_task
  ON public.task_reminder_states (tenant_id, task_id);

CREATE INDEX IF NOT EXISTS idx_task_reminder_states_tenant_notified
  ON public.task_reminder_states (tenant_id, notified_at DESC);

UPDATE public.user_notification_preferences
   SET in_app_enabled = TRUE,
       email_frequency = 'immediate',
       updated_at = NOW()
 WHERE notification_kind = 'key_date_approaching';
`.trim(),
  downSql: `
DROP INDEX IF EXISTS public.idx_task_reminder_states_tenant_notified;
DROP INDEX IF EXISTS public.idx_task_reminder_states_tenant_task;
DROP TABLE IF EXISTS public.task_reminder_states;
DROP TABLE IF EXISTS public.tenant_reminder_rollout;
`.trim(),
};

// R1103: Note that the one-time additive `home_pages` update in 0034 is deliberately not undone
// by `downSql` because existing panel configs remain valid under earlier builds and rolling back
// must not overwrite subsequent user customisations.
export const UNDERTAKING_EVIDENCE_AND_ROLLOUT_MIGRATION_0034: TenantMigrationDefinition = {
  version: '0034',
  name: '0034_undertaking_evidence_and_rollout_expand',
  description:
    'Widens evidence_artifacts.purpose CHECK to include undertaking_discharge, creates separate undertaking_reminder_rollout table (leaving tenant_reminder_rollout untouched), and performs a one-time additive home_pages update adding undertakings_and_file_reviews to fee_earner, partner, and supervisor roles when absent.',
  dependsOn: ['0012', '0017', '0028', '0033'],
  tablesChanged: [
    'evidence_artifacts',
    'undertaking_reminder_rollout',
    'tenant_module_configs',
  ],
  upSql: `
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  FOR v_constraint_name IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'evidence_artifacts'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.evidence_artifacts DROP CONSTRAINT %I', v_constraint_name);
  END LOOP;
END $$;

ALTER TABLE public.evidence_artifacts
  ADD CONSTRAINT chk_evidence_artifacts_purpose
  CHECK (purpose IN ('cdd', 'engagement_signed', 'moa_receipt', 'general', 'undertaking_discharge'));

CREATE TABLE IF NOT EXISTS public.undertaking_reminder_rollout (
  tenant_id TEXT PRIMARY KEY,
  rollout_start_date DATE NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

UPDATE public.tenant_module_configs cfg
   SET config_json = jsonb_set(
         CASE
           WHEN jsonb_typeof(cfg.config_json->'roles') = 'array' THEN
             jsonb_set(
               cfg.config_json,
               '{roles}',
               (
                 SELECT COALESCE(
                   jsonb_agg(
                     CASE
                       WHEN (elem->>'key') IN ('fee_earner', 'partner', 'supervisor')
                        AND NOT (
                          (CASE WHEN jsonb_typeof(elem->'primaryPanels') = 'array' THEN elem->'primaryPanels' ELSE '[]'::jsonb END) ? 'undertakings_and_file_reviews'
                          OR (CASE WHEN jsonb_typeof(elem->'summaryPanels') = 'array' THEN elem->'summaryPanels' ELSE '[]'::jsonb END) ? 'undertakings_and_file_reviews'
                        )
                       THEN jsonb_set(
                         elem,
                         '{summaryPanels}',
                         (CASE WHEN jsonb_typeof(elem->'summaryPanels') = 'array' THEN elem->'summaryPanels' ELSE '[]'::jsonb END)
                           || '["undertakings_and_file_reviews"]'::jsonb,
                         TRUE
                       )
                       ELSE elem
                     END
                     ORDER BY ord
                   ),
                   '[]'::jsonb
                 )
                 FROM jsonb_array_elements(cfg.config_json->'roles') WITH ORDINALITY AS arr(elem, ord)
               ),
               TRUE
             )
           ELSE cfg.config_json
         END,
         '{defaultPanelRollouts}',
         COALESCE(
           CASE WHEN jsonb_typeof(cfg.config_json->'defaultPanelRollouts') = 'object' THEN cfg.config_json->'defaultPanelRollouts' ELSE NULL END,
           '{}'::jsonb
         ) || jsonb_build_object('s2_05_undertakings_panel', to_jsonb(NOW())),
         TRUE
       )
 WHERE cfg.config_key = 'home_pages'
   AND NOT (
     COALESCE(
       CASE WHEN jsonb_typeof(cfg.config_json->'defaultPanelRollouts') = 'object' THEN cfg.config_json->'defaultPanelRollouts' ELSE NULL END,
       '{}'::jsonb
     ) ? 's2_05_undertakings_panel'
   );
`.trim(),
  downSql: `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.evidence_artifacts
     WHERE purpose = 'undertaking_discharge'
  ) THEN
    RAISE EXCEPTION 'MIGRATION_0034_ROLLBACK_BLOCKED: Cannot roll back migration 0034 while undertaking_discharge rows exist in public.evidence_artifacts.';
  END IF;
END $$;

DROP TABLE IF EXISTS public.undertaking_reminder_rollout;

ALTER TABLE public.evidence_artifacts
  DROP CONSTRAINT IF EXISTS chk_evidence_artifacts_purpose;

ALTER TABLE public.evidence_artifacts
  ADD CONSTRAINT evidence_artifacts_purpose_check
  CHECK (purpose IN ('cdd', 'engagement_signed', 'moa_receipt', 'general'));
`.trim(),
};

export const MATTER_HANDOVERS_MIGRATION_0035: TenantMigrationDefinition = {
  version: '0035',
  name: '0035_matter_handovers_expand',
  description:
    'Creates matter_handovers and matter_handover_items tables, seeds HO sequence counter, and separately extends email_outbox and teams_activity_outbox status CHECK constraints and scrub retention indexes with cancelled_handover.',
  dependsOn: ['0009', '0010', '0019', '0020', '0031', '0032'],
  tablesChanged: [
    'matter_handovers',
    'matter_handover_items',
    'tenant_record_sequences',
    'email_outbox',
    'teams_activity_outbox',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS public.matter_handovers (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('interactive', 'leaver')),
  matter_id TEXT NULL,
  from_person_id TEXT NOT NULL,
  to_person_id TEXT NOT NULL,
  undertakings_to_person_id TEXT NULL,
  roles_to_transfer_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  move_team_membership BOOLEAN NOT NULL DEFAULT FALSE,
  handover_note TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'declined', 'withdrawn', 'completed', 'cancelled')),
  proposed_by_id TEXT NOT NULL,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by_id TEXT NULL,
  decided_at TIMESTAMPTZ NULL,
  decision_note TEXT NULL,
  acceptance_task_id TEXT NULL,
  confirmation_task_id TEXT NULL,
  confirmed_at TIMESTAMPTZ NULL,
  confirmed_by_id TEXT NULL,
  row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, from_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, to_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, undertakings_to_person_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, proposed_by_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, decided_by_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, confirmed_by_id)
    REFERENCES public.people (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_matter_handovers_note_interactive_only
    CHECK (kind = 'interactive' OR handover_note IS NULL),
  CONSTRAINT chk_matter_handovers_matter_required_interactive
    CHECK (kind <> 'interactive' OR matter_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_matter_handovers_one_open_per_matter
  ON public.matter_handovers (tenant_id, matter_id)
  WHERE status = 'proposed' AND matter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_matter_handovers_matter_proposed
  ON public.matter_handovers (tenant_id, matter_id, proposed_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_matter_handovers_to_person_status
  ON public.matter_handovers (tenant_id, to_person_id, status);

CREATE INDEX IF NOT EXISTS idx_matter_handovers_from_person_status
  ON public.matter_handovers (tenant_id, from_person_id, status);

CREATE TABLE IF NOT EXISTS public.matter_handover_items (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  handover_id TEXT NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type IN ('matter', 'task', 'enquiry', 'quote', 'key_date', 'register_record', 'person', 'organisation', 'outbox_email', 'outbox_teams')),
  record_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('moved', 'skipped_closed', 'deferred_barrier', 'cancelled_outbox', 'flagged_manual')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, handover_id)
    REFERENCES public.matter_handovers (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_matter_handover_items_handover
  ON public.matter_handover_items (tenant_id, handover_id, occurred_at ASC, id ASC);

DO $$
DECLARE
  v_tenant_id TEXT;
  v_max_val BIGINT;
BEGIN
  FOR v_tenant_id IN
    SELECT DISTINCT tenant_id FROM public.matter_handovers
    UNION
    SELECT DISTINCT tenant_id FROM public.tenant_record_sequences
  LOOP
    SELECT COALESCE(MAX(substring(id FROM '^HO-([0-9]+)$')::bigint), 0)
      INTO v_max_val
      FROM public.matter_handovers
     WHERE tenant_id = v_tenant_id
       AND id ~ '^HO-[0-9]+$';

    INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
    VALUES (v_tenant_id, 'HO', v_max_val)
    ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
      last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value);
  END LOOP;
END $$;

DO $$
DECLARE
  v_constraint RECORD;
BEGIN
  FOR v_constraint IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'email_outbox'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_allowlist%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.email_outbox
  ADD CONSTRAINT chk_email_outbox_status_0035
  CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'cancelled_handover', 'failed_permanent'));

DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'cancelled_handover', 'failed_permanent');

DO $$
DECLARE
  v_constraint RECORD;
BEGIN
  FOR v_constraint IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'teams_activity_outbox'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%status%'
       AND pg_get_constraintdef(c.oid) LIKE '%dropped_unbound%'
  LOOP
    EXECUTE format('ALTER TABLE public.teams_activity_outbox DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.teams_activity_outbox
  ADD CONSTRAINT chk_teams_activity_outbox_status_0035
  CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_unbound', 'cancelled_handover', 'failed_permanent'));

DROP INDEX IF EXISTS public.idx_teams_activity_outbox_scrub;
CREATE INDEX idx_teams_activity_outbox_scrub
  ON public.teams_activity_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_unbound', 'cancelled_handover', 'failed_permanent');
`.trim(),
  downSql: `
UPDATE public.email_outbox
   SET status = 'dropped_allowlist',
       updated_at = NOW()
 WHERE status = 'cancelled_handover';

UPDATE public.teams_activity_outbox
   SET status = 'dropped_allowlist',
       updated_at = NOW()
 WHERE status = 'cancelled_handover';

DO $$
DECLARE
  v_constraint RECORD;
BEGIN
  FOR v_constraint IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'email_outbox'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%cancelled_handover%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_outbox DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.email_outbox
  ADD CONSTRAINT chk_email_outbox_status_0032
  CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent'));

DROP INDEX IF EXISTS public.idx_email_outbox_scrub;
CREATE INDEX idx_email_outbox_scrub
  ON public.email_outbox (tenant_id, updated_at)
  WHERE content_scrubbed_at IS NULL
    AND status IN ('sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent');

DO $$
DECLARE
  v_constraint RECORD;
BEGIN
  FOR v_constraint IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'teams_activity_outbox'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%cancelled_handover%'
  LOOP
    EXECUTE format('ALTER TABLE public.teams_activity_outbox DROP CONSTRAINT %I', v_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.teams_activity_outbox
  ADD CONSTRAINT chk_teams_activity_outbox_status_0031
  CHECK (status IN ('pending', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_unbound', 'failed_permanent'));

DROP INDEX IF EXISTS public.idx_teams_activity_outbox_scrub;
CREATE INDEX idx_teams_activity_outbox_scrub
  ON public.teams_activity_outbox (tenant_id, updated_at);

DROP TABLE IF EXISTS public.matter_handover_items;
DROP TABLE IF EXISTS public.matter_handovers;
DELETE FROM public.tenant_record_sequences WHERE counter_key = 'HO';
`.trim(),
};

export const CORRESPONDENCE_LOG_MIGRATION_0036: TenantMigrationDefinition = {
  version: '0036',
  name: '0036_correspondence_log_expand',
  description:
    'Expand-phase migration creating permanent correspondence_entries, correspondence_attachments, and correspondence_pending_blob_deletions tables, COR sequence counter, email_outbox delivery-status sync trigger, permanence triggers on entries and attachments, and non-live reset_non_live_correspondence_log(text) function (ADR 0048, S2-09a, R1155, R1156, R1162, R1172, R1177, R1178).',
  dependsOn: ['0001', '0009', '0010', '0019', '0035'],
  tablesChanged: [
    'correspondence_entries',
    'correspondence_attachments',
    'correspondence_pending_blob_deletions',
    'tenant_record_sequences',
  ],
  upSql: `
CREATE TABLE IF NOT EXISTS public.correspondence_entries (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entry_source TEXT NOT NULL CHECK (entry_source IN ('auto_outbox', 'manual')),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'letter', 'phone', 'meeting', 'portal', 'other')),
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound', 'internal_note')),
  category TEXT NOT NULL CHECK (category IN ('general', 'enquiry', 'quote', 'quote_chase', 'client_care', 'non_engagement', 'money_on_account', 'money_on_account_chase', 'chase', 'costs_update', 'third_party')),
  matter_id TEXT NULL,
  enquiry_id TEXT NULL,
  quote_id TEXT NULL,
  subject TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  sender_display TEXT NOT NULL,
  recipients_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  linked_person_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  linked_organisation_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  logged_by_id TEXT NOT NULL,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  outbox_id TEXT NULL,
  outbox_template_key TEXT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('logged', 'queued', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent')),
  delivery_updated_at TIMESTAMPTZ NULL,
  delivery_failure_code TEXT NULL,
  is_misfiled BOOLEAN NOT NULL DEFAULT FALSE,
  misfiled_reason TEXT NULL,
  misfiled_by_id TEXT NULL,
  misfiled_at TIMESTAMPTZ NULL,
  refiled_to_entry_id TEXT NULL,
  anonymised_at TIMESTAMPTZ NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, enquiry_id)
    REFERENCES public.enquiries (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, quote_id)
    REFERENCES public.quotes (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, refiled_to_entry_id)
    REFERENCES public.correspondence_entries (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_correspondence_entries_parent_required
    CHECK (matter_id IS NOT NULL OR enquiry_id IS NOT NULL OR quote_id IS NOT NULL),
  CONSTRAINT chk_correspondence_entries_source_outbox
    CHECK ((entry_source = 'auto_outbox' AND outbox_id IS NOT NULL) OR (entry_source = 'manual' AND outbox_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_correspondence_entries_outbox
  ON public.correspondence_entries (tenant_id, outbox_id)
  WHERE outbox_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_correspondence_entries_matter
  ON public.correspondence_entries (tenant_id, matter_id, occurred_at DESC, id DESC)
  WHERE matter_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_correspondence_entries_enquiry
  ON public.correspondence_entries (tenant_id, enquiry_id, occurred_at DESC, id DESC)
  WHERE enquiry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_correspondence_entries_quote
  ON public.correspondence_entries (tenant_id, quote_id, occurred_at DESC, id DESC)
  WHERE quote_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.correspondence_attachments (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  storage_mode TEXT NOT NULL CHECK (storage_mode IN ('document_ref', 'correspondence_blob')),
  document_id TEXT NULL,
  storage_provider TEXT NULL,
  storage_key TEXT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL CHECK (scan_status = 'clean'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  anonymised_at TIMESTAMPTZ NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id)
    REFERENCES public.correspondence_entries (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (document_id)
    REFERENCES public.documents (id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_correspondence_attachments_storage
    CHECK (
      (storage_mode = 'document_ref' AND document_id IS NOT NULL AND storage_key IS NULL)
      OR (storage_mode = 'correspondence_blob' AND document_id IS NULL AND storage_provider IS NOT NULL AND storage_key IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_correspondence_attachments_entry
  ON public.correspondence_attachments (tenant_id, entry_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_correspondence_attachments_storage_key
  ON public.correspondence_attachments (tenant_id, storage_key)
  WHERE storage_key IS NOT NULL AND anonymised_at IS NULL;

CREATE TABLE IF NOT EXISTS public.correspondence_pending_blob_deletions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  storage_provider TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('enquiry_anonymisation')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'deleted', 'unavailable_local_fs')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id)
    REFERENCES public.correspondence_entries (tenant_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, attachment_id)
    REFERENCES public.correspondence_attachments (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_correspondence_pending_blob_deletions_open
  ON public.correspondence_pending_blob_deletions (tenant_id, status, created_at ASC)
  WHERE status IN ('pending', 'unavailable_local_fs');

DO $$
DECLARE
  v_tenant_id TEXT;
  v_max_val BIGINT;
BEGIN
  FOR v_tenant_id IN
    SELECT DISTINCT tenant_id FROM public.correspondence_entries
    UNION
    SELECT DISTINCT tenant_id FROM public.tenant_record_sequences
  LOOP
    SELECT COALESCE(MAX(substring(id FROM '^COR-([0-9]+)$')::bigint), 0)
      INTO v_max_val
      FROM public.correspondence_entries
     WHERE tenant_id = v_tenant_id
       AND id ~ '^COR-[0-9]+$';

    INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
    VALUES (v_tenant_id, 'COR', v_max_val)
    ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
      last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.fn_correspondence_entries_permanent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
DECLARE
  v_identity_unchanged BOOLEAN;
  v_content_unchanged BOOLEAN;
  v_delivery_unchanged BOOLEAN;
  v_misfiled_unchanged BOOLEAN;
  v_parties_unchanged BOOLEAN;
  v_matter_unchanged BOOLEAN;
  v_anon_unchanged BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT LIKE 'role_tenant_%' AND right(current_database(), 5) <> '_live' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_DELETE_FORBIDDEN: Correspondence entries are permanent and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  v_identity_unchanged :=
    NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
    AND NEW.id IS NOT DISTINCT FROM OLD.id
    AND NEW.entry_source IS NOT DISTINCT FROM OLD.entry_source
    AND NEW.channel IS NOT DISTINCT FROM OLD.channel
    AND NEW.direction IS NOT DISTINCT FROM OLD.direction
    AND NEW.category IS NOT DISTINCT FROM OLD.category
    AND NEW.enquiry_id IS NOT DISTINCT FROM OLD.enquiry_id
    AND NEW.quote_id IS NOT DISTINCT FROM OLD.quote_id
    AND NEW.occurred_at IS NOT DISTINCT FROM OLD.occurred_at
    AND NEW.logged_by_id IS NOT DISTINCT FROM OLD.logged_by_id
    AND NEW.logged_at IS NOT DISTINCT FROM OLD.logged_at
    AND NEW.outbox_id IS NOT DISTINCT FROM OLD.outbox_id
    AND NEW.outbox_template_key IS NOT DISTINCT FROM OLD.outbox_template_key;

  IF NOT v_identity_unchanged THEN
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Core correspondence entry identity fields cannot be modified.'
      USING ERRCODE = '42501';
  END IF;

  v_content_unchanged :=
    NEW.subject IS NOT DISTINCT FROM OLD.subject
    AND NEW.summary IS NOT DISTINCT FROM OLD.summary
    AND NEW.body_text IS NOT DISTINCT FROM OLD.body_text
    AND NEW.sender_display IS NOT DISTINCT FROM OLD.sender_display
    AND NEW.recipients_json IS NOT DISTINCT FROM OLD.recipients_json;

  v_parties_unchanged :=
    NEW.linked_person_ids_json IS NOT DISTINCT FROM OLD.linked_person_ids_json
    AND NEW.linked_organisation_ids_json IS NOT DISTINCT FROM OLD.linked_organisation_ids_json;

  v_matter_unchanged :=
    NEW.matter_id IS NOT DISTINCT FROM OLD.matter_id;

  v_delivery_unchanged :=
    NEW.delivery_status IS NOT DISTINCT FROM OLD.delivery_status
    AND NEW.delivery_updated_at IS NOT DISTINCT FROM OLD.delivery_updated_at
    AND NEW.delivery_failure_code IS NOT DISTINCT FROM OLD.delivery_failure_code;

  v_misfiled_unchanged :=
    NEW.is_misfiled IS NOT DISTINCT FROM OLD.is_misfiled
    AND NEW.misfiled_reason IS NOT DISTINCT FROM OLD.misfiled_reason
    AND NEW.misfiled_by_id IS NOT DISTINCT FROM OLD.misfiled_by_id
    AND NEW.misfiled_at IS NOT DISTINCT FROM OLD.misfiled_at
    AND NEW.refiled_to_entry_id IS NOT DISTINCT FROM OLD.refiled_to_entry_id;

  v_anon_unchanged :=
    NEW.anonymised_at IS NOT DISTINCT FROM OLD.anonymised_at;

  -- (1) Delivery-status sync fired by email_outbox trigger only (pg_trigger_depth() >= 2).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF v_delivery_unchanged THEN
      RETURN NEW;
    END IF;
    IF OLD.entry_source = 'auto_outbox' AND pg_trigger_depth() >= 2 THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Delivery status may only be updated by the email_outbox trigger.'
      USING ERRCODE = '42501';
  END IF;

  -- (2) One-time matter_id backfill on enquiry/quote conversion.
  IF v_content_unchanged AND v_parties_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.matter_id IS NULL AND NEW.matter_id IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: matter_id may only be backfilled once from NULL.'
      USING ERRCODE = '42501';
  END IF;

  -- (3) Party-merge linked ID repointing (while not anonymised).
  IF v_content_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.anonymised_at IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Linked party IDs cannot be changed after anonymisation.'
      USING ERRCODE = '42501';
  END IF;

  -- (4) One-time misfiled flag (and optional refiled_to_entry_id for S2-09b).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_anon_unchanged THEN
    IF OLD.is_misfiled = FALSE AND NEW.is_misfiled = TRUE THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be marked misfiled once.'
      USING ERRCODE = '42501';
  END IF;

  -- (5) One-time enquiry retention anonymisation scrub (R1185: non-matter entries and exact scrubbed values only).
  IF v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged THEN
    IF OLD.anonymised_at IS NULL
       AND NEW.anonymised_at IS NOT NULL
       AND OLD.matter_id IS NULL
       AND NEW.subject = 'Anonymised correspondence'
       AND NEW.summary = ''
       AND NEW.body_text = ''
       AND NEW.sender_display = 'Anonymised'
       AND NEW.recipients_json = '[]'::jsonb
       AND NEW.linked_person_ids_json = '[]'::jsonb
       AND NEW.linked_organisation_ids_json = '[]'::jsonb
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be anonymised once with scrubbed values on a non-matter record.'
      USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Modification of correspondence entry is not permitted.'
    USING ERRCODE = '42501';
END
$body$;

DROP TRIGGER IF EXISTS trg_correspondence_entries_permanent ON public.correspondence_entries;
CREATE TRIGGER trg_correspondence_entries_permanent
  BEFORE UPDATE OR DELETE ON public.correspondence_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_correspondence_entries_permanent();

CREATE OR REPLACE FUNCTION public.fn_correspondence_attachments_permanent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT LIKE 'role_tenant_%' AND right(current_database(), 5) <> '_live' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_ATTACHMENT_DELETE_FORBIDDEN: Correspondence attachments are permanent and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.entry_id IS NOT DISTINCT FROM OLD.entry_id
     AND NEW.storage_mode IS NOT DISTINCT FROM OLD.storage_mode
     AND NEW.document_id IS NOT DISTINCT FROM OLD.document_id
     AND NEW.storage_provider IS NOT DISTINCT FROM OLD.storage_provider
     AND NEW.storage_key IS NOT DISTINCT FROM OLD.storage_key
     AND NEW.mime_type IS NOT DISTINCT FROM OLD.mime_type
     AND NEW.size_bytes IS NOT DISTINCT FROM OLD.size_bytes
     AND NEW.sha256 IS NOT DISTINCT FROM OLD.sha256
     AND NEW.scan_status IS NOT DISTINCT FROM OLD.scan_status
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND OLD.anonymised_at IS NULL
     AND NEW.anonymised_at IS NOT NULL
     AND NEW.file_name = 'anonymised-attachment'
     AND EXISTS (
       SELECT 1
         FROM public.correspondence_entries ce
        WHERE ce.tenant_id = OLD.tenant_id
          AND ce.id = OLD.entry_id
          AND ce.anonymised_at IS NOT NULL
     )
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'CORRESPONDENCE_ATTACHMENT_IMMUTABLE: Only one-time anonymisation of file_name is allowed on correspondence attachments.'
    USING ERRCODE = '42501';
END
$body$;

DROP TRIGGER IF EXISTS trg_correspondence_attachments_permanent ON public.correspondence_attachments;
CREATE TRIGGER trg_correspondence_attachments_permanent
  BEFORE UPDATE OR DELETE ON public.correspondence_attachments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_correspondence_attachments_permanent();

CREATE OR REPLACE FUNCTION public.fn_email_outbox_sync_correspondence_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
DECLARE
  v_mapped TEXT;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'cancelled_handover' THEN
    RETURN NEW;
  END IF;

  v_mapped := CASE NEW.status
    WHEN 'pending' THEN 'queued'
    WHEN 'sending' THEN 'sending'
    WHEN 'sent' THEN 'sent'
    WHEN 'dropped_allowlist' THEN 'dropped_allowlist'
    WHEN 'dropped_barrier' THEN 'dropped_barrier'
    WHEN 'dropped_chase_stopped' THEN 'dropped_chase_stopped'
    WHEN 'failed_permanent' THEN 'failed_permanent'
    ELSE NULL
  END;

  IF v_mapped IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE public.correspondence_entries
     SET delivery_status = v_mapped,
         delivery_updated_at = NOW(),
         delivery_failure_code = CASE WHEN v_mapped = 'sent' THEN NULL ELSE NEW.last_error_code END
   WHERE tenant_id = NEW.tenant_id
     AND outbox_id = NEW.id;

  RETURN NEW;
END
$body$;

DROP TRIGGER IF EXISTS trg_email_outbox_sync_correspondence_status ON public.email_outbox;
CREATE TRIGGER trg_email_outbox_sync_correspondence_status
  AFTER UPDATE OF status ON public.email_outbox
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_email_outbox_sync_correspondence_status();

DO $do$
DECLARE
  v_suffix TEXT := substring(current_database() from '^pg_tenant_(.+)$');
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE ALL ON TABLE public.correspondence_entries FROM %I', v_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.correspondence_entries TO %I', v_role);
    EXECUTE format('REVOKE ALL ON TABLE public.correspondence_attachments FROM %I', v_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.correspondence_attachments TO %I', v_role);
  END IF;
  IF v_suffix IS NULL OR right(v_suffix, 5) = '_live' THEN
    RETURN;
  END IF;
  EXECUTE $fn$
    CREATE OR REPLACE FUNCTION public.reset_non_live_correspondence_log(p_tenant_id TEXT)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $body$
    BEGIN
      IF right(current_database(), 5) = '_live' THEN
        RAISE EXCEPTION 'LIVE_CORRESPONDENCE_RESET_FORBIDDEN: Permanent correspondence entries cannot be cleared in the live environment.'
          USING ERRCODE = '42501';
      END IF;
      DELETE FROM public.correspondence_pending_blob_deletions WHERE tenant_id = p_tenant_id;
      DELETE FROM public.correspondence_attachments WHERE tenant_id = p_tenant_id;
      DELETE FROM public.correspondence_entries WHERE tenant_id = p_tenant_id;
      UPDATE public.tenant_record_sequences
         SET last_value = 0
       WHERE tenant_id = p_tenant_id
         AND counter_key = 'COR';
    END
    $body$
  $fn$;
  EXECUTE 'REVOKE ALL ON FUNCTION public.reset_non_live_correspondence_log(TEXT) FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.reset_non_live_correspondence_log(TEXT) TO %I', v_role);
  END IF;
END
$do$;
`.trim(),
  downSql: `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.correspondence_entries
  ) THEN
    RAISE EXCEPTION 'MIGRATION_0036_ROLLBACK_BLOCKED: Cannot roll back migration 0036 while rows exist in public.correspondence_entries.';
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_email_outbox_sync_correspondence_status ON public.email_outbox;
DROP FUNCTION IF EXISTS public.fn_email_outbox_sync_correspondence_status();
DROP FUNCTION IF EXISTS public.reset_non_live_correspondence_log(TEXT);
DROP TABLE IF EXISTS public.correspondence_pending_blob_deletions;
DROP TABLE IF EXISTS public.correspondence_attachments;
DROP TABLE IF EXISTS public.correspondence_entries;
DROP FUNCTION IF EXISTS public.fn_correspondence_attachments_permanent();
DROP FUNCTION IF EXISTS public.fn_correspondence_entries_permanent();
DELETE FROM public.tenant_record_sequences WHERE counter_key = 'COR';
`.trim(),
};

export const CORRESPONDENCE_MANUAL_AND_SEARCH_MIGRATION_0037: TenantMigrationDefinition = {
  version: '0037',
  name: 'correspondence_manual_and_search_expand',
  description:
    'Add immutable request_key idempotency column, bounded FTS/trigram search indexes, one-time post-flag refile link, stricter misfiled checks, and anonymised misfiled_reason scrubbing on public.correspondence_entries (ADR 0048, S2-09b, R1193-R1196).',
  dependsOn: ['0036'],
  tablesChanged: ['correspondence_entries', 'correspondence_attachments'],
  upSql: `
ALTER TABLE public.correspondence_entries
  ADD COLUMN IF NOT EXISTS request_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_correspondence_entries_request_key
  ON public.correspondence_entries (tenant_id, request_key)
  WHERE request_key IS NOT NULL AND request_key <> '';

CREATE INDEX IF NOT EXISTS idx_search_correspondence_entries_trgm
  ON public.correspondence_entries USING GIN (
    (
      COALESCE(id, '') || ' ' ||
      COALESCE(subject, '') || ' ' ||
      COALESCE(summary, '')
    ) gin_trgm_ops
  );

CREATE INDEX IF NOT EXISTS idx_search_correspondence_entries_fts
  ON public.correspondence_entries USING GIN (
    to_tsvector(
      'simple',
      COALESCE(id, '') || ' ' ||
      COALESCE(subject, '') || ' ' ||
      COALESCE(summary, '') || ' ' ||
      left(COALESCE(body_text, ''), 20000)
    )
  );

CREATE INDEX IF NOT EXISTS idx_search_correspondence_attachments_file_name_trgm
  ON public.correspondence_attachments USING GIN (
    COALESCE(file_name, '') gin_trgm_ops
  );

CREATE OR REPLACE FUNCTION public.fn_correspondence_entries_permanent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
DECLARE
  v_identity_unchanged BOOLEAN;
  v_content_unchanged BOOLEAN;
  v_delivery_unchanged BOOLEAN;
  v_misfiled_unchanged BOOLEAN;
  v_misfiled_anon_ok BOOLEAN;
  v_parties_unchanged BOOLEAN;
  v_matter_unchanged BOOLEAN;
  v_anon_unchanged BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT LIKE 'role_tenant_%' AND right(current_database(), 5) <> '_live' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_DELETE_FORBIDDEN: Correspondence entries are permanent and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  v_identity_unchanged :=
    NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
    AND NEW.id IS NOT DISTINCT FROM OLD.id
    AND NEW.entry_source IS NOT DISTINCT FROM OLD.entry_source
    AND NEW.channel IS NOT DISTINCT FROM OLD.channel
    AND NEW.direction IS NOT DISTINCT FROM OLD.direction
    AND NEW.category IS NOT DISTINCT FROM OLD.category
    AND NEW.enquiry_id IS NOT DISTINCT FROM OLD.enquiry_id
    AND NEW.quote_id IS NOT DISTINCT FROM OLD.quote_id
    AND NEW.occurred_at IS NOT DISTINCT FROM OLD.occurred_at
    AND NEW.logged_by_id IS NOT DISTINCT FROM OLD.logged_by_id
    AND NEW.logged_at IS NOT DISTINCT FROM OLD.logged_at
    AND NEW.outbox_id IS NOT DISTINCT FROM OLD.outbox_id
    AND NEW.outbox_template_key IS NOT DISTINCT FROM OLD.outbox_template_key
    AND NEW.request_key IS NOT DISTINCT FROM OLD.request_key;

  IF NOT v_identity_unchanged THEN
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Core correspondence entry identity fields cannot be modified.'
      USING ERRCODE = '42501';
  END IF;

  v_content_unchanged :=
    NEW.subject IS NOT DISTINCT FROM OLD.subject
    AND NEW.summary IS NOT DISTINCT FROM OLD.summary
    AND NEW.body_text IS NOT DISTINCT FROM OLD.body_text
    AND NEW.sender_display IS NOT DISTINCT FROM OLD.sender_display
    AND NEW.recipients_json IS NOT DISTINCT FROM OLD.recipients_json;

  v_parties_unchanged :=
    NEW.linked_person_ids_json IS NOT DISTINCT FROM OLD.linked_person_ids_json
    AND NEW.linked_organisation_ids_json IS NOT DISTINCT FROM OLD.linked_organisation_ids_json;

  v_matter_unchanged :=
    NEW.matter_id IS NOT DISTINCT FROM OLD.matter_id;

  v_delivery_unchanged :=
    NEW.delivery_status IS NOT DISTINCT FROM OLD.delivery_status
    AND NEW.delivery_updated_at IS NOT DISTINCT FROM OLD.delivery_updated_at
    AND NEW.delivery_failure_code IS NOT DISTINCT FROM OLD.delivery_failure_code;

  v_misfiled_unchanged :=
    NEW.is_misfiled IS NOT DISTINCT FROM OLD.is_misfiled
    AND NEW.misfiled_reason IS NOT DISTINCT FROM OLD.misfiled_reason
    AND NEW.misfiled_by_id IS NOT DISTINCT FROM OLD.misfiled_by_id
    AND NEW.misfiled_at IS NOT DISTINCT FROM OLD.misfiled_at
    AND NEW.refiled_to_entry_id IS NOT DISTINCT FROM OLD.refiled_to_entry_id;

  v_anon_unchanged :=
    NEW.anonymised_at IS NOT DISTINCT FROM OLD.anonymised_at;

  -- (1) Delivery-status sync fired by email_outbox trigger only (pg_trigger_depth() >= 2).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF v_delivery_unchanged THEN
      RETURN NEW;
    END IF;
    IF OLD.entry_source = 'auto_outbox' AND pg_trigger_depth() >= 2 THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Delivery status may only be updated by the email_outbox trigger.'
      USING ERRCODE = '42501';
  END IF;

  -- (2) One-time matter_id backfill on enquiry/quote conversion.
  IF v_content_unchanged AND v_parties_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.matter_id IS NULL AND NEW.matter_id IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: matter_id may only be backfilled once from NULL.'
      USING ERRCODE = '42501';
  END IF;

  -- (3) Party-merge linked ID repointing (while not anonymised).
  IF v_content_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.anonymised_at IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Linked party IDs cannot be changed after anonymisation.'
      USING ERRCODE = '42501';
  END IF;

  -- (4) One-time misfiled flag (4a) or one-time post-flag refiled_to_entry_id link (4b) (R1193).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_anon_unchanged THEN
    IF OLD.is_misfiled = FALSE
       AND NEW.is_misfiled = TRUE
       AND OLD.anonymised_at IS NULL
       AND OLD.refiled_to_entry_id IS NULL
       AND NEW.misfiled_reason IS NOT NULL
       AND length(btrim(NEW.misfiled_reason)) >= 5
       AND NEW.misfiled_by_id IS NOT NULL
       AND length(btrim(NEW.misfiled_by_id)) > 0
       AND NEW.misfiled_at IS NOT NULL
       AND (
         NEW.refiled_to_entry_id IS NULL
         OR (
           length(btrim(NEW.refiled_to_entry_id)) > 0
           AND NEW.refiled_to_entry_id <> OLD.id
         )
       )
    THEN
      RETURN NEW;
    END IF;

    IF OLD.is_misfiled = TRUE
       AND NEW.is_misfiled = TRUE
       AND OLD.anonymised_at IS NULL
       AND OLD.refiled_to_entry_id IS NULL
       AND NEW.refiled_to_entry_id IS NOT NULL
       AND length(btrim(NEW.refiled_to_entry_id)) > 0
       AND NEW.refiled_to_entry_id <> OLD.id
       AND NEW.misfiled_reason IS NOT DISTINCT FROM OLD.misfiled_reason
       AND NEW.misfiled_by_id IS NOT DISTINCT FROM OLD.misfiled_by_id
       AND NEW.misfiled_at IS NOT DISTINCT FROM OLD.misfiled_at
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be marked misfiled once with a valid reason, actor, and timestamp, or linked to a refiled entry once.'
      USING ERRCODE = '42501';
  END IF;

  -- (5) One-time enquiry retention anonymisation scrub (R1185, R1194: flagged entries must scrub misfiled_reason to 'Anonymised').
  v_misfiled_anon_ok :=
    NEW.is_misfiled IS NOT DISTINCT FROM OLD.is_misfiled
    AND NEW.misfiled_by_id IS NOT DISTINCT FROM OLD.misfiled_by_id
    AND NEW.misfiled_at IS NOT DISTINCT FROM OLD.misfiled_at
    AND NEW.refiled_to_entry_id IS NOT DISTINCT FROM OLD.refiled_to_entry_id
    AND (
      (OLD.is_misfiled = TRUE AND NEW.misfiled_reason = 'Anonymised')
      OR (OLD.is_misfiled = FALSE AND NEW.misfiled_reason IS NOT DISTINCT FROM OLD.misfiled_reason)
    );

  IF v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_anon_ok THEN
    IF OLD.anonymised_at IS NULL
       AND NEW.anonymised_at IS NOT NULL
       AND OLD.matter_id IS NULL
       AND NEW.subject = 'Anonymised correspondence'
       AND NEW.summary = ''
       AND NEW.body_text = ''
       AND NEW.sender_display = 'Anonymised'
       AND NEW.recipients_json = '[]'::jsonb
       AND NEW.linked_person_ids_json = '[]'::jsonb
       AND NEW.linked_organisation_ids_json = '[]'::jsonb
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be anonymised once with scrubbed values on a non-matter record.'
      USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Modification of correspondence entry is not permitted.'
    USING ERRCODE = '42501';
END
$body$;
`.trim(),
  downSql: `
CREATE OR REPLACE FUNCTION public.fn_correspondence_entries_permanent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
DECLARE
  v_identity_unchanged BOOLEAN;
  v_content_unchanged BOOLEAN;
  v_delivery_unchanged BOOLEAN;
  v_misfiled_unchanged BOOLEAN;
  v_parties_unchanged BOOLEAN;
  v_matter_unchanged BOOLEAN;
  v_anon_unchanged BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT LIKE 'role_tenant_%' AND right(current_database(), 5) <> '_live' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_DELETE_FORBIDDEN: Correspondence entries are permanent and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  v_identity_unchanged :=
    NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
    AND NEW.id IS NOT DISTINCT FROM OLD.id
    AND NEW.entry_source IS NOT DISTINCT FROM OLD.entry_source
    AND NEW.channel IS NOT DISTINCT FROM OLD.channel
    AND NEW.direction IS NOT DISTINCT FROM OLD.direction
    AND NEW.category IS NOT DISTINCT FROM OLD.category
    AND NEW.enquiry_id IS NOT DISTINCT FROM OLD.enquiry_id
    AND NEW.quote_id IS NOT DISTINCT FROM OLD.quote_id
    AND NEW.occurred_at IS NOT DISTINCT FROM OLD.occurred_at
    AND NEW.logged_by_id IS NOT DISTINCT FROM OLD.logged_by_id
    AND NEW.logged_at IS NOT DISTINCT FROM OLD.logged_at
    AND NEW.outbox_id IS NOT DISTINCT FROM OLD.outbox_id
    AND NEW.outbox_template_key IS NOT DISTINCT FROM OLD.outbox_template_key;

  IF NOT v_identity_unchanged THEN
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Core correspondence entry identity fields cannot be modified.'
      USING ERRCODE = '42501';
  END IF;

  v_content_unchanged :=
    NEW.subject IS NOT DISTINCT FROM OLD.subject
    AND NEW.summary IS NOT DISTINCT FROM OLD.summary
    AND NEW.body_text IS NOT DISTINCT FROM OLD.body_text
    AND NEW.sender_display IS NOT DISTINCT FROM OLD.sender_display
    AND NEW.recipients_json IS NOT DISTINCT FROM OLD.recipients_json;

  v_parties_unchanged :=
    NEW.linked_person_ids_json IS NOT DISTINCT FROM OLD.linked_person_ids_json
    AND NEW.linked_organisation_ids_json IS NOT DISTINCT FROM OLD.linked_organisation_ids_json;

  v_matter_unchanged :=
    NEW.matter_id IS NOT DISTINCT FROM OLD.matter_id;

  v_delivery_unchanged :=
    NEW.delivery_status IS NOT DISTINCT FROM OLD.delivery_status
    AND NEW.delivery_updated_at IS NOT DISTINCT FROM OLD.delivery_updated_at
    AND NEW.delivery_failure_code IS NOT DISTINCT FROM OLD.delivery_failure_code;

  v_misfiled_unchanged :=
    NEW.is_misfiled IS NOT DISTINCT FROM OLD.is_misfiled
    AND NEW.misfiled_reason IS NOT DISTINCT FROM OLD.misfiled_reason
    AND NEW.misfiled_by_id IS NOT DISTINCT FROM OLD.misfiled_by_id
    AND NEW.misfiled_at IS NOT DISTINCT FROM OLD.misfiled_at
    AND NEW.refiled_to_entry_id IS NOT DISTINCT FROM OLD.refiled_to_entry_id;

  v_anon_unchanged :=
    NEW.anonymised_at IS NOT DISTINCT FROM OLD.anonymised_at;

  -- (1) Delivery-status sync fired by email_outbox trigger only (pg_trigger_depth() >= 2).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF v_delivery_unchanged THEN
      RETURN NEW;
    END IF;
    IF OLD.entry_source = 'auto_outbox' AND pg_trigger_depth() >= 2 THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Delivery status may only be updated by the email_outbox trigger.'
      USING ERRCODE = '42501';
  END IF;

  -- (2) One-time matter_id backfill on enquiry/quote conversion.
  IF v_content_unchanged AND v_parties_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.matter_id IS NULL AND NEW.matter_id IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: matter_id may only be backfilled once from NULL.'
      USING ERRCODE = '42501';
  END IF;

  -- (3) Party-merge linked ID repointing (while not anonymised).
  IF v_content_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged AND v_anon_unchanged THEN
    IF OLD.anonymised_at IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Linked party IDs cannot be changed after anonymisation.'
      USING ERRCODE = '42501';
  END IF;

  -- (4) One-time misfiled flag (and optional refiled_to_entry_id for S2-09b).
  IF v_content_unchanged AND v_parties_unchanged AND v_matter_unchanged AND v_delivery_unchanged AND v_anon_unchanged THEN
    IF OLD.is_misfiled = FALSE AND NEW.is_misfiled = TRUE THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be marked misfiled once.'
      USING ERRCODE = '42501';
  END IF;

  -- (5) One-time enquiry retention anonymisation scrub (R1185: non-matter entries and exact scrubbed values only).
  IF v_matter_unchanged AND v_delivery_unchanged AND v_misfiled_unchanged THEN
    IF OLD.anonymised_at IS NULL
       AND NEW.anonymised_at IS NOT NULL
       AND OLD.matter_id IS NULL
       AND NEW.subject = 'Anonymised correspondence'
       AND NEW.summary = ''
       AND NEW.body_text = ''
       AND NEW.sender_display = 'Anonymised'
       AND NEW.recipients_json = '[]'::jsonb
       AND NEW.linked_person_ids_json = '[]'::jsonb
       AND NEW.linked_organisation_ids_json = '[]'::jsonb
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Correspondence entry may only be anonymised once with scrubbed values on a non-matter record.'
      USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'CORRESPONDENCE_IMMUTABLE: Modification of correspondence entry is not permitted.'
    USING ERRCODE = '42501';
END
$body$;

DROP INDEX IF EXISTS public.idx_search_correspondence_attachments_file_name_trgm;
DROP INDEX IF EXISTS public.idx_search_correspondence_entries_fts;
DROP INDEX IF EXISTS public.idx_search_correspondence_entries_trgm;
DROP INDEX IF EXISTS public.uq_correspondence_entries_request_key;
ALTER TABLE public.correspondence_entries
  DROP COLUMN IF EXISTS request_key;
`.trim(),
};

export const MATTER_ESTIMATE_REVISIONS_MIGRATION_0038: TenantMigrationDefinition = {
  version: '0038',
  name: 'matter_estimate_revisions_expand',
  description:
    'Adds nullable integer-pence fee_estimate_pence and agreed_fee_cap_pence columns to public.matters, creates immutable public.matter_estimate_revisions with partial unique active/pending indexes, backfills v1 for existing non-draft matters via numeric text conversion without guessing basis/VAT (R1219, R1221, R1226), installs immutability trigger and non-live reset function.',
  dependsOn: ['0037'],
  tablesChanged: ['matters', 'matter_estimate_revisions', 'tenant_record_sequences'],
  upSql: `
ALTER TABLE public.matters
  ADD COLUMN IF NOT EXISTS fee_estimate_pence BIGINT NULL,
  ADD COLUMN IF NOT EXISTS agreed_fee_cap_pence BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_matters_fee_estimate_pence_non_negative'
       AND conrelid = 'public.matters'::regclass
  ) THEN
    ALTER TABLE public.matters
      ADD CONSTRAINT chk_matters_fee_estimate_pence_non_negative
      CHECK (fee_estimate_pence IS NULL OR fee_estimate_pence >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_matters_agreed_fee_cap_pence_non_negative'
       AND conrelid = 'public.matters'::regclass
  ) THEN
    ALTER TABLE public.matters
      ADD CONSTRAINT chk_matters_agreed_fee_cap_pence_non_negative
      CHECK (agreed_fee_cap_pence IS NULL OR agreed_fee_cap_pence >= 0);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.matter_estimate_revisions (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'pending_approval', 'pending_client_agreement', 'superseded', 'withdrawn', 'rejected')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('initial', 'revision', 'migrated', 'reconciled_from_matter')),
  work_basis TEXT NULL,
  fee_estimate_ex_vat_pence BIGINT NULL CHECK (fee_estimate_ex_vat_pence IS NULL OR fee_estimate_ex_vat_pence >= 0),
  agreed_cap_ex_vat_pence BIGINT NULL CHECK (agreed_cap_ex_vat_pence IS NULL OR agreed_cap_ex_vat_pence >= 0),
  disbursements_ex_vat_pence BIGINT NULL CHECK (disbursements_ex_vat_pence IS NULL OR disbursements_ex_vat_pence >= 0),
  vat_rate_bps INTEGER NULL CHECK (vat_rate_bps IS NULL OR (vat_rate_bps >= 0 AND vat_rate_bps <= 10000)),
  fee_vat_pence BIGINT NULL,
  disbursements_vat_pence BIGINT NULL,
  total_inc_vat_pence BIGINT NULL,
  disbursements_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NULL,
  reason_category TEXT NULL,
  migration_note TEXT NULL,
  recorded_by_id TEXT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_status TEXT NOT NULL CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected')),
  approved_by_id TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  approval_note TEXT NULL,
  superseded_by_revision_id TEXT NULL,
  client_acceptance_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (client_acceptance_status IN ('not_sent', 'pending', 'accepted', 'declined')),
  client_communicated_at TIMESTAMPTZ NULL,
  client_responded_at TIMESTAMPTZ NULL,
  client_response_note TEXT NULL,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_matter_estimate_revisions_matter
    FOREIGN KEY (tenant_id, matter_id)
    REFERENCES public.matters (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_matter_estimate_revisions_amount_present
    CHECK (fee_estimate_ex_vat_pence IS NOT NULL OR agreed_cap_ex_vat_pence IS NOT NULL),
  CONSTRAINT uq_matter_estimate_revisions_version
    UNIQUE (tenant_id, matter_id, version_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_matter_estimate_revisions_one_active
  ON public.matter_estimate_revisions (tenant_id, matter_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS uq_matter_estimate_revisions_one_pending_approval
  ON public.matter_estimate_revisions (tenant_id, matter_id)
  WHERE status = 'pending_approval';

CREATE UNIQUE INDEX IF NOT EXISTS uq_matter_estimate_revisions_one_pending_client
  ON public.matter_estimate_revisions (tenant_id, matter_id)
  WHERE status = 'pending_client_agreement';

CREATE INDEX IF NOT EXISTS idx_matter_estimate_revisions_lookup
  ON public.matter_estimate_revisions (tenant_id, matter_id, status, version_number DESC);

-- Backfill v1 for existing non-draft matters using numeric text conversion (R1219, R1226).
DO $backfill$
DECLARE
  r RECORD;
  v_mc JSONB;
  v_est_mc_text TEXT;
  v_est_costs_text TEXT;
  v_est_open_text TEXT;
  v_est_mc_pence BIGINT;
  v_est_costs_pence BIGINT;
  v_est_open_pence BIGINT;
  v_est_pence BIGINT;
  v_cap_mc_text TEXT;
  v_cap_costs_text TEXT;
  v_cap_open_text TEXT;
  v_cap_pence BIGINT;
  v_work_basis TEXT;
  v_vat_text TEXT;
  v_vat_bps INTEGER;
  v_disb_arr JSONB;
  v_disb_item JSONB;
  v_disb_amt_text TEXT;
  v_disb_amt_pence BIGINT;
  v_disb_total_text TEXT;
  v_disb_ex_vat_pence BIGINT;
  v_disb_vat_pence BIGINT;
  v_disb_vat_known BOOLEAN;
  v_item_vat_rate_text TEXT;
  v_item_vat_bps INTEGER;
  v_fee_vat_pence BIGINT;
  v_total_inc_vat_pence BIGINT;
  v_notes TEXT[];
  v_signoff_done BOOLEAN;
  v_signoff_obj JSONB;
  v_signoff_est_text TEXT;
  v_signoff_est_pence BIGINT;
  v_approval_status TEXT;
  v_approved_by TEXT;
  v_approved_at TIMESTAMPTZ;
  v_approval_note TEXT;
  v_rev_id TEXT;
  v_seq BIGINT;
  v_re_dec CONSTANT TEXT := '^[0-9]+(\\.[0-9]+)?$';
  v_max_gbp CONSTANT NUMERIC := 90071992547409.91;
BEGIN
  FOR r IN
    SELECT m.*
      FROM public.matters m
     WHERE COALESCE(btrim(m.matter_number), '') <> ''
       AND upper(btrim(m.matter_number)) NOT LIKE 'DRAFT%'
       AND NOT EXISTS (
         SELECT 1
           FROM public.matter_estimate_revisions er
          WHERE er.tenant_id = m.tenant_id
            AND er.matter_id = m.id
       )
     ORDER BY m.tenant_id, m.id
  LOOP
    v_notes := ARRAY[]::TEXT[];
    v_mc := CASE WHEN jsonb_typeof(r.fields_json->'matterCosts') = 'object' THEN r.fields_json->'matterCosts' ELSE NULL END;

    -- Parse estimate texts via numeric only (no floating point).
    v_est_mc_text := NULLIF(btrim(COALESCE(v_mc->>'totalEstimateGbp', '')), '');
    v_est_costs_text := NULLIF(btrim(COALESCE(r.costs_json->>'feeEstimateGbp', '')), '');
    v_est_open_text := NULLIF(btrim(COALESCE(r.opening_record_json->>'feeEstimateGbp', '')), '');

    v_est_mc_pence := NULL;
    IF v_est_mc_text IS NOT NULL THEN
      IF v_est_mc_text ~ v_re_dec AND (v_est_mc_text::numeric) <= v_max_gbp THEN
        v_est_mc_pence := ROUND((v_est_mc_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_matter_costs_estimate');
      END IF;
    END IF;

    v_est_costs_pence := NULL;
    IF v_est_costs_text IS NOT NULL THEN
      IF v_est_costs_text ~ v_re_dec AND (v_est_costs_text::numeric) <= v_max_gbp THEN
        v_est_costs_pence := ROUND((v_est_costs_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_costs_json_estimate');
      END IF;
    END IF;

    v_est_open_pence := NULL;
    IF v_est_open_text IS NOT NULL THEN
      IF v_est_open_text ~ v_re_dec AND (v_est_open_text::numeric) <= v_max_gbp THEN
        v_est_open_pence := ROUND((v_est_open_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_opening_estimate');
      END IF;
    END IF;

    IF v_est_mc_pence IS NOT NULL AND v_est_costs_pence IS NOT NULL AND v_est_mc_pence <> v_est_costs_pence THEN
      v_notes := array_append(v_notes, 'json_estimate_mismatch');
    END IF;
    v_est_pence := COALESCE(v_est_mc_pence, v_est_costs_pence, v_est_open_pence);

    -- Parse agreed cap texts via numeric only.
    v_cap_mc_text := NULLIF(btrim(COALESCE(v_mc->>'agreedCapGbp', '')), '');
    v_cap_costs_text := NULLIF(btrim(COALESCE(r.costs_json->>'agreedFeeCapGbp', '')), '');
    v_cap_open_text := NULLIF(btrim(COALESCE(r.opening_record_json->>'agreedFeeCapGbp', '')), '');
    v_cap_pence := NULL;

    IF v_cap_mc_text IS NOT NULL THEN
      IF v_cap_mc_text ~ v_re_dec AND (v_cap_mc_text::numeric) <= v_max_gbp THEN
        v_cap_pence := ROUND((v_cap_mc_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_matter_costs_cap');
      END IF;
    ELSIF v_cap_costs_text IS NOT NULL THEN
      IF v_cap_costs_text ~ v_re_dec AND (v_cap_costs_text::numeric) <= v_max_gbp THEN
        v_cap_pence := ROUND((v_cap_costs_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_costs_json_cap');
      END IF;
    ELSIF v_cap_open_text IS NOT NULL THEN
      IF v_cap_open_text ~ v_re_dec AND (v_cap_open_text::numeric) <= v_max_gbp THEN
        v_cap_pence := ROUND((v_cap_open_text::numeric) * 100)::bigint;
      ELSE
        v_notes := array_append(v_notes, 'invalid_opening_cap');
      END IF;
    END IF;

    IF v_est_pence IS NULL AND v_cap_pence IS NULL THEN
      CONTINUE;
    END IF;

    -- Keep work_basis NULL when matterCosts.workBasis is empty (R1219).
    v_work_basis := NULLIF(btrim(COALESCE(v_mc->>'workBasis', '')), '');
    IF v_work_basis IS NOT NULL AND v_work_basis NOT IN ('hourly_rates', 'fixed_fee', 'capped', 'conditional_fee_agreement', 'damages_based_agreement') THEN
      v_work_basis := NULL;
      v_notes := array_append(v_notes, 'invalid_work_basis');
    END IF;

    -- Keep vat_rate_bps NULL when matterCosts.vatRatePercent is empty.
    v_vat_text := NULLIF(btrim(COALESCE(v_mc->>'vatRatePercent', '')), '');
    v_vat_bps := NULL;
    IF v_vat_text IS NOT NULL THEN
      IF v_vat_text ~ v_re_dec AND (v_vat_text::numeric) <= 100 THEN
        v_vat_bps := ROUND((v_vat_text::numeric) * 100)::int;
      ELSE
        v_notes := array_append(v_notes, 'invalid_vat_rate');
      END IF;
    END IF;

    -- Disbursements & per-line VAT overrides.
    v_disb_ex_vat_pence := NULL;
    v_disb_vat_pence := NULL;
    v_disb_vat_known := FALSE;
    v_disb_arr := CASE WHEN v_mc IS NOT NULL AND jsonb_typeof(v_mc->'disbursements') = 'array' THEN v_mc->'disbursements' ELSE '[]'::jsonb END;

    IF jsonb_array_length(v_disb_arr) > 0 THEN
      v_disb_ex_vat_pence := 0;
      v_disb_vat_pence := 0;
      v_disb_vat_known := TRUE;
      FOR v_disb_item IN SELECT value FROM jsonb_array_elements(v_disb_arr)
      LOOP
        v_disb_amt_text := NULLIF(btrim(COALESCE(v_disb_item->>'amountGbp', '')), '');
        IF v_disb_amt_text IS NULL OR NOT (v_disb_amt_text ~ v_re_dec) OR (v_disb_amt_text::numeric) > v_max_gbp THEN
          v_disb_ex_vat_pence := NULL;
          v_disb_vat_pence := NULL;
          v_disb_vat_known := FALSE;
          v_notes := array_append(v_notes, 'invalid_disbursement_value');
          EXIT;
        END IF;
        v_disb_amt_pence := ROUND((v_disb_amt_text::numeric) * 100)::bigint;
        v_disb_ex_vat_pence := v_disb_ex_vat_pence + v_disb_amt_pence;

        IF v_disb_vat_known THEN
          IF COALESCE(v_disb_item->>'vatApplicable', 'true') = 'false' THEN
            v_item_vat_bps := 0;
          ELSE
            v_item_vat_rate_text := NULLIF(btrim(COALESCE(v_disb_item->>'vatRateOverridePercent', '')), '');
            IF v_item_vat_rate_text IS NOT NULL THEN
              IF v_item_vat_rate_text ~ v_re_dec AND (v_item_vat_rate_text::numeric) <= 100 THEN
                v_item_vat_bps := ROUND((v_item_vat_rate_text::numeric) * 100)::int;
              ELSE
                v_item_vat_bps := NULL;
                v_disb_vat_known := FALSE;
                v_disb_vat_pence := NULL;
              END IF;
            ELSE
              v_item_vat_bps := v_vat_bps;
              IF v_item_vat_bps IS NULL THEN
                v_disb_vat_known := FALSE;
                v_disb_vat_pence := NULL;
              END IF;
            END IF;
          END IF;
          IF v_disb_vat_known AND v_item_vat_bps IS NOT NULL THEN
            v_disb_vat_pence := v_disb_vat_pence + FLOOR(((v_disb_amt_pence::numeric * v_item_vat_bps::numeric) + 5000) / 10000)::bigint;
          END IF;
        END IF;
      END LOOP;
    ELSIF v_mc IS NOT NULL THEN
      v_disb_total_text := NULLIF(btrim(COALESCE(v_mc->>'disbursementsTotalGbp', '')), '');
      IF v_disb_total_text IS NOT NULL THEN
        IF v_disb_total_text ~ v_re_dec AND (v_disb_total_text::numeric) <= v_max_gbp THEN
          v_disb_ex_vat_pence := ROUND((v_disb_total_text::numeric) * 100)::bigint;
          IF v_vat_bps IS NOT NULL THEN
            v_disb_vat_pence := FLOOR(((v_disb_ex_vat_pence::numeric * v_vat_bps::numeric) + 5000) / 10000)::bigint;
            v_disb_vat_known := TRUE;
          END IF;
        ELSE
          v_notes := array_append(v_notes, 'invalid_disbursement_value');
        END IF;
      END IF;
    END IF;

    -- Exact half-away-from-zero fee VAT and total when all parts known (else NULL).
    v_fee_vat_pence := NULL;
    v_total_inc_vat_pence := NULL;
    IF v_est_pence IS NOT NULL AND v_vat_bps IS NOT NULL THEN
      v_fee_vat_pence := FLOOR(((v_est_pence::numeric * v_vat_bps::numeric) + 5000) / 10000)::bigint;
      IF v_disb_ex_vat_pence IS NULL THEN
        v_total_inc_vat_pence := v_est_pence + v_fee_vat_pence;
      ELSIF v_disb_vat_known AND v_disb_vat_pence IS NOT NULL THEN
        v_total_inc_vat_pence := v_est_pence + v_fee_vat_pence + v_disb_ex_vat_pence + v_disb_vat_pence;
      END IF;
    END IF;

    -- Carried partner sign-off (R1154).
    v_approval_status := 'not_required';
    v_approved_by := NULL;
    v_approved_at := NULL;
    v_approval_note := NULL;
    v_signoff_done := (r.fields_json->>'partnerCostSignOffCompleted') = 'true';
    v_signoff_obj := CASE WHEN jsonb_typeof(r.fields_json->'partnerCostSignOff') = 'object' THEN r.fields_json->'partnerCostSignOff' ELSE NULL END;
    IF v_signoff_done AND v_signoff_obj IS NOT NULL THEN
      v_signoff_est_text := NULLIF(btrim(COALESCE(v_signoff_obj->>'signedOffEstimateGbp', '')), '');
      v_signoff_est_pence := NULL;
      IF v_signoff_est_text IS NOT NULL AND v_signoff_est_text ~ v_re_dec AND (v_signoff_est_text::numeric) <= v_max_gbp THEN
        v_signoff_est_pence := ROUND((v_signoff_est_text::numeric) * 100)::bigint;
      END IF;
      IF v_signoff_est_pence IS NOT NULL AND v_signoff_est_pence = COALESCE(v_est_pence, v_cap_pence) THEN
        v_approval_status := 'approved';
        v_approved_by := NULLIF(btrim(COALESCE(v_signoff_obj->>'byId', '')), '');
        BEGIN
          v_approved_at := NULLIF(btrim(COALESCE(v_signoff_obj->>'at', '')), '')::timestamptz;
        EXCEPTION WHEN others THEN
          v_approved_at := NULL;
        END;
        v_approval_note := NULLIF(btrim(COALESCE(v_signoff_obj->>'note', '')), '');
      END IF;
    END IF;

    INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
    VALUES (r.tenant_id, 'EST', 1)
    ON CONFLICT (tenant_id, counter_key)
    DO UPDATE SET last_value = public.tenant_record_sequences.last_value + 1
    RETURNING last_value INTO v_seq;
    v_rev_id := 'EST-' || lpad(v_seq::text, 6, '0');

    INSERT INTO public.matter_estimate_revisions (
      tenant_id, id, matter_id, version_number, status, source_kind,
      work_basis,
      fee_estimate_ex_vat_pence, agreed_cap_ex_vat_pence, disbursements_ex_vat_pence,
      vat_rate_bps, fee_vat_pence, disbursements_vat_pence, total_inc_vat_pence,
      disbursements_snapshot_json,
      migration_note, recorded_by_id, recorded_at,
      approval_status, approved_by_id, approved_at, approval_note,
      client_acceptance_status
    ) VALUES (
      r.tenant_id, v_rev_id, r.id, 1, 'active', 'migrated',
      v_work_basis,
      v_est_pence, v_cap_pence, v_disb_ex_vat_pence,
      v_vat_bps, v_fee_vat_pence, v_disb_vat_pence, v_total_inc_vat_pence,
      v_disb_arr,
      CASE WHEN array_length(v_notes, 1) > 0 THEN array_to_string(v_notes, ',') ELSE NULL END,
      NULL,
      COALESCE(r.created_at, NOW()),
      v_approval_status, v_approved_by, v_approved_at, v_approval_note,
      'not_sent'
    );

    UPDATE public.matters
       SET fee_estimate_pence = v_est_pence,
           agreed_fee_cap_pence = v_cap_pence
     WHERE tenant_id = r.tenant_id
       AND id = r.id;
  END LOOP;
END $backfill$;

CREATE OR REPLACE FUNCTION public.fn_matter_estimate_revisions_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $body$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT LIKE 'role_tenant_%' AND right(current_database(), 5) <> '_live' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ESTIMATE_REVISION_DELETE_FORBIDDEN: Estimate revisions are permanent and cannot be deleted.'
      USING ERRCODE = '42501';
  END IF;

  -- Permanently immutable columns across every update branch.
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.fee_estimate_ex_vat_pence IS DISTINCT FROM OLD.fee_estimate_ex_vat_pence
     OR NEW.agreed_cap_ex_vat_pence IS DISTINCT FROM OLD.agreed_cap_ex_vat_pence
     OR NEW.disbursements_ex_vat_pence IS DISTINCT FROM OLD.disbursements_ex_vat_pence
     OR NEW.disbursements_snapshot_json IS DISTINCT FROM OLD.disbursements_snapshot_json
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.reason_category IS DISTINCT FROM OLD.reason_category
     OR NEW.migration_note IS DISTINCT FROM OLD.migration_note
     OR NEW.recorded_by_id IS DISTINCT FROM OLD.recorded_by_id
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at
  THEN
    RAISE EXCEPTION 'ESTIMATE_REVISION_IMMUTABLE: Estimate revision financial and audit fields cannot be modified.'
      USING ERRCODE = '42501';
  END IF;

  -- Branch 1: One-time NULL -> value metadata fill on migrated v1.
  IF OLD.status = 'active'
     AND OLD.source_kind = 'migrated'
     AND OLD.version_number = 1
     AND NEW.status = 'active'
     AND NEW.approval_status IS NOT DISTINCT FROM OLD.approval_status
     AND NEW.approved_by_id IS NOT DISTINCT FROM OLD.approved_by_id
     AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
     AND NEW.approval_note IS NOT DISTINCT FROM OLD.approval_note
     AND NEW.superseded_by_revision_id IS NOT DISTINCT FROM OLD.superseded_by_revision_id
     AND NEW.client_acceptance_status IS NOT DISTINCT FROM OLD.client_acceptance_status
     AND NEW.client_communicated_at IS NOT DISTINCT FROM OLD.client_communicated_at
     AND NEW.client_responded_at IS NOT DISTINCT FROM OLD.client_responded_at
     AND NEW.client_response_note IS NOT DISTINCT FROM OLD.client_response_note
     AND (OLD.work_basis IS NULL OR NEW.work_basis IS NOT DISTINCT FROM OLD.work_basis)
     AND (OLD.vat_rate_bps IS NULL OR NEW.vat_rate_bps IS NOT DISTINCT FROM OLD.vat_rate_bps)
     AND (OLD.fee_vat_pence IS NULL OR NEW.fee_vat_pence IS NOT DISTINCT FROM OLD.fee_vat_pence)
     AND (OLD.disbursements_vat_pence IS NULL OR NEW.disbursements_vat_pence IS NOT DISTINCT FROM OLD.disbursements_vat_pence)
     AND (OLD.total_inc_vat_pence IS NULL OR NEW.total_inc_vat_pence IS NOT DISTINCT FROM OLD.total_inc_vat_pence)
  THEN
    RETURN NEW;
  END IF;

  -- Branch 2: pending_approval -> active | pending_client_agreement | withdrawn | rejected.
  IF OLD.status = 'pending_approval'
     AND NEW.status IN ('active', 'pending_client_agreement', 'withdrawn', 'rejected')
     AND NEW.work_basis IS NOT DISTINCT FROM OLD.work_basis
     AND NEW.vat_rate_bps IS NOT DISTINCT FROM OLD.vat_rate_bps
     AND NEW.fee_vat_pence IS NOT DISTINCT FROM OLD.fee_vat_pence
     AND NEW.disbursements_vat_pence IS NOT DISTINCT FROM OLD.disbursements_vat_pence
     AND NEW.total_inc_vat_pence IS NOT DISTINCT FROM OLD.total_inc_vat_pence
     AND NEW.superseded_by_revision_id IS NOT DISTINCT FROM OLD.superseded_by_revision_id
     AND (
       (NEW.status IN ('active', 'pending_client_agreement')
         AND NEW.approval_status = 'approved'
         AND NEW.approved_by_id IS NOT NULL
         AND NEW.approved_at IS NOT NULL)
       OR (NEW.status = 'rejected'
         AND NEW.approval_status = 'rejected'
         AND NEW.approved_by_id IS NOT NULL
         AND NEW.approved_at IS NOT NULL)
       OR (NEW.status = 'withdrawn'
         AND NEW.approval_status IS NOT DISTINCT FROM OLD.approval_status
         AND NEW.approved_by_id IS NOT DISTINCT FROM OLD.approved_by_id
         AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
         AND NEW.approval_note IS NOT DISTINCT FROM OLD.approval_note)
     )
  THEN
    RETURN NEW;
  END IF;

  -- Branch 3: pending_client_agreement -> active | withdrawn | rejected.
  IF OLD.status = 'pending_client_agreement'
     AND NEW.status IN ('active', 'withdrawn', 'rejected')
     AND NEW.work_basis IS NOT DISTINCT FROM OLD.work_basis
     AND NEW.vat_rate_bps IS NOT DISTINCT FROM OLD.vat_rate_bps
     AND NEW.fee_vat_pence IS NOT DISTINCT FROM OLD.fee_vat_pence
     AND NEW.disbursements_vat_pence IS NOT DISTINCT FROM OLD.disbursements_vat_pence
     AND NEW.total_inc_vat_pence IS NOT DISTINCT FROM OLD.total_inc_vat_pence
     AND NEW.approval_status IS NOT DISTINCT FROM OLD.approval_status
     AND NEW.approved_by_id IS NOT DISTINCT FROM OLD.approved_by_id
     AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
     AND NEW.approval_note IS NOT DISTINCT FROM OLD.approval_note
     AND NEW.superseded_by_revision_id IS NOT DISTINCT FROM OLD.superseded_by_revision_id
  THEN
    RETURN NEW;
  END IF;

  -- Branch 4: Active version with no approval can be approved once (R1221).
  IF OLD.status = 'active'
     AND OLD.approval_status IN ('not_required', 'pending')
     AND OLD.approved_by_id IS NULL
     AND OLD.approved_at IS NULL
     AND NEW.status = 'active'
     AND NEW.approval_status = 'approved'
     AND NEW.approved_by_id IS NOT NULL
     AND NEW.approved_at IS NOT NULL
     AND NEW.work_basis IS NOT DISTINCT FROM OLD.work_basis
     AND NEW.vat_rate_bps IS NOT DISTINCT FROM OLD.vat_rate_bps
     AND NEW.fee_vat_pence IS NOT DISTINCT FROM OLD.fee_vat_pence
     AND NEW.disbursements_vat_pence IS NOT DISTINCT FROM OLD.disbursements_vat_pence
     AND NEW.total_inc_vat_pence IS NOT DISTINCT FROM OLD.total_inc_vat_pence
     AND NEW.superseded_by_revision_id IS NOT DISTINCT FROM OLD.superseded_by_revision_id
     AND NEW.client_acceptance_status IS NOT DISTINCT FROM OLD.client_acceptance_status
     AND NEW.client_communicated_at IS NOT DISTINCT FROM OLD.client_communicated_at
     AND NEW.client_responded_at IS NOT DISTINCT FROM OLD.client_responded_at
     AND NEW.client_response_note IS NOT DISTINCT FROM OLD.client_response_note
  THEN
    RETURN NEW;
  END IF;

  -- Branch 5: Active version -> superseded OR client-acceptance metadata update.
  IF OLD.status = 'active'
     AND NEW.work_basis IS NOT DISTINCT FROM OLD.work_basis
     AND NEW.vat_rate_bps IS NOT DISTINCT FROM OLD.vat_rate_bps
     AND NEW.fee_vat_pence IS NOT DISTINCT FROM OLD.fee_vat_pence
     AND NEW.disbursements_vat_pence IS NOT DISTINCT FROM OLD.disbursements_vat_pence
     AND NEW.total_inc_vat_pence IS NOT DISTINCT FROM OLD.total_inc_vat_pence
     AND NEW.approval_status IS NOT DISTINCT FROM OLD.approval_status
     AND NEW.approved_by_id IS NOT DISTINCT FROM OLD.approved_by_id
     AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
     AND NEW.approval_note IS NOT DISTINCT FROM OLD.approval_note
  THEN
    IF NEW.status = 'superseded'
       AND NEW.superseded_by_revision_id IS NOT NULL
       AND NEW.client_acceptance_status IS NOT DISTINCT FROM OLD.client_acceptance_status
       AND NEW.client_communicated_at IS NOT DISTINCT FROM OLD.client_communicated_at
       AND NEW.client_responded_at IS NOT DISTINCT FROM OLD.client_responded_at
       AND NEW.client_response_note IS NOT DISTINCT FROM OLD.client_response_note
    THEN
      RETURN NEW;
    END IF;
    IF NEW.status = 'active'
       AND NEW.superseded_by_revision_id IS NOT DISTINCT FROM OLD.superseded_by_revision_id
    THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'ESTIMATE_REVISION_IMMUTABLE: Modification of estimate revision is not permitted from status %.', OLD.status
    USING ERRCODE = '42501';
END
$body$;

DROP TRIGGER IF EXISTS trg_matter_estimate_revisions_immutable ON public.matter_estimate_revisions;
CREATE TRIGGER trg_matter_estimate_revisions_immutable
  BEFORE UPDATE OR DELETE ON public.matter_estimate_revisions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_matter_estimate_revisions_immutable();

DO $do$
DECLARE
  v_suffix TEXT := substring(current_database() from '^pg_tenant_(.+)$');
  v_role TEXT := 'role_tenant_' || substring(current_database() from '^pg_tenant_(.+)$');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('REVOKE ALL ON TABLE public.matter_estimate_revisions FROM %I', v_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.matter_estimate_revisions TO %I', v_role);
  END IF;
  IF v_suffix IS NULL OR right(v_suffix, 5) = '_live' THEN
    RETURN;
  END IF;
  EXECUTE $fn$
    CREATE OR REPLACE FUNCTION public.reset_non_live_estimate_revisions(p_tenant_id TEXT)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $body$
    BEGIN
      IF right(current_database(), 5) = '_live' THEN
        RAISE EXCEPTION 'LIVE_ESTIMATE_REVISION_RESET_FORBIDDEN: Estimate revisions cannot be cleared in the live environment.'
          USING ERRCODE = '42501';
      END IF;
      DELETE FROM public.matter_estimate_revisions WHERE tenant_id = p_tenant_id;
      UPDATE public.tenant_record_sequences
         SET last_value = 0
       WHERE tenant_id = p_tenant_id
         AND counter_key = 'EST';
    END
    $body$
  $fn$;
  EXECUTE 'REVOKE ALL ON FUNCTION public.reset_non_live_estimate_revisions(TEXT) FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.reset_non_live_estimate_revisions(TEXT) TO %I', v_role);
  END IF;
END
$do$;
`.trim(),
  downSql: `
DROP FUNCTION IF EXISTS public.reset_non_live_estimate_revisions(TEXT);
DROP TRIGGER IF EXISTS trg_matter_estimate_revisions_immutable ON public.matter_estimate_revisions;
DROP FUNCTION IF EXISTS public.fn_matter_estimate_revisions_immutable();
DROP TABLE IF EXISTS public.matter_estimate_revisions;
DELETE FROM public.tenant_record_sequences WHERE counter_key = 'EST';
ALTER TABLE public.matters
  DROP COLUMN IF EXISTS agreed_fee_cap_pence,
  DROP COLUMN IF EXISTS fee_estimate_pence;
`.trim(),
};

export const CORE_TENANT_MIGRATIONS: readonly TenantMigrationDefinition[] = [
  DOCUMENT_GENERATION_MIGRATION_0001,
  DOCUMENT_STORE_INTEGRATION_MIGRATION_0002,
  KEY_DATES_MIGRATION_0003,
  KEY_DATES_REMINDER_LAST_SKIPPED_REASON_MIGRATION_0004,
  KEY_DATES_MATTER_RESTRICTIONS_MIGRATION_0005,
  DOCUMENT_GENERATION_TENANT_CONFIG_MIGRATION_0006,
  FIRM_AUDIT_LOG_MIGRATION_0007,
  NON_LIVE_AUDIT_RESET_MIGRATION_0008,
  PARTIES_AND_MATTERS_MIGRATION_0009,
  INTAKE_QUOTES_TASKS_MIGRATION_0010,
  HR_TEAMS_AND_RBAC_MIGRATION_0011,
  CATALOGUES_AND_CONFIG_MIGRATION_0012,
  PMS_PER_TENANT_MIGRATION_0013,
  SCHEDULER_JOB_RUNS_MIGRATION_0014,
  TRANSITIONAL_BRIDGES_CONTRACT_MIGRATION_0015,
  NEGOTIATED_RATES_MIGRATION_0016,
  REGISTERS_ENGINE_MIGRATION_0017,
  TENANT_SEARCH_INDEXES_MIGRATION_0018,
  EMAIL_OUTBOX_AND_PREFERENCES_MIGRATION_0019,
  TEAMS_OUTBOX_AND_DIGESTS_MIGRATION_0020,
  STABLE_KEYS_AND_TEAM_METADATA_BACKFILL_MIGRATION_0021,
  KEY_DATE_CALENDAR_SYNC_LEASE_MIGRATION_0022,
  INTAKE_CHECKS_AND_OUTBOX_ATTACHMENTS_MIGRATION_0023,
  SCOPED_LOOKUP_AND_CANDIDATE_INDEXES_MIGRATION_0024,
  REGISTERS_CDD_AND_ORG_TYPE_KEYS_MIGRATION_0025,
  OPENING_GATE_OVERRIDES_AND_NUMBERING_MIGRATION_0026,
  PMS_MONEY_AND_RETAINER_PENCE_MIGRATION_0027,
  ENGAGEMENT_AND_CHASING_MIGRATION_0028,
  QUOTES_POA_AND_DISPATCH_MIGRATION_0029,
  MONEY_ON_ACCOUNT_MIGRATION_0030,
  INFORMATION_BARRIERS_MIGRATION_0031,
  EMAIL_OUTBOX_CHASE_STOPPED_MIGRATION_0032,
  TASK_REMINDERS_AND_ROLLOUT_MIGRATION_0033,
  UNDERTAKING_EVIDENCE_AND_ROLLOUT_MIGRATION_0034,
  MATTER_HANDOVERS_MIGRATION_0035,
  CORRESPONDENCE_LOG_MIGRATION_0036,
  CORRESPONDENCE_MANUAL_AND_SEARCH_MIGRATION_0037,
  MATTER_ESTIMATE_REVISIONS_MIGRATION_0038,
];

export function validateMigrationCatalogueOrder(
  migrations: readonly TenantMigrationDefinition[],
): void {
  const seenVersions = new Set<string>();
  for (const migration of migrations) {
    for (const depVersion of migration.dependsOn ?? []) {
      if (!seenVersions.has(depVersion)) {
        throw new Error(
          `MIGRATION_CATALOGUE_ORDER_ERROR: Migration "${migration.version}" declares dependsOn "${depVersion}", which does not appear earlier in the migration catalogue.`,
        );
      }
    }
    seenVersions.add(migration.version);
  }
}

validateMigrationCatalogueOrder(CORE_TENANT_MIGRATIONS);

export function computeMigrationChecksum(
  migration: TenantMigrationDefinition,
): string {
  const sigPart = migration.backfillSignature
    ? `:${migration.backfillSignature}`
    : '';
  return crypto
    .createHash('sha256')
    .update(
      `${migration.version}:${migration.name}:${migration.upSql}:${migration.downSql}${sigPart}`,
    )
    .digest('hex');
}

export class TenantMigrationRunner {

  private ensureContext(ctx: TenantContext): void {
    if (!ctx?.tenantId || !ctx?.postgresDatabaseName) {
      throw new Error(
        'TENANCY_MIGRATION_ERROR: Per-tenant migrations require a valid TenantContext.',
      );
    }
    assertValidPostgresTenantContext(ctx);
  }

  public async applyUp(
    ctx: TenantContext,
    migrations: readonly TenantMigrationDefinition[] = CORE_TENANT_MIGRATIONS,
  ): Promise<AppliedTenantMigrationRecord[]> {
    this.ensureContext(ctx);
    const tenantRoleName = resolveTenantPostgresRoleName(ctx);
    const tenantRoleIdent = quotePgIdentifier(tenantRoleName);
    const runtimeUser = resolvePostgresRuntimeUser();
    const runtimeIdent = quotePgIdentifier(runtimeUser);
    const migrateUser = resolvePostgresMigrateUser();
    const migrateIdent = quotePgIdentifier(migrateUser);
    const dbIdent = quotePgIdentifier(ctx.postgresDatabaseName);

    const client = await createDirectMigrationClient({ ctx });

    try {
      // Ensure schema_migrations ledger & R402 baseline privileges under advisory transaction lock
      await client.query('BEGIN');
      try {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          [`onesquared_migrate:${ctx.tenantId}`],
        );
        await client.query(`REVOKE ALL ON DATABASE ${dbIdent} FROM PUBLIC`);
        await client.query(
          `GRANT CONNECT ON DATABASE ${dbIdent} TO ${runtimeIdent}, ${tenantRoleIdent}`,
        );
        await client.query(`REVOKE CREATE, USAGE ON SCHEMA public FROM PUBLIC`);
        await client.query(`REVOKE ALL ON SCHEMA public FROM ${runtimeIdent}`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${tenantRoleIdent}`);
        await client.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrateIdent} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${tenantRoleIdent}`,
        );
        await client.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrateIdent} IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, ${runtimeIdent}, ${tenantRoleIdent}`,
        );
        await client.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${migrateIdent} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${tenantRoleIdent}`,
        );
        await client.query(`
          CREATE TABLE IF NOT EXISTS tenant_schema_migrations (
            tenant_id TEXT NOT NULL,
            database_name TEXT NOT NULL,
            version TEXT NOT NULL,
            name TEXT NOT NULL,
            checksum TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, version)
          )
        `);
        await client.query(
          `REVOKE ALL ON TABLE tenant_schema_migrations FROM PUBLIC, ${runtimeIdent}`,
        );
        await client.query(
          `GRANT SELECT ON TABLE tenant_schema_migrations TO ${tenantRoleIdent}`,
        );
        await client.query('COMMIT');
      } catch (initErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw sanitizePostgresError(initErr, 'migration.bootstrap');
      }

      const newlyApplied: AppliedTenantMigrationRecord[] = [];
      for (const migration of migrations) {
        const checksum = computeMigrationChecksum(migration);
        await client.query('BEGIN');
        try {
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [`onesquared_migrate:${ctx.tenantId}`],
          );

          const existingRows = await client.query<{
            version: string;
            checksum: string;
          }>(
            'SELECT version, checksum FROM tenant_schema_migrations WHERE tenant_id = $1',
            [ctx.tenantId],
          );
          const appliedMap = new Map(
            existingRows.rows.map((r) => [r.version, r.checksum]),
          );

          if (appliedMap.has(migration.version)) {
            const recordedChecksum = appliedMap.get(migration.version);
            if (
              recordedChecksum !== checksum &&
              !(migration.acceptedPriorChecksums ?? []).includes(
                recordedChecksum ?? '',
              )
            ) {
              const mismatchErr = new Error(
                `TENANCY_MIGRATION_CHECKSUM_MISMATCH: Migration ${migration.version} was modified after being applied to ${ctx.postgresDatabaseName}.`,
              ) as Error & { code: string };
              mismatchErr.code = 'TENANCY_MIGRATION_CHECKSUM_MISMATCH';
              throw mismatchErr;
            }
            await client.query('COMMIT');
            continue;
          }

          const missingDeps = (migration.dependsOn ?? []).filter(
            (depVersion) => !appliedMap.has(depVersion),
          );
          if (missingDeps.length > 0) {
            throw new Error(
              `MIGRATION_DEPENDENCY_ERROR: Cannot apply migration "${migration.version}" before prerequisite migration(s) ${missingDeps.map((d) => `"${d}"`).join(', ')} are applied.`,
            );
          }

          await client.query(migration.upSql);
          let verificationMetadata: Record<string, unknown> | undefined;
          if (migration.afterUpSql) {
            const meta = await migration.afterUpSql(client, ctx);
            if (meta && typeof meta === 'object') {
              verificationMetadata = meta;
            }
          }

          await client.query(
            `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, ${runtimeIdent}`,
          );
          await client.query(
            `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, ${runtimeIdent}`,
          );
          await client.query(
            `GRANT SELECT ON TABLE tenant_schema_migrations TO ${tenantRoleIdent}`,
          );

          for (const tableName of migration.tablesChanged) {
            const tableIdent = quotePgIdentifier(tableName);
            const tableExists = await client.query(
              `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
              [tableName],
            );
            if (tableExists.rowCount && tableExists.rowCount > 0) {
              if (tableName === 'audit_entries') {
                await client.query(
                  `REVOKE ALL ON TABLE ${tableIdent} FROM ${tenantRoleIdent}`,
                );
                await client.query(
                  `GRANT SELECT, INSERT ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
                );
              } else if (
                tableName === 'correspondence_entries' ||
                tableName === 'correspondence_attachments'
              ) {
                await client.query(
                  `REVOKE ALL ON TABLE ${tableIdent} FROM ${tenantRoleIdent}`,
                );
                await client.query(
                  `GRANT SELECT, INSERT, UPDATE ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
                );
              } else {
                await client.query(
                  `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
                );
              }
            }
          }
          await client.query(
            `REVOKE UPDATE ON ALL SEQUENCES IN SCHEMA public FROM ${tenantRoleIdent}`,
          );
          await client.query(
            `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${tenantRoleIdent}`,
          );
          const auditSeqCheck = await client.query(
            `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'tenant_audit_id_seq' AND c.relkind = 'S'`,
          );
          if (auditSeqCheck.rowCount && auditSeqCheck.rowCount > 0) {
            await client.query(
              `GRANT UPDATE ON SEQUENCE public.tenant_audit_id_seq TO ${tenantRoleIdent}`,
            );
          }

          const appliedAt = new Date().toISOString();
          await client.query(
            `INSERT INTO tenant_schema_migrations (tenant_id, database_name, version, name, checksum, applied_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              ctx.tenantId,
              ctx.postgresDatabaseName,
              migration.version,
              migration.name,
              checksum,
              appliedAt,
            ],
          );
          await client.query('COMMIT');

          if (migration.afterCommit) {
            try {
              await migration.afterCommit(ctx, verificationMetadata);
            } catch {
              // Post-commit telemetry/notification hooks must never fail a committed migration (R913).
            }
          }

          newlyApplied.push(
            Object.freeze({
              tenantId: ctx.tenantId,
              databaseName: ctx.postgresDatabaseName,
              version: migration.version,
              name: migration.name,
              checksum,
              appliedAt,
              ...(verificationMetadata ? { verificationMetadata } : {}),
            }),
          );
        } catch (migErr) {
          await client.query('ROLLBACK').catch(() => {});
          throw sanitizePostgresError(migErr, `migration.applyUp:${migration.version}`);
        }
      }

      invalidateGlobalTenantSchemaReadiness(ctx.postgresDatabaseName);
      return newlyApplied;
    } finally {
      await client.end().catch(() => {});
    }
  }

  public async rollbackVersion(
    ctx: TenantContext,
    version: string,
    migrations: readonly TenantMigrationDefinition[] = CORE_TENANT_MIGRATIONS,
  ): Promise<boolean> {
    this.ensureContext(ctx);
    const client = await createDirectMigrationClient({ ctx });

    try {
      await client.query('BEGIN');
      try {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          [`onesquared_migrate:${ctx.tenantId}`],
        );

        const tableCheck = await client.query(
          `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'tenant_schema_migrations'`,
        );
        if (!tableCheck.rowCount) {
          await client.query('COMMIT');
          return false;
        }

        const appliedRes = await client.query<{ version: string }>(
          'SELECT version FROM tenant_schema_migrations WHERE tenant_id = $1',
          [ctx.tenantId],
        );
        const appliedVersions = new Set(appliedRes.rows.map((r) => r.version));

        const combinedByVersion = new Map<string, TenantMigrationDefinition>();
        for (const m of CORE_TENANT_MIGRATIONS) {
          combinedByVersion.set(m.version, m);
        }
        for (const m of migrations) {
          combinedByVersion.set(m.version, m);
        }
        const allKnownMigrations = Array.from(combinedByVersion.values());

        const definition =
          migrations.find((m) => m.version === version || m.name === version) ??
          allKnownMigrations.find(
            (m) => m.version === version || m.name === version,
          );
        const targetVersion = definition?.version ?? version;
        if (!appliedVersions.has(targetVersion)) {
          await client.query('COMMIT');
          return false;
        }

        const dependants = allKnownMigrations.filter(
          (m) =>
            appliedVersions.has(m.version) &&
            (m.dependsOn ?? []).includes(targetVersion),
        );
        if (dependants.length > 0) {
          throw new Error(
            `MIGRATION_ROLLBACK_ORDER_ERROR: Cannot roll back "${targetVersion}" while ${dependants.map((d) => `"${d.version}"`).join(', ')} still depend on it.`,
          );
        }

        if (!definition || !definition.downSql.trim()) {
          throw new Error(
            `TENANCY_MIGRATION_ERROR: Migration ${version} does not define a reversible downSql script.`,
          );
        }

        await client.query(definition.downSql);

        const tenantRoleName = resolveTenantPostgresRoleName(ctx);
        const tenantRoleIdent = quotePgIdentifier(tenantRoleName);
        const runtimeUser = resolvePostgresRuntimeUser();
        const runtimeIdent = quotePgIdentifier(runtimeUser);
        for (const tableName of definition.tablesChanged) {
          const tableIdent = quotePgIdentifier(tableName);
          const tableExists = await client.query(
            `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
            [tableName],
          );
          if (tableExists.rowCount && tableExists.rowCount > 0) {
            await client.query(
              `REVOKE ALL ON TABLE ${tableIdent} FROM PUBLIC, ${runtimeIdent}`,
            );
            if (tableName === 'audit_entries') {
              await client.query(
                `REVOKE ALL ON TABLE ${tableIdent} FROM ${tenantRoleIdent}`,
              );
              await client.query(
                `GRANT SELECT, INSERT ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
              );
            } else if (
              tableName === 'correspondence_entries' ||
              tableName === 'correspondence_attachments'
            ) {
              await client.query(
                `REVOKE ALL ON TABLE ${tableIdent} FROM ${tenantRoleIdent}`,
              );
              await client.query(
                `GRANT SELECT, INSERT, UPDATE ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
              );
            } else {
              await client.query(
                `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${tableIdent} TO ${tenantRoleIdent}`,
              );
            }
          }
        }

        await client.query(
          'DELETE FROM tenant_schema_migrations WHERE tenant_id = $1 AND version = $2',
          [ctx.tenantId, targetVersion],
        );
        await client.query('COMMIT');
        invalidateGlobalTenantSchemaReadiness(ctx.postgresDatabaseName);
        return true;
      } catch (rbErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw sanitizePostgresError(rbErr, `migration.rollback:${version}`);
      }
    } finally {
      await client.end().catch(() => {});
    }
  }

  public async listAppliedMigrations(
    ctx: TenantContext,
  ): Promise<AppliedTenantMigrationRecord[]> {
    this.ensureContext(ctx);
    const client = await createDirectMigrationClient({ ctx });
    try {
      const tableCheck = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'tenant_schema_migrations'`,
      );
      if (!tableCheck.rowCount) {
        return [];
      }
      const res = await client.query<{
        tenant_id: string;
        database_name: string;
        version: string;
        name: string;
        checksum: string;
        applied_at: Date | string;
      }>(
        `SELECT tenant_id, database_name, version, name, checksum, applied_at
         FROM tenant_schema_migrations
         WHERE tenant_id = $1
         ORDER BY version ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) =>
        Object.freeze({
          tenantId: r.tenant_id,
          databaseName: r.database_name,
          version: r.version,
          name: r.name,
          checksum: r.checksum,
          appliedAt: toIsoString(r.applied_at),
        }),
      );
    } finally {
      await client.end().catch(() => {});
    }
  }

  public async getActiveTables(ctx: TenantContext): Promise<string[]> {
    this.ensureContext(ctx);
    const client = await createDirectMigrationClient({ ctx });
    try {
      const res = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name ASC`,
      );
      return res.rows.map((r) => r.table_name);
    } finally {
      await client.end().catch(() => {});
    }
  }
}