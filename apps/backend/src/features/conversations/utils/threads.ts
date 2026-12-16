// The threads of the owner's DM that conversations open and keep current, for every kind: the facts of a task go through
// head() and the one placement table, so a head is built and placed the same way whatever the conversation is.
import { say } from '@agentlab/platform/chat/when';
import { firstSentence, noEmoji } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';
import { epochMs } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { config, log } from '@/core/companion-config.ts';
import {
  keyOf,
  ledger,
  machine,
  reviewOf,
  save,
  state,
  type Button,
  type DmThread,
  type Task,
} from '@/features/tasks/index.ts';
import { head, type Head, type HeadFacts, type HeadKind } from './head.ts';
import { kindOf, type Kind } from './kinds.ts';
import { phaseOf } from './phases.ts';
import { placement, type Placement } from './placement.ts';
import { needsYou, type View } from './view.ts';

// The phase a task's own phase stands for, and how a finished one ended.
function phaseFacts(task: Task): Pick<HeadFacts, 'phase' | 'status'> {
  const own = task.phase ?? 'working';
  const phase = phaseOf(own);
  const held = { n: ledger.pending(task).length, question: own === 'waiting_answer' };
  const ended = own === 'nothing_to_do' ? ('nothing' as const) : own === 'stopped' ? ('stopped' as const) : undefined;
  const why = own === 'paused' ? PAUSED[task.paused?.why ?? 'limit'] : '';
  return { phase, status: { at: say(), held, ...(ended ? { ended } : {}), ...(why ? { why } : {}) } };
}

// Why a task is paused, as the status line says it.
const PAUSED = {
  limit: 'Paused for the usage limit',
  signin: 'Paused until the agent is signed in',
  slot: 'Paused until a slot is free',
} as const;

// The kind of conversation a task is.
export function kindOfTask(task: Task): Kind {
  const party = machine.party(task).kind;
  return kindOf({
    kind: party === 'errand' ? 'errand' : Object.keys(reviewOf(task)).length ? 'review' : 'task',
    via: task.audit?.via,
    case: task.case ?? null,
    party,
  });
}

// What a task record is and where it stands, as the views read it.
export function viewOfTask(task: Task): View {
  return { kind: kindOfTask(task), phase: phaseOf(task.phase ?? '') };
}

// Does a task record need the owner (conversations' needsYou, the same rule companion-db's SQL applies to the rows):
// its phase, an item waiting on them, a failure lately, or `unsent`, the keys of the tasks with a message that did not go.
export function needs(task: Task, unsent: ReadonlySet<string>): boolean {
  const facts = {
    ended: task.ended ? epochMs(task.ended) : null,
    waiting: ledger.pending(task).length > 0,
    unsent: unsent.has(keyOf(task)),
  };
  return needsYou(viewOfTask(task), facts);
}

export function who(task: Task): string {
  return chat.name(machine.party(task).user);
}

// The same person as the agent is told of them: a name, never a phone number.
export function whoForAgent(task: Task): string {
  return chat.nameForAgent(machine.party(task).user);
}

// What the colleague first asked: the first message of the conversation in the ledger.
function askOf(task: Task): string {
  const mine = ledger.items(task).filter((i) => i.kind === 'in');
  return (mine.find((i) => i.first) ?? mine[0])?.text ?? task.title;
}

// What the sender wrote in all, for a card that shows the latest of it (a later message joins the same card).
function writtenOf(task: Task): string {
  const user = machine.party(task).user;
  const all = ledger
    .items(task)
    .filter((i) => i.kind === 'in' && !i.private && i.by === user)
    .map((i) => i.text ?? '')
    .filter(Boolean)
    .join('\n');
  return (all || askOf(task)).slice(-400);
}

// How an errand's ask reached the owner, for its head ('asked you', 'DMed you', 'mentioned you').
function errandVerb(task: Task): string {
  if (task.audit?.via === 'by your tag on their message') return 'asked you';
  return task.source_im ? 'DMed you' : 'mentioned you';
}

// Where the sender wrote to the owner: the chat the request came from, as its first card said it.
function whereAsked(task: Task): string {
  if (task.source_im) return 'in a direct message';
  return task.source_ch ? `in ${chat.channelRef(task.source_ch)}` : chat.via(task.channel);
}

