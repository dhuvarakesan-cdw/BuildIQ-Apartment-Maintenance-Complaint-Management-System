import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test as base, expect, type APIRequestContext, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import { e2eRoot, workspaceURL } from './paths';
import { tabTo } from './accessibility';

type Account = { id: string; email: string; name: string; state: string };
type LinkCase = { id: string; token_input: string; audit_id?: string; account_id: string };
type Unit = { id: string; floor_id: string; number: string; occupancy_state: string };
type Seed = {
  scenarios: Record<string, string[]>;
  test_setup: { wall_clock_unix_seconds: number };
  account: Account[];
  link_cases: LinkCase[];
  recovery_requests: { id: string; request: { email: string } }[];
  audit_entry: { id: string; actor_id: string; action: string }[];
  resident_occupancy: { id: string; account_id: string; unit_id: string }[];
  account_token: { digest: string; account_id: string; purpose: string; expires_at: number }[];
  building: { id: string; name: string }[];
  block: { id: string; name: string; building_id: string }[];
  floor: { id: string; number: string; block_id: string }[];
  unit: Unit[];
};

const seed: Seed = JSON.parse(readFileSync(join(e2eRoot, 'fixtures', 'feat-001-accounts-and-property.seed.json'), 'utf8'));
const clockInstant = seed.test_setup.wall_clock_unix_seconds;
const backend = 'http://127.0.0.1:4181';
export const auth = '/api/v1/auth';
export const property = '/api/v1/admin/property/units';
export const relayAccepted = 'Invitation handed to the email relay.';
export const linkRejected = 'This link is invalid, expired, or has already been used.';
export const neutralRecovery = 'If the account is eligible, a password reset link will be sent.';

export function scenarioSeed(fac: string) {
  const ids = new Set(seed.scenarios[fac]);
  function pick<RecordType extends { id: string }>(records: RecordType[], id: string) {
    const record = ids.has(id) && records.find((item) => item.id === id);
    if (!record) throw new Error(`${fac} does not reference seed record ${id}`);
    return record;
  }
  return {
    account: (id: string) => pick(seed.account, id),
    link: (id: string) => pick(seed.link_cases, id),
    audit: (id: string) => pick(seed.audit_entry, id),
    occupancy: (id: string) => pick(seed.resident_occupancy, id),
    recovery: (id: string) => pick(seed.recovery_requests, id).request,
    expiry: (account: Account, purpose: string) => seed.account_token.find((row) =>
      ids.has(row.account_id) && row.account_id === account.id && row.purpose === purpose)?.expires_at,
    unit(id: string) {
      const unit = pick(seed.unit, id);
      const floor = pick(seed.floor, unit.floor_id);
      const block = pick(seed.block, floor.block_id);
      const building = pick(seed.building, block.building_id);
      return { ...unit, floor: floor.number, block: block.name, building: building.name,
        label: `${building.name} / ${block.name} / Floor ${floor.number} / Unit ${unit.number}` };
    },
  };
}

export type RelayMessage = { recipient: string; template: 'activation' | 'password_reset'; link: string };
export type ClockState = {
  now: number; started_at: number | null; wake_at: number | null; completed_at: number | null; waiting: boolean;
};

class Harness {
  constructor(private request: APIRequestContext) {}

  private async control<Result>(path: string, method = 'GET'): Promise<Result> {
    const response = await this.request.fetch(`${backend}/__playwright__/accounts${path}`, { method });
    expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
    return response.json();
  }

  seed(fac: string) { return this.control<Record<string, string>>(`/seed/${fac}`, 'POST'); }
  relay(mode: 'accept' | 'decline') { return this.control<{ declines: boolean }>(`/relay/${mode}`, 'POST'); }
  messages() { return this.control<RelayMessage[]>('/relay'); }
  logs() { return this.control<{ messages: string[]; relay_details: string; relay_credential: string }>('/logs'); }
  sessions(email: string) { return this.control<number>(`/sessions?email=${encodeURIComponent(email)}`); }
  armClock() { return this.control<ClockState>('/clock', 'POST'); }
  clock() { return this.control<ClockState>('/clock'); }
  advance(elapsed: number) { return this.control<ClockState>(`/clock?elapsed=${elapsed}`, 'POST'); }
}

