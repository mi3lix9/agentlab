// The upgrade from the Python gate: the same secret files, and the cookies it minted keep working, so every signed-in
// browser stays signed in. Fixtures: test/fixtures/python, minted by gate/gate/oidc.py at a fixed time and IV.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Effect } from 'effect';
import {
  CALLBACK,
  PENDING,
  SESSION,
  SESSION_TTL,
  SessionsSecretsService,
  type Post,
  type SessionsOidc,
} from '#backend/src/features/sessions/index.ts';
import { cluster, DOMAIN, Harness, HUB, jwt, KEY1, signingIn, TEAM } from '#tests/backend/support/gate/harness.ts';
import { REPO } from '#tests/support/repo.ts';

const FIXTURES = join(REPO, 'tests', 'backend', 'sessions', 'fixtures', 'migrate', 'python');
const SECRETS = join(FIXTURES, 'gate-secrets');
const Minted = z.object({
  time: z.number(),
  key: z.string(),
  session: z.string(),
  session_hub: z.string(),
  pending: z.string(),
  pending_data: z.object({ s: z.string(), n: z.string(), v: z.string(), r: z.string(), h: z.string() }),
  state: z.string(),
  nonce: z.string(),
  challenge: z.string(),
  proof: z.string(),
});
const py = Minted.parse(JSON.parse(readFileSync(join(FIXTURES, 'cookies.json'), 'utf8')));
const ISSUER = `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/cid-123`;

function value(setCookie: string): string {
  const pair = setCookie.split(';')[0] ?? '';
  return pair.slice(pair.indexOf('=') + 1);
}

function layout(setCookie: string): string {
  return setCookie.replace(/[=][^;]*;/, '=<value>;');
}

const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorization`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
};
const idpGet = (url: string): Promise<unknown> =>
  Promise.resolve(url.endsWith('/jwks') ? { keys: [KEY1.jwk] } : { ...discovery });

// The token endpoint checks the PKCE verifier the Python gate sealed into its pending cookie.
const idpPost: Post = (_url, form) => {
  const challenge = createHash('sha256')
    .update(form['code_verifier'] ?? '')
    .digest('base64url');
  if (challenge !== py.challenge) return Promise.reject(new Error('PKCE verifier does not match'));
  const now = Math.trunc(Date.now() / 1000);
  const claims = { iss: ISSUER, aud: 'cid-123', email: 'sara@example.com', nonce: py.nonce, iat: now, exp: now + 300 };
  return Promise.resolve({ id_token: jwt(claims, KEY1.priv, 'k1') });
};

describe("the Python gate's files and cookies", () => {
  const at = (offset: number): SessionsOidc =>
    signingIn(SECRETS, { fetch: idpGet, post: idpPost, gap: 0, now: () => py.time + offset });

  test('the secrets folder agentctl wrote is read as it is', () => {
    const signin = at(0);
    expect(signin.ready()).toBe(true);
    expect(signin.live()).toBe(true);
    expect(SessionsSecretsService.make(SECRETS).get('key')).toBe(py.key);
  });

  test('a session cookie it minted names the same person, on its own host only', () => {
    expect(at(60).sessionEmail(value(py.session), DOMAIN)).toBe('sara@example.com');
    expect(at(60).sessionEmail(value(py.session), HUB)).toBe('');
    expect(at(60).sessionEmail(value(py.session_hub), HUB)).toBe('sara@example.com');
    expect(at(SESSION_TTL - 1).sessionEmail(value(py.session), DOMAIN)).toBe('sara@example.com');
    expect(at(SESSION_TTL + 1).sessionEmail(value(py.session), DOMAIN)).toBe('');
  });

  test('a sign-in it started finishes here: state, nonce and PKCE verifier come out of its pending cookie', async () => {
    const signin = at(30);
    const pending = signin.pending(value(py.pending), DOMAIN);
    expect(pending).toEqual(py.pending_data);
    expect(signin.pending(value(py.pending), HUB)).toBeUndefined();
    expect(at(601).pending(value(py.pending), DOMAIN)).toBeUndefined();
    const query = new URLSearchParams({ code: 'c1', state: py.state });
    expect(await Effect.runPromise(signin.finish(TEAM, DOMAIN, query, pending))).toBe('sara@example.com');
  });

  test('the cookies it sets look the same as the Python ones', async () => {
    const signin = at(0);
    expect(layout(signin.sessionCookie('sara@example.com', DOMAIN))).toBe(layout(py.session));
    const started = await Effect.runPromise(signin.start(TEAM, DOMAIN, '/somewhere?x=1'));
    expect(layout(started.cookie)).toBe(layout(py.pending));
    expect(started.cookie.startsWith(`${PENDING}=`)).toBe(true);
    const url = new URL(started.location);
    expect(url.searchParams.get('redirect_uri')).toBe(`https://${DOMAIN}${CALLBACK}`);
  });

  describe('through the gate', () => {
    let g: Harness;
    beforeEach(async () => {
      g = new Harness();
      const data = cluster();
      data.auth.cloudflare = { ...data.auth.cloudflare, https: true };
      g.write(data);
      await g.use({ oidc: at(60) });
    });
    afterEach(async () => {
      await g.close();
    });

    test('a browser signed in by the Python gate is let in, and its proof is what the Python gate signs', async () => {
      const r = await g.http('/verify', {
        'X-Forwarded-Host': DOMAIN,
        'X-Forwarded-Uri': '/chat/1',
        'X-Forwarded-Proto': 'https',
        Cookie: `${SESSION}=${value(py.session)}`,
      });
      expect(r.status).toBe(200);
      expect(r.header('x-agentlab-user')).toBe('sara@example.com');
      await g.use({ oidc: at(0) });
      const again = await g.http('/verify', {
        'X-Forwarded-Host': DOMAIN,
        'X-Forwarded-Uri': '/chat/1',
        'X-Forwarded-Proto': 'https',
        Cookie: `${SESSION}=${value(py.session)}`,
      });
      expect(again.header('x-agentlab-proof')).toBe(py.proof);
    });

    test('a sign-in the Python gate started completes after the switch', async () => {
      const r = await g.http('/verify', {
        'X-Forwarded-Host': DOMAIN,
        'X-Forwarded-Uri': `${CALLBACK}?code=c1&state=${py.state}`,
        'X-Forwarded-Proto': 'https',
        'Sec-Fetch-Mode': 'navigate',
        Cookie: `${PENDING}=${value(py.pending)}`,
      });
      expect(r.status).toBe(302);
      expect(r.header('location')).toBe(`https://${DOMAIN}/somewhere?x=1`);
    });
  });
});
