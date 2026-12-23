// How a review reads, in one place: from an entry's state and wait to the phase and facts the one renderer (conversations'
// head and line) says it from. The batch card, a colleague's status line, the messages that tell an end, the refusals and the
// hub's rows all take their words from here; the files that post them (card.ts, finish.ts, join.ts, ask.ts) only post.
import type { Counts } from '@agentlab/platform/companion';
import { say } from '@agentlab/platform/chat/when';
import { plural } from '@agentlab/platform/utils/text';
import { chat } from '@/features/channels/index.ts';
import type { HeadFacts } from '@/features/conversations/index.ts';
import { short as clip } from '@/core/utils/text.ts';
import { waitWords, type WaitWhy } from '@/features/reviews/review.machine.ts';
import type { Review, ReviewBatch, ReviewEntry, ReviewStack } from './shapes.ts';
import {
  askerName,
  askers,
  batch,
  stackLabel,
  stacksNow,
  superseded,
  VERDICTS,
  verdictOf,
  type Verdict,
} from './batch.ts';
import { OFF } from './gate.ts';
import { config, head, taskOf } from './host.ts';
import type { JobState } from './queue.ts';
import { short } from './read.ts';

export type Standing = Pick<HeadFacts, 'phase' | 'status'>;

// A PR's state on the batch card: [emoji, label], in the order the card lists them.
export type Look =
  | 'waiting'
  | 'signin'
  | 'reviewing'
  | 'paused'
  | 'limited'
  | 'signedout'
  | 'queued'
  | 'changes'
  | 'failed'
  | 'stopped'
  | 'replaced'
  | 'approved';
const LOOK: Readonly<Record<Look, readonly [string, string]>> = {
  waiting: [':raised_hand:', 'waiting for you'],
  signin: [':double_vertical_bar:', 'waiting for you to sign in again'],
  reviewing: [':arrows_counterclockwise:', 'reviewing'],
  paused: [':double_vertical_bar:', 'paused'],
  limited: [':hourglass_flowing_sand:', 'waiting: usage limit'], // not started, held by the usage limit
  signedout: [':hourglass_flowing_sand:', 'waiting: sign-in'], // not started, held by the agent's sign-in
  queued: [':hourglass_flowing_sand:', 'queued'],
  changes: [':octagonal_sign:', 'changes requested'],
  failed: [':x:', 'failed'],
  stopped: [':black_square_for_stop:', 'stopped'],
  replaced: [':fast_forward:', 'replaced: newer commits were pushed'],
  approved: [':white_check_mark:', 'approved'],
};
const LOOK_ORDER = Object.keys(LOOK) as Look[];

// How a waiting review looks: for the owner's answer or the agent's sign-in as that, for the usage limit as paused, and
// for any wait on a slot, the agent or an earlier review as queued.
const WAIT_LOOK: Readonly<Record<WaitWhy, Look>> = {
  owner_answer: 'waiting',
  sign_in: 'signin',
  limit: 'paused',
  slot: 'queued',
  author_paused: 'queued',
  agent_restart: 'queued',
  earlier_review: 'queued',
  other: 'queued',
};

export function look(e: ReviewEntry): Look {
  const s = e.state ?? 'requested';
  if (s === 'waiting' && !e.task && e.wait?.why === 'limit') return 'limited';
  if (s === 'waiting' && !e.task && e.wait?.why === 'sign_in') return 'signedout';
  if (s === 'waiting') return WAIT_LOOK[e.wait?.why ?? 'other'];
  if (s === 'requested') return 'queued';
  if (s === 'handed' || s === 'publishing') return 'reviewing';
  if (superseded(e)) return 'replaced';
  return s === 'asked' ? 'waiting' : s;
}

