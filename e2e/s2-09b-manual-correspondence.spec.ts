import crypto from 'node:crypto';
import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantCorrespondenceRepository } from '../core/src/tenancy/correspondenceRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import type { Matter } from '../src/domain/types';
import { storageStatePathFor } from './global-setup';

function buildE2eContext() {
  process.env.PLATFORM_HOSTING_MODE ??= 'multi_tenant';
  process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
  process.env.PLATFORM_POSTGRES_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';

  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000001',
      tenantId: 'not-a-law-firm',
      email: 'rhian.morgan@notalawfirm.example',
      name: 'Rhian Morgan',
      roles: ['partner', 'admin'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: 'e2e-s209b-manual-correspondence',
  });
}

test.describe('S2-09b: Manual correspondence, uploads, misfiled/refiling, and search deep-links', () => {
  test.afterAll(async () => {
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  test('logs manual entry with PDF and .eml, downloads safely, searches & opens older entry pinned at top, flags misfiled, refiles by matter number, and restricts legal secretary from costs_update', async ({
    browser,
  }) => {
    const ctx = buildE2eContext();
    const matterRepo = new TenantMatterRepository();
    const corrRepo = new TenantCorrespondenceRepository();

    const matters = (await matterRepo.listAllMattersUnfiltered<Matter>(ctx)).filter(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    );
    const matterA = matters[0]!;
    const matterB = matters[1]!;
    const suffix = Date.now();
    const manualSubject = `E2E Manual Call ${suffix}`;
    const olderSubject = `E2E Older Search Entry ${suffix}`;
    const costsSubject = `ZxcvCostsOnly${crypto.randomBytes(6).toString('hex')}`;

    // Seed an older entry genuinely outside the 100 most recent, 101 newer entries, and a costs_update entry
    let olderEntryId = '';
    await corrRepo.withTenantTransaction(ctx, async (tx) => {
      const older = await corrRepo.insertManualEntryInTx(ctx, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterA.id,
        subject: olderSubject,
        summary: 'Historic archive letter',
        bodyText: 'Historic body text for deep link test.',
        senderDisplay: 'Client Archive',
        occurredAt: '2020-01-15T10:00:00.000Z',
        loggedById: 'P-000001',
      });
      olderEntryId = older.entry.id;

      await tx.query(
        `INSERT INTO public.correspondence_entries (
           tenant_id, id, entry_source, channel, direction, category,
           matter_id, subject, summary, body_text, sender_display,
           recipients_json, linked_person_ids_json, linked_organisation_ids_json,
           occurred_at, logged_by_id, delivery_status
         )
         SELECT
           $1,
           'COR-E2E-NEW-' || $3 || '-' || lpad(g::text, 3, '0'),
           'manual',
           'phone',
           'inbound',
           'general',
           $2,
           'E2E filler entry ' || g,
           '',
           '',
           'Filler Sender',
           '[]'::jsonb,
           '[]'::jsonb,
           '[]'::jsonb,
           NOW() - ((g || ' minutes')::interval),
           'P-000001',
           'logged'
         FROM generate_series(1, 101) AS g`,
        [ctx.tenantId, matterA.id, String(suffix)],
      );

      await corrRepo.insertManualEntryInTx(ctx, tx, {
        channel: 'letter',
        direction: 'outbound',
        category: 'costs_update',
        matterId: matterA.id,
        subject: costsSubject,
        bodyText: 'Confidential costs update.',
        senderDisplay: 'Rhian Morgan',
        occurredAt: '2026-11-01T10:00:00.000Z',
        loggedById: 'P-000001',
      });
    });

    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const page = await partnerContext.newPage();

    try {
      await page.goto(`/matters/${matterA.id}?tab=correspondence`, {
        waitUntil: 'networkidle',
      });
      await expect(page.getByTestId('correspondence-log-panel')).toBeVisible();
      await expect(page.getByTestId('correspondence-truncated-notice')).toBeVisible();
      await expect(page.getByText(olderSubject)).toHaveCount(0);

      // Open Log correspondence modal and upload PDF + .eml
      await page.getByTestId('correspondence-log-open-btn').click();
      await page.getByLabel('Subject').fill(manualSubject);
      await page.getByLabel(/Summary/).fill('Client sent email thread and signed PDF.');
      await page.getByLabel(/Message text/).fill('Plain text summary of call.');

      const fileInput = page.locator('input[type="file"]');
      await fileInput.setInputFiles([
        {
          name: `signed-${suffix}.pdf`,
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF-1.4\n% E2E manual PDF\n%%EOF\n'),
        },
        {
          name: `thread-${suffix}.eml`,
          mimeType: 'application/octet-stream',
          buffer: Buffer.from(
            'From: client@example.test\r\nTo: firm@example.test\r\nSubject: E2E EML\r\n\r\nHello.\r\n',
          ),
        },
      ]);

      await page.getByTestId('correspondence-log-submit-btn').click();
      await expect(page.getByText(manualSubject)).toBeVisible({ timeout: 15_000 });

      // Safe download check on uploaded PDF
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: new RegExp(`Download signed-${suffix}\\.pdf`) }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toContain(`signed-${suffix}.pdf`);
      const dlPath = await download.path();
      expect(dlPath && fs.existsSync(dlPath)).toBe(true);

      // Search for the older entry and open via global search link (?tab=correspondence&entry=COR-...)
      const searchInput = page.getByRole('combobox', { name: 'Global search' }).first();
      await searchInput.fill(olderSubject);
      const olderLink = page.getByRole('option').filter({ hasText: olderSubject }).first();
      await expect(olderLink).toBeVisible({ timeout: 10_000 });
      await olderLink.click();

      await page.waitForURL(new RegExp(`/matters/${matterA.id}\\?tab=correspondence&entry=${olderEntryId}`));
      await expect(page.getByTestId(`correspondence-from-search-${olderEntryId}`)).toBeVisible();

      // Flag the older entry as misfiled with reason, then refile to matterB
      await page.getByTestId(`correspondence-flag-misfiled-${olderEntryId}`).click();
      await expect(page.getByText(/Everyone who can see this entry can read this reason/i)).toBeVisible();
      await page.getByLabel(/Reason/).fill('Filed on wrong matter during test');
      await page.getByTestId('correspondence-misfiled-submit-btn').click();
      await expect(page.getByTestId(`correspondence-misfiled-badge-${olderEntryId}`)).toBeVisible({
        timeout: 15_000,
      });

      await page.getByTestId(`correspondence-refile-${olderEntryId}`).click();
      await page.getByLabel('Matter number').fill(`  ${matterB.matterNumber.toLowerCase()}  `);
      await page.getByTestId('correspondence-refile-submit-btn').click();
      await expect(page.getByTestId(`correspondence-refiled-link-${olderEntryId}`)).toBeVisible({
        timeout: 15_000,
      });

      // Navigate to the refiled copy and confirm it shows "Refiled copy" and "Logged"
      await page.getByTestId(`correspondence-refiled-link-${olderEntryId}`).click();
      await expect(page.getByText('Refiled copy').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Logged').first()).toBeVisible();
      // Positive control: partner can find the costs_update entry via global search
      await page.getByRole('button', { name: 'Clear search' }).click().catch(() => {});
      const partnerCostsSearch = page.getByRole('combobox', { name: 'Global search' }).first();
      await partnerCostsSearch.fill(costsSubject);
      await expect(
        page.getByRole('option').filter({ hasText: costsSubject }).first(),
      ).toBeVisible({ timeout: 10_000 });
    } finally {
      await partnerContext.close();
    }

    // Legal secretary cannot see or find costs_update via search or modal category picker
    const secContext = await browser.newContext({
      storageState: storageStatePathFor('legal_secretary'),
    });
    const secPage = await secContext.newPage();
    try {
      await secPage.goto(`/matters/${matterA.id}?tab=correspondence`, {
        waitUntil: 'networkidle',
      });
      await expect(secPage.getByText(costsSubject)).toHaveCount(0);

      await secPage.getByTestId('correspondence-log-open-btn').click();
      await expect(secPage.getByLabel('Category')).not.toContainText('Costs update');
      await secPage.getByRole('button', { name: 'Cancel' }).click();

      const secSearch = secPage.getByRole('combobox', { name: 'Global search' }).first();
      await secSearch.fill(costsSubject);
      await expect(secPage.getByText(/No matching permitted records/i)).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      await secContext.close();
    }
  });

  test('R1208: switches to Correspondence tab on same-page search navigation and tolerates duplicate entry params', async ({
    browser,
  }) => {
    const ctx = buildE2eContext();
    const matterRepo = new TenantMatterRepository();
    const corrRepo = new TenantCorrespondenceRepository();

    const matters = (await matterRepo.listAllMattersUnfiltered<Matter>(ctx)).filter(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    );
    const matterA = matters[0]!;
    const matterEntrySubject = `MatTabSwitch${crypto.randomBytes(5).toString('hex')}`;
    const enqEntrySubject = `EnqTabSwitch${crypto.randomBytes(5).toString('hex')}`;
    let matterEntryId = '';
    let targetEnquiryId = '';
    let enqEntryId = '';

    await corrRepo.withTenantTransaction(ctx, async (tx) => {
      const mEntry = await corrRepo.insertManualEntryInTx(ctx, tx, {
        channel: 'letter',
        direction: 'inbound',
        category: 'general',
        matterId: matterA.id,
        subject: matterEntrySubject,
        summary: 'Matter same-page tab switch test',
        bodyText: 'Plain body.',
        senderDisplay: 'Client',
        occurredAt: '2026-10-02T10:00:00.000Z',
        loggedById: 'P-000001',
      });
      matterEntryId = mEntry.entry.id;

      const enqRow = await tx.query<{ id: string }>(
        `SELECT id FROM public.enquiries
          WHERE tenant_id = $1
            AND status <> 'Draft'
            AND anonymised_at IS NULL
            AND converted_matter_id IS NULL
          ORDER BY id ASC
          LIMIT 1`,
        [ctx.tenantId],
      );
      targetEnquiryId = enqRow.rows[0]!.id;
      const eEntry = await corrRepo.insertManualEntryInTx(ctx, tx, {
        channel: 'phone',
        direction: 'inbound',
        category: 'enquiry',
        enquiryId: targetEnquiryId,
        subject: enqEntrySubject,
        summary: 'Enquiry same-page tab switch test',
        bodyText: 'Plain body.',
        senderDisplay: 'Prospect',
        occurredAt: '2026-10-01T10:00:00.000Z',
        loggedById: 'P-000001',
      });
      enqEntryId = eEntry.entry.id;
    });

    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const page = await partnerContext.newPage();
    try {
      // Open matterA on Overview (no ?tab=correspondence), pick entry from search,
      // confirm Correspondence tab opens without full reload, and manual tab click sticks.
      await page.goto(`/matters/${matterA.id}`, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('correspondence-log-panel')).toHaveCount(0);
      const matterSamePageSearch = page.getByRole('combobox', { name: 'Global search' }).first();
      await matterSamePageSearch.fill(matterEntrySubject);
      const matterSamePageHit = page.getByRole('option').filter({ hasText: matterEntrySubject }).first();
      await expect(matterSamePageHit).toBeVisible({ timeout: 10_000 });
      await matterSamePageHit.click();
      await expect(page.getByTestId(`correspondence-from-search-${matterEntryId}`)).toBeVisible({
        timeout: 10_000,
      });
      await page.getByRole('tab', { name: 'Overview' }).click();
      await expect(page.getByTestId('correspondence-log-panel')).toHaveCount(0);

      // Open saved enquiry on Contact tab, pick its entry from search, confirm tab switches.
      await page.goto(`/enquiries/${targetEnquiryId}`, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('correspondence-log-panel')).toHaveCount(0);
      const enqSamePageSearch = page.getByRole('combobox', { name: 'Global search' }).first();
      await enqSamePageSearch.fill(enqEntrySubject);
      const enqSamePageHit = page.getByRole('option').filter({ hasText: enqEntrySubject }).first();
      await expect(enqSamePageHit).toBeVisible({ timeout: 10_000 });
      await enqSamePageHit.click();
      await expect(page.getByTestId(`correspondence-from-search-${enqEntryId}`)).toBeVisible({
        timeout: 10_000,
      });

      // Duplicate entry query parameter uses the first value and does not fail.
      await page.goto(
        `/matters/${matterA.id}?tab=correspondence&entry=${matterEntryId}&entry=COR-DUPLICATE`,
        { waitUntil: 'networkidle' },
      );
      await expect(page.getByTestId(`correspondence-from-search-${matterEntryId}`)).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      await partnerContext.close();
    }
  });
});
