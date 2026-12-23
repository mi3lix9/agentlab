// The spool handshake between an agent's throttle shim and the host's broker, both ends over one folder interface:
//   shim:   <id>.job (touched while it waits) -> <id>.run (its memory, every second) -> <id>.done (its peak)
//   broker: <id>.held (why it waits), <id>.go (may start) or <id>.refused (may not, and why), settings.json,
//           broker.alive, status.json
// The broker reaches the agent's folder through SafeFolder (the folder is the agent's); the shim's own end is plainDir
// (spool.service.ts).
import {
  BROKER_FRESH_MS,
  BrokerAlive,
  type HoldReason,
  SpoolDone,
  SpoolHeld,
  SpoolJob,
  SpoolRefused,
  SpoolRun,
  SpoolSettings,
  spoolFiles,
} from '@agentlab/platform/requests/spool';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { z } from 'zod';
import type { ThrottleJob } from './scheduler.ts';
import { ALIVE_EVERY_MS, MAX_WAIT_MS } from './settings.ts';

// The spool's files keep epoch seconds (the shim of an agent not yet updated writes and reads them so): this code holds
// epoch ms and converts where it reads or writes a file.

// What both ends do to the folder; SafeFolder is one, plainDir the other.
export interface SpoolDir {
  read(name: string): string | undefined;
  readJson(name: string): unknown; // undefined when missing or not JSON
  writeJsonFile(name: string, value: unknown): void;
  names(suffix: string): string[];
  mtimeMs(name: string): number; // epoch ms, 0 when missing
  exists(name: string): boolean;
  remove(name: string): void;
}

function load<S extends z.ZodType>(dir: SpoolDir, name: string, schema: S): z.output<S> | undefined {
  const parsed = schema.safeParse(dir.readJson(name));
  return parsed.success ? parsed.data : undefined;
}

// Every write here is fsynced and the broker ticks twice a second for every agent, so a file is rewritten only when
// what it says changes; broker.alive only once it is ALIVE_EVERY_MS old, well inside the shim's BROKER_FRESH_MS.
function writeIfChanged(dir: SpoolDir, name: string, value: unknown): void {
  if (dir.read(name) !== JSON.stringify(value)) dir.writeJsonFile(name, value);
}

// The shim's end.

export const brokerAlive = (dir: SpoolDir, now: number): boolean =>
  now - (load(dir, spoolFiles.alive, BrokerAlive)?.at ?? 0) * SECOND_MS < BROKER_FRESH_MS;

// How long to wait for a go before running anyway: the broker's setting, else MAX_WAIT_MS.
export const maxWaitMs = (dir: SpoolDir): number => {
  const seconds = load(dir, spoolFiles.settings, SpoolSettings)?.max_wait_s;
  return seconds === undefined ? MAX_WAIT_MS : seconds * SECOND_MS;
};

// `job.created` is epoch ms here; the file has it in seconds.
export const post = (dir: SpoolDir, id: string, job: SpoolJob): void => {
  dir.writeJsonFile(spoolFiles.job(id), { ...job, created: job.created / SECOND_MS });
};

// The broker has answered: the job may start, or may not.
export const answered = (dir: SpoolDir, id: string): boolean =>
  dir.exists(spoolFiles.go(id)) || dir.exists(spoolFiles.refused(id));

// What the broker says holds the job now.
export const heldBy = (dir: SpoolDir, id: string): HoldReason | undefined =>
  load(dir, spoolFiles.held(id), SpoolHeld)?.reason;

export const running = (dir: SpoolDir, id: string, rssMb: number): void => {
  dir.writeJsonFile(spoolFiles.run(id), { rss_mb: rssMb });
};

// Its peak for the broker to learn (null for tools whose work runs in a daemon, such as docker); the job's files go.
export function done(dir: SpoolDir, id: string, signature: string, peakMb: number | null): void {
  dir.writeJsonFile(spoolFiles.done(id), { signature, peak_mb: peakMb });
  for (const name of [spoolFiles.job, spoolFiles.held, spoolFiles.go, spoolFiles.run]) dir.remove(name(id));
}

