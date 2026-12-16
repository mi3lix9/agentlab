// The copying of a backup: databases (each in a child process), queue snapshots, the owner-only folders, and the
// databases and queue put back from a set.
import { SERVICE_QUEUE_USER } from '@agentlab/core/channels';
import { MAX_DEPTH, SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { AGENT_UID, Failed, TimeoutExpired, Util, type UtilApi } from '@/core/util.ts';
import {
  channels,
  render,
  StacksDeployService,
  StacksQueuesService,
  type StacksDeploy,
  type StacksQueues,
} from '@/features/stacks/index.ts';
import { AGENT_QUEUE_DIR, BUSY_S, DB_SUFFIXES, HANG_S, parent, T3_DIR } from './utils/backup.ts';

type Auth = NonNullable<Parameters<StacksQueues['snapshot']>[1]>;

const VACUUM = join(import.meta.dir, 'vacuum.cli.ts');

export interface BackupsCopy {
  // every database file under `sub` below `base` (paths relative to `sub`), skipping caches and empty files; the walk
  // goes through open folders and skips links: an agent's link never makes root back up a file outside its folder
  databases(base: string, sub?: string): Effect.Effect<string[]>;
  // a consistent copy of the database `rel` below `base` at `dst`, or a failure saying why not: in a child process
  // (vacuum.cli.ts) killed when it hangs
  copyDb(base: string, rel: string, dst: string, busyS?: number): Effect.Effect<void, Failed | TimeoutExpired>;
  // one database of a backup (`src`) put back as `rel` in the agent's T3 folder, its stale sidecars removed; never
  // through a link the agent planted, and owned by the agent from the start
  putBack(agentPath: string, rel: string, src: string): Effect.Effect<void>;
  // a queue snapshot (`dump`) put back in the agent's queue folder, its AOF moved aside so the queue starts from the
  // snapshot; never through a link the agent planted
  putBackQueue(agentPath: string, dump: string, date: string): Effect.Effect<void>;
  // a folder copied with folders 0700 and files 0600; links are skipped, so nothing outside it is ever read; the files
  copyPrivate(src: string, dst: string): Effect.Effect<number>;
  // who a queue's snapshot runs as: on a person's channels queue the service's user (its default user may only ping),
  // elsewhere the default user
  queueAuth(cfg: Cluster, name: string): Effect.Effect<Auth | undefined, Failed>;
  // a snapshot of the queue `name` in its folder's dump.rdb
  snapshotQueue(cfg: Cluster, name: string, socket: string): Effect.Effect<void, Failed | TimeoutExpired>;
}

export class BackupsCopyService extends Context.Service<BackupsCopyService, BackupsCopy>()(
  'agentlab/backups/BackupsCopyService',
) {
  static make(util: UtilApi, deploy: StacksDeploy, queues: StacksQueues): BackupsCopy {
    const walk = (base: string, sub: string): string[] => {
      const out: string[] = [];
      const visit = (folder: SafeFolder, rel: string, depth: number): void => {
        for (const e of folder.entries()) {
          if (e.dir) {
            if (depth <= 1 || ['node_modules', '.git', 'cache', 'Cache'].includes(e.name)) continue;
            let child: SafeFolder;
            try {
              child = folder.folder(e.name);
            } catch {
              continue; // gone, or a link by now
            }
            try {
              visit(child, join(rel, e.name), depth - 1);
            } finally {
              child.close();
            }
            continue;
          }
          const st = folder.lstat(e.name);
          if (st?.isFile() && DB_SUFFIXES.some((x) => e.name.endsWith(x)) && st.size > 0) {
            // an empty file holds no data; T3's server-owner.sqlite is one, write-locked while t3 serve runs
            out.push(join(rel, e.name));
          }
        }
      };
      let top: SafeFolder;
      try {
        top = new SafeFolder(base, sub);
      } catch {
        return [];
      }
      try {
        visit(top, '', MAX_DEPTH);
      } finally {
        top.close();
      }
      return out.sort();
    };

    const privateCopy = (src: string, dst: string): Effect.Effect<number> =>
      Effect.gen(function* copying() {
        yield* Effect.sync(() => {
          mkdirSync(dst, { recursive: true, mode: 0o700 });
          chmodSync(dst, 0o700);
        });
        let files = 0;
        for (const e of yield* Effect.sync(() => readdirSync(src, { withFileTypes: true }))) {
          if (e.isDirectory()) files += yield* privateCopy(join(src, e.name), join(dst, e.name));
          else if (e.isFile()) {
            yield* Effect.sync(() => {
              copyFileSync(join(src, e.name), join(dst, e.name));
              chmodSync(join(dst, e.name), 0o600);
            });
            files++;
          }
        }
        return files;
      });

    const copyDb = (
      base: string,
      rel: string,
      dst: string,
      busyS: number,
    ): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* copying() {
        const tmp = `${dst}.tmp`;
        const gone = Effect.sync(() => {
          rmSync(tmp, { force: true });
        });
        yield* Effect.sync(() => {
          mkdirSync(dirname(dst), { recursive: true });
        });
        yield* gone;
        const [rc, out] = yield* util
          .run([process.execPath, VACUUM, base, rel, tmp, String(busyS)], { check: false, timeout: busyS + HANG_S })
          .pipe(
            Effect.tapError(() => gone), // no half copy left behind
            Effect.catchIf(
              (error): error is TimeoutExpired => error instanceof TimeoutExpired,
              () => Effect.fail(new Failed(`its copy hung (stopped after ${busyS + HANG_S} s)`)),
            ),
          );
        if (rc) {
          yield* gone;
          if (/locked|busy/i.test(out)) return yield* new Failed(`database is locked (gave up after ${busyS} s)`);
          return yield* new Failed(out.split('\n').findLast(Boolean) ?? `its copy failed (${rc})`);
        }
        yield* util.run(['mv', '-f', '--', tmp, dst]);
      });

    const queueAuth = (cfg: Cluster, name: string): Effect.Effect<Auth | undefined, Failed> =>
      Effect.gen(function* authing() {
        const who = channels.people(cfg).find((p) => channels.queueName(p) === name);
        if (who === undefined) return undefined;
        const password = ((yield* util.readText(channels.queueKey(cfg, who, SERVICE_QUEUE_USER))) ?? '').trim();
        if (!password) return yield* new Failed(`the password of its ${SERVICE_QUEUE_USER} user is missing`);
        return { user: SERVICE_QUEUE_USER, password };
      });

    return {
      databases: (base, sub = '') => Effect.sync(() => walk(base, sub)),
      copyDb: (base, rel, dst, busyS = BUSY_S) => copyDb(base, rel, dst, busyS),
      putBack: (agentPath, rel, src) =>
        Effect.sync(() => {
          using folder = new SafeFolder(agentPath, join(T3_DIR, parent(rel)), { create: true });
          const name = basename(rel);
          for (const sidecar of ['-wal', '-shm', '-journal']) folder.remove(name + sidecar); // a stale WAL would be replayed
          folder.copyFrom(name, src, { uid: AGENT_UID });
        }),
      putBackQueue: (agentPath, dump, date) =>
        Effect.sync(() => {
          using folder = new SafeFolder(agentPath, `home/${AGENT_QUEUE_DIR}`, { create: true });
          if (folder.lstat('appendonlydir')?.isDirectory()) {
            const aside = `appendonlydir.before-restore-${date}`;
            folder.rename('appendonlydir', folder.lstat(aside) ? `${aside}-${Date.now()}` : aside);
          }
          folder.copyFrom('dump.rdb', dump, { uid: AGENT_UID });
        }),
      copyPrivate: privateCopy,
      queueAuth,
      snapshotQueue: (cfg, name, socket) =>
        Effect.gen(function* snapshotting() {
          if (!name.startsWith('agent-')) {
            yield* queues.snapshot(socket, yield* queueAuth(cfg, name));
            return;
          }
          // the agent's queue lives in its container: asked from there
          const id = name.slice('agent-'.length);
          const cid = (yield* deploy.containers(cfg, `agentlab-agent-${id}`, 'agent'))[0];
          if (!cid) return yield* new Failed('its container is not running');
          const ask = (...args: string[]): Effect.Effect<string, Failed | TimeoutExpired> =>
            util
              .run(['docker', 'exec', '-u', 'agent', cid, 'valkey-cli', '-s', render.AGENT_QUEUE_SOCKET, ...args], {
                timeout: 30,
              })
              .pipe(Effect.map(([, out]) => out.trim()));
          const before = yield* ask('LASTSAVE');
          yield* ask('BGSAVE');
          for (let i = 0; i < 240; i++) {
            if ((yield* ask('LASTSAVE')) !== before) return;
            yield* util.sleep(0.5);
          }
          return yield* new Failed('the snapshot did not finish within 120 s');
        }),
    };
  }

  static layer: Layer.Layer<BackupsCopyService, never, Util | StacksDeployService | StacksQueuesService> = Layer.effect(
    BackupsCopyService,
    Effect.gen(function* made() {
      return BackupsCopyService.of(
        BackupsCopyService.make(yield* Util, yield* StacksDeployService, yield* StacksQueuesService),
      );
    }),
  );
}
