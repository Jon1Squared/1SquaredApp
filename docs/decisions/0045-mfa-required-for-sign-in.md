# ADR 0045: Require Multi-Factor Authentication (MFA) on Every Sign-In (`R1014`)

- **Date:** 2026-12-28
- **Status:** Accepted (owner approved, 28 December 2026)
- **Roadmap:** Stage 1 exit fixes, round 4 (`R1014`)
- **Builds on:** [ADR 0011](./0011-configuration-driven-role-mapping-and-grants.md) (`rbac.identityMapping`), [ADR 0025](./0025-central-action-and-route-guards.md) (`guardedAction` / `guardedRoute`), [ADR 0026](./0026-separate-demo-tenant.md) (demo tenant configuration)

---

## 1. Context

On 28 December 2026, following the Stage 1 owner live checklist, the owner decided that **every user must sign in with multi-factor authentication (MFA)**. There must be no way to sign in and use 1Squared without MFA.

Previously, `/api/auth/callback/microsoft-entra-id` created an HMAC-signed session cookie (`onesquared_entra_session`) whether or not the verified Microsoft Entra ID token carried MFA (`mfaVerified === true`). MFA was enforced later only for actions and permissions marked `requiresMfa: true` (such as Administration, RBAC configuration, payroll, sensitive HR, and information barrier mutations). As a result, a user without MFA could still sign in, trigger employee linking or zero-privilege provisioning, and browse non-MFA workspaces.

## 2. Decision

1. **Introduce deployed-only setting `authentication.requireMfaForSignIn` (boolean, default `true`).**
   - Placed under a dedicated top-level `authentication` section rather than under `rbac.*`, because stored database RBAC overrides can modify `rbac.*` at runtime (`updateTenantRbacConfig`).
   - `authentication` is owned exclusively by deployed tenant configuration files (`base.json` and `config/environments/<env>.json`) and is never editable or overridable in the Admin UI or database.
   - Schema validation (`TenantConfigurationSchema`, `loadAndValidateTenantConfig`, and `core/schemas/tenant-config.schema.json`) rejects `authentication.requireMfaForSignIn: false` whenever `environment` is `"live"` or omitted/missing (mirroring the `requireMfaForAdminPermissions` rule in `live`).
   - Helper `isSignInMfaRequiredForConfig(config)` returns `true` whenever `config?.environment` is missing or `"live"`, otherwise `config.authentication?.requireMfaForSignIn !== false`.

2. **Enforce the policy in two places (fail closed):**
   - **OIDC Callback (`src/app/api/auth/callback/microsoft-entra-id/route.ts`):** After cryptographic ID-token verification and correlation ID resolution, and **before** `resolveOrProvisionEntraEmployee`, check `isEntraMfaVerified(rawClaims, ...)`. When `isSignInMfaRequired()` is `true` and MFA is not verified:
     - set **no** `onesquared_entra_session` cookie;
     - delete the `onesquared_entra_pkce` cookie;
     - write **no** employee record and **no** Entra ID link row;
     - log `{ event: 'ENTRA_SIGN_IN_MFA_REQUIRED_REFUSED', tenantId, correlationId }` only (zero personal data: no name, email, or object ID);
     - redirect to `/login?authErrorCode=mfa_required` using a fixed error code mapped in `src/domain/authErrors.ts` to the plain-English message: *"Your firm requires multi-factor authentication. Set it up on your Microsoft account, then sign in again. If you need help, contact your system administrator."*
   - **Session reader (`getEntraSession()` in `src/server/entraAuth.ts`):** When `isSignInMfaRequired()` is `true`, any session whose `mfaVerified !== true` is treated as no session (`null`). Every page, server action, and API route reads the session via `getEntraSession()`, so any pre-existing non-MFA session cookie stops working immediately on deployment.

3. **Keep every existing `requiresMfa` permission check.**
   - Per-permission `requiresMfa` checks in `@platform/core` and host services remain unchanged as defence in depth.

4. **Sign-out and unattended jobs remain unaffected.**
   - `POST /api/auth/logout` clears cookies regardless of session MFA state.
   - Unattended Container Apps jobs (`guardedJob`) authenticate via workload/system context, not user session cookies.

## 3. Invented Test Client Configuration (`test` and `demo`)

In `client-not-a-law-firm/config/base.json`, `authentication.requireMfaForSignIn` is omitted so it defaults to **`true`**.

