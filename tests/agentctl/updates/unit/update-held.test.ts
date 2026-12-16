// A held release (rolled back after it came up unhealthy) waits for a newer commit, which the update pulls to see.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { Cluster } from '#agentctl/src/core/config.ts';
import type { UtilApi } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun } from '#tests/agentctl/support/layers.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

class Rerun extends Error {}

let done: () => void = () => undefined;
let dir = '';
let cfg: Cluster;

beforeEach(() => {
  [dir, done] = tempDir();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  quiet();
  process.env['AGENTLAB_HELD'] = 'old-none';
});

afterEach(() => {
  for (const k of [
    'AGENTLAB_HELD',
    'AGENTLAB_UPDATE_FROM',
    'AGENTLAB_RELEASE_FROM',
    'AGENTLAB_UPDATE_STARTED',
    'AGENTLAB_LAUNCHED',
  ])
    delete process.env[k];
  done();
});

// the checkout at `from`, and at `to` once it is merged
function checkout(from: string, to: string): UtilApi['run'] {
  let at = from;
  return fakeRun((cmd) => {
    if (cmd.includes('merge')) at = to;
    if (cmd.includes('rev-parse') && cmd.includes('--short')) return [0, `${at}\n`];
    return undefined;
  });
}

function update(from: string, to: string, over: Partial<UtilApi> = {}) {
  const reruns: [string[]][] = [];
  const parts = updatesWith({
    releases: dir,
    util: { run: checkout(from, to), needRoot: () => Effect.void, ...over },
    privileges: {
      exec: (argv) =>
        Effect.sync(() => {
          reruns.push([argv]);
          throw new Rerun();
        }),
    },
  });
  return { ...parts, reruns };
}

test('a newer commit on the branch is pulled and run, the guard looking again on it', async () => {
  const { command, reruns } = update('aaa', 'bbb');
  const error = await Effect.runPromise(command.runUpdate(cfg, '/dev/null')).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Rerun);
  expect(reruns).toHaveLength(1);
  expect(reruns[0]?.[0].at(-1)).not.toBe('--pulled'); // false: the new code looks at the guard again
  expect(process.env['AGENTLAB_HELD']).toBeUndefined();
  expect(process.env['AGENTLAB_UPDATE_FROM']).toBe('aaa');
});

test('nothing newer: the hold is recorded and nothing deploys', async () => {
  const { command, reruns } = update('aaa', 'aaa');
  const out = await Effect.runPromise(command.runUpdate(cfg, '/dev/null'));
  expect(out.result).toBe('held');
  expect(reruns).toEqual([]);
});

test('the code that takes over times the run from when it began, not from the hand-over', async () => {
  let calls = 0;
  const { command } = update('aaa', 'bbb', { now: Effect.sync(() => (calls++ === 0 ? 1000 : 9000)) });
  await Effect.runPromise(command.runUpdate(cfg, '/dev/null')).catch(() => undefined);
  expect(process.env['AGENTLAB_UPDATE_STARTED']).toBe('1000');
});

test('the run is timed from when the launcher began it, the build of a release included, and a hand-over keeps that', async () => {
  process.env['AGENTLAB_LAUNCHED'] = '500.25';
  const { command } = update('aaa', 'bbb', { now: Effect.succeed(9000) });
  expect(await Effect.runPromise(command.startedAt)).toBe(500.25);
  process.env['AGENTLAB_UPDATE_STARTED'] = '400'; // a run before the pull began earlier
  expect(await Effect.runPromise(command.startedAt)).toBe(400);
  delete process.env['AGENTLAB_UPDATE_STARTED'];
  await Effect.runPromise(command.runUpdate(cfg, '/dev/null')).catch(() => undefined);
  expect(process.env['AGENTLAB_UPDATE_STARTED']).toBe('500.25');
  delete process.env['AGENTLAB_LAUNCHED'];
  delete process.env['AGENTLAB_UPDATE_STARTED'];
  expect(await Effect.runPromise(command.startedAt)).toBe(9000); // started by hand through no launcher: now
});
