import {
  OWNER,
  ROUTE,
  bot,
  click,
  fresh,
  press,
  receive,
  setSettings,
  t3Quiet,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as drafts from '#backend/src/features/posts/utils/drafts.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { publish, routing } from '#backend/src/features/companions/index.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import type { DecisionRow } from '@agentlab/platform/companion';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { applyState, IllegalStateError } from '@agentlab/platform/utils/machine';
import {
  DECISION,
  TasksService,
  decisions,
  key,
  keyOf,
  ledger,
  machine,
  newTask,
  settled,
  state,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { agentSends, errand, toAlex, type Errand } from '#tests/backend/support/companion/helpers-decisions.ts';

const APPROVAL = { type: 'approval', action: 'Give Alex access', details: 'To the invoices folder.', reply: 'Done' };

beforeEach(async () => {
  mock.restore();
  await fresh();
});

afterEach(() => {
  rmSync(join(drafts.draftsFolder(), 'weekly'), { recursive: true, force: true });
  decisions.reset();
  errands.creds.clear();
});

function only(t: Task): DecisionRow {
  const rows = decisions.rows().filter((r) => r.task === keyOf(t));
  expect(rows).toHaveLength(1);
  const r = rows.at(0);
  if (!r) throw new Error('no row');
  return r;
}

function approvals(t: Task): string[] {
  return ledger
    .items(t)
    .filter((i) => i.kind === 'approval')
    .map((i) => i.state);
}

async function answer(id: string, approve: boolean): Promise<void> {
  await decisions.answer(id, approve);
  await settled();
}

async function change(id: string, text: string): Promise<void> {
  await decisions.change(id, text);
  await settled();
}

test('what waits on the owner is listed with the cards words', async () => {
  const { task } = await errand();
  await agentSends(task, [APPROVAL]);
  const row = only(task);
  expect([row.kind, row.state, row.title, row.who]).toEqual(['approval', 'waiting', 'Give Alex access', 'Alex']);
  expect([row.yes, row.no]).toEqual(['Approve', 'Reject']);
  expect(row.body).toContain('To the invoices folder.');
  expect(row.body).not.toContain(':raised_hand:'); // the hub draws its own marks
});

test('a yes from the hub runs the buttons own handler', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [APPROVAL]);
  await answer(only(task).id, true);
  expect(approvals(task)).toEqual(['approved']);
  expect(followed[0]).toStartWith('APPROVED'); // as if the button was pressed
  const card = JSON.stringify(bot.updates.findLast((u) => JSON.stringify(u).includes('Approved'))); // the card in Slack: its buttons gone, saying who decided
  expect(card).toContain('Approved');
  expect(card).not.toContain('errand_approve');
  const done = only(task);
  expect([done.state, done.result]).toEqual(['approved', 'Approve: done.']);
});

test('a no from the hub sends nothing', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [APPROVAL]);
  await answer(only(task).id, false);
  expect(approvals(task)).toEqual(['rejected']);
  expect(followed[0]).toStartWith('REJECTED');
  expect(only(task).state).toBe('declined');
});

test("the hub's answers outlive a restart, and one the restart cut short fails so it can be answered again", async () => {
  const { task } = await errand();
  await agentSends(task, [APPROVAL]);
  const row = only(task);
  await answer(row.id, true);
  const cut = { ...row, id: 'ask|C0REQ:9.1', kind: 'request', state: 'deciding', task: '' } as const;
  try {
    useService(TasksService, (r) => r.decisions([...decisions.rows(), cut]));
    decisions.reset(); // the restart
    decisions.restore();
    expect(only(task)).toMatchObject({ state: 'approved', result: 'Approve: done.' });
    expect(decisions.answers.get(cut.id)).toMatchObject({
      state: 'failed',
      result: expect.stringContaining('restarted') as string,
    });
  } finally {
    useService(TasksService, (r) => r.decisions([]));
  }
});

test('one decided in the chat app first is stale and nothing more happens', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [APPROVAL]);
  const row = only(task);
  await click('errand_reject'); // the owner tapped Reject in Slack before the hub's yes arrived
  await answer(row.id, true);
  expect(approvals(task)).toEqual(['rejected']);
  expect(followed).toHaveLength(1);
  expect(followed[0]).toStartWith('REJECTED');
  expect(only(task).state).toBe('stale');
});

