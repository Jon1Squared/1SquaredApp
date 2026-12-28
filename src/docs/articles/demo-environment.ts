import type { DocArticle } from '../registry';

export const demoEnvironmentArticle: DocArticle = {
  slug: 'demo-environment',
  title: 'Demo environment',
  section: 'architecture-security',
  summary:
    'How the standalone Not A Law Firm LLP demo environment is configured, how persona switching and sample document seeding work, and how the demo dataset is seeded and reset.',
  updated: '2026-12-28',
  body: `
The **Demo environment** (\`environment: "demo"\`) provides a standalone, isolated deployment of **Not A Law Firm LLP** (\`tenantId: "not-a-law-firm"\`) for product walkthroughs and role demonstrations without putting any demo logic, fallback strings, or auto-seeding into live client deployments (ADR 0026, ADR 0028).

## 1. Configuration-driven demo mode (never live)

In accordance with Platform Architecture Standard Rule 6, the exact same production build (\`NODE_ENV=production\`) runs in every environment. Demo features are governed exclusively by tenant configuration via \`isNonLiveDemoEnvironment()\`:

- **Allowed environments**: \`dev\`, \`test\`, \`training\`, and \`demo\` when \`featureFlags.enableDemoMode\` is \`true\` (enabled in \`client-not-a-law-firm/config/environments/demo.json\` and \`dev.json\`).
- **Never allowed in \`live\`**: The core configuration validator rejects \`featureFlags.enableDemoMode: true\` when \`environment === "live"\`, and \`isNonLiveDemoEnvironment()\` always returns \`false\` for \`live\` regardless of the build mode.
- **No runtime JSON store or auto-seeding in product code**: All runtime persistence runs exclusively against the tenant's PostgreSQL database (\`core/src/tenancy/\`, \`S0-20\`). The pure in-memory seed builders in \`src/seed/seedStoreBuilder.ts\` (\`createSeedStore\`, \`createCleanDeploymentStore\`, \`repairOrphanTaxonomyIds\`) are never imported by runtime application routes or UI components (enforced by ESLint \`no-restricted-imports\` in \`eslint.config.mjs\` and \`core/tests/no-runtime-json-store.test.ts\`). A fresh tenant database starts empty until an administrator or operator explicitly runs \`npm run seed:demo\` or **Administration → Demo data** (**Load demo dataset**).

## 2. Persona switching

When \`isNonLiveDemoEnvironment()\` is \`true\` (as configured in \`client-not-a-law-firm/config/environments/demo.json\` and \`dev.json\`):

- The account menu displays the **Demo persona switcher**, listing seeded demo employees (\`demo: true\`) across the eight built-in Home roles (Fee Earner, Partner, Legal Secretary, Enquiries Coordinator, Finance, Risk & Compliance, Managing Partner, and Admin).
- **Least-privilege switching guard**: A signed-in user may only switch to a demo persona whose effective permissions are a subset of the signed-in user’s own permissions, and who does not hold access to any restricted or staff matter (\`restrictedAccessUserIds\`) that the signed-in user cannot access. Because System Administrators do not hold information barrier permissions, the System Administrator demo user cannot switch to **Rita Risk** or **Martha Managing-Partner**; to try those two personas, sign in as **Bethan Rees** (for Rita Risk) or **Gethin Lloyd** (for Martha Managing-Partner).
- When \`featureFlags.enableDemoMode\` is \`false\` (or in \`live\`), the persona switcher is hidden and \`switchActiveUser\` returns \`ActionDenied\`.

## 3. Seeding and resetting the demo dataset

Demo data enters a non-live tenant PostgreSQL database through two controlled paths only:

1. **CLI and Container Apps seed job (\`npm run seed:demo\` / \`caj-seed-demo-<env>\`)**:
   - Builds fresh relative dates anchored to the current UTC date via \`createSeedStore(new Date(), { includeSyntheticEntraOids: false })\` in \`src/seed/seedStoreBuilder.ts\` (while \`--write-snapshot\` regenerates the committed \`data/seed-not-a-law-firm.json\` snapshot used by deterministic unit and e2e tests).
   - Requires \`PLATFORM_TENANT_PACKAGE_DIR\` and \`PLATFORM_ENVIRONMENT\`, refuses to run when the environment is \`live\` or \`isNonLiveDemoEnvironment()\` is \`false\`, and refuses when \`tenantConfig.tenantId\` differs from the snapshot’s \`firmId\`.
   - Checks \`TenantPartyRepository.countAllTenantPartyRows(ctx)\` and \`TenantCatalogueRepository.getFirmProfile(ctx)\` and refuses to overwrite a non-empty tenant database unless \`--force\` or \`SEED_DEMO_FORCE=true\` is passed.
   - Accepts \`--entra-map <path>\` locally (an uncommitted JSON mapping of seed person IDs to demo Microsoft Entra ID user Object IDs, matching \`/data/entra-map*.json\` or \`*.entra-map.json\`) or \`DEMO_ENTRA_MAP_JSON\` in Azure Container Apps (populated from the \`demo-entra-map\` Key Vault secret on \`caj-seed-demo-demo\`, gated by \`enableSeedDemoJob\` and forbidden in \`live\`) and sets \`entraObjectId\` **only** on the mapped personas (\`P-000001\`, \`P-000002\`, \`P-000003\`, \`P-000004\`, \`P-000009\`, \`P-000010\`, \`P-000038\`, \`P-000042\`; note that \`P-000051\` \`Adam Admin\` is an in-app synthetic demo-switcher record with \`demo: true\` and \`showsWorkOfId: 'P-000004'\` and is never bound to an Entra user) so real Entra sign-ins land on the corresponding seeded roles. Privileged personas (any employee whose resolved roles or permissions include a critical or MFA-gated permission, such as Admin, Managing Partner, Partner, or Risk & Compliance) **never link automatically by email** (\`S0-30\`), so they must be bound via \`--entra-map\` / \`DEMO_ENTRA_MAP_JSON\` or explicitly by an administrator in **Admin → Users** (**Admin → RBAC & Entra ID**). Demo user accounts in Microsoft Entra ID must **never** hold any Microsoft Entra directory administrator role (\`R484\`); the demo Entra App Registration configures the \`amr\` (*Authentication Methods References*) optional claim on \`idToken\` and \`accessToken\`, and \`client-not-a-law-firm/config/environments/demo.json\` sets \`authentication.requireMfaForSignIn: true\` so every demo sign-in requires MFA (\`mfaVerified === true\`, ADR 0045). Because the demo directory is on Microsoft Entra ID Free (where security defaults alone do not prompt every user at every sign-in), per-user MFA is set to **Enforced** on all 8 mapped demo accounts (new accounts must be added by hand).
   - Imports all modules (\`parties\`, \`matters\`, \`intake\`, \`quotes\`, \`tasks\`, \`hr\`, \`catalogues\`, \`pms\`, \`documents\`, \`document-store\`, \`key-dates\`, and \`audit\`) into the tenant's PostgreSQL database via \`importFirmStoreModulesToPostgres\` (\`src/server/storePostgresImport.ts\`).
   - Logs only record counts, \`tenantId\`, and \`environment\`—never personal, client, email, or Entra Object ID details—and prints a structured warning when run without an Entra map (or whenever privileged personas remain unbound) stating how many privileged personas remain unbound without naming any email addresses.
2. **In-app data reset (\`resetDemoDataAction\`)**:
   - Available under **Administration → Demo data** (\`/admin/demo-data\`, **Load demo dataset**) only when \`isDataResetAllowedEnvironment()\` is \`true\` (non-live environment with \`featureFlags.enableDemoMode: true\`).
   - Requires the \`admin:data_reset\` permission (\`admin\` role only) with verified multi-factor authentication (\`mfaVerified === true\`).
   - Calls \`resetAllDemoData\`, which—after enforcing a defence-in-depth live guard (\`DEMO_DATA_LIVE_FORBIDDEN\` inside \`resetAllDemoData\`, \`clearAllDataToCleanDeployment\`, and \`importFirmStoreModulesToPostgres\`, \`R598\`)—builds the seeded dataset in memory with fresh relative dates (\`includeSyntheticEntraOids: false\` outside \`PLATFORM_ENVIRONMENT === 'test'\`), preserves \`entraObjectId\` bindings only when the pre-reset database was itself a seeded deployment (\`!prevFirmProfile?.isCleanDeployment\`) and both the person ID and primary email match the seeded persona (so \`--entra-map\` bindings survive a reset without binding a user provisioned after **Clear all data** to a seeded persona), clears and re-imports all per-tenant modules under the signed-in administrator's own verified tenant context, and writes a \`data-reset\` entry in the firm audit log. Because the audit log is reloaded from the demo data, audit reference numbers (\`AU-…\`) restart from the demo sequence after every reset.

## 4. Outbound email, Microsoft Teams safeguards & document generation

In \`client-not-a-law-firm/config/environments/demo.json\`, outbound email delivery is currently paused (\`integrations.email.provider = "disabled"\`) while retaining the configured sender address (\`notifications@1squared.co.uk\`), Key Vault allow-list references, and Microsoft Graph settings so queued Client Care letters, Non-Engagement letters, and reminders remain in \`pending\` status with attached PDFs inside **Administration → Email Outbox** for live product demonstrations without external mailbox cutover. Microsoft Teams Activity Feed alerts (\`integrations.teams.provider = "graph"\`) remain enabled behind fail-closed non-live allow-lists, and document generation uses \`documentGeneration.pdfConverter = "container"\` with \`"builtin"\` fallback (enabled at deploy time when \`enablePdfConverterContainerApp=true\` and \`pdfConverterContainerImage\` are supplied):

- **Allow-list enforcement**: When outbound email is enabled, outbound email and Teams notifications are permitted only for \`@1squared.co.uk\` addresses and explicit entries in the tenant Key Vault secrets \`email-recipient-allowlist\` and \`teams-recipient-allowlist\` (\`kvnotalawfi2cdo3cw7vuafm\`).
- **Synthetic demo personas**: Notifications targeting seeded \`@notalawfirm.example\` demo accounts are blocked automatically before calling Microsoft Graph, recording \`status = 'dropped_allowlist'\` and a zero-PII audit entry without sending external traffic or disclosing content in telemetry.
`.trim(),
};
