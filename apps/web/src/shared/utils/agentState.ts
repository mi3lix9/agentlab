import type { NowAgent, RunningChat } from '@agentlab/core/hub';
import type { CaseItem, Task } from '@agentlab/core/hub-companions';
import type { AgentOnline, Tone } from '@agentlab/core/hub-parts';
import { ITEM_PILL, resumesLabel, SIGNIN_LABEL, WAITING } from './companion';
import { capitalize, named, plural, span } from './format';

/** Where an agent's work stands, the one set every screen uses (Home, the agent page, a companion's Work, cards). */
export type AgentState = 'working' | 'you' | 'someone' | 'done' | 'stuck';

export const AGENT_STATES: Record<AgentState, { label: string; tone: Exclude<Tone, ''>; icon: string }> = {
  working: { label: 'Working', tone: 'info', icon: 'bot' },
  you: { label: 'Waiting on you', tone: 'warn', icon: 'alert' },
  someone: { label: 'Waiting on someone', tone: 'idle', icon: 'clock' },
  done: { label: 'Done', tone: 'ok', icon: 'check' },
  stuck: { label: 'Stuck', tone: 'bad', icon: 'x' },
};

/** Whether an agent is there at all (hub/domains.py agent_state), the same word and tone on every screen: green only
 * when its container is up and it answers. */
export const ONLINE: Record<AgentOnline, { label: string; tone: 'ok' | 'warn' | 'bad' }> = {
  online: { label: 'Online', tone: 'ok' },
  starting: { label: 'Starting', tone: 'warn' },
  'not answering': { label: 'Not answering', tone: 'warn' },
  offline: { label: 'Offline', tone: 'bad' },
};

/** What it did last, from its newest ledger item. */
function itemStep(it: CaseItem): string {
  const to = it.label || it.to || 'the thread';
  if (it.kind === 'in') return it.private ? 'Read your message' : `Read the message from ${it.label || 'them'}`;
  if (it.kind === 'final') return 'Answered';
  if (it.kind === 'message')
    return it.state === 'sent' ? `Wrote to ${to}` : `Message to ${to}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
  if (it.kind === 'approval') return `${it.action || 'A change'}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
  if (it.kind === 'review') return 'Reviewed the pull request';
  return `${capitalize(it.kind.replace('_', ' '))}: ${ITEM_PILL[it.state][0].toLowerCase()}`;
}

/** The step a task is on: why it waits, when a pause lifts, or what it did last. */
export function taskStep(t: Task, now: number): string {
  if (t.status === 'waiting') return WAITING[t.waiting]?.label ?? 'Needs you';
  if (t.status === 'paused' || t.phase === 'paused')
    return t.waiting === 'signin' ? capitalize(SIGNIN_LABEL) : `Usage limit, ${resumesLabel(t.resumesAt, now)}`;
  if (t.phase === 'waiting_answer') return 'Asked a question';
  const last = t.items.at(-1);
  return last ? itemStep(last) : '';
}

/** When a task last moved: its newest ledger item, else when it started. */
export const lastMove = (t: Task) => Math.max(t.items.at(-1)?.at ?? 0, t.startedAt);

/** What a working agent is doing, by name: the newest chat and how many more. Empty without names (not your agent). */
export function chatsLine(a: NowAgent): string {
  if (!a.chats.length) return '';
  const asking = a.chats.filter((c) => c.waiting).length;
  // the count leads (it is what a narrow row would cut off), then the newest chat's name
  const [first = ''] = a.chats.map(chatTitle);
  return [plural(a.chats.length, 'chat'), named([first], 18), asking && `${asking} ask${asking === 1 ? 's' : ''} you`]
    .filter(Boolean)
    .join(' · ');
}

/** An agent's state from its live counts, with those counts (each saying it counts chats) as its step. */
export function agentState(a: NowAgent): { state: AgentState; step: string } {
  const busy = a.running + a.background;
  if (a.waiting)
    return {
      state: 'you',
      step: `${plural(a.waiting, 'chat')} asking you${busy ? ` · ${plural(busy, 'chat')} working` : ''}`,
    };
  if (busy) return { state: 'working', step: `${plural(busy, 'chat')} working` };
  const paused = a.limited
    ? `${plural(a.limited, 'chat')} paused for the usage limit · ${resumesLabel(a.resumesAt)}`
    : '';
  // a failed chat that finished a run since is no longer stuck
  if (a.failed > a.recovered) {
    const failed = a.recovered
      ? `${a.failed - a.recovered} failing · ${a.recovered} recovered`
      : `${plural(a.failed, 'chat')} failed in the last 6 h`;
    return { state: 'stuck', step: [failed, paused].filter(Boolean).join(' · ') };
  }
  if (paused) return { state: 'someone', step: paused };
  return { state: 'done', step: a.done ? `${a.done} done in the last 6 h` : 'nothing running' };
}

/** A running chat's name, "Untitled chat" while T3 has none. */
export const chatTitle = (c: RunningChat) => c.title.trim() || 'Untitled chat';

/** How long it has run: "12 min", "3 h 5 min". */
export const chatSince = (c: RunningChat, now: number) => span(Math.max(0, now - c.since));

/** The part of the agent's page its state opens, for its owner: the running chats, the failed ones, or the paused. */
export function stateLink(agent: string, state: AgentState): string | undefined {
  if (state === 'working' || state === 'you') return `/agents/${agent}#running`;
  if (state === 'stuck') return `/agents/${agent}#failed`;
  if (state === 'someone') return `/agents/${agent}#restarts`;
  return undefined;
}

/** Where an agent's card goes: what its paused chats wait on, for its owner, else its page. Only paused chats: a
 * Stuck agent's card keeps going to its page, which says what failed first. */
export function pageOf(a: { name: string; mine?: boolean }, state: AgentState | undefined): string {
  return a.mine && state === 'someone' ? `/agents/${a.name}#restarts` : `/agents/${a.name}`;
}
