// The gate's two modes beyond the signed-in domains, both off until the cluster turns them on: `hook` (a webhook's
// hostname, no person, only which integration) and `published` (the published port's requests, served as the person
// it is published to).
import { check, keyBytes } from '@agentlab/platform/auth';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cluster, DOMAIN, Harness, signingIn, token } from '#tests/backend/support/gate/harness.ts';

const HOOKS = 'agents-hooks.example.com';
const KEY = 'ab'.repeat(32);

let g: Harness;
beforeEach(() => {
  g = new Harness();
});
afterEach(async () => {
  await g.close();
});

async function signing(): Promise<void> {
  const folder = join(g.dir, 'gate-secrets');
  mkdirSync(folder);
  writeFileSync(join(folder, 'session.key'), KEY);
  await g.use({ oidc: signingIn(folder) });
}

describe('webhooks', () => {
  test('are off while the cluster has no hooks_domain', async () => {
    for (const host of [HOOKS, DOMAIN]) {
      const r = await g.verify({ host, site: 'hook', uri: '/github' });
      expect(r.status).toBe(404);
      expect(r.header('x-agentlab-hook')).toBe('');
    }
  });

  test('name their integration, with no person', async () => {
    g.write({ ...cluster(), hooks_domain: HOOKS });
    for (const name of ['github', 'linear', 'local']) {
      const r = await g.verify({ host: HOOKS, site: 'hook', uri: `/${name}` });
      expect(r.status).toBe(200);
      expect(r.header('x-agentlab-hook')).toBe(name);
      expect(r.header('x-agentlab-user')).toBe('');
    }
  });

  test('answer an integration nobody named with a 404', async () => {
    g.write({ ...cluster(), hooks_domain: HOOKS });
    for (const uri of ['/', '/gitlab', '/github-evil']) {
      expect((await g.verify({ host: HOOKS, site: 'hook', uri })).status).toBe(404);
    }
  });

  test('need the hook site on the hooks host, and the hooks host takes no other site', async () => {
    g.write({ ...cluster(), hooks_domain: HOOKS });
    expect((await g.verify({ host: DOMAIN, site: 'hook', uri: '/github' })).status).toBe(404);
    expect((await g.verify({ host: HOOKS, site: 'agent', tok: token(), uri: '/github' })).status).toBe(403);
    expect((await g.verify({ host: HOOKS, uri: '/github' })).status).toBe(403);
  });

  test('carry a proof that names the hook and no person', async () => {
    g.write({ ...cluster(), hooks_domain: HOOKS });
    await signing();
    const r = await g.verify({ host: HOOKS, site: 'hook', uri: '/linear' });
    const sent = r.header('x-agentlab-proof');
    expect(check(keyBytes(KEY), sent, 'hook:linear', '0', 'none')).toBe(true);
    expect(check(keyBytes(KEY), sent, 'sara@example.com', '0', 'none')).toBe(false);
  });
});

describe('the published port', () => {
  const PUBLISHED = { host: '100.64.0.5:7190', site: 'published' };

  test('is refused while publish_via_gate is off', async () => {
    expect((await g.verify(PUBLISHED)).status).toBe(403);
  });

  test("is served as the person it is published to: the first agent's owner", async () => {
    g.write({ ...cluster(), publish_via_gate: true });
    await signing();
    const r = await g.verify(PUBLISHED);
    expect(r.status).toBe(200);
    expect([r.header('x-agentlab-user'), r.header('x-agentlab-admin'), r.header('x-agentlab-agent')]).toEqual([
      'sara@example.com',
      '0',
      'sara',
    ]);
    expect(check(keyBytes(KEY), r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
  });

  test("takes no identity from the request: the caller's own headers change nothing", async () => {
    g.write({ ...cluster(), publish_via_gate: true });
    const r = await g.verify({ ...PUBLISHED, login: 'omar@example.com', remote: 'omar@example.com' });
    expect(r.header('x-agentlab-user')).toBe('sara@example.com');
  });
});
