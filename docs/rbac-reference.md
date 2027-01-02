# 1Squared — Central Configuration-Driven RBAC Reference

This document is the authoritative reference for Role-Based Access Control (RBAC), permissions, tenant configuration, overrides, and record-level access rules across `@platform/core` and the 1Squared host application.

Related Architecture Decision Records:
- [ADR-0010: Central Permission Registry and Single Resolver](./decisions/0010-central-permission-registry-and-resolver.md)
- [ADR-0011: Configuration-Driven Role Mapping, Department Grants, and Relationship Grants](./decisions/0011-configuration-driven-role-mapping-and-grants.md)
- [ADR-0012: Role Source of Truth and Entra ID Identity Mapping](./decisions/0012-role-source-of-truth-and-entra-identity-mapping.md)
- [ADR-0013: "Viewing As" Role Strictly for Presentation](./decisions/0013-viewing-as-role-presentation-only.md)
- [ADR-0014: Dynamic Staff-Matter Access by Permission](./decisions/0014-staff-matter-access-by-permission.md)
- [ADR-0015: Unified Per-Person Permission Overrides (`grant` / `revoke`)](./decisions/0015-unified-per-person-permission-overrides.md)
- [ADR-0016: `AppRole` Transition and Retirement](./decisions/0016-approle-transition-and-retirement.md)
- [ADR-0017: Document Store Provider Abstraction](./decisions/0017-document-store-provider-abstraction.md)
- [ADR-0018: Two-Identity Authentication Model](./decisions/0018-two-identity-authentication-model.md)
- [ADR-0019: Inheritance-Based Document Permission Model](./decisions/0019-inheritance-based-document-permission-model.md)
- [ADR-0020: Document References and Zero-Content Storage](./decisions/0020-document-references-and-zero-content-storage.md)
- [ADR-0021: Matter Folder Template Inheritance Model](./decisions/0021-matter-folder-template-inheritance-model.md)
- [ADR-0025: One Permission Enforcement Pattern for Server Actions and Routes](./decisions/0025-permission-enforcement-pattern.md)
- [ADR-0030: Tenant-Aware Background Job Scheduler](./decisions/0030-tenant-aware-scheduler.md)
- [ADR-0044: Core Information Barriers (`S1-09a` / `S1-09b`)](./decisions/0044-information-barriers.md)

---

## 1. Central Permission Registry (`PERMISSION_REGISTRY`)

Defined in `core/src/domain/rbac/registry.ts` and exported from `@platform/core`.
Every permission uses the `resource:action` naming convention, carries a sensitivity classification (`standard | confidential | restricted | critical`), states whether multi-factor authentication (`requiresMfa`) is required, and optionally marks `jobOnly: true` for permissions reserved exclusively for unattended background jobs (`ALL_USER_PERMISSION_KEYS` has 76 user permissions; `ALL_JOB_ONLY_PERMISSION_KEYS` has 11 job-only permissions; 87 total).

