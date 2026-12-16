// Where what the owner reads about a conversation goes, decided here for every kind and nowhere else: a test pins each
// row, so a new kind or a changed rule shows up as a changed row. Every part that writes to the owner (a notice, an
// errand's card, a warning, a guest's move to a private chat) asks `placement` and goes where it says.
import type { Kind } from './kinds.ts';

// copy: the owner's case, a copy of the thread and a private thread beside it (what the owner reads goes to the private
// one); private: a thread of the owner's own in their DM (opened for a group's conversation, the case's own for an
// errand); source: the thread the conversation is in (a review's pull request thread, a task's own, a quiet chat's once it
// has opened); dm: one message in the owner's DM, no thread; asker: a thread in the asker's own private chat (a guest's
// mention moved there at the agent's word); nothing: nothing opens until something has to reach them.
export type Placement = 'copy' | 'private' | 'source' | 'dm' | 'asker' | 'nothing';

export interface PlaceFacts {
  kind: Kind;
  group: boolean; // the conversation is in a group, not in a private chat
  guest: boolean; // the conversation started with a guest's mention (someone the companion does not work for)
  opened: boolean; // the owner already has a thread for it (a case, a team look's head)
  toOwner: boolean; // what is placed is for the owner alone
  byOwner: boolean; // the owner asked for it
}

const ROWS: Readonly<Record<Kind, (f: PlaceFacts) => Placement>> = {
  // a guest's mention may move to the guest's private chat (even once its approval opened a case); not opened and in a
  // private chat: the thread is the colleague's, so the owner reads in their own DM
  case: (f) => (f.guest && !f.toOwner ? 'asker' : f.opened ? 'copy' : f.group ? 'private' : 'dm'),
  // a guest's errand (an approval asked in their mention) still moves to the guest's private chat at the agent's word
  errand: (f) => (f.guest && !f.toOwner ? 'asker' : 'private'),
  reply: () => 'private',
  team_look: (f) => (f.opened ? 'source' : 'nothing'),
  digest: (f) => (f.opened ? 'source' : 'nothing'),
  review: (f) => (f.byOwner ? (f.group && f.toOwner ? 'private' : 'dm') : f.group && !f.opened ? 'private' : 'source'),
  draft: () => 'private',
  request: () => 'dm',
  notice: () => 'dm',
  task: (f) => (f.group && f.toOwner ? 'private' : f.guest && !f.toOwner ? 'asker' : 'source'),
};

export function placement(f: PlaceFacts): Placement {
  return ROWS[f.kind](f);
}
