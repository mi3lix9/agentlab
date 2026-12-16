// Product-update drafts (product-updates/<id>/: update.md, images or a video, ready.json written last), previewed to
// the owner.
import { basename, join } from 'node:path';
import { pause } from '@agentlab/platform/io/time';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { fileText, folderNames, mtimeNsOf, pathExists, statOf } from '@/core/files.ts';
import type { PostOptions } from '@agentlab/platform/chat';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat, send, sentError, upload } from '@/features/channels/index.ts';
import { conversations, head as headOf, type HeadFacts } from '@/features/conversations/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { COMP, config, log, owner, publishChannel } from '@/core/companion-config.ts';
import { notices } from '@/features/outbox/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { projects } from '@/features/chats/index.ts';
import { moveDraft, buttons, later, save, state, type Button, type Draft, type Json } from '@/features/tasks/index.ts';
import { CAPTION_MAX, chars, firstSentence, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';

// The folder the agent writes the drafts in, as the companion sees it and as the agent does.
export const draftsFolder = (): string => join(config.FILES, 'product-updates');
export const agentDraftsFolder = (): string => `${config.AGENT_FILES}/product-updates`;
const IMAGE_REF = /^[ \t]*!\[[^\]]*\]\([^)]*\)[ \t]*\n?/gm;

export const VIDEOS = ['.mp4', '.mov', '.webm'];
const IMAGES = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
// Slack takes up to 1 GB; a weekly update's video is 20-50 MB, so anything near this is a mistake (tests lower it)
export const limits = { maxMb: 200 };

type Posted = NonNullable<Draft['posted']>;

function endsWith(name: string, exts: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return exts.some((e) => lower.endsWith(e));
}

function isFile(p: string): boolean {
  try {
    return statOf(p).file;
  } catch {
    return false;
  }
}

// A file's mtime in whole ms (cut from the nanoseconds): a draft already previewed, whose mtime was kept rounded, isn't
// previewed again.
function mtimeOf(p: string): number {
  return Number(mtimeNsOf(p) / 1_000_000n);
}

function readMeta(d: string): Json {
  const meta: unknown = JSON.parse(fileText(join(d, 'ready.json')));
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) throw new Error('ready.json is not an object');
  return meta as Json;
}

