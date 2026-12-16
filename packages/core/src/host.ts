// The hub -> host API: a Fastify server of the host's on a unix socket only the hub's group may open
// (<data>/hub/host.sock). Every input is checked here; no call takes a command line or a path. Long work comes back as a
// job of the host queue (its state from `jobs` in jobs.ts, served on the same socket).
import { CHAT_APPS } from './chat-apps.ts';
import { LABEL } from './name-rules.ts';
import { COMPANION_NAME, EMAIL, ID } from './names.ts';
import { Budget } from './storage.ts';
import { z } from 'zod';
import { ChannelId, Triggers } from './channels.ts';
import { call, Done } from './rpc.ts';
import { SIZE_PATTERN } from './size-rules.ts';
import { T3Frontend } from './t3-frontend.ts';

// Values that end up on agentctl's command line: each fully matched, so none can be read as an option.
export const RESERVE = new RegExp(`^(\\d{1,2}%|${SIZE_PATTERN})$`, 'i');
export const CPUS = /^\d{1,3}(\.\d{1,2})?$/;
export const DISK = /^[a-z0-9][a-z0-9-]{0,99}$/; // a storage disk: 'pool' or an owner's slug
export const STACK = /^agentlab-[a-z0-9-]+$/;
const CHAT_APP = z.enum(CHAT_APPS);

const lower = (re: RegExp, why: string) =>
  z
    .string()
    .trim()
    .transform((s) => s.toLowerCase())
    .refine((s) => re.test(s), why);
const Memory = lower(new RegExp(`^(default|auto|${SIZE_PATTERN})$`), 'memory is a size such as 8g, default or auto');
const Cpus = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim().toLowerCase())
  .refine((v) => v === 'default' || (CPUS.test(v) && Number(v) > 0), 'cpus is a number such as 2, or default');
const AgentId = z.string().regex(ID, 'agent names are lowercase letters, digits and dashes');
const Disk = z.string().regex(DISK, 'no such disk');
const Companion = z.string().regex(COMPANION_NAME, 'no such companion');
// a channel's label or an attachment's name: words, never starting like an option
export const Words = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} '’._&()-]{0,59}$/u, 'a name of letters, digits and spaces');
// a channel's label: the person's name for it, such as "Family WhatsApp"
export const ChannelLabel = Words.max(40, 'a channel name of 40 characters at most');
export const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9@._:/+-]{0,120}$/; // a chat app's person id, maybe channel-qualified

// What the admin's Manage screens ask for: each becomes one agentctl command, run by a `manage` job.
export const Manage = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('agent.add'),
    id: AgentId,
    email: lower(EMAIL, 'not an email address'),
    memory: Memory.optional(),
    cpus: Cpus.optional(),
  }),
  z
    .object({ op: z.literal('agent.set'), id: AgentId, memory: Memory.optional(), cpus: Cpus.optional() })
    .refine((m) => m.memory !== undefined || m.cpus !== undefined, 'nothing to change'),
  z.object({ op: z.literal('agent.remove'), id: AgentId, deleteData: z.boolean() }),
  z
    .object({
      op: z.literal('storage.set'),
      personSize: lower(
        new RegExp(`^(auto|${SIZE_PATTERN})$`),
        'the disk size is auto or a size such as 80g',
      ).optional(),
      hostReserve: lower(RESERVE, 'the host reserve is a share such as 15% or a size such as 64g').optional(),
    })
    .refine((m) => m.personSize !== undefined || m.hostReserve !== undefined, 'nothing to change'),
  z.object({
    op: z.literal('address.set'),
    shortHost: lower(LABEL, 'the short name is one name with no dots, or auto'), // 'auto' finds it again
  }),
  z.object({ op: z.enum(['disk.peek', 'disk.remove', 'disk.archive']), disk: Disk }),
  z.object({ op: z.literal('stack.deploy'), stack: z.string().regex(STACK, 'no such stack') }),
  z.object({ op: z.literal('companion.remove'), companion: Companion }),
  // a person's channels (the hub sends the person's own email as the owner)
  z.object({
    op: z.literal('channel.add'),
    id: ChannelId,
    app: CHAT_APP,
    owner: lower(EMAIL, 'not an email address'),
    label: ChannelLabel,
  }),
  z.object({ op: z.literal('channel.remove'), id: ChannelId }),
  z.object({
    op: z.literal('channel.attach'),
    id: ChannelId,
    companion: Companion,
    name: Words,
    default: z.boolean(),
    triggers: Triggers,
    access: z.array(z.string().regex(PERSON_ID, 'not a person on a chat app')).max(200),
  }),
  z.object({ op: z.literal('channel.detach'), id: ChannelId, companion: Companion }),
  // a bot channel's one companion swapped for another of the person's
  z.object({ op: z.literal('channel.move'), id: ChannelId, companion: Companion }),
  z.object({ op: z.literal('channel.rename'), id: ChannelId, label: ChannelLabel }),
]);
export type Manage = z.output<typeof Manage>;

