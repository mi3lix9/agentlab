// Vacation mode's check of a draft: the person wants to be off the loop, so every outgoing reply gets one quick check (the
// quick tier, the way the agent triages a message elsewhere), and the verdict is one of three. Clean: it goes at once,
// unseen. Fix: the agent can repair it alone (an unsupported claim, a promise the person never made, files mentioned but
// not attached, a wrong detail), so it goes back to the agent with the reason as an instruction, nobody is asked and
// nothing goes to the sender; the new draft is checked again (by the deep tier when it sent the earlier one back), and one that
// still needs a fix is held for the person. A send-back is held while the agent's turn runs and dropped if a newer reply to
// the sender stands by the time the turn ends.
// Owner: a narrow list only the person may decide (access, private or production data, changing customer data, a
// commitment about money, dates, contracts or hiring, legal or HR): a holding reply goes to the sender at once (the
// person is away and it was passed to them, nothing of the matter), and the person is asked in Slack and in Needs you, one
// decision: Send as is, Change it or Don't reply; the real reply follows in the same place. Only when the quick
// check is unsure does the deep tier decide, once, as the tiebreaker, among the three. A check that meets the provider's usage limit waits
// for its reset (the sender is told a reply is on its way, at once) and carries on, and one the agent could not make is
// made again; neither fails. Each review is kept in the vacation record (so a restart carries on), the draft and what
// each check said are kept in the case with the time it took, and the owner is told in their DM what went and why.
//
// The check is shown what the sender sent (their words, and the files they attached as images, quoted text or names) as
// well as what the reply carries, so a draft about their screenshot is checked against it.
//
// Slack-only (the reply goes to a Slack sender).
import {
  VACATION_AFTER_RESET_MS,
  VACATION_EVENTS,
  VACATION_REVIEW_RETRY_MS,
  VACATION_REVIEW_TRIES,
  VACATION_UNKNOWN_RESET_MS,
  awayText,
  holdingText,
  parseCheck,
  textProblems,
  waitingText,
} from '@agentlab/core/vacation-rules';
import { briefs } from '@/features/briefs/index.ts';
import { chat, send } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP, config, log, ownerIn } from '@/core/companion-config.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import * as errands from './errands.ts';
import { forReview, withFileMarkers } from './vacation-files.ts';
import * as vacationReply from './vacation-reply.ts';
import {
  AUTO_NOTE,
  askerOf,
  asked,
  askedWithFiles,
  current,
  event,
  newerReply,
  newest,
  ownerSaid,
  record,
  exchangeKey,
  stopReason,
  untilWord,
  whereOf,
} from './vacation-reply.ts';
import {
  attachments,
  keyOf,
  later,
  ledger,
  machine,
  save,
  taskOf,
  tasking as tasks,
  type Item,
  type SendBack,
  type Task,
  type VacationReview,
} from '@/features/tasks/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

// How many of the owner's own last messages in the case the check is shown.
const OWNER_LINES = 10;

// The reviews being looked at now, so a pass never starts a second look at one.
const looking = new Set<string>();

// A check starts the moment a draft is handed in; it is never one a second time at once.
function begin(k: string): void {
  if (looking.has(k)) return;
  looking.add(k);
  later('vacation review', async () => {
    try {
      await look(k);
    } finally {
      looking.delete(k);
    }
  });
}
vacationReply.whenBegun(begin);

// Every pass: the reviews whose time has come (a retry, the reset of a usage limit, one a restart left) get their check, and
// the send-backs held for a turn that is over (one a restart left) go to the agent.
export function tick(): void {
  const now = Date.now();
  for (const [k, r] of Object.entries(record().reviews ?? {})) if (r.notBefore <= now) begin(k);
  releaseBacks((task) => !machine.running(task));
}

function theItem(r: VacationReview): [Task, Item] | null {
  const task = taskOf(r.task);
  const it = task ? ledger.get(task, r.item) : undefined;
  return task && it?.state === 'received' ? [task, it] : null;
}

