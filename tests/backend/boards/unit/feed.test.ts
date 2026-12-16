// Docket's changes feed: a database from before it starts with one change per open board, what people do is a change
// of its topic, a Linear stamp alone is none, and only the hub reads the feed.
import { afterAll, describe, expect, test } from 'bun:test';
import { CHANGES_PATH } from '@agentlab/core/changes';
import { openFeed } from '@agentlab/platform/changes';
import { Effect } from 'effect';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '#tests/backend/support/docket/database.ts';
import { comment } from '#tests/backend/support/docket/legacy/comments.ts';
import { createIssue, saveLink } from '#tests/backend/support/docket/legacy/issues.ts';
import { issueLinear } from '#backend/src/features/issues/index.ts';
import { MIGRATIONS } from '#backend/src/core/database.ts';
import { OMAR, oldBoard, person, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const changesOf = (w: ReturnType<typeof world>, after = 0) =>
  w.ctx.db.$client.query('select topic, id from changes where seq > ? order by seq').all(after) as {
    topic: string;
    id: string;
  }[];
const seqOf = (w: ReturnType<typeof world>) =>
  (w.ctx.db.$client.query('select coalesce(max(seq), 0) as n from changes').get() as { n: number }).n;

describe("Docket's changes feed", () => {
  test('a database from before the feed starts it with one change per open board', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-feed-'));
    dirs.push(dir);
    const before = join(dir, 'before');
    const all = readdirSync(MIGRATIONS.docket).sort();
    for (const m of all.slice(0, all.indexOf('20261207222803_changes_feed'))) {
      cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
    }
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, before);
    oldBoard(old, { id: 'b-open', key: 'OPEN', created: 1 });
    oldBoard(old, { id: 'b-gone', key: 'GONE', created: 2, archived: true });
    oldBoard(old, { id: 'b-new', key: 'NEW', created: 3 });
    old.$client.close();
    const db = openDb(path, 2);
    const rows = db.$client.query('select seq, topic, id from changes order by seq').all();
    expect(rows).toEqual([
      { seq: 1, topic: 'board', id: 'b-open' },
      { seq: 2, topic: 'board', id: 'b-new' },
    ]);
    db.$client.close();
  });

  test("what people do is a change of its topic; a sync's stamp alone is none", async () => {
    const w = world();
    const board = await teamBoard(w);
    expect(changesOf(w)).toContainEqual({ topic: 'board', id: board.id });
    const start = seqOf(w);
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'Ship it' });
    expect(changesOf(w, start)).toContainEqual({ topic: 'issue', id: issue.id });
    const commented = seqOf(w);
    await comment(w.ctx, person(OMAR), issue.id, 'Looks good');
    const after = changesOf(w, commented);
    expect(after).toContainEqual({ topic: 'issue', id: issue.id });
    saveLink(w.ctx, issue.id, { linearId: 'lin-1' });
    const stamped = seqOf(w);
    w.ctx.db
      .update(issueLinear)
      .set({ seenMs: Date.parse('2026-12-08T10:00:00.000Z') })
      .run();
    expect(seqOf(w)).toBe(stamped);
  });

  test('only the hub reads it', async () => {
    const w = world();
    const feed = openFeed(w.ctx.db.$client);
    try {
      const deps = { trust: () => ({ key: undefined, publishedOwner: '', allowNone: false }) };
      const hub = w.app(deps, undefined, { api: feed, allowed: () => true });
      const someone = w.app(deps, undefined, { api: feed, allowed: () => false });
      const published = w.app(deps);
      await teamBoard(w);
      const read = await hub.inject({ method: 'GET', url: `${CHANGES_PATH}?after=0` });
      expect(read.statusCode).toBe(200);
      expect(read.json<{ seq: number }>().seq).toBe(Effect.runSync(feed.seq));
      expect((await someone.inject({ method: 'GET', url: `${CHANGES_PATH}?after=0` })).statusCode).toBe(403);
      expect((await published.inject({ method: 'GET', url: `${CHANGES_PATH}?after=0` })).statusCode).toBe(404);
      await Promise.all([hub.close(), someone.close(), published.close()]);
    } finally {
      feed.close();
    }
  });
});
