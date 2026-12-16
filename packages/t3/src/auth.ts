// Pairing with T3 and signing in to it: a one-time pairing link (`t3 auth pairing create`), the devices such links
// paired and revoking one, and the browser sign-in "Open T3" does with a one-time credential. Each is an Effect with
// typed failures and one evlog wide event (`t3.<action>`). A token or credential is never part of an event.
import { Effect } from 'effect';
import { z } from 'zod';
import { ran, type Cli } from './cli.ts';
import { failure, NoDevice, T3Refused, type T3Unreachable } from './errors.ts';
import { op } from './op.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import type { Json } from './runtime.ts';

export const DEVICE_SUBJECT = 'one-time-token'; // T3's subject for sessions from redeemed pairing links

export interface PairingAsk {
  ttl: string; // e.g. 5m
  label: string;
  baseUrl: string; // where the pairing device opens T3: the link is <baseUrl>/pair#token=<token>
}

export interface PairingLink {
  url: string;
  token: string; // the one-time credential
  expires: string;
  id: string;
}

export interface Device {
  id: string; // its T3 session
  label: string;
  ip: string;
  userAgent: string;
  created: string;
  lastSeen: string;
  expires: string;
  connected: boolean;
  app: '' | 'phone' | 'desktop'; // the T3 app it is; '' for a browser
}

