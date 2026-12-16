// Vacation mode: while the owner is away, the messages in its scope (direct messages, group messages, and in the channels
// the companion is in a mention of them, a reply to them in a thread they are in, or a post to the team in a team channel; the places they turned off aside) get a reply from the companion, in its own
// name and marked as written on the owner's behalf. Each one is an errand-like case in the owner's DM: the agent drafts
// the reply from the owner's own context, and a quick check reads the draft before it goes (vacation-review.ts): a clean
// reply goes without the owner's OK, and what only the owner may answer is asked in Slack and Needs you. Reading uses the owner's Slack user token; nothing is written with it.
//
// Slack-only (chat.actsAsOwner): routing.ts calls it for Slack messages only.
import {
  SCOPE_WORDS,
  privateChatWords,
  VACATION_EVENTS,
  VACATION_DIGEST_TIME,
  VACATION_NOTE,
  VACATION_OFF,
  VACATION_ON,
  VACATION_PLACES,
  TRIAGE_UNKNOWN,
  VACATION_AFTER_RESET_MS,
  VACATION_GREETING_WAIT_MS,
  VACATION_REPLY_GAP_MS,
  VACATION_SEARCH_MS,
  VACATION_SETTLE_MS,
  VACATION_TEAM,
  VACATION_TOKEN_NOTE,
  VACATION_UNKNOWN_RESET_MS,
  VACATION_UNTIL,
  VACATION_VIA,
  backOnFrom,
  batchReady,
  dayWord,
  digestDue,
  digestTimeOf,
  digestTimePassed,
  exclusionsFrom,
  firstName,
  greetingOnly,
  isDay,
  isTime,
  localOf,
  markerLine,
  waitingText,
  inPlaces,
  parseTriage,
  scopeOf,
  untilOf,
  vacationOf,
  validZone,
  type Scope,
  type Triage,
  type Vacation,
} from '@agentlab/core/vacation-rules';
import { ANSWERED_READ, CONTEXT } from '@agentlab/platform/chat/context';
import { handle as jobHandler } from '@agentlab/platform/queue';
import { briefs } from '@/features/briefs/index.ts';
import { chat, send, slack, type Aim } from '@/features/channels/index.ts';
import { config, log, ownerIn } from '@/core/companion-config.ts';
import * as cases from './cases.ts';
import * as errands from './errands.ts';
import { conversations, type HeadFacts, type Phase } from '@/features/conversations/index.ts';
import { notices } from '@/features/outbox/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { bridgeClient as t3, projects } from '@/features/chats/index.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import * as requests from './requests.ts';
import { threadCase } from './thread.ts';
import * as review from './vacation-review.ts';
import {
  aboutSender,
  asked as askedOf,
  current,
  active,
  convKey,
  event,
  failed as replyFailed,
  memberChannels,
  newest,
  oldPlaces,
  isOwn,
  awayNoted,
  earlierReply,
  errandIn,
  exchangeKey,
  host,
  isOpen,
  keepReceived,
  own,
  record,
  startRound,
  isVacation,
  untilDay,
  untilWord,
  wasReplied,
  withdrawDraft,
  zone,
} from './vacation-reply.ts';
import * as vacationDigest from './vacation-digest.ts';
import * as vacationTeam from './vacation-team.ts';
import {
  key,
  jobs,
  keyOf,
  later,
  ledger,
  save,
  state,
  taskOf,
  tasking as tasks,
  type Json,
  type Message,
  type Request,
  type Task,
} from '@/features/tasks/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { say } from '@agentlab/platform/chat/when';
import { asString as str } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/platform/utils/text';

const isChannel = (type: string): boolean => type === 'channel' || type === 'group';

// --- the owner's threads (a reply in a thread the owner started or wrote in is addressed to them) -------------------------

const WITH_OWNER_MS = 30 * 60_000;
const WITHOUT_OWNER_MS = 2 * 60_000;
const threads = new Map<string, { at: number; has: boolean }>();

// Whether this channel thread is the owner's: they started or wrote in it, someone in it named them, or the companion
// answered there for them (read with their token; a failed read says no, uncached).
export async function ownerInThread(ch: string, thread: string): Promise<boolean> {
  const k = `${ch} ${thread}`;
  const seen = threads.get(k);
  if (seen && Date.now() - seen.at < (seen.has ? WITH_OWNER_MS : WITHOUT_OWNER_MS)) return seen.has;
  try {
    const res = await slack()
      .ownerClient()
      .conversations.replies({ channel: ch, ts: thread, limit: CONTEXT.thread.read });
    const owner = ownerIn('slack');
    // the owner wrote in it, someone in it named them, or the companion already answered there on their behalf
    const has = ((res.messages ?? []) as Json[]).some(
      (m) =>
        str(m['user']) === owner ||
        str(m['text']).includes(`<@${owner}>`) ||
        isOwn({ ts: str(m['ts']), text: str(m['text']) }),
    );
    threads.set(k, { at: Date.now(), has });
    return has;
  } catch (error) {
    log.warn('vacation: thread read failed:', errorText(error));
    return false;
  }
}

