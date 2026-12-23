// The agent's sign-ins (Claude, Codex, GitHub, Expo): whether each is signed in (cached, checked again in the
// background), each flow's state as the hub shows it, onboarding, the account pool Claude and Codex share, and the
// Accounts page with its buttons.
import { set, withLogger } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import type { Flow, LoginState, Onboarding, Page, Pool } from '@agentlab/core/accounts';
import type { z } from 'zod';
import { connectors, ConnectorsSigninService } from '@/features/connectors/index.ts';
import { PairingService } from '@/features/pairing/index.ts';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { IndexQueue } from '@/core/queue.ts';
import { NoSuchSignIn, UnknownAction } from './errors.ts';
import { act } from './utils/actions.ts';
import * as onboarding from './utils/onboarding.ts';
import { page } from './utils/page.ts';
import * as pool from './utils/pool.ts';
import { flowOf, FLOWS, SignIns } from './utils/signin.ts';

export class SignInsService extends Context.Service<
  SignInsService,
  {
    // each flow's cached status: what the other features read
    readonly signIns: SignIns;
    readonly flow: (name: string) => Effect.Effect<Flow, NoSuchSignIn>;
    // a flow, or a connector as `mcp-<name>`: where its sign-in stands
    readonly stateOf: (name: string) => Effect.Effect<Flow | LoginState, NoSuchSignIn>;
    readonly onboarding: Effect.Effect<z.infer<typeof Onboarding>>;
    // '' when finished, else why not
    readonly finishOnboarding: Effect.Effect<string>;
    readonly pool: {
      readonly state: Effect.Effect<z.infer<typeof Pool>>;
      // when every pooled Claude account is next free (epoch ms), undefined when one is free now
      readonly freeAt: Effect.Effect<number | undefined>;
      readonly sync: Effect.Effect<void>;
    };
    // everything the Accounts page shows
    readonly page: Effect.Effect<Page>;
    // a button of the page -> '' when done, or a message to show
    readonly act: (body: Record<string, unknown>) => Effect.Effect<string, UnknownAction>;
  }
>()('agentlab/sign-ins/SignInsService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const queue = yield* IndexQueue;
    const pairing = yield* PairingService;
    const { keeper } = yield* ConnectorsSigninService;
    const signIns = new SignIns(ctx);
    const named = (value: unknown) => (typeof value === 'string' ? value : '');
    const flow = (name: string) =>
      Object.hasOwn(FLOWS, name)
        ? Effect.promise(() => flowOf(ctx, signIns, name))
        : Effect.fail(new NoSuchSignIn({ message: `no sign-in ${name}` }));
    return {
      signIns,
      flow,
      stateOf: (name) => {
        const connector = name.startsWith('mcp-') ? name.slice(4) : '';
        if (connector && Object.hasOwn(connectors.load(ctx), connector))
          return Effect.promise(() => connectors.loginState(ctx, connector));
        return flow(name);
      },
      onboarding: Effect.promise(() => onboarding.state(ctx, signIns)),
      finishOnboarding: Effect.gen(function* finish() {
        const why = yield* Effect.promise(() => onboarding.finish(ctx, signIns));
        yield* set({ onboarding: { finished: why === '' } });
        return why;
      }).pipe(withLogger('sign_ins.finish_onboarding')),
      pool: {
        state: Effect.promise(() => pool.state(ctx)),
        freeAt: Effect.promise(() => pool.freeAt(ctx)),
        sync: Effect.promise(() => pool.sync(ctx)),
      },
      page: Effect.gen(function* showPage() {
        const devices = yield* pairing.devices;
        return yield* Effect.promise(() => page(ctx, signIns, devices, (server) => keeper.state(server), queue));
      }),
      act: (body) =>
        Effect.gen(function* press() {
          yield* set({ signIns: { action: named(body['action']), target: named(body['p']) } });
          const done = yield* Effect.tryPromise({ try: () => act(ctx, signIns, body), catch: (error) => error });
          // a connector added, signed out or removed is on the keeper's schedule or off it at once
          if (named(body['action']).startsWith('mcp-')) {
            yield* Effect.promise(() =>
              keeper.sync().catch((error: unknown) => {
                ctx.log.warn('scheduling the connectors’ sign-in checks:', error);
              }),
            );
          }
          return done;
        }).pipe(
          Effect.catch((error) => (error instanceof UnknownAction ? Effect.fail(error) : Effect.die(error))),
          withLogger('sign_ins.act'),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(PairingService.layer),
    Layer.provide(ConnectorsSigninService.layer),
  );
}
