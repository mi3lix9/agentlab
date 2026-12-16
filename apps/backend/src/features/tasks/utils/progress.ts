// What a turn shows in the chat: the agent's questions and final reply, a case's reply posted by the owner's rules, and
// the thinking line's working and closing words.
import * as policy from '@agentlab/core/policy';
import { firstSentence, MESSAGE_MAX, mins, noEmoji } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { MINUTE_MS, epochMs } from '@agentlab/platform/utils/time';
import { aimAt, chat, send } from '@/features/channels/index.ts';
import type { bridgeClient as t3 } from '@/features/chats/index.ts';
import * as attachments from './attachments.ts';
import { now } from '@/core/utils/clock.ts';
import { COMP, cases, config, conversations, log, notices, posts } from './host.ts';
import * as ledger from './ledger.ts';
import * as machine from './lifecycle.ts';
import { isReview, postLine, publicThread, readByOwnerAlone, THINKING, toOf } from './lines.ts';
import type { Item, Json, Task } from './shapes.ts';
import { key, keyOf, reviewOf, save } from './state.ts';

export function questionText(item: Json): [string, Record<string, string>] {
  const out: string[] = [];
  const opts: Record<string, string> = {};
  let n = 0;
  const questions = Array.isArray(item['questions']) ? (item['questions'] as Json[]) : [];
  for (const qq of questions) {
    const header = qq['header'];
    const head = header === 'Question' ? '' : str(header);
    out.push(head ? `**${head}:** ${str(qq['question'])}` : str(qq['question']));
    const options = Array.isArray(qq['options']) ? (qq['options'] as Json[]) : [];
    for (const o of options) {
      n += 1;
      const label = str(o['label']);
      const desc = str(o['description']);
      opts[String(n)] = label;
      out.push(`${n}️⃣ **${label}**` + (desc && desc !== label ? ` — ${desc}` : ''));
    }
  }
  return [out.join('\n\n') || 'The agent is waiting for your answer.', opts];
}

// Text of the live 'thinking' line; the agent's current step is shown where only the owner reads it, never in a thread
// others read (its words reach a chat only through its outbox).
export function workingLine(task: Task, s: t3.Snapshot, at: number): string {
  const elapsed = at - epochMs(task.burst_start);
  const running = s.workers.filter(([, , r]) => r).length;
  const bits = elapsed >= MINUTE_MS ? [mins(elapsed)] : [];
  if (running) bits.push(`${running} worker${running > 1 ? 's' : ''} running`);
  const step = (task.step_from || '') < task.seen && readByOwnerAlone(task) ? firstSentence(task.latest ?? '') : '';
  return `:seedling: ${step || 'thinking…'}` + (bits.length ? `  ·  ${bits.join(' · ')}` : '');
}

// Close the thinking line where the turn showed its progress.
export async function closeLine(task: Task, end: string): Promise<void> {
  const shown = task.line;
  if (shown) {
    const elapsed = now() - shown.since;
    const n = task.workers_said || 0;
    const bits = [
      'Picked this up',
      elapsed >= MINUTE_MS ? `worked ${mins(elapsed)}` : '',
      n ? `${n} worker${n > 1 ? 's' : ''}` : '',
      end,
    ];
    const line = `:seedling: ${bits.filter(Boolean).join(' · ')}`;
    await chat.endLine(shown.ch, shown.ts, noEmoji(line), line, ledger.pending(task).length > 0, machine.inT3(task));
  }
  task.line = null;
}

function sentToColleague(task: Task): boolean {
  return ledger
    .turnItems(task)
    .some((i) => i.kind === 'message' && i.to === 'colleague' && i.state === 'sent' && !i.side);
}

const ENDS: Readonly<Record<string, string>> = { failed: "that didn't work", stopped: 'stopped' };

