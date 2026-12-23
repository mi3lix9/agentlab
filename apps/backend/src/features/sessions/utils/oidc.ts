// What the private HTTPS sign-in is made of: names, cookie lifetimes, the shapes it reads and the requests it makes.
import { createHash, randomBytes } from 'node:crypto';
import { urlQuote } from '@agentlab/platform/utils/quote';
import { z } from 'zod';

export const CALLBACK = '/_agentlab/oidc/callback';
export const LOGOUT = '/_agentlab/oidc/logout';
export const SESSION = '__Host-agentlab_session'; // __Host-: Secure, Path=/, this host only
export const PENDING = '__Host-agentlab_oidc';
export const SESSION_TTL = 12 * 3600;
export const PENDING_TTL = 600;
export const SESSION_LABEL = 'agentlab session v1';
export const PENDING_LABEL = 'agentlab pending v1';
export const MAX_AGE = 3600; // s the discovery document and the keys are kept

export const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});
export type Discovery = z.infer<typeof Discovery>;

export const TokenAnswer = z.object({ id_token: z.string().min(1) });
export const Jwks = z.object({ keys: z.array(z.unknown()) });
export const SessionData = z.object({ e: z.string(), h: z.string(), x: z.number().int() });
export type SessionData = z.infer<typeof SessionData>;
export const PendingData = z.object({ s: z.string(), n: z.string(), v: z.string(), r: z.string(), h: z.string() });
export type PendingData = z.infer<typeof PendingData>;

export interface Started {
  location: string; // the provider's authorization URL
  cookie: string; // Set-Cookie for the pending sign-in
}

export function monotonic(): number {
  return performance.now() / 1000;
}

// Epoch seconds, the unit of a Fernet token's time, a JWT's claims and the session cookie's `x`: kept so every signed-in
// session stays valid.
export function nowSeconds(): number {
  return Date.now() / 1000;
}

export function token(): string {
  return randomBytes(32).toString('base64url'); // Python's secrets.token_urlsafe(32)
}

export function issuerOf(team: string, clientId: string): string {
  return `https://${team}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${clientId}`;
}

export function cleared(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export function cookieOf(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

// The authorization URL for a sign-in under way.
export function authorizeUrl(conf: Discovery, clientId: string, host: string, pending: PendingData): string {
  const challenge = createHash('sha256').update(pending.v).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: `https://${host}${CALLBACK}`,
    scope: 'openid email profile',
    state: pending.s,
    nonce: pending.n,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${conf.authorization_endpoint}?${query.toString()}`;
}

// The token request for a code (the client secret by HTTP Basic unless only POST is offered).
export function tokenRequest(
  conf: Discovery,
  clientId: string,
  clientSecret: string,
  code: string,
  verifier: string,
  redirectUri: string,
): { form: Record<string, string>; headers: Record<string, string> } {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
  };
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const methods = conf.token_endpoint_auth_methods_supported?.length
    ? conf.token_endpoint_auth_methods_supported
    : ['client_secret_basic'];
  if (methods.includes('client_secret_basic')) {
    headers['Authorization'] =
      `Basic ${Buffer.from(`${urlQuote(clientId, '')}:${urlQuote(clientSecret, '')}`).toString('base64')}`;
  } else {
    form['client_secret'] = clientSecret;
  }
  return { form, headers };
}
