import type { Page } from '@playwright/test';
import {
  alertsUse, clockStart, expect, expectStatus, loadAlerts, noticeButton, openInbox, overdueAlert, restartBackend,
  reviewFlag, runScheduler, scheduledEvents, setClock, test,
} from '../../support/alerts';
import type { AlertsSeed, Complaint, Inbox } from '../../support/alerts';
import { openComplaint } from '../../support/workflow';

test.use(alertsUse);
const tags = { tag: ['@FEAT-004', '@FAC-003'] };

async function adminInboxes(seed: AlertsSeed, avery: Page, jules: Page) {
  const inboxes = [];
  for (const [name, adminPage] of [['avery', avery], ['jules', jules]] as const) {
    await adminPage.bringToFront();
    await seed.signIn(adminPage, name);
    inboxes.push({ page: adminPage, inbox: await openInbox(adminPage) });
  }
  return inboxes;
}

function items(inbox: Inbox, kind: string, complaint: Complaint) {
  return inbox.items.filter((row) => row.kind === kind && row.complaint_reference === complaint.reference);
}

test('Scheduled checks alert management for overdue active work and flag expired resolutions', tags, async ({ page, request, sessionPage }) => {
  test.setTimeout(60000);
  let seed: AlertsSeed;
  let tap: Complaint;
  let drain: Complaint;
  let pipe: Complaint;
  let currentDeadline: number;
  let retiredDeadline: number;
  let admins: Awaited<ReturnType<typeof adminInboxes>>;

  await test.step('Given the test clock places the Courtyard drain On Hold past its due time and the Laundry tap before its due time', async () => {
    seed = await loadAlerts('FAC-003', request);
    drain = seed.complaint('Courtyard drain');
    tap = seed.complaint('Laundry tap');
    expect(drain.status).toBe('On Hold');
    expect(drain.due_at).toBeLessThan(clockStart);
    expect(tap.due_at).toBeGreaterThan(clockStart);
  });
  await test.step('And the reopened Basement pipe complaint is Resolved again with its current response window expired', async () => {
    pipe = seed.complaint('Basement pipe');
    const resolutions = seed.resolutions(pipe.reference);
    expect(pipe.status).toBe('Resolved');
    expect(resolutions).toHaveLength(2);
    currentDeadline = resolutions.find(({ ended_at }) => !ended_at)!.response_expires_at;
    retiredDeadline = resolutions.find(({ ended_at }) => ended_at)!.response_expires_at;
    expect(currentDeadline).toBeLessThan(clockStart);
    expect(currentDeadline).not.toBe(retiredDeadline);
  });
  await test.step('When the scheduler checks deadlines without a user opening any complaint or inbox', async () => {
    await runScheduler();
  });
  await test.step('Then Avery and Jules each see one overdue alert for the Courtyard drain and none for the Laundry tap', async () => {
    admins = await adminInboxes(seed, page, await sessionPage());
    for (const admin of admins) {
      expect(items(admin.inbox, overdueAlert, drain)).toEqual([expect.objectContaining({ trigger_deadline_at: drain.due_at })]);
      expect(items(admin.inbox, overdueAlert, tap)).toHaveLength(0);
      await expect(noticeButton(admin.page, overdueAlert)).toHaveCount(1);
      await expect(noticeButton(admin.page, overdueAlert)).toBeVisible();
    }
  });
  await test.step("And each sees one review flag for the Basement pipe's current expired response window, not its retired window", async () => {
    for (const admin of admins) {
      const flags = items(admin.inbox, reviewFlag, pipe);
      expect(flags.map(({ trigger_deadline_at }) => trigger_deadline_at)).toEqual([currentDeadline]);
      expect(flags.some(({ trigger_deadline_at }) => trigger_deadline_at === retiredDeadline)).toBe(false);
      await expect(noticeButton(admin.page, reviewFlag)).toHaveCount(1);
      await expect(noticeButton(admin.page, reviewFlag)).toBeVisible();
    }
  });
  await test.step('And neither sees an overdue-work alert for the Resolved Basement pipe', async () => {
    for (const admin of admins) expect(items(admin.inbox, overdueAlert, pipe)).toEqual([]);
  });
  await test.step('And the Courtyard drain is still On Hold and the Basement pipe is still Resolved', async () => {
    await page.bringToFront();
    await openComplaint(page, drain);
    await expectStatus(page, drain.title, 'On Hold');
    await openComplaint(page, pipe);
    await expectStatus(page, pipe.title, 'Resolved');
  });
  await test.step('And residents and assigned staff do not receive the management alerts or review flags', async () => {
    for (const name of ['ellis', 'robin', 'morgan', 'casey']) {
      const recipient = await sessionPage();
      await recipient.bringToFront();
      await seed.signIn(recipient, name);
      const inbox = await openInbox(recipient);
      expect(inbox.items.filter(({ kind }) => kind === overdueAlert || kind === reviewFlag)).toEqual([]);
      await expect(noticeButton(recipient, overdueAlert)).toHaveCount(0);
      await expect(noticeButton(recipient, reviewFlag)).toHaveCount(0);
    }
  });
});

