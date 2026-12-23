// What a channel's actor works out from a send, a connect error or the signing key, apart from the actor's own state.
import type { Button, PostOptions } from '@agentlab/platform/chat';
import { signApproval } from '@agentlab/platform/auth/approval';
import type { FailReason, Send } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import { fileText } from '@/core/files.ts';
import type { Runtime } from '@/features/channels/runtime.service.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const NO_APPROVAL_KEY = 'approval key not installed: run agentctl update';

// Runtime.approve with the private key at `path`, read at each press (a key apply makes later works without a
// restart). With no key there the press says so, and the log, instead of going on unsigned.
export function keyApprover(path: string, log: Logger): NonNullable<Runtime['approve']> {
  return (button) => {
    let pem: string;
    try {
      pem = fileText(path);
    } catch (error) {
      log.error(`${NO_APPROVAL_KEY} (${path}: ${errorText(error)})`);
      return { unsigned: NO_APPROVAL_KEY };
    }
    return { approval: signApproval(pem, 'chat', button) };
  };
}

// The reason a connect error means the person has to act, or null when trying again may help.
export function fatalReason(error: unknown): Exclude<FailReason, 'retries_exhausted'> | null {
  const text = String(error instanceof Error ? error.message : error).toLowerCase();
  if (/disallowed intents|intents/.test(text)) return 'intents_missing';
  if (text.includes('banned')) return 'banned';
  if (text.includes('locked')) return 'locked';
  if (/invalid_auth|token_revoked|account_inactive|not_authed|unauthorized|401/.test(text)) return 'token_revoked';
  return null;
}

export type Look = NonNullable<Extract<Send, { op: 'update' }>['look']>;

// A send's look as the transport's post options, its Markdown signed like its text.
export function lookOf(l: Look | undefined, sign: (md: string) => string): PostOptions {
  return {
    ...(l?.md ? { md: sign(l.md) } : {}),
    ...(l?.note ? { note: l.note } : {}),
    ...(l?.buttons ? { buttons: l.buttons.map((b): Button => [b[0], b[1], b[2], b[3]]) } : {}),
    ...(l?.aloud ? { aloud: l.aloud } : {}),
    ...(l?.firstPiece ? { firstPiece: true } : {}),
    ...(l?.color ? { color: l.color } : {}),
  };
}

// Sends that answer with no message (their ts is what they acted on, or none): never "not sent" for that.
export const QUIET = new Set<Send['op']>([
  'keep',
  'guestClosed',
  'lines',
  'renameThread',
  'turnEnded',
  'endLine',
  'reactDone',
]);
// Sends that write into a thread the sender then owns.
export const WRITES_THREAD = new Set<Send['op']>(['post', 'startThread', 'upload', 'noteOnly', 'slackApi']);

export function threadOf(send: Send): string | null {
  if ('thread' in send && typeof send.thread === 'string') return send.thread;
  if (send.op === 'slackApi' && typeof send.args['thread_ts'] === 'string') return send.args['thread_ts'];
  return null;
}
