import { describe, expect, test } from 'bun:test';
import { exampleCluster } from '#packages/platform/src/cluster/testing.ts';
import { SECOND_MS } from '#packages/platform/src/utils/time.ts';
import {
  bearerIs,
  check,
  derive,
  headerOf,
  identify,
  keyBytes,
  LOCAL,
  owns,
  ownsCompanion,
  proof,
  sameKey,
  sees,
  seesAgent,
  viewerOf,
  type Trust,
} from '#packages/platform/src/auth/index.ts';

const HEX_KEY = keyBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff');
const NOW = 1_800_000_000 * SECOND_MS;

describe('proof: the same bytes the Python gate signs', () => {
  test('vectors from gate/gate/proof.py', () => {
    expect(proof(HEX_KEY, 'sara@example.com', '0', 'sara', NOW)).toBe(
      '1800000120.B4zJgLohwFLoi0VXgjAeTIUEYOdOmZRZQM-rG4BfxBI',
    );
    expect(proof(keyBytes('not hex at all'), 'admin@example.com', '1', 'gate', NOW)).toBe(
      '1800000120.9pCxJmdQ8twVqSLLYgj7sV-BwsOFe6P-sY7xDxlfbMY',
    );
    expect(derive(HEX_KEY, 'agentlab cookie v1').toString('hex')).toBe(
      '6bf7a1ec21f66ba550c55401111ffbdc7b6cb32569ff6cca397a7737b9f5b579',
    );
  });

  test('a proof checks only for its own answer, key and time', () => {
    const p = proof(HEX_KEY, 'sara@example.com', '0', 'sara', NOW);
    expect(check(HEX_KEY, p, 'sara@example.com', '0', 'sara', NOW + 60 * SECOND_MS)).toBe(true);
    expect(check(HEX_KEY, p, 'sara@example.com', '1', 'sara', NOW + 60 * SECOND_MS)).toBe(false);
    expect(check(HEX_KEY, p, 'sara@example.com', '0', 'sara', NOW + 121 * SECOND_MS)).toBe(false);
    expect(check(keyBytes(''), p, 'sara@example.com', '0', 'sara', NOW)).toBe(false);
    expect(check(HEX_KEY, 'garbage', 'sara@example.com', '0', 'sara', NOW)).toBe(false);
  });
});

describe('viewer', () => {
  const cluster = exampleCluster();

  test("an owner's agents, by email in any case; admins from auth.admins", () => {
    const sara = viewerOf(cluster, ' SARA@example.com ');
    expect([...sara.agents].sort()).toEqual(['sara', 'sara-side']);
    expect(sara.admin).toBe(false);
    expect(viewerOf(cluster, 'admin@example.com').admin).toBe(true);
  });

  test('admins see every agent but own none of them; the local viewer owns all', () => {
    const admin = viewerOf(cluster, 'admin@example.com');
    expect(seesAgent(admin, 'adam')).toBe(true);
    expect(owns(admin, 'adam')).toBe(false);
    expect(owns(LOCAL, 'adam')).toBe(true);
    expect(ownsCompanion(cluster, viewerOf(cluster, 'adam@example.com'), 'leafy')).toBe(true);
    expect(ownsCompanion(cluster, viewerOf(cluster, 'sara@example.com'), 'leafy')).toBe(false);
  });

  test('display keys', () => {
    const sara = viewerOf(cluster, 'sara@example.com');
    expect(sees(cluster, sara, 'page.services')).toBe(false);
    expect(sees(cluster, sara, 'agent:sara')).toBe(true);
    expect(sees(cluster, sara, 'agent:adam')).toBe(false);
    expect(sees(cluster, sara, 'own.sara-side')).toBe(true);
    expect(sees(cluster, sara, 'owncompanion.leafy')).toBe(false);
    expect(sees(cluster, sara, 'companion:helper')).toBe(true);
    expect(sees(cluster, sara, 'companion:leafy')).toBe(false);
    expect(sees(cluster, sara, 'companion.ask')).toBe(true);
    expect(sees(cluster, sara, 'person.sara@example.com')).toBe(true);
    expect(sees(cluster, sara, 'person.adam@example.com')).toBe(false);
  });
});

