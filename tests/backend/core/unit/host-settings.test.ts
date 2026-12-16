// The host's release-relative paths point at files that are in the checkout, so a move can't silently break them.
import { existsSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { AGENTCTL, MAIN, RELEASE, SECRETS_MAP } from '#backend/src/core/utils/host-settings.ts';
import { readMap } from '#backend/src/features/secrets/index.ts';

test.each([
  ['the secrets map', SECRETS_MAP],
  ['the host program', MAIN],
  ['agentctl', AGENTCTL],
])('%s exists in the release', (_what, path) => {
  expect(existsSync(path)).toBe(true);
});

test('the release folder holds the repo tree', () => {
  expect(existsSync(`${RELEASE}/package.json`)).toBe(true);
});

test('the secrets map is read by the host', () => {
  expect(Object.keys(readMap(SECRETS_MAP)).length).toBeGreaterThan(0);
});