// The draft folder `d`'s update.md without its image lines.
export function textOf(d: string): string {
  const text = fileText(join(d, 'update.md'));
  return text
    .replace(IMAGE_REF, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// textOf(d), and the attachments: ready.json's "images" as given, else any videos then images.
function files(d: string, meta: Json): [string, string[]] {
  const names = folderNames(d);
  const videos = names.filter((f) => endsWith(f, VIDEOS)).sort();
  const listed = Array.isArray(meta['images']) ? (meta['images'] as unknown[]).map(String) : [];
  const imgs = listed.length ? listed : [...videos, ...names.filter((f) => endsWith(f, IMAGES)).sort()];
  const text = textOf(d);
  return [text, imgs.map((f) => join(d, f)).filter(isFile)];
}

export function hasVideo(paths: Iterable<string>): boolean {
  return [...paths].some((p) => endsWith(p, VIDEOS));
}

// Why these can't be uploaded, or ''.
function tooBig(paths: Iterable<string>): string {
  for (const p of paths) {
    const mb = statOf(p).size / 2 ** 20;
    if (mb > limits.maxMb) {
      return `${basename(p)} is ${mb.toFixed(0)} MB, over the ${limits.maxMb} MB upload cap. Make it smaller, then rewrite ready.json.`;
    }
  }
  return '';
}

// What a draft's message is in the record: its preview to the owner, or the update posted to the channel.
interface Delivery {
  source: 'notice' | 'post';
  audience: 'owner' | 'thread'; // the preview is the owner's alone; the update is for everyone in its channel
  to: string;
  title: string;
}

const PREVIEW: Delivery = { source: 'notice', audience: 'owner', to: 'you', title: 'Draft preview' };

// Post text plus screenshots (or a video) as one message, recorded once; returns where it landed.
async function deliver(
  channel: string,
  textMd: string,
  images: string[],
  threadTs: string | null = null,
  as: Delivery = PREVIEW,
): Promise<Posted> {
  const message = { ...as, text: textMd, channel, thread: threadTs };
  if (images.length) {
    const problem = tooBig(images);
    if (problem) throw new Error(problem);
    const since = Date.now() - 5 * SECOND_MS;
    let ts: string | null = null;
    await send({
      ...message,
      filesOnly: true,
      upload: async () => {
        const to = aimAt(channel, threadTs, as.audience);
        const landed = await upload(to, images, textMd, !threadTs); // a video: processed
        ts = threadTs ? null : landed || null;
        return images.map((i) => basename(i));
      },
      landed: async () => {
        if (!ts && !threadTs) ts = await findUpload(channel, since);
        return ts;
      },
    });
    return { channel, ts, files: true, ...(chars(textMd) > CAPTION_MAX ? { apart: true } : {}) };
  }
  const notify = firstSentence(textMd, 300);
  return { channel, ts: await send({ ...message, notify, post: { md: textMd } }) };
}

// A line to the owner in a draft's thread, recorded.
function tell(dm: string, thread: string | null, title: string, post: PostOptions): Promise<string | null> {
  return send({
    source: 'notice',
    to: 'you',
    title,
    text: post.md ?? post.note ?? title,
    ...aimAt(dm, thread, 'owner'),
    post,
  });
}

// draft key -> the ready.json mtime already reported as too big to preview. Exported for tests.
export const refused = new Map<string, number>();

// The ts of the bot's newest message with files since `since`, when the upload didn't say.
async function findUpload(channel: string, since: string | number, tries = 5): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const ts = await chat.findUpload(channel, since);
    if (ts) return ts;
    if (i < tries - 1) await pause(1000); // the message appears shortly after the upload returns
  }
  return null;
}

// Rewrite the posted message in place.
async function edit(st: Draft, textMd: string): Promise<string> {
  const p: Posted = st.posted ?? { channel: publishChannel(), ts: null, files: true };
  if (!p.ts) {
    const thread = st.thread;
    p.ts = thread ? await findUpload(p.channel, thread, 1) : null; // the thread's own id: each app reads it as it counts
    if (!p.ts) throw new Error(`couldn't find the posted message in ${chat.channelRef(p.channel)}`);
    st.posted = p;
  }
  if (p.files) {
    // a text that went as messages of its own has no caption to rewrite, and a cut copy must not be written onto the files
    if (p.apart || chars(textMd) > CAPTION_MAX) {
      throw new Error("its text went as messages of their own, so it can't be edited in place: post the new one again");
    }
    await chat.updateCaption(p.channel, p.ts, textMd);
  } else {
    chat.must(await chat.update(p.channel, p.ts, firstSentence(textMd, 300), { md: textMd }), 'the edit');
  }
  return p.channel;
}

// [head, foot, buttons] of the message that posts or discards the draft in `dm`; the foot goes under the buttons.
// Exported for tests.
export function choices(key: string, rev: number, st: Draft, video = false, dm = ''): [string, string, Button[]] {
  let head: string;
  let go: string;
  let stop: string;
  let foot: string;
  if (st.status === 'editing') {
    const ch = st.posted ? st.posted.channel : publishChannel();
    head = `**Edit of the post in ${chat.channelRef(ch)}** · revision ${rev}`;
    go = 'Update the post';
    stop = 'Keep it as it is';
    const kept = video ? 'the attachments (screenshots or video) stay' : 'the screenshots stay';
    foot = `Updates the text in place; ${kept} as posted. ${chat.replyHere(dm, 'Reply here')} to change something.`;
  } else {
    head = `**Draft for ${chat.channelRef(publishChannel())}** · revision ${rev}`;
    go = 'Post to the channel';
    stop = 'Discard';
    foot = `${chat.replyHere(dm, 'Reply in this thread')} to change something.`;
  }
  return [
    head,
    foot,
    [
      ['draft_post', go, key, 'primary'],
      ['draft_discard', stop, key, null],
    ],
  ];
}

