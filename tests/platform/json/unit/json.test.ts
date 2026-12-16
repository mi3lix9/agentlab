import { expect, test } from 'bun:test';
import { fingerprint, stableJson } from '#packages/platform/src/utils/json.ts';

test('a fingerprint is the same for equal values and differs for a changed one, in the space of a number', () => {
  const task = { b: 1, a: { d: [{ y: 1, x: 2 }], c: null } };
  expect(fingerprint(task)).toBe(fingerprint({ a: { c: null, d: [{ x: 2, y: 1 }] }, b: 1 }));
  expect(fingerprint(task)).not.toBe(fingerprint({ ...task, b: 2 }));
  expect(fingerprint(null)).toBe(fingerprint(null));
  expect(typeof fingerprint(task)).toBe('bigint');
});

test('equal values give equal text whatever the order of their keys', () => {
  expect(stableJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: null } })).toBe(
    stableJson({ a: { c: null, d: [{ x: 2, y: 1 }] }, b: 1 }),
  );
  expect(stableJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
});
