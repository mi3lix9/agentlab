// Errands: work done as the owner for someone who asked them, run from a thread in the owner's DM; owner-only buttons.
//
// Errands themselves are Slack-only (chat.actsAsOwner: the owner's user token finds them; start, closeHead and
// sendToRequester use the Slack transport, slack-ref.ts). The owner's cards here (approvals, replies, credentials)
// serve every task with a colleague, on any chat app, through chat.
import { plural } from '@agentlab/core/text-rules';
import { defineJob, handle, type Resume } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { z } from 'zod';
import * as cases from './cases.ts';
import * as vacationReply from './vacation-reply.ts';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat, note, send, slack, upload, type Aim } from '@/features/channels/index.ts';
import { conversations, type HeadFacts, type Phase } from '@/features/conversations/index.ts';
import { COMP, config, dryRun, log, ownerIn } from '@/core/companion-config.ts';
import { gate, notices } from '@/features/outbox/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { bridgeClient as t3, projects } from '@/features/chats/index.ts';
import {
  attachments,
  buttons,
  key,
  keyOf,
  later,
  jobs,
  ledger,
  machine,
  newTask,
  save,
  taskOf,
  tasking as tasks,
  type Button,
  type Item,
  type Json,
  type Outcome,
  Request,
  type Route,
  type Task,
} from '@/features/tasks/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { say } from '@agentlab/platform/chat/when';
import { errorText } from '@agentlab/platform/utils/text';
import { SECOND_MS } from '@agentlab/platform/utils/time';

// Post a card for the owner; its ts. Throws when the app refuses it.
async function card(
  task: Task,
  to: Aim,
  text: string,
  md: string,
  note: string,
  items: readonly Button[],
): Promise<string> {
  const sent = await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: text,
    ...to,
    post: { md, note, buttons: items, previews: true },
  });
  return chat.must(sent, 'the card');
}

// One decision on a task at a time (Python held the state lock): a double tap waits for the first, then finds the
// card decided.
const deciding = new Map<string, Promise<void>>();

function serial(k: string, fn: () => Promise<void>): Promise<void> {
  const run = (deciding.get(k) ?? Promise.resolve()).then(fn, fn);
  const kept = run.catch(() => {});
  deciding.set(k, kept);
  void kept.then(() => {
    if (deciding.get(k) === kept) deciding.delete(k);
  });
  return run;
}

// The conversation around a request (read with the owner's token) as lines, and its files downloaded into `folder`.
export async function gather(p: Request, folder: string): Promise<[string[], string[]]> {
  const s = slack();
  let msgs: Json[] = [];
  try {
    if (p.thread_ts) {
      const res = await s.ownerClient().conversations.replies({ channel: p.ch, ts: p.thread_ts, limit: 60 });
      msgs = (res.messages ?? []) as Json[];
    } else {
      const res = await s
        .ownerClient()
        .conversations.history({ channel: p.ch, latest: p.ts, inclusive: true, limit: 15 });
      msgs = ((res.messages ?? []) as Json[]).toReversed();
    }
  } catch (error) {
    log.warn('request context failed:', errorText(error));
  }
  const [lines] = await s.transcript(msgs.map((m) => s.threadMessage(m)));
  return [lines, await chat.download(p.files, folder)]; // the channels service holds the app's tokens
}

// --- starting a case --------------------------------------------------------------------------------------------------

// A case's start (errand or vacation reply) is a job: a failed one shows on its head card with Retry and in Needs you.
export const CASES_QUEUE = 'cases';

// A message that joined a case: its task's key, and the reply that had gone to the sender (null: none had).
const Joined = z.object({ task: z.string(), sent: z.string().nullable() });
export type Joined = z.output<typeof Joined>;

export const CaseStart = z.object({
  request: Request,
  what: z.string().default(''), // an errand: what triage said it is
  head: z.string().default(''), // the head card in the owner's DM, once posted (the checkpoint a retry takes up)
  thread: z.string().default(''), // the agent's chat, once started (a retry never starts another)
  joined: Joined.nullable().default(null), // vacation mode: the case the message joined, once it was recorded there
});
export type CaseStart = z.output<typeof CaseStart>;

const whoOf = (d: CaseStart): string => chat.name(d.request.user);
const askedOf = (d: CaseStart): string => firstSentence(d.request.texts.join('\n').trim(), 60);

export const errandJob = defineJob({
  queue: CASES_QUEUE,
  name: 'errand',
  schema: CaseStart,
  title: (d) => `Start on ${whoOf(d)}'s request: ${askedOf(d)}`,
});

