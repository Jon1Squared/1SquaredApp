import { expect, test } from '@playwright/test';
import { createDirectMigrationClient, resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantPartyRepository } from '../core/src/tenancy/partyRepository';
import { TenantMatterHandoverRepository } from '../core/src/tenancy/matterHandoverRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import { createDefaultEmploymentRecord } from '../src/domain/employment';
import type { Person } from '../src/domain/types';
import { storageStatePathFor } from './global-setup';

function buildAdminE2eContext() {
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
    correlationId: 'e2e-s206b-leaver-handover',
  });
}

test.describe('S2-06b: Unified leaver handover panel and confirmation task', () => {
  test('shows leaver handover preview with hidden notice, runs handover after confirmation, and replacement confirms via protected task', async ({
    browser,
  }) => {
    const ctx = buildAdminE2eContext();
    const partyRepo = new TenantPartyRepository();
    const hoRepo = new TenantMatterHandoverRepository();
    const allPeople = await partyRepo.listAllPeople<Person>(ctx);
    // Use an isolated employee unlikely to conflict with other E2E tests
    const targetLeaver =
      allPeople.find(
        (p) =>
          p.isEmployee &&
          !p.mergedIntoId &&
          p.id !== 'P-000001' &&
          p.id !== 'P-000002' &&
          p.id !== 'P-000003' &&
          p.id !== 'P-000004',
      ) ?? allPeople.find((p) => p.id === 'P-000010')!;
    const originalPerson = structuredClone(targetLeaver);

    let handoverId: string | null = null;
    try {
      await partyRepo.putPerson(ctx, {
        ...targetLeaver,
        employment: {
          ...(targetLeaver.employment ??
            createDefaultEmploymentRecord({
              person: targetLeaver,
              allPeople,
              byId: 'P-000001',
              status: 'Leaver',
            })),
          status: 'Leaver',
        },
      });

      // 1. Partner/Admin opens leaver profile -> Works at the firm -> Leaver handover panel
      const adminContext = await browser.newContext({
        storageState: storageStatePathFor('admin'),
      });
      const adminPage = await adminContext.newPage();
      await adminPage.goto(`/people/${targetLeaver.id}?tab=works_at_firm`);
      await expect(adminPage.getByTestId('leaver-handover-panel')).toBeVisible();
      await expect(adminPage.getByTestId('leaver-handover-hidden-notice')).toHaveText(
        "Records you can't view may also have moved",
      );

      // Pick fee_earner seed actor (P-000002) as replacement
      await adminPage.getByTestId('leaver-handover-recipient').selectOption('P-000002');
      await adminPage.getByTestId('leaver-handover-review-btn').click();
      await expect(adminPage.getByTestId('leaver-handover-confirm-box')).toBeVisible();
      await adminPage.getByTestId('leaver-handover-run-btn').click();

      await expect(adminPage.getByTestId('leaver-handover-panel')).toContainText(
        'Handover completed',
      );
      await adminContext.close();

      // Locate created confirmation task for this leaver handover
      const direct = await createDirectMigrationClient({ ctx });
      let created: { id: string; confirmation_task_id: string | null } | undefined;
      try {
        const res = await direct.query<{ id: string; confirmation_task_id: string | null }>(
          `SELECT id, confirmation_task_id
             FROM public.matter_handovers
            WHERE tenant_id = $1
              AND kind = 'leaver'
              AND from_person_id = $2
              AND to_person_id = 'P-000002'
            ORDER BY created_at DESC
            LIMIT 1`,
          [ctx.tenantId, targetLeaver.id],
        );
        created = res.rows[0];
      } finally {
        await direct.end();
      }
      expect(created?.confirmation_task_id).toBeTruthy();
      handoverId = created!.id;

      // 2. Replacement opens confirmation task, sees notice & Confirm handover button, clicks it
      const feContext = await browser.newContext({
        storageState: storageStatePathFor('fee_earner'),
      });
      const fePage = await feContext.newPage();
      await fePage.goto(`/tasks/${created!.confirmation_task_id}`);
      await expect(fePage.getByTestId('handover-confirm-task-notice')).toBeVisible();
      await expect(fePage.getByTestId('confirm-hidden-notice')).toHaveText(
        "Records you can't view may also have moved",
      );
      await expect(fePage.getByRole('button', { name: 'Complete task' })).toHaveCount(0);
      await fePage.getByTestId('task-handover-confirm-btn').click();

      await expect
        .poll(async () => {
          const row = await hoRepo.getHandoverById(ctx, handoverId!);
          return Boolean(row?.confirmedAt);
        })
        .toBe(true);
      await feContext.close();
    } finally {
      await partyRepo.putPerson(ctx, originalPerson);
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});
