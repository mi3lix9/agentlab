// The heavy-job throttle's spool: a folder on the agent's own disk where the agent's shim and the host's broker hand a
// job over in files (<id>.job -> <id>.go -> <id>.run -> <id>.done). Times are seconds since the epoch, as the shim
// writes them; the shapes stay as they were, so a shim and a broker from either side of an update understand each other
// (a shim that knows no <id>.refused waits out its max wait and runs).
import { z } from 'zod';

export const SPOOL_DIR = '.local/state/agent-throttle'; // under the agent's home
export const JOB_ID = /^[0-9a-f]{12}$/; // the shim's: 12 hex characters

// <id>.job (shim): a job waiting for its go; touched every few seconds while the shim waits.
export const SpoolJob = z.object({
  signature: z.string(), // what the broker learns a peak under: "<tool> <first args> @ <project>"
  tool: z.string(),
  label: z.string(), // what the owner sees
  created: z.number(), // epoch seconds, as the shim writes it
});
export type SpoolJob = z.infer<typeof SpoolJob>;

// <id>.go (broker): the job may start.
export const SpoolGo = z.object({ estimate_mb: z.number() });

// <id>.refused (broker): the job may not start (the disk budget is full), and why; the shim says so and fails.
export const SpoolRefused = z.object({ reason: z.string() });

// <id>.held (broker): what holds a waiting job now.
export const HOLD_REASONS = [
  'pool memory',
  'agent memory',
  'memory pressure',
  'disk pressure',
  'the gap between starts',
  'a first run of the same command',
  'its turn',
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
export const SpoolHeld = z.object({ reason: z.enum(HOLD_REASONS) });

// <id>.run (shim): rewritten every second while it runs.
export const SpoolRun = z.object({ rss_mb: z.number() }).partial();

// <id>.done (shim): its peak, for the broker to learn (null for tools whose work runs in a daemon, such as docker).
export const SpoolDone = z.object({ signature: z.string().min(1), peak_mb: z.number().nullable().optional() });

// settings.json (broker): how long the shim waits for a go before running anyway, in seconds.
export const SpoolSettings = z.object({ max_wait_s: z.number() });

// broker.alive (broker): the shim asks the broker only while this is fresh. `at` is epoch seconds.
export const BrokerAlive = z.object({ at: z.number() });
export const BROKER_FRESH_MS = 10_000;

// status.json (broker): what runs and waits, as labels, for the agent's own UI.
export const SpoolStatus = z.object({ running: z.array(z.string()), waiting: z.array(z.string()) });
export type SpoolStatus = z.infer<typeof SpoolStatus>;

export const spoolFiles = {
  job: (id: string) => `${id}.job`,
  go: (id: string) => `${id}.go`,
  refused: (id: string) => `${id}.refused`,
  held: (id: string) => `${id}.held`,
  run: (id: string) => `${id}.run`,
  done: (id: string) => `${id}.done`,
  settings: 'settings.json',
  alive: 'broker.alive',
  status: 'status.json',
} as const;
