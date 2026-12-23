import { expect, test } from 'bun:test';
import {
  FEEDS,
  firstError,
  githubReleases,
  GRACE_MS,
  parseImage,
  pick,
  shapeOf,
  tagFor,
  versionIn,
  withTag,
  type Published,
} from '#packages/platform/src/releases/index.ts';

const NOW = Date.parse('2026-12-03T00:00:00Z');
const p = (version: string, ageMs: number): Published => ({ version, at: NOW - ageMs, tag: version });

test('the newest past the current one that has been out for the grace period', () => {
  const list = [p('1.0.0', 30 * 86_400_000), p('1.1.0', GRACE_MS), p('1.2.0', GRACE_MS - 1), p('0.9.0', GRACE_MS)];
  expect(pick(list, '1.0.0', NOW)?.version).toBe('1.1.0');
  expect(pick(list, '1.1.0', NOW)).toBeUndefined();
  expect(pick(list, '1.0.0', NOW + 1)?.version).toBe('1.2.0');
});

test('tag shapes keep a stable a stable and an alpine an alpine', () => {
  const stable = shapeOf('2.0.2-stable');
  expect(stable).toEqual({ prefix: '', parts: 3, suffix: '-stable' });
  if (!stable) throw new Error('no shape');
  expect(versionIn('2.1.0-stable', stable)).toBe('2.1.0');
  expect(versionIn('2.2.0-beta', stable)).toBeNull();
  expect(versionIn('2.1.0-stable-slim', stable)).toBeNull();
  expect(versionIn('2.1-stable', stable)).toBeNull();
  expect(tagFor(stable, '2.1.0')).toBe('2.1.0-stable');
  expect(shapeOf('v3.3.4')).toEqual({ prefix: 'v', parts: 3, suffix: '' });
});

test('image references: registry, repository, tag and digest', () => {
  expect(parseImage('traefik:v3.3.4')).toEqual({
    registry: 'registry-1.docker.io',
    repo: 'library/traefik',
    tag: 'v3.3.4',
    digest: '',
  });
  expect(parseImage('ghcr.io/a/b:v1.0.0@sha256:abc')).toEqual({
    registry: 'ghcr.io',
    repo: 'a/b',
    tag: 'v1.0.0',
    digest: 'sha256:abc',
  });
  expect(parseImage('localhost:5000/x').tag).toBe('latest');
  expect(withTag('ghcr.io/a/b:v1.0.0@sha256:abc', 'v1.1.0', 'sha256:def')).toBe('ghcr.io/a/b:v1.1.0@sha256:def');
  expect(withTag('localhost:5000/x', 'v2')).toBe('localhost:5000/x:v2');
});

test("a failed check's log said in a sentence: the step that failed and its first error, with where", () => {
  const lint = [
    "x typescript(no-meaningless-void-operator): void operator is useless here; it should only discard a call's return value",
    '      ,-[apps/companion/test/reviews.test.ts:1702:1]',
    ' 1702 | void stamp;',
    'Found 0 warnings and 1 error.',
    '$ oxlint --type-aware --deny-warnings packages apps scripts',
    'error: script "lint" exited with code 1',
    'error: script "verify" exited with code 1',
  ].join('\n');
  expect(firstError('verify', lint)).toBe(
    'Lint failed: apps/companion/test/reviews.test.ts:1702 ' +
      "void operator is useless here; it should only discard a call's return value (no-meaningless-void-operator)",
  );
  const types = 'apps/hub/src/x.ts(3,7): error TS2322: Type string is not number.\nerror: script "typecheck" exited';
  expect(firstError('verify', types)).toBe(
    'The type check failed: apps/hub/src/x.ts(3,7): error TS2322: Type string is not number.',
  );
  expect(firstError('test', '(pass) a\n(fail) the queue > keeps order [12ms]\n')).toBe(
    'A test failed: the queue > keeps order [12ms]',
  );
  expect(firstError('download', 'Error: bun-linux-x64.zip: checksum mismatch')).toBe(
    'The download failed: bun-linux-x64.zip: checksum mismatch',
  );
  expect(firstError('install', 'exited with code 200 and printed nothing')).toBe('Install failed.');
  const tests = 'tests (apps/host) failed with the upgrade twice and passed without it.\n(fail) deps > holds [3ms]';
  expect(firstError('test', tests)).toBe('A test failed: deps > holds [3ms]');
});

test('a release asset digest is kept only in the sha256:<hex> form GitHub writes it in', async () => {
  const good = `sha256:${'a1'.repeat(32)}`;
  const digests = [good, "sha256:x'; touch /tmp/pwned; '", `sha256:${'a1'.repeat(31)}`, 'md5:abc', null];
  const releases = digests.map((digest, i) => ({
    tag_name: `v1.0.${i}`,
    published_at: '2026-11-01T00:00:00Z',
    prerelease: false,
    draft: false,
    assets: [{ name: 'tool-linux', digest }],
  }));
  const feeds = { ...FEEDS, fetch: () => Promise.resolve(Response.json(releases)) };
  const got = await githubReleases(feeds, 'o/r', { asset: 'tool-linux' });
  expect(got.map((r) => r.version)).toEqual(['1.0.0', '1.0.1', '1.0.2', '1.0.3', '1.0.4']);
  expect(got.map((r) => r.digest)).toEqual([good, undefined, undefined, undefined, undefined]);
});
