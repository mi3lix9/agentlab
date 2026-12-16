// Vacation mode's reply to the person who wrote: the state it keeps (review.ts checks each draft), what
// stops a reply outright, and what it says (always marked as written on the owner's behalf, in the companion's own
// name). The reply itself goes through errands.sendToRequester like any errand's, so it is the outbox's send, recorded in
// the ledger.
import {
  VACATION_CHANNELS,
  VACATION_EVENTS,
  VACATION_FOLLOW_UP_MS,
  VACATION_NOTE,
  VACATION_OFF,
  VACATION_ON,
  VACATION_PLACES,
  VACATION_REPLY_GAP_MS,
  VACATION_UNTIL,
  VACATION_VIA,
  dayWord,
  exclusionsFrom,
  hasMarker,
  localOf,
  markerLine,
  privateChatWords,
  vacationActive,
  vacationOf,
  validZone,
  type Vacation,
} from '@agentlab/core/vacation-rules';
import { handleOf } from '@agentlab/core/docket-rules';
import { chat, slack } from '@/features/channels/index.ts';
import { COMP, config, isOwner, log, ownerIn } from '@/core/companion-config.ts';
import { sentMarker } from './vacation-files.ts';
import {
  keyOf,
  ledger,
  machine,
  save,
  state,
  type Item,
  type Task,
  type VacationRecord,
} from '@/features/tasks/index.ts';
import { quote } from '@agentlab/platform/chat/text';

// What the ledger notes on a reply vacation mode sent without the owner's OK.
export const AUTO_NOTE = 'vacation mode: sent without your OK';

// A task vacation mode started says so in how it came (a stored fact, so a restart keeps it).
export const isVacation = (task: Task): boolean => task.audit?.via === VACATION_VIA;

// The ids of the channels the companion is in.
export const memberChannels = (): string[] =>
  chat
    .channels()
    .filter((c) => c.member)
    .map((c) => c.id);

// The allow-list an earlier release saved, when it is still saved (the upgrade has not run yet).
export function oldPlaces(): string[] | null {
  const saved = config.stored(VACATION_PLACES);
  return Array.isArray(saved) ? saved.filter((p): p is string => typeof p === 'string') : null;
}

// The places turned off: the saved exclusions, or until the upgrade runs what an earlier allow-list comes to.
function placesOff(): unknown {
  const old = oldPlaces();
  return old ? exclusionsFrom(old, memberChannels()) : config.setting(VACATION_OFF);
}

// The owner's own time zone, as their Slack profile says (kept by vacation-team's learnZones); UTC until it is known, never
// the server's. Their day starts and ends by it: the end of the mode, the digest's time.
export function zone(): string {
  const own = state.vacation?.team?.zones[ownerIn('slack')];
  return validZone(own) ? own : 'UTC';
}

// The owner's settings as they are now.
export function current(): Vacation {
  return vacationOf(
    config.setting(VACATION_ON),
    config.setting(VACATION_UNTIL),
    config.setting(VACATION_NOTE),
    placesOff(),
    zone(),
    config.setting(VACATION_CHANNELS),
  );
}

export const active = (now = Date.now()): boolean => vacationActive(current(), now);

// The day the person is back (2026-12-20) in the owner's zone, '' when no end date.
export function untilDay(): string {
  const v = current();
  return v.until === null ? '' : v.day || localOf(v.until, zone()).day;
}

// The day the person is back, in words ('Dec 20', '' when no end date).
export function untilWord(): string {
  const day = untilDay();
  return day ? dayWord(day) : '';
}

export function record(): VacationRecord {
  state.vacation ??= { pending: {}, replied: {}, active: false, since: 0, digest: 0, stats: {} };
  return state.vacation;
}

// What became of one sender's conversation, as the digest counts it: `seen` it began (being answered), `quiet` it was settled
// with no reply, `answered` a reply went out, `declined` the person chose not to reply, `held` a reply waits for the person
// (`line`: what for), `unheld` that wait is over (a new draft replaces it), `failed` a reply could not go (`line`: why).
export type Outcome = 'seen' | 'quiet' | 'answered' | 'declined' | 'held' | 'unheld' | 'failed';
export interface About {
  user: string;
  conv: string;
  outcome: Outcome;
  line?: string;
}

