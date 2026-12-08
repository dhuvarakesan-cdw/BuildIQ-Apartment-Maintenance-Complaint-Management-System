import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { e2eRoot, projectRoot, tmpRoot } from './paths';

export interface CommandResult {
  code: number | string;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[], cwd = projectRoot, env = process.env) {
  return new Promise<CommandResult>((resolve) => {
    execFile(command, args, { cwd, env, timeout: 175000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? error.signal ?? 1 : 0, stdout, stderr });
    });
  });
}

export function requireSuccess(result: CommandResult, description: string) {
  expect(result.code, `${description}\n${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

export async function makeRunDir(label: string) {
  await mkdir(tmpRoot, { recursive: true });
  return mkdtemp(join(tmpRoot, `${label}-`));
}

export function storageEnvironment(root: string, interval?: number) {
  return {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    APP_DATABASE_PATH: join(root, 'db', 'maintenance.sqlite3'),
    APP_ATTACHMENT_ROOT: join(root, 'attachments'),
    APP_OPENAPI_ENABLED: 'false',
    APP_API_BIND_HOST: '127.0.0.1',
    ...(interval === undefined ? {} : { APP_SCHEDULER_INTERVAL_SECONDS: String(interval) }),
  };
}

export async function backendPython() {
  const python = join(tmpRoot, 'backend-venv', 'bin', 'python');
  const dependencies = ['alembic', 'aiosqlite', 'fastapi', 'pydantic_settings', 'sqlalchemy', 'uvicorn'];
  const probe = ['-c', `import ${dependencies.join(', ')}`];
  if ((await run(python, probe, e2eRoot)).code !== 0) {
    if ((await run('python3', probe, e2eRoot)).code === 0) return 'python3';
    requireSuccess(await run('python3', ['-m', 'venv', join(tmpRoot, 'backend-venv')]), 'Create backend virtual environment');
    requireSuccess(await run(python, ['-m', 'pip', 'install', '--no-cache-dir', '-r', 'backend/requirements.txt']), 'Install backend dependencies');
  }
  return python;
}

export function start(command: string, args: string[], cwd: string, env = process.env) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let stopped = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => {
    stopped = true;
    resolve();
  }));
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  child.on('error', (error) => { output += String(error); });
  return {
    output: () => output,
    stopped: () => stopped,
    async stop() {
      if (child.pid && !stopped) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await closed;
    },
  };
}

export function portOpen(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const finish = (available: boolean) => { socket.destroy(); resolve(available); };
    socket.setTimeout(1000);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

export async function waitForPort(server: ReturnType<typeof start>, port: number) {
  await expect.poll(async () => {
    if (server.stopped()) throw new Error(`Server exited before listening on ${port}:\n${server.output()}`);
    return portOpen(port);
  }, { timeout: 20000 }).toBe(true);
}
