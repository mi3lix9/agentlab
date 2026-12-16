// The lines of a case's thread kept for the hub (state.writeLines, TasksService.lines): written as they change, and a
// case's whole conversation removes the rows that are gone.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { LINE_FIELDS, fromColumns, type LineRow } from '@agentlab/platform/companion';
import { eq } from 'drizzle-orm';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { schema, store as state } from '#backend/src/features/tasks/index.ts';

beforeEach(async () => {
  await fresh();
});

const line = (ts: string, text = 'hi'): LineRow => ({
  id: `k|${ts}`,
  task: 'k',
  at: Number(ts),
  data: {
    ts,
    who: 'Alex',
    kind: 'person',
    avatar: '',
    app: 'slack',
    where: '#x',
    text,
    files: [],
    state: 'said',
    link: '',
    side: 'thread',
    markup: 'markdown',
  },
});

const stored = () =>
  COMP.db.select().from(schema.thread).where(eq(schema.thread.task, 'k')).orderBy(schema.thread.at).all();

test('a line reads back from its columns as it was written', () => {
  state.writeLines([line('1', 'a line')]);
  const [row] = stored();
  expect(fromColumns(LINE_FIELDS, row ?? {})).toEqual({ ...line('1', 'a line').data });
});

test("a case's whole conversation removes its rows that are gone", () => {
  state.writeLines([line('1'), line('2')]);
  state.writeLines([line('1')], 'k');
  expect(stored().map((r) => r.id)).toEqual(['k|1']);
});

test('only the lines that changed are written again', async () => {
  state.writeLines([line('1'), line('2')]);
  const first = stored().map((r) => r.updated);
  await Bun.sleep(10);
  state.writeLines([line('1'), line('2', 'edited')]);
  const [one, two] = stored();
  expect(one?.updated).toBe(first[0] ?? null);
  expect(two?.updated).toBeGreaterThan(first[1] ?? 0);
  expect(two?.text).toBe('edited');
});