// One thing that happened, for the activity list (companion.db's events), the next digest's counts of the team's and the
// reviews' events, and (`about`) the conversation it happened in.
export function event(
  kind: string,
  title: string,
  opts: { task?: string; to?: string; detail?: string; ok?: boolean } = {},
  about?: About,
): void {
  COMP.event(kind, title, opts);
  const stats = record().stats;
  stats[kind] = (stats[kind] ?? 0) + 1;
  if (about) settle(about);
  save();
}

const oneLine = (line: string): string => line.replace(/\s+/g, ' ').trim().slice(0, 200);

// The conversation's latest word is kept (one entry per sender and conversation, not one per event), so the digest counts
// people and conversations, and Needs you lists only what is still open on the person.
function settle({ user, conv, outcome, line = '' }: About): void {
  const rec = record();
  rec.chats ??= {};
  const chats = rec.chats;
  const k = `${user} ${conv}`;
  if (outcome === 'unheld') {
    if (chats[k]?.open?.kind === 'held') delete chats[k].open; // a digest may have taken the conversation already
    return;
  }
  const chat = chats[k] ?? { replied: false, quiet: false };
  chats[k] = chat;
  if (outcome === 'seen') chat.quiet = false;
  else if (outcome === 'quiet') chat.quiet = true;
  else if (outcome === 'answered') {
    chat.replied = true;
    delete chat.open;
  } else if (outcome === 'declined') {
    chat.quiet = true;
    delete chat.open;
  } else chat.open = { kind: outcome, line: oneLine(line) };
}

// A conversation as vacation mode counts replies to it: the channel and its thread (a direct message is one).
export const convKey = (ch: string, thread: string | null, im: boolean): string =>
  `${ch} ${thread ?? (im ? 'dm' : '')}`;

// --- the senders a case answers --------------------------------------------------------------------------------------------
// Vacation mode answers a sender inside the thread's one case, whatever kind it is: the sender's own errand (the case vacation
// mode opened for them) or a case that was there already, which then also answers them (`record().hosted`). A reply is
// the ledger item that names its sender (`asker`), so each person's reply is checked, held and sent on its own.

// The sender a reply item answers: the item's asker, else the case's own requester (a reply of an older release).
export const askerOf = (task: Task, it?: Item | null): string => it?.asker ?? task.party?.user ?? '';

// Do vacation mode's rules hold for this reply to a sender (its check, holding, approvals and gap)?
export const applies = (task: Task, it: Item): boolean => Boolean(it.asker) || isVacation(task);

// The sender a message's "to" names among those this case answers for vacation mode ('' when it names none); "requester" names
// the only one.
export function askerNamed(task: Task, to: string): string {
  const users = Object.keys(record().hosted?.[keyOf(task)] ?? {});
  const low = handleOf(to);
  const named = users.find((u) => chat.name(u).toLowerCase() === low);
  return named ?? (low === 'requester' && users.length === 1 ? (users[0] ?? '') : '');
}

// Where a sender of this case wrote, null when vacation mode does not answer them in it.
export interface Where {
  ch: string;
  thread: string | null;
  im: boolean;
  link: string;
}

export function whereIs(task: Task, user: string): Where | null {
  const hosted = record().hosted?.[keyOf(task)]?.[user];
  if (hosted) return { ch: hosted.ch, thread: hosted.thread, im: false, link: hosted.link };
  if (!isVacation(task) || task.party?.user !== user) return null;
  return {
    ch: task.source_ch ?? '',
    thread: task.source_thread ?? null,
    im: task.source_im ?? false,
    link: task.source ?? '',
  };
}

// The case begins to answer this sender: where they wrote is kept.
export function host(task: Task, user: string, where: Omit<Where, 'im'>): void {
  if (isVacation(task) && task.party?.user === user) return; // their own errand
  const rec = record();
  const all = rec.hosted ?? {};
  const hosted = all[keyOf(task)] ?? {};
  all[keyOf(task)] = hosted;
  rec.hosted = all;
  hosted[user] = { ch: where.ch, thread: where.thread ?? '', link: hosted[user]?.link || where.link };
  save();
}

