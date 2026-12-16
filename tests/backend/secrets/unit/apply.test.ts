// The host's applier: changed secret files copied, restarted or redeployed by secrets-map.json's rules.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, type Context } from 'effect';
import { HostContext, type Host } from '#backend/src/core/host-context.ts';
import { SecretsApplierService } from '#backend/src/features/secrets/index.ts';
import * as secrets from '#backend/src/features/secrets/utils/apply.ts';
import { container, fakeHost, FIXTURES, write } from '#tests/backend/support/host/helpers.ts';

const map = secrets.readMap(join(FIXTURES, 'secrets-map.json'));

type Applier = Context.Service.Shape<typeof SecretsApplierService>;

// An effect of the applier, over the given host.
const applying = <A, E>(host: Host, work: (applier: Applier) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(SecretsApplierService), work).pipe(
      Effect.provide(SecretsApplierService.layer),
      Effect.provide(HostContext.layer(host)),
    ),
  );
const apply = (host: Host, name: string, rule: secrets.Rule, names?: Record<string, string>) =>
  applying(host, (s) => s.apply(name, rule, names));
const check = (host: Host, state: secrets.SecretsState) => applying(host, (s) => s.check(state));
const checkExtra = (host: Host, state: secrets.SecretsState) => applying(host, (s) => s.checkExtra(state));
const fingerprints = (root: string) => applying(fakeHost().host, (s) => s.fingerprints(root));

test('secret fingerprints cover subfolders and leave hidden ones out', async () => {
  const d = mkdtempSync(join(tmpdir(), 'fp-'));
  for (const p of ['a.txt', 'companions/helper/bot-token.txt', '.versions/old', 'b.txt.tmp']) write(join(d, p), p);
  expect(Object.keys(await fingerprints(d)).sort()).toEqual(['a.txt', 'companions/helper/bot-token.txt']);
});

test('secret rules match templates; the first look only records', () => {
  const rules = { 'companions/{companion}/bot-token.txt': { apply: [{ restart: 'companion-{companion}' }] } };
  expect(secrets.match(rules, 'companions/helper/bot-token.txt')[1]).toEqual({ companion: 'helper' });
  expect(secrets.match(rules, 'companions/helper/other.txt')).toEqual([undefined, {}]);
  expect(secrets.changes({}, { a: '1' })).toEqual([[], []]);
  expect(secrets.changes({ a: '1', b: '2' }, { a: '9', c: '3' })).toEqual([
    [
      ['a', 'changed'],
      ['c', 'added'],
    ],
    ['b'],
  ]);
});

test("a companion's own secrets, in order: its chat apps' are its channels'", () => {
  expect(secrets.companionKeys(map)).toEqual(['github-app-id.txt', 'github-app-key.pem', 'work-tools.md']);
});

test("a companion secret can be installed in its agent's home", async () => {
  const { host } = fakeHost();
  const cfg = {
    companions: [{ name: 'helper', display_name: '', agent: 'sara', apps: [] }],
    agents: host.cluster().agents,
  };
  const names = secrets.withAgent({ companion: 'helper' }, cfg);
  expect(names['agent_home']).toBe(`${host.cluster().agents[0]?.path ?? ''}/home`);
  expect(secrets.withAgent({ companion: 'gone' }, cfg)).toEqual({ companion: 'gone' });
  const [good, why] = await apply(
    host,
    'x',
    { copy: '{agent_home}/.config/agent/bridge-keys/{companion}.key' },
    { companion: 'gone' },
  );
  expect(good).toBe(false);
  expect(why).toContain('no place');
});

test("a copied secret is the agent's, 0600, replaced whole", async () => {
  const { host } = fakeHost();
  write(join(host.paths.secrets, 'companions/helper/agent-key.txt'), 'k1\n');
  const dst = join(host.cluster().agents[0]?.path ?? '', 'home/.config/agent/bridge-keys/helper.key');
  mkdirSync(join(dst, '..'), { recursive: true });
  const [ok] = await apply(host, 'companions/helper/agent-key.txt', { copy: dst });
  expect(ok).toBe(true);
  expect(readFileSync(dst, 'utf8')).toBe('k1\n');
  expect(statSync(dst).mode & 0o777).toBe(0o600);
  expect(statSync(dst).uid).toBe(1000);
});

test('a copied secret never follows a link the agent planted in its home', async () => {
  const { host } = fakeHost();
  write(join(host.paths.secrets, 'companions/helper/agent-key.txt'), 'k1\n');
  const home = join(host.cluster().agents[0]?.path ?? '', 'home');
  const elsewhere = mkdtempSync(join(tmpdir(), 'host-file-'));
  mkdirSync(join(elsewhere, 'bridge-keys'));
  mkdirSync(join(home, '.config'), { recursive: true });
  symlinkSync(elsewhere, join(home, '.config/agent'));
  const [ok, why] = await apply(host, 'companions/helper/agent-key.txt', {
    copy: join(home, '.config/agent/bridge-keys/helper.key'),
  });
  expect(ok).toBe(false);
  expect(why).toContain('ENOTDIR'); // a link opened as a folder with O_NOFOLLOW
  expect(existsSync(join(elsewhere, 'bridge-keys/helper.key'))).toBe(false);
});

