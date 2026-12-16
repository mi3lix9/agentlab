import type { ChannelState } from '@agentlab/core/channel-rules';
import { ADAPTERS } from '@agentlab/core/chat-apps';
import { CONVERSATION_PHASES, PHASE_LABELS, type ConversationPhase } from '@agentlab/core/conversation-rules';
import { SENT_SOURCES, type SentSource } from '@agentlab/core/sent-rules';
import { prUrl, shortPr } from '@agentlab/core/pull-rules';
import { escapeRegExp } from '@agentlab/core/text-rules';
import type {
  CaseItem,
  ConversationLine,
  ItemState,
  Poll,
  Route,
  RouteBy,
  SentMessage,
  Task,
  TaskKindFilter,
  TaskOutcome,
  TaskPage,
} from '@agentlab/core/hub-companions';
import type { ChatAppId, Tone } from '@agentlab/core/hub-parts';
import { clock, duration, plural, timeOfDay } from './format';
import { SLACK_LINK } from './markdown';

/** A label and its tone, as a Pill shows it. */
type Pill = [string, Exclude<Tone, ''>];

/** Why a chat started in its project (companion/bot/projects.py BY). */
export const ROUTE_BY: Record<RouteBy, string> = {
  repo: "the PR's repository",
  named: 'named in the ask',
  channel: 'the channel',
  thread: 'mentioned in the thread',
  topic: 'by topic',
  default: 'the default project',
  checkout: 'a fresh checkout of the repository',
  earlier: 'chosen before routes were recorded',
};

/** "acme-app/apps/node-api · named in the ask" */
export const routeLine = (r: Route) => `${r.project.replace(/^\/workspace\//, '')} · ${ROUTE_BY[r.by]}`;

/** Where a conversation stands, the one phase model Slack's head, the digest and Needs you say too, as a pill. */
const PHASE_TONE: Record<ConversationPhase, Pill[1]> = {
  asked: 'info',
  drafting: 'info',
  held: 'warn',
  sent: 'ok',
  failed: 'bad',
  stalled: 'warn',
  done: 'ok',
};
export const PHASE_PILL: Record<ConversationPhase, Pill> = Object.fromEntries(
  CONVERSATION_PHASES.map((p) => [p, [PHASE_LABELS[p], PHASE_TONE[p]]]),
) as Record<ConversationPhase, Pill>;

/** What became of an item (companion/bot/ledger.py), as a pill. */
export const ITEM_PILL: Record<ItemState, Pill> = {
  received: ['Received', 'idle'],
  awaiting_owner: ['Needs you', 'warn'],
  approved: ['Approved', 'ok'],
  sent: ['Sent', 'ok'],
  silent: ['Nothing to say', 'idle'],
  applied: ['Applied', 'ok'],
  refused: ['Refused', 'bad'],
  rejected: ['Declined', 'idle'],
  replaced: ['Replaced', 'idle'],
  withdrawn: ['Withdrawn', 'idle'],
  failed: ['Failed', 'bad'],
  dry_run: ['Dry run: not sent', 'idle'],
  lost: ['Lost', 'bad'],
};

/** A case: a conversation someone other than you has with the companion (a colleague, or an errand's requester). */

export const waitingOnYou = (t: Task) => t.items.filter((i) => i.state === 'awaiting_owner');

/** '81/144' -> [81, 144]; '' -> [0, 0]. */
export const fraction = (s: string): [number, number] => {
  const [done = 0, total = 0] = s.split('/').map(Number);
  return [done, total];
};

export type CaseFilter = 'you' | 'open' | 'all';

/** Who saw a message: the thread with them (what they saw), you only (your DM, the case's private thread, an errand's
 * own thread), you and the agent in T3, or another place (a channel, other people). */
export type Audience = 'thread' | 'you' | 't3' | 'elsewhere';

/** How a message item reads: who to whom, and who saw it. */
export interface Line {
  from: string;
  to: string;
  audience: Audience;
}

/** null for items that are decisions or changes rather than messages (approvals, logins, edits, poll changes). An
 * errand runs in a thread in your DM (companion/bot/errands.py): only its first ask is theirs, the rest is yours. */
export function lineOf(it: CaseItem, t: Pick<Task, 'party' | 'items'>, who: string, me: string): Line | null {
  const errand = t.party === 'errand';
  const you = { from: me, to: 'you', audience: 'you' } as const;
  if (it.kind === 'in') {
    const ask = t.items.find((i) => i.kind === 'in' && !i.private);
    if (it.private || (errand && ask?.seq !== it.seq)) return { from: 'You', to: me, audience: 'you' };
    return { from: it.label || who, to: me, audience: 'thread' };
  }
  if (it.kind === 'final') {
    if (it.to === 't3') return { from: me, to: 'you in T3', audience: 't3' };
    return it.to === 'case' || errand ? you : { from: me, to: it.label || who, audience: 'thread' };
  }
  if (it.kind !== 'message') return null;
  if (it.to === 'owner') return you;
  if (it.to === 'thread') return errand ? you : { from: me, to: 'the thread', audience: 'thread' };
  if (it.to === 'colleague' || it.to === 'requester') return { from: me, to: it.label || who, audience: 'thread' };
  return { from: me, to: it.label || it.to || 'nobody named', audience: 'elsewhere' };
}

