import { OWNER, bot, chatsSettled, fresh, press as tap, receive } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as drafts from '#backend/src/features/posts/utils/drafts.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { settled, state, type Draft, type Json } from '#backend/src/features/tasks/index.ts';
import * as time from '@agentlab/platform/io/time';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { longText } from '#tests/backend/support/companion/long-text.ts';
import '#tests/backend/support/companion/helpers-decisions.ts'; // the Slack transport for the Slack-only features
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';

const KEY = '2026-11-01';
const POSTED_TS = (Date.now() / 1000 + 50).toFixed(6); // after the uploads below, before any ready.json is stamped
const SHARE_TRIES = 30; // the Slack transport's files.info tries before the history scan
const d = join(drafts.draftsFolder(), KEY);
const originals = { conversations: bot.conversations, files: bot.files, upload: bot.filesUploadV2 };

beforeEach(async () => {
  mock.restore();
  await fresh();
  mkdirSync(d, { recursive: true });
  spyOn(time, 'pause').mockResolvedValue(undefined);
  spyOn(Bun, 'sleep').mockResolvedValue(undefined);
  spyOn(t3, 'startThread').mockResolvedValue(['T_REV', '']);
  drafts.refused.clear();
  bot.conversations = {
    ...originals.conversations,
    history: (kw: Json) =>
      Promise.resolve({
        ok: true,
        messages:
          Number(kw['oldest']) <= Number(POSTED_TS)
            ? [{ ts: POSTED_TS, user: 'BCOMPANION', files: [{ id: 'F1' }] }]
            : [],
      }),
  };
});

afterEach(async () => {
  await settled(); // a chat's settle a test set going lands in that test, not the next
  bot.conversations = originals.conversations;
  bot.files = originals.files;
  bot.filesUploadV2 = originals.upload;
  drafts.limits.maxMb = 200;
  rmSync(d, { recursive: true, force: true });
});

function stampReady(at: number): void {
  utimesSync(join(d, 'ready.json'), at, at);
}

function write(text: string, revision: number): void {
  writeFileSync(join(d, 'update.md'), text);
  writeFileSync(join(d, 'shot.png'), 'png');
  writeFileSync(join(d, 'ready.json'), JSON.stringify({ title: 'Weekly', revision }));
  stampReady(Date.now() / 1000 + 100 + revision);
}

async function press(action: string, msgTs = '9.0'): Promise<void> {
  await tap({ user: { id: OWNER }, actions: [{ action_id: action, value: KEY }], container: { message_ts: msgTs } });
}

function draft(): Draft {
  const st = state.drafts[KEY];
  if (!st) throw new Error('no draft');
  return st;
}

async function ownerSays(ts: string, text: string): Promise<void> {
  const st = draft();
  await receive(
    routing.route,
    { channel: st.dm, ts, thread_ts: st.thread, user: OWNER, text, channel_type: 'im' },
    false,
  );
}

test('image references are dropped', async () => {
  write('**News**\n\n![Live wall](2-live-wall.png)\n\n\n![Directory](3-dir.png)\n\n• Seeds history', 1);
  await drafts.tick();
  const comment = bot.uploads.at(-1)?.['initial_comment'];
  expect(comment).not.toContain('![');
  expect(comment).toBe('*News*\n\n• Seeds history');
});

test('a reply after posting edits the post', async () => {
  write('First ![x](a.png) version', 1);
  await drafts.tick();
  await press('draft_post');
  const st = draft();
  expect(st.status).toBe('posted');
  expect(st.posted).toEqual({ channel: st.posted?.channel ?? '', ts: POSTED_TS, files: true });

  await ownerSays('20.0', 'fix');
  expect(st.status).toBe('revising');
  write('Second version', 2);
  await drafts.tick();
  expect(st.status).toBe('editing');
  expect(JSON.stringify(bot.messages.at(-1)?.['blocks'])).toContain('Update the post');

  const uploads = bot.uploads.length;
  await press('draft_post');
  expect(bot.uploads).toHaveLength(uploads);
  const edit = bot.updates.find((u) => u['ts'] === POSTED_TS);
  expect(edit?.['text']).toBe('Second version');
  expect(st.status).toBe('posted');
});

