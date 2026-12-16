// The people and agent names setup reads: emails with a count, names of agents.
import { isAddress } from '@agentlab/platform/utils/address';
import { agentIdFromEmail } from '@agentlab/core/name-rules';
import { EMAIL, ID, RESERVED } from '@agentlab/core/names';
import { emailKey } from '@agentlab/core/person-rules';
import { Failed } from '@/core/errors.ts';

const repr = (s: string): string => `'${s}'`;

// 'sara@example.com=2, omar@example.com' -> [['sara@example.com', 2], ['omar@example.com', 1]].
export const parsePeople = (text: string): [string, number][] => {
  const out: [string, number][] = [];
  for (const part of text.trim().split(/[,\s]+/)) {
    if (!part) continue;
    const at = part.indexOf('=');
    const [email, n] = at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)];
    if (!EMAIL.test(email)) throw new Failed(`${repr(email)} is not an email address`);
    if (n && !/^\d+$/.test(n)) throw new Failed(`${repr(part)}: the number of agents must be a whole number`);
    out.push([emailKey(email), Number(n || 1)]);
  }
  return out;
};

export const agentIds = (people: [string, number][], given?: string[]): [string, string][] => {
  const first = people[0];
  if (given?.length && first) return given.map((n): [string, string] => [first[0], n]);
  const out: [string, string][] = [];
  const used = new Set<string>();
  for (const [email, count] of people) {
    const base = agentIdFromEmail(email);
    for (let i = 0; i < count; i++) {
      let id = i === 0 ? base : `${base}-${i + 1}`;
      while (used.has(id) || RESERVED.has(id)) id += '-x';
      used.add(id);
      out.push([email, id]);
    }
  }
  return out;
};

export const split = (v: string | string[] | null | undefined): string[] => {
  if (Array.isArray(v)) return v;
  return String(v ?? '')
    .split(/[,\s]+/)
    .filter((x) => x && x !== '-');
};

export const checkEmail = (v: string): void => {
  if (!EMAIL.test(v)) throw new Failed(`${repr(v)} is not an email address`);
};

export const checkAddress = (v: string): void => {
  if (!isAddress(v)) throw new Failed(`${repr(v)} is not an IP address`);
};

export const checkNames = (v: string): void => {
  for (const n of split(v)) {
    if (!ID.test(n) || RESERVED.has(n)) throw new Failed(`${repr(n)}: use lowercase letters, digits and dashes`);
  }
};

// The refusal a check gives a value (a Failed it throws), undefined when it accepts; any other error is a bug.
export const refusal = (check: (v: string) => unknown, value: string): Failed | undefined => {
  try {
    check(value);
    return undefined;
  } catch (error) {
    if (error instanceof Failed) return error;
    throw error;
  }
};
