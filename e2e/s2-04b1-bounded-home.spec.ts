import { expect, test } from '@playwright/test';
import { ROLE_SEED_ACTORS, storageStatePathFor } from './global-setup';

function findActor(stateKey: string) {
  const actor = ROLE_SEED_ACTORS.find((a) => a.stateKey === stateKey);
  if (!actor) {
    throw new Error(`Missing ROLE_SEED_ACTORS entry for ${stateKey}`);
  }
  return actor;
}

test.describe('S2-04b-1: Bounded Home cut list and View all link', () => {
  test('callback_sla_queue shows Showing 6 of Y and View all opens a page containing an enquiry left out by Home', async ({
    browser,
  }) => {
    const actor = findActor('enquiries_coordinator');
    const context = await browser.newContext({
      storageState: storageStatePathFor(actor.stateKey),
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      await page.goto('/');
      const queuePanel = page.locator('[data-panel-id="callback_sla_queue"]');
      await expect(queuePanel).toBeVisible({ timeout: 15_000 });

      // Ensure at least 7 open enquiries exist so callback_sla_queue (cap 6) is truncated.
      const readOpenCount = async () => {
        const text = await queuePanel.locator('.panel-header').innerText();
        const match = text.match(/(\d+)\s+open/i);
        return match ? Number(match[1]) : 0;
      };

      const quickPanel = page.locator('[data-panel-id="quick_enquiry_capture"]');
      let openCount = await readOpenCount();
      const createdStamp = Date.now();
      let created = 0;
      while (openCount < 7 && created < 10) {
        created += 1;
        await expect(quickPanel).toBeVisible();
        const inputs = quickPanel.locator('form input.input');
        await inputs.nth(0).fill('Bounded');
        await inputs.nth(1).fill(`Check${created}`);
        await inputs.nth(3).fill(`01632 9600${String(created).padStart(2, '0')}`);
        const selects = quickPanel.locator('form select.select');
        await selects.nth(0).selectOption('enquiry_channel.phone');
        await selects.nth(1).selectOption('work_type.employment_and_hr');
        await selects.nth(2).selectOption('enquiry_urgency.standard');
        await inputs.nth(6).fill(`S2-04b-1 cut list test ${createdStamp}-${created}`);
        await quickPanel.getByLabel('Privacy notice given to caller').check();
        await quickPanel.getByRole('button', { name: /Save & route to team/i }).click();
        await expect
          .poll(readOpenCount, { timeout: 10_000 })
          .toBeGreaterThan(openCount);
        openCount = await readOpenCount();
      }

      expect(openCount).toBeGreaterThanOrEqual(7);
      await expect(queuePanel).toContainText(`Showing 6 of ${openCount}`);

      // Capture the 6 enquiry references shown on Home.
      const shownRefs = await queuePanel.locator('ul.worklist li .mono-code').allInnerTexts();
      expect(shownRefs).toHaveLength(6);
      const shownRefSet = new Set(shownRefs.map((r) => r.trim()));

      // Click the View all link on the cut panel.
      await queuePanel.getByRole('link', { name: /View all/i }).first().click();
      await expect(page).toHaveURL(/\/enquiries\?tab=open/);

      // Wait for the Enquiries list table/rows to render and confirm at least one ENQ ref left out by Home appears.
      await expect(page.getByText(/ENQ-\d+/).first()).toBeVisible({ timeout: 10_000 });
      const bodyText = await page.locator('body').innerText();
      const allPageRefs = Array.from(new Set(bodyText.match(/ENQ-\d{4,}/g) ?? []));
      const missingFromHome = allPageRefs.filter((ref) => !shownRefSet.has(ref));
      expect(missingFromHome.length, `Expected /enquiries?tab=open to include an enquiry omitted by Home (${Array.from(shownRefSet).join(', ')})`).toBeGreaterThan(0);

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('R1057: legal_secretary View all links open /tasks?tab=all and include a team-less task assigned to a supported fee earner', async ({
    browser,
  }) => {
    const actor = findActor('legal_secretary');
    const context = await browser.newContext({
      storageState: storageStatePathFor(actor.stateKey),
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const taskTitle = `R1057 Teamless Task ${Date.now()}`;

    try {
      await page.goto('/tasks/new');
      await expect(page.locator('#create-task-name-input')).toBeVisible({ timeout: 15_000 });
      await page.locator('#create-task-name-input').fill(taskTitle);

      // Search and select supported fee earner Dafydd Evans, unselecting Nia Edwards (self) so it belongs strictly to Dafydd with no team.
      const staffSearch = page.getByPlaceholder(/Search staff/i).first();
      await staffSearch.fill('Dafydd');
      const dafyddRow = page.getByRole('checkbox', { name: /Dafydd/i }).first();
      await expect(dafyddRow).toBeVisible();
      if ((await dafyddRow.getAttribute('aria-checked')) !== 'true') {
        await dafyddRow.click();
      }
      await staffSearch.fill('Nia');
      const niaRow = page.getByRole('checkbox', { name: /Nia/i }).first();
      if ((await niaRow.isVisible().catch(() => false)) && (await niaRow.getAttribute('aria-checked')) === 'true') {
        await niaRow.click();
      }

      await page.getByRole('button', { name: /^Create task$/i }).click();
      await expect(page).toHaveURL(/\/tasks\/TSK-/, { timeout: 15_000 });

      await page.goto('/');
      const lsPanel = page.locator('[data-panel-id="team_tasks_for_supported_fee_earners"]');
      const toDoPanel = page.locator('[data-panel-id="to_do"]');
      await expect(lsPanel).toBeVisible({ timeout: 15_000 });
      await expect(toDoPanel).toBeVisible({ timeout: 15_000 });

      const lsViewAll = lsPanel.getByRole('link', { name: /^View all$/i }).first();
      await expect(lsViewAll).toHaveAttribute('href', '/tasks?tab=all');
      const toDoViewAll = toDoPanel.getByRole('link', { name: /^View all$/i }).first();
      await expect(toDoViewAll).toHaveAttribute('href', '/tasks?tab=all');

      await lsViewAll.click();
      await expect(page).toHaveURL(/\/tasks\?tab=all/);
      await expect(page.getByText(taskTitle).first()).toBeVisible({ timeout: 15_000 });

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
