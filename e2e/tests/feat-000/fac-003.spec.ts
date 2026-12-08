import { expect, test } from '@playwright/test';
import { chmod, readdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fingerprint, foundationSeed, sha256, stageRecovery } from '../../support/foundation-seed';
import { composeDeployment, events, expectSafeTelemetry, successfulTicks, type Event } from '../../support/operations';
import { projectRoot } from '../../support/paths';
import { backendPython, makeRunDir, portOpen, requireSuccess, run, start, storageEnvironment, waitForPort, type CommandResult } from '../../support/process';

const tags = { tag: ['@FEAT-000', '@FAC-003'] };
const backend = join(projectRoot, 'backend');
const { sets: [recovery], interval } = foundationSeed('FAC-003');
const operations = (python: string, ...args: string[]) => run(python, ['-m', 'api.operations', ...args], backend, { ...process.env, PYTHONDONTWRITEBYTECODE: '1' });
const log = (result: CommandResult) => [result.stdout, result.stderr].join('\n');

test('Keep the independently supervised worker running without request traffic', tags, async () => {
  test.setTimeout(360000);
  const root = await makeRunDir('supervision');
  const deployment = await composeDeployment(root, recovery.manifest.release, interval);
  let api: Awaited<ReturnType<typeof deployment.container>>;
  let worker: Awaited<ReturnType<typeof deployment.container>>;
  let baseline: Event[];
  let consecutive: Event[];
  let observationStart: number;
  let beforeCrash: Set<string>;

  try {
    await test.step('Given the migration has completed and the API and scheduler are healthy on a test deployment', async () => {
      await deployment.start();
      const migration = await deployment.container('migrate');
      expect(migration.State.Running).toBe(false);
      expect(migration.State.ExitCode).toBe(0);
      expect(await deployment.health()).toBe(200);
      api = await deployment.container('api');
      worker = await deployment.container('scheduler');
      expect(worker.State.Running).toBe(true);
      await expect.poll(async () => {
        const uptimeMs = Date.now() - Date.parse(worker.State.StartedAt);
        return uptimeMs >= 10000 && (await deployment.ticks()).length >= 2;
      }, { timeout: 20000 }).toBe(true);
      expect((await deployment.container('scheduler')).State.StartedAt).toBe(worker.State.StartedAt);
    });

    await test.step('And the scheduler has a configured test tick interval', async () => {
      expect(interval).toBeGreaterThan(0);
      baseline = await deployment.ticks();
    });

    await test.step('When no user requests are sent during consecutive scheduler intervals', async () => {
      observationStart = performance.now();
      const observedAfter = Date.now();
      const priorIds = new Set(baseline.map((tick) => tick.correlation_id));
      await expect.poll(async () => {
        const ticks = await deployment.ticks();
        consecutive = ticks.filter((tick) => Date.parse(tick.timestamp) >= observedAfter && !priorIds.has(tick.correlation_id));
        return consecutive.length;
      }, { timeout: interval * 3000 + 12000 }).toBeGreaterThanOrEqual(3);
    });

    await test.step('Then the scheduler emits successful ticks without relying on HTTP request traffic', async () => {
      const [first, second, third] = consecutive;
      expect([first, second, third].map((tick) => tick.outcome)).toEqual(['ok', 'ok', 'ok']);
      expect(Date.parse(second.timestamp) - Date.parse(first.timestamp)).toBeGreaterThanOrEqual(interval * 1000 - 100);
      expect(Date.parse(third.timestamp) - Date.parse(second.timestamp)).toBeGreaterThanOrEqual(interval * 1000 - 100);
      expect(performance.now() - observationStart).toBeGreaterThanOrEqual(interval * 2000 - 400);
    });

    await test.step('When the scheduler process exits unexpectedly', async () => {
      beforeCrash = new Set((await deployment.ticks()).map((tick) => tick.correlation_id));
      await deployment.crashWorker();
    });

    await test.step('Then the supervisor starts a replacement worker and successful ticks resume', async () => {
      await expect.poll(async () => {
        const current = await deployment.container('scheduler');
        return current.State.Running && current.RestartCount > worker.RestartCount;
      }, { timeout: 30000 }).toBe(true);
      const replacement = await deployment.container('scheduler');
      expect(replacement.State.Running).toBe(true);
      expect(replacement.State.StartedAt).not.toBe(worker.State.StartedAt);
      await expect.poll(async () => (await deployment.ticks()).filter((tick) =>
        !beforeCrash.has(tick.correlation_id) && Date.parse(tick.timestamp) >= Date.parse(replacement.State.StartedAt)).length,
      { timeout: 15000 }).toBeGreaterThanOrEqual(3);
    });

    await test.step('And the API still returns HTTP 200 from GET /api/health without restarting', async () => {
      expect(await deployment.health()).toBe(200);
      const current = await deployment.container('api');
      expect(current.Id).toBe(api.Id);
      expect(current.State.StartedAt).toBe(api.State.StartedAt);
      expect(current.RestartCount).toBe(api.RestartCount);
    });
  } finally {
    await deployment.stop();
  }
});

