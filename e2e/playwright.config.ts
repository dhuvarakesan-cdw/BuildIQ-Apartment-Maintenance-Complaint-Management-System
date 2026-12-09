import { defineConfig, devices } from '@playwright/test';
import { intakeApiURL, intakeURL, workflowApiURL, workflowURL, workspaceURL } from './support/paths';

export default defineConfig({
  testDir: './tests',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: workspaceURL,
    headless: true,
    trace: 'on',
    screenshot: 'on',
    video: 'on',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [{
    command: 'bash ../e2e/support/frontend-deps.sh && npm run dev -- --config ../e2e/support/compact.vite.mts --host 127.0.0.1 --port 4173 --strictPort',
    cwd: '../frontend',
    url: workspaceURL,
    reuseExistingServer: false,
    timeout: 180000,
  }, {
    command: 'bash support/accounts-backend.sh',
    cwd: '.',
    url: 'http://127.0.0.1:4181/api/health',
    reuseExistingServer: false,
    timeout: 180000,
  }, {
    command: 'bash support/accounts-backend.sh intake',
    cwd: '.',
    url: `${intakeApiURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180000,
  }, {
    command: 'bash ../e2e/support/frontend-deps.sh && npm run dev -- --config ../e2e/support/compact.vite.mts --host 127.0.0.1 --port 4174 --strictPort',
    cwd: '../frontend',
    env: { PLAYWRIGHT_INTAKE_PROXY_TARGET: intakeApiURL },
    url: intakeURL,
    reuseExistingServer: false,
    timeout: 180000,
  }, {
    command: 'bash support/workflow-backend.sh',
    cwd: '.',
    url: `${workflowApiURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180000,
  }, {
    command: 'bash ../e2e/support/frontend-deps.sh && npm run dev -- --config ../e2e/support/compact.vite.mts --host 127.0.0.1 --port 4175 --strictPort',
    cwd: '../frontend',
    env: { PLAYWRIGHT_WORKFLOW_PROXY_TARGET: workflowApiURL },
    url: workflowURL,
    reuseExistingServer: false,
    timeout: 180000,
  }],
});