// One draft at a time (Python held the state lock): a revision, a tap and the hub's answer never interleave.
let chain: Promise<unknown> = Promise.resolve();

function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// Preview every draft whose ready.json is new since its last preview.
export function tick(): Promise<void> {
  return serial(async () => {
    if (!pathExists(draftsFolder())) return;
    for (const key of folderNames(draftsFolder()).sort()) await preview(key);
  });
}

async function preview(key: string): Promise<void> {
  const d = join(draftsFolder(), key);
  let meta: Json;
  let mtime: number;
  try {
    meta = readMeta(d);
    mtime = mtimeOf(join(d, 'ready.json'));
  } catch {
    return;
  }
  let rev = Math.trunc(Number(str(meta['revision'] ?? 1)));
  let st = state.drafts[key];
  if (st && mtime <= (st.mtime ?? 0)) return;
  if (st?.status === 'revising') {
    st.status = moveDraft(st.status, { type: 'edit' });
  } else if (st && (st.status === 'posted' || st.status === 'discarded')) {
    // a new run into a finished draft's folder: a new draft
    delete state.drafts[key];
    st = undefined;
  }
  if (st && rev <= (st.revision ?? 0)) rev = (st.revision ?? 0) + 1;
  const [textMd, images] = files(d, meta);
  // a draft's thread stays where it began; a new one goes where approvals go, from the app it posts to
  const to = publishChannel() || null;
  const title = str(meta['title'] ?? key);
  const dm = st?.dm ?? (await notices.place('approval', null, to, notices.about(to, 'post', null, '', title))).channel;
  const problem = tooBig(images);
  if (problem) {
    if (refused.get(key) !== mtime) {
      refused.set(key, mtime);
      await tell(dm, st?.thread ?? null, `Product update draft ${key} not previewed`, {
        md: `:warning: **Product update draft ${key} can't be previewed:** ${problem}`,
      });
      log.warn('draft refused', key, problem);
    }
    return;
  }
  if (!st) {
    const opening: conversations.Opening = { dm, ts: '' };
    await conversations.update(opening, {
      kind: 'draft',
      me: config.NAME,
      topic: title,
      phase: 'held',
      status: { held: { n: 1, question: false }, talk: 'this thread' },
    });
    st = { revision: 0, dm, thread: opening.ts, buttons: null, status: 'pending', topic: title };
    state.drafts[key] = st;
  } else if (st.buttons) {
    // a preview that never finished is tried again quietly, never as a new revision
    await tell(dm, st.thread ?? null, 'Revised draft', { note: `:pencil2: Revision ${rev}` });
  }
  await deliver(dm, textMd, images, st.thread ?? null);
  const old = st.buttons;
  if (old) {
    await chat.update(dm, old, 'Replaced by a newer revision', {
      note: `Revision ${st.revision ?? 0}: replaced by revision ${rev}.`,
    });
  }
  const [headMd, foot, items] = choices(key, rev, st, hasVideo(images), dm);
  const ts = chat.must(
    await tell(dm, st.thread ?? null, 'Post or discard this draft', {
      md: headMd,
      note: foot,
      buttons: items,
      broadcast: Boolean(st.revision),
      noteBelow: true,
      previews: true,
    }),
    'the draft buttons',
  );
  Object.assign(st, { revision: rev, buttons: ts, mtime });
  log.info('draft preview', key, 'revision', rev);
  save();
}

// tick(), but not for 5 minutes after one failed (state._drafts_retry).
export async function tickDue(): Promise<void> {
  if (Date.now() < (state._drafts_retry ?? 0)) return;
  try {
    await tick();
  } catch (error) {
    state._drafts_retry = Date.now() + 5 * MINUTE_MS;
    throw error;
  }
}

