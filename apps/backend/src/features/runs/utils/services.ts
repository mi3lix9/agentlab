// What the Docket core needs from outside it, each a service: T3's chats, the Docket service's link, GitHub and the
// run's jobs, plus the agent's own wiring (Deps). The live Layer is built from the agent's PipelineDeps; tests give
// fakes as Layers of their own (PipelineDeps.layer). Every call has a timeout and a few quick tries for a blip
// (a socket that dropped, T3 restarting); what is left is a typed failure the caller decides on.
import { CallError } from '@agentlab/core';
import type { IssueBrief } from '@agentlab/core/docket-link';
import { Clock, Context, Duration, Effect, Layer, Schedule, Semaphore } from 'effect';
import { withLogger } from 'evlog/effect';
import type { z } from 'zod';
import type { T3Client } from '@agentlab/t3';
import type { Facts, PipelineDeps } from './pipeline.ts';
import type { ToDocket } from '@/features/agent-link/index.ts';
import type { Lane } from './owed.ts';
import { Database, type Db } from '@/core/database.ts';
import { pullState, type PullState } from '@/features/github/index.ts';
import { ReviewsService } from '@/features/reviews/index.ts';
import { RunsFolderService } from '@/features/runs/folder.service.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import { DocketRefused, GitHubFailed, LinkDown, type DocketError, type T3Unreachable } from '@/features/runs/errors.ts';
import { failed, type Fields } from './log.ts';
import { errorText } from '@agentlab/platform/utils/text';

const CALL_TIMEOUT = Duration.seconds(30);
// a blip, tried again at once inside the same try: 1 s, 2 s, 4 s
const BLIP = { schedule: Schedule.exponential('1 second'), times: 3 } as const;

export class Deps extends Context.Service<Deps, PipelineDeps>()('docket/Deps') {}

// T3's chats: @agentlab/t3's client, made by the accounts entry, which alone imports that package (the core starts,
// messages, reads and stops chats through it, nothing else)
export class T3 extends Context.Service<T3, T3Client>()('docket/T3') {}

export interface DocketLink {
  report(input: Parameters<ToDocket['report']>[0]): Effect.Effect<void, LinkDown | DocketRefused>;
  split(input: Parameters<ToDocket['split']>[0]): Effect.Effect<{ issues: string[] }, LinkDown | DocketRefused>;
  // the issue as Docket has it now; undefined when Docket gives none (a Docket from before the call, or no such issue)
  issue(id: string): Effect.Effect<z.output<typeof IssueBrief> | undefined, LinkDown>;
}
export class Link extends Context.Service<Link, DocketLink>()('docket/Link') {}

export interface GitHubCli {
  gh(args: string[]): Effect.Effect<{ code: number; out: string }, GitHubFailed>;
}
export class GitHub extends Context.Service<GitHub, GitHubCli>()('docket/GitHub') {}

// The run's pull request as GitHub shows it; undefined: the run has no PR, or GitHub's answer could not be read.
export function prState(facts: Facts): Effect.Effect<PullState | undefined, GitHubFailed, GitHub> {
  return Effect.gen(function* prState() {
    if (!facts.pr) return undefined;
    const github = yield* GitHub;
    return yield* pullState((args) => github.gh(args), facts.pr);
  });
}

export interface RunJobs {
  kick(runId: string, delayMs?: number): Effect.Effect<void>; // the run's next tick
  drain(runId: string, lane: Lane, delayMs?: number): Effect.Effect<void>; // its effects in that lane
}
export class Jobs extends Context.Service<Jobs, RunJobs>()('docket/Jobs') {}

export type Services = Deps | T3 | Link | GitHub | Jobs | RunsRepository | ReviewsService | RunsFolderService;

// The runs' and the hand-overs' rows, on runs.db.
export const storageLayer = (db: Db): Layer.Layer<RunsRepository | ReviewsService> =>
  Layer.mergeAll(RunsRepository.layer, ReviewsService.layer).pipe(Layer.provide(Database.layer(db)));

// One call out: a timeout, a few quick tries for a blip, the rest typed.
function call<A, E extends DocketError>(
  label: string,
  work: Effect.Effect<A, E>,
  timedOut: (why: string) => E,
): Effect.Effect<A, E> {
  return work.pipe(
    Effect.timeoutOrElse({
      duration: CALL_TIMEOUT,
      orElse: () => Effect.fail(timedOut(`${label}: no answer in 30 s`)),
    }),
    Effect.retry({ ...BLIP, while: (e: E) => e._tag === 'T3Unreachable' || e._tag === 'LinkDown' }),
  );
}

