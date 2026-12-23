// What waits for the owner's yes or no, gathered for the hub, and the hub's answers.
//
// A decision lives where it always has: a ledger item awaiting the owner (an errand's change, a reply, a post or an
// edit, a login), an ask in the requests inbox, a product update draft. rows() lists the ones waiting, each with the
// words its card in the chat app shows. An answer from the hub (asks.ts) runs the very handler the card's button runs,
// so the card in Slack or Telegram updates the same way and nothing about the decision differs by where it was made.
// The answer moves along fsm.DECISION, kept here for a day so the hub can say how it turned out. Instead of a yes or no
// the hub can send a one-line change (change(), on the kinds in CHANGEABLE): the draft or the agent redoes it, which
// raises a new decision.
//
// Ids name where the decision lives: item|<task key>|<item id>, ask|<ask key>, draft|<draft key>.
import { join } from 'node:path';
import type { DecisionKind } from '@agentlab/core/companion-model';
import { VACATION_VIA } from '@agentlab/core/vacation-rules';
import { firstSentence } from '@agentlab/platform/chat/text';
import { say } from '@agentlab/platform/chat/when';
import type { DecisionRow } from '@agentlab/platform/companion';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { errorText } from '@agentlab/core/text-rules';
import { useService } from '@/core/companion-runtime.ts';
import { fileText } from '@/core/files.ts';
import { briefs } from '@/features/briefs/index.ts';
import { chat } from '@/features/channels/index.ts';
import { moveDecision, type DecisionEvent } from '@/features/tasks/machine.ts';
import { TasksService } from '@/features/tasks/service.ts';
import * as buttons from './buttons.ts';
import { cases, drafts, errands, inbox, log, posts } from './host.ts';
import { later } from './later.ts';
import * as ledger from './ledger.ts';
import type { Draft, Item, Json, Task } from './shapes.ts';
import { now } from '@/core/utils/clock.ts';
import { save, state, taskOf } from './state.ts';
import * as tasks from './api.ts';

export const KEEP_MS = DAY_MS; // how long a hub answer's outcome stays listed
// the hub's answers by id: deciding, then how it turned out (written with the decisions, restored at start). Exported
// for tests.
export const answers = new Map<string, DecisionRow>();

// Forgets the hub's answers (tests: they outlive a file otherwise).
export function reset(): void {
  answers.clear();
}

// The hub's answers as companion.db kept them, so how one turned out outlives a restart (at start); one still deciding
// stopped with the restart and fails, so the owner can answer it again.
export function restore(): void {
  answers.clear();
  for (const r of useService(TasksService, (tasks) => tasks.answered)) {
    if (r.state === 'deciding') move(r, 'fail', 'The companion restarted before it finished: answer again.');
    answers.set(r.id, r);
  }
}
const EMOJI = /:[a-z0-9_+-]+:\s?/g;
// what change() can send back to be redone: not a login (nothing to reword) nor someone's ask (theirs, not ours)
export const CHANGEABLE: readonly DecisionKind[] = ['approval', 'reply', 'post', 'edit', 'draft'];

// A card's Markdown without the chat app's emoji codes (the hub draws its own marks).
function plain(md: string | null | undefined): string {
  return (md ?? '').replace(EMOJI, '').trim();
}

function row(
  id: string,
  kind: DecisionKind,
  at: number,
  title: string,
  body: string,
  who: string,
  task: string,
  yes: string,
  no: string,
): DecisionRow {
  return {
    id,
    kind,
    state: 'waiting',
    at,
    title: title.slice(0, 300),
    body: plain(body).slice(0, 4000),
    who,
    task,
    yes,
    no,
    result: '',
    change: CHANGEABLE.includes(kind),
  };
}

export type ItemDecision = 'approval' | 'login' | 'edit' | 'post' | 'reply'; // the DecisionKinds a ledger item can be

