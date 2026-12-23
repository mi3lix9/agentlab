// The host's unit steps: run once, then left out while what they read and left is the same and the units run.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun } from '#tests/agentctl/support/layers.ts';
import { setupWith } from '#tests/agentctl/support/setup.ts';

let tmp = '';
let cleanup: () => void = () => undefined;

const target = (): { units: string; disks: string; valkey: string } => ({
  units: join(tmp, 'units'),
  disks: join(tmp, 'agentlab-disks'),
  valkey: join(tmp, 'valkey'),
});

beforeEach(() => {
  [tmp, cleanup] = tempDir('agentctl-units-');
  quiet();
  mkdirSync(target().units);
  mkdirSync(target().valkey);
  writeFileSync(join(target().units, 'agentlab.slice'), '[Slice]\n');
  writeFileSync(join(target().valkey, 'VERSION'), '9.0.0\n');
});

afterEach(() => {
  mock.restore();
  cleanup();
});

const cluster = (): ReturnType<typeof resolve> =>
  resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}/data"`));

// systemd and bash as they answer: the steps' runs counted, the units' state as `state` says
function host(state: { active: boolean; enabled: boolean; rc: number }) {
  let steps = 0;
  const run = fakeRun((cmd) => {
    if (cmd[0] === 'bash') {
      steps++;
      return [state.rc, 'ok: done'];
    }
    if (cmd[1] === 'is-active')
      return [0, Array.from({ length: cmd.length - 2 }, () => (state.active ? 'active' : 'inactive')).join('\n')];
    if (cmd[1] === 'is-enabled')
      return [0, Array.from({ length: cmd.length - 2 }, () => (state.enabled ? 'enabled' : 'disabled')).join('\n')];
    return [0, ''];
  });
  const { install, util } = setupWith({ util: { run }, target: target() });
  return {
    steps: () => steps,
    units: (cfg: ReturnType<typeof cluster>, dry = false): Promise<void> =>
      Effect.runPromise(install.units(cfg, `${tmp}/cluster.toml`, new Plan(dry, util))),
  };
}

describe('the unit steps of an apply', () => {
  test('run once, and not again while nothing they read or left changed and every unit runs', async () => {
    const cfg = cluster();
    const seen = host({ active: true, enabled: true, rc: 0 });
    await seen.units(cfg);
    expect(seen.steps()).toBe(2); // Valkey, then the units
    await seen.units(cfg);
    expect(seen.steps()).toBe(2);
    // a unit file changed on the host: the steps put it back
    writeFileSync(join(target().units, 'agentlab-queue.service'), '[Service]\n');
    await seen.units(cfg);
    expect(seen.steps()).toBe(4);
    await seen.units(cfg);
    expect(seen.steps()).toBe(4);
    // a new Valkey pin, or a cluster setting a unit is rendered from
    writeFileSync(join(target().valkey, 'VERSION'), '9.0.1\n');
    await seen.units(cfg);
    expect(seen.steps()).toBe(6);
    cfg.limits.total_memory = '3G';
    await seen.units(cfg);
    expect(seen.steps()).toBe(8);
  });

  test('run again when a unit is not running or not enabled, and for a dry run', async () => {
    const cfg = cluster();
    const state = { active: true, enabled: true, rc: 0 };
    const seen = host(state);
    await seen.units(cfg);
    state.active = false;
    await seen.units(cfg);
    expect(seen.steps()).toBe(4);
    state.active = true;
    state.enabled = false;
    await seen.units(cfg);
    expect(seen.steps()).toBe(6);
    state.enabled = true;
    await seen.units(cfg, true);
    expect(seen.steps()).toBe(7); // a dry run asks the units step alone, as it did
  });

  test('a unit that did not stay up is the warning, with its name', async () => {
    const cfg = cluster();
    const run = fakeRun((cmd) =>
      cmd[0] === 'bash' && cmd[1]?.endsWith('70-units.sh')
        ? [1, 'changed: agentlab-throttle.service\nFAILED: agentlab-throttle.service did not stay up (journalctl -u x)']
        : [0, ''],
    );
    const { install, util } = setupWith({ util: { run }, target: target() });
    await Effect.runPromise(install.units(cfg, `${tmp}/cluster.toml`, new Plan(false, util)));
    expect(OUT.warnings).toEqual([
      'host units not updated (FAILED: agentlab-throttle.service did not stay up (journalctl -u x)): run agentctl install --only units',
    ]);
  });

  test('a step that failed is not recorded as done', async () => {
    const cfg = cluster();
    const state = { active: true, enabled: true, rc: 1 };
    const seen = host(state);
    await seen.units(cfg);
    await seen.units(cfg);
    expect(seen.steps()).toBe(2); // each stopped at the Valkey step
    state.rc = 0;
    await seen.units(cfg);
    expect(seen.steps()).toBe(4);
  });
});
