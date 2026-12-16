// What a person says to a task already running: a follow-up for its chat, or a side question answered on the side.
import { basename } from 'node:path';
import { firstSentence, mins, noEmoji, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { epochMs } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { chat, note, send } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import * as attachments from './attachments.ts';
import { now } from '@/core/utils/clock.ts';
import { queued } from './queued.ts';
import { cases, config, conversations, errands, isOwner, polls, posts } from './host.ts';
import * as ledger from './ledger.ts';
import * as machine from './lifecycle.ts';
import { publicThread, quiet, readByOwnerAlone, toOf } from './lines.ts';
import * as jobs from './runner.ts';
import type { Json, Message, Place, Task } from './shapes.ts';
import { keyOf, save } from './state.ts';

const STATUS_ASK = new RegExp(
  String.raw`\b(status|progress|eta|update me|any updates?|an update|how(?:'s| is) it going|how far` +
    String.raw`|where (?:are|r) (?:we|you|u)|where(?:'s| is) it at|done yet|finished yet` +
    String.raw`|what(?:'s| are you| r u) (?:doing|working on|up|happening|going on)|what(?:'s| is) going on` +
    String.raw`|still (?:working|going|on it))\b`,
  'i',
);
const INSTRUCTION =
  /^\W*(fix|add|change|update|remove|make|move|rename|check|look|use|set|try|run|open|create|delete|revert|test)\b/i;
const POLL_WORDS = /\b(poll|vote|votes|voting)\b/i;
const BTW = /^\s*\/?btw\b[\s,:.-]*/i;
const ONLY_UPDATE = /^\W*(?:any\s+)?(?:updates?|news)\W*$/i; // "updates?" alone; not "push the updates"

// A short "how's it going?", not an instruction mentioning status ("fix the status badge").
export function isStatusAsk(msg: string): boolean {
  if (ONLY_UPDATE.test(msg)) return true;
  const words = msg.split(/\s+/).filter(Boolean);
  return words.length <= 8 && !INSTRUCTION.test(msg) && STATUS_ASK.test(msg);
}

// Answered on the side from the chat's record, never by the chat: a status ask, or anything starting with btw.
export function isSideQuestion(msg: string): boolean {
  return isStatusAsk(msg) || (BTW.test(msg) && Boolean(msg.replace(BTW, '').trim()));
}

// In a private case, anyone but the owner hears only what the agent chooses to send them: never a summary the
// companion makes from the chat's record, which is the agent's work for the owner.
export function keepsPrivate(task: Task, by: string): boolean {
  return !isOwner(by) && machine.caseMode(task) === 'private';
}

// Answer a side question with the quick model from the chat's record, without messaging the chat, at `place`: where
// it was asked. `lead`: a line before the answer. Falls back to the plain status summary (to just `lead`, if given).
export async function sideReply(
  task: Task,
  question: string,
  ts: string,
  place: Place,
  lead = '',
  by: string = chat.owner(task.channel),
): Promise<void> {
  question = question.replace(BTW, '').trim() || question;
  // where the owner doesn't read alone, the quick model never sees their private messages to the chat
  const shared = !readByOwnerAlone(task, place);
  const res = await t3.triage(briefs.sideAnswer(question, await t3.digest(task.thread, { shared })));
  let text = res.ok ? res.text.trim() : '';
  if (!text && !lead) {
    await statusReply(task, ts, place);
    return;
  }
  text = lead && text ? `${lead} Right now: ${text}` : lead || text;
  await send({
    source: 'message',
    task: keyOf(task),
    to: toOf(task),
    title: firstSentence(noEmoji(text), 150),
    ...(await conversations.aim(task, 'asker', { person: by, at: place })),
    post: { md: text, note: "Side answer · the agent wasn't interrupted" },
  });
  if (task.case) {
    // recorded for the case; it went where it was asked, not through the outbox
    const to = place === 'thread' && machine.isColleague(task) ? 'colleague' : 'owner';
    ledger.add(task, 'message', 'sent', { to, label: to === 'colleague' ? cases.who(task) : '', text, side: true });
  }
  task.seen_ts = ts; // keeps the question out of sinceLast
  save();
}

// A new message for the task's chat, written at `place`: it is answered there. by: who wrote it (null: the owner);
// decision: the owner's Approve / Reject passed on to the agent, not a message anyone typed. answer: the chat app a
// person wrote on, answering a message the task sent them (`ts` is that app's, not the task's chat's). check: vacation
// mode's check sent a draft back: nobody wrote it, so it is neither the owner's word (not recorded or traced as theirs, it
// replaces nothing held for them) nor a message to answer; the turn it starts is still the owner's when they asked for the
// reply. Side questions are answered on the side, where they were asked, and start no turn. The message goes to T3 as a
// turn job.
export async function followUp(
  task: Task,
  text: string,
  files: Json[] | null,
  ts: string,
  place: Place,
  by: string | null = null,
  decision = false,
  answer: string | null = null,
  check = false,
): Promise<void> {
  const ch = task.channel;
  let msg = chat.ask(text).trim();
  const m = /^\s*([1-9])\s*[.)]?\s*$/.exec(msg);
  const pickedOption = m?.[1] ? task.options[m[1]] : undefined;
  const picked = pickedOption !== undefined;
  if (pickedOption !== undefined) msg = pickedOption; // "1" picks option 1 of the last question
  const who = by || chat.owner(ch);
  const other = !isOwner(who);
  if (other && answer === null && !task.case && machine.party(task).kind === 'owner') {
    const startedBy = task.audit?.by;
    // a review a colleague asked for (never in a group whose asks stay in it)
    if (startedBy && !isOwner(startedBy) && !chat.staysThere(ch, config.colleagueDmsPrivate()))
      await cases.openLate(task, who, text);
  }
  const typed = !decision && !check; // someone wrote it
  if (task.case && (place === 'thread' || place === 'source') && typed && answer === null) {
    cases.heard(task, who, text, files ?? [], { ts }); // everyone's
  }
  const priv = keepsPrivate(task, who);
  if (answer === null && typed && isSideQuestion(msg) && !files?.length && !picked && !priv) {
    await sideReply(task, msg, ts, place, '', who);
    return;
  }
  // the owner's own words to the agent make a reply held for them stale
  if (!other && typed && answer === null) await errands.replaceHeldReply(task, 'you told the agent something new');
  const colleague = other && machine.isColleague(task) && who === machine.party(task).user;
  if (colleague && machine.ownersTurn(task)) {
    cases.queue(task, { by: who, text, files, ts }); // the owner is talking to the agent: theirs comes next
    return;
  }
  const conversation = briefs.conversationOf(ch, task.thread_ts, { thread: true, msgs: [] });
  const owner = conversation.owner;
  const folder = task.outbox;
  const got = await attachments.fetched(files ?? [], folder);
  const paths = got.filter((a) => a.path).map((a) => `${config.AGENT_FILES}/${folder}/${basename(a.path)}`);
  const missing = got.filter((a) => !a.path).map((a) => `${a.name} (${a.note})`);
  // a batch thread mixes reviews; an answer from another app has no thread messages between
  const [between, more] = quiet(task) || answer !== null ? [[], []] : await sinceLast(task, ts, folder, place);
  if (between.length) paths.push(...more);
  // the sending rules changed since the agent was told (or it never was, an old task): said once, then remembered; a
  // review's chat never sends anything and was never told them
  const rules = task.review ? '' : briefs.sendingUpdate(task.sending_rules, folder, owner);
  const inPrivateCase = machine.caseMode(task) === 'private';
  msg = briefs.followUp({
    text: msg,
    speaker: !check && (machine.party(task).kind !== 'owner' || other) ? chat.nameForAgent(who) : null,
    conversation,
    owner,
    answer: answer === null ? null : { who: chat.nameForAgent(who), app: answer },
    reminder: colleague && task.case?.head === 'card', // stay within the approved ask
    colleague: colleague && inPrivateCase ? { guest: chat.nameForAgent(who) } : null,
    ownerIn: !other && typed && place === 'thread' && inPrivateCase ? { guest: cases.whoForAgent(task) } : null,
    publicSource:
      other && typed && answer === null && !(colleague && inPrivateCase) && publicThread(task, place)
        ? { guest: chat.nameForAgent(who) }
        : null,
    between,
    files: paths,
    missing,
    sent: posts.sentList(task),
    openPolls: polls.openFor(ch, task.thread_ts),
    pollWords: POLL_WORDS.test([msg, ...between, ...paths].join('\n')),
    rules,
  });
  if (rules) {
    task.sending_rules = briefs.sendingFingerprint();
    save();
  }
  if (answer === null && !check) await chat.react(ch, ts, 'eyes');
  const k = keyOf(task);
  const { turn, turnId } = queued();
  // an answer keeps the task's own place in its thread (`ts` is another app's); its job is told apart by that ts
  const turnTs = answer === null ? ts : task.seen_ts || task.trigger_ts;
  const jobTs = check ? `${ts}-check` : decision ? `${ts}-decision` : answer === null ? ts : `${ts}-answer`;
  await jobs.enqueue(
    turn,
    { kind: 'send', task: k, ts: turnTs, text: msg, place, by: who, other, decision, check, private: priv },
    { jobId: turnId(k, jobTs) },
  );
}