// Forget what is cached about threads: a test's fresh start.
export function forgetThreads(): void {
  threads.clear();
}

// --- what comes in --------------------------------------------------------------------------------------------------

function whereOf(scope: Scope, ch: string, im: boolean): string {
  if (scope === 'dm' || scope === 'group') return `in ${SCOPE_WORDS[scope]}`;
  if (scope === 'team') return `in ${SCOPE_WORDS[scope]} in ${chat.channelRef(ch)}`;
  return im ? `in ${privateChatWords(ch)}` : `in ${chat.channelRef(ch)}`;
}

// The key messages are collected under, so a burst from one person is one conversation answered once: a direct message
// or a thread is one by itself; messages of one person in a channel (outside any thread) are one.
function batchKey(p: { ch: string; thread_ts?: string | null; ts: string; im: boolean; user: string }): string {
  if (p.im || p.thread_ts) return convKey(p.ch, p.thread_ts ?? null, p.im);
  return `${p.ch} u:${p.user}`;
}

// The messages as the card and the activity list show them: all of it, or the newest part when long.
const shown = (asked: string): string => newest(asked, 400);

// An event's title (the store keeps 200 characters of it): who, and the newest part of what they wrote.
const heading = (who: string, asked: string): string => `${who}: ${newest(asked, 150)}`;

// What the activity list shows of a message: who, where, what, and a link to it.
function seenDetail(
  who: string,
  scope: Scope,
  p: { ch: string; ts: string; im: boolean },
  asked: string,
  why = '',
): string {
  return JSON.stringify({
    who,
    scope,
    where: whereOf(scope, p.ch, p.im),
    asked: shown(asked),
    link: slack().permalink(p.ch, p.ts),
    ...(why ? { why } : {}),
  });
}

// The owner wrote in a conversation: what waited there for a reply is answered.
function ownerWrote(ev: Json): void {
  const ch = str(ev['channel']);
  const thr = str(ev['thread_ts']) || null;
  const im = ch.startsWith('D') || ch.startsWith('G') || str(ev['channel_type']) === 'mpim';
  const pending = record().pending;
  const k = convKey(ch, thr, im);
  const p = pending[k];
  if (p) {
    delete pending[k];
    save();
    leftAlone(p, p.scope ?? (p.im ? 'dm' : 'mention'), 'you already answered');
  }
}

// A message that may be for the owner, while vacation mode is on: true when it is in scope (taken in, or noted as left
// alone) so nothing else handles it too; false when it is not vacation mode's. `toBot`: it tags the companion or is in its
// own direct message, from someone who may not give it work (routing.ts decides that): it counts as a message for the
// owner in every place the companion can see, whatever places the owner picked.
export async function noticed(msg: Message, toBot = false, reminder = ''): Promise<boolean> {
  const v = current();
  if (!active()) return false;
  const ev = msg.native ?? {};
  const owner = ownerIn('slack');
  const ch = str(ev['channel']);
  const user = str(ev['user']);
  const text = str(ev['text']);
  const type = str(ev['channel_type']);
  if (!owner || !ch) return false;
  if (user === owner) {
    ownerWrote(ev);
    return false;
  }
  const ts = str(ev['ts']);
  const thr = str(ev['thread_ts']) || null;
  const mentions = text.includes(`<@${owner}>`);
  // a reply in a thread needs a read to know whether the owner is in it: not in a channel they turned off
  const lookup = isChannel(type) && !mentions && thr !== null && thr !== ts && !v.off.includes(ch);
  const base = {
    channelType: type,
    user,
    owner,
    text,
    bot: msg.bot,
    subtype: str(ev['subtype']),
  };
  const teamPost = isChannel(type) && v.channels.includes(ch) && (thr === null || thr === ts);
  const scope = scopeOf({ ...base, toBot, teamPost, inThread: lookup && (await ownerInThread(ch, thr)) });
  if (!scope) return false;
  // the companion's own direct messages are its conversation with the owner, not a message to them
  if (scope === 'dm' && (await requests.ownDm(ch))) return false;
  const s = slack();
  const who = s.name(user);
  const asked = s.readable(scope === 'bot' ? chat.ask(text, ch) : text);
  const im = type === 'im' || type === 'mpim';
  if (!inPlaces(v, scope, ch)) {
    event(
      VACATION_EVENTS.skipped,
      heading(who, asked),
      { to: who, detail: seenDetail(who, scope, { ch, ts, im }, asked, 'a place you turned off') },
      { user, conv: convKey(ch, thr ?? (im ? null : ts), im), outcome: 'quiet' },
    );
    return true;
  }
  collect(ev, scope, ch, user, thr, ts, asked, im, reminder);
  return true;
}

