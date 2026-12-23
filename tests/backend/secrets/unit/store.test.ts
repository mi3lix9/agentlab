// The hub's secrets: files under <data>/secrets and each companion's folder, changed in place with the old value kept as
// a version, a deleted one's versions removed with it, and a name outside those folders refused.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import { Effect, Layer } from 'effect';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretsService, type SecretStore } from '#backend/src/features/secrets/index.ts';
import { secretStoreOf } from '#backend/src/entry/hub.ts';
import { Refusal } from '#backend/src/core/answer.ts';
import { HubBase } from '#backend/src/core/base.ts';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const dirs: string[] = [];
const COMPANION = exampleCluster().companions[0]?.name ?? '';

function store(stage: (root: string) => void = () => undefined): { secrets: SecretStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'secrets-'));
  dirs.push(root);
  mkdirSync(join(root, 'companions', COMPANION), { recursive: true });
  stage(root);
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

  test('a secret is listed with what the map says about it, and a deleted one is gone', () => {
    s.save('api.key', 'one', true);
    s.save(`companions/${COMPANION}/token`, 'x', true);
    const rows = s.all();
    expect(rows.find((r) => r.name === 'api.key')).toMatchObject({ label: 'API key', known: true });
    expect(rows.find((r) => r.name === `companions/${COMPANION}/token`)?.known).toBe(false);
    s.delete('api.key');
    expect(() => readFileSync(join(root, 'api.key'))).toThrow();
    expect(s.all().map((r) => r.name)).not.toContain('api.key');
  });

  test("a deleted secret's versions go with it and no copy of its value stays under .versions", () => {
    const old = 'o'.repeat(12);
    const token = `companions/${COMPANION}/token`;
    s.save('api.key', old, true);
    s.save('api.key', 'n'.repeat(12));
    s.save(token, 'a', true);
    s.save(token, 'b');
    expect(s.versions('api.key')).toHaveLength(1);
    s.delete('api.key');
    expect(s.versions('api.key')).toEqual([]);
    expect(existsSync(join(root, '.versions', 'api.key'))).toBe(false);
    expect(s.versions(token)).toHaveLength(1); // another secret's history stays
    expect(() => s.restore('api.key', 'any')).toThrow(Refusal);
    s.save('api.key', 'again', true); // the name is free to use again, with an empty history
    expect(s.versions('api.key')).toEqual([]);
  });

  test('copies an older hub kept of deleted secrets are removed on start, those of existing secrets stay', () => {
    const stamp = '20260101-000000';
    const token = `companions/${COMPANION}/token`;
    const staged = (r: string): void => {
      writeFileSync(join(r, 'api.key'), 'now', { mode: 0o600 });
      for (const name of ['api.key', 'gone.key', token, `companions/${COMPANION}/gone`]) {
        mkdirSync(join(r, '.versions', name), { recursive: true });
        writeFileSync(join(r, '.versions', name, stamp), 'old');
      }
      writeFileSync(join(r, token), 'now', { mode: 0o600 });
    };
    const opened = store(staged);
    expect(opened.secrets.versions('gone.key')).toEqual([]);
    expect(opened.secrets.versions(`companions/${COMPANION}/gone`)).toEqual([]);
    expect(existsSync(join(opened.root, '.versions', 'gone.key'))).toBe(false);
    expect(opened.secrets.versions('api.key')).toEqual([stamp]);
    expect(opened.secrets.versions(token)).toEqual([stamp]);
    expect(opened.secrets.restore('api.key', stamp)).toBe(true);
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
