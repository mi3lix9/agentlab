import type { TraceLine } from '@agentlab/core/hub-companions';
import { duration, timeOfDay, dayLabel } from '@/shared/utils/format';

export type TraceGlyph = 'check' | 'clock' | 'up' | 'alert' | 'info' | 'close';
export type TraceTone = 'ok' | 'warn' | 'bad' | 'info';

/** One step of a review's trace as a row says it. */
export interface TraceRow {
  title: string;
  detail: string;
  when: string;
  icon: TraceGlyph;
  tone: TraceTone | undefined;
  /** the case of another review of the PR this step leads to */
  to: string | undefined;
  /** where the step can be looked at (the posted review, a chat message) */
  link: string;
}

// The actors that are the machinery: a step they did says what it did, not who.
const MACHINE = new Set(['', 'system', 'job', 'docket', 'review guard']);
const SAID: Readonly<Record<string, string>> = { owner: 'You', github: 'GitHub', agent: 'Agent', lead: 'Agent' };

// The steps whose title already names who did it.
const NAMED = new Set(['requested', 'joined']);

/** Who did a step, when that is worth saying: a person, the agent or GitHub; '' for the machinery. */
export function actorLabel(l: Pick<TraceLine, 'actor' | 'step'>): string {
  if (NAMED.has(l.step)) return '';
  if (l.step === 'climbed') return 'Agent';
  if (MACHINE.has(l.actor)) return '';
  return SAID[l.actor] ?? l.actor;
}

const FAILED = new Set(['failed', 'publish_failed', 'guard_refused']);

/** The glyph and tone of a step: what kind of thing it was, not just that it is in the list. */
export function traceGlyph(l: TraceLine): [TraceGlyph, TraceTone | undefined] {
  if (!l.recorded) return ['info', undefined];
  if (!l.ok || FAILED.has(l.step)) return ['alert', 'bad'];
  switch (l.step) {
    case 'waiting':
      return ['clock', 'warn'];
    case 'climbed':
      return ['up', 'info'];
    case 'stopped':
      return ['close', undefined];
    case 'sized':
    case 'joined':
    case 'status':
    case 'told':
    case 'resumed':
    case 'chat':
    case 'handed_back':
    case 'earlier':
    case 'later':
      return ['info', undefined];
    case 'done':
      return ['check', l.title === 'Approved' ? 'ok' : 'warn'];
    case 'posted':
      return ['check', 'ok'];
    default:
      return ['check', undefined];
  }
}

// How long a wait lasted, from the step that came after it; none yet: it still holds.
function held(lines: readonly TraceLine[], i: number): string {
  const from = lines[i]?.at;
  const next = lines.slice(i + 1).find((l) => l.at !== null && l.recorded);
  if (from === null || from === undefined) return '';
  return next?.at ? `held ${duration(next.at - from)}` : 'still waiting';
}

const whenOf = (at: number | null): string =>
  at === null ? '' : `${dayLabel(at) === 'Today' ? '' : `${dayLabel(at)} `}${timeOfDay(at)}`;

/** A review's steps as rows: a wait's title says what it waits for and its subtitle how long it held. */
export function traceRows(lines: readonly TraceLine[], base: string): TraceRow[] {
  return lines.map((l, i) => {
    const [icon, tone] = traceGlyph(l);
    const who = actorLabel(l);
    const rest = !l.recorded ? 'Not recorded' : l.step === 'waiting' && !l.outcome ? held(lines, i) : l.outcome;
    const open = l.to ? `${base}/${encodeURIComponent(l.to)}` : '';
    return {
      title: l.title,
      detail: l.recorded ? [who, rest].filter(Boolean).join(' · ') : rest,
      when: whenOf(l.at),
      icon,
      tone,
      to: open || undefined,
      link: l.link,
    };
  });
}

// The steps that say the review is being worked on.
const BUSY = new Set(['started', 'reopened', 'answered', 'handed', 'publishing', 'posted']);

/** Who asked for the review, from the step that recorded the ask; '' when it was you or nothing says. */
export function askerOf(lines: readonly TraceLine[]): string {
  const name = lines.find((l) => l.recorded && l.step === 'requested')?.title.replace(/ asked for a review$/, '');
  return !name || name === 'You' ? '' : name;
}

/** The review's phase in words and tone, from the last step that moved it (undefined: nothing recorded says). */
export function reviewStanding(lines: readonly TraceLine[]): [string, TraceTone | 'idle'] | undefined {
  let stand: [string, TraceTone | 'idle'] | undefined;
  let begun = false;
  for (const l of lines) {
    if (!l.recorded) continue;
    if (l.step === 'gated' && !l.ok) stand = ['Refused', 'bad'];
    else if (l.step === 'requested' || l.step === 'gated') stand = ['Queued', 'info'];
    else if (l.step === 'waited') stand = [begun ? 'Reviewing' : 'Queued', 'info'];
    else if (l.step === 'waiting') stand = [l.title, 'warn'];
    else if (l.step === 'asked_owner') stand = ['Waiting for you', 'warn'];
    else if (l.step === 'done') stand = [l.title, l.title === 'Approved' ? 'ok' : 'warn'];
    else if (l.step === 'failed' || l.step === 'publish_failed') stand = ['Failed', 'bad'];
    else if (l.step === 'stopped') stand = ['Stopped', 'idle'];
    else if (BUSY.has(l.step)) {
      begun = true;
      stand = ['Reviewing', 'info'];
    }
  }
  return stand;
}
