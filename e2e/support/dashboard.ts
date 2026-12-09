import { expect, test as base } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dashboardURL, e2eRoot, projectRoot, tmpRoot } from './paths';
import { requireSuccess, run } from './process';

type Role = 'admin' | 'resident' | 'staff';
type Account = { id: string; name: string; role: Role; email: string };
type Complaint = {
  reference: string; title: string; status: string; due_at: number;
  subject_id: string; unit_id: string; channel: string;
};
type Metrics = Record<string, number>;
type Session = { page: Page; account: Account };

export const seed: {
  scenarios: Record<string, string[]>;
  test_setup: { wall_clock_unix_seconds: number; empty_dashboard_accounts: string[] };
  account: Account[];
  complaint: Complaint[];
  complaint_assignment: { complaint_reference: string; staff_id: string; ended_at?: number }[];
  expected: Record<Role, Record<string, Metrics>> & {
    category_counts: Metrics;
    staff_workload: Metrics;
    drain_recent_update: { resident_updated_at: number; staff_updated_at: number };
    deadline_boundary: {
      complaint_reference: string; staff_id: string; at_deadline_unix_seconds: number;
      after_deadline_unix_seconds: number; staff_overdue_at_deadline: number; staff_overdue_after_deadline: number;
    };
  };
} = JSON.parse(readFileSync(join(e2eRoot, 'fixtures/feat-005-role-dashboards.seed.json'), 'utf8'));

export { expect };
export const test = base.extend<{
  signIn: (id: string, passwords: Record<string, string>, viewport?: { width: number; height: number }) => Promise<Session>;
}>({
  signIn: async ({ browser, video }, use, testInfo) => {
    const contexts: BrowserContext[] = [];
    const pages: { page: Page; id: string }[] = [];
    const recordVideo = video === 'on' || (typeof video === 'object' && video.mode === 'on');
    try {
      await use(async (id, passwords, viewport) => {
        const account = seed.account.find((row) => row.id === id);
        if (!account || !passwords[id]) throw new Error(`No seeded credentials for ${id}`);
        const context = await browser.newContext({
          baseURL: dashboardURL,
          ...(viewport ? { viewport } : {}),
          ...(recordVideo ? { recordVideo: { dir: testInfo.outputPath('recordings') } } : {}),
        });
        contexts.push(context);
        const response = await context.request.post('/api/v1/auth/login', {
          data: { email: account.email, password: passwords[id] },
        });
        await expect(response, `Sign in as ${account.name}`).toBeOK();
        const { access_token, expires_at } = await response.json();
        await context.addInitScript(({ origin, credential }) => {
          if (location.origin !== origin || sessionStorage.getItem('maintenance:session')) return;
          sessionStorage.setItem('maintenance:session', JSON.stringify(credential));
        }, { origin: dashboardURL, credential: { token: access_token, expiresAt: expires_at * 1000 } });
        const page = await context.newPage();
        pages.push({ page, id });
        return { page, account };
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await Promise.all(pages.map(async ({ page, id }) => {
        const recording = page.video();
        if (recording) await testInfo.attach(id, { path: await recording.path(), contentType: 'video/webm' });
      }));
    }
  },
});

export async function setDashboardTime(seconds: number) {
  const path = join(tmpRoot, 'dashboard-clock');
  await writeFile(`${path}.next`, String(seconds));
  await rename(`${path}.next`, path);
}

export async function resetDashboard(fac: string, { empty = false, time = seed.test_setup.wall_clock_unix_seconds } = {}) {
  await setDashboardTime(time);
  const result = await run(join(tmpRoot, 'accounts-venv/bin/python'), [
    'support/dashboard_backend.py', fac, ...(empty ? ['empty'] : []),
  ], e2eRoot, {
    ...process.env,
    PYTHONPATH: join(projectRoot, 'backend'),
    PYTHONDONTWRITEBYTECODE: '1',
    APP_DATABASE_PATH: join(tmpRoot, 'dashboard.sqlite3'),
  });
  return JSON.parse(requireSuccess(result, `Load ${fac} dashboard fixtures`)) as Record<string, string>;
}

export function complaintsFor(fac: string) {
  return seed.complaint.filter(({ reference }) => seed.scenarios[fac].includes(reference));
}

export const roleCopy = {
  admin: { workspace: 'Administrator workspace', heading: 'Maintenance dashboard', recent: 'Complaint queue preview', empty: 'No complaints to preview.' },
  resident: { workspace: 'Resident workspace', heading: 'My maintenance dashboard', recent: 'Recent updates', empty: 'No complaint updates yet.' },
  staff: { workspace: 'Staff workspace', heading: 'Maintenance work dashboard', recent: 'Recent assignments', empty: 'No recent assignments.' },
} as const;

const metricLabels: Record<string, string> = {
  total: 'Total complaints', pending: 'Pending', in_progress: 'In progress', resolved: 'Resolved', overdue: 'Overdue',
  total_submitted: 'Total submitted', open: 'Open', assigned: 'Assigned', completed: 'Completed',
};

export const panel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
export const dashboardHeading = ({ page, account }: Session) => page.getByRole('heading', { level: 1, name: roleCopy[account.role].heading });
export const workspaceNav = (page: Page) => page.getByRole('navigation', { name: 'Workspace navigation' });
export const recentTable = ({ page, account }: Session) => page.getByRole('table', { name: roleCopy[account.role].recent });
export const recentLink = (session: Session, { reference, title }: Complaint) =>
  recentTable(session).getByRole('link', { name: `${reference} ${title}`, exact: true });
export const rowFor = (table: Locator, { reference }: Complaint) =>
  table.getByRole('row').filter({ has: table.page().getByRole('link', { name: new RegExp(reference) }) });
export const expectedMetrics = ({ account }: Session) => seed.expected[account.role][account.id];

export async function openDashboard(session: Session) {
  await session.page.goto('/');
  await expect(dashboardHeading(session)).toBeVisible();
}

export async function expectMetrics(session: Session, counts = expectedMetrics(session)) {
  const summary = panel(session.page, 'At a glance');
  for (const [metric, count] of Object.entries(counts)) {
    const term = summary.getByRole('term').filter({ hasText: new RegExp(`^${metricLabels[metric]}$`) });
    await expect(term.locator('xpath=following-sibling::dd').getByText(String(count), { exact: true })).toBeVisible();
  }
}

export async function expectQueue(table: Locator, complaints: Complaint[]) {
  await expect(table.getByRole('rowheader')).toHaveCount(complaints.length);
  for (const complaint of complaints) {
    const row = rowFor(table, complaint);
    await expect(row.getByRole('link')).toContainText(complaint.title);
    await expect(row.getByRole('cell', { name: complaint.status, exact: true })).toBeVisible();
  }
}

export async function expectRecentOrder(session: Session, titles: string[]) {
  await expect(recentTable(session).getByRole('link')).toHaveText(titles.map((title) =>
    new RegExp(`^CMP-[a-f0-9]+\\s+${title}$`)));
}

export async function expectDetail({ page }: Session, complaint: Complaint) {
  await expect(page).toHaveURL(new RegExp(`/complaints/${complaint.reference}$`));
  const detail = panel(page, complaint.title);
  await expect(detail.getByRole('heading', { name: complaint.title, exact: true })).toBeVisible();
  await expect(detail.getByText(`Reference: ${complaint.reference}`, { exact: true })).toBeVisible();
}

export async function tabTo(page: Page, target: Locator) {
  for (let press = 0; press < 40; press++) {
    if (await target.evaluate((element) => document.activeElement === element)) break;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}
