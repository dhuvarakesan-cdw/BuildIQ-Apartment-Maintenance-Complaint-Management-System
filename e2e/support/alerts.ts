import { test as base, expect } from '@playwright/test';
import type { APIRequestContext, APIResponse, BrowserContext, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acceptSignIn } from './accounts';
import { alertsApiURL, alertsURL, e2eRoot, projectRoot, tmpRoot } from './paths';
import { requireSuccess, run } from './process';
import { openAction, submitAction } from './workflow';

type Account = { id: string; name: string; email: string; role: string };
type Assignment = { id: string; complaint_reference: string; staff_id: string; ended_at?: number };
type Resolution = { id: string; complaint_reference: string; response_expires_at: number; ended_at?: number };
type Message = { id: number; complaint_reference: string; sender_id: string; text: string; created_at: number };
export type Complaint = { reference: string; title: string; status: string; subject_id: string; due_at: number };
export type Notice = {
  id: string; kind: string; complaint_reference: string; href: string; message: string;
  read_at: number | null; trigger_deadline_at: number | null;
};
export type Inbox = { items: Notice[]; unread_count: number };
export type Session = { page: Page; token: string };
type ScheduledEvent = Pick<Notice, 'id' | 'kind' | 'complaint_reference' | 'trigger_deadline_at'> & {
  event_key: string; closed_at: number | null;
};

const seed: {
  scenarios: Record<string, (number | string)[]>;
  test_setup: { wall_clock_unix_seconds: number };
  account: Account[];
  complaint: Complaint[];
  complaint_assignment: Assignment[];
  complaint_resolution: Resolution[];
  complaint_message: Message[];
  notification_event: (Pick<Notice, 'id' | 'kind' | 'complaint_reference' | 'read_at'> & { recipient_id?: string })[];
  maintenance_category: { id: string }[];
  maintenance_priority: { id: string }[];
} = JSON.parse(readFileSync(join(e2eRoot, 'fixtures', 'feat-004-communication-and-alerts.seed.json'), 'utf8'));

