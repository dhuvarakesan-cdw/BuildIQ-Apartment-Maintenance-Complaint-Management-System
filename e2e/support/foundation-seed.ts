import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { e2eRoot } from './paths';

type RecordData = { id: string; path: string; contents: string; encoding: string; size_bytes: number };
type RecoverySet = {
  id: string;
  manifest_path: string;
  database_id: string;
  file_ids: string[];
  drill_clock: { newest_recovered_data_at: string; simulated_loss_at: string; service_ready_at: string };
  manifest: { release: string; schema: string; sha256: Record<string, string> };
};

const seed = JSON.parse(readFileSync(join(e2eRoot, 'fixtures/feat-000-foundation.seed.json'), 'utf8')) as {
  scenarios: Record<string, string[]>;
  scheduler: { interval_seconds: number };
  recovery_sets: RecoverySet[];
  database_snapshots: RecordData[];
  files: (RecordData & { file_key: string })[];
};

export function foundationSeed(facId: string) {
  const ids = seed.scenarios[facId];
  return {
    sets: seed.recovery_sets.filter((record) => ids.includes(record.id)),
    databases: seed.database_snapshots.filter((record) => ids.includes(record.id)),
    files: seed.files.filter((record) => ids.includes(record.id)),
    interval: seed.scheduler.interval_seconds,
  };
}

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export async function fingerprint(root: string, directory = root): Promise<Record<string, string>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const inventory: Record<string, string> = {};
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const mode = (await stat(path)).mode & 0o777;
    inventory[relative(root, path)] = `${mode.toString(8)}:${entry.isDirectory() ? 'directory' : sha256(await readFile(path))}`;
    if (entry.isDirectory()) Object.assign(inventory, await fingerprint(root, path));
  }
  return inventory;
}

export async function stageRecovery(root: string) {
  const records = foundationSeed('FAC-003');
  const [set] = records.sets;
  const database = records.databases.find((record) => record.id === set.database_id)!;
  const files = set.file_ids.map((id) => records.files.find((record) => record.id === id)!);
  const directories = new Set([root]);
  await mkdir(root, { mode: 0o700 });
  for (const record of [database, ...files]) {
    const bytes = record.encoding === 'gzip+base64'
      ? gunzipSync(Buffer.from(record.contents, 'base64')) : Buffer.from(record.contents, 'utf8');
    expect(bytes.length).toBe(record.size_bytes);
    expect(sha256(bytes)).toBe(set.manifest.sha256[record.path]);
    const path = join(root, record.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    for (let directory = dirname(path); directory !== root; directory = dirname(directory)) {
      directories.add(directory);
    }
    await writeFile(path, bytes, { mode: 0o400 });
  }
  await writeFile(join(root, set.manifest_path), JSON.stringify(set.manifest), { mode: 0o400 });
  for (const directory of directories) await chmod(directory, 0o500);
  return { set, database, files, before: await fingerprint(root), root };
}
