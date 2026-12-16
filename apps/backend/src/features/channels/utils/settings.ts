// A companion's settings across its attachments, as the hub's screens read them.
import type { ChannelSetting } from '@agentlab/core/channels';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Settings } from '@/features/channels/settings.client.ts';

// The person whose channels service a companion is attached to ('' when it is attached to none).
export function ownerOfChannels(c: ClusterJson, companion: string): string {
  return c.channels.find((ch) => ch.attach.some((a) => a.companion === companion))?.owner ?? '';
}

// An app is paused when every attachment of the companion on it is; the home is the app of the one flagged, else the
// first of its apps.
export function chosenIn(own: readonly ChannelSetting[], apps: readonly string[]): Settings {
  const home = own.find((s) => s.home)?.app ?? '';
  const paused = apps.filter((a) => {
    const here = own.filter((s) => s.app === a);
    return here.length > 0 && here.every((s) => s.paused);
  });
  return { home: apps.includes(home) ? home : (apps[0] ?? ''), paused };
}
