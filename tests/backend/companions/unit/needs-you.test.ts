// What needs the owner, said once: conversations' needsYou for a task record and companion-db's needsWhere for the same
// tasks as rows, which the hub's case screens, the menu's count and Needs you read. The two agree on every row: the
// phases that wait or stall, a failure for three days after it ended, an item waiting on the owner, and a message that
// did not go with nothing since to the same person.
import type { PHASES } from '@agentlab/core/companion-model';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { openCompanionDb } from '@agentlab/platform/companion';
import { messages } from '@agentlab/platform/companion/tables';
import { afterAll, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caseWhere, needsWhere } from '#backend/src/features/companions/utils/companion-db.ts';
import { FAILED_FOR_MS, needsYou, view } from '#backend/src/features/conversations/index.ts';
import { schema } from '#backend/src/features/tasks/index.ts';

const { ledgerItems, tasks } = schema;
type Phase = (typeof PHASES)[number];

const dir = mkdtempSync(join(tmpdir(), 'needs-you-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.now();

interface Row {
  id: string;
  phase: Phase;
  ended?: number; // how long ago it ended
  waiting?: boolean; // an item of its ledger waits on the owner
  sent?: { ok: boolean; ago: number; to?: string }[]; // the messages of it, oldest first
}

const ROWS: Row[] = [
  { id: 'working', phase: 'working' },
  { id: 'waiting_owner', phase: 'waiting_owner' },
  { id: 'waiting_answer', phase: 'waiting_answer' },
  { id: 'paused', phase: 'paused' },
  { id: 'answered', phase: 'answered' },
  { id: 'stopped', phase: 'stopped' },
  { id: 'nothing', phase: 'nothing_to_do' },
  { id: 'failed_today', phase: 'failed', ended: 0 },
  { id: 'failed_just_inside', phase: 'failed', ended: FAILED_FOR_MS - DAY_MS / 24 },
  { id: 'failed_just_past', phase: 'failed', ended: FAILED_FOR_MS + DAY_MS / 24 },
  { id: 'failed_last_week', phase: 'failed', ended: 7 * DAY_MS },
  { id: 'item_waiting', phase: 'working', waiting: true },
  { id: 'refused', phase: 'answered', sent: [{ ok: false, ago: DAY_MS }] },
  {
    id: 'refused_then_sent',
    phase: 'answered',
    sent: [
      { ok: false, ago: DAY_MS },
      { ok: true, ago: DAY_MS / 2 },
    ],
  },
  {
    id: 'refused_then_sent_to_another',
    phase: 'answered',
    sent: [
      { ok: false, ago: DAY_MS },
      { ok: true, ago: DAY_MS / 2, to: 'Bo' },
    ],
  },
  { id: 'refused_long_ago', phase: 'answered', sent: [{ ok: false, ago: FAILED_FOR_MS + DAY_MS }] },
];

let made = 0;
const freshDb = (): string => join(dir, `companion-${(made += 1)}.db`);

// the rows the SQL says need the owner (and the cases filter shows), and what the record's own check says of each
function both(): { sql: string[]; cases: string[]; record: string[] } {
  const { client } = openCompanionDb(freshDb());
  try {
    const db = drizzle({ client });
    for (const r of ROWS) {
      db.insert(tasks)
        .values({
          id: r.id,
          title: r.id,
          kind: 'task',
          status: 'working',
          party: 'colleague',
          phase: r.phase,
          createdMs: NOW - 10 * DAY_MS,
          updatedMs: NOW,
          endedMs: r.ended === undefined ? null : NOW - r.ended,
        })
        .run();
      if (r.waiting) {
        db.insert(ledgerItems)
          .values({
            id: `${r.id}#1`,
            taskId: r.id,
            seq: 1,
            kind: 'in',
            state: 'awaiting_owner',
            atMs: NOW,
            updatedMs: NOW,
          })
          .run();
      }
      for (const m of r.sent ?? []) {
        db.insert(messages)
          .values({
            at: NOW - m.ago,
            source: 'message',
            task: r.id,
            to: m.to ?? 'Ali',
            title: 'Message',
            text: '',
            files: [],
            link: '',
            ok: m.ok,
            channel: null,
            ts: null,
            thread: null,
            why: m.ok ? '' : 'not_in_channel',
          })
          .run();
      }
    }
    const sql = db
      .select({ id: tasks.id })
      .from(tasks)
      .where(needsWhere())
      .all()
      .map((t) => t.id)
      .toSorted();
    const cases = db
      .select({ id: tasks.id })
      .from(tasks)
      .where(caseWhere('you'))
      .all()
      .map((t) => t.id)
      .toSorted();
    const record = ROWS.filter((r) => {
      const unsent = (r.sent ?? []).some(
        (m, i, all) =>
          !m.ok && !all.slice(i + 1).some((n) => n.ok && (n.to ?? 'Ali') === (m.to ?? 'Ali')) && m.ago <= FAILED_FOR_MS,
      );
      const facts = { ended: r.ended === undefined ? null : NOW - r.ended, waiting: r.waiting === true, unsent };
      return needsYou(view({ kind: 'task', via: '', case: null, party: 'colleague', phase: r.phase }), facts, NOW);
    })
      .map((r) => r.id)
      .toSorted();
    return { sql, cases, record };
  } finally {
    client.close();
  }
}

test('the SQL and the record say the same rows need the owner', () => {
  const { sql, record } = both();
  expect(sql).toEqual(record);
});

test('a conversation needs the owner while it waits, stalls, or failed within three days, or has something unsent', () => {
  expect(both().sql).toEqual(
    [
      'waiting_owner',
      'waiting_answer',
      'paused',
      'failed_today',
      'failed_just_inside',
      'item_waiting',
      'refused',
      'refused_then_sent_to_another',
    ].toSorted(),
  );
});

test('the failed window is the same length in both: a failure ends being news three days after it ended', () => {
  expect(FAILED_FOR_MS).toBe(3 * DAY_MS);
  const { sql } = both();
  expect(sql).toContain('failed_just_inside');
  expect(sql).not.toContain('failed_just_past');
  expect(sql).not.toContain('failed_last_week');
});

test("the cases screen's 'needs you' filter is the same condition over cases", () => {
  const { cases, sql } = both();
  expect(cases).toEqual(sql);
});