export function forThread(ch: string, tts: string): [string | null, Draft | null] {
  for (const [key, st] of Object.entries(state.drafts)) {
    if (st.dm === ch && st.thread === tts) return [key, st];
  }
  return [null, null];
}

function draftHasVideo(key: string): boolean {
  const d = join(draftsFolder(), key);
  try {
    return hasVideo(files(d, readMeta(d))[1]);
  } catch {
    return false;
  }
}

// Owner feedback on a draft (their message `ts`) -> a T3 chat that rewrites the draft files; false if none started.
export async function revise(key: string, st: Draft, text: string, ts: string): Promise<boolean> {
  const dm = st.dm ?? '';
  const thread = st.thread ?? null;
  if (st.status === 'discarded') {
    await tell(dm, thread, 'Discarded', { note: 'This draft was discarded, so there is nothing to change.' });
    return false;
  }
  await chat.react(dm, ts, 'eyes');
  const next = (st.revision ?? 0) + 1;
  const [tid, err] = await chatState.open(
    { type: 'draft', key: `${key}#${next}` },
    (await projects.route('draft')).project,
    `Revise product update ${key}`,
    briefs.draftRevision(
      agentDraftsFolder(),
      key,
      chat.nameForAgent(owner()),
      chat.readable(text),
      next,
      draftHasVideo(key),
    ),
    `draft-${key}-${next}-${ts}`.replaceAll(':', '-'), // the owner's message names the revision: a retry gets its chat
  );
  await chat.react(dm, ts, 'eyes', true);
  if (tid) {
    await chat.react(dm, ts, 'pencil2');
    // a pending or previewed draft just gets its next revision
    if (st.status === 'posted') st.status = moveDraft(st.status, { type: 'revise' });
    st.chat = next; // the chats of older revisions are done with
    save();
    later('chat state', () => chatState.changed(key)); // the draft is being revised now: the chat's record moved on
    return true;
  }
  await tell(dm, thread, "Couldn't start the revision", { md: `:warning: Couldn't start the revision: ${err}` });
  return false;
}

// The owner's change from the hub to draft `key` waiting on them: said in its thread, then revised; its buttons come
// off until the next revision brings new ones. False if it was no longer waiting.
export function change(key: string, text: string): Promise<boolean> {
  return serial(async () => {
    const st = waiting()[key];
    if (!st) return false;
    const dm = st.dm ?? '';
    const ts = chat.must(
      await tell(dm, st.thread ?? null, `Change: ${text}`, {
        md: `:pencil2: **Change from the hub**\n${quote(text)}`,
      }),
      'the change',
    );
    if (!(await revise(key, st, text, ts))) throw new Error("couldn't start the revision");
    await chat.update(dm, String(st.buttons), 'Being changed', {
      note: `:pencil2: Revision ${st.revision ?? 0}: changed by you.`,
    });
    st.buttons = null;
    save();
    return true;
  });
}

// The drafts waiting for the owner's Post / Discard (or Update / Keep), by key.
export function waiting(): Record<string, Draft> {
  return Object.fromEntries(
    Object.entries(state.drafts).filter(([, st]) => st.buttons && (st.status === 'pending' || st.status === 'editing')),
  );
}

