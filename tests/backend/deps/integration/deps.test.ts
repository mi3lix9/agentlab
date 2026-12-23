// The daily dependency upgrade: the 7-day grace per source, the base (the deployed release with the accepted overlay),
// the overlay it accepts, and the run checked on this machine (its commands answered by a fake here): the tests a
// change affects one folder at a time, attribution before any hold, the bisect that holds back only what fails, a run
// that a second trigger joins.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '#backend/src/core/host-context.ts';
import {
  buildCandidate,
  bunCandidate,
  GIT_SUMS,
  GRACE_MS,
  imageCandidate,
  npmCandidate,
  type Sources,
} from '#backend/src/features/deps/utils/sources.ts';
import { DepsTreeService } from '#backend/src/features/deps/tree.service.ts';
import { DepsUpgradeService, type DepsUpgrade } from '#backend/src/features/deps/upgrade.service.ts';
import {
  baseTree,
  capped,
  depsTitle,
  sandboxed,
  type Candidate,
  type DepsEnv,
  type Report,
} from '#backend/src/features/deps/utils/upgrade.ts';
import { CHECKS, liveHolds, pinned, pinsAt, type DepsHold as Held } from '@agentlab/platform/releases/held';
import { depsRun, heldUpdates } from '#backend/src/features/deps/utils/held.ts';
import { HostContext } from '#backend/src/core/host-context.ts';
import { fakeHost, rejection, type Fake } from '#tests/backend/support/host/helpers.ts';
import { REPO } from '#tests/support/repo.ts';
import { Effect, Layer } from 'effect';

const files = Effect.runSync(DepsTreeService.make);
const versionsOf = (root: string) => Effect.runSync(files.versionsOf(root));
const prepare = (env: DepsEnv, set: readonly Candidate[]) => Effect.runSync(files.prepare(env, set));
const copyDepFiles = (from: string, to: string): void => {
  Effect.runSync(files.copyDepFiles(from, to));
};
const accept = (env: DepsEnv, passing: string): void => {
  Effect.runSync(files.accept(env, passing));
};
const releaseCommit = (release: string) => Effect.runSync(files.releaseCommit(release));

// The upgrade service over a host whose commands a test answers.
const upgrading = <A, E>(host: Host, use: (u: DepsUpgrade) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(DepsUpgradeService), use).pipe(
      Effect.provide(DepsUpgradeService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
    ),
  );
const depsUpgrade = (host: Host, env: DepsEnv) => upgrading(host, (u) => u.upgrade(env));
const candidates = (host: Host, env: DepsEnv, held: Record<string, Held>, release: string) =>
  upgrading(host, (u) => u.candidates(env, held, release));

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const NOW = Date.parse('2026-12-03T00:00:00Z');
const daysAgo = (d: number): string => new Date(NOW - d * 86_400_000).toISOString();

interface Release {
  tag_name: string;
  published_at: string;
  prerelease?: boolean;
  assets?: { name: string; digest: string }[];
}

