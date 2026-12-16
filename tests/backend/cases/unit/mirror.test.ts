// The case thread's copy of a colleague's thread (mirror.ts, with slack-mirror.ts on Slack): every message,
// anyone's, exactly as it is there, with who wrote it, where and when; edits and deletions follow; each copy in an
// explicit state.
import {
  OWNER,
  ROOT,
  bot,
  fresh,
  receive,
  setSettings,
  slack,
  t3Quiet,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LINE_FIELDS, fromColumns, type LineData } from '@agentlab/platform/companion';
import { eq } from 'drizzle-orm';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import { useSlack } from '#backend/src/features/channels/index.ts';
import * as slackMirror from '#backend/src/features/cases/utils/slack-mirror.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { publish, routing } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  keyOf,
  machine,
  schema,
  settled,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-decisions.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';
import { slackError } from '@agentlab/platform/chat/slack/fake';

const ALEX_DM = 'D_U_ALEX';
const route = (m: Parameters<typeof routing.route>[0]) => routing.route(m);

let now = Date.now();

// The clock moves on `ms` (an edit settles after mirror.EDIT_SETTLE_MS; Python's tests set that to 0).
function wait(ms: number): void {
  now += ms;
  setSystemTime(new Date(now));
}

// An edit seen by the mirror, settled: copied on the next sync.
async function settle(task: Task): Promise<void> {
  wait(mirror.EDIT_SETTLE_MS + SECOND_MS);
  await mirror.sync(task);
}

// Alex messaged the bot in his DM: his task, with its case head in the owner's DM.
async function aCase(): Promise<Task> {
  const first: Json = { ts: '60.1', user: 'U_ALEX', text: 'Hi, how many trees offset 1 MW?' };
  bot.thread(ALEX_DM, '60.1').push(first);
  if (slack) spyOn(slack, 'threadMessages').mockResolvedValue([slack.threadMessage(first)]);
  await tasks.start(ALEX_DM, '60.1', '60.1', String(first['text']), null, 'U_ALEX');
  await settled();
  return taskAt(ALEX_DM, '60.1');
}

beforeEach(async () => {
  now = Date.now();
  setSystemTime(new Date(now));
  await fresh();
  useSlack(slack);
  await knowPeople();
  t3Quiet();
  spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'It is checking.', error: '' });
  spyOn(tasks, 'historyWith').mockReturnValue([]);
  if (slack) {
    spyOn(slack, 'fetchFile').mockImplementation((f: Json) => {
      if (f['name'] === 'broken.pdf') return Promise.resolve(['', "couldn't download it: 403"]);
      const p = join(ROOT, 'files', String(f['name']));
      writeFileSync(p, 'x');
      return Promise.resolve([p, '']);
    });
  }
  // where an upload landed: files.info's shares for the channel it went to (filesUploadV2 takes channel_id)
  spyOn(bot.files, 'info').mockImplementation(({ file }: { file: string }) => {
    const n = Number(file.slice(1));
    const up = bot.uploads.at(n - 1);
    const id = up?.['channel_id'];
    const channel = typeof id === 'string' ? id : (up?.channel ?? '');
    return Promise.resolve({ ok: true, file: { shares: { private: { [channel]: [{ ts: `${n}.5` }] } } } });
  });
  setSettings({ access: ['U_ALEX', 'U_ALI'] });
});

afterEach(() => {
  mock.restore();
  setSystemTime();
});

// The copies in the case's copy thread, in order: [head line, body JSON, the call], uploads included.
function copies(t: Task): [string, string, Json][] {
  const out: [string, string, Json][] = [];
  for (const m of bot.sent) {
    const channel = m['channel_id'] ?? m.channel;
    if (channel !== 'D_OWNER' || m['thread_ts'] !== t.case?.copy?.ts) continue;
    const raw = m['blocks'];
    const blocks = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? [])) as Json[];
    const head =
      blocks[0]?.['type'] === 'context'
        ? (((blocks[0]['elements'] as Json[]).at(-1)?.['text'] as string | undefined) ?? '')
        : '';
    if (head.includes('  ·  ')) out.push([head, JSON.stringify(blocks.slice(1)), m]);
  }
  return out;
}