// The key a sender's exchange is kept under (arrived, context, tiers, holding, followed): the errand's own sender keeps the
// case's key, as before; anyone else the case answers gets one of their own.
export const exchangeKey = (task: Task, user: string): string =>
  isVacation(task) && task.party?.user === user ? keyOf(task) : `${keyOf(task)}~${user}`;

// The conversation a sender wrote in, as replies are counted.
function convOf(task: Task, user: string): string {
  const w = whereIs(task, user);
  return convKey(w?.ch ?? '', w?.thread ?? null, w?.im ?? false);
}

// What became of the sender's conversation in this case, for `event`.
export const aboutSender = (task: Task, user: string, outcome: Outcome, line = ''): About => ({
  user,
  conv: convOf(task, user),
  outcome,
  line,
});

// What the sender wrote, as the case holds it: every message of theirs, oldest first ('' when not found).
export function asked(task: Task, user: string): string {
  return ledger
    .items(task)
    .filter((i) => i.kind === 'in' && !i.private && i.by === user)
    .map((i) => i.text ?? '')
    .filter(Boolean)
    .join('\n');
}

// The files a sender sent, as the agent sees their paths: kept for the check of the reply until their exchange ends.
export function keepReceived(x: string, paths: readonly string[]): void {
  if (!paths.length) return;
  const rec = record();
  rec.received ??= {};
  rec.received[x] = [...new Set([...(rec.received[x] ?? []), ...paths])];
  save();
}