// Feeds answering from tables: npm packuments' `time`, GitHub releases per repo, and image registries that know the
// `repo:tag`s listed (each behind an anonymous-token challenge, as Docker Hub and GHCR are).
function sources(
  npm: Record<string, Record<string, string>>,
  releases: Record<string, Release[]> = {},
  tags: string[] = [],
): Sources {
  const json = (body: unknown, headers: Record<string, string> = {}): Response =>
    Response.json(body, { status: 200, headers });
  return {
    npm: 'https://npm.test',
    github: 'https://gh.test',
    node: 'https://node.test',
    pypi: 'https://pypi.test',
    fetch: (url, init) => {
      if (url.startsWith('https://npm.test/')) {
        const name = decodeURIComponent(url.slice('https://npm.test/'.length));
        const time = npm[name];
        return Promise.resolve(time ? json({ time }) : new Response('not found', { status: 404 }));
      }
      const repo = /^https:\/\/gh\.test\/repos\/([^/]+\/[^/]+)\/releases/.exec(url)?.[1];
      if (repo) {
        const list = (releases[repo] ?? []).map((r) => ({ prerelease: false, draft: false, assets: [], ...r }));
        return Promise.resolve(json(list));
      }
      if (url.startsWith('https://auth.test/token')) return Promise.resolve(json({ token: 'anon' }));
      const manifest = /^https:\/\/[^/]+\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
      if (manifest) {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth !== 'Bearer anon') {
          const challenge = 'Bearer realm="https://auth.test/token",service="registry.test"';
          return Promise.resolve(new Response('', { status: 401, headers: { 'www-authenticate': challenge } }));
        }
        const ref = `${manifest[1]}:${manifest[2]}`;
        if (!tags.includes(ref)) return Promise.resolve(new Response('', { status: 404 }));
        const digest = `sha256:${Bun.hash(ref).toString(16).padStart(64, '0')}`;
        return Promise.resolve(new Response('', { status: 200, headers: { 'docker-content-digest': digest } }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    },
  };
}

describe('sources take only what is a week old', () => {
  test('npm: the newest stable past the grace, Drizzle on its rc line', async () => {
    const src = sources({
      zod: {
        created: daysAgo(900),
        '4.6.7': daysAgo(30),
        '4.7.0': daysAgo(9),
        '4.8.0': daysAgo(2),
        '5.0.0-beta.1': daysAgo(20),
      },
      'drizzle-orm': {
        '1.0.0-rc.1': daysAgo(40),
        '1.0.0-rc.2': daysAgo(10),
        '1.0.0-rc.3': daysAgo(1),
        '0.45.0': daysAgo(8),
      },
    });
    expect(await npmCandidate(src, 'zod', '4.6.7', NOW)).toBe('4.7.0');
    expect(await npmCandidate(src, 'zod', '4.7.0', NOW)).toBeUndefined();
    expect(await npmCandidate(src, 'drizzle-orm', '1.0.0-rc.1', NOW)).toBe('1.0.0-rc.2');
    expect(NOW - Date.parse(daysAgo(7))).toBe(GRACE_MS);
  });

  test('Bun: its GitHub releases', async () => {
    const src = sources(
      {},
      {
        'oven-sh/bun': [
          { tag_name: 'bun-v1.4.5', published_at: daysAgo(14) },
          { tag_name: 'bun-v1.4.6', published_at: daysAgo(8) },
          { tag_name: 'bun-v1.5.0', published_at: daysAgo(3) },
        ],
      },
    );
    expect(await bunCandidate(src, '1.4.5', NOW)).toBe('1.4.6');
  });
});

// The Files app's feed as it was on 2026-12-03: a stable a week out, betas beside it, a newer stable too fresh.
const FILEBROWSER: Release[] = [
  { tag_name: 'v2.3.0-stable', published_at: daysAgo(2) },
  { tag_name: 'v2.2.0-beta', published_at: daysAgo(9) },
  { tag_name: 'v2.1.0-stable', published_at: daysAgo(9) },
  { tag_name: 'v2.1.6-beta', published_at: daysAgo(13) },
  { tag_name: 'v2.0.2-stable', published_at: daysAgo(41) },
];

describe('images and build pins', () => {
  test('the Files app moves to the newest stable a week old, in the tag shape it runs, once its registry has it', async () => {
    const registry = ['gtstef/filebrowser:2.1.0-stable', 'gtstef/filebrowser:2.3.0-stable'];
    const src = sources({}, { 'gtsteffaniak/filebrowser': FILEBROWSER }, registry);
    const pin = 'gtstef/filebrowser:2.0.2-stable';
    expect(await imageCandidate(src, 'filebrowser', pin, NOW)).toBe('gtstef/filebrowser:2.1.0-stable');
    expect(await imageCandidate(src, 'filebrowser', pin, NOW + 6 * 86_400_000)).toBe('gtstef/filebrowser:2.3.0-stable');
    expect(await imageCandidate(src, 'filebrowser', 'gtstef/filebrowser:2.1.0-stable', NOW)).toBeUndefined();
    // released but not pushed yet: nothing to move to
    const unpublished = sources({}, { 'gtsteffaniak/filebrowser': FILEBROWSER }, []);
    expect(await imageCandidate(unpublished, 'filebrowser', pin, NOW)).toBeUndefined();
  });

  test('an image pinned by digest gets the new tag’s digest; Valkey’s plain releases map to its alpine tags', async () => {
    const src = sources(
      {},
      {
        'aldinokemal/go-whatsapp-web-multidevice': [
          { tag_name: 'v9.12.0', published_at: daysAgo(8) },
          { tag_name: 'v9.13.0-rc.1', published_at: daysAgo(8), prerelease: true },
        ],
        'valkey-io/valkey': [
          { tag_name: '9.2.1', published_at: daysAgo(12) },
          { tag_name: '9.3.0', published_at: daysAgo(1) },
        ],
      },
      ['aldinokemal/go-whatsapp-web-multidevice:v9.12.0', 'library/valkey:9.2.1-alpine'],
    );
    const gowa = 'ghcr.io/aldinokemal/go-whatsapp-web-multidevice:v9.11.0@sha256:' + 'b'.repeat(64);
    expect(await imageCandidate(src, 'gowa', gowa, NOW)).toMatch(
      /^ghcr\.io\/aldinokemal\/go-whatsapp-web-multidevice:v9\.12\.0@sha256:[0-9a-f]{64}$/,
    );
    expect(await imageCandidate(src, 'valkey', 'valkey:9.2.0-alpine', NOW)).toBe('valkey:9.2.1-alpine');
  });

  test('Node moves only to a stable release, in its Debian variant, never to an alpha', async () => {
    const index = [
      { version: 'v27.0.0-alpha.0.2.0', date: daysAgo(9).slice(0, 10) },
      { version: 'v26.14.0-rc.1', date: daysAgo(12).slice(0, 10) },
      { version: 'v26.13.2', date: daysAgo(10).slice(0, 10) },
      { version: 'v26.13.1', date: daysAgo(40).slice(0, 10) },
    ];
    const base = sources({}, {}, [
      'library/node:27.0.0-alpha.0.2.0-bookworm',
      'library/node:26.14.0-rc.1-bookworm',
      'library/node:26.13.2-bookworm',
    ]);
    const src: Sources = {
      ...base,
      fetch: (url, init) =>
        url === 'https://node.test/index.json' ? Promise.resolve(Response.json(index)) : base.fetch(url, init),
    };
    expect(await buildCandidate(src, 'node', 'node:26.13.1-bookworm', NOW)).toBe('node:26.13.2-bookworm');
  });

  test('pctx comes with its archive checksum, from the release', async () => {
    const src = sources(
      {},
      {
        'portofcontext/pctx': [
          {
            tag_name: 'v1.1.0',
            published_at: daysAgo(10),
            assets: [{ name: 'pctx-x86_64-unknown-linux-gnu.tar.gz', digest: `sha256:${'c'.repeat(64)}` }],
          },
          { tag_name: 'pctx_executor-v0.5.0', published_at: daysAgo(10) },
        ],
      },
    );
    expect(await buildCandidate(src, 'pctx', `1.0.0@sha256:${'a'.repeat(64)}`, NOW)).toBe(
      `1.1.0@sha256:${'c'.repeat(64)}`,
    );
  });

  test('codebase-memory-mcp moves on by itself: its newest release past the grace, with its static build’s checksum', async () => {
    const asset = (sum: string) => [
      { name: 'codebase-memory-mcp-linux-amd64.tar.gz', digest: `sha256:${'f'.repeat(64)}` },
      { name: 'codebase-memory-mcp-linux-amd64-portable.tar.gz', digest: `sha256:${sum.repeat(64)}` },
    ];
    const src = sources(
      {},
      {
        'DeusData/codebase-memory-mcp': [
          { tag_name: 'v0.14.0', published_at: daysAgo(3), assets: asset('e') },
          { tag_name: 'v0.13.1-rc1', published_at: daysAgo(8), prerelease: true, assets: asset('c') },
          { tag_name: 'v0.13.0', published_at: daysAgo(9), assets: asset('d') },
          { tag_name: 'v0.12.1', published_at: daysAgo(50), assets: asset('a') },
        ],
      },
    );
    const pinned = `0.12.1@sha256:${'a'.repeat(64)}`;
    expect(await buildCandidate(src, 'codebase-memory-mcp', pinned, NOW)).toBe(`0.13.0@sha256:${'d'.repeat(64)}`);
    expect(await buildCandidate(src, 'codebase-memory-mcp', `0.13.0@sha256:${'d'.repeat(64)}`, NOW)).toBeUndefined();
  });

  test('rtk-oss moves on by itself: its newest stable release past the grace, with the OSS static build’s checksum', async () => {
    const asset = (sum: string) => [
      { name: 'rtk-x86_64-unknown-linux-musl.tar.gz', digest: `sha256:${'f'.repeat(64)}` },
      { name: 'rtk-oss-x86_64-unknown-linux-musl.tar.gz', digest: `sha256:${sum.repeat(64)}` },
    ];
    const src = sources(
      {},
      {
        'rtk-ai/rtk': [
          { tag_name: 'v1.5.0', published_at: daysAgo(3), assets: asset('e') },
          { tag_name: 'dev-1.4.0-rc.718', published_at: daysAgo(9), prerelease: true, assets: asset('c') },
          { tag_name: 'v1.4.0', published_at: daysAgo(9), assets: asset('d') },
          { tag_name: 'v1.3.0', published_at: daysAgo(50), assets: asset('a') },
        ],
      },
    );
    const pinned = `1.3.0@sha256:${'a'.repeat(64)}`;
    expect(await buildCandidate(src, 'rtk-oss', pinned, NOW)).toBe(`1.4.0@sha256:${'d'.repeat(64)}`);
    expect(await buildCandidate(src, 'rtk-oss', `1.4.0@sha256:${'d'.repeat(64)}`, NOW)).toBeUndefined();
  });

  test('simbox moves to the newest commit past the grace, never back to an older one', async () => {
    const commits = [
      { sha: 'c3', commit: { committer: { date: daysAgo(1) } } },
      { sha: 'c2', commit: { committer: { date: daysAgo(9) } } },
      { sha: 'c1', commit: { committer: { date: daysAgo(40) } } },
    ];
    const src: Sources = {
      ...sources({}),
      fetch: (url) =>
        Promise.resolve(
          Response.json(url === 'https://gh.test/repos/anshpay/simbox/commits?per_page=100' ? commits : []),
        ),
    };
    expect(await buildCandidate(src, 'simbox', 'c1', NOW)).toBe('c2');
    expect(await buildCandidate(src, 'simbox', 'c2', NOW)).toBeUndefined();
    expect(await buildCandidate(src, 'simbox', 'c3', NOW)).toBeUndefined(); // newer than the aged one: kept
    expect(await buildCandidate(src, 'simbox', 'gone', NOW)).toBe('c2');
  });

  // answers the project's published checksum lists (url -> text), git's tags and ttyd's releases, else as `sources` does
  function withLists(lists: Record<string, string>, tags: { name: string; days: number }[] = []): Sources {
    const base = sources({}, { 'tsl0922/ttyd': [{ tag_name: '1.7.8', published_at: daysAgo(10) }] });
    return {
      ...base,
      fetch: (url, init) => {
        const list = lists[url];
        if (list !== undefined) return Promise.resolve(new Response(list));
        if (url === 'https://gh.test/repos/git/git/tags?per_page=100')
          return Promise.resolve(Response.json(tags.map((t) => ({ name: t.name, commit: { sha: `sha-${t.name}` } }))));
        const commit = /^https:\/\/gh\.test\/repos\/git\/git\/commits\/sha-(.+)$/.exec(url)?.[1];
        const tag = tags.find((t) => t.name === commit);
        if (tag) return Promise.resolve(Response.json({ commit: { committer: { date: daysAgo(tag.days) } } }));
        return base.fetch(url, init);
      },
    };
  }
  const GIT_LIST = (file: string, sum: string): string =>
    `-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n${sum}  ${file}\n${'0'.repeat(64)}  git-1.0.0.tar.xz\n`;

  test('git moves on with the checksum kernel.org lists for its tarball, and none is taken without one', async () => {
    const tags = [{ name: 'v2.52.0', days: 10 }];
    const sum = 'a'.repeat(64);
    const listed = withLists({ [GIT_SUMS]: GIT_LIST('git-2.52.0.tar.xz', sum) }, tags);
    expect(await buildCandidate(listed, 'git', `2.50.1@sha256:${'b'.repeat(64)}`, NOW)).toBe(`2.52.0@sha256:${sum}`);
    const unlisted = withLists({ [GIT_SUMS]: GIT_LIST('git-2.51.0.tar.xz', sum) }, tags);
    expect(await buildCandidate(unlisted, 'git', `2.50.1@sha256:${'b'.repeat(64)}`, NOW)).toBeUndefined();
    expect(await buildCandidate(withLists({}, tags), 'git', `2.50.1@sha256:${'b'.repeat(64)}`, NOW)).toBeUndefined();
  });

  test('a git pin from before checksums is offered again with its own version’s, and a checked one stays', async () => {
    const sum = 'c'.repeat(64);
    const src = withLists({ [GIT_SUMS]: GIT_LIST('git-2.50.1.tar.xz', sum) });
    expect(await buildCandidate(src, 'git', '2.50.1', NOW)).toBe(`2.50.1@sha256:${sum}`);
    expect(await buildCandidate(src, 'git', `2.50.1@sha256:${sum}`, NOW)).toBeUndefined();
  });

  test('ttyd moves on with the checksum its release lists for the x86_64 binary, and an old pin gets one', async () => {
    const url = (v: string): string => `https://github.com/tsl0922/ttyd/releases/download/${v}/SHA256SUMS`;
    const list = (sum: string): string => `${'0'.repeat(64)}  ttyd.aarch64\n${sum}  ttyd.x86_64\n`;
    const src = withLists({ [url('1.7.8')]: list('d'.repeat(64)), [url('1.7.7')]: list('e'.repeat(64)) });
    expect(await buildCandidate(src, 'ttyd', `1.7.7@sha256:${'e'.repeat(64)}`, NOW)).toBe(
      `1.7.8@sha256:${'d'.repeat(64)}`,
    );
    expect(await buildCandidate(src, 'ttyd', `1.7.8@sha256:${'d'.repeat(64)}`, NOW)).toBeUndefined();
    const same = withLists({ [url('1.7.7')]: list('e'.repeat(64)) });
    expect(await buildCandidate(same, 'ttyd', '1.7.8', NOW)).toBeUndefined(); // no list for it: no checksum-less pin
  });

  test('every build pin in versions.json has a source that moves it on', async () => {
    const pinned = JSON.parse(readFileSync(join(REPO, 'versions.json'), 'utf8')) as {
      builds: Record<string, string>;
    };
    const asked: string[] = [];
    const src: Sources = {
      ...sources({}),
      fetch: (url) => {
        asked.push(url);
        return Promise.resolve(Response.json([]));
      },
    };
    for (const [name, current] of Object.entries(pinned.builds)) {
      asked.length = 0;
      await buildCandidate(src, name, current, NOW).catch(() => undefined);
      expect({ name, asked: asked.length > 0 }).toEqual({ name, asked: true });
    }
  });
});

// A release folder, named for its commit: the workspace's manifests, its lock, Bun's version and the third-party pins.
function release(commit = COMMIT): string {
  const root = join(mkdtempSync(join(tmpdir(), 'release-')), `${commit}-5a8753938ad2`);
  const write = (rel: string, text: string): void => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('package.json', JSON.stringify({ name: 'agentlab', devDependencies: { oxlint: '1.95.0' } }));
  write(
    'packages/queue/package.json',
    JSON.stringify({ dependencies: { bullmq: '6.7.10', '@agentlab/log': 'workspace:*' } }),
  );
  write(
    'versions.json',
    `${JSON.stringify(
      { images: { filebrowser: 'gtstef/filebrowser:2.0.2-stable', valkey: 'valkey/valkey:9.2.0-alpine' }, builds: {} },
      null,
      2,
    )}\n`,
  );
  write('apps/host/package.json', JSON.stringify({ dependencies: { bullmq: '6.7.9', zod: '4.6.7' } }));
  write('tests/host/app/integration/queue.test.ts', '');
  write('tests/arch/boundaries/unit/boundaries.test.ts', '');
  write('bun.lock', '{}\n');
  write('.bun-version', '1.4.5\n');
  return root;
}

test('the typecheck runs capped in the agents’ pool, unable to reach the network, stopped when it runs long', () => {
  const argv = sandboxed(
    '/data/state/deps/sandbox-root',
    '/data/state/deps/scratch',
    '/data/state/deps/bun/1.4.6/bun-linux-x64/bun',
    '.',
    ['run', 'typecheck'],
  );
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  for (const p of [
    'Slice=agentlab.slice',
    'MemoryMax=3G',
    'MemorySwapMax=0',
    'RuntimeMaxSec=900',
    'CPUWeight=20',
    'PrivateNetwork=yes',
    'ProtectSystem=strict',
    'RootDirectory=/data/state/deps/sandbox-root',
    'NoNewPrivileges=yes',
    'SystemCallFilter=@system-service @pkey',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'BindPaths=/data/state/deps/scratch:/run/deps-check',
    'BindReadOnlyPaths=/data/state/deps/bun/1.4.6/bun-linux-x64:/run/deps-bun',
    'WorkingDirectory=/run/deps-check',
  ]) {
    expect(props).toContain(p);
  }
  // root, as the tests run in CI (they chown to the agent's uid): no unit user, only the capabilities that needs
  expect(props.some((p) => p.startsWith('DynamicUser') || p.startsWith('User='))).toBe(false);
  expect(props.find((p) => p.startsWith('CapabilityBoundingSet='))).toBe(
    'CapabilityBoundingSet=CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_SETUID CAP_SETGID',
  );
  expect(argv).toContain('PATH=/run/deps-bun:/usr/local/bin:/usr/bin:/bin');
  expect(argv.slice(-4)).toEqual(['/usr/bin/env', '/run/deps-bun/bun', 'run', 'typecheck']);
  expect(argv).not.toContain('--quiet'); // systemd says how a unit that printed nothing ended
  // the install needs the network: a scope of its own, capped the same way
  expect(argv[1]).toBe('--unit=agentlab-deps-check'); // one at a time, and stopped when a new run starts
  expect(capped(['bun', 'install'])).toEqual([
    'systemd-run',
    '--quiet',
    '--scope',
    '--unit=agentlab-deps-install',
    '--collect',
    '--slice=agentlab.slice',
    ...['MemoryHigh=2560M', 'MemoryMax=3G', 'MemorySwapMax=0', 'CPUWeight=20', 'RuntimeMaxSec=1800'].flatMap((p) => [
      '-p',
      p,
    ]),
    'bun',
    'install',
  ]);
});

test('a sandbox is root in a / of its own: only the system, the scratch copy, Bun and Valkey, never the data folder, secrets or sockets', () => {
  const root = '/data/state/deps/sandbox-root';
  const argv = sandboxed(
    root,
    '/data/state/deps/scratch',
    '/opt/agentlab/bun/1.4.5/bun',
    '.',
    ['test'],
    '/opt/agentlab/valkey/valkey-server',
  );
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  const value = (name: string): string[] =>
    props.filter((p) => p.startsWith(`${name}=`)).map((p) => p.slice(name.length + 1));
  expect(value('RootDirectory')).toEqual([root]);
  // what it has of the host: the system read-only, a few files of /etc, and what is bound for it
  const binds = [...value('BindReadOnlyPaths'), ...value('BindPaths')].map((b) => b.split(':')[0] ?? '');
  const seen = (path: string): boolean => binds.some((b) => b.replace(/^-/, '') === path || path.startsWith(`${b}/`));
  for (const path of [
    '/usr/bin/git',
    '/etc/passwd',
    '/etc/ssl/certs',
    '/data/state/deps/scratch',
    '/opt/agentlab/bun/1.4.5',
  ])
    expect(seen(path)).toBe(true);
  // never the data folder, secrets, the agents, the Windows drives, the sockets, or anything of /etc not listed
  for (const path of [
    '/data',
    '/opt/homelab',
    '/mnt',
    '/var',
    '/run/docker.sock',
    '/run/systemd/private',
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/ssh',
    '/etc/sudoers',
    '/etc/sudoers.d',
    '/etc/agentlab',
  ])
    expect(seen(path)).toBe(false);
  expect(binds).not.toContain('/etc'); // a /etc of its own, empty but for them
  expect(props).toContain('TemporaryFileSystem=/etc:ro');
  // and nothing it does is writable but its scratch copy and private /tmp
  expect(props).toContain('ProtectSystem=strict');
  expect(props).toContain('ProtectHome=yes');
  expect(props).toContain('PrivateTmp=yes');
  expect(props).toContain('PrivateNetwork=yes');
});

test('a test run on a real Valkey gets one of its own inside its sandbox, on a socket in its own /tmp', () => {
  const argv = sandboxed('/d', '/s', '/b/bun', '.', ['test', 'apps/host'], '/opt/agentlab/valkey/valkey-server');
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  expect(props).toContain('BindReadOnlyPaths=/opt/agentlab/valkey:/run/deps-valkey');
  expect(props).toContain('PrivateNetwork=yes');
  expect(argv).toContain('AGENTLAB_TEST_QUEUE=/tmp/deps-queue.sock');
  const program = argv.slice(argv.indexOf('/usr/bin/env'));
  expect(program.slice(0, 3)).toEqual(['/usr/bin/env', 'sh', '-c']);
  expect(program[3]).toStartWith('/run/deps-valkey/valkey-server --port 0 --unixsocket /tmp/deps-queue.sock');
  expect(program.slice(-3)).toEqual(['/run/deps-bun/bun', 'test', 'apps/host']);
  expect(sandboxed('/d', '/s', '/b/bun', '.', ['test', 'apps/host'])).not.toContain('sh');
});

test('a test run that installs packages has the run’s Bun cache to write, as the sandbox has no network', () => {
  const argv = sandboxed('/d', '/s', '/b/bun', '.', ['test', 'apps/host'], '', '/data/state/deps/bun-cache');
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  expect(props).toContain('BindPaths=/data/state/deps/bun-cache:/run/deps-bun-cache');
  expect(argv).toContain('BUN_INSTALL_CACHE_DIR=/run/deps-bun-cache');
  const without = sandboxed('/d', '/s', '/b/bun', '.', ['test', 'apps/host']);
  expect(without.some((a) => a.includes('bun-cache'))).toBe(false);
});

test('pinned versions across the workspace, the highest where two differ; links and the web app are not ours to move', () => {
  const root = release();
  mkdirSync(join(root, 'apps/web'));
  writeFileSync(join(root, 'apps/web/package.json'), JSON.stringify({ dependencies: { react: '19.4.0' } }));
  expect(Object.fromEntries(pinned(root))).toEqual({ oxlint: '1.95.0', bullmq: '6.7.10', zod: '4.6.7' });
  expect(versionsOf(root).images['valkey']).toBe('valkey/valkey:9.2.0-alpine');
});

const OVERLAY_TS = join(REPO, 'apps', 'agentctl', 'launcher', 'overlay.ts');

// A run's base: the fixture copied into the run's base folder.
function withBase(env: DepsEnv, root = release()): DepsEnv {
  cpSync(root, baseTree(env), { recursive: true });
  return env;
}

test('the scratch copy gets the set applied to every manifest and pin', () => {
  const env = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    valkey: '',
  });
  const scratch = prepare(env, [
    { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
    { kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' },
    { kind: 'build', name: 'git', from: '2.50.1', to: '2.52.0' },
  ]);
  const host = JSON.parse(readFileSync(join(scratch, 'apps/host/package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  expect(host.dependencies).toEqual({ bullmq: '6.8.0', zod: '4.6.7' });
  expect(versionsOf(scratch)).toEqual({
    images: { filebrowser: 'gtstef/filebrowser:2.0.2-stable', valkey: 'valkey/valkey:9.2.1-alpine' },
    builds: { git: '2.52.0' },
  });
  // one pin per line, as the shell scripts read them (image/build-args)
  expect(readFileSync(join(scratch, 'versions.json'), 'utf8')).toContain(
    '\n    "valkey": "valkey/valkey:9.2.1-alpine"\n',
  );
  // the base itself is never written to
  expect(versionsOf(baseTree(env)).images['valkey']).toBe('valkey/valkey:9.2.0-alpine');
});

test('a second accepted run keeps what the first one took: the overlay is all the passing files differ from the commit by', () => {
  // the second run's base: the commit's own files kept in BASE by overlay.ts, the first run's upgrades on top
  const env: DepsEnv = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    valkey: '',
  });
  const kept = join(baseTree(env), '.deps-base');
  copyDepFiles(baseTree(env), kept);
  writeFileSync(join(kept, 'bun.lock'), '{"commit": true}\n');
  writeFileSync(join(kept, '.bun-version'), '1.4.4\n');
  const first = prepare(env, [
    { kind: 'image', name: 'filebrowser', from: 'a', to: 'gtstef/filebrowser:2.1.0-stable' },
    { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
  ]);
  for (const rel of ['packages/queue/package.json', 'apps/host/package.json', 'versions.json']) {
    writeFileSync(join(baseTree(env), rel), readFileSync(join(first, rel)));
  }
  // the second run moves only zod
  const passing = join(env.dir, 'passing');
  copyDepFiles(prepare(env, [{ kind: 'npm', name: 'zod', from: '4.6.7', to: '4.7.0' }]), passing);
  accept(env, passing);
  expect(JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
    baseLock: createHash('sha256').update('{"commit": true}\n').digest('hex'),
    npm: { bullmq: '6.8.0', zod: '4.7.0' },
    bun: '1.4.5',
    images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
    builds: {},
  });
  // a base with no overlay applied is the commit's own files
  const plain = withBase({ ...env, dir: mkdtempSync(join(tmpdir(), 'deps-')) });
  copyDepFiles(
    prepare(plain, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' }]),
    passing,
  );
  accept(plain, passing);
  expect(JSON.parse(readFileSync(join(plain.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
    baseLock: createHash('sha256').update('{}\n').digest('hex'),
    npm: {},
    bun: null,
    images: { valkey: 'valkey/valkey:9.2.1-alpine' },
  });
});

test("an upgrade that lands on the commit's version still reaches an install whose own pin was older", () => {
  // the install pins valkey 9.1.0 (state/deps/pins.json, applied to the base); the commit is at 9.2.0
  const env: DepsEnv = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    valkey: '',
  });
  const kept = join(baseTree(env), '.deps-base');
  copyDepFiles(baseTree(env), kept);
  const pins = versionsOf(baseTree(env));
  writeFileSync(
    join(baseTree(env), 'versions.json'),
    `${JSON.stringify({ ...pins, images: { ...pins.images, valkey: 'valkey/valkey:9.1.0-alpine' } }, null, 2)}\n`,
  );
  const passing = join(env.dir, 'passing');
  copyDepFiles(prepare(env, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.0-alpine' }]), passing);
  accept(env, passing);
  const got = JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8')) as { images: object };
  expect(got.images).toEqual({ valkey: 'valkey/valkey:9.2.0-alpine' });
});

// This machine's commands, answered: scripts/ci/affected.ts selects `tests`; a folder's tests are red while its tree
// pins any of `bad` (tests/host's only), red everywhere for `baseRed`, red the first time only for `flaky`.
interface Behavior {
  tests?: string;
  bad?: Record<string, string>;
  baseRed?: string[];
  flaky?: string[];
}

function machine(b: Behavior = {}): Fake['answer'] {
  const ran = new Set<string>();
  return (cmd, opts) => {
    if (cmd.includes('--deps-dirs'))
      return { code: 0, out: `a dependency change\n  tests=${b.tests ?? 'tests/host'}\n` };
    if (cmd.at(-1) === '--frozen-lockfile') mkdirSync(join(String(opts.cwd), 'node_modules'), { recursive: true });
    if (cmd.at(-4) !== 'test') return { code: 0, out: '' };
    const folder = (cmd.at(-1) ?? '').replace(/^\.\//, '');
    const tree = String(opts.cwd ?? '');
    const v = versionsOf(tree);
    const pins = new Set([...pinned(tree), ...Object.entries(v.images)].map(([n, x]) => `${n}@${x}`));
    const broken = Object.entries(b.bad ?? {}).find(([n, x]) => pins.has(`${n}@${x}`))?.[0];
    if (folder === 'tests/host' && broken)
      return { code: 1, out: `(pass) fine\n(fail) ${broken} broke the queue tests` };
    if (b.baseRed?.includes(folder)) return { code: 1, out: `(fail) ${folder} needs docker` };
    const first = !ran.has(folder);
    ran.add(folder);
    return b.flaky?.includes(folder) && first ? { code: 1, out: '(fail) timed out' } : { code: 0, out: '' };
  };
}

// What a run ran besides stopping a killed run's checks, which every run does first.
const checksOf = (fake: Fake): Fake['calls'] => fake.calls.filter((c) => c.cmd[0] !== 'systemctl');

// Each test run: its folder and whether it ran on the copy under check or on the base alone.
const testRuns = (fake: Fake): string[] =>
  fake.calls
    .filter((c) => c.cmd.at(-4) === 'test')
    .map(
      (c) =>
        `${(c.cmd.at(-1) ?? '').replace(/^\.\//, '')} on ${String(c.opts.cwd ?? '').endsWith('/base') ? 'base' : 'set'}`,
    );

const heldIn = (env: DepsEnv): Record<string, Held> =>
  JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
const statusIn = (env: DepsEnv): Record<string, unknown> =>
  JSON.parse(readFileSync(join(env.dir, 'status.json'), 'utf8')) as Record<string, unknown>;

async function reportOf(host: Host, env: DepsEnv): Promise<Report> {
  const got = await depsUpgrade(host, env);
  if (!('report' in got)) throw new Error(`joined ${got.joined}`);
  return got.report;
}

describe('the upgrade, checked on this machine', () => {
  const registry = () =>
    sources(
      {
        bullmq: { '6.7.10': daysAgo(40), '6.8.0': daysAgo(10) },
        zod: { '4.6.7': daysAgo(40), '4.7.0': daysAgo(10) },
        oxlint: { '1.95.0': daysAgo(40) },
      },
      {
        'oven-sh/bun': [{ tag_name: 'bun-v1.4.5', published_at: daysAgo(30) }],
        'gtsteffaniak/filebrowser': FILEBROWSER,
      },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
  const envOf = (fake: Fake, b: Behavior = {}, src = registry(), root = release()): DepsEnv => {
    fake.answer = machine(b);
    return { release: root, dir: join(fake.host.paths.state, 'deps'), sources: src, bun: 'bun', valkey: '' };
  };

  test('all passing together: installed, typechecked and the tests it affects run here, capped, then the overlay', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    const report = await reportOf(fake.host, env);
    expect(report.upgraded.map((c) => `${c.name}@${c.to}`)).toEqual([
      'bullmq@6.8.0',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
    ]);
    expect([report.held, report.flakes, report.deferred]).toEqual([[], [], []]);
    const ran = fake.calls.map((c) => c.cmd.join(' '));
    // first, what a killed run's checks left running is stopped
    expect(ran[0]).toBe('systemctl stop agentlab-deps-check.service agentlab-deps-install.scope');
    // the tests it affects come from the copy's own selector, reading it against the base
    expect(ran.some((c) => c.endsWith(`--deps-dirs ${baseTree(env)} ${join(env.dir, 'scratch')}`))).toBe(true);
    expect(ran.some((c) => c.startsWith('systemd-run --quiet --scope') && c.endsWith('bun install'))).toBe(true);
    expect(
      ran.some((c) => c.startsWith('systemd-run --unit=agentlab-deps-check --wait') && c.endsWith('run typecheck')),
    ).toBe(true);
    // each folder's tests in a capped sandbox of its own, never a whole suite, never git or gh
    const tests = ran.filter((c) => c.includes(' test '));
    expect(tests).toHaveLength(1);
    expect(tests[0]).toMatch(
      /^systemd-run --unit=agentlab-deps-check --wait .*RuntimeMaxSec=900.* test --timeout 30000 \.\/tests\/host$/,
    );
    expect(ran.filter((c) => /^(git|gh) /.test(c))).toEqual([]);
    const overlay = join(env.dir, 'overlay');
    expect(JSON.parse(readFileSync(join(overlay, 'overlay.json'), 'utf8'))).toMatchObject({
      baseLock: createHash('sha256').update('{}\n').digest('hex'),
      npm: { bullmq: '6.8.0', zod: '4.7.0' },
      bun: null,
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
      builds: {},
    });
    for (const left of ['base', 'scratch', 'passing', 'run.json', 'run.lock']) {
      expect(existsSync(join(env.dir, left))).toBe(false);
    }
    expect(statusIn(env)).toMatchObject({ state: 'done', release: COMMIT, flakes: [], held: [] });
    const events = fake.host.events.list(['deps']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: '3 dependencies upgraded', ok: true });
    expect(events[0]?.detail).toContain(', tested on this machine');
  });

  test('a cluster with no push home or host agent is no failure: the run needs nothing but this machine', async () => {
    const fake = fakeHost();
    expect(fake.host.cluster().updates).not.toHaveProperty('deps_git_home');
    const report = await reportOf(fake.host, envOf(fake));
    expect(report.upgraded).toHaveLength(3);
    expect(fake.host.events.list(['deps'])[0]?.ok).toBe(true);
  });

  test('a red test is attributed first: red on the upgrade twice and green without it holds back only that upgrade', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { bad: { bullmq: '6.8.0' } });
    const report = await reportOf(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.to, c.check])).toEqual([['bullmq', '6.8.0', 'test']]);
    expect(report.flakes).toEqual([]);
    // together, again with the set and on the base alone; then bullmq alone the same way; then zod, zod + filebrowser
    expect(testRuns(fake)).toEqual([
      'tests/host on set',
      'tests/host on set',
      'tests/host on base',
      'tests/host on set',
      'tests/host on set',
      'tests/host on base',
      'tests/host on set',
      'tests/host on set',
    ]);
    // the base is installed once, from its own lock
    expect(fake.calls.filter((c) => c.cmd.join(' ').endsWith('install --frozen-lockfile'))).toHaveLength(1);
    const held = heldIn(env);
    expect(held['npm:bullmq']).toMatchObject({ version: '6.8.0', check: 'test', release: COMMIT });
    expect(held['npm:bullmq']?.log).toContain(
      'tests (tests/host) failed with the upgrade twice and passed without it.',
    );
    expect(held['npm:bullmq']?.log).toContain('(fail) bullmq broke the queue tests');
    expect(statusIn(env)['held']).toEqual([
      {
        kind: 'npm',
        name: 'bullmq',
        from: '6.7.10',
        to: '6.8.0',
        check: 'test',
        why: 'A test failed: bullmq broke the queue tests',
      },
    ]);
    expect(fake.host.events.list(['deps'])[0]).toMatchObject({ title: '2 upgraded, 1 held back', ok: true });
    // the next run on the same release doesn't try it again; once the release moves on (a fix may be in it), it does
    withBase(env);
    const names = async (on: string) => (await candidates(fake.host, env, held, on)).map((c) => c.name);
    expect(await names(COMMIT)).not.toContain('bullmq');
    expect(await names('b'.repeat(40))).toContain('bullmq');
  });

  test('red on the base too is not the upgrade’s: all taken, the test recorded once as a bug to fix', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { tests: 'tests/host tests/arch', baseRed: ['tests/arch'] });
    const report = await reportOf(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(report.held).toEqual([]);
    expect(report.flakes.map((f) => [f.job, f.kind])).toEqual([['tests (tests/arch)', 'base']]);
    expect(testRuns(fake)).toEqual([
      'tests/host on set',
      'tests/arch on set',
      'tests/arch on set',
      'tests/arch on base',
    ]);
    expect(statusIn(env)['flakes']).toEqual([{ job: 'tests (tests/arch)', kind: 'base' }]);
    // the hub's one card for the run reads it through the host API
    expect(depsRun(statusIn(env))).toMatchObject({
      state: 'done',
      upgraded: [{ name: 'bullmq' }, { name: 'zod' }, { name: 'filebrowser' }],
      flakes: [{ job: 'tests (tests/arch)', kind: 'base' }],
    });
    const events = fake.host.events.list(['deps']);
    expect(events[0]).toMatchObject({ title: '3 dependencies upgraded, 1 flaky check to fix', ok: true });
    expect(events[0]?.detail).toContain('tests (tests/arch) fails on this machine without the upgrade too');
  });

  test('a red test run keeps the end of its output in the job’s log: short, without colors, on the first run and on the base', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { tests: 'tests/host tests/arch', baseRed: ['tests/arch'] });
    const steps: string[] = [];
    env.step = (text) => steps.push(text);
    const answer = fake.answer;
    const out = [
      ...Array.from({ length: 40 }, (_, i) => `noise ${i}`),
      '\u001B[31merror: expected 1, received 2\u001B[0m',
      '',
      `(fail) ${'x'.repeat(400)}`,
    ].join('\n');
    fake.answer = (cmd, opts) =>
      cmd.at(-4) === 'test' && cmd.at(-1) === './tests/arch' ? { code: 1, out } : answer(cmd, opts);
    await reportOf(fake.host, env);
    const heading = 'tests (tests/arch) failed, the end of its output:';
    // the first run and the run on the base; the run again with the upgrade says it once, not a third time
    expect(steps.filter((s) => s === heading)).toHaveLength(2);
    const lines = steps.slice(steps.indexOf(heading) + 1, steps.indexOf(heading) + 21);
    expect(lines.every((l) => l.startsWith('| '))).toBe(true);
    expect(lines.slice(0, 2)).toEqual(['| noise 22', '| noise 23']);
    expect(lines.at(-2)).toBe('| error: expected 1, received 2');
    expect(lines.at(-1)).toBe(`| (fail) ${'x'.repeat(233)}…`); // cut at 240 characters
    expect(steps.join('\n')).not.toContain('\u001B');
    expect(steps).not.toContain('| noise 21');
    expect(steps.some((s) => s.includes('tests (tests/host) failed'))).toBe(false);
  });

  test('a red test run keeps why its first failed test failed, not only the summary that names it', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { tests: 'tests/host tests/arch', baseRed: ['tests/arch'] });
    const steps: string[] = [];
    env.step = (text) => steps.push(text);
    const answer = fake.answer;
    const out = [
      'error: expect(received).toBe(expected)',
      'Received: 159',
      '(fail) the template installs',
      ...Array.from({ length: 30 }, (_, i) => `(pass) later ${i}`),
      '1 tests failed:',
      '(fail) the template installs',
    ].join('\n');
    fake.answer = (cmd, opts) =>
      cmd.at(-4) === 'test' && cmd.at(-1) === './tests/arch' ? { code: 1, out } : answer(cmd, opts);
    await reportOf(fake.host, env);
    const heading = 'tests (tests/arch) failed, the end of its output:';
    const at = steps.indexOf(heading);
    expect(steps.slice(at + 1, at + 4)).toEqual([
      '| error: expect(received).toBe(expected)',
      '| Received: 159',
      '| (fail) the template installs',
    ]);
    expect(steps).not.toContain('| (pass) later 0');
  });

  test('a test already red on the base this run is the base’s at once, never run again on both', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { tests: 'tests/host tests/arch', bad: { bullmq: '6.8.0' }, baseRed: ['tests/arch'] });
    const report = await reportOf(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => c.name)).toEqual(['bullmq']);
    expect(report.flakes.map((f) => f.job)).toEqual(['tests (tests/arch)']);
    // zod alone and zod with filebrowser: tests/arch red, already the base's, so each folder runs once
    expect(testRuns(fake).slice(-4)).toEqual([
      'tests/host on set',
      'tests/arch on set',
      'tests/host on set',
      'tests/arch on set',
    ]);
  });

  test('green when run again is a flake: the upgrade is taken and the flake recorded', async () => {
    const fake = fakeHost();
    const env = envOf(fake, { flaky: ['tests/host'] });
    const report = await reportOf(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(report.flakes.map((f) => [f.job, f.kind])).toEqual([['tests (tests/host)', 'flaky']]);
    expect(existsSync(join(env.dir, 'overlay', 'overlay.json'))).toBe(true);
  });

  test('the selector can’t say: every folder with tests runs, one at a time', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    const answer = fake.answer;
    fake.answer = (cmd, opts) => (cmd.includes('--deps-dirs') ? { code: 1, out: 'no such option' } : answer(cmd, opts));
    await reportOf(fake.host, env);
    expect(testRuns(fake)).toEqual(['tests/arch on set', 'tests/host on set']);
  });

  test('one process moves the run at a time: a live one holding the lock is joined, a dead one’s lock is taken', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    mkdirSync(env.dir, { recursive: true });
    writeFileSync(join(env.dir, 'run.lock'), String(process.ppid));
    expect(await depsUpgrade(fake.host, env)).toEqual({ joined: 'another process moving the run now' });
    expect(fake.calls).toEqual([]);
    writeFileSync(join(env.dir, 'run.lock'), '2147483646');
    expect((await reportOf(fake.host, env)).upgraded).toHaveLength(3);
  });

  test('a run the job left while it waited for CI on GitHub starts over here, its leftovers gone', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    mkdirSync(join(env.dir, 'git'), { recursive: true });
    writeFileSync(join(env.dir, 'lease.json'), '{"job":"j1","until":1}');
    writeFileSync(join(env.dir, 'run.json'), JSON.stringify({ state: 'awaiting_ci', context: { main: 'm1' } }));
    expect((await reportOf(fake.host, env)).upgraded).toHaveLength(3);
    for (const left of ['git', 'lease.json', 'run.json']) expect(existsSync(join(env.dir, left))).toBe(false);
  });

  test('a check that fails here is held with that check and the code it points at; its tests never run', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    const answer = fake.answer;
    fake.answer = (cmd, opts) => {
      const zod = pinned(String(opts.cwd ?? '')).get('zod');
      return cmd.at(-1) === 'typecheck' && zod === '4.7.0'
        ? { code: 2, out: "apps/host/src/x.ts(3,7): error TS2322: zod's types moved" }
        : answer(cmd, opts);
    };
    const report = await reportOf(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['bullmq', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.check])).toEqual([['zod', 'typecheck']]);
    expect(testRuns(fake)).toHaveLength(2); // bullmq alone, then filebrowser on top
    expect(heldIn(env)['npm:zod']?.log).toStartWith(
      "1 code change needed:\napps/host/src/x.ts:3 zod's types moved (TS2322)\n\n",
    );
  });

  test('a failed typecheck keeps the end of its output in the job’s log', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    const steps: string[] = [];
    env.step = (text) => steps.push(text);
    const answer = fake.answer;
    fake.answer = (cmd, opts) =>
      cmd.at(-1) === 'typecheck' && pinned(String(opts.cwd ?? '')).get('zod') === '4.7.0'
        ? { code: 2, out: "apps/host/src/x.ts(3,7): error TS2322: zod's types moved" }
        : answer(cmd, opts);
    await reportOf(fake.host, env);
    const at = steps.indexOf('It failed the typecheck check, the end of its output:');
    expect(at).toBeGreaterThan(-1);
    expect(steps.slice(at + 1, at + 4)).toEqual([
      '| 1 code change needed:',
      "| apps/host/src/x.ts:3 zod's types moved (TS2322)",
      "| apps/host/src/x.ts(3,7): error TS2322: zod's types moved",
    ]);
  });

  test('the installs and the tests share the run’s Bun cache, which is gone when the run ends', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    await reportOf(fake.host, env);
    const cache = join(env.dir, 'bun-cache');
    const installs = fake.calls.filter((c) => c.cmd.at(-1) === 'install' || c.cmd.at(-1) === '--frozen-lockfile');
    expect(installs.length).toBeGreaterThan(0);
    for (const install of installs) expect(install.opts.env).toEqual({ BUN_INSTALL_CACHE_DIR: cache });
    const tests = fake.calls.filter((c) => c.cmd.at(-4) === 'test');
    expect(tests.length).toBeGreaterThan(0);
    for (const run of tests) expect(run.cmd).toContain(`BindPaths=${cache}:/run/deps-bun-cache`);
    expect(existsSync(cache)).toBe(false);
  });

  test('a release it can’t read fails the run saying so, holds nothing and leaves no run behind', async () => {
    const fake = fakeHost();
    const env = { ...envOf(fake), release: join(tmpdir(), 'no-such-release') };
    expect((await rejection(depsUpgrade(fake.host, env))).message).toStartWith('could not start from the release: ');
    expect(statusIn(env)).toMatchObject({ state: 'failed', upgraded: [], held: [] });
    expect(heldIn(env)).toEqual({});
    expect(existsSync(join(env.dir, 'run.json'))).toBe(false);
    expect(fake.host.events.list(['deps'])[0]).toMatchObject({ title: 'Dependency run failed', ok: false });
  });

  test("a newer Bun it can't verify is held, with why, and never installed", async () => {
    const fake = fakeHost();
    const src = sources({}, { 'oven-sh/bun': [{ tag_name: 'bun-v1.4.6', published_at: daysAgo(9) }] });
    const env = envOf(fake, {}, src);
    const report = await reportOf(fake.host, env);
    expect(report.held).toEqual([{ kind: 'bun', name: 'bun', from: '1.4.5', to: '1.4.6', check: 'download' }]);
    expect(heldIn(env)['bun:bun']?.log).toContain('no Bun release key');
    expect(checksOf(fake)).toEqual([]);
  });

  test('only pins moved and no tests they reach: nothing to install or typecheck', async () => {
    const fake = fakeHost();
    const src = sources(
      { bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} },
      { 'gtsteffaniak/filebrowser': FILEBROWSER },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
    const env = envOf(fake, { tests: '' }, src);
    expect((await reportOf(fake.host, env)).upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    expect(checksOf(fake).map((c) => c.cmd.at(-3))).toEqual(['--deps-dirs']);
    expect(readFileSync(join(env.dir, 'overlay', 'bun.lock'), 'utf8')).toBe('{}\n');
  });

  test('the accepted overlay is the next run’s base, applied to the release as a release build would', async () => {
    const fake = fakeHost();
    const root = release();
    const pinsOnly = sources(
      { bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} },
      { 'gtsteffaniak/filebrowser': FILEBROWSER },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
    const env = envOf(fake, { tests: '' }, pinsOnly, root);
    const answer = fake.answer;
    fake.answer = (cmd, opts) => {
      if (!cmd[1]?.endsWith('overlay.ts')) return answer(cmd, opts);
      const ran = Bun.spawnSync(['bun', OVERLAY_TS, ...cmd.slice(2)]);
      return { code: ran.exitCode, out: `${ran.stdout.toString()}${ran.stderr.toString()}` };
    };
    expect((await reportOf(fake.host, env)).upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    // the next day zod is out too, the release unchanged
    const next = { ...env, sources: sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: { '4.7.0': daysAgo(10) } }) };
    expect((await reportOf(fake.host, next)).upgraded.map((c) => c.name)).toEqual(['zod']);
    expect(JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
      npm: { zod: '4.7.0' },
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
    });
    expect(versionsOf(root).images['filebrowser']).toBe('gtstef/filebrowser:2.0.2-stable'); // the release never written
  });

  test('a release built with an overlay is read as its commit has it: its dependency files from BASE', async () => {
    const fake = fakeHost();
    const root = release();
    copyDepFiles(root, join(root, '.deps-base'));
    // built with zod 4.7.0 taken before; the commit itself still pins 4.6.7
    const host = join(root, 'apps/host/package.json');
    writeFileSync(host, JSON.stringify({ dependencies: { bullmq: '6.7.9', zod: '4.7.0' } }));
    mkdirSync(join(root, 'node_modules', 'zod'), { recursive: true });
    const env = envOf(fake, { tests: '' }, sources({ zod: { '4.7.0': daysAgo(10) } }), root);
    expect(releaseCommit(root)).toBe(COMMIT);
    const answer = fake.answer;
    const seen: string[] = [];
    fake.answer = (cmd, opts) => {
      if (cmd.includes('--deps-dirs'))
        seen.push(...['node_modules', '.deps-base'].filter((d) => existsSync(join(baseTree(env), d))));
      return answer(cmd, opts);
    };
    expect((await reportOf(fake.host, env)).upgraded.map((c) => `${c.name}@${c.to}`)).toEqual(['zod@4.7.0']);
    expect(seen).toEqual([]);
  });

  test('what only older checks held back is tried again; what these checks held on this release stays held', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    mkdirSync(env.dir, { recursive: true });
    const stale = { check: 'verify', log: '', at: 1 };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({
        'npm:zod': { ...stale, version: '4.7.0', checks: CHECKS - 1 },
        'image:filebrowser': { ...stale, version: 'gtstef/filebrowser:2.1.0-stable' },
        'npm:bullmq': { ...stale, version: '6.8.0', log: 'broke', checks: CHECKS, release: COMMIT },
      }),
    );
    const report = await reportOf(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(Object.keys(heldIn(env))).toEqual(['npm:bullmq']);
  });

  test('a hold on a version the release already has is gone from the card at once and from held.json', async () => {
    const fake = fakeHost();
    const env = envOf(fake);
    mkdirSync(env.dir, { recursive: true });
    const by = { check: 'test', log: 'red', at: 1, checks: CHECKS, release: COMMIT };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({ 'npm:oxlint': { ...by, version: '1.95.0' }, 'npm:zod': { ...by, version: '4.7.0' } }),
    );
    const live = liveHolds(JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')), env.release);
    expect(heldUpdates(live, undefined, pinsAt(env.release)).map((h) => h.name)).toEqual(['npm:zod']);
    await reportOf(fake.host, env);
    expect(Object.keys(heldIn(env))).toEqual(['npm:zod']);
  });

  test('up to date says so, and runs nothing', async () => {
    const fake = fakeHost();
    const env = envOf(fake, {}, sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} }));
    expect(await depsUpgrade(fake.host, env)).toEqual({
      report: { upgraded: [], held: [], deferred: [], flakes: [] },
    });
    expect(fake.host.events.list(['deps'])[0]?.title).toBe('Dependencies up to date');
    expect(existsSync(join(env.dir, 'overlay'))).toBe(false);
    expect(checksOf(fake)).toEqual([]);
  });

  test('the title says what happened: taken, held, left for later and flakes to fix', () => {
    const c = { kind: 'npm' as const, name: 'zod', from: '4.6.0', to: '4.7.0' };
    const flake = { job: 'tests (scripts)', kind: 'base' as const, log: '' };
    const none = { upgraded: [], held: [], deferred: [], flakes: [] };
    expect(depsTitle({ ...none, held: [{ ...c, check: 'test' }] })).toBe('1 held back, none upgraded');
    expect(depsTitle({ ...none, upgraded: [c] })).toBe('1 dependency upgraded');
    expect(depsTitle({ ...none, upgraded: [c, c], held: [{ ...c, check: 'test' }] })).toBe('2 upgraded, 1 held back');
    expect(depsTitle({ ...none, upgraded: [c], flakes: [flake] })).toBe('1 dependency upgraded, 1 flaky check to fix');
    expect(depsTitle({ ...none, deferred: [c] })).toBe('1 left for the next run');
  });
});