async function say(ts: string, who: string, text: string, files?: Json[]): Promise<void> {
  await receive(route, bot.say(ALEX_DM, '60.1', ts, who, text, files), text.includes('<@BCOMPANION>'));
}

function inThread(ts: string): Json {
  const msg = bot.thread(ALEX_DM, '60.1').find((m) => m['ts'] === ts);
  if (!msg) throw new Error(`no message ${ts}`);
  return msg;
}

// The thread rows the hub reads for this case, from the companion's database.
function hubLines(task: Task) {
  return COMP.db
    .select()
    .from(schema.thread)
    .where(eq(schema.thread.task, keyOf(task)))
    .all()
    .map((r) => ({ ...r, data: fromColumns(LINE_FIELDS, r) as unknown as LineData }));
}

test('the case opens with a copy of the first message: who, where and when', async () => {
  const c = await aCase();
  const all = copies(c);
  expect(all.length).toBeGreaterThanOrEqual(2);
  const [[head, body, m], [line, progress]] = all as [[string, string, Json], [string, string, Json]];
  expect(line.startsWith('*Leafy*')).toBe(true);
  expect(progress).toContain('thinking'); // its progress line there, copied too
  expect(head.startsWith('*Alex*  ·  <https://x.slack.com/archives/D_U_ALEX/p601|DM with Leafy>  ·  <!date^60^')).toBe(
    true,
  );
  expect(body).toContain('Hi, how many trees offset 1 MW?');
  expect(((m['blocks'] as Json[])[0]?.['elements'] as Json[] | undefined)?.[0]).toEqual({
    type: 'image',
    image_url: 'https://img/U_ALEX.png',
    alt_text: 'Alex',
  });
  expect(c.mirror?.copies['60.1']?.state).toBe('copied');
});

test('everything said in the thread is copied in order, files too', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'fyi <@BCOMPANION>', [{ id: 'F9', name: 'TDF.xlsx', url_private: 'u' }]);
  await say('60.6', 'U_ALI', 'looks right to me');
  await agentSends(c, [{ type: 'message', to: 'Alex', text: 'About 3,000 trees a year.' }]);
  await mirror.sync(c);
  const marks = ['trees offset', 'fyi', 'looks right', '3,000'];
  const said = copies(c)
    .map(([h, b]): [string, string | undefined] => [h.split('  ·  ')[0] ?? '', marks.find((s) => b.includes(s))])
    .filter(([, s]) => s);
  expect(said).toEqual([
    ['*Alex*', 'trees offset'],
    ['*Alex*', 'fyi'],
    ['*Ali*', 'looks right'],
    ['*Leafy*', '3,000'],
  ]);
  expect(bot.uploads).toHaveLength(1);
  const up = bot.uploads[0] as Json;
  expect((up['file_uploads'] as Json[]).map((f) => f['filename'])).toEqual(['TDF.xlsx']);
  expect(String(up['blocks'])).toContain('fyi @BCOMPANION');
  const copied = c.mirror?.copies['60.5'];
  expect(copied?.copy).toBe('1.5'); // where the upload landed, for edits
  expect(copied?.files[0]?.state).toBe('sent');
});

test('a mention in a copy is plain text and buttons stay behind', async () => {
  const c = await aCase();
  const rich = [
    {
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_section',
          elements: [
            { type: 'user', user_id: 'U_OWNER' },
            { type: 'text', text: ' look' },
          ],
        },
      ],
    },
    { type: 'actions', elements: [{ type: 'button', action_id: 'x' }] },
  ];
  bot.thread(ALEX_DM, '60.1').push({ ts: '60.7', user: 'U_ALEX', text: '<@U_OWNER> look', blocks: rich });
  await mirror.sync(c);
  const [, body] = copies(c).at(-1) ?? ['', ''];
  expect(body).toContain('"text":"@Sam"');
  expect(body).not.toContain('U_OWNER');
  expect(body).not.toContain('button');
});

