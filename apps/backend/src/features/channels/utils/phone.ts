// A phone number as WhatsApp takes it: for a person's id, or the owner's pairing code.
import { personJid } from '@agentlab/platform/chat/whatsapp/transport';
import { Refusal } from '@/core/answer.ts';

const PHONE = /^\+?\d{7,15}$/; // international, digits only once spaces and dashes are gone

// A number with its country code (+49 170 1234567, 0049...) -> that person's WhatsApp id.
export function whatsappPerson(phone: string): string {
  let digits = (phone || '').replace(/[\s().-]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!PHONE.test(digits) || digits.replace(/^\+/, '').startsWith('0')) {
    throw new Refusal('Type their number with its country code, e.g. +49 170 1234567.');
  }
  return personJid(digits.replace(/^\+/, ''));
}

// The owner's number for a pairing code, in international digits ('' for a QR code).
export function linkPhone(phone: string): string {
  const digits = (phone || '').replace(/[\s().-]/g, '');
  if (digits && !PHONE.test(digits)) throw new Refusal('Type your number with its country code, e.g. +49 170 1234567.');
  return digits.replace(/^\+/, '');
}
