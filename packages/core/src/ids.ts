// The ids that cross between services, and the one way times cross. Each thing is named by the id its owner gave it,
// never by its display text (an issue's identifier ENG-12, a title, a handle, a bot's name): those are looked up when
// shown. Each id is branded, so one kind can't be passed where another is asked for.
import { CHANNEL_ID, COMPANION_NAME, EMAIL, ID } from './names.ts';
import { z } from 'zod';

const owned = z.string().min(1).max(100); // made by its owning service: a ULID, or an older service's own id

export const IssueId = owned.brand<'IssueId'>(); // Docket's
export type IssueId = z.infer<typeof IssueId>;
export const RunId = owned.brand<'RunId'>(); // Docket's: the agent's run carries the same id
export type RunId = z.infer<typeof RunId>;
export const ThreadId = owned.brand<'ThreadId'>(); // a T3 chat, T3's own
export type ThreadId = z.infer<typeof ThreadId>;
export const AgentId = z.string().regex(ID).brand<'AgentId'>();
export type AgentId = z.infer<typeof AgentId>;
// the cluster-unique companion name; its handle, bot name and container name are its columns, never keys elsewhere
export const CompanionName = z.string().regex(COMPANION_NAME); // unbranded, for the wire shapes
export const CompanionId = CompanionName.brand<'CompanionId'>();
export type CompanionId = z.infer<typeof CompanionId>;
export const ChannelIdText = z.string().regex(CHANNEL_ID); // unbranded, for the wire shapes
export const ChannelId = ChannelIdText.brand<'ChannelId'>();
export type ChannelId = z.infer<typeof ChannelId>;
// a person: their email, lower-cased
export const PersonId = z.string().regex(EMAIL).toLowerCase().brand<'PersonId'>();
export type PersonId = z.infer<typeof PersonId>;

// A moment: integer milliseconds since the epoch. A time kept elsewhere in seconds or as text is converted once, where
// it is read in.
export const Ms = z.number().int().nonnegative();
export type Ms = z.infer<typeof Ms>;
// A length of time in milliseconds.
export const Duration = z.number().int().nonnegative();
export type Duration = z.infer<typeof Duration>;
