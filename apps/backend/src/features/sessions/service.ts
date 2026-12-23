// The gate's rules. Pass 1 (`verify`, forwardAuth) says who you are, which agent you get and the proof the apps trust;
// pass 2 (`page`) serves the gate's own pages from the headers pass 1 set. Anything it doesn't recognise is a 403.
import { Context, Effect, Layer } from 'effect';
import { set } from 'evlog/effect';
import { emailKey } from '@agentlab/core/person-rules';
import { wide } from '@agentlab/platform/log/wide';
import { forwardedScheme, forwardedUpgrade } from '@/core/utils/forwarded.ts';
import { PairingClient } from '@/features/pairing/index.ts';
import { SessionsAuditService } from './audit.service.ts';
import { SessionsConfigService } from './config.service.ts';
import { step, type FlowState } from './machine.ts';
import { SessionsNetbirdService } from './netbird.service.ts';
import { SessionsOidcService } from './oidc.service.ts';
import { SessionsOnboardingClient } from './onboarding.client.ts';
import * as landing from './page.ts';
import { LOCAL, T3_OPEN, T3_PATH, VIEW, VIEW_PATH, type Answer, type Extra, type Headers } from './utils/types.ts';
import { SessionsTokensService } from './tokens.service.ts';
import { answer, HTML, redirect, TEXT } from './utils/answer.ts';
import { CALLBACK, cleared, LOGOUT, PENDING, SESSION } from './utils/oidc.ts';
import { HOOKS, hostOf, NONE, noneAllowed, portOf, type Config, type Place } from './utils/config.ts';
import { cookie, crossSiteTool, isT3Path, safeNext, safePath, splitUri, wantsPage } from './utils/request.ts';
import { TokenError } from './errors.ts';

type Outcome = { email: string } | { answered: Answer };

export class SessionsService extends Context.Service<
  SessionsService,
  {
    readonly verify: (h: Headers) => Effect.Effect<Answer>;
    readonly page: (h: Headers, url: string) => Effect.Effect<Answer>;
  }