// Why a waiting review waits, as a sentence that starts with a capital.
export function waitLine(why: WaitWhy, until?: number): string {
  const text = waitWords(why, until);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

// What a running review says once its code findings are posted, and only QA is left.
function codeDone(e: ReviewEntry): string {
  const summary = taskOf(e.task ?? '')?.review?.early?.summary;
  return summary ? `code review done: ${summary} · QA is running` : '';
}

// What an entry says of itself in a few words, the one phrase the hub's row and the status line take their
// wait wording from: the usage limit and the sign-in name what holds it (and until when), the other waits read as the machine
// words them, and the rest is the card's label.
export function reads(e: ReviewEntry): string {
  const st = look(e);
  if (st === 'limited') return waitWords('limit', e.wait?.until);
  if (st === 'signedout') return waitWords('sign_in');
  const base = LOOK[st][1];
  if (st === 'reviewing') return codeDone(e) || base;
  return [base, tally(e)].filter(Boolean).join(' · ');
}

// What a review that ended found, in a few words.
function tally(e: ReviewEntry): string {
  const st = look(e);
  const c = e.counts ?? NO_COUNTS;
  const blocking = c.blocking + c.open_blocking;
  if (st === 'changes' && blocking) return `${blocking} blocking`;
  return st === 'approved' && c.findings + c.open ? plural(c.findings + c.open, 'finding') : '';
}

// What the hub's row says of a review not started yet, capital first: why it waits, else that it is starting. `slotFree`:
// a slot wait that has room now is no wait.
export function rowOutcome(e: ReviewEntry, slotFree: boolean): string {
  const wait = e.wait?.why === 'slot' && slotFree ? undefined : e.wait;
  return wait ? waitLine(wait.why, wait.until) : 'Starting';
}

// What the thread a review is followed in is called: its pull request, as the review's head names a thread.
export const titleOf = (id: string): string => head({ kind: 'review', me: config.NAME, name: short(id) }).title;

// Where one review stands in the phase model: queued and reviewing are the companion at work, a wait on someone is a stall
// (a colleague reads it, so it names who), a verdict is how it ended. `job`: what its job says while it is requested.
export function standing(e: ReviewEntry, job: JobState | null = null): Standing {
  const st = look(e);
  const owner = chat.name(config.owner());
  if (st === 'limited' || st === 'signedout') {
    return { phase: 'stalled', status: { why: waitLine(st === 'limited' ? 'limit' : 'sign_in', e.wait?.until) } };
  }
  if (st === 'queued') {
    if (e.wait && e.wait.why !== 'slot')
      return { phase: 'drafting', status: { detail: waitLine(e.wait.why, e.wait.until) } };
    const detail =
      job?.state === 'retrying' && job.nextTryAt
        ? `Queued · trying again at ${say(job.nextTryAt, 'near')}`
        : `Queued · ${job?.ahead ? `${job.ahead} ahead` : 'next up'}`;
    return { phase: 'drafting', status: { detail } };
  }
  if (st === 'reviewing') {
    const bits = ['Reviewing', ...(e.began ? [`started ${say(e.began, 'near')}`] : [])];
    const n = taskOf(e.task ?? '')?.workers_said ?? 0;
    const done = codeDone(e);
    if (done) bits.push(done);
    else if (n) bits.push(`${plural(n, 'reviewer')} on it`);
    return { phase: 'drafting', status: { detail: bits.join(' · ') } };
  }
  if (st === 'waiting') {
    return { phase: 'stalled', status: { why: `Waiting for ${owner} to answer a question from the review` } };
  }
  if (st === 'signin') return { phase: 'stalled', status: { why: `Waiting for ${owner} to sign in again` } };
  if (st === 'paused') {
    const when = e.wait?.until ? `resumes at ${say(e.wait.until, 'near')}` : 'resumes when it resets';
    return { phase: 'stalled', status: { why: `Paused for the usage limit · ${when}` } };
  }
  const at = say(e.ended ?? null, 'near');
  if (st === 'failed') return { phase: 'failed', status: { at } };
  if (st === 'stopped') return { phase: 'done', status: { at, ended: 'stopped' } };
  if (st === 'replaced') {
    return { phase: 'done', status: { at, detail: 'Newer commits were pushed', mark: LOOK.replaced[0] } };
  }
  const [mark, label] = VERDICTS[st as Verdict];
  return { phase: 'done', status: { at, detail: label, mark } };
}

// A colleague's live status line for a review.
export function statusNote(e: ReviewEntry, job: JobState | null): string {
  return head({ kind: 'review', me: config.NAME, ...standing(e, job) }).note;
}

export const NO_COUNTS: Counts = { findings: 0, blocking: 0, open: 0, open_blocking: 0, qa: '' };

const KIND = /^[a-z]+(?:\([^)]*\))?!?:\s*/i; // a title's "feat(api): "

