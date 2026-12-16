// The hub's secrets: files under <data>/secrets and each companion's folder, changed in place with the old value kept as
// a version, and a name outside those folders refused.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import { Effect, Layer } from 'effect';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretsService, type SecretStore } from '#backend/src/features/secrets/index.ts';
import { secretStoreOf } from '#backend/src/entry/hub.ts';
import { Refusal } from '#backend/src/core/answer.ts';
import { HubBase } from '#backend/src/core/base.ts';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const dirs: string[] = [];
const COMPANION = exampleCluster().companions[0]?.name ?? '';

function store(): { secrets: SecretStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'secrets-'));
  dirs.push(root);
  mkdirSync(join(root, 'companions', COMPANION), { recursive: true });
  const opened = openDatabase('', MIGRATIONS.hub);
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const base = { db: opened.db, now: Date.now, cluster: exampleCluster, log: quiet };
  const layer = SecretsService.layer({
    root,
    map: { 'api.key': { label: 'API key', apply: [{ restart: 'hub' }] } },
    extra: { folder: '', map: '', label: '' },
  }).pipe(Layer.provide(Layer.succeed(HubBase, base)));
  opened.close(); // the secrets never touch the database
  return { secrets: secretStoreOf(Effect.runSync(Effect.service(SecretsService).pipe(Effect.provide(layer)))), root };
}

let s: SecretStore;
let root: string;
beforeEach(() => {
  ({ secrets: s, root } = store());
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('secrets', () => {
  test('a new secret is private from the start, and a change keeps the old value as a version', () => {
    expect(s.save('api.key', 'one', true)).toBe(true);
    expect(statSync(join(root, 'api.key')).mode & 0o777).toBe(0o600);
    expect(s.save('api.key', 'one')).toBe(false); // nothing changed
    expect(s.save('api.key', 'two')).toBe(true);
    expect(s.value('api.key')).toBe('two');
    const [kept] = s.versions('api.key');
    expect(kept).toBeDefined();
    expect(s.restore('api.key', kept ?? '')).toBe(true);
    expect(s.value('api.key')).toBe('one');
  });

  test('a secret is listed with what the map says about it, and a deleted one leaves a copy', () => {
    s.save('api.key', 'one', true);
    s.save(`companions/${COMPANION}/token`, 'x', true);
    const rows = s.all();
    expect(rows.find((r) => r.name === 'api.key')).toMatchObject({ label: 'API key', known: true });
    expect(rows.find((r) => r.name === `companions/${COMPANION}/token`)?.known).toBe(false);
    s.delete('api.key');
    expect(() => readFileSync(join(root, 'api.key'))).toThrow();
    expect(s.versions('api.key')).toHaveLength(1);
  });

  test('a name outside the secret folders, or one that exists or is missing, is refused', () => {
    expect(() => s.path('../escape')).toThrow(Refusal);
    expect(() => s.path('companions/nobody/token')).toThrow(Refusal);
    expect(() => s.save('api.key', 'x')).toThrow('does not exist');
    s.save('api.key', 'x', true);
    expect(() => s.save('api.key', 'y', true)).toThrow('already exists');
    expect(() => s.save('data.json', '{', true)).toThrow(Refusal);
  });
});
