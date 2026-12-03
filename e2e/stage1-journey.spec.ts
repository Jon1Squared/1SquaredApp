import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_TEST_AUTH_SECRET } from '../playwright.config';
import { TenantChasingRepository } from '../core/src/tenancy/chasingRepository';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantInformationBarrierRepository } from '../core/src/tenancy/informationBarrierRepository';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantMoneyOnAccountRepository } from '../core/src/tenancy/moneyOnAccountRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import { TenantTaskWorkflowRepository } from '../core/src/tenancy/taskWorkflowRepository';
import type { Matter, Task } from '../src/domain/types';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< >>\n%%EOF\n',
  'latin1',
);

function attachPageErrorCollector(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => {
    errors.push(err.message);
  });
  return errors;
}

function findActor(stateKey: string) {
  const actor = ROLE_SEED_ACTORS.find((a) => a.stateKey === stateKey);
  if (!actor) {
    throw new Error(`Missing ROLE_SEED_ACTORS entry for ${stateKey}`);
  }
  return actor;
}

function buildSignedCookieForActor(
  actor: ReturnType<typeof findActor>,
  options: { readonly mfaVerified: boolean; readonly mappedRoles?: readonly string[] },
) {
  const nowMs = Date.now();
  const mappedRoles = options.mappedRoles ? [...options.mappedRoles] : [...actor.mappedRoles];
  const payload = {
    personId: actor.personId,
    tenantId: 'not-a-law-firm',
    oid: actor.oid,
    tid: '00000000-0000-4000-8000-000000000099',
    sub: actor.personId,
    email: actor.email,
    displayName: actor.displayName,
    mappedRoles,
    entraRoles: [],
    entraGroups: [],
    mfaVerified: options.mfaVerified,
    amr: options.mfaVerified ? ['pwd', 'mfa'] : ['pwd'],
    authenticatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 8 * 60 * 60 * 1000).toISOString(),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', E2E_TEST_AUTH_SECRET)
    .update(encoded)
    .digest('base64url');
  return {
    name: 'onesquared_entra_session',
    value: `${encoded}.${sig}`,
    domain: 'localhost',
    path: '/',
    expires: Math.floor((nowMs + 8 * 60 * 60 * 1000) / 1000),
    httpOnly: true,
    secure: false,
    sameSite: 'Lax' as const,
  };
}

function buildAdminTenantContext() {
  process.env.PLATFORM_HOSTING_MODE ??= 'multi_tenant';
  process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
  process.env.PLATFORM_ENVIRONMENT ??= 'test';
  process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
  process.env.PLATFORM_POSTGRES_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_MIGRATE_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';
  process.env.PLATFORM_POSTGRES_MIGRATE_PASSWORD ??= 'onesquared_local_migrate';
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000004',
      tenantId: 'not-a-law-firm',
      email: 'huw.pritchard@notalawfirm.example',
      name: 'Huw Pritchard',
      roles: ['admin', 'partner'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `e2e-s111-${Date.now()}`,
  });
}

function runCommunicationChaseJobAt(simulatedNow: Date) {
  const tsxCli = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const raw = execFileSync(
    process.execPath,
    [
      tsxCli,
      '--conditions',
      'react-server',
      'e2e/run-chase-job-hook.ts',
      '--now',
      simulatedNow.toISOString(),
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        PLATFORM_HOSTING_MODE: process.env.PLATFORM_HOSTING_MODE || 'multi_tenant',
        PLATFORM_TENANT_PACKAGE_DIR: 'client-not-a-law-firm',
        PLATFORM_ENVIRONMENT: 'test',
        PLATFORM_POSTGRES_HOST: process.env.PLATFORM_POSTGRES_HOST || '127.0.0.1',
        PLATFORM_POSTGRES_PORT: process.env.PLATFORM_POSTGRES_PORT || '5432',
        PLATFORM_POSTGRES_MIGRATE_PORT:
          process.env.PLATFORM_POSTGRES_MIGRATE_PORT || '5432',
        PLATFORM_POSTGRES_RUNTIME_PASSWORD:
          process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD || 'onesquared_local_runtime',
        PLATFORM_POSTGRES_MIGRATE_PASSWORD:
          process.env.PLATFORM_POSTGRES_MIGRATE_PASSWORD || 'onesquared_local_migrate',
      },
    },
  );
  const marker = '__CHASE_HOOK_RESULT__:';
  const resultLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith(marker));
  expect(resultLine, `Expected ${marker} line from chase job hook, got:\n${raw}`).toBeTruthy();
  return JSON.parse(resultLine!.slice(marker.length)) as {
    outcome: string;
    jobRun?: { status?: string };
    result?: { summary?: { emailsQueuedCount?: number; autoStoppedCount?: number } };
  };
}

async function inspectOutboxEmailAndPdf(
  page: Page,
  recipientEmail: string,
  templateKey: string,
  expectedTextInBody?: readonly string[],
): Promise<string> {
  await page.goto('/admin/email-outbox');
  await expect(page.getByTestId('admin-email-outbox-panel')).toBeVisible({ timeout: 15_000 });
  const table = page.getByTestId('outbox-messages-table');
  await expect(table).toContainText(recipientEmail, { timeout: 15_000 });

  const matchingRow = page
    .locator('tr', { hasText: recipientEmail })
    .filter({ hasText: templateKey })
    .first();
  await expect(matchingRow).toHaveCount(1, { timeout: 15_000 });
  await matchingRow.locator('[data-testid^="inspect-outbox-btn-"]').click();

  const detail = page.getByTestId('outbox-message-detail');
  await expect(detail).toBeVisible({ timeout: 15_000 });
  await expect(detail).toContainText(recipientEmail);
  await expect(detail).toContainText(templateKey);

  const textBody = (await page.getByTestId('outbox-message-text-body').textContent()) ?? '';
  for (const snippet of expectedTextInBody ?? []) {
    expect(textBody).toContain(snippet);
  }

  const attLink = page.getByTestId('outbox-attachment-link-0');
  await expect(attLink).toBeVisible({ timeout: 10_000 });
  const attHref = await attLink.getAttribute('href');
  expect(attHref).toBeTruthy();
  const attResponse = await page.request.get(attHref!);
  expect(attResponse.status()).toBe(200);
  const pdfBytes = Buffer.from(await attResponse.body());
  expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  return textBody;
}

