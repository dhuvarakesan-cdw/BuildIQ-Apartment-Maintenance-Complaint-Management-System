import { expect, test, type APIResponse } from '@playwright/test';
import { join } from 'node:path';
import { foundationSeed } from '../../support/foundation-seed';
import { projectRoot } from '../../support/paths';
import { backendPython, makeRunDir, portOpen, requireSuccess, run, start, storageEnvironment, waitForPort } from '../../support/process';

test('Start and check each application independently', { tag: ['@FEAT-000', '@FAC-001'] }, async ({ page, playwright }) => {
  test.setTimeout(360000);
  const frontend = join(projectRoot, 'frontend');
  const frontendPort = 4174;
  const apiPort = 8000;
  const api = `http://127.0.0.1:${apiPort}`;
  const storage = await makeRunDir('standalone');
  const client = await playwright.request.newContext({ baseURL: api });
  let frontendProcess: ReturnType<typeof start> | undefined;
  let apiProcess: ReturnType<typeof start> | undefined;
  let response: APIResponse;

  try {
    await test.step('Given the API and scheduler are stopped', async () => {
      expect(foundationSeed('FAC-001').databases).toEqual([]);
      expect(await portOpen(apiPort)).toBe(false);
      expect(await portOpen(frontendPort)).toBe(false);
    });

    await test.step('When an operator starts the frontend with its npm dev script from the frontend directory', async () => {
      requireSuccess(await run('bash', ['../e2e/support/frontend-deps.sh'], frontend), 'Install frontend dependencies when missing');
      frontendProcess = start('npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(frontendPort), '--strictPort'], frontend);
      await waitForPort(frontendProcess, frontendPort);
      await page.goto(`http://127.0.0.1:${frontendPort}/`);
    });

    await test.step('Then the public workspace opens in a signed-out state without showing maintenance records', async () => {
      await expect(page.getByRole('heading', { name: 'Maintenance workspace', level: 1 })).toBeVisible();
      await expect(page.getByRole('status')).toHaveText('Signed out');
      await expect(page.getByRole('row')).toHaveCount(0);
      expect(await portOpen(apiPort)).toBe(false);
    });

    await test.step('When the operator stops the frontend and starts the FastAPI application backend.api.main:app on its own', async () => {
      await frontendProcess!.stop();
      expect(await portOpen(frontendPort)).toBe(false);
      const python = await backendPython();
      apiProcess = start(python, ['-m', 'uvicorn', 'backend.api.main:app', '--host', '127.0.0.1', '--port', String(apiPort)], projectRoot, storageEnvironment(storage));
      await waitForPort(apiProcess, apiPort);
    });

    await test.step('And makes an unauthenticated GET request to /api/health', async () => {
      response = await client.get('/api/health', { maxRedirects: 0 });
    });

    await test.step('Then the response is HTTP 200 with only an ok status in the JSON body', async () => {
      expect(response.status()).toBe(200);
      expect(response.headers()['content-type']).toMatch(/^application\/json\b/i);
      expect(await response.json()).toEqual({ status: 'ok' });
    });

    await test.step('And the response exposes no credentials, resident data, or private storage details', async () => {
      const headers = response.headers();
      const payload = `${JSON.stringify(headers)}\n${await response.text()}`;
      expect(headers).not.toHaveProperty('set-cookie');
      expect(headers).not.toHaveProperty('authorization');
      expect(payload).not.toContain(storage);
      expect(payload).not.toMatch(/maintenance\.sqlite3|attachment_root|database_path|resident[_ -]?(id|email|name)|\bBearer\s+\S+/i);
    });
  } finally {
    await Promise.all([frontendProcess?.stop(), apiProcess?.stop(), client.dispose()]);
  }
});
