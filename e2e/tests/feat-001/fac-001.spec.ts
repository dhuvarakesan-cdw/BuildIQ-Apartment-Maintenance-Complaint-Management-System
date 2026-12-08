import type { APIResponse, Page, Response } from '@playwright/test';
import { expectVisibleFocus, tabTo } from '../../support/accessibility';
import {
  acceptSignIn, accountsPage, auth, authenticatedGet, clockInstant, expect, expectDenied,
  fixtureLink, linkRejected, linkToken, newAccount, password, redeemDirect, relayAccepted,
  scenarioSeed, signIn, submitLink, test, type RelayMessage,
} from '../../support/accounts';

const fac = 'FAC-001';
const tags = { tag: ['@FEAT-001', `@${fac}`] };
const seed = scenarioSeed(fac);
const admin = seed.account('accounts-admin');
const east = seed.unit('cedar-east-unit-204');

test('Verify occupancy and activate a resident through the approved relay', tags, async ({ page, request, harness, visitor }) => {
  const resident = newAccount('resident');
  const secret = password();
  let residentPage: Page;
  let message: RelayMessage;
  let denied: Response;
  let accessToken: string;
  let reused: Response;
  const dialog = page.getByRole('dialog', { name: 'Invite resident', exact: true });
  const selectedUnit = dialog.getByLabel('Verified unit');

  await test.step("Given an administrator is signed in and Cedar Court's East block has an occupied unit 204 on floor 2", async () => {
    const credentials = await harness.seed(fac);
    await acceptSignIn(page, admin.email, credentials[admin.id], 'admin');
    expect(east).toMatchObject({ floor: '2', number: '204', occupancy_state: 'occupied' });
    await accountsPage(page);
  });
  await test.step('And the approved test relay is accepting invitations', async () => {
    expect(await harness.relay('accept')).toEqual({ declines: false });
  });
  await test.step('When the administrator opens Invite resident using only the keyboard', async () => {
    const invite = page.getByRole('button', { name: 'Invite resident', exact: true });
    await tabTo(page, invite);
    await page.keyboard.press('Enter');
  });
  await test.step('Then the dialog has an accessible name and visible focus stays inside it while tabbing', async () => {
    await expect(dialog).toHaveAccessibleName('Invite resident');
    for (let tabs = 0; tabs <= 6; tabs++) {
      if (tabs > 0) await page.keyboard.press('Tab');
      await expectVisibleFocus(dialog.locator(':focus'));
    }
  });
  await test.step("When the administrator enters a new resident's details, selects East block's unit 204, and confirms verified occupancy", async () => {
    await dialog.getByLabel('Name', { exact: true }).fill(resident.name);
    await dialog.getByLabel('Email', { exact: true }).fill(resident.email);
    await selectedUnit.selectOption({ label: east.label });
    await expect(selectedUnit).toHaveValue(east.id);
    await dialog.getByRole('checkbox', { name: /verified this resident’s occupancy/i }).check();
  });
  await test.step('And the administrator sends the invitation using the keyboard', async () => {
    await tabTo(page, dialog.getByRole('button', { name: 'Send invitation' }));
    await page.keyboard.press('Enter');
  });
  await test.step('Then the administrator sees that the relay accepted the handoff without seeing the activation link', async () => {
    await expect(page.getByRole('status').filter({ hasText: relayAccepted })).toBeVisible();
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    const token = linkToken(messages[0].link);
    await expect(page.getByText(token, { exact: false })).toHaveCount(0);
    await expect(page.getByRole('link').filter({ hasText: /activate|activation link/i })).toHaveCount(0);
    expect(await page.getByRole('link').evaluateAll((links) => links.map((link) => link.getAttribute('href')))).not.toContain(messages[0].link);
  });
  await test.step('And the relay receives an activation link addressed to the new resident', async () => {
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    [message] = messages;
    expect(message).toMatchObject({ recipient: resident.email, template: 'activation' });
    expect(new URL(message.link).pathname).toBe('/activate');
    linkToken(message.link);
  });
  await test.step('When the resident tries to sign in with the password they intend to set', async () => {
    residentPage = await visitor();
    denied = await signIn(residentPage, resident.email, secret);
  });
  await test.step('Then sign-in is denied and no session is created', async () => {
    await expectDenied(residentPage, denied);
    expect(await harness.sessions(resident.email)).toBe(0);
  });
  await test.step('When the resident opens the invitation, sets and confirms a new password, and signs in with it', async () => {
    expect((await submitLink(residentPage, message.link, secret)).status()).toBe(204);
    await expect(residentPage.getByRole('status').filter({ hasText: 'Your account is active.' })).toBeVisible();
    accessToken = await acceptSignIn(residentPage, resident.email, secret, 'resident');
  });
  await test.step('Then the resident can open their signed-in workspace', async () => {
    await expect(residentPage.getByRole('heading', { name: 'Resident workspace', exact: true })).toBeVisible();
  });
  await test.step("And the workspace shows Cedar Court's East block, floor 2, unit 204 as the resident's verified unit", async () => {
    const workspace = residentPage.getByRole('main');
    await expect.soft(workspace).toContainText(east.building, { ignoreCase: true });
    await expect.soft(workspace).toContainText(/\bEast\b/i, { timeout: 1000 });
    await expect.soft(workspace).toContainText(/\bfloor\s+2\b/i, { timeout: 1000 });
    await expect.soft(workspace).toContainText(/\bunit\s+204\b/i, { timeout: 1000 });
  });
  await test.step('And the association in their current-account API response identifies the same unit selected by the administrator', async () => {
    const current = await authenticatedGet(request, `${auth}/me`, accessToken);
    expect(current.status()).toBe(200);
    expect(await current.json()).toMatchObject({ email: resident.email, unit_id: east.id,
      verified_by: admin.id, verified_at: expect.any(Number) });
  });
  await test.step('When the resident tries to set another password using the same invitation', async () => {
    residentPage = await visitor();
    reused = await submitLink(residentPage, message.link, password());
  });
  await test.step('Then an accessible alert reports that the link cannot be used', async () => {
    expect(reused.status()).toBe(401);
    await expect(residentPage.getByRole('alert')).toHaveText(linkRejected);
  });
  await test.step('And the resident can still sign in with the password already set', async () => {
    expect(await acceptSignIn(residentPage, resident.email, secret, 'resident')).toBeTruthy();
  });
});