// A line the companion writes itself (a failure, a stop, the agent's question box), where machine.finalGoesTo says, as a
// new message (chat apps notify on new messages, not edits), recorded in the ledger. The agent's own words reach a chat
// only through its outbox. The thinking line closes after it is out, so it never says done before the line is there.
export async function reply(
  task: Task,
  md: string,
  note: string | null = null,
  outcome = 'answered below',
): Promise<void> {
  const dest = machine.finalGoesTo(task);
  const asked = outcome === 'asked you' || outcome === 'needs approval';
  let spot: [string, string | null];
  if (asked && task.case && dest !== 't3' && publicThread(task, dest)) {
    // a question for the owner, and the thread it would go to is read by others: it goes to their private thread, and
    // the thinking line there closes with a word that says nothing of it
    const to = await conversations.aim(task, 'owner');
    spot = [to.channel, to.thread];
    await closeLine(task, 'waiting');
    await cases.note(
      task,
      `**${config.NAME} → you:**\n${clip(md, 2900)}\n_${chat.replyHere(spot[0], 'Reply here')} to answer._`,
      `${config.NAME} to you about ${cases.who(task)}`,
    );
  } else if (dest === 'case' && !machine.ownersTurn(task)) {
    // a colleague's turn: they have what the agent sent them
    const told = sentToColleague(task);
    if (!told && outcome === 'failed') {
      await send({
        source: 'message',
        task: keyOf(task),
        to: toOf(task),
        title: "That didn't work",
        ...(await conversations.aim(task, 'asker', { at: 'thread' })),
        post: { md: `:x: That didn't work. ${chat.name(chat.owner(task.channel))} has the details.` },
      });
    }
    await closeLine(task, told ? 'replied ↓' : (ENDS[outcome] ?? 'done'));
    const home = await conversations.aim(task, 'owner');
    spot = [home.channel, home.thread];
    const nothing = told
      ? ''
      : `\n_Nothing was sent to ${cases.who(task)} this turn. ` +
        `${chat.replyHere(spot[0], 'Reply here')} to tell ${config.NAME} what to send._`;
    await cases.note(
      task,
      `**${config.NAME} → you:**\n${clip(md, 2900)}${nothing}`,
      `${config.NAME} to you about ${cases.who(task)}`,
    );
  } else {
    const r = reviewOf(task);
    if (isReview(task)) md = `:mag: **[${r.id ?? ''}](${r.url ?? ''})**\n${md}`; // reviews of a batch share its thread
    const to = await conversations.aim(task, 'asker', { person: machine.turn(task).who || undefined });
    spot = [to.channel, to.thread];
    await send({
      source: 'message',
      task: keyOf(task),
      to: toOf(task),
      title: firstSentence(noEmoji(md), 300) || 'Reply',
      ...to,
      post: { md, note },
    });
    await closeLine(task, `${outcome} ↓`);
  }
  const kind: policy.NoticeKind = asked ? 'question' : outcome === 'failed' ? 'failed' : 'finished';
  await notices.point(kind, task, spot, `${config.NAME}: ${firstSentence(task.title || 'your task', 80)} · ${outcome}`);
  ledger.add(task, 'final', 'sent', {
    to: dest,
    label: dest === 'case' ? 'you' : '',
    text: clip(md, 2900),
    question: asked,
  });
}

// A turn ended after its follow-up with nothing sent to anyone: where only the owner reads (their DM, a case's private
// thread) one code-written line says so, never the agent's words; nowhere else.
export async function silentNote(task: Task): Promise<void> {
  const md = ':speech_balloon: Finished without a reply. Open the chat in T3 to see why.';
  if (machine.finalGoesTo(task) === 'case') await cases.note(task, md);
  else if (readByOwnerAlone(task)) {
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title: 'Finished without a reply',
      ...(await conversations.aim(task, 'owner')),
      post: { md },
    });
  }
}

// The turn ended on a question box answered by a plain message: its question goes to the chat with its numbered options
// (the agent's deliberate question tool, not its last words), unless it was posted when it was asked.
export async function askBox(task: Task, boxes: Json[], foot: string): Promise<void> {
  if (ledger.turnItems(task).some((i) => i.kind === 'final' && i.question)) return;
  const questions = boxes.flatMap((b) => (Array.isArray(b['questions']) ? (b['questions'] as Json[]) : []));
  const [body, opts] = questionText({ questions });
  task.options = opts;
  await reply(task, body, [howToAnswer(task, opts), foot].filter(Boolean).join(' · '), 'asked you');
}

const HERE: ReadonlySet<string> = new Set(['thread', 'owner', 'colleague', 'requester']);

