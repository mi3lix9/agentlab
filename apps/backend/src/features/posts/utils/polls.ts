// Public button polls the companion runs in a channel; state.polls[id].votes: user -> chosen option indexes.
import { randomBytes } from 'node:crypto';
import { plural } from '@agentlab/core/text-rules';
import type { PollRow } from '@agentlab/platform/companion';
import type { OpenPoll } from '@/features/briefs/index.ts';
import { chat, note, send, type Aim, type Outgoing } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP, log } from '@/core/companion-config.ts';
import {
  movePoll,
  buttons,
  save,
  state,
  taskOf,
  type Action,
  type Button,
  type Json,
  type Poll,
  type PollSpec,
  type Post,
  type Task,
} from '@/features/tasks/index.ts';
import { MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { say } from '@agentlab/platform/chat/when';

export const BAR = 10; // characters of the longest bar

export type Row = [line: string, voters: [string, string][], names: string];

// Slack shows a poll as blocks (each option's voters with their pictures); set while Slack runs.
export interface SlackPolls {
  pollBlocks(intro: string, rows: Row[], note: string, buttons: Button[]): Json[];
  updateBlocks(channel: string, ts: string, text: string, blocks: Json[]): Promise<void>;
}

let slackPolls: SlackPolls | null = null;

export function useSlackPolls(polls: SlackPolls | null): void {
  slackPolls = polls;
}

// The poll as preview text.
export function describe(poll: PollSpec | Poll): string {
  return (
    `:bar_chart: **${poll.question}**\n` +
    poll.options.map((o) => `- ${o}`).join('\n') +
    (poll.multiple ? '\n_People can pick as many as they like._' : '') +
    `\n\nCloses ${say(poll.closes, 'date')}; the winner is announced in the channel.`
  );
}

export function counts(poll: Poll): number[] {
  const n = poll.options.map(() => 0);
  for (const chosen of Object.values(poll.votes)) for (const i of chosen) n[i] = (n[i] ?? 0) + 1;
  return n;
}

export function voters(poll: Poll): number {
  return Object.values(poll.votes).filter((chosen) => chosen.length).length;
}

function people(k: number): string {
  return `${k} ${k === 1 ? 'person' : 'people'}`;
}

// Voters for option i, in voting order.
export function who(poll: Poll, i: number): string[] {
  return Object.entries(poll.votes)
    .filter(([, chosen]) => chosen.includes(i))
    .map(([u]) => u);
}

// A voter's name, marked when the owner added the vote.
export function voter(poll: Poll, u: string): string {
  const by = poll.added_by?.[u];
  return chat.name(u) + (by ? ` (added by ${chat.name(by)})` : '');
}

function isOpen(poll: Poll): boolean {
  return poll.state === 'open';
}

// The poll message: [intro, a row per option, the note, the vote buttons while open].
export function parts(poll: Poll): [string, Row[], string, Button[]] {
  const n = counts(poll);
  const top = Math.max(...n) || 1;
  const when = isOpen(poll) ? `closes ${say(poll.closes, 'day')}` : 'closed';
  const intro = (poll.text ? `${poll.text}\n\n` : '') + `:bar_chart: **${poll.question}** · ${when}`;
  const rows: Row[] = poll.options.map((o, i) => {
    const c = n[i] ?? 0;
    const voted = c ? who(poll, i) : [];
    return [
      `**${o}**  \`${'█'.repeat(Math.round((BAR * c) / top)) || '·'}\` ${plural(c, 'vote')}`,
      voted.map((u): [string, string] => [chat.name(u), chat.avatar(u)]),
      voted.map((u) => voter(poll, u)).join(', '),
    ];
  });
  const how = poll.multiple
    ? 'pick as many as you like, press one again to take it back'
    : 'press your choice again to take your vote back';
  const note = `${people(voters(poll))} voted${isOpen(poll) ? ` · ${how}` : ''}`;
  const btns: Button[] = isOpen(poll)
    ? poll.options.map((o, i) => [`poll_vote_${i}`, o, `${poll.id}:${i}`, null] as const)
    : [];
  return [intro, rows, note, btns];
}

function md(poll: Poll): string {
  const [intro, rows] = parts(poll);
  return [intro, ...rows.map(([line, , names]) => line + (names ? `\n_${names}_` : ''))].join('\n\n');
}

// A warning in the thread that asked for a change to a poll, recorded.
function warn(to: Aim, title: string, why: string): Promise<string | null> {
  return send({ source: 'notice', to: 'you', title, text: why, ...to, post: { md: `:warning: ${why}` } });
}

// Post the poll (no ts yet) or bring its message up to date; its ts.
async function show(poll: Poll): Promise<string> {
  const sm = chat.slackTransport(poll.channel) ? slackPolls : null;
  const [intro, rows, note, btns] = parts(poll);
  if (sm) {
    const blocks = sm.pollBlocks(intro, rows, note, btns);
    if (poll.ts) {
      await sm.updateBlocks(poll.channel, poll.ts, poll.question, blocks);
      return poll.ts;
    }
    return chat.must(await startOf(poll, { blocks: [blocks] }), 'the poll');
  }
  if (poll.ts) {
    await chat.update(poll.channel, poll.ts, poll.question, { md: md(poll), note, buttons: btns.length ? btns : null });
    return poll.ts;
  }
  const post = { md: md(poll), note, buttons: btns.length ? btns : null };
  return chat.must(await startOf(poll, { post }), 'the poll');
}

// The poll's first message in its channel, recorded.
function startOf(poll: Poll, how: Pick<Outgoing, 'blocks' | 'post'>): Promise<string | null> {
  const where = `#${chat.channelName(poll.channel) || poll.channel}`;
  return send({
    source: 'post',
    task: poll.task,
    to: where,
    title: `Poll posted in ${where}`,
    text: poll.question,
    channel: poll.channel,
    thread: null,
    audience: 'thread',
    notify: poll.question,
    ...how,
  });
}

// Post the poll in its channel; it comes back with its message ts.
export async function start(post: Post, taskKey: string): Promise<Poll> {
  const spec = post.poll;
  if (!spec || !post.channel) throw new Error('a poll needs its spec and a channel');
  const poll: Poll = {
    id: randomBytes(4).toString('hex'),
    channel: post.channel,
    text: post.text ?? '',
    ...spec,
    votes: {},
    state: 'open',
    task: taskKey,
    ts: '',
  };
  poll.ts = await show(poll);
  state.polls[poll.id] = poll;
  save();
  log.info('poll started', poll.id, poll.channel);
  return poll;
}

export async function vote(poll: Poll, user: string, i: number): Promise<void> {
  if (!isOpen(poll) || i < 0 || i >= poll.options.length) return;
  let picks = poll.votes[user] ?? [];
  if (picks.includes(i)) picks = picks.filter((x) => x !== i);
  else if (poll.multiple)
    picks = [...picks, i]; // keep pick order: switching to single choice keeps the latest
  else picks = [i];
  if (picks.length) poll.votes[user] = picks;
  else delete poll.votes[user];
  save();
  await show(poll);
}

// The open polls, for the brief to tell the agent of (`here`: the thread of channel/threadTs is under it).
export function openFor(channel = '', threadTs = ''): OpenPoll[] {
  return Object.values(state.polls)
    .filter(isOpen)
    .map((p) => ({
      id: p.id,
      question: p.question,
      channel: p.channel,
      multiple: Boolean(p.multiple),
      closes: p.closes,
      here: p.channel === channel && p.ts === threadTs,
    }));
}

// Where the owner reads about a change to the poll: its task's place for them, else their DM.
function ownerNote(poll: Poll, task: Task | null): Promise<Aim> {
  return conversations.aim(task ?? taskOf(poll.task) ?? null, 'owner', { where: poll.channel });
}

function parseTime(value: unknown): number {
  if (typeof value === 'number') return value;
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? 0 : ms;
}

// Apply a poll change from the agent (a ledger poll_change) or the hub (task null): choice mode, closing time, close
// now. '' once applied (or nothing needed changing), else why not.
export async function change(c: Readonly<Record<string, unknown>>, task: Task | null = null): Promise<string> {
  const pid = typeof c['poll'] === 'string' ? c['poll'] : str(c['poll']);
  const poll = state.polls[pid];
  if (!poll) return `there is no poll '${str(c['poll'] ?? 'None')}'`;
  const to = await ownerNote(poll, task);
  if (c['close'] && isOpen(poll)) {
    await close(poll, chat.owner(poll.channel));
    return '';
  }
  if (!isOpen(poll)) {
    await warn(to, 'Poll not changed', 'That poll is already closed.');
    return 'that poll is already closed';
  }
  let closes: number | null = null;
  if (c['closes']) {
    closes = parseTime(c['closes']); // epoch ms from the hub, ISO 8601 from the agent
    if (closes <= Date.now()) {
      await warn(to, 'Poll not changed', 'The new closing time must be in the future.');
      return 'the new closing time must be in the future';
    }
  }
  const done: string[] = [];
  if ('multiple' in c && Boolean(c['multiple']) !== Boolean(poll.multiple)) {
    poll.multiple = Boolean(c['multiple']);
    let trimmed = 0;
    if (!poll.multiple) {
      for (const [u, chosen] of Object.entries(poll.votes)) {
        if (chosen.length > 1) {
          poll.votes[u] = chosen.slice(-1);
          trimmed += 1;
        }
      }
    }
    done.push(
      (poll.multiple ? 'now multiple choice' : 'now single choice') +
        (trimmed ? ` (${people(trimmed)} had several picks; their latest was kept)` : ''),
    );
  }
  if (closes && closes !== poll.closes) {
    poll.closes = closes;
    done.push(`now closes ${say(closes, 'day')}`);
  }
  if ('text' in c) {
    const text = (typeof c['text'] === 'string' ? c['text'] : '').trim().slice(0, MESSAGE_MAX);
    if (text !== poll.text) {
      poll.text = text;
      done.push('new intro');
    }
  }
  const v = c['vote'];
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const [line, ok] = voteFor(poll, v as Json);
    if (!ok) {
      await warn(to, 'Vote not added', line);
      return line;
    }
    done.push(line);
  }
  if (!done.length) {
    await note({ ...to, line: `:bar_chart: "${poll.question}" already is like that; nothing changed.` });
    return '';
  }
  save();
  await show(poll);
  const where = `#${chat.channelName(poll.channel) || poll.channel}`;
  await note({
    ...to,
    line: `:bar_chart: Poll in ${where} updated: ${done.join('; ')}${task ? '' : ' (from the hub)'}`,
  });
  COMP.event('settings', `Poll changed: ${done.join(' and ')}`, { task: poll.task, to: where, detail: poll.question });
  log.info('poll changed', poll.id, done);
  return '';
}

