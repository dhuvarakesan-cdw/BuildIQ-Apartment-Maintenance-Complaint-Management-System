import {
  complaintsFor, expect, expectMetrics, expectQueue, expectRecentOrder, openDashboard,
  recentLink, recentTable, resetDashboard, rowFor, seed, test, workspaceNav,
} from '../../support/dashboard';

const fac = 'FAC-002';

test('Resident totals and recent updates include only their own complaints', { tag: ['@FEAT-005', '@FAC-002'] }, async ({ signIn }) => {
  const complaints = complaintsFor(fac);
  const drain = complaints.find(({ title }) => title === 'Courtyard drain')!;
  const spare = complaints.find(({ title }) => title === 'Spare tap')!;
  const pipe = complaints.find(({ title }) => title === 'Basement pipe')!;
  const [ellis, robin] = await test.step('Given Ellis and Robin share a unit and each has portal and assisted complaints', async () => {
    const passwords = await resetDashboard(fac);
    return Promise.all([signIn('dashboard-ellis', passwords), signIn('dashboard-robin', passwords)]);
  });
  await test.step('When they open their maintenance dashboards in separate signed-in sessions', async () => {
    await Promise.all([openDashboard(ellis), openDashboard(robin)]);
  });
  await test.step('Then Ellis sees 5 total submitted, 3 open, 1 in progress, and 1 resolved', async () => {
    await expectMetrics(ellis);
  });
  await test.step('And Ellis sees Courtyard drain, Hallway lights, Entry buzzer, and Laundry tap in most recent visible update order', async () => {
    await expectRecentOrder(ellis, ['Courtyard drain', 'Hallway lights', 'Entry buzzer', 'Laundry tap']);
  });
  await test.step('And the Courtyard drain update time reflects its shared note and not the later internal note', async () => {
    const displayedTime = rowFor(recentTable(ellis), drain).locator('time');
    const { resident_updated_at, staff_updated_at } = seed.expected.drain_recent_update;
    await expect(displayedTime).toBeVisible();
    await expect(displayedTime).toHaveAttribute('datetime', new Date(resident_updated_at * 1000).toISOString());
    await expect(displayedTime).not.toHaveAttribute('datetime', new Date(staff_updated_at * 1000).toISOString());
  });
  await test.step("And the rejected Spare tap complaint counts only toward Ellis's total and is absent from recent updates", async () => {
    await expect(recentLink(ellis, spare)).toHaveCount(0);
    await ellis.page.getByRole('link', { name: 'View history', exact: true }).click();
    const history = ellis.page.getByRole('table', { name: 'Complaint history' });
    await expect(rowFor(history, spare).getByRole('cell', { name: 'Rejected', exact: true })).toBeVisible();
    await workspaceNav(ellis.page).getByRole('link', { name: 'Home', exact: true }).click();
    await expectMetrics(ellis);
  });
  await test.step('And Robin sees 4 total submitted, 3 open, 1 in progress, and 1 resolved', async () => {
    await expectMetrics(robin);
  });
  await test.step('And Robin sees Basement pipe, Kitchen tap, Garage lighting, and Stairwell switch in most recent visible update order', async () => {
    await expectRecentOrder(robin, ['Basement pipe', 'Kitchen tap', 'Garage lighting', 'Stairwell switch']);
  });
  await test.step('And the reopened Basement pipe counts as open rather than resolved', async () => {
    await expect(rowFor(recentTable(robin), pipe).getByRole('cell', { name: 'Under Review', exact: true })).toBeVisible();
    await expectMetrics(robin, { open: 3, resolved: 1 });
  });
  await test.step("And neither resident sees the other's complaints in their totals or recent updates", async () => {
    for (const session of [ellis, robin]) {
      await expectMetrics(session);
      for (const complaint of complaints.filter(({ subject_id }) => subject_id !== session.account.id)) {
        await expect(recentLink(session, complaint)).toHaveCount(0);
      }
      await session.page.getByRole('link', { name: 'View history', exact: true }).click();
      await expectQueue(session.page.getByRole('table', { name: 'Complaint history' }),
        complaints.filter(({ subject_id }) => subject_id === session.account.id));
    }
  });
});
