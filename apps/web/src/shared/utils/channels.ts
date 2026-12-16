import {
  canPause as pausable,
  canResume as resumable,
  type ChannelState as ChannelLife,
} from '@agentlab/core/channel-rules';
import type { Companion } from '@agentlab/core/hub-companions';
import { plural } from '@agentlab/core/text-rules';
import type { Tone } from '@agentlab/core/hub-parts';
import type { ChannelApp, ChannelAttach, ChannelsPage, MyChannel } from '@agentlab/core/hub-system';

/** Where a channel stands, as a pill: its word and tone. */
export const LIFE_PILL: Record<ChannelLife, [string, Exclude<Tone, ''>]> = {
  unconfigured: ['Not set up', 'warn'],
  connecting: ['Connecting…', 'info'],
  pairing: ['Needs you', 'warn'],
  live: ['Live', 'ok'],
  offline: ['Offline', 'bad'],
  failed: ['Failed', 'bad'],
  paused: ['Paused', 'idle'],
  removing: ['Removing…', 'idle'],
  removed: ['Removed', 'idle'],
};

/** A state's pill; no state is the service not answering. */
export const lifePill = (state: ChannelLife | null): [string, Exclude<Tone, ''>] =>
  state ? LIFE_PILL[state] : ['No answer', 'idle'];

/** What the service says about a channel beyond its state: its detail, else why it is down. */
export const lifeLine = (c: Pick<MyChannel, 'detail' | 'reason'>) => c.detail || c.reason || '';

/** Pause stops a running channel; Resume starts a paused one; neither while it goes away or nobody answers. */
export const canPause = (s: ChannelLife | null) => s !== null && pausable(s);
export const canResume = (s: ChannelLife | null) => s !== null && resumable(s);

/** A device-paired app's channel (WhatsApp) shows its linking while it isn't linked, or once a code is on its way. */
export const showsLinking = (c: Pick<MyChannel, 'state' | 'link'>, app: Pick<ChannelApp, 'pairing'> | undefined) =>
  app?.pairing === 'device' &&
  (!!c.link || c.state === 'pairing' || c.state === 'unconfigured' || c.state === 'failed');

/** Is any channel on its way somewhere (connecting, going away, a WhatsApp code showing)? */
export const changing = (page: Pick<ChannelsPage, 'mine'> | undefined) =>
  !!page?.mine.some((c) => !!c.link || c.state === 'connecting' || c.state === 'removing' || c.state === 'pairing');

/** The required secrets a channel still needs. */
export const missingSecrets = (c: Pick<MyChannel, 'secrets'>) => c.secrets.filter((s) => s.required && !s.set).length;

/** Trigger words as typed ("helper, /h"): each with its /, once each, in the order written. */
export function triggersOf(text: string): string[] {
  const words = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((w) => (w.startsWith('/') ? w : `/${w}`));
  return words.filter((w, i) => words.findIndex((x) => x.toLowerCase() === w.toLowerCase()) === i);
}

/** People's ids as typed or pasted (commas, spaces or lines between them), once each. */
export const accessOf = (text: string) => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

/** "Default · /helper · @Helper": how a companion is called on a channel. */
export const attachLine = (a: Pick<ChannelAttach, 'default' | 'words'>) =>
  [a.default ? 'Default' : '', ...a.words].filter(Boolean).join(' · ');

/** A bot account holds one companion, called by mention, DM or reply; your own account (WhatsApp) is shared, each
 * companion on it called by its trigger words. */
export const accountOf = (app: Pick<ChannelApp, 'account'> | undefined): ChannelApp['account'] => app?.account ?? 'bot';

/** A list row's line after the state: tokens still to set, else what the service says, else who listens there. */
export function channelDetail(c: Pick<MyChannel, 'secrets' | 'state' | 'detail' | 'reason' | 'attach'>): string {
  const missing = missingSecrets(c);
  if (missing) return `${plural(missing, 'token')} to set`;
  if (c.state !== 'live' && lifeLine(c)) return lifeLine(c);
  return c.attach.length ? c.attach.map((a) => a.display).join(', ') : 'No companion';
}

/** The viewer's channels by app, in the registry's order (an app the registry lost last): Slack's together, then
 * WhatsApp's. */
export function byApp(
  page: Pick<ChannelsPage, 'apps' | 'mine'>,
): { app: string; name: string; channels: MyChannel[] }[] {
  const order = page.apps.map((a) => a.id);
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const apps = [...new Set(page.mine.map((c) => c.app))].toSorted((x, y) => rank(x) - rank(y));
  return apps.map((app) => ({
    app,
    name: page.apps.find((a) => a.id === app)?.name ?? app,
    channels: page.mine.filter((c) => c.app === app),
  }));
}

/** Where to find a person's id on each app, for when its people can't be picked from a list. */
export const PERSON_ID: Record<
  string,
  { label: string; placeholder: string; how: string; inputMode?: 'tel' | 'numeric' }
> = {
  slack: {
    label: 'Their Slack member IDs',
    placeholder: 'U012AB3CD',
    how: 'A member ID starts with U. In Slack, open their profile, tap ⋮ (More), then Copy member ID.',
  },
  telegram: {
    label: 'Their Telegram user IDs',
    placeholder: '123456789',
    inputMode: 'numeric',
    how: 'A Telegram user ID is a number. They can get theirs by messaging @userinfobot.',
  },
  whatsapp: {
    label: 'Their WhatsApp numbers',
    placeholder: '+49 170 1234567',
    inputMode: 'tel',
    how: 'Their phone number, with its country code.',
  },
  discord: {
    label: 'Their Discord user IDs',
    placeholder: '123456789012345678',
    inputMode: 'numeric',
    how: 'A Discord user ID is a long number. Turn on Developer Mode (Settings → Advanced), then long-press or right-click them and Copy User ID.',
  },
};

/** The id help for an app the list above doesn't know. */
export const personId = (app: string, name: string) =>
  PERSON_ID[app] ?? {
    label: `Their ${name} IDs`,
    placeholder: '',
    how: `Each person's ${name} ID, separated by commas.`,
  };

/** Who can be picked to give a companion work on an app: everyone its people settings list there, once each. Empty
 * when it knows nobody there yet (the hub then asks for ids). */
export function peopleOn(d: Pick<Companion, 'settings'> | undefined, app: string) {
  const seen = new Map<string, { value: string; label: string; avatar: string }>();
  for (const f of d?.settings ?? [])
    if (f.type === 'people')
      for (const o of f.options ?? []) {
        const of = f.app_of?.[o.value];
        if (!of || of === app) seen.set(o.value, { value: o.value, label: o.label, avatar: o.avatar ?? '' });
      }
  return [...seen.values()];
}
