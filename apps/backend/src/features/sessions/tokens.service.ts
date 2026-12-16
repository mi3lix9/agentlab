// Cloudflare Access tokens: signed by the team's keys, for this application, with an email.
import type { KeyObject } from 'node:crypto';
import type { Logger } from '@agentlab/platform/log';
import { Context, Deferred, Effect, Layer } from 'effect';
import { attempt } from '@/core/utils/attempt.ts';
import { fetchKeys, type FetchKeys } from '@/core/http.ts';
import { TokenError } from './errors.ts';
import { claims, emailIn, kidOf, rsaKeys } from './utils/jwt.ts';

const MAX_AGE = 3600;

export interface SessionsTokens {
  // the signing keys: an unknown kid refetches at most once per `gap` s, so junk tokens can't hammer Cloudflare
  gap: number;
  // the lowercased email of an Access token for this team and application, or why it is no good
  readonly emailOf: (token: string, team: string, audience: string) => Effect.Effect<string, TokenError>;
}

export class SessionsTokensService extends Context.Service<SessionsTokensService, SessionsTokens>()(
  'agentlab/sessions/SessionsTokensService',
) {
  static make(log: Logger, fetchTeamKeys: FetchKeys = fetchKeys, gap = 30): SessionsTokens {
    let team: string | undefined;
    let keys = new Map<string, KeyObject>();
    let at = Number.NEGATIVE_INFINITY;
    let loading: Deferred.Deferred<undefined> | undefined;

    const load = (wanted: string): Effect.Effect<void> =>
      Effect.gen(function* loadKeys() {
        at = performance.now() / 1000;
        if (wanted !== team) {
          team = wanted;
          keys = new Map();
        }
        const found = yield* Effect.tryPromise(() => fetchTeamKeys(wanted)).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              log.warn(`cannot fetch Access keys for ${wanted}: ${String(error.cause)}`);
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (found === undefined) return;
        keys = rsaKeys(found, (kid, why) => {
          log.warn(`skipping Access key ${kid}: ${why}`);
        });
      });

    // the first caller fetches the keys and every concurrent one waits for that fetch; the state resets when it ends
    const loadOnce = (wanted: string): Effect.Effect<void> =>
      Effect.gen(function* single() {
        if (loading) return yield* Deferred.await(loading);
        const shared = yield* Deferred.make<undefined>();
        loading = shared;
        yield* load(wanted).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              loading = undefined;
              return Deferred.succeed(shared, undefined);
            }),
          ),
        );
      });

    const keyOf = (wanted: string, kid: string | undefined): Effect.Effect<KeyObject, TokenError> =>
      Effect.gen(function* keyOfKid() {
        // a fetch under way (a page's parallel requests right after a start): wait for its keys, as Python's lock did
        if (loading) yield* Deferred.await(loading);
        const age = performance.now() / 1000 - at;
        const unknown = kid === undefined || !keys.has(kid);
        if (wanted !== team || age > MAX_AGE || (unknown && age > self.gap)) yield* loadOnce(wanted);
        const key = kid === undefined ? undefined : keys.get(kid);
        if (!key) return yield* new TokenError({ why: 'unknown signing key' });
        return key;
      });

    const self: SessionsTokens = {
      gap,
      emailOf: (token, wanted, audience) =>
        Effect.gen(function* emailOf() {
          if (!token) return yield* new TokenError({ why: 'no token' });
          if (!wanted || !audience) {
            return yield* new TokenError({ why: 'auth.cloudflare.team / audience not configured' });
          }
          const key = yield* keyOf(wanted, yield* kidOf(token));
          const payload = yield* attempt(TokenError, () =>
            claims(token, key, {
              audience,
              issuer: `https://${wanted}.cloudflareaccess.com`,
              required: ['exp', 'iat', 'iss', 'aud'],
            }),
          );
          return yield* emailIn(payload);
        }),
    };
    return self;
  }

  static layer(tokens: SessionsTokens): Layer.Layer<SessionsTokensService> {
    return Layer.succeed(SessionsTokensService, tokens);
  }
}
