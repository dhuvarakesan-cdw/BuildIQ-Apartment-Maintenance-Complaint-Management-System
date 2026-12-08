import { expect, test } from '@playwright/test';
import { expectVisibleFocus, tabTo } from '../../support/accessibility';
import { foundationSeed } from '../../support/foundation-seed';

const tags = { tag: ['@FEAT-000', '@FAC-002'] };

test('Reach main content and its headings using the keyboard', tags, async ({ page }) => {
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  const main = page.getByRole('main');
  const heading = main.getByRole('heading', { name: 'Maintenance workspace', level: 1 });

  await test.step('Given a signed-out visitor opens the workspace', async () => {
    expect(foundationSeed('FAC-002').databases).toEqual([]);
    await page.goto('/');
    await expect(page.getByRole('status')).toHaveText('Signed out');
  });

  await test.step('When the visitor presses Tab from the start of the page', async () => {
    await page.keyboard.press('Tab');
  });

  await test.step('Then Skip to main content is the first focused link and its focus is visible', async () => {
    await expectVisibleFocus(skip);
  });

  await test.step('When the visitor activates the skip link', async () => {
    await page.keyboard.press('Enter');
  });

  await test.step('Then keyboard focus moves to the main content landmark', async () => {
    await expect(main).toBeFocused();
  });

  await test.step('And assistive technology can navigate from Maintenance workspace to Workspace access and its subordinate headings in order', async () => {
    await expect(main.getByRole('heading')).toHaveText(['Maintenance workspace', 'Workspace access', 'Your session', 'Access by role']);
    await expect(heading).toHaveAccessibleName('Maintenance workspace');
    const access = main.getByRole('region', { name: 'Workspace access' });
    await expect(access.getByRole('heading', { level: 2 })).toHaveAccessibleName('Workspace access');
    await expect(access.getByRole('heading', { level: 3, name: 'Your session' })).toHaveAccessibleName('Your session');
    await expect(access.getByRole('heading', { level: 3, name: 'Access by role' })).toHaveAccessibleName('Access by role');
  });

  await test.step('When the visitor uses the keyboard to activate Overview in Workspace navigation', async () => {
    const overview = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Overview' });
    await tabTo(page, overview, 'Shift+Tab');
    await page.keyboard.press('Enter');
  });

  await test.step('Then focus moves to the Maintenance workspace heading and remains visible', async () => {
    await expectVisibleFocus(heading);
  });
});

test('Return focus to the control that opened the access dialog', tags, async ({ page }) => {
  const opener = page.getByRole('button', { name: 'Access information' });
  const dialog = page.getByRole('dialog', { name: 'Access information' });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });

  await test.step('Given a signed-out visitor has tabbed to Access information', async () => {
    await page.goto('/');
    await expect(page.getByRole('status')).toHaveText('Signed out');
    await tabTo(page, opener);
  });

  await test.step('When the visitor opens the dialog using the keyboard', async () => {
    await page.keyboard.press('Enter');
  });

  await test.step('Then the dialog is named Access information and focus is visibly on Cancel', async () => {
    await expect(dialog).toHaveAccessibleName('Access information');
    await expectVisibleFocus(cancel);
  });

  await test.step('And tabbing does not move keyboard focus into the background workspace', async () => {
    for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      expect(await dialog.evaluate((element) => {
        const focused = document.activeElement;
        return focused === document.body || focused === document.documentElement || element.contains(focused);
      })).toBe(true);
    }
    await tabTo(page, cancel);
  });

  await test.step('When the visitor dismisses the dialog with Escape', async () => {
    await page.keyboard.press('Escape');
  });

  await test.step('Then the dialog closes and visible focus returns to the Access information button', async () => {
    await expect(dialog).toBeHidden();
    await expectVisibleFocus(opener);
  });

  await test.step('When the visitor reopens the dialog and activates Cancel using the keyboard', async () => {
    await page.keyboard.press('Enter');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Enter');
  });

  await test.step('Then the dialog closes and visible focus returns to the same button', async () => {
    await expect(dialog).toBeHidden();
    await expectVisibleFocus(opener);
  });
});

test('Use a form and a wide table on a compact screen', tags, async ({ page }) => {
  const form = page.getByRole('form', { name: 'Example form' });
  const region = page.getByRole('region', { name: 'Example table' });
  const table = region.getByRole('table', { name: 'Example table' });
  const lastColumn = table.getByRole('columnheader', { name: 'Last updated' });
  const pageWidths = () => page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth, offset: window.scrollX }));
  const lastColumnFits = () => lastColumn.evaluate((element) => {
    const region = element.closest('[role="region"]')!;
    const parentBounds = region.getBoundingClientRect();
    const cellBounds = element.getBoundingClientRect();
    return cellBounds.left >= parentBounds.left - 1 && cellBounds.right <= parentBounds.left + region.clientWidth + 1;
  });

  await test.step('Given a test-only workspace presents the shared form fields and a wide table without business records', async () => {
    await page.goto('/__playwright__/compact');
    await expect(form).toBeVisible();
    await expect(table.getByRole('row')).toHaveCount(1);
    await expect(table.getByRole('cell')).toHaveCount(0);
  });

  await test.step('When a visitor uses the workspace in a 320-pixel-wide viewport', async () => {
    await page.setViewportSize({ width: 320, height: 720 });
  });

  await test.step('Then the page has no horizontal overflow and the form labels and controls remain readable and usable', async () => {
    await expect.poll(pageWidths).toEqual({ client: 320, scroll: 320, offset: 0 });
    for (const [label, text] of [['Subject', 'Example subject'], ['Location', 'Example location']]) {
      const field = form.getByRole('textbox', { name: label });
      const visibleLabel = form.getByText(label, { exact: true });
      await expect(visibleLabel).toBeVisible();
      await expect(field).toHaveAccessibleName(label);
      await tabTo(page, field);
      await page.keyboard.type(text);
      await expect(field).toHaveValue(text);
      for (const item of [visibleLabel, field]) {
        await expect(item).toBeInViewport();
        expect(await item.evaluate((element) => {
          const { left, right } = element.getBoundingClientRect();
          return left >= 0 && right <= document.documentElement.clientWidth;
        })).toBe(true);
      }
    }
  });

  await test.step('When the visitor tabs to the table and scrolls it horizontally with the keyboard', async () => {
    await tabTo(page, region);
    expect(await lastColumnFits()).toBe(false);
    await expect.poll(async () => {
      if (await lastColumnFits()) return true;
      await page.keyboard.press('ArrowRight');
      return lastColumnFits();
    }, { intervals: [150], timeout: 7000 }).toBe(true);
  });

  await test.step('Then focus is visible and the farthest column is reachable without scrolling the page sideways', async () => {
    await expectVisibleFocus(region);
    await expect.poll(lastColumnFits).toBe(true);
    await expect(lastColumn).toBeInViewport();
    await expect.poll(pageWidths).toEqual({ client: 320, scroll: 320, offset: 0 });
  });
});
