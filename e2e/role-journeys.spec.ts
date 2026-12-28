import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_TEST_AUTH_SECRET } from '../playwright.config';
import { createDefaultRbacConfig } from '../core/src/domain/rbac/registry';
import { resolveTenantFromVerifiedToken } from '../core/src/tenancy/index';
import { TenantMatterRepository } from '../core/src/tenancy/matterRepository';
import { TenantMoneyOnAccountRepository } from '../core/src/tenancy/moneyOnAccountRepository';
import { TenantOutboxRepository } from '../core/src/tenancy/outboxRepository';
import { TenantRegisterRepository } from '../core/src/tenancy/registerRepository';
import { getGlobalTenantPostgresPoolManager } from '../core/src/tenancy/postgresPoolManager';
import {
  getLeftRailVisibility,
  type LeftRailVisibility,
} from '../src/domain/homeConfig';
import type { Matter } from '../src/domain/types';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

/**
 * Browser-level role journey smoke tests (Slice S0-27).
 *
 * Covers the 8 roles that have seeded holders in `data/seed-not-a-law-firm.json`:
 * - `fee_earner` (P-000002 — Dafydd Evans)
 * - `partner` (P-000001 — Rhian Morgan)
 * - `legal_secretary` (P-000010 — Nia Edwards)
 * - `enquiries_coordinator` (P-000042 — Lowri Ellis)
 * - `finance` (P-000009 — Gethin Powell)
 * - `risk_compliance` (P-000003 — Bethan Rees)
 * - `managing_partner` (P-000038 — Gethin Lloyd)
 * - `admin` (P-000004 — Huw Pritchard, `mfaVerified: true`)
 *
 * Note: `supervisor` and `intake` have no seeded holder in
 * `data/seed-not-a-law-firm.json` and are therefore omitted here.
 */

const EXPECTED_ROLE_RAIL_VISIBILITY: Readonly<
  Record<string, LeftRailVisibility>
> = {
  fee_earner: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: false,
    risk: false,
    barriers: false,
    admin: false,
  },
  partner: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: true,
    risk: false,
    barriers: false,
    admin: true,
  },
  legal_secretary: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: false,
    risk: false,
    barriers: false,
    admin: false,
  },
  enquiries_coordinator: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: false,
    registers: false,
    matters: false,
    contacts: true,
    finance: false,
    risk: false,
    barriers: false,
    admin: false,
  },
  finance: {
    home: true,
    enquiries: false,
    tasks: true,
    keyDates: false,
    registers: true,
    matters: true,
    contacts: true,
    finance: true,
    risk: false,
    barriers: false,
    admin: false,
  },
  risk_compliance: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: false,
    risk: true,
    barriers: true,
    admin: true,
  },
  managing_partner: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: true,
    risk: true,
    barriers: true,
    admin: true,
  },
  admin: {
    home: true,
    enquiries: true,
    tasks: true,
    keyDates: true,
    registers: true,
    matters: true,
    contacts: true,
    finance: true,
    risk: true,
    // Seed P-000004 no longer holds `risk_compliance` or `managing_partner` (ADR 0044 Decision 7, R1009),
    // so the admin persona receives `barriers: false` in the left navigation rail.
    barriers: false,
    admin: true,
  },
};

const RAIL_LINK_SPECS: readonly {
  readonly href: string;
  readonly label: string;
  readonly visibilityKey: keyof LeftRailVisibility | 'docs';
}[] = [
  { href: '/', label: 'Home', visibilityKey: 'home' },
  {
    href: '/enquiries',
    label: 'Enquiries & Quotes',
    visibilityKey: 'enquiries',
  },
  { href: '/tasks', label: 'Tasks', visibilityKey: 'tasks' },
  { href: '/key-dates', label: 'Key dates', visibilityKey: 'keyDates' },
  { href: '/registers', label: 'Registers', visibilityKey: 'registers' },
  { href: '/matters', label: 'Matters', visibilityKey: 'matters' },
  { href: '/people', label: 'People', visibilityKey: 'contacts' },
  {
    href: '/organisations',
    label: 'Organisations',
    visibilityKey: 'contacts',
  },
  { href: '/?view=finance', label: 'Finance', visibilityKey: 'finance' },
  {
    href: '/?view=risk_compliance',
    label: 'Risk and compliance',
    visibilityKey: 'risk',
  },
  {
    href: '/barriers',
    label: 'Information barriers',
    visibilityKey: 'barriers',
  },
  { href: '/admin/lists', label: 'Admin', visibilityKey: 'admin' },
  { href: '/docs', label: 'Help & documentation', visibilityKey: 'docs' },
];

async function assertLeftRailMatchesRole(
  page: Page,
  roleKey: string,
  userRoles: string[],
): Promise<void> {
  const computedVisibility = getLeftRailVisibility(roleKey, userRoles, {
    tenantId: 'not-a-law-firm',
    config: { rbac: createDefaultRbacConfig() },
  });
  const expectedVisibility = EXPECTED_ROLE_RAIL_VISIBILITY[roleKey];
  expect(computedVisibility).toEqual(expectedVisibility);

  const railNav = page.locator('aside.left-rail nav.rail-nav');
  await expect(railNav).toBeVisible();

  for (const item of RAIL_LINK_SPECS) {
    const shouldBeVisible =
      item.visibilityKey === 'docs'
        ? true
        : computedVisibility[item.visibilityKey];
    const linkLocator = railNav.locator(`a.rail-item[href="${item.href}"]`);
    if (shouldBeVisible) {
      await expect(
        linkLocator,
        `Expected left-rail item "${item.label}" (${item.href}) to be visible for ${roleKey}`,
      ).toHaveCount(1);
    } else {
      await expect(
        linkLocator,
        `Expected left-rail item "${item.label}" (${item.href}) to be hidden for ${roleKey}`,
      ).toHaveCount(0);
    }
  }
}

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

