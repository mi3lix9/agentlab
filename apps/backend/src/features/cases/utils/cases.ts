// Cases: every conversation someone other than the owner has with the companion, followed by the owner from two
// threads in their DM (machine.ts names the case's head, mode and threads; ledger.ts holds what was said).
// The copy (📋): under the case's head, a copy of the colleague's whole thread, message by message (mirror.ts), and
// nothing else. The private thread (🔒 You ↔ the companion): what only the owner sees and where they steer the agent.
// A colleague's turn ends with the owner. The owner's messages in the private thread (or in T3) are private turns; one
// written in the copy is moved to the private thread and taken as written there; what the owner writes in the
// colleague's thread is public and answered there. An errand has no copy: its thread is the owner's.
import { basename } from 'node:path';
import { stamp } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat, note as postNote, send, sentError } from '@/features/channels/index.ts';
import { COMP, config, log } from '@/core/companion-config.ts';
import * as mirror from './mirror.ts';
import {
  attachments,
  keyOf,
  ledger,
  machine,
  save,
  state,
  tasking as tasks,
  type Item,
  type ItemData,
  type Json,
  type Message,
  type Queued,
  type Task,
  type ThreadMessage,
} from '@/features/tasks/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { firstSentence, noEmoji, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { conversations } from '@/features/conversations/index.ts';

export type Side = 'copy' | 'private';

export const who = conversations.who;
export const whoForAgent = conversations.whoForAgent;

// A new copy thread for the case, under a fresh head, with the whole thread copied in again; the old copy thread is
// deleted in the background. False when the case has no head of its own or the app refused the new head.
export async function rebuildCopy(task: Task): Promise<boolean> {
  const c = task.case;
  if (!c?.copy?.md) return false;
  const md = c.copy.md;
  const old: [string, string] = [c.copy.ch, c.copy.ts];
  const one = !machine.split(task);
  const ts = await conversations.newCopy(task, md);
  if (!ts) {
    log.warn('case copy head not posted again', keyOf(task));
    return false;
  }
  c.copy = { ch: c.copy.ch, ts, md };
  if (one) c.private = { ...c.private, ts }; // an older case: its one thread was both; the new head is both, as before
  mirror.begin(task);
  await conversations.update(task);
  save();
  await mirror.startClearing(task, old[0], [old[1]]);
  await mirror.sync(task);
  return true;
}

// The owner's case for a colleague's new task: its copy (under a head of its own, or the requests channel's card) and
// its private thread, then the copy of the whole thread. earlier: the thread before the ask; files: the ask's own;
// reminder: the team reminder the ask replies to, which is then the case's first message (its head quotes it).
export async function openCase(
  task: Task,
  ask: string,
  where: string,
  card: string | null = null,
  earlier: readonly ThreadMessage[] = [],
  files: readonly Json[] = [],
  reminder = '',
): Promise<void> {
  const threads = await conversations.openCase(task, reminder || ask, where, card);
  if (!threads) return;
  machine.openCase(task, card ? 'card' : 'own', threads[1], threads[0]);
  mirror.begin(task);
  ledger.muted(() => {
    for (const m of earlier) {
      if (!m.user || m.me || m.bot || m.ts === task.trigger_ts) continue;
      heard(task, m.user, m.raw_text, m.files, { ts: m.ts });
    }
  });
  if (reminder) ledger.add(task, 'message', 'sent', { to: 'colleague', label: who(task), text: reminder, first: true });
  heard(task, machine.party(task).user, ask, files, { first: !reminder, ts: task.trigger_ts });
  await conversations.update(task);
  save();
  await mirror.sync(task);
}

// Anyone's message in a case's thread, tagged or not: the case follows the whole thread.
export function inThread(task: Task, msg: Message): void {
  if (task.case && msg.user && msg.user !== chat.botUser()) {
    heard(task, msg.user, msg.raw_text, msg.files, { ts: msg.ts });
    save();
  }
}

// A colleague talks in a task started without a case (a review they asked for): a shared case, from now on.
export async function openLate(task: Task, by: string, text: string): Promise<void> {
  machine.setParty(task, 'colleague', by);
  const threads = await conversations.openCase(task, text, chat.via(task.channel), null);
  if (threads) {
    machine.openCase(task, 'own', threads[1], threads[0], 'shared');
    mirror.begin(task);
    await conversations.update(task);
  }
  save();
  if (threads) await mirror.sync(task);
}

// A phase change shows on the conversation's head.
machine.onPhase(conversations.update);

