import { expect, fillIntake, intakeUse, openIntake, seedIntake, submitButton, test } from '../../support/intake';

test.use(intakeUse);

test('Validate mandatory complaint fields', { tag: ['@FEAT-002', '@FAC-002'] }, async ({ page }) => {
  await test.step('Given Ellis Park opens the complaint form', async () => {
    const seed = await seedIntake('FAC-002');
    await seed.signIn(page, 'intake-resident-ellis');
    await openIntake(page);
    await fillIntake(page, seed.request('intake-portal-report').payload, false);
  });

  await test.step('When Ellis submits a complaint without a description', async () => {
    await submitButton(page).click();
  });

  await test.step('Then the application should display a required-field message', async () => {
    await expect(page.getByLabel('Description', { exact: true })).toHaveAccessibleDescription('Description is required.');
    await expect(page.getByRole('link', { name: 'Description is required.', exact: true })).toBeVisible();
  });

  await test.step('And the complaint should not be created', async () => {
    await page.goto('/complaints');
    await expect(page.getByText('You have not submitted any complaints yet.', { exact: true })).toBeVisible();
  });
});
