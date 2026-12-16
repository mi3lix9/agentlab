// Which of our images an update builds: only those whose files or build arguments changed, so a release that changes
// one app rebuilds that app's image alone.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { splitImage } from '#packages/platform/src/releases/index.ts';
import {
  images,
  pins,
  StacksBuilderService,
  StacksImagesService,
  StacksPinsService,
} from '#agentctl/src/features/stacks/index.ts';
import { PLAIN } from '#agentctl/src/core/utils/look.ts';
import * as reload from '#agentctl/src/features/updates/utils/reload.ts';
import { Steps, type StepsApi } from '#agentctl/src/core/steps.ts';
import { Treehash } from '#agentctl/src/core/treehash.ts';
import { Failed, OUT, Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

const { needed } = images;

// the images service over `util`, its pins and builder as the stacks make them
function imagesOver(util: UtilApi, steps: StepsApi = Steps.make(false)) {
  const pinning = StacksPinsService.make(util);
  const service = StacksImagesService.make(util, steps, Treehash.make(), pinning, StacksBuilderService.make(util));
  return { service, pins: pinning };
}

const PINNED = Effect.runSync(StacksPinsService.make(utilWith()).versions());

// the keys and file lists an image is built from, read from the repo's files
const fromRepo = imagesOver(utilWith()).service;
const sourceKey = (name: images.ImageName, args: readonly string[], repo?: string): string =>
  Effect.runSync(fromRepo.sourceKey(name, args, repo));
const inputs = (name: images.ImageName, repo?: string): string[] => Effect.runSync(fromRepo.inputs(name, repo));

describe('needed', () => {
  test("a companion gets the channels image built: it talks through its person's channels service", () => {
    const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    expect(cfg.channels).toEqual([]);
    expect(needed(cfg)).toContain('channels');
  });

  test('without companions there is no channels image to build', () => {
    expect(needed(resolve(BASE))).not.toContain('channels');
  });
});

describe('build when stale', () => {
  beforeEach(() => {
    quiet();
  });

  // docker as the host has it: images labelled with what they were built from; every build recorded
  function docker(labels: Map<string, string>) {
    const builds: string[][] = [];
    const fake = (cmd: string[]): [number, string] => {
      if (cmd[1] === 'image' && cmd[2] === 'inspect') {
        const format = cmd[4] ?? '';
        const asked = cmd.slice(5);
        // the build labels of all the images asked, in one call: a line each for those that are there
        if (format.includes(images.SOURCE_LABEL)) {
          const there = asked.filter((a) => labels.has(a));
          const lines = there.map((a) => `${a}\tsha256:${a}\t${labels.get(a) ?? ''}`);
          return [there.length === asked.length ? 0 : 1, lines.join('\n')];
        }
        const image = asked[0] ?? '';
        if (!labels.has(image) && !image.startsWith('agentlab/valkey')) return [1, 'no such image'];
        return [0, ''];
      }
      if (cmd[1] === 'build') builds.push(cmd);
      if (cmd[1] === 'run' && cmd.includes(images.CODE_INDEX_IN_IMAGE)) {
        return [0, `codebase-memory-mcp ${pins.codeIndexVersion(PINNED.builds)}`];
      }
      return [0, ''];
    };
    const util = utilWith({ run: fakeRun(fake), runAsync: fakeRun(fake) });
    return { builds, util, ...imagesOver(util) };
  }

  test('an agent image without the pinned codebase-memory-mcp fails its build, and its tag goes back to the image before', async () => {
    const cfg = resolve(BASE);
    const calls: string[][] = [];
    const fake = (cmd: string[]): [number, string] => {
      if (cmd[1] === 'image' && cmd[2] === 'inspect') return cmd[4] === '{{.Id}}' ? [0, 'sha256:before\n'] : [0, ''];
      if (cmd[1] === 'run') return [0, 'codebase-memory-mcp 0.1.0'];
      return [0, ''];
    };
    const { service, pins: pinning } = imagesOver(
      utilWith({ run: fakeRun(fake, calls), runAsync: fakeRun(fake, calls) }),
    );
    const image = images.ref(cfg, 'agent');
    let error = '';
    try {
      await Effect.runPromise(service.build(cfg, new Plan(false), ['agent'], true));
    } catch (e) {
      error = e instanceof Failed ? e.message : String(e);
    }
    expect(error).toContain(
      `${image} does not run codebase-memory-mcp ${pins.codeIndexVersion(Effect.runSync(pinning.builds(cfg)))}`,
    );
    expect(error).toContain('codebase-memory-mcp 0.1.0');
    const verify = calls.find((c) => c[1] === 'run');
    expect(verify).toEqual([
      'docker',
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      images.CODE_INDEX_IN_IMAGE,
      image,
      '--version',
    ]);
    expect(calls.at(-1)).toEqual(['docker', 'tag', 'sha256:before', image]);
  });

  test('an agent image with the pinned codebase-memory-mcp builds; a missing one fails too', async () => {
    const cfg = resolve(BASE);
    const built = docker(new Map());
    expect(await Effect.runPromise(built.service.build(cfg, new Plan(false), ['agent'], true))).toEqual(['agent']);
    const fake = (cmd: string[]): [number, string] => (cmd[1] === 'run' ? [125, 'no such file'] : [0, '']);
    const { service } = imagesOver(utilWith({ run: fakeRun(fake), runAsync: fakeRun(fake) }));
    const error = await Effect.runPromise(service.build(cfg, new Plan(false), ['agent'], true)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Failed);
    expect((error as Error).message).toContain('missing or failed');
  });

  test('an image built from the same files and arguments is not built again', async () => {
    const cfg = resolve(BASE);
    const labels = new Map<string, string>();
    const first = docker(labels);
    const built = await Effect.runPromise(first.service.build(cfg, new Plan(false), undefined, 'stale'));
    expect(built).toEqual(images.needed(cfg));
    // each build carries its label: the next update finds them current
    for (const b of first.builds) {
      const image = b[b.indexOf('-t') + 1] ?? '';
      const label = b.find((a) => a.startsWith(`${images.SOURCE_LABEL}=`)) ?? '';
      labels.set(image, label.slice(images.SOURCE_LABEL.length + 1));
    }
    const again = docker(labels);
    expect(await Effect.runPromise(again.service.build(cfg, new Plan(false), undefined, 'stale'))).toEqual([]);
    expect(again.builds).toEqual([]);
    expect(Effect.runSync(again.service.stale(cfg))).toEqual([]);
  });

  test('which images are stale or missing is asked of Docker in one call each, however many there are', () => {
    const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    const calls: string[][] = [];
    const { service } = imagesOver(utilWith({ run: fakeRun(() => [1, 'no such image'], calls) }));
    expect(Effect.runSync(service.stale(cfg))).toEqual(images.needed(cfg));
    expect(calls.filter((c) => c[2] === 'inspect')).toHaveLength(1);
    expect(Effect.runSync(service.absent(cfg))).toEqual(images.needed(cfg));
    expect(Effect.runSync(service.ids(cfg))).toEqual(images.needed(cfg).map(() => ''));
    expect(calls.filter((c) => c[2] === 'inspect')).toHaveLength(3);
  });

  test('a line of docker build output says which step it is at', () => {
    expect(images.buildStep('#57 [stage-5 31/31] WORKDIR /workspace')).toEqual([31, 31]);
    expect(images.buildStep('#12 [builder  4/9] RUN apt-get install -y gh')).toEqual([4, 9]);
    expect(images.buildStep('#58 exporting layers 61.9s done')).toBeNull();
    expect(images.buildStep('#5 [internal] load build definition from Dockerfile')).toBeNull();
  });

  test('at most two builds run at once, and a failure ends the run once those running end', async () => {
    const cfg = resolve(BASE);
    let running = 0;
    let most = 0;
    const { service } = imagesOver(
      utilWith({
        run: fakeRun((cmd) => {
          if (cmd[1] === 'image' && cmd[2] === 'inspect') return [1, 'no such image'];
          if (cmd[1] === 'run') return [0, `codebase-memory-mcp ${pins.codeIndexVersion(PINNED.builds)}`];
          return [0, ''];
        }),
        runAsync: (cmd) =>
          Effect.gen(function* building() {
            running++;
            most = Math.max(most, running);
            yield* Effect.promise(() => Bun.sleep(5));
            running--;
            if (cmd.includes('agentlab/hub:runtime')) return yield* new Failed('hub did not build');
            return [0, ''] as [number, string];
          }),
      }),
    );
    const error = await Effect.runPromise(service.build(cfg, new Plan(false), undefined, true)).catch(
      (e: unknown) => e,
    );
    expect(most).toBe(images.BUILDS_AT_ONCE);
    expect(running).toBe(0);
    expect((error as Error).message).toBe('hub did not build');
  });

  test('a build tells the running step which image it is on, of those it builds', async () => {
    const cfg = resolve(BASE);
    const names = images.needed(cfg);
    const host = docker(new Map());
    OUT.json = false;
    const drawn = Steps.make(true, { tty: true, write: () => undefined, columns: () => 80, style: PLAIN });
    const seen: string[] = [];
    const steps = {
      ...drawn,
      progress: (p: { done: number; total: number; item?: string }) =>
        Effect.sync(() => {
          seen.push(`${p.done}/${p.total} ${p.item ?? ''}`);
        }),
    };
    const { service: building } = imagesOver(host.util, steps);
    await Effect.runPromise(
      steps.run('build images', building.build(cfg, new Plan(false), undefined, 'stale'), () => ''),
    );
    await Effect.runPromise(steps.done(''));
    expect(seen[0]).toBe(`0/${names.length} ${names[0]}`);
    expect(seen.at(-1)).toStartWith(`${names.length}/${names.length} `);
  });

  test('the key changes with any build argument, so new build pins or Bun rebuild', () => {
    const one = sourceKey('agent', ['--build-arg', 'GIT_VERSION=2.50.1']);
    expect(sourceKey('agent', ['--build-arg', 'GIT_VERSION=2.50.1'])).toBe(one);
    expect(sourceKey('agent', ['--build-arg', 'GIT_VERSION=2.56.1'])).not.toBe(one);
    expect(sourceKey('hub', ['--build-arg', 'GIT_VERSION=2.50.1'])).not.toBe(one);
    expect(sourceKey('hub', ['--build-arg', 'BUN_VERSION=1.4.6'])).not.toBe(sourceKey('hub', []));
  });
});

describe('an image that holds only its runtime', () => {
  test('its key moves with its Dockerfile and build arguments, never with the app code a release carries', () => {
    for (const name of ['gate', 'hub', 'docket', 'channels'] as const) {
      expect(inputs(name)).toEqual([images.DOCKERFILES[name], '.dockerignore'].sort());
      expect(images.ref(resolve(BASE), name)).toBe(`agentlab/${name}:runtime`);
    }
    // the agent image: its own files, and the names of the commands it links to the release's bundles
    expect(inputs('agent')).toEqual(['.dockerignore', 'image', 'image/Dockerfile']);
    expect(images.ref(resolve(BASE), 'agent')).toBe('agentlab/agent:runtime');
    const commands = Effect.runSync(fromRepo.agentCommands());
    expect(commands).toContain('agent-worker');
    expect(commands.every((c) => !c.endsWith('.test'))).toBe(true);
  });

  test("the companion image's key moves with its install (manifests and lock), not with the template's code", () => {
    const repo = mkdtempSync(join(tmpdir(), 'agentctl-companion-'));
    try {
      const put = (rel: string, text: string): void => {
        mkdirSync(dirname(join(repo, rel)), { recursive: true });
        writeFileSync(join(repo, rel), text);
      };
      put('apps/backend/docker/companion.Dockerfile', 'FROM x');
      put('apps/backend/docker/companion-launcher.ts', 'launcher');
      put('dist/companion-template/package.json', '{}');
      put('dist/companion-template/apps/backend/package.json', '{}');
      put('dist/companion-template/bun.lock', 'lock');
      put('dist/companion-template/src/main.ts', 'code');
      put('dist/companion-template/packages/log/package.json', '{}');
      put('dist/companion-template/packages/log/src/index.ts', 'log');
      const key = (): string => sourceKey('companion', [], repo);
      const first = key();
      put('dist/companion-template/src/main.ts', 'code 2');
      put('dist/companion-template/packages/log/src/index.ts', 'log 2');
      expect(key()).toBe(first);
      put('dist/companion-template/bun.lock', 'lock 2');
      expect(key()).not.toBe(first);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('the code key of a service in a release', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agentctl-images-'));
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const put = (rel: string, text: string): void => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  const pkg = (name: string, deps: string[] = []): string =>
    JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, 'workspace:*'])) });

  function workspace(): void {
    rmSync(repo, { recursive: true, force: true });
    put('.dockerignore', '**/node_modules\n.git\napps/web/dist\n');
    put('package.json', '{"workspaces":["apps/*","packages/*"]}');
    put('bun.lock', 'lock 1');
    put('bunfig.toml', '');
    put('packages/log/package.json', pkg('@agentlab/log'));
    put('packages/log/src/index.ts', 'export const log = 1;');
    put('packages/docket/package.json', pkg('@agentlab/docket', ['@agentlab/log']));
    put('packages/docket/src/index.ts', `import '@agentlab/log';\nexport const docket = 1;`);
    put('apps/backend/package.json', pkg('@agentlab/backend', ['@agentlab/log', '@agentlab/docket']));
    put('apps/backend/src/entry/gate.ts', `import '@agentlab/log';\ngate();`);
    put('apps/backend/src/entry/hub.ts', `import '@agentlab/log';\nhub();`);
    put('apps/backend/src/entry/docket.ts', `import '@agentlab/docket';\ndocket();`);
    put('apps/backend/src/features/shared/index.ts', 'export const shared = 1;');
    put('apps/backend/drizzle/hub/0001_init/migration.sql', 'create table a (id int);');
    put('apps/backend/drizzle/docket/0001_init/migration.sql', 'create table b (id int);');
    put('apps/backend/static/index.html', '<html>');
    put('apps/web/package.json', pkg('@agentlab/web', ['@agentlab/log']));
    put('apps/web/src/app.tsx', 'app();');
  }

  // the services as reload runs them: each one's entry and what it reads, keyed over the temporary workspace
  const { codekey } = updatesWith();
  const keys = (): Record<string, string> =>
    Object.fromEntries(
      reload.units(resolve(BASE)).map((unit) => [unit.id, Effect.runSync(codekey.codeKey(repo, unit))] as const),
    );

  test('a change to one entry restarts its service alone', () => {
    workspace();
    const before = keys();
    put('apps/backend/src/entry/hub.ts', `import '@agentlab/log';\nhub(2);`);
    expect(keys()).toEqual({ ...before, hub: keys()['hub'] ?? '' });
    expect(keys()['hub']).not.toBe(before['hub']);
  });

  test("the hub's web app reaches it through the bundle in the release, not the web app's source", () => {
    workspace();
    const before = keys();
    put('apps/web/src/app.tsx', 'app(2);');
    expect(keys()).toEqual(before);
    put('apps/backend/static/index.html', '<html>2');
    expect(keys()['hub']).not.toBe(before['hub']);
    expect(keys()['gate']).toBe(before['gate']);
  });

  test('a package restarts every service whose entry reaches it, and only those', () => {
    workspace();
    const before = keys();
    put('packages/docket/src/index.ts', `import '@agentlab/log';\nexport const docket = 2;`);
    const after = keys();
    expect(after['docket']).not.toBe(before['docket']);
    expect([after['gate'], after['hub']]).toEqual([before['gate'], before['hub']]);
    put('packages/log/src/index.ts', 'export const log = 2;');
    for (const n of ['gate', 'hub', 'docket']) expect(keys()[n]).not.toBe(after[n]);
  });

  test('the lockfile or a manifest restarts them all; what no entry reaches is no change', () => {
    workspace();
    const before = keys();
    put('apps/backend/node_modules/x/index.js', 'x');
    put('apps/web/dist/index.html', '<html>');
    put('apps/backend/src/features/shared/unused.ts', 'export const u = 1;');
    expect(keys()).toEqual(before);
    put('bun.lock', 'lock 2');
    const locked = keys();
    for (const n of ['gate', 'hub', 'docket']) expect(locked[n]).not.toBe(before[n]);
    put('packages/docket/package.json', pkg('@agentlab/docket', ['@agentlab/log', 'zod']));
    for (const n of ['gate', 'hub', 'docket']) expect(keys()[n]).not.toBe(locked[n]);
  });

  test("a file an entry imports is a change; a migration added to the entry's folder is one too, another target's is not", () => {
    workspace();
    put('apps/backend/src/entry/gate.ts', `import '@agentlab/log';\nimport '../features/shared/index.ts';\ngate();`);
    const before = keys();
    put('apps/backend/src/features/shared/index.ts', 'export const shared = 2;');
    expect(keys()['gate']).not.toBe(before['gate']);
    expect(keys()['hub']).toBe(before['hub']);
    put('apps/backend/drizzle/hub/0002_more/migration.sql', 'alter table a add column c int;');
    expect(keys()['hub']).not.toBe(before['hub']);
    expect(keys()['docket']).toBe(before['docket']);
    rmSync(join(repo, 'apps/backend/drizzle/hub/0002_more'), { recursive: true });
    expect(keys()['hub']).toBe(before['hub']);
  });

  test("an image's members: those it runs and what they depend on", () => {
    workspace();
    expect(Effect.runSync(fromRepo.memberDirs(repo, ['apps/backend']))).toEqual([
      'apps/backend',
      'packages/docket',
      'packages/log',
    ]);
  });
});

