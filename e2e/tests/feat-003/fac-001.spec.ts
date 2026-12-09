import { expect, test } from '@playwright/test';
import { complaintsPath, expectFocusRing, json, keyboardReach, openAction, openComplaint, seedWorkflow, snapshot, submitAction, workflowUse } from '../../support/workflow';

test.use(workflowUse);

test('Review a complaint and recover from a declined assignment', { tag: ['@FEAT-003', '@FAC-001'] }, async ({ page, context, request }) => {
  const seed = await seedWorkflow('FAC-001', request);
  const complaint = seed.complaint('Dripping laundry tap');
  const { reference } = complaint;
  const casey = seed.account('wf-casey');
  const morgan = seed.account('wf-morgan');
  const riley = seed.account('wf-riley');
  const declineReason = 'I cannot cover the laundry room this week';
  const reassignReason = 'Morgan can cover the laundry room';
  let assignmentForm: Awaited<ReturnType<typeof openAction>>;
  const candidates = () => assignmentForm.getByRole('group', { name: 'Eligible staff (required)' });
  const choice = (name: string) => candidates().getByRole('radio', { name: new RegExp(`^${name} · `) });

  await test.step('Given Ellis Park\'s "Dripping laundry tap" complaint is Submitted', async () => {
    await seed.signIn(page, 'wf-admin');
    await openComplaint(page, complaint);
    await expect(page.getByRole('region', { name: complaint.title }).getByText(/^Status:\s*Submitted$/)).toBeVisible();
    expect((await seed.detail('wf-admin', reference)).subject_id).toBe(seed.account('wf-ellis').id);
  });
  await test.step('And Casey Reed and Morgan Lee are active and available for assignment', async () => {
    const directory = await json(await seed.read('wf-admin', '/api/v1/admin/maintenance/staff'));
    expect(directory).toEqual(expect.arrayContaining([casey, morgan].map(({ id }) =>
      expect.objectContaining({ id, state: 'active', available: true }))));
  });
  await test.step('When the administrator reviews the complaint and opens the assignment form using only the keyboard', async () => {
    const review = await openAction(page, 'Review complaint', true);
    await submitAction(page, review, 'Review complaint', reference, 'review', true);
    assignmentForm = await openAction(page, 'Assign', true);
  });
  await test.step('Then the complaint is Under Review', async () => {
    expect((await seed.detail('wf-admin', reference)).status).toBe('Under Review');
  });
  await test.step('And the administrator can move through the candidate controls in a logical order with visible focus', async () => {
    await expectFocusRing(assignmentForm.getByRole('button', { name: 'Cancel' }));
    await keyboardReach(page, choice(casey.name));
    await expectFocusRing(choice(casey.name));
    await page.keyboard.press('ArrowRight');
    await expectFocusRing(choice(morgan.name));
    await page.keyboard.press('Tab');
    await expectFocusRing(assignmentForm.getByRole('button', { name: 'Assign', exact: true }));
  });
  await test.step('And the candidate names, skills, responsibilities, availability and active workloads are available to a screen reader before assignment', async () => {
    await expect(choice(casey.name)).toHaveAccessibleName(`${casey.name} · 1 active`);
    await expect(choice(morgan.name)).toHaveAccessibleName(`${morgan.name} · 0 active`);
    const accessible = await candidates().ariaSnapshot();
    for (const member of [casey, morgan]) {
      const info = seed.profile(member.id);
      expect(accessible).toContain(`Skills: ${JSON.parse(info.skills).join(', ')}`);
      expect(accessible).toContain(`Responsibilities: ${info.responsibilities}`);
    }
    expect(accessible.match(/Availability: Available/g)).toHaveLength(2);
  });
  await test.step('And the reported workload includes Casey\'s existing assigned work, while unavailable staff are not offered for assignment', async () => {
    const existing = seed.assignment('wf-casey-reserved');
    expect(await seed.detail('wf-admin', existing.complaint_reference)).toMatchObject({ status: 'Assigned', assigned_staff_id: casey.id });
    await expect(choice(casey.name)).toHaveAccessibleName(`${casey.name} · 1 active`);
    await expect(choice(riley.name)).toHaveCount(0);
  });
  await test.step('When the administrator assigns Casey using only the keyboard', async () => {
    await page.keyboard.press('Shift+Tab');
    await expect(choice(morgan.name)).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(choice(casey.name)).toBeChecked();
    await submitAction(page, assignmentForm, 'Assign', reference, 'assign', true);
  });
  await test.step('And Casey opens the assigned complaint and declines with the reason "I cannot cover the laundry room this week"', async () => {
    const staffPage = await context.newPage();
    await seed.signIn(staffPage, casey.id);
    await openComplaint(staffPage, complaint);
    const dialog = await openAction(staffPage, 'Decline');
    await dialog.getByRole('textbox', { name: 'Reason' }).fill(declineReason);
    await submitAction(staffPage, dialog, 'Decline', reference, 'decline');
    await staffPage.close();
  });
  await test.step('Then the complaint stays Assigned rather than becoming Rejected', async () => {
    expect(await seed.detail('wf-admin', reference)).toMatchObject({ status: 'Assigned', assignment_declined: true });
  });
  await test.step('And management follow-up flags the decline and the administrator can open the complaint to read the reason', async () => {
    expect(await seed.queue('wf-admin', 'follow-up')).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference, assignment_declined: true }),
    ]));
    await page.goto('/complaints');
    await page.getByLabel('Follow-up filter').selectOption('follow-up');
    const row = page.getByRole('row').filter({ hasText: reference });
    await expect(row.getByText('Assignment declined', { exact: true })).toBeVisible();
    await row.getByRole('link', { name: new RegExp(complaint.title) }).click();
    await expect(page.getByRole('region', { name: 'Internal work record' }).getByText(declineReason, { exact: true })).toBeVisible();
  });
  await test.step('When the administrator reassigns the complaint to Morgan with the reason "Morgan can cover the laundry room"', async () => {
    const dialog = await openAction(page, 'Reassign');
    await dialog.getByRole('radio', { name: new RegExp(morgan.name) }).check();
    await dialog.getByRole('textbox', { name: 'Reason' }).fill(reassignReason);
    await submitAction(page, dialog, 'Reassign', reference, 'reassign');
  });
  await test.step('Then assignment history retains both the ended assignment to Casey and the new assignment to Morgan', async () => {
    const history = await json<{ complaint_reference: string }[]>(await seed.read('wf-admin', `${complaintsPath}/assignment-history`));
    const entries = history.filter((entry) => entry.complaint_reference === reference);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ staff_id: casey.id, ended_at: expect.any(Number), decline_reason: declineReason }),
      expect.objectContaining({ staff_id: morgan.id, former_staff_id: casey.id }),
    ]));
    expect(entries.find((entry) => 'staff_id' in entry && entry.staff_id === morgan.id)).not.toHaveProperty('ended_at');
  });
  await test.step('And an assignment notification is recorded for Morgan', async () => {
    expect((await snapshot(reference)).notifications).toEqual(expect.arrayContaining([
      expect.objectContaining({ recipient_id: morgan.id, kind: 'complaint_assigned' }),
    ]));
  });
  await test.step('And the decline no longer appears in management follow-up', async () => {
    expect((await seed.queue('wf-admin', 'follow-up')).map((entry) => entry.reference)).not.toContain(reference);
  });
  await test.step('When Morgan accepts the assignment and starts work', async () => {
    const staffPage = await context.newPage();
    await seed.signIn(staffPage, morgan.id);
    await openComplaint(staffPage, complaint);
    await submitAction(staffPage, await openAction(staffPage, 'Accept'), 'Accept', reference, 'accept');
    await submitAction(staffPage, await openAction(staffPage, 'Start work'), 'Start work', reference, 'start');
    await staffPage.close();
  });
  await test.step('Then the complaint is In Progress under Morgan\'s ownership', async () => {
    expect(await seed.detail('wf-admin', reference)).toMatchObject({ status: 'In Progress', assigned_staff_id: morgan.id });
  });
});