// One check of a review: clean (it goes), fix (the agent repairs it), owner (the person is asked), unsure (the deep tier
// decides, at once), waiting (a limit or the agent away) or stopped (a rule of the person's).
export async function look(k: string): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  const found = theItem(r);
  if (!found) {
    delete record().reviews?.[k];
    save();
    return;
  }
  const [task, it] = found;
  const user = askerOf(task, it);
  const stop = r.byOwner ? '' : await stopReason(task, user, r.held);
  if (stop) return stopped(k, task, it, stop);
  const problems = textProblems(r.draft);
  if (problems.length) {
    r.notes.push(`Not checked by a model: ${problems.join(' and ')}.`);
    return escalate(k, task, it, problems.join(' and '));
  }
  const tier = r.deep ? 'deep' : 'quick';
  const files = forReview(it, record().received?.[exchangeKey(task, user)] ?? []);
  const res = await t3.triage(
    briefs.vacationCheck({
      who: chat.name(user),
      owner: chat.name(ownerIn('slack')),
      where: whereOf(task, user),
      until: untilWord() ? `until ${untilWord()}` : '',
      note: current().note,
      asked: askedWithFiles(task, user),
      lines: withFileMarkers(r.context),
      draft: r.draft,
      sent: files.sent,
      files: files.shown,
      byOwner: r.byOwner === true,
      agentNotes: it.details ?? '',
      agentUnsure: it.safe === false,
      ownerSaid: ownerSaid(task, OWNER_LINES),
      final: r.deep,
      again: r.strict === true,
    }),
    tier,
    r.deep ? 'highest' : 'lowest',
    files.images,
  );
  if (res.limited) return waitForLimit(k, task, user, r, res.limited.resetsAt);
  r.limited = false;
  if (!res.ok) {
    r.tries += 1;
    log.warn('vacation review: no check', res.error);
    if (r.tries >= VACATION_REVIEW_TRIES) return escalate(k, task, it, `it could not be checked (${res.error})`);
    r.notBefore = Date.now() + VACATION_REVIEW_RETRY_MS;
    save();
    return;
  }
  r.round += 1;
  const check = parseCheck(res.text);
  const named = r.strict
    ? 'check (deep tier, it sent the earlier draft back)'
    : r.deep
      ? 'tiebreak (deep tier)'
      : 'check (quick tier)';
  if (check?.verdict === 'clean') {
    // a file whose content the check was not shown cannot be cleared, whatever it said
    const unseen = files.shown.filter((f) => f.kind === 'other').map((f) => f.name);
    if (unseen.length) {
      r.notes.push(`${named}: clean, but it was not shown the content of ${unseen.join(', ')}.`);
      return escalate(
        k,
        task,
        it,
        `${unseen.join(', ')} could not be checked (its content cannot be shown to the check)`,
      );
    }
    r.notes.push(`${named}: clean. ${check.why}`);
    return approve(k, task, it);
  }
  if (check?.verdict === 'owner') {
    r.notes.push(`${named}: only you can decide it. ${check.why}`);
    return escalate(k, task, it, check.why || 'the check says only you can decide it');
  }
  if (check?.verdict === 'fix') {
    const why = check.why || 'it needs a change the agent can make';
    r.notes.push(`${named}: needs a fix${r.corrected ? ' again' : ''}. ${why}`);
    // the agent gets it back once; a second draft that still needs a fix is held whole for the person, never cut by code
    return r.corrected
      ? escalate(k, task, it, `the agent's second draft still needs a fix: ${why}`)
      : sendBack(k, task, it, why);
  }
  // unsure, or no usable answer: the deep tier decides once; when it cannot either, the person decides
  r.notes.push(`${named}: ${check ? `unsure. ${check.why}` : 'no usable verdict.'}`);
  if (r.deep) return escalate(k, task, it, check?.why || 'it could not be settled');
  r.deep = true;
  save();
  return look(k); // the tiebreaker, at once
}

