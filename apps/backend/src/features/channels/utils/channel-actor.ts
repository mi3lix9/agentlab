// One channel, run: its transport (the adapter from the registry), its lifecycle machine, what it hears routed to one
// attached companion's inbound queue, and the sends its companions queue, checked by their hooks and then the floor.
import type { Context } from 'effect';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  canLink,
  hasApi,
  hasWebhook,
  type Action,
  type ChannelContext,
  type Json,
  type Message,
  type PostOptions,
  type ThreadMessage,
  type Transport,
} from '@agentlab/platform/chat';
import { loadAdapter } from '@agentlab/platform/chat/registry';
import { writingAs } from '@agentlab/platform/chat/writer';
import { adapter as registered } from '@agentlab/core/chat-apps';
import {
  DOWN_AFTER_MS,
  isDownish,
  isHeld,
  jobKey,
  type Attachment,
  type Channel,
  type ChannelState,
  type ChannelStatus,
  type Directory,
  type Lookup,
  type LookupCall,
  type Policy,
  type Query,
  type Send,
  type Sent,
} from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import { every, after, type Timer } from '@agentlab/platform/io/time';
import { makeFolder } from '@/core/files.ts';
import type { ChannelsRepository } from '@/features/channels/repository.ts';
import type { ChannelsConversationsService } from '@/features/channels/conversations.service.ts';
import { ChannelRefused, Held, NotLive } from '@/features/channels/errors.ts';
import type { ChannelsPoliciesRepository } from '@/features/channels/policies.repository.ts';
import type { Opener, Runtime } from '@/features/channels/runtime.service.ts';
import type { SpoolApi } from '@/features/channels/spool.service.ts';
import type { ChannelsStoreRepository } from '@/features/channels/store.repository.ts';
import type { PeopleList } from '@/features/channels/utils/people.ts';
import { fatalReason, lookOf, QUIET, threadOf, WRITES_THREAD, type Look } from '@/features/channels/utils/actor.ts';
import { channelContext } from '@/features/channels/utils/context.ts';
import { offered } from '@/features/channels/utils/features.ts';
import { Floor, HOLD_TRIES, RATE_REFUSAL } from '@/features/channels/utils/floor.ts';
import {
  aboutConversation,
  aboutHeard,
  aboutMessage,
  aboutPerson,
  aboutThread,
  answers,
  directoryOf,
} from '@/features/channels/utils/lookups.ts';
import {
  backoffMs,
  Lifecycle,
  RETRY_CAP,
  type ChannelEvent,
  type ChannelPersisted,
} from '@/features/channels/machine.ts';
import { route, type Incoming } from '@/features/channels/utils/routing.ts';

export const WATCH_MS = 5_000; // how often the transport's connection is looked at
export const DIRECTORY_EVERY = 12; // watches between looks at whether the directory changed (a minute)
export const CONNECT_MS = 90_000; // a transport not up (nor waiting on the person) by then has dropped

export const openAdapter: Opener = async (ctx) => (await loadAdapter(ctx.app)).transport(ctx);

// What an actor works with: the service's runtime and the repositories' shapes, which each hold their own rows.
export interface ActorDeps extends Runtime {
  channels: Context.Service.Shape<typeof ChannelsRepository>;
  conversations: Context.Service.Shape<typeof ChannelsConversationsService>;
  policies: Context.Service.Shape<typeof ChannelsPoliciesRepository>;
  store: Context.Service.Shape<typeof ChannelsStoreRepository>;
  spool: SpoolApi;
  people: PeopleList;
}

// The queue job a send runs in: its id, and how many times a worker has started it.
export interface SendJob {
  id: string;
  started: number;
}

export class ChannelActor {
  channel: Channel;
  readonly life: Lifecycle;
  private readonly deps: ActorDeps;
  private readonly log: Logger;
  private readonly floor = new Floor();
  private readonly turns = new Set<string>(); // the send jobs the floor gave a turn to (Held): their id, until they run
  private readonly opened = new Map<string, number>(); // conversation -> when a companion's openDm opened it (ms)
  private transport: Transport | null = null;
  private serving: Promise<void> | null = null;
  private watch: Timer | null = null;
  private retry: Timer | null = null;
  private stopping = false;
  private connectingSince = 0; // when the open transport started connecting (ms)
  private sinceMs = Date.now(); // when its state last changed (a started service: when it started)
  private wentDown = false; // it was up, or showed down, since it was last up
  private graceUntilMs = 0; // until then an offline, failed or removed channel shows as connecting (ms)
  private workspace = ''; // the app's own address of the account, as the transport last said
  private told = ''; // the directory last sent to the attached companions, as JSON
  private readonly shown = new Map<string, Map<string, { thread: string | null }>>(); // companion -> its lines
  private watches = 0;
  private sending: Promise<unknown> = Promise.resolve(); // the queued send going out now

