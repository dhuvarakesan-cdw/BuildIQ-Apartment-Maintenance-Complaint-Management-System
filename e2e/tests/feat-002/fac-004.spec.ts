import { complaintsPath, expect, intakeUse, openIntake, readIntakeApi, readJson, seedIntake, signOut, test } from '../../support/intake';
import type { IntakeSeed } from '../../support/intake';

test.use(intakeUse);

test('Manage complaint categories and priorities', { tag: ['@FEAT-002', '@FAC-004'] }, async ({ page, request }) => {
  let seed: IntakeSeed;

  await test.step('Given the administrator manages intake options', async () => {
    seed = await seedIntake('FAC-003');
    await seed.signIn(page, 'intake-admin');
    await page.goto('/admin/categories-priorities');
    await expect(page.getByRole('table', { name: 'Categories', exact: true })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Priorities', exact: true })).toBeVisible();
  });

  await test.step('When the administrator updates a category or priority', async () => {
    for (const { kind, patch, options } of [
      { kind: 'category', patch: seed.patch('intake-edit-plumbing'), options: seed.categories },
      { kind: 'priority', patch: seed.patch('intake-edit-normal'), options: seed.priorities },
    ]) {
      const original = options.find(({ id }) => id === patch.option_id)!;
      await page.getByRole('button', { name: `Edit ${original.name}`, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: `Edit ${kind}`, exact: true });
      await dialog.getByLabel('Name', { exact: true }).fill(patch.payload.name);
      if (patch.payload.target_seconds !== undefined) {
        await dialog.getByRole('spinbutton', { name: 'Target hours', exact: true })
          .fill(String(patch.payload.target_seconds / 3600));
      }
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByText(`${patch.payload.name} saved. New complaints use the current configuration.`, { exact: true })).toBeVisible();
    }
  });

  await test.step('Then the updated options should appear in the resident complaint form', async () => {
    await signOut(page);
    const token = await seed.signIn(page, 'intake-resident-ellis');
    await openIntake(page);
    const categoryPatch = seed.patch('intake-edit-plumbing');
    const priorityPatch = seed.patch('intake-edit-normal');
    for (const { label, options, patch } of [
      { label: 'Category', options: seed.categories, patch: categoryPatch },
      { label: 'Priority', options: seed.priorities, patch: priorityPatch },
    ]) {
      const field = page.getByLabel(label, { exact: true });
      for (const option of options) {
        const name = option.id === patch.option_id ? patch.payload.name : option.name;
        expect(await field.selectOption({ label: name, value: option.id })).toEqual([option.id]);
      }
    }
    const intake = await readJson<{ priorities: unknown[] }>(
      await readIntakeApi(request, `${complaintsPath}/intake-options`, token));
    expect(intake.priorities).toContainEqual(expect.objectContaining({ id: priorityPatch.option_id, ...priorityPatch.payload }));
  });
});
