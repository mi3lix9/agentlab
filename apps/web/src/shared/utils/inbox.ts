import type { NeedItem } from '@agentlab/core/hub';
import type { NeedBadge } from '@agentlab/core/inbox';
import type { Decision } from '@agentlab/core/hub-companions';
import { answered, type DecisionState } from './decision';
import { timeOfDay } from './format';

/** One row of the Needs you inbox: one of your decisions, or a counted item that has none (a chat asking, a
 * companion down, a disk filling). */
export interface InboxRow {
  need: NeedItem;
  d?: Decision;
}

/** Who a decision is for, or who asked for it ('' when it is your own). */
export const askedBy = (d: Decision) => (d.who ? (d.kind === 'request' ? `${d.who} asked` : `For ${d.who}`) : '');

/** The person a row keeps waiting ('' when only you). */
export const whoWaits = ({ need, d }: InboxRow) => (d ? d.who : need.who);

const since = ({ need, d }: InboxRow) => (d ? d.at : (need.since ?? Infinity));

/** Whether an item without decisions needs you: it waits on you (counted), or something failed. */
const priority = (n: NeedItem) => n.count > 0 || n.tone === 'bad';

/** Everything waiting on you, one row each: what keeps someone else waiting first, then the oldest first. An item
 * stands for its decisions; one without decisions is a row when it waits on you or failed. */
export function inbox(needs: NeedItem[]): InboxRow[] {
  const rows = needs.flatMap((need): InboxRow[] =>
    need.decisions?.length ? need.decisions.map((d) => ({ need, d })) : priority(need) ? [{ need }] : [],
  );
  return rows.toSorted((a, b) => Number(!whoWaits(a)) - Number(!whoWaits(b)) || since(a) - since(b));
}

/** A row's key, the same across reloads and devices: its companion and decision, else the item's own. */
export const rowKey = (r: InboxRow) => (r.d ? `${r.need.companion?.name}/${r.d.id}` : r.need.key);

/** When a row can be put off till (epoch ms): in an hour, in three, tomorrow at 9. */
export function laterChoices(now: number): { label: string; until: number }[] {
  const morning = new Date(now);
  morning.setDate(morning.getDate() + 1);
  morning.setHours(9, 0, 0, 0);
  return [
    { label: 'In 1 hour', until: now + 3_600_000 },
    { label: 'In 3 hours', until: now + 3 * 3_600_000 },
    { label: `Tomorrow ${timeOfDay(morning.getTime())}`, until: morning.getTime() },
  ];
}

/** The rows waiting on the same person as `r` at the same companion, `r` among them: what "Approve all" sends. A
 * sign-in is never approved in bulk. */
export const samePerson = <R extends InboxRow>(rows: R[], r: R): R[] =>
  r.d?.who
    ? rows.filter(
        (x) =>
          !!x.d &&
          x.d.who === r.d?.who &&
          x.d.state === 'waiting' &&
          x.d.kind !== 'login' &&
          x.need.companion?.name === r.need.companion?.name,
      )
    : [];

/** What is worth a look but waits on no one (mentions, comments, done; a setup to finish), newest first. */
export const worthALook = (needs: NeedItem[]) =>
  needs.filter((n) => !priority(n) && !n.decisions?.length).toSorted((a, b) => (b.since ?? 0) - (a.since ?? 0));

/** The inbox's two tabs, as Linear's: Priority is what needs you to act, Other is notifications that can be read. */
export const INBOX_TABS = ['priority', 'other'] as const;
export type InboxTab = (typeof INBOX_TABS)[number];

// the badges of a notice that waits on you: an answer, a review, a merge, a plan, a start, a failure
const PRIORITY_BADGES = new Set<NeedBadge>(['question', 'review', 'plan', 'merge', 'start', 'failed']);

/** The tab a row belongs in: Other holds only notices that can be marked read and say something happened (mention,
 * comment, assigned, done, canceled, invite); a decision, anything with no notice (a setup, a disk, a failure) and a
 * notice that waits on you is Priority. */
export const tabOf = ({ need, d }: InboxRow): InboxTab =>
  d || !need.notice || PRIORITY_BADGES.has(need.badge) ? 'priority' : 'other';

/** Whether a row is unread: a notice is by its own `read`, anything else (a decision, a failure, a disk) stays unread
 * till it is answered or gone. */
export const isUnread = ({ need }: InboxRow) => (need.notice ? !need.notice.read : true);

/** Every row of the inbox: the decisions still waiting (`stateOf`: where the owner has got with each), what waits on
 * you, then what only happened. */
export function inboxRows(needs: NeedItem[], stateOf: (id: string) => DecisionState): InboxRow[] {
  const open = inbox(needs).filter(
    (r) => !r.d || (r.d.state === 'waiting' && !answered(stateOf(r.d.id))) || stateOf(r.d.id) === 'failed',
  );
  return [...open, ...worthALook(needs).map((need): InboxRow => ({ need }))];
}

/** The rows in front of the owner now: those not put off (`snoozed`: row key -> until), and the one a link names. */
export const awake = (rows: InboxRow[], snoozed: Record<string, number>, now: number, linked = '') =>
  rows.filter((r) => (snoozed[rowKey(r)] ?? 0) <= now || rowKey(r) === linked);

/** The inbox's one count: its unread rows per tab. The nav badge and the header read `priority`, the tabs each their own. */
export const unreadCounts = (rows: InboxRow[]): Record<InboxTab, number> => {
  const unread = rows.filter(isUnread);
  return {
    priority: unread.filter((r) => tabOf(r) === 'priority').length,
    other: unread.filter((r) => tabOf(r) === 'other').length,
  };
};

/** The rows an inbox view shows: this tab's, and with `showRead` the read ones too. */
export const inboxView = (rows: InboxRow[], tab: InboxTab, showRead: boolean) =>
  rows.filter((r) => tabOf(r) === tab && (showRead || isUnread(r)));