export const vacationJob = defineJob({
  queue: CASES_QUEUE,
  name: 'vacation-reply',
  schema: CaseStart,
  title: (d) => `Reply to ${whoOf(d)} while you are away: ${askedOf(d)}`,
});

// A start whose worker went away: once the agent's chat is started it only follows up from its checkpoints (a retry never
// starts another chat), so no restart counts against it; before that it starts over, counted.
export const resumeStart = (d: CaseStart): Resume => (d.thread ? 'continues' : 'again');

// What a case's start has done so far (the head card's ts, the agent's chat); `keep` saves it in the job for a retry.
export interface Head {
  ts: string;
  thread: string;
  joined: Joined | null;
  keep: () => Promise<void>;
}

// The owner's private chat in Slack, where errands are run (what the resolver says of it).
const slackDm = (): string => conversations.ownerAim({ app: 'slack' }).channel;

export const noHead = (): Head => ({ ts: '', thread: '', joined: null, keep: () => Promise.resolve() });

// The head card in the owner's DM: posted the first time, and set back to working when a retry takes it up again.
export async function postHead(head: Head, facts: HeadFacts): Promise<string> {
  const fresh = !head.ts;
  const opening = { dm: slackDm(), ts: head.ts };
  await conversations.update(opening, facts);
  head.ts = opening.ts;
  if (fresh) await head.keep();
  return head.ts;
}

const lastTry = (job: Job): boolean => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

// Run a case's start; a throw is said on the head card (Retry once out of tries) and fails the job; `failed` logs the last.
export async function running(
  d: CaseStart,
  job: Job,
  begin: (head: Head) => Promise<void>,
  failed: (why: string) => void,
  shown: (phase: Phase, status: HeadFacts['status']) => HeadFacts, // the head card as it reads in `phase`
): Promise<void> {
  const head: Head = {
    ts: d.head,
    thread: d.thread,
    joined: d.joined,
    keep: async () => {
      await job.updateData({ ...d, head: head.ts, thread: head.thread, joined: head.joined });
    },
  };
  // once the case is tracked the start is done: what fails after that is the case's own, never a second start
  const tracked = (): boolean => head.ts !== '' && taskOf(key(slackDm(), head.ts)) !== undefined;
  if (tracked()) return;
  try {
    await begin(head);
  } catch (error) {
    const why = errorText(error);
    if (tracked()) {
      log.warn('a case was started, but its start failed after:', why);
      return;
    }
    const last = lastTry(job);
    if (last) failed(why);
    if (head.ts) {
      const line = last
        ? `I couldn't start on this: ${why}. Nothing was sent to ${whoOf(d)}. Retry runs it again with the same messages.`
        : `I couldn't start on this yet (${why}). Trying again.`;
      const retry: Button[] = last ? [['case_retry', 'Retry', job.id ?? '', 'primary']] : [];
      const facts = shown(last ? 'failed' : 'stalled', { at: say(), why: line.slice(0, 600) });
      await conversations.update({ dm: slackDm(), ts: head.ts }, facts, retry);
    }
    throw error;
  }
}

// The Retry on a failed start's card: the same job the owner's Needs you Retry runs again.
async function retryStart(a: { value: string; channel: string; ts: string }): Promise<void> {
  try {
    await jobs.retry(CASES_QUEUE, a.value, 'owner');
  } catch (error) {
    log.warn('retry of a case start failed:', errorText(error));
    await note({
      ...aimAt(a.channel, a.ts, 'owner'),
      line: `:warning: Couldn't retry it: ${errorText(error)}`,
    });
  }
}

jobs.register(
  handle(
    errandJob,
    (d, job) =>
      running(
        d,
        job,
        (head) => begin(d.request, d.what, head),
        (why) => {
          COMP.event('failed', `Could not start errand for ${whoOf(d)}`, { detail: why, ok: false });
        },
        (phase, status) => errandFacts(d.request, d.what, phase, status),
      ),
    resumeStart,
  ),
);

// p: the request: ch, ts, thread_ts, user (who asked), im, texts, files, tagged.
export async function start(p: Request, what = ''): Promise<void> {
  await jobs.enqueue(errandJob, { request: p, what });
}

const howOf = (p: Request): string => (p.tagged ? 'asked you' : p.im ? 'DMed you' : 'mentioned you');

