import type { APIResponse, Locator } from '@playwright/test';
import { expectVisibleFocus, tabTo } from '../../support/accessibility';
import { acceptSignIn, authenticatedGet, expect, property, scenarioSeed, test } from '../../support/accounts';

const fac = 'FAC-004';
const tags = { tag: ['@FEAT-001', `@${fac}`] };
const seed = scenarioSeed(fac);
const admin = seed.account('accounts-admin');
const ellis = seed.account('accounts-resident-ellis');
const robin = seed.account('accounts-resident-robin');
const east = seed.unit('cedar-east-unit-204');
const west = seed.unit('cedar-west-unit-204');
const updatedWest = `${west.building} / ${west.block} / Floor ${west.floor} / Unit 205`;

test('Distinguish identical unit numbers and persist an authorized edit', tags, async ({ page, request, harness, visitor }) => {
  let credentials: Record<string, string>;
  let forbidden: APIResponse;
  let residentPage: typeof page;
  let links: Locator[];
  const eastLink = page.getByRole('link', { name: east.label, exact: true });
  const westLink = page.getByRole('link', { name: west.label, exact: true });
  const returnToDirectory = page.getByRole('link', { name: 'Back to unit directory' });

  async function expectUnit(label: string, resident: string, absent: string) {
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
    await expect(page.getByText('Occupied', { exact: true })).toBeVisible();
    const linked = page.getByRole('region', { name: 'Linked residents' });
    await expect(linked.getByRole('rowheader', { name: resident, exact: true })).toBeVisible();
    await expect(linked.getByRole('rowheader', { name: absent, exact: true })).toHaveCount(0);
  }

  await test.step('Given an administrator is signed in and Cedar Court has unit 204 on floor 2 in both East and West blocks', async () => {
    credentials = await harness.seed(fac);
    await acceptSignIn(page, admin.email, credentials[admin.id], 'admin');
    expect(east).toMatchObject({ floor: '2', number: '204' });
    expect(west).toMatchObject({ floor: east.floor, number: east.number });
    expect(west.id).not.toBe(east.id);
  });
  await test.step('When the administrator opens the unit directory and tabs through its unit links', async () => {
    await page.getByRole('link', { name: 'Property & occupancy', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Unit directory' })).toBeVisible();
    const directory = page.getByRole('region', { name: 'Units', exact: true });
    await expect(directory.getByRole('link')).toHaveCount(2);
    links = await directory.getByRole('link').all();
    await tabTo(page, links[0]);
  });
  await test.step('Then both links have visible focus and accessible names that identify their full property paths', async () => {
    await expect(eastLink).toHaveAccessibleName(east.label);
    await expect(westLink).toHaveAccessibleName(west.label);
    expect(await links[0].getAttribute('href')).not.toBe(await links[1].getAttribute('href'));
    await expectVisibleFocus(links[0]);
    await page.keyboard.press('Tab');
    await expectVisibleFocus(links[1]);
  });
  await test.step("When the administrator opens East block's unit 204 with the keyboard", async () => {
    if (await eastLink.evaluate((element) => element !== document.activeElement)) await page.keyboard.press('Shift+Tab');
    await expect(eastLink).toBeFocused();
    await page.keyboard.press('Enter');
  });
  await test.step('Then the unit detail shows Occupied and lists Ellis Park but not Robin Vale', async () => {
    await expectUnit(east.label, ellis.name, robin.name);
  });
  await test.step("When the administrator opens West block's unit 204", async () => {
    await returnToDirectory.click();
    await westLink.click();
  });
  await test.step('Then the unit detail shows Occupied and lists Robin Vale but not Ellis Park', async () => {
    await expectUnit(west.label, robin.name, ellis.name);
  });
  await test.step('When the administrator changes the West unit number to 205 and saves the edit', async () => {
    await page.getByRole('button', { name: 'Edit Unit', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Unit' });
    await editor.getByLabel('Unit number', { exact: true }).fill('205');
    await editor.getByRole('button', { name: 'Save unit', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Unit saved.' })).toBeVisible();
  });
  await test.step('And reloads the West unit detail', async () => {
    await page.reload();
  });
  await test.step('Then it shows unit 205 with the same occupancy and resident', async () => {
    await expectUnit(updatedWest, robin.name, ellis.name);
  });
  await test.step('And the East unit is still numbered 204 with its original resident', async () => {
    await returnToDirectory.click();
    await eastLink.click();
    await expectUnit(east.label, ellis.name, robin.name);
  });
  await test.step("When Robin opens the edited unit's admin page and requests the same unit detail directly from the API", async () => {
    residentPage = await visitor();
    const token = await acceptSignIn(residentPage, robin.email, credentials[robin.id], 'resident');
    await residentPage.goto(`/admin/property/units/${west.id}`);
    forbidden = await authenticatedGet(request, `${property}/${west.id}`, token);
  });
  await test.step('Then the page does not reveal the admin unit detail and the API returns a forbidden response without property or resident data', async () => {
    await expect(residentPage.getByRole('heading', { name: 'Resident workspace', exact: true })).toBeVisible();
    await expect(residentPage.getByRole('region', { name: 'Linked residents' })).toHaveCount(0);
    await expect(residentPage.getByRole('button', { name: 'Edit Unit' })).toHaveCount(0);
    expect(forbidden.status()).toBe(403);
    const body = await forbidden.json();
    expect(body).not.toHaveProperty('path');
    expect(body).not.toHaveProperty('residents');
    const payload = JSON.stringify(body);
    for (const privateValue of [west.id, updatedWest, west.building, robin.name, robin.email, ellis.name]) {
      expect(payload).not.toContain(privateValue);
    }
  });
});
