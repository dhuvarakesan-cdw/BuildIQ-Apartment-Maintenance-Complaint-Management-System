import type { Page } from '@playwright/test';
import {
  complaintsPath, expect, filePayload, fillIntake, intakeUse, openIntake, readIntakeApi, readJson, seedIntake,
  submitButton, submitInBrowser, test,
} from '../../support/intake';
import type { Complaint, IntakeSeed } from '../../support/intake';

test.use(intakeUse);

test('Validate complaint attachments', { tag: ['@FEAT-002', '@FAC-006'] }, async ({ page, context, request }) => {
  let seed: IntakeSeed;
  let oversizedPage: Page;
  let token: string;
  const attachment = (form: Page) => form.getByLabel('Attachment (optional)', { exact: true });

  await test.step('Given Ellis is submitting a complaint', async () => {
    seed = await seedIntake('FAC-002', 'FAC-004');
    oversizedPage = await context.newPage();
    const draft = seed.request('intake-portal-report').payload;
    for (const form of [page, oversizedPage]) {
      token = await seed.signIn(form, 'intake-resident-ellis');
      await openIntake(form);
      await fillIntake(form, draft);
    }
  });

  await test.step('When Ellis uploads an unsupported or oversized file', async () => {
    await attachment(page).setInputFiles(filePayload(seed.upload('intake-unsupported-gif')));
    await submitButton(page).click();
    await attachment(oversizedPage).setInputFiles(filePayload(seed.upload('intake-oversized-png')));
    await submitButton(oversizedPage).click();
  });

  await test.step('Then the application should display a validation message', async () => {
    const max = seed.uploadPolicy().max_file_bytes;
    await expect(attachment(page)).toHaveAccessibleDescription(/enabled format/i);
    await expect(page.getByRole('link', { name: /enabled format/i })).toBeVisible();
    await expect(attachment(oversizedPage)).toHaveAccessibleDescription(new RegExp(`no larger than ${max} bytes`, 'i'));
    await expect(oversizedPage.getByRole('link', { name: new RegExp(`no larger than ${max} bytes`, 'i') })).toBeVisible();
  });

  await test.step('And the file should not be attached', async () => {
    expect(await readJson<Complaint[]>(await readIntakeApi(request, complaintsPath, token))).toEqual([]);
    await oversizedPage.getByRole('button', { name: 'Remove attachment', exact: true }).click();
    const complaint = await submitInBrowser(oversizedPage, seed.request('intake-portal-report').payload.title);
    await expect(oversizedPage.getByRole('region', { name: 'Attachments', exact: true }))
      .toHaveText(/No attachments are available\./);
    const persisted = await readJson<Complaint>(await readIntakeApi(request, `${complaintsPath}/${complaint.reference}`, token));
    expect(persisted.attachments).toEqual([]);
  });
});
