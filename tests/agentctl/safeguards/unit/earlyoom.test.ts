// earlyoom on the host: installed, its settings rendered, enabled; a dry run only says so.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { earlyoom, SafeguardsEarlyoomService } from '#agentctl/src/features/safeguards/index.ts';
import { quiet } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

beforeEach(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

// A host where earlyoom is (or isn't) installed and running, its settings file in memory; the systemctl calls it got.
function hostWith(state: { installed: boolean; running: boolean }) {
  const calls: string[][] = [];
  const files = new Map<string, string>();
  const util = utilWith({
    run: fakeRun(() => undefined, calls),
    readText: (path) => Effect.succeed(files.get(path)),
    writeIfChanged: (path, text) =>
      Effect.sync(() => {
        const changed = files.get(path) !== text;
        files.set(path, text);
        return changed;
      }),
  });
  const service = SafeguardsEarlyoomService.make(util, {
    installed: Effect.sync(() => state.installed),
    enabled: Effect.sync(() => state.running),
    active: Effect.sync(() => state.running),
  });
  return { calls, files, plan: (dry: boolean) => new Plan(dry, util), service };
}

test('its settings: act at 6% free, our tools first, never the host’s services or data stores', () => {
  const text = earlyoom.render();
  expect(text).toContain('EARLYOOM_ARGS="-m 6 -s 50 -r 3600 ');
  const prefer = /--prefer '([^']+)'/.exec(text)?.[1] ?? '';
  const avoid = /--avoid '([^']+)'/.exec(text)?.[1] ?? '';
  for (const name of ['bun', 'node', 'vitest', 'chromium', 'playwright', 'claude']) {
    expect(new RegExp(prefer).test(`/usr/bin/${name}`)).toBe(true);
  }
  for (const name of ['systemd', 'dockerd', 'containerd', 'jellyfin', 'postgres', 'coolify', 'tailscaled']) {
    expect(new RegExp(avoid).test(name)).toBe(true);
  }
  expect(new RegExp(avoid).test('valkey-server')).toBe(true);
  expect(new RegExp(prefer).test('nodejs-helper')).toBe(false);
});

test('a host without it gets it installed, configured and enabled', async () => {
  const state = { installed: false, running: false };
  const { calls, files, plan, service } = hostWith(state);
  const installs: string[][] = [];
  await Effect.runPromise(
    service.ensure(plan(false), (packages) =>
      Effect.sync(() => {
        installs.push(packages);
        state.installed = true;
      }),
    ),
  );
  expect(installs).toEqual([['earlyoom']]);
  expect(files.get(earlyoom.files.config)).toBe(earlyoom.render());
  expect(calls).toEqual([['systemctl', 'enable', '--now', 'earlyoom']]);
});

test('changed settings restart it; the same settings leave it alone', async () => {
  const { calls, files, plan, service } = hostWith({ installed: true, running: true });
  files.set(earlyoom.files.config, 'EARLYOOM_ARGS="-m 10"\n');
  await Effect.runPromise(service.ensure(plan(false), () => Effect.void));
  expect(calls).toEqual([['systemctl', 'restart', 'earlyoom']]);
  calls.length = 0;
  OUT.changes = [];
  await Effect.runPromise(service.ensure(plan(false), () => Effect.void));
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
});

test('a dry run shows what it would do and does nothing', async () => {
  const { calls, files, plan, service } = hostWith({ installed: false, running: false });
  await Effect.runPromise(service.ensure(plan(true), () => Effect.fail(new Failed('installed on a dry run'))));
  expect(calls).toEqual([]);
  expect(files.size).toBe(0);
  expect(OUT.changes.map((c) => [c.change.split(':')[0], c.done])).toEqual([
    ['install earlyoom (kills a runaway before the host freezes)', false],
    [`write ${earlyoom.files.config}`, false],
  ]);
});
