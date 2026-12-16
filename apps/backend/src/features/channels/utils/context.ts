// What a channel's transport gets from the service (the adapter contract's ChannelContext): its secrets, files and rows
// in channels.db, where its app's other end is, and every handling decision, made from the channel's attachments and
// what their companions pushed (their policies). The transport admits anyone some attachment admits and hears every
// attachment's trigger words; routing then picks one companion.
import { join } from 'node:path';
import type { ChannelContext, ChannelPolicy, ChannelStore, Connection } from '@agentlab/platform/chat';
import { secretsIn } from '@agentlab/platform/chat/secret';
import { adapter as registered, qualify } from '@agentlab/core/chat-apps';
import type { WhatsappLink } from '@agentlab/platform/companion';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { GOWA_PORT, gowaHost, triggersOf, type Attachment, type Channel, type Policy } from '@agentlab/core/channels';
import type { ActorDeps } from '@/features/channels/utils/channel-actor.ts';
import { valueOf } from '@/features/channels/utils/features.ts';

export const GUEST_HOLD_MS = 8 * SECOND_MS;

export interface Paths {
  secrets: string; // <secrets>/<channel id>/ holds its secret files
  spool: string; // <data>/spool/: files handed between the service and companions, a folder each; transports save here
}

// channels.db rows of one channel, as the transport's store.
export class DbStore implements ChannelStore {
  private readonly deps: Pick<ActorDeps, 'store' | 'channels' | 'log'>;
  private readonly channel: string;

  constructor(deps: Pick<ActorDeps, 'store' | 'channels' | 'log'>, channel: string) {
    this.deps = deps;
    this.channel = channel;
  }

  storeAll(): Record<string, unknown> {
    return this.deps.store.all(this.channel);
  }

  storePut(values: Readonly<Record<string, unknown>>): void {
    this.deps.store.put(this.channel, values);
  }

  storeDelete(keys: readonly string[]): void {
    this.deps.store.remove(this.channel, keys);
  }

  event(kind: string, title: string, opts: { detail?: string; ok?: boolean } = {}): void {
    this.deps.log.info(`${kind}: ${title}`, opts.detail ?? '');
  }

  whatsappLink(link: WhatsappLink | null): void {
    this.deps.channels.setLink(this.channel, link);
  }
}

// The companion whose decisions a transport takes where only one can decide (dry run, features, the owner's in-chat
// grants): the channel's default companion, else its only one.
export function deciding(channel: Channel): Attachment | null {
  return channel.attach.find((a) => a.default) ?? (channel.attach.length === 1 ? (channel.attach[0] ?? null) : null);
}

// What the transport asks about handling, read from the channel as last applied (`current()`), what its companions
// pushed (policies) and what the owner set on their attachments (features), so an attach, a detach or a changed setting
// applies at once. `granted` tells the deciding companion about access the owner gave or took back in the chat, so its
// own settings keep it.
export function channelPolicy(
  deps: Pick<ActorDeps, 'channels' | 'policies'>,
  current: () => Channel,
  secrets: ChannelContext['secret'],
  granted: (companion: string, user: string, on: boolean) => void = () => undefined,
): ChannelPolicy {
  const id = (): string => current().id;
  const fromFile = (): string => {
    const { app } = current();
    const file = registered(app).secrets.owner;
    const raw = file ? secrets.optional(file).trim() : '';
    return raw ? qualify(app, raw) : '';
  };
  const owner = (): string => deps.channels.appOwner(id()) || fromFile();
  const decider = (): Policy | null => {
    const a = deciding(current());
    return a ? deps.policies.of(id(), a.companion) : null;
  };
  // everyone some attachment admits: its applied list, and its companion's own (not while that one is in dry run)
  const accessList = (): string[] => [
    ...new Set(
      current().attach.flatMap((a) => {
        const p = deps.policies.of(id(), a.companion);
        return [...a.access, ...(p && !p.dryRun ? p.access : [])];
      }),
    ),
  ];
  return {
    owner,
    learnOwner: (uid) => {
      deps.channels.learnOwner(id(), uid);
    },
    hasAccess: (uid) => Boolean(uid) && (uid === owner() || accessList().includes(uid ?? '')),
    accessList,
    giveAccess: (uid, on) => {
      const a = deciding(current());
      if (!a) return false;
      const had = deps.policies.of(id(), a.companion) ?? { access: [], dryRun: false };
      if (had.access.includes(uid) === on) return false;
      const access = on ? [...had.access, uid] : had.access.filter((u) => u !== uid);
      deps.policies.set(id(), a.companion, { ...had, access }, Date.now());
      granted(a.companion, uid, on);
      return true;
    },
    dryRun: () => decider()?.dryRun ?? false,
    feature: (key) => {
      const a = deciding(current());
      return a ? valueOf(a.companion, key, deps.channels.featuresOf(id(), a.companion)) : undefined;
    },
    replaceChannel: () => [],
    guestHoldMs: () => GUEST_HOLD_MS,
    triggers: () => current().attach.flatMap(triggersOf),
  };
}

// Where the host put the app's other end for this channel: each WhatsApp channel's own GOWA, whose webhook the service
// serves for all of them (main.ts).
export function connectionOf(channel: Channel): Connection | undefined {
  if (channel.app !== 'whatsapp') return undefined;
  return { base: `http://${gowaHost(channel.id)}:${GOWA_PORT}`, webhook: 'host' };
}

// The transport's whole context for `current()`.
export function channelContext(
  deps: ActorDeps,
  current: () => Channel,
  granted?: (companion: string, user: string, on: boolean) => void,
): ChannelContext {
  const channel = current();
  const secret = secretsIn(join(deps.paths.secrets, channel.id));
  const sole = channel.attach.length === 1 ? channel.attach[0] : undefined;
  const ctx: ChannelContext = {
    app: channel.app,
    id: channel.id,
    // the signature of what the transport writes on its own (a companion's sends carry its own): its only companion's
    // name, else the channel's label
    name: sole?.name ?? (channel.label || channel.id),
    log: deps.log,
    secret,
    files: deps.paths.spool, // a read names the companion's folder in it (channel-actor.ts)
    agentFiles: deps.paths.spool,
    store: new DbStore(deps, channel.id),
    policy: channelPolicy(deps, current, secret, granted),
  };
  const connection = connectionOf(channel);
  return connection ? { ...ctx, connection } : ctx;
}
