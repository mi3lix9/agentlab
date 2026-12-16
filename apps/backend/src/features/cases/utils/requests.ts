// The owner's tags on others' messages, and (team / dry-run modes) colleagues asking the owner, via their user token.
//
// Slack-only (chat.actsAsOwner): its callers in shared code reach it only on Slack; it reads the Slack transport
// through slack-ref.ts, so it imports, unused, on other apps.
import { readCap } from '@agentlab/platform/chat/context';
import { DAY_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { chat, send, sentError, slack, type Aim } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP, config, dryRun, log, mode, ownerIn } from '@/core/companion-config.ts';
import * as errands from './errands.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  later,
  save,
  state,
  tasking as tasks,
  type Json,
  type Request,
  type ThreadMessage,
} from '@/features/tasks/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { pause } from '@agentlab/platform/io/time';
import { asString as str } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/platform/utils/text';

// cached lookups: channel kinds, members (answers only, never a failed lookup). Exported for tests.
export const known = new Map<string, boolean>();

// The conversations being collected (state.pending_requests): someone's request until it settles (REQ_SETTLE).
export function pending(): Record<string, Request> {
  state.pending_requests ??= {};
  return state.pending_requests;
}

const DM_CHECK_TRIES = 4;
const DM_CHECK_WAIT_MS = 2000;

// Is this DM the companion's own (not one the owner's token sees)? Failures are deliberately not cached.
export async function ownDm(ch: string): Promise<boolean> {
  const cached = known.get(ch);
  if (cached !== undefined) return cached;
  const s = slack();
  try {
    if (ch === conversations.ownerAim({ app: 'slack' }).channel) {
      known.set(ch, true);
      return true;
    }
  } catch (error) {
    log.warn('owner DM lookup failed:', errorText(error));
  }
  for (let attempt = 1; ; attempt++) {
    try {
      // the bot token reads only DMs it is in (im:history; conversations.members would need im:read)
      await s.client.conversations.history({ channel: ch, limit: 1 });
      known.set(ch, true);
      return true;
    } catch (error) {
      const why = errorText(error);
      if (why.includes('channel_not_found') || why.includes('not_in_channel')) {
        known.set(ch, false);
        return false;
      }
      log.warn('DM check failed:', ch, why, `(try ${attempt} of ${DM_CHECK_TRIES})`);
      if (attempt >= DM_CHECK_TRIES) return false;
      await pause(DM_CHECK_WAIT_MS * attempt); // a Slack hiccup or a dropped lookup passes in seconds
    }
  }
}

async function selfDm(ch: string): Promise<boolean> {
  const k = `self:${ch}`;
  const cached = known.get(k);
  if (cached !== undefined) return cached;
  try {
    const res = await slack().ownerClient().conversations.info({ channel: ch });
    const c = (res.channel ?? {}) as Json;
    const self = Boolean(c['is_im']) && c['user'] === ownerIn('slack');
    known.set(k, self);
    return self;
  } catch {
    return false; // not kept: the next call asks again
  }
}

// Not a bot, deactivated, guest or Slack Connect user.
export async function teamMember(uid: string): Promise<boolean> {
  const k = `member:${uid}`;
  const cached = known.get(k);
  if (cached !== undefined) return cached;
  try {
    const res = await slack().client.users.info({ user: uid });
    const u = (res.user ?? {}) as Json;
    const ok = !(u['is_bot'] || u['deleted'] || u['is_restricted'] || u['is_ultra_restricted']);
    known.set(k, ok);
    return ok;
  } catch {
    return false; // not kept: the next call asks again
  }
}

// Who started this thread, read with the owner's token.
export async function threadRootUser(ch: string, tts: string): Promise<string | null> {
  try {
    const res = await slack().ownerClient().conversations.replies({ channel: ch, ts: tts, limit: 1 });
    const m = (res.messages as Json[] | undefined)?.[0];
    if (!m) return null;
    await slack().warm([m]);
    return slack().botMessage(m) ? null : str(m['user']) || null;
  } catch {
    return null;
  }
}

// Just "@companion", maybe with punctuation (an errand, not a task).
export function bareTag(text: string | null | undefined): boolean {
  return !(text ?? '').replace(/<@[A-Z0-9]+>|[\s\W_]+/g, '');
}