export { expect };
export const alertsUse = { baseURL: alertsURL };
export const test = base.extend<{ sessionPage: () => Promise<Page> }>({
  sessionPage: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    try {
      await use(async () => {
        const context = await browser.newContext(alertsUse);
        contexts.push(context);
        return context.newPage();
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  },
});

export const detailPath = (reference: string) => `/api/v1/complaints/${reference}`;
export const messagesPath = (reference: string) => `${detailPath(reference)}/messages`;
export const inboxPath = '/api/v1/notifications';
export const reviewFlag = 'complaint_response_expired';
export const overdueAlert = 'complaint_overdue';
const noticeCopy: Record<string, string> = {
  complaint_submitted: 'Your complaint was submitted.',
  complaint_status_changed: 'Your complaint status changed.',
  complaint_assigned: 'A complaint was assigned to you.',
  [overdueAlert]: 'A complaint is overdue.',
  [reviewFlag]: 'A complaint needs management review.',
};
export const clockStart = seed.test_setup.wall_clock_unix_seconds;
const clockPath = join(tmpRoot, 'alerts-clock');
const pidPath = join(tmpRoot, 'alerts-process.json');

async function backend(operation: string, ...args: string[]) {
  return requireSuccess(await run(join(tmpRoot, 'accounts-venv/bin/python'), ['support/alerts_backend.py', operation, ...args],
    e2eRoot, { ...process.env, PYTHONPATH: join(projectRoot, 'backend'), PYTHONDONTWRITEBYTECODE: '1' }),
  `Alerts backend: ${operation}`);
}

export async function setClock(seconds: number) {
  await writeFile(`${clockPath}.new`, String(seconds));
  await rename(`${clockPath}.new`, clockPath);
}

export async function runScheduler(count = 1) { await backend('schedule', String(count)); }
export async function scheduledEvents(): Promise<ScheduledEvent[]> { return JSON.parse(await backend('events')); }

export async function restartBackend(request: APIRequestContext) {
  const processIds = async (): Promise<{ supervisor: number; worker: number }> => JSON.parse(await readFile(pidPath, 'utf8'));
  const before = await processIds();
  process.kill(before.supervisor, 'SIGHUP');
  await expect.poll(async () => (await processIds()).worker, { timeout: 20000 }).not.toBe(before.worker);
  await expect.poll(async () => {
    try {
      return (await request.get(`${alertsApiURL}/api/health`, { timeout: 2000 })).status();
    } catch {
      return 0;
    }
  }, { timeout: 20000 }).toBe(200);
}

export async function json<Result>(response: APIResponse, status = 200): Promise<Result> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

export async function loadAlerts(criterion: string, request: APIRequestContext) {
  const selected = new Set(seed.scenarios[criterion]);
  const passwords: Record<string, string> = JSON.parse(await backend('reset', criterion));
  const account = (name: string) => pick(seed.account.filter((entry) => selected.has(entry.id)),
    (entry) => entry.id === `alerts-${name}`, name);
  const complaint = (title: string) => pick(seed.complaint.filter((entry) => selected.has(entry.reference)),
    (entry) => entry.title === title, title);
  const assignments = (reference: string) => seed.complaint_assignment.filter((row) => row.complaint_reference === reference);
  const resolutions = (reference: string) => seed.complaint_resolution.filter((row) =>
    row.complaint_reference === reference && selected.has(row.id));
  const messages = (reference: string) => seed.complaint_message.filter((row) =>
    row.complaint_reference === reference && selected.has(row.id));
  const notices = (reference: string, name: string) => seed.notification_event.filter((row) =>
    row.complaint_reference === reference && row.recipient_id === account(name).id && selected.has(row.id));
  const read = (session: Session, path: string) => request.get(`${alertsApiURL}${path}`, { headers: bearer(session) });
  return {
    account, complaint, assignments, resolutions, messages, notices, read,
    options: () => ({
      category_id: pick(seed.maintenance_category, (row) => selected.has(row.id), 'scenario category').id,
      priority_id: pick(seed.maintenance_priority, (row) => selected.has(row.id), 'scenario priority').id,
    }),
    async signIn(page: Page, name: string): Promise<Session> {
      const member = account(name);
      return { page, token: await acceptSignIn(page, member.email, passwords[member.id], member.role) };
    },
    async token(name: string): Promise<string> {
      const member = account(name);
      const response = await request.post(`${alertsApiURL}/api/v1/auth/login`, {
        data: { email: member.email, password: passwords[member.id] },
      });
      return (await json<{ access_token: string }>(response)).access_token;
    },
    async inbox(session: Session): Promise<Inbox> { return json(await read(session, inboxPath)); },
  };
}

function pick<RecordType>(records: RecordType[], matches: (record: RecordType) => boolean, description: string) {
  const found = records.find(matches);
  if (!found) throw new Error(`Missing seed record: ${description}`);
  return found;
}

export type AlertsSeed = Awaited<ReturnType<typeof loadAlerts>>;
export const bearer = ({ token }: { token: string }) => ({ Authorization: `Bearer ${token}` });
export const thread = (page: Page) => page.getByRole('region', { name: 'Messages', exact: true });
export const inboxPanel = (page: Page) => page.getByRole('region', { name: 'Notification inbox', exact: true });
export const inboxLink = (page: Page) => page.getByRole('link', { name: /^Notifications\b/ });
export const noticeButton = (page: Page, kind: string) => inboxPanel(page).getByRole('button', { name: noticeCopy[kind], exact: true });

export async function openInbox(page: Page): Promise<Inbox> {
  const loaded = responseFor(page, inboxPath);
  await page.goto('/notifications');
  const response = await loaded;
  expect(response.status(), await response.text()).toBe(200);
  const inbox: Inbox = await response.json();
  await expect(inboxPanel(page)).toBeVisible();
  await expect(inboxLink(page)).toHaveAccessibleName(`Notifications ${inbox.unread_count} unread`);
  return inbox;
}

export function responseFor(page: Page, path: string, method = 'GET') {
  return page.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === method);
}

export function expectStatus(page: Page, title: string, status: string) {
  return expect(page.getByRole('region', { name: title, exact: true })
    .getByRole('status').filter({ hasText: /^Status:/ }).getByText(status, { exact: true })).toBeVisible();
}

export async function changeAssignment(page: Page, reference: string, staff: Account, reassign = false) {
  const label = reassign ? 'Reassign' : 'Assign';
  const dialog = await openAction(page, label);
  await dialog.getByRole('radio', { name: new RegExp(`^${staff.name} · `) }).check();
  if (reassign) await dialog.getByRole('textbox', { name: 'Reason' }).fill('Casey will cover the laundry room.');
  await submitAction(page, dialog, label, reference, reassign ? 'reassign' : 'assign');
}