// Which decision a ledger item waiting on the owner asks for (null: nothing a card decides). Its hub row, the handler
// a hub answer runs and its task's waiting word (publish.ts) all follow from this.
export function kindOf(it: Item): ItemDecision | null {
  if (it.kind === 'approval') return 'approval';
  if (it.kind === 'credential') return 'login';
  if (it.post) return it.post.edit ? 'edit' : 'post';
  if (it.kind === 'message') return 'reply'; // to an errand's requester (errands.offerReply)
  return null;
}

function itemRow(k: string, task: Task, it: Item): DecisionRow | null {
  const who = it.asker ? chat.name(it.asker) : cases.who(task);
  const at = Number(it.updated || it.at);
  const id = `item|${k}|${it.id}`;
  const md = it.md || it.text || '';
  switch (kindOf(it)) {
    case 'approval':
      return row(id, 'approval', at, String(it.action || 'A change'), md, who, k, 'Approve', 'Reject');
    case 'login':
      return row(id, 'login', at, `Send ${it.label || who} their login?`, md, who, k, 'Send login', "Don't send");
    case 'edit':
      if (it.change?.['delete']) return row(id, 'edit', at, 'Delete your message?', md, who, k, 'Delete it', 'Keep it');
      return row(id, 'edit', at, 'Edit your message?', md, who, k, 'Edit it', "Don't edit");
    case 'post': {
      const toPeople = Boolean(it.post?.to?.length);
      const [title, yes, no] = toPeople
        ? ['Send this?', 'Send it', "Don't send"]
        : ['Post this?', 'Post it', "Don't post"];
      return row(id, 'post', at, title, md, who, k, yes, no);
    }
    case 'reply':
      if (it.asker || task.audit?.via === VACATION_VIA) {
        return row(id, 'reply', at, `Reply to ${who} for you?`, md, who, k, 'Send as is', "Don't reply");
      }
      return row(id, 'reply', at, `Send to ${who}?`, md, who, k, `Send to ${who}`, "Don't send");
    case null:
      return null;
  }
}

function draftRow(key: string, st: Draft): DecisionRow {
  const d = join(drafts.draftsFolder(), key);
  let meta: Json;
  let text: string;
  try {
    meta = JSON.parse(fileText(join(d, 'ready.json'))) as Json;
    text = drafts.textOf(d);
  } catch {
    meta = {};
    text = '';
  }
  const editing = st.status === 'editing';
  return row(
    `draft|${key}`,
    'draft',
    Number(st.mtime || 0),
    `Product update: ${str(meta['title']) || key}${editing ? ' (edit of the post)' : ''}`,
    text,
    '',
    '',
    editing ? 'Update the post' : 'Post it',
    editing ? 'Keep it as it was' : 'Discard',
  );
}

// Every decision on the owner now, oldest first.
export function waiting(): DecisionRow[] {
  const out: DecisionRow[] = [];
  for (const [k, task] of Object.entries(state.tasks)) {
    for (const it of ledger.pending(task)) {
      const r = it.card ? itemRow(k, task, it) : null;
      if (r) out.push(r);
    }
  }
  for (const [k, a] of Object.entries(inbox.asks())) {
    if (a.status === 'pending' && a.card) {
      const name = a.name ?? '';
      out.push(row(`ask|${k}`, 'request', Number(a.ts), `${name} asks`, a.text ?? '', name, '', 'Approve', 'Decline'));
    }
  }
  for (const [key, st] of Object.entries(drafts.waiting())) out.push(draftRow(key, st));
  return out.sort((x, y) => x.at - y.at);
}

// What the hub shows: the decisions waiting (one the hub is acting on as deciding), then the hub's answers of the
// last day (older ones are dropped by begin()).
export function rows(): DecisionRow[] {
  const open = waiting().map(shown);
  const ids = new Set(open.map((r) => r.id));
  const t = now();
  const recent = [...answers]
    .filter(([i, r]) => !ids.has(i) && (r.state === 'deciding' || t - r.at <= KEEP_MS))
    .map(([, r]) => r);
  return [...open, ...recent];
}