test('a revision chat stays active while the draft is worked on and is settled once it is posted', async () => {
  write('First', 1);
  await drafts.tick();
  await press('draft_post');
  await ownerSays('20.0', 'fix');
  await settled();
  expect(chatsSettled).toEqual([]);
  write('Second', 2);
  await drafts.tick();
  await press('draft_post');
  await settled();
  expect(draft().status).toBe('posted');
  expect(chatsSettled).toEqual(['T_REV']);
});

test('a revision chat is settled when its draft is discarded', async () => {
  write('First', 1);
  await drafts.tick();
  await ownerSays('20.0', 'shorter');
  await press('draft_discard');
  await settled();
  expect(chatsSettled).toEqual(['T_REV']);
});

test('a post whose text went as messages of its own is never edited by writing a cut copy on its files', async () => {
  const first = longText(5000);
  write(first, 1);
  await drafts.tick();
  await press('draft_post');
  const st = draft();
  expect(st.posted?.apart).toBe(true);
  expect(bot.uploads.at(-1)?.['initial_comment']).toBeUndefined(); // the text went as messages, then the files
  expect(bot.messages.filter((m) => String(m['text']).includes('line 0 ')).length).toBeGreaterThan(0);
  await ownerSays('20.0', 'fix');
  write(longText(4800), 2);
  await drafts.tick();
  await press('draft_post');
  expect(bot.updates.some((u) => u['ts'] === POSTED_TS)).toBe(false); // nothing written onto the files' message
  expect(bot.text()).toContain('Edit failed');
  expect(bot.text()).toContain('messages of their own');
});

test('keeping the post changes nothing', async () => {
  write('First', 1);
  await drafts.tick();
  await press('draft_post');
  const st = draft();
  st.status = 'revising'; // the owner asked for a change
  write('Second', 2);
  await drafts.tick();
  await press('draft_discard');
  expect(draft().status).toBe('posted');
  expect(bot.updates.some((u) => u['ts'] === POSTED_TS)).toBe(false);
});

test('a post from before is found in the channel', async () => {
  write('First', 1);
  await drafts.tick();
  const st = draft();
  st.status = 'revising'; // posted before locations were stored: none here
  write('Fixed', 2);
  await drafts.tick();
  await press('draft_post');
  expect(st.posted?.ts).toBe(POSTED_TS);
  expect(bot.updates.some((u) => u['ts'] === POSTED_TS && u['text'] === 'Fixed')).toBe(true);
});

test('a discarded draft says so', async () => {
  write('First', 1);
  await drafts.tick();
  await press('draft_discard');
  await ownerSays('21.0', 'x');
  expect(bot.text()).toContain('discarded');
  expect(draft().status).toBe('discarded');
});

test('the draft head stops saying it waits for the owner once the draft is posted or discarded', async () => {
  write('First', 1);
  await drafts.tick();
  const head = (): string => JSON.stringify(bot.updates.findLast((u) => u['ts'] === draft().thread));
  expect(bot.updates.some((u) => u['ts'] === draft().thread)).toBe(false); // opened waiting for the owner
  await press('draft_post');
  expect(head()).toContain('Sent to');
  expect(head()).not.toContain('Waiting for you');
  write('Second', 2);
  await drafts.tick();
  await press('draft_discard');
  expect(head()).toContain('Declined');
});

function writeFiles(names: string[], meta: Json = {}): void {
  writeFileSync(join(d, 'update.md'), 'This week');
  for (const n of names) writeFileSync(join(d, n), 'x'.repeat(10));
  writeFileSync(join(d, 'ready.json'), JSON.stringify({ title: 'Weekly', revision: 1, ...meta }));
  stampReady(Date.now() / 1000 + 101);
}

function uploaded(upload: Json | undefined): string[] {
  return ((upload?.['file_uploads'] as Json[] | undefined) ?? []).map((u) => String(u['filename']));
}

