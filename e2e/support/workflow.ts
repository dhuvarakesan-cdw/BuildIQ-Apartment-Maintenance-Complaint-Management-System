import { expect, type APIRequestContext, type APIResponse, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acceptSignIn } from './accounts';
import { e2eRoot, projectRoot, tmpRoot, workflowApiURL, workflowURL } from './paths';
import { requireSuccess, run } from './process';

type Account = { id: string; name: string; email: string; role: string; state: string };
type Complaint = { reference: string; title: string; status: string; due_at: number; submitted_at: number; subject_id: string };
type Evidence = { id: string; filename: string; media_type: string; size_bytes: number };
type Upload = { id: string; filename: string; media_type: string; content_base64: string };
type Resolution = { id: string; summary: string; resolved_at: number; response_expires_at: number; ended_at?: number };
type History = { to_status: string; from_status?: string; occurred_at: number; actor_id?: string };
type Decision = { command: string; reason?: string; actor_id: string };
type Note = { id: string; note: string; shared: boolean };
type QueueRow = Complaint & { assignment_declined?: boolean; response_expired?: boolean; overdue: boolean };
export type Detail = QueueRow & {
  revision: number; assigned_staff_id?: string; history: History[]; resolutions: Resolution[];
  attachments: Evidence[]; notes: Note[]; decisions?: Decision[];
};
type Snapshot = {
  notifications: { recipient_id: string; kind: string; event_key: string }[];
  history: (History & { id: string })[];
  events: (Decision & { id: string; revision: number })[];
  audit: { actor_id: string; action: string; details: string }[];
};

const data: {
  scenarios: Record<string, string[]>;
  test_setup: { response_window_seconds: number };
  account: Account[];
  staff_profile: { account_id: string; available: boolean; skills: string; responsibilities: string }[];
  complaint: Complaint[];
  complaint_assignment: { id: string; complaint_reference: string; staff_id: string; ended_at?: number }[];
  complaint_workflow_event: { id: string; reason?: string; note?: string }[];
  maintenance_priority: { id: string; target_seconds: number }[];
  complaint_resolution: Resolution[];
  attachment: Evidence[];
  upload_files: Upload[];
  audit_entry: { id: string; details: string }[];
} = JSON.parse(readFileSync(join(e2eRoot, 'fixtures', 'feat-003-maintenance-workflow.seed.json'), 'utf8'));

export const workflowUse = { baseURL: workflowURL };
export const complaintsPath = '/api/v1/complaints';
const detailPath = (reference: string) => `${complaintsPath}/${reference}`;
export const actionPath = (reference: string, command: string) => `${detailPath(reference)}/actions/${command}`;
export const responseWindow = data.test_setup.response_window_seconds;

async function databaseCommand<Result>(operation: string, value: string): Promise<Result> {
  const result = await run(join(tmpRoot, 'accounts-venv/bin/python'), ['support/workflow_backend.py', operation, value],
    e2eRoot, { ...process.env, PYTHONPATH: join(projectRoot, 'backend'), PYTHONDONTWRITEBYTECODE: '1' });
  return JSON.parse(requireSuccess(result, `Workflow database ${operation}: ${value}`));
}

export const snapshot = (reference: string) => databaseCommand<Snapshot>('snapshot', reference);
export const setWorkflowClock = (seconds: number) => writeFile(join(tmpRoot, 'workflow-clock'), String(seconds));

