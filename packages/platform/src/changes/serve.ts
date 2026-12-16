// Serving a feed (contract.ts): what changed after a seq, with the seq as its ETag, and the stream of change events,
// one wide event per stream (where it started, how many it sent, how it ended).
import { refuse, serve } from '../rpc/fastify.ts';
import { Effect, Fiber, PubSub } from 'effect';
import { set, withLogger } from 'evlog/effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CHANGE_EVENT,
  changes,
  CHANGES_STREAM_PATH,
  etag,
  RESET_EVENT,
  type ChangeEvent,
} from '@agentlab/core/changes';
import type { FeedApi } from './table.ts';

export const QUIET_MS = 25_000; // a comment line this often keeps a quiet stream open through proxies

// Who may read the feed: it names every changed thing, so only the service's own readers (the hub), never a person.
export type Allowed = (req: FastifyRequest) => boolean | Promise<boolean>;

function frame(event: string, seq: number, data: unknown): string {
  return `event: ${event}\nid: ${seq}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Where a stream starts: the reconnect's Last-Event-ID, else `after`, else nowhere yet (a reset at the current seq).
function startOf(req: FastifyRequest): number | null {
  const header = req.headers['last-event-id'];
  const query = (req.query as Record<string, unknown>)['after'];
  const raw = (Array.isArray(header) ? header[0] : header) ?? (typeof query === 'string' ? query : undefined);
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function serveFeed(app: FastifyInstance, feed: FeedApi, allowed: Allowed, quietMs = QUIET_MS): void {
  serve(app, changes.changes, async (i, req, reply) => {
    if (!(await allowed(req))) throw refuse(403, 'the changes feed is for the service’s own readers');
    const out = await Effect.runPromise(feed.since(i.after));
    void reply.header('etag', etag(out.seq));
    if (req.headers['if-none-match'] === etag(out.seq)) return reply.code(304).send() as never;
    return out;
  });

  app.get(CHANGES_STREAM_PATH, async (req, reply) => {
    if (!(await allowed(req)))
      return reply.code(403).send({ error: 'the changes feed is for the service’s own readers' });
    const from = startOf(req);
    const raw = reply.raw;
    reply.hijack();
    raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let sent = 0;
    const send = (e: ChangeEvent) => {
      raw.write(frame(CHANGE_EVENT, e.seq, e));
      sent++;
    };
    const stream = Effect.scoped(
      Effect.gen(function* stream() {
        const live = yield* feed.subscribe; // first, so nothing falls between the backlog and the live rows
        const back = yield* feed.backlog(from ?? Number.MAX_SAFE_INTEGER);
        let last = back.seq;
        yield* set({ changes: { from: from ?? -1, seq: last, reset: back.reset } });
        if (back.reset) raw.write(frame(RESET_EVENT, last, {}));
        else back.events.forEach(send);
        const quiet = Effect.sync(() => raw.write(': quiet\n\n')).pipe(Effect.delay(quietMs), Effect.forever);
        yield* Effect.forkScoped(quiet);
        return yield* Effect.forever(
          Effect.map(PubSub.take(live), (e) => {
            if (e.seq <= last) return;
            last = e.seq;
            send(e);
          }),
        );
      }),
    ).pipe(
      Effect.onInterrupt(() => set({ changes: { sent, ended: 'closed' } })),
      withLogger('changes.stream', { fields: { changes: { path: CHANGES_STREAM_PATH } } }),
    );
    const fiber = Effect.runFork(stream);
    raw.on('close', () => {
      Effect.runFork(Fiber.interrupt(fiber));
    });
    return reply;
  });
}
