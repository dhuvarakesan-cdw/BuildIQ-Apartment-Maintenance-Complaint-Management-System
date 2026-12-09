import type { APIResponse, Page, Response } from '@playwright/test';
import {
  alertsUse, bearer, changeAssignment, detailPath, expect, expectStatus, inboxLink, inboxPanel, inboxPath, json,
  loadAlerts, noticeButton, openInbox, responseFor, restartBackend, test,
} from '../../support/alerts';
import type { AlertsSeed, Complaint, Inbox, Notice, Session } from '../../support/alerts';
import { fillIntake, openIntake, submitInBrowser } from '../../support/intake';
import { alertsApiURL } from '../../support/paths';
import { keyboardReach, openAction, openComplaint, submitAction } from '../../support/workflow';

test.use(alertsUse);
const tags = { tag: ['@FEAT-004', '@FAC-002'] };
const submitted = 'complaint_submitted';
const assigned = 'complaint_assigned';
const statusChanged = 'complaint_status_changed';

function forComplaint(inbox: Inbox, reference: string) {
  return inbox.items.filter((notice) => notice.complaint_reference === reference);
}

async function expectInboxButtons(page: Page, inbox: Inbox, ...kinds: string[]) {
  for (const kind of kinds) {
    await expect(noticeButton(page, kind)).toHaveCount(inbox.items.filter((notice) => notice.kind === kind).length);
  }
}

test('Complaint actions leave durable notifications in the appropriate inboxes', tags, async ({ page, request, sessionPage }) => {
  test.setTimeout(90000);
  let seed: AlertsSeed;
  let ellis: Session;
  let morgan: Session;
  let avery: Session;
  let complaint: { title: string; reference: string };
  let beforeStart: Notice[];
  let ellisNotices: Notice[];
  let morganNotices: Notice[];

  await test.step('Given Ellis, Morgan, and Avery can use separate signed-in sessions', async () => {
    seed = await loadAlerts('FAC-002', request);
    ellis = await seed.signIn(page, 'ellis');
    morgan = await seed.signIn(await sessionPage(), 'morgan');
    avery = await seed.signIn(await sessionPage(), 'avery');
  });
  await test.step('When Ellis successfully submits a new complaint', async () => {
    await page.bringToFront();
    const draft = { ...seed.options(), channel: 'Portal', title: 'Laundry basin leak',
      description: 'Water collects beneath the basin after use.', location: 'Laundry room' };
    await openIntake(page);
    await fillIntake(page, draft);
    complaint = await submitInBrowser(page, draft.title);
  });
  await test.step('And Avery assigns that complaint to Morgan', async () => {
    await avery.page.bringToFront();
    await openComplaint(avery.page, complaint);
    await submitAction(avery.page, await openAction(avery.page, 'Review complaint'), 'Review complaint', complaint.reference, 'review');
    await changeAssignment(avery.page, complaint.reference, seed.account('morgan'));
  });
  await test.step('And Morgan accepts it and starts work, changing its visible status to In Progress', async () => {
    await morgan.page.bringToFront();
    await openComplaint(morgan.page, complaint);
    await submitAction(morgan.page, await openAction(morgan.page, 'Accept'), 'Accept', complaint.reference, 'accept');
    beforeStart = forComplaint(await seed.inbox(ellis), complaint.reference);
    await submitAction(morgan.page, await openAction(morgan.page, 'Start work'), 'Start work', complaint.reference, 'start');
    await expectStatus(morgan.page, complaint.title, 'In Progress');
  });
  await test.step('Then Ellis receives the submission and resident-facing status notifications for the new complaint', async () => {
    await ellis.page.bringToFront();
    const inbox = await openInbox(ellis.page);
    ellisNotices = forComplaint(inbox, complaint.reference);
    expect(ellisNotices.filter((notice) => notice.kind === submitted)).toHaveLength(1);
    expect(ellisNotices.filter((notice) => notice.kind === statusChanged &&
      beforeStart.every(({ id }) => id !== notice.id))).toHaveLength(1);
    expect(ellisNotices.filter((notice) => notice.kind === assigned)).toHaveLength(0);
    await expectInboxButtons(ellis.page, inbox, submitted, statusChanged);
  });
  await test.step('And Morgan receives the assignment notification for that complaint', async () => {
    await morgan.page.bringToFront();
    const inbox = await openInbox(morgan.page);
    morganNotices = forComplaint(inbox, complaint.reference);
    expect(morganNotices.map((notice) => notice.kind)).toEqual([assigned]);
    await expectInboxButtons(morgan.page, inbox, assigned);
  });
  await test.step('And Avery, Robin, and Casey receive none of those notifications', async () => {
    const recipients = [avery, await seed.signIn(await sessionPage(), 'robin'), await seed.signIn(await sessionPage(), 'casey')];
    for (const { page: recipient } of recipients) {
      await recipient.bringToFront();
      const inbox = await openInbox(recipient);
      expect(forComplaint(inbox, complaint.reference).filter(({ kind }) => [submitted, assigned, statusChanged].includes(kind))).toEqual([]);
      await expectInboxButtons(recipient, inbox, submitted, assigned, statusChanged);
    }
  });
  await test.step("And the notifications remain in the recipients' inboxes after the application restarts and they sign in again", async () => {
    await restartBackend(request);
    for (const [name, original, kinds] of [
      ['ellis', ellisNotices, [submitted, statusChanged]], ['morgan', morganNotices, [assigned]],
    ] as const) {
      const recipient = await sessionPage();
      await recipient.bringToFront();
      await seed.signIn(recipient, name);
      const inbox = await openInbox(recipient);
      expect(forComplaint(inbox, complaint.reference)).toEqual(original);
      await expectInboxButtons(recipient, inbox, ...kinds);
    }
  });
});

