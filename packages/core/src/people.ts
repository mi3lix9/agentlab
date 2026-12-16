// The people list of a person's channels service (the channels feature): who is who across their chat apps, matched by
// the service from what each app lists (people-match.ts), and asked by their companions to say whom a name means and on
// which app. The owner's alone: the control key (the hub's, for the owner's own page) lists it and changes it; a
// companion's key resolves a name and reports what it saw in use. Nothing here is ever sent outside the person's own
// services.
import { z } from 'zod';
import { CHAT_APPS } from './chat-apps.ts';
import { PeopleAct, PeoplePage } from './hub-people.ts';
import { ChannelIdText } from './ids.ts';
import { call, Done } from './rpc.ts';

// One identity, as the service addresses it: the app's own id in one channel.
export const Ref = z.strictObject({ channel: ChannelIdText, id: z.string().min(1).max(200) });
export type Ref = z.infer<typeof Ref>;

// An identity and the app it is on.
export const Spot = z.strictObject({ app: z.enum(CHAT_APPS), channel: ChannelIdText, id: z.string() });
export type Spot = z.infer<typeof Spot>;

// How an app was picked for a person: the one the agent named ("on"), the task's own, the one they last talked on with
// the owner or the companion, or the only one they have.
export const VIAS = ['on', 'task', 'last', 'only'] as const;
export type Via = (typeof VIAS)[number];

export const ResolveAsk = z.strictObject({
  name: z.string().min(1).max(200),
  own: ChannelIdText.nullable(), // the task's own channel
  on: z.enum(CHAT_APPS).nullable(), // the app the agent named
  prefer: z.array(Ref).max(200), // the people the task is about (several of one name: the one among them)
});
export type ResolveAsk = z.infer<typeof ResolveAsk>;

// A person a name means, with where they are; `pick` is the identity to write to (null: it can't be told which).
export const Match = z.strictObject({
  person: z.string(),
  name: z.string(),
  apps: z.array(Spot),
  pick: Spot.nullable(),
  via: z.enum(VIAS).nullable(),
});
export type Match = z.infer<typeof Match>;

// Who a name means: none (the people list has no one of that name), one, or several (the owner says which).
export const Resolution = z.strictObject({ matches: z.array(Match) });
export type Resolution = z.infer<typeof Resolution>;

export const SEEN_REASONS = ['sent-on', 'answered-on'] as const;

// The list as the service holds it: the page less what only the hub knows.
export const PeopleView = PeoplePage.omit({ person: true, reachable: true });
export type PeopleView = z.infer<typeof PeopleView>;

export const people = {
  // the control key's: the list of people that matter, and with `find` the others it matches (a GET's input is flat)
  list: call({
    method: 'GET',
    path: '/api/people',
    input: z.object({ find: z.string().max(100).optional() }),
    output: PeopleView,
  }),
  // the control key's: what the owner does to it (merge, dismiss, unlink, split)
  act: call({ method: 'POST', path: '/api/people/act', input: PeopleAct, output: Done }),
  // a companion's key: whom a name means, and where to write to them
  resolve: call({ method: 'POST', path: '/api/people/resolve', input: ResolveAsk, output: Resolution }),
  // a companion's key: two identities were seen to be one person in use (the owner wrote to one by the name of the other;
  // one person answered on both in a task): a suggestion for the owner to confirm
  seen: call({
    method: 'POST',
    path: '/api/people/seen',
    input: z.strictObject({ a: Ref, b: Ref, reason: z.enum(SEEN_REASONS) }),
    output: Done,
  }),
} as const;