test('Reject expired and superseded invitations without activating the account', tags, async ({ page, harness, visitor }) => {
  const ellis = seed.account('accounts-resident-ellis');
  const expired = seed.link('expired-activation');
  const secret = password();
  let credentials: Record<string, string>;
  let resident: Page;
  let activation: Response;
  let links: RelayMessage[];

  await test.step('Given Ellis Park has verified occupancy and an invitation that expired before the fixed test time', async () => {
    credentials = await harness.seed(fac);
    resident = await visitor();
    expect(seed.occupancy('occupancy-ellis')).toMatchObject({ account_id: ellis.id, unit_id: east.id });
    expect(expired.account_id).toBe(ellis.id);
    expect(seed.expiry(ellis, 'activation')).toBeLessThan(clockInstant);
  });
  await test.step('And an administrator is signed in and the approved test relay is accepting invitations', async () => {
    await acceptSignIn(page, admin.email, credentials[admin.id], 'admin');
    expect(await harness.relay('accept')).toEqual({ declines: false });
    await accountsPage(page);
  });
  await test.step('When Ellis tries to set a password with the expired invitation', async () => {
    activation = await submitLink(resident, fixtureLink('/activate', expired), secret);
  });
  await test.step('Then activation is denied and Ellis cannot sign in', async () => {
    expect(activation.status()).toBe(401);
    await expect(resident.getByRole('alert')).toHaveText(linkRejected);
    await expectDenied(resident, await signIn(resident, ellis.email, secret));
  });
  await test.step('When the administrator reissues the invitation twice without advancing the test clock', async () => {
    for (let count = 1; count <= 2; count++) {
      await page.getByRole('button', { name: `Manage account: ${ellis.name}` }).click();
      const manage = page.getByRole('dialog', { name: `Manage account: ${ellis.name}` });
      await manage.getByRole('button', { name: 'Reissue invitation' }).click();
      await expect(manage).toBeHidden();
      await expect.poll(async () => (await harness.messages()).length).toBe(count);
    }
    links = await harness.messages();
    expect(links.map(({ recipient, template }) => ({ recipient, template }))).toEqual(Array(2).fill({ recipient: ellis.email, template: 'activation' }));
    expect(linkToken(links[0].link)).not.toBe(linkToken(links[1].link));
  });
  await test.step('And Ellis tries to set a password with the first reissued invitation before its original expiry', async () => {
    activation = await submitLink(resident, links[0].link, secret);
  });
  await test.step('Then activation is denied and Ellis cannot sign in', async () => {
    expect(activation.status()).toBe(401);
    await expect(resident.getByRole('alert')).toHaveText(linkRejected);
    await expectDenied(resident, await signIn(resident, ellis.email, secret));
  });
  await test.step('When Ellis sets a password with the most recently issued invitation', async () => {
    activation = await submitLink(resident, links[1].link, secret);
  });
  await test.step('Then Ellis can sign in', async () => {
    expect(activation.status()).toBe(204);
    expect(await acceptSignIn(resident, ellis.email, secret, 'resident')).toBeTruthy();
  });
});

test('Reject a previously consumed invitation', tags, async ({ page, request, harness }) => {
  const robin = seed.account('accounts-resident-robin');
  const consumed = seed.link('consumed-activation');
  let established: string;
  let response: APIResponse;

  await test.step('Given Robin Vale has already activated their resident account using an invitation', async () => {
    established = (await harness.seed(fac))[robin.id];
    expect(robin.state).toBe('active');
    expect(seed.audit(consumed.audit_id!)).toMatchObject({ actor_id: robin.id, action: 'account.activated' });
    expect(await harness.sessions(robin.email)).toBe(0);
  });
  await test.step('When Robin submits that previously consumed link to the activation API with a different password', async () => {
    response = await redeemDirect(request, '/activate', consumed.token_input, password());
  });
  await test.step('Then the API returns an unauthorized response and creates no session', async () => {
    expect(response.status()).toBe(401);
    expect(await response.json()).not.toHaveProperty('access_token');
    expect(await harness.sessions(robin.email)).toBe(0);
  });
  await test.step("And Robin's established password still works", async () => {
    expect(await acceptSignIn(page, robin.email, established, 'resident')).toBeTruthy();
  });
});
