// The files' storage on disk: an upload kept with its details and found again only by a well-formed id, the Linear cache
// keeping the newest files within its cap and never an upload's bytes, and a deleted board's files going.
import { afterAll, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';
import { FilesConfig, FilesRepository, type Cached, type Upload } from '#backend/src/features/files/index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

const opened = openDatabase('', MIGRATIONS.docket);
const temps: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'docket-files-repo-'));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  opened.close();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function run<A>(dir: string, cacheMax: number, use: (repo: FilesRepository['Service']) => Effect.Effect<A>): A {
  const layer = FilesRepository.layer.pipe(
    Layer.provide(Layer.mergeAll(Database.layer(opened.db), FilesConfig.layer(dir, cacheMax))),
  );
  return Effect.runSync(Effect.flatMap(Effect.service(FilesRepository), use).pipe(Effect.provide(layer)));
}

const upload = (board: string): Upload => ({
  board,
  type: 'image/png',
  name: 'shot.png',
  size: PNG.length,
  at: 1,
  by: 'sara@example.com',
  linear: '',
});

const cached = (n: number, board = '', uploadId = ''): Cached => ({
  url: `https://uploads.linear.app/org-1/c/${n}.png`,
  type: 'image/png',
  name: `${n}.png`,
  size: PNG.length,
  at: n,
  board,
  upload: uploadId,
});

describe('uploads', () => {
  test('kept private with their details, and found again by a well-formed id only', () => {
    const dir = temp();
    run(dir, 1000, (repo) => repo.saveUpload(ID, upload('eng'), PNG));
    const found = run(dir, 1000, (repo) => repo.upload(ID));
    expect(found?.meta).toEqual(upload('eng'));
    expect([...(found?.bytes ?? [])]).toEqual([...PNG]);
    expect(statSync(join(dir, ID)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, `${ID}.json`)).mode & 0o777).toBe(0o600);
    expect(run(dir, 1000, (repo) => repo.upload('../../etc'))).toBeUndefined();
    expect(run(dir, 1000, (repo) => repo.upload('0'.repeat(32)))).toBeUndefined();
  });
});

describe('the Linear cache', () => {
  test('keeps the newest files within its cap, and an upload’s bytes are never evicted', () => {
    const dir = temp();
    const cap = PNG.length * 2;
    run(dir, cap, (repo) => repo.saveUpload(ID, upload('eng'), PNG));
    run(dir, cap, (repo) => repo.saveCached(cached(0, 'eng', ID)));
    for (const n of [1, 2, 3]) run(dir, cap, (repo) => repo.saveCached(cached(n), PNG));
    const kept = [0, 1, 2, 3].map((n) => run(dir, cap, (repo) => repo.cached(cached(n).url)) !== undefined);
    expect(kept).toEqual([true, false, true, true]);
    const bytesOf = (n: number) =>
      run(dir, cap, (repo) =>
        Effect.flatMap(repo.cached(cached(n).url), (m) => (m ? repo.cachedBytes(m) : Effect.succeed(undefined))),
      );
    expect([...(bytesOf(3) ?? [])]).toEqual([...PNG]);
    expect([...(bytesOf(0) ?? [])]).toEqual([...PNG]); // the upload's own
  });
});

describe('a deleted board’s files', () => {
  test('its uploads and the Linear copies it fetched go, and nobody else’s', () => {
    const dir = temp();
    run(dir, 1000, (repo) => repo.saveUpload(ID, upload('eng'), PNG));
    run(dir, 1000, (repo) => repo.saveUpload(OTHER, upload('ops'), PNG));
    run(dir, 1000, (repo) => repo.saveCached(cached(1, 'eng', ID)));
    run(dir, 1000, (repo) => repo.saveCached(cached(2, 'ops', OTHER)));
    run(dir, 1000, (repo) => repo.saveCached(cached(3), PNG)); // fetched from Linear, for no board in particular
    expect(run(dir, 1000, (repo) => repo.forgetBoard('eng'))).toBe(2);
    expect(readdirSync(dir).sort()).toEqual([OTHER, `${OTHER}.json`, 'linear']);
    expect(readdirSync(join(dir, 'linear'))).toHaveLength(3); // the 'ops' pointer's details, the fetched copy and its details
    expect(run(dir, 1000, (repo) => repo.forgetBoard('nothing'))).toBe(0);
  });
});
