// What the companion side of channels (chat, remotes, link) reads of the companion that runs it: who it is, the channels it
// is attached to and what its owner decided. The companion registers itself at start (companion/config.ts), so no module of
// the feature opens the companion's own files or database when another service loads the feature.
import type { ChannelSetting } from '@agentlab/core/channels';
import type { ChannelContext, Transport } from '@agentlab/platform/chat';
import type { Field } from '@agentlab/platform/companion';
import type { Logger } from '@agentlab/platform/log';

// A channel the companion is attached to, as agentctl renders it into the companion's environment.
export interface Attached {
  channel: string;
  app: string;
  bare: boolean; // its ids are bare (the app's own), as the companion stored them before channels
}

export interface Companion {
  readonly ID: string;
  readonly NAME: string;
  readonly log: Logger;
  readonly SECRET: ChannelContext['secret'];
  readonly FILES: string;
  readonly AGENT_FILES: string;
  readonly COMP: ChannelContext['store'];
  readonly GUEST_HOLD_MS: number;
  readonly CHANNELS: readonly Attached[];
  readonly CHANNELS_URL: string;
  readonly CHANNELS_KEY: string;
  readonly CHANNELS_QUEUE_KEY: string;
  readonly SPOOL: string;
  readonly KEYS: readonly string[];
  readonly FEATURES: Readonly<Partial<Record<keyof Transport, Field>>>;
  keyFor(c: Attached): string;
  appOfKey(key: string): string;
  ownerIn(key: string): string;
  learnOwner(key: string, uid: string): void;
  home(): string;
  paused(): string[];
  useSettings(list: readonly ChannelSetting[]): void;
  useSetting(channel: string, home: boolean, paused: boolean, features: Record<string, unknown>): void;
  feature(key: string, feature: string): unknown;
  dryRun(): boolean;
  accessList(): string[];
  hasAccess(user: string | null | undefined): boolean;
  giveAccess(user: string, on: boolean): boolean;
  replaceChannel(old: string, next: string): string[];
}

let current: Companion | undefined;

export function useCompanion(companion: Companion): void {
  current = companion;
}

export function companion(): Companion {
  if (!current) throw new Error('no companion has registered itself with its channels');
  return current;
}
