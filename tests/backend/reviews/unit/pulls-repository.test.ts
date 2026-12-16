// companion.db's open pull requests through the reviews' pulls service: the list is stored as columns and replaced as a whole,
// and read back as the hub reads it.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PULL_FIELDS, fromColumns, openCompanionDb, type PullRow } from '@agentlab/platform/companion';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { pullLabels, pulls } from '#backend/src/features/reviews/index.ts';
import { ReviewsPullsRepository } from '#backend/src/features/reviews/pulls.repository.ts';
import { ReviewsPullsService } from '#backend/src/features/reviews/pulls.service.ts';
import { Database } from '#backend/src/core/database.ts';

const dir = mkdtempSync(join(tmpdir(), 'reviews-pulls-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let opened: ReturnType<typeof openCompanionDb>;
let replace: (rows: readonly PullRow[]) => void;

beforeEach(() => {
  opened = openCompanionDb(join(dir, `${crypto.randomUUID()}.db`));
  const layer = ReviewsPullsService.layer.pipe(
    Layer.provide(ReviewsPullsRepository.layer),
    Layer.provide(Database.layer(opened.db)),
  );
  const service = Effect.runSync(Effect.service(ReviewsPullsService).pipe(Effect.provide(layer)));
  replace = (rows) => {
    Effect.runSync(service.replace(rows));
  };
});

afterEach(() => {
  opened.client.close();
});

const pull = (number: number, over: Partial<PullRow> = {}): PullRow => ({
  id: `o/r#${number}`,
  repo: 'o/r',
  number,
  title: `Change ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  draft: false,
  author: 'someone',
  avatar: '',
  labels: [{ name: 'feature', color: '0e8a16' }],
  additions: 3,
  deletions: 1,
  created: '2026-12-01T10:00:00Z',
  updated: '2026-12-02T10:00:00Z',
  head: 'abc1234',
  ci: 'passing',
  review: null,
  ...over,
});

const stored = (): PullRow[] =>
  opened.db
    .select()
    .from(pulls)
    .all()
    .map(
      (p) =>
        ({
          id: p.id,
          repo: p.repo,
          number: p.number,
          updated: p.updated,
          ...fromColumns(PULL_FIELDS, p),
          labels: opened.db
            .select({ name: pullLabels.name, color: pullLabels.color })
            .from(pullLabels)
            .where(eq(pullLabels.pullId, p.id))
            .orderBy(pullLabels.position)
            .all(),
        }) as PullRow,
    );

test('the list is stored as columns and reads back whole', () => {
  replace([pull(1), pull(2, { review: { status: 'done', outcome: 'ok' } })]);
  expect(stored()).toEqual([pull(1), pull(2, { review: { status: 'done', outcome: 'ok' } })]);
});

test('a nested change in place is published', () => {
  const p = pull(1, { review: { counts: { findings: 1, blocking: 0, open: 1, open_blocking: 0, qa: '' } } });
  replace([p]);
  if (p.review?.counts) p.review.counts.findings = 3;
  replace([p]);
  expect(stored()[0]?.review).toMatchObject({ counts: { findings: 3 } });
});

test('a pull request that is gone from the list is gone from the table', () => {
  replace([pull(1), pull(2)]);
  replace([pull(2)]);
  expect(stored().map((p) => p.id)).toEqual(['o/r#2']);
  replace([]);
  expect(stored()).toEqual([]);
});
