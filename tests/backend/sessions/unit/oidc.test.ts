// Private HTTPS sign-in end to end against a fake Access for SaaS OIDC provider. Ported from gate/tests/test_oidc.py.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, keyBytes, proof } from '@agentlab/platform/auth';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { PENDING, SESSION, type Post } from '#backend/src/features/sessions/index.ts';
import {
  cluster,
  DOMAIN,
  Harness,
  HUB,
  jwt,
  KEY1,
  KEY2,
  signingIn,
  TEAM,
  token,
  type Reply,
} from '#tests/backend/support/gate/harness.ts';

const CLIENT = 'cid-123';
const SECRET = 'shh';
const GOLDEN_PROOF = '1700000120.voQ8HSUKZ4MMvP-VyHa5zA1FiD23o22vO6YejBhCJ2c';
const ISSUER = `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${CLIENT}`;

let g: Harness;
let folder: string;
let discovery: Record<string, unknown>;
let codes: Map<string, Record<string, string>>;
let overrides: Record<string, unknown>; // claims of the next ID token
let signing: [KeyObjectLike, string];
type KeyObjectLike = typeof KEY1.priv;

const idpGet = (url: string): Promise<unknown> => {
  if (url === `${ISSUER}/.well-known/openid-configuration`) return Promise.resolve({ ...discovery });
  if (url === `${ISSUER}/jwks`) return Promise.resolve({ keys: [KEY1.jwk] });
  return Promise.reject(new Error(`unexpected ${url}`));
};

const idpPost: Post = (url, form, headers) => {
  if (url !== `${ISSUER}/token`) return Promise.reject(new Error(url));
  const basic = Buffer.from((headers['Authorization'] ?? '').replace(/^Basic /, ''), 'base64').toString();
  if (basic !== `${CLIENT}:${SECRET}`) return Promise.reject(new Error('bad client'));
  const code = form['code'] ?? '';
  const asked = codes.get(code);
  codes.delete(code);
  if (!asked || form['redirect_uri'] !== asked['redirect_uri']) return Promise.reject(new Error('bad code'));
  const challenge = createHash('sha256')
    .update(form['code_verifier'] ?? '')
    .digest('base64url');
  if (challenge !== asked['code_challenge']) return Promise.reject(new Error('PKCE verifier does not match'));
  const now = Math.trunc(Date.now() / 1000);
  const claims = {
    iss: ISSUER,
    aud: CLIENT,
    sub: 'u1',
    email: asked['email'],
    nonce: asked['nonce'],
    iat: now,
    exp: now + 300,
    ...overrides,
  };
  return Promise.resolve({ id_token: jwt(claims, signing[0], signing[1]) });
};

function writeSecret(name: string, value: string): void {
  const path = join(folder, name);
  writeFileSync(path, value);
  const t = Date.now() / 1000 + Math.random() * 100 + 5; // a new mtime, so the gate reads it again
  utimesSync(path, t, t);
}

beforeEach(async () => {
  g = new Harness();
  const data = cluster();
  data.auth.cloudflare = { ...data.auth.cloudflare, https: true, network: 'private' };
  g.write(data);
  folder = join(g.dir, 'gate-secrets');
  mkdirSync(folder);
  writeSecret('oidc-client-id', CLIENT);
  writeSecret('oidc-client-secret', SECRET);
  writeSecret('session.key', 'ab'.repeat(32));
  discovery = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorization`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`,
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
  };
  codes = new Map();
  overrides = {};
  signing = [KEY1.priv, 'k1'];
  await g.use({ oidc: signingIn(folder, { fetch: idpGet, post: idpPost, gap: 0 }) });
});

afterEach(async () => {
  await g.close();
});

