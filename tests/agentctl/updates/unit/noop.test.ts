// An update that changes nothing: one look at the host answers every stack's question, and an apply that already saw
// the same inputs (and finds every stack running its images) is left out.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import { MAX_AGE_S, Verified } from '#agentctl/src/core/verified.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/update-parts.ts';

// each test has a data folder of its own: what an apply recorded must not reach the next test
let tmp = '';
let cleanup: () => void = () => undefined;

beforeEach(() => {
  [tmp, cleanup] = tempDir('agentctl-noop-');
  quiet();
});
afterEach(() => {
  cleanup();
});

interface Host {
  containers: { id: string; project: string; running?: boolean; ref: string; image: string }[];
  tags: Record<string, string>; // tag -> image id
}

// docker as it answers a look at the host: every call recorded
function docker(host: Host) {
  const calls: string[][] = [];
  const util = utilWith({
    run: fakeRun((cmd) => {
      if (cmd[1] === 'ps') return [0, host.containers.map((c) => c.id).join('\n')];
      if (cmd[1] === 'inspect') {
        const rows = host.containers.map(
          (c) => `${c.id}\t${c.project}\t${String(c.running ?? true)}\t${c.ref}\t${c.image}`,
        );
        return [0, rows.join('\n')];
      }
      if (cmd[1] === 'image' && cmd[2] === 'ls') {
        return [
          0,
          Object.entries(host.tags)
            .map(([t, id]) => `${t}\t${id}`)
            .join('\n'),
        ];
      }
      return [1, ''];
    }, calls),
  });
  return { calls, util, ...stacksOver(util) };
}

function cluster(): ReturnType<typeof resolve> {
  return resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}/data"`));
}

// Every stack of the cluster marked deployed with the file it renders now
async function deployed(cfg: ReturnType<typeof resolve>): Promise<string[]> {
  const { deploy: service, render: renderer } = stacksOver(utilWith());
  const files = await Effect.runPromise(renderer.allFiles(cfg));
  const names = [...render.stacks(cfg)].map(([name]) => name);
  for (const name of names) {
    mkdirSync(deploy.stackFolder(cfg, name), { recursive: true });
    await Effect.runPromise(service.markDeployed(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? ''));
  }
  return names;
}

describe('observing', () => {
  test('the stacks are answered from one look: three docker calls however many stacks and containers', async () => {
    const cfg = cluster();
    const names = await deployed(cfg);
    const [first = '', second = '', third = ''] = names;
    const host = docker({
      containers: [
        { id: 'c1', project: first, ref: 'a:1', image: 'sha256:a' },
        { id: 'c2', project: second, ref: 'b:1', image: 'sha256:old' },
      ],
      tags: { 'a:1': 'sha256:a', 'b:1': 'sha256:new' },
    });
    const files = await Effect.runPromise(host.render.allFiles(cfg));
    const why = (name: string): Effect.Effect<string, unknown> =>
      Effect.map(
        host.deploy.whyDeploy(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? ''),
        (reason) => reason.kind,
      );
    const kinds = await Effect.runPromise(host.deploy.observing(Effect.forEach([first, second, third], why)));
    expect(kinds).toEqual(['current', 'newer', 'stopped']);
    expect(host.calls.map((c) => c.slice(0, 3).join(' '))).toEqual([
      'docker ps -aq',
      'docker inspect -f',
      'docker image ls',
    ]);
  });

  test('a container whose tag Docker does not list is asked about on its own, as before', async () => {
    const cfg = cluster();
    const [name = ''] = await deployed(cfg);
    const host = docker({
      containers: [{ id: 'c1', project: name, ref: 'gone:1', image: 'sha256:a' }],
      tags: {},
    });
    const text = (await Effect.runPromise(host.render.allFiles(cfg))).get(`compose/${name}/docker-compose.yml`) ?? '';
    await Effect.runPromise(host.deploy.observing(host.deploy.whyDeploy(cfg, name, text)));
    expect(host.calls.some((c) => c[1] === 'inspect' && c.at(-1) === 'c1')).toBe(true);
  });
});