// A usage limit: the check waits for the reset and the sender is told at once that a reply is on its way.
async function waitForLimit(
  k: string,
  task: Task,
  user: string,
  r: VacationReview,
  resetsAt: number | null,
): Promise<void> {
  r.limited = true;
  r.notBefore = (resetsAt ?? Date.now() + VACATION_UNKNOWN_RESET_MS) + VACATION_AFTER_RESET_MS;
  const first = !r.held && !r.byOwner; // a reply the owner asked for tells the sender nothing more
  r.held = true;
  save();
  log.info('vacation review waits for the usage limit', k, r.notBefore);
  if (!first) return;
  const waiting = vacationReply.frame(task, user, waitingText(chat.name(ownerIn('slack')), untilWord()));
  const landed = await errands.postToRequester(task, waiting, user, vacationReply.isVacation(task), {
    source: 'vacation',
    title: 'Told the sender a reply is on its way',
  });
  r.notes.push(
    landed ? 'Out of usage: the sender was told a reply is on its way.' : 'Out of usage: the sender could not be told.',
  );
  const when = resetsAt ? say(resetsAt, 'near') : 'the limit resets';
  await send({
    source: 'notice',
    to: 'you',
    task: keyOf(task),
    title: 'Waiting for usage',
    ...(await conversations.aim(task, 'owner')),
    post: {
      md: `:double_vertical_bar: Out of usage until ${when}: the draft is checked then, and the reply goes after.`,
    },
  });
}

// What the case keeps of a review: the agent's draft and its files, each check, what went and how long it took.
function record_(task: Task, it: Item, user: string, r: VacationReview, sentText: string, how: string): string {
  const took = vacationReply.took(task, user, sentText ? 'the reply' : 'the first answer to them');
  const files = attachments.summary(it);
  return (
    `**Check of the reply** · ${how}\n**Draft:**\n${quote(r.draft)}\n` +
    (files ? `**Files:** ${files}\n` : '') +
    (r.notes.length ? `${r.notes.map((n) => `- ${n}`).join('\n')}\n` : '') +
    `**Tiers:** ${[...r.tiers, r.strict ? 'check: deep tier' : `check: quick tier${r.deep ? ', tiebreak: deep tier' : ''}`].join(' · ')}\n` +
    (took ? `**Took:** ${took}\n` : '') +
    (sentText ? `**Sent:**\n${quote(sentText)}` : '')
  );
}

// A note in the case, kept in its ledger and shown where the owner reads about the case; the ts of what was shown ('' when it
// was not).
async function caseNote(task: Task, md: string): Promise<string> {
  ledger.add(task, 'final', 'silent', {
    to: vacationReply.isVacation(task) ? 'thread' : 'owner',
    text: md.slice(0, 3000),
  });
  try {
    return (
      (await send({
        source: 'notice',
        to: 'you',
        task: keyOf(task),
        title: 'Check of the reply',
        ...(await conversations.aim(task, 'owner')),
        post: { md },
      })) ?? ''
    );
  } catch (error) {
    log.warn('vacation: the review note failed:', errorText(error));
    return '';
  }
}

const keep = (task: Task, it: Item, user: string, r: VacationReview, sentText: string, how: string): Promise<string> =>
  caseNote(task, record_(task, it, user, r, sentText, how));

async function tellOwner(task: Task, md: string, title: string): Promise<void> {
  try {
    const link = chat.permalink(task.channel, task.thread_ts);
    await send({
      source: 'notice',
      to: 'you',
      task: keyOf(task),
      title,
      ...conversations.ownerAim({ app: 'slack' }),
      post: { md: `${md}${link ? `\n<${link}|Open the case>` : ''}` },
    });
  } catch (error) {
    log.warn('vacation: telling the owner failed:', errorText(error));
  }
}

// A step of the case the check took, for the case's trace (the events): `outcome` says what it came to.
function trace(task: Task, title: string, outcome: string): void {
  COMP.event('trace', title, {
    task: keyOf(task),
    to: 'check',
    detail: JSON.stringify({ step: 'check', outcome }),
  });
}

// The check says the agent can repair the draft: it is replaced and goes back to the agent as an instruction (the check's
// reason), and nothing goes to the sender or asks the owner. A reply the owner asked for goes back inside the owner's own
// turn, so its rules hold. It is the check's word, never the owner's: nothing records it as theirs. While the agent's turn
// runs it is held (T3 would queue it, and the agent could hand in a newer draft before reading it); it goes when the turn ends.
async function sendBack(k: string, task: Task, it: Item, why: string): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  delete record().reviews?.[k];
  const user = askerOf(task, it);
  const x = exchangeKey(task, user);
  (record().corrected ??= {})[x] = true;
  if (r.deep) (record().strict ??= {})[x] = true; // the full check sent it back: its next draft is not cleared by the quick tier alone
  ledger.move(task, it, 'replaced', `the check sent it back to the agent: ${why}`);
  save();
  const ts = await keep(task, it, user, r, '', `sent back to the agent: ${why}`);
  trace(task, 'The check sent a draft back to the agent', why);
  const back: SendBack = { task: keyOf(task), item: it.id, why, ts: ts || task.thread_ts, byOwner: r.byOwner === true };
  if (machine.running(task)) {
    (record().backs ??= []).push(back);
    save();
    return;
  }
  tell(back);
}

