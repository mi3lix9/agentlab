// An agent's code deploy without recreating its container: the programs of its supervisor restart onto the release the
// container mounts, and each has a key (reload.service.ts records it). The programs and how supervisorctl's text reads
// are utils/agentreload.ts.
import { Context, Effect, Layer } from 'effect';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { Util, type Failed, type UtilApi } from '@/core/util.ts';
import { release, StacksDeployService, StacksLayoutService } from '@/features/stacks/index.ts';
import { UpdatesCodekeyService, type UpdatesCodekey } from './codekey.service.ts';
import {
  ACCOUNTS_HEALTH,
  parseStatus,
  PROGRAMS,
  restartFailed,
  EXEC_S,
  RESTART_S,
  supervisor,
  TIMED_OUT,
  whyNotSteady,
  type Program,
  type Status,
} from './utils/agentreload.ts';
import { READY_S, type Job, type Part, type Stuck } from './utils/codekey.ts';
import type { RunFailure } from './utils/types.ts';

export interface UpdatesAgentreload {
  // the key of what a program runs in the release at `dir`: what its bundle was made from (a bundle holds the path of the
  // release that built it, so its bytes differ from one release to the next), else its bytes; or the Accounts app's files
  programKey(dir: string, p: Program): Effect.Effect<string>;
  // a program's state and, when it runs, for how long, of each of `names` in the container
  statuses(container: string, names: string[]): Effect.Effect<Record<string, Status>, RunFailure>;
  // '' once every program runs and has stayed up, and Accounts answers; else why not
  ready(container: string, names: string[]): Effect.Effect<string, RunFailure>;
  // one job per agent running our image
  agentJobs(cfg: Cluster, dir: string, resume?: boolean): Effect.Effect<Job[], RunFailure>;
}

const CONTAINER_RESTART_S = 180;

