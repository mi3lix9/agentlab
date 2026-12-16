// A places setting (where vacation mode does not answer): direct messages and channel ids, each once; anything else is
// refused.
import { expect, test } from 'bun:test';
import { normalise } from '#packages/platform/src/companion/settings-rule.ts';

const field = { key: 'vacation_off', type: 'places', default: [] } as const;

test('direct messages and channel ids are kept once, in order', () => {
  expect(normalise(field, ['dms', 'C0123ABC', 'dms', 'G0456DEF', 'C0123ABC'])).toEqual([
    ['dms', 'C0123ABC', 'G0456DEF'],
    [],
  ]);
});

test('anything that is not a place is dropped and said', () => {
  const [places, refused] = normalise(field, ['dms', '#general', 'U0123ABC', 7]);
  expect(places).toEqual(['dms']);
  expect(refused).toHaveLength(3);
});

test('a value that is no list is no places', () => {
  expect(normalise(field, 'dms')).toEqual([[], ['Expected a list of places.']]);
});
