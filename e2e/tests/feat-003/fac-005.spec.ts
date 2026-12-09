import { expect, test, type APIResponse } from '@playwright/test';
import { missingReason, responseWindow, seedWorkflow, setWorkflowClock, snapshot, workflowUse, type Detail } from '../../support/workflow';

test.use(workflowUse);

const admin = 'wf-admin';
const closureReason = 'No response before the window expired';

test('Flag a response expiry for management without automatically closing the complaint', { tag: ['@FEAT-003', '@FAC-005'] }, async ({ request }) => {
  const seed = await seedWorkflow('FAC-005', request);
  const { reference, subject_id: resident } = seed.complaint('Hallway light flickers');
  const resolution = seed.resolution('wf-light-resolve');
  const expiry = resolution.resolved_at + responseWindow;
  let initial: Detail;
  let followUpBefore: Awaited<ReturnType<typeof seed.queue>>;
  let early: APIResponse;
  let missing: APIResponse;
  let closed: Detail;

  await test.step('Given Robin Vale\'s "Hallway light flickers" is Resolved and has no resident response one second before its response window expires', async () => {
    expect(expiry).toBe(resolution.response_expires_at);
    await setWorkflowClock(expiry - 1);
    initial = await seed.detail(admin, reference);
    expect(initial).toMatchObject({ status: 'Resolved', response_expired: false, subject_id: resident });
    expect(initial.resolutions).toEqual([expect.objectContaining({ id: resolution.id, response_expires_at: expiry })]);
    expect(initial.decisions?.filter((entry) => entry.actor_id === resident)).toEqual([]);
  });
  await test.step('When the administrator checks management follow-up and requests closure with a reason', async () => {
    followUpBefore = await seed.queue(admin, 'follow-up');
    early = await seed.action(admin, reference, 'admin-close', initial.revision, { reason: closureReason });
  });
  await test.step('Then the complaint is not listed for follow-up and the early closure request returns a conflict', async () => {
    expect(followUpBefore.map((entry) => entry.reference)).not.toContain(reference);
    expect(early.status()).toBe(409);
  });
  await test.step('When the test clock reaches the configured response expiry', async () => {
    await setWorkflowClock(expiry);
  });
  await test.step('Then management follow-up flags the expired response window and the complaint remains Resolved', async () => {
    expect(await seed.queue(admin, 'follow-up')).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference, status: 'Resolved', response_expired: true }),
    ]));
    expect(await seed.detail(admin, reference)).toMatchObject({ status: 'Resolved', response_expired: true, revision: initial.revision });
  });
  await test.step('When the administrator requests closure without a reason through the complaint API', async () => {
    missing = await seed.action(admin, reference, 'admin-close', initial.revision);
  });
  await test.step('Then the API returns a validation error and leaves the complaint Resolved and flagged', async () => {
    await missingReason(missing);
    expect(await seed.detail(admin, reference)).toMatchObject({ status: 'Resolved', revision: initial.revision });
    expect(await seed.queue(admin, 'follow-up')).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference, status: 'Resolved', response_expired: true }),
    ]));
  });
  await test.step('When the administrator closes it with the reason "No response before the window expired"', async () => {
    closed = await seed.step(admin, reference, 'admin-close', initial.revision, { reason: closureReason });
  });
  await test.step('Then the complaint becomes Closed and the closure reason and administrator attribution are recorded', async () => {
    expect(closed.status).toBe('Closed');
    const current = await seed.detail(admin, reference);
    expect(current.status).toBe('Closed');
    expect(current.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: 'admin-close', actor_id: admin, reason: closureReason }),
    ]));
    expect(current.history.at(-1)).toMatchObject({ from_status: 'Resolved', to_status: 'Closed', actor_id: admin });
  });
  await test.step('And the complaint no longer appears in management follow-up', async () => {
    expect((await seed.queue(admin, 'follow-up')).map((entry) => entry.reference)).not.toContain(reference);
  });
});

test('Commit only one of two competing decisions on an expired resolution', { tag: ['@FEAT-003', '@FAC-005'] }, async ({ request }) => {
  const seed = await seedWorkflow('FAC-005', request);
  const { reference, subject_id: resident } = seed.complaint('Hallway light flickers');
  const expiry = seed.resolution('wf-light-resolve').response_expires_at;
  const reopenReason = 'The light flickers again';
  let managementView: Detail;
  let residentView: Detail;
  let before: Awaited<ReturnType<typeof snapshot>>;
  let closeResponse: APIResponse;
  let reopenResponse: APIResponse;
  let outcome: { status: string; command: string; actor: string; reason: string };

  await test.step('Given the administrator and Robin Vale have both opened the same current version of the expired "Hallway light flickers" resolution', async () => {
    await setWorkflowClock(expiry);
    [managementView, residentView] = await Promise.all([seed.detail(admin, reference), seed.detail(resident, reference)]);
    expect(managementView).toMatchObject({ reference, status: 'Resolved', response_expired: true });
    expect(residentView).toMatchObject({ reference, status: 'Resolved', revision: managementView.revision });
    before = await snapshot(reference);
  });
  await test.step('When the administrator requests closure for "No response before the window expired" while Robin simultaneously requests more work for "The light flickers again" through the complaint API', async () => {
    [closeResponse, reopenResponse] = await Promise.all([
      seed.action(admin, reference, 'admin-close', managementView.revision, { reason: closureReason }),
      seed.action(resident, reference, 'more-work', residentView.revision, { reason: reopenReason }),
    ]);
  });
  await test.step('Then exactly one request succeeds and the other returns a conflict', async () => {
    expect([closeResponse.status(), reopenResponse.status()].sort((left, right) => left - right)).toEqual([200, 409]);
    const closed = closeResponse.ok();
    outcome = closed ? { status: 'Closed', command: 'admin-close', actor: admin, reason: closureReason }
      : { status: 'Under Review', command: 'more-work', actor: resident, reason: reopenReason };
  });
  await test.step('And the complaint retains the winning outcome, Closed for administrative closure or Under Review for more work', async () => {
    expect(await seed.detail(admin, reference)).toMatchObject({ reference, status: outcome.status, revision: managementView.revision + 1 });
  });
  await test.step('And only the winning decision adds a status event and resident notification', async () => {
    const after = await snapshot(reference);
    const event = after.events.at(-1);
    expect(after.events).toEqual([...before.events, expect.objectContaining({
      command: outcome.command, reason: outcome.reason, actor_id: outcome.actor, revision: managementView.revision + 1,
    })]);
    expect(after.history).toEqual([...before.history, expect.objectContaining({
      id: event!.id, from_status: 'Resolved', to_status: outcome.status, actor_id: outcome.actor,
    })]);
    expect(after.notifications).toEqual([...before.notifications, expect.objectContaining({
      event_key: event!.id, recipient_id: resident, kind: 'complaint_status_changed',
    })]);
  });
});
