// Hub -> web app: the system's pages: services and configs, storage, cleanup, secrets, notifications, display, manage,
// jobs and channels. What the host, the job queues and the channels service answer is passed on in their own shapes
// (host.ts, jobs.ts, channels.ts), with what the hub adds.
import { z } from 'zod';
import { Budget } from './storage.ts';
import { ChannelState, FailReason, WhatsappLink } from './channels.ts';
import { AlertKind, CleanupItem, CleanupRun, HeldUpdate, Image } from './host.ts';
import { Convert, Event, Pool, EpochMs, Stack } from './hub-parts.ts';
import { JobView, QueueView, ScheduleView } from './jobs.ts';
import { T3Frontend } from './t3-frontend.ts';

export const Services = z.object({
  domains: z.array(z.object({ profile: z.string(), stacks: z.array(Stack) })),
  other: z.array(Stack),
});
export type Services = z.infer<typeof Services>;

export const ConfigRow = z.object({
  id: z.string(),
  label: z.string(),
  profile: z.string().nullable(),
  role: z.string().nullable(),
  modified: EpochMs,
  companion: z.string().nullable(),
});
export type ConfigRow = z.infer<typeof ConfigRow>;

export const Configs = z.object({
  domains: z.array(z.object({ profile: z.string(), stacks: z.array(ConfigRow) })),
  other: z.array(ConfigRow),
});
export type Configs = z.infer<typeof Configs>;

export const ConfigFile = z.object({
  id: z.string(),
  label: z.string(),
  role: z.string().nullable(),
  text: z.string(),
  path: z.string(),
  deploys: z.array(Event),
});
export type ConfigFile = z.infer<typeof ConfigFile>;

// --- storage -------------------------------------------------------------------------------------------------------

export const FolderSize = z.object({
  path: z.string(),
  bytes: z.number(),
  hint: z.string().optional(), // what the folder is, for the biggest ones
});
export type FolderSize = z.infer<typeof FolderSize>;

// How the agents' stored bytes add up to the pool's used figure.
export const Reconcile = z.object({
  now: z.number(),
  atScan: z.number(),
  folders: z.number(), // every agent's folders as stored at the scan: after compression, shared data once
  overhead: z.number(), // the disk's own bookkeeping: file tables and checksums
  since: z.number(), // change since the scan (negative after a cleanup)
});
export type Reconcile = z.infer<typeof Reconcile>;

export const ProfileUsage = z.object({
  name: z.string(),
  total: z.number(),
  top: z.array(FolderSize),
  biggest: z.array(FolderSize),
});
export type ProfileUsage = z.infer<typeof ProfileUsage>;

export const DiskScan = z.object({
  at: EpochMs,
  took: z.number(),
  profiles: z.array(ProfileUsage),
  reconcile: Reconcile.nullable().optional(),
});
export type DiskScan = z.infer<typeof DiskScan>;

// A person's disk; no numbers while it is not mounted.
export const PersonDisk = Pool.partial().extend({ email: z.string(), agents: z.array(z.string()) });
export type PersonDisk = z.infer<typeof PersonDisk>;

// A disk image file; one no agent uses is left by its person's last agent's removal. peek: what "Look inside" found.
export const DiskImage = Image.extend({
  peek: z
    .object({ at: EpochMs, fs: z.string(), folders: z.array(z.object({ path: z.string(), bytes: z.number() })) })
    .nullable()
    .optional(),
});
export type DiskImage = z.infer<typeof DiskImage>;

export const StorageMode = z.enum(['shared', 'per-person']);

export const Storage = z.object({
  reported: z.boolean(),
  mode: StorageMode,
  manage: z.boolean(), // may rescan and clean up
  pool: Pool.nullable().optional(),
  people: z.array(PersonDisk),
  converts: z.array(Convert).optional(),
  images: z.array(DiskImage).optional(), // an admin's: every disk image
  events: z.array(Event),
  scan: DiskScan.optional(),
  budget: Budget.optional(), // an admin's: the disk budget, as the watcher last measured it
});
export type Storage = z.infer<typeof Storage>;

// --- cleanup -------------------------------------------------------------------------------------------------------

export { CleanupItem };
// A janitor run with its items counted by outcome.
export const CleanupShown = CleanupRun.extend({ cleaned: z.number(), skipped: z.number(), failed: z.number() });
export type CleanupShown = z.infer<typeof CleanupShown>;

// The Cleanup page (an admin's): the janitor's schedule, the job under way, the preview and the runs kept.
export const Cleanup = z.object({
  reported: z.boolean(), // the host answered
  next: z.number().nullable(), // epoch ms of the next scheduled run
  pattern: z.string().nullable(),
  // since: epoch ms; step: what it is doing now ("Checking demo's processes…"), once it says
  running: z
    .object({
      preview: z.boolean(),
      state: z.enum(['queued', 'running']),
      since: z.number(),
      step: z.string().nullable().optional(),
    })
    .nullable(),
  failed: z.object({ reason: z.string(), at: z.number().nullable() }).nullable(),
  preview: CleanupShown.nullable(),
  runs: z.array(CleanupShown),
});
export type Cleanup = z.infer<typeof Cleanup>;

