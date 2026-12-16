// Hub -> web app: one row of Needs you, the inbox (GET /api/overview `needs`). Docket makes its rows' parts
// (apps/docket/src/inbox.ts), the hub merges them with its own (apps/hub/src/features/inbox/utils/needs.ts), the web app draws them.
import { z } from 'zod';
import { Decision } from './hub-companions.ts';
import { Action, ChatAppId, EpochMs } from './hub-parts.ts';

// The small mark on the corner of a Needs-you row's avatar: what happened ('': none, the row leads with its glyph)
export const NeedBadge = z.enum([
  '',
  'mention',
  'comment',
  'assigned',
  'review',
  'plan',
  'merge',
  'question',
  'start',
  'failed',
  'done',
  'canceled',
  'invite',
]);
export type NeedBadge = z.infer<typeof NeedBadge>;

// Who did it or asks: a person (their chat-app picture when there is one), an agent, a companion (`app` its chat app)
export const NeedActor = z.object({
  kind: z.enum(['person', 'agent', 'companion']),
  name: z.string(),
  avatar: z.string(), // '': none
  agent: z.string(), // the agent's id, for its hue ('': not an agent's)
  app: z.string(), // a companion's chat app ('': none)
});
export type NeedActor = z.infer<typeof NeedActor>;

// A button that posts: what a row's Dismiss is, and what the web app answers in place
export const NeedPost = Action.extend({ type: z.literal('post'), url: z.string() });
export type NeedPost = z.infer<typeof NeedPost>;

// A row of Needs you: count is how many things waiting on the viewer it stands for (0: worth a look, waits on no one).
export const NeedItem = z.object({
  key: z.string(), // the same across reloads and devices: what a row put off or opened is known by
  tone: z.enum(['bad', 'warn', 'info']),
  icon: z.string(), // the glyph a row with no actor leads with
  badge: NeedBadge,
  actor: NeedActor.nullable(),
  ref: z.string(), // the issue's or PR's identifier before the title (ENG-12, owner/repo#6; '': none)
  title: z.string(), // the issue's or PR's own title, else what happened
  detail: z.string(), // one line saying exactly what happened: "Leafy asks: merge example/app#42?"
  dismiss: NeedPost.nullable(), // takes the row away where the thing can be dismissed
  notice: z.object({ id: z.number(), read: z.boolean() }).nullable(), // the Docket notice behind it: read, unread, Dismiss
  since: EpochMs.nullable().optional(),
  actions: z.array(Action),
  count: z.number(),
  to: z.string().nullable().optional(), // where its row opens: a hub path, or a link out (http)
  who: z.string().optional(), // the person it keeps waiting ('' when only the viewer)
  companion: z.object({ name: z.string(), display: z.string(), app: ChatAppId }).nullable().optional(),
  decisions: z.array(Decision).optional(), // the decisions it stands for, the viewer's only: each its own inbox row
});
export type NeedItem = z.infer<typeof NeedItem>;