// Post `md` where the owner follows the task.
export async function note(task: Task, md: string, text: string | null = null): Promise<void> {
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: text || firstSentence(noEmoji(md), 150) || 'Update',
    ...(await conversations.aim(task, 'owner')),
    post: { md },
  });
}

// `md` for the owner only, where the placement table puts what is for them alone (never a thread others read).
async function tellOwner(task: Task, md: string): Promise<void> {
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: firstSentence(noEmoji(md), 150) || 'Update',
    ...(await conversations.aim(task, 'owner')),
    post: { md },
  });
}

// The task whose case thread (or a card waiting on the owner) is `threadTs` in `ch`, and which thread it is.
export function at(ch: string, threadTs: string): [Task, Side] | null {
  for (const task of Object.values(state.tasks)) {
    const c = task.case;
    if (!c || c.head === 'errand') continue;
    if (c.private.ch === ch && c.private.ts === threadTs) return [task, 'private'];
    if (c.copy?.ch === ch && c.copy.ts === threadTs) return [task, 'copy'];
    const it = ledger.onCard(task, threadTs);
    if (it?.card?.ch === ch) return [task, 'private'];
  }
  return null;
}

// The owner wrote in the copy: their words go to the private thread, as written there, and the copy keeps a marker.
export async function moved(task: Task, text: string, ts: string): Promise<void> {
  const c = task.case;
  if (!c?.copy) throw new Error('only a case with a copy has one to write in');
  const { copy, private: priv } = c;
  const shown = quote(chat.readable(text).trim().slice(0, 2900)) || '_(files only)_';
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: 'You wrote in the copy',
    ...(await conversations.aim(task, 'owner')),
    post: { md: `**You** (written in the copy):\n${shown}` },
  });
  const link = chat.permalink(priv.ch, priv.ts);
  await postNote({
    ...aimAt(copy.ch, copy.ts, 'owner'),
    line: link ? `↪ moved to [🔒 You ↔ ${config.NAME}](${link})` : `↪ moved to 🔒 You ↔ ${config.NAME}`,
  });
  await chat.react(copy.ch, ts, 'leftwards_arrow_with_hook');
}

// A message in the task's thread or to the companion, into the ledger (its copy in the case is the mirror's). ts: its
// ts in the chat app, so each message is recorded once however it arrives.
export function heard(
  task: Task,
  by: string,
  text: string,
  files: readonly (Json | string)[] | null = [],
  opts: { private?: boolean; first?: boolean; ts?: string | null } = {},
): Item | null {
  const ts = opts.ts ?? null;
  if (ts && ledger.items(task).some((i) => i.kind === 'in' && i.ts === ts)) return null;
  const said = chat.readable(text).trim();
  const fields: ItemData = {
    by,
    label: chat.name(by),
    text: said,
    files: (files ?? []).map((f) => basename(typeof f === 'string' ? f : str(f['name']))),
  };
  if (opts.private) fields.private = true;
  if (opts.first) fields.first = true;
  if (ts !== null) fields.ts = ts;
  const it = ledger.add(task, 'in', null, fields);
  if (!opts.private) COMP.event('received', `${chat.name(by)} wrote`, { task: keyOf(task), detail: said });
  return it;
}

// Warnings into the case's private thread: what was said is in the copy, so this adds only what it can't show.
ledger.onChange(async (task, it) => {
  const { kind, state: st } = it;
  const why = it.note || 'no reason given';
  if (st === 'refused' && kind !== 'in' && kind !== 'final') {
    // the agent reads why in receipts.json and fixes it; the owner hears of it once per task
    const before = ledger
      .items(task)
      .some((i) => i !== it && i.state === 'refused' && i.kind !== 'in' && i.kind !== 'final');
    if (!before) await tellOwner(task, `${config.NAME} wrote an item it can fix and resend (it was told how): ${why}`);
    return;
  }
  if (st === 'refused' || st === 'failed' || st === 'lost') {
    const what =
      kind === 'in' ? 'A message' : kind === 'final' ? 'The reply' : `${config.NAME}'s ${kind.replaceAll('_', ' ')}`;
    const to = it.label ? ` to ${it.label}` : '';
    await tellOwner(task, `:warning: ${what}${to} was ${ledger.LABELS[st]}: ${why}`);
    return;
  }
  const behind = (it.attachments ?? []).filter((a) => a.state !== 'sent');
  if (kind === 'message' && st === 'sent' && behind.length && task.case) {
    const said = behind.map((a) => (a.note ? `${a.name} (${a.state}: ${a.note})` : a.name)).join(', ');
    await note(task, `:warning: ${config.NAME}'s message to ${it.label || who(task)} went without ${said}`);
  }
});

