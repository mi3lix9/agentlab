// The end-to-end check of the address the agent will use: with the token it must open a session, without it 401.
import { request } from '@agentlab/platform/io/http';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { TunnelFailed } from './errors.ts';
import { initializeRequest, notServer, openToAnyone, silent, type Attempt } from './utils/check.ts';
import type { Checked } from './utils/types.ts';

export class TunnelCheckService extends Context.Service<
  TunnelCheckService,
  {
    // a fresh tunnel's name can take a few seconds to resolve everywhere, so a try that finds nothing is repeated
    readonly check: (
      address: string,
      token: string,
      options?: { tries?: number; timeoutMs?: number; pauseMs?: number },
    ) => Effect.Effect<Checked>;
  }
>()('agentlab/tunnel/TunnelCheckService', {
  make: Effect.sync(() => {
    const initialize = (address: string, token: string, timeoutMs: number) =>
      Effect.gen(function* initializing() {
        const { headers, body } = initializeRequest(token);
        const res = yield* request(address, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        }).pipe(Effect.mapError((e) => new TunnelFailed({ message: errorText(e.cause) })));
        const text = yield* Effect.tryPromise({
          try: () => res.text(),
          catch: (error) => new TunnelFailed({ message: errorText(error) }),
        });
        const session = res.headers.get('mcp-session-id');
        // the check's own session is closed at once, and the server process it started with it
        if (session) {
          yield* Effect.ignore(
            request(address, {
              method: 'DELETE',
              headers: { ...headers, 'mcp-session-id': session },
              signal: AbortSignal.timeout(10_000),
            }),
          );
        }
        return { status: res.status, initialized: res.ok && text.includes('"serverInfo"') };
      });

    const attempt = (address: string, token: string, timeoutMs: number): Effect.Effect<Attempt> =>
      Effect.gen(function* trying() {
        const withToken = yield* initialize(address, token, timeoutMs);
        if (!withToken.initialized) return { kind: 'retry', why: notServer(withToken.status) } as const;
        const without = yield* initialize(address, '', 30_000);
        return without.status === 401
          ? ({ kind: 'ok' } as const)
          : ({ kind: 'refused', why: openToAnyone(without.status) } as const);
      }).pipe(Effect.catch((e) => Effect.succeed({ kind: 'retry', why: silent(address, e.message) } as const)));

    return {
      check: (address, token, { tries = 10, timeoutMs = 180_000, pauseMs = 3000 } = {}) =>
        Effect.gen(function* checking() {
          const at = Date.now();
          let why = '';
          for (let i = 0; i < tries; i += 1) {
            const found = yield* attempt(address, token, timeoutMs);
            if (found.kind === 'ok') return { ok: true, why: '', at };
            if (found.kind === 'refused') return { ok: false, why: found.why, at };
            why = found.why;
            if (i < tries - 1) yield* Effect.sleep(pauseMs);
          }
          return { ok: false, why, at };
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
