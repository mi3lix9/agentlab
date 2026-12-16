// Starts a task: reads its chat thread, routes it to a project, writes its first prompt and queues the turn that opens
// its chat in T3.
import * as policy from '@agentlab/core/policy';
import { firstSentence } from '@agentlab/platform/chat/text';
import { stamp } from '@agentlab/platform/utils/time';
import type { z } from 'zod';
import { CONTEXT } from '@agentlab/platform/chat/context';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat } from '@/features/channels/index.ts';
import { bridgeClient as t3, projects } from '@/features/chats/index.ts';
import { now } from '@/core/utils/clock.ts';
import { queued } from './queued.ts';
import type { Opening } from './turn-data.ts';
import { historyWith } from './history.ts';
import { COMP, config, log, notices, polls } from './host.ts';
import * as machine from './lifecycle.ts';
import { postLine, setLine, THINKING } from './lines.ts';
import * as jobs from './runner.ts';
import type { Audit, Task, ThreadMessage } from './shapes.ts';
import { key, keyOf, newTask, outboxFolderFor, save } from './state.ts';

// --- starting a task ----------------------------------------------------------------------------------------------

// elsewhere: (where, messages) of a conversation the bot can't post in; guest: who asked, if not the owner; approved:
// the owner approved the guest's ask (requests channel), the ts of that card when the thread is mirrored under it, and
// follow-ups that leave the ask come back to the owner; via: how it came, for the audit; reminder: the team reminder
// this is the reply to (the case's first message).
export async function start(
  channel: string,
  threadTs: string,
  triggerTs: string,
  text: string,
  elsewhere: [briefs.Elsewhere, ThreadMessage[]] | null = null,
  guest: string | null = null,
  approved: string | boolean = false,
  via: string | null = null,
  reminder = '',
): Promise<void> {
  const fresh = !elsewhere && threadTs === triggerTs;
  await chat.react(channel, triggerTs, 'eyes');
  const folder = outboxFolderFor(channel, threadTs);
  const dm = chat.isDm(channel);
  const read = elsewhere ? elsewhere[1] : await chat.threadMessages(channel, threadTs, triggerTs);
  // Where a private chat has topics (chat.topics) a new private message is its own task in its own topic, so the earlier
  // messages there and their files belong to other tasks and stay out of this one. (A Slack DM has no topics: the last
  // days are its conversation.)
  const ownTask = fresh && dm && chat.topics(channel);
  const msgs = ownTask ? read.filter((m) => m.ts === triggerTs) : read;
  const [lines, files] = await chat.transcript(msgs, folder);
  // An ask written in parts before the tag only exists where a tag is needed (the context table says where). In a DM
  // every message is its own ask (and already started its own task), so merging the earlier ones would redo them all. A
  // reply to its message asks in the reply alone: the words before it were said to the chat; in a person's chat they
  // were said to the person.
  const lead =
    elsewhere || !CONTEXT[chat.contextKind(channel)].mergeLead || msgs.some((m) => m.quoted)
      ? []
      : chat.leadUp(msgs, guest || chat.owner(channel), triggerTs);
  const parts = [...lead.map((m) => m.raw_text), text].map((t) => chat.ask(t, channel).trim()).filter(Boolean);
  const ask = parts.join('\n') || 'Look at this thread and handle it.';
  const chan = chat.channelName(channel);
  // A new private message is its own ask: the earlier ones in the transcript are other tasks, not its thread.
  const whereTo = await projects.route(
    'task',
    ask,
    dm && fresh ? '' : lines.join('\n'),
    '',
    chat.featureOn(chat.keyOf(channel), 'route_by_name'),
  );
  log.info('route', whereTo);
  const title = firstSentence(ask, 70).replace(/\.+$/, '');
  if (fresh) threadTs = await chat.threadFor(channel, triggerTs, title); // a new top-level message: maybe a topic
  const k = key(channel, threadTs);
  const owner = chat.owner(channel); // the owner as this conversation's app knows them
  const conversation = briefs.conversationOf(channel, threadTs, {
    thread: !fresh,
    msgs,
    ...(elsewhere ? { elsewhere: elsewhere[0] } : {}),
  });
  // the channels it may post in: this conversation's app only (an answer goes back where it was asked)
  const member = chat.channels().filter((c) => c.member && chat.keyOf(c.id) === chat.keyOf(channel));
  const asker = chat.name(guest || owner);
  const direct = Boolean(guest) && chat.staysThere(channel, config.colleagueDmsPrivate());
  let prompt = briefs.task({
    ask,
    owner: conversation.owner,
    conversation,
    lines,
    files,
    folder,
    channels: member,
    openPolls: polls.openFor(channel, threadTs),
    guest: guest ? chat.nameForAgent(guest) : null,
    people: briefs.peopleIn(msgs, owner),
    approved: Boolean(approved),
    history: fresh ? historyWith(guest || owner) : [],
    direct,
    ownTask,
    native: chat.featureOn(chat.keyOf(channel), 'native'),
    autoSettle: chat.featureOn(chat.keyOf(channel), 'auto_settle'),
  });
  prompt += instructionsFor(channel, notices.about(channel, 'task', guest, whereTo.project, ask));
  // every task starts on the standard model; only it can hand the chat on (escalate), with a reason
  const tier = 'standard';
  prompt += briefs.standardStart(folder);
  const status = await postLine(aimAt(channel, threadTs, 'asker', guest || owner), THINKING);
  if (elsewhere) via ||= `in ${briefs.elsewhereWords(elsewhere[0])}`;
  const how = audit(guest || owner, via || chat.via(channel), approved ? owner : null);
  const task = newTask(channel, threadTs, '', title, folder, triggerTs, status, whereTo, {
    audit: how,
    party: machine.partyOf(guest, null, owner),
    sending_rules: briefs.sendingFingerprint(),
  });
  if (notices.needsApproval(notices.event(task))) task.preview = true; // a routing rule: every post waits for the owner
  task.model = tier;
  machine.beginTurn(task, machine.isColleague(task) ? 'colleague' : 'owner', 'thread', guest || '');
  let opening: z.input<typeof Opening> | null = null;
  if (machine.isColleague(task) && !chat.staysThere(channel, config.colleagueDmsPrivate())) {
    const threaded = !elsewhere && threadTs !== triggerTs;
    const before = threaded ? msgs.filter((m) => Number(m.ts) < Number(triggerTs) && !lead.includes(m)) : [];
    const trigger = msgs.find((m) => m.ts === triggerTs);
    opening = {
      ask,
      where: elsewhere ? `in ${briefs.elsewhereWords(elsewhere[0])}` : how.via,
      card: typeof approved === 'string' ? approved : null,
      before,
      files: trigger?.files ?? [],
      ...(reminder ? { reminder } : {}),
    };
  }
  save();
  const { turn, turnId } = queued();
  await jobs.enqueue(
    turn,
    {
      kind: 'start',
      task: k,
      project: whereTo.project,
      title,
      message: prompt,
      tier,
      asker,
      chan,
      guest: guest ?? '',
      opening,
    },
    { jobId: turnId(k, triggerTs) },
  );
}

