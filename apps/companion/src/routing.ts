// Routes each chat message (chat.onMessage: new words, deduplicated, edits and bots dropped by the transport); the
// owner and people they gave access give work, anyone else gets one refusal.
import * as cases from './cases.ts';
import * as chat from './chat/index.ts';
import { COMP, dryRun, feature, isOwner, requestsChannel } from './config.ts';
import * as drafts from './drafts.ts';
import * as inbox from './inbox.ts';
import * as jobCommands from './jobcommands.ts';
import { later } from './later.ts';
import * as machine from './machine.ts';
import * as requests from './requests.ts';
import * as reviews from './reviews.ts';
import * as autoReply from './autoReply.ts';
import * as prompts from './prompts.ts';
import type { Message } from './shapes.ts';
import { key, save, state, taskIn } from './state.ts';
import * as tasks from './tasks.ts';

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
    await chat.post(channel, threadTs, `Hi, I'm a private assistant and only take tasks from my owner${can}.`);
  } else {
    await chat.post(
      channel,
      threadTs,
      `Hi ${chat.mention(String(user))}, I only take tasks from ${chat.mention(chat.owner(channel))}${can}.`,
    );
  }
}

// Someone who isn't an admin asked for work in a group whose asks stay in it: told so once per thread, and no turn.
async function refuseNotAdmin(channel: string, threadTs: string, user: string): Promise<void> {
  const k = `admin:${key(channel, threadTs)}:${user}`;
  if (state.refused.includes(k)) return;
  state.refused.push(k);
  save();
  await chat.post(channel, threadTs, `Hi ${chat.mention(user)}, only this group's admins can ask me for work here.`);
}

