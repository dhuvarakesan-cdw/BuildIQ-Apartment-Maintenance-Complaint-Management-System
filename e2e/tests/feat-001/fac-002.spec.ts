import type { Page, Response } from '@playwright/test';
import { tabTo } from '../../support/accessibility';
import {
  acceptSignIn, accountsPage, auth, authenticatedGet, expect, expectDenied, expectOwnAccount,
  linkToken, newAccount, password, scenarioSeed, signIn, submitLink, test, watchPost,
} from '../../support/accounts';

const fac = 'FAC-002';
const tags = { tag: ['@FEAT-001', `@${fac}`] };
const seed = scenarioSeed(fac);

test('Create an approved staff account and revoke its access on deactivation', tags, async ({ page, request, harness, visitor }) => {
  const admin = seed.account('accounts-admin');
  const staff = newAccount('staff');
  const secret = password();
  const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: staff.name, exact: true }) });
  const dialog = page.getByRole('dialog', { name: 'Invite staff account' });
  let staffToken: string;
  let staffPage: Page;

  await test.step('Given an administrator is signed in and the approved test relay is accepting invitations', async () => {
    const credentials = await harness.seed(fac);
    await acceptSignIn(page, admin.email, credentials[admin.id], 'admin');
    expect(await harness.relay('accept')).toEqual({ declines: false });
    await accountsPage(page);
  });
  await test.step("When the administrator opens Invite staff account, enters a new staff member's details, and confirms approved onboarding", async () => {
    await page.getByRole('button', { name: 'Invite staff account', exact: true }).click();
    await dialog.getByLabel('Name', { exact: true }).fill(staff.name);
    await dialog.getByLabel('Email', { exact: true }).fill(staff.email);
    await dialog.getByRole('checkbox', { name: /approved onboarding/i }).check();
  });
  await test.step('And the administrator sends the invitation', async () => {
    await dialog.getByRole('button', { name: 'Send invitation' }).click();
  });
  await test.step('Then the Accounts list shows the new staff member as invited', async () => {
    await expect(row.getByRole('cell', { name: 'Staff', exact: true })).toBeVisible();
    await expect(row.getByRole('cell', { name: 'Invited', exact: true })).toBeVisible();
  });
  await test.step('When the staff member sets a password through the relayed invitation and signs in', async () => {
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    const [invitation] = messages;
    expect(invitation).toMatchObject({ recipient: staff.email, template: 'activation' });
    expect(new URL(invitation.link).pathname).toBe('/activate');
    linkToken(invitation.link);
    staffPage = await visitor();
    expect((await submitLink(staffPage, invitation.link, secret)).status()).toBe(204);
    staffToken = await acceptSignIn(staffPage, staff.email, secret, 'staff');
  });
  await test.step('Then the Accounts list shows the staff account as active after reload', async () => {
    await page.reload();
    await expect(row.getByRole('cell', { name: 'Active', exact: true })).toBeVisible();
  });
  await test.step("And the staff member's current-account API request succeeds", async () => {
    const current = await authenticatedGet(request, `${auth}/me`, staffToken);
    await expectOwnAccount(current, staff);
    expect(await current.json()).toMatchObject({ role: 'staff', state: 'active', onboarding_approved: true });
  });
  await test.step('When the administrator deactivates that staff account', async () => {
    await row.getByRole('button', { name: `Manage account: ${staff.name}` }).click();
    await page.getByRole('dialog', { name: `Manage account: ${staff.name}` })
      .getByRole('button', { name: 'Deactivate account', exact: true }).click();
  });
  await test.step('Then the Accounts list shows the staff account as deactivated', async () => {
    await expect(row.getByRole('cell', { name: 'Deactivated', exact: true })).toBeVisible();
  });
  await test.step('And the next direct current-account API request using the existing staff session returns an unauthorized response', async () => {
    expect((await authenticatedGet(request, `${auth}/me`, staffToken)).status()).toBe(401);
  });
  await test.step('And a new sign-in with the same staff credentials is denied', async () => {
    const freshPage = await visitor();
    await expectDenied(freshPage, await signIn(freshPage, staff.email, secret));
  });
});

test('Signing out revokes the current session immediately', tags, async ({ page, request, harness, visitor }) => {
  const morgan = seed.account('accounts-staff-morgan');
  let first: string;
  let second: string;
  let logout: Response;

  await test.step('Given Morgan Reed is signed in as staff in two independent sessions', async () => {
    const credentials = await harness.seed(fac);
    first = await acceptSignIn(page, morgan.email, credentials[morgan.id], 'staff');
    second = await acceptSignIn(await visitor(), morgan.email, credentials[morgan.id], 'staff');
    expect(first).not.toBe(second);
  });
  await test.step('And both sessions can request their own account directly from the API', async () => {
    for (const session of [first, second]) {
      await expectOwnAccount(await authenticatedGet(request, `${auth}/me`, session), morgan);
    }
  });
  await test.step('When Morgan signs out from the first session using the keyboard', async () => {
    await tabTo(page, page.getByRole('button', { name: 'Sign out', exact: true }));
    const response = watchPost(page, `${auth}/logout`);
    await page.keyboard.press('Enter');
    logout = await response;
  });
  await test.step('Then the first browser returns to sign-in and the sign-out API request succeeds', async () => {
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole('heading', { name: 'Sign in', level: 1 })).toBeVisible();
    expect(logout.status()).toBe(204);
    expect(await logout.request().headerValue('authorization')).toBe(`Bearer ${first}`);
  });
  await test.step('And the next direct current-account API request with the signed-out session returns an unauthorized response without waiting for expiry', async () => {
    expect((await authenticatedGet(request, `${auth}/me`, first)).status()).toBe(401);
  });
  await test.step('And the second session can still request Morgan\'s account', async () => {
    await expectOwnAccount(await authenticatedGet(request, `${auth}/me`, second), morgan);
  });
});
