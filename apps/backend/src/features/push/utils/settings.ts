// A person's phone-push settings (Bark): their own iPhone, mute, "done" threshold and encryption key. Pushes about an
// agent go to its owner's phone only.
import { randomInt } from 'node:crypto';
import { ALERT_KINDS, type AlertKind } from '@agentlab/core/host';

export interface BarkSettings {
  device_key: string;
  sound: string;
  muted: boolean;
  min_minutes: number;
  encrypt: boolean;
  enc_key: string;
  enc_iv: string;
  alerts: Record<AlertKind, boolean>; // an admin's homelab alerts, each kind on or off
  reregister: Reregister | null; // Bark has no push token for the key: the phone must add the server again
}

// When Bark refused a push for want of the phone's push token (ms), and what it said.
export interface Reregister {
  at: number;
  reason: string;
}

export const ALERTS_ON: Readonly<Record<AlertKind, boolean>> = Object.fromEntries(
  ALERT_KINDS.map((k) => [k, true]),
) as Record<AlertKind, boolean>;

export const DEFAULTS: Readonly<BarkSettings> = {
  device_key: '',
  sound: 'multiwayinvitation',
  muted: false,
  min_minutes: 1,
  encrypt: false,
  enc_key: '',
  enc_iv: '',
  alerts: ALERTS_ON,
  reregister: null,
};

const ABC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function randomText(n = 16): string {
  return Array.from({ length: n }, () => ABC[randomInt(ABC.length)]).join('');
}
