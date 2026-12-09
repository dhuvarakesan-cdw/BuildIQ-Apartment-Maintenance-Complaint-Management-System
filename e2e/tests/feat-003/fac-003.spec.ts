import { expect, test, type APIResponse } from '@playwright/test';
import { missingReason, seedWorkflow, setWorkflowClock, snapshot, workflowUse, type Detail } from '../../support/workflow';

test.use(workflowUse);

test('Reject invalid commands without changing state or sending notifications', { tag: ['@FEAT-003', '@FAC-003'] }, async ({ request }) => {
  const seed = await seedWorkflow('FAC-003', request);
  const tap = seed.complaint('Dripping laundry tap');
  const radiator = seed.complaint('Radiator not heating');
  const admin = 'wf-admin';
  const worker = 'wf-morgan';
  let currentTap: Detail;
  let currentRadiator: Detail;
  let ellisView: Detail;
  let tapRecords: Awaited<ReturnType<typeof snapshot>>;
  let radiatorRecords: Awaited<ReturnType<typeof snapshot>>;
  let rejected: APIResponse;
  let held: APIResponse;
  let stale: APIResponse;
  let forbidden: APIResponse;

  await test.step('Given the administrator has a current view of Ellis Park\'s Submitted "Dripping laundry tap" complaint', async () => {
    currentTap = await seed.detail(admin, tap.reference);
    expect(currentTap).toMatchObject({ status: 'Submitted', subject_id: tap.subject_id });
    tapRecords = await snapshot(tap.reference);
  });
  await test.step('And Morgan Lee has a current view of Ellis\'s In Progress "Radiator not heating" complaint', async () => {
    currentRadiator = await seed.detail(worker, radiator.reference);
    ellisView = await seed.detail(radiator.subject_id, radiator.reference);
    expect(currentRadiator).toMatchObject({ status: 'In Progress', assigned_staff_id: worker, revision: ellisView.revision });
    radiatorRecords = await snapshot(radiator.reference);
  });
  await test.step('When the administrator requests rejection without a reason and Morgan requests a hold without a reason through the complaint API', async () => {
    [rejected, held] = await Promise.all([
      seed.action(admin, tap.reference, 'reject', currentTap.revision),
      seed.action(worker, radiator.reference, 'hold', currentRadiator.revision),
    ]);
  });
  await test.step('Then both requests return a validation error for the missing reason', async () => {
    await missingReason(rejected);
    await missingReason(held);
  });
  await test.step('And both complaints retain their status, revision, history and notifications', async () => {
    expect(await seed.detail(admin, tap.reference)).toEqual(currentTap);
    expect(await seed.detail(worker, radiator.reference)).toEqual(currentRadiator);
    expect(await snapshot(tap.reference)).toEqual(tapRecords);
    expect(await snapshot(radiator.reference)).toEqual(radiatorRecords);
  });
  await test.step('When Morgan sends an otherwise valid hold request from a view saved before the last progress note', async () => {
    const lastNote = radiatorRecords.events.find((event) => event.command === 'progress-note');
    expect(lastNote?.revision).toBe(currentRadiator.revision);
    stale = await seed.action(worker, radiator.reference, 'hold', lastNote!.revision - 1, { reason: 'Waiting for the replacement valve.' });
  });
  await test.step('And Ellis sends a deadline change request for the same complaint with a reason and a current view', async () => {
    forbidden = await seed.action(radiator.subject_id, radiator.reference, 'override-due', ellisView.revision, {
      due_at: ellisView.due_at + 86400, reason: 'Allow time for delivery of the valve.',
    });
  });
  await test.step('Then the API rejects the stale hold as a conflict and the resident\'s deadline change as forbidden', async () => {
    expect(stale.status()).toBe(409);
    expect(forbidden.status()).toBe(403);
  });
  await test.step('And status, revision, deadline, history and notifications are unchanged', async () => {
    expect(await seed.detail(worker, radiator.reference)).toEqual(currentRadiator);
    expect(await snapshot(radiator.reference)).toEqual(radiatorRecords);
  });
});