test('Restore a verified database and its referenced file to replacement storage', tags, async ({ playwright }, testInfo) => {
  test.setTimeout(360000);
  const root = await makeRunDir('restore');
  const replacement = join(root, 'replacement');
  const secret = 'foundation-test-only-secret';
  const suppliedId = 'caller-supplied-correlation-sentinel';
  const port = 8000;
  const client = await playwright.request.newContext({ baseURL: `http://127.0.0.1:${port}` });
  const env = storageEnvironment(replacement, interval);
  let staged: Awaited<ReturnType<typeof stageRecovery>>;
  let python: string;
  let verified: CommandResult;
  let restored: CommandResult;
  let api: ReturnType<typeof start> | undefined;
  let worker: ReturnType<typeof start> | undefined;
  let responseId: string;
  let loss: string;
  let report: { loss: string; ready: string; recoveredDataAgeMs: number; timeToUsableServiceMs: number };

  try {
    await test.step('Given a test operator retrieves the synthetic recovery set into private read-only staging', async () => {
      staged = await stageRecovery(join(root, 'staging'));
    });

    await test.step('And the matching release, isolated replacement storage, and fixed drill clock are available', async () => {
      python = await backendPython();
      expect(await portOpen(port)).toBe(false);
      expect(await readdir(root)).not.toContain('replacement');
      expect(staged.set.manifest.release).toBeTruthy();
      expect(Object.values(staged.set.drill_clock).every((time) => Number.isFinite(Date.parse(time)))).toBe(true);
    });

    await test.step('When the operator records the simulated loss time, verifies the database and file inventory, and restores the set', async () => {
      loss = staged.set.drill_clock.simulated_loss_at;
      const release = staged.set.manifest.release;
      verified = await operations(python, 'verify', '--release', release, staged.root);
      requireSuccess(verified, 'Verify the approved recovery set');
      restored = await operations(python, 'restore', '--release', release, staged.root, replacement);
    });

    await test.step('Then both the database and its referenced file are published together in the new storage root', async () => {
      requireSuccess(restored, 'Restore into isolated replacement storage');
      for (const [published, archived] of [[`db/${staged.database.path}`, staged.database.path], ...staged.files.map((file) => [file.path, file.path])]) {
        expect(sha256(await readFile(join(replacement, published)))).toBe(staged.set.manifest.sha256[archived]);
      }
    });

    await test.step('And the restored database has the expected schema revision and points to the file with the verified checksum', async () => {
      const metadata = await run(python, ['-c', [
        'import json, sqlite3, sys',
        'from pathlib import Path',
        'database = sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + "?mode=ro&immutable=1", uri=True)',
        'print(json.dumps({"revisions": database.execute("SELECT version_num FROM alembic_version").fetchall(), "keys": database.execute("SELECT file_key FROM attachment ORDER BY file_key").fetchall()}))',
      ].join('; '), env.APP_DATABASE_PATH]);
      expect(JSON.parse(requireSuccess(metadata, 'Read the restored SQLite metadata'))).toEqual({
        revisions: [[staged.set.manifest.schema]], keys: staged.files.map(({ file_key }) => [file_key]).sort(),
      });
      for (const file of staged.files) {
        expect(sha256(await readFile(join(env.APP_ATTACHMENT_ROOT, file.file_key)))).toBe(staged.set.manifest.sha256[file.path]);
      }
    });

    await test.step('And the source set is unchanged', async () => {
      expect(await fingerprint(staged.root)).toEqual(staged.before);
    });

    await test.step('When the replacement API passes its health check and the replacement worker resumes ticking', async () => {
      api = start(python, ['-m', 'api.operations', 'serve'], backend, env);
      await waitForPort(api, port);
      const response = await client.get('/api/health', { headers: { 'x-correlation-id': suppliedId, authorization: `Bearer ${secret}` } });
      expect(response.status()).toBe(200);
      responseId = response.headers()['x-correlation-id'];
      worker = start(python, ['-m', 'api.scheduler'], backend, env);
      await expect.poll(() => successfulTicks(worker!.output()).length, { timeout: 15000 }).toBeGreaterThanOrEqual(3);
    });

    await test.step('Then the operator records when service is ready and calculates recovered data age and time to usable service', async () => {
      const clock = staged.set.drill_clock;
      const ready = clock.service_ready_at;
      report = { loss, ready, recoveredDataAgeMs: Date.parse(loss) - Date.parse(clock.newest_recovered_data_at), timeToUsableServiceMs: Date.parse(ready) - Date.parse(loss) };
      expect(report.recoveredDataAgeMs).toBe(360000);
      expect(report.timeToUsableServiceMs).toBe(120000);
      await testInfo.attach('fixed-clock-recovery-timings', { body: JSON.stringify(report), contentType: 'application/json' });
    });

    await test.step('And no release approval is inferred without comparing the timings with agency-approved objectives', async () => {
      expect(Object.keys(report).sort()).toEqual(['loss', 'ready', 'recoveredDataAgeMs', 'timeToUsableServiceMs'].sort());
      const records = events([log(verified), log(restored), api!.output(), worker!.output()].join('\n'));
      expect(records.map(({ event }) => event)).not.toContain('release_approved');
    });

    await test.step('And operational telemetry contains only safe metadata such as event, outcome, duration, and generated correlation identifier', async () => {
      const records = events([log(verified), log(restored), api!.output(), worker!.output()].join('\n'));
      expectSafeTelemetry(records, [suppliedId]);
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'verify', outcome: 'ok' }),
        expect.objectContaining({ event: 'restore', outcome: 'ok' }),
        expect.objectContaining({ event: 'request', outcome: 'ok', status: 200, correlation_id: responseId }),
        expect.objectContaining({ event: 'scheduler_tick', outcome: 'ok' }),
      ]));
      expect(responseId).toMatch(/^[a-f0-9]{32}$/);
      expect(responseId).not.toBe(suppliedId);
    });

    await test.step('And operational telemetry excludes secrets, database rows, attachment keys and contents, and private storage paths', async () => {
      const rawLogs = [log(verified), log(restored), api!.output(), worker!.output()].join('\n');
      const forbidden = [secret, root, staged.database.path, staged.set.manifest.schema,
        ...staged.files.flatMap((file) => [file.file_key, file.contents.trim()])];
      expectSafeTelemetry(events(rawLogs), forbidden);
      for (const privateValue of forbidden) expect(rawLogs).not.toContain(privateValue);
    });
  } finally {
    await Promise.all([api?.stop(), worker?.stop(), client.dispose()]);
  }
});