// The held send-backs of the tasks `due` names go on their way (or are dropped when stale).
function releaseBacks(due: (task: Task) => boolean): void {
  const rec = record();
  const held = rec.backs ?? [];
  if (!held.length) return;
  const go: SendBack[] = [];
  rec.backs = held.filter((b) => {
    const task = taskOf(b.task);
    if (task && !due(task)) return true;
    go.push(b);
    return false;
  });
  if (!rec.backs.length) delete rec.backs;
  save();
  for (const b of go) tell(b);
}

// A send-back is about one draft: when a newer reply to the same sender stands (under check, cleared, waiting for the person or
// sent) by the time the agent would read it, it is dropped, and the trace says so. Otherwise the agent is told.
function tell(b: SendBack): void {
  const task = taskOf(b.task);
  const it = task ? ledger.get(task, b.item) : undefined;
  if (!task || !it) return;
  const user = askerOf(task, it);
  const newer = newerReply(task, it);
  if (newer) {
    log.info('vacation review: a send-back dropped, a newer reply stands', b.task, b.item, newer.id);
    trace(
      task,
      'The check sent a draft back, and it was superseded',
      `superseded: a newer reply to ${chat.name(user)} is ${ledger.LABELS[newer.state]}`,
    );
    return;
  }
  const msg = briefs.vacationFix({ who: chat.name(user), why: b.why });
  later('the check sends a draft back', () =>
    tasks.followUp(task, msg, null, b.ts, 'thread', null, !b.byOwner, null, true),
  );
}

// The turn that took a fix ended with no reply under way for a sender: one nothing has reached yet (no away note, no reply, no
// holding reply) gets the standard away note under the person's rules; one already told is left in peace. A fix the owner
// asked for is theirs to follow in T3, so it is left alone. Each sender of the case has a fix of their own.
// The turn ended with the reply to a sender refused and nothing else going to them: the owner is told so plainly, by code (the
// agent's last words may say it was sent), and the case is not left as settled.
async function refusedReplies(task: Task): Promise<void> {
  const mine = ledger
    .turnItems(task)
    .filter((i) => i.kind === 'message' && i.to === 'requester' && vacationReply.applies(task, i));
  for (const user of new Set(mine.map((i) => askerOf(task, i)))) {
    const theirs = mine.filter((i) => askerOf(task, i) === user);
    if (theirs.some((i) => ['received', 'approved', 'awaiting_owner', 'sent'].includes(i.state))) continue;
    const refused = theirs.findLast((i) => i.state === 'refused');
    if (!refused) continue;
    const who = chat.name(user);
    log.info('vacation: the reply was refused and nothing went', keyOf(task), who);
    await tellOwner(
      task,
      `:warning: Nothing went to **${who}**: ${refused.note || 'the reply was refused'}.`,
      `Nothing went to ${who}`,
    );
    if (task.closed) {
      delete task.closed; // its card is working again
      save();
      await conversations.update(task);
    }
  }
}

tasks.onTurnEnd(async (task) => {
  releaseBacks((t) => keyOf(t) === keyOf(task)); // the agent's turn is over: it reads what the check sent back
  await refusedReplies(task);
  const k = keyOf(task);
  if (machine.turn(task).by !== 'decision') return;
  for (const x of Object.keys(record().corrected ?? {})) {
    const user = x === k ? (task.party?.user ?? '') : x.startsWith(`${k}~`) ? x.slice(k.length + 1) : '';
    if (!user) continue;
    const replies = ledger
      .items(task)
      .filter((i) => i.kind === 'message' && i.to === 'requester' && askerOf(task, i) === user);
    const underWay = replies.some((i) => ['received', 'awaiting_owner', 'approved'].includes(i.state));
    const reviewing = Object.values(record().reviews ?? {}).some((r) => {
      const other = r.task === k ? ledger.get(task, r.item) : undefined;
      return other !== undefined && askerOf(task, other) === user;
    });
    if (underWay || reviewing) continue;
    vacationReply.forgetCorrected(task, user);
    save();
    if (vacationReply.wasHeld(task, user) || replies.some((i) => i.state === 'sent')) continue;
    await awayNote(task, user, 'Away note', 'the agent sent no repaired reply: the standard away note', [
      'draft: standard tier',
      'check: quick tier',
    ]);
  }
});