// The standard model hands the task on (outbox "escalate"): the same chat goes on with the default model, its next
// turn told to do the work. Once per chat; the turn goes on until that run is over (tick).
export async function escalate(task: Task, why: string): Promise<void> {
  if (task.model !== 'standard') {
    log.info('escalate ignored: already on the default model', task.thread);
    return;
  }
  task.model = 'default';
  const switched = await t3.escalate(task.thread);
  if (!switched.ok) log.info('model switch failed:', t3.replyText(switched)); // an older agent: the next turn still comes
  task.escalated = stamp();
  const res = await t3.send(task.thread, briefs.escalated(why));
  if (!res.ok) {
    delete task.escalated;
    log.info('escalation not sent:', t3.replyText(res));
    return;
  }
  log.info('escalated', task.thread, why);
  COMP.event('escalated', `To the default model: ${(task.title || '').slice(0, 80)}`, {
    task: keyOf(task),
    detail: why,
  });
  if (task.line) await setLine(task, 'thinking…', ':seedling: thinking it through…');
  save();
}

// The owner's standing instructions for new work in `conversation`, for its first prompt: the companion's, this
// app's, and those of the first instructions rule that matches.
export function instructionsFor(conversation: string, work: policy.WorkEvent): string {
  const rule = policy.first(work, notices.rules(), 'instructions');
  return briefs.instructions(
    config.instructions('companion'),
    chat.appName(conversation),
    config.instructions(chat.appOf(conversation)),
    rule ? rule.note : '',
    rule ? (rule.action.text ?? '') : '',
  );
}

// Who started a task and how, kept on it for the hub (started_by, via, approved_by).
export function audit(by: string, via: string, approvedBy: string | null = null, for_: string | null = null): Audit {
  return { by, via, approved_by: approvedBy, for: for_, at: now() };
}
