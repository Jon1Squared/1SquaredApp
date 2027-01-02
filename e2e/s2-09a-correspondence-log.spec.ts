import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { LocalTenantStorageProvider } from '../core/src/tenancy/blobStorage';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantIntakeQuoteRepository } from '../core/src/tenancy/intakeQuoteRepository';
import { TenantCorrespondenceRepository } from '../core/src/tenancy/correspondenceRepository';
import { TenantOutboxRepository } from '../core/src/tenancy/outboxRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import type { Enquiry, Matter, Quote } from '../src/domain/types';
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
    correlationId: 'e2e-s209a-correspondence',
  });
}

test.describe('S2-09a: Read-only Correspondence tabs on Matter, Enquiry, and Quote', () => {
  test('renders plain delivery status (never Sent when queued), deployment-start note, zero hidden counts, safe PDF download, and legal secretary category visibility', async ({
    browser,
  }) => {
    const ctx = buildE2eContext();
    const matterRepo = new TenantMatterRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const outboxRepo = new TenantOutboxRepository();
    const corrRepo = new TenantCorrespondenceRepository();

    const matter = (await matterRepo.listAllMattersUnfiltered<Matter>(ctx)).find(
      (m) => !m.isStaffMatter && !m.hasEthicalWall,
    )!;
    const enquiry = (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctx)).find(
      (e) => !e.convertedMatterId && e.status !== 'Draft',
    )!;
    const quote = (await intakeRepo.listAllQuotesUnfiltered<Quote>(ctx))[0]!;

    const suffix = Date.now();
    const storage = new LocalTenantStorageProvider({
      environment: 'test',
      tokenSigningKey:
        process.env.PLATFORM_BLOB_SIGNING_KEY || 'test-only-ephemeral-blob-signing-key-not-for-prod',
    });
    const pdfBlob = await storage.putObject(ctx, {
      category: 'correspondence',
      objectId: `e2e-s209a-${suffix}`,
      fileName: `e2e-quote-${suffix}.pdf`,
      contentType: 'application/pdf',
      bytes: new Uint8Array(Buffer.from('%PDF-1.4\n% E2E quote PDF\n%%EOF\n')),
    });

    await corrRepo.withTenantTransaction(ctx, async (tx) => {
      const mOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-m-${suffix}`,
        templateKey: 'engagement.client_care',
        recipients: { to: ['client-e2e@example.test'] },
        subject: `E2E Client Care ${suffix}`,
        htmlBody: '<p>Client care body</p>',
        textBody: 'Client care body',
        matterId: matter.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: mOut.record.id,
        outboxTemplateKey: 'engagement.client_care',
        category: 'client_care',
        matterId: matter.id,
        subject: `E2E Client Care ${suffix}`,
        bodyText: 'Client care body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['client-e2e@example.test'],
        loggedById: 'P-000001',
      });

      const mqOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-mq-${suffix}`,
        templateKey: 'quote.send',
        recipients: { to: ['quote-m-e2e@example.test'] },
        subject: `E2E Matter Quote ${suffix}`,
        htmlBody: '<p>Quote body</p>',
        textBody: 'Quote body',
        matterId: matter.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: mqOut.record.id,
        outboxTemplateKey: 'quote.send',
        category: 'quote',
        matterId: matter.id,
        subject: `E2E Matter Quote ${suffix}`,
        bodyText: 'Quote body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['quote-m-e2e@example.test'],
        loggedById: 'P-000001',
        attachments: [
          {
            storageMode: 'correspondence_blob',
            storageProvider: pdfBlob.storageProvider,
            storageKey: pdfBlob.blobKey,
            fileName: `e2e-quote-${suffix}.pdf`,
            mimeType: 'application/pdf',
            sizeBytes: pdfBlob.sizeBytes,
            sha256: pdfBlob.sha256,
            scanStatus: 'clean',
          },
        ],
      });

      const mmOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-mm-${suffix}`,
        templateKey: 'money_on_account.request',
        recipients: { to: ['moa-m-e2e@example.test'] },
        subject: `E2E Matter MOA ${suffix}`,
        htmlBody: '<p>MOA body</p>',
        textBody: 'MOA body',
        matterId: matter.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: mmOut.record.id,
        outboxTemplateKey: 'money_on_account.request',
        category: 'money_on_account',
        matterId: matter.id,
        subject: `E2E Matter MOA ${suffix}`,
        bodyText: 'MOA body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['moa-m-e2e@example.test'],
        loggedById: 'P-000001',
      });

      const mcOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-mc-${suffix}`,
        templateKey: 'enquiry.email',
        recipients: { to: ['costs-m-e2e@example.test'] },
        subject: `E2E Hidden Costs Update ${suffix}`,
        htmlBody: '<p>Costs update body</p>',
        textBody: 'Costs update body',
        matterId: matter.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: mcOut.record.id,
        outboxTemplateKey: 'enquiry.email',
        category: 'costs_update',
        matterId: matter.id,
        subject: `E2E Hidden Costs Update ${suffix}`,
        bodyText: 'Costs update body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['costs-m-e2e@example.test'],
        loggedById: 'P-000001',
      });

      const eOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-e-${suffix}`,
        templateKey: 'enquiry.email',
        recipients: { to: ['enq-e2e@example.test'] },
        subject: `E2E Enquiry ${suffix}`,
        htmlBody: '<p>Enquiry body</p>',
        textBody: 'Enquiry body',
        enquiryId: enquiry.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: eOut.record.id,
        outboxTemplateKey: 'enquiry.email',
        category: 'enquiry',
        enquiryId: enquiry.id,
        subject: `E2E Enquiry ${suffix}`,
        bodyText: 'Enquiry body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['enq-e2e@example.test'],
        loggedById: 'P-000001',
      });

      const qOut = await outboxRepo.enqueueEmailInTx(tx, ctx, {
        idempotencyKey: `e2e-s209a-q-${suffix}`,
        templateKey: 'quote.send',
        recipients: { to: ['quote-e2e@example.test'] },
        subject: `E2E Quote ${suffix}`,
        htmlBody: '<p>Quote body</p>',
        textBody: 'Quote body',
        quoteId: quote.id,
        createdByPersonId: 'P-000001',
        correlationId: ctx.correlationId,
      });
      await corrRepo.insertAutoOutboxEntryInTx(ctx, tx, {
        outboxId: qOut.record.id,
        outboxTemplateKey: 'quote.send',
        category: 'quote',
        quoteId: quote.id,
        subject: `E2E Quote ${suffix}`,
        bodyText: 'Quote body',
        senderDisplay: 'Rhian Morgan',
        recipients: ['quote-e2e@example.test'],
        loggedById: 'P-000001',
      });
    });

    const adminContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const page = await adminContext.newPage();

    // Matter Correspondence tab (no count in tab title)
    await page.goto(`/matters/${matter.id}`);
    const matterTab = page.getByTestId('matter-tab-correspondence');
    await expect(matterTab).toHaveText('Correspondence');
    await matterTab.click();
    const panel = page.getByTestId('correspondence-log-panel');
    await expect(panel).toContainText(`E2E Client Care ${suffix}`);
    await expect(panel).toContainText(`E2E Matter Quote ${suffix}`);
    await expect(panel).toContainText(`E2E Matter MOA ${suffix}`);
    await expect(panel).toContainText('Waiting to be sent');
    await expect(panel).toContainText('starts from deployment onwards');

    // Enquiry Correspondence tab
    await page.goto(`/enquiries/${enquiry.id}`);
    await page.getByTestId('enquiry-tab-correspondence').click();
    await expect(page.getByTestId('correspondence-log-panel')).toContainText(
      `E2E Enquiry ${suffix}`,
    );

    // Quote Correspondence tab
    await page.goto(`/quotes/${quote.id}`);
    await page.getByTestId('quote-tab-correspondence').click();
    await expect(page.getByTestId('correspondence-log-panel')).toContainText(
      `E2E Quote ${suffix}`,
    );
    await adminContext.close();

    // Legal secretary sees quote & MOA emails, NOT costs_update
    const secContext = await browser.newContext({
      storageState: storageStatePathFor('legal_secretary'),
    });
    const secPage = await secContext.newPage();
    await secPage.goto(`/matters/${matter.id}`);
    await secPage.getByTestId('matter-tab-correspondence').click();
    const secPanel = secPage.getByTestId('correspondence-log-panel');
    await expect(secPanel).toContainText(`E2E Matter Quote ${suffix}`);
    await expect(secPanel).toContainText(`E2E Matter MOA ${suffix}`);
    await expect(secPanel).not.toContainText(`E2E Hidden Costs Update ${suffix}`);
    await secContext.close();

    // R1192: Send one real quote through the UI and download its PDF from the Correspondence tab
    const draftQuote = (await intakeRepo.listAllQuotesUnfiltered<Quote>(ctx)).find(
      (q) => q.status === 'Draft',
    )!;
    expect(draftQuote).toBeTruthy();
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
      acceptDownloads: true,
    });
    const fePage = await feContext.newPage();
    await fePage.goto(`/quotes/${draftQuote.id}`);
    await fePage.getByTestId('quote-send-email-open-btn').click();
    const emailInput = fePage.getByTestId('quote-send-email-input');
    if (!(await emailInput.inputValue()).trim()) {
      await emailInput.fill(`e2e-quote-send-${suffix}@example.test`);
    }
    await fePage.getByTestId('quote-send-email-submit-btn').click();
    await expect(fePage.getByTestId('quote-outbox-queued-banner')).toBeVisible({
      timeout: 15_000,
    });
    await fePage.getByTestId('quote-tab-correspondence').click();
    const corrPanel = fePage.getByTestId('correspondence-log-panel');
    const dlBtn = corrPanel.locator('[data-testid^="correspondence-download-"]').first();
    await expect(dlBtn).toBeVisible({ timeout: 15_000 });
    const [download] = await Promise.all([
      fePage.waitForEvent('download'),
      dlBtn.click(),
    ]);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    const dlBytes = fs.readFileSync(dlPath!);
    expect(dlBytes.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    await feContext.close();

    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });
});
