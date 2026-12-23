// Private HTTPS sign-in: the gate as an OIDC client (code flow + PKCE) of an Access for SaaS application. Its cookies
// are Fernet tokens under keys derived from session.key, exactly as the Python gate minted them.
import { createHash, type KeyObject } from 'node:crypto';
import { check, cookieFernet, keyBytes, proof, sameKey } from '@agentlab/platform/auth';
import type { Logger } from '@agentlab/platform/log';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Deferred, Effect, Layer } from 'effect';
import { attempt } from '@/core/utils/attempt.ts';
import { getJson, HttpStatus, postForm, type Fetch, type Post } from '@/core/http.ts';
import { SignInError, TokenError } from './errors.ts';
import type { SessionsSecrets } from './secrets.service.ts';
import { claims, emailIn, kidOf, rsaKeys } from './utils/jwt.ts';
import {
  authorizeUrl,
  CALLBACK,
  cookieOf,
  Discovery,
  issuerOf,
  Jwks,
  MAX_AGE,
  monotonic,
  nowSeconds,
  PENDING,
  PENDING_LABEL,
  PENDING_TTL,
  PendingData,
  SESSION,
  SESSION_LABEL,
  SESSION_TTL,
  SessionData,
  token,
  TokenAnswer,
  tokenRequest,
  type Started,
} from './utils/oidc.ts';

export interface OidcOptions {
  fetch?: Fetch;
  post?: Post;
  gap?: number; // s between two fetches of the keys for an unknown kid
  now?: () => number; // s since the epoch (JWT, cookie and session expiry are seconds; proof and Fernet take ms)
}

export interface SessionsOidc {
  readonly ready: () => boolean;
  readonly live: () => boolean;
  readonly hasKey: () => boolean;
  // X-Agentlab-Proof for this answer; '' without a session key
  readonly proof: (user: string, admin: string, agent: string) => string;
  // whether `value` is this gate's own unexpired proof for exactly these three; false without a session key
  readonly proven: (value: string, user: string, admin: string, agent: string) => boolean;
  readonly sessionCookie: (email: string, host: string) => string;
  // the person a session cookie names, if it is ours, for this host and not expired; else ''
  readonly sessionEmail: (value: string, host: string) => string;
  // a session cookie signed out of: refused from now on, even if someone copied it (until the gate restarts)
  readonly revoke: (value: string, host: string) => void;
  // the sign-in under way on this host (its pending cookie), if any
  readonly pending: (value: string, host: string) => PendingData | undefined;
  readonly start: (team: string, host: string, next: string) => Effect.Effect<Started, SignInError>;
  // the person who signed in, from the callback's query and the pending sign-in it must belong to
  readonly finish: (
    team: string,
    host: string,
    query: URLSearchParams,
    pending: PendingData | undefined,
  ) => Effect.Effect<string, SignInError>;
  // the provider's cache of the discovery document and keys (tests, and the issuer catches a client id that changed)
  readonly provider: {
    readonly forget: () => void;
    readonly verify: (
      conf: Discovery,
      clientId: string,
      idToken: string,
      nonce: string,
    ) => Effect.Effect<string, SignInError>;
  };
}

