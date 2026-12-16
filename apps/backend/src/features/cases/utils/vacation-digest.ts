// Vacation mode's daily digest: once a day (and once when the mode ends) the owner gets one very short message in their DM
// with what the team got done, who was reminded of what, how the goals stand and what only they can do, plus a line of
// counts for the replies sent for them. Writing it takes judgment (the team looks report the same thing again and again,
// and the day has to be mapped to the goals), so it is a quiet turn of the agent's, started like a team look: it is given
// the day's facts, may look things up, and sends one message "to": "digest", which the outbox hands to deliver() here. A turn
// that fails or sends nothing is replaced by a plain digest built from the same facts, so the owner always hears.
//
// The owner's reply in the digest's thread is a note (noted(), called by routing.ts): kept next to the goals until the mode
// ends or starts anew, and shown to the next team looks and digest.
//
// Slack-only (the owner's Slack DM): vacation.tick calls it for Slack alone.
import {
  NOTES_MAX,
  NOTE_MAX_CHARS,
  TEAM_EVENTS,
  VACATION_DIGEST_VIA,
  VACATION_EVENTS,
  localOf,
  uniqueLines,
} from '@agentlab/core/vacation-rules';
import { briefs } from '@/features/briefs/index.ts';
import { chat, send, slack } from '@/features/channels/index.ts';
import { COMP, config, log, ownerIn } from '@/core/companion-config.ts';
import {
  FAILED_FOR_MS,
  conversations as threads,
  head as headOf,
  troubleWord,
} from '@/features/conversations/index.ts';
import { active, event, record, zone } from './vacation-reply.ts';
import * as vacationTeam from './vacation-team.ts';
import {
  keyOf,
  ledger,
  machine,
  save,
  state,
  taskOf,
  tasking as tasks,
  type DigestFacts,
  type Item,
  type ReplyCounts,
  type Task,
  type VacationChat,
} from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

export const isDigest = (task: Task): boolean => task.audit?.via === VACATION_DIGEST_VIA;

// A digest longer than this is sent back to the agent to shorten (the plain one replaces it when it does not).
const DIGEST_MAX_CHARS = 2000;
// How many of the latest daily digests take notes in their thread (the closing one, when the mode ends, takes none).
const DIGESTS_KEPT = 7;
const DAILY_TITLE = 'Vacation mode, the last day';

// The most lines Needs you carries.
const NEEDS_MAX = 30;

const count = (stats: Readonly<Record<string, number>>, kind: string): number => stats[kind] ?? 0;

// --- the day's facts --------------------------------------------------------------------------------------------------

// Where one conversation stands: what is still open on the person comes first, then whether a reply went out at any point.
function standing(c: VacationChat): keyof ReplyCounts {
  if (c.open) return c.open.kind === 'held' ? 'waiting' : 'failed';
  if (c.replied) return 'answered';
  return c.quiet ? 'quiet' : 'working';
}

// Each conversation of the period counted once, in the one place it stands.
function tally(chats: readonly VacationChat[]): ReplyCounts {
  const counts: ReplyCounts = { answered: 0, waiting: 0, quiet: 0, failed: 0, working: 0 };
  for (const c of chats) counts[standing(c)] += 1;
  return counts;
}

const conversations = (r: ReplyCounts): number => r.answered + r.waiting + r.quiet + r.failed + r.working;

// A hold still waiting on the person stays in the next period (Needs you keeps listing it until it is answered, replaced or
// the mode ends); every other conversation is resolved for the digest and starts over.
function carriedOver(chats: Readonly<Record<string, VacationChat>>): Record<string, VacationChat> {
  const held = Object.entries(chats).filter(([, c]) => c.open?.kind === 'held');
  return Object.fromEntries(held.map(([k, c]) => [k, { replied: false, quiet: false, open: c.open }]));
}

// What else needs the person's eyes, said as Needs you says it: a conversation that stalled or failed lately, and a message
// that did not go and nothing made up for since.
function troubleLines(): string[] {
  const refused = COMP.failedSent(Date.now() - FAILED_FOR_MS);
  const unsent = new Set(refused.flatMap((m) => (m.task ? [m.task] : [])));
  const stuck = Object.values(state.tasks).flatMap((t) => {
    const word = troubleWord(threads.viewOfTask(t).phase);
    return word && threads.needs(t, unsent) ? [`${word}: ${t.title}`] : [];
  });
  const lost = refused.map((m) => `Not sent to ${m.to}: ${m.title}${m.why ? ` (${m.why})` : ''}`);
  return [...stuck, ...lost];
}