/** "In the thread with Riley", "Only you", "In T3 · you and the agent", "In #incidents" / "To Ali". */
export function audienceLabel(a: Audience, who: string, to = ''): string {
  if (a === 'thread') return `In the thread with ${who}`;
  if (a === 'you') return 'Only you';
  if (a === 't3') return 'In T3 · you and the agent';
  return to.startsWith('#') ? `In ${to}` : `To ${to}`;
}

// a message that simply went through: shown as a message; any other state (waiting, refused, failed...) is an event
const PLAIN = new Set<ItemState>(['received', 'sent']);

type Shown = Exclude<Audience, 'elsewhere'>;

/** The ledger items shown as messages: those that simply went through to the thread, to you or to T3. */
const asLine = (it: CaseItem, line: Line | null): line is Line & { audience: Shown } =>
  !!line && line.audience !== 'elsewhere' && PLAIN.has(it.state) && !it.side;

/** A case's ledger as conversation lines by who saw them, for what has no saved thread (a case from before it was, an
 * errand, what went to T3): the thread, yours alone, T3's. Events (approvals, refusals, posts elsewhere) stay items. */
export function ledgerLines(t: Task, who: string, me: string, app: ChatAppId) {
  const out: Record<Shown, ConversationLine[]> = { thread: [], you: [], t3: [] };
  for (const it of t.items) {
    const line = lineOf(it, t, who, me);
    if (!asLine(it, line)) continue;
    out[line.audience].push({
      ts: `ledger-${String(it.seq)}`,
      who: line.from,
      kind: line.from === me ? 'companion' : line.from === 'You' ? 'owner' : 'person',
      avatar: '',
      app: it.app ?? app,
      where: '',
      text: it.text ?? '',
      files: it.files ?? it.attachments?.map((a) => a.name) ?? [],
      state: 'said',
      link: '',
      side: line.audience === 'thread' ? 'thread' : 'private',
      at: it.at,
    });
  }
  return out;
}

/** The ledger items ledgerLines leaves out: the events (and side answers, posts elsewhere), shown as event rows. */
export const ledgerEvents = (t: Task, who: string, me: string) =>
  t.items.filter((it) => !asLine(it, lineOf(it, t, who, me)));

/** History's two filters (the hub filters and counts them): what kind of task, and how it went. */
export const TASK_KINDS: { value: TaskKindFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'task', label: 'Tasks' },
  { value: 'review', label: 'Reviews' },
  { value: 'errand', label: 'Errands' },
];
export const TASK_OUTCOMES: { value: TaskOutcome; label: string }[] = [
  { value: 'any', label: 'Any outcome' },
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed' },
  { value: 'working', label: 'Working' },
];

/** Until now while still going (an earlier turn's end doesn't count); '' for old tasks without an end time. */
export function taskAge(t: Task, now = Date.now()): string {
  const going = t.status === 'working' || t.status === 'waiting' || t.status === 'paused';
  if (!t.startedAt || (!t.endedAt && !going)) return '';
  return duration((going ? now : (t.endedAt ?? now)) - t.startedAt);
}

export type SentTo = 'all' | 'person' | 'channel' | 'github';
export const SENT_FILTERS: { value: SentTo; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'person', label: 'To people' },
  { value: 'channel', label: 'In channels' },
  { value: 'github', label: 'On GitHub' },
];

/** What produced a message, as a filter: everything sent to others (the default), one source, or what it told you. */
export type SentFrom = 'all' | SentSource;
const FROM_WORDS: Record<SentSource, [one: string, many: string]> = {
  message: ['Message', 'Messages'],
  post: ['Post', 'Posts'],
  vacation: ['Vacation reply', 'Vacation replies'],
  reminder: ['Reminder', 'Reminders'],
  digest: ['Digest', 'Digests'],
  review: ['Review', 'Reviews'],
  login: ['Login', 'Logins'],
  notice: ['To you', 'To you'],
};

/** A source as a row says it. */
export const sourceWord = (s: SentSource): string => FROM_WORDS[s][0];

/** What the list shows for a source filter: all of them but the notices to you, or just the one. */
export function sentFrom(all: readonly SentMessage[], from: SentFrom): SentMessage[] {
  return all.filter((m) => (from === 'all' ? m.source !== 'notice' : m.source === from));
}

