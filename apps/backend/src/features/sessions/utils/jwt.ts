// RS256 only, for Cloudflare Access tokens and the sign-in's ID tokens: `none` or HS* would let anyone forge one.
import { createPublicKey, type KeyObject } from 'node:crypto';
import { emailKey } from '@agentlab/core/person-rules';
import { Effect } from 'effect';
import { decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';
import { TokenError } from '@/features/sessions/errors.ts';

export const LEEWAY = 30; // s of clock skew allowed on exp, nbf and iat

// A JWKS answer's RSA keys by kid; anything else in it is skipped.
export function rsaKeys(
  found: unknown,
  skipped: (kid: string, why: string) => void = () => undefined,
): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  if (!Array.isArray(found)) return keys;
  for (const k of found as unknown[]) {
    if (typeof k !== 'object' || k === null) continue;
    const jwk = k as Record<string, unknown>;
    if (jwk['kty'] !== 'RSA' || typeof jwk['kid'] !== 'string' || !jwk['kid']) continue;
    try {
      keys.set(jwk['kid'], createPublicKey({ key: jwk, format: 'jwk' }));
    } catch (error) {
      skipped(jwk['kid'], String(error));
    }
  }
  return keys;
}

// The token's kid, after refusing every algorithm but RS256.
export function rs256Kid(token: string): string | undefined {
  let alg: unknown;
  let kid: unknown;
  try {
    ({ alg, kid } = decodeProtectedHeader(token));
  } catch {
    throw new TokenError({ why: 'malformed token' });
  }
  if (alg !== 'RS256') throw new TokenError({ why: 'wrong algorithm' });
  return typeof kid === 'string' ? kid : undefined;
}

export interface Expect {
  audience: string;
  issuer: string;
  required: string[]; // claims that must be present
}

const CLAIMS: Record<string, string> = {
  aud: 'wrong audience',
  iss: 'wrong issuer',
  nbf: 'not valid yet',
  exp: 'expired',
};

// What the log says about a token jose refused: its bad signature, expiry or claim by name, else jose's own code.
function whyInvalid(error: unknown): string {
  if (!(error instanceof Error) || !('code' in error)) return 'invalid token';
  if (error.code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') return 'bad signature';
  if (error.code === 'ERR_JWT_EXPIRED') return 'expired';
  if (error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && 'claim' in error) {
    return CLAIMS[String(error.claim)] ?? `invalid ${String(error.claim)} claim`;
  }
  return String(error.code);
}

export async function claims(token: string, key: KeyObject, expect: Expect): Promise<JWTPayload> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ['RS256'],
      audience: expect.audience,
      issuer: expect.issuer,
      clockTolerance: LEEWAY,
      requiredClaims: expect.required,
    }));
  } catch (error) {
    throw new TokenError({ why: whyInvalid(error) });
  }
  if (typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + LEEWAY)
    throw new TokenError({ why: 'issued in the future' });
  return payload;
}

// The lowercased email claim, or TokenError (an Access service token has none).
export function emailClaim(payload: JWTPayload, why = 'no email in token'): string {
  const email = payload['email'];
  if (typeof email !== 'string' || !email.includes('@')) throw new TokenError({ why });
  return emailKey(email);
}

// A synchronous check as an Effect: its TokenError is the failure, any other error a defect.
function checked<A>(run: () => A): Effect.Effect<A, TokenError> {
  return Effect.try({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) => (error instanceof TokenError ? Effect.fail(error) : Effect.die(error))),
  );
}

export function kidOf(token: string): Effect.Effect<string | undefined, TokenError> {
  return checked(() => rs256Kid(token));
}

export function emailIn(payload: JWTPayload, why?: string): Effect.Effect<string, TokenError> {
  return checked(() => emailClaim(payload, why));
}