test('Reject an incomplete recovery set without publishing partial storage', tags, async () => {
  test.setTimeout(360000);
  const root = await makeRunDir('incomplete');
  const destination = join(root, 'replacement');
  let original: Awaited<ReturnType<typeof stageRecovery>>;
  let incomplete: Awaited<ReturnType<typeof stageRecovery>>;
  let originals: string[];
  let verified: CommandResult;
  let restored: CommandResult;

  await test.step('Given a disposable copy of the synthetic recovery set is missing its referenced file', async () => {
    original = await stageRecovery(join(root, 'original'));
    incomplete = await stageRecovery(join(root, 'disposable'));
    const missingFile = join(incomplete.root, incomplete.files[0].path);
    await chmod(dirname(missingFile), 0o700);
    await unlink(missingFile);
    await chmod(dirname(missingFile), 0o500);
    originals = await readdir(root);
  });

  await test.step('When the operator attempts verification and restore using the matching release', async () => {
    const python = await backendPython();
    const release = original.set.manifest.release;
    requireSuccess(await operations(python, 'verify', '--release', release, original.root), 'Verify the unchanged control copy');
    verified = await operations(python, 'verify', '--release', release, incomplete.root);
    restored = await operations(python, 'restore', '--release', release, incomplete.root, destination);
  });

  await test.step('Then both operations fail and no replacement storage is published', async () => {
    expect(typeof verified.code).toBe('number');
    expect(typeof restored.code).toBe('number');
    expect(verified.code).not.toBe(0);
    expect(restored.code).not.toBe(0);
    expect((await readdir(root)).sort()).toEqual(originals.sort());
  });

  await test.step('And the original verified set remains unchanged', async () => {
    expect(await fingerprint(original.root)).toEqual(original.before);
  });

  await test.step('And operational telemetry reports failure without exposing secrets, file information, or private storage paths', async () => {
    const rawLogs = [log(verified), log(restored)].join('\n');
    const records = events(rawLogs);
    const privateValues = [root, original.database.path, ...original.files.flatMap((file) =>
      [file.path, file.file_key, file.contents.trim()])];
    expectSafeTelemetry(records, privateValues);
    expect(records.map(({ event, outcome }) => ({ event, outcome }))).toEqual([
      { event: 'verify', outcome: 'error' }, { event: 'restore', outcome: 'error' },
    ]);
    for (const value of privateValues) expect(rawLogs).not.toContain(value);
  });
});