test('an edit updates the copy and a deletion says so', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const copyTs = c.mirror?.copies['60.5']?.copy;
  const msg = inThread('60.5');
  Object.assign(msg, { text: 'its 2 MW', edited: { user: 'U_ALEX', ts: '61.0' } });
  await receive(route, { channel: ALEX_DM, subtype: 'message_changed', message: { ...msg } });
  await settle(c);
  const edit = bot.updates.findLast((u) => u['ts'] === copyTs);
  expect(JSON.stringify(edit)).toContain('its 2 MW');
  expect(JSON.stringify(edit)).toContain('_edited_');
  expect(c.mirror?.copies['60.5']?.state).toBe('edited');
  const list = bot.thread(ALEX_DM, '60.1');
  list.splice(list.indexOf(msg), 1);
  await receive(route, {
    channel: ALEX_DM,
    subtype: 'message_deleted',
    deleted_ts: '60.5',
    previous_message: { ...msg },
  });
  const gone = bot.updates.findLast((u) => u['ts'] === copyTs);
  expect(JSON.stringify(gone)).toContain('Alex* deleted this message');
  expect(c.mirror?.copies['60.5']?.state).toBe('deleted');
});

test('syncing again changes nothing', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'hello');
  const [n, u] = [bot.messages.length, bot.updates.length];
  await mirror.sync(c);
  await mirror.sweep();
  await settled();
  expect([bot.messages.length, bot.updates.length]).toEqual([n, u]);
});

test('a copy Slack refuses is retried and the order kept', async () => {
  const c = await aCase();
  const post = bot.chat.postMessage;
  const down = spyOn(bot.chat, 'postMessage').mockImplementation(async (kw) => {
    if (kw.channel === 'D_OWNER') throw slackError('ratelimited');
    return post(kw);
  });
  bot.say(ALEX_DM, '60.1', '60.5', 'U_ALEX', 'one');
  bot.say(ALEX_DM, '60.1', '60.6', 'U_ALEX', 'two');
  await mirror.sync(c);
  const now = c.mirror?.copies ?? {};
  expect(now['60.5']?.state).toBe('failed');
  expect('60.6' in now).toBe(false); // two waits for one
  down.mockRestore();
  await mirror.sync(c);
  const bodies = copies(c).map(([, b]) => b);
  expect(bodies.at(-2)).toContain('one');
  expect(bodies.at(-1)).toContain('two');
  expect([c.mirror?.copies['60.5']?.state, c.mirror?.copies['60.6']?.state]).toEqual(['copied', 'copied']);
});

test('a file that cannot be passed on is named with why', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'see this', [{ id: 'F8', name: 'broken.pdf' }]);
  const body = copies(c).find(([, b]) => b.includes('see this'))?.[1] ?? '';
  expect(bot.uploads).toEqual([]);
  expect(body).toContain("broken.pdf held (couldn't download it: 403)");
});

test('a case from before the mirror copies only what comes next', async () => {
  const c = await aCase();
  delete c.mirror;
  bot.say(ALEX_DM, '60.1', '60.5', 'U_ALEX', 'old news');
  await mirror.sync(c);
  await say('60.6', 'U_ALEX', 'new news');
  const bodies = copies(c).map(([, b]) => b);
  expect(bodies.some((b) => b.includes('old news'))).toBe(false);
  expect(bodies.some((b) => b.includes('new news'))).toBe(true);
});

test('an errand, or a task without a case, is not mirrored', async () => {
  const c = await aCase();
  expect(mirror.follows(c)).toBe(true);
  const errand = {
    ...c,
    case: { head: 'errand', mode: 'private', copy: null, private: { ch: 'D_OWNER', ts: '9.0' } },
  } as unknown as Task;
  expect(mirror.follows(errand)).toBe(false);
  const { case: _case, ...without } = c;
  expect(mirror.follows(without as Task)).toBe(false);
  expect(machine.isColleague(c)).toBe(true);
});

test("an upload Slack won't take blocks for carries the copy as a comment", async () => {
  const c = await aCase();
  const upload = bot.filesUploadV2;
  bot.filesUploadV2 = async (kw) => {
    if ('blocks' in kw) throw slackError('invalid_blocks');
    return upload(kw);
  };
  try {
    await say('60.5', 'U_ALEX', 'the sheet', [{ id: 'F9', name: 'TDF.xlsx', url_private: 'u' }]);
  } finally {
    bot.filesUploadV2 = upload;
  }
  expect(bot.uploads).toHaveLength(1);
  const comment = String(bot.uploads[0]?.['initial_comment']);
  expect(comment.startsWith('*Alex*  ·  ')).toBe(true);
  expect(comment.endsWith('the sheet')).toBe(true);
  expect(c.mirror?.copies['60.5']?.files[0]?.state).toBe('sent');
});

