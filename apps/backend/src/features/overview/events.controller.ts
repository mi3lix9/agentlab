// Server-sent change notices: the names of the viewer's screens that changed, so the page refetches only those. What a
// service's changes feed says (Docket's) is told as it comes; the screens without one yet are looked at every
// EVENTS_EVERY, and a comment line keeps quiet connections open. The first notice names the app's build. It ends after
// EVENTS_FOR and the browser reconnects, so the sign-in is checked again. One wide event per stream.
import type { HubEvent } from '@agentlab/core/hub';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer, PubSub } from 'effect';
import { set, withLogger } from 'evlog/effect';
import type { FastifyInstance } from 'fastify';
import { Http, type Shell } from '@/core/http.ts';
import { Runner } from '@/core/runner.ts';
import { DisplayViewerService } from '@/features/display/index.ts';
import { OverviewChangesService } from './changes.service.ts';
import { changes } from './utils/screens.ts';
import { screensOf } from './utils/told.ts';
import type { Told } from './utils/types.ts';

export const EVENTS_EVERY = 2500; // ms between looks for changes on /api/events (screens no changes feed tells)
const EVENTS_GATHER_MS = 50; // the changes a feed tells within this go to a tab as one notice
export const EVENTS_FOR = 300_000; // ms a stream lasts before the browser reconnects (and the gate checks again)

export interface EventsOptions {
  published: boolean;
  shell: Shell;
  log: Logger;
  eventsEvery?: number;
  eventsFor?: number;
}

export class OverviewEventsController extends Context.Service<
  OverviewEventsController,
  { readonly mount: (app: FastifyInstance, options: EventsOptions) => void }
>()('agentlab/overview/OverviewEventsController', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    const run = yield* Runner;
    const viewer = yield* DisplayViewerService;
    const feeds = yield* OverviewChangesService;
    return {
      mount: (app, { published, shell, log, eventsEvery = EVENTS_EVERY, eventsFor = EVENTS_FOR }) => {
        app.get('/api/events', (req, reply) => {
          const who = viewer.identify(req, published);
          if (!who.ok) return http.json(shell, req, reply, { ok: false, error: `not allowed: ${who.why}` }, 403);
          const raw = reply.raw;
          reply.hijack();
          raw.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no', // a proxy passes each notice on at once
            'X-Hub-Build': shell.build,
          });
          const data = (event: HubEvent) => `data: ${JSON.stringify(event)}\n\n`;
          raw.write(`retry: 3000\n\n${data({ changed: [], build: shell.build })}`);
          let told = 0;
          let looked = 0;
          // the request's view as it is now: someone's access can change while their tab is open
          const viewNow = viewer.view(req, who.viewer, published);
          // a burst of changes (a bulk edit writes a row per issue) goes out as one notice
          const fromFeeds = (sub: PubSub.Subscription<Told>) =>
            Effect.gen(function* tell() {
              const batch = [yield* PubSub.take(sub)];
              yield* Effect.sleep(EVENTS_GATHER_MS);
              batch.push(...(yield* PubSub.takeUpTo(sub, Number.MAX_SAFE_INTEGER)));
              const changed = [...new Set(batch.flatMap((t) => screensOf(t, who.viewer.email)))];
              if (!changed.length) return;
              told++;
              raw.write(data({ changed }));
            });
          let seen: Record<string, string> | undefined;
          const look = Effect.gen(function* looking() {
            const v = yield* viewNow;
            const fresh = yield* Effect.promise(() => changes(v));
            const changed = seen ? Object.keys(fresh).filter((k) => seen?.[k] !== fresh[k]) : [];
            seen = fresh;
            if (changed.length) looked++;
            raw.write(changed.length ? data({ changed }) : ': quiet\n\n');
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                log.warn('a look for changes failed:', cause);
                raw.write(': quiet\n\n');
              }),
            ),
          );
          const stream = Effect.scoped(
            Effect.gen(function* follow() {
              const sub = yield* feeds.subscribe;
              yield* Effect.forkScoped(Effect.forever(fromFeeds(sub)));
              return yield* Effect.forever(Effect.andThen(look, Effect.sleep(eventsEvery)));
            }),
          ).pipe(
            Effect.raceFirst(Effect.sleep(eventsFor)),
            Effect.ensuring(Effect.suspend(() => set({ events: { told, looked } }))),
            withLogger('hub.events'),
          );
          const stop = run.fork(
            Effect.ensuring(
              stream,
              Effect.sync(() => raw.end()),
            ),
          );
          raw.on('close', stop);
          return reply;
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Http.layer));
}