test('a secret for a companion not created yet is pending, and a failed restart is not', async () => {
  const fake = fakeHost();
  const { host } = fake;
  const uuid = 'k3jx9q2mzv8wpl4ytc6rnb0d';
  // Coolify names the container <service>-<uuid>; the inventory tags it with its stack by its Compose project
  host.store.dump('containers.json', {
    at: 1,
    items: [container({ name: `companion-${uuid}`, stack: 'agentlab-companion-helper' })],
    stacks: [],
  });
  let rc = 0;
  fake.answer = () => ({ code: rc, out: 'Error: cannot restart' });
  const rule = { restart: 'companion-{companion}' };
  expect(await apply(host, 'x', rule, { companion: 'helper' })).toEqual([true, 'restarted agentlab-companion-helper']);
  expect(fake.calls.map((c) => c.cmd)).toContainEqual(['docker', 'restart', `companion-${uuid}`]);
  // a new companion (waiting for its setup) has no container: it reads the key when it starts
  expect(await apply(host, 'x', rule, { companion: 'basil' })).toEqual([
    true,
    'applies when agentlab-companion-basil starts',
  ]);
  rc = 1;
  expect(await apply(host, 'x', rule, { companion: 'helper' })).toEqual([
    false,
    'restarting agentlab-companion-helper failed: Error: cannot restart',
  ]);
});

test('a redeploy rule becomes a deploy job, never a wait in the checks', async () => {
  const { host, enqueued } = fakeHost();
  const [ok, message] = await apply(host, 'x', { redeploy: 'core' });
  expect(ok).toBe(true);
  expect(message).toContain('recreating agentlab-core');
  expect(enqueued).toEqual([
    { kind: 'manage', data: { job: { op: 'stack.deploy', stack: 'agentlab-core' }, by: 'secrets' } },
  ]);
});

test('the check applies a changed companion secret and reports it on the feed', async () => {
  const fake = fakeHost();
  const { host } = fake;
  writeFileSync(host.secretsMap, readFileSync(join(FIXTURES, 'secrets-map.json')));
  write(join(host.paths.secrets, 'companions/helper/work-tools.md'), 'v1');
  const state: secrets.SecretsState = {};
  await check(host, state);
  expect(host.events.list(['secret'])).toEqual([]); // the first look only records
  write(join(host.paths.secrets, 'companions/helper/work-tools.md'), 'v2');
  await check(host, state);
  const [event] = host.events.list(['secret']);
  expect(event?.title).toBe('companions/helper/work-tools.md changed');
});

test('extra secrets apply only their narrow rules', async () => {
  const fake = fakeHost();
  const home = join(fake.cfg.agents[0]?.path ?? '', 'home', '.config');
  mkdirSync(home, { recursive: true });
  const d = mkdtempSync(join(tmpdir(), 'extra-'));
  for (const f of ['media.txt', 'pass.txt', 'evil.txt']) writeFileSync(join(d, f), 'v1');
  const evil = join(d, 'not-a-home', 'evil');
  writeFileSync(
    join(d, 'map.json'),
    JSON.stringify({
      'media.txt': { apply: [{ restart: 'jellyfin' }, { restart: 'coolify-' }] },
      'pass.txt': { apply: [{ copy: `${home}/pass-token` }] },
      'evil.txt': { apply: [{ copy: evil }, { redeploy: 'core' }] },
    }),
  );
  fake.cfg = {
    ...fake.cfg,
    hub: { ...fake.cfg.hub, extra_secrets: { folder: d, map: join(d, 'map.json'), label: 'x' } },
  };
  const { host } = fake;
  host.store.dump('containers.json', {
    at: 1,
    items: [
      container({ name: 'jellyfin-abc', stack: 'media' }),
      container({ name: 'coolify-proxy', stack: 'coolify' }),
    ],
    stacks: [],
  });
  const state: secrets.SecretsState = {};
  await checkExtra(host, state);
  expect(host.events.list(['secret'])).toEqual([]);
  for (const f of ['media.txt', 'pass.txt', 'evil.txt']) writeFileSync(join(d, f), 'v2');
  await checkExtra(host, state);
  const by = new Map(host.events.list(['secret']).map((e) => [e.title.split(' ')[0], e]));
  expect(fake.calls.map((c) => c.cmd)).toEqual([['docker', 'restart', 'jellyfin-abc']]);
  expect(by.get('extra/media.txt')?.detail).toContain('✗ no container coolify-*');
  expect(readFileSync(`${home}/pass-token`, 'utf8')).toBe('v2');
  expect(by.get('extra/evil.txt')?.detail).toContain("not inside an agent's home");
  expect(by.get('extra/evil.txt')?.detail).toContain('not allowed for extra secrets');
  expect(existsSync(evil)).toBe(false);
});
