// Nightly backups (the host's `backup` job runs `agentctl backup run`): agents' T3 and companion databases, the
// WhatsApp sessions, Docket's database, every stack's queue (a snapshot of each), hub state, the secrets, state and
// bark folders (owner-only, 0600) and the config. Sets are kept [backups] keep_days, and fewer when they would pass
// their cap in the disk budget. A set put back (`backup restore`) swaps one agent's databases while it is stopped.
import { gb } from '@agentlab/core/storage';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';
import { chmodSync, copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { Failed, Needs, Plan, Util, type UtilApi } from '@/core/util.ts';
import { channels, render, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import { BackupsCopyService, type BackupsCopy } from './copy.service.ts';
import { BackupsSetsService, type BackupsSets } from './sets.service.ts';
import {
  AGENT_QUEUE_DIR,
  DAY,
  day,
  lostText,
  type Lost,
  newestTooBig,
  PRIVATE_FOLDERS,
  root,
  setName,
  T3_DIR,
  t3Root,
  WORK,
  type Done,
} from './utils/backup.ts';

export interface BackupsRun {
  // tonight's set; fails (after it is all done) when a database or queue could not be copied
  runBackup(cfg: Cluster, configPath: string, today?: Date): Effect.Effect<Done, Fails>;
  // one agent's T3 databases (and its queue's snapshot, when the backup has one) put back as they were on `date`; the
  // agent is stopped while they are swapped
  // an encrypted set (<date>.tar.age) needs `identity`, the age identity file; only the agent's members are decrypted
  restore(
    cfg: Cluster,
    date: string,
    agentId: string,
    yes?: boolean,
    identity?: string,
  ): Effect.Effect<{ restored: string[] }, Fails>;
}

// What a step failed with, as text; undefined when it went through.
const failure = <E>(step: Effect.Effect<void, E>): Effect.Effect<string | undefined> =>
  step.pipe(
    Effect.as(undefined),
    Effect.catchCause((cause) => Effect.succeed(errorText(Cause.squash(cause)))),
  );

export class BackupsRunService extends Context.Service<BackupsRunService, BackupsRun>()(
  'agentlab/backups/BackupsRunService',
) {
  static make(util: UtilApi, copy: BackupsCopy, sets: BackupsSets, deploy: StacksDeploy): BackupsRun {
    // [name, base, folder below it]: an agent's folders are walked from its own, part by part
    const databaseSources = (cfg: Cluster): [string, string, string][] => [
      ...cfg.agents.map((a): [string, string, string] => [`agents/${a.id}`, a.path, T3_DIR]),
      ...cfg.companions.map((c): [string, string, string] => [
        `companions/${c.name}`,
        `${cfg.data}/companions/${c.name}`,
        '',
      ]),
      // a WhatsApp channel's session: a restore keeps the phone linked
      ...cfg.channels
        .filter((c) => c.app === 'whatsapp')
        .map((c): [string, string, string] => [`whatsapp/${c.id}`, channels.sessionOf(cfg, c.owner, c.id), '']),
      ['docket', `${cfg.data}/docket`, ''],
    ];

    // [name, socket, folder, folder below it]: the queues on the host's side of each stack, and each agent's own
    const queueSources = (cfg: Cluster): [string, string, string, string][] => [
      ...render.queues(cfg).map(({ name }): [string, string, string, string] => {
        const dir = render.queueDir(cfg, name);
        return [name, `${dir}/valkey.sock`, dir, ''];
      }),
      ...cfg.agents.map((a): [string, string, string, string] => [
        `agent-${a.id}`,
        '',
        a.path,
        `home/${AGENT_QUEUE_DIR}`,
      ]),
    ];

    const runBackup = (cfg: Cluster, configPath: string, today: Date): Effect.Effect<Done, Fails> =>
      Effect.gen(function* running() {
        yield* util.needRoot('agentctl backup run');
        const date = day(today);
        const recipient = cfg.backups.recipient;
        const work = `${root(cfg)}/${WORK}`;
        // with a recipient the set is built in the work folder (root's alone, removed whatever happens) and only its
        // encrypted file is kept
        const dest = recipient ? `${work}/${date}` : `${root(cfg)}/${date}`;
        yield* Effect.sync(() => {
          rmSync(work, { recursive: true, force: true }); // what a run that was killed left
          mkdirSync(dest, { recursive: true, mode: 0o700 });
          if (recipient) chmodSync(work, 0o700);
        });
        let copied = 0;
        const failed: Lost[] = [];
        for (const [name, base, sub] of databaseSources(cfg)) {
          for (const rel of yield* copy.databases(base, sub)) {
            const error = yield* failure(copy.copyDb(base, join(sub, rel), join(dest, name, rel)));
            if (error === undefined) copied++;
            else failed.push({ name: `${name}/${rel}`, why: error });
          }
        }
        let snapshots = 0;
        for (const [name, socket, base, sub] of queueSources(cfg)) {
          const folder = yield* Effect.sync(() => {
            try {
              return new SafeFolder(base, sub);
            } catch {
              return undefined;
            }
          });
          if (!folder) continue;
          const outcome = yield* Effect.gen(function* snapshotting() {
            if (socket && !(yield* util.exists(socket))) return 'skipped' as const;
            yield* copy.snapshotQueue(cfg, name, socket);
            const target = join(dest, 'queues', name, 'dump.rdb');
            yield* Effect.sync(() => {
              mkdirSync(dirname(target), { recursive: true });
            });
            if (!(yield* Effect.sync(() => folder.copyTo('dump.rdb', target))))
              return yield* new Failed('its dump.rdb is missing or not a plain file');
            return 'taken' as const;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                folder.close();
              }),
            ),
            Effect.catchCause((cause) => Effect.succeed(errorText(Cause.squash(cause)))),
          );
          if (outcome === 'taken') snapshots++;
          else if (outcome !== 'skipped') failed.push({ name: `queues/${name}`, why: outcome });
        }
        yield* Effect.sync(() => {
          copyFileSync(configPath, `${dest}/cluster.toml`);
        });
        const hubState = `${cfg.data}/hub/data`;
        if (yield* util.isDir(hubState)) {
          yield* Effect.sync(() => {
            cpSync(hubState, `${dest}/hub`, { recursive: true, force: true, preserveTimestamps: true });
          });
        }
        for (const name of PRIVATE_FOLDERS) {
          if (yield* util.isDir(`${cfg.data}/${name}`))
            yield* copy.copyPrivate(`${cfg.data}/${name}`, `${dest}/${name}`);
        }
        if (recipient) {
          yield* sets.secure(cfg, date); // the tar holds folders 0700 and files 0600, as a plain set does
          yield* copy.seal(dest, `${root(cfg)}/${setName(date, true)}`, recipient);
          yield* Effect.sync(() => {
            rmSync(work, { recursive: true, force: true });
            rmSync(`${root(cfg)}/${date}`, { recursive: true, force: true }); // a plain set of the same night
          });
        }
        yield* sets.secure(cfg, date);
        const pruned = yield* sets.prune(cfg, today);
        const capped = yield* sets.capBackups(cfg);
        const removed = [
          ...pruned.map((d) => `${d} (older than ${cfg.backups.keep_days} days)`),
          ...capped.gone.map(([d, bytes]) => `${d} (${gb(bytes)}, to keep backups under their ${gb(capped.cap)} cap)`),
        ];
        yield* util.say(
          `backup ${date}: ${copied} databases, ${snapshots} queues` +
            (recipient ? ', encrypted' : '') +
            (failed.length ? `, ${failed.length} failed` : '') +
            (removed.length ? `, removed ${removed.join(', ')}` : ''),
        );
        const tooBig = newestTooBig(capped);
        if (tooBig) yield* util.warn(tooBig);
        if (failed.length) return yield* new Failed(lostText(failed, copied + snapshots + failed.length));
        return { date, databases: copied, queues: snapshots, pruned: [...pruned, ...capped.gone.map(([d]) => d)] };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(`${root(cfg)}/${WORK}`, { recursive: true, force: true });
          }),
        ),
      );

    // `set` is the night's set as a folder: its own, or the encrypted one's members taken out
    const restoreFrom = (
      cfg: Cluster,
      set: string,
      date: string,
      agentId: string,
      yes: boolean,
    ): Effect.Effect<{ restored: string[] }, Fails> =>
      Effect.gen(function* restoring() {
        const src = `${set}/agents/${agentId}`;
        if (!(yield* util.isDir(src)))
          return yield* new Failed(`no backup of ${agentId} on ${date} (agentctl backup list)`);
        const target = t3Root(cfg, agentId);
        const dbs = yield* copy.databases(src);
        const queueDump = `${set}/queues/agent-${agentId}/dump.rdb`;
        const agentPath = config.agent(cfg, agentId).path;
        const stack = `agentlab-agent-${agentId}`;
        const hasQueue = yield* util.exists(queueDump);
        const lines = [
          `stop ${stack}`,
          ...dbs.map((rel) => `REPLACE ${target}/${rel} with the ${date} copy (newer chats in it are lost)`),
          ...(hasQueue ? [`REPLACE its queue with the ${date} snapshot (jobs since are run again or lost)`] : []),
          `start ${stack}`,
        ];
        for (const line of lines) yield* util.say(`  ${line}`);
        if (!yes) return yield* new Needs("restoring overwrites the agent's current chats: re-run with --yes");
        yield* util.needRoot('agentctl backup restore');
        const plan = new Plan(false, util);
        yield* deploy.stop(cfg, stack, plan);
        for (const rel of dbs) yield* copy.putBack(agentPath, rel, join(src, rel));
        if (hasQueue) yield* copy.putBackQueue(agentPath, queueDump, date);
        yield* deploy.start(cfg, stack, plan);
        return { restored: dbs };
      });

    const restore = (
      cfg: Cluster,
      date: string,
      agentId: string,
      yes: boolean,
      identity: string | undefined,
    ): Effect.Effect<{ restored: string[] }, Fails> =>
      Effect.gen(function* restoring() {
        if (!DAY.test(date))
          return yield* new Failed(`'${date}' is no backup date: use YYYY-MM-DD (agentctl backup list)`);
        const folder = `${root(cfg)}/${setName(date, false)}`;
        if (yield* util.isDir(folder)) return yield* restoreFrom(cfg, folder, date, agentId, yes);
        const file = `${root(cfg)}/${setName(date, true)}`;
        if (!(yield* util.isFile(file)))
          return yield* new Failed(`no backup of ${agentId} on ${date} (agentctl backup list)`);
        if (!identity) {
          return yield* new Failed(
            `the ${date} backup is encrypted: restore it with --identity <your age identity file>`,
          );
        }
        if (!(yield* util.isFile(identity))) return yield* new Failed(`--identity ${identity} is not a file`);
        yield* util.needRoot('agentctl backup restore');
        // the agent's members are taken out into the work folder (root's alone), removed whatever happens
        const work = `${root(cfg)}/${WORK}`;
        yield* Effect.sync(() => {
          rmSync(work, { recursive: true, force: true });
          mkdirSync(work, { recursive: true, mode: 0o700 });
          chmodSync(work, 0o700);
        });
        const set = `${work}/${date}`;
        return yield* copy.unseal(file, identity, set, [`agents/${agentId}`, `queues/agent-${agentId}`]).pipe(
          Effect.andThen(restoreFrom(cfg, set, date, agentId, yes)),
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(work, { recursive: true, force: true });
            }),
          ),
        );
      });

    return {
      runBackup: (cfg, configPath, today = new Date()) => runBackup(cfg, configPath, today),
      restore: (cfg, date, agentId, yes, identity) => restore(cfg, date, agentId, yes ?? false, identity),
    };
  }

  static layer: Layer.Layer<
    BackupsRunService,
    never,
    Util | BackupsCopyService | BackupsSetsService | StacksDeployService
  > = Layer.effect(
    BackupsRunService,
    Effect.gen(function* made() {
      return BackupsRunService.of(
        BackupsRunService.make(
          yield* Util,
          yield* BackupsCopyService,
          yield* BackupsSetsService,
          yield* StacksDeployService,
        ),
      );
    }),
  );
}