- `client-not-a-law-firm/config/environments/demo.json`: explicitly sets `"authentication": { "requireMfaForSignIn": true }` so the demo requires MFA on every sign-in (enabled on 28 December 2026 after the owner confirmed all 8 mapped demo accounts show **Enforced** in Microsoft Entra ID and were signed in to with MFA).
- `client-not-a-law-firm/config/environments/test.json`: remains the only non-live override setting `"authentication": { "requireMfaForSignIn": false }`, keeping existing unit, integration, and Playwright role-journey tests that mint non-MFA fixture sessions for non-admin roles passing cleanly.

## 4. Lockout Risk & Mandatory Rollout Order

If `authentication.requireMfaForSignIn` is enabled before Microsoft Entra ID challenges users for MFA, users whose accounts do not yet have MFA registered (or are not covered by compulsory MFA enforcement) will be unable to sign in to 1Squared.

**Ways to enforce MFA in Microsoft Entra ID:**
- **Conditional Access:** requires **Microsoft Entra ID P1** or higher. This is the usual route for a client firm licensed for it.
- **Per-user MFA (`Enabled`, then `Enforced`):** the owner's chosen method for the demo directory, which is on **Microsoft Entra ID Free**. It is configured account by account, so any new account added later must be enabled and enforced by hand. The owner tested per-user MFA with Bethan Rees's account (`P-000003`) on 28 December 2026 and was prompted for MFA at both sign-ins.
- **Security defaults:** not sufficient on their own, because they do not prompt every user at every sign-in. They remain turned on in the demo directory.

**Mandatory rollout sequence for every environment (including demo):**
1. Enable compulsory MFA enforcement in Microsoft Entra ID first (Conditional Access on Entra ID P1+, or per-user MFA set to **Enabled** then **Enforced** on Entra ID Free; security defaults alone are not enough). Ensure optional claim `amr` is emitted on ID tokens.
2. Verify sign-in in a new private browser window, confirming users are prompted for MFA and receive an MFA-verified session. For the **demo environment**, check **all 8 mapped accounts** (`P-000001`, `P-000002`, `P-000003`, `P-000004`, `P-000009`, `P-000010`, `P-000038`, `P-000042`): confirm each shows **Enforced** in Microsoft Entra ID and is prompted for MFA in a new private browser window. An account that is missed cannot use the demo once the setting is on.
3. Confirm an emergency break-glass account procedure exists in Microsoft Entra ID (outside 1Squared) in case MFA policy changes lock administrators out.
4. Remove `"requireMfaForSignIn": false` (or explicitly set `"requireMfaForSignIn": true`) in the environment's deployed configuration file and redeploy.
5. Verify that a session lacking `mfaVerified` is refused immediately and redirects to `/login?authErrorCode=mfa_required`.

## 5. Documented Entra ID Request Parameter Option (Not Implemented)

Microsoft Entra ID documents the standard OpenID Connect `claims` request parameter (for requesting an Authentication Context Class Reference, `acrs`, tied to a Conditional Access policy) on the `/authorize` endpoint — see Microsoft Learn: [Configure Authentication Context with Conditional Access](https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-conditional-access-cloud-apps#authentication-context) and [OpenID Connect on the Microsoft identity platform (`claims` parameter)](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc#send-the-sign-in-request).

This ADR intentionally **does not** add a `claims` or `prompt` query parameter in code: enforcing MFA in Microsoft Entra ID (via Conditional Access on Entra ID P1+ plans, or per-user MFA on Entra ID Free) requires no custom `/authorize` parameter. Note that Conditional Access itself requires Microsoft Entra ID P1 or higher. If a firm later requests step-up prompting for a specific Conditional Access authentication context, that should be evaluated as a separate opt-in configuration option.

## 6. Consequences

- **Positive:** Eliminates non-MFA sign-ins, non-MFA employee provisioning/linking, and stale non-MFA session cookies across all live deployments and any non-live environment where the setting is enabled.
- **Negative / Risk:** Turning the flag on before Entra ID enforces MFA locks users out of 1Squared. Mitigated by defaulting `base.json` to `true`, refusing `false` in `live` or omitted environments, and documenting the rollout order in `docs/runbooks/demo-deployment.md`.
- **Migrations / Rollback:** Zero database schema changes. For non-live environments only, rolling back means setting `authentication.requireMfaForSignIn: false` and redeploying. In `live`, rollback is not permitted by policy; resolve Entra MFA enrolment instead.