export const JobRef = z.object({ queue: z.string(), id: z.string() });

export const Container = z.object({
  name: z.string(),
  service: z.string(),
  stack: z.string(), // '' = not one of ours; 'coolify' = Coolify's own
  state: z.string().nullable(), // Docker's: running, exited, ...
  status: z.string().nullable(),
  image: z.string().nullable(),
  created: z.string().nullable(),
});
export type Container = z.infer<typeof Container>;

export const Containers = z.object({
  at: z.number(), // epoch ms
  items: z.array(Container),
  stacks: z.array(z.object({ id: z.string(), uuid: z.string() })),
});
export type Containers = z.infer<typeof Containers>;

export const Use = z.object({
  size: z.number(),
  used: z.number(),
  avail: z.number(),
  fs: z.string().optional(), // as mounted: btrfs, ext4, ...
  converted: z.number().optional(), // when its conversion to btrfs finished (epoch ms)
});
export type Use = z.infer<typeof Use>;

export const Row = z.object({ agent: z.string(), path: z.string(), bytes: z.number() }); // path '' = the agent's total
export const Scan = z.object({
  at: z.number(), // epoch ms
  took: z.number(), // ms

  items: z.array(Row),
  units: z.record(z.string(), z.number()),
  stored: z.boolean().optional(), // bytes as stored (btrfs: after compression, shared extents once)
});

// A disk's conversion to btrfs under way: agentctl's state file plus whose disk it is.
export const Convert = z.looseObject({
  state: z.string(),
  at: z.number().optional(), // epoch ms
  why: z.string().optional(),
  agents: z.array(z.string()),
  owners: z.array(z.string()),
  running: z.boolean(),
});

export const Image = z.object({
  person: z.string(),
  real: z.number(), // bytes on the host's disk (sparse)
  size: z.number(),
  changed: z.number(), // epoch ms
  used: z.boolean(),
});

// What the watcher saw of the disks, in epoch ms. usage.json keeps epoch seconds (agentctl reads its budget and scan),
// and the storage feature converts at its read and write edge.
export const Usage = z.object({
  at: z.number(), // epoch ms
  disks: z.record(z.string(), Use.nullable()),
  people: z.record(z.string(), Use.nullable()),
  units: z.record(z.string(), Use.nullable()),
  pool: Use.nullable(),
  converts: z.record(z.string(), Convert),
  images: z.array(Image),
  scan: Scan.optional(),
  budget: Budget.optional(), // agentlab's whole disk budget, measured by the watcher
});
export type Usage = z.infer<typeof Usage>;

export const Event = z.object({
  at: z.number(), // epoch ms
  kind: z.string(),
  title: z.string(),
  detail: z.string(),
  ok: z.boolean(),
});
export type Event = z.infer<typeof Event>;

// What the watcher alerts admins about: memory pressure, a container autoheal restarted, a service down, the
// out-of-band watchdog having restarted the host, the disk budget or an agent's disk filling up.
export const ALERT_KINDS = ['memory', 'autoheal', 'services', 'watchdog', 'storage'] as const;
export const AlertKind = z.enum(ALERT_KINDS);
export type AlertKind = z.infer<typeof AlertKind>;

// One push-worthy moment of an incident: it started ('alert') or cleared ('recovered').
export const AlertNotice = z.object({
  id: z.string(),
  at: z.number(), // epoch ms
  kind: AlertKind,
  // the incident's subject: 'memory', 'memory:<container>', 'autoheal:<container>', 'services:<container>', 'watchdog',
  // 'storage:budget' or 'storage:<disk>' (with ':block' once it reaches 95%)
  key: z.string(),
  phase: z.enum(['alert', 'recovered']),
  title: z.string(),
  body: z.string(),
  quiet: z.boolean().optional(), // worth knowing, not urgent: pushed without breaking through Focus
});
export type AlertNotice = z.infer<typeof AlertNotice>;