// The owner adds or removes someone's vote -> [line, ok]; the person is looked up by name, never an agent-given id.
function voteFor(poll: Poll, v: Json): [string, boolean] {
  const [uid, problem] = chat.findUser(str(v['for']));
  if (!uid) return [problem, false];
  const name = chat.name(uid);
  if (v['remove']) {
    delete poll.votes[uid];
    if (poll.added_by) delete poll.added_by[uid];
    return [`removed ${name}'s vote`, true];
  }
  const labels = poll.options.map((o, i) => [o.toLowerCase(), i] as const);
  const picks: number[] = [];
  for (const want of Array.isArray(v['options']) ? (v['options'] as unknown[]) : []) {
    const w = String(want).trim().toLowerCase();
    const exact = labels.filter(([label]) => label === w).map(([, i]) => i);
    const hits = exact.length ? exact : labels.filter(([label]) => w && label.includes(w)).map(([, i]) => i);
    if (hits.length !== 1 || hits[0] === undefined)
      return [`"${String(want)}" is not one of the options (${poll.options.join(', ')}).`, false];
    if (!picks.includes(hits[0])) picks.push(hits[0]);
  }
  if (!picks.length || (picks.length > 1 && !poll.multiple)) {
    return [picks.length ? 'Name one option (this poll is single choice).' : 'Name the option to vote for.', false];
  }
  poll.votes[uid] = picks;
  (poll.added_by ??= {})[uid] = chat.owner(poll.channel);
  return [`added ${name}'s vote for ${picks.map((i) => poll.options[i]).join(', ')}`, true];
}

