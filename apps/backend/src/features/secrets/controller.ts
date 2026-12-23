// The Secrets page: the secrets this person may open (a companion's or a channel's is its owner's alone, even for an
// admin), their values and versions, and the changes to them.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { HubNotFound, route, type Route } from '@/features/display/index.ts';
import { noteRead, ownSecret, secret, secrets } from './utils/page.ts';

export class SecretsController extends Context.Service<SecretsController, { readonly routes: readonly Route[] }>()(
  'agentlab/secrets/SecretsController',
  {
    make: Effect.sync(() => ({
      routes: [
        route('GET', '/api/secrets', 'page.secrets', (v) => secrets(v)),
        route('GET', '/api/secrets/value', 'page.secrets', (v, _m, q) => {
          const name = ownSecret(v, str(q['name']));
          return Effect.gen(function* reading() {
            const value = yield* Effect.try({
              try: () => v.services.secrets.value(name),
              catch: () => new HubNotFound({ message: 'not found' }),
            });
            yield* noteRead(v, name);
            return { value };
          });
        }),
        route('GET', '/api/secrets/versions', 'page.secrets', (v, _m, q) => ({
          versions: v.services.secrets.versions(ownSecret(v, str(q['name']))),
        })),
        route('POST', '/api/secrets/(save|create|delete|restore)', 'page.secrets', (v, m, b) =>
          secret(v.services, m[0] ?? '', { ...b, name: ownSecret(v, str(b['name'])) }),
        ),
      ],
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