test('a reply waiting to go out is sent from the hub', async () => {
  const { task } = await errand();
  await agentSends(task, [toAlex('Here are the invoices.')]);
  const row = only(task);
  expect([row.kind, row.title, row.yes]).toEqual(['reply', 'Send to Alex?', 'Send to Alex']);
  await answer(row.id, true);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
  expect(bot.messages.some((m) => m.channel === 'D_U_ALEX')).toBe(true);
});

test('an answer that fails waits again saying why and can be retried', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [APPROVAL]);
  const row = only(task);
  const broken = spyOn(errands, 'decide').mockRejectedValue(new Error('Slack is down'));
  await answer(row.id, true);
  const again = only(task);
  expect(again.state).toBe('waiting'); // the owner can answer again
  expect(again.result).toContain('Slack is down');
  broken.mockRestore();
  await answer(row.id, true);
  expect(only(task).state).toBe('approved');
  expect(followed[0]).toStartWith('APPROVED');
});

test('a decision moves only along its machine', () => {
  expect(applyState(DECISION, 'waiting', { type: 'take' })).toBe('deciding');
  expect(() => applyState(DECISION, 'waiting', { type: 'approve' })).toThrow(IllegalStateError); // never without the hub's answer taken
  expect(() => applyState(DECISION, 'approved', { type: 'decline' })).toThrow(IllegalStateError);
});

// --- one table of every decision on the owner: the hub's row, the card's buttons, the task's waiting word -----------
// The hub's words and the card's differ on purpose in places (Send login / Send login to Alex): pinned, not merged.

type Kind = 'approval' | 'credential' | 'reply' | 'post' | 'post to people' | 'edit' | 'ask' | 'draft';
const ROWS: Record<Kind, [[string, string, string, string], [string, string][], string | null]> = {
  approval: [
    ['approval', 'Give Alex access', 'Approve', 'Reject'],
    [
      ['errand_approve', 'Approve'],
      ['errand_reject', 'Reject'],
    ],
    'approval',
  ],
  credential: [
    ['login', 'Send Alex their login?', 'Send login', "Don't send"],
    [
      ['cred_send', 'Send login to Alex'],
      ['cred_skip', "Don't send"],
    ],
    'login',
  ],
  reply: [
    ['reply', 'Send to Alex?', 'Send to Alex', "Don't send"],
    [
      ['reply_send', 'Send to Alex'],
      ['reply_skip', "Don't send"],
    ],
    'send',
  ],
  post: [
    ['post', 'Post this?', 'Post it', "Don't post"],
    [
      ['post_send', 'Post it'],
      ['post_skip', "Don't post"],
    ],
    'post',
  ],
  'post to people': [
    ['post', 'Send this?', 'Send it', "Don't send"],
    [
      ['post_send', 'Send it'],
      ['post_skip', "Don't send"],
    ],
    'post',
  ],
  edit: [
    ['edit', 'Edit your message?', 'Edit it', "Don't edit"],
    [
      ['post_send', 'Edit it'],
      ['post_skip', "Don't edit"],
    ],
    'post',
  ],
  ask: [
    ['request', 'Alex asks', 'Approve', 'Decline'],
    [
      ['inbox_approve', 'Approve'],
      ['inbox_decline', 'Decline'],
    ],
    null,
  ],
  draft: [
    ['draft', 'Product update: Weekly', 'Post it', 'Discard'],
    [
      ['draft_post', 'Post to the channel'],
      ['draft_discard', 'Discard'],
    ],
    null,
  ],
};
const KINDS = Object.keys(ROWS) as Kind[];

