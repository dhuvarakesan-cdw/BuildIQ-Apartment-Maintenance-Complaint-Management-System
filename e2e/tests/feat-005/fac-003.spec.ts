import {
  complaintsFor, expect, expectedMetrics, expectMetrics, expectQueue, openDashboard,
  recentLink, recentTable, resetDashboard, seed, setDashboardTime, test, workspaceNav,
} from '../../support/dashboard';

const fac = 'FAC-003';
const complaints = complaintsFor(fac);
const assignedTo = (id: string) => complaints.filter(({ reference }) =>
  seed.complaint_assignment.some((assignment) => assignment.complaint_reference === reference
    && assignment.staff_id === id && assignment.ended_at === undefined));

test('Staff metrics follow current ownership rather than assignment history', { tag: ['@FEAT-005', '@FAC-003'] }, async ({ signIn }) => {
  const [morgan, casey] = await test.step('Given Morgan and Casey have current assignments as well as assignments that have ended', async () => {
    const passwords = await resetDashboard(fac);
    return Promise.all([signIn('dashboard-morgan', passwords), signIn('dashboard-casey', passwords)]);
  });
  await test.step('When they open their maintenance work dashboards and compare them with their own assignment queues', async () => {
    for (const session of [morgan, casey]) {
      await openDashboard(session);
      await session.page.getByRole('link', { name: 'View assignments', exact: true }).click();
      await expectQueue(session.page.getByRole('table', { name: 'My assignments' }), assignedTo(session.account.id));
      await workspaceNav(session.page).getByRole('link', { name: 'Home', exact: true }).click();
    }
  });
  await test.step('Then Morgan sees 3 assigned, 1 pending, 1 in progress, 1 completed, and 1 overdue', async () => {
    await expectMetrics(morgan);
  });
  await test.step('And Morgan sees Courtyard drain, Hallway lights, and Entry buzzer in recent assignments but not the reassigned Stairwell switch', async () => {
    await expectQueue(recentTable(morgan), assignedTo(morgan.account.id));
    await expect(recentLink(morgan, complaints.find(({ title }) => title === 'Stairwell switch')!)).toHaveCount(0);
  });
  await test.step('And Casey sees 3 assigned, 1 pending, 1 in progress, 1 completed, and 0 overdue', async () => {
    await expectMetrics(casey);
  });
  await test.step('And Casey sees Kitchen tap, Garage lighting, and Stairwell switch in recent assignments but not the reopened Basement pipe', async () => {
    await expectQueue(recentTable(casey), assignedTo(casey.account.id));
    await expect(recentLink(casey, complaints.find(({ title }) => title === 'Basement pipe')!)).toHaveCount(0);
  });
  await test.step('And neither staff member sees complaints that are currently owned only by the other', async () => {
    for (const [viewer, other] of [[morgan, casey], [casey, morgan]]) {
      for (const complaint of assignedTo(other.account.id)) {
        await expect(recentLink(viewer, complaint)).toHaveCount(0);
      }
    }
  });
});

test('Active work becomes overdue only after its deadline passes', { tag: ['@FEAT-005', '@FAC-003'] }, async ({ signIn }) => {
  const boundary = seed.expected.deadline_boundary;
  const garage = complaints.find(({ reference }) => reference === boundary.complaint_reference)!;
  const casey = await test.step("Given Casey's Garage lighting complaint is In Progress and the fixed dashboard time is exactly at its deadline", async () => {
    return signIn(boundary.staff_id, await resetDashboard(fac, { time: garage.due_at }));
  });
  const { page } = casey;
  const nav = workspaceNav(page);
  const overdueQueue = page.getByRole('table', { name: 'Overdue assignments' });
  const unchanged = Object.fromEntries(Object.entries(expectedMetrics(casey)).filter(([metric]) => metric !== 'overdue'));
  await test.step('When Casey opens the dashboard and checks the overdue assignment queue', async () => {
    await openDashboard(casey);
    await expectMetrics(casey, unchanged);
    await expect(recentTable(casey).getByRole('row').filter({ hasText: garage.title })
      .getByRole('cell', { name: 'In Progress', exact: true })).toBeVisible();
  });
  await test.step('Then neither shows overdue work for Casey', async () => {
    await expectMetrics(casey, { overdue: boundary.staff_overdue_at_deadline });
    await nav.getByRole('link', { name: 'Overdue work' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'No work matches this view.' })).toBeVisible();
    await expect(overdueQueue).toHaveCount(0);
  });
  await test.step('When the dashboard clock advances by one second and Casey refreshes the dashboard and queue', async () => {
    await setDashboardTime(boundary.after_deadline_unix_seconds);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Overdue work', level: 1 })).toBeVisible();
    await nav.getByRole('link', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  });
  await test.step('Then Casey sees 1 overdue complaint and the overdue queue contains only Garage lighting', async () => {
    await expectMetrics(casey, { overdue: boundary.staff_overdue_after_deadline });
    await nav.getByRole('link', { name: 'Overdue work' }).click();
    await expectQueue(overdueQueue, [garage]);
    await expect(overdueQueue.getByText('Overdue', { exact: true })).toBeVisible();
    await nav.getByRole('link', { name: 'Home', exact: true }).click();
  });
  await test.step('And the assigned, pending, in-progress, and completed totals are unchanged', async () => {
    await expectMetrics(casey, unchanged);
  });
});