function collect(
  ev: Json,
  scope: Scope,
  ch: string,
  user: string,
  thr: string | null,
  ts: string,
  asked: string,
  im: boolean,
  reminder: string,
): void {
  const k = batchKey({ ch, thread_ts: thr, ts, im, user });
  const pending = record().pending;
  pending[k] ??= { ch, ts, thread_ts: thr, user, im, texts: [], files: [], scope };
  const p = pending[k];
  if (reminder) p.reminder ??= reminder;
  p.texts.push(asked);
  if (Array.isArray(ev['files'])) p.files.push(...(ev['files'] as Json[]));
  p.last = Date.now();
  p.first ??= p.last;
  save();
  log.info('vacation: message seen from', user, 'in', ch);
  settleSoon(greeting(p) ? VACATION_GREETING_WAIT_MS : VACATION_SETTLE_MS);
}

// So far only a greeting or the person's name, and not one that already waited for a limit's reset: it waits for the real message.
const greeting = (p: Request): boolean => !p.held && greetingOnly(p.texts, firstName(slack().name(ownerIn('slack'))));

// A conversation is handled as soon as no more of it is arriving, not at some later pass: a timer for the moment it settles.
let epoch = 0;
function settleSoon(ms: number, sleep: (ms: number) => Promise<unknown> = Bun.sleep): void {
  const mine = epoch;
  void sleep(ms + 50).then(() => {
    if (mine === epoch) tick();
  });
}

// One conversation's batches are handled one after the other: a later one finds the case the earlier one opened.
const ordered = new Map<string, Promise<void>>();
function inOrder(conv: string, fn: () => Promise<void>): Promise<void> {
  const run = (ordered.get(conv) ?? Promise.resolve()).then(fn, fn);
  const kept = run.catch(() => undefined);
  ordered.set(conv, kept);
  void kept.then(() => {
    if (ordered.get(conv) === kept) ordered.delete(conv);
  });
  return run;
}

// What waits for a conversation to settle no longer acts (a stopped companion, a test's end).
export function stopSettling(): void {
  epoch += 1;
}

// --- what is done with it -------------------------------------------------------------------------------------------

// An earlier release kept the places it answers in as an allow-list: it becomes the places turned off (direct messages if
// they were not in it, and each channel the companion is in that were not), saved once, and the old list is removed. It
// waits for the companion's channels to be known; until it has run, `current()` reads the same conversion.
export function upgradePlaces(): void {
  const old = oldPlaces();
  if (!old) {
    if (config.stored(VACATION_PLACES) !== undefined) config.retire([VACATION_PLACES]); // not a list: nothing to keep
    return;
  }
  if (!chat.channels().length) return;
  config.setSettings({ [VACATION_OFF]: exclusionsFrom(old, memberChannels()) });
  config.retire([VACATION_PLACES]);
}

// An end an earlier release saved as the last second of the day (in the owner's zone) comes to the day they are back, the
// next one: saved once, when their zone is known. Any other saved moment stays what it was.
export function upgradeUntil(): void {
  const saved = config.stored(VACATION_UNTIL);
  const own = state.vacation?.team?.zones[ownerIn('slack')];
  if (typeof saved !== 'string' || isDay(saved.trim()) || !validZone(own)) return;
  const at = untilOf(saved);
  const day = at === null ? null : backOnFrom(at, own);
  if (day) config.setSettings({ [VACATION_UNTIL]: day });
}

