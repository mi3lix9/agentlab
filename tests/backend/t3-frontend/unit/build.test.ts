// What the host does about the T3 frontend's builds: which build is wanted, when one is started, and the build itself
// (kept apart until whole, switched to atomically, the last good one kept) over a host with a fake command runner.
import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { NO_BUILDS, type BuildState } from '@agentlab/core/t3-frontend';
import { Effect, Exit } from 'effect';
import { NOT_IN_RELEASE, T3FrontendBuildService } from '#backend/src/features/t3-frontend/index.ts';
import { due, idOf, newest, stateOf, summary, versionFor } from '#backend/src/features/t3-frontend/utils/build.ts';
import { fakeHost, type Fake } from '#tests/backend/support/host/helpers.ts';

const KEY = { t3: '0.1.16', release: 'r1' };
const NOW = 1_800_000_000_000;
const STALE = 3 * 3600_000;

const good = (key = KEY, at = NOW): BuildState => ({ ...NO_BUILDS, good: { ...key, id: idOf(key), at } });

describe('which build is wanted', () => {
  test('the newest version an agent reports, numbers compared part by part', () => {
    expect(newest(['0.1.9', '0.1.16', '0.1.2'])).toBe('0.1.16');
    expect(newest(['', '1.0.0-beta.2', '1.0.0-beta.10'])).toBe('1.0.0-beta.10');
    expect(newest([])).toBe('');
  });

  test('the cluster’s pin wins over what the agents report', () => {
    expect(versionFor('0.2.0', ['0.1.16'])).toBe('0.2.0');
    expect(versionFor('', ['0.1.16', '0.1.9'])).toBe('0.1.16');
  });

  test('a build id is a folder name', () => {
    expect(idOf({ t3: '0.1.16', release: '2026/12 x' })).toBe('0.1.16_2026-12-x');
  });
});

describe('when a build is started', () => {
  test('not for what is served, not while one runs, not again for a key that failed, else yes', () => {
    expect(due(good(), KEY, NOW, STALE)).toBe('current');
    const running: BuildState = { ...NO_BUILDS, building: { ...KEY, since: NOW - 1000 } };
    expect(due(running, KEY, NOW, STALE)).toBe('building');
    expect(due({ ...running, building: { ...KEY, since: NOW - STALE - 1 } }, KEY, NOW, STALE)).toBe('build');
    const failed: BuildState = { ...NO_BUILDS, failed: { ...KEY, at: NOW, why: 'x' } };
    expect(due(failed, KEY, NOW, STALE)).toBe('failed');
    expect(due(failed, { ...KEY, t3: '0.1.17' }, NOW, STALE)).toBe('build');
    expect(due(NO_BUILDS, KEY, NOW, STALE)).toBe('build');
  });

  test('a new T3 version or a new release makes the served build stale', () => {
    expect(due(good(), { ...KEY, t3: '0.1.17' }, NOW, STALE)).toBe('build');
    expect(due(good(), { ...KEY, release: 'r2' }, NOW, STALE)).toBe('build');
  });
});

describe('the card’s state', () => {
  test('off, none, building, ready, failed, and an older build serving while the wanted one is missing', () => {
    expect(stateOf(NO_BUILDS, KEY, false)).toBe('off');
    expect(stateOf(NO_BUILDS, KEY, true)).toBe('none');
    expect(stateOf({ ...NO_BUILDS, building: { ...KEY, since: NOW } }, KEY, true)).toBe('building');
    expect(stateOf(good(), KEY, true)).toBe('ready');
    expect(stateOf({ ...NO_BUILDS, failed: { ...KEY, at: NOW, why: 'x' } }, KEY, true)).toBe('failed');
    expect(stateOf(good({ ...KEY, t3: '0.1.9' }), KEY, true)).toBe('ready');
  });

  test('says what is served, what is wanted and why the last build failed', () => {
    const state: BuildState = { ...good({ ...KEY, t3: '0.1.9' }), failed: { ...KEY, at: NOW, why: 'no space' } };
    expect(summary(state, KEY, true, { url: 'http://h:1', note: 'plain http' }, 'abcd')).toEqual({
      state: 'failed',
      url: 'http://h:1',
      note: 'plain http',
      fingerprint: 'abcd',
      wanted: '0.1.16',
      t3: '0.1.9',
      release: 'r1',
      builtAt: NOW,
      since: null,
      error: 'no space',
    });
  });
});

const folders: string[] = [];
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

interface World {
  fake: Fake;
  data: string;
  release: string;
  frontend: T3FrontendBuildService['Service'];
}