describe('an apply that already saw the same inputs', () => {
  const releases = (): string => join(tmp, 'releases');

  function update(host: Host) {
    const docked = docker(host);
    return {
      ...docked,
      command: updatesWith({
        util: docked.util,
        releases: releases(),
        deploy: docked.deploy,
        images: docked.images,
        render: docked.render,
      }).command,
    };
  }

  const none: Host = { containers: [], tags: {} };
  const sameKey = (cfg: ReturnType<typeof resolve>, host: Host = none): Promise<string> =>
    Effect.runPromise(update(host).command.applyKey(cfg, `${tmp}/cluster.toml`));

  // a release of its own, as the host has one: apply's key reads the code of the release it is running from
  beforeEach(() => {
    const current = join(releases(), 'current');
    mkdirSync(join(current, 'apps/agentctl/src/features/apply'), { recursive: true });
    writeFileSync(join(current, 'package.json'), '{"workspaces":["apps/*"]}');
    writeFileSync(join(current, 'apps/agentctl/package.json'), '{"name":"@agentlab/agentctl"}');
    writeFileSync(join(current, 'apps/agentctl/src/features/apply/command.ts'), 'export const a = 1;');
  });

  function running(names: string[]): Host {
    return {
      containers: names.map((n, i) => ({ id: `c${i}`, project: n, ref: 'x:1', image: 'sha256:x' })),
      tags: { 'x:1': 'sha256:x' },
    };
  }

  test('is left out while every stack runs its images, for a day at most', async () => {
    const cfg = cluster();
    const names = await deployed(cfg);
    const host = running(names);
    const { command } = update(host);
    const util = utilWith();
    const verified = Verified.make(util);
    const key = await sameKey(cfg, host);
    expect(await Effect.runPromise(command.unchanged(cfg, key))).toBe(false); // never applied
    await Effect.runPromise(verified.record(cfg, 'apply', key));
    expect(await Effect.runPromise(command.unchanged(cfg, key))).toBe(true);
    const later = (await Effect.runPromise(util.now)) + MAX_AGE_S + 1;
    expect(await Effect.runPromise(verified.fresh(cfg, 'apply', key, later))).toBe(false);
  });

  test('is the same for a release that changed only what apply does not run, and not for one that changed what it does', async () => {
    const cfg = cluster();
    const rel = releases();
    const write = (path: string, text: string): void => {
      mkdirSync(join(rel, 'current', path, '..'), { recursive: true });
      writeFileSync(join(rel, 'current', path), text);
    };
    const src = 'apps/agentctl/src';
    write('package.json', '{"workspaces":["apps/*","packages/*"]}');
    write('apps/agentctl/package.json', '{"name":"@agentlab/agentctl"}');
    write('packages/core/package.json', '{"name":"@agentlab/core"}');
    write('apps/backend/package.json', '{"name":"@agentlab/backend"}');
    write(`${src}/features/apply/command.ts`, `import '../../utils/a.ts';\nimport '@agentlab/core/src/c.ts';`);
    write(`${src}/utils/a.ts`, 'export const a = 1;');
    write(`${src}/features/updates/command.ts`, `import '../apply/command.ts';\nexport const u = 1;`); // runs apply, apply never runs it
    write(`${src}/features/updates/reload.service.ts`, 'export const r = 1;'); // an update's own step
    write(`${src}/features/updates/agentreload.service.ts`, 'export const g = 1;'); // and another
    write(`${src}/features/updates/utils/reload.ts`, 'export const p = 1;');
    write(`${src}/features/updates/utils/agentreload.ts`, 'export const q = 1;');
    write(`${src}/features/companions/index.ts`, 'export const t = 1;'); // and another
    write('packages/core/src/c.ts', 'export const c = 1;');
    write('apps/backend/src/h.ts', 'export const h = 1;');
    const before = await sameKey(cfg);
    for (const [path, text] of [
      ['apps/backend/src/h.ts', 'export const h = 2;'],
      [`${src}/features/updates/command.ts`, `import '../apply/command.ts';\nexport const u = 2;`],
      [`${src}/features/updates/reload.service.ts`, 'export const r = 2;'],
      [`${src}/features/updates/agentreload.service.ts`, 'export const g = 2;'],
      [`${src}/features/updates/utils/reload.ts`, 'export const p = 2;'],
      [`${src}/features/updates/utils/agentreload.ts`, 'export const q = 2;'],
      [`${src}/features/companions/index.ts`, 'export const t = 2;'],
    ] as const) {
      write(path, text);
      expect(await sameKey(cfg)).toBe(before);
    }
    write(`${src}/utils/a.ts`, 'export const a = 2;');
    const withA = await sameKey(cfg);
    expect(withA).not.toBe(before); // apply imports it
    write('packages/core/src/c.ts', 'export const c = 2;');
    expect(await sameKey(cfg)).not.toBe(withA); // and this one of a package
  });

  test('is not left out when a stack is not running, or an input changed', async () => {
    const cfg = cluster();
    const names = await deployed(cfg);
    const host = running(names.slice(1));
    const { command } = update(host);
    const key = await sameKey(cfg, host);
    await Effect.runPromise(Verified.make(utilWith()).record(cfg, 'apply', key));
    expect(await Effect.runPromise(command.unchanged(cfg, key))).toBe(false); // the first stack has no container
    cfg.name = 'another'; // the render changes
    expect(await sameKey(cfg, host)).not.toBe(key);
  });
});
