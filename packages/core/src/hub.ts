// Web app -> hub, and Docket -> hub. The hub serves both: the web app's calls on :8080 behind the edge (who is asking
// comes from the gate's headers, never from the body), Docket's notices on its internal :8081 (docket-notify.ts).
// A POST from the web app answers with a toast (`message`) or a refusal (`error`, HTTP 400/403/404). What the screens'
// GETs answer is here and in hub-agents.ts, hub-companions.ts and hub-system.ts; the web app reads its types from them.
import { z } from 'zod';
import { ActivityFilter, AgentOnline, ChatAppId, Convert, Event, Pool, EpochMs, Stack } from './hub-parts.ts';
import { NeedItem } from './inbox.ts';
import { call } from './rpc.ts';

export { NOTICE_KINDS, notify } from './docket-notify.ts';
export { NeedItem } from './inbox.ts'; // the web app's screens read Needs you's rows here with the pages

export const Toast = z.object({ message: z.string() });
export type Toast = z.infer<typeof Toast>;

// A failed job of an agent's, a companion's or the host's queue, tried again or dismissed.
export const JobAgain = z.object({ queue: z.string(), id: z.string() });

// A browser's push subscription (PushSubscription.toJSON()): https only.
export const PushSubscription = z.object({
  endpoint: z.string().startsWith('https://'),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});

// One chat app a companion can live in, as the web app names and draws it (the public facts of the chat-apps
// registry, chat-apps.ts, in its order).
export const ChatAppInfo = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string(), // SVG path, 24×24 viewBox, stroked
  words: z.object({
    made: z.string(),
    dm: z.string(),
    dmShort: z.string(),
    noPeople: z.string(),
    about: z.string(),
    channelMark: z.string(),
  }),
  markup: z.enum(['slack', 'markdown']),
  pairing: z.enum(['bot', 'device']),
  byNumber: z.boolean(),
  workspace: z.boolean(),
  requestsChannel: z.boolean(),
});
export type ChatAppInfo = z.infer<typeof ChatAppInfo>;

// --- the shell: the menu, Home and the feed ------------------------------------------------------------------------

export const Nav = z.object({
  attention: z.number(),
  agents: z.array(
    z.object({
      name: z.string(),
      up: z.boolean(), // its container runs (state says whether the agent answers)
      state: AgentOnline,
      mine: z.boolean(), // the viewer's own: false when an admin sees someone else's
      host: z.boolean().optional(), // the host agent: root on the machine, not a container (admins only)
      companions: z.array(z.object({ name: z.string(), display: z.string(), live: z.boolean(), waiting: z.number() })),
    }),
  ),
  colors: z.record(z.string(), z.string()).optional(),
  allAgents: z.boolean(),
  channels: z.boolean(), // the Channels page: hidden while presenting
  system: z.array(
    z.object({
      key: z.string(),
      path: z.string(),
      label: z.string(),
      count: z.number().optional(),
      note: z.string().optional(),
    }),
  ),
  display: z.boolean(),
});
export type Nav = z.infer<typeof Nav>;

// A companion's PR reviews at a glance: counts by outcome, and the batch under way.
export const ReviewSummary = z.object({
  name: z.string(),
  display: z.string(),
  profile: z.string(),
  open: z.number(),
  counts: z.record(z.string(), z.number()),
  batch: z
    .object({
      of: z.number(),
      done: z.number(),
      now: z.object({ number: z.number(), title: z.string() }).nullable(),
    })
    .nullable(),
});
export type ReviewSummary = z.infer<typeof ReviewSummary>;

const Memory = z.object({ usedMB: z.number(), poolMB: z.number() });

export const Overview = z.object({
  tiles: z
    .object({
      // the people's agents: the host agent is never counted among them
      agents: z.object({
        online: z.number(),
        total: z.number(),
        link: z.boolean(),
        off: z.array(z.object({ name: z.string(), state: AgentOnline })).optional(),
      }),
      host: z.object({ state: AgentOnline }).optional(), // the host agent, admins only
      companions: z
        .object({
          live: z.number(),
          total: z.number(),
          waiting: z.number(),
          link: z.string(),
          apps: z.array(z.string()).optional(),
          appIds: z.array(ChatAppId).optional(),
        })
        .optional(),
      disk: Pool.nullable().optional(),
      diskLabel: z.string().optional(),
      memory: Memory.optional(),
    })
    .optional(),
  needs: z.array(NeedItem).optional(),
  snoozed: z.record(z.string(), EpochMs).optional(), // inbox rows put off: row key -> until
  activity: z.array(Event).optional(),
  stacks: z.object({ at: EpochMs.optional(), rows: z.array(Stack) }).optional(),
  reviews: z.array(ReviewSummary).optional(),
  converts: z.array(Convert).optional(),
});
export type Overview = z.infer<typeof Overview>;

