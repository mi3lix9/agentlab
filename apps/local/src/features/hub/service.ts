// What this computer says to the hub's relay (apps/backend/src/features/computers): pair once with the command's code, report the
// tunnel's address now and then, forget itself. Nothing but the pairing code and the token goes over it.
import { forgetPath, PAIR_PATH, reportPath } from '@agentlab/core/local-rules';
import { Paired, type PairRequest, type ReportRequest } from '@agentlab/core/local';
import { request } from '@agentlab/platform/io/http';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import type { Config } from '@/core/utils/config.ts';
import { HubRefused, HubUnreadable } from './errors.ts';
import { parseJson, refusalText } from './utils/answer.ts';

export class HubService extends Context.Service<
  HubService,
  {
    readonly pair: (hub: string, request: PairRequest) => Effect.Effect<Paired, HubRefused | HubUnreadable>;
    readonly report: (c: Config, request: ReportRequest) => Effect.Effect<void, HubRefused>;
    readonly forget: (c: Config) => Effect.Effect<void, HubRefused>;
  }
>()('agentlab/hub/HubService', {
  make: Effect.sync(() => {
    const send = (hub: string, path: string, body: unknown, token = ''): Effect.Effect<unknown, HubRefused> =>
      Effect.gen(function* sending() {
        const silent = (cause: unknown) =>
          new HubRefused({ message: `the hub at ${hub} did not answer: ${errorText(cause)}`, status: 0 });
        const res = yield* request(`${hub}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        }).pipe(Effect.mapError((e) => silent(e.cause)));
        const text = yield* Effect.tryPromise({ try: () => res.text(), catch: silent });
        const json = parseJson(text);
        if (res.ok) return json;
        return yield* new HubRefused({
          message: refusalText(json) ?? `the hub answered ${res.status}`,
          status: res.status,
        });
      });

    return {
      pair: (hub, pairing) =>
        send(hub, PAIR_PATH, pairing).pipe(
          Effect.flatMap((answer) =>
            Effect.try({
              try: () => Paired.parse(answer),
              catch: (error) => new HubUnreadable({ message: errorText(error) }),
            }),
          ),
        ),
      report: (c, reporting) => Effect.asVoid(send(c.hub, reportPath(c.id), reporting, c.token)),
      forget: (c) => Effect.asVoid(send(c.hub, forgetPath(c.id), {}, c.token)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
