// Routes each chat message (chat.onMessage: new words, deduplicated, edits and bots dropped by the transport); the
// owner and people they gave access give work, anyone else gets one refusal.
import {
  cases,
  inbox,
  requests,
  threadCase,
  vacation,
  vacationDigest,
  vacationReply,
  vacationTeam,
} from '@/features/cases/index.ts';
import { aimAt, chat, send, type Aim } from '@/features/channels/index.ts';
import { REMINDER_REPLY_VIA } from '@agentlab/core/vacation-rules';
import { conversations } from '@/features/conversations/index.ts';
import { config, dryRun, isOwner, log } from '@/core/companion-config.ts';
import { clip, errorText, oneLine } from '@agentlab/core/text-rules';
import { drafts, posts } from '@/features/posts/index.ts';
import * as jobCommands from './job-commands.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  away,
  key,
  later,
  machine,
  save,
  state,
  taskIn,
  tasking as tasks,
  type Message,
  type Task,
} from '@/features/tasks/index.ts';
import { watchChat as watches } from '@/features/watches/index.ts';

// What the companion says to a person who wrote to it, posted and recorded as sent to them.
async function tell(
  channel: string,
  thread: string | null,
  user: string | null,
  text: string,
  md?: string,
): Promise<void> {
  // to the person who wrote, in the thread they wrote in; with no person, to everyone who reads it
  const to: Aim = user ? aimAt(channel, thread, 'asker', user) : aimAt(channel, thread, 'thread');
  await send({
    source: user ? 'message' : 'notice',
    to: user ? chat.name(user) : chat.channelName(channel) || 'a thread',
    title: text.slice(0, 200),
    text,
    ...to,
    ...(md ? { post: { md } } : {}),
  });
}

async function refuse(channel: string, threadTs: string, user: string | null): Promise<void> {
  // A public bot (Telegram): once per person, wherever they write, and no name of the owner (anyone can find it and
  // write to it); else (Slack): once per thread, naming the owner (a colleague in the workspace)
  const pub = chat.publicBot(channel);
  const k = pub ? `user:${user}` : key(channel, threadTs);
  if (state.refused.includes(k)) return;
  state.refused.push(k);
  save();
  const can = (await reviewsFrom(user, channel)) ? ', but I can review a pull request: send me its GitHub link' : '';
  if (pub) {
    await tell(channel, threadTs, user, `Hi, I'm a private assistant and only take tasks from my owner${can}.`);
  } else {
    const owner = chat.mention(chat.owner(channel));
    await tell(channel, threadTs, user, `Hi ${chat.mention(String(user))}, I only take tasks from ${owner}${can}.`);
  }
}

// Someone who isn't an admin asked for work in a group whose asks stay in it: told so once per thread, and no turn.
async function refuseNotAdmin(channel: string, threadTs: string, user: string): Promise<void> {
  const k = `admin:${key(channel, threadTs)}:${user}`;
  if (state.refused.includes(k)) return;
  state.refused.push(k);
  save();
  await tell(channel, threadTs, user, `Hi ${chat.mention(user)}, only this group's admins can ask me for work here.`);
}

// Can this colleague ask for pull request reviews here (the hub's setting; never in dry run)?
async function reviewsFrom(user: string | null, channel: string): Promise<boolean> {
  const who = config.setting('review_requests');
  if (isOwner(user) || dryRun() || who === 'off') return false;
  if (chat.hasAccessIn(channel, user)) return true;
  // who is a member: Slack's workspace says
  const team = who === 'team' && user !== null && chat.slackTransport(user) !== undefined;
  return team && (await requests.teamMember(String(user)));
}

// May they start a PR watch here? The owner, or someone with access who may give work here (a group that only its
// admins give work in: an admin). Their call approves a plan that only reads; anything more waits for the owner.
async function mayWatch(channel: string, user: string | null): Promise<boolean> {
  if (isOwner(user)) return true;
  if (user === null || !chat.hasAccessIn(channel, user)) return false;
  return !chat.groupDirect(channel) || chat.isAdmin(channel, user);
}

