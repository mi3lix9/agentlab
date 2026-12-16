import { expect, test } from 'vitest';
import type { NeedItem } from '@agentlab/core/hub';
import type { Decision } from '@agentlab/core/hub-companions';
import {
  awake,
  inbox,
  inboxRows,
  inboxView,
  isUnread,
  samePerson,
  tabOf,
  unreadCounts,
  worthALook,
} from '@/shared/utils/inbox';

const need = (title: string, over: Partial<NeedItem> = {}): NeedItem => ({
  key: title,
  tone: 'warn',
  icon: 'alert',
  badge: '',
  actor: null,
  ref: '',
  title,
  detail: '',
  since: null,
  actions: [],
  dismiss: null,
  notice: null,
  count: 1,
  to: null,
  who: '',
  companion: null,
  ...over,
});

const decision = (id: string, at: number, who = ''): Decision => ({
  id,
  kind: 'post',
  state: 'waiting',
  at,
  title: id,
  body: '',
  who,
  task: '',
  yes: 'Post it',
  no: "Don't post",
  result: '',
});

test('the inbox puts what keeps a colleague waiting first, then the oldest first', () => {
  const needs = [
    need('disk', { since: 50 }),
    need('scout: 2 requests', { count: 2, decisions: [decision('draft', 40), decision('omar', 300, 'Omar')] }),
    need('chat asking', { since: 10 }),
    need('sara task', { since: 200, who: 'Sara' }),
    need('not set up', { count: 0 }),
  ];
  const titles = inbox(needs).map((r) => r.d?.id ?? r.need.title);
  expect(titles).toEqual(['sara task', 'omar', 'chat asking', 'draft', 'disk']);
});

test('approve all takes what waits on the same person at the same companion, never a sign-in', () => {
  const omar = (id: string, over: Partial<Decision> = {}) => ({ ...decision(id, 1, 'Omar'), ...over });
  const scout = { name: 'scout', display: 'Scout', app: 'slack' as const };
  const rows = inbox([
    need('scout', {
      companion: scout,
      decisions: [omar('a'), omar('b'), omar('login', { kind: 'login' }), decision('sara', 2, 'Sara')],
    }),
    need('helper', { companion: { ...scout, name: 'helper' }, decisions: [omar('elsewhere')] }),
  ]);
  const first = rows.find((r) => r.d?.id === 'a');
  if (!first) throw new Error('no row');
  expect(samePerson(rows, first).map((r) => r.d?.id)).toEqual(['a', 'b']);
  const own = rows.find((r) => r.d?.id === 'sara');
  expect(own && samePerson(rows, { ...own, d: { ...own.d, who: '' } as Decision })).toEqual([]);
});

test('an item stands for its decisions, and only uncounted items without one are worth a look', () => {
  const shownEarly = need('scout: 1 more', { count: 0, decisions: [decision('post', 5, 'Sara')] });
  expect(inbox([shownEarly]).map((r) => r.d?.id)).toEqual(['post']);
  expect(worthALook([shownEarly, need('not set up', { count: 0 })]).map((n) => n.title)).toEqual(['not set up']);
});

test('a failure needs you though it waits on no one; what is worth a look comes newest first', () => {
  const failed = need('job failed', { count: 0, tone: 'bad' });
  const old = need('mentioned', { count: 0, tone: 'info', since: 10 });
  const fresh = need('commented', { count: 0, tone: 'info', since: 20 });
  expect(inbox([failed, old, fresh]).map((r) => r.need.title)).toEqual(['job failed']);
  expect(worthALook([failed, old, fresh]).map((n) => n.title)).toEqual(['commented', 'mentioned']);
});

const notice = (title: string, badge: NeedItem['badge'], read: boolean) => ({
  need: need(title, { badge, count: 0, tone: 'info', notice: { id: 1, read } }),
});

test('Priority is decisions, waiting notices and anything with no notice; Other is notices that only say what happened', () => {
  const badges = ['question', 'review', 'merge', 'plan', 'start', 'failed'] as const;
  for (const b of badges) expect(tabOf(notice(b, b, false))).toBe('priority');
  for (const b of ['mention', 'comment', 'assigned', 'done', 'canceled', 'invite'] as const)
    expect(tabOf(notice(b, b, false))).toBe('other');
  expect(tabOf({ need: need('disk') })).toBe('priority');
  // a setup to finish has no notice to mark read, so it is Priority too
  expect(tabOf({ need: need('not set up', { count: 0, tone: 'info' }) })).toBe('priority');
  expect(tabOf({ need: need('scout'), d: decision('post', 1) })).toBe('priority');
});

test('a notice is unread till read; a decision or failure stays unread till answered or gone', () => {
  expect(isUnread(notice('a', 'mention', false))).toBe(true);
  expect(isUnread(notice('a', 'mention', true))).toBe(false);
  expect(isUnread({ need: need('disk') })).toBe(true);
  expect(isUnread({ need: need('scout'), d: decision('post', 1) })).toBe(true);
});

test('the view shows one tab, unread only unless read is shown', () => {
  const rows = [notice('new', 'mention', false), notice('old', 'comment', true), notice('ask', 'question', true)];
  const titles = (tab: 'priority' | 'other', read: boolean) => inboxView(rows, tab, read).map((r) => r.need.title);
  expect(titles('other', false)).toEqual(['new']);
  expect(titles('other', true)).toEqual(['new', 'old']);
  expect(titles('priority', false)).toEqual([]);
  expect(titles('priority', true)).toEqual(['ask']);
});

test('the inbox has one count: unread rows per tab, not counting what is put off or answered', () => {
  const answered = need('scout', { count: 1, companion: null, decisions: [decision('draft', 1)] });
  const needs = [
    answered,
    need('disk'),
    need('mentioned', { count: 0, tone: 'info', badge: 'mention', notice: { id: 1, read: false } }),
    need('commented', { count: 0, tone: 'info', badge: 'comment', notice: { id: 2, read: true } }),
    need('later', { count: 0, tone: 'info', badge: 'mention', notice: { id: 3, read: false } }),
  ];
  const state = (id: string) => (id === 'draft' ? 'done' : 'waiting');
  const rows = awake(inboxRows(needs, state), { later: 9999 }, 100);
  expect(rows.map((r) => r.need.title)).toEqual(['disk', 'mentioned', 'commented']);
  expect(unreadCounts(rows)).toEqual({ priority: 1, other: 1 });
});