test('Opening a notification by keyboard updates its read state', tags, async ({ page, request }) => {
  let seed: AlertsSeed;
  let tap: Complaint;
  let original: Inbox;
  let unread: Notice;
  let alreadyRead: Notice;
  let readReceipt: number;
  const unreadItem = () => inboxPanel(page).getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'Your complaint status changed.', exact: true }),
  });
  const badge = () => inboxLink(page).getByText(/^\d+ unread$/, { exact: true });

  await test.step('Given Ellis has one read notification and one unread notification for the Laundry tap complaint', async () => {
    seed = await loadAlerts('FAC-002', request);
    tap = seed.complaint('Laundry tap');
    const ellis = await seed.signIn(page, 'ellis');
    original = await seed.inbox(ellis);
    const seeded = seed.notices(tap.reference, 'ellis');
    expect(seeded).toHaveLength(2);
    const items = forComplaint(original, tap.reference);
    expect(items).toHaveLength(2);
    expect(items).toEqual(expect.arrayContaining(seeded.map((notice) => expect.objectContaining({ id: notice.id, read_at: notice.read_at }))));
    expect(original.unread_count).toBe(1);
    unread = items.find(({ read_at }) => read_at === null)!;
    alreadyRead = items.find(({ read_at }) => read_at !== null)!;
    expect(unread.kind).toBe(statusChanged);
    expect(alreadyRead.kind).toBe(submitted);
  });
  await test.step('When Ellis opens Notifications and activates the unread notification using only the keyboard', async () => {
    await expect(inboxLink(page)).toHaveAccessibleName(`Notifications ${original.unread_count} unread`);
    await keyboardReach(page, inboxLink(page));
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/notifications');
    await expect(unreadItem().getByText('Unread', { exact: true })).toBeVisible();
    const button = noticeButton(page, unread.kind);
    await keyboardReach(page, button);
    const marked = responseFor(page, `${inboxPath}/${unread.id}/read`, 'PATCH');
    await page.keyboard.press('Enter');
    const response = await marked;
    expect(response.status(), await response.text()).toBe(200);
    const receipt: Notice = await response.json();
    expect(receipt).toMatchObject({ id: unread.id, read_at: expect.any(Number) });
    readReceipt = receipt.read_at!;
  });
  await test.step('Then the Laundry tap complaint opens', async () => {
    await expect(page).toHaveURL(`/complaints/${tap.reference}`);
    await expect(page.getByRole('heading', { name: tap.title, exact: true })).toBeVisible();
  });
  await test.step('And the unread count decreases by one and the change is announced without relying on color', async () => {
    await expect(inboxLink(page)).toHaveAccessibleName(`Notifications ${original.unread_count - 1} unread`);
    await expect(badge()).toHaveText(`${original.unread_count - 1} unread`);
    await expect(badge()).toHaveAttribute('aria-live', /^(polite|assertive)$/);
    await expect(badge()).toHaveAttribute('aria-atomic', 'true');
  });
  await test.step('And reopening the inbox after reload shows the item as read with no further decrease', async () => {
    await page.reload();
    await expect(inboxLink(page)).toHaveAccessibleName(`Notifications ${original.unread_count - 1} unread`);
    const inbox = await openInbox(page);
    await expect(noticeButton(page, unread.kind)).toBeVisible();
    await expect(unreadItem().getByText('Unread', { exact: true })).toHaveCount(0);
    expect(inbox.unread_count).toBe(original.unread_count - 1);
    expect(forComplaint(inbox, tap.reference)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: unread.id, read_at: readReceipt }),
      expect.objectContaining({ id: alreadyRead.id, read_at: alreadyRead.read_at }),
    ]));
  });
});

