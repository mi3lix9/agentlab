// The ledger: every message in and out of a task, and everything waiting on the owner, as items with explicit states.
// One list per task (task.items): the only record of what was said, sent, refused or decided; the case threads in the
// owner's DM, the agent's receipts file and the hub's Cases tab are all views of it.
//   in           a message to the companion: from the colleague, or the owner's private word in a case
//   final        a turn that sent nothing (silent, no_action) or its old final message, in earlier data
//   message      something the agent sent or wants to send (send.json "message")
//   edit         a change to a message it sent before, or its deletion (`change` {delete: true})
//   approval     a sensitive step that needs the owner's OK
//   credential   a first-login password to DM to someone
//   poll_change  a change to an open poll
//   review       pull requests the agent hands to the review queue
import { join } from 'node:path';
import type { ItemKind, ItemState } from '@agentlab/core/companion-model';
import { writeFileAtomic } from '@agentlab/platform/files';
import { makeFolder } from '@/core/files.ts';
import { OPEN_ITEMS } from './follow.ts';
import { config, log } from './host.ts';
import { IllegalStateError, known } from '@agentlab/platform/utils/machine';
import { ITEM, itemEvent, moveItem, STATES } from '@/features/tasks/machine.ts';
import * as attachments from './attachments.ts';
import { later } from './later.ts';
import { reach } from './reach.ts';
import type { Item, ItemData, Task } from './shapes.ts';
import { save } from './state.ts';

export { ITEM, STATES } from '@/features/tasks/machine.ts';

export const OPEN: readonly ItemState[] = OPEN_ITEMS;
export const NEVER_WENT: readonly ItemState[] = [
  'refused',
  'rejected',
  'replaced',
  'withdrawn',
  'failed',
  'dry_run',
  'lost',
];
export const LABELS: Readonly<Record<ItemState, string>> = {
  received: 'received',
  awaiting_owner: 'waiting for the owner',
  approved: 'approved',
  sent: 'sent',
  silent: 'nothing to say',
  applied: 'applied',
  refused: 'refused',
  rejected: 'rejected by the owner',
  replaced: 'replaced by a newer one',
  withdrawn: 'withdrawn',
  failed: 'failed',
  dry_run: 'not sent (dry run)',
  lost: 'lost (the companion restarted)',
};

export type Listener = (task: Task, it: Item, old: ItemState | null) => Promise<void> | void;
const listeners: Listener[] = []; // the case's private thread renders from here (cases.ts)
let mute = false;

export function onChange(fn: Listener): void {
  listeners.push(fn);
}

// Record without showing (a migration of what was already shown).
export function muted<T>(fn: () => T): T {
  mute = true;
  try {
    return fn();
  } finally {
    mute = false;
  }
}

export function items(task: Task): Item[] {
  task.items ??= [];
  return task.items;
}

// A new item in its kind's first state (or `state`, one of its kind's states).
export function add(task: Task, kind: ItemKind, state?: ItemState | null, fields: ItemData = {}): Item {
  let first: ItemState;
  try {
    first = known(ITEM[kind], state ?? STATES[kind][0] ?? 'received') as ItemState;
  } catch (error) {
    throw new IllegalStateError(`${kind} cannot start as ${state ?? ''}: ${String(error)}`);
  }
  const now = Date.now();
  const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as ItemData;
  const it: Item = {
    id: String(items(task).length + 1),
    kind,
    state: first,
    at: now,
    updated: now,
    history: [[first, now, fields.note ?? '']],
    ...defined,
  };
  items(task).push(it);
  changed(task, it, null);
  return it;
}

// Move `it` to `state` along its kind's machine; anything else raises IllegalStateError.
export function move(task: Task, it: Item, state: ItemState, note = '', fields: ItemData = {}): Item {
  const old = it.state;
  let next: ItemState;
  try {
    next = moveItem(it.kind, old, itemEvent(state));
  } catch {
    throw new IllegalStateError(`${it.kind} ${it.id}: ${old} -> ${state}`);
  }
  if (state === 'sent' && attachments.ready(it).length) {
    throw new IllegalStateError(`${it.kind} ${it.id}: sent while its files are still waiting to go`);
  }
  if (NEVER_WENT.includes(state)) attachments.settle(it, 'withhold', LABELS[state]);
  const now = Date.now();
  it.state = next;
  it.updated = now;
  Object.assign(it, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));
  if (note) it.note = note;
  it.history.push([state, now, note]);
  changed(task, it, old);
  return it;
}