// The head card of an errand for this request, as it reads in `phase`.
function errandFacts(p: Request, what: string, phase: Phase, status: HeadFacts['status'] = {}): HeadFacts {
  const link = slack().permalink(p.ch, p.ts);
  return {
    kind: 'errand',
    me: config.NAME,
    who: slack().name(p.user),
    verb: howOf(p),
    topic: what,
    ask: p.texts.join('\n').trim(),
    links: link ? { source: link } : {},
    phase,
    status: { at: say(), ...status },
  };
}

async function begin(p: Request, what: string, head: Head): Promise<void> {
  const s = slack();
  const who = s.name(p.user);
  const ch = p.ch;
  const asked = p.texts.join('\n').trim();
  const link = s.permalink(ch, p.ts);
  const how = howOf(p);
  const dm = slackDm();
  const card = await postHead(head, errandFacts(p, what, 'drafting'));
  const folder = `req-${ch}-${p.ts.replace('.', '')}`;
  const [lines, files] = await gather(p, folder);
  const owner = s.name(ownerIn('slack'));
  const title = `${who}: ${firstSentence(asked, 60)}`;
  const whereTo = await projects.route('errand');
  let prompt = briefs.errand(who, how.replace('you', owner), owner, asked, lines, files, folder);
  prompt += tasks.instructionsFor(dm, notices.about(ch, 'errand', p.user, whereTo.project, asked));
  if (!head.thread) {
    // the request names the chat, so a start repeated after a lost answer gets the one the first opened
    const [started, err] = await chatState.open(
      { type: 'task', key: key(dm, card) },
      whereTo.project,
      title,
      prompt,
      `errand-${folder}`,
    );
    if (!started) throw new Error(err);
    head.thread = started;
    await head.keep(); // a retry goes on from here, never starting another chat
  }
  const tid = head.thread;
  await track(p, dm, card, tid, title, folder, link, whereTo, '', what);
}

// Register an errand's chat as a task in the owner's DM thread.
export async function track(
  p: Request,
  dm: string,
  head: string,
  tid: string,
  title: string,
  folder: string,
  link: string,
  whereTo: Route,
  via = '',
  what = '',
): Promise<void> {
  const line = await tasks.postLine(aimAt(dm, head, 'owner'), tasks.THINKING);
  const task = newTask(dm, head, tid, title, folder, head, line, whereTo, {
    party: machine.partyOf(null, p.user),
    sending_rules: briefs.sendingFingerprint(),
    audit: tasks.audit(
      p.tagged ? ownerIn('slack') : p.user,
      via || (p.tagged ? 'by your tag on their message' : 'noticed in team mode'),
      null,
      p.user,
    ),
    source: link,
    source_ch: p.ch,
    source_im: p.im,
    source_thread: p.thread_ts || (p.im ? null : p.ts),
    ...(what ? { what } : {}),
  });
  machine.openCase(task, 'errand', { ch: dm, ts: head }); // the errand's thread is the owner's: no copy
  machine.beginTurn(task, 'colleague', 'thread', p.user);
  // a reply to a team reminder: the reminder is the case's first message
  if (p.reminder) {
    ledger.add(task, 'message', 'sent', { to: 'colleague', label: chat.name(p.user), text: p.reminder, first: true });
  }
  cases.heard(task, p.user, p.texts.join('\n'), p.files, { first: !p.reminder });
  log.info('errand started for', p.user, tid);
  COMP.event('started', title, { task: key(dm, head), detail: `errand for ${chat.name(p.user)}` });
}

// Mark the errand's head message ended, with how (the conversations feature builds it, as at every phase).
export async function closeHead(task: Task, phase: Phase, status: HeadFacts['status']): Promise<void> {
  if (machine.party(task).kind !== 'errand') return;
  try {
    await conversations.closeErrand(task, status, phase);
  } catch (error) {
    log.warn('close head failed:', errorText(error));
  }
}

function approvalButtons(taskKey: string): Button[] {
  return [
    ['errand_approve', 'Approve', taskKey, 'primary'],
    ['errand_reject', 'Reject', taskKey, null],
  ];
}

// Take the buttons off a card, with `line` saying why.
async function closeCard(task: Task, it: Item, line: string): Promise<void> {
  await buttons.updateCard(task, it, it.card?.ts ?? '', line, line);
}

