import { bot, click, fresh, ROUTE, slack, user } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { gate, outbox } from '#backend/src/features/outbox/index.ts';
import { machine, newTask, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';
import { slackError } from '@agentlab/platform/chat/slack/fake';

const SHEET = 'F0SHEET123';
const SIZE_CAP = 50 * 1024 * 1024;

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

let n = 0;

// A task with an outbox folder of its own (the folders outlive a test).
function taskIn(guest: string | null = null): Task {
  n += 1;
  const thread = `${700 + n}.1`;
  const t = newTask('C_TECH', thread, `T${n}`, 'sheet', `C_TECH-${thread}`, thread, null, ROUTE, {
    party: machine.partyOf(guest),
  });
  if (guest) machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
  machine.beginTurn(t, guest ? 'colleague' : 'owner', 'thread');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

// Slack's files.info for the owner's token: a sheet shared in `channels` (conversations.info answers for each).
function sheet(extra: Json = {}, member: Record<string, boolean> = {}): void {
  spyOn(user.files, 'info').mockImplementation(() =>
    Promise.resolve({
      ok: true,
      file: {
        id: SHEET,
        name: 'netzero urls (3).xlsx',
        size: 9,
        url_private: 'https://files.slack.com/x',
        channels: ['C_DM'],
        ...extra,
      },
    }),
  );
  spyOn(user.conversations, 'info').mockImplementation(({ channel }: { channel: string }) =>
    Promise.resolve({ ok: true, channel: { id: channel, is_member: member[channel] ?? true } }),
  );
}

function download(body: string | Uint8Array = 'PK-sheet', type = 'application/octet-stream') {
  return spyOn(globalThis, 'fetch').mockImplementation((() =>
    Promise.resolve(new Response(body, { headers: { 'content-type': type } }))) as unknown as typeof fetch);
}

function fetched(box: string): Json[] {
  return JSON.parse(readFileSync(join(box, 'fetched.json'), 'utf8')) as Json[];
}

test('a file found by id lands in the task folder, read with the owner token', async () => {
  const t = taskIn();
  sheet();
  const got = download();
  const box = await agentSends(t, [
    { type: 'fetch', file: `https://x.slack.com/files/U1/${SHEET}/netzero_urls.xlsx`, id: 'urls' },
  ]);
  expect(fetched(box)).toEqual([
    {
      id: 'urls',
      file: expect.stringContaining(SHEET),
      state: 'fetched',
      name: 'netzero_urls_3_.xlsx',
      why: '',
    },
  ]);
  expect(readFileSync(join(box, 'netzero_urls_3_.xlsx'), 'utf8')).toBe('PK-sheet');
  expect(got).toHaveBeenCalledTimes(1);
  expect(bot.messages).toEqual([]); // fetching posts nothing
});

test('the owner must be in the conversation the file was shared in', async () => {
  const t = taskIn();
  sheet({ channels: ['C_ELSEWHERE'] }, { C_ELSEWHERE: false });
  const got = download();
  const box = await agentSends(t, [{ type: 'fetch', file: SHEET }]);
  expect(fetched(box)[0]).toMatchObject({
    state: 'refused',
    why: "the owner isn't in a conversation this file was shared in",
  });
  expect(got).not.toHaveBeenCalled();
  expect(existsSync(join(box, 'netzero_urls_3_.xlsx'))).toBe(false);
});

test('a file over the size cap is refused before it downloads', async () => {
  const t = taskIn();
  sheet({ size: SIZE_CAP + 1 });
  const got = download();
  const box = await agentSends(t, [{ type: 'fetch', file: SHEET }]);
  expect(fetched(box)[0]?.['why']).toContain('over the 50 MB');
  expect(got).not.toHaveBeenCalled();
});

test("a colleague's task never fetches the owner's files", async () => {
  const t = taskIn('U_ALEX');
  sheet();
  const got = download();
  const box = await agentSends(t, [{ type: 'fetch', file: SHEET }]);
  expect(fetched(box)[0]?.['why']).toContain('only a task the owner started');
  expect(got).not.toHaveBeenCalled();
});

test('Slack saying no gives its reason: deleted, no scope, not an id', async () => {
  const t = taskIn();
  const info = spyOn(user.files, 'info');
  info.mockRejectedValueOnce(slackError('file_not_found'));
  info.mockRejectedValueOnce(slackError('missing_scope'));
  info.mockResolvedValueOnce({ ok: true, file: { id: SHEET, is_deleted: true } });
  const box = await agentSends(t, [
    { type: 'fetch', file: SHEET },
    { type: 'fetch', file: SHEET },
    { type: 'fetch', file: SHEET },
    { type: 'fetch', file: 'the sheet' },
  ]);
  expect(fetched(box).map((r) => r['why'])).toEqual([
    "it doesn't exist any more, or the owner can't see it",
    "the owner hasn't approved file access for the Slack app yet (user scope files:read)",
    'it was deleted in Slack',
    'that is neither a Slack file id (F…) nor a link to a file',
  ]);
});

test('Slack answering with its sign-in page is a refusal, not a file', async () => {
  const t = taskIn();
  sheet();
  download('<html>sign in</html>', 'text/html; charset=utf-8');
  const box = await agentSends(t, [{ type: 'fetch', file: SHEET }]);
  expect(fetched(box)[0]).toMatchObject({ state: 'refused' });
  expect(String(fetched(box)[0]?.['why'])).toContain('sign-in page');
});

test('the fetched file goes out through the approval gate like any file', async () => {
  const t = taskIn();
  sheet();
  download();
  const box = await agentSends(t, [{ type: 'fetch', file: SHEET }]);
  await agentSends(t, [{ type: 'message', to: 'Ali', text: 'The sheet.', files: ['netzero_urls_3_.xlsx'] }]);
  expect(bot.text()).toContain('netzero_urls_3_.xlsx');
  expect(bot.uploads).toEqual([]); // nothing leaves before the owner says so
  await click('post_send');
  expect(bot.uploads).toHaveLength(1);
  const up = bot.uploads[0] as Json;
  expect(up['channel_id']).toBe('D_U_ALI');
  expect((up['file_uploads'] as Json[]).map((f) => f['filename'])).toEqual(['netzero_urls_3_.xlsx']);
  expect(gate.one(box, 'netzero_urls_3_.xlsx')[1]).toBe('');
});

test('a Slack transcript names the files it did not download by id', async () => {
  if (!slack) throw new Error('no Slack transport in this suite');
  const [lines] = await slack.transcript(
    [
      {
        ts: '1.0',
        user: 'U_ALEX',
        name: 'Alex',
        text: 'the sheet',
        raw_text: 'the sheet',
        files: [{ id: SHEET, name: 'a.xlsx' }],
        bot: false,
        me: false,
        mentioned: false,
        edited: false,
        deleted: false,
        notice: false,
        native: null,
      },
    ],
    null,
  );
  expect(lines.join('\n')).toContain(`a.xlsx [${SHEET}]`);
});
