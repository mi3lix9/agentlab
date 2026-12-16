// A failed job is one log line: an upstream's HTTP error says its status and host, never the page it answered with.
import { expect, test } from 'bun:test';
import { failureLine, fromHost } from '#backend/src/core/queue.ts';

const PAGE = `<!DOCTYPE html><html><head><style>@font-face{src:url(data:font/woff2;base64,${'A'.repeat(50_000)})}</style>`;

test('Linear answering a 504 with a whole HTML page is its status and host', () => {
  const error = Object.assign(new Error(`GraphQL Error (Code: 504) - ${PAGE}`), { status: 504 });
  expect(failureLine(fromHost(error, 'api.linear.app'))).toBe('the upstream answered 504 (api.linear.app)');
});

test('an upstream that answers an error in words keeps the words, and one without a status keeps its message', () => {
  const refused = Object.assign(new Error('Argument Validation Error'), { status: 400 });
  expect(failureLine(fromHost(refused, 'api.linear.app'))).toBe(
    'the upstream answered 400 (api.linear.app): Argument Validation Error',
  );
  expect(failureLine(new Error('the board is gone'))).toBe('the board is gone');
});

test('a page in an error that has no status is left out, and any message is one short line', () => {
  expect(failureLine(new Error(`fetch failed: ${PAGE}`))).toBe('fetch failed (a page, left out)');
  expect(failureLine(new Error(`line one\nline two ${'x'.repeat(1000)}`))).toBe('line one');
  expect(failureLine(new Error('y'.repeat(1000))).length).toBe(300);
});

test('a job that failed with something other than an Error still gives one line', () => {
  expect(failureLine('the board is gone')).toBe('the board is gone');
  expect(failureLine({ message: 'no board' })).toBe('no board');
  expect(failureLine(undefined)).toBe('it failed without saying why');
  expect(failureLine(null)).toBe('it failed without saying why');
  expect(failureLine({ code: 'GONE' })).toBe('{"code":"GONE"}');
});

test('the error stays what it was: marking its host changes nothing else', () => {
  class Kind extends Error {}
  const error = new Kind('x');
  expect(fromHost(error, 'h')).toBe(error);
  expect(error).toBeInstanceOf(Kind);
});
