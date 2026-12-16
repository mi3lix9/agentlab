// A review task's review as its row of companion.db's reviews table, and back: the one mapping the companion's saves use.
import type { Json } from '@agentlab/platform/companion/tables';
import type { reviews } from '@/features/reviews/schema.ts';
import { Review } from './shapes.ts';

export type ReviewInsert = typeof reviews.$inferInsert;
export type ReviewRow = typeof reviews.$inferSelect;

const REVIEW_TEXT = ['repo', 'url', 'head', 'rereview', 'author', 'title', 'published', 'summary', 'via'] as const;

// A task's review as its row: each field it has, the rest null.
export function reviewRow(taskId: string, review: Json): ReviewInsert {
  const r = Review.parse(review);
  const row: ReviewInsert = {
    taskId,
    reviewId: r.id ?? null,
    number: r.number ?? null,
    installation: r.installation ?? null,
    askedBy: r.asked_by ?? null,
    plan: r.plan ?? null,
    counts: r.counts ?? null,
    detail: r.detail ?? null,
    requestId: r.request ?? null,
    rereviewOf: r.rereview_of ?? null,
    handover: r.handover ?? null,
    handedMs: r.handed ?? null,
    publish: r.publish ?? null,
    refusedMs: r.refused ?? null,
  };
  for (const f of REVIEW_TEXT) row[f] = r[f] ?? null;
  return row;
}

// The review a row holds, with only the fields it has.
export function reviewFromRow(row: ReviewRow): Json {
  const fields: Json = {
    id: row.reviewId,
    number: row.number,
    installation: row.installation,
    asked_by: row.askedBy,
    plan: row.plan,
    counts: row.counts,
    detail: row.detail,
    request: row.requestId,
    rereview_of: row.rereviewOf,
    handover: row.handover,
    handed: row.handedMs,
    publish: row.publish,
    refused: row.refusedMs,
  };
  for (const f of REVIEW_TEXT) fields[f] = row[f];
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
}
