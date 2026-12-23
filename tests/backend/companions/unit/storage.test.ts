import { COMPANION_DIR, ROUTE, fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { ITEM_FIELDS, fromColumns, store } from '@agentlab/platform/companion';
import { eq, gt, like } from 'drizzle-orm';
import { chat } from '#backend/src/features/channels/index.ts';
import { COMP, FILES, config } from '#tests/backend/support/companion/env.ts';
import { projects } from '#backend/src/features/chats/index.ts';
import { pollOptions, pollsTable } from '#backend/src/features/posts/index.ts';
import { recordOf } from '#backend/src/features/tasks/utils/columns.ts';
import { pulls } from '#backend/src/features/reviews/index.ts';
import { publish } from '#backend/src/features/companions/index.ts';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { ledger, machine, schema, store as state, type Task } from '#backend/src/features/tasks/index.ts';

const { decisions: decisionsTable, ledgerItems, taskPrs, tasks: taskTable } = schema;

beforeEach(async () => {
  await fresh();
  publish.reset();
});

afterEach(() => {
  projects.useProfiles(null);
});

// A task's row in companion.db.
function row(id: string) {
  return COMP.db.select().from(taskTable).where(eq(taskTable.id, id)).get();
}

// The record a task's columns and its rows of pull requests hold.
function record(id: string): Record<string, unknown> {
  const r = row(id);
  const prs = COMP.db.select().from(taskPrs).where(eq(taskPrs.taskId, id)).orderBy(taskPrs.position).all();
  return r
    ? recordOf(
        r,
        prs.map((p) => p.url),
      )
    : {};
}

test('save writes only the task that changed', async () => {
  const a = state.newTask('C1', '1.1', 'T1', 'First', 'f1', '1.1', null, ROUTE);
  state.newTask('C1', '2.1', 'T2', 'Second', 'f2', '2.1', null, ROUTE);
  const before = Math.max(row('C1:1.1')?.updatedMs ?? 0, row('C1:2.1')?.updatedMs ?? 0);
  await Bun.sleep(10);
  a.title = 'First (edited)';
  state.save();
  const changed = COMP.db.select({ id: taskTable.id }).from(taskTable).where(gt(taskTable.updatedMs, before)).all();
  expect(changed.map((r) => r.id)).toEqual(['C1:1.1']);
  expect(COMP.db.select().from(store).where(like(store.key, 'task:%')).all()).toEqual([]);
});

test('the page gets a heartbeat, the settings schema and task cards', async () => {
  machine.beginTurn(state.newTask('C1', '3.1', 'T3', 'Check the queue', 'f3', '3.1', null, ROUTE), 'owner', 'thread');
  await publish.now();
  const heartbeat = JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as Record<string, unknown>;
  const schema = JSON.parse(readFileSync(join(COMPANION_DIR, 'settings-schema.json'), 'utf8')) as Record<
    string,
    string
  >[];
  expect([heartbeat['name'], heartbeat['agent'], heartbeat['mode']]).toEqual([config.ID, 'agent', 'tag']);
  expect(schema.map((f) => [f['group'], f['key']])).toEqual([
    ['who', 'mode'],
    ['who', 'access'],
    ['who', 'colleague_dms_private'],
    ['who', 'requests_channel'],
    ['reviews', 'reviews'],
    ['reviews', 'review_requests'],
    ['reviews', 'review_slots'],
    ['reviews', 'github_user'],
    ['reviews', 'github_people'],
    ['reviews', 'qa_evidence_repo'],
    ['posts', 'publish_channel'],
    ['vacation', 'vacation'],
    ['vacation', 'vacation_until'],
    ['vacation', 'vacation_digest_time'],
    ['vacation', 'vacation_note'],
    ['vacation', 'vacation_off'],
    ['vacation', 'vacation_team'],
    ['vacation', 'vacation_matters'],
    ['vacation', 'vacation_channels'],
    ['vacation', 'vacation_routes'],
    ['advanced', 'org'],
    ['advanced', 'default_project'],
    ['advanced', 'retention'],
    ['advanced', 'outbox_keep'],
    ['advanced', 'auto_retry'],
  ]);
  const card = row('C1:3.1');
  expect([card?.title, card?.status, card?.kind, card?.party, card?.phase]).toEqual([
    'Check the queue',
    'working',
    'task',
    'owner',
    'working',
  ]);
});

test('a card reflects the phase and what the task waits for', () => {
  const t = state.newTask('C1', '4.1', 'T4', 'x', 'f4', '4.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  const a = ledger.add(t, 'approval', null, { action: 'Merge' });
  ledger.move(t, a, 'awaiting_owner');
  let card = publish.card('k', t);
  expect([card.status, card.phase, card.waiting]).toEqual(['waiting', 'waiting_owner', 'approval']);
  ledger.move(t, a, 'approved');
  card = publish.card('k', t);
  expect([card.status, card.waiting]).toEqual(['working', '']);
  machine.endTurn(t, 'failed');
  card = publish.card('k', t);
  expect([card.status, card.phase]).toEqual(['failed', 'failed']);
});

test('with no chat app attached the hub still gets the beat and the cards, with no link and no error', async () => {
  const t = state.newTask('C1', '6.1', 'T6', 'Review this', 'f6', '6.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  t.review = { asked_by: ['octocat'] };
  const plugged = chat.KEYS.map((k) => [k, chat.transportOf(k)] as const);
  for (const [k] of plugged) chat.unuse(k);
  try {
    expect(chat.attached('C1')).toBe(false);
    await publish.now(); // threw "slack is not connected to this companion" on every beat
    const card = publish.card('C1:6.1', t);
    expect([card.chatLink, card.requester]).toEqual(['', 'octocat']);
    expect(row('C1:6.1')?.title).toBe('Review this');
  } finally {
    for (const [k, transport] of plugged) if (transport) chat.use(k, transport);
  }
});

test('the ledger is kept in its own table, which the hub reads', () => {
  const t = state.newTask('C1', '5.1', 'T5', 'x', 'f5', '5.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  const it = ledger.add(t, 'message', null, { to: 'colleague', label: 'Alex', text: 'On it.' });
  ledger.move(t, it, 'sent');
  const rows = COMP.db.select().from(ledgerItems).where(eq(ledgerItems.taskId, 'C1:5.1')).all();
  expect(rows.map((r) => [r.kind, r.state, r.seq])).toEqual([['message', 'sent', 1]]);
  expect('items' in record('C1:5.1')).toBe(false);
  const data = fromColumns(ITEM_FIELDS, rows[0] ?? {}) as { label: string; history: [string][] };
  expect(rows[0]?.label).toBe('Alex');
  expect(data.history.map((h) => h[0])).toEqual(['received', 'sent']);
});

test('where the owner works and the default project are live settings', async () => {
  projects.useProfiles(() => new Map());
  expect((await projects.route('errand')).project).toBe('/workspace');
  setSettings({ org: 'Example Co', default_project: '/workspace/app' });
  expect(config.org()).toBe('Example Co');
  expect(await projects.route('errand')).toEqual(projects.made('/workspace/app', 'default', 'nothing named a project'));
  const t = state.newTask('C9', '9.3', 'T9', 'Named', 'f9', '9.3', null, projects.made('/workspace/x', 'named', 'x'));
  expect(t.route).toEqual({ project: '/workspace/x', by: 'named', why: 'x' });
  expect('project' in t).toBe(false);
  expect(briefs.approvals('Sam', 'tell Ali')).toContain('outside Example Co');
  const errand = briefs.errand('Ali', 'wrote', 'Sam', 'add me to the dashboard', [], [], '/files/x');
  expect(errand.indexOf('connected (MCP) tools')).toBeLessThan(errand.indexOf("Needs Sam's OK first"));
  const keys = config.SCHEMA.map((f) => f.key);
  expect(keys).toContain('org');
  expect(keys).toContain('default_project');
});

test('a chat started on the retired fast model hands on alike', () => {
  state.newTask('C1', '7.1', 'T7', 'Old', 'f7', '7.1', null, ROUTE);
  state.save();
  COMP.db.update(taskTable).set({ model: 'fast' }).where(eq(taskTable.id, 'C1:7.1')).run();
  const restarted = state.reload();
  expect(restarted.tasks['C1:7.1']?.model).toBe('standard');
  expect(restarted.tasks['C1:7.1']?.title).toBe('Old');
  state.save();
  expect(record('C1:7.1')['model']).toBe('standard');
});

test("vacation mode's retired editing record is dropped at start, not a crash", () => {
  const vacation = {
    pending: {},
    replied: {},
    active: false,
    since: 0,
    digest: 0,
    stats: {},
    editing: { 'C1:1.1': 'i1' },
  };
  COMP.storePut({ vacation });
  try {
    const restarted = state.reload();
    expect(restarted.vacation).toEqual({ pending: {}, replied: {}, active: false, since: 0, digest: 0, stats: {} });
  } finally {
    COMP.storeDelete(['vacation']);
  }
});

test("vacation mode's retired needs lines are dropped at start, not a crash", () => {
  const vacation = { pending: {}, replied: {}, active: false, since: 0, digest: 0, stats: {}, needs: ['Pat: a hold'] };
  COMP.storePut({ vacation });
  try {
    const restarted = state.reload();
    expect(restarted.vacation).toEqual({ pending: {}, replied: {}, active: false, since: 0, digest: 0, stats: {} });
  } finally {
    COMP.storeDelete(['vacation']);
  }
});

test("transport rows survive a restart: Telegram's tg:* and WhatsApp's wa:*", () => {
  state.newTask('C1', '6.1', 'T6', 'Kept', 'f6', '6.1', null, ROUTE);
  const wa = {
    'wa:meta': { owner: '1@s.whatsapp.net' },
    'wa:sent': ['3EB0'],
    'wa:seen': [],
    'wa:log:1@s.whatsapp.net': [],
  };
  COMP.storePut({ 'tg:meta': { offset: 7 }, 'tg:log:1:': [{ text: 'hi' }], ...wa });
  try {
    const restarted = state.reload();
    expect(restarted.tasks['C1:6.1']?.title).toBe('Kept');
    expect(restarted.polls).toEqual({});
    const kept = restarted.tasks['C1:6.1'];
    if (kept) kept.title = 'Kept, renamed';
    state.save();
    const rows = COMP.storeAll();
    expect(rows['tg:meta']).toEqual({ offset: 7 });
    expect(rows['tg:log:1:']).toEqual([{ text: 'hi' }]);
    for (const [k, v] of Object.entries(wa)) expect(rows[k]).toEqual(v);
    expect(record('C1:6.1')['title']).toBe('Kept, renamed');
  } finally {
    COMP.storeDelete(['tg:meta', 'tg:log:1:', ...Object.keys(wa)]);
  }
});

test("the Python companion's review queue and a batch's start retries don't stop the first start", () => {
  const entry = { id: 'o/r#3', url: 'https://github.com/o/r/pull/3', state: 'queued', tries: 2, retry_at: 1.5 };
  COMP.storePut({
    review_queue: [{ id: 'o/r#3', repo: 'o/r', number: 3, origin: null }],
    review_batch: { channel: 'D_OWNER', card: '1.1', prs: [entry] },
  });
  try {
    const restarted = state.reload();
    expect('review_queue' in restarted).toBe(false);
    expect(restarted.review_batch?.prs).toEqual([{ id: 'o/r#3', url: entry.url, state: 'requested' }]);
    state.save();
    const rows = COMP.storeAll();
    expect(rows['review_queue']).toEqual([{ id: 'o/r#3', repo: 'o/r', number: 3, origin: null }]); // the migration's
    expect((rows['review_batch'] as { prs: unknown[] }).prs).toEqual([
      { id: 'o/r#3', url: entry.url, state: 'requested' },
    ]);
  } finally {
    COMP.storeDelete(['review_queue', 'review_batch']);
    state.reload();
  }
});

test('state.save writes changed tasks and deletes gone ones with their ledger', () => {
  const a = state.newTask('C1', '7.1', 'T7', 'Stays', 'f7', '7.1', null, ROUTE);
  const b = state.newTask('C1', '7.2', 'T7b', 'Goes', 'f7b', '7.2', null, ROUTE);
  ledger.add(b, 'in', null, { text: 'hi' });
  a.title = 'Stays, renamed';
  delete state.state.tasks['C1:7.2'];
  state.save();
  expect(record('C1:7.1')['title']).toBe('Stays, renamed');
  expect(row('C1:7.2')).toBeUndefined();
  expect(COMP.db.select().from(ledgerItems).where(eq(ledgerItems.taskId, 'C1:7.2')).all()).toEqual([]);
});

test('a task is one row (its record, ledger and review apart), every other state key a store row of itself', () => {
  const t = state.newTask('C1', '8.1', 'T8', 'Golden', 'f8', '8.1', null, ROUTE);
  ledger.add(t, 'in', null, { text: 'hi' });
  t.review = { asked_by: ['octocat'] };
  machine.restoreTask(t); // the phase is the record's own column: a task that was settled has it
  state.state.drafts = { d1: { status: 'pending' } };
  state.state.inbox = {};
  try {
    state.save();
    const { items, review, ...rest } = JSON.parse(JSON.stringify(t)) as Task;
    expect(record('C1:8.1')).toEqual(rest);
    expect(state.reload().tasks['C1:8.1']).toEqual({ ...t, items, review } as Task);
    const rows = COMP.storeAll();
    expect(rows['drafts']).toEqual({ d1: { status: 'pending' } });
    expect(rows['inbox']).toEqual({});
    expect(rows['refused']).toEqual([]);
    expect(Object.keys(rows).filter((k) => k.startsWith('task:'))).toEqual([]);
  } finally {
    state.state.drafts = {};
    delete state.state.inbox;
    state.save();
  }
});

function waitingTask(): Task {
  const t = state.newTask('C1', '10.1', 'T10', 'Merge it', 'f10', '10.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  const a = ledger.add(t, 'approval', null, { action: 'Merge', text: 'Merge the branch' });
  ledger.move(t, a, 'awaiting_owner', '', { card: { ch: 'C1', ts: '10.2' }, md: 'Merge the branch?' });
  return t;
}

test('the rows a publish writes', async () => {
  const t = waitingTask();
  COMP.db.delete(pollsTable).run(); // polls other test files published into the shared companion.db
  state.state.polls['p1'] = {
    id: 'p1',
    channel: 'C1',
    ts: '10.3',
    text: 'Lunch?',
    question: 'Lunch?',
    options: ['Pizza', 'Soup'],
    votes: {},
    state: 'open',
    task: 'C1:10.1',
    closes: Date.now() + HOUR_MS,
    multiple: false,
  };
  t.title = 'Merge it now'; // the title is the record's column: state.save writes it, the publish only the card's own
  state.save();
  await publish.now();
  const c = row('C1:10.1');
  expect([c?.title, c?.kind, c?.status, c?.waiting, c?.phase, c?.party]).toEqual([
    'Merge it now',
    'task',
    'waiting',
    'approval',
    'waiting_owner',
    'owner',
  ]);
  expect(c).toMatchObject(publish.card('C1:10.1', t));
  const items = COMP.db.select().from(ledgerItems).where(eq(ledgerItems.taskId, 'C1:10.1')).all();
  expect(items.map((r) => [r.id, r.kind, r.state, r.action])).toEqual([
    ['C1:10.1#1', 'approval', 'awaiting_owner', 'Merge'],
  ]);
  const polls = COMP.db
    .select()
    .from(pollsTable)
    .all()
    .map((p) => ({
      id: p.id,
      open: p.open,
      options: COMP.db
        .select()
        .from(pollOptions)
        .where(eq(pollOptions.pollId, p.id))
        .orderBy(pollOptions.position)
        .all(),
    }));
  expect(polls.map((p) => [p.id, p.open, p.options.map((o) => o.label)])).toEqual([['p1', true, ['Pizza', 'Soup']]]);
  const decisions = COMP.db.select().from(decisionsTable).all();
  expect(decisions.map((d) => [d.id, d.kind, d.state, d.title, d.yes, d.taskId])).toEqual([
    ['item|C1:10.1|1', 'approval', 'waiting', 'Merge', 'Approve', 'C1:10.1'],
  ]);
  expect(COMP.db.select().from(pulls).all()).toEqual([]);
});

test("the heartbeat is refreshed even when a card can't be built", async () => {
  waitingTask();
  const path = join(COMPANION_DIR, 'heartbeat.json');
  await publish.now();
  utimesSync(path, 1, 1);
  spyOn(publish, 'card').mockImplementation(() => {
    throw new Error('route');
  });
  publish.reset();
  const failed = await publish.now().then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : 'not an Error'),
  );
  expect(failed).toBe('route');
  expect(statSync(path).mtimeMs).toBeGreaterThan(1000);
});

test('receipts.json keeps its bytes, and no settings.json is written', () => {
  config.setSettings({ org: 'Café Ölmüller' });
  expect(existsSync(join(COMPANION_DIR, 'settings.json'))).toBe(false);
  const t = state.newTask('C1', '9.2', 'T9', 'x', 'f92', '9.2', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  const it = ledger.add(t, 'message', null, { to: 'colleague', label: 'Alex', text: 'Merci, ça marche' });
  ledger.move(t, it, 'sent');
  const raw = readFileSync(join(FILES, 'outbox', 'f92', 'receipts.json'), 'utf8');
  expect(raw).toBe(JSON.stringify(JSON.parse(raw), null, 1));
  expect(raw).toContain('ça marche');
});
