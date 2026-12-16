import { phoneOfDigits } from './people-names.ts';

// The address that opens a person in their own app ('' when the app gives none): Slack's profile in the workspace (its
// own address, as the transport reports it), WhatsApp's chat by number, Telegram's by @handle, Discord's profile by id.
export function openUrl(app: string, who: { id: string; handle: string; phone: string }, workspace: string): string {
  switch (app) {
    case 'slack':
      return /^https:\/\/[^\s/]+\/?$/.test(workspace) && /^[A-Z0-9]{2,20}$/.test(who.id)
        ? `${workspace.replace(/\/+$/, '')}/team/${who.id}`
        : '';
    case 'whatsapp': {
      const fromId = who.id.endsWith('@s.whatsapp.net') ? (who.id.split('@')[0] ?? '') : '';
      const digits = fromId || who.phone.replaceAll(/\D/g, '');
      return phoneOfDigits(digits) ? `https://wa.me/${digits}` : '';
    }
    case 'telegram': {
      const handle = who.handle.replace(/^@/, '');
      return /^\w{5,32}$/.test(handle) ? `https://t.me/${handle}` : '';
    }
    case 'discord': {
      const raw = who.id.replace(/^discord:/, '');
      return /^\d{15,21}$/.test(raw) ? `https://discord.com/users/${raw}` : '';
    }
    default:
      return '';
  }
}