// The check cleared the draft: it goes as it stands, and the owner is told.
async function approve(k: string, task: Task, it: Item): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  const how = r.strict
    ? 'cleared by the deep tier, which sent the earlier draft back'
    : r.deep
      ? 'cleared by the deep tier after an unsure quick check'
      : 'cleared by the quick check';
  delete record().reviews?.[k];
  ledger.move(task, it, 'approved', `${AUTO_NOTE}: ${how}`, { text: r.draft });
  save();
  await errands.sendToRequester(task, it);
  const user = askerOf(task, it);
  const who = chat.name(user);
  await keep(task, it, user, r, r.draft, how);
  vacationReply.answered(task, user);
  if (it.state !== 'sent') return;
  await tellOwner(
    task,
    `:herb: **Replied for you** to **${who}** ${whereOf(task, user)}\n**They asked:**\n${quote(newest(asked(task, user), 300))}\n` +
      `**${config.NAME} said:**\n${quote(firstSentence(r.draft, 500))}\n` +
      (attachments.summary(it) ? `**Files:** ${attachments.summary(it)}\n` : '') +
      `_Check: ${how}._`,
    `Replied for you to ${who}`,
  );
}

// Only the person can answer: the sender gets a holding reply at once, and the person is asked (one decision, in the case's
// thread in their DM and in Needs you) with the draft and why. Nothing of the matter or the draft goes to the sender.
async function escalate(k: string, task: Task, it: Item, why: string): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  delete record().reviews?.[k];
  const user = askerOf(task, it);
  const who = chat.name(user);
  const holding = holdingText(chat.name(ownerIn('slack')), untilWord());
  // a reply the owner asked for is not told to the sender as a holding reply: they have been told, or answered, already;
  // nor a second time for a case whose sender was told when its first draft was held
  const told = vacationReply.wasHeld(task, user);
  const holdingReply = vacationReply.frame(task, user, holding);
  const landed =
    r.byOwner || told
      ? null
      : await errands.postToRequester(task, holdingReply, user, vacationReply.isVacation(task), {
          source: 'vacation',
          title: 'Told the sender the reply is passed to the owner',
        });
  if (landed) vacationReply.holdingSent(task, user);
  const md = r.byOwner
    ? `:herb: You asked ${config.NAME} to reply to **${who}** ${whereOf(task, user)}, and the check says only you can decide it (${why}).\n` +
      `**The reply:**\n${quote(firstSentence(r.draft, 1500))}\nSend as is sends exactly this, anyway.`
    : `:herb: **${who}** ${whereOf(task, user)} needs an answer only you can give.\n` +
      `**They asked:**\n${quote(newest(asked(task, user), 500))}\n` +
      `**${config.NAME}'s draft:**\n${quote(firstSentence(r.draft, 1500))}\n**Why it is yours:** ${why}\n` +
      (landed || told
        ? `They were told you are away and it was passed to you.`
        : `:warning: ${config.NAME} could not tell them you are away (it is not in the channel).`);
  try {
    await errands.askOwnerReply(task, it, md, r.draft);
  } catch (error) {
    log.warn('vacation: the question to the owner failed:', errorText(error));
    ledger.move(task, it, 'failed', `could not ask you: ${errorText(error)}`.slice(0, 300));
    save();
    vacationReply.failed(task, user, 'the question to the person could not be posted');
    return;
  }
  save();
  event(
    VACATION_EVENTS.holding,
    `Asked you about ${who}`,
    { task: keyOf(task), to: who, detail: JSON.stringify({ text: landed ? holding : '', why, draft: r.draft }) },
    vacationReply.aboutSender(task, user, 'held', `${who}: ${why}`),
  );
  await keep(task, it, user, r, '', `asked you: ${why}`);
  vacationReply.answered(task, user);
  await tellOwner(
    task,
    `:herb: **${who}** needs your answer (${why}). Send as is, Change it or Don't reply, here or in Needs you.`,
    `Your answer is needed for ${who}`,
  );
}

