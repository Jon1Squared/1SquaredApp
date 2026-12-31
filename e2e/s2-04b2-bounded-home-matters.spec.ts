import { expect, test } from '@playwright/test';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import type { Matter } from '../src/domain/types';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

function findActor(stateKey: string) {
  const actor = ROLE_SEED_ACTORS.find((a) => a.stateKey === stateKey);
  if (!actor) {
    throw new Error(`Missing ROLE_SEED_ACTORS entry for ${stateKey}`);
  }
  return actor;
}

function buildRiskE2eTenantContext() {
  process.env.PLATFORM_HOSTING_MODE ??= 'multi_tenant';
  process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
  process.env.PLATFORM_POSTGRES_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';

  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000003',
      tenantId: 'not-a-law-firm',
      email: 'bethan.rees@notalawfirm.example',
      name: 'Bethan Rees',
      roles: ['risk_compliance', 'partner', 'admin'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: 'e2e-s204b2-bounded-home-matters',
  });
}

test.describe('S2-04b-2: Bounded Home matters cut list and /matters?focus= link', () => {
  test('high_risk_matters_and_pep_register shows Showing 25 of Y, View all opens /matters?focus=high-risk with a matter left out by Home, and chip clears cleanly', async ({
    browser,
  }) => {
    const ctx = buildRiskE2eTenantContext();
    const matterRepo = new TenantMatterRepository();
    const seededIds = Array.from(
      { length: 28 },
      (_, idx) => `MAT-E2E-HR-${String(idx + 1).padStart(2, '0')}`,
    );

    const cleanup = async () => {
      for (const id of seededIds) {
        try {
          await matterRepo.deleteMatterById(ctx, id);
        } catch {
          // Ignore absent or already-cleaned records
        }
      }
    };

    try {
      await cleanup();
      const templateMatter = await matterRepo.getMatterById<Matter>(
        ctx,
        'M-000001',
        { includeRestricted: true },
      );
      if (!templateMatter) {
        throw new Error('Expected seeded template matter M-000001 in E2E database');
      }

      const nowIso = new Date().toISOString();
      // Seed 28 high-risk open matters (sorted by ID so at least one is pushed past cap 25)
      for (let i = 1; i <= 28; i += 1) {
        const suffix = String(i).padStart(2, '0');
        const id = `MAT-E2E-HR-${suffix}`;
        await matterRepo.putMatter(
          ctx,
          {
            ...structuredClone(templateMatter),
            id,
            matterNumber: `E2EHR-${suffix}`,
            title: `E2E High Risk Matter ${suffix}`,
            matterStatusId: 'matter_status.active',
            riskRatingId: 'risk_rating.high',
            conflictCheckStatus: 'Cleared',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            isStaffMatter: false,
            hasEthicalWall: false,
            restrictedAccessUserIds: [],
            parties: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          { expectedRowVersion: null },
        );
      }

      const actor = findActor('risk_compliance');
      const context = await browser.newContext({
        storageState: storageStatePathFor(actor.stateKey),
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      try {
        await page.goto('/');
        const panel = page.locator('[data-panel-id="high_risk_matters_and_pep_register"]');
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect(panel).toContainText(/Showing 25 of \d+/);

        const panelText = await panel.innerText();
        const shownCodes = Array.from(new Set(panelText.match(/E2EHR-\d{2}/g) ?? []));
        const missingCode = Array.from(
          { length: 28 },
          (_, i) => `E2EHR-${String(i + 1).padStart(2, '0')}`,
        ).find((code) => !shownCodes.includes(code));
        expect(
          missingCode,
          `Expected one seeded high-risk matter to be omitted by Home cap (${shownCodes.join(', ')})`,
        ).toBeTruthy();

        const viewAll = panel.getByRole('link', { name: /^View all$/i }).first();
        await expect(viewAll).toHaveAttribute('href', '/matters?focus=high-risk');
        await viewAll.click();

        await expect(page).toHaveURL(/\/matters\?focus=high-risk/);
        await expect(page.getByText('High-risk matters')).toBeVisible({ timeout: 15_000 });

        // Search directly for the omitted matter to verify /matters?focus=high-risk includes it
        const searchInput = page.getByRole('searchbox').first();
        await searchInput.fill(missingCode!);
        await expect(page.getByText(missingCode!).first()).toBeVisible({ timeout: 15_000 });

        // Clear focus filter chip cleanly
        const clearFocusBtn = page.getByRole('button', { name: /Remove Focus/i }).first();
        if (await clearFocusBtn.isVisible().catch(() => false)) {
          await clearFocusBtn.click();
          await expect(page).not.toHaveURL(/focus=high-risk/);
        } else {
          await page.getByRole('button', { name: /Clear all/i }).first().click();
          await expect(page).not.toHaveURL(/focus=high-risk/);
        }

        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      await cleanup();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});