// An update held back: one the dependency job's checks failed, or one rolled back after it broke a service.
export const HeldUpdate = z.object({
  name: z.string(), // kind:name: npm:zod, bun:bun, image:filebrowser, build:node
  version: z.string(),
  check: z.string(),
  at: z.number(), // epoch ms
  rolledBack: z.boolean(),
  error: z.string().optional(), // its first error, in a sentence
  log: z.string().optional(), // the check's last lines
  retryAt: z.number().nullable().optional(), // epoch ms: the dependency job's next run, which tries it again
});
export type HeldUpdate = z.infer<typeof HeldUpdate>;

// The dependency job's last run (its status.json), for the one card it gets: what it took, and the test failures that
// were not an upgrade's (a flaky test, or one red on this machine without the upgrade too), each a bug to fix.
export const DepsRun = z.object({
  at: z.number(), // epoch ms
  state: z.string(), // done, failed
  upgraded: z.array(z.object({ name: z.string(), to: z.string() })),
  flakes: z.array(z.object({ job: z.string(), kind: z.enum(['flaky', 'base']) })),
  error: z.string().optional(),
});
export type DepsRun = z.infer<typeof DepsRun>;

// Failed checks named briefly: the tests of one folder together ("tests (tests/agentctl/{agents, app})"), any other
// check as it is.
function jobsWords(jobs: readonly string[]): string {
  const folders = new Map<string, string[]>();
  const others: string[] = [];
  for (const job of jobs) {
    const [, folder, name] = /^tests \((.+)\/([^/]+)\)$/.exec(job) ?? [];
    if (!folder || !name) others.push(job);
    else folders.set(folder, [...(folders.get(folder) ?? []), name]);
  }
  const grouped = [...folders].map(([folder, names]) =>
    names.length === 1 ? `tests (${folder}/${names[0]})` : `tests (${folder}/{${names.join(', ')}})`,
  );
  return [...others, ...grouped].join('; ');
}

// What the failures a run found were, one sentence per cause so many checks with one cause say it once.
export function flakeWords(flakes: readonly DepsRun['flakes'][number][]): string[] {
  const causes = [
    { kind: 'base', one: 'fails', many: 'fail', said: 'on this machine without the upgrade too' },
    { kind: 'flaky', one: 'failed once', many: 'failed once', said: 'and passed when run again' },
  ] as const;
  return causes.flatMap(({ kind, one, many, said }) => {
    const jobs = flakes.filter((f) => f.kind === kind).map((f) => f.job);
    if (jobs.length <= 1) return jobs.map((job) => `${job} ${one} ${said}`);
    return [`${jobs.length} checks ${many} ${said}: ${jobsWords(jobs)}`];
  });
}

export const SCHEDULES = ['janitor', 'backup', 'update', 'deps-upgrade'] as const;
export const Schedule = z.object({
  name: z.enum(SCHEDULES),
  pattern: z.string(), // cron, in the cluster's time zone
  next: z.number().nullable(), // epoch ms
});

// What one cleanup found: each thing it cleaned (in a dry run: would clean), left alone or failed to clean, and why.
export const CLEANUP_KINDS = [
  'container',
  'network',
  'volume',
  'process',
  'zombie',
  'worktree',
  'docker',
  'files',
  'temp',
] as const;
export type CleanupKind = (typeof CLEANUP_KINDS)[number];
export const CleanupItem = z.object({
  kind: z.enum(CLEANUP_KINDS),
  agent: z.string(), // '' = the host's own
  name: z.string(), // never a command line or a chat's words: a container's name, a program, a worktree
  outcome: z.enum(['cleaned', 'skipped', 'failed']),
  why: z.string(),
  bytes: z.number(), // space it gave back; 0 when not known
});
export type CleanupItem = z.infer<typeof CleanupItem>;

export const CleanupRun = z.object({
  at: z.number(), // epoch ms, when it started
  took: z.number(), // ms
  dry: z.boolean(),
  why: z.string(),
  freed: z.number(), // bytes the agents' disks gained
  items: z.array(CleanupItem),
});
export type CleanupRun = z.infer<typeof CleanupRun>;