// Can this colleague ask for pull request reviews here (the hub's setting; never in dry run)?
async function reviewsFrom(user: string | null, channel: string): Promise<boolean> {
  const who = COMP.setting('review_requests');
  if (isOwner(user) || dryRun() || who === 'off') return false;
  if (chat.hasAccessIn(channel, user)) return true;
  // who is a member: Slack's workspace says
  const team = who === 'team' && user !== null && chat.slackTransport(user) !== undefined;
  return team && (await requests.teamMember(String(user)));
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

export async function route(msg: Message): Promise<void> {
  const { channel: ch, ts, user, thread: thr, dm: inDm } = msg;
  const called = await autoReply.needed(msg); // auto-reply: untagged, but it should answer
  const mentioned = msg.mentioned || Boolean(called);
  const text = called?.act === 'chime' ? msg.raw_text + prompts.chimeNote(called.why) : msg.raw_text;
  const files = msg.files.length ? msg.files : null;
  const ev = msg.native ?? {}; // the transport's own event: only the owner-acting (Slack) features read it
  const tts = thr ?? ts;
  const followed = thr ? taskIn(ch, thr) : undefined;
  if (followed) cases.inThread(followed, msg); // a case follows its whole thread, whoever writes, tagged or not
  if (ch === requestsChannel() && inbox.route(msg)) return;
  const words = chat.ask(text, ch).trim();
  if (
    isOwner(user) &&
    jobCommands.parse(words) &&
    (msg.mentioned || (inDm && (await ownDm(ch)))) &&
    (await jobCommands.handle(ch, tts, words, `the owner in ${chat.appName(ch)}`))
  ) {
    return;
  }
  const ownerTag = msg.mentioned && isOwner(user) && chat.actsAsOwner(ch); // a real tag: an untagged reply never acts as the owner
  const im = ev['channel_type'] === 'im' || ev['channel_type'] === 'mpim';
  if (ownerTag && im && !(await requests.ownDm(ch))) {
    later('tagged in a DM', () => requests.taggedInDm(ev));
    return;
  }
  if (
    ownerTag &&
    thr &&
    !inDm &&
    !taskIn(ch, thr) &&
    !reviews.inThread(ch, thr) &&
    !['', chat.owner(ch)].includes((await requests.threadRootUser(ch, thr)) ?? '')
  ) {
    later('tagged in a thread', () => requests.taggedInThread(ev));
    return;
  }
  if (!(mentioned || (inDm && (await ownDm(ch))))) {
    // the owner can turn errands off
    if (chat.actsAsOwner(ch) && feature(chat.appOf(ch), 'errands')) await requests.notice(ev);
    return;
  }
  if (
    !isOwner(user) &&
    !taskIn(ch, tts) &&
    (await reviewsFrom(user, ch)) &&
    (await botReads(msg)) &&
    (await reviews.fromSlack(ch, tts, ts, text, { by: user, anyWords: !chat.hasAccessIn(ch, user) }))
  ) {
    return;
  }
  if (!chat.hasAccessIn(ch, user)) {
    if (!inDm || (await ownDm(ch))) await refuse(ch, tts, user);
    return;
  }
  if (!isOwner(user)) {
    // T3 has no restricted turn, so where a group's asks stay in it only its admins give work
    if (chat.groupDirect(ch) && !(await chat.isAdmin(ch, String(user)))) {
      await refuseNotAdmin(ch, tts, String(user));
      return;
    }
    const task = taskIn(ch, tts);
    if (!task && mentioned && chat.actsAsOwner(ch) && !(await botReads(msg))) {
      later('a guest tagged it', () => requests.guestTagged(ev));
      return;
    }
    if (task) later('follow-up', () => tasks.followUp(task, text, files, ts, 'thread', user));
    else if (mentioned || !thr || topicDm(ch, inDm, thr)) {
      later('task', () => tasks.start(ch, tts, ts, text, null, user));
    }
    return;
  }
  const found = inDm && thr && !taskIn(ch, thr) ? cases.at(ch, thr) : null;
  const kase = found?.[0];
  // the copy stays a copy: taken as written in 🔒
  if (found?.[1] === 'copy' && machine.split(found[0])) await cases.moved(found[0], text, ts);
  const asked = chat.ask(text).trim();
  if (kase && !files && tasks.isSideQuestion(asked)) {
    later('side reply', () => tasks.sideReply(kase, asked, ts, 'case'));
    return;
  }
  if (kase && machine.running(kase) && machine.asking(kase)) {
    // the agent asked the owner there: the answer
    cases.heard(kase, String(user), text, files, { private: true });
    later('follow-up', () => tasks.followUp(kase, text, files, ts, 'case'));
    return;
  }
  if (kase) {
    // the owner talking to the companion about a colleague's conversation: private
    later('case', () => cases.ask(kase, text, files, ts));
    return;
  }
  const card = inDm && thr ? inbox.cardOf(ch, thr) : null;
  if (card) {
    // an ask not taken on (yet): the owner's words go to the colleague
    later('relay', () => inbox.relay(card, text, ts));
    return;
  }
  const [dkey, draft] = drafts.forThread(ch, tts);
  if (draft && thr && dkey !== null) {
    later('draft', () => drafts.revise(dkey, draft, text, ts));
    return;
  }
  const task = taskIn(ch, tts);
  const review = thr && (mentioned || inDm) ? reviews.forReply(ch, thr, text, { others: Boolean(task) }) : null;
  if (review === 'which') {
    later('which review', () => reviews.which(ch, tts)); // tts is thr here: a review only answers in a thread
  } else if (review) {
    later('review answer', () => reviews.answer(review, text, files, ts));
  } else if (task && (mentioned || inDm)) {
    later('follow-up', () => tasks.followUp(task, text, files, ts, 'thread'));
  } else if (mentioned && !inDm && !(await chat.botIn(ch))) {
    requests.awaitInvite({ channel: ch, ts, thread_ts: thr, text });
  } else if ((mentioned || (inDm && !thr) || topicDm(ch, inDm, thr)) && !(await reviews.fromSlack(ch, tts, ts, text))) {
    later('task', () => tasks.start(ch, tts, ts, text));
  }
}

// Handle a private chat's messages since the companion's last reply: ones it missed (it couldn't see them).
export async function replay(channel: string): Promise<void> {
  await chat.replay(channel);
}

export function register(): void {
  chat.onMessage(route);
}