  constructor(channel: Channel, deps: ActorDeps) {
    this.channel = channel;
    this.deps = deps;
    this.log = deps.log;
    this.life = new Lifecycle(deps.channels.snapshotOf(channel.id), (snapshot) => {
      this.save(snapshot);
    });
    // a started service has not shown it down yet: an offline channel shows as connecting for a minute first
    if (isDownish(this.life.state)) this.graceUntilMs = this.sinceMs + DOWN_AFTER_MS;
  }

  private save(snapshot: ChannelPersisted): void {
    this.deps.channels.saveSnapshot(this.channel.id, snapshot, Date.now());
  }

  status(): ChannelStatus {
    const { retries, reason } = this.life.context;
    const t = this.transport;
    const state = this.life.state;
    let detail = '';
    if (t && state === 'pairing') detail = t.pairingDetail();
    else if (t && (state === 'offline' || state === 'connecting')) detail = t.connectionError();
    // the address stays as it was while the transport is closed between two tries
    this.workspace = t?.workspace() || this.workspace;
    return {
      id: this.channel.id,
      app: this.channel.app,
      state,
      reason: state === 'failed' ? reason : null,
      retries,
      attached: this.channel.attach.map((a) => a.companion),
      detail,
      link: this.deps.channels.link(this.channel.id),
      sinceMs: this.sinceMs,
      graceUntilMs: this.graceUntilMs,
      workspace: this.workspace,
      features: t ? offered(t) : [],
    };
  }

  // A move of its machine, told to every attached companion when the state changed.
  private move(event: ChannelEvent): void {
    const before = this.life.state;
    const after = this.life.send(event);
    if (after === before) return;
    const now = Date.now();
    this.sinceMs = now;
    this.settle(before, after, now);
    this.log.info(`${this.channel.id}: ${before} -> ${after} (${event.type})`);
    if (after === 'offline') this.scheduleRetry();
    void this.tellAll().then(() => (after === 'live' ? this.tellDirectory(true) : undefined));
    if (after === 'live') this.syncPeople();
  }

  // The app's address book into the people list (which matches it again when it changed); a failure is no one's but the
  // list's, never the channel's.
  syncPeople(): void {
    const t = this.transport;
    if (!t) return;
    try {
      this.deps.people.workspace(this.channel.id, t.workspace());
      this.deps.people.sync(this.channel.id, t.addressBook());
    } catch (error) {
      this.log.warn(`${this.channel.id}: the people list was not updated:`, String(error));
    }
  }

  // Someone talked with the owner or a companion here: where they are reached last is on this channel.
  private talked(user: string | null | undefined): void {
    if (!user) return;
    try {
      this.deps.people.heard(this.channel.id, user);
    } catch (error) {
      this.log.warn(`${this.channel.id}: ${user} was not noted:`, String(error));
    }
  }

  // The companion page shows a channel that did not come from a working connection as connecting for DOWN_AFTER_MS before
  // down; one that was up (or already showed down) is down at once.
  private settle(before: ChannelState, after: ChannelState, now: number): void {
    if (after === 'live' || after === 'pairing') this.wentDown = false;
    else if (before === 'live' || before === 'pairing' || (isDownish(before) && now >= this.graceUntilMs))
      this.wentDown = true;
    if (!isDownish(after)) this.graceUntilMs = 0;
    else if (!isDownish(before)) this.graceUntilMs = this.wentDown ? 0 : now + DOWN_AFTER_MS;
  }

  private moveIfCan(event: ChannelEvent): void {
    if (this.life.can(event)) this.move(event);
  }

  private async tellAll(): Promise<void> {
    const status = this.status();
    const key = jobKey(this.channel.id, 'status', status.state, String(Date.now()));
    for (const a of this.channel.attach) {
      await this.deps.sink
        .deliver(a.companion, { kind: 'status', channel: this.channel.id, status }, key)
        .catch((error: unknown) => {
          this.log.warn(`telling ${a.companion} the state failed:`, String(error));
        });
    }
  }

  private context(): ChannelContext {
    return channelContext(
      this.deps,
      () => this.channel,
      (companion, user, on) => {
        void this.grant(companion, user, on);
      },
    );
  }

  private configured(): boolean {
    const ctx = this.context();
    return registered(this.channel.app).secrets.required.every((f) => ctx.secret.optional(f) !== '');
  }

