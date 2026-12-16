// The T3 desktop's custom frontend: what the host knows of the build it serves (the host API's t3Frontend, the hub's
// "Use in T3 desktop" card) and what the frontend server and the hub share (the postMessage bridge and the origin the
// T3 desktop app loads the frontend under).
import { z } from 'zod';
import { BUILD_STATES } from './embed-rules.ts';

// What a build is made for: the T3 release whose web app it is, and the agentlab release whose overlay it carries.
export const BuildKey = z.object({ t3: z.string(), release: z.string() });
export type BuildKey = z.infer<typeof BuildKey>;

// The host's record of builds (<data>/t3-frontend/state.json): the one `current` points at, the one running, and the last
// failure of a key (not tried again until the key changes or a person asks).
export const BuildState = z.object({
  good: BuildKey.extend({ id: z.string(), at: z.number() }).nullable(),
  building: BuildKey.extend({ since: z.number() }).nullable(),
  failed: BuildKey.extend({ at: z.number(), why: z.string() }).nullable(),
});
export type BuildState = z.infer<typeof BuildState>;

export const NO_BUILDS: BuildState = { good: null, building: null, failed: null };

// The card's facts. state: off (not served by this cluster), none (nothing built yet), building, ready (the build in use is
// the wanted one) or failed (the wanted one failed; an earlier good build, if any, is still served).
export const T3Frontend = z.object({
  state: z.enum(BUILD_STATES),
  url: z.string(), // what the desktop app is given ('' when this cluster's access method cannot serve it)
  note: z.string(), // what a person should know about the address or why there is none ('' nothing)
  fingerprint: z.string(), // what its dialog shows, to compare ('' until the server has made its key)
  wanted: z.string(), // the T3 version it should be built for ('' until an agent reports one)
  t3: z.string(), // the T3 version of the build in use ('' none)
  release: z.string(), // the agentlab release of the build in use
  builtAt: z.number().nullable(), // epoch ms
  since: z.number().nullable(), // while building
  error: z.string(), // why the last build failed ('' none)
});
export type T3Frontend = z.infer<typeof T3Frontend>;

// The hub's API for the fork, read-only: which Docket issue (or companion task) a T3 thread belongs to.
export const T3Thread = z.object({
  docket: z.object({ key: z.string(), title: z.string(), path: z.string() }).optional(),
  task: z.object({ title: z.string(), path: z.string() }).optional(),
});
export type T3Thread = z.infer<typeof T3Thread>;

// What the frontend server answers at /agentlab.json: where the hub is, and which agentlab release serves this build.
export const FrontendConfig = z.object({ hub: z.string(), version: z.string() });
export type FrontendConfig = z.infer<typeof FrontendConfig>;

// The messages between the hub (in an iframe) and the T3 fork around it. Each side checks the other's origin.
export const HubMessage = z.discriminatedUnion('type', [
  z.object({ source: z.literal('agentlab'), type: z.literal('ready') }),
  z.object({ source: z.literal('agentlab'), type: z.literal('shown') }),
  z.object({ source: z.literal('agentlab'), type: z.literal('navigate'), path: z.string() }),
  z.object({ source: z.literal('agentlab'), type: z.literal('title'), title: z.string() }),
  z.object({ source: z.literal('agentlab'), type: z.literal('badge'), count: z.number().int() }),
  z.object({ source: z.literal('agentlab'), type: z.literal('open-url'), url: z.string() }),
  z.object({
    source: z.literal('agentlab'),
    type: z.literal('open-thread'),
    threadId: z.string(),
    environmentId: z.string().optional(),
    t3Url: z.string().optional(),
  }),
]);
export type HubMessage = z.infer<typeof HubMessage>;

export const ParentMessage = z.discriminatedUnion('type', [
  z.object({
    source: z.literal('t3'),
    type: z.literal('theme'),
    scheme: z.enum(['light', 'dark']),
    tokens: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ source: z.literal('t3'), type: z.literal('go'), path: z.string() }),
]);
export type ParentMessage = z.infer<typeof ParentMessage>;