/** The source filter's choices with their counts: everything sent first, then each source that has any, notices last. */
export function fromOptions(all: readonly SentMessage[]): { value: SentFrom; label: string }[] {
  const some = SENT_SOURCES.filter((s) => all.some((m) => m.source === s));
  return [
    { value: 'all', label: `Everything sent · ${sentFrom(all, 'all').length}` },
    ...some.map((s) => ({ value: s, label: `${FROM_WORDS[s][1]} · ${sentFrom(all, s).length}` })),
  ];
}

/** Where a delivery went: a #channel, a pull request (owner/repo#12 or repo#12), or else a person's DM. */
export function sentTo(e: Pick<SentMessage, 'to'>): Exclude<SentTo, 'all'> {
  const to = e.to;
  if (/^[\w.-]+(\/[\w.-]+)?#\d+$/.test(to)) return 'github';
  if (!to || to.startsWith('#')) return 'channel';
  return 'person';
}

export interface Delivery {
  where: Exclude<SentTo, 'all'>;
  to: string;
  link: string;
  what: string;
  note: string;
}

/** A delivery read at a glance: where it went, what it was, and a line about it, without the destination said twice. */
export function delivery(e: Pick<SentMessage, 'to' | 'title' | 'text'>): Delivery {
  const where = sentTo(e);
  const raw = e.to;
  const pr = shortPr(raw, { bare: true });
  const to =
    where === 'github' && pr ? `${pr.repo.split('/').pop()}#${pr.number}` : raw.replace(/ by DM$/, '') || 'a channel';
  const link = pr?.repo.includes('/') ? prUrl(pr) : '';
  const title = raw ? e.title.replace(new RegExp(`\\s+(?:to|in|of|for)\\s+${escapeRegExp(raw)}`), '') : e.title;
  const [what = title, summary = ''] = title.split(/:\s+(.*)/s);
  const detail =
    slackPlain(e.text)
      .split('\n')
      .find((l) => l.trim()) ?? '';
  return { where, to, link, what, note: detail.trim() || summary };
}

const PARTS = new RegExp(`${SLACK_LINK.source}|\\[([^\\]]*)\\]\\((https?:\\/\\/[^)\\s]+)\\)`, 'g');

/** Companion text in pieces: plain strings and {url, label} for [label](url), <url|label> and <url> links (http(s) only). */
export function slackParts(s: string): (string | { url: string; label: string })[] {
  const out: (string | { url: string; label: string })[] = [];
  let at = 0;
  for (const m of s.matchAll(PARTS)) {
    if (m.index > at) out.push(s.slice(at, m.index));
    const url = m[1] ?? m[4] ?? '';
    out.push({ url, label: m[2] || m[3] || url });
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}

/** Slack text with links reduced to their labels, for tooltips. */
export const slackPlain = (s: string) =>
  slackParts(s)
    .map((p) => (typeof p === 'string' ? p : p.label))
    .join('');

/** "Asked by" choices from the hub's counts over every task (you, '', first): anyone, you, then each person. */
export function askers(who: TaskPage['counts']['who']): { value: string; label: string }[] {
  const anyone = who.reduce((n, w) => n + w.count, 0);
  return [
    { value: '*', label: `Anyone · ${anyone}` },
    ...who.map((w) =>
      w.name ? { value: `@${w.name}`, label: `${w.name} · ${w.count}` } : { value: 'me', label: `You · ${w.count}` },
    ),
  ];
}

/** Who and how: an errand is done for someone; a task or review was started by someone (or you), somewhere, maybe
 * after an approval; a review others asked for too names them. */
export function taskWho(t: Task): string {
  const via = t.via ? ` ${t.via}` : '';
  const approved = t.approvedBy ? ` · approved by ${t.approvedBy}` : '';
  if (t.kind === 'errand') return `for ${t.requester || 'you'}${t.via ? ` · ${t.via}` : ''}${approved}`;
  const by = t.startedBy || (t.via === undefined || t.via === '' ? t.requester : '') || 'you';
  const also = t.requester && t.requester !== by ? ` · for ${t.requester}` : '';
  return `started by ${by}${via}${approved}${also}`;
}

export const WAITING: Record<string, { label: string; icon: string }> = {
  approval: { label: 'Approve a change', icon: 'alert' },
  send: { label: 'Send the reply', icon: 'send' },
  post: { label: 'Check a post', icon: 'send' },
  login: { label: 'Send a login', icon: 'key' },
  answer: { label: 'Answer a question', icon: 'chat' },
};

/** "resumes 1:50 AM" (with the day when it's further off) for work paused by a usage limit. */
export function resumesLabel(at: number | null | undefined, now = Date.now()): string {
  if (!at) return 'resumes when the limit resets';
  return `resumes ${Math.abs(at - now) > 86_400_000 ? clock(at) : timeOfDay(at)}`;
}

/** A task or review paused because the agent's model sign-in expired: short, so a phone's row still shows it. */
export const SIGNIN_LABEL = 'sign in again';

/** When a paused task goes on: once you sign in again, or when the usage limit resets. */
export function pausedLabel(t: Pick<Task, 'waiting' | 'resumesAt'>, now = Date.now()): string {
  return t.waiting === 'signin' ? SIGNIN_LABEL : resumesLabel(t.resumesAt, now);
}

/** The chat app a companion lives in, as the hub names and draws it (core's registry, chat-apps.ts). */
export interface ChatApp {
  id: ChatAppId;
  name: string;
  /** Its Icon name (its id: Icon draws it from `path`). */
  icon: string;
  /** Its SVG path. */
  path: string;
  /** What the person creates for it: Slack's app (manifest and tokens), Telegram's bot (@BotFather). */
  made: string;
  /** Where its owner talks to it one to one. */
  dm: string;
  dmShort: string;
  /** The people picker before the bot has listed anyone (Telegram only knows who has written to it). */
  noPeople: string;
  /** What the companion is there, on the agent page and the companion's Channels. */
  about: string;
  /** How text read from it is written: Slack's own mrkdwn, or Markdown. */
  markup: 'slack' | 'markdown';
  /** What goes before a channel's name ('#' on Slack; Telegram groups have none). */
  channelMark: string;
  /** How the owner pairs with it once it runs: open the bot and press Start, or link it to their phone as a device. */
  pairing: 'bot' | 'device';
  byNumber: boolean;
  workspace: boolean;
  requestsChannel: boolean;
}

/** Every chat app a companion can live in, in the registry's order: its public facts, without id rules or secrets. */
export const CHAT_APPS: Readonly<Record<ChatAppId, ChatApp>> = Object.fromEntries(
  ADAPTERS.map(({ id, name, icon, words, markup, pairing, byNumber, workspace, requestsChannel }) => [
    id,
    { id, name, ...words, icon: id, path: icon, markup, pairing, byNumber, workspace, requestsChannel },
  ]),
);

/** Is a conversation line written in Slack's own markup? Lines saved before they said: their app's. */
export const inSlackMarkup = (l: ConversationLine) => (l.markup ?? chatApp(l.app).markup) === 'slack';

/** Does this app write in Slack's own markup? */
export const writesSlack = (app?: string) => chatApp(app).markup === 'slack';

const FIRST = Object.values(CHAT_APPS)[0];
if (!FIRST) throw new Error('the chat-app registry lists no chat app');

/** Its app, else the first (older hubs sent none). */
export const chatApp = (app?: string): ChatApp => (app ? CHAT_APPS[app] : undefined) ?? FIRST;

/** Where a channel stands (the hub derives it), as a pill. */
export const CHANNEL_STATE: Record<ChannelState, Pill> = {
  unconfigured: ['To set up', 'warn'],
  pairing: ['Needs you', 'warn'],
  connecting: ['Connecting…', 'info'],
  live: ['Live', 'ok'],
  offline: ['Offline', 'bad'],
  failed: ['Offline', 'bad'],
  removing: ['Offline', 'bad'],
  removed: ['Offline', 'bad'],
  paused: ['Paused', 'idle'],
};

const STATE_PILL: Record<string, [string, 'ok' | 'warn' | 'bad']> = {
  live: ['Live', 'ok'],
  offline: ['Offline', 'bad'],
  unconfigured: ['Not set up', 'warn'],
};

/** `down`: the app (or apps) it can't reach, named in "… disconnected". */
export function statePill(state: string, down = 'Its chat app'): [string, 'ok' | 'warn' | 'bad'] {
  if (state === 'disconnected') return [`${down} disconnected`, 'warn'];
  return STATE_PILL[state] ?? ['Unknown', 'bad'];
}

const voterCount = (p: Poll) => new Set(p.options.flatMap((o) => o.voters.map((v) => v.name))).size;

/** "Leading: A, B · 2 votes each · 3 people voted · closes Thu 2:00 PM" (or the winner once closed). */
export function pollSummary(p: Poll): string {
  const people = voterCount(p);
  const when = p.open ? `closes ${clock(p.closes)}` : `closed ${clock(p.closed ?? p.closes)}`;
  if (!people) return `No votes yet · ${when}`;
  const best = Math.max(...p.options.map((o) => o.votes));
  const top = p.options.filter((o) => o.votes === best).map((o) => o.label);
  const lead =
    top.length === 1
      ? `${p.open ? 'Leading' : 'Winner'}: ${top[0]} · ${plural(best, 'vote')}`
      : `${p.open ? 'Leading' : 'Tie'}: ${top.join(', ')} · ${plural(best, 'vote')} each`;
  return `${lead} · ${plural(people, 'person', 'people')} voted · ${when}`;
}