// The facts of a task's head, `over` being what the caller knows better (the ask as it was written, where it was said).
function factsOf(task: Task, kind: HeadKind, over: Partial<HeadFacts> = {}): HeadFacts {
  const c = task.case;
  const owner = c && machine.split(task) ? chat.permalink(c.private.ch, c.private.ts) : '';
  const source = kind === 'case' ? chat.permalink(task.channel, task.thread_ts) : task.source || '';
  const asked = kind === 'errand' || kind === 'reply';
  return {
    kind,
    me: config.NAME,
    who: who(task),
    ask: kind === 'reply' ? writtenOf(task) : askOf(task),
    where: asked ? whereAsked(task) : chat.via(task.channel),
    ...(kind === 'errand' ? { verb: errandVerb(task) } : {}),
    ...(kind === 'errand' && task.what ? { topic: task.what } : {}),
    ...phaseFacts(task),
    links: { ...(source ? { source } : {}), ...(owner ? { owner } : {}) },
    ...over,
  };
}

// The head of a task's conversation as it stands now.
export function headOf(task: Task, kind: HeadKind = kindOfTask(task), over: Partial<HeadFacts> = {}): Head {
  return head(factsOf(task, kind, over));
}

// Where what the owner reads about this task goes (the placement table's row for it).
export function placeOf(task: Task, toOwner = false): Placement {
  const party = machine.party(task);
  return placement({
    kind: kindOfTask(task),
    group: !chat.isDm(task.channel),
    guest: chat.isGuest(task.channel),
    opened: Boolean(task.case) || Boolean(task.thread_ts && task.moved),
    toOwner,
    byOwner: party.kind === 'owner',
  });
}

// A guest mention's conversation moves to a thread of the asker's own private chat (the 'asker' placement): the message
// opens it. -> where it opened, or why it did not (`state`: the item is refused when it can't go at all, failed when the
// chat app did not take it).
export async function openAsker(
  task: Task,
  text: string,
): Promise<{ dm: string; thread: string; ts: string } | { why: string; state: 'refused' | 'failed' }> {
  if (placeOf(task) !== 'asker') {
    return { why: '"private" only moves a guest mention into a DM; this conversation is not one', state: 'refused' };
  }
  let dm: string;
  try {
    dm = await chat.openDm(machine.party(task).user);
  } catch (error) {
    return { why: errorText(error).slice(0, 300), state: 'refused' };
  }
  const [thread, ts] = await chat.startThread(dm, task.title, firstSentence(noEmoji(text), 200) || 'Continued', {
    md: text || null,
  });
  if (!thread || !ts) {
    return { why: chat.lastError() || `${chat.APP()} didn't open the thread`, state: 'failed' };
  }
  return { dm, thread, ts };
}

// The head of a case's private thread: its status, where to steer the companion and the link to the copy.
function privateHead(task: Task, dm: string, copy: DmThread, over: Partial<HeadFacts> = {}): Head {
  const hint = `${chat.replyHere(dm, 'Reply here')} to steer ${config.NAME}; ${who(task)} sees nothing of it`;
  const link = chat.permalink(copy.ch, copy.ts);
  return headOf(task, 'private', { hint, links: link ? { copy: link } : {}, ...over });
}

// [copy, private] heads in the owner's DM for a colleague's case; null when the app refused either head (the case does
// not open). `card`: the requests channel's card the copy already is.
export async function openCase(
  task: Task,
  ask: string,
  where: string,
  card: string | null,
): Promise<[DmThread, DmThread] | null> {
  const dm = chat.dmOwner(task.channel);
  let copy: DmThread;
  if (card) {
    copy = { ch: dm, ts: card };
  } else {
    const h = headOf(task, 'case', { ask, where, phase: 'drafting' });
    const [ts] = await chat.startThread(dm, h.title, h.text, { md: h.md });
    if (!ts) {
      log.warn('case copy head not posted', keyOf(task));
      return null;
    }
    copy = { ch: dm, ts, md: h.md };
  }
  const priv = privateHead(task, dm, copy, { ask });
  const [ts] = await chat.startThread(dm, priv.title, priv.text, { md: priv.md, note: priv.note });
  if (!ts) {
    log.warn('case private head not posted', keyOf(task));
    return null;
  }
  return [copy, { ch: dm, ts, md: priv.md }];
}

