// The safety floor: what no companion, hook or setting can loosen, checked on every send after the hooks had their say.
// - a paused, failed or removed channel sends nothing;
// - WhatsApp writes only in the owner's self chat, a chat someone wrote to it in during the last CONTACT_WINDOW, or a
//   chat the companion opened (openDm) for a message the owner asked for in the last OPENED_MS (the adapter's own maySend
//   still holds on top of this; opening a chat counts as a new conversation below);
// - every app: at most PER_MINUTE new messages a minute per channel, and at most NEW_PER_HOUR conversations an hour
//   that haven't written to the channel in CONTACT_WINDOW (never bulk messaging). Edits and reactions on what is there
//   don't count towards those (a turn's thinking line is edited every few seconds); what writes nothing at all (keep,
//   guestClosed, lines) passes once the channel isn't paused;
// - a send refused only for PER_MINUTE is not lost: the actor holds it for its turn (hold), as a delayed job.
import type { ChatApp } from '@agentlab/core/chat-apps';
import { isHeld, type ChannelState, type Send } from '@agentlab/core/channels';

export const CONTACT_WINDOW_MS = 24 * 3_600_000;
export const OPENED_MS = 5 * 60_000;
export const PER_MINUTE = 30;
export const NEW_PER_HOUR = 5;
// A send refused only for PER_MINUTE is held for its turn instead (Floor.hold), at most HOLD_MAX_MS from now and for
// HOLD_TRIES starts of its job; past either it is refused as any other.
export const RATE_REFUSAL = `not sent: more than ${PER_MINUTE} messages a minute on this channel`;
export const HOLD_MAX_MS = 10 * 60_000;
export const HOLD_TRIES = 5;

// Sends that write something new in a conversation (the others change or react to what is there).
const WRITES = new Set<Send['op']>(['post', 'noteOnly', 'startThread', 'upload', 'slackApi']);
// What reaches nobody: bookkeeping the transport keeps.
const SILENT = new Set<Send['op']>(['keep', 'guestClosed', 'lines']);

export interface FloorInput {
  app: ChatApp;
  state: ChannelState;
  own: readonly string[]; // the owner's own conversations on the app: their self chat, their DMs with the bot
  send: Send;
  contacted: (conversation: string, sinceMs: number) => boolean;
  opened?: (conversation: string, sinceMs: number) => boolean; // openDm opened it for the owner's message
}

export class Floor {
  private sent: number[] = []; // epoch ms of this channel's sends in the last minute, then the turns held sends have
  private opened: number[] = []; // ...of its writes into uncontacted conversations in the last hour

  // The time a send the minute has no room for may go: in line behind the sends held before it, and counted as sent
  // then. Null when that is past HOLD_MAX_MS. Call it right after check said RATE_REFUSAL.
  hold(at = Date.now()): number | null {
    const gate = this.sent[this.sent.length - PER_MINUTE]; // the send whose minute must pass first
    const turn = Math.max(at, gate === undefined ? 0 : gate + 60_000);
    if (turn - at > HOLD_MAX_MS) return null;
    this.sent.push(turn);
    return turn;
  }

  // '' when the send may go out, else why not (said back to the companion as the send's refusal). A `released` send is
  // one that hold() gave its turn, which has come: the minute's count already has it.
  check(input: FloorInput, at = Date.now(), released = false): string {
    const { send } = input;
    if (isHeld(input.state)) {
      return `not sent: this channel is ${input.state}`;
    }
    if (SILENT.has(send.op)) return '';
    const writes = WRITES.has(send.op) && !(send.op === 'slackApi' && send.method === 'chat.update');
    const own = input.own.includes(send.conversation);
    const heard = input.contacted(send.conversation, at - CONTACT_WINDOW_MS);
    const opened = input.opened?.(send.conversation, at - OPENED_MS) ?? false;
    if (input.app === 'whatsapp' && !own && !heard && !opened) {
      return 'not sent: on WhatsApp a companion writes only in a chat that wrote to it';
    }
    this.opened = this.opened.filter((t) => at - t < 3_600_000);
    const opens = writes && !own && !heard;
    // before the minute's count: a refusal that no wait mends is never held
    if (opens && this.opened.length >= NEW_PER_HOUR) {
      return `not sent: more than ${NEW_PER_HOUR} new conversations an hour on this channel`;
    }
    this.sent = this.sent.filter((t) => at - t < 60_000);
    const counted = writes && !released;
    // the turns held count as sent, so a send made meanwhile waits behind them
    if (counted && this.sent.length >= PER_MINUTE) return RATE_REFUSAL;
    if (counted) this.sent.push(at);
    if (opens) this.opened.push(at);
    return '';
  }
}
