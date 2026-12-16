// What the hub's People page shows: the owner's people across their chat apps (the channels service's people list),
// each with the apps they are on and how each was linked, and the suggestions to confirm. Private to the owner: no one
// else, an admin included, is ever given it.
import { z } from 'zod';

// How an app's identity joined its person: by the same phone number, the same email, the same full name, or by the
// owner; '' for one that is alone.
export const IdentityLink = z.enum(['', 'phone', 'email', 'name', 'owner']);

// One identity of a person: who they are on one app.
export const PersonApp = z.object({
  channel: z.string(),
  app: z.string(), // the chat app's id (slack, whatsapp, ...)
  id: z.string(), // their id there
  name: z.string(),
  handle: z.string(), // their @username, '' for none
  phone: z.string(), // as the app gave it, '' for none
  url: z.string(), // opens them in their app, '' when the app gives no way to
  link: IdentityLink,
  lastMs: z.number(), // when they last talked with the owner or the companion there, 0 for never
  gone: z.boolean(), // no longer in that app's list
});
export type PersonApp = z.infer<typeof PersonApp>;

export const PersonRow = z.object({ id: z.string(), name: z.string(), apps: z.array(PersonApp) });
export type PersonRow = z.infer<typeof PersonRow>;

// Two people the matcher thinks are one, for the owner to confirm in one tap or turn down.
export const SUGGESTION_REASONS = ['partial', 'differs', 'sent-on', 'answered-on'] as const;
export const Suggestion = z.object({
  key: z.string(), // the two people's ids, a stable name for the pair
  a: PersonRow,
  b: PersonRow,
  reason: z.enum(SUGGESTION_REASONS),
});
export type Suggestion = z.infer<typeof Suggestion>;

// GET /api/people: the viewer's own people list; an admin gets their own and nothing of anyone else's. `people` are the
// ones that matter to their companions (talked with, allowed, or something the owner decided); `?find=` also looks
// through everyone else the apps list and answers them in `found`.
export const PeoplePage = z.object({
  person: z.string(),
  reachable: z.boolean(), // their channels service answered
  people: z.array(PersonRow),
  found: z.array(PersonRow), // not on the list, but match `find` (empty without one)
  suggestions: z.array(Suggestion),
  ambiguous: z.number(), // names two people of one app share: never linked, told apart by the owner
});
export type PeoplePage = z.infer<typeof PeoplePage>;

// POST /api/people: what the owner does to the list. merge: two people are one (also what confirming a suggestion
// does); dismiss: a suggestion is turned down for good; unlink: one app's identity leaves its person; split: a person
// becomes one per app.
export const PeopleAct = z.discriminatedUnion('do', [
  z.strictObject({ do: z.literal('merge'), a: z.string(), b: z.string() }),
  z.strictObject({ do: z.literal('dismiss'), a: z.string(), b: z.string() }),
  z.strictObject({ do: z.literal('unlink'), channel: z.string(), id: z.string() }),
  z.strictObject({ do: z.literal('split'), person: z.string() }),
]);
export type PeopleAct = z.infer<typeof PeopleAct>;