// A new copy thread for a case, under a fresh head (`md`: what the head says): its ts, null when the app refused it.
export async function newCopy(task: Task, md: string): Promise<string | null> {
  const c = task.case;
  if (!c?.copy) return null;
  const h = headOf(task, 'case');
  const [ts] = await chat.startThread(c.copy.ch, h.title, h.text, { md });
  return ts;
}

// A group conversation's own thread in the owner's private chat (Telegram: a new topic named after the conversation, not
// the group), opened on its first note there and reused for that conversation only; the chat itself when the app
// refuses a thread.
export async function ownerThread(task: Task): Promise<[string, string | null]> {
  const dm = chat.dmOwner(task.channel);
  if (task.owner_dm) return [dm, task.owner_dm];
  const topic = firstSentence(noEmoji(task.title || ''), 120) || `${who(task)}'s conversation`;
  const where = chat.channelName(task.channel);
  const link = chat.permalink(task.channel, task.thread_ts);
  const h = head({
    kind: 'task',
    me: config.NAME,
    topic,
    ...(where ? { where: `in ${where}` } : {}),
    links: link ? { source: link } : {},
  });
  const [thread] = await chat.startThread(dm, h.title, h.title, { md: h.md });
  if (!thread) return [dm, null];
  task.owner_dm = thread;
  save();
  return [dm, thread];
}

// The task whose own thread in the owner's private chat this is (ownerThread).
export function ownedBy(ch: string, thread: string): Task | undefined {
  return Object.values(state.tasks).find((t) => t.owner_dm === thread && chat.dmOwner(t.channel) === ch);
}

const opening = new Map<string, Promise<void>>(); // a quiet chat's thread being opened, by task key

// The thread of a quiet chat (a look at the team, the writing of the digest) in the owner's DM, opened the first time
// something has to reach them (a look with nothing to tell leaves none). The task keeps its key and is found by the new
// thread (taskIn), as a conversation moved to a private thread is.
export function openQuiet(task: Task, over: Partial<HeadFacts> = {}): Promise<void> {
  const k = keyOf(task);
  const running = opening.get(k);
  if (running) return running;
  const started = (async (): Promise<void> => {
    if (task.thread_ts) return;
    const h = headOf(task, undefined, over);
    const [first] = await chat.startThread(task.channel, h.title, h.text, { md: h.md, note: h.note });
    if (!first) {
      log.warn('a quiet chat: the thread in the DM did not open:', chat.lastError());
      return;
    }
    Object.assign(task, { thread_ts: first, trigger_ts: first, moved: true });
    save();
  })().finally(() => opening.delete(k));
  opening.set(k, started);
  return started;
}

// `over` for the owner in a quiet chat's thread: the head opens saying it, or an open head is changed to say it.
export async function tellQuiet(task: Task, over: Partial<HeadFacts>): Promise<void> {
  told.set(keyOf(task), over);
  if (!task.thread_ts && !opening.has(keyOf(task))) return openQuiet(task, over);
  await opening.get(keyOf(task));
  if (!task.thread_ts) return;
  await serial(task, async () => {
    const h = headOf(task, undefined, over);
    await chat.update(task.channel, task.thread_ts, h.text, { md: h.md, note: h.note });
  });
}

// What the owner was told in a quiet chat's head (its topic and summary), kept for the phase changes that follow.
const told = new Map<string, Partial<HeadFacts>>();

// One write to a task's head at a time, in the order they were asked: a phase change on its way never lands after the
// ending that follows it.
const writes = new Map<string, Promise<void>>();

function serial(task: Task, write: () => Promise<void>): Promise<void> {
  const k = keyOf(task);
  const next = (writes.get(k) ?? Promise.resolve()).catch(() => undefined).then(write);
  writes.set(k, next);
  const clear = (): void => {
    if (writes.get(k) === next) writes.delete(k);
  };
  next.then(clear, clear);
  return next;
}

