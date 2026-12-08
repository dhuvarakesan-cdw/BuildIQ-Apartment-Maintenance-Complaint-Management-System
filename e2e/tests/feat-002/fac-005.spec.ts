import { readFile } from 'node:fs/promises';
import {
  expect, filePayload, intakeUse, readIntakeApi, readJson, seedIntake, signOut, submitToApi, test, uploadToApi,
} from '../../support/intake';
import type { Complaint, IntakeSeed } from '../../support/intake';

test.use(intakeUse);

test('Upload and access complaint attachments', { tag: ['@FEAT-002', '@FAC-005'] }, async ({ page, request }) => {
  let seed: IntakeSeed;
  let token: string;
  let complaint: Complaint;
  let attachment: { id: string; filename: string };
  const attachmentPath = () => `/api/v1/attachments/${attachment.id}`;
  const downloadButton = () => page.getByRole('button', {
    name: `Download ${seed.upload('intake-approved-png').filename}`, exact: true,
  });

  await test.step('Given Ellis has submitted a complaint', async () => {
    seed = await seedIntake('FAC-004', 'FAC-005');
    token = await seed.signIn(page, 'intake-resident-ellis');
    complaint = await readJson<Complaint>(await submitToApi(request, token, seed.request('intake-portal-report')), 201);
  });

  await test.step('When Ellis uploads a supported attachment', async () => {
    const upload = seed.upload('intake-approved-png');
    const attachments = await readJson<(typeof attachment)[]>(
      await uploadToApi(request, token, complaint.reference, upload), 201);
    expect(attachments).toHaveLength(1);
    [attachment] = attachments;
    expect(attachment.filename).toBe(upload.filename);
  });

  await test.step('Then the attachment should appear in complaint details', async () => {
    await page.goto(`/complaints/${complaint.reference}`);
    await expect(page.getByRole('heading', { name: complaint.title, exact: true })).toBeVisible();
    await expect(downloadButton()).toBeVisible();
  });

  await test.step('And authorized users should be able to view or download it', async () => {
    const expected = filePayload(seed.upload('intake-approved-png'));
    const downloadPromise = page.waitForEvent('download');
    await downloadButton().click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(expected.name);
    expect(await readFile(await download.path())).toEqual(expected.buffer);

    await signOut(page);
    const administrator = await seed.signIn(page, 'intake-admin');
    const response = await readIntakeApi(request, attachmentPath(), administrator);
    expect(response.status()).toBe(200);
    expect(await response.body()).toEqual(expected.buffer);
  });

  await test.step('And unauthorized users should not have access', async () => {
    await signOut(page);
    const otherResident = await seed.signIn(page, 'intake-resident-robin');
    const response = await readIntakeApi(request, attachmentPath(), otherResident);
    expect([403, 404]).toContain(response.status());
    expect((await readIntakeApi(request, attachmentPath())).status()).toBe(401);
    await page.goto(`/complaints/${complaint.reference}`);
    await expect(page.getByRole('heading', { name: 'Complaint unavailable', exact: true })).toBeVisible();
    await expect(downloadButton()).toHaveCount(0);
  });
});