describe('pull', () => {
  test("Docker's pull stream counts the bytes of the layers it downloads, and keeps its error", () => {
    const p = new images.PullProgress();
    p.add({ status: 'Pulling fs layer', id: 'a' });
    p.add({ status: 'Already exists', id: 'b' });
    p.add({ status: 'Downloading', id: 'a', progressDetail: { current: 10, total: 100 } });
    p.add({ status: 'Downloading', id: 'c', progressDetail: { current: 5, total: 50 } });
    expect([p.done, p.total]).toEqual([15, 150]);
    p.add({ status: 'Download complete', id: 'a' });
    p.add({ status: 'Extracting', id: 'a', progressDetail: { current: 1, total: 100 } });
    expect([p.done, p.total]).toEqual([105, 150]);
    p.add({ error: 'manifest unknown' });
    expect(p.error).toBe('manifest unknown');
  });

  test('a reference splits into the name and the tag or digest the Engine API takes', () => {
    expect(images.splitRef('ghcr.io/example/agent:1.2')).toEqual(['ghcr.io/example/agent', '1.2']);
    expect(images.splitRef('localhost:5000/agent')).toEqual(['localhost:5000/agent', 'latest']);
    expect(images.splitRef('example/agent@sha256:abc')).toEqual(['example/agent', 'sha256:abc']);
  });

  test('without the Docker socket the pull goes through the CLI', async () => {
    const calls: string[][] = [];
    const { service } = imagesOver(utilWith({ run: fakeRun(() => [0, ''], calls) }));
    await Effect.runPromise(service.pullOne('example/agent:1', 'agent', '/nonexistent/docker.sock'));
    expect(calls).toEqual([['docker', 'pull', '-q', 'example/agent:1']]);
  });
});

test('an image reference is split by one rule: its name, tag and digest', () => {
  expect(splitImage('registry:5000/agent:1.2@sha256:abc')).toEqual({
    named: 'registry:5000/agent:1.2',
    name: 'registry:5000/agent',
    tag: '1.2',
    digest: 'sha256:abc',
  });
  expect(splitImage('registry:5000/agent').tag).toBe('');
});
