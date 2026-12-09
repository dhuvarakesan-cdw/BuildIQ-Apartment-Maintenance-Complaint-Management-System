import { chmod, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect } from '@playwright/test';
import { projectRoot } from './paths';
import { requireSuccess, run, type CommandResult } from './process';

export type Event = {
  event: string;
  outcome: string;
  timestamp: string;
  duration_ms: number;
  correlation_id: string;
  status?: number;
  job_id?: number;
  previous_success_age_seconds?: number | null;
  overdue_lag_seconds?: number | null;
  response_lag_seconds?: number | null;
};

export function events(log: string): Event[] {
  return log.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

export function expectSafeTelemetry(records: Event[], forbidden: string[]) {
  expect(records.length).toBeGreaterThan(0);
  for (const record of records) {
    const keys = ['event', 'outcome', 'timestamp', 'duration_ms', 'correlation_id'];
    if (record.event === 'request') {
      keys.push('status');
      expect(record.status).toBe(200);
    }
    if (record.event === 'scheduler_job') {
      keys.push('job_id');
      expect(record.job_id).toBe(1);
      const durations = [
        'previous_success_age_seconds', 'overdue_lag_seconds', 'response_lag_seconds',
      ] as const;
      for (const duration of durations) {
        keys.push(duration);
        if (record[duration] !== null) {
          expect(typeof record[duration]).toBe('number');
          expect(record[duration]).toBeGreaterThanOrEqual(0);
        }
      }
    }
    expect(Object.keys(record).sort()).toEqual(keys.sort());
    expect(record.event).toMatch(/^(verify|restore|api_schema_preflight|api_startup|request|scheduler_tick|scheduler_job)$/);
    expect(record.outcome).toMatch(/^(ok|error)$/);
    expect(Number.isFinite(Date.parse(record.timestamp))).toBe(true);
    expect(typeof record.duration_ms).toBe('number');
    expect(record.duration_ms).toBeGreaterThanOrEqual(0);
    expect(record.correlation_id).toMatch(/^[a-f0-9]{32}$/);
  }
  const rootEvents = records.filter(({ event }) => event !== 'scheduler_job');
  expect(new Set(rootEvents.map((event) => event.correlation_id)).size).toBe(rootEvents.length);
  for (const value of forbidden) expect(JSON.stringify(records)).not.toContain(value);
}

export function successfulTicks(log: string) {
  return events(log).filter(({ event, outcome }) => event === 'scheduler_tick' && outcome === 'ok');
}

type ContainerState = { Id: string; RestartCount: number; State: { Running: boolean; StartedAt: string; ExitCode: number } };

function requireDeploymentPrerequisite(result: CommandResult, requirement: string) {
  if (result.code === 0) return;
  const details = result.stderr.trim() || result.stdout.trim() || String(result.code);
  throw new Error(`Test deployment unavailable: ${requirement}. Run this scenario on a Docker-enabled Linux runner with access to a local Docker daemon. (${details})`);
}

export async function composeDeployment(root: string, release: string, interval: number) {
  const name = basename(root).toLowerCase();
  const environment = { ...process.env, COMPOSE_PROJECT_NAME: name, APP_STORAGE_ROOT: root,
    APP_RELEASE: release, APP_WEB_PORT: '4182', APP_SCHEDULER_INTERVAL_SECONDS: String(interval) };
  const docker = (args: string[]) => run('docker', args, projectRoot, environment);
  const compose = (args: string[]) => docker(['compose', '--project-name', name, '--file', 'compose.yaml', ...args]);
  const command = async (...args: string[]) => requireSuccess(await compose(args), `docker compose ${args.join(' ')}`);
  let needsCleanup = false;
  const container = async (service: string): Promise<ContainerState> => {
    const id = await command('ps', '--all', '--quiet', service);
    const inspection = requireSuccess(await docker(['inspect', id]), `Inspect ${service}`);
    return JSON.parse(inspection)[0];
  };
  const health = async () => Number(await command('exec', '-T', 'api', 'python', '-c', [
    'import http.client',
    'connection = http.client.HTTPConnection("127.0.0.1", 8000, timeout=2)',
    'connection.request("GET", "/api/health")',
    'print(connection.getresponse().status)',
  ].join('; ')));

  return {
    container,
    health,
    async start() {
      requireDeploymentPrerequisite(await docker(['compose', 'version']), 'Docker CLI with Compose v2 is required');
      requireDeploymentPrerequisite(await docker(['info', '--format', '{{.ServerVersion}}']), 'the Docker daemon is not accessible');
      await mkdir(join(root, 'db'), { mode: 0o700 });
      await mkdir(join(root, 'attachments'), { mode: 0o700 });
      await chmod(root, 0o700);
      needsCleanup = true;
      await command('build', 'api');
      const image = `${name}-backend:${release}`;
      requireSuccess(await docker(['run', '--rm', '--network', 'none', '--user', '0:0', '--entrypoint', 'chown',
        '--volume', `${root}:/state`, image, '10001:10001', '/state/db', '/state/attachments']), 'Prepare isolated application bind mounts');
      await command('up', '-d', '--no-build', 'scheduler');
    },
    async crashWorker() {
      const worker = await container('scheduler');
      const signalWorker = [
        'import os, signal',
        'from pathlib import Path',
        'for pid in Path("/proc/1/task/1/children").read_text().split():',
        '    args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\\0")',
        '    if args[1:3] == [b"-m", b"api.scheduler"]:',
        '        os.kill(int(pid), signal.SIGKILL)',
        '        break',
        'else:',
        '    raise RuntimeError("Scheduler process not found")',
      ].join('\n');
      requireSuccess(await docker(['exec', '--detach', worker.Id, 'python', '-c', signalWorker]), 'Trigger an unexpected scheduler process exit');
    },
    async ticks() {
      return successfulTicks(await command('logs', '--no-color', '--no-log-prefix', 'scheduler'));
    },
    async stop() {
      if (needsCleanup) await compose(['down', '--volumes', '--remove-orphans', '--rmi', 'all']);
    },
  };
}