// Everything the digest is written from, taken now: what the day holds is emptied, so what happens while the digest is
// written counts toward the next one. The notes go with an ending mode's digest.
function take(when: DigestFacts['when']): DigestFacts {
  const rec = record();
  const t = vacationTeam.team();
  const chats = Object.values(rec.chats ?? {});
  const facts: DigestFacts = {
    when,
    stats: rec.stats,
    replies: tally(chats),
    report: t.report,
    reminded: t.reminded,
    // only what is still open on the person now: a hold they answered since is no longer one
    needs: uniqueLines([...chats.flatMap((c) => (c.open ? [c.open.line] : [])), ...troubleLines()]).slice(0, NEEDS_MAX),
    notes: vacationTeam.notes(),
  };
  rec.stats = {};
  rec.chats = when === 'ended' ? {} : carriedOver(rec.chats ?? {});
  t.report = [];
  t.reminded = [];
  save();
  if (when === 'ended') clearNotes();
  return facts;
}

// Whether anything at all happened that a digest would tell.
export function empty(f: DigestFacts): boolean {
  const kinds = [VACATION_EVENTS.reviews, TEAM_EVENTS.nudged, TEAM_EVENTS.held];
  return (
    !conversations(f.replies) &&
    !kinds.some((k) => count(f.stats, k)) &&
    !f.report.length &&
    !f.reminded.length &&
    !f.needs.length
  );
}

// The replies sent for the person, as one line that adds up: the conversations of the period, each counted once where it
// stands now, and the review stops (done by the reviews, not conversations of their own). '' when there were none to tell.
export function repliesLine(f: Pick<DigestFacts, 'replies' | 'stats'>): string {
  const r = f.replies;
  const total = conversations(r);
  const reviews = count(f.stats, VACATION_EVENTS.reviews);
  const parts = [
    total && `${total} ${total === 1 ? 'conversation' : 'conversations'}`,
    r.answered && `${r.answered} answered for you`,
    r.waiting && `${r.waiting} waiting on you`,
    r.quiet && `${r.quiet} needed no reply`,
    r.failed && `${r.failed} could not be sent`,
    r.working && `${r.working} still being answered`,
    reviews && `${reviews} asked to stop or pause my reviews (done, not for you)`,
  ].filter(Boolean);
  return parts.length ? `**Replies:** ${parts.join(' · ')}` : '';
}

// The digest when the agent's turn did not write one: the same parts, from the facts as they are (no goals judged).
export function plain(f: DigestFacts): string {
  const part = (head: string, lines: readonly string[]): string =>
    lines.length ? `**${head}**\n${lines.map((l) => `- ${l}`).join('\n')}` : '';
  const held = count(f.stats, TEAM_EVENTS.held);
  return [
    part('Done', uniqueLines(f.report).slice(-8)),
    part('Reminded', [
      ...f.reminded.map((r) => `${r.to}: ${firstSentence(r.text, 100)}`),
      ...(held ? [`${held} more held back by your rules`] : []),
    ]),
    part('Needs you', uniqueLines(f.needs).slice(0, 8)),
  ]
    .filter(Boolean)
    .join('\n\n');
}

// --- writing it -------------------------------------------------------------------------------------------------------

// The digest of the last day (or of the whole time away): nothing at all happened, nothing said.
export async function write(when: DigestFacts['when']): Promise<void> {
  const rec = record();
  const earlier = rec.composing;
  const facts = take(when);
  rec.digest = Date.now();
  rec.digestDay = localOf(rec.digest, zone()).day; // counted for the owner's day, a quiet one too
  save();
  if (earlier) await post(earlier.facts, plain(earlier.facts)); // a turn that never ended: its facts still go out
  if (empty(facts)) return;
  const now = Date.now();
  const folder = `digest-${now}`;
  const s = slack();
  const [task, err] = await vacationTeam.quietChat(
    'Vacation digest',
    (outboxFolder) =>
      briefs.vacationDigest({
        owner: s.name(ownerIn('slack')),
        when,
        matters: vacationTeam.matters(),
        notes: facts.notes,
        report: facts.report,
        reminded: facts.reminded,
        heldBack: count(facts.stats, TEAM_EVENTS.held),
        needs: facts.needs,
        replies: repliesLine(facts).replaceAll('**', ''),
        folder: outboxFolder,
      }),
    folder,
    VACATION_DIGEST_VIA,
    'standard',
  );
  if (!task) {
    log.warn('vacation: the digest turn did not start:', err);
    await post(facts, plain(facts));
    return;
  }
  rec.composing = { task: keyOf(task), facts };
  save();
}

