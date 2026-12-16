// A code deploy without recreating a container: the units whose key moved restart in place, side by side, each behind a
// health gate of its own, and code.json records the key each unit last started with. The units, the record's shape and
// what a container's state says are utils/reload.ts.
import { realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Steps, type StepsApi } from '@/core/steps.ts';
import { Failed, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { release, StacksDeployService, StacksLayoutService } from '@/features/stacks/index.ts';
import { UpdatesAgentreloadService, type UpdatesAgentreload } from './agentreload.service.ts';
import { UpdatesCodekeyService, type UpdatesCodekey } from './codekey.service.ts';
import {
  healthy,
  HOST,
  HOST_UNITS,
  inUseText,
  parseState,
  READY_S,
  recordedFrom,
  recordPath,
  restartedLine,
  STEADY_S,
  units,
  whyNot,
  type Need,
  type Reloaded,
  type Running,
  type Started,
  type State,
  type Unit,
} from './utils/reload.ts';
import type { Job, Part } from './utils/codekey.ts';
import type { RunFailure } from './utils/types.ts';

export interface UpdatesReload {
  // what code.json says each unit started with
  recorded(cfg: Cluster): Effect.Effect<Record<string, Started>>;
  // the releases some unit loaded its code from, one name a line in <releases>/.inuse
  keepReleases(cfg: Cluster, current: string, dir?: string): Effect.Effect<void>;
  // the release folder `current` names, by its real path and its name; null when there is none
  currentRelease(link?: string): Effect.Effect<{ dir: string; name: string } | null>;
  // the jobs of a release: the services of ours that run from it and, when it holds their commands, the agents
  jobs(cfg: Cluster, dir: string, resume?: boolean): Effect.Effect<Job[], RunFailure>;
  // what each job needs: restart (a key moved), record (its container started on this release this run), current
  // (nothing), down (no running container: nothing to restart; a stopped one stays stopped), stale (its container does
  // not mount the releases yet: its own update brings it)
  needs(cfg: Cluster, dir: string, known: Record<string, Started>, resume?: boolean): Effect.Effect<Need[], RunFailure>;
  // '' once every container of the unit is healthy and has stayed so for STEADY_S without restarting itself; else why not
  ready(cfg: Cluster, unit: Unit): Effect.Effect<string, RunFailure>;
  // restart the unit's container and wait for it: '' when it came up, else why not
  restart(cfg: Cluster, unit: Unit): Effect.Effect<string, RunFailure>;
  // the host units that run now whose code moved since they started, restarted in place; records the key
  reloadHost(cfg: Cluster, plan: Plan, dir: string): Effect.Effect<string[], RunFailure>;
  // bring every unit to the code of `current`: restart those whose key moved, side by side; the first failure's reason
  // (after the others finished) fails, so the caller can go back to the release before; units that came up are
  // recorded either way. A job that cannot be restarted and is left for a person (an agent whose programs would not stop)
  // does not fail the reload: it is in `stuck`, and `skip` (job ids) leaves jobs out, so a second reload does not retry them;
  // `resume`: an agent whose programs would not stop is restarted whole even while a T3 turn runs (T3 resumes it)
  reload(
    cfg: Cluster,
    plan: Plan,
    releases?: string,
    skip?: string[],
    resume?: boolean,
  ): Effect.Effect<Reloaded, Failed | RunFailure>;
}

export class UpdatesReloadService extends Context.Service<UpdatesReloadService, UpdatesReload>()(
  'agentlab/updates/UpdatesReloadService',
) {
  static make(
    util: UtilApi,
    steps: StepsApi,
    stacks: {
      deploy: Context.Service.Shape<typeof StacksDeployService>;
      layout: Context.Service.Shape<typeof StacksLayoutService>;
    },
    codekey: UpdatesCodekey,
    agentreload: UpdatesAgentreload,
  ): UpdatesReload {
    const { deploy, layout } = stacks;

    const recorded = (cfg: Cluster): Effect.Effect<Record<string, Started>> =>
      Effect.map(util.loadObject(recordPath(cfg)), recordedFrom);

    const keepReleases = (cfg: Cluster, current: string, dir: string = release.DIR): Effect.Effect<void> =>
      Effect.gen(function* keeping() {
        yield* util.writeAtomic(join(dir, '.inuse'), inUseText(current, yield* recorded(cfg)));
      });

    const currentRelease = (link: string = release.CURRENT): Effect.Effect<{ dir: string; name: string } | null> =>
      Effect.sync(() => {
        try {
          const dir = realpathSync(link);
          return { dir, name: basename(dir) };
        } catch {
          return null;
        }
      });

    const stateOf = (id: string): Effect.Effect<State | null, RunFailure> =>
      Effect.map(util.run(['docker', 'inspect', '-f', '{{json .State}}', id], { check: false }), ([rc, out]) =>
        parseState(rc, out),
      );

    const tail = (cfg: Cluster, unit: Unit): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* tailing() {
        const id = (yield* deploy.containers(cfg, unit.stack, unit.service, true))[0];
        if (!id) return 'no container';
        return (yield* util.run(['docker', 'logs', '--tail', '15', id], { check: false }))[1].slice(-600);
      });

    const ready = (cfg: Cluster, unit: Unit): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* waiting() {
        const deadline = (yield* util.now) + READY_S;
        let steadySince: number | null = null;
        let started = '';
        let why = 'no container';
        for (;;) {
          const ids = yield* deploy.containers(cfg, unit.stack, unit.service, true);
          const seen: (State | null)[] = [];
          for (const id of ids) seen.push(yield* stateOf(id));
          if (ids.length && seen.every(healthy)) {
            // a restart of its own (a crash loop) shows as a new start time
            const at = seen.map((s) => s?.StartedAt).join(',');
            if (started !== at) steadySince = null;
            started = at;
            steadySince ??= yield* util.now;
            if ((yield* util.now) - steadySince >= STEADY_S) return '';
            why = 'healthy, not steady yet';
          } else {
            steadySince = null;
            why = whyNot(seen[0]);
          }
          if ((yield* util.now) >= deadline)
            return `${unit.id} was ${why} after ${READY_S} s: ${yield* tail(cfg, unit)}`;
          yield* util.sleep(0.5);
        }
      });

    const restart = (cfg: Cluster, unit: Unit): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* restarting() {
        const ids = yield* deploy.containers(cfg, unit.stack, unit.service);
        const [rc, out] = yield* util.runAsync(['docker', 'restart', ...ids], { check: false, timeout: 180 });
        if (rc) return `docker restart ${unit.id} failed: ${out.slice(-300)}`;
        return yield* ready(cfg, unit);
      });

    const serviceJob = (cfg: Cluster, dir: string, u: Unit): Effect.Effect<Job> =>
      Effect.map(codekey.codeKey(dir, u), (key) => ({
        id: u.id,
        stack: u.stack,
        parts: [{ id: u.id, key }],
        containers: deploy.containers(cfg, u.stack, u.service),
        runsRelease: Effect.succeed(true),
        restart: () => restart(cfg, u),
      }));

    const jobs = (cfg: Cluster, dir: string, resume = false): Effect.Effect<Job[], RunFailure> =>
      Effect.gen(function* listing() {
        const services = yield* Effect.forEach(units(cfg), (u) => serviceJob(cfg, dir, u));
        const agents = (yield* layout.agentsMounted(dir)) ? yield* agentreload.agentJobs(cfg, dir, resume) : [];
        return [...services, ...agents];
      });

    const needs = (
      cfg: Cluster,
      dir: string,
      known: Record<string, Started>,
      resume = false,
    ): Effect.Effect<Need[], RunFailure> =>
      Effect.gen(function* needing() {
        const out: Need[] = [];
        for (const job of yield* jobs(cfg, dir, resume)) {
          if (!(yield* job.containers).length) out.push({ job, action: 'down', parts: [] });
          else if (!(yield* job.runsRelease)) out.push({ job, action: 'stale', parts: [] });
          else if (yield* deploy.deployedThisRun(job.stack)) out.push({ job, action: 'record', parts: job.parts });
          else {
            const moved = job.parts.filter((p) => known[p.id]?.key !== p.key);
            out.push({ job, action: moved.length ? 'restart' : 'current', parts: moved });
          }
        }
        return out;
      });

    const reloadHost = (cfg: Cluster, plan: Plan, dir: string): Effect.Effect<string[], RunFailure> =>
      Effect.gen(function* reloadingHost() {
        const key = yield* codekey.codeKey(dir, HOST);
        if ((yield* recorded(cfg))[HOST.id]?.key === key) return [];
        const restarted: string[] = [];
        for (const unit of HOST_UNITS) {
          if ((yield* util.run(['systemctl', 'is-active', '-q', unit], { check: false }))[0] !== 0) continue;
          yield* plan.change(`restart ${unit} onto its new code`, ['systemctl', 'restart', unit]);
          restarted.push(unit);
        }
        if (!plan.dry) {
          const now = yield* recorded(cfg);
          now[HOST.id] = { key, release: basename(dir) };
          yield* util.writeJson(recordPath(cfg), now, 2);
        }
        return restarted;
      });

    // one job restarted: how long it took, and what it recorded
    const restartJob = (job: Job, parts: Part[], at: string, running: Running): Effect.Effect<void, RunFailure> =>
      Effect.gen(function* restartingJob() {
        const began = yield* util.monotonic;
        const why = yield* job.restart(parts);
        const took = (yield* util.monotonic) - began;
        running.done++;
        yield* steps.progress({ done: running.done, total: running.total, item: running.names });
        if (typeof why === 'object') {
          running.out.stuck.push(why);
          return;
        }
        if (why) {
          running.failures.push(why);
          return;
        }
        for (const p of parts) running.now[p.id] = { key: p.key, release: at };
        running.out.restarted.push(job.id);
        running.out.containers.push(...(yield* job.containers));
        yield* util.say(restartedLine(job.id, parts, at, took));
      });

    const reload = (
      cfg: Cluster,
      plan: Plan,
      releases: string = release.DIR,
      skip: string[] = [],
      resume = false,
    ): Effect.Effect<Reloaded, Failed | RunFailure> =>
      Effect.gen(function* reloading() {
        const out: Reloaded = { host: [], restarted: [], recorded: [], containers: [], stuck: [] };
        const current = yield* currentRelease(join(releases, 'current'));
        if (!current)
          return yield* new Failed(`${join(releases, 'current')} is not there: the launcher builds the release first`);
        if (!(yield* layout.mounted(current.dir))) {
          yield* util.say(
            `  release ${current.name} was built before releases were mounted: nothing to restart in place`,
          );
          return out;
        }
        out.host = yield* reloadHost(cfg, plan, current.dir); // before `known` is read: it rewrites code.json
        const known = yield* recorded(cfg);
        const todo = yield* needs(cfg, current.dir, known, resume);
        const going = todo.filter((t) => t.action === 'restart' && !skip.includes(t.job.id));
        if (plan.dry) {
          for (const t of going) yield* plan.change(`restart ${t.job.id} onto release ${current.name}`);
          return out;
        }
        const now: Record<string, Started> = { ...known };
        for (const t of todo) {
          if (t.action !== 'record') continue;
          for (const p of t.parts) now[p.id] = { key: p.key, release: current.name };
          out.recorded.push(t.job.id);
        }
        // what a part started with is unknown from here until it is healthy: one that fails is restarted again by the next
        // reload, a rollback's among them
        for (const t of going) for (const p of t.parts) delete now[p.id];
        yield* util.writeJson(recordPath(cfg), now, 2);
        const names = going.map((t) => t.job.id).join(', ');
        const running: Running = { done: 0, total: going.length, names, failures: [], now, out };
        if (going.length) yield* steps.progress({ done: 0, total: going.length, item: names });
        yield* Effect.all(
          going.map(({ job, parts }) => restartJob(job, parts, current.name, running)),
          { concurrency: 'unbounded', discard: true },
        );
        // a part left as it was still runs what it ran: its record stays, so the next reload restarts it again
        for (const { job, parts } of going) {
          if (!out.stuck.some((s) => s.job === job.id)) continue;
          for (const p of parts) {
            const was = known[p.id];
            if (was) now[p.id] = was;
          }
        }
        yield* util.writeJson(recordPath(cfg), now, 2);
        yield* keepReleases(cfg, current.name, releases);
        if (running.failures.length) return yield* new Failed(running.failures.join('; '));
        out.restarted.sort();
        return out;
      });

    return { recorded, keepReleases, currentRelease, jobs, needs, ready, restart, reloadHost, reload };
  }

  static layer: Layer.Layer<
    UpdatesReloadService,
    never,
    Util | Steps | StacksDeployService | StacksLayoutService | UpdatesCodekeyService | UpdatesAgentreloadService
  > = Layer.effect(
    UpdatesReloadService,
    Effect.gen(function* made() {
      const util = yield* Util;
      const steps = yield* Steps;
      const deploy = yield* StacksDeployService;
      const layout = yield* StacksLayoutService;
      const codekey = yield* UpdatesCodekeyService;
      const agentreload = yield* UpdatesAgentreloadService;
      return UpdatesReloadService.of(UpdatesReloadService.make(util, steps, { deploy, layout }, codekey, agentreload));
    }),
  );
}