// One PR's short line under its group on the card; the details are in its reply in the thread.
export function line(e: ReviewEntry): string {
  const pr = `[#${(e.id ?? '').split('#').at(-1)}](${e.link || e.url})`;
  const names = askers(e)
    .map((a) => askerName(a))
    .join(', ');
  const title = clip((e.title ?? '').replace(KIND, ''), 40);
  const told = look(e) === 'reviewing' ? codeDone(e) : tally(e);
  return `- ${[`${pr} ${title}`.trim(), told, names ? `for ${names}` : ''].filter(Boolean).join(' · ')}`;
}

// The card's reviews, those in the same state together under its name.
function groups(prs: readonly ReviewEntry[]): string[] {
  return LOOK_ORDER.flatMap((l) => {
    const those = prs.filter((e) => look(e) === l);
    const [icon, label] = LOOK[l];
    if (!those.length) return [];
    return [[`${icon} **${label.charAt(0).toUpperCase()}${label.slice(1)}**`, ...those.map(line)].join('\n')];
  });
}

// When the paused reviews can go on: the latest reset time any of them gave, or null.
export function resetOf(prs: readonly ReviewEntry[]): number | null {
  const times = prs.map((e) => e.wait?.until).filter((x): x is number => Boolean(x));
  return times.length ? Math.max(...times) : null;
}

// Every review in the batch ended and no stack has more to come.
export function finished(b: ReviewBatch): boolean {
  const prs = b.prs ?? [];
  return prs.length > 0 && !stacksNow().length && prs.every((e) => verdictOf(e));
}

// [text, md, note] of the batch card.
export function cardOf(b: ReviewBatch): [string, string, string] {
  const prs = b.prs ?? [];
  const stacks = b === batch() ? stacksNow() : []; // the stacks under review belong to the live batch
  const done = prs.every((e) => verdictOf(e)) && !stacks.length;
  const pulls = prs.filter((e) => !superseded(e)).length;
  const title = `${done ? 'Reviewed' : 'Reviewing'} ${plural(pulls, 'pull request')}`;
  const n = new Map<Look, number>();
  for (const e of prs) n.set(look(e), (n.get(look(e)) ?? 0) + 1);
  const count = (l: Look): number => n.get(l) ?? 0;
  const reset = resetOf(prs);
  const parts: [string, number][] = [
    ['done', count('approved') + count('changes')],
    ['waiting for you', count('waiting')],
    ['waiting for you to sign in again', count('signin')],
    [reset ? `paused until ${say(reset, 'near')}` : 'paused for the usage limit', count('paused')],
    ['reviewing', count('reviewing')],
    [waitWords('limit', resetOf(prs.filter((e) => look(e) === 'limited')) ?? undefined), count('limited')],
    [waitWords('sign_in'), count('signedout')],
    ['queued', count('queued')],
    ['failed', count('failed')],
    ['stopped', count('stopped')],
    ['replaced', count('replaced')],
  ];
  const bits = parts.filter(([, c]) => c).map(([label, c]) => `${c} ${label}`);
  const summary = [...groups(prs), ...stacks.map(stackLine)].join('\n\n');
  let phase: Standing['phase'] = 'drafting';
  let status: Standing['status'] = {};
  let hint = '';
  if (done) {
    phase = 'done';
    status = { at: say(null, 'day') };
  } else if (count('signin')) {
    phase = 'stalled';
    status = { why: "The agent's sign-in expired · each review carries on by itself once you sign in again" };
  } else if (count('paused')) {
    phase = 'stalled';
    status = { why: 'Paused for the usage limit · the agent says "continue" to each a minute after it resets' };
  } else if (count('limited')) {
    phase = 'stalled';
    status = { why: 'Waiting for the usage limit · the queued reviews start by themselves when it resets' };
  } else if (count('signedout')) {
    phase = 'stalled';
    status = { why: "Waiting for the agent's sign-in · the queued reviews start by themselves once it is signed in" };
  } else if (b !== batch()) {
    hint = 'Continued in T3 · results follow in the thread';
  } else {
    hint = `Up to ${config.reviewSlots()} run at a time · questions and results follow in the thread`;
  }
  const subject = `${title}${bits.map((x) => ` · ${x}`).join('')}`;
  const h = head({ kind: 'review', me: config.NAME, topic: subject, summary, phase, status, hint });
  return [[title, ...bits].join(' · '), h.md, h.note];
}