test.describe.serial('S1-11: Stage 1 full UI journeys', () => {
  test('1. Stage 1 end-to-end journey: enquiry to funded, engaged, open matter behind a conflict-decision barrier', async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const suffix = `${Date.now().toString(36)}-${Math.floor(Math.random() * 10_000)}`;
    const matterToken = `k9${crypto.randomBytes(5).toString('hex')}`;
    const uniqueEmail = `stage1.s111.${suffix}@example.test`;
    const orgName = `Penllergaer Harbour Engineering Ltd ${suffix}`;
    const matterTitle = `Freehold conveyance ${matterToken}`;
    const barrierName = `Residential Property Screen ${suffix}`;

    let enquiryId = '';
    let quoteId = '';
    let clientId = '';
    let matterId = '';
    let matterNumber = '';
    let moaPaymentRef = '';

    // -----------------------------------------------------------------------
    // 1. Enquiries Coordinator creates a fresh organisation enquiry & routes it
    // -----------------------------------------------------------------------
    const coordContext = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const coordPage = await coordContext.newPage();
    const coordErrors = attachPageErrorCollector(coordPage);
    try {
      await coordPage.goto('/enquiries/new');
      await expect(coordPage.locator('#enq-first-name')).toBeVisible({ timeout: 15_000 });
      await coordPage.locator('#enq-first-name').fill('Carys');
      await coordPage.locator('#enq-last-name').fill(`Pritchard${suffix}`);
      await coordPage.locator('#enq-behalf').fill(orgName);
      await coordPage.locator('#enq-phone').fill('01792 555019');
      await coordPage.locator('#enq-email').fill(uniqueEmail);
      await coordPage
        .locator('#enq-practice-area')
        .selectOption('work_type.real_estate_and_property');
      await coordPage
        .locator('#enq-subcat')
        .selectOption('work_type.real_estate_and_property_residential_conveyancing');
      await coordPage.locator('#enq-summary').fill(matterTitle);
      await coordPage
        .locator('#enq-notes')
        .fill('Invented organisation enquiry for Stage 1 end-to-end journey verification.');
      await coordPage.locator('#enq-privacy-notice').selectOption('yes');
      await coordPage.getByRole('button', { name: 'Send to Team' }).first().click();

      await expect(coordPage).toHaveURL(/\/enquiries\/(ENQ-\d+)$/, { timeout: 20_000 });
      enquiryId = coordPage.url().match(/\/enquiries\/(ENQ-\d+)$/)?.[1] ?? '';
      expect(enquiryId).toMatch(/^ENQ-\d+$/);
      expect(coordErrors).toEqual([]);
    } finally {
      await coordContext.close();
    }

    // -----------------------------------------------------------------------
    // 2. Fee Earner creates & sends Quote (Price Transparency + £500 POA),
    //    MFA Admin inspects Outbox PDF, chase job runs & accept stops chase
    // -----------------------------------------------------------------------
    const feQuoteContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feQuotePage = await feQuoteContext.newPage();
    const feQuoteErrors = attachPageErrorCollector(feQuotePage);
    try {
      await feQuotePage.goto(`/enquiries/${enquiryId}`);
      await expect(feQuotePage.getByRole('link', { name: 'Create quote' })).toBeVisible({
        timeout: 15_000,
      });
      await feQuotePage.getByRole('link', { name: 'Create quote' }).click();
      await expect(feQuotePage).toHaveURL(new RegExp(`/quotes/new\\?enquiryId=${enquiryId}`), {
        timeout: 15_000,
      });

      await expect(feQuotePage.locator('#qte-practice-area')).toHaveValue(
        'work_type.real_estate_and_property',
        { timeout: 10_000 },
      );
      await expect(feQuotePage.locator('#qte-work-type')).toHaveValue(
        'work_type.real_estate_and_property_residential_conveyancing',
        { timeout: 10_000 },
      );
      await expect(feQuotePage.getByTestId('quote-price-transparency-preview')).toContainText(
        'Residential conveyancing fees',
        { timeout: 10_000 },
      );

      await feQuotePage
        .locator('#qte-scope')
        .fill('Freehold residential purchase, title investigation, searches, and HM Land Registry registration.');
      await feQuotePage.locator('#qte-fee-amount').fill('2200');
      await feQuotePage.getByTestId('quote-poa-toggle').check();
      await feQuotePage.getByTestId('quote-poa-amount-input').fill('500');
      await feQuotePage.getByRole('button', { name: 'Save as draft' }).click();

      await expect(feQuotePage).toHaveURL(/\/quotes\/(QTE-\d{4}-\d+)$/, { timeout: 20_000 });
      quoteId = feQuotePage.url().match(/\/quotes\/(QTE-\d{4}-\d+)$/)?.[1] ?? '';
      expect(quoteId).toMatch(/^QTE-\d{4}-\d+$/);

      await feQuotePage.getByTestId('quote-send-email-open-btn').click();
      await expect(feQuotePage.getByTestId('quote-send-email-input')).toHaveValue(uniqueEmail);
      await feQuotePage.getByTestId('quote-send-email-submit-btn').click();
      await expect(feQuotePage.getByTestId('quote-outbox-queued-banner')).toBeVisible({
        timeout: 15_000,
      });
      await expect(feQuotePage.getByTestId('quote-chase-summary')).toContainText('Active', {
        timeout: 15_000,
      });
      expect(feQuoteErrors).toEqual([]);
    } finally {
      await feQuoteContext.close();
    }

    // Run Day-7 chase via real job entry point and verify initial PDF + chase row as MFA Admin
    const quoteChaseResult = runCommunicationChaseJobAt(
      new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
    );
    expect(quoteChaseResult.outcome).toBe('executed');
    expect(quoteChaseResult.jobRun?.status).toBe('succeeded');

    const adminQuoteContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminQuotePage = await adminQuoteContext.newPage();
    const adminQuoteErrors = attachPageErrorCollector(adminQuotePage);
    try {
      await inspectOutboxEmailAndPdf(adminQuotePage, uniqueEmail, 'quote.send');
      await expect(adminQuotePage.getByTestId('outbox-messages-table')).toContainText(
        'communication.chase.quote.step1',
        { timeout: 15_000 },
      );
      const quoteChaseRow = adminQuotePage
        .locator('tr', { hasText: uniqueEmail })
        .filter({ hasText: 'communication.chase.quote.step1' });
      await expect(quoteChaseRow).toHaveCount(1);
      expect(adminQuoteErrors).toEqual([]);
    } finally {
      await adminQuoteContext.close();
    }

    // Fee Earner accepts quote, confirms chase stops, and converts to prospective matter
    // -----------------------------------------------------------------------
    // 3. Conflict check & convert to Prospective matter
    // -----------------------------------------------------------------------
    const feConvertContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feConvertPage = await feConvertContext.newPage();
    const feConvertErrors = attachPageErrorCollector(feConvertPage);
    try {
      await feConvertPage.goto(`/quotes/${quoteId}`);
      await expect(feConvertPage.getByTestId('quote-chase-summary')).toContainText(
        '1 reminder step(s) completed',
        { timeout: 15_000 },
      );

      await feConvertPage.getByRole('button', { name: 'Record outcome' }).click();
      await feConvertPage.getByRole('button', { name: 'Save outcome' }).click();
      await expect(feConvertPage.getByTestId('quote-chase-summary')).toContainText(
        'Stopped (accepted)',
        { timeout: 15_000 },
      );

      await expect(feConvertPage.getByRole('button', { name: 'Convert to matter' }).first()).toBeVisible({
        timeout: 15_000,
      });
      await feConvertPage.getByRole('button', { name: 'Convert to matter' }).first().click();

      await expect(feConvertPage).toHaveURL(/\/matters\/new\?/, { timeout: 20_000 });
      const clientIdMatch = feConvertPage.url().match(/[?&]clientId=([^&]+)/);
      clientId = clientIdMatch?.[1] ? decodeURIComponent(clientIdMatch[1]) : '';
      expect(clientId).toMatch(/^O-\d+$/);

      await expect(feConvertPage.locator('#nm-description')).toBeVisible({ timeout: 15_000 });
      await feConvertPage.locator('#nm-description').fill(matterTitle);

      // Leave Responsible Partner as default P-000001 (Rhian Morgan) so Managing Partner Gethin Lloyd (P-000038) is an independent Partner in Step 5
      const partnerSelect = feConvertPage.locator('#nm-partner');
      await expect(partnerSelect).toHaveValue('P-000001', { timeout: 10_000 });

      // Add Ty Glas Development Limited (O-000016) as Opposing Party so conflict search yields a match
      const partiesSection = feConvertPage.locator('section[aria-labelledby="card-2-heading"]');
      const addPartyBtn = partiesSection.getByRole('button', { name: 'Add party' });
      if (!(await addPartyBtn.isVisible())) {
        await feConvertPage.locator('#card-2-heading').click();
      }
      const clientCapSelect = partiesSection.locator(
        'select[aria-label="Client\'s role in this matter"]',
      );
      if ((await clientCapSelect.count()) > 0 && !(await clientCapSelect.first().inputValue())) {
        await clientCapSelect.first().selectOption({ index: 1 });
      }
      await addPartyBtn.click();
      await expect(feConvertPage.locator('#nm-party-relationship')).toBeVisible({ timeout: 10_000 });
      await feConvertPage.locator('#nm-party-relationship').selectOption('OP');
      const partyCapSelect = feConvertPage.locator('#nm-party-capacity-select');
      await expect(partyCapSelect).toBeEnabled({ timeout: 10_000 });
      await partyCapSelect.selectOption({ index: 1 });
      await feConvertPage
        .getByRole('searchbox', { name: 'Search existing organisations' })
        .fill('Ty Glas Development Limited');
      const existingOrgSelect = feConvertPage.locator('#nm-party-existing-search');
      await expect(existingOrgSelect.locator('option[value="O-000016"]')).toHaveCount(1, {
        timeout: 10_000,
      });
      await existingOrgSelect.selectOption('O-000016');
      await feConvertPage
        .getByRole('button', { name: /Add Ty Glas Development Limited as party/i })
        .click();
      await expect(partiesSection).toContainText('Ty Glas Development Limited');

      // Run conflict search & clear matches
      const conflictSearchSection = feConvertPage.getByRole('region', {
        name: '5 · CONFLICT SEARCH',
      });
      const conflictMaxBtn = conflictSearchSection.getByRole('button', { name: 'Maximise' });
      if ((await conflictMaxBtn.count()) > 0 && (await conflictMaxBtn.first().isVisible())) {
        await conflictMaxBtn.first().click();
      }
      await feConvertPage.getByRole('button', { name: 'Run conflict search' }).first().click();
      await expect(conflictSearchSection).toContainText('Last run', { timeout: 15_000 });
      await expect(conflictSearchSection).toContainText('Ty Glas Development Limited', {
        timeout: 15_000,
      });

      const sameNoConflictBtns = conflictSearchSection.getByRole('button', {
        name: 'Same – no conflict',
      });
      const matchCount = await sameNoConflictBtns.count();
      expect(matchCount).toBeGreaterThan(0);
      for (let i = 0; i < matchCount; i++) {
        const btn = sameNoConflictBtns.nth(i);
        if (await btn.isEnabled()) {
          await btn.click();
        }
      }
      const noteInputs = conflictSearchSection.locator(
        'input[placeholder*="Explain why there is no conflict"]',
      );
      const noteCount = await noteInputs.count();
      for (let i = 0; i < noteCount; i++) {
        await noteInputs.nth(i).fill('Checked prior dispute matter — unrelated factual matrix.');
      }

      const outcomeSection = feConvertPage.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', { name: 'Maximise' });
      if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
        await outcomeMaxBtn.first().click();
      }
      await expect(outcomeSection).toContainText('Cleared by fee earner', { timeout: 15_000 });
      await feConvertPage.getByLabel(/I confirm the parties listed are complete/).check();

      const submitBtn = feConvertPage.getByRole('button', { name: 'Submit', exact: true });
      await expect(submitBtn).toBeEnabled({ timeout: 10_000 });
      await submitBtn.click();

      await expect(feConvertPage.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(feConvertPage).toHaveURL(/\/matters\/(M-\d+)$/, { timeout: 25_000 });
      matterId = feConvertPage.url().match(/\/matters\/(M-\d+)$/)?.[1] ?? '';
      expect(matterId).toMatch(/^M-\d+$/);

      await expect(feConvertPage.getByTestId('matter-opening-gate-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(feConvertPage.getByTestId('opening-precondition-cdd_complete')).toContainText(
        'Blocked',
      );
      await expect(feConvertPage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Blocked',
      );

      // ---------------------------------------------------------------------
      // 4. Client Due Diligence: PDF upload & profile shows recorded, never "screened"
      // ---------------------------------------------------------------------
      await feConvertPage.goto(`/organisations/${clientId}?tab=compliance`);
      const cddCard = feConvertPage.getByTestId('cdd-checklist-card');
      await expect(cddCard).toBeVisible({ timeout: 15_000 });
      await cddCard.getByRole('button', { name: 'Start CDD' }).click();
      const firstCddItem = cddCard.getByTestId('cdd-item-companies_house_record');
      await expect(firstCddItem).toBeVisible({ timeout: 15_000 });

      await firstCddItem.locator('input[type="file"]').setInputFiles({
        name: 'penllergaer-companies-house.pdf',
        mimeType: 'application/pdf',
        buffer: MINIMAL_PDF_BUFFER,
      });
      await expect(firstCddItem).toContainText('Ready to link', { timeout: 15_000 });

      const cddItems = cddCard.locator('[data-testid^="cdd-item-"]');
      const cddCount = await cddItems.count();
      expect(cddCount).toBeGreaterThan(0);
      for (let i = 0; i < cddCount; i++) {
        const item = cddItems.nth(i);
        await item.locator('input[type="text"]').fill(`Standard verification recorded #${i + 1}`);
        await item.getByRole('button', { name: 'Mark recorded' }).click();
        await expect(item).toContainText('Recorded', { timeout: 15_000 });
      }
      await cddCard.getByRole('button', { name: 'Complete CDD' }).click();
      await expect(cddCard).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });
      await expect(feConvertPage.locator('main')).not.toContainText(/\bscreened\b/i);

      // ---------------------------------------------------------------------
      // 5a. Raise matter risk rating to High on /matters/[id]/edit
      // ---------------------------------------------------------------------
      await feConvertPage.goto(`/matters/${matterId}/edit`);
      const riskSection = feConvertPage.locator('section[aria-labelledby="card-risk-heading"]');
      await expect(riskSection).toBeVisible({ timeout: 15_000 });
      const riskMaxBtn = riskSection.getByRole('button', { name: 'Maximise' });
      if ((await riskMaxBtn.count()) > 0 && (await riskMaxBtn.first().isVisible())) {
        await riskMaxBtn.first().click();
      }
      await riskSection.getByRole('button', { name: 'One long list' }).click();
      const highRiskGroup = riskSection.getByRole('radiogroup', {
        name: /high-risk third country/i,
      });
      await expect(highRiskGroup).toBeVisible({ timeout: 10_000 });
      await highRiskGroup.getByRole('radio', { name: 'Yes', exact: true }).click();
      await riskSection
        .locator('input[placeholder*="Which country"]')
        .fill('Overseas escrow counterparty nexus');
      await expect(riskSection).toContainText('Risk: High', { timeout: 10_000 });

      await feConvertPage.getByRole('button', { name: 'Save changes' }).click();
      await expect(feConvertPage).toHaveURL(new RegExp(`/matters/${matterId}$`), {
        timeout: 20_000,
      });
      await expect(feConvertPage.getByTestId('opening-high-risk-row')).toContainText(
        'Pending Partner approval',
        { timeout: 15_000 },
      );
      expect(feConvertErrors).toEqual([]);
    } finally {
      await feConvertContext.close();
    }

    // 5b. Admin user without partner/risk_compliance roles (P-000009 + admin token claim) cannot bypass Stage 1 or Stage 2 HRO
    const pureAdminContext = await browser.newContext();
    const adminActor = findActor('finance');
    await pureAdminContext.addCookies([
      buildSignedCookieForActor(adminActor, {
        mfaVerified: true,
        mappedRoles: ['admin'],
      }),
    ]);
    const pureAdminPage = await pureAdminContext.newPage();
    const pureAdminErrors = attachPageErrorCollector(pureAdminPage);
    try {
      await pureAdminPage.goto(`/matters/${matterId}`);
      await expect(pureAdminPage.getByTestId('opening-high-risk-row')).toBeVisible({
        timeout: 15_000,
      });
      await expect(pureAdminPage.getByTestId('hro-partner-approve-btn')).toHaveCount(0);
      await expect(pureAdminPage.getByTestId('hro-compliance-approve-btn')).toHaveCount(0);
      expect(pureAdminErrors).toEqual([]);
    } finally {
      await pureAdminContext.close();
    }

    // 5c & 5d. Independent dual-role Partner/RC (P-000049 Rita Risk) approves Stage 1, then cannot approve Stage 2 as Risk & Compliance; admin without RC cannot bypass Stage 2
    const ritaActor = {
      stateKey: 'rita_risk',
      roleKey: 'risk_compliance',
      personId: 'P-000049',
      displayName: 'Rita Risk',
      firstName: 'Rita',
      email: 'rita.risk@notalawfirm.example',
      oid: '00000000-0000-4000-8000-000000000049',
      mappedRoles: ['partner', 'risk_compliance'],
      mfaVerified: false,
    };
    const partnerContext = await browser.newContext();
    await partnerContext.addCookies([
      buildSignedCookieForActor(ritaActor, {
        mfaVerified: false,
        mappedRoles: ['partner', 'risk_compliance'],
      }),
    ]);
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      await partnerPage.goto(`/matters/${matterId}`);
      await expect(partnerPage.getByTestId('hro-partner-approve-btn')).toBeVisible({
        timeout: 15_000,
      });
      await partnerPage.getByTestId('hro-partner-approve-btn').click();
      await expect(partnerPage.getByTestId('opening-high-risk-row')).toContainText(
        'Pending Risk & Compliance approval',
        { timeout: 15_000 },
      );

      // Same person (P-000049) also holds risk_compliance, so Stage 2 button is visible but disabled
      const samePersonComplianceBtn = partnerPage.getByTestId('hro-compliance-approve-btn');
      await expect(samePersonComplianceBtn).toBeVisible({ timeout: 15_000 });
      await expect(samePersonComplianceBtn).toBeDisabled();
      await expect(samePersonComplianceBtn).toHaveAttribute(
        'title',
        /different Risk & Compliance approver/i,
      );
      expect(partnerErrors).toEqual([]);
    } finally {
      await partnerContext.close();
    }

    const pureAdminStage2Context = await browser.newContext();
    await pureAdminStage2Context.addCookies([
      buildSignedCookieForActor(adminActor, {
        mfaVerified: true,
        mappedRoles: ['admin'],
      }),
    ]);
    const pureAdminStage2Page = await pureAdminStage2Context.newPage();
    const pureAdminStage2Errors = attachPageErrorCollector(pureAdminStage2Page);
    try {
      await pureAdminStage2Page.goto(`/matters/${matterId}`);
      await expect(pureAdminStage2Page.getByTestId('opening-high-risk-row')).toContainText(
        'Pending Risk & Compliance approval',
        { timeout: 15_000 },
      );
      await expect(pureAdminStage2Page.getByTestId('hro-compliance-approve-btn')).toHaveCount(0);
      expect(pureAdminStage2Errors).toEqual([]);
    } finally {
      await pureAdminStage2Context.close();
    }

    // 5e. Different Risk & Compliance officer (P-000003 Bethan Rees) approves Stage 2; matter stays Prospective
    const rcHroContext = await browser.newContext({
      storageState: storageStatePathFor('risk_compliance'),
    });
    const rcHroPage = await rcHroContext.newPage();
    const rcHroErrors = attachPageErrorCollector(rcHroPage);
    try {
      await rcHroPage.goto(`/matters/${matterId}`);
      const approveStage2Btn = rcHroPage.getByTestId('hro-compliance-approve-btn');
      await expect(approveStage2Btn).toBeVisible({ timeout: 15_000 });
      await expect(approveStage2Btn).toBeEnabled();
      await approveStage2Btn.click();
      await expect(rcHroPage.getByTestId('opening-high-risk-row')).toContainText('Approved', {
        timeout: 15_000,
      });
      expect(rcHroErrors).toEqual([]);
    } finally {
      await rcHroContext.close();
    }

    // 5f & 6. Upgrade CDD to High Risk, send Client Care PDF, run chase job, upload signed copy
    const feEngContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feEngPage = await feEngContext.newPage();
    const feEngErrors = attachPageErrorCollector(feEngPage);
    try {
      await feEngPage.goto(`/organisations/${clientId}?tab=compliance`);
      const cddCard = feEngPage.getByTestId('cdd-checklist-card');
      await expect(cddCard).toBeVisible({ timeout: 15_000 });
      await cddCard.getByRole('button', { name: 'Upgrade to High Risk' }).click();
      await expect(cddCard.getByTestId('cdd-item-source_of_funds')).toBeVisible({
        timeout: 15_000,
      });

      const items = cddCard.locator('[data-testid^="cdd-item-"]');
      const count = await items.count();
      for (let i = 0; i < count; i++) {
        const item = items.nth(i);
        const text = (await item.textContent()) ?? '';
        if (!text.includes('Recorded')) {
          await item.locator('input[type="text"]').fill(`High-risk enhanced verification #${i + 1}`);
          await item.getByRole('button', { name: 'Mark recorded' }).click();
          await expect(item).toContainText('Recorded', { timeout: 15_000 });
        }
      }
      await cddCard.getByRole('button', { name: 'Complete CDD' }).click();
      await expect(cddCard).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });
      await expect(feEngPage.locator('main')).not.toContainText(/\bscreened\b/i);

      await feEngPage.goto(`/matters/${matterId}`);
      await expect(feEngPage.getByTestId('opening-precondition-cdd_complete')).toContainText(
        'Met',
        { timeout: 15_000 },
      );
      await expect(feEngPage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Blocked',
      );
      await expect(feEngPage.getByTestId('matter-opening-gate-panel')).not.toContainText(
        'Ready to open',
      );
      // Opening gate button remains clickable to surface server refusal; clicking while Blocked must NOT open matter
      await feEngPage.getByTestId('open-prospective-matter-btn').click();
      await expect(feEngPage.getByTestId('open-prospective-matter-btn')).toBeEnabled({
        timeout: 15_000,
      });
      await expect(feEngPage.getByTestId('matter-opening-gate-panel')).toBeVisible();
      await expect(feEngPage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Blocked',
      );

      // Send Client Care email
      await feEngPage.getByTestId('engagement-recipient-email-input').fill(uniqueEmail);
      await feEngPage.getByTestId('send-client-care-btn').click();
      await expect(feEngPage.getByTestId('matter-engagement-panel')).toContainText('Sent', {
        timeout: 15_000,
      });
      await expect(feEngPage.getByTestId('matter-engagement-chase-summary')).toContainText(
        'Automated follow-up active',
        { timeout: 15_000 },
      );
      expect(feEngErrors).toEqual([]);
    } finally {
      await feEngContext.close();
    }

    // Run Day-7 Engagement chase (+8d from now) and verify Client Care PDF + chase in Admin Email Outbox
    const engChaseResult = runCommunicationChaseJobAt(
      new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
    );
    expect(engChaseResult.outcome).toBe('executed');
    expect(engChaseResult.jobRun?.status).toBe('succeeded');

    const adminEngContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminEngPage = await adminEngContext.newPage();
    const adminEngErrors = attachPageErrorCollector(adminEngPage);
    try {
      await inspectOutboxEmailAndPdf(adminEngPage, uniqueEmail, 'engagement.client_care');
      const engChaseRow = adminEngPage
        .locator('tr', { hasText: uniqueEmail })
        .filter({ hasText: 'communication.chase.engagement_letter.step1' });
      await expect(engChaseRow).toHaveCount(1, { timeout: 15_000 });
      expect(adminEngErrors).toEqual([]);
    } finally {
      await adminEngContext.close();
    }

    // Fee Earner uploads signed PDF -> status Signed & returned, chasing stopped, sends MOA request
    const feMoaContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feMoaPage = await feMoaContext.newPage();
    const feMoaErrors = attachPageErrorCollector(feMoaPage);
    try {
      await feMoaPage.goto(`/matters/${matterId}`);
      await expect(feMoaPage.getByTestId('matter-engagement-chase-summary')).toContainText(
        '1 reminder step(s) completed',
        { timeout: 15_000 },
      );

      await feMoaPage.getByTestId('engagement-signed-file-input').setInputFiles({
        name: 'signed-client-care-letter.pdf',
        mimeType: 'application/pdf',
        buffer: MINIMAL_PDF_BUFFER,
      });
      await feMoaPage.getByTestId('upload-engagement-signed-btn').click();
      await expect(feMoaPage.getByTestId('matter-engagement-panel')).toContainText(
        'Signed & returned',
        { timeout: 20_000 },
      );
      await expect(feMoaPage.getByTestId('matter-engagement-chase-summary')).toHaveCount(0, {
        timeout: 15_000,
      });
      await expect(feMoaPage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Blocked',
      );
      await expect(feMoaPage.getByTestId('matter-opening-gate-panel')).not.toContainText(
        'Ready to open',
      );

      // ---------------------------------------------------------------------
      // 7a. Fee Earner sends £500 Money on Account request
      // ---------------------------------------------------------------------
      await expect(feMoaPage.getByTestId('moa-amount-input')).toHaveValue('500.00');
      await feMoaPage.getByTestId('moa-recipient-email-input').fill(uniqueEmail);
      await feMoaPage.getByTestId('moa-send-request-btn').click();
      await expect(feMoaPage.getByTestId('moa-requests-list')).toContainText('£500.00', {
        timeout: 20_000,
      });
      moaPaymentRef = (
        (await feMoaPage
          .getByTestId('moa-requests-list')
          .locator('.worklist-title strong')
          .first()
          .textContent()) ?? ''
      ).trim();
      expect(moaPaymentRef).toMatch(/^MOA-[A-Z0-9-]+-\d{2}$/);
      expect(feMoaErrors).toEqual([]);
    } finally {
      await feMoaContext.close();
    }

    // 7b. Run Day-7 MOA chase & verify bank details + ref + chase in Admin Email Outbox
    const moaChaseResult = runCommunicationChaseJobAt(
      new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
    );
    expect(moaChaseResult.outcome).toBe('executed');
    expect(moaChaseResult.jobRun?.status).toBe('succeeded');

    const adminMoaContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminMoaPage = await adminMoaContext.newPage();
    const adminMoaErrors = attachPageErrorCollector(adminMoaPage);
    try {
      await inspectOutboxEmailAndPdf(
        adminMoaPage,
        uniqueEmail,
        'money_on_account.request',
        ['00-00-00', '00000000', moaPaymentRef],
      );
      const moaChaseRow = adminMoaPage
        .locator('tr', { hasText: uniqueEmail })
        .filter({ hasText: 'communication.chase.money_on_account.step1' });
      await expect(moaChaseRow).toHaveCount(1, { timeout: 15_000 });
      expect(adminMoaErrors).toEqual([]);
    } finally {
      await adminMoaContext.close();
    }

    // 7c. Finance records £500 receipt (stored in integer pence 50000), stopping chase
    const financeContext = await browser.newContext({
      storageState: storageStatePathFor('finance'),
    });
    const financePage = await financeContext.newPage();
    const financeErrors = attachPageErrorCollector(financePage);
    try {
      await financePage.goto(`/matters/${matterId}`);
      await expect(financePage.locator('[data-testid^="moa-chase-summary-"]').first()).toContainText(
        'Automated reminder active (1 step(s) completed',
        { timeout: 15_000 },
      );
      await financePage.getByTestId('moa-receipt-file-input').setInputFiles({
        name: 'harbour-moa-remittance.pdf',
        mimeType: 'application/pdf',
        buffer: MINIMAL_PDF_BUFFER,
      });
      await financePage.getByTestId('moa-receipt-bank-ref-input').fill(`FPS-${moaPaymentRef}`);
      await financePage.getByTestId('moa-record-receipt-btn').click();
      await expect(financePage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Met',
        { timeout: 20_000 },
      );
      await expect(financePage.locator('[data-testid^="moa-chase-summary-"]')).toHaveCount(0, {
        timeout: 15_000,
      });
      expect(financeErrors).toEqual([]);
    } finally {
      await financeContext.close();
    }

    // Verify integer pence (50000) & stopped chases in PostgreSQL
    const adminCtx = buildAdminTenantContext();
    const moaRepo = new TenantMoneyOnAccountRepository();
    const chasingRepo = new TenantChasingRepository();
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    try {
      const receipts = await moaRepo.listReceiptsForMatter(adminCtx, matterId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.amountPence).toBe(50_000);
      const matterBeforeOpen = await matterRepo.getMatterById<Matter>(adminCtx, matterId, {
        includeRestricted: true,
      });
      expect(matterBeforeOpen?.matterStatusId).toBe('matter_status.prospective_enquiry');

      const matterChases = await chasingRepo.listChasesForMatter(adminCtx, matterId);
      expect(matterChases.some((c) => c.chase.entityKind === 'engagement_letter' && c.chase.status === 'stopped')).toBe(true);
      expect(matterChases.some((c) => c.chase.entityKind === 'money_on_account' && c.chase.status === 'stopped')).toBe(true);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }

    // -----------------------------------------------------------------------
    // 8a. Fee Earner opens the matter cleanly now that every gate condition is Met
    // -----------------------------------------------------------------------
    const feOpenContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feOpenPage = await feOpenContext.newPage();
    const feOpenErrors = attachPageErrorCollector(feOpenPage);
    try {
      await feOpenPage.goto(`/matters/${matterId}`);
      await expect(feOpenPage.getByTestId('matter-opening-gate-panel')).toContainText(
        'Ready to open',
        { timeout: 15_000 },
      );
      await expect(feOpenPage.getByTestId('open-prospective-matter-btn')).toBeEnabled();
      await feOpenPage.getByTestId('open-prospective-matter-btn').click();
      await expect(feOpenPage.getByTestId('matter-opening-gate-panel')).toContainText('Opened', {
        timeout: 20_000,
      });
      await expect(feOpenPage.getByTestId('open-prospective-matter-btn')).toHaveCount(0);

      const openedMatter = await matterRepo.getMatterById<Matter>(buildAdminTenantContext(), matterId, {
        includeRestricted: true,
      });
      expect(openedMatter?.matterStatusId).toBe('matter_status.active');
      matterNumber = openedMatter?.matterNumber ?? '';
      expect(matterNumber).toMatch(/^[A-Z0-9_-]+-\d{4}$/);

      // Refer conflict match on reopened draft workflow so Risk & Compliance creates an information barrier
      await feOpenPage.goto(`/matters/new?draftId=${matterId}`);
      const conflictSection = feOpenPage.getByRole('region', { name: '5 · CONFLICT SEARCH' });
      await expect(conflictSection).toBeVisible({ timeout: 15_000 });
      const conflictMaxBtn = conflictSection.getByRole('button', { name: 'Maximise' });
      if ((await conflictMaxBtn.count()) > 0 && (await conflictMaxBtn.first().isVisible())) {
        await conflictMaxBtn.first().click();
      }
      const potConflictBtn = conflictSection
        .getByRole('button', { name: 'Potential conflict' })
        .first();
      await expect(potConflictBtn).toBeVisible({ timeout: 15_000 });
      await potConflictBtn.click();
      await conflictSection
        .locator('input[placeholder*="Explain the potential conflict"]')
        .first()
        .fill('Opposing party represented on separate commercial file — refer for barrier review.');

      const outcomeSection = feOpenPage.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', { name: 'Maximise' });
      if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
        await outcomeMaxBtn.first().click();
      }
      const declBox = feOpenPage.getByLabel(/I confirm the parties listed are complete/);
      if (!(await declBox.isChecked())) {
        await declBox.check();
      }
      await feOpenPage.getByRole('button', { name: 'Submit', exact: true }).click();
      await expect(feOpenPage.getByText('Submitted and referred to Risk')).toBeVisible({
        timeout: 20_000,
      });
      expect(feOpenErrors).toEqual([]);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
      await feOpenContext.close();
    }

    // 8b. MFA Risk & Compliance creates an Information Barrier from the conflict decision
    const rcMfaContext = await browser.newContext();
    await rcMfaContext.addCookies([
      buildSignedCookieForActor(findActor('risk_compliance'), {
        mfaVerified: true,
        mappedRoles: ['risk_compliance'],
      }),
    ]);
    const rcMfaPage = await rcMfaContext.newPage();
    const rcMfaErrors = attachPageErrorCollector(rcMfaPage);
    try {
      await rcMfaPage.goto(`/matters/new?draftId=${matterId}`);
      const reviewerSwitchBtn = rcMfaPage.getByRole('button', {
        name: 'Switch to Risk / Compliance reviewer view',
      });
      await expect(
        reviewerSwitchBtn.or(rcMfaPage.getByText('Risk / Compliance review').first()),
      ).toBeVisible({ timeout: 15_000 });
      if ((await reviewerSwitchBtn.count()) > 0 && (await reviewerSwitchBtn.first().isVisible())) {
        await reviewerSwitchBtn.first().click();
      }
      const rcConflictSection = rcMfaPage.getByRole('region', { name: '5 · CONFLICT SEARCH' });
      const rcConflictMaxBtn = rcConflictSection.getByRole('button', { name: 'Maximise' });
      if ((await rcConflictMaxBtn.count()) > 0 && (await rcConflictMaxBtn.first().isVisible())) {
        await rcConflictMaxBtn.first().click();
      }
      await expect(rcMfaPage.getByText('Risk / Compliance Reviewer Decision').first()).toBeVisible({
        timeout: 15_000,
      });

      await rcMfaPage.getByRole('button', { name: 'Approve with conditions' }).first().click();
      await rcMfaPage.getByRole('button', { name: 'Information barrier' }).first().click();

      const barrierBox = rcMfaPage.locator('[data-testid^="conflict-barrier-config-"]').first();
      await expect(barrierBox).toBeVisible({ timeout: 10_000 });
      await barrierBox
        .locator('input[placeholder*="Project Harbour"]')
        .fill(barrierName);
      await barrierBox.locator('select[id^="conflict-barrier-approver-"]').selectOption('P-000003');

      if ((await barrierBox.getByRole('button', { name: 'Remove Bethan Rees from allow-list' }).count()) === 0) {
        await barrierBox
          .getByLabel('Add colleague to conflict barrier allow-list')
          .selectOption('P-000003');
      }
      await expect(
        barrierBox.getByRole('button', { name: 'Remove Dafydd Evans from allow-list' }),
      ).toBeVisible();
      await expect(
        barrierBox.getByRole('button', { name: 'Remove Owain Jenkins from allow-list' }),
      ).toHaveCount(0);

      await rcMfaPage
        .locator('input[placeholder*="Record condition details"]')
        .first()
        .fill('Strict ethical separation maintained from opposing-side team.');
      await rcMfaPage.getByRole('button', { name: 'Record approval with conditions' }).click();
      await expect(rcMfaPage.getByText(/Conflict check approved with conditions/)).toBeVisible({
        timeout: 20_000,
      });

      await rcMfaPage.goto(`/matters/${matterId}`);
      await expect(rcMfaPage.getByText('Information barrier', { exact: true }).first()).toBeVisible({
        timeout: 15_000,
      });

      const activeBarriers = await barrierRepo.listActiveBarriersForMatter(
        buildAdminTenantContext(),
        matterId,
      );
      expect(activeBarriers.some((b) => b.name === barrierName && b.sourceKind === 'conflict_decision')).toBe(
        true,
      );
      expect(rcMfaErrors).toEqual([]);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
      await rcMfaContext.close();
    }

    // 8c. Excluded Fee Earner (P-000006 Owain Jenkins) cannot see matter in list, search or direct URL
    const excludedContext = await browser.newContext();
    await excludedContext.addCookies([
      buildSignedCookieForActor(
        {
          stateKey: 'excluded_fe',
          roleKey: 'fee_earner',
          personId: 'P-000006',
          displayName: 'Owain Jenkins',
          firstName: 'Owain',
          email: 'owain.jenkins@notalawfirm.example',
          oid: '00000000-0000-4000-8000-000000000006',
          mappedRoles: ['fee_earner'],
          mfaVerified: false,
        },
        { mfaVerified: false, mappedRoles: ['fee_earner'] },
      ),
    ]);
    const excludedPage = await excludedContext.newPage();
    const excludedErrors = attachPageErrorCollector(excludedPage);
    try {
      await excludedPage.goto(`/matters?q=${encodeURIComponent(matterNumber)}`);
      await expect(excludedPage.getByRole('searchbox', { name: 'Search matters' })).toHaveValue(
        matterNumber,
        { timeout: 15_000 },
      );
      await expect(excludedPage.locator('main')).not.toContainText(matterTitle);

      const searchInput = excludedPage.getByRole('combobox', { name: 'Global search' });
      await searchInput.fill(matterToken);
      const excludedSearchResults = excludedPage.getByRole('listbox', {
        name: 'Global search results',
      });
      await expect(excludedSearchResults).toContainText('No matching permitted records found', {
        timeout: 15_000,
      });
      await expect(excludedSearchResults).not.toContainText(matterTitle);
      await expect(excludedSearchResults).not.toContainText(matterNumber);

      const directRes = await excludedPage.goto(`/matters/${matterId}`);
      expect(directRes?.status()).toBe(404);
      await expect(excludedPage.locator('body')).not.toContainText(matterTitle);
      expect(excludedErrors).toEqual([]);
    } finally {
      await excludedContext.close();
    }

    // 8d. Allowed Fee Earner (P-000002 Dafydd Evans) sees matter in list, search and direct URL
    const allowedContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const allowedPage = await allowedContext.newPage();
    const allowedErrors = attachPageErrorCollector(allowedPage);
    try {
      await allowedPage.goto(`/matters?q=${encodeURIComponent(matterNumber)}`);
      await expect(allowedPage.locator('main')).toContainText(matterTitle, { timeout: 15_000 });

      const searchInput = allowedPage.getByRole('combobox', { name: 'Global search' });
      await searchInput.fill(matterToken);
      await expect(allowedPage.getByRole('listbox', { name: 'Global search results' })).toContainText(
        matterTitle,
        { timeout: 15_000 },
      );
      await expect(allowedPage.getByRole('listbox', { name: 'Global search results' })).toContainText(
        matterNumber,
        { timeout: 15_000 },
      );

      const directRes = await allowedPage.goto(`/matters/${matterId}`);
      expect(directRes?.status()).toBe(200);
      await expect(allowedPage.locator('main')).toContainText(matterTitle, { timeout: 15_000 });
      await expect(allowedPage.getByText('Information barrier', { exact: true }).first()).toBeVisible();
      expect(allowedErrors).toEqual([]);
    } finally {
      await allowedContext.close();
    }
  });

  test('2. Stage 1 declined enquiry branch: generates non-engagement letter PDF and completes raised task', async ({
    browser,
  }) => {
    const suffix = `${Date.now().toString(36)}-${Math.floor(Math.random() * 10_000)}`;
    const uniqueEmail = `stage1.declined.${suffix}@example.test`;
    let enquiryId = '';

    // Enquiries coordinator creates an out-of-scope enquiry and routes it
    const coordContext = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const coordPage = await coordContext.newPage();
    const coordErrors = attachPageErrorCollector(coordPage);
    try {
      await coordPage.goto('/enquiries/new');
      await expect(coordPage.locator('#enq-first-name')).toBeVisible({ timeout: 15_000 });
      await coordPage.locator('#enq-first-name').fill('Tudur');
      await coordPage.locator('#enq-last-name').fill(`Prys${suffix}`);
      await coordPage.locator('#enq-phone').fill('029 2010 9900');
      await coordPage.locator('#enq-email').fill(uniqueEmail);
      await coordPage
        .locator('#enq-practice-area')
        .selectOption('work_type.employment_and_hr');
      await coordPage
        .locator('#enq-subcat')
        .selectOption('work_type.employment_and_hr_tribunal_claims');
      await coordPage.locator('#enq-summary').fill(`Out-of-scope declined enquiry ${suffix}`);
      await coordPage
        .locator('#enq-notes')
        .fill('Caller requested representation outside the firm’s practice areas.');
      await coordPage.locator('#enq-privacy-notice').selectOption('yes');
      await coordPage.getByRole('button', { name: 'Send to Team' }).first().click();

      await expect(coordPage).toHaveURL(/\/enquiries\/(ENQ-\d+)$/, { timeout: 20_000 });
      enquiryId = coordPage.url().match(/\/enquiries\/(ENQ-\d+)$/)?.[1] ?? '';
      expect(enquiryId).toMatch(/^ENQ-\d+$/);
      expect(coordErrors).toEqual([]);
    } finally {
      await coordContext.close();
    }

    // Fee earner declines enquiry -> task raised, generates & dispatches Non-Engagement letter -> task Done
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      await fePage.goto(`/enquiries/${enquiryId}`);
      await expect(fePage.getByRole('button', { name: 'More ▾' })).toBeVisible({ timeout: 15_000 });
      await fePage.getByRole('button', { name: 'More ▾' }).click();
      await fePage.getByRole('menuitem', { name: 'Decline' }).click();
      await fePage.locator('#close-reason-select').selectOption({ label: 'Outside our expertise' });
      await fePage
        .locator('#close-notes-input')
        .fill('Outside practice scope; issuing standard non-engagement confirmation.');
      await fePage.getByRole('button', { name: 'Decline enquiry' }).click();

      const nonEngPanel = fePage.getByTestId('enquiry-non-engagement-panel');
      await expect(nonEngPanel).toBeVisible({ timeout: 20_000 });
      await expect(nonEngPanel).toContainText('Task open: Send non-engagement letter', {
        timeout: 15_000,
      });

      const taskRepo = new TenantTaskWorkflowRepository();
      const tasksAfterDecline = await taskRepo.listTasksLinkedToRecord<Task>(
        buildAdminTenantContext(),
        'enquiry',
        enquiryId,
      );
      const nonEngTaskBefore = tasksAfterDecline.find(
        (t) => t.autoTrigger === 'non_engagement_letter',
      );
      expect(nonEngTaskBefore).toBeDefined();
      expect(nonEngTaskBefore?.status).not.toBe('Done');

      await fePage.getByTestId('non-engagement-recipient-email-input').fill(uniqueEmail);
      await fePage.getByTestId('send-non-engagement-btn').click();
      await expect(nonEngPanel).toContainText('Non-engagement task completed', {
        timeout: 20_000,
      });
      await expect(nonEngPanel).toContainText(uniqueEmail, { timeout: 15_000 });

      const tasksAfterSend = await taskRepo.listTasksLinkedToRecord<Task>(
        buildAdminTenantContext(),
        'enquiry',
        enquiryId,
      );
      const nonEngTaskAfter = tasksAfterSend.find(
        (t) => t.autoTrigger === 'non_engagement_letter',
      );
      expect(nonEngTaskAfter?.status).toBe('Done');
      expect(feErrors).toEqual([]);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
      await feContext.close();
    }

    // MFA Admin verifies Non-Engagement PDF in Email Outbox
    const adminContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminPage = await adminContext.newPage();
    const adminErrors = attachPageErrorCollector(adminPage);
    try {
      await inspectOutboxEmailAndPdf(adminPage, uniqueEmail, 'engagement.non_engagement');
      expect(adminErrors).toEqual([]);
    } finally {
      await adminContext.close();
    }
  });

  test('3. B39: Dispute Resolution draft key dates panel, submit to Prospective, record required key date and open matter', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const suffix = `${Date.now().toString(36)}-${Math.floor(Math.random() * 10_000)}`;
    const matterToken = `b39${crypto.randomBytes(4).toString('hex')}`;
    const matterTitle = `Dispute Resolution claim ${matterToken} ${suffix}`;
    let matterId = '';

    // ---------------------------------------------------------------------
    // 1. Fee Earner creates a Dispute Resolution draft -> verifies KeyDatesPanel
    //    stays hidden until first Save draft, then submits to Prospective
    // ---------------------------------------------------------------------
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      await fePage.goto('/matters/new');
      await expect(fePage.locator('#nm-description')).toBeVisible({ timeout: 15_000 });
      await expect(fePage.getByTestId('draft-matter-key-dates-section')).toHaveCount(0);

      // Select Penarth Estates Ltd (O-000001) as client & Alun Davies as instructing contact
      await fePage.locator('#nm-add-client-btn').click();
      await expect(fePage.locator('#client-lookup-org')).toBeVisible({ timeout: 10_000 });
      await fePage.locator('#client-lookup-org').fill('Penarth Estates');
      const clientCheckbox = fePage.getByLabel('Select Penarth Estates Ltd as client');
      await expect(clientCheckbox).toBeVisible({ timeout: 15_000 });
      await clientCheckbox.check();
      await fePage.getByRole('button', { name: /Add selected as client/i }).click();

      const instSelect = fePage.locator('#nm-instructing');
      if ((await instSelect.count()) > 0 && !(await instSelect.inputValue())) {
        const instSearch = fePage.getByRole('searchbox', {
          name: 'Search instructing contacts',
        });
        await instSearch.fill('Alun Davies');
        await expect(instSelect.locator('option[value="P-000017"]')).toHaveCount(1, {
          timeout: 15_000,
        });
        await instSelect.selectOption('P-000017');
      }

      await fePage.locator('#nm-description').fill(matterTitle);
      await fePage.locator('#nm-department').selectOption('work_type.dispute_resolution');
      await fePage
        .locator('#nm-worktype')
        .selectOption('work_type.dispute_resolution_pre_action_correspondence');
      if (!(await fePage.locator('#nm-partner').inputValue())) {
        await fePage.locator('#nm-partner').selectOption({ index: 1 });
      }
      if (!(await fePage.locator('#nm-fee-earner').inputValue())) {
        await fePage.locator('#nm-fee-earner').selectOption({ index: 1 });
      }

      await expect(fePage.getByTestId('draft-missing-key-dates-notice')).toContainText(
        'Limitation date',
        { timeout: 10_000 },
      );

      // Save draft first -> Required key dates panel becomes visible now that draft has an ID
      await fePage.getByRole('button', { name: 'Save draft', exact: true }).first().click();
      await expect(fePage.getByTestId('draft-matter-key-dates-section')).toBeVisible({
        timeout: 20_000,
      });

      // Add opposing party (Ty Glas Development Limited O-000016), run conflict check & submit to Prospective
      const partiesSection = fePage.locator('section[aria-labelledby="card-2-heading"]');
      const addPartyBtn = partiesSection.getByRole('button', { name: 'Add party' });
      if (!(await addPartyBtn.isVisible())) {
        await fePage.locator('#card-2-heading').click();
      }
      const clientCapSelect = partiesSection.locator(
        'select[aria-label="Client\'s role in this matter"]',
      );
      if ((await clientCapSelect.count()) > 0 && !(await clientCapSelect.first().inputValue())) {
        await clientCapSelect.first().selectOption({ index: 1 });
      }
      await addPartyBtn.click();
      await expect(fePage.locator('#nm-party-relationship')).toBeVisible({ timeout: 10_000 });
      await fePage.locator('#nm-party-relationship').selectOption('OP');
      const partyCapSelect = fePage.locator('#nm-party-capacity-select');
      await expect(partyCapSelect).toBeEnabled({ timeout: 10_000 });
      await partyCapSelect.selectOption({ index: 1 });
      await fePage
        .getByRole('searchbox', { name: 'Search existing organisations' })
        .fill('Ty Glas Development Limited');
      const existingOrgSelect = fePage.locator('#nm-party-existing-search');
      await expect(existingOrgSelect.locator('option[value="O-000016"]')).toHaveCount(1, {
        timeout: 10_000,
      });
      await existingOrgSelect.selectOption('O-000016');
      await fePage
        .getByRole('button', { name: /Add Ty Glas Development Limited as party/i })
        .click();

      const conflictSearchSection = fePage.getByRole('region', {
        name: '5 · CONFLICT SEARCH',
      });
      const conflictMaxBtn = conflictSearchSection.getByRole('button', { name: 'Maximise' });
      if ((await conflictMaxBtn.count()) > 0 && (await conflictMaxBtn.first().isVisible())) {
        await conflictMaxBtn.first().click();
      }
      await fePage.getByRole('button', { name: 'Run conflict search' }).first().click();
      await expect(conflictSearchSection).toContainText('Last run', { timeout: 15_000 });

      const sameNoConflictBtns = conflictSearchSection.getByRole('button', {
        name: 'Same – no conflict',
      });
      const matchCount = await sameNoConflictBtns.count();
      for (let i = 0; i < matchCount; i++) {
        const btn = sameNoConflictBtns.nth(i);
        if (await btn.isEnabled()) {
          await btn.click();
        }
      }
      const noteInputs = conflictSearchSection.locator(
        'input[placeholder*="Explain why there is no conflict"]',
      );
      const noteCount = await noteInputs.count();
      for (let i = 0; i < noteCount; i++) {
        await noteInputs.nth(i).fill('Checked prior dispute matter — unrelated claim.');
      }

      const outcomeSection = fePage.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', { name: 'Maximise' });
      if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
        await outcomeMaxBtn.first().click();
      }
      await expect(outcomeSection).toContainText('Cleared by fee earner', { timeout: 15_000 });
      await fePage.getByLabel(/I confirm the parties listed are complete/).check();

      const submitBtn = fePage.getByRole('button', { name: 'Submit', exact: true });
      await expect(submitBtn).toBeEnabled({ timeout: 10_000 });
      await submitBtn.click();

      await expect(fePage.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(fePage).toHaveURL(/\/matters\/(M-\d+)$/, { timeout: 25_000 });
      matterId = fePage.url().match(/\/matters\/(M-\d+)$/)?.[1] ?? '';
      expect(matterId).toMatch(/^M-\d+$/);

      // Overview shows Blocked + missing Limitation date -> click Manage key dates -> add key date -> row clears
      const gatePanel = fePage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toBeVisible({ timeout: 15_000 });
      await expect(gatePanel).toContainText('Blocked');
      await expect(fePage.getByTestId('opening-required-key-dates-row')).toContainText(
        'Limitation date',
      );

      await fePage.getByTestId('go-to-key-dates-tab-btn').click();
      await expect(fePage.getByTestId('key-dates-panel')).toBeVisible({ timeout: 15_000 });
      await expect(fePage.getByTestId('key-dates-opening-gate-banner')).toContainText(
        'Limitation date',
      );

      await fePage.getByTestId('add-key-date-btn').click();
      await fePage.getByRole('button', { name: 'Manual Date Entry' }).click();
      await fePage
        .getByTestId('key-dates-panel')
        .locator('input[type="date"]')
        .first()
        .fill('2028-06-15');
      await fePage.getByRole('button', { name: 'Save Key Date' }).click();
      await expect(fePage.getByTestId('key-dates-panel')).toContainText(
        'Key date "Limitation date" saved',
        { timeout: 15_000 },
      );
      await expect(fePage.getByTestId('key-dates-opening-gate-banner')).toHaveCount(0, {
        timeout: 15_000,
      });

      await fePage.getByRole('tab', { name: 'Overview' }).click();
      await expect(fePage.getByTestId('opening-required-key-dates-row')).toHaveCount(0, {
        timeout: 15_000,
      });
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // ---------------------------------------------------------------------
    // 2. Partner clears remaining Dispute Resolution preconditions via shortest path
    //    (Partner overrides) and opens matter through the UI
    // ---------------------------------------------------------------------
    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      await partnerPage.goto(`/matters/${matterId}`);
      const gatePanel = partnerPage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toBeVisible({ timeout: 15_000 });
      await expect(partnerPage.getByTestId('opening-required-key-dates-row')).toHaveCount(0);

      for (const preKey of ['cdd_complete', 'engagement_signed', 'funds_on_account'] as const) {
        const overrideBtn = partnerPage.getByTestId(`override-precondition-${preKey}-btn`);
        if ((await overrideBtn.count()) > 0 && (await overrideBtn.isVisible())) {
          await overrideBtn.click();
          await partnerPage
            .getByTestId('opening-override-reason-input')
            .fill(`Partner override for ${preKey} during B39 Dispute Resolution opening journey.`);
          await partnerPage.getByTestId('confirm-opening-override-btn').click();
          await expect(partnerPage.getByTestId(`opening-precondition-${preKey}`)).toContainText(
            'Overridden',
            { timeout: 15_000 },
          );
        }
      }

      await expect(gatePanel).toContainText('Ready to open', { timeout: 15_000 });
      await partnerPage.getByTestId('open-prospective-matter-btn').click();
      await expect(gatePanel).toHaveCount(0, { timeout: 20_000 });
      await expect(partnerPage.getByTestId('open-prospective-matter-btn')).toHaveCount(0);
      await expect(partnerPage.locator('main')).toContainText('Opened ', { timeout: 15_000 });

      const matterRepo = new TenantMatterRepository();
      const persisted = await matterRepo.getMatterById<Matter>(
        buildAdminTenantContext(),
        matterId,
        { includeRestricted: true },
      );
      expect(persisted?.matterStatusId).toBe('matter_status.active');
      expect(persisted?.openedAt).toBeTruthy();
      expect(partnerErrors).toEqual([]);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
      await partnerContext.close();
    }
  });

  test('4. R956: Dispute Resolution draft page marks Limitation date not applicable without reload and clears checklist row on submit', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const suffix = `${Date.now().toString(36)}-${Math.floor(Math.random() * 10_000)}`;
    const matterToken = `r956${crypto.randomBytes(4).toString('hex')}`;
    const matterTitle = `Dispute Resolution draft N/A ${matterToken} ${suffix}`;

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      await fePage.goto('/matters/new');
      await expect(fePage.locator('#nm-description')).toBeVisible({ timeout: 15_000 });
      await expect(fePage.getByTestId('draft-matter-key-dates-section')).toHaveCount(0);

      // Select Penarth Estates Ltd (O-000001) as client & Alun Davies as instructing contact
      await fePage.locator('#nm-add-client-btn').click();
      await expect(fePage.locator('#client-lookup-org')).toBeVisible({ timeout: 10_000 });
      await fePage.locator('#client-lookup-org').fill('Penarth Estates');
      const clientCheckbox = fePage.getByLabel('Select Penarth Estates Ltd as client');
      await expect(clientCheckbox).toBeVisible({ timeout: 15_000 });
      await clientCheckbox.check();
      await fePage.getByRole('button', { name: /Add selected as client/i }).click();

      const instSelect = fePage.locator('#nm-instructing');
      if ((await instSelect.count()) > 0 && !(await instSelect.inputValue())) {
        const instSearch = fePage.getByRole('searchbox', {
          name: 'Search instructing contacts',
        });
        await instSearch.fill('Alun Davies');
        await expect(instSelect.locator('option[value="P-000017"]')).toHaveCount(1, {
          timeout: 15_000,
        });
        await instSelect.selectOption('P-000017');
      }

      await fePage.locator('#nm-description').fill(matterTitle);
      await fePage.locator('#nm-department').selectOption('work_type.dispute_resolution');
      await fePage
        .locator('#nm-worktype')
        .selectOption('work_type.dispute_resolution_pre_action_correspondence');
      if (!(await fePage.locator('#nm-partner').inputValue())) {
        await fePage.locator('#nm-partner').selectOption({ index: 1 });
      }
      if (!(await fePage.locator('#nm-fee-earner').inputValue())) {
        await fePage.locator('#nm-fee-earner').selectOption({ index: 1 });
      }

      await expect(fePage.getByTestId('draft-missing-key-dates-notice')).toContainText(
        'Limitation date',
        { timeout: 10_000 },
      );

      // Save draft -> KeyDatesPanel appears and allows marking Limitation date Not applicable on the draft page
      await fePage.getByRole('button', { name: 'Save draft', exact: true }).first().click();
      await expect(fePage.getByTestId('draft-matter-key-dates-section')).toBeVisible({
        timeout: 20_000,
      });

      const naBtn = fePage.getByTestId('mark-kd-na-limitation-btn');
      await expect(naBtn).toBeVisible({ timeout: 15_000 });
      await naBtn.click();
      await fePage
        .getByTestId('kd-na-reason-input')
        .fill('Declaratory pre-action claim; statutory limitation date not applicable.');
      await fePage.getByTestId('kd-na-save-btn').click();

      // Notice and opening-gate banner both disappear reactively without any page reload
      await expect(fePage.getByTestId('draft-missing-key-dates-notice')).toHaveCount(0, {
        timeout: 15_000,
      });
      await expect(fePage.getByTestId('key-dates-opening-gate-banner')).toHaveCount(0, {
        timeout: 15_000,
      });

      // Add opposing party (O-000016), run conflict check, clear matches & submit to Prospective
      const partiesSection = fePage.locator('section[aria-labelledby="card-2-heading"]');
      const addPartyBtn = partiesSection.getByRole('button', { name: 'Add party' });
      if (!(await addPartyBtn.isVisible())) {
        await fePage.locator('#card-2-heading').click();
      }
      const clientCapSelect = partiesSection.locator(
        'select[aria-label="Client\'s role in this matter"]',
      );
      if ((await clientCapSelect.count()) > 0 && !(await clientCapSelect.first().inputValue())) {
        await clientCapSelect.first().selectOption({ index: 1 });
      }
      await addPartyBtn.click();
      await expect(fePage.locator('#nm-party-relationship')).toBeVisible({ timeout: 10_000 });
      await fePage.locator('#nm-party-relationship').selectOption('OP');
      const partyCapSelect = fePage.locator('#nm-party-capacity-select');
      await expect(partyCapSelect).toBeEnabled({ timeout: 10_000 });
      await partyCapSelect.selectOption({ index: 1 });
      await fePage
        .getByRole('searchbox', { name: 'Search existing organisations' })
        .fill('Ty Glas Development Limited');
      const existingOrgSelect = fePage.locator('#nm-party-existing-search');
      await expect(existingOrgSelect.locator('option[value="O-000016"]')).toHaveCount(1, {
        timeout: 10_000,
      });
      await existingOrgSelect.selectOption('O-000016');
      await fePage
        .getByRole('button', { name: /Add Ty Glas Development Limited as party/i })
        .click();

      const conflictSearchSection = fePage.getByRole('region', {
        name: '5 · CONFLICT SEARCH',
      });
      const conflictMaxBtn = conflictSearchSection.getByRole('button', { name: 'Maximise' });
      if ((await conflictMaxBtn.count()) > 0 && (await conflictMaxBtn.first().isVisible())) {
        await conflictMaxBtn.first().click();
      }
      await fePage.getByRole('button', { name: 'Run conflict search' }).first().click();
      await expect(conflictSearchSection).toContainText('Last run', { timeout: 15_000 });

      const sameNoConflictBtns = conflictSearchSection.getByRole('button', {
        name: 'Same – no conflict',
      });
      const matchCount = await sameNoConflictBtns.count();
      for (let i = 0; i < matchCount; i++) {
        const btn = sameNoConflictBtns.nth(i);
        if (await btn.isEnabled()) {
          await btn.click();
        }
      }
      const noteInputs = conflictSearchSection.locator(
        'input[placeholder*="Explain why there is no conflict"]',
      );
      const noteCount = await noteInputs.count();
      for (let i = 0; i < noteCount; i++) {
        await noteInputs.nth(i).fill('Checked prior dispute matter — unrelated claim.');
      }

      const outcomeSection = fePage.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', { name: 'Maximise' });
      if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
        await outcomeMaxBtn.first().click();
      }
      await expect(outcomeSection).toContainText('Cleared by fee earner', { timeout: 15_000 });
      await fePage.getByLabel(/I confirm the parties listed are complete/).check();

      const submitBtn = fePage.getByRole('button', { name: 'Submit', exact: true });
      await expect(submitBtn).toBeEnabled({ timeout: 10_000 });
      await submitBtn.click();

      await expect(fePage.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(fePage).toHaveURL(/\/matters\/(M-\d+)$/, { timeout: 25_000 });

      // Prospective opening checklist appears with no opening-required-key-dates-row
      await expect(fePage.getByTestId('matter-opening-gate-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(fePage.getByTestId('opening-required-key-dates-row')).toHaveCount(0);
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }
  });
});