test('a link preview Slack adds later is not an edit', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'see https://example.com');
  inThread('60.5')['attachments'] = [{ from_url: 'https://example.com', text: 'Example Domain' }];
  const n = bot.updates.length;
  await mirror.sync(c);
  await settle(c);
  expect(bot.updates).toHaveLength(n);
  expect(c.mirror?.copies['60.5']?.state).toBe('copied');
});

// Another app edits its message (an answer streamed word by word): the thread changes, the mirror hears of it.
async function stream(ts: string, text: string): Promise<void> {
  const msg = inThread(ts);
  msg['text'] = text;
  await receive(route, { channel: ALEX_DM, subtype: 'message_changed', message: { ...msg } });
}

test('a streamed answer is copied once whole, not at every word', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'The');
  const copyTs = c.mirror?.copies['60.5']?.copy;
  const [posted, updated] = [bot.messages.length, bot.updates.length];
  for (const [i, words] of ['The letter', 'The letter reads', 'The letter reads well.'].entries()) {
    wait((2 + i) * SECOND_MS);
    await stream('60.5', words);
  }
  expect([bot.messages.length, bot.updates.length]).toEqual([posted, updated]); // still changing: nothing yet
  wait(21 * SECOND_MS);
  await mirror.sweep();
  await settled();
  const edits = bot.updates.filter((u) => u['ts'] === copyTs);
  expect(edits).toHaveLength(1);
  expect(JSON.stringify(edits[0])).toContain('reads well');
  expect(bot.messages).toHaveLength(posted);
});

test('an edit Slack refuses is retried in place, never posted again', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const copyTs = c.mirror?.copies['60.5']?.copy;
  const posted = bot.messages.length;
  const real = bot.chat.update;
  const busy = spyOn(bot.chat, 'update').mockImplementation(() => Promise.reject(slackError('ratelimited')));
  for (let n = 0; n < 5; n++) {
    await stream('60.5', `its ${n + 2} MW`);
    await settle(c);
  }
  expect(bot.messages).toHaveLength(posted); // five refused edits, not five new copies
  busy.mockImplementation(real);
  await mirror.sync(c);
  expect(JSON.stringify(bot.updates.findLast((u) => u['ts'] === copyTs))).toContain('its 6 MW');
  expect(bot.messages).toHaveLength(posted);
});

test('a copy that is gone is posted again once', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const posted = bot.messages.length;
  spyOn(bot.chat, 'update').mockImplementation(() => Promise.reject(slackError('message_not_found')));
  await stream('60.5', 'its 2 MW');
  await settle(c);
  expect(bot.messages).toHaveLength(posted + 1);
  expect(JSON.stringify(bot.messages.at(-1))).toContain('its 2 MW');
});

test('a runaway thread is held instead of flooding the owner', async () => {
  const c = await aCase();
  const posted = bot.messages.length;
  for (let n = 0; n < mirror.RUNAWAY_POSTS + 6; n++) {
    bot.thread(ALEX_DM, '60.1').push({ ts: `70.${String(n + 1).padStart(3, '0')}`, user: 'U_ALEX', text: `msg ${n}` });
  }
  await mirror.sync(c);
  await mirror.sync(c);
  expect(bot.messages.length - posted).toBeLessThanOrEqual(mirror.RUNAWAY_POSTS);
  const held = Object.values(c.mirror?.copies ?? {}).filter((x) => x.state === 'failed');
  expect(held.length).toBeGreaterThan(0);
  expect(held[0]?.note).toContain('held');
});

