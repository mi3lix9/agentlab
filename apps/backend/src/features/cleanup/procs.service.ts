// The cleanup of orphaned and zombie processes inside an agent's container, read from the host's /proc. One that is a
// test run, a headless browser or node/bun, has lived ORPHAN_HOURS and works outside any live chat's folder is stopped
// with everything it started; every other orphan, and every zombie, is reported with why it stays. (The agent's own
// worker already stops orphans that sit idle; these are the ones still burning CPU.)
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { plural } from '@agentlab/platform/utils/text';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { ageText } from '@agentlab/core/text-rules';
import {
  bootOf,
  descendants,
  kindOf,
  ORPHAN_HOURS,
  procOf,
  STOP_WAIT_MS,
  SUPERVISOR,
  supervisedPids,
  TICKS,
  worktreeOf,
  zombieItems,
  type Proc,
} from './utils/procs.ts';

export interface Sweep {
  chats: Effect.Effect<Map<string, number | null> | undefined>; // the agent's chatsDone (scan.service.ts)
  proc?: string;
  now?: number; // epoch ms
  kill?: (pid: number) => void;
  waitMs?: number;
}

export interface CleanupProcs {
  // every process in the pid namespace of the container whose init is `init` (a host pid)
  readonly readProcs: (init: number, proc?: string) => Effect.Effect<Proc[]>;
  readonly sweep: (agent: string, cid: string, dry: boolean, opts: Sweep) => Effect.Effect<CleanupItem[]>;
}

const text = (path: string): string => readFileSync(path, 'utf8');

