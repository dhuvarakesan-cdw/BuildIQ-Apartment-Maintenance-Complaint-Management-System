import { expect, type Locator, type Page } from '@playwright/test';

export async function expectVisibleFocus(locator: Locator) {
  await expect(locator).toBeFocused();
  await expect(locator).toBeInViewport();
  await expect.poll(() => locator.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineColor, boxShadow } = getComputedStyle(element);
    return (outlineStyle !== 'none' && parseFloat(outlineWidth) > 0
      && !['transparent', 'rgba(0, 0, 0, 0)'].includes(outlineColor)) || boxShadow !== 'none';
  })).toBe(true);
}

export async function tabTo(page: Page, locator: Locator, direction = 'Tab') {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (await locator.evaluate((element) => document.activeElement === element)) break;
    await page.keyboard.press(direction);
  }
  await expect(locator).toBeFocused();
}