export function result(poll: Poll): string {
  const n = counts(poll);
  const voted = voters(poll);
  const best = Math.max(...n);
  const winners = poll.options.filter((_, i) => n[i] === best);
  if (!voted) return `:ballot_box_with_ballot: **${poll.question}**: no votes came in.`;
  let head: string;
  if (winners.length > 1)
    head = `:handshake: A tie between ${winners.map((w) => `**${w}**`).join(' and ')}, ${best} votes each.`;
  else if (poll.multiple)
    head = `:trophy: **${winners[0] ?? ''}** wins: ${best} of the ${people(voted)} who voted picked it.`;
  else head = `:trophy: **${winners[0] ?? ''}** wins with ${best} of ${plural(voted, 'vote')}.`;
  const rows = poll.options.map((o, i) => [i, o, n[i] ?? 0] as const).sort((a, b) => b[2] - a[2]);
  const table = rows
    .map(
      ([i, o, c]) =>
        `- ${o}: ${c}${
          c
            ? ` (${who(poll, i)
                .map((u) => voter(poll, u))
                .join(', ')})`
            : ''
        }`,
    )
    .join('\n');
  return `${head}\n\n_${poll.question}_\n${table}`;
}

// Remove the buttons and announce the result.
export async function close(poll: Poll, by = ''): Promise<void> {
  if (!isOpen(poll)) return;
  poll.state = movePoll(poll.state, { type: 'close' });
  poll.closed = Date.now();
  save();
  await show(poll);
  const text = result(poll);
  const first = text.split('\n')[0] ?? '';
  const where = `#${chat.channelName(poll.channel) || poll.channel}`;
  await send({
    source: 'post',
    task: poll.task,
    to: where,
    title: `Poll result in ${where}`,
    text,
    channel: poll.channel,
    thread: poll.ts,
    audience: 'thread',
    notify: first.replace(/[*_:]/g, ''),
    post: { md: text, broadcast: true, previews: true },
  });
  const task = taskOf(poll.task);
  const line = `:bar_chart: Poll closed in ${where}${by ? ' by you' : ''}: ${first}`;
  if (task) {
    await note({ ...(await conversations.aim(task, 'owner')), line });
    task.closed = line;
  }
  log.info('poll closed', poll.id);
  save();
}