// Without GATE_SECRETS there are no proofs and no HTTPS sign-in.
export class SessionsOidcService extends Context.Service<SessionsOidcService, SessionsOidc>()(
  'agentlab/sessions/SessionsOidcService',
) {
  static make(secrets: SessionsSecrets | undefined, log: Logger, options: OidcOptions = {}): SessionsOidc {
    const getDoc = options.fetch ?? getJson;
    const post = options.post ?? postForm;
    const gap = options.gap ?? 30;
    const now = options.now ?? nowSeconds;

    // The discovery document and keys, cached; endpoints must stay on the team's Access domain whatever it says.
    let conf: Discovery | undefined;
    let confAt = Number.NEGATIVE_INFINITY;
    let confFor: string | undefined;
    let keys = new Map<string, KeyObject>();
    let keysAt = Number.NEGATIVE_INFINITY;
    let loadingKeys: Deferred.Deferred<undefined> | undefined;

    const config = (team: string, clientId: string): Effect.Effect<Discovery, SignInError> =>
      Effect.gen(function* discover() {
        const issuer = issuerOf(team, clientId);
        if (conf && confFor === issuer && monotonic() - confAt < MAX_AGE) return conf;
        const raw = yield* Effect.tryPromise({
          try: () => getDoc(`${issuer}/.well-known/openid-configuration`),
          catch: (error) => new SignInError({ why: `cannot read the sign-in configuration: ${String(error)}` }),
        });
        const parsed = Discovery.safeParse(raw);
        if (!parsed.success || parsed.data.issuer !== issuer) {
          return yield* new SignInError({ why: 'the sign-in configuration names another issuer' });
        }
        const site = `https://${team}.cloudflareaccess.com/`;
        for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
          if (!parsed.data[k].startsWith(site)) return yield* new SignInError({ why: `${k} is not on ${site}` });
        }
        conf = parsed.data;
        confAt = monotonic();
        confFor = issuer;
        keys = new Map();
        keysAt = Number.NEGATIVE_INFINITY;
        return parsed.data;
      });

    const loadKeys = (found: Discovery): Effect.Effect<void> =>
      Effect.gen(function* loading() {
        keysAt = monotonic();
        const fetched = yield* Effect.tryPromise(() => getDoc(found.jwks_uri)).pipe(
          Effect.flatMap((doc) => Effect.try(() => rsaKeys(Jwks.parse(doc).keys))),
          Effect.catch((error) =>
            Effect.sync(() => {
              log.warn(`cannot fetch the sign-in keys: ${String(error.cause)}`);
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (fetched) keys = fetched;
      });

    // the first caller fetches the keys and every concurrent one waits for that fetch; the state resets when it ends
    const loadKeysOnce = (found: Discovery): Effect.Effect<void> =>
      Effect.gen(function* single() {
        if (loadingKeys) return yield* Deferred.await(loadingKeys);
        const shared = yield* Deferred.make<undefined>();
        loadingKeys = shared;
        yield* loadKeys(found).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              loadingKeys = undefined;
              return Deferred.succeed(shared, undefined);
            }),
          ),
        );
      });

    const keyOf = (found: Discovery, kid: string | undefined): Effect.Effect<KeyObject, SignInError> =>
      Effect.gen(function* keyForKid() {
        // a fetch under way: wait for its keys rather than judge by the old ones, as Python's lock did
        if (loadingKeys) yield* Deferred.await(loadingKeys);
        const age = monotonic() - keysAt;
        if (age > MAX_AGE || ((kid === undefined || !keys.has(kid)) && age > gap)) yield* loadKeysOnce(found);
        const key = kid === undefined ? undefined : keys.get(kid);
        if (!key) return yield* new SignInError({ why: 'unknown signing key' });
        return key;
      });

    // The code for an ID token.
    const exchange = (
      found: Discovery,
      clientId: string,
      clientSecret: string,
      code: string,
      verifier: string,
      redirectUri: string,
    ): Effect.Effect<string, SignInError> =>
      Effect.gen(function* exchanging() {
        const { form, headers } = tokenRequest(found, clientId, clientSecret, code, verifier, redirectUri);
        const reply = yield* Effect.tryPromise({
          try: () => post(found.token_endpoint, form, headers),
          catch: (error) =>
            error instanceof SignInError
              ? error
              : error instanceof HttpStatus
                ? new SignInError({ why: `token endpoint answered HTTP ${error.status}` })
                : new SignInError({ why: `token endpoint unreachable: ${String(error)}` }),
        });
        const answer = TokenAnswer.safeParse(reply);
        if (!answer.success) return yield* new SignInError({ why: 'no ID token in the answer' });
        return answer.data.id_token;
      });

    // The lowercased email in a valid ID token for this application and sign-in.
    const verify = (
      found: Discovery,
      clientId: string,
      idToken: string,
      nonce: string,
    ): Effect.Effect<string, SignInError> =>
      Effect.gen(function* verifying() {
        const key = yield* keyOf(found, yield* kidOf(idToken));
        const payload = yield* attempt(TokenError, () =>
          claims(idToken, key, {
            audience: clientId,
            issuer: found.issuer,
            required: ['exp', 'iat', 'iss', 'aud', 'nonce'],
          }),
        );
        if (!sameKey(String(payload['nonce']), nonce)) return yield* new SignInError({ why: 'wrong nonce' });
        if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload['azp'] !== clientId) {
          return yield* new SignInError({ why: 'token issued to another client' });
        }
        return yield* emailIn(payload, 'no email in the ID token');
      }).pipe(
        Effect.mapError((error) => (error instanceof TokenError ? new SignInError({ why: error.message }) : error)),
      );

    const provider = {
      forget: (): void => {
        confFor = undefined;
      },
      verify,
    };

    if (!secrets) {
      const absent = Effect.fail(new SignInError({ why: 'HTTPS sign-in has no secrets folder' }));
      return {
        ready: () => false,
        live: () => false,
        hasKey: () => false,
        proof: () => '',
        proven: () => false,
        sessionCookie: () => '',
        sessionEmail: () => '',
        revoke: () => undefined,
        pending: () => undefined,
        start: () => absent,
        finish: () => absent,
        provider,
      };
    }

    const seal = (label: string, data: object): string =>
      cookieFernet(secrets.get('key'), label).encrypt(Buffer.from(JSON.stringify(data)), now() * SECOND_MS);

    const open = (label: string, value: string, ttl: number): unknown => {
      const key = secrets.get('key');
      if (!value || !key) return undefined;
      const plain = cookieFernet(key, label).decrypt(value, ttl, now() * SECOND_MS);
      if (!plain) return undefined;
      try {
        return JSON.parse(plain.toString('utf8')) as unknown;
      } catch {
        return undefined;
      }
    };

    const ready = (): boolean => secrets.ready();

    // Signed-out cookies by their hash, each until the session would have expired anyway.
    const revoked = new Map<string, number>();
    const fingerprint = (value: string): string => createHash('sha256').update(value).digest('base64url');

    const sessionOf = (value: string, host: string): SessionData | undefined => {
      const data = SessionData.safeParse(open(SESSION_LABEL, value, SESSION_TTL));
      return data.success && data.data.h === host && data.data.x >= now() ? data.data : undefined;
    };

    return {
      ready,
      live: () => ready() && secrets.live(),
      hasKey: () => Boolean(secrets.get('key')),
      proof: (user, admin, agent) => {
        const key = secrets.get('key');
        return key ? proof(keyBytes(key), user, admin, agent, now() * SECOND_MS) : '';
      },
      proven: (value, user, admin, agent) => {
        const key = secrets.get('key');
        return key ? check(keyBytes(key), value, user, admin, agent, now() * SECOND_MS) : false;
      },
      sessionCookie: (email, host) =>
        cookieOf(SESSION, seal(SESSION_LABEL, { e: email, h: host, x: Math.trunc(now()) + SESSION_TTL }), SESSION_TTL),
      sessionEmail: (value, host) => {
        const data = sessionOf(value, host);
        if (!data || revoked.has(fingerprint(value))) return '';
        return data.e.includes('@') ? data.e : '';
      },
      revoke: (value, host) => {
        const data = sessionOf(value, host); // only a cookie that is ours counts, so junk cannot fill the list
        if (!data) return;
        for (const [hash, until] of revoked) if (until < now()) revoked.delete(hash);
        revoked.set(fingerprint(value), data.x);
      },
      pending: (value, host) => {
        const data = PendingData.safeParse(open(PENDING_LABEL, value, PENDING_TTL));
        return data.success && data.data.h === host ? data.data : undefined;
      },
      start: (team, host, next) =>
        Effect.gen(function* starting() {
          const clientId = secrets.get('clientId');
          const found = yield* config(team, clientId);
          const pending: PendingData = { s: token(), n: token(), v: token(), r: next, h: host };
          return {
            location: authorizeUrl(found, clientId, host, pending),
            cookie: cookieOf(PENDING, seal(PENDING_LABEL, pending), PENDING_TTL),
          };
        }),
      finish: (team, host, query, pending) =>
        Effect.gen(function* finishing() {
          if (!pending || pending.h !== host) {
            return yield* new SignInError({ why: 'no sign-in in progress (or it took too long)' });
          }
          if (!sameKey(query.get('state') ?? '', pending.s)) return yield* new SignInError({ why: 'wrong state' });
          const error = query.get('error');
          if (error) return yield* new SignInError({ why: `Access said: ${error}` });
          const code = query.get('code') ?? '';
          if (!code) return yield* new SignInError({ why: 'no code' });
          const clientId = secrets.get('clientId');
          const found = yield* config(team, clientId);
          const idToken = yield* exchange(
            found,
            clientId,
            secrets.get('clientSecret'),
            code,
            pending.v,
            `https://${host}${CALLBACK}`,
          );
          return yield* verify(found, clientId, idToken, pending.n);
        }),
      provider,
    };
  }

  static layer(oidc: SessionsOidc): Layer.Layer<SessionsOidcService> {
    return Layer.succeed(SessionsOidcService, oidc);
  }
}