// The owner's Post / Discard (or Update / Keep) on draft `key`, from its buttons or the hub; a draft no longer
// waiting decides nothing.
export function finish(key: string, posting: boolean): Promise<void> {
  return serial(async () => {
    const st = waiting()[key];
    if (!st) return;
    const dm = st.dm ?? '';
    const thread = st.thread ?? null;
    const btn = String(st.buttons);
    const channel = publishChannel();
    if (st.status === 'editing') {
      await finishEdit(st, key, btn, posting);
      return;
    }
    if (posting && !channel) {
      await tell(dm, thread, 'No product updates channel', {
        md: ':warning: No product updates channel yet: set one on the hub, then tap again.',
      });
      return;
    }
    if (posting) {
      const d = join(draftsFolder(), key);
      const [textMd, images] = files(d, readMeta(d));
      const where = `#${chat.channelName(channel) || channel}`;
      try {
        const sent = await deliver(channel, textMd, images, null, {
          source: 'post',
          audience: 'thread',
          to: where,
          title: `Product update posted to ${where}`,
        });
        if (sent.ts === null && !sent.files) throw new Error(sentError() || `${chat.APP()} did not take it`);
        st.posted = sent;
      } catch (error) {
        await tell(dm, thread, 'Posting failed', {
          md: `:warning: Posting failed: ${errorText(error).slice(0, 300)}. Is ${config.NAME} in ${chat.channelRef(channel)}?`,
        });
        return;
      }
      st.status = moveDraft(st.status, { type: 'post' });
      await chat.update(dm, btn, 'Posted', {
        note: `:white_check_mark: Posted to ${chat.channelRef(channel)} (revision ${st.revision ?? 0}).`,
      });
      await settleHead(st, key, 'sent', { to: chat.channelRef(channel) });
    } else {
      st.status = moveDraft(st.status, { type: 'discard' });
      await chat.update(dm, btn, 'Discarded', {
        note: `:wastebasket: Discarded (revision ${st.revision ?? 0}). Nothing was posted.`,
      });
      await settleHead(st, key, 'done', { ended: 'declined' });
    }
    log.info('draft', key, st.status);
    if (!posting) COMP.event('skipped', 'Product update discarded', { detail: `revision ${st.revision ?? 0}` });
    save();
    later('chat state', () => chatState.changed(key)); // every revision chat of the draft is done with
  });
}

// The draft's head, said again as the draft ends: posted, discarded or kept, never "waiting for you" after the owner decided.
async function settleHead(
  st: Draft,
  key: string,
  phase: NonNullable<HeadFacts['phase']>,
  status: HeadFacts['status'],
): Promise<void> {
  if (!st.dm || !st.thread) return;
  const h = headOf({ kind: 'draft', me: config.NAME, topic: st.topic ?? key, phase, status: { at: say(), ...status } });
  await chat.update(st.dm, st.thread, h.text, { md: h.md, note: h.note });
}

async function finishEdit(st: Draft, key: string, btn: string, updating: boolean): Promise<void> {
  const dm = st.dm ?? '';
  if (!updating) {
    st.status = moveDraft(st.status, { type: 'keep' });
    await chat.update(dm, btn, 'Kept', {
      note: `:no_entry_sign: Kept the post as it was (revision ${st.revision ?? 0}).`,
    });
    await settleHead(st, key, 'done', {});
    save();
    later('chat state', () => chatState.changed(key));
    return;
  }
  const textMd = textOf(join(draftsFolder(), key));
  let channel: string;
  try {
    channel = await edit(st, textMd);
  } catch (error) {
    // still editing: the owner can tap again
    await tell(dm, st.thread ?? null, 'Edit failed', {
      note: `:warning: Updating the post failed: ${errorText(error).slice(0, 300)}`,
    });
    return;
  }
  st.status = moveDraft(st.status, { type: 'post' });
  await chat.update(dm, btn, 'Updated', {
    note: `:pencil2: Updated the post in ${chat.channelRef(channel)} (revision ${st.revision ?? 0}).`,
  });
  await settleHead(st, key, 'sent', { to: chat.channelRef(channel) });
  log.info('draft', key, 'edited');
  const where = `#${chat.channelName(channel) || channel}`;
  COMP.sent({
    source: 'post',
    to: where,
    title: `Product update edited in ${where}`,
    text: textMd,
    link: chat.messageLink(channel, st.posted?.ts ?? null),
    channel,
    ts: st.posted?.ts ?? null,
    thread: null,
  });
  save();
  later('chat state', () => chatState.changed(key));
}

export function register(): void {
  chat.onAction(
    'draft_post',
    buttons.ownerOnly((a) => finish(a.value, true)),
  );
  chat.onAction(
    'draft_discard',
    buttons.ownerOnly((a) => finish(a.value, false)),
  );
}