test('a case can be copied again under a new head, from the first message', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const old = c.case?.copy?.ts;
  const before = bot.messages.length;
  expect(await cases.rebuildCopy(c)).toBe(true);
  await settled(); // a sync that was running as the case began finishes first
  const next = c.case?.copy;
  expect(next?.ts).not.toBe(old);
  expect(next?.md).toBeTruthy();
  expect(bot.messages[before]?.channel).toBe(next?.ch ?? '');
  const said = JSON.stringify(bot.messages.slice(before + 1).filter((m) => m['thread_ts'] === next?.ts));
  expect(said).toContain('trees offset'); // the whole thread again, in order, into the new thread
  expect(said).toContain('its 1 MW');
  expect(Object.keys(c.mirror?.copies ?? {})).toEqual(expect.arrayContaining(['60.1', '60.5']) as string[]);
});

test('the hub gets the whole thread as it stands, edits and deletions too', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  await say('60.6', 'U_ALI', 'looks right to me');
  let rows = Object.fromEntries(hubLines(c).map((r) => [r.data.ts, r.data]));
  expect([rows['60.1']?.who, rows['60.1']?.kind]).toEqual(['Alex', 'person']);
  expect([rows['60.6']?.text, rows['60.6']?.app]).toEqual(['looks right to me', 'slack']);
  expect(rows['60.1']?.avatar).toBe('https://img/U_ALEX.png');
  Object.assign(inThread('60.5'), { text: 'its 2 MW', edited: { user: 'U_ALEX', ts: '61.0' } });
  await mirror.sync(c);
  rows = Object.fromEntries(hubLines(c).map((r) => [r.data.ts, r.data]));
  expect([rows['60.5']?.text, rows['60.5']?.state]).toEqual(['its 2 MW', 'edited']);
});

test('a long case gets a summary on its head and card', async () => {
  const c = await aCase();
  const asked: string[] = [];
  spyOn(t3, 'triage').mockImplementation((prompt: string) => {
    asked.push(prompt);
    return Promise.resolve({ ok: true, text: '- Alex asked about trees\n- Nothing waits on you', error: '' });
  });
  for (let n = 0; n < 25; n++) {
    bot.thread(ALEX_DM, '60.1').push({ ts: `70.${String(n + 1).padStart(2, '0')}`, user: 'U_ALEX', text: `and ${n}?` });
  }
  await mirror.sync(c);
  await settled();
  expect(asked[0]).toContain('Alex (');
  expect(asked[0]).toContain('and 24?');
  expect(c.summary?.text.startsWith('- Alex asked')).toBe(true);
  expect(c.summary?.count).toBeGreaterThanOrEqual(25);
  const head = bot.updates.findLast((u) => u['ts'] === c.case?.copy?.ts);
  expect(JSON.stringify(head)).toContain('So far');
  expect(JSON.stringify(head)).toContain('Nothing waits on you');
  await mirror.sync(c);
  await settled();
  expect(asked).toHaveLength(2); // the summary and the title; written again only after SUMMARY_EVERY new messages
  expect(c.headline).toBeTruthy(); // the case's own title, from its opening
});

test('copying again deletes the old copy thread and reports progress', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const ch = c.case?.copy?.ch ?? '';
  const old = c.case?.copy?.ts ?? '';
  const mine = bot
    .thread(ch, old)
    .filter((m) => m['bot_id'] && m['ts'] !== old)
    .map((m) => String(m['ts']));
  expect(mine.length).toBeGreaterThan(0);
  expect(await cases.rebuildCopy(c)).toBe(true);
  await settled();
  expect(bot.deleted.at(-1)).toBe(old); // every copy it posted there, then the head
  expect(bot.deleted).toEqual(expect.arrayContaining(mine) as string[]);
  expect(c.mirror && 'clearing' in c.mirror).toBe(false);
  const card = publish.card(keyOf(c), c);
  expect(card.copiedN).toBe(card.copiedTotal);
  expect(card.copiedTotal).toBeGreaterThanOrEqual(2);
  expect(card.clearingN).toBeNull();
});