// The JSON object a command printed, past anything before it.
function printed(out: string): Json {
  const from = out.indexOf('{');
  if (from < 0) return {};
  try {
    const parsed: unknown = JSON.parse(out.slice(from, out.lastIndexOf('}') + 1));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const PAIR_LABEL = 'T3 could not make a pairing link';

export function pair(c: Cli, ask: PairingAsk): Effect.Effect<PairingLink, T3Unreachable | T3Refused> {
  const args = ['auth', 'pairing', 'create', '--json', '--ttl', ask.ttl, '--label', ask.label];
  return op(
    'pair',
    { label: ask.label, ttl: ask.ttl },
    Effect.flatMap(ran(c, PAIR_LABEL, [...args, '--base-url', ask.baseUrl], 30_000), (out) => {
      const made = printed(out);
      const token = str(made['token']) || str(made['credential']);
      if (!token) return Effect.fail(T3Refused.of(`${PAIR_LABEL}: ${out.slice(-200)}`));
      return Effect.succeed({
        url: str(made['pairUrl']) || str(made['url']) || `${ask.baseUrl}/pair#token=${token}`,
        token,
        expires: str(made['expiresAt']),
        id: str(made['id']),
      });
    }),
  );
}

// The T3 apps hold a bearer token; a browser holds T3's session cookie.
function appOf(method: string, deviceType: string): Device['app'] {
  if (!method || method === 'browser-session-cookie') return '';
  return deviceType === 'desktop' ? 'desktop' : deviceType === 'mobile' || deviceType === 'tablet' ? 'phone' : '';
}

function deviceOf(s: Json): Device {
  const client = isRecord(s['client']) ? s['client'] : {};
  return {
    id: str(s['sessionId']),
    label: str(client['label']),
    ip: str(client['ipAddress']),
    userAgent: str(client['userAgent']),
    created: str(s['issuedAt']) || str(s['createdAt']),
    lastSeen: str(s['lastConnectedAt']) || str(s['lastSeenAt']),
    expires: str(s['expiresAt']),
    connected: Boolean(s['connected']),
    app: appOf(str(s['method']), str(client['deviceType'])),
  };
}

function listed(c: Cli): Effect.Effect<Device[], T3Unreachable | T3Refused> {
  const label = 'list its sessions';
  return Effect.flatMap(ran(c, label, ['auth', 'session', 'list', '--json'], 20_000), (out) => {
    let sessions: unknown;
    try {
      sessions = JSON.parse(out);
    } catch {
      return Effect.fail(T3Refused.of(`${label}: not JSON: ${out.slice(-200)}`));
    }
    if (!Array.isArray(sessions)) return Effect.fail(T3Refused.of(`${label}: not a list`));
    const paired = sessions.filter((s): s is Json => isRecord(s) && s['subject'] === DEVICE_SUBJECT);
    return Effect.succeed(paired.map(deviceOf).sort((a, b) => b.created.localeCompare(a.created)));
  });
}

// The devices pairing links paired, newest first; never T3's other sessions (its own tokens, the MCP clients').
export function devices(c: Cli): Effect.Effect<Device[], T3Unreachable | T3Refused> {
  return op('devices', {}, listed(c));
}

// Unpairs a device; only a paired device is ever revoked.
export function revoke(c: Cli, device: string): Effect.Effect<void, T3Unreachable | T3Refused | NoDevice> {
  return op(
    'revoke',
    { device },
    Effect.gen(function* revoke() {
      if (!(yield* listed(c)).some((d) => d.id === device))
        return yield* Effect.fail(NoDevice.of(`no paired device ${device}`));
      yield* ran(c, 'T3 refused', ['auth', 'session', 'revoke', device], 20_000);
    }),
  );
}

// A browser's sign-in to T3's web app, done the way T3's own pairing page does it: T3 keeps a browser's session in an
// HttpOnly cookie on its origin, answers whether that cookie is signed in, and trades a one-time pairing credential for
// a new one. Whoever serves a page on T3's host (the gate on the cluster domain, the hub beside a published T3 port:
// cookies ignore ports) checks the browser's cookie and, when it isn't signed in, pairs it on the way, so the
// credential never reaches the browser.

export const T3_PORT = 3773; // T3 inside an agent
export const SIGN_IN_TIMEOUT_MS = 3_000;
const SESSION_COOKIE = /^t3_session_[\w-]+$/; // t3_session_<port>_<server>: one per T3, so several agents' never mix

const Session = z.object({ authenticated: z.boolean() });

export interface Browser {
  cookie: string; // its Cookie header
  userAgent: string;
  ip: string; // T3 lists the device with it
}

export interface Io {
  fetch?: typeof fetch; // tests: a fake T3
  timeoutMs?: number;
}

function named(cookie: string): boolean {
  return SESSION_COOKIE.test(cookie.slice(0, cookie.indexOf('=')).trim());
}

// The browser's T3 session cookies alone, as a Cookie header ('' when it has none).
export function sessionCookies(header: string): string {
  return header
    .split(';')
    .map((c) => c.trim())
    .filter(named)
    .join('; ');
}

function asked<A>(label: string, work: () => Promise<A>): Effect.Effect<A, T3Unreachable | T3Refused> {
  return Effect.tryPromise({ try: work, catch: (e) => failure(label, e) });
}

// Whether T3 at `base` takes this browser's session cookie.
function signedIn(base: string, cookie: string, io: Io): Effect.Effect<boolean, T3Unreachable | T3Refused> {
  const only = sessionCookies(cookie);
  if (!only) return Effect.succeed(false);
  return Effect.flatMap(
    asked('read the session', () =>
      (io.fetch ?? fetch)(`${base}/api/auth/session`, {
        headers: { cookie: only },
        signal: AbortSignal.timeout(io.timeoutMs ?? SIGN_IN_TIMEOUT_MS),
      }),
    ),
    (r) =>
      r.ok
        ? asked('read the session', async () => Session.parse(await r.json()).authenticated)
        : Effect.fail(T3Refused.of(`read the session: T3 answered ${r.status}`)),
  );
}

// The session cookie T3 answers a redeemed one-time credential with, as Set-Cookie values.
function redeem(
  base: string,
  credential: string,
  browser: Browser,
  io: Io,
): Effect.Effect<string[], T3Unreachable | T3Refused> {
  return Effect.flatMap(
    asked('redeem the credential', () =>
      (io.fetch ?? fetch)(`${base}/api/auth/browser-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': browser.userAgent, 'x-forwarded-for': browser.ip },
        body: JSON.stringify({ credential }),
        signal: AbortSignal.timeout(io.timeoutMs ?? SIGN_IN_TIMEOUT_MS),
      }),
    ),
    (r) => {
      if (!r.ok) return Effect.fail(T3Refused.of(`T3 refused the pairing (${r.status})`));
      const cookies = r.headers.getSetCookie().filter(named);
      return cookies.length ? Effect.succeed(cookies) : Effect.fail(T3Refused.of('T3 paired without a session cookie'));
    },
  );
}

// [] when the browser is signed in to T3 at `base` already, else the Set-Cookie of a session paired now with a
// credential from `mint` (a one-time pairing credential, made for this one browser).
export function signIn(
  base: string,
  browser: Browser,
  mint: () => Promise<string>,
  io: Io = {},
): Effect.Effect<string[], T3Unreachable | T3Refused> {
  return op(
    'sign-in',
    {},
    Effect.gen(function* signIn() {
      if (yield* signedIn(base, browser.cookie, io)) return [];
      const credential = yield* asked('mint a credential', mint);
      return yield* redeem(base, credential, browser, io);
    }),
  );
}