// The conversations that settled (batchReady) are handled; the mode's start, end and daily digest (once a local day, at the
// owner's digest time). Every pass, and when a conversation settles.
export function tick(): void {
  upgradePlaces();
  if (config.setting(VACATION_ON) === true) vacationTeam.learnZones(); // the owner's zone: their day ends the mode
  upgradeUntil();
  const rec = record();
  const now = Date.now();
  for (const [k, p] of Object.entries(rec.pending)) {
    const last = p.last ?? 0;
    if (!batchReady(p.first ?? last, last, now, greeting(p))) continue;
    delete rec.pending[k];
    save();
    later('vacation reply', () => jobs.enqueue(errands.vacationJob, { request: p }));
  }
  review.tick();
  const v = current();
  const on = active(now);
  const tz = zone();
  const time = digestTimeOf(config.setting(VACATION_DIGEST_TIME));
  if (on && !rec.active) {
    rec.active = true;
    rec.since = now;
    rec.digest = now;
    // a mode that begins after today's digest time has its first digest tomorrow, one that begins before it, today
    rec.digestDay = digestTimePassed(now, tz, time) ? localOf(now, tz).day : '';
    vacationDigest.clearNotes(); // a new stay starts with none of the last one's notes
    rec.stats = {};
    rec.chats = {};
    save();
  } else if (!on && rec.active) {
    rec.active = false;
    save();
    // an end date that passed turns the switch off itself
    if (v.on) config.setSettings({ [VACATION_ON]: false });
    later('vacation digest', () => vacationDigest.write('ended'));
  } else if (on && digestDue(rec.digestDay ?? localOf(rec.digest, tz).day, now, tz, time)) {
    later('vacation digest', () => vacationDigest.write('daily'));
  }
  vacationDigest.tick(later);
  if (on) vacationTeam.tick(later);
}

// Has the owner answered after this message (in the conversation it was written in)?
async function ownerAnswered(p: Request): Promise<boolean> {
  const owner = ownerIn('slack');
  const root = p.thread_ts ?? (p.im ? null : p.ts);
  try {
    const client = slack().ownerClient();
    const res = root
      ? await client.conversations.replies({ channel: p.ch, ts: root, oldest: p.ts, limit: ANSWERED_READ })
      : await client.conversations.history({ channel: p.ch, oldest: p.ts, limit: ANSWERED_READ });
    // what the companion posted goes out as the person: it is not their answer
    return ((res.messages ?? []) as Json[]).some(
      (m) =>
        str(m['user']) === owner &&
        Number(m['ts']) > Number(p.ts) &&
        !isOwn({ ts: str(m['ts']), text: str(m['text']) }),
    );
  } catch (error) {
    log.warn('vacation: answered check failed:', errorText(error));
    return false;
  }
}

// A message noted as left alone, with why.
function leftAlone(p: Request, scope: Scope, why: string): void {
  const who = slack().name(p.user);
  const asked = p.texts.join('\n').trim();
  event(
    VACATION_EVENTS.skipped,
    heading(who, asked),
    { to: who, detail: seenDetail(who, scope, p, asked, why) },
    { user: p.user, conv: convOf(p), outcome: 'quiet' },
  );
}

// One collected conversation, once it is quiet: skipped for a reason, or a turn that drafts its reply.
export async function handle(p: Request, head: errands.Head = errands.noHead()): Promise<void> {
  const s = slack();
  const scope = p.scope ?? (p.im ? 'dm' : 'mention');
  const who = s.name(p.user);
  const asked = p.texts.join('\n').trim();
  const skip = (why: string): void => {
    leftAlone(p, scope, why);
  };
  // a retry of a message already recorded in its case goes on from there, whatever has changed since
  const joined = head.joined && taskOf(head.joined.task);
  if (head.joined && joined) {
    await join(joined, p, scope, head.joined.sent, head);
    return;
  }
  if (!active()) {
    skip('vacation mode was turned off');
    return;
  }
  if (await reviewsTook(p, who, asked)) return;
  // a thread has one case and one chat: a message in it joins that case, whatever started it; a plain away note is no case
  const task = caseOf(p);
  const sent = task ? earlierReply(task, p.user) : null;
  const noted = awayNoted(convOf(p), p.user);
  const answering = task ? isOpen(task, p.user) || wasReplied(task, p.user) : noted;
  if (!answering && Date.now() - (record().replied[convOf(p)] ?? 0) < VACATION_REPLY_GAP_MS) {
    skip('answered a moment ago');
    return;
  }
  if (await ownerAnswered(p)) {
    skip('you already answered');
    return;
  }
  if (task) await join(task, p, scope, sent, head);
  else await start(p, scope, current(), noted, head);
}

// A pull request's author asking to stop or pause the companion's reviews of their pull requests is the reviews' to answer,
// not a message for the person: they are told what was stopped, and no reply is drafted. True when the reviews took it.
async function reviewsTook(p: Request, who: string, asked: string): Promise<boolean> {
  if (!reviews.ownsPulls(p.user)) return false;
  const done = await reviews.control(p.user, asked);
  if (!done) return false;
  await tellSender(p, done.md);
  event(VACATION_EVENTS.reviews, heading(who, asked), { to: who, detail: done.plain });
  return true;
}

