// The first start of the TypeScript host carries over what the Python watcher left in flight, once: the admin's queued
// jobs (jobs/queue/*.json) and the ones running in their units, the hub's pending button presses (requests/), and the
// agents' requests in the old <action>~companion~<name> form, each answered in that old form. Every step is recorded in
// <watch>/.migrations.json when done (a second start skips it), backs up what it takes in <watch>/.pre-ts/<step>/, and
// removes an input only once its job is in the queue.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION_NAME } from '@agentlab/core/names';
import { DISK, STACK } from '@agentlab/core/host';
import { writeJsonAtomicEffect } from '@agentlab/platform/files';
import { copyFile, mkdir, rm, symlink } from '@agentlab/platform/files/fs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { asTrimmedScalar as str } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { MAX_REQUEST_BYTES, REQUESTS_DIR } from '@agentlab/platform/requests';
import { HostContext } from '@/core/host-context.ts';
import { OLD_REQUEST, takeOld } from '@/features/companions/index.ts';
import { logPath, type UnitRun } from '@/features/deploys/index.ts';
import { knownContainer } from '@/features/stacks/index.ts';
import { startScan } from '@/features/storage/index.ts';
import { manageJob } from './utils/defs.ts';
import { manageOf, OLD_JOB, type Done, type Migrator } from './utils/migrate.ts';

type Step = (m: Migrator) => Effect.Effect<void, FsError>;

export class JobsMigrateService extends Context.Service<
  JobsMigrateService,
  {
    // Runs every step not done yet; returns the ones it ran.
    readonly migrate: (m: Migrator) => Effect.Effect<string[], FsError>;
  }
