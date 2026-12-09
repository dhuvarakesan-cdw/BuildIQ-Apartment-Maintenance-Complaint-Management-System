import {
  complaintsFor, dashboardHeading, expect, expectDetail, expectMetrics, expectQueue,
  expectRecentOrder, openDashboard, panel, recentLink, resetDashboard, seed, test, workspaceNav,
} from '../../support/dashboard';

const fac = 'FAC-001';
const preview = ['Hallway lights', 'Kitchen tap', 'Garage lighting', 'Courtyard drain', 'Stairwell switch'];

test('Management totals reconcile with the complaint queue', { tag: ['@FEAT-005', '@FAC-001'] }, async ({ signIn }) => {
  const complaints = complaintsFor(fac);
  const drain = complaints.find(({ title }) => title === 'Courtyard drain')!;
  const avery = await test.step('Given Avery is signed in as administrator with the seeded complaint queue at the fixed dashboard time', async () => {
    return signIn('dashboard-avery', await resetDashboard(fac));
  });
  const { page } = avery;
  const queue = page.getByRole('table', { name: 'Complaint queue' });
  const nav = workspaceNav(page);

  await test.step('When Avery opens the Maintenance dashboard and compares it with the complaint queue', async () => {
    await openDashboard(avery);
    await page.getByRole('link', { name: 'View complaint queue', exact: true }).click();
    await expectQueue(queue, complaints);
    await nav.getByRole('link', { name: 'Home', exact: true }).click();
  });
  await test.step('Then the dashboard shows 9 total complaints, 4 pending, 2 in progress, 2 resolved, and 1 overdue', async () => {
    await expectMetrics(avery);
  });
  await test.step('And the overdue queue contains only the On Hold Courtyard drain complaint', async () => {
    await nav.getByRole('link', { name: 'Complaint queue', exact: true }).click();
    await page.getByLabel('Follow-up filter').selectOption({ label: 'Overdue' });
    await expectQueue(queue, [drain]);
    await expect(queue.getByRole('cell', { name: 'On Hold', exact: true })).toBeVisible();
    await nav.getByRole('link', { name: 'Home', exact: true }).click();
  });
  const categories = panel(page, 'By category');
  await test.step('And the category breakdown shows 4 Plumbing and 4 Electrical complaints, with no rejected complaint counted', async () => {
    for (const name of ['Plumbing', 'Electrical']) {
      const item = categories.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
      await expect(item.getByText(String(seed.expected.category_counts[name.toLowerCase()]), { exact: true })).toBeVisible();
    }
  });
  await test.step('And Parking is listed with zero complaints', async () => {
    const parking = categories.getByRole('listitem').filter({ has: page.getByText('Parking', { exact: true }) });
    await expect(parking.getByText(String(seed.expected.category_counts.parking), { exact: true })).toBeVisible();
  });
  await test.step('And the workload shows 2 active complaints each for Morgan and Casey, excluding completed and former assignments', async () => {
    const workload = panel(page, 'Staff workload').getByRole('listitem');
    await expect(workload).toHaveCount(2);
    for (const [id, count] of Object.entries(seed.expected.staff_workload)) {
      const staff = seed.account.find((account) => account.id === id)!;
      const item = workload.filter({ has: page.getByText(staff.name, { exact: true }) });
      await expect(item.getByText(`${count} active`, { exact: true })).toBeVisible();
    }
  });
  await test.step('And the preview shows Hallway lights, Kitchen tap, Garage lighting, Courtyard drain, and Stairwell switch in newest submission order', async () => {
    await expectRecentOrder(avery, preview);
  });
  const details: { title: string; url: string }[] = [];
  await test.step('When Avery opens each preview link and returns to the dashboard', async () => {
    for (const title of preview) {
      const complaint = complaints.find((item) => item.title === title)!;
      await recentLink(avery, complaint).click();
      await expectDetail(avery, complaint);
      const detail = panel(page, title);
      details.push({ title: await detail.getByRole('heading', { level: 2 }).innerText(), url: page.url() });
      await nav.getByRole('link', { name: 'Home', exact: true }).click();
      await expect(dashboardHeading(avery)).toBeVisible();
    }
  });
  await test.step('Then each link opens the matching complaint detail', async () => {
    expect(details.map(({ title, url }) => [title, new URL(url).pathname])).toEqual(preview.map((title) =>
      [title, `/complaints/${complaints.find((item) => item.title === title)!.reference}`]));
  });
});