// The owner talks to the companion about a case: privately, answered in the case's private thread only.
export async function ask(task: Task, text: string, files: Json[] | null, ts: string): Promise<void> {
  if (!task.case) return;
  const to = await conversations.aim(task, 'owner');
  if (machine.running(task)) {
    queue(task, { by: chat.owner(task.channel), text, files, ts });
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title: 'Queued',
      ...to,
      post: { md: `:hourglass_flowing_sand: ${config.NAME} is still answering ${who(task)}; it reads this next.` },
    });
    return;
  }
  const waiting = ledger.pending(task, 'approval');
  const owner = chat.nameForAgent(chat.owner(task.channel));
  const paths = await chat.download(files, task.outbox);
  const rules = briefs.sendingUpdate(task.sending_rules, task.outbox, owner); // an old task, told once
  const msg = briefs.ownerPrivate(
    owner,
    whoForAgent(task),
    task.outbox,
    chat.ask(text).trim(),
    waiting.at(-1)?.action ?? '',
    paths,
    rules,
  );
  const res = await t3.send(task.thread, msg);
  if (!res.ok) {
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title: 'Could not ask',
      ...to,
      post: { md: `:warning: I couldn't pass that on: ${t3.replyText(res)}` },
    });
    return;
  }
  await chat.react(to.channel, ts, 'eyes');
  heard(task, chat.owner(task.channel), text, files, { private: true });
  COMP.event('private', `You asked ${config.NAME}`, { task: keyOf(task), detail: chat.ask(text).trim() });
  const now = stamp();
  machine.setAsking(task, false);
  machine.beginTurn(task, 'owner', 'case');
  Object.assign(task, {
    burst_start: now,
    step_from: now,
    ended: '',
    trigger_ts: ts,
    seen_ts: ts,
    quiet_since: 0,
    options: {},
    last_status: '',
    last_status_at: 0,
    ...(rules ? { sending_rules: briefs.sendingFingerprint() } : {}),
  });
  if (to.thread) await tasks.openLine(task, { ...to, thread: to.thread });
  save();
}

export function queue(task: Task, item: Queued): void {
  (task.queue ??= []).push(item);
  save();
}

// After a turn: the oldest message that waited for it, or null.
export function nextInLine(task: Task): Queued | null {
  return task.queue?.shift() ?? null;
}

// A ledger message for the colleague: into their thread at once, with its ready files. Refused (WhatsApp: their chat's
// window closed), it goes to the owner instead, with why.
export async function deliver(task: Task, it: Item): Promise<void> {
  const text = it.text ?? '';
  const title = firstSentence(noEmoji(text), 200);
  let cut = '';
  const there = await conversations.aim(task, 'asker', { at: 'thread' });
  const ts = await send({
    source: 'message',
    task: keyOf(task),
    to: who(task),
    title: `Message to ${who(task)}`,
    notify: title,
    text,
    ...there,
    filesOnly: !text,
    post: { md: text },
    upload: async () => {
      cut = text ? chat.partial() : ''; // read before the files change what the app last said
      if (attachments.ready(it).length) await attachments.upload(it, [there]);
      return attachments.sentNames(it);
    },
  });
  if (text && ts === null) {
    const why = sentError() || `${chat.APP()} did not take the message`;
    const home = await conversations.aim(task, 'owner');
    if (home.channel !== there.channel || home.thread !== there.thread) {
      await send({
        source: 'notice',
        to: 'you',
        task: keyOf(task),
        title,
        ...home,
        post: { md: text, note: `:no_entry: Not sent to ${who(task)}: ${why}` },
      });
    }
    ledger.move(task, it, 'failed', why);
    return;
  }
  ledger.move(
    task,
    it,
    'sent',
    cut ? `${cut} (the first part is in the chat; not sent again)`.slice(0, 300) : '',
    // the text went as messages, the files after: a failed upload lost only the files
    text ? { apart: true, ...(ts ? { msgs: [[there.channel, ts]], where: `to ${who(task)}` } : {}) } : {},
  );
  if (cut) await warnPartly(task, cut);
}

// A long text that stopped partway: the first part is in the chat and is never sent again; the owner is told how far it got.
export async function warnPartly(task: Task, how: string): Promise<void> {
  log.warn('a message went only partly:', task.thread, how);
  await postNote({
    ...(await conversations.aim(task, 'owner')),
    line: `:warning: ${how}. What is out stays; the rest was not sent again.`,
  });
}