>()('agentlab/jobs/JobsMigrateService', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    const recordPath = join(host.paths.watch, '.migrations.json');

    const recorded = (): Done => {
      try {
        return JSON.parse(readFileSync(recordPath, 'utf8')) as Done;
      } catch {
        return {};
      }
    };

    const backupDir = (step: string): Effect.Effect<string, FsError> => {
      const dir = join(host.paths.watch, '.pre-ts', step);
      return Effect.as(mkdir(dir, { recursive: true, mode: 0o700 }), dir);
    };

    const addManage = (
      m: Migrator,
      id: string,
      op: string,
      args: Record<string, unknown>,
      by: string,
      run?: UnitRun,
    ): Effect.Effect<void> =>
      Effect.promise(async () => {
        const jobId = `manage-${id}`;
        if (await m.hostQueue.getJob(jobId)) return;
        if (op === 'storage.convert' && DISK.test(str(args['disk']))) {
          // the conversion job starts it, or follows the one under way
          await host.enqueue.convert(str(args['disk']), by);
          return;
        }
        const job = manageOf(op, args);
        // a job that doesn't fit is still added: its worker fails it at once with why, so it shows instead of vanishing
        const data = job ? { job, by, ...(run ? { run } : {}) } : { job: { op, ...args }, by };
        await m.hostQueue.add(manageJob.name, data, { ...manageJob.options, jobId });
      });

    // jobs/queue/<id>.json -> manage jobs, oldest first.
    const manageQueue: Step = (m) =>
      Effect.gen(function* queueing() {
        const dir = join(host.paths.watch, 'jobs', 'queue');
        if (!existsSync(dir)) return;
        const backup = yield* backupDir('manage-queue');
        for (const name of readdirSync(dir).sort()) {
          if (!name.endsWith('.json')) continue; // the hub's <id>.json.tmp, never finished
          const path = join(dir, name);
          yield* copyFile(path, join(backup, name));
          let raw: { id?: unknown; op?: unknown; args?: unknown; by?: unknown } = {};
          try {
            raw = JSON.parse(readFileSync(path, 'utf8')) as typeof raw;
          } catch {
            raw = {};
          }
          const id = str(raw.id);
          if (OLD_JOB.test(id)) {
            const args = typeof raw.args === 'object' && raw.args !== null ? (raw.args as Record<string, unknown>) : {};
            yield* addManage(m, id, str(raw.op), args, str(raw.by));
            const added = yield* Effect.promise(() => m.hostQueue.getJob(`manage-${id}`));
            if (!added && str(raw.op) !== 'storage.convert') continue; // kept for the next start
          }
          yield* rm(path, { force: true });
        }
      });

    // jobs/<id>.json still running in its unit -> a manage job that follows that unit to its end.
    const runningJobs: Step = (m) =>
      Effect.gen(function* running() {
        const dir = join(host.paths.watch, 'jobs');
        if (!existsSync(dir)) return;
        const backup = yield* backupDir('running-jobs');
        for (const name of readdirSync(dir).sort()) {
          const id = name.slice(0, -'.json'.length);
          if (!name.endsWith('.json') || !OLD_JOB.test(id)) continue;
          let job: { op?: unknown; args?: unknown; by?: unknown; state?: unknown; started?: unknown };
          try {
            job = JSON.parse(readFileSync(join(dir, name), 'utf8')) as typeof job;
          } catch {
            continue;
          }
          if (job.state !== 'running') continue;
          yield* copyFile(join(dir, name), join(backup, name));
          const run: UnitRun = {
            unit: `agentlab-job-${id}`,
            rc: join(dir, `${id}.rc`),
            log: join(dir, `${id}.log`),
            from: 0,
            startedMs: typeof job.started === 'number' ? Math.round(job.started * SECOND_MS) : 0, // the old file: seconds
          };
          // the hub reads a job's log by its job id
          const link = logPath(host, `manage-${id}`);
          if (!existsSync(link) && existsSync(run.log)) yield* symlink(run.log, link);
          const args = typeof job.args === 'object' && job.args !== null ? (job.args as Record<string, unknown>) : {};
          yield* addManage(m, id, str(job.op), args, str(job.by), run);
        }
      });

    // requests/<action>~<target>: the hub's buttons pressed just before the update.
    const hubRequests: Step = () =>
      Effect.gen(function* pressed() {
        const dir = join(host.paths.watch, 'requests');
        if (!existsSync(dir)) return;
        const names = readdirSync(dir).sort();
        yield* writeJsonAtomicEffect(join(yield* backupDir('hub-requests'), 'names.json'), names);
        for (const name of names) {
          const [action = '', ...rest] = name.split('~');
          const target = rest.join('~');
          const parts = target.split('~');
          const companion = parts[0] === 'companion' && COMPANION_NAME.test(parts[1] ?? '') ? (parts[1] ?? '') : '';
          const known = companion && host.cluster().companions.some((c) => c.name === companion);
          if (action === 'rescan') yield* Effect.promise(() => startScan(host));
          else if (action === 'cleanup') yield* Effect.promise(() => host.enqueue.janitor('from the hub'));
          else if (action === 'restart' && knownContainer(host, target, false))
            yield* Effect.promise(() => host.run(['docker', 'restart', target]));
          else if (action === 'deploy' && STACK.test(target))
            yield* Effect.promise(() => host.enqueue.manage({ op: 'stack.deploy', stack: target }, 'hub'));
          else if (action === 'remove' && known && parts.length === 2)
            yield* Effect.promise(() => host.enqueue.manage({ op: 'companion.remove', companion }, 'hub'));
          yield* rm(join(dir, name), { force: true }); // logs~: the hub asks again, now through the API
        }
      });

    // Each agent's old-form request files -> answered at once (secret, settings) or request jobs answered in the old
    // form; each backed up first, a secret's value left out. (The watcher's intake takes the ones written after this
    // start.)
    const agentRequests: Step = (m) =>
      Effect.gen(function* asked() {
        for (const a of host.cluster().agents) {
          const home = join(a.path, 'home');
          if (!a.path || !existsSync(home)) continue;
          let folder: SafeFolder;
          try {
            folder = new SafeFolder(home, REQUESTS_DIR);
          } catch {
            continue;
          }
          using requests = folder;
          const backup = join(yield* backupDir('agent-requests'), a.id);
          for (const filename of requests.names()) {
            const match = OLD_REQUEST.exec(filename);
            if (!match || filename.endsWith('.tmp') || !requests.isFile(filename)) continue;
            const action = match[1] ?? '';
            const text = requests.read(filename, MAX_REQUEST_BYTES + 1) ?? '';
            let payload: unknown;
            try {
              payload = JSON.parse(text);
            } catch {
              payload = undefined;
            }
            // the backup never holds a secret's value
            yield* mkdir(backup, { recursive: true, mode: 0o700 });
            const kept =
              action === 'secret' && typeof payload === 'object' && payload !== null
                ? { ...payload, value: '(left out)' }
                : action === 'secret'
                  ? '(left out)'
                  : (payload ?? text.slice(0, 200));
            yield* writeJsonAtomicEffect(join(backup, `${filename}.json`), kept, { mode: 0o600 });
            yield* Effect.promise(() =>
              takeOld(host, a.id, home, filename, text, (r, legacy) => m.request(a.id, r, legacy)),
            );
            requests.remove(filename);
          }
        }
      });

    // The job still running first: the host queue runs one at a time, oldest first, as the Python watcher did, so what
    // was queued behind it never starts agentctl beside it.
    const steps: [string, Step][] = [
      ['running-jobs', runningJobs],
      ['manage-queue', manageQueue],
      ['hub-requests', hubRequests],
      ['agent-requests', agentRequests],
    ];

    return {
      migrate: (m: Migrator) =>
        Effect.gen(function* migrating() {
          const record = recorded();
          const ran: string[] = [];
          for (const [step, run] of steps) {
            if (record[step]) continue;
            yield* run(m);
            record[step] = Date.now();
            yield* mkdir(host.paths.watch, { recursive: true });
            yield* writeJsonAtomicEffect(recordPath, record);
            ran.push(step);
          }
          return ran;
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<JobsMigrateService, never, HostContext> = Layer.effect(this, this.make);
}