// The janitor's record (cleanup.json in the watcher's folder): real runs newest first, and the last dry run.
export const CleanupLog = z.object({ runs: z.array(CleanupRun), preview: CleanupRun.nullable() });
export type CleanupLog = z.infer<typeof CleanupLog>;

export const host = {
  // the watcher's last look; a hub that can't call this shows "the host watcher is not running"
  health: call({
    method: 'GET',
    path: '/api/host/health',
    input: z.object({}),
    output: z.object({ ok: z.literal(true), checkedAt: z.number().nullable() }),
  }),
  containers: call({ method: 'GET', path: '/api/host/containers', input: z.object({}), output: Containers }),
  usage: call({ method: 'GET', path: '/api/host/usage', input: z.object({}), output: Usage }),
  held: call({
    method: 'GET',
    path: '/api/host/held',
    input: z.object({}),
    output: z.object({ held: z.array(HeldUpdate), run: DepsRun.nullable().optional() }),
  }),
  // newest first; kinds: comma-separated
  events: call({
    method: 'GET',
    path: '/api/host/events',
    input: z.object({ kinds: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }),
    output: z.object({ events: z.array(Event) }),
  }),
  // a line on the activity log from another program (agentctl's conversions): the host is the log's only writer
  event: call({
    method: 'POST',
    path: '/api/host/event',
    input: z.object({
      kind: z.string().min(1).max(40),
      title: z.string().min(1).max(300),
      detail: z.string().max(1000).optional(),
      ok: z.boolean().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  }),
  // the watcher's recent alert notices, oldest first
  alerts: call({
    method: 'GET',
    path: '/api/host/alerts',
    input: z.object({}),
    output: z.object({ notices: z.array(AlertNotice) }),
  }),
  // a container of a known stack, restarted now (not Coolify's own)
  restart: call({
    method: 'POST',
    path: '/api/host/restart',
    input: z.object({ container: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), message: z.string() }),
  }),
  // the last lines of a known stack's container
  logs: call({
    method: 'POST',
    path: '/api/host/logs',
    input: z.object({ container: z.string().min(1) }),
    output: z.object({ text: z.string(), at: z.number() }), // at: epoch ms
  }),
  manage: call({
    method: 'POST',
    path: '/api/host/manage',
    input: z.object({ by: z.string(), job: Manage }),
    output: JobRef,
  }),
  // a disk's conversion to btrfs started again (the copy so far is kept)
  convert: call({
    method: 'POST',
    path: '/api/host/convert',
    input: z.object({ by: z.string(), disk: Disk }),
    output: JobRef,
  }),
  rescan: call({ method: 'POST', path: '/api/host/rescan', input: z.object({}), output: Done }),
  // what `agentctl disk peek` found inside an unused disk, once asked
  peek: call({
    method: 'GET',
    path: '/api/host/peek',
    input: z.object({ disk: Disk }),
    output: z.object({ peek: z.record(z.string(), z.unknown()).nullable() }),
  }),
  jobLog: call({
    method: 'GET',
    path: '/api/host/jobs/log',
    input: z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }),
    output: z.object({ text: z.string() }),
  }),
  schedules: call({
    method: 'GET',
    path: '/api/host/schedules',
    input: z.object({}),
    output: z.object({ schedules: z.array(Schedule) }),
  }),
  // a scheduled job (cleanup, backup, update, dependency upgrade) now
  runNow: call({
    method: 'POST',
    path: '/api/host/schedules/run',
    input: z.object({ name: z.enum(SCHEDULES) }),
    output: JobRef,
  }),
  cleanup: call({ method: 'GET', path: '/api/host/cleanup', input: z.object({}), output: CleanupLog }),
  // what a cleanup would do now, as a job of its own that changes nothing
  cleanupPreview: call({ method: 'POST', path: '/api/host/cleanup/preview', input: z.object({}), output: JobRef }),
  // the T3 desktop's custom frontend: what is built and served, and a build now (for the T3 version the agents run)
  t3Frontend: call({ method: 'GET', path: '/api/host/t3-frontend', input: z.object({}), output: T3Frontend }),
  t3FrontendBuild: call({ method: 'POST', path: '/api/host/t3-frontend/build', input: z.object({}), output: JobRef }),
} as const;