// Is a quiet chat's thread opening now?
export const opensQuiet = (task: Task): boolean => opening.has(keyOf(task));

const STOP: readonly Button[] = [['errand_stop', 'Stop', 'stop', 'danger']];

// A head card in the owner's DM: posted the first time (`ts` empty), else changed to say where the conversation is. The
// Stop button is on it while the errand works.
async function postHead(
  dm: string,
  ts: string,
  facts: HeadFacts,
  buttons: readonly Button[] = facts.phase === 'drafting' ? STOP : [],
): Promise<string> {
  const h = head(facts);
  const opts = { md: h.md, note: h.note, buttons };
  if (ts) {
    await chat.update(dm, ts, h.text, opts);
    return ts;
  }
  const [first] = await chat.startThread(dm, h.title, h.text, opts);
  return chat.must(first, 'the head');
}

// An errand's head closed on purpose with its own ending (a phase change leaves it as closed); false when it is no
// errand's.
export async function closeErrand(
  task: Task,
  status: HeadFacts['status'],
  phase: NonNullable<HeadFacts['phase']>,
): Promise<boolean> {
  const c = task.case;
  if (c?.head !== 'errand') return false;
  const facts = factsOf(task, kindOfTask(task), { phase, status: { ...phaseFacts(task).status, ...status } });
  // closed before the write waits its turn: a phase change that comes after it leaves the card as it is
  task.closed = head(facts).note;
  try {
    await serial(task, () => postHead(c.private.ch, c.private.ts, facts).then(() => undefined));
  } catch (error) {
    delete task.closed;
    throw error;
  }
  return true;
}

// A quiet chat's head, rebuilt with what the owner was told in it and the phase the task is in now.
function quietHead(task: Task): Head {
  const was = told.get(keyOf(task));
  return headOf(task, undefined, { ...was, ...(was?.phase === 'failed' ? {} : { phase: phaseFacts(task).phase }) });
}

// The head card of a conversation whose task does not exist yet (a case's start): `ts` is '' until the card is posted.
export interface Opening {
  dm: string;
  ts: string;
}

// The head of a conversation shows where it is: its copy's and its private thread's status line, an errand's whole card.
// An errand closed on purpose (its head says how) is left as it was closed. An opening's card, which has no task yet, is
// posted by its first update and changed by the next ones, with the facts it is given.
export function update(task: Task): Promise<void>;
export function update(opening: Opening, facts: HeadFacts, buttons?: readonly Button[]): Promise<void>;
export async function update(of: Task | Opening, facts?: HeadFacts, buttons?: readonly Button[]): Promise<void> {
  if ('dm' in of) {
    if (!facts) throw new Error('an opening is updated with the facts of its head');
    of.ts = await postHead(of.dm, of.ts, facts, buttons);
    return;
  }
  const task = of;
  return serial(task, async () => {
    const c = task.case;
    if (!c) {
      // a quiet chat (a team look, a digest) whose head has opened follows its phase as well
      const quiet = kindOfTask(task) === 'team_look' || kindOfTask(task) === 'digest';
      if (!quiet || !task.thread_ts || !task.moved || opensQuiet(task)) return;
      const h = quietHead(task);
      await chat.update(task.channel, task.thread_ts, h.text, { md: h.md, note: h.note });
      return;
    }
    if (c.head === 'errand') {
      if (task.closed) return;
      // no Stop button where no turn runs (an away note is sent and nothing more happens)
      await postHead(c.private.ch, c.private.ts, factsOf(task, kindOfTask(task)), task.thread ? undefined : []);
      return;
    }
    if (c.head !== 'own' || !c.copy) return;
    const h = headOf(task, 'case');
    let md = c.copy.md;
    const s = task.summary;
    if (md && s) md += `\n\n**So far** _(summarized at ${s.count} messages)_\n${s.text}`;
    await chat.update(c.copy.ch, c.copy.ts, 'case', { md: md ?? null, note: h.note });
    // the private thread's head says the same status
    const p = privateHead(task, c.private.ch, c.copy);
    await chat.update(c.private.ch, c.private.ts, 'case', { md: c.private.md ?? p.md, note: p.note });
  });
}