export const test = base.extend<{
  harness: Harness;
  visitor: () => Promise<Page>;
  fixedTime: void;
}>({
  harness: async ({ request }, use) => { await use(new Harness(request)); },
  fixedTime: [async ({ page }, use) => {
    await page.clock.setFixedTime(new Date(clockInstant * 1000));
    await use();
  }, { auto: true }],
  visitor: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    try {
      await use(async () => {
        const context = await browser.newContext({ baseURL: workspaceURL });
        contexts.push(context);
        const visitor = await context.newPage();
        await visitor.clock.setFixedTime(new Date(clockInstant * 1000));
        return visitor;
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  },
});

export function password() { return randomBytes(24).toString('base64url'); }

export function newAccount(role: 'resident' | 'staff') {
  const suffix = randomBytes(6).toString('hex');
  return { name: role === 'resident' ? 'Jamie Shore' : 'Casey Brooks', email: `${role}-${suffix}@example.com` };
}

export function watchPost(page: Page, path: string) {
  return page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === path);
}

export async function signIn(page: Page, email: string, secret: string) {
  await page.goto('/sign-in');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(secret);
  const response = watchPost(page, `${auth}/login`);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  return response;
}

export async function acceptSignIn(page: Page, email: string, secret: string, role: string) {
  const response = await signIn(page, email, secret);
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.access_token).toEqual(expect.any(String));
  await expect(page).toHaveURL(new RegExp(`/${role}$`));
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  return body.access_token as string;
}

export async function expectDenied(page: Page, response: { status(): number; json(): Promise<unknown> }) {
  expect(response.status()).toBe(401);
  expect(await response.json()).not.toHaveProperty('access_token');
  await expect(page.getByRole('alert')).toContainText('Could not sign in');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
}

export async function authenticatedGet(request: APIRequestContext, path: string, accessToken: string) {
  return request.get(`${backend}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
}

export function linkToken(link: string) {
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get('token');
  expect(token).toMatch(/^[\w-]{32,128}$/);
  return token!;
}

export function fixtureLink(path: '/activate' | '/reset-password', link: LinkCase) {
  return `${path}#token=${encodeURIComponent(link.token_input)}`;
}

export async function submitLink(page: Page, link: string, secret: string) {
  const url = new URL(link, workspaceURL);
  if (url.protocol === 'https:') expect(url.origin).toBe(workspaceURL.replace('http:', 'https:'));
  await page.goto(`${url.pathname}${url.search}${url.hash}`);
  await page.getByLabel('New password', { exact: true }).fill(secret);
  await page.getByLabel('Confirm new password', { exact: true }).fill(secret);
  const response = watchPost(page, `${auth}${url.pathname}`);
  await page.getByRole('button', { name: url.pathname === '/activate' ? 'Activate account' : 'Reset password' }).click();
  return response;
}

export function redeemDirect(request: APIRequestContext, path: '/activate' | '/reset-password', token: string, secret: string) {
  return request.post(`${backend}${auth}${path}`, { data: { token, password: secret } });
}

export async function accountsPage(page: Page) {
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Account directory' })).toBeVisible();
}

export async function recoveryForm(page: Page, email: string, keyboard = false) {
  await page.goto('/sign-in');
  const forgot = page.getByRole('link', { name: 'Forgot password?' });
  if (keyboard) {
    await tabTo(page, forgot);
    await page.keyboard.press('Enter');
  } else {
    await forgot.click();
  }
  const field = page.getByLabel('Email', { exact: true });
  const submit = page.getByRole('button', { name: 'Request reset link', exact: true });
  if (keyboard) {
    await tabTo(page, field);
    await page.keyboard.type(email);
    await tabTo(page, submit);
  } else {
    await field.fill(email);
  }
  const response = watchPost(page, `${auth}/forgot-password`);
  const started = performance.now();
  if (keyboard) await page.keyboard.press('Enter');
  else await submit.click();
  return { response, started };
}

export async function expectOwnAccount(response: APIResponse, account: { id?: string; email: string }) {
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject(account.id ? { id: account.id, email: account.email } : { email: account.email });
}

export { expect, clockInstant };