// The owner tagged @companion under someone else's channel message: errand, review or task.
export async function taggedInThread(ev: Json): Promise<void> {
  const ch = str(ev['channel']);
  const thr = str(ev['thread_ts']);
  const text = str(ev['text']);
  if (bareTag(text)) {
    log.info('bare tag in thread', ch, thr, '-> errand');
    await ownerTagged(ev);
  } else if (!(await slack().botIn(ch))) {
    awaitInvite(ev);
  } else if (!(await reviews.fromSlack(ch, thr, str(ev['ts']), text))) {
    log.info('tag with instructions in thread', ch, thr, '-> task');
    await tasks.start(ch, thr, str(ev['ts']), text);
  }
}

const HEAD_TRIES = 3;
const HEAD_WAIT_MS = 1000;

// The first line of a task run in a DM with the companion because it can't post where it was tagged: it names that
// place. A refusal is tried again; one that stays is logged and shown in the hub, never silent.
async function postFrom(to: Aim, where: string, asked: string): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    const head = await send({
      source: 'notice',
      to: 'you',
      title: `From your ${where}: ${firstSentence(asked, 120)}`,
      ...to,
      post: {
        md: `:inbox_tray: **From your ${where}**\n${quote(asked)}`,
        note: "I can't post there, so I'm working on it here. Reply in this thread to steer it.",
      },
    });
    if (head) return head;
    if (attempt >= HEAD_TRIES) break;
    await pause(HEAD_WAIT_MS * attempt);
  }
  const why = sentError() || 'no reason given';
  log.error(`a tag in your ${where} was not taken up: ${why}`);
  COMP.event('failed', `A tag in your ${where} was not taken up`, { detail: why, ok: false });
  return null;
}

// The owner tagged @companion in one of their DMs: errand, or a task run in the owner's DM with the companion.
export async function taggedInDm(ev: Json): Promise<void> {
  const text = str(ev['text']);
  if (bareTag(text)) {
    await ownerTagged(ev);
    return;
  }
  const s = slack();
  const [msgs, c] = await conversation(ev);
  const who = c['user'] ? s.name(str(c['user'])) : str(c['name']) || (Object.keys(c).length ? 'a group' : 'someone');
  const asked = s.ask(text).trim();
  const to = await conversations.aim(null, 'owner', { app: 'slack' });
  const dm = to.channel;
  const head = await postFrom(to, `DM with ${who}`, asked);
  if (head) {
    log.info('tag with instructions in a DM', str(ev['channel']), '-> task');
    await tasks.start(dm, head, head, text, [{ whose: null, kind: 'dm', name: who }, read(msgs)]);
  }
}

// [messages oldest first, conversation info] up to the tag, read with the owner's token.
async function conversation(ev: Json): Promise<[Json[], Json]> {
  const ch = str(ev['channel']);
  const ts = str(ev['ts']);
  const thr = str(ev['thread_ts']);
  const owner = slack().ownerClient();
  const limit = readCap(chat.contextKind(ch), Boolean(thr));
  try {
    let msgs: Json[];
    if (thr) {
      const res = await owner.conversations.replies({ channel: ch, ts: thr, latest: ts, inclusive: true, limit });
      msgs = (res.messages ?? []) as Json[];
    } else {
      const res = await owner.conversations.history({ channel: ch, latest: ts, inclusive: true, limit });
      msgs = ((res.messages ?? []) as Json[]).toReversed();
    }
    const info = await owner.conversations.info({ channel: ch });
    return [msgs, (info.channel ?? {}) as Json];
  } catch (error) {
    log.warn('tagged conversation unreadable:', errorText(error));
    return [[], {}];
  }
}

// Slack messages read with the owner's token -> chat ThreadMessages, for tasks.start.
function read(msgs: readonly Json[]): ThreadMessage[] {
  const s = slack();
  return msgs.map((m) => s.threadMessage(m));
}