export class CleanupProcsService extends Context.Service<CleanupProcsService, CleanupProcs>()(
  'agentlab/cleanup/CleanupProcsService',
) {
  static make(host: Host): CleanupProcs {
    const link = (path: string): string => {
      try {
        return readlinkSync(path);
      } catch {
        return '';
      }
    };

    const readProc = (proc: string, pid: number): Proc | undefined => {
      try {
        return procOf(
          pid,
          text(`${proc}/${pid}/stat`),
          text(`${proc}/${pid}/status`),
          text(`${proc}/${pid}/cmdline`),
          link(`${proc}/${pid}/cwd`),
        );
      } catch {
        return undefined; // gone meanwhile, or unreadable
      }
    };

    const term = (pid: number): void => {
      process.kill(pid, 'SIGTERM');
    };

    // SIGTERM to each process that is still the one seen (a pid reused meanwhile is left alone); the pids that refused.
    const stop = (tree: readonly Proc[], proc: string, kill: (pid: number) => void): number[] => {
      const failed: number[] = [];
      for (const p of tree) {
        if (readProc(proc, p.pid)?.start !== p.start) continue;
        try {
          kill(p.pid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failed.push(p.pid);
        }
      }
      return failed;
    };

    // The pids /proc still shows as the same live process once `waitMs` passed (a zombie has stopped).
    const stillRunning = (tree: readonly Proc[], proc: string, waitMs: number): Effect.Effect<number[]> =>
      Effect.gen(function* waiting() {
        const live = (): number[] =>
          tree
            .filter((p) => {
              const now = readProc(proc, p.pid);
              return now?.start === p.start && now.state !== 'Z';
            })
            .map((p) => p.pid);
        for (const until = performance.now() + waitMs; ;) {
          const left = live();
          if (!left.length || performance.now() >= until) return left;
          yield* Effect.sleep(Math.min(200, waitMs));
        }
      });

    const readProcs = (init: number, proc: string): Proc[] => {
      const ns = link(`${proc}/${init}/ns/pid`);
      if (!ns) return [];
      const out: Proc[] = [];
      const pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
      for (const name of pids.toSorted((a, b) => Number(a) - Number(b))) {
        if (link(`${proc}/${name}/ns/pid`) !== ns) continue;
        const p = readProc(proc, Number(name));
        if (p) out.push(p);
      }
      return out;
    };

    // The container's processes; [] when it has stopped or its init can't be found.
    const processesOf = (cid: string, proc: string): Effect.Effect<[number, Proc[]]> =>
      Effect.gen(function* inspecting() {
        const { code, out } = yield* Effect.promise(() => host.run(['docker', 'inspect', '-f', '{{.State.Pid}}', cid]));
        const init = Number(out.trim());
        if (code !== 0 || !Number.isInteger(init) || init <= 0) return [0, []] as [number, Proc[]];
        return [init, readProcs(init, proc)] as [number, Proc[]];
      });

    // supervisord's own pid and its programs' (the container's pids); undefined when it can't say.
    const supervised = (cid: string): Effect.Effect<Set<number> | undefined> =>
      Effect.promise(async () => {
        const { code, out } = await host.run([
          'docker',
          'exec',
          '-u',
          'agent',
          cid,
          'sh',
          '-c',
          `${SUPERVISOR} pid && ${SUPERVISOR} pid all`,
        ]);
        return supervisedPids(code, out);
      });

    const sweep = (agent: string, cid: string, dry: boolean, opts: Sweep): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* sweeping() {
        const proc = opts.proc ?? '/proc';
        const now = opts.now ?? Date.now();
        const kill = opts.kill ?? term;
        const [init, all] = yield* processesOf(cid, proc);
        if (!all.length) return [];
        const item = (name: string, outcome: CleanupItem['outcome'], why: string): CleanupItem => ({
          kind: 'process',
          agent,
          name,
          outcome,
          why,
          bytes: 0,
        });
        const zombies = all.filter((p) => p.state === 'Z');
        const children = all.filter((p) => p.parent === init && p.inner !== 1 && p.state !== 'Z');
        if (!children.length && !zombies.length) return [];
        const own = yield* supervised(cid);
        if (!own)
          return [item('processes', 'skipped', "supervisord didn't say which processes are its own, so none stopped")];
        const orphans = children.filter((p) => !own.has(p.inner));
        const items: CleanupItem[] = [];
        const stopped = new Set<number>();
        let done: Map<string, number | null> | undefined;
        let busy: boolean | undefined;
        if (orphans.length) done = yield* opts.chats;
        const boot = orphans.length ? bootOf(text(`${proc}/stat`)) : 0;
        for (const p of orphans) {
          const kind = kindOf(p.argv);
          const name = kind ?? basename(p.argv[0] ?? '?');
          const age = now - (boot + (p.start / TICKS) * SECOND_MS);
          if (p.uid === 0) {
            items.push(item(name, 'skipped', 'runs as root in the agent'));
            continue;
          }
          if (!kind) {
            items.push(item(name, 'skipped', 'not a test run, headless browser, node or bun'));
            continue;
          }
          if (age < ORPHAN_HOURS * HOUR_MS) {
            items.push(
              item(name, 'skipped', `orphaned, but started ${ageText(age)} ago; stopped after ${ORPHAN_HOURS} h`),
            );
            continue;
          }
          if (!done) {
            items.push(item(name, 'skipped', "the agent's T3 didn't answer, so a live chat can't be ruled out"));
            continue;
          }
          const wt = worktreeOf(p.cwd, done);
          const since = wt === undefined ? undefined : done.get(wt);
          if (wt !== undefined && since === null) {
            items.push(item(name, 'skipped', "its folder is a live chat's worktree"));
            continue;
          }
          if (since !== undefined && since !== null && now - since < ORPHAN_HOURS * HOUR_MS) {
            items.push(item(name, 'skipped', `its chat finished ${ageText(now - since)} ago`));
            continue;
          }
          if (wt === undefined) {
            busy ??= yield* Effect.promise(() =>
              askAccounts(host, agent, cid, runtime.busy, {}).then(
                (r) => r.busy,
                () => true, // an agent that can't say counts as busy
              ),
            );
            if (busy) {
              items.push(item(name, 'skipped', "a chat is running and this isn't in a finished chat's worktree"));
              continue;
            }
          }
          const tree = [p, ...descendants(all, p.pid)];
          const failed = dry ? [] : stop(tree, proc, kill);
          const alive = dry || failed.length ? [] : yield* stillRunning(tree, proc, opts.waitMs ?? STOP_WAIT_MS);
          for (const t of tree) if (!failed.includes(t.pid) && !alive.includes(t.pid)) stopped.add(t.pid);
          const started = tree.length > 1 ? `, with ${plural(tree.length - 1, 'process', 'processes')} it started` : '';
          const ran = ageText(age);
          if (failed.length) items.push(item(name, 'failed', `orphaned ${ran}; it would not stop`));
          else if (alive.length) {
            const wait = (opts.waitMs ?? STOP_WAIT_MS) / SECOND_MS;
            items.push(item(name, 'failed', `orphaned ${ran}; sent SIGTERM, still running after ${wait} s`));
          } else items.push(item(name, 'cleaned', `orphaned, its session gone; running ${ran}${started}`));
        }
        items.push(...zombieItems(agent, zombies, init, stopped));
        return items;
      });

    return { readProcs: (init, proc = '/proc') => Effect.sync(() => readProcs(init, proc)), sweep };
  }

  static readonly layer: Layer.Layer<CleanupProcsService, never, HostContext> = Layer.effect(
    CleanupProcsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CleanupProcsService.of(CleanupProcsService.make(host));
    }),
  );
}