export function get(task: Task, id: string | number): Item | undefined {
  return items(task).find((i) => i.id === String(id));
}

// The item whose decision card is the message `ts`.
export function onCard(task: Task, ts: string): Item | undefined {
  return items(task).find((i) => i.card?.ts === ts);
}

// Items waiting for the owner, oldest first.
export function pending(task: Task, kind?: ItemKind): Item[] {
  return items(task).filter((i) => i.state === 'awaiting_owner' && (kind === undefined || i.kind === kind));
}

export function latest(task: Task, kind: ItemKind, states: readonly ItemState[] = OPEN): Item | undefined {
  return items(task).findLast((i) => i.kind === kind && states.includes(i.state));
}

// What the turn under way produced.
export function turnItems(task: Task): Item[] {
  const since = task.turn?.at ?? 0;
  return items(task).filter((i) => i.at >= since);
}

// What the agent did since the message it is answering now: the turn's, or the latest one that took the running turn over
// (a "btw"), so an answer to the first never stands for the second.
function sinceMessage(task: Task): Item[] {
  const since = task.turn?.since ?? task.turn?.at ?? 0;
  return items(task).filter((i) => i.at >= since);
}

const HANDED: ReadonlySet<ItemKind> = new Set(['message', 'edit', 'approval', 'credential', 'poll_change', 'review']);

const OF_THE_CASE: ReadonlySet<string> = new Set(['owner', 'colleague', 'thread']); // the audiences a case's turn can wait on

const LOST_ON_THE_WAY: ReadonlySet<ItemState> = new Set(['refused', 'failed', 'withdrawn', 'lost']);

// Did the agent hand something over (a message, a file, a poll, an edit, an approval)? An item that went nowhere
// (refused, failed, withdrawn, lost, or a message whose upload failed, unless its text had gone out as messages of their
// own) and a side answer (the companion's) do not count;
// one still on its way or waiting for the owner does. `audience`: whose answer the turn's author waits for; a message
// to the owner or the colleague that is not theirs does not answer it (null: any).
export function handedOver(task: Task, audience: ReadonlySet<string> | null = null): boolean {
  return sinceMessage(task).some(
    (i) =>
      HANDED.has(i.kind) &&
      !LOST_ON_THE_WAY.has(i.state) &&
      (i.apart === true || !(i.attachments ?? []).some((a) => a.state === 'failed')) &&
      !i.side &&
      (i.kind !== 'message' || !audience || !OF_THE_CASE.has(i.to ?? '') || audience.has(i.to ?? '')),
  );
}

// The agent's no_action since then (it has nothing to do or to say): its record, else undefined.
export function declined(task: Task): Item | undefined {
  return sinceMessage(task).findLast((i) => i.kind === 'final' && i.state === 'silent');
}

function changed(task: Task, it: Item, old: ItemState | null): void {
  task.items_rev = (task.items_rev ?? 0) + 1;
  if (!mute) {
    for (const fn of listeners) later('ledger listener', () => fn(task, it, old));
  }
  receipts(task);
  save();
}

// An item's "to" as the agent may write it again (never a display label like "this thread").
function toWritten(i: Item): unknown {
  if (i.to === 'thread') return 'thread';
  return i.raw_to || i.label || i.to || '';
}

// outbox/<task>/receipts.json: what became of everything the agent handed over, for the agent to read.
export function receipts(task: Task): void {
  if (!task.outbox) return;
  const box = join(config.FILES, 'outbox', task.outbox);
  const rows = items(task)
    .filter((i) => i.kind !== 'in' && i.kind !== 'final')
    .map((i) => {
      const reached = reach(task, i);
      return {
        id: i.id,
        type: i.change?.['delete'] ? 'delete' : i.kind,
        to: toWritten(i),
        state: i.state,
        meaning: LABELS[i.state],
        ...(reached ? { reached } : {}),
        note: i.note ?? '',
        text: (i.text ?? '').slice(0, 120),
        files: (i.attachments ?? []).map((a) => ({ name: a.name, state: a.state, why: a.note })),
      };
    });
  try {
    makeFolder(box);
    writeFileAtomic(join(box, 'receipts.json'), JSON.stringify(rows, null, 1));
  } catch (error) {
    log.warn('receipts not written:', error);
  }
}