>()('agentlab/sessions/SessionsService') {
  static readonly make = Effect.gen(function* make() {
    const config = yield* SessionsConfigService;
    const tokens = yield* SessionsTokensService;
    const oidc = yield* SessionsOidcService;
    const onboarding = yield* SessionsOnboardingClient;
    const pairing = yield* PairingClient;
    const netbird = yield* SessionsNetbirdService;
    const audit = yield* SessionsAuditService;

    const deny = (
      h: Headers,
      host: string | undefined,
      email: string,
      why: string,
      setUp = true,
    ): Effect.Effect<Answer> =>
      set({ gate: { outcome: 'denied', host: hostOf(host) || '-', email, why } }).pipe(
        Effect.as(
          (h.accept ?? '').includes('text/html')
            ? answer(403, HTML, setUp ? landing.denied() : landing.notSetUp())
            : answer(
                403,
                TEXT,
                setUp
                  ? 'Forbidden: not signed in, or not yours.\n'
                  : 'Forbidden: you are not set up on this agentlab, ask your admin.\n',
              ),
        ),
      );

    // NetBird could not be read: nobody is let in on a guess.
    const unavailable = (h: Headers, host: string | undefined, why: string): Effect.Effect<Answer> =>
      set({ gate: { outcome: 'denied', host: hostOf(host) || '-', why: `NetBird unavailable: ${why}` } }).pipe(
        Effect.as(
          (h.accept ?? '').includes('text/html')
            ? answer(503, HTML, landing.unavailable())
            : answer(503, TEXT, 'Unavailable: cannot check who you are right now, try again in a minute.\n'),
        ),
      );

    const headerEmail = (value: string | undefined, name: string): Effect.Effect<string, TokenError> => {
      const email = emailKey(value ?? '');
      return email.includes('@') ? Effect.succeed(email) : Effect.fail(new TokenError({ why: `no ${name}` }));
    };

    // The caller's verified email per auth mode, or why not.
    const whoIs = (
      cfg: Config,
      h: Headers,
      onDomain: boolean,
      onAddress: boolean,
    ): Effect.Effect<string, TokenError> => {
      switch (cfg.mode) {
        case 'none':
          return noneAllowed()
            ? Effect.succeed(LOCAL)
            : Effect.fail(new TokenError({ why: 'auth.mode none without GATE_ALLOW_NONE=1' }));
        case 'tailscale':
          return headerEmail(h['tailscale-user-login'], 'Tailscale-User-Login');
        case 'netbird':
          // found from the peer's address by the NetBird service (verify), never from a header
          return Effect.fail(new TokenError({ why: 'NetBird identity is asked of the NetBird service' }));
        case 'tinyauth':
          return headerEmail(h['remote-email'], 'Remote-Email');
        case 'cloudflare-access':
          return Effect.gen(function* access() {
            // an address of the T3 desktop: only the token Access's client route adds on every request, whose email is
            // all that counts (neither Access's cookie nor its email header, which anything on the edge network can send)
            if (onAddress) {
              const given = (h['cf-access-jwt-assertion'] ?? '').trim();
              if (!given) {
                return yield* new TokenError({
                  why: 'no Cf-Access-Jwt-Assertion (not through the Cloudflare One client)',
                });
              }
              return yield* tokens.emailOf(given, cfg.team, cfg.audience);
            }
            const token = (h['cf-access-jwt-assertion'] ?? '').trim() || cookie(h.cookie, 'CF_Authorization');
            const email = yield* tokens.emailOf(token, cfg.team, cfg.audience);
            const said = h['cf-access-authenticated-user-email'];
            if (said !== undefined && onDomain && emailKey(said) !== email) {
              return yield* new TokenError({ why: 'email header does not match the token' });
            }
            return email;
          });
      }
    };

    // The main domain's bare / is the hub: a browser landing there goes to it; `/?t3` (the hub's and the menu's T3
    // links) opens T3 and marks the session, so T3's home still reloads as T3. Other paths are T3 as before.
    const frontDoor = (cfg: Config, h: Headers): Extra | undefined => {
      const uri = splitUri(h['x-forwarded-uri']);
      if (uri.path !== '/' || !wantsPage(h)) return undefined;
      if (new URLSearchParams(uri.query).has('t3')) {
        const secure = cfg.secure();
        return [
          ['Location', '/'],
          ['Set-Cookie', `${T3_OPEN}=1; Path=/; HttpOnly; SameSite=Lax${secure}`],
        ];
      }
      if (cookie(h.cookie, T3_OPEN)) return undefined;
      return [['Location', `${cfg.hubUrl()}/`]];
    };

    // The person signed in on this host over HTTPS, or the answer to the request that sign-in made itself.
    const signedIn = (cfg: Config, host: string, h: Headers): Effect.Effect<Outcome> =>
      Effect.gen(function* signing() {
        if (!oidc.ready()) {
          const refused = yield* deny(h, host, '-', 'HTTPS sign-in is not set up yet: run agentctl cloudflare setup');
          return { answered: refused };
        }
        const uri = splitUri(h['x-forwarded-uri']);
        const session = oidc.sessionEmail(cookie(h.cookie, SESSION), host);
        const pending = oidc.pending(cookie(h.cookie, PENDING), host);
        const from: FlowState = session ? 'signedIn' : pending ? 'authorizing' : 'signedOut';
        if (uri.path === CALLBACK) {
          const finished = yield* oidc.finish(cfg.team, host, new URLSearchParams(uri.query), pending).pipe(
            Effect.match({
              onFailure: (error) => ({ failed: error.message }),
              onSuccess: (email) => ({ email }),
            }),
          );
          if ('failed' in finished) {
            step(from, { type: 'callback.failed' });
            yield* set({ gate: { outcome: 'sign-in failed', host, why: finished.failed } });
            return { answered: answer(403, HTML, landing.signinFailed(), [['Set-Cookie', cleared(PENDING)]]) };
          }
          step(from, { type: 'callback.ok' });
          yield* set({ gate: { outcome: 'signed in', host, email: finished.email } });
          return {
            answered: redirect(302, [
              // absolute: forwardAuth resolves a relative Location against the gate's own address
              ['Location', `https://${host}${safePath(pending?.r || '/')}`],
              ['Set-Cookie', oidc.sessionCookie(finished.email, host)],
              ['Set-Cookie', cleared(PENDING)],
            ]),
          };
        }
        if (uri.path === LOGOUT) {
          step(from, { type: 'logout' });
          oidc.revoke(cookie(h.cookie, SESSION), host);
          const to = `https://${cfg.team}.cloudflareaccess.com/cdn-cgi/access/logout`;
          return {
            answered: redirect(302, [
              ['Location', to],
              ['Set-Cookie', cleared(SESSION)],
            ]),
          };
        }
        const { action } = step(from, { type: 'visit', page: wantsPage(h) });
        if (action === 'admit') return { email: session };
        if (action === 'refuse') {
          return { answered: answer(401, TEXT, 'Unauthorized: the sign-in expired, reload the page.\n') };
        }
        const next = safePath(uri.path + (uri.query ? `?${uri.query}` : ''));
        const started = yield* oidc.start(cfg.team, host, next).pipe(
          Effect.match({
            onFailure: (error) => ({ failed: error.message }),
            onSuccess: (s) => ({ started: s }),
          }),
        );
        if ('failed' in started) {
          yield* set({ gate: { outcome: 'cannot start a sign-in', host, why: started.failed } });
          return { answered: answer(503, TEXT, 'Sign-in is unavailable right now; try again in a minute.\n') };
        }
        return {
          answered: redirect(302, [
            ['Location', started.started.location],
            ['Set-Cookie', started.started.cookie],
          ]),
        };
      });

    // 200 with who, which agent and the proof the apps trust.
    const allowed = (email: string, admin: boolean, agent: string): Answer => {
      const extra: Extra = [
        ['X-Agentlab-User', email],
        ['X-Agentlab-Admin', admin ? '1' : '0'],
        ['X-Agentlab-Agent', agent],
      ];
      // every signed-in mode: the hub trusts this answer only with the proof (no session key, no proof)
      const proof = oidc.proof(email, admin ? '1' : '0', agent);
      if (proof) extra.push(['X-Agentlab-Proof', proof]);
      return answer(200, TEXT, 'ok\n', extra);
    };

    // A webhook: no sign-in and no person, only which integration it is for (the target checks the signature).
    const hook = (place: Place, h: Headers): Effect.Effect<Answer> => {
      const name = HOOKS.find((n) => n === splitUri(h['x-forwarded-uri']).path.split('/')[1]);
      if (place !== 'hook' || !name) {
        return set({ gate: { outcome: 'no such webhook', host: hostOf(h['x-forwarded-host']) } }).pipe(
          Effect.as(answer(404, TEXT, 'Not found\n')),
        );
      }
      const extra: Extra = [['X-Agentlab-Hook', name]];
      const proof = oidc.proof(`hook:${name}`, '0', NONE);
      if (proof) extra.push(['X-Agentlab-Proof', proof]);
      return set({ gate: { outcome: 'webhook', hook: name } }).pipe(Effect.as(answer(200, TEXT, 'ok\n', extra)));
    };

    // The published port's request: the person is the one it is published to (its address is bound to them alone).
    const published = (cfg: Config, h: Headers): Effect.Effect<Answer> => {
      const email = cfg.publishedOwner;
      const admin = cfg.mode === 'none' || cfg.admins.has(email);
      const decision = cfg.decide('published', email, '', admin);
      if (!decision.ok) return deny(h, h['x-forwarded-host'], email, decision.why);
      return set({ gate: { outcome: 'published', email } }).pipe(Effect.as(allowed(email, admin, decision.agent)));
    };

    const verify = (h: Headers): Effect.Effect<Answer> =>
      Effect.gen(function* checking() {
        const host = h['x-forwarded-host'];
        const cfg = config.current();
        if (!cfg) return yield* deny(h, host, '-', 'no cluster.json yet');
        const place = cfg.where(host, portOf(host, h['x-forwarded-port']), h['x-agentlab-site']);
        if (place === 'hook' || h['x-agentlab-site']?.trim().toLowerCase() === 'hook') return yield* hook(place, h);
        if (place === 'published') return yield* published(cfg, h);
        if (crossSiteTool(h)) return yield* deny(h, host, '-', 'cross-site request to an agent tool');
        let email: string | undefined;
        // the desktop's addresses are plain http inside the client's tunnel: Access's token, never the HTTPS sign-in
        const onAddress = cfg.frontendHosts.has(hostOf(host));
        if (cfg.https && place && !onAddress) {
          if (forwardedScheme(h['x-forwarded-proto']) === 'https') {
            const outcome = yield* signedIn(cfg, hostOf(host), h);
            if ('answered' in outcome) return outcome.answered; // off to sign in, back from it, or refused
            email = outcome.email;
          } else if (oidc.live()) {
            // a browser never follows a redirect on a WebSocket handshake
            if (forwardedUpgrade(h['x-forwarded-proto']))
              return yield* deny(h, host, '-', 'plain-http WebSocket while HTTPS is live');
            const uri = safePath(h['x-forwarded-uri'] ?? '/');
            return redirect(308, [['Location', `https://${hostOf(host)}${uri}`]]);
          }
        }
        let groupAdmin = false; // NetBird: the peer is in the admins group
        if (email === undefined && cfg.mode === 'netbird') {
          if (!place) return yield* deny(h, host, '-', 'unknown host or site');
          const found = yield* netbird.who(cfg, h['x-forwarded-for']);
          if (found.ok === 'unavailable') return yield* unavailable(h, host, found.why);
          if (!found.ok)
            return yield* deny(h, host, found.email || '-', `netbird: ${found.detail}`, found.why !== 'not-set-up');
          email = found.email;
          groupAdmin = found.admin;
          yield* set({ gate: { netbird: { peer: found.peer, user: found.userId, listed: found.listed } } });
        } else if (email === undefined) {
          const who = yield* whoIs(cfg, h, place === 'domain', onAddress).pipe(
            Effect.match({ onFailure: (error) => ({ failed: error.message }), onSuccess: (e) => ({ email: e }) }),
          );
          if ('failed' in who) return yield* deny(h, host, '-', who.failed);
          email = who.email;
        }
        const admin = cfg.mode === 'none' || cfg.admins.has(email) || groupAdmin;
        const decision = cfg.decide(place, email, cookie(h.cookie, VIEW), admin);
        if (!decision.ok) {
          const why = onAddress ? 'unknown person (no agent of theirs, not an admin)' : decision.why;
          return yield* deny(h, host, email, why);
        }
        const agent = decision.agent;
        if (place === 'domain' && cfg.isOthers(email, agent)) {
          const written = yield* audit.used({
            who: email,
            target: agent,
            owner: cfg.agents.get(agent)?.owner ?? '',
            from: h['x-forwarded-for'] ?? '',
            host: hostOf(host),
          });
          if (!written) return yield* deny(h, host, email, 'audit log unavailable');
        }
        if (
          place === 'domain' &&
          cfg.owned(email).includes(agent) &&
          isT3Path(h['x-forwarded-uri']) &&
          (yield* onboarding.pending(agent, cfg.upstream(agent)))
        ) {
          return redirect(302, [['Location', `${cfg.hubUrl()}/agents/${agent}/onboarding`]]);
        }
        const front = place === 'domain' ? frontDoor(cfg, h) : undefined;
        if (front) return redirect(302, front);
        yield* set({ gate: { outcome: 'allowed', place, email, agent } });
        return allowed(email, admin, agent);
      }).pipe(wide('gate.verify'));

    const page = (h: Headers, url: string): Effect.Effect<Answer> =>
      Effect.gen(function* serving() {
        const host = h.host;
        const email = emailKey(h['x-agentlab-user'] ?? '');
        if (!email.includes('@')) return yield* deny(h, host, '-', 'page request without pass 1 headers');
        const cfg = config.current();
        if (!cfg) return yield* deny(h, host, email, 'no cluster.json yet');
        if (cfg.where(host, portOf(host, h['x-forwarded-port']), h['x-agentlab-site']) !== 'domain') {
          return yield* deny(h, host, email, 'gate pages live on the main domain only');
        }
        // anything on an agent's network can reach this port and send the edge's headers: only the gate's proof counts,
        // as at the hub (auth.mode none has no proofs)
        const said = [h['x-agentlab-admin'] ?? '', h['x-agentlab-agent'] ?? ''] as const;
        const proven =
          cfg.mode === 'none' ? noneAllowed() : oidc.proven(h['x-agentlab-proof'] ?? '', email, said[0], said[1]);
        if (!proven) return yield* deny(h, host, email, 'page request without the gate\u2019s proof');
        const admin = said[0] === '1';
        const agent = said[1].trim();
        const current = cfg.agents.has(agent) ? agent : NONE;
        const parsed = splitUri(url);
        const secure = cfg.secure();
        if (parsed.path.replace(/\/+$/, '') === '/_agentlab/view/me') {
          return redirect(303, [
            ['Location', safeNext(parsed.query)],
            ['Set-Cookie', `${VIEW}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`],
          ]);
        }
        const m = VIEW_PATH.exec(parsed.path) ?? T3_PATH.exec(parsed.path);
        if (m?.[1]) {
          const id = m[1];
          if (!cfg.mayOpen(email, admin).includes(id)) return yield* deny(h, host, email, 'not an agent you may open');
          if (cfg.isOthers(email, id)) {
            const written = yield* audit.opened({
              who: email,
              target: id,
              owner: cfg.agents.get(id)?.owner ?? '',
              from: h['x-forwarded-for'] ?? '',
              host: hostOf(host),
            });
            if (!written) return yield* deny(h, host, email, 'audit log unavailable');
          }
          const to = safeNext(parsed.query);
          const view = `${VIEW}=${id}; Path=/; HttpOnly; SameSite=Lax${secure}`;
          // only the owner's own browser is paired: an admin opening someone else's agent never is
          const paired =
            !T3_PATH.test(parsed.path) || !cfg.owned(email).includes(id)
              ? []
              : yield* pairing.signIn(id, cfg.upstream(id), {
                  cookie: h.cookie ?? '',
                  userAgent: h['user-agent'] ?? '',
                  ip: (h['x-forwarded-for'] ?? '').split(',')[0]?.trim() ?? '',
                });
          // opening an agent's chats: T3, not the front door
          return redirect(303, [
            ['Location', to === '/' ? '/?t3' : to],
            ['Set-Cookie', view],
            ...paired.map((c): [string, string] => ['Set-Cookie', c]),
          ]);
        }
        const pending = cfg.owned(email).includes(current)
          ? yield* onboarding.pending(current, cfg.upstream(current))
          : false;
        return answer(200, HTML, landing.menu(cfg, email, admin, current, pending));
      }).pipe(wide('gate.page'));

    return SessionsService.of({ verify, page });
  });

  static readonly layer = Layer.effect(this, this.make);
}