// The review's end in the batch thread: "<icon> **Label** · [id](link): title" and its detail.
export function doneMd(e: ReviewEntry): string {
  const [icon, label] = VERDICTS[e.state as Verdict];
  const title = e.title ? `: ${e.title}` : '';
  return `${icon} **${label}** · [${e.id}](${e.link})${title}${e.detail ? `\n${e.detail}` : ''}`;
}

// What the colleague who asked hears of the end, in their thread (what went wrong stays with the owner): [md, plain].
export function resultOf(e: ReviewEntry): [string, string] {
  const name = short(e.id ?? '');
  const verdict = e.state as Verdict;
  if (verdict === 'approved' || verdict === 'changes') {
    return [doneMd(e), `${VERDICTS[verdict][1]} · ${e.detail ?? ''}`.replace(/[ ·]+$/, '')];
  }
  if (e.detail === OFF) return [OFF, OFF];
  const md = `${VERDICTS[verdict][0]} The review of [${name}](${e.url}) ${verdict}; ${chat.name(config.owner())} has the details.`;
  return [md, VERDICTS[verdict][1]];
}

// The notification text of a colleague's result.
export const resultNotify = (e: ReviewEntry): string =>
  `Review of ${short(e.id ?? '')}: ${VERDICTS[e.state as Verdict][1].toLowerCase()}`;

// The batch thread's line for one review that ended: [title, md, note].
export function endedLine(e: ReviewEntry, of: readonly ReviewEntry[]): [string, string, string | null] {
  const done = of.filter((x) => verdictOf(x)).length;
  return [
    `${e.id}: ${VERDICTS[e.state as Verdict][1].toLowerCase()}`,
    doneMd(e),
    of.length > 1 ? `${done} of ${of.length} reviews done` : null,
  ];
}

// The batch's one notifying end: [title, md].
export function wrapUpOf(prs: readonly ReviewEntry[]): [string, string] {
  const [only] = prs;
  if (only && prs.length === 1) {
    return [`Review of ${only.id}: ${VERDICTS[only.state as Verdict][1].toLowerCase()}`, doneMd(only)];
  }
  const lines = prs.map((e) => {
    const [icon, label] = VERDICTS[e.state as Verdict];
    return `${icon} [${e.id}](${e.link}) · ${label.toLowerCase()}${e.detail ? ` · ${e.detail}` : ''}`;
  });
  return [`All ${prs.length} reviews done`, `:checkered_flag: **All ${prs.length} reviews done**\n${lines.join('\n')}`];
}

export const CANCELLED = 'Cancelled: '; // an ended review's detail when its usage-limit wait was cancelled

export const SIGNIN_NOTICE = [
  'Waiting for you to sign in again',
  ":double_vertical_bar: The agent's sign-in expired, so the reviews wait for you to sign in again; each carries on by itself once you do.",
] as const;

export function limitNotice(reset: number | null): [string, string] {
  const when = reset ? `at ${say(reset, 'near')}` : 'when the limit resets';
  return ['Paused for the usage limit', `:double_vertical_bar: Paused for the usage limit; reviews resume ${when}.`];
}