  // Starts (or carries on after a restart): connects when its secrets are there and it isn't paused, failed or removed.
  async start(): Promise<void> {
    this.stopping = false;
    const state = this.life.state;
    if (isHeld(state)) return;
    if (!this.configured()) {
      this.moveIfCan({ type: 'SECRETS_CLEARED' });
      return;
    }
    if (state === 'unconfigured') this.move({ type: 'SECRETS_SET' });
    // a (re)start is a fresh start: an offline channel connects now, its retries reset; a failed one waits for Restart
    if (state === 'offline') this.move({ type: 'RESTART' });
    await this.connect();
  }

  private async connect(): Promise<void> {
    await this.closeTransport();
    const ctx = this.context();
    makeFolder(ctx.files);
    let t: Transport;
    this.connectingSince = Date.now();
    try {
      t = await (this.deps.open ?? openAdapter)(ctx);
      this.wire(t);
      this.transport = t;
      await t.connect();
    } catch (error) {
      const reason = fatalReason(error);
      this.log.warn(`${this.channel.id}: connecting failed:`, String(error));
      if (reason) this.moveIfCan({ type: 'FATAL', reason });
      else this.moveIfCan({ type: 'DROPPED' });
      return;
    }
    // serve() resolves once the transport is started (Slack, WhatsApp, Discord) or only when it ends (Telegram's poll
    // loop): either way its connection is what connected() says, never the promise; only a rejection is a drop
    const serving = t.serve().then(
      () => {
        if (!this.stopping && this.serving === serving) this.look();
      },
      (error: unknown) => {
        if (this.stopping || this.serving !== serving) return;
        this.log.warn(`${this.channel.id}: the transport stopped:`, String(error));
        const reason = fatalReason(error);
        this.moveIfCan(reason ? { type: 'FATAL', reason } : { type: 'DROPPED' });
      },
    );
    this.serving = serving;
    this.look();
    this.watch ??= every(this.deps.watchMs ?? WATCH_MS, () => {
      this.look();
    });
  }

  // The transport's own view of its connection, as machine events.
  look(): void {
    const t = this.transport;
    if (!t) return;
    const up = t.connected();
    const paired = t.paired();
    const state = this.life.state;
    if (state === 'connecting') {
      if (up && paired) this.move({ type: 'CONNECTED' });
      else if (up) this.move({ type: 'PAIRING_NEEDED' });
      else if (Date.now() - this.connectingSince > (this.deps.connectMs ?? CONNECT_MS)) {
        this.log.warn(
          `${this.channel.id}: not connected after ${Math.round((Date.now() - this.connectingSince) / 1000)}s: ${t.connectionError() || 'no reason given'}`,
        );
        this.move({ type: 'DROPPED' });
      }
    } else if (state === 'pairing' && paired) {
      this.move({ type: 'PAIRED' });
      if (up) this.move({ type: 'CONNECTED' });
    } else if (state === 'live') {
      if (!up) this.move({ type: 'DROPPED' });
      else if (!paired) this.move({ type: 'LOGGED_OUT' });
      else if (++this.watches % DIRECTORY_EVERY === 0) {
        void this.tellDirectory(false);
        this.syncPeople();
      }
    }
  }

  private scheduleRetry(): void {
    this.retry?.cancel();
    const next = this.life.context.retries + 1;
    this.retry = after(next > RETRY_CAP ? 0 : backoffMs(next), () => {
      this.retry = null;
      if (this.life.state !== 'offline') return;
      if (this.life.context.retries >= RETRY_CAP) {
        this.move({ type: 'GIVE_UP' });
        return;
      }
      this.move({ type: 'RETRY' });
      void this.connect();
    });
  }

  // A person's Pause, Resume, Restart or Remove.
  async control(event: 'PAUSE' | 'RESUME' | 'RESTART' | 'REMOVE'): Promise<ChannelStatus> {
    switch (event) {
      case 'PAUSE':
        this.move({ type: 'PAUSE' });
        await this.closeTransport();
        break;
      case 'RESUME':
        this.move({ type: 'RESUME', configured: this.configured() });
        if (this.life.state === 'connecting') await this.connect();
        break;
      case 'RESTART':
        if (this.life.state === 'failed' || this.life.state === 'offline') this.move({ type: 'RESTART' });
        else if (this.life.state !== 'connecting')
          throw ChannelRefused.of(`a ${this.life.state} channel has no Restart`);
        await this.connect();
        break;
      case 'REMOVE':
        this.move({ type: 'REMOVE' });
        await this.closeTransport();
        this.move({ type: 'CLEANED' });
        break;
    }
    return this.status();
  }

