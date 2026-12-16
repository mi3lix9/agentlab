// What apply does about the host's own units: the watcher and throttle restart when they started before their code
// last changed, or by the reload an update or a full apply runs. Ported from cli/tests/test_updates.py.
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { lstatSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { Config } from '#agentctl/src/core/config.ts';
import { Steps } from '#agentctl/src/core/steps.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { ApplyCommand } from '#agentctl/src/features/apply/command.ts';
import type { CompanionsTemplate } from '#agentctl/src/features/companions/index.ts';
import { HttpsNotReady, type NetworkHosts, type NetworkSetup } from '#agentctl/src/features/network/index.ts';
import type {
  SafeguardsEarlyoom,
  SafeguardsStoragegc,
  SafeguardsUnits,
  SafeguardsWslhost,
} from '#agentctl/src/features/safeguards/index.ts';
import type { SetupInstall } from '#agentctl/src/features/setup/index.ts';
import {
  StacksBuilderService,
  StacksChannelsService,
  StacksQueueFoldersService,
} from '#agentctl/src/features/stacks/index.ts';
import type { StorageConvert, StorageEnsure, StoragePoolfolders } from '#agentctl/src/features/storage/index.ts';
import type { HostAgentEnsure } from '#agentctl/src/features/host-agent/index.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { CLUSTER } from '#tests/agentctl/support/update-stack.ts';
import { ONE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/update-parts.ts';

afterEach(() => {
  quiet();
});

// a service of another feature that answers only what a test names (what it leaves out is never called)
const partly = <T>(parts: Partial<T>): T => parts as T;
const nothing = (): Effect.Effect<void> => Effect.void;

describe('HostServices', () => {
  async function restarts(changed: number): Promise<string[]> {
    quiet();
    const started: Record<string, string> = { 'agentlab-watch.service': '@1000', 'agentlab-throttle.service': '@3000' };
    const calls: string[][] = [];
    const fake = utilWith({
      run: fakeRun((cmd) => [0, cmd[1] === 'show' ? (started[cmd.at(-1) ?? ''] ?? '') : ''], calls),
    });
    await Effect.runPromise(applyWith(fake).host.hostServices(new Plan(false, fake), changed));
    return calls.filter((c) => c[1] === 'restart').map((c) => c.at(-1) ?? '');
  }

  test('only services older than their code restart', async () => {
    expect(await restarts(2000)).toEqual(['agentlab-watch.service']);
    expect(await restarts(500)).toEqual([]);
  });

  test('the code time is the newest source file, tests and dependencies left out', () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/watch/node_modules`, { recursive: true });
      mkdirSync(`${d}/watch/test`, { recursive: true });
      const files: [string, number][] = [
        ['cluster.ts', 100],
        ['watch/store.ts', 200],
        ['watch/store.test.ts', 700],
        ['watch/test/fake.ts', 800],
        ['watch/node_modules/x.ts', 900],
      ];
      for (const [name, t] of files) {
        writeFileSync(`${d}/${name}`, '');
        utimesSync(`${d}/${name}`, t, t);
      }
      expect(Effect.runSync(applyWith().host.codeChangedAt([d]))).toBe(200);
    } finally {
      done();
    }
  });

  test('in a release, the switch to it is the code change: git archive gives every file the commit time', () => {
    const [d, done] = tempDir();
    try {
      const { host } = applyWith();
      mkdirSync(`${d}/rel/abc-none`, { recursive: true });
      symlinkSync('abc-none', `${d}/rel/current`);
      const switched = lstatSync(`${d}/rel/current`).mtimeMs / 1000;
      expect(Effect.runSync(host.releaseSwitchedAt(`${d}/rel/current`, `${d}/rel/abc-none`))).toBe(switched);
      expect(Effect.runSync(host.releaseSwitchedAt(`${d}/rel/current`, d))).toBeNull(); // a development checkout
      expect(Effect.runSync(host.releaseSwitchedAt(`${d}/nowhere`, d))).toBeNull();
    } finally {
      done();
    }
  });

  // A dry apply with the host units running since long before the code: what the file times would restart. One fake host
  // answers every command; the other features' steps answer that they have nothing to do.
  async function dryApply(inPlace: boolean, only: string[] | null, released: boolean): Promise<string[]> {
    const [d, done] = tempDir();
    try {
      quiet();
      const path = `${d}/cluster.toml`;
      writeFileSync(path, CLUSTER.replace('{data}', d));
      const fakeHost = utilWith({
        run: (cmd) =>
          Effect.succeed<[number, string]>(cmd[0] === 'systemctl' ? [0, cmd[1] === 'show' ? '@1' : ''] : [1, '']),
      });
      const stacks = stacksOver(fakeHost);
      const images = { ...stacks.images, absent: () => Effect.succeed([]) };
      const update = updatesWith({
        util: fakeHost,
        deploy: stacks.deploy,
        health: stacks.health,
        images,
        pins: stacks.pins,
        layout: stacks.layout,
        render: stacks.render,
        reload: {
          currentRelease: () => Effect.succeed(released ? { dir: d, name: 'abc-none' } : null),
          reload: () => Effect.succeed({ host: [], restarted: [], recorded: [], containers: [], stuck: [] }),
        },
      });
      const { keys, files, host } = applyWith(fakeHost);
      const apply = ApplyCommand.make(
        fakeHost,
        Config.make(fakeHost),
        Steps.make(true),
        files,
        keys,
        host,
        StacksBuilderService.make(fakeHost),
        StacksChannelsService.make(fakeHost),
        stacks.deploy,
        stacks.health,
        images,
        StacksQueueFoldersService.make(fakeHost),
        stacks.render,
        update.reload,
        update.rollout,
        partly<SetupInstall>({ basePackages: nothing, units: nothing, aptInstall: nothing }),
        partly<SafeguardsEarlyoom>({ ensure: nothing }),
        partly<SafeguardsUnits>({ ensure: nothing }),
        partly<SafeguardsWslhost>({ isWsl: Effect.succeed(false), ensure: nothing }),
        partly<SafeguardsStoragegc>({
          guard: nothing,
          growth: () => Effect.succeed(0),
          clean: () => Effect.succeed({ images: [], volumes: [], build_cache: 0, freed: 0 }),
        }),
        partly<NetworkHosts>({ ensure: nothing }),
        partly<NetworkSetup>({ syncPeople: nothing }),
        partly<CompanionsTemplate>({ updateAll: () => Effect.succeed({}) }),
        partly<StorageConvert>({ start: () => Effect.succeed(null) }),
        partly<StorageEnsure>({ ensure: () => Effect.succeed([]) }),
        partly<StoragePoolfolders>({ writeMounts: nothing, ensure: () => Effect.succeed(new Set()) }),
        partly<HostAgentEnsure>({ settle: nothing }),
      );
      const cfg = await Effect.runPromise(Config.make(fakeHost).load(path));
      await Effect.runPromise(apply.apply(cfg, path, true, null, false, only && new Set(only), false, inPlace));
      return OUT.changes.map((c) => c.change).filter((c) => c.startsWith('restart agentlab-'));
    } finally {
      done();
    }
  }

  const BOTH = [
    'restart agentlab-watch.service onto its new code',
    'restart agentlab-throttle.service onto its new code',
  ];

  test('a standalone apply with `only` restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, ['sara'], true)).toEqual(BOTH);
  });

  test('a standalone apply with no release restarts the host units by file times: it has no reload', async () => {
    expect(await dryApply(true, null, false)).toEqual(BOTH);
  });

  test('a full standalone apply leaves the host units to its own reload, which restarts them by their code key', async () => {
    expect(await dryApply(true, null, true)).toEqual([]);
  });

  test("an update's apply leaves the host units to the reload the update runs, whatever it has", async () => {
    expect(await dryApply(false, null, false)).toEqual([]);
  });
});

describe('HTTPS', () => {
  test('apply warns about HTTPS that is not ready, and rethrows any other error from finishing it', async () => {
    const cfg = resolve(ONE);
    const finishing = (failure: Failed | HttpsNotReady) =>
      applyWith(utilWith(), { setup: { finishHttps: () => Effect.fail(failure) } }).host.finishHttps(
        cfg,
        new Plan(false),
      );
    quiet(); // warnings are collected only in the quiet (--json) output, which a file starts without
    await Effect.runPromise(finishing(new HttpsNotReady({ message: 'the sign-in app is missing' })));
    expect(OUT.warnings).toEqual(['HTTPS is not ready: the sign-in app is missing']);
    quiet();
    const refusal = await Effect.runPromise(Effect.flip(finishing(new Failed('cloudflare answered 500'))));
    expect(refusal).toBeInstanceOf(Failed);
    expect(refusal).not.toBeInstanceOf(HttpsNotReady);
    expect(refusal.message).toBe('cloudflare answered 500');
    expect(OUT.warnings).toEqual([]);
  });
});