// A host serving the frontend, two agents that report their T3 versions, and a release that holds the overlay or not.
function world(options: { overlay?: boolean; pin?: string; versions?: string[]; port?: number } = {}): World {
  const data = mkdtempSync(join(tmpdir(), 't3fe-data-'));
  const releases = mkdtempSync(join(tmpdir(), 't3fe-release-'));
  const release = join(releases, 'nope'); // not run from a deployed release: its folder's name is the release's
  mkdirSync(release);
  folders.push(data, releases);
  const base = fakeHost({ data });
  const hub = {
    ...base.cfg.hub,
    t3_frontend_port: options.port ?? 7193,
    t3_frontend_https_port: 8444,
    t3_frontend_version: options.pin ?? '',
  };
  // Tailscale ingress: the frontend goes through the edge
  const auth = { ...base.cfg.auth, mode: 'tailscale' as const, ingress: 'tailscale' as const };
  const fake = fakeHost({ data, cluster: { hub, auth } });
  (options.versions ?? ['0.1.9', '0.1.16']).forEach((version, i) => {
    const agent = fake.cfg.agents[i];
    if (!agent) return;
    const dir = join(agent.path, 'home', '.t3', 'userdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'server-runtime.json'), JSON.stringify({ serverVersion: version, startedAt: 1 }));
  });
  if (options.overlay ?? true) {
    mkdirSync(join(release, 'apps', 't3-frontend'), { recursive: true });
    writeFileSync(join(release, 'apps', 't3-frontend', 'build.ts'), '// the overlay');
  }
  const frontend = T3FrontendBuildService.make(fake.host, { release, currentLink: join(release, 'nope') });
  return { fake, data, release, frontend };
}

// The build script's stand-in: writes the page into the folder it was told to (`--out`), or fails.
function building(w: World, outcome: 'ok' | 'fails' | 'no page'): void {
  w.fake.answer = (cmd) => {
    const out = cmd[cmd.indexOf('--out') + 1] ?? '';
    if (outcome === 'ok') writeFileSync(join(out, 'index.html'), `built for ${cmd[cmd.indexOf('--tag') + 1]}`);
    if (outcome === 'fails') return { code: 1, out: 'step one\nvite failed: out of memory\n' };
    return { code: 0, out: 'done\n' };
  };
}

// The same host and data folder with the cluster pinning another T3 version: a newer one is wanted.
function pinned(w: World, version: string, outcome: 'ok' | 'fails'): World {
  const fake = fakeHost({
    data: w.data,
    cluster: { hub: { ...w.fake.cfg.hub, t3_frontend_version: version }, auth: w.fake.cfg.auth },
  });
  const frontend = T3FrontendBuildService.make(fake.host, { release: w.release, currentLink: join(w.release, 'nope') });
  const next = { ...w, fake, frontend };
  building(next, outcome);
  return next;
}

const state = (w: World): BuildState =>
  JSON.parse(readFileSync(join(w.data, 't3-frontend', 'state.json'), 'utf8')) as BuildState;
const current = (w: World): string => basename(readlinkSync(join(w.data, 't3-frontend', 'current')));

describe('the build', () => {
  test('is for the newest T3 any agent runs, or the cluster’s pin', async () => {
    expect(await Effect.runPromise(world().frontend.wanted)).toEqual({ t3: '0.1.16', release: 'nope' });
    expect((await Effect.runPromise(world({ pin: '0.2.0' }).frontend.wanted)).t3).toBe('0.2.0');
    expect((await Effect.runPromise(world({ versions: [] }).frontend.wanted)).t3).toBe('');
  });

  test('builds the deployed release’s overlay, not that of the older release the host process started from', async () => {
    const w = world();
    const deployed = join(dirname(w.release), 'r2');
    mkdirSync(join(deployed, 'apps', 't3-frontend'), { recursive: true });
    writeFileSync(join(deployed, 'apps', 't3-frontend', 'build.ts'), '// the newer overlay');
    const link = join(dirname(w.release), 'current');
    symlinkSync(deployed, link);
    const frontend = T3FrontendBuildService.make(w.fake.host, { release: w.release, currentLink: link });
    building(w, 'ok');
    expect(await Effect.runPromise(frontend.build(() => undefined))).toEqual({ t3: '0.1.16', release: 'r2' });
    expect(w.fake.calls[0]?.cmd[1]).toBe(join(deployed, 'apps', 't3-frontend', 'build.ts'));
  });

  test('without the overlay in the release it fails saying so, and the card shows it', async () => {
    const w = world({ overlay: false });
    const exit = await Effect.runPromiseExit(w.frontend.build(() => undefined));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain('OverlayMissing');
    expect(w.fake.calls).toEqual([]);
    const card = await Effect.runPromise(w.frontend.status);
    expect([card.state, card.error]).toEqual(['failed', NOT_IN_RELEASE]);
    expect(card.error).toBe('the T3 frontend overlay is not in this release yet');
  });

  test('builds into a folder of its own, switches `current` to it and records it', async () => {
    const w = world();
    building(w, 'ok');
    const steps: string[] = [];
    const key = await Effect.runPromise(w.frontend.build((text) => steps.push(text)));
    expect(key).toEqual({ t3: '0.1.16', release: 'nope' });
    const call = w.fake.calls[0];
    expect(call?.cmd.slice(1)).toEqual([
      join(w.release, 'apps', 't3-frontend', 'build.ts'),
      '--tag',
      'v0.1.16',
      '--out',
      join(w.data, 't3-frontend', 'builds', '0.1.16_nope.partial'),
      '--cache',
      join(w.data, 't3-frontend', 'cache'),
    ]);
    expect(current(w)).toBe('0.1.16_nope');
    expect(readFileSync(join(w.data, 't3-frontend', 'current', 'index.html'), 'utf8')).toBe('built for v0.1.16');
    expect(state(w).good).toMatchObject({ t3: '0.1.16', release: 'nope', id: '0.1.16_nope' });
    expect(state(w).building).toBeNull();
    expect(existsSync(join(w.data, 't3-frontend', 'builds', '0.1.16_nope.partial'))).toBe(false);
    expect(steps[0]).toContain('0.1.16');
    expect((await Effect.runPromise(w.frontend.status)).state).toBe('ready');
  });

  test('a failed build keeps the one served, records why and is not started again by the loop', async () => {
    const w = world({ versions: ['0.1.9'] });
    building(w, 'ok');
    await Effect.runPromise(w.frontend.build(() => undefined));
    expect(current(w)).toBe('0.1.9_nope');
    const next = pinned(w, '0.1.10', 'fails');
    const exit = await Effect.runPromiseExit(next.frontend.build(() => undefined));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(current(w)).toBe('0.1.9_nope'); // still the good one
    expect(state(w).failed?.why).toContain('out of memory');
    expect(existsSync(join(w.data, 't3-frontend', 'builds', '0.1.10_nope'))).toBe(false);
    await Effect.runPromise(next.frontend.check);
    expect(next.fake.enqueued).toEqual([]); // the failed key waits for a person
    const card = await Effect.runPromise(next.frontend.status);
    expect([card.state, card.t3, card.wanted]).toEqual(['failed', '0.1.9', '0.1.10']);
    expect(card.error).toContain('out of memory');
  });

  test('a build that wrote no page is a failure', async () => {
    const w = world();
    building(w, 'no page');
    const exit = await Effect.runPromiseExit(w.frontend.build(() => undefined));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain('no index.html');
    expect(existsSync(join(w.data, 't3-frontend', 'current'))).toBe(false);
  });

  test('keeps the new build and the one before it, nothing older', async () => {
    const w = world();
    for (const version of ['0.1.1', '0.1.2', '0.1.3']) {
      await Effect.runPromise(pinned(w, version, 'ok').frontend.build(() => undefined));
    }
    expect(readdirSync(join(w.data, 't3-frontend', 'builds')).sort()).toEqual(['0.1.2_nope', '0.1.3_nope']);
    expect(current(w)).toBe('0.1.3_nope');
  });

  test('keeps the build script’s cache of the built tag only', async () => {
    const w = world();
    const cache = join(w.data, 't3-frontend', 'cache');
    for (const folder of ['work/v0.1.1', 'work/v0.1.2', 'builds/v0.1.1-abc', 'builds/v0.1.2-abc', 'lock']) {
      mkdirSync(join(cache, folder), { recursive: true });
    }
    await Effect.runPromise(pinned(w, '0.1.2', 'ok').frontend.build(() => undefined));
    expect([
      readdirSync(join(cache, 'work')),
      readdirSync(join(cache, 'builds')),
      existsSync(join(cache, 'lock')),
    ]).toEqual([['v0.1.2'], ['v0.1.2-abc'], true]);
  });
});

describe('the loop’s check', () => {
  test('asks for a build once the version is known and nothing serves it', async () => {
    const w = world();
    await Effect.runPromise(w.frontend.check);
    expect(w.fake.enqueued).toEqual([{ kind: 't3-frontend', data: { why: 'scheduled' } }]);
  });

  test('asks for nothing before an agent has reported its T3, where it is not served, or when it is built', async () => {
    const quiet = world({ versions: [] });
    await Effect.runPromise(quiet.frontend.check);
    const off = world({ port: 0 });
    await Effect.runPromise(off.frontend.check);
    const built = world();
    building(built, 'ok');
    await Effect.runPromise(built.frontend.build(() => undefined));
    await Effect.runPromise(built.frontend.check);
    expect([quiet.fake.enqueued, off.fake.enqueued, built.fake.enqueued]).toEqual([[], [], []]);
  });

  test('a person’s rebuild always asks', async () => {
    const w = world();
    building(w, 'ok');
    await Effect.runPromise(w.frontend.build(() => undefined));
    const ref = await Effect.runPromise(w.frontend.rebuild);
    expect(ref.id).toStartWith('t3-frontend');
    expect(w.fake.enqueued.at(-1)).toEqual({ kind: 't3-frontend', data: { why: 'from the hub' } });
  });

  test('says off where the cluster does not serve it', async () => {
    const card = await Effect.runPromise(world({ port: 0 }).frontend.status);
    expect([card.state, card.url]).toEqual(['off', '']);
  });
});
