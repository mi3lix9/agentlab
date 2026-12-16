// Everything that reaches the service from outside: its HTTP API (contracts/channels `channels`) and the webhook every
// WhatsApp channel's GOWA posts to. The control key (the watcher's, the hub's) lists every channel, applies the
// cluster's channels and attachments, sets what the owner chose for a companion and gives lifecycle events; a
// companion's key lists, reads and sets its policy through the channels it is attached to. A call is checked, handed to
// the service, and its refusals become HTTP ones.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { channels as api, ChannelId } from '@agentlab/core/channels';
import { people as peopleApi } from '@agentlab/core/people';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { ChannelsPeopleService } from './people.service.ts';
import { ChannelsService } from './service.ts';
import { callerOf, controlOnly, refusal, type Caller } from './utils/callers.ts';
import type { Keys } from './utils/env.ts';
import { requestOf, sendResponse } from './utils/webhook.ts';

export class ChannelsController extends Context.Service<
  ChannelsController,
  {
    // the API, on the person's channels network
    readonly routes: (app: FastifyInstance, keys: () => Keys) => void;
    // GOWA's webhook, on each WhatsApp channel's own network (its transport checks the signature)
    readonly webhooks: (app: FastifyInstance) => void;
  }
>()('agentlab/channels/ChannelsController', {
  make: Effect.gen(function* make() {
    const service = yield* ChannelsService;
    const people = yield* ChannelsPeopleService;
    const run = yield* Runner;
    // the work as the promise a route answers with: what the service refused becomes the HTTP refusal
    const handled = <A>(work: Effect.Effect<A, unknown>): Promise<A> => run.promise(Effect.mapError(work, refusal));
    const attempt = <A>(run: () => A): Effect.Effect<A, unknown> => Effect.try({ try: run, catch: (e) => e });
    return {
      routes: (app, keys) => {
        const callerFor = (req: FastifyRequest): Effect.Effect<Caller, unknown> => attempt(() => callerOf(req, keys()));
        const controlFor = (req: FastifyRequest): Effect.Effect<void, unknown> =>
          Effect.flatMap(callerFor(req), (caller) =>
            attempt(() => {
              controlOnly(caller);
            }),
          );
        // the companion that called, when the control key did not
        const companionFor = (req: FastifyRequest, why: string): Effect.Effect<string, unknown> =>
          Effect.gen(function* companionOnly() {
            const caller = yield* callerFor(req);
            if (caller.control) return yield* Effect.fail(refuse(403, why));
            return caller.companion;
          });
        useContracts(app);
        serve(app, api.list, (_input, req) =>
          handled(Effect.map(callerFor(req), (c) => service.list(c.control ? undefined : c.companion))),
        );
        serve(app, api.settings, (_input, req) =>
          handled(Effect.map(callerFor(req), (c) => service.settings(c.control ? undefined : c.companion))),
        );
        serve(app, api.query, (input, req) =>
          handled(
            Effect.gen(function* query() {
              const companion = yield* companionFor(req, 'a read goes through a companion attached to the channel');
              const actor = yield* service.get(input.channel);
              return yield* Effect.tryPromise({ try: () => actor.query(companion, input.query), catch: (e) => e });
            }),
          ),
        );
        serve(app, api.policy, (input, req) =>
          handled(
            Effect.gen(function* policy() {
              const companion = yield* companionFor(req, "a policy is a companion's own");
              const actor = yield* service.get(input.channel);
              yield* attempt(() => {
                actor.policy(companion, input.policy);
              });
              return { ok: true as const };
            }),
          ),
        );
        serve(app, api.link, (input, req) =>
          handled(
            Effect.gen(function* link() {
              yield* controlFor(req);
              const actor = yield* service.get(input.channel);
              // linking runs until the phone is linked or the code expires; the hub follows it through the status's link
              yield* Effect.tryPromise({ try: () => actor.startLink(input.phone), catch: (e) => e });
              return { ok: true as const };
            }),
          ),
        );
        serve(app, api.apply, (input, req) =>
          handled(
            Effect.gen(function* apply() {
              yield* controlFor(req);
              yield* service.apply(input.channels);
              return { ok: true as const };
            }),
          ),
        );
        serve(app, api.setting, (input, req) =>
          handled(
            Effect.gen(function* setting() {
              yield* controlFor(req);
              yield* service.setting(input.companion, input.app, input.change, input.by);
              return { ok: true as const };
            }),
          ),
        );
        serve(app, api.control, (input, req) =>
          handled(
            Effect.gen(function* control() {
              yield* controlFor(req);
              const actor = yield* service.get(input.channel);
              return yield* Effect.tryPromise({
                try: () => actor.control(input.event),
                catch: (error) =>
                  error instanceof Error && error.name === 'IllegalMove' ? refuse(409, error.message) : error,
              });
            }),
          ),
        );
        // the person's people list: the control key reads and changes it (the owner's hub page), a companion's key asks
        // whom a name means and tells what it saw in use
        serve(app, peopleApi.list, (input, req) =>
          handled(Effect.flatMap(controlFor(req), () => Effect.sync(() => people.page(input.find)))),
        );
        serve(app, peopleApi.act, (input, req) =>
          handled(
            Effect.gen(function* act() {
              yield* controlFor(req);
              yield* attempt(() => {
                people.act(input);
              });
              return { ok: true as const };
            }),
          ),
        );
        serve(app, peopleApi.resolve, (input, req) =>
          handled(
            Effect.gen(function* resolve() {
              yield* companionFor(req, 'a name is resolved by a companion');
              return yield* attempt(() => people.resolve(input));
            }),
          ),
        );
        serve(app, peopleApi.seen, (input, req) =>
          handled(
            Effect.gen(function* seen() {
              yield* companionFor(req, 'what is seen in use is told by a companion');
              yield* attempt(() => {
                people.seen(input.a, input.b, input.reason);
              });
              return { ok: true as const };
            }),
          ),
        );
        app.get('/healthz', () => ({ ok: true }));
      },
      webhooks: (app) => {
        app.removeAllContentTypeParsers();
        app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
          done(null, body);
        });
        app.all('/whatsapp/:id', (req, reply) =>
          run.promise(
            Effect.gen(function* whatsapp() {
              const id = (req.params as { id: string }).id;
              const actor = ChannelId.safeParse(id).success ? service.actors.get(id) : undefined;
              if (actor?.channel.app !== 'whatsapp') return yield* Effect.sync(() => reply.code(404).send());
              const res = yield* Effect.promise(() => actor.webhook(requestOf(req)));
              return yield* Effect.promise(() => sendResponse(reply, res));
            }),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(ChannelsService.layer, ChannelsPeopleService.layer)),
  );
}
