import type { Locator } from '@playwright/test';
import {
  complaintsFor, dashboardHeading, expect, expectedMetrics, expectDetail, expectMetrics, openDashboard, panel,
  recentLink, recentTable, resetDashboard, roleCopy, seed, tabTo, test, workspaceNav,
} from '../../support/dashboard';

const fac = 'FAC-004';
const complaint = complaintsFor(fac).find(({ title }) => title === 'Courtyard drain')!;
const accounts = seed.test_setup.empty_dashboard_accounts;

async function expectVisibleFocus(target: Locator) {
  await expect(target).toBeFocused();
  expect(await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return element.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  })).toBe(true);
}

async function expectWithinPage(target: Locator) {
  await expect(target).toBeVisible();
  expect(await target.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect();
    return left >= 0 && right <= document.documentElement.clientWidth;
  })).toBe(true);
}

test('Each workspace can be identified and navigated on a narrow screen', { tag: ['@FEAT-005', '@FAC-004'] }, async ({ signIn }) => {
  test.setTimeout(60_000);
  const sessions = await test.step('Given Avery, Ellis, and Morgan open their own dashboards on a screen 320 CSS pixels wide', async () => {
    const passwords = await resetDashboard(fac);
    const sessions = await Promise.all(accounts.map((id) => signIn(id, passwords, { width: 320, height: 720 })));
    await Promise.all(sessions.map(openDashboard));
    return sessions;
  });
  const recentRegion = (session: typeof sessions[number]) => {
    const name = roleCopy[session.account.role].recent;
    return panel(session.page, name).getByRole('region', { name });
  };
  await test.step('When each person navigates with Tab and Shift+Tab without using a pointer', async () => {
    for (const session of sessions) {
      const { page } = session;
      const region = recentRegion(session);
      await tabTo(page, region);
      await page.keyboard.press('Tab');
      await expect(recentLink(session, complaint)).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(region).toBeFocused();
      await page.keyboard.press('Tab');
    }
  });
  await test.step('Then the dashboard identifies the active workspace in text and the navigation announces the current page', async () => {
    for (const { page, account } of sessions) {
      await expect(page.getByRole('main').getByText(roleCopy[account.role].workspace, { exact: true })).toBeVisible();
      await expect(workspaceNav(page).getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
    }
  });
  await test.step('And their dashboard heading, totals, and recent complaint links remain readable without scrolling the whole page sideways', async () => {
    for (const session of sessions) {
      const { page, account } = session;
      await expectWithinPage(dashboardHeading(session));
      const terms = panel(page, 'At a glance').getByRole('term');
      await expect(terms).toHaveCount(Object.keys(expectedMetrics(session)).length);
      for (const term of await terms.all()) {
        await expectWithinPage(term);
        await expectWithinPage(term.locator('xpath=following-sibling::dd').getByText(/^\d+$/));
      }
      const link = recentLink(session, complaint);
      await expectWithinPage(link);
      await expect(link).toHaveAccessibleName(`${complaint.reference} ${complaint.title}`);
      await expect.poll(() => page.evaluate(() => ({
        width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, offset: scrollX,
      })), `${account.role} page dimensions`).toEqual({ width: 320, scrollWidth: 320, offset: 0 });
    }
  });
  await test.step('And focus is visible and moves in a logical order without becoming trapped in the recent complaints table', async () => {
    for (const session of sessions) {
      const { page } = session;
      const link = recentLink(session, complaint);
      const region = recentRegion(session);
      await expectVisibleFocus(link);
      await page.keyboard.press('Shift+Tab');
      await expectVisibleFocus(region);
      await page.keyboard.press('Tab');
      await expectVisibleFocus(link);
      await page.keyboard.press('Tab');
      await expect.poll(() => region.evaluate((element) => !element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Shift+Tab');
      await expectVisibleFocus(link);
    }
  });
  await test.step('When each person presses Enter on a recent complaint link', async () => {
    for (const session of sessions) await session.page.keyboard.press('Enter');
  });
  await test.step('Then the matching complaint detail opens in their workspace', async () => {
    const backLinks = { admin: 'Back to complaint queue', resident: 'Back to complaint history', staff: 'Back to my assignments' };
    for (const session of sessions) {
      await expectDetail(session, complaint);
      await expect(session.page.getByRole('link', { name: backLinks[session.account.role], exact: true })).toBeVisible();
    }
  });
});

const dashboardPath = '**/api/v1/dashboard';
const refreshError = 'Could not refresh the dashboard. Showing the last loaded snapshot.';

test('Each workspace distinguishes a slow load, no records, and a failed refresh', { tag: ['@FEAT-005', '@FAC-004'] }, async ({ signIn }) => {
  test.setTimeout(75_000);
  const sessions = await test.step('Given Avery, Ellis, and Morgan use fresh signed-in sessions with no complaints in the system', async () => {
    const passwords = await resetDashboard(fac, { empty: true });
    return Promise.all(accounts.map((id) => signIn(id, passwords)));
  });
  const states = sessions.map((session) => ({
    session, requested: false, fail: false,
    summary: panel(session.page, 'At a glance'),
    empty: panel(session.page, roleCopy[session.account.role].recent).getByRole('status'),
  }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const isDashboard = (url: string) => new URL(url).pathname === '/api/v1/dashboard';
  const expectZeros = async () => {
    for (const session of sessions) {
      await expectMetrics(session, Object.fromEntries(Object.keys(expectedMetrics(session)).map((key) => [key, 0])));
    }
  };

  try {
    await test.step('And the first dashboard response for each session is delayed', async () => {
      for (const state of states) {
        const { page } = state.session;
        await page.route(dashboardPath, async (route) => {
          state.requested = true;
          if (state.fail) {
            await route.fulfill({ status: 503, json: { detail: 'Temporary service failure' } });
          } else {
            await gate;
            await route.continue();
          }
        });
      }
    });
    await test.step('When each person opens their dashboard before the response is released', async () => {
      await Promise.all(sessions.map(openDashboard));
      await Promise.all(states.map((state) => expect.poll(() => state.requested).toBe(true)));
    });
    await test.step('Then loading is announced without presenting zero totals, an empty queue, or an error', async () => {
      for (const { session, summary, empty } of states) {
        await expect(summary.getByRole('status')).toHaveText('Loading dashboard…');
        await expect(summary.getByRole('term')).toHaveCount(0);
        await expect(empty).toHaveCount(0);
        await expect(recentTable(session)).toHaveCount(0);
        await expect(summary.getByRole('alert')).toHaveCount(0);
      }
    });
    await test.step('When the successful empty responses are released', async () => { release(); });
    await test.step('Then each workspace announces its no-records message and shows zero complaint totals', async () => {
      for (const { session, empty } of states) await expect(empty).toHaveText(roleCopy[session.account.role].empty);
      await expectZeros();
    });
    await test.step('When the next automatic refresh after 30 seconds encounters a temporary service failure in each workspace', async () => {
      await Promise.all(states.map(async (state) => {
        const { page, account } = state.session;
        const failure = page.waitForResponse((response) => isDashboard(response.url()) && response.status() === 503, { timeout: 40_000 });
        state.fail = true;
        await failure;
        const elapsed = () => page.evaluate(() => {
          const requests = performance.getEntriesByName(new URL('/api/v1/dashboard', location.href).href, 'resource') as PerformanceResourceTiming[];
          const failed = requests.find((request) => request.responseStatus === 503);
          const success = requests.filter((request) => request.responseStatus === 200 && (!failed || request.startTime < failed.startTime)).at(-1);
          return failed && success ? failed.startTime - success.responseEnd : null;
        });
        await expect.poll(elapsed, { message: `${account.role} refresh timing is available` }).not.toBeNull();
        expect(await elapsed(), `${account.role} automatic refresh interval`).toBeGreaterThanOrEqual(30_000);
      }));
    });
    await test.step('Then each workspace announces a refresh error distinct from the no-records message', async () => {
      for (const { summary, empty } of states) {
        await expect(summary.getByRole('alert')).toHaveText(refreshError);
        await expect(empty).toHaveCount(0);
      }
    });
    await test.step('And the last successful totals remain visible while Retry is available by keyboard', async () => {
      await expectZeros();
      for (const { session, summary } of states) await tabTo(session.page, summary.getByRole('button', { name: 'Retry', exact: true }));
    });
    await test.step('When each person retries successfully using the keyboard', async () => {
      await Promise.all(states.map(async (state) => {
        state.fail = false;
        const { page } = state.session;
        await Promise.all([
          page.waitForResponse((response) => isDashboard(response.url()) && response.ok()),
          page.keyboard.press('Enter'),
        ]);
      }));
    });
    await test.step('Then the refresh error clears and the no-records message returns', async () => {
      for (const { summary, empty, session } of states) {
        await expect(summary.getByRole('alert')).toHaveCount(0);
        await expect(empty).toHaveText(roleCopy[session.account.role].empty);
      }
      await expectZeros();
    });
  } finally {
    release();
  }
});