export async function seedWorkflow(criterion: string, request: APIRequestContext) {
  const selected = new Set(data.scenarios[criterion]);
  const passwords = await databaseCommand<Record<string, string>>('reset', criterion);
  const tokens = new Map<string, string>();

  function pick<RecordType extends { id: string }>(records: RecordType[], id: string): RecordType {
    const record = records.find((entry) => entry.id === id && selected.has(id));
    if (!record) throw new Error(`No selected ${criterion} seed record for ${id}`);
    return record;
  }
  const account = (id: string) => pick(data.account, id);
  const profile = (id: string) => pick(data.staff_profile.map((entry) => ({ ...entry, id: entry.account_id })), id);
  async function token(id: string) {
    const cached = tokens.get(id);
    if (cached) return cached;
    const response = await request.post(`${workflowApiURL}/api/v1/auth/login`, {
      data: { email: account(id).email, password: passwords[id] },
    });
    const { access_token: value } = await json<{ access_token: string }>(response);
    tokens.set(id, value);
    return value;
  }
  async function headers(id: string) {
    return { Authorization: `Bearer ${await token(id)}` };
  }
  async function read(id: string, path: string) {
    return request.get(`${workflowApiURL}${path}`, { headers: await headers(id) });
  }
  async function action(id: string, reference: string, command: string, revision: number, payload = {}) {
    return request.post(`${workflowApiURL}${actionPath(reference, command)}`, {
      headers: await headers(id), data: { ...payload, expected_revision: revision },
    });
  }
  return {
    account, profile, token, read, action,
    step: async (...args: Parameters<typeof action>) => json<Detail>(await action(...args)),
    complaint(title: string) {
      const record = data.complaint.find((entry) => selected.has(entry.reference) && entry.title === title);
      if (!record) throw new Error(`No selected complaint titled ${title}`);
      return record;
    },
    assignment: (id: string) => pick(data.complaint_assignment, id),
    assignmentsFor: (reference: string) => data.complaint_assignment.filter((entry) => entry.complaint_reference === reference),
    event: (id: string) => pick(data.complaint_workflow_event, id),
    priority: (id: string) => pick(data.maintenance_priority, id),
    resolution: (id: string) => pick(data.complaint_resolution, id),
    evidence: (id: string) => pick(data.attachment, id),
    upload: (id: string) => pick(data.upload_files, id),
    audit: (id: string) => pick(data.audit_entry, id),
    signIn: (page: Page, id: string) => acceptSignIn(page, account(id).email, passwords[id], account(id).role),
    detailResponse: (id: string, reference: string) => read(id, detailPath(reference)),
    detail: async (id: string, reference: string) => json<Detail>(await read(id, detailPath(reference))),
    queue: async (id: string, view = '') => json<QueueRow[]>(await read(id, `${complaintsPath}${view ? `?view=${view}` : ''}`)),
    download: (id: string, item: Evidence) => read(id, `/api/v1/attachments/${item.id}`),
    async shareImage(id: string, reference: string, item: Evidence, revision: number) {
      await json(await request.patch(`${workflowApiURL}${detailPath(reference)}/attachments/${item.id}/visibility`, {
        headers: await headers(id), data: { expected_revision: revision, visibility: 'complaint' },
      }));
    },
  };
}

export async function json<Result>(response: APIResponse, status = 200): Promise<Result> {
  expect(response.status(), await response.text()).toBe(status);
  return response.json();
}

export async function missingReason(response: APIResponse) {
  expect(await json(response, 422)).toMatchObject({ detail: expect.arrayContaining([
    expect.objectContaining({ loc: ['body', 'reason'], type: 'missing' }),
  ]) });
}

export function bytes(upload: Upload) { return Buffer.from(upload.content_base64, 'base64'); }

export async function expectNoFile(response: APIResponse, upload: Upload) {
  await json(response, 404);
  expect(response.headers()['content-disposition']).toBeUndefined();
  expect((await response.body()).includes(bytes(upload))).toBe(false);
}

export async function expectFile(response: APIResponse, upload: Upload) {
  expect(response.status()).toBe(200);
  expect(response.headers()['content-disposition']).toContain(upload.filename);
  expect(await response.body()).toEqual(bytes(upload));
}

export async function openComplaint(page: Page, complaint: Complaint) {
  await page.goto(`/complaints/${complaint.reference}`);
  await expect(page.getByRole('heading', { name: complaint.title, exact: true })).toBeVisible();
}

export async function keyboardReach(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let tab = 0; tab < 50; tab++) {
    if (await target.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}

export async function expectFocusRing(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).not.toHaveCSS('outline-style', 'none');
  await expect(target).not.toHaveCSS('outline-width', '0px');
}

export async function openAction(page: Page, name: string, keyboard = false) {
  const button = page.getByRole('group', { name: 'Complaint actions' }).getByRole('button', { name, exact: true });
  if (keyboard) {
    await keyboardReach(page, button);
    await page.keyboard.press('Enter');
  } else await button.click();
  const dialog = page.getByRole('dialog', { name, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function submitAction(page: Page, dialog: Locator, label: string, reference: string, command: string, keyboard = false) {
  const result = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === actionPath(reference, command));
  const button = dialog.getByRole('button', { name: label, exact: true });
  if (keyboard) {
    await keyboardReach(page, button);
    await page.keyboard.press('Enter');
  } else await button.click();
  const response = await result;
  expect(response.status(), await response.text()).toBe(200);
  await expect(dialog).toBeHidden();
  return await response.json() as Detail;
}