// --- T3 desktop ----------------------------------------------------------------------------------------------------

// The "Use in T3 desktop" card: the host's facts about the frontend it serves, and whether the viewer may rebuild it.
export const T3Desktop = T3Frontend.extend({ canRebuild: z.boolean() });
export type T3Desktop = z.infer<typeof T3Desktop>;

// --- secrets, notifications, display -------------------------------------------------------------------------------

export const SecretKind = z.enum(['restart', 'copy', 'read', 'unmapped']);
export type SecretKind = z.infer<typeof SecretKind>;

export const Secret = z.object({
  name: z.string(),
  label: z.string(),
  used_by: z.array(z.string()),
  about: z.string(),
  how: z.string(),
  modified: EpochMs,
  versions: z.number(),
  effect: z.string(),
  kinds: z.array(SecretKind),
  group: z.string(), // '' for cluster secrets, else the extra folder's label
});
export type Secret = z.infer<typeof Secret>;

export const Secrets = z.object({ items: z.array(Secret), events: z.array(Event) });
export type Secrets = z.infer<typeof Secrets>;

export const Notifications = z.object({
  configured: z.boolean(), // Bark is set up
  barkUp: z.boolean(),
  barkPublic: z.string(),
  person: z.string(), // whose phone this page sets up: the signed-in person
  agents: z.number(), // their own agents: an agent's pings go to its owner only
  watching: z.number(),
  settings: z.object({
    deviceKey: z.string(),
    minMinutes: z.number(),
    muted: z.boolean(),
    encrypt: z.boolean(),
    encKey: z.string(),
    // since when Bark has had no push token for this iPhone, and what it said; null while pushes go
    reregister: z.object({ at: EpochMs, reason: z.string() }).nullable(),
  }),
  alerts: z.record(AlertKind, z.boolean()).nullable(), // homelab alerts, each kind on or off; null for a non-admin
  recent: z.array(Event),
});
export type Notifications = z.infer<typeof Notifications>;

export const DisplayMode = z.enum(['show', 'present', 'hide']);
export type DisplayMode = z.infer<typeof DisplayMode>;

export const DisplaySettings = z.object({
  presenting: z.boolean(),
  groups: z.array(
    z.object({
      name: z.string(),
      items: z.array(z.object({ key: z.string(), label: z.string(), mode: DisplayMode })),
    }),
  ),
});
export type DisplaySettings = z.infer<typeof DisplaySettings>;

// --- manage --------------------------------------------------------------------------------------------------------

export const ManagedAgent = z.object({
  id: z.string(),
  owner: z.string(),
  memory: z.string(),
  cpus: z.number(),
  customMemory: z.boolean(),
  customCpus: z.boolean(),
  state: z.enum(['up', 'starting', 'down']),
  used: z.number().nullable().optional(), // bytes in its folder, from the last storage scan
  disk: Pool.nullable().optional(), // its person's disk (per-person storage)
});
export type ManagedAgent = z.infer<typeof ManagedAgent>;

// An agentctl job the Manage page started.
export const ManageJob = z.object({
  id: z.string(),
  op: z.string(),
  title: z.string(),
  state: z.enum(['queued', 'running', 'done', 'failed']),
  by: z.string().optional(),
  queued: EpochMs.optional(),
  started: EpochMs.optional(),
  finished: EpochMs.optional(),
  ok: z.boolean().optional(),
  message: z.string().optional(),
});
export type ManageJob = z.infer<typeof ManageJob>;

// The machine's short tailnet name links use ('' when none), and the hub on it and on the full MagicDNS name.
export const Addresses = z.object({
  short: z.string(),
  set: z.boolean(), // set by the admin rather than found
  full: z.string(),
  hub: z.string(),
  hubFull: z.string(),
});
export type Addresses = z.infer<typeof Addresses>;

// With NetBird: which NetBird user each listed person is. A pinned id is the person's identity; without one the NetBird
// user whose email matches is (`agentctl doctor` prints the line that pins it).
export const NetbirdLinks = z.object({
  people: z.array(z.object({ email: z.string(), userId: z.string() })), // userId '' = matched by email
  usersGroup: z.string(),
  adminsGroup: z.string(),
});
export type NetbirdLinks = z.infer<typeof NetbirdLinks>;

