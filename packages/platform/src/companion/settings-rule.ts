// What a settings.json value may hold (Field's types), entry by entry, and the file's one format: the companion reads
// settings with it (keeping the good entries), the hub writes them (refusing the value if anything was refused) and so
// does the host for an agent's request (naming what it refused).
import { isPersonId } from '@agentlab/core/chat-apps';
import { PLACE_DMS } from '@agentlab/core/vacation-rules';
import { pyDumps } from '../utils/json.ts';
import type { Field } from './tables.ts';

export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface GithubPair {
  github: string;
  slack: string; // any app's person id (the key's first name)
}

// What normalise reads of a field: a settings-schema.json entry as written, so any part may be missing (no type: text).
export type FieldRule = Partial<Pick<Field, 'default' | 'options'>> & { type?: string };

// An id as text: a whole number reads as its digits (Telegram ids saved as JSON numbers), anything else but text as ''.
function idOf(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return typeof value === 'string' ? value : '';
}

function textOf(pair: unknown, key: string): string {
  const value =
    typeof pair === 'object' && pair !== null && !Array.isArray(pair)
      ? (pair as Record<string, unknown>)[key]
      : undefined;
  return idOf(value).trim();
}

// Python's repr of a refused entry, cut to 60 characters, as the reasons always read.
function shown(value: unknown): string {
  const unwritable = value === undefined || typeof value === 'function' || typeof value === 'symbol'; // no JSON for these
  const text = typeof value === 'string' ? `'${value}'` : unwritable ? 'None' : JSON.stringify(value);
  return text.slice(0, 60);
}

// [the value as its field's type keeps it, why each part of it was refused]. A choice that is not an option reads as the
// field's default; people and links keep their good entries (a value that is no list: none); bool is any value as a
// bool; text (or no type) is taken as it is. `app` names the chat app in the reasons.
export function normalise(field: FieldRule, value: unknown, app = 'Slack'): [unknown, string[]] {
  switch (field.type) {
    case 'choice':
      if ((field.options ?? []).some((o) => o.value === value)) return [value, []];
      return [field.default, ['Not one of the options.']];
    case 'bool':
      return [truthy(value), []];
    case 'people': {
      if (!Array.isArray(value)) return [[], ['Expected a list of people.']];
      const people = value.map(idOf).filter((p) => isPersonId(p));
      const refused = value.filter((u) => !people.includes(idOf(u))).map((u) => `Not a ${app} person: ${shown(u)}`);
      return [people, refused];
    }
    case 'places': {
      // where vacation mode answers: 'dms' or a channel's id, each once
      if (!Array.isArray(value)) return [[], ['Expected a list of places.']];
      const places = [...new Set(value.map(idOf).filter((p) => p === PLACE_DMS || /^[CG][A-Z0-9_]+$/.test(p)))];
      const refused = value.filter((p) => !places.includes(idOf(p))).map((p) => `Not a place: ${shown(p)}`);
      return [places, refused];
    }
    case 'links': {
      if (!Array.isArray(value)) return [[], [`Expected a list of GitHub and ${app} pairs.`]];
      const pairs: GithubPair[] = [];
      const refused: string[] = [];
      for (const pair of value) {
        const login = textOf(pair, 'github');
        const person = textOf(pair, 'slack');
        if (GITHUB_LOGIN.test(login) && isPersonId(person)) pairs.push({ github: login, slack: person });
        else refused.push(`Each pair needs a GitHub username and a ${app} person.`);
      }
      return [pairs, refused];
    }
    case undefined:
    default: // text, or a type this rule does not know (a schema written by hand): taken as it is
      return [value, []];
  }
}

// Python's bool(): empty text, 0, empty lists and objects, null are false.
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

// settings.json's text: whoever writes it, the same bytes for the same values (one-space indent, a trailing newline,
// everything past ASCII's printable characters escaped, as Python's json.dumps did).
export function dumps(settings: Record<string, unknown>): string {
  return `${pyDumps(settings, { indent: 1 })}\n`;
}