// More words for a running or finished task's chat from the person it answers, written elsewhere than its thread (vacation
// mode: the sender writes again before the reply went): the agent reads them as that person's. `ts`: the message's.
export async function passOn(task: Task, text: string, ts: string, by: string): Promise<void> {
  const k = keyOf(task);
  const { turn, turnId } = queued();
  await jobs.enqueue(
    turn,
    { kind: 'send', task: k, ts, text, place: 'thread', by, other: true, decision: false, private: false },
    { jobId: turnId(k, `${ts}-more`) },
  );
}

// A person's answer, on any chat app, to a message this task sent them: shown to the owner where the task is, then
// handed to the agent as theirs (never as the owner's word).
export async function answered(task: Task, msg: Message): Promise<void> {
  const app = chat.appLabel(chat.appOf(msg.channel));
  const said = msg.text.trim() || (msg.files.length ? '(files only)' : '');
  await note({
    ...(await conversations.aim(task, 'owner')),
    line: `:speech_balloon: **${chat.name(msg.user ?? '')}** answered on ${app}:\n${quote(said)}`,
  });
  await followUp(task, msg.text, msg.files.length ? msg.files : null, msg.ts, 'thread', msg.user, false, app);
}

// Transcript of thread messages since the last one acted on, up to `ts` (in the thread the case came from for `source`).
export async function sinceLast(
  task: Task,
  ts: string,
  folder: string,
  place: Place = 'thread',
): Promise<[string[], string[]]> {
  const seen = task.seen_ts || task.trigger_ts;
  const [ch, thread] = place === 'source' ? conversations.at(task, place) : [task.channel, task.thread_ts];
  const msgs = await chat.threadMessages(ch, thread, ts, seen); // from `seen`: a long thread's tail
  return chat.transcript(
    msgs.filter(
      (x) => x.quoted === true || x.replied === true || (Number(seen) < Number(x.ts) && Number(x.ts) < Number(ts)),
    ),
    folder,
  );
}

