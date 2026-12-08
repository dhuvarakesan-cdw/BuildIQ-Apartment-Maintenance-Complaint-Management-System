import {
  expect, fillIntake, intakeUse, openIntake, seedIntake, signOut, submissionDate, submitInBrowser, test,
} from '../../support/intake';
import type { Complaint, IntakeSeed } from '../../support/intake';

test.use(intakeUse);

test('Submit complaints through multiple channels', { tag: ['@FEAT-002', '@FAC-001'] }, async ({ page }) => {
  let seed: IntakeSeed;
  const submissions: { complaint: Complaint; channel: string }[] = [];
  const ellis = 'intake-resident-ellis';

  await test.step('Given Ellis Park is a registered resident', async () => {
    seed = await seedIntake('FAC-001');
    await seed.signIn(page, ellis);
  });

  await test.step('When Ellis submits a complaint through the portal', async () => {
    const { payload } = seed.request('intake-portal-report');
    await openIntake(page);
    await fillIntake(page, payload);
    submissions.push({ complaint: await submitInBrowser(page, payload.title), channel: payload.channel });
  });

  await test.step('And the administrator records complaints received by phone and in person', async () => {
    await signOut(page);
    await seed.signIn(page, 'intake-admin');
    for (const id of ['intake-phone-report', 'intake-in-person-report']) {
      const { payload } = seed.request(id);
      await openIntake(page);
      await fillIntake(page, payload);
      submissions.push({ complaint: await submitInBrowser(page, payload.title), channel: payload.channel });
    }
  });

  await test.step("Then all complaints should appear in the administrator's queue and Ellis's history", async () => {
    for (const role of ['admin', 'resident']) {
      if (role === 'resident') {
        await signOut(page);
        await seed.signIn(page, ellis);
      }
      await page.goto('/complaints');
      const table = page.getByRole('table', { name: role === 'admin' ? 'Complaint queue' : 'Complaint history' });
      for (const { complaint } of submissions) {
        const reference = new RegExp(complaint.reference);
        const row = table.getByRole('row').filter({ has: page.getByRole('link', { name: reference }) });
        await expect(row.getByRole('link', { name: reference })).toContainText(complaint.title);
        await expect(row.getByRole('cell', { name: 'Submitted', exact: true })).toBeVisible();
      }
    }
  });

  await test.step('And each complaint should have a unique reference, submission date, and channel', async () => {
    expect(new Set(submissions.map(({ complaint }) => complaint.reference)).size).toBe(3);
    for (const { complaint, channel } of submissions) {
      await page.getByRole('link', { name: new RegExp(complaint.reference) }).click();
      const detail = page.getByRole('region', { name: complaint.title, exact: true });
      await expect(detail.getByText(`Reference: ${complaint.reference}`, { exact: true })).toBeVisible();
      await expect(detail.getByText(channel, { exact: true })).toBeVisible();
      const submitted = detail.getByText('Submitted', { exact: true }).and(detail.locator('dt'));
      const timestamp = submitted.locator('..').locator('time');
      await expect(timestamp).toHaveAttribute('datetime', submissionDate);
      await expect(timestamp).toBeVisible();
      await page.getByRole('link', { name: 'Back to complaint history', exact: true }).click();
    }
  });
});
