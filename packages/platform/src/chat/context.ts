// What a call is told of the conversation around it: one row per kind of conversation, read by every transport's lead-up
// and by the brief's framing, so the numbers and the sentence about them live in one place.
import { DAY_MS, MINUTE_MS } from '../utils/time.ts';
import type { ConversationKind } from './contract.ts';

// self: the owner's note-to-self chat; dm: the bot's own direct chat with the owner; person: a person's 1:1 chat on the
// owner's own account; group: a group or channel; thread: a reply in a thread; own-reply: a reply to the companion's own
// message; other-reply: a reply to someone else's message.
export type ContextKind = 'self' | 'dm' | 'person' | 'group' | 'thread' | 'own-reply' | 'other-reply';

export interface ContextRow {
  span: number | null; // how far back before the call the lead-up reads, in ms; null: not a time span
  read: number; // how many messages a transport reads at most
  shown: number; // how many of them the brief shows
  mergeLead: boolean; // the owner's untagged messages just before the tag are part of the ask
  framing: string; // what the brief says of the earlier messages
  unseen?: string; // thread only: what it says where the app shows the companion only the messages addressed to it
}

const PAST = 'earlier ones are past conversations, so leave them alone unless the request points to them';

export const CONTEXT: Record<ContextKind, ContextRow> = {
  self: { span: 3 * DAY_MS, read: 20, shown: 60, mergeLead: false, framing: PAST },
  dm: { span: 3 * DAY_MS, read: 20, shown: 60, mergeLead: false, framing: PAST },
  person: {
    span: 3 * DAY_MS,
    read: 20,
    shown: 60,
    mergeLead: false,
    framing: 'earlier ones are the conversation the request continues, so read them to understand what it is about',
  },
  group: { span: 15 * MINUTE_MS, read: 12, shown: 60, mergeLead: true, framing: PAST },
  thread: {
    span: null,
    read: 200,
    shown: 60,
    mergeLead: false,
    framing: 'The whole thread',
    unseen: 'The thread as far as I have seen it (in a group I only see the messages addressed to me)',
  },
  'own-reply': {
    span: null,
    read: 15,
    shown: 60,
    mergeLead: false,
    framing:
      'earlier ones are the thread, then what was said in the chat since its last message there, then the message of' +
      ' its own that the request replies to (marked), so read them to understand what the reply is about',
  },
  'other-reply': {
    span: null,
    read: 100,
    shown: 60,
    mergeLead: false,
    framing: 'the message the request replies to is marked: it is what the request is about',
  },
};

// How far back a new message's lead-up reads in a conversation of this kind, and how many messages at most.
export function lookback(kind: ConversationKind): { span: number; read: number } {
  const { span, read } = CONTEXT[kind];
  return { span: span ?? 0, read };
}

// How many messages a read up to a tag takes (the owner's tag, read with their own token): a thread's replies, else the
// kind's own cap.
export function readCap(kind: ConversationKind, thread: boolean): number {
  return thread ? CONTEXT.thread.read : CONTEXT[kind].read;
}

// Not a lead-up: how many messages after a request are read to see whether the owner answered it.
export const ANSWERED_READ = 30;

// The span in words ("3 days", "15 minutes"); '' for a row with none.
export function spanText(kind: ContextKind): string {
  const { span } = CONTEXT[kind];
  if (span === null) return '';
  return span >= DAY_MS ? `${Math.floor(span / DAY_MS)} days` : `${Math.floor(span / MINUTE_MS)} minutes`;
}