  private async closeTransport(): Promise<void> {
    const t = this.transport;
    this.transport = null;
    this.serving = null;
    this.watch?.cancel();
    this.watch = null;
    if (!t) return;
    await t.close().catch((error: unknown) => {
      this.log.warn(`${this.channel.id}: close failed:`, String(error));
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.retry?.cancel();
    await this.closeTransport();
    this.life.stop();
  }

  // --- what companions are told besides events ---------------------------------------------------------------------

  // The transport's answers to these calls; none while it isn't running.
  // The transport's answers, for `companion` when one asks: its attachment's access list counts in accessIn.
  private about(calls: Parameters<typeof answers>[1], companion = ''): Lookup[] {
    const t = this.transport;
    return t ? answers(t, calls, this.log, this.attachment(companion)?.access) : [];
  }

  // A companion's sync calls the transport answers now (the `lookup` query).
  lookup(companion: string, calls: LookupCall[]): Lookup[] {
    if (!this.attachment(companion)) throw ChannelRefused.of(`${companion} is not attached to ${this.channel.id}`);
    return this.about(calls, companion);
  }

  // The directory, or null when the transport has none to give (not running, or it can't answer yet).
  directory(): Directory | null {
    const t = this.transport;
    if (!t) return null;
    try {
      return directoryOf(t, this.owner(), this.log);
    } catch (error) {
      this.log.info(`${this.channel.id}: no directory yet:`, String(error));
      return null;
    }
  }

  // Every attached companion gets the directory: on going live and after an attach (`force`), else when it changed.
  async tellDirectory(force: boolean): Promise<void> {
    const directory = this.directory();
    if (!directory) return;
    const text = JSON.stringify(directory);
    if (!force && text === this.told) return;
    this.told = text;
    const key = jobKey(this.channel.id, 'directory', String(Date.now()));
    for (const a of this.channel.attach) {
      await this.deps.sink
        .deliver(a.companion, { kind: 'directory', channel: this.channel.id, directory }, key)
        .catch((error: unknown) => {
          this.log.warn(`the directory for ${a.companion} was not delivered:`, String(error));
        });
    }
  }

  // The task (by its line's ts) still showing a thinking line, as its companion last said (a `lines` send).
  private lineShown(ts: string): { thread: string | null } | null {
    for (const lines of this.shown.values()) {
      const line = lines.get(ts);
      if (line) return line;
    }
    return null;
  }

  // The owner gave or took back access in the chat: the companion that decides keeps it in its own settings.
  private async grant(companion: string, user: string, on: boolean): Promise<void> {
    const key = jobKey(this.channel.id, 'grant', user, String(on), String(Date.now()));
    await this.deps.sink
      .deliver(companion, { kind: 'grant', channel: this.channel.id, user, on }, key)
      .catch((error: unknown) => {
        this.log.warn(`the grant for ${companion} was not delivered:`, String(error));
      });
  }

  // A companion's policy for this channel (its settings changed, or it just started).
  policy(companion: string, policy: Policy): void {
    if (!this.attachment(companion)) throw ChannelRefused.of(`${companion} is not attached to ${this.channel.id}`);
    this.deps.policies.set(this.channel.id, companion, policy, Date.now());
  }

  // GOWA's webhook call for this channel, from the service's webhook server.
  async webhook(req: Request): Promise<Response> {
    const t = this.transport;
    if (!t || !hasWebhook(t) || this.life.state === 'paused') return new Response(null, { status: 503 });
    return t.webhook(req);
  }

  // The person's "Link your phone": a QR code to scan, or a code for `phone`, renewed by the transport until the phone
  // is linked or it expires; the hub shows it from status().link. Started here, never awaited by the caller.
  startLink(phone: string): Promise<void> {
    const t = this.transport;
    if (!t || !canLink(t)) return Promise.reject(ChannelRefused.of(`${this.channel.id} is not linked to a phone`));
    const state = this.life.state;
    if (state !== 'pairing' && state !== 'connecting' && state !== 'live')
      return Promise.reject(ChannelRefused.of(`a ${state} channel can't be linked now`));
    void t.linkDevice(phone).catch((error: unknown) => {
      this.log.warn(`${this.channel.id}: linking failed:`, String(error));
    });
    return Promise.resolve();
  }

  // --- inbound ------------------------------------------------------------------------------------------------------

  private wire(t: Transport): void {
    t.watchLines((ts) => this.lineShown(ts));
    t.onMessage(async (m) => {
      await this.heard(m);
    });
    t.onAction(/.*/u, async (a) => {
      await this.pressed(a);
    });
    t.onChange((conversation, ts) => {
      void this.changed(conversation, ts);
    });
  }

  private owner(): string {
    return this.context().policy.owner();
  }

  // The channel as routing sees it: each attachment's access list with its companion's own (unless in dry run).
  private withPolicies(): Channel {
    const attach = this.channel.attach.map((a) => {
      const p = this.deps.policies.of(this.channel.id, a.companion);
      return { ...a, access: [...new Set([...a.access, ...(p && !p.dryRun ? p.access : [])])] };
    });
    return { ...this.channel, attach };
  }

  async heard(m: Message): Promise<string | null> {
    if (this.life.state === 'paused' || m.bot) return null;
    const message: Incoming = {
      ...m,
      files: m.files.map((f) => ({ ...f })),
      native: m.native ? { ...m.native } : null,
    };
    const routed = await route(this.deps.hooks, {
      channel: this.withPolicies(),
      message,
      owner: this.owner(),
      threadOwner: (thread) => this.deps.conversations.ownerOf(this.channel.id, m.channel, thread),
    });
    if (m.dm || routed) this.talked(m.user); // a private message to the bot, or one a companion was called by
    if (!routed) return null;
    this.deps.conversations.heard(this.channel.id, m.channel);
    this.deps.conversations.own(this.channel.id, m.channel, m.thread ?? m.ts, routed.companion);
    await this.deps.sink.deliver(
      routed.companion,
      {
        kind: 'message',
        channel: this.channel.id,
        message: routed.message,
        lookups: this.about(aboutHeard(m), routed.companion),
      },
      jobKey(this.channel.id, m.channel, m.ts),
    );
    return routed.companion;
  }

  // A button press goes to the companion that owns its message's thread (it posted the buttons).
  async pressed(a: Action): Promise<string | null> {
    if (this.life.state === 'paused') return null;
    const owner =
      this.deps.conversations.ownerOf(this.channel.id, a.channel, a.thread ?? a.ts) ??
      this.deps.conversations.ownerOf(this.channel.id, a.channel, a.ts);
    if (!owner || !this.channel.attach.some((x) => x.companion === owner)) return null;
    // the person's own press of a watch button this service posted on that message carries their approval of it;
    // anyone else's, or one on a button it never posted (a companion's own), carries none
    const button = { action: a.action, value: a.value };
    const mine =
      a.user !== '' &&
      a.user === this.owner() &&
      a.action.startsWith('watch_') &&
      this.deps.conversations.postedHere(this.channel.id, a.channel, a.ts, button);
    const signed = mine ? this.deps.approve?.(button) : undefined;
    await this.deps.sink.deliver(
      owner,
      {
        kind: 'action',
        channel: this.channel.id,
        action: { ...a, ...signed },
        lookups: this.about([
          ...aboutPerson(a.user),
          ...aboutConversation(a.channel),
          ...aboutMessage(a.channel, a.ts),
        ]),
      },
      jobKey(this.channel.id, a.channel, a.ts, a.action, a.value, a.user, String(Date.now())),
    );
    return owner;
  }

  private async changed(conversation: string, ts: string): Promise<void> {
    const owner = this.deps.conversations.ownerOf(this.channel.id, conversation, ts);
    if (!owner) return;
    const key = jobKey(this.channel.id, conversation, ts, 'change', String(Date.now()));
    await this.deps.sink
      .deliver(
        owner,
        {
          kind: 'change',
          channel: this.channel.id,
          conversation,
          ts,
          lookups: this.about(aboutMessage(conversation, ts)),
        },
        key,
      )
      .catch((error: unknown) => {
        this.log.warn('a change was not delivered:', String(error));
      });
  }

  // --- outbound -----------------------------------------------------------------------------------------------------

  private attachment(companion: string): Attachment | undefined {
    return this.channel.attach.find((a) => a.companion === companion);
  }

  // Its own conversations with the owner: their id (WhatsApp's self chat) and their DM with the bot.
  private own(): string[] {
    const t = this.transport;
    return [this.owner(), t?.dmOwner() ?? ''].filter(Boolean);
  }

  // One signature per message, its companion's: a transport that signs (SIGNS) signs each send with the writer it runs
  // under (writingAs); elsewhere the app shows the bot as sender, so on a shared channel the words start with the name.
  private signed(t: Transport, a: Attachment, text: string): string {
    return this.channel.attach.length > 1 && !t.SIGNS ? `${a.name}: ${text}` : text;
  }

  // A send from a companion's queue, once the channel's queued sends before it are done: each companion has a queue of
  // its own, and the channel sends one at a time.
  async sendQueued(companion: string, send: Send, job?: SendJob): Promise<Sent> {
    const turn = this.sending.then(() => this.send(companion, send, job));
    this.sending = turn.catch(() => undefined);
    return turn;
  }

  // A companion's send: its hooks may change or refuse it, then the floor decides, then the transport sends. From a job
  // (`job`), a send the channel's minute has no room for throws Held, with the time its turn comes: the job waits and
  // runs again then, and the floor lets it through.
  async send(companion: string, original: Send, job?: SendJob): Promise<Sent> {
    const refused = (why: string): Sent => ({ ts: null, thread: null, refused: why });
    const a = this.attachment(companion);
    if (!a) return refused(`not sent: ${companion} is not attached to ${this.channel.id}`);
    const state = this.life.state;
    if (isHeld(state)) {
      return refused(`not sent: this channel is ${state}`);
    }
    if (state !== 'live' || !this.transport) throw new NotLive({ state });
    let send = original;
    const before = await this.deps.hooks.ask(a.hooks, { hook: 'beforeSend', channel: this.channel.id, send });
    if (before) {
      if (!before.send) return refused(before.refused ?? `not sent: ${companion}'s beforeSend hook refused it`);
      send = before.send;
    }
    if (send.conversation !== original.conversation)
      return refused('not sent: a hook may not move a send to another chat');
    send = await this.rendered(a, send);
    const released = job !== undefined && this.turns.delete(job.id);
    const why = this.floor.check(
      {
        app: this.channel.app,
        state: this.life.state,
        own: this.own(),
        send,
        contacted: (conversation, sinceMs) =>
          this.deps.conversations.contactedSince(this.channel.id, conversation, sinceMs),
        opened: (conversation, sinceMs) => (this.opened.get(conversation) ?? 0) >= sinceMs,
      },
      Date.now(),
      released,
    );
    if (why === RATE_REFUSAL && job && job.started <= HOLD_TRIES) {
      const turn = this.floor.hold();
      if (turn !== null) {
        this.turns.add(job.id);
        throw new Held({ until: turn });
      }
    }
    if (why) return refused(why);
    const t = this.transport;
    const sent = await writingAs(a.name, () => this.deliver(t, a, send));
    // an upload that failed throws; one Slack took into a thread says no ts; a raw Slack call answers with Slack's own
    // result, a refusal (channel_not_found) included, never "not sent"
    const unsaid = QUIET.has(send.op) || send.op === 'upload' || send.op === 'slackApi';
    if (!sent.ts && !sent.refused && !unsaid) return refused(t.lastError() || 'not sent');
    if (sent.ts && WRITES_THREAD.has(send.op)) {
      this.talked(send.conversation); // a chat that is a person's (WhatsApp, Telegram) is one a companion wrote to
      const thread = sent.thread ?? threadOf(send) ?? sent.ts;
      this.deps.conversations.own(this.channel.id, send.conversation, thread, companion);
      if (thread !== sent.ts) this.deps.conversations.own(this.channel.id, send.conversation, sent.ts, companion);
    }
    // the watch buttons it rendered itself: the only ones whose press it signs (pressed)
    const watchButtons = ('look' in send ? (send.look?.buttons ?? []) : [])
      .filter((b) => b[0].startsWith('watch_'))
      .map((b) => ({ action: b[0], value: b[2] }));
    if (sent.ts && watchButtons.length)
      this.deps.conversations.posted(this.channel.id, send.conversation, sent.ts, watchButtons);
    const lookups = sent.ts ? this.about(aboutMessage(send.conversation, sent.ts)) : [];
    return { ...sent, lookups };
  }

  // The companion's render hook turns Markdown into the text that goes out.
  private async rendered(a: Attachment, send: Send): Promise<Send> {
    const ownMd = send.op === 'turnEnded' || send.op === 'updateCaption';
    const md = ownMd ? send.md : 'look' in send ? send.look?.md : null;
    if (!md) return send;
    const { conversation } = send;
    const got = await this.deps.hooks.ask(a.hooks, { hook: 'render', channel: this.channel.id, conversation, md });
    if (!got) return send;
    if (ownMd) return { ...send, md: got.text };
    // its rendering is the text that goes out, in place of the Markdown
    if ('look' in send && send.look) return { ...send, text: got.text, look: { ...send.look, md: null } };
    return send;
  }

  private async deliver(t: Transport, a: Attachment, send: Send): Promise<Sent> {
    const ok = (ts: string | null, thread: string | null = null): Sent => ({ ts, thread, refused: null });
    const look = (l: Look | undefined): PostOptions => lookOf(l, (md) => this.signed(t, a, md));
    switch (send.op) {
      case 'post': {
        const opts = {
          ...look(send.look),
          ...(send.look?.broadcast ? { broadcast: true } : {}),
          ...(send.look?.noteBelow ? { noteBelow: true } : {}),
        };
        return ok(await t.post(send.conversation, send.thread, this.signed(t, a, send.text), opts));
      }
      case 'update':
        return ok(
          (await t.update(send.conversation, send.ts, this.signed(t, a, send.text), look(send.look))) ? send.ts : null,
        );
      case 'noteOnly':
        return ok(await t.noteOnly(send.conversation, send.thread, send.line));
      case 'react':
        await t.react(send.conversation, send.ts, send.emoji, send.remove ?? false);
        return ok(send.ts);
      case 'delete':
        return ok((await t.delete(send.conversation, send.ts)) ? send.ts : null);
      case 'startThread': {
        const [ts, thread] = await t.startThread(
          send.conversation,
          send.title,
          this.signed(t, a, send.text),
          look(send.look),
        );
        return ok(ts, thread);
      }
      case 'upload': {
        const staged = this.staged(a.companion, send.files);
        if (!staged) return { ts: null, thread: null, refused: 'not sent: a file outside its spool folder' };
        try {
          return ok(await t.upload(send.conversation, send.thread, staged.files, send.comment, send.find ?? false));
        } finally {
          staged.done();
        }
      }
      case 'updateCaption':
        await t.updateCaption(send.conversation, send.ts, send.md);
        return ok(send.ts);
      case 'renameThread':
        await t.renameThread(send.conversation, send.thread, send.title);
        return ok(send.thread);
      case 'turnEnded':
        await t.turnEnded(send.conversation, send.ts, send.md, send.outcome);
        return ok(send.ts);
      case 'endLine':
        await t.endLine(send.conversation, send.ts, send.text, send.note, send.waiting, send.inT3);
        return ok(send.ts);
      case 'reactDone':
        await t.reactDone(send.conversation, send.ts);
        return ok(send.ts);
      case 'keep':
        t.keep(send.conversation, send.thread);
        return ok(send.thread);
      case 'guestClosed':
        t.guestClosed(send.conversation);
        return ok(null);
      case 'lines':
        this.shown.set(a.companion, new Map(send.shown.map(([ts, thread]) => [ts, { thread }])));
        return ok(null);
      case 'slackApi': {
        if (!hasApi(t)) return { ts: null, thread: null, refused: `not sent: ${this.channel.app} has no raw API` };
        const upload = send.method === 'files.uploadV2';
        const uploads = upload && Array.isArray(send.args['file_uploads']) ? (send.args['file_uploads'] as Json[]) : [];
        const files = uploads.map((u) => (typeof u['file'] === 'string' ? u['file'] : ''));
        const staged = upload ? this.staged(a.companion, files) : null;
        if (upload && !staged) return { ts: null, thread: null, refused: 'not sent: a file outside its spool folder' };
        const args: Json = staged
          ? {
              ...send.args,
              channel_id: send.conversation,
              file_uploads: uploads.map((u, i) => ({ ...u, file: staged.files[i] })),
            }
          : { ...send.args, channel: send.conversation };
        try {
          const answer = await t.api(send.method, args, false);
          const ts = typeof answer['ts'] === 'string' ? answer['ts'] : null;
          return { ts, thread: null, refused: null, answer };
        } finally {
          staged?.done();
        }
      }
    }
  }

  // --- files to and from the companion's spool folder (spool.ts): the transport only ever sees the service's copies --

  // A folder of the service's own for one send's or read's files (the spool service's staging area).
  private stagingFolder(): string {
    return this.deps.spool.stagingFolder(this.deps.paths.spool, this.channel.id);
  }

  // Copies of the companion's files to upload, each read through one handle opened in its spool folder; null when one
  // is not a file inside it.
  private staged(companion: string, paths: readonly string[]): { files: string[]; done: () => void } | null {
    const spool = this.deps.spool.open(join(this.deps.paths.spool, companion));
    const read = paths.map((p) => spool.read(p));
    if (read.includes(null)) return null;
    const dir = this.stagingFolder();
    const files = read.map((bytes, i) =>
      this.deps.spool.stageFile(dir, i, basename(paths[i] ?? 'file'), bytes as Uint8Array),
    );
    const done = (): void => {
      this.deps.spool.discard(dir);
    };
    return { files, done };
  }

  // A read that saves files for the companion: the transport saves them into a staging folder (relative to the spool,
  // its files folder), then each is written into `folder` in the companion's spool folder through that folder's handle;
  // the files as the companion names them, relative to its own folder.
  private async saving<T>(
    companion: string,
    folder: string,
    read: (staging: string) => Promise<T>,
    saved: (got: T) => string[],
  ): Promise<[T, string[]]> {
    const spool = this.deps.spool.open(join(this.deps.paths.spool, companion));
    if (!spool.holds(folder)) throw ChannelRefused.of('files go into its own spool folder only');
    const dir = this.stagingFolder();
    try {
      const got = await read(relative(this.deps.paths.spool, dir));
      const files = saved(got).map((p) => {
        const file = resolve(p);
        if (dirname(file) !== dir) throw new Error(`${p} is not in its staging folder`);
        const rel = spool.write(folder, basename(file), this.deps.spool.readStaged(file));
        if (rel === null) throw ChannelRefused.of('files go into its own spool folder only');
        return rel;
      });
      return [got, files];
    } finally {
      this.deps.spool.discard(dir);
    }
  }

  // --- queries ------------------------------------------------------------------------------------------------------

  // A read, with the sync answers about what it returned.
  async query(companion: string, q: Query): Promise<{ result: unknown; lookups: Lookup[] }> {
    if (!this.attachment(companion)) throw ChannelRefused.of(`${companion} is not attached to ${this.channel.id}`);
    const t = this.transport;
    if (q.op === 'directory') return { result: this.directory(), lookups: [] };
    if (q.op === 'lookup') return { result: null, lookups: this.lookup(companion, q.calls) };
    if (!t || this.life.state !== 'live') throw new NotLive({ state: this.life.state });
    const result = await this.read(t, companion, q);
    let lookups: Lookup[] = [];
    if (q.op === 'replies' || q.op === 'threadMessages') {
      const msgs = Array.isArray(result) ? (result as ThreadMessage[]) : [];
      for (const m of msgs) m.at = t.sentAt(m); // each app knows when its messages were sent: the companion reads `at`
      lookups = this.about(aboutThread(q.conversation, msgs));
    } else if (q.op === 'openDm' && typeof result === 'string') {
      this.opened.set(result, Date.now());
      this.talked(q.user);
      lookups = this.about(aboutConversation(result));
    }
    return { result, lookups };
  }

  private async read(t: Transport, companion: string, q: Query): Promise<unknown> {
    switch (q.op) {
      case 'lookup':
      case 'directory':
        return null;
      case 'replies':
        return t.replies(q.conversation, q.thread);
      case 'threadMessages':
        return t.threadMessages(q.conversation, q.thread, q.triggerTs, q.since);
      case 'download': {
        const [, files] = await this.saving(
          companion,
          q.folder,
          async (dir) => t.download(q.files, dir),
          (got) => got,
        );
        return files;
      }
      case 'isAdmin':
        return t.isAdmin(q.conversation, q.user);
      case 'botIn':
        return t.botIn(q.conversation);
      case 'openDm':
        return t.openDm(q.user);
      case 'userByEmail':
        return t.userByEmail(q.email);
      case 'findUpload':
        return t.findUpload(q.conversation, q.since);
      case 'transcript': {
        const msgs = q.msgs as unknown as ThreadMessage[];
        if (q.folder === null) return [(await t.transcript(msgs, null))[0], []];
        const [[lines], files] = await this.saving(
          companion,
          q.folder,
          async (dir) => t.transcript(msgs, dir),
          ([, got]) => got,
        );
        return [lines, files];
      }
      case 'fetch': {
        const [[, why], files] = await this.saving(
          companion,
          q.folder,
          async (dir) => t.fetchFile(q.file, dir),
          ([path]) => (path ? [path] : []),
        );
        return [files[0] ?? '', why];
      }
      case 'fetchRef': {
        const [[, why], files] = await this.saving(
          companion,
          q.folder,
          async (dir) => t.fetchRef(q.ref, dir),
          ([path]) => (path ? [path] : []),
        );
        return [files[0] ?? '', why];
      }
      case 'checkSetup':
        return t.checkSetup();
      case 'replay':
        await t.replay(q.conversation);
        return null;
      case 'forgetChannels':
        await t.forgetChannels();
        return null;
      case 'threadFor':
        return t.threadFor(q.conversation, q.ts, q.title);
      case 'slackApi': {
        if (!hasApi(t)) throw ChannelRefused.of(`${this.channel.app} has no raw API`);
        return t.api(q.method, q.args, q.owner);
      }
    }
  }
}