// A ledger approval -> owner-only Approve / Reject where the owner follows the task. It replaces any approval still
// waiting; the files it would send are shown with it.
export async function askApproval(task: Task, it: Item, box: string | null = null): Promise<void> {
  const who = cases.who(task);
  const k = keyOf(task);
  const action = it.action ?? '';
  for (const old of ledger.pending(task, 'approval')) {
    await closeCard(task, old, ':arrows_counterclockwise: Replaced by a newer request below');
    ledger.move(task, old, 'replaced', `replaced by a newer request: ${action}`.slice(0, 300));
  }
  const link = machine.isColleague(task) ? chat.permalink(task.channel, task.thread_ts) : '';
  const md =
    `:raised_hand: **Approve?** ${action}\n\n${it.details ?? ''}` +
    (it.reply ? `\n\n**Then reply to ${who}:**\n${quote(it.reply)}` : '') +
    (link ? `\n\n[Open ${who}'s thread](${link})` : '');
  const to = await notices.place('approval', task);
  const ts = await card(
    task,
    to,
    `Approve? ${firstSentence(action, 150)}`,
    md,
    `Asked by ${who}. Nothing has changed yet.`,
    approvalButtons(k),
  );
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: to.channel, ts }, md });
  if (box && it.files?.length) {
    const [ok, refused] = gate.files(box, it.files);
    if (ok.length) {
      await upload(
        to,
        ok,
        `:mag: Preview: ${plural(ok.length, 'file')} that will go out if you approve` +
          (refused.length ? ` (${refused.length} would be held back: ${refused.join(', ')})` : ''),
      );
    }
  }
  COMP.event('approval', `Asked you to approve: ${action}`.slice(0, 200), { task: k, detail: `for ${who}` });
}

// The agent takes back the approval waiting (it learned more, or was told to hold).
export async function withdraw(task: Task, why: string): Promise<void> {
  const it = ledger.pending(task, 'approval').at(-1);
  if (!it) {
    log.info('withdraw: no approval is waiting', keyOf(task));
    return;
  }
  await closeCard(task, it, `:leftwards_arrow_with_hook: Withdrawn by ${config.NAME}: ${why || 'no reason given'}`);
  ledger.move(task, it, 'withdrawn', why);
  COMP.event('withdrawn', `Withdrew the approval request: ${it.action ?? ''}`.slice(0, 200), {
    task: keyOf(task),
    detail: why,
  });
}

// What waits on the owner for this sender (a reply to send; in the sender's own errand also an approval) is made stale by a
// newer message from them: its card loses its buttons and it is replaced, so Needs you no longer offers it. What waits for
// another sender, or for the owner's own work in a case that is not the sender's errand, stays. One decision at a time, so a
// tap meanwhile finds it decided.
export function replaceWaiting(task: Task, user: string, why: string): Promise<void> {
  return serial(keyOf(task), async () => {
    const own = vacationReply.isVacation(task) && task.party?.user === user;
    for (const it of ledger.pending(task)) {
      const toSender = it.kind === 'message' && it.to === 'requester' && vacationReply.askerOf(task, it) === user;
      if (it.state !== 'awaiting_owner' || !(toSender || (own && it.kind === 'approval'))) continue;
      await closeCard(task, it, `:arrows_counterclockwise: Replaced: ${why}`);
      ledger.move(task, it, 'replaced', why);
      if (toSender && vacationReply.applies(task, it)) vacationReply.unheld(task, user);
    }
  });
}

// The owner's Approve / Reject on `card`; a card no longer waiting (replaced, withdrawn, decided) decides nothing.
export function decide(task: Task, k: string, approved: boolean, card: string): Promise<void> {
  return serial(k, async () => {
    const it = ledger.onCard(task, card);
    if (it?.kind !== 'approval' || it.state !== 'awaiting_owner') return;
    await buttons.updateCard(
      task,
      it,
      card,
      approved ? 'approved' : 'rejected',
      (approved ? ':white_check_mark: Approved' : ':x: Rejected') + ` by you at ${say()}`,
    );
    ledger.move(task, it, approved ? 'approved' : 'rejected');
    const who = cases.who(task);
    const owner = chat.nameForAgent(ownerIn('slack'));
    let msg: string;
    if (approved) {
      if (it.reply && machine.party(task).kind === 'errand') {
        // sent once the agent has made the change
        const r = ledger.add(task, 'message', null, {
          to: 'requester',
          label: who,
          text: it.reply,
          after: 'turn',
          ref: it.id,
        });
        ledger.move(task, r, 'approved', `with approval ${it.id}`);
      }
      msg = briefs.decision({ answer: 'approved', owner, action: it.action ?? '' });
    } else {
      msg = briefs.decision({ answer: 'rejected', owner, who: cases.whoForAgent(task) });
      await closeHead(task, 'done', { ended: 'rejected' });
    }
    COMP.event(approved ? 'approved' : 'rejected', `You ${it.state}: ${it.action ?? ''}`.slice(0, 200), { task: k });
    save();
    later('the decision to the agent', () => tasks.followUp(task, msg, null, card, 'thread', null, true));
  });
}

