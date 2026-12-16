// How the companion reaches the person's channels service (remote.ts ChannelLink): reads over its HTTP API with the
// companion's key, sends as jobs on its own outbound queue of each channel whose result it waits for, and the lookups a
// RemoteTransport must answer at once through a worker thread it waits on.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  channels as api,
  Sent,
  type Lookup,
  type LookupCall,
  type Outbound,
  type Policy,
  type Query,
  type Send,
} from '@agentlab/core/channels';
import { invoke } from '@agentlab/core';
import { startThread } from '@agentlab/platform/io/thread';
import type { Logger } from '@agentlab/platform/log';
import { add, eventsOf, queueOf, type JobDef } from '@agentlab/platform/queue';
import type { ConnectionOptions, Job, Queue, QueueEvents } from 'bullmq';
import type { ChannelLink } from '@agentlab/platform/chat/remote';
import { fileText, pathExists } from '@/core/files.ts';
import { outboundJob } from '@/features/channels/utils/channel-jobs.ts';
import { Connecting } from './away.ts';
import { HOLD_MAX_MS } from './floor.ts';

export const SEND_WAIT_MS = 30_000; // a send the channel hasn't taken by then is "not sent", as a dropped connection's
const LOOKUP_WAIT_MS = 2_500;
const LOOKUP_BYTES = 1 << 20;

export interface LookupAsk {
  sab: SharedArrayBuffer;
  url: string;
  key: string;
  body: string;
}

// The service's address and the companion's key (read on each call: agentctl may replace the file).
export class Service {
  readonly base: string;
  private readonly keyFile: string;

  constructor(base: string, keyFile: string) {
    this.base = base.replace(/\/$/, '');
    this.keyFile = keyFile;
  }

  key(): string {
    return fileText(this.keyFile).trim();
  }

  headers(): Record<string, string> {
    return { authorization: `Bearer ${this.key()}` };
  }
}

// The lookups a sync call needs now: asked on a worker thread while this one waits (a few ms; nothing past 2.5 s). A
// worker that can't run is reported once and then answers nothing, at once. A missing file is seen before the first
// wait; any other failure only after it, as its event reaches this thread when it is not blocked.
export class SyncLookups {
  private worker: Worker | null = null;
  private broken = false;
  private readonly service: Service;
  private readonly log: Logger;
  private readonly workerUrl: string;

  constructor(service: Service, log: Logger, workerUrl = new URL('lookup-worker.ts', import.meta.url).href) {
    this.service = service;
    this.log = log;
    this.workerUrl = workerUrl;
  }

  private fail(why: string): void {
    if (this.broken) return;
    this.broken = true;
    this.log.error(`the lookup worker cannot run, lookups answer nothing until restart: ${why}`);
  }

  private start(): Worker | null {
    if (!pathExists(fileURLToPath(this.workerUrl))) {
      this.fail(`${this.workerUrl} is missing`);
      return null;
    }
    const worker = startThread(new URL(this.workerUrl, import.meta.url).href);
    worker.addEventListener('error', (event) => {
      if (this.worker === worker) this.fail(event.message);
    });
    worker.addEventListener('close', () => {
      if (this.worker === worker) this.fail('it closed');
    });
    return worker;
  }

  ask(channel: string, calls: LookupCall[]): Lookup[] {
    if (this.broken) return [];
    this.worker ??= this.start();
    if (!this.worker) return [];
    this.worker.unref();
    const sab = new SharedArrayBuffer(8 + LOOKUP_BYTES);
    const flag = new Int32Array(sab, 0, 2);
    const body = JSON.stringify({ channel, query: { op: 'lookup', calls } });
    const ask: LookupAsk = { sab, url: this.service.base + api.query.path, key: this.service.key(), body };
    this.worker.postMessage(ask);
    if (Atomics.wait(flag, 0, 0, LOOKUP_WAIT_MS) === 'timed-out' || !flag[1]) return [];
    try {
      const got = api.query.output.parse(JSON.parse(new TextDecoder().decode(new Uint8Array(sab, 8, flag[1]).slice())));
      return got.lookups;
    } catch {
      return [];
    }
  }

  close(): void {
    const worker = this.worker;
    this.worker = null; // its close event is then no failure
    worker?.terminate();
  }
}

