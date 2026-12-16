// The changes feed: every service whose data others show (Docket, each companion, Accounts, channels, the host) keeps a
// `changes` table written in the same transaction as the change, and serves it here. A reader asks for what changed
// after the last seq it saw, or keeps the stream open, then refetches only the topics it shows. Nothing but the topic
// and the id crosses: the reader reads the thing itself from its owner. The hub keeps one subscription per upstream and
// tells its tabs which topics changed (HubEvent in hub.ts).
import { call } from './index.ts';
import { Ms } from './ids.ts';
import { z } from 'zod';

// A service's change counter: it only grows, so the largest seq a reader has seen says how stale its view is.
export const Seq = z.number().int().nonnegative();
export type Seq = z.infer<typeof Seq>;

// What changed, by the owner's words for it: a topic ('issue', 'board', 'task', 'run', 'chat', 'channel'...) and the
// id of the one thing ('' when the topic is one thing, such as a board's settings page).
export const Change = z.object({ topic: z.string().min(1).max(40), id: z.string().max(100) });
export type Change = z.infer<typeof Change>;

// One row of the feed as it streams: its seq and when it was written.
export const ChangeEvent = Change.extend({ seq: Seq, at: Ms });
export type ChangeEvent = z.infer<typeof ChangeEvent>;

// What changed after `after`, each topic and id once, and the seq to ask after next time. A reader that fell behind
// further than the service keeps (`reset`) refetches everything it shows.
export const Changes = z.object({ seq: Seq, items: z.array(Change), reset: z.boolean() });
export type Changes = z.infer<typeof Changes>;

export const CHANGES_PATH = '/api/changes';
// The stream: one server-sent event per ChangeEvent, named `change`, its id the seq (so a reconnect resumes with
// Last-Event-ID, or `after`). A reader with no seq yet, or further behind than the service keeps, first gets a `reset`
// whose id is the current seq: it refetches everything it shows and follows on from there.
export const CHANGES_STREAM_PATH = '/api/changes/stream';
export const CHANGE_EVENT = 'change';
export const RESET_EVENT = 'reset';

// An answer's ETag is its service's current seq: a reader asking with If-None-Match gets a 304 while nothing changed.
export function etag(seq: Seq): string {
  return `"${seq}"`;
}

export const changes = {
  changes: call({
    method: 'GET',
    path: CHANGES_PATH,
    input: z.object({ after: z.coerce.number().int().nonnegative() }),
    output: Changes,
  }),
} as const;