// Messages approved to go once the turn is over: sent if it completed, else failed.
export async function afterTurn(task: Task, completed: boolean): Promise<void> {
  for (const it of ledger.items(task)) {
    if (it.kind === 'message' && it.state === 'approved' && it.after === 'turn') {
      if (completed) await sendToRequester(task, it);
      else ledger.move(task, it, 'failed', 'the turn did not complete');
    }
  }
}

tasks.onTurnEnd(async (task: Task, outcome: Outcome, completed: boolean) => {
  if (outcome === 'nothing_to_do' && !machine.inT3(task)) {
    await closeHead(task, 'done', { ended: 'nothing' });
  }
  await afterTurn(task, completed);
});

// The owner's Stop: said stopped only once T3's database shows its chat settled, not when T3 took the stop.
export async function stop(task: Task, k: string): Promise<void> {
  machine.stopSent(task); // the interrupt this causes is no restart's cut
  save();
  const res = await t3.stop(task.thread);
  if (!res.ok) machine.stopCleared(task);
  await afterTurn(task, false);
  const settled = res.ok && (await t3.settles(task.thread));
  COMP.event('stopped', `You stopped: ${task.title}`, { task: k, ok: settled });
  if (settled) {
    vacationReply.forgetHoldings(task);
    await closeHead(task, 'done', { ended: 'stopped' });
    await tell(task, 'Stopped', ':black_square_for_stop: Stopped. Nothing more will be done or sent.');
  } else if (res.ok) {
    await tell(
      task,
      'Still running',
      `:warning: T3 took the stop, but still shows it running after ${t3.SETTLE_WAIT_MS / SECOND_MS} s: stop it in T3.`,
    );
  } else {
    await tell(task, 'Not stopped', `:warning: Couldn't stop it: ${t3.replyText(res).slice(0, 200)}`);
  }
}

// A line for the owner in the task's own thread (an errand's is the owner's).
async function tell(task: Task, title: string, md: string): Promise<void> {
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title,
    ...(await conversations.aim(task, 'owner')),
    post: { md },
  });
}

// A ledger message for an errand's requester: Send / Don't send for the owner (sent at once when it answers a
// decision the owner just approved; never sent in dry run). Its files: attachments.ts.
export async function offerReply(task: Task, it: Item): Promise<void> {
  const user = vacationReply.askerOf(task, it);
  const who = chat.name(user);
  const ok = attachments.ready(it);
  const text = it.text ?? '';
  const vacation = vacationReply.applies(task, it);
  const to = await conversations.aim(task, 'owner');
  if (dryRun()) {
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title: `Would send to ${who}`,
      ...to,
      post: {
        md: `:outbox_tray: Would send to **${who}**:\n${quote(text)}`,
        note: 'Dry run: nothing was sent to them.',
      },
    });
    ledger.move(task, it, 'dry_run');
    return;
  }
  const turn = machine.turn(task);
  const approval = ledger.latest(task, 'approval', ['approved']);
  if (turn.by === 'decision' && approval && approval.updated >= (turn.at ?? 0) - 5) {
    ledger.move(task, it, 'approved', `with approval ${approval.id}`);
    await sendToRequester(task, it);
    return;
  }
  // vacation mode: the draft is checked first; it goes unseen when clean, else the owner is asked
  // (vacation-review.ts); a reply the owner asked to approve first waits for them, unchecked
  if (vacation) {
    if (it.approve) {
      const ask =
        `:herb: You asked to approve this reply to **${who}** ${vacationReply.whereOf(task, user)} first.\n` +
        `**The reply:**\n${quote(text)}\nSend as is sends exactly this.`;
      await askOwnerReply(task, it, ask, text);
      return;
    }
    vacationReply.begin(task, it);
    return;
  }
  const held = attachments.held(it);
  const md =
    `:outbox_tray: **Send to ${who}?**\n${quote(text)}` +
    (ok.length ? `\n\nWith ${attachments.described(ok)}, shown above.` : '') +
    (held ? `\n:no_entry: Held back: ${held}` : '');
  if (ok.length) await upload(to, ok, `:mag: The file(s) that would go to ${who}`);
  const ts = await card(task, to, `Send to ${who}?`, md, 'Nothing has been sent yet.', [
    ['reply_send', `Send to ${who}`, keyOf(task), 'primary'],
    ['reply_skip', "Don't send", keyOf(task), null],
  ]);
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: to.channel, ts }, md });
}

