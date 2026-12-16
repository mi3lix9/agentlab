// X-Agentlab-Proof '<expiry>.<HMAC>': the gate signs who it let in, the hub checks it. One implementation for both.
import { createHmac } from 'node:crypto';
import { MINUTE_MS, SECOND_MS } from '../utils/time.ts';
import { sameKey } from './keys.ts';

export const TTL_MS = 2 * MINUTE_MS; // a proof stays valid this long
const LABEL = 'agentlab proof v1';
const HEX = /^(?:\s*[0-9a-fA-F]{2})*\s*$/;

// A separate key per use, so a cookie key can never verify a proof or the reverse.
export function derive(key: Uint8Array, label: string): Buffer {
  return createHmac('sha256', key).update(label).digest();
}

// session.key's text as a key: hex, else its own bytes; '' is no key.
export function keyBytes(text: string): Uint8Array {
  const trimmed = text.trim();
  if (HEX.test(trimmed)) return Buffer.from(trimmed.replace(/\s/g, ''), 'hex');
  return Buffer.from(trimmed, 'utf8');
}

function mac(key: Uint8Array, user: string, admin: string, agent: string, exp: string): string {
  return createHmac('sha256', derive(key, LABEL)).update(`${user}\n${admin}\n${agent}\n${exp}`).digest('base64url');
}

// The proof for the gate's answer (X-Agentlab-User, -Admin, -Agent), valid for TTL_MS. Its expiry is written in epoch
// seconds, as it always was.
export function proof(key: Uint8Array, user: string, admin: string, agent: string, now = Date.now()): string {
  const exp = String(Math.trunc((now + TTL_MS) / SECOND_MS));
  return `${exp}.${mac(key, user, admin, agent, exp)}`;
}

// Whether `value` is an unexpired proof under `key` for exactly this answer.
export function check(
  key: Uint8Array,
  value: string,
  user: string,
  admin: string,
  agent: string,
  now = Date.now(),
): boolean {
  const dot = value.indexOf('.');
  const exp = dot < 0 ? value : value.slice(0, dot);
  const given = dot < 0 ? '' : value.slice(dot + 1);
  if (key.length === 0 || !/^\d+$/.test(exp) || Number(exp) * SECOND_MS < now) return false;
  return sameKey(given, mac(key, user, admin, agent, exp));
}