test.describe('S0-27: Role journey smoke tests (8 seeded roles)', () => {
  test.describe('1. Fee earner (P-000002 — Dafydd Evans)', () => {
    const actor = findActor('fee_earner');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home, matches left rail visibility, opens a matter workspace, and is refused /admin', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'fee_earner',
      );

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Matters list and click into the seeded commercial lease matter
      await page.locator('aside.left-rail a.rail-item[href="/matters"]').click();
      await expect(page).toHaveURL(/\/matters$/);
      const matterLink = page.locator('a[href="/matters/M-000001"]').first();
      await expect(matterLink).toBeVisible();
      await matterLink.click();
      await expect(page).toHaveURL(/\/matters\/M-\d+/);
      await expect(page.locator('.main-area')).toContainText(
        'Grant of commercial lease',
      );

      // 4. Refused page: fee earner cannot reach /admin (redirected to /)
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('2. Partner (P-000001 — Rhian Morgan)', () => {
    const actor = findActor('partner');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home with partner panels, matches left rail visibility, opens Matters, and is refused /admin without MFA', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'partner',
      );
      await expect(
        page.locator('[data-panel-id="matters_needing_partner_attention"]'),
      ).toBeVisible();

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Key dates diary workspace
      await page
        .locator('aside.left-rail a.rail-item[href="/key-dates"]')
        .click();
      await expect(page).toHaveURL(/\/key-dates$/);
      await expect(page.locator('.main-area')).toContainText(/Key [Dd]ates/);

      // 4. Refused/hidden: Risk & compliance is hidden in left rail, and /admin redirects to / when mfaVerified is false
      await expect(
        page.locator('aside.left-rail a.rail-item[href="/?view=risk_compliance"]'),
      ).toHaveCount(0);
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('3. Legal secretary (P-000010 — Nia Edwards)', () => {
    const actor = findActor('legal_secretary');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home, matches left rail visibility, opens Tasks workspace, and is refused /admin', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'legal_secretary',
      );

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Tasks workspace and view tasks
      await page.locator('aside.left-rail a.rail-item[href="/tasks"]').click();
      await expect(page).toHaveURL(/\/tasks$/);
      await expect(page.locator('.main-area')).toContainText(/Tasks/);

      // 4. Refused page: legal secretary cannot reach /admin (redirected to /)
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('4. Enquiries coordinator (P-000042 — Lowri Ellis)', () => {
    // Note: this journey saves a personal draft enquiry for P-000042 in the shared runtime store; other journeys must not rely on enquiry counts or the drafts list.
    const actor = findActor('enquiries_coordinator');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home, matches left rail visibility, saves a draft enquiry end to end, and is refused /admin', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'enquiries_coordinator',
      );

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role (Matters, Key dates, Admin hidden)
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open /enquiries/new and save a draft enquiry
      await page.goto('/enquiries/new');
      await expect(page.locator('h1.new-enquiry-title')).toHaveText(
        'New enquiry',
      );
      await page.locator('#enq-first-name').fill('Eleri');
      await page.locator('#enq-last-name').fill('Vaughan');
      await page
        .getByRole('button', { name: 'Save as draft' })
        .first()
        .click();
      await expect(page).toHaveURL(/\/enquiries\/ENQ-\d+/);
      await expect(page.locator('h1.new-enquiry-title')).toContainText(
        'Eleri Vaughan',
      );
      await expect(page.locator('.new-enquiry-header')).toContainText('Draft');

      // 4. Refused/hidden: Matters is hidden from left rail, and /admin redirects to /
      await expect(
        page.locator('aside.left-rail a.rail-item[href="/matters"]'),
      ).toHaveCount(0);
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('5. Finance (P-000009 — Gethin Powell)', () => {
    const actor = findActor('finance');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home, matches left rail visibility, opens Finance workspace, and is refused /admin', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'finance',
      );

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role (Enquiries, Key dates, Risk, Admin hidden)
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Finance view via the left rail and verify Finance panels render
      await page
        .locator('aside.left-rail a.rail-item[href="/?view=finance"]')
        .click();
      await expect(
        page.locator('[data-panel-id="aged_debt_by_age_band"]'),
      ).toBeVisible();
      await expect(
        page.locator('[data-panel-id="overdue_invoices_worklist"]'),
      ).toBeVisible();

      // 4. Refused/hidden: Enquiries & Quotes is hidden in left rail, and /admin redirects to /
      await expect(
        page.locator('aside.left-rail a.rail-item[href="/enquiries"]'),
      ).toHaveCount(0);
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('6. Risk and compliance (P-000003 — Bethan Rees)', () => {
    const actor = findActor('risk_compliance');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home, matches left rail visibility, opens Risk and compliance workspace, and is refused /admin without MFA', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'risk_compliance',
      );

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Risk and compliance view and verify AML/conflict panels render
      await page
        .locator('aside.left-rail a.rail-item[href="/?view=risk_compliance"]')
        .click();
      await expect(
        page.locator('[data-panel-id="aml_and_cdd_queue"]'),
      ).toBeVisible();
      await expect(
        page.locator('[data-panel-id="conflict_checks_awaiting_decision"]'),
      ).toBeVisible();

      // 4. Refused/hidden: Finance is hidden in left rail under risk_compliance, and /admin redirects to / when mfaVerified is false
      await expect(
        page.locator('aside.left-rail a.rail-item[href="/?view=finance"]'),
      ).toHaveCount(0);
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('7. Managing partner (P-000038 — Gethin Lloyd)', () => {
    const actor = findActor('managing_partner');
    test.use({ storageState: storageStatePathFor(actor.stateKey) });

    test('loads Home with executive panels, matches left rail visibility, opens Organisations, and is refused /admin without MFA', async ({
      page,
    }) => {
      const pageErrors = attachPageErrorCollector(page);

      // 1. Home loads without errors, with the right Home role
      await page.goto('/');
      await expect(page.locator('.hero-greeting')).toContainText(
        actor.firstName,
      );
      await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
        'managing_partner',
      );
      await expect(
        page.locator('[data-panel-id="firm_financial_pulse"]'),
      ).toBeVisible();

      // 2. Left menu shows exactly what getLeftRailVisibility gives that role
      await assertLeftRailMatchesRole(page, actor.roleKey, actor.mappedRoles);

      // 3. Main action: open Organisations directory
      await page
        .locator('aside.left-rail a.rail-item[href="/organisations"]')
        .click();
      await expect(page).toHaveURL(/\/organisations$/);
      await expect(page.locator('.main-area')).toContainText(/Organisations/);

      // 4. Refused page: /admin redirects to / when mfaVerified is false
      await page.goto('/admin');
      await expect(page).toHaveURL(/\/$/);
      expect(pageErrors).toEqual([]);
    });
  });

  test.describe('8. Admin (P-000004 — Huw Pritchard)', () => {
    const actor = findActor('admin');

    test('with mfaVerified: true, loads Home, matches left rail visibility, and opens Admin workspace', async ({
      browser,
    }) => {
      const context = await browser.newContext({
        storageState: storageStatePathFor('admin'),
      });
      const page = await context.newPage();
      const pageErrors = attachPageErrorCollector(page);

      try {
        // 1. Home loads without errors, with the right Home role
        await page.goto('/');
        await expect(page.locator('.hero-greeting')).toContainText(
          actor.firstName,
        );
        await expect(page.locator('header.top-bar #viewing-as-role-select')).toHaveValue(
          'admin',
        );

        // 2. Left menu shows exactly what getLeftRailVisibility gives that role
        await assertLeftRailMatchesRole(
          page,
          actor.roleKey,
          actor.mappedRoles,
        );

        // 3. Main action: open Admin via left rail and verify Admin sections load
        await page
          .locator('aside.left-rail a.rail-item[href="/admin/lists"]')
          .click();
        await expect(page).toHaveURL(/\/admin\/lists$/);
        await expect(page.locator('.main-area')).toContainText(/Admin/i);

        // 4. R1009: Huw (with MFA) is refused /barriers with "Access denied" and has no /barriers rail link
        await expect(
          page.locator('aside.left-rail a.rail-item[href="/barriers"]'),
        ).toHaveCount(0);
        await page.goto('/barriers');
        await expect(page.getByTestId('barriers-access-denied')).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.getByTestId('barriers-access-denied')).toContainText(
          'Access denied',
        );
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test('with mfaVerified: false, Admin is refused /admin and redirected to /', async ({
      browser,
    }) => {
      // 4. Refused page: admin is refused /admin when mfaVerified is false
      const context = await browser.newContext({
        storageState: storageStatePathFor('admin_no_mfa'),
      });
      const page = await context.newPage();
      const pageErrors = attachPageErrorCollector(page);

      try {
        await page.goto('/admin/lists');
        await expect(page).toHaveURL(/\/$/);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  });
});

test.describe.serial('R657: Core intake-to-matter journeys (seeded demo dataset)', () => {
  let createdEnquiryId = '';

  test('1. Enquiries coordinator creates an enquiry and sends it to a team', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/enquiries/new');
      await expect(page.locator('#enq-privacy-notice')).toBeVisible();
      await expect(page.locator('#enq-privacy-notice')).toHaveValue('no');

      // R656 / R657: Fill every field while leaving Privacy notice given at "No",
      // press Send to Team, and assert the inline error blocks submission and creation.
      await page.locator('#enq-first-name').fill('Aelwen');
      await page.locator('#enq-last-name').fill('Meredith');
      await page.locator('#enq-phone').fill('029 2010 7788');
      await page
        .locator('#enq-practice-area')
        .selectOption('work_type.real_estate_and_property');
      await page
        .locator('#enq-subcat')
        .selectOption('work_type.real_estate_and_property_commercial_property');
      await page
        .locator('#enq-summary')
        .fill('Commercial lease review for Bridgend retail unit');
      await page.locator('#enq-other-parties').fill('Ogmore Fabrication Group Ltd');
      await page
        .locator('#enq-notes')
        .fill('Caller requested lease terms review ahead of heads of terms.');

      await page.getByRole('button', { name: 'Send to Team' }).first().click();

      const privacyFieldError = page.locator('.field-error', {
        hasText: 'Please confirm the privacy notice was read or sent to the caller.',
      });
      await expect(privacyFieldError).toBeVisible();
      await expect(page).toHaveURL(/\/enquiries\/new$/);

      const verifyPage = await context.newPage();
      try {
        await verifyPage.goto('/enquiries');
        await verifyPage.getByRole('tab', { name: /^All open/ }).click();
        await expect(verifyPage.locator('.main-area')).not.toContainText('Aelwen Meredith');
        await verifyPage.getByRole('tab', { name: /^My drafts/ }).click();
        await expect(verifyPage.locator('.main-area')).not.toContainText('Aelwen Meredith');
      } finally {
        await verifyPage.close();
      }

      await page.locator('#enq-privacy-notice').selectOption('yes');
      await page.getByRole('button', { name: 'Send to Team' }).first().click();

      await expect(page.locator('[data-testid="enquiry-error-summary"]')).toHaveCount(0);
      await expect(page).toHaveURL(/\/enquiries\/(ENQ-\d+)$/, { timeout: 20_000 });
      const match = /\/enquiries\/(ENQ-\d+)$/.exec(page.url());
      expect(match?.[1]).toBeTruthy();
      createdEnquiryId = match![1]!;

      await expect(page.locator('.new-enquiry-badge--warn')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Convert to matter' }).first(),
      ).toBeVisible();
      await expect(page.locator('.main-area')).toContainText(
        'Routes to team: Real Estate & Property',
      );
      await expect(page.locator('.main-area')).toContainText(
        'Contact new enquiry: Aelwen Meredith',
      );
      await expect(page.locator('.main-area')).not.toContainText(
        'no active fallback intake team',
      );

      await page.goto('/enquiries');
      await page.getByRole('tab', { name: /^All open/ }).click();
      const enqRow = page
        .locator('tr', { has: page.locator(`a[href="/enquiries/${createdEnquiryId}"]`) })
        .first();
      await expect(enqRow).toBeVisible();
      await expect(enqRow).toContainText('New');
      await expect(enqRow).toContainText('Real Estate & Property');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('2. Fee earner converts enquiry, runs conflict search, and opens a matter', async ({
    browser,
  }) => {
    expect(createdEnquiryId).toMatch(/^ENQ-\d+$/);

    const context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto(`/enquiries/${createdEnquiryId}`);
      await expect(page.locator('.main-area')).toContainText(createdEnquiryId);

      await page.getByRole('button', { name: 'Convert to matter' }).first().click();
      await expect(
        page.getByRole('heading', { name: `Convert ${createdEnquiryId} to a matter` }),
      ).toBeVisible();
      await page
        .getByRole('button', { name: /Continue to pre-filled New Matter form/ })
        .click();

      await expect(page).toHaveURL(/\/matters\/new\?/, { timeout: 20_000 });

      const conflictSearchSection = page.getByRole('region', {
        name: '5 · CONFLICT SEARCH',
      });
      const conflictMaxBtn = conflictSearchSection.getByRole('button', {
        name: 'Maximise',
      });
      if (await conflictMaxBtn.isVisible()) {
        await conflictMaxBtn.click();
      }

      await page.getByRole('button', { name: 'Run conflict search' }).first().click();
      await expect(conflictSearchSection).toContainText('Reviewed', {
        timeout: 15_000,
      });

      const outcomeSection = page.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', {
        name: 'Maximise',
      });
      if (await outcomeMaxBtn.isVisible()) {
        await outcomeMaxBtn.click();
      }

      await expect(outcomeSection).toContainText(
        /Cleared by fee earner|Referred to risk for review/,
        { timeout: 15_000 },
      );

      await page
        .getByLabel(/I confirm the parties listed are complete/)
        .check();

      const submitBtn = page.getByRole('button', { name: 'Submit', exact: true });
      await expect(submitBtn).toBeEnabled();
      await submitBtn.click();

      await expect(page.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(page).toHaveURL(/\/matters\/M-\d+$/, { timeout: 25_000 });
      await expect(page.locator('.main-area')).toContainText(
        'Commercial lease review for Bridgend retail unit',
      );
      await expect(page.locator('.main-area')).toContainText(/\b[A-Z]{3}\d{3}-\d{4}\b/);
      await expect(
        page.locator('[data-testid="matter-header-new-undertaking"]'),
      ).toBeVisible();
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test.describe('S1-02b C2: Server-backed duplicate and conflict previews during intake', () => {
  test('1. Enquiries coordinator (Lowri) sees duplicate warning on /people/new', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/people/new');
      await expect(page.locator('#p-first')).toBeVisible();

      await page.locator('#p-first').fill('Gareth');
      await page.locator('#p-surname').fill('Hughes');
      await page.locator('#p-postcode').fill('CF10 3BX');

      const dupBanner = page.locator('[role="alert"]', {
        hasText: 'Possible duplicate detected',
      });
      await expect(dupBanner).toBeVisible({ timeout: 10_000 });
      await expect(dupBanner).toContainText('Gareth Hughes');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('2. Enquiries coordinator sees preliminary conflict hit on /enquiries/new', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/enquiries/new');
      await expect(page.locator('#enq-first-name')).toBeVisible();

      await page.locator('#enq-first-name').fill('Iwan');
      await page.locator('#enq-last-name').fill('Phillips');
      await page.locator('#enq-other-parties').fill('Coastline Outdoor Ltd');
      await page.locator('#enq-other-parties').blur();

      const mainArea = page.locator('.main-area');
      await expect(mainArea).toContainText('Possible conflicts', {
        timeout: 15_000,
      });
      await expect(mainArea).toContainText('PEN001-0004');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test.describe('S1-02b WP1b picker journeys', () => {
  test('1. R699 minor person client can pick unlinked adult instructing contact on /matters/new', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/people/new');
      await expect(page.locator('#p-first')).toBeVisible();
      await page.locator('#p-first').fill('Alys');
      await page.locator('#p-surname').fill('Bryn-Minor');
      await page.locator('#p-dob').fill('2015-01-01');
      await page.locator('#p-email').fill('alys.minor@example.test');
      await page.getByRole('button', { name: 'Create person', exact: true }).click();
      await page.waitForURL(/\/people\/P-/, { timeout: 15_000 });
      const minorId = new URL(page.url()).pathname.split('/').pop();
      expect(minorId).toMatch(/^P-/);

      await page.goto(`/matters/new?clientId=${minorId}`);
      await expect(page.locator('#nm-instructing')).toBeVisible({ timeout: 15_000 });

      const instructingSearch = page.getByRole('searchbox', {
        name: 'Search instructing contacts',
      });
      await expect(instructingSearch).toBeVisible();
      const instructingSelect = page.locator('#nm-instructing');

      // Minor client must never appear as an instructing-contact option even when searched
      await instructingSearch.fill('Bryn-Minor');
      await page.waitForTimeout(450);
      await expect(page.getByText('Searching…')).toHaveCount(0, { timeout: 5_000 });
      await expect(
        instructingSelect.locator(`option[value="${minorId}"]`),
      ).toHaveCount(0);

      await instructingSearch.fill('Mared Hughes');
      await expect(
        instructingSelect.locator('option[value="P-000013"]'),
      ).toHaveCount(1, { timeout: 10_000 });
      await instructingSelect.selectOption('P-000013');
      await expect(instructingSelect).toHaveValue('P-000013');

      // Save the draft matter and verify it persists with the chosen instructing contact
      const draftTitle = 'R699 Minor Client Instructing Draft';
      await page.locator('#nm-description').fill(draftTitle);
      await page.locator('#nm-department').selectOption({ index: 1 });
      await page.locator('#nm-worktype').selectOption({ index: 1 });
      await page.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(page.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(page.locator('.toast-pill')).toContainText('Draft saved', {
        timeout: 15_000,
      });

      await page.goto(`/matters?q=${encodeURIComponent(draftTitle)}`);
      const savedDraftLink = page
        .locator('a[href^="/matters/M-"]', { hasText: draftTitle })
        .first();
      await expect(savedDraftLink).toBeVisible({ timeout: 15_000 });
      await savedDraftLink.click();
      await expect(page).toHaveURL(/\/matters\/M-\d+/, { timeout: 15_000 });
      await expect(page.locator('#nm-instructing')).toHaveValue('P-000013', {
        timeout: 15_000,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('2. R701 + Add party modal searches directory and links existing organisation O-000015', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/matters/new');
      const partiesCardHeading = page.locator('#card-2-heading');
      await expect(partiesCardHeading).toBeVisible({ timeout: 15_000 });

      const addPartyBtn = page.getByRole('button', { name: 'Add party' });
      if (!(await addPartyBtn.isVisible())) {
        await partiesCardHeading.click();
      }
      await expect(addPartyBtn).toBeVisible();
      await addPartyBtn.click();

      const orgSearch = page.getByRole('searchbox', {
        name: 'Search existing organisations',
      });
      await expect(orgSearch).toBeVisible();
      await orgSearch.fill('Coastline Outdoor');

      const existingOrgSelect = page.locator('#nm-party-existing-search');
      await expect(
        existingOrgSelect.locator('option[value="O-000015"]'),
      ).toHaveCount(1, { timeout: 10_000 });
      await existingOrgSelect.selectOption('O-000015');

      await page.locator('#nm-party-relationship').selectOption('OP');
      await page
        .getByRole('button', { name: /Add Coastline Outdoor Ltd as party/i })
        .click();

      const partiesCard = page.locator('section[aria-labelledby="card-2-heading"]');
      await expect(partiesCard).toContainText('Coastline Outdoor Ltd');
      await expect(
        partiesCard.getByRole('button', { name: /Include related entities/i }),
      ).toBeVisible();
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('3. Suggestion 4: Fee earner sees redacted Restricted matter conflict hit on /enquiries/new without leaking confidential title or number', async ({
    browser,
  }) => {
    process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
    process.env.PLATFORM_ENVIRONMENT ??= 'test';
    process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
    process.env.PLATFORM_POSTGRES_PORT ??= '5432';
    process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';

    const partnerCtx = resolveTenantFromVerifiedToken({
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
      correlationId: 'e2e-suggestion4-restricted-conflict',
    });
    const matterRepo = new TenantMatterRepository();
    const restrictedId = 'M-E2E-STAFF-CONFLICT';
    const existingRestricted = await matterRepo.getMatterById<Matter>(
      partnerCtx,
      restrictedId,
      { includeRestricted: true },
    );
    if (!existingRestricted) {
      const templateMatter = await matterRepo.getMatterById<Matter>(
        partnerCtx,
        'M-000011',
        { includeRestricted: true },
      );
      if (!templateMatter) {
        throw new Error('Expected seeded matter M-000011 in E2E database');
      }
      await matterRepo.putMatter(
        partnerCtx,
        {
          ...structuredClone(templateMatter),
          id: restrictedId,
          matterNumber: 'STF-E2E-999',
          title: 'Confidential E2E Staff Disciplinary Matter',
          shortDescription: 'Confidential internal staff grievance review',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000001',
          teamMemberIds: ['P-000001'],
          isStaffMatter: true,
          hasEthicalWall: true,
          restrictedAccessUserIds: ['P-000001'],
          parties: [
            {
              id: 'MP-E2E-STAFF-1',
              relationshipCode: 'OP',
              capacityCodes: [],
              entityType: 'organisation',
              linkedRecordId: null,
              name: 'Gower Harbour Logistics Ltd',
              role: 'Other party',
              notes: '',
            },
          ],
        },
        { expectedRowVersion: null },
      );
    }

    const context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const page = await context.newPage();
    const pageErrors = attachPageErrorCollector(page);

    try {
      await page.goto('/enquiries/new');
      await expect(page.locator('#enq-first-name')).toBeVisible({ timeout: 15_000 });

      await page.locator('#enq-first-name').fill('Elen');
      await page.locator('#enq-last-name').fill('Morris');
      await page.locator('#enq-other-parties').fill('Gower Harbour Logistics Ltd');
      await page.locator('#enq-other-parties').blur();

      const mainArea = page.locator('.main-area');
      await expect(mainArea).toContainText('Possible conflicts', {
        timeout: 15_000,
      });
      await expect(mainArea).toContainText('Restricted matter');
      await expect(mainArea).not.toContainText(
        'Confidential E2E Staff Disciplinary Matter',
      );
      await expect(mainArea).not.toContainText('STF-E2E-999');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});

async function resetClientCddForE2e(
  subjectType: 'person' | 'organisation',
  subjectId: string,
): Promise<void> {
  process.env.PLATFORM_HOSTING_MODE ??= 'multi_tenant';
  process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
  process.env.PLATFORM_ENVIRONMENT ??= 'test';
  process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
  process.env.PLATFORM_POSTGRES_PORT ??= '5432';
  process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';

  const ctx = resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000001',
      tenantId: 'not-a-law-firm',
      email: 'rhian.morgan@notalawfirm.example',
      name: 'Rhian Morgan',
      roles: ['partner', 'admin', 'risk_compliance'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `e2e-reset-cdd-${subjectType}-${subjectId}`,
  });
  const regRepo = new TenantRegisterRepository();
  await regRepo.withTenantTransaction(ctx, async (tx) => {
    await tx.query(
      `DELETE FROM public.register_records
        WHERE tenant_id = $1
          AND register_type_key = 'cdd'
          AND ((person_id = $2 AND $3 = 'person') OR (organisation_id = $2 AND $3 = 'organisation'))`,
      [ctx.tenantId, subjectId, subjectType],
    );
    await tx.query(
      `DELETE FROM public.evidence_artifacts
        WHERE tenant_id = $1
          AND subject_type = $2
          AND subject_id = $3`,
      [ctx.tenantId, subjectType, subjectId],
    );
    await tx.query(
      `DELETE FROM public.intake_check_records
        WHERE tenant_id = $1
          AND subject_type = $2
          AND subject_id = $3`,
      [ctx.tenantId, subjectType, subjectId],
    );
  });
}

test.describe('S1-04: Client Due Diligence (CDD) workflow, evidence upload & R748 visibility', () => {
  test('fee earner completes Standard CDD with clean PDF upload on Bay Cafés Ltd, reflected on Matter form; finance sees no CDD card', async ({
    browser,
  }) => {
    await resetClientCddForE2e('organisation', 'O-000004');

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);

    try {
      await fePage.goto('/organisations/O-000004?tab=compliance');
      const card = fePage.getByTestId('cdd-checklist-card');
      await expect(card).toBeVisible({ timeout: 15_000 });

      const startBtn = card.getByRole('button', { name: 'Start CDD' });
      await expect(startBtn).toBeVisible({ timeout: 15_000 });
      await startBtn.click();
      await expect(
        card.getByTestId('cdd-item-companies_house_record'),
      ).toBeVisible({ timeout: 15_000 });

      // Upload a clean minimal PDF onto the first item
      const firstItem = card.getByTestId('cdd-item-companies_house_record');
      const fileInput = firstItem.locator('input[type="file"]');
      await fileInput.setInputFiles({
        name: 'companies-house-extract.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< >>\n%%EOF\n'),
      });
      await expect(firstItem).toContainText('Ready to link', { timeout: 15_000 });

      // Mark every checklist item recorded sequentially
      const items = card.locator('[data-testid^="cdd-item-"]');
      const itemCount = await items.count();
      expect(itemCount).toBeGreaterThan(0);
      for (let i = 0; i < itemCount; i++) {
        const item = items.nth(i);
        const noteInput = item.locator('input[type="text"]');
        await noteInput.fill(`Verified manually step ${i + 1}`);
        await item.getByRole('button', { name: 'Mark recorded' }).click();
        await expect(item).toContainText('Recorded', { timeout: 15_000 });
      }

      const completeBtn = card.getByRole('button', { name: 'Complete CDD' });
      await expect(completeBtn).toBeEnabled({ timeout: 10_000 });
      await completeBtn.click();

      await expect(card).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });

      // Verify reflection on Matter creation form (7 · MORE DETAILS -> Compliance tab)
      await fePage.goto('/matters/new?clientId=O-000004');
      await expect(fePage.locator('h1')).toBeVisible({ timeout: 15_000 });
      const moreDetailsSection = fePage.locator('section[aria-labelledby="card-5-heading"]');
      await expect(moreDetailsSection).toBeVisible({ timeout: 15_000 });
      await moreDetailsSection.getByRole('button', { name: 'Maximise' }).click();
      await moreDetailsSection.getByRole('tab', { name: 'Compliance' }).click();
      await expect(fePage.locator('main')).toContainText(
        'Recorded manually by Dafydd Evans',
        { timeout: 15_000 },
      );
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }

    // Role without cdd:view (finance) must see zero CDD card (R748)
    const finContext = await browser.newContext({
      storageState: storageStatePathFor('finance'),
    });
    const finPage = await finContext.newPage();
    const finErrors = attachPageErrorCollector(finPage);
    try {
      await finPage.goto('/organisations/O-000004?tab=compliance');
      await expect(finPage.locator('main')).toBeVisible({ timeout: 15_000 });
      await expect(finPage.getByTestId('cdd-checklist-card')).toHaveCount(0);
      expect(finErrors).toEqual([]);
    } finally {
      await finContext.close();
    }
  });
});

async function submitNewMatterAsFeeEarner(
  page: Page,
  opts: {
    clientId: string;
    instructingSearch: string;
    instructingPersonId: string;
    title: string;
    practiceAreaId: string;
    workTypeSubcategoryId: string;
    responsiblePartnerId?: string;
    highRisk?: boolean;
  },
): Promise<string> {
  await page.goto(`/matters/new?clientId=${encodeURIComponent(opts.clientId)}`);
  await expect(page.locator('#nm-description')).toBeVisible({ timeout: 20_000 });

  const instructingSearch = page.getByRole('searchbox', {
    name: 'Search instructing contacts',
  });
  await expect(instructingSearch).toBeVisible({ timeout: 10_000 });
  await instructingSearch.fill(opts.instructingSearch);
  const instructingSelect = page.locator('#nm-instructing');
  await expect(
    instructingSelect.locator(`option[value="${opts.instructingPersonId}"]`),
  ).toHaveCount(1, { timeout: 10_000 });
  await instructingSelect.selectOption(opts.instructingPersonId);

  await page.locator('#nm-description').fill(opts.title);
  await page.locator('#nm-department').selectOption(opts.practiceAreaId);
  await page.locator('#nm-worktype').selectOption(opts.workTypeSubcategoryId);
  if (opts.responsiblePartnerId) {
    const partnerSelect = page.locator('#nm-partner');
    await expect(
      partnerSelect.locator(`option[value="${opts.responsiblePartnerId}"]`),
    ).toHaveCount(1, { timeout: 10_000 });
    await partnerSelect.selectOption(opts.responsiblePartnerId);
  }

  if (opts.highRisk) {
    const riskSection = page.locator('section[aria-labelledby="card-risk-heading"]');
    const riskMaxBtn = riskSection.getByRole('button', { name: 'Maximise' });
    if ((await riskMaxBtn.count()) > 0 && (await riskMaxBtn.first().isVisible())) {
      await riskMaxBtn.first().click();
    }
    await riskSection.getByRole('button', { name: 'One long list' }).click();
    const sanctionGroup = riskSection.getByRole('radiogroup', {
      name: /high-risk third country/i,
    });
    await expect(sanctionGroup).toBeVisible({ timeout: 10_000 });
    await sanctionGroup.getByRole('radio', { name: 'Yes', exact: true }).click();
    await riskSection
      .locator('input[placeholder*="Which country"]')
      .fill('Jersey escrow holding entity');
    await expect(riskSection).toContainText('Risk: High', { timeout: 10_000 });
  }

  const partiesSection = page.locator('section[aria-labelledby="card-2-heading"]');
  const addPartyBtn = partiesSection.getByRole('button', { name: 'Add party' });
  if (!(await addPartyBtn.isVisible())) {
    await page.locator('#card-2-heading').click();
  }
  const clientCapSelect = partiesSection.locator(
    'select[aria-label="Client\'s role in this matter"]',
  );
  if ((await clientCapSelect.count()) > 0) {
    await clientCapSelect.first().selectOption({ index: 1 });
  }

  await addPartyBtn.click();
  await expect(page.locator('#nm-party-relationship')).toBeVisible({ timeout: 10_000 });
  await page.locator('#nm-party-relationship').selectOption('OP');
  const partyCapSelect = page.locator('#nm-party-capacity-select');
  await expect(partyCapSelect).toBeEnabled({ timeout: 10_000 });
  await partyCapSelect.selectOption({ index: 1 });

  const orgSearch = page.getByRole('searchbox', {
    name: 'Search existing organisations',
  });
  await orgSearch.fill('Ty Glas Development Limited');
  const existingOrgSelect = page.locator('#nm-party-existing-search');
  await expect(existingOrgSelect.locator('option[value="O-000016"]')).toHaveCount(
    1,
    { timeout: 10_000 },
  );
  await existingOrgSelect.selectOption('O-000016');
  await page
    .getByRole('button', { name: /Add Ty Glas Development Limited as party/i })
    .click();
  await expect(partiesSection).toContainText('Ty Glas Development Limited');

  const conflictSearchSection = page.getByRole('region', {
    name: '5 · CONFLICT SEARCH',
  });
  const conflictMaxBtn = conflictSearchSection.getByRole('button', {
    name: 'Maximise',
  });
  if ((await conflictMaxBtn.count()) > 0 && (await conflictMaxBtn.first().isVisible())) {
    await conflictMaxBtn.first().click();
  }
  await page.getByRole('button', { name: 'Run conflict search' }).first().click();
  await expect(conflictSearchSection).toContainText('Last run', {
    timeout: 15_000,
  });

  const sameNoConflictBtns = conflictSearchSection.getByRole('button', {
    name: 'Same – no conflict',
  });
  const matchBtnCount = await sameNoConflictBtns.count();
  for (let i = 0; i < matchBtnCount; i++) {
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
    await noteInputs.nth(i).fill('Client prior instruction checked and unrelated.');
  }

  const outcomeSection = page.getByRole('region', {
    name: '6 · OUTCOME AND DECLARATION',
  });
  const outcomeMaxBtn = outcomeSection.getByRole('button', {
    name: 'Maximise',
  });
  if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
    await outcomeMaxBtn.first().click();
  }
  await expect(outcomeSection).toContainText('Cleared by fee earner', {
    timeout: 15_000,
  });
  await page
    .getByLabel(/I confirm the parties listed are complete/)
    .check();

  const submitBtn = page.getByRole('button', { name: 'Submit', exact: true });
  await expect(submitBtn).toBeEnabled({ timeout: 10_000 });
  await submitBtn.click();

  await expect(page.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
  await expect(page).toHaveURL(/\/matters\/(M-\d+)$/, { timeout: 25_000 });
  const match = /\/matters\/(M-\d+)$/.exec(page.url());
  expect(match?.[1]).toBeTruthy();
  return match![1]!;
}

test.describe.serial('S1-05: High-risk opening sign-off, opening gate & overrides', () => {
  function e2eS105TenantContext() {
    process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
    process.env.PLATFORM_ENVIRONMENT ??= 'test';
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
      correlationId: 'e2e-s105-opening-gate',
    });
  }

  test('1. High-risk matter receives permanent number, stays Prospective through Stage 1 Partner & Stage 2 Risk approvals, then opens Active', async ({
    browser,
  }) => {
    await resetClientCddForE2e('organisation', 'O-000001');
    const ctx = e2eS105TenantContext();
    const matterRepo = new TenantMatterRepository();
    let matterId = '';
    let matterNumber = '';

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      matterId = await submitNewMatterAsFeeEarner(fePage, {
        clientId: 'O-000001',
        instructingSearch: 'Alun Davies',
        instructingPersonId: 'P-000017',
        title: `S1-05 High-Risk E2E Opening ${Date.now()}`,
        practiceAreaId: 'work_type.corporate_and_commercial',
        workTypeSubcategoryId:
          'work_type.corporate_and_commercial_company_formations_and_structures',
        responsiblePartnerId: 'P-000038',
        highRisk: true,
      });
      const gatePanel = fePage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toBeVisible({ timeout: 15_000 });
      await expect(gatePanel).toContainText('Pending Partner approval');
      const storedAfterSubmit = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedAfterSubmit?.responsiblePartnerId).toBe('P-000038');
      expect(storedAfterSubmit?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(storedAfterSubmit?.matterNumber).toMatch(/^[A-Z0-9_-]+-\d{4}$/);
      matterNumber = storedAfterSubmit!.matterNumber;
      await fePage.getByRole('tab', { name: /^Record/ }).click();
      await expect(fePage.locator('.main-area')).toContainText(
        matterNumber,
        { timeout: 10_000 },
      );
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // R764 / R1012: Responsible partner (Gethin Lloyd, P-000038) must NOT see Stage 1 Partner approve,
    // and sees the explanation line in place of the button on both the matter page and Home.
    const mpContext = await browser.newContext({
      storageState: storageStatePathFor('managing_partner'),
    });
    const mpPage = await mpContext.newPage();
    const mpErrors = attachPageErrorCollector(mpPage);
    try {
      await mpPage.goto(`/matters/${matterId}`);
      await expect(mpPage.getByTestId('matter-opening-gate-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(mpPage.getByTestId('hro-partner-approve-btn')).toHaveCount(0);
      await expect(
        mpPage.getByTestId('hro-partner-approve-blocked-reason'),
      ).toContainText(
        "You're the lead fee earner or responsible partner on this matter, so a different Partner must approve it.",
      );
      await mpPage.goto('/');
      const hroHomeRow = mpPage
        .locator('[data-testid^="home-hro-row-"]')
        .filter({ hasText: matterNumber });
      await expect(hroHomeRow).toHaveCount(1, { timeout: 15_000 });
      await expect(hroHomeRow.locator('[data-testid^="home-hro-approve-"]')).toHaveCount(0);
      await expect(hroHomeRow.locator('[data-testid^="home-hro-blocked-"]')).toContainText(
        "You're the lead fee earner or responsible partner on this matter, so a different Partner must approve it.",
      );
      expect(mpErrors).toEqual([]);
    } finally {
      await mpContext.close();
    }

    // Stage 1: Independent Partner (Rhian Morgan, P-000001) approves; Stage 2 Risk & Compliance remains required
    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      // Stage 1: Independent Partner (Rhian Morgan, P-000001) approves; no blocked message is shown
      await partnerPage.goto(`/matters/${matterId}`);
      await expect(
        partnerPage.getByTestId('hro-partner-approve-blocked-reason'),
      ).toHaveCount(0);
      const partnerApproveBtn = partnerPage.getByTestId('hro-partner-approve-btn');
      await expect(partnerApproveBtn).toBeVisible({ timeout: 15_000 });
      await partnerApproveBtn.click();

      const gatePanel = partnerPage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toContainText('Pending Risk & Compliance approval', {
        timeout: 15_000,
      });
      await expect(gatePanel).toContainText('Stage 1 Partner approved by Rhian Morgan');
      const midStored = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(midStored?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(partnerErrors).toEqual([]);
    } finally {
      await partnerContext.close();
    }

    // R763: High-risk matter requires High-tier CDD on O-000001 before Stage 2 can open the matter
    const feCddContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feCddPage = await feCddContext.newPage();
    const feCddErrors = attachPageErrorCollector(feCddPage);
    try {
      await feCddPage.goto('/organisations/O-000001?tab=compliance');
      const card = feCddPage.getByTestId('cdd-checklist-card');
      await expect(card).toBeVisible({ timeout: 15_000 });
      const startBtn = card.getByRole('button', { name: 'Start CDD' });
      await expect(startBtn).toBeVisible({ timeout: 15_000 });
      await startBtn.click();
      await expect(card.locator('[data-testid^="cdd-item-"]').first()).toBeVisible({
        timeout: 15_000,
      });
      const items = card.locator('[data-testid^="cdd-item-"]');
      const itemCount = await items.count();
      expect(itemCount).toBeGreaterThan(0);
      for (let i = 0; i < itemCount; i++) {
        const item = items.nth(i);
        await item.locator('input[type="text"]').fill(`Verified High-risk CDD item ${i + 1}`);
        await item.getByRole('button', { name: 'Mark recorded' }).click();
        await expect(item).toContainText('Recorded', { timeout: 15_000 });
      }
      const completeBtn = card.getByRole('button', { name: 'Complete CDD' });
      await expect(completeBtn).toBeEnabled({ timeout: 10_000 });
      await completeBtn.click();
      await expect(card).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });
      expect(feCddErrors).toEqual([]);
    } finally {
      await feCddContext.close();
    }

    // Stage 2: Different Risk & Compliance user (Bethan Rees) approves -> matter opens cleanly
    const riskContext = await browser.newContext({
      storageState: storageStatePathFor('risk_compliance'),
    });
    const riskPage = await riskContext.newPage();
    const riskErrors = attachPageErrorCollector(riskPage);
    try {
      await riskPage.goto(`/matters/${matterId}`);
      const complianceApproveBtn = riskPage.getByTestId('hro-compliance-approve-btn');
      await expect(complianceApproveBtn).toBeVisible({ timeout: 15_000 });
      await expect(complianceApproveBtn).toBeEnabled();
      await complianceApproveBtn.click();

      const gatePanel = riskPage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toContainText('Opened', { timeout: 15_000 });
      await expect(gatePanel).toContainText('Approved');
      const finalStored = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(finalStored?.matterStatusId).toBe('matter_status.active');
      expect(riskErrors).toEqual([]);
    } finally {
      await riskContext.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });

  test('1b. Risk & Compliance responsible partner sees Stage 2 blocked message on matter page, Partner Home view, and Risk & Compliance Home view (R1012, R1018)', async ({
    browser,
  }) => {
    const ctx = e2eS105TenantContext();
    const matterRepo = new TenantMatterRepository();
    let stage2MatterId = '';
    let stage2MatterNumber = '';

    const feCreateContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const feCreatePage = await feCreateContext.newPage();
    const feCreateErrors = attachPageErrorCollector(feCreatePage);
    try {
      stage2MatterId = await submitNewMatterAsFeeEarner(feCreatePage, {
        clientId: 'O-000001',
        instructingSearch: 'Alun Davies',
        instructingPersonId: 'P-000017',
        title: `S1-05 R1012 Stage 2 Self-Approval Blocked ${Date.now()}`,
        practiceAreaId: 'work_type.regulatory_and_compliance',
        workTypeSubcategoryId:
          'work_type.regulatory_and_compliance_regulatory_investigations',
        responsiblePartnerId: 'P-000003',
        highRisk: true,
      });
      const storedStage2 = await matterRepo.getMatterById<Matter>(ctx, stage2MatterId, {
        includeRestricted: true,
      });
      expect(storedStage2?.responsiblePartnerId).toBe('P-000003');
      stage2MatterNumber = storedStage2!.matterNumber;
      expect(feCreateErrors).toEqual([]);
    } finally {
      await feCreateContext.close();
    }

    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      await partnerPage.goto(`/matters/${stage2MatterId}`);
      const partnerApproveBtn = partnerPage.getByTestId('hro-partner-approve-btn');
      await expect(partnerApproveBtn).toBeVisible({ timeout: 15_000 });
      await partnerApproveBtn.click();
      await expect(partnerPage.getByTestId('matter-opening-gate-panel')).toContainText(
        'Pending Risk & Compliance approval',
        { timeout: 15_000 },
      );
      expect(partnerErrors).toEqual([]);
    } finally {
      await partnerContext.close();
    }

    const rcCheckContext = await browser.newContext({
      storageState: storageStatePathFor('risk_compliance'),
    });
    const rcCheckPage = await rcCheckContext.newPage();
    const rcCheckErrors = attachPageErrorCollector(rcCheckPage);
    try {
      await rcCheckPage.goto(`/matters/${stage2MatterId}`);
      const gatePanel = rcCheckPage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toBeVisible({ timeout: 15_000 });
      await expect(gatePanel).toContainText('Pending Risk & Compliance approval');
      await expect(rcCheckPage.getByTestId('hro-compliance-approve-btn')).toHaveCount(0);
      await expect(
        rcCheckPage.getByTestId('hro-compliance-approve-blocked-reason'),
      ).toContainText(
        "You're the lead fee earner or responsible partner on this matter, so a different Risk & Compliance officer must approve it.",
      );

      // Bethan holds `partner` + `risk_compliance`, so her Partner Home view renders `sign_offs_and_approvals`
      await rcCheckPage.goto('/?view=partner');
      const stage2HomeRow = rcCheckPage
        .locator('[data-testid^="home-hro-row-"]')
        .filter({ hasText: stage2MatterNumber });
      await expect(stage2HomeRow).toHaveCount(1, { timeout: 15_000 });
      await expect(stage2HomeRow.locator('[data-testid^="home-hro-approve-"]')).toHaveCount(0);
      await expect(stage2HomeRow.locator('[data-testid^="home-hro-blocked-"]')).toContainText(
        "You're the lead fee earner or responsible partner on this matter, so a different Risk & Compliance officer must approve it.",
      );

      // R1018: Risk & Compliance Home view (`high_risk_matters_and_pep_register`) also hides the approve button
      // and shows the blocked explanation while keeping the Review link.
      await rcCheckPage.goto('/?view=risk_compliance');
      const riskHomeRow = rcCheckPage
        .locator('[data-testid^="risk-hro-row-"]')
        .filter({ hasText: stage2MatterNumber });
      await expect(riskHomeRow).toHaveCount(1, { timeout: 15_000 });
      await expect(riskHomeRow.locator('[data-testid^="risk-hro-approve-"]')).toHaveCount(0);
      await expect(riskHomeRow.locator('[data-testid^="risk-hro-blocked-"]')).toContainText(
        "You're the lead fee earner or responsible partner on this matter, so a different Risk & Compliance officer must approve it.",
      );
      await expect(riskHomeRow.getByRole('link', { name: 'Review' })).toBeVisible();
      expect(rcCheckErrors).toEqual([]);
    } finally {
      await rcCheckContext.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });

  test('2. Conveyancing without CDD stays Prospective (override disabled), completes client CDD, and opens via Open matter (R751)', async ({
    browser,
  }) => {
    await resetClientCddForE2e('organisation', 'O-000002');
    const ctx = e2eS105TenantContext();
    const matterRepo = new TenantMatterRepository();
    let matterId = '';

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      matterId = await submitNewMatterAsFeeEarner(fePage, {
        clientId: 'O-000002',
        instructingSearch: 'Mark Bevan',
        instructingPersonId: 'P-000019',
        title: `S1-05 Conveyancing Blocked CDD E2E ${Date.now()}`,
        practiceAreaId: 'work_type.real_estate_and_property',
        workTypeSubcategoryId:
          'work_type.real_estate_and_property_residential_conveyancing',
      });
      const gatePanel = fePage.getByTestId('matter-opening-gate-panel');
      await expect(gatePanel).toBeVisible({ timeout: 15_000 });
      const cddRow = fePage.getByTestId('opening-precondition-cdd_complete');
      await expect(cddRow).toContainText('Blocked');
      const storedBlocked = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedBlocked?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // Partner sees zero Override button for Residential Conveyancing CDD (allowCddOverride: false)
    // and grants an audited override for Funds on Account so Fee Earner can open once CDD completes.
    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      await partnerPage.goto(`/matters/${matterId}`);
      await expect(partnerPage.getByTestId('matter-opening-gate-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        partnerPage.getByTestId('override-precondition-cdd_complete-btn'),
      ).toHaveCount(0);
      await partnerPage
        .getByTestId('override-precondition-funds_on_account-btn')
        .click();
      await partnerPage
        .getByTestId('opening-override-reason-input')
        .fill('Partner undertaking confirmed pending conveyancing search funds.');
      await partnerPage.getByTestId('confirm-opening-override-btn').click();
      await expect(
        partnerPage.getByTestId('opening-precondition-funds_on_account'),
      ).toContainText('Overridden', { timeout: 15_000 });
      expect(partnerErrors).toEqual([]);
    } finally {
      await partnerContext.close();
    }

    // Fee earner completes CDD on O-000002, then returns and clicks Open matter
    const fe2Context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fe2Page = await fe2Context.newPage();
    const fe2Errors = attachPageErrorCollector(fe2Page);
    try {
      await fe2Page.goto('/organisations/O-000002?tab=compliance');
      const card = fe2Page.getByTestId('cdd-checklist-card');
      await expect(card).toBeVisible({ timeout: 15_000 });
      const startBtn = card.getByRole('button', { name: 'Start CDD' });
      await expect(startBtn).toBeVisible({ timeout: 15_000 });
      await startBtn.click();
      await expect(card.locator('[data-testid^="cdd-item-"]').first()).toBeVisible({
        timeout: 15_000,
      });
      const items = card.locator('[data-testid^="cdd-item-"]');
      const itemCount = await items.count();
      expect(itemCount).toBeGreaterThan(0);
      for (let i = 0; i < itemCount; i++) {
        const item = items.nth(i);
        const noteInput = item.locator('input[type="text"]');
        await noteInput.fill(`Verified Harbourline CDD item ${i + 1}`);
        await item.getByRole('button', { name: 'Mark recorded' }).click();
        await expect(item).toContainText('Recorded', { timeout: 15_000 });
      }
      const completeBtn = card.getByRole('button', { name: 'Complete CDD' });
      await expect(completeBtn).toBeEnabled({ timeout: 10_000 });
      await completeBtn.click();
      await expect(card).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });

      await fe2Page.goto(`/matters/${matterId}`);
      await expect(fe2Page.getByTestId('opening-precondition-cdd_complete')).toContainText(
        'Met',
        { timeout: 15_000 },
      );
      await fe2Page.getByTestId('open-prospective-matter-btn').click();
      await expect(fe2Page.getByTestId('matter-opening-gate-panel')).toHaveCount(0, {
        timeout: 15_000,
      });

      const storedOpened = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedOpened?.matterStatusId).toBe('matter_status.active');
      expect(storedOpened?.amlStatus).toBe('Verified');
      expect(fe2Errors).toEqual([]);
    } finally {
      await fe2Context.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });

  test('3. Missing signed engagement stays Prospective, Partner override keeps Prospective until explicit Open matter click (R751)', async ({
    browser,
  }) => {
    const ctx = e2eS105TenantContext();
    const matterRepo = new TenantMatterRepository();
    let matterId = '';

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      matterId = await submitNewMatterAsFeeEarner(fePage, {
        clientId: 'O-000001',
        instructingSearch: 'Alun Davies',
        instructingPersonId: 'P-000017',
        title: `S1-05 Tribunal Engagement Override E2E ${Date.now()}`,
        practiceAreaId: 'work_type.employment_and_hr',
        workTypeSubcategoryId: 'work_type.employment_and_hr_tribunal_claims',
      });
      const engRow = fePage.getByTestId('opening-precondition-engagement_signed');
      await expect(engRow).toBeVisible({ timeout: 15_000 });
      await expect(engRow).toContainText('Blocked');
      const storedInitial = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedInitial?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // Partner records override (matter must remain Prospective per R751), then clicks Open matter
    const partnerContext = await browser.newContext({
      storageState: storageStatePathFor('partner'),
    });
    const partnerPage = await partnerContext.newPage();
    const partnerErrors = attachPageErrorCollector(partnerPage);
    try {
      await partnerPage.goto(`/matters/${matterId}`);
      await partnerPage.getByTestId('override-precondition-engagement_signed-btn').click();
      await partnerPage
        .getByTestId('opening-override-reason-input')
        .fill('Urgent ACAS deadline requires immediate filing ahead of signed letter.');
      await partnerPage.getByTestId('confirm-opening-override-btn').click();

      const engRow = partnerPage.getByTestId('opening-precondition-engagement_signed');
      await expect(engRow).toContainText('Overridden', { timeout: 15_000 });
      await expect(partnerPage.getByTestId('matter-opening-gate-panel')).toContainText(
        'Ready to open',
      );
      const storedAfterOverride = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedAfterOverride?.matterStatusId).toBe(
        'matter_status.prospective_enquiry',
      );

      await partnerPage.getByTestId('open-prospective-matter-btn').click();
      await expect(partnerPage.getByTestId('matter-opening-gate-panel')).toHaveCount(0, {
        timeout: 15_000,
      });
      const storedOpened = await matterRepo.getMatterById<Matter>(ctx, matterId, {
        includeRestricted: true,
      });
      expect(storedOpened?.matterStatusId).toBe('matter_status.active');
      expect(storedOpened?.amlStatus).toBe('Verified');
      expect(partnerErrors).toEqual([]);
    } finally {
      await partnerContext.close();
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});

test.describe.serial('S1-06: Client Care dispatch, Admin Email Outbox viewer, signed copy upload & Non-Engagement letter', () => {
  test('1. Fee earner sends Client Care PDF, MFA Admin inspects outbox message & PDF, Fee earner uploads signed PDF to unlock opening gate', async ({
    browser,
  }) => {
    const uniqueEmail = `client.care.e2e.${Date.now()}@example.test`;
    let matterId = '';

    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      matterId = await submitNewMatterAsFeeEarner(fePage, {
        clientId: 'O-000001',
        instructingSearch: 'Alun Davies',
        instructingPersonId: 'P-000017',
        title: `S1-06 Client Care E2E ${Date.now()}`,
        practiceAreaId: 'work_type.employment_and_hr',
        workTypeSubcategoryId: 'work_type.employment_and_hr_tribunal_claims',
      });

      const engPanel = fePage.getByTestId('matter-engagement-panel');
      await expect(engPanel).toBeVisible({ timeout: 15_000 });
      await expect(fePage.getByTestId('opening-precondition-engagement_signed')).toContainText(
        'Blocked',
      );

      await fePage.getByTestId('engagement-recipient-email-input').fill(uniqueEmail);
      await fePage.getByTestId('engagement-recipient-name-input').fill('Alun Davies');
      await fePage
        .getByTestId('engagement-intro-note-input')
        .fill('Please find enclosed your Client Care letter.');
      // R848: rapid double-click produces a single idempotent dispatch and outbox row
      await fePage.getByTestId('send-client-care-btn').dblclick();

      await expect(engPanel).toContainText('Sent', { timeout: 20_000 });
      await expect(engPanel).toContainText(uniqueEmail, { timeout: 15_000 });
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // MFA Admin opens Email Outbox, inspects queued message, and downloads PDF attachment
    const adminContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminPage = await adminContext.newPage();
    const adminErrors = attachPageErrorCollector(adminPage);
    try {
      await adminPage.goto('/admin/email-outbox');
      await expect(adminPage.getByTestId('admin-email-outbox-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(adminPage.getByTestId('outbox-messages-table')).toContainText(
        uniqueEmail,
        { timeout: 15_000 },
      );

      const matchingRows = adminPage.locator('tr', { hasText: uniqueEmail });
      await expect(matchingRows).toHaveCount(1);
      const targetRow = matchingRows.first();
      await expect(targetRow).toContainText('pending');
      await targetRow.locator('[data-testid^="inspect-outbox-btn-"]').click();

      const detail = adminPage.getByTestId('outbox-message-detail');
      await expect(detail).toBeVisible({ timeout: 15_000 });
      await expect(detail).toContainText(uniqueEmail);
      await expect(adminPage.getByTestId('outbox-message-text-body')).toContainText(
        'Client Care',
      );

      const attLink = adminPage.getByTestId('outbox-attachment-link-0');
      await expect(attLink).toBeVisible();
      const attHref = await attLink.getAttribute('href');
      expect(attHref).toBeTruthy();

      const attResponse = await adminPage.request.get(attHref!);
      expect(attResponse.status()).toBe(200);
      const pdfBytes = Buffer.from(await attResponse.body());
      expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(adminErrors).toEqual([]);
    } finally {
      await adminContext.close();
    }

    // Fee earner uploads signed PDF copy -> status moves to Signed & returned and engagement gate unlocks
    const fe2Context = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fe2Page = await fe2Context.newPage();
    const fe2Errors = attachPageErrorCollector(fe2Page);
    try {
      await fe2Page.goto(`/matters/${matterId}`);
      const engPanel = fe2Page.getByTestId('matter-engagement-panel');
      await expect(engPanel).toBeVisible({ timeout: 15_000 });

      await fe2Page.getByTestId('engagement-signed-file-input').setInputFiles({
        name: 'e2e-signed-client-care.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n% S1-06 E2E signed copy\n%%EOF\n'),
      });
      await fe2Page
        .getByTestId('engagement-signed-note-input')
        .fill('Signed copy returned by client contact.');
      await fe2Page.getByTestId('upload-engagement-signed-btn').click();

      await expect(engPanel).toContainText('Signed & returned', { timeout: 20_000 });
      await expect(fe2Page.getByTestId('signed-engagement-download-link')).toBeVisible({
        timeout: 15_000,
      });
      await expect(fe2Page.getByTestId('opening-precondition-engagement_signed')).toContainText(
        'Met',
        { timeout: 15_000 },
      );
      expect(fe2Errors).toEqual([]);
    } finally {
      await fe2Context.close();
    }
  });

  test('2. Enquiries coordinator declines an enquiry, sends Non-Engagement letter, and sees task completed', async ({
    browser,
  }) => {
    const uniqueEmail = `noneng.e2e.${Date.now()}@example.test`;
    const coordContext = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const coordPage = await coordContext.newPage();
    const coordErrors = attachPageErrorCollector(coordPage);

    try {
      await coordPage.goto('/enquiries/new');
      await coordPage.locator('#enq-first-name').fill('Tudur');
      await coordPage.locator('#enq-last-name').fill('Prys');
      await coordPage.locator('#enq-phone').fill('029 2010 9900');
      await coordPage
        .locator('#enq-practice-area')
        .selectOption('work_type.employment_and_hr');
      await coordPage
        .locator('#enq-subcat')
        .selectOption('work_type.employment_and_hr_tribunal_claims');
      await coordPage
        .locator('#enq-summary')
        .fill('Out-of-scope criminal representation request');
      await coordPage
        .locator('#enq-notes')
        .fill('Caller asked for magistrates court criminal defence representation.');
      await coordPage.locator('#enq-privacy-notice').selectOption('yes');
      await coordPage.getByRole('button', { name: 'Send to Team' }).first().click();

      await expect(coordPage).toHaveURL(/\/enquiries\/(ENQ-\d+)$/, { timeout: 20_000 });

      await coordPage.getByRole('button', { name: 'More ▾' }).click();
      await coordPage.getByRole('menuitem', { name: 'Decline' }).click();
      await coordPage
        .locator('#close-reason-select')
        .selectOption({ label: 'Outside our expertise' });
      await coordPage
        .locator('#close-notes-input')
        .fill('Criminal law instructions are outside practice scope.');
      await coordPage.getByRole('button', { name: 'Decline enquiry' }).click();

      const nonEngPanel = coordPage.getByTestId('enquiry-non-engagement-panel');
      await expect(nonEngPanel).toBeVisible({ timeout: 20_000 });
      await expect(nonEngPanel).toContainText('Task open: Send non-engagement letter', {
        timeout: 15_000,
      });

      await coordPage
        .getByTestId('non-engagement-recipient-email-input')
        .fill(uniqueEmail);
      await coordPage.getByTestId('send-non-engagement-btn').click();

      await expect(nonEngPanel).toContainText('Non-engagement task completed', {
        timeout: 20_000,
      });
      await expect(nonEngPanel).toContainText(uniqueEmail, { timeout: 15_000 });
      expect(coordErrors).toEqual([]);
    } finally {
      await coordContext.close();
    }
  });
});

test.describe.serial('S1-07: Quote POA, Price Transparency, PDF download, email dispatch & offline record', () => {
  test('1. Fee earner creates quote with POA and Price Transparency, downloads clean PDF, queues email dispatch & verifies offline option has no chase', async ({
    browser,
  }) => {
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);

    try {
      const uniqueEmail = `s107.quote.e2e.${Date.now()}@example.test`;
      await fePage.goto('/quotes/new');
      // R1010: New quote starts with practice area unselected
      await expect(fePage.locator('#qte-practice-area')).toHaveValue('');
      await expect(fePage.locator('#qte-prospect-email-hint')).toContainText(
        'Needed to send the quote by email.',
      );
      await fePage.locator('#qte-first-name').fill('Nia');
      await fePage.locator('#qte-surname').fill('Tomos');
      await fePage
        .locator('#qte-scope')
        .fill('Freehold residential purchase and Land Registry registration.');
      await fePage.locator('#qte-fee-amount').fill('1650');

      // R1010: Saving without a practice area shows inline error and focuses the select
      await fePage.getByRole('button', { name: 'Save as draft' }).click();
      await expect(fePage.locator('#qte-practice-area-error')).toContainText(
        'Please select a practice area.',
      );
      await expect(fePage.locator('#qte-practice-area')).toBeFocused();
      await expect(fePage).toHaveURL(/\/quotes\/new$/);

      await fePage
        .locator('#qte-practice-area')
        .selectOption('work_type.real_estate_and_property');
      await fePage
        .locator('#qte-work-type')
        .selectOption('work_type.real_estate_and_property_residential_conveyancing');
      await expect(fePage.getByTestId('quote-price-transparency-preview')).toContainText(
        'conveyancing',
        { timeout: 10_000 },
      );

      // R1011: Sending by email with no address shows aria-invalid field error, focuses input, and sends nothing
      await fePage.getByTestId('quote-form-send-email-btn').click();
      await expect(fePage.locator('#qte-prospect-email-error')).toBeVisible();
      await expect(fePage.locator('#qte-prospect-email')).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      const emailDescribedBy = await fePage
        .locator('#qte-prospect-email')
        .getAttribute('aria-describedby');
      expect(emailDescribedBy).toContain('qte-prospect-email-error');
      await expect(fePage.locator('#qte-prospect-email')).toBeFocused();
      await expect(fePage).toHaveURL(/\/quotes\/new$/);

      await fePage.locator('#qte-prospect-email').fill(uniqueEmail);
      await fePage.getByTestId('quote-poa-toggle').check();
      await fePage.getByTestId('quote-poa-amount-input').fill('500');
      await fePage
        .getByTestId('quote-transparency-custom-note')
        .fill('Includes gifted deposit verification.');

      await fePage.getByRole('button', { name: 'Save as draft' }).click();
      await expect(fePage).toHaveURL(/\/quotes\/(QTE-\d{4}-\d+)$/, { timeout: 20_000 });
      const quoteId = fePage.url().match(/\/quotes\/(QTE-\d{4}-\d+)$/)?.[1] ?? '';
      expect(quoteId).toBeTruthy();

      const pdfRes = await fePage.request.get(`/api/quotes/${encodeURIComponent(quoteId)}/pdf`);
      expect(pdfRes.status()).toBe(200);
      expect(pdfRes.headers()['content-type']).toBe('application/pdf');
      const pdfBytes = await pdfRes.body();
      expect(pdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(JSON.stringify(pdfRes.headers())).not.toMatch(/amlStatus|clientCddStatus/);

      await expect(fePage.getByTestId('quote-poa-summary-row')).toContainText('£500.00');
      await fePage.getByTestId('quote-send-email-open-btn').click();
      await expect(fePage.getByTestId('quote-send-email-input')).toHaveValue(uniqueEmail);
      await fePage.getByTestId('quote-send-email-submit-btn').click();

      await expect(fePage.getByTestId('quote-outbox-queued-banner')).toBeVisible({
        timeout: 15_000,
      });
      await expect(fePage.getByTestId('quote-chase-summary')).toContainText('Active', {
        timeout: 15_000,
      });
      await expect(fePage.getByTestId('quote-price-transparency-card')).toContainText(
        'Includes gifted deposit verification.',
      );

      // Offline dispatch flow creates Sent status with zero automated follow-up chase, even without an email address (R1011)
      await fePage.goto('/quotes/new');
      await expect(fePage.locator('#qte-practice-area')).toHaveValue('');
      await fePage.locator('#qte-first-name').fill('Bryn');
      await fePage.locator('#qte-surname').fill('Madoc');
      await fePage
        .locator('#qte-practice-area')
        .selectOption('work_type.corporate_and_commercial');
      await fePage.locator('#qte-scope').fill('Standalone commercial contract advice.');
      await fePage.locator('#qte-fee-amount').fill('950');
      await fePage.getByTestId('quote-form-save-offline-btn').click();
      await expect(fePage).toHaveURL(/\/quotes\/(QTE-\d{4}-\d+)$/, { timeout: 20_000 });
      await expect(fePage.getByTestId('quote-chase-summary')).toHaveCount(0, {
        timeout: 10_000,
      });

      // Earlier draft-then-mark-offline flow on the quote detail page also records Sent with no chase summary (R1017)
      await fePage.goto('/quotes/new');
      await expect(fePage.locator('#qte-practice-area')).toHaveValue('');
      await fePage.locator('#qte-first-name').fill('Sian');
      await fePage.locator('#qte-surname').fill('Pritchard');
      await fePage.locator('#qte-prospect-email').fill(`offline.${Date.now()}@example.test`);
      await fePage
        .locator('#qte-practice-area')
        .selectOption('work_type.corporate_and_commercial');
      await fePage
        .locator('#qte-scope')
        .fill('Standalone commercial contract advice (draft to offline).');
      await fePage.locator('#qte-fee-amount').fill('850');
      await fePage.getByRole('button', { name: 'Save as draft' }).click();
      await expect(fePage).toHaveURL(/\/quotes\/(QTE-\d{4}-\d+)$/, { timeout: 20_000 });

      await fePage.getByTestId('quote-mark-offline-open-btn').click();
      await fePage.getByTestId('quote-mark-offline-note-input').fill('Posted in envelope');
      await fePage.getByTestId('quote-mark-offline-submit-btn').click();
      await expect(fePage.getByTestId('quote-chase-summary')).toHaveCount(0, {
        timeout: 10_000,
      });
      await expect(fePage.locator('main')).toContainText('Sent', { timeout: 10_000 });
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }
  });
});

test.describe.serial('S1-08: Joined Stage 1 journey — Enquiry -> Quote -> CDD -> Client Care -> Money on Account -> Open Matter', () => {
  function e2eS108AdminTenantContext() {
    process.env.PLATFORM_TENANT_PACKAGE_DIR ??= 'client-not-a-law-firm';
    process.env.PLATFORM_ENVIRONMENT ??= 'test';
    process.env.PLATFORM_POSTGRES_HOST ??= '127.0.0.1';
    process.env.PLATFORM_POSTGRES_PORT ??= '5432';
    process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD ??= 'onesquared_local_runtime';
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
      correlationId: 'e2e-s108-stage1-journey',
    });
  }

  test('1. Full joined Stage 1 journey across Enquiry, Quote POA, CDD, Engagement Letter, Money on Account & Finance receipt opens matter and persists 3 PDF outbox rows', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const suffix = Date.now();
    const uniqueEmail = `stage1.s108.${suffix}@example.test`;
    const firstName = 'Gwilym';
    const surname = `Humphreys${suffix}`;
    let enquiryId = '';
    let quoteId = '';
    let clientId = '';
    let matterId = '';
    let moaPaymentRef = '';

    // 1. Enquiries Coordinator creates a Residential Conveyancing enquiry and sends to team
    const coordContext = await browser.newContext({
      storageState: storageStatePathFor('enquiries_coordinator'),
    });
    const coordPage = await coordContext.newPage();
    const coordErrors = attachPageErrorCollector(coordPage);
    try {
      await coordPage.goto('/enquiries/new');
      await expect(coordPage.locator('#enq-first-name')).toBeVisible({ timeout: 15_000 });
      await coordPage.locator('#enq-first-name').fill(firstName);
      await coordPage.locator('#enq-last-name').fill(surname);
      await coordPage.locator('#enq-phone').fill('029 2010 9944');
      await coordPage.locator('#enq-email').fill(uniqueEmail);
      await coordPage
        .locator('#enq-practice-area')
        .selectOption('work_type.real_estate_and_property');
      await coordPage
        .locator('#enq-subcat')
        .selectOption('work_type.real_estate_and_property_residential_conveyancing');
      await coordPage
        .locator('#enq-summary')
        .fill(`Residential freehold purchase ${suffix}`);
      await coordPage
        .locator('#enq-notes')
        .fill('Client seeks conveyancing representation for freehold purchase.');
      await coordPage.locator('#enq-privacy-notice').selectOption('yes');
      await coordPage.getByRole('button', { name: 'Send to Team' }).first().click();

      await expect(coordPage).toHaveURL(/\/enquiries\/(ENQ-\d+)$/, { timeout: 20_000 });
      enquiryId = coordPage.url().match(/\/enquiries\/(ENQ-\d+)$/)?.[1] ?? '';
      expect(enquiryId).toMatch(/^ENQ-\d+$/);
      expect(coordErrors).toEqual([]);
    } finally {
      await coordContext.close();
    }

    // 2. Fee Earner creates Quote from Enquiry (Residential Conveyancing, £500 POA), verifies PDF, emails it, records Accepted, and converts to prospective matter
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      await fePage.goto(`/enquiries/${enquiryId}`);
      await expect(fePage.getByRole('link', { name: 'Create quote' })).toBeVisible({
        timeout: 15_000,
      });
      await fePage.getByRole('link', { name: 'Create quote' }).click();
      await expect(fePage).toHaveURL(
        new RegExp(`/quotes/new\\?enquiryId=${enquiryId}`),
        { timeout: 15_000 },
      );

      await expect(fePage.locator('#qte-practice-area')).toHaveValue(
        'work_type.real_estate_and_property',
        { timeout: 10_000 },
      );
      await expect(fePage.locator('#qte-work-type')).toHaveValue(
        'work_type.real_estate_and_property_residential_conveyancing',
        { timeout: 10_000 },
      );
      await expect(fePage.locator('#qte-prospect-email')).toHaveValue(uniqueEmail);
      await expect(fePage.getByTestId('quote-price-transparency-preview')).toContainText(
        'conveyancing',
        { timeout: 10_000 },
      );
      await fePage
        .locator('#qte-scope')
        .fill('Freehold residential purchase and Land Registry registration.');
      await fePage.locator('#qte-fee-amount').fill('1500');
      await fePage.getByTestId('quote-poa-toggle').check();
      await fePage.getByTestId('quote-poa-amount-input').fill('500');
      await fePage.getByRole('button', { name: 'Save as draft' }).click();

      await expect(fePage).toHaveURL(/\/quotes\/(QTE-\d{4}-\d+)$/, { timeout: 20_000 });
      quoteId = fePage.url().match(/\/quotes\/(QTE-\d{4}-\d+)$/)?.[1] ?? '';
      expect(quoteId).toMatch(/^QTE-\d{4}-\d+$/);

      const quotePdfRes = await fePage.request.get(
        `/api/quotes/${encodeURIComponent(quoteId)}/pdf`,
      );
      expect(quotePdfRes.status()).toBe(200);
      expect(quotePdfRes.headers()['content-type']).toBe('application/pdf');
      const quotePdfBytes = await quotePdfRes.body();
      expect(quotePdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(JSON.stringify(quotePdfRes.headers())).not.toMatch(/amlStatus|clientCddStatus/);

      await fePage.getByTestId('quote-send-email-open-btn').click();
      await fePage.getByTestId('quote-send-email-submit-btn').click();
      await expect(fePage.getByTestId('quote-outbox-queued-banner')).toBeVisible({
        timeout: 15_000,
      });

      await fePage.getByRole('button', { name: 'Record outcome' }).click();
      await fePage.getByRole('button', { name: 'Save outcome' }).click();
      await expect(
        fePage.getByRole('button', { name: 'Convert to matter' }).first(),
      ).toBeVisible({ timeout: 15_000 });
      await fePage.getByRole('button', { name: 'Convert to matter' }).first().click();

      await expect(fePage).toHaveURL(/\/matters\/new\?/, { timeout: 20_000 });
      const clientIdMatch = fePage.url().match(/[?&]clientId=([^&]+)/);
      clientId = clientIdMatch?.[1] ? decodeURIComponent(clientIdMatch[1]) : '';
      expect(clientId).toMatch(/^P-\d+$/);

      const partnerSelect = fePage.locator('#nm-partner');
      if ((await partnerSelect.count()) > 0 && !(await partnerSelect.inputValue())) {
        await partnerSelect.selectOption('P-000001');
      }

      const partiesSection = fePage.locator('section[aria-labelledby="card-2-heading"]');
      const clientCapSelect = partiesSection.locator(
        'select[aria-label="Client\'s role in this matter"]',
      );
      if ((await clientCapSelect.count()) > 0 && !(await clientCapSelect.first().inputValue())) {
        await clientCapSelect.first().selectOption({ index: 1 });
      }
      const addPartyBtn = partiesSection.getByRole('button', { name: 'Add party' });
      if (!(await addPartyBtn.isVisible())) {
        await fePage.locator('#card-2-heading').click();
      }
      await addPartyBtn.click();
      await expect(fePage.locator('#nm-party-relationship')).toBeVisible({ timeout: 10_000 });
      await fePage.locator('#nm-party-relationship').selectOption('OP');
      const partyCapSelect = fePage.locator('#nm-party-capacity-select');
      await expect(partyCapSelect).toBeEnabled({ timeout: 10_000 });
      await partyCapSelect.selectOption({ index: 1 });
      const orgSearch = fePage.getByRole('searchbox', {
        name: 'Search existing organisations',
      });
      await orgSearch.fill('Ty Glas Development Limited');
      const existingOrgSelect = fePage.locator('#nm-party-existing-search');
      await expect(existingOrgSelect.locator('option[value="O-000016"]')).toHaveCount(
        1,
        { timeout: 10_000 },
      );
      await existingOrgSelect.selectOption('O-000016');
      await fePage
        .getByRole('button', { name: /Add Ty Glas Development Limited as party/i })
        .click();
      await expect(partiesSection).toContainText('Ty Glas Development Limited');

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
      const matchBtnCount = await sameNoConflictBtns.count();
      for (let i = 0; i < matchBtnCount; i++) {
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
        await noteInputs.nth(i).fill('Client prior instruction checked and unrelated.');
      }

      const outcomeSection = fePage.getByRole('region', {
        name: '6 · OUTCOME AND DECLARATION',
      });
      const outcomeMaxBtn = outcomeSection.getByRole('button', { name: 'Maximise' });
      if ((await outcomeMaxBtn.count()) > 0 && (await outcomeMaxBtn.first().isVisible())) {
        await outcomeMaxBtn.first().click();
      }
      await expect(outcomeSection).toContainText('Cleared by fee earner', { timeout: 15_000 });
      await fePage
        .getByLabel(/I confirm the parties listed are complete/)
        .check();
      const submitBtn = fePage.getByRole('button', { name: 'Submit', exact: true });
      await expect(submitBtn).toBeEnabled({ timeout: 10_000 });
      await submitBtn.click();

      await expect(fePage.locator('[data-testid="matter-error-summary"]')).toHaveCount(0);
      await expect(fePage).toHaveURL(/\/matters\/(M-\d+)$/, { timeout: 25_000 });
      matterId = fePage.url().match(/\/matters\/(M-\d+)$/)?.[1] ?? '';
      expect(matterId).toMatch(/^M-\d+$/);

      // Opening gate blocks both CDD and Funds on Account preconditions initially
      await expect(fePage.getByTestId('opening-precondition-cdd_complete')).toContainText(
        'Blocked',
        { timeout: 15_000 },
      );
      await expect(fePage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Blocked',
      );

      // 3. Complete Client CDD for newly created Person client
      await fePage.goto(`/people/${clientId}?tab=compliance`);
      const cddCard = fePage.getByTestId('cdd-checklist-card');
      await expect(cddCard).toBeVisible({ timeout: 15_000 });
      await cddCard.getByRole('button', { name: 'Start CDD' }).click();
      await expect(cddCard.locator('[data-testid^="cdd-item-"]').first()).toBeVisible({
        timeout: 15_000,
      });
      const items = cddCard.locator('[data-testid^="cdd-item-"]');
      const itemCount = await items.count();
      expect(itemCount).toBeGreaterThan(0);
      for (let i = 0; i < itemCount; i++) {
        const item = items.nth(i);
        await item.locator('input[type="text"]').fill(`Stage 1 CDD check ${i + 1}`);
        await item.getByRole('button', { name: 'Mark recorded' }).click();
        await expect(item).toContainText('Recorded', { timeout: 15_000 });
      }
      await cddCard.getByRole('button', { name: 'Complete CDD' }).click();
      await expect(cddCard).toContainText('Recorded manually by Dafydd Evans', {
        timeout: 15_000,
      });

      // 4. Send Client Care engagement letter PDF & upload signed copy
      await fePage.goto(`/matters/${matterId}`);
      await expect(fePage.getByTestId('opening-precondition-cdd_complete')).toContainText('Met', {
        timeout: 15_000,
      });
      await fePage.getByTestId('engagement-recipient-email-input').fill(uniqueEmail);
      await fePage.getByTestId('send-client-care-btn').click();
      await expect(fePage.getByTestId('matter-engagement-panel')).toContainText('Sent', {
        timeout: 15_000,
      });
      await fePage.getByTestId('engagement-signed-file-input').setInputFiles({
        name: 'stage1-signed-engagement.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n% Stage 1 signed Client Care copy\n%%EOF\n'),
      });
      await fePage.getByTestId('upload-engagement-signed-btn').click();
      await expect(fePage.getByTestId('matter-engagement-panel')).toContainText(
        'Signed & returned',
        { timeout: 20_000 },
      );
      await expect(fePage.getByTestId('signed-engagement-download-link')).toBeVisible({
        timeout: 15_000,
      });

      // 5. Fee earner sends £500 Money on Account request (pre-filled from Quote); cannot record receipt
      const moaPanel = fePage.getByTestId('matter-moa-panel');
      await expect(moaPanel).toBeVisible({ timeout: 15_000 });
      await expect(fePage.getByTestId('moa-record-receipt-panel')).toHaveCount(0);
      await expect(fePage.getByTestId('moa-amount-input')).toHaveValue('500.00');
      // R904 regression check: tab switching unmounts the panel but preserves Money on Account draft state
      await fePage.getByTestId('moa-amount-input').fill('750.00');
      await fePage.getByRole('tab', { name: 'Time & billing' }).click();
      await expect(moaPanel).toHaveCount(0);
      await fePage.getByRole('tab', { name: 'Overview' }).click();
      await expect(moaPanel).toBeVisible();
      await expect(fePage.getByTestId('moa-amount-input')).toHaveValue('750.00');
      await fePage.getByTestId('moa-amount-input').fill('500.00');
      await fePage.getByTestId('moa-recipient-email-input').fill(uniqueEmail);
      await fePage.getByTestId('moa-send-request-btn').click();

      await expect(fePage.getByTestId('moa-requests-list')).toContainText('£500.00', {
        timeout: 20_000,
      });
      moaPaymentRef = (
        (await fePage
          .getByTestId('moa-requests-list')
          .locator('.worklist-title strong')
          .first()
          .textContent()) ?? ''
      ).trim();
      expect(moaPaymentRef).toMatch(/^[A-Z0-9]{2,6}-[A-Z0-9-]+-\d{2}$/);
      expect(moaPaymentRef.length).toBeLessThanOrEqual(18);
      await expect(fePage.getByTestId('moa-requests-list')).toContainText('**-**-00');
      await expect(fePage.getByTestId('moa-requests-list')).toContainText('******00');
      await expect(fePage.getByTestId('moa-requests-list')).not.toContainText('00-00-00');
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // 6. Finance opens matter, verifies no CDD leakage (R812), uploads proof & records £500 receipt
    const finContext = await browser.newContext({
      storageState: storageStatePathFor('finance'),
    });
    const finPage = await finContext.newPage();
    const finErrors = attachPageErrorCollector(finPage);
    try {
      await finPage.goto(`/matters/${matterId}`);
      await expect(finPage.getByTestId('matter-opening-gate-panel')).toBeVisible({
        timeout: 15_000,
      });
      await expect(finPage.getByTestId('opening-precondition-cdd_complete')).toContainText(
        'Not available',
      );
      await expect(finPage.getByTestId('moa-record-receipt-panel')).toBeVisible();

      await finPage.getByTestId('moa-receipt-file-input').setInputFiles({
        name: 'stage1-remittance-advice.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n% Stage 1 bank remittance advice\n%%EOF\n'),
      });
      await finPage.getByTestId('moa-receipt-bank-ref-input').fill(`FPS-${moaPaymentRef}`);
      await finPage.getByTestId('moa-record-receipt-btn').click();

      await expect(finPage.getByTestId('opening-precondition-funds_on_account')).toContainText(
        'Met',
        { timeout: 20_000 },
      );
      await expect(
        finPage.locator('[data-testid^="moa-receipt-download-link-"]').first(),
      ).toBeVisible({ timeout: 15_000 });

      await finPage.getByRole('tab', { name: 'Time & billing' }).click();
      await expect(finPage.getByTestId('finance-tab-moa-banner')).toContainText(
        'Funds cleared',
        { timeout: 15_000 },
      );
      expect(finErrors).toEqual([]);
    } finally {
      await finContext.close();
    }

    // 7. Fee Earner clicks Open matter -> matter opens cleanly as Active with permanent number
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
      await feOpenPage.getByTestId('open-prospective-matter-btn').click();
      await expect(feOpenPage.getByTestId('matter-opening-gate-panel')).toHaveCount(0, {
        timeout: 20_000,
      });
      expect(feOpenErrors).toEqual([]);
    } finally {
      await feOpenContext.close();
    }

    // 8. Admin inspects MOA config summary (masked bank details) & verifies all 3 PDF outbox emails in PG
    const adminContext = await browser.newContext({
      storageState: storageStatePathFor('admin'),
    });
    const adminPage = await adminContext.newPage();
    const adminErrors = attachPageErrorCollector(adminPage);
    try {
      await adminPage.goto('/admin/email-outbox');
      const moaAdminCard = adminPage.getByTestId('admin-moa-config-summary');
      await expect(moaAdminCard).toBeVisible({ timeout: 15_000 });
      await expect(moaAdminCard).toContainText('**-**-00');
      await expect(moaAdminCard).toContainText('******00');
      await expect(moaAdminCard).toContainText(
        "Client account bank details are set in the firm's configuration and shown here read-only; a screen to edit them in the app is planned.",
      );
      await expect(moaAdminCard).not.toContainText('Changes to client account bank details');
      await expect(
        adminPage.locator('[data-testid="outbox-status-filter"] option[value="dropped_barrier"]'),
      ).toHaveText('Dropped (information barrier)');
      expect(adminErrors).toEqual([]);
    } finally {
      await adminContext.close();
    }

    const adminCtx = e2eS108AdminTenantContext();
    const matterRepo = new TenantMatterRepository();
    const moaRepo = new TenantMoneyOnAccountRepository();
    const outboxRepo = new TenantOutboxRepository();
    try {
      const openedMatter = await matterRepo.getMatterById<Matter>(adminCtx, matterId, {
        includeRestricted: true,
      });
      expect(openedMatter?.matterStatusId).toBe('matter_status.active');
      expect(openedMatter?.matterNumber).toMatch(/^[A-Z0-9_-]+-\d{4}$/);

      const storedRequests = await moaRepo.listRequestsForMatter(adminCtx, matterId);
      expect(storedRequests.length).toBe(1);
      expect(storedRequests[0]!.status).toBe('received');

      const [quoteOutbox, matterOutbox] = await Promise.all([
        outboxRepo.listOutboxRecords(adminCtx, { quoteId }),
        outboxRepo.listOutboxRecords(adminCtx, { matterId }),
      ]);
      const matchingOutbox = Array.from(
        new Map(
          [...quoteOutbox, ...matterOutbox].map((r) => [r.id, r]),
        ).values(),
      ).filter((r) => r.recipients.to.includes(uniqueEmail));
      expect(matchingOutbox.length).toBe(3);
      for (const row of matchingOutbox) {
        const att = await outboxRepo.getVisibleOutboxAttachmentForAdmin(adminCtx, {
          outboxId: row.id,
          ordinal: 0,
          viewerId: 'P-000004',
        });
        expect(att).not.toBeNull();
        expect(
          Buffer.from(att!.contentBytes).subarray(0, 5).toString('ascii'),
        ).toBe('%PDF-');
      }
      expect(JSON.stringify(matchingOutbox)).not.toMatch(/amlStatus|clientCddStatus/);
    } finally {
      await getGlobalTenantPostgresPoolManager().closeAllPools();
    }
  });
});

test.describe('S1-09a: Information barriers E2E journey', () => {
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

  test('fee_earner is refused /barriers; MFA risk_compliance creates matter barrier, sees /matters badge, admin sees masked count only, and lifts barrier cleanly', async ({
    browser,
  }) => {
    const uniqueName = `E2E Harbour Conflict Screen ${Date.now().toString(36)}`;
    const targetMatterId = 'M-000016';

    // 1. Fee earner is refused /barriers and does not see the left-rail link
    const feContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const fePage = await feContext.newPage();
    const feErrors = attachPageErrorCollector(fePage);
    try {
      await fePage.goto('/barriers');
      await expect(fePage.getByTestId('barriers-access-denied')).toBeVisible({
        timeout: 15_000,
      });
      await expect(fePage.getByTestId('new-barrier-button')).toHaveCount(0);
      await expect(
        fePage.locator('aside.left-rail a.rail-item[href="/barriers"]'),
      ).toHaveCount(0);
      expect(feErrors).toEqual([]);
    } finally {
      await feContext.close();
    }

    // 2. Risk & Compliance with MFA creates barrier, views /matters/[id] badge, checks Admin masked count, and lifts cleanly
    const rcActor = findActor('risk_compliance');
    const rcContext = await browser.newContext();
    await rcContext.addCookies([
      buildSignedCookieForActor(rcActor, { mfaVerified: true }),
    ]);
    const rcPage = await rcContext.newPage();
    const rcErrors = attachPageErrorCollector(rcPage);

    try {
      await rcPage.goto('/barriers');
      await expect(rcPage.getByTestId('new-barrier-button')).toBeVisible({
        timeout: 15_000,
      });
      await rcPage.getByTestId('new-barrier-button').click();
      await expect(rcPage.getByTestId('barrier-form-drawer')).toBeVisible();

      await rcPage.locator('#barrier-name-input').fill(uniqueName);
      await rcPage.locator('#barrier-approver-select').selectOption('P-000003');
      await rcPage
        .locator('#barrier-reason-input')
        .fill('Automated Playwright conflict separation verification');
      // S1-09b UI checks: document scope note, employee exclusion on person search, and client cascade banner + team pre-fill
      await rcPage.getByTestId('barrier-target-type-select').selectOption('document');
      await expect(rcPage.getByTestId('barrier-document-scope-note')).toContainText(
        'To restrict a single file uploaded to SharePoint, place a barrier on the matter.',
      );
      await rcPage.getByTestId('barrier-target-type-select').selectOption('person');
      await rcPage.getByTestId('barrier-target-search-input').fill('Rhian');
      await expect(rcPage.getByText('No matching accessible targets found.')).toBeVisible({
        timeout: 10_000,
      });

      await rcPage.getByTestId('barrier-target-type-select').selectOption('organisation');
      await rcPage.getByTestId('barrier-target-search-input').fill('Penarth Estates Ltd');
      const orgHit = rcPage
        .getByTestId('barrier-target-search-results')
        .getByRole('button', { name: /Penarth Estates Ltd/ })
        .first();
      await expect(orgHit).toBeVisible({ timeout: 10_000 });
      await orgHit.click();
      await expect(rcPage.getByTestId('client-cascade-preview-banner')).toBeVisible({
        timeout: 10_000,
      });
      await expect(
        rcPage.getByRole('button', { name: 'Remove Rhian Morgan from allow-list' }),
      ).toBeVisible();
      await rcPage.getByRole('button', { name: /Remove Penarth Estates Ltd/ }).click();

      await rcPage.getByTestId('barrier-target-type-select').selectOption('matter');
      await rcPage.getByTestId('barrier-target-search-input').fill(targetMatterId);
      const matterHit = rcPage
        .getByTestId('barrier-target-search-results')
        .getByRole('button', { name: /TGL001-0002/ })
        .first();
      await expect(matterHit).toBeVisible({ timeout: 10_000 });
      await matterHit.click();

      const allowSelect = rcPage.getByLabel('Add colleague to allow-list');
      await expect(allowSelect).toBeVisible();
      await expect(allowSelect.locator('option[value="P-000006"]')).toHaveCount(1);
      await allowSelect.selectOption('P-000006');
      await rcPage.getByRole('button', { name: 'Allow', exact: true }).click();
      await expect(
        rcPage.getByRole('button', { name: 'Remove Owain Jenkins from allow-list' }),
      ).toBeVisible();
      // Current user (P-000003 Bethan Rees) is pre-added to the allow-list when opening the create drawer
      await expect(
        rcPage.getByRole('button', { name: 'Remove Bethan Rees from allow-list' }),
      ).toBeVisible();

      await rcPage
        .getByRole('button', { name: 'Create information barrier', exact: true })
        .click();

      const createdCard = rcPage
        .locator('[data-testid^="barrier-card-"]')
        .filter({ hasText: uniqueName });
      await expect(createdCard).toHaveCount(1, { timeout: 15_000 });
      await expect(createdCard).toContainText('Active');
      await expect(createdCard).toContainText('Bethan Rees');
      await expect(createdCard).toContainText('Owain Jenkins');
      const cardTestId = await createdCard.getAttribute('data-testid');
      expect(cardTestId).toMatch(/^barrier-card-BAR-\d+$/);

      // 3. Matter profile header shows the active Information barrier badge
      await rcPage.goto(`/matters/${targetMatterId}`);
      await expect(
        rcPage.getByText('Information barrier', { exact: true }).first(),
      ).toBeVisible({ timeout: 15_000 });

      // 4. Admin sees masked active barrier count summary on /admin without confidential details
      const adminContext = await browser.newContext({
        storageState: storageStatePathFor('admin'),
      });
      const adminPage = await adminContext.newPage();
      const adminErrors = attachPageErrorCollector(adminPage);
      try {
        await adminPage.goto('/admin');
        const summary = adminPage.getByTestId('admin-active-barriers-summary');
        await expect(summary).toBeVisible({ timeout: 15_000 });
        await expect(summary).toContainText(/Active information barriers:\s*[1-9]\d*/);
        await expect(adminPage.locator('body')).not.toContainText(uniqueName);
        expect(adminErrors).toEqual([]);
      } finally {
        await adminContext.close();
      }

      // 5. Risk & Compliance lifts the barrier cleanly
      await rcPage.goto('/barriers');
      const cardOnReturn = rcPage.getByTestId(cardTestId!);
      await expect(cardOnReturn).toBeVisible({ timeout: 15_000 });
      await cardOnReturn.getByRole('button', { name: 'Lift barrier' }).click();
      await expect(rcPage.getByTestId('barrier-lift-drawer')).toBeVisible();
      await rcPage
        .locator('#barrier-lift-reason-input')
        .fill('Conflict cleared after Playwright E2E check');
      await rcPage
        .getByRole('button', { name: 'Confirm lift barrier', exact: true })
        .click();

      await expect(cardOnReturn).toContainText('Lifted', { timeout: 15_000 });
      await expect(cardOnReturn).toContainText(
        'Conflict cleared after Playwright E2E check',
      );
      expect(rcErrors).toEqual([]);
    } finally {
      await rcContext.close();
    }
  });

  test('R1013: Bethan creates an organisation client barrier with visible label and cascade preview, hiding client matters from Dafydd', async ({
    browser,
  }) => {
    // Pre-barrier positive control: Dafydd can see BAY001-0001 on /matters and open /matters/M-000014
    const preFeContext = await browser.newContext({
      storageState: storageStatePathFor('fee_earner'),
    });
    const preFePage = await preFeContext.newPage();
    const preFeErrors = attachPageErrorCollector(preFePage);
    try {
      await preFePage.goto('/matters');
      await expect(preFePage.locator('body')).toContainText('BAY001-0001', {
        timeout: 15_000,
      });
      const preMatterResp = await preFePage.goto('/matters/M-000014');
      expect(preMatterResp?.status()).toBe(200);
      await expect(preFePage.locator('main')).toContainText(
        'New café lease - Mermaid Quay',
        { timeout: 15_000 },
      );
      await preFePage.getByRole('tab', { name: /^Record/ }).click();
      await expect(preFePage.locator('main')).toContainText('BAY001-0001', {
        timeout: 15_000,
      });
      expect(preFeErrors).toEqual([]);
    } finally {
      await preFeContext.close();
    }

    const uniqueName = `E2E Client Barrier ${Date.now().toString(36)}`;
    const rcActor = findActor('risk_compliance');
    const rcContext = await browser.newContext();
    await rcContext.addCookies([
      buildSignedCookieForActor(rcActor, { mfaVerified: true }),
    ]);
    const rcPage = await rcContext.newPage();
    const rcErrors = attachPageErrorCollector(rcPage);
    let createdCardTestId: string | null = null;
    let primaryError: unknown = null;

    try {
      await rcPage.goto('/barriers');
      await expect(rcPage.getByTestId('new-barrier-button')).toBeVisible({
        timeout: 15_000,
      });
      await rcPage.getByTestId('new-barrier-button').click();
      await expect(rcPage.getByTestId('barrier-form-drawer')).toBeVisible();

      await expect(rcPage.getByTestId('barrier-protected-targets-guidance')).toContainText(
        'You can protect a matter, a client (person or organisation) or a generated document. A barrier on a client also covers their matters, enquiries and quotes.',
      );
      await expect(rcPage.getByLabel('What do you want to protect?')).toBeVisible();

      await rcPage.locator('#barrier-name-input').fill(uniqueName);
      await rcPage.locator('#barrier-approver-select').selectOption('P-000003');
      await rcPage
        .locator('#barrier-reason-input')
        .fill('Automated Playwright client barrier separation check');

      await rcPage
        .getByLabel('What do you want to protect?')
        .selectOption('organisation');
      await rcPage.getByTestId('barrier-target-search-input').fill('Bay Cafés Ltd');
      const orgHit = rcPage
        .getByTestId('barrier-target-search-results')
        .getByRole('button', { name: /Bay Cafés Ltd/ })
        .first();
      await expect(orgHit).toBeVisible({ timeout: 10_000 });
      await orgHit.click();

      await expect(rcPage.getByTestId('client-cascade-preview-banner')).toBeVisible({
        timeout: 10_000,
      });
      await expect(rcPage.getByTestId('client-cascade-preview-banner')).toContainText(
        /1\s+matter/,
      );

      // Remove Dafydd Evans from the pre-filled allow-list so he is excluded from the client's matters
      const removeDafyddBtn = rcPage.getByRole('button', {
        name: 'Remove Dafydd Evans from allow-list',
      });
      if ((await removeDafyddBtn.count()) > 0) {
        await removeDafyddBtn.click();
      }
      await expect(
        rcPage.getByRole('button', { name: 'Remove Dafydd Evans from allow-list' }),
      ).toHaveCount(0);

      await rcPage
        .getByRole('button', { name: 'Create information barrier', exact: true })
        .click();

      const createdCard = rcPage
        .locator('[data-testid^="barrier-card-"]')
        .filter({ hasText: uniqueName });
      await expect(createdCard).toHaveCount(1, { timeout: 15_000 });
      createdCardTestId = await createdCard.getAttribute('data-testid');

      // Dafydd (not on allow-list) cannot see Bay Cafés Ltd's matter (BAY001-0001 / M-000014)
      const feContext = await browser.newContext({
        storageState: storageStatePathFor('fee_earner'),
      });
      const fePage = await feContext.newPage();
      const feErrors = attachPageErrorCollector(fePage);
      try {
        await fePage.goto('/matters');
        await expect(fePage.locator('body')).not.toContainText('BAY001-0001');
        const matterResp = await fePage.goto('/matters/M-000014');
        expect(matterResp?.status()).toBe(404);
        await expect(fePage.locator('body')).toContainText(/404|could not be found|not found/i);
        await expect(fePage.locator('body')).not.toContainText('BAY001-0001');
        expect(feErrors).toEqual([]);
      } finally {
        await feContext.close();
      }
      expect(rcErrors).toEqual([]);
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      try {
        if (createdCardTestId) {
          await rcPage.goto('/barriers');
          const card = rcPage.getByTestId(createdCardTestId);
          await expect(card).toHaveCount(1, { timeout: 15_000 });
          await card.getByRole('button', { name: 'Lift barrier' }).click();
          await rcPage
            .locator('#barrier-lift-reason-input')
            .fill('Cleanup after R1013 Playwright check');
          await rcPage
            .getByRole('button', { name: 'Confirm lift barrier', exact: true })
            .click();
          await expect(card).toContainText('Lifted', { timeout: 15_000 });
        }
      } catch (cleanupErr) {
        if (!primaryError) {
          throw cleanupErr;
        }
        console.error('R1013 barrier cleanup failed after primary test error:', cleanupErr);
      } finally {
        await rcContext.close();
      }
    }
  });
});
