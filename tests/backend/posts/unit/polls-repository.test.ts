// companion.db's polls through the posts service: a poll is written as columns, written again only when it changed, and
// read back as the hub reads it.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { POLL_FIELDS, fromColumns, openCompanionDb, type PollRow } from '@agentlab/platform/companion';
import { and, eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { PostsRepository } from '#backend/src/features/posts/repository.ts';
import { pollOptions, pollVoters, pollsTable } from '#backend/src/features/posts/index.ts';
import { PostsService } from '#backend/src/features/posts/service.ts';
import { Database } from '#backend/src/core/database.ts';

const dir = mkdtempSync(join(tmpdir(), 'posts-polls-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let opened: ReturnType<typeof openCompanionDb>;
let polls: (rows: readonly PollRow[]) => void;

beforeEach(() => {
  opened = openCompanionDb(join(dir, `${crypto.randomUUID()}.db`));
  const layer = PostsService.layer.pipe(Layer.provide(PostsRepository.layer), Layer.provide(Database.layer(opened.db)));
  const service = Effect.runSync(Effect.service(PostsService).pipe(Effect.provide(layer)));
  polls = (rows) => {
    Effect.runSync(service.polls(rows));
  };
});

afterEach(() => {
  opened.client.close();
});

const poll = (id: string, over: Partial<PollRow> = {}): PollRow => ({
  id,
  task: 't1',
  open: true,
  closes: 99_500,
  closed: null,
  question: 'Lunch?',
  channel: 'general',
  link: 'https://example.slack.com/p1',
  multiple: false,
  options: [{ label: 'Pizza', votes: 0, voters: [] }],
  ...over,
});

const stored = (): PollRow[] =>
  opened.db
    .select()
    .from(pollsTable)
    .all()
    .map(
      (p) =>
        ({
          id: p.id,
          task: p.task,
          open: p.open,
          closes: p.closes,
          ...fromColumns(POLL_FIELDS, p),
          options: optionsOf(p.id),
        }) as PollRow,
    );

// A poll's options with their voters, from the rows of poll_options and poll_voters.
const optionsOf = (poll: string): PollRow['options'] =>
  opened.db
    .select()
    .from(pollOptions)
    .where(eq(pollOptions.pollId, poll))
    .orderBy(pollOptions.position)
    .all()
    .map((o) => ({
      label: o.label,
      votes: o.votes,
      voters: opened.db
        .select()
        .from(pollVoters)
        .where(and(eq(pollVoters.pollId, poll), eq(pollVoters.option, o.position)))
        .orderBy(pollVoters.position)
        .all()
        .map((v) => ({ name: v.name, avatar: v.avatar })),
    }));

test('a poll is stored as its columns and reads back whole', () => {
  polls([poll('p1')]);
  expect(stored()).toEqual([poll('p1')]);
});

test('a changed poll is written again, the others stay as they were', () => {
  polls([poll('p1'), poll('p2')]);
  const before = opened.db.select().from(pollsTable).all();
  polls([poll('p1'), poll('p2', { open: false, closed: 120_500 })]);
  const after = opened.db.select().from(pollsTable).all();
  expect(after.find((p) => p.id === 'p1')).toEqual(before.find((p) => p.id === 'p1'));
  expect(stored().find((p) => p.id === 'p2')).toMatchObject({ open: false, closed: 120_500 });
});

test('a nested change in place is written', () => {
  const p = poll('p1');
  polls([p]);
  p.options[0] = { label: 'Pizza', votes: 3, voters: [{ name: 'Sara', avatar: '' }] };
  polls([p]);
  expect(stored()[0]?.options).toEqual([{ label: 'Pizza', votes: 3, voters: [{ name: 'Sara', avatar: '' }] }]);
});