// The turn ended after the agent handed something over: the thinking line closes (pointing down at what came to the
// task's own threads), the owner is pointed to it, and a post rule that matches offers the last of it on.
export async function closeAnswered(task: Task): Promise<void> {
  const here = ledger.turnItems(task).filter((i) => i.kind === 'message' && i.state === 'sent' && HERE.has(i.to ?? ''));
  const last = here.at(-1);
  if (!last) {
    await closeLine(task, 'done');
    return;
  }
  await closeLine(task, here.some((i) => i.to === 'colleague') ? 'replied ↓' : 'answered ↓');
  const to =
    machine.finalGoesTo(task) === 'case'
      ? await conversations.aim(task, 'owner')
      : await conversations.aim(task, 'thread');
  const spot: [string, string | null] = [to.channel, to.thread];
  await notices.point(
    'finished',
    task,
    spot,
    `${config.NAME}: ${firstSentence(task.title || 'your task', 80)} · answered`,
  );
  const toThread = here.findLast((i) => i.to === 'thread'); // only what came to this thread is offered on, never a private word
  if (toThread?.text) await postByRule(task, toThread.text);
}

// A guest mention's conversation moves to a new thread in the asker's private chat with the bot: the message opens it,
// the reply to the mention says so, and the task (same T3 chat, same turn) lives on in the new thread.
export async function moveToPrivate(task: Task, it: Item): Promise<void> {
  const oldChannel = task.channel;
  const oldKey = keyOf(task);
  const who = machine.party(task).user;
  const text = it.text ?? '';
  const opened = await conversations.openAsker(task, text);
  if ('why' in opened) {
    ledger.move(task, it, opened.state, opened.why);
    return;
  }
  const { dm, thread, ts } = opened;
  const there = aimAt(dm, thread, 'asker', who);
  if (attachments.ready(it).length) await attachments.upload(it, [there]);
  await closeLine(task, 'continued in private');
  await chat.turnEnded(oldChannel, task.trigger_ts, `↪️ ${chat.name(who)}: continued in private.`, 'answered');
  chat.guestClosed(oldChannel); // a later mention there starts a task of its own
  // the task keeps its key (jobs, cards and polls that name it stay valid); taskIn finds it by its new thread
  Object.assign(task, { key: oldKey, moved: true, channel: dm, thread_ts: thread, trigger_ts: ts });
  task.line = await postLine(there, THINKING);
  save();
  ledger.move(task, it, 'sent', '', { where: 'in a new private thread', msgs: [[dm, ts]] });
  log.info('moved', oldKey, '->', key(dm, thread));
  COMP.sent({
    source: 'message',
    task: keyOf(task),
    to: chat.name(who),
    title: `Moved to a private thread with ${chat.name(who)}`,
    text,
    files: attachments.sentNames(it),
    link: chat.messageLink(dm, ts),
    channel: dm,
    ts,
    thread,
  });
}

// A post rule that matches this work: the turn's result is offered to its channel too, as a ledger message the owner
// previews like any post elsewhere (posts.offer).
async function postByRule(task: Task, md: string): Promise<void> {
  const rule = policy.first(notices.event(task), notices.rules(), 'post');
  if (!rule) return;
  const channel = rule.action.channel ?? '';
  if (!chat.KEYS.includes(chat.keyOf(channel))) {
    log.info('post rule left out: no app for', channel); // its app was taken off since
    return;
  }
  const it = ledger.add(task, 'message', null, {
    to: 'channel',
    label: chat.channelRef(channel),
    text: clip(md, MESSAGE_MAX),
    files: [],
  });
  await posts.offer(task, it);
}

export function howToAnswer(task: Task, opts: Record<string, string>): string {
  const ch = task.channel;
  const dm = chat.isDm(ch);
  const any = Object.keys(opts).length > 0;
  let how: string;
  if (chat.repliesOnly(ch)) {
    how = 'Reply to this message ' + (any ? 'with a number or in your own words.' : 'to answer.');
  } else if (any) {
    how = dm ? 'Reply with a number or in your own words.' : 'Tag me with a number or your own words.';
  } else {
    how = dm ? 'Reply in this thread.' : 'Tag me in this thread to answer.';
  }
  const r = reviewOf(task);
  return how + (isReview(task) ? ` If other reviews here ask too, start with #${r.number ?? ''}.` : '');
}

function clip(md: string, limit: number): string {
  if (md.length <= limit) return md;
  const cut = md.slice(0, limit);
  const nl = cut.lastIndexOf('\n');
  return `${nl >= 0 ? cut.slice(0, nl) : cut}\n…`;
}
