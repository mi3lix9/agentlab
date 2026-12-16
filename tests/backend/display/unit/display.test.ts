// What the page shows, kept in hub.db by id: a setting is one row, a key outside the vocabulary is refused, and the old
// files' keys become the new ones when they are imported.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { displayKey } from '#backend/src/features/overview/index.ts';
import { testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe('display service', () => {
  test('a setting is kept by its key and changed in place', () => {
    expect(t.hub.display.load()).toEqual({ presenting: false, items: {} });
    Effect.runSync(t.hub.display.setMode(t.hub.cluster(), 'page.secrets', 'hide'));
    Effect.runSync(t.hub.display.setMode(t.hub.cluster(), 'page.secrets', 'show'));
    expect(t.hub.display.load().items['page.secrets']).toBe('show');
  });

  test('presenting is kept apart from the settings', () => {
    t.hub.display.setPresenting(true);
    expect(t.hub.display.load()).toEqual({ presenting: true, items: {} });
    t.hub.display.setPresenting(false);
    expect(t.hub.display.load().presenting).toBe(false);
  });

  test('a key or a mode outside the vocabulary is refused', () => {
    const cluster = t.hub.cluster();
    expect(Effect.runSync(Effect.flip(t.hub.display.setMode(cluster, 'page.nothing', 'hide'))).message).toBe(
      'Unknown setting.',
    );
    expect(Effect.runSync(Effect.flip(t.hub.display.setMode(cluster, 'page.secrets', 'sideways'))).message).toBe(
      'Unknown setting.',
    );
    expect(t.hub.display.load().items).toEqual({});
  });
});

describe('display keys of the old file', () => {
  test('an agent or companion is keyed by id, the page parts keep their keys', () => {
    expect(displayKey('profile.sara')).toBe('agent:sara');
    expect(displayKey('companion.leafy')).toBe('companion:leafy');
    expect(displayKey('companion.ask')).toBe('companion.ask'); // a part of the companion's page, not a companion
    expect(displayKey('page.secrets')).toBe('page.secrets');
    expect(displayKey('overview.needs')).toBe('overview.needs');
    expect(displayKey('nonsense')).toBeUndefined();
  });
});