// The case a message joins: its thread's vacation case (a direct message's conversation has its own errand); only a case
// with a chat is one. Any other case in the thread (a tag, a colleague's) is never joined: its chat holds the owner's
// private talk and other people's, so the message gets a vacation case and chat of its own.
function caseOf(p: Request): Task | null {
  if (p.im) return errandIn(convOf(p), p.user);
  const task = threadCase(p.ch, p.thread_ts ?? p.ts, true);
  return task?.thread ? task : null;
}

// One collected conversation is a job on the cases queue: a start that fails is tried again, then shown to the owner.
jobs.register(
  jobHandler(
    errands.vacationJob,
    (d, job) =>
      inOrder(convOf(d.request), () =>
        errands.running(
          d,
          job,
          (head) => handle(d.request, head),
          (why) => {
            const who = slack().name(d.request.user);
            event(
              VACATION_EVENTS.failed,
              `Could not start a reply to ${who}`,
              { to: who, detail: why, ok: false },
              {
                user: d.request.user,
                conv: convOf(d.request),
                outcome: 'failed',
                line: `${who}: the reply could not be started (${why})`,
              },
            );
          },
          (phase, status) =>
            awayFacts(
              d.request.scope ?? (d.request.im ? 'dm' : 'mention'),
              d.request,
              slack().permalink(d.request.ch, d.request.ts),
              d.request.texts.join('\n').trim(),
              phase,
              status,
            ),
        ),
      ),
    errands.resumeStart,
  ),
);

// The conversation a collected request belongs to, as replies are counted.
const convOf = (p: Request): string => convKey(p.ch, p.thread_ts ?? (p.im ? null : p.ts), p.im);

// The head card in the owner's DM: who wrote, where, the messages (the newest ones when long) and what is being done.
// A plain away note is only asked (nothing is drafted for it).
function awayFacts(
  scope: Scope,
  p: Request,
  link: string,
  asked: string,
  phase: Phase,
  status: HeadFacts['status'] = {},
): HeadFacts {
  return {
    kind: 'reply',
    me: config.NAME,
    who: slack().name(p.user),
    where: whereOf(scope, p.ch, p.im),
    ask: shown(asked),
    links: link ? { source: link } : {},
    phase,
    status: { at: say(), ...status },
  };
}

// A message in a thread that has a case joins that case and its chat, whatever started it, as a follow-up the sender's vacation
// rules govern (their check, holding, approvals, gap and window follow the sender, vacation-reply.ts). Before the sender's
// reply went (`sent` null): the earlier draft is withdrawn, and the agent drafts again with everything: one reply. After it
// went (`sent` is that reply): the agent decides, in the same chat, whether it needs a reply of its own. The sender's own
// errand shows it on its card; any other case tells the owner in its own thread. A busy chat queues it like any follow-up.
async function join(task: Task, p: Request, scope: Scope, sent: string | null, head: errands.Head): Promise<void> {
  const s = slack();
  const who = s.name(p.user);
  const said = p.texts.join('\n').trim();
  const k = keyOf(task);
  const x = exchangeKey(task, p.user);
  const own = isVacation(task) && task.party?.user === p.user;
  if (!head.joined) {
    host(task, p.user, { ch: p.ch, thread: p.thread_ts ?? p.ts, link: s.permalink(p.ch, p.ts) });
    cases.heard(task, p.user, said, p.files, { ts: p.ts }); // recorded once, however often a failed join is retried
    await errands.replaceWaiting(task, p.user, `${who} wrote again; a new draft follows`);
    withdrawDraft(task, p.user);
    if (sent !== null) startRound(task, p.user);
    if (own) delete task.closed; // its card is working again
    (record().arrived ??= {})[x] ??= p.first ?? Date.now();
    head.joined = { task: k, sent };
    await head.keep(); // a retry goes on from here: the message is in the case, and the round is begun once
    if (!own) await tellOwner(task, p, scope, who, said);
  }
  const [lines, files] = await errands.gather(p, task.outbox);
  const all = askedOf(task, p.user);
  (record().context ??= {})[x] = lines.slice(-briefs.CASE_READS.kept).map((l) => l.slice(0, 300));
  keepReceived(x, files);
  (record().tiers ??= {})[x] = [
    sent === null ? 'a later message joined the case: draft redone' : 'a follow-up after the reply: the agent decides',
  ];
  save();
  if (own) {
    try {
      await conversations.update(
        { dm: task.channel, ts: task.thread_ts },
        awayFacts(scope, p, task.source ?? '', all, 'drafting'),
      );
    } catch (error) {
      log.warn('vacation: the card could not be updated:', errorText(error));
    }
  }
  log.info('vacation: a message joined the case', k, shown(said));
  const owner = s.name(ownerIn('slack'));
  let prompt: string;
  if (!own) {
    const where = whereOf(scope, p.ch, p.im);
    prompt = briefs.vacationJoin({ who, owner, where, more: said, all, sent, lines, files, folder: task.outbox });
  } else if (sent === null) {
    prompt = briefs.vacationMore({ who, owner, more: said, all, lines, files });
  } else {
    prompt = briefs.vacationFollowUp({ who, owner, more: said, all, sent, lines, files });
  }
  await tasks.passOn(task, prompt, p.ts, p.user);
}

