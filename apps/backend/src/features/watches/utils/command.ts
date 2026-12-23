// The `watch` command: the owner's PR watches from T3, through the Accounts app on loopback with the agent's Accounts
// key (the same owner routes the hub uses). A watch started here tells the owner in their own chat. Allowing a watch's plan (the
// connectors its checks read, a release call that isn't read-only), a merge or an undo is the owner's, signed by the hub
// or their chat app, so never from here.
import { CallError, type Client } from '@agentlab/core';
import { watchOver, type ActInput, type watchOwner, type Verdict, type WatchView } from '@agentlab/core/watch';
import { prRef } from '@agentlab/core/pull-rules';
import { errorText, minutesAgo } from '@agentlab/core/text-rules';

export type WatchCalls = Pick<Client<typeof watchOwner>, 'list' | 'start' | 'startMany' | 'act'>;

export const USAGE = `watch <PR link or owner/repo#N> [hours]    watch a PR to production, then check it there (default 4 h)
watch <PR> <PR> ... [hours]               several PRs at once: one Allow, one shared check
watch list                                show the watches and what each is doing
watch stop|check|retry <watch>            stop it, check now, retry after an error
watch extend <watch> <hours>              watch longer (no limit; it also waits out a usage limit)
watch answer <watch> <how you check production>
<watch> is a watch's id, its PR link, or owner/repo#N.`;

export function hoursOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  const m = /^(\d{1,2}(?:\.\d)?)\s*h?$/i.exec(word);
  if (!m) throw new Error(`not a number of hours: ${word}`);
  return Number(m[1]);
}

const VERDICT: Record<Verdict, string> = { verified: 'verified', partly: 'partly verified', failed: 'didn’t work' };

const ago = (at: number, now: number) => minutesAgo(now - at);

export function line(w: WatchView, now: number): string {
  const need = w.need ? ` (${w.need.kind.replace('_', ' ')}${w.need.server ? `: ${w.need.server}` : ''})` : '';
  const when =
    w.state === 'watching' ? `, released ${ago(w.releasedAt, now)}, until ${new Date(w.endsAt).toISOString()}` : '';
  const verdict = w.verdict ? `, ${VERDICT[w.verdict]}` : '';
  const claims = w.claims.map(
    (c) => `\n    ${c.text}: ${c.state.replace('_', ' ')}${c.detail ? ` (${c.detail})` : ''}`,
  );
  const c = w.checks;
  const checks = c.count || c.missed ? `\n    ${checksLine(w, now)}` : '';
  return `${w.id}  ${w.repo}#${w.number}  ${w.state.replace('_', ' ')}${need}${when}${verdict}  ${w.title}${claims.join('')}${checks}`;
}

// How its scheduled checks went: how many, on which model, the last one, and any missed.
function checksLine(w: WatchView, now: number): string {
  const c = w.checks;
  const on = c.model ? ` on ${c.model}` : '';
  const last = c.last ? `, last ${ago(c.last, now)}` : '';
  const missed = c.missed ? `, ${c.missed} missed${c.note ? ` (${c.note})` : ''}` : '';
  return `checks: ${c.count}${on}${last}${missed}`;
}

// The watch a word names: its id, its PR link or owner/repo#N (a running one first).
export function pick(watches: WatchView[], word: string): WatchView {
  const ref = prRef(word);
  const found = watches.filter((w) => w.id === word || (ref && w.repo === ref.repo && w.number === ref.number));
  const live = found.find((w) => !watchOver(w.state)) ?? found[0];
  if (!live) throw new Error(`no watch ${word} (watch list shows them)`);
  return live;
}

export const BY = 'the owner in T3';

// What went wrong, in words for the person at the terminal.
export function failure(error: unknown): string {
  if (error instanceof CallError && error.status === 0)
    return `the Accounts app does not answer (${error.message}); its log is ~/logs/accounts.log`;
  return errorText(error);
}

// What `watch <args>` prints; throws with what went wrong.
export async function watchOf(api: WatchCalls, args: string[], now: number): Promise<string> {
  const [verb = '', target = '', ...rest] = args;
  if (!verb || verb === 'help' || verb === '--help') return USAGE;
  if (verb === 'list') {
    const { watches } = await api.list({});
    return watches.length ? watches.map((w) => line(w, now)).join('\n') : 'No watches yet.';
  }
  if (verb === 'confirm')
    throw new Error('a watch’s plan is allowed by the owner, on the hub or with its button in chat');
  const simple = ['stop', 'check', 'retry'] as const;
  if ((simple as readonly string[]).includes(verb) || verb === 'extend' || verb === 'answer') {
    if (!target) throw new Error(`watch ${verb} needs a watch\n${USAGE}`);
    const { id } = pick((await api.list({})).watches, target);
    let input: ActInput;
    if (verb === 'extend') input = { id, action: 'extend', hours: hoursOf(rest[0]) ?? 1, by: BY };
    else if (verb === 'answer') {
      if (!rest.length) throw new Error('watch answer needs how you check production');
      input = { id, action: 'answer', text: rest.join(' '), by: BY };
    } else input = { id, action: verb as (typeof simple)[number], by: BY };
    return (await api.act(input)).message;
  }
  // `watch <PR> <PR> ... [hours]`: several PRs are one batch under one shared check
  const prs = args.filter((a) => prRef(a));
  if (prs.length > 1) {
    const hours = hoursOf(args.slice(prs.length)[0]);
    const r = await api.startMany({ prs, by: BY, ...(hours !== undefined && { hours }) });
    const fresh = r.started.filter((s) => !s.again);
    const left = r.left.map((l) => `\n  left out: ${l.pr} (${l.why})`).join('');
    return `Watching ${fresh.map((s) => `${s.repo}#${s.number}`).join(', ')} to production under one shared check, ${fresh[0]?.hours ?? 4} h each; the owner allows them together. watch list or the hub's agent page shows them.${left}`;
  }
  const hours = hoursOf(target || undefined);
  const r = await api.start({ pr: verb, by: BY, ...(hours !== undefined && { hours }) });
  if (r.again) return `Already watching ${r.repo}#${r.number} (${r.id}).`;
  return `Watching ${r.repo}#${r.number} to production, then ${r.hours} h of checks that it does what it says: ${r.id}. Reading its claims now; watch list or the hub's agent page shows it.`;
}
