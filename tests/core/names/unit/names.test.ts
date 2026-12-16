import { expect, test } from 'bun:test';
import { CLOUDFLARE_TEAM, hostOfHeader, isHostName } from '#packages/core/src/names.ts';

test('a Host header is read by one rule: its name without the port, or nothing', () => {
  expect(hostOfHeader('HomeBox.tail.ts.net:7190')).toBe('homebox.tail.ts.net');
  expect(hostOfHeader(' box ')).toBe('box');
  for (const odd of ['[::1]:7190', 'a b', 'x/y', '', ':80']) expect([odd, hostOfHeader(odd)]).toEqual([odd, '']);
  expect(isHostName('a'.repeat(254))).toBe(false);
});

test('a Cloudflare team name is one rule for the cluster file and the gate', () => {
  expect(CLOUDFLARE_TEAM.test('acme-team')).toBe(true);
  expect(CLOUDFLARE_TEAM.test('-acme')).toBe(false);
  expect(CLOUDFLARE_TEAM.test('a'.repeat(64))).toBe(false);
});