// A person's message joined a case that is not theirs: the owner reads it in the case's own thread, with the way to the message.
async function tellOwner(task: Task, p: Request, scope: Scope, who: string, said: string): Promise<void> {
  try {
    const link = slack().permalink(p.ch, p.ts);
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title: `${who} wrote while you are away`,
      ...(await conversations.aim(task, 'owner')),
      post: {
        md:
          `:herb: **${who}** wrote ${whereOf(scope, p.ch, p.im)} while you are away${link ? ` · [open](${link})` : ''}\n` +
          quote(shown(said)),
        note: `It joins this case: ${config.NAME} answers ${who} here, for you.`,
      },
    });
  } catch (error) {
    log.warn('vacation: the owner could not be told of the joined message:', errorText(error));
  }
}

// --- the owner's past replies, for tone and the usual answers -------------------------------------------------------------

const WORD = /[\p{L}\p{N}]{4,}/gu;
const STOP = new Set([
  'this',
  'that',
  'with',
  'have',
  'from',
  'would',
  'could',
  'there',
  'about',
  'please',
  'thanks',
  'when',
]);

// One quick search: a few results, and no longer than VACATION_SEARCH_MS (the reply goes ahead without what is not in by then).
async function search(query: string): Promise<{ text: string; channel: string }[]> {
  const limit = AbortSignal.timeout(VACATION_SEARCH_MS);
  const late = new Promise<null>((resolve) => {
    limit.addEventListener(
      'abort',
      () => {
        resolve(null);
      },
      { once: true },
    );
  });
  try {
    const res = await Promise.race([
      slack().ownerClient().search.messages({ query, count: 5, sort: 'timestamp', sort_dir: 'desc' }),
      late,
    ]);
    if (!res) {
      log.info('vacation: the search took too long, the reply goes without it');
      return [];
    }
    const matches = (((res.messages ?? {}) as Json)['matches'] ?? []) as Json[];
    return matches.map((m) => ({ text: str(m['text']), channel: str(((m['channel'] ?? {}) as Json)['id']) }));
  } catch (error) {
    // without search:read the reply is drafted without them
    log.info('vacation: no past replies:', errorText(error));
    return [];
  }
}

// The owner's own earlier words, read-only: to this sender, and to similar questions (to anyone else, so their
// conversation is not named).
export async function pastReplies(p: Request, asked: string): Promise<[string[], string[]]> {
  const me = ownerIn('slack');
  const words = [...new Set((asked.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)))].slice(0, 6);
  const [toThem, alike] = await Promise.all([
    search(`from:<@${me}> in:<@${p.user}>`),
    words.length ? search(`from:<@${me}> ${words.join(' ')}`) : Promise.resolve([]),
  ]);
  const keep = (rows: { text: string }[]): string[] =>
    rows
      .map((r) => slack().readable(r.text).trim())
      .filter((t) => t.length > 3)
      .slice(0, 5);
  const here = new Set(toThem.map((r) => r.text));
  return [keep(toThem), keep(alike.filter((r) => r.channel !== p.ch && !here.has(r.text)))];
}

// --- the turn -------------------------------------------------------------------------------------------------------

// The cheap first look (the quick tier): is this a message that asks nothing? null when the agent is out of usage: the
// message then waits for the reset.
async function firstLook(
  p: Request,
  who: string,
  owner: string,
  where: string,
  asked: string,
  team: boolean,
): Promise<Triage | null> {
  const res = await t3.triage(briefs.vacationLook({ who, owner, where, asked, team }), 'quick', 'lowest');
  if (res.limited) {
    await waitForLimit(p, res.limited.resetsAt);
    return null;
  }
  return (res.ok ? parseTriage(res.text) : null) ?? TRIAGE_UNKNOWN;
}

