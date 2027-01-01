import { expect, test } from '@playwright/test';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantMatterHandoverRepository } from '../core/src/tenancy/matterHandoverRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import type { Matter } from '../src/domain/types';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

function buildPartnerE2eTenantContext() {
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
      roles: ['partner', 'fee_earner'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: 'e2e-s206a-interactive-handover',
  });
}

test.describe('S2-06a: Interactive matter handover and opened-matter ownership controls', () => {
  test('locks populated roles on opened matter edit form, allows team edit, proposes handover with notice, blocks ordinary edit on handover_accept task, and accepts handover', async ({
    browser,
  }) => {
    const ctx = buildPartnerE2eTenantContext();
    const matterRepo = new TenantMatterRepository();
    const hoRepo = new TenantMatterHandoverRepository();
    const matters = await matterRepo.listAllMattersUnfiltered<Matter>(ctx);

    // M-000013 is an active Real Estate matter with P-000001 in all three roles
    // and P-000002 (fee_earner seed actor) in the same department.
    const targetMatter =
      matters.find(
        (m) =>
          m.id === 'M-000013' &&
          m.matterNumber &&
          !m.matterNumber.startsWith('DRAFT') &&
          !m.isStaffMatter &&
          !m.hasEthicalWall,
      ) ??
      matters.find(
        (m) =>
          m.matterNumber &&
          !m.matterNumber.startsWith('DRAFT') &&
          m.matterStatusId === 'matter_status.active' &&
          !m.isStaffMatter &&
          !m.hasEthicalWall &&
          m.responsiblePartnerId &&
          m.leadFeeEarnerId &&
          m.practiceAreaId,
      );
    expect(targetMatter).toBeDefined();

    // Ensure no stale open proposal exists before running
    const existingOpen = await hoRepo.getOpenProposalForMatter(ctx, targetMatter!.id);
    if (existingOpen) {
      await hoRepo.withTenantTransaction(ctx, (tx) =>
        hoRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
          handoverId: existingOpen.id,
          actorId: 'P-000001',
          decisionNote: 'Cleaned up before E2E run.',
        }),
      );
    }

    let createdHandoverId: string | null = null;
    try {
      // 1. Fee earner sees populated partner & fee earner locked on opened matter edit form,
      //    while team member search remains editable.
      const feActor = ROLE_SEED_ACTORS.find((a) => a.stateKey === 'fee_earner');
      expect(feActor).toBeDefined();
      const feContext = await browser.newContext({
        storageState: storageStatePathFor('fee_earner'),
      });
      const fePage = await feContext.newPage();
      await fePage.goto(`/matters/${targetMatter!.id}/edit`);
      await expect(fePage.locator('#nm-partner')).toBeDisabled();
      await expect(fePage.locator('#nm-fee-earner')).toBeDisabled();
      await expect(fePage.locator('#nm-team-employee-search')).toBeEnabled();
      await feContext.close();

      // 2. Partner proposes handover on matter profile and sees hidden-items notice
      const partnerContext = await browser.newContext({
        storageState: storageStatePathFor('partner'),
      });
      const partnerPage = await partnerContext.newPage();
      await partnerPage.goto(`/matters/${targetMatter!.id}`);
      const openBtn = partnerPage.getByTestId('open-handover-drawer-btn');
      await expect(openBtn).toBeVisible();
      await openBtn.click();

      const drawer = partnerPage.getByTestId('matter-handover-drawer');
      await expect(drawer).toBeVisible();
      await expect(partnerPage.getByTestId('handover-hidden-items-notice')).toHaveText(
        "Open items you can't view may also move",
      );

      // Select fee_earner seed actor (P-000002) if eligible in dropdown
      const recipientSelect = partnerPage.getByTestId('handover-recipient-select');
      const feOptionCount = await recipientSelect
        .locator(`option[value="${feActor!.personId}"]`)
        .count();
      expect(feOptionCount).toBe(1);
      await recipientSelect.selectOption(feActor!.personId);
      await partnerPage
        .getByTestId('handover-note-input')
        .fill('E2E handover note for review');
      await partnerPage.getByTestId('handover-submit-btn').click();

      await expect(partnerPage.getByTestId('matter-active-handover-banner')).toBeVisible();
      const createdHo = await hoRepo.getOpenProposalForMatter(ctx, targetMatter!.id);
      expect(createdHo).not.toBeNull();
      expect(createdHo?.acceptanceTaskId).toBeTruthy();
      createdHandoverId = createdHo!.id;

      // Verify proposer sees acceptance task with ordinary edit controls blocked
      await partnerPage.goto(`/tasks/${createdHo!.acceptanceTaskId}`);
      await expect(partnerPage.getByTestId('handover-accept-task-notice')).toBeVisible();
      await expect(partnerPage.getByRole('button', { name: 'Complete task' })).toHaveCount(0);
      await partnerContext.close();

      // 3. Incoming fee earner accepts the handover via the handover_accept task
      const recipientContext = await browser.newContext({
        storageState: storageStatePathFor('fee_earner'),
      });
      const recipientPage = await recipientContext.newPage();
      await recipientPage.goto(`/tasks/${createdHo!.acceptanceTaskId}`);
      await expect(recipientPage.getByTestId('handover-accept-task-notice')).toBeVisible();
      await expect(recipientPage.getByRole('button', { name: 'Complete task' })).toHaveCount(0);
      const acceptBtn = recipientPage.getByTestId('task-handover-accept-btn');
      await expect(acceptBtn).toBeVisible();
      await acceptBtn.click();

      // Reload wait until accepted handover is reflected in DB
      await expect
        .poll(async () => {
          const row = await hoRepo.getHandoverById(ctx, createdHo!.id);
          return row?.status ?? null;
        })
        .toBe('accepted');
      await recipientContext.close();

      // Verify old owner sees matter with updated leadFeeEarnerId and no open banner
      const verifyCtx = await browser.newContext({
        storageState: storageStatePathFor('partner'),
      });
      const verifyPage = await verifyCtx.newPage();
      await verifyPage.goto(`/matters/${targetMatter!.id}`);
      await expect(verifyPage.getByTestId('matter-active-handover-banner')).toHaveCount(0);
      const updatedMatter = await matterRepo.getMatterById<Matter>(ctx, targetMatter!.id);
      expect(updatedMatter?.leadFeeEarnerId).toBe(feActor!.personId);
      await verifyCtx.close();

      createdHandoverId = null;
    } finally {
      if (createdHandoverId) {
        const stillOpen = await hoRepo.getOpenProposalForMatter(ctx, targetMatter!.id);
        if (stillOpen) {
          await hoRepo.withTenantTransaction(ctx, (tx) =>
            hoRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
              handoverId: stillOpen.id,
              actorId: 'P-000001',
              decisionNote: 'Cleaned up after E2E run.',
            }),
          );
        }
      }
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});