test('Work in progress triggers an overdue alert after its due time', tags, async ({ page, request, sessionPage }) => {
  let seed: AlertsSeed;
  let tap: Complaint;

  await test.step('Given the Laundry tap complaint is In Progress and has not yet reached its due time', async () => {
    seed = await loadAlerts('FAC-003', request);
    tap = seed.complaint('Laundry tap');
    expect(tap.status).toBe('In Progress');
    expect(clockStart).toBeLessThan(tap.due_at);
    expect((await scheduledEvents()).filter(({ complaint_reference }) => complaint_reference === tap.reference)).toEqual([]);
  });
  await test.step('When the test clock advances beyond its due time and the scheduler checks deadlines', async () => {
    await setClock(tap.due_at + 1);
    await runScheduler();
  });
  await test.step('Then Avery and Jules each see one overdue alert for the Laundry tap', async () => {
    for (const admin of await adminInboxes(seed, page, await sessionPage())) {
      expect(items(admin.inbox, overdueAlert, tap)).toEqual([expect.objectContaining({ trigger_deadline_at: tap.due_at })]);
      await expect(noticeButton(admin.page, overdueAlert)).toHaveCount(admin.inbox.items.filter(({ kind }) => kind === overdueAlert).length);
    }
  });
  await test.step('And the Laundry tap remains In Progress', async () => {
    await page.bringToFront();
    await openComplaint(page, tap);
    await expectStatus(page, tap.title, 'In Progress');
  });
});

test('Scheduled occurrences remain unique across runs and restarts', tags, async ({ page, request, sessionPage }) => {
  test.setTimeout(60000);
  let seed: AlertsSeed;
  let drain: Complaint;
  let pipe: Complaint;
  let deadline: number;
  let original: Awaited<ReturnType<typeof scheduledEvents>>;
  const occurrences = (events: Awaited<ReturnType<typeof scheduledEvents>>) => events.filter((event) =>
    (event.kind === overdueAlert && event.complaint_reference === drain.reference && event.trigger_deadline_at === drain.due_at)
    || (event.kind === reviewFlag && event.complaint_reference === pipe.reference && event.trigger_deadline_at === deadline));

  await test.step('Given the scheduler has already raised the Courtyard drain overdue alert and the current Basement pipe review flag', async () => {
    seed = await loadAlerts('FAC-003', request);
    drain = seed.complaint('Courtyard drain');
    pipe = seed.complaint('Basement pipe');
    deadline = seed.resolutions(pipe.reference).find(({ ended_at }) => !ended_at)!.response_expires_at;
    await runScheduler();
    original = occurrences(await scheduledEvents());
    expect(original.map(({ kind }) => kind).sort()).toEqual([overdueAlert, reviewFlag].sort());
    expect(original.every(({ closed_at }) => closed_at === null)).toBe(true);
  });
  await test.step('When the scheduler runs again and then runs after a restart against the same saved data and deadlines', async () => {
    await runScheduler(2);
    await restartBackend(request);
    await runScheduler();
  });
  await test.step('Then the operational record still contains exactly one event for each of those occurrences', async () => {
    const persisted = occurrences(await scheduledEvents());
    expect(persisted).toHaveLength(2);
    expect(persisted).toEqual(original);
  });
  await test.step("And each administrator's inbox still shows exactly one alert or flag for each of those occurrences", async () => {
    for (const admin of await adminInboxes(seed, page, await sessionPage())) {
      for (const [kind, complaint] of [[overdueAlert, drain], [reviewFlag, pipe]] as const) {
        const event = original.find((row) => row.kind === kind)!;
        expect(items(admin.inbox, kind, complaint)).toEqual([
          expect.objectContaining({ id: event.id, trigger_deadline_at: event.trigger_deadline_at }),
        ]);
        await expect(noticeButton(admin.page, kind)).toHaveCount(1);
        await expect(noticeButton(admin.page, kind)).toBeVisible();
      }
    }
  });
});
