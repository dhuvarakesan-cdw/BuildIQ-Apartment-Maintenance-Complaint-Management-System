import type { Page, Response } from '@playwright/test';
import {
  acceptSignIn, clockInstant, expect, expectDenied, fixtureLink, linkRejected, linkToken, neutralRecovery,
  password, recoveryForm, redeemDirect, scenarioSeed, signIn, submitLink, test, type ClockState, type RelayMessage,
} from '../../support/accounts';

const fac = 'FAC-003';
const tags = { tag: ['@FEAT-001', `@${fac}`] };
const seed = scenarioSeed(fac);
const robin = seed.account('accounts-resident-robin');
const deadlineSeconds = 3.5;
const preDeadlineOffset = 1 / 1024;

type ClockDriver = {
  armClock(): Promise<ClockState>;
  clock(): Promise<ClockState>;
  advance(time: number): Promise<ClockState>;
};

async function timedRequest(page: Page, harness: ClockDriver, email: string, keyboard = false) {
  const clockAtStart = await harness.armClock();
  const pending = await recoveryForm(page, email, keyboard);
  const completed = pending.response.then((response) => ({ response, receivedAt: performance.now() }));
  await expect.poll(async () => {
    const clock = await harness.clock();
    return clock.waiting || clock.completed_at !== null;
  }).toBe(true);
  const workFinished = await harness.clock();
  await harness.advance(deadlineSeconds - preDeadlineOffset);
  const beforeDeadline = await harness.clock();
  const deadlineReleasedAt = performance.now();
  await harness.advance(preDeadlineOffset);
  const result = await completed;
  return { ...result, startedAt: pending.started, deadlineReleasedAt, clockAtStart,
    workFinished, beforeDeadline, afterDeadline: await harness.clock() };
}

type TimedRequest = Awaited<ReturnType<typeof timedRequest>>;

function expectPendingBeforeDeadline(result: TimedRequest) {
  const start = result.clockAtStart.now;
  expect(result.workFinished).toMatchObject({ started_at: start, waiting: true, completed_at: null });
  expect(result.beforeDeadline).toMatchObject({ now: start + deadlineSeconds - preDeadlineOffset,
    waiting: true, completed_at: null });
}

function expectCompletionAtDeadline(result: TimedRequest) {
  const deadline = result.clockAtStart.now + deadlineSeconds;
  expect(result.afterDeadline).toMatchObject({ now: deadline, wake_at: deadline, completed_at: deadline, waiting: false });
  expect(result.receivedAt - result.startedAt).toBeGreaterThanOrEqual(result.deadlineReleasedAt - result.startedAt);
}

async function expectAccepted(response: Response) {
  expect(response.status()).toBe(202);
  expect(await response.json()).toEqual({ status: 'accepted' });
}

async function expectNeutralStatus(page: Page) {
  await expect(page.getByRole('status').filter({ hasText: neutralRecovery })).toHaveText(neutralRecovery);
}

test('Keep recovery responses neutral for known and unknown accounts', tags, async ({ page, harness }) => {
  const unknown = seed.recovery('unknown-recovery-address');
  let knownResult: TimedRequest;
  let unknownResult: TimedRequest;

  await test.step('Given the approved test relay is accepting recovery messages', async () => {
    await harness.seed(fac);
    expect(await harness.relay('accept')).toEqual({ declines: false });
  });
  await test.step('And recovery uses a controlled server clock with a deadline 3.5 seconds after each request starts, including the 3-second relay timeout', async () => {
    expect(await harness.armClock()).toMatchObject({ now: 0, waiting: false });
  });
  await test.step("When a visitor opens Forgot password and requests a reset for Robin Vale's known address using the keyboard", async () => {
    knownResult = await timedRequest(page, harness, robin.email, true);
  });
  await test.step('Then the confirmation is announced as a status update without confirming that the account exists', async () => {
    await expectNeutralStatus(page);
  });
  await test.step('When the visitor repeats the request for an unregistered test address', async () => {
    unknownResult = await timedRequest(page, harness, unknown.email, true);
  });
  await test.step('Then the same confirmation is announced', async () => {
    await expectNeutralStatus(page);
  });
  await test.step('And both recovery API responses have the same accepted status and body', async () => {
    await expectAccepted(knownResult.response);
    await expectAccepted(unknownResult.response);
  });
  await test.step('And neither API response completes before its deadline, even after account lookup and any relay handoff have finished', async () => {
    expectPendingBeforeDeadline(knownResult);
    expectPendingBeforeDeadline(unknownResult);
  });
  await test.step('And both API responses complete when the clock reaches their respective deadlines', async () => {
    expectCompletionAtDeadline(knownResult);
    expectCompletionAtDeadline(unknownResult);
  });
  await test.step('And only the known eligible account results in a relay submission', async () => {
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ recipient: robin.email, template: 'password_reset' });
    expect(new URL(messages[0].link).pathname).toBe('/reset-password');
    linkToken(messages[0].link);
  });
});

