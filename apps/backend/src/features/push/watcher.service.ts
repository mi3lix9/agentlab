// The phone-ping loop: reads each agent's T3 database (the host agent's through its Accounts app) and pings its owner
// once per finished top-level chat or pending request. It senses; each ping it decides on is a `bark` job in the hub's
// queue, which delivers it.
import { wide } from '@agentlab/platform/log/wide';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import { whyOf } from '@/core/errors.ts';
import { WatchFailed } from './errors.ts';
import { PushService } from './service.ts';
import { PushSentService } from './sent.service.ts';
import type { BarkSettings } from './utils/settings.ts';
import type { Ping } from './utils/types.ts';
import {
  HOURLY_CAP,
  PER_THREAD_GAP_MS,
  finishedRuns,
  newRequests,
  pingFor,
  type Found,
  type Job,
} from './utils/watch.ts';

export interface WatcherOptions {
  t3: T3ActivityApi;
  owner: (agent: string) => string; // their phone alone hears about the agent
  deliver: (p: Ping) => Promise<unknown>;
}

export interface WatcherApi {
  readonly status: ReadonlyMap<string, string>; // agent -> 'watching' or what went wrong
  readonly jobs: ReadonlyMap<string, ReadonlyMap<string, Job>>; // agent -> {thread: job running or settling}
  // one look at each agent; one agent's failure never stops the others'
  round(profiles: string[]): Effect.Effect<void>;
  check(p: string, at?: number): Effect.Effect<void, WatchFailed>;
}

export class PushWatcherService extends Context.Service<PushWatcherService, WatcherApi>()(
  'agentlab/push/PushWatcherService',
) {
  static make(options: WatcherOptions): Effect.Effect<WatcherApi, never, PushService | PushSentService> {
    return Effect.gen(function* watcher() {
      const { t3, owner, deliver } = options;
      const settings = yield* PushService;
      const sent = yield* PushSentService; // each agent's watermarks and each chat's last ping, kept across restarts
      const status = new Map<string, string>();
      const jobs = new Map<string, Map<string, Job>>(); // agent -> {thread: job running or settling}
      const hour = new Map<string, number[]>(); // person -> their pings in the last hour

      const emit = (p: string, f: Found, s: BarkSettings, at: number): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* emitting() {
          const person = owner(p);
          // no phone linked, or one Bark has no push token for: nothing to send, nothing logged
          if (s.muted || !s.device_key || s.reregister || !person) return;
          const recent = (hour.get(person) ?? []).filter((t) => at - t < HOUR_MS);
          hour.set(person, recent);
          if (recent.length >= HOURLY_CAP) return;
          if (
            (f.kind === 'done' || f.kind === 'stopped') &&
            at - ((yield* sent.pingedAt(f.tid)) ?? 0) < PER_THREAD_GAP_MS
          )
            return;
          yield* sent.setPingedAt(f.tid, at);
          recent.push(at);
          yield* Effect.tryPromise({
            try: () => deliver(pingFor(t3, p, person, f)),
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          }).pipe(wide('hub.push.ping', { agent: p, kind: f.kind }));
        });

      const check = (p: string, at = Date.now()): Effect.Effect<void, WatchFailed> =>
        Effect.gen(function* checking() {
          const mark = yield* sent.pingMark(p, at);
          const mine = jobs.get(p) ?? new Map<string, Job>();
          jobs.set(p, mine);
          const w = yield* Effect.tryPromise({
            try: () =>
              t3.watch(p, {
                mark: mark ?? null,
                jobs: [...mine].map(([tid, j]) => ({ tid, rid: j.rid, projId: j.projId, start: j.start })),
              }),
            catch: (error) => new WatchFailed({ message: whyOf(error) }),
          });
          if (w.start) {
            yield* sent.setPingMark(p, w.start); // start from now: no backlog
            t3.environment(p); // an asked agent answers its ids behind this, so its first ping links to the chat
            return;
          }
          const s = yield* settings.settings(owner(p));
          const [runEvents, runMark] = finishedRuns(mine, w, s, at, mark?.runs ?? '');
          const [reqEvents, reqMark] = newRequests(t3, w, mark?.requests ?? '');
          // only once both read cleanly: a failed poll is redone
          yield* sent.setPingMark(p, { runs: runMark, requests: reqMark });
          for (const f of [...runEvents, ...reqEvents]) yield* emit(p, f, s, at);
        });

      return {
        status,
        jobs,
        check,
        round: (profiles) =>
          Effect.forEach(
            profiles,
            (p) =>
              check(p).pipe(
                Effect.match({
                  onSuccess: () => {
                    status.set(p, 'watching');
                  },
                  onFailure: (e) => {
                    status.set(p, e.message.slice(0, 120));
                  },
                }),
              ),
            { discard: true },
          ),
      };
    });
  }

  static layer(options: WatcherOptions): Layer.Layer<PushWatcherService, never, PushService | PushSentService> {
    return Layer.effect(PushWatcherService, PushWatcherService.make(options));
  }
}