// Out of usage: the message waits for the reset and is taken up again then (it never fails). The sender is told at once
// (once) that a reply is on its way.
async function waitForLimit(p: Request, resetsAt: number | null): Promise<void> {
  p.last = (resetsAt ?? Date.now() + VACATION_UNKNOWN_RESET_MS) + VACATION_AFTER_RESET_MS - VACATION_SETTLE_MS;
  p.first = p.last;
  const told = p.held;
  p.held = true;
  record().pending[batchKey(p)] = p;
  save();
  log.info('vacation: out of usage, the reply waits for the reset', p.last);
  if (!told) await tellSender(p, waitingText(slack().name(ownerIn('slack')), untilWord()));
}

// What goes to a sender before there is a case for them: in their thread for a channel, in a direct message for a direct one.
async function tellSender(p: Request, text: string): Promise<void> {
  const s = slack();
  try {
    const owner = s.name(ownerIn('slack'));
    // the thread they wrote in is read by everyone in it; a direct message only by them
    const to: Aim = p.im
      ? await conversations.aim(null, 'asker', { person: p.user, dm: true })
      : { channel: p.ch, thread: p.thread_ts ?? p.ts, audience: 'thread' };
    const body = `${markerLine(owner)}\n${text}`;
    const ts = await send({
      source: 'vacation',
      to: s.name(p.user),
      title: 'Away note',
      notify: firstSentence(body, 200),
      text: body,
      ...to,
      post: { md: body, note: `From ${owner}'s assistant` },
    });
    own(chat.must(ts, 'the holding reply'));
  } catch (error) {
    log.warn('vacation: the holding reply failed:', errorText(error));
  }
}

// A message in a thread with no case starts one. `again`: the sender already got an away note in this conversation, so the
// gap does not hold back this case's reply.
async function start(p: Request, scope: Scope, v: Vacation, again: boolean, card: errands.Head): Promise<void> {
  const s = slack();
  const who = s.name(p.user);
  const owner = s.name(ownerIn('slack'));
  const ch = p.ch;
  const asked = p.texts.join('\n').trim();
  const link = s.permalink(ch, p.ts);
  const where = whereOf(scope, ch, p.im);
  const dm = conversations.ownerAim({ app: 'slack' }).channel;
  const team = scope === 'team';
  const look = await firstLook(p, who, owner, where, asked, team);
  if (!look) return;
  // a post to the team that asks nothing gets no away note: nobody wrote to the owner
  if (team && look.trivial) {
    leftAlone(p, scope, 'nothing needed an answer');
    return;
  }
  const tiers = [`first look: quick tier (${look.trivial ? 'trivial' : 'not trivial'})`];
  // the head card in the owner's DM goes up only once the case can go on (a message that waits for the usage reset shows nothing)
  const postHead = (): Promise<string> =>
    errands.postHead(card, awayFacts(scope, p, link, asked, look.trivial ? 'asked' : 'drafting'));
  const folder = `req-${ch}-${p.ts.replace('.', '')}`;
  const title = `${who}: ${firstSentence(asked, 60)}`;
  const whereTo = await projects.route('errand');
  const seen = (head: string): void => {
    event(
      VACATION_EVENTS.seen,
      heading(who, asked),
      { task: key(dm, head), to: who, detail: seenDetail(who, scope, p, asked) },
      { user: p.user, conv: convOf(p), outcome: 'seen' },
    );
  };
  if (look.trivial) {
    // no draft turn and no check: the case is the record, and the away note is the whole reply
    const head = await postHead();
    await errands.track(p, dm, head, '', title, folder, link, whereTo, VACATION_VIA);
    (record().arrived ??= {})[key(dm, head)] = p.first ?? Date.now();
    seen(head);
    const task = taskOf(key(dm, head));
    if (task) {
      // the case exists now: its own failure handling, never a second start
      try {
        await review.acknowledge(task, tiers);
        // the note is the whole reply: its card ends saying it went, and to whom
        const note = ledger.items(task).findLast((i) => i.kind === 'message' && i.to === 'requester');
        if (note?.state === 'sent') await errands.closeHead(task, 'sent', { to: who });
      } catch (error) {
        log.warn('vacation: the away note failed:', errorText(error));
        replyFailed(task, p.user, 'the away note could not be sent');
      }
    }
    return;
  }
  // the conversation's history and the owner's past replies are looked for together, each bounded
  const [[lines, files], [toThem, similar]] = await Promise.all([errands.gather(p, folder), pastReplies(p, asked)]);
  const day = untilDay();
  const until = day ? `until ${dayWord(day, true)}` : '';
  let prompt = briefs.vacation({
    who,
    owner,
    where,
    until,
    note: v.note,
    asked,
    lines,
    files,
    folder,
    toOwner: toThem,
    similar,
    ...(team
      ? {
          team: {
            channel: chat.channelRef(ch),
            devs: vacationTeam.memberList().map((m) => ({ name: m.name, id: m.id })),
            matters: vacationTeam.matters(),
            routes: vacationTeam.routes(),
          },
        }
      : {}),
  });
  prompt += tasks.instructionsFor(dm, notices.about(ch, 'errand', p.user, whereTo.project, asked));
  if (!card.thread) {
    // the request names the chat, so a start repeated after a lost answer gets the one the first opened
    // its head card is not posted yet: the chat is tied to its case below, once the case has its key
    const [started, err, limit] = await chatState.open(
      { type: 'task', key: `vacation-${folder}` },
      whereTo.project,
      title,
      prompt,
      `vacation-${folder}`,
      'standard',
    );
    if (!started && limit !== undefined) {
      await waitForLimit(p, limit);
      return;
    }
    if (!started) {
      await postHead(); // the card the failure is said on (running)
      throw new Error(err);
    }
    card.thread = started;
    await card.keep(); // a retry goes on from here, never starting another chat
  }
  const head = await postHead();
  chatState.track(card.thread, { type: 'task', key: key(dm, head) });
  await errands.track(p, dm, head, card.thread, title, folder, link, whereTo, VACATION_VIA);
  const made = taskOf(key(dm, head));
  if (again && made) startRound(made, p.user); // the sender's earlier away note must not hold back this real reply
  (record().arrived ??= {})[key(dm, head)] = p.first ?? Date.now();
  (record().context ??= {})[key(dm, head)] = lines.slice(-briefs.CASE_READS.kept).map((l) => l.slice(0, 300)); // for the check, later
  keepReceived(key(dm, head), files);
  (record().tiers ??= {})[key(dm, head)] = tiers;
  save();
  seen(head);
}