// Someone with access tagged @companion where it can't read or post (their DM with the owner, a channel it isn't
// in): the task runs in their DM with the companion.
export async function guestTagged(ev: Json): Promise<void> {
  const s = slack();
  const user = str(ev['user']);
  const [msgs, c] = await conversation(ev);
  const owner = s.name(ownerIn('slack'));
  let where: string;
  let elsewhere: briefs.Elsewhere;
  if (c['is_im']) {
    where = `DM with ${owner}`;
    elsewhere = { whose: s.name(user), kind: 'dm', name: owner };
  } else if (c['is_mpim'] || !Object.keys(c).length) {
    where = 'group DM';
    elsewhere = { whose: s.name(user), kind: 'group-dm', name: '' };
  } else {
    where = `#${str(c['name'])}`;
    elsewhere = { whose: s.name(user), kind: 'channel', name: str(c['name']) };
  }
  const asked = s.ask(str(ev['text'])).trim();
  const to = await conversations.aim(null, 'asker', { person: user, dm: true });
  const dm = to.channel;
  const head = await postFrom(to, where, asked);
  if (head) {
    log.info('guest tag where the bot is not', str(ev['channel']), '->', dm);
    await tasks.start(dm, head, head, str(ev['text']), [elsewhere, read(msgs)], user);
  }
}

// Bare owner tag on someone else's request: start an errand on their messages since the owner's last one.
export async function ownerTagged(ev: Json): Promise<void> {
  const s = slack();
  const ch = str(ev['channel']);
  const ts = str(ev['ts']);
  const thr = str(ev['thread_ts']) || null;
  let msgs: Json[] = [];
  const limit = readCap(chat.contextKind(ch), Boolean(thr));
  try {
    if (thr) {
      const res = await s
        .ownerClient()
        .conversations.replies({ channel: ch, ts: thr, latest: ts, inclusive: true, limit });
      msgs = ((res.messages ?? []) as Json[]).toReversed();
    } else {
      const res = await s.ownerClient().conversations.history({ channel: ch, latest: ts, inclusive: true, limit });
      msgs = (res.messages ?? []) as Json[];
    }
  } catch (error) {
    log.warn('tagged conversation unreadable:', errorText(error));
  }
  const owner = ownerIn('slack');
  const theirs: Json[] = [];
  await s.warm(msgs);
  for (const m of msgs) {
    if (m['user'] === owner) {
      if (theirs.length) break;
      continue;
    }
    if (m['user'] && !s.botMessage(m)) theirs.push(m);
  }
  const own = s.ask(str(ev['text'])).trim();
  const texts = theirs.length
    ? theirs.toReversed().map((m) => s.readable(str(m['text'])))
    : [own || '(see the conversation)'];
  if (own && theirs.length) texts.push(`(${s.name(owner)} added: ${own})`);
  const first = theirs[0];
  const p: Request = {
    ch,
    ts: first ? str(first['ts']) : ts,
    thread_ts: thr,
    user: first ? str(first['user']) : owner,
    tagged: true,
    im: ['im', 'mpim'].includes(str(ev['channel_type'])),
    texts,
    files: theirs.flatMap((m) => (Array.isArray(m['files']) ? (m['files'] as Json[]) : [])),
  };
  log.info('tagged by owner in', ch, 'for', p.user);
  await errands.start(p, own);
}

// Tagged in a channel it isn't in: keep the tag until invited (inviteTick), for up to a day.
export function awaitInvite(ev: Json): void {
  state.awaiting_invite ??= {};
  const ts = str(ev['ts']);
  state.awaiting_invite[ts] = {
    ch: str(ev['channel']),
    thread_ts: str(ev['thread_ts']) || null,
    ts,
    text: str(ev['text']),
    at: Date.now(),
  };
  save();
  log.info('tagged in', str(ev['channel']), 'but not a member: waiting for the invite');
}

// The tags waiting for an invite: started once the bot is in their channel, dropped after a day. Checked every 15 s.
export async function inviteTick(): Promise<void> {
  const waiting = state.awaiting_invite ?? {};
  const now = Date.now();
  if (!Object.keys(waiting).length || now < (state._invite_check ?? 0)) return;
  state._invite_check = now + 15 * SECOND_MS;
  for (const [ts, w] of Object.entries(waiting)) {
    if (now - w.at > DAY_MS) {
      delete waiting[ts];
    } else if (await chat.botIn(w.ch)) {
      delete waiting[ts];
      log.info('invited to', w.ch, ': starting the waiting tag');
      later('a tag after the invite', () => tasks.start(w.ch, w.thread_ts || ts, ts, w.text));
    }
  }
}