describe('identify', () => {
  const cluster = exampleCluster();
  const trust: Trust = { key: HEX_KEY, publishedOwner: '', allowNone: false };
  const headers =
    (h: Record<string, string>) =>
    (name: string): string | undefined =>
      h[name];

  test('a user with a valid proof', () => {
    const p = proof(HEX_KEY, 'sara@example.com', '0', 'sara', NOW);
    const got = identify(
      cluster,
      headers({
        'x-agentlab-user': 'sara@example.com',
        'x-agentlab-admin': '0',
        'x-agentlab-agent': 'sara',
        'x-agentlab-proof': p,
      }),
      trust,
      NOW,
    );
    expect(got.ok && got.viewer.email).toBe('sara@example.com');
  });

  test('the gate’s admin flag, covered by the proof, makes an admin the config does not list (NetBird’s admins group)', () => {
    const signed = (admin: string, user = 'eve@example.com') => ({
      'x-agentlab-user': user,
      'x-agentlab-admin': admin,
      'x-agentlab-agent': 'gate',
      'x-agentlab-proof': proof(HEX_KEY, user, admin, 'gate', NOW),
    });
    const netbird = { ...cluster, auth: { ...cluster.auth, mode: 'netbird' as const } };
    const got = identify(netbird, headers(signed('1')), trust, NOW);
    expect(got.ok && [got.viewer.admin, got.viewer.agents.size]).toEqual([true, 0]);
    // a flag the proof does not cover is no admin, and a listed admin stays one whatever the flag
    const forged = { ...signed('0'), 'x-agentlab-admin': '1' };
    expect(identify(netbird, headers(forged), trust, NOW).ok).toBe(false);
    const listed = identify(netbird, headers(signed('1', 'admin@example.com')), trust, NOW);
    expect(listed.ok && listed.viewer.admin).toBe(true);
  });

  test('no proof, no key, no agent, or no sign-in: denied with the reason', () => {
    const user = { 'x-agentlab-user': 'sara@example.com' };
    expect(identify(cluster, headers(user), trust, NOW)).toEqual({ ok: false, why: 'the sign-in does not match' });
    expect(identify(cluster, headers({}), trust, NOW)).toEqual({ ok: false, why: 'not signed in' });
    const nobody = proof(HEX_KEY, 'eve@example.com', '0', 'gate', NOW);
    const eve = { 'x-agentlab-user': 'eve@example.com', 'x-agentlab-admin': '0', 'x-agentlab-agent': 'gate' };
    expect(identify(cluster, headers({ ...eve, 'x-agentlab-proof': nobody }), trust, NOW)).toEqual({
      ok: false,
      why: 'eve@example.com has no agent here',
    });
  });

  test('mode none needs to be allowed; a published hub is its owner, an admin', () => {
    const none = { ...cluster, auth: { ...cluster.auth, mode: 'none' as const } };
    expect(identify(none, headers({}), trust).ok).toBe(false);
    const local = identify(none, headers({}), { ...trust, allowNone: true });
    expect(local.ok && local.viewer).toBe(LOCAL);
    const published = identify(cluster, headers({}), { ...trust, publishedOwner: 'adam@example.com' });
    expect(published.ok && published.viewer.admin).toBe(true);
  });

  test("a request's headers: one sent twice counts once, the first", () => {
    const read = headerOf({ 'x-agentlab-user': ['sara@example.com', 'eve@example.com'], host: 'hub' });
    expect([read('x-agentlab-user'), read('host'), read('x-agentlab-proof')]).toEqual([
      'sara@example.com',
      'hub',
      undefined,
    ]);
  });
});

describe('keys', () => {
  test('the same key in constant time; no key set matches nothing', () => {
    expect(sameKey('k1', 'k1')).toBe(true);
    expect(sameKey('k1', 'k2')).toBe(false);
    expect(sameKey('k', 'k1')).toBe(false);
    expect(sameKey('', '')).toBe(false);
    expect(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(bearerIs('Bearer k1', 'k1')).toBe(true);
    expect(bearerIs('Bearer k1', 'k2')).toBe(false);
    expect(bearerIs('Bearer ', '')).toBe(false);
  });
});
