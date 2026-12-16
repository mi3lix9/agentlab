// The companion bridge into this agent's T3 (contracts' bridge.ts). Each companion has its own key
// (~/.config/agent/bridge-keys/<name>.key), and the key says which companion calls: it starts chats as itself only,
// sends to, stops and ends only the chats it started (or Docket granted it), and answers only the hand-overs it took.
import { bridge, KEY_HEADER } from '@agentlab/core/bridge';
import { wireSeconds, wireSecondsOrNull } from '@agentlab/core/wire-time';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Pause } from '@/core/pause.ts';
import { Runner } from '@/core/runner.ts';
import type { Answer } from '@/features/reviews/index.ts';
import { ChatsBridgeService } from './bridge.service.ts';
import { ChatsRuntimeController } from './runtime.controller.ts';
import { ChatsTriageService } from './triage.service.ts';
import { bridgeError } from './utils/answer.ts';
import type { BridgeDeps } from './utils/bridge.ts';

const WITHDRAWN_SHOWN_MS = HOUR_MS; // a withdrawn hand-over is listed this long, for its companion to stop the review

export class ChatsBridgeController extends Context.Service<
  ChatsBridgeController,
  { readonly routes: (app: FastifyInstance, b: BridgeDeps) => void }
>()('agentlab/chats/ChatsBridgeController', {
  make: Effect.gen(function* chatsBridgeController() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const pause = yield* Pause;
    const rules = yield* ChatsBridgeService;
    const model = yield* ChatsTriageService;
    const runtime = yield* ChatsRuntimeController;
    const t3 = () => ctx.t3.client();
    // a T3 call that failed, as the companion hears it
    const failing = (what?: string) => Effect.mapError((error: unknown) => bridgeError(ctx, error, what));
    return {
      routes: (app, b) => {
        const callers = new WeakMap<FastifyRequest, string>();
        const caller = (req: FastifyRequest): string => callers.get(req) ?? '';
        const mine = (req: FastifyRequest, thread: string) =>
          Effect.flatMap(rules.owns(b.features.chats, caller(req), thread), (owns) =>
            owns ? Effect.void : Effect.fail(refuse(403, 'not a chat this companion started')),
          );
        app.register((scope, _opts, done) => {
          // a Promise hook that answers must resolve with the reply
          scope.addHook('preHandler', (req, reply) =>
            run(
              Effect.gen(function* companionKey() {
                const given = req.headers[KEY_HEADER];
                const who = yield* rules.companionOf(typeof given === 'string' ? given : '');
                if (!who)
                  return yield* Effect.sync(() => reply.code(403).send({ error: 'not a companion of this agent' }));
                callers.set(req, who);
                return undefined;
              }),
            ),
          );
          serve(scope, bridge.start, (input, req) =>
            run(
              Effect.gen(function* startChat() {
                if (input.companion && input.companion !== caller(req))
                  return yield* Effect.fail(refuse(403, 'a companion starts chats as itself'));
                return { threadId: yield* rules.start(b.features.chats, caller(req), input) };
              }),
            ),
          );
          serve(scope, bridge.send, (input, req) =>
            run(
              Effect.gen(function* sendMessage() {
                yield* mine(req, input.thread);
                const { delivery } = yield* t3().message(input.thread, input.message).pipe(failing('T3 refused it'));
                return { ok: true as const, delivery };
              }),
            ),
          );
          serve(scope, bridge.respond, (input, req) =>
            run(
              Effect.gen(function* respond() {
                yield* mine(req, input.thread);
                const answered = yield* t3().answer(input.thread, input.message).pipe(failing());
                if (!answered) return yield* Effect.fail(refuse(409, 'no pending question'));
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.stop, (input, req) =>
            run(
              Effect.gen(function* stop() {
                yield* mine(req, input.thread);
                yield* t3().interrupt(input.thread).pipe(failing());
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.archive, (input, req) =>
            run(
              Effect.gen(function* archive() {
                yield* mine(req, input.thread);
                yield* t3().archive(input.thread).pipe(failing());
                yield* b.features.chats.archived(input.thread, ctx.now());
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.release, (input, req) =>
            run(
              Effect.gen(function* release() {
                yield* mine(req, input.thread);
                yield* Effect.promise(() => b.releasing(input.thread));
                return { releasing: input.thread };
              }),
            ),
          );
          serve(scope, bridge.settle, (input, req) =>
            run(
              Effect.gen(function* settle() {
                yield* mine(req, input.thread);
                yield* t3().settle(input.thread).pipe(failing());
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.unsettle, (input, req) =>
            run(
              Effect.gen(function* unsettle() {
                yield* mine(req, input.thread);
                yield* t3().unsettle(input.thread).pipe(failing());
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.escalate, (input, req) =>
            run(
              Effect.gen(function* escalate() {
                yield* mine(req, input.thread);
                const client = t3();
                const selection = client.selection.default();
                if (!selection) return yield* Effect.fail(refuse(409, 'no default model'));
                yield* client.configure(input.thread, selection).pipe(failing());
                return { ok: true as const };
              }),
            ),
          );
          serve(scope, bridge.triage, (input) =>
            run(
              Effect.gen(function* triage() {
                const r = yield* model.triage(input.message, input.model, input.effort, input.images);
                if (!r.ok) return yield* Effect.fail(bridgeError(ctx, r.text || 'no answer', 'the model call'));
                return { text: r.text };
              }),
            ),
          );
          serve(scope, bridge.models, () => run(b.features.models.view));
          serve(scope, bridge.login, () => Promise.resolve({ changedAt: wireSeconds(b.changedAt()) }));
          serve(scope, bridge.paused, () =>
            run(Effect.map(pause.until, (until) => ({ until: wireSecondsOrNull(until ?? null) }))),
          );
          serve(scope, bridge.restarts, (input, req) =>
            run(
              Effect.gen(function* restarts() {
                yield* mine(req, input.thread);
                return { cancelled: yield* b.features.waits.cancelledIn(input.thread, ctx.now()) };
              }),
            ),
          );
          // its own taken ones too: a companion that lost its job for one queues it again (one taken before takers were
          // kept is anyone's); and its own withdrawn in the last WITHDRAWN_SHOWN_MS, whose review chats it stops
          serve(scope, bridge.handovers, (_input, req) =>
            run(
              Effect.gen(function* handovers() {
                yield* b.features.runReviews.withdrawStranded(ctx.now());
                const listed = yield* b.features.reviews.listedFor(caller(req), WITHDRAWN_SHOWN_MS, ctx.now());
                const items = listed.map((h) => ({
                  id: h.id,
                  kind: h.kind,
                  repo: h.repo,
                  number: h.number,
                  state: h.state as 'open' | 'taken' | 'withdrawn',
                }));
                return { items };
              }),
            ),
          );
          serve(scope, bridge.take, (input, req) =>
            run(
              Effect.gen(function* take() {
                const took = yield* b.features.reviews.take(input.id, caller(req), ctx.now());
                if (took === 'elsewhere') return yield* Effect.fail(refuse(409, 'another companion took it'));
                return { ok: true as const, taken: took === 'taken' };
              }),
            ),
          );
          serve(scope, bridge.handBack, (input, req) =>
            run(
              Effect.gen(function* handBack() {
                const answer: Answer =
                  input.state === 'done'
                    ? {
                        state: 'done',
                        verdict: input.verdict ?? '',
                        summary: input.summary,
                        url: input.url,
                        head: input.head,
                        findings: input.findings,
                      }
                    : { state: input.state, problem: input.problem };
                const handed = yield* b.features.reviews.handBack(input.id, caller(req), answer, ctx.now());
                if (handed === 'elsewhere') return yield* Effect.fail(refuse(403, 'another companion took it'));
                return { ok: true as const };
              }),
            ),
          );
          b.also?.(scope, caller);
          runtime.companion(scope);
          done();
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(ChatsBridgeService.layer, ChatsTriageService.layer, ChatsRuntimeController.layer)),
  );
}