// The hub's poll card.
export function card(poll: Poll): PollRow {
  const n = counts(poll);
  return {
    id: poll.id,
    task: poll.task,
    open: isOpen(poll),
    closes: poll.closes,
    closed: poll.closed ?? null,
    question: poll.question,
    channel: `#${chat.channelName(poll.channel) || poll.channel}`,
    link: chat.link(poll.channel, poll.ts),
    multiple: Boolean(poll.multiple),
    options: poll.options.map((o, i) => ({
      label: o,
      votes: n[i] ?? 0,
      voters: who(poll, i).map((u) => ({ name: voter(poll, u), avatar: chat.avatar(u) })),
    })),
  };
}

export function summary(poll: Poll): string {
  return `Poll open until ${say(poll.closes, 'day')} · ${people(voters(poll))} voted`;
}

// Close every poll whose time came (the `polls` scheduler).
export async function tick(): Promise<void> {
  const now = Date.now();
  for (const poll of Object.values(state.polls)) if (isOpen(poll) && now >= poll.closes) await close(poll);
}

export async function onVote(a: Action): Promise<void> {
  const at = a.value.lastIndexOf(':');
  const poll = state.polls[a.value.slice(0, at)];
  if (poll) await vote(poll, a.user, Number(a.value.slice(at + 1)));
}

export const onClose = buttons.ownerOnly(async (a: Action) => {
  const poll = state.polls[a.value];
  if (poll && isOpen(poll)) {
    await close(poll, a.user);
    await chat.update(a.channel, a.ts, 'Poll closed', { note: 'Poll closed.' });
  }
});

// The buttons this module answers (main.ts registers them once the transports are in).
export function register(): void {
  chat.onAction(/^poll_vote_\d+$/, onVote);
  chat.onAction('poll_close', onClose);
}
