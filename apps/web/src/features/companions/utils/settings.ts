import type { Channel, Companion, SettingField, SettingGroup } from '@agentlab/core/hub-companions';
import { whoByChannel } from './who';

// A companion's published settings: which show for the values set, how each reads in a few words, and who in the
// chat app a GitHub author probably is.

export const savedValues = (d: Companion) => Object.fromEntries((d.settings ?? []).map((f) => [f.key, f.value]));

// a choice, switch or number as `when` names it ('true', 'team')
export const asText = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'boolean' || typeof v === 'number' ? String(v) : '';

/** The fields shown for these values: a field's `when` names the values other settings must have. The Reviews switch
 * and vacation mode have their own places on the companion's page, saved at once. */
export const visible = (d: Companion, values: Record<string, unknown>) =>
  (d.settings ?? []).filter(
    (f) =>
      f.key !== 'reviews' &&
      f.group !== 'vacation' &&
      Object.entries(f.when ?? {}).every(([k, ok]) => ok.includes(asText(values[k]))),
  );

export const inGroup = (fields: SettingField[], group: SettingGroup) =>
  fields.filter((f) => (f.group ?? 'advanced') === group);

/** "Who can use it", one group per chat app. */
export const whoGroups = (d: Companion, values: Record<string, unknown>) =>
  whoByChannel(
    inGroup(visible(d, values), 'who'),
    d.apps.map((a) => a.id),
  );

/** The Reviews switch, which a companion older than it doesn't publish. */
export const reviewsField = (d: Companion) => d.settings?.find((f) => f.key === 'reviews');

export const reviewsOff = (d: Companion) => reviewsField(d)?.value === false;

export const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The channel a setting names that the companion is not in yet: the owner has to invite it there. */
export const notIn = (fields: SettingField[], channels: Channel[]) =>
  fields
    .filter((f) => f.source === 'channels' && typeof f.value === 'string' && f.value)
    .flatMap((f) => channels.filter((c) => c.id === f.value && !c.member))[0];

/** A setting's current value in a few words, for its row ('' when there is nothing to say, or only a path). */
export function summaryOf(f: SettingField, channels: Channel[]): string {
  const v = f.value;
  if (f.type === 'choice') {
    const label = f.options?.find((o) => o.value === String(v))?.label ?? String(v);
    return f.key === 'review_slots' ? `${label} at a time` : label;
  }
  if (f.type === 'bool') return v ? f.label : '';
  if (f.type === 'people') {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? `you + ${n} ${n === 1 ? 'person' : 'people'}` : 'only you';
  }
  if (f.type === 'links') {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? `${n} paired` : '';
  }
  const s = typeof v === 'string' ? v : '';
  if (!s || /^[~/]/.test(s)) return '';
  if (f.source === 'channels')
    return `${f.label.replace(/ channel$/i, '')}: #${channels.find((c) => c.id === s)?.name ?? s}`;
  return f.key === 'github_user' ? `you are ${s}` : s;
}

/** Several settings in a line: "Restricted · you + 2 people". */
export const summary = (fields: SettingField[], channels: Channel[]) =>
  fields
    .map((f) => summaryOf(f, channels))
    .filter(Boolean)
    .join(' · ');

const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The chat app person (Slack or Telegram) whose name best matches a GitHub login, or '' when nothing is close. */
export function guessSlack(login: string, people: { value: string; label: string }[]): string {
  const l = norm(login);
  if (l.length < 3) return '';
  let best = '';
  let bestScore = 0;
  for (const p of people) {
    const name = norm(p.label);
    const first = norm(p.label.split(/\s+/)[0] ?? '');
    const score =
      name === l
        ? 4
        : name.includes(l) || (name.length >= 4 && l.includes(name))
          ? 3
          : first.length >= 4 && l.startsWith(first)
            ? 2
            : 0;
    if (score > bestScore) {
      best = p.value;
      bestScore = score;
    }
  }
  return best;
}

/** A GitHub person linked to their chat app account (Slack or Telegram); the key predates Telegram. */
export interface Link {
  github: string;
  slack: string;
}

export interface Author {
  login: string;
  avatar: string;
  prs: number;
}

/** Who opened the pull requests the companion sees, most pull requests first. */
export function authorsOf(d: Companion): Author[] {
  const by = new Map<string, Author>();
  for (const p of d.pulls?.items ?? []) {
    const a = by.get(p.author) ?? { login: p.author, avatar: p.avatar, prs: 0 };
    a.prs += 1;
    by.set(p.author, a);
  }
  return [...by.values()].filter((a) => a.login !== d.pulls?.me).toSorted((a, b) => b.prs - a.prs);
}
