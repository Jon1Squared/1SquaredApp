import { expect, test } from '@playwright/test';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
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
    correlationId: 'e2e-s207-estimate-history',
  });
}

test.describe('S2-07: Estimate history, approval, client agreement & secretary view', () => {
  test.afterAll(async () => {
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  test('revises an estimate with reason, waits for client agreement on a higher cap, records client agreement, and shows history without WIP/PMS to legal secretary', async ({
    browser,
  }) => {
    const ctx = buildE2eContext();
    const matterRepo = new TenantMatterRepository();
    const matter = await matterRepo.getMatterById<Matter>(ctx, 'M-000003', {
      includeRestricted: true,
    });
    expect(matter).not.toBeNull();

    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();

    try {
      await partnerPage.goto(`/matters/${matter!.id}?tab=overview`);
      const panel = partnerPage.getByTestId('estimate-history-panel');
      await expect(panel).toBeVisible();

      // Open Revise estimate form and verify free-text reason visibility notice
      await panel.getByRole('button', { name: 'Revise estimate' }).click();
      await expect(
        panel.getByText("Everyone who can view this matter's fee terms can read this reason."),
      ).toBeVisible();

      // Submit a higher cap (triggers Awaiting client agreement)
      await panel.getByLabel('Fee estimate ex-VAT (£)').fill('165000');
      await panel.getByLabel('Agreed cap / fixed fee ex-VAT (£)').fill('195000');
      await panel
        .getByLabel(/Reason for change/)
        .fill('E2E extended disclosure scope.');
      await panel.getByRole('button', { name: 'Save revised estimate' }).click();

      const waitingClientBanner = partnerPage.getByTestId('estimate-awaiting-client');
      await expect(waitingClientBanner).toBeVisible();
      await expect(waitingClientBanner).toContainText('Awaiting client agreement');

      // Record client agreement -> activates
      await waitingClientBanner
        .getByPlaceholder('Client response note')
        .fill('Client confirmed by email.');
      await waitingClientBanner
        .getByRole('button', { name: 'Record client agreement' })
        .click();

      await expect(waitingClientBanner).toBeHidden();
      await expect(panel).toContainText('£195,000.00');
    } finally {
      await partnerContext.close();
    }

    // Legal secretary sees estimate history panel on M-000001 WITHOUT PMS figures
    const lsContext = await browser.newContext({
      storageState: storageStatePathFor('legal_secretary'),
    });
    const lsPage = await lsContext.newPage();
    try {
      await lsPage.goto('/matters/M-000001?tab=overview');
      const lsPanel = lsPage.getByTestId('estimate-history-panel');
      await expect(lsPanel).toBeVisible();
      await expect(lsPanel).toContainText('Estimate history');
      await expect(lsPanel).not.toContainText('Unbilled WIP');
      await expect(lsPanel).not.toContainText('PMS accepted estimate');
    } finally {
      await lsContext.close();
    }

    // Fee earner submits a new estimate above threshold -> Partner approves waiting estimate
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    try {
      await fePage.goto('/matters/M-000001?tab=overview');
      const fePanel = fePage.getByTestId('estimate-history-panel');
      await expect(fePanel).toBeVisible();
      await fePanel.getByRole('button', { name: 'Revise estimate' }).click();
      await fePanel.getByLabel('Fee estimate ex-VAT (£)').fill('75000');
      await fePanel.getByLabel('Agreed cap / fixed fee ex-VAT (£)').fill('75000');
      await fePanel
        .getByLabel(/Reason for change/)
        .fill('E2E high-value revision awaiting partner approval.');
      await fePanel.getByRole('button', { name: 'Save revised estimate' }).click();
      await expect(fePage.getByTestId('estimate-awaiting-approval')).toBeVisible();
    } finally {
      await feContext.close();
    }

    const approverContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const approverPage = await approverContext.newPage();
    try {
      await approverPage.goto('/matters/M-000001?tab=overview');
      const approvalBanner = approverPage.getByTestId('estimate-awaiting-approval');
      await expect(approvalBanner).toBeVisible();
      await approvalBanner.getByRole('button', { name: 'Approve estimate' }).click();
      await expect(approvalBanner).toBeHidden();

      // R1231: Raising fixed-fee M-000001 (£8,500 / £9,000 -> £75,000 / £75,000) waits for client agreement
      const m1ClientBanner = approverPage.getByTestId('estimate-awaiting-client');
      await expect(m1ClientBanner).toBeVisible();
      await m1ClientBanner
        .getByPlaceholder('Client response note')
        .fill('Client agreed £75,000 fixed fee.');
      await m1ClientBanner.getByRole('button', { name: 'Record client agreement' }).click();
      await expect(m1ClientBanner).toBeHidden();

      // R1238: Lower fixed-fee revision (£70,000 / £70,000) activates immediately with "Awaiting client confirmation"
      const m1Panel = approverPage.getByTestId('estimate-history-panel');
      await m1Panel.getByRole('button', { name: 'Revise estimate' }).click();
      await m1Panel.getByLabel('Fee estimate ex-VAT (£)').fill('70000');
      await m1Panel.getByLabel('Agreed cap / fixed fee ex-VAT (£)').fill('70000');
      await m1Panel.getByLabel(/Reason for change/).fill('Agreed fee reduction to £70,000.');
      await m1Panel.getByRole('button', { name: 'Save revised estimate' }).click();
      const awaitingConfirmBadge = approverPage.getByTestId('estimate-active-awaiting-confirmation');
      await expect(awaitingConfirmBadge).toBeVisible();
      const activeControls = approverPage.getByTestId('estimate-active-client-controls');
      await expect(activeControls).toBeVisible();
      await activeControls
        .getByPlaceholder('Client response note')
        .fill('Confirmed active estimate by phone.');
      await activeControls.getByRole('button', { name: 'Record client agreement' }).click();
      await expect(awaitingConfirmBadge).toBeHidden();

      // R1237: Finance tab on PMS-linked M-000001 shows 1Squared authoritative budget and PMS comparison
      await approverPage.goto('/matters/M-000001?tab=finance');
      await expect(approverPage.locator('body')).toContainText('£70,000');
      await expect(approverPage.locator('body')).toContainText(/1Squared.*vs PMS|PMS accepted/i);

      // R1232: Disbursement-only edit on /matters/M-000003/edit shows reason box and saves cleanly
      await approverPage.goto('/matters/M-000003/edit');
      await approverPage.locator('#card-costs-heading').click();
      const disbDesc = approverPage.getByPlaceholder(/Add disbursement description/i);
      await expect(disbDesc).toBeVisible();
      await disbDesc.fill('Land Registry search fee');
      await approverPage.getByPlaceholder('Amount (£)').fill('250');
      await approverPage.getByRole('button', { name: 'Add disbursement' }).click();
      const reasonBox = approverPage.locator('#nm-estimate-change-reason');
      await expect(reasonBox).toBeVisible();
      await reasonBox.fill('Adding Land Registry disbursement fee via edit form.');
      await approverPage.getByRole('button', { name: /Save changes/i }).click();
      await approverPage.waitForURL(/\/matters\/M-000003(?:\?|$)/);
    } finally {
      await approverContext.close();
    }
  });
});