// The owner's own task in #ask-tech, its turn running, previews on.
function ownTask(): Task {
  const t = newTask('C_TECH', '300.1', 'T1', 'logo', 'C_TECH-300.1', '300.1', null, ROUTE, {
    party: machine.partyOf(),
  });
  machine.beginTurn(t, 'owner', 'thread');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

// The buttons the card `ts` shows now (its last update, else as posted).
function cardButtons(ts: string): [string, string][] {
  const updates = bot.updates.filter((m) => m['ts'] === ts);
  const now = updates.at(-1) ?? bot.messages.at(Number(ts) - 1);
  const blocks = (now?.['blocks'] as Json[] | undefined) ?? [];
  return blocks
    .filter((b) => b['type'] === 'actions')
    .flatMap((b) =>
      (b['elements'] as Json[]).map((e): [string, string] => [
        String(e['action_id']),
        String((e['text'] as Json)['text']),
      ]),
    );
}

// Make one decision of a kind wait on the owner: -> [decision id, its card's ts, its task or null].
async function waiting(kind: Kind, given?: Errand): Promise<[string, string, Task | null]> {
  const e = given ?? (await errand());
  t3Quiet();
  if (kind === 'approval' || kind === 'credential' || kind === 'reply') {
    const raw = {
      approval: APPROVAL,
      credential: { type: 'credential', service: 'ExampleApp', username: 'alex', password: 'x'.repeat(12) },
      reply: toAlex('Here are the invoices.'),
    }[kind];
    await agentSends(e.task, [raw]);
    const it = ledger.pending(e.task).at(-1);
    return [`item|${keyOf(e.task)}|${it?.id ?? ''}`, it?.card?.ts ?? '', e.task];
  }
  if (kind === 'post' || kind === 'post to people' || kind === 'edit') {
    const t = ownTask();
    const to = kind === 'post to people' ? 'Ali' : '#random';
    await agentSends(t, [{ type: 'message', to, text: 'Deploy freeze on Thursday.' }]);
    if (kind === 'edit') {
      await click('post_send');
      await agentSends(t, [{ type: 'edit', id: ledger.items(t).at(-1)?.id, text: 'Freeze moved to Friday.' }]);
    }
    const it = ledger.pending(t).at(-1);
    return [`item|${keyOf(t)}|${it?.id ?? ''}`, it?.card?.ts ?? '', t];
  }
  if (kind === 'ask') {
    setSettings({ requests_channel: 'C_REQ' });
    spyOn(tasks, 'start').mockResolvedValue(undefined);
    spyOn(reviews, 'fromSlack').mockResolvedValue(false);
    await receive(
      routing.route,
      { channel: 'C_REQ', ts: '90.1', user: 'U_ALEX', text: '<@BCOMPANION> a bigger logo' },
      true,
    );
    const k = key('C_REQ', '90.1');
    return [`ask|${k}`, inbox.asks()[k]?.card ?? '', null];
  }
  const d = join(drafts.draftsFolder(), 'weekly');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'update.md'), '**News**');
  writeFileSync(join(d, 'ready.json'), JSON.stringify({ title: 'Weekly', revision: 1 }));
  await drafts.tick();
  return ['draft|weekly', state.drafts['weekly']?.buttons ?? '', null];
}

function rowOf(id: string): DecisionRow {
  const rows = decisions.rows().filter((r) => r.id === id);
  expect(rows).toHaveLength(1);
  const r = rows.at(0);
  if (!r) throw new Error('no row');
  return r;
}

for (const kind of KINDS) {
  test(`every decision reads the same on the hub, the card and the task: ${kind}`, async () => {
    const [rowWords, items, word] = ROWS[kind];
    const [id, card, task] = await waiting(kind);
    const row = rowOf(id);
    expect([row.kind, row.title, row.yes, row.no]).toEqual(rowWords);
    expect(cardButtons(card)).toEqual(items);
    if (task) expect(publish.card(keyOf(task), task).waiting).toBe(word ?? '');
  });

  test(`a hub answer on every kind runs its buttons handler: ${kind}`, async () => {
    const [id, card] = await waiting(kind);
    const approve = kind !== 'draft'; // posting a draft uploads to the channel: drafts.test covers that
    await answer(id, approve);
    expect(rowOf(id).state).toBe(approve ? 'approved' : 'declined');
    expect(cardButtons(card)).toEqual([]); // the handler took the card's buttons off, as a press does
  });
}

// --- "Change it…": one line back instead of a yes or no -------------------------------------------------------------

const CHANGEABLE = new Set<Kind>(['approval', 'reply', 'post', 'post to people', 'edit', 'draft']); // not a login or an ask

for (const kind of KINDS) {
  test(`only the kinds it can redo take a change: ${kind}`, async () => {
    const [id] = await waiting(kind);
    expect(rowOf(id).change).toBe(CHANGEABLE.has(kind));
    if (!CHANGEABLE.has(kind)) {
      await change(id, 'shorter');
      const row = rowOf(id);
      expect(row.state).toBe('waiting'); // still on the owner
      expect(row.result).toContain('cannot take a change');
    }
  });
}