// Answer "status?" from T3's record without messaging the busy chat, at `place`: where it was asked.
export async function statusReply(task: Task, ts: string, place: Place): Promise<void> {
  const tid = task.thread;
  const s = await t3.snapshot(tid, task.burst_start || '');
  const rec = await t3.record(tid);
  const since = rec.open_since ? ` for ${mins(now() - epochMs(rec.open_since))}` : '';
  const out = [`:hourglass_flowing_sand: **Still working${since}.**`];
  const last = rec.last_answer;
  if (last && readByOwnerAlone(task, place)) out.push(`Latest: ${firstSentence(last, 300)}`); // the agent's words, for the owner only
  const running = s.workers.filter(([, , r]) => r).map(([, t]) => t || 'a worker');
  const done = s.workers.filter(([, , r]) => !r);
  if (running.length) {
    out.push(
      `:jigsaw: Workers running: ${running.slice(0, 6).join(', ')}` + (done.length ? ` (${done.length} finished)` : ''),
    );
  }
  for (const pr of s.prs) {
    if (pr['url']) out.push(`:link: [PR #${str(pr['number'])}](${str(pr['url'])})`);
  }
  if (s.requests.length) out.push(":question: It's waiting on your answer to a question above.");
  await send({
    source: 'message',
    task: keyOf(task),
    to: toOf(task),
    title: `Still working${since}`,
    ...(await conversations.aim(task, 'asker', { at: place })),
    post: { md: out.join('\n\n'), note: "Status from T3 · the agent wasn't interrupted" },
  });
  task.seen_ts = ts; // keeps the "status?" out of sinceLast
  save();
}