// Why the broker refused the job (the disk budget is full), its files cleared; undefined when it was not refused.
export function refusedWhy(dir: SpoolDir, id: string): string | undefined {
  const refused = load(dir, spoolFiles.refused(id), SpoolRefused);
  if (refused === undefined) return undefined;
  for (const name of [spoolFiles.job, spoolFiles.held, spoolFiles.refused]) dir.remove(name(id));
  return refused.reason;
}

// The broker's end.

export function prepare(dir: SpoolDir, now = Date.now()): void {
  writeIfChanged(dir, spoolFiles.settings, { max_wait_s: MAX_WAIT_MS / SECOND_MS });
  const alive = BrokerAlive.safeParse(dir.readJson(spoolFiles.alive));
  const at = alive.success ? alive.data.at * SECOND_MS : 0;
  if (!alive.success || now - at >= ALIVE_EVERY_MS || at > now)
    dir.writeJsonFile(spoolFiles.alive, { at: now / SECOND_MS });
}

// The agent's jobs; one counts as running once admitted, or started on its own after the max wait.
export function jobs(dir: SpoolDir, agent: string): ThrottleJob[] {
  const out: ThrottleJob[] = [];
  for (const name of dir.names('.job')) {
    const meta = SpoolJob.safeParse(dir.readJson(name));
    if (!meta.success) continue;
    const id = name.slice(0, -'.job'.length);
    const runRaw = dir.readJson(spoolFiles.run(id));
    const run = SpoolRun.safeParse(runRaw);
    const seen = Math.max(dir.mtimeMs(name), runRaw !== undefined ? dir.mtimeMs(spoolFiles.run(id)) : 0);
    out.push({
      agent,
      id,
      signature: meta.data.signature,
      tool: meta.data.tool,
      label: meta.data.label,
      created: meta.data.created * SECOND_MS,
      seen,
      admitted: runRaw !== undefined || dir.exists(spoolFiles.go(id)),
      rssMb: run.success ? Math.trunc(run.data.rss_mb ?? 0) : 0,
      estimateMb: 0,
      known: false,
    });
  }
  return out;
}

// [signature, peak MB or undefined] of ended jobs; their records are consumed.
export function finished(dir: SpoolDir): [string, number | undefined][] {
  const out: [string, number | undefined][] = [];
  for (const name of dir.names('.done')) {
    const record = SpoolDone.safeParse(dir.readJson(name));
    dir.remove(name);
    if (record.success)
      out.push([
        record.data.signature,
        record.data.peak_mb === null || record.data.peak_mb === undefined ? undefined : Math.trunc(record.data.peak_mb),
      ]);
  }
  return out;
}

export function admit(dir: SpoolDir, job: ThrottleJob): void {
  dir.writeJsonFile(spoolFiles.go(job.id), { estimate_mb: job.estimateMb });
}

// The job may not start, and why: its shim says so and fails.
export function refuse(dir: SpoolDir, job: ThrottleJob, reason: string): void {
  writeIfChanged(dir, spoolFiles.refused(job.id), { reason });
}

export function forget(dir: SpoolDir, job: ThrottleJob): void {
  const names = [spoolFiles.job, spoolFiles.held, spoolFiles.go, spoolFiles.run, spoolFiles.refused];
  for (const name of names) dir.remove(name(job.id));
}

// Says what holds a waiting job, and clears that once it no longer waits.
export function hold(dir: SpoolDir, job: ThrottleJob): void {
  const name = spoolFiles.held(job.id);
  if (!job.admitted && job.heldBy) writeIfChanged(dir, name, { reason: job.heldBy });
  else if (dir.exists(name)) dir.remove(name);
}

export function publishStatus(dir: SpoolDir, agentJobs: readonly ThrottleJob[]): void {
  const ordered = [...agentJobs].sort((a, b) => a.created - b.created);
  writeIfChanged(dir, spoolFiles.status, {
    running: ordered.filter((j) => j.admitted).map((j) => j.label),
    waiting: ordered.filter((j) => !j.admitted).map((j) => j.label),
  });
}