// Where a private chat's threads are topics (Telegram), each is a task's thread, so a message in one that has no task
// (finished or pruned, or a topic the person made) starts one there. (On Slack a DM thread without a task is left
// alone.)
function topicDm(ch: string, inDm: boolean, thr: string | null): boolean {
  return inDm && Boolean(thr) && chat.topics(ch);
}

// The bot's own private chat, not one only the owner's token sees (Slack: the owner's DMs with others).
async function ownDm(ch: string): Promise<boolean> {
  return chat.slackTransport(ch) ? requests.ownDm(ch) : true;
}

// Can the bot read and post where this message is?
async function botReads(msg: Message): Promise<boolean> {
  const type = msg.native?.['channel_type'];
  if (type === 'im' || type === 'mpim' || msg.dm) return ownDm(msg.channel);
  return chat.botIn(msg.channel);
}

const FAILURE_MAX = 160;

// What a failure says to the owner: its first line, an absolute path cut to its file name, shortened.
function failureWhy(error: unknown): string {
  const first = errorText(error).split('\n')[0] ?? '';
  return clip(oneLine(first.replace(/(?:\/[^\s'"`:]+)*\/([^\s'"`/:]+)/g, '$1')), FAILURE_MAX);
}

// Work a message that called the companion started failed: it says so where it was called (the person's chat with it
// where it can't post there), the owner why, anyone else only that it was on its side (the owner sees why in the log
// and the hub). The 👀 comes off. A notice that can't be posted is logged, not tried again.
async function failedFor(msg: Message, error: unknown): Promise<void> {
  const { channel: ch, ts, user } = msg;
  const tts = msg.thread ?? ts;
  try {
    const notice = isOwner(user)
      ? `I couldn't start this: ${failureWhy(error)}`
      : "Something went wrong on my side and I couldn't start this; the owner can see why.";
    await chat.react(ch, ts, 'eyes', true);
    if (await botReads(msg)) {
      await tell(ch, tts, user, notice);
    } else if (user) {
      const to = isOwner(user)
        ? await conversations.aim(null, 'owner')
        : await conversations.aim(null, 'asker', { person: user, dm: true });
      await tell(to.channel, to.thread, user, notice);
    }
  } catch (again) {
    log.error('the failure notice was not posted:', errorText(again));
  }
}

// later() for work a message that called the companion started: a failure is logged as ever and also told to the caller.
function called(msg: Message, label: string, fn: () => unknown): void {
  later(label, async () => {
    try {
      await fn();
    } catch (error) {
      if (!(await away(error))) await failedFor(msg, error);
      throw error;
    }
  });
}

// Where a message in a thread is answered: in that thread. An errand's own thread is the owner's DM, so a message in the
// channel thread it came from ('source') is answered there, not in the DM.
const placeIn = (task: Task, ch: string): 'thread' | 'source' =>
  task.case?.head === 'errand' && task.channel !== ch ? 'source' : 'thread';

export async function route(msg: Message): Promise<void> {
  const { channel: ch, ts, user, thread: thr, dm: inDm, mentioned, raw_text: text } = msg;
  const files = msg.files.length ? msg.files : null;
  const ev = msg.native ?? {}; // the transport's own event: only the owner-acting (Slack) features read it
  const tts = thr ?? ts;
  chat.heard(ch, thr, ts, user); // who writes where, for the send layer's check of who reads a thread
  // what the companion posted as the owner (a vacation reply) is never the owner's word, whatever the app says it is
  if (isOwner(user) && ev['app_id'] && vacationReply.isOwn({ ts, text })) return;
  const followed = thr ? taskIn(ch, thr) : undefined;
  if (followed) cases.inThread(followed, msg); // a case follows its whole thread, whoever writes, tagged or not
  // a person's answer to a message a task sent them, on any app, goes back to that task (never as work of their own)
  const back = followed || isOwner(user) ? undefined : posts.repliedTo(msg, chat.hasAccessIn(ch, user));
  if (back && 'task' in back) {
    later('answer', () => tasks.answered(back.task, msg));
    later('people', () => posts.answeredOn(back.task, user ?? ''));
    return;
  }
  // a teammate's reply to a team reminder opens a case whose first message is the reminder
  const reminder = back?.reminder.text ?? '';
  if (msg.reply) return; // a contact's answer no task is waiting for: dropped, never a call
  // vacation mode's team watch: a teammate's "snooze" to the bot's own direct messages
  if (inDm && !isOwner(user) && chat.actsAsOwner(ch) && (await ownDm(ch)) && (await vacationTeam.snoozed(msg))) return;
  // the owner's reply in a vacation digest's thread is a note for the team looks, never an ask of its own
  if (inDm && thr && isOwner(user) && chat.slackTransport(ch) && (await vacationDigest.noted(ch, thr, text, ts)))
    return;
  if (ch === config.requestsChannel() && inbox.route(msg)) return;
  // vacation mode (the owner's Slack token) comes after what the companion already does with a message: a message to the
  // owner (not to the bot) is the first thing it takes; a message to the bot itself is taken below, only when its sender
  // may not give the bot work and it is not a review request.
  if (
    !(mentioned || (inDm && (await ownDm(ch)))) &&
    chat.actsAsOwner(ch) &&
    (await vacation.noticed(msg, false, reminder))
  )
    return;
  const words = chat.ask(text, ch).trim();
  if (
    isOwner(user) &&
    jobCommands.parse(words) &&
    (mentioned || (inDm && (await ownDm(ch)))) &&
    (await jobCommands.handle(ch, tts, words, `the owner in ${chat.appName(ch)}`))
  ) {
    return;
  }
  const watch = watches.parse(words);
  if (watch && (mentioned || (inDm && (await ownDm(ch)))) && (await mayWatch(ch, user))) {
    const by = isOwner(user) ? 'the owner' : chat.name(String(user)) || 'someone with access';
    // called in a DM with someone else, where the companion can't post: answered in the owner's own chat
    const away = ['im', 'mpim'].includes(String(ev['channel_type'])) && chat.actsAsOwner(ch) && !(await ownDm(ch));
    called(msg, 'watch', () => watches.start(away ? null : [ch, tts], watch, `${by} in ${chat.appName(ch)}`));
    return;
  }
  const ownerTag = mentioned && isOwner(user) && chat.actsAsOwner(ch);
  const im = ev['channel_type'] === 'im' || ev['channel_type'] === 'mpim';
  if (ownerTag && im && !(await requests.ownDm(ch))) {
    called(msg, 'tagged in a DM', () => requests.taggedInDm(ev));
    return;
  }
  if (
    ownerTag &&
    thr &&
    !inDm &&
    !threadCase(ch, thr) &&
    !reviews.inThread(ch, thr) &&
    !['', chat.owner(ch)].includes((await requests.threadRootUser(ch, thr)) ?? '')
  ) {
    called(msg, 'tagged in a thread', () => requests.taggedInThread(ev));
    return;
  }
  if (!(mentioned || (inDm && (await ownDm(ch))))) {
    // the owner can turn errands off
    if (chat.actsAsOwner(ch) && config.feature(chat.keyOf(ch), 'errands')) await requests.notice(ev);
    return;
  }
  // an author asking to stop or pause the reviews of their own pull requests: the reviews take it, whatever else they may do here
  if (user && !isOwner(user) && !dryRun() && reviews.ownsPulls(user) && (await botReads(msg))) {
    const done = await reviews.control(user, words);
    if (done) {
      await tell(ch, tts, user, done.plain, done.md);
      return;
    }
  }
  if (
    !isOwner(user) &&
    !threadCase(ch, tts) &&
    (await reviewsFrom(user, ch)) &&
    (await botReads(msg)) &&
    (await reviews.fromSlack(ch, tts, ts, text, { by: user, anyWords: !chat.hasAccessIn(ch, user) }))
  ) {
    return;
  }
  if (!chat.hasAccessIn(ch, user)) {
    // vacation mode: someone who may not give the bot work wrote to it, which is a message for the owner
    if (chat.actsAsOwner(ch) && (await vacation.noticed(msg, true, reminder))) return;
    if (!inDm || (await ownDm(ch))) await refuse(ch, tts, user);
    return;
  }
  if (!isOwner(user)) {
    // T3 has no restricted turn, so where a group's asks stay in it only its admins give work
    if (chat.groupDirect(ch) && !(await chat.isAdmin(ch, String(user)))) {
      await refuseNotAdmin(ch, tts, String(user));
      return;
    }
    const task = threadCase(ch, tts);
    if (!task && mentioned && chat.actsAsOwner(ch) && !(await botReads(msg))) {
      called(msg, 'a guest tagged it', () => requests.guestTagged(ev));
      return;
    }
    if (task) {
      vacationReply.wroteAgain(task, String(user)); // vacation mode: a reply that went is answered, this is a new round
      called(msg, 'follow-up', () => tasks.followUp(task, text, files, ts, placeIn(task, ch), user));
    } else if (mentioned || !thr || topicDm(ch, inDm, thr)) {
      const via = reminder ? REMINDER_REPLY_VIA : null;
      called(msg, 'task', () => tasks.start(ch, tts, ts, text, null, user, false, via, reminder));
    }
    return;
  }
  // the owner writes in a task's own thread in their private chat (where its replies for others wait): it is told to the task
  const own = inDm && thr && !taskIn(ch, thr) ? conversations.ownedBy(ch, thr) : undefined;
  if (own) {
    called(msg, 'follow-up', () => tasks.followUp(own, text, files, ts, 'owner_dm'));
    return;
  }
  const found = inDm && thr && !taskIn(ch, thr) ? cases.at(ch, thr) : null;
  const kase = found?.[0];
  // the copy stays a copy: taken as written in 🔒
  if (found?.[1] === 'copy' && machine.split(found[0])) await cases.moved(found[0], text, ts);
  const asked = chat.ask(text).trim();
  if (kase && !files && tasks.isSideQuestion(asked)) {
    called(msg, 'side reply', () => tasks.sideReply(kase, asked, ts, 'case'));
    return;
  }
  if (kase && machine.running(kase) && machine.asking(kase)) {
    // the agent asked the owner there: the answer
    cases.heard(kase, String(user), text, files, { private: true });
    called(msg, 'follow-up', () => tasks.followUp(kase, text, files, ts, 'case'));
    return;
  }
  if (kase) {
    // the owner talking to the companion about a colleague's conversation: private
    called(msg, 'case', () => cases.ask(kase, text, files, ts));
    return;
  }
  const card = inDm && thr ? inbox.cardOf(ch, thr) : null;
  if (card) {
    // an ask not taken on (yet): the owner's words go to the colleague
    called(msg, 'relay', () => inbox.relay(card, text, ts));
    return;
  }
  const [dkey, draft] = drafts.forThread(ch, tts);
  if (draft && thr && dkey !== null) {
    called(msg, 'draft', () => drafts.revise(dkey, draft, text, ts));
    return;
  }
  const task = threadCase(ch, tts);
  const review = thr && (mentioned || inDm) ? reviews.forReply(ch, thr, text, { others: Boolean(task) }) : null;
  if (review === 'which') {
    called(msg, 'which review', () => reviews.which(ch, tts, user)); // tts is thr here: a review only answers in a thread
  } else if (review) {
    called(msg, 'review answer', () => reviews.answer(review, text, files, ts));
  } else if (task && (mentioned || inDm)) {
    called(msg, 'follow-up', () => tasks.followUp(task, text, files, ts, placeIn(task, ch)));
  } else if (mentioned && !inDm && !(await chat.botIn(ch))) {
    requests.awaitInvite({ channel: ch, ts, thread_ts: thr, text });
  } else if ((mentioned || (inDm && !thr) || topicDm(ch, inDm, thr)) && !(await reviews.fromSlack(ch, tts, ts, text))) {
    called(msg, 'task', () => tasks.start(ch, tts, ts, text));
  }
}

// Handle a private chat's messages since the companion's last reply: ones it missed (it couldn't see them).
export async function replay(channel: string): Promise<void> {
  await chat.replay(channel);
}

export function register(): void {
  chat.onMessage(route);
}