function authorize(location: string, email = 'sara@example.com'): string {
  const url = new URL(location);
  expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorization`);
  const q = Object.fromEntries(url.searchParams);
  expect([q['response_type'], q['client_id'], q['code_challenge_method']]).toEqual(['code', CLIENT, 'S256']);
  expect(q['scope']).toBe('openid email profile');
  const code = `code${codes.size}`;
  codes.set(code, { ...q, email });
  return `/_agentlab/oidc/callback?code=${code}&state=${q['state'] ?? ''}`;
}

interface CallOptions {
  host?: string;
  proto?: string;
  navigate?: boolean;
}

function call(uri: string, cookies: Record<string, string> = {}, o: CallOptions = {}): Promise<Reply> {
  const navigate = o.navigate ?? true;
  const pairs = Object.entries(cookies).map(([k, v]) => `${k}=${v}`);
  return g.http('/verify', {
    'X-Forwarded-Host': o.host ?? DOMAIN,
    'X-Forwarded-Uri': uri,
    'X-Forwarded-Proto': o.proto ?? 'https',
    'Sec-Fetch-Mode': navigate ? 'navigate' : undefined,
    Accept: navigate ? 'text/html' : undefined,
    Cookie: pairs.length ? pairs.join('; ') : undefined,
  });
}

function jar(r: Reply): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of r.cookies()) {
    const eq = line.indexOf('=');
    out[line.slice(0, eq)] = line.slice(eq + 1).split(';')[0] ?? '';
  }
  return out;
}

async function signIn(start = '/somewhere?x=1', email = 'sara@example.com', host = DOMAIN): Promise<Reply> {
  const first = await call(start, {}, { host });
  expect(first.status).toBe(302);
  const callback = authorize(first.header('location'), email);
  return call(callback, jar(first), { host });
}

async function session(): Promise<string> {
  const r = await signIn();
  expect(r.status).toBe(302);
  return jar(r)[SESSION] ?? '';
}

describe('HTTPS sign-in', () => {
  test('the full sign-in', async () => {
    const r = await signIn();
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`https://${DOMAIN}/somewhere?x=1`);
    const set = r.cookies();
    const sessionCookie = set.find((c) => c.startsWith(SESSION)) ?? '';
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(sessionCookie).toContain(flag);
    expect(set.join(' ')).toContain(`${PENDING}=;`);
    const after = await call('/somewhere', { [SESSION]: jar(r)[SESSION] ?? '' }); // bare / is the hub's door
    expect(after.status).toBe(200);
    expect([after.header('x-agentlab-user'), after.header('x-agentlab-agent')]).toEqual(['sara@example.com', 'sara']);
    expect(check(keyBytes('ab'.repeat(32)), after.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(
      true,
    );
  });

  test('the proof format is pinned', () => {
    // the hub checks what the gate signs: the same literal the Python gate's tests pinned
    const key = keyBytes('ab'.repeat(32));
    const at = 1_700_000_000 * SECOND_MS;
    expect(proof(key, 'sara@example.com', '0', 'sara', at)).toBe(GOLDEN_PROOF);
    expect(check(key, GOLDEN_PROOF, 'sara@example.com', '0', 'sara', at + 120 * SECOND_MS)).toBe(true);
    const mac = GOLDEN_PROOF.split('.')[1] ?? '';
    const cases: [string, string, string, number][] = [
      [GOLDEN_PROOF, 'sara@example.com', 'sara', at + 121 * SECOND_MS], // expired
      [GOLDEN_PROOF, 'omar@example.com', 'sara', at], // someone else
      [GOLDEN_PROOF, 'sara@example.com', 'omar', at], // another agent
      [`x.${mac}`, 'sara@example.com', 'sara', at],
      ['', 'sara@example.com', 'sara', at],
    ];
    for (const [value, user, agent, now] of cases) expect(check(key, value, user, '0', agent, now)).toBe(false);
    expect(check(new Uint8Array(), GOLDEN_PROOF, 'sara@example.com', '0', 'sara', at)).toBe(false);
  });

  test('scripts get 401, not a redirect', async () => {
    expect((await call('/api/x', {}, { navigate: false })).status).toBe(401);
    const r = await call('/', {}, { navigate: false });
    expect(r.status).toBe(401);
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  test('a wrong state is refused, and so is a callback without a sign-in under way', async () => {
    const first = await call('/');
    const pending = jar(first);
    const callback = authorize(first.header('location'));
    expect((await call(callback.replace('state=', 'state=x'), pending)).status).toBe(403);
    expect((await call(callback, {})).status).toBe(403);
  });

  test('a pending sign-in belongs to its host', async () => {
    const first = await call('/', {}, { host: HUB });
    const callback = authorize(first.header('location'));
    expect((await call(callback, jar(first), { host: DOMAIN })).status).toBe(403);
  });

  test('a wrong nonce is refused', async () => {
    overrides = { nonce: 'replayed' };
    expect((await signIn()).status).toBe(403);
  });

  test('tampered, expired or foreign tokens are refused', async () => {
    const cases: [Record<string, unknown>, [KeyObjectLike, string]][] = [
      [{}, [KEY2.priv, 'k1']], // signed with another key under the known id
      [{}, [KEY2.priv, 'k2']], // a key the provider never published
      [{ exp: Math.trunc(Date.now() / 1000) - 600 }, [KEY1.priv, 'k1']],
      [{ aud: 'someone-else' }, [KEY1.priv, 'k1']],
      [{ iss: `https://${TEAM}.cloudflareaccess.com` }, [KEY1.priv, 'k1']], // the self-hosted issuer
      [{ email: undefined }, [KEY1.priv, 'k1']],
      [{ nonce: undefined }, [KEY1.priv, 'k1']],
      [{ aud: [CLIENT, 'other'], azp: 'other' }, [KEY1.priv, 'k1']], // issued to another client
    ];
    for (const [claims, key] of cases) {
      overrides = claims;
      signing = key;
      expect((await signIn()).status).toBe(403);
    }
  });

  test('a token for several audiences is accepted when it was issued to us', async () => {
    overrides = { aud: [CLIENT, 'other'], azp: CLIENT };
    expect((await signIn()).status).toBe(302);
  });

  test('forged cookies get nothing', async () => {
    const good = await session();
    const bad = good.slice(0, -6) + (good.endsWith('AAAAAA') ? 'BBBBBB' : 'AAAAAA');
    for (const value of [bad, 'x', '', Buffer.from('{"e":"sara@example.com"}').toString('base64url')]) {
      expect((await call('/', { [SESSION]: value }, { navigate: false })).status).toBe(401);
    }
    expect((await call('/', { [SESSION]: good }, { host: HUB, navigate: false })).status).toBe(401);
    const other = signingIn(folder);
    writeSecret('session.key', 'cd'.repeat(32));
    const sealed = other.sessionCookie('sara@example.com', DOMAIN).split(';')[0]?.split('=').slice(1).join('=') ?? '';
    writeSecret('session.key', 'ab'.repeat(32));
    expect((await call('/', { [SESSION]: sealed }, { navigate: false })).status).toBe(401);
  });

  test('an expired session signs in again', async () => {
    const old = signingIn(folder, { now: () => Date.now() / 1000 - 13 * 3600 });
    const value = old.sessionCookie('sara@example.com', DOMAIN).split(';')[0]?.split('=').slice(1).join('=') ?? '';
    const r = await call('/', { [SESSION]: value });
    expect(r.status).toBe(302);
    expect(r.header('location').startsWith(`${ISSUER}/authorization`)).toBe(true);
  });

  test('logout clears the session and ends Access', async () => {
    const r = await call('/_agentlab/oidc/logout', { [SESSION]: await session() });
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/logout`);
    expect(r.cookies()[0]).toContain(`${SESSION}=; Path=/; Max-Age=0`);
  });

  test('a session cookie copied before the logout stops working at the logout', async () => {
    const copied = await session();
    const other = await session();
    expect((await call('/', { [SESSION]: copied }, { navigate: false })).status).toBe(200);
    await call('/_agentlab/oidc/logout', { [SESSION]: copied });
    const again = await call('/', { [SESSION]: copied }, { navigate: false });
    expect(again.status).toBe(401);
    expect((await call('/', { [SESSION]: copied })).status).toBe(302);
    // another session of the same person is another cookie
    expect((await call('/', { [SESSION]: other }, { navigate: false })).status).toBe(200);
  });

  test('a logout with a junk or foreign cookie revokes nothing and costs nothing', async () => {
    const good = await session();
    const elsewhere = signingIn(folder);
    const foreign = elsewhere.sessionCookie('sara@example.com', HUB).split(';')[0]?.split('=').slice(1).join('=') ?? '';
    for (const value of ['', 'junk', foreign]) {
      expect((await call('/_agentlab/oidc/logout', { [SESSION]: value })).status).toBe(302);
    }
    expect((await call('/', { [SESSION]: good }, { navigate: false })).status).toBe(200);
  });

  test('no open redirect after a sign-in', async () => {
    for (const start of ['//evil.com/x', '/\\evil.com']) {
      const r = await signIn(start);
      expect(r.status).toBe(302);
      const to = r.header('location');
      expect(to.startsWith(`https://${DOMAIN}/`) && !to.includes('evil')).toBe(true);
    }
  });

  test('a provider on another site is refused', async () => {
    discovery['token_endpoint'] = 'https://evil.example.com/token';
    expect((await call('/')).status).toBe(503);
    discovery['token_endpoint'] = `${ISSUER}/token`;
    discovery['issuer'] = 'https://evil.example.com';
    g.gate.oidc.provider.forget();
    expect((await call('/')).status).toBe(503);
  });

  test("plain HTTP keeps Access's token until HTTPS is live, then redirects", async () => {
    expect((await call('/x', {}, { proto: 'http', navigate: false })).status).toBe(403);
    const headers = { 'X-Forwarded-Host': DOMAIN, 'X-Forwarded-Uri': '/x', 'X-Forwarded-Proto': 'http' };
    expect((await g.http('/verify', { ...headers, 'Cf-Access-Jwt-Assertion': token() })).status).toBe(200);
    writeFileSync(join(folder, 'https-live'), 'now');
    const r = await g.http('/verify', { ...headers, 'Cf-Access-Jwt-Assertion': token() });
    expect([r.status, r.header('location')]).toEqual([308, `https://${DOMAIN}/x`]);
  });

  test('a WebSocket over TLS (wss) is checked like https, never redirected', async () => {
    const ws = '/_agentlab/terminal/ws';
    expect((await call(ws, {}, { proto: 'wss', navigate: false })).status).toBe(401);
    const good = await session();
    const signed = await call(ws, { [SESSION]: good }, { proto: 'wss', navigate: false });
    expect(signed.status).toBe(200);
    expect(signed.header('x-agentlab-user')).toBe('sara@example.com');
    const foreign = await g.http('/verify', {
      'X-Forwarded-Host': DOMAIN,
      'X-Forwarded-Uri': ws,
      'X-Forwarded-Proto': 'wss',
      Origin: 'https://evil.example.com',
      Cookie: `${SESSION}=${good}`,
    });
    expect(foreign.status).toBe(403);
  });

  test('a plain-http WebSocket while HTTPS is live is refused, not redirected', async () => {
    writeFileSync(join(folder, 'https-live'), 'now');
    const headers = { 'X-Forwarded-Host': DOMAIN, 'X-Forwarded-Uri': '/_agentlab/terminal/ws' };
    for (const proto of ['ws', 'ws,https']) {
      const r = await g.http('/verify', { ...headers, 'X-Forwarded-Proto': proto, 'Cf-Access-Jwt-Assertion': token() });
      expect(r.status).toBe(403);
    }
  });

  test('without its client, HTTPS is refused, not opened', async () => {
    rmSync(join(folder, 'oidc-client-secret'));
    expect((await call('/')).status).toBe(403);
  });

  test('only POST offered: the client secret goes in the form', async () => {
    discovery['token_endpoint_auth_methods_supported'] = ['client_secret_post'];
    const seen: Record<string, string>[] = [];
    const post: Post = (_url, form, headers) => {
      seen.push({ ...form, auth: headers['Authorization'] ?? '' });
      return Promise.resolve({});
    };
    await g.use({ oidc: signingIn(folder, { fetch: idpGet, post, gap: 0 }) });
    const r = await signIn();
    expect(r.status).toBe(403); // no ID token in that answer
    expect(seen[0]?.['client_secret']).toBe(SECRET);
    expect(seen[0]?.['auth']).toBe('');
  });
});

describe("the sign-in's keys", () => {
  test('callbacks at the same time wait for the one key fetch instead of being refused', async () => {
    let release = (): void => undefined;
    const keysReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = 0;
    const { provider } = signingIn(folder, {
      fetch: async (url) => {
        fetched += 1;
        await keysReady;
        return { keys: url.endsWith('/jwks') ? [KEY1.jwk] : [] };
      },
    });
    const conf = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorization`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    };
    const now = Math.trunc(Date.now() / 1000);
    const idToken = jwt(
      { iss: ISSUER, aud: CLIENT, email: 'sara@example.com', nonce: 'n', iat: now, exp: now + 300 },
      KEY1.priv,
      'k1',
    );
    const both = Promise.all([
      Effect.runPromise(provider.verify(conf, CLIENT, idToken, 'n')),
      Effect.runPromise(provider.verify(conf, CLIENT, idToken, 'n')),
    ]);
    await Bun.sleep(20);
    release();
    expect(await both).toEqual(['sara@example.com', 'sara@example.com']);
    expect(fetched).toBe(1);
  });
});