function linkCall<A>(d: PipelineDeps, label: string, run: (client: ToDocket) => Promise<A>) {
  const work = Effect.suspend(() => {
    const client = d.link();
    if (!client) return Effect.fail(LinkDown.of('not linked right now'));
    return Effect.tryPromise({
      try: () => run(client),
      catch: (e): LinkDown | DocketRefused =>
        e instanceof CallError && e.status === 409
          ? DocketRefused.of(`${label}: ${e.message}`.slice(0, 300))
          : LinkDown.of(`${label}: ${errorText(e)}`.slice(0, 300)),
    });
  });
  return call<A, LinkDown | DocketRefused>(label, work, (why) => LinkDown.of(why));
}

// The T3 client with the core's own patience: the calls it makes each get a timeout and a few quick tries for a blip.
export function liveT3(c: T3Client, unreachable: (why: string) => T3Unreachable): T3Client {
  const t3Call = <A, E extends DocketError>(label: string, work: Effect.Effect<A, E>) =>
    call<A, E | T3Unreachable>(label, work, unreachable);
  return {
    ...c,
    start: (s) => t3Call('start a chat', c.start(s)),
    message: (thread, text, key) => t3Call('send a message', c.message(thread, text, key)),
    landed: (keys) => t3Call('read its messages', c.landed(keys)),
    turn: (thread) => t3Call('read its turn', c.turn(thread)),
    runs: (thread) => t3Call('read its runs', c.runs(thread)),
    interrupt: (thread) => t3Call('stop a chat', c.interrupt(thread)),
  };
}

// The live services, from the agent's wiring.
export function liveLayer(d: PipelineDeps): Layer.Layer<Services> {
  return Layer.mergeAll(
    Layer.succeed(Deps, d),
    Layer.succeed(T3, liveT3(d.ctx.t3.client(), d.ctx.t3.unreachable)),
    Layer.succeed(Link, {
      report: (input) => linkCall(d, 'report', (client) => client.report(input)).pipe(Effect.asVoid),
      split: (input) => linkCall(d, 'split', (client) => client.split(input)),
      issue: (id) =>
        linkCall(d, 'issue', (client) =>
          client.issue({ id }).then(
            (got) => got.issue ?? undefined,
            (error: unknown) => {
              if (error instanceof CallError && error.status === 404) return undefined; // a Docket from before the call
              throw error;
            },
          ),
        ).pipe(Effect.catchTag('DocketRefused', () => Effect.succeed(undefined))),
    }),
    Layer.succeed(GitHub, {
      gh: (args) =>
        Effect.tryPromise({ try: () => d.gh(args), catch: (e) => GitHubFailed.of(String(e).slice(0, 300)) }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.minutes(2),
            orElse: () => Effect.fail(GitHubFailed.of(`gh ${args[0] ?? ''} ${args[1] ?? ''}: no answer in 2 minutes`)),
          }),
        ),
    }),
    Layer.succeed(Jobs, {
      kick: (runId, delayMs) => Effect.promise(() => d.kick(runId, delayMs)),
      drain: (runId, lane, delayMs) => Effect.promise(() => d.drain(runId, lane, delayMs)),
    }),
    RunsFolderService.layer,
    storageLayer(d.db),
  );
}

// Now, in epoch ms, from Effect's clock (a TestClock in tests).
export const nowMs: Effect.Effect<number> = Clock.currentTimeMillis;

// One unit at a time under a key (a run's moves, its tick, one lane of its effects): Accounts is the only process
// that moves runs, so a lock in it is enough.
const locks = new Map<string, Semaphore.Semaphore>();
export function locked<A, E, R>(key: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  let lock = locks.get(key);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(key, lock);
  }
  return lock.withPermits(1)(work);
}

// A unit of the core as one wide event (`docket.<action>`); its typed failure is logged with its why and fix, then fails.
export function unit<A, E extends DocketError, R>(
  action: string,
  fields: Fields,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return program.pipe(Effect.tapError(failed), withLogger(`docket.${action}`, { fields }));
}
