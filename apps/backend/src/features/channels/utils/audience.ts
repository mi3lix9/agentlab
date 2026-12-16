// Who may read a message, checked where it goes out. Every Outgoing says its audience, and the send layer refuses one that
// does not fit the place it is going to, using what the chat apps say of that place (whose private chat it is, who is in
// the thread), never a flag the sender passes:
//   owner: only the owner (their private chat with the companion, or a thread in it);
//   asker: the person it is for, in their own private chat or a thread they are in (the owner's chat too: the owner reads it);
//   thread: everyone who reads the place it goes to (what the sender wrote is fit for all of them).
import * as chat from './chat.ts';

export type Audience = 'owner' | 'asker' | 'thread';

// Where a message goes and who may read it; `person` is the one an 'asker' message is for.
export type Aim = { channel: string; thread: string | null } & (
  { audience: 'owner' } | { audience: 'asker'; person: string } | { audience: 'thread' }
);

const AUDIENCES: ReadonlySet<string> = new Set(['owner', 'asker', 'thread']);

// The owner's own private chat with the companion (a thread in it is theirs too): the chat app's DM of the owner, or the
// owner's chat with themselves.
export function ownerChat(channel: string): boolean {
  return channel === chat.dmOwner(channel) || chat.contextKind(channel) === 'self';
}

// Why `aim` may not go where it goes, '' when it fits.
export async function refusal(aim: Aim): Promise<string> {
  const { channel, thread } = aim;
  const audience: string | undefined = aim.audience; // a caller outside the types may leave it out
  if (!audience || !AUDIENCES.has(audience)) return 'it does not say who may read it';
  if (audience === 'thread') return '';
  if (ownerChat(channel)) return '';
  if (audience === 'owner') return 'it is for the owner alone and this place is read by others';
  const person = (aim as { person?: string }).person;
  if (!person) return 'it is for someone, and does not say who';
  if (thread && (await chat.wroteIn(channel, thread, person))) return '';
  if ((chat.isGuest(channel) || chat.isDm(channel)) && (await chat.wroteIn(channel, null, person))) return ''; // theirs
  if (chat.dmWith(channel) === person) return '';
  return 'it is for one person and this place is read by others than them and the owner';
}

// A place a message already names (a stored card or thread, the thread an inbound message came in) aimed as it is, for the
// audience it means. It picks no chat of its own: the send layer checks it against the place like any other aim.
export function aimAt<T extends string | null>(
  channel: string,
  thread: T,
  audience: 'owner' | 'thread',
): Aim & { thread: T };
export function aimAt<T extends string | null>(
  channel: string,
  thread: T,
  audience: 'asker',
  person: string,
): Aim & { thread: T };
export function aimAt(channel: string, thread: string | null, audience: Audience, person?: string): Aim {
  if (audience === 'asker') return { channel, thread, audience, person: person ?? '' };
  return { channel, thread, audience };
}
