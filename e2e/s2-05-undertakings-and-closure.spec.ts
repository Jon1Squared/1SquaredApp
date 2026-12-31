import { expect, test } from '@playwright/test';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantRegisterRepository } from '../core/src/tenancy/registerRepository';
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
      email: 'patrick.partner@notalawfirm.example',
      name: 'Patrick Partner',
      roles: ['partner'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: 'e2e-s205-undertakings-and-closure',
  });
}

const VALID_MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF\n',
  'ascii',
);

test.describe('S2-05: Undertakings discharge, closure gate, Completed banner, and Home panel', () => {
  test('blocks closing with open undertaking, discharges with PDF, closes matter, shows Completed warning, and shows Home undertakings panel', async ({
    browser,
  }) => {
    const ctx = buildPartnerE2eTenantContext();
    const matterRepo = new TenantMatterRepository();
    const regRepo = new TenantRegisterRepository();

    const openMatterId = 'MAT-E2E-S205-OPEN';
    const compMatterId = 'MAT-E2E-S205-COMP';
    const openUndId = 'REG-E2E-S205-UOPEN';
    const compUndId = 'REG-E2E-S205-UCOMP';

    const cleanup = async () => {
      await regRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `DELETE FROM public.evidence_artifacts WHERE tenant_id = $1 AND subject_type = 'register' AND subject_id = ANY($2::text[])`,
          [ctx.tenantId, [openUndId, compUndId]],
        );
        await tx.query(
          `DELETE FROM public.register_transitions WHERE tenant_id = $1 AND register_record_id = ANY($2::text[])`,
          [ctx.tenantId, [openUndId, compUndId]],
        );
        await tx.query(
          `DELETE FROM public.register_reminder_states WHERE tenant_id = $1 AND register_record_id = ANY($2::text[])`,
          [ctx.tenantId, [openUndId, compUndId]],
        );
        await tx.query(
          `DELETE FROM public.register_records WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, [openUndId, compUndId]],
        );
      });
      for (const id of [openMatterId, compMatterId]) {
        try {
          await matterRepo.deleteMatterById(ctx, id);
        } catch {
          // Ignore absent records
        }
      }
    };

    try {
      await cleanup();
      const templateMatter = await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
        includeRestricted: true,
      });
      if (!templateMatter) {
        throw new Error('Expected seeded template matter M-000001 in E2E database');
      }

      const nowIso = new Date().toISOString();
      await matterRepo.putMatter(
        ctx,
        {
          ...structuredClone(templateMatter),
          id: openMatterId,
          matterNumber: 'E2ES205-OPEN',
          title: 'E2E S2-05 Closure Gate Matter',
          matterStatusId: 'matter_status.active',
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

      await matterRepo.putMatter(
        ctx,
        {
          ...structuredClone(templateMatter),
          id: compMatterId,
          matterNumber: 'E2ES205-COMP',
          title: 'E2E S2-05 Completed Warning Matter',
          matterStatusId: 'matter_status.completed',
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

      await regRepo.withTenantTransaction(ctx, async (tx) => {
        for (const [id, ref, title, matterId] of [
          [openUndId, 'UND-E2E-S205-1', 'E2E Open Undertaking Gate', openMatterId],
          [compUndId, 'UND-E2E-S205-2', 'E2E Completed Warning Undertaking', compMatterId],
        ] as const) {
          await tx.query(
            `INSERT INTO public.register_records (
               tenant_id, id, register_type_key, reference, title, status,
               matter_id, owner_id, due_at, field_values_json, created_by_id, updated_by_id,
               created_at, updated_at, row_version
             ) VALUES (
               $1, $2, 'undertaking', $3, $4, 'open',
               $5, 'P-000001', '2027-01-15T09:00:00Z'::timestamptz,
               '{"givenByPersonId":"P-000001","recipientName":"E2E Counterparty","undertakingTerms":"Hold signed transfer to order."}'::jsonb,
               'P-000001', 'P-000001', NOW(), NOW(), 1
             )`,
            [ctx.tenantId, id, ref, title, matterId],
          );
        }
      });

      const partnerActor = findActor('partner');
      const partnerContext = await browser.newContext({
        storageState: storageStatePathFor(partnerActor.stateKey),
      });
      const partnerPage = await partnerContext.newPage();
      const pageErrors: string[] = [];
      partnerPage.on('pageerror', (err) => pageErrors.push(err.message));

      try {
        // 1. Open matter with open undertaking cannot be closed
        await partnerPage.goto(`/matters/${openMatterId}`);
        await partnerPage.getByRole('button', { name: /Close matter/i }).click();
        await partnerPage.getByRole('button', { name: /Confirm close|Close matter/i }).last().click();
        await expect(partnerPage.getByText(/open undertaking|cannot be closed/i).first()).toBeVisible({
          timeout: 15_000,
        });
        await expect(partnerPage.getByRole('button', { name: /Reopen matter/i })).toHaveCount(0);

        // 2. Discharge undertaking with uploaded PDF evidence
        await partnerPage.goto(`/registers?record=${encodeURIComponent(openUndId)}`);
        await expect(partnerPage.getByText('E2E Open Undertaking Gate').first()).toBeVisible({
          timeout: 15_000,
        });
        await partnerPage.getByRole('button', { name: /Discharge undertaking/i }).click();
        const fileInput = partnerPage.getByTestId('undertaking-discharge-file-input');
        await expect(fileInput).toBeVisible({ timeout: 10_000 });
        await fileInput.setInputFiles({
          name: 'discharge-confirmation.pdf',
          mimeType: 'application/pdf',
          buffer: VALID_MINIMAL_PDF,
        });
        const confirmBtn = partnerPage.getByTestId('undertaking-discharge-confirm-btn');
        await expect(confirmBtn).toBeEnabled({ timeout: 15_000 });
        await confirmBtn.click();
        await expect(
          partnerPage
            .getByRole('region', { name: 'Register record detail' })
            .getByText(/^Discharged$/i)
            .first(),
        ).toBeVisible({ timeout: 15_000 });

        // 3. Return to matter and close succeeds
        await partnerPage.goto(`/matters/${openMatterId}`);
        await partnerPage.getByRole('button', { name: /Close matter/i }).click();
        await partnerPage.getByRole('button', { name: /Confirm close|Close matter/i }).last().click();
        await expect(partnerPage.getByRole('button', { name: /Reopen matter/i })).toBeVisible({
          timeout: 15_000,
        });

        // 4. Completed matter shows non-blocking open-items warning banner
        await partnerPage.goto(`/matters/${compMatterId}`);
        await expect(partnerPage.getByTestId('matter-open-blockers-banner')).toBeVisible({
          timeout: 15_000,
        });

        // 5. Partner Home shows bounded undertakings panel linking to /registers?type=undertaking
        await partnerPage.goto('/');
        const partnerPanel = partnerPage.getByTestId('home-undertakings-panel');
        await expect(partnerPanel).toBeVisible({ timeout: 15_000 });
        await expect(
          partnerPanel.getByRole('link', { name: /^View all$/i }).first(),
        ).toHaveAttribute('href', '/registers?type=undertaking');
      } finally {
        await partnerContext.close();
      }

      // 6. Fee earner Home shows bounded undertakings panel linking to /registers?type=undertaking
      const feActor = findActor('fee_earner');
      const feContext = await browser.newContext({
        storageState: storageStatePathFor(feActor.stateKey),
      });
      const fePage = await feContext.newPage();
      fePage.on('pageerror', (err) => pageErrors.push(err.message));

      try {
        await fePage.goto('/');
        const fePanel = fePage.getByTestId('home-undertakings-panel');
        await expect(fePanel).toBeVisible({ timeout: 15_000 });
        await expect(
          fePanel.getByRole('link', { name: /^View all$/i }).first(),
        ).toHaveAttribute('href', '/registers?type=undertaking');
      } finally {
        await feContext.close();
      }

      expect(pageErrors).toEqual([]);
    } finally {
      await cleanup();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});
