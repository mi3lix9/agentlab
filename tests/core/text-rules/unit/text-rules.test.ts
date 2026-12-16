import { expect, test } from 'bun:test';
import { agentIdFromEmail } from '#packages/core/src/name-rules.ts';
import { SIZE, sizeOf } from '#packages/core/src/size-rules.ts';
import {
  capitalize,
  clip,
  errorText,
  escapeRegExp,
  plural,
  shortName,
  shortVersion,
} from '#packages/core/src/text-rules.ts';

test('a size reads the same everywhere: bytes from one parser, one pattern', () => {
  expect(sizeOf('96g')).toBe(96 * 2 ** 30);
  expect(sizeOf(' 512M ')).toBe(512 * 2 ** 20);
  expect(sizeOf('1.5t')).toBe(1.5 * 2 ** 40);
  expect(sizeOf(2048)).toBe(2048);
  expect(sizeOf('12gib')).toBeUndefined();
  expect(sizeOf(undefined)).toBeUndefined();
  expect(SIZE.test('80g')).toBe(true);
  expect(SIZE.test('80 g')).toBe(false);
});

test('an agent id from an email is a slug that starts with a letter and leaves room for a number', () => {
  expect(agentIdFromEmail('Sara.Smith@example.com')).toBe('sara-smith');
  expect(agentIdFromEmail('42@example.com')).toBe('a-42');
  expect(agentIdFromEmail('+@example.com')).toBe('agent');
  expect(agentIdFromEmail(`${'x'.repeat(40)}@example.com`)).toHaveLength(28);
});

test('text helpers', () => {
  expect(capitalize('pipeline step')).toBe('Pipeline step');
  expect(capitalize('')).toBe('');
  expect(clip('short', 10)).toBe('short');
  expect(clip('a title that is long', 10)).toBe('a title t…');
  expect(plural(1, 'job')).toBe('1 job');
  expect(plural(2, 'dependency', 'dependencies')).toBe('2 dependencies');
  expect(errorText(new Error('boom'))).toBe('boom');
  expect(errorText({ a: 1 })).toBe('{"a":1}');
});

test('a held entry and an image reference are shortened by one rule', () => {
  expect(shortName('npm:zod')).toBe('zod');
  expect(shortName('bun')).toBe('bun');
  expect(shortVersion('gtstef/filebrowser:2.1.0-stable@sha256:abc')).toBe('2.1.0-stable');
  expect(escapeRegExp('a.b*(c)')).toBe('a\\.b\\*\\(c\\)');
});