// Each channel's outbound queue and the events that say a send is done.
export class Outbox {
  private readonly conn: ConnectionOptions;
  private readonly companion: string;
  private readonly waitMs: number; // how long a send may wait for the channel to take it
  private readonly queues = new Map<string, { q: Queue; events: QueueEvents; def: JobDef<typeof Outbound> }>();

  constructor(conn: ConnectionOptions, companion: string, waitMs = SEND_WAIT_MS) {
    this.conn = conn;
    this.companion = companion;
    this.waitMs = waitMs;
  }

  private of(channel: string): { q: Queue; events: QueueEvents; def: JobDef<typeof Outbound> } {
    let it = this.queues.get(channel);
    if (!it) {
      const def = outboundJob(channel, this.companion);
      it = {
        q: queueOf(def.queue, this.conn),
        events: eventsOf(def.queue, this.conn),
        def,
      };
      this.queues.set(channel, it);
    }
    return it;
  }

  async add(channel: string, data: Outbound): Promise<Job | null> {
    const { q, def } = this.of(channel);
    return add(q, def, data, { jobId: randomUUID() });
  }

  // The send's result; a send still waiting for the channel after `waitMs` is taken back and refused. One the
  // channel holds for its turn (the minute is full) is waited for, up to HOLD_MAX_MS and a try more.
  async result(channel: string, job: Job): Promise<Sent> {
    const { q, events } = this.of(channel);
    const holdEnds = Date.now() + HOLD_MAX_MS + this.waitMs;
    let round = 0;
    for (;;) {
      try {
        return Sent.parse(await job.waitUntilFinished(events, this.waitMs));
      } catch (error) {
        const state = await job.getState();
        if (state === 'failed')
          return { ts: null, thread: null, refused: `not sent: ${job.failedReason || String(error)}` };
        if (Date.now() < holdEnds && (await this.holding(q, job, state))) continue;
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized' || round > 0) {
          await job.remove().catch(() => undefined);
          return { ts: null, thread: null, refused: 'not sent: the channel is not live' };
        }
        round++;
      }
    }
  }

  // Whether the job waits for its turn: it was started and no try failed (a failed one waits for its backoff instead).
  private async holding(q: Queue, job: Job, state: string): Promise<boolean> {
    if (state !== 'delayed' && state !== 'waiting' && state !== 'prioritized') return false;
    const now = job.id ? await q.getJob(job.id) : undefined;
    return Boolean(now && now.attemptsStarted > 0 && now.attemptsMade === 0);
  }

  async close(): Promise<void> {
    for (const { q, events } of this.queues.values()) {
      await events.close();
      await q.close();
    }
    this.queues.clear();
  }
}

// One channel, for one companion.
export class ServiceLink implements ChannelLink {
  private readonly o: {
    channel: string;
    service: Service;
    outbox: Outbox;
    lookups: SyncLookups;
    log: Logger;
  };

  private readonly connecting: Connecting;

  constructor(o: ServiceLink['o']) {
    this.o = o;
    this.connecting = new Connecting(o.channel, o.log);
  }

  // A call to the channels service: its failure while the channel connects is ChannelAway, one state for all callers.
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const out = await fn();
      this.connecting.worked();
      return out;
    } catch (error) {
      throw this.connecting.failed(error);
    }
  }

  private opts(): { base: string; headers: Record<string, string>; timeoutMs: number } {
    return { base: this.o.service.base, headers: this.o.service.headers(), timeoutMs: 60_000 };
  }

  async query(q: Query): Promise<{ result: unknown; lookups: Lookup[] }> {
    return this.call(() => invoke(api.query, { channel: this.o.channel, query: q }, this.opts()));
  }

  async send(send: Send): Promise<Sent> {
    const job = await this.o.outbox.add(this.o.channel, { send });
    if (!job) return { ts: null, thread: null, refused: 'not sent: cancelled' };
    return this.o.outbox.result(this.o.channel, job);
  }

  sendLater(send: Send): void {
    this.o.outbox.add(this.o.channel, { send }).catch((error: unknown) => {
      this.o.log.warn(`${this.o.channel}: ${send.op} not queued:`, String(error));
    });
  }

  lookupNow(calls: LookupCall[]): Lookup[] {
    return this.o.lookups.ask(this.o.channel, calls);
  }

  async policy(policy: Policy): Promise<void> {
    await this.call(() => invoke(api.policy, { channel: this.o.channel, policy }, this.opts()));
  }
}
