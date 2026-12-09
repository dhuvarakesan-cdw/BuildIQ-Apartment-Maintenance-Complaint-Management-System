import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { acceptSignIn, watchPost } from './accounts';
import { e2eRoot, intakeApiURL, intakeURL, projectRoot } from './paths';
import { requireSuccess, run } from './process';

type Account = { id: string; name: string; email: string; role: string };
type Option = { id: string; name: string; target_seconds?: number };
type IntakeRequest = {
  id: string;
  headers: Record<string, string>;
  payload: {
    title: string; description: string; location: string; category_id: string; priority_id: string;
    channel: string; subject_id?: string;
  };
};
type Upload = { id: string; filename: string; media_type: string; purpose: string; content_base64: string };
type Patch = { id: string; option_id: string; payload: { name: string; target_seconds?: number } };
export type Complaint = { reference: string; title: string; attachments?: { id: string; filename: string }[] };

const data: {
  scenarios: Record<string, string[]>;
  account: Account[];
  maintenance_category: Option[];
  maintenance_priority: Option[];
  intake_requests: IntakeRequest[];
  upload_files: Upload[];
  attachment_settings: { id: string; max_file_bytes: number }[];
  configuration_patches: Patch[];
  test_setup: { wall_clock_unix_seconds: number };
} = JSON.parse(readFileSync(join(e2eRoot, 'fixtures', 'feat-002-complaint-intake.seed.json'), 'utf8'));

export { expect, test };
export const intakeUse = { baseURL: intakeURL };
export const complaintsPath = '/api/v1/complaints';
export const submissionDate = new Date(data.test_setup.wall_clock_unix_seconds * 1000).toISOString();

export async function seedIntake(...criteria: string[]) {
  const selected = new Set(criteria.flatMap((criterion) => data.scenarios[criterion]));
  const result = await run(join(e2eRoot, '.tmp/accounts-venv/bin/python'),
    ['support/intake_backend.py', ...criteria], e2eRoot,
    { ...process.env, PYTHONPATH: join(projectRoot, 'backend'), PYTHONDONTWRITEBYTECODE: '1' });
  const passwords: Record<string, string> = JSON.parse(requireSuccess(result, 'Seed complaint intake records'));

  function pick<RecordType extends { id: string }>(records: RecordType[], id: string): RecordType {
    const record = records.find((candidate) => candidate.id === id && selected.has(candidate.id));
    if (!record) throw new Error(`No selected seed record for ${id}`);
    return record;
  }

  return {
    request: (id: string) => pick(data.intake_requests, id),
    upload: (id: string) => pick(data.upload_files, id),
    uploadPolicy: () => pick(data.attachment_settings, 'intake-upload-policy'),
    patch: (id: string) => pick(data.configuration_patches, id),
    categories: data.maintenance_category.filter(({ id }) => selected.has(id)),
    priorities: data.maintenance_priority.filter(({ id }) => selected.has(id)),
    signIn(page: Page, id: string) {
      const account = pick(data.account, id);
      return acceptSignIn(page, account.email, passwords[id], account.role);
    },
  };
}

export type IntakeSeed = Awaited<ReturnType<typeof seedIntake>>;

export async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
}

export async function openIntake(page: Page) {
  await page.goto('/complaints/new');
  await expect(submitButton(page)).toBeEnabled();
}

export async function fillIntake(page: Page, draft: IntakeRequest['payload'], includeDescription = true) {
  if (draft.subject_id) {
    await page.getByLabel('Verified resident', { exact: true }).selectOption(draft.subject_id);
    await page.getByLabel('Intake channel', { exact: true }).selectOption(draft.channel);
  }
  await page.getByLabel('Title', { exact: true }).fill(draft.title);
  if (includeDescription) await page.getByLabel('Description', { exact: true }).fill(draft.description);
  await page.getByLabel('Category', { exact: true }).selectOption(draft.category_id);
  await page.getByLabel('Priority', { exact: true }).selectOption(draft.priority_id);
  await page.getByLabel('Location', { exact: true }).fill(draft.location);
}

export function submitButton(page: Page) {
  return page.getByRole('button', { name: 'Submit complaint', exact: true });
}

export async function submitInBrowser(page: Page, title: string) {
  const responsePromise = watchPost(page, complaintsPath);
  await submitButton(page).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const complaint: Complaint = await response.json();
  await expect(page).toHaveURL(`/complaints/${complaint.reference}`);
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  return complaint;
}

export function filePayload(upload: Upload) {
  return { name: upload.filename, mimeType: upload.media_type, buffer: Buffer.from(upload.content_base64, 'base64') };
}

function authorization(token?: string) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function submitToApi(request: APIRequestContext, token: string, intake: IntakeRequest) {
  return request.post(`${intakeApiURL}${complaintsPath}`, {
    headers: { ...authorization(token), ...intake.headers }, data: intake.payload,
  });
}

export function uploadToApi(request: APIRequestContext, token: string, reference: string, upload: Upload) {
  return request.post(`${intakeApiURL}${complaintsPath}/${reference}/attachments`, {
    headers: authorization(token), multipart: { purpose: upload.purpose, files: filePayload(upload) },
  });
}

export function readIntakeApi(request: APIRequestContext, path: string, token?: string) {
  return request.get(`${intakeApiURL}${path}`, { headers: authorization(token) });
}

export async function readJson<Result>(response: APIResponse, status = 200): Promise<Result> {
  expect(response.status()).toBe(status);
  return response.json();
}