// What the sender wrote as the check reads it: their words, each file they sent marked "[sent an image: shot.png]", so a
// message of files alone is never empty.
export function askedWithFiles(task: Task, user: string): string {
  return ledger
    .items(task)
    .filter((i) => i.kind === 'in' && !i.private && i.by === user)
    .map((i) => [i.text ?? '', ...(i.files ?? []).map(sentMarker)].filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n');
}

// What a card quotes of the messages: all of them, or the newest ones when they are long.
export function newest(text: string, limit: number): string {
  const t = text.replace(/[*_`#>]/g, '').trim();
  const all = Array.from(t);
  return all.length <= limit
    ? t
    : `…${all
        .slice(-(limit - 1))
        .join('')
        .trimStart()}`;
}

// What the owner wrote in this case (their instructions, the facts they gave), oldest first: what backs a draft's claims.
export function ownerSaid(task: Task, limit: number): string[] {
  return ledger
    .items(task)
    .filter((i) => i.kind === 'in' && isOwner(i.by ?? '') && i.text)
    .map((i) => i.text ?? '')
    .slice(-limit);
}

// The replies to a sender in a case.
const repliesTo = (task: Task, user: string): Item[] =>
  ledger.items(task).filter((i) => i.kind === 'message' && i.to === 'requester' && askerOf(task, i) === user);

// A reply to the same sender handed in after `it` that still stands: under check, cleared, waiting for the person or sent.
export function newerReply(task: Task, it: Item): Item | undefined {
  const all = ledger.items(task);
  return repliesTo(task, askerOf(task, it)).find(
    (i) => all.indexOf(i) > all.indexOf(it) && ['received', 'approved', 'awaiting_owner', 'sent'].includes(i.state),
  );
}

const taskConv = (task: Task): string =>
  convKey(task.source_ch ?? '', task.source_thread ?? null, task.source_im ?? false);

// The vacation errand with a chat that a direct message's conversation has for this sender: the newest one still answering
// them or that answered them within the day (a direct message has no thread to hold a case of its own, so it keeps one case
// per conversation and topic).
export function errandIn(conv: string, user: string): Task | null {
  const found = Object.values(state.tasks).filter(
    (task) =>
      isVacation(task) &&
      task.thread &&
      task.source_im &&
      taskConv(task) === conv &&
      (isOpen(task, user) || wasReplied(task, user)),
  );
  return found.at(-1) ?? null;
}

// Did vacation mode send this sender a plain away note in this conversation within the last day (a case without a chat)?
export function awayNoted(conv: string, user: string): boolean {
  return Object.values(state.tasks).some(
    (task) =>
      isVacation(task) &&
      !task.thread &&
      task.party?.user === user &&
      taskConv(task) === conv &&
      wasReplied(task, user),
  );
}

// Is a message of this sender in this case one it is still answering: its real reply has not gone yet. It is being drafted or
// checked, or its draft waits for the person (a holding reply may have gone). Once the real reply went (or was approved, or
// the person chose not to reply), a later message is its own follow-up.
export function isOpen(task: Task, user: string): boolean {
  if (task.closed || !whereIs(task, user)) return false;
  const replies = repliesTo(task, user);
  if (replies.some((i) => ['approved', 'sent', 'rejected'].includes(i.state))) return false;
  return machine.running(task) || replies.some((i) => ['received', 'awaiting_owner'].includes(i.state));
}

// Did a reply to this sender go within the last day: their next message is its follow-up (an older reply is a new topic).
export function wasReplied(task: Task, user: string): boolean {
  const since = Date.now() - VACATION_FOLLOW_UP_MS;
  return repliesTo(task, user).some((i) => i.state === 'sent' && i.updated >= since);
}

// A message the companion posted to a sender (the reply, the holding or waiting note) goes out as the person, so it
// would look like their own word: its ts (unique to the message) is kept to tell it apart.
export function own(ts: string): void {
  if (!ts) return;
  const rec = record();
  rec.own = [...(rec.own ?? []), ts].slice(-200);
  save();
}

// Whether a message of the person's user is one the companion posted: by the ts it recorded, else by the marker line
// every such message starts with.
export function isOwn(m: { ts: string; text: string }): boolean {
  return record().own?.includes(m.ts) === true || hasMarker(m.text);
}

// What an earlier reply to this sender in the case came to, for their new message: null when they are still being answered or
// this is their first message in the case, else the text of the reply that went ('' when none did).
export function earlierReply(task: Task, user: string): string | null {
  const replies = repliesTo(task, user);
  if (isOpen(task, user) || !replies.length) return null;
  return replies.findLast((i) => i.state === 'sent')?.text ?? '';
}

// The sender wrote again after the reply went: what is drafted now is a new round of the case, with its own one reply.
export function startRound(task: Task, user: string): void {
  (record().followed ??= {})[exchangeKey(task, user)] = ledger.items(task).length;
  forgetCorrected(task, user); // the new round's reply gets its own fix
  save();
}

// A sender's message in the case's thread that reaches the agent by another way than vacation mode's intake (it tags the
// companion and the sender may give it work): a reply that went to them is answered, so it starts a new round and its reply is allowed.
export function wroteAgain(task: Task, user: string): void {
  if (whereIs(task, user) && earlierReply(task, user) !== null) startRound(task, user);
}

// The agent got a draft of this sender's reply back for a fix once; the next draft that needs one is held. Each reply gets
// its own; and one the deep tier sent back is checked by the deep tier again (`strict`), also only until the reply ends.
export function forgetCorrected(task: Task, user: string): void {
  if (record().corrected) delete record().corrected?.[exchangeKey(task, user)];
  if (record().strict) delete record().strict?.[exchangeKey(task, user)];
}

// This sender's reply items of the case's current round: all of them, or those after their latest follow-up came in.
const inRound = (task: Task, user: string): Item[] =>
  repliesTo(task, user).filter(
    (i) => ledger.items(task).indexOf(i) >= (record().followed?.[exchangeKey(task, user)] ?? 0),
  );

// The sender's draft under review, or one the agent has handed in and not yet checked, is withdrawn: a newer message makes
// it stale. (A draft waiting on the person is replaced by errands.replaceWaiting.)
export function withdrawDraft(task: Task, user: string): void {
  const rec = record();
  forgetCorrected(task, user); // the newer message makes a new reply, with its own fix
  for (const [k, r] of Object.entries(rec.reviews ?? {})) {
    const it = r.task === keyOf(task) ? ledger.get(task, r.item) : undefined;
    if (it && askerOf(task, it) === user) delete rec.reviews?.[k];
  }
  for (const it of repliesTo(task, user)) {
    if (it.state === 'received') ledger.move(task, it, 'replaced', 'a newer message from the sender joined the case');
  }
  save();
}

// Where the sender wrote, in words.
export function whereOf(task: Task, user: string): string {
  const w = whereIs(task, user);
  return w?.im ? `in ${privateChatWords(w.ch)}` : `in ${chat.channelRef(w?.ch ?? '')}`;
}

// Why no reply may go to this sender at all, whatever it says ('' when one may): the person's own rules, which the
// check cannot change. The draft's own words are checked apart (textProblems). `held`: a holding reply already went to this
// message, which is no reason to hold the real one back.
export async function stopReason(task: Task, user: string, held = false): Promise<string> {
  if (!active()) return 'vacation mode ended before it could go';
  const last = record().replied[convOf(task, user)] ?? 0;
  // the gap keeps a second case out of a conversation just answered: a case's own follow-up is not one
  const followUp = record().followed?.[exchangeKey(task, user)] !== undefined;
  if (!held && !followUp && Date.now() - last < VACATION_REPLY_GAP_MS)
    return 'it answered this conversation a moment ago';
  if (inRound(task, user).some((i) => i.state === 'sent')) {
    return 'one reply to this message already went';
  }
  if (!(await teamMember(user))) return 'the sender is outside the team';
  return '';
}

// review.ts starts a check the moment a draft is handed in (set by it), so nothing waits for the next pass.
let onBegun: (k: string) => void = () => undefined;
export function whenBegun(fn: (k: string) => void): void {
  onBegun = fn;
}

// The reply is one the owner asked for: they told the agent in T3, or wrote in the case's thread. Their own rules (the
// gap, the team, the end of vacation mode) are for what goes without them, so they never stop it.
export const askedByOwner = (task: Task): boolean => ['t3', 'owner'].includes(machine.turn(task).by ?? '');

// The agent's draft goes to its check: the item stays received while review.ts makes it, and is approved only when it is
// done. A second draft for a message that has one under review, or one sent, is refused (unless the owner asked for it);
// the same draft again (a restart takes the item up once more) is the same review.
export function begin(task: Task, it: Item): void {
  const rec = record();
  const k = `${keyOf(task)}|${it.id}`;
  if (rec.reviews?.[k]) return;
  const user = askerOf(task, it);
  const x = exchangeKey(task, user);
  const byOwner = askedByOwner(task);
  const taken = Object.values(rec.reviews ?? {}).some((r) => {
    const other = r.task === keyOf(task) ? ledger.get(task, r.item) : undefined;
    return other !== undefined && askerOf(task, other) === user;
  });
  const answered = (i: Item): boolean => i.id !== it.id && ['approved', 'sent', 'awaiting_owner'].includes(i.state);
  if (!byOwner && (taken || inRound(task, user).some(answered))) {
    ledger.move(task, it, 'refused', 'one reply to this message is already under review, sent or waiting for you');
    return;
  }
  const lines = rec.context?.[x] ?? []; // kept: a repaired draft's check reads the same conversation
  const tiers = rec.tiers?.[x] ?? [];
  delete rec.tiers?.[x];
  const strict = rec.strict?.[x] === true; // the deep tier sent the earlier draft back: the quick tier alone never clears this one
  (rec.reviews ??= {})[k] = {
    task: keyOf(task),
    item: it.id,
    draft: it.text ?? '',
    round: 0,
    deep: strict,
    ...(strict ? { strict } : {}),
    held: wasHeld(task, user),
    corrected: rec.corrected?.[x] === true,
    byOwner,
    tries: 0,
    notBefore: 0,
    notes: [],
    limited: false,
    context: lines,
    tiers: [...tiers, 'draft: standard tier'],
  };
  save();
  onBegun(k);
}

// How long a case took from its message to now, written for the case and logged ('' when its arrival is not known).
export function took(task: Task, user: string, what: string): string {
  const x = exchangeKey(task, user);
  const at = record().arrived?.[x];
  if (at === undefined) return '';
  const ms = Date.now() - at;
  log.info('vacation latency', x, what, `${Math.round(ms / 1000)} s`);
  return `${Math.round(ms / 1000)} s from their message to ${what}`;
}

// The sender's message is answered (or left alone): its arrival need not be kept.
export function answered(task: Task, user: string): void {
  if (record().arrived) delete record().arrived?.[exchangeKey(task, user)];
  save();
}

// Not a bot, deactivated, guest or Slack Connect user (the sender of a reply that goes unseen is one of the team).
async function teamMember(uid: string): Promise<boolean> {
  try {
    const res = await slack().client.users.info({ user: uid });
    const u = (res.user ?? {}) as Record<string, unknown>;
    return !(u['is_bot'] || u['deleted'] || u['is_restricted'] || u['is_ultra_restricted']);
  } catch {
    return false;
  }
}

// What goes to the sender: the marker, what they asked (so the reply is understood where it lands) and the reply.
export function frame(task: Task, user: string, text: string): string {
  const owner = chat.name(ownerIn('slack'));
  const said = asked(task, user);
  const link = whereIs(task, user)?.link ?? '';
  const context = said ? `${quote(newest(said, 200))}${link ? `\n<${link}|your message>` : ''}\n\n` : '';
  return `${markerLine(owner)}\n${context}${text.trim()}`;
}

// A reply went: it counts against this conversation's gap, and is one of the day's sent replies.
export function sent(task: Task, it: Item): void {
  const user = askerOf(task, it);
  record().replied[convOf(task, user)] = Date.now();
  forgetHolding(task, user);
  save();
  const who = chat.name(user);
  event(
    VACATION_EVENTS.sent,
    `Replied to ${who}`,
    { task: keyOf(task), to: who, detail: it.text ?? '' },
    aboutSender(task, user, 'answered'),
  );
}

// The holding reply went: it counts against this conversation's gap too, and the case remembers the sender was told, so
// a later draft of it is not held by the gap and the sender is not told twice.
export function holdingSent(task: Task, user: string): void {
  record().replied[convOf(task, user)] = Date.now();
  (record().holding ??= {})[exchangeKey(task, user)] = true;
  save();
}

// The sender was already told it was passed on.
export const wasHeld = (task: Task, user: string): boolean => record().holding?.[exchangeKey(task, user)] === true;

// The sender's exchange ended (its reply went, the person chose not to reply, it failed or was stopped): nothing more is
// drafted for it, so the files they sent are not kept for a check any more. Not `answered`: that runs while the case still
// waits for the person, right after its holding reply.
export function forgetHolding(task: Task, user: string): void {
  if (record().holding) delete record().holding?.[exchangeKey(task, user)];
  if (record().received) delete record().received?.[exchangeKey(task, user)];
  if (record().context) delete record().context?.[exchangeKey(task, user)];
  forgetCorrected(task, user);
  save();
}

// The case was stopped: none of its senders' exchanges goes on.
export function forgetHoldings(task: Task): void {
  const rec = record();
  for (const marks of [rec.holding, rec.corrected, rec.strict, rec.received, rec.context]) {
    for (const k of Object.keys(marks ?? {})) {
      if (k === keyOf(task) || k.startsWith(`${keyOf(task)}~`)) delete marks?.[k];
    }
  }
  save();
}

// The person chose not to reply.
export function declined(task: Task, user: string): void {
  forgetHolding(task, user);
  const who = chat.name(user);
  event(
    VACATION_EVENTS.skipped,
    `Left alone: ${who}`,
    { task: keyOf(task), to: who, detail: JSON.stringify({ why: 'you chose not to reply' }) },
    aboutSender(task, user, 'declined'),
  );
}

// A reply that could not be sent.
export function failed(task: Task, user: string, why: string): void {
  forgetHolding(task, user);
  const who = chat.name(user);
  event(
    VACATION_EVENTS.failed,
    `Could not reply to ${who}`,
    { task: keyOf(task), to: who, detail: why, ok: false },
    aboutSender(task, user, 'failed', `${who}: the reply could not be sent (${why})`),
  );
}

// The sender's held reply was replaced (they wrote again, a new draft follows): nothing waits on the person for it now.
export function unheld(task: Task, user: string): void {
  settle(aboutSender(task, user, 'unheld'));
  save();
}
