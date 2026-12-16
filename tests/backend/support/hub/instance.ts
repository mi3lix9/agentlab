// A throwaway hub for the browser suite (apps/web/test.sh instance): the example data (fixtures.ts) in <folder>, the fake
// upstreams (fake.ts) and an in-memory queue, serving the built web app (HUB_STATIC) on HUB_PORT, sign-in off.
// Usage: bun tests/backend/support/hub/instance.ts <folder>
import { logger } from '@agentlab/platform/log';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '#tests/support/repo.ts';
import { Upstream } from './fake.ts';
import { makeFixtures } from './fixtures.ts';
import { GATE_KEY_TEXT, MemoryBackground, startHub, testEnv } from './harness.ts';

const root = process.argv[2];
if (!root) throw new Error('usage: bun tests/backend/support/hub/instance.ts <folder>');
makeFixtures(root);
writeFileSync(join(root, 'gate-session.key'), GATE_KEY_TEXT);
// HUB_HOST_AGENT=1: the admin's host agent beside the container agents, as on a homelab host
if (process.env['HUB_HOST_AGENT']) {
  const path = join(root, 'cluster.json');
  const conf = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  conf['host_agent'] = { id: 'host', owner: 'admin@example.com', upstream: 'http://10.207.0.1', publish: { t3: 7181 } };
  writeFileSync(path, JSON.stringify(conf));
}
const env = testEnv(root, {
  HUB_PORT: process.env['HUB_PORT'] ?? '7189',
  HUB_STATIC: process.env['HUB_STATIC'] ?? join(REPO, 'apps', 'backend', 'static'),
  ...(process.env['HUB_DOCKET_URL'] ? { HUB_DOCKET_URL: process.env['HUB_DOCKET_URL'] } : {}),
});
const up = new Upstream();
up.agentsRoot = join(root, 'agents');
// the host's watcher keeps looking, so a long run never finds it down (ALIVE_WITHIN)
setInterval(() => {
  up.usage.at = Date.now();
}, 30_000);
// HUB_DOCKET_URL: a real Docket (tests/docket/support/instance.ts) in place of the fake one
const docket = process.env['HUB_DOCKET_URL'];
const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return docket && url.startsWith(docket) ? fetch(input, init) : up.fetch(input, init);
}) as typeof fetch;
const hub = startHub(env, { background: new MemoryBackground(), fetch: fetcher, log: logger('hub') });
await hub.settings.refreshStates(); // the entry's loop that asks the channels service isn't run here
await hub.hub.server().listen({ host: '127.0.0.1', port: env.port });
console.log(`throwaway hub on http://127.0.0.1:${env.port}`);