// The digest in the owner's DM: `body` (the agent's, or the plain one) and the replies line. Claims the facts first, so
// two callers never post one digest twice. False when it could not be posted.
async function post(facts: DigestFacts, body: string): Promise<boolean> {
  const rec = record();
  delete rec.composing;
  save();
  const head = facts.when === 'ended' ? 'While you were away' : DAILY_TITLE;
  const text = [body.trim(), repliesLine(facts)].filter(Boolean).join('\n\n');
  const hub = `The full list is on ${config.NAME}'s page in the hub.`;
  try {
    const h = headOf({
      kind: 'notice',
      me: config.NAME,
      icon: ':herb:',
      topic: head,
      summary: text,
      hint: facts.when === 'daily' ? `Reply here to leave a note: it is kept with your goals. ${hub}` : hub,
    });
    chat.must(
      await send({
        source: 'digest',
        to: 'you',
        title: head,
        text,
        ...threads.ownerAim({ app: 'slack' }),
        post: { md: h.md, note: h.note },
      }),
      'the digest',
    );
    event(VACATION_EVENTS.digest, head, { detail: text });
    return true;
  } catch (error) {
    log.warn('vacation: the digest failed:', errorText(error));
    return false;
  }
}

// What the agent's one message "to": "digest" comes to: posted as the digest, or refused (and the plain digest follows when
// the turn ends without a good one).
export async function deliver(task: Task, it: Item): Promise<void> {
  const c = record().composing;
  const text = (it.text ?? '').trim();
  const why =
    !c || c.task !== keyOf(task)
      ? 'no digest is waiting to be written'
      : (it.files ?? []).length
        ? 'a digest carries no files'
        : !text
          ? 'it has no text'
          : text.length > DIGEST_MAX_CHARS
            ? `it is long: write it in under ${DIGEST_MAX_CHARS} characters, fewer lines`
            : '';
  if (why || !c) {
    ledger.move(task, it, 'refused', why);
    return;
  }
  if (await post(c.facts, text)) ledger.move(task, it, 'sent', '', { where: 'the digest' });
  else ledger.move(task, it, 'failed', "couldn't post the digest");
}

// A digest turn ended: if it sent no digest, the plain one goes.
tasks.onTurnEnd(async (task) => {
  if (!isDigest(task)) return;
  await plainFor(keyOf(task));
});

async function plainFor(taskKey: string): Promise<void> {
  const c = record().composing;
  if (c?.task === taskKey) await post(c.facts, plain(c.facts));
}

// Every pass: a digest turn that is gone (a restart took it, it never started tracking) is replaced by the plain digest.
export function tick(later: (what: string, fn: () => Promise<void>) => void): void {
  const c = record().composing;
  if (!c) return;
  const task = taskOf(c.task);
  if (task && machine.running(task)) return;
  later('vacation digest', () => plainFor(c.task));
}

// --- the owner's notes ------------------------------------------------------------------------------------------------

// The owner wrote in a thread of their DM with the companion: if it is a digest's, the text is a note, acknowledged with a
// reaction. True when it was a note, so nothing else handles it.
export async function noted(ch: string, thread: string, text: string, ts: string): Promise<boolean> {
  // the latest digests of this stay, read from the messages table (their record): a thread that is none costs a read
  if (!active()) return false;
  const rec = record();
  const daily = COMP.latestSent('digest', rec.since, DIGESTS_KEPT, DAILY_TITLE);
  if (!daily.some((d) => d.channel === ch && d.ts === thread)) return false;
  const note = slack().readable(text).trim().slice(0, NOTE_MAX_CHARS);
  if (!note) return true; // nothing to keep (a file alone): still no ask of its own
  rec.notes = [...(rec.notes ?? []), { at: Date.now(), text: note }].slice(-NOTES_MAX);
  save();
  event(TEAM_EVENTS.note, 'A note from you', { detail: JSON.stringify({ text: note }) });
  await chat.react(ch, ts, 'memo');
  return true;
}

// The notes are dropped (the mode ended, or starts anew); the digests of a stay that is over stop taking them by themselves
// (only those since the stay began do).
export function clearNotes(): void {
  const rec = record();
  const had = (rec.notes ?? []).length;
  rec.notes = [];
  save();
  if (had) COMP.event(TEAM_EVENTS.cleared, 'Notes cleared', {});
}