test('deleting an old copy resumes after a restart and counts as it goes', async () => {
  const c = await aCase();
  await say('60.5', 'U_ALEX', 'its 1 MW');
  const ch = c.case?.copy?.ch ?? '';
  const head = c.case?.copy?.ts ?? '';
  const left = bot
    .thread(ch, head)
    .filter((m) => m['bot_id'] && m['ts'] !== head)
    .map((m) => String(m['ts']));
  if (c.mirror) c.mirror.clearing = { ch, heads: [head], done: 2, total: left.length + 3 }; // a restart stopped it
  await mirror.sweep();
  await settled();
  expect(bot.deleted).toEqual(expect.arrayContaining(left) as string[]);
  expect(bot.deleted.at(-1)).toBe(head);
  expect(c.mirror && 'clearing' in c.mirror).toBe(false);
});

test('your private thread is kept in the case, and an old one-thread case is not copied in', async () => {
  const c = await aCase();
  const priv = c.case?.private ?? { ch: '', ts: '' };
  bot.thread(priv.ch, priv.ts).push({ ts: '90.1', user: OWNER, text: 'keep it short' });
  await mirror.sync(c);
  const privates = hubLines(c).filter((r) => r.data.side === 'private');
  expect(privates.filter((r) => r.data.ts === '90.1').map((r) => r.data.text)).toEqual(['keep it short']);
  expect(
    hubLines(c)
      .filter((r) => r.data.ts.startsWith('60.'))
      .every((r) => r.data.side === 'thread'),
  ).toBe(true);
  // a case from before the two threads: its one DM thread mixes copies and private talk, so none of it is copied in
  if (c.case?.copy) c.case.private = { ...c.case.copy };
  await mirror.sync(c);
  expect(hubLines(c).filter((r) => r.data.side === 'private')).toEqual([]);
});

test('copying an old one-thread case again keeps it one thread and keeps nothing private', async () => {
  const c = await aCase();
  if (c.case?.copy) c.case.private = { ...c.case.copy }; // from before the two threads: one thread for both
  await mirror.sync(c);
  expect(await cases.rebuildCopy(c)).toBe(true);
  await settled();
  expect(c.case?.private.ts).toBe(c.case?.copy?.ts ?? ''); // still one thread, the new one
  expect(hubLines(c).filter((r) => r.data.side === 'private')).toEqual([]);
});

test('Slack rich text reads as Markdown, whole, not its preview', () => {
  const block = {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: "QA is done on Client Pulse. Here's where it stands:" },
          { type: 'text', text: '\n\n' },
          { type: 'text', text: "What's already good", style: { italic: true } },
        ],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'Brand ' },
              { type: 'text', text: 'colors ', style: { bold: true } },
              { type: 'emoji', name: 'white_check_mark' },
            ],
          },
        ],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'link', url: 'https://p.io', text: 'pulse' },
              { type: 'text', text: ' for ' },
              { type: 'user', user_id: 'U_ALEX' },
            ],
          },
        ],
      },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'x = 1' }] },
    ],
  };
  const [text, markup] = slackMirror.content({ text: 'QA is done on Client Pulse.', blocks: [block] });
  expect(markup).toBe('markdown');
  expect(text).toBe(
    "QA is done on Client Pulse. Here's where it stands:\n\n_What's already good_\n\n" +
      '- Brand **colors** :white_check_mark:\n\n1. [pulse](https://p.io) for @Alex\n\n```\nx = 1\n```',
  );
});

test('a Slack status line and its note saying the same show once', () => {
  const status = {
    text: ':seedling: Picked this up…',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: ':seedling: Picked this up…' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Picked this up · worked 16 min · replied ↓' }] },
    ],
  };
  expect(slackMirror.content(status)).toEqual(['_Picked this up · worked 16 min · replied ↓_', 'slack']);
  const other = {
    text: 'Done.',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: 'Done.' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'took 3 min' }] },
    ],
  };
  expect(slackMirror.content(other)).toEqual(['Done.\n\n_took 3 min_', 'slack']);
});

test("a message's signature is the one the Python companion stored", () => {
  // Python: sig({'text': 'héllo', 'blocks': [{'type': 'section', 'b': 1, 'a': [True, None]}], 'files': [{'id': 'F1'}]})
  const msg = { text: 'héllo', blocks: [{ type: 'section', b: 1, a: [true, null] }], files: [{ id: 'F1' }] };
  expect(slackMirror.sig(msg)).toBe('35fd9f47a0d7bcea');
});