export const Manage = z.object({
  agents: z.array(ManagedAgent),
  owners: z.array(z.string()),
  defaults: z.object({ memory: z.string().optional(), cpus: z.number().optional() }),
  storage: z.object({
    mode: StorageMode,
    personSize: z.string(),
    hostReserve: z.string(),
    host: Pool.nullable().optional(),
    pool: Pool.nullable().optional(),
    people: z.array(PersonDisk),
  }),
  jobs: z.array(ManageJob),
  watcher: z.boolean(),
  access: z.object({
    mode: z.string(),
    cloudflare: z.boolean(),
    published: z.boolean(), // agents on their own host ports (a one-person setup)
    fixedOwner: z.string(), // set when every agent here is this person's
  }),
  address: Addresses.optional(), // on a tailnet only
  netbird: NetbirdLinks.optional(), // with NetBird only
});
export type Manage = z.infer<typeof Manage>;

// --- jobs ----------------------------------------------------------------------------------------------------------

export const JobSourceKind = z.enum(['host', 'agent', 'companion', 'hub']);
export type JobSourceKind = z.infer<typeof JobSourceKind>;

const From = z.object({ source: z.string(), sourceLabel: z.string() });

// A job on the Jobs page: where it runs and whether the viewer controls it (else its status only, and no link). Its
// link opens what it is for: a T3 chat as a link into its agent's T3 app.
export const HubJob = JobView.extend({
  link: z.object({ label: z.string(), href: z.string() }).optional(),
  ...From.shape,
  kind: JobSourceKind,
  agent: z.string(),
  owned: z.boolean(),
});
export type HubJob = z.infer<typeof HubJob>;

export const JobSource = z.object({
  key: z.string(),
  label: z.string(),
  kind: JobSourceKind,
  agent: z.string(), // the agent it belongs to ('' for the host's and the hub's)
  owned: z.boolean(),
  reachable: z.boolean(),
});
export type JobSource = z.infer<typeof JobSource>;

export const JobQueue = QueueView.extend(From.shape);
export type JobQueue = z.infer<typeof JobQueue>;
export const JobSchedule = ScheduleView.extend(From.shape);
export type JobSchedule = z.infer<typeof JobSchedule>;

export const JobsPage = z.object({
  sources: z.array(JobSource),
  jobs: z.array(HubJob),
  queues: z.array(JobQueue),
  schedules: z.array(JobSchedule),
  held: z.array(HeldUpdate), // an admin's: updates the dependency job held back
});
export type JobsPage = z.infer<typeof JobsPage>;

// --- channels ------------------------------------------------------------------------------------------------------

// A file a chat app's channel needs (a token), as the registry describes it; `set` on a channel of the person's.
export const ChannelSecret = z.object({
  file: z.string(),
  label: z.string(),
  how: z.string(),
  required: z.boolean(),
  set: z.boolean().optional(),
});
export type ChannelSecret = z.infer<typeof ChannelSecret>;

// A chat app a channel can be on, in the registry's order: a bot holds one companion; the person's own account is
// shared, each companion on it called by its word.
export const ChannelApp = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string(), // SVG path, 24×24, stroked
  about: z.string(),
  pairing: z.enum(['bot', 'device']),
  account: z.enum(['bot', 'self']),
  secrets: z.array(ChannelSecret),
});
export type ChannelApp = z.infer<typeof ChannelApp>;

// A companion attached to a channel: its name there, whether it gets what addresses nobody, its words and access.
export const ChannelAttach = z.object({
  companion: z.string(),
  display: z.string(),
  name: z.string(),
  default: z.boolean(),
  triggers: z.array(z.string()),
  words: z.array(z.string()), // everything that addresses it there (its triggers and @name)
  access: z.array(z.string()),
});
export type ChannelAttach = z.infer<typeof ChannelAttach>;

// One of the viewer's own channels; state null while their channels service does not answer.
export const MyChannel = z.object({
  id: z.string(),
  app: z.string(),
  label: z.string(),
  state: ChannelState.nullable(),
  reason: FailReason.nullable(),
  retries: z.number(),
  detail: z.string(),
  link: WhatsappLink.nullable(), // a WhatsApp channel's linking, while one is asked for
  attach: z.array(ChannelAttach),
  shared: z.boolean(), // on the owner's own account: several companions, each called by its trigger words
  takesMore: z.boolean(), // can take another companion (a bot channel holds one)
  secrets: z.array(ChannelSecret),
});
export type MyChannel = z.infer<typeof MyChannel>;

// Someone else's channel, as an admin sees it: its app and state only.
export const OtherChannel = z.object({
  id: z.string(),
  app: z.string(),
  owner: z.string(),
  state: ChannelState.nullable(),
  reason: FailReason.nullable(),
});
export type OtherChannel = z.infer<typeof OtherChannel>;

// GET /api/channels: the viewer's channels and companions; `others` for an admin.
export const ChannelsPage = z.object({
  person: z.string(),
  reachable: z.boolean(),
  apps: z.array(ChannelApp),
  mine: z.array(MyChannel),
  companions: z.array(z.object({ name: z.string(), display: z.string() })),
  others: z.array(OtherChannel),
});
export type ChannelsPage = z.infer<typeof ChannelsPage>;
