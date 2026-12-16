// A channel's rules without Zod, so the web app can use them too: its lifecycle's states and what each allows, and
// what a trigger word may be. channels.ts builds its schemas on these.

// The lifecycle (the channels feature).
export const CHANNEL_STATES = [
  'unconfigured',
  'connecting',
  'pairing',
  'live',
  'offline',
  'failed',
  'paused',
  'removing',
  'removed',
] as const;
export type ChannelState = (typeof CHANNEL_STATES)[number];

// The states a channel neither connects nor sends in: paused by its owner, failed for good, or going away.
const HELD: ReadonlySet<ChannelState> = new Set(['paused', 'failed', 'removing', 'removed']);
export const isHeld = (state: ChannelState): boolean => HELD.has(state);
// Pause stops a channel that isn't already paused or going away; Resume starts a paused one.
export const canPause = (state: ChannelState): boolean =>
  state !== 'paused' && state !== 'removing' && state !== 'removed';
export const canResume = (state: ChannelState): boolean => state === 'paused';

// The states the companion page shows as down, and how long one that did not come from a working connection shows as
// connecting first.
const DOWNISH: ReadonlySet<ChannelState> = new Set(['offline', 'failed', 'removing', 'removed']);
export const isDownish = (state: ChannelState): boolean => DOWNISH.has(state);
export const DOWN_AFTER_MS = 60_000;

// A trigger word: a / and up to 30 letters (any script), digits, - or _.
export const TRIGGER = /^\/[\p{L}\p{N}_-]{1,30}$/u;
export const MAX_TRIGGERS = 5; // per attachment
export const TOO_MANY_TRIGGERS = 'Five trigger words at most.';
export const badTrigger = (word: string): string => `${word}: a trigger is a / and up to 30 letters, digits, - or _.`;

// The other channel of the same owner that already has this name in any case (`id` is the channel being named).
export function labelTaken<C extends { id: string; owner: string; label: string }>(
  channels: readonly C[],
  owner: string,
  id: string,
  label: string,
): C | undefined {
  return channels.find((c) => c.owner === owner && c.id !== id && c.label.toLowerCase() === label.toLowerCase());
}

// Why these trigger words can't be saved, as the channels service would refuse them; '' when they can.
export function triggerProblem(triggers: readonly string[]): string {
  if (triggers.length > MAX_TRIGGERS) return TOO_MANY_TRIGGERS;
  const bad = triggers.find((t) => !TRIGGER.test(t));
  return bad === undefined ? '' : badTrigger(bad);
}