export class UpdatesAgentreloadService extends Context.Service<UpdatesAgentreloadService, UpdatesAgentreload>()(
  'agentlab/updates/UpdatesAgentreloadService',
) {
  static make(
    util: UtilApi,
    treehash: TreehashApi,
    stacks: {
      deploy: Context.Service.Shape<typeof StacksDeployService>;
      layout: Context.Service.Shape<typeof StacksLayoutService>;
    },
    codekey: UpdatesCodekey,
  ): UpdatesAgentreload {
    const { deploy, layout } = stacks;

    const programKey = (dir: string, p: Program): Effect.Effect<string> =>
      Effect.gen(function* keying() {
        if (!p.bin) {
          return yield* codekey.codeKey(dir, {
            id: 'accounts',
            entry: release.entry('accounts'),
            reads: [release.migrations('accounts')],
          });
        }
        const made = yield* layout.commandKey(dir, p.bin);
        if (made) return yield* treehash.hashTree(dir, [], ['command', p.name, made]);
        return yield* treehash.hashTree(dir, [`${release.BIN}/${p.bin}`], p.name);
      });

    // a command that ran out of time answers like a failed one
    const orTimedOut = (run: Effect.Effect<[number, string], RunFailure>, seconds: number) =>
      Effect.catchTag(run, 'TimeoutExpired', () =>
        Effect.succeed<[number, string]>([TIMED_OUT, `timed out after ${seconds} s`]),
      );

    const statuses = (container: string, names: string[]): Effect.Effect<Record<string, Status>, RunFailure> =>
      Effect.map(util.run(supervisor(container, 'status', ...names), { check: false, timeout: EXEC_S }), ([, out]) =>
        parseStatus(out),
      );

    const ready = (container: string, names: string[]): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* waiting() {
        const deadline = (yield* util.now) + READY_S;
        let why = 'not started';
        for (;;) {
          const bad = whyNotSteady(yield* statuses(container, names), names);
          const answers =
            bad || !names.includes('accounts')
              ? 0
              : (yield* util.run(['docker', 'exec', container, 'curl', '-fs', '-o', '/dev/null', ACCOUNTS_HEALTH], {
                  check: false,
                  timeout: EXEC_S,
                }))[0];
          if (!bad && !answers) return '';
          why = bad || 'the Accounts page does not answer';
          if ((yield* util.now) >= deadline) {
            const [, log] = yield* util.run(
              ['docker', 'exec', container, 'tail', '-n', '15', '/home/agent/logs/accounts.log'],
              { check: false, timeout: EXEC_S },
            );
            return `${why} after ${READY_S} s${names.includes('accounts') ? `: ${log.slice(-600)}` : ''}`;
          }
          yield* util.sleep(0.5);
        }
      });

    // whether the container mounts the releases folder (an agent not recreated since the mount came keeps its own code)
    // (a docker that does not answer in time counts as mounting it: the restart that follows finds the agent stuck)
    const mountsReleases = (container: string): Effect.Effect<boolean, Failed> =>
      Effect.map(
        orTimedOut(
          util.run(['docker', 'inspect', '-f', '{{range .Mounts}}{{.Destination}} {{end}}', container], {
            check: false,
            timeout: EXEC_S,
          }),
          EXEC_S,
        ),
        ([rc, out]) => rc === TIMED_OUT || (rc === 0 && out.split(/\s+/).includes(release.DIR)),
      );

    // the first container that doesn't ends the look
    const allMount = (containers: string[]): Effect.Effect<boolean, RunFailure> =>
      Effect.gen(function* looking() {
        for (const container of containers) if (!(yield* mountsReleases(container))) return false;
        return true;
      });

    // programs that would not stop (a process in uninterruptible I/O ignores every signal): the agent's container is
    // restarted, unless a T3 turn runs in it (or T3 does not answer), which a restart would cut off; then the agent is left
    // as it is for a person, and the update goes on
    const unstick = (
      cfg: Cluster,
      agent: AgentCfg,
      container: string,
      names: string[],
      hung: string[],
      resume: boolean,
    ): Effect.Effect<string | Stuck, RunFailure> =>
      Effect.gen(function* unsticking() {
        const left = (why: string): Stuck => ({ job: `agent-${agent.id}`, agent: agent.id, container, why });
        const wouldNot = `${hung.join(', ')} would not stop (no answer from supervisorctl in ${RESTART_S} s)`;
        const busy = yield* deploy.agentBusy(cfg, agent);
        if (busy && !resume) {
          return left(`${wouldNot}, and a T3 turn is running (or T3 does not answer): its container was not restarted`);
        }
        // the one place a reload stops a whole agent: said with its reason
        yield* util.say(
          `  ${agent.id}: ${wouldNot}: restarting its container ` +
            (busy ? '(--resume: a T3 turn was running, T3 resumes it)' : '(no T3 turn is running)'),
        );
        const [rc, out] = yield* orTimedOut(
          util.runAsync(['docker', 'restart', '-t', '30', container], { check: false, timeout: CONTAINER_RESTART_S }),
          CONTAINER_RESTART_S,
        );
        if (rc) return left(`${wouldNot}; docker restart failed: ${out.slice(-200)}`);
        const why = yield* ready(container, names);
        return why ? left(`${wouldNot}; its container restarted, but ${why}`) : '';
      });

    // restart `moved` of the agent's programs, side by side: one restart of several programs stops and starts them one
    // after another, each stop waiting for its program to end (up to its stopwaitsecs)
    const restartPrograms = (
      cfg: Cluster,
      agent: AgentCfg,
      container: string,
      moved: Part[],
      resume: boolean,
    ): Effect.Effect<string | Stuck, RunFailure> =>
      Effect.gen(function* restarting() {
        const wanted = moved.map((p) => p.id.slice(p.id.indexOf('/') + 1));
        const seen = yield* statuses(container, wanted);
        // a program started on demand that is not running starts from the release anyway
        const names = wanted.filter(
          (n) => !PROGRAMS.find((p) => p.name === n)?.optional || seen[n]?.state === 'RUNNING',
        );
        if (!names.length) return '';
        const results = yield* Effect.all(
          names.map((n) =>
            Effect.map(
              orTimedOut(
                util.runAsync(supervisor(container, 'restart', n), { check: false, timeout: RESTART_S }),
                RESTART_S,
              ),
              ([rc, out]): [string, number, string] => [n, rc, out],
            ),
          ),
          { concurrency: 'unbounded' },
        );
        const hung = results.filter(([, rc]) => rc === TIMED_OUT).map(([n]) => n);
        if (hung.length) return yield* unstick(cfg, agent, container, names, hung, resume);
        const failed = results.filter(([, rc]) => rc);
        if (failed.length) return restartFailed(agent.id, failed);
        return yield* ready(container, names);
      });

    const agentJobs = (cfg: Cluster, dir: string, resume = false): Effect.Effect<Job[], RunFailure> =>
      Effect.forEach(
        cfg.agents.filter((a) => !a.image),
        (a) =>
          Effect.gen(function* building() {
            const stack = `agentlab-agent-${a.id}`;
            const containers = deploy.containers(cfg, stack, 'agent');
            const parts: Part[] = [];
            for (const p of PROGRAMS) parts.push({ id: `agent-${a.id}/${p.name}`, key: yield* programKey(dir, p) });
            const job: Job = {
              id: `agent-${a.id}`,
              stack,
              parts,
              containers,
              runsRelease: Effect.flatMap(containers, allMount),
              restart: (moved) =>
                Effect.gen(function* running() {
                  const container = (yield* containers)[0];
                  if (!container) return `agent ${a.id} has no running container`;
                  // a docker or supervisor that stops answering leaves the agent stuck: nothing is retried
                  return yield* restartPrograms(cfg, a, container, moved, resume).pipe(
                    Effect.catchTag('TimeoutExpired', () =>
                      Effect.succeed<Stuck>({
                        job: job.id,
                        agent: a.id,
                        container,
                        why: `docker exec into it did not answer within ${EXEC_S} s`,
                      }),
                    ),
                  );
                }),
            };
            return job;
          }),
      );

    return { programKey, statuses, ready, agentJobs };
  }

  static layer: Layer.Layer<
    UpdatesAgentreloadService,
    never,
    Util | Treehash | StacksDeployService | StacksLayoutService | UpdatesCodekeyService
  > = Layer.effect(
    UpdatesAgentreloadService,
    Effect.gen(function* made() {
      const util = yield* Util;
      const treehash = yield* Treehash;
      const deploy = yield* StacksDeployService;
      const layout = yield* StacksLayoutService;
      const codekey = yield* UpdatesCodekeyService;
      return UpdatesAgentreloadService.of(UpdatesAgentreloadService.make(util, treehash, { deploy, layout }, codekey));
    }),
  );
}
