import { expect, test } from '@playwright/test';
import { openAction, openComplaint, seedWorkflow, setWorkflowClock, submitAction, workflowUse, type Detail } from '../../support/workflow';

test.use(workflowUse);

test('Request more work on the same complaint and close after a second resolution', { tag: ['@FEAT-003', '@FAC-004'] }, async ({ page, request }) => {
  const seed = await seedWorkflow('FAC-004', request);
  const complaint = seed.complaint('Recurring sink leak');
  const { reference, subject_id: resident } = complaint;
  const originalResolution = seed.resolution('wf-sink-resolve');
  const originalOverride = JSON.parse(seed.audit('wf-sink-deadline-audit').details);
  const admin = 'wf-admin';
  const worker = seed.account('wf-casey').id;
  const reason = 'The sink still leaks when it is full';
  const summary = 'Replaced the sink trap, filled the basin and confirmed the cabinet stayed dry.';
  const now = originalResolution.resolved_at + 60;
  let original: Detail;
  let reopened: Detail;
  let secondResolution: Detail;
  let closed: Detail;

  await test.step('Given Ellis Park\'s "Recurring sink leak" is Resolved within the response window and has a previously overridden deadline', async () => {
    await setWorkflowClock(now);
    original = await seed.detail(admin, reference);
    expect(original).toMatchObject({ status: 'Resolved', response_expired: false, due_at: originalOverride.new_due_at, subject_id: resident });
    expect(original.resolutions).toEqual([expect.objectContaining({ id: originalResolution.id, summary: originalResolution.summary })]);
    await seed.signIn(page, resident);
    await openComplaint(page, complaint);
  });
  await test.step('When Ellis requests more work with the reason "The sink still leaks when it is full"', async () => {
    const dialog = await openAction(page, 'Request more work');
    await dialog.getByRole('textbox', { name: 'Reason' }).fill(reason);
    reopened = await submitAction(page, dialog, 'Request more work', reference, 'more-work');
  });
  await test.step('Then the complaint returns to Under Review under its original reference', async () => {
    expect(reopened).toMatchObject({ reference, status: 'Under Review' });
    await expect(page).toHaveURL(`/complaints/${reference}`);
    await expect(page.getByRole('region', { name: complaint.title }).getByText('Under Review', { exact: true })).toBeVisible();
  });
  await test.step('And the resident\'s reason is recorded for management', async () => {
    expect((await seed.detail(admin, reference)).decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: 'more-work', actor_id: resident, reason }),
    ]));
  });
  await test.step('And the original submission, status history, prior resolution and current deadline are preserved', async () => {
    const current = await seed.detail(admin, reference);
    expect(current).toMatchObject({ submitted_at: original.submitted_at, due_at: original.due_at });
    expect(current.history).toEqual([...original.history, expect.objectContaining({ from_status: 'Resolved', to_status: 'Under Review' })]);
    expect(current.resolutions).toEqual([{ ...original.resolutions[0], ended_at: now }]);
  });
  await test.step('When the administrator assigns the complaint again and the assignee accepts, starts and resolves the additional repair', async () => {
    const assigned = await seed.step(admin, reference, 'assign', reopened.revision, { staff_id: worker });
    const accepted = await seed.step(worker, reference, 'accept', assigned.revision);
    const started = await seed.step(worker, reference, 'start', accepted.revision);
    secondResolution = await seed.step(worker, reference, 'resolve', started.revision, { summary });
    expect(secondResolution.status).toBe('Resolved');
  });
  await test.step('And Ellis confirms closure without a rating or comment', async () => {
    await openComplaint(page, complaint);
    const dialog = await openAction(page, 'Confirm closure');
    closed = await submitAction(page, dialog, 'Confirm closure', reference, 'confirm');
  });
  await test.step('Then the same complaint becomes Closed with both resolution summaries in its history', async () => {
    expect(closed).toMatchObject({ status: 'Closed', reference });
    const persisted = await seed.detail(resident, reference);
    expect(persisted).toMatchObject({ status: 'Closed', reference });
    expect(persisted.resolutions.map((entry) => entry.summary)).toEqual([originalResolution.summary, summary]);
    expect(persisted.history.filter((entry) => entry.to_status === 'Resolved')).toHaveLength(2);
    const summaries = page.getByRole('region', { name: 'Resident-visible summary' });
    await expect(summaries.getByText(originalResolution.summary, { exact: true })).toBeVisible();
    await expect(summaries.getByText(summary, { exact: true })).toBeVisible();
  });
});