// Vacation mode's reply that only the owner may answer: the same reply decision as offerReply's card (the hub's Needs you
// shows it too), with the check's reason in `md`, and Change it to tell the agent what to change or do. The files that
// would go with the reply are shown to the owner above the card, and Send as is sends them.
export async function askOwnerReply(task: Task, it: Item, reason: string, text: string): Promise<void> {
  const to = await conversations.aim(task, 'owner');
  const ok = attachments.ready(it);
  const held = attachments.held(it);
  let shown = '';
  if (ok.length) {
    try {
      await upload(to, ok, `:mag: The file(s) that would go to ${chat.name(vacationReply.askerOf(task, it))}`);
      shown = ', shown above';
    } catch (error) {
      log.warn('vacation: showing the files to the owner failed:', errorText(error));
    }
  }
  const md =
    reason +
    (ok.length ? `\nWith ${attachments.described(ok)}${shown}.` : '') +
    (held ? `\n:no_entry: Held back: ${held}` : '');
  const ts = await card(task, to, 'Your answer is needed', md, 'Nothing more has been sent.', [
    ['reply_send', 'Send as is', keyOf(task), 'primary'],
    ['reply_change', 'Change it', keyOf(task), null],
    ['reply_skip', "Don't reply", keyOf(task), null],
  ]);
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: to.channel, ts }, md, text });
}

// Send the reply in the requester's thread if possible, else by DM, then its ready files there; sent or failed. Vacation
// mode's reply is always marked as written on the owner's behalf, and goes to a channel's thread or nowhere (never to the
// sender's DM in its place: they did not write there), and to a direct message's sender in the companion's own DM.
export async function sendToRequester(task: Task, it: Item): Promise<void> {
  const req = vacationReply.askerOf(task, it);
  const who = chat.name(req);
  const files = attachments.ready(it);
  const vacation = vacationReply.applies(task, it);
  const text = vacation ? vacationReply.frame(task, req, it.text ?? '') : (it.text ?? '');
  const landed = await postToRequester(task, text, req, vacation, {
    source: vacation ? 'vacation' : 'message',
    title: `Message to ${who}` + (files.length ? ` with ${plural(files.length, 'file')}` : ''),
    // where the message went: a failed upload never sends it twice
    upload: async (to) => {
      if (files.length) await attachments.upload(it, [to]);
      return attachments.sentNames(it);
    },
  });
  if (!landed) {
    const where = vacationReply.whereIs(task, req);
    const why = vacation && !where?.im ? `${config.NAME} is not in the channel, so it can't answer there` : '';
    ledger.move(task, it, 'failed', why || `couldn't reach ${who}`);
    if (vacation) vacationReply.failed(task, req, why || `couldn't reach ${who}`);
    return;
  }
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: `Sent to ${who}`,
    ...(await conversations.aim(task, 'owner')),
    post: { md: `:outbox_tray: Sent to **${who}**:\n${quote(text)}` },
  });
  ledger.move(task, it, 'sent');
  log.info('sent to requester', req, files.length, 'files');
  if (vacation) vacationReply.sent(task, it);
  await closeHead(task, 'sent', { to: who });
}

// Where a message to a requester landed: its chat, thread and own timestamp (the link to it comes from the timestamp).
export interface Landed {
  channel: string;
  thread: string | null;
  ts: string;
}

// What the message to a requester is in the record, and the files that go after it (where it landed: the names that went).
export interface ToRequester {
  source: 'message' | 'vacation';
  title: string;
  upload?: (to: Aim) => Promise<readonly string[]>;
}