test('without ready.json images a video is picked up and goes first', async () => {
  writeFiles(['1-wall.png', 'update.mp4', '2-dir.png']);
  await drafts.tick();
  expect(uploaded(bot.uploads.at(-1))).toEqual(['update.mp4', '1-wall.png', '2-dir.png']);
  expect(JSON.stringify(bot.messages.at(-1)?.['blocks'])).not.toContain('screenshots or video'); // only when editing
});

test('ready.json images are uploaded exactly as listed', async () => {
  writeFiles(['shot.png', 'demo.mp4', 'extra.png'], { images: ['shot.png', 'demo.mp4'] });
  await drafts.tick();
  expect(uploaded(bot.uploads.at(-1))).toEqual(['shot.png', 'demo.mp4']);
});

test('screenshots alone upload as before', async () => {
  bot.files = {
    info: () => Promise.reject(new Error('files.info is only for video posts')),
  };
  write('Only shots', 1);
  await drafts.tick();
  await press('draft_post');
  expect(uploaded(bot.uploads.at(-1))).toEqual(['shot.png']);
  expect(draft().posted?.ts).toBe(POSTED_TS); // found by the history scan, as before
});

// Post a video draft; files.info shows the channel share after `sharesAfter` calls (null: never).
async function videoPost(sharesAfter: number | null): Promise<[Draft, string[]]> {
  const calls: string[] = [];
  bot.filesUploadV2 = (kw) => {
    bot.uploads.push(kw);
    return Promise.resolve({ ok: true, files: [{ files: [{ id: 'F9' }] }] });
  };
  bot.files = {
    info: ({ file }: { file: string }) => {
      calls.push(file);
      const ready = sharesAfter !== null && calls.length > sharesAfter;
      const channel = str(bot.uploads.at(-1)?.['channel_id']);
      return Promise.resolve({
        ok: true,
        file: { shares: ready ? { public: { [channel]: [{ ts: '777.000100' }] } } : {} },
      });
    },
  };
  writeFiles(['update.mp4']);
  await drafts.tick();
  await press('draft_post');
  return [draft(), calls];
}

test('a video post finds its message through files.info', async () => {
  const [st, calls] = await videoPost(3);
  expect(st.status).toBe('posted');
  expect(st.posted?.ts).toBe('777.000100');
  expect(calls).toEqual(['F9', 'F9', 'F9', 'F9']);
});

test('a video post falls back to the history scan after the timeout', async () => {
  const [st, calls] = await videoPost(null);
  expect(calls).toHaveLength(SHARE_TRIES);
  expect(st.posted?.ts).toBe(POSTED_TS);
});

test('a file over the cap is reported once and not uploaded', async () => {
  drafts.limits.maxMb = 0.000001;
  writeFiles(['update.mp4']);
  await drafts.tick();
  await drafts.tick();
  expect(bot.uploads).toEqual([]);
  const refused = bot.messages.filter((m) => JSON.stringify(m).includes("can't be previewed"));
  expect(refused).toHaveLength(1);
  expect(JSON.stringify(refused[0])).toContain('update.mp4');
  expect(KEY in state.drafts).toBe(false);
});

test('a preview whose upload failed is tried again in its thread, never as a new revision', async () => {
  bot.filesUploadV2 = () => Promise.reject(new Error('upload failed'));
  write('Weekly news', 1);
  for (let i = 0; i < 2; i++) {
    const failed = await drafts.tick().then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(failed)).toContain('upload failed');
  }
  bot.filesUploadV2 = originals.upload;
  await drafts.tick();
  expect(bot.uploads).toHaveLength(1);
  expect(JSON.stringify(bot.messages)).not.toContain('Revision');
  expect(draft().revision).toBe(1);
  expect(draft().buttons).toBeTruthy();
});

test('the revision brief mentions video only when the draft has one', () => {
  const plain = briefs.draftRevision('/f', KEY, 'Sam', 'shorter', 2);
  expect(plain).toContain('the screenshots listed in');
  expect(plain).not.toContain('video');
  const video = briefs.draftRevision('/f', KEY, 'Sam', 'shorter', 2, true);
  expect(video).toContain('attachments (screenshots or video)');
  expect(video).toContain('never reference them inside update.md');
});
