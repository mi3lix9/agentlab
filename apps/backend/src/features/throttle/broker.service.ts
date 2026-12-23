// The broker's round: for each agent's spool, learn the peaks of ended jobs, forget the stale, then admit the jobs that
// have room (or refuse them while the disk is full) and publish each agent's status.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Cause, Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { HostContext } from '@/core/host-context.ts';
import { ThrottleFactsService } from './facts.service.ts';
import { ThrottlePeaksService } from './peaks.service.ts';
import { ThrottleSpoolService } from './spool.service.ts';
import { homes } from './utils/homes.ts';
import { isLight, toAdmit, type MemoryUse, type ThrottleJob } from './utils/scheduler.ts';
import { IO_PRESSURE_DEFAULT, STALE_MS } from './utils/settings.ts';
import * as spool from './utils/spool.ts';
import { DAEMON_TOOLS } from './utils/throttle-run.ts';

type Config = Pick<ClusterJson, 'agents' | 'limits' | 'storage'>;

interface Broker {
  readonly tick: Effect.Effect<void, unknown>; // one round over every agent's spool
}

export class ThrottleBrokerService extends Context.Service<ThrottleBrokerService, Broker>()(
  'agentlab/throttle/ThrottleBrokerService',
) {
  static readonly make = Effect.gen(function* make() {
    const { cluster, log } = yield* Effect.service(HostContext);
    const peaks = yield* ThrottlePeaksService;
    const facts = yield* ThrottleFactsService;
    const spools = yield* ThrottleSpoolService;
    let lastStart = 0;

    // One agent's spool: its settings kept, the peaks of ended jobs learned, its live jobs.
    const look = (agent: string, home: string) =>
      Effect.gen(function* looking() {
        const { ended, live } = yield* spools.inSpool(home, (dir) => {
          spool.prepare(dir);
          const finished = spool.finished(dir);
          const jobs: ThrottleJob[] = [];
          for (const job of spool.jobs(dir, agent)) {
            if (Date.now() - job.seen > STALE_MS) spool.forget(dir, job);
            else jobs.push(job);
          }
          return { ended: finished, live: jobs };
        });
        for (const [signature, peak] of ended) if (peak) yield* peaks.record(signature, peak);
        for (const job of live) {
          job.estimateMb = yield* peaks.estimateMb(job.signature, job.tool);
          job.known = DAEMON_TOOLS.has(job.tool) || (yield* peaks.known(job.signature));
        }
        return live;
      });

    const admit = (jobs: ThrottleJob[], folders: ReadonlyMap<string, string>, cfg: Config) =>
      Effect.gen(function* admitting() {
        const agents = new Map<string, MemoryUse | undefined>();
        for (const agent of folders.keys()) agents.set(agent, yield* facts.agent(agent, homes(cfg)));
        const ioMax = cfg.limits.throttle.io_psi_max || IO_PRESSURE_DEFAULT;
        const admitted = toAdmit(
          jobs,
          yield* facts.pool,
          agents,
          yield* facts.memoryPressure,
          yield* facts.ioPressure,
          ioMax,
          Date.now() - lastStart,
        );
        for (const job of admitted) {
          const home = folders.get(job.agent);
          if (home === undefined) continue;
          yield* spools.inSpool(home, (dir) => {
            spool.admit(dir, job);
          });
          job.admitted = true;
          if (!isLight(job)) lastStart = Date.now(); // light jobs never hold back a heavy one
        }
      });

    const tick = Effect.gen(function* ticking() {
      const cfg = cluster();
      const folders = yield* spools.present(cfg);
      const jobs: ThrottleJob[] = [];
      for (const [agent, home] of folders) {
        // one agent's broken spool mustn't stop the others
        const found = yield* look(agent, home).pipe(
          Effect.catchCause((cause) =>
            Effect.sync((): ThrottleJob[] => {
              log.warn(`${agent}: spool skipped: ${whyOf(Cause.squash(cause))}`);
              folders.delete(agent);
              return [];
            }),
          ),
        );
        jobs.push(...found);
      }
      const refused = jobs.some((j) => !j.admitted) ? yield* facts.refused(cfg) : new Map<string, string>();
      const held = jobs.filter((j) => !j.admitted && refused.has(j.agent));
      for (const job of held) {
        const home = folders.get(job.agent);
        if (home === undefined) continue;
        yield* spools.inSpool(home, (dir) => {
          spool.refuse(dir, job, refused.get(job.agent) ?? '');
        });
      }
      yield* admit(
        jobs.filter((j) => !held.includes(j)),
        folders,
        cfg,
      );
      for (const [agent, home] of folders) {
        yield* spools.inSpool(home, (dir) => {
          const own = jobs.filter((j) => j.agent === agent);
          for (const job of own) spool.hold(dir, job);
          spool.publishStatus(dir, own);
        });
      }
    });

    return { tick };
  });

  static readonly layer: Layer.Layer<
    ThrottleBrokerService,
    never,
    HostContext | ThrottlePeaksService | ThrottleFactsService | ThrottleSpoolService
  > = Layer.effect(this, this.make);
}