test('Report a failed recovery handoff without disclosing sensitive details', tags, async ({ page, request, harness }) => {
  let established: string;
  let recovery: TimedRequest;
  let message: RelayMessage;
  let reset: Awaited<ReturnType<typeof redeemDirect>>;
  const attempted = password();

  await test.step('Given the approved test relay is configured to decline the recovery handoff for Robin Vale', async () => {
    established = (await harness.seed(fac))[robin.id];
    expect(await harness.relay('decline')).toEqual({ declines: true });
  });
  await test.step('And recovery uses a controlled server clock with a deadline 3.5 seconds after the request starts, including the 3-second relay timeout', async () => {
    expect(await harness.armClock()).toMatchObject({ now: 0, waiting: false });
  });
  await test.step('When Robin requests a password reset', async () => {
    recovery = await timedRequest(page, harness, robin.email);
  });
  await test.step('Then the browser and recovery API give the same neutral acknowledgement as an accepted handoff', async () => {
    await expectNeutralStatus(page);
    await expectAccepted(recovery.response);
  });
  await test.step('And the API response does not complete before its deadline, even after the relay refusal has been processed', async () => {
    expectPendingBeforeDeadline(recovery);
  });
  await test.step('And the API response completes when the clock reaches the deadline', async () => {
    expectCompletionAtDeadline(recovery);
  });
  await test.step('And the operational log reports the relay failure without the recipient address, reset link, credentials, or relay response details', async () => {
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    [message] = messages;
    expect(message).toMatchObject({ recipient: robin.email, template: 'password_reset' });
    const logs = await harness.logs();
    expect(logs.messages.join('\n')).toMatch(/relay did not accept the submission/i);
    for (const secret of [robin.email, message.link, linkToken(message.link), established, attempted,
      logs.relay_details, logs.relay_credential]) {
      expect(logs.messages.join('\n')).not.toContain(secret);
    }
  });
  await test.step('When Robin tries the link captured by the test relay during the failed handoff', async () => {
    reset = await redeemDirect(request, '/reset-password', linkToken(message.link), attempted);
  });
  await test.step("Then the reset API returns an unauthorized response and Robin's existing password still works", async () => {
    expect(reset.status()).toBe(401);
    expect(await acceptSignIn(page, robin.email, established, 'resident')).toBeTruthy();
  });
});

test('Reject expired and consumed resets and accept a fresh reset once', tags, async ({ page, request, harness, visitor }) => {
  const expired = seed.link('expired-reset');
  const consumed = seed.link('consumed-reset');
  const newPassword = password();
  const invalidPassword = password();
  const oldAttempts: { response: Response; page: Page }[] = [];
  let established: string;
  let fresh: RelayMessage;
  let reset: Awaited<ReturnType<typeof redeemDirect>>;

  await test.step('Given Robin Vale has an expired reset link and a previously used reset link at the fixed test time', async () => {
    established = (await harness.seed(fac))[robin.id];
    expect(expired.account_id).toBe(robin.id);
    expect(seed.expiry(robin, 'password_reset')).toBeLessThan(clockInstant);
    expect(seed.audit(consumed.audit_id!)).toMatchObject({ actor_id: robin.id, action: 'account.password_reset' });
    expect(await harness.relay('accept')).toEqual({ declines: false });
  });
  await test.step('When Robin tries each old link to set a new password', async () => {
    for (const link of [expired, consumed]) {
      const resetPage = await visitor();
      oldAttempts.push({ page: resetPage, response: await submitLink(resetPage, fixtureLink('/reset-password', link), invalidPassword) });
    }
  });
  await test.step('Then neither link changes the password and the reset screen announces that the link cannot be used', async () => {
    for (const attempt of oldAttempts) {
      expect(attempt.response.status()).toBe(401);
      await expect(attempt.page.getByRole('alert')).toHaveText(linkRejected);
    }
    expect(await acceptSignIn(await visitor(), robin.email, established, 'resident')).toBeTruthy();
    await expectDenied(page, await signIn(page, robin.email, invalidPassword));
  });
  await test.step('When Robin requests a new reset and sets a new password with the fresh relayed link before it expires', async () => {
    const recovery = await recoveryForm(page, robin.email);
    await expectAccepted(await recovery.response);
    const messages = await harness.messages();
    expect(messages).toHaveLength(1);
    [fresh] = messages;
    expect(fresh).toMatchObject({ recipient: robin.email, template: 'password_reset' });
    expect(new URL(fresh.link).pathname).toBe('/reset-password');
    expect((await submitLink(page, fresh.link, newPassword)).status()).toBe(204);
  });
  await test.step('Then Robin can sign in with the new password but not the old password', async () => {
    await expectDenied(page, await signIn(page, robin.email, established));
    expect(await acceptSignIn(await visitor(), robin.email, newPassword, 'resident')).toBeTruthy();
  });
  await test.step('When Robin submits the fresh link again with a different password', async () => {
    reset = await redeemDirect(request, '/reset-password', linkToken(fresh.link), password());
  });
  await test.step('Then the reset API returns an unauthorized response and the newly set password still works', async () => {
    expect(reset.status()).toBe(401);
    expect(await acceptSignIn(page, robin.email, newPassword, 'resident')).toBeTruthy();
  });
});