test('a change to a draft revises it and its next revision waits again', async () => {
  const started: string[] = [];
  const [id, card] = await waiting('draft');
  spyOn(t3, 'startThread').mockImplementation((_project, _title, message) => {
    started.push(message);
    return Promise.resolve(['T', '']);
  });
  await change(id, 'Make it shorter');
  expect(started[0]).toContain('Make it shorter'); // the revision's chat got the owner's line
  expect(cardButtons(card)).toEqual([]);
  expect([rowOf(id).state, rowOf(id).result]).toEqual(['declined', 'Changed: Make it shorter']);
  const ready = join(drafts.draftsFolder(), 'weekly', 'ready.json');
  writeFileSync(ready, JSON.stringify({ title: 'Weekly', revision: 2 }));
  const later = statSync(ready).mtimeMs / 1000 + 10;
  utimesSync(ready, later, later);
  await drafts.tick(); // the agent wrote revision 2
  expect([rowOf(id).state, rowOf(id).result]).toEqual(['waiting', '']); // a new decision on the new revision
});

test('a change to a reply tells the agent and replaces the item', async () => {
  const e = await errand();
  const [id, card, t] = await waiting('reply', e);
  await change(id, 'Mention the March invoice too');
  const it = t ? ledger.items(t).at(-1) : undefined;
  expect([it?.state, it?.note]).toEqual(['replaced', 'Changed: Mention the March invoice too']);
  const told = e.followed.at(-1) ?? '';
  expect(told).toStartWith('CHANGE');
  expect(told).toContain('Mention the March invoice too');
  expect(told).toContain('your reply to Alex');
  expect(cardButtons(card)).toEqual([]);
  expect([rowOf(id).state, rowOf(id).result]).toEqual(['declined', 'Changed: Mention the March invoice too']);
  expect(decisions.waiting().filter((r) => r.id === id)).toEqual([]);
});

test('a change to one already decided changes nothing', async () => {
  const e = await errand();
  const [id, , t] = await waiting('approval', e);
  await click('errand_reject'); // decided in Slack before the hub's change arrived
  await change(id, 'Only read access');
  expect(t ? approvals(t) : []).toEqual(['rejected']);
  expect(e.followed).toHaveLength(1);
  expect(e.followed[0]).toStartWith('REJECTED');
  const row = rowOf(id);
  expect(row.state).toBe('stale');
  expect(row.result).toContain('no longer waiting');
  expect(row.result).toContain('Nothing was changed');
});

// --- owner buttons: anyone else's press changes nothing ----------------------------------------------------------------

const OWNER_BUTTONS = [
  'errand_approve',
  'errand_reject',
  'errand_stop',
  'reply_send',
  'reply_skip',
  'reply_change',
  'reply_edit',
  'cred_send',
  'cred_skip',
  'post_send',
  'post_skip',
  'inbox_approve',
  'inbox_decline',
  'draft_post',
  'draft_discard',
  'poll_close',
];

// A state record that notes every key looked up in it: a press that was let through looks something up.
function watched(seen: string[]): Record<string, never> {
  const target: Record<string, never> = {};
  return new Proxy(target, {
    get(target, k) {
      if (typeof k === 'string') seen.push(k);
      return typeof k === 'string' ? target[k] : undefined;
    },
    has(target, k) {
      if (typeof k === 'string') seen.push(k);
      return Reflect.has(target, k);
    },
    ownKeys(target) {
      seen.push('*');
      return Reflect.ownKeys(target);
    },
  });
}

// Press `action` as `user` with every record it could act on watched; -> the keys it looked up.
async function watchedPress(action: string, user: string): Promise<string[]> {
  const seen: string[] = [];
  state.tasks = watched(seen);
  state.polls = watched(seen);
  state.drafts = watched(seen);
  state.inbox = watched(seen);
  await press({
    user: { id: user },
    actions: [{ action_id: action, value: 'C1:1.0' }],
    channel: { id: 'C1' },
    message: { ts: '1.0' },
  });
  return seen;
}

for (const action of OWNER_BUTTONS) {
  test(`an owner button pressed by anyone else changes nothing: ${action}`, async () => {
    expect(await watchedPress(action, 'U_ALEX')).toEqual([]);
    expect(bot.messages).toEqual([]);
    expect(bot.updates).toEqual([]);
    expect((await watchedPress(action, OWNER)).length).toBeGreaterThan(0); // the owner's press is let through
  });
}
