// Who reads a secret besides root.
import { CHANNELS_UID } from '@agentlab/core/channels';

export const COMPANION_UID = 1000; // the companion containers' user, who reads its secrets

// Who reads a secret besides root: a companion's own, or the channels service a channel's.
export function ownerOf(name: string): number | undefined {
  if (name.startsWith('companions/')) return COMPANION_UID;
  return name.startsWith('channels/') ? CHANNELS_UID : undefined;
}