// A task vacation mode started whose turn found nothing to say: noted as left alone.
tasks.onTurnEnd((task, outcome) => {
  if (!isVacation(task) || outcome !== 'nothing_to_do') return Promise.resolve();
  const user = task.party?.user ?? '';
  const who = chat.name(user);
  event(
    VACATION_EVENTS.skipped,
    `${who}: nothing to say`,
    {
      task: key(task.channel, task.thread_ts),
      to: who,
      detail: JSON.stringify({ who, why: 'nothing needed an answer' }),
    },
    aboutSender(task, user, 'quiet'),
  );
  return Promise.resolve();
});

// --- the switch -----------------------------------------------------------------------------------------------------

// Why a change of the settings may not be made, in the words the hub shows ('' when it may). Turning it on needs the
// owner's Slack user token; an end date has to lie ahead.
export function refusal(values: Record<string, unknown>): string {
  const now = Date.now();
  const after = (k: string, fallback: unknown): unknown => (k in values ? values[k] : fallback);
  const next = vacationOf(
    after(VACATION_ON, config.setting(VACATION_ON)),
    after(VACATION_UNTIL, config.setting(VACATION_UNTIL)),
    after(VACATION_NOTE, config.setting(VACATION_NOTE)),
    after(VACATION_OFF, config.setting(VACATION_OFF)),
    zone(),
  );
  const end = values[VACATION_UNTIL];
  if (typeof end === 'string' && end.trim() && untilOf(end, zone()) === null) return 'The end date is not a day.';
  const at = values[VACATION_DIGEST_TIME];
  if (typeof at === 'string' && at.trim() && !isTime(at.trim())) return 'The digest time is not a time (HH:MM).';
  if (VACATION_TEAM in values) {
    const picked = values[VACATION_TEAM];
    const list = Array.isArray(picked) ? picked : [];
    if (list.includes(ownerIn('slack'))) return 'The team is the people you work with: you are not on it.';
    if (list.some((id) => typeof id !== 'string' || !/^[UW][A-Z0-9_]+$/.test(id))) {
      return `Pick people from Slack: ${config.NAME} reminds them there.`;
    }
  }
  if (!next.on) return '';
  if (!chat.actsAsOwnerAnywhere())
    return `Vacation mode reads your messages with your Slack user token. ${VACATION_TOKEN_NOTE}`;
  if (next.until !== null && next.until <= now) return 'The end date has already passed.';
  return '';
}
