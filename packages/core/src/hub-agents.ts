// Hub -> web app: the agents' pages (GET /api/agents, /api/agents/:id and its accounts, chats and watches). What an
// agent's Accounts app answers is passed on in its own shapes (accounts.ts, watch.ts), with the hub's links added.
import { z } from 'zod';
import { Nudge, Page } from './accounts.ts';
import { CompanionApp, CompanionState } from './hub-companions.ts';
import { AgentOnline, ChatAppId, Convert, Pool, EpochMs, Stack } from './hub-parts.ts';
import { GroupView, WatchView } from './watch.ts';

export const Account = z.object({
  key: z.string(),
  label: z.string(),
  signedIn: z.boolean(),
  active: z.boolean(),
  detail: z.string(),
});
export type Account = z.infer<typeof Account>;

export const Memory = z.object({ usedMB: z.number(), poolMB: z.number() });

export const AgentCard = z.object({
  name: z.string(),
  online: z.boolean(), // it answered: its details are here
  state: AgentOnline.optional(),
  mine: z.boolean().optional(), // the viewer's own (absent while it is offline)
  host: z.boolean().optional(), // the host agent: root on the machine, not a container (admins only)
  onboarded: z.boolean().optional(),
  accounts: z.array(Account).optional(),
  connectors: z
    .array(
      z.object({
        key: z.string(),
        name: z.string(),
        added: z.boolean(),
        signedIn: z.boolean(),
        needsSignin: z.boolean().optional(), // its sign-in was turned down: it asks to be signed in again
      }),
    )
    .optional(),
  // terminal, files, browser: absent when the agent has none (the host agent); browser null while none is open
  links: z
    .object({
      chat: z.string(),
      terminal: z.string().optional(),
      files: z.string().optional(),
      browser: z.string().nullable().optional(),
    })
    .optional(),
  companions: z
    .array(
      z.object({
        name: z.string(),
        display: z.string(),
        app: ChatAppId.optional(),
        apps: z.array(ChatAppId),
        live: z.boolean(),
      }),
    )
    .optional(),
  resources: z
    .object({
      usedMB: z.number(),
      limitMB: z.number().nullable(),
      running: z.array(z.string()),
      waiting: z.array(z.string()),
      paused: z.number(),
    })
    .optional(),
});
export type AgentCard = z.infer<typeof AgentCard>;

export const Agents = z.object({ agents: z.array(AgentCard), memory: Memory.optional() });
export type Agents = z.infer<typeof Agents>;

export const AgentPage = z.object({
  agent: AgentCard,
  up: z.boolean(),
  companions: z.array(
    z.object({
      name: z.string(),
      display: z.string(),
      app: ChatAppId.optional(),
      apps: z.array(CompanionApp),
      state: CompanionState,
      tasks: z.number(),
      working: z.number(),
      waiting: z.number(),
    }),
  ),
  containers: z.array(Stack).optional(),
  disk: Pool.nullable().optional(),
  convert: Convert.nullable().optional(), // its disk's conversion to btrfs, while one is under way
  owner: z.string(),
  mine: z.boolean(), // false when an admin views someone else's
});
export type AgentPage = z.infer<typeof AgentPage>;

// The agent's Accounts page as the hub passes it on: env left out when hidden, and the link to its browser.
export const AccountsPage = Page.extend({
  env: Page.shape.env.optional(),
  browserUrl: z.string().nullable(),
});
export type AccountsPage = z.infer<typeof AccountsPage>;

const ChatLink = z.string(); // opens the chat in the T3 app ('' when unknown)

// A chat a usage limit stopped and the "continue" its agent's resumer sends it.
export const AgentNudge = Nudge.extend({ link: ChatLink });
export type AgentNudge = z.infer<typeof AgentNudge>;

// A chat a usage limit paused, as the agent's card counts it, for its owner alone: who continues it is its restart (an
// open nudge), the companion whose task it is, or nobody ('you').
export const PausedChat = z.object({
  thread: z.string(),
  title: z.string(),
  run: z.string(),
  stopped: EpochMs, // when it hit the limit
  resets_at: EpochMs.nullable(), // null when nothing said
  background: z.boolean(), // started through T3's API, e.g. a companion's review
  by: z.enum(['restart', 'companion', 'you', 'unknown']),
  companion: z.string(), // its companion's name ('' when none)
  nudge: Nudge.nullable(),
  link: ChatLink,
});
export type PausedChat = z.infer<typeof PausedChat>;

// A chat that failed in the last 6 hours, for the agent's owner alone.
export const FailedChat = z.object({
  thread: z.string(),
  title: z.string(),
  at: EpochMs, // when it failed
  reason: z.string(),
  background: z.boolean(),
  since: z.enum(['failed', 'working', 'recovered']),
  link: ChatLink,
});
export type FailedChat = z.infer<typeof FailedChat>;

// The agent's PR watches, each with links to its T3 chat and its check chat.
export const AgentWatch = WatchView.extend({
  link: ChatLink,
  checks: WatchView.shape.checks.extend({ link: ChatLink }),
});
export type AgentWatch = z.infer<typeof AgentWatch>;
export const WatchesPage = z.object({
  watches: z.array(AgentWatch),
  // the one check chat every running watch shares, with its link
  group: GroupView.extend({ link: ChatLink }),
  connectors: z.array(z.string()),
  repoHours: z.record(z.string(), z.number()), // each repository's own watch window, "owner/repo" to hours
  waiting: z.number().int(), // asks that wait on the owner, as Needs you lists them: each need and each fix to merge
});
export type WatchesPage = z.infer<typeof WatchesPage>;
