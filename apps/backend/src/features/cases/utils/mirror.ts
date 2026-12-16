// A case's mirror: the colleague's thread, copied message by message into the case's copy thread, so the owner reads
// exactly what was said there, by whom, where and when. A copy is never a summary. The chat app is the source of
// truth: sync() reads the whole thread and brings the copies in line with it (new messages copied in order, edits
// applied, deletions shown), so running it again changes nothing. It runs whenever the thread changes and in a sweep
// of live threads for anything those missed. On Slack a copy shows the message's own blocks (slack-mirror.ts);
// elsewhere its words as Markdown under a head line.
import { createHash } from 'node:crypto';
import { plural } from '@agentlab/core/text-rules';
import { pause } from '@agentlab/platform/io/time';
import { pyDumps } from '@agentlab/platform/utils/json';
import type { LineData, LineKind, LineRow, LineSide, LineState } from '@agentlab/platform/companion';
import type { PostOptions } from '@agentlab/platform/chat';
import { aimAt, chat, send, upload } from '@/features/channels/index.ts';
import { config, isOwner, log } from '@/core/companion-config.ts';
import {
  moveAttachment,
  moveCopy,
  attachments,
  keyOf,
  later,
  machine,
  save,
  state,
  whenReachable,
  writeLines,
  type Attachment,
  type CopyRecord,
  type CopyState,
  type Json,
  type Mirror,
  type Task,
  type ThreadMessage,
} from '@/features/tasks/index.ts';
import * as summary from './summary.ts';
import { head as headOf } from '@/features/conversations/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { say } from '@agentlab/platform/chat/when';
import { errorText } from '@agentlab/platform/utils/text';
import { DAY_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

export const SWEEP_EVERY_MS = MINUTE_MS;
export const ALIVE_MS = DAY_MS; // a thread quiet this long is no longer swept; its next message syncs it again
export const EDIT_SETTLE_MS = 20 * SECOND_MS; // a copy follows an edit once it has held this long (apps stream an answer by edits)
export const RUNAWAY_POSTS = 150; // at most this many new copies per case in RUNAWAY_WINDOW_MS
export const RUNAWAY_WINDOW_MS = 10 * MINUTE_MS;

// The Slack layout of copies (slack-mirror.ts), set while Slack runs.
export interface SlackCopies {
  skipped(msg: Json): boolean;
  sig(msg: Json): string;
  who(msg: Json): [string, string];
  content(msg: Json): [string, 'markdown' | 'slack'];
  summary(name: string, msg: Json): string;
  head(task: Task, there: string, msg: Json, mark?: string): Json;
  body(msg: Json): Json[];
  plainBody(msg: Json): Json[];
  post(
    here: readonly [string, string],
    text: string,
    blocks: Json[],
    plain: Json[],
    files: Attachment[],
  ): Promise<string>;
  update(here: readonly [string, string], ts: string, text: string, blocks: Json[], plain: Json[]): Promise<void>;
  gone(here: readonly [string, string], copy: string, who: string): Promise<void>;
}

let slackCopies: SlackCopies | null = null;

export function useSlackCopies(copies: SlackCopies | null): void {
  slackCopies = copies;
}

const busy = new Map<string, boolean>(); // task key -> another sync was asked for while one ran
const clearing = new Set<string>(); // tasks whose old copies are being deleted right now

// Is the task's thread mirrored: a case with a copy thread elsewhere (an errand's thread is the owner's). Never a group
// whose asks stay in it (config.FEATURES group_direct).
export function follows(task: Task): boolean {
  const c = task.case;
  if (chat.staysThere(task.channel, config.colleagueDmsPrivate())) return false; // a group whose asks stay in it, even a case opened before
  return Boolean(c?.copy && (c.copy.ch !== task.channel || c.copy.ts !== task.thread_ts));
}

// A new case: the mirror copies the whole thread, from its first message.
export function begin(task: Task): void {
  task.mirror = { since: '', latest: 0, copies: {} };
}

// The mirrored task whose thread is at `ts`, or holds the message `ts`, or whose private thread is at `ts`.
function taskAt(channel: string, ts: string): Task | null {
  for (const t of Object.values(state.tasks)) {
    if (!follows(t)) continue;
    const priv = privateThread(t);
    if (priv?.[0] === channel && priv[1] === ts) return t;
    if (t.channel === channel && (t.thread_ts === ts || (t.mirror && ts in t.mirror.copies))) return t;
  }
  return null;
}

// A message changed (anyone's, the companion's posts too): if it is in a mirrored thread, sync it now.
export function changed(channel: string, ts: string): void {
  const task = ts ? taskAt(channel, ts) : null;
  if (task) later('mirror', () => sync(task));
}

// Sync every live mirrored thread, and resume the deletion of old copies a restart stopped.
export async function sweep(): Promise<void> {
  const now = Date.now();
  for (const t of Object.values(state.tasks)) {
    const m = t.mirror;
    if (!m) continue;
    const [done, all] = progress(t);
    if (follows(t) && (machine.running(t) || done < all || now - m.latest < ALIVE_MS)) await sync(t);
    if (m.clearing && !clearing.has(keyOf(t))) later('clear old copies', () => clear(t));
  }
}

// Bring the case's copies in line with the thread. One sync per task at a time; one asked for meanwhile runs after.
export async function sync(task: Task): Promise<void> {
  const k = keyOf(task);
  if (busy.has(k)) {
    busy.set(k, true);
    return;
  }
  busy.set(k, false);
  try {
    let again = true;
    while (again) {
      await syncOnce(task);
      again = busy.get(k) ?? false;
      busy.set(k, false);
    }
  } finally {
    busy.delete(k);
  }
}

function counted(m: Mirror, msg: ThreadMessage, where: string): boolean {
  return !(m.since && Number(msg.ts) <= Number(m.since)) && !skipped(msg, where);
}

async function syncOnce(task: Task): Promise<void> {
  if (!follows(task)) return;
  const msgs = await chat.replies(task.channel, task.thread_ts);
  if (msgs === null) return;
  let m = task.mirror;
  if (!m) {
    // a case from before the mirror: it copies what comes from now on
    const newest =
      msgs
        .map((x) => x.ts)
        .sort((a, b) => Number(a) - Number(b))
        .at(-1) ?? '';
    m = { since: newest, latest: 0, copies: {} };
    task.mirror = m;
  }
  m.latest = Math.max(m.latest, ...msgs.map((x) => chat.sentAt(x)));
  const here = place(task);
  const there = whereOf(task);
  const present = new Set(msgs.map((x) => x.ts));
  for (const msg of msgs) {
    if (!counted(m, msg, task.channel)) continue;
    const c = m.copies[msg.ts];
    if (msg.deleted) {
      if (c && c.state !== 'deleted') await deleted(task, here, c);
    } else if (c === undefined || c.state === 'failed') {
      if (!(await copy(task, m, here, there, msg, c ?? null))) break; // the rest wait, so copies keep the thread's order
    } else if (c.state !== 'deleted' && settled(c, sig(msg, task.channel))) {
      await edited(task, here, there, msg, c);
    }
  }
  m.total = msgs.filter((x) => counted(m, x, task.channel)).length;
  const lines = await publish(task, msgs, there);
  summary.maybe(task, lines);
  chat.keep(task.channel, task.thread_ts); // a capped log must not forget what the copy is compared with
  for (const [ts, c] of Object.entries(m.copies)) {
    // only an app that reports deletions can tell "deleted" from "no longer in what was kept"
    if (chat.knowsDeletions(task.channel) && !present.has(ts) && c.state !== 'deleted') await deleted(task, here, c);
  }
  save();
}

// Give the hub every case's conversation, old ones the sweep no longer visits too: read and published (with a summary
// when long); nothing is copied or posted. Paced, one thread a second.
export async function backfill(): Promise<void> {
  for (const t of Object.values(state.tasks)) {
    if (!t.case || !t.channel || !t.thread_ts) continue;
    const msgs = await whenReachable(() => chat.replies(t.channel, t.thread_ts));
    if (msgs?.length) {
      summary.maybe(t, await publish(t, msgs, whereOf(t)));
    }
    await pause(1000);
  }
  log.info('case conversations published for the hub');
}

// [messages copied, messages in the thread] at the last sync; [0, 0] for a task without a mirror.
export function progress(task: Task): [number, number] {
  const m = task.mirror;
  if (!m) return [0, 0];
  const copied = Object.values(m.copies).filter((c) => c.state !== 'failed').length;
  return [copied, Math.max(m.total ?? 0, copied)];
}

// The companion's own messages in a copy thread, its head excluded.
async function mine(ch: string, head: string): Promise<string[]> {
  return ((await chat.replies(ch, head)) ?? []).filter((x) => x.me && x.ts !== head).map((x) => x.ts);
}

// Delete old copy threads of the case (it was copied again under a new head): recorded in the mirror, so the hub shows
// how far it got and a restart resumes it, then run in the background.
export async function startClearing(task: Task, ch: string, heads: string[]): Promise<void> {
  let total = 0;
  for (const h of heads) total += (await mine(ch, h)).length + 1;
  if (!task.mirror) begin(task);
  if (task.mirror) task.mirror.clearing = { ch, heads, done: 0, total };
  save();
  later('clear old copies', () => clear(task));
}

// Delete what the clearing record names: every message the companion posted in each old thread, then its head, paced
// to the app's limits, the count saved as it goes. One run per task at a time.
export async function clear(task: Task): Promise<void> {
  const k = keyOf(task);
  if (clearing.has(k)) return;
  clearing.add(k);
  try {
    const c = task.mirror?.clearing;
    while (c?.heads.length) {
      const head = c.heads[0] ?? '';
      for (const ts of await mine(c.ch, head)) {
        await chat.del(c.ch, ts);
        c.done += 1;
        if (c.done % 25 === 0) save();
      }
      await chat.del(c.ch, head);
      c.done += 1;
      c.heads = c.heads.slice(1);
      const kase = task.case;
      if (kase?.copy && kase.private.ts === head) kase.private = { ...kase.private, ts: kase.copy.ts };
      save();
      log.info('old copy thread deleted:', c.ch, head);
    }
    if (task.mirror) delete task.mirror.clearing;
    save();
  } finally {
    clearing.delete(k);
  }
}

// Keep the case in the database for the hub: the colleague's thread and, in a two-thread case, the owner's private
// thread with the companion; the colleague's thread's rows.
async function publish(task: Task, msgs: readonly ThreadMessage[], there: string): Promise<LineRow[]> {
  const lines = msgs.filter((msg) => !skipped(msg, task.channel)).map((msg) => line(task, task.channel, there, msg));
  const priv = privateThread(task);
  const talk = priv ? ((await chat.replies(priv[0], priv[1])) ?? []).filter((x) => x.ts !== priv[1]) : [];
  const ownLines = priv
    ? talk.filter((x) => !skipped(x, priv[0])).map((x) => line(task, priv[0], `You ↔ ${config.NAME}`, x, 'private'))
    : [];
  // an app that gives a thread's whole history makes these the case's whole conversation, so rows that no longer
  // belong go; Telegram's log is capped, so its older rows stay
  writeLines([...lines, ...ownLines], chat.knowsDeletions(task.channel) ? keyOf(task) : undefined);
  return lines;
}

// The owner's private thread with the companion, only where it is a thread of its own.
function privateThread(task: Task): [string, string] | null {
  const c = task.case;
  const old = task.mirror?.clearing;
  if (!c || !machine.split(task) || old?.heads.includes(c.private.ts)) return null;
  return [c.private.ch, c.private.ts];
}

function slackFor(where: string): SlackCopies | null {
  return chat.slackTransport(where) ? slackCopies : null;
}

function native(msg: ThreadMessage): Json {
  if (!msg.native) throw new Error('a Slack message keeps its own');
  return msg.native;
}

function line(task: Task, ch: string, there: string, msg: ThreadMessage, side: LineSide = 'thread'): LineRow {
  const sm = slackFor(ch);
  const [name, avatar] = sm ? sm.who(native(msg)) : [whoWrote(msg, ch), msg.user ? chat.avatar(msg.user) : ''];
  const kind: LineKind = msg.me ? 'companion' : msg.bot ? 'app' : isOwner(msg.user) ? 'owner' : 'person';
  const st: LineState = msg.deleted ? 'deleted' : msg.edited ? 'edited' : 'said';
  const [text, markup] = sm ? sm.content(native(msg)) : [chat.readable(msg.raw_text, ch).trim(), 'markdown' as const];
  const data: LineData = {
    ts: msg.ts,
    who: name,
    kind,
    avatar,
    app: chat.appOf(ch),
    where: there,
    text: msg.deleted ? '' : text,
    markup,
    files: msg.files.map((f) => (typeof f['name'] === 'string' && f['name'] ? f['name'] : 'file')),
    state: st,
    link: chat.link(ch, msg.ts),
    side,
  };
  return { id: `${keyOf(task)}|${msg.ts}`, task: keyOf(task), at: chat.sentAt(msg), data };
}

// Is the message changed from its copy and done changing (unchanged for EDIT_SETTLE_MS)?
function settled(c: CopyRecord, signature: string): boolean {
  if (signature === c.sig) return false;
  const now = Date.now();
  if (c.seen !== signature) {
    c.seen = signature;
    c.seen_at = now;
  }
  return now - (c.seen_at ?? now) >= EDIT_SETTLE_MS;
}

// Room for one more new copy in this case; records it when there is.
function mayPost(task: Task): boolean {
  const m = task.mirror;
  if (!m) return false;
  const now = Date.now();
  const recent = (m.posted ?? []).filter((t) => now - t < RUNAWAY_WINDOW_MS);
  if (recent.length >= RUNAWAY_POSTS) {
    m.posted = recent;
    return false;
  }
  m.posted = [...recent, now];
  return true;
}

// The case's copy thread: the mirror writes nowhere else.
function place(task: Task): [string, string] {
  const copy = task.case?.copy;
  if (!copy) throw new Error('a mirror needs a case with a copy');
  return [copy.ch, copy.ts];
}

function whereOf(task: Task): string {
  const name = chat.channelName(task.channel);
  return name ? `#${name}` : chat.isDm(task.channel) ? `DM with ${config.NAME}` : 'a private conversation';
}

// The app's notices (someone joined or left): nobody's words, never copied.
function skipped(msg: ThreadMessage, where: string): boolean {
  const sm = slackFor(where);
  return sm ? sm.skipped(native(msg)) : msg.notice;
}

// The same signature as the Python companion computed (json.dumps(sort_keys=True, default=str)).
export function hashed(value: unknown): string {
  return createHash('sha1')
    .update(pyDumps(value, { sortKeys: true }))
    .digest('hex')
    .slice(0, 16);
}

// What the message says, as its copy shows it (and its files). A change is an edit.
function sig(msg: ThreadMessage, where: string): string {
  const sm = slackFor(where);
  if (sm) return sm.sig(native(msg));
  return hashed([msg.raw_text, msg.files.map((f) => f['id'] ?? f['name'] ?? null)]);
}

function whoWrote(msg: ThreadMessage, where: string): string {
  const sm = slackFor(where);
  if (sm) return sm.who(native(msg))[0];
  return msg.me ? config.NAME : msg.name || 'An app';
}

// A copy as Markdown: who, where (a link to the message), when, an edit mark; then the words.
function md(task: Task, there: string, msg: ThreadMessage, mark = ''): string {
  const link = chat.link(task.channel, msg.ts);
  const at = link ? `[${there}](${link})` : there;
  return headOf({
    kind: 'mirror',
    me: config.NAME,
    who: whoWrote(msg, task.channel),
    where: at,
    when: say(chat.sentAt(msg), 'stamp'),
    ask: chat.readable(msg.raw_text).trim(),
    ...(mark ? { mark } : {}),
  }).md;
}

// A line naming the files that didn't come through, and why ('' when all did).
function missed(files: readonly Attachment[]): string {
  const said = files
    .filter((a) => a.state !== 'sent' && a.state !== 'ready')
    .map((a) => `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`)
    .join(' · ');
  return said ? `:paperclip: _${said}_` : '';
}

function summaryOf(name: string, msg: ThreadMessage, where: string): string {
  const sm = slackFor(where);
  if (sm) return sm.summary(name, native(msg));
  const words = firstSentence(chat.readable(msg.raw_text), 150);
  const n = msg.files.length;
  if (words) return `${name}: ${words}`;
  return n ? `${name} sent ${plural(n, 'file')}` : name;
}

// Post a copy, files and all: its ts ('' when the app doesn't say where an upload landed). Throws when refused, or when
// the case already posted RUNAWAY_POSTS copies lately.
async function post(
  task: Task,
  here: [string, string],
  there: string,
  msg: ThreadMessage,
  files: Attachment[],
  mark = '',
): Promise<string> {
  if (!mayPost(task)) {
    log.warn('mirror held: too many copies lately in', keyOf(task));
    throw new Error(`held: over ${RUNAWAY_POSTS} copies in ${RUNAWAY_WINDOW_MS / MINUTE_MS} min`);
  }
  const ch = task.channel;
  const name = whoWrote(msg, ch);
  const sm = slackFor(ch);
  if (sm) {
    const n = native(msg);
    return sm.post(
      here,
      summaryOf(name, msg, ch),
      [sm.head(task, there, n, mark), ...sm.body(n)],
      sm.plainBody(n),
      files,
    );
  }
  const text = md(task, there, msg, mark);
  const ready = files.filter((a) => a.state === 'ready');
  if (ready.length) {
    try {
      const ts = await upload(
        aimAt(here[0], here[1], 'owner'),
        ready.map((a) => a.path),
        text,
        true,
      );
      for (const a of ready) a.state = moveAttachment(a.state, { type: 'send' });
      return ts ?? '';
    } catch (error) {
      log.warn('mirror upload failed:', error);
      for (const a of ready) {
        a.state = moveAttachment(a.state, { type: 'fail' });
        a.note = `${chat.APP()} didn't take it: ${String(error).slice(0, 120)}`;
      }
    }
  }
  const note = missed(files) || null;
  return chat.must(await copyNote(task, here, summaryOf(name, msg, ch), { md: text, note }), 'the copy');
}

// One copy (or the note that one is gone) posted into the owner's thread and recorded.
function copyNote(
  task: Task,
  here: readonly [string, string],
  title: string,
  post: PostOptions,
): Promise<string | null> {
  return send({
    source: 'notice',
    task: keyOf(task),
    to: 'you',
    title,
    text: post.md ?? title,
    ...aimAt(here[0], here[1], 'owner'),
    post,
  });
}

function folder(task: Task): string {
  return `mirror/${keyOf(task).replace(/[^\w.-]+/g, '_')}`;
}

// A message not copied yet (or whose copy failed): copy it. False when the app refused it.
async function copy(
  task: Task,
  m: Mirror,
  here: [string, string],
  there: string,
  msg: ThreadMessage,
  c: CopyRecord | null,
): Promise<boolean> {
  const name = whoWrote(msg, task.channel);
  const files = await attachments.fetched(msg.files, folder(task));
  let outcome: CopyState = 'copied';
  let ts = '';
  let note = '';
  try {
    ts = await post(task, here, there, msg, files);
  } catch (error) {
    outcome = 'failed';
    note = errorText(error).slice(0, 200);
  }
  m.copies[msg.ts] = {
    ts: msg.ts,
    who: name,
    copy: ts,
    state: c ? moveCopy(c.state, { type: outcome === 'copied' ? 'copy' : 'fail' }) : outcome,
    sig: sig(msg, task.channel),
    files,
    note,
  };
  return outcome === 'copied';
}

// The message changed: its copy is changed in place to show it as it is now. It is posted again only when it can't be
// changed (its files changed, the app never said where it landed, or the copy is gone); any other refusal leaves the
// signature old, so a later sync tries in place again: an edit never becomes a second copy.
async function edited(
  task: Task,
  here: [string, string],
  there: string,
  msg: ThreadMessage,
  c: CopyRecord,
): Promise<void> {
  const ch = task.channel;
  const name = whoWrote(msg, ch);
  const mark = msg.edited ? 'edited' : '';
  const sameFiles =
    JSON.stringify(msg.files.map((f) => f['name'] ?? null)) === JSON.stringify(c.files.map((a) => a.name));
  const files = sameFiles ? c.files : await attachments.fetched(msg.files, folder(task));
  let ts = sameFiles ? c.copy : '';
  if (ts) {
    try {
      const sm = slackFor(ch);
      if (sm) {
        const n = native(msg);
        const head = sm.head(task, there, n, mark);
        await sm.update(here, ts, summaryOf(name, msg, ch), [head, ...sm.body(n)], [head, ...sm.plainBody(n)]);
      } else if (c.files.length) {
        await chat.updateCaption(here[0], ts, md(task, there, msg, mark));
      } else {
        chat.must(
          await chat.update(here[0], ts, summaryOf(name, msg, ch).slice(0, 3000), { md: md(task, there, msg, mark) }),
          'it',
        );
      }
    } catch (error) {
      const why = String(error instanceof Error ? error.message : error);
      if (!chat.gone(here[0], why)) {
        log.warn('mirror edit refused, trying again later:', why.slice(0, 160));
        return;
      }
      log.info('mirror copy gone, copying again:', why.slice(0, 160));
      ts = '';
    }
  }
  if (!ts) {
    try {
      ts = await post(task, here, there, msg, sameFiles ? [] : files, mark);
    } catch (error) {
      log.warn('mirror edit not copied:', error);
      return;
    }
  }
  c.copy = ts || c.copy;
  c.state = moveCopy(c.state, { type: 'edit' });
  c.sig = sig(msg, ch);
  c.files = files;
}

// The message is gone: its copy says so (or, never copied, it is just marked).
async function deleted(task: Task, here: [string, string], c: CopyRecord): Promise<void> {
  if (c.state === 'copied' || c.state === 'edited') {
    try {
      const sm = slackFor(here[0]);
      if (sm) {
        await sm.gone(here, c.copy, c.who);
      } else {
        const text = `:wastebasket: _**${c.who}** deleted this message_`;
        const said = `${c.who} deleted a message`;
        const done = c.copy ? await chat.update(here[0], c.copy, said, { md: text }) : false;
        if (!done) chat.must(await copyNote(task, here, said, { md: text }), 'it');
      }
    } catch (error) {
      log.warn('mirror deletion not shown:', error);
      return;
    }
  }
  c.state = moveCopy(c.state, { type: 'delete' });
}