// `text` posted for `req`: in the thread they wrote in when there is one, else (not vacation mode) by DM; where it landed, or
// null when it could not go anywhere. A failed upload is raised once the message is out (it is never sent twice).
export async function postToRequester(
  task: Task,
  text: string,
  req: string,
  vacation: boolean,
  as: ToRequester,
): Promise<Landed | null> {
  const s = slack();
  const where = vacation ? vacationReply.whereIs(task, req) : null;
  if (vacation && !where) return null; // vacation mode answers only where the sender wrote
  const im = where ? where.im : (task.source_im ?? false);
  const targets: [string, string | null][] = im
    ? []
    : [where ? [where.ch, where.thread || null] : [task.source_ch ?? '', task.source_thread ?? null]];
  const places: [string, string | null][] = vacation && !im ? targets : [...targets, ['dm', null]];
  let landed: Landed | null = null;
  const late: { failure: Error | null } = { failure: null }; // the files' upload failing, after the text went
  for (const [target, tts] of places) {
    let ch = target;
    try {
      // the thread they wrote in is read by everyone in it; their private chat only by them
      const to: Aim =
        target === 'dm'
          ? await conversations.aim(task, 'asker', { person: req, dm: true })
          : aimAt(target, tts, 'thread');
      ch = to.channel;
      const ts = chat.must(
        await send({
          source: as.source,
          task: keyOf(task),
          to: chat.name(req),
          title: as.title,
          notify: firstSentence(text, 200),
          text,
          ...to,
          post: { md: text, note: `From ${s.name(ownerIn('slack'))}'s assistant` },
          upload: async () => {
            try {
              return as.upload ? await as.upload(to) : [];
            } catch (error) {
              late.failure = error instanceof Error ? error : new Error(errorText(error));
              return [];
            }
          },
        }),
        'the reply',
      );
      if (vacation) vacationReply.own(ts);
      landed = { channel: ch, thread: tts, ts };
      break;
    } catch (error) {
      log.warn('send to requester failed in', ch, errorText(error));
    }
  }
  if (late.failure) throw late.failure;
  return landed;
}

export function decideReply(task: Task, k: string, sendIt: boolean, card: string): Promise<void> {
  return serial(k, async () => {
    const it = ledger.onCard(task, card);
    if (it?.state !== 'awaiting_owner') return;
    const user = vacationReply.askerOf(task, it);
    const who = chat.name(user);
    const vacation = vacationReply.applies(task, it);
    await buttons.updateCard(
      task,
      it,
      card,
      sendIt ? 'sent' : 'not sent',
      (sendIt ? `:white_check_mark: Sent to ${who}` : ':no_entry_sign: Not sent') + ` at ${say()}`,
    );
    if (sendIt) {
      ledger.move(task, it, 'approved');
      await sendToRequester(task, it);
    } else {
      ledger.move(task, it, 'rejected');
      await closeHead(task, 'done', { ended: 'closed', to: who });
      COMP.event('skipped', `You chose not to send the reply to ${who}`, { task: k, to: who });
      if (vacation) vacationReply.declined(task, user);
    }
  });
}

// Change it on a vacation reply's card asks what to change; the card keeps its buttons until the owner's instruction
// arrives (replaceHeldReply), which goes to the agent like any other message of theirs.
export function changeReply(task: Task, k: string, card: string): Promise<void> {
  return serial(k, async () => {
    const it = ledger.onCard(task, card);
    if (it?.state !== 'awaiting_owner') return;
    await send({
      source: 'notice',
      to: 'you',
      task: k,
      title: `Tell ${config.NAME} what to change or do`,
      ...(await conversations.aim(task, 'owner')),
      post: {
        md:
          `:pencil2: Tell ${config.NAME} what to change or do: your next message here goes to ${config.NAME}, not to ` +
          `**${chat.name(vacationReply.askerOf(task, it))}**. _Send as is_ or _Don't reply_ above still work.`,
      },
    });
  });
}

// The owner told the agent something in a case that answers vacation-mode senders (in its thread, in Needs you or in T3): a
// reply held for them is stale, so its card loses its buttons and it is replaced; the agent's next reply is checked and held
// on its own.
export function replaceHeldReply(task: Task, why: string): Promise<void> {
  return serial(keyOf(task), async () => {
    for (const it of ledger.pending(task)) {
      if (it.state !== 'awaiting_owner' || it.kind !== 'message' || it.to !== 'requester') continue;
      if (!vacationReply.applies(task, it)) continue;
      await closeCard(task, it, `:arrows_counterclockwise: Replaced: ${why}`);
      ledger.move(task, it, 'replaced', why);
      vacationReply.unheld(task, vacationReply.askerOf(task, it));
    }
  });
}

interface Login {
  service: string;
  url: string;
  username: string;
  password: string;
  note: string;
}

// `${task key} ${item id}` -> login; memory only, never persisted, never in the ledger. Exported for tests.
export const creds = new Map<string, Login>();