test('Time on hold counts toward the deadline and overrides are attributable', { tag: ['@FEAT-003', '@FAC-003'] }, async ({ request }) => {
  const seed = await seedWorkflow('FAC-003', request);
  const { reference, due_at: deadline } = seed.complaint('Blocked courtyard drain');
  const admin = 'wf-admin';
  const revisedDeadline = deadline + 86400;
  const reason = 'The replacement grate arrives tomorrow';
  let beforeOverride: Detail;
  let beforeRecords: Awaited<ReturnType<typeof snapshot>>;
  let invalid: APIResponse;
  let overridden: Detail;

  await test.step('Given Robin Vale\'s "Blocked courtyard drain" is On Hold awaiting a replacement grate', async () => {
    const current = await seed.detail(admin, reference);
    expect(current).toMatchObject({ status: 'On Hold', subject_id: seed.account('wf-robin').id });
    expect(current.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: 'hold', reason: seed.event('wf-drain-hold').reason }),
    ]));
  });
  await test.step('And its deadline is the submission time plus the configured priority target', async () => {
    const current = await seed.detail(admin, reference);
    expect(current.due_at).toBe(current.submitted_at + seed.priority('wf-normal').target_seconds);
    expect(current.due_at).toBe(deadline);
  });
  await test.step('And the test clock is set to one second before that deadline', async () => {
    await setWorkflowClock(deadline - 1);
    expect((await seed.detail(admin, reference)).overdue).toBe(false);
  });
  await test.step('When the test clock reaches the complaint\'s deadline', async () => {
    await setWorkflowClock(deadline);
  });
  await test.step('Then the complaint is not yet listed as overdue', async () => {
    expect((await seed.queue(admin, 'overdue')).map((entry) => entry.reference)).not.toContain(reference);
  });
  await test.step('When the test clock advances one second beyond that deadline', async () => {
    await setWorkflowClock(deadline + 1);
  });
  await test.step('Then the complaint appears in the overdue queue while remaining On Hold with the same deadline', async () => {
    expect(await seed.queue(admin, 'overdue')).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference, status: 'On Hold', due_at: deadline, overdue: true }),
    ]));
  });
  await test.step('When the administrator requests a deadline one day later through the complaint API without a reason', async () => {
    beforeOverride = await seed.detail(admin, reference);
    beforeRecords = await snapshot(reference);
    invalid = await seed.action(admin, reference, 'override-due', beforeOverride.revision, { due_at: revisedDeadline });
  });
  await test.step('Then the API rejects the override and the complaint, its history and notifications remain unchanged', async () => {
    await missingReason(invalid);
    expect(await seed.detail(admin, reference)).toEqual(beforeOverride);
    expect(await snapshot(reference)).toEqual(beforeRecords);
  });
  await test.step('When the administrator retries with the reason "The replacement grate arrives tomorrow"', async () => {
    overridden = await seed.step(admin, reference, 'override-due', beforeOverride.revision, { due_at: revisedDeadline, reason });
  });
  await test.step('Then the complaint keeps its On Hold status and shows the revised deadline', async () => {
    expect(overridden).toMatchObject({ reference, status: 'On Hold', due_at: revisedDeadline });
    expect(await seed.detail(admin, reference)).toMatchObject({ status: 'On Hold', due_at: revisedDeadline });
  });
  await test.step('And the audit record retains the previous deadline, revised deadline, reason and administrator attribution', async () => {
    const records = await snapshot(reference);
    const event = records.events.find((entry) => entry.command === 'override-due' && entry.revision === overridden.revision);
    expect(event).toMatchObject({ reason, actor_id: admin });
    const audit = records.audit.find((entry) => entry.action === 'complaint.override-due' && JSON.parse(entry.details).event_id === event!.id);
    expect(audit).toMatchObject({ actor_id: admin });
    expect(JSON.parse(audit!.details)).toMatchObject({ old_due_at: deadline, new_due_at: revisedDeadline });
  });
});