// A rule of the person's says this reply does not go by itself (vacation ended, one went a moment ago, a sender outside the
// team): it waits for the person as a card, so one tap on Send as is sends it anyway, Change it tells the agent what to change, Don't reply drops it.
async function stopped(k: string, task: Task, it: Item, why: string): Promise<void> {
  const r = record().reviews?.[k];
  delete record().reviews?.[k];
  const user = askerOf(task, it);
  const who = chat.name(user);
  const md =
    `:herb: A reply to **${who}** ${whereOf(task, user)} was held back: ${why}.\n` +
    `**They asked:**\n${quote(newest(asked(task, user), 500))}\n` +
    `**${config.NAME}'s draft:**\n${quote(firstSentence(it.text ?? '', 1500))}\n` +
    `Send as is sends exactly this anyway, here or in Needs you.`;
  try {
    await errands.askOwnerReply(task, it, md, it.text ?? '');
  } catch (error) {
    log.warn('vacation: the question to the owner failed:', errorText(error));
    ledger.move(task, it, 'failed', `held back (${why}), and could not ask you: ${errorText(error)}`.slice(0, 300));
    save();
    vacationReply.failed(task, user, 'the question to the person could not be posted');
    return;
  }
  save();
  event(
    VACATION_EVENTS.skipped,
    `Held back, waiting for you: ${who}`,
    { task: keyOf(task), to: who, detail: JSON.stringify({ why: `${why}; Send as is sends it anyway` }) },
    vacationReply.aboutSender(task, user, 'held', `${who}: a reply is held back (${why})`),
  );
  if (r) await keep(task, it, user, r, '', `held back: ${why}; waiting for your Send as is`);
  vacationReply.answered(task, user);
}

// A message that asks nothing (a greeting, thanks, an FYI): the cheap first look settled it, so there is no draft turn and
// nothing to check. The reply is a template (the person is away, their note); the case keeps what was done and the tiers used.
export async function acknowledge(task: Task, tiers: readonly string[]): Promise<void> {
  machine.endTurn(task, 'answered'); // no turn is running: the first look was the whole work
  await awayNote(task, askerOf(task), 'Plain acknowledgement', 'a plain acknowledgement: no draft turn and no check', [
    ...tiers,
    'draft: none',
    'check: none',
  ]);
}

// The standard away note to a sender, under the person's rules (the gap, the team, the end of vacation mode).
async function awayNote(task: Task, user: string, title: string, how: string, tiers: readonly string[]): Promise<void> {
  const who = chat.name(user);
  const text = awayText(chat.name(ownerIn('slack')), untilWord(), current().note);
  const it = ledger.add(task, 'message', 'received', { to: 'requester', text, asker: user });
  const stop = await stopReason(task, user);
  if (stop) {
    ledger.move(task, it, 'refused', stop);
    save();
    event(
      VACATION_EVENTS.skipped,
      `Left alone: ${who}`,
      { task: keyOf(task), to: who, detail: JSON.stringify({ who, asked: newest(asked(task, user), 400), why: stop }) },
      vacationReply.aboutSender(task, user, 'quiet'),
    );
    vacationReply.answered(task, user);
    return;
  }
  ledger.move(task, it, 'approved', `${AUTO_NOTE}: ${how}`, { text });
  save();
  await errands.sendToRequester(task, it);
  const took = vacationReply.took(task, user, 'the reply');
  vacationReply.answered(task, user);
  await caseNote(
    task,
    `**${title}** · ${how}\n**Tiers:** ${tiers.join(' · ')}\n` +
      (took ? `**Took:** ${took}\n` : '') +
      `**Sent:**\n${quote(text)}`,
  );
  if (it.state !== 'sent') return;
  await tellOwner(
    task,
    `:herb: **Replied for you** to **${who}** ${whereOf(task, user)}\n**They said:**\n${quote(newest(asked(task, user), 300))}\n` +
      `**${config.NAME} said:**\n${quote(text)}\n_${how}._`,
    `Replied for you to ${who}`,
  );
}
