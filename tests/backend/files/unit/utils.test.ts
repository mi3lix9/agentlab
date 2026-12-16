// What files decide without touching a disk or a network: which cached copies go, what a Linear file is called and served
// as, where a redirect or an upload may go, and the headers an upload goes to Linear with.
import { describe, expect, test } from 'bun:test';
import {
  linearFile,
  linearPutUrl,
  nameFromUrl,
  redirectTarget,
  uploadHeaders,
} from '#backend/src/features/files/utils/linear.ts';
import { evicted } from '#backend/src/features/files/utils/paths.ts';
import type { Cached } from '#backend/src/features/files/utils/types.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SHOT = new URL('https://uploads.linear.app/org-1/a1/shot%20one.png');

const entry = (n: number, size: number, upload = ''): Cached => ({
  url: `https://uploads.linear.app/${n}`,
  type: 'image/png',
  name: `${n}.png`,
  size,
  at: n,
  board: '',
  upload,
});

describe('the cache’s cap', () => {
  test('the oldest copies go until the rest fit, and an upload’s never does', () => {
    const entries = [entry(3, 4), entry(1, 4), entry(2, 4), entry(0, 100, 'a'.repeat(32))];
    expect(evicted(entries, 8).map((m) => m.at)).toEqual([1]);
    expect(evicted(entries, 0).map((m) => m.at)).toEqual([1, 2, 3]);
    expect(evicted(entries, 12)).toEqual([]);
  });
});

describe('a file from Linear', () => {
  test('is named from its address, and its type comes from its bytes', () => {
    expect(nameFromUrl(SHOT)).toBe('shot one.png');
    expect(nameFromUrl(new URL('https://uploads.linear.app/'))).toBe('file');
    expect(nameFromUrl(new URL('https://uploads.linear.app/a/%E0%A4%A'))).toBe('%E0%A4%A');
    expect(linearFile(SHOT, PNG)).toEqual({ type: 'image/png', name: 'shot one.png' });
    const html = new TextEncoder().encode('<script>alert(1)</script>');
    expect(linearFile(new URL('https://uploads.linear.app/o/p age.html'), html)).toEqual({
      type: 'application/octet-stream',
      name: 'p_age.html',
    });
  });

  test('a redirect is followed to Linear’s upload host only', () => {
    expect(redirectTarget('/org-1/a1/other.png', SHOT)?.href).toBe('https://uploads.linear.app/org-1/a1/other.png');
    expect(redirectTarget('https://evil.example/x', SHOT)).toBeUndefined();
    expect(redirectTarget(null, SHOT)?.href).toBe(SHOT.href);
    expect(redirectTarget('http://[', SHOT)).toBeUndefined();
  });

  test('an upload goes to a plain https address, with the headers Linear gave', () => {
    expect(linearPutUrl('https://storage.example/put/1')?.href).toBe('https://storage.example/put/1');
    expect(linearPutUrl('http://storage.example/put/1')).toBeUndefined();
    expect(linearPutUrl('https://user:pw@storage.example/put/1')).toBeUndefined();
    expect(linearPutUrl('nope')).toBeUndefined();
    expect(uploadHeaders('image/png', [{ key: 'X-Goog-Meta', value: 'linear' }])).toEqual({
      'content-type': 'image/png',
      'cache-control': 'public, max-age=31536000',
      'x-goog-meta': 'linear',
    });
  });
});