| Permission Key | Domain | Sensitivity | Requires MFA | Description |
| :--- | :--- | :--- | :--- | :--- |
| `employee:view_core` | `employee` | `standard` | No | View core employee directory and business contact fields |
| `employee:edit_core` | `employee` | `restricted` | No | Create and edit core employment, team membership, and line management fields |
| `employee:hr_restricted` | `employee` | `confidential` | No | View/edit HR-restricted employment fields (contracts, right-to-work, emergency contacts) |
| `employee:payroll` | `employee` | `confidential` | No | View/edit payroll, salary, bank details, NI number, tax code, and pension fields |
| `employee:sensitive` | `employee` | `critical` | No | View/edit diversity monitoring and reasonable adjustments (`EmployeeSensitiveRecord`) |
| `document_template:view` | `document_template` | `standard` | No | View document templates, versions, and placeholder mappings |
| `document_template:build` | `document_template` | `restricted` | No | Upload `.docx` templates, map placeholders, configure prompted fields, submit drafts |
| `document_template:approve` | `document_template` | `critical` | **Yes** | Approve/reject submitted template versions, retire templates, roll back versions |
| `document_template:view_usage` | `document_template` | `standard` | No | View aggregate template usage dashboards and retirement candidates |
| `document_template:view_usage_by_user` | `document_template` | `confidential` | No | View/export per-user template usage breakdowns (when `showUserLevelDetail` is enabled) |
| `document:generate` | `document` | `standard` | No | Preview and generate documents from active templates on accessible matters/clients |
| `document:view` | `document` | `standard` | No | View and download generated documents on accessible matters/clients |
| `document:delete` | `document` | `restricted` | No | Delete saved generated documents from a matter or client record (audited) |
| `document:download` | `document` | `standard` | No | Download or open matter documents from the connected external document store (under the user's delegated Entra identity) |
| `document:upload` | `document` | `standard` | No | Upload documents and create folders in a matter's connected external document store |
| `document:edit` | `document` | `standard` | No | Rename, move, or co-author documents in a matter's connected external document store |
| `document:provision` | `document` | `restricted` | No | Retry matter folder provisioning or link an existing external document store folder to a matter |
| `document_store:configure` | `document` | `critical` | **Yes** | Configure tenant document stores, SharePoint site/library connections, routing rules, and Entra group mappings |
| `document_template:configure` | `document` | `restricted` | **Yes** | Configure tenant matter folder templates and work-type folder inheritance |
| `document_access:review` | `document` | `restricted` | No | View and remediate document store permission reconciliation findings |
| `finance:view` | `finance` | `restricted` | No | Access firm-wide Finance workspace, billing/aged-debt queues, and non-fee-term `financial.*` merge fields (including any unknown `financial.*` key) |
| `finance:view_matter` | `finance` | `standard` | No | View matter/client financial performance tabs, WIP, billed totals, client balances, PMS comparisons, and financial attention alerts. Matter fee terms (estimate, cap / fixed fee, requested monies on account / retainer, opening-gate agreed monies on account amount, estimate history, costs snapshot, partner cost sign-off, opening snapshot billing details, and matter / money-on-account fee audit entries) are visible to holders of `matter:create`, `matter:edit`, or `finance:view_matter` (`S2-07`, `R1223`, `R1242`); quotes continue to follow `quote:view`. |
| `finance:credit_control` | `finance` | `restricted` | No | Record credit control chase actions, request matter bills, and flag write-offs |
| `finance:manage_links` | `finance` | `critical` | **Yes** | Link or unlink Practice Management System (PMS) client and matter codes |
| `money_on_account:view` | `finance` | `standard` | No | View money on account requests, client account transfer details, and recorded receipts on accessible matters |
| `money_on_account:request` | `finance` | `standard` | No | Create, send, chase, and cancel client money on account payment requests on accessible matters |
| `money_on_account:record_receipt` | `finance` | `restricted` | No | Record manual money on account receipts, match imported PMS client account ledger receipts, and record reversals on accessible matters (granted strictly to `finance`, `partner`, and `managing_partner` only) |
| `risk:view` | `risk` | `restricted` | No | Access Risk & Compliance workspace, CDD/AML oversight queues, and conflict overrides |
| `matter:create` | `matter` | `standard` | No | Create and open new matters, including draft conflict checks and enquiry/quote conversions |
| `matter:edit` | `matter` | `standard` | No | Edit matter details, participants, conflict check records, and commercial fields on accessible matters |
| `matter:reassign_ownership` | `matter` | `restricted` | No | Change the owning department or owning team/practice group on an existing matter (re-permissioning linked document store folders), fill an empty role on an opened matter, propose and withdraw interactive matter handovers, and execute leaver handovers (together with `employee:edit_core`) |
| `matter:restricted:access` | `matter` | `confidential` | No | Oversight access to restricted matters (`isStaffMatter`, `hasEthicalWall`, or non-empty `restrictedAccessUserIds`) and linked records |
| `matter:restriction:lift` | `matter` | `restricted` | **Yes** | Lift a staff-matter or information-barrier restriction on a matter with a mandatory audited reason |
| `barrier:view` | `matter` | `confidential` | No | View information barrier metadata, approver records, and principal rosters (granted strictly to `risk_compliance` and `managing_partner`; excluded from `admin`; Decision 7 & 8) |
| `barrier:manage` | `matter` | `critical` | **Yes** | Create, amend, approve, and lift information barriers, requiring MFA and non-denied standing (granted strictly to `risk_compliance` and `managing_partner`; excluded from `admin`; Decision 7 & 9) |
| `matter:costs:sign_off` | `matter` | `restricted` | No | Sign off matter fee estimates that exceed the configured partner cost sign-off threshold |
| `matter:opening_gate:override` | `matter` | `restricted` | No | Record or revoke audited work-type opening-gate precondition overrides on prospective matters (granted strictly to `partner` and `managing_partner`; excluded from `admin`, `risk_compliance`, `supervisor`, and `fee_earner`) |
| `task:claim_any` | `task` | `standard` | No | Take or claim unassigned tasks across any team |
| `task:reassign_any` | `task` | `restricted` | No | Reassign tasks across any user or team |
| `task:edit` | `task` | `standard` | No | Create and edit tasks, subtasks, status, and linked records on accessible tasks |
| `task:comment` | `task` | `standard` | No | Post comments on accessible tasks |
| `enquiry:intake_view` | `enquiry` | `standard` | No | Default to the intake/call-handler view and workflow on the Enquiries queue |
| `enquiry:create` | `enquiry` | `standard` | No | Create new client enquiries |
| `enquiry:edit` | `enquiry` | `standard` | No | Edit accessible enquiries, log contact attempts, and send enquiry emails |
| `enquiry:assign` | `enquiry` | `standard` | No | Assign or reassign accessible enquiries to a fee earner or team |
| `enquiry:close` | `enquiry` | `standard` | No | Decline or close accessible enquiries |
| `enquiry:reopen` | `enquiry` | `standard` | No | Reopen closed unconverted enquiries on accessible records |
| `enquiry:anonymise` | `enquiry` | `restricted` | **Yes** | Anonymise personal details on closed unconverted enquiries past the retention period |
| `quote:view` | `quote` | `standard` | No | View fee quotes on accessible enquiries and matters |
| `quote:edit` | `quote` | `standard` | No | Create, edit, send, revise, log follow-ups, and record outcomes on accessible fee quotes |
| `signoff:approve` | `signoff` | `restricted` | No | Approve or request discussion on partner sign-off items for accessible matters |
| `contact:create` | `contact` | `standard` | No | Create non-employee contact people, organisations, and person-to-organisation links |
| `contact:edit` | `contact` | `standard` | No | Edit non-employee contact people, organisations, and person-to-organisation links |
| `record:merge` | `contact` | `restricted` | No | Dismiss duplicate flags and merge duplicate non-employee person or organisation records |
| `admin:access` | `admin` | `critical` | **Yes** | Access Administration screens and modify lists, routing rules, org structure, and Home layouts |
| `admin:data_reset` | `admin` | `critical` | **Yes** | Reset demo data or clear all data to a clean deployment in non-live environments |
| `rbac:manage_config` | `rbac` | `critical` | **Yes** | Modify tenant RBAC role mappings, department/relationship grants, and security settings |
| `rbac:manage_user_overrides` | `rbac` | `critical` | **Yes** | Grant/revoke per-person permission overrides and modify another user's security roles |
| `keydate:view` | `keydate` | `standard` | No | View key dates on accessible matters and enquiries, and view own teams' diaries |
| `keydate:view_any_team` | `keydate` | `restricted` | No | Select and view any team diary and access the compliance exceptions report |
| `keydate:edit` | `keydate` | `standard` | No | Create, edit, propose, supersede, and mark key dates as not applicable on accessible matters and enquiries |
| `keydate:verify` | `keydate` | `restricted` | No | Perform second-person verification (confirm or reject) on proposed key dates where the user is not the proposer |
| `keydate:resolve` | `keydate` | `standard` | No | Resolve key dates as met or missed and acknowledge key date reminder stages |
| `keydate:waive` | `keydate` | `restricted` | No | Waive a key date with an audited reason |
| `keydate:override_calculation` | `keydate` | `restricted` | No | Override a rule-calculated limitation or key date with a mandatory audited reason |
| `keydate:configure` | `keydate` | `critical` | **Yes** | Configure key date types, matter type rules, reminder schedules, limitation rule sets, and business calendars |
| `register:view` | `register` | `standard` | No | View firm register records (undertakings, complaints, SRA breaches, file reviews, sign-offs, custom registers) |
| `register:create` | `register` | `standard` | No | Create new records in configurable firm registers |
| `register:edit` | `register` | `standard` | No | Edit register record metadata and perform non-approval state transitions |
| `register:approve` | `register` | `restricted` | No | Perform approval or sign-off decisions on register types configured with approval rules |
| `register:configure` | `register` | `confidential` | **Yes** | Configure register definitions, reminder schedules, and custom firm register types |
| `undertaking:manage` | `register` | `restricted` | No | Create, vary, and discharge solicitor undertakings directly (practising fee-earner roles only; excluded from `admin`) |
| `cdd:view` | `register` | `standard` | No | View client due diligence checklists, recorded verification dates, and evidence downloads (excluded from `admin` and `finance`; employee-clients additionally gated per ADR 0014) |
| `cdd:record` | `register` | `restricted` | No | Record client due diligence items, upload evidence files, record manual sanctions/PEP outcomes, and complete CDD records (excluded from `admin` and `finance`) |
| `tenant:provision` | `tenancy` | `critical` | No (`jobOnly: true`) | Provision per-tenant PostgreSQL database and cluster roles in the unattended `provision` Container Apps job (`system:provision` via `guardedJob`) |
| `tenant:migrate` | `tenancy` | `critical` | No (`jobOnly: true`) | Execute per-tenant database schema migrations in the unattended `migrate` Container Apps job (`system:migrate` via `guardedJob`) |
| `tenant:seed_demo` | `tenancy` | `critical` | No (`jobOnly: true`) | Seed non-live demo tenant data into per-tenant PostgreSQL in the unattended `seed-demo` Container Apps job (`system:seed-demo` via `guardedJob`) |
| `keydate:run_reminders` | `key_dates` | `critical` | No (`jobOnly: true`) | Execute the unattended daily key-date reminder and escalation sweep for a tenant (`system:key-date-reminders` via `guardedJob`) |
| `document_generation:purge_usage` | `document_generation` | `critical` | No (`jobOnly: true`) | Execute the unattended daily document generation usage retention purge for a tenant (`system:usage-retention-purge` via `guardedJob`) |
| `enquiry:run_retention_anonymise` | `enquiry` | `critical` | No (`jobOnly: true`) | Execute the unattended daily enquiry retention anonymisation sweep for a tenant (`system:enquiry-retention-anonymise` via `guardedJob`) |
| `register:run_reminders` | `register` | `critical` | No (`jobOnly: true`) | Execute the unattended hourly register and undertaking reminder sweep for a tenant (`system:register-reminders` via `guardedJob`) |
| `notification:view_own` | `notification` | `standard` | No | View own in-app notifications and own notification delivery preferences (ADR 0035, S0-29) |
| `notification:manage_own_preferences` | `notification` | `standard` | No | Update own in-app, email digest, and Teams activity notification preferences (ADR 0035, S0-29) |
| `notification:drain_outbox` | `notification` | `critical` | No (`jobOnly: true`) | Execute the scheduled `outbox-drain` job across provisioned tenants to deliver queued email and Teams notifications and scrub expired content (`system:outbox-drain` via `guardedJob`, ADR 0027 / ADR 0035) |
| `notification:send_digests` | `notification` | `critical` | No (`jobOnly: true`) | Execute the scheduled daily and weekly `notification-digests` job across provisioned tenants (`system:notification-digests` via `guardedJob`, ADR 0035) |
| `quote:run_expiry` | `quote` | `critical` | No (`jobOnly: true`) | Execute the scheduled daily `quote-expiry` job to persist overdue quote expiry and audit entries across provisioned tenants (`system:quote-expiry` via `guardedJob`, ADR 0030) |
| `communication:run_chases` | `communication` | `critical` | No (`jobOnly: true`) | Execute the scheduled daily generic communication chasing sweep across engagement letters, quotes, and money on account requests (`system:communication-chases` via `guardedJob`, ADR 0030, ADR 0042) |

> **Job-only & admin exclusion invariants (`ADR-0030 §3`, `ADR 0044` Decision 7):** No built-in or custom role (`admin` included) holds any `jobOnly: true` permission (`DEFAULT_RBAC_ROLES.admin.permissions` uses `ALL_USER_PERMISSION_KEYS` minus `undertaking:manage`, `cdd:view`, `cdd:record`, `matter:opening_gate:override`, `money_on_account:record_receipt`, `barrier:view`, and `barrier:manage`). `resolvePermissions`, `resolvePersonPermissionSet`, `updatePersonPermissionOverrides`, and `updateTenantRbacConfig` strip or reject any attempt to grant a `jobOnly` permission to a person, role, or department (`FORBIDDEN`).

### Field Catalogue Contract
Every entry in `CORE_FIELD_CATALOGUE` (`core/src/domain/document-generation/fieldCatalogue.ts`) declares a `requiredPermission: PermissionKey`. A contract test in `core/tests/rbac-core-and-overrides.test.ts` verifies at CI time that every catalogue field's `requiredPermission` is registered in `PERMISSION_REGISTRY`.

---

## 2. Built-In Roles & Default Permission Matrix (`DEFAULT_RBAC_ROLES`)

Built-in `HomeRoleKey` identifiers are stable across tenants:

| `HomeRoleKey` | Immutable `employeeRoleId` | Default Label | Default Permissions |
| :--- | :--- | :--- | :--- |
| `admin` | `employee_role.system_administrator` | System Administrator | All 69 non-excluded user permissions (`ALL_USER_PERMISSION_KEYS` minus `undertaking:manage`, `cdd:view`, `cdd:record`, `matter:opening_gate:override`, `money_on_account:record_receipt`, `barrier:view`, and `barrier:manage`; plus no `jobOnly` permissions) |
| `managing_partner` | `employee_role.practice_manager` | Managing Partner / Practice Manager | All user permissions (including `notification:view_own`, `notification:manage_own_preferences`, all register permissions, `undertaking:manage`, `cdd:view`, `cdd:record`, `matter:opening_gate:override`, all `money_on_account:*` permissions, and `barrier:view` / `barrier:manage`) except `finance:manage_links`, `enquiry:intake_view`, `enquiry:anonymise`, `admin:data_reset`, `rbac:manage_config`, `rbac:manage_user_overrides`, `keydate:configure` |
| `partner` | `employee_role.partner` | Partner / Head of Department | `employee:view_core`, `employee:edit_core`, `employee:hr_restricted`, `document_template:view`, `document_template:view_usage`, `document_template:configure`, `document:generate`, `document:view`, `document:download`, `document:upload`, `document:edit`, `document:delete`, `document:provision`, `finance:view`, `finance:view_matter`, `finance:credit_control`, `money_on_account:view`, `money_on_account:request`, `money_on_account:record_receipt`, `matter:create`, `matter:edit`, `matter:reassign_ownership`, `matter:costs:sign_off`, `matter:opening_gate:override`, `task:claim_any`, `task:edit`, `task:comment`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `signoff:approve`, `contact:create`, `contact:edit`, `admin:access`, `keydate:view`, `keydate:edit`, `keydate:verify`, `keydate:resolve`, `keydate:waive`, `keydate:override_calculation`, `register:view`, `register:create`, `register:edit`, `register:approve`, `undertaking:manage`, `cdd:view`, `cdd:record`, `notification:view_own`, `notification:manage_own_preferences` |
| `risk_compliance` | `employee_role.risk_and_compliance` | Risk & Compliance (MLRO / COLP) | `employee:view_core`, `employee:edit_core`, `employee:hr_restricted`, `employee:sensitive`, `document_template:view`, `document_template:approve`, `document_template:view_usage`, `document_template:configure`, `document:generate`, `document:view`, `document:download`, `document:upload`, `document:edit`, `document:delete`, `document:provision`, `document_access:review`, `finance:view_matter`, `money_on_account:view`, `risk:view`, `matter:edit`, `matter:restricted:access`, `matter:restriction:lift`, `barrier:view`, `barrier:manage`, `task:edit`, `task:comment`, `enquiry:edit`, `enquiry:close`, `enquiry:anonymise`, `quote:view`, `contact:edit`, `record:merge`, `keydate:view`, `keydate:view_any_team`, `keydate:verify`, `register:view`, `register:create`, `register:edit`, `register:approve`, `register:configure`, `cdd:view`, `cdd:record`, `notification:view_own`, `notification:manage_own_preferences` |
| `finance` | `employee_role.finance` | Finance / Accounts / Credit Control | `employee:view_core`, `employee:payroll`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `document:upload`, `finance:view`, `finance:view_matter`, `finance:credit_control`, `money_on_account:view`, `money_on_account:request`, `money_on_account:record_receipt`, `task:edit`, `task:comment`, `register:view`, `register:create`, `register:edit`, `notification:view_own`, `notification:manage_own_preferences` |
| `fee_earner` | `employee_role.fee_earner` | Fee Earner | `employee:view_core`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `document:upload`, `document:edit`, `finance:view_matter`, `money_on_account:view`, `money_on_account:request`, `matter:create`, `matter:edit`, `task:edit`, `task:comment`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `contact:create`, `contact:edit`, `keydate:view`, `keydate:edit`, `keydate:resolve`, `register:view`, `register:create`, `register:edit`, `undertaking:manage`, `cdd:view`, `cdd:record`, `notification:view_own`, `notification:manage_own_preferences` |
| `supervisor` | `employee_role.supervisor` | Team Supervisor | `employee:view_core`, `employee:edit_core`, `employee:hr_restricted`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `document:upload`, `document:edit`, `document:delete`, `document:provision`, `finance:view_matter`, `money_on_account:view`, `money_on_account:request`, `matter:create`, `matter:edit`, `matter:reassign_ownership`, `task:claim_any`, `task:reassign_any`, `task:edit`, `task:comment`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `contact:create`, `contact:edit`, `keydate:view`, `keydate:edit`, `keydate:verify`, `keydate:resolve`, `keydate:waive`, `register:view`, `register:create`, `register:edit`, `register:approve`, `undertaking:manage`, `cdd:view`, `cdd:record`, `notification:view_own`, `notification:manage_own_preferences` |
| `legal_secretary` | `employee_role.support_staff` | Legal Secretary / PA / Support Staff | `employee:view_core`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `document:upload`, `document:edit`, `document:provision`, `money_on_account:view`, `money_on_account:request`, `matter:create`, `matter:edit`, `task:edit`, `task:comment`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `contact:create`, `contact:edit`, `keydate:view`, `keydate:edit`, `register:view`, `register:create`, `register:edit`, `cdd:view`, `cdd:record`, `notification:view_own`, `notification:manage_own_preferences` |
| `enquiries_coordinator` | `employee_role.enquiries_coordinator` | Enquiries Coordinator | `employee:view_core`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `matter:create`, `task:edit`, `task:comment`, `enquiry:intake_view`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `contact:create`, `contact:edit`, `notification:view_own`, `notification:manage_own_preferences` |
| `intake` | `employee_role.intake` | Intake / Call Handler | `employee:view_core`, `document_template:view`, `document:generate`, `document:view`, `document:download`, `task:edit`, `task:comment`, `enquiry:intake_view`, `enquiry:create`, `enquiry:edit`, `enquiry:assign`, `enquiry:close`, `enquiry:reopen`, `quote:view`, `quote:edit`, `contact:create`, `contact:edit`, `notification:view_own`, `notification:manage_own_preferences` |

---

## 3. Tenant RBAC Configuration (`rbac.*`)

Configured per tenant in `client-<slug>/config/base.json` and validated by `core/src/config-engine/index.ts` against `core/schemas/tenant-config.schema.json`:

- `rbac.roles`: Built-in roles (starting from `DEFAULT_RBAC_ROLES`) plus optional tenant-defined custom roles.
- `rbac.departmentGrants`: Maps tenant department IDs (e.g. `DEPT-HR`, `DEPT-FIN`, `DEPT-RISK`) to additional `PermissionKey[]`. Core ships `{}` (zero hardcoded department IDs in core code).
- `rbac.relationshipGrants`: Configurable relationship grant rules (`team_lead_of_any_team`, `team_lead_of_target_team`, `line_manager_of_target`, `supporting_target_fee_earner`).
- `rbac.identityMapping`: Configures `authorityMode` (`token_only | hybrid | store_only`), `entraGroupToRoleKey`, `entraAppRoleToRoleKey`, and `requireMfaForAdminPermissions` (always `true` in `live`; schema validation, `updateTenantRbacConfig`, and `previewRbacOverrides` reject `false` in `live`, and `resolvePermissions` ignores `false` in `live` as defence in depth; configurable only in non-live environments).
- `authentication.requireMfaForSignIn` (top-level deployed configuration only, **never** under `rbac.*` and never overridable at runtime — [ADR 0045](decisions/0045-mfa-required-for-sign-in.md)): Defaults to `true`. Schema validation rejects `false` when `environment` is `live` or omitted. When `true`, the OIDC callback refuses non-MFA sign-ins before `resolveOrProvisionEntraEmployee` (setting no session cookie, clearing the PKCE cookie, logging only `tenantId` and `correlationId`, and redirecting to `/login?authErrorCode=mfa_required`), and `getEntraSession()` rejects any session cookie lacking `mfaVerified === true`. All existing per-permission `requiresMfa` checks remain active as defence in depth.

### Deprecation of `documentGeneration.permissions.roleDefaults`
- `documentGeneration.permissions.roleDefaults` is **deprecated** (`ADR-0011`) and replaced by `rbac.roles`.
- If a tenant configuration still includes `documentGeneration.permissions.roleDefaults`, `collectConfigDeprecationWarnings` / `validateTenantConfigWithWarnings` emits a structured deprecation warning, and `resolvePermissions` reads `rbac.roles`.

---

## 4. Single Resolver & Precedence Order (`resolvePermissions`)

Implemented in `core/src/domain/rbac/resolver.ts` (and bridged for host entities in `src/domain/rbac.ts`).

### Precedence Order
1. **Role Grants:** Union of permissions from all of the user's authoritative role keys (`rbac.roles[roleKey].permissions`). Never uses `activeViewingRole`.
2. **Department Grants:** Union of permissions from `rbac.departmentGrants[user.departmentId]`.
3. **Relationship Grants:** Applicable rules from `rbac.relationshipGrants` (e.g., team lead or line manager of target).
4. **Per-Person Additive Grants:** `person.permissionOverrides.grant`.
5. **Per-Person Explicit Revocations (Highest Precedence):** `person.permissionOverrides.revoke` removes any permission granted by steps 1–4.

---

## 5. Unified Per-Person Overrides (`Person.permissionOverrides`)

- Stored on `Person.permissionOverrides?: { grant: PermissionKey[]; revoke: PermissionKey[]; reason?: string; updatedByUserId?: string; updatedAt?: string }`.
- Validated by `validateUserOverrideOrRoleMutation`:
  1. Actor must hold `rbac:manage_user_overrides` with `mfaVerified: true`.
  2. Self-modification (`actorUserId === targetPersonId`) is always rejected (`SELF_MODIFICATION_FORBIDDEN`).
  3. Actor cannot grant an unheld direct `addedPermissions` override, and cannot assign a role containing permissions they do not hold unless the MFA-verified actor holds **both** `rbac:manage_user_overrides` and `rbac:manage_config` (allowing an administrator who lacks `undertaking:manage` to assign a configured fee-earner role such as `fee_earner` to another employee without gaining that permission themselves; `jobOnly` permissions remain unconditionally blocked via `PRIVILEGE_ESCALATION_FORBIDDEN`).
- Legacy `Person.employeePermissions` (replacement) and `Person.documentPermissions` (additive) are migrated losslessly via `migrateLegacyPersonOverrides`.

### 5.4 Employee Identity Binding & Sign-In Email Linking (`S0-30`, `B13`)

1. **Employee & Leaver Email Save Protection (`savePersonRecord` / `savePersonAction`):**
   - Any change to final active email addresses (`person.emails` or `person.employment.systems.firmWorkEmail` after employment construction and `syncPersonWorkContactFlags`, compared after trimming and lower-casing active entries against the stored record) on a record that is, was, or will be an employee or leaver requires `employee:edit_core` (`FORBIDDEN` when missing).
   - `mfaVerified === true` (`MFA_REQUIRED` when missing) is required **only when a sign-in address is added or changed to a new value** (including creating a new employee, promoting an existing contact with or without emails where a firm email is synthesised, changing `firmWorkEmail` to a new value, or creating an employee from PMS via `createRecordFromPms`). Removing or deactivating an address (such as marking a leaver, removing a secondary address, or clearing `firmWorkEmail`) requires `employee:edit_core` and is audited, without requiring MFA. Reordering emails or editing labels does not require MFA or `employee:edit_core`.
   - Allowed changes (both additions and removals) write a dedicated `Employee sign-in email` audit entry and preserve any existing `entraObjectId` binding.
2. **Sign-In Email Linking (`resolvePersonForEntraClaims` / `resolveOrProvisionEntraEmployee`):**
   - First-time email linking is controlled by `rbac.identityMapping.emailLinking.enabled` (default `true`) and `rbac.identityMapping.emailLinking.domains` (default `[]`, which uses `branding.primaryDomain` only).
   - Prefers `preferred_username` / `upn` over `email`; `email` is used only when the token marks it verified (`xms_edov === true`) and its domain is in the tenant's linking domains.
   - Never email-links an employee whose resolved roles or permissions include any permission with `requiresMfa: true` or `sensitivity: 'critical'` (`isPrivilegedPersonForEmailLinking`), or when multiple unbound employees share the address. In both refusal cases, `resolveOrProvisionEntraEmployee` does **not** provision a duplicate employee, writes an `entra-link` refusal audit entry (`Entra ID Email Link Refused` or `Entra ID Email Link Ambiguous` with person ID(s) and a validated `correlationId` matching `^[A-Za-z0-9._:-]{1,128}$` via `resolveRequestCorrelationId` only), and denies sign-in with `"Your account needs to be linked by an administrator."`. Privileged employees must be bound by `oid` via `updatePersonPermissionOverrides` (**Admin → RBAC & Entra ID**) or `seed:demo --entra-map`.
   - First-time email links write an audit entry with `action: 'entra-link'` and field `Entra ID Email Link`, and log only `personId`, `correlationId`, and `tenantId` (never the email address or `oid`).

---

## 6. "Viewing As" (`activeViewingRole`) Isolation

- Switching `"Viewing as"` only changes Home page layout and left-rail focus (`resolveActiveViewingRole` / `getLeftRailVisibility`).
- Non-admin users may switch `"Viewing as"` only between their own authoritative assigned roles (`userRoles`). Users holding the built-in `admin` role (`canPreviewAnyHomeRole(userRoles)`) may select any configured Home role (`homePagesConfig.roles`) to preview its layout.
- Preview is strictly presentation-only: it never mutates `Person.roles`, never affects `resolvePermissions`, and can never reveal `finance`, `risk`, or `admin` navigation items or widen data access if the user's authoritative `PermissionSet` lacks `finance:view`, `risk:view`, or `admin:access`. Every API endpoint and server action enforces its own permission check.

---

## 7. Information Barriers, Staff Matters & Linked-Record Access (`canAccessMatter`)

- **Required `ViewerBarrierContext` (`R884`):** `canAccessMatter(resolvedOrInput, matter, barrierContext)` and all 5 downstream visibility helpers require a branded `ViewerBarrierContext` hydrated via `TenantInformationBarrierRepository.listBarrierContextForTargets` (or explicit candidate/recipient contexts). `NO_BARRIERS_SYSTEM_CONTEXT` is restricted by AST guard (`noBarriersSystemContextGuard.test.ts`) strictly to the 3 approved non-user system call sites.
- **Step 1 — Active information barriers (`S1-D12`, Decisions 7–9, precedence over `matter:restricted:access`):**
  - Any explicit `deny` principal across any overlapping active barrier blocks the actor unconditionally (including `risk_compliance`, `managing_partner`, and `matter:restricted:access` holders); mutating actors cannot self-deny (`Decision 8`).
  - Every active barrier targeting the matter must explicitly allow the actor (`allow` intersected across overlapping barriers). Active barriers never defer to `matter:restricted:access` or `admin`, and `barrier:view` / `barrier:manage` belong exclusively to `risk_compliance` and `managing_partner` (never `admin`, `Decision 7`). When a non-denied `risk_compliance` or `managing_partner` viewer is outside a barrier's allow-list, `/barriers` displays barrier metadata with protected target titles masked as `"Restricted target — outside your allow-list"` (`Decision 8`).
- **Step 2 — HR staff matters & explicit allow-lists (`ADR 0014`, `R885`, `R886`, `R899`):**
  - When an active firm employee is a client on a matter (`isStaffMatter: true`), `computeStaffMatterStatus` populates `restrictedAccessUserIds` with canonical named participants (`MATTER_NAMED_PARTICIPANT_FIELDS`: `responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `teamMemberIds` — excluding `relationshipPartnerId`, `R899` / Decision 17).
  - Across every TypeScript wrapper and PostgreSQL repository (`core/src/tenancy/visibilitySql.ts`), whenever `restrictedAccessUserIds` is non-empty on a staff or allow-list-restricted matter, `canAccessMatter` treats `restrictedAccessUserIds` as **decisive** for non-oversight users (`Rule A`, `R886`), falling back to canonical named participants only when `restrictedAccessUserIds` is empty. Holders of `matter:restricted:access` retain oversight access to unbarriered HR staff matters (`ADR 0014`). Runtime `canAccessMatter` never triggers a restriction from `hasEthicalWall` alone (`R885`; migration `0031` converts legacy walls into active `information_barriers` rows).
- Generated documents, SharePoint folder permission compilation (`ADR 0019 §5`, omitting oversight groups while an information barrier is active per Decision 10), search (`searchRepository.ts`, `R891`), outbox drains (`#24`), audit logs (`#25` / `#36`), PMS links (`#37` masked line), and linked records (enquiries, quotes, tasks, key dates, register records) enforce the same unified rules.

---

## 8. Default Relationship Grants (`DEFAULT_RBAC_RELATIONSHIP_GRANTS`)

In addition to role-based grants, the RBAC engine evaluates relationship rules (`relationshipGrants`) when resolving permissions:

| Relationship Key | Default Granted Permissions | Description |
|---|---|---|
| `is_team_lead_of_any_team` | `employee:view_core`, `employee:edit_core`, `task:claim_any`, `enquiry:assign`, `enquiry:reopen`, `keydate:view`, `keydate:edit`, `keydate:verify`, `keydate:resolve`, `keydate:waive` | Team leads and line managers can view and edit core employment records, claim unassigned tasks, assign/reopen enquiries, and verify/manage key dates. Does **not** grant `matter:reassign_ownership` (which is restricted to `supervisor`, `partner`, `managing_partner`, and `admin`). |
| `is_line_manager_of_target` | `employee:view_core`, `employee:edit_core` | Line managers and supervising partners can view and edit core employment records. |

---

## 9. Enforcing permissions in actions and routes (`src/server/authorize.ts` & `src/server/actionPermissions.ts`)

Per [ADR-0025](./decisions/0025-permission-enforcement-pattern.md), every server action in `src/app/actions.ts` and every HTTP method exported from `src/app/api/**/route.ts` goes through the central wrappers in `src/server/authorize.ts` and has a declarative policy in `src/server/actionPermissions.ts`:

- **Policy Registry (`src/server/actionPermissions.ts`):**
  - `ACTION_PERMISSIONS`: maps each of the `160` exported server actions in `src/app/actions.ts` (including `listInformationBarriersAction`, `getInformationBarrierDetailAction`, `createInformationBarrierAction`, `updateInformationBarrierAction`, and `liftInformationBarrierAction`) to `{ kind: 'permission', key, enforcedBy: 'action' | 'service' }`, `{ kind: 'authenticated', reason }`, or `{ kind: 'gap', slice }`.
  - `ROUTE_PERMISSIONS`: maps each `<METHOD> /api/...` route handler to `{ kind: 'permission', key, enforcedBy: 'action' | 'service' }`, `{ kind: 'public', reason }`, or `{ kind: 'gap', slice }`.
  - `JOB_PERMISSIONS`: maps each registered CLI background job (`provision`, `migrate`, `seed-demo`, `key-date-reminders`, `usage-retention-purge`, `enquiry-retention-anonymise`, `register-reminders`, `outbox-drain`, `notification-digests`, `quote-expiry`) to `{ kind: 'job', permission, jobOnly: true, enforcedBy: 'job', timeoutMs }`.
  - `MAX_KNOWN_GAPS`: locks the maximum count of `gap` entries so new actions cannot ship without a permission policy and the baseline gap count can only decrease as Stage 0 slices S0-03 to S0-07 and S0-10 close them.
- **Action, Route & Job Wrappers (`src/server/authorize.ts`):**
  - `guardedAction(name, fn)` authenticates the actor from the verified Entra ID session, resolves `TenantContext` via `resolveCurrentTenantContext`, resolves the actor's `ResolvedPermissionSet` with the session's real `mfaVerified` state and token roles, and runs `fn` inside `runWithActiveActorSession`.
  - When a policy has `enforcedBy: 'action'`, `guardedAction` enforces the required permission via `@platform/core` `requirePermission` (including MFA gates where `requiresMfa: true`), logs any denial with `correlationId`, `tenantId`, `action`, and `code` (never personal data), and returns `ActionDenied` (`{ ok: false, denied: true, code, message, error }` in `src/domain/actionResult.ts`) without calling `fn`.
  - `guardedRoute(name, handler)` wraps route handlers and passes Next.js route context (`params`) through to the handler.
  - `guardedJob(jobKey, tenantTarget, fn, options)` (confined strictly to `scripts/run-job.ts` and `src/server/authorize.ts`, ADR-0030 §3) verifies the tenant is registered and `enabled === true` in `TenantRegistry` (`TENANCY_UNREGISTERED_JOB_TENANT`), mints a job `TenantContext` (`actorId`/`actorSub: 'system:' + jobKey`, `actorRoles: []`, `jobPermissions: [policy.permission]`), enforces the `jobOnly: true` permission, applies a per-tenant deadline (`120s` default), and emits PII-free telemetry (`job.tenant.started`, `job.tenant.succeeded`, `job.tenant.failed`).
  - `authorizeResource(permissions, resource)` wraps `@platform/core` `canAccessMatter` for second-gate record-level access checks in services.
- **Static Guard Test (`src/server/__tests__/actionPermissionGuard.test.ts`):**
  - Scans `src/app/actions.ts` and `src/app/api/**/route.ts` on every test run and fails if any export is missing from `ACTION_PERMISSIONS` / `ROUTE_PERMISSIONS`, does not call `guardedAction` / `guardedRoute` with its own name, references an unregistered permission key, omits a reason on an `authenticated` or `public` entry, or exceeds `MAX_KNOWN_GAPS`.