// Collect a message not addressed to the companion if it may be someone asking the owner.
export async function notice(ev: Json): Promise<void> {
  const dry = dryRun();
  const s = slack();
  if (!(dry || mode() === 'team') || !s.user) return;
  const ch = str(ev['channel']);
  const ts = str(ev['ts']);
  const user = str(ev['user']);
  const text = str(ev['text']);
  const im = ch.startsWith('D');
  const owner = ownerIn('slack');
  const ok = dry
    ? user === owner && ((im && (await selfDm(ch))) || (!im && text.includes(`<@${owner}>`)))
    : user !== owner && (im || text.includes(`<@${owner}>`)) && (await teamMember(user));
  if (!ok) return;
  const thr = str(ev['thread_ts']) || null;
  const conv = `${ch} ${thr ?? (im ? 'dm' : ts)}`;
  const all = pending();
  all[conv] ??= { ch, ts, thread_ts: thr, user, im, texts: [], files: [] };
  const p = all[conv];
  p.texts.push(s.readable(text));
  if (Array.isArray(ev['files'])) p.files.push(...(ev['files'] as Json[]));
  p.last = Date.now();
  save();
  log.info('request seen from', user, 'in', ch);
}

// The requests whose conversation went quiet for REQ_SETTLE_MS: each triaged.
export function pendingTick(): void {
  const now = Date.now();
  const all = pending();
  for (const [conv, p] of Object.entries(all)) {
    if (now - (p.last ?? 0) >= config.REQ_SETTLE_MS) {
      delete all[conv];
      save();
      later('triage', () => triage(p));
    }
  }
}

// One model call classifies the request: errand, task (heads-up) or nothing.
export async function triage(p: Request): Promise<void> {
  const s = slack();
  const who = s.name(p.user);
  const owner = s.name(ownerIn('slack'));
  let msgs: Json[];
  try {
    const res = await s
      .ownerClient()
      .conversations.history({ channel: p.ch, latest: p.ts, limit: briefs.CASE_READS.triage });
    msgs = ((res.messages ?? []) as Json[]).toReversed();
  } catch {
    msgs = [];
  }
  const earlier = msgs.map(
    (m) => `${s.name(str(m['user']) || '?')}: ${s.readable(str(m['text'])).slice(0, briefs.CASE_READS.earlierChars)}`,
  );
  const res = await t3.triage(briefs.triage(owner, who, earlier, p.texts));
  const found = /\{[\s\S]*\}/.exec(res.text);
  let verdict: Json = {};
  try {
    const parsed: unknown = found ? JSON.parse(found[0]) : {};
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) verdict = parsed as Json;
  } catch {
    verdict = {};
  }
  const kind = str(verdict['kind']) || (verdict['act'] ? 'errand' : Object.keys(verdict).length ? 'nothing' : '');
  const what = str(verdict['what']);
  log.info('triage', p.user, p.ch, kind || res.text);
  if (kind === 'errand') {
    await errands.start(p, what);
  } else if (kind === 'task') {
    await headsUp(p, who, what);
  } else if (!kind) {
    await send({
      source: 'notice',
      to: 'you',
      title: `${who} messaged you`,
      ...(await conversations.aim(null, 'owner')),
      post: {
        md: `:grey_question: Couldn't check whether **${who}**'s message needs anything. Tag me in that conversation if it does.`,
      },
    });
  }
}

async function headsUp(p: Request, who: string, what: string): Promise<void> {
  const s = slack();
  const link = s.permalink(p.ch, p.ts);
  await send({
    source: 'notice',
    to: 'you',
    title: `${who} asked you: ${what}`,
    ...conversations.ownerAim({ app: 'slack' }),
    post: {
      md: `:bulb: **${who}** asked you: ${what || '(see the message)'}${link ? ` · <${link}|open>` : ''}`,
      note: 'Looks like a bigger task, so I left it to you. Tag me there if you want me on it.',
    },
  });
  COMP.event('noticed', `${who} asked you: ${what}`.slice(0, 200), { detail: 'heads-up only; left to you' });
}