// A page of the whole feed (GET /api/activity) under one filter, with every filter's count.
export const ActivityPage = z.object({
  events: z.array(Event),
  total: z.number(),
  page: z.number(),
  counts: z.record(ActivityFilter, z.number()),
});
export type ActivityPage = z.infer<typeof ActivityPage>;

// A chat working or waiting on its owner right now; only the agent's owner is sent these.
export const RunningChat = z.object({
  thread: z.string(),
  title: z.string(),
  since: EpochMs,
  waiting: z.boolean(),
  background: z.boolean(),
  link: z.string(), // opens it in the T3 app
});
export type RunningChat = z.infer<typeof RunningChat>;

// How busy an agent is: counts for everyone's view of it, and the running chats' names for its owner alone.
export const NowAgent = z.object({
  name: z.string(),
  chat: z.string(),
  chats: z.array(RunningChat), // newest first
  running: z.number(), // the owner's chats
  background: z.number(), // started through T3's API, e.g. a companion's review
  waiting: z.number(), // asking a question or an approval
  done: z.number(), // finished in the last 6 hours
  failed: z.number(), // failed in the last 6 hours, not counting usage-limit stops
  recovered: z.number(), // of the failed, those that finished a run since
  limited: z.number(), // paused by a usage limit; the resumer continues them once it resets
  resumesAt: EpochMs.nullable(), // the soonest of their resets, when one says
});
export type NowAgent = z.infer<typeof NowAgent>;

export const NowBoard = z.object({ agents: z.array(NowAgent), at: EpochMs.optional() });
export type NowBoard = z.infer<typeof NowBoard>;

// A site search hit besides pages (GET /api/search): a case or task, a person who asked, a pull request.
export const Found = z.object({
  kind: z.enum(['Case', 'Task', 'Person', 'Pull request']),
  label: z.string(),
  hint: z.string(),
  to: z.string(),
});
export type Found = z.infer<typeof Found>;

// One message on /api/events: the screens that changed ('overview', 'companion:<name>', ...), and the web app's build
// when the hub has one.
export const HubEvent = z.object({ changed: z.array(z.string()), build: z.string().optional() });
export type HubEvent = z.infer<typeof HubEvent>;

export const hub = {
  nav: call({ method: 'GET', path: '/api/nav', input: z.object({}), output: Nav }),
  chatApps: call({
    method: 'GET',
    path: '/api/chat-apps',
    input: z.object({}),
    output: z.object({ apps: z.array(ChatAppInfo) }),
  }),
  overview: call({
    method: 'GET',
    path: '/api/overview',
    input: z.object({}),
    output: Overview,
  }),
  // a row of the person's own Needs-you put off until `until` (epoch ms; 0 brings it back)
  snooze: call({
    method: 'POST',
    path: '/api/inbox/snooze',
    input: z.object({ key: z.string(), until: z.number() }),
    output: Toast,
  }),
  subscribe: call({
    method: 'POST',
    path: '/api/push/subscribe',
    input: z.object({ subscription: PushSubscription }),
    output: Toast,
  }),
  unsubscribe: call({
    method: 'POST',
    path: '/api/push/unsubscribe',
    input: z.object({ endpoint: z.string() }),
    output: Toast,
  }),
  // what a display key shows: always, all but while presenting, or never (the keys are the hub's display items)
  displayMode: call({
    method: 'POST',
    path: '/api/display/mode',
    input: z.object({ key: z.string(), value: z.enum(['show', 'present', 'hide']) }),
    output: Toast,
  }),
  presenting: call({
    method: 'POST',
    path: '/api/display/presenting',
    input: z.union([z.object({ on: z.boolean() }), z.object({ toggle: z.literal(true) })]),
    output: Toast,
  }),
  hostJobRetry: call({ method: 'POST', path: '/api/host/jobs/retry', input: JobAgain, output: Toast }),
  hostJobDismiss: call({ method: 'POST', path: '/api/host/jobs/dismiss', input: JobAgain, output: Toast }),
} as const;