// A waiting decision as the hub sees it: deciding while the hub's answer runs; after a failed answer it waits again
// (so the owner can answer again), saying what went wrong.
function shown(r: DecisionRow): DecisionRow {
  const a = answers.get(r.id);
  if (!a) return r;
  if (a.state === 'failed') return { ...r, result: a.result };
  if (a.state === 'deciding') return a;
  return r; // settled before it waited again: a draft's next revision
}

function move(r: DecisionRow, event: DecisionEvent['type'], result: string): void {
  r.state = moveDecision(r.state, { type: event });
  r.result = result;
  r.at = now();
}

// Mark decision `id` deciding on the hub's answer `said`; null when there is nothing to act on (already being acted
// on, no longer waiting, or a change to one that takes none), the last two kept saying why. No await: one at a time.
function begin(id: string, said: string, changing = false): DecisionRow | null {
  if (answers.get(id)?.state === 'deciding') return null; // already being acted on: a double tap
  answers.delete(id); // a failed answer before this one: this is the owner's retry
  const old = now() - KEEP_MS;
  for (const [i, r] of answers) if (r.state !== 'deciding' && r.at < old) answers.delete(i);
  let r = waiting().find((w) => w.id === id);
  let end: DecisionEvent['type'];
  let why: string;
  if (!r) {
    // decided in the chat app, replaced or withdrawn since the hub showed it
    end = 'stale';
    why = 'It was no longer waiting: decided, replaced or withdrawn.';
    const [where, rest] = split(id);
    const task = where === 'item' ? rest.slice(0, Math.max(0, rest.lastIndexOf('|'))) : '';
    r = row(id, 'approval', now(), 'A decision', '', '', task, '', '');
  } else if (changing && !r.change) {
    end = 'fail'; // failed: it still waits, saying so
    why = 'It cannot take a change: approve or decline it.';
  } else {
    move(r, 'take', said);
    answers.set(id, r);
    return r;
  }
  log.info('hub decision: not acted on', id, why);
  move(r, 'take', said);
  move(r, end, why + (changing ? ' Nothing was changed.' : ''));
  answers.set(id, r);
  return null;
}

// "where|rest" -> [where, rest]
function split(id: string): [string, string] {
  const at = id.indexOf('|');
  return at < 0 ? [id, ''] : [id.slice(0, at), id.slice(at + 1)];
}

// "<task key>|<item id>" -> [task key, item id]
function itemOf(rest: string): [string, string] {
  const at = rest.lastIndexOf('|');
  return at < 0 ? ['', rest] : [rest.slice(0, at), rest.slice(at + 1)];
}

// Why `begin` acted on nothing: '' for a double tap (it is being acted on), else what it kept saying.
function notActed(id: string): string {
  const r = answers.get(id);
  return r?.state === 'deciding' ? '' : (r?.result ?? '');
}

// The hub's yes or no on decision `id`: the chat app's own handler runs it, and the outcome is kept for the hub. -> why it
// came to nothing, '' when it was done.
export async function answer(id: string, approve: boolean): Promise<string> {
  const r = begin(id, approve ? 'Yes' : 'No');
  if (!r) return notActed(id);
  let took: boolean;
  try {
    took = await run(id, approve);
  } catch (error) {
    log.warn('hub decision failed:', id, errorText(error));
    const why = `It could not be done: ${errorText(error).slice(0, 200)}. It still waits in the chat app.`;
    move(r, 'fail', why);
    return why;
  }
  if (took) {
    move(r, approve ? 'approve' : 'decline', `${approve ? r.yes : r.no}: done.`);
    return '';
  }
  const why = 'It was decided in the chat app first: nothing more was done.';
  move(r, 'stale', why);
  return why;
}

