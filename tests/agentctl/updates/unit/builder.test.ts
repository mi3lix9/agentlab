// agentlab's BuildKit in the agents' pool: its state volume bound to the pool's build-cache folder, its GC at the
// cache's share, the builder made once; the environment builds and the host agent's checks get.
import { afterEach, expect, mock, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { StacksBuilderService } from '#agentctl/src/features/stacks/builder.service.ts';
import * as builder from '#agentctl/src/features/stacks/utils/builder.ts';
import { Effect } from 'effect';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import { ONE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

afterEach(() => {
  mock.restore();
});

const real = StacksBuilderService.make(utilWith());

const pooled = (d: string, pool = '100G') =>
  resolve(ONE, { cluster__data: d, storage__pool_size: pool, storage__budget: '100G' });

test('builds and checks use it only on a shared pool image', async () => {
  const [d, done] = tempDir();
  try {
    const cfg = pooled(d);
    mkdirSync(`${d}/state/buildx/instances`, { recursive: true });
    writeFileSync(`${d}/state/buildx/instances/agentlab`, '{}');
    mkdirSync(`${d}/agents/.agentlab/volumes`, { recursive: true });
    expect(await Effect.runPromise(real.env(cfg))).toEqual({
      BUILDX_CONFIG: `${d}/state/buildx`,
      BUILDX_BUILDER: 'agentlab',
      AGENTLAB_CHECK_VOLUMES: `${d}/agents/.agentlab/volumes`,
    });
    expect(await Effect.runPromise(real.env(pooled(d, '')))).toEqual({});
    expect(builder.buildkitd(8 * 2 ** 30)).toContain('maxUsedSpace = "8589MB"');
  } finally {
    done();
  }
});

test("an update before apply made the builder builds with Docker's own, and checks skip volumes not yet in the pool", async () => {
  const [d, done] = tempDir();
  try {
    expect(await Effect.runPromise(real.env(pooled(d)))).toEqual({});
  } finally {
    done();
  }
});

test('made once its folder is in the pool: the state volume bound there, then the builder; then left alone', async () => {
  const [d, done] = tempDir();
  try {
    quiet();
    const cfg = pooled(d);
    const ran: string[][] = [];
    let made = false;
    const fake = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[1] === 'volume' && cmd[2] === 'inspect')
          return made ? [0, `${builder.state(cfg)}\n`] : [1, 'no such volume'];
        if (cmd[1] === 'buildx' && cmd[2] === 'inspect') return [made ? 0 : 1, ''];
        return undefined;
      }, ran),
    });
    const service = StacksBuilderService.make(fake);
    await Effect.runPromise(service.ensure(cfg, new Plan(false, fake)));
    expect(ran).toEqual([]); // no folder in the pool yet
    mkdirSync(builder.state(cfg), { recursive: true });
    await Effect.runPromise(service.ensure(cfg, new Plan(false, fake)));
    expect(ran.filter((c) => c[2] !== 'inspect')).toEqual([
      [
        'docker',
        'volume',
        'create',
        '--label',
        'agentlab.pool=1',
        '--opt',
        'type=none',
        '--opt',
        'o=bind',
        '--opt',
        `device=${d}/agents/.agentlab/build-cache`,
        'buildx_buildkit_agentlab0_state',
      ],
      [
        'docker',
        'buildx',
        'create',
        '--name',
        'agentlab',
        '--driver',
        'docker-container',
        '--driver-opt',
        'default-load=true',
        '--buildkitd-config',
        `${d}/state/buildx/buildkitd.toml`,
      ],
    ]);
    expect(readFileSync(`${d}/state/buildx/buildkitd.toml`, 'utf8')).toContain('gc = true');
    made = true;
    ran.length = 0;
    OUT.changes.length = 0;
    await Effect.runPromise(service.ensure(cfg, new Plan(false, fake)));
    expect(ran.filter((c) => c[2] !== 'inspect')).toEqual([]);
    expect(OUT.changes).toEqual([]);
  } finally {
    done();
  }
});