// The message that says a review will not resume after the usage limit, in place of the paused notice.
export function cancelledMd(cancelled: readonly ReviewEntry[]): string {
  const what = cancelled.length === 1 ? `The review of ${cancelled[0]?.id ?? ''}` : `${cancelled.length} reviews`;
  const why = cancelled[0]?.detail?.slice(CANCELLED.length) ?? '';
  return `:black_square_for_stop: Cancelled: ${what} won't resume after the usage limit (${why}).`;
}

// A review whose chat runs again: [title, md].
export function backOnIt(e: ReviewEntry, url: string): [string, string] {
  const pr = `[${e.id}](${url})`;
  return [`Back on it: ${e.id}`, `:mag: **Back on it:** ${pr}${e.title ? ` ${clip(e.title, 60)}` : ''} runs again`];
}

// The line that says a review joined the batch asked in another thread.
export const addedMd = (id: string, where: string): string => `:mag: Added ${short(id)} to ${where}`;

// A colleague who asks again for a review they follow: [title, md].
export function stillOn(e: ReviewEntry): [string, string] {
  const name = short(e.id ?? '');
  return [titleOf(e.id ?? ''), `:mag: Still on it: [${name}](${e.url}). Updates are in your first thread.`];
}

// The first message a colleague gets and the status line it keeps: the head's md, shown with the line.
export function followHead(e: ReviewEntry, isNew: boolean): { md: string; name: string } {
  const name = short(e.id ?? '');
  const { md } = head({
    kind: 'review',
    me: config.NAME,
    verb: isNew ? 'On it' : 'Already on it',
    topic: `[${name}](${e.url})`,
    name,
    phase: 'drafting',
  });
  return { md, name };
}

// A stack's line on the batch card.
export function stackLine(s: ReviewStack): string {
  const at = s.current ? ` · now ${short(s.current)}` : '';
  return `:books: ${stackLabel(s.repo, s.number)} · ${s.seen.length} of ${s.size} taken${at} · one at a time`;
}

// What the thread a stack was asked in hears when its review starts.
export const stackStarted = (label: string, open: number): string =>
  `:books: ${label}: ${plural(open, 'open pull request')}, reviewed one at a time from the bottom.`;

// What that thread hears when it ends: stopped (`why` says where and why), or every open pull request reviewed.
export const stackEnded = (label: string, stopped: boolean, why: string): string =>
  stopped ? `:black_square_for_stop: ${label}: ${why}` : `:checkered_flag: ${label}: every open pull request reviewed.`;

// What the PR's author hears in a DM of the review of their pull request: [md, plain].
export function authorNote(r: Review, verdict: Verdict, url: string, link: string): [string, string] {
  const label = VERDICTS[verdict][1];
  const md = `:mag: ${config.NAME} reviewed your pull request [${short(r.id ?? '')}](${url}): ${label.toLowerCase()} · ${r.summary}${link !== url ? ` — [see the review](${link})` : ''}`;
  return [md, `${label} · ${r.summary}`];
}

export const NOT_POSTED = 'The review is ready, but the GitHub App is not set up.';

// What the owner hears of a review posted: all went well, or `problems` went wrong on the way.
export function postedNote(
  id: string,
  link: string,
  url: string,
  summary: string,
  problems: readonly string[],
): string {
  return problems.length
    ? `:warning: Review of [${id}](${url}) · ${summary} · trouble with ${problems.join('; ')}`
    : `:white_check_mark: Review posted on [${id}](${link}) · ${summary}`;
}

// What a colleague hears of the PRs a message asked for that were turned down: [title, md] for one, or a list.
export function notReviewing(refused: readonly (readonly [string, string])[], all: number): [string, string] | null {
  const [only] = refused;
  if (only && refused.length === 1 && all === 1) return [only[1], `:warning: Not reviewing: ${only[1]}.`];
  if (!refused.length) return null;
  const why = new Map<string, string[]>();
  for (const [label, p] of refused) why.set(p, [...(why.get(p) ?? []), label]);
  const lines = [...why].map(([p, names]) => `- ${names.join(', ')}: ${p}`).join('\n');
  return [`Not reviewing ${refused.length} of them`, `:warning: Not reviewing:\n${lines}`];
}