test('A saved notification link does not preserve access after reassignment', tags, async ({ page, request, sessionPage }) => {
  let seed: AlertsSeed;
  let tap: Complaint;
  let morgan: Session;
  let saved: Notice;
  let originalCount: number;
  let refused: Response;
  let raw: APIResponse;
  let refreshed: Inbox;

  await test.step('Given Morgan has saved the complaint link from the Laundry tap assignment notification', async () => {
    seed = await loadAlerts('FAC-002', request);
    tap = seed.complaint('Laundry tap');
    morgan = await seed.signIn(page, 'morgan');
    const inbox = await openInbox(page);
    const seeded = seed.notices(tap.reference, 'morgan').find(({ kind }) => kind === assigned);
    expect(seeded).toBeDefined();
    saved = inbox.items.find((notice) => notice.id === seeded?.id)!;
    expect(saved).toMatchObject({ href: `/complaints/${tap.reference}`, read_at: null, kind: assigned });
    await expect(noticeButton(page, assigned)).toBeVisible();
    originalCount = inbox.unread_count;
    expect(originalCount).toBeGreaterThan(0);
  });
  await test.step('When Avery reassigns the complaint from Morgan to Casey', async () => {
    const admin = await sessionPage();
    await admin.bringToFront();
    await seed.signIn(admin, 'avery');
    await openComplaint(admin, tap);
    await changeAssignment(admin, tap.reference, seed.account('casey'), true);
  });
  await test.step('And Morgan follows the old link and refreshes the inbox', async () => {
    await page.bringToFront();
    const detail = responseFor(page, detailPath(tap.reference));
    await page.goto(saved.href);
    refused = await detail;
    await expect(page.getByRole('alert')).toContainText('Could not open this complaint.');
    raw = await request.get(`${alertsApiURL}${detailPath(tap.reference)}`, { headers: bearer(morgan) });
    refreshed = await openInbox(page);
  });
  await test.step('Then the complaint detail request is refused without returning complaint data', async () => {
    expect(refused.status()).toBe(404);
    expect(await refused.json()).toEqual({ detail: 'Resource not found.' });
    expect(await json(raw, 404)).toEqual({ detail: 'Resource not found.' });
  });
  await test.step('And Morgan no longer sees that assignment notification or counts it as unread', async () => {
    expect(refreshed.items.some(({ id }) => id === saved.id)).toBe(false);
    expect(forComplaint(refreshed, tap.reference)).toEqual([]);
    expect(refreshed.unread_count).toBe(originalCount - 1);
    await expect(noticeButton(page, assigned)).toHaveCount(0);
    await expect(inboxLink(page)).toHaveAccessibleName(`Notifications ${originalCount - 1} unread`);
  });
});