// The hub's one-line change to decision `id` instead of a yes or no: the draft or the item is redone with it, which
// raises a new decision; this one ends declined, saying what was asked. -> why it came to nothing, '' when it was done.
export async function change(id: string, text: string): Promise<string> {
  const said = String(text).split(/\s+/).filter(Boolean).join(' ').slice(0, 500);
  if (!said) return 'Say what to change first.';
  const r = begin(id, `Change: ${said}`, true);
  if (!r) return notActed(id);
  let took: boolean;
  try {
    took = await redo(id, said);
  } catch (error) {
    log.warn('hub change failed:', id, errorText(error));
    const why = `It could not be changed: ${errorText(error).slice(0, 200)}. It still waits in the chat app.`;
    move(r, 'fail', why);
    return why;
  }
  if (took) {
    move(r, 'decline', `Changed: ${said}`);
    return '';
  }
  const why = 'It was decided in the chat app first: nothing was changed.';
  move(r, 'stale', why);
  return why;
}

// Send decision `id` back with the owner's change `text`; true if it took (the decision left waiting).
async function redo(id: string, text: string): Promise<boolean> {
  const [where, rest] = split(id);
  if (where === 'draft') return drafts.change(rest, text);
  const [k, itemId] = itemOf(rest);
  const task = taskOf(k);
  const it = task ? ledger.get(task, itemId) : undefined;
  if (!task || it?.state !== 'awaiting_owner' || !it.card) return false;
  const kind = kindOf(it);
  if (kind === null || kind === 'login') return false;
  const card = it.card.ts;
  ledger.move(task, it, 'replaced', `Changed: ${text}`.slice(0, 300)); // before any await: the card decides no more
  save();
  await buttons.updateCard(task, it, card, 'Changed', `:pencil2: Changed by you at ${say()}: ${text}`);
  const owner = chat.nameForAgent(chat.owner(task.channel));
  const about =
    kind === 'reply'
      ? it.asker
        ? chat.nameForAgent(it.asker)
        : cases.whoForAgent(task)
      : firstSentence(String(it.action || it.text || ''), 80);
  // a vacation reply's change is an instruction like any the owner gives: the agent's new reply is checked again
  const again =
    kind === 'reply' && (it.asker || task.audit?.via === VACATION_VIA)
      ? `Do what ${owner} says; if a reply to ${about} follows from it, send it through the outbox as usual.`
      : `Redo it with this change and ask again the same way, so ${owner} sees the new one.`;
  const msg = briefs.decision({ answer: 'change', owner, redo: kind, about, text, again });
  later('the change to the agent', () => tasks.followUp(task, msg, null, card, 'thread', null, true));
  return true;
}

// Run the button's handler for decision `id`; true if it took (the decision left waiting).
async function run(id: string, approve: boolean): Promise<boolean> {
  const [where, rest] = split(id);
  if (where === 'ask') {
    await inbox.decide(rest, approve);
    const a = inbox.asks()[rest];
    return a !== undefined && a.status !== 'pending';
  }
  if (where === 'draft') {
    await drafts.finish(rest, approve);
    return !(rest in drafts.waiting());
  }
  const [k, itemId] = itemOf(rest);
  const task = taskOf(k);
  const it = task ? ledger.get(task, itemId) : undefined;
  if (!task || it?.state !== 'awaiting_owner' || !it.card) return false;
  const card = it.card.ts;
  switch (kindOf(it)) {
    case 'approval':
      await errands.decide(task, k, approve, card);
      break;
    case 'login':
      await errands.decideCredential(task, k, approve, card);
      break;
    case 'post':
    case 'edit':
      await posts.decide(task, k, approve, card);
      break;
    case 'reply':
      await errands.decideReply(task, k, approve, card);
      break;
    case null:
      return false;
  }
  return ledger.get(task, itemId)?.state !== 'awaiting_owner'; // the handler moved it, or not
}
