// Where a brief's conversation is, who is in it and what the agent is told of the messages around the request: the one
// place that words them, from the one context table (platform's chat/context.ts) every transport reads its lead-up by.
import type { ConversationKind, ThreadMessage } from '@agentlab/platform/chat';
import { CONTEXT, spanText, type ContextKind } from '@agentlab/platform/chat/context';
import { agentName } from '@agentlab/platform/chat/limits';
import { chat } from '@/features/channels/index.ts';

// How many of a case's own lines the briefs about it show (the conversation around a message, the check's read, what is kept
// for it, the triage model's earlier messages) and how much of a long case a summary reads.
export const CASE_READS = {
  around: 40,
  check: 20,
  kept: 15,
  triage: 8,
  earlierChars: 400, // how much of each earlier message the triage model reads
  titleFrom: 12,
  summaryChars: 24000,
} as const;

// A conversation as a brief names it: its kind, how the call reads it, its app and the people and group by name.
export interface Conversation {
  channel: string;
  kind: ConversationKind;
  thread: boolean; // the request is in a thread of it, not a new message
  reply: 'own-reply' | 'other-reply' | null; // the request replies to a message
  app: string;
  owner: string; // the owner, by name
  person: string; // a person's 1:1 chat: that person, by name
  group: string; // a group: its name, '' when unknown
  ids: string; // the channel and thread, only for an app whose tools the agent may use to read more
  elsewhere?: Elsewhere; // a conversation the bot cannot post in (the owner's tag in a DM or channel it is not in)
}

// A Slack conversation the bot cannot post in, as the caller found it: whose it is (null: the owner's), and a DM with
// someone, a group DM or a channel by name.
export interface Elsewhere {
  whose: string | null;
  kind: 'dm' | 'group-dm' | 'channel';
  name: string; // the other person of a DM, the channel's name; '' for a group DM
}

// The row of the context table a request reads.
export function contextKind(c: Conversation): ContextKind {
  if (c.thread) return 'thread';
  return c.reply ?? c.kind;
}

// Everything a brief names about the conversation, read from the chat app: names only, never a phone number or an id the
// agent cannot use.
export function conversationOf(
  channel: string,
  threadTs: string,
  opts: { thread: boolean; msgs: readonly ThreadMessage[]; elsewhere?: Elsewhere },
): Conversation {
  const kind = chat.contextKind(channel);
  const quoted = opts.msgs.some((m) => m.quoted);
  const replied = opts.msgs.some((m) => m.replied);
  return {
    channel,
    kind,
    thread: opts.thread,
    reply: quoted ? 'own-reply' : replied ? 'other-reply' : null,
    app: chat.appName(channel),
    owner: chat.nameForAgent(chat.owner(channel)),
    person: kind === 'person' ? chat.nameForAgent(channel) : '',
    group: kind === 'group' ? chat.channelName(channel) : '',
    ids: chat.history(channel) ? ` (${channel}, thread ${threadTs})` : '',
    ...(opts.elsewhere ? { elsewhere: opts.elsewhere } : {}),
  };
}

// A conversation the bot cannot post in, in words (the brief's, and the owner's audit line's).
export function elsewhereWords(e: Elsewhere): string {
  const what = e.kind === 'dm' ? `DM with ${e.name}` : e.kind === 'group-dm' ? 'group DM' : `#${e.name}`;
  return `${e.whose ? `${e.whose}'s` : 'their'} Slack ${what}`;
}

// Where the conversation is, in words: never a phone number, a name wherever there is one.
export function where(c: Conversation): string {
  if (c.elsewhere) return elsewhereWords(c.elsewhere);
  if (c.kind === 'self' || c.kind === 'dm') return 'a DM with you';
  if (c.kind === 'person') return `${c.owner}'s ${c.app} chat with ${c.person || 'a contact with no saved name'}`;
  return `${c.group ? `the "${c.group}" ${c.app} channel` : `a ${c.app} channel`}${c.ids}`;
}

// Who wrote in the lead-up of a person's chat, by name: who "my friend here" is.
export function peopleIn(msgs: readonly ThreadMessage[], owner: string): string[] {
  const names = msgs
    .filter((m) => !m.me && !m.bot && m.user !== owner)
    .map((m) => (m.name ? agentName(m.name) : chat.nameForAgent(m.user)));
  return [...new Set(names)];
}

// The line that tells the agent who the chat is with.
export function people(owner: string, names: readonly string[]): string {
  return names.length ? `\n\nIn this chat with ${owner}: ${names.join(', ')}.` : '';
}

// The lead-in to the messages around a request, by the row of the context table it reads, ending where the lines begin.
export function leadIn(c: Conversation, who: string): string {
  const row = CONTEXT[contextKind(c)];
  const there = where(c);
  if (c.thread) {
    return (
      `\n\n---\n${who} asked in ${there}. ` +
      (chat.history(c.channel)
        ? `${row.framing} (use your ${c.app} tools only if you need more):\n`
        : `${row.unseen ?? row.framing}:\n`)
    );
  }
  const base = CONTEXT[c.kind];
  const span = spanText(c.kind);
  const frame =
    c.reply === 'own-reply'
      ? `the last one is the request; ${row.framing}`
      : `the last one is the request; ${base.framing}${c.reply ? `; ${row.framing}` : ''}`;
  const before = c.reply === 'own-reply' ? '' : ` in the ${span} before it`;
  return `\n\n---\n${who} wrote this in a new message in ${there}. For context, the messages there${before} (${frame}):\n`;
}

// The lead-in of a message that is a task of its own (a topic of its own): nothing before it is its context.
export function ownTaskIn(c: Conversation, who: string): string {
  return (
    `\n\n---\n${who} wrote this in a new message in ${where(c)}. It is a task of its own: earlier messages there are` +
    ' other tasks with their own T3 chats, so leave them alone unless this one points to them.'
  );
}

// A channel named apart from the brief's own conversation (where an open poll runs), by the same words as `where`: the
// channel's id only where the agent's tools can use it.
export function placeOf(channel: string): string {
  const kind = chat.contextKind(channel);
  return where({
    channel,
    kind,
    thread: false,
    reply: null,
    app: chat.appName(channel),
    owner: chat.nameForAgent(chat.owner(channel)),
    person: kind === 'person' ? chat.nameForAgent(channel) : '',
    group: kind === 'group' ? chat.channelName(channel) : '',
    ids: chat.history(channel) ? ` (${channel})` : '',
  });
}
