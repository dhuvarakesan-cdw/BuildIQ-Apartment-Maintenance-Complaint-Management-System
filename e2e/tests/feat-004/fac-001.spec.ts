import type { APIResponse, Page } from '@playwright/test';
import {
  alertsUse, bearer, detailPath, expect, json, loadAlerts, messagesPath, responseFor, test, thread,
} from '../../support/alerts';
import type { AlertsSeed, Complaint, Session } from '../../support/alerts';
import { alertsApiURL } from '../../support/paths';
import { keyboardReach, openComplaint } from '../../support/workflow';

test.use(alertsUse);
const tags = { tag: ['@FEAT-004', '@FAC-001'] };
const complaintTitle = 'Laundry tap';

const messageItems = (page: Page) => thread(page).getByRole('listitem');

async function expectOriginal(page: Page, seed: AlertsSeed, tap: Complaint) {
  const messages = seed.messages(tap.reference);
  await expect(messageItems(page)).toHaveCount(messages.length);
  for (const message of messages) {
    await expect(thread(page).getByText(message.text, { exact: true })).toHaveCount(1);
  }
}

test('Authorized participants share one complaint conversation', tags, async ({ page, request, sessionPage }) => {
  test.setTimeout(90000);
  let seed: AlertsSeed;
  let tap: Complaint;
  let participants: Session[];
  let sent: { text: string; sender: { name: string }; created_at: number };
  const text = 'The laundry room is available for a visit this afternoon.';

  await test.step('Given Ellis owns the Laundry tap complaint and Morgan is its current assignee', async () => {
    seed = await loadAlerts('FAC-001', request);
    tap = seed.complaint(complaintTitle);
    expect(tap.subject_id).toBe(seed.account('ellis').id);
    expect(seed.assignments(tap.reference).find((row) => !row.ended_at)?.staff_id).toBe(seed.account('morgan').id);
  });
  await test.step('And Ellis, Morgan, and administrator Avery have the conversation open in separate sessions', async () => {
    participants = [await seed.signIn(page, 'ellis'), await seed.signIn(await sessionPage(), 'morgan'),
      await seed.signIn(await sessionPage(), 'avery')];
    for (const participant of participants) {
      await participant.page.bringToFront();
      await openComplaint(participant.page, tap);
      await expectOriginal(participant.page, seed, tap);
    }
  });
  await test.step('When Ellis uses the keyboard to reach the labeled message field and send a new message', async () => {
    await page.bringToFront();
    const field = thread(page).getByRole('textbox', { name: 'Message', exact: true });
    await keyboardReach(page, field);
    await page.keyboard.insertText(text);
    const send = thread(page).getByRole('button', { name: 'Send message', exact: true });
    await keyboardReach(page, send);
    const posted = responseFor(page, messagesPath(tap.reference), 'POST');
    await page.keyboard.press('Enter');
    const response = await posted;
    expect(response.status(), await response.text()).toBe(201);
    sent = await response.json();
  });
  await test.step('Then each participant sees the same new message once, with Ellis as sender and the same sent time', async () => {
    expect(sent).toMatchObject({ text, sender: { name: seed.account('ellis').name }, created_at: expect.any(Number) });
    const timestamp = new Date(sent.created_at * 1000).toISOString();
    let visibleTime: string | null | undefined;
    for (const participant of participants) {
      await participant.page.bringToFront();
      const item = messageItems(participant.page).filter({ has: participant.page.getByText(text, { exact: true }) });
      await expect(item).toHaveCount(1, { timeout: 40000 });
      await expect(item.getByText(text, { exact: true })).toBeVisible();
      await expect(item.getByText(seed.account('ellis').name, { exact: true })).toBeVisible();
      const time = item.getByRole('time');
      await expect(time).toHaveAttribute('datetime', timestamp);
      await expect(time).toBeVisible();
      await expect(time).toHaveText(/\S/);
      visibleTime ??= await time.textContent();
      expect(await time.textContent()).toBe(visibleTime);
    }
  });
});

test('A rejected message does not appear in the conversation', tags, async ({ page, request, sessionPage }) => {
  let seed: AlertsSeed;
  let tap: Complaint;
  let morgan: Session;
  const text = 'Please check the fixture before noon.';

  await test.step('Given Ellis and Morgan have the Laundry tap conversation open with the seeded messages', async () => {
    seed = await loadAlerts('FAC-001', request);
    tap = seed.complaint(complaintTitle);
    await seed.signIn(page, 'ellis');
    morgan = await seed.signIn(await sessionPage(), 'morgan');
    for (const participant of [page, morgan.page]) {
      await participant.bringToFront();
      await openComplaint(participant, tap);
      await expectOriginal(participant, seed, tap);
    }
  });
  await test.step('When Ellis sends a message while the test service is set to reject the next post before saving it', async () => {
    await page.bringToFront();
    const path = messagesPath(tap.reference);
    const isThread = (url: URL) => url.pathname === path;
    await page.route(isThread, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({ status: 422, json: { detail: [{ loc: ['body', 'text'], msg: 'Invalid value.', type: 'value_error' }] } });
    });
    const rejected = responseFor(page, path, 'POST');
    await thread(page).getByRole('textbox', { name: 'Message', exact: true }).fill(text);
    await thread(page).getByRole('button', { name: 'Send message', exact: true }).click();
    expect((await rejected).status()).toBe(422);
    await page.unroute(isThread);
  });
  await test.step('Then Ellis is told that the message was not sent through an accessible error announcement', async () => {
    const alert = thread(page).getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('The message was rejected.');
    await expect(messageItems(page).filter({ has: page.getByText(text, { exact: true }) })).toHaveCount(0);
  });
  await test.step('And the conversation still contains only the original messages for both participants after reload', async () => {
    for (const participant of [page, morgan.page]) {
      await participant.bringToFront();
      await participant.reload();
      await expectOriginal(participant, seed, tap);
    }
  });
});

test('People outside the complaint cannot read or write its conversation', tags, async ({ page, request, sessionPage }) => {
  let seed: AlertsSeed;
  let tap: Complaint;
  const responses: APIResponse[] = [];

  await test.step("Given Robin does not own the Laundry tap complaint and Casey's former assignment has ended", async () => {
    seed = await loadAlerts('FAC-001', request);
    tap = seed.complaint(complaintTitle);
    expect(tap.subject_id).not.toBe(seed.account('robin').id);
    expect(seed.assignments(tap.reference).find((row) => row.staff_id === seed.account('casey').id)?.ended_at).toEqual(expect.any(Number));
  });
  await test.step('When each requests the message list and submits a new message directly through the API', async () => {
    const url = `${alertsApiURL}${messagesPath(tap.reference)}`;
    for (const name of ['robin', 'casey']) {
      const headers = bearer({ token: await seed.token(name) });
      responses.push(await request.get(url, { headers }));
      responses.push(await request.post(url, { headers, data: { text: 'This message should not be saved.' } }));
    }
  });
  await test.step('Then the API returns not found for each request without revealing the conversation', async () => {
    expect(responses).toHaveLength(4);
    for (const response of responses) expect(await json(response, 404)).toEqual({ detail: 'Resource not found.' });
  });
  await test.step('And authorized participants still see only the original messages', async () => {
    for (const [name, participant] of [['ellis', page], ['morgan', await sessionPage()], ['avery', await sessionPage()]] as const) {
      const session = await seed.signIn(participant, name);
      await participant.bringToFront();
      expect(await json(await seed.read(session, detailPath(tap.reference)))).toMatchObject({ reference: tap.reference });
      await openComplaint(participant, tap);
      await expectOriginal(participant, seed, tap);
    }
  });
});