// Ask the owner whether to DM a temporary password to the person the task is for (never into a thread).
export async function askCredential(task: Task, raw: Json): Promise<void> {
  const p = machine.party(task);
  const field = (f: string): string => str(raw[f] || '').slice(0, 300);
  const c: Login = {
    service: field('service'),
    url: field('url'),
    username: field('username'),
    password: field('password'),
    note: field('note'),
  };
  const who = chat.name(p.user);
  const it = ledger.add(task, 'credential', null, {
    to: 'person',
    label: who,
    text: `${c.service || 'New'} login for ${c.username || '?'}`,
  });
  if (p.kind === 'owner' || !c.password) {
    ledger.move(task, it, 'refused', c.password ? 'there is nobody else to send it to' : 'no password');
    return;
  }
  const k = keyOf(task);
  creds.set(`${k} ${it.id}`, c);
  const md =
    `:key: **Send ${who} their ${c.service || 'new'} login?**\n` +
    (c.url ? `Sign in: ${c.url}\n` : '') +
    `Username: \`${c.username}\`\nPassword: hidden` +
    (c.note ? `\n_${c.note}_` : '');
  const to = await notices.place('approval', task);
  const ts = await card(task, to, `Send ${who} their login?`, md, `Goes to ${who} in a private DM.`, [
    ['cred_send', `Send login to ${who}`, k, 'primary'],
    ['cred_skip', "Don't send", k, null],
  ]);
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: to.channel, ts }, md });
  COMP.event('approval', `Asked you to send ${who} their ${c.service || 'new'} login`, { task: k, to: who });
}

export function decideCredential(task: Task, k: string, sendIt: boolean, card: string): Promise<void> {
  return serial(k, async () => {
    const it = ledger.onCard(task, card);
    if (it?.state !== 'awaiting_owner') return;
    const c = creds.get(`${k} ${it.id}`);
    creds.delete(`${k} ${it.id}`);
    const p = machine.party(task);
    const who = chat.name(p.user);
    const when = say();
    let line: string;
    if (!sendIt) {
      line = `:no_entry_sign: Not sent at ${when}`;
      ledger.move(task, it, 'rejected');
    } else if (!c) {
      line = `:warning: ${config.NAME} restarted since, so the password is gone. Ask the agent for a new one.`;
      ledger.move(task, it, 'lost', 'the companion restarted, so the password is gone');
    } else {
      try {
        const dm = await conversations.aim(task, 'asker', { person: p.user, dm: true });
        const text =
          `Your ${c.service || 'new'} login` +
          (c.url ? ` for ${c.url}` : '') +
          ':\n' +
          `Username: \`${c.username}\`\nTemporary password: \`${c.password}\`` +
          (c.note ? `\n${c.note}` : '');
        const sent = await send({
          source: 'login',
          task: k,
          to: who,
          title: `${c.service || 'New'} login to ${who} (private DM)`,
          notify: `Your ${c.service || 'new'} login`,
          text: `username ${c.username}; password not logged`, // the record never holds the password
          ...dm,
          post: { md: text, note: `From ${chat.name(ownerIn('slack'))}'s assistant`, previews: true },
        });
        chat.must(sent, 'it');
        line = `:white_check_mark: Sent to ${who} in a private DM at ${when}`;
        ledger.move(task, it, 'sent');
        log.info('credential sent to', p.user);
      } catch (error) {
        line = `:warning: Couldn't DM ${who}: ${errorText(error)}`.slice(0, 200);
        ledger.move(task, it, 'failed', errorText(error).slice(0, 200));
      }
    }
    await buttons.updateCard(task, it, card, line, line);
  });
}

export function register(): void {
  chat.onAction(
    'errand_approve',
    buttons.ownerAction((t, k, ts) => decide(t, k, true, ts)),
  );
  chat.onAction(
    'errand_reject',
    buttons.ownerAction((t, k, ts) => decide(t, k, false, ts)),
  );
  chat.onAction('errand_stop', buttons.ownerAction(stop));
  chat.onAction('case_retry', buttons.ownerOnly(retryStart));
  chat.onAction(
    'reply_send',
    buttons.ownerAction((t, k, ts) => decideReply(t, k, true, ts)),
  );
  chat.onAction(
    'reply_skip',
    buttons.ownerAction((t, k, ts) => decideReply(t, k, false, ts)),
  );
  chat.onAction('reply_change', buttons.ownerAction(changeReply));
  chat.onAction('reply_edit', buttons.ownerAction(changeReply)); // a card posted before Edit became Change it
  chat.onAction(
    'cred_send',
    buttons.ownerAction((t, k, ts) => decideCredential(t, k, true, ts)),
  );
  chat.onAction(
    'cred_skip',
    buttons.ownerAction((t, k, ts) => decideCredential(t, k, false, ts)),
  );
}
