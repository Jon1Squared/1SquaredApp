import { expect, test } from '@playwright/test';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

function findActor(stateKey: string) {
  const actor = ROLE_SEED_ACTORS.find((a) => a.stateKey === stateKey);
  if (!actor) {
    throw new Error(`Missing ROLE_SEED_ACTORS entry for ${stateKey}`);
  }
  return actor;
}

test.describe('S2-04a: Bounded Registers and Key dates UI flows', () => {
  test('Registers (R1044 & R1045): keeps transitioned record selected when opened via ?record=A and never drops typed search characters across debounce', async ({
    browser,
  }) => {
    const actor = findActor('partner');
    const context = await browser.newContext({
      storageState: storageStatePathFor(actor.stateKey),
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const stamp = Date.now();
    const titleB = `R1044 Record B ${stamp}`;

    try {
      await page.goto('/registers');
      await expect(page.getByRole('heading', { name: /Firm registers/i })).toBeVisible();

      const detailHeading = page.getByLabel('Register record detail').getByRole('heading', { level: 2 });

      // Create a fresh undertaking (Record B) so we never mutate shared seeded records.
      await page.getByRole('button', { name: '+ Record undertaking' }).click();
      const createForm = page.getByLabel('Create register entry');
      await createForm.getByPlaceholder(/Short summary of/i).fill(titleB);

      // Select a linked matter via EntitySearchSelect
      const matterSearch = createForm.getByRole('textbox', { name: /Search linked matter/i });
      if (await matterSearch.isVisible()) {
        const matterSelect = createForm.locator('select').filter({ hasText: /—/ }).first();
        const opts = await matterSelect.locator('option').all();
        for (const opt of opts) {
          const val = await opt.getAttribute('value');
          if (val) {
            await matterSelect.selectOption(val);
            break;
          }
        }
      }

      // Fill any required undertaking custom fields
      const recipientInput = createForm.locator('label').filter({ hasText: /Recipient/i }).locator('input, textarea').first();
      if (await recipientInput.isVisible().catch(() => false)) {
        await recipientInput.fill('Test Recipient LLP');
      }
      const termsInput = createForm.locator('label').filter({ hasText: /Undertaking terms|Terms/i }).locator('input, textarea').first();
      if (await termsInput.isVisible().catch(() => false)) {
        await termsInput.fill('Deliver executed discharge confirmation within 14 days.');
      }
      const givenBySelect = createForm.locator('label').filter({ hasText: /Given by/i }).locator('select').first();
      if (await givenBySelect.isVisible().catch(() => false)) {
        const val = await givenBySelect.inputValue();
        if (!val) {
          const opts = await givenBySelect.locator('option').all();
          for (const opt of opts) {
            const v = await opt.getAttribute('value');
            if (v) {
              await givenBySelect.selectOption(v);
              break;
            }
          }
        }
      }

      await createForm.getByRole('button', { name: /Create Undertaking/i }).click();
      await expect(detailHeading).toContainText(titleB, { timeout: 10_000 });

      // R1044: Open /registers?record=REG-000002 (Record A = CMP-000001), confirm A is selected,
      // then select Record B, change B's status, and confirm B STAYS selected after router.refresh().
      await page.goto('/registers?record=REG-000002');
      await expect(detailHeading).toContainText('CMP-000001', { timeout: 10_000 });

      await page.getByRole('button', { name: new RegExp(titleB) }).click();
      await expect(detailHeading).toContainText(titleB);

      const transitionBtn = page
        .getByLabel('Register record detail')
        .getByRole('button', { name: /Vary|Discharge|Mark breached|Close|Resolve|Approve/i })
        .first();
      await expect(transitionBtn).toBeVisible();
      const transitionLabel = (await transitionBtn.innerText()).trim();
      await transitionBtn.click();

      const rationaleInput = page.getByPlaceholder(/Enter recorded rationale/i);
      if (await rationaleInput.isVisible({ timeout: 1000 }).catch(() => false)) {
        await rationaleInput.fill('R1044 status change check');
        await page.getByRole('button', { name: new RegExp(`Confirm ${transitionLabel}`, 'i') }).click();
      }

      // Wait for toast + router.refresh() round-trip and confirm detail panel STILL shows Record B (not CMP-000001!)
      await page.waitForTimeout(1500);
      await expect(detailHeading).toContainText(titleB);

      // R1045: Type into search box with a pause after a trailing space -> no characters or space lost!
      const searchBox = page.getByPlaceholder(/Search reference, title, or matter/i);
      await searchBox.click();
      await searchBox.fill('UND ');
      await page.waitForTimeout(450); // Wait past the 250 ms debounce and server response
      await searchBox.pressSequentially('check', { delay: 20 });
      await expect(searchBox).toHaveValue('UND check');

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('Key dates (R1046 & R1052): preserves status filter across verification queue toggle, keeps List filter in Month view, and clears teams to teams=all', async ({
    browser,
  }) => {
    const actor = findActor('risk_compliance');
    const context = await browser.newContext({
      storageState: storageStatePathFor(actor.stateKey),
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      await page.goto('/key-dates');
      await expect(page.getByRole('button', { name: 'Month calendar' })).toBeVisible();

      // R1052: From default filters, tick Awaiting verification queue, wait for URL, untick it,
      // and confirm default status buttons stay highlighted with no statuses=all in the URL.
      const statusSection = page
        .locator('.field-group')
        .filter({ has: page.locator('> span.field-label', { hasText: /^Statuses$/ }) });
      await expect(statusSection.getByRole('button', { name: 'Provisional' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Awaiting verification' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Confirmed' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Met' })).not.toHaveClass(/btn--primary/);

      const awaitingCheckbox = page.getByLabel(/Awaiting verification queue/i);
      await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes('/key-dates') &&
            r.url().includes('awaitingVerificationOnly=true') &&
            r.status() === 200,
        ),
        awaitingCheckbox.check(),
      ]);
      await expect(page).toHaveURL(/awaitingVerificationOnly=true/);
      await page.waitForTimeout(300);

      await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes('/key-dates') &&
            !r.url().includes('awaitingVerificationOnly=true') &&
            r.status() === 200,
        ),
        awaitingCheckbox.uncheck(),
      ]);
      await expect(page).not.toHaveURL(/awaitingVerificationOnly=true/);
      await expect(page).not.toHaveURL(/statuses=all/);
      await expect(statusSection.getByRole('button', { name: 'Provisional' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Awaiting verification' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Confirmed' })).toHaveClass(/btn--primary/);
      await expect(statusSection.getByRole('button', { name: 'Met' })).not.toHaveClass(/btn--primary/);

      // Enable Critical only filter in List view
      const criticalCheckbox = page.getByLabel('Critical only');
      await criticalCheckbox.check();
      await expect(page).toHaveURL(/criticalOnly=true/);

      // Switch to Month calendar and confirm filter stays checked & in URL
      await page.getByRole('button', { name: 'Month calendar' }).click();
      await expect(page).toHaveURL(/view=month/);
      await expect(page).toHaveURL(/criticalOnly=true/);
      await expect(criticalCheckbox).toBeChecked();

      // Clear all highlighted team chips (use `.last()` to target the inner Team diaries header row, not the outer card!)
      const teamSection = page
        .locator('div')
        .filter({ has: page.locator('> span.field-label', { hasText: /^Team diaries/ }) })
        .last()
        .locator('..');
      const teamButtons = teamSection.locator('button.btn--primary');
      const initialActiveTeams = await teamButtons.count();
      expect(initialActiveTeams).toBeGreaterThan(0);
      let safety = 0;
      while ((await teamButtons.count()) > 0 && safety < 15) {
        safety += 1;
        await teamButtons.first().click();
        await page.waitForTimeout(200);
      }

      await expect(page).toHaveURL(/teams=all/);
      await expect(teamButtons).toHaveCount(0);

      // Reload and confirm URL + zero highlighted team chips remain in sync
      await page.reload();
      await expect(page).toHaveURL(/teams=all/);
      await expect(page).toHaveURL(/criticalOnly=true/);
      await expect(criticalCheckbox).toBeChecked();
      await expect(
        page
          .locator('div')
          .filter({ has: page.locator('> span.field-label', { hasText: /^Team diaries/ }) })
          .last()
          .locator('..')
          .locator('button.btn--primary'),
      ).toHaveCount(0);

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
