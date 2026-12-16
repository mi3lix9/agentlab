// What a companion's owner chose for its notices, rules and instructions, kept in its config.db: checked as the
// companion checks them, written by the hub alone, and a folder with none reads as the defaults without making one.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import {
  Refused,
  RoutingRulesRepository,
  RoutingRulesService,
  type RoutingRulesApi,
} from '#backend/src/features/routing-rules/index.ts';

const base = mkdtempSync(join(tmpdir(), 'routing-rules-'));
const APPS = ['slack', 'telegram'];
let dir = '';
let rules: RoutingRulesApi;
let counter = 0;

beforeEach(() => {
  dir = join(base, `scout-${counter++}`);
  mkdirSync(dir);
  rules = Effect.runSync(
    Effect.service(RoutingRulesService).pipe(
      Effect.provide(RoutingRulesService.layer.pipe(Layer.provide(RoutingRulesRepository.layer))),
    ),
  );
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const refusal = async (work: Effect.Effect<unknown, Refused>): Promise<string> => {
  const error = await Effect.runPromise(Effect.flip(work));
  expect(error).toBeInstanceOf(Refused);
  return error.message;
};

const review = { match: { work: ['review'], came_in_on: 'slack' }, action: { do: 'notify', to: 'telegram' } };

describe('the notices', () => {
  test('read as where the work started until the owner chooses, and reading makes no config.db', () => {
    expect(new Set(Object.values(rules.routing(dir, APPS).notices))).toEqual(new Set(['origin']));
    expect(existsSync(join(dir, 'config.db'))).toBe(false);
  });

  test('go where the owner sends them, and a place the companion is not on is refused', async () => {
    await Effect.runPromise(rules.setNotice(dir, APPS, 'Scout', 'approval', 'telegram', 'local'));
    expect(rules.routing(dir, APPS).notices['approval']).toBe('telegram');
    expect(await refusal(rules.setNotice(dir, APPS, 'Scout', 'approval', 'whatsapp', 'local'))).toBe(
      'Scout is not on that app.',
    );
    expect(await refusal(rules.setNotice(dir, APPS, 'Scout', 'digest', 'home', 'local'))).toBe(
      'That is not a kind of notice.',
    );
    expect(rules.routing(dir, ['slack']).notices['approval']).toBe('origin'); // telegram taken off: back to origin
  });
});

describe('the rules', () => {
  test('are added in order, replaced by their id, moved and deleted', async () => {
    const first = await Effect.runPromise(rules.saveRule(dir, APPS, { ...review, note: 'Reviews' }, 'local'));
    const second = await Effect.runPromise(
      rules.saveRule(dir, APPS, { match: {}, action: { do: 'approval' } }, 'local'),
    );
    expect(rules.routing(dir, APPS).rules.map((r) => r.id)).toEqual([first, second]);
    await Effect.runPromise(rules.saveRule(dir, APPS, { ...review, id: first, enabled: false }, 'local'));
    expect(rules.routing(dir, APPS).rules.map((r) => [r.id, r.enabled])).toEqual([
      [first, false],
      [second, true],
    ]);
    await Effect.runPromise(rules.moveRule(dir, second, -1));
    expect(rules.routing(dir, APPS).rules.map((r) => r.id)).toEqual([second, first]);
    expect(await refusal(rules.moveRule(dir, 'gone', 1))).toBe('That rule is gone.');
    await Effect.runPromise(rules.deleteRule(dir, second));
    expect(rules.routing(dir, APPS).rules.map((r) => [r.id, r.position])).toEqual([[first, 0]]);
  });

  test('are refused as the companion would leave them out', async () => {
    expect(
      await refusal(
        rules.saveRule(dir, APPS, { match: { came_in_on: 'whatsapp' }, action: { do: 'approval' } }, 'local'),
      ),
    ).toContain('does not run');
    expect(await refusal(rules.saveRule(dir, APPS, { match: {}, action: { do: 'shout' } }, 'local'))).toContain(
      'then must be',
    );
    expect(rules.routing(dir, APPS).rules).toEqual([]);
  });
});

describe('the instructions and features', () => {
  test("are the companion's and each app's, and too long a text is refused", async () => {
    expect(rules.instructions(dir, APPS)).toEqual({ companion: '', slack: '', telegram: '' });
    await Effect.runPromise(rules.setInstructions(dir, APPS, 'Scout', 'companion', ' Be brief. ', 'local'));
    await Effect.runPromise(rules.setInstructions(dir, APPS, 'Scout', 'telegram', 'Answer in German.', 'local'));
    expect(rules.instructions(dir, APPS)).toEqual({ companion: 'Be brief.', slack: '', telegram: 'Answer in German.' });
    expect(await refusal(rules.setInstructions(dir, APPS, 'Scout', 'whatsapp', 'x', 'local'))).toContain(
      'not on that app',
    );
    expect(await refusal(rules.setInstructions(dir, APPS, 'Scout', 'slack', 'x'.repeat(4001), 'local'))).toContain(
      '4000',
    );
  });

  test("an older config.db's feature values are read as they were stored, then dropped after a copy", () => {
    expect(rules.legacyFeatures(dir)).toBeNull(); // no config.db: nothing to hand over
    const old = new Database(join(dir, 'config.db'), { create: true });
    old.run('create table channel_features (app text, feature text, value json, by text, updated real)');
    old.run(
      `insert into channel_features values ('slack', 'errands', 'false', 'a@b.c', 1), ('slack', 'team_groups', '"Team"', '', 1),
        ('telegram', 'topics', null, '', 1)`,
    );
    old.close();
    expect(rules.legacyFeatures(dir)).toEqual([
      { app: 'slack', feature: 'errands', value: false, by: 'a@b.c' },
      { app: 'slack', feature: 'team_groups', value: 'Team', by: '' },
      { app: 'telegram', feature: 'topics', value: null, by: '' },
    ]);
    rules.dropLegacyFeatures(dir);
    expect(rules.legacyFeatures(dir)).toBeNull();
    const kept = new Database(join(dir, '.pre-channels-features', 'config.db'), { readonly: true });
    expect(kept.query('select count(*) as n from channel_features').get()).toEqual({ n: 3 });
    kept.close();
    rules.dropLegacyFeatures(dir); // dropped already: nothing happens
  });
});
